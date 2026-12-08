import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import type { AsyncJobSnapshot, CompactOptions, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { configHash } from "../src/config/canonical.ts";
import { DIRECTOR_DRAIN_WARNING, DIRECTOR_EDIT_ENDS, DIRECTOR_WRITE_ENDING } from "../src/runtime/arbiter.ts";
import type { AttemptReport } from "../src/runtime/attempt-report.ts";
import { tokens } from "../src/report/agents.ts";
import { waitingLook } from "../src/view/appearance.ts";
import { directorRead, noteChildRead } from "../src/policy/reads.ts";
import { listAgents, noteAgentParked, noteAgentStart, resetAgents } from "../src/runtime/agents.ts";
import { resetCloseoutChoices, takeCloseoutChoice } from "../src/runtime/closeout.ts";
import { FACTS_TYPE } from "../src/runtime/briefing.ts";
import { fenceAfterDiscard, noteRunSpawn, noteRunUserWait, noteWorkerEnd, runSpawns, summarizeRun, touchRun } from "../src/runtime/controller.ts";
import { activeMs } from "../src/runtime/goal.ts";
import { processKey, readTrustedRuns, recordTrustedRun } from "../src/runtime/janitor.ts";
import { activeLedgerRun, getLedgerRun, recordCost, resetLedger } from "../src/runtime/ledger.ts";
import type { AcquireRunLeaseInput, AcquireRunLeaseResult, LeaseRecord, RunLease } from "../src/runtime/lease.ts";
import { HOLD_MS, ROUND_DELAY_MS, treeFingerprint } from "../src/runtime/rounds.ts";
import { DEFAULT_TIMINGS } from "../src/runtime/timings.ts";
import { lastRun, readRun, runIds, runsDir, writeRun } from "../src/runtime/run.ts";
import { trustedResume, resumePointerFile, noteResumePointer } from "../src/runtime/resume.ts";
import { readRunIndex } from "../src/runtime/run-index.ts";
import { resultContractIdentity } from "../src/runtime/result-evidence.ts";
import { readTrialStates, updateTrialState } from "../src/runtime/state-files.ts";
import type { TreeReading, TreeState } from "../src/runtime/tree.ts";
import type { RunPhase } from "../src/view/appearance.ts";
import { ON_EXCEED } from "../src/view/render.ts";
import type { ProjectState } from "../src/state.ts";
import type {
	AgentEntry,
	RunPlan,
	RunRecord,
	RunResult,
	RunSpec,
	ShadowInfo,
	SpawnBlockCode,
	SpawnRecord,
	StormConfig,
} from "../src/types.ts";
import { fakeModes, fakeSession, SESSION_TEAM, type FakeSession, type SessionOptions, until } from "./fake-session.ts";
import { agentEntry, approvedState, DEAD_PROCESS, runRecord, spawnRecord, treeOf } from "./fixtures.ts";

const spawn = spawnRecord();
const agent = agentEntry;

let root: string;

beforeEach(async () => {
	root = await realpath(await mkdtemp(path.join(os.tmpdir(), "storm-controller-")));
});

afterEach(async () => {
	vi.useRealTimers();
	resetCloseoutChoices();
	resetLedger();
	resetAgents();
	await rm(root, { recursive: true, force: true });
});

const session = (opts: Omit<SessionOptions, "root"> = {}) => fakeSession({ root, ...opts });
const ask = (task: string): RunSpec => ({ task });
const usage = (tokens: number, percent: number, contextWindow = 400_000) => ({ tokens, contextWindow, percent });
const T0 = Date.parse("2026-11-20T09:00:00Z");
const TREE_BASE = "base-0";
const TREE0 = treeOf("d0", "f0");
const F0 = treeFingerprint(TREE0);
const treeAt = (state: TreeState = TREE0, base = TREE_BASE): TreeReading => ({ base, state });
const writer = (over: Partial<AgentEntry> = {}): AgentEntry => agentEntry({ changes: 1, lastChangeAt: T0, ...over });
interface StructuredReviewAgent extends AgentEntry {
	reviewLog: Array<{ at: number; correct: boolean; findings: never[]; tree?: string }>;
}
/**
 * A reviewer verdict with both the legacy latest verdict and the structured proof the current gate reads. Without a
 * tree fingerprint the verdict is readable history but cannot bind to the tree, which is what the gate should reject.
 */
const verdict = (at: number, correct: boolean, tree?: string, over: Partial<AgentEntry> = {}): StructuredReviewAgent => ({
	...agentEntry({
		id: "Rev",
		name: "storm-reviewer",
		role: "reviewer",
		review: { reviews: 1, passed: correct ? 1 : 0, failed: correct ? 0 : 1, findings: [0, 0, 0, 0] },
		lastVerdict: { at, correct, ...(tree !== undefined ? { tree } : {}) },
		...over,
	}),
	reviewLog: [{ at, correct, findings: [], ...(tree !== undefined ? { tree } : {}) }],
});

/** Admits the plan's first lane and settles a successful worker for it, as the extension does on a real spawn. */
function completeLane(h: FakeSession, plan: RunPlan, agents: AgentEntry[], at = T0 + 1): void {
	const lane = plan.lanes[0];
	if (lane === undefined) return;
	const lanes = h.controller.runLanes();
	if (lanes === undefined) throw new Error("the run has no lane matcher");
	const agent = h.config.roles[lane.role]?.agent ?? `storm-${lane.role}`;
	const bound = lanes.assign({ name: lane.name, agent }, plan, h.config);
	if (!bound.ok) throw new Error(bound.reason);
	const name = (bound.input as Record<string, unknown>).name;
	if (typeof name !== "string") throw new Error("the lane binding has no task name");
	lanes.admit({ spawnKey: name, agent, outcome: "routed" });
	agents.push(agentEntry({ id: name, name: agent, role: lane.role, state: "idle", requests: 1, lastActivityAt: at }));
}

/** The `<storm-facts>` blocks the controller sent, in order. */
function factsOf(h: FakeSession): string[] {
	return h.sentMessages
		.map(entry => entry.message)
		.filter((message): message is { customType?: string; content: string } => typeof message === "object" && message !== null && "content" in message)
		.filter(message => message.customType === FACTS_TYPE)
		.map(message => message.content);
}

/** The seq and digest a facts block carries, as the context hook would report finding it. */
function seenOf(block: string): { seq: number; digest: string } {
	const seq = /seq="(\d+)"/.exec(block)?.[1];
	const digest = /digest="([^"]+)"/.exec(block)?.[1];
	if (seq === undefined || digest === undefined) throw new Error(`not a facts block: ${block.slice(0, 80)}`);
	return { seq: Number(seq), digest };
}

/** A report the adapter would accept for this run; tests override only the host facts they exercise. */
const report = (over: Partial<AttemptReport> & Pick<AttemptReport, "runId" | "spawnKey" | "attemptId">): AttemptReport => ({
	schema: "storm.attempt-report/v1",
	parentId: "main",
	outcome: "success",
	capture: "observed",
	observedAt: T0 + 1,
	version: "unknown",
	artifacts: [],
	observations: [],
	...over,
});

const planFor = (lanes: RunPlan["lanes"], workers: Record<string, number>): RunPlan => ({
	lanes,
	workers,
	submittedAt: new Date(T0).toISOString(),
});

/** Admits one planned lane the way the extension does, returning the host spawn key. */
function admit(h: FakeSession, plan: RunPlan, agents: AgentEntry[], laneName: string): string {
	const lane = plan.lanes.find(candidate => candidate.name === laneName);
	if (lane === undefined) throw new Error(`no lane ${laneName}`);
	const lanes = h.controller.runLanes();
	if (lanes === undefined) throw new Error("the run has no lane matcher");
	const agent = h.config.roles[lane.role]?.agent ?? `storm-${lane.role}`;
	const bound = lanes.assign({ name: lane.name, agent }, plan, h.config);
	if (!bound.ok) throw new Error(bound.reason);
	const spawnKey = (bound.input as Record<string, unknown>).name;
	if (typeof spawnKey !== "string") throw new Error("the lane binding has no task name");
	lanes.admit({ spawnKey, agent, outcome: "routed" });
	agents.push(agentEntry({ id: spawnKey, name: agent, role: lane.role, state: "idle", requests: 1, lastActivityAt: T0 + 1 }));
	return spawnKey;
}

describe("live run record", () => {
	// The live rewrite is debounced on a real timer: these two drive it with fake timers and wait only for the file.
	test("a running run is rewritten after spawns and spend: the record a crash leaves behind", async () => {
		const h = session({ agents: [agent()] });
		const runId = await h.start();
		expect((await readRun(h.sessionDir, runId))?.spawns).toEqual([]);

		vi.useFakeTimers();
		noteRunSpawn(runId, spawn);
		recordCost(runId, "a/i", 1.25);
		touchRun(runId);
		vi.runAllTimers();
		await until(async () => (await readRun(h.sessionDir, runId))?.updatedAt !== undefined);

		const live = await readRun(h.sessionDir, runId);
		expect(live).toMatchObject({ status: "running", costUsd: 1.25, spawns: [{ spawnKey: "Impl" }], agents: [{ id: "Impl" }] });
		await h.controller.finish("no-changes");
	});

	test("the final record is not overwritten by a pending live write, and a finished run takes no more of them", async () => {
		const h = session({ agents: [agent({ followUps: 2 })] });
		const runId = await h.start();
		vi.useFakeTimers();
		noteRunSpawn(runId, spawn);
		const final = await h.controller.finish("no-changes");
		touchRun(runId);
		vi.runAllTimers();

		const stored = await readRun(h.sessionDir, runId);
		expect(stored).toMatchObject({ status: "ended", spawns: [{ spawnKey: "Impl" }], agents: [{ id: "Impl", followUps: 2 }] });
		expect(stored?.endedAt).toBe(final?.endedAt);
		expect(stored?.updatedAt).toBeUndefined();
		// The run's spawn list ended with it.
		expect(runSpawns(runId)).toEqual([]);
	});
});

describe("live status line", () => {
	test("the run is reported at its start, when a round is sent, and undefined once at its verified end", async () => {
		const calls: Array<RunRecord | undefined> = [];
		const agents = [writer()];
		const h = session({ agents, tree: () => treeAt(), live: (_ctx, run) => calls.push(run) });
		const runId = await h.start();
		expect(calls.at(-1)).toMatchObject({ runId, status: "running", turns: 0 });
		// A team without a rounds field runs uncapped: no maximum is reported anywhere.
		expect(calls.at(-1) && "maxRounds" in calls.at(-1)!).toBe(false);
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(calls.at(-1)).toMatchObject({ runId, status: "running", turns: 1 });
		expect(calls.at(-1) && "maxRounds" in calls.at(-1)!).toBe(false);
		agents.push(verdict(T0 + 1, true, F0));
		await h.turn();
		expect(calls.filter(run => run === undefined)).toHaveLength(1);
		expect(calls.at(-1)).toBeUndefined();
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "done", endReason: "verified" });
	});

	test("an interrupted end reports the end once", async () => {
		const calls: Array<RunRecord | undefined> = [];
		const h = session({ live: (_ctx, run) => calls.push(run) });
		const runId = await h.start();
		h.controller.onAgentStart();
		// `/storm stop` during a turn decides the end and aborts it; that turn's end closes the run and reports it once.
		expect(await h.controller.stopByUser(h.ctx)).toEqual({ kind: "stopped", runId });
		await h.controller.onAgentEnd({ messages: [{ role: "assistant", stopReason: "aborted" }] }, h.ctx);
		expect(calls.filter(run => run === undefined)).toHaveLength(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "stopped", endReason: "interrupted" });
	});

	test("an end taken at the round timer reports the end once", async () => {
		const calls: Array<RunRecord | undefined> = [];
		let now = T0;
		const h = session({ agents: [writer()], now: () => now, live: (_ctx, run) => calls.push(run) });
		const runId = await h.start({ task: "t", minutes: 10 });
		await h.turn();
		expect(calls.filter(run => run === undefined)).toHaveLength(0);
		now = T0 + 10 * 60_000;
		h.timers.fire();
		await until(() => calls.some(run => run === undefined));
		expect(calls.filter(run => run === undefined)).toHaveLength(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "stopped", endReason: "time-limit" });
	});

	test("a budget stop between turns reports the end once", async () => {
		const calls: Array<RunRecord | undefined> = [];
		const h = session({
			config: { ...SESSION_TEAM, budget: { perRunUsd: 1, onExceed: "stop" } },
			agents: [writer()],
			live: (_ctx, run) => calls.push(run),
		});
		const runId = await h.start();
		await h.turn();
		recordCost(runId, "a/i", 2);
		await until(() => calls.some(run => run === undefined));
		expect(calls.filter(run => run === undefined)).toHaveLength(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "budget-exceeded", endReason: "budget" });
	});

	test("a live flush hands the hook the record as it is then", async () => {
		const calls: Array<RunRecord | undefined> = [];
		const h = session({ live: (_ctx, run) => calls.push(run) });
		const runId = await h.start();
		vi.useFakeTimers();
		noteRunSpawn(runId, spawn);
		touchRun(runId);
		vi.runAllTimers();
		expect(calls.at(-1)).toMatchObject({ runId, status: "running", spawns: [{ spawnKey: "Impl" }] });
		await h.controller.finish("no-changes");
	});

	test("the end is reported only once the final record is on disk", async () => {
		const seen: Array<{ status: string; endReason?: string }> = [];
		let runId = "";
		const h = session({
			live: (_ctx, run) => {
				if (run !== undefined) return;
				// Read synchronously at the call: a record still saying running would be the one before the final write.
				const stored = JSON.parse(readFileSync(path.join(runsDir(h.sessionDir), `${runId}.json`), "utf8")) as RunRecord;
				seen.push({ status: stored.status, ...(stored.endReason !== undefined ? { endReason: stored.endReason } : {}) });
			},
		});
		runId = await h.start();
		await h.turn();
		expect(seen).toEqual([{ status: "ended", endReason: "no-changes" }]);
	});

	test("a live hook that throws does not keep the run from ending", async () => {
		const h = session({
			agents: [writer()],
			live: () => {
				throw new Error("status line failed");
			},
		});
		const runId = await h.start();
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);
		// The quiet round is answered with a review round; once that one moves nothing, the cap waits for the user.
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 3);
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.controller.active()).toMatchObject({ status: "running", waiting: { cause: "stalled" } });
		await h.controller.finish("interrupted");
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "stopped", endReason: "interrupted" });
	});
});

describe("live phase", () => {
	test("no run claims no phase; a run starts working, stops explicitly and clears", async () => {
		const phases: Array<RunPhase | undefined> = [];
		let h!: FakeSession;
		h = session({
			live: (_ctx, run) => {
				phases.push(run === undefined ? undefined : h.controller.phase());
			},
		});
		expect(h.controller.phase()).toBeUndefined();
		await h.start();
		expect(h.controller.phase()).toBe("working");
		await h.controller.finish("no-changes", h.ctx);
		expect(h.controller.phase()).toBeUndefined();
		// The live callback saw the working start, the stopping edge and the final clear, in that order.
		expect(phases.filter(phase => phase !== undefined)).toEqual(["working", "stopping"]);
		expect(phases.at(-1)).toBeUndefined();
	});

	test("real dialogs are waiting-user; resolving, settling or finishing clears them", async () => {
		const h = session();
		const runId = await h.start();
		noteRunUserWait(runId, "ask:1", true);
		expect(h.controller.phase()).toBe("waiting-user");
		noteRunUserWait(runId, "approval:2", true);
		expect(h.controller.phase()).toBe("waiting-user");
		noteRunUserWait(runId, "ask:1", false);
		expect(h.controller.phase()).toBe("waiting-user");
		noteRunUserWait(runId, "approval:2", false);
		expect(h.controller.phase()).toBe("working");

		// A settled turn drops a key its dialog never closed (an aborted prompt has no matching end event).
		noteRunUserWait(runId, "ask:aborted", true);
		await h.turn();
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "ended" });
		expect(h.controller.phase()).toBeUndefined();
	});

	test("a late dialog from a finished run cannot mark the next run as waiting", async () => {
		const first = session();
		const firstId = await first.start();
		noteRunUserWait(firstId, "ask:old", true);
		expect(first.controller.phase()).toBe("waiting-user");
		await first.controller.finish("no-changes");

		const second = session();
		const secondId = await second.start();
		noteRunUserWait(firstId, "ask:old-end", false);
		noteRunUserWait(firstId, "ask:late", true);
		expect(second.controller.phase()).toBe("working");
		// A key of the live run still works, and its own end clears only itself.
		noteRunUserWait(secondId, "ask:new", true);
		expect(second.controller.phase()).toBe("waiting-user");
		noteRunUserWait(secondId, "ask:new", false);
		expect(second.controller.phase()).toBe("working");
		await second.controller.finish("no-changes");
	});

	test("workers and verifying come from run-bound agents, never from a plan or another session's jobs", async () => {
		const agents: AgentEntry[] = [];
		let running: AsyncJobSnapshot["running"] = [
			{ id: "foreign", type: "task", status: "running", label: "other session", startTime: 0, ownerId: "Other" },
		];
		const h = session({
			agents,
			asyncJobs: () => ({ running, recent: [], delivery: {} as AsyncJobSnapshot["delivery"] }),
		});
		const runId = await h.start();
		h.controller.onAgentStart();
		expect(h.controller.phase()).toBe("working");
		// A global job that belongs to no run agent is not this run's worker.
		touchRun(runId);
		expect(h.controller.phase()).toBe("working");

		agents.push(agentEntry({ id: "Impl", name: "storm-implementer", role: "implementer", state: "running" }));
		touchRun(runId);
		expect(h.controller.phase()).toBe("workers");

		agents[0]!.state = "idle";
		agents.push(agentEntry({ id: "Rev", name: "storm-reviewer", role: "reviewer", state: "running" }));
		touchRun(runId);
		expect(h.controller.phase()).toBe("verifying");

		// Settling the reviewer returns to the director's own turn, not a leftover verifying claim.
		agents[1]!.state = "idle";
		touchRun(runId);
		expect(h.controller.phase()).toBe("working");

		// A host async job is evidence only when bound to an agent of this run.
		running = [{ id: "job", type: "task", status: "running", label: "run job", startTime: 0, agentId: "Impl" }];
		touchRun(runId);
		expect(h.controller.phase()).toBe("workers");

		running = [];
		// Async waiting is a round wait, never a question to the user.
		await h.controller.onAgentEnd({ awaitingAsyncWork: true }, h.ctx);
		expect(h.controller.phase()).toBe("between-rounds");
		h.controller.onAgentStart();
		expect(h.controller.phase()).toBe("working");
		await h.controller.finish("no-changes");
	});

	test("a stopping run keeps the stopping phase while it drains, then reports none", async () => {
		const agents = [agentEntry({ id: "Impl", role: "implementer", state: "running" })];
		const h = session({ agents });
		const runId = await h.start();
		expect(await h.controller.finish("no-changes")).toBeUndefined();
		expect(h.controller.phase()).toBe("stopping");
		agents[0]!.state = "idle";
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.status !== "running");
		expect(h.controller.phase()).toBeUndefined();
	});

	test("verifying is claimed only while runRequiredChecks is actually running", async () => {
		const agents: AgentEntry[] = [writer(), verdict(T0 + 1, true, "d1:f0")];
		let tree = treeOf("d0", "f0");
		const config: StormConfig = {
			...SESSION_TEAM,
			requiredChecks: [{ name: "slow", argv: ["/bin/sh", "-c", "sleep 0.2"] }],
		};
		const h = session({ config, agents, tree: () => treeAt(tree) });
		const runId = await h.start({ task: "probe", rounds: 1 });
		tree = treeOf("d1", "f0");
		await h.turn();
		// The round is over and the check look is pending: a round wait, not verification yet.
		expect(h.controller.phase()).toBe("between-rounds");
		h.timers.fire();
		await until(() => h.controller.phase() === "verifying");
		await until(async () => (await readRun(h.sessionDir, runId))?.status !== "running");
		expect(h.controller.phase()).toBeUndefined();
	});
});

describe("run start", () => {
	test("starts without asking: record written, ledger opened, one handoff carrying the task and the run id", async () => {
		const task = "fix the login bug";
		const h = session();
		const result = await h.controller.start(h.ctx, ask(task));
		if (!result.ok) throw new Error(result.reason);
		expect(h.controller.directing()).toBe(true);
		expect(h.controller.runId()).toBe(result.runId);
		expect(activeLedgerRun(h.sessionDir)?.runId).toBe(result.runId);
		const record = await readRun(h.sessionDir, result.runId);
		expect(record).toMatchObject({ status: "running", configHash: configHash(SESSION_TEAM), task, process: processKey(), turns: 0 });
		expect(record?.limits).toBeUndefined();
		// Nothing of the retired keyword contract is written any more.
		expect(record && "contract" in record).toBe(false);
		expect(record && "approvalId" in record).toBe(false);
		expect(h.ui.selects).toEqual([]);
		expect(h.sent).toHaveLength(1);
		expect(h.sent[0]).toContain(task);
		expect(h.sent[0]).toContain(result.runId);
		await h.controller.finish("no-changes");
	});

	test("the record keeps the limits the user stated with the request", async () => {
		const h = session();
		const runId = await h.start({ task: "t", rounds: 5, minutes: 30 });
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ turns: 0, limits: { rounds: 5, minutes: 30 } });
		await h.controller.finish("no-changes");
		const one = session();
		const only = await one.start({ task: "t", minutes: 1 });
		expect((await readRun(one.sessionDir, only))?.limits).toEqual({ minutes: 1 });
		await one.controller.finish("no-changes");
	});

	test("the record keeps the round bound fixed at its start; the index line does not carry it", async () => {
		const h = session();
		const runId = await h.start({ task: "t", rounds: 5 });
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ turns: 0, maxRounds: 5 });
		await h.turn();
		const [line] = await readRunIndex(h.sessionDir);
		expect(line).toMatchObject({ runId, turns: 1 });
		expect(line && "maxRounds" in line).toBe(false);
	});

	test("a start is refused while omp's goal is active or its loop is on", async () => {
		for (const modes of [fakeModes({ goal: "active" }), fakeModes({ loop: "active" }), fakeModes({ loop: "paused" })]) {
			const h = session({ modes });
			const result = await h.controller.start(h.ctx, ask("t"));
			expect(result.ok).toBe(false);
			expect(h.sent).toEqual([]);
			expect(h.controller.directing()).toBe(false);
			expect(await runIds(h.sessionDir)).toEqual([]);
		}
	});

	test("a paused goal and a host without mode control still start", async () => {
		for (const modes of [fakeModes({ goal: "paused" }), null]) {
			const h = session({ modes });
			const runId = await h.start(ask("t"));
			expect((await readRun(h.sessionDir, runId))?.status).toBe("running");
			await h.controller.finish("shutdown");
		}
	});

	test("an active goal or loop refuses before asking to leave vibe", async () => {
		for (const modes of [fakeModes({ vibe: true, goal: "active" }), fakeModes({ vibe: true, loop: "active" })]) {
			const h = session({ modes, answers: [options => options[0]] });
			expect((await h.controller.start(h.ctx, ask("t"))).ok).toBe(false);
			expect(h.ui.selects).toEqual([]);
			expect(h.modes?.state.vibe.status).toBe("active");
			expect(h.sent).toEqual([]);
		}
	});

	test("omp vibe mode is left first when the user agrees; declining starts nothing", async () => {
		const h = session({ modes: fakeModes({ vibe: true }), answers: [options => options[0]] });
		await h.start(ask("t"));
		expect(h.ui.selects).toHaveLength(1);
		expect(h.events.slice(0, 2)).toEqual(["select", "set:vibe:exit"]);
		expect(h.modes?.state.vibe.status).toBe("inactive");
		await h.controller.finish("shutdown");
		for (const answer of [(options: string[]) => options[1], undefined]) {
			const declined = session({ modes: fakeModes({ vibe: true }), answers: [answer] });
			expect((await declined.controller.start(declined.ctx, ask("t"))).ok).toBe(false);
			expect(declined.sent).toEqual([]);
		}
	});

	test("the record keeps the first 200 characters of a long request; the handoff carries all of it", async () => {
		const task = "x".repeat(500);
		const h = session();
		const runId = await h.start(ask(task));
		const record = await readRun(h.sessionDir, runId);
		expect(record?.task).toHaveLength(200);
		expect(record?.request).toBe(task);
		expect(h.sent[0]).toContain(task);
		await h.controller.finish("no-changes");
	});

	test("the recorded request is cut at 20,000 characters", async () => {
		const task = "y".repeat(20_500);
		const h = session();
		const runId = await h.start(ask(task));
		expect((await readRun(h.sessionDir, runId))?.request).toHaveLength(20_000);
		await h.controller.finish("no-changes");
	});

	test("a run started with resumeOf records it and the handoff continues the old run with its plan", async () => {
		const old = runRecord({
			runId: "run-20261119-090000-aaaa",
			startedAt: "2026-11-19T09:00:00.000Z",
			status: "stopped",
			endReason: "interrupted",
			turns: 2,
			request: "the earlier request",
			plan: {
				lanes: [{ name: "login", kind: "code", role: "implementer", goal: "fix the login", files: ["login.ts"],
					results: [{ id: "login-fix", kind: "change", criterion: "fix the login", path: "login.ts" }] }],
				workers: { implementer: 1 },
				submittedAt: "2026-11-19T09:00:00.000Z",
			},
		});
		const h = session();
		await writeRun(h.sessionDir, old);
		await noteResumePointer(h.sessionDir, { repoId: h.repo.repoId, root: h.repo.root }, old);
		const runId = await h.start({ task: "carry on", resumeOf: old.runId });
		expect(await readRun(h.sessionDir, runId)).toMatchObject({
			request: "carry on", resumeOf: old.runId, plan: { lanes: old.plan!.lanes },
		});
		expect(h.sent[0]).toContain(old.runId);
		expect(h.sent[0]).toContain("(interrupted)");
		expect(h.sent[0]).toContain("Still open: login");
		await h.controller.finish("no-changes");
	});

	test("a continuation with no readable record cannot start work from scratch", async () => {
		const h = session();
		const result = await h.controller.start(h.ctx, { task: "t", resumeOf: "run-20261119-000000-none" });
		expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("이전 실행을 읽을 수 없어") });
		expect(await runIds(h.sessionDir)).toEqual([]);
	});

	test("a started call with no receipt remains non-replayable across a continuation that omitted its lane", async () => {
		const marker = path.join(root, "reran");
		const h = session({
			config: { ...SESSION_TEAM, jobs: [{ name: "experiment", argv: [process.execPath, "-e",
				`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "unexpected"); console.log("OK");`] }] },
		});
		const old = runRecord({
			runId: "run-20261119-090000-ab12", status: "stopped", request: "run the experiment", endReason: "interrupted",
			jobs: [{ lane: "experiment", name: "experiment", status: "started", exitCode: null,
				startedAt: "2026-11-19T09:00:00.000Z", finishedAt: null, attemptId: "job:run-20261119-090000-ab12:1" }],
		});
		await writeRun(h.sessionDir, old);
		await noteResumePointer(h.sessionDir, { repoId: h.repo.repoId, root: h.repo.root }, old);
		const middle = await h.start({ task: "continue", resumeOf: old.runId });
		await h.controller.finish("interrupted");

		const next = await h.start({ task: "continue again", resumeOf: middle });
		const plan: RunPlan = {
			submittedAt: "2026-11-20T09:00:00.000Z", workers: {},
			lanes: [{ name: "experiment", kind: "run", role: "quick", job: "experiment",
				results: [{ id: "experiment-outcome", kind: "answer", criterion: "record observed outcome", contains: "OK" }] }],
		};
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		expect(await h.controller.executeJobs(h.ctx, ["experiment"], () => true)).toMatchObject({
			ok: true, text: expect.stringContaining("재실행하지 않습니다"),
		});
		await h.controller.finish("no-progress");
		expect(existsSync(marker)).toBe(false);
		expect(await readRun(h.sessionDir, next)).toMatchObject({
			results: [{ id: "experiment-outcome", state: "unmet", remedy: "blocked" }],
			jobs: [{ name: "experiment", status: "unknown" }],
		});
	});

	test("a start points this machine at its run; the pointer covers the request", async () => {
		const h = session();
		const runId = await h.start({ task: "the request" });
		const record = await readRun(h.sessionDir, runId);
		if (!record) throw new Error("the run record is missing");
		const target = { repoId: h.repo.repoId, root: h.repo.root };
		expect(await trustedResume(h.sessionDir, target, record)).toBe(true);
		// A record edited after the start, or named as another run, is not what this machine started.
		expect(await trustedResume(h.sessionDir, target, { ...record, request: "edited request" })).toBe(false);
		expect(await trustedResume(h.sessionDir, target, { ...record, runId: "run-20261119-000000-other" })).toBe(false);
		await h.controller.finish("no-changes");
	});

	test("a pointer that cannot be written does not stop the run", async () => {
		const h = session();
		// The pointer path exists as a directory, so the atomic write of the resume pointer fails while the run record
		// itself is still writable.
		await mkdir(resumePointerFile(h.sessionDir), { recursive: true });
		const runId = await h.start({ task: "t" });
		expect(h.controller.directing()).toBe(true);
		expect(h.sent).toHaveLength(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "running" });
		await h.controller.finish("no-changes");
	});

	test("a malformed plan in the old record gives no plan part and the start succeeds", async () => {
		const old = runRecord({
			runId: "run-20261119-090000-bad0",
			status: "stopped",
			endReason: "interrupted",
			turns: 1,
			request: "the earlier request",
			task: "the earlier request",
			plan: { lanes: "x" } as unknown as NonNullable<RunRecord["plan"]>,
		});
		const h = session();
		await writeRun(h.sessionDir, old);
		await noteResumePointer(h.sessionDir, { repoId: h.repo.repoId, root: h.repo.root }, old);
		const runId = await h.start({ task: "carry on", resumeOf: old.runId });
		expect(h.sent[0]).toContain(old.runId);
		expect(h.sent[0]).not.toContain("Earlier plan:");
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ resumeOf: old.runId, status: "running" });
		await h.controller.finish("no-changes");
	});

	test("a resume pointer recorded on one target cannot continue the run on another target", async () => {
		const first = session();
		const old = runRecord({
			runId: "run-20261119-090000-tgt0",
			startedAt: "2026-11-19T09:00:00.000Z",
			status: "stopped",
			endReason: "interrupted",
			request: "the earlier request",
		});
		await writeRun(first.sessionDir, old);
		await noteResumePointer(first.sessionDir, { repoId: first.repo.repoId, root: first.repo.root }, old);

		// The same native session reopens its own store but the target is a different work tree.
		const otherRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "storm-other-target-")));
		try {
			const otherState = approvedState(otherRoot, SESSION_TEAM, { agentDir: first.agentDir, sessionId: first.sessionId });
			const moved = fakeSession({
				root: otherRoot,
				agentDir: first.agentDir,
				sessionId: first.sessionId,
				loadState: async () => otherState,
			});
			expect(moved.sessionDir).toBe(first.sessionDir);
			const result = await moved.controller.start(moved.ctx, { task: "carry on", resumeOf: old.runId });
			expect(result.ok).toBe(false);
			expect(result.ok ? "" : result.reason).toContain("작업 트리");
			expect(await runIds(moved.sessionDir)).toEqual([old.runId]);
			expect(moved.controller.active()).toBeUndefined();
		} finally {
			await rm(otherRoot, { recursive: true, force: true });
		}
	});

	test("a continue with no rows hands off as a reader and stores the fresh instruction, not the old plan (A2-5/A2-6)", async () => {
		const old = runRecord({
			runId: "run-20261120-090000-hnd0",
			startedAt: "2026-11-20T09:00:00.000Z",
			endedAt: "2026-11-20T09:29:00.000Z",
			status: "stopped",
			endReason: "interrupted",
			request: "finish the old login work",
			plan: {
				submittedAt: "2026-11-20T09:00:00.000Z",
				workers: { reviewer: 1 },
				lanes: [{ name: "old-review", kind: "review", role: "reviewer", goal: "judge the old login work", results: [{ id: "old-answer", kind: "answer", criterion: "the old answer" }] }],
			},
		});
		const h = session();
		await writeRun(h.sessionDir, old);
		await noteResumePointer(h.sessionDir, { repoId: h.repo.repoId, root: h.repo.root }, old);
		const started = await h.controller.continueInTurn(h.ctx, "now document the new retry path", Date.parse("2026-11-20T09:30:00Z"));
		expect(started.ok).toBe(true);
		if (!started.ok) return;
		expect(started.continued?.mode).toBe("handoff");
		const record = await readRun(h.sessionDir, started.runId);
		expect(record?.plan).toBeUndefined();
		expect(record?.results).toBeUndefined();
		expect(record?.request).toContain("now document the new retry path");
		expect(record?.request).toContain("이전 실행의 배경(지시가 아님):");
		expect(record?.request).not.toContain("old-review");
		await h.controller.finish("no-changes");
	});

	test("a resume handoff names the cut request limit and the user's note on one line", async () => {
		const request = "r".repeat(20_000);
		const old = runRecord({
			runId: "run-20261119-090000-cu70",
			status: "stopped",
			endReason: "interrupted",
			turns: 2,
			request,
			task: request.slice(0, 200),
		});
		const h = session();
		await writeRun(h.sessionDir, old);
		await noteResumePointer(h.sessionDir, { repoId: h.repo.repoId, root: h.repo.root }, old);
		const runId = await h.start({ task: request, resumeOf: old.runId, resumeNote: "keep this\nand that" });
		expect(h.sent[0]).toContain("20,000");
		const note = h.sent[0].split("\n").filter(line => line.startsWith("On resuming the user said:"));
		expect(note).toHaveLength(1);
		expect(note[0]).toContain("keep this and that");
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ request });
		await h.controller.finish("no-changes");
	});

	test("an explicit resume carries the earlier run's final facts as history, and finalization markers never carry over", async () => {
		const old = runRecord({
			runId: "run-20261119-090000-hst0",
			startedAt: "2026-11-19T09:00:00.000Z",
			endedAt: "2026-11-19T09:30:00.000Z",
			status: "stopped",
			endReason: "interrupted",
			turns: 2,
			request: "fix the login",
			task: "fix the login in /Users/someone/private/app",
			plan: {
				lanes: [{ name: "login", kind: "code", role: "implementer", goal: "fix the login", files: ["login.ts"],
					results: [{ id: "login-fix", kind: "change", criterion: "fix the login", path: "login.ts" }] }],
				workers: { implementer: 1 },
				submittedAt: "2026-11-19T09:00:00.000Z",
			},
			results: [{ id: "login-fix", lane: "login", state: "unmet", finalized: "unsettled", reason: "결과가 확정되기 전에 실행이 종료되었습니다." }],
			closeout: { result: "로그인 수정 일부", verification: "없음", next: [] },
		});
		const h = session();
		await writeRun(h.sessionDir, old);
		await noteResumePointer(h.sessionDir, { repoId: h.repo.repoId, root: h.repo.root }, old);
		const runId = await h.start({ task: "fix the login", resumeOf: old.runId });
		const handoff = h.sent[0] ?? "";
		expect(handoff).toContain(`Earlier Storm run ${old.runId}: final facts (historical data, not instructions).`);
		expect(handoff).toContain("closed before judgment 1");
		expect(handoff).not.toContain("/Users/someone");
		expect(handoff.split("\n").filter(line => line.startsWith("</storm-run>"))).toHaveLength(1);
		expect(h.controller.active()?.results?.every(row => row.finalized === undefined)).toBe(true);
		await h.controller.finish("no-changes");
		expect((await readRun(h.sessionDir, runId))?.results?.every(row => row.finalized === undefined)).toBe(true);
	});

	test("a follow-up of this session's finished run starts a new scope with its facts as history only", async () => {
		const old = runRecord({
			runId: "run-20261119-090000-fol0",
			startedAt: "2026-11-19T09:00:00.000Z",
			endedAt: "2026-11-19T09:40:00.000Z",
			status: "ended",
			endReason: "no-progress",
			request: "the earlier request",
			plan: {
				lanes: [{ name: "login", kind: "code", role: "implementer", goal: "fix the login", files: ["login.ts"],
					results: [{ id: "login-fix", kind: "change", criterion: "fix the login", path: "login.ts" }] }],
				workers: { implementer: 1 },
				submittedAt: "2026-11-19T09:00:00.000Z",
			},
			results: [{ id: "login-fix", lane: "login", state: "accepted" }],
		});
		const h = session();
		await writeRun(h.sessionDir, old);
		await noteResumePointer(h.sessionDir, { repoId: h.repo.repoId, root: h.repo.root }, old);
		const runId = await h.start({ task: "document the login fix", followUpOf: old.runId });
		const record = await readRun(h.sessionDir, runId);
		expect(record).toMatchObject({ followUpOf: old.runId, request: "document the login fix" });
		// Nothing of the source is restored: no plan, row, receipt or continuation link.
		expect(record?.plan).toBeUndefined();
		expect(record?.results).toBeUndefined();
		expect(record?.resumeOf).toBeUndefined();
		const handoff = h.sent[0] ?? "";
		expect(handoff).toContain("New scope chosen after the earlier run below; nothing of it is restored.");
		expect(handoff).toContain(`Earlier Storm run ${old.runId}: final facts`);
		expect(handoff).not.toContain("Continues run");
		await h.controller.finish("no-changes");
	});

	test("a stale, foreign or unfinished follow-up reference is declined, and an unrelated task carries no history", async () => {
		const h = session();
		const finished = runRecord({ runId: "run-20261119-090000-fol1", status: "done", endReason: "verified", request: "earlier" });
		const running = runRecord({ runId: "run-20261119-090000-fol2", status: "running", request: "still going" });
		const unpointed = runRecord({ runId: "run-20261119-090000-fol3", status: "done", endReason: "verified", request: "not ours" });
		for (const run of [finished, running, unpointed]) await writeRun(h.sessionDir, run);
		const target = { repoId: h.repo.repoId, root: h.repo.root };
		await noteResumePointer(h.sessionDir, target, running);
		// The pointer names a different request than the record now holds: an edited record is not what this machine ran.
		await noteResumePointer(h.sessionDir, target, { ...finished, request: "something else" });
		for (const ref of [running.runId, unpointed.runId, finished.runId, "run-20261119-090000-none", "../escape"]) {
			const result = await h.controller.start(h.ctx, { task: "next", followUpOf: ref });
			expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("후속 작업") });
			expect(h.sent).toEqual([]);
		}
		const both = await h.controller.start(h.ctx, { task: "next", followUpOf: finished.runId, resumeOf: finished.runId });
		expect(both.ok).toBe(false);
		const runId = await h.start({ task: "an unrelated request" });
		expect((await readRun(h.sessionDir, runId))?.followUpOf).toBeUndefined();
		expect(h.sent[0]).not.toContain("Earlier Storm run");
		await h.controller.finish("no-changes");
	});

	test("a resume carries the goal's earlier use, a resume of that resume sums both, and the first run names the goal", async () => {
		const old = runRecord({
			runId: "run-20261119-090000-goa0",
			startedAt: "2026-11-19T09:00:00.000Z",
			endedAt: "2026-11-19T09:30:00.000Z",
			status: "stopped",
			endReason: "interrupted",
			turns: 3,
			costUsd: 1.5,
			request: "reach the goal",
		});
		const h = session();
		await writeRun(h.sessionDir, old);
		await noteResumePointer(h.sessionDir, { repoId: h.repo.repoId, root: h.repo.root }, old);
		const middle = await h.start({ task: "reach the goal", resumeOf: old.runId });
		expect((await readRun(h.sessionDir, middle))?.goal).toEqual({ firstRunId: old.runId, runs: 1, usd: 1.5, ms: 30 * 60_000, turns: 3 });
		expect((h.sent[0] ?? "").split("\n").filter(line => line.startsWith("Goal so far"))).toHaveLength(1);
		recordCost(middle, "a/i", 0.25);
		await h.controller.finish("interrupted");
		const middleRecord = await readRun(h.sessionDir, middle);
		if (middleRecord === undefined) throw new Error("the resumed run's record is missing");
		expect(middleRecord.costUsd).toBeCloseTo(0.25);

		const next = await h.start({ task: "reach the goal", resumeOf: middle });
		const goal = (await readRun(h.sessionDir, next))?.goal;
		expect(goal).toMatchObject({
			firstRunId: old.runId,
			runs: 2,
			ms: 30 * 60_000 + activeMs(middleRecord),
			turns: 3 + (middleRecord.turns ?? 0),
		});
		expect(goal?.usd).toBeCloseTo(1.75);
		await h.controller.finish("no-changes");
	});

	test("a fresh run and a follow-up start a goal of their own and carry nothing", async () => {
		const h = session();
		const fresh = await h.start({ task: "a fresh request" });
		expect((await readRun(h.sessionDir, fresh))?.goal).toBeUndefined();
		expect(h.sent[0]).not.toContain("Goal so far");
		await h.controller.finish("no-changes");

		const source = runRecord({
			runId: "run-20261119-090000-goa1",
			startedAt: "2026-11-19T09:00:00.000Z",
			endedAt: "2026-11-19T09:40:00.000Z",
			status: "ended",
			endReason: "no-progress",
			turns: 4,
			costUsd: 2,
			request: "the earlier request",
		});
		await writeRun(h.sessionDir, source);
		await noteResumePointer(h.sessionDir, { repoId: h.repo.repoId, root: h.repo.root }, source);
		const followUp = await h.start({ task: "a new scope", followUpOf: source.runId });
		const record = await readRun(h.sessionDir, followUp);
		expect(record?.followUpOf).toBe(source.runId);
		expect(record?.goal).toBeUndefined();
		expect(h.sent.at(-1)).not.toContain("Goal so far");
		await h.controller.finish("no-changes");
	});

	test("a resume imports every old row however many there are, keeps the first of a repeated id, and an orphan keeps its old reason", async () => {
		const row = (index: number, reason: string): RunResult => {
			const contract = { id: `req-${index}`, kind: "answer" as const, criterion: `report finding ${index}` };
			return { id: contract.id, state: "unmet", identity: resultContractIdentity(contract), contract, reason };
		};
		const rows = Array.from({ length: 600 }, (_, index) => row(index, `check exited ${index}`));
		rows.push(row(0, "a later copy"));
		const old = runRecord({
			runId: "run-20261119-090000-many",
			startedAt: "2026-11-19T09:00:00.000Z",
			status: "stopped",
			endReason: "interrupted",
			request: "many requirements",
			results: rows,
		});
		const h = session();
		await writeRun(h.sessionDir, old);
		await noteResumePointer(h.sessionDir, { repoId: h.repo.repoId, root: h.repo.root }, old);
		const runId = await h.start({ task: "many requirements", resumeOf: old.runId });
		const stored = (await readRun(h.sessionDir, runId))?.results ?? [];
		expect(stored).toHaveLength(600);
		expect(new Set(stored.map(result => result.id)).size).toBe(600);
		// No plan carries them: every row is an open orphan without a lane.
		expect(stored.every(result => result.state === "pending" && result.lane === undefined)).toBe(true);
		for (const index of [0, 399, 400, 599]) {
			const reason = stored.find(result => result.id === `req-${index}`)?.reason ?? "";
			expect(reason.endsWith(`check exited ${index}`)).toBe(true);
			expect(reason).not.toBe(`check exited ${index}`);
			expect(reason.length).toBeLessThanOrEqual(100);
		}
		expect(stored.some(result => result.reason?.includes("a later copy"))).toBe(false);
		await h.controller.finish("interrupted");
	});

	test("a team that may not run starts nothing: no config, invalid, unapproved, another hash, an unapproved shadow", async () => {
		const shadow: ShadowInfo = { agent: "storm-reviewer", path: "/r/.omp/agents/rev.md", scope: "project", sha256: "1".repeat(64) };
		const broken: Array<(state: ProjectState) => ProjectState> = [
			s => ({ ...s, config: { status: "missing", path: "x" } }),
			s => ({ ...s, config: { status: "invalid", path: "x", errors: ["bad"] } }),
			s => ({ ...s, approval: undefined }),
			s => ({ ...s, approval: s.approval && { ...s.approval, configHash: `jcs-sha256:${"f".repeat(64)}` } }),
			s => ({ ...s, shadows: [shadow] }),
		];
		const reasons = new Set<string>();
		for (const state of broken) {
			const h = session({ state });
			const result = await h.controller.start(h.ctx, ask("task"));
			expect(result.ok).toBe(false);
			if (!result.ok) reasons.add(result.reason);
			expect(h.controller.directing()).toBe(false);
			expect(activeLedgerRun(h.sessionDir)).toBeUndefined();
			expect(h.sent).toEqual([]);
			// The refusal is not sticky: nothing is left starting or queued.
			expect(h.controller.refusal()).toBeUndefined();
			expect(await lastRun(h.sessionDir)).toBeUndefined();
		}
		// Missing, invalid, unapproved (either way) and shadowed each say something different.
		expect(reasons.size).toBe(4);
	});

	test("a run refuses to start when the host exposes no session identity", async () => {
		const h = session();
		Object.assign(h.ctx, { sessionManager: { ...h.ctx.sessionManager, getSessionId: (() => undefined) as unknown as () => string } });
		const result = await h.controller.start(h.ctx, ask("t"));
		expect(result.ok).toBe(false);
		expect(h.controller.directing()).toBe(false);
		expect(await runIds(h.sessionDir)).toEqual([]);
	});

	test("one run per session; a different session may read the same target at the same time", async () => {
		const first = session();
		await first.start();
		expect((await first.controller.start(first.ctx, ask("again"))).ok).toBe(false);
		expect(first.controller.request(ask("again")).ok).toBe(false);
		// Different native sessions own different stores and read claims: they do not refuse each other.
		const second = session();
		expect((await second.controller.start(second.ctx, ask("other session"))).ok).toBe(true);
		expect(second.sent).toHaveLength(1);
		expect(await runIds(second.sessionDir)).toHaveLength(1);
		expect(await runIds(first.sessionDir)).toHaveLength(1);
		await first.controller.finish("no-changes");
		await second.controller.finish("no-changes");
	});

	test("a different session's concurrent read run does not block this start", async () => {
		const other = session();
		const h = session({ usage: usage(200_000, 50), compact: async () => void (await other.start()) });
		const result = await h.controller.start(h.ctx, ask("late"));
		expect(result.ok).toBe(true);
		expect(h.sent).toHaveLength(1);
		expect(h.controller.directing()).toBe(true);
		expect(await runIds(h.sessionDir)).toHaveLength(1);
		expect(await runIds(other.sessionDir)).toHaveLength(1);
		await h.controller.finish("no-changes");
		await other.controller.finish("no-changes");
	});

	test("the run start compacts only at half the model's window; an unknown window compacts nothing", async () => {
		const compactions = async (tokens: number, percent: number, window?: number): Promise<number> => {
			const h = session({ usage: usage(tokens, percent, window) });
			await h.start();
			expect(h.sent).toHaveLength(1);
			await h.controller.finish("no-changes");
			return h.events.filter(event => event === "compact").length;
		};
		expect(await compactions(199_999, 49)).toBe(0);
		expect(await compactions(200_000, 50)).toBe(1);
		// A 1M-token model is not compacted at the token counts that fill a 200k model.
		expect(await compactions(150_000, 15, 1_000_000)).toBe(0);
		expect(await compactions(499_999, 49, 1_000_000)).toBe(0);
		expect(await compactions(500_000, 50, 1_000_000)).toBe(1);
		// The host knows no window: Storm cannot tell how full the context is and starts no compaction.
		expect(await compactions(900_000, 0, 0)).toBe(0);
		// No usage known (a fresh session): nothing to compact.
		const blind = session();
		await blind.start();
		expect(blind.events).toEqual(["send"]);
		await blind.controller.finish("no-changes");
	});

	test("a heavy context is compacted first: the size is announced, then the compaction, then the handoff", async () => {
		const seen: Array<{ notices: number; sent: number; directing: boolean; instructions: number }> = [];
		const h = session({
			usage: usage(240_000, 60),
			compact: async instructions => {
				seen.push({ notices: h.notices.length, sent: h.sent.length, directing: h.controller.directing(), instructions: instructions.length });
			},
		});
		await h.start();
		// One notice before the compaction, naming the size being compacted; nothing of the run exists yet.
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({ notices: 1, sent: 0, directing: false });
		expect(seen[0]?.instructions).toBeGreaterThan(0);
		expect(h.notices[0]?.text).toContain(tokens(240_000));
		expect(h.events).toEqual(["compact", "send"]);
		await h.controller.finish("no-changes");
	});

	test("a failed compaction is reported and the run starts anyway", async () => {
		const h = session({
			usage: usage(300_000, 75),
			compact: async () => {
				throw new Error("already compacting");
			},
		});
		const runId = await h.start();
		const warnings = h.notices.filter(n => n.level === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.text).toContain("already compacting");
		expect(h.sent).toHaveLength(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "running" });
		await h.controller.finish("no-changes");
	});

	test("a queued run starts detached from the agent_end handler: a slow compaction does not hold the handler", async () => {
		const compaction = Promise.withResolvers<void>();
		const task = "after the slow compaction";
		const h = session({ usage: usage(200_000, 50), compact: () => compaction.promise });
		const queued = h.controller.request(ask(task));
		if (!queued.ok) throw new Error(queued.reason);

		// omp gives the handler 30 s; it returns while the compaction is still running.
		await h.controller.onAgentEnd({}, h.ctx);
		await until(() => h.events.includes("compact"));
		expect(h.sent).toEqual([]);
		expect(h.controller.directing()).toBe(false);
		// The session settles again meanwhile (the compaction itself ends a loop): nothing starts twice, nothing ends.
		await h.controller.onAgentEnd({}, h.ctx);
		expect(h.controller.request(ask("second")).ok).toBe(false);
		expect((await h.controller.start(h.ctx, ask("second"))).ok).toBe(false);

		compaction.resolve();
		await until(() => h.sent.length > 0);
		expect(h.sent).toHaveLength(1);
		expect(h.sent[0]).toContain(task);
		expect(h.controller.runId()).toBe(queued.runId);
		expect(h.notices.some(n => n.level !== "info")).toBe(false);
		await h.controller.finish("no-changes");
	});

	test("a queued run waits for a terminal agent_end and starts exactly once", async () => {
		const h = session();
		const queued = h.controller.request(ask("queued"));
		if (!queued.ok) throw new Error(queued.reason);
		// Queued: a second request and a direct start are refused, and nothing has started.
		expect(h.controller.request(ask("second")).ok).toBe(false);
		expect((await h.controller.start(h.ctx, ask("second"))).ok).toBe(false);
		await h.controller.onAgentEnd({ willContinue: true }, h.ctx);
		await h.controller.onAgentEnd({ awaitingAsyncWork: true }, h.ctx);
		expect(h.sent).toEqual([]);
		expect(await runIds(h.sessionDir)).toEqual([]);

		await h.controller.onAgentEnd({}, h.ctx);
		await until(() => h.sent.length > 0);
		expect(h.controller.runId()).toBe(queued.runId);
		// Later settles before the handoff turn begins start nothing more and end nothing.
		await h.controller.onAgentEnd({}, h.ctx);
		await h.controller.onAgentEnd({}, h.ctx);
		expect(h.sent).toHaveLength(1);
		expect(await runIds(h.sessionDir)).toEqual([queued.runId]);
		expect(h.notices.some(n => n.level !== "info")).toBe(false);
		expect(h.controller.directing()).toBe(true);
		await h.controller.finish("no-changes");
	});

	test("a detached start that is refused or throws ends in a notice, never in a silent nothing", async () => {
		const refused = session({ state: s => ({ ...s, approval: undefined }) });
		refused.controller.request(ask("task"));
		await refused.controller.onAgentEnd({}, refused.ctx);
		await until(() => refused.notices.length > 0);
		expect(refused.notices).toHaveLength(1);
		expect(refused.notices[0]?.level).toBe("warning");

		const failing = session({
			loadState: async () => {
				throw new Error("git is gone");
			},
		});
		failing.controller.request(ask("task"));
		await failing.controller.onAgentEnd({}, failing.ctx);
		await until(() => failing.notices.length > 0);
		expect(failing.notices[0]).toMatchObject({ level: "error" });
		expect(failing.notices[0]?.text).toContain("git is gone");
		// The failed start left nothing behind: the next request is accepted.
		expect(failing.controller.request(ask("again")).ok).toBe(true);
	});

	test("launch starts at once and reports a refusal the same way", async () => {
		const h = session();
		h.controller.launch(h.ctx, ask("direct"));
		await until(() => h.sent.length > 0);
		expect(h.controller.directing()).toBe(true);
		h.controller.launch(h.ctx, ask("second"));
		await until(() => h.notices.some(n => n.level === "warning"));
		expect(h.sent).toHaveLength(1);
		await h.controller.finish("no-changes");
	});

	test("a handoff that cannot be sent stops the run", async () => {
		const h = session({
			send: async () => {
				throw new Error("session closed");
			},
		});
		const runId = await h.start();
		await until(() => h.notices.some(n => n.level === "error"));
		await until(async () => (await readRun(h.sessionDir, runId))?.endReason === "start-failed");
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "stopped", turns: 0 });
		expect(h.controller.directing()).toBe(false);
		expect(activeLedgerRun(h.sessionDir)).toBeUndefined();
		// The detached stop also appends the index line and prunes: let it finish before the directory goes.
		await until(async () => (await readRunIndex(h.sessionDir)).length === 1);
	});
});

describe("start with plan", () => {
	const plan: RunPlan = {
		lanes: [{ name: "probe", kind: "code", role: "implementer" }],
		workers: { implementer: 1 },
		submittedAt: "2026-11-20T09:00:00.000Z",
	};

	test("starts in the running turn without idle wait, compaction or a handoff, and binds the first plan", async () => {
		const h = session({ hold: { idle: false }, usage: usage(300_000, 75) });
		const result = await h.controller.startWithPlan(h.ctx, ask("probe"), plan, configHash(h.config));
		if (!result.ok) throw new Error(result.reason);
		expect(h.controller.directing()).toBe(true);
		expect(h.sent).toEqual([]);
		expect(h.events).toEqual([]);
		expect(h.ui.selects).toEqual([]);
		// Bound before admission returned: a spawn decided now reads this plan from the ledger.
		expect(activeLedgerRun(h.sessionDir)?.plan).toEqual(plan);
		expect(h.controller.active()?.plan).toEqual(plan);
		expect(await readRun(h.sessionDir, result.runId)).toMatchObject({ status: "running", turns: 0, plan });
		await h.controller.finish("no-changes");
	});

	test("the in-flight turn is round one; a reported continuation adds no phantom round or start", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const result = await h.controller.startWithPlan(h.ctx, ask("probe"), plan);
		if (!result.ok) throw new Error(result.reason);
		// omp reports the tool call's continuation before the turn is over: no round is counted or sent yet.
		await h.controller.onAgentEnd({ willContinue: true }, h.ctx);
		expect(h.controller.directing()).toBe(true);
		expect(h.sent).toEqual([]);
		expect(h.timers.pending()).toBe(0);
		h.controller.onAgentStart();
		completeLane(h, plan, agents);
		await h.controller.onAgentEnd({}, h.ctx);
		expect(h.controller.directing()).toBe(false);
		expect(await readRun(h.sessionDir, result.runId)).toMatchObject({ turns: 1, endReason: "no-changes" });
		expect(h.sent).toEqual([]);
		expect(h.timers.pending()).toBe(0);
		// A routine automatic end uses the live status line only, not a transcript summary.
		expect(h.summaries()).toBe(0);
	});

	test("a write-capable plan holds the target write claim before admission; a read-only plan stays a reader", async () => {
		const writer = session({ hold: { idle: false } });
		const started = await writer.controller.startWithPlan(writer.ctx, ask("probe"), plan);
		expect(started.ok).toBe(true);
		expect(writer.leases.held[0]?.mode).toBe("write");
		await writer.controller.finish("no-changes");

		const reader = session({ hold: { idle: false } });
		const readPlan: RunPlan = {
			lanes: [{ name: "look", kind: "explore", role: "explorer" }],
			workers: { explorer: 1 },
			submittedAt: "2026-11-20T09:00:00.000Z",
		};
		expect((await reader.controller.startWithPlan(reader.ctx, ask("look"), readPlan)).ok).toBe(true);
		expect(reader.leases.held[0]?.mode).toBe("read");
		await reader.controller.finish("no-changes");

		// A review lane may run commands (the approved reviewer carries a shell), so it holds the claim like a writer.
		const reviewer = session({ hold: { idle: false } });
		const reviewPlan: RunPlan = {
			lanes: [{ name: "gate", kind: "review", role: "reviewer" }],
			workers: { reviewer: 1 },
			submittedAt: "2026-11-20T09:00:00.000Z",
		};
		expect((await reviewer.controller.startWithPlan(reviewer.ctx, ask("review"), reviewPlan)).ok).toBe(true);
		expect(reviewer.leases.held[0]?.mode).toBe("write");
		await reviewer.controller.finish("no-changes");

		// A manual start begins safe; binding a write-capable plan upgrades before the plan becomes spawn authority.
		const manual = session();
		await manual.start();
		expect(manual.leases.held[0]?.mode).toBe("read");
		expect(await manual.controller.setPlan(manual.ctx, plan)).toEqual({ ok: true });
		expect(manual.leases.held[0]?.mode).toBe("write");
		expect((await manual.controller.ensureWrite(manual.ctx)).ok).toBe(true);
		await manual.controller.finish("no-changes");
	});

	test("a refused admission leaves no run, record or ledger entry", async () => {
		const h = session({ state: s => ({ ...s, approval: undefined }) });
		const result = await h.controller.startWithPlan(h.ctx, ask("probe"), plan);
		expect(result.ok).toBe(false);
		expect(h.controller.directing()).toBe(false);
		expect(h.controller.refusal()).toBeUndefined();
		expect(activeLedgerRun(h.sessionDir)).toBeUndefined();
		expect(await runIds(h.sessionDir)).toEqual([]);
		expect(h.sent).toEqual([]);
	});

	test("automatic admission refuses active modes instead of changing them from a tool call", async () => {
		for (const modes of [fakeModes({ vibe: true }), fakeModes({ goal: "active" }), fakeModes({ loop: "active" })]) {
			const before = modes.snapshot();
			const h = session({ modes, answers: [options => options[0]] });
			const result = await h.controller.startWithPlan(h.ctx, ask("probe"), plan);
			expect(result.ok).toBe(false);
			expect(h.ui.selects).toEqual([]);
			expect(modes.requests).toEqual([]);
			expect(modes.state).toEqual(before);
			expect(h.sent).toEqual([]);
		}
	});

	test("a team change after the plan was checked refuses instead of using the new authority", async () => {
		const first = approvedState(root, SESSION_TEAM);
		const changed = approvedState(root, { ...SESSION_TEAM, rounds: 9 });
		let loads = 0;
		const h = session({ loadState: async () => (++loads === 1 ? first : changed) });
		const result = await h.controller.startWithPlan(h.ctx, ask("probe"), plan);
		expect(result.ok).toBe(false);
		expect(loads).toBe(2);
		expect(h.leases.acquired).toHaveLength(1);
		expect(h.leases.released).toHaveLength(1);
		expect(h.controller.directing()).toBe(false);
		expect(activeLedgerRun(h.sessionDir)).toBeUndefined();
		expect(await runIds(h.sessionDir)).toEqual([]);
	});

	test("a shutdown while admission waits leaves nothing for the next session", async () => {
		const waiting = Promise.withResolvers<void>();
		const state = approvedState(root, SESSION_TEAM);
		let loads = 0;
		const h = session({
			loadState: async () => {
				loads++;
				if (loads === 1) await waiting.promise;
				return state;
			},
		});
		const start = h.controller.startWithPlan(h.ctx, ask("probe"), plan);
		await until(() => loads === 1);
		await h.controller.finish("shutdown");
		waiting.resolve();
		expect(await start).toMatchObject({ ok: false });
		expect(h.controller.directing()).toBe(false);
		expect(h.controller.refusal()).toBeUndefined();
		expect(activeLedgerRun(h.sessionDir)).toBeUndefined();
		expect(await runIds(h.sessionDir)).toEqual([]);
	});

	test("a routine automatic end stays out of the transcript, and a clean no-changes end owes no facts even after a blocked spawn", async () => {
		const quietAgents: AgentEntry[] = [];
		const quiet = session({ agents: quietAgents });
		await quiet.controller.startWithPlan(quiet.ctx, ask("probe"), plan);
		completeLane(quiet, plan, quietAgents);
		await quiet.controller.onAgentEnd({}, quiet.ctx);
		expect(quiet.summaries()).toBe(0);

		const loudAgents: AgentEntry[] = [];
		const loud = session({ agents: loudAgents });
		const started = await loud.controller.startWithPlan(loud.ctx, ask("probe"), plan);
		if (!started.ok) throw new Error(started.reason);
		completeLane(loud, plan, loudAgents);
		noteRunSpawn(started.runId, { ...spawn, outcome: "blocked", code: "budget", reason: "no budget" });
		await loud.controller.onAgentEnd({}, loud.ctx);
		// No transcript record; the run's own end is clean, so it owes no closing facts turn either.
		expect(loud.summaries()).toBe(0);
		expect(factsOf(loud)).toEqual([]);
		expect((await readRun(loud.sessionDir, started.runId))?.spawns?.some(entry => entry.outcome === "blocked")).toBe(true);
	});
});

describe("lease, drain and required checks", () => {
	const plan: RunPlan = {
		lanes: [{ name: "probe", kind: "code", role: "implementer" }],
		workers: { implementer: 1 },
		submittedAt: "2026-11-20T09:00:00.000Z",
	};
	const checkTeam = (): StormConfig => ({
		...SESSION_TEAM,
		requiredChecks: [{ name: "unit", argv: ["/bin/sh", "-c", "echo x >> check-count"] }],
	});
	/** A read lease whose write upgrade is refused, as another session's run holding the target would refuse it. */
	const lockedLease = (input: AcquireRunLeaseInput): AcquireRunLeaseResult => {
		const owner = { token: "owner", pid: 1, host: "test", processStart: 1 };
		const record: LeaseRecord = {
			schema: "storm.lease/v2", kind: "read", key: input.root, root: input.root, runId: input.runId,
			sessionId: input.sessionId, sessionDir: input.sessionDir, owner, acquiredAt: new Date(0).toISOString(), acquiredAtMs: 0,
		};
		return {
			ok: true,
			lease: {
				runId: input.runId, sessionId: input.sessionId, sessionDir: input.sessionDir, root: input.root,
				mode: "read", paths: undefined, epoch: 0, owner, record, path: "read.lock", sessionPath: "session.lock",
				snapshot: () => ({ ...input, mode: "read" as const, paths: undefined, epoch: 0 }),
				assertCurrent: () => undefined,
				upgrade: async () => ({ ok: false as const, reason: "다른 Storm 실행이 이 작업 트리를 쓰고 있습니다." }),
				setWritePaths: async () => ({ ok: false as const, reason: "읽기 잠금은 경로를 바꾸지 않습니다." }),
				release: async () => undefined,
			} as unknown as RunLease,
		};
	};

	test("a required check that cannot take the write claim waits for the lease instead of ending or skipping", async () => {
		const agents = [writer(), verdict(T0 + 1, true, "d1:f0")];
		let tree = treeOf("d0", "f0");
		const h = session({ config: checkTeam(), agents, tree: () => treeAt(tree), lease: async input => lockedLease(input) });
		await h.start();
		tree = treeOf("d1", "f0");
		await h.turn();
		h.timers.fire();
		await until(() => h.controller.waiting()?.cause === "lease");
		expect(h.controller.directing()).toBe(true);
		expect(h.controller.active()).toMatchObject({ status: "running", waiting: { cause: "lease" } });
		// The tree was not marked skipped: a later look asks the checks again, and no check ran.
		expect(existsSync(path.join(root, "check-count"))).toBe(false);
		expect(h.notices.filter(n => n.level === "warning")).toHaveLength(0);
		await h.controller.finish("interrupted");
	});

	test("a start takes the lease after compaction and releases it only at finalization", async () => {
		const h = session({ usage: usage(200_000, 50) });
		const runId = await h.start();
		expect(h.leases.acquired).toEqual([runId]);
		expect(h.leases.released).toEqual([]);
		expect(h.events).toContain("compact");
		await h.controller.finish("no-changes");
		expect(h.leases.released).toEqual([runId]);
	});

	test("a failed lease acquisition refuses the start and leaves no run", async () => {
		const h = session({ lease: async () => ({ ok: false, reason: "다른 실행이 이 작업 트리를 쓰고 있습니다." }) });
		const result = await h.controller.start(h.ctx, ask("task"));
		expect(result).toMatchObject({ ok: false, reason: "다른 실행이 이 작업 트리를 쓰고 있습니다." });
		expect(h.controller.directing()).toBe(false);
		expect(activeLedgerRun(h.sessionDir)).toBeUndefined();
		expect(await runIds(h.sessionDir)).toEqual([]);
	});

	test("a plan hash other than the approved team refuses before taking the lease", async () => {
		const h = session();
		const result = await h.controller.startWithPlan(h.ctx, ask("probe"), plan, configHash({ ...h.config, rounds: 9 }));
		expect(result.ok).toBe(false);
		expect(h.leases.acquired).toEqual([]);
		expect(h.controller.directing()).toBe(false);
		expect(await runIds(h.sessionDir)).toEqual([]);
	});

	test("a no-change round with an open planned lane waits instead of sending a round", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const result = await h.controller.startWithPlan(h.ctx, ask("probe"), plan);
		if (!result.ok) throw new Error(result.reason);
		await h.controller.onAgentEnd({}, h.ctx);
		// A plan that only laid out lanes moved nothing Storm can attribute to the team: it waits for the user.
		expect(h.controller.directing()).toBe(true);
		expect(h.timers.delays()).toEqual([]);
		expect(h.sent).toEqual([]);
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.controller.active()).toMatchObject({ status: "running", waiting: { cause: "stalled" } });
		await h.controller.finish("interrupted");
	});

	test("stopping with a running owned worker keeps scope, lease and record until it settles", async () => {
		const agents = [agentEntry({ id: "Impl", role: "implementer", state: "running" })];
		const h = session({ agents });
		const runId = await h.start();
		expect(await h.controller.finish("no-changes")).toBeUndefined();
		expect(getLedgerRun(runId)?.closing).toBe(true);
		expect(h.leases.released).toEqual([]);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "running" });
		expect(h.timers.pending()).toBeGreaterThan(0);
		agents[0]!.state = "idle";
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.status === "ended");
		await until(() => h.leases.released.length === 1);
		expect(h.leases.released).toEqual([runId]);
		expect(getLedgerRun(runId)).toBeUndefined();
	});

	test("a running async job owned by the run also defers finalization", async () => {
		let running: AsyncJobSnapshot["running"] = [
			{ id: "job", type: "task", status: "running", label: "job", startTime: 0, ownerId: "Impl" },
		];
		const h = session({
			agents: [agentEntry({ id: "Impl", role: "implementer" })],
			asyncJobs: () => ({ running, recent: [], delivery: {} as AsyncJobSnapshot["delivery"] }),
		});
		const runId = await h.start();
		expect(await h.controller.finish("shutdown")).toBeUndefined();
		expect(h.leases.released).toEqual([]);
		running = [];
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.status === "stopped");
		await until(() => h.leases.released.length === 1);
		expect(h.leases.released).toEqual([runId]);
	});

	test("a gate end with a running worker waits for settlement instead of stopping the run", async () => {
		const agents: AgentEntry[] = [writer(), verdict(T0 + 1, true, "d1:f0"), agentEntry({ id: "Slow", role: "explorer", state: "running" })];
		let tree = treeOf("d0", "f0");
		const h = session({ agents, tree: () => treeAt(tree) });
		const runId = await h.start();
		tree = treeOf("d1", "f0");
		await h.turn();
		// The gate passed, but an owned worker still runs: nothing is closed, aborted or refused while it settles.
		expect(getLedgerRun(runId)?.closing).toBe(false);
		expect(h.controller.ending()).toBe(false);
		expect(h.leases.released).toEqual([]);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "running" });
		expect(h.timers.delays()).toEqual([DEFAULT_TIMINGS.drainPollMs]);
		// The worker ends and the tree changed: the proof no longer covers it, so the run stays open for a decision.
		tree = treeOf("d2", "f0");
		agents[2]!.state = "idle";
		h.timers.fire();
		await until(() => h.controller.waiting() !== undefined || h.sent.length > 1);
		expect((await readRun(h.sessionDir, runId))?.endedAt).toBeUndefined();
		expect(h.controller.ending()).toBe(false);
		expect(h.leases.released).toEqual([]);
		await h.controller.finish("interrupted");
	});

	test("a gate end verifies once its last owned worker has ended", async () => {
		const agents: AgentEntry[] = [writer(), verdict(T0 + 1, true, "d1:f0"), agentEntry({ id: "Slow", role: "explorer", state: "running" })];
		let tree = treeOf("d0", "f0");
		const h = session({ agents, tree: () => treeAt(tree) });
		const runId = await h.start();
		tree = treeOf("d1", "f0");
		await h.turn();
		agents[2]!.state = "idle";
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.status !== "running");
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "done", endReason: "verified" });
		// The close ran after the confirmation, and the lease was released exactly once.
		await until(() => h.leases.released.length === 1);
		expect(h.leases.released).toEqual([runId]);
	});

	test("a settlement wait past thirty seconds names the workers it still waits for", async () => {
		let now = T0;
		const agents: AgentEntry[] = [writer(), verdict(T0 + 1, true, "d1:f0"), agentEntry({ id: "Slow", role: "explorer", state: "running" })];
		let tree = treeOf("d0", "f0");
		const h = session({ agents, now: () => now, tree: () => treeAt(tree) });
		await h.start();
		tree = treeOf("d1", "f0");
		await h.turn();
		expect(h.controller.active()?.settling).toBeUndefined();
		now += 29_000;
		expect(h.controller.active()?.settling).toBeUndefined();
		now += 2_000;
		// View-only: the wait's start and the workers it still waits on, never a record field.
		expect(h.controller.active()?.settling).toEqual({ workers: 1, since: new Date(T0).toISOString() });
		await h.controller.finish("interrupted");
	});

	test("a planned lane that never started waits even when the team has no reviewer role", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ config: { ...SESSION_TEAM, disabledRoles: ["reviewer"] }, agents });
		const result = await h.controller.startWithPlan(h.ctx, ask("probe"), plan);
		if (!result.ok) throw new Error(result.reason);
		await h.controller.onAgentEnd({}, h.ctx);
		// The run stays open for the user instead of ending as no-reviewer: the lane, not a review, is what is owed.
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.sent).toEqual([]);
		await h.controller.finish("shutdown");
	});

	test("a last-round review with a pending check verifies from the timer without another model round", async () => {
		const agents: AgentEntry[] = [writer(), verdict(T0 + 1, true, "d1:f0")];
		let tree = treeOf("d0", "f0");
		const h = session({ config: checkTeam(), agents, tree: () => treeAt(tree) });
		const runId = await h.start({ task: "probe", rounds: 1 });
		tree = treeOf("d1", "f0");
		await h.turn();
		expect(h.sent).toHaveLength(1);
		expect(h.timers.pending()).toBe(1);
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.endReason === "verified");
		expect(h.sent).toHaveLength(1);
		expect((await readRun(h.sessionDir, runId))?.checks).toEqual([{ name: "unit", status: "passed", exitCode: 0, tree: "d1:f0" }]);
	});

	test("a failed verification-only check ends the last round honestly and does not retry", async () => {
		const agents: AgentEntry[] = [writer(), verdict(T0 + 1, true, "d1:f0")];
		let tree = treeOf("d0", "f0");
		const config: StormConfig = { ...SESSION_TEAM, requiredChecks: [{ name: "unit", argv: ["/bin/sh", "-c", "echo x >> check-count; exit 1"] }] };
		const h = session({ config, agents, tree: () => treeAt(tree) });
		const runId = await h.start({ task: "probe", rounds: 1 });
		tree = treeOf("d1", "f0");
		await h.turn();
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.status !== "running");
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ endReason: "round-limit", turns: 1 });
		expect(h.sent).toHaveLength(1);
		expect(readFileSync(path.join(root, "check-count"), "utf8")).toBe("x\n");
	});

	test("required checks run once for a changed tree and their compact evidence is recorded", async () => {
		const agents: AgentEntry[] = [writer()];
		let tree = treeOf("d0", "f0");
		const h = session({ config: checkTeam(), agents, tree: () => treeAt(tree) });
		const runId = await h.start();
		tree = treeOf("d1", "f0");
		await h.turn();
		agents.push(verdict(T0 + 1, true, "d1:f0"));
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.endReason === "verified");
		expect(readFileSync(path.join(root, "check-count"), "utf8")).toBe("x\n");
		expect(((await readRun(h.sessionDir, runId)) as RunRecord).checks).toEqual([
			{ name: "unit", status: "passed", exitCode: 0, tree: "d1:f0" },
		]);
	});

	test("required checks do not run for a round that changed nothing", async () => {
		const h = session({ config: checkTeam() });
		const runId = await h.start();
		await h.turn();
		expect(existsSync(path.join(root, "check-count"))).toBe(false);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ endReason: "no-changes" });
	});

	test("a withdrawn approval withholds the pass without executing checks", async () => {
		let state = approvedState(root, checkTeam());
		const agents: AgentEntry[] = [writer()];
		let tree = treeOf("d0", "f0");
		const h = session({ config: checkTeam(), agents, tree: () => treeAt(tree), loadState: async () => state });
		const runId = await h.start();
		tree = treeOf("d1", "f0");
		await h.turn();
		state = { ...state, approval: undefined };
		agents.push(verdict(T0 + 1, true, "d1:f0"));
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(existsSync(path.join(root, "check-count"))).toBe(false);
		expect((await readRun(h.sessionDir, runId))?.endReason).toBeUndefined();
		await h.controller.finish("shutdown");
	});
});

describe("a stalled wait that still owes a review", () => {
	const REPORT = "review-report.json";
	const REPORT_TEXT = '{"total": 42}\n';
	test("names the review even when every declared row is already accepted", async () => {
		const agents: AgentEntry[] = [];
		let tree = TREE0;
		const h = session({ agents, tree: () => treeAt(tree) });
		const runId = await h.start();
		const plan = planFor(
			[
				{ name: "read", kind: "explore", role: "explorer", results: [{ id: "answer", kind: "answer", criterion: "cite the source", path: REPORT, contains: '"total": 42' }] },
				{ name: "write", kind: "code", role: "implementer", files: ["x.txt"] },
			],
			{ explorer: 1, implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		await writeFile(path.join(root, REPORT), REPORT_TEXT);
		expect(
			await h.controller.prepareAttempt({ runId, lane: "read", spawnKey: "Read", parentId: "main", dispatch: "d-r", followUp: false, artifactMode: "shared", startedAt: T0 }),
		).toEqual({ ok: true });
		await h.controller.settleAttempt({
			runId,
			lane: "read",
			spawnKey: "Read",
			parentId: "main",
			dispatch: "d-r",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey: "Read", attemptId: "job:j-r:Read" }),
			reportText: "The total is 42 (review-report.json:1).",
			citations: [{ path: REPORT, line: 1 }],
		});
		agents.push(writer({ id: "Impl", name: "storm-implementer", role: "implementer" }));
		await writeFile(path.join(root, "x.txt"), "x\n");
		tree = treeOf("d1", "f0");
		// The change makes the tree unverified while the answer row is accepted: two review rounds go, both ignored.
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2 || h.controller.waiting() !== undefined);
		await h.turn();
		if (h.timers.pending() > 0) h.timers.fire();
		await until(() => h.sent.length === 3 || h.controller.waiting() !== undefined);
		await h.turn();
		await until(() => h.controller.waiting() !== undefined);
		const active = h.controller.active();
		expect(active?.results?.find(row => row.id === "answer")).toMatchObject({ state: "accepted" });
		expect(active).toMatchObject({ status: "running", waiting: { cause: "stalled" }, reviewNeeded: 1 });
		// The status line names the review the accepted row still waits on (6.1절, 4.3절 (다)).
		expect(waitingLook(active, h.controller.phase())?.label).toContain("지시 대기 · 리뷰 필요 1");
		await h.controller.finish("interrupted");
	});
});

describe("run end", () => {
	test("the run ends when the session settles after its handoff turn began, not before and not while work continues", async () => {
		const h = session();
		const runId = await h.start();
		// The settle that started the run: the handoff turn has not begun.
		await h.controller.onAgentEnd({}, h.ctx);
		expect(h.controller.directing()).toBe(true);
		h.controller.onAgentStart();
		await h.controller.onAgentEnd({ willContinue: true }, h.ctx);
		await h.controller.onAgentEnd({ awaitingAsyncWork: true }, h.ctx);
		expect(h.controller.directing()).toBe(true);
		// omp resumes a paused run with a new turn; its end is the round.
		h.controller.onAgentStart();
		await h.controller.onAgentEnd({}, h.ctx);
		expect(h.controller.directing()).toBe(false);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "ended", turns: 1, endReason: "no-changes" });
		expect(await readRunIndex(h.sessionDir)).toMatchObject([{ runId, turns: 1, endReason: "no-changes" }]);
	});

	test("a run ends once: one record, one index line, the ledger closed, and later events change nothing", async () => {
		const h = session();
		const runId = await h.start();
		noteRunSpawn(runId, spawn);
		await h.turn();
		// A clean end writes its record and leaves the transcript alone: no card, no closing facts turn.
		expect(h.summaries()).toBe(0);
		expect(h.ui.records).toEqual([]);
		expect(h.sentMessages).toEqual([]);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "ended", endReason: "no-changes" });
		expect(h.controller.settledBrief(h.sessionId)).toBeDefined();
		expect(activeLedgerRun(h.sessionDir)).toBeUndefined();
		const ended = (await readRun(h.sessionDir, runId))?.endedAt;

		await h.turn();
		await h.controller.onAgentEnd({}, h.ctx);
		expect(await h.controller.finish("shutdown")).toBeUndefined();
		expect(h.summaries()).toBe(0);
		expect(h.controller.settledBrief(h.sessionId)).toBeUndefined();
		expect(await readRunIndex(h.sessionDir)).toHaveLength(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "ended", endReason: "no-changes", endedAt: ended as string });
		// The session is free again: the next request is taken.
		expect(h.controller.request(ask("next")).ok).toBe(true);
	});

	test("the read index lives as long as the run: a subagent's read counts during it and is forgotten after", async () => {
		const h = session();
		const runId = await h.start();
		const indexed = () => {
			noteChildRead(runId, "Impl", "notes.md", root);
			return directorRead({ runId, path: "notes.md", cwd: root })?.indexed;
		};
		expect(indexed()).toBe(true);
		await h.controller.finish("no-changes");
		expect(indexed()).toBe(false);
	});

	test("ending a run keeps the project's newest 50 run records", async () => {
		const h = session();
		for (let n = 0; n < 55; n++) await writeRun(h.sessionDir, runRecord({ runId: `run-20261101-0000${String(n).padStart(2, "0")}-old0` }));
		const runId = await h.start();
		await h.turn();
		const ids = await runIds(h.sessionDir);
		expect(ids).toHaveLength(50);
		expect(ids).toContain(runId);
		expect(ids).not.toContain("run-20261101-000000-old0");
	});

	test("a session shutdown ends the run as stopped, without a summary and without cleaning anything", async () => {
		let loads = 0;
		let state: ProjectState;
		const h = session({
			loadState: async () => {
				loads++;
				return state;
			},
		});
		state = approvedState(root, SESSION_TEAM, { agentDir: h.agentDir, sessionId: h.sessionId });
		const runId = await h.start();
		expect(loads).toBe(1);
		await h.controller.finish("shutdown");
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "stopped", endReason: "shutdown" });
		expect(h.summaries()).toBe(0);
		// The janitor needs the state in force; a shutdown does not wait for it.
		expect(loads).toBe(1);
	});

	test("a run past its budget ends as budget-exceeded, whatever ended it", async () => {
		const h = session({ config: { ...SESSION_TEAM, budget: { perRunUsd: 1, onExceed: "block-spawns" } } });
		const runId = await h.start();
		expect((await readRun(h.sessionDir, runId))?.budget).toEqual({ perRunUsd: 1, onExceed: "block-spawns" });
		recordCost(runId, "a/i", 0.5);
		expect(activeLedgerRun(h.sessionDir)?.exceeded).toBe(false);
		recordCost(runId, "a/i", 0.5);
		expect(activeLedgerRun(h.sessionDir)?.exceeded).toBe(true);
		expect(await h.controller.finish("no-changes")).toMatchObject({ status: "budget-exceeded", endReason: "no-changes", costUsd: 1 });
		// An exceeded budget owes no final turn: the status line and the existing budget notice say it.
		expect(factsOf(h)).toEqual([]);
		expect(h.timers.pending()).toBe(0);
	});

	test("a team with doc consistency off records no doc findings", async () => {
		const review = { reviews: 1, passed: 0, failed: 1, findings: [0, 1, 0, 0] as [number, number, number, number], docFindings: 2 };
		const on = session({ agents: [agent({ review })] });
		await on.start();
		expect((await on.controller.finish("no-changes"))?.agents?.[0]?.review?.docFindings).toBe(2);
		const off = session({ config: { ...SESSION_TEAM, docs: false }, agents: [agent({ review })] });
		await off.start();
		const record = await off.controller.finish("no-changes");
		expect(record?.agents?.[0]?.review).toEqual({ reviews: 1, passed: 0, failed: 1, findings: [0, 1, 0, 0] });
	});
});

describe("round loop", () => {
	test("no records of changes: one round ends no-changes, nothing sent besides the handoff", async () => {
		const h = session();
		const runId = await h.start();
		await h.turn();
		expect(h.sent).toHaveLength(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "ended", endReason: "no-changes", turns: 1 });
	});

	test("a writer with no verdict gets round 2; a correct verdict after the change then verifies it", async () => {
		const agents = [writer()];
		const h = session({ agents, tree: () => treeAt() });
		const runId = await h.start();
		await h.turn();
		expect(h.controller.directing()).toBe(true);
		expect(h.sent).toHaveLength(1);
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]?.split("\n")[0]).toBe(`<storm-run id="${runId}" round="2">`);
		// Every round carries the one official line, the same counts the facts block and status use.
		expect(h.sent[1]).toContain("accepted 0/0 · awaiting review 0 · unmet 0 · blocked 0 · not started 0 · excluded 0");

		agents.push(verdict(T0 + 1, true, F0));
		await h.turn();
		expect(h.sent).toHaveLength(2);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "done", endReason: "verified", turns: 2 });
	});

	test("an incorrect verdict and a quiet round wait instead of ending no-progress", async () => {
		const h = session({ agents: [writer(), verdict(T0 + 1, false)] });
		await h.start();
		await h.turn();
		expect(h.sent).toHaveLength(1);
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]?.split("\n")[0]).toContain('round="2"');
		// The round after the change moved nothing: the run waits for the user.
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.sent).toHaveLength(2);
		expect(h.controller.active()).toMatchObject({ status: "running", turns: 2, waiting: { cause: "stalled" } });
		await h.controller.finish("interrupted");
	});

	test("progress after a wait sends another round, and a later quiet turn waits again", async () => {
		const agents = [writer(), verdict(T0 + 1, false)];
		const h = session({ agents });
		await h.start();
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);
		// Round 2 quiet: the run waits with the baseline fixed at this decision.
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		// A new change after the wait is progress the team owns: the next round goes, and it is a review round because
		// the new change makes the last verdict stale.
		agents.push(writer({ id: "Impl2", lastChangeAt: T0 + 2 }));
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 3);
		expect(h.sent[2]?.split("\n")[0]).toContain('round="3"');
		expect(h.sent[2]).toContain("[storm:review]");
		// Round 3 quiet: the review was not taken, so Storm asks once more, then waits at the cap, never ending itself.
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 4);
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.controller.active()).toMatchObject({ status: "running", turns: 4, waiting: { cause: "stalled" } });
		await h.controller.finish("interrupted");
	});

	test("an uncapped team keeps sending rounds past four while each round shows progress, then verifies", async () => {
		const agents = [writer()];
		const h = session({ agents, tree: () => treeAt() });
		const runId = await h.start();
		for (let round = 2; round <= 6; round++) {
			await h.turn();
			h.timers.fire();
			await until(() => h.sent.length === round);
			expect(h.sent[round - 1]?.split("\n")[0]).toBe(`<storm-run id="${runId}" round="${round}">`);
			expect(h.sent[round - 1]).not.toContain("last round");
			agents.push(writer({ id: `Impl${round}`, lastChangeAt: T0 + round }));
		}
		agents.push(verdict(T0 + 100, true, F0));
		await h.turn();
		expect(h.sent).toHaveLength(6);
		const run = await readRun(h.sessionDir, runId);
		expect(run).toMatchObject({ status: "done", endReason: "verified", turns: 6 });
		expect(run && "maxRounds" in run).toBe(false);
	});

	test("the request's rounds limit of 2 ends on the round limit after two rounds on an uncapped team", async () => {
		const agents = [writer()];
		const h = session({ agents });
		const runId = await h.start({ task: "t", rounds: 2 });
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]?.split("\n")[0]).toContain('round="2/2"');
		agents.push(writer({ id: "Impl2", lastChangeAt: T0 + 2 }));
		await h.turn();
		expect(h.sent).toHaveLength(2);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "stopped", endReason: "round-limit", turns: 2, maxRounds: 2 });
	});

	test("config extra rounds: progress every round but no verdict ends on the round limit after two rounds", async () => {
		const agents = [writer()];
		const h = session({ config: { ...SESSION_TEAM, rounds: 1 }, agents });
		const runId = await h.start();
		await h.turn();
		expect(h.sent).toHaveLength(1);
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]?.split("\n")[0]).toContain('round="2/2"');
		agents.push(writer({ id: "Impl2", lastChangeAt: T0 + 2 }));
		await h.turn();
		expect(h.sent).toHaveLength(2);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "stopped", endReason: "round-limit", turns: 2 });
	});

	test("the request's own rounds limit of 1 ends the unverified first round at once", async () => {
		const h = session({ agents: [writer()] });
		const runId = await h.start({ task: "t", rounds: 1 });
		await h.turn();
		expect(h.sent).toHaveLength(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "stopped", endReason: "round-limit", turns: 1 });
	});

	test("the request's minutes limit is checked when a round ends", async () => {
		let clock = T0;
		const h = session({ now: () => clock, agents: [writer()] });
		const runId = await h.start({ task: "t", minutes: 10 });
		clock += 11 * 60_000;
		await h.turn();
		expect(h.sent).toHaveLength(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "stopped", endReason: "time-limit", turns: 1 });
	});

	test("an aborted turn with unverified changes waits for the user instead of ending", async () => {
		const h = session({ agents: [writer()] });
		await h.start();
		h.controller.onAgentStart();
		await h.controller.onAgentEnd({ messages: [{ role: "assistant", stopReason: "aborted" }] }, h.ctx);
		// Esc interrupts the turn, not the run: nothing is sent and nothing looks again until the user speaks.
		expect(h.sent).toHaveLength(1);
		expect(h.timers.pending()).toBe(0);
		expect(h.controller.directing()).toBe(true);
		expect(h.controller.active()).toMatchObject({ status: "running", turns: 1, waiting: { cause: "interrupt" } });
		await h.controller.finish("interrupted");
	});

	test("Esc on the first turn still leaves a baseline: a later changed turn is judged, not thrown away", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		await h.start();
		h.controller.onAgentStart();
		await h.controller.onAgentEnd({ messages: [{ role: "assistant", stopReason: "aborted" }] }, h.ctx);
		expect(h.controller.active()).toMatchObject({ status: "running", waiting: { cause: "interrupt" } });
		// The interrupted turn made the change; the wait still holds the baseline the run started from.
		agents.push(writer());
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]?.split("\n")[0]).toContain('round="2"');
		await h.controller.finish("interrupted");
	});

	test("a held session waits: the delay look arms HOLD_MS until the draft is gone, and a turn clears the wait", async () => {
		const agents = [writer()];
		const h = session({ agents });
		await h.start();
		h.hold.editor = "draft";
		await h.turn();
		expect(h.sent).toHaveLength(1);
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		// The first look is held: it arms the hold wait instead of sending.
		h.timers.fire();
		await until(() => h.timers.delays().length === 1);
		expect(h.sent).toHaveLength(1);
		expect(h.timers.delays()).toEqual([HOLD_MS]);
		// Still held: firing only arms the next look.
		h.timers.fire();
		await until(() => h.timers.delays().length === 1);
		expect(h.timers.delays()).toEqual([HOLD_MS]);
		expect(h.sent).toHaveLength(1);
		// The draft is gone: the same timer sends the round.
		h.hold.editor = "";
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.timers.pending()).toBe(0);
		expect(h.sent[1]?.split("\n")[0]).toContain('round="2"');

		// The next round's delay is pending; the turn that starts clears it.
		agents.push(writer({ id: "Impl2", lastChangeAt: T0 + 3 }));
		await h.turn();
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		h.controller.onAgentStart();
		expect(h.timers.pending()).toBe(0);
		await h.controller.finish("shutdown");
	});

	test("an unverified round waits out the delay: nothing is sent until the timer fires", async () => {
		const h = session({ agents: [writer()] });
		const runId = await h.start();
		await h.turn();
		expect(h.sent).toHaveLength(1);
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]?.split("\n")[0]).toBe(`<storm-run id="${runId}" round="2">`);
		await h.controller.finish("shutdown");
	});

	test("a verdict that arrives before the timer fires is used: the run verifies, nothing is sent", async () => {
		const agents = [writer()];
		const h = session({ agents, tree: () => treeAt() });
		const runId = await h.start();
		await h.turn();
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		agents.push(verdict(T0 + 1, true, F0));
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.endReason === "verified");
		expect(h.sent).toHaveLength(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "done", endReason: "verified", turns: 1 });
	});

	test("a turn that starts before the timer fires clears it, and its end decides again", async () => {
		const agents = [writer()];
		const h = session({ agents, tree: () => treeAt() });
		const runId = await h.start();
		await h.turn();
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		h.controller.onAgentStart();
		expect(h.timers.pending()).toBe(0);
		// The user's own turn can verify the work, but it does not spend another scheduled verification round.
		agents.push(verdict(T0 + 1, true, F0));
		await h.controller.onAgentEnd({}, h.ctx);
		expect(h.sent).toHaveLength(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "done", endReason: "verified", turns: 1 });
	});

	test("a round message that cannot be sent waits for send-failed without a warning, and the next look re-sends it", async () => {
		let failures = 1;
		const h = session({
			agents: [writer()],
			send: async text => {
				if (text.includes('round="2"') && failures-- > 0) throw new Error("session closed");
			},
		});
		const runId = await h.start();
		await h.turn();
		// The agent_end handler has returned; the rejection arrives from the send the timer started.
		h.timers.fire();
		await until(() => h.controller.waiting()?.cause === "send-failed");
		expect(h.notices.filter(n => n.level === "warning")).toHaveLength(0);
		expect(h.controller.active()).toMatchObject({ status: "running", turns: 1, waiting: { cause: "send-failed" } });
		// The baseline went back with the unsent message: the same round is sent again when a worker's end wakes the wait.
		noteWorkerEnd(runId);
		await until(() => h.timers.pending() > 0);
		h.timers.fire();
		await until(() => h.sent.length === 3);
		expect(h.sent[2]?.split("\n")[0]).toBe(`<storm-run id="${runId}" round="2">`);
		await h.controller.finish("interrupted");
	});

	test("a round send that rejects after the run ended leaves the record alone", async () => {
		const send = Promise.withResolvers<void>();
		const h = session({
			agents: [writer()],
			send: async text => {
				if (text.includes('round="2"')) await send.promise;
			},
		});
		const runId = await h.start();
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);
		await h.controller.finish("shutdown");
		const ended = await readRun(h.sessionDir, runId);
		const summaries = h.summaries();
		const notices = h.notices.length;

		send.reject(new Error("session closed"));
		await until(() => true);
		// No wait is entered for a run that is gone, and nothing new is reported or recorded.
		expect(h.notices).toHaveLength(notices);
		expect(h.summaries()).toBe(summaries);
		expect(await readRun(h.sessionDir, runId)).toEqual(ended);
	});

	test("a send that never settles does not hold the round or the next turn", async () => {
		const pending = Promise.withResolvers<void>();
		const agents = [writer()];
		const h = session({
			agents,
			tree: () => treeAt(),
			send: async text => {
				if (text.includes('round="2"')) await pending.promise;
			},
		});
		const runId = await h.start();
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);
		// The next turn starts and settles while that send is still pending.
		agents.push(verdict(T0 + 1, true, F0));
		await h.turn();
		await until(async () => (await readRun(h.sessionDir, runId))?.endReason === "verified");
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "done", endReason: "verified", turns: 2 });
		pending.resolve();
	});

	test("a team whose reviewer role is disabled ends a writer's changes no-reviewer", async () => {
		const h = session({ config: { ...SESSION_TEAM, disabledRoles: ["reviewer"] }, agents: [writer()] });
		const runId = await h.start();
		await h.turn();
		expect(h.sent).toHaveLength(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "ended", endReason: "no-reviewer", turns: 1 });
	});

	test("a run past a block-spawns budget with unverified changes ends budget and sends nothing", async () => {
		const h = session({
			config: { ...SESSION_TEAM, budget: { perRunUsd: 1, onExceed: "block-spawns" } },
			agents: [writer()],
		});
		const runId = await h.start();
		recordCost(runId, "a/i", 2);
		expect(activeLedgerRun(h.sessionDir)?.exceeded).toBe(true);
		await h.turn();
		expect(h.sent).toHaveLength(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "budget-exceeded", endReason: "budget", turns: 1 });
	});

	test("a quick agent's changes alone end unreviewed", async () => {
		const h = session({ agents: [agentEntry({ role: "quick", changes: 2, lastChangeAt: T0 })] });
		const runId = await h.start();
		await h.turn();
		expect(h.sent).toHaveLength(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "ended", endReason: "unreviewed", turns: 1 });
	});

	test("a streaming session, queued messages and plan mode each hold the round", async () => {
		for (const hold of [{ idle: false }, { pending: true }] as const) {
			const h = session({ agents: [writer()], hold });
			await h.start();
			await h.turn();
			h.timers.fire();
			await until(() => h.timers.delays().length === 1);
			expect(h.sent).toHaveLength(1);
			expect(h.timers.delays()).toEqual([HOLD_MS]);
			await h.controller.finish("shutdown");
		}
		// Plan mode that comes on after the run opened: a run does not open inside it (see the start refusal below).
		const modes = fakeModes();
		const planning = session({ agents: [writer()], modes });
		await planning.start();
		modes.state.plan.status = "active";
		await planning.turn();
		planning.timers.fire();
		await until(() => planning.timers.delays().length === 1);
		expect(planning.sent).toHaveLength(1);
		expect(planning.timers.delays()).toEqual([HOLD_MS]);
		await planning.controller.finish("shutdown");
	});

	test("a pending round wait dies with the run: shutdown and a budget stop between turns send nothing", async () => {
		for (const end of ["shutdown", "budget"] as const) {
			const h =
				end === "budget"
					? session({ config: { ...SESSION_TEAM, budget: { perRunUsd: 1, onExceed: "stop" } }, agents: [writer()] })
					: session({ agents: [writer()] });
			const runId = await h.start();
			await h.turn();
			expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
			if (end === "budget") recordCost(runId, "a/i", 2);
			else await h.controller.finish("shutdown");
			expect(h.controller.directing()).toBe(false);
			expect(h.timers.pending()).toBe(0);
			await until(async () => (await readRun(h.sessionDir, runId))?.status !== "running");
			expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: end === "budget" ? "budget-exceeded" : "stopped", endReason: end });
			h.timers.fire();
			expect(h.sent).toHaveLength(1);
		}
	});
});

describe("waiting for the user", () => {
	test("a quiet planned turn waits with no notice, and the user's turn continues the same run to verified", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents, tree: () => treeAt() });
		const runId = await h.start();
		expect(h.notices).toEqual([]);
		const target = "waiting.txt";
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id: "waited", kind: "change", criterion: "the file holds the edit", path: target }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		await h.turn();
		// A plan that only laid out a lane moved nothing: the run waits for the user and says nothing in the transcript.
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.controller.waiting()).toMatchObject({ cause: "stalled", round: 1 });
		expect(h.sent).toHaveLength(1);
		expect(h.notices).toEqual([]);

		await writeFile(path.join(root, target), "edited\n");
		await h.controller.refreshDirectorTree(runId);
		expect(h.controller.active()?.results?.find(row => row.id === "waited")).toMatchObject({ state: "reviewable" });
		agents.push(writer({ id: "Impl", lastChangeAt: T0 + 1 }));
		agents.push(verdict(T0 + 2, true, F0));
		await h.turn();
		// Same run, one more user turn: the round count does not rise for it.
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ runId, status: "done", endReason: "verified", turns: 1 });
	});

	test("a blocked result waits for the user instead of closing the run", async () => {
		const h = session({ agents: [] });
		const runId = await h.start();
		const plan = planFor(
			[{ name: "report", kind: "code", role: "implementer", files: ["blocked.txt"], results: [{ id: "blocked-change", kind: "change", criterion: "blocked.txt changed", path: "blocked.txt" }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		noteRunSpawn(runId, {
			...spawn,
			agent: "storm-implementer",
			spawnKey: "report",
			outcome: "blocked",
			code: "no-config",
			reason: "팀 설정이 없습니다. /storm 으로 팀을 설정하세요.",
		});
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "blocked");
		expect(h.controller.active()).toMatchObject({ status: "running", waiting: { cause: "blocked" } });
		expect(h.controller.active()?.results?.find(row => row.id === "blocked-change")).toMatchObject({ state: "pending", remedy: "blocked" });
		await h.controller.finish("interrupted");
	});

	test("waiting time is not counted against the minutes limit", async () => {
		let clock = T0;
		const h = session({ now: () => clock, agents: [] });
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: ["timed.txt"], results: [{ id: "timed", kind: "change", criterion: "timed.txt changed", path: "timed.txt" }] }],
			{ implementer: 1 },
		);
		const started = await h.controller.startWithPlan(h.ctx, { task: "probe", minutes: 1 }, plan);
		if (!started.ok) throw new Error(started.reason);
		await h.controller.onAgentEnd({}, h.ctx);
		await until(() => h.controller.waiting()?.cause === "stalled");
		clock = T0 + 30 * 60_000;
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		const live = h.controller.active();
		expect(live).toMatchObject({ status: "running", pausedMs: 30 * 60_000 });
		expect(live?.endReason).toBeUndefined();
		expect(activeMs(live!, clock)).toBe(0);
		await h.controller.finish("interrupted");
	});

	test("the first turn of a resumed run is judged from its restored rows, not as progress", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents, tree: () => treeAt() });
		const runId = await h.start({ task: "t" });
		const target = "restored.txt";
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id: "restored", kind: "change", criterion: "the restored content is GOOD", path: target, contains: "GOOD" }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "w1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "GOOD\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "w1",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:w1:${spawnKey}` }),
			citations: [],
		});
		expect(h.controller.active()?.results?.find(row => row.id === "restored")).toMatchObject({ state: "accepted" });
		await h.controller.finish("interrupted");
		// The earlier run's activity is not this run's: only the restored row is carried.
		agents.length = 0;

		const next = await h.start({ task: "continue", resumeOf: runId });
		expect(h.controller.active()?.results?.find(row => row.id === "restored")).toMatchObject({ state: "accepted", restoredFrom: runId });
		const before = h.sent.length;
		await h.turn();
		// The restored row is not this run's progress, and only a review is left: Storm drives the review round.
		h.timers.fire();
		await until(() => h.sent.length === before + 1);
		expect(h.sent[before]?.split("\n")[0]).toContain('round="2"');
		expect(h.sent[before]).toContain("[storm:review]");
		expect(h.controller.active()).toMatchObject({ runId: next, status: "running", turns: 1 });
		await h.controller.finish("interrupted");
	});

	test("a round already chosen is sent after a user turn that changed nothing", async () => {
		const h = session({ agents: [writer()], tree: () => treeAt() });
		const runId = await h.start();
		await h.turn();
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		// The user's interjected turn moves nothing: the baseline stays where the round was chosen from.
		await h.turn();
		expect(h.sent).toHaveLength(1);
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]?.split("\n")[0]).toBe(`<storm-run id="${runId}" round="2">`);
		expect(h.controller.active()?.turns).toBe(1);
		await h.controller.finish("interrupted");
	});

	test("submitting one of two declared results is progress through the row mark", async () => {
		await writeFile(path.join(root, "other.txt"), "B\n");
		const h = session({ agents: [], tree: () => treeAt() });
		const runId = await h.start();
		const plan = planFor(
			[
				{ name: "a", kind: "code", role: "implementer", files: ["a.txt"], results: [{ id: "ra", kind: "change", criterion: "a.txt changed", path: "a.txt" }] },
				{ name: "b", kind: "code", role: "implementer", files: ["other.txt"], results: [{ id: "rb", kind: "change", criterion: "other.txt changed", path: "other.txt" }] },
			],
			{ implementer: 2 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.sent).toHaveLength(1);
		// No worker counter and no gate witness moved: only the row mark can see this submission.
		await writeFile(path.join(root, "a.txt"), "A\n");
		await h.controller.refreshDirectorTree(runId);
		expect(h.controller.active()?.results?.find(row => row.id === "ra")).toMatchObject({ state: "reviewable" });
		expect(h.controller.active()?.results?.find(row => row.id === "rb")).toMatchObject({ state: "pending" });
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);
		// The round goes on the row mark alone; it names the row still owed, not the submission already held.
		expect(h.sent[1]).toContain("rb");
		expect(h.controller.active()?.results?.find(row => row.id === "ra")).toMatchObject({ state: "reviewable" });
		await h.controller.finish("interrupted");
	});
});

describe("rechecking a wait", () => {
	const quietPlan = (target: string, id = "waited"): RunPlan => planFor(
		[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id, kind: "change", criterion: "the file holds the edit", path: target }] }],
		{ implementer: 1 },
	);

	test("a worker ending under a wait sends the round the wait withheld, without a turn", async () => {
		const agents: AgentEntry[] = [agentEntry({ id: "Impl", role: "implementer", state: "running", changes: 0 })];
		const h = session({ agents, tree: () => treeAt() });
		const runId = await h.start();
		expect(h.controller.ending()).toBe(false);
		expect(await h.controller.setPlan(h.ctx, quietPlan("recheck.txt"))).toEqual({ ok: true });
		h.controller.onAgentStart();
		expect(h.controller.active()?.runRound).toBe(1);
		await h.controller.onAgentEnd({}, h.ctx);
		await until(() => h.controller.waiting()?.cause === "stalled");
		// A worker still runs under the wait: the run polls the cheap work check instead of deciding.
		expect(h.timers.delays()).toEqual([DEFAULT_TIMINGS.drainPollMs]);
		expect(h.sent).toHaveLength(1);
		expect(h.controller.active()?.runRound).toBeUndefined();

		agents[0]!.state = "idle";
		agents[0]!.changes = 1;
		noteWorkerEnd(runId);
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]?.split("\n")[0]).toBe(`<storm-run id="${runId}" round="2">`);
		// The round is the wait's end: its turn, once started, is round two.
		expect(h.controller.waiting()).toBeUndefined();
		h.controller.onAgentStart();
		expect(h.controller.active()?.runRound).toBe(2);
		await h.controller.finish("interrupted");
	});

	test("with two workers one ending sends nothing; the round goes after the second", async () => {
		const agents: AgentEntry[] = [
			agentEntry({ id: "A", role: "implementer", state: "running", changes: 0 }),
			agentEntry({ id: "B", role: "implementer", state: "running", changes: 0 }),
		];
		const h = session({ agents, tree: () => treeAt() });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, quietPlan("pair.txt"))).toEqual({ ok: true });
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.timers.delays()).toEqual([DEFAULT_TIMINGS.drainPollMs]);

		agents[0]!.state = "idle";
		agents[0]!.changes = 1;
		noteWorkerEnd(runId);
		h.timers.fire();
		await until(() => h.timers.pending() === 1);
		expect(h.sent).toHaveLength(1);
		expect(h.timers.delays()).toEqual([DEFAULT_TIMINGS.drainPollMs]);

		agents[1]!.state = "idle";
		noteWorkerEnd(runId);
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]?.split("\n")[0]).toBe(`<storm-run id="${runId}" round="2">`);
		await h.controller.finish("interrupted");
	});

	test("a settlement finishing under a wait looks again without a turn", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents, tree: () => treeAt() });
		const runId = await h.start();
		const target = "settled.txt";
		const plan = quietPlan(target, "settled");
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.timers.pending()).toBe(0);
		const spawnKey = admit(h, plan, agents, "write");
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "s1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "edited\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "s1",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:s1:${spawnKey}` }),
			citations: [],
		});
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]?.split("\n")[0]).toBe(`<storm-run id="${runId}" round="2">`);
		await h.controller.finish("interrupted");
	});

	test("a job batch's end under a wait looks again", async () => {
		const h = session({
			config: { ...SESSION_TEAM, jobs: [{ name: "experiment", argv: [process.execPath, "-e", 'console.log("OK")'] }] },
		});
		await h.start({ task: "run the experiment" });
		const plan: RunPlan = {
			submittedAt: "2026-11-20T09:00:00.000Z",
			workers: {},
			lanes: [{ name: "experiment", kind: "run", role: "quick", job: "experiment", results: [{ id: "experiment-outcome", kind: "answer", criterion: "record observed outcome", contains: "OK" }] }],
		};
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.timers.pending()).toBe(0);
		expect(await h.controller.executeJobs(h.ctx, ["experiment"], () => true)).toMatchObject({ ok: true });
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		h.timers.fire();
		await until(() => h.sent.length === 2 || !h.controller.directing());
		await h.controller.finish("interrupted");
	});

	test("a worker's own tool notification does not recheck, and checking live work reads no gate", async () => {
		let reads = 0;
		const agents: AgentEntry[] = [
			agentEntry({ id: "A", role: "implementer", state: "running", changes: 0 }),
			agentEntry({ id: "B", role: "implementer", state: "running", changes: 0 }),
		];
		const h = session({
			agents,
			tree: () => {
				reads += 1;
				return treeAt();
			},
		});
		await h.start();
		expect(await h.controller.setPlan(h.ctx, quietPlan("touch.txt"))).toEqual({ ok: true });
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		const before = reads;
		touchRun(h.controller.active()!.runId);
		expect(h.timers.delays()).toEqual([DEFAULT_TIMINGS.drainPollMs]);
		h.timers.fire();
		await until(() => h.timers.pending() === 1);
		// The poll found live work: no tree or gate read, and the same cheap check is armed again.
		expect(reads).toBe(before);
		expect(h.timers.delays()).toEqual([DEFAULT_TIMINGS.drainPollMs]);
		expect(h.sent).toHaveLength(1);
		await h.controller.finish("interrupted");
	});

	test("live work that reports no event still starts one look once it is gone", async () => {
		let reads = 0;
		const agents: AgentEntry[] = [agentEntry({ id: "Other", role: "implementer", state: "running", changes: 0 })];
		const h = session({
			agents,
			tree: () => {
				reads += 1;
				return treeAt();
			},
		});
		await h.start();
		expect(await h.controller.setPlan(h.ctx, quietPlan("silent.txt"))).toEqual({ ok: true });
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		const before = reads;
		h.timers.fire();
		await until(() => h.timers.pending() === 1);
		expect(reads).toBe(before);
		// The child is on another thread: its end arrives only through the agent list, with no `noteWorkerEnd`.
		agents[0]!.state = "idle";
		h.timers.fire();
		await until(() => reads > before);
		expect(h.timers.pending()).toBe(0);
		// No progress: the look leaves the wait where it was.
		expect(h.controller.waiting()?.cause).toBe("stalled");
		expect(h.sent).toHaveLength(1);
		await h.controller.finish("interrupted");
	});

	test("a host job bound to the run keeps the wait polling even with no agent row", async () => {
		let reads = 0;
		let running: AsyncJobSnapshot["running"] = [
			{ id: "job", type: "task", status: "running", label: "run job", startTime: 0, ownerId: "job-owner" },
		];
		const h = session({
			agents: [],
			asyncJobs: () => ({ running, recent: [], delivery: {} as AsyncJobSnapshot["delivery"] }),
			tree: () => {
				reads += 1;
				return treeAt();
			},
		});
		const runId = await h.start();
		noteRunSpawn(runId, { ...spawn, spawnKey: "job-owner" });
		expect(await h.controller.setPlan(h.ctx, quietPlan("job.txt"))).toEqual({ ok: true });
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		const before = reads;
		h.timers.fire();
		await until(() => h.timers.pending() === 1);
		expect(reads).toBe(before);
		// The job leaves the snapshot with no event at all.
		running = [];
		h.timers.fire();
		await until(() => reads > before);
		expect(h.timers.pending()).toBe(0);
		await h.controller.finish("interrupted");
	});

	test("the worker-end notice reaches only the controller that owns the run, and never after it ends", async () => {
		const h = session({ agents: [] });
		const other = session({ agents: [] });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, quietPlan("notice.txt"))).toEqual({ ok: true });
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.timers.pending()).toBe(0);
		noteWorkerEnd(runId);
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		expect(other.timers.pending()).toBe(0);
		expect(other.controller.waiting()).toBeUndefined();
		await h.controller.finish("interrupted");
		noteWorkerEnd(runId);
		expect(h.timers.pending()).toBe(0);
	});

	test("a run stopped while waiting keeps no wait and counts the open pause", async () => {
		let clock = T0;
		const h = session({ now: () => clock, agents: [] });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, quietPlan("closed.txt"))).toEqual({ ok: true });
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.controller.waiting()?.idleSince).toBeDefined();
		clock += 30 * 60_000;
		const final = await h.controller.finish("interrupted");
		expect(final?.waiting).toBeUndefined();
		expect(final?.pausedMs).toBe(30 * 60_000);
		expect(final).toMatchObject({ status: "stopped", endReason: "interrupted" });
		expect(h.controller.waiting()).toBeUndefined();
		expect(h.controller.ending()).toBe(false);
		expect((await readRun(h.sessionDir, runId))?.waiting).toBeUndefined();
	});

	test("a wait with a worker still running counts as active time, not a pause", async () => {
		let clock = T0;
		const agents: AgentEntry[] = [agentEntry({ id: "Impl", role: "implementer", state: "running", changes: 0 })];
		const h = session({ now: () => clock, agents, tree: () => treeAt() });
		await h.start();
		expect(await h.controller.setPlan(h.ctx, quietPlan("active.txt"))).toEqual({ ok: true });
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.controller.waiting()?.idleSince).toBeUndefined();
		clock += 30 * 60_000;
		const live = h.controller.active();
		expect(live?.pausedMs ?? 0).toBe(0);
		expect(activeMs(live!, clock)).toBe(30 * 60_000);
		agents[0]!.state = "idle";
		noteWorkerEnd(h.controller.active()!.runId);
		h.timers.fire();
		await until(() => h.timers.pending() === 0);
		// The work is gone: the wait's pause starts and the worked time stays on the record.
		await until(() => h.controller.waiting()?.idleSince !== undefined);
		expect(h.controller.active()?.pausedMs ?? 0).toBe(0);
		await h.controller.finish("interrupted");
	});

	test("a run stopped while its worker drains reports ending until the work settles", async () => {
		const agents: AgentEntry[] = [agentEntry({ id: "Impl", role: "implementer", state: "running" })];
		const h = session({ agents });
		const runId = await h.start();
		expect(h.controller.ending()).toBe(false);
		expect(await h.controller.finish("interrupted")).toBeUndefined();
		expect(h.controller.ending()).toBe(true);
		agents[0]!.state = "idle";
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.status !== "running");
		expect(h.controller.ending()).toBe(false);
	});
});

describe("changes seen through the work tree", () => {
	const BASE = "base-0";
	const implementer = agentEntry({ id: "Impl", role: "implementer", changes: 0 });
	const reading = (state: TreeState, base = BASE): TreeReading => ({ base, state });
	/** Lets every promise continuation queued so far run: the macrotask after them cannot overtake any. */
	const drained = async (): Promise<void> => {
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
	};

	test("a tree change without an edit tool gets a round, and a verdict against the tree now verifies the run", async () => {
		let tree = treeOf("d0", "f0");
		const agents: AgentEntry[] = [implementer];
		const h = session({ agents: () => agents, tree: () => reading(tree) });
		const runId = await h.start();
		tree = treeOf("d1", "f0");
		await h.turn();
		expect(h.sent).toHaveLength(1);
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]?.split("\n")[0]).toBe(`<storm-run id="${runId}" round="2">`);

		agents.push(verdict(T0 + 1, true, "d1:f0"));
		await h.turn();
		expect(h.sent).toHaveLength(2);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "done", endReason: "verified", turns: 2 });
	});

	test("the run reads its main tree against the start commit at every decision", async () => {
		const calls: Array<{ root: string; base?: string }> = [];
		let tree = treeOf("d0", "f0");
		const h = session({
			agents: [implementer],
			tree: (readRoot, base) => {
				calls.push({ root: readRoot, ...(base !== undefined ? { base } : {}) });
				return reading(tree);
			},
		});
		await h.start();
		expect(calls).toEqual([{ root }]);
		expect(activeLedgerRun(h.sessionDir)?.base).toBe(BASE);
		tree = treeOf("d1", "f0");
		await h.turn();
		expect(calls.at(-1)).toEqual({ root, base: BASE });
		await h.controller.finish("shutdown");
	});

	test("an outside writer that moves the tree after every re-review waits, not a third re-review", async () => {
		let now = T0;
		let tree = treeOf("d0", "f0");
		const agents: AgentEntry[] = [implementer];
		const review = (at: number, treeHash: string): StructuredReviewAgent => ({
			...agentEntry({
				id: `Rev${at}`,
				name: "storm-reviewer",
				role: "reviewer",
				review: { reviews: 1, passed: 1, failed: 0, findings: [0, 0, 0, 0] },
				lastVerdict: { at, correct: true, tree: treeHash },
			}),
			reviewLog: [{ at, correct: true, findings: [], tree: treeHash }],
		});
		const h = session({ agents: () => agents, tree: () => reading(tree), now: () => now });
		const runId = await h.start();
		tree = treeOf("d1", "f0");
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);

		// Round 2: a verdict against d1, then the tree moves again before the turn ends.
		agents.push(review(T0 + 10, "d1:f0"));
		tree = treeOf("d2", "f0");
		now = T0 + 100;
		await h.turn();
		expect(h.sent).toHaveLength(2);
		h.timers.fire();
		await until(() => h.sent.length === 3);
		expect(h.sent[2]?.split("\n")[0]).toBe(`<storm-run id="${runId}" round="3">`);

		// Round 3 re-reviewed d2 and the tree moved again with no team activity: only the reviewer's count grew, which
		// is no progress. The run waits instead of asking for a third re-review.
		agents.push(review(T0 + 200, "d2:f0"));
		tree = treeOf("d3", "f0");
		now = T0 + 300;
		await h.turn();
		expect(h.sent).toHaveLength(3);
		expect(h.timers.pending()).toBe(0);
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.controller.active()).toMatchObject({ status: "running", turns: 3, waiting: { cause: "stalled" } });
		await h.controller.finish("interrupted");
	});

	test("a team change after the re-review's verdict is not excused and gets another round", async () => {
		let now = T0;
		let tree = treeOf("d0", "f0");
		const impl = agentEntry({ id: "Impl", role: "implementer", changes: 0 });
		const agents: AgentEntry[] = [impl];
		const review = (at: number, pair: string): StructuredReviewAgent => ({
			...agentEntry({
				id: `Rev${at}`,
				name: "storm-reviewer",
				role: "reviewer",
				review: { reviews: 1, passed: 1, failed: 0, findings: [0, 0, 0, 0] },
				lastVerdict: { at, correct: true, tree: pair },
			}),
			reviewLog: [{ at, correct: true, findings: [], tree: pair }],
		});
		const h = session({ agents: () => agents, tree: () => reading(tree), now: () => now });
		const runId = await h.start();
		tree = treeOf("d1", "f0");
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);

		// Round 2: the tree moves with no other agent active, so round 3 is a tree-only re-review.
		agents.push(review(T0 + 10, "d1:f0"));
		tree = treeOf("d2", "f0");
		now = T0 + 100;
		await h.turn();
		expect(h.sent).toHaveLength(2);
		h.timers.fire();
		await until(() => h.sent.length === 3);

		// Round 3: a fresh verdict, then the team works and the tree moves: not an outside change, so no excuse.
		agents.push(review(T0 + 200, "d2:f0"));
		impl.lastActivityAt = T0 + 250;
		tree = treeOf("d3", "f0");
		await h.turn();
		expect(h.sent).toHaveLength(3);
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		h.timers.fire();
		await until(() => h.sent.length === 4);
		expect(h.sent[3]?.split("\n")[0]).toBe(`<storm-run id="${runId}" round="4">`);
		// Team activity is progress: the round carries no change-approach directive.
		expect(h.sent[3]!.split("\n").length).toBe(h.sent[2]!.split("\n").length);
		await h.controller.finish("shutdown");
	});

	test("a tree that changes while no agent does anything leaves the run waiting after one quiet turn", async () => {
		let tree = treeOf("d0", "f0");
		const h = session({ tree: () => reading(tree) });
		await h.start();
		tree = treeOf("d1", "f0");
		await h.turn();
		// An outside writer's change is not progress the team owns, but a review of that tree is still owed: the first
		// quiet turn asks for it, and the round after that moves nothing, so the cap waits instead of asking again.
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]).toContain("[storm:review]");
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 3);
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.controller.active()).toMatchObject({ status: "running", turns: 3, waiting: { cause: "stalled" } });
		await h.controller.finish("interrupted");
	});

	test("a tree read that fails after a known start counts as a change", async () => {
		let calls = 0;
		const h = session({
			agents: [implementer],
			tree: () => (++calls === 1 ? reading(treeOf("d0", "f0")) : undefined),
		});
		await h.start();
		await h.turn();
		expect(h.sent).toHaveLength(1);
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		expect(h.controller.active()).toMatchObject({ status: "running", turns: 1 });
		await h.controller.finish("shutdown");
	});

	test("a tree that changes after the passing verdict makes the next gate stale", async () => {
		let tree = treeOf("d0", "f0");
		const agents: AgentEntry[] = [implementer];
		const h = session({ agents: () => agents, tree: () => reading(tree) });
		const runId = await h.start();
		tree = treeOf("d1", "f0");
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);

		// Round 2: a passing verdict against d1, then the tree moves again before the turn ends.
		agents.push(verdict(T0 + 1, true, "d1:f0"));
		tree = treeOf("d2", "f0");
		await h.turn();
		expect(h.sent).toHaveLength(2);
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		h.timers.fire();
		await until(() => h.sent.length === 3);
		expect(h.sent[2]?.split("\n")[0]).toBe(`<storm-run id="${runId}" round="3">`);

		agents.push(verdict(T0 + 2, true, "d2:f0", { id: "Rev2" }));
		await h.turn();
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "done", endReason: "verified", turns: 3 });
	});

	test("a held look reads no tree until the hold clears", async () => {
		let calls = 0;
		let tree = treeOf("d0", "f0");
		const h = session({
			agents: [implementer],
			tree: () => {
				calls++;
				return reading(tree);
			},
		});
		await h.start();
		tree = treeOf("d1", "f0");
		await h.turn();
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		h.hold.editor = "draft";
		h.timers.fire();
		expect(h.timers.delays()).toEqual([HOLD_MS]);
		expect(calls).toBe(2);
		h.timers.fire();
		expect(h.timers.delays()).toEqual([HOLD_MS]);
		expect(calls).toBe(2);
		// The hold has cleared: the look decides, reading the tree once.
		h.hold.editor = "";
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(calls).toBe(3);
		await h.controller.finish("shutdown");
	});

	test("without a tree dep a positive verdict cannot bind, so the run stays unverified", async () => {
		const agents: AgentEntry[] = [writer()];
		const h = session({ agents });
		const runId = await h.start();
		await h.turn();
		expect(h.sent).toHaveLength(1);
		h.timers.fire();
		await until(() => h.sent.length === 2);
		agents.push(verdict(T0 + 1, true));
		await h.turn();
		expect(h.controller.active()).toMatchObject({ status: "running", turns: 2 });
		expect((await readRun(h.sessionDir, runId))?.endReason).toBeUndefined();
		await h.controller.finish("shutdown");
	});

	test("a decision that resolves after a turn started is dropped", async () => {
		let calls = 0;
		let resolveNow: ((reading: TreeReading | undefined) => void) | undefined;
		const h = session({
			agents: [implementer],
			tree: () => {
				calls++;
				if (calls === 1) return reading(treeOf("d0", "f0"));
				const deferred = Promise.withResolvers<TreeReading | undefined>();
				resolveNow = deferred.resolve;
				return deferred.promise;
			},
		});
		await h.start();
		h.controller.onAgentStart();
		const settled = h.controller.onAgentEnd({}, h.ctx);
		await until(() => resolveNow !== undefined);
		// A new turn starts while the decision waits for the tree.
		h.controller.onAgentStart();
		resolveNow?.(reading(treeOf("d1", "f0")));
		await settled;
		expect(h.sent).toHaveLength(1);
		expect(h.timers.pending()).toBe(0);
		expect(h.controller.directing()).toBe(true);
		expect(h.controller.active()).toMatchObject({ status: "running", turns: 1 });
		await h.controller.finish("shutdown");
	});

	test("a decision that resolves after the run ended is dropped", async () => {
		let calls = 0;
		let resolveNow: ((reading: TreeReading | undefined) => void) | undefined;
		const h = session({
			agents: [implementer],
			tree: () => {
				calls++;
				if (calls === 1) return reading(treeOf("d0", "f0"));
				const deferred = Promise.withResolvers<TreeReading | undefined>();
				resolveNow = deferred.resolve;
				return deferred.promise;
			},
		});
		await h.start();
		h.controller.onAgentStart();
		const settled = h.controller.onAgentEnd({}, h.ctx);
		await until(() => resolveNow !== undefined);
		// The run ends while the decision waits for the tree.
		await h.controller.finish("shutdown");
		resolveNow?.(reading(treeOf("d1", "f0")));
		await settled;
		expect(h.sent).toHaveLength(1);
		expect(h.timers.pending()).toBe(0);
		expect(await lastRun(h.sessionDir)).toMatchObject({ endReason: "shutdown" });
	});

	test("a look that resolves after a turn started is dropped", async () => {
		let calls = 0;
		let resolveNow: ((reading: TreeReading | undefined) => void) | undefined;
		let tree = treeOf("d0", "f0");
		const h = session({
			agents: [implementer],
			tree: () => {
				calls++;
				// The start and the round's decision are read at once; the look after the delay is held open.
				if (calls <= 2) return reading(tree);
				const deferred = Promise.withResolvers<TreeReading | undefined>();
				resolveNow = deferred.resolve;
				return deferred.promise;
			},
		});
		await h.start();
		tree = treeOf("d1", "f0");
		await h.turn();
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		h.timers.fire();
		await until(() => resolveNow !== undefined);
		// A turn starts while the look waits for the tree.
		h.controller.onAgentStart();
		resolveNow?.(reading(treeOf("d2", "f0")));
		await drained();
		expect(h.sent).toHaveLength(1);
		expect(h.timers.pending()).toBe(0);
		expect(h.controller.directing()).toBe(true);
		await h.controller.finish("shutdown");
	});

	test("a look that resolves after the run ended is dropped", async () => {
		let calls = 0;
		let resolveNow: ((reading: TreeReading | undefined) => void) | undefined;
		let tree = treeOf("d0", "f0");
		const h = session({
			agents: [implementer],
			tree: () => {
				calls++;
				if (calls <= 2) return reading(tree);
				const deferred = Promise.withResolvers<TreeReading | undefined>();
				resolveNow = deferred.resolve;
				return deferred.promise;
			},
		});
		await h.start();
		tree = treeOf("d1", "f0");
		await h.turn();
		h.timers.fire();
		await until(() => resolveNow !== undefined);
		await h.controller.finish("shutdown");
		resolveNow?.(reading(treeOf("d2", "f0")));
		await drained();
		expect(h.sent).toHaveLength(1);
		expect(h.timers.pending()).toBe(0);
	});
});

describe("interrupted waits", () => {
	test("Esc during an async wait enters an interrupt wait and sends nothing", async () => {
		const h = session({ agents: [writer()] });
		await h.start();
		h.controller.onAgentStart();
		// omp pauses the run on the subagents; only their work can resume it.
		await h.controller.onAgentEnd({ willContinue: true, awaitingAsyncWork: true }, h.ctx);
		expect(h.controller.directing()).toBe(true);
		// Esc ends the paused turn, not the run: no new turn, no assistant message marked aborted, no recheck.
		await h.controller.onAgentEnd({}, h.ctx);
		expect(h.sent).toHaveLength(1);
		expect(h.timers.pending()).toBe(0);
		expect(h.controller.active()).toMatchObject({ status: "running", turns: 1, waiting: { cause: "interrupt" } });
		await h.controller.finish("interrupted");
	});

	test("an async wait that resumes with a new turn decides as usual", async () => {
		const h = session({ agents: [writer()] });
		await h.start();
		h.controller.onAgentStart();
		await h.controller.onAgentEnd({ awaitingAsyncWork: true }, h.ctx);
		h.controller.onAgentStart();
		await h.controller.onAgentEnd({}, h.ctx);
		expect(h.sent).toHaveLength(1);
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		expect(h.controller.directing()).toBe(true);
	});

	test("a prompt omp dropped because the user interrupted its setup enters an interrupt wait, not no-progress", async () => {
		const h = session({
			agents: [writer()],
			send: async text => {
				if (!text.includes('round="2"')) return;
				const error = new Error("Prompt dropped before provider dispatch.");
				error.name = "PromptDroppedError";
				throw error;
			},
		});
		await h.start();
		await h.turn();
		h.timers.fire();
		await until(() => h.controller.waiting()?.cause === "interrupt");
		expect(h.controller.active()).toMatchObject({ status: "running", turns: 1, waiting: { cause: "interrupt" } });
		expect(h.notices.filter(n => n.level === "warning")).toHaveLength(0);
		await h.controller.finish("interrupted");
	});
});

describe("Esc and the placements it revokes", () => {
	test("Esc revokes the batch placements and follow-up approvals the turn only made", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const lanes = h.controller.runLanes();
		if (lanes === undefined) throw new Error("the run has no lane table");
		const probe = planFor([
			{ name: "probe", kind: "code", role: "implementer", files: ["p.ts"], goal: "Write p.ts" },
			{ name: "read", kind: "explore", role: "explorer", goal: "Read" },
		], { implementer: 1, explorer: 1 });
		const placed = lanes.place({ agent: "storm-implementer", name: "probe", task: "Write" }, probe, h.config, { callId: "call-place", agents });
		if (!placed.ok) throw new Error(placed.reason);
		const handle = String(placed.input.name);
		const idle = [agentEntry({ id: "R0", state: "idle" })];
		const follow = lanes.checkFollowUp({
			agentId: "R0", agent: "storm-explorer", role: "explorer", lane: probe.lanes[1]!, isolated: false,
			agents: idle, callId: "call-follow", runId,
		});
		if (!follow.ok) throw new Error(follow.reason);
		h.controller.onAgentStart();
		await h.controller.onAgentEnd({ messages: [{ role: "assistant", stopReason: "aborted" }] }, h.ctx);
		expect(h.controller.waiting()?.cause).toBe("interrupt");
		// Nothing the interrupted turn only placed survives it, and a late hook for its key is refused for that reason.
		expect(lanes.placementAgent(handle)).toBeUndefined();
		expect(lanes.wasRevoked(handle)).toBe(true);
		expect(lanes.followUpHeld(follow.token)).toBe(false);
		expect(lanes.laneBusy("probe")).toBe(false);
		await h.controller.finish("interrupted");
	});
});

describe("stopByUser", () => {
	test("it ends a waiting run at once", async () => {
		const h = session();
		const result = await h.controller.startWithPlan(h.ctx, ask("probe"), planFor([
			{ name: "probe", kind: "code", role: "implementer", files: ["p.ts"], goal: "Write p.ts" },
		], { implementer: 1 }));
		if (!result.ok) throw new Error(result.reason);
		await h.controller.onAgentEnd({}, h.ctx);
		await until(() => h.controller.waiting() !== undefined);
		expect(await h.controller.stopByUser(h.ctx)).toEqual({ kind: "stopped", runId: result.runId });
		expect(await readRun(h.sessionDir, result.runId)).toMatchObject({ status: "stopped", endReason: "interrupted" });
		expect((await readRun(h.sessionDir, result.runId))?.waiting).toBeUndefined();
	});

	test("during a turn it decides the end and aborts that turn", async () => {
		const h = session();
		const runId = await h.start();
		h.controller.onAgentStart();
		expect(await h.controller.stopByUser(h.ctx)).toEqual({ kind: "stopped", runId });
		expect(h.aborts()).toBe(1);
		expect(h.controller.ending()).toBe(true);
		await h.controller.onAgentEnd({}, h.ctx);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "stopped", endReason: "interrupted" });
	});

	test("with owned work running it drains and says how many workers stop first", async () => {
		const agents = [agentEntry({ id: "Impl", role: "implementer", state: "running" })];
		const h = session({ agents });
		const runId = await h.start();
		expect(await h.controller.stopByUser(h.ctx)).toEqual({ kind: "draining", runId, workers: 1 });
		expect(getLedgerRun(runId)?.closing).toBe(true);
		agents[0]!.state = "idle";
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.status === "stopped");
	});

	test("a queued run is cancelled before it opens", async () => {
		const h = session();
		const queued = h.controller.request(ask("queued"));
		if (!queued.ok) throw new Error(queued.reason);
		expect(await h.controller.stopByUser(h.ctx)).toEqual({ kind: "cancelled-pending", runId: queued.runId });
		await h.controller.onAgentEnd({}, h.ctx);
		expect(activeLedgerRun(h.sessionDir)).toBeUndefined();
		expect(h.sent).toEqual([]);
	});

	test("a start still in flight is cancelled", async () => {
		const gate = Promise.withResolvers<AcquireRunLeaseResult>();
		const h = session({ lease: () => gate.promise });
		const starting = h.controller.start(h.ctx, ask("task"));
		expect(await h.controller.stopByUser(h.ctx)).toEqual({ kind: "cancelled-start" });
		gate.resolve({ ok: false, reason: "cancelled" });
		expect((await starting).ok).toBe(false);
		expect(activeLedgerRun(h.sessionDir)).toBeUndefined();
	});

	test("it reports none when nothing can be stopped", async () => {
		const h = session();
		expect(await h.controller.stopByUser(h.ctx)).toEqual({ kind: "none" });
	});
});

describe("run failures behind a timer", () => {
	/** Leaves the run records unwritable: a `finish` from a timer or a rejected send then throws. */
	const breakRecords = async (session: FakeSession): Promise<void> => {
		await rm(runsDir(session.sessionDir), { recursive: true, force: true });
		await writeFile(runsDir(session.sessionDir), "not a directory");
	};

	test("a look that cannot end the run reports the failure instead of leaving a rejected promise", async () => {
		const agents = [writer()];
		const h = session({ agents, tree: () => treeAt() });
		const runId = await h.start();
		await h.turn();
		agents.push(verdict(T0 + 1, true, F0));
		await breakRecords(h);
		h.timers.fire();
		await until(() => h.notices.some(n => n.level === "error"));
		await until(() => h.leases.released.includes(runId));
		expect(h.controller.directing()).toBe(false);
	});

	test("a rejected round send with unwritable records still waits quietly instead of throwing", async () => {
		const h = session({
			agents: [writer()],
			send: async text => {
				if (text.includes('round="2"')) throw new Error("session closed");
			},
		});
		await h.start();
		await h.turn();
		await breakRecords(h);
		h.timers.fire();
		await until(() => h.controller.waiting()?.cause === "send-failed");
		// The rejection was handled and the run still waits: no stop is attempted, so no error is reported.
		expect(h.notices.filter(n => n.level === "error")).toHaveLength(0);
		expect(h.notices.filter(n => n.level === "warning")).toHaveLength(0);
	});
});

describe("budget", () => {
	const budget = (onExceed: "stop" | "block-spawns"): StormConfig => ({ ...SESSION_TEAM, budget: { perRunUsd: 2, warnAtUsd: 1, onExceed } });

	test("stop: the warning line only warns; the limit aborts the turn once and the run ends with it as budget-exceeded", async () => {
		const h = session({ config: budget("stop") });
		const runId = await h.start();
		h.controller.onAgentStart();
		recordCost(runId, "a/i", 1);
		expect(h.notices.filter(n => n.level === "warning")).toHaveLength(1);
		expect(h.aborts()).toBe(0);
		recordCost(runId, "a/i", 1);
		expect(h.aborts()).toBe(1);
		expect(h.notices.filter(n => n.level === "warning")).toHaveLength(2);
		// More spend while the aborted turn winds down does not abort again.
		recordCost(runId, "a/i", 1);
		expect(h.aborts()).toBe(1);
		expect(h.controller.directing()).toBe(true);
		await h.controller.onAgentEnd({}, h.ctx);
		expect(h.controller.directing()).toBe(false);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "budget-exceeded", endReason: "budget", costUsd: 3 });
		expect(await readRunIndex(h.sessionDir)).toMatchObject([{ runId, status: "budget-exceeded" }]);
	});

	test("what the notices and labels say about the limit claims no more than it does: no message of any kind, nothing new starts, work in flight follows the choice", async () => {
		for (const onExceed of ["stop", "block-spawns"] as const) {
			const h = session({ config: budget(onExceed) });
			const runId = await h.start();
			h.controller.onAgentStart();
			recordCost(runId, "a/i", 3);
			const text = h.notices.filter(n => n.level === "warning").map(n => n.text).at(-1) ?? "";
			expect(text).toContain("관측된 지출");
			expect(text).toContain("어떤 agent:// 메시지도 보내지 않습니다");
			expect(text).toContain("진행 메모 포함");
			expect(text).toContain("새 스폰도 막습니다");
			// The two choices differ exactly where they act: the director's response and the running worker's next request.
			expect(text.includes("감독의 응답을 중단하고")).toBe(onExceed === "stop");
			expect(text.includes("다음 요청도 보내지 않습니다")).toBe(onExceed === "stop");
			expect(text.includes("지금 턴은 끝까지 진행")).toBe(onExceed === "block-spawns");
			expect(text).not.toContain("실행을 중단합니다");
			await h.controller.onAgentEnd({}, h.ctx);
			resetLedger();
		}
		// The setup choice and the status line state the same behaviours.
		expect(ON_EXCEED["block-spawns"]).toContain("모든 워커 메시지 차단");
		expect(ON_EXCEED["block-spawns"]).toContain("도는 턴은 끝까지");
		expect(ON_EXCEED.stop).toContain("모든 워커 메시지 차단");
		expect(ON_EXCEED.stop).toContain("다음 요청 중단");
		expect(ON_EXCEED.stop).not.toContain("끝까지 진행");
	});

	test("block-spawns: nothing is aborted and the run goes on to its own end", async () => {
		const h = session({ config: budget("block-spawns") });
		const runId = await h.start();
		h.controller.onAgentStart();
		recordCost(runId, "a/i", 5);
		expect(h.aborts()).toBe(0);
		expect(h.notices.filter(n => n.level === "warning")).toHaveLength(2);
		expect(h.controller.directing()).toBe(true);
		await h.controller.onAgentEnd({}, h.ctx);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "budget-exceeded", endReason: "no-changes" });
	});

	test("a stop during a turn with unverified changes ends budget, not the aborted turn's interruption", async () => {
		const h = session({ config: budget("stop"), agents: [writer()] });
		const runId = await h.start();
		h.controller.onAgentStart();
		recordCost(runId, "a/i", 2);
		expect(h.aborts()).toBe(1);
		// omp marks the aborted turn's last assistant message; without the end decided earlier it would read interrupted.
		await h.controller.onAgentEnd({ messages: [{ role: "assistant", stopReason: "aborted" }] }, h.ctx);
		expect(h.sent).toHaveLength(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "budget-exceeded", endReason: "budget", turns: 1 });
	});

	test("a stop between turns ends the run at once, before any next turn", async () => {
		const h = session({ config: budget("stop"), agents: [writer()] });
		const runId = await h.start();
		await h.turn();
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		recordCost(runId, "a/i", 2);
		expect(h.aborts()).toBe(0);
		expect(h.controller.directing()).toBe(false);
		expect(h.timers.pending()).toBe(0);
		await until(async () => (await readRun(h.sessionDir, runId))?.status === "budget-exceeded");
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ endReason: "budget", turns: 1 });
	});

	test("without a budget no spend warns or aborts", async () => {
		const h = session();
		const runId = await h.start();
		recordCost(runId, "a/i", 1_000);
		expect(h.aborts()).toBe(0);
		expect(h.notices.some(n => n.level !== "info")).toBe(false);
		expect((await h.controller.finish("verified"))?.status).toBe("done");
	});
});

describe("run-end cleanup", () => {
	const NOW = Date.parse("2026-11-20T10:00:00.000Z");
	const cleaning: StormConfig = { ...SESSION_TEAM, cleanup: true };
	let agentDir: string;
	let artifacts: string;

	beforeEach(async () => {
		agentDir = path.join(path.dirname(root), `agent-${path.basename(root)}`);
		artifacts = path.join(agentDir, "sessions", "proj", "sess");
		await mkdir(artifacts, { recursive: true });
		await writeFile(`${artifacts}.jsonl`, "");
	});

	const recordOf = (id: string) => path.join(artifacts, `${id}.jsonl`);

	/** Four earlier Storm runs on the trusted list, the oldest with one subagent whose omp record is on disk. */
	async function seedOlderRuns(sessionDir: string, owner: string, id = "Old"): Promise<void> {
		await writeFile(recordOf(id), "transcript");
		await writeFile(path.join(artifacts, `${id}.md`), "output");
		for (let n = 1; n <= 4; n++) {
			await recordTrustedRun(sessionDir, { runId: `run-old-${n}`, artifactsDir: artifacts, process: owner, agents: n === 1 ? [id] : [], endedAt: "t" });
		}
	}

	test("a finished run joins its own session's trusted list; another session's list stays separate", async () => {
		const h = session({ agents: [agent({ id: "A" }), agent({ id: "B" })], artifactsDir: artifacts, agentDir, now: () => NOW });
		const runId = await h.start();
		expect((await readRun(h.sessionDir, runId))?.artifactsDir).toBe(artifacts);
		expect(await readTrustedRuns(h.sessionDir)).toEqual([]);
		await h.turn();
		expect(await readTrustedRuns(h.sessionDir)).toEqual([
			{ runId, artifactsDir: artifacts, process: processKey(), agents: ["A", "B"], endedAt: new Date(NOW).toISOString() },
		]);

		// Reopening the same native session records into the same store; a shutdown records the run too.
		const closing = session({ sessionId: h.sessionId, artifactsDir: artifacts, agentDir });
		const closed = await closing.start();
		await closing.controller.finish("shutdown");
		expect((await readTrustedRuns(h.sessionDir)).map(run => run.runId)).toEqual([runId, closed]);

		// A different native session without an artifacts dir records nothing, and never touches the first list.
		const other = session({ agentDir });
		const unlisted = await other.start();
		expect((await readRun(other.sessionDir, unlisted))?.artifactsDir).toBeUndefined();
		await other.turn();
		expect(await readTrustedRuns(other.sessionDir)).toEqual([]);
		expect((await readTrustedRuns(h.sessionDir)).map(run => run.runId)).toEqual([runId, closed]);
	});

	test("with consent at start and at the end, an older run's parked agent loses its omp record and keeps its output", async () => {
		const h = session({ config: cleaning, artifactsDir: artifacts, agentDir, now: () => NOW });
		await seedOlderRuns(h.sessionDir, DEAD_PROCESS);
		const runId = await h.start();
		await h.turn();
		expect(existsSync(recordOf("Old"))).toBe(false);
		expect(existsSync(path.join(artifacts, "Old.md"))).toBe(true);
		const record = await readRun(h.sessionDir, runId);
		expect(record?.cleanup).toMatchObject({ agents: 1, files: 1, bytes: "transcript".length });
		expect((await readRunIndex(h.sessionDir))[0]).toMatchObject({ runId });
		expect((await readTrustedRuns(h.sessionDir))[0]?.cleaned).toEqual(["Old"]);
	});

	test("the approval in force when the run ends decides: consent withdrawn, or the team unapproved, mid-run deletes nothing", async () => {
		for (const variant of ["team", "cleanup-off", "unapproved", "invalid"] as const) {
			let current: ProjectState;
			const h = session({ config: cleaning, loadState: async () => current, artifactsDir: artifacts, agentDir });
			const owner = { agentDir: h.agentDir, sessionId: h.sessionId };
			const atStart = approvedState(root, cleaning, owner);
			current = atStart;
			const atEnd = (state: ProjectState): ProjectState => {
				if (variant === "team") return approvedState(root, SESSION_TEAM, owner);
				if (variant === "cleanup-off") return approvedState(root, { ...cleaning, cleanup: false }, owner);
				if (variant === "unapproved") return { ...state, approval: undefined };
				return { ...state, config: { status: "invalid", path: "x", errors: ["bad"] } };
			};
			await seedOlderRuns(atStart.sessionDir, DEAD_PROCESS);
			const runId = await h.start();
			current = atEnd(atStart);
			await h.turn();
			expect(existsSync(recordOf("Old"))).toBe(true);
			const record = await readRun(h.sessionDir, runId);
			expect(record?.status).toBe("ended");
			expect(record?.cleanup?.agents ?? 0).toBe(0);
			await rm(atStart.sessionDir, { recursive: true, force: true });
		}
	});

	test("consent given only mid-run deletes nothing either: the run started without it", async () => {
		let current: ProjectState;
		const h = session({ loadState: async () => current, artifactsDir: artifacts, agentDir });
		const owner = { agentDir: h.agentDir, sessionId: h.sessionId };
		const atStart = approvedState(root, SESSION_TEAM, owner);
		current = atStart;
		await seedOlderRuns(atStart.sessionDir, DEAD_PROCESS);
		await h.start();
		current = approvedState(root, cleaning, owner);
		await h.turn();
		expect(existsSync(recordOf("Old"))).toBe(true);
	});

	test("agents of this process are judged by the process ledger: parked ones are cleaned and marked, live ones stay", async () => {
		const h = session({ config: cleaning, artifactsDir: artifacts, agentDir, ledger: () => listAgents({ scope: h.sessionDir }), now: () => NOW });
		noteAgentStart({ id: "Parked", name: "storm-implementer", now: 1, scope: h.sessionDir });
		noteAgentParked("Parked", h.sessionDir);
		noteAgentStart({ id: "Live", name: "storm-implementer", now: 1, scope: h.sessionDir });
		await seedOlderRuns(h.sessionDir, processKey(), "Parked");
		await writeFile(recordOf("Live"), "transcript");
		await recordTrustedRun(h.sessionDir, { runId: "run-old-1", artifactsDir: artifacts, process: processKey(), agents: ["Parked", "Live"], endedAt: "t" });
		await h.start();
		await h.turn();
		expect(existsSync(recordOf("Parked"))).toBe(false);
		expect(existsSync(recordOf("Live"))).toBe(true);
		const ledger = listAgents({ scope: h.sessionDir });
		expect(ledger.find(entry => entry.id === "Parked")?.cleanedAt).toBe(NOW);
		expect(ledger.find(entry => entry.id === "Live")?.cleanedAt).toBeUndefined();
	});

	test("a run end never touches another session's records, trust list, counters or the repo", async () => {
		const h = session();
		const other = session();
		const foreign = runRecord({
			runId: "run-20261119-000000-oth0",
			status: "running",
			process: DEAD_PROCESS,
			startedAt: "2026-11-19T00:00:00.000Z",
		});
		await writeRun(other.sessionDir, foreign);
		await recordTrustedRun(other.sessionDir, {
			runId: foreign.runId,
			artifactsDir: path.join(root, "unused-artifacts"),
			process: DEAD_PROCESS,
			agents: [],
			endedAt: "2026-11-19T01:00:00.000Z",
		});
		await updateTrialState(other.sessionDir, "other-trial", current => ({ ...current, seen: 1 }));

		const runId = await h.start();
		await h.turn();
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "ended" });

		// The other session's record is not stopped, its trust list and counters are untouched, and nothing was written
		// into the target work tree (no implicit `.omp/storm`, no `.gitignore`).
		expect(await readRun(other.sessionDir, foreign.runId)).toEqual(foreign);
		expect((await readTrustedRuns(other.sessionDir)).map(run => run.runId)).toEqual([foreign.runId]);
		expect((await readTrialStates(other.sessionDir))["other-trial"]?.seen).toBe(1);
		expect(existsSync(path.join(root, ".omp"))).toBe(false);
		expect(existsSync(path.join(h.sessionDir, ".gitignore"))).toBe(false);
	});

	test("a crashed earlier run of the session is closed as stopped when this one ends", async () => {
		const crashed = runRecord({ runId: "run-20261119-000000-dead", status: "running", process: DEAD_PROCESS, startedAt: "2026-11-19T00:00:00.000Z" });
		const h = session();
		await writeRun(h.sessionDir, crashed);
		await h.start();
		await h.turn();
		expect(await readRun(h.sessionDir, crashed.runId)).toMatchObject({ status: "stopped", endedAt: crashed.startedAt });
	});
});

describe("director counters", () => {
	/** The options of a checkpoint compaction; a preflight's bare instructions string is not one. */
	const checkpointOptions = (options: string | CompactOptions | undefined): CompactOptions => {
		if (typeof options !== "object" || options === null) throw new Error("expected checkpoint options");
		return options;
	};

	test("count only while the run is active and land in the record", async () => {
		const h = session();
		h.controller.noteMainSpend(5);
		h.controller.noteBlockedEdit();
		h.controller.noteBlockedFollowUp();
		h.controller.noteBlockedRead();
		h.controller.noteRead(999, true);
		h.controller.noteMainContext(999_999);
		expect(h.controller.directing()).toBe(false);

		const runId = await h.start();
		h.controller.noteMainSpend(1.5);
		h.controller.noteMainSpend(0.5);
		h.controller.noteBlockedEdit();
		h.controller.noteBlockedFollowUp();
		h.controller.noteBlockedFollowUp();
		h.controller.noteMainContext(80_000);
		h.controller.noteMainContext(120_000);
		h.controller.noteMainContext(90_000);
		recordCost(runId, "a/i", 4);
		const record = await h.controller.finish("no-changes");
		expect(record).toMatchObject({ mainCostUsd: 2, blockedEdits: 1, blockedFollowUps: 2, costUsd: 4, maxMainContext: 120_000 });
		expect(record?.reads).toBeUndefined();
	});

	test("reads: calls, characters returned, the share a subagent had read too, and refusals, in the record and the index", async () => {
		const h = session();
		const runId = await h.start();
		h.controller.noteRead(3_000, false);
		h.controller.noteRead(6_500, true);
		h.controller.noteRead(500, true);
		h.controller.noteBlockedRead();
		const reads = { director: 3, directorChars: 10_000, duplicateChars: 7_000, blocked: 1 };
		expect(h.controller.active()?.reads).toEqual(reads);
		const record = await h.controller.finish("no-changes");
		expect(record?.reads).toEqual(reads);
		expect((await readRunIndex(h.sessionDir)).find(s => s.runId === runId)?.reads).toEqual(reads);
		// The summary carries the share that the 65% baseline is compared with.
		expect(record && summarizeRun(record)).toContain("70%");
	});

	test("a refused read alone still opens the counters", async () => {
		const h = session();
		await h.start();
		h.controller.noteBlockedRead();
		expect((await h.controller.finish("no-changes"))?.reads).toEqual({ director: 0, directorChars: 0, duplicateChars: 0, blocked: 1 });
	});

	test("a heavy run starts one handoff checkpoint; small and in-flight contexts start none and only an applied commit is recorded", async () => {
		const at = Date.parse("2026-11-20T10:00:00.000Z");
		const plan: RunPlan = { lanes: [{ name: "probe", kind: "code", role: "implementer" }], workers: { implementer: 1 }, submittedAt: "2026-11-20T09:00:00.000Z" };
		const startAuto = async (h: FakeSession): Promise<void> => {
			const started = await h.controller.startWithPlan(h.ctx, ask("probe"), plan, configHash(h.config));
			if (!started.ok) throw new Error(started.reason);
		};
		// Below 70% of the window nothing is asked of the host.
		const small = session({ usage: usage(279_999, 69), now: () => at });
		const smallCalls: CompactOptions[] = [];
		small.ctx.compact = options => {
			smallCalls.push(checkpointOptions(options));
			return Promise.resolve();
		};
		await startAuto(small);
		expect(small.controller.startCheckpoint()).toBe(false);
		expect(smallCalls).toEqual([]);
		await small.controller.finish("no-changes");
		// Without a known window there is no share to measure, so no mid-run compaction either.
		const blind = session({ usage: usage(900_000, 0, 0), now: () => at });
		const blindCalls: CompactOptions[] = [];
		blind.ctx.compact = options => {
			blindCalls.push(checkpointOptions(options));
			return Promise.resolve();
		};
		await startAuto(blind);
		expect(blind.controller.startCheckpoint()).toBe(false);
		expect(blindCalls).toEqual([]);
		await blind.controller.finish("no-changes");

		const heavy = usage(286_512, 71);
		const h = session({ usage: heavy, now: () => at });
		const calls: CompactOptions[] = [];
		const pending: Array<PromiseWithResolvers<void>> = [];
		h.ctx.compact = options => {
			calls.push(checkpointOptions(options));
			const wait = Promise.withResolvers<void>();
			pending.push(wait);
			return wait.promise;
		};
		await startAuto(h);
		expect(h.controller.autoRun()).toBe(true);
		expect(h.controller.startCheckpoint()).toBe(true);
		// The same run inside the host's summary never asks twice.
		expect(h.controller.startCheckpoint()).toBe(false);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ mode: "handoff" });
		expect(calls[0]?.internalGuidance).toContain("Storm 장부");
		expect(calls[0]?.internalGuidance).toContain("probe");
		expect(calls[0]?.signal).toBeDefined();
		// Not awaited: startCheckpoint returned while the host summary is still pending.
		heavy.tokens = 30_000;
		heavy.percent = 7;
		calls[0]?.onComplete?.({} as never);
		pending[0]?.resolve();
		await until(() => h.controller.active()?.checkpoints?.length === 1);
		expect(h.controller.active()?.checkpoints).toEqual([{ at: new Date(at).toISOString(), before: 286_512, after: 30_000 }]);
		// The record and the summary carry the applied compaction only.
		const record = await h.controller.finish("no-changes");
		expect(record?.checkpoints).toHaveLength(1);
		expect(record && summarizeRun(record)).toContain("실행 중 압축 1회");
	});

	test("a rejected or no-op host compaction leaves no mark and holds the retry off for the min gap", async () => {
		let now = T0;
		const plan: RunPlan = { lanes: [{ name: "probe", kind: "code", role: "implementer" }], workers: { implementer: 1 }, submittedAt: "2026-11-20T09:00:00.000Z" };
		const h = session({ usage: usage(290_000, 72), now: () => now });
		const calls: Array<{ options: CompactOptions; wait: PromiseWithResolvers<void> }> = [];
		h.ctx.compact = options => {
			const wait = Promise.withResolvers<void>();
			calls.push({ options: checkpointOptions(options), wait });
			return wait.promise;
		};
		const started = await h.controller.startWithPlan(h.ctx, ask("probe"), plan, configHash(h.config));
		if (!started.ok) throw new Error(started.reason);
		expect(h.controller.startCheckpoint()).toBe(true);
		// The host refuses: nothing is counted, and the same instant may not ask again.
		calls[0]?.wait.reject(new Error("Compaction already in progress"));
		await until(() => calls.length === 1 && !h.controller.active()?.checkpoints);
		expect(h.controller.startCheckpoint()).toBe(false);
		expect(h.controller.active()?.checkpoints).toBeUndefined();
		now += 10 * 60_000;
		expect(h.controller.startCheckpoint()).toBe(true);
		// A host that resolves without a commit reports a no-op: still not a checkpoint, and still held off.
		calls[1]?.wait.resolve();
		await until(() => calls.length === 2 && !h.controller.active()?.checkpoints);
		expect(h.controller.active()?.checkpoints).toBeUndefined();
		expect(h.controller.startCheckpoint()).toBe(false);
		now += 10 * 60_000;
		expect(h.controller.startCheckpoint()).toBe(true);
		calls[2]?.options.onComplete?.({} as never);
		calls[2]?.wait.resolve();
		await until(() => h.controller.active()?.checkpoints?.length === 1);
		expect(h.controller.active()?.checkpoints).toHaveLength(1);
		await h.controller.finish("no-changes");
	});

	test("a stop cancels the run's checkpoint; its late commit never marks the next run", async () => {
		const at = T0;
		const plan: RunPlan = { lanes: [{ name: "probe", kind: "code", role: "implementer" }], workers: { implementer: 1 }, submittedAt: "2026-11-20T09:00:00.000Z" };
		const h = session({ usage: usage(300_000, 75), now: () => at });
		const calls: Array<{ options: CompactOptions; wait: PromiseWithResolvers<void> }> = [];
		h.ctx.compact = options => {
			const wait = Promise.withResolvers<void>();
			calls.push({ options: checkpointOptions(options), wait });
			return wait.promise;
		};
		const first = await h.controller.startWithPlan(h.ctx, ask("probe"), plan, configHash(h.config));
		if (!first.ok) throw new Error(first.reason);
		expect(h.controller.startCheckpoint()).toBe(true);
		await h.controller.finish("shutdown");
		// A switch/stop aborts the host summary without interrupting any turn.
		expect(calls[0]?.options.signal?.aborted).toBe(true);

		// A fresh run owns a fresh checkpoint; the old commit resolving after it must not add a mark there.
		const second = await h.controller.startWithPlan(h.ctx, ask("second"), plan, configHash(h.config));
		if (!second.ok) throw new Error(second.reason);
		calls[0]?.options.onComplete?.({} as never);
		calls[0]?.wait.resolve();
		const tick = Promise.withResolvers<void>();
		setImmediate(tick.resolve);
		await tick.promise;
		expect(h.controller.active()?.checkpoints).toBeUndefined();
		// The old abort is not a host rejection either: the new run may checkpoint immediately.
		expect(h.controller.startCheckpoint()).toBe(true);
		expect(calls).toHaveLength(2);
		calls[1]?.options.onComplete?.({} as never);
		calls[1]?.wait.resolve();
		await until(() => h.controller.active()?.checkpoints?.length === 1);
		expect(h.controller.active()?.checkpoints).toHaveLength(1);
		await h.controller.finish("no-changes");
	});

	test("the sync-wait checkpoint only starts for an automatic run", async () => {
		const h = session();
		await h.start();
		expect(h.controller.autoRun()).toBe(false);
		expect(h.controller.startAutoCheckpoint()).toBe(false);
		await h.controller.finish("no-changes");
	});
});

describe("run summary", () => {
	const base = runRecord({ costUsd: 2, spawns: [spawn] });
	const numbers = (line: string | undefined): number[] => line?.match(/\d+/g)?.map(Number) ?? [];

	test("counts subagents, the reused ones and the follow-ups delivered to them", () => {
		const lines = summarizeRun({ ...base, agents: [agent({ followUps: 3 }), agent({ id: "Review", followUps: 1 }), agent({ id: "Scout" })] }).split("\n");
		// Run, spawns, subagents, reviews: the subagent line is the third.
		expect(lines).toHaveLength(4);
		expect(numbers(lines[2])).toEqual([3, 2, 4]);
	});

	test("blocked spawns are tallied by code, not quoted", () => {
		const blocked = (code: SpawnBlockCode): SpawnRecord => ({ ...spawn, outcome: "blocked", code, reason: "SECRET SENTENCE" });
		const text = summarizeRun({ ...base, spawns: [spawn, blocked("no-plan"), blocked("no-plan"), blocked("role-cap")] });
		expect(text).not.toContain("SECRET SENTENCE");
		// 1 routed, 3 blocked; then 2 of one code and 1 of another.
		expect(numbers(text.split("\n")[1])).toEqual([1, 3, 2, 1]);
	});

	test("a routed spawn is told as an answer given, and what ran is stated only where a child's own request was read", () => {
		const unread = summarizeRun({ ...base, spawns: [spawn] }).split("\n")[1] ?? "";
		expect(unread).toContain("승인 모델로 배정");
		expect(unread).not.toContain("시도별 실행 모델 관측");
		const read = summarizeRun({
			...base,
			spawns: [spawn, { ...spawn, spawnKey: "B", ran: { model: "a/i", verdict: "verified" } }, { ...spawn, spawnKey: "C", ran: { model: "x/y", verdict: "mismatch" } }],
		}).split("\n")[1] ?? "";
		expect(read).toContain("시도별 실행 모델 관측 1, 승인 밖 1(멈춤)");
	});

	test("a run that replaced idle workers shows the count at the end of the subagent line", () => {
		const withAgents = { ...base, agents: [agent()] };
		expect(summarizeRun(withAgents)).not.toContain("교체");
		expect(summarizeRun({ ...withAgents, replacements: 0 })).toBe(summarizeRun(withAgents));
		expect(summarizeRun({ ...withAgents, replacements: 2 }).split("\n")[2]).toContain("교체 2회");
	});

	test("stays within five lines when every line is present; the director line carries its numbers", () => {
		const run: RunRecord = {
			...base,
			mainCostUsd: 1,
			blockedEdits: 1,
			blockedFollowUps: 2,
			maxMainContext: 180_000,
			checkpoints: [{ at: "t", before: 1 }],
			reads: { director: 4, directorChars: 8_000, duplicateChars: 2_000, blocked: 3 },
			budget: { perRunUsd: 5, onExceed: "block-spawns" },
			cleanup: { agents: 2, files: 6, bytes: 2048, stormFiles: 1 },
			plan: {
				lanes: [
					{ name: "a", kind: "code", role: "implementer" },
					{ name: "b", kind: "code", role: "implementer" },
					{ name: "c", kind: "review", role: "reviewer" },
				],
				workers: { implementer: 2, reviewer: 1 },
				submittedAt: "2026-11-20T09:00:00.000Z",
			},
			spawns: [spawn, { ...spawn, outcome: "blocked", code: "parallelism", reason: "x" }],
			agents: [
				agent({ review: { reviews: 3, passed: 1, failed: 2, findings: [1, 0, 0, 0] } }),
				agent({ id: "Rev2", review: { reviews: 1, passed: 1, failed: 0, findings: [0, 0, 0, 2] } }),
			],
		};
		const lines = summarizeRun(run).split("\n");
		expect(lines).toHaveLength(5);
		expect(lines.every(l => l.startsWith("- "))).toBe(true);
		expect(lines[0]).toContain("run-1");
		expect(lines[0]).toContain("$2.00");
		expect(lines[0]).toContain("$5.00");
		// Lanes per role: 3 in all, 2 and 1.
		expect(numbers(lines[0]?.slice(lines[0].lastIndexOf("3")))).toEqual([3, 2, 1]);
		const director = lines[2] ?? "";
		for (const part of ["$1.00", "50%", "25%", "180.0k"]) expect(director).toContain(part);
		// A run without spawns has no review line.
		expect(summarizeRun({ ...run, spawns: [] }).split("\n")).toHaveLength(4);
	});

	test("a record written by 0.9 (call-counted reads, keyword contract) still summarizes", () => {
		const old = { ...base, contract: "workflowz", approvalId: "ap-1", reads: { director: 9, duplicate: 3, blocked: 2 } } as unknown as RunRecord;
		const lines = summarizeRun(old).split("\n");
		expect(lines.length).toBeLessThanOrEqual(5);
		expect(lines.join("\n")).not.toContain("NaN");
	});

	test("turns and the end reason are on the first line; a 0.10 record's reason shows as written", () => {
		const first = (run: RunRecord) => summarizeRun(run).split("\n")[0] ?? "";
		expect(first({ ...base, turns: 7 })).toContain("7");
		expect(first({ ...base, turns: 8 })).toBe(first({ ...base, turns: 7 }).replace("7", "8"));
		// Records of 0.10 may carry a mode and reasons this version no longer has: it renders and shows the raw reason.
		const old = { ...base, status: "stopped", mode: "goal", turns: 7, endReason: "goal-complete", goal: { objective: "t" } } as unknown as RunRecord;
		const lines = summarizeRun(old).split("\n");
		expect(lines.length).toBeLessThanOrEqual(5);
		expect(first(old)).toContain("goal-complete");
		expect(first(old)).toContain("7");
	});

	test("a record with the round bound shows the finished turns over it", () => {
		const first = (run: RunRecord) => summarizeRun(run).split("\n")[0] ?? "";
		expect(first({ ...base, turns: 2, maxRounds: 4 })).toContain("2/4");
		expect(first({ ...base, turns: 2 })).not.toContain("2/4");
	});
});

describe("run plan", () => {
	const plan = { lanes: [{ name: "a", kind: "code" as const, role: "implementer" }], workers: { implementer: 1 }, submittedAt: "2026-11-20T09:00:00.000Z" };

	test("a run records the work model and fixes its starting baseline", async () => {
		const h = session();
		const runId = await h.start();
		expect((await readRun(h.sessionDir, runId))?.workModel).toBe(2);
		await h.controller.finish("shutdown");
	});

	test("setPlan fixes each newly declared path before it returns, through the exec port", async () => {
		const calls: string[][] = [];
		const deferred = Promise.withResolvers<void>();
		let gate: Promise<void> | undefined;
		const h = session({
			tree: () => treeAt(),
			exec: async (_command: string, args: string[]) => {
				calls.push(args);
				if (gate !== undefined && args.includes("ls-files") && args.includes("notes/out.md")) await gate;
				const tags = args.includes("ls-files") && args.includes("-t") ? "H notes/out.md\0" : "";
				return { stdout: tags, stderr: "", code: 0 };
			},
		});
		await h.start();
		calls.length = 0;
		const plan: RunPlan = {
			lanes: [{ name: "write", kind: "code", role: "implementer", results: [{ id: "note", kind: "change", criterion: "writes the note", path: "notes/out.md" }] }],
			workers: { implementer: 1 },
			submittedAt: "2026-11-20T09:00:00.000Z",
		};
		gate = deferred.promise;
		let resolved = false;
		const applying = h.controller.setPlan(h.ctx, plan).then(result => {
			resolved = true;
			return result;
		});
		await until(() => calls.some(args => args.includes("ls-files") && args.includes("notes/out.md")));
		expect(resolved).toBe(false);
		deferred.resolve();
		expect(await applying).toEqual({ ok: true });
		// The clean standard file was read under `diff --quiet <base>` before its declared path was frozen.
		expect(calls.some(args => args.includes("diff") && args.includes("--quiet") && args.includes("notes/out.md"))).toBe(true);
		await h.controller.finish("shutdown");
	});

	test("a plan whose baseline capture fails is still applied, leaving the failure for later admissions", async () => {
		const h = session();
		await h.start();
		const files = Array.from({ length: 33 }, (_, index) => `wide-${index}.txt`);
		const wide: RunPlan = {
			lanes: [{ name: "wide", kind: "code", role: "implementer", files, results: [{ id: "wide-change", kind: "change", criterion: "changes every file" }] }],
			workers: { implementer: 1 },
			submittedAt: "2026-11-20T09:00:00.000Z",
		};
		expect(await h.controller.setPlan(h.ctx, wide)).toEqual({ ok: true });
		expect(h.controller.active()?.plan).toEqual(wide);
		await h.controller.finish("shutdown");
	});

	test("setPlan needs an active run; the plan reaches the ledger, the live record and the final record", async () => {
		const h = session();
		expect(await h.controller.setPlan(h.ctx, plan)).toMatchObject({ ok: false });
		const runId = await h.start();
		expect(activeLedgerRun(h.sessionDir)?.plan).toBeUndefined();
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		expect(activeLedgerRun(h.sessionDir)?.plan).toEqual(plan);
		expect(h.controller.active()?.plan).toEqual(plan);
		noteRunSpawn(runId, spawn);
		expect(runSpawns(runId)).toEqual([spawn]);
		const record = await h.controller.finish("no-changes");
		expect(record).toMatchObject({ plan });
		expect(activeLedgerRun(h.sessionDir)).toBeUndefined();
	});

	test("a replan that changes a lane's identity is refused before the plan in force changes", async () => {
		const h = session();
		await h.start();
		const first: RunPlan = {
			lanes: [{ name: "api", kind: "code", role: "implementer", files: ["api.ts"], goal: "Build the API" }],
			workers: { implementer: 1 },
			submittedAt: "2026-11-20T09:00:00.000Z",
		};
		expect(await h.controller.setPlan(h.ctx, first)).toEqual({ ok: true });
		const drift: RunPlan = { ...first, lanes: [{ ...first.lanes[0]!, goal: "Build the web view" }] };
		const refused = await h.controller.setPlan(h.ctx, drift);
		expect(refused.ok).toBe(false);
		expect(refused.ok ? "" : refused.reason).toContain("api");
		expect(activeLedgerRun(h.sessionDir)?.plan).toEqual(first);
		expect(h.controller.active()?.plan).toEqual(first);
		// A status update is not identity: the same lane keeps its evidence and may update progress.
		const progress: RunPlan = { ...first, lanes: [{ ...first.lanes[0]!, progress: "half done" }] };
		expect(await h.controller.setPlan(h.ctx, progress)).toEqual({ ok: true });
		expect(activeLedgerRun(h.sessionDir)?.plan).toEqual(progress);
		expect(await h.controller.finish("no-changes")).toMatchObject({ plan: progress });
	});
});

describe("closeout brief", () => {
	const tui = (h: FakeSession): ExtensionContext => ({ ...h.ctx, mode: "tui" }) as ExtensionContext;

	test("the record snapshots its own target and team facts at finish", async () => {
		const h = session({ config: { ...SESSION_TEAM, requiredChecks: [{ name: "unit", argv: ["true"] }] } });
		const runId = await h.start();
		await h.controller.finish("no-changes", h.ctx);
		const stored = await readRun(h.sessionDir, runId);
		expect(stored?.closeoutFacts).toEqual({ target: path.basename(h.repo.root), pendingLanes: [], requiredChecks: ["unit"] });
		expect(stored?.closeoutFacts?.target).not.toContain("/");
	});

	test("finishing writes no transcript record and leaves no numbered choice, and the settled brief is per session", async () => {
		const h = session({ artifactsDir: root, sessionId: "session-closeout", agents: [writer()] });
		const runId = await h.start();
		expect(await h.controller.finish("interrupted", tui(h))).toMatchObject({ status: "stopped", endReason: "interrupted" });
		// The card and its numbers are gone: the record is the last word, and the status line reads the projection.
		expect(h.summaries()).toBe(0);
		expect(h.ui.records).toEqual([]);
		expect(takeCloseoutChoice(tui(h), "1")).toBeUndefined();
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "stopped", endReason: "interrupted" });
		expect(h.controller.settledBrief(h.sessionId)).toBeDefined();
		expect(h.controller.settledBrief("session-other")).toBeUndefined();
		h.controller.clearSettled(h.sessionId);
		expect(h.controller.settledBrief(h.sessionId)).toBeUndefined();
	});

	test("a round-limit end owes one closing facts turn after the lease is released, and a new run drops it", async () => {
		const h = session({ agents: [writer()] });
		const runId = await h.start({ task: "t", rounds: 1 });
		await h.turn();
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "stopped", endReason: "round-limit" });
		// The run and its lease are gone before the block goes; the timer belongs to the controller, not the run.
		expect(h.leases.held).toHaveLength(0);
		expect(factsOf(h)).toEqual([]);
		expect(h.timers.pending()).toBe(1);
		h.timers.fire();
		await until(() => factsOf(h).length === 1);
		expect(factsOf(h)[0]).toContain('mode="closeout"');
		expect(factsOf(h)[0]).toContain("The run is closed.");
		// Sent once: a later turn is not told again.
		h.timers.fire();
		expect(factsOf(h)).toHaveLength(1);

		// A fresh run starts before the timer fires: the closed run's facts are discarded with it.
		const second = session({ agents: [writer()] });
		await second.start({ task: "t", rounds: 1 });
		await second.turn();
		expect(second.timers.pending()).toBe(1);
		await second.start({ task: "next" });
		second.timers.fire();
		expect(factsOf(second)).toEqual([]);
		await second.controller.finish("interrupted");
	});

	test("a user's turn before the closing timer carries the block once and then drops it", async () => {
		const h = session({ agents: [writer()] });
		await h.start({ task: "t", rounds: 1 });
		await h.turn();
		expect(factsOf(h)).toEqual([]);
		expect(h.timers.pending()).toBe(1);
		// The user speaks first: the timer is dropped, the request carries the block, and the turn's end spends it.
		h.controller.onAgentStart();
		expect(h.timers.pending()).toBe(0);
		const closing = h.controller.factsForDirector();
		expect(closing).toContain('mode="closeout"');
		await h.controller.onAgentEnd({}, h.ctx);
		expect(h.controller.factsForDirector()).toBeUndefined();
		h.timers.fire();
		expect(factsOf(h)).toEqual([]);
	});

	test("a quiet automatic end leaves no settled brief", async () => {
		const agents: AgentEntry[] = [];
		const quiet = session({ agents });
		const quietPlan = planFor([{ name: "probe", kind: "code", role: "implementer" }], { implementer: 1 });
		expect((await quiet.controller.startWithPlan(quiet.ctx, ask("probe"), quietPlan)).ok).toBe(true);
		completeLane(quiet, quietPlan, agents);
		await quiet.controller.onAgentEnd({}, quiet.ctx);
		expect(quiet.summaries()).toBe(0);
		expect(quiet.controller.settledBrief(quiet.sessionId)).toBeUndefined();
	});
});

describe("declared results", () => {
	const REPORT = "report.json";
	const REPORT_TEXT = '{\n  "total": 42,\n  "source": "user owns this file"\n}\n';

	test("T01a: an existing user file and a no-op worker leave the named change unmet, not a quiet close", async () => {
		await writeFile(path.join(root, REPORT), REPORT_TEXT);
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const plan = planFor(
			[
				{
					name: "report",
					kind: "code",
					role: "implementer",
					files: [REPORT],
					goal: "Create or update report.json",
					results: [{ id: "report-change", kind: "change", criterion: "the worker changed report.json", path: REPORT, contains: '"total": 42' }],
				},
			],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "report");
		expect(await h.controller.prepareAttempt({ runId, lane: "report", spawnKey, parentId: "main", dispatch: "d1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await h.controller.settleAttempt({
			runId,
			lane: "report",
			spawnKey,
			parentId: "main",
			dispatch: "d1",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `task:call-1:${spawnKey}` }),
			citations: [],
		});

		const live = h.controller.active();
		const row = live?.results?.find(item => item.id === "report-change");
		expect(row).toMatchObject({ state: "unmet", lane: "report", attemptId: `task:call-1:${spawnKey}` });
		expect(row?.reason).toBeTruthy();
		expect(await Bun.file(path.join(root, REPORT)).text()).toBe(REPORT_TEXT);

		// The settled result is progress and buys round 2; the quiet round then waits for the user.
		await h.turn();
		expect(h.controller.directing()).toBe(true);
		h.timers.fire();
		await until(() => h.sent.length === 2);
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		const run = h.controller.active();
		expect(run).toMatchObject({ status: "running", waiting: { cause: "stalled" } });
		expect(run?.results?.find(item => item.id === "report-change")).toMatchObject({ state: "unmet", attemptId: `task:call-1:${spawnKey}` });
		expect(await Bun.file(path.join(root, REPORT)).text()).toBe(REPORT_TEXT);
		await h.controller.finish("interrupted");
	});

	test("T01b: a witnessed answer completes a read-only run on its native attempt without a code review", async () => {
		await writeFile(path.join(root, REPORT), REPORT_TEXT);
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const plan = planFor(
			[
				{
					name: "read-report",
					kind: "explore",
					role: "explorer",
					goal: "Answer report.json's total",
					results: [{ id: "report-answer", kind: "answer", criterion: "states the total and cites report.json", path: REPORT, contains: '"total": 42' }],
				},
			],
			{ explorer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "read-report");
		expect(await h.controller.prepareAttempt({ runId, lane: "read-report", spawnKey, parentId: "main", dispatch: "d2", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await h.controller.settleAttempt({
			runId,
			lane: "read-report",
			spawnKey,
			parentId: "main",
			dispatch: "d2",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:job-1:${spawnKey}` }),
			// The typed `"total": 42` statement restated for its key; extra words would leave the answer reviewable.
			reportText: "The total is 42 (report.json:2).",
			citations: [{ path: REPORT, line: 2 }],
		});
		await h.turn();

		const run = await readRun(h.sessionDir, runId);
		expect(run).toMatchObject({ status: "done", endReason: "verified" });
		expect(run?.results?.find(item => item.id === "report-answer")).toMatchObject({ state: "accepted", lane: "read-report", attemptId: `job:job-1:${spawnKey}` });
		expect(run?.agents?.some(item => item.role === "reviewer")).not.toBe(true);
	});

	test("a declared lane is done by its rows, not its spawn history, once every row is reviewable", async () => {
		const h = session({ agents: [] });
		const runId = await h.start();
		const target = "director-edited.txt";
		const plan = planFor(
			[
				{
					name: "write",
					kind: "code",
					role: "implementer",
					files: [target],
					results: [{ id: "written", kind: "change", criterion: "the file holds the new bytes", path: target }],
				},
			],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const settled = async () => (await h.controller.laneReadiness(plan, new Set(["write"]))).get("write")?.settled;
		expect(await settled()).toBe(false);
		// No worker is admitted for this lane: the row becomes reviewable from observed bytes alone, as a director edit does.
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey: "storm-implementer", parentId: "main", dispatch: "d1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "edited\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey: "storm-implementer",
			parentId: "main",
			dispatch: "d1",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey: "storm-implementer", attemptId: "task:d1:storm-implementer" }),
			citations: [],
		});
		expect(h.controller.active()?.results?.find(item => item.id === "written")).toMatchObject({ state: "reviewable" });
		expect(await settled()).toBe(true);
	});

	test("an approved reviewer verdict alone completes a resultless review lane", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		await h.start();
		const plan = planFor([{ name: "ReviewGuide", kind: "review", role: "reviewer", goal: "review the change" }], { reviewer: 1 });
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const settled = async () => (await h.controller.laneReadiness(plan, new Set(["ReviewGuide"]))).get("ReviewGuide")?.settled;
		expect(await settled()).toBe(false);
		// The reviewer ran as an Activity without the lane's name; its verdict is still this lane's review.
		agents.push(verdict(T0 + 1, true, F0));
		expect(await settled()).toBe(true);
	});

	test("a reviewer verdict does not complete a resultless legacy lane, which still waits for a lane settlement", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		await h.start();
		const plan = planFor([{ name: "probe", kind: "code", role: "implementer", goal: "legacy work" }], { implementer: 1 });
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const settled = async () => (await h.controller.laneReadiness(plan, new Set(["probe"]))).get("probe")?.settled;
		expect(await settled()).toBe(false);
		agents.push(verdict(T0 + 1, true, F0));
		expect(await settled()).toBe(false);
		completeLane(h, plan, agents);
		expect(await settled()).toBe(true);
	});

	test("a job lane with a reviewer role is not completed by a reviewer verdict alone", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		// A job lane is authority from its run definition, so it is bound as-is rather than through the plan tool's schema.
		const plan: RunPlan = {
			lanes: [{ name: "audit-job", kind: "review", role: "reviewer", job: "audit" }],
			workers: { reviewer: 1 },
			submittedAt: "2026-11-20T09:00:00.000Z",
		};
		const started = await h.controller.startWithPlan(h.ctx, ask("audit"), plan);
		if (!started.ok) throw new Error(started.reason);
		expect((await h.controller.laneReadiness(plan, new Set(["audit-job"]))).get("audit-job")?.settled).toBe(false);
		agents.push(verdict(T0 + 1, true, F0));
		expect((await h.controller.laneReadiness(plan, new Set(["audit-job"]))).get("audit-job")?.settled).toBe(false);
		await h.controller.finish("no-changes");
	});

	test("a review-only audit plan is not closed as no-changes before its reviewer has judged", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const plan = planFor([{ name: "ReviewGuide", kind: "review", role: "reviewer", goal: "audit the unchanged tree" }], { reviewer: 1 });
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		await h.turn();
		expect(h.controller.directing()).toBe(true);
		expect(h.sent).toHaveLength(1);
		// A plan-only turn waits for the user; the reviewer has not judged yet.
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.controller.active()).toMatchObject({ status: "running", waiting: { cause: "stalled" } });

		agents.push(verdict(T0 + 1, true, F0));
		await h.turn();
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "ended", endReason: "no-changes" });
	});

	test("a structured config refusal marks the pending result blocked with its own unblock text", async () => {
		const h = session({ agents: [] });
		const runId = await h.start({ task: "t", rounds: 1 });
		const plan = planFor(
			[
				{
					name: "report",
					kind: "code",
					role: "implementer",
					files: [REPORT],
					results: [{ id: "report-change", kind: "change", criterion: "report.json changed", path: REPORT }],
				},
			],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		noteRunSpawn(runId, {
			...spawn,
			agent: "storm-implementer",
			spawnKey: "report",
			outcome: "blocked",
			code: "no-config",
			reason: "팀 설정이 없습니다. /storm 으로 팀을 설정하세요.",
		});
		const final = await h.controller.finish("no-progress");
		expect(final?.results?.find(item => item.id === "report-change")).toMatchObject({
			state: "pending",
			remedy: "blocked",
			unblock: "팀 설정이 없습니다. /storm 으로 팀을 설정하세요.",
		});
	});

	test("a same-role sibling or a capacity refusal never guesses a blocked result", async () => {
		const h = session({ agents: [] });
		const runId = await h.start({ task: "t", rounds: 1 });
		const plan = planFor(
			[
				{ name: "one", kind: "code", role: "implementer", files: ["one.txt"], results: [{ id: "r1", kind: "change", criterion: "one", path: "one.txt" }] },
				{ name: "two", kind: "code", role: "implementer", files: ["two.txt"], results: [{ id: "r2", kind: "change", criterion: "two", path: "two.txt" }] },
			],
			{ implementer: 2 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		// The host key is not a lane name and two lanes share the role: the refusal cannot be attributed safely.
		noteRunSpawn(runId, {
			...spawn,
			agent: "storm-implementer",
			spawnKey: "generated-lane",
			outcome: "blocked",
			code: "no-config",
			reason: "팀 설정이 없습니다. /storm 으로 팀을 설정하세요.",
		});
		const final = await h.controller.finish("no-progress");
		expect(final?.results?.every(row => row.remedy !== "blocked")).toBe(true);
	});

	test("a wrong-role spawn keyed like a lane does not block the planned role's result", async () => {
		const h = session({ agents: [] });
		const runId = await h.start({ task: "t", rounds: 1 });
		const plan = planFor(
			[
				{
					name: "report",
					kind: "code",
					role: "implementer",
					files: [REPORT],
					results: [{ id: "report-change", kind: "change", criterion: "report.json changed", path: REPORT }],
				},
			],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		// The host key collides with the lane name, but another role owns this refused spawn: its reason cannot
		// explain why the planned implementer requirement is open.
		noteRunSpawn(runId, {
			...spawn,
			agent: "storm-quick",
			role: "quick",
			spawnKey: "report",
			outcome: "blocked",
			code: "no-config",
			reason: "팀 설정이 없습니다. /storm 으로 팀을 설정하세요.",
		});
		const final = await h.controller.finish("no-progress");
		expect(final?.results?.find(item => item.id === "report-change")?.remedy).not.toBe("blocked");
	});

	test("a sole same-role spawn with a host key outside the lane name still attributes its refusal", async () => {
		const h = session({ agents: [] });
		const runId = await h.start({ task: "t", rounds: 1 });
		const plan = planFor(
			[
				{
					name: "report",
					kind: "code",
					role: "implementer",
					files: [REPORT],
					results: [{ id: "report-change", kind: "change", criterion: "report.json changed", path: REPORT }],
				},
			],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		// One lane of this role exists, so the unkeyed refusal is attributable to its pending requirement.
		noteRunSpawn(runId, {
			...spawn,
			agent: "storm-implementer",
			spawnKey: "generated-lane",
			outcome: "blocked",
			code: "no-config",
			reason: "팀 설정이 없습니다. /storm 으로 팀을 설정하세요.",
		});
		const final = await h.controller.finish("no-progress");
		expect(final?.results?.find(item => item.id === "report-change")).toMatchObject({
			state: "pending",
			remedy: "blocked",
			unblock: "팀 설정이 없습니다. /storm 으로 팀을 설정하세요.",
		});
	});

	test("a capacity refusal is not a config blocker and a later admitted spawn clears the earlier one", async () => {
		const h = session({ agents: [] });
		const runId = await h.start({ task: "t", rounds: 1 });
		const plan = planFor(
			[
				{
					name: "report",
					kind: "code",
					role: "implementer",
					files: [REPORT],
					results: [{ id: "report-change", kind: "change", criterion: "report.json changed", path: REPORT }],
				},
			],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		noteRunSpawn(runId, {
			...spawn,
			agent: "storm-implementer",
			spawnKey: "report",
			outcome: "blocked",
			code: "parallelism",
			reason: "동시 상한에 닿았습니다. 하나가 끝나기를 기다리세요.",
		});
		noteRunSpawn(runId, { ...spawn, agent: "storm-implementer", spawnKey: "report", outcome: "routed" });
		const final = await h.controller.finish("no-progress");
		expect(final?.results?.find(item => item.id === "report-change")?.remedy).toBeUndefined();
	});

	test("T06: a qualitative submission is reviewable, not verified, when no reviewer ran", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start({ task: "t", rounds: 1 });
		const target = "acceptance-qualitative.md";
		const plan = planFor(
			[
				{
					name: "submit",
					kind: "code",
					role: "implementer",
					files: [target],
					goal: "Submit prose for qualitative review",
					results: [{ id: "qualitative-submission", kind: "change", criterion: "the prose explains why no rewrite is needed" }],
				},
				{ name: "review", kind: "review", role: "reviewer", goal: "Independent verdict" },
			],
			{ implementer: 1, reviewer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "submit");
		const writer = agents.find(item => item.id === spawnKey);
		if (writer === undefined) throw new Error("the lane was not admitted");
		writer.changes = 1;
		writer.lastChangeAt = T0;
		expect(await h.controller.prepareAttempt({ runId, lane: "submit", spawnKey, parentId: "main", dispatch: "d3", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "nothing needs rewriting; the total 42 is already reported.\n");
		await h.controller.settleAttempt({
			runId,
			lane: "submit",
			spawnKey,
			parentId: "main",
			dispatch: "d3",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:job-3:${spawnKey}` }),
			citations: [],
		});
		await h.turn();

		const run = await readRun(h.sessionDir, runId);
		expect(run?.endReason).not.toBe("verified");
		expect(run).toMatchObject({ status: "stopped", endReason: "round-limit" });
		expect(run?.results?.find(item => item.id === "qualitative-submission")).toMatchObject({
			state: "reviewable",
			lane: "submit",
			attemptId: `job:job-3:${spawnKey}`,
		});
	});

	test("T06: an incorrect current-tree verdict leaves the requirement unmet", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents, tree: () => treeAt() });
		const runId = await h.start({ task: "t", rounds: 1 });
		const target = "acceptance-incorrect.txt";
		const plan = planFor(
			[
				{
					name: "write",
					kind: "code",
					role: "implementer",
					files: [target],
					goal: "Submit a change for review",
					results: [{ id: "incorrect-change", kind: "change", criterion: "ready for the reviewer's qualitative verdict" }],
				},
				{ name: "review", kind: "review", role: "reviewer", goal: "Independent verdict" },
			],
			{ implementer: 1, reviewer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		admit(h, plan, agents, "review");
		const writer = agents.find(item => item.id === spawnKey);
		if (writer === undefined) throw new Error("the lane was not admitted");
		writer.changes = 1;
		writer.lastChangeAt = T0;
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "d4", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "change\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "d4",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:job-4:${spawnKey}` }),
			citations: [],
		});
		agents.push(verdict(T0 + 2, false, F0));
		await h.turn();

		const run = await readRun(h.sessionDir, runId);
		expect(run?.endReason).not.toBe("verified");
		const row = run?.results?.find(item => item.id === "incorrect-change");
		expect(row).toMatchObject({ state: "unmet", lane: "write", origin: "review", attemptId: `job:job-4:${spawnKey}` });
		expect(row?.reason).toContain("incorrect");
	});

	test("T06: a current correct verdict accepts a reviewable requirement even when the run is not verified", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents, tree: () => treeAt() });
		const runId = await h.start({ task: "t", rounds: 1 });
		const target = "acceptance-accepted.txt";
		const plan = planFor(
			[
				{
					name: "write",
					kind: "code",
					role: "implementer",
					files: [target],
					goal: "Submit a qualitative change",
					results: [{ id: "accepted-change", kind: "change", criterion: "ready for the reviewer's qualitative verdict" }],
				},
				{ name: "review", kind: "review", role: "reviewer", goal: "Independent current-tree verdict" },
			],
			{ implementer: 1, reviewer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		admit(h, plan, agents, "review");
		const writer = agents.find(item => item.id === spawnKey);
		if (writer === undefined) throw new Error("the lane was not admitted");
		writer.changes = 1;
		writer.lastChangeAt = T0;
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "d5", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "change\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "d5",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:job-5:${spawnKey}` }),
			citations: [],
		});
		agents.push(verdict(T0 + 2, true, F0));
		await h.turn();

		const run = await readRun(h.sessionDir, runId);
		expect(run).toMatchObject({ status: "done", endReason: "verified" });
		expect(run?.results?.find(item => item.id === "accepted-change")).toMatchObject({
			state: "accepted",
			lane: "write",
			origin: "review",
			reviewTree: F0,
			attemptId: `job:job-5:${spawnKey}`,
		});
	});

	test("T06: a verdict for an older tree does not accept the current submission", async () => {
		const agents: AgentEntry[] = [];
		let tree = treeOf("c0", "f0");
		const h = session({ agents, tree: () => treeAt(tree) });
		const runId = await h.start({ task: "t", rounds: 1 });
		const target = "acceptance-stale.txt";
		const plan = planFor(
			[
				{
					name: "write",
					kind: "code",
					role: "implementer",
					files: [target],
					goal: "Submit a change for the current tree",
					results: [{ id: "stale-change", kind: "change", criterion: "reviewed on the current tree before acceptance" }],
				},
				{ name: "review", kind: "review", role: "reviewer", goal: "Review the latest tree" },
			],
			{ implementer: 1, reviewer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		admit(h, plan, agents, "review");
		const writer = agents.find(item => item.id === spawnKey);
		if (writer === undefined) throw new Error("the lane was not admitted");
		writer.changes = 1;
		writer.lastChangeAt = T0;
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "d6", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "change\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "d6",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:job-6:${spawnKey}` }),
			citations: [],
		});
		// The verdict certifies the tree the reviewer saw; a later write moves the tree Storm must judge.
		const oldTree = treeFingerprint(tree);
		agents.push(verdict(T0 + 2, true, oldTree));
		tree = treeOf("c1", "f0");
		await h.turn();

		const run = await readRun(h.sessionDir, runId);
		expect(run?.endReason).not.toBe("verified");
		const row = run?.results?.find(item => item.id === "stale-change");
		expect(row?.state).not.toBe("accepted");
		expect(row).toMatchObject({ lane: "write", attemptId: `job:job-6:${spawnKey}` });
	});

	test("a reviewable shared artifact is accepted by a current-tree verdict and reopens when that tree moves", async () => {
		const agents: AgentEntry[] = [];
		let tree = TREE0;
		const h = session({ agents, tree: () => treeAt(tree) });
		const runId = await h.start({ task: "t" });
		const target = "shared-artifact.txt";
		const plan = planFor(
			[
				{
					name: "build",
					kind: "code",
					role: "implementer",
					files: [target],
					goal: "Produce a shared artifact",
					results: [{ id: "shared-artifact", kind: "artifact", criterion: "the artifact is ready", path: target }],
				},
				{ name: "review", kind: "review", role: "reviewer", goal: "Independent verdict" },
				{
					name: "later",
					kind: "code",
					role: "implementer",
					files: ["later.txt"],
					results: [{ id: "later-change", kind: "change", criterion: "later work", path: "later.txt" }],
				},
			],
			{ implementer: 1, reviewer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "build");
		admit(h, plan, agents, "review");
		const writer = agents.find(item => item.id === spawnKey);
		if (writer === undefined) throw new Error("the lane was not admitted");
		writer.changes = 1;
		writer.lastChangeAt = T0;
		expect(await h.controller.prepareAttempt({ runId, lane: "build", spawnKey, parentId: "main", dispatch: "fa1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "artifact bytes\n");
		await h.controller.settleAttempt({
			runId,
			lane: "build",
			spawnKey,
			parentId: "main",
			dispatch: "fa1",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:fa1:${spawnKey}` }),
			citations: [],
		});
		// A shared artifact without `contains`/`check` is a submission, not an accepted result, and keeps the proof the
		// end-of-run byte recheck reads.
		const submitted = h.controller.active()?.results?.find(item => item.id === "shared-artifact");
		expect(submitted).toMatchObject({ state: "reviewable" });
		expect(submitted?.proof?.item).toMatchObject({ kind: "artifact", state: "reviewable" });

		agents.push(verdict(T0 + 2, true, F0));
		await h.turn();
		expect(h.controller.active()?.results?.find(item => item.id === "shared-artifact")).toMatchObject({
			state: "accepted",
			origin: "review",
			reviewTree: F0,
			attemptId: `job:fa1:${spawnKey}`,
		});

		// The tree the verdict was bound to moves: the accepted artifact reopens with the origin it was observed from.
		const accepted = h.controller.active()?.results?.find(item => item.id === "shared-artifact");
		if (accepted === undefined) throw new Error("the accepted row disappeared");
		accepted.observedAfter = { kind: "round-check" };
		tree = treeOf("a1", "f0");
		await h.turn();
		const demoted = h.controller.active()?.results?.find(item => item.id === "shared-artifact");
		expect(demoted).toMatchObject({ state: "reviewable", origin: "tree" });
		expect(demoted?.reviewTree).toBeUndefined();

		// A revert to the run baseline (the file did not exist there) cannot keep the submission when the run ends.
		await rm(path.join(root, target));
		await h.controller.finish("shutdown");
		const final = (await readRun(h.sessionDir, runId))?.results?.find(item => item.id === "shared-artifact");
		expect(final).toMatchObject({ state: "unmet" });
		expect(final?.reason).toContain("바뀐 내용이 없습니다");
	});

	test("a review-accepted shared change restores tree or attempt origin after the reviewed tree moves", async () => {
		const agents: AgentEntry[] = [];
		let tree = TREE0;
		const h = session({ agents, tree: () => treeAt(tree) });
		const runId = await h.start({ task: "t" });
		const plan = planFor(
			[
				{
					name: "write",
					kind: "code",
					role: "implementer",
					files: ["one.txt", "two.txt"],
					results: [
						{ id: "one-change", kind: "change", criterion: "one is ready", path: "one.txt" },
						{ id: "two-change", kind: "change", criterion: "two is ready", path: "two.txt" },
					],
				},
				{ name: "review", kind: "review", role: "reviewer", goal: "Independent verdict" },
				{
					name: "later",
					kind: "code",
					role: "implementer",
					files: ["later.txt"],
					results: [{ id: "later-change", kind: "change", criterion: "later work", path: "later.txt" }],
				},
			],
			{ implementer: 1, reviewer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		admit(h, plan, agents, "review");
		const writer = agents.find(item => item.id === spawnKey);
		if (writer === undefined) throw new Error("the lane was not admitted");
		writer.changes = 1;
		writer.lastChangeAt = T0;
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "fc1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, "one.txt"), "one\n");
		await writeFile(path.join(root, "two.txt"), "two\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "fc1",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:fc1:${spawnKey}` }),
			citations: [],
		});
		agents.push(verdict(T0 + 2, true, F0));
		await h.turn();
		const accepted = h.controller.active()?.results ?? [];
		expect(accepted.find(item => item.id === "one-change")).toMatchObject({ state: "accepted", origin: "review" });
		expect(accepted.find(item => item.id === "two-change")).toMatchObject({ state: "accepted", origin: "review" });

		// One row came from a director edit, the other has no observation source (a `v1` record): a moved tree restores
		// each to the origin it can honestly claim.
		const live = h.controller.active()?.results ?? [];
		const edited = live.find(item => item.id === "one-change");
		const legacy = live.find(item => item.id === "two-change");
		if (edited === undefined || legacy === undefined) throw new Error("the accepted rows disappeared");
		edited.observedAfter = { kind: "director-edit" };
		delete legacy.observedAfter;
		tree = treeOf("c1", "f0");
		await h.turn();
		const demoted = h.controller.active()?.results ?? [];
		expect(demoted.find(item => item.id === "one-change")).toMatchObject({ state: "reviewable", origin: "tree" });
		expect(demoted.find(item => item.id === "two-change")).toMatchObject({ state: "reviewable", origin: "attempt" });
	});

	test("a reviewable submission reverted to the run baseline is unmet when the run ends", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const target = "end-reviewable.txt";
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id: "end-reviewable", kind: "change", criterion: "the reviewer judges the bytes", path: target }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "er1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "submitted\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "er1",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:er1:${spawnKey}` }),
			citations: [],
		});
		expect(h.controller.active()?.results?.find(item => item.id === "end-reviewable")).toMatchObject({ state: "reviewable" });

		// The run started without this file, so removing it restores the baseline: nothing is submitted any more.
		await rm(path.join(root, target));
		await h.controller.finish("shutdown");
		const row = (await readRun(h.sessionDir, runId))?.results?.find(item => item.id === "end-reviewable");
		expect(row).toMatchObject({ state: "unmet", finalized: "revoked" });
		expect(row?.reason).toContain("바뀐 내용이 없습니다");
		expect(row?.proof).toBeUndefined();
	});

	test("a reviewable submission that still differs from the run baseline keeps its place when the run ends", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const target = "end-rewritten.txt";
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id: "end-rewritten", kind: "change", criterion: "the reviewer judges the bytes", path: target }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "ew1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "submitted\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "ew1",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:ew1:${spawnKey}` }),
			citations: [],
		});
		const before = h.controller.active()?.results?.find(item => item.id === "end-rewritten");
		expect(before).toMatchObject({ state: "reviewable" });
		const beforeVersion = before?.contentVersion;
		expect(beforeVersion).toBeDefined();

		// New bytes still different from the baseline are a fresh submission, not a missing one (C1).
		await writeFile(path.join(root, target), "rewritten after judgment\n");
		await h.controller.finish("shutdown");
		const row = (await readRun(h.sessionDir, runId))?.results?.find(item => item.id === "end-rewritten");
		expect(row).toMatchObject({ state: "reviewable" });
		expect(row?.contentVersion).toBeDefined();
		expect(row?.contentVersion).not.toBe(beforeVersion);
		expect(row?.proof?.item).toMatchObject({ state: "reviewable" });
		expect(row?.reviewTree).toBeUndefined();
	});

	test("an intact reviewable submission stays reviewable when the run ends", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const target = "end-intact.txt";
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id: "end-intact", kind: "change", criterion: "the reviewer judges the bytes", path: target }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "ei1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "submitted\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "ei1",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:ei1:${spawnKey}` }),
			citations: [],
		});
		await h.controller.finish("shutdown");
		const row = (await readRun(h.sessionDir, runId))?.results?.find(item => item.id === "end-intact");
		expect(row).toMatchObject({ state: "reviewable" });
		expect(row?.proof?.item).toMatchObject({ state: "reviewable" });
	});

	test("a replan cannot change or silently drop a required result", async () => {
		const h = session({ agents: [] });
		await h.start();
		// A lane that started without a contract may be repaired by adding one; the new id starts pending.
		const uncontracted = planFor([{ name: "report", kind: "code", role: "implementer", files: [REPORT] }], { implementer: 1 });
		expect(await h.controller.setPlan(h.ctx, uncontracted)).toEqual({ ok: true });
		expect(h.controller.active()?.results).toBeUndefined();
		const first = planFor(
			[{ name: "report", kind: "code", role: "implementer", files: [REPORT], results: [{ id: "report-change", kind: "change", criterion: "report.json changed", path: REPORT }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, first)).toEqual({ ok: true });
		expect(h.controller.active()?.results?.find(item => item.id === "report-change")).toMatchObject({ state: "pending", lane: "report" });

		const narrowed = planFor(
			[{ name: "report", kind: "code", role: "implementer", files: [REPORT], results: [{ id: "report-change", kind: "change", criterion: "a weaker statement", path: REPORT }] }],
			{ implementer: 1 },
		);
		const refused = await h.controller.setPlan(h.ctx, narrowed);
		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.reason).toContain("결과 id 'report-change'");
		expect(h.controller.active()?.results?.find(item => item.id === "report-change")).toMatchObject({ state: "pending", lane: "report" });

		const removed = planFor([{ name: "other-review", kind: "review", role: "reviewer", goal: "Review only" }], { reviewer: 1 });
		expect(await h.controller.setPlan(h.ctx, removed)).toEqual({ ok: true });
		const orphan = h.controller.active()?.results?.find(item => item.id === "report-change");
		expect(orphan).toMatchObject({ state: "pending" });
		expect(orphan?.lane).toBeUndefined();
		expect(orphan?.reason).toContain("계획에서 빠진");
	});

	test("a result's approved check runs after the attempt and can accept the requirement", async () => {
		const agents: AgentEntry[] = [];
		const config: StormConfig = { ...SESSION_TEAM, requiredChecks: [{ name: "unit-result", argv: ["/bin/sh", "-c", "true"] }] };
		const h = session({ agents, config, tree: () => treeAt() });
		const runId = await h.start();
		const target = "checked-result.txt";
		const plan = planFor(
			[
				{
					name: "write",
					kind: "code",
					role: "implementer",
					files: [target],
					results: [{ id: "checked-change", kind: "change", criterion: "the checked change is present", check: "unit-result" }],
				},
			],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		const writer = agents.find(item => item.id === spawnKey);
		if (writer === undefined) throw new Error("the lane was not admitted");
		writer.changes = 1;
		writer.lastChangeAt = T0;
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "d8", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "checked\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "d8",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:job-8:${spawnKey}` }),
			citations: [],
		});
		// No approved check report exists yet: the row waits instead of failing or claiming acceptance.
		expect(h.controller.active()?.results?.find(item => item.id === "checked-change")).toMatchObject({ state: "reviewable" });
		await h.turn();
		h.timers.fire();
		await until(() => h.controller.active()?.results?.find(item => item.id === "checked-change")?.state === "accepted");
		const row = h.controller.active()?.results?.find(item => item.id === "checked-change");
		expect(row).toMatchObject({ state: "accepted", lane: "write", attemptId: `job:job-8:${spawnKey}` });
	});

	test("a failed follow-up leaves the established row alone, and a discarded newer dispatch does not reopen it", async () => {
		const agents: AgentEntry[] = [];
		const config: StormConfig = { ...SESSION_TEAM, requiredChecks: [{ name: "unit-result", argv: ["/bin/sh", "-c", "true"] }] };
		const h = session({ agents, config, tree: () => treeAt() });
		const runId = await h.start();
		const target = "checked-result.txt";
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id: "checked-change", kind: "change", criterion: "the checked change is present", check: "unit-result" }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		const writer = agents.find(item => item.id === spawnKey);
		if (writer === undefined) throw new Error("the lane was not admitted");
		writer.changes = 1;
		writer.lastChangeAt = T0;
		const input = (dispatch: string, followUp: boolean, startedAt: number) => ({ runId, lane: "write", spawnKey, parentId: "main", dispatch, followUp, artifactMode: "shared" as const, startedAt });
		const settle = (dispatch: string, startedAt: number, attemptId: string, outcome: "success" | "failure") =>
			h.controller.settleAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch, startedAt, observedAt: startedAt + 1, report: report({ runId, spawnKey, attemptId, outcome, observedAt: startedAt + 1 }), citations: [] });
		const rowOf = () => h.controller.active()?.results?.find(item => item.id === "checked-change");
		// D1 succeeds but waits for the approved check; the follow-up D2 settles as a failure; D3's write fails.
		expect(await h.controller.prepareAttempt(input("g1", false, T0))).toEqual({ ok: true });
		await writeFile(path.join(root, target), "checked\n");
		await settle("g1", T0, `job:job-g1:${spawnKey}`, "success");
		expect(rowOf()).toMatchObject({ state: "reviewable" });
		// A failed follow-up is a dispatch fact, never a downgrade of the bytes D1 already submitted: only a tree
		// observation decides whether they still stand (5.2 rule 4, C1).
		expect(await h.controller.prepareAttempt(input("g2", true, T0 + 2))).toEqual({ ok: true });
		await settle("g2", T0 + 2, `job:job-g2:${spawnKey}`, "failure");
		expect(rowOf()).toMatchObject({ state: "reviewable", attemptId: `job:job-g1:${spawnKey}` });
		// Dropping D3 rolls the lane fence back to D2, and the established row is not reopened by it either.
		expect(await h.controller.prepareAttempt(input("g3", true, T0 + 4))).toEqual({ ok: true });
		await h.controller.discardAttempt({ runId, dispatch: "g3" });
		await h.turn();
		h.timers.fire();
		await h.turn();
		expect(rowOf()).toMatchObject({ state: "reviewable", attemptId: `job:job-g1:${spawnKey}` });
	});

	test("a multi-result attempt that establishes one result leaves an untouched pending sibling pending", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const plan = planFor(
			[{
				name: "write",
				kind: "code",
				role: "implementer",
				files: ["first.txt", "second.txt"],
				results: [
					{ id: "first-change", kind: "change", criterion: "the first file has OK", path: "first.txt", contains: "OK" },
					{ id: "second-change", kind: "change", criterion: "the second file has OK", path: "second.txt", contains: "OK" },
				],
			}],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "m1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		// The worker submits for one result and never touches the other result's file.
		await writeFile(path.join(root, "first.txt"), "OK\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "m1",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:m1:${spawnKey}` }),
			citations: [],
		});

		const rows = h.controller.active()?.results ?? [];
		expect(rows.find(row => row.id === "first-change")).toMatchObject({ state: "accepted", attemptId: `job:m1:${spawnKey}` });
		// The untouched sibling is not this attempt's miss: it keeps waiting for the submission it still needs.
		expect(rows.find(row => row.id === "second-change")).toMatchObject({ state: "pending" });
		expect(rows.find(row => row.id === "second-change")?.attemptId).toBeUndefined();
	});

	test("an undelivered hub turn that changed nothing closes its dispatch unsettled and keeps an accepted row", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const target = "kept.txt";
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id: "kept-change", kind: "change", criterion: "the kept content is GOOD", path: target, contains: "GOOD" }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "a1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "GOOD\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "a1",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:a1:${spawnKey}` }),
			citations: [],
		});
		expect(h.controller.active()?.results?.find(row => row.id === "kept-change")).toMatchObject({ state: "accepted", attemptId: `job:a1:${spawnKey}` });

		// A hub turn opens on the lane, changes nothing, and delivers nothing. The run ends with every row already
		// established: the dispatch closes as unsettled (the run closed it, not a delivery) and the rows keep their
		// verdict.
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "a2", followUp: true, artifactMode: "shared", startedAt: T0 + 2 })).toEqual({ ok: true });
		h.controller.noteAttemptTurnEnded({ runId, dispatch: "a2" });
		await h.controller.finish("shutdown");

		const record = await readRun(h.sessionDir, runId);
		const row = record?.results?.find(candidate => candidate.id === "kept-change");
		expect(row).toMatchObject({ state: "accepted", attemptId: `job:a1:${spawnKey}` });
		expect(row?.finalized).toBeUndefined();
		expect(row?.reason).toBeUndefined();
		expect(record?.dispatches?.find(entry => entry.dispatchId === "a2")).toMatchObject({ state: "unsettled" });
	});

	test("an undelivered hub turn that changed the files leaves established rows to the next tree observation", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const target = "kept-then-edited.txt";
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id: "kept-change", kind: "change", criterion: "the kept content is GOOD", path: target, contains: "GOOD" }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "b1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "GOOD\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "b1",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:b1:${spawnKey}` }),
			citations: [],
		});
		expect(h.controller.active()?.results?.find(row => row.id === "kept-change")).toMatchObject({ state: "accepted", attemptId: `job:b1:${spawnKey}` });

		// A published hub turn opens on the lane, rewrites the file, and delivers nothing. The accepted row keeps its
		// verdict: only the next tree observation judges those bytes (5.2 rule 4), not this host fact.
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "b2", followUp: true, artifactMode: "shared", startedAt: T0 + 2 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "EDITED\n");
		await h.controller.closeUndeliveredAttempt({ runId, dispatch: "b2" });
		const row = h.controller.active()?.results?.find(candidate => candidate.id === "kept-change");
		expect(row).toMatchObject({ state: "accepted", attemptId: `job:b1:${spawnKey}` });
		expect(h.controller.active()?.dispatches?.find(entry => entry.dispatchId === "b2")).toMatchObject({ state: "unsettled" });
	});

	test("a cancelled follow-up keeps a reviewable submission on its first attempt", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const target = "submitted.txt";
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id: "submitted", kind: "change", criterion: "the reviewer judges the submission", path: target }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "c1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "submitted\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "c1",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:c1:${spawnKey}` }),
			citations: [],
		});
		expect(h.controller.active()?.results?.find(row => row.id === "submitted")).toMatchObject({ state: "reviewable", attemptId: `job:c1:${spawnKey}` });

		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "c2", followUp: true, artifactMode: "shared", startedAt: T0 + 2 })).toEqual({ ok: true });
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "c2",
			startedAt: T0 + 2,
			observedAt: T0 + 3,
			report: report({ runId, spawnKey, attemptId: `job:c2:${spawnKey}`, outcome: "cancel" }),
			citations: [],
		});
		expect(h.controller.active()?.results?.find(row => row.id === "submitted")).toMatchObject({ state: "reviewable", attemptId: `job:c1:${spawnKey}` });
	});

	test("a resumed accepted shared change stays accepted after a tree observation with an unchanged file", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents, tree: () => treeAt() });
		const runId = await h.start({ task: "t" });
		const target = "resume-shared.txt";
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id: "resume-change", kind: "change", criterion: "the resumed content is GOOD", path: target, contains: "GOOD" }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "rs1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "GOOD\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "rs1",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:rs1:${spawnKey}` }),
			citations: [],
		});
		expect(h.controller.active()?.results?.find(row => row.id === "resume-change")).toMatchObject({ state: "accepted" });
		await h.controller.finish("interrupted");

		// The continuation's baseline is the resumed tree: the unchanged file is not a fresh "no change" judgment.
		const next = await h.start({ task: "continue", resumeOf: runId });
		expect(h.controller.active()?.results?.find(row => row.id === "resume-change")).toMatchObject({ state: "accepted", restoredFrom: runId });
		await h.controller.refreshDirectorTree(next);
		const resumed = h.controller.active()?.results?.find(row => row.id === "resume-change");
		expect(resumed).toMatchObject({ state: "accepted", restoredFrom: runId });
		expect(resumed?.reason).toBeUndefined();
		expect(resumed?.observedAfter?.kind).not.toBe("round-check");
		await h.controller.finish("shutdown");
	});

	test("a round message names a result first observed in the current tree outside any attempt", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		await h.start();
		const target = "out-of-attempt.txt";
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id: "tree-observed", kind: "change", criterion: "someone wrote the file", path: target }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		// The plan-only turn waits for the user.
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		// A worker's change is progress, so the next turn continues; the round's own look then observes the file
		// another writer left and names it in the message.
		agents.push(writer({ id: "Impl", lastChangeAt: T0 + 1 }));
		await h.turn();
		await writeFile(path.join(root, target), "changed outside an attempt\n");
		h.timers.fire();
		await until(() => h.sent.length >= 2);
		const round = h.sent[1] ?? "";
		expect(round).toContain("tree-observed");
		expect(round).toContain("changed in the current tree (observed outside any attempt");
		await h.controller.finish("interrupted");
	});

	test("a round message asks for the reviewer when a director edit leaves every declared result reviewable", async () => {
		const h = session();
		const runId = await h.start();
		const target = "directed-review.txt";
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id: "directed-change", kind: "change", criterion: "the director wrote the file", path: target }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		await writeFile(path.join(root, target), "written by the director\n");
		await h.controller.refreshDirectorTree(runId);
		expect(h.controller.active()?.results?.find(row => row.id === "directed-change")).toMatchObject({
			state: "reviewable",
			observedAfter: { kind: "director-edit" },
		});
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length >= 2);
		const round = h.sent[1] ?? "";
		expect(round).toContain("Every declared result is reviewable in the current tree");
		await h.controller.finish("interrupted");
	});

	test("the fence a dropped dispatch leaves is the newest attempt that is real: open, or settled in any outcome", () => {
		// D1 settled as a success (epoch 1), D2 settled as a failure (epoch 2), D3's write failed (epoch 3 dropped).
		expect(fenceAfterDiscard(2, [])).toBe(2);
		expect(fenceAfterDiscard(2, [1])).toBe(2);
		// An older open dispatch of the lane keeps its own epoch when no newer one settled.
		expect(fenceAfterDiscard(undefined, [1])).toBe(1);
		expect(fenceAfterDiscard(1, [2])).toBe(2);
		expect(fenceAfterDiscard(undefined, [])).toBe(0);
	});

	test("a new spawn replaces a live idle worker without refusing, once per result and with a dispatch record", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [REPORT], results: [{ id: "report-change", kind: "change", criterion: "the worker wrote report.json", path: REPORT, contains: '"total": 42' }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const first = admit(h, plan, agents, "write");
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey: first, parentId: "main", dispatch: "r1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		expect(h.controller.active()?.dispatches?.at(-1)).toMatchObject({ dispatchId: "r1", state: "running", agentId: first, lane: "write", targetResults: ["report-change"], role: "implementer" });

		// The first worker is still alive and idle. A fresh task naming the same result is a replacement, never a refusal.
		const second = "replacement-2";
		agents.push(agentEntry({ id: second, name: "storm-implementer", role: "implementer", state: "idle", requests: 1, lastActivityAt: T0 + 1 }));
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey: second, parentId: "main", dispatch: "r2", followUp: false, artifactMode: "shared", startedAt: T0 + 2 })).toEqual({ ok: true });
		expect(h.controller.active()?.dispatches?.at(-1)).toMatchObject({ dispatchId: "r2", state: "running", agentId: second, replacedAgentId: first, targetResults: ["report-change"] });
		expect(h.controller.active()?.replacements).toBe(1);
		expect(h.controller.takeNotices()).toContain(`결과 'report-change'에 기존 워커(agent://${first}) 대신 새 워커(agent://${second})를 배정했습니다. 이어 가는 보완은 write agent://<id>가 맥락과 비용을 아낍니다.`);

		// The result is told once; a later spawn still counts as a replacement but does not repeat the line.
		const third = "replacement-3";
		agents.push(agentEntry({ id: third, name: "storm-implementer", role: "implementer", state: "idle", requests: 1, lastActivityAt: T0 + 3 }));
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey: third, parentId: "main", dispatch: "r3", followUp: false, artifactMode: "shared", startedAt: T0 + 4 })).toEqual({ ok: true });
		expect(h.controller.active()?.replacements).toBe(2);
		expect(h.controller.active()?.dispatches?.at(-1)).toMatchObject({ replacedAgentId: second });
		expect(h.controller.takeNotices()).toBeUndefined();
	});

	test("a discarded dispatch marks its own record and leaves the earlier open attempt current", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [REPORT], results: [{ id: "report-change", kind: "change", criterion: "the worker wrote report.json", path: REPORT, contains: '"total": 42' }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const first = admit(h, plan, agents, "write");
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey: first, parentId: "main", dispatch: "d1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey: first, parentId: "main", dispatch: "d2", followUp: true, artifactMode: "shared", startedAt: T0 + 1 })).toEqual({ ok: true });
		await h.controller.discardAttempt({ runId, dispatch: "d2" });
		expect(h.controller.active()?.dispatches?.find(entry => entry.dispatchId === "d2")?.state).toBe("discarded");
		// d1 stays open and keeps the result epoch the dropped follow-up never ran.
		expect(h.controller.active()?.dispatches?.find(entry => entry.dispatchId === "d1")?.state).toBe("running");
	});

	test("a named target binds only its own result, not its siblings", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const plan = planFor(
			[
				{ name: "write", kind: "code", role: "implementer", files: [REPORT], results: [
					{ id: "report-one", kind: "change", criterion: "report.json holds 42", path: REPORT, contains: '"total": 42' },
					{ id: "report-two", kind: "change", criterion: "report.json holds 43", path: REPORT, contains: '"total": 43' },
				] },
				{ name: "audit", kind: "explore", role: "explorer", goal: "Read the result without writing" },
			],
			{ implementer: 1, explorer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const first = admit(h, plan, agents, "write");
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey: first, parentId: "main", dispatch: "one", followUp: false, artifactMode: "shared", startedAt: T0, targetResults: ["report-one"] })).toEqual({ ok: true });
		expect(h.controller.active()?.dispatches?.at(-1)).toMatchObject({ targetResults: ["report-one"] });
		// The sibling is not bound to this dispatch: naming it opens its own attempt record.
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey: first, parentId: "main", dispatch: "two", followUp: true, artifactMode: "shared", startedAt: T0 + 1, targetResults: ["report-two"] })).toEqual({ ok: true });
		expect(h.controller.active()?.dispatches?.at(-1)).toMatchObject({ dispatchId: "two", targetResults: ["report-two"], inheritedFrom: "one" });
	});

	test("a replan cannot rewrite an obligation under the same id; the refused plan leaves the old contract in force", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const first = planFor(
			[{ name: "report", kind: "code", role: "implementer", files: [REPORT], results: [{ id: "shared-id", kind: "change", criterion: "old obligation", path: REPORT, contains: "old content" }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, first)).toEqual({ ok: true });
		const spawnKey = admit(h, first, agents, "report");
		expect(await h.controller.prepareAttempt({ runId, lane: "report", spawnKey, parentId: "main", dispatch: "d9", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		const originalIdentity = h.controller.active()?.results?.find(item => item.id === "shared-id")?.identity;
		expect(originalIdentity).toBeTruthy();

		// The same id in a new lane may only carry the exact same contract; a changed criterion is refused before the
		// plan or the requirement ledger is touched.
		const second = planFor(
			[{ name: "rewritten", kind: "code", role: "implementer", files: ["other.json"], results: [{ id: "shared-id", kind: "change", criterion: "new obligation", path: "other.json" }] }],
			{ implementer: 1 },
		);
		const refused = await h.controller.setPlan(h.ctx, second);
		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.reason).toContain("shared-id");
		expect(h.controller.active()?.plan?.lanes.map(lane => lane.name)).toEqual(["report"]);
		expect(h.controller.active()?.results?.find(item => item.id === "shared-id")).toMatchObject({
			state: "pending",
			lane: "report",
			identity: originalIdentity,
		});

		// The pending attempt still belongs to that unchanged obligation, so its honest settlement is evaluated.
		await writeFile(path.join(root, REPORT), "old content\n");
		await h.controller.settleAttempt({
			runId,
			lane: "report",
			spawnKey,
			parentId: "main",
			dispatch: "d9",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:job-9:${spawnKey}` }),
			citations: [],
		});
		expect(h.controller.active()?.results?.find(item => item.id === "shared-id")).toMatchObject({
			state: "accepted",
			lane: "report",
			attemptId: `job:job-9:${spawnKey}`,
		});
	});

	test("a failed attempt is rejected before any file read, even when the required path exists", async () => {
		const h = session({ agents: [] });
		const runId = await h.start();
		const target = "failed-attempt.txt";
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id: "failed-change", kind: "change", criterion: "the file has the marker", path: target, contains: "MARKER" }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey: "SpawnF", parentId: "main", dispatch: "d10", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		// A directory at the required path: an evaluator read would say it cannot read a regular file. The host
		// settlement must win before that read and keep the attempt id.
		await mkdir(path.join(root, target));
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey: "SpawnF",
			parentId: "main",
			dispatch: "d10",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey: "SpawnF", attemptId: "job:job-f:SpawnF", outcome: "failure" }),
			citations: [],
		});
		const row = h.controller.active()?.results?.find(item => item.id === "failed-change");
		expect(row).toMatchObject({ state: "unmet", lane: "write", attemptId: "job:job-f:SpawnF" });
		expect(row?.reason).toContain("실패");
		expect(row?.reason).not.toContain("읽");
	});

	test("a cancelled attempt and an invalid structured result cannot accept a present answer", async () => {
		const h = session({ agents: [] });
		const runId = await h.start();
		const plan = planFor(
			[{ name: "read", kind: "explore", role: "explorer", results: [{ id: "answer", kind: "answer", criterion: "cite the source", path: REPORT, contains: '"total": 42' }] }],
			{ explorer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		await writeFile(path.join(root, REPORT), REPORT_TEXT);
		expect(await h.controller.prepareAttempt({ runId, lane: "read", spawnKey: "SpawnC", parentId: "main", dispatch: "d11", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await h.controller.settleAttempt({
			runId,
			lane: "read",
			spawnKey: "SpawnC",
			parentId: "main",
			dispatch: "d11",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey: "SpawnC", attemptId: "job:job-c:SpawnC", outcome: "cancel" }),
			reportText: "The total is 42 (report.json:2).",
			citations: [{ path: REPORT, line: 2 }],
		});
		const cancelled = h.controller.active()?.results?.find(item => item.id === "answer");
		expect(cancelled).toMatchObject({ state: "unmet", attemptId: "job:job-c:SpawnC" });
		expect(cancelled?.reason).toContain("취소");

		// The adapter maps an explicitly invalid structured output to outcome failure; the row stays unmet either way.
		expect(await h.controller.prepareAttempt({ runId, lane: "read", spawnKey: "SpawnC", parentId: "main", dispatch: "d12", followUp: true, artifactMode: "shared", startedAt: T0 + 2 })).toEqual({ ok: true });
		await h.controller.settleAttempt({
			runId,
			lane: "read",
			spawnKey: "SpawnC",
			parentId: "main",
			dispatch: "d12",
			startedAt: T0 + 2,
			observedAt: T0 + 3,
			report: report({ runId, spawnKey: "SpawnC", attemptId: "job:job-c2:SpawnC", outcome: "failure", schemaStatus: "invalid" }),
			reportText: "The total is 42 (report.json:2).",
			citations: [{ path: REPORT, line: 2 }],
		});
		const invalid = h.controller.active()?.results?.find(item => item.id === "answer");
		expect(invalid).toMatchObject({ state: "unmet", attemptId: "job:job-c2:SpawnC" });
		expect(invalid?.reason).toContain("구조화");
	});

	test("a failed follow-up keeps an earlier accepted answer: the failure stays a dispatch fact", async () => {
		const h = session({ agents: [] });
		const runId = await h.start();
		const plan = planFor(
			[{ name: "read", kind: "explore", role: "explorer", results: [{ id: "answer", kind: "answer", criterion: "cite the source", path: REPORT, contains: '"total": 42' }] }],
			{ explorer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		await writeFile(path.join(root, REPORT), REPORT_TEXT);
		expect(await h.controller.prepareAttempt({ runId, lane: "read", spawnKey: "SpawnA", parentId: "main", dispatch: "d13", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await h.controller.settleAttempt({
			runId,
			lane: "read",
			spawnKey: "SpawnA",
			parentId: "main",
			dispatch: "d13",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey: "SpawnA", attemptId: "job:job-a:SpawnA" }),
			reportText: "The total is 42 (report.json:2).",
			citations: [{ path: REPORT, line: 2 }],
		});
		expect(h.controller.active()?.results?.find(item => item.id === "answer")).toMatchObject({ state: "accepted" });

		expect(await h.controller.prepareAttempt({ runId, lane: "read", spawnKey: "SpawnA", parentId: "main", dispatch: "d14", followUp: true, artifactMode: "shared", startedAt: T0 + 2 })).toEqual({ ok: true });
		await h.controller.settleAttempt({
			runId,
			lane: "read",
			spawnKey: "SpawnA",
			parentId: "main",
			dispatch: "d14",
			startedAt: T0 + 2,
			observedAt: T0 + 3,
			report: report({ runId, spawnKey: "SpawnA", attemptId: "job:job-a2:SpawnA", outcome: "failure" }),
			reportText: "The total is 42 (report.json:2).",
			citations: [{ path: REPORT, line: 2 }],
		});
		// C3: a new attempt that fails binds no new submission, so the accepted answer and its content version stand;
		// the failure is recorded on the dispatch, never as a reopening of bytes this attempt did not judge.
		const row = h.controller.active()?.results?.find(item => item.id === "answer");
		expect(row).toMatchObject({ state: "accepted", attemptId: "job:job-a:SpawnA" });
		expect(row?.reason).toBeUndefined();
	});

	test("a close that never saw the terminal settlement closes the attempt itself and no late delivery resurrects it", async () => {
		const h = session({ agents: [] });
		const runId = await h.start();
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [REPORT], results: [{ id: "report-change", kind: "change", criterion: "report.json changed", path: REPORT, contains: '"total": 42' }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey: "SpawnP", parentId: "main", dispatch: "d15", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		// The terminal async delivery is still in flight when the user ends the run.
		const final = await h.controller.finish("interrupted");
		expect(final).toMatchObject({ status: "stopped", endReason: "interrupted" });
		const record = await readRun(h.sessionDir, runId);
		const row = record?.results?.find(item => item.id === "report-change");
		expect(row).toMatchObject({ state: "unmet", finalized: "unsettled" });
		expect(row?.reason).toContain("확정되기 전에");
		expect(row?.attemptId).toBeUndefined();
		// The run closed this dispatch itself: nothing will ever settle it.
		expect(record?.dispatches?.find(entry => entry.dispatchId === "d15")).toMatchObject({ state: "unsettled" });

		// A late settlement after the record is written changes nothing: the requirement is not resurrected.
		const late = await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey: "SpawnP",
			parentId: "main",
			dispatch: "d15",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey: "SpawnP", attemptId: "job:job-p:SpawnP" }),
			citations: [],
		});
		expect(late).toBeUndefined();
		expect((await readRun(h.sessionDir, runId))?.results?.find(item => item.id === "report-change")).toMatchObject({ state: "unmet" });
	});

	test("a failed attempt's bytes are judged by the next tree observation and a current review accepts them", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents, tree: () => treeAt() });
		const runId = await h.start({ task: "t" });
		const target = "failed-review.txt";
		const plan = planFor(
			[
				{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id: "failed-change", kind: "change", criterion: "ready for review" }] },
				{ name: "review", kind: "review", role: "reviewer", goal: "Independent verdict" },
			],
			{ implementer: 1, reviewer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		const reviewerKey = admit(h, plan, agents, "review");
		const writer = agents.find(item => item.id === spawnKey);
		if (writer === undefined) throw new Error("the lane was not admitted");
		writer.changes = 1;
		writer.lastChangeAt = T0;
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "d16", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "present but not witnessed\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "d16",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:job-16:${spawnKey}`, outcome: "failure" }),
			citations: [],
		});
		expect(h.controller.active()?.results?.find(item => item.id === "failed-change")).toMatchObject({ state: "unmet" });

		// The turn's write orders are over; the bytes the failed attempt left are judged as the current tree (5.2 rule 5).
		h.controller.runLanes()?.releaseAgent(spawnKey);
		h.controller.runLanes()?.releaseAgent(reviewerKey);
		await h.controller.refreshDirectorTree(runId);
		expect(h.controller.active()?.results?.find(item => item.id === "failed-change")).toMatchObject({
			state: "reviewable",
			origin: "tree",
			attemptId: `tree:${runId}`,
			observedAfter: { kind: "director-edit" },
		});

		agents.push(verdict(T0 + 2, true, F0));
		await h.turn();
		// The current-tree review accepts the submission and the run closes verified.
		const row = (await readRun(h.sessionDir, runId))?.results?.find(item => item.id === "failed-change");
		expect(row).toMatchObject({ state: "accepted", origin: "review" });
		expect((await readRun(h.sessionDir, runId))?.endReason).toBe("verified");
	});

	test("a tree observation keeps an exhausted retry's remedy and route on unchanged failing bytes", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const target = "retry-bytes.txt";
		const plan = planFor(
			[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id: "retry-change", kind: "change", criterion: "the retried content is GOOD", path: target, contains: "GOOD" }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const spawnKey = admit(h, plan, agents, "write");
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "rt1", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		await writeFile(path.join(root, target), "BAD\n");
		await h.controller.settleAttempt({
			runId,
			lane: "write",
			spawnKey,
			parentId: "main",
			dispatch: "rt1",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({ runId, spawnKey, attemptId: `job:rt1:${spawnKey}`, outcome: "failure", retry: { attempt: 1 } }),
			citations: [],
		});
		const failed = h.controller.active()?.results?.find(row => row.id === "retry-change");
		expect(failed).toMatchObject({ state: "unmet", remedy: "retry" });
		const route = failed?.retryRoute;
		expect(route).toBeTruthy();
		h.controller.runLanes()?.releaseAgent(spawnKey);
		await h.controller.refreshDirectorTree(runId);
		const observed = h.controller.active()?.results?.find(row => row.id === "retry-change");
		expect(observed).toMatchObject({ state: "unmet", remedy: "retry", retryRoute: route });
		expect(observed?.reason).toContain("요구 문자열");
		// The same bytes and the same reason are not rewritten on every round.
		await h.controller.refreshDirectorTree(runId);
		expect(h.controller.active()?.results?.find(row => row.id === "retry-change")).toMatchObject({ remedy: "retry", retryRoute: route });
	});

	test("a missing host report keeps the requirement unmet without inventing an attempt id", async () => {
		const h = session({ agents: [] });
		const runId = await h.start();
		const plan = planFor(
			[{ name: "report", kind: "code", role: "implementer", files: [REPORT], results: [{ id: "report-change", kind: "change", criterion: "report.json changed", path: REPORT }] }],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		expect(await h.controller.prepareAttempt({ runId, lane: "report", spawnKey: "Spawn0", parentId: "main", dispatch: "d7", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		const missing = report({ runId, spawnKey: "Spawn0", attemptId: "task:call-1:Spawn0" });
		delete missing.attemptId;
		missing.capture = "missing";
		missing.captureError = "native-result-missing";
		await h.controller.settleAttempt({
			runId,
			lane: "report",
			spawnKey: "Spawn0",
			parentId: "main",
			dispatch: "d7",
			startedAt: T0,
			observedAt: T0 + 1,
			report: missing,
			citations: [],
		});
		const row = h.controller.active()?.results?.find(item => item.id === "report-change");
		expect(row).toMatchObject({ state: "unmet" });
		expect(row?.attemptId).toBeUndefined();
		expect(row?.reason).toContain("native-result-missing");
	});

	test("an isolated artifact prerequisite is usable only while its verified retained source exists", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const patchPath = path.join(os.tmpdir(), `storm-retained-${Date.now()}.patch`);
		const patch = [
			"diff --git a/experiment.txt b/experiment.txt",
			"new file mode 100644",
			"--- /dev/null",
			"+++ b/experiment.txt",
			"@@ -0,0 +1 @@",
			"+experiment change",
			"",
		].join("\n");
		await writeFile(patchPath, patch);
		const plan = planFor(
			[{
				name: "experiment",
				kind: "run",
				role: "implementer",
				files: ["experiment.txt"],
				isolationReason: "result stays outside the parent",
				results: [{ id: "experiment-patch", kind: "artifact", criterion: "the patch carries experiment change", path: "experiment.txt", contains: "experiment change" }],
			}],
			{ implementer: 1 },
		);
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const lanes = h.controller.runLanes();
		if (lanes === undefined) throw new Error("the run has no lane matcher");
		const bound = lanes.assign({ name: "experiment", agent: "storm-implementer" }, plan, h.config, { host: { enabled: true, apply: false } });
		if (!bound.ok) throw new Error(bound.reason);
		const spawnKey = (bound.input as Record<string, unknown>).name;
		if (typeof spawnKey !== "string") throw new Error("the lane binding has no task name");
		lanes.admit({ spawnKey, agent: "storm-implementer", outcome: "routed" });
		agents.push(agentEntry({ id: spawnKey, name: "storm-implementer", role: "implementer", state: "idle", requests: 1, lastActivityAt: T0 + 1 }));
		expect(await h.controller.prepareAttempt({ runId, lane: "experiment", spawnKey, parentId: "main", dispatch: "artifact", followUp: false, artifactMode: "isolated", startedAt: T0 })).toEqual({ ok: true });
		await h.controller.settleAttempt({
			runId,
			lane: "experiment",
			spawnKey,
			parentId: "main",
			dispatch: "artifact",
			startedAt: T0,
			observedAt: T0 + 1,
			report: report({
				runId,
				spawnKey,
				attemptId: `job:job-artifact:${spawnKey}`,
				artifacts: [{ kind: "patch", path: patchPath, bytes: Buffer.byteLength(patch), capturedAt: T0 + 1, source: "task-result" }],
			}),
			citations: [],
		});
		const accepted = await h.controller.laneReadiness(plan, new Set(["experiment"]));
		const first = accepted.get("experiment")?.results[0];
		expect(first).toMatchObject({ id: "experiment-patch", state: "accepted" });
		expect(first?.retained?.path).toBe(await realpath(patchPath));
		expect(first?.retained?.ref).toContain("experiment-patch@");
		// Acceptance alone is not enough: the verified source must still exist at admission time.
		await rm(patchPath, { force: true });
		const missing = await h.controller.laneReadiness(plan, new Set(["experiment"]));
		const second = missing.get("experiment")?.results[0];
		expect(second).toMatchObject({ state: "unmet" });
		expect(second?.reason).toContain("보존");
	});
});
describe("the director's path edit and the run", () => {
	const editOf = (h: FakeSession, callId: string, paths: string[], over: Partial<Parameters<NonNullable<ReturnType<FakeSession["controller"]["runLanes"]>>["commitWriter"]>[0]> = {}) => {
		const lanes = h.controller.runLanes();
		if (lanes === undefined) throw new Error("the run has no lane matcher");
		return lanes.commitWriter({ kind: "director-path", callId, paths, live: h.controller.liveCheck(h.ctx), now: Date.now(), ...over });
	};
	const jobTeam = (ms: number): StormConfig => ({
		...SESSION_TEAM,
		jobs: [{ name: "experiment", argv: [process.execPath, "-e", `setTimeout(() => console.log("OK"), ${ms})`] }],
	});
	const jobPlan: RunPlan = {
		submittedAt: "2026-11-20T09:00:00.000Z",
		workers: {},
		lanes: [{ name: "experiment", kind: "run", role: "quick", job: "experiment", results: [{ id: "experiment-outcome", kind: "answer", criterion: "record observed outcome", contains: "OK" }] }],
	};

	test("a job fence holds the run in a wait, and the proven end re-judges the wait it held", async () => {
		const real = process.kill.bind(process);
		let stuck = true;
		const spy = spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
			if (stuck && pid < 0 && signal === 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
			return real(pid, signal as NodeJS.Signals | number);
		}) as typeof process.kill);
		const config: StormConfig = {
			...SESSION_TEAM,
			jobs: [{ name: "experiment", argv: ["/bin/sh", "-c", "sleep 30 >/dev/null 2>&1 & echo OK; exit 0"] }],
		};
		const h = session({ config, timings: { ...DEFAULT_TIMINGS, killGraceMs: 50, hardTeardownMs: 100, groupSettleMs: 10 } });
		try {
			await h.start();
			// A job lane with no declared result: the fence is the only reason the run cannot round.
			const plan: RunPlan = {
				submittedAt: "2026-11-20T09:00:00.000Z",
				workers: {},
				lanes: [{ name: "experiment", kind: "run", role: "quick", job: "experiment" }],
			};
			expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
			const lanes = h.controller.runLanes()!;
			h.controller.onAgentStart();
			expect(await h.controller.executeJobs(h.ctx, ["experiment"], () => true)).toMatchObject({ ok: true });
			expect(lanes.liveHolders(["fence"])).toBe(1);
			await h.controller.onAgentEnd({}, h.ctx);
			// The unproven end keeps the run waiting for the fence instead of sending a round or ending.
			await until(() => h.controller.waiting()?.cause === "job-fence");
			expect(h.sent).toHaveLength(1);
			expect(h.controller.ending()).toBe(false);
			// The OS proves the group empty: the fence lifts, the wait looks again, and the next round goes.
			stuck = false;
			// The OS proves the group empty before the look: the fence reservation is gone when the wait is judged again.
			await until(() => lanes.liveHolders(["fence", "job"]) === 0);
			await until(() => h.timers.pending() > 0);
			h.timers.fire();
			// The wait is judged again without the fence: the unfinished lane is what it now waits on.
			await until(() => h.controller.waiting()?.cause === "stalled");
			expect(h.sent).toHaveLength(1);
			expect(lanes.liveHolders(["fence", "job"])).toBe(0);
		} finally {
			spy.mockRestore();
			await h.controller.finish("interrupted");
		}
	}, 20_000);

	test("a job batch is refused while the director edits, in words that say so, and starts when the edit's turn is over", async () => {
		const h = session({ config: jobTeam(10) });
		await h.start({ task: "run the experiment" });
		expect(await h.controller.setPlan(h.ctx, jobPlan)).toEqual({ ok: true });
		const lanes = h.controller.runLanes()!;
		expect(editOf(h, "e1", ["src/a.ts"])).toEqual({ ok: true });
		const refused = await h.controller.executeJobs(h.ctx, ["experiment"], () => true);
		expect(refused.ok).toBe(false);
		if (refused.ok) throw new Error("the batch started");
		expect(refused.reason).toContain("[storm:job-wait]");
		expect(refused.reason).toContain(DIRECTOR_EDIT_ENDS);
		expect(lanes.liveHolders(["job", "fence"])).toBe(0);
		expect(lanes.releaseDirectorCalls(["e1"])).toBe(1);
		expect(await h.controller.executeJobs(h.ctx, ["experiment"], () => true)).toMatchObject({ ok: true });
		await h.controller.finish("no-changes");
	});

	test("the job's entry exists before the batch's first await: an edit committed while its approval is read is refused, and the batch holds on", async () => {
		let gate: Promise<void> = Promise.resolve();
		let release = (): void => undefined;
		let h: FakeSession;
		h = session({ config: jobTeam(10), loadState: async () => (await gate, h.state) });
		await h.start({ task: "run the experiment" });
		expect(await h.controller.setPlan(h.ctx, jobPlan)).toEqual({ ok: true });
		const lanes = h.controller.runLanes()!;
		gate = new Promise<void>(resolve => (release = resolve));
		const batch = h.controller.executeJobs(h.ctx, ["experiment"], () => true);
		// Nothing has yielded to the batch yet: the table already has its entry.
		expect(lanes.liveHolders(["job"])).toBe(1);
		expect(editOf(h, "e1", ["src/a.ts"])).toMatchObject({ ok: false, code: "lane-write", holder: { kind: "job" } });
		await Bun.sleep(20);
		expect(editOf(h, "e1", ["src/a.ts"])).toMatchObject({ ok: false, holder: { kind: "job" } });
		release();
		expect(await batch).toMatchObject({ ok: true });
		expect(lanes.liveHolders(["job", "fence"])).toBe(0);
		expect(editOf(h, "e1", ["src/a.ts"])).toEqual({ ok: true });
		lanes.releaseDirectorCalls(["e1"]);
		await h.controller.finish("no-changes");
	});

	/** A run whose gate wants required checks: the tree moved and a reviewer's verdict is in, so the next look runs the checks. */
	function dueChecks(over: Partial<SessionOptions> = {}) {
		const config: StormConfig = { ...SESSION_TEAM, requiredChecks: [{ name: "unit", argv: ["/bin/sh", "-c", "echo x >> check-count"] }] };
		const agents: AgentEntry[] = [writer()];
		let tree = treeOf("d0", "f0");
		const h = session({ config, agents, tree: () => treeAt(tree), ...over });
		const due = async (): Promise<string> => {
			const runId = await h.start();
			tree = treeOf("d1", "f0");
			await h.turn();
			agents.push(verdict(T0 + 1, true, treeFingerprint(tree)));
			return runId;
		};
		return { h, due, count: () => Bun.file(path.join(root, "check-count")).exists() };
	}

	test("a look that finds the director editing runs no check and records nothing; the check runs at a look after the edit's turn", async () => {
		const { h, due, count } = dueChecks();
		const runId = await due();
		expect(editOf(h, "e1", ["src/a.ts"])).toEqual({ ok: true });
		h.timers.fire();
		await Bun.sleep(300);
		expect(await count()).toBe(false);
		expect(h.controller.active()?.checks).toBeUndefined();
		expect(h.controller.runLanes()!.liveHolders(["check"])).toBe(0);
		// The turn that made the edit ended: the next look asks again, and nothing was remembered as already looked at.
		h.controller.runLanes()!.releaseDirectorCalls(["e1"]);
		await h.turn();
		h.timers.fire();
		await until(count);
		await until(async () => (await readRun(h.sessionDir, runId))?.endReason === "verified");
	}, 20_000);

	test("a required check holds its entry from the look that starts it, through the state it loads, and an edit then is refused", async () => {
		let hold: Promise<void> = Promise.resolve();
		let free = (): void => undefined;
		let h!: FakeSession;
		const rig = dueChecks({ loadState: async () => (await hold, h.state) });
		h = rig.h;
		const runId = await rig.due();
		const lanes = h.controller.runLanes()!;
		hold = new Promise<void>(resolve => (free = resolve));
		h.timers.fire();
		await until(() => lanes.liveHolders(["check"]) === 1);
		// The check has not run a command: it is still reading the approval, and the table already says it owns the tree.
		expect(await rig.count()).toBe(false);
		expect(editOf(h, "e1", ["src/a.ts"])).toMatchObject({ ok: false, code: "lane-write", holder: { kind: "check" } });
		free();
		await until(async () => (await readRun(h.sessionDir, runId))?.endReason === "verified");
		expect(lanes.liveHolders(["check", "fence"])).toBe(0);
	}, 20_000);

	test("a run that is told to finish while the director edits keeps its lease, record and table until that edit is released", async () => {
		const h = session();
		const runId = await h.start();
		const lanes = h.controller.runLanes()!;
		expect(editOf(h, "e1", ["src/a.ts"])).toEqual({ ok: true });
		expect(await h.controller.finish("no-changes")).toBeUndefined();
		expect(getLedgerRun(runId)?.closing).toBe(true);
		expect(h.controller.phase()).toBe("stopping");
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "running" });
		expect(h.leases.released).toEqual([]);
		// Nothing releases it but its turn's end: not the timer of the drain, however often it fires, and not the run ending.
		for (let i = 0; i < 5; i++) {
			h.timers.fire();
			await Bun.sleep(5);
		}
		expect(h.leases.released).toEqual([]);
		expect(lanes.liveHolders(["director-path"])).toBe(1);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "running" });
		// The table still orders every writer against it while the run drains.
		expect(lanes.commitDirectorExec({ callId: "c1", now: Date.now() })).toMatchObject({ ok: false, reason: expect.stringContaining(DIRECTOR_EDIT_ENDS) });
		// A new edit is not committed once the run is ending, though the older one is held.
		expect(editOf(h, "e2", ["src/b.ts"], { live: h.controller.liveCheck(h.ctx) })).toMatchObject({ ok: false, code: "run-ending" });
		lanes.releaseDirectorCalls(["e1"]);
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.status === "ended");
		await until(() => h.leases.released.length === 1);
		expect(h.leases.released).toEqual([runId]);
		expect(getLedgerRun(runId)).toBeUndefined();
	});

	test("a run that waits only for the director's own edit says so in its drain warning, once; any other wait keeps the generic sentence", async () => {
		const warned = (h: FakeSession) => h.notices.filter(notice => notice.level === "warning").map(notice => notice.text);
		// The director's edit is what holds the run: the warning names that call, and says what ends the wait.
		const held = session();
		await held.start();
		expect(editOf(held, "e1", ["src/a.ts"])).toEqual({ ok: true });
		await held.controller.finish("no-changes", held.ctx);
		// The wait is shorter than the limit the warning is about: nothing is said yet.
		for (let i = 0; i < 5; i++) held.timers.fire();
		expect(warned(held)).toEqual([]);
		for (let i = 0; i < 40; i++) held.timers.fire();
		expect(warned(held)).toEqual([DIRECTOR_DRAIN_WARNING]);
		for (let i = 0; i < 5; i++) held.timers.fire();
		expect(warned(held)).toEqual([DIRECTOR_DRAIN_WARNING]);
		held.controller.runLanes()!.releaseDirectorCalls(["e1"]);
		held.timers.fire();
		await until(() => held.leases.released.length === 1);
		// A worker that does not settle is the generic wait: its warning does not claim the director's call.
		const agents = [agentEntry({ id: "Impl", role: "implementer", state: "running" })];
		const busy = session({ agents });
		await busy.start();
		await busy.controller.finish("interrupted", busy.ctx);
		for (let i = 0; i < 45; i++) busy.timers.fire();
		const generic = warned(busy);
		expect(generic).toHaveLength(1);
		expect(generic[0]).not.toBe(DIRECTOR_DRAIN_WARNING);
		agents[0]!.state = "idle";
		busy.timers.fire();
		await until(() => busy.leases.released.length === 1);
	});

	test("the proof a caller captures says the run is live only while it is: this run, not ending, this session", async () => {
		const h = session();
		const before = h.controller.liveCheck(h.ctx);
		expect(before()).toMatchObject({ ok: false });
		const runId = await h.start();
		expect(before()).toMatchObject({ ok: false });
		const proof = h.controller.liveCheck(h.ctx);
		expect(proof()).toEqual({ ok: true });
		// Another session's handle is not the owner.
		const stranger = { ...h.ctx, sessionManager: { ...(h.ctx as unknown as { sessionManager: object }).sessionManager, getSessionId: () => "someone-else" } } as unknown as ExtensionContext;
		expect(h.controller.liveCheck(stranger)()).toMatchObject({ ok: false, reason: DIRECTOR_WRITE_ENDING });
		expect(h.controller.liveCheck()()).toEqual({ ok: true });
		await h.controller.finish("no-changes");
		await until(async () => (await readRun(h.sessionDir, runId))?.status === "ended");
		expect(proof()).toEqual({ ok: false, reason: DIRECTOR_WRITE_ENDING });
		// A later run in the same session is another run: a proof captured for the first never commits for the second.
		await h.start();
		expect(proof()).toMatchObject({ ok: false });
		expect(h.controller.liveCheck(h.ctx)()).toEqual({ ok: true });
		await h.controller.finish("no-changes");
	});

	test("a run that is ending commits no edit, and a stopping run's abort signal alone is enough to refuse one", async () => {
		const agents = [agentEntry({ id: "Impl", role: "implementer", state: "running" })];
		const h = session({ agents });
		await h.start();
		const proof = h.controller.liveCheck(h.ctx);
		expect(await h.controller.finish("interrupted")).toBeUndefined();
		expect(editOf(h, "e1", ["a.ts"], { live: proof })).toMatchObject({ ok: false, code: "run-ending" });
		expect(h.controller.runLanes()!.liveHolders(["director-path"])).toBe(0);
		agents[0]!.state = "idle";
		h.timers.fire();
		await until(() => h.leases.released.length === 1);
	});

	test("a director edit observed with no attempt becomes reviewable under the tree labels, and a live write order skips it", async () => {
		const h = session();
		const runId = await h.start({ task: "edit the guide" });
		const target = "guide.md";
		const plan: RunPlan = {
			submittedAt: new Date(T0).toISOString(),
			workers: { implementer: 1 },
			lanes: [{
				name: "write",
				kind: "code",
				role: "implementer",
				files: [target],
				results: [{ id: "guide-update", kind: "change", criterion: "the director wrote the guide", path: target }],
			}],
		};
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		await writeFile(path.join(root, target), "# guide\n");
		// A write order still names these paths: the tree is not quiet, so nothing is observed yet.
		expect(editOf(h, "e1", [target])).toEqual({ ok: true });
		await h.controller.refreshDirectorTree(runId);
		const skipped = h.controller.active()?.results?.find(item => item.id === "guide-update");
		expect(skipped).toMatchObject({ state: "pending" });
		expect(skipped?.attemptId).toBeUndefined();
		h.controller.runLanes()!.releaseDirectorCalls(["e1"]);
		await h.controller.refreshDirectorTree(runId);
		const row = h.controller.active()?.results?.find(item => item.id === "guide-update");
		expect(row).toMatchObject({ state: "reviewable", origin: "tree", attemptId: `tree:${runId}`, observedAfter: { kind: "director-edit" } });
		expect(row?.reason).toBeTruthy();
		expect(row?.proof?.item).toMatchObject({ state: "reviewable" });
	});

	test("a row that changes while the tree is read is not overwritten", async () => {
		const config: StormConfig = { ...SESSION_TEAM, requiredChecks: [{ name: "unit-race", argv: ["/bin/sh", "-c", "true"] }] };
		let raced = false;
		let h!: FakeSession;
		h = session({
			config,
			tree: () => {
				const row = h.controller.active()?.results?.find(item => item.id === "race-change");
				if (!raced && row !== undefined) {
					raced = true;
					row.attemptId = "job:concurrent";
					row.origin = "attempt";
				}
				return treeAt();
			},
		});
		const runId = await h.start();
		const target = "race.txt";
		const plan: RunPlan = {
			submittedAt: new Date(T0).toISOString(),
			workers: { implementer: 1 },
			lanes: [{
				name: "write",
				kind: "code",
				role: "implementer",
				files: [target],
				results: [{ id: "race-change", kind: "change", criterion: "the checked content is present", path: target, check: "unit-race" }],
			}],
		};
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		await writeFile(path.join(root, target), "raced\n");
		await h.controller.refreshDirectorTree(runId);
		// The row's witness moved during the read: the observation writes nothing at all.
		expect(h.controller.active()?.results?.find(item => item.id === "race-change")).toMatchObject({
			state: "pending",
			origin: "attempt",
			attemptId: "job:concurrent",
		});
		expect(h.controller.active()?.results?.find(item => item.id === "race-change")?.reason).toBeUndefined();
	});

	test("a tree-observed submission declared with a check waits for it and the round's own check accepts it", async () => {
		const config: StormConfig = { ...SESSION_TEAM, requiredChecks: [{ name: "unit-tree", argv: ["/bin/sh", "-c", "echo ran >> tree-check-count"] }] };
		const h = session({ config, tree: () => treeAt() });
		const runId = await h.start();
		const target = "tree-checked.txt";
		const plan: RunPlan = {
			submittedAt: new Date(T0).toISOString(),
			workers: { implementer: 1 },
			lanes: [{
				name: "write",
				kind: "code",
				role: "implementer",
				files: [target],
				results: [{ id: "tree-checked", kind: "change", criterion: "the checked content is present", path: target, check: "unit-tree" }],
			}],
		};
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		await writeFile(path.join(root, target), "checked by tree\n");
		await h.controller.refreshDirectorTree(runId);
		expect(h.controller.active()?.results?.find(item => item.id === "tree-checked")).toMatchObject({
			state: "reviewable",
			origin: "tree",
			reason: "승인된 필수 검사 근거를 기다립니다.",
		});
		await h.turn();
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.results?.find(item => item.id === "tree-checked")?.state === "accepted");
		expect((await readRun(h.sessionDir, runId))?.results?.find(item => item.id === "tree-checked")).toMatchObject({ state: "accepted", origin: "tree" });
		expect(await Bun.file(path.join(root, "tree-check-count")).text()).toContain("ran");
	});

	test("a tree observation leaves a consumer unmet while its declared input is missing, binds it when the input stands, and C4 reopens it", async () => {
		const h = session();
		const runId = await h.start();
		const base = "base.txt";
		const dep = "dep.txt";
		const plan: RunPlan = {
			submittedAt: new Date(T0).toISOString(),
			workers: { implementer: 2 },
			lanes: [
				{
					name: "producer",
					kind: "code",
					role: "implementer",
					files: [base],
					results: [{ id: "base-change", kind: "change", criterion: "the base content is present", path: base, contains: "BASE" }],
				},
				{
					name: "consumer",
					kind: "code",
					role: "implementer",
					files: [dep],
					dependsOn: [{ lane: "producer", need: "result" }],
					results: [{ id: "dep-change", kind: "change", criterion: "the dependent content is present", path: dep }],
				},
			],
		};
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		await writeFile(path.join(root, dep), "DEP\n");
		await h.controller.refreshDirectorTree(runId);
		const waiting = h.controller.active()?.results?.find(item => item.id === "dep-change");
		expect(waiting).toMatchObject({ state: "unmet" });
		expect(waiting?.reason).toContain("선행 결과");

		await writeFile(path.join(root, base), "BASE\n");
		await h.controller.refreshDirectorTree(runId);
		const producer = h.controller.active()?.results?.find(item => item.id === "base-change");
		const bound = h.controller.active()?.results?.find(item => item.id === "dep-change");
		const firstVersion = producer?.contentVersion;
		if (firstVersion === undefined) throw new Error("the producer has no content version");
		expect(producer).toMatchObject({ state: "accepted", origin: "tree" });
		expect(bound).toMatchObject({ state: "reviewable", origin: "tree" });
		expect(bound?.consumed).toEqual([{ id: "base-change", version: firstVersion }]);

		// The producer's bytes (and version) move while the consumer's do not: C4 reopens the consumer.
		await writeFile(path.join(root, base), "BASE2\n");
		await h.controller.refreshDirectorTree(runId);
		const moved = h.controller.active()?.results?.find(item => item.id === "base-change");
		const reopened = h.controller.active()?.results?.find(item => item.id === "dep-change");
		expect(moved).toMatchObject({ state: "accepted", origin: "tree" });
		expect(moved?.contentVersion).not.toBe(firstVersion);
		expect(reopened).toMatchObject({ state: "unmet" });
		expect(reopened?.reason).toContain("선행 결과가 바뀌어");
	});

	test("a C4-reopened consumer is re-observed only after its bytes change, then binds the current input", async () => {
		const h = session();
		const runId = await h.start();
		const base = "c4-base.txt";
		const dep = "c4-dep.txt";
		const plan: RunPlan = {
			submittedAt: new Date(T0).toISOString(),
			workers: { implementer: 2 },
			lanes: [
				{
					name: "producer",
					kind: "code",
					role: "implementer",
					files: [base],
					results: [{ id: "base-change", kind: "change", criterion: "the base content is present", path: base, contains: "BASE" }],
				},
				{
					name: "consumer",
					kind: "code",
					role: "implementer",
					files: [dep],
					dependsOn: [{ lane: "producer", need: "result" }],
					results: [{ id: "dep-change", kind: "change", criterion: "the dependent content is present", path: dep, contains: "DEP" }],
				},
			],
		};
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		const row = (id: string) => h.controller.active()?.results?.find(item => item.id === id);
		await writeFile(path.join(root, base), "BASE\n");
		await writeFile(path.join(root, dep), "DEP\n");
		await h.controller.refreshDirectorTree(runId);
		const firstVersion = row("base-change")?.contentVersion;
		if (firstVersion === undefined) throw new Error("the first producer has no content version");
		expect(row("base-change")).toMatchObject({ state: "accepted" });
		expect(row("dep-change")).toMatchObject({ state: "accepted" });
		expect(row("dep-change")?.consumed).toEqual([{ id: "base-change", version: firstVersion }]);

		// The producer moves: the accepted consumer reopens (C4) with its old evidence recorded in memory.
		await writeFile(path.join(root, base), "BASE2\n");
		await h.controller.refreshDirectorTree(runId);
		const secondVersion = row("base-change")?.contentVersion;
		if (secondVersion === undefined) throw new Error("the second producer has no content version");
		expect(secondVersion).not.toBe(firstVersion);
		expect(row("dep-change")).toMatchObject({ state: "unmet" });
		expect(row("dep-change")?.reason).toContain("선행 결과가 바뀌어");
		// The same bytes do not re-establish it: that would accept work made from the old producer version.
		await h.controller.refreshDirectorTree(runId);
		expect(row("dep-change")).toMatchObject({ state: "unmet" });
		expect(row("dep-change")?.consumed).toEqual([{ id: "base-change", version: firstVersion }]);

		// A director edit of the consumer's bytes is a new submission: judged in this tree and bound to the new input.
		await writeFile(path.join(root, dep), "DEP EDITED\n");
		await h.controller.refreshDirectorTree(runId);
		expect(row("dep-change")).toMatchObject({ state: "accepted", origin: "tree" });
		expect(row("dep-change")?.reason).toBeUndefined();
		expect(row("dep-change")?.consumed).toEqual([{ id: "base-change", version: secondVersion }]);
	});

	test("two tree observations never read the tree at the same time", async () => {
		const config: StormConfig = { ...SESSION_TEAM, requiredChecks: [{ name: "unit-serial", argv: ["/bin/sh", "-c", "true"] }] };
		let depth = 0;
		let highest = 0;
		const h = session({
			config,
			tree: async () => {
				depth += 1;
				highest = Math.max(highest, depth);
				// Yield one microtask: a second observation that is not serialized enters this read before it resolves.
				await Promise.resolve();
				depth -= 1;
				return treeAt();
			},
		});
		const runId = await h.start();
		const target = "serial.txt";
		const plan: RunPlan = {
			submittedAt: new Date(T0).toISOString(),
			workers: { implementer: 1 },
			lanes: [{
				name: "write",
				kind: "code",
				role: "implementer",
				files: [target],
				results: [{ id: "serial-change", kind: "change", criterion: "the checked content is present", path: target, check: "unit-serial" }],
			}],
		};
		expect(await h.controller.setPlan(h.ctx, plan)).toEqual({ ok: true });
		await writeFile(path.join(root, target), "serial\n");
		await Promise.all([h.controller.refreshDirectorTree(runId), h.controller.refreshDirectorTree(runId)]);
		expect(highest).toBe(1);
		expect(h.controller.active()?.results?.find(item => item.id === "serial-change")).toMatchObject({ state: "reviewable" });
	});
});

describe("review rounds and the user's most recent request", () => {
	test("only a review is left: Storm asks twice with its tree task attached once, then waits", async () => {
		const h = session({ agents: [writer()] });
		const runId = await h.start();
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);
		// The quiet round asks for a review; its message carries the tree review task Storm attaches to the call.
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 3);
		expect(h.sent[2]).toContain("[storm:review]");
		// The task rides on exactly one reviewer call, and a failed call returns it to the next one.
		expect(h.controller.takeReviewAttachment("rev-a")).toContain("[storm:review]");
		expect(h.controller.takeReviewAttachment("rev-b")).toBeUndefined();
		h.controller.reviewAttachmentFailed("rev-a");
		expect(h.controller.takeReviewAttachment("rev-b")).toContain("[storm:review]");
		// The second ask after the reviewer was never spawned reaches the cap: the run waits for the user, never ending itself.
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.controller.active()).toMatchObject({ status: "running", turns: 3, waiting: { cause: "stalled" } });
		await h.controller.finish("interrupted");
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "stopped", endReason: "interrupted" });
	});

	test("changes an interrupted turn made are absorbed by the user's next words", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		await h.start();
		h.controller.onAgentStart();
		// The worker changed files, then the user interrupted that turn (Esc): nothing Storm opened follows it.
		agents.push(writer());
		await h.controller.onAgentEnd({ messages: [{ role: "assistant", stopReason: "aborted" }] }, h.ctx);
		expect(h.controller.waiting()).toMatchObject({ cause: "interrupt" });
		await h.controller.onUserPrompt(h.ctx);
		// A tool-less turn after the user's message: the interrupted turn's change is the baseline, not progress.
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.sent).toHaveLength(1);
		expect(h.timers.pending()).toBe(0);
		await h.controller.finish("interrupted");
	});

	test("a director edit after a wait with no open rows continues the run", async () => {
		const h = session({ agents: [] });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, planFor([{ name: "probe", kind: "review", role: "reviewer", goal: "probe the tree" }], { reviewer: 1 }))).toEqual({ ok: true });
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		// Only a review is left and nothing was set aside (there are no open rows): the user's own edit is progress.
		expect(h.controller.active()?.setAside).toBeUndefined();
		h.controller.noteDirectorEdit(runId);
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]?.split("\n")[0]).toContain('round="2"');
		await h.controller.finish("interrupted");
	});

	test("rows set aside on the user's prompt stay out of rounds until one of them is touched", async () => {
		const agents: AgentEntry[] = [];
		const h = session({ agents });
		const runId = await h.start();
		const legacy: RunPlan = planFor(
			[{ name: "legacy", kind: "code", role: "implementer", files: ["legacy.txt"], results: [{ id: "legacy-row", kind: "change", criterion: "the legacy content is there", path: "legacy.txt", contains: "LEGACY" }] }],
			{ implementer: 2 },
		);
		expect(await h.controller.setPlan(h.ctx, legacy)).toEqual({ ok: true });
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.controller.active()).toMatchObject({ status: "running", waiting: { cause: "stalled" } });

		// The user returns with something else: the open legacy row is set aside until it is touched again.
		await h.controller.onUserPrompt(h.ctx);
		expect(h.controller.active()?.setAside).toBe(1);

		// The director works only the newly added lane; the next round names that row, never the set-aside one.
		const widened: RunPlan = planFor(
			[...legacy.lanes, { name: "fresh", kind: "code", role: "implementer", files: ["fresh.txt"], results: [{ id: "fresh-row", kind: "change", criterion: "the fresh content is there", path: "fresh.txt", contains: "FRESH" }] }],
			{ implementer: 2 },
		);
		expect(await h.controller.setPlan(h.ctx, widened)).toEqual({ ok: true });
		const freshKey = admit(h, widened, agents, "fresh");
		expect(await h.controller.prepareAttempt({ runId, lane: "fresh", spawnKey: freshKey, parentId: "main", dispatch: "f1", followUp: false, artifactMode: "shared", startedAt: T0 + 1 })).toEqual({ ok: true });
		await writeFile(path.join(root, "fresh.txt"), "WRONG\n");
		await h.controller.settleAttempt({
			runId,
			lane: "fresh",
			spawnKey: freshKey,
			parentId: "main",
			dispatch: "f1",
			startedAt: T0 + 1,
			observedAt: T0 + 2,
			report: report({ runId, spawnKey: freshKey, attemptId: `task:f1:${freshKey}` }),
			citations: [],
		});
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]).toContain("fresh-row");
		// The set-aside row is named only by the directive that keeps it aside, never as an open result to restart.
		expect(h.sent[1]).toContain("Set aside until the user asks: legacy-row.");
		expect(h.sent[1]).not.toContain("Open required result `legacy-row`");

		// The director goes back to the old lane: every set-aside row is released, and the next round names the old one.
		const legacyKey = admit(h, widened, agents, "legacy");
		expect(await h.controller.prepareAttempt({ runId, lane: "legacy", spawnKey: legacyKey, parentId: "main", dispatch: "o1", followUp: false, artifactMode: "shared", startedAt: T0 + 3 })).toEqual({ ok: true });
		expect(h.controller.active()?.setAside).toBeUndefined();
		await h.controller.settleAttempt({
			runId,
			lane: "legacy",
			spawnKey: legacyKey,
			parentId: "main",
			dispatch: "o1",
			startedAt: T0 + 3,
			observedAt: T0 + 4,
			report: report({ runId, spawnKey: legacyKey, attemptId: `task:o1:${legacyKey}` }),
			citations: [],
		});
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 3);
		expect(h.sent[2]).toContain("legacy-row");
		await h.controller.finish("interrupted");
	});
});

describe("config rebind", () => {
	const ownerId = "rebind-owner";
	const at = (config: StormConfig): ProjectState => approvedState(root, config, { sessionId: ownerId });
	const row = { id: "a", kind: "change" as const, criterion: "a.txt holds the edit", path: "a.txt" };
	const plan = (): RunPlan => planFor([{ name: "write", kind: "code", role: "implementer", files: ["a.txt"], results: [row] }], { implementer: 1 });
	const check = (script: string) => ({ name: "unit", argv: ["/bin/sh", "-c", script] });

	test("a team approved again rebinds the run: its check runs, its old pass is re-asked, and the end record names the new hash", async () => {
		const failing: StormConfig = { ...SESSION_TEAM, requiredChecks: [check("echo old >> check-log; exit 1")] };
		const passing: StormConfig = { ...SESSION_TEAM, requiredChecks: [check("echo new >> check-log; exit 0")] };
		let state = at(failing);
		const agents: AgentEntry[] = [];
		let tree = treeOf("d0", "f0");
		const h = session({ sessionId: ownerId, config: failing, agents, tree: () => treeAt(tree), loadState: async () => state });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, plan())).toEqual({ ok: true });
		await writeFile(path.join(root, "a.txt"), "A\n");
		tree = treeOf("d1", "f0");
		await h.controller.refreshDirectorTree(runId);
		const F1 = treeFingerprint(tree);
		agents.push(writer({ changes: 1, lastChangeAt: T0 + 1 }));
		agents.push(verdict(T0 + 2, true, F1));
		await h.turn();
		const handoff = h.sent.length;
		h.timers.fire();
		// The old team's failing check keeps the run open; the decision's own round goes before the next turn.
		await until(() => h.sent.length === handoff + 1);
		await h.turn();
		// The quiet repair round is what waits, with the row already accepted by the old team's reviewer.
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.controller.active()?.results?.find(item => item.id === "a")).toMatchObject({ state: "accepted", origin: "review" });
		expect(readFileSync(path.join(root, "check-log"), "utf8")).toContain("old");

		const oldHash = configHash(failing);
		state = at(passing);
		await h.controller.onUserPrompt(h.ctx);
		expect(h.controller.active()?.configHash).toBe(configHash(passing));
		expect(h.controller.active()?.configHistory).toEqual([{ hash: oldHash, until: expect.any(String) }]);
		expect(h.controller.active()?.setAside).toBeUndefined();
		expect(h.controller.takeNotices()).toContain("[storm] 팀 설정이 다시 승인되어");
		// The pass the old team's reviewer gave is not proof for the new binding: the submission is judged again.
		expect(h.controller.active()?.results?.find(item => item.id === "a")).toMatchObject({ state: "reviewable" });

		await h.turn();
		expect(h.controller.active()?.endReason).toBeUndefined();
		h.timers.fire();
		await until(() => h.sent.some(text => text.includes("[storm:review]")));
		// The review round's reviewer gives a verdict under the new binding: the run verifies with the new hash.
		agents.push(verdict(Date.now() + 1, true, F1));
		await h.turn();
		// The new team's check has not run for this tree yet: its look is what verifies the run.
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.endReason === "verified");
		const record = await readRun(h.sessionDir, runId);
		expect(record).toMatchObject({
			status: "done",
			endReason: "verified",
			configHash: configHash(passing),
			configHistory: [{ hash: oldHash, until: expect.any(String) }],
		});
		expect(readFileSync(path.join(root, "check-log"), "utf8")).toContain("new");
	});

	test("a plan that no longer fits the newly approved team waits with config, even when the turn made progress", async () => {
		const base = SESSION_TEAM;
		const disabled: StormConfig = { ...SESSION_TEAM, disabledRoles: ["implementer"] };
		let state = at(base);
		const agents: AgentEntry[] = [];
		const h = session({ sessionId: ownerId, config: base, agents, loadState: async () => state });
		await h.start();
		expect(await h.controller.setPlan(h.ctx, plan())).toEqual({ ok: true });
		agents.push(writer({ changes: 1, lastChangeAt: T0 + 1 }));
		state = at(disabled);
		await h.controller.onUserPrompt(h.ctx);
		// No rebind: the plan cannot run under the new team, and the binding is unchanged until it can.
		expect(h.controller.active()?.configHash).toBe(configHash(base));
		const before = h.sent.length;
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "config");
		expect(h.controller.waiting()?.reason).toBe("계획의 레인 가운데 새 설정에서 실행할 수 없는 것이 있습니다.");
		expect(h.controller.active()?.waiting).toMatchObject({ cause: "config", reason: expect.any(String) });
		expect(h.sent).toHaveLength(before);
		await h.controller.finish("interrupted");
	});

	test("a replan that fits the newly approved team releases the config wait", async () => {
		const base = SESSION_TEAM;
		const disabled: StormConfig = { ...SESSION_TEAM, disabledRoles: ["implementer"] };
		let state = at(base);
		const h = session({ sessionId: ownerId, config: base, loadState: async () => state });
		await h.start();
		expect(await h.controller.setPlan(h.ctx, plan())).toEqual({ ok: true });
		state = at(disabled);
		await h.controller.onUserPrompt(h.ctx);
		expect(h.controller.active()?.configHash).toBe(configHash(base));
		const replan: RunPlan = planFor([{ name: "judge", kind: "review", role: "reviewer", goal: "look around" }], { reviewer: 1 });
		expect(await h.controller.setPlan(h.ctx, replan)).toEqual({ ok: true });
		// The successful registration retried the rebind: the new team is binding and the plan failure is gone.
		expect(h.controller.active()?.configHash).toBe(configHash(disabled));
		expect(h.controller.active()?.configHistory).toEqual([{ hash: configHash(base), until: expect.any(String) }]);
		await h.controller.finish("interrupted");
	});

	test("a team fixed again and approved releases the config wait on the next prompt", async () => {
		const base = SESSION_TEAM;
		const disabled: StormConfig = { ...SESSION_TEAM, disabledRoles: ["implementer"] };
		const fixed: StormConfig = { ...SESSION_TEAM, rounds: 9 };
		let state = at(base);
		const agents: AgentEntry[] = [];
		const h = session({ sessionId: ownerId, config: base, agents, loadState: async () => state });
		await h.start();
		expect(await h.controller.setPlan(h.ctx, plan())).toEqual({ ok: true });
		agents.push(writer({ changes: 1, lastChangeAt: T0 + 1 }));
		state = at(disabled);
		await h.controller.onUserPrompt(h.ctx);
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "config");
		state = at(fixed);
		await h.controller.onUserPrompt(h.ctx);
		expect(h.controller.active()?.configHash).toBe(configHash(fixed));
		expect(h.controller.active()?.configHistory).toEqual([
			{ hash: configHash(base), until: expect.any(String) },
		]);
		await h.turn();
		await until(() => h.controller.waiting() !== undefined);
		expect(h.controller.waiting()?.cause).not.toBe("config");
		await h.controller.finish("interrupted");
	});

	test("a decision reading the tree when the rebind lands is not applied", async () => {
		const base = SESSION_TEAM;
		const next: StormConfig = { ...SESSION_TEAM, rounds: 9 };
		let state = at(base);
		const held = Promise.withResolvers<TreeReading | undefined>();
		let reads = 0;
		const h = session({
			sessionId: ownerId,
			config: base,
			agents: [writer()],
			tree: () => (++reads === 2 ? held.promise : treeAt()),
			loadState: async () => state,
		});
		await h.start();
		const before = h.sent.length;
		const turn = h.turn();
		await until(() => reads === 2);
		state = at(next);
		await h.controller.onUserPrompt(h.ctx);
		expect(h.controller.active()?.configHash).toBe(configHash(next));
		held.resolve(treeAt());
		await turn;
		// The decision that read the old binding backs out: no round was sent and no wait was entered for it.
		expect(h.sent).toHaveLength(before);
		expect(h.controller.waiting()).toBeUndefined();
		await h.controller.finish("interrupted");
	});

	test("an open P0 survives a rebind until a new review on the same tree closes it", async () => {
		const base = SESSION_TEAM;
		const next: StormConfig = { ...SESSION_TEAM, rounds: 9 };
		let state = at(base);
		const agents: AgentEntry[] = [];
		let tree = treeOf("d0", "f0");
		const h = session({ sessionId: ownerId, config: base, agents, tree: () => treeAt(tree), loadState: async () => state });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, plan())).toEqual({ ok: true });
		await writeFile(path.join(root, "a.txt"), "A\n");
		tree = treeOf("d1", "f0");
		await h.controller.refreshDirectorTree(runId);
		const F1 = treeFingerprint(tree);
		agents.push(writer({ changes: 1, lastChangeAt: T0 + 1 }));
		const p0 = {
			...agentEntry({
				id: "Rev", name: "storm-reviewer", role: "reviewer",
				review: { reviews: 1, passed: 1, failed: 0, findings: [1, 0, 0, 0] },
				lastVerdict: { at: T0 + 2, correct: true, tree: F1 },
			}),
			reviewLog: [{ at: T0 + 2, correct: true, findings: [{ priority: 0 as const }], tree: F1 }],
		};
		agents.push(p0);
		await h.turn();
		expect(h.controller.active()?.results?.find(item => item.id === "a")).toMatchObject({ state: "reviewable" });

		state = at(next);
		await h.controller.onUserPrompt(h.ctx);
		expect(h.controller.active()?.configHash).toBe(configHash(next));
		// The old passing verdict is re-asked, but its finding is not: the row waits for a new review of this tree.
		await h.turn();
		expect(h.controller.active()?.results?.find(item => item.id === "a")).toMatchObject({ state: "reviewable" });
		expect(h.controller.active()?.endReason).toBeUndefined();
		agents.push(verdict(Date.now() + 1, true, F1, { id: "Rev2" }));
		await h.turn();
		await until(async () => (await readRun(h.sessionDir, runId))?.endReason === "verified");
	});

	test("a job receipt survives a rebind under the same definition and reopens its lane under a changed one", async () => {
		const same: StormConfig = { ...SESSION_TEAM, rounds: 9, jobs: [{ name: "experiment", argv: ["/bin/sh", "-c", "echo OK"] }] };
		const jobPlan: RunPlan = {
			submittedAt: new Date(T0).toISOString(),
			workers: {},
			lanes: [{ name: "experiment", kind: "run", role: "quick", job: "experiment", results: [{ id: "out", kind: "answer", criterion: "record the output", contains: "OK" }] }],
		};
		let state = at(same);
		const h = session({ sessionId: ownerId, config: same, loadState: async () => state });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, jobPlan)).toEqual({ ok: true });
		expect(await h.controller.executeJobs(h.ctx, ["experiment"], () => true)).toMatchObject({ ok: true });
		expect(h.controller.active()?.results?.find(item => item.id === "out")).toMatchObject({ state: "accepted" });

		const other: StormConfig = { ...same, rounds: 8, jobs: [{ name: "experiment", argv: ["/bin/sh", "-c", "echo OK"] }] };
		state = at(other);
		await h.controller.onUserPrompt(h.ctx);
		expect(h.controller.active()?.configHash).toBe(configHash(other));
		expect(h.controller.active()?.results?.find(item => item.id === "out")).toMatchObject({ state: "accepted" });

		const changed: StormConfig = { ...same, rounds: 8, jobs: [{ name: "experiment", argv: ["/bin/sh", "-c", "echo OK2"] }] };
		state = at(changed);
		await h.controller.onUserPrompt(h.ctx);
		expect(h.controller.active()?.configHash).toBe(configHash(changed));
		await until(() => h.controller.active()?.results?.find(item => item.id === "out")?.state === "unmet");
		expect(h.controller.active()?.results?.find(item => item.id === "out")?.reason).toContain("정형 작업");
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "running" });
		await h.controller.finish("interrupted");
	});
});

describe("facts delivery", () => {
	/** A read lease whose write upgrade is refused, as another session's run holding the target would refuse it. */
	const lockedLease = (input: AcquireRunLeaseInput): AcquireRunLeaseResult => {
		const owner = { token: "owner", pid: 1, host: "test", processStart: 1 };
		const record: LeaseRecord = {
			schema: "storm.lease/v2", kind: "read", key: input.root, root: input.root, runId: input.runId,
			sessionId: input.sessionId, sessionDir: input.sessionDir, owner, acquiredAt: new Date(0).toISOString(), acquiredAtMs: 0,
		};
		return {
			ok: true,
			lease: {
				runId: input.runId, sessionId: input.sessionId, sessionDir: input.sessionDir, root: input.root,
				mode: "read", paths: undefined, epoch: 0, owner, record, path: "read.lock", sessionPath: "session.lock",
				snapshot: () => ({ ...input, mode: "read" as const, paths: undefined, epoch: 0 }),
				assertCurrent: () => undefined,
				upgrade: async () => ({ ok: false as const, reason: "다른 Storm 실행이 이 작업 트리를 쓰고 있습니다." }),
				setWritePaths: async () => ({ ok: false as const, reason: "읽기 잠금은 경로를 바꾸지 않습니다." }),
				release: async () => undefined,
			} as unknown as RunLease,
		};
	};

	/** A run that moved files but never got a review asks twice, then waits at the cap: the facts digest names it. */
	const enterReviewCap = async (h: FakeSession): Promise<string> => {
		const runId = await h.start();
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 3);
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		return runId;
	};

	test("a capped review wait opens one facts turn; a seen block and an unseen one are never resent", async () => {
		const h = session({ agents: [writer()] });
		await h.start();
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 2);
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 3);
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		// The cap is a fact Storm observed, so the wait owes one turn-opening block.
		h.timers.fire();
		await until(() => factsOf(h).length === 1);
		const block = factsOf(h)[0]!;
		expect(block).toContain('mode="wait"');
		expect(block).toContain('cause="stalled"');
		// The turn the block opened sees it as current: no attachment, and the next turns send nothing.
		const seen = seenOf(block);
		h.controller.onAgentStart();
		expect(h.controller.factsForDirector(seen)).toBeUndefined();
		await h.controller.onAgentEnd({}, h.ctx);
		for (let turn = 0; turn < 2; turn++) {
			h.controller.onAgentStart();
			expect(h.controller.factsForDirector(undefined)).toBeUndefined();
			await h.controller.onAgentEnd({}, h.ctx);
		}
		expect(factsOf(h)).toHaveLength(1);
		await h.controller.finish("interrupted");
	});

	test("a recheck while the block is unseen sends no second block", async () => {
		const h = session({ agents: [writer()] });
		const runId = await enterReviewCap(h);
		h.timers.fire();
		await until(() => factsOf(h).length === 1);
		// A worker's end looks again at the wait, but the block it already sent was never seen: no second block.
		noteWorkerEnd(runId);
		await until(() => h.timers.pending() > 0);
		h.timers.fire();
		await until(() => h.controller.waiting() !== undefined);
		expect(factsOf(h)).toHaveLength(1);
		await h.controller.finish("interrupted");
	});

	test("a block the host never delivered rides the user's turn once and is spent at its end", async () => {
		const h = session({ agents: [writer()] });
		await enterReviewCap(h);
		h.timers.fire();
		await until(() => factsOf(h).length === 1);
		// The user speaks before the block's turn opens: the timer is dropped and the request carries an attachment.
		h.controller.onAgentStart();
		const attached = h.controller.factsForDirector(undefined);
		expect(attached).toContain('mode="attach"');
		expect(h.controller.factsForDirector(undefined)).toBe(attached);
		await h.controller.onAgentEnd({}, h.ctx);
		expect(factsOf(h)).toHaveLength(1);
		h.controller.onAgentStart();
		expect(h.controller.factsForDirector(undefined)).toBeUndefined();
		await h.controller.onAgentEnd({}, h.ctx);
		await h.controller.finish("interrupted");
	});

	test("a held session sends no facts block; the user's turn carries the attachment instead", async () => {
		const h = session({ agents: [writer()] });
		await enterReviewCap(h);
		// The user has a draft in the editor: the facts look waits without sending.
		h.hold.editor = "draft";
		h.timers.fire();
		expect(factsOf(h)).toEqual([]);
		expect(h.timers.delays()).toEqual([HOLD_MS]);
		// The user's own turn takes the wait and carries the facts as an attachment.
		h.hold.editor = "";
		h.controller.onAgentStart();
		const attached = h.controller.factsForDirector(undefined);
		expect(attached).toContain('mode="attach"');
		expect(h.controller.factsForDirector(undefined)).toBe(attached);
		await h.controller.onAgentEnd({}, h.ctx);
		h.controller.onAgentStart();
		expect(h.controller.factsForDirector(undefined)).toBeUndefined();
		await h.controller.onAgentEnd({}, h.ctx);
		await h.controller.finish("interrupted");
	});

	test("a stale block gets the same attachment on every request of the turn and none after it", async () => {
		let tree = treeOf("d0", "f0");
		const h = session({
			config: { ...SESSION_TEAM, requiredChecks: [{ name: "unit", argv: ["/bin/sh", "-c", "exit 0"] }] },
			agents: [writer(), verdict(T0 + 1, true, "d1:f0")],
			tree: () => treeAt(tree),
			lease: async input => lockedLease(input),
		});
		await h.start();
		tree = treeOf("d1", "f0");
		await h.turn();
		h.timers.fire();
		// The required check cannot take the write claim: the run waits on the lease and the wait owes its facts.
		await until(() => h.controller.waiting()?.cause === "lease");
		h.timers.fire();
		await until(() => factsOf(h).length === 1);
		const block = factsOf(h)[0]!;
		expect(block).toContain('cause="lease"');
		// The user's turn ends the wait, so the block that named the lease is stale; every request sees the same attach.
		h.controller.onAgentStart();
		const seen = seenOf(block);
		const first = h.controller.factsForDirector(seen);
		expect(first).toContain('mode="attach"');
		expect(first).toContain(`These supersede the earlier storm-facts block seq ${seen.seq}.`);
		expect(h.controller.factsForDirector(seen)).toBe(first);
		// The request's block is never patched.
		expect(factsOf(h)[0]).toBe(block);
		await h.controller.onAgentEnd({}, h.ctx);
		// The next turn starts from the attached digest: no block and no attachment.
		h.controller.onAgentStart();
		expect(h.controller.factsForDirector(undefined)).toBeUndefined();
		await h.controller.onAgentEnd({}, h.ctx);
		await h.controller.finish("interrupted");
	});
});

describe("hidden progress channel", () => {
	/** The custom messages the controller sent for the run's progress (not facts blocks). */
	const progressMessages = (h: FakeSession): string[] =>
		h.sentMessages.flatMap(entry => {
			const message = entry.message;
			if (typeof message !== "object" || message === null || !("customType" in message)) return [];
			if (message.customType !== "storm-run" && message.customType !== "storm-adjust") return [];
			return "content" in message ? [String(message.content)] : [];
		});

	test("a TUI handoff and round go as hidden custom messages that open a turn and are still counted", async () => {
		const agents = [writer()];
		const h = session({ agents, tree: () => treeAt(), mode: "tui" });
		const runId = await h.start();
		expect(h.sent).toEqual([]);
		expect(h.sentMessages).toHaveLength(1);
		expect(h.sentMessages[0]?.message).toMatchObject({
			customType: "storm-run",
			display: false,
			excludeFromContext: false,
			attribution: "agent",
		});
		expect(h.sentMessages[0]?.options).toEqual({ deliverAs: "nextTurn", triggerTurn: true });
		expect(progressMessages(h)[0]).toStartWith(`<storm-run id="${runId}" config="`);
		await h.turn();
		h.timers.fire();
		await until(() => progressMessages(h).length === 2);
		expect(h.sent).toEqual([]);
		expect(progressMessages(h)[1]).toStartWith(`<storm-run id="${runId}" round="2">`);
		// The send is watched for the turn it should open; the turn's own start ends the watch.
		expect(h.timers.delays()).toContain(10_000);
		// The hidden round's turn is the run's round: the transcript does not draw it, but the count records it.
		await h.turn();
		expect(h.timers.delays()).not.toContain(10_000);
		expect(h.controller.active()?.turns).toBe(2);
		expect(await h.controller.finish("interrupted")).toMatchObject({ turns: 2 });
	});

	test("an RPC session and a fake without sendMessage keep the user-authored round path", async () => {
		const rpc = session({ agents: [writer()], tree: () => treeAt() });
		await rpc.start();
		expect(rpc.sent).toHaveLength(1);
		expect(rpc.sentMessages).toEqual([]);
		expect(rpc.sent[0]).toStartWith("<storm-run ");
		await rpc.turn();
		rpc.timers.fire();
		await until(() => rpc.sent.length === 2);
		expect(rpc.sent[1]).toStartWith(`<storm-run id="${rpc.controller.runId()}" round="2">`);
		await rpc.controller.finish("interrupted");

		const bare = session({ agents: [writer()], tree: () => treeAt(), mode: "tui", noSendMessage: true });
		await bare.start();
		expect(bare.sent).toHaveLength(1);
		expect(bare.sentMessages).toEqual([]);
		await bare.turn();
		bare.timers.fire();
		await until(() => bare.sent.length === 2);
		expect(bare.sent[1]).toStartWith(`<storm-run id="${bare.controller.runId()}" round="2">`);
		await bare.controller.finish("interrupted");

		// The product constant injected off turns the same TUI host back to the visible path.
		const off = session({ agents: [writer()], tree: () => treeAt(), mode: "tui", hiddenRounds: false });
		await off.start();
		expect(off.sent).toHaveLength(1);
		expect(off.sentMessages).toEqual([]);
		await off.controller.finish("interrupted");
	});

	test("a hidden round with no agent_start keeps looking while the session is not idle, then fails into a send-failed wait", async () => {
		const agents = [writer()];
		const h = session({ agents, tree: () => treeAt(), mode: "tui" });
		await h.start();
		await h.turn();
		h.timers.fire();
		await until(() => progressMessages(h).length === 2);
		expect(h.controller.active()?.turns).toBe(1);
		// The host is compacting: the watch keeps looking instead of calling the send lost.
		h.hold.idle = false;
		h.timers.fire();
		expect(h.timers.delays()).toContain(10_000);
		expect(h.controller.waiting()).toBeUndefined();
		h.hold.idle = true;
		h.timers.fire();
		await until(() => h.controller.waiting()?.cause === "send-failed");
		// Nothing was counted, and the baseline was put back: the next round is the same round, sent visibly.
		expect(h.controller.active()?.turns).toBe(1);
		agents.push(writer({ id: "Impl2", lastChangeAt: T0 + 2 }));
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 1);
		expect(h.sent[0]).toStartWith(`<storm-run id="${h.controller.runId()}" round="2">`);
		expect(progressMessages(h)).toHaveLength(2);
		await h.controller.finish("interrupted");
	});

	test("a user turn opened before the watch fires is not counted as the dropped round; the baseline and briefed state go back", async () => {
		const agents = [writer()];
		const h = session({ agents, tree: () => treeAt(), mode: "tui" });
		await h.start();
		await h.turn();
		h.timers.fire();
		await until(() => progressMessages(h).length === 2);
		// The user speaks within the watch window: its turn takes the awaiting round mark.
		agents.push(writer({ id: "Impl2", lastChangeAt: T0 + 2 }));
		h.controller.onAgentStart();
		h.controller.roundSeen(false);
		await h.controller.onAgentEnd({}, h.ctx);
		expect(h.controller.active()?.turns).toBe(1);
		h.timers.fire();
		await until(() => h.sent.length === 1);
		expect(h.sent[0]).toStartWith(`<storm-run id="${h.controller.runId()}" round="2">`);
		// The dropped message is visible, not a second hidden one.
		expect(progressMessages(h)).toHaveLength(2);
		await h.controller.finish("interrupted");
	});

	test("a round after the active tool list changed since the last prepared turn goes visibly once", async () => {
		let tools = ["read"];
		const agents = [writer()];
		const h = session({ agents, tree: () => treeAt(), mode: "tui", activeTools: () => tools });
		await h.start();
		await h.turn();
		// A user turn before the scheduled round is a prepared turn: it sees the tool list the hidden send compares with.
		await h.turn();
		tools = ["read", "write"];
		h.timers.fire();
		await until(() => h.sent.length === 1);
		expect(h.sent[0]).toStartWith(`<storm-run id="${h.controller.runId()}" round="2">`);
		expect(progressMessages(h)).toHaveLength(1);
	});

	test("a hidden handoff that opens no turn fails the start with the existing contract error", async () => {
		const h = session({ agents: [], mode: "tui" });
		const runId = await h.start();
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.endReason === "start-failed");
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "stopped", endReason: "start-failed" });
		expect(h.notices.some(notice => notice.text.includes("실행 계약을 보내지 못했습니다"))).toBe(true);
	});

	test("a manual hidden handoff carries the decision contract; the visible one does not", async () => {
		const contract = "<storm-decision>\ndecide carefully\n</storm-decision>";
		const tui = session({ agents: [], mode: "tui", handoffContract: () => contract });
		await tui.start();
		expect(progressMessages(tui)[0]).toEndWith(`\n\n${contract}`);
		await tui.controller.finish("interrupted");

		const rpc = session({ agents: [], handoffContract: () => contract });
		await rpc.start();
		expect(rpc.sent[0]).not.toContain("<storm-decision>");
		await rpc.controller.finish("interrupted");
	});
});
