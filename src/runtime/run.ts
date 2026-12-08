import { closeSync, constants as fsConstants, openSync } from "node:fs";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import * as path from "node:path";
import { shortHash } from "../config/canonical.ts";
import { writeJsonAtomic } from "../fsutil.ts";
import { assertSessionPathSafe, sessionStateDir } from "../session-scope.ts";
import { docsEnabled } from "../policy/docs.ts";
import { formatUsd, usableRole } from "../policy/spawn.ts";
import { LANE_ROLES, ROLE_STAND_INS, roleTitle, workerRange } from "../roles.ts";
import type { LaneKind, RoleId, RunRecord, RunWaitingState, StormConfig, WaitCause } from "../types.ts";
import { END_STATUS } from "./rounds.ts";

/** What a lane kind covers beyond its name, where the role alone does not say it. */
const LANE_NOTE: Partial<Record<LaneKind, string>> = { run: "builds, device runs, waits" };

/** The agent doing a role's work in this team: the role's own, else its nearest usable stand-in's. */
function agentFor(config: StormConfig, roleId: RoleId): string | undefined {
	const id = usableRole(config, roleId) ? roleId : ROLE_STAND_INS[roleId].find(r => usableRole(config, r));
	return id === undefined ? undefined : config.roles[id]?.agent;
}

/** `explore→storm-explorer, …`: each lane kind's role, falling back along `ROLE_STAND_INS` when it is not usable. */
function laneRoles(config: StormConfig): string {
	return Object.entries(LANE_ROLES)
		.flatMap(([kind, roleId]) => {
			const agent = agentFor(config, roleId);
			if (agent === undefined) return [];
			const note = LANE_NOTE[kind as LaneKind];
			return [`${kind}${note ? ` (${note})` : ""}→${agent}`];
		})
		.join(", ");
}

/** Storm's own state under one native session's captured store: `<sessionDir>/state`. Never the target work tree. */
export function stateDir(sessionDir: string): string {
	return sessionStateDir(sessionDir);
}

export function runsDir(sessionDir: string): string {
	return path.join(stateDir(sessionDir), "runs");
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** UTC timestamp and a compact 64-bit suffix; run-derived worker addresses stay within the host's name bounds. */
export function newRunId(now: number): string {
	const d = new Date(now);
	const date = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
	const time = `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
	const tail = randomBytes(8).readBigUInt64BE().toString(36).padStart(13, "0");
	return `run-${date}-${time}-${tail}`;
}

// Run ids become file names; anything else could escape runs/.
const RUN_ID = /^run-[0-9A-Za-z-]+$/;

/** Whether a string is a run id this module stores as a file name. */
export function isRunId(value: string): boolean {
	return RUN_ID.test(value);
}

/** The session-store-relative run record path, for text that must point at a record without copying it. */
export function runRecordRef(runId: string): string | undefined {
	return isRunId(runId) ? `state/runs/${runId}.json` : undefined;
}

function runFile(sessionDir: string, runId: string): string | undefined {
	return isRunId(runId) ? path.join(runsDir(sessionDir), `${runId}.json`) : undefined;
}

const RUN_STATUSES: readonly string[] = ["running", "done", "ended", "budget-exceeded", "stopped"];

function isRunRecord(value: unknown): value is RunRecord {
	if (typeof value !== "object" || value === null) return false;
	const v = value as Record<string, unknown>;
	return (
		v.schema === "storm.run/v1" &&
		typeof v.runId === "string" &&
		typeof v.startedAt === "string" &&
		typeof v.status === "string" &&
		RUN_STATUSES.includes(v.status) &&
		typeof v.costUsd === "number" &&
		Array.isArray(v.spawns)
	);
}

export async function writeRun(sessionDir: string, run: RunRecord): Promise<void> {
	const file = runFile(sessionDir, run.runId);
	if (!file) throw new Error(`잘못된 실행 id입니다: ${run.runId}`);
	await assertSessionPathSafe(sessionDir, file);
	await writeJsonAtomic(file, run);
}

/** A new id is exclusive across the profile, including after old records are pruned. Never replaces a record. */
export async function publishRun(sessionDir: string, run: RunRecord, beforePublish: () => void): Promise<void> {
	const file = runFile(sessionDir, run.runId);
	if (file === undefined) throw new Error("잘못된 실행 ID입니다");
	await assertSessionPathSafe(sessionDir, file);
	const storm = path.dirname(path.dirname(sessionDir));
	const root = path.join(storm, "run-ids");
	await fs.mkdir(root, { recursive: true, mode: 0o700 });
	const [realRoot, realProfile] = await Promise.all([fs.realpath(root), fs.realpath(path.dirname(storm))]);
	if (realRoot !== path.join(realProfile, "storm", "run-ids")) throw new Error("실행 ID 저장소가 프로필 밖으로 연결되어 있습니다");
	const claim = path.join(realRoot, run.runId);
	let claimed = false;
	try {
		await writeJsonAtomic(file, run, () => {
			beforePublish();
			const fd = openSync(claim, "wx", 0o600);
			claimed = true;
			closeSync(fd);
		}, true);
	} catch (error) {
		if (claimed) await fs.rm(claim, { force: true }).catch(() => undefined);
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`이미 사용된 실행 ID입니다: ${run.runId}`);
		throw error;
	}
}

/** Discard a provisional start after its writer is done, if the exact start still owns this record. */
export async function discardStartRecord(sessionDir: string, run: Pick<RunRecord, "runId" | "startedAt">): Promise<void> {
	const file = runFile(sessionDir, run.runId);
	if (file === undefined) return;
	const current = await readRunJson(sessionDir, file);
	if (!isRunRecord(current) || current.runId !== run.runId || current.startedAt !== run.startedAt || current.status !== "running") return;
	await fs.rm(file, { force: true });
}

/** One run record is bounded before parsing: a large, replaced or non-regular file is not a record. */
export const RUN_RECORD_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Reads a bounded regular file without following a symlink or parsing a torn prefix. An atomic rename between
 * `lstat` and `open` can expose the next complete snapshot: recheck the managed path and try that read once more,
 * without trusting a descriptor whose identity disagrees with the lookup.
 */
async function readRunJson(sessionDir: string, file: string): Promise<unknown> {
	for (let attempt = 0; attempt < 2; attempt++) {
		await assertSessionPathSafe(sessionDir, file);
		let before;
		try {
			before = await fs.lstat(file);
		} catch {
			return undefined;
		}
		if (!before.isFile() || before.size > RUN_RECORD_MAX_BYTES) return undefined;
		let handle: FileHandle;
		try {
			handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
		} catch {
			return undefined;
		}
		try {
			const after = await handle.stat();
			if (!after.isFile() || after.size > RUN_RECORD_MAX_BYTES) return undefined;
			if (after.dev !== before.dev || after.ino !== before.ino) continue;
			if (after.size !== before.size) return undefined;
			const buffer = Buffer.alloc(after.size + 1);
			let read = 0;
			for (;;) {
				const next = await handle.read(buffer, read, buffer.length - read, read);
				if (next.bytesRead === 0) break;
				read += next.bytesRead;
				if (read === buffer.length) break;
			}
			if (read !== after.size) return undefined;
			return JSON.parse(buffer.subarray(0, read).toString("utf8"));
		} catch {
			return undefined;
		} finally {
			await handle.close().catch(() => undefined);
		}
	}
	return undefined;
}

/** The causes a stored wait may carry; any other value is not a wait this version wrote. */
const WAIT_CAUSES: readonly string[] = ["stalled", "blocked", "interrupt", "send-failed", "job-fence", "lease", "config"];

function isTime(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function normalizeWaiting(value: unknown): RunWaitingState | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const v = value as Record<string, unknown>;
	if (!isTime(v.since) || typeof v.cause !== "string" || !WAIT_CAUSES.includes(v.cause)) return undefined;
	const round = typeof v.round === "number" && Number.isFinite(v.round) ? Math.max(0, Math.trunc(v.round)) : 0;
	// A `config` wait names why the plan does not fit the team config; views read it, so a readable short string stays.
	const reason = typeof v.reason === "string" && v.reason.trim() !== "" ? v.reason : undefined;
	return {
		since: v.since,
		cause: v.cause as WaitCause,
		round,
		...(isTime(v.idleSince) ? { idleSince: v.idleSince } : {}),
		...(reason === undefined ? {} : { reason }),
	};
}

function normalizeConfigHistory(value: unknown): NonNullable<RunRecord["configHistory"]> | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: { hash: string; until: string }[] = [];
	for (const item of value) {
		if (typeof item !== "object" || item === null) return undefined;
		const entry = item as Record<string, unknown>;
		if (typeof entry.hash !== "string" || entry.hash === "" || !isTime(entry.until)) return undefined;
		out.push({ hash: entry.hash, until: entry.until });
	}
	return out;
}

/**
 * A stored record is normalized, never rejected: an optional field this version cannot use is dropped so an older or
 * damaged record stays readable and resumable. The six required fields were already checked by `isRunRecord`.
 */
export function normalizeRun(run: RunRecord): RunRecord {
	const out: RunRecord = { ...run };
	if (out.status !== "running") delete out.waiting;
	else {
		const waiting = normalizeWaiting(out.waiting);
		if (waiting === undefined) delete out.waiting;
		else out.waiting = waiting;
	}
	if (typeof out.pausedMs !== "number" || !Number.isFinite(out.pausedMs) || out.pausedMs < 0) delete out.pausedMs;
	const history = normalizeConfigHistory(out.configHistory);
	if (history === undefined) delete out.configHistory;
	else out.configHistory = history;
	return out;
}

export async function readRun(sessionDir: string, runId: string): Promise<RunRecord | undefined> {
	const file = runFile(sessionDir, runId);
	if (!file) return undefined;
	const value = await readRunJson(sessionDir, file);
	return isRunRecord(value) && value.runId === runId ? normalizeRun(value) : undefined;
}

/** Ids of the run records on disk, oldest first (run ids sort by start time). */
export async function runIds(sessionDir: string): Promise<string[]> {
	const dir = runsDir(sessionDir);
	await assertSessionPathSafe(sessionDir, dir);
	try {
		const names = await fs.readdir(dir);
		return names.flatMap(n => (n.endsWith(".json") && RUN_ID.test(n.slice(0, -5)) ? [n.slice(0, -5)] : [])).sort();
	} catch {
		return [];
	}
}

/** Newest finished run by startedAt; unreadable files are skipped. */
export async function lastRun(sessionDir: string): Promise<RunRecord | undefined> {
	const runs = await Promise.all((await runIds(sessionDir)).map(id => readRun(sessionDir, id)));
	let best: RunRecord | undefined;
	let bestAt = Number.NEGATIVE_INFINITY;
	for (const run of runs) {
		if (!run || run.status === "running") continue;
		const at = Date.parse(run.startedAt);
		const key = Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
		if (!best || key > bestAt || (key === bestAt && run.runId > best.runId)) {
			best = run;
			bestAt = key;
		}
	}
	return best;
}

/** Run files retention keeps by default; the resume pointer collection is bounded by the same number. */
export const RUN_KEEP = 50;

/**
 * Keeps the newest `keep` run files. A record still marked running is never deleted by retention, and neither is an id
 * the caller protects: a run-end caller passes `protectedResumeRunIds(sessionDir, target)` from `resume.ts` so
 * trusted unfinished runs stay. Only `run-*.json` files are candidates: other files in `runs/` are left alone.
 */
export async function pruneRuns(sessionDir: string, keep = RUN_KEEP, protect: readonly string[] = []): Promise<void> {
	const ids = (await runIds(sessionDir)).reverse();
	const guarded = new Set(protect);
	await Promise.all(
		ids.slice(Math.max(0, keep)).map(async id => {
			if (guarded.has(id)) return;
			// A run whose process is still alive cannot be known to be finished here: keep its record until it stops.
			const run = await readRun(sessionDir, id);
			if (run?.status === "running") return;
			const file = path.join(runsDir(sessionDir), `${id}.json`);
			await assertSessionPathSafe(sessionDir, file);
			await fs.rm(file, { force: true });
		}),
	);
}

/** How much of a request a run record keeps for a later run to resume from. */
export const REQUEST_LIMIT = 20_000;

// END_STATUS is keyed by the current reasons; a run record from disk may carry a retired one, which has no status.
const END_STATUS_BY_NAME = END_STATUS as Readonly<Record<string, string | undefined>>;

/** A run a later run can continue: it stopped unfinished and kept its request. */
export function resumableRun(run: RunRecord | undefined): run is RunRecord & { request: string } {
	if (run === undefined || typeof run.request !== "string" || run.request.length === 0) return false;
	if (run.status !== "stopped" && run.status !== "budget-exceeded") return false;
	const reason = run.endReason;
	return reason === undefined || (reason !== "start-failed" && END_STATUS_BY_NAME[reason] === "stopped");
}

/** The run this one continues, as much of it as the handoff needs. */
export interface ResumeInfo {
	runId: string;
	endReason?: string;
	turns?: number;
	/** Length of the stored request: the limit is named when the record itself holds no more. */
	requestLength?: number;
	/** The user's words when they asked to resume, not part of the task. */
	said?: string;
	/**
	 * Present when the old record's accepted proof was revalidated into this run: counts of what survives, plus a
	 * short list of lanes still open. Counts only — the old record is never replayed into the handoff.
	 */
	checkpoint?: { kept: number; reopened: number; blocked: number; laneNames?: readonly string[]; planUnavailable?: true };
	/** What the goal's earlier runs used, this run excluded; budget and limits keep their per-run meaning. */
	goal?: { runs: number; usd: number; ms: number; turns: number };
}

/** Still-open lanes a restored handoff names, and one name's bound. */
const RESUME_OPEN_LANES = 8;
const RESUME_OPEN_LANE_CHARS = 60;
/** The user's sentence is a note, not a second task. */
const RESUME_SAID_CHARS = 1_000;

/** The user's sentence in one line, short enough to stay a note. */
function resumeSaid(said: string | undefined): string | undefined {
	if (said === undefined) return undefined;
	const text = said.replace(/\s+/g, " ").trim();
	if (!text) return undefined;
	return `On resuming the user said: ${text}`.slice(0, RESUME_SAID_CHARS);
}

/** Counts from a stored record are labels: never negative, never fractional, never NaN. */
function resumeCount(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/** One short still-open lane list; a stored name is a label, so controls and extra lines are removed. */
function checkpointLanes(names: readonly string[] | undefined): string[] {
	if (!Array.isArray(names)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const name of names) {
		if (typeof name !== "string") continue;
		const clean = name
			.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029<>]/g, " ")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, RESUME_OPEN_LANE_CHARS);
		if (clean === "" || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
		if (out.length === RESUME_OPEN_LANES) break;
	}
	return out;
}

/**
 * What a restored checkpoint contributes: how much proof survived and which lanes are still open. The detailed old
 * plan is deliberately not replayed — the plan was re-validated and seeded, and imported rows already carry their
 * evidence; only counts and a short open list help the director choose the next round.
 */
function checkpointBlock(checkpoint: NonNullable<ResumeInfo["checkpoint"]>): string[] {
	const lanes = checkpointLanes(checkpoint.laneNames);
	return [
		`Checkpoint restored: kept ${resumeCount(checkpoint.kept)} accepted, reopened ${resumeCount(checkpoint.reopened)}, blocked ${resumeCount(checkpoint.blocked)}.`,
		...(lanes.length === 0 ? [] : [`Still open: ${lanes.join(", ")}`]),
	];
}

/** The goal's use before this run, as one line; a stored value that is not a finite non-negative number counts as 0. */
function goalLine(goal: NonNullable<ResumeInfo["goal"]>): string {
	const runs = resumeCount(goal.runs);
	const usd = Number.isFinite(goal.usd) ? Math.max(0, goal.usd) : 0;
	const minutes = Math.round((Number.isFinite(goal.ms) ? Math.max(0, goal.ms) : 0) / 60_000);
	return `Goal so far (earlier runs): ${runs} ${runs === 1 ? "run" : "runs"}, ${formatUsd(usd)}, ${minutes} min, ${resumeCount(goal.turns)} rounds.`;
}

/** What the director of a resumed run reads before the team: the old run, where it stopped, and what still holds. */
function resumeBlock(resume: ResumeInfo): string[] {
	const rounds = resumeCount(resume.turns ?? 0);
	// Both came from the session store: an id that is not a run id or a reason this version does not know is not shown.
	const subject = RUN_ID.test(resume.runId) ? `run ${resume.runId}` : "the earlier run";
	const reason =
		resume.endReason !== undefined && Object.hasOwn(END_STATUS, resume.endReason) ? ` (${resume.endReason})` : "";
	const header = `Continues ${subject}, which stopped${reason} after ${rounds} rounds.`;
	const said = resumeSaid(resume.said);
	const limit = resume.requestLength === REQUEST_LIMIT ? ["The stored request was cut at 20,000 characters."] : [];
	return [
		header,
		...(resume.goal === undefined ? [] : [goalLine(resume.goal)]),
		...(resume.checkpoint === undefined ? [] : checkpointBlock(resume.checkpoint)),
		resume.checkpoint === undefined || resume.checkpoint.planUnavailable === true
			? "The old plan could not be restored. Check `storm status` for remaining requirements and submit a plan."
			: "Accepted results restored from the checkpoint need no new work. Read `storm status` for the open lanes and results before planning anything.",
		...limit,
		...(said ? [said] : []),
	];
}

/** The history block's own bound, on top of the producer's: markup and line breaks never pass through. */
const HISTORY_CHARS = 1_200;
const HISTORY_LINES = 14;

/**
 * A prior run's final facts as clearly historical data. Each line is made single-line and stripped of angle brackets
 * here too, so the block can never close the surrounding run tag or add a rule of its own.
 */
function historyBlock(history: { text: string; followUp?: boolean } | undefined): string[] {
	if (history === undefined || typeof history.text !== "string") return [];
	const lines = history.text
		.split("\n")
		.map(text => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/[<>]/g, " ").trim())
		.filter(text => text !== "")
		.slice(0, HISTORY_LINES);
	if (lines.length === 0) return [];
	const lead = history.followUp === true
		? ["New scope chosen after the earlier run below; nothing of it is restored."]
		: [];
	let used = 0;
	const kept: string[] = [];
	for (const text of lines) {
		if (used + text.length > HISTORY_CHARS) break;
		kept.push(text);
		used += text.length + 1;
	}
	return [...lead, ...kept];
}

/**
 * The decision point of a director about to stop, in the run contract: the specific check to make, and what a refusal
 * means. Pinned by tests through this constant, not through its words.
 */
export const DECIDE_BEFORE_STOP =
	"Before stopping, check each lane and result against evidence, or report the blocker. A refused call stays refused: read why, change it.";

/**
 * The run contract's rule about the director's own edits: path tools are open when Storm can order them against the
 * team's writers; a refusal names the writer to wait for, so this line teaches the rule and not the exceptions. Pinned
 * by tests through this constant, not through its words.
 */
export const DIRECTOR_EDIT_RULE =
	"- Fix files yourself with edit/write.";

/** The one line about routine work, only for a team that has a usable cheaper code role (`storm-quick`). */
export function routineEditRule(agent: string): string {
	return `- Routine, well-specified edits can go to cheaper \`${agent}\`.`;
}

/**
 * The message that starts a Storm run: the task, the team and the few rules the director needs up front. Enforced
 * rules are taught by their block reasons, so each has at most one clause here. `maxRounds` is the run's whole round
 * budget, fixed by the controller when the run starts; an uncapped run has none and names no maximum. `resume` names
 * the run this one continues. Everything sits in one XML section: omp's keyword matcher skips those, so neither this text nor the task can attach an omp workflow
 * notice (whose instructions contradict what Storm enforces).
 */
export function buildHandoff(input: {
	runId: string;
	config: StormConfig;
	hash: string;
	task: string;
	maxRounds?: number;
	resume?: ResumeInfo;
	/**
	 * The bounded final facts of the run this one resumes or explicitly follows (`closeoutHandoff`). Shown as history
	 * only: a follow-up restores nothing of that run, and a resume restores only what its checkpoint revalidated.
	 */
	history?: { text: string; followUp?: boolean };
}): string {
	const { config } = input;
	const team = Object.entries(config.roles).flatMap(([id, role]) => {
		if (!usableRole(config, id)) return [];
		const max = workerRange(id, role).max;
		return [`- ${role.agent}: ${roleTitle(id)}, up to ${max} ${max === 1 ? "worker" : "workers"}`];
	});
	const isolated = config.isolation === "isolated";
	const quick = usableRole(config, "quick")?.agent;
	const rules = [
		DIRECTOR_EDIT_RULE,
		...(quick ? [routineEditRule(quick)] : []),
		`- Before spawning use \`storm plan\`; non-review lanes need \`results\`. Kinds: ${laneRoles(config)}.`,
		"- Cite file:line or command/exit/log: results are read from it.",
		isolated
			? "- `isolated: true`: a separate checkout apart from a branch; changes land only as omp applies them. An isolated review must match the integrated tree to verify. Follow up: a new agent reads `agent://<id>`."
			: "- Share this checkout, reviewer too. Only independent lanes set `isolationReason`; work stays outside. Follow up: `write agent://<id>`; if refused, a new agent reads `agent://<id>`.",
		`- ${DECIDE_BEFORE_STOP}`,
	];
	if (config.jobs?.length) {
		rules.push(`- Approved project jobs: ${JSON.stringify(config.jobs.map(job => job.name))}. Plan kind run with job and use storm execute instead of spawning a worker.`);
	}
	const reviewer = usableRole(config, "reviewer")?.agent;
	if (reviewer) {
		const check = `- Storm checks the run: changes, including shell edits, need a later \`correct\` verdict from \`${reviewer}\`; an open P0 blocks it${docsEnabled(config) ? ", doc findings included" : ""}.`;
		rules.push(
			input.maxRounds === undefined
				? `${check} Without one Storm sends you back.`
				: input.maxRounds === 1
					? `${check} Without one the run ends unverified.`
					: `${check} Without one Storm sends you back, up to ${input.maxRounds} rounds.`,
		);
	}
	// A quiet turn waits for the user; the last round is the exception, since that turn ends the run.
	if (input.maxRounds !== 1) {
		rules.push("- If you stop with nothing changed, the run stays open and waits for the user; say what you need from them.");
	}
	if (config.budget) {
		// Spend is seen after it happens: once the observed total reaches the limit no new worker starts and no work message goes to an idle worker (a quiet
		// progress note does), and under stop the director's turn is aborted. Work already running is not stopped, so the text claims no more than that.
		const past = config.budget.onExceed === "stop" ? "no new work starts and your turn is aborted" : "no new work starts";
		rules.push(`- Budget: ${formatUsd(config.budget.perRunUsd)} per run; at that observed spend ${past}.`);
	}
	const resume = input.resume ? resumeBlock(input.resume) : [];
	const history = historyBlock(input.history);
	return [
		`<storm-run id="${input.runId}" config="${shortHash(input.hash)}">`,
		"Task:",
		input.task,
		...(resume.length ? ["", ...resume] : []),
		...(history.length ? ["", ...history] : []),
		"",
		"Team (spawn only these):",
		...team,
		"Rules:",
		...rules,
		"</storm-run>",
	].join("\n");
}
