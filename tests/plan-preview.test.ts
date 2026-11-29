/** O4: `storm plan` while omp's plan mode is on previews what Storm would run and starts nothing. */
import { describe, expect, test } from "bun:test";
import { validatePlan } from "../src/plan/validate.ts";
import type { PreflightReport } from "../src/report/preflight.ts";
import type { AutoDelegationState, StormToolHost } from "../src/tool/host.ts";
import {
	PLAN_PREVIEW_HEAD,
	PLAN_PREVIEW_NEXT_AUTO,
	PLAN_PREVIEW_NEXT_MANUAL,
	PLAN_PREVIEW_NEXT_RUN,
	PLAN_PREVIEW_TOGETHER,
	runStormTool,
} from "../src/tool/storm-tool.ts";
import type { PlanRequest, RunPlan } from "../src/types.ts";
import { fakeHost, NOW } from "./fake-host.ts";
import { TEAM } from "./support.ts";

const plan: PlanRequest = {
	lanes: [
		{ name: "core", kind: "code", files: ["src/a.ts"], results: [{ id: "core-change", kind: "change", criterion: "src/a.ts exports the parser", path: "src/a.ts" }] },
		{ name: "scan", kind: "explore", results: [{ id: "scan-answer", kind: "answer", criterion: "the scan reports what the tree contains" }] },
	],
};

/** A host with automatic delegation on and a live user turn: outside plan mode a plan here opens a run. */
function autoHost(planMode: boolean | undefined) {
	const f = fakeHost();
	const starts: RunPlan[] = [];
	const host: StormToolHost = {
		...f.host,
		auto: () => ({ enabled: true, task: "parse the files", turnStartedAt: NOW }) as AutoDelegationState,
		runtime: {
			...f.host.runtime,
			runActive: () => false,
			startWithPlan: async (_spec, started) => {
				starts.push(started);
				return { ok: true, runId: "run-auto" };
			},
		},
		...(planMode === undefined ? {} : { planMode: () => planMode }),
	};
	return { f, host, starts };
}

describe("plan preview in omp plan mode", () => {
	test("opens no run, puts no plan in force and queues nothing, even under automatic delegation", async () => {
		const { f, host, starts } = autoHost(true);
		const reply = await runStormTool(host, { action: "plan", plan });
		expect(reply.outcome).toBe("ok");
		expect(reply.text.split("\n")[0]).toBe(PLAN_PREVIEW_HEAD);
		expect(starts).toEqual([]);
		expect(f.plans).toEqual([]);
		expect(f.runs).toEqual([]);
		expect(f.saved).toEqual([]);
	});

	test("with a run active it does not replace the plan in force", async () => {
		const f = fakeHost({ runActive: true });
		const reply = await runStormTool({ ...f.host, planMode: () => true }, { action: "plan", plan });
		expect(reply.text).toContain(PLAN_PREVIEW_HEAD);
		expect(f.plans).toEqual([]);
	});

	test("lists exactly the lanes and results the validator accepted, with the role models", async () => {
		const { host } = autoHost(true);
		const accepted = validatePlan(structuredClone(TEAM), plan, NOW).plan!;
		const text = (await runStormTool(host, { action: "plan", plan })).text;
		for (const lane of accepted.lanes) {
			expect(text).toContain(`- ${lane.name} (${lane.kind}`);
			for (const result of lane.results ?? []) expect(text).toContain(`${result.id} (${result.kind})`);
			for (const model of TEAM.roles[lane.role]?.models ?? []) expect(text).toContain(model);
		}
		// A preview has no record yet: no result claims a state.
		expect(text).not.toContain("아직 기록 없음");
		expect(text).toContain(PLAN_PREVIEW_TOGETHER);
	});

	test("a plan the validator refuses is refused the same way, not previewed", async () => {
		const { host } = autoHost(true);
		const bad = { lanes: [{ name: "writer", kind: "run" as const }] };
		const reply = await runStormTool(host, { action: "plan", plan: bad });
		expect(reply.outcome).toBe("rejected");
		expect(reply.text).not.toContain(PLAN_PREVIEW_HEAD);
	});

	test("shows the start checks' blockers with their commands and only those", async () => {
		const { host } = autoHost(true);
		const report: PreflightReport = {
			blocked: 2,
			items: [
				{ key: "approval", status: "blocked", label: "팀 승인 필요", command: "/storm" },
				{ key: "credentials", status: "ok", label: "모델 인증 확인됨" },
				// The mode the preview runs in: the reason nothing starts, never a blocker it lists.
				{ key: "mode", status: "blocked", label: "omp 모드", detail: "계획 모드가 켜져 있음", mode: "plan" },
			],
		};
		const text = (await runStormTool({ ...host, preflight: () => report }, { action: "plan", plan })).text;
		expect(text).toContain("- 막힘: 팀 승인 필요 (/storm)");
		expect(text).not.toContain("모델 인증 확인됨");
		expect(text).not.toContain("omp 모드");
	});

	test("the line after the head says what this session's state leads to, not a run that will not open", async () => {
		const second = async (host: StormToolHost) => (await runStormTool(host, { action: "plan", plan })).text.split("\n")[1];
		expect(await second(autoHost(true).host)).toBe(PLAN_PREVIEW_NEXT_AUTO);
		// Automatic delegation off and no run: storm plan alone only validates, so the user's /storm is the way in.
		const manual = fakeHost();
		expect(await second({ ...manual.host, planMode: () => true, runtime: { ...manual.host.runtime, runActive: () => false } })).toBe(PLAN_PREVIEW_NEXT_MANUAL);
		// A run of this session is active: the plan would replace that run's plan, no run opens.
		const { host } = autoHost(true);
		expect(await second({ ...host, runtime: { ...host.runtime, runActive: () => true } })).toBe(PLAN_PREVIEW_NEXT_RUN);
	});
});

describe("plan preview: isolated lanes", () => {
	const isolatedPlan: PlanRequest = {
		lanes: [
			{
				name: "probe",
				kind: "code",
				files: ["src/b.ts"],
				isolationReason: "compare parser backends",
				results: [{ id: "probe-change", kind: "change", criterion: "src/b.ts holds the second backend", path: "src/b.ts" }],
			},
		],
	};
	/** omp's defaults: isolation on, results applied to the parent tree; a shared team's report only notes these. */
	const sharedReport: PreflightReport = {
		blocked: 0,
		items: [
			{ key: "task.isolation.enabled", status: "ok", label: "격리 켜기 (task.isolation.enabled)", detail: "켜짐" },
			{ key: "task.isolation.apply", status: "notice", label: "격리 결과 자동 적용 끄기 (task.isolation.apply)", detail: "켜짐", command: "omp config set task.isolation.apply false" },
		],
	};
	const preview = async (extra: Partial<StormToolHost>) => (await runStormTool({ ...autoHost(true).host, ...extra }, { action: "plan", plan: isolatedPlan })).text;

	test("apply=true is a blocker of this plan, with its command, and the isolation line reports apply", async () => {
		const text = await preview({ isolation: () => ({ enabled: true, apply: true }), preflight: () => sharedReport });
		expect(text).not.toContain("막힘 없음");
		expect(text).toContain("- 막힘: 격리 결과 자동 적용 끄기 (task.isolation.apply) — 켜짐 (omp config set task.isolation.apply false)");
		expect(text).toContain("enabled true, apply true");
	});

	test("without a report the spawn's own refusal is the blocker", async () => {
		const text = await preview({ isolation: () => ({ enabled: true, apply: true }) });
		expect(text).not.toContain("막힘 없음");
		expect(text).toContain("- 막힘: 격리 레인 1개(probe)");
		expect(text).toContain("task.isolation.apply=true");
	});

	test("an unread apply is treated as on, like the spawn does", async () => {
		const text = await preview({ isolationEnabled: () => true });
		expect(text).toContain("apply 확인하지 못함");
		expect(text).toContain("- 막힘: 격리 레인 1개(probe)");
	});

	test("with enabled=true and apply=false nothing blocks", async () => {
		const ok: PreflightReport = { blocked: 0, items: sharedReport.items.map(item => ({ ...item, status: "ok" as const })) };
		const text = await preview({ isolation: () => ({ enabled: true, apply: false }), preflight: () => ok });
		expect(text).toContain("시작 전 점검:\n- 막힘 없음.");
	});
});

describe("plan outside plan mode is unchanged", () => {
	for (const planMode of [false, undefined]) {
		test(`planMode ${String(planMode)}: automatic delegation opens the run with the plan`, async () => {
			const { host, starts } = autoHost(planMode);
			const reply = await runStormTool(host, { action: "plan", plan });
			expect(reply.outcome).toBe("ok");
			expect(reply.text).not.toContain(PLAN_PREVIEW_HEAD);
			expect(starts).toHaveLength(1);
			expect(starts[0]!.lanes.map(lane => lane.name)).toEqual(["core", "scan"]);
		});
	}

	test("a manual session with a run active puts the plan in force", async () => {
		const f = fakeHost({ runActive: true });
		const reply = await runStormTool({ ...f.host, planMode: () => false }, { action: "plan", plan });
		expect(reply.text).toContain("실행 계획을 적용했습니다");
		expect(f.plans).toHaveLength(1);
	});
});
