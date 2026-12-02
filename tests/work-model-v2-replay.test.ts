/**
 * WP15: the ordinary regression scenario of `docs/work-model-v2.md` section 9, replayed against the real run
 * controller, lane table and attempt collector.
 *
 * The director edits the target file itself, its turn ends, and the work is then handed to a verifier, a commit
 * helper, the independent reviewer and a push helper. Under the v2 work model none of those helper assignments is an
 * attempt on `update-guide`: only the reviewer's verdict moves the tree-observed row from `reviewable` to `accepted`,
 * and the helpers cannot reopen or downgrade it. A second replay shows the same edit reaching a verified run with a
 * single reviewer worker and no implementer spawn.
 *
 * Assertions read the run's own state and records: `state`, `origin`, `observedAfter`, `attemptId`, `dispatches`,
 * `endReason`. The tree is a real temporary Git work tree read through the same `treeAgainst` dep the extension uses;
 * the Git tree is constant across the commit so the commit itself cannot move the review binding.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { lanePolicy, type LanePolicy } from "../src/policy/capability.ts";
import { validatePlan } from "../src/plan/validate.ts";
import { resetAgents } from "../src/runtime/agents.ts";
import { AttemptCollector } from "../src/runtime/attempt-collector.ts";
import { resetCloseoutChoices } from "../src/runtime/closeout.ts";
import { resetLedger } from "../src/runtime/ledger.ts";
import { RunLanes } from "../src/runtime/lanes.ts";
import { treeFingerprint } from "../src/runtime/rounds.ts";
import { readRun } from "../src/runtime/run.ts";
import { treeAgainst } from "../src/runtime/tree.ts";
import type { StormToolInput } from "../src/tool/storm-tool.ts";
import type { AgentEntry, PlanLane, RunPlan, RunResult, StormConfig } from "../src/types.ts";
import { type FakeSession, fakeSession, until } from "./fake-session.ts";
import { agentEntry, teamOf } from "./fixtures.ts";
import { exec, gitRepo } from "./support.ts";
import { TEST_TIMINGS } from "./timings.ts";

type PlanInput = NonNullable<StormToolInput["plan"]>;
type LaneInput = PlanInput["lanes"][number];

const T0 = Date.parse("2026-11-20T09:00:00Z");
const TARGET = "docs/guide.md";
const READ_TOOLS = ["read", "grep", "find"];
/** The approved reviewer may run read commands; a shell reviewer is ordered like a writer (G1). */
const REVIEW_TOOLS = [...READ_TOOLS, "bash"];
const BODY_TOOLS = ["read", "write", "edit", "bash", "eval"];

const team: StormConfig = teamOf({ implementer: "fake/dev", explorer: "fake/look", reviewer: "fake/review" });

const lane = (name: string, role: "implementer" | "reviewer", extra: Partial<LaneInput> = {}): LaneInput => ({
	name,
	kind: role === "reviewer" ? "review" : "code",
	role,
	goal: `${name} goal`,
	...extra,
});

/** The fixture plan of section 9: one implementer lane with `update-guide`, one resultless review lane. */
const PLAN: PlanInput = {
	workers: { implementer: 1, reviewer: 1 },
	lanes: [
		lane("UpdateGuide", "implementer", {
			files: [TARGET],
			results: [{ id: "update-guide", kind: "change", criterion: "the guide reflects the change", path: TARGET }],
		}),
		lane("ReviewGuide", "reviewer"),
	],
};

interface Seen {
	lane: PlanLane | undefined;
	targetResults: readonly string[] | undefined;
	isolated: boolean;
}

/** What a placed call can answer, narrowed to the fields this replay reads. */
type TaskBinding =
	| { ok: true; input: Record<string, unknown>; notes?: string[] }
	| { ok: false; reason: string; code?: string; retry?: boolean };

let root: string;
let h: FakeSession;
let runId: string;
let lanes: RunLanes;
let plan: RunPlan;
let base: string;
let clock: { t: number };
/** omp's ledger of the run's subagents, as the controller reads it. */
let agents: AgentEntry[];
/** Placement classifications of the last call, in item order. */
let seen: Seen[] = [];
let callSerial = 0;
let collector: AttemptCollector;
let lastCallId = "";

beforeEach(async () => {
	root = await realpath(await mkdtemp(path.join(os.tmpdir(), "storm-wmv2-replay-")));
	await mkdir(path.join(root, "docs"), { recursive: true });
	await writeFile(path.join(root, "README.md"), "base\n");
	await gitRepo(root);
	base = (await treeAgainst(exec, root))!.base;
	resetLedger();
	resetAgents();
	clock = { t: T0 };
	agents = [];
	seen = [];
	callSerial = 0;
	h = fakeSession({
		root,
		config: team,
		agents,
		exec,
		tree: (target, at) => treeAgainst(exec, target, at),
		now: () => clock.t,
		timings: TEST_TIMINGS,
	});
	runId = await h.start({ task: "edit the guide" });
	const checked = validatePlan(h.config, PLAN, clock.t);
	expect(checked.errors).toEqual([]);
	plan = checked.plan!;
	lanes = h.controller.runLanes()!;
	expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
	collector = new AttemptCollector({
		port: {
			prepare: input => h.controller.prepareAttempt({ ...input, runId }),
			settle: input => h.controller.settleAttempt({ ...input, runId }),
			discard: input => h.controller.discardAttempt(input),
		},
		registry: () => ({ get: () => undefined, onChange: () => () => undefined }),
		now: () => clock.t,
	});
});

afterEach(async () => {
	if (h.controller.active() !== undefined) await h.controller.finish("shutdown");
	resetCloseoutChoices();
	resetLedger();
	resetAgents();
	await rm(root, { recursive: true, force: true });
});

const rowOf = (id: string): RunResult => h.controller.active()!.results!.find(candidate => candidate.id === id)!;
const policiesOf = (current: RunPlan): Map<string, LanePolicy> =>
	new Map(
		current.lanes.map(item => [
			item.name,
			lanePolicy({
				lane: item,
				tools: item.role === "reviewer" ? REVIEW_TOOLS : BODY_TOOLS,
				isolated: item.isolationReason !== undefined,
			}),
		]),
	);

/** One task call through the real placement, with the item classifications captured; it is placed only when accepted. */
function place(call: Record<string, unknown>): TaskBinding {
	seen = [];
	const callId = `call-${++callSerial}`;
	lastCallId = callId;
	clock.t += 1_000;
	const binding = lanes.assign(call, plan, h.config, {
		policies: policiesOf(plan),
		agents,
		callId,
		now: clock.t,
		decorate: entry => {
			seen.push({ lane: entry.lane, targetResults: entry.targetResults, isolated: entry.isolated });
			return undefined;
		},
	});
	return binding;
}

const handleOf = (binding: TaskBinding): string => {
	if (!binding.ok) throw new Error(binding.reason);
	const record = binding.input as { name?: unknown; tasks?: Array<{ name?: unknown }> };
	const name = record.tasks?.[0]?.name ?? record.name;
	if (typeof name !== "string") throw new Error("the placement has no host handle");
	return name;
};

/**
 * Admits and settles one helper assignment the way the extension does. A helper that names no lane is an Activity: the
 * collector never sees it, so no attempt or result row moves.
 */
function runActivity(name: string, agent: "storm-implementer" | "storm-reviewer", at: number): void {
	const binding = place({ agent, name, task: `${name} task` });
	const spawnKey = handleOf(binding);
	expect(lanes.admit({ spawnKey, agent, outcome: "routed" })).toBeUndefined();
	lanes.callEnded(lastCallId);
	const entry = agentEntry({ id: spawnKey, name: agent, role: agent === "storm-reviewer" ? "reviewer" : "implementer", state: "idle", requests: 1, lastActivityAt: at });
	agents.push(entry);
	lanes.releaseAgent(spawnKey);
}

/** The director's own edit, observed by the `turn_end` path (`releaseDirectorHolds` then `refreshDirectorTree`). */
async function directorEdit(): Promise<void> {
	await writeFile(path.join(root, TARGET), "# guide\n\nThe director wrote this paragraph.\n");
	await h.controller.refreshDirectorTree(runId);
}

/** A structured reviewer verdict bound to the current tree, as the approved reviewer's final yield produces. */
function reviewerVerdict(at: number, tree: string): AgentEntry {
	return {
		...agentEntry({
			id: "Rev",
			name: "storm-reviewer",
			role: "reviewer",
			state: "idle",
			requests: 1,
			lastActivityAt: at,
			review: { reviews: 1, passed: 1, failed: 0, findings: [0, 0, 0, 0] },
			lastVerdict: { at, correct: true, tree },
		}),
		reviewLog: [{ at, correct: true, findings: [], tree }],
	} as AgentEntry & { reviewLog: unknown[] };
}

const currentTree = async (): Promise<string> => {
	const reading = await treeAgainst(exec, root, base);
	if (reading === undefined) throw new Error("the work tree could not be read");
	return treeFingerprint(reading.state);
};

describe("the ordinary regression scenario of section 9", () => {
	test("a director edit followed by verify, commit, review and push keeps acceptance intact", async () => {
		await directorEdit();
		// The edit's own observation is the submission: no attempt, the tree labels, the director-edit source.
		expect(rowOf("update-guide")).toMatchObject({
			state: "reviewable",
			origin: "tree",
			attemptId: `tree:${runId}`,
			observedAfter: { kind: "director-edit" },
		});
		const tree = await currentTree();

		// A verify assignment that names neither lane nor result is an Activity: admitted and settled as one, it
		// changes nothing.
		runActivity("VerifyGuide", "storm-implementer", clock.t);
		expect(seen).toEqual([{ lane: undefined, targetResults: undefined, isolated: false }]);
		expect(rowOf("update-guide")).toMatchObject({ state: "reviewable", origin: "tree" });

		// The reviewer's shell holds the tree while it reads: a helper that names no lane is still an Activity, but its
		// shared write is ordered behind the reviewer (G1) and refused by name.
		const review = place({ agent: "storm-reviewer", name: "ReviewGuide", task: "independent review" });
		expect(review.ok).toBe(true);
		const reviewer = handleOf(review);
		expect(lanes.admit({ spawnKey: reviewer, agent: "storm-reviewer", outcome: "routed" })).toBe("ReviewGuide");
		// The resultless review lane is an Activity at the collector too: no dispatch and no attempt row.
		expect(await collector.admitSpawn({ runId, parentId: "main", spawnKey: reviewer, lane: plan.lanes.find(item => item.name === "ReviewGuide")!, artifactMode: "shared", startedAt: clock.t })).toEqual({ ok: true });
		expect(h.controller.active()?.dispatches ?? []).toEqual([]);
		lanes.callEnded(lastCallId);
		const helper = place({ agent: "storm-implementer", name: "CommitHelper", task: "commit the guide" });
		expect(helper).toMatchObject({ ok: false, code: "lane-write" });
		if (!helper.ok) expect(helper.reason).toContain("ReviewGuide");
		expect(rowOf("update-guide")).toMatchObject({ state: "reviewable", origin: "tree", attemptId: `tree:${runId}` });

		// The reviewer settles and the commit helper runs: an Activity that opens no attempt and leaves the row alone.
		lanes.releaseAgent(reviewer);
		runActivity("CommitHelper", "storm-implementer", clock.t);

		// The final push helper's turn is open when the reviewer's verdict lands; it is another Activity, and its
		// settlement after acceptance must not reopen the result or make the run stop instead of verify.
		const push = place({ agent: "storm-implementer", name: "PushHelper", task: "push the guide" });
		const pusher = handleOf(push);
		expect(lanes.admit({ spawnKey: pusher, agent: "storm-implementer", outcome: "routed" })).toBeUndefined();
		lanes.callEnded(lastCallId);
		agents.push(agentEntry({ id: pusher, name: "storm-implementer", role: "implementer", state: "running", requests: 1, lastActivityAt: clock.t }));

		// The reviewer's current-tree verdict is the only thing that accepts the submission.
		agents.push(reviewerVerdict(clock.t, tree));
		await h.turn();
		expect(rowOf("update-guide")).toMatchObject({
			state: "accepted",
			origin: "review",
			reviewTree: tree,
			attemptId: `tree:${runId}`,
		});
		expect(h.controller.active()?.dispatches ?? []).toEqual([]);

		// The push turn ends and the run finalizes verified with the row still accepted.
		agents.find(item => item.id === pusher)!.state = "idle";
		lanes.releaseAgent(pusher);
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.status === "done");
		const final = (await readRun(h.sessionDir, runId))!;
		expect(final.results?.find(row => row.id === "update-guide")).toMatchObject({
			state: "accepted",
			origin: "review",
			reviewTree: tree,
			attemptId: `tree:${runId}`,
		});
		// No helper was ever recorded as an attempt of the result.
		expect(final.dispatches ?? []).toEqual([]);
		expect(final).toMatchObject({ status: "done", endReason: "verified" });
	});

	test("a director edit reaches a verified run with a single reviewer worker", async () => {
		await directorEdit();
		const tree = await currentTree();
		expect(rowOf("update-guide")).toMatchObject({ state: "reviewable", origin: "tree" });

		// No implementer is spawned: the only worker this run needs is the independent reviewer.
		const review = place({ agent: "storm-reviewer", task: "review the director's edit" });
		expect(review.ok).toBe(true);
		expect(seen).toEqual([{ lane: undefined, targetResults: undefined, isolated: false }]);
		const reviewer = handleOf(review);
		expect(lanes.admit({ spawnKey: reviewer, agent: "storm-reviewer", outcome: "routed" })).toBeUndefined();
		agents.push(agentEntry({ id: reviewer, name: "storm-reviewer", role: "reviewer", state: "idle", requests: 1, lastActivityAt: clock.t }));
		lanes.releaseAgent(reviewer);

		agents.push(reviewerVerdict(clock.t, tree));
		await h.turn();
		const final = (await readRun(h.sessionDir, runId))!;
		expect(final.results?.find(row => row.id === "update-guide")).toMatchObject({ state: "accepted", origin: "review", reviewTree: tree });
		expect(final.dispatches ?? []).toEqual([]);
		expect(final).toMatchObject({ status: "done", endReason: "verified" });
		// One worker in the ledger: the reviewer. No implementation attempt was spent.
		expect(agents.filter(item => item.role !== "reviewer")).toEqual([]);
	});
});
