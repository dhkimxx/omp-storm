/**
 * Where everyone stands on the stage at one moment: the director, one individual per lane (up to a cap, the rest as a
 * swarm with `+N`), one piece per result id, the starling flock and the weather. Positions are in dots of the stage
 * area (2 by 4 per cell), so every rasteriser (braille now, cells and pixels later) places the same scene.
 *
 * Input is the lane view's snapshot and the sequencer's moment only; the same input and loop time give the same scene.
 */
import type { LaneSnapshot, LaneState, LaneTrack } from "../lane/model.ts";
import type { RunResultState } from "../../types.ts";
import { busyState, castAt, GATHER_MS, intentOf, phaseAt, type Species, stateAt } from "./cast.ts";
import { sequenceId, type SequenceId, type SequenceMeta, type StageAssets, T1_CELL_PX } from "./assets.ts";
import { STAGE_ASSETS } from "./baked.ts";
import type { TerminalBeat } from "./terminal-art.ts";
import { HANDOFF_MS, type StageMoment } from "./sequencer.ts";
import { hash, lerp, smooth } from "../lane/effects/math.ts";

/** The loop time a still picture is drawn at. */
export const STAGE_STILL_T = 1700;

/** The draw tiers the scene serves: the image tier, and the two text tiers that share a small glyph grid. */
export type StageDrawTier = "t1" | "t2" | "t3";
/** Text tiers draw at most this many real lane actors; the director is not one. */
export const LOW_TIER_ACTOR_CAP = 3;
/** Dedicated glyph sizes in dots at a text tier: one large hero director and three compact lane markers. */
export const LOW_TIER_GLYPH = { director: { w: 32, h: 14 }, actor: { w: 10, h: 6 } } as const;
/** Fixed, non-overlapping slots for a 28x4 dot stage: the hero left, at most three markers in two right columns. */
export const LOW_TIER_SLOTS = {
	director: { x: 0.28, y: 0.55 },
	actors: [{ x: 0.70, y: 0.28 }, { x: 0.70, y: 0.74 }, { x: 0.91, y: 0.5 }],
} as const;
/** Low tiers keep only this many results in the ring; the rest are counted exactly in a cluster. */
export const LOW_TIER_RING = 4;
/**
 * A text tier's three work poses advance on the lane's real state span clock; quiet work takes twice as long per
 * pose. A stationary actor holds pose 0.
 */
export const LOW_TIER_BEAT_MS = { work: 180, quiet: 360 } as const;
const BLINK_PERIOD_MS = 3_400;
const BLINK_OPEN_MS = BLINK_PERIOD_MS - 260;

/** Live idle poses may move gently; a closing run never acquires new ambient animation. */
function stageCanBlink(snapshot: LaneSnapshot, at: number): boolean {
	return snapshot.closingPending !== true && (snapshot.closedAt === undefined || at < snapshot.closedAt) && phaseAt(snapshot, at) !== "stopping";
}

/** Wait until the next change of the eyelid instead of redrawing a still stage on every tick. */
export function stageBlinkDelay(snapshot: LaneSnapshot): number | undefined {
	if (!stageCanBlink(snapshot, snapshot.now)) return undefined;
	const phase = snapshot.now % BLINK_PERIOD_MS;
	return (phase < BLINK_OPEN_MS ? BLINK_OPEN_MS : BLINK_PERIOD_MS) - phase;
}

export interface StageIndividual {
	/** Index into `snapshot.lanes`; -1 for the director. */
	lane: number;
	seq: SequenceId;
	/** Time into the sequence. */
	t: number;
	x: number;
	y: number;
	/** 0..1: how much of it shows (transitions, the lights going out). */
	alpha: number;
	state?: LaneState;
	/** A frozen individual with a red edge: blocked or refused. */
	blocked?: true;
	/** A short flash: the lane's acceptance plays. */
	flash?: number;
	/** The director faces the user: the amber blink of waiting. */
	amber?: true;
	/** Mirrored left to right: the individual moves left and its art faces right. */
	flip?: true;
	/** A text tier: draw a dedicated species glyph of this size (dots) at `x`,`y`, not the baked sprite. */
	glyph?: { w: number; h: number };
	/** The short closed-eye pose. It is not a work beat or a status change. */
	blink?: true;
	/**
	 * A text tier's mask step for real work, clocked from the lane's state span start. Absent means the base pose.
	 */
	terminalBeat?: TerminalBeat;
}
export interface StagePiece { id: string; lane: number; x: number; y: number; state: RunResultState; excluded: boolean; alpha: number }
/**
 * Results a text tier does not draw one by one. The exact rows and their states are carried: a cluster may never
 * stand for more or fewer results than it names.
 */
export interface StagePieceCluster {
	/** The single lane's index, or -1 when several lanes' results are grouped. */
	lane: number;
	lanes: readonly number[];
	ids: readonly string[];
	x: number;
	y: number;
	count: number;
	accepted: number;
	reviewable: number;
	unmet: number;
	pending: number;
	excluded: number;
	alpha: number;
}
export interface StageBolt { x: number; y: number; progress: number }
export interface StageBurst { x: number; y: number; progress: number; lane: number; kind: "accept" | "start" }
export interface StageArm { lane: number; from: { x: number; y: number }; control: { x: number; y: number }; to: { x: number; y: number }; alpha: number }
/** How far from the body's centre, in dots, an arm leaves it. */
const ARM_SOCKET = 4;

/**
 * How one species' world gives way to the next (`docs/stage.md` "종 전환"): water rising from below, the scene
 * sinking into a soil section, a sweep across, the owl's light spreading from its middle, a dim as the others leave,
 * or a plain fade (a short-lived species, the starlings).
 */
export type ChangeStyle = "rise" | "sink" | "sweep" | "radial" | "dim" | "fade";
export interface StageChange { from: Species; to: Species; progress: number; style: ChangeStyle }

/** The table's transitions; a pair it does not name sweeps. */
export function changeStyle(from: Species, to: Species): ChangeStyle {
	if (from === "starling" || to === "starling") return "fade";
	if (to === "owl") return "dim";
	if (from === "owl") return "radial";
	if ((from === "bee" && to === "octopus") || (from === "ant" && to === "orca")) return "rise";
	if (from === "octopus" && to === "ant") return "sink";
	return "sweep";
}
export interface StageScene {
	species: Species;
	/** Stage size in dots. */
	width: number;
	height: number;
	individuals: readonly StageIndividual[];
	pieces: readonly StagePiece[];
	/** Lanes beyond the cap. */
	swarm?: { x: number; y: number; count: number; lanes: readonly number[] };
	flock: readonly { x: number; y: number; lane: number }[];
	bolts: readonly StageBolt[];
	bursts: readonly StageBurst[];
	/**
	 * The octopus's arms: a glowing curve from a socket on the body to each arm tip (the lane's individual), drawn by
	 * the renderer like a lane's line. The key frames are the tip's and the body's poses; the arm between is code.
	 */
	arms: readonly StageArm[];
	/** Results a text tier does not draw individually, with exact counts by state. */
	pieceClusters?: readonly StagePieceCluster[];
	/** A text tier drew a settled cut instead of a cross-species transition; the caption carries the timing. */
	settled?: true;
	/** A text tier's actors are dedicated glyphs; the renderer draws these instead of the baked sprite. */
	glyphs?: true;
	/** The round wipe's dot x. */
	wipe?: number;
	/** 0..1 of the finale's rainbow. */
	rainbow?: number;
	/** 0..1: how many workers are busy, as rain. */
	rain: number;
	/** The light, 0..1: one step down past the budget's warning line. */
	light: number;
	/** Time into the background loop. */
	backgroundT: number;
	/** A species change in progress: the two backgrounds meet along the style's edge, `progress` of the way. */
	change?: StageChange;
}

/** At most this many lane individuals by stage width in cells; the rest gather as a swarm. */
export function individualCap(cols: number): number {
	return cols < 36 ? 6 : cols < 42 ? 7 : 8;
}

/** A slot; `flip` when the individual there moves left, so art drawn facing right is mirrored. */
interface Point { x: number; y: number; flip?: true }
interface Arrangement { director: Point; slots: Point[]; swarm: Point }

/** T1 pixels per dot: the art's measures below are in T1 pixels, the scene's in dots. */
const T1_PX_PER_DOT = T1_CELL_PX.w / 2;
/** The ant burrow's floor in the background art, above the stage's floor (the art's 90 px strip has it at y 77). */
export const ANT_FLOOR_PX = 13;
/** Below the anchor: an ant worker's feet (45x36 sprite, anchor 22,18) and the structure's base (72x63, anchor 36,57 on it). */
export const ANT_WORKER_FEET_PX = 12;
export const ANT_DIRECTOR_BASE_PX = 0;
/** The owl's branch top in its background art, above the stage's floor (y ≈ 68 of the 90 px strip under the owl). */
export const OWL_BRANCH_PX = 22;
/** Below the owl director's anchor (54x63 sprite, anchor 27,34): the top of its own branch under its feet. */
export const OWL_FEET_PX = 15.7;

/** The species' arrangement of a director and `n` individuals on a `w` by `h` dot stage. `slotT` freezes a lane's
 * locomotion at its own state start; only the orca's circling reads it. */
function arrange(species: Species, w: number, h: number, n: number, loopT: number, slotT?: readonly number[]): Arrangement {
	const slots: Point[] = [];
	const swarm = { x: w - 6, y: h - 4 };
	switch (species) {
		case "octopus": {
			// The body on the left, one arm tip per lane on an arc to the right.
			const director = { x: w * 0.24, y: h * 0.5 };
			for (let i = 0; i < n; i++) {
				const a = ((-70 + (140 * (i + 0.5)) / Math.max(1, n)) * Math.PI) / 180;
				slots.push({ x: director.x + w * 0.52 * Math.cos(a), y: director.y + h * 0.4 * Math.sin(a) });
			}
			return { director, slots, swarm };
		}
		case "bee": {
			// The hive on the left, bees over the flowers in two rows.
			const director = { x: w * 0.13, y: h * 0.5 };
			for (let i = 0; i < n; i++) {
				const x = w * 0.36 + ((w * 0.56) * (i + 0.5)) / Math.max(1, n);
				slots.push({ x, y: i % 2 === 0 ? h * 0.3 : h * 0.68 });
			}
			return { director, slots, swarm };
		}
		case "ant": {
			// The structure on the left, the column along the ground: busy ants lead, waiting ones queue behind. They
			// stand on the burrow floor of the background art, a fixed distance above the stage's floor at any height.
			const director = { x: w * 0.13, y: h - (ANT_FLOOR_PX + ANT_DIRECTOR_BASE_PX) / T1_PX_PER_DOT };
			const feet = h - (ANT_FLOOR_PX + ANT_WORKER_FEET_PX) / T1_PX_PER_DOT;
			for (let i = 0; i < n; i++) slots.push({ x: w * 0.32 + ((w * 0.62) * i) / Math.max(1, n), y: feet });
			return { director, slots, swarm };
		}
		case "orca": {
			// The target in the middle, the pod circling it; the lead changes about every six seconds. A lane at rest
			// (reserved, blocked, settled) holds the point it had when that state began.
			const director = { x: w * 0.5, y: h * 0.5 };
			for (let i = 0; i < n; i++) {
				const clock = slotT?.[i] ?? loopT;
				const a = (clock / 12_000) * Math.PI * 2 + (Math.PI * 2 * i) / Math.max(1, n);
				// The angle grows, so a slot on the lower half (sin > 0, y down) swims left.
				slots.push({ x: director.x + w * 0.36 * Math.cos(a), y: director.y + h * 0.34 * Math.sin(a), ...(Math.sin(a) > 0 ? { flip: true as const } : {}) });
			}
			return { director, slots, swarm };
		}
		case "owl":
			// The owl sits on the background's branch, a fixed distance above the floor like the ants.
			return { director: { x: w * 0.5, y: h - (OWL_BRANCH_PX + OWL_FEET_PX) / T1_PX_PER_DOT }, slots: [], swarm };
		case "starling":
			return { director: { x: w * 0.5, y: h * 0.5 }, slots: [], swarm };
	}
}

const LANE_POSE: Readonly<Record<LaneState, string>> = {
	reserved: "ready", waiting: "ready", running: "work", quiet: "quiet", submitted: "submit", reviewing: "review",
	accepted: "accepted", unmet: "unmet", blocked: "blocked", refused: "blocked", excluded: "excluded", idle: "rest",
};
/** A worker's poses beyond its lane state's: the settled phases, a handoff's leaving and arriving, the user's acts. */
const WORKER_EXTRA_POSES = ["waiting-user", "finale", "lights-out", "excluded", "gather", "user-steer", "user-stop"] as const;
/** Every pose a director can be asked for (the owl also `edit`; the starlings only gather). */
const DIRECTOR_POSES = ["work", "rest", "waiting-user", "finale", "lights-out", "excluded", "gather"] as const;

/**
 * Every sequence the scene can ask for of a species: what the art for it must hold. The owl has no workers (it stands
 * alone); the starlings are a lead bird and a flock of `fly` birds. Every species has a background.
 */
export function requestableSequences(species: Species): SequenceId[] {
	const ids: SequenceId[] = [sequenceId(species, "fx", "background")];
	if (species === "starling") return [...ids, sequenceId(species, "director", "gather"), sequenceId(species, "worker", "fly")];
	for (const pose of DIRECTOR_POSES) ids.push(sequenceId(species, "director", pose));
	if (species === "owl") return [...ids, sequenceId(species, "director", "edit")];
	for (const pose of new Set<string>([...Object.values(LANE_POSE), ...WORKER_EXTRA_POSES])) ids.push(sequenceId(species, "worker", pose));
	return ids;
}
/** Which lanes stand on stage first: busy ones, then those that need an eye, then the rest; finished ones last. */
const SHOW_RANK: Readonly<Record<LaneState, number>> = {
	running: 0, quiet: 0, reviewing: 0, blocked: 1, unmet: 1, submitted: 1, refused: 1, reserved: 2, waiting: 2, idle: 2, accepted: 3, excluded: 3,
};

/** The pieces of a lane at `at`: its result ids, or (scripted tracks) its progress counted out. */
function piecesOf(lane: LaneTrack, at: number): { id: string; state: RunResultState; excluded: boolean; retained: boolean }[] {
	if (lane.pieces !== undefined) {
		return lane.pieces.map(piece => ({
			id: piece.id,
			state: piece.state,
			excluded: piece.excluded === true,
			retained: piece.retained === true || lane.retained === true,
		}));
	}
	if (lane.progress === undefined) return [];
	const state = stateAt(lane, at);
	return Array.from({ length: lane.progress.total }, (_, i) => ({
		id: `${lane.name}#${i + 1}`,
		state: i < lane.progress!.met ? "accepted" : state === "submitted" || state === "reviewing" ? "reviewable" : state === "unmet" ? "unmet" : "pending",
		excluded: false,
		retained: false,
	}));
}

interface Layout {
	species: Species;
	arrangement: Arrangement;
	shown: number[];
	slotOf: Map<number, number>;
	hidden: number[];
}

/**
 * Moves a place so the sprite drawn there (its box around its anchor) stays inside the `w` by `h` picture. A sprite
 * taller or wider than the picture keeps its top or left edge in. Sequences that leap out on purpose (an orca's breach)
 * do so inside their own frames; this only fits the place they leap from.
 */
function fit(point: Point, meta: SequenceMeta | undefined, w: number, h: number): Point {
	if (meta === undefined) return point;
	const above = meta.anchor.y / T1_PX_PER_DOT;
	const below = (meta.size.h - meta.anchor.y) / T1_PX_PER_DOT;
	// A sprite may be mirrored, so either side of the anchor can be its wide side.
	const side = Math.max(meta.anchor.x, meta.size.w - meta.anchor.x) / T1_PX_PER_DOT;
	const y = above + below >= h ? above : Math.min(h - below, Math.max(above, point.y));
	const x = 2 * side >= w ? side : Math.min(w - side, Math.max(side, point.x));
	return { ...point, x, y };
}

/** A sprite's box in dots around its anchor at `at`; undefined without art. */
interface Box { x0: number; y0: number; x1: number; y1: number }
function boxAround(at: Point, meta: SequenceMeta | undefined): Box | undefined {
	if (meta === undefined) return undefined;
	const x0 = at.x - meta.anchor.x / T1_PX_PER_DOT;
	const y0 = at.y - meta.anchor.y / T1_PX_PER_DOT;
	return { x0, y0, x1: x0 + meta.size.w / T1_PX_PER_DOT, y1: y0 + meta.size.h / T1_PX_PER_DOT };
}

/** How far, in dots, a piece keeps from the director's box (a piece is drawn about a dot and a half wide). */
const PIECE_CLEARANCE = 1;

/**
 * A piece's place moved just outside `box` when it falls on it: to the nearer side, else above or below, whichever is
 * inside the `w` by `h` picture. A place clear of the box is only kept inside the picture.
 */
function clearOf(p: Point, box: Box | undefined, w: number, h: number): Point {
	const inside = (q: Point): Point => ({ x: Math.min(w - 1.5, Math.max(0.5, q.x)), y: Math.min(h - 0.5, Math.max(0.5, q.y)) });
	const q = inside(p);
	if (box === undefined) return q;
	const m = PIECE_CLEARANCE;
	const hit = (r: Point): boolean => r.x + 1.5 > box.x0 - m && r.x < box.x1 + m && r.y + 0.5 > box.y0 - m && r.y - 0.5 < box.y1 + m;
	if (!hit(q)) return q;
	const options = [
		{ x: box.x0 - m - 1.5, y: q.y },
		{ x: box.x1 + m, y: q.y },
		{ x: q.x, y: box.y1 + m + 0.5 },
		{ x: q.x, y: box.y0 - m - 0.5 },
	]
		.filter(r => r.x >= 0.5 && r.x <= w - 1.5 && r.y >= 0.5 && r.y <= h - 0.5)
		.sort((a, b) => Math.hypot(a.x - q.x, a.y - q.y) - Math.hypot(b.x - q.x, b.y - q.y));
	return options[0] ?? q;
}

/** The owl's `j`-th piece left to look at: a row under its box, or alternately left and right of it on the branch. */
function owlRow(j: number, box: Box | undefined, at: Point, h: number): Point {
	if (box === undefined) return { x: at.x - 10 + ((j * 3) % 20), y: h - 3 };
	if (box.y1 + PIECE_CLEARANCE + 1 <= h - 0.5) return { x: (box.x0 + box.x1) / 2 - 6 + ((j * 3) % 12), y: box.y1 + PIECE_CLEARANCE + 0.5 };
	const side = j % 2 === 0 ? -1 : 1;
	const step = 2 + 2.5 * Math.floor(j / 2);
	return { x: side < 0 ? box.x0 - PIECE_CLEARANCE - step : box.x1 + PIECE_CLEARANCE + step - 1.5, y: box.y1 - 2 };
}

/** The run time a lane's current state began: a still actor holds the point it had then. */
function stateStart(lane: LaneTrack, at: number): number {
	const spans = lane.spans;
	for (let i = spans.length - 1; i >= 0; i--) if (spans[i]!.from <= at) return spans[i]!.from;
	return 0;
}

/** Text-tier species with three in-place work poses. */
const BEATING: Readonly<Partial<Record<Species, true>>> = { bee: true, ant: true, octopus: true, orca: true };

/**
 * A text tier's beat: the mask step of work that began at `start` in the record. Zero is static art; undefined is a
 * species with no moving masks. The clock is run-relative and the caller passes the lane's real state span start, so
 * a live view and a replay of the same record show the same step at the same time.
 */
function beatAt(species: Species, start: number, interval: number, at: number): TerminalBeat | undefined {
	if (BEATING[species] !== true) return undefined;
	return (Math.floor(Math.max(0, at - start) / interval) % 3) as TerminalBeat;
}

/** A dedicated-glyph arrangement: the director left, at most three actors in distinct slots. */
function arrangeLow(w: number, h: number, n: number): Arrangement {
	return {
		// The hero's 14-dot body sits on the floor when there is room; a short stage keeps it centred instead.
		director: { x: w * LOW_TIER_SLOTS.director.x, y: Math.max(h * LOW_TIER_SLOTS.director.y, h - 8) },
		slots: LOW_TIER_SLOTS.actors.slice(0, n).map(slot => ({ x: w * slot.x, y: h * slot.y })),
		swarm: { x: w - 6, y: h - 4 },
	};
}

interface LayoutOptions {
	/** Lanes the user stopped and that have not resumed: no slot, no swarm count. */
	offStage: ReadonlySet<number>;
	/** Text tiers: at most three real actors on fixed glyph slots. */
	low: boolean;
	/** Lanes with an event, block or wait to show first in a text tier. */
	priority: ReadonlySet<number>;
}

function layoutOf(snapshot: LaneSnapshot, species: Species, w: number, h: number, cols: number, at: number, loopT: number, assets: StageAssets, options: LayoutOptions): Layout {
	const present: number[] = [];
	snapshot.lanes.forEach((lane, i) => {
		if (stateAt(lane, at) !== undefined && !options.offStage.has(i)) present.push(i);
	});
	let shown: number[] = [];
	let hidden: number[] = [];
	if (species !== "owl" && species !== "starling") {
		const cap = options.low ? LOW_TIER_ACTOR_CAP : individualCap(cols);
		const rank = (lane: number): number => {
			const state = stateAt(snapshot.lanes[lane]!, at)!;
			if (!options.low) return SHOW_RANK[state];
			if (options.priority.has(lane) || state === "blocked" || state === "refused") return 0;
			if (busyState(state)) return 1;
			return 2 + SHOW_RANK[state];
		};
		const ranked = [...present].sort((a, b) => rank(a) - rank(b) || a - b);
		shown = ranked.slice(0, cap);
		hidden = ranked.slice(cap);
		// The ant column puts busy ants first; every other T1 species keeps lanes in plan order so a lane keeps its place.
		// A text tier keeps the priority order, so a blocked lane always has one of the three glyph slots.
		if (!options.low) {
			if (species === "ant") shown.sort((a, b) => Number(!busyState(stateAt(snapshot.lanes[a]!, at))) - Number(!busyState(stateAt(snapshot.lanes[b]!, at))) || a - b);
			else shown.sort((a, b) => a - b);
		}
	}
	// A lane at rest holds the locomotion clock it had when its state began; a working one keeps moving.
	const slotT = shown.map(lane => busyState(stateAt(snapshot.lanes[lane]!, at)) ? loopT : stateStart(snapshot.lanes[lane]!, at));
	const placed = options.low ? arrangeLow(w, h, shown.length) : arrange(species, w, h, shown.length, loopT, slotT);
	// The starlings' flock is dots; every other species' director and individuals keep their sprites inside the picture.
	const arrangement: Arrangement = species === "starling" || options.low
		? placed
		: {
			director: fit(placed.director, assets.meta(sequenceId(species, "director", "work")), w, h),
			slots: placed.slots.map(slot => fit(slot, assets.meta(sequenceId(species, "worker", "work")), w, h)),
			swarm: placed.swarm,
		};
	const slotOf = new Map<number, number>();
	shown.forEach((lane, slot) => slotOf.set(lane, slot));
	return { species, arrangement, shown, slotOf, hidden };
}

/** Where a lane stands in a layout: its slot, the swarm, or (owl, starling) beside the director. */
function laneSpot(layout: Layout, lane: number): Point {
	const slot = layout.slotOf.get(lane);
	if (slot !== undefined) return layout.arrangement.slots[slot]!;
	if (layout.species === "owl" || layout.species === "starling") return { x: layout.arrangement.director.x + 8, y: layout.arrangement.director.y + 4 };
	return layout.arrangement.swarm;
}

export interface StageSceneInput {
	snapshot: LaneSnapshot;
	moment: StageMoment;
	/** Stage size in cells (the picture's rows only). */
	cols: number;
	rows: number;
	/** Loop time in ms (animation time); ignored without motion. */
	t: number;
	motion: boolean;
	/** Draw tier; absent means the expressive image tier (`t1`). Text tiers use at most three glyph actors. */
	tier?: StageDrawTier;
	/** The art the sprites come from: their boxes keep the individuals inside the picture. */
	assets?: StageAssets;
}

export function stageScene(input: StageSceneInput): StageScene {
	const { snapshot, moment, cols, rows, motion } = input;
	const now = moment.at;
	const low = (input.tier ?? "t1") !== "t1";
	const w = cols * 2;
	const h = rows * 4;
	// A text tier is caption-locked: it keeps the outgoing silhouette (and the cast pose that goes with it) until the
	// caption flips to the incoming species, then cuts once. Never both silhouettes at the same time.
	const cast = low ? moment.caption : moment.cast;
	const species = low ? moment.caption.species : moment.species;
	const offStage = new Set(moment.offStage);
	// A text tier's three slots go first to lanes with something to show: a wait, a block, a verdict, a user act.
	const priority = new Set<number>();
	for (const item of moment.acts) {
		if (item.act.kind === "accept" || item.act.kind === "blocked" || item.act.kind === "unmet" || item.act.kind === "user-stop" || item.act.kind === "user-steer") {
			for (const lane of item.lanes) priority.add(lane);
		}
	}
	for (const lane of moment.awaiting) priority.add(lane);
	for (const row of moment.awaitingRows ?? []) priority.add(row.lane);
	// Loops play only while the team works; waiting, stopping, a still picture and a text tier hold one fixed moment.
	const loopT = motion && !low && (cast.pose === "work" || cast.pose === "gather") ? input.t : STAGE_STILL_T;
	const assets = input.assets ?? STAGE_ASSETS;
	const options: LayoutOptions = { offStage, low, priority };
	const layout = layoutOf(snapshot, species, w, h, cols, now, loopT, assets, options);
	// A handoff moves everyone from the old arrangement to the new one; a crossfade only fades. A text tier takes a
	// settled cut instead, and its caption (from `moment.caption`) carries the timing it cannot draw.
	const transition = low ? undefined : moment.transition;
	const from = transition === undefined ? undefined : layoutOf(snapshot, transition.from, w, h, cols, now, loopT, assets, options);
	const blend = transition === undefined ? 1 : smooth(transition.progress);
	const moving = transition?.kind === "handoff" ? blend : 1;
	// During a handoff the leaving species retreats and the arriving one gathers, each with its own sequence; the
	// starlings keep their flock.
	const handoffT = transition?.kind === "handoff" ? transition.progress * HANDOFF_MS : undefined;
	const leaving = handoffT === undefined || transition?.from === "starling" ? undefined : { pose: "excluded", t: handoffT };
	const arriving = handoffT === undefined || species === "starling" ? undefined : { pose: "gather", t: handoffT };
	const spot = (lane: number): Point => {
		const to = laneSpot(layout, lane);
		if (from === undefined) return to;
		const was = laneSpot(from, lane);
		return { x: lerp(was.x, to.x, moving), y: lerp(was.y, to.y, moving) };
	};
	const directorAt = (l: Layout | undefined): Point => {
		const to = (l ?? layout).arrangement.director;
		if (l !== undefined || from === undefined) return to;
		const was = from.arrangement.director;
		return { x: lerp(was.x, to.x, moving), y: lerp(was.y, to.y, moving) };
	};

	/** Result identity for a lane's piece: two rows of one lane never share an accent. */
	const rowKey = (lane: number, resultId: string): string => `${lane}:${resultId}`;
	const acceptingRows = new Map<string, number>();
	const acceptingLanes = new Map<number, number>();
	const unmettingRows = new Map<string, number>();
	const unmettingLanes = new Map<number, number>();
	const bolts: StageBolt[] = [];
	const bursts: StageBurst[] = [];
	let wipe: number | undefined;
	let rainbow: number | undefined;
	let flinch = 0;
	/** Lanes whose worker plays the user's turn or stop right now, with the time into it. */
	const userActs = new Map<number, { pose: string; t: number }>();
	for (const { act, lanes: all, results, progress } of moment.acts) {
		// A lane the run dropped is not drawn: its act keeps its place in the plan but shows nothing.
		const lanes = all.filter(lane => lane < snapshot.lanes.length);
		const rows = results.filter(row => row.lane < snapshot.lanes.length);
		if (act.kind === "accept") {
			if (rows.length === 0) for (const lane of lanes) acceptingLanes.set(lane, progress);
			for (const row of rows) acceptingRows.set(rowKey(row.lane, row.resultId), progress);
		}
		if (act.kind === "unmet") {
			if (rows.length === 0) for (const lane of lanes) unmettingLanes.set(lane, progress);
			for (const row of rows) unmettingRows.set(rowKey(row.lane, row.resultId), progress);
		}
		if (act.kind === "blocked") {
			flinch = Math.max(flinch, 1 - progress);
			for (const lane of lanes) if (lane < snapshot.lanes.length && (layout.slotOf.has(lane) || from?.slotOf.has(lane) === true)) {
				const at = spot(lane);
				bolts.push({ x: at.x, y: at.y, progress });
			}
		}
		if (act.kind === "start") for (const lane of lanes) if (lane < snapshot.lanes.length && (layout.slotOf.has(lane) || from?.slotOf.has(lane) === true)) bursts.push({ ...spot(lane), progress, lane, kind: "start" });
		if (act.kind === "accept" && (lanes.length > 0 || rows.length > 0)) bursts.push({ ...directorAt(undefined), progress, lane: lanes[0] ?? rows[0]?.lane ?? -1, kind: "accept" });
		if (act.kind === "round") wipe = progress * w;
		if (act.kind === "finale") rainbow = progress;
		if (act.kind === "user-steer" || act.kind === "user-stop") {
			for (const lane of lanes) {
				if (offStage.has(lane)) continue;
				if (act.kind === "user-stop") {
					const track = snapshot.lanes[lane]!;
					let stop: number | undefined;
					for (const at of track.stoppedAt ?? []) if (at <= now) stop = at;
					// Work that began again before the delayed stop act is not the work being stopped.
					const resumed = stop !== undefined && (track.spans.some(span => span.from > stop! && span.from <= now && (span.state === "running" || span.state === "quiet"))
						|| (snapshot.milestones ?? []).some(milestone => (milestone.kind === "start" || milestone.kind === "resume") && milestone.at > stop! && milestone.at <= now));
					if (resumed) continue;
				}
				userActs.set(lane, { pose: act.kind, t: progress * act.ms });
			}
		}
	}
	// The closing poses and the rainbow are clocked from the closing act: while a transition or the accent budget holds
	// it back nothing of it shows yet. A still picture of a complete run shows its rainbow. A closeout with no act in
	// the plan (a view that opened while the run already stopped) shows the settled final visual, never an early one.
	const closing = cast.pose === "finale" || cast.pose === "lights-out";
	const closingVisible = !closing || !motion || moment.closingAt === undefined || now >= moment.closingAt;
	const settledFrom = closingVisible && moment.closingAt !== undefined ? moment.closingAt : phaseStart(snapshot);
	if (cast.pose === "finale" && rainbow === undefined && closingVisible) rainbow = 1;

	/**
	 * A text tier beats only real work for the cast that actually reached the stage: a wait, a rest, a closeout, or the
	 * outgoing silhouette still named by the caption is never made to look busy. Job receipts are real work.
	 */
	const beatCast = low && motion && moment.cast.pose === "work" && moment.cast.species === species;
	/** The settled cast pose a worker holds (a wait, a rest, a visible closeout), if any. */
	const settledPose = cast.pose === "waiting-user" || cast.pose === "rest" ? cast.pose : cast.pose === "finale" || cast.pose === "lights-out" ? (closingVisible ? cast.pose : undefined) : undefined;

	const individuals: StageIndividual[] = [];
	// While the director edits a file itself the owl re-grips its piece; between rounds the director rests (the owl
	// half-closes its eyes); otherwise it holds the cast's pose. A held closeout keeps the working pose, not the finale.
	const directorPoseOf = (sp: Species): string => {
		if (cast.pose === "gather") return "work";
		if (cast.pose === "waiting-user" || cast.pose === "rest") return cast.pose;
		if (cast.pose === "finale" || cast.pose === "lights-out") {
			if (closingVisible) return cast.pose;
			if (sp === "owl" && snapshot.directorEditing === true) return "edit";
			return phaseAt(snapshot, now) === "between-rounds" ? "rest" : "work";
		}
		if (sp === "owl" && snapshot.directorEditing === true) return "edit";
		return phaseAt(snapshot, now) === "between-rounds" ? "rest" : "work";
	};
	// An active span sets the cadence even if it began after an earlier quiet span. The director follows the quiet
	// clock only when every eligible lane is quiet; the actual work of hidden lanes counts as well.
	let beatStart: number | undefined;
	let beatMs: number = LOW_TIER_BEAT_MS.work;
	if (beatCast) {
		let quietStart: number | undefined;
		for (let lane = 0; lane < snapshot.lanes.length; lane++) {
			if (offStage.has(lane)) continue;
			const track = snapshot.lanes[lane]!;
			const state = stateAt(track, now);
			if (state === undefined) continue;
			const pose = userActs.get(lane)?.pose ?? settledPose ?? LANE_POSE[state];
			if (pose !== "work" && pose !== "quiet" && pose !== "review") continue;
			// The bee cast is exactly the busy readers: a writer or job that has not reached the stage yet must not make
			// the bee look busy. Every other work cast draws all of its busy lanes.
			if (species === "bee" && intentOf(track) !== "read") continue;
			const from = stateStart(track, now);
			if (pose === "quiet") {
				if (quietStart === undefined || from < quietStart) quietStart = from;
				continue;
			}
			if (beatStart === undefined || from < beatStart) beatStart = from;
		}
		if (beatStart === undefined && quietStart !== undefined) {
			beatStart = quietStart;
			beatMs = LOW_TIER_BEAT_MS.quiet;
		}
	}
	const directorBeat = beatStart === undefined ? undefined : beatAt(species, beatStart, beatMs, now);
	// Keep the outgoing animal still until the cut. A live face can blink even while its body rests or waits.
	const directorBlink = low && motion && stageCanBlink(snapshot, now) && species === moment.species &&
		now % BLINK_PERIOD_MS >= BLINK_OPEN_MS;
	const addDirector = (l: Layout, alpha: number, override?: { pose: string; t: number }): void => {
		if (alpha <= 0) return;
		const at = l.arrangement.director;
		const pose = override?.pose ?? (l.species === "starling" ? "gather" : directorPoseOf(l.species));
		individuals.push({
			lane: -1,
			seq: sequenceId(l.species, "director", pose),
			t: override?.t ?? (pose === "work" ? loopT : motion ? Math.max(0, now - settledFrom) : 1e9),
			x: at.x + (motion ? flinch * 1.5 * Math.sin(loopT / 30) : 0),
			y: at.y,
			alpha,
			...(cast.pose === "waiting-user" ? { amber: true as const } : {}),
			...(low ? { glyph: LOW_TIER_GLYPH.director } : {}),
			...(directorBlink ? { blink: true as const } : {}),
			...(directorBeat !== undefined && pose === "work" ? { terminalBeat: directorBeat } : {}),
		});
	};
	// A worker the user stopped leaves once its stop act played; its place (and its pieces, put down there) stays.
	const addWorkers = (l: Layout, alpha: number, move: boolean, override?: { pose: string; t: number }): void => {
		if (alpha <= 0) return;
		for (const lane of l.shown) {
			if (offStage.has(lane)) continue;
			const track = snapshot.lanes[lane]!;
			const state = stateAt(track, now)!;
			const start = stateStart(track, now);
			const pose = override?.pose ?? userActs.get(lane)?.pose ?? settledPose ?? LANE_POSE[state];
			const loops = pose === "work" || pose === "quiet" || pose === "ready" || pose === "review" || pose === "rest";
			const speed = pose === "work" ? ((track.activity ?? 0.5) > 0.66 ? 1.25 : (track.activity ?? 0.5) > 0.33 ? 1 : 0.83) : 1;
			// A blocked/refused worker is frozen at its first frame; a one-shot verdict plays through and holds its last.
			const frozen = state === "blocked" || state === "refused";
			const local = override?.t ?? userActs.get(lane)?.t ?? (loops ? loopT * speed + (track.slot ?? lane) * 397 : frozen ? 0 : motion ? Math.max(0, now - (settledPose === undefined ? start : settledFrom)) : 1e9);
			const at = move ? spot(lane) : laneSpot(l, lane);
			// Only a lane proven working (running, quiet, actively reviewing) of the cast's own work beats; a verdict, a
			// wait or a user accent holds static art. The cadence is half as fast for quiet work.
			const beat = beatCast && (pose === "work" || pose === "quiet" || pose === "review") && (species !== "bee" || intentOf(track) === "read")
				? beatAt(species, start, pose === "quiet" ? LOW_TIER_BEAT_MS.quiet : LOW_TIER_BEAT_MS.work, now)
				: undefined;
			let flash = acceptingLanes.get(lane);
			if (flash === undefined) for (const [key, value] of acceptingRows) if (key.startsWith(`${lane}:`)) { flash = value; break; }
			individuals.push({
				lane,
				seq: sequenceId(l.species, "worker", pose),
				t: local,
				x: at.x,
				y: at.y,
				alpha,
				state,
				...(state === "blocked" || state === "refused" ? { blocked: true as const } : {}),
				...(flash === undefined ? {} : { flash: 1 - flash }),
				...(laneSpot(l, lane).flip === true ? { flip: true as const } : {}),
				...(low ? { glyph: LOW_TIER_GLYPH.actor } : {}),
				...(beat === undefined ? {} : { terminalBeat: beat }),
			});
		}
	};
	const arms: StageArm[] = [];
	const addArms = (l: Layout, alpha: number, move: boolean): void => {
		if (alpha <= 0 || l.species !== "octopus" || low) return;
		const body = directorAt(move ? undefined : l);
		l.shown.forEach((lane, i) => {
			if (offStage.has(lane)) return;
			const tip = move ? spot(lane) : laneSpot(l, lane);
			// Sockets spread along the lower right of the body, in the order of their tips (upper tips, upper sockets),
			// so several thick roots do not pile into one lump.
			const angle = ((-15 + (95 * (i + 0.5)) / l.shown.length) * Math.PI) / 180;
			const socket = { x: body.x + Math.cos(angle) * ARM_SOCKET, y: body.y + 2 + Math.sin(angle) * ARM_SOCKET * 0.7 };
			// The tip sprite takes the arm at its left edge heading right (slightly up), so the curve's last stretch runs
			// in from the left at the tip's height; the loop sways its middle a little. A lane at rest freezes that sway.
			const track = snapshot.lanes[lane]!;
			const swayClock = busyState(stateAt(track, now)) ? loopT : stateStart(track, now);
			const sway = Math.sin(swayClock / 900 + lane) * 0.6;
			const reach = Math.max(4, Math.abs(tip.x - socket.x) * 0.55);
			const control = { x: tip.x - reach, y: tip.y + 0.6 + sway };
			arms.push({ lane, from: socket, control, to: tip, alpha });
		});
	};
	if (from !== undefined) {
		addArms(from, 1 - blend, false);
		addDirector(from, 1 - blend, leaving);
		addWorkers(from, 1 - blend, false, leaving);
	}
	addArms(layout, blend, true);
	addDirector(layout, blend, arriving);
	addWorkers(layout, blend, true, arriving);

	// Pieces: accepted ones ring the director's result, the others stay with their lane. Retention is per row: a kept
	// acceptance stays home while an applied sibling travels. An accepted piece whose own accept act has not begun stays
	// home. None covers the director: a piece that would land on its sprite box is moved just outside it.
	const ringCenter = directorAt(undefined);
	const box = low ? undefined : boxAround(ringCenter, species === "starling" ? undefined : assets.meta(sequenceId(species, "director", "work")));
	const clear = (p: Point): Point => clearOf(p, box, w, h);
	const awaitingAll = new Set(moment.awaiting);
	const awaitingRows = new Set((moment.awaitingRows ?? []).filter(row => row.resultId !== undefined).map(row => rowKey(row.lane, row.resultId!)));
	const awaitingLanes = new Set((moment.awaitingRows ?? []).filter(row => row.resultId === undefined).map(row => row.lane));
	const awaitingPiece = (lane: number, id: string): boolean => {
		if (moment.awaitingRows !== undefined) return awaitingRows.has(rowKey(lane, id)) || awaitingLanes.has(lane);
		return awaitingAll.has(lane);
	};
	const pieces: StagePiece[] = [];
	// The owl's own box in a layout: the row of pieces it looks at sits under it, on either side of a species change.
	const owlBox = (l: Layout): Box | undefined => boxAround(l.arrangement.director, assets.meta(sequenceId("owl", "director", "work")));
	interface PendingPiece {
		id: string;
		lane: number;
		state: RunResultState;
		excluded: boolean;
		inRing: boolean;
		p: number;
		home?: Point;
		alpha: number;
	}
	const entries: PendingPiece[] = [];
	let rowIndex = 0;
	snapshot.lanes.forEach((lane, index) => {
		if (stateAt(lane, now) === undefined) return;
		piecesOf(lane, now).forEach((piece, k) => {
			const inRing = piece.state === "accepted" && !piece.excluded && !piece.retained;
			const key = rowKey(index, piece.id);
			const travel = inRing ? acceptingRows.get(key) ?? acceptingLanes.get(index) : undefined;
			// How far an accepted piece has gone from its lane to the ring: home before its own accept act, on the way
			// while it plays, in the ring after. A sibling's acceptance never moves it.
			const p = !inRing ? 0 : travel !== undefined ? smooth(travel * 1.6) : awaitingPiece(index, piece.id) ? 0 : 1;
			let home: Point | undefined;
			if (p < 1 && !low) {
				// A piece at home carries its place over a species change: from where the leaving species held it to where
				// the arriving one does. Each piece keeps its own row index on either side.
				const row = rowIndex++;
				const place = (l: Layout): Point => {
					// The owl looks down at the pieces left: a row under it, or beside it on the branch when there is no room.
					if (l.species === "owl") return owlRow(row, owlBox(l), l.arrangement.director, h);
					const at = laneSpot(l, index);
					const lift = piece.state === "reviewable" ? -5 : 0;
					const bounce = unmettingRows.get(key) ?? unmettingLanes.get(index);
					const kick = piece.state === "unmet" && bounce !== undefined ? 6 * Math.sin(bounce * Math.PI) : piece.state === "unmet" ? 3 : 0;
					return { x: at.x + 4 + k * 2 + kick, y: at.y + 3 + lift };
				};
				const to = clear(place(layout));
				const was = from === undefined ? to : place(from);
				home = { x: lerp(was.x, to.x, moving), y: lerp(was.y, to.y, moving) };
			}
			entries.push({ id: piece.id, lane: index, state: piece.state, excluded: piece.excluded, inRing, p, ...(home === undefined ? {} : { home }), alpha: piece.excluded ? 0.35 : 1 });
		});
	});
	/** A small ring around the director; at a text tier the full sprite box would be the whole stage. */
	const ringPoint = (i: number, total: number): Point => {
		const a = (Math.PI * 2 * i) / Math.max(1, total) - Math.PI / 2;
		const rx = box === undefined ? Math.min(9, w * 0.16) : (box.x1 - box.x0) / 2 + 1.5;
		const ry = box === undefined ? Math.min(5, h * 0.28) : (box.y1 - box.y0) / 2 + 1;
		const cx = box === undefined ? ringCenter.x : (box.x0 + box.x1) / 2;
		const cy = box === undefined ? ringCenter.y : (box.y0 + box.y1) / 2;
		return clear({ x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) });
	};
	const pieceClusters: StagePieceCluster[] = [];
	/** A text tier's point for a lane's results: beside its glyph, or the shared result shelf when it has no actor. */
	const lowSpot = (lane: number): Point => {
		const slot = layout.slotOf.get(lane);
		if (slot !== undefined) {
			const at = layout.arrangement.slots[slot]!;
			return clear({ x: at.x + 4, y: at.y + 2 });
		}
		return { x: w - 7, y: h - 3 };
	};
	/** Records results a text tier does not draw one by one, keeping their exact rows and states. */
	const addCluster = (group: PendingPiece[], point: Point): void => {
		if (group.length === 0) return;
		const lanes = [...new Set(group.map(item => item.lane))].sort((a, b) => a - b);
		const count = (state: RunResultState): number => group.filter(item => item.state === state).length;
		pieceClusters.push({
			lane: lanes.length === 1 ? lanes[0]! : -1,
			lanes,
			ids: group.map(item => item.id),
			x: point.x,
			y: point.y,
			count: group.length,
			accepted: count("accepted"),
			reviewable: count("reviewable"),
			unmet: count("unmet"),
			pending: count("pending"),
			excluded: group.filter(item => item.excluded).length,
			alpha: group.every(item => item.excluded) ? 0.35 : 1,
		});
	};
	const ringEntries = entries.filter(item => item.inRing);
	if (!low) {
		const ringTotal = ringEntries.length;
		let ringIndex = 0;
		for (const item of entries) {
			let x = item.home?.x ?? 0;
			let y = item.home?.y ?? 0;
			if (item.inRing) {
				const target = ringPoint(ringIndex++, ringTotal);
				x = lerp(x, target.x, item.p);
				y = lerp(y, target.y, item.p);
			}
			pieces.push({ id: item.id, lane: item.lane, x, y, state: item.state, excluded: item.excluded, alpha: item.alpha });
		}
	} else {
		// A text tier keeps a bounded ring and at most one home piece per drawn actor; everything else is one exact
		// cluster per lane (or one shared cluster for lanes with no glyph).
		const ringKept = ringEntries.slice(0, LOW_TIER_RING);
		const ringRest = ringEntries.slice(LOW_TIER_RING);
		ringKept.forEach((item, i) => {
			const target = ringPoint(i, ringKept.length);
			const base = lowSpot(item.lane);
			const x = item.p < 1 ? lerp(base.x, target.x, item.p) : target.x;
			const y = item.p < 1 ? lerp(base.y, target.y, item.p) : target.y;
			pieces.push({ id: item.id, lane: item.lane, x, y, state: item.state, excluded: item.excluded, alpha: item.alpha });
		});
		const homeEntries = entries.filter(item => !item.inRing);
		const homeKept = new Set<PendingPiece>();
		for (const lane of layout.shown) {
			const candidates = homeEntries.filter(item => item.lane === lane);
			candidates.sort((a, b) => ({ unmet: 0, reviewable: 1, pending: 2, accepted: 3 })[a.state] - ({ unmet: 0, reviewable: 1, pending: 2, accepted: 3 })[b.state] || a.id.localeCompare(b.id));
			if (candidates[0] !== undefined) homeKept.add(candidates[0]);
		}
		for (const item of homeKept) {
			const at = lowSpot(item.lane);
			pieces.push({ id: item.id, lane: item.lane, x: at.x, y: at.y, state: item.state, excluded: item.excluded, alpha: item.alpha });
		}
		const clusterGroups = new Map<string, { lane: number; group: PendingPiece[] }>();
		for (const item of [...homeEntries.filter(item => !homeKept.has(item)), ...ringRest]) {
			const lane = layout.slotOf.has(item.lane) ? item.lane : -1;
			const key = lane < 0 ? "hidden" : `lane:${lane}`;
			const bucket = clusterGroups.get(key);
			if (bucket === undefined) clusterGroups.set(key, { lane, group: [item] });
			else bucket.group.push(item);
		}
		for (const bucket of clusterGroups.values()) addCluster(bucket.group, bucket.lane < 0 ? { x: w - 7, y: h - 3 } : lowSpot(bucket.lane));
	}

	const change: StageChange | undefined = transition === undefined
		? undefined
		: { from: transition.from, to: transition.to, progress: blend, style: transition.kind === "crossfade" ? "fade" : changeStyle(transition.from, transition.to) };
	const flock = species === "starling" || transition?.from === "starling" ? flockOf(snapshot, w, h, cols, now, motion, loopT, assets, options) : [];
	let busy = 0;
	for (const lane of snapshot.lanes) if (busyState(stateAt(lane, now)) && intentOf(lane) !== "job") busy++;
	const working = cast.pose === "work" || cast.pose === "gather";
	return {
		species,
		width: w,
		height: h,
		individuals,
		pieces,
		...(pieceClusters.length === 0 ? {} : { pieceClusters }),
		...(low ? { settled: true as const, glyphs: true as const } : {}),
		...(layout.hidden.length > 0 ? { swarm: { ...layout.arrangement.swarm, count: layout.hidden.length, lanes: layout.hidden } } : {}),
		flock,
		bolts,
		bursts,
		arms,
		...(wipe === undefined ? {} : { wipe }),
		...(rainbow === undefined ? {} : { rainbow }),
		rain: motion && working && !low ? Math.min(1, busy / 6) : 0,
		light: (moment.dim ? 0.78 : 1) * (cast.pose === "lights-out" && closingVisible ? 0.7 : 1) * (change?.style === "dim" ? 1 - 0.3 * Math.sin(Math.PI * change.progress) : 1),
		backgroundT: loopT,
		...(change === undefined ? {} : { change }),
	};
}

function phaseStart(snapshot: LaneSnapshot): number {
	return snapshot.phases[snapshot.phases.length - 1]?.from ?? 0;
}

/**
 * The starlings: 60 to 120 dots. They start scattered and gather into one flock per lane plus the director's, where the
 * species that follows will stand; a replan first loosens the flocks into dots and then gathers them again.
 */
function flockOf(snapshot: LaneSnapshot, w: number, h: number, cols: number, now: number, motion: boolean, loopT: number, assets: StageAssets, options: LayoutOptions): { x: number; y: number; lane: number }[] {
	const milestones = snapshot.milestones ?? [];
	let milestone = milestones[0];
	for (const item of milestones) if (item.at <= now) milestone = item;
	const progress = !motion || milestone === undefined ? 1 : Math.min(1, Math.max(0, (now - milestone.at) / GATHER_MS));
	// The flock forms what stood when the gathering ended: kept on stage longer (the next cast still waits out its
	// dwell), it holds that final formation instead of following the record further.
	const formAt = motion && milestone !== undefined ? Math.min(now, milestone.at + GATHER_MS) : now;
	const next = castAt({ ...snapshot, milestones: [] }, formAt).species;
	const target = layoutOf(snapshot, next === "starling" ? "octopus" : next, w, h, cols, formAt, loopT, assets, options);
	const centres: { point: Point; lane: number }[] = [{ point: target.arrangement.director, lane: -1 }];
	target.shown.forEach(lane => centres.push({ point: laneSpot(target, lane), lane }));
	if (target.hidden.length > 0) centres.push({ point: target.arrangement.swarm, lane: target.hidden[0]! });
	const count = options.low ? 24 : Math.round(Math.min(120, Math.max(60, (w * h) / 10)));
	const dots: { x: number; y: number; lane: number }[] = [];
	for (let k = 0; k < count; k++) {
		const centre = centres[k % centres.length]!;
		const home = { x: centre.point.x + (hash(k * 3 + 1) - 0.5) * 7, y: centre.point.y + (hash(k * 3 + 2) - 0.5) * 5 };
		const loose = { x: hash(k * 7 + 5) * w, y: hash(k * 7 + 6) * h };
		const p = milestone?.kind === "replan" ? (progress < 0.4 ? 1 - smooth(progress / 0.4) : smooth((progress - 0.4) / 0.6)) : smooth(progress);
		const swirl = motion ? Math.sin(loopT / 300 + k) * (1 - p) * 2 : 0;
		dots.push({ x: lerp(loose.x, home.x, p) + swirl, y: lerp(loose.y, home.y, p), lane: centre.lane });
	}
	return dots;
}
