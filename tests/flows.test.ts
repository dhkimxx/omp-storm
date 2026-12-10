import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { defaultFormData } from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import { type HtmlForm, parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { configHash, shortHash } from "../src/config/canonical.ts";
import { validateConfig } from "../src/config/schema.ts";
import { configPath, serializeConfig } from "../src/config/store.ts";
import { prepareAnalysis } from "../src/context.ts";
import { agentsFlow, approveAndSave, autoDelegationFlow, type FlowEnv, hubFlow, LAST_TEAM, resetFlow, resumeFlow, setupFlow, statusFlow, statusText, viewFlow } from "../src/flows.ts";
import type { ViewMode } from "../src/view/mode.ts";
import type { AdjustMenu, AdjustMenuChoice, AdjustOutcome } from "../src/runtime/adjust.ts";
import { initializeAutoDelegation, readAutoDelegationChoice, writeAutoDelegation } from "../src/approval/auto.ts";
import { writeRun } from "../src/runtime/run.ts";
import { noteResumePointer, resumeCandidate, resumePointerFile } from "../src/runtime/resume.ts";
import { RUN_APPEARANCE, STORM_MARK } from "../src/view/appearance.ts";
import { FIELD } from "../src/setup/form.ts";
import { recommendedConfig } from "../src/view/setup.ts";
import { isApproved, loadProjectState } from "../src/state.ts";
import type { RunRequestResult } from "../src/tool/host.ts";
import type { FormData, InfoLine, RunRecord, RunSpec, StormConfig, TrialConfig, UiChoiceRow, UiPort } from "../src/types.ts";
import { APPROVE, CANCEL } from "../src/proposals/present.ts";
import { CLEANUP_WHAT, SUMMARY_DEFAULTS } from "../src/view/render.ts";
import { agentEntry, runRecord } from "./fixtures.ts";
import { type Answer, git, gitRepo, makeProject, model, pick, type ScriptedUi, scriptedUi, TEAM, type TestProject, withSession } from "./support.ts";
import { modelStopApproved, modelStopLabel } from "../src/report/model-stop.ts";
import { TEAM_08, TEAM_08_HASH, writeStore08 } from "./team-08.ts";
import { lastTeamPath, loadLastTeam } from "../src/approval/last-team.ts";
import { readCarry } from "../src/approval/carry.ts";
import { decideProposal } from "../src/proposals/decide.ts";

const NOW = Date.parse("2026-11-20T09:30:00Z");
/**
 * Answers by position. Only the approval dialog's two labels are a contract; every other dialog is pinned by how many
 * options it has and where each one leads.
 */
const FIRST = pick(0);
const SECOND = pick(1);
const THIRD = pick(2);
const LAST = pick(-1);
const EDIT_MODELS = "모델·effort 수정";
/** The approval card's two ways to change the draft. */
const CHANGE_MODELS = "모델 바꾸기";
const ADVANCED = "고급 설정";
/** The role list's rows, and the exit that takes the draft back to the card. */
const ROLE_LIST = ["탐색", "구현", "리뷰", "단순 작업", "설계·자문"];
const DONE = "완료";
/** The role menu's model row. */
const ROLE_MODEL = "모델 바꾸기";
/** A first setup's short card: no form surface, then with one. */
const CARD = [APPROVE, CHANGE_MODELS, CANCEL];
const CARD_FORMS = [APPROVE, CHANGE_MODELS, ADVANCED, CANCEL];
/** Picks the option whose label contains `part`: model rows carry names and marks around the selector. */
const labelWith = (part: string): Answer => options => options.find(option => option.includes(part));
/** The old toggle labels are still the explicit-switch contract; the first approval default is separate. */
const AUTO = { enable: "자동 위임 켜기", disable: "자동 위임 끄기" } as const;
/** The hub's action label; its state is the row's description, never part of the action. */
const AUTO_ROW = "자동 위임";
const AUTO_DISCLOSURE = "승인하면 이 세션의 자동 위임이 켜집니다";
/** The hub's and its 설정 panel's rows by label; tests choose by these, the rows' stable values are the dispatch contract. */
const STATUS_ROW = "전체 현황";
const FIND_WORKER = "워커 찾기";
const VIEW_ROW = "실행 중 화면";
const SETTINGS = "설정";
const MODEL_CHECK = "모델 점검";
const SETUP_ROW = "팀 다시 설정";
const ROLLBACK = "이전 승인으로 되돌리기";
const RESET_ROW = "초기화";
const RESUME_ROW = "끝나지 않은 실행 이어 가기";
const CLOSE = "닫기";

/** An omp catalog row; the real recommender ranks these. */
const row = (provider: string, id: string, input: number, int: number, efforts = ["low", "medium", "high"]) => ({
	provider,
	id,
	name: id,
	kind: "chat",
	cost: { input, output: input * 4, cacheRead: input / 10, cacheWrite: input },
	contextWindow: 200_000,
	thinking: { efforts },
	supportsTools: true,
	int,
	tps: 80,
	identity: { class: id.split("-")[0] },
});
const CATALOG = [row("pa", "alpha-big", 5, 70), row("pb", "beta-mid", 1, 55), row("pc", "gamma-small", 0.2, 40, []), row("pa", "alpha-mini", 0.3, 42)];

let project: TestProject;
let env: FlowEnv;

beforeEach(async () => {
	project = await makeProject(() => NOW);
	env = { ...project.env, registry: { getAll: () => CATALOG, getAvailable: () => CATALOG } };
});
afterEach(() => project.remove());

/** A scripted UI that also answers through the hub's keyed rows and keeps each dialog's real rows. */
interface RowsUi extends ScriptedUi {
	rows: UiChoiceRow[][];
}

function rowsUi(answers: Answer[] = []): RowsUi {
	const f = scriptedUi(answers);
	const rows: UiChoiceRow[][] = [];
	const ui: UiPort = {
		...f.ui,
		async selectRows(title, offered, context) {
			rows.push([...offered]);
			const answer = await f.ui.select(title, offered.map(row => row.label), context);
			return offered.find(row => row.label === answer)?.value;
		},
	};
	return { ...f, ui, rows };
}

/** Storm's own recommendation for this project, carrying over `current`. */
async function recommended(current?: StormConfig): Promise<StormConfig> {
	const ctx = await prepareAnalysis(env, scriptedUi().ui);
	return recommendedConfig(ctx.recommend("balanced"), "balanced", current);
}

/** Answer each page by its fields or legend; unspecified answers keep the controls' defaults. */
function withForms(f: ScriptedUi, answer: (form: HtmlForm) => FormData | undefined = () => ({})): HtmlForm[] {
	const forms: HtmlForm[] = [];
	f.ui.form = async html => {
		const form = parseHtmlForm(html);
		forms.push(form);
		const over = answer(form);
		return over && { ...defaultFormData(form), ...over };
	};
	return forms;
}

const hasField = (form: HtmlForm, name: string) => form.fields.some(field => field.name === name);
const load = () => loadProjectState(env);
const approve = async (config: StormConfig) => approveAndSave(await load(), config, { shadowedAgents: [] });
/** The saved choice as the rest of Storm reads it, from this profile's store for this repository. */
const autoChoice = async () => readAutoDelegationChoice((await load()).sessionDir);
/** Seed a decided choice for tests about later flows; only an absent path can be initialized. */
const settleAuto = async (enabled: boolean): Promise<void> => {
	const state = await load();
	expect(await initializeAutoDelegation(state.sessionDir, enabled)).toBe(true);
};
/** A teammate's (or a hand) edit: the file changes, nobody approves it on this machine. */
const editByHand = async (text: string) => {
	await mkdir(path.dirname(configPath(project.sessionDir)), { recursive: true });
	await writeFile(configPath(project.sessionDir), text);
};
const fileText = () => readFile(configPath(project.sessionDir), "utf8");
async function expectEmptySetup(): Promise<void> {
	const state = await load();
	expect(state.config.status).toBe("missing");
	expect(await state.store.list()).toEqual([]);
}

describe("/storm without an approved team", () => {
	test("no config: the recommended team is offered at once, and cancelling saves nothing", async () => {
		const f = scriptedUi([CANCEL]);
		expect(await hubFlow(env, f.ui)).toBe(false);
		expect(f.selects).toHaveLength(1);
		expect(f.selects[0]?.options).toEqual(CARD);
		const state = await load();
		expect(state.config.status).toBe("missing");
		expect(await state.store.list()).toEqual([]);
		expect(await autoChoice()).toBe("unset");
	});

	test("invalid config: every error in one dialog, and setup starts only when chosen", async () => {
		await editByHand(JSON.stringify({ ...TEAM, rounds: 99, isolation: "nope" }));
		const f = scriptedUi([LAST]);
		await hubFlow(env, f.ui);
		expect(f.selects).toHaveLength(1);
		// Setup or nothing: an invalid file cannot be approved.
		expect(f.selects[0]?.options).toHaveLength(2);
		expect(f.selects[0]?.options).not.toContain(APPROVE);
		for (const field of ["rounds", "isolation"]) expect(f.selects[0]?.markdown).toContain(field);

		const g = scriptedUi([FIRST, APPROVE]);
		await hubFlow(env, g.ui);
		expect(g.selects[1]?.options).toEqual(CARD);
		expect(g.selects).toHaveLength(2);
		const state = await load();
		expect(state.config.status === "ok" && state.config.config).toEqual(await recommended());
		expect(isApproved(state)).toBe(true);
		expect(await autoChoice()).toBe("on");
	});

	test("invalid config with an earlier approval: rolling back restores the approved team", async () => {
		await approve(TEAM);
		await editByHand("{ not json");
		const f = scriptedUi([FIRST, FIRST, FIRST]);
		await hubFlow(env, f.ui);
		// The earlier approval adds the way back, ahead of setup and cancel.
		expect(f.selects[0]?.options).toHaveLength(3);
		expect(f.selects[0]?.options).not.toContain(APPROVE);
		const state = await load();
		expect(state.config.status === "ok" && state.config.hash).toBe(configHash(TEAM));
		expect(isApproved(state)).toBe(true);
	});

	test("unapproved config: the dialog shows what the hash covers and offers approval, rollback, setup or cancel", async () => {
		await approve(TEAM);
		const edited = { ...structuredClone(TEAM), rounds: 9, typo: 1 } as StormConfig;
		edited.roles.reviewer!.models = ["z/teammate"];
		await editByHand(serializeConfig(edited));
		const f = scriptedUi([LAST]);
		await hubFlow(env, f.ui);
		expect(f.selects).toHaveLength(1);
		expect(f.selects[0]?.options).toHaveLength(4);
		expect(f.selects[0]?.options[0]).toBe(APPROVE);
		const md = f.selects[0]!.markdown!;
		// The diff against the last approved team, the unknown field with its value, and a warning per model not usable here.
		for (const part of ["b/r → z/teammate", "제한 없음 → 9", "typo=1", "z/teammate: "]) expect(md).toContain(part);
		expect(isApproved(await load())).toBe(false);
		expect(f.selects).toHaveLength(1);
	});

	test("an approved snapshot that no longer validates is not diffed against: the whole team is shown", async () => {
		await approve(TEAM);
		await editByHand(serializeConfig({ ...TEAM, rounds: 9 }));
		const intact = scriptedUi([LAST]);
		await hubFlow(env, intact.ui);
		const state = await load();
		await writeFile(path.join(state.store.dir, "snapshots", `${configHash(TEAM).split(":")[1]}.json`), JSON.stringify({ ...TEAM, rounds: "many\n### forged" }));
		const damaged = scriptedUi([LAST]);
		await hubFlow(env, damaged.ui);
		// A diff has the one changed row; the whole team has a row per field, and nothing of the damaged file.
		const rows = (f: ScriptedUi) => f.selects[0]!.markdown!.split("\n").filter(line => line.startsWith("- ")).length;
		expect(rows(damaged)).toBeGreaterThan(rows(intact) + 3);
		expect(damaged.selects[0]?.markdown).not.toContain("forged");
		// Nothing to roll back to either.
		expect(damaged.selects[0]?.options).toHaveLength(intact.selects[0]!.options.length - 1);
	});

	test("approving an imported valid config approves the file as it is and is a first approval for auto", async () => {
		const text = `${JSON.stringify(TEAM, null, "\t")}\n\n`;
		await editByHand(text);
		const f = scriptedUi([APPROVE]);
		await hubFlow(env, f.ui);
		// No earlier approval: nothing to roll back to, and the first-approval disclosure opens the panel.
		expect(f.selects[0]?.options).toHaveLength(3);
		expect(f.selects[0]?.options[0]).toBe(APPROVE);
		expect(f.selects[0]?.markdown?.startsWith(AUTO_DISCLOSURE)).toBe(true);
		expect(f.selects[0]?.markdown).toContain("/storm auto");
		expect(isApproved(await load())).toBe(true);
		expect(await autoChoice()).toBe("on");
		expect(await fileText()).toBe(text);
	});

	test("an unusable session store is refused without saving the team", async () => {
		const state = await load();
		// The approval store's parent is a file: nothing can be written below it.
		await mkdir(env.agentDir, { recursive: true });
		await writeFile(path.join(env.agentDir, "storm"), "");
		await expect(approveAndSave(state, TEAM, { shadowedAgents: [] })).rejects.toThrow();
		// The unusable store is refused as a whole (never redirected elsewhere), and no config was written.
		await expect(loadProjectState(env)).rejects.toThrow();
		await expect(readFile(configPath(state.sessionDir), "utf8")).rejects.toThrow();
	});

	test("a file changed while the approval dialog is open is not approved", async () => {
		await editByHand(serializeConfig(TEAM));
		const moved = { ...TEAM, rounds: 2 };
		const f = scriptedUi([
			async () => {
				await editByHand(serializeConfig(moved));
				return APPROVE;
			},
		]);
		await hubFlow(env, f.ui);
		const state = await load();
		expect(isApproved(state)).toBe(false);
		expect(await state.store.list()).toEqual([]);
		expect(await autoChoice()).toBe("unset");
	});

	test("rolling back from an unapproved config needs no new approval", async () => {
		await approve(TEAM);
		await editByHand(serializeConfig({ ...TEAM, rounds: 9 }));
		const f = scriptedUi([SECOND, FIRST, FIRST]);
		await hubFlow(env, f.ui);
		const state = await load();
		expect(state.config.status === "ok" && state.config.hash).toBe(configHash(TEAM));
		expect(isApproved(state)).toBe(true);
		expect((await state.store.list()).map(r => r.configHash)).toEqual([configHash(TEAM)]);
	});

	test("old workspace and profile-scope Storm files are neither read nor imported, and stay byte-untouched", async () => {
		const oldStorm = path.join(project.root, ".omp", "storm");
		await mkdir(oldStorm, { recursive: true });
		const oldConfig = path.join(oldStorm, "config.json");
		await writeFile(oldConfig, TEAM_08);
		const before = await load();
		const oldApprovals = path.join(project.agentDir, "storm", "approvals", before.repo.repoId);
		await writeStore08(oldApprovals, before.repo.repoId);
		const oldRecord = path.join(oldApprovals, "approved", `${TEAM_08_HASH.slice("jcs-sha256:".length)}.json`);
		const oldBytes = await readFile(oldRecord, "utf8");

		// A fresh session sees no team: the old config and approval are not a fallback.
		expect(before.config.status).toBe("missing");
		expect(isApproved(before)).toBe(false);
		const f = scriptedUi([CANCEL]);
		await hubFlow(env, f.ui);
		const after = await load();
		expect(after.sessionDir).not.toBe(oldApprovals);
		expect(after.config.status).toBe("missing");
		expect(isApproved(after)).toBe(false);
		// Nothing was migrated, deleted or rewritten.
		expect(await readFile(oldConfig, "utf8")).toBe(TEAM_08);
		expect(await readFile(oldRecord, "utf8")).toBe(oldBytes);
	});
});

describe("team editor", () => {
	test("설정 → 모델·effort 수정 opens the role list at once; one role's model and then its effort change alone", async () => {
		await approve(TEAM);
		const forms: string[] = [];
		const f = scriptedUi([SETTINGS, EDIT_MODELS, "구현", ROLE_MODEL, labelWith("beta-mid"), FIRST, DONE, APPROVE]);
		f.ui.form = async (html) => {
			forms.push(html);
			return undefined;
		};
		await hubFlow(env, f.ui);
		expect(forms).toEqual([]);
		// The edit lives in 설정, never on the hub's first panel, and needs no native picker.
		expect(f.selects[0]?.options).not.toContain(EDIT_MODELS);
		expect(f.selects[1]?.options).toEqual([EDIT_MODELS, ADVANCED, MODEL_CHECK, SETUP_ROW, RESET_ROW, CLOSE]);
		expect(f.selects[2]?.options).toEqual([...ROLE_LIST, DONE]);
		// The required role cannot be switched off; a role with one model offers to add a fallback.
		expect(f.selects[3]?.options).toEqual([ROLE_MODEL, "폴백 추가", "뒤로"]);
		// Without a native picker the list holds Storm's candidates and the model in use, nothing else.
		expect(f.selects[4]?.options.some(option => option.includes("OMP"))).toBe(false);
		// The effort comes right after the model: only that model's levels, the suggested one first, then its default.
		expect(f.selects[5]?.options).toHaveLength(4);
		expect(f.selects[5]?.options.at(-1)).toBe("모델 기본값");
		const effort = f.selects[5]!.options[0]!;
		// The approved team is compared against: only the changed role, as a diff (this host draws forms).
		expect(f.selects[7]?.options).toEqual([APPROVE, CHANGE_MODELS, ADVANCED, CANCEL]);
		expect(f.selects[7]?.markdown).toContain(`a/i → pb/beta-mid:${effort}`);
		expect(f.selects[7]?.markdown).not.toContain("탐색 모델");
		const state = await load();
		expect(state.config.status === "ok" && state.config.config).toEqual({
			...TEAM,
			roles: { ...TEAM.roles, implementer: { agent: "storm-implementer", models: [`pb/beta-mid:${effort}`], workers: { min: 1, max: 3 } } },
		});
		expect(isApproved(state)).toBe(true);
	});

	test("a fallback is added only on request, from the same list without the primary, and then its effort", async () => {
		await approve(TEAM);
		const f = scriptedUi([SETTINGS, EDIT_MODELS, "구현", "폴백 추가", labelWith("beta-mid"), labelWith("medium"), "구현", "뒤로", DONE, APPROVE]);
		await hubFlow(env, f.ui);
		// The primary is not offered as its own fallback.
		expect(f.selects[4]?.options.some(option => option.includes("a/i"))).toBe(false);
		// Once there is a fallback the role offers to change or drop it.
		expect(f.selects[7]?.options).toEqual([ROLE_MODEL, "폴백 바꾸기", "폴백 빼기", "뒤로"]);
		const state = await load();
		expect(state.config.status === "ok" && state.config.config.roles.implementer?.models).toEqual(["a/i", "pb/beta-mid:medium"]);
		expect(isApproved(state)).toBe(true);
	});

	test("dropping a fallback keeps the primary at the effort it ran with", async () => {
		await approve(TEAM);
		const f = scriptedUi([SETTINGS, EDIT_MODELS, "탐색", "폴백 빼기", DONE, APPROVE]);
		await hubFlow(env, f.ui);
		const saved = (await load()).config;
		// The legacy role-level effort is spelled on the entry it applied to.
		expect(saved.status === "ok" && saved.config.roles.explorer).toEqual({ agent: "storm-explorer", models: ["a/x:low"] });
		expect(saved.status === "ok" && saved.config.roles.reviewer).toEqual(TEAM.roles.reviewer!);
	});

	test("changing one model of a legacy role spells the role's effort on the model left untouched", async () => {
		await approve(TEAM);
		const f = scriptedUi([SETTINGS, EDIT_MODELS, "탐색", ROLE_MODEL, labelWith("beta-mid"), labelWith("high"), DONE, APPROVE]);
		await hubFlow(env, f.ui);
		const saved = (await load()).config;
		expect(saved.status === "ok" && saved.config.roles.explorer).toEqual({ agent: "storm-explorer", models: ["pb/beta-mid:high", "b/z:low"] });
	});

	test("an optional role can be switched off and back on; switching it on asks its model", async () => {
		await approve(TEAM);
		const off = scriptedUi([SETTINGS, EDIT_MODELS, "리뷰", "이 역할 사용 안 함", DONE, APPROVE]);
		await hubFlow(env, off.ui);
		expect(off.selects[3]?.options).toEqual([ROLE_MODEL, "폴백 추가", "이 역할 사용 안 함", "뒤로"]);
		let saved = (await load()).config;
		expect(saved.status === "ok" && saved.config.roles.reviewer).toBeUndefined();
		expect(saved.status === "ok" && saved.config.disabledRoles).toEqual(["reviewer"]);

		const on = scriptedUi([SETTINGS, EDIT_MODELS, "리뷰", "이 역할 다시 사용", labelWith("alpha-big"), FIRST, DONE, APPROVE]);
		await hubFlow(env, on.ui);
		expect(on.selects[3]?.options).toEqual(["이 역할 다시 사용", "뒤로"]);
		saved = (await load()).config;
		expect(saved.status === "ok" && saved.config.disabledRoles).toBeUndefined();
		expect(saved.status === "ok" && saved.config.roles.reviewer?.models[0]).toStartWith("pa/alpha-big");
	});

	test("where the host draws it, the full model picker opens at once, starring Storm's choice; a pick with an effort asks nothing more", async () => {
		await approve(TEAM);
		const decided = scriptedUi([SETTINGS, EDIT_MODELS, "구현", ROLE_MODEL, DONE, APPROVE]);
		const calls: Array<{ title: string; current?: { selector: string; effort?: string }; options?: { recommended?: string } }> = [];
		decided.ui.pickModel = async (title, current, options) => {
			calls.push({ title, ...(current ? { current } : {}), ...(options ? { options } : {}) });
			return { model: model("c/j", { efforts: ["low", "high"] }), effort: "high" };
		};
		await hubFlow(env, decided.ui);
		// No shortlist in between: the role menu opens the picker on the slot's model, then back to the role list.
		expect(calls).toHaveLength(1);
		expect(calls[0]?.title).toBe("구현 · 모델");
		expect(calls[0]?.current).toEqual({ selector: "a/i" });
		expect(calls[0]?.options?.recommended).toBeString();
		expect(decided.selects.some(select => select.title.includes("모델을 고르세요"))).toBe(false);
		expect(decided.selects[4]?.options).toEqual([...ROLE_LIST, DONE]);
		let saved = (await load()).config;
		expect(saved.status === "ok" && saved.config.roles.implementer?.models).toEqual(["c/j:high"]);

		const auto = scriptedUi([SETTINGS, EDIT_MODELS, "구현", ROLE_MODEL, "low", DONE, APPROVE]);
		auto.ui.pickModel = async () => ({ model: model("c/k", { efforts: ["low", "high"] }) });
		await hubFlow(env, auto.ui);
		// A pick left on Auto asks the effort next.
		expect(auto.selects[4]?.options).toEqual(expect.arrayContaining(["low", "high", "모델 기본값"]));
		saved = (await load()).config;
		expect(saved.status === "ok" && saved.config.roles.implementer?.models).toEqual(["c/k:low"]);

		// Esc in the picker changes nothing and goes back to the role list.
		const cancelled = scriptedUi([SETTINGS, EDIT_MODELS, "구현", ROLE_MODEL, DONE]);
		cancelled.ui.pickModel = async () => undefined;
		await hubFlow(env, cancelled.ui);
		expect(cancelled.selects[4]?.options).toEqual([...ROLE_LIST, DONE]);
		saved = (await load()).config;
		expect(saved.status === "ok" && saved.config.roles.implementer?.models).toEqual(["c/k:low"]);
	});

	test("a native pick that repeats the primary as the fallback, or does not fit, is explained and changes nothing", async () => {
		await approve(TEAM);
		const same = scriptedUi([SETTINGS, EDIT_MODELS, "탐색", "폴백 바꾸기", DONE]);
		same.ui.pickModel = async () => ({ model: model("a/x"), effort: "low" });
		await hubFlow(env, same.ui);
		expect(same.notices.some(n => n.level === "warning" && n.text.includes("주 모델과 다른"))).toBe(true);

		const unfit = scriptedUi([SETTINGS, EDIT_MODELS, "구현", ROLE_MODEL, DONE]);
		unfit.ui.pickModel = async () => ({ model: model("c/j", { supportsTools: false }), effort: "low" });
		await hubFlow(env, unfit.ui);
		expect(unfit.notices.some(n => n.level === "warning" && n.text.includes("도구 호출"))).toBe(true);
		const state = await load();
		expect(state.config.status === "ok" && state.config.config).toEqual(TEAM);
	});

	test("leaving the role list with nothing changed asks no approval and writes nothing", async () => {
		await approve(TEAM);
		for (const leave of [DONE, undefined]) {
			const f = scriptedUi([SETTINGS, EDIT_MODELS, leave]);
			await hubFlow(env, f.ui);
			expect(f.selects).toHaveLength(3);
			expect(f.notes.at(-1)).toBe("모델·effort를 바꾸지 않았습니다.");
		}
		const state = await load();
		expect(state.config.status === "ok" && state.config.config).toEqual(TEAM);
		expect(await state.store.list()).toHaveLength(1);
	});

	test("설정 → 고급 설정 changes the approved team's settings alone, through the approval card", async () => {
		await approve(TEAM);
		const f = scriptedUi([SETTINGS, ADVANCED, APPROVE]);
		withForms(f, form => (hasField(form, FIELD.rounds) ? { [FIELD.rounds]: 4 } : {}));
		await hubFlow(env, f.ui);
		expect(f.selects[1]?.options).toEqual([EDIT_MODELS, ADVANCED, MODEL_CHECK, SETUP_ROW, RESET_ROW, CLOSE]);
		expect(f.selects[2]?.markdown).toContain("추가 라운드");
		const state = await load();
		expect(state.config.status === "ok" && state.config.config).toEqual({ ...TEAM, rounds: 4 });
		expect(isApproved(state)).toBe(true);

		// Without a form surface there is no such row.
		const plain = scriptedUi([SETTINGS, CLOSE]);
		await hubFlow(env, plain.ui);
		expect(plain.selects[1]?.options).not.toContain(ADVANCED);
	});

	test("I3: the menu item for a stopped worker opens on the slot that already holds its model, and says what happens next", async () => {
		const multi: StormConfig = { ...TEAM, roles: { ...TEAM.roles, explorer: { agent: "storm-explorer", models: ["a/x", "b/z", "c/k"], effort: "low" } } };
		await approve(multi);
		const state = await load();
		// An effort-only stop on the first fallback, in a run that has ended.
		const stopped = { ts: "2026-11-28T00:00:00Z", agent: "storm-explorer", invocationKind: "task" as const, requested: [], outcome: "routed" as const, role: "explorer", ran: { model: "b/z", effort: "high", verdict: "mismatch" as const } };
		await writeRun(state.sessionDir, runRecord({ runId: "run-20261128-100000-aaaa", status: "done", spawns: [stopped] }));
		const label = modelStopLabel({ roleId: "explorer", model: "b/z", effort: "high" });
		const f = scriptedUi([label, APPROVE]);
		const calls: Array<{ title: string; current?: { selector: string; effort?: string } }> = [];
		f.ui.pickModel = async (title, current) => {
			calls.push({ title, ...(current ? { current } : {}) });
			return { model: model("b/z"), effort: "high" };
		};
		await hubFlow(env, f.ui);
		// Not the primary slot: replacing it with b/z would put the same model in the role twice.
		expect(calls).toEqual([{ title: "탐색 · 폴백 1", current: { selector: "b/z", effort: "high" } }]);
		const saved = await load();
		expect(saved.config.status === "ok" && saved.config.config.roles.explorer?.models).toEqual(["a/x", "b/z:high", "c/k"]);
		expect(isApproved(saved)).toBe(true);
		expect(f.notices.map(notice => notice.text)).toContain(modelStopApproved({ roleId: "explorer", model: "b/z", effort: "high" }).user);
		// Approved now: the item is gone.
		const again = scriptedUi([CANCEL]);
		await hubFlow(env, again.ui);
		expect(again.selects[0]?.options).not.toContain(label);
	});

});

describe("setup", () => {
	test("first setup, approved: one short card with every model, the defaults on one line, and automatic delegation on", async () => {
		const expected = await recommended();
		expect(validateConfig(expected).errors).toEqual([]);
		// No fallback is recommended: one model per role.
		for (const role of Object.values(expected.roles)) expect(role.models).toHaveLength(1);
		const f = scriptedUi([APPROVE]);
		await setupFlow(env, f.ui);
		expect(f.selects).toHaveLength(1);
		expect(f.selects[0]?.options).toEqual(CARD);
		const markdown = f.selects[0]!.markdown!;
		for (const role of Object.values(expected.roles)) expect(markdown).toContain(role.models.join(", "));
		// Every default-valued setting is on one line with its value; the recommendation notes wait for 전체 설정 보기.
		const defaults = markdown.split("\n").find(line => line.startsWith(`- ${SUMMARY_DEFAULTS}`))!;
		for (const part of ["공유 작업 트리", "문서 정합 켬", "다른 에이전트는 구현 모델", "워커(탐색 1~4", "라운드 제한 없음"]) expect(defaults).toContain(part);
		expect(markdown).not.toContain("추천 근거");
		expect(markdown.startsWith(AUTO_DISCLOSURE)).toBe(true);
		expect(markdown.split(STORM_MARK)).toHaveLength(2);
		expect(markdown.indexOf(STORM_MARK)).toBeGreaterThan(markdown.indexOf(AUTO_DISCLOSURE));
		for (const part of ["큰 수정과 명령은 팀에", "읽기와 일반 대화", "/storm auto"]) expect(markdown).toContain(part);
		const state = await load();
		expect(state.config.status === "ok" && state.config.config).toEqual(expected);
		expect(isApproved(state)).toBe(true);
		expect(await autoChoice()).toBe("on");
		expect(f.reports).toEqual([]);
	});

	test("an unanswered dialog saves nothing", async () => {
		await setupFlow(env, scriptedUi([undefined]).ui);
		expect((await load()).config.status).toBe("missing");
		expect(await autoChoice()).toBe("unset");
	});

	test("고급 설정 is offered only where forms can be drawn, and opens nothing until chosen", async () => {
		const without = scriptedUi([CANCEL]);
		await setupFlow(env, without.ui);
		expect(without.selects[0]?.options).toEqual(CARD);

		const withForm = scriptedUi([CANCEL]);
		const forms = withForms(withForm);
		await setupFlow(env, withForm.ui);
		expect(withForm.selects[0]?.options).toEqual(CARD_FORMS);
		expect(forms).toEqual([]);
	});

	test("re-setup keeps the docs, cleanup, budget, worker choices and an existing fallback in the proposed team", async () => {
		const current: StormConfig = {
			...TEAM,
			roles: { ...TEAM.roles, implementer: { agent: "storm-implementer", models: ["a/i", "zz/fb:low"], workers: { min: 2, max: 7 } } },
			docs: false,
			cleanup: true,
			rounds: 2,
			budget: { perRunUsd: 5, warnAtUsd: 3, onExceed: "stop" },
			disabledRoles: ["architect"],
		};
		await approve(current);
		const f = scriptedUi([APPROVE]);
		await setupFlow(env, f.ui);
		const state = await load();
		const saved = state.config.status === "ok" ? state.config.config : undefined;
		expect(saved).toMatchObject({ docs: false, cleanup: true, rounds: 2, budget: current.budget!, disabledRoles: ["architect"] });
		expect(saved?.roles.implementer?.workers).toEqual({ min: 2, max: 7 });
		expect(saved?.roles.architect).toBeUndefined();
		// The primary is the recommendation's, from this catalog; the fallback the role had stays behind it.
		expect(saved?.roles.implementer?.models[0]).toStartWith("p");
		expect(saved?.roles.implementer?.models.slice(1)).toEqual(["zz/fb:low"]);
		expect(isApproved(state)).toBe(true);
		expect(f.selects.some(s => s.markdown?.includes(AUTO_DISCLOSURE))).toBe(false);
		expect(await autoChoice()).toBe("unset");
	});

	test("a first setup opens on what approval switches on beyond the models; a team that already has it is not told again", async () => {
		const first = scriptedUi([CANCEL]);
		await setupFlow(env, first.ui);
		const markdown = first.selects[0]!.markdown!;
		expect(markdown.startsWith(AUTO_DISCLOSURE)).toBe(true);
		// Cleanup deletes records: its own row says what it deletes.
		const lead = markdown.split("\n").find(line => line.includes(CLEANUP_WHAT))!;
		expect(lead).toStartWith("- 실행이 끝나면 정리: 켬");

		await approve({ ...TEAM, cleanup: true });
		const again = scriptedUi([CANCEL]);
		await setupFlow(env, again.ui);
		expect(again.selects[0]?.markdown).not.toContain(lead);

		await approve(TEAM);
		const off = scriptedUi([CANCEL]);
		await setupFlow(env, off.ui);
		expect(off.selects[0]?.markdown).not.toContain(lead);
	});

	test("a recommendation equal to the approved team asks for no approval, and 고급 설정 can still change it", async () => {
		const team = await recommended();
		await approve(team);
		const plain = scriptedUi([CLOSE]);
		await setupFlow(env, plain.ui);
		expect(plain.selects.map(select => select.options)).toEqual([[CHANGE_MODELS, CLOSE]]);

		const f = scriptedUi([ADVANCED, APPROVE]);
		const forms = withForms(f, form => (hasField(form, FIELD.rounds) ? { [FIELD.rounds]: 7 } : {}));
		await setupFlow(env, f.ui);
		expect(forms).toHaveLength(1);
		expect(f.selects[0]?.options).toEqual([CHANGE_MODELS, ADVANCED, CLOSE]);
		// Compared against the approved team: a diff, no first-approval disclosure.
		expect(f.selects[1]?.options).toEqual([APPROVE, CHANGE_MODELS, ADVANCED, CANCEL]);
		expect(f.selects[1]?.markdown).not.toContain(AUTO_DISCLOSURE);
		const state = await load();
		expect(state.config.status === "ok" && state.config.config).toEqual({ ...team, rounds: 7 });
		expect(await autoChoice()).toBe("unset");
	});

	test("모델 바꾸기 from the first card comes back to the same short card, still the first approval", async () => {
		const f = scriptedUi([CHANGE_MODELS, "구현", ROLE_MODEL, labelWith("beta-mid"), FIRST, DONE, APPROVE]);
		await setupFlow(env, f.ui);
		expect(f.selects[0]?.options).toEqual(CARD);
		expect(f.selects.at(-1)?.options).toEqual(CARD);
		expect(f.selects.at(-1)?.markdown?.startsWith(AUTO_DISCLOSURE)).toBe(true);
		expect(f.selects.at(-1)?.markdown).toContain("pb/beta-mid");
		const state = await load();
		expect(state.config.status === "ok" && state.config.config.roles.implementer?.models[0]).toStartWith("pb/beta-mid");
		expect(await autoChoice()).toBe("on");
	});

	test("Esc in the editor keeps the change for the card; 취소 there saves nothing", async () => {
		const f = scriptedUi([CHANGE_MODELS, "구현", ROLE_MODEL, labelWith("beta-mid"), FIRST, undefined, CANCEL]);
		await setupFlow(env, f.ui);
		expect(f.selects.at(-1)?.markdown).toContain("pb/beta-mid");
		await expectEmptySetup();
		expect(await autoChoice()).toBe("unset");
	});

	test("invalid advanced settings reopen with the errors; a valid answer comes back to the card", async () => {
		const f = scriptedUi([ADVANCED, APPROVE]);
		let calls = 0;
		const forms = withForms(f, () => (++calls === 1 ? { [FIELD.rounds]: 11 } : { [FIELD.rounds]: 3 }));
		await setupFlow(env, f.ui);
		expect(forms).toHaveLength(2);
		expect(forms[1]!.sections[0]!.blocks.some(block => block.kind === "list")).toBe(true);
		const state = await load();
		expect(state.config.status === "ok" && state.config.config.rounds).toBe(3);
	});

	test("no usable model: nothing is asked and nothing is saved", async () => {
		const f = scriptedUi();
		await setupFlow(project.env, f.ui);
		expect(f.selects).toEqual([]);
		expect(f.notes).toHaveLength(1);
		expect((await load()).config.status).toBe("missing");
	});
});

describe("automatic delegation", () => {
	test("a first approval initializes it only after the team is saved, with the disclosure first", async () => {
		const f = scriptedUi([APPROVE]);
		await setupFlow(env, f.ui);
		expect(f.selects).toHaveLength(1);
		expect(f.selects[0]?.markdown?.startsWith(AUTO_DISCLOSURE)).toBe(true);
		// The ordinary approval notice comes before the activation notice, which is the proof of the order.
		expect(f.notices.map(n => n.text)).toEqual([
			expect.stringContaining("팀 설정을 승인하고 저장했습니다"),
			expect.stringContaining("자동 위임을 켰습니다"),
		]);
		expect(await autoChoice()).toBe("on");
		expect(isApproved(await load())).toBe(true);
	});

	for (const refusal of ["owner moves before publish", "config path cannot be replaced"]) {
		test(`a refused first save (${refusal}) leaves consent pending for the next approval`, async () => {
			const state = await load();
			const file = configPath(state.sessionDir);
			const cannotWrite = refusal === "config path cannot be replaced";
			if (cannotWrite) await mkdir(file, { recursive: true });
			let checks = 0;
			await expect(approveAndSave(state, TEAM, { shadowedAgents: [] }, { live: () => cannotWrite || checks++ === 0 })).rejects.toThrow();
			expect(await state.store.list()).toEqual([]);
			expect(await state.store.snapshot(configHash(TEAM))).toBeUndefined();
			expect(await loadLastTeam(env.agentDir, state.store.targetKey)).toBeUndefined();
			if (cannotWrite) await rm(file, { recursive: true });
			expect((await load()).config.status).toBe("missing");
			expect(await autoChoice()).toBe("unset");

			const retry = scriptedUi([APPROVE]);
			await setupFlow(env, retry.ui);
			expect(retry.selects[0]?.markdown?.startsWith(AUTO_DISCLOSURE)).toBe(true);
			expect(isApproved(await load())).toBe(true);
			expect(await autoChoice()).toBe("on");
		});
	}

	test("cancelled or unanswered approvals save nothing and leave the choice unset", async () => {
		for (const answer of [CANCEL, undefined]) {
			const f = scriptedUi([answer]);
			await setupFlow(env, f.ui);
			expect(await autoChoice()).toBe("unset");
			expect((await load()).config.status).toBe("missing");
		}
		// An imported valid config: cancelling its approval is not an approval either.
		await editByHand(serializeConfig(TEAM));
		const g = scriptedUi([CANCEL]);
		await hubFlow(env, g.ui);
		expect(g.selects[0]?.markdown?.startsWith(AUTO_DISCLOSURE)).toBe(true);
		expect(await autoChoice()).toBe("unset");
		expect(isApproved(await load())).toBe(false);
	});

	test("an approval after 고급 설정 is still the first approval", async () => {
		const f = scriptedUi([ADVANCED, APPROVE]);
		const forms = withForms(f);
		await setupFlow(env, f.ui);
		expect(forms).toHaveLength(1);
		expect(f.selects.map(s => s.options)).toEqual([CARD_FORMS, CARD_FORMS]);
		expect(f.selects[1]?.markdown?.startsWith(AUTO_DISCLOSURE)).toBe(true);
		expect(await autoChoice()).toBe("on");
	});

	test("no recommended team can be built, so the editor fills the team and its approval still defaults on", async () => {
		// No candidate clears the roles' context floor, so there is no recommended team: the editor fills the required role.
		const small = { ...row("pz", "tiny", 0.1, 30), contextWindow: 64_000 };
		const tiny = { ...env, registry: { getAll: () => [small], getAvailable: () => [small] } };
		const g = scriptedUi([CHANGE_MODELS, "구현", "모델 고르기", DONE, APPROVE]);
		g.ui.pickModel = async () => ({ model: model("pz/tiny", { contextWindow: 64_000 }), effort: "low" });
		await setupFlow(tiny, g.ui);
		expect(g.selects[0]?.options).toEqual([CHANGE_MODELS, CANCEL]);
		// A role Storm had no candidate for asks for its first model.
		expect(g.selects[2]?.options).toEqual(["모델 고르기", "뒤로"]);
		expect(g.selects.at(-1)?.options).toEqual(CARD);
		expect(g.selects.at(-1)?.markdown?.startsWith(AUTO_DISCLOSURE)).toBe(true);
		expect(await autoChoice()).toBe("on");
		const state = await load();
		expect(isApproved(state)).toBe(true);
		expect(state.config.status === "ok" && state.config.config.roles.implementer?.models).toEqual(["pz/tiny:low"]);
		// The recommendation would have let other agents borrow the implementer's models; the filled team does too.
		expect(state.config.status === "ok" && state.config.config.fallbackRole).toBe("implementer");
	});

	test("an activation write failure keeps the approved team and says auto is not confirmed", async () => {
		const state = await load();
		const base = scriptedUi([APPROVE]);
		let denied = false;
		const ui: typeof base.ui = {
			...base.ui,
			notify(message, level) {
				base.ui.notify(message, level);
				if (!denied && message.includes("승인하고 저장했습니다")) {
					denied = true;
					chmodSync(state.sessionDir, 0o500);
				}
			},
		};
		try {
			await setupFlow(env, ui);
		} finally {
			chmodSync(state.sessionDir, 0o700);
		}
		expect(denied).toBe(true);
		expect(isApproved(await load())).toBe(true);
		expect(await autoChoice()).toBe("unset");
		expect(base.notices.at(-1)?.level).toBe("warning");
		expect(base.notices.at(-1)?.text).toContain("팀 설정은 저장했지만");
		expect(base.notices.at(-1)?.text).toContain("자동 위임");
	});

	test("an explicit off survives re-setup, reapproval and a deleted config", async () => {
		await setupFlow(env, scriptedUi([APPROVE]).ui);
		expect(await autoChoice()).toBe("on");
		await autoDelegationFlow(env, scriptedUi([AUTO.disable]).ui);
		expect(await autoChoice()).toBe("off");

		const again = scriptedUi([APPROVE]);
		await setupFlow(env, again.ui);
		expect(again.selects.some(s => s.markdown?.includes(AUTO_DISCLOSURE))).toBe(false);
		expect(await autoChoice()).toBe("off");

		await editByHand(serializeConfig({ ...TEAM, rounds: 9 }));
		const reapproved = scriptedUi([APPROVE]);
		await hubFlow(env, reapproved.ui);
		expect(reapproved.selects.some(s => s.markdown?.includes(AUTO_DISCLOSURE))).toBe(false);
		expect(await autoChoice()).toBe("off");

		await rm(configPath(project.sessionDir), { force: true });
		const recreated = scriptedUi([APPROVE]);
		await setupFlow(env, recreated.ui);
		expect(recreated.selects.some(s => s.markdown?.includes(AUTO_DISCLOSURE))).toBe(false);
		expect(await autoChoice()).toBe("off");
		expect(isApproved(await load())).toBe(true);
	});

	test("an on choice survives re-setup, reapproval and a deleted config", async () => {
		await setupFlow(env, scriptedUi([APPROVE]).ui);
		expect(await autoChoice()).toBe("on");
		const again = scriptedUi([APPROVE]);
		await setupFlow(env, again.ui);
		expect(again.selects.some(s => s.markdown?.includes(AUTO_DISCLOSURE))).toBe(false);
		expect(await autoChoice()).toBe("on");

		await editByHand(serializeConfig({ ...TEAM, rounds: 9 }));
		const reapproved = scriptedUi([APPROVE]);
		await hubFlow(env, reapproved.ui);
		expect(reapproved.selects.some(s => s.markdown?.includes(AUTO_DISCLOSURE))).toBe(false);
		expect(await autoChoice()).toBe("on");

		await rm(configPath(project.sessionDir), { force: true });
		const recreated = scriptedUi([APPROVE]);
		await setupFlow(env, recreated.ui);
		expect(recreated.selects.some(s => s.markdown?.includes(AUTO_DISCLOSURE))).toBe(false);
		expect(await autoChoice()).toBe("on");
		expect(isApproved(await load())).toBe(true);
	});

	test("a team approved outside setup has no saved auto choice; the hub offers the ordinary switch, not a migration", async () => {
		await approve(TEAM);
		const f = rowsUi(["닫기"]);
		await hubFlow(env, f.ui);
		expect(await autoChoice()).toBe("unset");
		const options = f.selects[0]!.options;
		expect(options).toEqual([STATUS_ROW, AUTO_ROW, SETTINGS, CLOSE]);
		expect(options).not.toContain("자동 위임으로 전환");
		expect(f.rows[0]?.find(row => row.label === AUTO_ROW)?.description).toBe("꺼짐");
		expect(f.selects[0]?.markdown).not.toContain("결정하면 다시 묻지 않습니다");
		// The status still says off; an absent choice is never turned into a yes by reading it.
		const status = scriptedUi();
		await statusFlow(env, status.ui);
		expect(status.selects).toEqual([]);
		expect(status.reports[0]?.markdown).toContain("자동 위임: 꺼짐");
		expect(await autoChoice()).toBe("unset");
	});

	test("an invalid saved auto file is untouched by setup; explicit /storm auto repairs it", async () => {
		const state = await load();
		await mkdir(state.sessionDir, { recursive: true });
		const file = path.join(state.sessionDir, "auto-delegation.json");
		const invalid = "{ not json";
		await writeFile(file, invalid);

		const setup = scriptedUi([APPROVE]);
		await setupFlow(env, setup.ui);
		expect(setup.selects[0]?.markdown).not.toContain(AUTO_DISCLOSURE);
		expect(await readFile(file, "utf8")).toBe(invalid);
		expect(await autoChoice()).toBe("invalid");

		const hub = scriptedUi(["닫기"]);
		await hubFlow(env, hub.ui);
		expect(await readFile(file, "utf8")).toBe(invalid);

		const repair = scriptedUi([AUTO.enable]);
		await autoDelegationFlow(env, repair.ui);
		expect(await autoChoice()).toBe("on");
		expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ enabled: true });
	});

	test("the old toggle labels still work and enable rechecks an approved team", async () => {
		await approve(TEAM);
		const f = scriptedUi([AUTO.enable]);
		await autoDelegationFlow(env, f.ui);
		expect(f.selects[0]?.options).toEqual([AUTO.enable, CANCEL]);
		expect(await autoChoice()).toBe("on");
		// The team approval is unchanged: the choice is a separate record, not a new config approval.
		expect((await load()).approval?.configHash).toBe(configHash(TEAM));

		const off = scriptedUi([AUTO.disable]);
		await autoDelegationFlow(env, off.ui);
		expect(off.selects[0]?.options).toEqual([AUTO.disable, CANCEL]);
		expect(await autoChoice()).toBe("off");

		await rm(path.join((await load()).sessionDir, "auto-delegation.json"), { force: true });
		const stale = scriptedUi([async () => {
			await editByHand(serializeConfig({ ...TEAM, rounds: 9 }));
			return AUTO.enable;
		}]);
		await autoDelegationFlow(env, stale.ui);
		expect(await autoChoice()).toBe("unset");
		expect(stale.notices.at(-1)?.level).toBe("warning");
		expect(stale.notices.at(-1)?.text).toContain("바뀌어");
	});

	test("a stale team cannot enable it, but an existing on choice can always be turned off", async () => {
		await approve(TEAM);
		await editByHand(serializeConfig({ ...TEAM, rounds: 9 }));
		const no = scriptedUi();
		await autoDelegationFlow(env, no.ui);
		expect(no.selects).toEqual([]);
		expect(no.reports).toHaveLength(1);
		expect(no.notices.at(-1)?.level).toBe("warning");
		expect(await autoChoice()).toBe("unset");

		for (const stale of [serializeConfig({ ...TEAM, rounds: 9 }), "{ not json"]) {
			await approve(TEAM);
			await autoDelegationFlow(env, scriptedUi([AUTO.enable]).ui);
			expect(await autoChoice()).toBe("on");
			await editByHand(stale);
			const off = scriptedUi([AUTO.disable]);
			await autoDelegationFlow(env, off.ui);
			expect(off.selects[0]?.options).toEqual([AUTO.disable, CANCEL]);
			expect(await autoChoice()).toBe("off");
		}
	});

	test("the hub entry carries the state on its row and opens the same consent", async () => {
		await approve(TEAM);
		await settleAuto(false);
		const f = rowsUi([AUTO_ROW, AUTO.enable]);
		await hubFlow(env, f.ui);
		expect(f.selects[0]?.options).toContain(AUTO_ROW);
		expect(f.rows[0]?.find(row => row.label === AUTO_ROW)?.description).toBe("꺼짐");
		expect(f.selects[1]?.options).toEqual([AUTO.enable, CANCEL]);
		expect(await autoChoice()).toBe("on");

		const g = rowsUi([AUTO_ROW, AUTO.disable]);
		await hubFlow(env, g.ui);
		expect(g.selects[0]?.options).toContain(AUTO_ROW);
		expect(g.rows[0]?.find(row => row.label === AUTO_ROW)?.description).toBe("켜짐");
		expect(g.selects[1]?.options).toEqual([AUTO.disable, CANCEL]);
		expect(await autoChoice()).toBe("off");
	});

	test("the same session keeps its team across a worktree switch but needs a new target approval; auto stays session-owned", async () => {
		await gitRepo(project.root);
		const other = path.join(project.tmp, "other-worktree");
		await git(project.root, "worktree", "add", "-b", "other", other);
		const otherEnv: FlowEnv = { ...env, cwd: other };
		await approve(TEAM);
		const f = scriptedUi([AUTO.enable]);
		await autoDelegationFlow(env, f.ui);
		const [before, otherState] = await Promise.all([load(), loadProjectState(otherEnv)]);
		// One native session: the team and the consent belong to it, wherever it works.
		expect(otherState.sessionDir).toBe(before.sessionDir);
		expect(otherState.config.status).toBe("ok");
		expect(await readAutoDelegationChoice(otherState.sessionDir)).toBe("on");
		// But the approval is bound to the target: the switch needs an explicit approval of the same team.
		expect(otherState.store.dir).not.toBe(before.store.dir);
		expect(isApproved(otherState)).toBe(false);
		expect(isApproved(before)).toBe(true);
		const approveHere = scriptedUi([APPROVE]);
		await hubFlow(otherEnv, approveHere.ui);
		expect(isApproved(await loadProjectState(otherEnv))).toBe(true);
		// The old target's approval was not revoked or inherited by the new one.
		expect(isApproved(await load())).toBe(true);
		const off = scriptedUi([AUTO.disable]);
		await autoDelegationFlow(otherEnv, off.ui);
		expect(await autoChoice()).toBe("off");
	});

	test("another native session in the same profile and worktree starts with no team, approval or consent", async () => {
		await approve(TEAM);
		const sibling = await loadProjectState(withSession(project, "session-sibling"));
		expect(sibling.sessionDir).not.toBe((await load()).sessionDir);
		expect(sibling.config.status).toBe("missing");
		expect(isApproved(sibling)).toBe(false);
		expect(await readAutoDelegationChoice(sibling.sessionDir)).toBe("unset");
	});
});

describe("status and agents", () => {
	const agent = agentEntry({ id: "agent-one", model: "a/i", startedAt: NOW - 600_000, lastActivityAt: NOW - 60_000, costUsd: 0.1 });

	/** A status with something to advise on everywhere: a shadowing definition, missing omp fallback chains, a newer install. */
	async function busyEnv(): Promise<{ env: FlowEnv; calls: { settings: number; omp: number } }> {
		const agents = path.join(project.root, ".omp", "agents");
		await mkdir(agents, { recursive: true });
		await writeFile(path.join(agents, "shadow-file.md"), "---\nname: storm-reviewer\ndescription: test reviewer\n---\nbody\n");
		const state = await load();
		await approveAndSave(state, TEAM, { shadowedAgents: state.shadows });
		const calls = { settings: 0, omp: 0 };
		return {
			calls,
			env: {
				...env,
				exec: (command, args, options) => {
					if (command === env.ompBin) calls.omp++;
					return env.exec(command, args, options);
				},
				ompSettings: async () => {
					calls.settings++;
					return { modelRoles: {}, fallbackChains: {} };
				},
				newerVersion: () => "99.0.0",
				// Every model logs in; isolation unread: the report still carries omp's fallback-chain advice.
				preflightHost: () => ({
					modes: () => undefined,
					isolation: async () => ({}),
					maxConcurrency: () => 4,
					workerThreads: () => 4,
					credentials: async selectors => ({ ok: new Set(selectors.map(s => s.toLowerCase())), slow: new Set() }),
					integration: false,
				}),
			},
		};
	}
	const sections = (md: string) => md.split("\n").filter(line => line.startsWith("### ")).length;

	test("the user's status is what /storm status shows: every section, the commands that fix things, and the one target it covers", async () => {
		const busy = await busyEnv();
		const text = await statusText(busy.env, { quota: true });
		expect(text).toContain(shortHash(configHash(TEAM)));
		expect(text).toContain("### 적용 범위");
		expect(text).toContain(project.root);
		expect(text).not.toContain((await load()).repo.repoId);
		for (const part of ["omp config set retry.fallbackChains", "99.0.0", "--max-cost", path.join(".omp", "agents", "shadow-file.md")]) expect(text).toContain(part);
		expect(busy.calls.settings).toBe(1);
		const f = scriptedUi();
		await statusFlow(busy.env, f.ui);
		expect(f.reports[0]?.markdown).toBe(text);
	});

	test("the tool's status is the same facts for the model: no advice to act on, no file paths, no CLI call, and no section whose data was not read", async () => {
		const busy = await busyEnv();
		const text = await statusText(busy.env, { quota: false });
		expect(text).toContain(shortHash(configHash(TEAM)));
		for (const part of ["omp config", "99.0.0", "/restart", "--max-cost", "maxCost", project.tmp, "shadow-file.md", path.sep + ".omp"]) expect(text).not.toContain(part);
		// The shadowing definition is still named: which agent, defined where.
		expect(text.split("\n").filter(line => line.includes("storm-reviewer") && !line.includes("b/r"))).toHaveLength(1);
		expect(busy.calls).toEqual({ settings: 0, omp: 0 });
		// Against the user's report: quota, usage advice and storage sections are gone; the stats DB is absent here, so neither has a usage section.
		const full = await statusText(busy.env, { quota: true });
		expect(sections(text)).toBeLessThan(sections(full));
		expect(full.split("\n").filter(line => line.startsWith("### "))).toEqual(expect.arrayContaining(text.split("\n").filter(line => line.startsWith("### "))));
	});

	test("the model reads the durable handoff only for the selected or idle native target", async () => {
		await gitRepo(project.root);
		const other = path.join(project.tmp, "other-worktree");
		await git(project.root, "worktree", "add", "-b", "other", other);
		await approve(TEAM);
		const state = await load();
		const previous = runRecord({
			runId: "run-20261120-090000-abcd",
			status: "done",
			endReason: "verified",
			endedAt: new Date(NOW - 60_000).toISOString(),
			task: "Prepare the deployment health checklist",
			request: "Prepare the deployment health checklist",
		});
		await writeRun(state.sessionDir, previous);
		const status = async (context: FlowEnv) => statusText(context, { quota: false });
		expect(await status(env)).not.toContain(previous.task);
		await noteResumePointer(state.sessionDir, state.repo, previous);
		expect(await status(env)).toContain(previous.task);
		expect(await status({ ...env, cwd: other })).not.toContain(previous.task);
		const active = runRecord({ runId: "run-20261120-093000-bcde", status: "running" });
		expect(await status({ ...env, activeRun: () => active })).not.toContain(previous.task);
		expect(await status({ ...env, activeRun: () => ({ ...active, followUpOf: previous.runId }) })).toContain(previous.task);
	});

	test("the user's storage inventory scans the named project session dir and the model receives none of it", async () => {
		await approve(TEAM);
		const projectDir = path.join(env.agentDir, "sessions", "proj");
		const artifactsDir = path.join(projectDir, "sess");
		await mkdir(artifactsDir, { recursive: true });
		await writeFile(`${artifactsDir}.jsonl`, "parent");
		await writeFile(path.join(artifactsDir, "Legacy.jsonl"), "legacy");
		const scoped: FlowEnv = { ...env, ompSessionDir: projectDir };
		const full = await statusText(scoped, { quota: true });
		expect(full).toContain("소유 미상");
		expect(full).toContain("자동 삭제하지 않음");
		expect(full).not.toContain(projectDir);
		// No storage section enters the model's context.
		const model = await statusText(scoped, { quota: false });
		expect(model).not.toContain("저장 공간");
		expect(model).not.toContain("소유 미상");
	});

	test("the user status puts the active run's state and details before the team, and claims no phase that was not given", async () => {
		const run = runRecord({
			status: "running",
			turns: 1,
			maxRounds: 4,
			costUsd: 1.25,
			budget: { perRunUsd: 5, onExceed: "stop" },
			agents: [agentEntry({ state: "running", review: { reviews: 1, passed: 1, failed: 0, findings: [0, 0, 0, 0] } })],
		});
		const text = await statusText({ ...env, activeRun: () => run }, { quota: true });
		const lines = text.split("\n");
		expect(lines[0]).toStartWith(STORM_MARK);
		expect(lines[0]).toContain("실행 중");
		expect(text.split(STORM_MARK)).toHaveLength(2);
		expect(text.indexOf("### 실행 중")).toBeLessThan(text.indexOf("### 팀 설정"));
		expect(text).toContain("2/4라운드");
		expect(text).toContain("지출 $1.2500 / 예산 $5");
		expect(text).toContain("리뷰 1회");
		// Without the controller's live phase no phase name is invented.
		expect(text).not.toContain(RUN_APPEARANCE.verifying.label);
		expect(text).not.toContain(RUN_APPEARANCE.workers.label);

		const phased = await statusText({ ...env, activeRun: () => run, activePhase: () => "verifying" }, { quota: true });
		expect(phased.split("\n")[0]).toContain(RUN_APPEARANCE.verifying.label);

		// A planned review lane is not evidence of a review, and a plan never becomes a check result.
		const planned = {
			...run,
			agents: [],
			plan: { lanes: [{ name: "review", kind: "review" as const, role: "reviewer" }], workers: { reviewer: 1 }, submittedAt: "2026-11-20T09:00:00.000Z" },
		};
		const unproven = await statusText({ ...env, activeRun: () => planned }, { quota: true });
		expect(unproven).not.toContain("- 리뷰: 없음");
		expect(unproven).not.toContain("리뷰 1회");
		expect(unproven).not.toContain("검사 결과");
	});

	test("a current OMP mode explains why an approved team's automatic delegation is blocked", async () => {
		await approve(TEAM);
		await writeAutoDelegation((await load()).sessionDir, true);
		const reason = "omp 계획 모드가 켜져 있습니다. 계획 모드를 끝낸 뒤 다시 요청하세요.";
		const blocked = { ...env, autoModeProblem: () => reason };
		const full = await statusText(blocked, { quota: true });
		expect(full.split("\n").slice(0, 2)).toEqual([
			expect.stringContaining("자동 위임 막힘"),
			`- 다음: ${reason}`,
		]);
		expect(full).toContain("켜짐 · 실행 차단");
		const model = await statusText(blocked, { quota: false });
		expect(model).not.toContain(reason);
		const hub = rowsUi(["닫기"]);
		await hubFlow(blocked, hub.ui);
		expect(hub.selects[0]?.markdown).toContain(`- 다음: ${reason}`);
		expect(hub.rows[0]?.find(row => row.label === AUTO_ROW)?.description).toBe("켜짐 · 실행 차단");
	});

	test("an idle status puts the present state and its real next action before the team sections", async () => {
		const text = await statusText(env, { quota: true });
		const lines = text.split("\n");
		expect(lines[0]).toStartWith(STORM_MARK);
		expect(lines[0]).toContain("설정 없음");
		expect(text.split(STORM_MARK)).toHaveLength(2);
		expect(lines[1]).toBe("- 다음: `/storm`에서 팀 설정");
		expect(text.indexOf("- 다음:")).toBeLessThan(text.indexOf("### 팀 설정"));
	});

	test("agentsFlow shows the active graph lane beside its worker without opening a choice", async () => {
		await approve(TEAM);
		const f = scriptedUi();
		const active = runRecord({ runId: "run-20261120-093000-bcde", status: "running" });
		await agentsFlow({
			...env,
			activeRun: () => active,
			agents: () => [{ ...agent, runId: active.runId }],
			activeLanes: runId => runId !== active.runId ? undefined : [
				{ name: "FullLaneName", label: "조사", slot: 8, agent: agent.id, dependsOn: [], spans: [{ from: 0, state: "running" }] },
			],
		}, f.ui);
		expect(f.reports).toHaveLength(1);
		expect(f.reports[0]?.markdown).toContain("agent-one · #9 레인 FullLaneName");
		expect(f.reports[0]?.markdown).not.toContain("|");
		expect(f.selects).toEqual([]);
	});
});

describe("/storm menu", () => {
	test("an approved team: the status panel and the menu, with rollback in 설정 only when an earlier approval exists", async () => {
		await approve(TEAM);
		await settleAuto(false);
		const f = rowsUi([SETTINGS, CLOSE]);
		expect(await hubFlow(env, f.ui)).toBe(false);
		expect(f.selects[0]?.options).toEqual([STATUS_ROW, AUTO_ROW, SETTINGS, CLOSE]);
		expect(f.selects[0]?.markdown).toContain(shortHash(configHash(TEAM)));
		expect(f.rows[0]?.find(row => row.label === AUTO_ROW)?.description).toBe("꺼짐");
		expect(f.rows[0]?.find(row => row.label === STATUS_ROW)?.description).toBe("/storm status");
		// Storage belongs to /storm status, not this panel: the hub neither shows nor scans it.
		expect(f.selects[0]?.markdown).not.toContain("저장:");
		expect(f.selects[0]?.markdown).not.toContain("b/r");
		// No resume pointer: the hub does not claim a resumable run.
		expect(f.selects[0]?.markdown?.split("\n")[0]).toStartWith(STORM_MARK);
		expect(f.selects[0]?.markdown).not.toContain("이어가기 가능");
		expect(f.selects[1]?.options).toEqual([EDIT_MODELS, MODEL_CHECK, SETUP_ROW, RESET_ROW, CLOSE]);

		await approve({ ...TEAM, rounds: 2 });
		const g = rowsUi([SETTINGS, CLOSE]);
		await hubFlow(env, g.ui);
		expect(g.selects[0]?.options).toEqual([STATUS_ROW, AUTO_ROW, SETTINGS, CLOSE]);
		expect(g.rows[0]?.find(row => row.label === SETTINGS)?.description).toBe("모델 · 팀 · 되돌리기 · 초기화");
		expect(g.selects[1]?.options).toEqual([EDIT_MODELS, MODEL_CHECK, SETUP_ROW, ROLLBACK, RESET_ROW, CLOSE]);
		// The worker finder joins the menu while the session has subagents.
		const h = rowsUi([FIND_WORKER]);
		await hubFlow({ ...env, agents: () => [agentEntry()] }, h.ui);
		expect(h.selects[0]?.options).toEqual([STATUS_ROW, FIND_WORKER, AUTO_ROW, SETTINGS, CLOSE]);
		expect(h.reports).toHaveLength(1);
	});

	test("전체 현황 opens the full read-only status without deciding automatic delegation", async () => {
		await approve(TEAM);
		const f = rowsUi([STATUS_ROW]);
		await hubFlow(env, f.ui);
		expect(f.selects).toHaveLength(1);
		expect(f.rows[0]?.find(row => row.label === STATUS_ROW)?.description).toBe("/storm status");
		expect(f.reports).toHaveLength(1);
		expect(f.reports[0]?.markdown).toContain("### 역할별 모델");
		expect(f.reports[0]?.markdown).toContain("### 저장 공간");
		expect(await autoChoice()).toBe("unset");
	});

	test("rollback from the menu puts the earlier approved team back", async () => {
		await approve(TEAM);
		await settleAuto(false);
		await approve({ ...TEAM, rounds: 2 });
		const f = scriptedUi([SETTINGS, ROLLBACK, FIRST, FIRST]);
		await hubFlow(env, f.ui);
		const state = await load();
		expect(state.config.status === "ok" && state.config.config).toEqual(TEAM);
		expect(isApproved(state)).toBe(true);
	});

	test("an earlier approval whose stored copy no longer matches its hash is not offered: it would restore what nobody approved", async () => {
		const hash = await approve(TEAM);
		await settleAuto(false);
		await approve({ ...TEAM, rounds: 2 });
		const store = (await load()).store;
		await writeFile(path.join(store.dir, "snapshots", `${hash.slice(hash.indexOf(":") + 1)}.json`), serializeConfig({ ...TEAM, rounds: 7 }));
		const f = scriptedUi([SETTINGS, CLOSE]);
		await hubFlow(env, f.ui);
		// 설정 without the way back.
		expect(f.selects[1]?.options).toEqual([EDIT_MODELS, MODEL_CHECK, SETUP_ROW, RESET_ROW, CLOSE]);
	});

	test("a file changed while the rollback dialogs are open is not overwritten", async () => {
		await approve(TEAM);
		await settleAuto(false);
		await approve({ ...TEAM, rounds: 2 });
		const pulled = serializeConfig({ ...TEAM, rounds: 9 });
		const f = scriptedUi([
			SETTINGS,
			ROLLBACK,
			FIRST,
			async options => {
				await editByHand(pulled);
				return options[0];
			},
		]);
		await hubFlow(env, f.ui);
		expect(await fileText()).toBe(pulled);
	});
});

describe("ended trials", () => {
	const trial: TrialConfig = {
		id: "reviewer-c-j-20261110T000000Z",
		role: "reviewer",
		model: "c/j",
		share: 0.5,
		maxSpawns: 10,
		startsAt: "2026-11-10T00:00:00.000Z",
		endsAt: "2026-11-17T00:00:00.000Z",
		budgetUsd: 5,
	};
	const withTrial: StormConfig = { ...TEAM, trials: [trial] };

	test("keeping the current model removes the trial and saves at once: one dialog, then the menu with the new config", async () => {
		await approve(withTrial);
		await settleAuto(false);
		const f = scriptedUi([SECOND, SETTINGS, CLOSE]);
		await hubFlow(env, f.ui);
		// Adopt, keep or later; then the menu, whose 설정 now has the trial's config as an earlier approval to go back to.
		expect(f.selects).toHaveLength(3);
		expect(f.selects[2]?.options).toContain(ROLLBACK);
		expect(f.selects[0]?.options).not.toContain(APPROVE);
		const state = await load();
		expect(state.config.status === "ok" && state.config.config).toEqual(TEAM);
		expect(isApproved(state)).toBe(true);
		expect(f.selects[1]?.markdown).toContain(shortHash(configHash(TEAM)));
	});

	test("adopting the candidate goes through the approval dialog; cancelling there keeps everything", async () => {
		await approve(withTrial);
		const no = scriptedUi([FIRST, CANCEL, LAST]);
		await hubFlow(env, no.ui);
		expect(no.selects[1]?.options).toEqual([APPROVE, CANCEL]);
		expect((await load()).config).toMatchObject({ hash: configHash(withTrial) });

		const yes = scriptedUi([FIRST, APPROVE, LAST]);
		await hubFlow(env, yes.ui);
		expect(yes.selects[1]?.markdown).toContain("b/r → c/j:high, b/r");
		const state = await load();
		expect(state.config.status === "ok" && state.config.config).toEqual({ ...TEAM, roles: { ...TEAM.roles, reviewer: { ...TEAM.roles.reviewer!, models: ["c/j:high", "b/r"] } } });
		expect(isApproved(state)).toBe(true);
	});

	test("keeping the current model does not overwrite a file changed while the dialog was open", async () => {
		await approve(withTrial);
		const pulled = serializeConfig({ ...withTrial, rounds: 9 });
		const f = scriptedUi([
			async options => {
				await editByHand(pulled);
				return options[1];
			},
			LAST,
		]);
		await hubFlow(env, f.ui);
		expect(await fileText()).toBe(pulled);
		expect((await (await load()).store.list()).map(r => r.configHash)).toEqual([configHash(withTrial)]);
	});

	test("deciding later changes nothing and the menu follows", async () => {
		await approve(withTrial);
		const f = scriptedUi([THIRD, LAST]);
		await hubFlow(env, f.ui);
		expect(f.selects).toHaveLength(2);
		expect((await load()).config).toMatchObject({ hash: configHash(withTrial) });
	});

	test("a running trial is not asked about, and /storm status never asks", async () => {
		await approve({ ...TEAM, trials: [{ ...trial, endsAt: "2026-11-30T00:00:00.000Z" }] });
		const f = scriptedUi([LAST]);
		await hubFlow(env, f.ui);
		expect(f.selects).toHaveLength(1);

		await approve(withTrial);
		const s = scriptedUi();
		await statusFlow(env, s.ui);
		expect(s.selects).toEqual([]);
		expect(s.reports).toHaveLength(1);
		expect(s.reports[0]?.markdown).toContain("c/j");
	});
});

describe("stale dialog owner", () => {
	test("a setup approval after a switch writes no config, approval or auto consent", async () => {
		await approve(TEAM);
		let live = true;
		const f = scriptedUi([
			options => {
				live = false;
				return options[0]!;
			},
		]);
		await setupFlow({ ...env, stillOwner: () => live }, f.ui);
		const after = await load();
		expect(after.config.status === "ok" && after.config.hash).toBe(configHash(TEAM));
		expect((await after.store.list()).map(record => record.configHash)).toEqual([configHash(TEAM)]);
		expect(isApproved(after)).toBe(true);
		expect(await autoChoice()).toBe("unset");
		expect(f.notices.at(-1)?.text).toContain("대화가 바뀌어");
	});

	test("an unapproved team's approval dialog after a switch approves nothing", async () => {
		await approve(TEAM);
		const edited = { ...TEAM, rounds: 9 };
		await editByHand(serializeConfig(edited));
		let live = true;
		const f = scriptedUi([
			options => {
				live = false;
				return options[0]!;
			},
		]);
		await hubFlow({ ...env, stillOwner: () => live }, f.ui);
		const after = await load();
		expect(after.config.status === "ok" && after.config.hash).toBe(configHash(edited));
		expect(after.approval).toBeUndefined();
		expect((await after.store.list()).map(record => record.configHash)).toEqual([configHash(TEAM)]);
		expect(f.notices.at(-1)?.text).toContain("대화가 바뀌어");
	});

	test("an auto consent dialog after a switch writes no choice", async () => {
		await approve(TEAM);
		let live = true;
		const f = scriptedUi([
			() => {
				live = false;
				return AUTO.enable;
			},
		]);
		await autoDelegationFlow({ ...env, stillOwner: () => live }, f.ui);
		expect(await autoChoice()).toBe("unset");
		expect(f.notices.at(-1)?.text).toContain("대화가 바뀌어");
	});

	test("a rollback confirmed after a switch restores nothing", async () => {
		await approve(TEAM);
		const newer = { ...TEAM, rounds: 2 };
		await approve(newer);
		let live = true;
		const f = scriptedUi([
			SETTINGS,
			ROLLBACK,
			FIRST,
			options => {
				live = false;
				return options[0]!;
			},
		]);
		await hubFlow({ ...env, stillOwner: () => live }, f.ui);
		const after = await load();
		expect(after.config.status === "ok" && after.config.hash).toBe(configHash(newer));
		expect((await after.store.list()).length).toBe(2);
		expect(f.notices.at(-1)?.text).toContain("대화가 바뀌어");
	});
});

describe("resuming the last run", () => {
	const resumable = (over: Partial<RunRecord> = {}): RunRecord =>
		runRecord({
			runId: "run-20261119-090000-aaaa",
			startedAt: "2026-11-19T09:00:00.000Z",
			endedAt: "2026-11-19T09:30:00.000Z",
			status: "stopped",
			endReason: "interrupted",
			turns: 2,
			maxRounds: 4,
			task: "resume-unique-request",
			request: "resume-unique-request",
			...over,
		});
	/** The representative target of this project: approval and resume authority, never a storage key. */
	const target = async () => {
		const state = await load();
		return { repoId: state.repo.repoId, root: state.repo.root };
	};
	/** The record and this session's target entry for it: what a real start leaves behind. */
	const plant = async (run: RunRecord): Promise<void> => {
		const state = await load();
		await writeRun(state.sessionDir, run);
		await noteResumePointer(state.sessionDir, { repoId: state.repo.repoId, root: state.repo.root }, run);
	};
	/** A start that records its spec and answers with `result`. */
	const starter = (started: RunSpec[], result: RunRequestResult = { ok: true, runId: "run-new" }) => {
		return async (spec: RunSpec): Promise<RunRequestResult> => {
			started.push(spec);
			return result;
		};
	};

	test("a resumable last run is the menu's first option, described once on its row", async () => {
		await approve(TEAM);
		await settleAuto(false);
		const run = resumable();
		await plant(run);
		const started: RunSpec[] = [];
		const f = rowsUi([FIRST]);
		await hubFlow({ ...env, startRun: starter(started) }, f.ui);
		// The one option more than the menu without a resumable run, and it comes first.
		expect(f.selects[0]?.options).toEqual([RESUME_ROW, STATUS_ROW, AUTO_ROW, SETTINGS, CLOSE]);
		expect(started).toEqual([{ task: run.request!, resumeOf: run.runId }]);
		const resumeRow = f.rows[0]?.find(row => row.label === RESUME_ROW);
		expect(resumeRow?.description).toContain("resume-unique-request");
		expect(resumeRow?.description).toContain("사용자가 중단");
		// The same run is the latest finished one, so it is not repeated above the menu as last-run data.
		expect(f.selects[0]?.markdown).not.toContain("resume-unique-request");
		expect(f.selects[0]?.markdown).not.toContain(run.runId);
		// The trusted resume candidate is the hub's present state; no second lookup invents it.
		expect(f.selects[0]?.markdown?.split("\n")[0]).toStartWith(STORM_MARK);
		expect(f.selects[0]?.markdown).toContain("이어가기 가능");
		expect(f.notices).toEqual([]);
	});

	test("a newer finished run stays visible when an older one is the resume candidate", async () => {
		await approve(TEAM);
		await settleAuto(false);
		const older = resumable();
		await plant(older);
		const newer = runRecord({
			runId: "run-20261119-120000-bbbb",
			startedAt: "2026-11-19T12:00:00.000Z",
			endedAt: "2026-11-19T12:30:00.000Z",
			status: "done",
			endReason: "verified",
			turns: 3,
			maxRounds: 4,
			task: "newer-done",
			request: "newer-done",
		});
		await writeRun((await load()).sessionDir, newer);
		const f = rowsUi([LAST]);
		await hubFlow({ ...env, startRun: starter([]) }, f.ui);
		expect(f.selects[0]?.options).toEqual([RESUME_ROW, STATUS_ROW, AUTO_ROW, SETTINGS, CLOSE]);
		// The most recent finished run is shown, even though an older run is the one to continue.
		expect(f.selects[0]?.markdown).toContain(newer.runId);
		const resumeRow = f.rows[0]?.find(row => row.label === RESUME_ROW);
		expect(resumeRow?.description).toContain("resume-unique-request");
		expect(resumeRow?.description).toContain("사용자가 중단");
	});

	test("a resume chosen or requested after a switch is not started", async () => {
		await approve(TEAM);
		await settleAuto(false);
		await plant(resumable());
		const started: RunSpec[] = [];
		let live = true;
		const f = scriptedUi([
			options => {
				live = false;
				return options[0]!;
			},
		]);
		await hubFlow({ ...env, startRun: starter(started), stillOwner: () => live }, f.ui);
		expect(started).toEqual([]);
		expect(f.notices.at(-1)?.text).toContain("대화가 바뀌어");

		const g = scriptedUi();
		await resumeFlow({ ...env, startRun: starter(started), stillOwner: () => false }, g.ui);
		expect(started).toEqual([]);
		expect(g.notices.at(-1)?.text).toContain("대화가 바뀌어");
	});

	test("a start refusal from the menu is a warning", async () => {
		await approve(TEAM);
		await settleAuto(false);
		await plant(resumable());
		const f = scriptedUi([FIRST]);
		await hubFlow({ ...env, startRun: starter([], { ok: false, reason: "run-active" }) }, f.ui);
		expect(f.notices).toHaveLength(1);
		expect(f.notices[0]?.level).toBe("warning");
		expect(f.notices[0]?.text).toContain("run-active");
	});

	test("a last run that ended, or no way to start one, leaves the menu as it was", async () => {
		await approve(TEAM);
		await settleAuto(false);
		for (const [runId, over] of [
			["run-20261119-100000-aaaa", { status: "done", endReason: "verified" }],
			["run-20261119-100001-aaaa", { status: "ended", endReason: "no-changes" }],
		] as const) {
			await writeRun((await load()).sessionDir, resumable({ runId, ...over }));
			const started: RunSpec[] = [];
			const f = scriptedUi([LAST]);
			await hubFlow({ ...env, startRun: starter(started) }, f.ui);
			expect(f.selects[0]?.options).toEqual([STATUS_ROW, AUTO_ROW, SETTINGS, CLOSE]);
			expect(started).toEqual([]);
		}
		// A resumable run, but this caller cannot start one.
		await writeRun((await load()).sessionDir, resumable({ runId: "run-20261119-110000-aaaa" }));
		const f = scriptedUi([LAST]);
		await hubFlow(env, f.ui);
		expect(f.selects[0]?.options).toEqual([STATUS_ROW, AUTO_ROW, SETTINGS, CLOSE]);
	});

	test("a planted record without a pointer, a pointer for another run, or an edited request is not offered", async () => {
		await approve(TEAM);
		await settleAuto(false);
		const run = resumable();
		await writeRun((await load()).sessionDir, run);
		/** Neither the menu nor the classifier path starts anything. */
		const notOffered = async (): Promise<void> => {
			const started: RunSpec[] = [];
			const f = scriptedUi([LAST]);
			await hubFlow({ ...env, startRun: starter(started) }, f.ui);
			expect(f.selects[0]?.options).toEqual([STATUS_ROW, AUTO_ROW, SETTINGS, CLOSE]);
			expect(started).toEqual([]);
			const g = scriptedUi();
			await resumeFlow({ ...env, startRun: starter(started) }, g.ui);
			expect(started).toEqual([]);
			expect(g.notices).toHaveLength(1);
		};
		await notOffered();
		// The pointer names a different run.
		await noteResumePointer((await load()).sessionDir, await target(), resumable({ runId: "run-20261119-095000-bbbb" }));
		await notOffered();
		// The pointer is right but the request was rewritten after the run.
		await noteResumePointer((await load()).sessionDir, await target(), run);
		await writeRun((await load()).sessionDir, resumable({ request: "edited-request", task: "edited-request" }));
		await notOffered();
	});

	test("the old run's limits are carried into the resume spec", async () => {
		await approve(TEAM);
		const run = resumable({ limits: { rounds: 3, minutes: 20 } });
		await plant(run);
		const started: RunSpec[] = [];
		const f = scriptedUi([FIRST]);
		await hubFlow({ ...env, startRun: starter(started) }, f.ui);
		expect(started).toEqual([{ task: run.request!, resumeOf: run.runId, rounds: 3, minutes: 20 }]);
	});

	test("resumeFlow starts the last resumable run; without one it starts nothing and notifies once", async () => {
		await approve(TEAM);
		const started: RunSpec[] = [];
		const none = scriptedUi();
		await resumeFlow({ ...env, startRun: starter(started) }, none.ui);
		expect(started).toEqual([]);
		expect(none.selects).toEqual([]);
		expect(none.notices).toHaveLength(1);

		const run = resumable();
		await plant(run);
		const f = scriptedUi();
		await resumeFlow({ ...env, startRun: starter(started) }, f.ui);
		expect(started).toEqual([{ task: run.request!, resumeOf: run.runId }]);
		expect(f.selects).toEqual([]);
		expect(f.notices).toEqual([]);
	});

	test("what the user typed when asking to resume becomes the note", async () => {
		await approve(TEAM);
		const run = resumable();
		await plant(run);
		const started: RunSpec[] = [];
		const f = scriptedUi();
		const said = "이어서 하되\nX는 빼고";
		await resumeFlow({ ...env, startRun: starter(started) }, f.ui, said);
		expect(started).toEqual([{ task: run.request!, resumeOf: run.runId, resumeNote: said }]);
		expect(f.selects).toEqual([]);
		expect(f.notices).toEqual([]);
	});

	test("/storm reset removes this session's resume pointer; the approval prune keeps it", async () => {
		await approve(TEAM);
		const state = await load();
		const run = resumable();
		await noteResumePointer(state.sessionDir, await target(), run);
		await state.store.prune(configHash(TEAM));
		expect(await readFile(resumePointerFile(state.sessionDir), "utf8")).toContain(run.runId);
		const f = scriptedUi([FIRST]);
		await resetFlow(env, f.ui);
		await expect(readFile(resumePointerFile(state.sessionDir), "utf8")).rejects.toThrow();
	});

	test("resume entries are per target and per session: reset removes only this session's store", async () => {
		await approve(TEAM);
		const state = await load();
		const run = resumable();
		const otherRoot = path.join(project.tmp, "other-worktree");
		const other = resumable({ runId: "run-20261119-095500-bbbb" });
		await noteResumePointer(state.sessionDir, { repoId: state.repo.repoId, root: state.repo.root }, run);
		await noteResumePointer(state.sessionDir, { repoId: "git-other-000000000000000000000000", root: otherRoot }, other);
		// One session store, but a run is offered only to the target that started it.
		expect((await resumeCandidate(state.sessionDir, { repoId: state.repo.repoId, root: state.repo.root }, run))?.runId).toBe(run.runId);
		expect(await resumeCandidate(state.sessionDir, { repoId: state.repo.repoId, root: state.repo.root }, other)).toBeUndefined();
		// A sibling session has its own pointer and is not touched by this session's reset.
		const sibling = await loadProjectState(withSession(project, "session-sibling-resume"));
		await noteResumePointer(sibling.sessionDir, { repoId: sibling.repo.repoId, root: sibling.repo.root }, other);

		const f = scriptedUi([FIRST]);
		await resetFlow(env, f.ui);
		await expect(readFile(resumePointerFile(state.sessionDir), "utf8")).rejects.toThrow();
		expect(await readFile(resumePointerFile(sibling.sessionDir), "utf8")).toContain(other.runId);
	});

	test("a run in progress hides the resume row: picking it could only be refused", async () => {
		await approve(TEAM);
		await settleAuto(false);
		await plant(resumable());
		const started: RunSpec[] = [];
		const f = rowsUi([LAST]);
		await hubFlow({ ...env, startRun: starter(started), activeRun: () => runRecord({ runId: "run-live", status: "running" }) }, f.ui);
		expect(f.rows[0]?.some(row => row.label === RESUME_ROW)).toBe(false);
		expect(started).toEqual([]);
	});
});

describe("0.32.1: what the start flows promise", () => {
	/** A session whose routed definitions cannot be attested: the live discovery handle is missing. */
	const blind = (): FlowEnv => ({ ...env, discovery: undefined });
	const warnings = (f: ScriptedUi) => f.notices.filter(notice => notice.level === "warning");

	test("with a definition nobody can attest, no route offers or writes an approval, and each says why once", async () => {
		const state = await loadProjectState(blind());
		expect(state.shadows.some(shadow => shadow.sha256 === "")).toBe(true);
		// The recommendation.
		const setup = scriptedUi([APPROVE]);
		await hubFlow(blind(), setup.ui);
		expect(setup.selects).toEqual([]);
		expect(warnings(setup)).toHaveLength(1);
		expect(warnings(setup)[0]?.text).toContain("확인할 수 없는 역할 정의");
		// The last team.
		const legacy = lastTeamPath(env.agentDir, state.store.targetKey);
		await mkdir(path.dirname(legacy), { recursive: true });
		await writeFile(legacy, JSON.stringify({ schema: "storm.last-team/v1", savedAt: new Date().toISOString(), config: TEAM }));
		const last = scriptedUi([APPROVE]);
		await hubFlow(blind(), last.ui);
		expect(last.selects).toEqual([]);
		expect(warnings(last)).toHaveLength(1);
		// A config written by hand.
		await editByHand(serializeConfig(TEAM));
		const unapproved = scriptedUi([APPROVE]);
		await hubFlow(blind(), unapproved.ui);
		expect(unapproved.selects).toEqual([]);
		expect(warnings(unapproved)).toHaveLength(1);
		// The storm tool's proposals share the decision path.
		const asked: string[] = [];
		const decided = await decideProposal(
			{ ui: { ...scriptedUi().ui, select: async title => (asked.push(title), APPROVE) }, loadState: () => loadProjectState(blind()), approveAndSave: async () => "never" },
			await loadProjectState(blind()),
			{ kind: "setup", summary: "tool", config: { ...TEAM, rounds: 3 } },
		);
		expect(decided.outcome).toBe("rejected");
		expect(asked).toEqual([]);
		// Nothing was approved, switched on or suggested.
		const after = await loadProjectState(blind());
		expect(await after.store.list()).toEqual([]);
		expect(await autoChoice()).toBe("unset");
		expect((await loadLastTeam(env.agentDir, state.store.targetKey))?.config).toEqual(TEAM);
	});

	test("rollback offers no approval that misses today's definitions; cancelling the error dialog says nothing changed", async () => {
		await approve(TEAM);
		const agents = path.join(project.root, ".omp", "agents");
		await mkdir(agents, { recursive: true });
		await writeFile(path.join(agents, "shadow-file.md"), "---\nname: storm-reviewer\ndescription: test reviewer\n---\nbody\n");
		expect((await load()).shadows.length).toBeGreaterThan(0);
		await editByHand("{");
		const f = scriptedUi([LAST]);
		await hubFlow(env, f.ui);
		expect(f.selects[0]?.options).toEqual(["팀 다시 설정", CANCEL]);
		expect(f.notes.at(-1)).toContain("바뀐 것이 없습니다");
	});

	test("after a rollback the repository's carry record is the team in force", async () => {
		await gitRepo(project.root);
		const tui: FlowEnv = {
			...env,
			tui: true,
			carryAuth: async selectors => ({ ok: new Set(selectors.map(selector => selector.toLowerCase())), slow: new Set() }),
		};
		const first = await loadProjectState(tui);
		await approveAndSave(first, TEAM, { shadowedAgents: [] }, { carry: true });
		await settleAuto(false);
		await approveAndSave(await loadProjectState(tui), { ...TEAM, rounds: 2 }, { shadowedAgents: [] }, { carry: true });
		const recorded = async () => {
			const decision = await readCarry({
				agentDir: tui.agentDir,
				repo: (await loadProjectState(tui)).repo,
				target: project.root,
				shadows: [],
				...(tui.carryAuth ? { credentials: tui.carryAuth } : {}),
			});
			return decision.outcome === "import" ? decision.config : undefined;
		};
		expect(await recorded()).toEqual({ ...TEAM, rounds: 2 });
		await hubFlow(tui, scriptedUi([SETTINGS, ROLLBACK, FIRST, FIRST]).ui);
		const state = await loadProjectState(tui);
		expect(state.config.status === "ok" && state.config.config).toEqual(TEAM);
		expect(await recorded()).toEqual(TEAM);
	});

	test("cancelling the dialog for a team Storm cannot recommend says nothing changed", async () => {
		// A model whose window fits no role: nothing to recommend, yet the native picker could still pick one.
		const tight = [{ ...row("pa", "alpha-tight", 1, 50), contextWindow: 8_000 }];
		const f = scriptedUi([CANCEL]);
		f.ui.form = async () => undefined;
		f.ui.pickModel = async () => undefined;
		await setupFlow({ ...env, registry: { getAll: () => tight, getAvailable: () => tight } }, f.ui);
		expect(f.selects[0]?.title).toBe("Storm 추천 팀을 만들 수 없습니다");
		expect(f.notes).toEqual(["팀을 설정하지 않았습니다. 바뀐 것이 없습니다."]);
	});
});

describe("0.33.0: the hub by present state, and the status's result adjustment", () => {
	const live = runRecord({ runId: "run-20261120-093000-live", status: "running" });
	const interrupted = runRecord({
		runId: "run-20261119-090000-aaaa",
		startedAt: "2026-11-19T09:00:00.000Z",
		endedAt: "2026-11-19T09:30:00.000Z",
		status: "stopped",
		endReason: "interrupted",
		turns: 2,
		maxRounds: 4,
		task: "resume-unique-request",
		request: "resume-unique-request",
	});
	/** A trusted resume candidate: the record and this session's target entry for it. */
	const plantResume = async (): Promise<void> => {
		const state = await load();
		await writeRun(state.sessionDir, interrupted);
		await noteResumePointer(state.sessionDir, { repoId: state.repo.repoId, root: state.repo.root }, interrupted);
	};
	const starter = (started: RunSpec[]) => async (spec: RunSpec): Promise<RunRequestResult> => {
		started.push(spec);
		return { ok: true, runId: "run-new" };
	};
	const labels = (rows: readonly UiChoiceRow[] | undefined) => rows?.map(row => row.label);
	const described = (rows: readonly UiChoiceRow[] | undefined, label: string) => rows?.find(row => row.label === label)?.description;

	const choices: AdjustMenuChoice[] = [
		{ kind: "retry", resultId: "res-api-7f3a", laneName: "api-check", label: "API 응답 확인", attemptId: "att-api-1" },
		{ kind: "exclude", resultId: "res-docs-91c0", laneName: "docs-en", label: "문서 정리" },
		{ kind: "exclude", resultId: "res-docs-b22e", laneName: "docs-ko", label: "문서 정리" },
	];
	const offer: AdjustMenu = { runId: live.runId, planRevision: 3, choices };
	/** The guarded adapter as the host hands it over: picks are recorded and its outcome is scripted. */
	const adapter = (current: () => AdjustMenu | undefined = () => offer, outcome: AdjustOutcome = { ok: true, text: "조정을 적용했습니다." }) => {
		const applied: Array<{ menu: AdjustMenu; choice: AdjustMenuChoice }> = [];
		const port: NonNullable<FlowEnv["resultAdjustment"]> = {
			menu: current,
			apply: async (menu, choice) => {
				applied.push({ menu, choice });
				return outcome;
			},
		};
		return { applied, port };
	};
	/** A host that draws the report's `a` action; `pressed` is whether the user pressed it before closing. */
	const withAction = (f: RowsUi, pressed: boolean) => {
		const shown: Array<{ title: string; markdown: string; info: readonly InfoLine[]; label: string }> = [];
		f.ui.reportAction = async (title, markdown, info, label) => {
			shown.push({ title, markdown, info, label });
			return pressed;
		};
		return shown;
	};

	test("idle: a trusted resume leads, then the status and the switches; 설정 holds model, team, rollback and reset", async () => {
		await approve(TEAM);
		await settleAuto(false);
		await approve({ ...TEAM, rounds: 2 });
		await plantResume();
		const started: RunSpec[] = [];
		const chosen: ViewMode[] = [];
		const f = rowsUi([SETTINGS, CLOSE]);
		f.ui.pickModel = async () => undefined;
		await hubFlow({ ...env, startRun: starter(started), view: { mode: () => "lane", choose: async mode => void chosen.push(mode) } }, f.ui);
		expect(labels(f.rows[0])).toEqual([RESUME_ROW, STATUS_ROW, VIEW_ROW, AUTO_ROW, SETTINGS, CLOSE]);
		expect(described(f.rows[0], VIEW_ROW)).toBe("레인 뷰");
		expect(described(f.rows[0], SETTINGS)).toBe("모델 · 팀 · 되돌리기 · 초기화");
		expect(labels(f.rows[1])).toEqual([EDIT_MODELS, MODEL_CHECK, SETUP_ROW, ROLLBACK, RESET_ROW, CLOSE]);
		// Opening and leaving both panels changed nothing.
		expect(started).toEqual([]);
		expect(chosen).toEqual([]);
		expect(f.notices).toEqual([]);
	});

	test("busy: the status and the worker finder lead, a model stop sits beside them, no resume is offered and 설정 has no reset", async () => {
		await approve(TEAM);
		await settleAuto(false);
		await plantResume();
		const started: RunSpec[] = [];
		const busy: FlowEnv = { ...env, startRun: starter(started), activeRun: () => live, hasHub: true };
		const f = rowsUi([SETTINGS, CLOSE]);
		await hubFlow(busy, f.ui);
		expect(labels(f.rows[0])).toEqual([STATUS_ROW, FIND_WORKER, AUTO_ROW, SETTINGS, CLOSE]);
		expect(described(f.rows[0], FIND_WORKER)).toBe("레인·별칭 ↔ /hub 이름");
		expect(described(f.rows[0], SETTINGS)).toBe("모델 · 팀");
		expect(labels(f.rows[1])).toEqual([EDIT_MODELS, MODEL_CHECK, SETUP_ROW, CLOSE]);
		expect(started).toEqual([]);

		// A host without omp's hub is not told to look there; the row opens the worker report.
		const rpc = rowsUi([FIND_WORKER]);
		await hubFlow({ ...busy, hasHub: false }, rpc.ui);
		expect(described(rpc.rows[0], FIND_WORKER)).toBe("레인·별칭 ↔ 워커 이름");
		expect(rpc.reports.map(report => report.title)).toEqual(["서브에이전트"]);

		// A worker the model check stopped: its approval sits right after the finder.
		const state = await load();
		const stopped = { ts: "2026-11-28T00:00:00Z", agent: "storm-explorer", invocationKind: "task" as const, requested: [], outcome: "routed" as const, role: "explorer", ran: { model: "b/z", effort: "high", verdict: "mismatch" as const } };
		await writeRun(state.sessionDir, runRecord({ runId: "run-20261128-100000-aaaa", status: "done", spawns: [stopped] }));
		const g = rowsUi([CLOSE]);
		g.ui.pickModel = async () => undefined;
		await hubFlow(busy, g.ui);
		expect(labels(g.rows[0])).toEqual([STATUS_ROW, FIND_WORKER, modelStopLabel({ roleId: "explorer", model: "b/z", effort: "high" }), AUTO_ROW, SETTINGS, CLOSE]);
	});

	test("a run that starts while the hub reads its state makes the menu busy and drops the stale resume row", async () => {
		await approve(TEAM);
		await settleAuto(false);
		await plantResume();
		const started: RunSpec[] = [];
		// Idle when the hub decides to look for a candidate; the run is there by the time the rows are built.
		let reads = 0;
		const f = rowsUi([CLOSE]);
		await hubFlow({ ...env, startRun: starter(started), activeRun: () => (reads++ === 0 ? undefined : live) }, f.ui);
		expect(reads).toBeGreaterThan(1);
		expect(labels(f.rows[0])).toEqual([STATUS_ROW, FIND_WORKER, AUTO_ROW, SETTINGS, CLOSE]);
		expect(started).toEqual([]);
	});

	test("the view row opens the same chooser as /storm view: three choices, the current one marked, a pick saved through the port", async () => {
		await approve(TEAM);
		await settleAuto(false);
		let mode: ViewMode = "lane";
		const chosen: ViewMode[] = [];
		const view = { mode: () => mode, choose: async (next: ViewMode) => { chosen.push(next); mode = next; } };
		const f = rowsUi([VIEW_ROW, "레인 뷰 + 동물"]);
		await hubFlow({ ...env, view }, f.ui);
		expect(described(f.rows[0], VIEW_ROW)).toBe("레인 뷰");
		expect(labels(f.rows[1])).toEqual(["레인 뷰", "레인 뷰 + 동물", "한 줄 현황"]);
		expect(described(f.rows[1], "레인 뷰")).toEndWith("· 현재");
		expect(chosen).toEqual(["stage"]);
		const g = rowsUi([CLOSE]);
		await hubFlow({ ...env, view }, g.ui);
		expect(described(g.rows[0], VIEW_ROW)).toBe("레인 뷰 + 동물");
		// The current choice again, or leaving the chooser, saves nothing.
		await viewFlow({ ...env, view }, rowsUi(["레인 뷰 + 동물"]).ui);
		await viewFlow({ ...env, view }, rowsUi([undefined]).ui);
		expect(chosen).toEqual(["stage"]);
		// A host without the choice (RPC, print) has no row, and /storm view says so; a pick after a conversation switch saves nothing.
		const none = rowsUi([CLOSE]);
		await hubFlow(env, none.ui);
		expect(labels(none.rows[0])).not.toContain(VIEW_ROW);
		const plain = rowsUi([]);
		await viewFlow(env, plain.ui);
		expect(plain.notices.at(-1)).toMatchObject({ level: "warning" });
		let owner = true;
		const stale = rowsUi([VIEW_ROW, () => {
			owner = false;
			return "한 줄 현황";
		}]);
		await hubFlow({ ...env, view, stillOwner: () => owner }, stale.ui);
		expect(chosen).toEqual(["stage"]);
		expect(stale.notices.at(-1)?.text).toContain("대화가 바뀌어");
	});

	test("only an explicit a opens the chooser; rows name the action and the result, told apart by lane, never an id to type", async () => {
		await approve(TEAM);
		const { applied, port } = adapter();
		const f = rowsUi(["제외 · 문서 정리 (레인 docs-ko)", "결과 제외"]);
		const shown = withAction(f, true);
		await statusFlow({ ...env, activeRun: () => live, resultAdjustment: port }, f.ui);
		// The same full report, carrying the action; never a second plain one.
		expect(shown.map(view => [view.title, view.label])).toEqual([["Storm 현황", "결과 조정"]]);
		expect(f.reports).toEqual([]);
		expect(labels(f.rows[0])).toEqual(["다시 시도 · API 응답 확인", "제외 · 문서 정리 (레인 docs-en)", "제외 · 문서 정리 (레인 docs-ko)", CLOSE]);
		expect(described(f.rows[0], "다시 시도 · API 응답 확인")).toBe("레인 api-check");
		for (const row of f.rows[0] ?? []) {
			for (const choice of choices) for (const id of [choice.resultId, choice.attemptId ?? choice.resultId]) expect(`${row.label} ${row.description ?? ""}`).not.toContain(id);
		}
		// An exclusion asks once more, with what it does and does not do.
		expect(f.selects[1]?.options).toEqual(["결과 제외", CANCEL]);
		expect(f.selects[1]?.markdown).toContain("docs-ko");
		expect(f.selects[1]?.markdown).toContain("되돌리지 않고");
		expect(applied).toEqual([{ menu: offer, choice: choices[2]! }]);
		expect(f.notices).toEqual([{ text: "조정을 적용했습니다.", level: "info" }]);
	});

	test("a retry applies on its pick through the guarded adapter, and its refusal reads as /storm adjust says it", async () => {
		await approve(TEAM);
		const refusal = "조정 메뉴를 연 뒤 이 결과에 새 시도가 생겨 적용하지 않았습니다. 현재 상태에서 다시 고르세요.";
		const { applied, port } = adapter(() => offer, { ok: false, reason: refusal });
		const f = rowsUi(["다시 시도 · API 응답 확인"]);
		withAction(f, true);
		await statusFlow({ ...env, activeRun: () => live, resultAdjustment: port }, f.ui);
		expect(f.selects).toHaveLength(1);
		expect(applied).toEqual([{ menu: offer, choice: choices[0]! }]);
		expect(f.notices).toEqual([{ text: `Storm 실행 조정을 적용하지 않았습니다: ${refusal}`, level: "warning" }]);
	});

	test("a report adjusts nothing by itself: closing it, no offer, or a host without the key is the plain status", async () => {
		await approve(TEAM);
		const busy: FlowEnv = { ...env, activeRun: () => live };
		const plain = await statusText(busy, { quota: true });
		expect(plain).not.toContain("결과 조정");
		// Closed with Esc, Enter or q: the action is not taken and nothing else opens.
		const closed = adapter();
		const f = rowsUi();
		const shown = withAction(f, false);
		await statusFlow({ ...busy, resultAdjustment: closed.port }, f.ui);
		expect(shown.map(view => view.markdown)).toEqual([plain]);
		expect(shown[0]?.info.some(line => line.section !== undefined)).toBe(true);
		expect(f.selects).toEqual([]);
		expect(f.notices).toEqual([]);
		// Nothing to adjust: no action and no guide.
		const empty = adapter(() => ({ ...offer, choices: [] }));
		const g = rowsUi();
		const none = withAction(g, true);
		await statusFlow({ ...busy, resultAdjustment: empty.port }, g.ui);
		expect(none).toEqual([]);
		expect(g.reports.map(report => report.markdown)).toEqual([plain]);
		// A host that cannot take the key (RPC, print): the plain report, and the offer is not even read.
		let reads = 0;
		const rpc = adapter(() => {
			reads++;
			return offer;
		});
		const h = rowsUi();
		await statusFlow({ ...busy, resultAdjustment: rpc.port }, h.ui);
		expect(h.reports.map(report => report.markdown)).toEqual([plain]);
		expect(reads).toBe(0);
		expect([...closed.applied, ...empty.applied, ...rpc.applied]).toEqual([]);
	});

	test("a cancelled chooser or confirmation, an offer that changed under the report, and a switched conversation adjust nothing", async () => {
		await approve(TEAM);
		const busy: FlowEnv = { ...env, activeRun: () => live };
		for (const answers of [[undefined], [CLOSE], ["제외 · 문서 정리 (레인 docs-en)", CANCEL]] as Answer[][]) {
			const { applied, port } = adapter();
			const f = rowsUi(answers);
			withAction(f, true);
			await statusFlow({ ...busy, resultAdjustment: port }, f.ui);
			expect(applied).toEqual([]);
			expect(f.notices).toEqual([{ text: "결과를 조정하지 않았습니다.", level: "info" }]);
		}
		// The plan moved on while the report was open: no chooser over what the user did not read.
		let revision = 3;
		const moved = adapter(() => ({ ...offer, planRevision: revision }));
		const g = rowsUi();
		g.ui.reportAction = async () => {
			revision = 4;
			return true;
		};
		await statusFlow({ ...busy, resultAdjustment: moved.port }, g.ui);
		expect(g.selects).toEqual([]);
		expect(moved.applied).toEqual([]);
		expect(g.notices.map(notice => notice.level)).toEqual(["warning"]);
		// The conversation switched while the chooser was open.
		let owner = true;
		const switched = adapter();
		const h = rowsUi([() => {
			owner = false;
			return "다시 시도 · API 응답 확인";
		}]);
		withAction(h, true);
		await statusFlow({ ...busy, resultAdjustment: switched.port, stillOwner: () => owner }, h.ui);
		expect(switched.applied).toEqual([]);
		expect(h.notices.at(-1)?.text).toContain("대화가 바뀌어");
	});

	test("the hub points at the status's adjustment only while one is offered and the host can take it", async () => {
		await approve(TEAM);
		await settleAuto(false);
		const busy: FlowEnv = { ...env, activeRun: () => live };
		const offered = rowsUi([CLOSE]);
		withAction(offered, false);
		await hubFlow({ ...busy, resultAdjustment: adapter().port }, offered.ui);
		expect(offered.selects[0]?.markdown?.split("\n").slice(0, 2)).toEqual([expect.stringContaining(STORM_MARK), "- 전체 현황에서 결과 조정"]);
		// No offer, or no report action: no hint at all.
		const empty = rowsUi([CLOSE]);
		withAction(empty, false);
		await hubFlow({ ...busy, resultAdjustment: adapter(() => ({ ...offer, choices: [] })).port }, empty.ui);
		const rpc = rowsUi([CLOSE]);
		await hubFlow({ ...busy, resultAdjustment: adapter().port }, rpc.ui);
		for (const f of [empty, rpc]) expect(f.selects[0]?.markdown).not.toContain("결과 조정");
	});

	test("/storm reconcile is named in the user's overview only on the host's affirmation, and nowhere else", async () => {
		await approve(TEAM);
		await settleAuto(false);
		const line = "- 통합 흔적 확인·정리: `/storm reconcile`";
		const without = await statusText(env, { quota: true });
		const fenced: FlowEnv = { ...env, integrationRecoveryAvailable: async () => true };
		const full = await statusText(fenced, { quota: true });
		const lines = full.split("\n");
		expect(lines[0]).toStartWith(STORM_MARK);
		expect(lines.indexOf(line)).toBeGreaterThan(0);
		expect(lines.indexOf(line)).toBeLessThan(lines.indexOf("### 팀 설정"));
		// One added line: every reported section stays where it was.
		expect(lines.filter(text => text !== line).join("\n")).toBe(without);
		// A negative or failed probe is no pointer; the model's status and the hub never carry it.
		for (const probe of [async () => false, async (): Promise<boolean> => { throw new Error("journal unreadable"); }]) {
			expect(await statusText({ ...env, integrationRecoveryAvailable: probe }, { quota: true })).toBe(without);
		}
		expect(await statusText(fenced, { quota: false })).not.toContain("reconcile");
		const hub = rowsUi([CLOSE]);
		await hubFlow(fenced, hub.ui);
		expect(hub.selects[0]?.markdown).not.toContain("reconcile");
		expect(hub.rows[0]?.some(row => `${row.label} ${row.description ?? ""}`.includes("reconcile"))).toBe(false);
	});
});

describe("the hub and resume with an open run", () => {
	/** A run this session directs now; `waiting` says it waits for the user's next message. */
	const openRun = (waiting: boolean): RunRecord =>
		runRecord({
			runId: "run-20261120-000000-open",
			startedAt: "2026-11-20T00:00:00.000Z",
			status: "running",
			request: "scan the repo",
			...(waiting ? { waiting: { since: "2026-11-20T00:01:00.000Z", cause: "stalled" as const, round: 1 } } : {}),
		});
	const STOP_ROW = "지금 실행 끝내기";

	test("an open run puts 지금 실행 끝내기 first and ends it through the host", async () => {
		await approve(TEAM);
		await settleAuto(false);
		const run = openRun(true);
		let stops = 0;
		const f = rowsUi([FIRST]);
		await hubFlow({ ...env, activeRun: () => run, stopRun: async () => { stops++; } }, f.ui);
		expect(f.selects[0]?.options[0]).toBe(STOP_ROW);
		const row = f.rows[0]?.find(candidate => candidate.label === STOP_ROW);
		expect(row?.value).toBe("stop");
		expect(row?.description).toContain(`실행(${run.runId})`);
		expect(row?.description).toContain("지시 대기");
		// No resume row while the run is open: the stop row replaces it at the top.
		expect(f.selects[0]?.options).not.toContain(RESUME_ROW);
		expect(stops).toBe(1);
		expect(f.notices).toEqual([]);
	});

	test("a running row says 진행 중, and a host without the stop action offers no row", async () => {
		await approve(TEAM);
		await settleAuto(false);
		const run = openRun(false);
		const f = rowsUi([LAST]);
		await hubFlow({ ...env, activeRun: () => run, stopRun: async () => undefined }, f.ui);
		const row = f.rows[0]?.find(candidate => candidate.label === STOP_ROW);
		expect(row?.description).toContain(`실행(${run.runId}) · 진행 중`);
		// The same open run on a host that cannot end it: no dead row is offered.
		const g = rowsUi([LAST]);
		await hubFlow({ ...env, activeRun: () => run }, g.ui);
		expect(g.selects[0]?.options).not.toContain(STOP_ROW);
	});

	test("resumeFlow answers an open run in plain words and starts nothing", async () => {
		await approve(TEAM);
		await settleAuto(false);
		const run = openRun(true);
		const started: RunSpec[] = [];
		const f = scriptedUi();
		await resumeFlow(
			{ ...env, activeRun: () => run, startRun: async spec => { started.push(spec); return { ok: true, runId: "run-new" }; } },
			f.ui,
		);
		expect(started).toEqual([]);
		expect(f.notices.at(-1)?.level).toBe("info");
		expect(f.notices.at(-1)?.text).toBe(`열려 있는 실행(${run.runId})이 지시를 기다립니다. 대화창에 말하면 이어집니다.`);
	});
});

describe("0.37.0: a setup in a TUI session of a git repository", () => {
	const SCOPE = "이 승인은 이 저장소의 새 세션에도 적용됩니다(자동 위임 선택 포함) · 지우기: /storm reset";
	const CARRIED = "이전에 승인한 팀을 이 세션에 적용했습니다";
	/** A TUI session on the live clock (approvals are stamped with the real time) whose host can prove every login. */
	const tui = (sessionId = project.sessionId): FlowEnv => ({
		...env,
		sessionId,
		tui: true,
		now: Date.now,
		carryAuth: async selectors => ({ ok: new Set(selectors.map(selector => selector.toLowerCase())), slow: new Set() }),
	});

	test("the first setup puts the notice on the scope line; the next session carries the team and the choice", async () => {
		await gitRepo(project.root);
		const f = scriptedUi([APPROVE]);
		await setupFlow(tui(), f.ui);
		const markdown = f.selects[0]!.markdown!;
		const first = markdown.split("\n")[0]!;
		expect(first.startsWith(AUTO_DISCLOSURE)).toBe(true);
		expect(first.endsWith(` · ${SCOPE}`)).toBe(true);
		expect(markdown.split(AUTO_DISCLOSURE)).toHaveLength(2);
		const approved = await loadProjectState(tui());
		expect(isApproved(approved)).toBe(true);
		expect(approved.approval?.carryShown).toBe(true);
		expect(await readAutoDelegationChoice(approved.sessionDir)).toBe("on");

		// The team enters with no approval dialog, and `/storm` goes on to the hub it was opened for (닫기).
		const next = tui("setup-carried");
		const g = scriptedUi([pick(-1)]);
		await hubFlow(next, g.ui);
		expect(g.selects.map(select => select.title)).toEqual(["Storm 메뉴"]);
		expect(g.notes[0]).toContain(CARRIED);
		expect(g.notes[0]).toContain("자동 위임 켜짐");
		const carried = await loadProjectState(next);
		expect(isApproved(carried)).toBe(true);
		expect(carried.config).toMatchObject({ hash: approved.config.status === "ok" ? approved.config.hash : undefined });
		expect(await readAutoDelegationChoice(carried.sessionDir)).toBe("on");
	});

	test("a session that was only offered the team and took Storm's recommendation instead keeps the repository's saved off", async () => {
		await gitRepo(project.root);
		await setupFlow(tui(), scriptedUi([APPROVE]).ui);
		await autoDelegationFlow(tui(), scriptedUi([AUTO.disable]).ui);
		// This host cannot prove the logins, so the team is offered, not handed over.
		const { carryAuth: _probe, ...unproven } = tui("setup-suggested");
		const f = scriptedUi([LAST_TEAM.recommend, APPROVE]);
		await hubFlow(unproven, f.ui);
		expect(f.selects).toHaveLength(2);
		expect(f.selects[0]?.options).toEqual([APPROVE, LAST_TEAM.recommend, CANCEL]);
		expect(f.selects[1]?.options).toEqual(CARD);
		for (const select of f.selects) {
			expect(select.markdown?.split("\n")[0]).toBe(`자동 위임은 이 저장소에서 꺼 둔 대로 꺼져 있습니다(켜기: /storm auto) · ${SCOPE}`);
			expect(select.markdown).not.toContain(AUTO_DISCLOSURE);
		}
		const loaded = await loadProjectState(unproven);
		expect(isApproved(loaded)).toBe(true);
		expect(await readAutoDelegationChoice(loaded.sessionDir)).toBe("off");
		expect(f.notes.some(note => note.includes("자동 위임을 켰습니다"))).toBe(false);
	});
});
