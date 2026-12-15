/**
 * /storm flows: setup (the recommended team, a one-slot model edit from the native picker, or the role-by-role
 * interview), status, approval of a config changed by hand, rollback, trial decisions, automatic-delegation consent,
 * and reset. None of them calls a model or sends a message; a result adjustment picked from the full status is handed
 * to the live run's own guarded adapter, the one `/storm adjust` uses. Everything they persist belongs to the
 * current native OMP session under its profile (`ProjectState.sessionDir`); the current work tree is only the target
 * an approval is bound to, never a storage key. A config is approved only by the exact "승인" in Storm's dialog; the
 * first such approval initializes automatic delegation, later changes need its own exact choice, and reset deletes
 * only this session's data after the single exact "초기화" choice.
 */
import { readdir, rm, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { initializeAutoDelegation, readAutoDelegationChoice, writeAutoDelegation } from "./approval/auto.ts";
import {
	adoptCarry,
	autoDisclosure,
	writeCarryTeam,
	carryApproval,
	carryAutoOff,
	carryNotice,
	carryPaths,
	carrySuppressed,
	clearCarry,
	ensureCarryAuto,
	readCarry,
	suppressCarry,
	writeCarryAuto,
	type CarryApproval,
	type CarryClearResult,
	type CarryCredentials,
	type CarryDecision,
} from "./approval/carry.ts";
import { configHash, shortHash } from "./config/canonical.ts";
import { teamPriority, validateConfig } from "./config/schema.ts";
import { configPath, writeConfig } from "./config/store.ts";
import { prepareAnalysis } from "./context.ts";
import { readQuota } from "./discovery/quota.ts";
import { readUsage, statsDbPath } from "./history/stats.ts";
import { STORM_MARK, type RunPhase } from "./view/appearance.ts";
import type { LaneTrack } from "./view/lane/model.ts";
import { isoText, renderStatus, renderStatusBrief, renderTrial, resumeRunLine, targetScopeLine, visible } from "./view/render.ts";
import { runRollback } from "./view/review.ts";
import { recommendedConfig } from "./view/setup.ts";
import { buildTrialEnd, dropAdoptedTrials, modelWarnings } from "./proposals/build.ts";
import { type DecideHost, type Decision, decideProposal, movedSince, unattestedRefusal } from "./proposals/decide.ts";
import { APPROVE, CANCEL, renderApproval } from "./proposals/present.ts";
import { agentRows, renderAgentReport } from "./report/agents.ts";
import { modelStopApproved, modelStopLabel, newestModelStop, stillRefused, type ModelStop } from "./report/model-stop.ts";
import { renderModelCheck } from "./report/models.ts";
import { gatherPreflight, type PreflightHost } from "./report/preflight.ts";
import { preflightApprovalText, preflightWebSearch } from "./report/preflight-text.ts";
import { clearLastTeam, lastTeamPath, loadLastTeam } from "./approval/last-team.ts";
import { unapprovedShadows } from "./approval/shadow.ts";
import { teamSelectors } from "./policy/model-check.ts";
import { josa } from "./josa.ts";
import { ROLES, roleTitle, SETUP_DEFAULTS } from "./roles.ts";
import { type AdjustMenu, type AdjustMenuChoice, type AdjustOutcome, safeLabel, sameAdjustChoice } from "./runtime/adjust.ts";
import { closeoutHandoff } from "./runtime/closeout.ts";
import { acquireSessionLease } from "./runtime/lease.ts";
import { lastRun, runsDir } from "./runtime/run.ts";
import { noteRunNotice } from "./runtime/controller.ts";
import { stopWords } from "./runtime/rounds.ts";
import { findResumeCandidate, resumeSpec, trustedResume } from "./runtime/resume.ts";
import { formatStorage, readStorage, storageDetailLines } from "./runtime/janitor.ts";
import { readRunIndex } from "./runtime/run-index.ts";
import { readQuotaMarks } from "./runtime/state-files.ts";
import { trialViews } from "./runtime/views.ts";
import { assertSessionStoreSafe, sessionStateDir, sessionStoreDir } from "./session-scope.ts";
import { advancedSettingsForm, type FormRetry, readAdvancedSettings, recommendationNotes } from "./setup/form.ts";
import { effortRows, entryFor, fallbackWarnings, modelRows, recommendedFor, roleActionRows, roleRows, suggestedEffort, type TeamSlot, withModel, withoutFallback, withoutRole, withRole } from "./setup/team-draft.ts";
import { applySlotPick, entryForPick, modelSlotRows, slotCurrent } from "./setup/model-draft.ts";
import { entryEffort, type ModelEntry, parseModelEntry } from "./selector.ts";
import { isApproved, loadProjectState, type ProjectEnv, type ProjectState } from "./state.ts";
import type { RunRequestResult } from "./tool/host.ts";
import { VIEW_MODES, type ViewMode, viewModeLabel } from "./view/mode.ts";
import type { AgentEntry, ApprovalScope, ConfigLoad, Effort, ExplicitSettings, InfoLine, LiveRunRecord, ModelInfo, Proposal, ProposalKind, RoleId, RoleRecommendation, RollbackOption, RunRecord, RunSpec, StatusView, StormConfig, TrialView, UiChoiceRow, UiContext, UiPort } from "./types.ts";

export interface FlowEnv extends ProjectEnv {
	ompBin: string;
	/** Stats DB to read; omp's own when absent. */
	statsDb?: string;
	registry: { getAll(kind?: string): unknown[]; getAvailable(kind?: string): unknown[] };
	activeTools: string[];
	now: () => number;
	/** The Storm run active in this session, for status, with the controller's view-only fields attached. */
	activeRun?: () => LiveRunRecord | undefined;
	/** The live phase of that run, for views; undefined when the controller cannot say. Never persisted. */
	activePhase?: () => RunPhase | undefined;
	/** The current graph's aliases, from that run's live timeline. */
	activeLanes?: (runId: string) => readonly LaneTrack[] | undefined;
	/** The current OMP mode that prevents automatic delegation, for the user's status only. */
	autoModeProblem?: () => string | undefined;
	/** Subagents under this session, for status. */
	agents?: () => AgentEntry[];
	/** This session has omp's agent hub (the TUI); absent or false in RPC and print, where no row offers it. */
	hasHub?: boolean;
	/** The host's own transcript/artifact folder for this session, used only by the storage inventory; absent/empty → unnamed. */
	ompSessionDir?: string;
	/** omp settings as configured (concurrency, fallbacks, isolation); fields are undefined when unreadable. */
	ompSettings?: () => Promise<ExplicitSettings>;
	/** A newer Storm installed on disk than the one this process runs. */
	newerVersion?: () => string | undefined;
	/**
	 * Required live native-owner predicate, captured by the host: true only while the exact native main session
	 * (generation, id and canonical target) that opened this flow is still current. It must stay false after a
	 * switch, branch or A→B→A; a flow never re-authorizes by reloading its captured env.
	 */
	stillOwner: () => boolean;
	/** Starts a run in this session; absent where the caller cannot start one. */
	startRun?: (spec: RunSpec) => Promise<RunRequestResult>;
	/**
	 * Ends the run this session has open, revoking its unstarted work first, and reports the outcome in the user's
	 * surface. Only the user's own live terminal hands it over; absent where no run can be ended.
	 */
	stopRun?: () => Promise<void>;
	/** The user's opt-in to automatic delegation for this session: the director may then continue an interrupted run. */
	autoEnabled?: () => boolean;
	/** What the host can tell for the preflight report (modes, isolation, credentials); absent where it cannot say. */
	preflightHost?: () => PreflightHost;
	/**
	 * The profile's view choice (`/storm view`): what a live run draws under the editor. `choose` saves it and redraws a
	 * live run; only the user's own live terminal hands it over.
	 */
	view?: { mode: () => ViewMode; choose: (mode: ViewMode) => Promise<void> };
	/**
	 * The live run's offered result adjustments and the one guarded adapter that applies a pick; only the user's own
	 * terminal has it. `menu` is undefined (or has no choices) when nothing can be adjusted now; `apply` checks the run,
	 * plan revision and settled attempt the menu was read at again and refuses a stale pick with its reason.
	 */
	resultAdjustment?: {
		menu: () => AdjustMenu | undefined;
		apply: (menu: AdjustMenu, choice: AdjustMenuChoice) => Promise<AdjustOutcome>;
	};
	/** Whether `/storm reconcile` could release a fence now: the host's guarded, bounded probe; absent where it cannot say. */
	integrationRecoveryAvailable?: () => Promise<boolean>;
	/** A TUI session (`ctx.hasUI && ctx.mode === "tui"`): the only host that carries teams to and from the profile. */
	tui?: boolean;
	/** A credential probe bounded to 1s, for the carry decision; absent means authentication cannot be proven. */
	carryAuth?: (selectors: readonly string[]) => Promise<CarryCredentials>;
}

type OkState = ProjectState & { config: Extract<ConfigLoad, { status: "ok" }> };
type DecideOptions = {
	warnings?: readonly string[];
	context?: string;
	notes?: string;
	notesInfo?: readonly InfoLine[];
	extraOptions?: readonly string[];
	compact?: boolean;
	carry?: CarryApproval;
};

const STALE_ACTION = "대화가 바뀌어 이전 세션의 작업을 적용하지 않았습니다. 새 대화에서 다시 시도하세요.";

/** A delayed read or write is refused because its native owner is no longer live. */
class StaleOwnerError extends Error {
	constructor() {
		super(STALE_ACTION);
		this.name = "StaleOwnerError";
	}
}

/** True when the flow's native owner changed; says so once and lets the caller stop before any side effect. */
function stopIfStale(env: FlowEnv, ui: UiPort): boolean {
	if (env.stillOwner()) return false;
	ui.notify(STALE_ACTION, "warning");
	return true;
}

export interface ApproveOptions {
	/** Still true while the dialog's native owner is live; a switch before the write refuses it. */
	live?: () => boolean;
	/** The carry record this save leaves (`true` line shown, `false` suggestion only); undefined leaves it alone. */
	carry?: boolean;
	warn?: (message: string) => void;
}

/** Saves the config and records consent under the same store lock; a refused config save is not an approval. */
export async function approveAndSave(
	state: ProjectState,
	config: StormConfig,
	scope: ApprovalScope,
	opts: ApproveOptions = {},
): Promise<string> {
	const hash = configHash(config);
	const live = opts.live;
	if (live !== undefined && !live()) throw new StaleOwnerError();
	await state.store.approve(
		{ configHash: hash, config, scope },
		{
			saveConfig: true,
			beforePublish: () => {
				if (live !== undefined && !live()) throw new StaleOwnerError();
			},
			...(opts.carry !== undefined ? { carry: opts.carry } : {}),
			...(opts.warn ? { warn: opts.warn } : {}),
		},
	);
	return hash;
}

function decideHost(env: FlowEnv, ui: UiPort): DecideHost {
	return {
		ui,
		loadState: async () => {
			// The post-dialog read is the first chance to catch a switch; the captured env alone would still return A.
			if (!env.stillOwner()) throw new StaleOwnerError();
			return loadProjectState(env);
		},
		approveAndSave: async (state, config, scope, carry) => {
			if (!env.stillOwner()) throw new StaleOwnerError();
			return approveAndSave(state, config, scope, {
				live: env.stillOwner,
				...(carry !== undefined ? { carry } : {}),
				warn: message => ui.notify(message, "warning"),
			});
		},
		carrySession: () => env.tui === true,
	};
}

/** Saves an already-approved change; a switch after its guard cancels before the config write. */
async function saveOwned(
	env: FlowEnv,
	ui: UiPort,
	state: ProjectState,
	config: StormConfig,
	scope: ApprovalScope,
	record: ApproveOptions = {},
): Promise<string | undefined> {
	try {
		return await approveAndSave(state, config, scope, { live: env.stillOwner, ...record });
	} catch (error) {
		if (!(error instanceof StaleOwnerError)) throw error;
		ui.notify(STALE_ACTION, "warning");
		return undefined;
	}
}

/** Runs one proposal through its dialog; a stale owner cancels it before any approval or config write. */
async function decideOwned(
	env: FlowEnv,
	ui: UiPort,
	state: ProjectState,
	proposal: Proposal,
	opts: DecideOptions = {},
): Promise<Decision | undefined> {
	if (!env.stillOwner()) {
		ui.notify(STALE_ACTION, "warning");
		return undefined;
	}
	try {
		const start = await preflightContext(env, state, proposal.config);
		return await decideProposal(decideHost(env, ui), state, proposal, {
			...opts,
			...(start.preflight ? { preflight: start.preflight } : {}),
			...(start.webSearch ? { webSearch: start.webSearch } : {}),
		});
	} catch (error) {
		if (!(error instanceof StaleOwnerError)) throw error;
		ui.notify(STALE_ACTION, "warning");
		return undefined;
	}
}

/**
 * The preflight part of an approval dialog for `config`: the summary and what would still refuse a start once it is
 * approved, and where `web_search` goes. Empty where the host cannot say; a failed read is no reason to withhold the
 * dialog.
 */
async function preflightContext(env: FlowEnv, state: ProjectState, config: StormConfig): Promise<{ preflight?: string; webSearch?: string }> {
	const host = env.preflightHost?.();
	if (host === undefined) return {};
	try {
		const report = await gatherPreflight(state, host, { proposed: config });
		const webSearch = preflightWebSearch(report);
		return { preflight: preflightApprovalText(report), ...(webSearch !== undefined ? { webSearch } : {}) };
	} catch {
		return {};
	}
}

/** The session or the target changed while a dialog was open: never apply the choice to either one. */
function ownerMoved(before: ProjectState, now: ProjectState): boolean {
	return now.sessionDir !== before.sessionDir || now.repo.root !== before.repo.root || movedSince(before, now);
}

/** Said when the session, target, config or shadowing definitions changed while a dialog was open: neither is overwritten. */
const MOVED = "창이 열려 있는 사이 세션·작업 대상·팀 설정이나 가림 정의가 바뀌어 저장하지 않았습니다. /storm 으로 다시 확인하세요.";

/** The direct one-slot edit: a native model pick becomes a real diff through the ordinary approval dialog. */
const EDIT_MODELS = "모델·effort 수정";
/** Offered on every direct-edit approval; the draft (including earlier edits in the same dialog) stays. */
const KEEP_EDITING = "계속 수정";
/** Number of invalid submissions allowed per page; cancelling the native picker is not a validation error. */
const FORM_TRIES = 5;

function notifySetup(ui: UiPort, decision: Exclude<Decision, { outcome: "extra" }>): void {
	if (decision.outcome === "approved") ui.notify(`팀 설정을 승인하고 저장했습니다(${shortHash(decision.hash)}).`);
	else if (decision.outcome === "rejected") ui.notify(decision.reason, "warning");
	else if (decision.outcome === "unchanged") ui.notify("지금 승인된 팀과 같아 바꾸지 않았습니다.");
	else ui.notify("팀을 설정하지 않았습니다. 바뀐 것이 없습니다.");
}

/** The explicit switch labels: the first approval initializes the choice, these change it later. */
const AUTO = { enable: "자동 위임 켜기", disable: "자동 위임 끄기" } as const;

/** A choice this flow can read. `unset` is not a decision yet; `invalid` is a file setup never rewrites. */
type AutoChoice = "on" | "off" | "unset" | "invalid";

/** `on`/`off` are saved choices; `unset` has no file; `invalid` is an unreadable file, never turned into a yes here. */
async function savedAutoChoice(state: ProjectState): Promise<AutoChoice> {
	try {
		return await readAutoDelegationChoice(state.sessionDir);
	} catch {
		// Fail closed: an unreadable choice is not the user's yes.
		return "invalid";
	}
}

/**
 * The first approval's automatic-delegation default. A new or forked session that did not carry a team starts here
 * again; the same native session keeps its earlier choice. When this repository already has a team record and its
 * saved choice is off (or absent), the first approval keeps automatic delegation off instead of switching it on: an
 * off choice survives a session that fell back to the suggestion.
 */
interface FirstApproval {
	first: boolean;
	auto: "on" | "off";
}

async function firstApprovalFacts(env: FlowEnv, state: ProjectState): Promise<FirstApproval> {
	const first = (await state.store.list()).length === 0 && (await savedAutoChoice(state)) === "unset";
	if (!first) return { first, auto: "on" };
	// Only a TUI session reads the repository's saved choice; RPC, print and ACP keep their old default-on first approval.
	return { first, auto: env.tui === true && (await carryAutoOff(env.agentDir, state.repo, env.now())) ? "off" : "on" };
}

/** This session's carry decision for `config`: absent outside a TUI session or outside git (no record is written). */
async function carryFor(
	env: FlowEnv,
	state: ProjectState,
	config: StormConfig,
	first?: "on" | "off",
): Promise<CarryApproval | undefined> {
	return env.tui === true ? carryApproval(state.repo, config, true, first) : undefined;
}

/** Whether the approval will show a scope line (and therefore writes `carry: true`). */
function carryLineShown(carry: CarryApproval | undefined): carry is CarryApproval & { scope: "repo" | "worktree" } {
	return carry !== undefined && carry.scope !== "none";
}

/**
 * A later approval that showed the scope line saves this repository's automatic-delegation choice too, when nothing
 * was saved yet: the team record now says the next session starts with this team, and without the record it would
 * guess that automatic delegation is off. An existing record is never touched, and a choice this session cannot read
 * is not written at all.
 */
async function recordAutoChoiceIfAbsent(env: FlowEnv, state: ProjectState, ui: UiPort): Promise<void> {
	if (env.tui !== true) return;
	let choice: "on" | "off" | "unset" | "invalid";
	try {
		choice = await readAutoDelegationChoice(state.sessionDir);
	} catch {
		return;
	}
	if (choice !== "on" && choice !== "off") return;
	await ensureCarryAuto(env.agentDir, state.repo, choice, { warn: message => ui.notify(message, "warning") });
}

/**
 * Called only after the team's own approval was written; a failed or refused write leaves the team saved.
 * `lineShown`: that approval showed the scope line, so the choice it switches on is the repository's too.
 */
async function activateAutoAfterApproval(
	env: FlowEnv,
	state: ProjectState,
	ui: UiPort,
	facts: FirstApproval,
	lineShown: boolean,
): Promise<void> {
	if (!facts.first) {
		// Not the session's first approval: this session's choice stands, and only a repository without a saved choice
		// takes it (a team record saved before any record of the choice would otherwise start off next time).
		if (lineShown) await recordAutoChoiceIfAbsent(env, state, ui);
		return;
	}
	try {
		await assertSessionStoreSafe(state.sessionDir, state.repo.root);
		if (stopIfStale(env, ui)) return;
		if (await initializeAutoDelegation(state.sessionDir, facts.auto === "on")) {
			if (facts.auto === "on") {
				ui.notify("자동 위임을 켰습니다. 끄려면 /storm auto 를 실행하세요.");
				// A first approval without the scope line switches this session on and leaves the repository's choice alone.
				if (lineShown) await writeCarryAuto(env.agentDir, state.repo, "on", { warn: message => ui.notify(message, "warning") });
			}
			return;
		}
		ui.notify("팀 설정은 저장했지만 자동 위임 상태는 확인하지 못했습니다(다른 선택이 이미 저장되어 있을 수 있습니다). /storm auto 에서 확인하세요.", "warning");
	} catch {
		ui.notify("팀 설정은 저장했지만 자동 위임을 켜지 못했습니다. /storm auto 에서 확인하세요.", "warning");
	}
}

/**
 * An explicit choice overwrites the saved file, including an invalid one; a failed write changes nothing. In a TUI
 * session it is also the repository's choice from here on: the next session that carries the team starts with it.
 */
async function saveAutoChoice(env: FlowEnv, state: ProjectState, ui: UiPort, enabled: boolean, done: string): Promise<void> {
	try {
		await assertSessionStoreSafe(state.sessionDir, state.repo.root);
		if (stopIfStale(env, ui)) return;
		await writeAutoDelegation(state.sessionDir, enabled);
	} catch {
		ui.notify("자동 위임 상태를 저장하지 못했습니다. 바뀐 것이 없습니다.", "warning");
		return;
	}
	// A failed write removes the repository's record (the next session then starts off) and says so itself.
	const recorded =
		env.tui === true && (await writeCarryAuto(env.agentDir, state.repo, enabled ? "on" : "off", { warn: message => ui.notify(message, "warning") }));
	ui.notify(recorded ? `${done} 이 저장소의 새 세션도 이 선택으로 시작합니다.` : done);
}

/**
 * What automatic delegation changes, shown wherever it is offered or inspected. The consent file belongs to this
 * native session (`state.sessionDir`) and the team approval is bound to the target below. A TUI session on a git
 * target also leaves both for the repository (`src/approval/carry.ts`): its next TUI session starts with the same
 * team and the same choice, while a session that is already open keeps its own.
 */
function autoDelegationDoc(state: { enabled: boolean; approved: boolean }, target: string): string {
	const now = state.enabled
		? state.approved
			? "- 지금 켜져 있고, 승인된 팀에서 동작합니다. 끄려면 「자동 위임 끄기」를 고르세요."
			: "- 지금 켜져 있지만 이 대상의 팀 설정이 승인되지 않아 동작하지 않습니다. 끄기는 지금도 할 수 있습니다."
		: state.approved
			? "- 지금은 꺼져 있습니다. 켜려면 「자동 위임 켜기」를 고르세요."
			: "- 이 대상의 팀 설정이 승인되어 있지 않아 지금은 켤 수 없습니다. `/storm` 으로 팀을 승인한 뒤 다시 `/storm auto` 를 실행하세요.";
	return [
		"### 적용 범위",
		`- 이 선택은 이 OMP 세션에 저장되고, 승인된 팀은 지금 작업 대상(${target})에 묶입니다.`,
		"- git 저장소의 터미널(TUI) 세션에서 승인한 팀과 여기서 고른 선택은 같은 저장소의 새 TUI 세션이 이어 씁니다(지우기: /storm reset). 이미 열려 있는 다른 세션의 선택은 바뀌지 않습니다.",
		"- 명령(필수 검사·정형 작업)이 있는 설정은 승인한 작업 트리 밖으로 옮기지 않습니다. 작업 트리를 바꾸면 그 트리에서 다시 승인합니다.",
		"",
		"### 켜면",
		"- 메인 세션은 이 대상의 파일을 읽고 검색하는 일을 직접 하고, 실행이 열린 뒤에는 한 줄 수정 같은 파일 편집도 직접 합니다(쓰는 워커와는 순서가 정해집니다). 큰 수정이나 명령을 돌리는 작업은 Storm 팀에 넘깁니다.",
		"- 프로젝트와 무관한 일반 대화는 지금처럼 메인 세션에서 이어집니다.",
		"- 역할별 워커 수와 실행 한도, OMP의 승인 절차는 바뀌지 않습니다.",
		"- 승인을 기다리는 동안 메인 세션이 직접 처리하는 식으로 대신하지 않습니다.",
		"",
		"이 세션의 첫 팀 승인은 자동 위임을 켜는 것이 기본이고, 저장된 선택은 다시 설정해도 그대로입니다.",
		"",
		now,
	].join("\n");
}

function autoDelegationMarkdown(state: { enabled: boolean; approved: boolean; invalid?: boolean }, target: string): string {
	return [
		`- 상태: **${state.enabled ? "켜짐" : "꺼짐"}**`,
		`- 팀 설정: ${state.approved ? "승인됨" : "승인되지 않음 — 자동 위임은 동작하지 않습니다."}`,
		...(state.invalid ? ["- 저장된 선택을 읽을 수 없어 꺼진 것으로 봅니다. 여기서 고르면 새 선택으로 고쳐집니다."] : []),
		"",
		autoDelegationDoc(state, target),
	].join("\n");
}

/** The approval card's way into the role editor. */
const CHANGE_MODELS = "모델 바꾸기";
/** The approval card's way to the worker ranges and run settings. */
const ADVANCED = "고급 설정";
/** The role list's exit row. */
const DONE_ROW = "done";

/** What the team editor offers besides the draft: Storm's candidates per role and the catalog that names efforts. */
interface EditorTools {
	recs: readonly RoleRecommendation[];
	catalog: readonly ModelInfo[];
}

/**
 * One model for a role slot, then that model's effort at once. Where the host draws it, omp's full model list opens
 * straight away, searchable, with Storm's recommendation starred; it picks the model and its effort together. A host
 * without it gets Storm's candidates (★ the recommendation) as a list. Only efforts the model supports are offered.
 * Undefined when the user backed out.
 */
async function chooseModel(env: FlowEnv, ui: UiPort, draft: StormConfig, id: RoleId, slot: TeamSlot, tools: EditorTools): Promise<ModelEntry | undefined> {
	const title = `${roleTitle(id)} · ${slot === "primary" ? "모델" : "폴백"}`;
	if (ui.pickModel !== undefined) {
		const recommended = recommendedFor(tools.recs, draft, id, slot);
		const current = slotCurrent(draft.roles[id], slot === "primary" ? 0 : 1);
		const pick = await ui.pickModel(title, current, recommended === undefined ? {} : { recommended });
		if (stopIfStale(env, ui) || !pick) return undefined;
		const made = entryForPick(pick, title);
		if ("error" in made) {
			ui.notify(made.error, "warning");
			return undefined;
		}
		// The sheet picks the model and its effort together; only a pick left on Auto asks for the effort next.
		if (pick.effort !== undefined) return made.entry;
		return chooseEffort(env, ui, draft, id, pick.model.selector, pick.model.efforts, tools);
	}
	const rows = modelRows(tools.recs, draft, id, slot, tools.catalog);
	if (!rows.length) {
		ui.notify(`${roleTitle(id)}: 고를 수 있는 모델이 없습니다. omp에서 Provider에 로그인했는지 확인하세요.`, "warning");
		return undefined;
	}
	const value = await selectChoiceRow(ui, `${title}${josa(title, "을/를")} 고르세요`, rows);
	if (stopIfStale(env, ui) || value === undefined) return undefined;
	const listed = tools.catalog.find((model) => model.selector === value);
	if (listed === undefined) {
		// A model of the team that the catalog does not list now: its levels are unknown, so it keeps the entry it has.
		const role = draft.roles[id];
		const kept = role?.models.find((entry) => parseModelEntry(entry).selector === value);
		if (kept !== undefined) {
			const effort = entryEffort(kept, role?.effort);
			return effort ? { selector: value, effort } : { selector: value };
		}
	}
	return chooseEffort(env, ui, draft, id, value, listed?.efforts ?? [], tools);
}

/** The effort for a model just picked: the levels it supports, the suggested one first, then its default. */
async function chooseEffort(
	env: FlowEnv,
	ui: UiPort,
	draft: StormConfig,
	id: RoleId,
	selector: string,
	efforts: readonly Effort[],
	tools: EditorTools,
): Promise<ModelEntry | undefined> {
	if (!efforts.length) return { selector };
	const suggested = suggestedEffort(tools.recs, draft, id, selector, efforts);
	const effort = await selectChoiceRow(ui, `${visible(selector)} · effort를 고르세요`, effortRows(efforts, suggested));
	if (stopIfStale(env, ui) || effort === undefined) return undefined;
	return entryFor(selector, effort, efforts);
}

/** One role's menu: its model, its fallback (added only on request), or switching an optional role off or on. */
async function editRole(env: FlowEnv, ui: UiPort, draft: StormConfig, id: RoleId, tools: EditorTools): Promise<StormConfig | undefined> {
	const action = await selectChoiceRow(ui, roleTitle(id), roleActionRows(draft, id));
	if (stopIfStale(env, ui) || action === undefined || action === "back") return undefined;
	if (action === "drop-fallback") return withoutFallback(draft, id);
	if (action === "disable") return withoutRole(draft, id);
	const slot: TeamSlot = action === "add-fallback" || action === "fallback" ? "fallback" : "primary";
	const entry = await chooseModel(env, ui, draft, id, slot, tools);
	if (!entry) return undefined;
	if (action === "enable") return withRole(draft, id, entry);
	const made = withModel(draft, id, slot, entry);
	if ("error" in made) {
		ui.notify(made.error, "warning");
		return undefined;
	}
	// A trial whose candidate is now the role's primary has nothing left to compare.
	const next = structuredClone(made.config);
	dropAdoptedTrials(next);
	return next;
}

/** The role list until 「완료」: returns the edited draft, or undefined when nothing changed. Nothing is saved here. */
async function editRoles(env: FlowEnv, ui: UiPort, base: StormConfig, tools: EditorTools): Promise<StormConfig | undefined> {
	let draft = base;
	let changed = false;
	for (;;) {
		const choice = await selectChoiceRow(ui, "바꿀 역할을 고르세요", [...roleRows(draft), { value: DONE_ROW, label: "완료" }]);
		if (stopIfStale(env, ui)) return undefined;
		const id = ROLES.find((role) => role.id === choice)?.id;
		if (id === undefined) return changed ? draft : undefined;
		const next = await editRole(env, ui, draft, id, tools);
		if (next) {
			draft = next;
			changed = true;
		}
	}
}

/** 「고급 설정」: worker ranges and run settings in one form; undefined when cancelled or never valid. */
async function editAdvanced(env: FlowEnv, ui: UiPort, form: NonNullable<UiPort["form"]>, draft: StormConfig): Promise<StormConfig | undefined> {
	let retry: FormRetry | undefined;
	for (let attempt = 0; attempt < FORM_TRIES; attempt++) {
		const answers = await form(advancedSettingsForm(draft, retry));
		if (stopIfStale(env, ui) || !answers) return undefined;
		const read = readAdvancedSettings(draft, answers);
		if ("errors" in read) {
			retry = { answers, errors: read.errors };
			continue;
		}
		return read.config;
	}
	ui.notify("고급 설정의 값이 계속 올바르지 않아 바꾸지 않았습니다.", "warning");
	return undefined;
}

interface DraftApproval {
	state: ProjectState;
	kind: ProposalKind;
	summary: string;
	context: string;
	warnings: (config: StormConfig) => readonly string[];
	tools: EditorTools;
	/** The recommendation notes for a draft: only roles still on Storm's choice have one. */
	notes?: (config: StormConfig) => { notes: string; notesInfo: InfoLine[] };
	/** What a first setup completes after every edit (the other-agents role once the implementer exists). */
	fill?: (config: StormConfig) => StormConfig;
	/** The first approval's automatic-delegation default: merged into the scope line, or shown alone without one. */
	firstAuto?: "on" | "off";
}

/**
 * The approval card for a draft, with its two ways to change it (모델 바꾸기, 고급 설정), until the user approves or
 * leaves. Every change comes back to the same card; only its exact 「승인」 writes. Once approved it says whether the
 * approved card showed the carry scope line; otherwise undefined.
 */
async function approveDraft(env: FlowEnv, ui: UiPort, base: StormConfig, opts: DraftApproval): Promise<{ lineShown: boolean } | undefined> {
	const form = ui.form?.bind(ui);
	const changes = [CHANGE_MODELS, ...(form ? [ADVANCED] : [])];
	const fill = opts.fill ?? ((config: StormConfig) => config);
	let draft = fill(base);
	for (;;) {
		const notes = opts.notes?.(draft);
		// The draft decides the line; the disclosure merges onto it, or opens the panel when there is none.
		const carry = await carryFor(env, opts.state, draft, opts.firstAuto);
		const context = [opts.firstAuto !== undefined && !carryLineShown(carry) ? autoDisclosure(opts.firstAuto) : "", opts.context]
			.filter(Boolean)
			.join("\n");
		const decision = await decideOwned(env, ui, opts.state, { kind: opts.kind, summary: opts.summary, config: draft }, {
			warnings: opts.warnings(draft),
			context,
			...(notes?.notes ? { notes: notes.notes, notesInfo: notes.notesInfo } : {}),
			compact: true,
			extraOptions: changes,
			...(carry ? { carry } : {}),
		});
		if (!decision) return undefined;
		let choice: string | undefined;
		if (decision.outcome === "extra") choice = decision.extra;
		else if (decision.outcome === "unchanged") {
			// The draft is the approved team: nothing to approve, but it can still be changed from here.
			choice = await ui.select("지금 승인된 팀과 같습니다", [...changes, MENU.close], {
				title: `${STORM_MARK} · 팀 제안`,
				markdown: `- ${visible(teamSummaryLine(draft))}`,
			});
			if (stopIfStale(env, ui)) return undefined;
		} else {
			notifySetup(ui, decision);
			return decision.outcome === "approved" ? { lineShown: carryLineShown(carry) } : undefined;
		}
		const edited =
			choice === CHANGE_MODELS ? await editRoles(env, ui, draft, opts.tools) : choice === ADVANCED && form ? await editAdvanced(env, ui, form, draft) : "leave";
		if (edited === "leave") return undefined;
		if (stopIfStale(env, ui)) return undefined;
		if (edited) draft = fill(edited);
	}
}

interface SlotEditOptions {
	/** The project state the flow started from: the approval gate and the stale check use it. */
	state: ProjectState;
	/** One line above the approval; the first recommendation keeps its own summary. */
	summary: string;
	/** Disclosures that make the approval accurate (first-approval consent, cleanup, an invalid file being replaced). */
	context: string;
	/** Model warnings for the draft; the hub's one-slot edit has no analysis context to check against. */
	warnings?: (config: StormConfig) => readonly string[];
	/** A hub model stop: open straight on the stopped role's slot that holds that model (else its primary slot), with what the worker ran on preselected in the picker. */
	prefill?: ModelStop;
}

/**
 * One-slot model edits from the native picker: choose a slot of the draft, pick a model and effort, then approve the
 * ordinary diff. No form is opened. "계속 수정" keeps the draft (including earlier edits) and returns to the slot
 * list; cancelling the picker only returns to that list, while leaving it cancels the unsaved change. Only the exact
 * approval in `decideProposal` writes, and a stale config or an approval that is no longer there is refused there.
 */
async function editModelSlots(env: FlowEnv, ui: UiPort, base: StormConfig, opts: SlotEditOptions): Promise<boolean> {
	if (stopIfStale(env, ui)) return false;
	const pickModel = ui.pickModel?.bind(ui);
	if (!pickModel) return false;
	const kind: ProposalKind = isApproved(opts.state) ? "reselect" : "setup";
	let draft = base;
	let prefill = opts.prefill;
	while (true) {
		const slots = modelSlotRows(draft);
		if (!slots.length) {
			ui.notify("바꿀 모델 슬롯이 없습니다.", "warning");
			return false;
		}
		// A prefilled edit opens once, on the role's slot that already holds the stopped model (an effort-only stop), else on
		// its primary slot; afterwards (keep editing, a cancelled picker) it is the plain list.
		const held = prefill === undefined ? -1 : (draft.roles[prefill.roleId]?.models ?? []).findIndex((entry) => parseModelEntry(entry).selector === prefill?.model);
		const preset = prefill === undefined ? undefined : slots.find((candidate) => candidate.roleId === prefill?.roleId && candidate.index === Math.max(held, 0));
		const ran = preset === undefined ? undefined : prefill;
		prefill = undefined;
		let slot = preset;
		if (slot === undefined) {
			const choice = await selectChoiceRow(ui, "바꿀 모델 슬롯을 고르세요", [...slots, { value: "cancel", label: CANCEL }]);
			if (stopIfStale(env, ui)) return false;
			if (choice === undefined || choice === "cancel") {
				ui.notify("모델·effort를 바꾸지 않았습니다.");
				return false;
			}
			slot = slots.find((candidate) => candidate.value === choice);
			if (!slot) continue;
		}
		const current = ran === undefined ? slotCurrent(draft.roles[slot.roleId], slot.index) : { selector: ran.model, ...(ran.effort === undefined ? {} : { effort: ran.effort }) };
		const picked = await pickModel(slot.label, current);
		if (stopIfStale(env, ui)) return false;
		// A cancelled picker is not an invalid pick: it goes back to the slot list.
		if (!picked) continue;
		const applied = applySlotPick(draft, slot, picked);
		if ("error" in applied) {
			ui.notify(applied.error, "warning");
			continue;
		}
		const decision = await decideOwned(env, ui, opts.state, { kind, summary: opts.summary, config: applied.config }, {
			...(opts.warnings ? { warnings: opts.warnings(applied.config) } : {}),
			...(opts.context ? { context: opts.context } : {}),
			extraOptions: [KEEP_EDITING],
		});
		if (!decision) return false;
		if (decision.outcome === "approved") {
			ui.notify(`모델·effort를 승인하고 저장했습니다(${shortHash(decision.hash)}).`);
			return true;
		}
		if (decision.outcome === "extra" && decision.extra === KEEP_EDITING) {
			// The reviewed draft carries forward, so another slot can be edited before the final approval.
			draft = applied.config;
			continue;
		}
		if (decision.outcome === "unchanged") {
			// A revert to the approved team is a draft change too; keeping the earlier edit here would save it later.
			draft = applied.config;
			ui.notify("지금 승인된 팀과 같은 모델·effort라 바뀐 것이 없습니다.");
			continue;
		}
		ui.notify(decision.outcome === "rejected" ? decision.reason : "모델·effort를 바꾸지 않았습니다.", decision.outcome === "rejected" ? "warning" : "info");
		return false;
	}
}

/**
 * A first setup's other-agents role once the implementer has a model: the recommendation sets it, but a team the editor
 * filled had no implementer candidate to set it from. A team in use keeps whatever it chose (an absent one is a block).
 */
function firstFill(config: StormConfig): StormConfig {
	if (config.fallbackRole !== undefined || config.roles.implementer === undefined) return config;
	return { ...config, fallbackRole: SETUP_DEFAULTS.fallbackRole };
}

/**
 * Setup and re-setup, without the model: Storm computes the recommended team (one model per role; a fallback the user
 * had stays) and shows it as a short card. 「승인」 saves it; 「모델 바꾸기」 opens the role editor (a model, then its
 * effort), 「고급 설정」 the worker ranges and run settings, and both come back to the card. The first approval for
 * this target in this session turns automatic delegation on after the team is saved. Nothing reaches the main session.
 */
export async function setupFlow(env: FlowEnv, ui: UiPort): Promise<void> {
	const state = await loadProjectState(env);
	if (stopIfStale(env, ui)) return;
	// No route may offer "승인" for a definition nobody can attest: say why once, before any analysis or form.
	const unattested = unattestedRefusal(state.shadows);
	if (unattested !== undefined) {
		ui.notify(unattested, "warning");
		return;
	}
	/** Not "missing config": re-setup after a deleted config is still a later approval when an approval exists. */
	const firstApproval = await firstApprovalFacts(env, state);
	const ctx = await prepareAnalysis(env, ui);
	const current = state.config.status === "ok" ? state.config.config : undefined;
	const priority = current ? teamPriority(current) : SETUP_DEFAULTS.priority;
	const recs = ctx.recommend(priority);
	let proposed = recommendedConfig(recs, priority, current);
	const tools: EditorTools = { recs, catalog: ctx.available };
	const checked = validateConfig(proposed);
	if (!checked.config) {
		if (!ctx.available.some((model) => model.available && model.supportsTools)) {
			ui.notify(`지금 쓸 수 있는 모델로는 팀을 추천할 수 없습니다(${checked.errors.join("; ")}). omp에서 Provider에 로그인한 뒤 다시 /storm 을 실행하세요.`, "warning");
			return;
		}
		// Storm could not fill every role from the models on hand; the editor can, one role at a time.
		const choice = await ui.select("Storm 추천 팀을 만들 수 없습니다", [CHANGE_MODELS, CANCEL], {
			title: `${STORM_MARK} · 팀 제안`,
			markdown: checked.errors.map((error) => `- ${error}`).join("\n"),
		});
		if (stopIfStale(env, ui)) return;
		if (choice !== CHANGE_MODELS) {
			notifySetup(ui, { outcome: "cancelled" });
			return;
		}
		// Back to the editor until the team is whole (the implementer has a model); leaving it cancels.
		for (;;) {
			const edited = await editRoles(env, ui, proposed, tools);
			if (stopIfStale(env, ui)) return;
			if (!edited) {
				notifySetup(ui, { outcome: "cancelled" });
				return;
			}
			proposed = current ? edited : firstFill(edited);
			const errors = validateConfig(proposed).errors;
			if (!errors.length) break;
			ui.notify(`팀이 아직 완성되지 않았습니다: ${errors.join("; ")}`, "warning");
		}
	}
	// What "승인" switches on beyond the models comes first: a small terminal cuts the panel from the end. Cleanup says
	// what it deletes on its own row of the team.
	const context = [
		targetScopeLine(state.repo.root),
		state.config.status === "invalid" ? "이 세션의 팀 설정에 오류가 있어 새로 만듭니다." : "",
	]
		.filter(Boolean)
		// One sentence each, on consecutive lines: the short card has to fit beside the selector.
		.join("\n");
	const notes = (config: StormConfig) => {
		const notesInfo: InfoLine[] = [];
		return { notes: recommendationNotes(recs, config, notesInfo), notesInfo };
	};
	const summary = current ? "Storm 추천 팀으로 다시 설정" : "Storm 추천 팀";
	const warnings = (config: StormConfig) => [...ctx.detection(env.activeTools).warnings, ...ctx.analysis.warnings, ...modelWarnings(config, ctx), ...fallbackWarnings(config)];
	const fill = current ? undefined : firstFill;
	const approved = await approveDraft(env, ui, proposed, { state, kind: "setup", summary, context, warnings, tools, notes, ...(firstApproval.first ? { firstAuto: firstApproval.auto } : {}), ...(fill ? { fill } : {}) });
	if (approved) await activateAutoAfterApproval(env, state, ui, firstApproval, approved.lineShown);
}

/**
 * `/storm auto` and the hub entry: this native session's automatic-delegation consent, shown with its target and
 * changed only by an explicit choice. Turning on needs an approved team for the current target; turning off stays
 * possible while the config is stale, invalid or unapproved, and an explicit choice repairs an invalid saved file.
 * A host that cannot answer changes nothing.
 */
/** `/storm view` and the hub's row: what a live run draws (lane view, with the animal stage, or one line), for the whole profile. */
export async function viewFlow(env: FlowEnv, ui: UiPort): Promise<void> {
	const view = env.view;
	if (view === undefined) {
		ui.notify("실행 중 화면은 터미널 화면에서만 고를 수 있어 아무것도 바꾸지 않습니다.", "warning");
		return;
	}
	const now = view.mode();
	const rows = VIEW_MODES.map(choice => ({
		value: choice.mode,
		label: choice.label,
		description: choice.mode === now ? `${choice.description} · 현재` : choice.description,
	}));
	const picked = await selectChoiceRow(ui, "실행 중 화면을 고르세요", rows);
	if (stopIfStale(env, ui)) return;
	const mode = VIEW_MODES.find(choice => choice.mode === picked)?.mode;
	if (mode === undefined || mode === now) return;
	await view.choose(mode);
}

export async function autoDelegationFlow(env: FlowEnv, ui: UiPort): Promise<void> {
	const state = await loadProjectState(env);
	if (stopIfStale(env, ui)) return;
	const choice = await savedAutoChoice(state);
	const approved = state.config.status === "ok" && isApproved(state);
	const markdown = autoDelegationMarkdown({ enabled: choice === "on", approved, ...(choice === "invalid" ? { invalid: true } : {}) }, visible(state.repo.root));
	if (choice === "on") {
		const answer = await ui.select("자동 위임", [AUTO.disable, CANCEL], { title: "자동 위임", markdown });
		if (stopIfStale(env, ui)) return;
		if (answer !== AUTO.disable) {
			ui.notify("자동 위임을 그대로 둡니다.");
			return;
		}
		await saveAutoChoice(env, state, ui, false, "자동 위임을 껐습니다. 메인 세션이 프로젝트 작업을 직접 처리합니다.");
		return;
	}
	if (!approved) {
		// Enabling needs approval; an unreadable saved file can still be repaired to an explicit off.
		if (choice === "invalid") {
			const answer = await ui.select("자동 위임", [AUTO.disable, CANCEL], { title: "자동 위임", markdown });
			if (stopIfStale(env, ui)) return;
			if (answer !== AUTO.disable) {
				ui.notify("저장된 자동 위임 상태를 바꾸지 않았습니다.");
				return;
			}
			await saveAutoChoice(env, state, ui, false, "자동 위임을 꺼진 상태로 저장했습니다.");
			return;
		}
		await ui.report("자동 위임", markdown);
		ui.notify("자동 위임을 켜려면 팀 설정을 승인해야 합니다. /storm 으로 팀을 승인한 뒤 다시 /storm auto 를 실행하세요.", "warning");
		return;
	}
	const answer = await ui.select("자동 위임", choice === "invalid" ? [AUTO.enable, AUTO.disable, CANCEL] : [AUTO.enable, CANCEL], {
		title: "자동 위임",
		consent: [AUTO.enable],
		markdown,
	});
	if (stopIfStale(env, ui)) return;
	if (answer === AUTO.disable) {
		await saveAutoChoice(env, state, ui, false, "자동 위임을 꺼진 상태로 저장했습니다.");
		return;
	}
	if (answer !== AUTO.enable) {
		ui.notify("자동 위임을 켜지 않았습니다.");
		return;
	}
	const current = await loadProjectState(env);
	if (stopIfStale(env, ui)) return;
	if (ownerMoved(state, current) || !isApproved(current)) {
		ui.notify("선택하는 사이 세션·작업 대상·팀 설정이나 승인이 바뀌어 자동 위임을 켜지 않았습니다. /storm 으로 다시 확인하세요.", "warning");
		return;
	}
	await saveAutoChoice(env, current, ui, true, "자동 위임을 켰습니다.");
}

/**
 * What the status shows. `user`: also what only the user's views need: omp settings advice and a newer installed
 * version (their fixes are commands for the user to run). `storage`: the read-only inventory, read only by the full
 * report; the hub does not scan it. Quota also takes a CLI call, so only the full report reads that. `trials` reuses
 * views already computed.
 */
async function statusView(env: FlowEnv, state: ProjectState, opts: { quota: boolean; user: boolean; storage?: boolean; trials?: TrialView[] }): Promise<StatusView> {
	const now = env.now();
	const root = state.repo.root;
	const config = state.config.status === "ok" ? state.config.config : undefined;
	const [quota, quotaMarks, last, trials, settings, storage, autoChoice] = await Promise.all([
		opts.quota ? readQuota(env.exec, env.ompBin) : undefined,
		readQuotaMarks(state.sessionDir, now),
		lastRun(state.sessionDir),
		opts.trials ?? (config ? trialViews(env, state.sessionDir, config, now) : []),
		opts.user ? env.ompSettings?.() : undefined,
		opts.storage
			? readStorage(state.sessionDir, join(env.agentDir, "sessions"), {
					...(env.ompSessionDir ? { ompSessionDir: env.ompSessionDir } : {}),
					cleanup: config?.cleanup === true,
				})
			: undefined,
		opts.user ? savedAutoChoice(state) : undefined,
	]);
	const usage = readUsage({ dbPath: env.statsDb ?? statsDbPath(), windowDays: 1, now });
	const run = env.activeRun?.();
	// The live run's view-only facts (round in flight, set-aside rows, settlement wait, owed review) are the status
	// view's own fields; the renderer reads them there, not off the record.
	const { runRound, setAside, settling, reviewNeeded } = run ?? {};
	/** Only an active run has a phase; an absent callback or undefined means no phase is claimed. */
	const runPhase = run ? env.activePhase?.() : undefined;
	const agents = env.agents?.() ?? [];
	// The preflight report needs the host's own reads (modes, isolation, credentials); a host that cannot give them shows none.
	const host = opts.user ? env.preflightHost?.() : undefined;
	const preflight = host ? await gatherPreflight(state, host, settings ? { explicit: settings } : {}) : undefined;
	const newerVersion = opts.user ? env.newerVersion?.() : undefined;
	const autoModeProblem = autoChoice === "on" && isApproved(state) ? env.autoModeProblem?.() : undefined;
	return {
		config: state.config,
		approval: state.approval,
		// An unset choice is off: an existing approved team gets no retroactive consent from this status.
		...(autoChoice !== undefined ? { autoDelegation: autoChoice === "on" ? (isApproved(state) && autoModeProblem === undefined ? "on" : "blocked") : "off" } : {}),
		...(autoModeProblem !== undefined ? { autoModeProblem } : {}),
		// The status never says where the project is.
		shadows: state.shadows.map(shadow => (shadow.scope === "project" ? { ...shadow, path: relative(root, shadow.path) } : shadow)),
		...(usage.status === "ok" ? { dataAsOf: usage.dataAsOf } : {}),
		...(storage ? { storage: formatStorage(storage, config?.cleanup === true), storageDetail: storageDetailLines(storage, config?.cleanup === true) } : {}),
		...(quota ? { quota } : {}),
		...(run ? { run } : {}),
		...(runPhase ? { runPhase } : {}),
		...(runRound !== undefined ? { runRound } : {}),
		...(setAside !== undefined ? { setAside } : {}),
		...(settling !== undefined ? { settling } : {}),
		...(reviewNeeded !== undefined ? { reviewNeeded } : {}),
		...(last ? { lastRun: last } : {}),
		...(trials.length ? { trials } : {}),
		...(quotaMarks.length ? { quotaMarks } : {}),
		...(agents.length ? { agents } : {}),
		...(preflight ? { preflight } : {}),
		...(newerVersion ? { newerVersion } : {}),
	};
}

/**
 * The status as text from one project read. `info` collects TUI semantic spans. The model can read the bounded final
 * handoff on explicit status only for this session and target; an unrelated active run does not get that handoff.
 * The full user report names the target this session's approval covers, and `/storm reconcile` in its overview only
 * when the host's guarded probe affirms a fence that command could release.
 */
async function statusMarkdown(env: FlowEnv, opts: { quota: boolean }, info?: InfoLine[]): Promise<string> {
	const state = await loadProjectState(env);
	// The reconcile pointer is the user's alone, and only on the host's affirmation: absent, failed or negative is none.
	const probe = opts.quota ? env.integrationRecoveryAvailable : undefined;
	const [view, recovery] = await Promise.all([
		statusView(env, state, { quota: opts.quota, user: opts.quota, storage: opts.quota }),
		probe === undefined ? false : probe().then(ok => ok === true, () => false),
	]);
	if (!opts.quota) {
		const last = view.lastRun;
		if (
			last !== undefined &&
			(view.run === undefined || (view.run.followUpOf ?? view.run.resumeOf) === last.runId) &&
			(await trustedResume(state.sessionDir, state.repo, last))
		) {
			view.lastHandoff = closeoutHandoff(last);
		}
		// A fact for the model status: whether the director can continue an interrupted run (automatic delegation) or
		// the user does, and that a plan opens a new one. With no active run and a start available (the menu's, or the
		// director's under automatic delegation), the same candidate the `/storm` menu would offer.
		if (view.run === undefined && (env.startRun !== undefined || env.autoEnabled !== undefined)) {
			const resumable = await findResumeCandidate(state.sessionDir, { repoId: state.repo.repoId, root: state.repo.root });
			if (resumable !== undefined) {
				view.resumableRunId = resumable.runId;
				view.resumableEnded = stopWords(resumable.endReason);
				view.directorMayContinue = env.autoEnabled?.() === true;
			}
		}
	}
	const body = renderStatus(view, env.now(), opts.quota ? "user" : "model", info, undefined, recovery);
	return opts.quota ? `${body}\n\n### 적용 범위\n- ${targetScopeLine(state.repo.root)}` : body;
}

/**
 * The status as text. `quota: true` is the user's full report (`/storm status`): every section, quota included, with
 * the commands that fix what it points out. `quota: false` is the storm tool's: the same facts for the model, with no
 * extra CLI call, no advice to act on and no file paths.
 */
export async function statusText(env: FlowEnv, opts: { quota: boolean }): Promise<string> {
	return statusMarkdown(env, opts);
}

/** The full status's one action; the report port leads it with its own key (`a 결과 조정`). */
const ADJUST_ACTION = "결과 조정";

/**
 * `/storm status`: the whole status to read and close; opening, scrolling and closing it never change anything.
 * While the live run offers result adjustments and the host can draw a report action, the same report offers
 * `a 결과 조정`: only that explicit key opens the chooser (Esc, Enter or closing adjusts nothing), and an offer that
 * changed while the report was open is refused instead of being read off what replaced it. No offer, or no host that
 * can take the key (RPC, print), is the plain report with no adjustment guide.
 */
export async function statusFlow(env: FlowEnv, ui: UiPort): Promise<void> {
	const info: InfoLine[] = [];
	const markdown = await statusMarkdown(env, { quota: true }, info);
	const reportAction = ui.reportAction?.bind(ui);
	const adjustment = env.resultAdjustment;
	const menu = reportAction && adjustment ? offeredAdjustments(adjustment) : undefined;
	if (reportAction === undefined || adjustment === undefined || menu === undefined) {
		await ui.report("Storm 현황", markdown, info);
		return;
	}
	if (!(await reportAction("Storm 현황", markdown, info, ADJUST_ACTION))) return;
	if (stopIfStale(env, ui)) return;
	if (!sameAdjustMenu(menu, offeredAdjustments(adjustment))) {
		ui.notify(ADJUST_STALE, "warning");
		return;
	}
	await adjustResultsFlow(env, ui, adjustment, menu);
}

/** The live run's offer when it has at least one choice; nothing to pick is no offer. */
function offeredAdjustments(adjustment: NonNullable<FlowEnv["resultAdjustment"]>): AdjustMenu | undefined {
	const menu = adjustment.menu();
	return menu !== undefined && menu.choices.length > 0 ? menu : undefined;
}

/** The same run at the same plan revision offering the same choices: what the user read is still what can be picked. */
function sameAdjustMenu(shown: AdjustMenu, now: AdjustMenu | undefined): boolean {
	return (
		now !== undefined &&
		now.runId === shown.runId &&
		now.planRevision === shown.planRevision &&
		now.choices.length === shown.choices.length &&
		shown.choices.every(choice => now.choices.some(offered => sameAdjustChoice(offered, choice)))
	);
}

const ADJUST_STALE = "현황을 보는 사이 실행이나 조정할 수 있는 결과가 바뀌어 아무것도 조정하지 않았습니다. /storm status 에서 다시 확인하세요.";
const NOT_ADJUSTED = "결과를 조정하지 않았습니다.";
/** The action word each row leads with; the result's own name follows it. */
const ADJUST_VERB: Record<AdjustMenuChoice["kind"], string> = { exclude: "제외", retry: "다시 시도" };
/** What each action does and does not do, for the chooser and the exclusion's confirmation. */
const ADJUST_EFFECT: Record<AdjustMenuChoice["kind"], string> = {
	exclude: "제외: 아직 손대지 않은 그 결과를 이 실행이 채울 목표에서 뺍니다. 워커를 멈추거나 쓴 내용을 되돌리지 않고, 다른 레인의 증거도 지우지 않습니다.",
	retry: "다시 시도: 호스트가 끝냈지만 채우지 못한 그 결과를 같은 경로로 한 번 더 시도하게 합니다. 받아들인 결과·승인·예산은 건드리지 않습니다.",
};
/** The exclusion's own consent option. */
const EXCLUDE_CONFIRM = "결과 제외";
const ADJUST_CLOSE = "close";

/** A result as the user knows it: its stored name, else its lane's; never an id to type. */
function resultName(choice: AdjustMenuChoice): string {
	const label = safeLabel(choice.label);
	if (label !== "") return visible(label);
	const lane = safeLabel(choice.laneName);
	return lane === "" ? "이름 없는 결과" : `${visible(lane)} 레인 결과`;
}

/**
 * One row per offered choice: the action and the result's name, its lane beside it. Rows that would read the same carry
 * the lane on the label itself, since a host without row descriptions shows only labels; values are positions in `choices`.
 */
function adjustRows(choices: readonly AdjustMenuChoice[]): UiChoiceRow[] {
	const plain = choices.map(choice => `${ADJUST_VERB[choice.kind]} · ${resultName(choice)}`);
	const used = new Set<string>();
	return choices.map((choice, index) => {
		const base = plain[index]!;
		const lane = visible(safeLabel(choice.laneName));
		const shared = lane !== "" && plain.filter(text => text === base).length > 1;
		const named = shared ? `${base} (레인 ${lane})` : base;
		let label = named;
		for (let n = 2; used.has(label); n++) label = `${named} (${n})`;
		used.add(label);
		return { value: String(index), label, ...(!shared && lane !== "" ? { description: `레인 ${lane}` } : {}) };
	});
}

/**
 * The result adjustment chooser, reached only by the full status's explicit `a`: the offered choices by action, name
 * and lane, never an id to type. An exclusion asks once more. The pick goes through the one guarded adapter, which
 * refuses a run, plan revision or attempt that changed since the menu was read, and its outcome is said as the exact
 * `/storm adjust` says it.
 */
async function adjustResultsFlow(env: FlowEnv, ui: UiPort, adjustment: NonNullable<FlowEnv["resultAdjustment"]>, menu: AdjustMenu): Promise<void> {
	const rows = adjustRows(menu.choices);
	const kinds = (["exclude", "retry"] as const).filter(kind => menu.choices.some(choice => choice.kind === kind));
	const picked = await selectChoiceRow(ui, "조정할 결과를 고르세요", [...rows, { value: ADJUST_CLOSE, label: MENU.close }], {
		title: `${STORM_MARK} · 결과 조정`,
		markdown: [...kinds.map(kind => `- ${ADJUST_EFFECT[kind]}`), ...(kinds.includes("exclude") ? ["- 제외는 고른 뒤 한 번 더 확인합니다."] : [])].join("\n"),
	});
	if (stopIfStale(env, ui)) return;
	const index = rows.findIndex(row => row.value === picked);
	const choice = index < 0 ? undefined : menu.choices[index];
	if (choice === undefined) {
		ui.notify(NOT_ADJUSTED);
		return;
	}
	if (choice.kind === "exclude") {
		const lane = visible(safeLabel(choice.laneName));
		const answer = await ui.select("이 결과를 이 실행에서 제외할까요?", [EXCLUDE_CONFIRM, CANCEL], {
			title: "결과 제외",
			markdown: [`- 결과: ${resultName(choice)}`, ...(lane !== "" ? [`- 레인: ${lane}`] : []), "", ADJUST_EFFECT.exclude].join("\n"),
			consent: [EXCLUDE_CONFIRM],
		});
		if (stopIfStale(env, ui)) return;
		if (answer !== EXCLUDE_CONFIRM) {
			ui.notify(NOT_ADJUSTED);
			return;
		}
	}
	const outcome = await adjustment.apply(menu, choice);
	ui.notify(outcome.ok ? outcome.text : `Storm 실행 조정을 적용하지 않았습니다: ${outcome.reason}`, outcome.ok ? "info" : "warning");
}

/** The subagents of this session with their context and follow-up state. */
export async function agentsFlow(env: FlowEnv, ui: UiPort): Promise<void> {
	const info: InfoLine[] = [];
	const now = env.now();
	const run = env.activeRun?.();
	const lanes = run === undefined ? undefined : env.activeLanes?.(run.runId);
	const markdown = renderAgentReport(
		agentRows(env.agents?.() ?? []), now, info, env.hasHub === true,
		run && lanes ? { runId: run.runId, lanes } : undefined,
	);
	await ui.report("서브에이전트", markdown, info);
}

/** Read-only model check without the LLM: newer or better-ranked models than the team's current ones. */
export async function modelsFlow(env: FlowEnv, ui: UiPort): Promise<void> {
	const state = await loadProjectState(env);
	const ctx = await prepareAnalysis(env, ui);
	const info: InfoLine[] = [];
	const markdown = renderModelCheck(ctx, state.config.status === "ok" ? state.config.config : undefined, info);
	await ui.report("Storm 모델 점검", markdown, info);
}

const TRIAL = { adopt: "후보로 교체", keep: "지금 모델 유지", later: "나중에" } as const;

/**
 * Ended trials, one dialog each with the measured comparison in view. Keeping the current model only removes the
 * trial, so it saves at once; adopting the candidate puts a new primary model in the team and goes through the
 * approval dialog. Returns true when the config changed.
 */
async function offerTrialDecisions(env: FlowEnv, ui: UiPort, state: OkState, trials: readonly TrialView[]): Promise<boolean> {
	if (stopIfStale(env, ui)) return false;
	const config = state.config.config;
	for (const view of trials) {
		if (view.phase !== "ended" || !config.roles[view.trial.role]) continue;
		const { trial } = view;
		const choice = await ui.select(`시험 사용이 끝났습니다: ${roleTitle(trial.role)} 역할 · ${trial.model}`, [TRIAL.adopt, TRIAL.keep, TRIAL.later], {
			title: "시험 사용 결과",
			consent: [TRIAL.adopt, TRIAL.keep],
			markdown: renderTrial(view),
		});
		if (stopIfStale(env, ui)) return false;
		if (choice !== TRIAL.adopt && choice !== TRIAL.keep) continue;
		const built = buildTrialEnd(config, trial, choice === TRIAL.adopt);
		if ("error" in built) continue;
		if (choice === TRIAL.keep) {
			if (stopIfStale(env, ui)) return false;
			if (ownerMoved(state, await loadProjectState(env))) {
				ui.notify(MOVED, "warning");
				return false;
			}
			// No new model enters the team and the shadows are the approved ones, so there is nothing more to show.
			// A save without the scope line: a TUI session rewrites the repository's team record as a suggestion only.
			const hash = await saveOwned(env, ui, state, built.config, { shadowedAgents: state.shadows }, {
				...(env.tui === true ? { carry: false } : {}),
				warn: message => ui.notify(message, "warning"),
			});
			if (hash === undefined) return false;
			ui.notify(`${built.summary}. 저장했습니다(${shortHash(hash)}).`);
			return true;
		}
		const ctx = await prepareAnalysis(env, ui);
		const decision = await decideOwned(env, ui, state, { kind: "reselect", summary: built.summary, config: built.config }, {
			warnings: modelWarnings(built.config, ctx),
			context: targetScopeLine(state.repo.root),
		});
		if (!decision) return false;
		if (decision.outcome === "approved") ui.notify(`${built.summary}. 승인하고 저장했습니다(${shortHash(decision.hash)}).`);
		else ui.notify(decision.outcome === "rejected" ? decision.reason : "바꾸지 않았습니다. 시험 사용 결과는 다음 /storm 에서 다시 묻습니다.");
		return decision.outcome === "approved";
	}
	return false;
}

/** An approved config as it was stored, when its snapshot is still there, intact and valid today. */
async function approvedSnapshot(state: ProjectState, hash: string): Promise<StormConfig | undefined> {
	const config = validateConfig(await state.store.snapshot(hash)).config;
	return config && configHash(config) === hash ? config : undefined;
}

/**
 * Earlier approvals that can still be restored, newest first, without the current config. A record that does not cover
 * today's shadowing definitions is left out: restoring its config would leave the team unapproved.
 */
async function rollbackOptions(state: ProjectState): Promise<RollbackOption[]> {
	const currentHash = state.config.status === "ok" ? state.config.hash : null;
	const options: RollbackOption[] = [];
	for (const record of await state.store.list()) {
		if (record.configHash === currentHash) continue;
		if (unapprovedShadows(record, state.shadows).length > 0) continue;
		const config = await approvedSnapshot(state, record.configHash);
		if (config) {
			// A carried approval is shown, and written back, with the time the user approved it, not the time it entered.
			options.push({
				hash: record.configHash,
				approvedAt: record.carriedFrom?.approvedAt ?? record.approvedAt,
				config,
				...(record.carryShown ? { carryShown: true } : {}),
			});
		}
	}
	return options;
}

/** Puts an earlier approved config back. Its approval record is still there, so nothing new is approved. */
async function rollbackFlow(env: FlowEnv, ui: UiPort, state: ProjectState, options: readonly RollbackOption[]): Promise<void> {
	if (stopIfStale(env, ui)) return;
	const current = state.config.status === "ok" ? state.config.config : undefined;
	const option = await runRollback(ui, {
		options,
		...(current ? { current } : {}),
		scope: targetScopeLine(state.repo.root),
		stillOwner: env.stillOwner,
	});
	if (stopIfStale(env, ui)) return;
	if (!option) {
		ui.notify("되돌리지 않았습니다.");
		return;
	}
	if (stopIfStale(env, ui)) return;
	if (ownerMoved(state, await loadProjectState(env))) {
		ui.notify(MOVED, "warning");
		return;
	}
	try {
		await assertSessionStoreSafe(state.sessionDir, state.repo.root);
	} catch (error) {
		ui.notify(`되돌리지 않았습니다: ${error instanceof Error ? error.message : String(error)}`, "warning");
		return;
	}
	if (stopIfStale(env, ui)) return;
	await writeConfig(state.sessionDir, option.config);
	// The repository's record is the team now in force, not the one the user backed out of. A record whose approval
	// showed the scope line may be carried; one without it (0.36's included) stays a suggestion, and a non-TUI session
	// writes nothing. The shadowing definitions are today's: `rollbackOptions` only offers records that cover them.
	if (env.tui === true) {
		await writeCarryTeam(
			{
				agentDir: env.agentDir,
				repo: state.repo,
				target: state.repo.root,
				targetKey: state.store.targetKey,
				config: option.config,
				configHash: option.hash,
				shadowedAgents: state.shadows,
				carry: option.carryShown === true,
				approvedAt: option.approvedAt,
			},
			{ warn: message => ui.notify(message, "warning") },
		);
	}
	ui.notify(`이전에 승인한 팀 설정으로 되돌렸습니다(${shortHash(option.hash)}).`);
}

const MENU = {
	stop: "지금 실행 끝내기",
	resume: "끝나지 않은 실행 이어 가기",
	status: "전체 현황",
	agents: "워커 찾기",
	view: "실행 중 화면",
	auto: "자동 위임",
	settings: "설정",
	setup: "팀 다시 설정",
	models: "모델 점검",
	rollback: "이전 승인으로 되돌리기",
	reset: "초기화",
	close: "닫기",
} as const;

/**
 * The hub's and its 설정 panel's actions, stable across label and description changes. A row's value is dispatched
 * here; its label and description only say what the row does and show the state it acts on.
 */
const HUB = {
	stop: "stop",
	resume: "resume",
	status: "status",
	agents: "agents",
	approveStop: "approve-stop",
	view: "view",
	auto: "auto",
	settings: "settings",
	editModels: "edit-models",
	advanced: "advanced",
	models: "models",
	setup: "setup",
	rollback: "rollback",
	reset: "reset",
	close: "close",
} as const;

/** The automatic-delegation row's description: the saved choice and whether it can run now. It never toggles. */
function autoRowText(view: StatusView): string {
	if (view.autoDelegation === "on") return "켜짐";
	if (view.autoDelegation !== "blocked") return "꺼짐";
	return view.autoModeProblem === undefined ? "켜짐 · 팀 승인 대기" : "켜짐 · 실행 차단";
}

const RESUME_BUSY = "메뉴를 연 사이 Storm 실행이 시작되어 이어 가지 않았습니다. 실행이 끝난 뒤 /storm 에서 다시 확인하세요.";

/**
 * Use keyed rows on the native UI and map the simple selector's labels on ports without that surface.
 */
async function selectChoiceRow(
	ui: UiPort,
	title: string,
	rows: readonly UiChoiceRow[],
	context?: Omit<UiContext, "consent">,
): Promise<string | undefined> {
	if (ui.selectRows) return ui.selectRows(title, rows, context);
	const chosen = await ui.select(title, rows.map(row => row.label), context);
	return rows.find(row => row.label === chosen)?.value;
}

/**
 * The hub's status projection. When the resume candidate is also the latest finished run, its last-run line is
 * dropped here: the resume row already describes that one run, and the panel must not repeat it.
 */
function hubStatusView(view: StatusView, resume: RunRecord | undefined): StatusView {
	const { lastRun, ...rest } = view;
	return lastRun !== undefined && resume !== undefined && lastRun.runId === resume.runId ? rest : view;
}

/** This session's config does not validate: every error in view, and the ways out. Setup starts only when picked. */
async function invalidFlow(env: FlowEnv, ui: UiPort, state: ProjectState, errors: readonly string[]): Promise<void> {
	const rollbacks = await rollbackOptions(state);
	if (stopIfStale(env, ui)) return;
	// The errors quote the file (keys, values), so each one is shown as a single line.
	const markdown = [
		...errors.map(error => `- ${visible(error)}`),
		"",
		`이 오류가 있는 동안 Storm 스폰은 막힙니다. \`/storm\`에서 팀을 새로 설정하거나 이전 승인으로 되돌리세요. 예전 작업 트리의 \`.omp/storm/\`은 읽지도 고치지도 않습니다.`,
	].join("\n");
	const choice = await ui.select("이 세션의 팀 설정에 오류가 있습니다", [...(rollbacks.length ? [MENU.rollback] : []), MENU.setup, CANCEL], {
		title: `${STORM_MARK} · 팀 설정 오류`,
		markdown,
	});
	if (stopIfStale(env, ui)) return;
	if (choice === MENU.rollback) await rollbackFlow(env, ui, state, rollbacks);
	else if (choice === MENU.setup) await setupFlow(env, ui);
	else ui.notify("바뀐 것이 없습니다. 팀 설정 오류가 있는 동안 Storm 스폰은 막힙니다.");
}

/**
 * A valid team this session holds no approval for at the current target: the target changed, the session config
 * changed without an approval, or the approval was cleared. The dialog shows everything "승인" covers, against the
 * latest approval for this target.
 */
async function unapprovedFlow(env: FlowEnv, ui: UiPort, state: OkState): Promise<void> {
	const { config, hash, warnings } = state.config;
	// A definition nobody can attest cannot be approved on this route either: say why once, offer nothing.
	const unattested = unattestedRefusal(state.shadows);
	if (unattested !== undefined) {
		ui.notify(unattested, "warning");
		return;
	}
	const [records, rollbacks, ctx, firstApproval] = await Promise.all([state.store.list(), rollbackOptions(state), prepareAnalysis(env, ui), firstApprovalFacts(env, state)]);
	if (stopIfStale(env, ui)) return;
	// A snapshot that no longer validates is not diffed against: the whole team is shown instead.
	const previous = records[0] ? await approvedSnapshot(state, records[0].configHash) : undefined;
	const carry = await carryFor(env, state, config, firstApproval.first ? firstApproval.auto : undefined);
	const shown = carryLineShown(carry);
	const info: InfoLine[] = [];
	const markdown = renderApproval(undefined, previous, config, {
		context: [...(firstApproval.first && !shown ? [autoDisclosure(firstApproval.auto)] : []), targetScopeLine(state.repo.root)].join("\n\n"),
		warnings: [...warnings, ...modelWarnings(config, ctx)],
		shadows: state.shadows,
		...(await preflightContext(env, state, config)),
		...(carry ? { carry: carry.scope, ...(carry.first ? { carryFirst: carry.first } : {}) } : {}),
	}, info);
	const choice = await ui.select("이 팀 설정을 승인할까요?", [APPROVE, ...(rollbacks.length ? [MENU.rollback] : []), MENU.setup, CANCEL], {
		title: `승인할 팀 설정 · ${shortHash(hash)}`,
		consent: [APPROVE],
		markdown,
		info,
	});
	if (stopIfStale(env, ui)) return;
	if (choice === MENU.rollback) return rollbackFlow(env, ui, state, rollbacks);
	if (choice === MENU.setup) return setupFlow(env, ui);
	if (choice !== APPROVE) {
		ui.notify("승인하지 않았습니다. Storm 스폰은 계속 막힙니다.");
		return;
	}
	// The live owner is checked before the captured env is reloaded; the reload alone would still return A.
	if (stopIfStale(env, ui)) return;
	if (ownerMoved(state, await loadProjectState(env))) {
		ui.notify("승인하는 사이 세션·작업 대상·팀 설정이나 가림 정의가 바뀌어 승인하지 않았습니다. /storm 으로 다시 확인하세요.", "warning");
		return;
	}
	if (stopIfStale(env, ui)) return;
	// The session's file is approved as it is; Storm does not rewrite it. The auto choice is initialized only after this succeeds.
	try {
		await assertSessionStoreSafe(state.sessionDir, state.repo.root);
	} catch (error) {
		ui.notify(`승인하지 않았습니다: ${error instanceof Error ? error.message : String(error)}`, "warning");
		return;
	}
	if (stopIfStale(env, ui)) return;
	try {
		await state.store.approve(
			{ configHash: hash, config, scope: { shadowedAgents: state.shadows } },
			{
				beforePublish: () => {
					if (!env.stillOwner()) throw new StaleOwnerError();
				},
				...(carry?.write !== undefined ? { carry: carry.write } : {}),
				warn: message => ui.notify(message, "warning"),
			},
		);
	} catch (error) {
		if (!(error instanceof StaleOwnerError)) throw error;
		ui.notify(STALE_ACTION, "warning");
		return;
	}
	ui.notify(`승인했습니다(${shortHash(hash)}).`);
	await activateAutoAfterApproval(env, state, ui, firstApproval, shown);
}

/** The last-team approval's summary and its extra choice, which leaves for the recommendation; tests pick the same labels. */
export const LAST_TEAM = { summary: "지난번 팀", recommend: "Storm 추천 팀 보기" } as const;

/** The roles of a team on one line: each role's models (and effort), or that the team does not use it. */
function teamSummaryLine(config: StormConfig): string {
	const roles = Object.entries(config.roles).map(([id, role]) => `${roleTitle(id)} ${role.models.join(", ")}${role.effort ? `(${role.effort})` : ""}`);
	for (const id of config.disabledRoles ?? []) roles.push(`${roleTitle(id)} 사용 안 함`);
	return `역할별 모델: ${roles.join(" · ")}`;
}

/**
 * A session without a team config. In a TUI session the repository's carry record decides: a record that passes every
 * check enters the session right here (`adoptCarry`, no window) and is announced; a record that is sound but fails a
 * carry condition opens the ordinary approval dialog with its team. Without a usable record the older `last-team`
 * suggestion is offered the same way, and then Storm's recommendation. A suggestion is not consent: only "승인"
 * approves it for this session. True only when the record entered this session, so the caller can go on with what the
 * command was for; a suggestion or a recommendation ends here and said what it came for.
 */
async function lastTeamFlow(env: FlowEnv, ui: UiPort, state: ProjectState): Promise<boolean> {
	// RPC, print and ACP neither carry nor read the record: they start without a team as before.
	const decision: CarryDecision =
		env.tui === true
			? await readCarry({
					agentDir: env.agentDir,
					repo: state.repo,
					target: state.repo.root,
					shadows: state.shadows,
					...(env.carryAuth ? { credentials: env.carryAuth } : {}),
					now: env.now(),
				}).catch((): CarryDecision => ({ outcome: "none" }))
			: { outcome: "none" };
	if (stopIfStale(env, ui)) return false;
	// A session the user reset in this process is offered the team again, never handed it.
	if (decision.outcome === "import" && !carrySuppressed(env.agentDir, env.sessionId)) {
		try {
			const adopted = await adoptCarry(state.store, decision, {
				beforePublish: () => {
					if (!env.stillOwner()) throw new StaleOwnerError();
				},
				now: new Date(env.now()),
			});
			// Undefined: a config appeared, or the record changed, since this flow read the state. The next /storm
			// shows that one; this moment passes quietly.
			if (adopted !== undefined) ui.notify(carryNotice(adopted, decision.unauthenticated));
			return adopted !== undefined;
		} catch (error) {
			if (error instanceof StaleOwnerError) {
				ui.notify(STALE_ACTION, "warning");
				return false;
			}
			// The store refused the write; the team is still worth its approval dialog.
		}
	}
	if (decision.outcome !== "none") {
		await suggestTeam(env, ui, state, { config: decision.config, approvedAt: decision.approvedAt, where: "이 저장소에서" });
		return false;
	}
	const saved = await loadLastTeam(env.agentDir, state.store.targetKey).catch(() => undefined);
	if (saved === undefined) {
		await setupFlow(env, ui);
		return false;
	}
	await suggestTeam(env, ui, state, { config: saved.config, approvedAt: saved.savedAt, where: "이 작업 대상에서" });
	return false;
}

/**
 * `/storm <request>` in a session with no team: the repository's approved team is carried in, or the suggestion or
 * setup dialog asks for one, and nothing else opens. True when the session now has an approved team.
 */
export async function teamlessFlow(env: FlowEnv, ui: UiPort): Promise<boolean> {
	const state = await loadProjectState(env);
	if (stopIfStale(env, ui)) return false;
	if (state.config.status !== "missing") return state.config.status === "ok" && isApproved(state);
	await lastTeamFlow(env, ui, state);
	if (stopIfStale(env, ui)) return false;
	const after = await loadProjectState(env);
	return after.config.status === "ok" && isApproved(after);
}

/**
 * One approval dialog for a team approved here before (the carry record's, or the older last-team file's): when it
 * was approved, its models per role, and the scope line its config earns. Models that do not authenticate now are a
 * warning, and 「Storm 추천 팀 보기」 leaves for the recommendation.
 */
async function suggestTeam(
	env: FlowEnv,
	ui: UiPort,
	state: ProjectState,
	saved: { config: StormConfig; approvedAt: string; where: string },
): Promise<void> {
	const selectors = teamSelectors(saved.config);
	const probe = await env.preflightHost?.().credentials(selectors).catch(() => undefined);
	if (stopIfStale(env, ui)) return;
	// A lookup that only answered late is not a lost login: it is not named as one here.
	const missing = probe === undefined ? [] : selectors.filter(selector => !probe.ok.has(selector.toLowerCase()) && !probe.slow.has(selector.toLowerCase()));
	const missingLine = `지금 인증되지 않는 모델: ${missing.join(", ")}. 그 모델은 빼고 실행하고, 한 역할의 모델이 모두 인증되지 않으면 그 역할의 워커는 시작하지 않습니다. 「Storm 추천 팀 보기」로 지금 쓸 수 있는 모델의 추천 팀을 볼 수 있습니다.`;
	const firstApproval = await firstApprovalFacts(env, state);
	const carry = await carryFor(env, state, saved.config, firstApproval.first ? firstApproval.auto : undefined);
	const shown = carryLineShown(carry);
	const lastTeam = [
		`${saved.where} 지난번에 승인한 팀입니다(승인 시각 ${isoText(saved.approvedAt)}). 추천일 뿐이라 승인하면 이 세션에 새로 승인합니다.`,
		teamSummaryLine(saved.config),
	].join("\n");
	const decision = await decideOwned(env, ui, state, { kind: "setup", summary: LAST_TEAM.summary, config: saved.config }, {
		context: [...(firstApproval.first && !shown ? [autoDisclosure(firstApproval.auto)] : []), targetScopeLine(state.repo.root), lastTeam].join("\n\n"),
		...(missing.length > 0 ? { warnings: [missingLine] } : {}),
		extraOptions: [LAST_TEAM.recommend],
		...(carry ? { carry } : {}),
	});
	if (!decision) return;
	if (decision.outcome === "extra") {
		if (decision.extra === LAST_TEAM.recommend) await setupFlow(env, ui);
		return;
	}
	notifySetup(ui, decision);
	if (decision.outcome === "approved") await activateAutoAfterApproval(env, state, ui, firstApproval, shown);
}

/**
 * Bare `/storm`: sets up this session without a config, shows the errors of an invalid one, asks for approval while
 * something is unapproved for the current target, and otherwise opens the menu with the status in view. The menu leads
 * with what the present state needs: idle, a trusted resume first; during a run, the full status and the worker
 * finder, with a model stop's approval beside them. The lane view and automatic delegation switches follow, and 설정
 * holds what changes the team or this session's data. Returns true when the user reset this session's Storm data.
 */
export async function hubFlow(env: FlowEnv, ui: UiPort): Promise<boolean> {
	let state = await loadProjectState(env);
	if (stopIfStale(env, ui)) return false;
	if (state.config.status === "missing") {
		// A carried team is this session's team from here on: the command goes on to what it was for (the hub, and
		// for `/storm <request>` the request that led here) instead of ending on the notice. Anything else ends here.
		if (!(await lastTeamFlow(env, ui, state))) return false;
		state = await loadProjectState(env);
		if (stopIfStale(env, ui)) return false;
		if (state.config.status === "missing") return false;
	}
	if (state.config.status === "invalid") {
		await invalidFlow(env, ui, state, state.config.errors);
		return false;
	}
	if (!isApproved(state)) {
		await unapprovedFlow(env, ui, state as OkState);
		return false;
	}
	let trials: TrialView[] | undefined = await trialViews(env, state.sessionDir, state.config.config, env.now());
	if (await offerTrialDecisions(env, ui, state as OkState, trials)) {
		// The panel must show the config as it is now.
		state = await loadProjectState(env);
		trials = undefined;
	}
	// The trial dialog may already have reported a switch; never build or act on its menu afterwards.
	if (!env.stillOwner()) return false;
	const [view, rollbacks, candidate, modelStop] = await Promise.all([
		statusView(env, state, { quota: false, user: true, ...(trials ? { trials } : {}) }),
		rollbackOptions(state),
		// A run in progress cannot be resumed: the row would only lead to a refusal.
		env.startRun && env.activeRun?.() === undefined ? findResumeCandidate(state.sessionDir, { repoId: state.repo.repoId, root: state.repo.root }) : undefined,
		// A worker the model check stopped ran on what its role does not approve; offer exactly that, through the approval.
		ui.pickModel && state.config.status === "ok" ? newestModelStop(state.sessionDir, state.config.config).catch(() => undefined) : undefined,
	]);
	if (stopIfStale(env, ui)) return false;
	// Read again after the awaits: a run that started meanwhile makes the menu a busy one and its resume candidate stale.
	const open = env.activeRun?.();
	const busy = open !== undefined;
	const resume = busy ? undefined : candidate;
	const adjustable = ui.reportAction !== undefined && env.resultAdjustment !== undefined && offeredAdjustments(env.resultAdjustment) !== undefined;
	const rows: UiChoiceRow[] = [];
	// An open run is ended here before anything else, and the row says whether it is waiting for the user (9.1절).
	if (open !== undefined && env.stopRun) {
		rows.push({
			value: HUB.stop,
			label: MENU.stop,
			description: `실행(${visible(open.runId)}) · ${open.waiting === undefined ? "진행 중" : "지시 대기"}`,
		});
	}
	// The trusted candidate from the same read as the panel decides whether a resume row exists at all.
	if (resume) rows.push({ value: HUB.resume, label: MENU.resume, description: resumeRunLine(resume).replace(/^- /, "") });
	rows.push({ value: HUB.status, label: MENU.status, description: "/storm status" });
	// The status view already read this session's agents; do not query the same trusted list again. `/hub` is named
	// only where this host has omp's hub.
	if (busy || view.agents?.length) {
		rows.push({ value: HUB.agents, label: MENU.agents, description: env.hasHub === true ? "레인·별칭 ↔ /hub 이름" : "레인·별칭 ↔ 워커 이름" });
	}
	if (modelStop) rows.push({ value: HUB.approveStop, label: modelStopLabel(modelStop), description: "승인 밖 모델로 워커가 멈췄습니다" });
	if (env.view) rows.push({ value: HUB.view, label: MENU.view, description: viewModeLabel(env.view.mode()) });
	rows.push({ value: HUB.auto, label: MENU.auto, description: autoRowText(view) });
	rows.push({
		value: HUB.settings,
		label: MENU.settings,
		description: ["모델", "팀", ...(rollbacks.length ? ["되돌리기"] : []), ...(busy ? [] : ["초기화"])].join(" · "),
	});
	rows.push({ value: HUB.close, label: MENU.close });
	const info: InfoLine[] = [];
	const brief = renderStatusBrief(hubStatusView(view, resume), env.now(), info, resume !== undefined, undefined, adjustable);
	const choice = await selectChoiceRow(ui, "Storm 메뉴", rows, {
		title: "Storm 현황",
		markdown: [brief, `- ${targetScopeLine(state.repo.root)}`].join("\n\n"),
		...(info.length ? { info } : {}),
	});
	if (stopIfStale(env, ui)) return false;
	if (choice === HUB.stop && env.stopRun) await env.stopRun();
	else if (choice === HUB.resume && resume) {
		if (env.activeRun?.() !== undefined) ui.notify(RESUME_BUSY, "warning");
		else await startResume(env, ui, resume);
	} else if (choice === HUB.status) await statusFlow(env, ui);
	else if (choice === HUB.agents) await agentsFlow(env, ui);
	else if (choice === HUB.approveStop && modelStop) {
		const approved = await editModelSlots(env, ui, (state as OkState).config.config, { state, summary: modelStopLabel(modelStop), context: targetScopeLine(state.repo.root), prefill: modelStop });
		// Only when what was approved really covers the stop (the user may have picked another model in the picker).
		const now = approved ? await loadProjectState(env).catch(() => undefined) : undefined;
		if (now?.config.status === "ok" && isApproved(now) && !stillRefused(modelStop, now.config.config)) {
			const told = modelStopApproved(modelStop);
			ui.notify(told.user);
			if (modelStop.live) noteRunNotice(modelStop.runId, told.director);
		}
	} else if (choice === HUB.view) await viewFlow(env, ui);
	else if (choice === HUB.auto) await autoDelegationFlow(env, ui);
	else if (choice === HUB.settings) return settingsFlow(env, ui, state as OkState, rollbacks);
	return false;
}

/**
 * The hub's 설정 panel: model edit, model check, team setup, rollback and reset. Each row opens its own dialog with its
 * own consent (the approval, the rollback confirmation, the exact "초기화"); the panel itself approves, restores or
 * deletes nothing. Reset is not offered while a run is live, and `resetFlow` still refuses a run that starts after.
 * Returns true when the user reset this session's Storm data.
 */
async function settingsFlow(env: FlowEnv, ui: UiPort, state: OkState, rollbacks: readonly RollbackOption[]): Promise<boolean> {
	const rows: UiChoiceRow[] = [];
	rows.push({ value: HUB.editModels, label: EDIT_MODELS });
	if (ui.form) rows.push({ value: HUB.advanced, label: ADVANCED });
	rows.push({ value: HUB.models, label: MENU.models });
	rows.push({ value: HUB.setup, label: MENU.setup });
	if (rollbacks.length) rows.push({ value: HUB.rollback, label: MENU.rollback });
	if (env.activeRun?.() === undefined) rows.push({ value: HUB.reset, label: MENU.reset });
	rows.push({ value: HUB.close, label: MENU.close });
	const scope = targetScopeLine(state.repo.root);
	const choice = await selectChoiceRow(ui, "Storm 설정", rows, {
		title: `${STORM_MARK} · 설정`,
		markdown: [`- ${visible(teamSummaryLine(state.config.config))}`, `- ${scope}`].join("\n"),
	});
	if (stopIfStale(env, ui)) return false;
	// The approved team as it is, never a recommendation: the editor changes only what the user picks.
	if (choice === HUB.editModels) await editApprovedTeam(env, ui, state, scope);
	else if (choice === HUB.advanced && ui.form) await editApprovedSettings(env, ui, ui.form.bind(ui), state, scope);
	else if (choice === HUB.models) await modelsFlow(env, ui);
	else if (choice === HUB.setup) await setupFlow(env, ui);
	else if (choice === HUB.rollback) await rollbackFlow(env, ui, state, rollbacks);
	else if (choice === HUB.reset) return resetFlow(env, ui);
	return false;
}

/** 설정 → 「모델·effort 수정」: the approved team in the role editor and the approval card, with Storm's candidates. */
async function editApprovedTeam(env: FlowEnv, ui: UiPort, state: OkState, scope: string): Promise<void> {
	const ctx = await prepareAnalysis(env, ui);
	if (stopIfStale(env, ui)) return;
	const config = state.config.config;
	const tools: EditorTools = { recs: ctx.recommend(teamPriority(config)), catalog: ctx.available };
	// Straight into the role list: the approved team needs no approval until something in it changed.
	const edited = await editRoles(env, ui, config, tools);
	if (stopIfStale(env, ui)) return;
	if (!edited) {
		ui.notify("모델·effort를 바꾸지 않았습니다.");
		return;
	}
	const warnings = (draft: StormConfig) => [...modelWarnings(draft, ctx), ...fallbackWarnings(draft)];
	await approveDraft(env, ui, edited, { state, kind: "reselect", summary: EDIT_MODELS, context: scope, warnings, tools });
}

/** 설정 → 「고급 설정」: the approved team's worker ranges and run settings, then the approval card. */
async function editApprovedSettings(env: FlowEnv, ui: UiPort, form: NonNullable<UiPort["form"]>, state: OkState, scope: string): Promise<void> {
	const config = state.config.config;
	const edited = await editAdvanced(env, ui, form, config);
	if (stopIfStale(env, ui)) return;
	// Nothing changed is nothing to approve: no analysis, no second dialog.
	if (!edited || configHash(edited) === configHash(config)) {
		ui.notify("고급 설정을 바꾸지 않았습니다.");
		return;
	}
	const ctx = await prepareAnalysis(env, ui);
	if (stopIfStale(env, ui)) return;
	const tools: EditorTools = { recs: ctx.recommend(teamPriority(config)), catalog: ctx.available };
	const warnings = (draft: StormConfig) => [...modelWarnings(draft, ctx), ...fallbackWarnings(draft)];
	await approveDraft(env, ui, edited, { state, kind: "reselect", summary: ADVANCED, context: scope, warnings, tools });
}

/**
 * The one start both resume paths make: the old request through `runSpec` (its limits carried over) and the user's
 * words, when there were any, as a note for the director.
 */
async function startResume(env: FlowEnv, ui: UiPort, run: RunRecord & { request: string }, said?: string): Promise<void> {
	const spec = resumeSpec(run, said);
	if (!spec.ok) {
		ui.notify(`Storm 실행을 시작하지 못했습니다: ${spec.error}`, "warning");
		return;
	}
	const start = env.startRun;
	if (!start) return;
	if (stopIfStale(env, ui)) return;
	const started = await start(spec.spec);
	if (!started.ok) ui.notify(`Storm 실행을 시작하지 못했습니다: ${started.reason}`, "warning");
}

/**
 * `/storm …` when the classifier reads the request as continuing the run that stopped unfinished: no menu, the
 * same start the menu's first option makes. `said` is what the user typed, kept as a note beside the old request.
 */
export async function resumeFlow(env: FlowEnv, ui: UiPort, said?: string): Promise<void> {
	// A run this session has open continues from the user's next message in the conversation; resuming another one
	// here would be a second run, so this is not an error (4.11절 7번, 9.1절).
	const open = env.activeRun?.();
	if (open !== undefined) {
		ui.notify(`열려 있는 실행(${visible(open.runId)})이 지시를 기다립니다. 대화창에 말하면 이어집니다.`);
		return;
	}
	const state = await loadProjectState(env);
	const resume = await findResumeCandidate(state.sessionDir, { repoId: state.repo.repoId, root: state.repo.root });
	if (!resume) {
		ui.notify("이어 갈 실행이 없습니다.");
		return;
	}
	if (!env.startRun) return;
	if (stopIfStale(env, ui)) return;
	await startResume(env, ui, resume, said);
}

async function pathExists(file: string): Promise<boolean> {
	try {
		await stat(file);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

async function countJson(dir: string): Promise<number> {
	try {
		return (await readdir(dir)).filter(name => name.endsWith(".json")).length;
	} catch {
		return 0;
	}
}

/** Whether a directory exists and holds at least one entry; absence is not an error. */
async function hasEntries(dir: string): Promise<boolean> {
	try {
		return (await readdir(dir)).length > 0;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

/** Approval records this session holds over all its targets: reset removes them all, not only the current target's. */
async function sessionApprovals(sessionDir: string): Promise<{ records: number; targets: number }> {
	const root = join(sessionDir, "approvals");
	let names: string[];
	try {
		names = await readdir(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { records: 0, targets: 0 };
		throw error;
	}
	let records = 0;
	let targets = 0;
	for (const name of names.filter(entry => /^[0-9a-f]{64}$/.test(entry))) {
		const files = await readdir(join(root, name, "approved")).catch(() => []);
		const count = files.filter(file => /^[0-9a-f]{64}\.json$/.test(file)).length;
		if (count > 0) {
			records += count;
			targets++;
		}
	}
	return { records, targets };
}

/** Entries of the session store and its state dir that reset lists by name; anything else is "그 밖의 작업 파일". */
const SESSION_LISTED: readonly string[] = ["config.json", "auto-delegation.json", "approvals", "state"];
const STATE_LISTED: readonly string[] = ["runs", "runs.jsonl", "trials.json", "quota-marks.json", "resume.json", "sources"];

/** The small state markers present in this session, by what the user knows them as. */
async function sessionMarkers(sessionDir: string): Promise<{ markers: string[]; other: boolean }> {
	const state = sessionStateDir(sessionDir);
	const [top, inState] = await Promise.all([readdir(sessionDir).catch((): string[] => []), readdir(state).catch((): string[] => [])]);
	const markers = [
		...(inState.includes("trials.json") ? ["시험 사용 카운터"] : []),
		...(inState.includes("quota-marks.json") ? ["쿼터 소진 표시"] : []),
		...(inState.includes("resume.json") ? ["이어 가기 표시"] : []),
		...(inState.includes("sources") ? ["봉인한 출처"] : []),
	];
	const other = top.some(name => !SESSION_LISTED.includes(name)) || inState.some(name => !STATE_LISTED.includes(name));
	return { markers, other };
}

/** A reset whose session store is gone but whose profile records are not: reported, never thrown. */
const RESET_RECORDS_LEFT =
	"이 세션의 Storm 데이터는 지웠지만 이 저장소의 이어 쓰기 기록과 지난번 팀 추천 일부를 지우지 못했습니다. 다음 세션에 그 팀이 이어질 수 있습니다. /storm reset 을 다시 실행하세요.";

/**
 * `/storm reset`: deletes this native session's Storm store below the profile, after one exact "초기화", and with it
 * what the profile keeps for this repository's next sessions: the carry records (team, automatic delegation, last
 * use) and the older last-team suggestion of this target. It never reads, edits or removes the target's
 * `.omp/storm/`, another session's store (one that already carried the team keeps its approval), the OMP transcript,
 * project files or omp settings; the session-owned config, approvals, run history, trials, quota marks, resume marker
 * and automatic-delegation choice all go together. Refuses while this session has an active run and holds the session
 * lease across the deletion so a run cannot start under it. Returns true when something was deleted.
 */
export async function resetFlow(env: FlowEnv, ui: UiPort): Promise<boolean> {
	const state = await loadProjectState(env);
	const expected = sessionStoreDir(env.agentDir, env.sessionId);
	if (state.sessionDir !== expected) {
		ui.notify("이 세션의 Storm 저장 위치를 확인하지 못해 초기화하지 않았습니다.", "warning");
		return false;
	}
	if (stopIfStale(env, ui)) return false;
	/** Fast check inside this process; the session lease below closes the cross-process race. */
	const blockedByRun = (): boolean => {
		const running = env.activeRun?.();
		if (running) ui.notify(`Storm 실행(${running.runId})이 진행 중이라 초기화하지 않습니다. 실행이 끝난 뒤 다시 하세요.`, "warning");
		return running !== undefined;
	};
	if (blockedByRun()) return false;
	const sessionDir = state.sessionDir;
	// This repository's carry records and the older last-team suggestion are reset's too, even in a session that holds
	// nothing else yet. They live in the profile, not in this session, so they are listed apart from its own data.
	const suggested = await pathExists(lastTeamPath(env.agentDir, state.store.targetKey));
	const carry = carryPaths(env.agentDir, state.repo.repoId);
	const carried = {
		team: await pathExists(carry.team),
		auto: await pathExists(carry.auto),
		used: await pathExists(carry.used),
	};
	const hasCarry = carried.team || carried.auto || carried.used;
	const session = await hasEntries(sessionDir);
	if (!suggested && !hasCarry && !session) {
		ui.notify("초기화할 Storm 세션 데이터가 없습니다.");
		return false;
	}
	const [hasConfig, approvals, autoChoice, runs, index, found] = await Promise.all([
		pathExists(configPath(sessionDir)),
		sessionApprovals(sessionDir),
		savedAutoChoice(state),
		countJson(runsDir(sessionDir)),
		// A damaged index must not block removing the session it belongs to; the whole store goes anyway.
		readRunIndex(sessionDir).catch(() => []),
		sessionMarkers(sessionDir),
	]);
	const c = state.config;
	const configLine =
		c.status === "ok"
			? `팀 설정 ${shortHash(c.hash)}(${state.approval ? "승인됨" : "미승인"})`
			: c.status === "invalid"
				? "팀 설정(오류)"
				: "팀 설정 없음";
	// Only what is there: each line names a thing that exists, counted over the whole session store.
	const deleted: string[] = [];
	if (hasConfig) deleted.push(configLine);
	if (approvals.records > 0) deleted.push(`승인 기록 ${approvals.records}건(작업 대상 ${approvals.targets}곳)과 승인한 팀 설정 사본`);
	if (runs) deleted.push(`실행 기록 ${runs}개`);
	if (index.length) deleted.push(`실행 요약 색인 ${index.length}줄`);
	if (found.markers.length) deleted.push(found.markers.join(", "));
	if (autoChoice !== "unset") deleted.push("자동 위임 선택");
	if (found.other || (session && deleted.length === 0)) deleted.push("그 밖의 이 세션 Storm 작업 파일");
	const lines: string[] = [];
	if (session) lines.push("### 지울 것 (이 OMP 세션만)", ...deleted.map(line => `- ${line}`));
	if (suggested) {
		if (lines.length) lines.push("");
		lines.push(
			"### 지울 것 (프로필의 지난번 팀 추천)",
			"- 이 작업 대상의 지난번 팀 추천: 새 세션이 이 대상에서 먼저 내놓는 팀 설정과 저장 시각. 이 세션의 데이터가 아니라 같은 프로필에서 이 대상을 여는 다른 세션도 읽는 추천입니다.",
		);
	}
	if (hasCarry) {
		if (lines.length) lines.push("");
		lines.push(
			"### 지울 것 (같은 저장소의 이어 쓰기 기록)",
			...(carried.team ? ["- 이 저장소에서 마지막으로 승인한 팀 기록: 새 TUI 세션이 이어 쓰는 팀과 승인 시각"] : []),
			...(carried.auto ? ["- 이 저장소의 자동 위임 선택 기록"] : []),
			...(carried.used ? ["- 이 저장소의 이어 쓰기 사용 기록"] : []),
			"- 이미 들인 다른 세션의 승인과 팀 설정은 그대로입니다.",
		);
	}
	lines.push(
		"",
		"### 그대로 두는 것",
		"- 같은 프로필의 다른 OMP 세션 Storm 데이터",
		"- 이 작업 트리의 예전 `.omp/storm/` 파일(읽지도 지우지도 않습니다)",
		"- OMP 대화 기록과 프로젝트 파일, omp 설정과 API 키",
		"",
		`대상: ${visible(state.repo.root)}`,
	);
	const question = session
		? "이 Storm 세션의 팀 설정과 기록을 지울까요? 되돌릴 수 없습니다."
		: hasCarry
			? "이 저장소의 이어 쓰기 기록을 지울까요? 되돌릴 수 없습니다."
			: "이 작업 대상의 지난번 팀 추천을 지울까요? 되돌릴 수 없습니다.";
	const choice = await ui.select(question, ["초기화", CANCEL], {
		title: "Storm 초기화",
		markdown: lines.join("\n"),
		consent: ["초기화"],
	});
	if (stopIfStale(env, ui)) return false;
	if (choice !== "초기화") {
		ui.notify("초기화하지 않았습니다.");
		return false;
	}
	if (blockedByRun()) return false;
	// One owner per profile+session: no sibling session and no new run can be attributed to what is being removed.
	const ownership = await acquireSessionLease({ sessionDir, sessionId: env.sessionId, runId: "reset" });
	if (!ownership.ok) {
		ui.notify(`Storm 초기화를 하지 않았습니다: ${ownership.reason}`, "warning");
		return false;
	}
	try {
		// The dialog's owner and the lease are both held: a switch from here must not delete the warmed store.
		if (stopIfStale(env, ui)) return false;
		const fresh = await loadProjectState(env);
		if (stopIfStale(env, ui)) return false;
		if (ownerMoved(state, fresh)) {
			ui.notify(MOVED, "warning");
			return false;
		}
		try {
			await assertSessionStoreSafe(sessionDir, fresh.repo.root);
		} catch (error) {
			ui.notify(`Storm 초기화를 하지 않았습니다: ${error instanceof Error ? error.message : String(error)}`, "warning");
			return false;
		}
		// Recheck after the awaited guard, immediately before the only destructive call.
		if (stopIfStale(env, ui)) return false;
		await rm(sessionDir, { recursive: true, force: true });
		// This process must not carry a team back into the session the user just cleared, whatever is removed below.
		suppressCarry(env.agentDir, env.sessionId);
		// The session store is already gone. A record that could not be removed is warned about and does not fail the
		// reset: its caller then revokes the run's worker admissions and turns the tool off, which a throw would skip.
		let recordsLeftBehind = false;
		try {
			await clearLastTeam(env.agentDir, state.store.targetKey);
		} catch {
			recordsLeftBehind = true;
		}
		let cleared: CarryClearResult | undefined;
		try {
			cleared = await clearCarry(env.agentDir, state.repo.repoId);
		} catch {
			recordsLeftBehind = true;
		}
		if (recordsLeftBehind) ui.notify(RESET_RECORDS_LEFT, "warning");
		const what = [
			...(session ? [`이 OMP 세션의 Storm 데이터(${deleted.join(", ")})를 지웠습니다.`] : []),
			...(suggested ? [session ? "이 작업 대상의 지난번 팀 추천도 지웠습니다." : "이 작업 대상의 지난번 팀 추천을 지웠습니다."] : []),
			...(cleared !== undefined && (cleared.team || cleared.auto || cleared.used)
				? ["이 저장소의 이어 쓰기 기록(팀·자동 위임·사용)도 지웠습니다. 이미 들인 다른 세션의 승인은 그대로입니다."]
				: []),
		];
		ui.notify(`${what.join(" ")} 다른 세션과 이 작업 트리의 예전 \`.omp/storm/\` 파일은 그대로입니다. 다시 쓰려면 /storm 으로 팀을 설정하세요.`);
		return true;
	} finally {
		await ownership.lease.release();
	}
}
