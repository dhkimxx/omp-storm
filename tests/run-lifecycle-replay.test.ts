/**
 * The general regression replay of the run lifecycle (docs/run-lifecycle.md, section 10.3): fifteen storylines a user
 * actually meets, replayed against the real run controller, lane gate, factual briefing and record reader. Each test is
 * one scenario; the cases inside a test are the variants the design names. They assert what the user and the director
 * see, never internals: the same run id continues, a quiet turn waits instead of ending, a review round carries Storm's
 * task, Esc only interrupts the turn, and the surfaces that remain are the status line and `/storm status`.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FACTS_TYPE } from "../src/runtime/briefing.ts";
import { noteRunSpawn, noteWorkerEnd } from "../src/runtime/controller.ts";
import { activeMs } from "../src/runtime/goal.ts";
import { recordCost, resetLedger } from "../src/runtime/ledger.ts";
import { DEFAULT_TIMINGS } from "../src/runtime/timings.ts";
import { resetAgents } from "../src/runtime/agents.ts";
import { resetCloseoutChoices } from "../src/runtime/closeout.ts";
import { ROUND_DELAY_MS, treeFingerprint } from "../src/runtime/rounds.ts";
import { readRun, resumableRun, writeRun } from "../src/runtime/run.ts";
import type { TreeReading, TreeState } from "../src/runtime/tree.ts";
import { waitingLook } from "../src/view/appearance.ts";
import { settledStatusText } from "../src/view/closeout.ts";
import type { AgentEntry, RunPlan, StormConfig } from "../src/types.ts";
import { fakeSession, SESSION_TEAM, until, type FakeSession, type SessionOptions } from "./fake-session.ts";
import { agentEntry, approvedState, runRecord, spawnRecord, treeOf } from "./fixtures.ts";

let root: string;

beforeEach(async () => {
	root = await realpath(await mkdtemp(path.join(os.tmpdir(), "storm-lifecycle-")));
});

afterEach(async () => {
	vi.useRealTimers();
	resetCloseoutChoices();
	resetLedger();
	resetAgents();
	await rm(root, { recursive: true, force: true });
});

const session = (opts: Omit<SessionOptions, "root"> = {}): FakeSession => fakeSession({ root, ...opts });
const T0 = Date.parse("2026-11-20T09:00:00Z");
const BASE = "base-0";
const TREE0 = treeOf("d0", "f0");
const reading = (state: TreeState = TREE0): TreeReading => ({ base: BASE, state });
const writer = (over: Partial<AgentEntry> = {}): AgentEntry => agentEntry({ changes: 1, lastChangeAt: T0, ...over });
const planFor = (lanes: RunPlan["lanes"], workers: Record<string, number>): RunPlan => ({
	lanes,
	workers,
	submittedAt: new Date(T0).toISOString(),
});
interface StructuredReviewAgent extends AgentEntry {
	reviewLog: Array<{ at: number; correct: boolean; findings: never[]; tree?: string }>;
}
/** A reviewer verdict with both the legacy latest verdict and the structured proof the current gate reads. */
const verdict = (at: number, correct: boolean, tree?: string, over: Partial<AgentEntry> = {}): StructuredReviewAgent => ({
	...agentEntry({
		id: `Rev-${at}`,
		name: "storm-reviewer",
		role: "reviewer",
		review: { reviews: 1, passed: correct ? 1 : 0, failed: correct ? 0 : 1, findings: [0, 0, 0, 0] },
		lastVerdict: { at, correct, ...(tree !== undefined ? { tree } : {}) },
		...over,
	}),
	reviewLog: [{ at, correct, findings: [], ...(tree !== undefined ? { tree } : {}) }],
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
	const spawnKey = bound.input.name;
	if (typeof spawnKey !== "string") throw new Error("the lane binding has no task name");
	lanes.admit({ spawnKey, agent, outcome: "routed" });
	agents.push(agentEntry({ id: spawnKey, name: agent, role: lane.role, state: "idle", requests: 1, lastActivityAt: T0 + 1 }));
	return spawnKey;
}
/** The `<storm-facts>` blocks the controller sent, in order. */
function factsOf(h: FakeSession): string[] {
	return h.sentMessages
		.map(entry => entry.message)
		.filter((message): message is { customType?: string; content: string } => typeof message === "object" && message !== null && "content" in message)
		.filter(message => message.customType === FACTS_TYPE)
		.map(message => message.content);
}
/** The hidden round and adjustment messages, separate from facts blocks. */
function progressOf(h: FakeSession): string[] {
	return h.sentMessages.flatMap(entry => {
		const message = entry.message;
		if (typeof message !== "object" || message === null || !("customType" in message)) return [];
		if (message.customType !== "storm-run" && message.customType !== "storm-adjust") return [];
		return "content" in message ? [String(message.content)] : [];
	});
}
function settledText(h: FakeSession): string {
	const brief = h.controller.settledBrief(h.sessionId);
	if (brief === undefined) throw new Error("the session has no settled brief");
	return settledStatusText(brief).text;
}
const writerPlan = (id = "life", target = "life.txt"): RunPlan =>
	planFor(
		[{ name: "write", kind: "code", role: "implementer", files: [target], results: [{ id, kind: "change", criterion: `${target} holds the edit`, path: target }] }],
		{ implementer: 1 },
	);

describe("run lifecycle replay", () => {
	test("1. a blocked spawn waits, the re-approved team rebinds the same run, and the new team verifies it", async () => {
		const agents: AgentEntry[] = [];
		const teamA: StormConfig = { ...SESSION_TEAM, requiredChecks: [{ name: "unit", argv: ["true"] }] };
		const teamTree = { state: TREE0 };
		const h = session({ config: teamA, agents, tree: () => reading(teamTree.state) });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, writerPlan("blocked", "blocked.txt"))).toEqual({ ok: true });
		noteRunSpawn(runId, {
			...spawnRecord(),
			spawnKey: "write",
			outcome: "blocked",
			code: "no-config",
			reason: "팀 설정이 없습니다. /storm 으로 팀을 설정하세요.",
		});
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "blocked");
		expect(h.controller.active()).toMatchObject({ status: "running", turns: 1, waiting: { cause: "blocked" } });
		expect(h.sent).toHaveLength(1);
		expect(factsOf(h)).toHaveLength(0);
		const oldHash = h.controller.active()?.configHash;

		// The user fixes the team and approves it again: the same run binds to the new hash on the next prompt.
		const teamB: StormConfig = {
			...teamA,
			roles: { ...teamA.roles, implementer: { ...teamA.roles.implementer!, models: ["a/i2"] } },
		};
		Object.assign(h.state, approvedState(root, teamB, { agentDir: h.agentDir, sessionId: h.sessionId }));
		await h.controller.onUserPrompt(h.ctx);
		await writeFile(path.join(root, "blocked.txt"), "edited\n");
		const moved = treeOf("d1", "f0");
		teamTree.state = moved;
		await h.controller.refreshDirectorTree(runId);
		agents.push(writer({ id: "Impl", lastChangeAt: T0 + 1 }), verdict(Date.now() + 1, true, treeFingerprint(moved)));
		await h.turn();
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.endReason === "verified");
		const record = await readRun(h.sessionDir, runId);
		expect(record).toMatchObject({ runId, status: "done", endReason: "verified", turns: 1 });
		expect(record?.configHash).not.toBe(oldHash);
		expect(factsOf(h)).toHaveLength(0);
	});

	test("2. a missed review is driven by Storm; two missed review rounds end in a review wait, not an end", async () => {
		const agents: AgentEntry[] = [writer()];
		let tree = TREE0;
		const h = session({ agents, tree: () => reading(tree) });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, writerPlan("reviewed", "review.txt"))).toEqual({ ok: true });
		await writeFile(path.join(root, "review.txt"), "done\n");
		tree = treeOf("d1", "f0");
		await h.turn();
		// The worker changed the tree and no verdict exists: the review round goes and carries Storm's own task.
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]).toStartWith(`<storm-run id="${runId}" round="2">`);
		expect(h.sent[1]).toContain("[storm:review]");
		expect(h.controller.takeReviewAttachment("review-call")).toContain("[storm:review]");
		expect(h.controller.takeReviewAttachment("review-call-2")).toBeUndefined();
		agents.push(verdict(T0 + 2, true, treeFingerprint(tree)));
		h.controller.onAgentStart();
		await h.controller.onAgentEnd({}, h.ctx);
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "done", endReason: "verified", turns: 2 });

		// Variant: the director ignores the review round twice. The third is not sent; the run waits and says so once.
		const missAgents: AgentEntry[] = [writer()];
		let missTree = TREE0;
		const miss = session({ agents: missAgents, tree: () => reading(missTree) });
		await miss.start();
		expect(await miss.controller.setPlan(miss.ctx, writerPlan("missed", "missed.txt"))).toEqual({ ok: true });
		await writeFile(path.join(root, "missed.txt"), "done\n");
		missTree = treeOf("d2", "f0");
		await miss.turn();
		miss.timers.fire();
		await until(() => miss.sent.length === 2);
		expect(miss.sent[1]).toContain("[storm:review]");
		await miss.turn();
		miss.timers.fire();
		await until(() => miss.sent.length === 3);
		expect(miss.sent[2]).toContain("[storm:review]");
		await miss.turn();
		await until(() => miss.controller.waiting()?.cause === "stalled");
		expect(miss.controller.active()).toMatchObject({ status: "running", turns: 3, waiting: { cause: "stalled" } });
		expect(waitingLook(miss.controller.active(), miss.controller.phase())?.label).toContain("리뷰 필요 1");
		miss.timers.fire();
		await until(() => factsOf(miss).length === 1);
		expect(factsOf(miss)[0]).toContain("review");
		const facts = factsOf(miss).length;
		await miss.turn();
		expect(factsOf(miss)).toHaveLength(facts);
		expect(miss.sent).toHaveLength(3);
		await miss.controller.finish("interrupted");
	});

	test("3. a clean run verifies without a start notice, a transcript record or a closing facts turn", async () => {
		const agents: AgentEntry[] = [writer()];
		let tree = TREE0;
		const h = session({ agents, tree: () => reading(tree) });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, writerPlan("clean", "clean.txt"))).toEqual({ ok: true });
		await writeFile(path.join(root, "clean.txt"), "done\n");
		tree = treeOf("d1", "f0");
		agents.push(verdict(T0 + 2, true, treeFingerprint(tree)));
		await h.turn();
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "done", endReason: "verified", turns: 1 });
		// Only the handoff went; no start notice, no card and no closing facts.
		expect(h.sent).toHaveLength(1);
		expect(h.notices).toEqual([]);
		expect(h.summaries()).toBe(0);
		expect(factsOf(h)).toHaveLength(0);
		expect(settledText(h)).toContain("직전 실행");
		expect(settledText(h)).toContain("결과 1/1");
		expect(settledText(h)).toContain("완료");
		h.controller.clearSettled(h.sessionId);
		expect(h.controller.settledBrief(h.sessionId)).toBeUndefined();
	});

	test("4. limits: round-limit, unreviewed and no-declared-results owe one facts turn, budget none", async () => {
		const limit = session({ agents: [writer()] });
		const limitId = await limit.start({ task: "t", rounds: 1 });
		await limit.turn();
		expect(await readRun(limit.sessionDir, limitId)).toMatchObject({ status: "stopped", endReason: "round-limit", turns: 1 });
		expect(factsOf(limit)).toHaveLength(0);
		limit.timers.fire();
		await until(() => factsOf(limit).length === 1);
		expect(factsOf(limit)[0]).toContain('mode="closeout"');

		const budget = session({ config: { ...SESSION_TEAM, budget: { perRunUsd: 1, onExceed: "block-spawns" } }, agents: [writer()] });
		const budgetId = await budget.start();
		recordCost(budgetId, "a/i", 2);
		await budget.turn();
		expect(await readRun(budget.sessionDir, budgetId)).toMatchObject({ status: "budget-exceeded", endReason: "budget" });
		expect(factsOf(budget)).toHaveLength(0);
		budget.timers.fire();
		expect(factsOf(budget)).toHaveLength(0);

		const both = session({ config: { ...SESSION_TEAM, budget: { perRunUsd: 1, onExceed: "stop" } }, agents: [writer()] });
		const bothId = await both.start({ task: "t", rounds: 1 });
		both.controller.onAgentStart();
		recordCost(bothId, "a/i", 2);
		await both.controller.onAgentEnd({ messages: [{ role: "assistant", stopReason: "aborted" }] }, both.ctx);
		expect(await readRun(both.sessionDir, bothId)).toMatchObject({ status: "budget-exceeded", endReason: "budget" });
		expect(factsOf(both)).toHaveLength(0);

		const quick = session({ agents: [agentEntry({ role: "quick", changes: 2, lastChangeAt: T0 })] });
		const quickId = await quick.start();
		await quick.turn();
		expect(await readRun(quick.sessionDir, quickId)).toMatchObject({ status: "ended", endReason: "unreviewed" });
		quick.timers.fire();
		await until(() => factsOf(quick).length === 1);

		const undeclared = session({ agents: [writer()] });
		const opened = await undeclared.controller.startPlanless(undeclared.ctx, { task: "task" }, { turnStartedAt: Date.now() - 1_000, deadline: Date.now() + 60_000, lease: "write" as const });
		if (!opened.ok) throw new Error(opened.reason);
		const undeclaredId = opened.runId;
		await undeclared.turn();
		expect(await readRun(undeclared.sessionDir, undeclaredId)).toMatchObject({ endReason: "no-declared-results" });
		undeclared.timers.fire();
		await until(() => factsOf(undeclared).length === 1);

		// Time spent waiting for the user is not working time: half an hour in a wait does not spend a one-minute limit.
		let clock = T0;
		const timed = session({ now: () => clock, agents: [] });
		await timed.start({ task: "t", minutes: 1 });
		expect(await timed.controller.setPlan(timed.ctx, writerPlan("timed", "timed.txt"))).toEqual({ ok: true });
		await timed.turn();
		await until(() => timed.controller.waiting()?.cause === "stalled");
		clock = T0 + 30 * 60_000;
		await timed.controller.onUserPrompt(timed.ctx);
		await timed.turn();
		await until(() => timed.controller.waiting()?.cause === "stalled");
		const live = timed.controller.active()!;
		expect(live.endReason).toBeUndefined();
		expect(live.pausedMs).toBe(30 * 60_000);
		expect(activeMs(live, clock)).toBe(0);
		await timed.controller.finish("interrupted");
	});

	test("5. three chit-chat turns during a wait keep the same run, with no round and no new facts", async () => {
		const h = session({ agents: [] });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, writerPlan("chat", "chat.txt"))).toEqual({ ok: true });
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		const sent = h.sent.length;
		const facts = factsOf(h).length;
		const turns = h.controller.active()?.turns;
		for (let i = 0; i < 3; i++) {
			await h.controller.onUserPrompt(h.ctx);
			await h.turn();
			await until(() => h.controller.waiting()?.cause === "stalled");
			expect(h.controller.runId()).toBe(runId);
			expect(h.sent).toHaveLength(sent);
			expect(factsOf(h)).toHaveLength(facts);
			expect(h.controller.active()?.turns).toBe(turns);
		}
		await h.controller.finish("interrupted");
	});

	test("6. Esc only interrupts the turn: the run waits, a finishing worker opens no turn, and the next message continues it", async () => {
		const agents: AgentEntry[] = [writer({ id: "Impl", state: "running", changes: 0 })];
		const tree = { state: TREE0 };
		const h = session({ agents, tree: () => reading(tree.state) });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, writerPlan("esc", "esc.txt"))).toEqual({ ok: true });
		h.controller.onAgentStart();
		await h.controller.onAgentEnd({ messages: [{ role: "assistant", stopReason: "aborted" }] }, h.ctx);
		expect(h.controller.waiting()?.cause).toBe("interrupt");
		expect(h.controller.active()).toMatchObject({ status: "running", turns: 1, waiting: { cause: "interrupt" } });
		expect(h.sent).toHaveLength(1);
		expect(h.timers.pending()).toBe(0);

		// The worker already running finishes in the same run. Its result changes a row, but Esc keeps Storm from opening a turn.
		await writeFile(path.join(root, "esc.txt"), "done\n");
		tree.state = treeOf("d1", "f0");
		agents[0]!.state = "idle";
		agents[0]!.changes = 1;
		agents[0]!.lastChangeAt = T0 + 1;
		await h.controller.refreshDirectorTree(runId);
		noteWorkerEnd(runId);
		expect(h.timers.pending()).toBe(0);
		expect(h.sent).toHaveLength(1);
		expect(h.controller.waiting()?.cause).toBe("interrupt");

		// A message that does not ask for work absorbs the late worker result: nothing is sent, the run waits again.
		await h.controller.onUserPrompt(h.ctx);
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.sent).toHaveLength(1);
		expect(h.controller.active()?.turns).toBe(1);

		// Asking Storm to finish the review lets the same run verify.
		agents.push(verdict(T0 + 2, true, treeFingerprint(tree.state)));
		await h.controller.onUserPrompt(h.ctx);
		await h.turn();
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "done", endReason: "verified", turns: 1 });
	});

	test("7. Esc revokes placements it only made and leaves a running worker to settle", async () => {
		const agents: AgentEntry[] = [agentEntry({ id: "Running", role: "implementer", state: "running" })];
		const h = session({ agents });
		const runId = await h.start();
		const lanes = h.controller.runLanes();
		if (lanes === undefined) throw new Error("the run has no lane table");
		const plan = planFor(
			[
				{ name: "probe", kind: "code", role: "implementer", files: ["p.ts"], goal: "Write p.ts" },
				{ name: "read", kind: "explore", role: "explorer", goal: "Read" },
			],
			{ implementer: 1, explorer: 1 },
		);
		const placed = lanes.place({ agent: "storm-implementer", name: "probe", task: "Write" }, plan, h.config, { callId: "call-place", agents });
		if (!placed.ok) throw new Error(placed.reason);
		const handle = String(placed.input.name);
		const follow = lanes.checkFollowUp({
			agentId: "R0",
			agent: "storm-explorer",
			role: "explorer",
			lane: plan.lanes[1]!,
			isolated: false,
			agents: [agentEntry({ id: "R0", state: "idle" })],
			callId: "call-follow",
			runId,
		});
		if (!follow.ok) throw new Error(follow.reason);
		h.controller.onAgentStart();
		await h.controller.onAgentEnd({ messages: [{ role: "assistant", stopReason: "aborted" }] }, h.ctx);
		expect(h.controller.waiting()?.cause).toBe("interrupt");
		expect(lanes.placementAgent(handle)).toBeUndefined();
		expect(lanes.wasRevoked(handle)).toBe(true);
		expect(lanes.followUpHeld(follow.token)).toBe(false);
		expect(lanes.laneBusy("probe")).toBe(false);
		// The worker that was already running is not revoked; its end opens no turn after Esc.
		agents[0]!.state = "idle";
		noteWorkerEnd(runId);
		expect(h.timers.pending()).toBe(0);
		expect(h.sent).toHaveLength(1);
		await h.controller.finish("interrupted");
	});

	test("8. a passed gate waits for a running worker instead of closing; its end verifies, a reverted tree keeps the run", async () => {
		const agents: AgentEntry[] = [writer(), verdict(T0 + 1, true, "d1:f0"), agentEntry({ id: "Slow", role: "explorer", state: "running" })];
		const tree = { state: TREE0 };
		const h = session({ agents, tree: () => reading(tree.state) });
		const runId = await h.start();
		tree.state = treeOf("d1", "f0");
		await h.turn();
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "running" });
		expect(h.controller.ending()).toBe(false);
		expect(h.leases.released).toEqual([]);
		expect(h.timers.delays()).toEqual([DEFAULT_TIMINGS.drainPollMs]);
		agents[2]!.state = "idle";
		h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.endReason === "verified");
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ status: "done", endReason: "verified" });

		// Variant: the settled worker reverts the accepted tree before it ends. The run stays open and another round is due.
		const revertAgents: AgentEntry[] = [writer(), verdict(T0 + 1, true, "d1:f0"), agentEntry({ id: "Slow", role: "explorer", state: "running" })];
		const revertTree = { state: TREE0 };
		const revert = session({ agents: revertAgents, tree: () => reading(revertTree.state) });
		const revertId = await revert.start();
		revertTree.state = treeOf("d1", "f0");
		await revert.turn();
		revertTree.state = TREE0;
		revertAgents[2]!.state = "idle";
		revert.timers.fire();
		await until(() => revert.sent.length === 2 || revert.controller.waiting() !== undefined);
		expect(await readRun(revert.sessionDir, revertId)).toMatchObject({ status: "running" });
		expect(revert.sent[1]).toContain("[storm:review]");
		await revert.controller.finish("interrupted");
	});

	test("9. waiting for A, an unrelated request and then B keep the same run, set A aside, and spend the open run's budget", async () => {
		const agents: AgentEntry[] = [];
		const tree = { state: TREE0 };
		const h = session({ agents, tree: () => reading(tree.state) });
		const runId = await h.start();
		const planA = writerPlan("A", "a.txt");
		expect(await h.controller.setPlan(h.ctx, planA)).toEqual({ ok: true });
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		const sent = h.sent.length;

		// The user asks for an unrelated edit. The director edits directly; the row A stays open but set aside: no round.
		await h.controller.onUserPrompt(h.ctx);
		h.controller.noteDirectorEdit(runId);
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.sent).toHaveLength(sent);
		expect(h.controller.active()?.setAside).toBe(1);
		expect(h.controller.active()?.turns).toBe(1);

		// B is new work: a lane is added and its worker moves the tree. The round names B and says A is set aside.
		const planAB = planFor(
			[
				...planA.lanes,
				{ name: "write-b", kind: "code", role: "implementer", files: ["b.txt"], results: [{ id: "B", kind: "change", criterion: "b.txt holds the edit", path: "b.txt" }] },
			],
			{ implementer: 1 },
		);
		h.controller.onAgentStart();
		expect(await h.controller.setPlan(h.ctx, planAB)).toEqual({ ok: true });
		await writeFile(path.join(root, "b.txt"), "done\n");
		tree.state = treeOf("d2", "f0");
		agents.push(writer({ id: "ImplB", lastChangeAt: T0 + 2 }));
		await h.controller.onAgentEnd({}, h.ctx);
		h.timers.fire();
		await until(() => h.sent.length === sent + 1);
		expect(h.sent.at(-1)).toContain("B");
		expect(h.sent.at(-1)).toContain("Set aside until the user asks");
		expect(h.controller.active()?.turns).toBe(1);

		// Sending a worker to A's own lane releases the set-aside hold; nothing else is needed to let A continue.
		const spawnKey = admit(h, planAB, agents, "write");
		expect(await h.controller.prepareAttempt({ runId, lane: "write", spawnKey, parentId: "main", dispatch: "d-a", followUp: false, artifactMode: "shared", startedAt: T0 })).toEqual({ ok: true });
		expect(h.controller.active()?.setAside).toBeUndefined();
		await h.controller.finish("interrupted");

		// Variant: the unrelated answer itself exhausts the run's budget. The turn stops and the run ends with no facts turn.
		const budget = session({ config: { ...SESSION_TEAM, budget: { perRunUsd: 2, onExceed: "stop" } } });
		const budgetId = await budget.start();
		expect(await budget.controller.setPlan(budget.ctx, writerPlan("BudgetA", "budget.txt"))).toEqual({ ok: true });
		await budget.turn();
		await until(() => budget.controller.waiting()?.cause === "stalled");
		budget.controller.onAgentStart();
		recordCost(budgetId, "a/i", 3);
		await budget.controller.onAgentEnd({ messages: [{ role: "assistant", stopReason: "aborted" }] }, budget.ctx);
		expect(await readRun(budget.sessionDir, budgetId)).toMatchObject({ status: "budget-exceeded", endReason: "budget" });
		expect(factsOf(budget)).toHaveLength(0);
		expect(settledText(budget)).toContain("예산 초과");
	});

	test("10. a worker end under a wait re-judges without a turn and sends the round the wait withheld", async () => {
		const agents: AgentEntry[] = [agentEntry({ id: "Impl", role: "implementer", state: "running", changes: 0 })];
		const h = session({ agents, tree: () => reading() });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, writerPlan("late", "late.txt"))).toEqual({ ok: true });
		h.controller.onAgentStart();
		await h.controller.onAgentEnd({}, h.ctx);
		await until(() => h.controller.waiting()?.cause === "stalled");
		expect(h.timers.delays()).toEqual([DEFAULT_TIMINGS.drainPollMs]);
		expect(h.sent).toHaveLength(1);

		agents[0]!.state = "idle";
		agents[0]!.changes = 1;
		agents[0]!.lastChangeAt = T0 + 2;
		noteWorkerEnd(runId);
		expect(h.timers.delays()).toEqual([ROUND_DELAY_MS]);
		h.timers.fire();
		await until(() => h.sent.length === 2);
		expect(h.sent[1]).toStartWith(`<storm-run id="${runId}" round="2">`);
		expect(h.controller.waiting()).toBeUndefined();
		await h.controller.finish("interrupted");
	});

	test("11. old stopped and interrupted records still read and resume; running plus waiting is a wait, not an end", async () => {
		const h = session();
		const draft = { result: "완료", verification: "확인", next: [] };
		await writeRun(
			h.sessionDir,
			runRecord({
				runId: "run-old-1",
				request: "old request",
				status: "stopped",
				endReason: "no-progress",
				closeout: draft,
				waiting: { since: new Date(T0).toISOString(), cause: "stalled", round: 1 },
			})
		);
		await writeRun(h.sessionDir, runRecord({ runId: "run-old-2", request: "interrupted", status: "stopped", endReason: "interrupted" }));
		const waitingRecord = runRecord({ runId: "run-old-4", request: "waiting", status: "running" });
		waitingRecord.waiting = { since: new Date(T0).toISOString(), cause: "stalled", round: 1 };
		await writeRun(h.sessionDir, waitingRecord);
		await writeFile(
			path.join(h.sessionDir, "state", "runs", "run-old-3.json"),
			JSON.stringify({
				...runRecord({ runId: "run-old-3", request: "bad fields", status: "running" }),
				waiting: { since: "not a time", cause: "somewhere", round: 1 },
				pausedMs: -2,
				configHistory: [{ hash: 1 }],
			}),
		);
		const archived = await readRun(h.sessionDir, "run-old-1");
		expect(archived?.closeout).toEqual(draft);
		expect(archived?.waiting).toBeUndefined();
		expect(resumableRun(archived)).toBe(true);
		expect(resumableRun(await readRun(h.sessionDir, "run-old-2"))).toBe(true);
		// A running record with a wait is open, not resumable: the same session continues it with the next message.
		const stillOpen = await readRun(h.sessionDir, "run-old-4");
		expect(stillOpen?.waiting).toMatchObject({ cause: "stalled", round: 1 });
		expect(resumableRun(stillOpen)).toBe(false);
		const broken = await readRun(h.sessionDir, "run-old-3");
		expect(broken).toMatchObject({ runId: "run-old-3", status: "running" });
		expect(broken?.waiting).toBeUndefined();
		expect(broken?.pausedMs).toBeUndefined();
		expect(broken?.configHistory).toBeUndefined();
	});

	test("12. no open row and a failed required check wait; fixing the tree makes the next round a review round", async () => {
		const agents: AgentEntry[] = [writer(), verdict(Date.now() + 1, true, "d1:f0")];
		const tree = { state: TREE0 };
		const config: StormConfig = { ...SESSION_TEAM, requiredChecks: [{ name: "unit", argv: ["/bin/sh", "-c", "test -f fixed"] }] };
		const h = session({ agents, tree: () => reading(tree.state), config });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, writerPlan("fix", "fix.txt"))).toEqual({ ok: true });
		await writeFile(path.join(root, "fix.txt"), "done\n");
		tree.state = treeOf("d1", "f0");
		await h.controller.refreshDirectorTree(runId);
		await h.turn();
		// The check is not run inside agent_end: its timer look fails it. With no new team activity and no review due,
		// the run waits even though every declared row is accepted.
		h.timers.fire();
		await until(() => h.sent.length === 2 || h.controller.waiting() !== undefined);
		if (h.controller.waiting() === undefined) {
			// The check-run look sent the round; the round's own turn moves nothing, so the run then waits.
			await h.turn();
			await until(() => h.controller.waiting() !== undefined);
		}
		expect(h.controller.waiting()?.cause).toBe("stalled");
		expect(h.controller.active()?.results?.every(row => row.state === "accepted")).toBe(true);
		const facts = factsOf(h).length;

		// The user says "fix it": the director edits the tree, the check passes, and the stale review is due.
		await writeFile(path.join(root, "fixed"), "");
		await h.controller.onUserPrompt(h.ctx);
		h.controller.noteDirectorEdit(runId);
		tree.state = treeOf("d2", "f0");
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.some(text => text.includes("[storm:review]")));
		expect(factsOf(h)).toHaveLength(facts);
		expect(h.sent.at(-1)).toContain("[storm:review]");

		agents.push(verdict(Date.now() + 2, true, treeFingerprint(tree.state)));
		await h.controller.onUserPrompt(h.ctx);
		await h.turn();
		// The verified end may wait for the current tree's check evidence: its timer look supplies it.
		if ((await readRun(h.sessionDir, runId))?.status === "running") h.timers.fire();
		await until(async () => (await readRun(h.sessionDir, runId))?.status !== "running");
		expect(await readRun(h.sessionDir, runId)).toMatchObject({ endReason: "verified" });
	});

	test("13. two workers under a wait: one end sends nothing, the second sends the round once", async () => {
		const agents: AgentEntry[] = [
			agentEntry({ id: "A", role: "implementer", state: "running", changes: 0 }),
			agentEntry({ id: "B", role: "implementer", state: "running", changes: 0 }),
		];
		const h = session({ agents, tree: () => reading() });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, writerPlan("pair", "pair.txt"))).toEqual({ ok: true });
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
		expect(h.sent[1]).toStartWith(`<storm-run id="${runId}" round="2">`);
		await h.controller.finish("interrupted");
	});

	test("14. while waiting, a re-approved team that cannot run the plan waits on config; a fitting plan rebinds the same run", async () => {
		const h = session({ agents: [] });
		const runId = await h.start();
		expect(await h.controller.setPlan(h.ctx, writerPlan("fit", "fit.txt"))).toEqual({ ok: true });
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "stalled");
		const oldHash = h.controller.active()?.configHash;

		const narrower: StormConfig = {
			...SESSION_TEAM,
			roles: { explorer: SESSION_TEAM.roles.explorer!, reviewer: SESSION_TEAM.roles.reviewer! },
		};
		Object.assign(h.state, approvedState(root, narrower, { agentDir: h.agentDir, sessionId: h.sessionId }));
		await h.controller.onUserPrompt(h.ctx);
		await h.turn();
		await until(() => h.controller.waiting()?.cause === "config");
		expect(h.controller.waiting()).toMatchObject({ cause: "config" });

		// Re-registering a plan the narrowed team can run clears the config wait and rebinds the same run.
		const fitting = planFor([{ name: "audit", kind: "review", role: "reviewer", goal: "review the tree" }], { reviewer: 1 });
		expect(await h.controller.setPlan(h.ctx, fitting)).toEqual({ ok: true });
		await h.controller.onUserPrompt(h.ctx);
		await h.turn();
		expect(h.controller.runId()).toBe(runId);
		expect(h.controller.active()?.configHash).not.toBe(oldHash);
		expect(h.controller.waiting()?.cause).not.toBe("config");
		await h.controller.finish("interrupted");
	});

	test("15. a hidden round the host drops waits as send-failed, and the next round goes visibly", async () => {
		const agents: AgentEntry[] = [writer()];
		const tree = { state: TREE0 };
		const h = session({ agents, tree: () => reading(tree.state), mode: "tui" });
		const runId = await h.start();
		expect(h.sent).toEqual([]);
		expect(progressOf(h)).toHaveLength(1);
		tree.state = treeOf("d1", "f0");
		await h.turn();
		h.timers.fire();
		await until(() => progressOf(h).length === 2);
		expect(progressOf(h)[1]).toStartWith(`<storm-run id="${runId}" round="2">`);

		// The host is compacting at the first watch, then drops the hidden message: no agent_start ever comes.
		h.hold.idle = false;
		h.timers.fire();
		expect(h.timers.delays()).toContain(10_000);
		expect(h.controller.waiting()).toBeUndefined();
		h.hold.idle = true;
		h.timers.fire();
		await until(() => h.controller.waiting()?.cause === "send-failed");
		expect(h.controller.active()?.turns).toBe(1);
		expect(waitingLook(h.controller.active(), h.controller.phase())?.label).toContain("라운드 전송 실패");

		agents.push(writer({ id: "Impl2", lastChangeAt: T0 + 2 }));
		await h.turn();
		h.timers.fire();
		await until(() => h.sent.length === 1);
		expect(h.sent[0]).toStartWith(`<storm-run id="${runId}" round="2">`);
		expect(progressOf(h)).toHaveLength(2);
		await h.controller.finish("interrupted");
	});
});
