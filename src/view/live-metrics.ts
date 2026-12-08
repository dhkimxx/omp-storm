/**
 * The live widget's metric facts. The controller's snapshot is shaped once here, then the ANSI rows and the native
 * description read the same chips; only the layout decides which whole chips fit. Animation never reaches this file.
 *
 * The widget is a glance, not the report: worker counts, elapsed time and a spend under its warning line are in
 * `/storm status`. A chip exists for what a person acts on or must not miss: the round Storm is running (6.5절: a
 * hidden round leaves no transcript line, so this chip is how it is seen), the declared results and their state, the
 * worker admissions Storm stopped or refused, a budget past its warning line, and the one lookup that leads further.
 */
import { formatUsd } from "../policy/spawn.ts";
import { ALL_EXCLUDED_VERDICT } from "../runtime/closeout.ts";
import {
	INTEGRATION_CANDIDATES,
	NO_DECLARED_RESULTS,
	OUT_OF_PLAN_LABEL,
	resultFacts,
	TREE_CHANGE_LABEL,
	WORKER_CHANGE_LABEL,
	type ResultFactOptions,
	type ResultFacts,
} from "../runtime/result-facts.ts";
import type { InfoTone, LiveRunRecord, RunRecord } from "../types.ts";
import { roundChip, RUN_APPEARANCE, type RunPhase } from "./appearance.ts";
import { RETAINED_ACCEPTED, RETAINED_LABEL } from "./results.ts";

/** The command that maps a short lane name to its actual worker, then the command to talk to that worker. */
export const LANE_HUB_HINT = "/storm agents → /hub";
/** The full lane names (and, once placed, their workers). */
export const LANE_AGENTS_HINT = "/storm agents";
/** The details of an urgent state, when no worker is there to reach. */
export const STATUS_HINT = "/storm status";

/** What the lanes offer to look up: workers to talk to (`hub`), or only their full names (`agents`). */
export type LiveLookup = "hub" | "agents";
export type LiveMetricKey = "round" | "results" | "stopped" | "refused" | "budget" | "lookup";
export type LiveMetricIcon = "icon.goal" | "icon.cost";
export type LiveMetricTone = InfoTone | "dim";
/** Spend only: the run crossed the approved warning line, or the approved hard limit. */
type LiveSpendState = "warn" | "limit" | "over";

/** One whole way to show a chip's value; the layout may pick a shorter form, never a clipped fragment. */
export interface LiveMetricForm {
	/** The fact, bold in the chip's tone. Empty when this form keeps only the chip's state words. */
	readonly value: string;
	/** Muted detail after the value and the state words. */
	readonly suffix?: string;
}

export interface LiveMetricChip {
	readonly key: LiveMetricKey;
	readonly icon?: LiveMetricIcon;
	/** Longest first. */
	readonly forms: readonly LiveMetricForm[];
	/** Words in the chip's tone that every form keeps after its value: a result's state, a budget's state and action. */
	readonly state?: string;
	/** One accessible sentence for native aria, independent of the form the layout chose. */
	readonly aria: string;
	readonly tone: LiveMetricTone;
	/** Something to act on: the layout keeps it before the lookup and a calm result. */
	readonly urgent?: true;
}

export interface LiveMetricFacts {
	readonly phase: { readonly label: string; readonly tone: LiveMetricTone };
	/** Display order; the layout may skip a chip to keep an urgent one. */
	readonly chips: readonly LiveMetricChip[];
	/** The values the widget dedupes updates on; animation ticks never rebuild it. */
	readonly key: string;
}

/** The word 예산 is in each: without colour (plain, 16 colours) or with the ASCII preset's bare `$`, it still says what crossed. */
const SPEND_LABEL: Record<LiveSpendState, string> = { warn: "예산 경고", limit: "예산 한도 도달", over: "예산 초과" };

/** The ledger closes spending at equality, not on the next billed request. */
function spendState(run: RunRecord): LiveSpendState | undefined {
	const budget = run.budget;
	if (!budget || !Number.isFinite(run.costUsd) || !Number.isFinite(budget.perRunUsd) || budget.perRunUsd <= 0) return undefined;
	if (run.costUsd > budget.perRunUsd) return "over";
	if (run.costUsd === budget.perRunUsd) return "limit";
	const warnAt = budget.warnAtUsd;
	if (warnAt != null && Number.isFinite(warnAt) && warnAt > 0 && run.costUsd >= warnAt) return "warn";
	return undefined;
}

function money(value: number, digits: number): string {
	return Number.isFinite(value) ? `$${value.toFixed(digits)}` : "$?";
}

const form = (value: string, suffix: string): LiveMetricForm => (suffix === "" ? { value } : { value, suffix });

/** Longest first, without a form that draws the same as the one before it. */
function distinct(forms: readonly LiveMetricForm[]): LiveMetricForm[] {
	const out: LiveMetricForm[] = [];
	for (const next of forms) {
		const last = out.at(-1);
		if (last === undefined || last.value !== next.value || last.suffix !== next.suffix) out.push(next);
	}
	return out;
}

const present = <T>(value: T | undefined): value is T => value !== undefined;

/** The candidate count, only when the caller read this run's integration journal (a typed projection exists). */
function candidatesText(facts: ResultFacts): string | undefined {
	const integration = facts.integration;
	return integration?.kind === "recorded" ? `${INTEGRATION_CANDIDATES} ${Math.max(0, Math.floor(integration.candidates ?? 0))}` : undefined;
}

/**
 * Official result progress, never a lane's model-supplied progress and never the long criterion. Every form keeps the
 * accepted/in-scope count and the result's state words: blocked, exhausted or unmet first. Retained acceptance keeps
 * its word in every form, the narrowest included, so it never reads as applied work (B7). Out-of-plan deliveries and
 * integration candidates are evidence that fills only spare width. Without a declared result there is no fraction:
 * `선언된 결과 없음`, then what the record holds instead (workers that recorded changes, or the caller's own tree read).
 */
function resultChip(facts: ResultFacts): LiveMetricChip | undefined {
	const outOfPlan = facts.outOfPlan === 0 ? undefined : `${OUT_OF_PLAN_LABEL} ${facts.outOfPlan}`;
	const candidates = candidatesText(facts);
	const evidence = [outOfPlan, candidates].filter(present);
	if (!facts.hasDeclared) {
		if (!facts.noResultsNotice) return undefined;
		const changed =
			facts.changedPaths === undefined
				? facts.activity.changed === 0
					? undefined
					: `${WORKER_CHANGE_LABEL} ${facts.activity.changed}`
				: `${TREE_CHANGE_LABEL} ${facts.changedPaths}`;
		const tail = [changed, ...evidence].filter(present).join(" · ");
		return {
			key: "results",
			icon: "icon.goal",
			forms: distinct([form(NO_DECLARED_RESULTS, tail === "" ? "" : ` · ${tail}`), form(NO_DECLARED_RESULTS, "")]),
			aria: tail === "" ? NO_DECLARED_RESULTS : `${NO_DECLARED_RESULTS}, ${tail}`,
			tone: "dim",
		};
	}
	const tail = evidence.map(part => ` · ${part}`).join("");
	const counts = facts.progress.counts;
	if (counts.inScope === 0) {
		// Every declared row is out of the user's scope: no fraction, no success.
		const excluded = `${ALL_EXCLUDED_VERDICT} ${counts.excluded}`;
		return { key: "results", icon: "icon.goal", forms: distinct([form(excluded, tail), form(excluded, "")]), aria: `${excluded}${tail}`, tone: "dim" };
	}
	const action = counts.blocked > 0 ? `차단 ${counts.blocked}` : counts.exhausted > 0 ? `재시도 소진 ${counts.exhausted}` :
		counts.unmet > 0 ? (counts.unmet > 1 ? `미충족 ${counts.unmet}` : "미충족") : "";
	const state = action !== "" ? action : counts.accepted === counts.inScope ? undefined :
		counts.unjudged > 0 ? `판정 전 종료 ${counts.unjudged}` : facts.progress.focus?.stateLabel;
	const retained = facts.retained.count;
	const retainedOnly = retained > 0 && retained === counts.accepted;
	const value = `${retainedOnly ? RETAINED_ACCEPTED : "이행"} ${counts.accepted}/${counts.inScope}`;
	const kept = retained > 0 && !retainedOnly ? ` · ${RETAINED_LABEL} ${retained}` : "";
	const excluded = counts.excluded === 0 ? "" : ` · 제외 ${counts.excluded}`;
	const tone: LiveMetricTone = facts.progress.tone === "muted" ? "dim" : facts.progress.tone;
	return {
		key: "results",
		icon: "icon.goal",
		forms: distinct([form(value, `${kept}${excluded}${tail}`), form(value, `${kept}${excluded}`), form(value, kept)]),
		...(state === undefined ? {} : { state }),
		aria: `결과 ${[...facts.parts, ...(candidates === undefined ? [] : [candidates])].join(" · ")}`,
		tone,
		...(action === "" ? {} : { urgent: true }),
	};
}

/** Worker admissions Storm itself stopped or refused: each is a worker's action state, never a result's. */
function workerChips(facts: ResultFacts): LiveMetricChip[] {
	const chips: LiveMetricChip[] = [];
	const stopped = facts.stormStops?.count ?? 0;
	if (stopped > 0) {
		chips.push({ key: "stopped", forms: [{ value: `워커 중단 ${stopped}` }], aria: `Storm이 멈춘 워커 ${stopped}`, tone: "warning", urgent: true });
	}
	const refused = facts.activity.refused;
	if (refused > 0) {
		chips.push({ key: "refused", forms: [{ value: `워커 차단 ${refused}` }], aria: `Storm이 거부한 워커 배치 ${refused}`, tone: "warning", urgent: true });
	}
	return chips;
}

/** Spend appears only past the approved warning line. At the hard limit every form keeps the action it takes. */
function budgetChip(run: RunRecord): LiveMetricChip | undefined {
	const state = spendState(run);
	const budget = run.budget;
	if (state === undefined || budget === undefined) return undefined;
	const limit = formatUsd(budget.perRunUsd);
	const spent = formatUsd(run.costUsd);
	const floor = run.spend?.lowerBound === true ? " (하한)" : "";
	const action = state === "warn" ? "" : budget.onExceed === "stop" ? "종료 중" : "새 배치 차단";
	const label = SPEND_LABEL[state];
	return {
		key: "budget",
		icon: "icon.cost",
		forms: distinct([{ value: `${spent}${floor}/${limit}` }, { value: `${money(run.costUsd, 2)}${floor}` }, { value: "" }]),
		state: action === "" ? label : `${label} · ${action}`,
		aria: `비용 ${spent}${floor} / 예산 ${limit}, ${action === "" ? label : `${label}, ${action}`}`,
		tone: state === "warn" ? "warning" : "error",
		urgent: true,
	};
}

/** Workers to reach first; an urgent state without one points at its details; otherwise the lanes' full names. */
function lookupChip(lookup: LiveLookup | undefined, urgent: boolean): LiveMetricChip | undefined {
	if (lookup === "hub") {
		return {
			key: "lookup",
			forms: [{ value: LANE_HUB_HINT }, { value: LANE_AGENTS_HINT }],
			aria: "전체 레인 이름과 워커는 /storm agents, 워커와 대화는 /hub",
			tone: "dim",
		};
	}
	if (urgent) return { key: "lookup", forms: [{ value: STATUS_HINT }], aria: "자세한 상태는 /storm status", tone: "dim" };
	if (lookup === "agents") return { key: "lookup", forms: [{ value: LANE_AGENTS_HINT }], aria: "전체 레인 이름은 /storm agents", tone: "dim" };
	return undefined;
}

/**
 * Shape the snapshot once per controller update; the same facts feed ANSI and native output. No chip reads the clock:
 * `_now` keeps the callers' argument order.
 */
export function liveMetricFacts(
	run: LiveRunRecord,
	phase: RunPhase,
	_now: number,
	options: ResultFactOptions & { lookup?: LiveLookup } = {},
): LiveMetricFacts {
	const look = RUN_APPEARANCE[phase];
	const facts = resultFacts(run, options);
	// The round Storm sent and whose turn is still the run's: the one sign a hidden round is under way (6.1절, 6.5절).
	const round = roundChip(run.runRound, run.maxRounds);
	const chips: LiveMetricChip[] = [
		...(round === undefined ? [] : [{ key: "round" as const, forms: [{ value: round }], aria: round, tone: "accent" as const }]),
		resultChip(facts),
		...workerChips(facts),
		budgetChip(run),
	].filter(present);
	const lookup = lookupChip(options.lookup, chips.some(chip => chip.urgent === true));
	if (lookup !== undefined) chips.push(lookup);
	return {
		phase: { label: look.label, tone: look.tone },
		chips,
		// Every displayed word, tone and accessible sentence: a settled ledger repaints, an invisible counter does not.
		key: JSON.stringify([phase, chips.map(chip => [chip.key, chip.forms, chip.state ?? null, chip.tone, chip.aria])]),
	};
}
