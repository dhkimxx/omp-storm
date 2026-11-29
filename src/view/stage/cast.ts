/**
 * Who is on the stage: the species, its pose and its phrase, read from the lane view's input at one moment. Pure: the
 * same snapshot and moment give the same cast, and nothing here is stored or decides anything about the run.
 *
 * The first matching row of `docs/stage.md` "종 고르기" wins:
 *   1 waiting-user   keep the species, the waiting pose          응답을 기다리는 중
 *   2 stopping       keep the species, the finale or lights-out  마무리 중
 *   3 gather         a start, resume or replan just happened      팀을 모으는 중      (starling, once)
 *   4 review         a busy lane is being reviewed, or a review lane's worker runs           (orca)
 *   5 serial         one unscoped writer runs while another write lane is ready to run      (ant)
 *   5 job            a declared job runs (also beside readers or writers)                    (ant)
 *   6 survey-one     exactly one busy lane reads                                             (bee)
 *   6 survey         every busy lane only reads, at least two of them                        (bee)
 *   7 split          reads and writes mixed, or several writers                               (octopus)
 *   8 rest           between rounds, with no worker busy                                     (owl)
 *   8 solo           no worker is busy: the director's turn alone                             (owl)
 * A single busy writer with nobody waiting matches neither 5 nor 7 by the letter; it is still a worker doing the work
 * the director handed out, so it gets row 7's octopus (with one arm). A write lane that waits on a *dependency* is not
 * a turn queued behind the running writer: only a ready (`reserved`) write lane makes `serial`.
 */
import type { RunPhase } from "../appearance.ts";
import type { LaneIntent, LaneSnapshot, LaneState, LaneTrack } from "../lane/model.ts";

export type Species = "octopus" | "bee" | "ant" | "orca" | "owl" | "starling";
export type CastRule =
	| "waiting-user" | "stopping" | "gather" | "review" | "serial" | "job" | "survey-one" | "survey" | "split" | "rest" | "solo";
/** The director's pose: at work, at rest, waiting for the user, the finale of a complete run, the lights-out of one with work left. */
export type StagePose = "work" | "rest" | "gather" | "waiting-user" | "finale" | "lights-out";

/** Whether the stopping phase is still waiting for the durable final report at `at`. */
export function closingPendingAt(snapshot: LaneSnapshot, at: number): boolean {
	return snapshot.closingPending === true || (snapshot.closedAt !== undefined && at < snapshot.closedAt);
}

/** When the run stopped for good: the final report's moment, else the stopping phase's start. */
export function closedAt(snapshot: LaneSnapshot, stoppingFrom: number): number {
	return snapshot.closedAt ?? stoppingFrom;
}
export interface Cast { rule: CastRule; species: Species; pose: StagePose; phrase: string }

/** The species' Korean names, as the one-line phrase says them. */
export const SPECIES_NAME: Readonly<Record<Species, string>> = {
	octopus: "문어", bee: "꿀벌", ant: "개미", orca: "범고래", owl: "올빼미", starling: "찌르레기",
};
/** What each row of the table says; only what the record proves. */
export const CAST_PHRASE: Readonly<Record<CastRule, string>> = {
	"waiting-user": "응답을 기다리는 중",
	stopping: "마무리 중",
	gather: "팀을 모으는 중",
	review: "검토하는 중",
	serial: "하나씩 처리하는 중",
	job: "정형 작업을 돌리는 중",
	"survey-one": "한 갈래 조사 중",
	survey: "여러 갈래 조사 중",
	split: "일을 나눠 맡기는 중",
	rest: "잠깐 쉬는 중",
	solo: "직접 들여다보는 중",
};
/** How long the starlings gather after a start, resume or replan. */
export const GATHER_MS = 2400;

/** A lane's state at run time `at`; undefined before the lane appeared. */
export function stateAt(lane: LaneTrack, at: number): LaneState | undefined {
	const spans = lane.spans;
	if (spans.length === 0 || spans[0]!.from > at) return undefined;
	for (let i = spans.length - 1; i >= 0; i--) if (spans[i]!.from <= at) return spans[i]!.state;
	return undefined;
}

/** The phase at run time `at`. */
export function phaseAt(snapshot: LaneSnapshot, at: number): RunPhase {
	const phases = snapshot.phases;
	for (let i = phases.length - 1; i >= 0; i--) if (phases[i]!.from <= at) return phases[i]!.phase;
	return phases[0]?.phase ?? "working";
}

export function intentOf(lane: LaneTrack): LaneIntent {
	return lane.intent ?? (lane.job === true ? "job" : "write");
}

/** A lane whose worker (or job) is busy, or whose submission is being reviewed: "도는 레인". */
export function busyState(state: LaneState | undefined): boolean {
	return state === "running" || state === "quiet" || state === "reviewing";
}

let tracksMemo: { lanes: readonly LaneTrack[]; gone: readonly LaneTrack[]; all: readonly LaneTrack[] } | undefined;

/**
 * The tracks the stage reads: the drawn lanes, then the closed history of lanes the run dropped (`gone`). An index
 * below `snapshot.lanes.length` is a drawn lane; one above it a gone lane, which no picture draws.
 */
export function stageTracks(snapshot: LaneSnapshot): readonly LaneTrack[] {
	const gone = snapshot.gone;
	if (gone === undefined || gone.length === 0) return snapshot.lanes;
	if (tracksMemo?.lanes !== snapshot.lanes || tracksMemo.gone !== gone) tracksMemo = { lanes: snapshot.lanes, gone, all: [...snapshot.lanes, ...gone] };
	return tracksMemo.all;
}

/** The rows 4 to 8: who works at `at`, without the phase and the gathering. */
function workCast(snapshot: LaneSnapshot, at: number): { rule: CastRule; species: Species } {
	let busy = 0;
	let reads = 0;
	let writers = 0;
	let unscopedWriters = 0;
	let writeReady = false;
	let review = false;
	let job = false;
	for (const lane of stageTracks(snapshot)) {
		const state = stateAt(lane, at);
		const intent = intentOf(lane);
		// Only a *ready* write lane (`reserved`) is queued behind the running writer. A lane in `waiting` waits on a
		// dependency, not on the write table: calling that serial would name an unrelated prerequisite as a turn.
		if (state === "reserved" && intent === "write") writeReady = true;
		if (!busyState(state)) continue;
		busy++;
		if (state === "reviewing" || intent === "review") review = true;
		else if (intent === "job") job = true;
		else if (intent === "read") reads++;
		else {
			writers++;
			if (lane.unscoped === true) unscopedWriters++;
		}
	}
	if (busy === 0) return { rule: "solo", species: "owl" };
	if (review) return { rule: "review", species: "orca" };
	if (job) return { rule: "job", species: "ant" };
	if (writers === 1 && unscopedWriters === 1 && writeReady) return { rule: "serial", species: "ant" };
	if (reads === busy) return { rule: reads === 1 ? "survey-one" : "survey", species: "bee" };
	return { rule: "split", species: "octopus" };
}

/** `workCast` with the record's round rest: between rounds, a lone director rests instead of reading. */
function restingWorkCast(snapshot: LaneSnapshot, at: number): { rule: CastRule; species: Species } {
	const work = workCast(snapshot, at);
	return work.rule === "solo" && phaseAt(snapshot, at) === "between-rounds" ? { rule: "rest", species: "owl" } : work;
}

/** The latest gathering that has begun by `at`, when it still plays. */
export function gatheringAt(snapshot: LaneSnapshot, at: number): number | undefined {
	const milestones = snapshot.milestones ?? [];
	for (let i = milestones.length - 1; i >= 0; i--) {
		const from = milestones[i]!.at;
		if (from <= at) return at < from + GATHER_MS ? from : undefined;
	}
	return undefined;
}

/**
 * The cast at run time `at`. `held` is the species on stage before a waiting or stopping phase began (rows 1 and 2
 * keep it); without one those rows keep what the workers would show. `team` is the last species that had workers on
 * stage: when the last lane settles the owl takes over (row 8), but the run's finale or lights-out belongs to the
 * team that did the work, so stopping plays it with `team` when there is one.
 */
export function castAt(snapshot: LaneSnapshot, at: number, held?: Species, team?: Species): Cast {
	const phase = phaseAt(snapshot, at);
	if (phase === "waiting-user" || phase === "stopping") {
		const rule: CastRule = phase;
		// Until the durable final report, the run is stopping but nothing of the closeout has begun: the species that was
		// already on stage stays, at rest, under the stopping phrase. No finale team, pose, rainbow or lights out yet.
		if (phase === "stopping" && closingPendingAt(snapshot, at)) {
			const species = held ?? workCast(snapshot, at).species;
			return { rule, species, pose: "rest", phrase: CAST_PHRASE[rule] };
		}
		const species = (phase === "stopping" ? team ?? held : held) ?? workCast(snapshot, at).species;
		const pose: StagePose = phase === "waiting-user" ? "waiting-user" : snapshot.complete ? "finale" : "lights-out";
		return { rule, species, pose, phrase: CAST_PHRASE[rule] };
	}
	if (gatheringAt(snapshot, at) !== undefined) return { rule: "gather", species: "starling", pose: "gather", phrase: CAST_PHRASE.gather };
	const work = restingWorkCast(snapshot, at);
	return { ...work, pose: work.rule === "rest" ? "rest" : "work", phrase: CAST_PHRASE[work.rule] };
}

/**
 * The cast a still picture shows: `castAt` without the gathering. The gathering is a moment, not a state, and a still
 * frame (motion off) is redrawn only when the record changes, so a gathering drawn into it would stay on screen long
 * after it ended.
 */
export function stillCastAt(snapshot: LaneSnapshot, at: number, cast: Cast = castAt(snapshot, at)): Cast {
	if (cast.rule !== "gather") return cast;
	const work = restingWorkCast(snapshot, at);
	return { ...work, pose: work.rule === "rest" ? "rest" : "work", phrase: CAST_PHRASE[work.rule] };
}

/** The one-line form (T4): `문어 · 일을 나눠 맡기는 중`. */
export function castLine(cast: Pick<Cast, "species" | "phrase">): string {
	return `${SPECIES_NAME[cast.species]} · ${cast.phrase}`;
}
