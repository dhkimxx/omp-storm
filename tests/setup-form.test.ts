import { describe, expect, test } from "bun:test";
import { defaultFormData } from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import { type ChoiceField, type FormField, type HtmlForm, parseHtmlForm, spansText, type TextField } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { validateConfig } from "../src/config/schema.ts";
import { recommendedConfig } from "../src/view/setup.ts";
import { advancedSettingsForm, readAdvancedSettings, recommendationNotes, type SetupResult } from "../src/setup/form.ts";
import type { FormData, StormConfig } from "../src/types.ts";
import { recs, TEAM } from "./support.ts";

function field(form: HtmlForm, name: string): FormField {
	const found = form.fields.find(f => f.name === name);
	if (!found) throw new Error(`no field ${name}`);
	return found;
}
function choiceOf(form: HtmlForm, name: string): ChoiceField {
	const f = field(form, name);
	if (f.kind !== "choice") throw new Error(`${name} is not a choice`);
	return f;
}
function textOf(form: HtmlForm, name: string): TextField {
	const f = field(form, name);
	if (f.kind !== "text") throw new Error(`${name} is not a text field`);
	return f;
}
const values = (f: ChoiceField) => f.options.map(o => o.value);

/** The advanced page as it opens for `config`, answered with `over` on top of its defaults. */
function submit(config: StormConfig, over: FormData = {}): SetupResult {
	return readAdvancedSettings(config, { ...defaultFormData(parseHtmlForm(advancedSettingsForm(config))), ...over });
}
function configOf(result: SetupResult): StormConfig {
	if ("errors" in result) throw new Error(result.errors.join("; "));
	return result.config;
}

const FIRST = recommendedConfig(recs(), "balanced");

describe("advanced settings form", () => {
	test("worker ranges of the roles in the team, then the run settings, with the first setup's defaults", () => {
		const form = parseHtmlForm(advancedSettingsForm(FIRST));
		const roleFields = Object.keys(FIRST.roles).flatMap(id => [`workers_min_${id}`, `workers_max_${id}`]);
		expect(form.fields.map(f => f.name)).toEqual([...roleFields, "rounds", "budget_usd", "budget_warn_usd", "budget_exceed", "cleanup", "docs"]);
		expect(defaultFormData(form)).toMatchObject({
			rounds: "",
			budget_usd: 0,
			budget_warn_usd: 0,
			budget_exceed: "block-spawns",
			cleanup: "on",
			docs: "on",
		});
		const rounds = textOf(form, "rounds");
		expect([rounds.type, rounds.min, rounds.max, rounds.required]).toEqual(["number", 0, 10, false]);
		expect(textOf(form, "budget_usd").min).toBe(0);
		expect(values(choiceOf(form, "budget_exceed"))).toEqual(["block-spawns", "stop"]);
		// Nothing on this page names a model.
		expect(form.fields.some(f => /primary|fallback|effort/.test(f.name))).toBe(false);
	});

	test("a team in use opens on its own settings and worker ranges", () => {
		const current: StormConfig = { ...TEAM, rounds: 2, budget: { perRunUsd: 5, warnAtUsd: 3, onExceed: "stop" }, docs: false };
		expect(defaultFormData(parseHtmlForm(advancedSettingsForm(current)))).toMatchObject({
			workers_min_implementer: 1,
			workers_max_implementer: 3,
			rounds: 2,
			budget_usd: 5,
			budget_warn_usd: 3,
			budget_exceed: "stop",
			cleanup: "off",
			docs: "off",
		});
	});

	test("reopened with errors: they are listed and the typed answers are kept", () => {
		const first = defaultFormData(parseHtmlForm(advancedSettingsForm(FIRST)));
		const answers = { ...first, rounds: 5, cleanup: "off" };
		const form = parseHtmlForm(advancedSettingsForm(FIRST, { answers, errors: ["error-one", "error-two"] }));
		const list = form.sections[0]!.blocks.find(b => b.kind === "list");
		expect(list?.kind === "list" && list.items.map(spansText)).toEqual(["error-one", "error-two"]);
		expect(defaultFormData(form)).toEqual(answers);
	});
});

describe("advanced answers to config", () => {
	test("the untouched page changes nothing", () => {
		expect(configOf(submit(FIRST))).toEqual(FIRST);
		expect(configOf(submit(TEAM))).toEqual(TEAM);
	});

	test("rounds is written only when a number was typed; blank means no limit", () => {
		expect(configOf(submit(FIRST))).not.toHaveProperty("rounds");
		expect(configOf(submit(FIRST, { rounds: "" }))).not.toHaveProperty("rounds");
		expect(configOf(submit(FIRST, { rounds: 0 })).rounds).toBe(0);
		expect(configOf(submit(FIRST, { rounds: 10 })).rounds).toBe(10);
		const current: StormConfig = { ...TEAM, rounds: 5 };
		expect(configOf(submit(current))).toEqual(current);
		expect(configOf(submit(current, { rounds: "" }))).not.toHaveProperty("rounds");
		expect(configOf(submit(current, { rounds: 3 })).rounds).toBe(3);
	});

	test("a retry after another field's error keeps the rounds field blank", () => {
		const answers: FormData = { ...defaultFormData(parseHtmlForm(advancedSettingsForm(FIRST))), budget_usd: -1 };
		expect(answers.rounds).toBe("");
		const built = submit(FIRST, { budget_usd: -1 });
		expect("errors" in built && built.errors.length).toBeGreaterThan(0);
		const reopened = parseHtmlForm(advancedSettingsForm(FIRST, { answers, errors: ["error-one"] }));
		expect(defaultFormData(reopened).rounds).toBe("");
		expect(textOf(reopened, "rounds").required).toBe(false);
	});

	test("budget 0 means none; a budget keeps its warn level only above 0", () => {
		const current: StormConfig = { ...TEAM, budget: { perRunUsd: 5, warnAtUsd: 3, onExceed: "stop" } };
		expect(configOf(submit(current, { budget_usd: 0 })).budget).toBeUndefined();
		expect(configOf(submit(FIRST, { budget_usd: 2.5, budget_exceed: "stop" })).budget).toEqual({ perRunUsd: 2.5, onExceed: "stop" });
		expect(configOf(submit(FIRST, { budget_usd: 4, budget_warn_usd: 1 })).budget).toEqual({ perRunUsd: 4, warnAtUsd: 1, onExceed: "block-spawns" });
	});

	test("run settings, switches and worker ranges map to the config; the models stay", () => {
		const config = configOf(submit(FIRST, { rounds: 7, cleanup: "off", docs: "off", workers_min_explorer: 1, workers_max_explorer: 6 }));
		expect(config).toMatchObject({ rounds: 7, docs: false });
		expect(config.cleanup).toBeUndefined();
		expect(config.roles.explorer!.workers).toEqual({ min: 1, max: 6 });
		for (const [id, role] of Object.entries(FIRST.roles)) expect(config.roles[id]!.models).toEqual(role.models);
		expect(validateConfig(config).errors).toEqual([]);
	});

	test("numbers that are missing or out of range are errors, not a config: one each, in the form's words, not the schema's paths", () => {
		const mistakes: FormData[] = [
			{ workers_min_explorer: 5, workers_max_explorer: 2 },
			{ workers_max_reviewer: 2.5 },
			{ budget_usd: 2, budget_warn_usd: 3 },
			{ rounds: 11 },
			{ rounds: 2.5 },
			{ budget_usd: -1 },
		];
		for (const over of mistakes) {
			const built = submit(FIRST, over);
			const errors = "errors" in built ? built.errors : [];
			expect(errors).toHaveLength(1);
			expect(errors[0]).not.toMatch(/roles\.|[a-z]+\.[a-z]|perRunUsd|warnAtUsd|explorer|reviewer/);
		}
		const common = submit(FIRST, { rounds: 11, budget_usd: 2, budget_warn_usd: 3 });
		expect("errors" in common && common.errors).toHaveLength(2);
	});
});

describe("recommendation notes", () => {
	test("one line per role of the proposed team", () => {
		const proposed = recommendedConfig(recs(), "balanced", { ...TEAM, disabledRoles: ["reviewer"], roles: { implementer: TEAM.roles.implementer!, explorer: TEAM.roles.explorer! } });
		const lines = recommendationNotes(recs(), proposed).split("\n").filter(line => line.startsWith("- "));
		expect(lines).toHaveLength(2);
		expect(recommendationNotes([], proposed)).toBe("");
		// A role moved off Storm's choice has nothing left to explain.
		const moved = { ...proposed, roles: { ...proposed.roles, explorer: { ...proposed.roles.explorer!, models: ["z/own"] } } };
		expect(recommendationNotes(recs(), moved).split("\n").filter(line => line.startsWith("- "))).toHaveLength(1);
	});
});
