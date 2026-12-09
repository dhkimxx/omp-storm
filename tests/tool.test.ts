import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zod from "@oh-my-pi/omptype/zod";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema/wire";
import { MAX_LANES, MAX_LANE_DEPENDENCIES, MAX_LANE_FILES, MAX_LANE_NAME, MAX_LANE_RESULTS, MAX_LANE_TEXT, MAX_RESULT_CRITERION, MAX_RESULT_ID } from "../src/plan/validate.ts";
import { NEEDS_APPROVAL } from "../src/proposals/decide.ts";
import { APPROVE } from "../src/proposals/present.ts";
import { runChange } from "../src/request/actions.ts";
import { agentRows, renderAgentRows } from "../src/report/agents.ts";
import { CONTINUE_SAME_TURN } from "../src/runtime/controller.ts";
import type { ProjectState } from "../src/state.ts";
import type { RunRequestResult, StormToolHost } from "../src/tool/host.ts";
import { createStormTool, runStormTool, type StormToolInput } from "../src/tool/storm-tool.ts";
import type { AgentEntry, RunPlan, RunSpec, StormConfig } from "../src/types.ts";
import { fakeHost, NOW, STATUS_TEXT } from "./fake-host.ts";
import { agentEntry as ledgerEntry } from "./fixtures.ts";
import { TEAM as base } from "./support.ts";

const run = (f: { host: StormToolHost }, params: StormToolInput) => runStormTool(f.host, params);

/** The tool-facing part of the fake host plus its no-mutation/UI probes. */
interface ToolHostFixture {
	host: StormToolHost;
	config(): StormConfig | null;
	selects: readonly unknown[];
	saved: readonly unknown[];
	plans: readonly RunPlan[];
	runs: readonly RunSpec[];
	prepares(): number;
}

/** Everything a refused plan must leave alone: config bytes, approval, dialogs, saves, spawns and the plan in force. */
interface PlanSnapshot {
	state: ProjectState;
	bytes: string;
	plans: RunPlan[];
	runs: RunSpec[];
}

async function expectNoPlanMutation(f: ToolHostFixture, before: PlanSnapshot) {
	const after = await f.host.loadState();
	expect(JSON.stringify(f.config())).toBe(before.bytes);
	expect(after.config).toEqual(before.state.config);
	expect(after.approval).toEqual(before.state.approval);
	expect(f.selects).toEqual([]);
	expect(f.saved).toEqual([]);
	expect(f.prepares()).toBe(0);
	expect(f.plans).toEqual(before.plans);
	expect(f.runs).toEqual(before.runs);
}

/** The fresh-plan contract the tool boundary requires for a change or answer lane. */
const coreLane = {
	name: "core",
	kind: "code" as const,
	files: ["src/a.ts"],
	results: [{ id: "core-change", kind: "change" as const, criterion: "src/a.ts carries the change", path: "src/a.ts" }],
};
const scanLane = {
	name: "scan",
	kind: "explore" as const,
	results: [{ id: "scan-answer", kind: "answer" as const, criterion: "the scan reports what the tree contains" }],
};
const probeLane = {
	name: "probe",
	kind: "run" as const,
	isolationReason: "compare parser backends",
	results: [{ id: "probe-artifact", kind: "artifact" as const, criterion: "the retained experiment patch exists" }],
};

const agentEntry = (over: Partial<AgentEntry> = {}): AgentEntry =>
	ledgerEntry({ id: "A1", model: "a/i", startedAt: NOW - 600_000, lastActivityAt: NOW - 60_000, contextTokens: 30_000, requests: 4, costUsd: 0.1, ...over });

describe("tool definition", () => {
	const tool = createStormTool(zod, () => fakeHost().host);

	test("exposes run, plan, execute, status, agents and continue without adding team changes", () => {
		expect(tool).toMatchObject({ name: "storm", label: "Storm", loadMode: "essential", defaultInactive: true });
		for (const action of ["run", "plan", "execute", "status", "agents", "continue"]) expect(tool.parameters.safeParse({ action }).success).toBe(true);
		// The retired brief action is gone from the schema, not merely refused by the handler.
		expect(tool.parameters.safeParse({ action: "brief" }).success).toBe(false);
		expect(tool.parameters.safeParse({ action: "brief", brief: { result: "r", verification: "v" } }).success).toBe(false);
		const gone = ["models", "priority", "workers", "reselect", "quota", "trial", "budget", "settings", "propose", "delete-everything"];
		for (const action of gone) expect(tool.parameters.safeParse({ action }).success).toBe(false);
	});

	test("the description fits in 900 characters and names progress, dependencies and the open-run rule", () => {
		expect(tool.description.length).toBeLessThanOrEqual(900);
		expect(tool.description).toContain("progress");
		expect(tool.description).toContain("dependsOn");
		expect(tool.description).not.toContain("brief");
		expect(tool.description).toContain("an open run continues with any user message");
	});

	test("the provider-serialized tool stays under the 4,904-byte review baseline", () => {
		// 4,904 B was the v0.24.0 storm tool as `toolWireSchema` serializes it; only description text was condensed,
		// so the schema and the call-site affordances are unchanged.
		const serialized = JSON.stringify({
			type: "function",
			function: { name: tool.name, description: tool.description, parameters: toolWireSchema(tool as never) },
		});
		expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(4_904);
	});

	test("the schema accepts run fields and strips modes, the retired brief and unknown top-level fields", () => {
		const draft = { result: "r", verification: "v" };
		const parsed = tool.parameters.parse({ action: "run", task: "t", plan: { lanes: [] }, brief: draft, mode: "loop", iterations: 3, minutes: 5, tokenBudget: 10 });
		expect(Object.keys(parsed).sort()).toEqual(["action", "plan", "task"]);
		expect(parsed).not.toHaveProperty("brief");
		expect(parsed).not.toHaveProperty("mode");
		expect(parsed).not.toHaveProperty("until");
		expect(parsed).not.toHaveProperty("while");
		expect(tool.parameters.safeParse({ action: "run", task: "t", mode: "forever" }).success).toBe(true);
		expect(tool.parameters.safeParse({ action: "plan", plan: { lanes: [{ name: "core", kind: "code", progress: "절반" }] } }).success).toBe(true);
		// The schema caps match the domain parser, so an oversized label fails before the action runs.
		const lane = (field: "goal" | "progress" | "isolationReason", length: number) => ({
			action: "plan",
			plan: { lanes: [{ name: "core", kind: "code", [field]: "x".repeat(length) }] },
		});
		expect(tool.parameters.safeParse(lane("goal", MAX_LANE_TEXT)).success).toBe(true);
		expect(tool.parameters.safeParse(lane("goal", MAX_LANE_TEXT + 1)).success).toBe(false);
		expect(tool.parameters.safeParse(lane("progress", MAX_LANE_TEXT + 1)).success).toBe(false);
		expect(tool.parameters.safeParse(lane("isolationReason", MAX_LANE_TEXT)).success).toBe(true);
		expect(tool.parameters.safeParse(lane("isolationReason", MAX_LANE_TEXT + 1)).success).toBe(false);
		const isolated = tool.parameters.parse({ action: "plan", plan: { lanes: [{ name: "probe", kind: "run", isolationReason: "compare parser backends" }] } });
		expect(isolated.plan?.lanes[0]?.isolationReason).toBe("compare parser backends");
		// Required results are bounded and strict: an unknown field never degrades into a weaker result.
		const result = { id: "report", kind: "change", criterion: "report changes", path: "out/report.json", contains: "ok", check: "test" };
		const withResults = (results: unknown) => ({ action: "plan", plan: { lanes: [{ name: "core", kind: "code", results }] } });
		expect(tool.parameters.safeParse(withResults([result])).success).toBe(true);
		expect(tool.parameters.safeParse(withResults([{ ...result, contians: "typo" }])).success).toBe(false);
		expect(tool.parameters.safeParse(withResults([])).success).toBe(false);
		expect(tool.parameters.safeParse(withResults(Array.from({ length: MAX_LANE_RESULTS + 1 }, (_, i) => ({ ...result, id: `r${i}` })))).success).toBe(false);
		expect(tool.parameters.safeParse(withResults([{ ...result, id: "x".repeat(MAX_RESULT_ID + 1) }])).success).toBe(false);
		expect(tool.parameters.safeParse(withResults([{ ...result, id: "has space" }])).success).toBe(false);
		expect(tool.parameters.safeParse(withResults([{ ...result, criterion: "x".repeat(MAX_RESULT_CRITERION + 1) }])).success).toBe(false);
		// Dependencies are strict too: a typo, an empty list or an unknown need never degrades into no prerequisite.
		const withDeps = (dependsOn: unknown) => ({ action: "plan", plan: { lanes: [{ name: "consume", kind: "explore", dependsOn }] } });
		expect(tool.parameters.safeParse(withDeps([{ lane: "produce", need: "result" }])).success).toBe(true);
		expect(tool.parameters.safeParse(withDeps([{ lane: " produce ", need: "integrated" }])).success).toBe(true);
		expect(tool.parameters.safeParse(withDeps([])).success).toBe(false);
		expect(tool.parameters.safeParse(withDeps([{ lane: "produce", need: "done" }])).success).toBe(false);
		expect(tool.parameters.safeParse(withDeps([{ lane: "produce", need: true }])).success).toBe(false);
		expect(tool.parameters.safeParse(withDeps([{ lane: "produce", need: "result", optional: true }])).success).toBe(false);
		expect(tool.parameters.safeParse(withDeps([{ lane: "", need: "result" }])).success).toBe(false);
		expect(tool.parameters.safeParse(withDeps([{ lane: "x".repeat(MAX_LANE_NAME + 1), need: "result" }])).success).toBe(false);
		const many = Array.from({ length: MAX_LANE_DEPENDENCIES + 1 }, (_, i) => ({ lane: `p${i}`, need: "reviewable" }));
		expect(tool.parameters.safeParse(withDeps(many)).success).toBe(false);
	});

	test("the schema accepts the same 60-lane, 600-character-goal, 12-result plan with a 100-file lane that the validator accepts", () => {
		const lane = (i: number) => ({
			name: `lane-${i}`,
			kind: "code" as const,
			...(i === 0 ? { goal: "g".repeat(600) } : {}),
			...(i === 1 ? { files: Array.from({ length: 100 }, (_, j) => `src/module-${j}/file.ts`) } : {}),
			results:
				i === 0
					? Array.from({ length: 12 }, (_, j) => ({ id: `bulk-${j}`, kind: "change" as const, criterion: "the bulk change is in the tree" }))
					: [{ id: `r-${i}`, kind: "change" as const, criterion: "the lane delivered" }],
		});
		const planOf = (n: number) => ({ action: "plan", plan: { lanes: Array.from({ length: n }, (_, i) => lane(i)) } });
		expect(tool.parameters.safeParse(planOf(60)).success).toBe(true);
		expect(tool.parameters.safeParse(planOf(MAX_LANES)).success).toBe(true);
		expect(tool.parameters.safeParse(planOf(MAX_LANES + 1)).success).toBe(false);
		expect(tool.parameters.safeParse({ action: "plan", plan: { lanes: [{ name: "x".repeat(MAX_LANE_NAME + 1), kind: "code" }] } }).success).toBe(false);
		expect(
			tool.parameters.safeParse({ action: "plan", plan: { lanes: [{ name: "core", kind: "code", files: Array.from({ length: MAX_LANE_FILES + 1 }, (_, i) => `f${i}.ts`) }] } }).success,
		).toBe(false);
		expect(tool.parameters.safeParse({ action: "plan", plan: { lanes: [{ name: "core", kind: "code" }], note: "x".repeat(MAX_LANE_TEXT + 1) } }).success).toBe(false);
	});

	test("reports are read tier; a run or a plan is write tier", () => {
		const tier = (args: unknown) => (typeof tool.approval === "function" ? tool.approval(args) : tool.approval);
		expect(tier({ action: "status" })).toBe("read");
		expect(tier({ action: "agents" })).toBe("read");
		expect(tier({ action: "run", task: "x" })).toBe("write");
		expect(tier({ action: "plan" })).toBe("write");
		expect(tier(undefined)).toBe("write");
	});
});

describe("read actions", () => {
	test("status is the host's status text without the quota read, with no dialog and no analysis", async () => {
		for (const opts of [{}, { approved: false }, { config: null }]) {
			const f = fakeHost(opts);
			expect(await run(f, { action: "status" })).toEqual({ outcome: "ok", text: STATUS_TEXT });
			expect(f.statusCalls).toEqual([{ quota: false }]);
			expect(f.prepares()).toBe(0);
			expect(f.selects).toEqual([]);
		}
	});

	test("status hands the director its own plan back, with lanes, goals, results and their states", async () => {
		const plan: RunPlan = {
			submittedAt: "2026-11-27T01:00:00.000Z",
			workers: { implementer: 1, explorer: 1 },
			lanes: [
				{ name: "core", kind: "code", role: "implementer", goal: "make the parser total", files: ["src/a.ts"], progress: "half done", results: [{ id: "core-change", kind: "change", criterion: "src/a.ts carries the change", path: "src/a.ts", contains: "export const total" }] },
				{ name: "scan", kind: "explore", role: "explorer", dependsOn: [{ lane: "core", need: "result" }], results: [{ id: "scan-answer", kind: "answer", criterion: "the scan reports the tree" }] },
			],
		};
		const results = [{ id: "core-change", lane: "core", state: "reviewable" as const }, { id: "scan-answer", lane: "scan", state: "pending" as const, reason: "no attempt yet" }];
		const f = fakeHost();
		const host: StormToolHost = { ...f.host, planView: () => ({ runId: "run-1", plan, results }) };
		const reply = await runStormTool(host, { action: "status" });
		expect(reply.outcome).toBe("ok");
		// The status text stands first and the plan follows it.
		expect(reply.text.startsWith(STATUS_TEXT)).toBe(true);
		for (const piece of ["run-1", "core", "make the parser total", "src/a.ts", "half done", "core-change", "src/a.ts carries the change", "export const total", "검토 가능", "scan-answer", "대기", "no attempt yet", "core(result)"]) {
			expect(reply.text).toContain(piece);
		}
	});

	test("status without a plan in force, or on a host with no plan view, is the status text alone", async () => {
		const f = fakeHost();
		expect(await runStormTool({ ...f.host, planView: () => undefined }, { action: "status" })).toEqual({ outcome: "ok", text: STATUS_TEXT });
		expect(await runStormTool({ ...f.host, planView: () => ({ runId: "run-1" }) }, { action: "status" })).toEqual({ outcome: "ok", text: STATUS_TEXT });
		expect(await runStormTool(f.host, { action: "status" })).toEqual({ outcome: "ok", text: STATUS_TEXT });
	});

	test("agents returns the subagent table and nothing else", async () => {
		const agents = [agentEntry({ id: "Imp1" }), agentEntry({ id: "Full", contextTokens: 250_000 }), agentEntry({ id: "Gone", cleanedAt: NOW })];
		const f = fakeHost({ agents });
		expect(await run(f, { action: "agents" })).toEqual({ outcome: "ok", text: renderAgentRows(agentRows(agents), NOW) });
		expect(f.prepares()).toBe(0);
		expect(f.selects).toEqual([]);
		expect((await run(fakeHost(), { action: "agents" })).outcome).toBe("ok");
		// The table needs no team config.
		expect(await run(fakeHost({ config: null, agents }), { action: "agents" })).toEqual({ outcome: "ok", text: renderAgentRows(agentRows(agents), NOW) });
	});
});

describe("plan", () => {
	const lanes = [coreLane, scanLane];

	test("within bounds applies at once with no dialog", async () => {
		const f = fakeHost({ runActive: true });
		const r = await run(f, { action: "plan", plan: { lanes, workers: { implementer: 2 } } });
		expect(r.outcome).toBe("ok");
		expect(f.selects).toEqual([]);
		expect(f.saved).toEqual([]);
		expect(f.prepares()).toBe(0);
		expect(f.plans).toHaveLength(1);
		expect(f.plans[0]!.workers.implementer).toBe(2);
		expect(f.plans[0]!.lanes.map(l => l.role)).toEqual(["implementer", "explorer"]);
	});

	test("an asynchronous plan application is awaited before the reply claims it applied", async () => {
		const f = fakeHost({ runActive: true });
		let applied = false;
		f.host.runtime.setRunPlan = async plan => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
			f.plans.push(plan);
			applied = true;
			return { ok: true };
		};
		const r = await run(f, { action: "plan", plan: { lanes, workers: { implementer: 2 } } });
		expect(applied).toBe(true);
		expect(r.outcome).toBe("ok");
		expect(r.text).toContain("실행 계획을 적용했습니다");
	});

	test("a fresh plan that omits one lane's results is refused with that lane id before saving", async () => {
		const f = fakeHost({ runActive: true });
		const r = await run(f, { action: "plan", plan: { lanes: [coreLane, { name: "writer", kind: "run" }] } });
		expect(r.outcome).toBe("rejected");
		expect(r.text).toContain("'writer'");
		expect(r.text).toContain("results");
		expect(f.plans).toEqual([]);
		expect(f.saved).toEqual([]);
		expect(f.selects).toEqual([]);
	});

	test("a review-only plan is a gate, not a deliverable, and needs no results", async () => {
		const f = fakeHost({ runActive: true });
		const r = await run(f, { action: "plan", plan: { lanes: [{ name: "gate", kind: "review" }] } });
		expect(r.outcome).toBe("ok");
		expect(f.plans).toHaveLength(1);
		expect(f.plans[0]!.lanes[0]).not.toHaveProperty("results");
	});

	test("lane progress is status carried through the plan, not a new lane identity", async () => {
		const f = fakeHost({ runActive: true });
		const r = await run(f, { action: "plan", plan: { lanes: [{ ...coreLane, goal: "ship it", progress: "절반" }] } });
		expect(r.outcome).toBe("ok");
		expect(f.plans[0]!.lanes[0]).toMatchObject({ name: "core", kind: "code", goal: "ship it", progress: "절반" });
	});

	test("required results are carried and normalized; the plan alone proves none of them", async () => {
		const f = fakeHost({ runActive: true });
		const results = [
			{ id: "report-json", kind: "change" as const, criterion: "  report.json changes  ", path: "out/report.json", contains: "  ok  " },
			{ id: "probe", kind: "artifact" as const, criterion: "patch exists", path: "patches/a.patch" },
		];
		const r = await run(f, { action: "plan", plan: { lanes: [{ name: "core", kind: "code", results }] } });
		expect(r.outcome).toBe("ok");
		expect(f.plans[0]!.lanes[0]!.results).toEqual([
			{ id: "report-json", kind: "change", criterion: "report.json changes", path: "out/report.json", contains: "  ok  " },
			{ id: "probe", kind: "artifact", criterion: "patch exists", path: "patches/a.patch" },
		]);
	});

	test("a results contract that cannot be observed is refused before the plan applies", async () => {
		const f = fakeHost({ runActive: true });
		const bad = async (results: unknown) => run(f, { action: "plan", plan: { lanes: [{ name: "core", kind: "code", results } as never] } });
		expect((await bad([{ id: "x", kind: "change", criterion: "changed", path: "../escape.ts" }])).outcome).toBe("rejected");
		expect((await bad([{ id: "x", kind: "answer", criterion: "answered", contains: "yes", check: "test" }])).outcome).toBe("rejected");
		expect((await bad([{ id: "x", kind: "change", criterion: "changed", path: "a.ts", check: "bun test" }])).outcome).toBe("rejected");
		expect(f.plans).toEqual([]);
		expect(f.selects).toEqual([]);
		// A pathless change is allowed as a qualitative obligation, not as an automatic pass.
		expect((await bad([{ id: "x", kind: "change", criterion: "changed" }])).outcome).toBe("ok");
		expect(f.plans[0]!.lanes[0]!.results).toEqual([{ id: "x", kind: "change", criterion: "changed" }]);
		const checked = { ...structuredClone(base), requiredChecks: [{ name: "test", argv: ["bun", "test"] }] };
		const g = fakeHost({ config: checked, runActive: true });
		const ok = await run(g, { action: "plan", plan: { lanes: [{ name: "core", kind: "code", results: [{ id: "x", kind: "change", criterion: "changed", path: "a.ts", check: "test" }] }] } });
		expect(ok.outcome).toBe("ok");
		expect(g.plans[0]!.lanes[0]!.results![0]!.check).toBe("test");
	});

	test("a pathless change over a directory of the target is refused at submission, before the plan applies", async () => {
		const root = await mkdtemp(join(tmpdir(), "storm-tool-plan-"));
		try {
			await mkdir(join(root, "src", "plan"), { recursive: true });
			const f = fakeHost({ runActive: true });
			const load = f.host.loadState;
			f.host.loadState = async () => {
				const state = await load();
				return { ...state, repo: { ...state.repo, root } };
			};
			const results = [{ id: "x", kind: "change" as const, criterion: "changed" }];
			const r = await run(f, { action: "plan", plan: { lanes: [{ name: "core", kind: "code", files: ["src/plan"], results }] } });
			expect(r.outcome).toBe("rejected");
			expect(r.text).toContain("plan.lanes[0].files[0]: 디렉터리입니다('src/plan')");
			expect(f.plans).toEqual([]);
			expect((await run(f, { action: "plan", plan: { lanes: [{ name: "core", kind: "code", files: ["src/plan/validate.ts"], results }] } })).outcome).toBe("ok");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("selective isolation persists on its lane and adds one display line only for that exception", async () => {
		const f = fakeHost({ runActive: true });
		const r = await run(f, {
			action: "plan",
			plan: {
				lanes: [coreLane, probeLane],
			},
		});
		expect(r.outcome).toBe("ok");
		expect(f.plans[0]!.lanes[0]).not.toHaveProperty("isolationReason");
		expect(f.plans[0]!.lanes[1]!.isolationReason).toBe("compare parser backends");
		const lines = r.text.split("\n").filter((line) => line.startsWith("- 격리("));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("probe");
		expect(lines[0]).toContain("compare parser backends");

		const shared = fakeHost({ runActive: true });
		const plain = await run(shared, { action: "plan", plan: { lanes } });
		expect(plain.text).not.toContain("- 격리(");
		expect(shared.plans[0]!.lanes.every((lane) => lane.isolationReason === undefined)).toBe(true);
	});

	test("a checked-only plan still shows the isolation exception once", async () => {
		const f = fakeHost();
		const r = await run(f, { action: "plan", plan: { lanes: [probeLane] } });
		expect(r.outcome).toBe("ok");
		expect(f.plans).toEqual([]);
		expect(r.text).toContain("검증만 했습니다");
		expect(r.text.split("\n").filter((line) => line.startsWith("- 격리("))).toHaveLength(1);
	});

	test("a final review lane cannot request selective isolation", async () => {
		const f = fakeHost({ runActive: true });
		const r = await run(f, { action: "plan", plan: { lanes: [{ name: "check", kind: "review", isolationReason: "independent experiment" }] } });
		expect(r.outcome).toBe("rejected");
		expect(r.text).toContain("통합 트리");
		expect(f.plans).toEqual([]);
		expect(f.selects).toEqual([]);
	});

	test("a plan with dependencies applies them and shows every edge to the director", async () => {
		const f = fakeHost({ runActive: true });
		const r = await run(f, {
			action: "plan",
			plan: {
				lanes: [
					{ name: "produce", kind: "code", results: [{ id: "p", kind: "change", criterion: "a.ts changes", path: "a.ts" }] },
					{ ...scanLane, name: "consume", dependsOn: [{ lane: "produce", need: "result" }] },
				],
			},
		});
		expect(r.outcome).toBe("ok");
		expect(r.text).toContain("- 선행: consume ← produce(result)");
		expect(f.plans[0]!.lanes[1]!.dependsOn).toEqual([{ lane: "produce", need: "result" }]);
	});

	test("an invalid dependency rejects before any dialog, save or applied plan", async () => {
		const f = fakeHost({ runActive: true });
		const r = await run(f, {
			action: "plan",
			plan: { lanes: [{ ...coreLane, dependsOn: [{ lane: "gone", need: "result" }] }], workers: { implementer: 5 } },
		});
		expect(r.outcome).toBe("rejected");
		expect(r.text).toContain("없는 레인");
		expect(f.selects).toEqual([]);
		expect(f.plans).toEqual([]);
		expect(f.saved).toEqual([]);
	});

	test("a replan conflict is refused before the bounds check or any dialog", async () => {
		const f = fakeHost({ runActive: true });
		const host: StormToolHost = {
			...f.host,
			runtime: {
				...f.host.runtime,
				replanConflict: plan => `계획 레인 '${plan.lanes[0]!.name}'의 goal 항목이 바뀌었습니다.`,
			},
		};
		const r = await run({ host }, { action: "plan", plan: { lanes: [{ ...coreLane, goal: "new" }], workers: { implementer: 5 } } });
		expect(r).toEqual({ outcome: "rejected", text: "계획을 적용하지 않았습니다. 계획 레인 'core'의 goal 항목이 바뀌었습니다." });
		expect(f.selects).toEqual([]);
		expect(f.saved).toEqual([]);
		expect(f.plans).toEqual([]);
	});

	test("errors and a missing team reject without a dialog", async () => {
		const f = fakeHost({ runActive: true });
		expect((await run(f, { action: "plan", plan: { lanes: [], workers: {} } })).outcome).toBe("rejected");
		expect((await run(f, { action: "plan" })).outcome).toBe("rejected");
		expect(f.plans).toEqual([]);
		expect(f.selects).toEqual([]);
		expect((await run(fakeHost({ config: null }), { action: "plan", plan: { lanes } })).outcome).toBe("rejected");
	});

	test("an unapproved config still refuses an out-of-bounds plan on its merits, with nothing asked or saved", async () => {
		const f = fakeHost({ approved: false, runActive: true });
		const before = { state: await f.host.loadState(), bytes: JSON.stringify(f.config()), plans: structuredClone(f.plans), runs: structuredClone(f.runs) };
		const r = await run(f, { action: "plan", plan: { lanes: [coreLane], workers: { implementer: 9 } } });
		expect(r.outcome).toBe("rejected");
		expect(r.text).not.toBe(NEEDS_APPROVAL);
		expect(r.text).toContain("워커 9개 사용");
		expect(r.text).toContain("승인된 최대 3개");
		await expectNoPlanMutation(f, before);
	});

	test("workers past max: refused with the exact role, used count and approved max; a valid follow-on still applies", async () => {
		const f = fakeHost({ runActive: true });
		const before = { state: await f.host.loadState(), bytes: JSON.stringify(f.config()), plans: structuredClone(f.plans), runs: structuredClone(f.runs) };
		const asked = { action: "plan" as const, plan: { lanes, workers: { implementer: 5 } } };
		const r = await run(f, asked);
		expect(r.outcome).toBe("rejected");
		expect(r.text).toContain("구현(implementer)");
		expect(r.text).toContain("워커 5개 사용");
		expect(r.text).toContain("승인된 최대 3개");
		expect(r.text).toContain("순차 실행");
		expect(r.text).toContain("/storm");
		await expectNoPlanMutation(f, before);

		// The same rejected call stays noninteractive and changes nothing.
		expect(await run(f, asked)).toEqual(r);
		await expectNoPlanMutation(f, before);

		// A plan that fits the approved team continues normally.
		const ok = await run(f, { action: "plan", plan: { lanes, workers: { implementer: 3 } } });
		expect(ok.outcome).toBe("ok");
		expect(f.plans).toHaveLength(1);
		expect(f.plans[0]!.workers.implementer).toBe(3);
	});

	test("a disabled role: refused without adding or remapping it; a plan with approved roles continues", async () => {
		const cfg = structuredClone(base);
		delete cfg.roles.reviewer;
		cfg.disabledRoles = ["reviewer"];
		const f = fakeHost({ config: cfg, runActive: true });
		const before = { state: await f.host.loadState(), bytes: JSON.stringify(f.config()), plans: structuredClone(f.plans), runs: structuredClone(f.runs) };
		const r = await run(f, { action: "plan", plan: { lanes: [...lanes, { name: "check", kind: "review", role: "reviewer" }] } });
		expect(r.outcome).toBe("rejected");
		expect(r.text).toContain("리뷰(reviewer)");
		expect(r.text).toContain("사용 안 함으로 설정된 역할");
		expect(r.text).toContain("/storm");
		await expectNoPlanMutation(f, before);
		expect(f.config()?.disabledRoles).toEqual(["reviewer"]);

		const ok = await run(f, { action: "plan", plan: { lanes } });
		expect(ok.outcome).toBe("ok");
		expect(f.plans[0]!.lanes.map(l => l.role)).toEqual(["implementer", "explorer"]);
	});

	test("a rejected replan leaves the plan in force; the next fitting plan still applies", async () => {
		const f = fakeHost({ runActive: true });
		expect((await run(f, { action: "plan", plan: { lanes: [coreLane] } })).outcome).toBe("ok");
		const before = { state: await f.host.loadState(), bytes: JSON.stringify(f.config()), plans: structuredClone(f.plans), runs: structuredClone(f.runs) };
		const r = await run(f, { action: "plan", plan: { lanes: [{ ...coreLane, progress: "절반" }], workers: { implementer: 5 } } });
		expect(r.outcome).toBe("rejected");
		await expectNoPlanMutation(f, before);
		expect(f.plans[0]!.lanes[0]).not.toHaveProperty("progress");

		const ok = await run(f, { action: "plan", plan: { lanes: [{ ...coreLane, progress: "절반" }] } });
		expect(ok.outcome).toBe("ok");
		expect(f.plans).toHaveLength(2);
		expect(f.plans[1]!.lanes[0]!.progress).toBe("절반");
	});

	test("no active run: an out-of-bounds plan is refused and a fitting plan is checked, not stored or saved", async () => {
		const f = fakeHost();
		const before = { state: await f.host.loadState(), bytes: JSON.stringify(f.config()), plans: structuredClone(f.plans), runs: structuredClone(f.runs) };
		expect((await run(f, { action: "plan", plan: { lanes, workers: { implementer: 5 } } })).outcome).toBe("rejected");
		await expectNoPlanMutation(f, before);

		const checked = await run(f, { action: "plan", plan: { lanes } });
		expect(checked.outcome).toBe("ok");
		expect(checked.text).toContain("검증만 했습니다");
		expect(f.plans).toEqual([]);
		expect(f.saved).toEqual([]);
		expect(f.selects).toEqual([]);
	});

	test("explicit /storm settings still approves and saves after a plan refusal", async () => {
		const f = fakeHost({ runActive: true, answers: [APPROVE] });
		const refused = await run(f, { action: "plan", plan: { lanes, workers: { implementer: 5 } } });
		expect(refused.outcome).toBe("rejected");
		const changed = await runChange(f.host, { action: "settings", docs: false });
		expect(changed.outcome).toBe("approved");
		expect(f.saved).toHaveLength(1);
		expect(f.saved[0]!.config.docs).toBe(false);
		expect(f.plans).toEqual([]);
	});
});

describe("run", () => {
	test("a run is queued with only the task by default", async () => {
		const f = fakeHost();
		const r = await run(f, { action: "run", task: "  fix the login bug " });
		expect(r.outcome).toBe("queued");
		expect(r.text).toContain("run-1");
		expect(f.runs).toEqual([{ task: "fix the login bug" }]);
	});

	test("an empty task is rejected, and a refused run passes its reason back", async () => {
		const f = fakeHost();
		const bad: StormToolInput[] = [
			{ action: "run", task: "   " },
			{ action: "run" },
		];
		for (const params of bad) expect((await run(f, params)).outcome).toBe("rejected");
		expect(f.runs).toEqual([]);
		const g = fakeHost({ run: { ok: false, reason: "refusal-reason" } });
		expect(await run(g, { action: "run", task: "x" })).toEqual({ outcome: "rejected", text: "refusal-reason" });
	});

	test("an open run: no second run is queued, and the request is pointed at that run without a command", async () => {
		const f = fakeHost();
		const host: StormToolHost = { ...f.host, runtime: { ...f.host.runtime, runActive: () => true, activeRunId: () => "run-open" } };
		const r = await run({ host }, { action: "run", task: "새 일" });
		expect(r.outcome).toBe("rejected");
		expect(r.text).toContain("run-open");
		expect(r.text).toContain("새 실행을 예약하지 않았습니다");
		expect(r.text).not.toContain("/storm");
		expect(f.runs).toEqual([]);
	});

	test("a draining run: run says it is ending, before any queueing", async () => {
		const f = fakeHost();
		const host: StormToolHost = {
			...f.host,
			runtime: { ...f.host.runtime, runActive: () => true, activeRunId: () => "run-open", runEnding: () => true },
		};
		expect(await run({ host }, { action: "run", task: "새 일" })).toEqual({
			outcome: "rejected",
			text: "Storm 실행(run-open)이 끝나는 중입니다. 닫힌 뒤 다시 요청하세요.",
		});
		expect(f.runs).toEqual([]);
	});
});

describe("automatic delegation", () => {
	const SPOKE_AT = 1_700_000_000_000;
	interface AutoStart {
		spec: RunSpec;
		plan: RunPlan;
		hash: string | undefined;
		turnStartedAt: number | undefined;
	}

	function autoHost(opts: { task?: string; turnStartedAt?: number | null; active?: boolean; start?: RunRequestResult } = {}) {
		const f = fakeHost({ ...(opts.active !== undefined ? { runActive: opts.active } : {}) });
		const starts: AutoStart[] = [];
		// `null`: the host reported the prompt but no time for it.
		const startedAt = opts.turnStartedAt === undefined ? SPOKE_AT : (opts.turnStartedAt ?? undefined);
		const host: StormToolHost = {
			...f.host,
			auto: () => ({
				enabled: true,
				...(opts.task !== undefined ? { task: opts.task } : {}),
				...(opts.task !== undefined && startedAt !== undefined ? { turnStartedAt: startedAt } : {}),
			}),
			runtime: {
				...f.host.runtime,
				runActive: () => opts.active ?? false,
				startWithPlan: async (spec: RunSpec, plan: RunPlan, hash?: string, turnStartedAt?: number) => {
					starts.push({ spec, plan, hash, turnStartedAt });
					return opts.start ?? { ok: true, runId: "run-auto" };
				},
			},
		};
		return { f, host, starts };
	}

	test("run is refused: the first plan is the only way into a run", async () => {
		const { f, host, starts } = autoHost({ task: "fix it" });
		const r = await run({ host }, { action: "run", task: "fix it" });
		expect(r.outcome).toBe("rejected");
		expect(r.text).toContain("plan");
		expect(f.runs).toEqual([]);
		expect(starts).toEqual([]);
	});

	test("a plan opens the run with this turn's request and the validated plan already bound", async () => {
		const { f, host, starts } = autoHost({ task: "  fix the login bug " });
		const r = await run({ host }, { action: "plan", plan: { lanes: [coreLane] } });
		expect(r.outcome).toBe("ok");
		expect(r.text).toContain("run-auto");
		expect(starts).toHaveLength(1);
		expect(starts[0]!.spec).toEqual({ task: "fix the login bug" });
		expect(starts[0]!.turnStartedAt).toBe(SPOKE_AT);
		expect(starts[0]!.hash).toMatch(/^jcs-sha256:/);
		expect(starts[0]!.plan).toMatchObject({ lanes: [{ name: "core", kind: "code", role: "implementer" }], workers: { implementer: 1 } });
		expect(f.plans).toEqual([]);
	});

	test("an out-of-bounds first plan is refused before startWithPlan; a fitting plan then starts", async () => {
		const { f, host, starts } = autoHost({ task: "fix it" });
		const before = { state: await f.host.loadState(), bytes: JSON.stringify(f.config()), plans: structuredClone(f.plans), runs: structuredClone(f.runs) };
		const r = await run({ host }, { action: "plan", plan: { lanes: [coreLane], workers: { implementer: 5 } } });
		expect(r.outcome).toBe("rejected");
		expect(r.text).toContain("구현(implementer)");
		expect(r.text).toContain("워커 5개 사용");
		expect(r.text).toContain("승인된 최대 3개");
		expect(starts).toEqual([]);
		await expectNoPlanMutation(f, before);

		const ok = await run({ host }, { action: "plan", plan: { lanes: [coreLane] } });
		expect(ok.outcome).toBe("ok");
		expect(starts).toHaveLength(1);
		expect(starts[0]!.plan.workers.implementer).toBe(1);
	});

	test("without a captured user request it refuses instead of writing a plan", async () => {
		const { f, host, starts } = autoHost();
		const r = await run({ host }, { action: "plan", plan: { lanes: [coreLane] } });
		expect(r.outcome).toBe("rejected");
		expect(r.text).toContain("사용자 요청");
		expect(starts).toEqual([]);
		expect(f.plans).toEqual([]);
	});

	test("a prompt with no time for the same-turn rule opens nothing", async () => {
		const { f, host, starts } = autoHost({ task: "fix it", turnStartedAt: null });
		const r = await run({ host }, { action: "plan", plan: { lanes: [coreLane] } });
		expect(r.outcome).toBe("rejected");
		expect(r.text).toContain("시각");
		expect(starts).toEqual([]);
		expect(f.plans).toEqual([]);
	});

	test("an automatic start refusal is passed back unchanged", async () => {
		const { host, starts } = autoHost({ task: "fix it", start: { ok: false, reason: "team approval is stale" } });
		const r = await run({ host }, { action: "plan", plan: { lanes: [coreLane] } });
		expect(r).toEqual({ outcome: "rejected", text: "team approval is stale" });
		expect(starts).toHaveLength(1);
	});

	test("an active run keeps the existing setRunPlan path, not a second start", async () => {
		const { f, host, starts } = autoHost({ task: "fix it", active: true });
		const r = await run({ host }, { action: "plan", plan: { lanes: [coreLane] } });
		expect(r.outcome).toBe("ok");
		expect(f.plans).toHaveLength(1);
		expect(starts).toEqual([]);
	});
});

describe("continue: the director continues an interrupted run", () => {
	const carried = { mode: "carry", from: "run-20261126-073428-48cc", ended: "라운드 한도", kept: 2, reopened: 3, blocked: 1, open: ["Build", "Pin"] } as const;
	const SPOKE_AT = 1_700_000_000_000;

	function continueHost(
		opts: { enabled?: boolean; task?: string; turnStartedAt?: number | null; active?: boolean; ending?: boolean; plan?: RunPlan; result?: RunRequestResult; withoutStart?: boolean } = {},
	) {
		const f = fakeHost();
		const said: Array<string | undefined> = [];
		const turns: number[] = [];
		const starts: RunSpec[] = [];
		// `null`: the host recorded no start time for the turn.
		const startedAt = opts.turnStartedAt === undefined ? SPOKE_AT : (opts.turnStartedAt ?? undefined);
		const host: StormToolHost = {
			...f.host,
			...(opts.plan === undefined ? {} : { planView: () => ({ runId: "run-open", plan: opts.plan }) }),
			auto: () => ({
				enabled: opts.enabled ?? true,
				...(opts.task !== undefined ? { task: opts.task } : {}),
				...(opts.task !== undefined && startedAt !== undefined ? { turnStartedAt: startedAt } : {}),
			}),
			runtime: {
				...f.host.runtime,
				runActive: () => opts.active ?? false,
				activeRunId: () => (opts.active === true ? "run-open" : undefined),
				runEnding: () => opts.ending === true,
				startWithPlan: async (spec: RunSpec) => {
					starts.push(spec);
					return { ok: true, runId: "run-auto" };
				},
				...(opts.withoutStart === true
					? {}
					: {
							continueRun: async (text: string | undefined, turnStartedAt: number) => {
								said.push(text);
								turns.push(turnStartedAt);
								return opts.result ?? { ok: true, runId: "run-next", continued: carried };
							},
						}),
			},
		};
		return { f, host, said, starts, turns };
	}

	test("the action is a write, so the host's approval applies to it as to a plan", () => {
		const tool = createStormTool(zod, () => fakeHost().host);
		expect((tool.approval as (args: unknown) => string)({ action: "continue" })).toBe("write");
		expect((tool.approval as (args: unknown) => string)({ action: "status" })).toBe("read");
		expect(tool.parameters.safeParse({ action: "continue" }).success).toBe(true);
	});

	test("automatic delegation, no run active, this turn's user prompt: it continues with that prompt and reports what was carried", async () => {
		const { host, said, starts, turns } = continueHost({ task: "이어서 해줘" });
		const r = await run({ host }, { action: "continue" });
		expect(r.outcome).toBe("ok");
		expect(said).toEqual(["이어서 해줘"]);
		// A continuation is not a plan: it opens nothing through the plan's start.
		expect(starts).toEqual([]);
		expect(r.text).toContain("run-next");
		expect(r.text).toContain(carried.from);
		for (const lane of carried.open) expect(r.text).toContain(lane);
		expect(r.text).toContain(`이어받은 결과 ${carried.kept}개`);
		expect(r.text).toContain(`다시 할 결과 ${carried.reopened}개`);
		expect(r.text).toContain(`막힌 결과 ${carried.blocked}개`);
		expect(r.text.length).toBeLessThan(480);
		// The director is told why the run stopped, in the words the user's status uses: a limit is not a crash.
		expect(r.text).toContain(carried.ended);
		// The start gets the time the user's message began this turn: that is what the stop is compared with.
		expect(turns).toEqual([SPOKE_AT]);
	});

	test("a host that recorded no start time for the turn cannot show the user spoke after the stop: nothing starts", async () => {
		const { host, said, turns } = continueHost({ task: "이어서 해줘", turnStartedAt: null });
		const r = await run({ host }, { action: "continue" });
		expect(r.outcome).toBe("rejected");
		expect(said).toEqual([]);
		expect(turns).toEqual([]);
	});

	test("the controller's refusal for a run that stopped in this turn is passed on as it is", async () => {
		const { host } = continueHost({ task: "이어서 해줘", result: { ok: false, reason: CONTINUE_SAME_TURN } });
		const r = await run({ host }, { action: "continue" });
		expect(r).toEqual({ outcome: "rejected", text: CONTINUE_SAME_TURN });
	});

	test("delegation set to manual: nothing starts, and the answer says where the user can continue", async () => {
		const { host, said } = continueHost({ enabled: false, task: "이어서 해줘" });
		const r = await run({ host }, { action: "continue" });
		expect(r.outcome).toBe("rejected");
		expect(said).toEqual([]);
		expect(r.text).toContain("/storm");
		// A host that offers no automatic state at all behaves as manual.
		const bare = fakeHost();
		expect((await run(bare, { action: "continue" })).outcome).toBe("rejected");
	});

	test("an open run is answered as guidance, before the manual-delegation check, and starts nothing", async () => {
		const plan: RunPlan = {
			submittedAt: "2026-11-27T01:00:00.000Z",
			workers: { implementer: 1 },
			lanes: [
				{ name: "core", kind: "code", role: "implementer", results: [{ id: "core-change", kind: "change", criterion: "src/a.ts carries the change", path: "src/a.ts" }] },
			],
		};
		const active = continueHost({ task: "이어서 해줘", active: true, plan });
		const r = await run({ host: active.host }, { action: "continue" });
		expect(r.outcome).toBe("ok");
		expect(active.said).toEqual([]);
		expect(active.starts).toEqual([]);
		expect(r.text).toContain("run-open");
		expect(r.text).toContain("그대로 이어집니다");
		// The plan in force follows the guidance, as `/storm status` shows it.
		expect(r.text).toContain("이 실행(run-open)의 계획");
		// Automatic delegation off does not change the answer: the run is simply open.
		const manual = continueHost({ enabled: false, task: "이어서 해줘", active: true });
		const m = await run({ host: manual.host }, { action: "continue" });
		expect(m.outcome).toBe("ok");
		expect(manual.said).toEqual([]);
		expect(m.text).toContain("그대로 이어집니다");
	});

	test("a draining run is not claimed to continue", async () => {
		const ending = continueHost({ task: "이어서 해줘", active: true, ending: true });
		const r = await run({ host: ending.host }, { action: "continue" });
		expect(r).toEqual({ outcome: "rejected", text: "Storm 실행(run-open)이 끝나는 중입니다. 닫힌 뒤 다시 요청하세요." });
		expect(ending.said).toEqual([]);
	});

	test("a turn that is not the user's own message starts nothing", async () => {
		for (const task of [undefined, "", "   \n"]) {
			const noTurn = continueHost(task === undefined ? {} : { task });
			const r = await run({ host: noTurn.host }, { action: "continue" });
			expect(r.outcome).toBe("rejected");
			expect(noTurn.said).toEqual([]);
		}
	});

	test("the start's refusal comes back unchanged, and a host without a continue door refuses", async () => {
		const refused = continueHost({ task: "계속", result: { ok: false, reason: "no candidate" } });
		expect(await run({ host: refused.host }, { action: "continue" })).toEqual({ outcome: "rejected", text: "no candidate" });
		expect(refused.said).toEqual(["계속"]);
		const bare = continueHost({ task: "계속", withoutStart: true });
		const r = await run({ host: bare.host }, { action: "continue" });
		expect(r.outcome).toBe("rejected");
		expect(r.text).toContain("/storm");
	});

	test("the tool description names the action and stays within its budget", () => {
		const tool = createStormTool(zod, () => fakeHost().host);
		expect(tool.description).toContain("continue");
		expect(tool.description.length).toBeLessThanOrEqual(900);
	});

	test("the description says what status returns and gives no instruction a guarantee does not need", () => {
		const tool = createStormTool(zod, () => fakeHost().host);
		expect(tool.description).toContain("this run's plan");
		// These once told the model how to work; no rule behind them.
		expect(tool.description).not.toContain("Skip trivial");
		expect(tool.description).not.toContain("not new work");
		expect(tool.description).not.toContain("before work");
	});
});
