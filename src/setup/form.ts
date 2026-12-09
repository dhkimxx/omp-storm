/** Pure forms for the setup editor's 「고급 설정」 page, and the recommendation notes of the approval dialog. */
import { validateConfig } from "../config/schema.ts";
import { ON_EXCEED, speedText, tierLabel, usd, visible } from "../view/render.ts";
import { scoreText } from "../lineage/metrics.ts";
import { MAX_WORKERS, ROLES, workerRange } from "../roles.ts";
import { MAX_EXTRA_ROUNDS } from "../runtime/rounds.ts";
import { parseModelEntry } from "../selector.ts";
import type { BudgetConfig, FormData, InfoLine, InfoSpan, RoleRecommendation, StormConfig } from "../types.ts";

/** The edited team with warnings for the approval dialog, or what is wrong with the answers. */
export type SetupResult = { config: StormConfig; warnings: string[] } | { errors: string[] };

/** The answers of a form shown again, with what was wrong with them. */
export interface FormRetry {
	answers: FormData;
	errors: readonly string[];
}

const ON = "on";
const OFF = "off";
const EXCEED: readonly BudgetConfig["onExceed"][] = ["block-spawns", "stop"];

/** Control names, shared by the builder and the mapping. */
export const FIELD = {
	workersMin: (id: string) => `workers_min_${id}`,
	workersMax: (id: string) => `workers_max_${id}`,
	rounds: "rounds",
	budget: "budget_usd",
	budgetWarn: "budget_warn_usd",
	budgetExceed: "budget_exceed",
	cleanup: "cleanup",
	docs: "docs",
} as const;

const LABEL = {
	workersMin: "워커 최소",
	workersMax: "워커 최대",
	rounds: "검증이 안 됐을 때 추가 라운드",
	budget: "실행당 예산",
	budgetWarn: "예산 경고 수준",
} as const;

/**
 * Why Storm recommends each role's primary model, for the approval dialog of the recommended team.
 * One line per chosen role of the proposed team, with the role and model marked as the recommendation in `info`.
 */
export function recommendationNotes(recs: readonly RoleRecommendation[], config: StormConfig, info?: InfoLine[]): string {
	const lines: string[] = [];
	const rich: InfoSpan[][] = [];
	for (const rec of recs) {
		const chosen = rec.candidates[rec.chosenIndex];
		const primary = config.roles[rec.role.id]?.models[0];
		// A role the user moved off Storm's choice has no recommendation left to explain.
		if (!chosen || primary === undefined || parseModelEntry(primary).selector !== chosen.selector) continue;
		const role = visible(rec.role.title);
		const label = visible(chosen.label);
		const why = chosen.why[0] ? ` — ${visible(chosen.why[0])}` : "";
		const facts = [tierLabel(chosen.tier), `참조 비용 ${usd(chosen.referenceUsd)}`, speedText(chosen.speed), `점수 ${scoreText(chosen.int)}`];
		lines.push(`- ${role}: ${label} · ${facts.join(" · ")}${why}`);
		rich.push([
			{ text: "• ", tone: "muted" },
			{ text: `${role}: `, tone: "accent" },
			{ text: "★ 추천 ", tone: "success" },
			{ text: label, tone: "accent" },
			{ text: ` · ${facts.join(" · ")}${why}`, tone: "muted" },
		]);
	}
	if (!lines.length) return "";
	info?.push({ index: 0, spans: [{ text: "추천 근거", tone: "muted" }] });
	rich.forEach((spans, i) => info?.push({ index: i + 1, spans }));
	return ["### 추천 근거", ...lines].join("\n");
}


function esc(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The answer when it is one of the offered values, else the default. */
function choice<T extends string>(data: FormData | undefined, name: string, offered: readonly T[], fallback: T): T {
	const answer = data?.[name];
	return offered.find((value) => value === answer) ?? fallback;
}

function select(name: string, label: string, options: ReadonlyArray<readonly [value: string, text: string]>, selected: string): string {
	const items = options.map(([value, text]) => `<option value="${esc(value)}"${value === selected ? " selected" : ""}>${esc(text)}</option>`);
	return `<label>${esc(label)} <select name="${name}">${items.join("")}</select></label>`;
}

function numberInput(name: string, label: string, value: string | number, min: number, max?: number, optional = false): string {
	const bound = max === undefined ? "" : ` max="${max}"`;
	return `<label>${esc(label)} <input type="number" name="${name}" value="${esc(String(value))}" min="${min}"${bound}${optional ? "" : " required"}></label>`;
}

function errorBlock(retry: FormRetry | undefined): string[] {
	if (!retry?.errors.length) return [];
	return ["<p><strong>다시 확인하세요</strong></p>", `<ul>${retry.errors.map((error) => `<li>${esc(error)}</li>`).join("")}</ul>`];
}

function typed(retry: FormRetry | undefined, name: string, fallback: number | ""): string | number {
	const answer = retry?.answers[name];
	return typeof answer === "number" || typeof answer === "string" ? answer : fallback;
}

function switchSelect(name: string, label: string, on: boolean, retry: FormRetry | undefined): string {
	return select(name, label, [[ON, "켬"], [OFF, "끔"]], choice(retry?.answers, name, [ON, OFF], on ? ON : OFF));
}

/**
 * The 「고급 설정」 page of the setup editor: each role's worker range, then the run settings (rounds, budget,
 * cleanup, docs). The models are chosen elsewhere; nothing here names a model.
 */
export function advancedSettingsForm(config: StormConfig, retry?: FormRetry): string {
	const out = ["<form>", ...errorBlock(retry), "<fieldset><legend>역할별 워커 수</legend>"];
	for (const { id, title } of ROLES) {
		const role = config.roles[id];
		if (role === undefined) continue;
		const workers = workerRange(id, role);
		out.push(
			numberInput(FIELD.workersMin(id), `${title} ${LABEL.workersMin} (추천값, 스폰 하한 아님)`, typed(retry, FIELD.workersMin(id), workers.min), 1, MAX_WORKERS),
			numberInput(FIELD.workersMax(id), `${title} ${LABEL.workersMax} (동시에 살아 있는 수의 상한)`, typed(retry, FIELD.workersMax(id), workers.max), 1, MAX_WORKERS),
		);
	}
	out.push("</fieldset>", ...runSettingsFields(config, retry), "</form>");
	return out.join("\n");
}

/** The answers of {@link advancedSettingsForm} applied to `config`; models, roles and everything else stay. */
export function readAdvancedSettings(config: StormConfig, data: FormData): SetupResult {
	const errors: string[] = [];
	const next = structuredClone(config);
	for (const { id, title } of ROLES) {
		const role = next.roles[id];
		if (role === undefined) continue;
		const min = whole(data, errors, FIELD.workersMin(id), `${title} ${LABEL.workersMin}`, 1, MAX_WORKERS);
		const max = whole(data, errors, FIELD.workersMax(id), `${title} ${LABEL.workersMax}`, 1, MAX_WORKERS);
		if (min > max) errors.push(`${title}: ${LABEL.workersMin} 값(${min})이 ${LABEL.workersMax} 값(${max})보다 큽니다`);
		const range = workerRange(id, role);
		if (range.min !== min || range.max !== max) role.workers = { min, max };
	}
	applyRunSettings(next, config, data, errors);
	if (errors.length) return { errors };
	const checked = validateConfig(next);
	return checked.config ? { config: next, warnings: [] } : { errors: checked.errors };
}

/** The run settings' fieldsets (rounds, budget, cleanup, docs) as `base` has them. */
function runSettingsFields(base: StormConfig, retry: FormRetry | undefined): string[] {
	const out: string[] = [];
	const budget = base.budget;
	out.push(
		"<fieldset><legend>실행</legend>",
		// Blank is a valid answer here: no limit. The form hands an empty number input back as "" and `typed` re-renders it as is.
		numberInput(FIELD.rounds, `${LABEL.rounds} (비우면 제한 없음, 0이면 다시 보내지 않음)`, typed(retry, FIELD.rounds, base.rounds ?? ""), 0, MAX_EXTRA_ROUNDS, true),
		"</fieldset>",
		"<fieldset><legend>예산</legend>",
		numberInput(FIELD.budget, `${LABEL.budget} (USD, 0 = 없음)`, typed(retry, FIELD.budget, budget?.perRunUsd ?? 0), 0),
		numberInput(FIELD.budgetWarn, `${LABEL.budgetWarn} (USD, 0 = 경고 없음)`, typed(retry, FIELD.budgetWarn, budget?.warnAtUsd ?? 0), 0),
		select(
			FIELD.budgetExceed,
			"예산을 넘으면",
			EXCEED.map((value) => [value, ON_EXCEED[value]] as const),
			choice(retry?.answers, FIELD.budgetExceed, EXCEED, budget?.onExceed ?? "block-spawns"),
		),
		"</fieldset>",
		"<fieldset><legend>실행이 끝나면 정리</legend>",
		"<p>실행이 끝날 때 최근 3개를 뺀 Storm 실행의 끝난 서브에이전트 omp 기록(대화 기록·부속 파일)을 지웁니다. 결과(.md), 메인 세션, local:// 문서, omp 설정과 통계는 남깁니다.</p>",
		switchSelect(FIELD.cleanup, "실행이 끝나면 정리", base.cleanup === true, retry),
		"</fieldset>",
		"<fieldset><legend>문서 정합</legend>",
		"<p>실행 계약과 역할 프롬프트에 문서 규칙을 넣고, 리뷰에서 문서와 코드가 어긋나는지 확인합니다.</p>",
		switchSelect(FIELD.docs, "문서 정합", base.docs !== false, retry),
		"</fieldset>",
	);
	return out;
}

function whole(data: FormData, errors: string[], name: string, label: string, min: number, max: number): number {
	const value = data[name];
	if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) return value;
	errors.push(`${label}: ${min}~${max.toLocaleString("en-US")} 사이 정수를 넣으세요`);
	return Number.NaN;
}

/** Reads the run settings (rounds, budget, cleanup, docs) into `config`; `base` supplies what an absent answer keeps. */
function applyRunSettings(config: StormConfig, base: StormConfig, data: FormData, errors: string[]): void {
	const amount = (name: string, label: string): number => {
		const value = data[name];
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
		errors.push(`${label}: 0 이상의 숫자를 넣으세요`);
		return Number.NaN;
	};
	// A limit exists only when the user typed one; a blank field removes it.
	const typedRounds = data[FIELD.rounds];
	if (typedRounds === undefined || (typeof typedRounds === "string" && typedRounds.trim() === "")) delete config.rounds;
	else config.rounds = whole(data, errors, FIELD.rounds, LABEL.rounds, 0, MAX_EXTRA_ROUNDS);
	const perRunUsd = amount(FIELD.budget, LABEL.budget);
	const warnAtUsd = amount(FIELD.budgetWarn, LABEL.budgetWarn);
	if (perRunUsd === 0) delete config.budget;
	else {
		if (warnAtUsd > perRunUsd) errors.push(`${LABEL.budgetWarn} 값($${warnAtUsd})이 ${LABEL.budget} 값($${perRunUsd})보다 큽니다`);
		config.budget = {
			perRunUsd,
			...(warnAtUsd === 0 ? {} : { warnAtUsd }),
			onExceed: choice(data, FIELD.budgetExceed, EXCEED, base.budget?.onExceed ?? "block-spawns"),
		};
	}
	if (choice(data, FIELD.cleanup, [ON, OFF], base.cleanup === true ? ON : OFF) === ON) config.cleanup = true;
	else delete config.cleanup;
	if (choice(data, FIELD.docs, [ON, OFF], base.docs === false ? OFF : ON) === OFF) config.docs = false;
	else delete config.docs;
}
