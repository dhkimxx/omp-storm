/**
 * Hand-authored art for the terminal tiers (T2 half blocks and T3 braille). The screen has 2 by 4 dots per cell and
 * the smallest stage is 28 by 4 cells, so neither the baked T1 sheets (9x18 pixels per cell) nor a box filter of them
 * reads: at half-block resolution a 45-pixel ant worker is five pixels of grey mush. These masks are drawn for the
 * terminal instead. Each symbol is one dot:
 *
 *   `#` body ink, `=` a contrasting patch (an orca's white, a bee's stripe), `o` an eye or highlight, `+` a thin limb
 *   (antenna, wing, leg, tail), `.` a cut-out drawn in the background colour (owl eye holes), and space nothing.
 *
 * They are data, not a renderer: `raster.ts` samples them onto half-block pixels, `render-braille.ts` draws their dots
 * straight onto the braille canvas. One mask therefore gives both text tiers the same silhouette, and a state's cue is
 * a mark above (or beside) the head plus the ink, never a colour alone.
 */
import type { Species } from "./cast.ts";

export type TerminalRole = "director" | "worker";
/**
 * The in-place beat a painter may draw: 0 is the authored base pose, 1 and 2 are alternates that move a limb or a
 * wing inside the same silhouette. A two-pose species repeats its base at 2. The scene decides when a beat applies;
 * the art never infers motion from time or state.
 */
export type TerminalBeat = 0 | 1 | 2;
export type DotClass = "body" | "shade" | "eye" | "thin" | "hole";

/** A silhouette in dots, with the dot that sits on the individual's scene position. */
export interface DotMask {
	readonly w: number;
	readonly h: number;
	/** The anchor, in dots from the mask's top left. */
	readonly ax: number;
	readonly ay: number;
	readonly rows: readonly string[];
}

/** A dot the world draws, not an actor: ground, a sparkle, a pebble. */
export interface CueDot {
	x: number;
	y: number;
	tone: "ground" | "dim" | "rim";
}

function mask(ax: number, ay: number, rows: readonly string[]): DotMask {
	const w = rows[0]?.length ?? 0;
	for (const row of rows) if (row.length !== w) throw new Error(`terminal-art: ragged mask row ${JSON.stringify(row)}`);
	return { w, h: rows.length, ax, ay, rows };
}

/** The class of one dot, if the dot is inked. `blink` closes an owl's eyes (an eye becomes body). */
export function dotClass(sprite: DotMask, x: number, y: number, blink = false): DotClass | undefined {
	if (x < 0 || y < 0 || x >= sprite.w || y >= sprite.h) return undefined;
	switch (sprite.rows[y]![x]) {
		case "#":
			return "body";
		case "=":
			return "shade";
		case "o":
			return blink ? "body" : "eye";
		case "+":
			return "thin";
		case ".":
			// A cut-out (an owl's eye socket): painted in the background colour so result blobs cannot show through.
			return "hole";
		default:
			return undefined;
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Actors
// ---------------------------------------------------------------------------------------------------------------

/**
 * A hero mask drawn one character per T2 half-block pixel, doubled to 2x2 dots. This keeps the low-resolution
 * silhouette exact: the half-block sampler sees one dot block per designed pixel, and the braille tier gets the same
 * shape at twice the dot resolution. Anchors are in dots.
 */
function pixelMask(ax: number, ay: number, pixels: readonly string[]): DotMask {
	const w = pixels[0]?.length ?? 0;
	for (const row of pixels) if (row.length !== w) throw new Error(`terminal-art: ragged pixel mask row ${JSON.stringify(row)}`);
	const rows: string[] = [];
	for (const row of pixels) {
		let line = "";
		for (const char of row) line += char + char;
		rows.push(line, line);
	}
	return mask(ax, ay, rows);
}

/** A 16x7-pixel ant: abdomen, thorax and head are separate lobes, with two antennae and six thin legs. */
const ANT_DIRECTOR = pixelMask(16, 7, [
	"           + +  ",
	"            ##  ",
	"  #### ### #o## ",
	" #####+###+#### ",
	"  ####  ##  ### ",
	" + +   + +  + + ",
	"+   + +   +  + +",
]);
/**
 * The ant's step: the same lobes and eye, with the antennae swung forward and the legs exchanged. Every row stays
 * inside the base's ink box (0..15, 0..6), so the glyph slot and the state mark do not move.
 */
const ANT_DIRECTOR_STEP = pixelMask(16, 7, [
	"         +   +  ",
	"           ###  ",
	"  #### ### #o## ",
	" #####+###+#### ",
	"  ####  ##  ### ",
	"+  +  +  +  +  +",
	" +  +  +  +  +  ",
]);
/** A 16x7-pixel bee: broad wings above and a striped abdomen with the head and eye to the right. */
const BEE_DIRECTOR = pixelMask(16, 7, [
	"      ++ ++     ",
	"    ++++++++    ",
	"   +##==#==##+  ",
	"  ##==#==## #o# ",
	"  ##==#==## ### ",
	"   ##==#==##    ",
	"     +   +      ",
]);
/** Bee, wings raised: the wing strokes narrow and lift over the thorax; body, stripes and eye are untouched. */
const BEE_DIRECTOR_RAISED = pixelMask(16, 7, [
	"       +++      ",
	"     ++++++     ",
	"   +##==#==##+  ",
	"  ##==#==## #o# ",
	"  ##==#==## ### ",
	"   ##==#==##    ",
	"     +   +      ",
]);
/** Bee, wings tucked: the wing strokes fold into short side lines and only the antennae keep the top row inked. */
const BEE_DIRECTOR_TUCKED = pixelMask(16, 7, [
	"      + +       ",
	"    + +  + +    ",
	"   +##==#==##+  ",
	"  ##==#==## #o# ",
	"  ##==#==## ### ",
	"   ##==#==##    ",
	"     +   +      ",
]);
/** A 16x7-pixel octopus: a mantle with two eyes and five separate arms radiating to the floor. */
const OCTOPUS_DIRECTOR = pixelMask(16, 7, [
	"      ####      ",
	"    ########    ",
	"   ##o####o##   ",
	"   ##########   ",
	"   # # # # #    ",
	"  # #  #  #  #  ",
	" #   #  #  #   #",
]);
/** Octopus, tips curled: the mantle and both eyes are byte-identical; the outer arms hook up and the inner tips step in. */
const OCTOPUS_DIRECTOR_CURL = pixelMask(16, 7, [
	"      ####      ",
	"    ########    ",
	"   ##o####o##   ",
	"   ##########   ",
	"   # # # # #    ",
	" # #  #  #  # ##",
	"  #  # #  #  #  ",
]);
/** A 16x7-pixel orca: tail flukes, dorsal fin, eye and the two-tone white flank. */
const ORCA_DIRECTOR = pixelMask(16, 7, [
	"      ###       ",
	"     #####      ",
	"##  ##########  ",
	"### ########o#  ",
	" ##  ##====##   ",
	"  ##  ======    ",
	"    ##          ",
]);
/** Orca, mid-stroke: the dorsal fin leans, the tail flukes swing, the flank steps down; eye and white band stay put. */
const ORCA_DIRECTOR_SWIM = pixelMask(16, 7, [
	"        ##      ",
	"       ####     ",
	" ## ##########  ",
	"#   ########o#  ",
	"  #  ##====##   ",
	"   ## ======    ",
	"     ##         ",
]);
/** A 16x7-pixel owl: ear tufts, a broad body and two blank eye sockets. */
const OWL_DIRECTOR = pixelMask(16, 7, [
	"   ##    ##     ",
	"   ##########   ",
	"  ###..##..###  ",
	"  ###..##..###  ",
	"  ############  ",
	"   ##======##   ",
	"    ##  ##      ",
]);
/** A 16x7-pixel starling: spread wings around a small body, so the director is the bird and the flock is secondary. */
const STARLING_DIRECTOR = pixelMask(16, 7, [
	" +            + ",
	" +++   ###   ++ ",
	"++++++####++++++",
	" +++++####+++++ ",
	"      ###       ",
	"     ##         ",
	"      #         ",
]);
/** A compact 5x3-pixel ant marker: lobes in a row, antennae above, legs below. */
const ANT_WORKER = pixelMask(5, 3, [
	" + + ",
	"#####",
	"# # #",
]);
/** Ant marker, walking: antennae wide, feet together. The three lobes are unchanged. */
const ANT_WORKER_STEP = pixelMask(5, 3, [
	"+   +",
	"#####",
	" # # ",
]);
/** A compact 5x3-pixel bee marker: wings above, striped body below. */
const BEE_WORKER = pixelMask(5, 3, [
	" ++  ",
	"##=##",
	" #   ",
]);
/** Bee marker, wings raised: three wing tips across the top row, body and stripe unchanged. */
const BEE_WORKER_RAISED = pixelMask(5, 3, [
	"+ + +",
	"##=##",
	" #   ",
]);
/** Bee marker, wings tucked: one folded wing over the back, the abdomen tip lowered a pixel. */
const BEE_WORKER_TUCKED = pixelMask(5, 3, [
	"  +  ",
	"##=##",
	"  #  ",
]);
/** A compact 5x3-pixel octopus marker: a curled arm tip. */
const OCTOPUS_WORKER = pixelMask(5, 3, [
	" ### ",
	"#  ##",
	" ## #",
]);
/** Octopus marker, tip curled the other way: the mantle row is unchanged and the arm tip swings inward. */
const OCTOPUS_WORKER_CURL = pixelMask(5, 3, [
	" ### ",
	"##  #",
	" # ##",
]);
/** A compact 5x3-pixel orca marker: dorsal fin, long body, white flank. */
const ORCA_WORKER = pixelMask(5, 3, [
	"  ## ",
	"#####",
	" #=# ",
]);
/** Orca marker, mid-stroke: dorsal fin leans left and the flanks split; body and white band are unchanged. */
const ORCA_WORKER_SWIM = pixelMask(5, 3, [
	" ##  ",
	"#####",
	"# = #",
]);
/** A tiny 5x2-pixel flock bird: spread wings over a body. */
const STARLING_BIRD = pixelMask(5, 2, [
	"+   +",
	" ### ",
]);
/** The down stroke of the tiny flock bird. */
const STARLING_BIRD_DOWN = pixelMask(5, 2, [
	"     ",
	" ### ",
]);
const FALLBACK = mask(2, 2, [
	" ## ",
	"#  #",
	"#  #",
	" ## ",
]);

interface ActorArt {
	readonly director: DotMask;
	readonly worker?: DotMask;
	/** In-place beats 1 and 2; a missing second entry repeats the base (a two-pose species). */
	readonly beats?: {
		readonly director?: readonly DotMask[];
		readonly worker?: readonly DotMask[];
	};
}

const ACTORS: Readonly<Record<Species, ActorArt>> = {
	octopus: {
		director: OCTOPUS_DIRECTOR,
		worker: OCTOPUS_WORKER,
		beats: { director: [OCTOPUS_DIRECTOR_CURL], worker: [OCTOPUS_WORKER_CURL] },
	},
	bee: {
		director: BEE_DIRECTOR,
		worker: BEE_WORKER,
		beats: { director: [BEE_DIRECTOR_RAISED, BEE_DIRECTOR_TUCKED], worker: [BEE_WORKER_RAISED, BEE_WORKER_TUCKED] },
	},
	ant: {
		director: ANT_DIRECTOR,
		worker: ANT_WORKER,
		beats: { director: [ANT_DIRECTOR_STEP], worker: [ANT_WORKER_STEP] },
	},
	orca: {
		director: ORCA_DIRECTOR,
		worker: ORCA_WORKER,
		beats: { director: [ORCA_DIRECTOR_SWIM], worker: [ORCA_WORKER_SWIM] },
	},
	owl: { director: OWL_DIRECTOR },
	starling: { director: STARLING_DIRECTOR, worker: STARLING_BIRD },
};

/**
 * The silhouette for a species' actor at `beat`; the owl has no workers. Undefined is honest: nothing is drawn for it.
 * Beat 0 (the default) is the authored base, and a species with one alternate repeats it at beat 2. Every pose of a
 * role keeps the base's declared box, ink boundary and anchor, so a glyph slot, piece or state mark never moves.
 */
export function actorMask(species: Species, role: TerminalRole, beat: TerminalBeat = 0): DotMask | undefined {
	const actor = ACTORS[species];
	const base = role === "director" ? actor.director : actor.worker;
	if (beat === 0) return base;
	const beats = beat === 1 ? actor.beats?.[role]?.[0] : actor.beats?.[role]?.[1];
	return beats ?? base;
}

/** The neutral mark drawn when a scene asks for a role the species does not have (never a made-up animal). */
export function fallbackMask(): DotMask {
	return FALLBACK;
}

/** A flock bird; the alternate beat raises or drops the wings. */
export function birdMask(down: boolean): DotMask {
	return down ? STARLING_BIRD_DOWN : STARLING_BIRD;
}

// ---------------------------------------------------------------------------------------------------------------
// State marks (above the head, so the face is never covered)
// ---------------------------------------------------------------------------------------------------------------

export type StateMark = "wait" | "blocked" | "accepted" | "retained" | "review" | "unmet" | "excluded" | "work";

const MARKS: Readonly<Record<Exclude<StateMark, "work">, DotMask>> = {
	wait: mask(1, 0, [
		"# #",
		"# #",
		"# #",
	]),
	blocked: mask(2, 0, [
		"#  #",
		" ## ",
		"#  #",
	]),
	accepted: mask(1, 0, [
		" # ",
		"# #",
		" # ",
	]),
	retained: mask(1, 0, [
		"#  ",
		" # ",
		"  #",
	]),
	review: mask(1, 0, [
		" # ",
		"###",
		" # ",
	]),
	unmet: mask(1, 0, [
		"# #",
		" # ",
		"# #",
	]),
	excluded: mask(1, 0, [
		"   ",
		"###",
	]),
};

/** The mark above an individual's head for its state; `work` has none (the motion ticks are not a state). */
export function stateMark(mark: StateMark): DotMask | undefined {
	return mark === "work" ? undefined : MARKS[mark];
}

/** The mark of a lane or director state, or `work`. Retained acceptance is a different fact from integration. */
export function markOf(state: string | undefined, retained: boolean, blocked: boolean, amber: boolean): StateMark {
	if (amber) return "wait";
	if (blocked || state === "blocked" || state === "refused") return "blocked";
	if (state === "accepted") return retained ? "retained" : "accepted";
	if (state === "unmet") return "unmet";
	if (state === "excluded" || state === "idle") return "excluded";
	if (state === "submitted" || state === "reviewing") return "review";
	if (state === "reserved" || state === "waiting") return "wait";
	return "work";
}

/** The mark's dot position above a mask anchored at (x, y) in dots, or beside the head when the stage has no top row left. */
export function markAt(sprite: DotMask, x: number, y: number, mark: DotMask): { x: number; y: number } {
	const top = y - sprite.ay;
	const above = top - mark.h - 1;
	return above >= 0
		? { x: x - sprite.ax + Math.max(0, Math.floor((sprite.w - mark.w) / 2)), y: above }
		: { x: x - sprite.ax + sprite.w + 1, y: top + 1 };
}

// ---------------------------------------------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------------------------------------------

const PIECES = {
	pending: mask(2, 2, [
		"    ",
		" ## ",
		" ## ",
		"    ",
	]),
	reviewable: mask(2, 2, [
		"####",
		"#  #",
		"#  #",
		"####",
	]),
	accepted: mask(2, 2, [
		" ## ",
		"####",
		"####",
		" ## ",
	]),
	retained: mask(2, 2, [
		" ## ",
		"#  #",
		"#  #",
		" ## ",
	]),
	unmet: mask(2, 2, [
		"#  #",
		" ## ",
		" ## ",
		"#  #",
	]),
	excluded: mask(2, 2, [
		"    ",
		"####",
		"    ",
		"    ",
	]),
} as const;

export type PieceLook = keyof typeof PIECES;

/** A result fragment's shape: integrated acceptance is filled, a retained one is only an outline. */
export function pieceMask(look: PieceLook): DotMask {
	return PIECES[look];
}

export function pieceLookOf(state: string, excluded: boolean, retained: boolean): PieceLook {
	if (excluded) return "excluded";
	if (state === "accepted") return retained ? "retained" : "accepted";
	if (state === "unmet") return "unmet";
	if (state === "reviewable") return "reviewable";
	return "pending";
}

/** The first `max` marks of a result cluster, in the order a reader cares about them. */
export function clusterLooks(counts: Readonly<Record<Exclude<PieceLook, "retained">, number>>, max = 5): PieceLook[] {
	const order: readonly Exclude<PieceLook, "retained">[] = ["unmet", "accepted", "reviewable", "pending", "excluded"];
	const out: PieceLook[] = [];
	for (const look of order) {
		for (let i = 0; i < counts[look] && out.length < max; i++) out.push(look);
	}
	return out;
}

/** The dot offsets a cluster's marks take around its centre; the ring is small enough for a 28x4 stage. */
export const CLUSTER_SPOTS = [{ x: -3, y: -1 }, { x: 2, y: -1 }, { x: -1, y: 2 }, { x: 3, y: 2 }, { x: -4, y: 2 }] as const;

// ---------------------------------------------------------------------------------------------------------------
// The world: ground and sparse background cues, hand placed for the smallest stage
// ---------------------------------------------------------------------------------------------------------------

/** The species' ground cue in dots: a readable floor, not a texture. */
export function groundDots(species: Species, w: number, h: number): CueDot[] {
	const out: CueDot[] = [];
	const floor = h - 1;
	switch (species) {
		case "orca":
			// A broken water line above the pod, not a bright border under it.
			for (let x = 0; x < w; x++) if (x % 4 === 1 || x % 4 === 2) out.push({ x, y: 0, tone: "ground" });
			break;
		case "owl":
			// One thin branch under the hero, not a forest behind it.
			for (let x = Math.floor(w * 0.18); x < Math.ceil(w * 0.82); x += 2) out.push({ x, y: floor, tone: "ground" });
			out.push({ x: Math.floor(w * 0.18) - 1, y: floor - 1, tone: "dim" }, { x: Math.ceil(w * 0.82), y: floor - 1, tone: "dim" });
			break;
		case "ant":
			// Soil ticks under the hero's feet; the ant itself carries the species cue.
			for (let x = 0; x < w; x += 3) out.push({ x, y: floor, tone: "ground" });
			for (let x = 1; x < w; x += 7) out.push({ x, y: floor - 1, tone: "dim" });
			break;
		case "bee":
			// A meadow: a dim line and three little flowers.
			for (let x = 1; x < w; x += 3) out.push({ x, y: floor, tone: "ground" });
			for (const at of [0.2, 0.55, 0.82]) {
				const x = Math.min(w - 1, Math.floor(w * at));
				out.push({ x, y: h - 3, tone: "rim" }, { x: x - 1, y: h - 4, tone: "dim" }, { x: x + 1, y: h - 4, tone: "dim" });
			}
			break;
		case "octopus":
			// A seabed with bubbles above it.
			for (let x = 0; x < w; x += 3) out.push({ x, y: floor, tone: "ground" });
			for (let x = 2; x < w; x += 9) out.push({ x, y: h - 4, tone: "dim" }, { x: x + 1, y: h - 6, tone: "dim" });
			break;
		case "starling":
			// A dusk horizon: only the far dashes, so the flock stays the subject.
			for (let x = 0; x < w; x += 4) out.push({ x, y: floor, tone: "dim" });
			break;
	}
	return out;
}

/** Stars, bubbles, soil layers and wave spray behind the actors: a few dots, never a texture or coarse rain. */
export function backgroundDots(species: Species, w: number, h: number, phase: number): CueDot[] {
	const out: CueDot[] = [];
	const at = (k: number): number => (Math.imul(k, 1103515245) + 12345) >>> 16;
	switch (species) {
		case "octopus":
			for (let k = 0; k < Math.max(3, Math.floor(w / 12)); k++) {
				const x = at(k * 3 + 1) % Math.max(1, w);
				const y = h - 3 - ((at(k * 3 + 2) + phase) % Math.max(1, h - 4));
				out.push({ x, y, tone: "dim" });
			}
			break;
		case "bee":
			for (let k = 0; k < Math.max(3, Math.floor(w / 10)); k++) {
				const x = at(k * 5 + 1) % Math.max(1, w);
				const y = 1 + (at(k * 5 + 2) % Math.max(1, h - 6));
				out.push({ x, y, tone: "dim" });
			}
			break;
		case "ant":
			for (let y = Math.floor(h * 0.55); y < h - 2; y += 3) {
				for (let x = (y % 2) * 2; x < w; x += 7) out.push({ x, y, tone: "dim" });
			}
			break;
		case "orca":
			for (let k = 0; k < 4; k++) out.push({ x: (at(k * 7 + 3) % Math.max(1, w)), y: 1 + (at(k * 7 + 4) % Math.max(1, Math.max(1, h - 4))), tone: "dim" });
			break;
		case "owl":
		case "starling":
			for (let k = 0; k < Math.max(4, Math.floor(w / 8)); k++) {
				const x = at(k * 9 + 1) % Math.max(1, w);
				const y = at(k * 9 + 2) % Math.max(1, Math.floor(h * 0.7));
				if ((k + phase) % 3 !== 0) out.push({ x, y, tone: "dim" });
			}
			break;
	}
	return out;
}
