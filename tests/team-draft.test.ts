import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/config/schema.ts";
import {
	effortRows,
	entryFor,
	fallbackWarnings,
	MODEL_DEFAULT_EFFORT,
	modelRows,
	recommendedFor,
	roleActionRows,
	roleChoiceText,
	roleRows,
	suggestedEffort,
	withModel,
	withoutFallback,
	withoutRole,
	withRole,
} from "../src/setup/team-draft.ts";
import { CLEANUP_WHAT, renderTeamSummary, SUMMARY_DEFAULTS } from "../src/view/render.ts";
import { recommendedConfig } from "../src/view/setup.ts";
import type { StormConfig } from "../src/types.ts";
import { cand, model, rec, recs, TEAM } from "./support.ts";

const values = (rows: ReadonlyArray<{ value: string }>) => rows.map(row => row.value);
const labels = (rows: ReadonlyArray<{ label: string }>) => rows.map(row => row.label);
const configOf = (made: { config: StormConfig } | { error: string }): StormConfig => {
	if ("error" in made) throw new Error(made.error);
	return made.config;
};

describe("the role list and menu", () => {
	test("each role says what it runs on: its model and effort, then every fallback; or why it has none", () => {
		expect(roleChoiceText(TEAM, "explorer")).toBe("a/x · low → 폴백 b/z · low");
		expect(roleChoiceText(TEAM, "implementer")).toBe("a/i · 기본 effort");
		expect(roleChoiceText({ ...TEAM, disabledRoles: ["quick"] }, "quick")).toBe("사용 안 함");
		expect(roleChoiceText(TEAM, "architect")).toBe("모델 없음");
		expect(labels(roleRows(TEAM))).toEqual(["탐색", "구현", "리뷰", "단순 작업", "설계·자문"]);
	});

	test("the menu offers a fallback only on request, never switches the required role off, and brings a role back", () => {
		expect(values(roleActionRows(TEAM, "implementer"))).toEqual(["primary", "add-fallback", "back"]);
		expect(values(roleActionRows(TEAM, "explorer"))).toEqual(["primary", "fallback", "drop-fallback", "disable", "back"]);
		expect(labels(roleActionRows({ ...TEAM, disabledRoles: ["quick"] }, "quick"))).toEqual(["이 역할 다시 사용", "뒤로"]);
		expect(labels(roleActionRows(TEAM, "architect"))).toEqual(["모델 고르기", "뒤로"]);
	});
});

describe("model and effort lists", () => {
	const recommended = [rec("implementer", [cand("pa/best", { effort: "high" }), cand("pb/next")], cand("pc/far"))];
	const catalog = [model("pa/best"), model("pb/next", { efforts: ["low", "high"] }), model("pc/far")];

	test("without the full picker: Storm's candidates first with ★ on the recommendation, then the model in use; the other slot's model is left out", () => {
		const team: StormConfig = { ...TEAM, roles: { ...TEAM.roles, implementer: { agent: "storm-implementer", models: ["pb/next:low", "z/old"] } } };
		const primary = modelRows(recommended, team, "implementer", "primary", catalog);
		expect(values(primary)).toEqual(["pa/best", "pb/next", "pc/far"]);
		expect(primary[0]!.label).toBe("★ BEST");
		expect(primary[0]!.description).toContain("pa/best · ");
		const fallback = modelRows(recommended, team, "implementer", "fallback", catalog);
		expect(values(fallback)).toEqual(["pa/best", "pc/far", "z/old"]);
		expect(fallback.at(-1)!.description).toContain("지금 팀의 모델");
	});

	test("two routes of one model are told apart by their selector", () => {
		const twins = [rec("implementer", [cand("pa/same", { label: "Same" }), cand("pb/same", { label: "Same" })])];
		expect(labels(modelRows(twins, TEAM, "implementer", "primary", []))).toEqual(["★ Same (pa/same)", "Same (pb/same)", "a/i"]);
	});

	test("the full picker stars Storm's choice for the slot: the chosen candidate, or the fallback unless it is the primary", () => {
		expect(recommendedFor(recommended, TEAM, "implementer", "primary")).toBe("pa/best");
		expect(recommendedFor(recommended, TEAM, "implementer", "fallback")).toBe("pc/far");
		const onFar: StormConfig = { ...TEAM, roles: { ...TEAM.roles, implementer: { agent: "storm-implementer", models: ["pc/far:high"] } } };
		expect(recommendedFor(recommended, onFar, "implementer", "fallback")).toBeUndefined();
		expect(recommendedFor(recommended, TEAM, "explorer", "primary")).toBeUndefined();
	});

	test("the effort list is the model's own levels, the suggested one first and the model default last", () => {
		// The slot's own effort, then Storm's recommendation, then the role default, clamped to what the model supports.
		const team: StormConfig = { ...TEAM, roles: { ...TEAM.roles, implementer: { agent: "storm-implementer", models: ["pb/next:high"] } } };
		expect(suggestedEffort(recommended, team, "implementer", "pb/next", ["low", "high"])).toBe("high");
		expect(suggestedEffort(recommended, TEAM, "implementer", "pa/best", ["low", "medium", "high"])).toBe("high");
		expect(suggestedEffort([], TEAM, "implementer", "q/unknown", ["low", "xhigh"])).toBe("xhigh");
		expect(suggestedEffort(recommended, TEAM, "implementer", "pb/next", [])).toBeNull();
		expect(values(effortRows(["low", "medium", "high"], "medium"))).toEqual(["medium", "low", "high", MODEL_DEFAULT_EFFORT]);
		expect(entryFor("pa/best", "high", ["low", "high"])).toEqual({ selector: "pa/best", effort: "high" });
		expect(entryFor("pa/best", MODEL_DEFAULT_EFFORT, ["low", "high"])).toEqual({ selector: "pa/best" });
	});
});

describe("draft edits", () => {
	test("a new primary replaces the first model and leaves the fallbacks, spelling a legacy role effort on them", () => {
		const next = configOf(withModel(TEAM, "explorer", "primary", { selector: "pa/new", effort: "high" }));
		expect(next.roles.explorer).toEqual({ agent: "storm-explorer", models: ["pa/new:high", "b/z:low"] });
		// A primary that was a fallback is not kept twice.
		expect(configOf(withModel(TEAM, "explorer", "primary", { selector: "b/z" })).roles.explorer!.models).toEqual(["b/z"]);
		expect(next.roles.reviewer).toBe(TEAM.roles.reviewer);
	});

	test("a fallback goes right after the primary, never repeats it, and drops all at once", () => {
		const added = configOf(withModel(TEAM, "implementer", "fallback", { selector: "pb/fb", effort: "low" }));
		expect(added.roles.implementer!.models).toEqual(["a/i", "pb/fb:low"]);
		expect(withModel(TEAM, "implementer", "fallback", { selector: "a/i" })).toHaveProperty("error");
		const many: StormConfig = { ...TEAM, roles: { ...TEAM.roles, explorer: { agent: "storm-explorer", models: ["a/x", "b/z", "c/k"] } } };
		expect(configOf(withModel(many, "explorer", "fallback", { selector: "d/m" })).roles.explorer!.models).toEqual(["a/x", "d/m", "c/k"]);
		expect(withoutFallback(TEAM, "explorer").roles.explorer).toEqual({ agent: "storm-explorer", models: ["a/x:low"] });
		expect(withoutFallback(TEAM, "implementer")).toBe(TEAM);
	});

	test("an optional role goes off with its trials and the setting that named it; it comes back on its default workers", () => {
		const team: StormConfig = {
			...TEAM,
			fallbackRole: "reviewer",
			trials: [{ id: "t", role: "reviewer", model: "q/m", share: 0.1, maxSpawns: 3, startsAt: "2026-11-20T00:00:00.000Z", endsAt: "2026-11-27T00:00:00.000Z", budgetUsd: 1 }],
		};
		const off = withoutRole(team, "reviewer");
		expect(off.roles.reviewer).toBeUndefined();
		expect(off.disabledRoles).toEqual(["reviewer"]);
		expect(off).not.toHaveProperty("trials");
		expect(off).not.toHaveProperty("fallbackRole");
		expect(withoutRole(team, "implementer")).toBe(team);
		const on = withRole(off, "reviewer", { selector: "pb/r", effort: "high" });
		expect(on.roles.reviewer).toEqual({ agent: "storm-reviewer", models: ["pb/r:high"], workers: { min: 1, max: 2 } });
		expect(on).not.toHaveProperty("disabledRoles");
		expect(validateConfig(on).errors).toEqual([]);
	});

	test("a fallback on its primary's provider is a warning, not a refusal", () => {
		const same: StormConfig = { ...TEAM, roles: { ...TEAM.roles, implementer: { agent: "storm-implementer", models: ["a/i", "a/j"] } } };
		expect(fallbackWarnings(same)).toHaveLength(1);
		expect(fallbackWarnings(TEAM)).toEqual([]);
	});
});

describe("the short first-setup card", () => {
	test("every model on its own line, a changed setting on its own line, every default on one line with its value", () => {
		const first = recommendedConfig(recs(), "balanced");
		const text = renderTeamSummary({ ...first, rounds: 3 });
		const lines = text.split("\n");
		for (const role of Object.values(first.roles)) expect(text).toContain(role.models.join(", "));
		expect(lines).toContain("- 추가 라운드: 3");
		const defaults = lines.find(line => line.startsWith(`- ${SUMMARY_DEFAULTS}`))!;
		expect(defaults).toContain("공유 작업 트리");
		expect(defaults).toContain("문서 정합 켬");
		expect(defaults).not.toContain("라운드");
		// Cleanup deletes records, so it is never folded while on.
		expect(lines).toContain(`- 실행이 끝나면 정리: 켬 ${CLEANUP_WHAT}`);
	});

	test("nothing to fold: no defaults line", () => {
		const config: StormConfig = { ...TEAM, priority: "quality", rounds: 1, isolation: "isolated", docs: false, cleanup: true };
		const roles = Object.fromEntries(Object.entries(config.roles).map(([id, role]) => [id, { ...role, workers: { min: 2, max: 2 } }]));
		expect(renderTeamSummary({ ...config, roles })).not.toContain(SUMMARY_DEFAULTS);
	});
});
