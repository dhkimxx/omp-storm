/**
 * The hub model stop: a worker the pre-request model check stopped because it ran on a model or effort its role does not approve. The
 * usual cause is the user changing it in omp's hub (`/model`, `/effort` in the focused view); a later-loaded extension
 * can do the same. The /storm menu then offers to approve exactly what ran, through the ordinary approval dialog.
 * Read only from the run record (`SpawnRecord.ran`); nothing here approves anything.
 */
import { checkChildModelAgainst, roleEntries } from "../policy/model-check.ts";
import { withJosa } from "../josa.ts";
import { roleTitle } from "../roles.ts";
import { EFFORTS, type Effort, type RunRecord, type StormConfig } from "../types.ts";
import { readRun, runIds } from "../runtime/run.ts";

/** What a stopped worker ran on, and the role whose approval it fell outside of. */
export interface ModelStop {
	readonly roleId: string;
	/** "provider/id" the request used. */
	readonly model: string;
	readonly effort?: Effort;
}

/** The /storm menu item: `역할 구현자에 openai/x (high) 승인`. */
export function modelStopLabel(stop: ModelStop): string {
	return `역할 ${roleTitle(stop.roleId)}에 ${stop.model}${stop.effort === undefined ? "" : ` (${stop.effort})`} 승인`;
}

/**
 * Whether the team in `config` still refuses what a stop ran on, by the request check's own predicate: only a model or an
 * effort outside the role's entries is something an approval can change. (The check at the request also resolves a
 * selector through the host's registry; here, as in the check without one, the spelling must match.)
 */
export function stillRefused(stop: ModelStop, config: StormConfig): boolean {
	const slash = stop.model.indexOf("/");
	const check = checkChildModelAgainst(roleEntries(config, stop.roleId), {
		provider: stop.model.slice(0, slash),
		id: stop.model.slice(slash + 1),
		...(stop.effort === undefined ? {} : { effort: stop.effort }),
	});
	return !check.ok && (check.reason === "model" || check.reason === "effort");
}

/**
 * The newest model-check stop of `run` that the team in `config` still refuses for its model or effort (`stillRefused`).
 * Undefined when there is none, or when the user has approved it since.
 */
export function latestModelStop(run: Pick<RunRecord, "spawns"> | undefined, config: StormConfig): ModelStop | undefined {
	for (let at = (run?.spawns.length ?? 0) - 1; at >= 0; at--) {
		const spawn = run!.spawns[at]!;
		const ran = spawn.ran;
		if (ran?.verdict !== "mismatch" || spawn.role === undefined || config.roles[spawn.role] === undefined || !ran.model.includes("/")) continue;
		const effort = EFFORTS.find(level => level === ran.effort);
		const stop: ModelStop = { roleId: spawn.role, model: ran.model, ...(effort === undefined ? {} : { effort }) };
		if (stillRefused(stop, config)) return stop;
	}
	return undefined;
}

/** A stop and the run it happened in; `live` while that run is still going. */
export interface RunModelStop extends ModelStop {
	readonly runId: string;
	readonly live: boolean;
}

/**
 * The stop of the session's newest run, live or finished. The stop usually happens while the run is still going (the user
 * changed the model in the hub mid-run), so the newest finished run alone would miss it.
 */
export async function newestModelStop(sessionDir: string, config: StormConfig): Promise<RunModelStop | undefined> {
	const newest = (await runIds(sessionDir)).at(-1);
	const run = newest === undefined ? undefined : await readRun(sessionDir, newest);
	const stop = latestModelStop(run, config);
	return run === undefined || stop === undefined ? undefined : { ...stop, runId: run.runId, live: run.status === "running" };
}

/**
 * The user approved `stop` from the menu. To the user: what happens next. To the director of the run, while it is live, one
 * line: the stopped worker keeps the list it was admitted under, so the work goes to a new worker.
 */
export function modelStopApproved(stop: ModelStop): { user: string; director: string } {
	const what = `${stop.model}${stop.effort === undefined ? "" : ` (${stop.effort})`}`;
	const role = roleTitle(stop.roleId);
	return {
		user: `이제 새로 시작하는 ${role} 워커는 ${withJosa(what, "으로/로")} 실행됩니다. 멈춘 워커는 이전 승인 목록 그대로라 이 모델로 이어 가지 않습니다. 그 작업은 감독이 새 워커에게 다시 보냅니다.`,
		director: `사용자가 역할 ${role}에 ${what} 승인함. 멈춘 워커는 이전 승인 목록 그대로라 이어 가지 못합니다. 그 작업은 새 워커에 다시 보내세요.`,
	};
}