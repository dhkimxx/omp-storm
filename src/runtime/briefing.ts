/**
 * The words Storm sends the director: the digest of the official facts, the rules for opening a facts turn and for
 * closing a run with one, the `<storm-facts>` block itself, and the reader that finds the block a request carries.
 *
 * This module branches on no clock, no controller state and no I/O: every answer is a function of the run record, the
 * last gate and the caller's arguments. The block never rewrites an earlier message; a later block or round supersedes
 * it.
 */
import { isRecord } from "../config/schema.ts";
import type { RunRecord, WaitCause } from "../types.ts";
import { clipBytes, closeoutBrief, scrub } from "./closeout.ts";
import { resultFacts } from "./result-facts.ts";
import type { Gate } from "./rounds.ts";

/** The custom message type of a facts block; the transcript keeps it under this name. */
export const FACTS_TYPE = "storm-facts";
/** The opening tag the round-message plumbing must not mistake for a user request. */
export const FACTS_TAG = "<storm-facts ";
/** The whole block is model context: bounded in UTF-8 bytes, like the historical handoff. */
export const FACTS_MAX_BYTES = 3_072;

const ROW_MAX_BYTES = 200;
const ROW_LINES = 6;
const CAUTION_MAX_BYTES = 240;
const CAUTION_LINES = 2;
const NOTICE_MAX_BYTES = 240;
const NOTICE_LINES = 2;

/**
 * The block a request already carries: its sequence and the digest of the facts it was built from. The controller
 * compares the digest with the current one and never patches the message.
 */
export interface SeenFacts {
	seq: number;
	digest: string;
}

export interface FactsDigestInput {
	/** The last gate Storm decided from; only its Storm-observed causes enter the digest. */
	gate?: Gate;
	/** The wait the run is in now; only Storm-side causes enter the digest. */
	cause?: WaitCause;
	/** A review ask reached its cap and the wait carries that fact. */
	reviewCapped?: boolean;
}

const ENCODER = new TextEncoder();

function fnv1a(parts: readonly string[]): string {
	let hash = 0x811c9dc5;
	for (const part of parts) {
		const text = `${part}\u0001`;
		for (let at = 0; at < text.length; at++) {
			hash ^= text.charCodeAt(at);
			hash = Math.imul(hash, 0x01000193);
		}
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * The digest of the official facts a director request is judged against. It holds only what a director cannot learn
 * from its own calls: judged or submitted rows, the user's exclusions, the unverified causes Storm observed itself,
 * Storm-side waits, and the review cap. Attempt-less pending rows, blocked sentences, cost, times, round counts and
 * tree fingerprints never enter it.
 */
export function factsDigest(run: RunRecord, input: FactsDigestInput = {}): string {
	const seen = new Set<string>();
	const judged: string[] = [];
	const excluded: string[] = [];
	for (const row of Array.isArray(run.results) ? run.results : []) {
		if (typeof row !== "object" || row === null || typeof row.id !== "string") continue;
		if (seen.has(row.id)) continue;
		seen.add(row.id);
		if (row.scope === "excluded-by-user") {
			excluded.push(row.id);
			continue;
		}
		if (row.state === "pending") continue;
		judged.push(`${row.id}=${row.state}${row.finalized === undefined ? "" : `/${row.finalized}`}`);
	}
	judged.sort();
	excluded.sort();
	const wait = input.cause ?? run.waiting?.cause;
	const stormWait = wait === "lease" || wait === "config" || wait === "job-fence" ? wait : "";
	return fnv1a([judged.join(","), excluded.join(","), observedCause(input.gate), stormWait, input.reviewCapped === true ? "capped" : ""]);
}

/** The part of a gate a director cannot derive from its own tool results. */
function observedCause(gate: Gate | undefined): string {
	if (gate === undefined || gate.state !== "unverified") return "";
	if (gate.cause === "coverage") {
		return gate.evidence === "failed" || gate.evidence === "stale" || gate.evidence === "mismatched" ? `coverage:${gate.evidence}` : "";
	}
	if (gate.cause === "stale-review") return gate.by === "tree" ? "stale-review:tree" : "stale-review";
	if (gate.cause === "unbound" || gate.cause === "no-proof") return gate.cause;
	// `results`, `lanes`, `no-review`, `incorrect` and `p0` come from the director's own calls or its report: not here.
	return "";
}

/**
 * Whether entering (or re-checking) a wait opens a facts turn: never after an interrupt or a failed send, never while
 * a block was sent but not yet seen in a request, and never when the digest is the one the director already has.
 */
export function openingBriefing(
	cause: WaitCause | undefined,
	digest: string,
	briefed: string | undefined,
	factsOut: SeenFacts | undefined,
): boolean {
	if (cause === "interrupt" || cause === "send-failed") return false;
	if (factsOut !== undefined) return false;
	if (digest === briefed) return false;
	return true;
}

/**
 * How many turns a finished run owes the director. The limits and the ways a turn cannot be sent come first, then a
 * clean end whose last answer already said everything; everything else owes one turn, once per run.
 */
export function closeoutBriefing(
	record: Pick<RunRecord, "status" | "endReason">,
	brief: { clean?: boolean },
	options: { deliverable: boolean; quiet?: boolean },
): 0 | 1 {
	if (record.status === "budget-exceeded") return 0;
	if (
		record.endReason === "interrupted" ||
		record.endReason === "shutdown" ||
		record.endReason === "host-ended" ||
		record.endReason === "start-failed"
	) {
		return 0;
	}
	if (!options.deliverable) return 0;
	if (options.quiet === true) return 0;
	if (brief.clean === true) return 0;
	return 1;
}

/**
 * The one official line every Storm surface and round uses: accepted over in-scope, then the open states and the
 * user's exclusions. Blocked is orthogonal to a state; a blocked row is also counted in its own state, as the ledger
 * counts it.
 */
export function officialLine(run: RunRecord): string {
	const counts = resultFacts(run).progress.counts;
	return [
		`accepted ${counts.accepted}/${counts.inScope}`,
		`awaiting review ${counts.reviewable}`,
		`unmet ${counts.unmet}`,
		`blocked ${counts.blocked}`,
		`not started ${counts.pending}`,
		`excluded ${counts.excluded}`,
	].join(" · ");
}

export type FactsMode = "wait" | "attach" | "closeout";

export interface StormFactsInput {
	run: RunRecord;
	mode: FactsMode;
	/** Strictly increasing per run; a later block for the same run supersedes these facts. */
	seq: number;
	digest: string;
	/** The wait the block describes; absent for a closeout block. */
	cause?: WaitCause;
	/** Director notices a closeout block carries; the wait and attach blocks never repeat them. */
	notices?: readonly string[];
	/** The `seq` of the block this attach block supersedes. */
	supersedes?: number;
	/** The config re-bind reason the wait state names, when the caller has one. */
	reason?: string;
}

const ATTRIBUTE_UNSAFE = /[^A-Za-z0-9._-]+/g;
const attribute = (value: string): string => value.replace(ATTRIBUTE_UNSAFE, "_");

const WAIT_STATE = "State: waiting for the user. The run stays open; any user message continues it.";
const ATTACH_INSTRUCTION = "Use these facts in your next answer. If they contradict what you told the user earlier, correct it in one sentence.";
const WAIT_INSTRUCTION =
	'Tell the user in their language, in 2-4 plain sentences: what is officially accepted, what is not, and the one thing you need from them. Do not call tools. Do not ask them to say "continue".';
const CLOSEOUT_INSTRUCTION =
	"Tell the user in their language, in 2-4 plain sentences: what is accepted, what is left, and why it ended. Detail is in /storm status. Do not call tools.";

const ROW_RANK: Readonly<Record<string, number>> = { blocked: 0, unmet: 1, reviewable: 2, running: 3, pending: 4 };

/** The open rows a block names, blocked first, then unmet, reviewable, running and not started. */
function openRowLines(run: RunRecord, cap: number): string[] {
	if (cap <= 0) return [];
	const rows = resultFacts(run).progress.rows.map((row, at) => ({ row, at }));
	const open = rows.filter(({ row }) => !row.excluded && row.state !== "accepted");
	open.sort((a, b) => {
		const rank = (row: (typeof open)[number]["row"]): number => {
			if (row.remedy === "blocked") return ROW_RANK.blocked;
			if (row.running) return ROW_RANK.running;
			return ROW_RANK[row.state] ?? 5;
		};
		return rank(a.row) - rank(b.row) || a.at - b.at;
	});
	if (open.length === 0) return [];
	const shown = open.length > cap ? open.slice(0, Math.max(0, cap - 1)) : open;
	const lines = shown.map(({ row }) => {
		const word =
			row.remedy === "blocked" ? "blocked" : row.running ? "running" : row.state === "reviewable" ? "awaiting review" : row.state === "pending" ? "not started" : row.state;
		const detail = row.remedy === "blocked" ? row.unblock ?? row.reason : row.reason;
		const value = detail === undefined || detail.trim() === "" ? "" : `: ${scrub(detail.trim(), 10_000)}`;
		return clipBytes(`- ${scrub(row.id, 64)} [${word}]${value}`, ROW_MAX_BYTES);
	});
	if (open.length > cap) lines.push(`- … ${open.length - Math.max(0, cap - 1)} more: /storm status`);
	return lines;
}

function cautionLines(run: RunRecord): string[] {
	return closeoutBrief(run).residual.slice(0, CAUTION_LINES).map(line => clipBytes(`- ${scrub(line, 10_000)}`, CAUTION_MAX_BYTES));
}

/**
 * The `<storm-facts>` block. Sections are assembled within their own budgets (rows six lines of 200 bytes, cautions
 * and notices two lines of 240) and the whole block stays under `FACTS_MAX_BYTES`; when it would not, rows go first,
 * then cautions, then notices. The instruction and the closing tag are never cut.
 */
export function buildStormFacts(input: StormFactsInput): string {
	const { run, mode, seq, digest } = input;
	const header = `<storm-facts run="${attribute(run.runId)}" seq="${seq}" mode="${mode}"${mode === "wait" && input.cause !== undefined ? ` cause="${attribute(input.cause)}"` : ""} digest="${attribute(digest)}">`;
	const head =
		mode === "attach" && input.supersedes !== undefined
			? `These supersede the earlier storm-facts block seq ${input.supersedes}.`
			: `Official Storm facts for this run at seq ${seq}. A later storm-facts block or storm-run round for this run supersedes these.`;
	const state =
		mode === "closeout"
			? `State: ended: ${run.endReason ?? "unknown"} (status ${run.status}). The run is closed.`
			: mode === "wait" && input.cause === "config"
				? `State: waiting for the user. The current plan does not fit the newly approved team config${input.reason === undefined || input.reason.trim() === "" ? "" : `: ${scrub(input.reason, 200)}`}. Re-plan to fit it if the user wants, or tell them what to change.`
				: WAIT_STATE;
	const results = `Results: ${officialLine(run)}`;
	const instruction = mode === "closeout" ? CLOSEOUT_INSTRUCTION : mode === "attach" ? ATTACH_INSTRUCTION : WAIT_INSTRUCTION;
	const cautions = cautionLines(run);
	const notices = mode === "closeout"
	? (input.notices ?? []).slice(0, NOTICE_LINES).map(notice => clipBytes(`- ${scrub(notice, 10_000)}`, NOTICE_MAX_BYTES))
	: [];

	let rowCap = ROW_LINES;
	for (let attempt = 0; attempt < ROW_LINES + CAUTION_LINES + NOTICE_LINES + 1; attempt++) {
		const rows = openRowLines(run, rowCap);
		const text = assemble(header, head, state, results, rows, cautions, notices, instruction);
		if (ENCODER.encode(text).length <= FACTS_MAX_BYTES) return text;
		if (rowCap > 0) rowCap--;
		else if (cautions.length > 0) cautions.pop();
		else if (notices.length > 0) notices.pop();
		else return text;
	}
	return assemble(header, head, state, results, openRowLines(run, rowCap), cautions, notices, instruction);
}

function assemble(
	header: string,
	head: string,
	state: string,
	results: string,
	rows: readonly string[],
	cautions: readonly string[],
	notices: readonly string[],
	instruction: string,
): string {
	const lines = [header, head, state, results];
	if (rows.length > 0) lines.push(...rows);
	if (cautions.length > 0) lines.push("Cautions:", ...cautions);
	if (notices.length > 0) lines.push("Notices:", ...notices);
	lines.push(instruction, "</storm-facts>");
	return lines.join("\n");
}

const BLOCK = /<storm-facts\b([^>]*)>/gu;
const ATTR = /([A-Za-z][\w-]*)="([^"]*)"/gu;

/** The text a message carries, whether it is a plain string or typed content parts. */
function messageText(message: unknown): string | undefined {
	if (typeof message === "string") return message;
	if (!isRecord(message)) return undefined;
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part === "string") parts.push(part);
		else if (isRecord(part) && part.type === "text" && typeof part.text === "string") parts.push(part.text);
	}
	return parts.length === 0 ? undefined : parts.join("\n");
}

/**
 * The last facts block this run sent that the request still carries unanswered: the last block after the director's
 * last assistant message. Read-only: the messages are never changed, and a block for another run is never this one.
 */
export function findFacts(messages: readonly unknown[], runId: string): SeenFacts | undefined {
	for (let at = messages.length - 1; at >= 0; at--) {
		const message = messages[at];
		if (isRecord(message) && message.role === "assistant") break;
		const text = messageText(message);
		if (text === undefined || !text.includes(FACTS_TAG)) continue;
		let found: SeenFacts | undefined;
		for (const match of text.matchAll(BLOCK)) {
			const attrs: Record<string, string> = {};
			for (const attr of (match[1] ?? "").matchAll(ATTR)) attrs[attr[1] ?? ""] = attr[2] ?? "";
			const seq = Number.parseInt(attrs.seq ?? "", 10);
			const digest = attrs.digest;
			if (attrs.run !== runId || !Number.isInteger(seq) || seq < 0 || digest === undefined || digest === "") continue;
			found = { seq, digest };
		}
		if (found !== undefined) return found;
	}
	return undefined;
}

const STORM_MESSAGE = /<storm-(run|adjust)\b([^>]*)>/gu;
const MESSAGE_ATTR = /([A-Za-z][\w-]*)="([^"]*)"/gu;

/**
 * Whether the request still carries a Storm message of this run after the director's last answer: a round or handoff
 * (`<storm-run id="…">`) or an adjustment nudge (`<storm-adjust run="…">`). A hidden send reports no rejection, so the
 * first request of the turn it opened is where the controller confirms it was delivered (6.5절). Read-only.
 */
export function findStormRound(messages: readonly unknown[], runId: string): boolean {
	for (let at = messages.length - 1; at >= 0; at--) {
		const message = messages[at];
		if (isRecord(message) && message.role === "assistant") break;
		const text = messageText(message);
		if (text === undefined || !text.includes("<storm-")) continue;
		for (const match of text.matchAll(STORM_MESSAGE)) {
			const attrs: Record<string, string> = {};
			for (const attr of (match[2] ?? "").matchAll(MESSAGE_ATTR)) attrs[attr[1] ?? ""] = attr[2] ?? "";
			const id = match[1] === "adjust" ? attrs.run : attrs.id;
			if (id === runId) return true;
		}
	}
	return false;
}
