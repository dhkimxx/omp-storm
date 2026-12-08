import type { InfoSpan, RunRecord, StatusView, WaitCause } from "../types.ts";
import { resultProgress } from "./results.ts";

/** One narrow, still-readable wind mark, shared by the status line and Storm panels. */
export const STORM_MARK = "≋ STORM";

/** View-only evidence from the live controller. These phases are never persisted or used to decide a run. */
export type RunPhase = "working" | "workers" | "verifying" | "waiting-user" | "between-rounds" | "stopping";

type Tone = NonNullable<InfoSpan["tone"]>;

export const RUN_APPEARANCE = {
	working: { label: "진행 중", tone: "accent", motion: true },
	workers: { label: "워커 작업 중", tone: "accent", motion: true },
	verifying: { label: "검증 중", tone: "accent", motion: true },
	"waiting-user": { label: "응답 대기", tone: "warning", motion: false },
	"between-rounds": { label: "다음 라운드 대기", tone: "muted", motion: false },
	stopping: { label: "종료 정리 중", tone: "muted", motion: false },
} as const satisfies Record<RunPhase, { label: string; tone: Tone; motion: boolean }>;

/**
 * The run waits for the user's instruction: the record says so and no turn of the run is open. `RunPhase` keeps its
 * values (`waiting-user` is a dialog inside a turn), so only the record can say this.
 */
export const WAITING_APPEARANCE = { label: "지시 대기", tone: "warning", motion: false } as const;

/** The run waits between rounds: `run.waiting` is written and the phase says no turn of the run is open. */
export function waitingOf(run: Pick<RunRecord, "waiting"> | undefined, phase: RunPhase | undefined): boolean {
	return run?.waiting !== undefined && phase === "between-rounds";
}

/** The status line's own words for why the run waits; a stalled wait names the review it waits on, not the cause. */
const WAIT_CAUSE_CHIP: Record<WaitCause, (counts: { blocked: number; reviewable: number }) => string | undefined> = {
	stalled: counts => (counts.reviewable > 0 ? `리뷰 필요 ${counts.reviewable}` : undefined),
	blocked: counts => (counts.blocked > 0 ? `차단 ${counts.blocked}` : "차단"),
	interrupt: () => "중단됨",
	"send-failed": () => "라운드 전송 실패",
	"job-fence": () => "정형 작업 종료 미확인",
	lease: () => "다른 세션이 작업 트리 사용 중",
	config: () => "팀 설정이 계획과 안 맞음",
};

/** Causes whose own bookkeeping is the only place to read the rest: the status report is one step away. */
const WAIT_POINTS_AT_STATUS: Readonly<Partial<Record<WaitCause, true>>> = {
	blocked: true,
	"send-failed": true,
	"job-fence": true,
	config: true,
};

/**
 * The cause chip of a waiting run, or undefined when the wait says nothing more than `지시 대기`. `reviewNeeded` is
 * the controller's view-only count of rows the stalled wait still needs a review for; without it the rows' own
 * `reviewable` state is the only word, and a run whose rows are all accepted would show nothing (4.3절 (다)).
 */
export function waitCauseChip(run: Pick<RunRecord, "waiting" | "results">, reviewNeeded?: number): string | undefined {
	const wait = run.waiting;
	if (wait === undefined) return undefined;
	const counts = resultProgress(run).counts;
	const text = wait.cause === "stalled" && reviewNeeded !== undefined
		? `리뷰 필요 ${Math.max(1, Math.floor(reviewNeeded))}`
		: WAIT_CAUSE_CHIP[wait.cause](counts);
	if (text === undefined) return undefined;
	// The status report (its cause, release and `/storm stop`) is what answers these four.
	return WAIT_POINTS_AT_STATUS[wait.cause] === true ? `${text} · /storm status` : text;
}

/**
 * The status line's look for a run that waits: `지시 대기` with its cause between rounds, or the live phase with
 * `지시 대기` after it while workers run (they stay visible). A dialog inside a turn is not this wait.
 */
export function waitingLook(
	run: (Pick<RunRecord, "waiting" | "results"> & { reviewNeeded?: number }) | undefined,
	phase: RunPhase | undefined,
	reviewNeeded: number | undefined = run?.reviewNeeded,
): { label: string; tone: Tone } | undefined {
	if (run?.waiting === undefined || phase === undefined) return undefined;
	if (phase === "waiting-user" || phase === "stopping") return undefined;
	if (phase === "between-rounds") {
		const cause = waitCauseChip(run, reviewNeeded);
		return { label: cause === undefined ? WAITING_APPEARANCE.label : `${WAITING_APPEARANCE.label} · ${cause}`, tone: WAITING_APPEARANCE.tone };
	}
	return { label: `${RUN_APPEARANCE[phase].label} · ${WAITING_APPEARANCE.label}`, tone: RUN_APPEARANCE[phase].tone };
}

/**
 * The status line's look for a gate end waiting on owned work past its own patience: the phase's place names what
 * still holds the end (3.4절 8번). The controller only fills `settling` after that wait, so no clock is read here.
 */
export function settlingLook(
	run: (RunRecord & { settling?: StatusView["settling"] }) | undefined,
	phase: RunPhase | undefined,
): { label: string; tone: Tone } | undefined {
	const settling = run?.settling;
	if (settling === undefined || phase === undefined || phase === "stopping") return undefined;
	return { label: `마무리 대기 · 워커 ${Math.max(1, Math.floor(settling.workers))}`, tone: "muted" };
}

/** The round Storm has in flight: from the second round on, the status line says which one. */
export function roundChip(runRound: number | undefined, maxRounds: number | undefined): string | undefined {
	if (runRound === undefined || !Number.isFinite(runRound) || runRound < 2) return undefined;
	return maxRounds === undefined ? `라운드 ${runRound}` : `라운드 ${runRound}/${maxRounds}`;
}

/** The footer and the panels describe the same idle team without claiming the last run passed. */
export function idleAppearance(input: {
	team: "missing" | "invalid" | "unapproved" | "approved";
	auto: "on" | "off" | "blocked";
	resume: boolean;
}): { label: string; tone: Tone; action?: string } {
	if (input.team === "invalid") return { label: "설정 오류", tone: "error", action: "`/storm`에서 오류 보기" };
	if (input.team === "missing") return { label: "설정 없음", tone: "muted", action: "`/storm`에서 팀 설정" };
	if (input.team === "unapproved") return { label: "승인 필요", tone: "warning", action: "`/storm`에서 팀 승인" };
	if (input.auto === "blocked") return { label: "자동 위임 막힘", tone: "warning", action: "`/storm status`에서 이유 확인" };
	if (input.resume) return { label: "이어가기 가능", tone: "warning", action: "`/storm`에서 이어가기" };
	return { label: "대기", tone: "muted" };
}
