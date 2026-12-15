/**
 * What a managed worker's tool result becomes as a sealed source (docs/pre-plan-exploration.md §4.1): the body the
 * worker saw (or the host's whole copy of it), where it came from, and the one line the worker is told. The caller
 * decides whether this worker may seal at all (a planned lane of an open run); this module only reads the result the
 * host already returned and never fetches or runs anything again.
 */
import * as fs from "node:fs/promises";
import { GIT_HEADER_LINES, gitOutputBody, STORM_GIT_TOOL } from "../tool/git-tool.ts";
import { wholeUtf8Prefix } from "./checks.ts";
import {
	SEAL_SELECTOR_NOTICE,
	SOURCE_LIMITS,
	searchBody,
	sealFullNotice,
	sealNotice,
	sealSource,
	sourceFile,
	type SourceKind,
	type SourceOrigin,
} from "./sources.ts";

export interface CapturedResult {
	toolName: string;
	toolCallId: string;
	input: unknown;
	content: unknown;
	details: unknown;
	isError: boolean;
}

export interface CaptureTarget {
	sessionDir: string;
	runId: string;
	lane: string;
	/** The worker's host agent id: only its own answers may cite the seal. */
	agentId: string;
}

export interface CapturePorts {
	/** omp's own path of a session artifact (`details.meta.truncation.artifactId`), or null when it has none. */
	artifactPath(id: string): Promise<string | null>;
	/** Says the run is full once per worker; true the first time for this worker and run. */
	firstFullNotice(target: CaptureTarget): boolean;
	now?: () => number;
}

interface Draft {
	kind: SourceKind;
	body: string;
	truncated: boolean;
	origin: SourceOrigin;
	/** The body is the host's whole copy, not the part the worker was shown. */
	whole?: true;
	/** The host cut long lines to a column bound and its whole copy could not be read: lines may end early. */
	columnCut?: true;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The text parts of a tool result, in order. An image or other part is not text and is left out. */
function textOf(content: unknown): { text: string; other: boolean } {
	if (!Array.isArray(content)) return { text: "", other: false };
	const parts: string[] = [];
	let other = false;
	for (const part of content) {
		if (isRecord(part) && part.type === "text" && typeof part.text === "string") parts.push(part.text);
		else other = true;
	}
	return { text: parts.join("\n"), other };
}

const truncationOf = (details: unknown): Record<string, unknown> | undefined => {
	const meta = isRecord(details) ? details.meta : undefined;
	const truncation = isRecord(meta) ? meta.truncation : undefined;
	return isRecord(truncation) ? truncation : undefined;
};

/** omp's record of lines it cut at a column bound (`meta.limits.columnTruncated`), apart from any cut of the output. */
const columnCutOf = (details: unknown): Record<string, unknown> | undefined => {
	const meta = isRecord(details) ? details.meta : undefined;
	const limits = isRecord(meta) ? meta.limits : undefined;
	const column = isRecord(limits) ? limits.columnTruncated : undefined;
	return isRecord(column) ? column : undefined;
};

/** At most `max` bytes of a file, cut on a whole character; `cut` when the file holds more. */
async function readHead(file: string, max: number): Promise<{ text: string; cut: boolean } | undefined> {
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(file, "r");
		const stat = await handle.stat();
		if (!stat.isFile()) return undefined;
		const size = Math.min(stat.size, max);
		const buffer = Buffer.alloc(size);
		const { bytesRead } = await handle.read(buffer, 0, size, 0);
		const bytes = buffer.subarray(0, bytesRead);
		const cut = stat.size > max;
		return { text: (cut ? wholeUtf8Prefix(bytes) : bytes).toString("utf8"), cut };
	} catch {
		return undefined;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

/**
 * The host's whole copy when it cut what the worker saw: the artifact it saved. Undefined when there is none or it
 * cannot be read; then the shown part is sealed and marked cut.
 */
async function wholeCopy(details: unknown, ports: CapturePorts): Promise<{ text: string; truncated: boolean } | undefined> {
	// The output was cut, or only its long lines were: either way omp names the spill holding the whole of it.
	const truncation = truncationOf(details) ?? columnCutOf(details);
	const id = truncation?.artifactId;
	if (typeof id !== "string" || id === "") return undefined;
	let file: string | null;
	try {
		file = await ports.artifactPath(id);
	} catch {
		return undefined;
	}
	if (file === null) return undefined;
	const head = await readHead(file, SOURCE_LIMITS.sourceBytes);
	if (head === undefined) return undefined;
	// An artifact the host itself capped in the middle is a sample, not the whole output.
	const sampled = typeof truncation?.artifactElidedBytes === "number" && truncation.artifactElidedBytes > 0;
	return { text: head.text, truncated: head.cut || sampled };
}

const isWebAddress = (value: unknown): value is string => typeof value === "string" && /^(?:https?:\/\/|www\.)/iu.test(value.trim());

/** What to seal for one result, `selector` for a line-selector page read, or undefined when nothing is sealed. */
async function draftOf(event: CapturedResult, ports: CapturePorts): Promise<Draft | "selector" | undefined> {
	const input = isRecord(event.input) ? event.input : {};
	const details = event.details;
	const shown = textOf(event.content);
	if (event.toolName === STORM_GIT_TOOL) {
		if (event.isError || !isRecord(details) || details.ok !== true || !Array.isArray(details.args)) return undefined;
		const args = details.args.filter((part): part is string => typeof part === "string");
		if (shown.text.split("\n").length < GIT_HEADER_LINES) return undefined;
		return {
			kind: "git",
			body: gitOutputBody(shown.text),
			truncated: details.cut === true,
			origin: { argv: args, exitCode: typeof details.exitCode === "number" ? details.exitCode : null },
		};
	}
	if (event.toolName === "bash") {
		// Only a finished command is a source: one still running in the background (`async`) or stopped by its time
		// limit has no settled output or exit status.
		if (!isRecord(details) || typeof input.command !== "string" || details.async !== undefined || details.timedOut === true) return undefined;
		const whole = await wholeCopy(details, ports);
		const cut = truncationOf(details) !== undefined || columnCutOf(details) !== undefined;
		return {
			kind: "shell",
			body: whole?.text ?? shown.text,
			truncated: whole?.truncated ?? truncationOf(details) !== undefined,
			origin: {
				command: input.command,
				exitCode: typeof details.exitCode === "number" ? details.exitCode : event.isError ? null : 0,
			},
			...(whole !== undefined && cut ? { whole: true as const } : {}),
			...(whole === undefined && columnCutOf(details) !== undefined ? { columnCut: true as const } : {}),
		};
	}
	if (event.toolName === "read") {
		if (event.isError || !isWebAddress(input.path) || !isRecord(details) || details.kind !== "url") return undefined;
		// A selector read shows numbered lines of a page whose whole copy the details do not name: not sealed.
		if (typeof details.totalLines === "number") return "selector";
		const contentType = typeof details.contentType === "string" ? details.contentType : undefined;
		if (contentType !== undefined && /^(?:image|audio|video)\//iu.test(contentType)) return undefined;
		const whole = await wholeCopy(details, ports);
		const notes = Array.isArray(details.notes) ? details.notes.filter((note): note is string => typeof note === "string") : [];
		// The download itself was cut: the page is incomplete whatever copy is read.
		const hostCut = notes.some(note => /cut mid-stream|incomplete/iu.test(note));
		const url = typeof details.url === "string" ? details.url : input.path.trim();
		const finalUrl = typeof details.finalUrl === "string" ? details.finalUrl : url;
		return {
			kind: "web",
			body: whole?.text ?? shown.text,
			truncated: hostCut || (whole?.truncated ?? details.truncated === true),
			origin: { url, finalUrl, ...(contentType === undefined ? {} : { contentType }) },
			...(whole !== undefined ? { whole: true as const } : {}),
			...(whole === undefined && columnCutOf(details) !== undefined ? { columnCut: true as const } : {}),
		};
	}
	if (event.toolName === "web_search") {
		// A search that failed comes back as an ordinary result whose details name the error: nothing was found to seal.
		if (event.isError || (isRecord(details) && details.error !== undefined)) return undefined;
		const formatted = searchBody(details, input.query);
		const query = typeof input.query === "string" ? input.query.slice(0, 2000) : undefined;
		// Details in a shape this version does not read: the text the worker saw, marked as not the whole response.
		if (formatted === undefined) return { kind: "search", body: shown.text, truncated: true, origin: query === undefined ? {} : { query } };
		return {
			kind: "search",
			body: formatted.body,
			truncated: false,
			origin: {
				...(formatted.query === undefined ? {} : { query: formatted.query }),
				...(formatted.provider === undefined ? {} : { provider: formatted.provider }),
				...(formatted.model === undefined ? {} : { model: formatted.model }),
			},
		};
	}
	return undefined;
}

/** The tools whose results may be sealed; anything else is never read here. */
export const SEALED_TOOLS: ReadonlySet<string> = new Set([STORM_GIT_TOOL, "bash", "read", "web_search"]);

/**
 * Whether a result could be a source at all, from its tool and input alone and without reading anything: the caller
 * checks this before it resolves the worker's authority, so a local file read costs nothing extra.
 */
export function maySeal(event: Pick<CapturedResult, "toolName" | "input" | "isError">): boolean {
	if (!SEALED_TOOLS.has(event.toolName)) return false;
	if (event.toolName === "read") return !event.isError && isRecord(event.input) && isWebAddress(event.input.path);
	return event.toolName === "bash" || !event.isError;
}

/**
 * Seals one tool result of a managed worker and returns the line it is told, or undefined when the result is not a
 * source (another tool, a local read, a failed call, binary content). A run that has no room says so once.
 */
export async function captureSource(event: CapturedResult, target: CaptureTarget, ports: CapturePorts): Promise<string | undefined> {
	if (!SEALED_TOOLS.has(event.toolName) || typeof event.toolCallId !== "string" || event.toolCallId === "") return undefined;
	const draft = await draftOf(event, ports);
	if (draft === undefined) return undefined;
	if (draft === "selector") return SEAL_SELECTOR_NOTICE;
	// Binary bytes decoded as text are no source a line can be cited in.
	if (draft.body.includes("\u0000")) return undefined;
	const outcome = await sealSource({
		sessionDir: target.sessionDir,
		runId: target.runId,
		lane: target.lane,
		agentId: target.agentId,
		toolCallId: event.toolCallId,
		kind: draft.kind,
		body: draft.body,
		truncated: draft.truncated,
		origin: draft.origin,
		...(draft.columnCut === true ? { columnCut: true as const } : {}),
		...(ports.now === undefined ? {} : { now: ports.now() }),
	});
	if (outcome.kind === "full") return ports.firstFullNotice(target) ? sealFullNotice(outcome.reason) : undefined;
	if (outcome.kind === "failed") return undefined;
	return sealNotice(outcome.meta, sourceFile(target.sessionDir, target.runId, outcome.meta.id), draft.whole === true);
}
