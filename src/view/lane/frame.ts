/**
 * The lane view: glue between the layout, the canvas and the effects.
 *
 *   layout (layout.ts)     ->  Scene
 *   Canvas (canvas.ts)     <-  paint (effects.ts)
 *   canvas.rows(colour)    ->  the lines
 *
 * The widget calls this about twelve times a second for as long as a run lasts, so a frame does no work that an earlier
 * frame of the same snapshot already did: the layout and, for a still picture, the finished rows are kept from the last
 * call, and the canvas is reused while its size and look stay the same. The snapshot is therefore treated as
 * immutable: change it and hand over a new object.
 */
import { Canvas } from "./canvas.ts";
import { lookOf } from "./colour.ts";
import { liveliness, paint } from "./effects.ts";
import { layout } from "./layout.ts";
import type { LaneSnapshot } from "./model.ts";
import type { Scene } from "./scene.ts";
import { STAGE_MIN_ROWS, stageFrame } from "../stage/render-braille.ts";
import { stageBusy } from "../stage/sequencer.ts";
import { stageCellsFrame } from "../stage/render-pixels.ts";
import type { StageCellMode } from "../stage/quadrants.ts";
import { stageBlinkDelay } from "../stage/scene.ts";

/** Below this width the widget does not draw the lane view at all. */
export const LANE_MIN_COLUMNS = 60;

export interface LaneFrameOptions {
	motion: boolean;
	maxRows: number;
	colour: "truecolor" | "256";
	dark: boolean;
	cells?: StageCellMode;
	/** False: the graph alone, never the stage (the user's view choice). Absent: the stage wherever it fits. */
	stage?: boolean;
}

interface Memo {
	snapshot: LaneSnapshot;
	cols: number;
	maxRows: number;
	scene: Scene;
	/** The finished rows of a still picture; absent once `t` mattered. */
	rows?: { colour: LaneFrameOptions["colour"]; dark: boolean; lines: readonly string[] } | undefined;
}

let memo: Memo | undefined;
let canvas: Canvas | undefined;

/**
 * The trunk row, lane rows and the optional summary row: at most `maxRows` strings, each exactly `cols` cells wide.
 * `t` is animation time in ms; with `motion` false the picture does not depend on `t`.
 * Below `LANE_MIN_COLUMNS` there is nothing to draw and the result is empty.
 */
export function laneFrame(snapshot: LaneSnapshot, cols: number, t: number, options: LaneFrameOptions): readonly string[] {
	const width = Math.floor(cols);
	const maxRows = Math.floor(options.maxRows);
	if (!(width >= LANE_MIN_COLUMNS) || !(maxRows >= 1)) return [];

	if (memo === undefined || memo.snapshot !== snapshot || memo.cols !== width || memo.maxRows !== maxRows) {
		memo = { snapshot, cols: width, maxRows, scene: layout(snapshot, width, maxRows) };
	}
	const still = !options.motion;
	const kept = memo.rows;
	if (still && kept !== undefined && kept.colour === options.colour && kept.dark === options.dark) return kept.lines;

	const { scene } = memo;
	if (canvas === undefined || canvas.cw !== width || canvas.ch !== scene.rows || canvas.look.dark !== options.dark) {
		canvas = new Canvas(width, scene.rows, lookOf(options.dark));
	} else {
		canvas.clear();
	}
	paint(scene, canvas, t, options.motion);
	const lines = canvas.rows(options.colour);
	memo.rows = still ? { colour: options.colour, dark: options.dark, lines } : undefined;
	return lines;
}

/** "full": things move every frame; "slow": only a slow pulse (waiting for the user); "still": nothing moves. */
export function laneLiveliness(snapshot: LaneSnapshot): "full" | "slow" | "still" {
	return liveliness(snapshot);
}

/** The stage takes this share of the lane view's width, clamped to the columns below. */
const STAGE_SHARE = 0.3;
export const STAGE_MIN_COLUMNS = 28;
export const STAGE_MAX_COLUMNS = 48;
/** A crowded lane set will fold, so the graph must keep this many columns before the stage may take any: the semantic
 * picture (distinct names, state words, the time axis) comes before the decoration. The image tier keeps one more for a
 * direct placement's spare cell. */
const STAGE_GRAPH_CROWDED = 76;
const STAGE_GRAPH_CROWDED_T1 = 80;

export type LaneTier = "t1" | "t2" | "t3";

/** The stage's columns on a lane view `cols` wide; 0 when the graph beside it would be narrower than the lane view's minimum. */
export function stageColumns(cols: number): number {
	const width = Math.floor(cols);
	const stage = Math.min(STAGE_MAX_COLUMNS, Math.max(STAGE_MIN_COLUMNS, Math.round(width * STAGE_SHARE)));
	return width - stage - 1 >= LANE_MIN_COLUMNS ? stage : 0;
}

/** Where the stage and the graph sit in a lane view `cols` wide, and the graph's rows; undefined without a stage. */
export interface LaneViewParts {
	stageCols: number;
	graphCols: number;
	/** The stage picture's rows. Graph rows past them sit below the picture, behind a blank stage column. */
	rows: number;
	graph: readonly string[];
}

/**
 * The stage's columns when it is actually placed at `cols`: 0 when the view choice has no stage (`shown` false) or the
 * graph would lose semantic information. A crowded lane set (more lanes than rows, so it folds) keeps
 * `STAGE_GRAPH_CROWDED` columns for the graph; sparse pictures keep the earlier breakpoint, where the full director
 * phase already fits beside the stage.
 */
function stageFit(snapshot: LaneSnapshot, cols: number, maxRows: number, tier: LaneTier, shown = true): number {
	if (!shown) return 0;
	const width = Math.floor(cols);
	const rows = Math.floor(maxRows);
	const stage = stageColumns(width);
	if (stage === 0 || !(rows >= STAGE_MIN_ROWS)) return 0;
	const crowded = snapshot.lanes.length > rows - 1;
	const need = crowded ? (tier === "t1" ? STAGE_GRAPH_CROWDED_T1 : STAGE_GRAPH_CROWDED) : LANE_MIN_COLUMNS;
	return width - stage - 1 >= need ? stage : 0;
}

/** The lane view's parts when it has a stage: the graph rendered at its width, and the rows the stage takes. */
export function laneViewParts(snapshot: LaneSnapshot, cols: number, t: number, options: LaneFrameOptions, tier: LaneTier = "t1"): LaneViewParts | undefined {
	const width = Math.floor(cols);
	const maxRows = Math.floor(options.maxRows);
	const stageCols = stageFit(snapshot, cols, maxRows, tier, options.stage !== false);
	if (stageCols === 0) return undefined;
	const graphCols = width - stageCols - 1;
	const graph = laneFrame(snapshot, graphCols, t, options);
	if (graph.length === 0) return undefined;
	// One row short of a tall graph (its last row sits below the picture), never under the minimum or over `maxRows`.
	return { stageCols, graphCols, rows: Math.min(maxRows, Math.max(STAGE_MIN_ROWS, graph.length - 1)), graph };
}

/**
 * The whole lane view: the stage on the left, one blank column, the lane graph on the right, row by row. Graph rows
 * below the picture keep a blank stage column; picture rows below the graph keep a blank graph. Too narrow or too
 * short for the stage: the graph alone. The image tier composes these parts itself.
 */
export function laneViewFrame(snapshot: LaneSnapshot, cols: number, t: number, options: LaneFrameOptions, stage: "t2" | "t3" = "t3"): readonly string[] {
	const parts = laneViewParts(snapshot, cols, t, options, stage);
	if (parts === undefined) return laneFrame(snapshot, Math.floor(cols), t, options);
	const { stageCols, graphCols, rows, graph } = parts;
	const lines = stage === "t2"
		? stageCellsFrame(snapshot, stageCols, rows, t, options)
		: stageFrame(snapshot, stageCols, rows, t, options);
	const stageBlank = " ".repeat(stageCols);
	const graphBlank = " ".repeat(graphCols);
	const height = Math.max(rows, graph.length);
	const frame = new Array<string>(height);
	for (let i = 0; i < height; i++) frame[i] = `${lines[i] ?? stageBlank} ${graph[i] ?? graphBlank}`;
	return frame;
}

/** Full pace for stage acts; otherwise (and without a stage) the graph decides the recurring frame clock. */
export function laneViewLiveliness(snapshot: LaneSnapshot, cols: number, maxRows: number, tier: LaneTier = "t2", stage = true): "full" | "slow" | "still" {
	const lane = liveliness(snapshot);
	if (lane === "full" || stageFit(snapshot, cols, maxRows, tier, stage) === 0) return lane;
	return stageBusy(snapshot) ? "full" : lane;
}

/** The independent eyelid clock only wakes a visible, still text stage. */
export function laneViewBlinkDelay(snapshot: LaneSnapshot, cols: number, maxRows: number, tier: LaneTier, stage = true): number | undefined {
	if (tier === "t1" || stageFit(snapshot, cols, maxRows, tier, stage) === 0) return undefined;
	return stageBlinkDelay(snapshot);
}
