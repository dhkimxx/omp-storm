/**
 * The tree review task Storm attaches to the approved reviewer's first `task` of a review round: the exact rows to
 * judge, the paths the run recorded, the changes Storm cannot place, and the checks it runs itself.
 *
 * Pure and bounded: every value is scrubbed, each section has its own cap, and the whole brief is assembled within
 * `REVIEW_BRIEF_MAX_BYTES` by trimming sections in a fixed order. When the gate has nothing a tree verdict can settle,
 * there is no brief at all.
 */
import { clipBytes, scrub } from "./closeout.ts";
import { causeSentence, type Gate } from "./rounds.ts";

/** The whole brief is model context: bounded in UTF-8 bytes. */
export const REVIEW_BRIEF_MAX_BYTES = 1_536;

const ROW_LINES = 6;
const PATH_COUNT = 12;
const CRITERION_MAX_BYTES = 120;
const PATH_MAX_BYTES = 96;
const CHECK_NAME_MAX = 64;

type Unverified = Extract<Gate, { state: "unverified" }>;

/** One open `change` row the reviewer is asked to judge. */
export interface ReviewBriefRow {
	id: string;
	lane?: string;
	criterion?: string;
	/** The workspace-relative path Storm observed the row at, when it has one. */
	path?: string;
}

/** A lane that recorded changes: its authorized files are the paths Storm knows it wrote. */
export interface ReviewBriefLane {
	name?: string;
	files?: readonly string[];
}

export interface ReviewBriefInput {
	runId: string;
	gate: Unverified;
	/** Open change rows; empty when the tree itself moved with no reviewable row. */
	rows: readonly ReviewBriefRow[];
	/** Lanes that recorded changes this run. */
	lanes?: readonly ReviewBriefLane[];
	/** Changes no recorded path covers: a plan-less worker or the director's own edit. */
	unknownChanges?: number;
	/** Names of the checks Storm runs itself. */
	requiredChecks?: readonly string[];
}

/** Gate causes a tree review can settle (the same set `reviewDue` admits). */
const REVIEW_CAUSE: Partial<Record<Unverified["cause"], true>> = {
	"no-review": true,
	"stale-review": true,
	unbound: true,
	"no-proof": true,
};

const ENCODER = new TextEncoder();

/**
 * The review task, or `undefined` when a tree verdict has nothing to settle: no open change row and no tree-review
 * cause (a scoped answer submission alone is judged by its receipt, never by the tree).
 */
export function buildReviewBrief(input: ReviewBriefInput): string | undefined {
	const { gate, rows } = input;
	const reviewCause = REVIEW_CAUSE[gate.cause] === true;
	if (rows.length === 0 && !reviewCause) return undefined;

	const first = `[storm:review] Review task from Storm for run ${scrub(input.runId, 64)} (not a verdict). Judge the exact current work tree.`;
	const why = `Why: ${causeSentence(gate)}`;
	const last = "Finish with the verdict payload. A `correct` verdict counts only for this exact tree and only while no P0 is open.";

	const checks = (input.requiredChecks ?? []).map(name => scrub(name, CHECK_NAME_MAX)).filter(name => name !== "");
	// Row paths first: the row is the requirement; the lane's files widen it to what the worker could have written.
	const paths: string[] = [];
	const seenPath = new Set<string>();
	const addPath = (value: string | undefined): void => {
		if (value === undefined || value === "") return;
		if (seenPath.has(value)) return;
		seenPath.add(value);
		const safe = clipBytes(scrub(value, 10_000), PATH_MAX_BYTES);
		if (safe !== "") paths.push(safe);
	};
	for (const row of rows) addPath(row.path);
	for (const lane of input.lanes ?? []) for (const file of lane.files ?? []) addPath(file);
	const unknown = Number.isFinite(input.unknownChanges) ? Math.max(0, Math.floor(input.unknownChanges ?? 0)) : 0;

	const resultLines = (cap: number): string[] => {
		if (rows.length === 0) return [];
		const shown = rows.length > cap ? rows.slice(0, Math.max(0, cap - 1)) : rows;
		const lines = shown.map(row => {
			const lane = row.lane === undefined || row.lane.trim() === "" ? "" : ` lane ${scrub(row.lane, 40)}`;
			const criterion = row.criterion === undefined ? "" : clipBytes(scrub(row.criterion, 10_000), CRITERION_MAX_BYTES);
			const shownCriterion = criterion === "" ? "" : `: ${criterion}`;
			const path = row.path === undefined ? "" : ` (path ${clipBytes(scrub(row.path, 10_000), PATH_MAX_BYTES)})`;
			return `- ${scrub(row.id, 48)} [change]${lane}${shownCriterion}${path}`;
		});
		if (rows.length > cap) lines.push(`- … ${rows.length - Math.max(0, cap - 1)} more: storm status`);
		return lines;
	};
	const pathLine = (cap: number, countOnly: boolean): string[] => {
		if (paths.length === 0) return [];
		if (countOnly) return [`Changed paths this run recorded: ${paths.length}`];
		const shown = paths.slice(0, cap);
		const more = paths.length - shown.length;
		return [`Changed paths this run recorded: ${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`];
	};
	const unknownLine = unknown > 0 ? [`Changes with no recorded path: ${unknown} (diff against the run's base to find them)`] : [];
	const checkLine = (countOnly: boolean): string[] => {
		if (checks.length === 0) return [];
		return [countOnly ? `Required checks Storm runs itself: ${checks.length}` : `Required checks Storm runs itself (not your verdict): ${checks.join(", ")}`];
	};

	const assemble = (resultCap: number, pathCap: number, checksCountOnly: boolean, pathCountOnly: boolean): string =>
		[
			first,
			why,
			...(rows.length === 0 ? [] : ["Results to judge:", ...resultLines(resultCap)]),
			...pathLine(pathCap, pathCountOnly),
			...unknownLine,
			...checkLine(checksCountOnly),
			last,
		].join("\n");

	// The trimming order is fixed: check names, then paths to six, then results to three, then paths to a count.
	const attempts: [number, number, boolean, boolean][] = [
		[ROW_LINES, PATH_COUNT, false, false],
		[ROW_LINES, PATH_COUNT, true, false],
		[ROW_LINES, 6, true, false],
		[3, 6, true, false],
		[3, 6, true, true],
	];
	for (const [resultCap, pathCap, checksCountOnly, pathCountOnly] of attempts) {
		const text = assemble(resultCap, pathCap, checksCountOnly, pathCountOnly);
		if (ENCODER.encode(text).length <= REVIEW_BRIEF_MAX_BYTES) return text;
	}
	return assemble(3, 6, true, true);
}
