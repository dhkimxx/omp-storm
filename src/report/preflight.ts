/**
 * The preflight report: what would refuse a start now, item by item, before anything starts. Every item calls the very
 * predicate the start or the spawn gate refuses with (`teamGate`/`shadowBlock`, `roleCredentialBlock`, the placement's
 * isolation checks, the managed launch's isolation policy, `ompModeBlock`), so the report and the refusal cannot
 * disagree on the same inputs. Storm never changes an omp setting; an item shows the exact command instead.
 */
import type { SessionModeState } from "@oh-my-pi/pi-coding-agent";
import { shortHash } from "../config/canonical.ts";
import type { IsolationPolicySnapshot, WebSearchRoute } from "../discovery/settings.ts";
import { isolationPolicyProblem } from "../discovery/settings.ts";
import type { CredentialProbe } from "../policy/model-check.ts";
import { teamSelectors } from "../policy/model-check.ts";
import { type OmpModeBlock, ompModeBlock } from "../policy/omp-mode.ts";
import { APPROVAL_CHECK, CREDENTIAL_LATE, credentialsLate, roleCredentialBlock, shadowBlock, stripEffort, teamGate, usableRole } from "../policy/spawn.ts";
import { roleTitle } from "../roles.ts";
import { isolationApplies, isolationOff } from "../runtime/lanes.ts";
import type { ExplicitSettings, SpawnState, StormConfig } from "../types.ts";
import { ompSettingsAdvice } from "./omp-settings.ts";

export interface PreflightItem {
	key: string;
	status: "ok" | "blocked" | "notice";
	label: string;
	detail?: string;
	command?: string;
	/** The mode item only: which omp mode blocks the start, so a plan-mode preview can leave its own mode out. */
	mode?: OmpModeBlock;
}

export interface PreflightReport {
	items: readonly PreflightItem[];
	blocked: number;
}

/** omp's isolation values as the host reads them; an absent field is unknown, never off. */
export type IsolationReading = Partial<Pick<IsolationPolicySnapshot, "enabled" | "apply" | "merge" | "backend" | "commits">>;

export interface PreflightInput {
	/** The session's team as the spawn gate reads it. */
	state: SpawnState;
	/**
	 * The config an open approval dialog would approve. The team item is then left out (the dialog is that approval) and
	 * every other item is decided for this config.
	 */
	proposed?: StormConfig;
	/** What the credential lookups said for the team's selectors; absent = not looked at. */
	credentials?: CredentialProbe;
	isolation: IsolationReading;
	/** The host admits managed private launches (guarded integration): the integration settings then apply. */
	integration: boolean;
	/** omp's session modes; absent = this host has none (print, RPC); "unreadable" = the read threw. */
	modes?: Pick<SessionModeState, "goal" | "loop" | "plan" | "vibe"> | "unreadable";
	/** Effective `task.maxConcurrency`: 0 unlimited, absent unknown. */
	maxConcurrency?: number;
	/** Effective `task.workerThreads`: 0 keeps every subagent on the main thread, absent unknown. */
	workerThreads?: number;
	/** `omp config list` values, for the fallback-chain advice; absent = not read. */
	explicit?: ExplicitSettings;
	/** `process.platform` by default; picks the backend the command names. */
	platform?: string;
	/** Where omp sends `web_search`; absent = not read (no line). */
	webSearch?: WebSearchRoute;
}

/** Concurrent subagent runs omp 19.2.1 keeps on the main thread before, with `task.workerThreads` above 0, it may place more on pool threads. */
export const POOL_THREAD_LIMIT = 8;

export const PREFLIGHT_LABEL = {
	team: "팀 승인",
	auth: "역할별 인증",
	isolationEnabled: "격리 켜기 (task.isolation.enabled)",
	isolationApply: "격리 결과 자동 적용 끄기 (task.isolation.apply)",
	integration: "통합 격리 설정",
	mode: "omp 모드",
	pool: "풀 스레드 (task.workerThreads)",
	budget: "실행 예산",
	webSearch: "웹 검색",
} as const;

export const PREFLIGHT_COMMAND = {
	storm: "/storm",
	isolationEnabled: "omp config set task.isolation.enabled true",
	isolationApply: "omp config set task.isolation.apply false",
	isolationMerge: "omp config set task.isolation.merge patch",
	isolationCommits: "omp config set task.isolation.commits generic",
	pool: "omp config set task.workerThreads 0",
} as const;

/** What a mode item says and the command that leaves the mode. */
const MODE_TEXT: Readonly<Record<"goal" | "loop" | "plan" | "vibe", { detail: string; command: string }>> = {
	goal: { detail: "목표 모드가 켜져 있어 시작하지 않습니다. 목표를 끝내거나 일시 정지하세요.", command: "/goal" },
	loop: { detail: "반복 모드가 켜져 있어 시작하지 않습니다. 반복을 끄세요.", command: "/loop" },
	plan: { detail: "계획 모드가 켜져 있어 실행을 시작하지 않습니다. 계획 모드를 끝내세요.", command: "/plan" },
	vibe: { detail: "vibe 모드가 켜져 있습니다. /storm 으로 시작하면 vibe 모드를 끌지 묻고, 자동 위임은 시작하지 않습니다.", command: "/vibe" },
};

function teamItem(state: SpawnState): PreflightItem {
	const gate = teamGate(state);
	const block = gate.ok ? shadowBlock(state) : gate.block;
	if (block === undefined && gate.ok) return { key: "team", status: "ok", label: PREFLIGHT_LABEL.team, detail: `승인됨(${shortHash(gate.hash)})` };
	const reason = (block?.reason ?? "").replace(` ${APPROVAL_CHECK}`, "");
	return { key: "team", status: "blocked", label: PREFLIGHT_LABEL.team, detail: reason, command: PREFLIGHT_COMMAND.storm };
}

/** The providers of selectors, in first-seen order. */
function providers(selectors: readonly string[]): string[] {
	return [...new Set(selectors.map(selector => selector.split("/")[0] ?? selector))];
}

/**
 * Bare `/login`: omp's `/login <id>` knows only its OAuth provider ids and reads any other argument as a manual callback,
 * so a provider name from a model selector is not a runnable argument. The sentence names the providers instead.
 */
export const LOGIN_COMMAND = "/login";

function authItem(config: StormConfig, credentials: CredentialProbe | undefined): PreflightItem {
	if (credentials === undefined) return { key: "auth", status: "notice", label: PREFLIGHT_LABEL.auth, detail: "로그인 상태를 확인하지 않았습니다." };
	const lost: string[] = [];
	const late: string[] = [];
	for (const [key, role] of Object.entries(config.roles)) {
		if (!usableRole(config, key)) continue;
		const block = roleCredentialBlock(role.agent, key, role.models, { authenticated: credentials.ok, slow: credentials.slow });
		if (block === undefined) continue;
		const selectors = role.models.map(stripEffort);
		// The gate's own split: every model only late is a late answer, not a lost login.
		(credentialsLate(selectors, credentials.slow) ? late : lost).push(`${roleTitle(key)} 역할(${selectors.join(", ")})`);
	}
	const missing: string[] = [];
	const slow: string[] = [];
	for (const selector of teamSelectors(config)) {
		const id = selector.toLowerCase();
		if (credentials.ok.has(id)) continue;
		(credentials.slow.has(id) ? slow : missing).push(selector);
	}
	const login = `omp에서 Provider(${providers(missing).join(", ")})에 로그인하거나 API 키를 설정하세요.`;
	const recheck = `${CREDENTIAL_LATE} 잠시 뒤 /storm status 로 다시 확인하세요.`;
	const parts: string[] = [];
	if (lost.length > 0) parts.push(`승인된 모델이 모두 인증되지 않은 역할: ${lost.join(", ")}. 이 역할의 워커는 시작하지 않습니다.`);
	if (late.length > 0) parts.push(`로그인 확인이 늦어 확인될 때까지 워커를 시작하지 않는 역할: ${late.join(", ")}. ${recheck}`);
	const others = lost.length + late.length === 0;
	if (others && missing.length > 0) parts.push(`인증되지 않은 모델은 빼고 시작합니다: ${missing.join(", ")}.`);
	if (others && slow.length > 0) parts.push(`로그인 확인이 늦은 모델: ${slow.join(", ")}. ${recheck}`);
	if (missing.length > 0) parts.push(login);
	if (parts.length === 0) return { key: "auth", status: "ok", label: PREFLIGHT_LABEL.auth, detail: "모든 역할의 모델이 인증됨" };
	return {
		key: "auth",
		status: others ? "notice" : "blocked",
		label: PREFLIGHT_LABEL.auth,
		detail: parts.join(" "),
		...(missing.length > 0 ? { command: LOGIN_COMMAND } : {}),
	};
}

/** What each managed-launch setting the integration needs is called, and the command that sets it. */
function integrationFix(code: string, platform: string): { key: string; command: string; fixed: Partial<IsolationReading> } {
	if (code === "isolation-merge-not-patch") return { key: "task.isolation.merge", command: PREFLIGHT_COMMAND.isolationMerge, fixed: { merge: "patch" } };
	if (code === "isolation-ai-commit-helper") return { key: "task.isolation.commits", command: PREFLIGHT_COMMAND.isolationCommits, fixed: { commits: "generic" } };
	// The explicit backend a command names: APFS on macOS, a plain copy elsewhere (works on every filesystem).
	const backend = platform === "darwin" ? "apfs" : "rcopy";
	return { key: "isolation.backend", command: `omp config set isolation.backend ${backend}`, fixed: { backend } };
}

/**
 * Every isolation setting that would refuse a start, each with its own command, so one round of commands clears them
 * all: `enabled` and `apply` are read independently, and the integration settings (when the host admits managed
 * launches) are each read past the earlier ones by the managed launch's own predicate.
 */
function isolationItems(config: StormConfig, input: PreflightInput): PreflightItem[] {
	const team = config.isolation === "isolated";
	// A team that says isolated places every worker isolated; a shared team only its reason-marked lanes and isolated items.
	const failing = team ? "blocked" : "notice";
	const scope = team ? "팀 설정이 격리라 워커를 시작하지 않습니다." : "격리 레인과 isolated 항목은 시작하지 않습니다(공유 레인은 그대로 돕니다).";
	const host = input.isolation;
	const items: PreflightItem[] = [];
	if (isolationOff(host)) {
		const state = host.enabled === false ? "꺼져 있습니다" : "켜져 있는지 확인하지 못했습니다";
		items.push({ key: "task.isolation.enabled", status: failing, label: PREFLIGHT_LABEL.isolationEnabled, detail: `omp 격리가 ${state}. ${scope}`, command: PREFLIGHT_COMMAND.isolationEnabled });
	} else {
		items.push({ key: "task.isolation.enabled", status: "ok", label: PREFLIGHT_LABEL.isolationEnabled, detail: "켜짐" });
	}
	if (isolationApplies(host)) {
		const state = host.apply === true ? "켜져 있습니다" : "꺼져 있는지 확인하지 못했습니다";
		items.push({
			key: "task.isolation.apply",
			status: failing,
			label: PREFLIGHT_LABEL.isolationApply,
			detail: `격리 결과를 부모 작업 트리에 자동 적용하는 설정이 ${state}. ${scope}`,
			command: PREFLIGHT_COMMAND.isolationApply,
		});
	} else {
		items.push({ key: "task.isolation.apply", status: "ok", label: PREFLIGHT_LABEL.isolationApply, detail: "꺼짐" });
	}
	if (!input.integration) return items;
	// `enabled` and `apply` have their items above; the rest is read as if they held, one setting at a time.
	let rest: IsolationReading = { ...host, enabled: true, apply: false };
	const open: PreflightItem[] = [];
	for (let problem = isolationPolicyProblem(rest); problem !== undefined && open.length < 3; problem = isolationPolicyProblem(rest)) {
		const fix = integrationFix(problem.code, input.platform ?? process.platform);
		open.push({ key: fix.key, status: failing, label: `${PREFLIGHT_LABEL.integration} (${fix.key})`, detail: `${problem.reason} 통합할 격리 실행을 시작하지 않습니다.`, command: fix.command });
		rest = { ...rest, ...fix.fixed };
	}
	if (open.length === 0) items.push({ key: "integration", status: "ok", label: PREFLIGHT_LABEL.integration, detail: `merge patch · backend ${String(host.backend)}` });
	return [...items, ...open];
}

function modeItem(modes: PreflightInput["modes"]): PreflightItem | undefined {
	if (modes === undefined) return undefined;
	if (modes === "unreadable") return { key: "mode", status: "blocked", label: PREFLIGHT_LABEL.mode, detail: "omp 세션 모드를 확인하지 못했습니다." };
	const on = ompModeBlock(modes);
	if (on === undefined) return { key: "mode", status: "ok", label: PREFLIGHT_LABEL.mode, detail: "plan·goal·loop·vibe 모두 꺼짐" };
	const text = MODE_TEXT[on];
	return { key: "mode", status: on === "vibe" ? "notice" : "blocked", label: PREFLIGHT_LABEL.mode, detail: text.detail, command: text.command, mode: on };
}

/**
 * Whether omp may put a worker on a pool thread, where Storm stops it before its first request (docs/design.md, 0.28.0):
 * only with `task.workerThreads` above 0 and more than `POOL_THREAD_LIMIT` concurrent runs allowed. The remedy is the
 * thread setting; lowering the ceiling also works but caps the team.
 */
function poolItem(limit: number | undefined, threads: number | undefined): PreflightItem {
	const label = PREFLIGHT_LABEL.pool;
	const stops = `omp 19.2.1은 task.workerThreads가 0보다 크면 동시 워커 ${POOL_THREAD_LIMIT}개 이후를 풀 스레드에 둘 수 있고, Storm은 풀 스레드에 놓인 워커를 첫 요청 전에 멈춥니다.`;
	if (threads === 0) return { key: "task.workerThreads", status: "ok", label, detail: "0: 모든 워커가 주 스레드에서 돕니다." };
	if (threads === undefined) return { key: "task.workerThreads", status: "notice", label, detail: `값을 확인하지 못했습니다. ${stops}`, command: PREFLIGHT_COMMAND.pool };
	if (limit !== undefined && limit > 0 && limit <= POOL_THREAD_LIMIT) {
		return { key: "task.workerThreads", status: "ok", label, detail: `${threads}, 동시 워커 상한 ${limit}개로 ${POOL_THREAD_LIMIT}개 이하라 풀 스레드에 놓이지 않습니다.` };
	}
	const ceiling = limit === undefined ? "확인하지 못함" : limit === 0 ? "제한 없음" : String(limit);
	return { key: "task.workerThreads", status: "notice", label, detail: `${threads}, 동시 워커 상한 ${ceiling}. ${stops}`, command: PREFLIGHT_COMMAND.pool };
}

function budgetItem(config: StormConfig): PreflightItem {
	const budget = config.budget;
	if (budget === undefined) {
		return { key: "budget", status: "notice", label: PREFLIGHT_LABEL.budget, detail: "예산이 없어 실행 비용에 상한이 없습니다. 필요하면 /storm <요청> 으로 예산을 정하세요.", command: PREFLIGHT_COMMAND.storm };
	}
	return { key: "budget", status: "ok", label: PREFLIGHT_LABEL.budget, detail: `실행당 $${budget.perRunUsd}` };
}

/** The longest role value shown; a longer one is cut with an ellipsis. */
const WEB_ROLE_SHOWN_CHARS = 80;

/**
 * Where `web_search` goes, as a notice: the user's omp `web` role picks the provider, outside the team's approval, and
 * its cost counts toward the run's total. Never a block: Storm refuses no search (docs/design.md, G2).
 */
export function webSearchItem(route: WebSearchRoute): PreflightItem {
	const base = { key: "web-search", status: "notice" as const, label: PREFLIGHT_LABEL.webSearch };
	if (route.enabled === false) return { ...base, detail: "omp에서 꺼져 있습니다(web_search.enabled=false). 워커와 감독 모두 검색하지 않습니다." };
	const role = route.role === undefined ? undefined : route.role.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");
	const shown = role === undefined ? undefined : role.length > WEB_ROLE_SHOWN_CHARS ? `${role.slice(0, WEB_ROLE_SHOWN_CHARS - 1)}…` : role;
	const where = !route.read ? "omp web 역할(읽지 못함)" : `omp web 역할(${shown ?? "기본 순서"})`;
	return { ...base, detail: `${where} · 팀 승인 밖, 비용은 합계에 셈` };
}

/** The report for one set of inputs. Pure: it reads nothing and changes nothing. */
export function preflightReport(input: PreflightInput): PreflightReport {
	const items: PreflightItem[] = [];
	if (input.proposed === undefined) items.push(teamItem(input.state));
	const config = input.proposed ?? (input.state.config.status === "ok" ? input.state.config.config : undefined);
	if (config !== undefined) {
		items.push(authItem(config, input.credentials));
		items.push(...isolationItems(config, input));
	}
	const mode = modeItem(input.modes);
	if (mode) items.push(mode);
	items.push(poolItem(input.maxConcurrency, input.workerThreads));
	if (config !== undefined) {
		items.push(budgetItem(config));
		if (input.webSearch !== undefined) items.push(webSearchItem(input.webSearch));
		if (input.explicit !== undefined) {
			for (const advice of ompSettingsAdvice(config, input.explicit)) {
				items.push({ key: advice.key, status: "notice", label: advice.key, detail: advice.message, ...(advice.command ? { command: advice.command } : {}) });
			}
		}
	}
	return { items, blocked: items.filter(item => item.status === "blocked").length };
}

/** What the host can tell about itself; each read is made when the report is gathered. */
export interface PreflightHost {
	modes(): PreflightInput["modes"];
	isolation(): Promise<IsolationReading>;
	maxConcurrency(): number | undefined;
	workerThreads(): number | undefined;
	credentials(selectors: readonly string[]): Promise<CredentialProbe>;
	integration: boolean;
	/** Where omp sends `web_search`; a host without it shows no line. */
	webSearch?(): WebSearchRoute;
}

/** Reads the host now and returns the report for `state` (or for `proposed`, inside an approval dialog). */
export async function gatherPreflight(
	state: SpawnState,
	host: PreflightHost,
	opts: { proposed?: StormConfig; explicit?: ExplicitSettings } = {},
): Promise<PreflightReport> {
	const config = opts.proposed ?? (state.config.status === "ok" ? state.config.config : undefined);
	const [isolation, credentials] = await Promise.all([
		host.isolation(),
		config === undefined ? undefined : host.credentials(teamSelectors(config)),
	]);
	const modes = host.modes();
	const maxConcurrency = host.maxConcurrency();
	const workerThreads = host.workerThreads();
	const webSearch = host.webSearch?.();
	return preflightReport({
		state,
		...(opts.proposed ? { proposed: opts.proposed } : {}),
		...(credentials ? { credentials } : {}),
		isolation,
		integration: host.integration,
		...(modes !== undefined ? { modes } : {}),
		...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
		...(workerThreads !== undefined ? { workerThreads } : {}),
		...(opts.explicit ? { explicit: opts.explicit } : {}),
		...(webSearch !== undefined ? { webSearch } : {}),
	});
}
