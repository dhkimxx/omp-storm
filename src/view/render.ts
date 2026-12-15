import { shortHash } from "../config/canonical.ts";
import { unknownFields } from "../config/schema.ts";
import { formatUsd } from "../policy/spawn.ts";
import { agentRows, agentStatusSpans, renderAgentRows } from "../report/agents.ts";
import { PREFLIGHT_HANDS_OFF, preflightItemLines, preflightSummary } from "../report/preflight-text.ts";
import { DEFAULT_WORKERS, ROLE_AGENT_PREFIX, ROLES, roleTitle, SETUP_DEFAULTS, STORM_VERSION, workerRange } from "../roles.ts";
import { CHECKOUT_CLEANUP_NOTE, CHECKOUT_PLACEMENT_NOTE, CHECKOUT_SNAPSHOT_NOTE, PLANLESS_PLACEMENT_NOTE, RETAINED_SOURCE_NOTE } from "../runtime/contract-text.ts";
import { CAPTURE_UNKNOWN_LABEL, WORKER_STOP_LABEL, closeoutBrief } from "../runtime/closeout.ts";
import { activeMs, goalTotals } from "../runtime/goal.ts";
import { integrationLine, resultFacts, workerCountText, type ResultFacts } from "../runtime/result-facts.ts";
import { CONTINUATION_HEAD } from "../runtime/resume.ts";
import { reviewLine } from "../runtime/review.ts";
import { endLabel, STATUS_LABEL } from "../runtime/rounds.ts";
import { outOfPlanLine, unplannedLine } from "../runtime/unplanned.ts";
import { idleAppearance, roundChip, RUN_APPEARANCE, STORM_MARK, waitingLook, waitingOf } from "./appearance.ts";
import { GOAL_LABEL, goalText } from "./closeout.ts";
import { resultRowText, type ResultProgress } from "./results.ts";
import type { CandidateProjection } from "../runtime/integration-controller-port.ts";
import type {
	BudgetConfig,
	CloseoutBrief,
	InfoLine,
	InfoSpan,
	InfoTone,
	MetricValue,
	QuotaState,
	RequiredCheck,
	RoleConfig,
	RunRecord,
	RunSpendNote,
	RunWaitingState,
	RunPlan,
	ShadowInfo,
	SpawnRecord,
	StatusView,
	StoredPriority,
	StormConfig,
	Tier,
	TrialConfig,
	TrialSide,
	TrialView,
	WaitCause,
} from "../types.ts";

const DASH = "—";
/** Control characters (ESC and line breaks among them), bidi marks and Unicode line separators. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;

/**
 * A string that came from a config file or a file name, made safe to show on one line: every unsafe character
 * becomes a visible \u escape, so the string cannot start a line of its own, hide what follows or move the cursor.
 */
export function visible(text: string): string {
	return text.replace(UNSAFE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function pct(v: number | null | undefined): string {
	return v == null || !Number.isFinite(v) ? DASH : `${Math.round(v * 100)}%`;
}
export function int(v: number | null | undefined): string {
	return v == null || !Number.isFinite(v) ? DASH : Math.round(v).toLocaleString("en-US");
}
export function usd(v: number | null | undefined): string {
	return v == null || !Number.isFinite(v) ? DASH : `$${v.toFixed(4)}`;
}
function ms(v: number | null | undefined): string {
	return v == null || !Number.isFinite(v) ? DASH : `${Math.round(v)}ms`;
}
/** Anything not measured from the user's own runs is marked as an estimate. */
export function speedText(m: MetricValue): string {
	return m.value === null ? `${DASH} tok/s` : `${m.source === "measured" ? "" : "≈"}${int(m.value)} tok/s`;
}
export function tierLabel(t: Tier | null | undefined): string {
	return t === "cheap" ? "저가" : t === "general" ? "일반" : t === "premium" ? "고가" : DASH;
}
const QUOTA: Record<QuotaState, string> = {
	available: "여유",
	limited: "제한",
	exhausted: "소진",
	unknown: "알 수 없음",
};
/** Only an exhausted quota is an error; a limited one still routes, so it is a warning. */
const QUOTA_TONE: Record<QuotaState, InfoTone> = {
	available: "accent",
	limited: "warning",
	exhausted: "error",
	unknown: "muted",
};
/** A quota state's icon; only limited/exhausted claim a problem. */
const QUOTA_ICON: Record<QuotaState, NonNullable<InfoLine["icon"]>> = {
	available: "status.info",
	limited: "status.warning",
	exhausted: "status.error",
	unknown: "status.info",
};
/** A candidate's quota state, with the reset time of an exhausted one when it is known. */
export function quotaText(state: QuotaState, resetsAt?: number): string {
	return state === "exhausted" && resetsAt !== undefined ? `${QUOTA[state]} · ${time(resetsAt)} 재설정` : QUOTA[state];
}
const PRIORITY_LABEL: Record<StoredPriority, string> = {
	balanced: "균형",
	quality: "품질 우선",
	cost: "비용 우선",
	// No longer choices; a config that still has one behaves as balanced.
	speed: "균형(이전 값 speed)",
	quota: "균형(이전 값 quota)",
};
export function priorityLabel(p: StoredPriority): string {
	return PRIORITY_LABEL[p];
}
const ISOLATION: Record<StormConfig["isolation"], string> = { shared: "공유 작업 트리", isolated: "팀 격리(리뷰 포함)" };
/**
 * What passing the budget does. Storm sees spend after it happens, so neither choice stops work already running: both
 * stop new spawns and refuse every message to a worker; `stop` also aborts the director's turn and the next request of
 * a running worker (B3, F3).
 */
export const ON_EXCEED: Record<BudgetConfig["onExceed"], string> = {
	"block-spawns": "새 스폰·모든 워커 메시지 차단(도는 턴은 끝까지)",
	stop: "새 스폰·모든 워커 메시지 차단과 감독 응답·도는 워커의 다음 요청 중단",
};

/** Local "YYYY-MM-DD HH:mm". */
export function time(ms: number | null | undefined): string {
	if (ms == null) return DASH;
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function age(ms: number | null, now: number): string {
	if (ms == null) return "데이터 없음";
	const h = Math.max(0, Math.round((now - ms) / 3_600_000));
	return h < 48 ? `${h}시간 전` : `${Math.round(h / 24)}일 전`;
}
function cell(s: string): string {
	return visible(s).replace(/\|/g, "\\|");
}

export function fallbackText(role: string | undefined): string {
	return role === undefined ? "차단" : `${roleTitle(role)} 역할 모델로 대체`;
}

/** Local "YYYY-MM-DD HH:mm" for ISO strings; unparsable text is shown as is. */
export function isoText(s: string): string {
	const t = Date.parse(s);
	return Number.isFinite(t) ? time(t) : s;
}

/** One line describing a trial: role, candidate, share, spawn cap, period and budget. */
export function trialText(t: TrialConfig): string {
	return visible(
		`${roleTitle(t.role)} · ${t.model}${t.effort ? `:${t.effort}` : ""} · 비율 ${pct(t.share)} · 최대 ${t.maxSpawns}회 · ${isoText(t.startsAt)} ~ ${isoText(t.endsAt)} · 예산 $${t.budgetUsd}`,
	);
}

export function budgetText(b: BudgetConfig): string {
	return `실행당 $${b.perRunUsd}${b.warnAtUsd != null ? ` (경고 $${b.warnAtUsd})` : ""}, 초과 시 ${ON_EXCEED[b.onExceed]}`;
}

interface DiffRow {
	/** What changed, e.g. "구현 모델"; rollback labels list these. */
	field: string;
	text: string;
	/** The rich form of a model row; other rows stay Markdown. */
	info?: readonly InfoSpan[];
}

/** Old model values muted, the new primary accented, new fallbacks muted: all text stays exactly as the row's. */
function modelRowSpans(
	field: string,
	oldModels: readonly string[] | undefined,
	newModels: readonly string[] | undefined,
	whole: boolean,
): InfoSpan[] {
	const models = (list: readonly string[], toneOf: (index: number) => InfoTone): InfoSpan[] => {
		const out: InfoSpan[] = [];
		for (const [index, model] of list.entries()) {
			if (index > 0) out.push({ text: ", " });
			out.push({ text: visible(model), tone: toneOf(index) });
		}
		return out;
	};
	const next = newModels === undefined ? [{ text: "(삭제)" }] : models(newModels, (index) => (index === 0 ? "accent" : "muted"));
	const spans: InfoSpan[] = [{ text: `- ${visible(field)}: ` }];
	if (whole) {
		spans.push(...next);
		return spans;
	}
	spans.push(...(oldModels === undefined ? [{ text: DASH, tone: "muted" as const }] : models(oldModels, () => "muted")));
	spans.push({ text: " → " }, ...next);
	return spans;
}

/** Fields Storm does not know, with their values: they do nothing, but the hash covers them. */
function unknownText(config: StormConfig): string {
	return unknownFields(config)
		.map((f) => `${f.path}=${JSON.stringify(f.value)}`)
		.join(", ");
}

const RETIRED = "(더는 쓰지 않는 필드)";

/**
 * The stored value of a retired key, which the types no longer declare and the schema does not check: any JSON
 * shows as it is, so the approval never hides what the hash covers.
 */
function retiredText(holder: object | undefined, key: string): string {
	const value = holder === undefined ? undefined : (holder as Record<string, unknown>)[key];
	return value === undefined ? "없음" : typeof value === "string" ? value : JSON.stringify(value);
}

/** Every difference the config hash covers, one row each; with no `prev`, every set field of `next`. */
function diffRows(prev: StormConfig | undefined, next: StormConfig, rich = false): DiffRow[] {
	const rows: DiffRow[] = [];
	const line = (field: string, a: string | undefined, b: string, info?: () => readonly InfoSpan[]) => {
		if (prev === undefined) rows.push({ field, text: `- ${field}: ${b}`, ...(info ? { info: info() } : {}) });
		else if (a !== b) rows.push({ field, text: `- ${field}: ${a ?? DASH} → ${b}`, ...(info ? { info: info() } : {}) });
	};
	line("우선순위", prev && priorityLabel(prev.priority), priorityLabel(next.priority));
	// An obligation the run must meet: every exact executable and argument, as approved, one row per check. Early in
	// the diff so a small terminal cannot cut the added obligation off the end.
	if (prev?.requiredChecks !== undefined || next.requiredChecks !== undefined) {
		const before = prev?.requiredChecks ?? [];
		const after = next.requiredChecks ?? [];
		const beforeByName = new Map(before.map((check) => [check.name, check]));
		const afterByName = new Map(after.map((check) => [check.name, check]));
		const names = [...before.map((check) => check.name), ...after.map((check) => check.name).filter((name) => !beforeByName.has(name))];
		for (const name of names) {
			const a = beforeByName.get(name);
			const b = afterByName.get(name);
			const field = `필수 검사 ${name}`;
			const aText = a === undefined ? undefined : checkSpec(a);
			const bText = b === undefined ? undefined : checkSpec(b);
			if (prev === undefined) {
				if (b !== undefined) rows.push({ field, text: `- ${field}: ${bText}` });
			} else if (a === undefined) rows.push({ field, text: `- ${field} 추가: ${bText}` });
			else if (b === undefined) rows.push({ field, text: `- ${field} 삭제: ${aText}` });
			else if (aText !== bText) rows.push({ field, text: `- ${field}: ${aText} → ${bText}` });
		}
		const beforeOrder = before.map((check) => check.name);
		const afterOrder = after.map((check) => check.name);
		const sameNames =
			beforeOrder.length === afterOrder.length &&
			beforeOrder.every((name) => afterByName.has(name)) &&
			afterOrder.every((name) => beforeByName.has(name));
		if (sameNames && beforeOrder.some((name, i) => name !== afterOrder[i])) {
			line("필수 검사 순서", beforeOrder.join(" → "), afterOrder.join(" → "));
		}
		if (!before.length && !after.length) {
			line("필수 검사", prev?.requiredChecks !== undefined ? "없음" : undefined, next.requiredChecks !== undefined ? "없음" : DASH);
		}
	}
	const beforeJobs = new Map(prev?.jobs?.map(job => [job.name, job]));
	const afterJobs = new Map(next.jobs?.map(job => [job.name, job]));
	for (const name of new Set([...beforeJobs.keys(), ...afterJobs.keys()])) {
		const a = beforeJobs.get(name);
		const b = afterJobs.get(name);
		line(`정형 작업 ${name}`, a === undefined ? undefined : JSON.stringify(a), b === undefined ? "(삭제)" : JSON.stringify(b));
	}
	if (beforeJobs.size === 0 && afterJobs.size === 0 && (prev?.jobs !== undefined || next.jobs !== undefined)) {
		line("정형 작업", prev?.jobs === undefined ? undefined : "없음", next.jobs === undefined ? DASH : "없음");
	}
	const ids = new Set([...Object.keys(prev?.roles ?? {}), ...Object.keys(next.roles)]);
	for (const id of ids) {
		const a = prev?.roles[id];
		const b = next.roles[id];
		const title = roleTitle(id);
		// Comma-joined here: in a diff "→" already means old → new, so it cannot also mean attempt order.
		const modelField = `${title} 모델`;
		line(modelField, a && a.models.join(", "), b ? b.models.join(", ") : "(삭제)", rich ? () => modelRowSpans(modelField, a?.models, b?.models, prev === undefined) : undefined);
		// The agent definition decides the role's prompt and tools; only a non-standard one is worth a line.
		const standard = `${ROLE_AGENT_PREFIX}${id}`;
		if ((a && a.agent !== standard) || (b && b.agent !== standard)) line(`${title} 에이전트 정의`, a?.agent, b?.agent ?? DASH);
		// Role-level effort is only a default for entries without a suffix; Storm no longer writes it.
		if (a?.effort !== undefined || b?.effort !== undefined) line(`${title} effort`, a ? (a.effort ?? DASH) : undefined, b?.effort ?? DASH);
		line(`${title} 워커`, a ? workerText(id, a) : undefined, b ? workerText(id, b) : DASH);
		if (prev !== undefined) line(`${title} contextCap${RETIRED}`, retiredText(a, "contextCap"), retiredText(b, "contextCap"));
	}
	if (prev !== undefined || next.disabledRoles?.length) line("사용 안 함", prev && (disabledTitles(prev) || "없음"), disabledTitles(next) || "없음");
	line("추가 라운드", prev && roundsText(prev.rounds), roundsText(next.rounds));
	line("격리", prev && ISOLATION[prev.isolation], ISOLATION[next.isolation]);
	line("예산", prev && (prev.budget ? budgetText(prev.budget) : "없음"), next.budget ? budgetText(next.budget) : "없음");
	line("실행 중 다른 에이전트", prev && fallbackText(prev.fallbackRole), fallbackText(next.fallbackRole));
	line("실행이 끝나면 정리", prev && (prev.cleanup === true ? "켬" : "끔"), next.cleanup === true ? "켬" : "끔");
	line("문서 정합", prev && (prev.docs === false ? "끔" : "켬"), next.docs === false ? "끔" : "켬");
	const prevTrials = new Map((prev?.trials ?? []).map((t) => [t.id, t]));
	const nextTrials = new Map((next.trials ?? []).map((t) => [t.id, t]));
	for (const id of new Set([...prevTrials.keys(), ...nextTrials.keys()])) {
		const a = prevTrials.get(id);
		const b = nextTrials.get(id);
		const field = `${roleTitle((a ?? b)!.role)} 시험 사용`;
		if (prev === undefined) {
			if (b) rows.push({ field, text: `- 시험 사용: ${trialText(b)}` });
		} else if (!a && b) rows.push({ field, text: `- 시험 사용 추가: ${trialText(b)}` });
		else if (a && !b) rows.push({ field, text: `- 시험 사용 삭제: ${trialText(a)}` });
		else if (a && b && trialText(a) !== trialText(b)) rows.push({ field, text: `- 시험 사용: ${trialText(a)} → ${trialText(b)}` });
	}
	if (prev !== undefined) {
		// Ignored since 0.10, but still hashed: a change here is why an otherwise equal config needs approval.
		for (const key of ["contract", "runtime", "contextCap"] as const) {
			line(`${key}${RETIRED}`, retiredText(prev, key), retiredText(next, key));
		}
	}
	const unknownPrev = prev && unknownText(prev);
	const unknownNext = unknownText(next);
	if (unknownPrev || unknownNext) line("알 수 없는 필드", unknownPrev || "없음", unknownNext || "없음");
	// Every row is one line whatever the config holds: its strings (models, agent names, old and unknown fields) are a teammate's.
	return rows.map((row) => ({ field: visible(row.field), text: visible(row.text), ...(row.info ? { info: row.info } : {}) }));
}

/**
 * The diff as Markdown. `info` (TUI only) adds semantic spans for role-model rows, with indexes local to the returned
 * Markdown and the exact same visible text; the plain parameter keeps every existing caller's output.
 */
export function renderConfigDiff(prev: StormConfig | undefined, next: StormConfig, info?: InfoLine[]): string {
	const rows = diffRows(prev, next, info !== undefined);
	if (!rows.length) return "변경 없음";
	const out: string[] = [];
	if (prev === undefined) {
		const index = out.length;
		out.push("새 설정");
		if (info) info.push({ index, spans: [{ text: "새 설정", tone: "accent" }] });
	}
	for (const row of rows) {
		const index = out.length;
		out.push(row.text);
		if (info && row.info) info.push({ index, spans: row.info });
	}
	return out.join("\n");
}

/** What 「실행이 끝나면 정리」 deletes, in the words of the approval that switches it on. */
export const CLEANUP_WHAT = "(실행이 끝날 때마다 최근 3개를 뺀 Storm 실행의 끝난 서브에이전트 omp 기록을 지웁니다)";

/** The head of the one line that carries every setting a first-setup summary folded because it holds the default. */
export const SUMMARY_DEFAULTS = "그 밖의 설정(기본값)";

/**
 * Whether a first-setup row only restates a default, so the summary may fold it. Models, efforts, agent definitions,
 * required checks, jobs, the budget, disabled roles and trials are never folded; cleanup is shown while it is on,
 * because it deletes records.
 */
function foldsAsDefault(field: string, config: StormConfig): boolean {
	if (field === "우선순위") return config.priority === SETUP_DEFAULTS.priority;
	if (field === "추가 라운드") return config.rounds === undefined;
	if (field === "격리") return config.isolation === SETUP_DEFAULTS.isolation;
	if (field === "실행 중 다른 에이전트") return config.fallbackRole === SETUP_DEFAULTS.fallbackRole;
	if (field === "문서 정합") return config.docs !== false;
	if (field === "실행이 끝나면 정리") return config.cleanup !== true;
	const role = ROLES.find((spec) => field === `${roleTitle(spec.id)} 워커`);
	if (role === undefined) return false;
	const range = workerRange(role.id, config.roles[role.id]);
	const standard = DEFAULT_WORKERS[role.id];
	return range.min === standard.min && range.max === standard.max;
}

/**
 * A new team in a few lines: every role's models and efforts and each setting that differs from the default on its
 * own line, then every default-valued setting with its value on one line. Nothing the config hash covers is left
 * out, so the summary can stand beside the approval selector on its own; it is only shorter.
 */
export function renderTeamSummary(next: StormConfig, info?: InfoLine[], outside: readonly string[] = []): string {
	const rows = diffRows(undefined, next, info !== undefined);
	const out: string[] = [];
	const folded = new Set<string>();
	for (const row of rows) {
		if (foldsAsDefault(row.field, next)) {
			folded.add(row.field);
			continue;
		}
		const index = out.length;
		// Cleanup deletes records: the row itself says what it deletes, so no separate notice has to.
		out.push(row.field === "실행이 끝나면 정리" ? `${row.text} ${CLEANUP_WHAT}` : row.text);
		if (info && row.info) info.push({ index, spans: row.info });
	}
	// A role Storm had no candidate for is not in the team: it borrows the nearest role's models at run time.
	for (const spec of ROLES) {
		if (next.roles[spec.id] === undefined && !next.disabledRoles?.includes(spec.id)) out.push(`- ${spec.title} 모델: 없음(가까운 역할의 모델을 씁니다)`);
	}
	// `outside`: facts beside the team that the hash does not cover (where web_search goes), folded into the same line.
	if (folded.size || outside.length) {
		const index = out.length;
		const text = folded.size ? `- ${SUMMARY_DEFAULTS}: ${[...foldedText(folded, next), ...outside].join(" · ")}` : `- ${outside.join(" · ")}`;
		out.push(text);
		info?.push({ index, spans: [{ text, tone: "muted" }] });
	}
	return out.join("\n");
}

/** The folded settings in a few words each, every value spelled; the worker ranges in the order of the model lines. */
function foldedText(fields: ReadonlySet<string>, config: StormConfig): string[] {
	const parts: string[] = [];
	if (fields.has("우선순위")) parts.push(`우선순위 ${priorityLabel(config.priority)}`);
	const workers = ROLES.filter((spec) => fields.has(`${roleTitle(spec.id)} 워커`)).map((spec) => `${spec.title} ${workerText(spec.id, config.roles[spec.id])}`);
	if (workers.length) parts.push(`워커(${workers.join(", ")})`);
	if (fields.has("추가 라운드")) parts.push("라운드 제한 없음");
	if (fields.has("격리")) parts.push(ISOLATION[config.isolation]);
	if (fields.has("실행 중 다른 에이전트")) parts.push("다른 에이전트는 구현 모델");
	if (fields.has("문서 정합")) parts.push("문서 정합 켬");
	if (fields.has("실행이 끝나면 정리")) parts.push("정리 끔");
	return parts;
}

/** Names of what differs between two configs ("구현 모델", "예산", ...), in diff order without repeats. */
export function changedFields(prev: StormConfig, next: StormConfig): string[] {
	return [...new Set(diffRows(prev, next).map((row) => row.field))];
}

/** The shadowing definitions as a warning section; none → no lines. `paths: false` names only the agent and where it is defined. */
export function shadowLines(shadows: readonly ShadowInfo[], paths = true): string[] {
	if (!shadows.length) return [];
	return [
		// One short line: in the approval dialog every row above the diff is a row a small terminal can still show.
		"### 경고: 가림 정의 (플러그인 에이전트 정의를 가리는 파일, 승인에 포함됩니다)",
		...shadows.map((s) => visible(`- ${s.agent} (${s.scope === "project" ? "프로젝트" : "사용자"})${paths ? `: ${s.path}` : ""}`)),
	];
}

/** Titles of the roles the user chose not to use, comma-joined; "" when every role is in use. */
function disabledTitles(config: StormConfig): string {
	return (config.disabledRoles ?? []).map((id) => visible(roleTitle(id))).join(", ");
}

/** "2~4", or "2" when min equals max. */
export function workerText(id: string, role: RoleConfig | undefined): string {
	const w = workerRange(id, role);
	return w.min === w.max ? String(w.min) : `${w.min}~${w.max}`;
}

/** The extra-rounds setting: the number in force; an absent one is no limit. */
function roundsText(rounds: number | undefined): string {
	return rounds === undefined ? "제한 없음" : String(rounds);
}

/** One status line of a role: models, effort and worker range. */
function roleLine(id: string, r: RoleConfig): string {
	return visible(`- ${roleTitle(id)}: ${r.models.join(" → ") || DASH}${r.effort ? ` · ${r.effort}` : ""} · 워커 ${workerText(id, r)}`);
}

/** A required check with its exact executable and arguments: the obligation the user approves, never a shell string. */
export function checkText(check: RequiredCheck): string {
	return visible(`${check.name}: ${checkSpec(check)}`);
}

/** What the hash covers of one check besides its name: the argv, and its own time limit when it sets one. */
function checkSpec(check: RequiredCheck): string {
	const argv = JSON.stringify(check.argv);
	if (check.timeoutMs === undefined) return argv;
	const seconds = check.timeoutMs % 1000 === 0 ? `${check.timeoutMs / 1000}초` : `${check.timeoutMs}ms`;
	return `${argv} · 제한 시간 ${seconds}`;
}

function versionLine(newer: string | undefined): string {
	return newer ? `- Storm ${STORM_VERSION} · 새 버전 ${visible(newer)} 설치됨 → /restart 로 적용` : `- Storm ${STORM_VERSION}`;
}

interface StatusState {
	label: string;
	tone: InfoTone;
	action?: string;
}

/** The team and consent state an idle status reports; a run's live phase takes precedence over both. */
function statusState(view: StatusView, resume: boolean, resumeAction = true): StatusState {
	if (view.run) {
		// The record says the run waits; a dialog inside a turn (`waiting-user`) is not this wait.
		const waiting = view.run.waiting === undefined
			? undefined
			: waitingLook(view.run, view.runPhase ?? "between-rounds", view.reviewNeeded);
		if (waiting !== undefined) return { label: waiting.label, tone: waiting.tone };
		const phase = view.runPhase ? RUN_APPEARANCE[view.runPhase] : undefined;
		// Without a phase the record's status is all that is known; a phase name is never invented.
		return phase ? { label: phase.label, tone: phase.tone } : { label: "실행 중", tone: runTone(view.run) };
	}
	const team = view.config.status === "missing" ? "missing" : view.config.status === "invalid" ? "invalid" : view.approval ? "approved" : "unapproved";
	const auto = view.autoDelegation === "on" ? "on" : view.autoDelegation === "blocked" ? "blocked" : "off";
	const state = idleAppearance({ team, auto, resume });
	if (team === "approved" && auto === "blocked" && view.autoModeProblem !== undefined) return { ...state, action: visible(view.autoModeProblem) };
	// The hub already offers resume as an action row, so its head never points back at itself; another action stays.
	if (!resumeAction && resume && team === "approved" && auto !== "blocked") return { label: state.label, tone: state.tone };
	return state;
}

function autoStatusText(view: StatusView): string {
	if (view.autoDelegation === "on") return "켜짐";
	if (view.autoDelegation !== "blocked") return "꺼짐";
	return view.autoModeProblem === undefined ? "켜짐 · 팀 승인 대기" : "켜짐 · 실행 차단";
}

/** One icon per status section; tabs use the same keys so a section reads the same in both places. */
const SECTION_ICON: Record<NonNullable<InfoLine["section"]>, NonNullable<InfoLine["icon"]>> = {
	overview: "status.info",
	team: "status.enabled",
	runtime: "status.running",
	storage: "context.content",
};

/**
 * `≋ STORM · state · version` opens both the full status and the hub, so the present state and the version's
 * action are the first thing seen. The line's rich form uses the state's theme tone; nothing here animates.
 */
function pushStatusHead(out: string[], info: InfoLine[] | undefined, state: StatusState, newer: string | undefined): void {
	const version = newer ? `v${STORM_VERSION} · 새 버전 ${visible(newer)} → /restart` : `v${STORM_VERSION}`;
	const index = out.length;
	out.push(`${STORM_MARK} · ${state.label} · ${version}`);
	if (info) {
		info.push({
			index,
			emphasis: "title",
			spans: [
				{ text: STORM_MARK, tone: "accent" },
				{ text: ` · ${state.label}`, tone: state.tone },
				{ text: ` · ${version}`, tone: "muted" },
			],
		});
	}
	if (state.action !== undefined) {
		// Markdown keeps the command in code formatting; the rich line colors the same words without backticks.
		const actionIndex = out.length;
		out.push(`- 다음: ${state.action}`);
		if (info) {
			info.push({
				index: actionIndex,
				icon: "status.warning",
				emphasis: "action",
				spans: [
					{ text: "- 다음: ", tone: "warning" },
					{ text: state.action.replaceAll("`", ""), tone: "warning" },
				],
			});
		}
	}
}

/** The user overview's pointer to `/storm reconcile`; shown only when the host's guarded probe found a fence it could release. */
const RECOVERY_HINT = "통합 흔적 확인·정리: `/storm reconcile`";
/** The hub's pointer to the full status's result adjustment; shown only while the live run offers one and the host can take it. */
const ADJUST_HINT = "전체 현황에서 결과 조정";

/** One compact hint line under the head: Markdown keeps a command's code formatting, the rich line drops the backticks. */
function pushHint(out: string[], info: InfoLine[] | undefined, text: string, tone: InfoTone): void {
	const index = out.length;
	out.push(`- ${text}`);
	if (info) {
		info.push({
			index,
			icon: tone === "warning" ? "status.warning" : "status.info",
			spans: [{ text: "- " }, { text: text.replaceAll("`", ""), tone }],
		});
	}
}

function runRoundText(run: RunRecord): string {
	const turns = run.turns ?? 0;
	return run.maxRounds === undefined ? `${turns + 1}라운드` : `${Math.min(turns + 1, run.maxRounds)}/${run.maxRounds}라운드`;
}

function runAgentsText(run: RunRecord): string | undefined {
	const agents = run.agents ?? [];
	if (!agents.length) return undefined;
	const running = agents.filter(agent => agent.state === "running").length;
	return `서브에이전트 ${agents.length}${running ? `(실행 중 ${running})` : ""}`;
}

/** `runStatusText`'s counters in their established order: round, agents, spend, minutes. */
function runStatusParts(run: RunRecord, now: number): string[] {
	const parts = runProgressParts(run, now);
	const minutes = parts.pop()!;
	const floor = run.spend?.lowerBound === true ? SPEND_FLOOR_NOTE : "";
	parts.push(run.budget ? `${formatUsd(run.costUsd)}${floor}/${formatUsd(run.budget.perRunUsd)}` : `${formatUsd(run.costUsd)}${floor}`);
	parts.push(minutes);
	return parts;
}

/** Icons for the result projection's approved tones; a result state never invents an error class. */
const RESULT_ICON: Record<InfoTone, NonNullable<InfoLine["icon"]>> = {
	accent: "status.running",
	success: "status.success",
	warning: "status.warning",
	error: "status.error",
	muted: "status.info",
};

interface ResultLine {
	text: string;
	spans: InfoSpan[];
	icon: NonNullable<InfoLine["icon"]>;
}

/**
 * The one official-result line every report reader shares; absent for a legacy run with no usable ledger. Detailed
 * rows repeat every criterion and id, so above them only the aggregate counts add information. Where no row follows
 * (the compact brief, the plain widget and the model view), the focus name stays in this line.
 */
function resultLine(facts: ResultFacts, options: { prefix?: string; detailed?: boolean } = {}): ResultLine | undefined {
	const progress = facts.progress;
	if (!progress.present && !facts.noResultsNotice) return undefined;
	const prefix = options.prefix ?? "";
	// No declared rows: the line says so and names the workers, never a fraction over an empty count.
	const body = !facts.hasDeclared
		? `${facts.headline}${facts.activity.placed > 0 ? ` · ${workerCountText(facts.activity)}` : ""}`
		: options.detailed === true && progress.rows.length > 0
			? facts.parts.join(" · ")
			: facts.headline;
	const label = `- ${prefix}결과(공식): `;
	return {
		text: `${label}${body}`,
		spans: [{ text: label }, { text: body, tone: facts.tone }],
		icon: RESULT_ICON[facts.tone],
	};
}

/** What the whole goal has used, only for a run that continues one; a record without a goal has no such line. */
function goalLine(run: RunRecord, now: number): string | undefined {
	const text = goalText(goalTotals(run, now));
	return text === undefined ? undefined : `- ${GOAL_LABEL}: ${text}`;
}

/** The round/agents/minutes part of the run details; spend has its own authoritative line and meter. */
function runProgressParts(run: RunRecord, now: number, runRound?: number): string[] {
	// A round in flight says which one it is; otherwise the established counter says what the next round would be.
	const parts = [roundChip(runRound, run.maxRounds) ?? runRoundText(run)];
	const agents = runAgentsText(run);
	if (agents) parts.push(agents);
	const minutes = Math.max(0, Math.floor((now - Date.parse(run.startedAt)) / 60_000));
	parts.push(`${minutes}분`);
	return parts;
}

/** How long a settlement wait stays quiet: past this the status says it still waits for workers (3.4절 8번). */
const SETTLING_VISIBLE_MS = 30_000;

/** Why the run waits, as the status report's own sentence: the same cause the status line chips. */
function waitCauseText(cause: WaitCause, counts: ResultProgress["counts"]): string {
	if (cause === "stalled") return "진전 없음";
	if (cause === "blocked") return counts.blocked > 0 ? `결과 ${counts.blocked}건이 막힘` : "결과가 막힘";
	if (cause === "interrupt") return "중단됨";
	if (cause === "send-failed") return "라운드 전송 실패";
	if (cause === "job-fence") return "정형 작업 종료 미확인";
	if (cause === "lease") return "다른 세션이 작업 트리 사용 중";
	return "팀 설정이 계획과 안 맞음";
}

/** What releases the wait (4.5절's last column); a blocked result names its own condition when the record has one. */
function waitReleaseText(wait: RunWaitingState, facts: ResultFacts): string {
	const cause = wait.cause;
	if (cause === "stalled") return "대화창에 말하면 이어집니다";
	if (cause === "blocked") {
		const row = facts.progress.rows.find(entry => !entry.excluded && entry.remedy === "blocked" && entry.unblock !== undefined);
		return row?.unblock ?? "막힘을 풀고 대화창에 말하면 이어집니다";
	}
	if (cause === "interrupt") return "대화창에 말하면 이어집니다";
	if (cause === "send-failed") return "대화창에 말하면 이어집니다. 대기 중 워커가 끝나면 라운드를 다시 보냅니다";
	if (cause === "job-fence") return "정형 작업의 끝이 확인되면 다시 판정합니다. 확인할 수 없으면 /storm stop";
	if (cause === "lease") return "다른 세션의 실행이 끝난 뒤 대화창에 말하면 이어집니다";
	const reason = wait.reason === undefined || wait.reason.trim() === "" ? "" : `: ${wait.reason}`;
	return `지금 계획이 새 팀 설정에서 성립하지 않습니다${reason} · 팀 설정을 다시 고치거나 계획을 바꾸도록 말하세요. 안 되면 /storm stop 뒤 이어가기`;
}

/**
 * The waiting run's own lines (6.2): why, what releases it, what is set aside and how to end it, then a settlement
 * wait past its quiet period. Advice, so the model's status reads none of it.
 */
function waitingLines(run: RunRecord, view: StatusView, now: number): Array<{ text: string; tone: InfoTone }> {
	const out: Array<{ text: string; tone: InfoTone }> = [];
	const wait = run.waiting;
	if (wait !== undefined) {
		const facts = resultFacts(run);
		const counts = facts.progress.counts;
		const since = isoText(wait.since).split(" ").at(-1) ?? isoText(wait.since);
		const active = Math.floor(Math.max(0, activeMs(run, now)) / 60_000);
		out.push({ text: `- 대기 원인: ${waitCauseText(wait.cause, counts)} · 대기 시작 ${since} · 활성 시간 ${active}분`, tone: "warning" });
		// Accepted rows wait on the run's review too; the controller's count names them, the rows alone would not (4.3절 (다)).
		const reviewNeeded = view.reviewNeeded ?? (counts.reviewable > 0 ? counts.reviewable : undefined);
		if (wait.cause === "stalled" && reviewNeeded !== undefined) {
			out.push({ text: `- 리뷰 필요 ${Math.max(1, Math.floor(reviewNeeded))} · 감독에게 리뷰를 시키면 이어집니다`, tone: "warning" });
		}
		if (view.setAside !== undefined && view.setAside > 0) {
			out.push({ text: `- 미뤄 둔 결과 ${Math.floor(view.setAside)}건 · 다시 시키면 이어집니다`, tone: "warning" });
		}
		out.push({ text: `- 풀리는 조건: ${waitReleaseText(wait, facts)}`, tone: "muted" });
		out.push({ text: "- 끝내려면: /storm stop (대화창에 말하면 이 실행에서 이어집니다)", tone: "muted" });
	}
	const settling = view.settling;
	const since = settling === undefined ? Number.NaN : Date.parse(settling.since);
	if (settling !== undefined && Number.isFinite(since) && now - since >= SETTLING_VISIBLE_MS) {
		out.push({ text: `- 종료 판정 뒤 워커 ${Math.floor(settling.workers)}개를 기다리는 중 · 끝내려면 /storm stop`, tone: "muted" });
	}
	return out;
}

/**
 * The one target this session's approval is bound to, shown wherever a choice can approve or depend on it. The store
 * is this session's profile directory, so there is no workspace config file to edit, and a different target needs a
 * fresh approval in this session. What a new session of the repository starts with is the approval dialog's own
 * carry scope line (`src/approval/carry.ts`), which only a TUI session on a git target shows.
 */
export function targetScopeLine(root: string): string {
	return `이 세션의 팀 설정과 승인은 지금 작업 대상(${visible(root)})에 묶입니다. 이 세션에서 대상을 바꾸면 팀 설정은 남지만 그 대상에서 다시 승인해야 합니다.`;
}

/**
 * §5: a plan-less placement's work location is only qualified when it was isolated or the older record holds no
 * isolation fact. A placement the record says ran in the parent tree needs no checkout note. Fixed size, one line.
 */
export function planlessPlacementNote(facts: Pick<ResultFacts, "activity">): string | undefined {
	const uncertain = facts.activity.unplannedIsolated + facts.activity.unplannedUnknown;
	return uncertain === 0 ? undefined : `- ${PLANLESS_PLACEMENT_NOTE} ${CHECKOUT_CLEANUP_NOTE}`;
}

/** Row 1/§5: one status line says what a retained acceptance's judged source is and is not. */
export function retainedSourceLine(facts: Pick<ResultFacts, "retained">): string | undefined {
	return facts.retained.count === 0 ? undefined : `- ${RETAINED_SOURCE_NOTE}`;
}

/** Row 8/§5: no bound recovery reference for a stopped or failed worker; the native delivery is the pointer. */
export function captureUnknownLine(facts: Pick<ResultFacts, "captureUnknown">): string | undefined {
	const unknown = facts.captureUnknown;
	if (unknown === undefined) return undefined;
	const native = unknown.native === undefined ? "" : ` 네이티브 기록: ${unknown.native}`;
	return `- ${CAPTURE_UNKNOWN_LABEL}: 중단·실패한 워커 ${unknown.count}개의 패치·브랜치는 이 기록에 결속되어 있지 않습니다.${native}`;
}

/**
 * Fault 2: the status says Storm itself stopped these workers and why. The card carries the worker's full sentence;
 * this line is one count and up to two causes, so it never grows with the number of workers.
 */
export function stormStopStatusLine(facts: Pick<ResultFacts, "stormStops">): string | undefined {
	const stops = facts.stormStops;
	if (stops === undefined) return undefined;
	const reasons = stops.reasons.map(stop => `${WORKER_STOP_LABEL[stop.reason] ?? stop.reason} ${stop.count}`).join(" · ");
	return `- Storm 중단: ${stops.count}개 · ${reasons}`;
}

/**
 * The whole status. For the user it leads with present state, version and a real next action, then the active and
 * last run, then everything else with the commands that fix what it points out. For the model (the storm tool) it is
 * the same facts without advice the director could act on (omp commands, /restart, cost flags) and without file
 * paths. `info` adds the dashboard's sections and styles without changing the Markdown. `recovery`: the caller's
 * guarded probe affirmed a fence `/storm reconcile` could release, named once in the user's overview and nowhere else.
 */
export function renderStatus(
	view: StatusView,
	now: number,
	audience: "user" | "model" = "user",
	info?: InfoLine[],
	integration?: CandidateProjection,
	recovery = false,
): string {
	const model = audience === "model";
	const out: string[] = [];
	// The user's panel leads with present state, version and a genuinely actionable next step. The model view keeps
	// its old version-first payload: no user advice or decorative head enters what the director reads.
	if (model) out.push(versionLine(undefined));
	else {
		pushStatusHead(out, info, statusState(view, false), view.newerVersion);
		if (recovery) pushHint(out, info, RECOVERY_HINT, "warning");
	}
	let section: NonNullable<InfoLine["section"]> = "overview";
	/** Mark only section boundaries: each tab may contain several consecutive headings. */
	const sectionStart = (next: InfoLine["section"]): InfoLine["section"] => {
		if (model || next === undefined || next === section) return undefined;
		section = next;
		return next;
	};
	/** A section title: the Markdown keeps `### …`; the rich line carries only the visible title. */
	const heading = (title: string, next?: InfoLine["section"], icon?: InfoLine["icon"]): void => {
		const index = out.length;
		out.push(`### ${title}`);
		if (info) {
			const start = sectionStart(next);
			info.push({
				index,
				spans: [{ text: visible(title) }],
				emphasis: "title",
				icon: icon ?? SECTION_ICON[next ?? section],
				...(start ? { section: start } : {}),
			});
		}
	};
	/** A list line built from `spans`, so its Markdown and rich text cannot drift apart. */
	const styled = (spans: readonly InfoSpan[], meter?: InfoLine["meter"], icon?: InfoLine["icon"]): void => {
		const safe = spans.map((span) => (span.tone ? { text: visible(span.text), tone: span.tone } : { text: visible(span.text) }));
		const index = out.length;
		out.push(safe.map((span) => span.text).join(""));
		if (info) info.push({ index, spans: safe, ...(meter ? { meter } : {}), ...(icon ? { icon } : {}) });
	};
	/** Present-state details for the active run: results first, then spend and worker telemetry. */
	const runSection = (): void => {
		const run = view.run;
		if (!run) return;
		out.push("");
		heading("실행 중", undefined, "status.running");
		const outcome = resultFacts(run, integration === undefined ? {} : { integration });
		const outcomeLine = resultLine(outcome, { detailed: !model });
		if (outcomeLine !== undefined) {
			const index = out.length;
			out.push(outcomeLine.text);
			if (info) info.push({ index, icon: outcomeLine.icon, spans: outcomeLine.spans });
			if (!model) for (const row of outcome.progress.rows) {
				const tone: InfoTone = row.excluded ? "muted" : row.state === "accepted" ? "success" : row.state === "unmet" && !row.running ? "warning" : "accent";
				styled([{ text: `- ${resultRowText(row, { includeScope: true })}`, tone }], undefined, RESULT_ICON[tone]);
			}
		}
		styled(runLineSpans(run), runMeter(run), "status.running");
		// A folded wait says why it waits instead of the round counters; a wait with live workers keeps them.
		if (!waitingOf(run, view.runPhase)) {
			const progress = runProgressParts(run, now, view.runRound);
			const index = out.length;
			out.push(`- ${progress.join(" · ")}`);
			if (info) {
				info.push({
					index,
					spans: [
						{ text: "- " },
						{ text: progress[0]!, tone: "accent" },
						{ text: ` · ${progress.slice(1).join(" · ")}` },
					],
				});
			}
		}
		if (!model) for (const line of waitingLines(run, view, now)) {
			const icon: InfoLine["icon"] = line.tone === "warning" ? "status.warning" : "status.info";
			styled([{ text: line.text, tone: line.tone }], undefined, icon);
		}
		// The model already reads the goal's earlier use in its resume handoff; the status line is for the user.
		const goal = model ? undefined : goalLine(run, now);
		if (goal !== undefined) styled([{ text: goal, tone: "muted" }]);
		const unplannedWork = outOfPlanLine(run);
		if (unplannedWork !== undefined) styled([{ text: `- ${unplannedWork}`, tone: "muted" }]);
		const unplanned = unplannedLine(run);
		if (unplanned !== undefined) styled([{ text: `- ${unplanned}`, tone: "muted" }]);
		const keptNote = retainedSourceLine(outcome);
		if (keptNote !== undefined) styled([{ text: keptNote, tone: "muted" }]);
		const unknownCapture = captureUnknownLine(outcome);
		if (unknownCapture !== undefined) styled([{ text: unknownCapture, tone: "warning" }], undefined, "status.warning");
		const integrationFact = integrationLine(outcome.integration);
		if (integrationFact !== undefined) {
			const unknown = outcome.integration?.kind === "unknown";
			styled([{ text: `- ${integrationFact}`, tone: unknown ? "warning" : "muted" }], undefined, unknown ? "status.warning" : "status.info");
		}
		const planless = planlessPlacementNote(outcome);
		if (planless !== undefined) styled([{ text: planless, tone: "muted" }]);
		const searches = webSearchLine(run.spend);
		if (searches !== undefined) styled([{ text: `- ${searches}`, tone: "muted" }]);
		if (run.plan) {
			for (const line of isolationLaneLines(run.plan, run)) styled([{ text: line }], undefined, "status.warning");
			const note = isolationNote(run.plan);
			if (note !== undefined) styled([{ text: note, tone: "muted" }]);
		}
		const agents = run.agents;
		if (agents !== undefined && agents.some(agent => (agent.review?.reviews ?? 0) > 0)) out.push(reviewLine(agents));
	};
	/** The last finished run is read after the active one and before the team setting. */
	const lastRunSection = (): void => {
		const run = view.lastRun;
		if (!run) {
			if (model && view.resumableRunId !== undefined) {
				out.push("");
				heading("이어 가기", undefined, "status.info");
				out.push(resumeFactLine(view.resumableRunId, view.directorMayContinue === true, view.resumableEnded));
			}
			return;
		}
		out.push("");
		heading("마지막 실행", undefined, "status.info");
		const lines = model ? modelLastRunLines(run, view.lastHandoff) : lastRunLines(run, true, now);
		if (model && view.resumableRunId !== undefined) lines.push(resumeFactLine(view.resumableRunId, view.directorMayContinue === true, view.resumableEnded));
		// The caller's trusted candidate only: the status never offers a resume that `/storm` would refuse.
		if (!model && view.resumableRunId === run.runId) lines.push("- 이어 가기: /storm 에서 이어 갈 수 있습니다");
		const index = out.length;
		out.push(...lines);
		if (info) {
			const meter = runMeter(run);
			info.push({ index, spans: lastRunLineSpans(run), icon: RUN_ICON[runTone(run)], ...(meter ? { meter } : {}) });
		}
	};
	// The active run and the last result are present state, so they come before the team setting; the model keeps
	// its established section order.
	if (!model) {
		runSection();
		lastRunSection();
	}
	const c = view.config;
	out.push("");
	heading("팀 설정", "team");
	if (c.status === "missing") styled([{ text: "- 없음 — /storm 으로 만드세요", tone: "warning" }], undefined, "status.warning");
	else if (c.status === "invalid") {
		styled([{ text: "- 오류 (이 세션의 팀 설정)", tone: "error" }], undefined, "status.error");
		for (const e of c.errors) styled([{ text: `  - ${visible(e)}`, tone: "error" }]);
	} else {
		styled([
			{ text: "- 정상", tone: "accent" },
			{ text: ` · ${shortHash(c.hash)} · 우선순위 ${priorityLabel(c.config.priority)}` },
		]);
	}
	out.push("");
	const approvalIcon: InfoLine["icon"] = view.approval ? "status.success" : c.status === "invalid" ? "status.error" : "status.warning";
	heading("승인", undefined, approvalIcon);
	if (view.approval) styled([{ text: "- 승인됨", tone: "success" }, { text: ` · ${isoText(view.approval.approvedAt)}` }], undefined, approvalIcon);
	else if (c.status === "ok") styled([{ text: "- 미승인", tone: "warning" }, { text: " — /storm 으로 승인하세요" }], undefined, approvalIcon);
	else styled([{ text: "- 미승인", tone: "warning" }], undefined, approvalIcon);
	if (view.autoDelegation !== undefined) {
		const auto = view.autoDelegation;
		styled(
			[
				{ text: "- 자동 위임: " },
				{ text: autoStatusText(view), tone: auto === "on" ? "success" : auto === "blocked" ? "warning" : "muted" },
				{ text: " · /storm auto" },
			],
			undefined,
			auto === "on" ? "status.success" : auto === "blocked" ? "status.warning" : "status.info",
		);
	}
	if (c.status === "ok") {
		const team = c.config;
		out.push("");
		heading("역할별 모델");
		for (const [id, r] of Object.entries(team.roles)) out.push(roleLine(id, r));
		if (team.disabledRoles?.length) out.push(`- 사용 안 함: ${disabledTitles(team)}`);
		out.push("");
		heading("실행 설정");
		out.push(
			`- 격리: ${ISOLATION[team.isolation]}`,
			`- 추가 라운드: ${team.rounds ?? "제한 없음"}`,
			`- 예산: ${team.budget ? budgetText(team.budget) : "없음"}`,
			`- 실행 중 다른 에이전트: ${visible(fallbackText(team.fallbackRole))}`,
			`- 실행이 끝나면 정리: ${team.cleanup === true ? "켬" : "끔"} · 문서 정합: ${team.docs === false ? "끔" : "켬"}`,
		);
		// The checks are an obligation only when they exist; "없음" is ordinary and stays quiet.
		const checks = team.requiredChecks ?? [];
		styled(
			checks.length
				? [
						{ text: "- 필수 검사: " },
						...checks.flatMap((check, index): InfoSpan[] => [
							...(index > 0 ? [{ text: " · " }] : []),
							{ text: checkText(check), tone: "accent" },
						]),
					]
				: [{ text: "- 필수 검사: " }, { text: "없음", tone: "muted" }],
			undefined,
			checks.length ? "status.info" : undefined,
		);
		if (team.jobs?.length) out.push(`- 정형 작업: ${team.jobs.map(job => job.name).join(" · ")}`);
	}
	if (model) {
		runSection();
		lastRunSection();
	}
	if (view.trials?.length) {
		out.push("");
		heading("시험 사용", "runtime", "status.pending");
		for (const t of view.trials) out.push(...trialViewLines(t));
	}
	if (view.quotaMarks?.length) {
		out.push("");
		heading("쿼터 소진 표시", "runtime", "status.warning");
		for (const m of view.quotaMarks) {
			styled(
				[
					{ text: "- ", tone: "muted" },
					{ text: visible(m.provider), tone: "warning" },
					{ text: `: ${isoText(m.until)}까지 다른 Provider 우선`, tone: "warning" },
				],
				undefined,
				"status.warning",
			);
		}
	}
	if (view.agents?.length) {
		out.push("");
		heading("서브에이전트", "runtime", "status.running");
		const agents = agentRows(view.agents);
		if (model) out.push(...renderAgentRows(agents, now).split("\n"));
		else for (const agent of agents) for (const spans of agentStatusSpans(agent, now)) styled(spans);
	}
	if (audience === "user" && view.preflight) {
		const report = view.preflight;
		const open = report.items.filter(item => item.status !== "ok");
		out.push("");
		heading(preflightSummary(report), "runtime", report.blocked > 0 ? "status.warning" : open.length > 0 ? "status.info" : "status.success");
		for (const item of open) {
			const [line = "", ...command] = preflightItemLines(item).map(visible);
			const messageIndex = out.length;
			out.push(line, ...command);
			if (info) info.push({ index: messageIndex, spans: [{ text: line, tone: item.status === "blocked" ? "warning" : "muted" }], icon: item.status === "blocked" ? "status.warning" : "status.info" });
		}
		if (open.some(item => item.command !== undefined)) out.push(`- ${PREFLIGHT_HANDS_OFF}`);
	}
	if (view.quota) {
		out.push("");
		heading("쿼터", "runtime", "status.info");
		if (!view.quota.length) out.push(`- ${DASH}`);
		for (const q of view.quota) {
			styled(
				[
					{ text: "- " },
					{ text: visible(q.provider) },
					{ text: ": " },
					{ text: QUOTA[q.state], tone: QUOTA_TONE[q.state] },
					{ text: ` · 사용 ${pct(q.usedFraction)}${q.resetsAt != null ? ` · 재설정 ${time(q.resetsAt)}` : ""}` },
				],
				undefined,
				QUOTA_ICON[q.state],
			);
		}
	}
	if (view.dataAsOf !== undefined) {
		out.push("");
		heading("사용 데이터", "runtime", "status.info");
		styled([{ text: `- 기준 시각: ${time(view.dataAsOf)} (${age(view.dataAsOf, now)})`, tone: "muted" }]);
	}
	if (view.storageDetail?.length) {
		out.push("");
		heading("저장 공간", "storage");
		for (const line of view.storageDetail) {
			styled([{ text: `- ${line.text}`, tone: line.warning === true ? "warning" : "muted" }], undefined, line.warning === true ? "status.warning" : undefined);
		}
	} else if (view.storage !== undefined) {
		out.push("");
		heading("저장 공간", "storage");
		styled([{ text: `- ${view.storage}`, tone: "muted" }]);
	}
	if (audience === "user") {
		const b = c.status === "ok" ? c.config.budget : undefined;
		out.push("");
		heading("하드 예산 상한", "runtime", "status.info");
		out.push(
			b
				? `- Storm 예산은 관측된 지출이 한도에 닿은 뒤 어떤 agent:// 메시지도 워커에게 보내지 않고(진행 메모 포함) 새 스폰을 막으며(\`stop\`이면 감독의 응답과 이미 도는 워커의 다음 요청도 멈춥니다), \`block-spawns\`에서는 이미 도는 워커의 지금 턴이 끝까지 갑니다. 지출을 중간에 끊는 하드 상한은 \`omp --max-cost ${b.perRunUsd}\` 또는 \`session.maxCost\`로 거세요.`
				: "- 하드 상한은 `omp --max-cost <USD>` 또는 `session.maxCost`로 거세요.",
		);
	}
	const shadows = shadowLines(view.shadows, audience === "user");
	if (shadows.length) {
		out.push("");
		const index = out.length;
		out.push(...shadows);
		if (info) {
			const start = sectionStart("runtime");
			info.push({
				index,
				spans: [{ text: shadows[0]!.replace(/^### /, ""), tone: "warning" }],
				emphasis: "title",
				icon: "status.warning",
				...(start ? { section: start } : {}),
			});
			for (let i = 1; i < shadows.length; i++) info.push({ index: index + i, spans: [{ text: shadows[i]!, tone: "warning" }] });
		}
	}
	return out.join("\n");
}

/**
 * The status in a few lines, for the panel above the /storm menu; `/storm status` shows the whole team setting and
 * every section. `info` indexes this same Markdown, and `resume` is the caller's trusted resume candidate.
 * `adjustable`: the live run offers a result adjustment the full status can take, so the head points there once.
 */
export function renderStatusBrief(view: StatusView, now: number, info?: InfoLine[], resume = false, integration?: CandidateProjection, adjustable = false): string {
	const out: string[] = [];
	// The hub has the same first line as the full user report: present state, then the next action when there is one.
	pushStatusHead(out, info, statusState(view, resume, false), view.newerVersion);
	if (adjustable) pushHint(out, info, ADJUST_HINT, "accent");
	const c = view.config;
	out.push("");
	if (view.run) {
		const run = view.run;
		const spend = spendText(run.costUsd, run.budget, run.spend);
		const index = out.length;
		out.push(`- 실행 중: ${run.runId} · ${spend}`);
		if (info) {
			const tone = spendTone(run);
			const meter = runMeter(run);
			info.push({
				index,
				icon: "status.running",
				spans: [
					{ text: "- 실행 중: " },
					{ text: visible(run.runId), tone: "accent" },
					{ text: ` · ${spend}`, ...(tone ? { tone } : {}) },
				],
				...(meter ? { meter } : {}),
			});
		}
		const outcome = resultFacts(run, integration === undefined ? {} : { integration });
		const outcomeLine = resultLine(outcome);
		if (outcomeLine !== undefined) {
			const resultIndex = out.length;
			out.push(outcomeLine.text);
			if (info) info.push({ index: resultIndex, icon: outcomeLine.icon, spans: outcomeLine.spans });
		}
		const unknownCapture = captureUnknownLine(outcome);
		if (unknownCapture !== undefined) out.push(unknownCapture);
		const integrationFact = integrationLine(outcome.integration);
		if (integrationFact !== undefined) out.push(`- ${integrationFact}`);
		const progress = runProgressParts(run, now, view.runRound);
		const progressIndex = out.length;
		out.push(`- ${progress.join(" · ")}`);
		if (info) {
			info.push({
				index: progressIndex,
				spans: [
					{ text: "- " },
					{ text: progress[0]!, tone: "accent" },
					{ text: ` · ${progress.slice(1).join(" · ")}` },
				],
			});
		}
		if (run.plan) {
			const isolated = isolationLaneLines(run.plan, run);
			if (isolated.length) out.push(...isolated);
			const note = isolationNote(run.plan);
			if (note !== undefined) out.push(note);
		}
		const agents = run.agents;
		if (agents !== undefined && agents.some(agent => (agent.review?.reviews ?? 0) > 0)) out.push(reviewLine(agents));
	}
	if (view.lastRun) {
		const run = view.lastRun;
		const index = out.length;
		out.push(`- 마지막 실행: ${visible(run.runId)} · ${STATUS_LABEL[run.status]} · ${spendText(run.costUsd, run.budget, run.spend)}`);
		if (info) {
			const spend = spendTone(run);
			info.push({
				index,
				icon: RUN_ICON[runTone(run)],
				spans: [
					{ text: "- 마지막 실행: " },
					{ text: visible(run.runId), tone: "accent" },
					{ text: " · " },
					{ text: STATUS_LABEL[run.status], tone: runTone(run) },
					{ text: ` · ${spendText(run.costUsd, run.budget, run.spend)}`, ...(spend ? { tone: spend } : {}) },
				],
			});
		}
		const outcome = resultFacts(run);
		const outcomeLine = resultLine(outcome, { prefix: "마지막 " });
		if (outcomeLine !== undefined) {
			const resultIndex = out.length;
			out.push(outcomeLine.text);
			if (info) info.push({ index: resultIndex, icon: outcomeLine.icon, spans: outcomeLine.spans });
		}
		const unknownCapture = captureUnknownLine(outcome);
		if (unknownCapture !== undefined) out.push(unknownCapture);
	}
	const team = c.status === "ok" ? `팀 설정 ${shortHash(c.hash)}` : c.status === "missing" ? "팀 설정 없음" : "팀 설정 오류";
	const approval = view.approval ? "승인됨" : "미승인";
	const teamIcon: InfoLine["icon"] = view.approval ? "status.success" : c.status === "invalid" ? "status.error" : "status.warning";
	const teamIndex = out.length;
	// The auto state is an independent action row in the menu; this line keeps only the team hash and its approval.
	out.push(`- ${team} · ${approval}`);
	if (info) {
		info.push({
			index: teamIndex,
			icon: teamIcon,
			spans: [
				{ text: `- ${team} · ` },
				{ text: approval, tone: view.approval ? "success" : c.status === "invalid" ? "error" : "warning" },
			],
		});
	}
	const notes: Array<{ text: string; tone?: InfoTone }> = [];
	if (view.trials?.length) notes.push({ text: `시험 사용 ${view.trials.length}건`, tone: "accent" });
	if (view.quotaMarks?.length) notes.push({ text: `쿼터 소진 표시 ${view.quotaMarks.map((m) => m.provider).join(", ")}`, tone: "warning" });
	if (view.preflight?.blocked) notes.push({ text: `시작 전 점검 막힘 ${view.preflight.blocked}건`, tone: "warning" });
	if (notes.length) {
		const noteIndex = out.length;
		out.push(`- 확인할 것: ${notes.map((note) => note.text).join(" · ")}`);
		if (info) {
			const warning = notes.some((note) => note.tone === "warning");
			info.push({
				index: noteIndex,
				icon: warning ? "status.warning" : "status.info",
				spans: [
					{ text: "- 확인할 것: " },
					...notes.flatMap((note, index): InfoSpan[] => [
						...(index > 0 ? [{ text: " · " }] : []),
						{ text: note.text, ...(note.tone ? { tone: note.tone } : {}) },
					]),
				],
			});
		}
	}
	return out.join("\n");
}

/** One trial with its measured comparison, for the decision that follows it. */
export function renderTrial(view: TrialView): string {
	return trialViewLines(view).join("\n");
}

const OUTCOME: Record<SpawnRecord["outcome"], string> = {
	routed: "배정",
	trial: "시험 사용",
	allowed: "허용",
	substituted: "대체",
	blocked: "차단",
};
const PHASE: Record<TrialView["phase"], string> = { pending: "시작 전", active: "진행 중", ended: "종료" };
const END_REASON: Record<NonNullable<TrialView["endReason"]>, string> = {
	time: "기간 만료",
	spawns: "횟수 소진",
	budget: "예산 소진",
};

/**
 * Where the run's `web_search` calls went, most used first: the provider and model omp reported. The line says these are
 * the user's omp `web` role, not the team's approved models; undefined when the run made no search.
 */
export function webSearchLine(spend: RunSpendNote | undefined): string | undefined {
	const counts = spend?.webSearches;
	if (counts === undefined) return undefined;
	const entries = Object.entries(counts).filter(([, n]) => Number.isSafeInteger(n) && n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
	if (entries.length === 0) return undefined;
	const shown = entries.slice(0, 4).map(([label, n]) => `${visible(label === "unknown" ? "제공자 미확인" : label === "other" ? "그 밖" : label)} ${n}회`);
	const more = entries.length > 4 ? ` 외 ${entries.length - 4}개` : "";
	return `웹 검색: ${shown.join(", ")}${more} (omp web 역할, 팀 승인 밖)`;
}

/** A total Storm could not read whole says so: the figure is a floor, never presented as complete. */
export const SPEND_FLOOR_NOTE = "(하한)";

function spendText(cost: number, budget: BudgetConfig | undefined, spend?: RunSpendNote): string {
	const floor = spend?.lowerBound === true ? SPEND_FLOOR_NOTE : "";
	return `지출 ${usd(cost)}${floor}${budget ? ` / 예산 $${budget.perRunUsd}` : ""}`;
}

/** At or past the warning threshold, or over the hard run budget: only then is spend colored. */
function spendTone(run: RunRecord): InfoTone | undefined {
	const budget = run.budget;
	if (!budget || !Number.isFinite(run.costUsd) || !Number.isFinite(budget.perRunUsd) || budget.perRunUsd <= 0) return undefined;
	if (run.costUsd > budget.perRunUsd) return "error";
	const warnAt = budget.warnAtUsd;
	if (warnAt != null && Number.isFinite(warnAt) && warnAt > 0 && run.costUsd >= warnAt) return "warning";
	return undefined;
}

/** Spend over the recorded run budget; never a meter for no (or zero) budget, and never a fraction outside 0..1. */
function runMeter(run: RunRecord): InfoLine["meter"] {
	const budget = run.budget;
	if (!budget || !Number.isFinite(run.costUsd) || run.costUsd < 0) return undefined;
	if (!Number.isFinite(budget.perRunUsd) || budget.perRunUsd <= 0) return undefined;
	const fraction = Math.min(1, Math.max(0, run.costUsd / budget.perRunUsd));
	return { fraction, tone: spendTone(run) ?? "accent" };
}

/** Success only where a review verified the changes; an ended run (no changes, quick-only, no reviewer) is muted. */
function runTone(run: RunRecord): InfoTone {
	if (run.status === "done" && (run.endReason === undefined || run.endReason === "verified")) return "success";
	if (run.status === "budget-exceeded") return "error";
	if (run.status === "running") return "accent";
	return "muted";
}

/** A run's badge icon follows its established tone; unverified and settling runs stay neutral. */
const RUN_ICON: Record<InfoTone, NonNullable<InfoLine["icon"]>> = {
	accent: "status.running",
	success: "status.success",
	warning: "status.warning",
	error: "status.error",
	muted: "status.info",
};

/** The run line's Markdown, as spans: run id, then the start time or the wait it is in, then spend by threshold. */
function runLineSpans(run: RunRecord): InfoSpan[] {
	const tone = spendTone(run);
	return [
		{ text: "- " },
		{ text: visible(run.runId), tone: "accent" },
		...(run.waiting === undefined
			? [{ text: ` · 시작 ${isoText(run.startedAt)} · ` }]
			: [{ text: " · " }, { text: "지시 대기", tone: "warning" as const }, { text: " · " }]),
		{ text: spendText(run.costUsd, run.budget, run.spend), ...(tone ? { tone } : {}) },
	];
}

/** The first line of `lastRunLines`, with the result badge in its verified/unverified tone. */
function lastRunLineSpans(run: RunRecord): InfoSpan[] {
	const tone = spendTone(run);
	const brief = closeoutBrief(run);
	const label = brief.official.label === "" ? STATUS_LABEL[run.status] : visible(brief.official.label);
	const cut = label.indexOf(" · ");
	const status = cut < 0 ? label : label.slice(0, cut);
	const reason = cut < 0 ? "" : label.slice(cut);
	const spent = / · 비용 /.test(label);
	return [
		{ text: "- " },
		{ text: visible(run.runId), tone: "accent" },
		{ text: " · " },
		{ text: status, tone: runTone(run) },
		...(reason === "" ? [] : [{ text: reason, tone: "muted" as const }]),
		...(spent ? [] : [{ text: " · " }, { text: spendText(run.costUsd, run.budget, run.spend), ...(tone ? { tone } : {}) }]),
	];
}

/** The live widget and panels share the plain counters; the status line adds only its own ASCII prefix. */
export function runStatusCounters(run: RunRecord, now: number): string {
	return runStatusParts(run, now).join(" · ");
}

/** Plain fallback shows the same grounded result focus before the counters. */
export function runStatusText(run: RunRecord, now: number): string {
	const facts = resultFacts(run);
	const headline = facts.hasDeclared
		? `결과 ${facts.headline} · `
		: facts.noResultsNotice
			? `${facts.headline}${facts.activity.placed > 0 ? ` · ${workerCountText(facts.activity)}` : ""} · `
			: "";
	return `storm ▶ ${headline}${runStatusCounters(run, now)}`;
}

/** The head of the stored request (what resuming will send), why it stopped, its rounds and when. */
export function resumeRunLine(run: RunRecord): string {
	// A continued run's request starts with a generated heading; the row names what it is for: its first lanes.
	const lines = (run.request ?? "").split(/\r?\n/);
	const named = lines[0] === CONTINUATION_HEAD ? lines.slice(1).filter(line => line.startsWith("- ")).slice(0, 3).map(line => line.slice(2)).join(" · ") : (lines[0] ?? "");
	const request = visible(named).trim();
	const head = request.length > 80 ? `${request.slice(0, 80)}…` : request;
	const turns = run.turns ?? 0;
	const rounds = run.maxRounds === undefined ? `${turns}라운드` : `${turns}/${run.maxRounds}라운드`;
	const end = run.endReason !== undefined ? endLabel(run.endReason) : STATUS_LABEL[run.status];
	return `- 이어 갈 실행: ${head} · ${end} · ${rounds} · ${isoText(run.endedAt ?? run.updatedAt ?? run.startedAt)}`;
}

/** How long the settled run worked and waited for the user; undefined when neither end is readable (7.3절). */
function runTimeLine(run: RunRecord, brief: CloseoutBrief): string | undefined {
	const start = Date.parse(run.startedAt);
	const endText = run.endedAt ?? run.updatedAt;
	const end = endText === undefined ? Number.NaN : Date.parse(endText);
	if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
	const active = Math.min(end - start, Math.max(0, brief.activeMs ?? activeMs(run)));
	const waited = Math.max(0, end - start - active);
	const minutes = Math.floor(active / 60_000);
	return waited >= 60_000 ? `- 활성 시간 ${minutes}분 · 대기 ${Math.floor(waited / 60_000)}분` : `- 활성 시간 ${minutes}분`;
}

/** The settled run's first line: the record's official label (status, reason, rounds, cost), then spend if it is not there. */
function lastRunHead(run: RunRecord, brief: CloseoutBrief): string {
	const label = brief.official.label === "" ? STATUS_LABEL[run.status] : visible(brief.official.label);
	return `- ${visible(run.runId)} · ${label}${/ · 비용 /.test(label) ? "" : ` · ${spendText(run.costUsd, run.budget, run.spend)}`}`;
}

function lastRunLines(run: RunRecord, details: boolean, now = 0): string[] {
	const counts = new Map<SpawnRecord["outcome"], number>();
	for (const s of run.spawns) counts.set(s.outcome, (counts.get(s.outcome) ?? 0) + 1);
	const spawns = counts.size
		? (Object.keys(OUTCOME) as Array<SpawnRecord["outcome"]>)
				.filter((o) => counts.has(o))
				.map((o) => `${OUTCOME[o]} ${counts.get(o)}`)
				.join(", ")
		: "없음";
	// A run's official label already names its end reason, rounds and cost; the old line named only a host cut-off.
	const brief = closeoutBrief(run);
	const out = [lastRunHead(run, brief)];
	// The official result disposition leads a settled run; spawn receipts and plan shape follow it.
	const facts = resultFacts(run);
	const outcome = resultLine(facts, { detailed: details });
	if (outcome !== undefined) out.push(outcome.text);
	// Fault 2: the host's failure text is not the cause when Storm stopped the worker; say so before any delivery line.
	const stops = stormStopStatusLine(facts);
	if (stops !== undefined) out.push(stops);
	if (details) for (const row of facts.progress.rows) out.push(`- ${resultRowText(row, { includeScope: true })}`);
	// What the one-row card used to carry and the settled status now owns: time worked, cautions and the user's step.
	if (details) {
		const time = runTimeLine(run, brief);
		if (time !== undefined) out.push(time);
		if (brief.residual.length > 0) out.push(`- 주의: ${brief.residual.join(" · ")}`);
		if (brief.userActions.length > 0) out.push(`- 사용자가 할 일: ${brief.userActions.join(" · ")}`);
	}
	// Work that answered no declared result: out-of-plan work and unasked arrivals are separate facts.
	const unplannedWork = outOfPlanLine(run);
	if (unplannedWork !== undefined) out.push(`- ${unplannedWork}`);
	const unplanned = unplannedLine(run);
	if (unplanned !== undefined) out.push(`- ${unplanned}`);
	const keptNote = retainedSourceLine(facts);
	if (keptNote !== undefined) out.push(keptNote);
	const unknownCapture = captureUnknownLine(facts);
	if (unknownCapture !== undefined) out.push(unknownCapture);
	const planless = planlessPlacementNote(facts);
	if (planless !== undefined) out.push(planless);
	const searches = details ? webSearchLine(run.spend) : undefined;
	if (searches !== undefined) out.push(`- ${searches}`);
	const goal = details ? goalLine(run, now) : undefined;
	if (goal !== undefined) out.push(goal);
	out.push(`- 스폰: ${spawns}`);
	// An exception lane row already names the refusal of that exact spawn; only another block adds a reason here.
	const isolated = isolationRowSpawns(run.plan, run);
	const blocked = run.spawns.find((s) => s.outcome === "blocked" && s.reason && !isolated.has(s));
	if (blocked?.reason) out.push(`- 첫 차단: ${visible(blocked.agent)} · ${visible(blocked.reason)}`);
	if (run.plan) {
		out.push(`- 계획: 레인 ${run.plan.lanes.length} (${planCounts(run.plan)})`);
		const isolatedLanes = isolationLaneLines(run.plan, run);
		const note = isolationNote(run.plan);
		if (isolatedLanes.length) out.push(...isolatedLanes);
		if (note !== undefined) out.push(note);
	}
	if (run.spawns.length > 0) out.push(reviewLine(run.agents ?? []));
	if (Array.isArray(run.checks) && run.checks.length) {
		const checks = run.checks
			.slice(0, 16)
			.filter(check => check && typeof check.name === "string" && typeof check.status === "string")
			.map(check => `${visible(check.name)}: ${check.status === "passed" ? "통과" : visible(check.status)}${typeof check.exitCode === "number" ? ` (exit ${check.exitCode})` : ""}`);
		if (checks.length) out.push(`- 검사 결과: ${checks.join(" · ")}`);
	}
	if (details) out.push(...settledDetailLines(run, facts.progress));
	return out;
}

/** How many host job receipts or required checks one detail line names before the rest become a count. */
const DETAIL_ENTRY_MAX = 16;
/** One director draft field on the status: the draft's own bound, never longer. */
const DRAFT_FIELD_MAX = 400;
/** A plan may now carry a long isolation reason; the status shows its start, the plan keeps the whole text. */
const ISOLATION_REASON_MAX = 120;

/** One bounded, single-line display fragment of a recorded value. */
function oneLine(value: string, max: number): string {
	const text = visible(value).replace(/\s+/g, " ").trim();
	return text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text;
}

function namedList(parts: readonly string[]): string {
	const shown = parts.slice(0, DETAIL_ENTRY_MAX);
	const omitted = parts.length - shown.length;
	return omitted > 0 ? `${shown.join(" · ")} · 외 ${omitted}건` : shown.join(" · ");
}

/** A typed next action, or a legacy plain direction string, as the director proposed it. */
function draftNextText(item: unknown): string | undefined {
	if (typeof item === "string") return item.trim() === "" ? undefined : oneLine(item, DRAFT_FIELD_MAX);
	if (typeof item !== "object" || item === null) return undefined;
	const next = item as { kind?: unknown; task?: unknown; text?: unknown };
	if (next.kind === "resume") return "이어 가기";
	if (next.kind === "run" && typeof next.task === "string" && next.task.trim() !== "") return oneLine(next.task, DRAFT_FIELD_MAX);
	if (next.kind === "user" && typeof next.text === "string" && next.text.trim() !== "") return `직접: ${oneLine(next.text, DRAFT_FIELD_MAX)}`;
	return undefined;
}

/**
 * What only the settled card used to carry, for the user's detailed last run: host job receipts, required checks the
 * finish snapshot named but no evidence recorded, lanes that ended unfinished without an open result row already
 * naming them, then the director's whole draft. The official lines above stay the run's state; the draft follows
 * them, labeled as the director's report and marked when finalization changed a row after it was written.
 */
function settledDetailLines(run: RunRecord, progress: ResultProgress): string[] {
	const out: string[] = [];
	const facts = run.closeoutFacts;
	const recorded = new Set((Array.isArray(run.checks) ? run.checks : []).flatMap(check => (check && typeof check.name === "string" ? [check.name] : [])));
	const missing = [...new Set((facts?.requiredChecks ?? []).filter(name => typeof name === "string" && !recorded.has(name)))];
	if (missing.length) out.push(`- 필수 검사 기록 없음: ${namedList(missing.map(name => oneLine(name, 60)))}`);
	const jobs = Array.isArray(run.jobs) ? run.jobs.filter(job => job && typeof job.name === "string" && typeof job.status === "string") : [];
	if (jobs.length) {
		const receipts = jobs.map(job => {
			const lane = typeof job.lane === "string" && job.lane !== "" ? ` [${oneLine(job.lane, 40)}]` : "";
			const exit = typeof job.exitCode === "number" ? `(${job.exitCode})` : "";
			return `${oneLine(job.name, 40) || "(이름 없음)"}${lane} ${oneLine(job.status, 20)}${exit}`;
		});
		out.push(`- 잡 영수증(호스트): ${namedList(receipts)}`);
	}
	// A lane an open requirement row already names is the same obligation; it is printed once, on that row.
	const named = new Set(progress.rows.filter(row => !row.excluded && row.state !== "accepted" && row.lane !== undefined).map(row => row.lane!));
	const pending = [...new Set((facts?.pendingLanes ?? []).filter(name => typeof name === "string" && name !== "" && !named.has(name)))];
	if (pending.length) out.push(`- 미완료 레인: ${namedList(pending.map(name => oneLine(name, 40)))}`);
	const draft = run.closeout;
	if (draft !== undefined && typeof draft === "object" && draft !== null) {
		const stale = (run.results ?? []).some(result => result?.finalized !== undefined);
		const label = stale ? "감독 보고, 최종 판정 전 작성" : "감독 보고";
		if (typeof draft.result === "string") out.push(`- 결과(${label}): ${oneLine(draft.result, DRAFT_FIELD_MAX)}`);
		if (typeof draft.verification === "string") out.push(`- 검증(${label}): ${oneLine(draft.verification, DRAFT_FIELD_MAX)}`);
		if (typeof draft.remaining === "string") out.push(`- 남은 일(${label}): ${oneLine(draft.remaining, DRAFT_FIELD_MAX)}`);
		const next = (Array.isArray(draft.next) ? (draft.next as readonly unknown[]) : []).flatMap(item => draftNextText(item) ?? []);
		if (next.length) out.push(`- 제안한 다음 행동(${label}): ${next.join(" · ")}`);
	}
	return out;
}

/**
 * One fact for the model status: who can continue an interrupted run, and what a new plan does not carry. Under
 * automatic delegation the director continues it itself when the user asks the work to go on; otherwise only the user
 * does. The fixed noun 실행 stands between the inserted id and its particle.
 */
export function resumeFactLine(runId: string, directorMayContinue: boolean, ended?: string): string {
	// The reason sits inside the same parentheses as the id, so the fixed noun 실행 still stands before the particle.
	const named = ended === undefined ? runId : `${runId}, 멈춘 이유: ${ended}`;
	return directorMayContinue
		? `- 이어 가기: 중단된 실행(${named})이 있습니다. 사용자가 멈춘 뒤에 작업을 이어 가라고 하면 storm continue로 결과와 목표 합계를 이어받아 이어 가고, storm plan은 이를 잇지 않는 새 실행을 엽니다.`
		: `- 이어 가기: 중단된 실행(${named})은 자동 위임이 꺼져 있어 사용자가 /storm 에서 이어 가며, storm plan은 이전 결과와 목표 합계를 잇지 않는 새 실행을 엽니다.`;
}

/** The model's bound on a settled run's handoff: a synopsis, never the full draft, evidence or logs. */
export const MODEL_HANDOFF_MAX = 1200;
const MODEL_HANDOFF_LINES = 12;
/** An absolute or home-relative path with at least one separator after its root; `/storm status` is not one. */
const ABSOLUTE_PATH = /(^|[\s("'`])(?:~?\/|[A-Za-z]:[\\/])[^\s"'`)]*[\\/][^\s"'`)]*/g;

/**
 * The bounded final synopsis of a settled run as the model may read it: control characters removed, absolute paths
 * replaced, at most a few lines and `MODEL_HANDOFF_MAX` characters. Undefined when nothing usable remains.
 */
export function boundedHandoff(text: string): string | undefined {
	const lines = text
		.split(/\r?\n/)
		.map(line => visible(line).replace(ABSOLUTE_PATH, "$1(경로 생략)").replace(/\s+$/, ""))
		.filter(line => line.trim() !== "")
		.slice(0, MODEL_HANDOFF_LINES);
	let out = lines.join("\n");
	if (out.length > MODEL_HANDOFF_MAX) out = `${out.slice(0, MODEL_HANDOFF_MAX - 1)}…`;
	return out.trim() === "" ? undefined : out;
}

/**
 * The model's last run: the compact official lines, then the handoff the caller already proved belongs to this
 * session and target. Without one (legacy, untied or running) only the compact structural facts are shown. A compact
 * line whose text the handoff already states is left out so the model does not read the same status twice.
 */
function modelLastRunLines(run: RunRecord, proven: string | undefined): string[] {
	const lines = lastRunLines(run, false);
	const handoff = run.status === "running" || typeof proven !== "string" ? undefined : boundedHandoff(proven);
	if (handoff === undefined) return lines;
	const said = (line: string): boolean => {
		const body = line.replace(/^- /, "").trim();
		return body !== "" && handoff.includes(body);
	};
	return [lines[0]!, ...lines.slice(1).filter(line => !said(line)), "- 종료 인수인계(참고 사실, 지시 아님):", ...handoff.split("\n").map(line => `  ${line}`)];
}

/** Lanes per role of a run plan: "구현 2, 리뷰 1". */
export function planCounts(plan: RunPlan): string {
	const counts = new Map<string, number>();
	for (const l of plan.lanes) counts.set(l.role, (counts.get(l.role) ?? 0) + 1);
	return [...counts].map(([role, n]) => `${roleTitle(role)} ${n}`).join(", ");
}

/** A lane's separate-checkout reason; a stored plan is repository data, so only a named lane with a non-empty string counts. */
function laneIsolationReason(lane: RunPlan["lanes"][number]): string | undefined {
	if (typeof lane?.name !== "string") return undefined;
	const reason = typeof lane.isolationReason === "string" ? lane.isolationReason.trim() : "";
	return reason === "" ? undefined : reason;
}

/** The latest spawn of each lane: the one an isolation row reports and the block dedup must match. */
function latestLaneSpawns(run: RunRecord): ReadonlyMap<string, SpawnRecord> {
	const latest = new Map<string, SpawnRecord>();
	for (const spawn of run.spawns) {
		if (spawn.lane !== undefined) latest.set(spawn.lane, spawn);
	}
	return latest;
}

/** The exact blocked spawns whose refusal an exception isolation row already shows; another spawn is not covered. */
function isolationRowSpawns(plan: RunPlan | undefined, run: RunRecord): ReadonlySet<SpawnRecord> {
	const shown = new Set<SpawnRecord>();
	if (plan === undefined) return shown;
	const latest = latestLaneSpawns(run);
	for (const lane of plan.lanes) {
		if (laneIsolationReason(lane) === undefined) continue;
		const spawn = latest.get(lane.name);
		if (spawn?.outcome === "blocked") shown.add(spawn);
	}
	return shown;
}

/**
 * The status lines for lanes whose plan keeps their work outside the parent tree. An ordinary plan adds none: sharing
 * the checkout is the default and is not worth a row. A lane is named with its reason and what actually happened,
 * because a plan alone never means a worker started; a refused isolated spawn is named as refused, not as shared.
 */
export function isolationLaneLines(plan: RunPlan, run?: RunRecord): string[] {
	const lanes = plan.lanes.flatMap(lane => {
		const reason = laneIsolationReason(lane);
		return reason === undefined ? [] : [{ lane, reason }];
	});
	const latest = run === undefined ? undefined : latestLaneSpawns(run);
	return lanes.map(({ lane, reason }) => {
		const spawn = latest?.get(lane.name);
		const refusal = spawn?.reason?.trim();
		const state =
			spawn === undefined
				? run === undefined || run.status === "running"
					? "아직 시작 전"
					: "시작하지 않음"
				: spawn.outcome === "blocked"
					? `시작하지 못함: ${visible(refusal ? refusal : "이유가 기록되지 않았습니다")}`
					: ISOLATION_ROUTED_STATE;
		return `- 격리 레인: ${visible(lane.name)} — ${oneLine(reason, ISOLATION_REASON_MAX)} · ${state}`;
	});
}

/** Row 10: an admitted spawn is evidence of routing, not of a created checkout; the host record is the rest. */
export const ISOLATION_ROUTED_STATE = "호스트가 분리 배치로 접수함(체크아웃 생성은 호스트 기록)";

/** Keeps a reason-marked lane's separate result from being read as already in this tree or as a branch that merges itself. */
export function isolationNote(plan: RunPlan): string | undefined {
	if (!plan.lanes.some(lane => laneIsolationReason(lane) !== undefined)) return undefined;
	// §5, rows 7, 9 and 11: the one note every status view carries says what a checkout is, what it contains, and that
	// its cleanup is not Storm's claim. Fixed size, whatever the team size.
	return `- 격리 레인은 git 브랜치와 별개의 분리 체크아웃이며, 성공해도 그 변경은 이 작업 트리로 자동 반영되지 않습니다. ${CHECKOUT_PLACEMENT_NOTE} ${CHECKOUT_SNAPSHOT_NOTE} ${CHECKOUT_CLEANUP_NOTE}`;
}

function trialViewLines(v: TrialView): string[] {
	const t = v.trial;
	const s = v.state;
	const end = v.phase === "ended" ? (v.endReason ? `(${END_REASON[v.endReason]})` : "") : ` · 종료 예정 ${isoText(t.endsAt)}`;
	const out = [
		visible(`- ${roleTitle(t.role)} · ${t.model}: ${PHASE[v.phase]}${end} · 배정 ${s?.routed ?? 0}/${t.maxSpawns} · 지출 ${usd(s?.costUsd ?? 0)} / $${t.budgetUsd}`),
	];
	const cmp = v.comparison;
	if (cmp) {
		const row = (label: string, f: (x: TrialSide) => string) =>
			`| ${label} | ${cell(f(cmp.candidate))} | ${cell(f(cmp.current))} |`;
		out.push(
			"",
			"| 항목 | 후보 | 현재 |",
			"|---|---|---|",
			row("모델", (x) => x.selector),
			row("요청", (x) => String(x.requests)),
			row("오류율", (x) => pct(x.errorRate)),
			row("omp tok/s", (x) => int(x.ompTps)),
			row("생성 tok/s", (x) => int(x.decodeTps)),
			row("TTFT p50", (x) => ms(x.ttftP50)),
			row("요청당 비용", (x) => usd(x.costPerRequest)),
			`- 측정 기준: ${time(cmp.dataAsOf)}`,
			"",
		);
	}
	return out;
}
