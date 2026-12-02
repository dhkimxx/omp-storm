/**
 * The run's starting state, fixed once at the start and once more at the plan (4.1).
 *
 * A result is judged against the bytes the run started with, not against whatever is on disk when an attempt is
 * prepared (T01): a file the user already had dirty cannot satisfy a change requirement unchanged, and a file the
 * director created or rewrote after the start is not a worker's work. `pathStates` caches one raw state per declared
 * path; `ensureBaselineForLane` assembles the per-result `ResultBaseline` the evaluator already trusts from that cache,
 * so path parsing, identities and digests have exactly one implementation (`result-evidence.ts`).
 *
 * All git reads share `gitRead` (`tree.ts`) and therefore `-c diff.autoRefreshIndex=false`: Storm observes the tree
 * without rewriting `.git/index` or taking its lock. Any missing exec, missing base commit, timeout, item ceiling or
 * git failure sets `truncated`, which drops every positive git inference; the declaration-time disk snapshot remains
 * the fail-closed fallback (4.1.3).
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { parseLaneResults } from "../plan/validate.ts";
import type { Exec, PlanLane, PlanLaneResult, RunPlan, StormConfig } from "../types.ts";
import type { AttemptArtifactMode } from "./attempt-bridge.ts";
import {
	RESULT_BASELINE_SCHEMA,
	readContained,
	resolveResultLimits,
	resultBaselineDigest,
	resultContractIdentity,
	type BaselineCapture,
	type FileState,
	type ReadBudget,
	type ResultBaseline,
	type ResultBaselineEntry,
	type ResultEvidenceLimits,
} from "./result-evidence.ts";
import { gitRead } from "./tree.ts";

/** The whole run-start read's budget: three listings, not the `agent_end` path. */
export const RUN_BASELINE_TIMEOUT_MS = 5_000;
/** Git evidence for a later declaration read: per call, and the disk snapshot is the fallback when it runs out. */
const DECLARED_GIT_TIMEOUT_MS = 2_000;
/** The starting dirty/exception summary stays small; past this many entries every path falls back to disk. */
const MAX_SUMMARY_PATHS = 256;
/** One `ls-files` call carries at most this many paths, so a large plan does not approach ARG_MAX. */
const TAG_CHUNK = 128;

export interface BaselinePathState {
	readonly state: "absent" | "file" | "unsafe";
	readonly bytes: number;
	readonly digest: string;
	readonly truncated: boolean;
	readonly detail?: string;
}

export interface RunBaselineSnapshot {
	readonly root: string;
	readonly baseCommit?: string;
	/** Changed or untracked paths at the start (`git diff <base>`, `ls-files --others`). */
	readonly dirtyPaths: ReadonlySet<string>;
	/** Tracked paths whose `ls-files` tag is not `'H'`: skip-worktree, assume-unchanged, unmerged, ... */
	readonly nonStandardTrackedPaths: ReadonlySet<string>;
	/** No positive git inference is trustworthy; every declaration falls back to its disk snapshot. */
	readonly truncated: boolean;
	readonly pathStates: Map<string, BaselinePathState>;
	readonly laneErrors: Map<string, string>;
}

interface RunBaselineOptions {
	exec?: Exec;
	root: string;
	baseCommit?: string;
	plan?: RunPlan;
	config?: StormConfig;
	deadlineMs?: number;
}

const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");

function budgetOf(deadlineMs: number | undefined): number {
	if (deadlineMs === undefined || !Number.isFinite(deadlineMs)) return RUN_BASELINE_TIMEOUT_MS;
	return Math.max(0, Math.min(Math.floor(deadlineMs), RUN_BASELINE_TIMEOUT_MS * 6));
}

/** `ls-files -t|-v -z` entries are `<tag> <path>`; a non-`'H'` tag anywhere wins. */
function collectTags(tags: Map<string, string>, text: string): void {
	for (const entry of text.split("\0")) {
		if (entry.length < 3 || entry[1] !== " ") continue;
		const tag = entry[0];
		const file = entry.slice(2);
		if (tag !== "H") tags.set(file, tag);
		else if (!tags.has(file)) tags.set(file, "H");
	}
}

/**
 * `-t` marks skip-worktree as `'S'` but reports assume-unchanged as `'H'` on current git, while `-v` marks it `'h'`;
 * reading both unions the non-standard set instead of trusting one letter.
 */
async function trackedTags(exec: Exec, root: string, files: readonly string[], deadline: number): Promise<Map<string, string>> {
	const tags = new Map<string, string>();
	for (let index = 0; index < files.length; index += TAG_CHUNK) {
		if (Date.now() >= deadline) break;
		const chunk = files.slice(index, index + TAG_CHUNK);
		const [t, v] = await Promise.all([
			gitRead(exec, root, ["ls-files", "-t", "-z", "--", ...chunk], deadline),
			gitRead(exec, root, ["ls-files", "-v", "-z", "--", ...chunk], deadline),
		]);
		// Without `-t` this chunk has no positive evidence: the caller falls back to a disk snapshot.
		if (t === undefined) continue;
		collectTags(tags, t.stdout);
		if (v !== undefined) collectTags(tags, v.stdout);
	}
	return tags;
}

function pathStateOf(state: FileState): BaselinePathState | undefined {
	if (state.kind === "budget") return undefined;
	if (state.kind === "absent") return { state: "absent", bytes: 0, digest: "", truncated: false };
	if (state.kind === "file") {
		return { state: "file", bytes: state.bytes, digest: state.digest, truncated: state.truncated };
	}
	const detail = state.kind === "directory" ? "directory" : state.kind === "symlink" ? "symbolic-link" : state.detail;
	return { state: "unsafe", bytes: 0, digest: "", truncated: false, detail };
}

/** `git cat-file --filters` bytes under the same prefix-digest and per-read byte rules as `readContained`. */
function filteredState(stdout: string, limits: { fileBytes: number }, budget: ReadBudget): BaselinePathState | undefined {
	if (budget.remaining <= 0) return undefined;
	// pi.exec only gives decoded text, so U+FFFD means non-UTF-8 bytes were mangled; fall back to the disk snapshot.
	if (stdout.includes("\uFFFD")) return undefined;
	const raw = Buffer.from(stdout, "utf8");
	const limit = Math.min(limits.fileBytes, budget.remaining);
	const content = raw.subarray(0, Math.min(raw.length, limit));
	budget.remaining -= content.length;
	return { state: "file", bytes: raw.length, digest: sha256(content), truncated: raw.length > limit };
}

/** Every declared path of one lane: result paths plus the lane's authorized files, first spelling wins. */
function declaredPaths(lane: PlanLane): string[] {
	const paths = new Set<string>();
	for (const result of lane.results ?? []) if (result.path !== undefined) paths.add(result.path);
	for (const file of lane.files ?? []) paths.add(file);
	return [...paths];
}

interface LaneTarget {
	result: PlanLaneResult;
	path: string;
}

/** The path targets `captureSharedBaseline` would read for this lane, deduplicated by result id and path. */
function laneTargets(results: readonly PlanLaneResult[], files: readonly string[], artifactMode: AttemptArtifactMode): LaneTarget[] {
	const targets: LaneTarget[] = [];
	const seen = new Set<string>();
	const add = (result: PlanLaneResult, file: string): void => {
		const key = `${result.id}\0${file}`;
		if (seen.has(key)) return;
		seen.add(key);
		targets.push({ result, path: file });
	};
	for (const result of results) {
		if (result.kind === "change") {
			if (result.path !== undefined) add(result, result.path);
			else for (const file of files) add(result, file);
		} else if (result.kind === "artifact" && artifactMode === "shared" && result.path !== undefined) {
			add(result, result.path);
		}
	}
	return targets;
}

function laneProblem(lane: PlanLane, limits: { paths: number }): string | undefined {
	const files = new Set(lane.files ?? []);
	if (files.size > limits.paths) return `레인 files가 ${limits.paths}개를 넘습니다.`;
	// Change targets do not depend on artifact mode; artifact targets are checked when the lane's actual mode is known.
	const changes = laneTargets(lane.results ?? [], [...files], "isolated").length;
	if (changes > limits.paths) return `사전 기준선 경로가 ${limits.paths}개를 넘습니다.`;
	return undefined;
}

async function resolveRoot(root: string): Promise<string> {
	try {
		return await fs.realpath(root);
	} catch {
		return root;
	}
}

interface StartSummary {
	dirty: Set<string>;
	nonStandard: Set<string>;
}

/**
 * The start commit's dirty and non-standard tracked paths, or `undefined` when any read fails or a listing passes the
 * ceiling: `truncated` then drops every later positive inference.
 */
async function startSummary(exec: Exec, root: string, base: string, deadline: number): Promise<StartSummary | undefined> {
	const [changed, untracked, tagsT, tagsV] = await Promise.all([
		gitRead(exec, root, ["diff", base, "--name-only", "-z"], deadline),
		gitRead(exec, root, ["ls-files", "--others", "--exclude-standard", "-z"], deadline),
		gitRead(exec, root, ["ls-files", "-t", "-z"], deadline),
		gitRead(exec, root, ["ls-files", "-v", "-z"], deadline),
	]);
	if (changed === undefined || untracked === undefined || tagsT === undefined) return undefined;
	const dirty = new Set([
		...changed.stdout.split("\0").filter(name => name !== ""),
		...untracked.stdout.split("\0").filter(name => name !== ""),
	]);
	const tags = new Map<string, string>();
	collectTags(tags, tagsT.stdout);
	if (tagsV !== undefined) collectTags(tags, tagsV.stdout);
	const nonStandard = new Set([...tags].filter(([, tag]) => tag !== "H").map(([file]) => file));
	if (dirty.size > MAX_SUMMARY_PATHS || nonStandard.size > MAX_SUMMARY_PATHS) return undefined;
	return { dirty, nonStandard };
}

async function captureLanePaths(
	snapshot: RunBaselineSnapshot,
	lane: PlanLane,
	limits: Readonly<ResultEvidenceLimits>,
): Promise<void> {
	const missing = declaredPaths(lane).filter(file => !snapshot.pathStates.has(file));
	if (missing.length === 0) return;
	const budget: ReadBudget = { remaining: limits.totalBytes };
	for (const file of missing) {
		if (snapshot.pathStates.has(file)) continue;
		let state: FileState;
		try {
			state = await readContained(snapshot.root, file, limits, budget);
		} catch {
			snapshot.laneErrors.set(lane.name, "사전 기준선을 읽지 못했습니다.");
			return;
		}
		const summary = pathStateOf(state);
		if (summary === undefined) {
			snapshot.laneErrors.set(lane.name, "사전 기준선을 읽는 중 바이트 한도를 넘었습니다.");
			return;
		}
		snapshot.pathStates.set(file, summary);
	}
}

export async function captureRunBaseline(input: RunBaselineOptions): Promise<RunBaselineSnapshot> {
	const limits = resolveResultLimits(undefined);
	const root = await resolveRoot(input.root);
	const deadline = Date.now() + budgetOf(input.deadlineMs);
	const base = input.baseCommit === undefined || input.baseCommit === "" ? undefined : input.baseCommit;
	const summary = input.exec !== undefined && base !== undefined ? await startSummary(input.exec, root, base, deadline) : undefined;
	const snapshot: RunBaselineSnapshot = {
		root,
		...(base === undefined ? {} : { baseCommit: base }),
		dirtyPaths: summary?.dirty ?? new Set<string>(),
		nonStandardTrackedPaths: summary?.nonStandard ?? new Set<string>(),
		truncated: summary === undefined,
		pathStates: new Map(),
		laneErrors: new Map(),
	};
	if (input.plan !== undefined) {
		for (const lane of input.plan.lanes) {
			const problem = laneProblem(lane, limits);
			if (problem !== undefined) {
				snapshot.laneErrors.set(lane.name, problem);
				continue;
			}
			await captureLanePaths(snapshot, lane, limits);
		}
	}
	return snapshot;
}

/**
 * Positive evidence for one declaration-time path: `'clean'` means the standard tracked file is still identical to
 * `<base>` (exit code 0), so its current disk bytes are the start bytes too; `'changed'` means it changed since the base
 * (exit code 1) and the start bytes are restorable from `<base>:<path>` with filters. Everything else is no evidence.
 */
type PathEvidence = "clean" | "changed";

async function pathEvidence(
	exec: Exec,
	snapshot: RunBaselineSnapshot,
	files: readonly string[],
	deadline: number,
): Promise<Map<string, PathEvidence>> {
	const evidence = new Map<string, PathEvidence>();
	const base = snapshot.baseCommit;
	if (base === undefined || snapshot.truncated) return evidence;
	const eligible = files.filter(file => !snapshot.dirtyPaths.has(file) && !snapshot.nonStandardTrackedPaths.has(file));
	if (eligible.length === 0) return evidence;
	const tags = await trackedTags(exec, snapshot.root, eligible, deadline);
	for (const file of eligible) {
		if (tags.get(file) !== "H") continue;
		if (Date.now() >= deadline) break;
		const diff = await gitRead(exec, snapshot.root, ["diff", "--quiet", base, "--", file], deadline);
		if (diff === undefined) continue;
		if (diff.code === 0) {
			evidence.set(file, "clean");
			continue;
		}
		if (diff.code !== 1) continue;
		const present = await gitRead(exec, snapshot.root, ["cat-file", "-e", `${base}:${file}`], deadline);
		if (present?.code === 0) evidence.set(file, "changed");
	}
	return evidence;
}

async function captureDeclaredLane(
	snapshot: RunBaselineSnapshot,
	lane: PlanLane,
	exec: Exec | undefined,
	evidence: ReadonlyMap<string, PathEvidence>,
	limits: Readonly<ResultEvidenceLimits>,
): Promise<void> {
	const missing = declaredPaths(lane).filter(file => !snapshot.pathStates.has(file));
	if (missing.length === 0) return;
	const budget: ReadBudget = { remaining: limits.totalBytes };
	const deadline = Date.now() + DECLARED_GIT_TIMEOUT_MS;
	for (const file of missing) {
		if (snapshot.pathStates.has(file)) continue;
		let summary: BaselinePathState | undefined;
		if (evidence.get(file) === "changed" && exec !== undefined && snapshot.baseCommit !== undefined) {
			const restored = await gitRead(exec, snapshot.root, ["cat-file", "--filters", `--path=${file}`, `${snapshot.baseCommit}:${file}`], deadline);
			if (restored !== undefined && restored.code === 0) summary = filteredState(restored.stdout, limits, budget);
		}
		if (summary === undefined) {
			let state: FileState;
			try {
				state = await readContained(snapshot.root, file, limits, budget);
			} catch {
				snapshot.laneErrors.set(lane.name, "사전 기준선을 읽지 못했습니다.");
				return;
			}
			summary = pathStateOf(state);
		}
		if (summary === undefined) {
			snapshot.laneErrors.set(lane.name, "사전 기준선을 읽는 중 바이트 한도를 넘었습니다.");
			return;
		}
		snapshot.pathStates.set(file, summary);
	}
}

/**
 * Fixes every declared path that the start snapshot (or an earlier declaration) did not already have. A path that is
 * still identical to the start commit is read from disk; a standard tracked file that changed since the start is
 * restored from `<base>` with filters; every other path (new, ignored, skip-worktree/assume-unchanged, start-dirty,
 * truncated, non-git) is frozen at its declaration-time disk bytes.
 */
export async function captureDeclaredPaths(
	snapshot: RunBaselineSnapshot,
	input: { exec?: Exec; plan: RunPlan; config?: StormConfig },
): Promise<void> {
	const limits = resolveResultLimits(undefined);
	for (const lane of input.plan.lanes) {
		if (snapshot.laneErrors.has(lane.name)) continue;
		const problem = laneProblem(lane, limits);
		if (problem !== undefined) {
			snapshot.laneErrors.set(lane.name, problem);
			continue;
		}
	}
	const missing = new Set<string>();
	for (const lane of input.plan.lanes) {
		if (snapshot.laneErrors.has(lane.name)) continue;
		for (const file of declaredPaths(lane)) if (!snapshot.pathStates.has(file)) missing.add(file);
	}
	const evidence =
		input.exec === undefined || snapshot.truncated ? new Map<string, PathEvidence>() : await pathEvidence(input.exec, snapshot, [...missing], Date.now() + DECLARED_GIT_TIMEOUT_MS);
	for (const lane of input.plan.lanes) {
		if (snapshot.laneErrors.has(lane.name)) continue;
		await captureDeclaredLane(snapshot, lane, input.exec, evidence, limits);
	}
}

/**
 * The evaluator's pre-attempt manifest for one lane, assembled from the fixed path cache. It fails closed when the lane
 * had a capture error or when any target path was never captured: the caller must not start a worker without a before
 * state for every declared result.
 */
export function ensureBaselineForLane(
	snapshot: RunBaselineSnapshot,
	input: { lane: PlanLane; results: readonly PlanLaneResult[]; artifactMode: AttemptArtifactMode; config?: StormConfig },
): BaselineCapture {
	const limits = resolveResultLimits(undefined);
	const { lane } = input;
	const laneError = snapshot.laneErrors.get(lane.name);
	if (laneError !== undefined) return { ok: false, reason: laneError };
	const parsed = parseLaneResults(input.results, { config: input.config, path: `${lane.name}.results` });
	if (!parsed.ok) {
		const head = parsed.errors.slice(0, 3).join("; ");
		const rest = parsed.errors.length > 3 ? ` 외 ${parsed.errors.length - 3}건` : "";
		return { ok: false, reason: `레인 '${lane.name}' 결과 계약이 올바르지 않습니다: ${head}${rest}` };
	}
	const files = new Set(lane.files ?? []);
	if (files.size > limits.paths) return { ok: false, reason: `레인 files가 ${limits.paths}개를 넘습니다.` };
	const targets = laneTargets(parsed.results, [...files], input.artifactMode);
	if (targets.length > limits.paths) return { ok: false, reason: `사전 기준선 경로가 ${limits.paths}개를 넘습니다.` };
	const entries: ResultBaselineEntry[] = [];
	const missing = new Set<string>();
	for (const target of targets) {
		const state = snapshot.pathStates.get(target.path);
		if (state === undefined) {
			missing.add(target.path);
			continue;
		}
		entries.push({
			resultId: target.result.id,
			identity: resultContractIdentity(target.result),
			path: target.path,
			state: state.state,
			bytes: state.bytes,
			digest: state.digest,
			truncated: state.truncated,
			...(state.detail === undefined ? {} : { detail: state.detail }),
		});
	}
	if (missing.size > 0) {
		return { ok: false, reason: `사전 기준선에 포착되지 않은 경로가 있습니다: ${[...missing].sort().join(", ")}` };
	}
	const draft: Omit<ResultBaseline, "digest"> = {
		schema: RESULT_BASELINE_SCHEMA,
		lane: lane.name,
		capturedAt: new Date().toISOString(),
		entries,
	};
	return { ok: true, baseline: { ...draft, digest: resultBaselineDigest(draft) } };
}
