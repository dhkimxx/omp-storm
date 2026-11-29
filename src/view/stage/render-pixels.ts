/**
 * The pixel tiers of the stage. T2 draws hand-authored terminal silhouettes (`terminal-art.ts`) on half blocks: `▀`
 * with the top pixel as the foreground and the bottom pixel as the background, one cell per column and two pixels per
 * row. It never samples the T1 sheets, whose 9x9 blocks average into grey at this size. T1 hands the composited art at
 * 9x18 pixels per cell to the image path (`t1.ts`). Both end with the phrase row, as the braille stage does.
 */
import { textWidth } from "../lane/canvas.ts";
import { laneHue, lookOf, type Rgb } from "../lane/colour.ts";
import { lineColour, textGrey } from "../lane/effects/colours.ts";
import type { LaneSnapshot } from "../lane/model.ts";
import type { StageAssets } from "./assets.ts";
import { STAGE_ASSETS } from "./baked.ts";
import { castLine, SPECIES_NAME, stateAt } from "./cast.ts";
import { type PixelTier, type RasterPicture, rasterStage } from "./raster.ts";
import { type StageMoment, stageAt } from "./sequencer.ts";
import { type StageScene, stageScene } from "./scene.ts";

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

function clip(text: string, width: number): string {
	if (textWidth(text) <= width) return text;
	let out = "";
	let used = 0;
	for (const char of text) {
		const w = textWidth(char);
		if (used + w > width - 1) break;
		out += char;
		used += w;
	}
	return `${out}…`;
}

/** The phrase row: the phrase in the view's grey, padded to exactly `cols` cells. */
export function phraseRow(text: string, cols: number, dark: boolean, colour: "truecolor" | "256"): string {
	const shown = clip(text, cols);
	const rgb = textGrey({ dark, bg: lookOf(dark).background });
	const open = colour === "truecolor" ? sgr(rgb, 38) : `${ESC}38;5;${dark ? 248 : 242}m`;
	return `${open}${shown}${RESET}${" ".repeat(Math.max(0, cols - textWidth(shown)))}`;
}

export interface StagePicture extends RasterPicture {
	/** The phrase row's text, fitted to the stage's columns: the cast's line, states and the actor overflow. */
	phrase: string;
}

/** The stage picture of `cols` by `rows` cells (the phrase row not included) at the tier's pixel size. */
export function stagePicture(
	snapshot: LaneSnapshot,
	cols: number,
	rows: number,
	t: number,
	options: { motion: boolean; dark: boolean },
	tier: PixelTier,
	assets: StageAssets = STAGE_ASSETS,
): StagePicture {
	const moment = stageAt(snapshot, snapshot.now, options.motion);
	const scene = stageScene({ snapshot, moment, cols, rows, t, motion: options.motion, assets, tier } as Parameters<typeof stageScene>[0]);
	const picture = rasterStage({ scene, snapshot, tier, cols, rows, dark: options.dark, liveT: t, motion: options.motion, assets });
	return { ...picture, phrase: phraseOf(moment.caption, scene.swarm?.count, cols, snapshot, moment.offStage) };
}

/** Cuts at a space, never inside a word: `…` after the last complete word that fits. */
function clipWords(text: string, width: number): string {
	if (textWidth(text) <= width) return text;
	let out = "";
	for (const word of text.split(" ")) {
		const candidate = out === "" ? word : `${out} ${word}`;
		if (textWidth(candidate) + 1 > width) break;
		out = candidate;
	}
	return out === "" ? clip(text, width) : `${out}…`;
}

/** The state words the stage can say in the phrase, in the order they matter when the row is narrow. */
const STATE_ORDER = ["막힘", "미충족", "대기", "수용", "보존", "검토", "제외"] as const;

/** Counts of the states that are not ordinary work: blocked, unmet, waiting, integrated, retained, review, excluded. */
let stateMemo: { snapshot: LaneSnapshot; offStage: readonly number[]; words: readonly string[] } | undefined;
function stateWords(snapshot: LaneSnapshot, offStage: readonly number[]): readonly string[] {
	if (stateMemo?.snapshot === snapshot && stateMemo.offStage.length === offStage.length && stateMemo.offStage.every((lane, i) => lane === offStage[i])) return stateMemo.words;
	const counts = new Map<string, number>();
	snapshot.lanes.forEach((lane, index) => {
		if (offStage.includes(index)) return;
		const state = stateAt(lane, snapshot.now);
		if (state === undefined) return;
		const word =
			state === "blocked" || state === "refused" ? "막힘"
			: state === "unmet" ? "미충족"
			: state === "reserved" || state === "waiting" ? "대기"
			: state === "accepted" ? (lane.retained === true ? "보존" : "수용")
			: state === "submitted" || state === "reviewing" ? "검토"
			: state === "excluded" ? "제외"
			: undefined;
		if (word !== undefined) counts.set(word, (counts.get(word) ?? 0) + 1);
	});
	const words = STATE_ORDER.flatMap(word => {
		const count = counts.get(word);
		return count === undefined ? [] : [`${word}${count}`];
	});
	stateMemo = { snapshot, offStage: [...offStage], words };
	return words;
}

/**
 * The phrase row: the cast, the states that are not plain work, and how many actors the stage holds beyond its cap.
 * The actor count is `외N` (not the graph's `+N 레인`, which is folded rows), and state/count words are never cut: the
 * cast line gives way at a word boundary first, then drops out entirely, then the least important state words go.
 */
function phraseOf(cast: Parameters<typeof castLine>[0], swarm: number | undefined, cols: number, snapshot?: LaneSnapshot, offStage: readonly number[] = []): string {
	const line = castLine(cast);
	const states = snapshot === undefined ? [] : stateWords(snapshot, offStage);
	if (states.length === 0 && swarm === undefined) return clipWords(line, cols);
	const tokens = [...states, ...(swarm === undefined ? [] : [`외${swarm}`])];
	// Integrated and retained acceptances are two facts. Never show one without the other: a lone 수용N would read as
	// "all accepted work was merged" when some of it was kept outside the target.
	const mixedAcceptance = states.some(word => word.startsWith("수용")) && states.some(word => word.startsWith("보존"));
	for (let keep = states.length; keep >= 0; keep--) {
		const keptStates = states.slice(0, keep);
		if (mixedAcceptance && keptStates.some(word => word.startsWith("수용")) !== keptStates.some(word => word.startsWith("보존"))) continue;
		const kept = [...keptStates, ...(swarm === undefined ? [] : [`외${swarm}`])];
		const suffix = kept.length === 0 ? "" : ` ${kept.join("·")}`;
		const room = cols - textWidth(suffix);
		if (room < textWidth(SPECIES_NAME[cast.species]) + 3) continue;
		const castFit = clipWords(line, room);
		if (textWidth(castFit) >= textWidth(SPECIES_NAME[cast.species]) + 3) return `${castFit}${suffix}`;
		return `${SPECIES_NAME[cast.species]} ·${suffix}`;
	}
	return clip(`${SPECIES_NAME[cast.species]} ·${tokens.length === 0 ? "" : ` ${tokens.join("·")}`}`, cols);
}

/** The phrase of one already-sampled scene, so a renderer does not sample the scene twice. */
export function stagePhraseFor(snapshot: LaneSnapshot, moment: StageMoment, scene: StageScene, cols: number): string {
	return phraseOf(moment.caption, scene.swarm?.count, cols, snapshot, moment.offStage);
}

/** The phrase row's text for a stage of `cols` by `rows` picture cells: the cast, states and the actor overflow. */
export function stagePhrase(snapshot: LaneSnapshot, cols: number, rows: number, motion: boolean, tier: PixelTier | "t3" = "t1"): string {
	const moment = stageAt(snapshot, snapshot.now, motion);
	const scene = stageScene({ snapshot, moment, cols, rows, t: 0, motion: false, tier } as Parameters<typeof stageScene>[0]);
	return phraseOf(moment.caption, scene.swarm?.count, cols, snapshot, moment.offStage);
}

/** The lane colours that can be on stage, in slot order: they pick the T1 palette. */
export function stageLaneColours(snapshot: LaneSnapshot, dark: boolean): Rgb[] {
	const tint = { dark, bg: lookOf(dark).background };
	return snapshot.lanes.map((lane, i) => lineColour(tint, laneHue(lane.slot ?? i)));
}

let still: { snapshot: LaneSnapshot; cols: number; rows: number; dark: boolean; lines: readonly string[] } | undefined;

/** The T2 stage: `rows` strings of exactly `cols` cells, the last one the phrase. With motion off it does not depend on `t`. */
export function stageCellsFrame(
	snapshot: LaneSnapshot,
	cols: number,
	rows: number,
	t: number,
	options: { motion: boolean; dark: boolean },
	assets: StageAssets = STAGE_ASSETS,
): readonly string[] {
	const width = Math.floor(cols);
	const height = Math.floor(rows);
	if (!(width >= 1) || !(height >= 2)) return [];
	if (!options.motion && still?.snapshot === snapshot && still.cols === width && still.rows === height && still.dark === options.dark) return still.lines;
	const picture = stagePicture(snapshot, width, height - 1, t, options, "t2", assets);
	const lines = [...halfBlockRows(picture.rgb, picture.w, picture.h), phraseRow(picture.phrase, width, options.dark, "truecolor")];
	if (!options.motion) still = { snapshot, cols: width, rows: height, dark: options.dark, lines };
	return lines;
}
