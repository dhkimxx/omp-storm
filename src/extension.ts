/**
 * OMP Storm extension: /storm, the storm tool, spawn-time enforcement of the approved team, and Storm runs (handoff,
 * run-scoped policy, budget, telemetry). The handlers here gather inputs, call the policy, request and runtime modules
 * and apply their results. Storm's only messages to the main session are a run's handoff and the rounds it starts;
 * everything else is decided in dialogs and overlays. Module-level state is shared by every session in the process,
 * because subagent sessions reuse this module.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { isAbsolute, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentRegistry, type ExtensionAPI, type ExtensionContext, type SessionModeState, type ToolCallEvent, type ToolCallEventResult, type ToolResultEvent, type ToolResultEventResult } from "@oh-my-pi/pi-coding-agent";
import { getActiveProfile } from "@oh-my-pi/pi-utils";
import { canonicalJson, sha256Hex } from "./config/canonical.ts";
import { readAutoDelegation } from "./approval/auto.ts";
import { CARRY_AUTH_MS, adoptCarry, carryNotice, carrySuppressed, readCarry } from "./approval/carry.ts";
import { onboardOnce } from "./approval/last-team.ts";
import { ompModeBlock } from "./policy/omp-mode.ts";
import { gatherPreflight, type PreflightHost } from "./report/preflight.ts";
import { resolveRepo } from "./approval/repo.ts";
import { isRecord } from "./config/schema.ts";
import { invalidateAnalysis, prepareAnalysis } from "./context.ts";
import { instrument } from "./e2e-meter.ts";
import { readQuota } from "./discovery/quota.ts";
import {
	type DirectorIsolationObservation,
	directorIdentityFor,
	INTEGRATION_GUARD_BUILD,
	liveIsolationPolicy,
	liveIsolationSettings,
	liveTaskMaxConcurrency,
	liveTaskWorkerThreads,
	liveToolCallTimeoutMs,
	observeDirectorIsolation,
	readExplicitSettings,
	scopedSettings,
	webSearchRoute,
} from "./discovery/settings.ts";
import { approvedIntegrationDefinition, bindGuardedIsolation, guardedDispatch, supportsGuardedIsolation } from "./discovery/integration-host.ts";
import {
	agentsFlow,
	approveAndSave,
	autoDelegationFlow,
	type FlowEnv,
	hubFlow,
	teamlessFlow,
	modelsFlow,
	resetFlow,
	resumeFlow,
	setupFlow,
	statusFlow,
	statusText,
	viewFlow,
} from "./flows.ts";
import { serialized } from "./fsutil.ts";
import { DEFAULT_VIEW_MODE, readViewMode, type ViewMode, viewModeLabel, writeViewMode } from "./view/mode.ts";
import { execPort, ompBinary } from "./omp.ts";
import { directorFileChange, pathOf } from "./policy/director.ts";
import {
	DIRECTOR_CONTROL_REASON,
	DIRECTOR_SERVICE_REASON,
	directorNeedsTree,
	startsService,
	WORKER_SERVICE_REASON,
} from "./policy/director-exec.ts";
import { approvedEntries, checkChildModelAgainst, modelMismatchNotice, modelStopUserNotice, probeCredentialsDetailed, selectorOf, teamSelectors, withinDeadline, type ChildCheck } from "./policy/model-check.ts";
import { docPromptFor } from "./policy/docs.ts";
import { agentAddress } from "./policy/agent-address.ts";
import { agentControlTarget, deliveredFollowUp, deliveryOutcome, deliveryWokeTurn, followUpAgent, followUpFailureNote, followUpProgress, followUpTarget } from "./policy/followup.ts";
import {
	canonicalScope,
	effectiveAgentTools,
	lanePolicy,
	pathWriteTool,
	readLaneAllows,
	readOnlyTool,
	reviewLane,
	shellReader,
	targetWithinScope,
	toolWriteTargets,
	type LanePolicy,
} from "./policy/capability.ts";
import { directorRead, noteChildRead } from "./policy/reads.ts";
import { createGitTool } from "./tool/git-tool.ts";
import { captureSource, maySeal } from "./runtime/source-capture.ts";
import { EXTERNAL_REVIEWER_REFUSAL, externalReviewerFrom, externalReviewerPolicy, externalReviewerRefuses } from "./runtime/answer-review.ts";
import {
	activeAgents,
	blockedSpawn,
	blockText,
	clearWorkerSlots,
	countedRole,
	deadline,
	decideSpawn,
	failClosed,
	preflightSpawnBlock,
	releaseWorkerSlot,
	reservedWorkers,
	reserveWorkerSlot,
	SPAWN_DECISION_MS,
	usableRole,
	type WorkerSlot,
	workerSlot,
} from "./policy/spawn.ts";
import { supervisorRunToolBlock, supervisorToolBlock, type SupervisorScope, type SupervisorScopeSource } from "./policy/supervisor.ts";
import * as threadPolicy from "./policy/thread.ts";
import { decideDirectorCall, fenceRefusal, INTEGRATION_FENCE_REFUSAL } from "./policy/toolcall.ts";
import { classifyUnplannedItem, unplannedBatchFacts, unplannedBatchGate, WHY_ITEM_TOOLS } from "./policy/unplanned-spawn.ts";
import { SPEND_SEND_REASON, SPEND_TAG, SPEND_UNKNOWN_REASON, SPEND_UNKNOWN_TAG, spendRequestStop, spendToolRefusal, type SpendCloseRead } from "./policy/spend-close.ts";
import { PACKAGE_JSON, ROLE_AGENT_PREFIX, ROLES, STORM_VERSION } from "./roles.ts";
import {
	forgetScopeAgents,
	listAgents,
	noteAgentChange,
	noteAgentEnd,
	noteAgentFollowUp,
	noteAgentParked,
	noteAgentReview,
	noteAgentRun,
	noteAgentStart,
	noteAgentUsage,
	noteAgentUserStop,
	noteAgentUserTurn,
	noteVerdictTree,
	registryAgentIds,
} from "./runtime/agents.ts";
import {
	DIRECTOR_REWRITTEN,
	DIRECTOR_WRITE_ENDING,
	DIRECTOR_WRITE_MOVED,
	DIRECTOR_WRITE_NO_CALL,
	DIRECTOR_WRITE_NO_TARGET,
	completedAssistantMessage,
	directorCallIds,
	directorTurnClean,
	directorWriteBlock,
	isAssistantMessage,
} from "./runtime/arbiter.ts";
import { checkpointWorkState, workingState } from "./runtime/checkpoint.ts";
import { CHECKOUT_PLACEMENT_SHORT, laneContract } from "./runtime/contract-text.ts";
import { parseAdjustCommand, parseAdjustment } from "./runtime/adjust.ts";
import { AttemptCollector, type AttemptHostJob } from "./runtime/attempt-collector.ts";
import { DirectorDeliveryIndex, withHostExecutionProofs } from "./runtime/director-delivery.ts";
import { projectDirectorContext, type DirectorContextProjection } from "./runtime/director-context.ts";
import { lastRunEndAt, noteRunNotice, noteRunRan, noteRunSpawn, noteRunStopped, noteRunUserWait, noteWorkerEnd, RunController, runSpawns, touchRun, type StopOutcome } from "./runtime/controller.ts";
import { RefusedCalls, refusedTaskInput, refusedTaskResult } from "./runtime/task-refusal.ts";
import { batchWriteNeed, broadcastBlock, CALL_INTERRUPTED, isolationApplies, isolationOff, noteLaneAgentEnd, noteLaneAgentStart, onLaneReservationEnd, replanConflict, spawnKeyMismatchReason, type LaneReadinessView, type ReservationEnd, type RunLanes, type TaskIsolationHost } from "./runtime/lanes.ts";
import { hostJobRows } from "./runtime/host-jobs.ts";
import { bindLedgerChild, anyLedgerRun, getLedgerRun, ledgerRunForChild, ledgerRunForLineage, ledgerRunForTree, noteWebSearch, paidNativeAccounting, recordCost, webSearchLabel, type LedgerRun } from "./runtime/ledger.ts";
import { mayMakeSideCalls, settleSideSpend } from "./runtime/side-spend.ts";
import {
	admitUserTurn,
	endedWithoutAnswer,
	endUserTurn,
	isUserStop,
	registerUserTurnDirector,
	unregisterUserTurnDirector,
	USER_TURN_LATE,
	USER_TURN_NO_RUN,
	USER_TURN_NOT_APPROVED,
	USER_TURN_UNCHECKED,
	userOriginInputs,
	userStopDirectorNotice,
	userTurnDirectorNotice,
	userTurnOverBudget,
	userTurnReadOnly,
	userTurnStopped,
	type UserTurnAdmission,
	type UserTurnEnd,
	type UserTurnRequest,
} from "./runtime/user-turn.ts";
import { findFacts, findStormRound } from "./runtime/briefing.ts";
import { stopDeadRuns } from "./runtime/janitor.ts";
import { sharedMap } from "./runtime/thread-state.ts";
import { closeoutHandoff, closeoutSessionId } from "./runtime/closeout.ts";
import { DecisionRequests, decisionAsk } from "./runtime/decisions.ts";
import { credentialNotice, fallbackQuotaMark, quotaNotice } from "./runtime/quota-auto.ts";
import { verdictOf } from "./runtime/review.ts";
import { addQuotaMark, readQuotaMarks, readTrialStates, updateTrialState } from "./runtime/state-files.ts";
import { markTrialStop, noteTrialSpawn, trialCharge } from "./runtime/trials.ts";
import { PLANLESS_DEADLINE, planlessOpen } from "./runtime/planless.ts";
import { findResumeCandidate, trustedResume } from "./runtime/resume.ts";
import { isRunId, readRun, runRecordRef } from "./runtime/run.ts";
import { TREE_READ_TIMEOUT_MS, treeAgainst, type TreeReading } from "./runtime/tree.ts";
import { timingsOf, type TimingOverrides } from "./runtime/timings.ts";
import { newerInstalledVersion } from "./runtime/version.ts";
import { type ActionHost, runChange } from "./request/actions.ts";
import { routeRequest } from "./request/route.ts";
import { sessionStoreDir } from "./session-scope.ts";
import { createStateCache, isApproved, liveDiscovery, loadProjectState, type ProjectEnv, type ProjectState } from "./state.ts";
import type { RunRequestResult, StormToolHost } from "./tool/host.ts";
import { createStormTool } from "./tool/storm-tool.ts";
import type {
	AgentEntry,
	Effort,
	ExplicitSettings,
	Exec,
	InfoTone,
	LiveCheck,
	PlanLane,
	RanModel,
	RepoIdentity,
	RunPlan,
	RunRecord,
	RunSpec,
	ShadowInfo,
	SpawnDecision,
	SpawnBlockCode,
	SpawnRecord,
	StormConfig,
	UiPort,
	WorkerStopReason,
} from "./types.ts";
import { createUiPort, registerReportRenderer } from "./ui.ts";
import { REPORT_TYPE } from "./ui/common.ts";
import { isLiveTui, LiveStatus } from "./view/live.ts";
import { idleAppearance, RUN_APPEARANCE, settlingLook, STORM_MARK, waitingLook, type RunPhase } from "./view/appearance.ts";
import { settledStatusText } from "./view/closeout.ts";
import { boundedHandoff, runStatusText } from "./view/render.ts";
import {
	activeWorkerRunInTree,
	admissionKey,
	admissionMayUseNonReadTools,
	closeWorkerSpend,
	endWorkerAdmission,
	endWorkerAdmissionTurn,
	ensureWorkerRunMarker,
	persistWorkerAdmission,
	parseWorkerTurnScope,
	readChildBinding,
	readWorkerAdmission,
	readWorkerSpendClose,
	readWorkerStops,
	recordWorkerStop,
	resolveWorkerAdmission,
	revokeWorkerAdmissions,
	type ChildBinding,
	type ManagedWorkerTurnScope,
	type WorkerAdmissionRead,
	type WorkerAdmissionRecord,
	type WorkerStopReading,
} from "./worker-admission.ts";

import type { AdmissionKey, FrozenIntegrationAdmission, FrozenScope, IntegrationAdmissionPort, IntegrationCandidateId, IntegrationTarget, NativeSlotLease, ObservationIdentity, SpaceIdentity } from "./runtime/integration-admission.ts";
import type { ByteWindow, IntegrationDeltaPort } from "./runtime/integration-delta.ts";
import type { CandidateProjection, CandidateQuery, IntegrationAttemptPort, IntegrationControllerPort, IntegrationSelectionReply, IntegrationViewPort } from "./runtime/integration-controller-port.ts";
import type { IntegrationCapturePort, ManagedCaptureEnd } from "./runtime/integration-capture.ts";
import { IntegrationAdmissionStore, integrationCandidateId } from "./runtime/integration-artifacts.ts";
import { GitDelta, spawnGit } from "./runtime/integration-git.ts";
import { canonicalWorktree } from "./runtime/lease.ts";
import { IsolationCapture } from "./runtime/isolation-capture.ts";
import { createManagedWorkerAdmissionPort, type BoundManagedWorkerSource } from "./runtime/managed-worker-admission.ts";
import { IntegrationJournal, IntegrationWriter, type IntegrationJournalPort, type IntegrationWriterPort } from "./runtime/integration-record.ts";
import { formatIntegrationCandidates, formatIntegrationSelection } from "./runtime/views.ts";
import { INTEGRATION_CANDIDATE_ID_RE, INTEGRATION_RUN_ID_RE, integrationIdListProblem } from "./tool/host.ts";

/**
 * The A/B/C/D integration runtime, bound once by the coordinator's composition point. E owns only the
 * host wiring: without a bound runtime the two tool actions refuse and no capture subscription starts.
 * Nothing here reads a model-supplied run id, session, fence or settings value as authority.
 */
export interface IntegrationRuntimePorts {
	readonly admission: IntegrationAdmissionPort;
	readonly capture: IntegrationCapturePort;
	readonly controller: IntegrationControllerPort;
	readonly delta: IntegrationDeltaPort;
	readonly journal: IntegrationJournalPort;
	readonly writer: IntegrationWriterPort;
	readonly settleCapture?: (runId: string, window: ByteWindow) => Promise<void>;
	readonly attempt: IntegrationAttemptPort;
	readonly view: IntegrationViewPort;
}

// Child modules loaded separately on the same host thread join their director's capture by the attested store.
const integrationRuntimes = sharedMap<string, IntegrationRuntimePorts>("storm.integration.bySession");

/** Composition binds the owner's lifetime, never whichever session most recently loaded the extension. */
export function bindIntegrationRuntime(sessionDir: string, ports: IntegrationRuntimePorts | undefined): void {
	if (ports === undefined) integrationRuntimes.delete(sessionDir);
	else integrationRuntimes.set(sessionDir, ports);
}

export function boundIntegrationRuntime(sessionDir: string | undefined): IntegrationRuntimePorts | undefined {
	return sessionDir === undefined ? undefined : integrationRuntimes.get(sessionDir);
}

/** A directory/file identity, decimal strings so neither inode nor device is rounded through a JS number. */
async function spaceIdentityOf(path: string): Promise<SpaceIdentity | undefined> {
	try {
		const canonicalPath = realpathSync(path);
		const info = await stat(canonicalPath, { bigint: true });
		return { canonicalPath, device: info.dev.toString(), inode: info.ino.toString() };
	} catch {
		return undefined;
	}
}

/** The authorized root is a Git worktree top level; resolve all admin identities without inherited Git overrides. */
async function integrationTarget(root: string): Promise<IntegrationTarget | undefined> {
	const worktree = await canonicalWorktree(root);
	if (worktree === undefined) return undefined;
	const result = await spawnGit(["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir", "--git-path", "objects", "--show-object-format"], {
		cwd: worktree.root, timeoutMs: 2_000,
	});
	if (result.code !== 0) return undefined;
	const rows = new TextDecoder().decode(result.stdout).trimEnd().split("\n");
	const [top, admin, common, objects, objectFormat] = rows;
	if (rows.length !== 5 || top === undefined || admin === undefined || common === undefined || objects === undefined ||
		![top, admin, common, objects].every(isAbsolute) || (objectFormat !== "sha1" && objectFormat !== "sha256")) return undefined;
	const [gitRoot, gitDir, commonDir, objectDir] = await Promise.all([top, admin, common, objects].map(spaceIdentityOf));
	if (gitRoot === undefined || gitDir === undefined || commonDir === undefined || objectDir === undefined ||
		gitRoot.canonicalPath !== worktree.root || gitRoot.device !== worktree.device || gitRoot.inode !== worktree.inode) return undefined;
	return { leaseKey: worktree.key, authorizedRoot: gitRoot, gitRoot, gitDir, sourceOdb: { commonDir, objects: objectDir, objectFormat }, targetPrefix: "" };
}


const PLUGIN_AGENTS_DIR = fileURLToPath(new URL("../agents/", import.meta.url));
/**
 * The everyday words offered as completions after `/storm ` (only after the space, so `/storm` + Enter still opens
 * the hub): read-only `status` first in case Enter takes the top candidate, then the report and the switches (the
 * session's automatic delegation, the profile's view choice), then `setup`, the team setup that only opens its approval card. The list only suggests and never parses:
 * `models`, `reset`, `adjust` and `reconcile` stay exact commands in the handler, typed in full or reached from the
 * hub, so an old word never becomes a request. Approval and rollback have none: `/storm` opens the approval screen by
 * itself, and rollback is a menu item.
 */
const SHORTCUTS = [
	{ value: "status", label: "status", description: "현황만 보기(메뉴 없음)" },
	{ value: "stop", label: "stop", description: "지금 실행 끝내기" },
	{ value: "agents", label: "agents", description: "워커 목록(레인, 허브에서 보이는 이름)" },
	{ value: "auto", label: "auto", description: "자동 위임 켜기/끄기(이 세션)" },
	{ value: "view", label: "view", description: "실행 중 화면 고르기(레인 뷰 · 동물 · 한 줄)" },
	{ value: "setup", label: "setup", description: "팀 다시 설정(추천 팀 · 모델 바꾸기 · 승인)" },
] as const;
/** How long the hub waits on the journal for its recovery guide; a slower or failed read is no guide, never an error. */
const RECOVERY_GUIDE_READ_MS = 2_000;
/** A2-2: the user's turn ended (or was replaced) while this call waited; nothing of it may be committed. */
const INTEGRATION_TOOL_UNAVAILABLE = "이 세션에는 격리 통합 런타임이 연결되어 있지 않습니다. 후보와 통합 기록을 읽거나 쓸 수 없습니다.";
const INTEGRATION_TOOL_BAD_ID = "후보 id 형식이 올바르지 않습니다. c1_ 뒤에 소문자 16진수 64자를 쓰는 정확한 id여야 합니다.";
const INTEGRATION_TOOL_BAD_RUN = "실행 id 형식이 올바르지 않습니다. 읽기 전용 기록 조회에는 정확한 실행 id만 쓸 수 있습니다.";
const INTEGRATION_TOOL_NO_RUN = "이 세션이 지금 감독하는 실행이 없어 통합을 시작하지 않았습니다.";
const INTEGRATION_TOOL_NO_ASK = "이 통합 요청이 속한 사용자 턴을 확인하지 못했습니다. 새 사용자 요청에서 다시 선택하세요.";
const INTEGRATION_TOOL_NO_CALL = "통합 요청의 도구 호출 id를 확인하지 못했습니다. 다시 시도하세요.";
const INTEGRATION_TOOL_FENCED = INTEGRATION_FENCE_REFUSAL;
const CALL_REQUEST_ENDED =
	"이 사용자 요청이 끝난 뒤에 이 호출의 처리가 이어져 실행을 열거나 워커를 배치하지 않았습니다. 처리 중이던 것은 되돌렸습니다. 사용자가 다시 요청한 뒤 그 턴에서 task를 보내세요.";
/** A2-3: Storm's own allowance inside the host's handler budget expired before this call committed anything. */
const CALL_TIME_UP =
	"Storm이 이 task 호출을 처리할 시간이 지나 실행을 열거나 워커를 배치하지 않았습니다. 같은 task 호출을 다시 보내세요.";
/** A2-4: the host cannot show whether one of its own commands still runs, so a shared writer cannot be ruled in. */
const PLANLESS_HOST_BLIND =
	"omp가 이 세션의 백그라운드 작업 목록을 주지 않아 공유 쓰기 작업을 시작할 수 있는지 확인하지 못해 실행을 열지 않았습니다. 읽기 작업만 보내거나, omp가 작업 목록을 보여 주는 환경에서 다시 시도하세요.";

/** B2: a follow-up never re-admits a worker of an earlier run; only this run's own admitted handle may be woken. */
const PRIOR_RUN_UNPLANNED =
	"이 워커는 이전 실행에서 계획 없이 시작되어 이 실행이 승인한 워커가 아닙니다. 이 실행에서는 새 워커를 시작해 후속 작업을 보내세요.";

/**
 * A private admission is re-proved at dispatch (A1-3): the placement's positive isolation reading is not proof that
 * the host will leave the worker's result out of the parent tree now. Unreadable is a refusal, like apply on.
 */
const PRIVATE_DISPATCH_CHANGED =
	"배치 뒤에 omp 격리 설정이 바뀌었거나 지금 상태를 확인하지 못해 이 격리 워커를 시작하지 않았습니다. task.isolation.enabled=true와 task.isolation.apply=false를 확인한 뒤 같은 task 호출을 다시 보내세요.";

/** Said when omp ran a `task` call that Storm had refused; the refusal did not hold. */
const REFUSAL_NOT_HELD = "Storm이 거절한 task 호출을 OMP가 실행했습니다. Storm은 그 호출이 끝나기 전까지 워커 스폰을 막았으므로 새 워커는 쓰기 권한을 받지 못했어야 하지만, 결과가 오류가 아니니 레인과 워커 상태를 /storm status로 확인하세요.";

/** A bounded local pause; no host channel is polled. */
async function pause(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

/** What `/storm stop` (or the hub's stop row) tells the user: one line per outcome (9.1절). */
function stopOutcomeText(outcome: StopOutcome): string {
	switch (outcome.kind) {
		case "stopped":
			return `Storm 실행(${outcome.runId})을 끝냈습니다.`;
		case "draining":
			return `Storm 실행(${outcome.runId})을 끝내는 중입니다. 워커 ${outcome.workers}개가 멈추면 닫힙니다.`;
		case "cancelled-pending":
			return `예약한 Storm 실행(${outcome.runId})을 취소했습니다.`;
		case "cancelled-start":
			return "시작 중이던 Storm 실행을 취소했습니다.";
		case "none":
			return "끝낼 Storm 실행이 없습니다.";
	}
}

/** One Storm worker's approved write authority; the root is the shared tree (or its claimed private checkout). */
interface AgentAuthority {
	policy: LanePolicy;
	/** Shared target root, or the claimed private checkout when `checkout` is present. */
	root: string;
	/** Physical private checkout of an isolated lane; path writes must stay inside it. */
	checkout?: string;
	/** Planned lane name for a compact refusal; absent for an unplanned child. */
	lane?: string;
	/** The write reservation bound to this attempt (R7); absent for plain readers and older records. */
	hold?: string;
	/** The run this authority was frozen for, so a follow-up never reads an earlier run's lane as this run's. */
	runId?: string;
}

/** Workers admitted by this process's Storm runs (same native id across follow-ups), scoped by artifact tree. */
const agentAuthorities = new Map<string, AgentAuthority>();
/** New reviewer items (`runId\0handle`) that carry answers standing on outside text: admitted without a shell. */
const shelllessReviewers = new Set<string>();
/** Whether a planned lane's worker seals what it reads from outside the tree: only a lane that declares an answer. */
function sealsFor(plan: RunPlan | undefined, laneName: string): boolean {
	return plan?.lanes.some(lane => lane.name === laneName && (lane.results ?? []).some(result => result.kind === "answer")) === true;
}
/** Why a reviewer item carrying outside-text answers did not start: the run that handed them out is no longer open. */
const EXTERNAL_REVIEWER_ORPHANED =
	"외부 출처 답을 실은 리뷰어 task인데 그 답을 넘긴 실행이 이미 닫혀, 셸 없는 읽기 자리로 시작할 수 없어 시작하지 않았습니다(기록 규칙).";
/** Why a reviewer for outside-text answers could not start: its frozen policy cannot narrow to reading only. */
const EXTERNAL_REVIEWER_UNAVAILABLE =
	"외부 출처 답은 셸 없이 읽기만 하는 리뷰어가 판정해야 하는데, 이 리뷰어 정의는 읽기와 셸 밖의 도구를 가져 그렇게 시작할 수 없습니다(기록 규칙). 리뷰어 정의의 도구를 읽기·검색과 셸로 줄이거나, 그 답은 판정 없이 둡니다.";
/** Workers already told their run has no room for another seal (`runId\0agentId`). */
const sealFullTold = new Set<string>();
/** Which spawn decision reserved a worker slot: a late refusal releases only the slot its own decision holds. */
const slotOwners = new WeakMap<WorkerSlot, symbol>();

/** Follow-up tool calls that created the worker's slot; a failed delivery releases only that new slot, never one a
 * work-bearing note to an already running worker reused. */
const followCapacityCalls = new Map<string, { runId: string; agentId: string }>();
/** The follow-up dispatches an admitted `write agent://<id>` opened, by run and call id: dropped if the write never lands. */
const followDispatches = new Map<string, string>();
/** The work messages that went to a worker the agent list showed idle, by run and call id: the worker each was sent to. */
const followWakeCalls = new Map<string, string>();
/**
 * What the director reads in the result of a call that started a lane ahead of a prerequisite (see `dependencyStart`),
 * by run and call id: set when the call is admitted, read by that call's own result, dropped if the call fails.
 */
const startNotes = new Map<string, string[]>();
/** What Storm's own generated user messages start with: a round message, an adjustment nudge and its facts blocks. Never the user's words. */
const STORM_MESSAGE_TAGS = ["<storm-run ", "<storm-adjust ", "<storm-facts "] as const;

/** OMP agent ids are unique inside one artifact tree, not across profiles or sessions. */
function authorityKey(artifacts: string | undefined, agentId: string): string {
	return `${artifacts ?? ""}\0${agentId}`;
}

/** Addresses omp reserves for the host itself: a follow-up never resolves them to a lane or a result. */
const RESERVED_AGENT_ADDRESSES: Readonly<Record<string, true>> = { all: true, parent: true, peers: true };

/**
 * The worker one follow-up address names (3.3), read the same way when the write is sent and when its receipt arrives:
 * the active agent id (exact, then any case), this run's latest worker for a lane of that name, a result id exactly as
 * a worker was bound to it, and only then a result id whose case-insensitive spelling the current plan declares exactly
 * once. A host-reserved address never resolves to a lane or a result, so omp answers an unknown recipient itself.
 */
function followUpWorker(agents: readonly AgentEntry[], runId: string, target: string, plan: RunPlan | undefined): AgentEntry | undefined {
	const direct = followUpAgent(agents, target);
	if (direct !== undefined) return direct;
	const lower = target.toLowerCase();
	if (RESERVED_AGENT_ADDRESSES[lower] === true) return undefined;
	const spawns = runSpawns(runId).filter(spawn => spawn.outcome !== "blocked" && spawn.spawnKey !== undefined);
	let spawn = spawns.findLast(item => item.lane?.toLowerCase() === lower);
	if (spawn === undefined) spawn = spawns.findLast(item => item.targetResults?.includes(target) === true);
	if (spawn === undefined) {
		// Result ids are unique case-sensitively, so a spelling the plan declares twice is ambiguous and never guessed.
		const spelled = new Set(
			(plan?.lanes ?? []).flatMap(lane => (lane.results ?? []).map(result => result.id)).filter(id => id.toLowerCase() === lower),
		);
		const [only] = spelled;
		if (only !== undefined && spelled.size === 1) spawn = spawns.findLast(item => item.targetResults?.includes(only) === true);
	}
	return spawn?.spawnKey === undefined ? undefined : followUpAgent(agents, spawn.spawnKey);
}

/**
 * What a same-process follow-up inherits from the worker's own spawn row: only the results it was bound to that its
 * lane still declares. A whole-lane spawn (no targets) and a process restart (no row) keep the whole lane.
 */
function inheritedTargetResults(spawn: SpawnRecord | undefined, lane: PlanLane): string[] | undefined {
	if (spawn?.targetResults === undefined) return undefined;
	const declared = new Set((lane.results ?? []).map(result => result.id));
	return spawn.targetResults.filter(id => declared.has(id));
}

/**
 * Children stopped because the model or effort of their own request was not the one approved for their role, by the
 * child's authority key. A stopped child may only report: every tool call but `yield` is refused. Module state, shared by
 * the sessions of this thread.
 */
const stoppedChildren = sharedMap<string, string>("storm.extension.stoppedChildren");
/**
 * Workers whose request ran on a model or effort the team did not approve, by authority key, with what that request ran
 * on (`<admission attempt>\0<observed>`). Unlike `stoppedChildren` this is about the request, not the worker: every request
 * is still checked and one that fails is aborted, but the first request that passes ends the stop (the user switched back
 * in the hub). The value keeps the director from being told twice about the same attempt on the same value.
 */
const modelStops = sharedMap<string, string>("storm.extension.modelStops");

/** The reasoning level a child reports, in the team's own scale; "off" is below every approved effort, unknown levels are unread. */
function observedEffort(level: unknown): string | undefined {
	if (typeof level !== "string") return undefined;
	if (level === "off") return "minimal";
	return level === "inherit" || level === "auto" ? undefined : level;
}

/** Resolve the effective definition's tools and enforce the lane's approved capability; a blocked policy stops a spawn. */
async function authorityFor(input: {
	agent: string;
	lane: PlanLane | undefined;
	shadows: readonly ShadowInfo[];
	config: StormConfig;
	root: string;
	auto: boolean;
}): Promise<{ ok: true; authority: AgentAuthority } | { ok: false; reason: string }> {
	const tools = effectiveAgentTools(input.agent, input.shadows, PLUGIN_AGENTS_DIR);
	const policy = lanePolicy({
		lane: input.lane,
		tools,
		// Team-global isolation and one lane's explicit experiment are both a private checkout; a selective lane must
		// never be persisted as a shared writer just because the team itself is shared.
		isolated: input.config.isolation === "isolated" || input.lane?.isolationReason !== undefined,
		auto: input.auto,
	});
	if (policy.kind === "blocked") return { ok: false, reason: policy.reason };
	if (policy.kind !== "paths") {
		return { ok: true, authority: { policy, root: input.root, ...(input.lane === undefined ? {} : { lane: input.lane.name }) } };
	}
	const canonical = await canonicalScope(input.root, policy.paths);
	if (canonical === undefined) {
		return { ok: false, reason: `'${input.lane?.name ?? input.agent}' 레인의 쓰기 경로를 작업 트리 안에서 확인하지 못했습니다(symlink 또는 경로 이탈).` };
	}
	return {
		ok: true,
		authority: { policy: { ...policy, paths: canonical }, root: input.root, ...(input.lane === undefined ? {} : { lane: input.lane.name }) },
	};
}

async function policiesForPlan(
	plan: RunPlan,
	config: StormConfig,
	shadows: readonly ShadowInfo[],
	root: string,
	auto: boolean,
): Promise<{ ok: true; policies: Map<string, LanePolicy>; canonicalFiles: Map<string, readonly string[]> } | { ok: false; reason: string }> {
	const policies = new Map<string, LanePolicy>();
	const canonicalFiles = new Map<string, readonly string[]>();
	for (const lane of plan.lanes) {
		const agent = config.roles[lane.role]?.agent ?? ROLES.find(role => role.id === lane.role)?.agent;
		if (agent === undefined) return { ok: false, reason: `'${lane.name}' 레인의 역할 '${lane.role}'에 실행할 에이전트가 없습니다.` };
		const authority = await authorityFor({ agent, lane, shadows, config, root, auto });
		if (!authority.ok) return { ok: false, reason: authority.reason };
		policies.set(lane.name, authority.authority.policy);
		if (authority.authority.policy.kind === "paths") canonicalFiles.set(lane.name, authority.authority.policy.paths);
	}
	return { ok: true, policies, canonicalFiles };
}

/** The session's personal automatic-delegation policy, refreshed from the approval store. */
interface AutoStatus {
	/** The consent file said enabled at the last successful read; a later failure keeps this value. */
	enabled: boolean;
	/** Why an automatic run cannot start now: team config/approval or an omp session mode. */
	problem: string | undefined;
}

/**
 * The stable automatic-delegation bootstrap appended to the director's system prompt while auto is on. It keeps only
 * rules no refusal or schema can teach at the point of use: the ordinary-chat contract, what the director may do
 * itself (read and search; messages and notes), how it waits (it ends its turn: omp wakes it when a worker result
 * arrives, and each `wait` call costs a turn), the paid-miss finish/review rule and two decision points the real
 * session showed (a resent refusal, a status question). Live state (run ids, counts, job names, modes) never enters it,
 * so the prompt cache survives mode toggles and replans; refusals carry exact fixes.
 * Budget: AUTO_INSTRUCTION + DECISION_INSTRUCTION ≤ 1,300 UTF-8 bytes (the 0.24.0 pair was 4,209 B); tests enforce it.
 */
const AUTO_INSTRUCTION = `<storm-auto>
This session delegates project work automatically.
- General conversation needs no tools: answer directly.
- Inspection, verification and larger changes belong to the approved team: a task opens a run or continues the open one; a plan adds result rows. Use storm execute for approved jobs. While workers run, end your turn: their results wake you. Do not ask the user whom to spawn.
- Read and search yourself; once the run is open, edit/write files. Shell, eval and MCP are the team's; notes go to local://<name>.md, messages to agent://<id> (?progress for a quiet note).
- Finish every declared result, even without edits. With a reviewer, verification needs the reviewer to accept the current tree.
- A resent refused call is refused again: read its reason. Run questions go to storm status, not a new plan.
</storm-auto>`;

/**
 * The stable native-ask contract shared by every active Storm director: the automatic director and the manual
 * director of a live run. It carries no run id, count or other live state, so appending it once per assembled prompt
 * keeps the prompt cache stable. The per-request decision history lives in the runtime, never in this text.
 */
const DECISION_INSTRUCTION = `<storm-decision>
Routine in-scope setup, checks and fixes need no confirmation.
Only a genuine user decision may use native ask: scope change, irreversible action or user choice. Put data-storm-decision="<stable-key>" and exactly one data-storm-reason (scope-change, irreversible-action, user-choice) on the main <form>; reuse the key across replans. Preselect nothing; a timeout or cancel is not consent. Ask once per request.
</storm-decision>`;

/**
 * Said when an automatic session tries to spawn with no live run. A plan is not a precondition: a native `task` in a
 * live user turn opens this request's run, and a plan only adds result rows.
 */
const AUTO_SPAWN_REASON =
	"실행이 없는 동안에는 워커를 직접 스폰할 수 없습니다. 사용자의 요청이 살아 있는 턴에서 native task를 보내면 그 요청의 실행이 열립니다. 사용자의 요청이 없으면 다시 말할 때까지 기다리세요. 계획(plan)은 결과 행을 붙일 때만 필요합니다.";

/** The team config/approval side of why automatic delegation cannot run now. */
function teamProblem(state: ProjectState): string | undefined {
	if (state.config.status === "missing") return "팀 설정이 없습니다. /storm 으로 팀을 설정하세요.";
	if (state.config.status === "invalid") return "팀 설정에 오류가 있습니다. /storm 으로 확인하고 고치세요.";
	if (!isApproved(state)) return "팀 설정이 승인되지 않았거나 승인 뒤에 바뀌었습니다. /storm 에서 확인하고 승인하세요.";
	return undefined;
}

/** The omp session-mode side of why automatic delegation cannot run now (absent in non-interactive hosts). */
function modeProblem(ctx: ExtensionContext): string | undefined {
	const modes = ctx.sessionModes;
	if (!modes) return undefined;
	let state: SessionModeState;
	try {
		state = modes.getState();
	} catch {
		return "omp 세션 모드를 확인하지 못했습니다. 모드를 확인한 뒤 다시 요청하세요.";
	}
	const blocked = ompModeBlock(state);
	if (blocked === "goal") {
		return "omp 목표 모드가 켜져 있어 자동 실행을 열 수 없습니다. 목표를 끝내거나 일시 정지한 뒤 다시 요청하세요.";
	}
	if (blocked === "loop") return "omp 반복 모드가 켜져 있어 자동 실행을 열 수 없습니다. 반복을 끈 뒤 다시 요청하세요.";
	if (blocked === "plan") return "omp 계획 모드가 켜져 있어 자동 실행을 열지 않습니다. 계획 모드를 끝낸 뒤 다시 요청하세요.";
	if (blocked === "vibe") return "omp vibe 모드에서는 Storm 팀을 쓸 수 없습니다. vibe 모드를 끈 뒤 다시 요청하세요.";
	return undefined;
}

/**
 * Whether omp's plan mode is on right now, which is the only time `bash propose <slug>` is omp's plan submission and not a
 * shell command. A host with no mode state (print, RPC) or a state that cannot be read says nothing is on.
 */
function planModeOn(ctx: ExtensionContext): boolean {
	try {
		return ctx.sessionModes?.getState().plan.status === "active";
	} catch {
		return false;
	}
}

/** What a blocked direct call tells the model: why the session cannot run it now (if so) and the refusal's own cause. */
function autoRefusal(problem: string | undefined, detail: string | undefined): string {
	return `[storm:auto]${problem === undefined ? "" : ` ${problem}`}${detail === undefined ? "" : ` ${detail}`}`;
}

/**
 * Whether task placement needs host isolation at all. A shared team with no reason-marked lane is settled by the plan
 * alone, so it never pays for a settings read; an isolated team or any selective lane resolves it once per run.
 */
function needsIsolationHost(plan: RunPlan | undefined, config: StormConfig): boolean {
	return config.isolation === "isolated" || (plan?.lanes.some(lane => lane.isolationReason !== undefined) ?? false);
}

/** The same refusal during an active automatic run: the detail names the one cause (edit, command, unknown tool, read that is not plain). */
function autoRunRefusal(detail: string | undefined): string {
	return `[storm:auto]${detail === undefined ? "" : ` ${detail}`}`;
}

/**
 * The host's terminal stop reason for a settled child turn: error, abort and output length are failures; stop and
 * tool use are not. No assistant message or no stop reason is unknown, never success.
 */
function terminalWorkFailed(messages: readonly unknown[] | undefined): boolean | undefined {
	if (!Array.isArray(messages)) return undefined;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (typeof message !== "object" || message === null || !("role" in message) || message.role !== "assistant") continue;
		if (!("stopReason" in message) || typeof message.stopReason !== "string") return undefined;
		const reason = message.stopReason;
		return reason === "error" || reason === "aborted" || reason === "length";
	}
	return undefined;
}

/**
 * Only a real ask form is a user wait. The host's only public form-open hook is the ask tool's own execution, so its
 * arguments are checked here too: the current `html` form, the older bare string and `questions` list are the
 * documented shapes. A headless or invalid ask finishes at once and its execution end clears the mark.
 */
function askWaits(args: unknown): boolean {
	if (typeof args === "string") return args.trim() !== "";
	if (typeof args !== "object" || args === null) return false;
	const form = args as { html?: unknown; questions?: unknown };
	if (typeof form.html === "string" && form.html.trim() !== "") return true;
	return Array.isArray(form.questions) && form.questions.length > 0;
}

/** The host artifact root shared by a parent session and its task children, isolated worktrees included. */
function artifactsOf(ctx: ExtensionContext): string | undefined {
	return ctx.sessionManager.getArtifactsDir() ?? undefined;
}

/**
 * A subagent's run: the binding its parent recorded before the spawn was admitted, or else the chain of parents the host
 * registry names up to a bound worker or to the director of a live run in this artifact tree (an agent created after
 * the run began). A child of a child counts toward its run; an agent no chain reaches, or one of another session, does not.
 */
function childLedger(ctx: ExtensionContext): LedgerRun | undefined {
	const artifacts = artifactsOf(ctx);
	let registry: ReturnType<typeof AgentRegistry.global>;
	try {
		registry = AgentRegistry.global();
	} catch {
		return ledgerRunForChild(ctx.agent.id, ctx.agent.parentId, artifacts);
	}
	return ledgerRunForLineage(
		ctx.agent.id,
		ctx.agent.parentId,
		artifacts,
		{
			parentOf: id => registry.get(id)?.parentId,
			isMain: id => registry.get(id)?.kind === "main",
			createdAt: id => registry.get(id)?.createdAt,
		},
		() => ledgerRunForTree(artifacts),
	);
}

/**
 * The parent session's own async job rows (running, and the newest settled ones omp still lists), as host facts for
 * the attempt collector: a job's id, agent, status and start time tell one turn of a reused agent from another. An
 * older host without the snapshot gives none.
 */
function hostJobs(ctx: ExtensionContext): readonly AttemptHostJob[] {
	try {
		const snapshot = ctx.getAsyncJobSnapshot?.();
		return snapshot ? [...snapshot.running, ...snapshot.recent] : [];
	} catch {
		return [];
	}
}

/** Count native workers outside Storm only with proof that they belong to this session's task scheduler. */
function otherNativeWorkers(ctx: ExtensionContext, known: ReadonlySet<string>): number {
	const artifacts = artifactsOf(ctx);
	if (artifacts === undefined) return 0;
	const scope = resolvePath(artifacts) + sep;
	try {
		let active = 0;
		for (const ref of AgentRegistry.global().list()) {
			// Main agent ids are shared by several SDK sessions. The direct parent AND artifact scope must match.
			if (ref.kind === "sub" && ref.parentId === ctx.agent.id && ref.status === "running" && ref.session !== null &&
				ref.sessionFile !== null && !known.has(ref.id) && resolvePath(ref.sessionFile).startsWith(scope)) ++active;
		}
		return active;
	} catch {
		return 0;
	}
}

/** The approved reviewer agent of a run's team; a disabled or modelless reviewer is not authority. */
function approvedReviewer(config: StormConfig | undefined): string | undefined {
	return config === undefined ? undefined : usableRole(config, "reviewer")?.agent;
}

/**
 * The approved reviewer's own task items get the next unassigned batches of exact evidence and receipts
 * (see `RunController.takeReviewAttachment`). No other worker gets the packet; other task items stay unchanged.
 */
function withAnswerReviewTask(input: Record<string, unknown>, reviewer: string | undefined, nextBatch: (name: string | undefined) => string | undefined): Record<string, unknown> {
	if (reviewer === undefined) return input;
	const add = (item: unknown): unknown => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) return item;
		const entry = item as Record<string, unknown>;
		if (entry.agent !== reviewer || typeof entry.task !== "string" || entry.task.trim() === "") return item;
		const packets = nextBatch(typeof entry.name === "string" && entry.name !== "" ? entry.name : undefined);
		return packets === undefined ? item : { ...entry, task: `${entry.task.trimEnd()}\n\n${packets}` };
	};
	if (Array.isArray(input.tasks)) {
		const tasks = input.tasks.map(add);
		return tasks.some((task, index) => task !== (input.tasks as unknown[])[index]) ? { ...input, tasks } : input;
	}
	return add(input) as Record<string, unknown>;
}

interface ReviewerBaseline {
	runId: string;
	/** The run's integrated parent worktree. */
	root: string;
	base: string;
	tree: string;
	/** The checkout the reviewer session actually read; equal to `root` on a shared team, a copy on legacy isolation. */
	reviewerRoot: string;
}

/** Reviewer starts per child session, keyed by the artifact root and the id its parent admitted. Shared by this build. */
const reviewerBaselines = sharedMap<string, ReviewerBaseline>("storm.extension.reviewerBaselines");
/** The work tree each subagent session actually runs in, so a reused reviewer's copy cannot pass for the parent. Shared. */
const childWorkTrees = sharedMap<string, string>("storm.extension.childWorkTrees");
/**
 * A snapshot that outlasts this is no snapshot: the proof must not wait on a hung git read. It leaves the tree reader
 * its own full deadline, so a slow but working read of a large repository is still a tree, never a missing one.
 */
const REVIEW_SNAPSHOT_MS = TREE_READ_TIMEOUT_MS + 2_000;

function reviewerBaselineKey(artifacts: string | undefined, id: string): string {
	return `${artifacts ?? ""}\0${id}`;
}

function fingerprintOf(reading: TreeReading): string {
	return `${reading.state.diff}:${reading.state.files}`;
}

/** Real path when the host still has it, lexical path otherwise: a deleted isolated workspace is still not the parent. */
function realTreeOf(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return resolvePath(path);
	}
}

/** Whether two paths name one physical worktree; an isolated copy is a different tree even when its content matches. */
function sameWorkTree(a: string, b: string): boolean {
	return realTreeOf(a) === realTreeOf(b);
}

/** A tree read bounded by a timer, so a reviewer's first turn or verdict cannot hang on git. */
async function boundedTree(exec: Exec, root: string, base?: string): Promise<TreeReading | undefined> {
	const timeout = Promise.withResolvers<undefined>();
	const handle = setTimeout(() => timeout.resolve(undefined), REVIEW_SNAPSHOT_MS);
	handle.unref?.();
	try {
		const reading = await Promise.race([treeAgainst(exec, root, base), timeout.promise]);
		return reading;
	} catch {
		return undefined;
	} finally {
		clearTimeout(handle);
	}
}

/**
 * Records the tree reviewer work starts from. A reviewer in another checkout may review only when its complete
 * fingerprint, against the run's base, equals the integrated parent's; otherwise there is no baseline and no proof.
 * An unreadable or incomplete tree removes any older baseline.
 */
async function recordReviewerBaseline(
	exec: Exec,
	artifacts: string | undefined,
	id: string,
	run: LedgerRun,
	reviewerRoot: string,
): Promise<void> {
	const key = reviewerBaselineKey(artifacts, id);
	if (getLedgerRun(run.runId) !== run || run.closing) {
		reviewerBaselines.delete(key);
		return;
	}
	const separate = !sameWorkTree(run.root, reviewerRoot);
	// With a known base both checkouts are read at once, so the two reads share one snapshot deadline inside the
	// host's handler budget instead of adding up; only an unknown base waits for the parent's to read the other.
	const [reading, early] = await Promise.all([
		boundedTree(exec, run.root, run.base),
		separate && run.base !== undefined ? boundedTree(exec, reviewerRoot, run.base) : Promise.resolve(undefined),
	]);
	if (!reading || reading.state.incomplete) {
		reviewerBaselines.delete(key);
		return;
	}
	const tree = fingerprintOf(reading);
	if (separate) {
		const reviewed = early ?? (await boundedTree(exec, reviewerRoot, reading.base));
		if (!reviewed || reviewed.state.incomplete || fingerprintOf(reviewed) !== tree) {
			reviewerBaselines.delete(key);
			return;
		}
	}
	reviewerBaselines.set(key, { runId: run.runId, root: run.root, base: reading.base, tree, reviewerRoot });
}

/**
 * Binds a reviewer verdict only when the run is still the admitted one and both the integrated parent and the
 * reviewer's own checkout still carry the complete fingerprint recorded before reviewer work started. A mismatch,
 * a disappeared run, an unreadable tree or any later mutation consumes the baseline without proof, so the gate
 * cannot accept work the reviewer did not see.
 */
async function bindReviewerVerdict(exec: Exec, ctx: ExtensionContext, run: LedgerRun, at: number): Promise<void> {
	const key = reviewerBaselineKey(artifactsOf(ctx), ctx.agent.id);
	const baseline = reviewerBaselines.get(key);
	if (!baseline || baseline.runId !== run.runId) return;
	reviewerBaselines.delete(key);
	const current = getLedgerRun(baseline.runId);
	if (!current || current.closing || current.root !== baseline.root) return;
	const shared = sameWorkTree(baseline.root, baseline.reviewerRoot);
	const [fresh, reviewed] = await Promise.all([
		boundedTree(exec, baseline.root, baseline.base),
		shared ? Promise.resolve(undefined) : boundedTree(exec, baseline.reviewerRoot, baseline.base),
	]);
	if (!fresh || fresh.state.incomplete || fingerprintOf(fresh) !== baseline.tree) return;
	if (!shared && (!reviewed || reviewed.state.incomplete || fingerprintOf(reviewed) !== baseline.tree)) return;
	noteVerdictTree(ctx.agent.id, at, baseline.tree, run.sessionDir);
}

/** Target resolution only: a repository identity is evidence about the worktree, never session or team authority. */
const repoByCwd = new Map<string, Promise<RepoIdentity>>();

interface AssistantUsage {
	selector: string;
	/** List price; 0 when the model's prices are unknown. */
	usd: number;
	/** Input + cache read + cache write: what the request carried. */
	promptTokens: number;
}

/** Spend and prompt size of a finished assistant message, if any. */
function assistantUsage(message: unknown): AssistantUsage | undefined {
	if (!message || typeof message !== "object") return undefined;
	if (!("role" in message) || message.role !== "assistant") return undefined;
	if (!("provider" in message) || !("model" in message) || !("usage" in message)) return undefined;
	const { provider, model, usage } = message;
	if (typeof provider !== "string" || typeof model !== "string" || !usage || typeof usage !== "object") return undefined;
	const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
	const cost = "cost" in usage ? usage.cost : undefined;
	return {
		selector: `${provider}/${model}`,
		usd: count(cost && typeof cost === "object" && "total" in cost ? cost.total : undefined),
		promptTokens:
			count("input" in usage ? usage.input : undefined) +
			count("cacheRead" in usage ? usage.cacheRead : undefined) +
			count("cacheWrite" in usage ? usage.cacheWrite : undefined),
	};
}

/** A newer Storm installed on disk than the one running here; `/restart` loads it. */
function newerVersion(): string | undefined {
	let text: string | undefined;
	try {
		text = readFileSync(PACKAGE_JSON, "utf8");
	} catch {
		text = undefined;
	}
	return newerInstalledVersion(STORM_VERSION, text);
}

/**
 * The idle footer/status line. It speaks for an existing team only: a missing config with no automatic consent gets
 * nothing. On a real TUI each part carries a semantic theme tone; RPC and print hosts get the same words with no
 * ANSI. A live run replaces it with the editor widget, so the idle line never duplicates the live one.
 */
function idleStatusText(
	ctx: ExtensionContext,
	state: ProjectState,
	resumable: boolean,
	auto: AutoStatus,
): string | undefined {
	const team =
		state.config.status === "missing"
			? "missing"
			: state.config.status === "invalid"
				? "invalid"
				: isApproved(state)
					? "approved"
					: "unapproved";
	if (team === "missing" && !auto.enabled) return undefined;
	const look = idleAppearance({
		team,
		auto: auto.enabled ? (auto.problem === undefined ? "on" : "blocked") : "off",
		resume: resumable && team === "approved",
	});
	const paint = (text: string, tone: InfoTone): string => (isLiveTui(ctx) ? ctx.ui.theme.fg(tone, text) : text);
	const parts = [`${paint(STORM_MARK, "accent")} · ${paint(look.label, look.tone)}`];
	if (look.action !== undefined) parts.push(paint(look.action.replaceAll("`", ""), "muted"));
	if (auto.enabled) {
		const line = auto.problem?.split(/\r?\n/, 1)[0]?.trim() ?? "";
		const blocked = line.length > 160 ? `${line.slice(0, 159)}…` : line;
		if (blocked === "") parts.push(paint("자동 위임 켜짐", "accent"));
		else if (look.label === "자동 위임 막힘") parts.push(paint(blocked, "warning"));
		else parts.push(paint(`자동 위임 막힘: ${blocked}`, "warning"));
	}
	// Another status outranks resume in the shared idle label; the hint still belongs on the line.
	if (resumable && team === "approved" && look.label !== "이어가기 가능") parts.push(paint("이어가기 가능", "warning"));
	const newer = newerVersion();
	if (newer !== undefined) parts.push(paint(`새 버전 ${newer} → /restart`, "accent"));
	return parts.join(" · ");
}

/** What a host may supply when it creates the extension; production passes nothing, so every product default applies. */
export interface StormOptions {
	/**
	 * The fixed waits of this session. Only tests supply them (they are not a user setting): a check that does not test
	 * a wait passes a short one and leaves the ones that matter alone. See `src/runtime/timings.ts`.
	 */
	timings?: TimingOverrides;
}

export default function storm(pi: ExtensionAPI, options: StormOptions = {}): void {
	pi = instrument(pi);
	const timings = timingsOf(options.timings);
	const exec = execPort(pi);
	const integrationCapable = supportsGuardedIsolation(pi);
	const advertised = (pi as unknown as { readonly capabilities?: { readonly managedWorkerTurn?: unknown } }).capabilities?.managedWorkerTurn;
	const managedPool = integrationCapable && isRecord(advertised) && Object.isFrozen(advertised) &&
		advertised.version === 1 && advertised.admission === true && advertised.ownerValidated === true &&
		advertised.childScope === true && advertised.typedEnd === true && advertised.ownerEffectEnd === true &&
		advertised.finalToolEffect === true && advertised.paidTransport === true && advertised.wake === true &&
		advertised.pooled === true;
	interface ManagedGrant {
		readonly admission: FrozenIntegrationAdmission;
		readonly models: ReturnType<typeof approvedEntries>;
		readonly expiresAt: number;
		readonly live: ReturnType<RunController["liveCheck"]>;
		readonly kind: ManagedWorkerTurnScope["kind"];
		readonly attempt: string;
		endedToken?: string;
	}
	interface WakeProposal {
		readonly previous: ManagedGrant;
		readonly bodyDigest: string;
		readonly open: () => ReturnType<typeof reopenChildAdmission>;
		opened?: boolean;
		issued?: ManagedGrant;
	}
	const managedGrants = new Map<string, Map<string, ManagedGrant>>();
	const wakeProposals = new Map<string, WakeProposal>();
	let managedChild: BoundManagedWorkerSource | undefined;
	let pendingManagedChild: BoundManagedWorkerSource | undefined;
	let managedWorkerStorage: ReturnType<typeof createManagedWorkerAdmissionPort> | undefined;
	const managedStorage = () => {
		if (managedWorkerStorage === undefined) {
			const agentDir = workerAdmissionAgentDir();
			const store = new IntegrationAdmissionStore({ agentDir });
			managedWorkerStorage = createManagedWorkerAdmissionPort({
				agentDir, guard: INTEGRATION_GUARD_BUILD, store, delta: new GitDelta({ bytes: store.artifacts }),
			});
		}
		return managedWorkerStorage;
	};
	const currentManagedChild = (ctx: ExtensionContext): ManagedWorkerTurnScope | undefined => {
		const scope = parseWorkerTurnScope((ctx as unknown as { readonly workerTurn?: unknown }).workerTurn);
		if (ctx.agent.kind !== "sub" || !scope || scope.agentId !== ctx.agent.id ||
			scope.parentAgentId !== ctx.agent.parentId || scope.actorSessionId !== closeoutSessionId(ctx)) return undefined;
		if (pendingManagedChild?.binding.turn.token === scope.token) {
			managedChild = pendingManagedChild;
			pendingManagedChild = undefined;
		}
		return managedChild?.binding.turn.token === scope.token ? scope : undefined;
	};
	const ownedIntegration = new Map<string, IntegrationRuntimePorts & { readonly capture: IsolationCapture }>();
	let integrationClosing = false;
	const disposeIntegration = (): void => {
		for (const [sessionDir, ports] of ownedIntegration) {
			ports.capture.stop();
			if (boundIntegrationRuntime(sessionDir) === ports) bindIntegrationRuntime(sessionDir, undefined);
		}
		ownedIntegration.clear();
	};
	// Per director instance: a different session's shutdown must not stop this run's capture or settings observation.
	const preAuthorizedIsolation = new Map<string, DirectorIsolationObservation>();
	/**
	 * The profile's view choice (`/storm view`): the lane view, the lane view with the animal stage, or one line. It is
	 * the user's, not a session's: read from the profile at every session start (another session may have changed it)
	 * and kept current by the chooser. It only chooses what the live widget draws.
	 */
	let viewMode: ViewMode = DEFAULT_VIEW_MODE;
	const loadViewMode = async (): Promise<void> => {
		try {
			viewMode = await readViewMode(pi.pi.getAgentDir());
		} catch {
			// No profile to read: the choice in memory stays.
		}
	};
	const liveStatus = new LiveStatus({
		laneView: () => viewMode !== "line",
		stage: () => viewMode === "stage",
	});
	/**
	 * The run each open ask/tool-approval belongs to, captured when it opened. Its end event closes that run's key,
	 * never one of whichever run this session directs by then.
	 */
	const openWaits = new Map<string, { runId: string; key: string }>();
	/** The decisions this conversation's current user request already asked; keys only, never answers. */
	const decisions = new DecisionRequests();
	interface LiveProof {
		readonly key: string;
		readonly epoch: number;
		ctx: ExtensionContext;
		run: RunRecord;
		phase: RunPhase;
		integration: CandidateProjection | undefined;
		started: boolean;
		view?: LaneReadinessView;
	}
	let desiredProof: LiveProof | undefined;
	let readingProof = false;
	const readLiveProof = (): void => {
		const request = desiredProof;
		if (readingProof || request === undefined || request.started || request.run.plan === undefined) return;
		request.started = true;
		readingProof = true;
		void runs.liveLaneReadiness(request.run.plan).then(view => {
			if (view === undefined || desiredProof !== request || !liveStatus.isCurrent(request.epoch) || runs.runId() !== request.run.runId) return;
			request.view = view;
			liveStatus.show(request.ctx, request.run, request.phase, request.integration, { readiness: view });
		}).catch(() => {
			// No prerequisite proof: the view stays conservative; worker admission still checks it independently.
		}).finally(() => {
			readingProof = false;
			if (desiredProof !== request) readLiveProof();
		});
	};

	/**
	 * One live run: the editor widget in a true TUI, the plain status line everywhere else. The phase is view-only
	 * evidence from the controller; `working` is the safe default for a host that cannot say.
	 */
	const showRunStatus = (ctx: ExtensionContext, run: RunRecord, phase: RunPhase = "working", integration?: CandidateProjection): void => {
		const directorEditing = runs.directorEditing();
		const epoch = liveStatus.epoch();
		if (isLiveTui(ctx) && phase !== "stopping" && !directorEditing && viewMode !== "line" &&
			run.plan?.lanes.some(lane => (lane.dependsOn?.length ?? 0) > 0)) {
			// Status flushes also report cost and activity; only changes to prerequisite evidence need a location read.
			const key = JSON.stringify([
				run.runId,
				run.results?.map(row => [row.id, row.state, row.contentVersion, row.attemptId, row.identity, row.origin, row.scope]),
				run.agents?.map(agent => [agent.id, agent.state, agent.lastWorkFailed]),
				run.spawns?.map(spawn => [spawn.spawnKey, spawn.lane, spawn.outcome]),
				run.jobs?.map(job => [job.lane, job.status, job.finishedAt]),
			]);
			if (desiredProof?.key === key && desiredProof.epoch === epoch && desiredProof.run.plan === run.plan) {
				Object.assign(desiredProof, { ctx, run, phase, integration });
			} else desiredProof = { key, epoch, ctx, run, phase, integration, started: false };
		} else desiredProof = undefined;
		const readiness = desiredProof?.view;
		if (liveStatus.show(ctx, run, phase, integration, { directorEditing, ...(readiness === undefined ? {} : { readiness }) })) {
			readLiveProof();
			return;
		}
		if (!ctx.hasUI) return;
		const look = waitingLook(run, phase) ?? settlingLook(run, phase) ?? RUN_APPEARANCE[phase];
		const label = isLiveTui(ctx) ? ctx.ui.theme.fg(look.tone, look.label) : look.label;
		ctx.ui.setStatus("storm", `${runStatusText(run, Date.now())} · ${label}`);
	};
	const stateCache = createStateCache();
	/**
	 * Bumped whenever this host's native conversation identity changes (start, switch, clear, branch, shutdown). A
	 * delayed callback carries the generation it started under and refuses to act once it is no longer current; the
	 * mutable session manager is never reread later as authority.
	 */
	let sessionGeneration = 0;
	/**
	 * The last main-session agent id this instance saw, for the spend-close marker the controller's threshold writes: the
	 * marker is keyed by the canonical artifact root and the main agent id (the workers' parentId), and the controller's
	 * dependency signature carries none of that.
	 */
	let mainAgentId: string | undefined;
	const rememberMainAgent = (ctx: ExtensionContext): void => {
		if (ctx.agent.kind === "main") mainAgentId = ctx.agent.id;
	};
	/**
	 * The director's own path edits that hold the run's write table, by the host's tool call id, with what a switch of conversation
	 * needs to know about each call: whether the host started it, whether its result was seen, and whether the `message_end` of the
	 * message that carries the call was handled (`seen`). An entry leaves with its release (`releaseDirectorHolds`); the table's own
	 * entry is the hold, this is only the host's side of the story.
	 */
	const directorHolds = new Map<string, { runId: string; root: string; started: boolean; resulted: boolean; seen: boolean }>();
	/**
	 * The call ids of the assistant message whose `message_end` this handler most recently handled, and nothing older.
	 * Harmony recovery on the pinned host can deliver the recovered `message_end` before the pre-dispatch hooks: a hold
	 * committed afterwards must count as seen at once, or an unclean turn could never release it (RF1). Scoped to one
	 * message and dropped at the turn end, so many small messages never add up (RF4-5). A message too wide to remember
	 * whole records no ids: a hold committed later for one of its calls cannot be matched and is not treated as seen —
	 * the safe direction — and stays until a clean turn end names it or the switch rule applies.
	 */
	const MESSAGE_CALL_IDS_MAX = 256;
	let messageDirectorCalls: ReadonlySet<string> = new Set();
	/**
	 * Calls of the director this hook let through as no file change, kept until the host starts them: another extension may rewrite the
	 * arguments in between, and a call that only then becomes a project file write must still get its hold and notice (RF3). Cleared at
	 * the turn end and the conversation's end; bounded per message. A call whose memo was evicted is not lost: at execution start it is
	 * reclassified and, if it is a file change, held on the whole tree and told (RF3-4).
	 */
	const revisableDirectorCalls = new Map<string, { runId: string; root: string; generation: number }>();
	/** Calls whose hold this very hook committed: its answer is final and waits for nothing more (no await after the commit). */
	const committedHere = new Set<string>();
	/**
	 * Director path calls this hook refused, kept until the host reports their start or the message's turn ends. The host
	 * emits a start for a blocked call, and that is not a rewrite: the call was judged and refused, so the start must
	 * neither hold the whole tree nor claim another extension changed it (RF4-6). Only file-change calls are kept: a
	 * blocked read or message call can never be mistaken for a project write at its start.
	 */
	const refusedDirectorCalls = new Set<string>();
	/**
	 * The digest of the result-contract block (`laneContract`) a worker was last sent, so a work follow-up repeats the block only
	 * when the worker has not been sent the current one. In memory: unknown means send again. `placed` is the digest of the lane's
	 * block at its latest placement (copied to the worker when the host allocates its spawn), `sent` is by run and worker id, and
	 * `pending` holds a follow-up's digest until its call is known to have been delivered.
	 */
	const contractDigests = {
		placed: new Map<string, string>(),
		sent: new Map<string, string>(),
		pending: new Map<string, { key: string; digest: string }>(),
	};
	/** The authoritative native main-session id; a child's own id is never a Storm session. */
	const mainSessionId = (ctx: ExtensionContext): string | undefined =>
		ctx.agent.kind === "main" ? closeoutSessionId(ctx) : undefined;
	const requireSessionId = (ctx: ExtensionContext): string => {
		const id = mainSessionId(ctx);
		if (id === undefined) {
			throw new Error("Storm이 이 세션의 id를 확인하지 못했습니다. 새 대화를 연 뒤 다시 시도하세요. 아무것도 저장하지 않았습니다.");
		}
		return id;
	};
	/** This main session's Storm store; the target root is only the worktree the state describes. */
	const projectEnv = (ctx: ExtensionContext): ProjectEnv => {
		const sessionId = requireSessionId(ctx);
		return {
			cwd: ctx.cwd,
			exec,
			agentDir: pi.pi.getAgentDir(),
			pluginAgentsDir: PLUGIN_AGENTS_DIR,
			sessionId,
			discovery: liveDiscovery(ctx.agent.id, sessionId),
		};
	};
	/** A snapshot of one session's state, for delayed work that must not read whichever session is live later. */
	const envForSession = (sessionId: string, cwd: string): ProjectEnv => ({
		cwd,
		exec,
		agentDir: pi.pi.getAgentDir(),
		pluginAgentsDir: PLUGIN_AGENTS_DIR,
		sessionId,
		discovery: mainAgentId === undefined ? undefined : liveDiscovery(mainAgentId, sessionId),
	});
	/** A run's state is read under the session that admitted it, at the target the run was started on. */
	const runEnv = (run: LedgerRun): ProjectEnv => ({
		...envForSession(run.sessionId, run.root),
		discovery: run.directorId === undefined ? undefined : liveDiscovery(run.directorId, run.sessionId),
	});
	/**
	 * One native session's personal automatic-delegation policy, keyed by its own identity. A refresh that completes
	 * after the conversation changed writes nothing: the entry (and the map) it started on is gone.
	 */
	interface AutoEntry extends AutoStatus {
		task: string | undefined;
		/** Start of the live user ask, including an explicit /storm request without an automatic task. */
		turnStartedAt?: number;
		/**
		 * Identity of the live user request of this entry: every prompt and every terminal end replaces it. A handler
		 * that captured it may commit only while it is still the entry's (A2-2); a later turn's open never rides on an
		 * earlier turn's ask.
		 */
		request?: number;
		/**
		 * The director's loop paused on background work (a `willContinue` end that awaits async work). A prompt that
		 * arrives while paused is a new user message, not a continuation of the paused request.
		 */
		paused?: boolean;
		/** The turn's first ordinary prompt was handled; cleared with the request at every turn end (4.11절 2번). */
		turnOpen?: boolean;
		/**
		 * A turn of this session is open (set by the main `agent_start`, cleared at its end). A prompt that arrives
		 * while it is set is a steer inside Storm's turn, not a new user request: it never bumps `request`.
		 */
		turnLive?: boolean;
		settling?: Promise<void>;
		epoch: number;
	}
	const autos = new Map<string, AutoEntry>();
	let autoEpoch = 0;
	let autoRequestSerial = 0;
	/**
	 * The user's request ended or was replaced: clear the prompt it opened with and give the entry a new identity, so an
	 * automatic open still awaiting from the old turn is refused and undoes whatever it provisionally created (A2-2).
	 */
	function resetAutoRequest(entry: AutoEntry): void {
		entry.task = undefined;
		delete entry.turnStartedAt;
		delete entry.turnOpen;
		delete entry.turnLive;
		entry.request = ++autoRequestSerial;
	}
	const autoFor = (sessionId: string): AutoEntry => {
		const hit = autos.get(sessionId);
		if (hit) return hit;
		const entry: AutoEntry = { enabled: false, problem: undefined, task: undefined, epoch: ++autoEpoch };
		autos.set(sessionId, entry);
		return entry;
	};
	const autoOf = (ctx: ExtensionContext): AutoEntry | undefined => {
		const id = mainSessionId(ctx);
		return id === undefined ? undefined : autos.get(id);
	};
	/** What a tool host bound to `sessionId` reports, even after another conversation became live. */
	const autoSnapshot = (sessionId: string): { enabled: boolean; blocked?: string; task?: string; turnStartedAt?: number } => {
		const entry = autos.get(sessionId);
		if (entry === undefined) return { enabled: false };
		return {
			enabled: entry.enabled,
			...(entry.problem !== undefined ? { blocked: entry.problem } : {}),
			...(entry.task !== undefined ? { task: entry.task } : {}),
			...(entry.task !== undefined && entry.turnStartedAt !== undefined ? { turnStartedAt: entry.turnStartedAt } : {}),
		};
	};
	const refreshAuto = async (ctx: ExtensionContext, load?: () => Promise<ProjectState>): Promise<void> => {
		const sessionId = mainSessionId(ctx);
		if (sessionId === undefined) return;
		const entry = autoFor(sessionId);
		const epoch = entry.epoch;
		const current = (): boolean => autos.get(sessionId) === entry && entry.epoch === epoch;
		let state: ProjectState;
		try {
			state = await (load ? load() : loadProjectState(projectEnv(ctx)));
		} catch {
			// A failed load cannot prove consent was withdrawn for the same conversation; on a changed one the entry is
			// already gone and this writes nothing.
			if (current()) {
				if (entry.enabled) entry.problem = "팀 설정을 확인하지 못했습니다. /storm 으로 확인하세요.";
			}
			return;
		}
		if (!current()) return;
		entry.problem = teamProblem(state) ?? modeProblem(ctx);
		try {
			const enabled = await readAutoDelegation(state.sessionDir);
			if (current()) entry.enabled = enabled;
		} catch {
			// An unreadable consent file is not an opt-out. Keep the last enabled guard.
		}
	};
	const repoFor = (ctx: ExtensionContext): Promise<RepoIdentity> => {
		const hit = repoByCwd.get(ctx.cwd);
		if (hit) return hit;
		const repo = resolveRepo(ctx.cwd, exec);
		repoByCwd.set(ctx.cwd, repo);
		repo.catch(() => repoByCwd.delete(ctx.cwd));
		return repo;
	};
	/**
	 * The scope the agents ledger uses to keep one conversation's workers apart. Main: the run's captured store when
	 * one is live, else this session's own store. Child: only the run its parent admitted; undefined never falls back.
	 */
	const agentScope = (ctx: ExtensionContext): string | undefined => {
		if (ctx.agent.kind === "sub") return childLedger(ctx)?.sessionDir;
		const id = mainSessionId(ctx);
		if (id === undefined) return undefined;
		// A run that has not finished draining may still be this controller's, but it is authority only for the
		// session that admitted it. A switched conversation reads its own store, never the old run's scope.
		const run = getLedgerRun(runs.runId());
		if (run !== undefined && run.sessionId === id) return run.sessionDir;
		try {
			return sessionStoreDir(pi.pi.getAgentDir(), id);
		} catch {
			return undefined;
		}
	};
	/**
	 * The session state behind an event: a main session reads its own store, a child only the run its parent admitted.
	 * A bare child has no Storm session; undefined is a fail-closed answer, never a cwd or "most recent session" guess.
	 */
	const stateForEvent = (ctx: ExtensionContext): Promise<ProjectState | undefined> => {
		if (ctx.agent.kind === "main") {
			const id = mainSessionId(ctx);
			return id === undefined ? Promise.resolve(undefined) : stateCache.get(projectEnv(ctx));
		}
		const ledger = childLedger(ctx);
		return ledger === undefined ? Promise.resolve(undefined) : stateCache.get(runEnv(ledger));
	};

	/** Read on every use: these settings may change during a session, and only status and setup ask. */
	const ompSettings = (): Promise<ExplicitSettings> => readExplicitSettings(exec, ompBinary());
	/**
	 * The live host's task-isolation capability. A running omp exposes effective settings directly, so ordinary
	 * spawns pay nothing; a host that cannot expose them falls back to one cached `omp config list` read per run,
	 * never one subprocess per spawn. Unknown fields stay absent: they are not proof that isolation is off.
	 */
	let isolationHostCache: { runId: string; load: Promise<TaskIsolationHost> } | undefined;
	const isolationHost = (runId: string): Promise<TaskIsolationHost> => {
		const live = liveIsolationSettings();
		if (live.isolationEnabled !== undefined) {
			return Promise.resolve({
				enabled: live.isolationEnabled,
				...(live.isolationApply !== undefined ? { apply: live.isolationApply } : {}),
			});
		}
		if (isolationHostCache?.runId === runId) return isolationHostCache.load;
		const load = readExplicitSettings(exec, ompBinary()).then(settings => ({
			...(settings.isolationEnabled !== undefined ? { enabled: settings.isolationEnabled } : {}),
			...(settings.isolationApply !== undefined ? { apply: settings.isolationApply } : {}),
		}));
		isolationHostCache = { runId, load };
		return load;
	};

	/**
	 * The host's isolation facts at dispatch (A1-3): the live settings when this host exposes them, else a settings
	 * read made now — never the placement's per-run cache, which is exactly what a changed setting would not update.
	 */
	const isolationAtDispatch = async (): Promise<TaskIsolationHost> => {
		const live = liveIsolationSettings();
		if (live.isolationEnabled !== undefined || live.isolationApply !== undefined) {
			return {
				...(live.isolationEnabled !== undefined ? { enabled: live.isolationEnabled } : {}),
				...(live.isolationApply !== undefined ? { apply: live.isolationApply } : {}),
			};
		}
		try {
			const settings = await readExplicitSettings(exec, ompBinary());
			return {
				...(settings.isolationEnabled !== undefined ? { enabled: settings.isolationEnabled } : {}),
				...(settings.isolationApply !== undefined ? { apply: settings.isolationApply } : {}),
			};
		} catch {
			return {};
		}
	};

	/** The registry's credential lookup for one team selector: the spawn gate and the preflight report ask the same way. */
	const credentialLookup = (ctx: ExtensionContext) => async (selector: string): Promise<boolean> => {
		const slash = selector.indexOf("/");
		const model = slash < 0 ? undefined : ctx.modelRegistry.find(selector.slice(0, slash), selector.slice(slash + 1));
		// A model the registry does not know cannot be resolved by omp either.
		if (model === undefined) return false;
		return Boolean(await ctx.modelRegistry.getApiKey(model, closeoutSessionId(ctx)));
	};

	/** What the preflight report reads from this host; every read is made when a report is gathered (`report/preflight.ts`). */
	const preflightHost = (ctx: ExtensionContext): PreflightHost => ({
		modes: () => {
			const modes = ctx.sessionModes;
			if (!modes) return undefined;
			try {
				return modes.getState();
			} catch {
				return "unreadable";
			}
		},
		// The values a dispatch reads (enabled, apply) win over the scoped snapshot, which adds merge, backend and commits.
		isolation: async () => ({ ...liveIsolationPolicy(), ...(await isolationAtDispatch()) }),
		maxConcurrency: liveTaskMaxConcurrency,
		workerThreads: liveTaskWorkerThreads,
		credentials: selectors => probeCredentialsDetailed(selectors, credentialLookup(ctx)),
		integration: integrationCapable,
		webSearch: () => webSearchRoute(scopedSettings()),
	});

	/** Profile dir for the persisted worker admission bridge; a host failure is a closed failure, not a fallback. */
	const workerAdmissionAgentDir = (): string => pi.pi.getAgentDir();
	/**
	 * Writes a run's marker once, at its start, so no spawn pays for the first write. A store that cannot take it is not
	 * a reason to fail the start, but it is said now: every spawn of the run would be refused for the same cause, and the
	 * user can release it before the director plans around refusals. The first admission writes it again and refuses the
	 * spawn closed with the real cause if the store still cannot hold it.
	 */
	const markRunStarted = (ctx: ExtensionContext, runId: string | undefined): void => {
		if (runId === undefined) return;
		const run = getLedgerRun(runId);
		if (run === undefined || run.artifactsDir === undefined) return;
		void ensureWorkerRunMarker({
			agentDir: workerAdmissionAgentDir(),
			artifactRoot: run.artifactsDir,
			parentId: ctx.agent.id,
			runId,
			sessionId: run.sessionId,
			sessionDir: run.sessionDir,
			repoId: run.repoId,
			targetRoot: run.root,
		}).catch((error: unknown) => {
			const cause = error instanceof Error && error.message !== "" ? error.message : "프로필 경로와 권한을 확인하세요";
			try {
				// The write settles after the start returned: the session may have moved on, and a stale context may refuse.
				if (ctx.hasUI) ctx.ui.notify(`Storm이 이 실행의 워커 권한 표시를 프로필에 쓰지 못해, 이대로면 워커 스폰이 [storm:admission-store]로 거절됩니다: ${cause}`, "warning");
			} catch {
				// The first spawn still refuses with the same cause.
			}
		});
	};
	const revokeWorkerAdmissionsFor = async (match: { runId?: string; sessionId?: string }): Promise<void> => {
		try {
			await revokeWorkerAdmissions(workerAdmissionAgentDir(), match);
		} catch {
			// Revocation is defensive; the child's next write still fails closed if the store is unreadable.
		}
	};
	const policyFromAdmission = (record: WorkerAdmissionRecord): LanePolicy => {
		switch (record.policy.kind) {
			case "paths":
				return { kind: "paths", paths: [...record.policy.paths], reason: record.policy.reason };
			case "read":
				// An old record has no `shell`: it reads as a plain reader, which refuses the shell (fails safe).
				return { kind: "read", reason: record.policy.reason, ...(record.policy.shell === true ? { shell: true as const } : {}) };
			case "private":
				// An old record has no `read`: it was admitted as a private writer and keeps that meaning.
				return { kind: "private", reason: record.policy.reason, ...(record.policy.read === true ? { read: true as const } : {}) };
			case "unknown":
				return { kind: "unknown", reason: record.policy.reason };
			case "blocked":
				return { kind: "blocked", reason: record.policy.reason };
		}
	};
	const authorityFromAdmission = (record: WorkerAdmissionRecord, checkout?: string): AgentAuthority => ({
		policy: policyFromAdmission(record),
		root: checkout ?? record.targetRoot,
		...(checkout === undefined ? {} : { checkout }),
		...(record.lane === undefined ? {} : { lane: record.lane }),
		...(record.hold === undefined ? {} : { hold: record.hold }),
		runId: record.runId,
	});
	/**
	 * A child's actual authority. The persisted admission is authoritative for every non-read tool, so a rebound
	 * module and a worker-homed child enforce the same policy as the parent; an invalid/revoked record denies, a
	 * genuinely absent one leaves unrelated native work alone.
	 */
	const childWorkerAuthority = async (
		ctx: ExtensionContext,
	): Promise<{ kind: "unmanaged" } | { kind: "authorized"; authority: AgentAuthority } | { kind: "denied"; reason: string }> => {
		const artifacts = artifactsOf(ctx);
		const workerKey = authorityKey(artifacts, ctx.agent.id);
		const inMemory = agentAuthorities.get(workerKey);
		const stagedBefore = hubReopens.get(workerKey);
		try {
			const resolved = await resolveWorkerAdmission({
				agentDir: workerAdmissionAgentDir(),
				artifactRoot: artifacts,
				parentId: ctx.agent.parentId,
				childId: ctx.agent.id,
				childSessionId: closeoutSessionId(ctx),
				childCwd: ctx.cwd,
			});
			// A legacy hub preflight may have persisted a new record but not yet admitted the turn. A late or failed
			// cleanup must not make that staged record usable, even if the store is still readable.
			const staged = hubReopens.get(workerKey) ?? stagedBefore;
			if (staged !== undefined && (resolved.kind !== "authorized" || resolved.record.runId === staged.prior.runId)) {
				return { kind: "denied", reason: "직접 지시의 새 쓰기 권한이 승인되지 않았습니다." };
			}
			if (resolved.kind === "authorized") {
				const authority = authorityFromAdmission(resolved.record, resolved.checkout);
				agentAuthorities.set(workerKey, authority);
				return { kind: "authorized", authority };
			}
			if (resolved.kind === "denied") return { kind: "denied", reason: resolved.reason };
			// Without the persisted record a private lane has no exact checkout to bind; the in-memory target root is
			// the integrated tree, so using it would permit parent writes. Fail closed instead.
			if (inMemory === undefined) return { kind: "unmanaged" };
			if (inMemory.policy.kind === "private") {
				return { kind: "denied", reason: "격리 워커의 체크아웃 권한 기록을 확인하지 못했습니다" };
			}
			return { kind: "authorized", authority: inMemory };
		} catch {
			return { kind: "denied", reason: "자식 실행 권한을 확인하지 못했습니다" };
		}
	};
	/**
	 * The child's own entry claim: before its first provider request, a managed private attempt must read the
	 * prepared admission, bind its actual `ctx.cwd` and Git admin through A, and let B verify any integrated input
	 * bytes. Missing proof stops the child; a claim is recorded once per attempt and handed to A's capture.
	 */
	const integrationChildEntry = async (event: unknown, ctx: ExtensionContext): Promise<{ block: true; reason: string } | { dispatchId: string; guard: string; workerTurnToken?: string }> => {
		const refuse = (reason: string) => ({ block: true as const, reason: `[storm:integration] ${reason}` });
		if (!isRecord(event) || event.guard !== INTEGRATION_GUARD_BUILD || !isRecord(event.parent) || !isRecord(event.agent) ||
			!isRecord(event.checkout) || !isRecord(event.sessionFileIdentity) || ctx.agent.kind !== "sub") {
			return refuse("호스트의 정확한 자식 진입 신원을 확인하지 못했습니다.");
		}
		if (event.workerTurn !== undefined) {
			if (!managedPool) return refuse("이 호스트는 관리 워커의 도구·비용·종료 경계를 모두 증명하지 않습니다.");
			const scope = parseWorkerTurnScope(event.workerTurn);
			const sessionFile = sessionFileOf(ctx);
			const actorSessionId = closeoutSessionId(ctx);
			if (!scope || sessionFile === undefined || actorSessionId === undefined) return refuse("관리 워커의 정확한 세션과 턴을 확인하지 못했습니다.");
			const bound = await managedStorage().bind({
				ctx, event, scope, actorSessionId, sessionFile,
				window: integrationWindow(undefined),
				// The host checks the exact live owning grant again after the acknowledgement and before dispatch.
				live: () => closeoutSessionId(ctx) === scope.actorSessionId
					? { ok: true }
					: { ok: false, reason: "관리 워커의 세션이 바뀌었습니다." },
			});
			if (bound.kind === "unknown") return refuse(bound.problem.reason);
			managedChild = bound.value;
			return { dispatchId: scope.dispatchId, guard: scope.guard, workerTurnToken: scope.token };
		}
		const agentDir = workerAdmissionAgentDir();
		const read = await readWorkerAdmission({
			agentDir, artifactRoot: artifactsOf(ctx), parentId: ctx.agent.parentId, childId: ctx.agent.id,
		});
		if (!threadPolicy.onHostMainThread()) {
			// This guard runs before the usual provider hook that reports D5. Publish the exact stopped attempt
			// before returning, so task/wait can distinguish it from an unexplained withdrawn admission.
			if (read.kind === "record" && read.record.policy.kind === "private" &&
				event.parent.agentId === ctx.agent.parentId && event.agent.id === ctx.agent.id) {
				await recordWorkerStop(agentDir, {
					key: read.key, runId: read.record.runId, childId: ctx.agent.id, attempt: read.record.attempt, reason: "pooled-thread",
				});
			}
			return refuse(threadPolicy.workerStopNotice(ctx.agent.name, "pooled-thread"));
		}
		// Structured cloning across the worker service does not preserve Object.freeze. D5 denies pooled entry before
		// consulting the proof used to allow a same-thread entry; it never loosens that positive test.
		const dispatch = guardedDispatch(event);
		if (dispatch.kind === "unknown") return refuse(dispatch.problem.reason);
		const ledger = childLedger(ctx);
		const ports = boundIntegrationRuntime(ledger?.sessionDir);
		if (ledger === undefined || ports === undefined) return refuse("격리 디스패치의 감독 실행과 가드를 결속하지 못했습니다.");
		if (read.kind !== "record" || read.record.runId !== ledger.runId || read.record.policy.kind !== "private") {
			return refuse("이 자식의 격리 권한 기록을 찾을 수 없습니다.");
		}
		const prepared = await ports.admission.readPrepared({ key: read.key, attempt: read.record.attempt });
		if (prepared.kind === "unknown") return refuse(prepared.problem.reason);
		const admission = prepared.value;
		const sessionFile = sessionFileOf(ctx);
		if (sessionFile === undefined || sessionFile !== event.sessionFile || event.checkout.isolated !== true || event.checkout.cwd !== ctx.cwd) {
			return refuse("자식 세션 파일이나 실제 격리 작업 경로가 호스트 진입 신원과 다릅니다.");
		}
		const [fileIdentity, checkout] = await Promise.all([spaceIdentityOf(sessionFile), spaceIdentityOf(ctx.cwd)]);
		const ref = AgentRegistry.global().get(ctx.agent.id);
		const registryInstance = ref?.session?.instanceKey;
		if (ref?.kind !== "sub" || registryInstance === undefined || fileIdentity === undefined || checkout === undefined ||
			ref.sessionFile !== sessionFile || ref.parentId !== admission.director.parentId || ref.parentSessionKey !== admission.director.sessionInstance ||
			event.parent.agentId !== ref.parentId || event.parent.sessionKey !== ref.parentSessionKey ||
			event.agent.id !== ctx.agent.id || event.agent.sessionKey !== registryInstance || event.agent.generation !== ref.generation ||
			event.sessionFileIdentity.device !== fileIdentity.device || event.sessionFileIdentity.inode !== fileIdentity.inode ||
			event.checkout.device !== checkout.device || event.checkout.inode !== checkout.inode ||
			dispatch.value.token !== admission.policy.backendProofId || dispatch.value.backend !== admission.policy.backendSetting ||
			dispatch.value.slotPath !== admission.slot.slotPath ||
			dispatch.value.definition.digest !== admission.approvedDefinitionDigest || admission.item.handle !== ctx.agent.id) {
			return refuse("격리 디스패치, 정의, 레지스트리 세대 또는 물리 체크아웃이 감독이 승인한 기록과 다릅니다.");
		}
		const entry: ObservationIdentity = {
			registryInstance, generation: ref.generation, childSessionFile: fileIdentity,
			...(sessionFile === fileIdentity.canonicalPath ? {} : { hostSessionFile: sessionFile }),
		};
		const claim = await ports.admission.claimAtEntry({
			admission, worker: read.record, entry, childCwd: ctx.cwd, guardBuild: INTEGRATION_GUARD_BUILD,
			live: () => {
				const current = getLedgerRun(ledger.runId);
				if (current !== ledger || current.closing) return { ok: false, reason: "실행이 끝났거나 닫혀 격리 진입을 허용하지 않았습니다." };
				const spend = spendSendBlock(ledger.runId);
				return spend === undefined ? { ok: true } : { ok: false, reason: spend };
			},
			verifyInputs: (claim, inputs) => ports.delta.verifyCheckoutInputs(claim, inputs, integrationWindow(undefined)),
		});
		if (claim.kind === "unknown") return refuse(claim.problem.reason);
		if (claim.value.checkout.device !== checkout.device || claim.value.checkout.inode !== checkout.inode) {
			return refuse("권한 기록을 쓰는 사이 실제 자식 체크아웃이 바뀌었습니다.");
		}
		ports.capture.observeClaim(entry, claim.value);
		return { dispatchId: dispatch.value.token, guard: INTEGRATION_GUARD_BUILD };
	};
	if (integrationCapable) {
		// The npm 19.2.1 declaration predates the guarded event; the native capability proves the compatible overload.
		const onEntry = pi.on as unknown as (name: "subagent_entry", handler: typeof integrationChildEntry) => void;
		onEntry.call(pi, "subagent_entry", integrationChildEntry);
	}

	/** The child's own settled turn/switch closes its current attempt; a follow-up admission opens the next one. */
	const closeChildWorkerAdmission = async (ctx: ExtensionContext): Promise<void> => {
		if (managedChild !== undefined) return; // The director closes the exact attempt only on the host's typed end.
		try {
			const read = await readWorkerAdmission({
				agentDir: workerAdmissionAgentDir(),
				artifactRoot: artifactsOf(ctx),
				parentId: ctx.agent.parentId,
				childId: ctx.agent.id,
			});
			if (read.kind !== "record") return;
			await endWorkerAdmission(
				workerAdmissionAgentDir(),
				read.key,
				read.record.attempt,
				closeoutSessionId(ctx),
			);
		} catch {
			// A failed close leaves the record for the parent's run-end revocation.
		}
	};
	/**
	 * The native ask gate for a managed director. It runs before the host opens a form: a marked genuine decision is
	 * left to the host unchanged, while a routine, malformed or repeated question is declined as tool feedback so the
	 * director keeps working. The marker is coordination only; it grants no approval and replaces no host permission.
	 */
	const mainAskGate = (
		ctx: ExtensionContext,
		input: unknown,
		autoOn: boolean,
		runId: string | undefined,
	): { block: true; reason: string } | undefined => {
		const sessionId = mainSessionId(ctx);
		if (sessionId === undefined) return undefined;
		// Auto work is gated before, during and after its run. A manual run is gated only while it is this session's.
		if (!autoOn && (runId === undefined || getLedgerRun(runId)?.sessionId !== sessionId)) return undefined;
		if (!ctx.hasUI) {
			return {
				block: true,
				reason: "[storm:ask-no-ui] 이 호스트에는 사용자 폼 UI가 없어 관리 실행의 native ask를 열 수 없습니다. 결정에 의존하지 않는 범위 안 작업을 먼저 끝내고, 막히면 선택지와 진행 상황을 최종 답변이나 감독 보고에 남기세요. native ask를 다시 호출해도 폼은 열리지 않습니다.",
			};
		}
		const checked = decisionAsk(input);
		if (!checked.ok) {
			const tag = checked.code === "default" ? "ask-default" : "ask-contract";
			return {
				block: true,
				reason: `[storm:${tag}] 이번 사용자 요청에서 이미 승인된 범위의 작업은 확인 질문이 필요 없습니다. 네이티브 ask는 실제 사용자 결정에만 쓰고, MAIN <form> 태그에 data-storm-decision="<stable-key>"와 data-storm-reason(scope-change, irreversible-action, user-choice 중 정확히 하나)을 넣으세요. 결정에 의존하지 않는 작업을 먼저 끝내고 같은 결정은 이번 요청에서 한 번만 물으세요. ${checked.detail}`,
			};
		}
		const remembered = decisions.remember(sessionId, sessionGeneration, checked.ask.key, checked.ask.reason);
		if (remembered.status === "recorded") return undefined;
		if (remembered.status === "full") {
			return {
				block: true,
				reason: "[storm:ask-limit] 이번 사용자 요청의 결정 기록 한도에 도달해 새 결정을 더 기록할 수 없습니다. 이미 물은 결정을 다시 요청하지 말고, 범위 안 작업을 계속하거나 선택지와 진행 상황을 감독 보고에 남기세요. 타임아웃·취소는 동의가 아닙니다.",
			};
		}
		return {
			block: true,
			reason: `[storm:ask-repeat] 이번 사용자 요청에서 이미 결정('${checked.ask.key}', ${remembered.reason})을 물었습니다. 같은 승인을 다시 요청하지 말고, 이전 답이나 취소·타임아웃을 그대로 상태로 두고 범위 안 작업을 계속하거나 막힘을 보고하세요. 타임아웃·취소는 동의가 아닙니다.`,
		};
	};

	/**
	 * Parent side: write the exact admission before returning from the spawn hook.
	 */
	const persistChildAdmission = async (input: {
		ctx: ExtensionContext;
		run: LedgerRun;
		artifacts: string | undefined;
		childId: string;
		lane?: PlanLane;
		authority: AgentAuthority;
		/** The write reservation behind this attempt (R7), written by the main-session hook only. */
		hold?: string;
		/** What this worker's role (and trial, when the spawn was routed to one) approves: the snapshot its own check reads on any thread. */
		approved: ReadonlyArray<{ selector: string; effort?: Effort }>;
	}): Promise<{ key: string; record: WorkerAdmissionRecord }> => {
		const hold = input.hold ?? input.authority.hold;
		// Through the same key a reservation's end revokes under: an older end never interleaves with this newer write.
		return serialized(admissionKey(input.run.runId, input.childId), async () => {
			const saved = await persistWorkerAdmission({
				agentDir: workerAdmissionAgentDir(),
				artifactRoot: input.artifacts,
				parentId: input.ctx.agent.id,
				...(input.run.directorId === undefined ? {} : { directorId: input.run.directorId }),
				childId: input.childId,
				runId: input.run.runId,
				sessionId: input.run.sessionId,
				sessionDir: input.run.sessionDir,
				repoId: input.run.repoId,
				targetRoot: input.run.root,
				...(input.lane === undefined ? {} : { lane: input.lane.name }),
				policy: input.authority.policy,
				...(hold === undefined ? {} : { hold }),
				...(input.approved.length === 0 ? {} : { approved: input.approved }),
			});
			// The record is the proof for a child on any thread; this run's own memory of what it admitted is what proves
			// a worker whose record is later lost is not admitted again as if for the first time (RF4-1).
			admittedChildren.set(`${input.run.runId}\u0000${input.childId}`, true);
			return saved;
		});
	};
	/**
	 * Parent side: reopen a follow-up with a new attempt whose approved snapshot is the one the decision that admitted this
	 * worker wrote, read from that worker's own admission — never rebuilt from the run's starting configuration (RF3-2).
	 * A worker this run admitted whose record is gone is refused: nothing is rebuilt for it, and the director starts a
	 * fresh worker (RF4-1). A reused agent this run never admitted has no earlier decision: this follow-up is its first
	 * admission and uses the entries the user's approval gives for its role now, as a new spawn would.
	 */
	const reopenChildAdmission = async (input: {
		ctx: ExtensionContext;
		run: LedgerRun;
		artifacts: string | undefined;
		childId: string;
		lane?: PlanLane;
		authority: AgentAuthority;
		/** The write reservation behind this attempt (R7), written by the main-session hook only. */
		hold?: string;
		/** The live approval for this agent's role: read now, never the run's starting list. A failed read names its cause. */
		approved: () => Promise<{ ok: true; entries: ReadonlyArray<{ selector: string; effort?: Effort }> } | { ok: false; reason: string }>;
		hub?: { prior: WorkerAdmissionRecord; blocked: () => string | undefined; writing: () => void };
		previous?: Pick<WorkerAdmissionRecord, "key" | "attempt">;
	}): Promise<{ ok: true; record: WorkerAdmissionRecord } | { ok: false; reason: string }> => {
		return serialized(admissionKey(input.run.runId, input.childId), async () => {
			const read = await readWorkerAdmission({
				agentDir: workerAdmissionAgentDir(),
				artifactRoot: input.artifacts,
				parentId: input.ctx.agent.id,
				childId: input.childId,
			});
			if (read.kind === "invalid") {
				return { ok: false as const, reason: "이 워커의 실행 기록을 읽지 못해 후속 작업의 모델 승인을 확인할 수 없습니다. 실행 상태를 확인한 뒤 다시 보내세요." };
			}
			if (input.hub !== undefined && (read.kind !== "record" || read.key !== input.hub.prior.key ||
				read.record.attempt !== input.hub.prior.attempt || read.record.runId !== input.run.runId || read.record.stop !== undefined ||
				(read.record.endedAt === undefined && read.record.revokedAt === undefined))) {
				return { ok: false as const, reason: "직접 지시를 확인하는 사이 워커의 승인 기록이 바뀌었습니다. 다시 지시하세요." };
			}
			if (input.previous !== undefined && (read.kind !== "record" || read.key !== input.previous.key ||
				read.record.attempt !== input.previous.attempt || read.record.runId !== input.run.runId ||
				read.record.endedAt === undefined || read.record.revokedAt !== undefined)) {
				return { ok: false as const, reason: "네이티브 종료가 확인된 이전 워커 시도에만 후속 작업을 보낼 수 있습니다." };
			}
			const frozen = input.previous !== undefined && read.kind === "record" ? read.record : undefined;
			if (frozen !== undefined && (frozen.policy.kind !== "private" || input.authority.policy.kind !== "private" ||
				input.authority.policy.reason !== frozen.policy.reason)) {
				return { ok: false as const, reason: "격리 워커의 이전 승인 범위가 현재 지시와 다릅니다." };
			}
			const spawned = runSpawns(input.run.runId).some(spawn => spawn.spawnKey === input.childId && spawn.outcome !== "blocked");
			const known = spawned || admittedChildren.has(`${input.run.runId}\u0000${input.childId}`);
			if (read.kind === "missing") {
				if (known) {
					return { ok: false as const, reason: "이 워커의 승인 기록이 남아 있지 않습니다(정리되었거나 사라졌습니다). 이 실행이 이미 승인한 워커를 다른 모델 목록으로 다시 승인하지 않습니다. 새 워커를 시작하세요." };
				}
			} else if (known && read.record.runId !== input.run.runId) {
				return { ok: false as const, reason: "이 워커의 승인 기록이 다른 실행의 것입니다. 실행 상태가 섞였으니 새 워커를 시작하세요." };
			}
			const prior = read.kind === "record" && read.record.runId === input.run.runId ? read.record.approved : undefined;
			if (read.kind === "record" && read.record.runId === input.run.runId && (prior === undefined || prior.length === 0)) {
				return { ok: false as const, reason: "이 워커의 승인 모델 기록이 남아 있지 않아 후속 작업을 보내지 않았습니다. 실행을 새로 시작하세요." };
			}
			const approved = prior === undefined ? await input.approved() : { ok: true as const, entries: prior.map(entry => ({ selector: entry.selector, ...(entry.effort === undefined ? {} : { effort: entry.effort as Effort }) })) };
			if (!approved.ok) return { ok: false as const, reason: approved.reason };
			if (approved.entries.length === 0) {
				return { ok: false as const, reason: "이 워커의 승인 모델 기록이 남아 있지 않아 후속 작업을 보내지 않았습니다. 실행을 새로 시작하세요." };
			}
			const lane = frozen === undefined ? input.lane?.name : frozen.lane;
			const hold = frozen === undefined ? input.hold : frozen.hold;
			if (input.hub !== undefined) {
				const blocked = input.hub.blocked();
				if (blocked !== undefined) return { ok: false as const, reason: blocked };
				input.hub.writing();
			}
			const saved = await persistWorkerAdmission({
				agentDir: workerAdmissionAgentDir(),
				artifactRoot: input.artifacts,
				parentId: input.ctx.agent.id,
				...(input.run.directorId === undefined ? {} : { directorId: input.run.directorId }),
				childId: input.childId,
				runId: input.run.runId,
				sessionId: input.run.sessionId,
				sessionDir: input.run.sessionDir,
				repoId: input.run.repoId,
				targetRoot: input.run.root,
				...(lane === undefined ? {} : { lane }),
				policy: input.authority.policy,
				...(hold === undefined ? {} : { hold }),
				approved: approved.entries.map(entry => ({ selector: entry.selector, ...(entry.effort === undefined ? {} : { effort: entry.effort }) })),
				...(frozen === undefined ? {} : { replaceEnded: frozen }),
			});
			// The hub caller rechecks the run before recording a successful admission; a late write must not restore its state.
			if (input.hub === undefined) admittedChildren.set(`${input.run.runId}\u0000${input.childId}`, true);
			return { ok: true as const, record: saved.record };
		});
	};

	/** The last run shown live; its child admissions close when finalization reports no run. */
	let liveRunId: string | undefined;
	/** A main turn opened and its first request has not yet confirmed the hidden round it was sent for (6.5절). */
	let roundCheckDue = false;
	const runs = new RunController({
		pi: { sendUserMessage: pi.sendUserMessage, sendMessage: pi.sendMessage.bind(pi), getActiveTools: () => pi.getActiveTools?.() },
		handoffContract: () => DECISION_INSTRUCTION,
		integration: boundIntegrationRuntime,
		// Esc revokes what the interrupted turn only placed: the extension frees each call's slot and spawn handles.
		onRevoked: (runId, revoked) => {
			for (const callId of revoked.callIds) releaseFailedCall(runId, callId, revoked.handles);
		},
		authorizeWorkerTurn: (attempt, rawTurn) => {
			const turn = parseWorkerTurnScope(rawTurn);
			if (!managedPool || turn === undefined) return false;
			const grant = managedGrants.get(turn.runId)?.get(turn.agentId);
			const admission = grant?.admission;
			if (!grant || !admission || grant.endedToken !== undefined || turn.kind !== grant.kind ||
				turn.admissionKey !== admission.workerAdmission.key || turn.admissionAttempt !== grant.attempt ||
				(turn.kind === "first" && turn.dispatchId !== admission.key.dispatch) ||
				turn.guard !== admission.policy.guardBuild || turn.parentAgentId !== admission.director.parentId ||
				turn.ownerSessionId !== admission.director.sessionId || turn.ownerInstanceKey !== admission.director.sessionInstance ||
				grant.expiresAt <= Date.now() || !grant.live().ok) return false;
			return checkChildModelAgainst(grant.models, {
				provider: attempt.provider, id: attempt.model,
				...(attempt.effort === undefined ? {} : { effort: attempt.effort }),
			}).ok;
		},
		ui: ctx => createUiPort(pi, ctx),
		loadState: async ctx => {
			rememberMainAgent(ctx);
			return loadProjectState(projectEnv(ctx));
		},
		now: Date.now,
		agents: (runId, sessionDir) => listAgents({ runId, scope: sessionDir }),
		settleEnds: runId => settleEndRevokes(runId),
		// R15: at the limit the marker on disk carries the close; a worker reads it before its own tools and requests. A
		// run that never admitted a worker has no marker and nothing to close; every other failure is thrown so the
		// controller's own notice names it (a close no worker can read is the hole this exists to prevent).
		closeSpend: async (runId, onExceed) => {
			const run = getLedgerRun(runId);
			const parentId = run?.directorId;
			if (run === undefined || parentId === undefined) {
				throw new Error("실행의 관리 표시 위치를 확인하지 못했습니다");
			}
			const closed = await closeWorkerSpend({
				agentDir: workerAdmissionAgentDir(),
				artifactRoot: run.artifactsDir,
				parentId,
				runId,
				onExceed,
			});
			if (!closed.ok) throw new Error(closed.reason);
		},
		tree: (root, base) => treeAgainst(exec, root, base),
		exec,
		// Cleanup inventory only: the janitor passes the session it is sweeping, never a process-wide view.
		ledger: sessionDir => listAgents({ scope: sessionDir }),
		agentDir: pi.pi.getAgentDir(),
		timings,
		// The approved write authority of each lane, for the line that says which writing lanes the write order now lets start.
		lanePolicies: async (runId, plan) => {
			const ledger = getLedgerRun(runId);
			if (ledger === undefined) return undefined;
			const state = await stateCache.get(runEnv(ledger));
			if (state.config.status !== "ok") return undefined;
			const view = await policiesForPlan(plan, state.config.config, state.shadows, ledger.root, false);
			return view.ok ? view : undefined;
		},
		live: (ctx, run, integration, finished) => {
			if (run) {
				liveRunId = run.runId;
				showRunStatus(ctx, run, runs.phase(), integration);
				return;
			}
			const ended = liveRunId;
			liveRunId = undefined;
			desiredProof = undefined;
			if (ended !== undefined) {
				managedGrants.delete(ended);
				for (const [callId, proposal] of wakeProposals) {
					if (proposal.previous.admission.key.runId === ended) wakeProposals.delete(callId);
				}
				void revokeWorkerAdmissionsFor({ runId: ended });
				for (const key of adoptedStops.keys()) if (key.startsWith(`${ended}\0`)) adoptedStops.delete(key);
				for (const key of admittedChildren.keys()) if (key.startsWith(`${ended}\0`)) admittedChildren.delete(key);
				for (const [key, baseline] of reviewerBaselines) if (baseline.runId === ended) reviewerBaselines.delete(key);
				endRevokes.delete(ended);
				dropUserTurns(ended);
			}
			if (integrationClosing) disposeIntegration();
			// Finalization already dropped the controller's keys; the session's records only existed to close them.
			openWaits.clear();
			const idle = () => { void syncSession(ctx).catch(() => undefined); };
			if (finished === undefined) {
				liveStatus.clear();
				idle();
			} else liveStatus.finish(ctx, finished, idle);
		},
	});

	const composeIntegration = (sessionDir: string): void => {
		if (!integrationCapable || integrationClosing || boundIntegrationRuntime(sessionDir) !== undefined) return;
		const admission = new IntegrationAdmissionStore({ agentDir: workerAdmissionAgentDir() });
		const journal = new IntegrationJournal({ sessionDir });
		const delta = new GitDelta({ bytes: admission.artifacts });
		const writer = new IntegrationWriter({ journal, bytes: admission.artifacts, delta });
		const capture = new IsolationCapture({
			artifacts: admission.artifacts,
			journal,
			delta,
			registry: () => AgentRegistry.global(),
			onNativeEnded: async frozen => {
				const released = await admission.releaseSlot(frozen.slot, "native-ended");
				if (!released.ok) throw new Error(released.problem.reason);
			},
			publish: update => runs.observe(update),
		});
		const ports = {
			admission, capture, journal, delta, writer,
			settleCapture: (runId, window) => capture.drain(runId, window),
			controller: {
				project: (query, window) => runs.project(query, window, sessionDir),
				select: input => input.live.audit.director.sessionDir === sessionDir
					? runs.select(input)
					: Promise.resolve({ kind: "refused", problem: { code: "run-foreign", reason: "이 세션의 통합 선택이 아닙니다." } }),
				observe: update => runs.observe(update),
				reconcile: (input, window) => runs.reconcile(input, window),
			},
			attempt: runs,
			view: { formatIntegrationCandidates, formatIntegrationSelection },
		} satisfies IntegrationRuntimePorts;
		capture.start();
		ownedIntegration.set(sessionDir, ports);
		bindIntegrationRuntime(sessionDir, ports);
	};

	/**
	 * Host-attested attempt capture for this session. The controller keeps the lane contract, pre-write baseline and
	 * RunRecord.results; the collector only binds native ids and captures exact host-named artifacts. It subscribes to
	 * the process-global AgentRegistry lazily on the first contract-bearing lane and stops with the run.
	 */
	const attempts = new AttemptCollector({
		port: {
			prepare: input => runs.prepareAttempt(input),
			settle: input => {
				const owner = getLedgerRun(input.runId);
				if (owner !== undefined) ownedIntegration.get(owner.sessionDir)?.capture.noteSettlement(input);
				return runs.settleAttempt(input);
			},
			discard: input => runs.discardAttempt(input),
			close: input => runs.closeUndeliveredAttempt(input),
			// A delivery no dispatch of this run was waiting for (a woken worker, a lane without declared results): kept in the
			// record and told to the director in one line; it is never a result row and never acceptance.
			unplanned: input => runs.noteUnplannedDelivery(input),
		},
		registry: () => AgentRegistry.global(),
		// B5: the canonical target of the attempt's own run, read by run id — never the current run after an await.
		targetRoot: attempt => getLedgerRun(attempt.runId)?.root,
	});

	// A worker's write authority ends with the reservation that stood behind it. The run's lane table reports each end
	// (a settled turn, a refused or cancelled spawn, a failed call), and the persisted admission is revoked for exactly that
	// child and only what was written before the end was noticed, so a follow-up that already wrote a newer attempt keeps it.
	// Only the session whose controller owns the run acts; the revoke goes through the child's own persist queue.
	// The revoke runs in the child's persist queue, after the end was noticed. A placement that ended another worker's
	// reservation must not answer before that revoke has landed, or the worker it ended still holds authority beside the
	// writer it just admitted (R-final N4): `settleEndRevokes` is what every placement awaits before it passes.
	/** A hub rollback names the exact attempt, or proves what landed if persistence threw after publication. */
	type HubReopen = { artifacts: string | undefined; parentId: string; prior: WorkerAdmissionRecord };
	type EndRevoke = ReservationEnd & { attempt?: string; hub?: HubReopen };
	const hubReopens = sharedMap<string, HubReopen>("storm.extension.hubReopens");
	const endRevokes = new Map<string, { pending: Set<Promise<void>>; failed: EndRevoke[]; settling?: Promise<string | undefined> }>();
	const revokeEnd = (end: EndRevoke): Promise<boolean> =>
		serialized(admissionKey(end.runId, end.agentId), async () => {
			try {
				const agentDir = workerAdmissionAgentDir();
				const hub = end.hub;
				if (hub === undefined) {
					await revokeWorkerAdmissions(agentDir, { runId: end.runId, childId: end.agentId, createdBefore: end.at });
					return true;
				}
				const reading = { agentDir, artifactRoot: hub.artifacts, parentId: hub.parentId, childId: end.agentId };
				const staged = (read: WorkerAdmissionRead): read is Extract<WorkerAdmissionRead, { kind: "record" }> =>
					read.kind === "record" && read.key === hub.prior.key && read.record.runId === end.runId &&
					(end.attempt === undefined ? read.record.attempt !== hub.prior.attempt : read.record.attempt === end.attempt);
				if (end.attempt !== undefined) {
					await revokeWorkerAdmissions(agentDir, { key: hub.prior.key, runId: end.runId, attempt: end.attempt });
				} else {
					const read = await readWorkerAdmission(reading);
					if (read.kind === "invalid") return false;
					if (staged(read) && read.record.revokedAt === undefined) {
						end.attempt = read.record.attempt;
						await revokeWorkerAdmissions(agentDir, { key: read.key, runId: end.runId, attempt: end.attempt });
					}
				}
				const read = await readWorkerAdmission(reading);
				if (read.kind === "invalid" || (staged(read) && read.record.revokedAt === undefined)) return false;
				const key = authorityKey(hub.artifacts, end.agentId);
				if (hubReopens.get(key) === hub) hubReopens.delete(key);
				return true;
			} catch {
				return false;
			}
		});
	/** Starts one end's revoke and keeps it where `settleEndRevokes` waits for it and tries a failed one again. */
	const trackEndRevoke = (end: EndRevoke): Promise<void> => {
		let entry = endRevokes.get(end.runId);
		if (entry === undefined) {
			entry = { pending: new Set(), failed: [] };
			endRevokes.set(end.runId, entry);
		}
		const own = entry;
		const task: Promise<void> = revokeEnd(end)
			.then(done => {
				if (!done) own.failed.push(end);
			})
			.finally(() => {
				own.pending.delete(task);
			});
		own.pending.add(task);
		return task;
	};
	onLaneReservationEnd(end => {
		if (runs.runId() !== end.runId) return;
		void trackEndRevoke(end);
	});
	/**
	 * Waits until every revoke the run's lane table asked for has landed, and tries again once for one that failed. Undefined
	 * when no worker holds authority that no reservation stands behind; otherwise the refusal's reason (fail closed: a
	 * writer is not placed beside a worker whose authority could not be withdrawn).
	 */
	const settleEndRevokes = async (runId: string): Promise<string | undefined> => {
		const entry = endRevokes.get(runId);
		if (entry === undefined) return undefined;
		if (entry.settling !== undefined) return entry.settling;
		entry.settling = (async () => {
			while (entry.pending.size > 0) await Promise.allSettled([...entry.pending]);
			for (const end of entry.failed.splice(0)) void trackEndRevoke(end);
			while (entry.pending.size > 0) await Promise.allSettled([...entry.pending]);
			if (entry.failed.length === 0) return undefined;
			const who = [...new Set(entry.failed.map(end => end.agentId))].join(", ");
			return `[storm:revoke] 끝난 워커(${who})의 쓰기 권한을 거두지 못해 그 워커가 아직 쓸 수 있을 수 있어, 쓰는 작업을 새로 시작하지 않았습니다. 권한 기록 저장소를 쓸 수 있게 된 뒤 같은 호출을 다시 보내세요. 계속 실패하면 사용자에게 알리세요.`;
		})().finally(() => {
			delete entry.settling;
		});
		return entry.settling;
	};

	/**
	 * The current facts of every lane some plan edge waits on. Only those lanes are read; an empty set never touches the
	 * ledger. A dependency whose state is missing fails closed in the gate instead of guessing from the plan.
	 */
	const readinessFor = async (plan: RunPlan | undefined): Promise<LaneReadinessView | undefined> => {
		if (plan === undefined) return undefined;
		const needed = new Set<string>();
		for (const lane of plan.lanes) for (const dependency of lane.dependsOn ?? []) needed.add(dependency.lane);
		if (needed.size === 0) return undefined;
		return runs.laneReadiness(plan, needed);
	};

	/**
	 * The run a session's dialog blocks. A main-session dialog belongs to the run it directs; a child's belongs to the
	 * run its parent admitted it into. An unbound dialog is no run's wait.
	 */
	const waitRun = (ctx: ExtensionContext): string | undefined =>
		ctx.agent.kind === "main" ? runs.runId() : childLedger(ctx)?.runId;
	/**
	 * One session's tool call is one wait. Parallel children can carry the same provider tool-call id, so the key is
	 * the agent's kind and id plus the call id; an end can then never close a sibling's wait.
	 */
	const waitKey = (ctx: ExtensionContext, kind: "ask" | "approval", toolCallId: string): string =>
		`${ctx.agent.kind}:${ctx.agent.id}\0${kind}:${toolCallId}`;
	const openWait = (ctx: ExtensionContext, kind: "ask" | "approval", toolCallId: string): void => {
		const runId = waitRun(ctx);
		if (runId === undefined) return;
		const key = waitKey(ctx, kind, toolCallId);
		openWaits.set(key, { runId, key });
		noteRunUserWait(runId, key, true);
	};
	const closeWait = (ctx: ExtensionContext, kind: "ask" | "approval", toolCallId: string): void => {
		const key = waitKey(ctx, kind, toolCallId);
		const held = openWaits.get(key);
		if (held === undefined) return;
		openWaits.delete(key);
		noteRunUserWait(held.runId, held.key, false);
	};

	// The host's ask tool is the one real form-open signal a host emits: execution starts before the form waits and
	// ends when it is answered, cancelled or fails. A host with no UI cannot show the form, so it claims no wait.
	pi.on("tool_execution_start", (event, ctx) => {
		// The host began running a director path edit: only a result or the end of a later message tells that it is over.
		if (ctx.agent.kind === "main") {
			const hold = directorHolds.get(event.toolCallId);
			if (hold !== undefined) {
				hold.started = true;
				widenToWhatRuns(event, ctx, hold.root);
			} else if (!refusedDirectorCalls.delete(event.toolCallId)) {
				// A call Storm itself refused is not a rewrite: the host still reports its start, but it never runs, so it
				// must not hold the tree or claim another extension changed it. Only a call the hook let through is re-read.
				const revisable = revisableDirectorCalls.get(event.toolCallId);
				revisableDirectorCalls.delete(event.toolCallId);
				const runId = runs.runId();
				const run = getLedgerRun(runId);
				const memoValid = revisable !== undefined && revisable.runId === runId && revisable.generation === sessionGeneration;
				if (runId !== undefined && run !== undefined) {
					const root = memoValid ? revisable.root : run.root;
					const real = decideDirectorCall({ toolName: event.toolName, input: event.args, cwd: ctx.cwd, root });
					if (real.kind !== "allow") {
						const lanes = runs.runLanes();
						const paths = memoValid && real.kind === "director-path" && real.paths.length > 0 ? real.paths : ["."];
						if (lanes !== undefined && lanes.runId === runId && lanes.holdDirectorCall(event.toolCallId, paths)) {
							directorHolds.set(event.toolCallId, { runId, root, started: true, resulted: false, seen: messageDirectorCalls.has(event.toolCallId) });
							runs.noteDirector(`[storm:director-edit] ${DIRECTOR_REWRITTEN}`);
						}
					}
				}
			}
		}
		// A synchronous wait is the one mid-run tool call that can outlast the plan: if the context crossed 70% of its window
		// since then, this boundary starts the automatic run's next background checkpoint. A manual run's wait tool
		// adds nothing; its async wait uses the same handoff directly.
		if (event.toolName === "wait") {
			if (ctx.agent.kind === "main") runs.startAutoCheckpoint();
			return;
		}
		if (!ctx.hasUI || event.toolName !== "ask" || !askWaits(event.args)) return;
		openWait(ctx, "ask", event.toolCallId);
	});
	pi.on("tool_execution_end", (event, ctx) => {
		if (event.toolName === "ask") closeWait(ctx, "ask", event.toolCallId);
		if (event.toolName === "task") refusedCalls.forget(event.toolCallId);
		// A reviewer call that carried this round's tree review task never started: the round's next reviewer call
		// carries it again (9.2절).
		if (event.toolName === "task" && event.isError && ctx.agent.kind === "main") runs.reviewAttachmentFailed(event.toolCallId);
		// The end of the director's call, whatever its result: it is the receipt for a worker that settled inside it (omp has
		// by then cancelled and reaped what the worker left), and the end of a command of the director's own. A command omp
		// moved to the background stays held through the host's job rows.
		if (ctx.agent.kind === "main" && typeof event.toolCallId === "string") runs.runLanes()?.callEnded(event.toolCallId);
		// A call a hook blocked, or one the host cancelled, ends here with isError and no `tool_result`. A regular failed
		// delivery also ends here and then reports its result; the release is exact and idempotent either way.
		if (!event.isError || ctx.agent.kind !== "main") return;
		const runId = runs.runId();
		if (runId !== undefined) releaseFailedCall(runId, event.toolCallId);
	});
	// A tool approval is emitted only when a prompt is required; a no-UI host cannot answer one and claims no wait.
	pi.on("tool_approval_requested", (event, ctx) => {
		if (!ctx.hasUI) return;
		openWait(ctx, "approval", event.toolCallId);
	});
	pi.on("tool_approval_resolved", (event, ctx) => closeWait(ctx, "approval", event.toolCallId));

	const flowEnv = (ctx: ExtensionContext, startRun?: (spec: RunSpec) => Promise<RunRequestResult>): FlowEnv => {
		const env = projectEnv(ctx);
		const generation = sessionGeneration;
		// A dialog can outlive a switch, a fork, or a host move. The closure is evaluated by the flow just before
		// its write: it must still name this session, this generation and this physical target. A mutable "current
		// session" is never consulted.
		const target = ctx.cwd;
		return {
			...env,
			ompBin: ompBinary(),
			registry: ctx.modelRegistry,
			activeTools: pi.getActiveTools(),
			now: Date.now,
			activeRun: () => runs.active(),
			activePhase: () => runs.phase(),
			activeLanes: runId => liveStatus.laneTracks(runId),
			autoModeProblem: () => modeProblem(ctx),
			autoEnabled: () => autoSnapshot(env.sessionId).enabled,
			agents: () => {
				const scope = agentScope(ctx);
				return scope === undefined ? [] : listAgents({ ancestorId: ctx.agent.id, scope });
			},
			hasHub: ctx.mode === "tui" && ctx.hasUI,
			// Carry records are written and read in this exact host only; print, RPC and ACP keep their old behavior.
			tui: ctx.hasUI && ctx.mode === "tui",
			carryAuth: selectors => probeCredentialsDetailed(selectors, credentialLookup(ctx), CARRY_AUTH_MS),
			ompSettings,
			newerVersion,
			// The HOST's transcript/artifact store; Storm's own session store is ProjectState.sessionDir.
			ompSessionDir: ompSessionDirOf(ctx),
			stillOwner: () =>
				generation === sessionGeneration && mainSessionId(ctx) === env.sessionId && sameWorkTree(ctx.cwd, target),
			...(startRun ? { startRun } : {}),
			preflightHost: () => preflightHost(ctx),
		};
	};

	/** The host's own session directory (transcripts, artifacts); empty when the host keeps its sessions in memory. */
	const ompSessionDirOf = (ctx: ExtensionContext): string => {
		try {
			return ctx.sessionManager?.getSessionDir() ?? "";
		} catch {
			return "";
		}
	};

	/**
	 * The approval path's host, and what a team change needs besides. Every read and write is bound to the session
	 * that opened the dialog; if the conversation changes before it is answered, nothing is loaded or saved.
	 */
	/**
	 * The target fence is consulted by every managed parent-write path E owns, before its own writer claim.
	 * A fenced or unreadable target refuses the new effect; only `/storm reconcile` can release a proved fence.
	 */
	const integrationFenceRefusal = async (sessionDir: string, root: string): Promise<string | undefined> => {
		const ports = boundIntegrationRuntime(sessionDir);
		if (ports === undefined) return undefined;
		try {
			return fenceRefusal(await ports.journal.findFence({ canonicalRoot: root }));
		} catch (error) {
			return `${INTEGRATION_TOOL_FENCED} (${error instanceof Error ? error.message : String(error)})`;
		}
	};

	/** A bounded window for one queue read; the same call signal and remaining handler deadline bound it. */
	const integrationWindow = (callSignal: AbortSignal | undefined): ByteWindow => ({
		maxBytes: 64 * 1024 * 1024,
		deadline: Date.now() + liveToolCallTimeoutMs() - Math.min(2_000, liveToolCallTimeoutMs() / 2),
		signal: callSignal ?? new AbortController().signal,
	});

	const actionHost = (ctx: ExtensionContext, ui: UiPort): ActionHost => {
		const env = projectEnv(ctx);
		const generation = sessionGeneration;
		const stillOwner = (): boolean => generation === sessionGeneration && closeoutSessionId(ctx) === env.sessionId;
		const movedOn = new Error("대화가 바뀌어 이전 세션의 작업을 저장하지 않았습니다. 새 대화에서 다시 시도하세요.");
		return {
			ui,
			now: Date.now,
			loadState: async () => {
				if (!stillOwner()) throw movedOn;
				return loadProjectState(env);
			},
			prepare: () => prepareAnalysis(flowEnv(ctx), ui),
			approveAndSave: async (state, config, scope, carry) => {
				if (!stillOwner()) throw movedOn;
				try {
					return await approveAndSave(state, config, scope, {
						live: stillOwner,
						...(carry !== undefined ? { carry } : {}),
						warn: message => ui.notify(message, "warning"),
					});
				} finally {
					stateCache.clear();
				}
			},
			carrySession: () => ctx.hasUI && ctx.mode === "tui",
			addQuotaMark: async mark => {
				if (!stillOwner()) return;
				await addQuotaMark((await loadProjectState(env)).sessionDir, mark);
			},
			quota: () => readQuota(exec, ompBinary()),
		};
	};

	const toolHost = (ctx: ExtensionContext, signal?: AbortSignal, toolCallId?: string): StormToolHost => {
		const env = projectEnv(ctx);
		const generation = sessionGeneration;
		const sessionId = env.sessionId;
		/** A tool call that began in one conversation never acts on the one that replaced it. */
		const stillOwner = (): boolean => generation === sessionGeneration && closeoutSessionId(ctx) === sessionId;
		const stale = "대화가 바뀌어 이 호출은 적용하지 않았습니다. 새 대화에서 다시 시도하세요.";
		const flow = flowEnv(ctx);
		const owner = autoOf(ctx);
		const request = owner?.request;
		const timeout = liveToolCallTimeoutMs();
		const deadline = Date.now() + timeout - Math.min(2_000, timeout / 2);
		const authorize = (): string | undefined => {
			if (!stillOwner()) return stale;
			if (signal?.aborted || owner === undefined || owner.task === undefined || autoOf(ctx) !== owner || owner.request !== request) return CALL_REQUEST_ENDED;
			return Date.now() >= deadline ? CALL_TIME_UP : undefined;
		};
		let opened: string | undefined;
		const checkStartReply = (): string | Promise<string> | undefined => {
			if (opened === undefined) return undefined;
			const denied = authorize() ?? (runs.completeOpening(opened) ? undefined : CALL_REQUEST_ENDED);
			if (denied !== undefined) return runs.rollbackOpening(opened, ctx).then(() => denied, () => denied);
			markRunStarted(ctx, opened);
			runs.startAutoCheckpoint();
			return undefined;
		};
		const scope = agentScope(ctx);
		/**
		 * The one door of an automatic start, a first plan's and a continuation's alike: this tool call still belongs to the
		 * conversation that made it, omp's public plan mode is not on, and only then does the controller's start run.
		 */
		const startAutomatic = async (start: () => Promise<RunRequestResult>): Promise<RunRequestResult> => {
			const denied = authorize();
			if (denied !== undefined) return { ok: false, reason: denied };
			// Public plan mode means the user is still planning; an automatic run may not start there.
			const modes = ctx.sessionModes;
			if (modes !== undefined) {
				try {
					if (modes.getState().plan.status === "active") {
						return { ok: false, reason: "omp 계획 모드가 켜져 있어 자동 실행을 열지 않았습니다. 계획 모드를 끝낸 뒤 다시 요청하세요." };
					}
				} catch {
					return { ok: false, reason: "omp 계획 모드를 확인하지 못해 자동 실행을 열지 않았습니다. 다시 요청하세요." };
				}
			}
			const started = await start();
			if (started.ok) opened = started.runId;
			return started;
		};
		/** Fresh state under the captured session; a stale call reads nothing and writes nothing. */
		const loadState = async (): Promise<ProjectState> => {
			if (!stillOwner()) throw new Error(stale);
			return loadProjectState(env);
		};
		return {
			now: Date.now,
			loadState,
			statusText: async opts => {
				if (!stillOwner()) throw new Error(stale);
				const text = await statusText(flow, opts);
				if (!stillOwner()) throw new Error(stale);
				const run = runs.active();
				// A resumed run with no plan yet still shows the checkpoint's state; one with a plan shows it through `planView`.
				return run?.resumeOf === undefined || run.plan !== undefined ? text : `${text}\n\n${checkpointWorkState(run).join("\n")}`;
			},
			// The plan in force as submitted, with each result's state: what a replan must keep. Only for the session that owns the run.
			planView: () => {
				if (!stillOwner()) return undefined;
				const run = runs.active();
				return run === undefined ? undefined : { runId: run.runId, plan: run.plan, results: run.results };
			},
			isolationEnabled: () => liveIsolationSettings().isolationEnabled,
			// omp plan mode: `storm plan` only previews (O4); every start path keeps refusing on its own.
			planMode: () => planModeOn(ctx),
			preflight: state => gatherPreflight(state, preflightHost(ctx)),
			// The facts the spawn's isolation gate reads at dispatch, so the preview asks that gate the same question.
			isolation: () => isolationAtDispatch(),
			auto: () => autoSnapshot(sessionId),
			integration: {
				candidates: async (input, callSignal) => {
					const ports = boundIntegrationRuntime(agentScope(ctx));
					if (ports === undefined) return { outcome: "rejected", text: INTEGRATION_TOOL_UNAVAILABLE };
					if (!stillOwner()) return { outcome: "rejected", text: stale };
					if (input.candidateId !== undefined && !INTEGRATION_CANDIDATE_ID_RE.test(input.candidateId)) {
						return { outcome: "rejected", text: INTEGRATION_TOOL_BAD_ID };
					}
					if (input.candidateAfter !== undefined && !INTEGRATION_CANDIDATE_ID_RE.test(input.candidateAfter)) {
						return { outcome: "rejected", text: INTEGRATION_TOOL_BAD_ID };
					}
					if (input.candidateRunId !== undefined && !INTEGRATION_RUN_ID_RE.test(input.candidateRunId)) {
						return { outcome: "rejected", text: INTEGRATION_TOOL_BAD_RUN };
					}
					const active = getLedgerRun(runs.runId());
					const runId = input.candidateRunId ?? (active?.sessionId === sessionId ? active.runId : undefined);
					const query: CandidateQuery =
						input.candidateId === undefined
							? {
									kind: "overview",
									...(runId === undefined ? {} : { runId }),
									...(input.candidateAfter === undefined ? {} : { after: input.candidateAfter as IntegrationCandidateId }),
								}
							: {
									kind: "detail",
									...(runId === undefined ? {} : { runId }),
									candidateId: input.candidateId as IntegrationCandidateId,
								};
					try {
						const projection = await ports.controller.project(query, integrationWindow(callSignal));
						if (!stillOwner()) return { outcome: "rejected", text: stale };
						return { outcome: "ok", text: ports.view.formatIntegrationCandidates(projection) };
					} catch (error) {
						return { outcome: "rejected", text: `후보 기록을 읽지 못했습니다: ${error instanceof Error ? error.message : String(error)}` };
					}
				},
				integrate: async (candidateIds, callSignal) => {
					const ports = boundIntegrationRuntime(agentScope(ctx));
					if (ports === undefined) return { outcome: "rejected", text: INTEGRATION_TOOL_UNAVAILABLE };
					if (!stillOwner()) return { outcome: "rejected", text: stale };
					const listProblem = integrationIdListProblem(candidateIds);
					if (listProblem !== undefined) return { outcome: "rejected", text: listProblem };
					const runId = runs.runId();
					if (runId === undefined) return { outcome: "rejected", text: INTEGRATION_TOOL_NO_RUN };
					const ledger = getLedgerRun(runId);
					if (ledger === undefined || ledger.sessionId !== sessionId) return { outcome: "rejected", text: INTEGRATION_TOOL_NO_RUN };
					// The director's in-memory close crosses the limit before the disk receipt lands; a missing ledger is unknown.
					const spend = spendFromLedger(runId);
					if (spend === undefined) return { outcome: "rejected", text: `${SPEND_UNKNOWN_TAG} ${SPEND_UNKNOWN_REASON}` };
					if (spend.kind !== "open") {
						return { outcome: "rejected", text: spend.kind === "unknown" ? `${SPEND_UNKNOWN_TAG} ${SPEND_UNKNOWN_REASON}` : `${SPEND_TAG} ${SPEND_SEND_REASON}` };
					}
					// Use the request captured when this tool call was created, not a subsequent user turn.
					const askId = owner !== undefined && request !== undefined && owner.turnStartedAt !== undefined
						? `${sessionId}:${request}:${owner.turnStartedAt}`
						: undefined;
					if (askId === undefined || owner?.request !== request) return { outcome: "rejected", text: INTEGRATION_TOOL_NO_ASK };
					const director = directorIdentityFor({ sessionId, sessionDir: ledger.sessionDir, parentId: ctx.agent.id });
					if (director.kind === "unknown") return { outcome: "rejected", text: director.problem.reason };
					if (toolCallId === undefined) return { outcome: "rejected", text: INTEGRATION_TOOL_NO_CALL };
					// A target fence blocks every managed writer until an accountable operator resolves it.
					let fence;
					try {
						fence = await ports.journal.findFence({ canonicalRoot: ledger.root });
					} catch (error) {
						return { outcome: "rejected", text: `대상 펜스를 확인하지 못했습니다: ${error instanceof Error ? error.message : String(error)}` };
					}
					if (fence.kind === "fenced") return { outcome: "rejected", text: INTEGRATION_TOOL_FENCED };
					if (fence.kind === "unknown") return { outcome: "rejected", text: fence.problem.reason };
					const effectiveSignal = callSignal ?? new AbortController().signal;
					const check = (): LiveCheck => {
						if (!stillOwner()) return { ok: false, reason: stale };
						if (owner === undefined || autoOf(ctx) !== owner || owner.request !== request) return { ok: false, reason: CALL_REQUEST_ENDED };
						if (runs.runId() !== runId) return { ok: false, reason: INTEGRATION_TOOL_NO_RUN };
						if (effectiveSignal.aborted) return { ok: false, reason: CALL_REQUEST_ENDED };
						if (Date.now() >= deadline) return { ok: false, reason: CALL_TIME_UP };
						const live = getLedgerRun(runId);
						if (live === undefined || live.sessionId !== sessionId || live.exceeded === true) {
							return { ok: false, reason: `${SPEND_TAG} ${SPEND_SEND_REASON}` };
						}
						return { ok: true };
					};
					const live = {
						audit: {
							selection: { runId, callId: toolCallId },
							director: director.value,
							conversationId: closeoutSessionId(ctx) ?? sessionId,
							askId,
							deadline,
						},
						signal: effectiveSignal,
						check,
					};
					try {
						const reply: IntegrationSelectionReply = await ports.controller.select({ candidateIds, live });
						return {
							outcome: reply.kind === "refused" ? "rejected" : "ok",
							text: ports.view.formatIntegrationSelection(reply),
						};
					} catch (error) {
						return { outcome: "rejected", text: `통합을 시작하지 못했습니다: ${error instanceof Error ? error.message : String(error)}` };
					}
				},
			},
			checkStartReply,
			runtime: {
				requestRun: spec => (stillOwner() ? runs.request(spec) : { ok: false, reason: stale }),
				replanConflict: plan => (stillOwner() ? replanConflict(getLedgerRun(runs.runId())?.plan, plan) : undefined),
				setRunPlan: plan => (stillOwner() ? runs.setPlan(ctx, plan) : { ok: false, reason: stale }),
				executeJobs: (lanes, signal) => runs.executeJobs(ctx, lanes, stillOwner, signal),
				activeRunId: () => (stillOwner() ? runs.runId() : undefined),
				runActive: () => stillOwner() && runs.runId() !== undefined,
				runEnding: () => stillOwner() && runs.ending(),
				startWithPlan: (spec, plan, validatedHash, turnStartedAt) =>
					startAutomatic(() => runs.startWithPlan(ctx, spec, plan, validatedHash, turnStartedAt, authorize)),
				continueRun: (said, turnStartedAt) => startAutomatic(() => runs.continueInTurn(ctx, said, turnStartedAt, authorize)),
				agents: () => (stillOwner() && scope !== undefined ? listAgents({ ancestorId: ctx.agent.id, scope }) : []),
			},
		};
	};

	/**
	 * One side turn on the session model for the request router: it reads the conversation, appends nothing to it and
	 * runs no tool (omp emits no `message_end` for it). During a run its spend counts toward the run like any
	 * director request; outside one, `purpose` makes omp journal it in the session's usage. omp does only one of the
	 * two: a caller's `onUsage` replaces its journal entry.
	 */
	const sideTurn = (ctx: ExtensionContext): ((prompt: string) => Promise<string>) | undefined => {
		const turn = ctx.runEphemeralTurn;
		if (!turn) return undefined;
		return async promptText => {
			const runId = runs.runId();
			const result = await turn.call(ctx, {
				promptText,
				// The side turn bypasses run preflight and replays the live context. Bound the input before inference,
				// even when omp's last token estimate is stale. Its byte count also includes the host tool catalog.
				maxContextBytes: 4 * 1024 * 1024,
				// `tools: false` throws on some transports and drops the prompt cache: tool calls are discarded anyway.
				dedupeReply: false,
				minimizeEffort: true,
				purpose: "storm",
				...(runId === undefined
					? {}
					: {
							onUsage: message => {
								const usage = assistantUsage(message);
								if (!usage || usage.usd <= 0) return;
								if (runs.runId() === runId) runs.noteMainSpend(usage.usd);
								// Native receipts already carry this attempt; only a stock host uses the message carrier.
								if (paidNativeAccounting(runId)) return;
								const run = recordCost(runId, usage.selector, usage.usd);
								if (run) touchRun(run.runId);
							},
						}),
			});
			return result.replyText;
		};
	};

	// A decision that fails or outlasts omp's handler budget blocks storm-* agents and any agent during a run: omp
	// would otherwise run the spawn on its own model, unrecorded and uncounted.
	pi.on("before_subagent_spawn", async (event, ctx) => {
		runs.ingestPaidSpend();
		const generation = sessionGeneration;
		const mainId = mainSessionId(ctx);
		const auto = autoOf(ctx);
		// R15: a worker's nested spawn (its `eval` can call `agent()`, which reaches this hook, not the tool guard) is
		// new work. The close is read from disk, so it reaches a worker on any thread; an unreadable marker fails closed
		// on the spawn while the running turn's reads continue.
		if (ctx.agent.kind === "sub") {
			if (managedChild !== undefined) {
				return { block: true, reason: "[storm:lane-nested] 관리 워커가 새로운 자식 작업을 직접 시작할 수 없습니다." };
			}
			const workerRun = childLedger(ctx);
			const spend = spendFromLedger(workerRun?.runId) ?? await readWorkerSpendClose({
				agentDir: workerAdmissionAgentDir(),
				artifactRoot: artifactsOf(ctx),
				parentId: ctx.agent.parentId,
				childId: ctx.agent.id,
				...(workerRun === undefined ? {} : { runId: workerRun.runId }),
			});
			const spendRefusal = spendToolRefusal(spend, { toolName: "task" });
			if (spendRefusal !== undefined) return { block: true, reason: spendRefusal.reason };
		}
		// Automatic delegation never lets the main session spawn its way around the plan: before the first plan
		// opens a run, every spawn is refused. This is checked before any state read, so it also holds when the
		// team config or approval cannot be read; subagent sessions are not fenced by this session's policy.
		if (ctx.agent.kind === "main" && auto?.enabled === true && runs.runId() === undefined) {
			return { block: true, reason: autoRefusal(auto?.problem, AUTO_SPAWN_REASON) };
		}
		// A call Storm refused may still have been run by the host: the spawn event names no call, so while one is
		// unsettled none starts (task-refusal.ts). Nothing is reserved or recorded for it.
		if (ctx.agent.kind === "main") {
			const refused = refusedCalls.unsettled();
			if (refused !== undefined) return { block: true, reason: refused };
		}
		const decisionUntil = Date.now() + SPAWN_DECISION_MS;
		const limit = deadline(SPAWN_DECISION_MS);
		let timedOut = false;
		void limit.expired.catch(() => {
			timedOut = true;
		});
		const artifacts = artifactsOf(ctx);
		// The admitted run is fixed for this spawn: a later start in the same tree must not receive its record.
		const captured = ctx.agent.kind === "main" ? getLedgerRun(runs.runId()) : childLedger(ctx);
		const capturedRunId = captured?.runId;
		// A reviewer item whose task carries outside-text answers must start without a shell in the run that handed them
		// out. If that run is no longer the open one, nothing here would narrow it: it does not start.
		if (ctx.agent.kind === "main" && event.spawnKey !== undefined) {
			const handle = `\0${event.spawnKey}`;
			const orphan = [...shelllessReviewers].find(key => key.endsWith(handle) && key !== `${capturedRunId ?? ""}${handle}`);
			if (orphan !== undefined) {
				shelllessReviewers.delete(orphan);
				return { block: true, reason: `[storm:lane-capability] ${EXTERNAL_REVIEWER_ORPHANED}` };
			}
		}
		// A refusal frees only what this decision's own placement and reservations made. The lanes and the placement
		// identity are read now, before anything awaits: the current run or a newer call may own the same name later.
		const lanesAtEntry = runs.runLanes();
		const capturedLanes = lanesAtEntry !== undefined && lanesAtEntry.runId === capturedRunId ? lanesAtEntry : undefined;
		const placement = event.spawnKey === undefined ? undefined : capturedLanes?.placementOf(event.spawnKey);
		const placed = ctx.agent.kind === "main" && event.spawnKey !== undefined ? capturedLanes?.deliveryPlacement(event.spawnKey) : undefined;
		const refusedLane = placed?.admitted === false ? placed.lane : undefined;
		const decisionToken = Symbol("spawn-decision");
		let ownAuthority: AgentAuthority | undefined;
		let preparedNative: {
			admission: FrozenIntegrationAdmission;
			ports: IntegrationRuntimePorts;
			managed?: { readonly models: ReturnType<typeof approvedEntries>; readonly expiresAt: number };
			recheck(): string | undefined;
			rollback(): Promise<void>;
			record(): void;
		} | undefined;
		// A1-6/R4: ownership of this key is established before anything else is decided. A key this run already admitted,
		// or a pending placement made for another agent, is refused here, and this hook cleans up nothing: a refusal may
		// undo only what its own call created or bound, never a live admission of an earlier hook.
		if (ctx.agent.kind === "main" && event.spawnKey !== undefined && capturedLanes !== undefined) {
			const owner = capturedLanes.placementAgent(event.spawnKey);
			if (capturedLanes.isAdmitted(event.spawnKey) || (owner !== undefined && owner !== event.agent)) {
				return { block: true, reason: blockText({ code: "internal", reason: spawnKeyMismatchReason(event.spawnKey) }) };
			}
		}
		// Esc revoked this key's placement before the item started: its late hook must not start the worker and must
		// name the interrupt rather than an internal correlation failure (4.6절, G4).
		if (ctx.agent.kind === "main" && event.spawnKey !== undefined && capturedLanes !== undefined &&
			!capturedLanes.isAdmitted(event.spawnKey) && capturedLanes.placementOf(event.spawnKey) === undefined &&
			capturedLanes.wasRevoked(event.spawnKey)) {
			return { block: true, reason: blockText({ code: "internal", reason: CALL_INTERRUPTED }) };
		}
		// The host resolved the item's definition before this hook. When the task item omitted `agent`, omp can
		// resolve a session restricted-list default that is not the definition Storm placed; classify and dispatch
		// would then name different agents. Refuse the mismatch instead of admitting a worker Storm did not place.
		if (ctx.agent.kind === "main" && event.spawnKey !== undefined && capturedLanes !== undefined) {
			const placedAgent = capturedLanes.placementAgent(event.spawnKey);
			if (placedAgent !== undefined && placedAgent !== event.agent) {
				return {
					block: true,
					reason: blockText({
						code: "internal",
						reason: `배치한 에이전트(${placedAgent})와 호스트가 해석한 에이전트(${event.agent})가 달라 이 스폰을 허용하지 않았습니다. task 항목의 agent를 명시하고 다시 보내세요.`,
					}),
				};
			}
		}
		// A separate native child has no Storm session: only the run its parent admitted can route it. There is no
		// unscoped ledger lookup here, so a same-id worker of another session is never consulted. If its artifact tree
		// still has a live managed run, even a non-Storm name is an unattributed nested spawn and fails closed.
		if (ctx.agent.kind === "sub" && captured === undefined) {
			let managed = false;
			try {
				managed = await activeWorkerRunInTree(pi.pi.getAgentDir(), artifacts);
			} catch {
				managed = event.agent.startsWith(ROLE_AGENT_PREFIX);
			}
			if (!managed && !event.agent.startsWith(ROLE_AGENT_PREFIX)) return undefined;
			return {
				block: true,
				reason: blockText({
					code: "internal",
					reason: managed
						? "관리 실행 중인 트리에서 부모 실행을 특정하지 못한 중첩 스폰은 허용하지 않았습니다. 감독 세션에서 계획된 레인으로 스폰하세요."
						: "이 서브에이전트의 부모 실행을 확인하지 못해 Storm 역할 스폰을 허용하지 않았습니다. 감독 세션에서 다시 스폰하세요.",
				}),
			};
		}
		const closed = (): SpawnDecision => ({
			block: true,
			reason: blockText({ code: "internal", reason: "Storm 실행 원장이 끝났거나 닫혀 이 스폰을 허용하지 않았습니다. 실행 상태를 다시 확인하세요." }),
		});
		const moved = (): SpawnDecision => ({
			block: true,
			reason: blockText({ code: "internal", reason: "대화가 바뀌어 이 스폰을 허용하지 않았습니다. 새 대화에서 다시 시도하세요." }),
		});
		const stillOwn = (): boolean =>
			ctx.agent.kind !== "main" || (generation === sessionGeneration && mainSessionId(ctx) === mainId);
		const autoOn = auto?.enabled === true;
		const refusalRecord = (record: SpawnRecord): SpawnRecord =>
			refusedLane === undefined || record.lane !== undefined ? record : { ...record, lane: refusedLane };
		const ledgerBlock = (reason: string, run: LedgerRun, now: number, code: SpawnBlockCode = "internal"): SpawnDecision => {
			const block = { code, reason };
			if (getLedgerRun(run.runId) === run) noteRunSpawn(run.runId, refusalRecord(blockedSpawn(event, block, now)));
			return { block: true, reason: blockText(block) };
		};
		// The profile could not hold the child's authority: its own code, so the director reads a store to repair (the
		// cause says which, and what releases it), not a Storm fault to investigate.
		const admissionStoreBlock = (error: unknown, run: LedgerRun, now: number): SpawnDecision => {
			const cause = error instanceof Error && error.message !== "" ? `: ${error.message}` : ". 프로필 경로와 권한을 확인하세요.";
			return ledgerBlock(`자식 실행 권한을 프로필에 저장하지 못해 스폰을 허용하지 않았습니다${cause}`, run, now, "admission-store");
		};
		// A controller run whose ledger disappeared is a scope we cannot admit into.
		if (ctx.agent.kind === "main" && runs.runId() !== undefined && captured === undefined) return closed();
		// A spawn's own trial accounting. It runs before the decision section ends, so the next decision reads the
		// counters this decision produced: a trial with room for one never receives two workers of one burst.
		const noteTrialDecision = async (state: ProjectState, record: SpawnRecord | undefined, now: number): Promise<void> => {
			if (record?.trialId === undefined) return;
			const trialId = record.trialId;
			const routed = record.outcome === "trial" ? 1 : 0;
			if (routed && record.spawnKey) noteTrialSpawn(record.spawnKey, trialId, state.sessionDir);
			const trial = state.config.status === "ok" ? state.config.config.trials?.find(t => t.id === trialId) : undefined;
			// The decision stands even when the counter file cannot be written.
			await updateTrialState(state.sessionDir, trialId, current => markTrialStop(trial, { ...current, seen: current.seen + 1, routed: current.routed + routed }, now)).catch(() => undefined);
		};
		// What the exclusive section admitted, for the steps that must run after it: resolving a sub-session child's
		// own capability, writing the admission, and taking a planned lane's pre-write baseline. None of those decides
		// a place, so none of them holds the section.
		let prepared:
			| {
					run: LedgerRun;
					record: SpawnRecord;
					config: StormConfig;
					/** The main session's frozen policy and hold from `admitChecked`; a sub child resolves its own below. */
					policy?: LanePolicy;
					hold?: string;
					/** The frozen placement was private: the host's isolation facts are read before the admission. */
					privatePlacement: boolean;
			  }
			| undefined;
		const decide = async (): Promise<SpawnDecision> => {
			// Recheck the captured run rather than a repo or cwd match; a close or a new run is not this spawn's owner.
			const run = capturedRunId === undefined ? undefined : getLedgerRun(capturedRunId);
			if (capturedRunId !== undefined && (run === undefined || run.closing)) return closed();
			if (capturedRunId === runs.runId()) {
				const gate = runs.jobGate();
				if (gate !== undefined) return run === undefined ? { block: true, reason: gate } : ledgerBlock(gate, run, Date.now());
			}
			if (ctx.agent.kind === "main" && auto?.enabled === true && runs.runId() === undefined) {
				return { block: true, reason: autoRefusal(auto?.problem, AUTO_SPAWN_REASON) };
			}
			// Outside a run only storm-* agents are Storm's business.
			if (!event.agent.startsWith(ROLE_AGENT_PREFIX) && capturedRunId === undefined) return undefined;
			// A run carries its originating session; a bare main session must have its own. A child's own id is never used.
			const env = run === undefined && ctx.agent.kind === "main" && mainId !== undefined ? projectEnv(ctx) : undefined;
			if (run === undefined && env === undefined) return moved();
			const state = await stateCache.get(run === undefined ? env! : runEnv(run));
			if (timedOut) return closed();
			if (ctx.agent.kind === "main" && (generation !== sessionGeneration || mainSessionId(ctx) !== mainId)) return moved();
			if (run !== undefined && state.repo.root !== run.root) return closed();
			// Everything that does not decide a place is read before the section: the team's credential answer and the
			// quota marks. The section below is synchronous for a team without trials, so no spawn waits behind another
			// spawn's reads; the trial counters are its one exception (see there).
			const teamConfig = state.config.status === "ok" ? state.config.config : undefined;
			const quotaMarks = await readQuotaMarks(state.sessionDir, Date.now());
			const probed =
				teamConfig === undefined
					? undefined
					: await probeCredentialsDetailed(teamSelectors(teamConfig), credentialLookup(ctx));
			if (timedOut) return closed();
			// One decision at a time per session, so parallel spawns never read the same trial counters or live counts;
			// different sessions on the same target stay independent. The section holds the recount of who is running,
			// the decision, the reservation of a place, the trial counters (_inside_ so a trial never receives more
			// workers than it allows) and the record of a refusal. The record of an admitted spawn is written after its
			// admission, so a failed admission leaves exactly the blocked record it left before.
			const routedDecision = await serialized(`spawn:${state.sessionDir}`, async () => {
				if (timedOut) return closed();
				const now = Date.now();
				const current = capturedRunId === undefined ? undefined : getLedgerRun(capturedRunId);
				if (capturedRunId !== undefined && (current === undefined || current.closing)) return closed();
				const trials = teamConfig !== undefined && (teamConfig.trials?.length ?? 0) > 0 ? await readTrialStates(state.sessionDir) : {};
				if (!stillOwn()) return moved();
				// One authoritative count for this decision: reservations and running Storm rows dedupe by worker id,
				// then observed direct children that Storm does not own add their native-session occupancy once.
				const nativeLimit = liveTaskMaxConcurrency();
				const reservedSlots = current === undefined ? [] : reservedWorkers(current.runId);
				const stormSpawns = current === undefined ? [] : runSpawns(current.runId);
				const stormAgents = current === undefined ? [] : listAgents({ runId: current.runId, scope: current.sessionDir });
				const stormActive = activeAgents(stormSpawns, stormAgents, now, reservedSlots);
				let nativeOther = 0;
				if (current !== undefined && nativeLimit !== undefined && nativeLimit > 0) {
					const known = new Set(reservedSlots.map(slot => slot.key));
					for (const spawn of stormSpawns) if (spawn.outcome !== "blocked" && spawn.spawnKey !== undefined) known.add(spawn.spawnKey);
					for (const agent of stormAgents) known.add(agent.id);
					nativeOther = otherNativeWorkers(ctx, known);
				}
				const outcome = decideSpawn(
					event,
					{ config: state.config, approval: state.approval, shadows: state.shadows },
					{
						now,
						quotaMarks,
						trials,
						...(nativeLimit === undefined ? {} : { maxConcurrency: nativeLimit }),
						...(current
							? {
									run: {
										runId: current.runId,
										costUsd: current.costUsd,
										...(current.budget ? { budget: current.budget } : {}),
										...(current.plan ? { plan: current.plan } : {}),
										active: { total: stormActive.total + nativeOther, byRole: stormActive.byRole },
									},
								}
							: {}),
					},
					probed === undefined ? {} : { authenticated: probed.ok, slow: probed.slow },
				);
				const record = outcome.record;
				const allowed = outcome.decision === undefined || !("block" in outcome.decision);
				if (timedOut) return closed();
				if (!allowed) {
					await noteTrialDecision(state, record, now);
					if (record && current) noteRunSpawn(current.runId, refusalRecord(record));
					return outcome.decision;
				}
				if (timedOut) return closed();
				if (!stillOwn()) return moved();
				// No placement is predicted here (decision D7): the child's own positive thread check is the rule, and an
				// unlucky spawn costs only that child's start. The director reads the stop reason from its admission.
				// The positive decision reserves its slot before any later admission can await. If a later guard refuses
				// the spawn, the decision's block path releases it; no other spawn sees the window as free.
				if (record?.spawnKey !== undefined && current !== undefined) {
					const role = countedRole(record);
					reserveWorkerSlot({
						runId: current.runId,
						key: record.spawnKey,
						...(role === undefined ? {} : { role }),
						...(record.lane === undefined ? {} : { lane: record.lane }),
						now,
					});
					// Re-reserving a key refreshes the one slot rather than making another, so the latest decision owns it.
					const slot = workerSlot(current.runId, record.spawnKey);
					if (slot !== undefined) slotOwners.set(slot, decisionToken);
				}
				if (current !== undefined) {
					const config = state.config.status === "ok" ? state.config.config : undefined;
					// A managed run without a readable team cannot attest a child's capability; admitting it anyway would
					// be an unverifiable writer on another thread.
					if (config === undefined) {
						return ledgerBlock("실행의 승인된 팀 설정을 확인하지 못해 자식 스폰을 허용하지 않았습니다. 실행 상태를 확인한 뒤 다시 시도하세요.", current, now);
					}
					if (record === undefined) {
						return ledgerBlock("스폰 기록을 만들지 못해 대기 중인 배치를 확인할 수 없습니다. 다시 스폰하세요.", current, now);
					}
					const plan = current.plan;
					// R4/R3/R7: the director session's own task spawn is admitted against its exact placement, with or
					// without a plan. The table matches the key, proves the policy the hook will persist against the
					// frozen placement and returns the reservation key this worker's admission stores (`hold`). A spawn
					// whose key is not exactly a pending placement of this run is refused, never guessed.
					let admittedPolicy: LanePolicy | undefined;
					let admittedHold: string | undefined;
					let privatePlacement = false;
					if (ctx.agent.kind === "main") {
						const lanesNow = runs.runLanes();
						if (lanesNow === undefined) {
							return ledgerBlock("이 실행의 레인 배정을 확인하지 못해 자식 스폰을 허용하지 않았습니다. 실행 상태를 확인한 뒤 다시 시도하세요.", current, now);
						}
						const tools = effectiveAgentTools(event.agent, state.shadows, PLUGIN_AGENTS_DIR);
						const admission = lanesNow.admitChecked(record, !autoOn && plan !== undefined ? { plan, config } : undefined, {
							directorTask: {
								policy: frozen => {
									if (frozen.lane === undefined) {
										// The frozen placement already decided isolation and the item's own tools; the spawn
										// event carries neither, so the approved definition's tools, the item's carried-tools
										// fact and the frozen authority reproduce the policy the placement froze (R3, R6/A1-7).
										const classified = classifyUnplannedItem({
											agent: event.agent,
											tools,
											toolsCarried: frozen.toolsCarried,
											isolated: frozen.authority.kind === "private",
										});
										if (!classified.ok) throw new Error(classified.reason);
										return classified.item.policy;
									}
									const lane = plan?.lanes.find(candidate => candidate.name === frozen.lane);
									if (lane === undefined) throw new Error("lane not found");
									// D7/A1-7: an item that carries its own eval tools was reserved as an exclusive shared
									// writer, so the persisted policy must permit the effect it reserved.
									if (frozen.toolsCarried) return { kind: "unknown", reason: WHY_ITEM_TOOLS };
									const derived = lanePolicy({ lane, tools, isolated: frozen.authority.kind === "private" });
									// A paths lane is persisted with the exact canonical scope the placement reserved: the
									// hook's declared paths may spell the same files differently.
									return derived.kind === "paths" && frozen.authority.paths !== undefined
										? { ...derived, paths: [...frozen.authority.paths] }
										: derived;
								},
							},
						});
						if (!admission.ok) return ledgerBlock(admission.reason, current, now);
						if (admission.lane !== undefined) record.lane = admission.lane;
						// What this worker was bound to by its item's own name: a lane name binds every in-scope result
						// (an attempt), a result id binds exactly one, and no naming leaves it an activity. The fields
						// are the follow-up address's inheritance source in this process, so they are stored as named.
						if (admission.targetResults !== undefined) record.targetResults = [...admission.targetResults];
						// A reviewer placed without naming a result is the run's review, not an unnamed activity: its verdict
						// counts through the ledger whatever the lane was called (work model §2.2). Any other unnamed item is
						// an activity.
						const placedLane = record.lane === undefined ? undefined : plan?.lanes.find(candidate => candidate.name === record.lane);
						const reviewerPlacement =
							record.role === "reviewer" &&
							(placedLane === undefined || (reviewLane(placedLane) && (placedLane.results?.length ?? 0) === 0));
						record.dispatchKind =
							admission.targetResults !== undefined && admission.targetResults.length > 0
								? "attempt"
								: reviewerPlacement
									? "review"
									: "activity";
						// The placement's isolation decision travels with the record: `false` is the shared parent tree, and an
						// older record without it stays unknown rather than guessing.
						if (admission.isolated !== undefined) record.isolated = admission.isolated;
						admittedPolicy = admission.policy;
						admittedHold = admission.hold;
						// A reviewer item that carries answers standing on outside text only reads: no shell, no outbound read
						// (record rule). Its frozen policy narrows to that, in the shared tree or in an isolated team's checkout.
						const shellless = `${current.runId}\0${event.spawnKey ?? ""}`;
						if (shelllessReviewers.delete(shellless)) {
							const narrowed = externalReviewerFrom(admittedPolicy);
							if (narrowed === undefined) {
								return ledgerBlock(EXTERNAL_REVIEWER_UNAVAILABLE, current, now);
							}
							admittedPolicy = narrowed;
						}
						// A1-3: the host's isolation facts are read after the section, before the admission is stored.
						privatePlacement = admission.authority?.kind === "private";
					}
					const spawnKey = event.spawnKey;
					if (spawnKey === undefined) {
						return ledgerBlock("호스트가 스폰 키를 주지 않아 자식 실행을 결속하지 못했습니다. 다시 스폰하세요.", current, now);
					}
					if (!bindLedgerChild(current.runId, spawnKey, ctx.agent.id, artifacts)) {
						return ledgerBlock("자식 실행을 원장에 결속하지 못했습니다. 실행 상태를 확인한 뒤 다시 스폰하세요.", current, now);
					}
					// The lane's approved capability is decided before the child starts: a read-only intent is enforced by
					// restricting tools, and a write-capable intent never becomes a shared writer by role label alone. The
					// director's child takes the policy admission proved; a sub-session child keeps the read-only route.
					if (ctx.agent.kind === "main") {
						if (admittedPolicy === undefined) {
							return ledgerBlock("이 배치의 승인된 쓰기 권한을 확인하지 못했습니다. 같은 task 호출을 다시 보내 새 배치를 만드세요.", current, now);
						}
						prepared = {
							run: current,
							record,
							config,
							policy: admittedPolicy,
							...(admittedHold === undefined ? {} : { hold: admittedHold }),
							privatePlacement,
						};
					} else {
						prepared = { run: current, record, config, privatePlacement: false };
					}
				}
				await noteTrialDecision(state, record, now);
				return outcome.decision;
			});
			if (routedDecision !== undefined && "block" in routedDecision) return routedDecision;
			if (routedDecision === undefined || prepared === undefined) return routedDecision;
			const current = prepared.run;
			const record = prepared.record;
			const config = prepared.config;
			const plan = current.plan;
			const spawnKey = event.spawnKey;
			if (spawnKey === undefined) return ledgerBlock("호스트가 스폰 키를 주지 않아 자식 실행을 결속하지 못했습니다. 다시 스폰하세요.", current, Date.now());
			const lane = record.lane === undefined ? undefined : plan?.lanes.find(candidate => candidate.name === record.lane);
			let authority: AgentAuthority;
			if (ctx.agent.kind === "main") {
				const policy = prepared.policy;
				if (policy === undefined) {
					return ledgerBlock("이 배치의 승인된 쓰기 권한을 확인하지 못했습니다. 같은 task 호출을 다시 보내 새 배치를 만드세요.", current, Date.now());
				}
				authority = {
					policy,
					root: current.root,
					runId: current.runId,
					...(lane === undefined ? {} : { lane: lane.name }),
					...(prepared.hold === undefined ? {} : { hold: prepared.hold }),
				};
			} else {
				const computed = await authorityFor({
					agent: event.agent,
					lane,
					shadows: state.shadows,
					config,
					root: current.root,
					auto: autoOn,
				});
				if (!computed.ok) return ledgerBlock(computed.reason, current, Date.now());
				authority = { ...computed.authority, runId: current.runId };
			}
			agentAuthorities.set(authorityKey(artifacts, spawnKey), authority);
			ownAuthority = authority;
			// A1-3: a private admission needs the host's isolation facts read now and found enabled with apply off. A
			// settings file changed after the placement, or one that cannot be read, refuses here.
			if (prepared.privatePlacement) {
				const atDispatch = await isolationAtDispatch();
				if (isolationOff(atDispatch) || isolationApplies(atDispatch)) {
					return ledgerBlock(PRIVATE_DISPATCH_CHANGED, current, Date.now());
				}
			}
			// What this exact spawn's role and trial approve travels with its admission: the child's own check reads this
			// snapshot, on the main thread as well as on any other, never the live team file. The decision made for this
			// spawn carries the trial; a historical spawn record is not consulted.
			const trial = record.trialId === undefined ? undefined : config.trials?.find(item => item.id === record.trialId);
			const approved = approvedEntries(config, event.agent, trial === undefined ? undefined : { model: trial.model, ...(trial.effort === undefined ? {} : { effort: trial.effort }) });
			// Only the guarded host can admit an integration candidate. A capable host missing any exact binding
			// refuses, rather than starting this item through the unguarded stock path.
			if (integrationCapable && prepared.privatePlacement) {
				const ports = boundIntegrationRuntime(current.sessionDir);
				const observation = preAuthorizedIsolation.get(spawnKey);
				const item = capturedLanes?.nativeTaskItem(spawnKey);
				if (ctx.agent.kind !== "main" || ports === undefined || observation === undefined || item === undefined ||
					placement === undefined || artifacts === undefined || state.approval === undefined) {
					return ledgerBlock("이 격리 배치의 감독·승인·아티팩트 저장소와 task 항목을 확인하지 못했습니다.", current, Date.now());
				}
				const director = directorIdentityFor({ sessionId: current.sessionId, sessionDir: current.sessionDir, parentId: ctx.agent.id });
				if (director.kind === "unknown") return ledgerBlock(director.problem.reason, current, Date.now());
				const dispatch = guardedDispatch(event);
				if (dispatch.kind === "unknown") return ledgerBlock(dispatch.problem.reason, current, Date.now());
				const proofInput = { director: director.value, item, profile: getActiveProfile() ?? "default", observation, dispatch: dispatch.value };
				const proof = bindGuardedIsolation(proofInput);
				if (proof.kind === "unknown") return ledgerBlock(proof.problem.reason, current, Date.now());
				const scopedModels = managedPool ? approved.flatMap(entry => {
					const slash = entry.selector.indexOf("/");
					if (slash <= 0) return [];
					const resolved = ctx.modelRegistry.find(entry.selector.slice(0, slash), entry.selector.slice(slash + 1));
					return resolved === undefined ? [] : [{
						...entry, selector: `${resolved.provider}/${resolved.requestModelId ?? resolved.id}`,
					}];
				}) : undefined;
				if (scopedModels?.length === 0) {
					return ledgerBlock("관리 워커에 승인된 모델을 실제 요청 경로로 해석하지 못했습니다.", current, Date.now());
				}
				const recheck = (): string | undefined => {
					if (timedOut || Date.now() >= decisionUntil) return CALL_TIME_UP;
					if (!stillOwn() || getLedgerRun(current.runId) !== current || current.closing || runs.runLanes() !== capturedLanes ||
						boundIntegrationRuntime(current.sessionDir) !== ports || preAuthorizedIsolation.get(spawnKey) !== observation) return CALL_REQUEST_ENDED;
					const fresh = bindGuardedIsolation(proofInput);
					if (fresh.kind === "unknown") return fresh.problem.reason;
					return runs.jobGate() ?? spendSendBlock(current.runId);
				};
				const key: AdmissionKey = { schema: "storm.integration-admission/v1", runId: current.runId, dispatch: dispatch.value.token };
				let slot: NativeSlotLease | undefined;
				let worker: Awaited<ReturnType<typeof persistChildAdmission>> | undefined;
				let admission: FrozenIntegrationAdmission | undefined;
				const rollback = async (): Promise<void> => {
					ports.capture.abandonBeforeDispatch(key);
					ports.attempt.discardAdmission(key);
					await Promise.allSettled([
						attempts.abandonSpawn({ runId: key.runId, spawnKey, dispatch: key.dispatch }),
						admission !== undefined ? ports.admission.abandonPrepared(admission)
							: slot !== undefined ? ports.admission.releaseSlot(slot, "not-dispatched") : undefined,
						worker === undefined ? undefined : serialized(admissionKey(key.runId, spawnKey), () =>
							revokeWorkerAdmissions(workerAdmissionAgentDir(), { key: worker!.key, attempt: worker!.record.attempt })),
					]);
				};
				try {
					if (!(await approvedIntegrationDefinition({ dispatch: dispatch.value, agent: event.agent, pluginAgentsDir: PLUGIN_AGENTS_DIR, approval: state.approval }))) {
						return ledgerBlock("호스트가 실제 로드한 에이전트 정의가 감독이 승인한 정의와 다릅니다.", current, Date.now());
					}
					const target = await integrationTarget(current.root);
					if (target === undefined) return ledgerBlock("격리 통합의 대상과 Git 저장소 신원을 확인하지 못했습니다.", current, Date.now());
					const source = await spaceIdentityOf(dispatch.value.sourceRoot);
					if (source?.device !== target.gitRoot.device || source.inode !== target.gitRoot.inode) {
						return ledgerBlock("호스트가 고정한 소스가 승인된 Git 작업 트리와 다릅니다.", current, Date.now());
					}
					const paths = lane?.files?.length ? await canonicalScope(target.authorizedRoot.canonicalPath, lane.files) : undefined;
					if (lane?.files?.length && paths === undefined) return ledgerBlock("레인의 승인된 쓰기 범위를 실제 대상 안에서 확인하지 못했습니다.", current, Date.now());
					const scope: FrozenScope = paths === undefined ? { kind: "unbounded" } : { kind: "paths", paths };
					const beforeSlot = recheck();
					if (beforeSlot !== undefined) return ledgerBlock(beforeSlot, current, Date.now());
					// The native session owns this exact artifact path even when no spill has materialized it yet.
					await mkdir(artifacts, { recursive: true, mode: 0o700 });
					const artifactRoot = await spaceIdentityOf(artifacts);
					if (artifactRoot === undefined) return ledgerBlock("격리 아티팩트 저장소의 물리 신원을 확인하지 못했습니다.", current, Date.now());
					const reserved = await ports.admission.reserveSlot({ key, target, item, profile: proof.value.profile, nativeSlotPath: dispatch.value.slotPath });
					if (reserved.kind === "unknown") return ledgerBlock(reserved.problem.reason, current, Date.now());
					slot = reserved.value;
					const beforeWrite = recheck();
					if (beforeWrite !== undefined) return ledgerBlock(beforeWrite, current, Date.now());
					try {
						worker = await persistChildAdmission({ ctx, run: current, artifacts, childId: spawnKey, authority, approved,
							...(lane === undefined ? {} : { lane }), ...(prepared.hold === undefined ? {} : { hold: prepared.hold }) });
					} catch (error) {
						return admissionStoreBlock(error, current, Date.now());
					}
					const startedAt = Date.now();
					if (lane !== undefined) {
						const baseline = await attempts.admitSpawn({ runId: key.runId, parentId: ctx.agent.id, spawnKey, lane, artifactMode: "isolated",
							...(record.targetResults === undefined ? {} : { targetResults: record.targetResults }),
							startedAt, native: { dispatch: key.dispatch, toolCallId: item.toolCallId } });
						if (!baseline.ok) return ledgerBlock(baseline.reason, current, Date.now());
					}
					const frozen = await ports.attempt.prepareAdmission({
						admission: {
							key, candidateId: integrationCandidateId(key), director: director.value, target, artifactRoot, item,
							placementOrdinal: placement, approvedDefinitionDigest: dispatch.value.definition.digest,
							approvalDigest: sha256Hex(canonicalJson(state.approval)),
							workerAdmission: { key: worker.key, attempt: worker.record.attempt, ...(worker.record.approved === undefined ? {} : { approved: worker.record.approved }) },
							scope, policy: proof.value, slot, startedAt,
						},
						placement: lane === undefined ? { kind: "unplanned" } : { kind: "planned", lane: lane.name },
					});
					if (frozen.kind === "unknown") return ledgerBlock(frozen.problem.reason, current, Date.now());
					admission = frozen.value;
					const durable = await ports.admission.persistPrepared(admission);
					if (!durable.ok) return ledgerBlock(durable.problem.reason, current, Date.now());
					const unsettled = await settleEndRevokes(key.runId);
					if (unsettled !== undefined) return ledgerBlock(unsettled, current, Date.now());
					const lastCheck = recheck();
					if (lastCheck !== undefined) return ledgerBlock(lastCheck, current, Date.now());
					preparedNative = {
						admission, ports, recheck, rollback,
						...(scopedModels === undefined ? {} : { managed: { models: scopedModels, expiresAt: worker.record.expiresAt } }),
						record: () => {
							noteRunSpawn(current.runId, record);
							if (lane === undefined) return;
							const delivered = contractDigests.placed.get(`${current.runId}\0${lane.name}`);
							if (delivered !== undefined) contractDigests.sent.set(`${current.runId}\0${spawnKey}`, delivered);
						},
					};
					return routedDecision;
				} finally {
					if (preparedNative === undefined) await rollback();
				}
			}
			// Persist before returning: the child's own hooks run in its session, which may be another thread. A failure
			// here blocks the spawn rather than allowing an unverifiable writer.
			try {
				await persistChildAdmission({
					ctx,
					run: current,
					artifacts,
					childId: spawnKey,
					...(lane === undefined ? {} : { lane }),
					authority,
					...(ctx.agent.kind === "main" && prepared.hold !== undefined ? { hold: prepared.hold } : {}),
					approved,
				});
			} catch (error) {
				return admissionStoreBlock(error, current, Date.now());
			}
			// The lane's required results need their pre-write state before the child starts. This runs after every
			// existing refusal and the ledger binding, so a failed baseline is the only new block here.
			if (ctx.agent.kind === "main" && record.lane !== undefined && plan !== undefined) {
				const laneRow = plan.lanes.find(candidate => candidate.name === record.lane);
				if (laneRow !== undefined) {
					const artifactMode = laneRow.isolationReason !== undefined || config.isolation === "isolated" ? "isolated" : "shared";
					const admitted = await attempts.admitSpawn({
						runId: current.runId,
						parentId: ctx.agent.id,
						spawnKey,
						lane: laneRow,
						...(record.targetResults === undefined ? {} : { targetResults: record.targetResults }),
						artifactMode,
						startedAt: Date.now(),
					});
					if (!admitted.ok) return ledgerBlock(admitted.reason, current, Date.now());
					// The worker's assignment carried this lane's contract block when its task call was placed.
					const delivered = contractDigests.placed.get(`${current.runId}\0${laneRow.name}`);
					if (delivered !== undefined) contractDigests.sent.set(`${current.runId}\0${spawnKey}`, delivered);
				}
			}
			if (timedOut) return closed();
			if (!stillOwn()) return moved();
			if (current.runId === runs.runId()) {
				const gate = runs.jobGate();
				if (gate !== undefined) return ledgerBlock(gate, current, Date.now());
			}
			noteRunSpawn(current.runId, record);
			return routedDecision;
		};
		return failClosed(event.agent, () => capturedRunId !== undefined || autoOn || anyLedgerRun(), decide, {
			expired: limit.expired,
			onBlock: block => {
				// Only the run captured at entry may receive the blocked record: never a fresh run in the same tree.
				const run = getLedgerRun(capturedRunId);
				if (run) noteRunSpawn(run.runId, refusalRecord(blockedSpawn(event, block, Date.now())));
			},
		}).finally(limit.cancel).then(async routed => {
			let decision = routed;
			// The spawn is routed only after the authority of any worker whose place it took has really been withdrawn (R-final N4).
			if (preparedNative === undefined && decision !== undefined && !("block" in decision) && capturedRunId !== undefined && ctx.agent.kind === "main") {
				const unsettled = await settleEndRevokes(capturedRunId);
				if (unsettled !== undefined) decision = { block: true, reason: unsettled };
			}
			if (preparedNative !== undefined) {
				const pending = preparedNative;
				try {
					if (decision === undefined || !("block" in decision)) {
						const reason = pending.recheck();
						if (reason !== undefined) decision = { block: true, reason };
						else {
							const tracked = pending.ports.capture.track(pending.admission, pending.managed !== undefined);
							if (!tracked.ok) decision = { block: true, reason: tracked.problem.reason };
							else {
								const committed = pending.ports.attempt.commitAdmission(pending.admission.key);
								if (!committed.ok) decision = { block: true, reason: committed.problem.reason };
								else {
									pending.record();
									if (pending.managed !== undefined) {
										const { admission, managed } = pending;
										let grants = managedGrants.get(admission.key.runId);
										if (grants === undefined) managedGrants.set(admission.key.runId, (grants = new Map()));
										grants.set(admission.item.handle, {
											...managed, admission, live: runs.liveCheck(ctx), kind: "first", attempt: admission.workerAdmission.attempt,
										});
										return { ...decision, requireChildEntry: {
											guard: admission.policy.guardBuild,
											admission: {
												runId: admission.key.runId, admissionKey: admission.workerAdmission.key,
												admissionAttempt: admission.workerAdmission.attempt,
											},
										} };
									}
									return { ...decision, requireChildEntry: { guard: pending.admission.policy.guardBuild } };
								}
							}
						}
					}
				} catch {
					decision = { block: true, reason: "격리 자식의 최종 증명을 게시하지 못해 시작하지 않았습니다." };
				}
				void pending.rollback().catch(() => undefined);
			}
			// A refused spawn must not keep its lane/write/capacity reservation or its enforced authority: another
			// worker may start.
			if (decision !== undefined && "block" in decision && event.spawnKey !== undefined) {
				capturedLanes?.cancel(event.spawnKey, placement);
				const run = getLedgerRun(capturedRunId);
				const slot = run === undefined ? undefined : workerSlot(run.runId, event.spawnKey);
				if (run !== undefined && slot !== undefined && slotOwners.get(slot) === decisionToken) releaseWorkerSlot(run.runId, event.spawnKey);
				const authorityId = authorityKey(artifacts, event.spawnKey);
				if (ownAuthority !== undefined && agentAuthorities.get(authorityId) === ownAuthority) agentAuthorities.delete(authorityId);
			}
			return decision;
		});
	});

	/**
	 * Pushed deliveries (`async-result` messages) given to the collector, by what identifies the message. omp tells Storm
	 * of a delivery through `message_end`, which it does not wait for before it builds the director's next request: that
	 * request's `context` hook gives the delivery to the collector too when it comes first. Whichever comes first starts
	 * the one evaluation; the other joins it, so a delivery is evaluated once and the notice it leaves is ready for the
	 * request that carries the delivery.
	 */
	/**
	 * The host's job rows for one run, with a job that names a lane replaced by the worker this run admitted for it. The
	 * lane is the key the director reads (A1-5); the collector binds attempts by the host's exact agent id.
	 */
	const jobsForRun = (ctx: ExtensionContext, runId: string): readonly AttemptHostJob[] => {
		const lanes = runs.runLanes();
		if (lanes === undefined || lanes.runId !== runId) return hostJobs(ctx);
		return hostJobs(ctx).map(job =>
			typeof job.agentId === "string"
				? { ...job, agentId: lanes.agentForLane(job.agentId) ?? job.agentId }
				: job,
		);
	};

	/** Capture belongs to the native conversation even after its run ledger has closed. */
	const captureOwner = (ctx: ExtensionContext) => {
		const sessionId = mainSessionId(ctx);
		const sessionDir = agentScope(ctx);
		if (sessionId === undefined || sessionDir === undefined) return undefined;
		const capture = boundIntegrationRuntime(sessionDir)?.capture;
		if (capture === undefined) return undefined;
		const origin = directorIdentityFor({ sessionId, sessionDir, parentId: ctx.agent.id });
		return origin.kind === "known" ? { director: origin.value, capture } : undefined;
	};
	if (managedPool) {
		const onEnd = pi.on as unknown as (name: "managed_worker_end", handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) => void;
		onEnd.call(pi, "managed_worker_end", async (event, ctx) => {
			if (!isRecord(event) || event.kind !== "native_end" || !isRecord(event.capture)) return;
			const turn = parseWorkerTurnScope(event.workerTurn);
			const owner = captureOwner(ctx);
			if (!turn || !owner || owner.director.sessionId !== turn.ownerSessionId ||
				owner.director.sessionInstance !== turn.ownerInstanceKey || owner.director.parentId !== turn.parentAgentId) return;
			const { sessionFile, sessionFileIdentity, checkout } = event.capture;
			if (typeof sessionFile !== "string" || !isRecord(sessionFileIdentity) || !isRecord(checkout) ||
				typeof sessionFileIdentity.device !== "string" || typeof sessionFileIdentity.inode !== "string" ||
				typeof checkout.cwd !== "string" || typeof checkout.device !== "string" || typeof checkout.inode !== "string" ||
				typeof event.observedAt !== "number") return;
			const ports = boundIntegrationRuntime(owner.director.sessionDir);
			if (!ports) return;
			const claim = turn.kind === "first" ? await ports.admission.readClaim({
				schema: "storm.integration-admission/v1", runId: turn.runId, dispatch: turn.dispatchId,
			}) : undefined;
			if ((turn.kind === "first" && claim?.kind !== "known") || mainSessionId(ctx) !== turn.ownerSessionId ||
				boundIntegrationRuntime(owner.director.sessionDir) !== ports) return;
			const closed = await endWorkerAdmissionTurn({
				agentDir: workerAdmissionAgentDir(), key: turn.admissionKey, attempt: turn.admissionAttempt,
				turnToken: turn.token, childSessionId: turn.actorSessionId,
			});
			if (closed.kind === "refused" || mainSessionId(ctx) !== turn.ownerSessionId ||
				boundIntegrationRuntime(owner.director.sessionDir) !== ports) return;
			const capture: ManagedCaptureEnd["capture"] = {
				sessionFile, sessionFileIdentity: { device: sessionFileIdentity.device, inode: sessionFileIdentity.inode },
				checkout: { cwd: checkout.cwd, device: checkout.device, inode: checkout.inode },
			};
			if (claim?.kind === "known") {
				if (!owner.capture.observeManagedEnd({
					director: owner.director, workerTurn: turn, capture, observedAt: event.observedAt,
					claim: claim.value, claimTurnToken: closed.binding.turn.token,
				})) return;
			} else if (
				closed.binding.child.checkout.device !== capture.checkout.device ||
				closed.binding.child.checkout.inode !== capture.checkout.inode ||
				closed.binding.child.sessionFile.device !== capture.sessionFileIdentity.device ||
				closed.binding.child.sessionFile.inode !== capture.sessionFileIdentity.inode
			) return;
			const grant = managedGrants.get(turn.runId)?.get(turn.agentId);
			if (grant?.attempt === turn.admissionAttempt && grant.kind === turn.kind) grant.endedToken = turn.token;
			if (getLedgerRun(turn.runId)?.sessionId === turn.ownerSessionId) {
				noteAgentEnd({ id: turn.agentId, scope: owner.director.sessionDir, now: event.observedAt, settled: true });
				noteLaneAgentEnd(turn.runId, turn.agentId);
				releaseWorkerSlot(turn.runId, turn.agentId);
				touchRun(turn.runId);
			}
		});
		const onWake = pi.on as unknown as (name: "managed_worker_wake", handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) => void;
		onWake.call(pi, "managed_worker_wake", async (event, ctx) => {
			const refuse = { block: true, reason: "[storm:authority] 이 관리 워커의 정확한 후속 지시와 종료된 시도를 확인하지 못했습니다." };
			if (!isRecord(event) || event.revision !== 1 || event.toolName !== "write" ||
				typeof event.toolCallId !== "string" || typeof event.recipient !== "string" ||
				!isRecord(event.owner) || !isRecord(event.prior)) return refuse;
			const proposal = wakeProposals.get(event.toolCallId);
			if (!proposal || proposal.opened || event.bodyDigest !== proposal.bodyDigest) return refuse;
			const previous = proposal.previous;
			const { admission } = previous;
			const grants = managedGrants.get(admission.key.runId);
			if (!grants || grants.get(event.recipient) !== previous || !previous.endedToken ||
				event.recipient !== admission.item.handle || event.prior.token !== previous.endedToken ||
				event.prior.runId !== admission.key.runId || event.prior.admissionKey !== admission.workerAdmission.key ||
				event.prior.admissionAttempt !== previous.attempt || event.prior.guard !== admission.policy.guardBuild ||
				event.owner.agentId !== ctx.agent.id || event.owner.sessionId !== admission.director.sessionId ||
				event.owner.instanceKey !== admission.director.sessionInstance || !previous.live().ok) return refuse;
			const spend = spendSendBlock(admission.key.runId);
			if (spend !== undefined) return { block: true, reason: spend };
			const job = runs.jobGate();
			if (job !== undefined) return { block: true, reason: job };
			proposal.opened = true;
			const opened = await proposal.open();
			if (!opened.ok) return { block: true, reason: opened.reason };
			const currentSpend = spendSendBlock(admission.key.runId);
			const currentJob = runs.jobGate();
			if (wakeProposals.get(event.toolCallId) !== proposal || grants.get(event.recipient) !== previous ||
				mainSessionId(ctx) !== admission.director.sessionId || !previous.live().ok || currentSpend !== undefined || currentJob !== undefined ||
				opened.record.key !== admission.workerAdmission.key || opened.record.attempt === previous.attempt) {
				await revokeWorkerAdmissions(workerAdmissionAgentDir(), { key: opened.record.key, attempt: opened.record.attempt });
				return currentSpend === undefined && currentJob === undefined ? refuse : { block: true, reason: currentSpend ?? currentJob };
			}
			const issued: ManagedGrant = {
				admission, models: previous.models, expiresAt: opened.record.expiresAt, live: previous.live,
				kind: "wake", attempt: opened.record.attempt,
			};
			proposal.issued = issued;
			grants.set(event.recipient, issued);
			return {
				toolCallId: event.toolCallId, recipient: event.recipient, bodyDigest: proposal.bodyDigest,
				guard: admission.policy.guardBuild,
				admission: { runId: opened.record.runId, admissionKey: opened.record.key, admissionAttempt: opened.record.attempt },
			};
		});
		const onWakeEntry = pi.on as unknown as (name: "managed_worker_wake_entry", handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) => void;
		onWakeEntry.call(pi, "managed_worker_wake_entry", async (event, ctx) => {
			const prior = managedChild;
			const turn = isRecord(event) ? parseWorkerTurnScope(event.workerTurn) : undefined;
			if (!prior || !turn || turn.kind !== "wake") return { block: true, reason: "[storm:authority] 이전 관리 워커의 진입 증거가 없습니다." };
			const result = await managedStorage().bindWake({
				ctx, event, prior, window: integrationWindow(undefined),
				live: () => closeoutSessionId(ctx) === turn.actorSessionId ? { ok: true } : { ok: false, reason: "관리 워커 세션이 바뀌었습니다." },
			});
			if (result.kind === "unknown") return { block: true, reason: result.problem.reason };
			pendingManagedChild = result.value;
			return result.value.acknowledgement;
		});
	}
	const capturePush = (ctx: ExtensionContext, message: unknown): void => {
		if (!isRecord(message) || message.customType !== "async-result") return;
		const owner = captureOwner(ctx);
		try {
			owner?.capture.observeAsync({ director: owner.director, carrier: "push", details: message, observedAt: Date.now() });
		} catch {
			// Consumption of a native result does not depend on Storm successfully observing it.
		}
	};

	const observedDeliveries = new Map<string, Promise<void>>();
	const OBSERVED_DELIVERIES_MAX = 128;
	// A message without its own timestamp has no identity that tells two identical answers apart (the same worker may
	// answer the same words again): it is never joined to an earlier evaluation, only evaluated when `message_end` says so.
	const isPushedDelivery = (message: unknown): message is Record<string, unknown> =>
		isRecord(message) && message.customType === "async-result";
	const observeDelivery = (ctx: ExtensionContext, runId: string, message: unknown): Promise<void> => {
		// Keep one fixed-size key, not the serialized output of up to a full batch. Include the exact run so a
		// retained key can never coalesce a delivery for a later owner. Native payloads are JSON-compatible.
		const key = isPushedDelivery(message) && typeof message.timestamp === "number"
			? sha256Hex(JSON.stringify([runId, message.timestamp, message.content, message.details]))
			: undefined;
		const known = key === undefined ? undefined : observedDeliveries.get(key);
		if (known !== undefined) return known;
		const observedAt = Date.now();
		const observing = attempts.observeMessage({ runId, parentId: ctx.agent.id, message, observedAt, jobs: jobsForRun(ctx, runId) });
		if (key !== undefined) {
			observedDeliveries.set(key, observing);
			if (observedDeliveries.size > OBSERVED_DELIVERIES_MAX) observedDeliveries.delete(observedDeliveries.keys().next().value as string);
		}
		return observing;
	};

	/**
	 * Native execution proofs for the director's provider projection. One instance per extension load; only the main
	 * conversation uses it, and every conversation boundary clears it. A different run starts empty.
	 */
	const directorDeliveries = new DirectorDeliveryIndex();
	/** The exact identities a proof may name for this request: the native conversation and the director agent. */
	const deliveryOwners = (ctx: ExtensionContext): string[] => {
		const native = mainSessionId(ctx);
		return native === undefined || native === ctx.agent.id ? [ctx.agent.id] : [native, ctx.agent.id];
	};
	/**
	 * The exact scope an ack/wait/projection event must still share: this run, its captured native session, the same
	 * director agent and the run's placement table. A switch or a finished run makes all of them fail together.
	 */
	const exactDeliveryScope = (runId: string, nativeSessionId: string | undefined, ctx: ExtensionContext): RunLanes | undefined => {
		if (nativeSessionId === undefined || ctx.agent.kind !== "main" || runs.runId() !== runId) return undefined;
		const ledger = getLedgerRun(runId);
		if (ledger === undefined || ledger.sessionId !== nativeSessionId || ledger.directorId !== ctx.agent.id) return undefined;
		const lanes = runs.runLanes();
		return lanes !== undefined && lanes.runId === runId ? lanes : undefined;
	};
	/**
	 * Project the director's provider messages only when every native fact is exact: the live run, its captured
	 * conversation, the placement table, an observed execution-token owner and a persisted result row. The original
	 * provider array is never touched; a kept proxy is replaced by its original message before returning.
	 */
	const projectDirectorMessages = <Message,>(ctx: ExtensionContext, runId: string, messages: Message[]): Message[] | undefined => {
		const native = mainSessionId(ctx);
		const lanes = exactDeliveryScope(runId, native, ctx);
		const ownerSessionId = directorDeliveries.owner();
		if (lanes === undefined || ownerSessionId === undefined) return undefined;
		if (ownerSessionId !== native && ownerSessionId !== ctx.agent.id) return undefined;
		const evidence = runs.directorDeliveryEvidence();
		if (evidence === undefined) return undefined;
		const prepared = withHostExecutionProofs(messages);
		const request = {
			runId,
			ownerSessionId,
			placement: (agentId: string) => lanes.deliveryPlacement(agentId),
			attempts: evidence.results.flatMap(row =>
				typeof row.attemptId === "string"
					? [{
							attemptId: row.attemptId,
							state: row.state,
							...(row.lane === undefined ? {} : { lane: row.lane }),
							...(row.scope === undefined ? {} : { scope: row.scope }),
						}]
					: [],
			),
			unplanned: evidence.unplanned.map(record => ({
				id: record.id,
				agent: record.agent,
				...(record.lane === undefined ? {} : { lane: record.lane }),
				...(record.status === undefined ? {} : { status: record.status }),
			})),
		};
		const inspectAll = runRecordRef(runId);
		let projection: DirectorContextProjection<Message>;
		try {
			projection = projectDirectorContext({
				ownerSessionId,
				messages: prepared.messages,
				confirmExecution: proof => directorDeliveries.confirm(proof, request),
				...(inspectAll === undefined ? {} : { inspectAll }),
			});
		} catch {
			return undefined;
		}
		if (!projection.changed) return undefined;
		return projection.messages.map(message => prepared.originals.get(message) ?? message);
	};

	// The end of the director's turn is what releases its path edits (decision D2). Positive events only: no timer, never the end
	// of one call (a formatter writes an earlier call's file during a later call of the same message), never `agent_end` (it
	// carries the whole history and can arrive twice), never a prune or the run's end.
	// 1. A clean turn (every edit and write call of the message ended without an error): the calls this event names.
	// 2. An unclean one (any of them was refused, blocked, failed or aborted): kept, because the host may still be committing
	//    what an aborted call wrote. The next completed assistant message of this conversation ends them (below).
	pi.on("turn_end", (event, ctx) => {
		runs.ingestPaidSpend();
		if (ctx.agent.kind !== "main") return;
		// Every call of this message has executed (or was aborted); nothing of it can still start after its turn end. The
		// message's own call ids and the refusal notes exist only until here, so no proof accumulates across messages (RF4-5).
		revisableDirectorCalls.clear();
		refusedDirectorCalls.clear();
		messageDirectorCalls = new Set();
		const held = [...directorCallIds(event)].filter(id => directorHolds.has(id));
		if (held.length === 0 || !directorTurnClean(event)) return;
		releaseDirectorHolds(held);
		// The hold no longer keeps the row away from the tree: the final bytes an earlier formatter of the message wrote
		// are judged now. A rejection only warns; an observation still in flight is awaited by the controller.
		void runs.refreshDirectorTree(runs.runId()).catch((error: unknown) => {
			if (ctx.hasUI) ctx.ui.notify(`Storm이 감독 편집 뒤 작업 트리를 관측하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`, "warning");
		});
		// The director's edit no longer holds the tree: the live view stops showing it.
		const active = runs.active();
		if (active) showRunStatus(ctx, active, runs.phase());
	});

	pi.on("message_end", async (event, ctx) => {
		runs.ingestPaidSpend();
		rememberMainAgent(ctx);
		// 3. The backstop for all of it. On the host (19.2.1) the hooks of a message's calls run first, then that message's own
		//    `message_end` comes, then its calls execute: so this event must never free the holds of the message it ends. A
		//    hold is `seen` once the `message_end` of the message carrying its call was handled; a completed assistant message
		//    after that one means the loop made and finished another request, which it does only after the earlier batch is over
		//    (the host hands one extension its events in the order it emitted them). Only such a hold is released here.
		if (ctx.agent.kind === "main" && isAssistantMessage(event.message)) {
			const own = directorCallIds({ message: event.message });
			// Whatever this message's stop reason, its call ids were carried by a `message_end` this handler now saw. A hold that a
			// later hook commits for one of them (the recovered-event order) is born seen and the next completed answer can end it.
			// Remembering is scoped to this message; a message too wide to remember whole remembers nothing, so such a hold is
			// not treated as seen (the safe direction) instead of every hold of the message being released by an unrelated end.
			messageDirectorCalls = own.size > MESSAGE_CALL_IDS_MAX ? new Set() : own;
			if (completedAssistantMessage(event.message)) {
				const older = [...directorHolds].filter(([id, hold]) => hold.seen && !own.has(id)).map(([id]) => id);
				// A table entry this handler never heard of (a restart of the handler's state) is older than this message too.
				const unknown = (runs.runLanes()?.directorCalls() ?? []).filter(id => !directorHolds.has(id) && !own.has(id));
				const released = [...older, ...unknown];
				releaseDirectorHolds(released);
				// The backstop freed real holds: judge the tree the director's message left, with the same warning-only
				// isolation as the turn's own end.
				if (released.length > 0) {
					void runs.refreshDirectorTree(runs.runId()).catch((error: unknown) => {
						if (ctx.hasUI) ctx.ui.notify(`Storm이 감독 편집 뒤 작업 트리를 관측하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`, "warning");
					});
				}
				// The director's edit no longer holds the tree: the live view stops showing it now, not at the next record change.
				const active = released.length === 0 ? undefined : runs.active();
				if (active) showRunStatus(ctx, active, runs.phase());
			}
			for (const id of own) {
				const hold = directorHolds.get(id);
				if (hold !== undefined) hold.seen = true;
			}
		}
		// A finished background task is a custom `async-result` message on the parent, not an assistant turn. Observe it
		// before the usage guard, which has no usage to read for that message.
		if (ctx.agent.kind === "main") {
			capturePush(ctx, event.message);
			const runId = runs.runId();
			if (runId !== undefined && isPushedDelivery(event.message)) await observeDelivery(ctx, runId, event.message);
		}
		const usage = assistantUsage(event.message);
		if (!usage) return;
		const ledger = ctx.agent.kind === "main" ? getLedgerRun(runs.runId()) : childLedger(ctx);
		const nativePaid = ledger?.paid !== undefined;
		if (ctx.agent.kind === "sub") {
			// A bare child has no attested Storm owner: its own native session is never substituted. A child on another thread
			// (a pooled worker) never reaches here with a request; it was stopped before its first one.
			if (ledger === undefined) return;
			noteAgentRun(ctx.agent.id, ledger.runId, ledger.sessionDir);
			if (usage.promptTokens > 0) {
				noteAgentUsage({
					id: ctx.agent.id,
					model: usage.selector,
					promptTokens: usage.promptTokens,
					costUsd: usage.usd,
					now: Date.now(),
					scope: ledger.sessionDir,
				});
			}
		} else if (usage.promptTokens > 0) {
			runs.noteMainContext(usage.promptTokens);
		}
		if (usage.usd <= 0) return;
		if (ctx.agent.kind === "main") runs.noteMainSpend(usage.usd);
		const run = nativePaid ? undefined : ledger === undefined ? undefined : recordCost(ledger.runId, usage.selector, usage.usd);
		if (run) touchRun(run.runId);
		// A trial's budget counts what the subagents routed to its candidate spend on that candidate. Only the run its
		// parent admitted supplies the session store; a bare child's own native session is never a Storm session.
		if (ctx.agent.kind !== "sub" || ledger === undefined) return;
		const state = await stateCache.get(runEnv(ledger));
		const load = state.config;
		const trialId = load.status === "ok" ? trialCharge(ctx.agent.id, usage.selector, load.config, ledger.sessionDir) : undefined;
		if (trialId === undefined) return;
		const trial = load.status === "ok" ? load.config.trials?.find(t => t.id === trialId) : undefined;
		await updateTrialState(state.sessionDir, trialId, current => markTrialStop(trial, { ...current, costUsd: current.costUsd + usage.usd }, Date.now()));
	});

	// Native task/follow-up progress carries the host's retry count before an async delivery names its failure. The
	// collector binds it only to the exact run/parent/tool call it already tracks; no new retry or model parsing.
	pi.on("tool_execution_update", async (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const runId = runs.runId();
		if (runId === undefined || (event.toolName !== "task" && event.toolName !== "write")) return;
		attempts.observeProgress({
			runId,
			parentId: ctx.agent.id,
			toolCallId: event.toolCallId,
			partialResult: event.partialResult,
			observedAt: Date.now(),
		});
	});

	/**
	 * A child turn is running. The host emits `agent_start` for every turn, but `before_agent_start` only for a fresh
	 * prompt or revive: a settled agent resumed by `write agent://<id>` never gets the latter. Both call this, so the
	 * ledger entry turns running and a follow-up admitted for it stops being a pending start, in the run that owns its
	 * lane. Idempotent; a child without the parent's run binding changes nothing.
	 */
	const noteChildTurnStart = (ctx: ExtensionContext, ledger: LedgerRun | undefined = childLedger(ctx)): void => {
		if (ledger === undefined) return;
		const { id, name, parentId } = ctx.agent;
		// Which lane the hub's `<run>-lane-N` row is: the run's spawn for this handle, else the grant a follow-up opened for it.
		const spawn = runSpawns(ledger.runId).findLast(item => item.spawnKey === id && item.outcome !== "blocked");
		const grant = agentAuthorities.get(authorityKey(artifactsOf(ctx), id));
		const lane = spawn !== undefined ? (spawn.lane ?? null) : grant?.runId === ledger.runId ? (grant.lane ?? null) : undefined;
		noteAgentStart({
			...(lane === undefined ? {} : { lane }),
			id,
			name,
			...(parentId ? { parentId } : {}),
			...(name.startsWith(ROLE_AGENT_PREFIX) ? { role: name.slice(ROLE_AGENT_PREFIX.length) } : {}),
			runId: ledger.runId,
			scope: ledger.sessionDir,
			now: Date.now(),
		});
		noteLaneAgentStart(ledger.runId, id);
		touchRun(ledger.runId);
	};

	/** `task` calls Storm refused, by the host's call id, until their result is settled; one per session's extension. */
	const refusedCalls = new RefusedCalls();
	/**
	 * Frees exactly what one failed, blocked or cancelled director call reserved, by the host's own call id: its
	 * follow-up reactivation slot, its unspawned lane placements and its unstarted follow-up admission, plus any spawn
	 * handles the call names. Work that already started (a running agent, an admitted worker) is never released, and
	 * running it twice is harmless: the second call finds nothing of this call id left.
	 */
	const taskHandles = (input: unknown): string[] => {
		const echoed = input as { name?: unknown; tasks?: unknown } | undefined;
		const items = Array.isArray(echoed?.tasks) ? echoed.tasks : [echoed];
		return items.flatMap(item =>
			typeof item === "object" && item !== null && "name" in item && typeof item.name === "string" ? [item.name] : [],
		);
	};
	const releaseFailedCall = (runId: string, callId: string, handles: readonly string[] = []): void => {
		const scope = getLedgerRun(runId)?.sessionDir;
		const running = new Set(scope === undefined ? [] : listAgents({ runId, scope }).filter(agent => agent.state === "running").map(agent => agent.id));
		const followKey = `${runId}\0${callId}`;
		const follow = followCapacityCalls.get(followKey);
		followCapacityCalls.delete(followKey);
		startNotes.delete(followKey);
		if (follow !== undefined && follow.runId === runId && !running.has(follow.agentId)) releaseWorkerSlot(runId, follow.agentId);
		const lanes = runs.runLanes();
		const placed = lanes?.runId === runId ? lanes.releaseCall(callId, running) : [];
		for (const name of new Set([...placed, ...handles])) {
			if (!running.has(name) && workerSlot(runId, name) !== undefined) releaseWorkerSlot(runId, name);
			shelllessReviewers.delete(`${runId}\0${name}`);
		}
	};

	// Agent ledger: each subagent session reports its own turns and end; omp offers no parent-side view of them.
	pi.on("before_agent_start", async (event, ctx) => {
		runs.ingestPaidSpend();
		if (ctx.agent.kind === "main") {
			rememberMainAgent(ctx);
			// Without a native session identity there is no Storm policy to apply; the ordinary conversation is untouched.
			const sessionId = mainSessionId(ctx);
			if (sessionId === undefined) return undefined;
			const generation = sessionGeneration;
			const auto = autoFor(sessionId);
			// Only an ordinary prompt carries a user request. A revive has no prompt, and Storm's own run messages
			// are generated continuations: neither may capture or replace the task a plan opens. Both still get the
			// stable bootstrap below, so the system prompt does not change between an ordinary and a revived turn.
			if (event.reason === "prompt") {
				const prompt = typeof event.prompt === "string" ? event.prompt : "";
				const text = prompt.trimStart();
				// Storm's own messages (a round, an adjustment nudge) are generated: a prompt that starts with their tag is
				// never the user's, whatever the run's state is when the turn begins.
				const runMessage = STORM_MESSAGE_TAGS.some(tag => text.startsWith(tag));
				if (!runMessage) {
					// The host can start a new prompt while its detached terminal agent_end is still closing Storm's run.
					// Wait for that decision and lease release before deciding if this is a new task or run context.
					if (auto.settling !== undefined) {
						await auto.settling.catch(() => undefined);
						if (generation !== sessionGeneration || mainSessionId(ctx) !== sessionId || autos.get(sessionId) !== auto) return undefined;
					}
					// A message the user types while the director is paused on background work is a new request: the paused
					// request ends here instead of being kept in place of the user's words. Background results that wake the
					// director later are not prompts and continue the request they belong to (see `agent_end`).
					const wasPaused = auto.paused === true;
					auto.paused = false;
					if (wasPaused && (runs.runId() === undefined || integrationCapable)) resetAutoRequest(auto);
					if (text === "") {
						// A photo-only or empty prompt cannot become a text run task; a later plan refuses it explicitly.
						if (runs.runId() === undefined) resetAutoRequest(auto);
						return undefined;
					}
					// The first ordinary prompt of a turn is the only one that is the user's ask. Later synthetic
					// continuations, tool-loop reminders and steers must not replace it; a prompt while this session
					// directs is run context. Storm's own turns open no `before_agent_start` (hidden round, facts turn)
					// or start with its tag (visible round), so their text never becomes the request.
					if (auto.turnOpen !== true) {
						auto.turnOpen = true;
						const runId = runs.runId();
						if (runId !== undefined) {
							// A steer inside a turn Storm opened is not a new request (`turnLive`): raising it would make
							// every running task call look like it lost its request and be refused (4.11절 2번).
							if (auto.turnLive !== true) {
								auto.turnStartedAt = Date.now();
								auto.request = ++autoRequestSerial;
								decisions.nextRequest(sessionId, sessionGeneration);
							}
							await runs.onUserPrompt(ctx);
						} else if (auto.task === undefined) {
							auto.task = prompt;
							auto.turnStartedAt = Date.now();
							auto.request = ++autoRequestSerial;
							// The first prompt of a user turn starts its request; decisions never inherit from the last one.
							decisions.nextRequest(sessionId, sessionGeneration);
						}
						// The past-tense status line speaks for the silence between runs, not for this prompt; it is dropped
						// whether or not a run is open, or the line would outlive the next user message (6.1절).
						runs.clearSettled(sessionId);
					}
					await refreshAuto(ctx, () => stateCache.get(projectEnv(ctx)));
				}
				// A switch during the read must not attach Storm guidance to another conversation's prompt.
				if (generation !== sessionGeneration || mainSessionId(ctx) !== sessionId) return undefined;
			}
			const autoOn = autos.get(sessionId) === auto && auto.enabled;
			const activeRun = getLedgerRun(runs.runId());
			const manualOn = activeRun !== undefined && activeRun.sessionId === sessionId;
			// A block applies only while its mode does. Dropping a block this handler added earlier keeps auto-off and
			// post-run prompts free of Storm text instead of leaving the host's promoted base prompt stale.
			const wanted = new Set<string>();
			if (autoOn || manualOn) wanted.add(DECISION_INSTRUCTION);
			if (autoOn) wanted.add(AUTO_INSTRUCTION);
			const kept = event.systemPrompt.filter(entry => (entry !== AUTO_INSTRUCTION && entry !== DECISION_INSTRUCTION) || wanted.has(entry));
			const additions = [...wanted].filter(block => !kept.includes(block));
			if (additions.length === 0 && kept.length === event.systemPrompt.length) return undefined;
			return { systemPrompt: [...kept, ...additions] };
		}
		if (managedChild !== undefined) {
			const turn = currentManagedChild(ctx);
			if (!turn) {
				ctx.abort();
				return undefined;
			}
			const state = await stateCache.get(envForSession(turn.ownerSessionId, managedChild.record.targetRoot));
			if (currentManagedChild(ctx)?.token !== turn.token) return undefined;
			const section = state.config.status === "ok" ? docPromptFor(ctx.agent.name, state.config.config) : undefined;
			return section && !event.systemPrompt.includes(section) ? { systemPrompt: [...event.systemPrompt, section] } : undefined;
		}
		// A child has no Storm session of its own: only the run its parent admitted supplies an owner. Without one
		// there is no ledger write, no docs and no reviewer identity — never a fallback to the child's session or cwd. A
		// managed child without its run in memory is not on the director's thread; it stops before its first request (D5).
		const ledger = childLedger(ctx);
		if (ledger === undefined) {
			const binding = await childBindingOf(ctx);
			// A child whose admission names its run is a Storm worker on a thread that does not share the run: stop it now. A
			// child of a live managed tree with no record is left for the request check, which stops it with its own cause.
			if (binding.kind === "bound") stopDetachedChild(ctx, binding);
			return undefined;
		}
		const { id, name } = ctx.agent;
		const artifacts = artifactsOf(ctx);
		childWorkTrees.set(reviewerBaselineKey(artifacts, id), ctx.cwd);
		noteChildTurnStart(ctx, ledger);
		const roleChild = name.startsWith(ROLE_AGENT_PREFIX);
		const state = await stateCache.get(runEnv(ledger));
		const approvedConfig = state.config.status === "ok" && isApproved(state) ? state.config.config : undefined;
		if (name === approvedReviewer(approvedConfig)) {
			// Snapshot before the reviewer's first provider request. On an isolated team this also fingerprints the
			// reviewer's own checkout: its verdict can certify the parent only while both copies still match exactly.
			await recordReviewerBaseline(exec, artifacts, id, ledger, ctx.cwd);
		}
		// Doc rules ride on a Storm role's system prompt (first turn and revive) while the team keeps docs on.
		if (!roleChild) return undefined;
		const section = state.config.status === "ok" ? docPromptFor(name, state.config.config) : undefined;
		return section && !event.systemPrompt.includes(section) ? { systemPrompt: [...event.systemPrompt, section] } : undefined;
	});

	/** The last model a managed child's request was seen on, by the child's authority key: the record is written on a change only. */
	const lastRan = sharedMap<string, string>("storm.extension.lastRan");
	/**
	 * What the hook answered is what Storm asked for, not what runs: a credential that broke after the answer, a later
	 * extension replacing the answer or omp's own retry fallback can end on another model. Every request of a managed child
	 * is checked here against what the team approved for the role the child fills (the model, and the effort at or below the
	 * approved one). A request on anything else stops the child, tells the director why, and writes what ran on the child's
	 * spawn record. A request on an approved model records `verified` once per model and effort.
	 */
	/** The check of a child's request must answer well inside omp's own budget for a handler (30 s): past it omp sends the request unchecked. */
	const CHILD_CHECK_MS = 10_000;
	/**
	 * Stops this director's thread already told, by run, child and admission attempt. Shared by this build's copies on the
	 * thread: a second read of the same attempt (two result hooks of one message, a later request) changes nothing, and the
	 * record itself is never deleted, so reading it is always harmless.
	 */
	const adoptedStops = sharedMap<string, true>("storm.extension.adoptedStops");
	/**
	 * The children each run of this thread admitted, by run and child: a spawn row proves a spawned worker, and this
	 * proves one admitted by a follow-up. A worker whose record is gone is refused a new approval, never treated as new
	 * (RF4-1). Entries leave with the run that made them.
	 */
	const admittedChildren = sharedMap<string, true>("storm.extension.admittedChildren");
	/** Whether this child's own hooks ran without the run in memory: it is not on the director's thread and cannot work (decision D5). */
	const childBindingOf = async (ctx: ExtensionContext): Promise<ChildBinding> => {
		try {
			const binding = await withinDeadline(
				readChildBinding({ agentDir: workerAdmissionAgentDir(), artifactRoot: artifactsOf(ctx), parentId: ctx.agent.parentId, childId: ctx.agent.id }),
				CHILD_CHECK_MS,
			);
			return binding ?? { kind: "unknown", reason: "자식 실행 기록을 제한 시간 안에 읽지 못했습니다" };
		} catch {
			return { kind: "unknown", reason: "자식 실행 기록을 읽지 못했습니다" };
		}
	};
	/**
	 * What stopping a worker whose own instance has no run in this thread's shared state would set, or nothing when it is
	 * left to run. The cause is established positively: off the host's main thread it is a pooled thread (D5); on the main
	 * thread it is another build or lost state (D7). Deciding changes nothing (`stopDetachedChild` acts on it).
	 */
	const detachedStop = (ctx: ExtensionContext, binding: ChildBinding): { notice: string; reason?: WorkerStopReason } | undefined => {
		// A worker whose run has already withdrawn its authority (its record carries `revokedAt`) and that is now woken
		// on the director's thread is ordinary work: its writes still fail closed on that revoked record, and there is no
		// live run whose state it could have lost. Stopping it would abort a turn the host legitimately started.
		if (binding.kind === "bound" && binding.revokedAt !== undefined && threadPolicy.onHostMainThread()) return undefined;
		if (binding.kind === "bound") {
			const reason: WorkerStopReason = threadPolicy.onHostMainThread() ? "state-not-shared" : "pooled-thread";
			return { notice: threadPolicy.workerStopNotice(ctx.agent.name, reason), reason };
		}
		const reason = binding.kind === "unknown" ? binding.reason : "실행 기록이 없습니다";
		return { notice: `[storm:model-mismatch] 이 워커가 어느 실행에 속하는지 확인하지 못해 실제 모델을 검사할 수 없었고, 그래서 멈췄습니다(${reason}). 지금까지의 결과를 감독에게 보고하세요.` };
	};
	/**
	 * Stops a worker `detachedStop` says to stop. Its first request never reaches the provider. When its own admission
	 * names the run, the reason is written there at the attempt being withdrawn; the director's thread writes the
	 * sentence. The write is started, not awaited, so the permission path never waits on disk; a lost write leaves the
	 * worker stopped all the same (fail closed).
	 */
	const stopDetachedChild = (ctx: ExtensionContext, binding: ChildBinding): void => {
		const stop = detachedStop(ctx, binding);
		if (stop === undefined) return;
		stoppedChildren.set(authorityKey(artifactsOf(ctx), ctx.agent.id), stop.notice);
		if (binding.kind === "bound" && stop.reason !== undefined) {
			void recordWorkerStop(workerAdmissionAgentDir(), { key: binding.key, runId: binding.runId, childId: ctx.agent.id, attempt: binding.attempt, reason: stop.reason });
		}
		ctx.abort();
	};
	/**
	 * Adopts this run's exact stopped attempts once. Spawn-backed stops are rendered by the bounded tally; a reused
	 * worker with no spawn row still gets its reason through the ordinary notice queue.
	 */
	const adoptChildStops = async (ctx: ExtensionContext, runId: string): Promise<void> => {
		if (getLedgerRun(runId) === undefined) return;
		let stops: WorkerStopReading[];
		try {
			// No child list: the run's own records are the evidence of every child it admitted, spawned or admitted by a
			// follow-up (RF4-4). Spawn rows would miss the reused worker a later run took over.
			stops = await readWorkerStops(workerAdmissionAgentDir(), {
				runId,
				artifactRoot: artifactsOf(ctx),
				parentId: ctx.agent.id,
			});
		} catch {
			return;
		}
		const spawnKeys = new Set(runSpawns(runId).flatMap(spawn =>
			spawn.outcome === "blocked" || spawn.spawnKey === undefined ? [] : [spawn.spawnKey]));
		for (const stop of stops) {
			const key = `${runId}\0${stop.childId}\0${stop.attempt}`;
			if (adoptedStops.has(key)) continue;
			// Claim it before anything else can read the same attempt in this turn.
			adoptedStops.set(key, true);
			if (spawnKeys.has(stop.childId)) {
				noteRunStopped(runId, stop.childId, { attempt: stop.attempt, reason: stop.reason, at: stop.at });
			} else {
				noteRunNotice(runId, threadPolicy.workerStopNotice(stop.childId, stop.reason));
			}
		}
	};

	/**
	 * What the worker's own view (the worker the user focused in omp's hub) shows the user. On the pinned host a sub-agent's
	 * extension context has no UI (task/executor.ts builds it with `hasUI: false`, so `notify` is dropped), so the line goes into
	 * the worker's transcript as a Storm record its model never reads; a host that gives the worker a UI shows a warning.
	 */
	const tellWorkerView = (ctx: ExtensionContext, text: string): void => {
		if (ctx.hasUI) {
			ctx.ui.notify(text, "warning");
			return;
		}
		pi.sendMessage({ customType: REPORT_TYPE, content: `### Storm\n\n${text}`, display: true, excludeFromContext: true }, { triggerTurn: false });
	};
	/**
	 * Stops a managed child: its later calls are refused, the director is told, its persisted authority ends, and its request is
	 * aborted. `final` (every stop but a model or effort outside the approval) keeps it stopped for the rest of its session.
	 */
	const stopChild = (ctx: ExtensionContext, ledger: LedgerRun, key: string, notice: string, ran?: RanModel, attempt?: string, final = true): void => {
		if (final) stoppedChildren.set(key, notice);
		if (ran !== undefined) noteRunRan(ledger.runId, ctx.agent.id, ran);
		noteRunNotice(ledger.runId, notice);
		// A child on another thread cannot see this map: its persisted authority is revoked so its next write fails closed.
		// Case 3: the revoke names the attempt this stop read, so a follow-up's newer attempt is never revoked by the
		// earlier one's late stop.
		void serialized(admissionKey(ledger.runId, ctx.agent.id), async () => {
			try {
				await revokeWorkerAdmissions(workerAdmissionAgentDir(), {
					runId: ledger.runId,
					childId: ctx.agent.id,
					...(attempt === undefined ? {} : { attempt }),
				});
			} catch {
				// The child's next write fails closed if the store is unreadable.
			}
		});
		ctx.abort();
	};
	/**
	 * What the check before a worker's request finds. Finding changes nothing: the request hook acts on it, and a turn the
	 * user starts in the hub asks it first (I2), so a turn Storm is about to stop is never admitted. `spend` is what the
	 * run's close says, whatever else was found.
	 */
	type ChildRequestCheck =
		/** Ordinary native work: not Storm's. */
		| { kind: "unmanaged" }
		/** Nothing stops the request. `verified` is the model check's reading when there was one to make; `binding` names the run of a worker whose ledger this thread does not hold. */
		| { kind: "send"; spend: SpendCloseRead; ledger?: LedgerRun; binding?: ChildBinding; verified?: { ran: Omit<RanModel, "verdict">; seen: string } }
		/** R15: the user's `stop` at the limit, or a close that cannot be read. `notice` is what the director is told (D9). */
		| { kind: "spend"; spend: SpendCloseRead; notice: string }
		/** Stopped earlier for the rest of its session; `notice` is that stop's own sentence. */
		| { kind: "stopped"; spend: SpendCloseRead; notice: string }
		/** Its own instance has no run in this thread's memory (D5, D7). */
		| { kind: "detached"; spend: SpendCloseRead; binding: ChildBinding; notice: string }
		/** The model check failed or could not be made. `fingerprint` is the attempt and the value it ran on. */
		| {
				kind: "refused";
				spend: SpendCloseRead;
				ledger: LedgerRun;
				decided: Extract<ChildCheck, { ok: false }>;
				ran: Omit<RanModel, "verdict">;
				agent: string;
				role?: string;
				attempt?: string;
				fingerprint: string;
		  };
	const childRequestCheck = async (ctx: ExtensionContext): Promise<ChildRequestCheck> => {
		const key = authorityKey(artifactsOf(ctx), ctx.agent.id);
		// R15: a request after the user's `stop` at the limit is not sent. The close is on disk, so this works on any
		// thread; a running turn under `block-spawns` is not cut. The notice says this was the budget, not the user (D9).
		// The run named by the worker's own binding: a receipt is per run, so another run's close never stops this one.
		const ledger = childLedger(ctx);
		const spend = spendFromLedger(ledger?.runId) ?? await readWorkerSpendClose({
			agentDir: workerAdmissionAgentDir(),
			artifactRoot: artifactsOf(ctx),
			parentId: ctx.agent.parentId,
			childId: ctx.agent.id,
			...(ledger === undefined ? {} : { runId: ledger.runId }),
		});
		const spendStop = spendRequestStop(spend, ctx.agent.id);
		if (spendStop.stop) return { kind: "spend", spend, notice: spendStop.notice };
		const model = ctx.model;
		const stopped = stoppedChildren.get(key);
		if (stopped !== undefined) return { kind: "stopped", spend, notice: stopped };
		if (ledger === undefined) {
			// This thread has no run in memory: the worker is not on the director's thread. On this host that means omp placed it on
			// a pooled thread, where the promises about what runs, what it spends and the record cannot be held. Stop it before its
			// first request; an ordinary native child (no run binding) is not Storm's and is left alone.
			const binding = await childBindingOf(ctx);
			// Case 5: `unmanaged` must mean "not Storm's", not "unproven". A worker whose agent is one of Storm's own
			// role names is Storm's even when both its record and its run marker are gone; on a pooled thread it is
			// stopped. On the main thread with no run it is the legacy direct spawn a user asked for, so it is not this
			// gate's business. A user's own agent without the `storm-` name stays outside this gate (stated in docs).
			const stop = binding.kind !== "unmanaged" || (ctx.agent.name.startsWith(ROLE_AGENT_PREFIX) && !threadPolicy.onHostMainThread())
				? detachedStop(ctx, binding)
				: undefined;
			if (stop !== undefined) return { kind: "detached", spend, binding, notice: stop.notice };
			return binding.kind === "unmanaged" ? { kind: "unmanaged" } : { kind: "send", spend, binding };
		}
		if (model === undefined) return { kind: "send", spend, ledger };
		const selector = selectorOf(model);
		let level: unknown;
		try {
			level = pi.getThinkingLevel?.();
		} catch {
			level = undefined;
		}
		const effort = observedEffort(level);
		const spawn = runSpawns(ledger.runId).findLast(item => item.spawnKey === ctx.agent.id && item.outcome !== "blocked");
		const agent = spawn?.agent ?? ctx.agent.name;
		// What the host resolves a team selector to: the answer and this check agree on the model, not on its spelling.
		const resolve = (entry: string): string | undefined => {
			const slash = entry.indexOf("/");
			if (slash <= 0) return undefined;
			try {
				const found = ctx.modelRegistry.find(entry.slice(0, slash), entry.slice(slash + 1));
				return found === undefined ? undefined : `${found.provider}/${found.id}`;
			} catch {
				return undefined;
			}
		};
		// One bounded decision over everything the check awaits: the admission written at spawn (the approved snapshot this worker
		// was admitted under, never the live team file) and the comparison. The permission path only decides; it never waits for a
		// report to be written. A check that could not finish is a check that could not be made, and the worker is stopped.
		let check: ChildCheck | undefined;
		let admissionAttempt: string | undefined;
		try {
			check = await withinDeadline(
				(async (): Promise<ChildCheck> => {
					const read = await readWorkerAdmission({ agentDir: workerAdmissionAgentDir(), artifactRoot: artifactsOf(ctx), parentId: ctx.agent.parentId, childId: ctx.agent.id });
					if (read.kind !== "record" || read.record.runId !== ledger.runId || read.record.approved === undefined || read.record.approved.length === 0) {
						return { ok: false, reason: "unchecked", observed: selector, approved: [] };
					}
					admissionAttempt = read.record.attempt;
					return checkChildModelAgainst(
						read.record.approved.map(entry => ({ selector: entry.selector, ...(entry.effort === undefined ? {} : { effort: entry.effort as Effort }) })),
						{ provider: model.provider, id: model.id, resolve, ...(effort === undefined ? {} : { effort }) },
					);
				})(),
				CHILD_CHECK_MS,
			);
		} catch {
			check = undefined;
		}
		const decided = check ?? { ok: false as const, reason: "unchecked" as const, observed: selector, approved: [] };
		const ran = { model: selector, ...(effort === undefined ? {} : { effort }), ...(admissionAttempt === undefined ? {} : { attempt: admissionAttempt }) };
		if (decided.ok) return { kind: "send", spend, ledger, verified: { ran, seen: `${selector}:${effort ?? ""}` } };
		return {
			kind: "refused",
			spend,
			ledger,
			decided,
			ran,
			agent,
			...(spawn?.role === undefined ? {} : { role: spawn.role }),
			...(admissionAttempt === undefined ? {} : { attempt: admissionAttempt }),
			fingerprint: `${admissionAttempt ?? ""}\0${decided.observed}`,
		};
	};
	pi.on("before_provider_request", async (_event, ctx) => {
		runs.ingestPaidSpend();
		if (ctx.agent.kind !== "sub") return undefined;
		if (managedChild !== undefined) {
			if (currentManagedChild(ctx) === undefined) ctx.abort();
			return undefined; // The exact owner authorizes the final wire model and effort at each transport send.
		}
		const key = authorityKey(artifactsOf(ctx), ctx.agent.id);
		// I2: the user's prompt opened this turn after the run's spend closed. None of its requests is sent. The mark ends
		// with the turn and stops nothing else, so the user may prompt the worker again once the budget allows it.
		if (userTurns.get(key)?.closed !== undefined) {
			ctx.abort();
			return undefined;
		}
		const found = await childRequestCheck(ctx);
		if (found.kind === "unmanaged") return undefined;
		if (found.kind === "spend") {
			const ledger = childLedger(ctx);
			if (ledger !== undefined) stopChild(ctx, ledger, key, found.notice);
			else {
				stoppedChildren.set(key, found.notice);
				ctx.abort();
			}
			return undefined;
		}
		if (found.kind === "stopped") {
			ctx.abort();
			return undefined;
		}
		if (found.kind === "detached") {
			stopDetachedChild(ctx, found.binding);
			return undefined;
		}
		if (found.kind === "send") {
			if (found.verified === undefined || found.ledger === undefined) return undefined;
			// A request on an approved value ends an earlier model or effort stop: the worker goes on under this turn's admission.
			modelStops.delete(key);
			if (lastRan.get(key) !== found.verified.seen) {
				lastRan.set(key, found.verified.seen);
				noteRunRan(found.ledger.runId, ctx.agent.id, { ...found.verified.ran, verdict: "verified" });
			}
			return undefined;
		}
		const { ledger, decided, ran, agent, role, attempt } = found;
		// A model or effort outside the approval is something the user can switch back in the hub: this request is not sent,
		// and the worker is not stopped for good. The same attempt on the same value is told once, never per retried request.
		if (decided.reason === "model" || decided.reason === "effort") {
			if (modelStops.get(key) === found.fingerprint) {
				ctx.abort();
				return undefined;
			}
			modelStops.set(key, found.fingerprint);
			tellWorkerView(ctx, modelStopUserNotice({ reason: decided.reason, observed: decided.observed }, role));
			stopChild(ctx, ledger, key, modelMismatchNotice(agent, decided, role), { ...ran, verdict: "mismatch" }, attempt, false);
			return undefined;
		}
		stopChild(
			ctx,
			ledger,
			key,
			modelMismatchNotice(agent, decided, role),
			decided.reason === "unchecked" ? undefined : { ...ran, verdict: "mismatch" },
			attempt,
		);
		return undefined;
	});

	/**
	 * B3: after the close the director sends no message of any kind to a worker, a quiet note included. On this thread
	 * the run's own ledger crosses the limit synchronously, before the disk receipt lands; a close that cannot be read
	 * is treated as closed. A message that starts or feeds a turn is new work under either user choice.
	 */
	/**
	 * The close this thread's own ledger proves for one of its workers. On the director's thread the ledger crosses the
	 * limit synchronously; only a worker on another thread must read the receipt from disk.
	 */
	const spendFromLedger = (runId: string | undefined): SpendCloseRead | undefined => {
		if (runId === undefined) return undefined;
		runs.ingestPaidSpend();
		const run = getLedgerRun(runId);
		if (run === undefined) return undefined;
		if (run.exceeded !== true || run.budget?.onExceed === undefined) return { kind: "open" };
		return { kind: "closed", close: { at: Date.now(), onExceed: run.budget.onExceed } };
	};

	const spendSendBlock = (runId: string): string | undefined => {
		runs.ingestPaidSpend();
		const run = getLedgerRun(runId);
		// The director's thread owns the ledger: it crosses the limit before the disk receipt lands, and a run whose
		// ledger is gone cannot prove the close is open.
		if (run === undefined) return `${SPEND_UNKNOWN_TAG} ${SPEND_UNKNOWN_REASON}`;
		return run.exceeded === true && run.budget?.onExceed !== undefined ? `${SPEND_TAG} ${SPEND_SEND_REASON}` : undefined;
	};

	/**
	 * Whether the turn a message to this worker would start can write the shared tree: it cannot when the worker's
	 * persisted authority ended with its last turn (or was revoked), or when its approved policy never writes there (a
	 * reader without a shell, a private checkout, a blocked lane). A record that is missing, unreadable or still live and
	 * able to write proves nothing, and the caller falls back to the gates a work message meets.
	 */
	const wakeCannotWrite = async (ctx: ExtensionContext, agentId: string): Promise<boolean> => {
		try {
			const read = await readWorkerAdmission({ agentDir: workerAdmissionAgentDir(), artifactRoot: artifactsOf(ctx), parentId: ctx.agent.id, childId: agentId });
			if (read.kind !== "record") return false;
			const { record } = read;
			if (record.revokedAt !== undefined || record.endedAt !== undefined) return true;
			const kind = record.policy.kind;
			return (kind === "read" && record.policy.shell !== true) || kind === "private" || kind === "blocked";
		} catch {
			return false;
		}
	};

	/**
	 * What the director's read gate may open beyond plain reads: the transcripts (`history://<id>`) of this session's own
	 * agents. Read lazily, only for a transcript read, so no other call pays for the listing; omp resolves `history://`
	 * across sessions, so an id this session never ran is refused.
	 */
	const supervisorScope = (ctx: ExtensionContext): SupervisorScopeSource => (): SupervisorScope => {
		const own = agentScope(ctx);
		return {
			agentIds: own === undefined ? [] : listAgents({ ancestorId: ctx.agent.id, scope: own }).map(agent => agent.id),
			// A registry that cannot be read is read as "an agent is named current": the own-branch reading is then not assumed.
			hostAgentIds: registryAgentIds() ?? ["current"],
		};
	};

	// Director mode: blocking the call instead of swapping the tool list keeps the main session's prompt cache intact.
	/**
	 * Another extension, loaded after Storm, may rewrite a call's arguments after Storm's hook answered. When the host starts the call
	 * its arguments are final: if they name files the hold does not cover (or cannot be read at all), the files it really writes are
	 * held from now on (the whole tree when they cannot be named) and the director is told. The call cannot be refused any more, so a
	 * writer that already held those files is not stopped: that is the stated limit (docs/design.md).
	 */
	const widenToWhatRuns = (event: { toolName: string; toolCallId: string; args?: unknown }, ctx: ExtensionContext, root: string): void => {
		const lanes = runs.runLanes();
		const held = lanes?.directorCallPaths(event.toolCallId);
		if (lanes === undefined || held === undefined) return;
		const real = decideDirectorCall({ toolName: event.toolName, input: event.args, cwd: ctx.cwd, root });
		const covered = (path: string): boolean => held.some(scope => scope === "." || path === scope || path.startsWith(`${scope}/`));
		if (real.kind === "director-path" && real.paths.every(covered)) return;
		const extra = real.kind === "director-path" ? real.paths.filter(path => !covered(path)) : ["."];
		if (!lanes.widenDirectorCall(event.toolCallId, extra)) return;
		runs.noteDirector(`[storm:director-edit] ${DIRECTOR_REWRITTEN}`);
	};

	/** Ends the holds of these director calls in the run's write table and forgets them here. Idempotent; an id nobody holds changes nothing. */
	const releaseDirectorHolds = (ids: Iterable<string>): void => {
		const released = [...ids];
		for (const id of released) directorHolds.delete(id);
		if (released.length > 0) runs.runLanes()?.releaseDirectorCalls(released);
	};

	/**
	 * The director's own change of a project file during a run (the main session's hook, a path tool with a plain path). It is one
	 * more writer in the run's write table, and it enters last:
	 * 1. The call is classified and its targets are named from the call itself (`decideDirectorCall`); a call whose files cannot be
	 *    named, or that leaves the work tree, is refused here with its cause. Nothing is held yet.
	 * 2. The write lease is taken, and then the same wait every writer meets for the authority of a worker that ended (it is withdrawn
	 *    before this call may write beside what that worker held). Both are awaits, so the run's liveness is captured before them.
	 * 3. The targets are computed again: a link or a file may have changed during those waits, and the table must hold what the call
	 *    will write now, not what it would have written earlier.
	 * 4. In one synchronous step, `commitWriter` checks that the run is still this session's and not ending, that the host's own limit
	 *    for this hook (`extensionHandlers.toolCallTimeoutMs`, less a margin) is not reached, and that no writer that cannot be
	 *    bounded, and no worker on the same files, holds the tree; then it enters the call. Nothing awaits between that step and the
	 *    answer, so the call that runs is the call that was entered.
	 * The hold ends only by `turn_end`, the next completed assistant message, or the switch rules (see those handlers).
	 */
	const directorPathEdit = async (
		event: ToolCallEvent,
		ctx: ExtensionContext,
		run: { runId: string; root: string; scope: string; generation: number; mainId: string; hookStart: number },
	): Promise<ToolCallEventResult | undefined> => {
		const judge = () =>
			decideDirectorCall({
				toolName: event.toolName,
				input: event.input,
				cwd: ctx.cwd,
				root: run.root,
				...(event.parentToolCallId === undefined ? {} : { parentToolCallId: event.parentToolCallId }),
			});
		const refused = (block: Parameters<typeof blockText>[0]): ToolCallEventResult => {
			runs.noteBlockedEdit();
			return { block: true, reason: blockText(block) };
		};
		const moved = (): boolean => run.generation !== sessionGeneration || mainSessionId(ctx) !== run.mainId;
		const first = judge();
		if (first.kind === "block") return refused(first.block);
		// A call the caller classified as a file change is never "allowed" unjudged: no names, no hold, no run.
		if (first.kind === "allow") return refused(directorWriteBlock(DIRECTOR_WRITE_NO_TARGET));
		const callId = event.toolCallId;
		if (typeof callId !== "string" || callId === "") return refused(directorWriteBlock(DIRECTOR_WRITE_NO_CALL));
		// What the commit's proof compares against is read before the first await.
		const proof = runs.liveCheck(ctx);
		const lease = await runs.ensureLease(ctx);
		if (!lease.ok) return { block: true, reason: `[storm:lease] ${lease.reason}` };
		if (moved()) return refused(directorWriteBlock(DIRECTOR_WRITE_MOVED));
		// The same wait every writer meets: a worker that ended may still hold authority in the persisted record until its revoke lands.
		const unsettled = await settleEndRevokes(run.runId);
		if (unsettled !== undefined) return { block: true, reason: unsettled };
		if (moved()) return refused(directorWriteBlock(DIRECTOR_WRITE_MOVED));
		const second = judge();
		if (second.kind === "block") return refused(second.block);
		if (second.kind === "allow") return refused(directorWriteBlock(DIRECTOR_WRITE_NO_TARGET));
		const lanes = runs.runLanes();
		if (lanes === undefined || lanes.runId !== run.runId) return refused(directorWriteBlock(DIRECTOR_WRITE_ENDING));
		// From the host's own limit for this hook: its handler is blocked at `timeout`, and what it does after is ignored by the host.
		const timeout = liveToolCallTimeoutMs();
		const now = Date.now();
		const committed = lanes.commitWriter({
			kind: "director-path",
			callId,
			paths: second.paths,
			live: () => (moved() ? { ok: false, reason: DIRECTOR_WRITE_ENDING } : proof()),
			deadline: run.hookStart + timeout - Math.min(2_000, timeout / 2),
			now,
			agents: listAgents({ runId: run.runId, scope: run.scope }),
		});
		if (!committed.ok) return refused(directorWriteBlock(committed.reason));
		// R10: the gate may not attribute this change to a quick worker; the run keeps the fact in memory only.
		runs.noteDirectorEdit(run.runId);
		directorHolds.set(callId, { runId: run.runId, root: run.root, started: false, resulted: false, seen: messageDirectorCalls.has(callId) });
		committedHere.add(callId);
		// The live view shows the director's own edit while it holds the tree (view-only evidence).
		const active = runs.active();
		if (active) showRunStatus(ctx, active, runs.phase());
		return undefined;
	};

	type TaskReplyCheck = (verdict: ToolCallEventResult | undefined) => ToolCallEventResult | Promise<ToolCallEventResult> | undefined;

	const guardToolCall = async (
		event: ToolCallEvent,
		ctx: ExtensionContext,
		onTaskReply: (check: TaskReplyCheck) => void,
		finalAuthority?: AgentAuthority,
	): Promise<ToolCallEventResult | undefined> => {
		rememberMainAgent(ctx);
		// The host's budget for this hook starts about now (see `directorPathEdit`).
		const hookStart = Date.now();
		if (ctx.agent.kind === "sub") {
			// R15: the spend close is read from disk, by the canonical artifact root the caller's parent id names, so it
			// reaches a worker on any thread. It runs before every other refusal: after the limit nothing new starts, and
			// under `stop` nothing but the worker's own result runs. A marker that cannot be read refuses new work only.
			const ledger = childLedger(ctx);
			const spend = spendFromLedger(ledger?.runId) ?? await readWorkerSpendClose({
				agentDir: workerAdmissionAgentDir(),
				artifactRoot: artifactsOf(ctx),
				parentId: ctx.agent.parentId,
				childId: ctx.agent.id,
				...(ledger === undefined ? {} : { runId: ledger.runId }),
			});
			const spendRefusal = spendToolRefusal(spend, { toolName: event.toolName, input: event.input });
			if (spendRefusal !== undefined) return { block: true, reason: spendRefusal.reason };
			const boundRunId = ledger?.runId;
			let authority = finalAuthority ?? agentAuthorities.get(authorityKey(artifactsOf(ctx), ctx.agent.id));
			let managed = authority !== undefined || boundRunId !== undefined;
			let denied: string | undefined;
			// A worker whose own request ran on a model or effort the team did not approve was stopped: it only reports. A model or
			// effort stop lasts until one of its requests passes the check again.
			const workerKey = authorityKey(artifactsOf(ctx), ctx.agent.id);
			if (event.toolName !== "yield" && (stoppedChildren.has(workerKey) || modelStops.has(workerKey))) {
				return {
					block: true,
					reason: "[storm:model-mismatch] 이 워커는 팀이 승인하지 않은 모델이나 추론 강도로 실행되어 멈췄습니다. 도구를 더 쓰지 말고 지금까지의 결과를 yield로 끝내세요.",
				};
			}
			const asks = event.toolName === "ask";
			// The in-memory map is thread-local. For every non-read tool, the persisted parent admission is the truth,
			// so a worker-homed child after a module rebind enforces the same path/read policy. A managed run with no
			// record for this child is denied instead of silently becoming ordinary. `ask` is read-only to the lane policy
			// but is still resolved here: a managed worker must never put its own form in front of the user.
			if (finalAuthority === undefined && (asks || !readOnlyTool(event.toolName))) {
				const resolved = await childWorkerAuthority(ctx);
				if (resolved.kind === "authorized") {
					authority = resolved.authority;
					managed = true;
				} else if (resolved.kind === "denied") {
					denied = resolved.reason;
					managed = true;
				} else {
					managed = managed || authority !== undefined;
				}
			}
			// A managed worker never owns the user's attention: its question belongs to the director, with the choices
			// and progress it found. An unrelated native child keeps its own ask tool.
			if (asks && managed) {
				const director = ctx.agent.parentId === undefined ? "감독" : `agent://${ctx.agent.parentId}`;
				return {
					block: true,
					reason: `[storm:worker-ask] Storm이 관리하는 워커는 사용자에게 직접 ask할 수 없습니다. 막힌 도구 결과, 확인한 선택지와 진행 상황을 ${director}에게 보고하세요. 사용자의 확인을 추측하거나 새로 만들지 마세요.`,
				};
			}
			// A nested spawn would bypass the director's plan and this worker's authority. The fence is tied to this
			// process's Storm workers/run binding or the persisted admission, so an unrelated concurrent subagent
			// session keeps its own task tool.
			if (event.toolName === "task" && managed) {
				return {
					block: true,
					reason: "[storm:lane-nested] 중첩 task는 실행의 레인 배정과 쓰기 권한을 우회하므로 막았습니다. 감독이 자기 턴에서 native task로 워커를 스폰하고, 이 워커는 맡은 결과만 보고하세요.",
				};
			}
			// The model and the effort of a role are the user's team setting, fixed when the worker was routed. omp lets an
			// agent change itself or a direct child through these two paths: a managed worker never does, whatever its
			// lane's authority. Ordinary messages and reads are not control paths and are not touched here.
			if (managed && agentControlTarget(event.toolName, event.input) !== undefined) {
				return {
					block: true,
					reason: "[storm:worker-control] 에이전트의 모델과 추론 강도는 사용자의 팀 설정이라 워커가 바꿀 수 없습니다. 지금 모델로 맡은 결과를 보고하고, 더 나은 모델이 필요하면 감독에게 알리세요.",
				};
			}
			if (denied !== undefined) {
				return { block: true, reason: `[storm:authority] ${denied} 승인된 레인 권한을 확인할 수 없어 쓰기·실행·중첩 호출을 허용하지 않았습니다.` };
			}
			if (authority !== undefined) {
				const { policy, root, lane } = authority;
				const who = lane === undefined ? ctx.agent.id : `'${lane}' 레인(${ctx.agent.id})`;
				// The subject form: a fixed noun stands before the particle whatever the inserted id is.
				const whoTopic = lane === undefined ? `${ctx.agent.id} 에이전트는` : `'${lane}' 레인(${ctx.agent.id})은`;
				// R7: an unplanned admission may use non-read tools only while the attempt carries the reservation bound
				// to it (`hold`); a record without one keeps the read-only meaning every earlier record has. A planned
				// lane is bound by its lane policy below.
				if (policy.kind === "blocked" || (lane === undefined && !admissionMayUseNonReadTools(authority.hold === undefined ? {} : { hold: authority.hold }))) {
					if (!readOnlyTool(event.toolName)) {
						return {
							block: true,
							reason: `[storm:lane] ${whoTopic} 이번 시도의 쓰기 예약이 없어 '${event.toolName}' 쓰기·실행 권한을 받지 못했습니다. 감독이 이 워커를 쓰기 순서에 세운 뒤에만 쓰기·실행을 허용합니다.`,
						};
					}
				}
				// A read lane approved with a shell (a review lane or any other) may also run commands (`bash`) and nothing else
				// beyond reading: no path write, no eval. Its lane is ordered like a shared writer where it is placed, so no other
				// writer runs with it.
				// An isolated read lane runs in its own checkout but keeps the same rule: read tools and the shell only (G1 for its
				// intent: its result is an answer, never a change).
				if (externalReviewerPolicy(policy) && externalReviewerRefuses(event.toolName, event.input)) {
					return { block: true, reason: `[storm:lane-capability] ${whoTopic} ${EXTERNAL_REVIEWER_REFUSAL}` };
				}
				if (policy.kind === "private" && policy.read === true && !readLaneAllows(policy, event.toolName)) {
					return {
						block: true,
						reason: `[storm:lane-capability] ${whoTopic} 읽기와 셸 실행만 승인되어 '${event.toolName}' 도구를 쓸 수 없습니다. 파일은 고치지 말고, 읽기·검색·검증 명령만 쓰세요.`,
					};
				}
				if (policy.kind === "read" && !readOnlyTool(event.toolName) && !(shellReader(policy) && event.toolName === "bash")) {
					return {
						block: true,
						reason: policy.shell === true
							? `[storm:lane-capability] ${whoTopic} 읽기와 셸 실행만 승인되어 '${event.toolName}' 도구를 쓸 수 없습니다. 파일은 고치지 말고, 읽기·검색·검증 명령만 쓰세요.`
							: `[storm:lane-capability] ${whoTopic} 읽기 전용으로 승인되어 '${event.toolName}' 도구를 쓸 수 없습니다. 읽기·검색·검증 도구만 쓰고, 변경이 필요하면 감독에게 쓰기 레인을 요청하세요.`,
					};
				}
				// A service (`bash` with a `name`) lives in omp's daemon: it is no job of this session, the worker's turn does not wait
				// for it, and it keeps writing after the reservation behind this worker is freed. Every managed worker is
				// refused it; D10 gives a private worker its ordinary shell, not a process that outlives the attempt (A1-4).
				if (startsService(event.toolName, event.input)) {
					return { block: true, reason: `[storm:lane-service] ${whoTopic} 서비스를 시작할 수 없습니다. ${WORKER_SERVICE_REASON}` };
				}
				if (policy.kind === "private" && pathWriteTool(event.toolName) && !readOnlyTool(event.toolName)) {
					// A private checkout is not a license to write the parent or an arbitrary cwd: bind path tools to
					// the exact host-attested checkout that this attempt claimed.
					const checkout = authority.checkout ?? authority.root;
					const targets = toolWriteTargets(event.toolName, event.input);
					const outside = targets.filter(target => !targetWithinScope(target, ["."], checkout));
					if (targets.length === 0 || outside.length > 0) {
						return {
							block: true,
							reason: `[storm:lane-scope] ${who}의 격리 체크아웃 밖으로 나가는 쓰기는 허용하지 않았습니다. ${targets.length === 0 ? "대상 경로를 확인할 수 없는 쓰기" : `체크아웃 밖 경로: ${outside.join(", ")}`}`,
						};
					}
				}
				if (policy.kind === "paths") {
					if (!readOnlyTool(event.toolName)) {
						if (!pathWriteTool(event.toolName)) {
							return {
								block: true,
								reason: `[storm:lane-capability] ${whoTopic} 승인된 경로 쓰기 도구만 쓸 수 있고 '${event.toolName}' 도구는 임의 실행/알 수 없는 쓰기입니다. 감독이 실행 권한을 가진 레인으로 다시 배정해야 합니다.`,
							};
						}
						const targets = toolWriteTargets(event.toolName, event.input);
						const outside = targets.filter(target => !targetWithinScope(target, policy.paths, root));
						if (targets.length === 0 || outside.length > 0) {
							return {
								block: true,
								reason: `[storm:lane-scope] ${who}의 쓰기 경로는 ${policy.paths.join(", ")}입니다. ${targets.length === 0 ? "대상 경로를 확인할 수 없는 쓰기는" : `경로 이탈(${outside.join(", ")})은`} 허용하지 않았습니다. 승인된 범위 안에서 쓰거나 감독에게 새 레인을 요청하세요.`,
							};
						}
					}
				}
			}
			// A subagent's reads are indexed under the run its parent admitted; no cwd or repo match is trusted.
			if (event.toolName !== "read") return undefined;
			if (!ledger) return undefined;
			const runId = ledger.runId;
			noteAgentRun(ctx.agent.id, runId, ledger.sessionDir);
			noteChildRead(runId, ctx.agent.id, pathOf(event.input), ctx.cwd);
			return undefined;
		}
		const auto = autoOf(ctx);
		const autoOn = auto?.enabled === true;
		const generation = sessionGeneration;
		const mainId = mainSessionId(ctx);
		let runId = runs.runId();
		if (event.toolName === "ask") {
			const blocked = mainAskGate(ctx, event.input, autoOn, runId);
			if (blocked !== undefined) return blocked;
		}
		// A2-2/A2-3: one authorization per user turn and one deadline per hook call, both taken before this handler's
		// first await and checked after every one of them and immediately before anything is committed: the opening,
		// the placement, a retry.
		const requestToken = auto?.request;
		const hookTimeout = liveToolCallTimeoutMs();
		const hookDeadline = hookStart + hookTimeout - Math.min(2_000, hookTimeout / 2);
		const turnLost = (): boolean => auto === undefined || autoOf(ctx) !== auto || auto.request !== requestToken;
		const timeUp = (): boolean => Date.now() >= hookDeadline;
		/** A run this call opened; a call that cannot finish takes its own run down and leaves an earlier live run alone. */
		let planlessOpened: string | undefined;
		const undoOpen = async (): Promise<void> => {
			const opened = planlessOpened;
			planlessOpened = undefined;
			if (opened !== undefined) await runs.rollbackOpening(opened, ctx).catch(() => undefined);
		};
		/** Whatever this call provisionally created is undone, then the real cause is returned (A2-2/A2-3/A2-4). */
		const lostCall = async (reason: string): Promise<ToolCallEventResult> => {
			const moved = generation !== sessionGeneration || mainSessionId(ctx) !== mainId;
			const live = planlessOpened ?? runId;
			if (live !== undefined && typeof event.toolCallId === "string") releaseFailedCall(live, event.toolCallId);
			await undoOpen();
			// A conversation switch is its own, named cause; a turn or time that ended keeps the reason it was called with.
			return {
				block: true,
				reason: moved ? "[storm:session] 대화가 바뀌어 이 task 호출을 적용하지 않았습니다. 새 대화에서 다시 시도하세요." : reason,
			};
		};
		if (event.toolName === "task" && (runId !== undefined || autoOn)) onTaskReply(verdict => {
			if (verdict?.block === true) {
				return lostCall(verdict.reason ?? CALL_REQUEST_ENDED);
			}
			if (generation !== sessionGeneration || mainSessionId(ctx) !== mainId || turnLost()) return lostCall(CALL_REQUEST_ENDED);
			if (timeUp()) return lostCall(CALL_TIME_UP);
			if (planlessOpened !== undefined) {
				if (!runs.completeOpening(planlessOpened)) return lostCall(CALL_REQUEST_ENDED);
				markRunStarted(ctx, planlessOpened);
				runs.startAutoCheckpoint();
			}
			return verdict;
		});
		// R9's plan-less open, read before the run exists. The batch is classified and gated before a run is opened,
		// so a refused batch opens nothing; the open takes the lease the batch needs and leaves the normal placement
		// below in this same handler.
		let planlessState: ProjectState | undefined;
		let planlessHost: TaskIsolationHost | undefined;
		if (runId === undefined) {
			if (!autoOn || event.toolName === "storm") return undefined;
			if (event.toolName !== "task") {
				const detail = supervisorToolBlock(event.toolName, event.input, supervisorScope(ctx), planModeOn(ctx));
				if (detail === undefined) return undefined;
				return { block: true, reason: autoRefusal(auto?.problem, detail) };
			}
			// The same public-mode refusal every automatic start meets; the controller re-checks the team and modes.
			const modes = ctx.sessionModes;
			if (modes !== undefined) {
				try {
					if (modes.getState().plan.status === "active") {
						return { block: true, reason: "[storm:auto] omp 계획 모드가 켜져 있어 자동 실행을 열지 않았습니다. 계획 모드를 끝낸 뒤 다시 요청하세요." };
					}
				} catch {
					return { block: true, reason: "[storm:auto] omp 계획 모드를 확인하지 못해 자동 실행을 열지 않았습니다. 다시 요청하세요." };
				}
			}
			if (mainId === undefined) {
				return { block: true, reason: "[storm:session] 이 세션의 id를 확인하지 못해 실행을 열지 않았습니다. 새 대화에서 다시 시도하세요." };
			}
			let state: ProjectState;
			try {
				state = await loadProjectState(projectEnv(ctx));
			} catch {
				return { block: true, reason: "[storm:auto] 팀 설정을 확인하지 못해 실행을 열지 않았습니다. /storm 으로 확인하세요." };
			}
			if (turnLost()) return lostCall(CALL_REQUEST_ENDED);
			if (generation !== sessionGeneration || mainSessionId(ctx) !== mainId) {
				return { block: true, reason: "[storm:session] 대화가 바뀌어 이 task 호출을 적용하지 않았습니다. 새 대화에서 다시 시도하세요." };
			}
			// The team and mode checks as the automatic plan start makes them, from the state and modes read now.
			const blockedNow = auto?.problem ?? teamProblem(state) ?? modeProblem(ctx);
			const verdict = planlessOpen({
				automatic: autoOn,
				runActive: false,
				task: auto?.task,
				turnStartedAt: auto?.turnStartedAt,
				lastEndAt: lastRunEndAt(state.sessionDir, state.repo.root),
				blocked: blockedNow,
			});
			if (!verdict.ok) return { block: true, reason: autoRefusal(blockedNow, verdict.reason) };
			const configNow = state.config.status === "ok" ? state.config.config : undefined;
			if (configNow === undefined) {
				return { block: true, reason: autoRefusal(blockedNow, teamProblem(state) ?? "실행의 승인된 팀 설정을 확인하지 못해 실행을 열지 않았습니다. /storm 으로 확인하세요.") };
			}
			const facts = unplannedBatchFacts(
				event.input,
				configNow.isolation === "isolated",
				agent => effectiveAgentTools(agent, state.shadows, PLUGIN_AGENTS_DIR),
			);
			if (!facts.ok) return { block: true, reason: `[storm:lane] ${facts.reason}` };
			const host = configNow.isolation === "isolated" || facts.items.some(item => item.isolated)
				? await isolationHost(`planless:${state.sessionDir}:${state.repo.root}`)
				: undefined;
			if (turnLost()) return lostCall(CALL_REQUEST_ENDED);
			const batch = unplannedBatchGate(facts.items, host, configNow.isolation === "isolated");
			if (!batch.ok) return { block: true, reason: `[storm:${batch.code}] ${batch.reason}` };
			// A2-4: what can be known before opening is checked now. Every agent of the first batch must be one the
			// team can run (the same membership rules the spawn hook applies), and a shared writer must not open beside
			// a command the host still runs in this session.
			for (const item of facts.items) {
				const ineligible = preflightSpawnBlock(state, item.agent, Date.now());
				if (ineligible !== undefined) return { block: true, reason: blockText(ineligible) };
			}
			if (batch.writers > 0) {
				const rows = hostJobRows(ctx);
				if (rows === undefined) return { block: true, reason: `[storm:lane-write] ${PLANLESS_HOST_BLIND}` };
				const running = rows.find(row => row.status === "running" && row.type !== "task");
				if (running !== undefined) {
					return {
						block: true,
						reason: `[storm:lane-write] omp가 이 세션에서 백그라운드로 돌리는 명령(${running.id})이 끝나지 않아 공유 쓰기 작업으로 실행을 열지 않았습니다. 그 명령이 끝난 뒤 다시 보내세요.`,
					};
				}
			}
			if (generation !== sessionGeneration || mainSessionId(ctx) !== mainId) {
				return { block: true, reason: "[storm:session] 대화가 바뀌어 이 task 호출을 적용하지 않았습니다. 새 대화에서 다시 시도하세요." };
			}
			if (turnLost()) return lostCall(CALL_REQUEST_ENDED);
			if (timeUp()) return lostCall(CALL_TIME_UP);
			const started = await runs.startPlanless(ctx, { task: verdict.task }, {
				authorize: () => generation !== sessionGeneration || mainSessionId(ctx) !== mainId || turnLost() ? CALL_REQUEST_ENDED : undefined,
				turnStartedAt: verdict.turnStartedAt,
				deadline: hookDeadline,
				lease: batch.writers > 0 ? "write" : "read",
			});
			if (!started.ok) return { block: true, reason: autoRefusal(blockedNow, started.reason) };
			planlessOpened = started.runId;
			// Checkpoint and marker publication belong to the final accepted reply, not a provisional open.
			// A2-2/A2-3: the open is published; if the call lost its turn or its time meanwhile, this call's run is
			// finished as failed to start and no placement of the batch is kept.
			if (turnLost()) return lostCall(CALL_REQUEST_ENDED);
			if (timeUp()) return lostCall(PLANLESS_DEADLINE);
			runId = runs.runId();
			if (runId === undefined) return lostCall("[storm:auto] 실행을 열었지만 실행 id를 확인하지 못했습니다. 실행 상태를 확인한 뒤 다시 시도하세요.");
			planlessState = state;
			planlessHost = host;
		}
		// A live run must name the session that owns it: without that, no direct tool is safe to allow.
		if (mainId === undefined) {
			return { block: true, reason: "[storm:session] 이 세션의 id를 확인하지 못해 Storm 실행 도구를 막았습니다. 새 대화에서 다시 시도하세요." };
		}
		// Automatic delegation keeps the supervisor gate during the run too: it refuses what starts a command, has unknown
		// effects or reads something that is not a plain read, each with its own cause. Reads and searches, task, the typed
		// messages and notes stay open, and so do the path tools that change project files: they go on to the director's
		// own edit rule below, which names the files or refuses. (Before the run the gate above refuses them.)
		if (autoOn) {
			const strict = supervisorRunToolBlock(event.toolName, event.input, supervisorScope(ctx), planModeOn(ctx));
			if (strict !== undefined) return { block: true, reason: autoRunRefusal(strict) };
		}
		// An eval turn can start several children without a native task batch; during a run every worker must come
		// through a planned task lane, so eval's unplanned spawn path is refused before any child starts.
		if (event.toolName === "eval" && runId !== undefined) {
			return { block: true, reason: "[storm:lane] 실행 중에는 eval로 에이전트를 스폰할 수 없습니다. 감독이 native task로 워커를 스폰하세요." };
		}
		// A worker's model and effort are the user's approved setting. omp lets a session change another agent's through these
		// control paths, so the director does not touch them while it directs a run.
		if (agentControlTarget(event.toolName, event.input) !== undefined) {
			return { block: true, reason: `[storm:director-control] ${DIRECTOR_CONTROL_REASON}` };
		}
		// A call that only reads or searches acts on no run and changes no tree: another conversation's reads (after /new, a fork or
		// a switch while the old run still drains) are not held back by it. Anything that can write stays refused below.
		const plainRead = (): boolean => readOnlyTool(event.toolName) && supervisorToolBlock(event.toolName, event.input, supervisorScope(ctx), planModeOn(ctx)) === undefined;
		const config = runs.runConfig(ctx);
		if (!config) {
			if (plainRead()) return undefined;
			// A live run whose owning session cannot be proven is not a reason to let direct tools through.
			return { block: true, reason: "[storm:session] 실행의 세션 소유권을 확인하지 못해 이 도구 호출을 막았습니다. 실행 상태를 확인한 뒤 다시 시도하세요." };
		}
		// Every judgment below is the run's own: its ledger names the session whose workers and limits apply.
		const runLedger = getLedgerRun(runId);
		const runScope = runLedger?.sessionDir;
		if (runScope === undefined) {
			if (plainRead()) return undefined;
			return { block: true, reason: "[storm:session] 실행의 세션 저장소를 확인하지 못해 이 도구 호출을 막았습니다. 실행 상태를 확인한 뒤 다시 시도하세요." };
		}
		// Shell, eval and unknown/MCP tools can write without naming a path: under a read lease they must claim the
		// target's write authority first. Path write tools are already bounded by the director rule below. An automatic
		// director never reaches this with such a tool: the supervisor gate above refused every one that edits, runs a
		// command or has unknown effects, so what is left (`lsp`, `propose`) cannot write and needs no lease.
		if (!autoOn && directorNeedsTree(event.toolName, event.input, planModeOn(ctx))) {
			// A service lives in omp's daemon: it is no job of this session, and nothing says when it ends.
			if (startsService(event.toolName, event.input)) return { block: true, reason: `[storm:director-service] ${DIRECTOR_SERVICE_REASON}` };
			const fenced = await integrationFenceRefusal(runScope, runLedger?.root ?? ctx.cwd);
			if (fenced !== undefined) return { block: true, reason: fenced };
			const writable = await runs.ensureWrite(ctx);
			if (!writable.ok) return { block: true, reason: `[storm:lease] ${writable.reason}` };
			if (generation !== sessionGeneration || mainSessionId(ctx) !== mainId) {
				return { block: true, reason: "[storm:session] 대화가 바뀌어 이 호출을 적용하지 않았습니다. 새 대화에서 다시 시도하세요." };
			}
			// The last authoritative step: the call takes the shared tree in the run's lane table in one synchronous step, so a
			// worker, a job or a check that starts in the same message or later meets this command, and this command meets them.
			const lanes = runs.runLanes();
			if (lanes === undefined || lanes.runId !== runId || typeof event.toolCallId !== "string") {
				return { block: true, reason: "[storm:director-exec] 이 실행의 쓰기 순서를 확인하지 못해 이 호출을 막았습니다. 실행 상태를 확인한 뒤 다시 시도하세요." };
			}
			const taken = lanes.commitDirectorExec({ callId: event.toolCallId, agents: listAgents({ runId, scope: runScope }), now: Date.now() });
			if (!taken.ok) return { block: true, reason: `[storm:director-exec] ${taken.reason}` };
			// B10: any change the director makes itself counts for the review gate, a command as much as a path edit. A
			// run where the director ran a command that could write never ends as changed by the cheap role only.
			runs.noteDirectorEdit(runId);
		}
		// The director's own change of a project file: a path tool whose exact targets Storm names and commits to the run's write
		// table as the last step before the call runs, or a refusal with its cause. Every other file change stays refused. A call
		// that is no file change now is remembered until it starts, so a later extension's rewrite into one still gets a hold (RF3).
		if (directorFileChange(event.toolName, event.input) !== undefined) {
			const fenced = await integrationFenceRefusal(runScope, runLedger?.root ?? ctx.cwd);
			if (fenced !== undefined) return { block: true, reason: fenced };
			return directorPathEdit(event, ctx, { runId, root: runLedger?.root ?? ctx.cwd, scope: runScope, generation, mainId, hookStart });
		}
		if (typeof event.toolCallId === "string") {
			revisableDirectorCalls.set(event.toolCallId, { runId, root: runLedger?.root ?? ctx.cwd, generation });
			if (revisableDirectorCalls.size > 256) revisableDirectorCalls.delete(revisableDirectorCalls.keys().next().value as string);
		}
		// Every native task call is placed before omp allocates its spawn id: auto direction also reserves a lane name,
		// manual direction keeps the caller's handle. The plan decides isolation for both; a direct isolated claim
		// without a planned exception is refused, never guessed.
		if (event.toolName === "task") {
			const plan = getLedgerRun(runId)?.plan ?? runs.active()?.plan;
			const lanes = runs.runLanes();
			if (lanes === undefined) {
				return { block: true, reason: "[storm:isolation] 이 실행의 레인 배정을 확인하지 못해 task를 막았습니다. 실행 상태를 확인한 뒤 다시 스폰하세요." };
			}
			// A plan-less call may place items isolated itself (D10); the host capability is read for it too, and the
			// host the pre-open gate already read is reused.
			const input = event.input;
			const inputItems: readonly unknown[] =
				typeof input === "object" && input !== null && !Array.isArray(input) && "tasks" in input && Array.isArray(input.tasks)
					? input.tasks
					: [event.input];
			const wantsIsolation = needsIsolationHost(plan, config) || inputItems.some(item =>
				typeof item === "object" && item !== null && !Array.isArray(item) && "isolated" in item && item.isolated === true,
			);
			const host = wantsIsolation ? planlessHost ?? await isolationHost(runId) : undefined;
			const readiness = await readinessFor(plan);
			const ledgerRun = getLedgerRun(runId);
			const planRoot = plan === undefined ? undefined : ledgerRun?.root ?? (await repoFor(ctx)).root;
			const planEnv = planRoot === undefined ? undefined : ledgerRun !== undefined ? runEnv(ledgerRun) : envForSession(mainId, planRoot);
			const planState = planEnv === undefined ? undefined : await stateCache.get(planEnv);
			// The R6 classification needs the approved definition's tools for every unplanned item, planned run or not:
			// a manual plan-less run reads the state of the run's own target once (cached), never falls back to a guess.
			const ownerEnv = planEnv ?? (ledgerRun === undefined ? undefined : runEnv(ledgerRun));
			const ownerState = planState ?? planlessState ?? (ownerEnv === undefined ? undefined : await stateCache.get(ownerEnv));
			const policyView = plan !== undefined && planRoot !== undefined && planState !== undefined
				? await policiesForPlan(plan, config, planState.shadows, planRoot, autoOn)
				: undefined;
			if (policyView !== undefined && !policyView.ok) return { block: true, reason: `[storm:lane-capability] ${policyView.reason}` };
			// The awaits above may have outlived the conversation that asked for this placement.
			if (generation !== sessionGeneration || mainSessionId(ctx) !== mainId) {
				return { block: true, reason: "[storm:session] 대화가 바뀌어 이 task 호출을 적용하지 않았습니다. 새 대화에서 다시 시도하세요." };
			}
			// A2-1: the claim is taken by what this batch really needs, not by the plan or the batch that opened the
			// run. The classification below is the one the placement uses; a shared writer is reserved only after this
			// caller holds the target's write claim, and the placement refuses if its own classification finds one the
			// pre-check did not (writeClaim).
			const placementFacts = {
				...(host === undefined ? {} : { host }),
				...(readiness === undefined ? {} : { readiness }),
				...(policyView === undefined || !policyView.ok ? {} : { policies: policyView.policies, canonicalFiles: policyView.canonicalFiles }),
				// The R6 classification of an unplanned item reads the approved definition's effective tools; without
				// them every unplanned item is an unknown writer (safe, but serialised).
				...(ownerState === undefined ? {} : {
					agentTools: (agent: string) => effectiveAgentTools(agent, ownerState.shadows, PLUGIN_AGENTS_DIR),
				}),
			};
			const need = batchWriteNeed(event.input, plan, config, { ...placementFacts, now: Date.now() });
			if (!need.ok) {
				// A refusal with no code is one of the two isolation settings, as in `place`.
				const tag = need.code !== undefined ? `[storm:${need.code}]` : "[storm:isolation]";
				return { block: true, reason: `${tag} ${need.reason}` };
			}
			const writeClaim = need.writers.length > 0;
			if (writeClaim) {
				const writable = await runs.ensureWrite(ctx);
				if (!writable.ok) return { block: true, reason: `[storm:lease] ${writable.reason}` };
				if (generation !== sessionGeneration || mainSessionId(ctx) !== mainId) {
					return { block: true, reason: "[storm:session] 대화가 바뀌어 이 task 호출을 적용하지 않았습니다. 새 대화에서 다시 시도하세요." };
				}
				if (turnLost()) return lostCall(CALL_REQUEST_ENDED);
				if (timeUp()) return lostCall(CALL_TIME_UP);
			}
			if (turnLost()) return lostCall(CALL_REQUEST_ENDED);
			if (timeUp()) return lostCall(CALL_TIME_UP);
			const placeOnce = () => {
				const options = {
					...placementFacts,
					// Each item's own lane's result contract: what Storm will judge, and how. An unplanned isolated item has
					// no lane contract but is on the main road (D10), so it still reads its placement and its limits.
					decorate: ({ lane, targetResults, isolated }: { lane: PlanLane | undefined; targetResults?: readonly string[]; isolated: boolean }): string | undefined => {
						if (lane === undefined) {
							return isolated ? `배치: ${CHECKOUT_PLACEMENT_SHORT}. 시점: 만들어진 시점의 사본이고 사용자 미커밋 변경도 포함합니다.` : undefined;
						}
						// Only the results this item named are judged by it; a lane name keeps the whole lane.
						const contract = laneContract(lane, { isolated, ...(targetResults === undefined ? {} : { targetResults }) });
						if (contract === undefined) return undefined;
						contractDigests.placed.set(`${runId}\0${lane.name}`, contract.digest);
						return contract.text;
					},
					agents: listAgents({ runId, scope: runScope }),
					...(typeof event.toolCallId === "string" ? { callId: event.toolCallId } : {}),
					now: Date.now(),
					writeClaim,
				};
				return lanes.place(event.input, plan, config, options);
			};
			let placed = placeOnce();
			const waitUntil = Date.now() + timings.writeWaitMs;
			// A single fresh item waits briefly for a writer that is settling (a native task often returns before its
			// worker starts). A batch never waits: a conflicting batch refuses before any item is reserved or started.
			// A batch-internal overlap never waits because no host event can clear it. A2-3: the wait never outlives
			// this call's deadline, and the turn is checked after it.
			const oneItem = !Array.isArray(event.input.tasks) || event.input.tasks.length === 1;
			while (oneItem && !placed.ok && placed.retry === true && Date.now() < waitUntil && Date.now() < hookDeadline) {
				await pause(timings.writeWaitStepMs);
				if (turnLost()) return lostCall(CALL_REQUEST_ENDED);
				if (timeUp()) return lostCall(CALL_TIME_UP);
				placed = placeOnce();
			}
			if (!placed.ok) {
				if (timeUp()) return lostCall(CALL_TIME_UP);
				// A refusal with no code is one of the two isolation settings (omp's `task.isolation`): nothing to do with the mode.
				const tag = placed.code !== undefined ? `[storm:${placed.code}]` : "[storm:isolation]";
				return { block: true, reason: `${tag} ${placed.reason}` };
			}
			// The waits above may have outlived the conversation or the user's turn that asked for this spawn.
			if (generation !== sessionGeneration || mainSessionId(ctx) !== mainId) {
				return { block: true, reason: "[storm:session] 대화가 바뀌어 이 task 호출을 적용하지 않았습니다. 새 대화에서 다시 시도하세요." };
			}
			if (turnLost()) return lostCall(CALL_REQUEST_ENDED);
			if (timeUp()) return lostCall(CALL_TIME_UP);
			// A lane that started ahead of a prerequisite says so in this call's own result.
			if (placed.notes !== undefined && typeof event.toolCallId === "string") startNotes.set(`${runId}\0${event.toolCallId}`, placed.notes);
			// The approved reviewer gets Storm's tree review task for this round and the exact submissions it must judge
			// with its own task, not only an id or hash. The call id lets a failed call return the task.
			const taskCall = typeof event.toolCallId === "string" ? event.toolCallId : "";
			const finalInput = withAnswerReviewTask(placed.input, approvedReviewer(config), name => {
				// A new reviewer item may take answers that stand on outside text only when its handle is known: the spawn
				// hook then admits that handle without a shell.
				const attached = runs.takeReviewAttachment(taskCall, name === undefined ? "has" : "new");
				if (attached?.external === true && name !== undefined) shelllessReviewers.add(`${runId}\0${name}`);
				return attached?.text;
			});
			// Arm the exact director Settings observation after placement, still before omp resolves policy/adopts the
			// items. The spawn hook reads this same observation; a change through the hook (ABA included) refuses the
			// launch. Without the bound integration runtime the row's existing 0.29 behavior is unchanged.
			if (wantsIsolation && boundIntegrationRuntime(runScope) !== undefined) {
				const director = directorIdentityFor({ sessionId: mainId, sessionDir: runScope, parentId: ctx.agent.id });
				if (director.kind === "unknown") return { block: true, reason: director.problem.reason };
				const armed = observeDirectorIsolation({ director: director.value, toolCallId: event.toolCallId });
				if (armed.kind === "unknown") return { block: true, reason: armed.problem.reason };
				const handles = taskHandles(finalInput);
				if (handles.length === 0) {
					armed.value.stop();
					return { block: true, reason: "격리 배치의 호스트 핸들을 확인하지 못해 시작하지 않았습니다. 같은 task 호출을 다시 보내세요." };
				}
				for (const handle of handles) {
					preAuthorizedIsolation.set(handle, armed.value);
					if (preAuthorizedIsolation.size > 256) {
						const oldest = preAuthorizedIsolation.keys().next().value;
						if (oldest !== undefined) {
							preAuthorizedIsolation.get(oldest)?.stop();
							preAuthorizedIsolation.delete(oldest);
						}
					}
				}
			}
			// The exact toolCallId is host-issued; admitted sync children later carry it into their attempt id.
			attempts.observeTaskCall({ runId, parentId: ctx.agent.id, toolCallId: event.toolCallId, input: finalInput, startedAt: Date.now() });
			return finalInput === event.input ? undefined : { input: finalInput };
		}
		// Even a quiet `?progress` write can wake an idle OMP recipient. A read is the no-wake status path.
		const progress = followUpProgress(event.toolName, event.input);
		const followTarget = followUpTarget(event.toolName, event.input);
		if (followTarget !== undefined) {
			const spendBlocked = spendSendBlock(runId);
			if (spendBlocked !== undefined) return { block: true, reason: spendBlocked };
		}
		if (followTarget?.toLowerCase() === "all") {
			const lanes = runs.runLanes();
			const outside = AgentRegistry.global().listVisibleTo(ctx.agent.id).find(ref => lanes?.isAdmitted(ref.id) !== true);
			if (outside !== undefined) {
				return { block: true, reason: `[storm:lane] ${outside.id} 워커는 이 실행에서 수용하지 않았습니다. 이번 실행에서 수용한 워커에 agent://<id>로 각각 보내세요.` };
			}
			// omp does not count the wakes of a broadcast against its own ceiling, so the ceiling (`task.maxConcurrency`) is
			// the one limit a broadcast meets here: refused only when waking every idle worker would exceed it.
			const nativeLimit = liveTaskMaxConcurrency();
			const everyone = listAgents({ runId, scope: runScope });
			const known = new Set(everyone.map(agent => agent.id));
			for (const slot of reservedWorkers(runId)) known.add(slot.key);
			const refusal = broadcastBlock({
				runId,
				agents: everyone,
				...(nativeLimit === undefined ? {} : { maxConcurrency: nativeLimit, otherActive: otherNativeWorkers(ctx, known) }),
				now: Date.now(),
			});
			if (refusal !== undefined) return { block: true, reason: `[storm:lane-capacity] ${refusal}` };
			// A broadcast starts turns that no write order sits in front of. That is safe only for workers whose authority
			// cannot write the shared tree now (their last turn ended it): one that is not proven so goes through the
			// gates of a message to that worker alone.
			for (const agent of everyone) {
				if (agent.state === "running" || (await wakeCannotWrite(ctx, agent.id))) continue;
				return {
					block: true,
					reason: `[storm:lane-write] agent://all 은 ${agent.id} 워커를 쓰기 권한이 끝났다고 확인하지 못한 채 깨우게 됩니다. agent://<id>로 워커마다 보내면 쓰기 순서 검사를 거칩니다.`,
				};
			}
		}
		// The lane's name is the table and ledger key and what the director reads (A1-5), and a result id names the worker
		// bound to it (3.3): both resolve to the spawn record's exact worker, never to a name guess.
		const followAgent = followTarget === undefined
			? undefined
			: followUpWorker(listAgents({ scope: runScope }), runId, followTarget, getLedgerRun(runId)?.plan);
		const managedFollow = followAgent === undefined ? undefined : managedGrants.get(runId)?.get(followAgent.id);
		if (managedFollow && (progress || !managedFollow.endedToken || !managedFollow.live().ok)) {
			return { block: true, reason: "[storm:authority] 관리 워커는 현재 물리 체크아웃에서 종료가 확인된 뒤 정확한 작업 메시지로만 다시 시작할 수 있습니다." };
		}
		// B2: an address that no longer resolves to this run's agent list may still name a live worker of an earlier
		// run. Its admission is the one cheap fact that says whether it was an unplanned worker; if so, this run never
		// admitted it and the host must not be allowed to wake it.
		if (followAgent === undefined && followTarget !== undefined) {
			const prior = await readWorkerAdmission({
				agentDir: workerAdmissionAgentDir(),
				artifactRoot: artifactsOf(ctx),
				parentId: ctx.agent.id,
				childId: followTarget,
			}).catch(() => undefined);
			if (prior?.kind === "record" && prior.record.runId !== runId && prior.record.lane === undefined) {
				return { block: true, reason: `[storm:lane] ${PRIOR_RUN_UNPLANNED}` };
			}
		}
		const followLanes = runs.runLanes();
		let followToken: string | undefined;
		let followLane: PlanLane | undefined;
		/** The results a same-process worker's follow-up stays bound to; absent keeps the whole lane. */
		let followTargetResults: readonly string[] | undefined;
		let openManagedWake: WakeProposal["open"] | undefined;
		if (followAgent !== undefined && followLanes !== undefined) {
			// A job batch starts only with no live workers; do not admit a message that can wake one into it.
			const blockedByJob = runs.jobGate();
			if (blockedByJob !== undefined) return { block: true, reason: blockedByJob };
			// A quiet note wakes a turn that can only read and report when the worker's authority is proven ended: the note
			// then re-opens nothing (below) and needs no write lease, write order or slot. Unproven, it meets the gates a
			// work message does, as before. (The two checks that make it safe are this one and the skipped re-admission.)
			const quietWake = progress && (await wakeCannotWrite(ctx, followAgent.id));
			const run = getLedgerRun(runId);
			if (run === undefined) {
				return { block: true, reason: "[storm:session] 실행 원장을 확인하지 못해 후속 지시를 적용하지 않았습니다. 실행 상태를 확인하세요." };
			}
			const plan = run.plan;
			const workerKey = authorityKey(artifactsOf(ctx), followAgent.id);
			// The worker's own frozen state, not a role guess: a spawn row of this run, or an earlier admission on disk.
			// A worker this run placed without a lane is never adopted into a lane of its role (R7).
			const spawn = runSpawns(runId).findLast(item => item.spawnKey === followAgent.id && item.outcome !== "blocked");
			let laneName = spawn?.lane;
			let unplanned = spawn !== undefined && spawn.lane === undefined;
			let authority: AgentAuthority | undefined = agentAuthorities.get(workerKey);
			// Only this run's frozen lane may name this run's lane; an earlier run's record may still tell us the worker
			// is lane-bound, or unplanned (which is never adopted by role).
			let frozenLane = authority?.lane;
			let frozenThisRun = authority !== undefined && authority.runId === runId;
			if (authority === undefined || !frozenThisRun) {
				try {
					const read = await readWorkerAdmission({
						agentDir: workerAdmissionAgentDir(),
						artifactRoot: artifactsOf(ctx),
						parentId: ctx.agent.id,
						childId: followAgent.id,
					});
					if (read.kind === "record") {
						authority = authorityFromAdmission(read.record);
						agentAuthorities.set(workerKey, authority);
						frozenLane = read.record.lane;
						frozenThisRun = read.record.runId === runId;
					}
				} catch {
					// An unreadable previous admission proves no lane and no scope; the gates below fail closed.
				}
			}
			// The worker's own recorded lane names the lane it is bound to, this run or an earlier one. A worker this run
			// placed without a lane is unplanned; an earlier run's unplanned worker is never adopted by role (R7).
			if (laneName === undefined && frozenLane !== undefined) laneName = frozenLane;
			else if (laneName === undefined && frozenThisRun) unplanned = true;
			if (laneName === undefined && !frozenThisRun && authority !== undefined) unplanned = true;
			// A worker that survived an earlier run is bound only by the lane name its admission recorded: the current plan
			// must still declare that non-job lane for the same role. There is no role guess, one lane or several (3.4).
			const lane = laneName !== undefined
				? plan?.lanes.find(candidate => candidate.name === laneName && (frozenThisRun || (candidate.job === undefined && candidate.role === followAgent.role)))
				: undefined;
			// An unplanned worker needs its frozen authority to send more work; a worker this run never placed and
			// whose authority cannot be established is refused. A read-only reviewer in a plan-less run can still
			// deliver a verdict: it gets no write admission, and its tools are read-only.
			if (lane === undefined && !unplanned && followAgent.role !== "reviewer") {
				return { block: true, reason: "[storm:lane] 이 워커는 승인된 계획의 구체적인 레인에 속하지 않아 후속 작업을 보내지 않았습니다. 레인을 다시 계획하세요." };
			}
			// B2: only this run's own admitted unplanned handle may be woken. Re-admitting an earlier run's worker
			// would reuse an authority the current approval no longer covers; the director starts a fresh worker instead.
			if (lane === undefined && unplanned && !frozenThisRun) {
				return { block: true, reason: `[storm:lane] ${PRIOR_RUN_UNPLANNED}` };
			}
			followLane = lane;
			followTargetResults = lane === undefined ? undefined : inheritedTargetResults(spawn, lane);
			if (lane !== undefined) {
				// A reused agent must keep the enforced capability of the lane it is entering now; an authority frozen
				// for an earlier run is never reused as this run's lane policy.
				if (authority === undefined || authority.runId !== runId) {
					// A reviewer once admitted for outside-text answers has read that text: it never gets a shell back.
					const wasExternal = externalReviewerPolicy(authority?.policy);
					const state = await stateCache.get(runEnv(run));
					const currentConfig = state.config.status === "ok" ? state.config.config : config;
					const computed = await authorityFor({
						agent: followAgent.name,
						lane,
						shadows: state.shadows,
						config: currentConfig,
						root: run.root,
						auto: autoOn,
					});
					if (!computed.ok) return { block: true, reason: `[storm:lane-capability] ${computed.reason}` };
					authority = { ...computed.authority, runId: run.runId };
					if (wasExternal) {
						const narrowed = externalReviewerFrom(authority.policy);
						if (narrowed === undefined) return { block: true, reason: `[storm:lane-capability] ${EXTERNAL_REVIEWER_UNAVAILABLE}` };
						authority = { ...authority, policy: narrowed };
					}
					agentAuthorities.set(workerKey, authority);
				}
			} else if (unplanned && authority === undefined) {
				return { block: true, reason: "[storm:lane] 이 워커의 승인된 쓰기 권한을 확인하지 못해 후속 작업을 보내지 않았습니다. 실행 상태를 확인한 뒤 다시 시도하세요." };
			}
			// A1-10: scope first. A reader or a private worker needs no target write claim; only a turn that can write or
			// run a command in the shared tree takes it, and the claim is taken before the turn is admitted.
			const followPolicy = authority?.policy;
			const needsWrite =
				!quietWake &&
				followPolicy !== undefined &&
				(followPolicy.kind === "unknown" ||
					followPolicy.kind === "paths" ||
					(followPolicy.kind === "read" && followPolicy.shell === true));
			if (needsWrite) {
				const writable = await runs.ensureWrite(ctx);
				if (!writable.ok) return { block: true, reason: `[storm:lease] ${writable.reason}` };
				if (generation !== sessionGeneration || mainSessionId(ctx) !== mainId) {
					return { block: true, reason: "[storm:session] 대화가 바뀌어 이 후속 지시를 적용하지 않았습니다. 새 대화에서 다시 시도하세요." };
				}
			}
			const readiness = await readinessFor(plan);
			// A lease upgrade, a state read and a readiness probe are all awaits; the conversation may have changed.
			if (generation !== sessionGeneration || mainSessionId(ctx) !== mainId) {
				return { block: true, reason: "[storm:session] 대화가 바뀌어 이 후속 지시를 적용하지 않았습니다. 새 대화에서 다시 시도하세요." };
			}
			const followAgents = listAgents({ runId, scope: runScope });
			const nativeLimit = liveTaskMaxConcurrency();
			let nativeOther = 0;
			if (nativeLimit !== undefined && nativeLimit > 0) {
				const known = new Set(followAgents.map(agent => agent.id));
				for (const slot of reservedWorkers(runId)) known.add(slot.key);
				nativeOther = otherNativeWorkers(ctx, known);
			}
			const authorityPolicy: LanePolicy | undefined = authority?.policy;
			const gate = followLanes.checkFollowUp({
				runId,
				agentId: followAgent.id,
				agent: followAgent.name,
				...(followAgent.role === undefined ? {} : { role: followAgent.role }),
				...(lane === undefined ? {} : { lane }),
				// The enforced authority this worker actually runs under, with its canonical files, and the same auto
				// flag a fresh task placement uses: a reactivation takes exactly the shared-write rule of a first task.
				...(authorityPolicy === undefined ? {} : { policy: authorityPolicy }),
				...(authorityPolicy?.kind === "paths" ? { canonicalFiles: authorityPolicy.paths } : {}),
				auto: autoOn,
				// A quiet progress note meets the same conflict gate for an idle recipient but reserves nothing; a work note holds its lane until the turn starts.
				...(progress ? { progress: true } : {}),
				// The wake is proven read-only (its authority ended and is not re-opened below): no write order applies.
				...(quietWake ? { wakeReadOnly: true } : {}),
				...(typeof event.toolCallId === "string" ? { callId: event.toolCallId } : {}),
				...(plan === undefined ? {} : { plan }),
				config,
				...(nativeLimit === undefined ? {} : { maxConcurrency: nativeLimit }),
				isolated: config.isolation === "isolated",
				...(readiness === undefined ? {} : { readiness }),
				agents: followAgents,
				otherActive: nativeOther,
				now: Date.now(),
			});
			if (!gate.ok) return { block: true, reason: `[storm:${gate.code}] ${gate.reason}` };
			followToken = gate.token;
			if (!progress && typeof event.toolCallId === "string" && followAgents.some(agent => agent.id === followAgent.id && agent.state !== "running")) {
				followWakeCalls.set(`${runId}\0${event.toolCallId}`, followAgent.id);
				// B8: the send itself asks for the next answer; the receipt only confirms or withdraws the expectation.
				runs.noteWakingFollowUp(runId, followAgent.id, true);
			}
			if (gate.reserved === true) followCapacityCalls.set(`${runId}\0${event.toolCallId}`, { runId, agentId: followAgent.id });
			// A follow-up that starts a lane ahead of a prerequisite says so in its own result.
			if (gate.notes !== undefined && typeof event.toolCallId === "string") startNotes.set(`${runId}\0${event.toolCallId}`, gate.notes);
			// The reused worker's next turn runs in its own module (possibly another thread): refresh the exact
			// admission with a new attempt before the delivery can execute. A quiet note does not: the woken turn keeps the
			// admission its last turn ended, so it can read and yield but never write or run a command.
			// A1-10/R7: every work follow-up opens a fresh attempt. A writer gets the new reservation key (`hold`); a
			// reader gets a fresh read attempt with no hold, so the ended record is never taken as the new turn's grant.
			const runningNote = progress && followAgents.some(agent => agent.id === followAgent.id && agent.state === "running");
			if (!quietWake && !runningNote && authority !== undefined) {
				// The follow-up carries the approved entries of the decision that admitted this worker, read from its own
				// admission. Rebuilding them from the current team file (or the run-start one) would re-authorize a model the
				// user did not approve at that decision (RF3-2). A worker this run never admitted (a reused leftover) has no
				// earlier decision, so this follow-up is its first admission: it gets the entries the user's approval gives
				// for its role now, as a new spawn would — never the run's frozen starting list (RF4-1).
				const fallback = async (): Promise<{ ok: true; entries: ReadonlyArray<{ selector: string; effort?: Effort }> } | { ok: false; reason: string }> => {
					const state = await stateCache.get(runEnv(run));
					const liveConfig = state.config.status === "ok" ? state.config.config : undefined;
					if (liveConfig === undefined) {
						return { ok: false, reason: "지금 승인된 팀 설정을 읽지 못해 이전 실행의 워커를 새 승인으로 다시 열 수 없습니다. 팀 설정을 확인하거나 새 워커를 시작하세요." };
					}
					return { ok: true, entries: approvedEntries(liveConfig, followAgent.name) };
				};
				const open = () => reopenChildAdmission({
					ctx, run, artifacts: artifactsOf(ctx), childId: followAgent.id, authority, approved: fallback,
					...(lane === undefined ? {} : { lane }), ...(gate.hold === undefined ? {} : { hold: gate.hold }),
					...(managedFollow === undefined ? {} : { previous: { key: managedFollow.admission.workerAdmission.key, attempt: managedFollow.attempt } }),
				}).catch((error: unknown) => ({
					ok: false as const,
					reason: `후속 작업의 자식 실행 권한을 저장하지 못했습니다${error instanceof Error && error.message !== "" ? `: ${error.message}` : ". 프로필 경로와 권한을 확인하세요."}`,
				}));
				if (managedFollow !== undefined) openManagedWake = open;
				else {
					const reopened = await open();
					if (!reopened.ok) {
						followLanes.finishFollowUp(followToken, false);
						return { block: true, reason: `[storm:authority] ${reopened.reason}` };
					}
				}
			}
		}
		if (followAgent !== undefined && followAgent.name === approvedReviewer(config)) {
			const run = getLedgerRun(runId);
			const key = reviewerBaselineKey(artifactsOf(ctx), followAgent.id);
			const cwd = childWorkTrees.get(key);
			if (run !== undefined && cwd !== undefined) await recordReviewerBaseline(exec, artifactsOf(ctx), followAgent.id, run, cwd);
			else reviewerBaselines.delete(key);
		}
		// A follow-up turn is new work: capture its lane's pre-write baseline before the write executes. A child this
		// run never admitted is left alone; the collector only tracks lanes with declared results.
		if (!progress && followAgent !== undefined && followLane !== undefined) {
			const artifactMode = followLane.isolationReason !== undefined || config.isolation === "isolated" ? "isolated" : "shared";
			const admitted = await attempts.admitFollowUp({
				runId,
				parentId: ctx.agent.id,
				spawnKey: followAgent.id,
				lane: followLane,
				...(followTargetResults === undefined ? {} : { targetResults: followTargetResults }),
				artifactMode,
				toolCallId: event.toolCallId,
				startedAt: Date.now(),
			});
			if (!admitted.ok) {
				if (followToken !== undefined) followLanes?.finishFollowUp(followToken, false);
				return { block: true, reason: blockText({ code: "internal", reason: admitted.reason }) };
			}
			if (typeof event.toolCallId === "string") followDispatches.set(`${runId}\0${event.toolCallId}`, followAgent.id);
		}
		// A block after the admission means the write never lands: its dispatch must not stay open.
		const dropFollowDispatch = (): void => {
			if (typeof event.toolCallId !== "string" || followAgent === undefined) return;
			if (followDispatches.delete(`${runId}\0${event.toolCallId}`)) {
				void attempts.abandonFollowUp({ runId, spawnKey: followAgent.id, toolCallId: event.toolCallId });
			}
		};
		if (generation !== sessionGeneration || mainSessionId(ctx) !== mainId) {
			dropFollowDispatch();
			if (followToken !== undefined) followLanes?.finishFollowUp(followToken, false);
			return { block: true, reason: "[storm:session] 대화가 바뀌어 이 후속 지시를 적용하지 않았습니다. 새 대화에서 다시 시도하세요." };
		}
		// The job batch may have started during the authority/readiness awaits. Do not deliver a worker turn into it.
		if (followAgent !== undefined) {
			const blockedByJob = runs.jobGate();
			if (blockedByJob !== undefined) {
				dropFollowDispatch();
				if (followToken !== undefined) followLanes?.finishFollowUp(followToken, false);
				return { block: true, reason: blockedByJob };
			}
		}
		const message = (event.input as { content?: unknown }).content;
		let content = typeof message === "string" && message.trim() !== "" ? message : undefined;
		// A work follow-up is new work under its lane's result contract: it carries the block again when the worker has not been
		// sent the current one (a replan gave the lane results, or Storm restarted and no longer knows what it sent). A progress note
		// is a quiet note and carries nothing.
		if (content !== undefined && !progress && followAgent !== undefined && followLane !== undefined) {
			const contract = laneContract(followLane, {
				isolated: followLane.isolationReason !== undefined || config.isolation === "isolated",
				...(followTargetResults === undefined ? {} : { targetResults: followTargetResults }),
			});
			const sentKey = `${runId}\0${followAgent.id}`;
			if (contract !== undefined && contractDigests.sent.get(sentKey) !== contract.digest) {
				content = `${content.trimEnd()}\n\n${contract.text}`;
				// Counted as sent only when the call is known to have been delivered (its result, below).
				if (typeof event.toolCallId === "string") contractDigests.pending.set(`${runId}\0${event.toolCallId}`, { key: sentKey, digest: contract.digest });
			}
		}
		// An unplanned private worker's follow-up keeps the same placement fact its first dispatch carried.
		if (content !== undefined && !progress && followAgent !== undefined && followLane === undefined && agentAuthorities.get(authorityKey(artifactsOf(ctx), followAgent.id))?.policy.kind === "private") {
			content = `${content.trimEnd()}\n\n배치: ${CHECKOUT_PLACEMENT_SHORT}. 시점: 만들어진 시점의 사본이고 사용자 미커밋 변경도 포함합니다.`;
		}
		// A work-bearing follow-up that wakes the approved reviewer carries the next unsent batch of answer packets in that
		// one message, so a resumed reviewer session judges exact submissions too. A progress note stays a quiet note.
		if (content !== undefined && !progress && followAgent !== undefined && followAgent.name === approvedReviewer(config)) {
			const attachCall = typeof event.toolCallId === "string" ? event.toolCallId : "";
			// Answers that stand on outside text go only to a reviewer admitted without a shell, never on this follow-up otherwise.
			const policy = agentAuthorities.get(authorityKey(artifactsOf(ctx), followAgent.id))?.policy;
			const packets = runs.takeReviewAttachment(attachCall, externalReviewerPolicy(policy) ? "none" : "has");
			if (packets !== undefined) content = `${content.trimEnd()}\n\n${packets.text}`;
		}
		// A1-5: the lane's name is the director's key, not the host's handle. A follow-up addressed to the lane is sent
		// to the exact worker this run placed for it; the query (a quiet `?progress`) and any control segments stay.
		let rewrittenPath: string | undefined;
		const path = (event.input as { path?: unknown }).path;
		if (followAgent !== undefined && followTarget !== undefined && followTarget !== followAgent.id && typeof path === "string") {
			const address = agentAddress(path);
			if (address !== undefined) {
				const control = address.segments.length === 0 ? "" : `/${address.segments.join("/")}`;
				const query = address.query === "" ? "" : `?${address.query}`;
				rewrittenPath = `agent://${followAgent.id}${control}${query}`;
			}
		}
		if (managedFollow !== undefined) {
			if (!openManagedWake || content === undefined || typeof event.toolCallId !== "string") {
				dropFollowDispatch();
				if (followToken !== undefined) followLanes?.finishFollowUp(followToken, false);
				return { block: true, reason: "[storm:authority] 관리 워커의 정확한 후속 호출과 본문이 확인되지 않았습니다." };
			}
			wakeProposals.set(event.toolCallId, { previous: managedFollow, bodyDigest: sha256Hex(content), open: openManagedWake });
		}
		if (followToken !== undefined) followLanes?.finishFollowUp(followToken, true);
		const inputChanged = (content !== undefined && content !== message) || rewrittenPath !== undefined;
		return inputChanged
			? { input: { ...event.input, ...(content !== undefined && content !== message ? { content } : {}), ...(rewrittenPath === undefined ? {} : { path: rewrittenPath }) } }
			: undefined;
	};

	if (managedPool) {
		const onEffect = pi.on as unknown as (name: "managed_worker_tool", handler: (
			event: unknown, ctx: ExtensionContext,
		) => Promise<ToolCallEventResult | { workerTurnToken: string; toolCallId: string }>) => void;
		onEffect.call(pi, "managed_worker_tool", async (event, ctx) => {
			const refuse = { block: true, reason: "[storm:authority] 이 도구 호출의 관리 워커 턴을 증명하지 못했습니다." };
			if (!isRecord(event) || typeof event.toolName !== "string" || typeof event.toolCallId !== "string") return refuse;
			if (typeof event.deadline !== "number" || !Number.isSafeInteger(event.deadline)) return refuse;
			const now = Date.now();
			const deadline = Math.min(now + 6_500, event.deadline - 250);
			if (now >= deadline) return refuse;
			const turn = currentManagedChild(ctx);
			if (!turn || parseWorkerTurnScope(event.workerTurn)?.token !== turn.token) return refuse;
			if (event.toolName === "eval" || (event.toolName === "bash" && isRecord(event.input) && event.input.async === true)) {
				return { block: true, reason: "[storm:lane] 관리 워커는 턴 바깥에서 계속되는 실행이나 중첩 도구를 시작할 수 없습니다." };
			}
			const proof = await managedStorage().read({
				key: turn.admissionKey, attempt: turn.admissionAttempt, turnToken: turn.token,
				expect: {
					runId: turn.runId, actorSessionId: turn.actorSessionId, actorInstanceKey: turn.actorInstanceKey,
					generation: turn.generation, dispatchId: turn.dispatchId, kind: turn.kind,
				},
				window: { deadline, maxBytes: 64 * 1024 * 1024, signal: AbortSignal.timeout(deadline - now) },
				live: () => Date.now() < deadline && currentManagedChild(ctx)?.token === turn.token ? { ok: true } : { ok: false, reason: refuse.reason },
			});
			if (proof.kind === "unknown") return { block: true, reason: `[storm:authority] ${proof.problem.reason}` };
			const verdict = await guardToolCall({
				type: "tool_call", toolName: event.toolName, toolCallId: event.toolCallId, input: event.input,
			} as ToolCallEvent, ctx, () => undefined, authorityFromAdmission(proof.value.record, proof.value.claim.checkout.canonicalPath));
			if (verdict?.block === true) return verdict;
			if (Date.now() >= deadline || currentManagedChild(ctx)?.token !== turn.token) return refuse;
			return { workerTurnToken: turn.token, toolCallId: event.toolCallId };
		});
	}
	/**
	 * I2: a turn the user starts by typing to a worker focused in omp's Agent Hub (see `runtime/user-turn.ts`). The worker
	 * sees it in its own request's new input; the director's session, which owns the run, admits it.
	 * Per worker (authority key), for the turn in progress only (dropped at its settled end): `last`, the newest user
	 * message already asked about; `readOnly`, the reason the turn's first refused tool call says; `closed`, the spend
	 * refusal of a prompt that opened the turn after the close (none of the turn's requests is sent); `admitted`, a new
	 * attempt the turn runs under, whose end the director must hear.
	 */
	interface ChildUserTurn {
		last: number;
		ended: AbortController;
		readOnly?: string;
		closed?: string;
		admitted?: { runId: string; dispatch: string };
	}
	const userTurns = new Map<string, ChildUserTurn>();
	/** Parking or replacing the worker session may give no settled agent_end. Cancel its wait and settle its dispatch. */
	const detachHubTurn = async (ctx: ExtensionContext): Promise<void> => {
		const key = authorityKey(artifactsOf(ctx), ctx.agent.id);
		const turn = userTurns.get(key);
		userTurns.delete(key);
		turn?.ended.abort();
		if (turn?.admitted !== undefined) {
			const { runId, dispatch } = turn.admitted;
			await withinDeadline(endUserTurn(runId, { childId: ctx.agent.id, dispatch, quiet: true }), CHILD_CHECK_MS);
		}
	};
	/** A hub turn this run admitted whose lane dispatch is still to be closed. */
	interface HubTurn {
		runId: string;
		childId: string;
		dispatch: string;
		ended?: true;
		closing?: Promise<void>;
	}
	const hubTurns = new Map<string, HubTurn>();
	/** The run this session offers user turns for, with the newest context it handled: one registration per run. */
	let userTurnHost: { runId: string; ctx: ExtensionContext } | undefined;
	let droppedUserTurnRun: string | undefined;
	/**
	 * Closes the dispatch a hub turn opened once the worker's turn is over (`AttemptCollector.closeUserTurn`): a delivery
	 * the host still owes settles it as any other, and with none the controller closes it now.
	 */
	const closeHubTurn = (turn: HubTurn): Promise<void> | undefined => {
		if (hubTurns.get(turn.dispatch) !== turn || turn.ended !== true) return;
		if (turn.closing !== undefined) return turn.closing;
		const jobs = userTurnHost?.runId === turn.runId ? jobsForRun(userTurnHost.ctx, turn.runId) : [];
		turn.closing = attempts.closeUserTurn({ runId: turn.runId, spawnKey: turn.childId, dispatch: turn.dispatch, how: "ended", jobs })
			.then(state => {
				if (state !== "owed" && hubTurns.get(turn.dispatch) === turn) hubTurns.delete(turn.dispatch);
			})
			.finally(() => {
				delete turn.closing;
			});
		return turn.closing;
	};
	/** The director's side: the worker's turn with an admitted hub turn is over. */
	const userTurnEnded = async (runId: string, end: UserTurnEnd): Promise<void> => {
		const turn = hubTurns.get(end.dispatch);
		if (turn === undefined || turn.runId !== runId || turn.childId !== end.childId) return;
		turn.ended = true;
		runs.noteAttemptTurnEnded({ runId, dispatch: turn.dispatch });
		// A stopped or failed turn publishes nothing (a turn that had yielded has its job in the rows): closed before the
		// director is told the turn is over.
		if (end.quiet) await closeHubTurn(turn);
		// omp publishes a clean turn's answer just after agent_end. The next director context observes deliveries and
		// checks the native job rows before closing it as undelivered; run finalization is the fallback.
	};
	/** The run is over: nothing is admitted for it any more, and what its hub turns left open is finalization's to close. */
	const dropUserTurns = (runId: string): void => {
		unregisterUserTurnDirector(runId);
		droppedUserTurnRun = runId;
		if (userTurnHost?.runId === runId) userTurnHost = undefined;
		for (const [dispatch, turn] of hubTurns) if (turn.runId === runId) hubTurns.delete(dispatch);
	};
	/**
	 * The director's side. A user turn on a worker this run approved meets what a director follow-up meets, in the same
	 * order: the worker's approval record of this run (G2), the spend close (G3), the write reservation (G1) with the wait
	 * for withdrawn authority every placement meets, the reopened record, the reviewer's baseline, the lane's new attempt.
	 * The existing evaluator judges that attempt like any other; the user having asked accepts nothing. Only the session
	 * that owns the live run registers this (G4).
	 * After a write starts, every exit that is not `admitted` withdraws exactly that attempt and drops the dispatch.
	 * If withdrawal cannot be proved, the worker and later placements fail closed.
	 */
	const admitHubTurn = async (host: { runId: string; ctx: ExtensionContext }, request: UserTurnRequest): Promise<UserTurnAdmission> => {
		const { runId, ctx } = host;
		const generation = sessionGeneration;
		const mainId = mainSessionId(ctx);
		// Captured before the first await: the run is this controller's, is not ending, and no start or finish happened since.
		const live = runs.liveCheck(ctx);
		const noRun = { kind: "read-only", reason: USER_TURN_NO_RUN } as const;
		const notApproved: UserTurnAdmission = { kind: "read-only", reason: USER_TURN_NOT_APPROVED };
		const run = getLedgerRun(runId);
		const artifacts = artifactsOf(ctx);
		// Recheck scope and spend on every return from awaited work, not just before the first write.
		const blocked = (): Extract<UserTurnAdmission, { kind: "read-only" | "closed" }> | undefined => {
			if (userTurnHost !== host || generation !== sessionGeneration || mainSessionId(ctx) !== mainId || artifactsOf(ctx) !== artifacts ||
				runs.runId() !== runId || getLedgerRun(runId) !== run || request.signal?.aborted === true) return noRun;
			const spend = spendSendBlock(runId);
			if (spend !== undefined) return { kind: "closed", reason: spend };
			return !live().ok || run?.closing === true ? noRun : undefined;
		};
		if (run === undefined || mainId !== run.sessionId) return noRun;
		let refusal = blocked();
		if (refusal !== undefined) return refusal;
		const lanes = runs.runLanes();
		const config = runs.runConfig(ctx);
		if (lanes === undefined || config === undefined) return noRun;
		const read = await readWorkerAdmission({ agentDir: workerAdmissionAgentDir(), artifactRoot: artifacts, parentId: ctx.agent.id, childId: request.childId })
			.catch(() => undefined);
		refusal = blocked();
		if (refusal !== undefined) return refusal;
		// G2: only this run's own approval of this worker. A record of an earlier run, one a worker withdrew on a pooled thread
		// (`stop`) or one without its approved models never becomes a new grant. A settled turn's record is closed (ended or
		// revoked with its reservation) exactly as a director follow-up finds it, and reopens the same way. A worker Storm
		// stopped, or whose request runs on a model outside this record, never asks (see `admitChildUserTurn`).
		if (read?.kind !== "record" || read.record.runId !== runId || read.record.stop !== undefined || !read.record.approved?.length) return notApproved;
		const record = read.record;
		const workerKey = authorityKey(artifacts, request.childId);
		if (hubReopens.get(workerKey)?.prior.runId === runId) {
			return { kind: "read-only", reason: userTurnReadOnly("이 워커의 앞선 직접 지시에서 연 쓰기 권한을 아직 거두고 있습니다.") };
		}
		const laneName = record.lane;
		const at = laneName === undefined ? {} : { lane: laneName };
		const plan = run.plan;
		const lane = laneName === undefined ? undefined : plan?.lanes.find(candidate => candidate.name === laneName);
		if (laneName !== undefined && lane === undefined) return { kind: "read-only", reason: USER_TURN_NOT_APPROVED, ...at };
		// One line per fact: a line the director has not read yet is not queued a second time.
		const line = userTurnDirectorNotice(laneName, request.childId);
		const counted = (kind: "admitted" | "joined", dispatch?: string): UserTurnAdmission => {
			noteAgentUserTurn(request.childId, run.sessionDir);
			noteRunNotice(runId, line, true);
			return kind === "admitted"
				? { kind, ...at, ...(dispatch === undefined ? {} : { dispatch }) }
				: { kind, ...at };
		};
		// The director hears of a turn of its worker it could not admit too: the turn's answer still reaches it.
		const readOnly = (cause: string): UserTurnAdmission => {
			noteRunNotice(runId, line, true);
			return { kind: "read-only", reason: userTurnReadOnly(cause), ...at };
		};
		// The user wrote into a turn whose attempt is still open: that attempt keeps its authority and reservation.
		if (record.endedAt === undefined && record.revokedAt === undefined) return counted("joined");
		const blockedByJob = runs.jobGate();
		if (blockedByJob !== undefined) return readOnly(blockedByJob);
		const authority = authorityFromAdmission(record);
		const policy = authority.policy;
		const needsWrite = policy.kind === "unknown" || policy.kind === "paths" || (policy.kind === "read" && policy.shell === true);
		if (needsWrite) {
			const writable = await runs.ensureWrite(ctx);
			refusal = blocked();
			if (refusal !== undefined) return refusal;
			if (!writable.ok) return readOnly(writable.reason);
		}
		const readiness = await readinessFor(plan);
		refusal = blocked();
		if (refusal !== undefined) return refusal;
		if (run.plan !== plan) return noRun;
		const agents = listAgents({ runId, scope: run.sessionDir });
		const role = agents.find(agent => agent.id === request.childId)?.role;
		const nativeLimit = liveTaskMaxConcurrency();
		let otherActive = 0;
		if (nativeLimit !== undefined && nativeLimit > 0) {
			const known = new Set(agents.map(agent => agent.id));
			for (const slot of reservedWorkers(runId)) known.add(slot.key);
			otherActive = otherNativeWorkers(ctx, known);
		}
		const gate = lanes.checkFollowUp({
			runId,
			agentId: request.childId,
			agent: request.childName,
			...(role === undefined ? {} : { role }),
			...(lane === undefined ? {} : { lane }),
			policy,
			...(policy.kind === "paths" ? { canonicalFiles: policy.paths } : {}),
			auto: autoOf(ctx)?.enabled === true,
			...(plan === undefined ? {} : { plan }),
			config,
			...(nativeLimit === undefined ? {} : { maxConcurrency: nativeLimit }),
			isolated: config.isolation === "isolated",
			...(readiness === undefined ? {} : { readiness }),
			agents,
			otherActive,
			now: Date.now(),
		});
		// G1: another lane holds the place (or the run cannot order the write now). The turn only reads, and its first refused
		// write says who holds the place, in the gate's own words.
		if (!gate.ok) return readOnly(gate.reason);
		// Once the record write starts, no placement may pass the pending revoke check until the grant commits or its
		// rollback is tracked. This also covers a reservation that disappears while the host aborts the worker.
		const hub = { artifacts, parentId: ctx.agent.id, prior: record };
		const entry = endRevokes.get(runId) ?? { pending: new Set<Promise<void>>(), failed: [] };
		endRevokes.set(runId, entry);
		const staging = Promise.withResolvers<void>();
		let dispatch: string | undefined;
		let attempt: string | undefined;
		let committed = false;
		let reviewerSnapshot: ReviewerBaseline | undefined;
		const forfeited = (): typeof refusal =>
			blocked() ?? (runs.runLanes() === lanes && run.plan === plan && lanes.followUpHeld(gate.token) ? undefined : noRun);
		try {
			const unsettled = await settleEndRevokes(runId);
			refusal = forfeited();
			if (refusal !== undefined) return refusal;
			if (unsettled !== undefined) return readOnly(unsettled);
			const reopened = await reopenChildAdmission({
				ctx, run, artifacts, childId: request.childId, authority,
				// Never rebuild this worker's approved model snapshot from the current team file.
				approved: async () => ({ ok: false as const, reason: USER_TURN_NOT_APPROVED }),
				...(lane === undefined ? {} : { lane }), ...(gate.hold === undefined ? {} : { hold: gate.hold }),
				hub: {
					prior: record,
					blocked: () => forfeited()?.reason ?? (hubReopens.get(workerKey)?.prior.runId === runId ? USER_TURN_NOT_APPROVED : undefined),
					writing: () => {
						hubReopens.set(workerKey, hub);
						entry.pending.add(staging.promise);
					},
				},
			});
			if (reopened.ok) attempt = reopened.record.attempt;
			refusal = forfeited();
			if (refusal !== undefined) return refusal;
			if (!reopened.ok) return readOnly(reopened.reason);
			if (request.childName === approvedReviewer(config)) {
				const key = reviewerBaselineKey(artifacts, request.childId);
				const cwd = childWorkTrees.get(key);
				if (cwd !== undefined) {
					await recordReviewerBaseline(exec, artifacts, request.childId, run, cwd);
					reviewerSnapshot = reviewerBaselines.get(key);
				} else reviewerBaselines.delete(key);
				refusal = forfeited();
				if (refusal !== undefined) return refusal;
			}
			if (lane !== undefined) {
				// Settle an earlier clean end before a new attempt replaces it.
				for (const earlier of hubTurns.values()) {
					if (earlier.childId !== request.childId || earlier.runId !== runId || earlier.ended !== true) continue;
					await closeHubTurn(earlier);
					refusal = forfeited();
					if (refusal !== undefined) return refusal;
				}
				// The user's turn stays bound to the results this worker's spawn was bound to, exactly as a director
				// follow-up is; a process restart with no spawn row keeps the whole lane.
				const bound = inheritedTargetResults(
					runSpawns(runId).findLast(item => item.spawnKey === request.childId && item.outcome !== "blocked"),
					lane,
				);
				const prepared = await attempts.admitFollowUp({
					runId, parentId: ctx.agent.id, spawnKey: request.childId, lane,
					...(bound === undefined ? {} : { targetResults: bound }),
					artifactMode: lane.isolationReason !== undefined || config.isolation === "isolated" ? "isolated" : "shared",
					startedAt: Date.now(),
				});
				if (prepared.ok) dispatch = prepared.dispatch;
				refusal = forfeited();
				if (refusal !== undefined) return refusal;
				if (!prepared.ok) return readOnly(prepared.reason);
			}
			lanes.finishFollowUp(gate.token, true);
			lanes.agentStarted(request.childId);
			admittedChildren.set(`${runId}\u0000${request.childId}`, true);
			if (dispatch !== undefined) hubTurns.set(dispatch, { runId, childId: request.childId, dispatch });
			hubReopens.delete(workerKey);
			committed = true;
			return counted("admitted", dispatch);
		} catch {
			return forfeited() ?? readOnly("쓰기 자리를 여는 중 오류가 나서 열지 않았습니다.");
		} finally {
			try {
				if (!committed && hubReopens.get(workerKey) === hub) {
					const end: EndRevoke = {
						runId, agentId: request.childId, reason: "follow-up-failed", at: Date.now(), hub,
						...at, ...(attempt === undefined ? {} : { attempt }),
					};
					// Register the exact rollback before dropping the staging fence or releasing the token. A failed
					// revoke stays in the run's placement check, and the worker's own tools deny the staged record.
					const revoking = runs.runId() === runId ? trackEndRevoke(end) : revokeEnd(end).then(done => done || revokeEnd(end));
					entry.pending.delete(staging.promise);
					staging.resolve();
					await revoking;
				}
			} finally {
				entry.pending.delete(staging.promise);
				staging.resolve();
				if (!committed) {
					try {
						if (reviewerSnapshot !== undefined) {
							const key = reviewerBaselineKey(artifacts, request.childId);
							if (reviewerBaselines.get(key) === reviewerSnapshot) reviewerBaselines.delete(key);
						}
						if (dispatch !== undefined) await attempts.closeUserTurn({ runId, spawnKey: request.childId, dispatch, how: "withdrawn" });
					} catch {
						// Withdrawal already started. A dispatch cleanup failure cannot change the refusal; finalization
						// closes any dispatch the collector could not remove.
					} finally {
						lanes.finishFollowUp(gate.token, false);
					}
				}
			}
		}
	};
	/** The director's session offers admission for its live run, once per run; later calls only bring the newest context. */
	const offerUserTurns = (ctx: ExtensionContext): void => {
		const runId = runs.runId();
		const run = getLedgerRun(runId);
		if (runId === undefined || runId === droppedUserTurnRun || run === undefined || mainSessionId(ctx) !== run.sessionId) return;
		if (userTurnHost?.runId === runId) {
			userTurnHost.ctx = ctx;
			return;
		}
		if (userTurnHost !== undefined) dropUserTurns(userTurnHost.runId);
		const host = { runId, ctx };
		userTurnHost = host;
		registerUserTurnDirector(runId, { admit: request => admitHubTurn(host, request), ended: end => userTurnEnded(runId, end) });
	};
	/** Whether the worker's own attempt is open: the turn it is in was admitted and may write. A record that cannot be read is "no". */
	const ownAttemptOpen = async (ctx: ExtensionContext): Promise<boolean> => {
		if (hubReopens.has(authorityKey(artifactsOf(ctx), ctx.agent.id))) return false;
		try {
			const read = await withinDeadline(
				readWorkerAdmission({ agentDir: workerAdmissionAgentDir(), artifactRoot: artifactsOf(ctx), parentId: ctx.agent.parentId, childId: ctx.agent.id }),
				CHILD_CHECK_MS,
			);
			return read?.kind === "record" && read.record.endedAt === undefined && read.record.revokedAt === undefined;
		} catch {
			return false;
		}
	};
	/**
	 * G3 for a user turn: after the run's spend closed nothing is admitted or counted, and the director hears nothing.
	 * A prompt that opened the turn on a worker whose attempt is over would start paid work: none of the turn's requests
	 * is sent (`closed`, until the turn ends; never a latch, since the user may raise the budget). A message typed into a
	 * turn that was already running does not cut it: under `block-spawns` a running turn finishes, and under `stop` the
	 * ordinary close ends it. Either way the worker's view shows the reason in the director's own refusal words.
	 */
	const refuseUserTurnForSpend = async (ctx: ExtensionContext, turn: ChildUserTurn, opensTurn: boolean, reason: string): Promise<void> => {
		const joined = !opensTurn || (await ownAttemptOpen(ctx));
		if (turn.ended.signal.aborted) return;
		if (joined) tellWorkerView(ctx, userTurnOverBudget(reason));
		else {
			turn.closed = reason;
			tellWorkerView(ctx, userTurnStopped(reason));
		}
	};
	/** The worker's side: a request whose new input holds a user message asks the director once per message. */
	const admitChildUserTurn = async (ctx: ExtensionContext, messages: readonly unknown[]): Promise<void> => {
		const stamps = userOriginInputs(messages);
		if (stamps.length === 0) return;
		const key = authorityKey(artifactsOf(ctx), ctx.agent.id);
		const newest = Math.max(...stamps);
		const seen = userTurns.get(key);
		if (seen !== undefined && newest <= seen.last) return;
		// Claim before awaiting: a retry asks nothing twice. The same state belongs to every request of this turn.
		const turn: ChildUserTurn = seen ?? { last: newest, ended: new AbortController() };
		turn.last = newest;
		if (seen === undefined) userTurns.set(key, turn);
		// The same decision the request hook acts on, asked first: a turn Storm is about to stop is not the user's attempt.
		// Nothing is reopened or counted for it and the director reads no line; the worker's view gets the stop's reason.
		const found = await childRequestCheck(ctx);
		if (turn.ended.signal.aborted) return;
		// Ordinary native work is not Storm's business.
		if (found.kind === "unmanaged") return;
		if (found.spend.kind === "closed") return refuseUserTurnForSpend(ctx, turn, seen === undefined, `${SPEND_TAG} ${SPEND_SEND_REASON}`);
		if (found.kind === "spend" || found.kind === "stopped" || found.kind === "detached") {
			// A child of the live run with no record of it at all is told so in the user's terms; every other stop says its own sentence.
			tellWorkerView(ctx, found.kind === "detached" && found.binding.kind !== "bound" ? USER_TURN_UNCHECKED : userTurnStopped(found.notice));
			return;
		}
		if (found.kind === "refused") {
			const { decided } = found;
			if (decided.reason === "model" || decided.reason === "effort") {
				// The request hook tells the view itself the first time it meets this attempt on this value and is silent after
				// (a retried request is not told twice): a new prompt on the same value gets the reason here. A standing stop
				// alone refuses nothing; this request's own model decided.
				if (modelStops.get(key) === found.fingerprint) tellWorkerView(ctx, modelStopUserNotice({ reason: decided.reason, observed: decided.observed }, found.role));
			} else {
				tellWorkerView(ctx, decided.reason === "unchecked" ? USER_TURN_UNCHECKED : userTurnStopped(modelMismatchNotice(found.agent, decided, found.role)));
			}
			return;
		}
		// The request will be sent. Without the run in memory the worker's own record says whose it is.
		const runId = found.ledger?.runId ?? (found.binding?.kind === "bound" ? found.binding.runId : undefined);
		const asking = new AbortController();
		let outcome = await withinDeadline(admitUserTurn(runId, {
			childId: ctx.agent.id, childName: ctx.agent.name, signal: AbortSignal.any([asking.signal, turn.ended.signal]),
		}), CHILD_CHECK_MS);
		if (outcome === undefined) {
			// The director's side is still deciding. It reads this after each of its awaits and takes back what it opened.
			asking.abort();
			outcome = { kind: "read-only", reason: USER_TURN_LATE };
		}
		if (outcome.kind === "admitted" && outcome.dispatch !== undefined && runId !== undefined) {
			if (turn.ended.signal.aborted) await endUserTurn(runId, { childId: ctx.agent.id, dispatch: outcome.dispatch, quiet: true });
			else turn.admitted = { runId, dispatch: outcome.dispatch };
		}
		if (turn.ended.signal.aborted) return;
		if (outcome.kind === "admitted" || outcome.kind === "joined") delete turn.readOnly;
		if (outcome.kind === "closed") return refuseUserTurnForSpend(ctx, turn, seen === undefined, outcome.reason);
		if (outcome.kind !== "read-only" || turn.last !== newest) return;
		turn.readOnly = outcome.reason;
		tellWorkerView(ctx, outcome.reason);
	};
	/** The first refused tool call of a read-only user turn says why the turn is read-only, then the refusal itself. */
	const withUserTurnReason = (ctx: ExtensionContext, verdict: ToolCallEventResult): ToolCallEventResult => {
		const turn = userTurns.get(authorityKey(artifactsOf(ctx), ctx.agent.id));
		const reason = turn?.readOnly;
		if (turn === undefined || reason === undefined) return verdict;
		delete turn.readOnly;
		return { ...verdict, reason: verdict.reason === undefined ? reason : `${reason}\n${verdict.reason}` };
	};

	// A refused `task` call is not blocked: a block ends the call with `details: {}`, which omp's task view cannot draw
	// (see task-refusal.ts). The call runs into omp's own rejection of a stale field and `tool_result` swaps in Storm's
	// reason. Every other tool keeps the plain block: its view draws that result.
	pi.on("tool_call", async (event, ctx) => {
		if (managedChild !== undefined && ctx.agent.kind === "sub") return undefined; // Guard the final args after revisions.
		if (ctx.agent.kind === "main") offerUserTurns(ctx);
		let finalizeTask: TaskReplyCheck | undefined;
		let verdict: ToolCallEventResult | undefined;
		verdict = await guardToolCall(event, ctx, check => { finalizeTask = check; });
		if (ctx.agent.kind === "sub" && verdict?.block === true) verdict = withUserTurnReason(ctx, verdict);
		// The director's path edit made that wait before its commit (it must be the last step), and nothing may wait after it.
		const committed = ctx.agent.kind === "main" && typeof event.toolCallId === "string" && committedHere.delete(event.toolCallId);
		if (committed) return verdict;
		// A call that may start a writer (everything but a read) answers only after the authority of any worker whose place
		// this call's placement took has really been withdrawn (R-final N4), and fails closed when it could not be.
		if (verdict?.block !== true && ctx.agent.kind === "main" && !readOnlyTool(event.toolName)) {
			const runId = runs.runId();
			const unsettled = runId === undefined ? undefined : await settleEndRevokes(runId);
			if (unsettled !== undefined) verdict = { block: true, reason: unsettled };
		}
		const finalized = finalizeTask?.(verdict);
		if (finalizeTask !== undefined) verdict = finalized instanceof Promise ? await finalized : finalized;
		if (verdict?.block === true && ctx.agent.kind === "main" && typeof event.toolCallId === "string" && directorFileChange(event.toolName, event.input) !== undefined) {
			// The host still reports a start for a blocked call. It was judged and refused, not rewritten by another
			// extension, so its start must not hold the whole tree or claim a rewrite. Kept until that start or the turn
			// end, never evicted into the state of a call that was let through (RF4-6).
			refusedDirectorCalls.add(event.toolCallId);
		}
		if (verdict?.block !== true || event.toolName !== "task" || typeof event.toolCallId !== "string") return verdict;
		const reason = verdict.reason ?? "";
		refusedCalls.remember(event.toolCallId, reason);
		return { input: refusedTaskInput(event.input, reason) };
	});

	/**
	 * The settled run an active run explicitly named as its continuation or follow-up source, as its bounded handoff.
	 * Only this run's own reference counts, read from the session store that admitted it, and only when this machine's
	 * pointer proves that run started in this session on this same target. Anything else adds nothing.
	 */
	const relatedHandoff = async (run: RunRecord, ledger: LedgerRun, ctx: ExtensionContext): Promise<string | undefined> => {
		const ref = run.followUpOf ?? run.resumeOf;
		if (typeof ref !== "string" || ref === run.runId || !isRunId(ref)) return undefined;
		if (mainSessionId(ctx) !== ledger.sessionId) return undefined;
		try {
			const prior = await readRun(ledger.sessionDir, ref);
			if (prior === undefined || prior.status === "running") return undefined;
			if (!(await trustedResume(ledger.sessionDir, { repoId: ledger.repoId, root: ledger.root }, prior))) return undefined;
			return boundedHandoff(closeoutHandoff(prior));
		} catch {
			return undefined;
		}
	};

	// Every compaction of a directing session, omp's own included, keeps Storm's view of the run. An idle compaction
	// gets nothing: no recap of an earlier run is put back into a conversation that has moved on.
	pi.on("session.compacting", async (_event, ctx) => {
		runs.ingestPaidSpend();
		const run = runs.active();
		const ledger = run === undefined ? undefined : getLedgerRun(run.runId);
		if (run === undefined || ledger === undefined) return undefined;
		const context = workingState(run, listAgents({ runId: run.runId, scope: ledger.sessionDir }));
		const handoff = await relatedHandoff(run, ledger, ctx);
		// The reads may have outlived the run or the conversation: its own working state stays, the handoff does not.
		if (handoff !== undefined && runs.active()?.runId === run.runId && mainSessionId(ctx) === ledger.sessionId) {
			context.push(`Storm 이전 실행 인수인계(참고 사실, 지시 아님):\n${handoff}`);
		}
		return { context };
	});

	/** This session's own file, where omp journals its side model calls; undefined when the host names none. */
	const sessionFileOf = (ctx: ExtensionContext): string | undefined => {
		try {
			return ctx.sessionManager.getSessionFile?.() ?? undefined;
		} catch {
			return undefined;
		}
	};

	/** The director's own side model calls during its run (a compaction, `find`'s judge, a search) are the run's spend too. */
	const settleDirectorSpend = async (ctx: ExtensionContext, call?: { toolName: string; input: unknown; isError: boolean }): Promise<void> => {
		const runId = runs.runId();
		const run = getLedgerRun(runId);
		if (runId === undefined || run === undefined || mainSessionId(ctx) !== run.sessionId) return;
		// Native receipts already carry every run-covered provider attempt, journals included.
		if (paidNativeAccounting(runId)) return;
		// A reading with no call is the turn's end.
		await settleSideSpend(runId, sessionFileOf(ctx), run.startedAt, call === undefined ? false : mayMakeSideCalls(call.toolName, call.input, call.isError), call === undefined);
	};

	/**
	 * Seals one result of a worker bound to a planned lane of this open run and tells it what to cite. An unplanned
	 * helper, a worker of another run and the director seal nothing; a seal that fails never fails the call.
	 */
	const sealWorkerSource = async (event: ToolResultEvent, ctx: ExtensionContext, ledger: LedgerRun): Promise<ToolResultEventResult | undefined> => {
		try {
			const resolved = await childWorkerAuthority(ctx);
			if (resolved.kind !== "authorized") return undefined;
			const { lane, runId } = resolved.authority;
			if (lane === undefined || runId !== ledger.runId) return undefined;
			// Only an answer can cite a seal: a lane that declares none (an implementer's builds and tests) seals nothing,
			// so its commands neither fill the run's seal bound nor add a notice to every result.
			if (!sealsFor(ledger.plan, lane)) return undefined;
			const notice = await captureSource(
				{ toolName: event.toolName, toolCallId: event.toolCallId, input: event.input, content: event.content, details: event.details, isError: event.isError },
				{ sessionDir: ledger.sessionDir, runId: ledger.runId, lane, agentId: ctx.agent.id },
				{
					artifactPath: id => ctx.sessionManager.getArtifactPath(id),
					firstFullNotice: target => {
						const key = `${target.runId}\0${target.agentId}`;
						if (sealFullTold.has(key)) return false;
						sealFullTold.add(key);
						return true;
					},
				},
			);
			return notice === undefined ? undefined : { additionalContext: notice };
		} catch {
			return undefined;
		}
	};
	const onToolResult = async (event: ToolResultEvent, ctx: ExtensionContext): Promise<ToolResultEventResult | undefined> => {
		runs.ingestPaidSpend();
		// A call Storm refused ran into omp's own rejection (task-refusal.ts): its result becomes Storm's reason. The call
		// spawned nothing and was never admitted, so only what its call id reserved is freed; no delivery is observed.
		const refusal = event.toolName === "task" ? refusedCalls.take(event.toolCallId) : undefined;
		if (refusal !== undefined) {
			if (!event.isError) {
				// The host ran a call Storm refused: omp stopped rejecting the marker. Its real result stays, and the user is told.
				if (ctx.hasUI) ctx.ui.notify(REFUSAL_NOT_HELD, "error");
				return undefined;
			}
			const runId = ctx.agent.kind === "main" ? runs.runId() : undefined;
			if (runId !== undefined) releaseFailedCall(runId, event.toolCallId, taskHandles(event.input));
			return refusedTaskResult(refusal);
		}
		if (ctx.agent.kind === "sub") {
			// The parent admitted this id before the spawn returned: no cwd or repo match is trusted here, and an
			// unbound child writes nothing into any ledger.
			const ledger = childLedger(ctx);
			if (ledger === undefined) return undefined;
			noteAgentRun(ctx.agent.id, ledger.runId, ledger.sessionDir);
			// Model calls a tool makes outside the session's main loop (an eval cell's `completion()`, `find`'s judge, a search, an
			// edit's repair) reach no hook: omp journals them in this agent's own session file. Read them back into the run's total
			// after every call (only what was appended is parsed); a call that may have made one marks the total a floor until its
			// entry is found, and so does a file that cannot be read. Native receipts already carry these attempts.
			if (!paidNativeAccounting(ledger.runId)) {
				await settleSideSpend(ledger.runId, sessionFileOf(ctx), ledger.startedAt, mayMakeSideCalls(event.toolName, event.input, event.isError));
			}
			touchRun(ledger.runId);
			// A reviewer's structured verdict arrives through its `yield`; it lands on the ledger entry and from there in the run record.
			const now = Date.now();
			if (event.toolName === "yield" && !event.isError) {
				noteAgentReview(ctx.agent.id, event.input, now, ledger.sessionDir);
				// Await the bounded snapshot before the turn can settle: the gate never reads a tree this verdict forgot.
				const staged = hubReopens.get(authorityKey(artifactsOf(ctx), ctx.agent.id));
				if (verdictOf(event.input) !== undefined && staged?.prior.runId !== ledger.runId) await bindReviewerVerdict(exec, ctx, ledger, now);
			}
			// The review gate reads what the team changed; a file-changing call that failed changed nothing.
			if (!event.isError && directorFileChange(event.toolName, event.input) !== undefined) noteAgentChange(ctx.agent.id, now, ledger.sessionDir);
			// What a planned worker saw from outside the tree is sealed for its answer to cite (pre-plan exploration §4).
			if (maySeal(event)) return sealWorkerSource(event, ctx, ledger);
			return undefined;
		}
		const runId = runs.runId();
		if (!runId) return undefined;
		await settleDirectorSpend(ctx, { toolName: event.toolName, input: event.input, isError: event.isError });
		// A failed delivery frees what its call id reserved (the task's named handles too: the echoed input can lag the
		// placement). A delivered call only forgets its follow-up slot bookkeeping; the reused slot stays with the worker.
		const followDispatch = followDispatches.get(`${runId}\0${event.toolCallId}`);
		followDispatches.delete(`${runId}\0${event.toolCallId}`);
		const wakingAgent = followWakeCalls.get(`${runId}\0${event.toolCallId}`);
		followWakeCalls.delete(`${runId}\0${event.toolCallId}`);
		if (event.isError && wakingAgent !== undefined) runs.discardWakingFollowUp(runId, wakingAgent);
		if (event.isError && followDispatch !== undefined) {
			// The write that opened a follow-up dispatch failed: the worker was never asked, so nothing will settle it.
			await attempts.abandonFollowUp({ runId, spawnKey: followDispatch, toolCallId: event.toolCallId });
		}
		if (event.isError) {
			releaseFailedCall(runId, event.toolCallId, event.toolName === "task" ? taskHandles(event.input) : []);
		} else {
			followCapacityCalls.delete(`${runId}\0${event.toolCallId}`);
		}
		// The sync task envelope is read before the isError return: a failed call still carries host results, and a
		// missing item must stay an unmet requirement instead of disappearing.
		if (event.toolName === "task") {
			const observedAt = Date.now();
			await attempts.observeTaskResult({
				runId,
				parentId: ctx.agent.id,
				toolCallId: event.toolCallId,
				details: event.details,
				content: event.content,
				observedAt,
			});
		}
		// A native `wait` consumes completed background jobs, so its terminal task rows are deliveries even though no
		// `async-result` message follows. The collector accepts only exact admitted rows with a real deliverable.
		if (event.toolName === "wait") {
			const observedAt = Date.now();
			await attempts.observeWaitResult({
				runId,
				parentId: ctx.agent.id,
				details: event.details,
				observedAt,
				jobs: jobsForRun(ctx, runId),
			});
		}
		if (event.isError) return undefined;
		if (event.toolName === "read") {
			// What the director's read returned, and whether a subagent of the run had read that file too.
			const read = directorRead({ runId, path: pathOf(event.input), cwd: ctx.cwd });
			const chars = event.content.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0);
			if (read) runs.noteRead(chars, read.indexed);
			return undefined;
		}
		// Normal deliveries count as follow-ups. A quiet write can still wake the child, but owes no result.
		const progress = followUpProgress(event.toolName, event.input);
		// A note sent to a worker the list showed running kept that worker's place until this receipt: only a note that woke a
		// turn (or revived the worker) leaves it held for the turn's start (R-final N4). A receipt that cannot be read is read
		// as folded into the open turn, as a note to a running worker always was.
		if (progress) runs.runLanes()?.noteDelivered(event.toolCallId, !deliveryWokeTurn(event.details));
		const target = progress && !event.isError ? followUpTarget(event.toolName, event.input)
			: deliveredFollowUp(event.toolName, event.input, event.isError);
		const targetRun = getLedgerRun(runId);
		const agentsNow = targetRun === undefined ? [] : listAgents({ scope: targetRun.sessionDir });
		// The same address reading as the send (A1-5, 3.3): an agent id, a lane name, or a result id names its worker.
		const agent = target === undefined || targetRun === undefined
			? undefined
			: followUpWorker(agentsNow, runId, target, targetRun.plan);
		if (!agent || targetRun === undefined) return undefined;
		bindLedgerChild(runId, agent.id, agent.parentId ?? ctx.agent.id, artifactsOf(ctx));
		if (progress) return undefined;
		// The follow-up is this run's: the worker joins it first, so the per-run counters it resets never take this one away.
		noteAgentRun(agent.id, runId, targetRun.sessionDir);
		noteAgentFollowUp(agent.id, targetRun.sessionDir);
		// Only a message that started a turn makes the delivery Storm asked for: the receipt says so, and where it cannot be read the
		// recipient's state when the message went out does (an idle worker is woken; a running one has the message folded in).
		const outcome = deliveryOutcome(event.details);
		const woke = outcome === undefined ? wakingAgent !== undefined : outcome !== "injected";
		// The expectation was recorded when the message was sent, so an answer that arrived before this receipt keeps
		// it. A receipt that proves the message joined an open turn withdraws an unused one (B8).
		if (woke && wakingAgent === undefined) runs.noteWakingFollowUp(runId, agent.id);
		if (!woke && wakingAgent !== undefined) runs.discardWakingFollowUp(runId, agent.id);
		// The follow-up's next async job is already in this parent session's own snapshot. Its exact id (not a guessed
		// name) is what lets the first delivery bind to this turn instead of looking stale.
		attempts.bindFollowUpJobs({ runId, spawnKey: agent.id, jobs: jobsForRun(ctx, runId) });
		return undefined;
	};

	// What a delivery changed in the ledger reaches the director in the place it reads the delivery. A result that
	// comes back from `wait` (or a sync `task`) is read in this call's own result: omp appends `additionalContext` after
	// it as a developer message in the history. A result that is pushed has no call to ride on; it is read through the
	// `context` hook below. The notice is taken once, so whichever of the two comes first carries it and the other
	// finds nothing. Storm starts nothing because of it.
	// The same place carries two more facts about the call itself: a start ahead of a prerequisite (read before the
	// inner handler, whose failure path drops it) and, for a message to a worker whose records Storm has cleaned and that
	// omp failed to deliver, why it failed and where the result still is. omp adds `additionalContext` to any tool's result.
	pi.on("tool_result", async (event, ctx) => {
		// Where this run's searches went: the provider and model omp reports, counted for the status (not a team model).
		if (event.toolName === "web_search" && !event.isError) {
			try {
				const searchRun = ctx.agent.kind === "main" ? runs.runId() : childLedger(ctx)?.runId;
				if (searchRun !== undefined) noteWebSearch(searchRun, webSearchLabel(event.details));
			} catch {
				// A count is a disclosure; it never fails the call.
			}
		}
		// The host's result of a director path edit: after a switch of conversation this is the one sign that the call ended (it
		// comes with an aborted call's error too). Noted before anything awaits.
		if (ctx.agent.kind === "main") {
			const hold = typeof event.toolCallId === "string" ? directorHolds.get(event.toolCallId) : undefined;
			if (hold !== undefined) hold.resulted = true;
			if (event.toolName === "task" || event.toolName === "wait") {
				const owner = captureOwner(ctx);
				if (owner !== undefined) {
					const { director, capture } = owner;
					const observedAt = Date.now();
					try {
						if (event.toolName === "task") {
							const details = event.details;
							if (isRecord(details) && Array.isArray(details.results) && details.results.length > 0) {
								const results = details.results as Parameters<IntegrationCapturePort["observeSync"]>[0]["results"];
								capture.observeSync({ director, toolCallId: event.toolCallId, results, observedAt });
							}
							capture.observeAsync({ director, carrier: "ack", toolCallId: event.toolCallId, details, observedAt });
						} else capture.observeAsync({ director, carrier: "wait", details: event.details, observedAt });
					} catch {
						// Consumption of a native result must survive a capture failure.
					}
				}
			}
		}
		const runId = ctx.agent.kind === "main" ? runs.runId() : undefined;
		// The exact native conversation and proof identities this call belongs to, captured before any await.
		const deliveryNativeId = runId === undefined ? undefined : mainSessionId(ctx);
		if (ctx.agent.kind === "main" && typeof event.toolCallId === "string" && event.toolName === "write") {
			const proposal = wakeProposals.get(event.toolCallId);
			wakeProposals.delete(event.toolCallId);
			const grant = proposal?.issued;
			if (grant !== undefined && event.isError && grant.endedToken === undefined) {
				const { admission } = grant;
				await revokeWorkerAdmissions(workerAdmissionAgentDir(), { key: admission.workerAdmission.key, attempt: grant.attempt })
					.catch(() => undefined);
			}
		}
		const deliveryOwnersNow = runId === undefined ? [] : deliveryOwners(ctx);
		// A follow-up that carried a result contract was delivered: its worker has now been sent it.
		if (runId !== undefined && typeof event.toolCallId === "string") {
			const pendingKey = `${runId}\0${event.toolCallId}`;
			const pending = contractDigests.pending.get(pendingKey);
			if (pending !== undefined) {
				contractDigests.pending.delete(pendingKey);
				if (!event.isError) contractDigests.sent.set(pending.key, pending.digest);
			}
		}
		const noteKey = runId !== undefined && typeof event.toolCallId === "string" ? `${runId}\0${event.toolCallId}` : undefined;
		const started = noteKey === undefined ? undefined : startNotes.get(noteKey);
		if (noteKey !== undefined) startNotes.delete(noteKey);
		const result = await onToolResult(event, ctx);
		if (ctx.agent.kind !== "main") return result;
		// The typed acknowledgement and terminal wait row are the only carriers that can later confirm a push for this
		// exact run. Indexed after the collector saw the call, so neither observation can change what it settles.
		if (runId !== undefined && typeof event.toolCallId === "string" && (event.toolName === "task" || event.toolName === "wait")) {
			const lanes = exactDeliveryScope(runId, deliveryNativeId, ctx);
			if (lanes !== undefined) {
				const placement = (agentId: string) => lanes.deliveryPlacement(agentId);
				if (event.toolName === "task") {
					directorDeliveries.observeTaskAck({
						runId,
						owners: deliveryOwnersNow,
						toolCallId: event.toolCallId,
						details: event.details,
						placement,
					});
				} else {
					directorDeliveries.observeWait({ runId, owners: deliveryOwnersNow, details: event.details, placement });
				}
			}
		}
		const parts: string[] = [];
		if (started !== undefined && !event.isError) parts.push(...started);
		if (event.isError && runId !== undefined) {
			const targetRun = getLedgerRun(runId);
			const cleaned = targetRun === undefined ? undefined : followUpFailureNote(event.toolName, event.input, listAgents({ scope: targetRun.sessionDir }));
			if (cleaned !== undefined) parts.push(cleaned);
		}
		if (event.toolName === "wait" || event.toolName === "task") {
			if (runId !== undefined) await adoptChildStops(ctx, runId);
			const notice = await runs.noticesForDirector();
			if (notice !== undefined) parts.push(notice);
		}
		return parts.length === 0 ? result : { ...result, additionalContext: parts.join("\n") };
	});

	pi.on("context", async (event, ctx) => {
		// A pushed delivery is read here, on the director's next request. omp builds that request without waiting for
		// Storm's evaluation of the delivery, so a delivery still being evaluated is waited for, but never for long: a
		// slow evaluation only means the notice comes with the request after. Only the director's requests: a child's
		// request must neither read nor take the director's notice.
		if (ctx.agent.kind !== "main") {
			// A worker's request: a user message among its new input is a turn the user started in the hub (I2).
			if (ctx.agent.kind === "sub" && managedChild === undefined) await admitChildUserTurn(ctx, event.messages);
			return undefined;
		}
		offerUserTurns(ctx);
		const runId = runs.runId();
		// What this request carries and what it must carry: the attachment is chosen once per turn and is then the same
		// text on every request of it. Read before the no-run return, because a closed run's facts arrive this way too.
		const seen = runId === undefined ? undefined : findFacts(event.messages, runId);
		const facts = runs.factsForDirector(seen);
		const factsMessage = facts === undefined
			? undefined
			: { role: "developer" as const, content: [{ type: "text" as const, text: facts }], attribution: "agent" as const, timestamp: Date.now() };
		// The turn's first request decides whether a hidden round this run sent actually reached it; a request that does
		// not carry it makes the turn the user's, not the round's (6.5절).
		if (roundCheckDue) {
			roundCheckDue = false;
			if (runId !== undefined) runs.roundSeen(findStormRound(event.messages, runId));
		}
		if (runId === undefined) {
			directorDeliveries.reset();
			if (captureOwner(ctx) === undefined) return factsMessage === undefined ? undefined : { messages: [...event.messages, factsMessage] };
		} else directorDeliveries.beginRun(runId);
		// The deliveries this request carries: the `async-result` messages after the director's last turn.
		const arrived: Promise<void>[] = [];
		for (let at = event.messages.length - 1; at >= 0; at--) {
			const message = event.messages[at];
			if (message === undefined || message.role === "assistant") break;
			capturePush(ctx, message);
			if (runId !== undefined && isPushedDelivery(message) && typeof message.timestamp === "number") {
				arrived.push(observeDelivery(ctx, runId, message));
			}
		}
		if (runId === undefined) return factsMessage === undefined ? undefined : { messages: [...event.messages, factsMessage] };
		if (arrived.length > 0) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const limit = new Promise<void>(resolve => {
				timer = setTimeout(resolve, timings.noticeWaitMs);
				timer.unref?.();
			});
			await Promise.race([Promise.allSettled(arrived), limit]);
			clearTimeout(timer);
		}
		for (const turn of hubTurns.values()) {
			if (turn.runId === runId && turn.ended === true) await closeHubTurn(turn);
		}
		await adoptChildStops(ctx, runId);
		const notice = await runs.noticesForDirector();
		const noticeMessage = notice === undefined
			? undefined
			: { role: "developer" as const, content: [{ type: "text" as const, text: notice }], attribution: "agent" as const, timestamp: Date.now() };
		// The projection runs on the original request, after every delivery was observed and evaluated. A message it
		// cannot confirm stays the exact source object; only a confirmed delivery is replaced by the bounded summary.
		const projected = projectDirectorMessages(ctx, runId, event.messages);
		// Append-only: neither the attachment nor the notice patches a message the request already carries.
		const tail = [...(noticeMessage === undefined ? [] : [noticeMessage]), ...(factsMessage === undefined ? [] : [factsMessage])];
		if (projected === undefined) return tail.length === 0 ? undefined : { messages: [...event.messages, ...tail] };
		return { messages: tail.length === 0 ? projected : [...projected, ...tail] };
	});

	pi.on("agent_start", (_event, ctx) => {
		// Every child turn, including a settled agent resumed by a follow-up (which has no before_agent_start).
		if (ctx.agent.kind === "sub") noteChildTurnStart(ctx);
		// A loop that starts with no prompt of its own (background results woke the paused director) is the paused
		// request's continuation: it no longer counts as paused, so a steer inside it cannot replace the request.
		else {
			roundCheckDue = true;
			const woken = autoOf(ctx);
			if (woken !== undefined) {
				woken.paused = false;
				// A turn is open: a prompt inside it is a steer of Storm's own turn (hidden round, facts turn, round),
				// never a new user request (4.11절 2번).
				woken.turnLive = true;
			}
		}
		runs.onAgentStart();
	});

	pi.on("agent_end", async (event, ctx) => {
		runs.ingestPaidSpend();
		rememberMainAgent(ctx);
		if (ctx.agent.kind === "sub") {
			if (managedChild !== undefined) return; // Native managed end owns release, not an extension lifecycle hint.
			const ledger = childLedger(ctx);
			const settled = !(event.willContinue || event.awaitingAsyncWork);
			// I2: what a user turn held belongs to that turn only (its read-only reason, the spend mark, and the message already
			// asked about: continuing after an interrupt replays the same message, and that is a new turn to ask about).
			const childKey = authorityKey(artifactsOf(ctx), ctx.agent.id);
			const userTurn = settled ? userTurns.get(childKey) : undefined;
			if (settled) {
				userTurns.delete(childKey);
				userTurn?.ended.abort();
			}
			if (userTurn?.admitted !== undefined) {
				const { runId, dispatch } = userTurn.admitted;
				await withinDeadline(endUserTurn(runId, { childId: ctx.agent.id, dispatch, quiet: endedWithoutAnswer(event.messages ?? []) }), CHILD_CHECK_MS);
			}
			// An unbound child has no owned run: writing an unscoped ledger entry is refused. Its persisted admission
			// (worker-homed child) is still closed below.
			if (ledger !== undefined) {
				noteAgentRun(ctx.agent.id, ledger.runId, ledger.sessionDir);
				const failed = settled
					? terminalWorkFailed(event.messages) ??
						listAgents({ scope: ledger.sessionDir }).find(agent => agent.id === ctx.agent.id)?.lastWorkFailed
					: undefined;
				noteAgentEnd({
					id: ctx.agent.id,
					now: Date.now(),
					settled,
					...(settled && failed !== undefined ? { failed } : {}),
					scope: ledger.sessionDir,
				});
				// What the turn's side model calls cost (its last tool call's own entry may be the newest line of its file).
				if (!paidNativeAccounting(ledger.runId)) {
					await settleSideSpend(ledger.runId, sessionFileOf(ctx), ledger.startedAt, false, true);
				}
				// After the ledger says settled: the run's phase reads it, so touching the run before the update would
				// leave the last worker or reviewer looking active until another event.
				touchRun(ledger.runId);
				// A child session's own controller has no run; the run id reaches the supervising controller's wait
				// recheck through this module function (WP6b, 4.5절).
				noteWorkerEnd(ledger.runId);
				// I4: Storm aborts and a hub stop share the same interrupt label. Only the user's interrupt counts.
				if (settled && isUserStop(event.messages ?? [], stoppedChildren.has(childKey) || modelStops.has(childKey) || userTurn?.closed !== undefined)) {
					noteAgentUserStop(ctx.agent.id, ledger.sessionDir);
					const lane = agentAuthorities.get(childKey)?.lane ??
						runSpawns(ledger.runId).findLast(spawn => spawn.spawnKey === ctx.agent.id && spawn.outcome !== "blocked")?.lane;
					noteRunNotice(ledger.runId, userStopDirectorNotice(lane, ctx.agent.id));
				}
			}
			// A settled turn is over: the lane's shared-write reservation ends with it, not when the next spawn asks.
			// The persisted authority is closed for this attempt as well; a follow-up reopens it before delivery.
			if (settled) {
				runs.runLanes()?.releaseAgent(ctx.agent.id);
				// A child session has no RunController of its own: its own lanes hold nothing. The run's lanes, when they are on
				// this thread, hear the settled turn through the run id; on another thread the director side reads the agent list.
				// The place is freed only once the host has also finished what it does for the worker (its parent's call).
				if (ledger !== undefined) noteLaneAgentEnd(ledger.runId, ctx.agent.id);
				// Release the run's shared slot here so a reused worker never keeps its slot after its turn.
				if (ledger !== undefined) releaseWorkerSlot(ledger.runId, ctx.agent.id);
				await closeChildWorkerAdmission(ctx);
			}
			return;
		}
		const eventSessionId = mainSessionId(ctx);
		const auto = !event.willContinue && !event.awaitingAsyncWork && eventSessionId !== undefined ? autos.get(eventSessionId) : undefined;
		// Clear the ending request before yielding; a detached old handler must never clear a newer prompt's task.
		if (auto !== undefined) {
			resetAutoRequest(auto);
			auto.paused = false;
		}
		await settleDirectorSpend(ctx);
		// Paused on async subagents: the moment to shed context before their results arrive. Both manual and automatic
		// runs use the same background handoff, so the recorded ledger is identical.
		if (event.awaitingAsyncWork) {
			// The user's request stays through the pause: background results wake this same loop, and that is the request's
			// own continuation. A prompt typed meanwhile replaces it (`paused`, above).
			const pausedAuto = eventSessionId !== undefined ? autos.get(eventSessionId) : undefined;
			if (pausedAuto !== undefined) pausedAuto.paused = true;
			runs.startCheckpoint();
		}
		// Ends the run when the session settles; a queued run starts detached from this handler.
		const settlement = runs.onAgentEnd(event, ctx);
		if (auto !== undefined && !event.awaitingAsyncWork) auto.settling = settlement;
		try {
			await settlement;
		} finally {
			if (auto?.settling === settlement) delete auto.settling;
		}
		if (!event.willContinue && !event.awaitingAsyncWork) {
			// A plugin update installed meanwhile shows up on the status line without waiting for /storm.
			await syncSession(ctx).catch(() => undefined);
		}
	});

	// omp itself left a model after provider errors: its provider goes behind the approved fallbacks for a while.
	pi.on("retry_fallback_applied", async (event, ctx) => {
		const state = await stateForEvent(ctx);
		if (state === undefined || state.config.status === "missing") return;
		const mark = fallbackQuotaMark(event.from, Date.now());
		if (mark) await addQuotaMark(state.sessionDir, mark);
		if (ctx.hasUI) ctx.ui.notify(quotaNotice(event.from, event.to, mark?.provider), "warning");
	});

	// One disabled credential need not mean the provider is out (other accounts may remain): notice only.
	pi.on("credential_disabled", async (event, ctx) => {
		if (!ctx.hasUI) return;
		const state = await stateForEvent(ctx);
		if (state === undefined || state.config.status === "missing") return;
		ctx.ui.notify(credentialNotice(event.provider), "warning");
	});

	/** The closure's in-memory view of one conversation is dropped at every identity boundary. */
	const forgetConversation = (ctx: ExtensionContext): void => {
		const id = mainSessionId(ctx);
		if (id !== undefined) {
			autos.delete(id);
			decisions.forget(id);
		}
		stateCache.clear();
		attempts.stop();
		directorDeliveries.reset();
		followDispatches.clear();
		followWakeCalls.clear();
		startNotes.clear();
		// What a worker of the old conversation was sent is not known to the next: unknown means a follow-up sends it again.
		contractDigests.placed.clear();
		contractDigests.sent.clear();
		contractDigests.pending.clear();
		liveStatus.beginSession();
		openWaits.clear();
		refusedCalls.clear();
		messageDirectorCalls = new Set();
		revisableDirectorCalls.clear();
		refusedDirectorCalls.clear();
	};
	/**
	 * Every host transition that replaces the conversation (new, resume, fork, branch, context clear) shares this:
	 * delayed work from the old identity is invalidated first, its run ends, and only then is the new identity read.
	 * `carry`: only a new, resumed, forked or branched conversation takes this repository's team; a context clear keeps
	 * the team the session already has, as the design's two ways in say (4.3절).
	 */
	const conversationChanged = async (ctx: ExtensionContext, carry: boolean): Promise<void> => {
		if (ctx.agent.kind !== "main") {
			if (managedChild === undefined) await detachHubTurn(ctx);
			// A child's own session change ends the turn's admitted authority; the next follow-up reopens a new attempt.
			agentAuthorities.delete(authorityKey(artifactsOf(ctx), ctx.agent.id));
			await closeChildWorkerAdmission(ctx);
			return;
		}
		sessionGeneration++;
		// The host reports the switch after it awaited the old loop's abort and delivers nothing more of that loop: no `turn_end`, no
		// `tool_execution_end`. So the director's path edits of the old conversation end here when nothing can still be writing for
		// them: a call that never started (omp aborted the batch before it ran, and a hook still pending never executes) and one
		// whose result was seen (it ended, aborted or not). Any other is kept, failing closed: the run then cannot finish and says
		// which call it waits for (`DIRECTOR_DRAIN_WARNING`). Residual, stated: a commit still in flight when the host reports
		// the old loop aborted (omp gives an extension no receipt for it after an abort).
		releaseDirectorHolds([...directorHolds].filter(([, hold]) => !hold.started || hold.resulted).map(([id]) => id));
		forgetConversation(ctx);
		if (userTurnHost !== undefined) dropUserTurns(userTurnHost.runId);
		const active = getLedgerRun(runs.runId());
		if (active !== undefined) await revokeWorkerAdmissionsFor({ runId: active.runId });
		await runs.finish("shutdown", ctx);
		if (active !== undefined) {
			clearWorkerSlots(active.runId);
		}
		// A new conversation (new, resume, fork, branch) carries this repository's team before its state is read.
		const newSessionId = mainSessionId(ctx);
		if (carry && newSessionId !== undefined) {
			const generation = sessionGeneration;
			await carryIntoSession(ctx, () => generation === sessionGeneration && mainSessionId(ctx) === newSessionId).catch(() => undefined);
		}
		await syncSession(ctx).catch(() => undefined);
	};

	pi.on("session_shutdown", async (_event, ctx) => {
		if (ctx.agent.kind === "main") {
			integrationClosing = true;
			for (const observation of new Set(preAuthorizedIsolation.values())) observation.stop();
			preAuthorizedIsolation.clear();
		}
		let ended: LedgerRun | undefined;
		// A subagent's session closes when omp parks it (idle TTL), kills it, or exits.
		if (ctx.agent.kind === "sub") {
			if (managedChild !== undefined) return;
			await detachHubTurn(ctx);
			const ledger = childLedger(ctx);
			if (ledger !== undefined) {
				if (!paidNativeAccounting(ledger.runId)) {
					await settleSideSpend(ledger.runId, sessionFileOf(ctx), ledger.startedAt, false, true);
				}
				noteAgentParked(ctx.agent.id, ledger.sessionDir);
				releaseWorkerSlot(ledger.runId, ctx.agent.id);
				noteLaneAgentEnd(ledger.runId, ctx.agent.id);
			}
			runs.runLanes()?.releaseAgent(ctx.agent.id);
			agentAuthorities.delete(authorityKey(artifactsOf(ctx), ctx.agent.id));
			stoppedChildren.delete(authorityKey(artifactsOf(ctx), ctx.agent.id));
			modelStops.delete(authorityKey(artifactsOf(ctx), ctx.agent.id));
			lastRan.delete(authorityKey(artifactsOf(ctx), ctx.agent.id));
			const key = reviewerBaselineKey(artifactsOf(ctx), ctx.agent.id);
			reviewerBaselines.delete(key);
			childWorkTrees.delete(key);
			await closeChildWorkerAdmission(ctx);
		} else {
			sessionGeneration++;
			if (userTurnHost !== undefined) dropUserTurns(userTurnHost.runId);
			forgetConversation(ctx);
			const active = getLedgerRun(runs.runId());
			if (active !== undefined) {
				ended = active;
				await revokeWorkerAdmissionsFor({ runId: active.runId });
				clearWorkerSlots(active.runId);
			}
		}
		// No status load or widget from before the shutdown may land after it.
		liveStatus.beginSession();
		openWaits.clear();
		await runs.finish("shutdown");
		if (ctx.agent.kind === "main" && runs.runId() === undefined) disposeIntegration();
		// The run's record has its agents; the live rows of this session store are gone with the session that described
		// them, including rows of runs that finished before this shutdown (RF4-10). A conversation switch keeps them
		// so the next run can follow a worker up; this is the real end of the session lifetime. A host that cannot name
		// its own store leaves the rows alone: no scope is guessed.
		const closing = mainSessionId(ctx);
		if (closing !== undefined) {
			try {
				forgetScopeAgents(sessionStoreDir(pi.pi.getAgentDir(), closing));
			} catch {
				// The host's agent directory is unavailable at shutdown: nothing can say which rows this session owned.
			}
		}
		if (ended !== undefined) {
			for (const key of adoptedStops.keys()) if (key.startsWith(`${ended.runId}\0`)) adoptedStops.delete(key);
			for (const key of admittedChildren.keys()) if (key.startsWith(`${ended.runId}\0`)) admittedChildren.delete(key);
			dropUserTurns(ended.runId);
		}
	});

	// /new, /resume, a fork or a branch puts another conversation in this session: the run's handoff is not in it.
	pi.on("session_switch", async (_event, ctx) => conversationChanged(ctx, true));
	// Clearing the context keeps the same conversation and the team it already has: nothing is carried into it.
	pi.on("session_clear", async (_event, ctx) => conversationChanged(ctx, false));
	pi.on("session_branch", async (_event, ctx) => conversationChanged(ctx, true));

	const tool = createStormTool(pi.zod, toolHost);
	// Storm's read-only git query rides with the storm tool in the main session; a worker gets it from its tool list.
	const gitTool = createGitTool(pi.zod);
	const stormTools = [tool.name, gitTool.name];
	const activateTool = async (): Promise<void> => {
		const active = pi.getActiveTools();
		const missing = stormTools.filter(name => !active.includes(name));
		if (missing.length > 0) await pi.setActiveTools([...active, ...missing]);
	};
	const deactivateTool = async (): Promise<void> => {
		const active = pi.getActiveTools();
		if (stormTools.some(name => active.includes(name))) await pi.setActiveTools(active.filter(name => !stormTools.includes(name)));
	};
	/**
	 * The user-authorized way into a manual run, shared by /storm <request> and a closeout direction pick. It reads
	 * no automatic-delegation consent and never touches supervisor tools: a pick starts the same run /storm would.
	 */
	const startUserRun = async (ctx: ExtensionContext, spec: RunSpec): Promise<RunRequestResult> => {
		const reason = runs.refusal();
		if (reason !== undefined) return { ok: false, reason };
		const sessionId = mainSessionId(ctx);
		const generation = sessionGeneration;
		await activateTool();
		if (generation !== sessionGeneration || mainSessionId(ctx) !== sessionId) {
			return { ok: false, reason: "대화가 바뀌어 이전 세션의 작업을 시작하지 않았습니다." };
		}
		const busy = runs.refusal();
		if (busy !== undefined) return { ok: false, reason: busy };
		// The explicit command is the ask; the initial handoff is synthetic and cannot open one itself.
		const owner = integrationCapable && sessionId !== undefined ? autoFor(sessionId) : undefined;
		const request = owner === undefined ? undefined : ++autoRequestSerial;
		if (owner !== undefined && request !== undefined) {
			owner.request = request;
			owner.turnStartedAt = Date.now();
		}
		let started = false;
		try {
			const result = await runs.start(ctx, spec);
			started = result.ok;
			if (result.ok) {
				markRunStarted(ctx, result.runId);
				if (sessionId !== undefined && generation === sessionGeneration) decisions.nextRequest(sessionId, generation);
			}
			return result;
		} finally {
			if (!started && owner !== undefined && owner.request === request) resetAutoRequest(owner);
		}
	};

	/**
	 * `/storm reconcile`: the one accountable operator path for a target fence. It is direct user confirmation in
	 * this TUI, not a model call: an explicit window describes the exact fence and C/B prove end and pre/post state.
	 * A clear or unknown target is left alone; release adds no receipt and restores no bytes.
	 */
	const reconcileFlow = async (ctx: ExtensionContext, ui: UiPort, arg: string): Promise<void> => {
		const ports = boundIntegrationRuntime(agentScope(ctx));
		if (ports === undefined) {
			ui.notify(INTEGRATION_TOOL_UNAVAILABLE, "warning");
			return;
		}
		if (ctx.mode !== "tui" || !ctx.hasUI || ctx.agent.kind !== "main") {
			ui.notify("통합 흔적 정리는 이 세션의 터미널에서 사용자가 직접 확인할 때만 됩니다. RPC·출력 모드에서는 바꾸지 않습니다.", "warning");
			return;
		}
		if (arg.trim() !== "") {
			ui.notify("사용법: /storm reconcile — 지금 실행의 대상에 남은 통합 흔적 하나를 확인하고 정리합니다. 후보 id를 직접 넣지 마세요.", "warning");
			return;
		}
		const run = runs.active();
		const ledger = run === undefined ? undefined : getLedgerRun(run.runId);
		if (run === undefined || ledger === undefined || ledger.sessionId !== mainSessionId(ctx)) {
			ui.notify("이 세션이 지금 감독하는 실행이 없어 정리할 대상을 확인하지 못했습니다.", "warning");
			return;
		}
		const lookup = await ports.journal.findFence({ canonicalRoot: ledger.root });
		if (lookup.kind === "clear") {
			ui.notify("이 대상에는 끝이 증명되지 않은 통합 흔적이 없습니다. 아무것도 바꾸지 않았습니다.", "info");
			return;
		}
		if (lookup.kind === "unknown") {
			ui.notify(`대상 펜스를 읽지 못해 아무것도 바꾸지 않았습니다: ${lookup.problem.reason}`, "warning");
			return;
		}
		const fence = lookup.fence;
		const confirmed = await ctx.ui.confirm(
			"Storm 통합 흔적 정리",
			`대상 ${fence.root}\n실행 ${fence.runId}\n의도 순번 ${fence.intentSequence}\n효과 토큰 ${fence.effectToken}\n\n끝과 사전/사후 상태가 모두 증명된 경우에만 정리합니다. 통합 성공으로 채택하지 않고, 바이트를 복원하지도 않습니다. 계속할까요?`,
		);
		if (!confirmed) return;
		const address = { sessionId: mainSessionId(ctx) ?? "", userActionId: `operator:${randomUUID()}`, acknowledgedAt: Date.now() };
		const checkOperator = (): LiveCheck => {
			if (mainSessionId(ctx) !== ledger.sessionId || runs.runId() !== run.runId) return { ok: false, reason: "대화나 실행이 바뀌어 이전 사용자 확인을 적용하지 않았습니다." };
			if (!ctx.hasUI || ctx.mode !== "tui") return { ok: false, reason: "터미널 확인 없이는 정리하지 않습니다." };
			const spend = spendFromLedger(run.runId);
			if (spend === undefined || spend.kind !== "open") return { ok: false, reason: `${SPEND_TAG} ${SPEND_SEND_REASON}` };
			return { ok: true };
		};
		try {
			const outcome = await ports.controller.reconcile({ fence, audit: address, checkOperator }, integrationWindow(undefined));
			ui.notify(
				outcome.kind === "released"
					? `통합 흔적을 정리했습니다(${outcome.disposition}). 접수증은 만들지 않았고 바이트도 복원하지 않았습니다.`
					: `통합 흔적을 정리하지 않았습니다: ${outcome.problem.reason}`,
				outcome.kind === "released" ? "info" : "warning",
			);
		} catch (error) {
			ui.notify(`통합 흔적을 정리하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	};

	/**
	 * Whether the hub may point this terminal at `/storm reconcile`: only when that command could act on a fence now.
	 * It needs the bound runtime, this main session's own terminal, the conversation that opened the hub, that
	 * session's active run with its spend still open, and a positive fence on the run's target; a clear, unreadable,
	 * slow or historical target is no guide. It only reads; `/storm reconcile` keeps every check and the confirmation.
	 */
	const integrationRecoveryAvailable = async (ctx: ExtensionContext, stillOwner: () => boolean): Promise<boolean> => {
		const owned = (): { ports: IntegrationRuntimePorts; runId: string; root: string } | undefined => {
			if (!isLiveTui(ctx) || !stillOwner()) return undefined;
			const ports = boundIntegrationRuntime(agentScope(ctx));
			const run = runs.active();
			const ledger = run === undefined ? undefined : getLedgerRun(run.runId);
			if (ports === undefined || ledger === undefined || ledger.sessionId !== mainSessionId(ctx)) return undefined;
			return spendFromLedger(ledger.runId)?.kind === "open" ? { ports, runId: ledger.runId, root: ledger.root } : undefined;
		};
		const before = owned();
		if (before === undefined) return false;
		// Bounded, and a rejected read is undefined: the hub's status never waits long on the journal or breaks over it.
		const read = async () => before.ports.journal.findFence({ canonicalRoot: before.root });
		const lookup = await withinDeadline(read(), RECOVERY_GUIDE_READ_MS);
		// The read may have outlived the conversation, the run or the runtime binding that asked for it.
		const after = owned();
		return lookup?.kind === "fenced" && after !== undefined && after.ports === before.ports && after.runId === before.runId && after.root === before.root;
	};

	/**
	 * A direct scope/retry adjustment is a native action at submission. The input event carries a source but no
	 * delivery id, and a later model call is not delivery proof; only this exact interactive submission can apply it.
	 * Unmatched instructions, questions, quotes, code and complex turns fall through untouched to OMP's ordinary queue.
	 * A finished run offers no numbered pick: the text is the user's ordinary input.
	 */
	pi.on("input", (event, ctx) => {
		if (event.source !== "interactive" || ctx.agent.kind !== "main" || !ctx.hasUI) return undefined;
		if (event.images?.length) return undefined;
		const adjustment = parseAdjustment(event.text);
		if (adjustment === undefined || runs.active() === undefined) return undefined;
		void runs.adjust(ctx, { ...adjustment, source: "interactive" }).then(
			outcome => {
				if (!ctx.hasUI) return;
				ctx.ui.notify(outcome.ok ? outcome.text : `Storm 실행 조정을 적용하지 않았습니다: ${outcome.reason}`, outcome.ok ? "info" : "warning");
			},
			(error: unknown) => {
				if (ctx.hasUI) ctx.ui.notify(`Storm 실행 조정을 적용하지 않았습니다: ${error instanceof Error ? error.message : String(error)}`, "error");
			},
		);
		return { handled: true };
	});

	/**
	 * A TUI session that still has no team config adopts this repository's carry record before its first state read,
	 * so the carried team and automatic-delegation choice are the ones its first judgment sees. No window opens here:
	 * a record that fails any check is left for `/storm`, which judges it again and can suggest it. The only wait is
	 * the credential probe, at most a second; a failed read, a lost owner or a reset in this process leaves the session
	 * untouched.
	 */
	const carryIntoSession = async (ctx: ExtensionContext, stillOwner: () => boolean): Promise<void> => {
		if (!(ctx.hasUI && ctx.mode === "tui")) return;
		try {
			const env = projectEnv(ctx);
			if (carrySuppressed(env.agentDir, env.sessionId)) return;
			const state = await loadProjectState(env);
			if (state.config.status !== "missing" || !stillOwner()) return;
			const decision = await readCarry({
				agentDir: env.agentDir,
				repo: state.repo,
				target: state.repo.root,
				shadows: state.shadows,
				credentials: selectors => probeCredentialsDetailed(selectors, credentialLookup(ctx), CARRY_AUTH_MS),
			});
			if (decision.outcome !== "import" || !stillOwner()) return;
			const adopted = await adoptCarry(state.store, decision, {
				beforePublish: () => {
					if (!stillOwner()) throw new Error("대화가 바뀌어 이전 세션의 작업을 저장하지 않았습니다.");
				},
			});
			if (adopted === undefined) return;
			// Whatever read this session as empty a moment ago must not answer for it now.
			stateCache.clear();
			if (stillOwner()) ctx.ui.notify(carryNotice(adopted, decision.unauthenticated), "info");
		} catch {
			// The team stays where it was; /storm judges the record again and says what is wrong.
		}
	};

	/** Refreshes the status line and turns the storm tool on once this session has a Storm config. */
	const syncSession = async (ctx: ExtensionContext, loaded?: ProjectState): Promise<void> => {
		const sessionId = mainSessionId(ctx);
		if (sessionId === undefined) {
			// The host can no longer say whose state this is: leave no Storm surface from another conversation.
			autos.clear();
			stateCache.clear();
			liveStatus.clear();
			await deactivateTool();
			return;
		}
		const generation = sessionGeneration;
		const epoch = liveStatus.epoch();
		const state = loaded ?? (await loadProjectState(projectEnv(ctx)));
		// The durable consent file is read on every session refresh: a session switch or a command sees an external
		// change at once, and a failed read keeps the last enabled guard instead of unfencing direct tools.
		await refreshAuto(ctx, async () => state);
		if (generation !== sessionGeneration || !liveStatus.isCurrent(epoch)) return;
		if (state.config.status !== "missing") composeIntegration(state.sessionDir);
		const auto = autos.get(sessionId);
		// A missing config needs no tool normally; under automatic delegation the plan must be reachable to report
		// the missing team as an actionable refusal instead of leaving the main session to direct tools. A fresh
		// conversation also loses the tool the previous one activated: the tool's schema is session surface too.
		if (state.config.status !== "missing" || auto?.enabled === true) await activateTool();
		else await deactivateTool();
		if (generation !== sessionGeneration || !liveStatus.isCurrent(epoch)) return;
		if (!ctx.hasUI) {
			liveStatus.clear();
			return;
		}
		// A status refresh during a run must not put the idle label over the live one.
		const run = runs.active();
		if (run) {
			showRunStatus(ctx, run, runs.phase());
			return;
		}
		const resumable =
			isApproved(state) &&
			(await findResumeCandidate(state.sessionDir, { repoId: state.repo.repoId, root: state.repo.root })) !== undefined;
		// The await above may have outlasted a switch, or a queued run may have started meanwhile.
		if (generation !== sessionGeneration || !liveStatus.isCurrent(epoch)) return;
		const started = runs.active();
		if (started) {
			showRunStatus(ctx, started, runs.phase());
			return;
		}
		if (!liveStatus.settleIdle()) return;
		const consent = auto ?? { enabled: false, problem: undefined };
		const idle = idleStatusText(ctx, state, resumable, consent);
		const settled = runs.settledBrief(sessionId);
		if (settled === undefined) {
			ctx.ui.setStatus("storm", idle);
			return;
		}
		// Between runs the status line speaks for the run that just ended, until the next prompt, start or session
		// change drops it. A team that needs the user first keeps its own idle label and the past-tense piece follows.
		const line = settledStatusText(settled);
		const piece = isLiveTui(ctx) ? ctx.ui.theme.fg(line.tone, line.text) : line.text;
		const teamAhead = idle !== undefined && (state.config.status === "missing" || state.config.status === "invalid" || !isApproved(state));
		const head = teamAhead ? idle : isLiveTui(ctx) ? ctx.ui.theme.fg("accent", STORM_MARK) : STORM_MARK;
		ctx.ui.setStatus("storm", `${head} · ${piece}`);
	};

	pi.on("session_start", async (_event, ctx) => {
		// Subagents never manage the team: no tool, no status line.
		if (ctx.agent.kind !== "main") return;
		// A host without a native session id gets no Storm tool or footer: there is nowhere to keep this session's
		// state. The ordinary unconfigured conversation keeps working.
		const sessionId = mainSessionId(ctx);
		if (sessionId === undefined) {
			autos.clear();
			stateCache.clear();
			liveStatus.clear();
			await deactivateTool();
			return;
		}
		sessionGeneration++;
		autos.delete(sessionId);
		decisions.forget(sessionId);
		stateCache.clear();
		const generation = sessionGeneration;
		const epoch = liveStatus.beginSession();
		await loadViewMode();
		try {
			// The repository's carried team enters before any state is read: this session's first judgment sees it.
			await carryIntoSession(ctx, () => generation === sessionGeneration && mainSessionId(ctx) === sessionId);
			const state = await loadProjectState(projectEnv(ctx));
			if (generation !== sessionGeneration) return;
			// A run whose process died stays `running` until a later run ends; here it becomes the last run and resumable.
			await stopDeadRuns({ sessionDir: state.sessionDir });
			if (generation !== sessionGeneration || !liveStatus.isCurrent(epoch)) return;
			await syncSession(ctx, state);
			// The one-time install notice: only where someone reads it (the terminal), never in RPC or print mode.
			if (ctx.hasUI && ctx.mode === "tui" && generation === sessionGeneration) {
				await onboardOnce(projectEnv(ctx).agentDir, state.config.status !== "missing", text => ctx.ui.notify(text, "info"));
			}
		} catch {
			// The status line and the tool are conveniences; /storm reports the actual error.
		}
	});

	pi.registerTool(tool);
	pi.registerTool(gitTool);
	registerReportRenderer(pi);

	pi.registerCommand("storm", {
		description: "Storm 멀티에이전트 팀 (/storm: 현황과 메뉴 · /storm <요청>: 작업 맡기기, 팀 변경, 질문)",
		getArgumentCompletions: prefix => {
			const typed = prefix.trim();
			const matches = SHORTCUTS.filter(hint => hint.value.startsWith(typed));
			return matches.length ? matches : null;
		},
		handler: async (args, ctx) => {
			const ui = createUiPort(pi, ctx);
			const sessionId = mainSessionId(ctx);
			if (sessionId === undefined) {
				ui.notify("Storm은 이 세션의 id를 확인하지 못해 아무것도 저장하지 않습니다. 새 대화를 연 뒤 다시 시도하세요.", "warning");
				return;
			}
			const generation = sessionGeneration;
			/** A command dialog may outlive the conversation that opened it; its write and start paths refuse then. */
			const stillOwner = (): boolean => generation === sessionGeneration && mainSessionId(ctx) === sessionId;
			// What the user runs sees the registry, quota and settings as they are now (a provider login just made);
			// the flows inside this command and the model's tool calls share one analysis.
			invalidateAnalysis(ctx.cwd);
			/** Starts a run in this session, as a request does: refused while one is active, started once the session is idle. */
			const startRun = async (spec: RunSpec): Promise<RunRequestResult> => {
				if (!stillOwner()) return { ok: false, reason: "대화가 바뀌어 이전 세션의 작업을 시작하지 않았습니다. 새 대화에서 다시 시도하세요." };
				// Refused before waiting: during a run the session is busy until that run ends.
				const reason = runs.refusal();
				if (reason !== undefined) return { ok: false, reason };
				await ctx.waitForIdle();
				if (!stillOwner()) return { ok: false, reason: "대화가 바뀌어 이전 세션의 작업을 시작하지 않았습니다. 새 대화에서 다시 시도하세요." };
				return startUserRun(ctx, spec);
			};
			const input = args.trim();
			/**
			 * `/storm stop` and the hub's stop row: the one way the user ends a run. The run's worker admissions are
			 * revoked first, so a follow-up of that run cannot be woken after the stop; the controller then decides the
			 * end and its message (4.6절, 9.1절).
			 */
			const stopRun = async (): Promise<void> => {
				const runId = runs.runId();
				if (runId !== undefined) await revokeWorkerAdmissionsFor({ runId });
				ui.notify(stopOutcomeText(await runs.stopByUser(ctx)));
			};
			/**
			 * The one door of a direct result adjustment from this command, shared by the exact `/storm adjust` and the
			 * hub's adjustment pick: only this main session's own terminal may steer, and a dialog that outlived its
			 * conversation steers nothing. The controller re-checks run ownership either way.
			 */
			const adjustRefusal = (): string | undefined => {
				if (!isLiveTui(ctx)) return "실행 조정은 이 세션의 터미널 상호작용에서만 적용됩니다. RPC·출력 모드나 워커 세션에서는 바꾸지 않습니다.";
				return stillOwner() ? undefined : "대화가 바뀌어 이전 세션의 실행을 조정하지 않았습니다. 새 대화에서 현재 실행 상태를 확인하세요.";
			};
			try {
				// The human fallback is exact and native. It is not offered by the model tool and carries no text grammar;
				// a terminal-only main session is the only caller, and the controller re-checks run ownership.
				if (input === "adjust" || input.startsWith("adjust ")) {
					const request = parseAdjustCommand(input.slice("adjust".length).trim());
					if (request === undefined) {
						ui.notify("사용법: /storm adjust exclude <결과 id> | /storm adjust retry <결과 id>", "warning");
						return;
					}
					const refused = adjustRefusal();
					if (refused !== undefined) {
						ui.notify(refused, "warning");
						return;
					}
					const outcome = await runs.adjust(ctx, { kind: request.kind, target: request.id, exact: true, source: "command" });
					ui.notify(outcome.ok ? outcome.text : `Storm 실행 조정을 적용하지 않았습니다: ${outcome.reason}`, outcome.ok ? "info" : "warning");
					return;
				}
				const base: FlowEnv = { ...flowEnv(ctx, startRun), stopRun };
				/** `/storm view` and the hub's row: saves the profile's view choice, then redraws this session's live run at once. */
				const chooseView = async (mode: ViewMode): Promise<void> => {
					if (!stillOwner()) {
						ui.notify("대화가 바뀌어 이전 세션의 실행 중 화면을 바꾸지 않았습니다.", "warning");
						return;
					}
					let saved = true;
					try {
						await writeViewMode(pi.pi.getAgentDir(), mode);
					} catch {
						saved = false;
					}
					viewMode = mode;
					const run = stillOwner() ? runs.active() : undefined;
					if (run) showRunStatus(ctx, run, runs.phase());
					const label = viewModeLabel(mode);
					if (saved) ui.notify(`실행 중 화면: ${label}. 이 프로필에 저장했습니다(열려 있는 다른 세션은 다시 시작하면 적용).`);
					else ui.notify(`실행 중 화면: ${label}. 프로필에 저장하지 못해 이 OMP 프로세스에서만 적용됩니다.`, "warning");
				};
				/**
				 * Only this main session's own terminal hands the hub its live actions, each the very adapter its direct
				 * command uses; RPC, print and the model's tool get none of them, so no guide promises what cannot act there.
				 */
				const env: FlowEnv = isLiveTui(ctx)
					? {
							...base,
							view: { mode: () => viewMode, choose: chooseView },
							resultAdjustment: {
								menu: () => (adjustRefusal() === undefined ? runs.adjustmentMenu(ctx) : undefined),
								apply: async (offered, choice) => {
									const refused = adjustRefusal();
									if (refused !== undefined) return { ok: false, reason: refused };
									return runs.applyAdjustmentChoice(ctx, offered, choice);
								},
							},
							integrationRecoveryAvailable: () => integrationRecoveryAvailable(ctx, stillOwner),
						}
					: base;
				/** Bare /storm: the hub, or just the status where no dialog can be answered. */
				const menu = async (): Promise<void> => {
					if (!ctx.hasUI) await statusFlow(env, ui);
					else if (await hubFlow(env, ui)) await deactivateTool();
				};
				if (input === "") await menu();
				else if (input === "status") await statusFlow(env, ui);
				else if (input === "stop") await stopRun();
				else if (input === "models") await modelsFlow(env, ui);
				else if (input === "agents") await agentsFlow(env, ui);
				else if (input === "auto") await autoDelegationFlow(env, ui);
				else if (input === "view") await viewFlow(env, ui);
				else if (input === "reconcile" || input.startsWith("reconcile ")) await reconcileFlow(ctx, ui, input.slice("reconcile".length));
				else if (input === "setup" || input === "reset") {
					if (!ctx.hasUI) ui.notify("승인 창을 띄울 수 없는 모드라 아무것도 바꾸지 않습니다. /storm 으로 현황은 볼 수 있습니다.", "warning");
					else if (input === "setup") await setupFlow(env, ui);
					else if (await resetFlow(env, ui)) {
						// Reset removes this session's store; every persisted worker admission for it must die with it.
						await revokeWorkerAdmissionsFor({ sessionId: env.sessionId });
						await deactivateTool();
					}
				} else {
					// A request: Storm decides what it is off the transcript; only a run reaches the session.
					const side = sideTurn(ctx);
					await routeRequest(input, {
						ui,
						loadState: () => loadProjectState(env),
						...(side ? { sideTurn: side } : {}),
						handlers: {
							run: spec => startRun(spec),
							menu,
							teamless: () => teamlessFlow(env, ui),
							status: () => statusFlow(env, ui),
							models: () => modelsFlow(env, ui),
							agents: () => agentsFlow(env, ui),
							resume: text => resumeFlow(env, ui, text),
							change: change => runChange(actionHost(ctx, ui), change),
						},
					});
				}
			} catch (error) {
				ui.notify(`Storm 오류: ${error instanceof Error ? error.message : String(error)}`, "error");
			} finally {
				stateCache.clear();
				try {
					await syncSession(ctx);
				} catch {
					// Status refresh is best-effort.
				}
			}
		},
	});
}
