/**
 * Hand-authored art for the terminal tiers (T2 half blocks and T3 braille). The screen has 2 by 4 dots per cell and
 * the smallest stage is 28 by 4 cells, so neither the baked T1 sheets (9x18 pixels per cell) nor a box filter of them
 * reads: at half-block resolution a 45-pixel ant worker is five pixels of grey mush. These masks are drawn for the
 * terminal instead. Each symbol is one dot:
 *
 *   `#` body ink, `=` a contrasting patch (an orca's white, a bee's stripe), `o` an eye (a director's eye is a 2x2
 *   dot block, so a blink is visible), `+` a thin limb (antenna, wing, leg, tail), `.` a cut-out drawn in the
 *   background colour (owl eye holes), and space nothing.
 *
 * They are data, not a renderer: `raster.ts` samples them onto half-block pixels, `render-braille.ts` draws their dots
 * straight onto the braille canvas. One mask therefore gives both text tiers the same silhouette, and a state's cue is
 * a mark above (or beside) the head plus the ink, never a colour alone.
 */
import type { Species } from "./cast.ts";

export type TerminalRole = "director" | "worker";
/**
 * The in-place beat a painter may draw: 0 is the authored base pose, 1 and 2 are alternates that move a limb or a
 * wing inside the same silhouette. A species without alternates repeats its base at 1 and 2. The scene decides when a
 * beat applies; the art never infers motion from time or state.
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

/** Class of an inked dot. A blink replaces the eye and its socket cut-out with the eyelid's body ink. */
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
			return blink ? "body" : "hole";
		default:
			return undefined;
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Actors
// ---------------------------------------------------------------------------------------------------------------

/**
 * Every silhouette below is authored directly on the terminal's dot grid, not doubled from a pixel sheet: a director
 * is 32x14 dots, a compact worker 10x6 and a flock bird 10x4. One T2 half-block pixel samples a 2x2 dot block, and one
 * braille cell holds 2x4 dots, so the same rows serve both text tiers. Anchors are dot positions.
 */
/**
 * A 32x14-dot ant, facing right: a heavy gaster, a thin waist, a small thorax and a head with a 2x2 eye.
 * Two feelers reach forward and three broad legs form a planted tripod. The body and feelers stay fixed;
 * the middle foot braces while the outside legs reach and push along the same floor.
 */
const ANT_DIRECTOR = mask(16, 7, [
	"                         +++ +++",
	"                        +   +   ",
	"                        + ++    ",
	"                        ####    ",
	"     ####              #####oo  ",
	"   ########     #####  #####oo# ",
	" ###########   ####### ######## ",
	"############++ #######++####### ",
	"############++ ######+++######  ",
	" ###########  +++#++#+++ ###    ",
	"  ######### ++++  ++  ++++      ",
	"    ######++++    ++    ++++    ",
	"          ++      ++      ++    ",
	"        ++++      ++      ++++  ",
]);
/** Ant, reach: the front foot plants forward as the rear leg folds under the waist. */
const ANT_DIRECTOR_STEP = mask(16, 7, [
	"                         +++ +++",
	"                        +   +   ",
	"                        + ++    ",
	"                        ####    ",
	"     ####              #####oo  ",
	"   ########     #####  #####oo# ",
	" ###########   ####### ######## ",
	"############++ #######++####### ",
	"############++ ######+++######  ",
	" ###########  +++#++#+++ ###    ",
	"  #########   +++ ++  ++++      ",
	"    ######  ++++  ++    +++++   ",
	"            ++    ++        ++  ",
	"            ++    ++        ++++",
]);
/** Ant, push: the rear foot extends back while the front leg folds under the head. */
const ANT_DIRECTOR_STRIDE = mask(16, 7, [
	"                         +++ +++",
	"                        +   +   ",
	"                        + ++    ",
	"                        ####    ",
	"     ####              #####oo  ",
	"   ########     #####  #####oo# ",
	" ###########   ####### ######## ",
	"############++ #######++####### ",
	"############++ ######+++######  ",
	" ###########  +++#++#+++ ###    ",
	"  ######### ++++  ++  +++       ",
	"    ######+++     ++  ++++      ",
	"        +++       ++    ++      ",
	"      ++++        ++    ++++    ",
]);

/**
 * A 32x14-dot bee, facing right: a tapered abdomen with three shade stripes, a thorax, a head with a 2x2 eye,
 * and two wings fanning back from the thorax. The abdomen, stripes, head and eye never move.
 */
const BEE_DIRECTOR = mask(16, 7, [
	"                             +++",
	"   ++++        ++++         +   ",
	"  +++++++     ++++++      ++    ",
	"    +++++++     +++++   #+###   ",
	"     ##==#+++++ ###### ######## ",
	"  #==##==##== +#############oo# ",
	"###==##==##==###############oo# ",
	"###==##==##==################## ",
	"###==##==##==#################  ",
	" ##==##==##==########## #####   ",
	"   ==##==##==   +##+#+          ",
	"      #==##     +  +  +         ",
	"               +   +   +        ",
	"              +    +    +       ",
]);
/** Bee, upstroke: the two wings lift and draw closer to the thorax. */
const BEE_DIRECTOR_RAISED = mask(16, 7, [
	"         +++     +++         +++",
	"        +++++    ++++       +   ",
	"         +++++    ++++    ++    ",
	"           ++++   ++++  #+###   ",
	"     ##==#   +++###### ######## ",
	"  #==##==##==  #############oo# ",
	"###==##==##==###############oo# ",
	"###==##==##==################## ",
	"###==##==##==#################  ",
	" ##==##==##==########## #####   ",
	"   ==##==##==   +##+#+          ",
	"      #==##     +  +  +         ",
	"               +   +   +        ",
	"              +    +    +       ",
]);
/** Bee, downstroke: the two wings sweep back, with a gap between their tips. */
const BEE_DIRECTOR_TUCKED = mask(16, 7, [
	"                             +++",
	" +++++        +++++         +   ",
	" +++++++      ++++++      ++    ",
	"   ++++++++   ++++++++  #+###   ",
	"     ##==#+++++ ###### ######## ",
	"  #==##==##== +#############oo# ",
	"###==##==##==###############oo# ",
	"###==##==##==################## ",
	"###==##==##==#################  ",
	" ##==##==##==########## #####   ",
	"   ==##==##==   +##+#+          ",
	"      #==##     +  +  +         ",
	"               +   +   +        ",
	"              +    +    +       ",
]);

/**
 * A 32x14-dot octopus: a domed mantle with two 2x2 eyes and five separated, two-dot arms bending to the floor.
 * The mantle and both eyes are byte-identical in every pose; only the arms change.
 */
const OCTOPUS_DIRECTOR = mask(16, 7, [
	"            ########            ",
	"         ##############         ",
	"       ##################       ",
	"      ####oo########oo####      ",
	"     #####oo########oo#####     ",
	"     ######################     ",
	"      ####################      ",
	"        ################        ",
	"        #################       ",
	"       ###  ##  #   ## ###      ",
	"     ####  ###  #   ### ####    ",
	"    ###   ###   #    ##   ###   ",
	"  ###   ###     #     ##   ###  ",
	" ###   ####    ##      ##   ### ",
]);
/** Octopus, tips curled: the outer arms hook up and inward; the mantle and eyes are unchanged. */
const OCTOPUS_DIRECTOR_CURL = mask(16, 7, [
	"            ########            ",
	"         ##############         ",
	"       ##################       ",
	"      ####oo########oo####      ",
	"     #####oo########oo#####     ",
	"     ######################     ",
	"      ####################      ",
	"        ################        ",
	"       ##################       ",
	"    ##########  #   ## ###    # ",
	"  ##### ####    ##  ###  ###### ",
	" ###   ###       ##  ###  ##### ",
	" #    ###        ##   ####      ",
	"     ##           #     ####    ",
]);
/** Octopus, tips swept: the arms trail the other way, still separated and bent; the mantle and eyes are unchanged. */
const OCTOPUS_DIRECTOR_SWEEP = mask(16, 7, [
	"            ########            ",
	"         ##############         ",
	"       ##################       ",
	"      ####oo########oo####      ",
	"     #####oo########oo#####     ",
	"     ######################     ",
	"      ####################      ",
	"        ################        ",
	"         ################       ",
	"        ##  ##  #   #  ####     ",
	"      ###  ##  ##   ##  #####   ",
	"    #### ###  ##     #     ###  ",
	"  ####  ###  ##      ##     ### ",
	" #### ####  ##        ##     ## ",
]);

/**
 * A 32x14-dot orca, facing right: tail flukes on the left, a swept dorsal fin, a long body, a 2x2 eye and the
 * white saddle patch. The body, saddle and eye are fixed; the flukes, fin and flipper take the three strokes.
 */
const ORCA_DIRECTOR = mask(16, 7, [
	"                #               ",
	"                ##              ",
	"###            ####             ",
	"###           ######            ",
	" ####       ################    ",
	"   ###    ##################oo  ",
	"    ########################oo##",
	"     #####=======###############",
	"     #####=======############## ",
	"    ###  ##=====##########====  ",
	"  ####     #############===     ",
	"####          ##########        ",
	"###                  ##         ",
	"                    # #         ",
]);
/** Orca, upstroke: the flukes swing up and the dorsal fin leans forward; body, saddle and eye are unchanged. */
const ORCA_DIRECTOR_SWIM = mask(16, 7, [
	"###              #              ",
	"####            ###             ",
	"  ###           ####            ",
	"    ##         ######           ",
	"     ##     ################    ",
	"     ##   ##################oo  ",
	"############################oo##",
	"##########=======###############",
	"      ####=======############## ",
	"         ##=====##########====  ",
	"           #############===     ",
	"              ##########        ",
	"                     ###        ",
	"                     # #        ",
]);
/** Orca, downstroke: the flukes swing down and the fin trails; body, saddle and eye are unchanged. */
const ORCA_DIRECTOR_DIVE = mask(16, 7, [
	"               #                ",
	"               ##               ",
	"              ####              ",
	"              #####             ",
	"            ################    ",
	"          ##################oo  ",
	"      ######################oo##",
	"      ####=======###############",
	"  ########=======############## ",
	"######## ##=====##########====  ",
	"###  ##    #############===     ",
	"    ##        ##########        ",
	"  ####              ##          ",
	"####               # #          ",
]);

/**
 * A 32x14-dot owl: ear tufts, a broad body, two round cut-out sockets each holding a 2x2 eye, a beak and
 * branch-ready talons. The owl blinks in place, closing both sockets around the pupils.
 */
const OWL_DIRECTOR = mask(16, 7, [
	"       ##              ##       ",
	"      ####            ####      ",
	"     ######################     ",
	"    ########################    ",
	"    #####....######....#####    ",
	"    ####.####.####.####.####    ",
	"    ####.#oo#.####.#oo#.####    ",
	"    ####.#oo#.####.#oo#.####    ",
	"     ###.####.##=#.####.###     ",
	"      ###....###=##....###      ",
	"       ##################       ",
	"        ################        ",
	"          ##++####++##          ",
	"            ++####++            ",
]);
/**
 * A 32x14-dot starling: a small body and head with a 2x2 eye, a tail and four thin wing strokes spread wide.
 * The director is the bird; the flock birds are 10x4 dots and stay visually secondary.
 */
const STARLING_DIRECTOR = mask(16, 7, [
	"                                ",
	"                                ",
	"   ++                      +++  ",
	"+++  ++++               +++  +++",
	"         +++          ++        ",
	"    ++++++ ++ #########+++++    ",
	"  ++     +++########oo#+    ++  ",
	"           #########oo###       ",
	"           ###########          ",
	"       ##############           ",
	"      #####   #####             ",
	"     ####                       ",
	"                                ",
	"                                ",
]);
/** A compact 10x6-dot ant mark: gaster, waist, thorax and head with an eye, two feelers and stepping legs. */
const ANT_WORKER = mask(5, 3, [
	"       + +",
	"       ###",
	"### ####o#",
	"### ### ##",
	" ## ###++ ",
	"++  ++  ++",
]);
/** Ant mark, reach: the front leg folds in while the other two feet brace. */
const ANT_WORKER_STEP = mask(5, 3, [
	"       + +",
	"       ###",
	"### ####o#",
	"### ### ##",
	" ## ###++ ",
	"++  ++ ++ ",
]);
/** Ant mark, push: the rear leg folds in while the other two feet brace. */
const ANT_WORKER_STRIDE = mask(5, 3, [
	"       + +",
	"       ###",
	"### ####o#",
	"### ### ##",
	" ## ###++ ",
	" ++ ++  ++",
]);
/** A compact 10x6-dot bee mark: two separated wings, muted stripes and one bright accent. */
const BEE_WORKER = mask(5, 3, [
	"++  ++   +",
	" +   +  + ",
	"##=##+##o#",
	" #+##+### ",
	"  +       ",
	" +        ",
]);
/** Bee mark, upstroke: both wings lift toward the thorax. */
const BEE_WORKER_RAISED = mask(5, 3, [
	"  ++  ++ +",
	"  +   + + ",
	"##=##+##o#",
	" #+##+### ",
	"  +       ",
	" +        ",
]);
/** Bee mark, downstroke: the rear wing sweeps back while the front wing stays close to the thorax. */
const BEE_WORKER_TUCKED = mask(5, 3, [
	"++    ++ +",
	"+    ++ + ",
	"##=##+##o#",
	" #+##+### ",
	"  +       ",
	" +        ",
]);
/** A compact 10x6-dot octopus mark: a mantle with two eyes and three bent arms. */
const OCTOPUS_WORKER = mask(5, 3, [
	"   ####   ",
	"  #o##o#  ",
	"  ######  ",
	"   #####  ",
	" ## #   # ",
	"#  #     #",
]);
/** Octopus mark, middle arm curled right; the mantle and both eyes are unchanged. */
const OCTOPUS_WORKER_CURL = mask(5, 3, [
	"   ####   ",
	"  #o##o#  ",
	"  ######  ",
	"   #####  ",
	" ##   # # ",
	"#     #  #",
]);
/** Octopus mark, left arm raised and the middle arm tucked; the mantle and both eyes are unchanged. */
const OCTOPUS_WORKER_REACH = mask(5, 3, [
	"   ####   ",
	"  #o##o#  ",
	" #######  ",
	"#  #####  ",
	"#    #  # ",
	"     #   #",
]);
/** A compact 10x6-dot orca mark: flukes, dorsal fin, a small white flank highlight and an eye. */
const ORCA_WORKER = mask(5, 3, [
	"    #     ",
	"     #    ",
	"#######o# ",
	" ####=### ",
	"# ######  ",
	"    #     ",
]);
/** Orca mark, upstroke: the flukes lift and the fin leans forward; body, patch and eye are unchanged. */
const ORCA_WORKER_SWIM = mask(5, 3, [
	"  #       ",
	"#  #      ",
	"#######o# ",
	"#####=### ",
	"  ######  ",
	"     #    ",
]);
/** Orca mark, downstroke: the flukes drop and the fin trails; body, patch and eye are unchanged. */
const ORCA_WORKER_DIVE = mask(5, 3, [
	"      #   ",
	"      #   ",
	" ######o# ",
	"#####=### ",
	"# ######  ",
	"#  #      ",
]);
/** A 10x4-dot flock bird, wings up. */
const STARLING_BIRD_UP = mask(5, 2, [
	"++++++ +++",
	"   +++++  ",
	"    ###   ",
	"          ",
]);
/** The same flock bird, wings down: both beats are a full wing stroke, not a one-dot bob. */
const STARLING_BIRD_DOWN = mask(5, 2, [
	"          ",
	"    ###   ",
	"   +++++  ",
	"++++++ +++",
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
	/** In-place beats 1 and 2; a missing entry repeats the base (the owl and the starling hold one pose). */
	readonly beats?: {
		readonly director?: readonly DotMask[];
		readonly worker?: readonly DotMask[];
	};
}

const ACTORS: Readonly<Record<Species, ActorArt>> = {
	octopus: {
		director: OCTOPUS_DIRECTOR,
		worker: OCTOPUS_WORKER,
		beats: { director: [OCTOPUS_DIRECTOR_CURL, OCTOPUS_DIRECTOR_SWEEP], worker: [OCTOPUS_WORKER_CURL, OCTOPUS_WORKER_REACH] },
	},
	bee: {
		director: BEE_DIRECTOR,
		worker: BEE_WORKER,
		beats: { director: [BEE_DIRECTOR_RAISED, BEE_DIRECTOR_TUCKED], worker: [BEE_WORKER_RAISED, BEE_WORKER_TUCKED] },
	},
	ant: {
		director: ANT_DIRECTOR,
		worker: ANT_WORKER,
		beats: { director: [ANT_DIRECTOR_STEP, ANT_DIRECTOR_STRIDE], worker: [ANT_WORKER_STEP, ANT_WORKER_STRIDE] },
	},
	orca: {
		director: ORCA_DIRECTOR,
		worker: ORCA_WORKER,
		beats: { director: [ORCA_DIRECTOR_SWIM, ORCA_DIRECTOR_DIVE], worker: [ORCA_WORKER_SWIM, ORCA_WORKER_DIVE] },
	},
	owl: { director: OWL_DIRECTOR },
	starling: { director: STARLING_DIRECTOR, worker: STARLING_BIRD_UP },
};


/**
 * The silhouette for a species' actor at `beat`; the owl has no workers. Undefined is honest: nothing is drawn for it.
 * Beat 0 (the default) is the authored base. The four working species have two more poses, and the owl and starling
 * repeat the base. Every pose keeps the base's declared box, ink boundary, anchor and eye, so a glyph slot, piece,
 * state mark or blink never shifts.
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

/** A flock bird; the two beats are full up and down wing strokes, and the flock is not the hero art. */
export function birdMask(down: boolean): DotMask {
	return down ? STARLING_BIRD_DOWN : STARLING_BIRD_UP;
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

/** Two dots are one half-block pixel. A dormant world always uses its unshifted layout. */
function leftDrift(step: number | undefined, offset: number): number {
	return step === undefined ? 0 : ((step + offset) % 4) * 2;
}

/** One ground landmark, not a floor texture. Only the water surface moves with the backdrop. */
export function groundDots(species: Species, w: number, h: number, step?: number): CueDot[] {
	const out: CueDot[] = [];
	const floor = h - 1;
	const place = (x: number, y: number, tone: CueDot["tone"]): void => {
		const ix = Math.round(x);
		const iy = Math.round(y);
		if (ix >= 0 && iy >= 0 && ix < w && iy < h) out.push({ x: ix, y: iy, tone });
	};
	switch (species) {
		case "ant": {
			// Short furrows off to the right, with clear floor between them and the director's feet.
			const from = Math.round(w * 0.82);
			const to = Math.round(w * 0.94);
			for (let x = from; x < to; x += 4) {
				place(x, floor, "ground");
				place(x + 1, floor, "ground");
			}
			place(from - 2, floor - 2, "dim");
			place(to + 2, floor - 2, "dim");
			break;
		}
		case "bee": {
			// A meadow: one flower on each side and a short grass dash between them.
			const flower = (x: number): void => {
				place(x, floor, "dim");
				place(x, floor - 1, "dim");
				place(x - 1, floor - 2, "rim");
				place(x, floor - 3, "rim");
				place(x + 1, floor - 2, "rim");
			};
			flower(Math.round(w * 0.18));
			flower(Math.round(w * 0.74));
			for (let x = Math.round(w * 0.42); x <= Math.round(w * 0.52); x += 4) place(x, floor, "ground");
			break;
		}
		case "octopus": {
			// Two water ripples on the seabed.
			const ripple = (x: number): void => {
				place(x, floor, "ground");
				place(x + 1, floor - 1, "ground");
				place(x + 2, floor, "ground");
				place(x + 3, floor - 1, "dim");
				place(x + 4, floor, "ground");
			};
			ripple(Math.round(w * 0.12));
			ripple(Math.round(w * 0.62));
			break;
		}
		case "orca": {
			// Keep both crests on the top terminal row, drifting left in different phases.
			const crest = (x: number): void => {
				place(x, 2, "ground");
				place(x + 1, 1, "ground");
				place(x + 2, 2, "ground");
			};
			crest(Math.round(w * 0.12) - leftDrift(step, 0));
			crest(Math.round(w * 0.62) - leftDrift(step, 2));
			break;
		}
		case "owl": {
			// One branch under the hero and a twig at each end, so the talons have something to grip.
			const from = Math.round(w * 0.16);
			const to = Math.round(w * 0.58);
			for (let x = from; x <= to; x += 2) place(x, floor, "ground");
			place(from, floor - 1, "dim");
			place(from + 1, floor - 2, "dim");
			place(to, floor - 1, "dim");
			place(to - 1, floor - 2, "dim");
			break;
		}
		case "starling": {
			// A dusk horizon: three far dashes, so the flock stays the subject.
			for (const share of [0.08, 0.38, 0.72]) {
				const x = Math.round(w * share);
				place(x, floor, "dim");
				place(x + 1, floor, "dim");
			}
			break;
		}
	}
	return out;
}

/** A few world-specific specks behind the actors: pollen, a bubble trail, dusk stars. Never a texture or coarse rain. */
export function backgroundDots(species: Species, w: number, h: number, step?: number): CueDot[] {
	const out: CueDot[] = [];
	const floor = h - 1;
	const place = (x: number, y: number, tone: CueDot["tone"]): void => {
		const ix = Math.round(x);
		const iy = Math.round(y);
		if (ix >= 0 && iy >= 0 && ix < w && iy < h) out.push({ x: ix, y: iy, tone });
	};
	switch (species) {
		case "ant":
			// Soil grains at the edges of the burrow.
			place(w * 0.1, floor - 4, "dim");
			place(w * 0.86, floor - 3, "dim");
			place(w * 0.3, floor - 6, "dim");
			break;
		case "bee": {
			// Pollen crosses the open air above the meadow, all on one terminal row.
			const wind = w >= 64 ? step : undefined;
			place(w * 0.10 - leftDrift(wind, 0), 1, "dim");
			place(w * 0.60 - leftDrift(wind, 1), 2, "dim");
			place(w - 2 - leftDrift(wind, 2), 3, "dim");
			break;
		}
		case "octopus": {
			// Rise by a full block pixel, just clear of the widest worker slot in a roomy view.
			const wide = w >= 64;
			const x = wide ? w - 1 : Math.round(w * 0.88);
			const rise = wide ? step ?? 0 : 0;
			for (let k = 0; k < 3; k++) place(x, floor - 2 - ((rise + k * 2) % 5) * 2, "dim");
			break;
		}
		case "orca":
			// Spray above the two crests.
			place(w * 0.2, 4, "dim");
			place(w * 0.7, 3, "dim");
			place(w * 0.44, 5, "dim");
			break;
		case "owl":
			// Three fixed dusk stars; the owl itself still blinks without moving.
			place(w * 0.1, 2, "dim");
			place(w * 0.5, 1, "dim");
			place(w * 0.9, 3, "dim");
			break;
		case "starling":
			// The far dusk sky, a few stars only.
			place(w * 0.06, 1, "dim");
			place(w * 0.5, 1, "dim");
			place(w * 0.94, 2, "dim");
			break;
	}
	return out;
}
