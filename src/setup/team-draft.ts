/**
 * Pure edits of a team draft for the setup editor: one role at a time, a model and then its effort, a fallback only
 * when the user adds one. Nothing here asks or writes; `flows.ts` drives the choices and the approval.
 */
import { providerOf } from "../proposals/build.ts";
import { pickEffort, ROLE_EFFORT } from "../recommend/recommend.ts";
import { DEFAULT_WORKERS, REQUIRED_ROLES, ROLES, roleTitle } from "../roles.ts";
import { entryEffort, formatModelEntry, type ModelEntry, parseModelEntry } from "../selector.ts";
import type { Candidate, Effort, ModelInfo, RoleConfig, RoleId, RoleRecommendation, StormConfig, UiChoiceRow } from "../types.ts";
import { scoreText } from "../lineage/metrics.ts";
import { speedText, tierLabel, usd, visible } from "../view/render.ts";

/** Which model of a role an edit writes: the first one, or the one tried after it. */
export type TeamSlot = "primary" | "fallback";

/** Row value of "the model's own default effort" in an effort list. */
export const MODEL_DEFAULT_EFFORT = "model-default";

/** Whether the team cannot run without this role. */
export function isRequiredRole(id: RoleId): boolean {
	return REQUIRED_ROLES.includes(id);
}

/** One model entry as the editor shows it: `<selector> · <effort>`, or `· 기본 effort` for a bare entry. */
function entryText(entry: string, roleEffort: Effort | undefined): string {
	const { selector } = parseModelEntry(entry);
	const effort = entryEffort(entry, roleEffort);
	return visible(`${selector} · ${effort ?? "기본 effort"}`);
}

/** What a role runs on now, for the role list: its model and effort, then its fallback; or why it has none. */
export function roleChoiceText(config: StormConfig, id: RoleId): string {
	const role = config.roles[id];
	if (role === undefined || role.models.length === 0) {
		return config.disabledRoles?.includes(id) ? "사용 안 함" : "모델 없음";
	}
	const [primary, ...rest] = role.models;
	const fallback = rest.length ? ` → 폴백 ${rest.map((entry) => entryText(entry, role.effort)).join(", ")}` : "";
	return `${entryText(primary!, role.effort)}${fallback}`;
}

/** The role list: every role with what it runs on now. */
export function roleRows(config: StormConfig): UiChoiceRow[] {
	return ROLES.map((spec) => ({ value: spec.id, label: spec.title, description: roleChoiceText(config, spec.id) }));
}

/** The role menu's actions, in the order offered. */
export type RoleAction = "primary" | "add-fallback" | "fallback" | "drop-fallback" | "disable" | "enable" | "back";

/** What can be done to one role now: change its model, add/change/drop its fallback, switch an optional role off or on. */
export function roleActionRows(config: StormConfig, id: RoleId): Array<UiChoiceRow & { value: RoleAction }> {
	const role = config.roles[id];
	const rows: Array<UiChoiceRow & { value: RoleAction }> = [];
	if (role === undefined || role.models.length === 0) {
		// A role switched off comes back on; one Storm had no candidate for gets its first model.
		rows.push(
			config.disabledRoles?.includes(id)
				? { value: "enable", label: "이 역할 다시 사용", description: "모델을 고르면 다시 씁니다" }
				: { value: "enable", label: "모델 고르기", description: "이 역할의 모델이 아직 없습니다" },
		);
	} else {
		rows.push({ value: "primary", label: "모델 바꾸기", description: entryText(role.models[0]!, role.effort) });
		if (role.models.length > 1) {
			rows.push({ value: "fallback", label: "폴백 바꾸기", description: entryText(role.models[1]!, role.effort) });
			rows.push({ value: "drop-fallback", label: "폴백 빼기", description: "주 모델만 씁니다" });
		} else {
			rows.push({ value: "add-fallback", label: "폴백 추가", description: "주 모델이 막히면 쓸 모델을 고릅니다" });
		}
		if (!isRequiredRole(id)) rows.push({ value: "disable", label: "이 역할 사용 안 함", description: "이 역할의 워커를 띄우지 않습니다" });
	}
	rows.push({ value: "back", label: "뒤로" });
	return rows;
}

/** A role's own default effort list position: what the role runs with when the user names nothing. */
function roleEffort(id: RoleId): Effort {
	return ROLE_EFFORT[id];
}

/** The candidates a role can be given, best first: the ranked candidates, the recommended fallback, then models it has now. */
function roleCandidates(recs: readonly RoleRecommendation[], config: StormConfig, id: RoleId): Array<{ selector: string; candidate?: Candidate }> {
	const rec = recs.find((r) => r.role.id === id);
	const out: Array<{ selector: string; candidate?: Candidate }> = [];
	const add = (selector: string, candidate?: Candidate): void => {
		if (!out.some((option) => option.selector === selector)) out.push(candidate ? { selector, candidate } : { selector });
	};
	const chosen = rec?.candidates[rec.chosenIndex];
	if (chosen) add(chosen.selector, chosen);
	for (const candidate of rec?.candidates ?? []) add(candidate.selector, candidate);
	if (rec?.fallback) add(rec.fallback.selector, rec.fallback);
	for (const entry of config.roles[id]?.models ?? []) add(parseModelEntry(entry).selector);
	return out;
}

/**
 * Storm's recommendation for one slot, which the full model picker stars: the role's chosen candidate for the primary,
 * its recommended fallback for the fallback unless that is the primary already.
 */
export function recommendedFor(recs: readonly RoleRecommendation[], config: StormConfig, id: RoleId, slot: TeamSlot): string | undefined {
	const rec = recs.find((r) => r.role.id === id);
	if (slot === "primary") return rec?.candidates[rec.chosenIndex]?.selector;
	const primary = config.roles[id]?.models[0];
	const fallback = rec?.fallback?.selector;
	return fallback !== undefined && (primary === undefined || parseModelEntry(primary).selector !== fallback) ? fallback : undefined;
}

/**
 * The model list for one slot on a host that cannot draw the full model picker: Storm's candidates (★ on the
 * recommendation, with tier, reference cost, speed and score) and the models the role has now. A model already in the
 * other slot is left out.
 */
export function modelRows(
	recs: readonly RoleRecommendation[],
	config: StormConfig,
	id: RoleId,
	slot: TeamSlot,
	catalog: readonly ModelInfo[],
): UiChoiceRow[] {
	const rec = recs.find((r) => r.role.id === id);
	const chosen = rec?.candidates[rec.chosenIndex]?.selector;
	const models = config.roles[id]?.models ?? [];
	const other = models[slot === "primary" ? 1 : 0];
	const otherSelector = other === undefined ? undefined : parseModelEntry(other).selector;
	const rows: UiChoiceRow[] = [];
	const options = roleCandidates(recs, config, id).filter((option) => option.selector !== otherSelector);
	const nameOf = (option: { selector: string; candidate?: Candidate }): string =>
		option.candidate?.label ?? catalog.find((model) => model.selector === option.selector)?.name ?? option.selector;
	for (const option of options) {
		const name = nameOf(option);
		// Two routes of one model share a name; a host without row values tells them apart by the label alone.
		const shared = options.filter((other) => nameOf(other) === name).length > 1 && name !== option.selector;
		const star = option.selector === chosen ? "★ " : "";
		const facts = option.candidate
			? [tierLabel(option.candidate.tier), `참조 비용 ${usd(option.candidate.referenceUsd)}`, speedText(option.candidate.speed), `점수 ${scoreText(option.candidate.int)}`]
			: ["지금 팀의 모델"];
		const label = `${star}${name}${shared ? ` (${option.selector})` : ""}`;
		rows.push({ value: option.selector, label: visible(label), description: visible(`${option.selector} · ${facts.join(" · ")}`) });
	}
	return rows;
}

/** The effort the list puts first for a model: what the user picked, else what the slot has, else Storm's recommendation. */
export function suggestedEffort(
	recs: readonly RoleRecommendation[],
	config: StormConfig,
	id: RoleId,
	selector: string,
	efforts: readonly Effort[],
	picked?: Effort,
): Effort | null {
	if (!efforts.length) return null;
	if (picked !== undefined && efforts.includes(picked)) return picked;
	const role = config.roles[id];
	const entry = role?.models.find((model) => parseModelEntry(model).selector === selector);
	const now = entry === undefined ? undefined : entryEffort(entry, role?.effort);
	if (now !== undefined) return pickEffort(now, efforts);
	const rec = recs.find((r) => r.role.id === id);
	const candidate = [...(rec?.candidates ?? []), ...(rec?.fallback ? [rec.fallback] : [])].find((c) => c.selector === selector);
	return pickEffort(candidate?.effort ?? roleEffort(id), efforts);
}

/** The effort list for one model: the suggested level first, then the others least to most, then the model default. */
export function effortRows(efforts: readonly Effort[], suggested: Effort | null): UiChoiceRow[] {
	const rows: UiChoiceRow[] = [];
	if (suggested !== null) rows.push({ value: suggested, label: suggested, description: "추천" });
	for (const effort of efforts) if (effort !== suggested) rows.push({ value: effort, label: effort });
	rows.push({ value: MODEL_DEFAULT_EFFORT, label: "모델 기본값", description: "effort를 적지 않습니다" });
	return rows;
}

/** A row value from {@link effortRows} as a model entry for `selector`. */
export function entryFor(selector: string, effortValue: string, efforts: readonly Effort[]): ModelEntry {
	const effort = efforts.find((level) => level === effortValue);
	return effort === undefined ? { selector } : { selector, effort };
}

/**
 * A role with every model entry spelled out: a legacy role-level effort becomes each bare entry's own, so changing one
 * model never changes how the others run.
 */
function spelled(role: RoleConfig): RoleConfig {
	if (role.effort === undefined) return { ...role, models: [...role.models] };
	const models = role.models.map((entry) => {
		const { selector } = parseModelEntry(entry);
		const effort = entryEffort(entry, role.effort);
		return formatModelEntry(effort ? { selector, effort } : { selector });
	});
	const next: RoleConfig = { ...role, models };
	delete next.effort;
	return next;
}

/** The draft with `entry` as the role's primary or fallback. A fallback that would repeat the primary is refused. */
export function withModel(config: StormConfig, id: RoleId, slot: TeamSlot, entry: ModelEntry): { config: StormConfig } | { error: string } {
	const current = config.roles[id];
	if (current === undefined) return { error: `${roleTitle(id)}: 팀 설정에 없는 역할입니다.` };
	const role = spelled(current);
	const text = formatModelEntry(entry);
	if (slot === "primary") {
		// The new primary must not stay behind itself as a fallback.
		role.models = [text, ...role.models.slice(1).filter((model) => parseModelEntry(model).selector !== entry.selector)];
	} else {
		if (parseModelEntry(role.models[0]!).selector === entry.selector) {
			return { error: `${roleTitle(id)}: 폴백은 주 모델과 다른 모델이어야 합니다.` };
		}
		role.models = [role.models[0]!, text, ...role.models.slice(2).filter((model) => parseModelEntry(model).selector !== entry.selector)];
	}
	return { config: { ...config, roles: { ...config.roles, [id]: role } } };
}

/** The draft with only the role's primary: every fallback goes. */
export function withoutFallback(config: StormConfig, id: RoleId): StormConfig {
	const current = config.roles[id];
	if (current === undefined || current.models.length < 2) return config;
	const role = spelled(current);
	role.models = role.models.slice(0, 1);
	return { ...config, roles: { ...config.roles, [id]: role } };
}

/** The draft with an optional role switched off: its models and trials go, and it is listed as not in use. */
export function withoutRole(config: StormConfig, id: RoleId): StormConfig {
	if (isRequiredRole(id)) return config;
	const roles = { ...config.roles };
	delete roles[id];
	const next: StormConfig = { ...config, roles, disabledRoles: [...new Set([...(config.disabledRoles ?? []), id])] };
	if (next.trials) {
		const trials = next.trials.filter((trial) => trial.role !== id);
		if (trials.length) next.trials = trials;
		else delete next.trials;
	}
	if (next.fallbackRole === id) delete next.fallbackRole;
	return next;
}

/** The draft with a role back in use on `entry`, with the role's default worker range. */
export function withRole(config: StormConfig, id: RoleId, entry: ModelEntry): StormConfig {
	const spec = ROLES.find((role) => role.id === id);
	if (spec === undefined) return config;
	const disabled = (config.disabledRoles ?? []).filter((role) => role !== id);
	const next: StormConfig = {
		...config,
		roles: { ...config.roles, [id]: { agent: spec.agent, models: [formatModelEntry(entry)], workers: { ...DEFAULT_WORKERS[id] } } },
	};
	if (disabled.length) next.disabledRoles = disabled;
	else delete next.disabledRoles;
	return next;
}

/** A fallback on its primary's provider runs out with it: said in the approval, never refused. */
export function fallbackWarnings(config: StormConfig): string[] {
	const warnings: string[] = [];
	for (const [id, role] of Object.entries(config.roles)) {
		const [primary, ...fallbacks] = role.models.map((entry) => parseModelEntry(entry).selector);
		if (primary === undefined) continue;
		for (const fallback of fallbacks) {
			if (providerOf(fallback) === providerOf(primary)) {
				warnings.push(`${roleTitle(id)}: 폴백 ${fallback} 모델은 주 모델과 같은 Provider입니다. 그 Provider의 쿼터가 소진되면 함께 막힙니다.`);
			}
		}
	}
	return warnings;
}
