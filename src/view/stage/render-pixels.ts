/**
 * The stage's RGB renderers: T1 hands off real pixels, T2 packs its terminal silhouettes into half blocks or
 * quadrants. The summary row is the same facts-only text in each tier.
 */
import { textWidth } from "../lane/canvas.ts";
import { laneHue, lookOf, type Rgb } from "../lane/colour.ts";
import { lineColour, textGrey } from "../lane/effects/colours.ts";
import type { LaneSnapshot } from "../lane/model.ts";
import type { StageAssets } from "./assets.ts";
import { STAGE_ASSETS } from "./baked.ts";
import { quadrantRows, type StageCellMode } from "./quadrants.ts";
import { type PixelTier, type RasterPicture, rasterStage } from "./raster.ts";
import { stageAt } from "./sequencer.ts";
import { stageScene } from "./scene.ts";
import { stageSummary } from "./summary.ts";

const ESC = "\x1b[";
const RESET = `${ESC}0m`;

const sgr = (rgb: number, ground: 38 | 48): string => `${ESC}${ground};2;${(rgb >> 16) & 0xff};${(rgb >> 8) & 0xff};${rgb & 0xff}m`;

/** Rows of `▀` cells for an RGB picture `w` pixels wide and `h` (even) tall; every row is exactly `w` cells. */
export function halfBlockRows(rgb: Uint8Array, w: number, h: number): string[] {
	const at = (x: number, y: number): number => {
		const i = (y * w + x) * 3;
		return (rgb[i]! << 16) | (rgb[i + 1]! << 8) | rgb[i + 2]!;
	};
	const rows: string[] = [];
	for (let y = 0; y + 1 < h; y += 2) {
		let row = "";
		let fg = -1;
		let bg = -1;
		for (let x = 0; x < w; x++) {
			const top = at(x, y);
			const bottom = at(x, y + 1);
			if (top !== fg) row += sgr((fg = top), 38);
			if (bottom !== bg) row += sgr((bg = bottom), 48);
			row += "▀";
		}
		rows.push(row + RESET);
	}
	return rows;
}

/** Whole state counts in the view's grey, padded to exactly `cols` cells, never a truncated count. */
export function phraseRow(text: string, cols: number, dark: boolean, colour: "truecolor" | "256"): string {
	const width = textWidth(text);
	if (width === 0 || width > cols) return " ".repeat(cols);
	const rgb = textGrey({ dark, bg: lookOf(dark).background });
	const open = colour === "truecolor" ? sgr(rgb, 38) : `${ESC}38;5;${dark ? 248 : 242}m`;
	return `${open}${text}${RESET}${" ".repeat(cols - width)}`;
}

export interface StagePicture extends RasterPicture {
	/** State and hidden-actor counts fitted to the stage width. */
	phrase: string;
}

/**
 * The stage picture of `cols` by `rows` cells (the phrase row not included) at the tier's pixel size. `options.cells`
 * picks T2's cell mode (default half blocks: `cols` by `rows * 2` pixels; quadrants: `cols * 2` by `rows * 2`).
 */
export function stagePicture(
	snapshot: LaneSnapshot,
	cols: number,
	rows: number,
	t: number,
	options: { motion: boolean; dark: boolean; cells?: StageCellMode },
	tier: PixelTier,
	assets: StageAssets = STAGE_ASSETS,
): StagePicture {
	const moment = stageAt(snapshot, snapshot.now, options.motion);
	const scene = stageScene({ snapshot, moment, cols, rows, t, motion: options.motion, assets, tier } as Parameters<typeof stageScene>[0]);
	const picture = rasterStage({ scene, snapshot, tier, cols, rows, dark: options.dark, liveT: t, motion: options.motion, assets, ...(options.cells === undefined ? {} : { cells: options.cells }) });
	return { ...picture, phrase: stageSummary(snapshot, moment.offStage, scene.swarm?.count, cols) };
}

/** The summary of a stage at these dimensions, without rasterizing it. */
export function stagePhrase(snapshot: LaneSnapshot, cols: number, rows: number, motion: boolean, tier: PixelTier | "t3" = "t1"): string {
	const moment = stageAt(snapshot, snapshot.now, motion);
	const scene = stageScene({ snapshot, moment, cols, rows, t: 0, motion: false, tier } as Parameters<typeof stageScene>[0]);
	return stageSummary(snapshot, moment.offStage, scene.swarm?.count, cols);
}

/** The lane colours that can be on stage, in slot order: they pick the T1 palette. */
export function stageLaneColours(snapshot: LaneSnapshot, dark: boolean): Rgb[] {
	const tint = { dark, bg: lookOf(dark).background };
	return snapshot.lanes.map((lane, i) => lineColour(tint, laneHue(lane.slot ?? i)));
}

let still: { snapshot: LaneSnapshot; cols: number; rows: number; dark: boolean; cells: StageCellMode; colour: "truecolor" | "256"; lines: readonly string[] } | undefined;

/**
 * The T2 stage: `rows` strings of exactly `cols` cells, the last one the phrase. With motion off it does not depend on `t`.
 * Half blocks (the default) are always truecolor, as ever. `cells: "quadrant"` draws 2x2 quadrant glyphs instead, in
 * `colour` (default truecolor, or xterm 256 with no truecolor escapes); the caller must know the terminal draws them
 * one cell wide (`supportsStageQuadrants`). Every row resets its colours at its end.
 */
export function stageCellsFrame(
	snapshot: LaneSnapshot,
	cols: number,
	rows: number,
	t: number,
	options: { motion: boolean; dark: boolean; cells?: StageCellMode; colour?: "truecolor" | "256" },
	assets: StageAssets = STAGE_ASSETS,
): readonly string[] {
	const width = Math.floor(cols);
	const height = Math.floor(rows);
	if (!(width >= 1) || !(height >= 2)) return [];
	const cells = options.cells ?? "half";
	const colour = cells === "quadrant" && options.colour === "256" ? "256" : "truecolor";
	if (!options.motion && still?.snapshot === snapshot && still.cols === width && still.rows === height && still.dark === options.dark && still.cells === cells && still.colour === colour) return still.lines;
	const picture = stagePicture(snapshot, width, height - 1, t, { motion: options.motion, dark: options.dark, cells }, "t2", assets);
	const body = cells === "quadrant" ? quadrantRows(picture.rgb, picture.w, picture.h, colour) : halfBlockRows(picture.rgb, picture.w, picture.h);
	const lines = [...body, phraseRow(picture.phrase, width, options.dark, colour)];
	if (!options.motion) still = { snapshot, cols: width, rows: height, dark: options.dark, cells, colour, lines };
	return lines;
}
