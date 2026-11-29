/**
 * A turn the user started by typing to a worker focused in omp's Agent Hub, and a hub stop of a worker.
 *
 * What the host shows (omp 19.2.1): a focused submit calls the worker session's own `prompt()` with no attribution, so
 * its user message carries `attribution: "user"`; omp's own task executor reads exactly that as "the operator is driving
 * this agent" (task/executor.ts, `userPrompted`), and reads one more shape the same way: the user's continue directive
 * (`.`/`c` with nothing unanswered), a synthetic `developer` message marked `userInitiated`. Continuing after an
 * interrupt that cut the turn off before any answer sends no new message: omp drops the cut-off turn and replays the
 * same unanswered user message (session/turn-recovery.ts `prepareResume`), so the same message opens a second turn.
 * A director follow-up (`write agent://<id>`) and a peer message reach the worker as `irc:incoming` with
 * `attribution: "agent"` (a parent steer also carries `parentIrc`); the assignment and the host's step prompts are
 * `attribution: "agent"`; a skill prompt is a `custom` message, which the executor does not read as the operator's; a
 * revive starts no turn of its own. So a user turn is one whose new input holds a user message attributed to the user
 * or the user's continue directive. An extension inside the worker that sends an unattributed user message reads the
 * same way; it still meets every gate below, so nothing it starts escapes the run's admission.
 *
 * The child session holds no run. The director's own session registers itself for its live run here, on the same
 * thread; a worker of a run this thread does not hold finds none and stays read-only.
 */
import { withJosa } from "../josa.ts";
import { sharedMap } from "./thread-state.ts";

/** What the director's admission decided for one user turn. */
export type UserTurnAdmission =
	/** A new attempt was opened under the worker's approval record, with its write reservation. */
	| { readonly kind: "admitted"; readonly lane?: string; readonly dispatch?: string }
	/** The worker's current attempt is still open (the user wrote into a running turn): it keeps that authority. */
	| { readonly kind: "joined"; readonly lane?: string }
	/** The turn goes on, read-only; `reason` is said by the first refused write. */
	| { readonly kind: "read-only"; readonly reason: string; readonly lane?: string }
	/** The run's spend is closed: nothing is admitted, and a prompt that would start a turn is not sent. `reason` is the director's own refusal. */
	| { readonly kind: "closed"; readonly reason: string };

export interface UserTurnRequest {
	/** The worker's native id (`ctx.agent.id`). */
	readonly childId: string;
	/** Its agent definition name. */
	readonly childName: string;
	/** Aborted when the worker stopped waiting for the answer: an admission that comes later must not stand. */
	readonly signal?: AbortSignal;
}

/** The end of a worker's turn in which a user turn was admitted. */
export interface UserTurnEnd {
	readonly childId: string;
	/** The exact lane dispatch this turn opened. */
	readonly dispatch: string;
	/** The turn was stopped or failed: omp publishes no answer for such a turn, so nothing else will close what it opened. */
	readonly quiet: boolean;
}

/** The director's side for one run: it admits a user turn, and hears when the worker's turn with one is over. */
export interface UserTurnDirector {
	admit(request: UserTurnRequest): Promise<UserTurnAdmission>;
	ended(end: UserTurnEnd): Promise<void>;
}

const directors = sharedMap<string, UserTurnDirector>("storm.userTurn.directors");

/** Tag every user-turn notice starts with, so a reader can tell it from the authority refusal it is put in front of. */
export const USER_TURN_TAG = "[storm:user-turn]";

/** No live run of this session holds the worker (none, one that ended or is ending, or one another session directs). */
export const USER_TURN_NO_RUN =
	`${USER_TURN_TAG} 이 워커가 속한 Storm 실행이 지금 이 세션에서 진행 중이 아니어서 직접 지시는 읽기 전용으로 진행합니다. 파일을 바꾸게 하려면 /storm 에서 이어 가기를 고르거나 새 워커를 시작하세요.`;

/** The live run has no approval record for this worker. */
export const USER_TURN_NOT_APPROVED =
	`${USER_TURN_TAG} 지금 실행이 이 워커를 승인한 기록이 없어 직접 지시는 읽기 전용으로 진행합니다. 파일을 바꾸게 하려면 /storm 에서 이어 가기를 고르거나 새 워커를 시작하세요.`;

/** The director's session did not answer inside the worker's own wait: whatever it decides later is withdrawn. */
export const USER_TURN_LATE =
	`${USER_TURN_TAG} 실행의 감독 세션이 제한 시간 안에 이 직접 지시의 쓰기 자리를 확인하지 못해 읽기 전용으로 진행합니다. 다시 지시하면 다시 확인합니다.`;

/** The worker's approval record could not be checked, so its request is not sent and Storm stops it (the request check's own stop). */
export const USER_TURN_UNCHECKED =
	`${USER_TURN_TAG} 지금 실행이 이 워커를 승인한 기록이 없거나 읽을 수 없어 실제 모델이 승인된 것인지 확인하지 못했습니다. 그래서 직접 지시의 요청을 보내지 않고 이 워커를 멈췄습니다. /storm 에서 이어 가기를 고르거나 새 워커를 시작하세요.`;

/** The write reservation was refused; `holder` is the gate's own sentence, which names who holds the place. */
export function userTurnReadOnly(holder: string): string {
	return `${USER_TURN_TAG} 직접 지시는 읽기 전용으로 진행합니다. ${holder}`;
}

/** Storm stops this turn before its request is sent; `cause` is the stop's own sentence. */
export function userTurnStopped(cause: string): string {
	return `${USER_TURN_TAG} 직접 지시의 요청을 보내지 않았습니다. ${cause}`;
}

/** The user wrote into a turn that was already running when the run's spend closed: that turn goes on, and the message opens nothing. */
export function userTurnOverBudget(cause: string): string {
	return `${USER_TURN_TAG} 예산 한도 뒤라 이 직접 지시를 새 시도로 받지 않았습니다. 이미 진행 중이던 차례는 끊지 않습니다. ${cause}`;
}

/** Who the director's line names: the lane, or the worker itself when it has none. */
function workerOf(lane: string | undefined, childId: string): string {
	return lane === undefined ? `계획 밖 워커 ${childId}` : `${lane}의 워커`;
}

/** The director's one line about a user turn: no body, only the transcript reference. */
export function userTurnDirectorNotice(lane: string | undefined, childId: string): string {
	return `사용자가 ${workerOf(lane, childId)}에게 직접 지시함 (history://${childId})`;
}

/** The director's one line about a hub stop. */
export function userStopDirectorNotice(lane: string | undefined, childId: string): string {
	return `사용자가 허브에서 ${withJosa(workerOf(lane, childId), "을/를")} 멈춤. 그 시도는 판정 전에 끝났습니다 (history://${childId})`;
}

/** The director's session offers admission for its live run. Replaces an earlier registration of the same run. */
export function registerUserTurnDirector(runId: string, director: UserTurnDirector): void {
	directors.set(runId, director);
}

/** The run is over (or is no longer this session's): nothing is admitted for it any more. */
export function unregisterUserTurnDirector(runId: string): void {
	directors.delete(runId);
}

/** Asks the run's director to admit a user turn. No run, no director or a failed admission is read-only. */
export async function admitUserTurn(runId: string | undefined, request: UserTurnRequest): Promise<UserTurnAdmission> {
	const director = runId === undefined ? undefined : directors.get(runId);
	if (director === undefined) return { kind: "read-only", reason: USER_TURN_NO_RUN };
	try {
		return await director.admit(request);
	} catch {
		return { kind: "read-only", reason: USER_TURN_NO_RUN };
	}
}

/** Tells the run's director that the worker's turn with an admitted user turn is over. A run nobody holds hears nothing. */
export async function endUserTurn(runId: string | undefined, end: UserTurnEnd): Promise<void> {
	const director = runId === undefined ? undefined : directors.get(runId);
	if (director === undefined) return;
	try {
		await director.ended(end);
	} catch {
		// What this could not close, the end of the run closes.
	}
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/**
 * Timestamps of the user's own messages this request carries as new input: those after the worker's last assistant
 * message. The host's own reading of an operator-driven turn is followed (see the file comment): a `user` message
 * attributed to the user, or the `developer` continue directive marked `userInitiated`. A parent steer (`parentIrc`), a
 * synthetic user prompt, any agent-attributed user message and a `custom` message (a skill prompt) are not the user's.
 */
export function userOriginInputs(messages: readonly unknown[]): number[] {
	const stamps: number[] = [];
	for (let at = messages.length - 1; at >= 0; at--) {
		const message = record(messages[at]);
		if (message === undefined) continue;
		if (message.role === "assistant") break;
		const typed = message.role === "user" && message.attribution === "user" && message.synthetic !== true && message.parentIrc === undefined;
		const continued = message.role === "developer" && message.userInitiated === true;
		if (!typed && !continued) continue;
		if (typeof message.timestamp === "number" && Number.isFinite(message.timestamp)) stamps.push(message.timestamp);
	}
	return stamps;
}

/** omp's label for an interrupt the user asked for: Esc in the focused view, and the hub's stop. */
export const USER_INTERRUPT_LABEL = "Interrupted by user";

/**
 * Whether a settled turn ended on the user's interrupt. The label is necessary, not sufficient: Storm's own stop
 * (`ctx.abort()`) carries it too, so `stormStopped` (Storm's own record of stopping this worker) rules those out. The
 * host's own budget, time and shutdown aborts carry other labels.
 */
export function isUserStop(messages: readonly unknown[], stormStopped: boolean): boolean {
	if (stormStopped) return false;
	for (let at = messages.length - 1; at >= 0; at--) {
		const message = record(messages[at]);
		if (message?.role !== "assistant") continue;
		return message.stopReason === "aborted" && message.errorMessage === USER_INTERRUPT_LABEL;
	}
	return false;
}

/**
 * Whether a settled turn ended stopped or failed. omp publishes a user-prompted turn's answer only when the turn ended
 * cleanly (task/executor.ts `hasMessageResult`), so such a turn delivers nothing unless it had already yielded.
 */
export function endedWithoutAnswer(messages: readonly unknown[]): boolean {
	for (let at = messages.length - 1; at >= 0; at--) {
		const message = record(messages[at]);
		if (message?.role !== "assistant") continue;
		return message.stopReason === "aborted" || message.stopReason === "error";
	}
	return false;
}
