/**
 * 0.32 easier start: the preflight report agrees with the refusals it previews (O1), the last approved team of a target
 * is suggested to a new session and removed by reset (O2), and the install notice shows once per profile (O3).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearLastTeam, lastTeamPath, loadLastTeam, ONBOARDING_NOTICE, onboardOnce } from "../src/approval/last-team.ts";
import { configHash } from "../src/config/canonical.ts";
import { approveAndSave, type FlowEnv, hubFlow, LAST_TEAM, resetFlow, statusText } from "../src/flows.ts";
import { CREDENTIAL_LATE, decideSpawn } from "../src/policy/spawn.ts";
import { APPROVE, CANCEL } from "../src/proposals/present.ts";
import { LOGIN_COMMAND, type PreflightHost, type PreflightInput, type PreflightReport, preflightReport } from "../src/report/preflight.ts";
import { PLAN_MODE_START_REFUSAL } from "../src/runtime/controller.ts";
import { batchWriteNeed } from "../src/runtime/lanes.ts";
import { isApproved, loadProjectState } from "../src/state.ts";
import type { ConfigLoad, PlanLane, RunPlan, SpawnRuntime, SpawnState, StormConfig } from "../src/types.ts";
import { fakeModes, fakeSession } from "./fake-session.ts";
import { approvalRecord, teamOf } from "./fixtures.ts";
import { gitRepo, makeProject, pick, scriptedUi, TEAM, type TestProject, withSession } from "./support.ts";
import { preflightItemLines } from "../src/report/preflight-text.ts";
import { STORM_MARK } from "../src/view/appearance.ts";

const HASH = `jcs-sha256:${"ab12".repeat(16)}`;
const approved = (config: StormConfig): SpawnState => {
	const load: Extract<ConfigLoad, { status: "ok" }> = { status: "ok", path: "/s/config.json", config, hash: HASH, warnings: [] };
	return { config: load, approval: approvalRecord(HASH), shadows: [] };
};
const input = (state: SpawnState, over: Partial<PreflightInput> = {}): PreflightInput => ({ state, isolation: { enabled: true, apply: false }, integration: false, ...over });
const item = (report: PreflightReport, key: string) => report.items.find(entry => entry.key === key);
const blockedKeys = (report: PreflightReport) => report.items.filter(entry => entry.status === "blocked").map(entry => entry.key);

describe("O1: the preflight report and the start refusal answer the same inputs alike", () => {
	const lane: PlanLane = { name: "api", kind: "code", role: "implementer", files: ["api.ts"], goal: "Implement API" };
	const plan: RunPlan = { lanes: [lane], workers: { implementer: 1 }, submittedAt: "2026-11-28T00:00:00Z" };
	const call = { agent: "storm-implementer", name: "api", task: "Implement" };

	test("isolation enabled and apply: an isolated team is refused at placement exactly when the report blocks", () => {
		const isolated = teamOf({ implementer: "a/i" }, { isolation: "isolated" });
		for (const enabled of [true, false, undefined]) {
			for (const apply of [true, false, undefined]) {
				const host = { ...(enabled === undefined ? {} : { enabled }), ...(apply === undefined ? {} : { apply }) };
				const refused = !batchWriteNeed(call, plan, isolated, { host }).ok;
				const report = preflightReport(input(approved(isolated), { isolation: host }));
				const blocked = blockedKeys(report).filter(key => key.startsWith("task.isolation."));
				expect({ enabled, apply, blocked: blocked.length > 0 }).toEqual({ enabled, apply, blocked: refused });
				if (refused) expect(item(report, blocked[0]!)?.command).toMatch(/^omp config set task\.isolation\.(enabled true|apply false)$/);
			}
		}
	});

	test("isolation apply left on: the report names the exact command and a shared team only gets a notice", () => {
		const isolated = teamOf({ implementer: "a/i" }, { isolation: "isolated" });
		const host = { enabled: true, apply: true };
		expect(batchWriteNeed(call, plan, isolated, { host }).ok).toBe(false);
		const report = preflightReport(input(approved(isolated), { isolation: host }));
		expect(item(report, "task.isolation.apply")).toMatchObject({ status: "blocked", command: "omp config set task.isolation.apply false" });
		const shared = teamOf({ implementer: "a/i" });
		expect(batchWriteNeed(call, plan, shared, { host }).ok).toBe(true);
		expect(item(preflightReport(input(approved(shared), { isolation: host })), "task.isolation.apply")?.status).toBe("notice");
	});

	test("auth: a role is reported blocked exactly when its spawn is refused for want of a credential", () => {
		const team = teamOf({ implementer: "a/i", explorer: { models: ["a/x", "b/z"], effort: "low" }, reviewer: "b/r" });
		const runtime: SpawnRuntime = { now: 0, quotaMarks: [], trials: {}, run: { runId: "run-1", costUsd: 0 } };
		const cases: string[][] = [[], ["a/i", "a/x", "b/z", "b/r"], ["a/i", "b/z", "b/r"], ["a/i", "a/x"]];
		for (const logged of cases) {
			const ok = new Set(logged);
			const refusedRoles = Object.values(team.roles).filter(role => {
				const { decision } = decideSpawn({ agent: role.agent, invocationKind: "task", patterns: [], spawnKey: "k" }, approved(team), runtime, { authenticated: ok });
				return decision !== undefined && "block" in decision;
			});
			const auth = item(preflightReport(input(approved(team), { credentials: { ok, slow: new Set() } })), "auth");
			expect({ logged, blocked: auth?.status === "blocked" }).toEqual({ logged, blocked: refusedRoles.length > 0 });
			// A role with one model left still starts: the report says which models are left out, not that it is blocked.
			if (refusedRoles.length === 0 && logged.length < 4) expect(auth?.status).toBe("notice");
		}
		const none = item(preflightReport(input(approved(team), { credentials: { ok: new Set(), slow: new Set() } })), "auth");
		expect(none?.command).toBe(LOGIN_COMMAND);
	});

	test("login: the command runs as it is, and the sentence names the providers", () => {
		const team = teamOf({ implementer: "openai/gpt-x", explorer: ["google/gem", "amazon-bedrock/claude"] });
		const auth = item(preflightReport(input(approved(team), { credentials: { ok: new Set(), slow: new Set() } })), "auth");
		expect(auth?.status).toBe("blocked");
		// omp's `/login <x>` knows only its OAuth ids; a selector's provider is not one, and a joined span is not a command.
		expect(auth?.command).toBe("/login");
		expect(auth?.detail).toContain("openai, google, amazon-bedrock");
		expect(preflightItemLines(auth!).join("\n")).not.toContain("/login openai");
	});

	test("a lookup that only answered late is said as late, in the gate's words, with no login command", () => {
		const team = teamOf({ implementer: "a/i", explorer: "b/x" });
		const all = new Set(["a/i", "b/x"]);
		const auth = item(preflightReport(input(approved(team), { credentials: { ok: new Set(), slow: all } })), "auth");
		const runtime: SpawnRuntime = { now: 0, quotaMarks: [], trials: {}, run: { runId: "run-1", costUsd: 0 } };
		const gate = decideSpawn({ agent: "storm-implementer", invocationKind: "task", patterns: [], spawnKey: "k" }, approved(team), runtime, { authenticated: new Set(), slow: all });
		expect(gate.record?.reason).toContain(CREDENTIAL_LATE);
		expect(auth?.status).toBe("blocked");
		expect(auth?.detail).toContain(CREDENTIAL_LATE);
		expect(auth?.detail).not.toContain("로그인하거나");
		expect(auth?.command).toBeUndefined();
	});

	test("isolation on omp defaults: both settings block at once, each with its own command", () => {
		const isolated = teamOf({ implementer: "a/i" }, { isolation: "isolated" });
		const report = preflightReport(input(approved(isolated), { isolation: { enabled: false, apply: true } }));
		expect(blockedKeys(report)).toEqual(["task.isolation.enabled", "task.isolation.apply"]);
		expect(report.items.filter(entry => entry.status === "blocked").map(entry => entry.command)).toEqual([
			"omp config set task.isolation.enabled true",
			"omp config set task.isolation.apply false",
		]);
		// A host that admits managed launches lists every integration setting that would refuse, not the first alone.
		const managed = preflightReport(input(approved(isolated), { integration: true, platform: "darwin", isolation: { enabled: false, apply: true, merge: "branch", commits: "ai", backend: "auto" } }));
		expect(blockedKeys(managed)).toEqual(["task.isolation.enabled", "task.isolation.apply", "task.isolation.merge", "task.isolation.commits", "isolation.backend"]);
		expect(item(managed, "isolation.backend")?.command).toBe("omp config set isolation.backend apfs");
	});

	describe("omp modes", () => {
		let root: string;
		beforeEach(async () => {
			root = await realpath(await mkdtemp(path.join(os.tmpdir(), "storm-preflight-mode-")));
		});
		afterEach(async () => {
			await rm(root, { recursive: true, force: true });
		});

		for (const mode of ["plan", "goal", "loop", "none"] as const) {
			test(`${mode}: the hand start refuses exactly when the report blocks the mode`, async () => {
				const modes = fakeModes(mode === "goal" ? { goal: "active" } : mode === "loop" ? { loop: "active" } : {});
				if (mode === "plan") modes.state.plan.status = "active";
				const report = preflightReport(input(approved(TEAM), { modes: modes.snapshot() }));
				const h = fakeSession({ root, modes });
				const started = await h.controller.start(h.ctx, { task: "t" });
				expect(item(report, "mode")?.status === "blocked").toBe(!started.ok);
				if (mode === "plan" && !started.ok) {
					expect(started.reason).toBe(PLAN_MODE_START_REFUSAL);
					expect(item(report, "mode")?.command).toBe("/plan");
				}
				if (started.ok) await h.controller.finish("shutdown");
			});
		}

		test("vibe is a notice: the hand start offers to leave it rather than refusing", () => {
			const modes = fakeModes({ vibe: true });
			expect(item(preflightReport(input(approved(TEAM), { modes: modes.snapshot() })), "mode")?.status).toBe("notice");
		});
	});

	test("an unapproved team blocks with /storm; an approval dialog leaves the team item out and judges the proposal", () => {
		const unapproved: SpawnState = { ...approved(TEAM), approval: undefined };
		expect(item(preflightReport(input(unapproved)), "team")).toMatchObject({ status: "blocked", command: "/storm" });
		const missing: SpawnState = { config: { status: "missing", path: "/s/config.json" }, approval: undefined, shadows: [] };
		const dialog = preflightReport(input(missing, { proposed: TEAM }));
		expect(item(dialog, "team")).toBeUndefined();
		expect(item(dialog, "budget")?.status).toBe("notice");
	});

	test("pool threads with a ceiling above eight and an unset budget are notices, never blocks; task.workerThreads 0 settles it", () => {
		const report = preflightReport(input(approved(TEAM), { maxConcurrency: 32, workerThreads: 4 }));
		expect(item(report, "task.workerThreads")).toMatchObject({ status: "notice", command: "omp config set task.workerThreads 0" });
		expect(item(preflightReport(input(approved(TEAM), { maxConcurrency: 0, workerThreads: 4 })), "task.workerThreads")?.status).toBe("notice");
		expect(item(preflightReport(input(approved(TEAM), { maxConcurrency: 4, workerThreads: 4 })), "task.workerThreads")?.status).toBe("ok");
		expect(item(preflightReport(input(approved(TEAM), { maxConcurrency: 32, workerThreads: 0 })), "task.workerThreads")?.status).toBe("ok");
		expect(item(preflightReport(input(approved(TEAM), { maxConcurrency: 32 })), "task.workerThreads")?.status).toBe("notice");
		expect(report.blocked).toBe(0);
	});
});

/** A host where every model logs in unless `missing` names it, and omp's plan mode is `plan`. */
function host(opts: { missing?: readonly string[]; slow?: readonly string[]; plan?: boolean } = {}): PreflightHost {
	const modes = fakeModes();
	if (opts.plan) modes.state.plan.status = "active";
	return {
		modes: () => modes.snapshot(),
		isolation: async () => ({ enabled: true, apply: false }),
		maxConcurrency: () => 4,
		workerThreads: () => 0,
		credentials: async selectors => ({
			ok: new Set(selectors.filter(s => !opts.missing?.includes(s) && !opts.slow?.includes(s)).map(s => s.toLowerCase())),
			slow: new Set((opts.slow ?? []).map(s => s.toLowerCase())),
		}),
		integration: false,
	};
}

/** A catalog the recommender can build a team from (the fixture profile has none). */
const catalogRow = (provider: string, id: string, input: number, int: number) => ({
	provider,
	id,
	name: id,
	kind: "chat",
	cost: { input, output: input * 4, cacheRead: input / 10, cacheWrite: input },
	contextWindow: 200_000,
	thinking: { efforts: ["low", "medium", "high"] },
	supportsTools: true,
	int,
	tps: 80,
	identity: { class: id.split("-")[0] },
});
const CATALOG = [catalogRow("pa", "alpha-big", 5, 70), catalogRow("pb", "beta-mid", 1, 55), catalogRow("pa", "alpha-mini", 0.3, 42)];

describe("O2: the last approved team of a target", () => {
	let project: TestProject;
	let env: FlowEnv;
	beforeEach(async () => {
		project = await makeProject();
		env = project.env;
	});
	afterEach(async () => {
		await project.remove();
	});

	/** The older suggestion Storm now only reads: a valid file written by hand. */
	const seedLastTeam = async (config: StormConfig): Promise<void> => {
		const state = await loadProjectState(env);
		const file = lastTeamPath(env.agentDir, state.store.targetKey);
		await mkdir(path.dirname(file), { recursive: true });
		await writeFile(file, JSON.stringify({ schema: "storm.last-team/v1", savedAt: new Date().toISOString(), config }));
	};

	test("the old last-team file is read only; a damaged or invalid one is no suggestion", async () => {
		const state = await loadProjectState(env);
		const file = lastTeamPath(env.agentDir, state.store.targetKey);
		await seedLastTeam(TEAM);
		const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
		expect(Object.keys(raw).sort()).toEqual(["config", "savedAt", "schema"]);
		const saved = await loadLastTeam(env.agentDir, state.store.targetKey);
		expect(saved?.config).toEqual(TEAM);
		expect(Number.isFinite(Date.parse(saved!.savedAt))).toBe(true);
		await writeFile(file, JSON.stringify({ ...raw, config: { ...TEAM, roles: {} } }));
		expect(await loadLastTeam(env.agentDir, state.store.targetKey)).toBeUndefined();
		await writeFile(file, "{");
		expect(await loadLastTeam(env.agentDir, state.store.targetKey)).toBeUndefined();
		expect(await clearLastTeam(env.agentDir, state.store.targetKey)).toBe(true);
		expect(existsSync(file)).toBe(false);
		// An approval writes the carry record only; it no longer writes this file.
		await approveAndSave(state, TEAM, { shadowedAgents: [] });
		expect(existsSync(file)).toBe(false);
	});

	test("a new TUI session of the same repository carries the team in one step, with no approval dialog", async () => {
		await gitRepo(project.root);
		const firstEnv: FlowEnv = { ...env, tui: true };
		const first = await loadProjectState(firstEnv);
		await approveAndSave(first, TEAM, { shadowedAgents: first.shadows }, { carry: true });
		const next: FlowEnv = {
			...withSession(project, "session-next"),
			tui: true,
			carryAuth: async selectors => ({ ok: new Set(selectors.map(selector => selector.toLowerCase())), slow: new Set() }),
		};
		expect((await loadProjectState(next)).config.status).toBe("missing");
		// Nothing is asked: the team enters, and the hub `/storm` opens is closed again (닫기).
		const f = scriptedUi([pick(-1)]);
		expect(await hubFlow(next, f.ui)).toBe(false);
		expect(f.selects.map(select => select.title)).toEqual(["Storm 메뉴"]);
		expect(f.notes.at(-1)).toContain("이전에 승인한 팀을 이 세션에 적용했습니다");
		expect(f.notes.at(-1)).toContain("자동 위임");
		const state = await loadProjectState(next);
		expect(isApproved(state)).toBe(true);
		expect(state.config.status === "ok" && state.config.hash).toBe(configHash(TEAM));
	});

	test("cancel in that dialog changes nothing; the saved team stays a suggestion", async () => {
		const targetKey = (await loadProjectState(env)).store.targetKey;
		await seedLastTeam(TEAM);
		const f = scriptedUi([CANCEL]);
		await hubFlow(env, f.ui);
		expect(f.selects).toHaveLength(1);
		expect((await loadProjectState(env)).config.status).toBe("missing");
		expect((await loadLastTeam(env.agentDir, targetKey))?.config).toEqual(TEAM);
	});

	test("models that do not log in now are a warning, and the recommendation is one choice away", async () => {
		await seedLastTeam(TEAM);
		const f = scriptedUi([LAST_TEAM.recommend, CANCEL]);
		const withCatalog: FlowEnv = { ...env, registry: { getAll: () => CATALOG, getAvailable: () => CATALOG }, preflightHost: () => host({ missing: ["a/x", "b/r"] }) };
		await hubFlow(withCatalog, f.ui);
		expect(f.selects[0]?.markdown).toContain("지금 인증되지 않는 모델: a/x, b/r");
		expect(f.selects[0]?.options).toContain(LAST_TEAM.recommend);
		// Picking the recommendation leaves the saved team: the second dialog is the recommendation's approval.
		expect(f.selects).toHaveLength(2);
		expect(f.selects[1]?.markdown).toContain("Storm 추천 팀");
		expect(f.selects[1]?.markdown).not.toContain("지난번에 승인한 팀");
		expect(f.selects[1]?.options[0]).toBe(APPROVE);
		expect(f.left()).toBe(0);
		const state = await loadProjectState(env);
		expect(state.config.status).toBe("missing");
	});

	test("a lookup that only answered late is not named as a lost login in the last-team dialog", async () => {
		await seedLastTeam(TEAM);
		const f = scriptedUi([CANCEL]);
		await hubFlow({ ...env, preflightHost: () => host({ slow: ["a/x", "b/r"] }) }, f.ui);
		expect(f.selects[0]?.markdown).not.toContain("지금 인증되지 않는 모델");
	});

	test("the approval dialog reads disclosures, then warnings, then the start check, then the team", async () => {
		await seedLastTeam(TEAM);
		const f = scriptedUi([CANCEL]);
		await hubFlow({ ...env, preflightHost: () => host({ missing: ["a/x"], plan: true }) }, f.ui);
		const markdown = f.selects[0]?.markdown ?? "";
		const warnings = markdown.indexOf("### 경고");
		const check = markdown.indexOf("시작 전 점검");
		const team = markdown.indexOf(`### ${STORM_MARK}`);
		expect(warnings).toBeGreaterThan(-1);
		expect(check).toBeGreaterThan(warnings);
		expect(team).toBeGreaterThan(check);
	});

	test("reset removes the target's suggestion, even from a session that holds nothing else", async () => {
		const first = await loadProjectState(env);
		// The approval covers the shadowing definitions this machine has, as `/storm` would; otherwise it was never approved.
		await approveAndSave(first, TEAM, { shadowedAgents: first.shadows });
		await seedLastTeam(TEAM);
		expect((await loadLastTeam(env.agentDir, first.store.targetKey))?.config).toEqual(TEAM);
		const other = withSession(project, "session-reset-other");
		const f = scriptedUi([pick(0)]);
		expect(await resetFlow(other, f.ui)).toBe(true);
		expect(f.selects[0]?.markdown).toContain("지난번 팀 추천");
		expect(await loadLastTeam(env.agentDir, first.store.targetKey)).toBeUndefined();
		// The first session's own team and approval are not that reset's.
		expect(isApproved(await loadProjectState(env))).toBe(true);
	});

	test("/storm status shows the preflight section in place of the old omp settings section", async () => {
		const state = await loadProjectState(env);
		await approveAndSave(state, TEAM, { shadowedAgents: state.shadows });
		const text = await statusText({ ...env, preflightHost: () => host({ plan: true }) }, { quota: true });
		expect(text).toContain("시작 전 점검: 통과");
		expect(text).toContain("`/plan`");
		expect(text).not.toContain("omp 설정 점검");
	});
});

describe("O3: the install notice", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "storm-onboard-")));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	test("shows once per profile, only to a session without a team", async () => {
		const shown: string[] = [];
		expect(await onboardOnce(dir, true, text => shown.push(text))).toBe(false);
		expect(shown).toEqual([]);
		expect(await onboardOnce(dir, false, text => shown.push(text))).toBe(true);
		expect(await onboardOnce(dir, false, text => shown.push(text))).toBe(false);
		expect(shown).toEqual([ONBOARDING_NOTICE]);
	});
});
