import { unapprovedShadows } from "../approval/shadow.ts";
import { shortHash } from "../config/canonical.ts";
import { BUILTIN_AGENT_ROLES, ROLE_AGENT_PREFIX, ROLE_STAND_INS, ROLES, roleTitle } from "../roles.ts";
import { activeTrialFor, shouldRouteToTrial } from "../runtime/trials.ts";
import { formatModelEntry, parseModelEntry } from "../selector.ts";
import { sharedMap } from "../runtime/thread-state.ts";
import { type ApprovedEntry, entryPattern, exactEntries, hasCredentials, roleEntries } from "./model-check.ts";
import type {
	AgentEntry,
	ApprovalRecord,
	Block,
	Effort,
	QuotaMark,
	SpawnBlockCode,
	SpawnDecision,
	SpawnEvent,
	SpawnOutcome,
	SpawnRecord,
	SpawnRuntime,
	SpawnState,
	StormConfig,
	ToolBlockCode,
} from "../types.ts";

type SpawnBlock = Block<SpawnBlockCode>;

/** "$12.34" at ≥ $1, "$0.0123" below. */
export function formatUsd(usd: number): string {
	return `$${usd.toFixed(usd >= 1 ? 2 : 4)}`;
}

/** What the model sees for a block: the reason behind its stable code. */
export function blockText(block: Block<SpawnBlockCode | ToolBlockCode>): string {
	return `[storm:${block.code}] ${block.reason}`;
}

/** Drops a trailing ":<effort>" only when it is a known effort, so ids like "x:thinking" stay intact. */
export function stripEffort(pattern: string): string {
	return parseModelEntry(pattern).selector;
}

/**
 * omp model patterns take thinking effort as a ":<level>" suffix on the id part. An id that itself contains a colon
 * (`x:thinking`) takes it too: omp tries the whole pattern as a literal id first and only then splits the last known level
 * off, so `x:thinking:low` is the model `x:thinking` at `low`. The answer therefore always carries the approved effort.
 */
export function withEffort(selector: string, effort: Effort | undefined): string {
	// An entry that carries its own effort keeps it (it wins over the role's).
	if (!effort || parseModelEntry(selector).effort !== undefined) return selector;
	return formatModelEntry({ selector, effort });
}

/** Every model the approved config may run: all role models and all trial candidates, without effort. */
export function approvedSelectors(config: StormConfig): Set<string> {
	const out = new Set<string>();
	for (const role of Object.values(config.roles)) for (const m of role.models) out.add(stripEffort(m));
	for (const trial of config.trials ?? []) out.add(stripEffort(trial.model));
	return out;
}

/** The provider of a "provider/id" entry, lowercased: marks and models are matched without case. */
function providerKey(selector: string): string {
	const slash = selector.indexOf("/");
	return (slash < 0 ? selector : selector.slice(0, slash)).toLowerCase();
}

/** Models on providers marked out of quota go last; the order is kept when all or none are marked. */
export function orderByQuota(models: readonly string[], marks: readonly QuotaMark[]): string[] {
	const marked = new Set(marks.map(m => m.provider.toLowerCase()));
	const fresh = models.filter(m => !marked.has(providerKey(m)));
	if (fresh.length === 0 || fresh.length === models.length) return [...models];
	return [...fresh, ...models.filter(m => marked.has(providerKey(m)))];
}

/** What a refusal over the team's approval or the run budget tells the director before it sends the same call again. */
export const APPROVAL_CHECK = "설정과 승인은 사용자만 바꿀 수 있어 그 전에는 같은 호출을 다시 보내도 막히니, 다시 보내지 말고 사용자에게 알리세요.";
export const BUDGET_CHECK = "예산은 사용자가 정하므로 늘어나기 전에는 같은 스폰을 다시 보내도 막힙니다.";

export type TeamGate =
	| { ok: false; block: SpawnBlock }
	| { ok: true; config: StormConfig; hash: string; approval: ApprovalRecord };

/** Config present, valid, and approved for this exact hash: what a spawn and a run start both need. */
export function teamGate(state: Pick<SpawnState, "config" | "approval">): TeamGate {
	const load = state.config;
	if (load.status === "missing") {
		return { ok: false, block: { code: "no-config", reason: `팀 설정이 없습니다. /storm 으로 팀을 설정하세요. ${APPROVAL_CHECK}` } };
	}
	if (load.status === "invalid") {
		return { ok: false, block: { code: "no-config", reason: `팀 설정 오류: ${load.errors[0] ?? "알 수 없는 오류"}. /storm 으로 확인하세요. ${APPROVAL_CHECK}` } };
	}
	const approval = state.approval;
	// An approval for another hash must never authorize the current file.
	if (!approval || approval.configHash !== load.hash) {
		return {
			ok: false,
			block: { code: "unapproved", reason: `승인되지 않은 팀 설정입니다(${shortHash(load.hash)}). /storm 으로 승인하세요. ${APPROVAL_CHECK}` },
		};
	}
	return { ok: true, config: load.config, hash: load.hash, approval };
}

/**
 * Said when a definition the host would run under a routed name cannot be read or attested (no live discovery handle,
 * a failed discovery, an unreadable file): an empty digest that no approval can ever cover. The approval flows refuse to
 * offer an approval in these words, without the director's {@link APPROVAL_CHECK}.
 */
export function unattestedDefinitionText(where: string): string {
	return `확인할 수 없는 역할 정의가 있습니다(${where}): omp가 이 이름으로 고른 정의를 읽지 못해 무엇이 실행될지 확인할 수 없고, 확인되지 않은 정의는 승인할 수 없습니다. 정의를 읽을 수 있게 된 뒤(파일 권한, omp 세션 다시 열기) /storm 으로 승인하세요.`;
}

/** A shadowing role definition the approval does not cover; `agent` narrows the check to that agent's definition. */
export function shadowBlock(state: Pick<SpawnState, "approval" | "shadows">, agent?: string): SpawnBlock | undefined {
	const open = unapprovedShadows(state.approval, state.shadows).filter(s => agent === undefined || s.agent === agent);
	// An unattested definition is named first: no approval can cover it, so "/storm 으로 확인" alone would loop.
	const shadow = open.find(s => s.sha256 === "") ?? open[0];
	if (shadow === undefined) return undefined;
	if (shadow.sha256 === "") return { code: "shadow", reason: `${unattestedDefinitionText(shadow.path || shadow.agent)} ${APPROVAL_CHECK}` };
	return { code: "shadow", reason: `승인되지 않은 역할 정의가 있습니다: ${shadow.path}. /storm 으로 확인하세요. ${APPROVAL_CHECK}` };
}

function budgetBlock(runtime: SpawnRuntime): SpawnBlock | undefined {
	const run = runtime.run;
	if (!run?.budget || run.costUsd < run.budget.perRunUsd) return undefined;
	return {
		code: "budget",
		reason: `실행 예산(${formatUsd(run.budget.perRunUsd)})을 넘어(누계 ${formatUsd(run.costUsd)}) 새 스폰을 막았습니다. 이미 도는 서브에이전트의 결과로 마무리하세요. ${BUDGET_CHECK}`,
	};
}

/**
 * The refusal of a message that carries work to a worker the director would put back to work once the run's observed spend
 * reached its budget (`onExceed: block-spawns`): that is new spending as much as a new spawn is. A quiet `?progress` note starts
 * no work the director asked for and is not held here, and a worker already running is left to finish. Undefined while under
 * the limit or with no budget.
 */
export function followUpBudgetBlock(run: { budget?: { perRunUsd: number } | undefined; costUsd: number } | undefined): SpawnBlock | undefined {
	if (!run?.budget || run.costUsd < run.budget.perRunUsd) return undefined;
	return {
		code: "budget",
		reason: `실행 예산(${formatUsd(run.budget.perRunUsd)})을 넘어(누계 ${formatUsd(run.costUsd)}) 쉬고 있는 워커에게 일이 담긴 메시지를 보내지 않았습니다. 새 스폰도 막혀 있습니다. 이미 도는 워커의 결과로 마무리하세요. 진행 메모(?progress)는 보낼 수 있습니다. ${BUDGET_CHECK}`,
	};
}

function dedupeBySelector(models: readonly string[]): string[] {
	const seen = new Set<string>();
	return models.filter(m => {
		const key = stripEffort(m);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** A configured, enabled role with at least one model. */
export function usableRole(config: StormConfig, id: string): StormConfig["roles"][string] | undefined {
	const role = config.roles[id];
	return role && role.models.length > 0 && !config.disabledRoles?.includes(id) ? role : undefined;
}

/**
 * Legacy fallback for callers that pass no authoritative reservations: a spawn decided this recently whose agent has
 * not reported still counts as starting. A managed run passes `reservedWorkers` and releases on an observed failure or
 * settled turn instead, so this timer never decides its concurrency.
 */
export const PENDING_SPAWN_MS = 30_000;

/** The role a live spawn counts against: a stand-in spawn counts against the role it asked for, not the borrowed one. */
export function countedRole(record: SpawnRecord): string | undefined {
	if (record.outcome === "substituted" && record.agent.startsWith(ROLE_AGENT_PREFIX)) {
		return ROLES.find(r => r.agent === record.agent)?.id ?? record.role;
	}
	return record.role;
}

/** One live worker reservation: a fresh spawn the host has not shown yet, or a reused worker's new work turn. */
export interface WorkerSlot {
	/** Host spawn key or agent id; one worker has one slot however many work-bearing notes it receives. */
	key: string;
	role?: string;
	lane?: string;
	at: number;
}

/**
 * The one authoritative concurrency accounting of a run. A spawn decision reserves before the host has a running
 * agent row; a genuine reactivation (work delivered to an idle/parked worker) reserves the same way. A work-bearing
 * note to an already running worker reuses its slot and a `?progress` note never reaches admission. Release happens
 * only on an observed failure, a settled turn (or park), or a closed run — never because a pending timer expired.
 */
const workerSlots = sharedMap<string, Map<string, WorkerSlot>>("storm.spawn.workerSlots");

function slotsOf(runId: string): Map<string, WorkerSlot> {
	let slots = workerSlots.get(runId);
	if (!slots) workerSlots.set(runId, (slots = new Map()));
	return slots;
}

/** Reserve one worker slot. Re-reserving the same key only refreshes its role/lane: it is never a second slot. */
export function reserveWorkerSlot(input: { runId: string; key: string; role?: string; lane?: string; now?: number }): void {
	if (!input.runId || !input.key) return;
	const slots = slotsOf(input.runId);
	const current = slots.get(input.key);
	if (current !== undefined) {
		if (input.role !== undefined) current.role = input.role;
		if (input.lane !== undefined) current.lane = input.lane;
		return;
	}
	slots.set(input.key, {
		key: input.key,
		...(input.role === undefined ? {} : { role: input.role }),
		...(input.lane === undefined ? {} : { lane: input.lane }),
		at: input.now ?? Date.now(),
	});
}

export function workerSlot(runId: string, key: string): WorkerSlot | undefined {
	return workerSlots.get(runId)?.get(key);
}

/** Every live reservation of a run, for admission counts and the extension's follow-up gate. */
export function reservedWorkers(runId: string): readonly WorkerSlot[] {
	return [...(workerSlots.get(runId)?.values() ?? [])];
}

/** Drop one worker's slot after a failure, a settled turn, a park, or a closed run. */
export function releaseWorkerSlot(runId: string, key: string): boolean {
	const slots = workerSlots.get(runId);
	if (!slots || !slots.delete(key)) return false;
	if (slots.size === 0) workerSlots.delete(runId);
	return true;
}

export function clearWorkerSlots(runId: string): void {
	workerSlots.delete(runId);
}

/** Tests only: no slot may leak from one fixture's run into another. */
export function resetWorkerSlots(): void {
	workerSlots.clear();
}

/**
 * Live workers of a run. Identities are deduplicated so one worker is one slot: an authoritative reservation (a
 * fresh start before the host row, or a safely bound reactivation), a spawn record whose host agent is running, or a
 * running ledger agent without a spawn record. With `reserved` supplied, a spawn record with no reservation is not
 * live on a timer: only an actual running agent or an explicit reservation counts. Without it (legacy callers and
 * tests) the pending window remains a fallback.
 */
export function activeAgents(
	spawns: readonly SpawnRecord[],
	agents: readonly AgentEntry[],
	now: number,
	reserved?: readonly Pick<WorkerSlot, "key" | "role">[],
): { total: number; byRole: Record<string, number> } {
	const byId = new Map(agents.map(a => [a.id, a]));
	const slots = new Map((reserved ?? []).map(slot => [slot.key, slot]));
	const counted = new Set<string>();
	const byRole: Record<string, number> = {};
	const count = (key: string, role: string | undefined): void => {
		if (counted.has(key)) return;
		counted.add(key);
		if (role !== undefined) byRole[role] = (byRole[role] ?? 0) + 1;
	};
	for (const record of spawns) {
		if (record.outcome === "blocked" || record.spawnKey === undefined) continue;
		const agent = byId.get(record.spawnKey);
		const live = agent
			? agent.state === "running"
			: slots.has(record.spawnKey) || (reserved === undefined && now - Date.parse(record.ts) < PENDING_SPAWN_MS);
		if (live) count(record.spawnKey, countedRole(record) ?? slots.get(record.spawnKey)?.role);
	}
	// A reused worker has no current spawn record. Its reservation is one worker whether it is waiting, idle, or the
	// host has already started the new turn. A running row can supply the role if the reservation omitted it.
	for (const slot of slots.values()) {
		const agent = byId.get(slot.key);
		count(slot.key, slot.role ?? (agent?.state === "running" ? agent.role : undefined));
	}
	// A running agent without a spawn row or reservation still occupies a slot: never let it run uncounted.
	for (const agent of agents) {
		if (agent.state === "running") count(agent.id, agent.role);
	}
	return { total: counted.size, byRole };
}

/** Live agents of the run against this main session's native subagent ceiling. Absent or 0 means no Storm guard. */
function totalBlock(runtime: SpawnRuntime): SpawnBlock | undefined {
	const limit = runtime.maxConcurrency;
	if (!runtime.run || limit === undefined || limit <= 0) return undefined;
	const total = runtime.run.active?.total ?? 0;
	if (total < limit) return undefined;
	return {
		code: "parallelism",
		reason: `OMP 동시 상한(task.maxConcurrency ${limit})에 닿아 스폰을 막았습니다. 사용자에게 묻지 말고 진행 중인 워커가 끝난 뒤 다시 스폰하세요.`,
	};
}

/**
 * A spawn needs the host's spawn key so its placement can be correlated exactly (R4). Every other lane refusal is
 * gone: a plan-less run and an item that matches no lane are record states, held by the write table.
 */
function spawnKeyBlock(runtime: SpawnRuntime, agent: string, spawnKey: string | undefined): SpawnBlock | undefined {
	if (!runtime.run || spawnKey !== undefined) return undefined;
	return {
		code: "unassigned-lane",
		reason: `호스트가 스폰 키를 주지 않아 ${agent} 에이전트를 이 실행의 대기 중인 배치와 결속할 수 없습니다. task 항목마다 이름을 붙여 다시 스폰하세요.`,
	};
}

/** The record of a refused spawn: what was asked for, the block's code and what the model was told. */
export function blockedSpawn(event: SpawnEvent, refusal: SpawnBlock, now: number): SpawnRecord {
	return {
		ts: new Date(now).toISOString(),
		agent: event.agent,
		invocationKind: event.invocationKind,
		requested: [...event.patterns],
		outcome: "blocked",
		...(event.spawnKey ? { spawnKey: event.spawnKey } : {}),
		code: refusal.code,
		reason: refusal.reason,
	};
}

/** What the extension learned before it asked for a decision. */
export interface SpawnFacts {
	/**
	 * The team selectors (lowercased, `probeCredentials`) whose credential resolved just now. When given, an answer holds
	 * only models in it, because omp answers a role whose models cannot authenticate with the parent session's model:
	 * a spawn none of them can serve is refused. Absent means the credentials were not looked at (callers that predate
	 * this input); the extension always passes it.
	 */
	authenticated?: ReadonlySet<string>;
	/** The team selectors (lowercased) whose credential lookup did not answer in time: a refusal then says the check was late. */
	slow?: ReadonlySet<string>;
}

/** What a late credential lookup does not prove; the spawn refusal and the preflight report say it in these words. */
export const CREDENTIAL_LATE = "로그인이 끊긴 것은 아닐 수 있습니다.";

/** Every approved selector of a role answered too late to tell (`probeCredentialsDetailed`'s `slow`): a late answer, not a lost login. */
export function credentialsLate(selectors: readonly string[], slow: ReadonlySet<string> | undefined): boolean {
	return slow !== undefined && selectors.length > 0 && selectors.every(selector => slow.has(selector.toLowerCase()));
}

/**
 * The refusal when no approved model of a role can authenticate: only the user can restore a login or a key. When every one of
 * them is only a lookup that did not answer in time, it says so instead: that is a late answer, not a lost login, and the same
 * spawn may be sent again in a moment.
 */
export function noCredentialsBlock(agent: string, roleId: string, selectors: readonly string[], slow?: ReadonlySet<string>): SpawnBlock {
	if (credentialsLate(selectors, slow)) {
		return {
			code: "unapproved",
			reason: `${roleTitle(roleId)} 역할의 승인된 모델(${selectors.join(", ")})의 로그인 확인이 늦어 ${agent} 스폰을 막았습니다. ${CREDENTIAL_LATE} 잠시 뒤 같은 스폰을 다시 보내고, 계속 막히면 사용자에게 알리세요. 호스트는 인증 없는 모델 대신 상위 세션의 모델을 써서 승인 밖 모델이 돌 수 있어 확인 없이 보내지 않습니다.`,
		};
	}
	return {
		code: "unapproved",
		reason: `${roleTitle(roleId)} 역할의 승인된 모델(${selectors.join(", ")})이 모두 인증되지 않아 ${agent} 스폰을 막았습니다. 호스트는 인증 없는 모델 대신 상위 세션의 모델을 써서 승인 밖 모델이 돌 수 있습니다. ${APPROVAL_CHECK}`,
	};
}

/**
 * The refusal a spawn of `agent` meets when none of the role's approved `models` can authenticate now; undefined when one
 * can, or when the credentials were not looked at (`facts.authenticated` absent). `decideSpawn` and the preflight report
 * read this one answer.
 */
export function roleCredentialBlock(agent: string, roleId: string, models: readonly string[], facts: SpawnFacts): SpawnBlock | undefined {
	const authenticated = facts.authenticated;
	if (authenticated === undefined) return undefined;
	if (models.some(model => hasCredentials(authenticated, stripEffort(model)))) return undefined;
	return noCredentialsBlock(agent, roleId, models.map(stripEffort), facts.slow);
}

/** Marker of a record whose answer dropped models without credentials; the dropped entries follow it. */
export const CREDENTIAL_DROP_NOTE = "인증 없는 모델 제외";

/** Decides how a spawn runs: `storm-*` agents always, other agents only while a Storm run is active. */
export function decideSpawn(event: SpawnEvent, state: SpawnState, runtime: SpawnRuntime, facts: SpawnFacts = {}): SpawnOutcome {
	const base: SpawnRecord = {
		ts: new Date(runtime.now).toISOString(),
		agent: event.agent,
		invocationKind: event.invocationKind,
		requested: [...event.patterns],
		outcome: "blocked",
		...(event.spawnKey ? { spawnKey: event.spawnKey } : {}),
	};
	const block = (refusal: SpawnBlock, extra: Partial<SpawnRecord> = {}): SpawnOutcome => ({
		decision: { block: true, reason: blockText(refusal) },
		record: { ...blockedSpawn(event, refusal, runtime.now), ...extra },
	});
	const route = (models: string[], extra: Partial<SpawnRecord> & Pick<SpawnRecord, "outcome">): SpawnOutcome => ({
		decision: { model: models, note: `storm: ${event.agent} → ${models[0]}` },
		record: { ...base, ...extra, models },
	});
	const missingRole = (): SpawnBlock => ({ code: "no-config", reason: `팀 설정에 ${event.agent} 역할이 없습니다. 팀에 있는 storm-* 에이전트를 쓰세요.` });

	if (!event.agent.startsWith(ROLE_AGENT_PREFIX)) {
		if (!runtime.run) return { decision: undefined };
		const checked = teamGate(state);
		if (!checked.ok) return block(checked.block);
		const overBudget = budgetBlock(runtime);
		if (overBudget) return block(overBudget);
		// omp's bundled agents do a role's work, so they take that role's slots like its storm-* agent does. The role id
		// counts even when the team has no usable definition for it: without a lane for that role, nothing may spawn.
		const builtinKey = BUILTIN_AGENT_ROLES[event.agent];
		const builtin = builtinKey === undefined ? undefined : usableRole(checked.config, builtinKey);
		const counted: Partial<SpawnRecord> = builtinKey === undefined ? {} : { role: builtinKey };
		// B1: a project or user definition ahead of the bundled one under the name Storm routes runs instead of it, so
		// the definition needs the same approval the role agents do. The model and effort check below stays the second layer.
		const shadow = shadowBlock(state, event.agent);
		if (shadow) return block(shadow, counted);
		// A native agent outside omp's known role substitutes has no lane, role cap or capability decision. During a
		// run that is an unattributed writer, not an ordinary spawn: refuse it rather than guess from its model or name.
		const unmapped: SpawnBlock | undefined =
			builtinKey === undefined
				? {
						code: "unmapped-agent",
						reason: `실행 중에는 승인된 팀 역할의 에이전트만 쓸 수 있습니다. ${event.agent} 에이전트는 팀 역할에 매핑되지 않아 그 정의와 모델을 확인할 수 없으므로(승인 밖 모델이 돌 수 있음) 스폰을 막았습니다. 팀의 storm-* 에이전트를 쓰세요.`,
					}
				: undefined;
		// The ceiling counts every agent of a run, with a role or without one: an agent that fills no bundled role is
		// still a live worker, so it never skips `parallelism`.
		const runBlock =
			unmapped ??
			totalBlock(runtime) ??
			spawnKeyBlock(runtime, event.agent, event.spawnKey);
		if (runBlock) return block(runBlock, counted);
		const requested = stripEffort(event.patterns[0] ?? "");
		// The role whose approved models this agent may run on: its bundled role, else the team's fallback role.
		const fallbackKey = checked.config.fallbackRole;
		const target =
			builtin !== undefined && builtinKey !== undefined
				? builtinKey
				: fallbackKey !== undefined && usableRole(checked.config, fallbackKey)
					? fallbackKey
					: undefined;
		if (target === undefined) {
			return block({
				code: "unapproved",
				reason: `실행 중에는 승인된 모델만 쓸 수 있어 ${event.agent} 스폰을 막았습니다(요청: ${requested || "없음"}). 팀의 storm-* 에이전트를 쓰세요.`,
			});
		}
		// The answer is always explicit. omp's own patterns never run: a request is honoured only when every pattern is
		// exactly an approved entry of this role (model and effort), otherwise the role's approved list is given. Either
		// way only entries that can authenticate are given, and none left is a refusal.
		const approved = roleEntries(checked.config, target);
		const noCredentials = roleCredentialBlock(event.agent, target, checked.config.roles[target]?.models ?? [], facts);
		if (noCredentials) return block(noCredentials, counted);
		const authenticated = facts.authenticated;
		const live =(entries: readonly ApprovedEntry[]): ApprovedEntry[] =>
			authenticated === undefined ? [...entries] : entries.filter(entry => hasCredentials(authenticated, entry.selector));
		const exact = exactEntries(event.patterns, approved);
		const honoured = exact === undefined ? [] : live(exact);
		if (honoured.length > 0) return route(honoured.map(entryPattern), { outcome: "allowed", ...counted });
		const ordered = orderByQuota(approved.map(entryPattern), runtime.quotaMarks);
		const given = live(approved);
		const givenPatterns = ordered.filter(pattern => given.some(entry => entryPattern(entry) === pattern));
		const dropped = approved.length - given.length;
		const why = exact === undefined ? `승인 밖 모델 ${requested || "없음"}` : "요청한 모델에 인증이 없음";
		return route(givenPatterns, {
			outcome: "substituted",
			role: target,
			reason: `${why} → ${roleTitle(target)} 역할 모델${dropped > 0 ? ` (${CREDENTIAL_DROP_NOTE} ${dropped}개)` : ""}`,
		});
	}

	const checked = teamGate(state);
	if (!checked.ok) return block(checked.block);
	const config = checked.config;
	const entry = Object.entries(config.roles).find(([, r]) => r.agent === event.agent);
	let roleKey: string;
	let role: StormConfig["roles"][string];
	let standIn = false;
	if (entry) {
		[roleKey, role] = entry;
	} else {
		const spec = ROLES.find(r => r.agent === event.agent);
		if (!spec) return block(missingRole());
		const usable = ROLE_STAND_INS[spec.id].find(id => usableRole(config, id));
		if (config.disabledRoles?.includes(spec.id)) {
			const suggest = (usable === undefined ? undefined : config.roles[usable]?.agent) ?? "storm-implementer";
			return block(
				{ code: "disabled-role", reason: `${spec.title} 역할(${event.agent})은 이 팀에서 쓰지 않습니다. 대신 ${suggest} 에이전트를 쓰세요.` },
				{ role: spec.id },
			);
		}
		const borrowed = usable === undefined ? undefined : usableRole(config, usable);
		if (usable === undefined || !borrowed) return block(missingRole());
		roleKey = usable;
		role = borrowed;
		standIn = true;
	}

	const shadow = shadowBlock(state, event.agent);
	if (shadow) return block(shadow, { role: roleKey });

	if (role.models.length === 0) {
		return block({ code: "no-config", reason: `팀 설정의 ${roleTitle(roleKey)} 역할에 모델이 없습니다. /storm 으로 확인하세요.` }, { role: roleKey });
	}
	const overBudget = budgetBlock(runtime);
	if (overBudget) return block(overBudget, { role: roleKey });
	const runBlock = totalBlock(runtime) ?? spawnKeyBlock(runtime, event.agent, event.spawnKey);
	if (runBlock) return block(runBlock, { role: roleKey });

	// Only models that can authenticate are answered: omp answers a role whose models all fail with the parent's model.
	const authenticated = facts.authenticated;
	const keep = (models: readonly string[]): string[] =>
		authenticated === undefined ? [...models] : models.filter(m => hasCredentials(authenticated, stripEffort(m)));
	const all = orderByQuota(role.models, runtime.quotaMarks).map(m => withEffort(m, role.effort));
	const noCredentials = roleCredentialBlock(event.agent, roleKey, role.models, facts);
	if (noCredentials) return block(noCredentials, { role: roleKey });
	const ordered = keep(all);
	const droppedNote = ordered.length < all.length ? ` (${CREDENTIAL_DROP_NOTE} ${all.length - ordered.length}개)` : "";
	if (standIn) {
		return route(ordered, { outcome: "substituted", role: roleKey, reason: `설정에 없는 역할 → ${roleTitle(roleKey)} 역할 모델${droppedNote}` });
	}
	const trial = activeTrialFor(config, roleKey, runtime.trials, runtime.now);
	const trialTag: Partial<SpawnRecord> = trial ? { trialId: trial.id } : {};
	const candidate = trial === undefined ? [] : keep([withEffort(trial.model, trial.effort ?? role.effort)]);
	if (trial && candidate.length > 0 && shouldRouteToTrial(trial, runtime.trials[trial.id])) {
		const models = dedupeBySelector([...candidate, ...ordered]);
		return route(models, { outcome: "trial", role: roleKey, ...trialTag });
	}
	return route(ordered, { outcome: "routed", role: roleKey, ...trialTag, ...(droppedNote === "" ? {} : { reason: `${CREDENTIAL_DROP_NOTE} ${all.length - ordered.length}개` }) });
}

/**
 * What the team knows about one agent before any run exists: whether a spawn of it could be admitted at all. The same
 * `decideSpawn` membership checks answer (team approval, role or stand-in, disabled role, routable name, approved
 * definition), with no budget, concurrency or credential facts; those are decided at the spawn hook as before. A
 * plan-less first batch runs this for every item before it opens a run, so an agent the team cannot run leaves nothing
 * behind (A2-4).
 */
export function preflightSpawnBlock(state: SpawnState, agent: string, now: number): SpawnBlock | undefined {
	const outcome = decideSpawn(
		{ agent, invocationKind: "task", patterns: [], spawnKey: "preflight" },
		state,
		{ now, run: { runId: "preflight", costUsd: 0 }, quotaMarks: [], trials: {} },
	);
	const record = outcome.record;
	if (record === undefined || record.outcome !== "blocked") return undefined;
	const code = record.code;
	if (code === undefined) return undefined;
	return { code, reason: record.reason ?? "이 에이전트는 승인된 팀에서 실행할 수 없습니다." };
}

/** How long a spawn decision may take: under omp's 30 s handler budget, past which omp runs the spawn unseen. */
export const SPAWN_DECISION_MS = 25_000;

/** A promise that rejects after `ms`, for racing a decision against; `cancel` once the decision is in. */
export function deadline(ms: number): { expired: Promise<never>; cancel(): void } {
	const { promise, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => reject(new Error(`${Math.round(ms / 1000)}초 안에 판단하지 못함`)), ms);
	// A decision that returns before its deadline never cancels this promise; an abandoned timer must not keep the
	// process (or a test run) alive for the rest of the budget, and must still fire while real work continues.
	timer.unref?.();
	return { expired: promise, cancel: () => clearTimeout(timer) };
}

/**
 * Runs a spawn decision so that a failure while deciding never lets the spawn through unseen: omp treats a hook
 * that throws or outlasts its handler budget as "no opinion" and would run the agent on its own model. `expired`
 * (see `deadline`) is raced against the decision. `storm-*` agents and any agent during a run are blocked with code
 * `internal`, reported to `onBlock` so the run can record it; other agents outside a run stay omp's business.
 */
export async function failClosed(
	agent: string,
	runActive: () => boolean,
	decide: () => Promise<SpawnDecision>,
	opts: { expired?: Promise<never>; onBlock?: (block: Block<"internal">) => void } = {},
): Promise<SpawnDecision> {
	try {
		return await (opts.expired ? Promise.race([decide(), opts.expired]) : decide());
	} catch (error) {
		let inRun = true;
		try {
			inRun = runActive();
		} catch {
			// Unknown counts as a run.
		}
		if (!agent.startsWith(ROLE_AGENT_PREFIX) && !inRun) return undefined;
		const detail = error instanceof Error ? error.message : String(error);
		const block: Block<"internal"> = {
			code: "internal",
			reason: `Storm 이 스폰을 판단하지 못해 막았습니다(${detail}). 다시 시도하고, 계속되면 사용자에게 알리세요.`,
		};
		try {
			opts.onBlock?.(block);
		} catch {
			// The block stands whether or not it could be recorded.
		}
		return { block: true, reason: blockText(block) };
	}
}
