/**
 * The stage's timeline: which species stood when, how one handed over to the next, and which acts played. Everything
 * is computed from the lane view's input alone (lane spans, phases, rounds, milestones, the budget warning), so the
 * same snapshot and time always give the same stage; nothing is stored and nothing here decides anything.
 *
 * Species: the cast (`cast.ts`) is evaluated at every moment the input changes. A work cast (rows 4 to 8) reaches the
 * stage only once the record has held it for `CAST_DWELL_MS`; one the record replaces sooner never shows, and what was
 * on stage stays until the next cast has stood its dwell. Waiting for the user, stopping and a gathering cut in at
 * once. A species that stood longer than `HANDOFF_AFTER_MS` hands over in a full handoff; a shorter one crossfades
 * away. A transition never starts while a handoff is still playing: it waits for its end. The caption (the phrase)
 * names a cast that changes the species from the middle of its transition, and one that keeps the species from when
 * it reaches the stage.
 *
 * Acts come only from ledger events (`docs/stage.md` "사건 연기"): a lane starting, submitting, being accepted (an
 * integrated acceptance: a retained one plays none), unmet, blocked or refused; the user turning to a lane's worker
 * directly from the hub or stopping it; the run waiting for the user; the run stopping complete or incomplete; a new
 * round; the spend reaching the warning line. Lanes the run dropped (`snapshot.gone`) keep their history here, so a
 * replan does not rewrite what stood before it. Rules:
 * - Events of one kind within `MERGE_MS` of the first one play as one act (its lanes grow as they arrive).
 * - Big accents (blocked, accept, finale) play one per `BIG_GAP_MS`; while several wait, the higher priority plays
 *   first and the waiting ones of the same kind join it.
 * - An act that arrives during a species transition, or while a newer cast waits out its dwell, plays after that
 *   cast's transition: never on a cast the record has already left.
 * - Waiting for the user cuts in at once: it ignores the accent budget, cuts a transition, stops what plays and drops
 *   what was recorded before it but still waited to play. Nothing recorded after it merges or joins with what came
 *   before it.
 */
import type { LanePiece, LaneSnapshot, LaneState } from "../lane/model.ts";
import {
	type Cast,
	castAt,
	type CastRule,
	closedAt as finalClosedAt,
	closingPendingAt,
	GATHER_MS,
	intentOf,
	type Species,
	stageTracks,
	stillCastAt,
} from "./cast.ts";

/** A species that stood this long gets a full handoff; a shorter one crossfades. */
export const HANDOFF_AFTER_MS = 3000;
export const HANDOFF_MS = 1200;
export const CROSSFADE_MS = 250;
/** One big accent per this window. */
export const BIG_GAP_MS = 1500;
/** Same-kind events within this window play as one. */
export const MERGE_MS = 500;
/** A work cast reaches the stage only once the record has held it this long; one replaced sooner never shows. */
export const CAST_DWELL_MS = 700;

export type ActKind =
	| "waiting" | "blocked" | "accept" | "unmet" | "submit" | "start" | "budget" | "round" | "finale" | "lights-out" | "user-steer" | "user-stop";

/** Priority (lower plays first), whether it spends the accent budget, and how long it plays. */
export const ACTS: Readonly<Record<ActKind, { priority: number; big: boolean; ms: number }>> = {
	waiting: { priority: 1, big: false, ms: 2400 },
	blocked: { priority: 2, big: true, ms: 600 },
	accept: { priority: 3, big: true, ms: 1300 },
	finale: { priority: 3, big: true, ms: 2200 },
	"lights-out": { priority: 3, big: false, ms: 4000 },
	unmet: { priority: 4, big: false, ms: 600 },
	submit: { priority: 5, big: false, ms: 900 },
	start: { priority: 6, big: false, ms: 600 },
	budget: { priority: 6, big: false, ms: 1000 },
	round: { priority: 8, big: false, ms: 800 },
	// The user turned to a worker directly: it faces front, nods, and goes back to work. As long as its baked sequence.
	"user-steer": { priority: 5, big: false, ms: 996 },
	// The user stopped a worker: it puts its piece down and leaves the stage. As long as its baked sequence.
	"user-stop": { priority: 4, big: false, ms: 1245 },
};

export interface SpeciesSegment {
	from: number;
	cast: Cast;
	/** When the caption names this cast: the middle of the transition into its species, or `from` when it keeps it. */
	captionFrom: number;
	/** The species standing when this segment begins, before any transition it queues. A wait holds this one. */
	speciesAt?: Species;
}
/** A transition plays from `at` for `ms`; `until` cuts it short at a wait without changing the clock it has already run. */
export interface SpeciesTransition { at: number; ms: number; until?: number; from: Species; to: Species; kind: "handoff" | "crossfade" }
/** One result a lane-level act carries: the row's identity, not only its lane. */
export interface StageActResult { lane: number; resultId: string }
/**
 * One played act. `lanes` are unique indices into `stageTracks(snapshot)` (drawn lanes first, then gone ones);
 * `arrivals` when each lane's event was recorded; `results`/`resultArrivals` carry per-result judgments (parallel
 * arrays) so two rows of one lane never stand for each other. `cause` is when the first event was recorded.
 */
export interface StageAct {
	kind: ActKind;
	at: number;
	ms: number;
	until: number;
	cause: number;
	lanes: readonly number[];
	arrivals: readonly number[];
	results?: readonly StageActResult[];
	resultArrivals?: readonly number[];
}
/** A stretch while the record holds a newer work cast that has not reached the stage: its dwell, then its transition. */
export interface PendingWindow { from: number; to: number }
/** The run's closing act, with the bounded final-visual window it owns. */
export interface StageCloseout { kind: "finale" | "lights-out"; at: number; until: number }
export interface StagePlan {
	/** What reaches the stage, with motion. */
	segments: readonly SpeciesSegment[];
	/** The record's own casts, at once: what a still picture shows. */
	raw: readonly { from: number; cast: Cast }[];
	transitions: readonly SpeciesTransition[];
	pending: readonly PendingWindow[];
	acts: readonly StageAct[];
	/**
	 * Acts a wait for the user dropped before they played, each with `until` at that wait: an accepted piece waits home
	 * for its act until then, as it did while the wait was not known yet.
	 */
	dropped: readonly StageAct[];
	/** The last closing act the plan holds; the parent bounds the final visual's lifetime with it. */
	closeout?: StageCloseout;
}

/** What the stage shows at one moment. */
export interface StageMoment {
	/** The run time this moment was read at; a scene places actors from it, never from the snapshot's newer `now`. */
	at: number;
	/** The cast on stage: what the picture draws (with motion, the record's after its dwell; still, the record's). */
	cast: Cast;
	/** The cast the caption names: flips at the middle of a species' transition, at once for a still picture. */
	caption: Cast;
	/** The species on stage: the cast's, except while a queued transition has not reached it yet. */
	species: Species;
	/** The transition in progress, with how far it got (0..1). */
	transition?: { from: Species; to: Species; kind: SpeciesTransition["kind"]; progress: number };
	/** Acts in progress, with how far each got (0..1); only lanes/results whose event already happened. */
	acts: readonly { act: StageAct; lanes: readonly number[]; results: readonly StageActResult[]; progress: number }[];
	/** The stage light is one step down: spend reached the warning line. */
	dim: boolean;
	/**
	 * When the closing act (finale or lights-out) recorded by now starts or started; the closing poses and the rainbow
	 * are clocked from it. Undefined before the run stops, and with motion off.
	 */
	closingAt?: number;
	/** When the closing act's final visual ends: the parent's bound for a held closeout. */
	closingUntil?: number;
	/** Lanes whose acceptance is recorded but whose accept act has not begun: their pieces stay home until it does. */
	awaiting: readonly number[];
	/** The exact rows awaiting, when the record has row identity; absent for scripted lane-level acts. */
	awaitingRows?: readonly { lane: number; resultId?: string }[];
	/** Lanes whose worker the user stopped and that have not worked since: after its stop act it is off the stage. */
	offStage: readonly number[];
}

const LANE_EVENT: Partial<Record<LaneState, ActKind>> = {
	submitted: "submit", accepted: "accept", unmet: "unmet", blocked: "blocked", refused: "blocked",
};

/** A result's own retention, falling back to the legacy lane-level flag. */
function pieceRetained(lane: { retained?: true; pieces?: readonly LanePiece[] }, piece: LanePiece | undefined): boolean {
	if (piece !== undefined && piece.retained === true) return true;
	return lane.retained === true;
}

interface Event { kind: ActKind; at: number; lane: number; resultId?: string }

function events(snapshot: LaneSnapshot): Event[] {
	const out: Event[] = [];
	const from = snapshot.observedFrom ?? 0;
	/** Only what the view watched can play; a start or verdict settled before it looked invents no past artist. */
	const push = (event: Event): void => { if (event.at >= from) out.push(event); };
	stageTracks(snapshot).forEach((lane, index) => {
		// A retained acceptance kept its work outside the target: it is no integrated acceptance and plays none.
		const retained = lane.retained === true;
		// A lane whose rows the timeline tracks takes its deliveries, verdicts and blocks from their judgments: a worker
		// that settles with an old verdict changes the lane's state, not the ledger. A job's receipt and an unplanned
		// refusal have no rows; their state changes are the record's own moments.
		const rows = lane.pieces !== undefined && intentOf(lane) !== "job";
		let started = false;
		let settled = false;
		lane.spans.forEach((span, k) => {
			const previous = k > 0 ? lane.spans[k - 1]!.state : undefined;
			if (span.state === previous) return;
			if (span.state === "running" || span.state === "quiet") {
				// Only a lane's first start is one; a lane seen settled before it ran again (a follow-up) started earlier.
				if (!started && !settled) {
					const began = lane.startedAt;
					push({ kind: "start", at: began !== undefined && began >= from ? Math.min(span.from, began) : span.from, lane: index });
				}
				started = true;
				return;
			}
			if (span.state !== "reserved" && span.state !== "waiting") settled = true;
			const kind = LANE_EVENT[span.state];
			// A lane first seen already submitted, accepted or unmet got there before the picture watched: only a refusal
			// or a block is played from the lane's first stretch, because the record shows it where it happened.
			if (kind === undefined || (k === 0 && kind !== "blocked") || (rows && span.state !== "refused") || (retained && kind === "accept")) return;
			push({ kind, at: span.from, lane: index });
		});
		/** The last judgment played for a row, so a repeated delivery or attempt is no second emphasis. */
		const last = new Map<string, ActKind>();
		for (const judged of lane.judgedAt ?? []) {
			const resultId = judged.resultId;
			const key = resultId ?? `#${index}`;
			if (judged.kind === "accept" && retained) continue;
			if (resultId !== undefined && judged.kind === "accept") {
				const piece = lane.pieces?.find(candidate => candidate.id === resultId);
				if (piece !== undefined && pieceRetained(lane, piece)) continue;
			}
			// A row already submitted (an attempt or content change while it stays reviewable) is no phantom submit;
			// likewise an acceptance plays once for its row.
			if ((judged.kind === "submit" || judged.kind === "accept") && last.get(key) === judged.kind) continue;
			last.set(key, judged.kind);
			push(resultId === undefined ? { kind: judged.kind, at: judged.at, lane: index } : { kind: judged.kind, at: judged.at, lane: index, resultId });
		}
		// The timeline records a moment only for a turn or stop that came while it watched.
		for (const at of lane.steeredAt ?? []) push({ kind: "user-steer", at, lane: index });
		for (const at of lane.stoppedAt ?? []) push({ kind: "user-stop", at, lane: index });
	});
	// A closeout while the final report is not durable is not an event: the cast keeps the team at rest. Once it is
	// durable the closing act is clocked from the report's moment, never from the early stopping phase.
	const closeoutPending = closingPendingAt(snapshot, snapshot.now);
	snapshot.phases.forEach((span, k) => {
		if (k > 0 && snapshot.phases[k - 1]!.phase === span.phase) return;
		if (span.phase === "waiting-user") push({ kind: "waiting", at: span.from, lane: -1 });
		if (span.phase === "stopping" && !closeoutPending) push({ kind: snapshot.complete ? "finale" : "lights-out", at: finalClosedAt(snapshot, span.from), lane: -1 });
	});
	snapshot.rounds.forEach((offset, k) => { if (k > 0) push({ kind: "round", at: offset, lane: -1 }); });
	// A crossing already there when the view opened (offset 0) dims the light but plays no budget accent.
	if (snapshot.budgetWarnAt !== undefined && snapshot.budgetWarnAt > from) push({ kind: "budget", at: snapshot.budgetWarnAt, lane: -1 });
	return out.sort((a, b) => a.at - b.at || ACTS[a.kind].priority - ACTS[b.kind].priority || a.lane - b.lane || (a.resultId ?? "").localeCompare(b.resultId ?? ""));
}

/** Every run time at which the cast may change. */
function changePoints(snapshot: LaneSnapshot): number[] {
	const points = new Set<number>([0]);
	for (const lane of stageTracks(snapshot)) for (const span of lane.spans) points.add(span.from);
	for (const span of snapshot.phases) points.add(span.from);
	for (const milestone of snapshot.milestones ?? []) {
		points.add(milestone.at);
		points.add(milestone.at + GATHER_MS);
	}
	// The closeout switches from the resting team to the finale at the report's moment, which no phase span dates.
	if (snapshot.closedAt !== undefined) points.add(snapshot.closedAt);
	return [...points].filter(point => Number.isFinite(point) && point >= 0).sort((a, b) => a - b);
}

/** Casts that reach the stage at once: waiting for the user, stopping, a gathering. Work casts wait out their dwell. */
const CUT_IN: Readonly<Partial<Record<CastRule, true>>> = { "waiting-user": true, stopping: true, gather: true };

function sameCast(a: Cast, b: Cast): boolean {
	return a.rule === b.rule && a.species === b.species && a.pose === b.pose;
}

/** The record's own casts at every change, at once: what a still picture shows (`held`/`team` from the record). */
function rawTimeline(snapshot: LaneSnapshot, points: readonly number[]): { from: number; cast: Cast }[] {
	const raw: { from: number; cast: Cast }[] = [];
	let held: Species | undefined;
	let team: Species | undefined;
	for (const at of points) {
		const cast = castAt(snapshot, at, held, team);
		if (cast.pose === "work" || cast.pose === "rest") held = cast.species;
		if (cast.pose === "work" && cast.species !== "owl" && cast.species !== "starling") team = cast.species;
		// A wait or a stop keeps the species it began with, also when it is the first thing the view sees.
		if (cast.rule === "waiting-user" || cast.rule === "stopping") held ??= cast.species;
		const previous = raw[raw.length - 1];
		if (previous === undefined || !sameCast(previous.cast, cast)) raw.push({ from: at, cast });
	}
	return raw;
}

/**
 * What reaches the stage with motion. The record's cast is read at every change point; a work cast waits out
 * `CAST_DWELL_MS` and shows only if the record still holds it then (a gathering past its end keeps its final formation
 * meanwhile). `held` and `team` follow what was really shown. Every window the record spends ahead of the stage (a
 * dwell, then the transition it leads to) is kept, so an act that arrives in it waits for the cast it belongs to.
 */
function speciesTimeline(snapshot: LaneSnapshot, points: readonly number[]): { segments: SpeciesSegment[]; transitions: SpeciesTransition[]; pending: PendingWindow[] } {
	const segments: SpeciesSegment[] = [];
	const transitions: SpeciesTransition[] = [];
	const pending: PendingWindow[] = [];
	let held: Species | undefined;
	/** The last species with workers on stage (not the owl, not the starlings): who plays the finale. */
	let team: Species | undefined;
	let shown: Cast | undefined;
	// The species really on stage once every transition so far has played, and since when it stood there.
	let onStage: Species | undefined;
	let onStageSince = 0;
	let busyUntil = Number.NEGATIVE_INFINITY;
	/** A work cast the record holds that has not stood its dwell yet. */
	let waiting: { cast: Cast; since: number } | undefined;
	/** The latest caption flip so far: a later cast's caption never comes before it. */
	let captionFloor = Number.NEGATIVE_INFINITY;

	/** Puts `cast` on stage at `at`; returns when it is fully there (after its transition). */
	const show = (at: number, cast: Cast): number => {
		// What is on stage as this cast begins: a queued transition still shows the species it leaves.
		const speciesAt = onStage ?? cast.species;
		if (cast.pose === "work" || cast.pose === "rest") held = cast.species;
		if (cast.pose === "work" && cast.species !== "owl" && cast.species !== "starling") team = cast.species;
		// A wait or a stop keeps the species it began with, also when it is the first thing the view sees.
		if (cast.rule === "waiting-user" || cast.rule === "stopping") held ??= cast.species;
		let captionFrom = at;
		let settled = at;
		if (onStage === undefined) {
			onStage = cast.species;
			onStageSince = at;
		} else if (cast.species !== onStage) {
			// A transition never starts while a handoff plays; the species it leaves is the one really on stage.
			const start = Math.max(at, busyUntil);
			const kind = start - onStageSince > HANDOFF_AFTER_MS ? "handoff" : "crossfade";
			const ms = kind === "handoff" ? HANDOFF_MS : CROSSFADE_MS;
			transitions.push({ at: start, ms, from: onStage, to: cast.species, kind });
			busyUntil = start + ms;
			captionFrom = start + ms / 2;
			settled = busyUntil;
			onStage = cast.species;
			onStageSince = busyUntil;
		}
		// The caption never runs ahead of the picture: a cast that keeps the species while the transition into it still
		// plays waits for that transition's middle too. Waiting for the user is named at once (it cuts the transition).
		if (cast.rule === "waiting-user") captionFrom = at;
		else captionFrom = Math.max(captionFrom, captionFloor);
		captionFloor = Math.max(captionFloor, captionFrom);
		segments.push({ from: at, cast, captionFrom, speciesAt });
		shown = cast;
		return settled;
	};
	/** The waiting cast shows once it has stood its dwell by `until`. */
	const settle = (until: number): void => {
		if (waiting === undefined || waiting.since + CAST_DWELL_MS > until) return;
		const since = waiting.since;
		const end = show(since + CAST_DWELL_MS, waiting.cast);
		pending.push({ from: since, to: end });
		waiting = undefined;
	};
	/** The record left the waiting cast at `at` before its dwell: it never shows. */
	const drop = (at: number): void => {
		if (waiting !== undefined && at > waiting.since) pending.push({ from: waiting.since, to: at });
		waiting = undefined;
	};

	for (const at of points) {
		settle(at);
		const cast = castAt(snapshot, at, held, team);
		// Waiting for the user cuts in at once: the handoff that is playing ends here, the ones still queued never
		// start, and the species actually seen at this moment stands. Nothing of the old transition returns later.
		if (cast.rule === "waiting-user") {
			drop(at);
			let seen = segments[0]?.cast.species ?? cast.species;
			for (const item of transitions) {
				if (item.at > at) break;
				// A transition that has begun is seen; one still queued (later than this wait) is not.
				seen = item.to;
			}
			for (let i = transitions.length - 1; i >= 0; i--) {
				const item = transitions[i]!;
				if (item.at >= at) transitions.splice(i, 1);
				else if (item.at + item.ms > at) item.until = at;
			}
			onStage = seen;
			onStageSince = at;
			busyUntil = at;
			held = seen;
			captionFloor = Math.min(captionFloor, at);
			const waited: Cast = cast.species === seen ? cast : { ...cast, species: seen };
			if (shown === undefined || !sameCast(waited, shown)) show(at, waited);
			continue;
		}
		// Nothing is on stage yet, or the stage shows a wait for the user or a stop the record has left: the cast shows
		// at once. Amber and the closing poses mean what the record says now, never a moment longer.
		if (shown === undefined || shown.rule === "waiting-user" || shown.rule === "stopping") {
			drop(at);
			if (shown === undefined || !sameCast(cast, shown)) show(at, cast);
			continue;
		}
		if (CUT_IN[cast.rule] === true) {
			drop(at);
			if (!sameCast(cast, shown)) show(at, cast);
			continue;
		}
		if (sameCast(cast, shown)) {
			drop(at);
			continue;
		}
		if (waiting !== undefined && sameCast(cast, waiting.cast)) continue;
		drop(at);
		waiting = { cast, since: at };
	}
	settle(Number.POSITIVE_INFINITY);
	return { segments, transitions, pending };
}

/** The earliest moment at or after `at` that no transition and no pending window covers. */
function clearOf(blocks: readonly PendingWindow[], at: number): number {
	let t = at;
	for (let moved = true; moved; ) {
		moved = false;
		for (const block of blocks) {
			if (t >= block.from && t < block.to) {
				t = block.to;
				moved = true;
			}
		}
	}
	return t;
}

interface Group {
	kind: ActKind;
	at: number;
	lanes: number[];
	arrivals: number[];
	results: StageActResult[];
	resultArrivals: number[];
}

/** When work after a stop began: the lane's next running/quiet stretch, or a run start/resume. */
function restartAfter(snapshot: LaneSnapshot, lane: number, stop: number): number | undefined {
	let at: number | undefined;
	const track = stageTracks(snapshot)[lane];
	for (const span of track?.spans ?? []) {
		if (span.from > stop && (span.state === "running" || span.state === "quiet")) {
			at = at === undefined ? span.from : Math.min(at, span.from);
		}
	}
	for (const milestone of snapshot.milestones ?? []) {
		if (milestone.at > stop && (milestone.kind === "start" || milestone.kind === "resume")) {
			at = at === undefined ? milestone.at : Math.min(at, milestone.at);
		}
	}
	return at;
}

function schedule(snapshot: LaneSnapshot, blocks: readonly PendingWindow[]): { acts: StageAct[]; dropped: StageAct[] } {
	// Same-kind events within the merge window become one group, never across a wait for the user: what was recorded
	// after the wait began is not cut with what came before it. Two rows of one lane are two results of one act, never
	// one lane standing for the other.
	const groups: Group[] = [];
	const open = new Map<ActKind, Group>();
	const waitTimes: number[] = [];
	for (const event of events(snapshot)) {
		if (event.kind === "waiting") waitTimes.push(event.at);
		const current = open.get(event.kind);
		const lastWait = waitTimes[waitTimes.length - 1];
		if (current !== undefined && event.at - current.at <= MERGE_MS && (lastWait === undefined || current.at >= lastWait)) {
			if (event.lane >= 0) {
				if (!current.lanes.includes(event.lane)) {
					current.lanes.push(event.lane);
					current.arrivals.push(event.at);
				}
				if (event.resultId !== undefined && !current.results.some(item => item.lane === event.lane && item.resultId === event.resultId)) {
					current.results.push({ lane: event.lane, resultId: event.resultId });
					current.resultArrivals.push(event.at);
				}
			}
			continue;
		}
		const group: Group = {
			kind: event.kind,
			at: event.at,
			lanes: event.lane >= 0 ? [event.lane] : [],
			arrivals: event.lane >= 0 ? [event.at] : [],
			results: event.lane >= 0 && event.resultId !== undefined ? [{ lane: event.lane, resultId: event.resultId }] : [],
			resultArrivals: event.lane >= 0 && event.resultId !== undefined ? [event.at] : [],
		};
		groups.push(group);
		open.set(event.kind, group);
	}
	const acrossWait = (a: number, b: number): boolean => waitTimes.some(wait => Math.min(a, b) < wait && wait <= Math.max(a, b));

	/** One act from a group, with its per-lane arrivals and per-result identities. */
	const actOf = (group: Group, at: number, until = at + ACTS[group.kind].ms): StageAct => ({
		kind: group.kind,
		at,
		ms: ACTS[group.kind].ms,
		until,
		cause: group.at,
		lanes: [...group.lanes],
		arrivals: [...group.arrivals],
		...(group.results.length === 0 ? {} : { results: [...group.results], resultArrivals: [...group.resultArrivals] }),
	});

	const acts: StageAct[] = [];
	const big: Group[] = [];
	for (const group of groups) {
		const spec = ACTS[group.kind];
		if (group.kind === "waiting") acts.push({ kind: group.kind, at: group.at, ms: spec.ms, until: group.at + spec.ms, cause: group.at, lanes: [], arrivals: [] });
		else if (spec.big) big.push(group);
		else {
			const at = clearOf(blocks, group.at);
			acts.push(actOf(group, at));
		}
	}

	// Big accents share one slot: one per BIG_GAP_MS, highest priority first among those already waiting. An accent a
	// wait will drop never spends that slot for the accents recorded after the wait.
	let free = Number.NEGATIVE_INFINITY;
	const pending = big.map(group => ({ ...group, ready: clearOf(blocks, group.at) }));
	while (pending.length > 0) {
		const earliest = Math.min(...pending.map(group => group.ready));
		const slot = Math.max(free, earliest);
		const ready = pending.filter(group => group.ready <= slot);
		ready.sort((a, b) => ACTS[a.kind].priority - ACTS[b.kind].priority || a.ready - b.ready);
		const chosen = ready[0]!;
		const at = clearOf(blocks, slot);
		const lanes = [...chosen.lanes];
		const arrivals = [...chosen.arrivals];
		const results = [...chosen.results];
		const resultArrivals = [...chosen.resultArrivals];
		// Waiting accents of the same kind join the one that plays, unless a wait for the user lies between them.
		const joined = ready.filter(group => group === chosen || (group.kind === chosen.kind && !acrossWait(group.at, chosen.at)));
		for (const group of joined) {
			if (group === chosen) continue;
			group.lanes.forEach((lane, i) => {
				if (!lanes.includes(lane)) {
					lanes.push(lane);
					arrivals.push(group.arrivals[i]!);
				}
			});
			group.results.forEach((item, i) => {
				if (results.some(other => other.lane === item.lane && other.resultId === item.resultId)) return;
				results.push(item);
				resultArrivals.push(group.resultArrivals[i]!);
			});
		}
		const act: StageAct = {
			kind: chosen.kind,
			at,
			ms: ACTS[chosen.kind].ms,
			until: at + ACTS[chosen.kind].ms,
			cause: chosen.at,
			lanes,
			arrivals,
			...(results.length === 0 ? {} : { results, resultArrivals }),
		};
		acts.push(act);
		for (const group of joined) pending.splice(pending.indexOf(group), 1);
		const cut = waitTimes.find(wait => chosen.at < wait && at >= wait);
		// The cut act is moved to `dropped` below; it must not delay the next accent that is still to play.
		if (cut === undefined) free = at + BIG_GAP_MS;
	}
	// The cut: a wait stops whatever plays when it begins (its progress keeps its own pace up to then, so a moment before
	// the wait reads the same whether the wait is known yet or not), and what was recorded before it but not played yet
	// is dropped.
	const waits = acts.filter(act => act.kind === "waiting").map(act => act.at);
	const kept: StageAct[] = [];
	const dropped: StageAct[] = [];
	for (const act of acts) {
		const cut = act.kind === "waiting" ? undefined : waits.find(wait => act.cause < wait && act.at >= wait);
		if (cut === undefined) kept.push(act);
		else dropped.push({ ...act, until: cut });
	}
	for (const wait of waits) for (const act of kept) if (act.kind !== "waiting" && act.at < wait && act.until > wait) act.until = wait;
	// A stop whose lane already works again (a follow-up, a new run) must not animate that resumed work. If every lane
	// of a merged stop is obsolete the act is dropped; otherwise the act keeps only the lanes still stopped.
	const keptStops: StageAct[] = [];
	for (const act of kept) {
		if (act.kind !== "user-stop") {
			keptStops.push(act);
			continue;
		}
		const lanes: number[] = [];
		const arrivals: number[] = [];
		act.lanes.forEach((lane, i) => {
			const restart = restartAfter(snapshot, lane, act.cause);
			if (restart !== undefined && restart <= act.at) return;
			lanes.push(lane);
			arrivals.push(act.arrivals[i]!);
		});
		if (lanes.length === 0) dropped.push({ ...act, until: act.at });
		else keptStops.push({ ...act, lanes, arrivals });
	}
	return {
		acts: keptStops.sort((a, b) => a.at - b.at || ACTS[a.kind].priority - ACTS[b.kind].priority),
		dropped,
	};
}


let memo: { key: readonly unknown[]; plan: StagePlan } | undefined;

/** The input a plan depends on; compared by identity so a live snapshot that only advanced `now` reuses the plan. */
function keyOf(snapshot: LaneSnapshot): unknown[] {
	const key: unknown[] = [
		snapshot.phases, snapshot.rounds, snapshot.milestones, snapshot.complete, snapshot.budgetWarnAt,
		snapshot.lanes.length, snapshot.gone?.length ?? 0, snapshot.observedFrom, snapshot.closingPending, snapshot.closedAt,
	];
	for (const lane of stageTracks(snapshot)) {
		key.push(lane.spans, lane.intent, lane.job, lane.unscoped, lane.retained, lane.steeredAt, lane.stoppedAt, lane.judgedAt, lane.pieces === undefined, lane.startedAt);
	}
	return key;
}

/** The whole stage timeline of a snapshot; independent of `now`, so it is computed once per change of the record. */
export function stagePlan(snapshot: LaneSnapshot): StagePlan {
	const key = keyOf(snapshot);
	if (memo !== undefined && memo.key.length === key.length && memo.key.every((value, i) => value === key[i])) return memo.plan;
	const points = changePoints(snapshot);
	const { segments, transitions, pending } = speciesTimeline(snapshot, points);
	const blocks = [...transitions.map(item => ({ from: item.at, to: item.until ?? item.at + item.ms })), ...pending].sort((a, b) => a.from - b.from);
	const scheduled = schedule(snapshot, blocks);
	let closeout: StageCloseout | undefined;
	for (const act of [...scheduled.acts, ...scheduled.dropped]) {
		if (act.kind !== "finale" && act.kind !== "lights-out") continue;
		if (closeout === undefined || act.at > closeout.at) closeout = { kind: act.kind, at: act.at, until: act.until };
	}
	// Animated callers never need the independent, no-dwell history used for a still frame.
	let raw: StagePlan["raw"] | undefined;
	const plan: StagePlan = {
		segments,
		get raw() { return raw ??= rawTimeline(snapshot, points); },
		transitions,
		pending,
		...scheduled,
		...(closeout === undefined ? {} : { closeout }),
	};
	memo = { key, plan };
	return plan;
}

/**
 * The stage at run time `now`. With `motion` the picture shows what reached the stage (`cast`) and the caption names
 * what it flipped to (`caption`). With `motion` false the moment is a still one: the record's own cast at once, with no
 * transition, no act and no gathering, only the cast of who works and the light, so the species and the state read
 * from one frame that stays true until the record changes.
 */
export function stageAt(snapshot: LaneSnapshot, now: number = snapshot.now, motion = true): StageMoment {
	const plan = stagePlan(snapshot);
	const from = snapshot.observedFrom ?? 0;
	// A line crossed before the view existed dims the light, but a replay before the first look shows no frame at all.
	const dim = snapshot.budgetWarnAt !== undefined && snapshot.budgetWarnAt <= now && now >= from;
	if (!motion) {
		const history = plan.raw;
		let raw = history[0]?.cast ?? castAt(snapshot, now);
		for (const item of history) {
			if (item.from > now) break;
			raw = item.cast;
		}
		const still = stillCastAt(snapshot, now, raw);
		return { at: now, cast: still, caption: still, species: still.species, acts: [], dim, awaiting: [], offStage: offStage(snapshot, plan, now, false) };
	}
	let cast = plan.segments[0]?.cast ?? castAt(snapshot, now);
	let caption = cast;
	// A wait is the hard era boundary: transitions begun before it were cut and never describe this frame.
	let era = plan.segments[0];
	for (const segment of plan.segments) {
		if (segment.from > now) break;
		cast = segment.cast;
		if (segment.cast.rule === "waiting-user") era = segment;
		if (segment.captionFrom <= now) caption = segment.cast;
	}
	// The species on stage: the one this era began with, then only the transitions that belong to it.
	let species = era?.speciesAt ?? cast.species;
	let transition: StageMoment["transition"];
	for (const item of plan.transitions) {
		if (item.at > now) break;
		if (era !== undefined && item.at < era.from) continue;
		species = item.to;
		const end = item.until ?? item.at + item.ms;
		transition = now < end ? { from: item.from, to: item.to, kind: item.kind, progress: (now - item.at) / item.ms } : undefined;
	}
	// Waiting for the user cuts a transition in progress (or one still queued): the species it waits with stands, frozen.
	if (cast.pose === "waiting-user") {
		transition = undefined;
		species = cast.species;
	}
	let closingAt: number | undefined;
	let closingUntil: number | undefined;
	const awaiting: number[] = [];
	const awaitingRows: { lane: number; resultId?: string }[] = [];
	for (const act of [...plan.acts, ...plan.dropped]) {
		if (act.cause > now) continue;
		if ((act.kind === "finale" || act.kind === "lights-out") && (closingAt === undefined || act.at > closingAt)) {
			closingAt = act.at;
			closingUntil = act.until;
		}
		if (act.kind !== "accept" || now >= act.at || now >= act.until) continue;
		act.lanes.forEach((lane, i) => { if (act.arrivals[i]! <= now && !awaiting.includes(lane)) awaiting.push(lane); });
		if ((act.results ?? []).length === 0) {
			// A scripted, lane-level acceptance holds the whole lane; a row-level one names its rows below.
			act.lanes.forEach((lane, i) => {
				if (act.arrivals[i]! > now) return;
				if (!awaitingRows.some(other => other.lane === lane && other.resultId === undefined)) awaitingRows.push({ lane });
			});
		} else {
			(act.results ?? []).forEach((row, i) => {
				if ((act.resultArrivals?.[i] ?? 0) > now) return;
				if (!awaitingRows.some(other => other.lane === row.lane && other.resultId === row.resultId)) awaitingRows.push(row);
			});
		}
	}
	const acts: StageMoment["acts"][number][] = [];
	for (const act of plan.acts) {
		if (act.at > now) break;
		if (now >= act.until) continue;
		const lanes = act.lanes.filter((_, i) => act.arrivals[i]! <= now);
		const results = (act.results ?? []).filter((_, i) => (act.resultArrivals?.[i] ?? 0) <= now);
		acts.push({ act, lanes, results, progress: (now - act.at) / act.ms });
	}
	return {
		at: now,
		cast,
		caption,
		species,
		...(transition === undefined ? {} : { transition }),
		acts,
		dim,
		...(closingAt === undefined ? {} : { closingAt }),
		...(closingUntil === undefined ? {} : { closingUntil }),
		awaiting,
		...(awaitingRows.length === 0 ? {} : { awaitingRows }),
		offStage: offStage(snapshot, plan, now, true),
	};
}

/**
 * Drawn lanes whose worker the user stopped and that have not worked since. With motion the worker leaves once its
 * stop act has played (or at once when the act was cut); a still picture shows it gone. A restart/resume after the
 * stop makes the old stop obsolete: the lane is on stage again.
 */
function offStage(snapshot: LaneSnapshot, plan: StagePlan, now: number, motion: boolean): number[] {
	const out: number[] = [];
	snapshot.lanes.forEach((lane, index) => {
		let stop: number | undefined;
		for (const at of lane.stoppedAt ?? []) if (at <= now) stop = at;
		if (stop === undefined) return;
		const s = stop;
		const restart = restartAfter(snapshot, index, s);
		if (restart !== undefined && restart <= now) return;
		if (lane.spans.some(span => span.from > s && span.from <= now && (span.state === "running" || span.state === "quiet"))) return;
		if (motion && plan.acts.some(act => act.kind === "user-stop" && act.lanes.includes(index) && act.cause <= s && s <= act.cause + MERGE_MS && now < act.until)) return;
		out.push(index);
	});
	return out;
}

/**
 * Whether anything on the stage still plays at `now`, or is recorded and has yet to play: a transition, a gathering,
 * a cast waiting out its dwell, an act (besides the wait's own pulse) not finished. The view must keep waking for it.
 */
export function stageBusy(snapshot: LaneSnapshot, now: number = snapshot.now): boolean {
	const plan = stagePlan(snapshot);
	const moment = stageAt(snapshot, now, true);
	if (moment.transition !== undefined || moment.cast.rule === "gather") return true;
	if (plan.pending.some(window => window.from <= now && now < window.to)) return true;
	return [...plan.acts, ...plan.dropped].some(act => act.kind !== "waiting" && act.cause <= now && now < act.until);
}
