/**
 * The 2x2 quadrant cell codec for the T2 stage. A cell is one glyph, two colours: each of its four pixels (top left,
 * top right, bottom left, bottom right) belongs to the foreground or the background, and the glyph is the one of the
 * sixteen Unicode quadrants that has exactly the foreground pixels set. The picture is `cols * 2` by `rows * 2` pixels,
 * so a row is `w / 2` single-width cells and a terminal draws it without a picture protocol.
 *
 * Cells with one or two colours (nearly all of them) are encoded exactly. A cell with three or four colours keeps the
 * two of its own colours that lose the least when every pixel takes the nearer one, so a lone high-contrast dot
 * survives and near-background shades fold into the background; no colour is ever blended or invented. In `256` the
 * colours are the lane canvas's own xterm indices, so two shades that share an index are one colour. Every row opens in
 * the terminal's default state and ends with a reset: nothing leaks into the lane graph beside it.
 */
import { xterm256 } from "../lane/canvas.ts";

/** How T2 packs the picture into cells: a half block (1x2 pixels) or a quadrant (2x2 pixels). */
export type StageCellMode = "half" | "quadrant";
export type StageColourDepth = "truecolor" | "256";

/** The quadrant glyphs by mask: bit 0 top left, 1 top right, 2 bottom left, 3 bottom right. */
const GLYPHS = " ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█";
/** Pixels set in each mask. */
const SET_PIXELS = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4] as const;

/** Whether `widthOf` (the host's own measure of a glyph) says every drawn quadrant glyph is exactly one cell. */
export function supportsStageQuadrants(widthOf: (glyph: string) => number): boolean {
	for (let mask = 1; mask < 16; mask++) if (widthOf(GLYPHS[mask]!) !== 1) return false;
	return true;
}

const ESC = "\x1b[";
const RESET = `${ESC}0m`;

const trueSpecs = new Map<number, string>();
function trueSpec(rgb: number): string {
	let spec = trueSpecs.get(rgb);
	if (spec === undefined) {
		if (trueSpecs.size >= 4096) trueSpecs.clear();
		spec = `2;${rgb >> 16};${(rgb >> 8) & 0xff};${rgb & 0xff}`;
		trueSpecs.set(rgb, spec);
	}
	return spec;
}
const indexSpecs: string[] = [];
const indexSpec = (index: number): string => (indexSpecs[index] ??= `5;${index}`);
const identity = (rgb: number): number => rgb;

/** Redmean distance of two packed colours: the lane canvas's own weighting. */
function distance(x: number, y: number): number {
	const r = (x >> 16) & 0xff;
	const g = (x >> 8) & 0xff;
	const b = x & 0xff;
	const dr = r - ((y >> 16) & 0xff);
	const dg = g - ((y >> 8) & 0xff);
	const db = b - (y & 0xff);
	const mean = (r + ((y >> 16) & 0xff)) / 2;
	return ((512 + mean) * dr * dr + 1024 * dg * dg + (767 - mean) * db * db) / 256;
}

// The cell being split. `split` hands back the second group's colour here without allocating.
let setKey = 0;
let restKey = 0;
const keys = new Int32Array(4);
const colours = new Int32Array(4);
const apart = new Float64Array(16);

/**
 * Three or four colours: the pair of the cell's own pixels whose colours lose least when each pixel takes the nearer
 * of the two. Returns the mask of the pixels that do not join the top left pixel's colour.
 */
function nearestPair(): number {
	for (let i = 0; i < 4; i++) {
		for (let j = i + 1; j < 4; j++) apart[i * 4 + j] = apart[j * 4 + i] = keys[i] === keys[j] ? 0 : distance(colours[i]!, colours[j]!);
	}
	let best = Number.POSITIVE_INFINITY;
	let first = 0;
	let second = 1;
	for (let i = 0; i < 4; i++) {
		for (let j = i + 1; j < 4; j++) {
			if (keys[i] === keys[j]) continue;
			let loss = 0;
			for (let p = 0; p < 4; p++) loss += Math.min(apart[p * 4 + i]!, apart[p * 4 + j]!);
			if (loss < best) {
				best = loss;
				first = i;
				second = j;
			}
		}
	}
	// The top left pixel's group is the rest; the others are the set pixels. Ties go to the first pair member.
	const firstHasTopLeft = apart[first]! <= apart[second]!;
	const near = firstHasTopLeft ? first : second;
	let mask = 0;
	for (let p = 1; p < 4; p++) {
		if ((apart[p * 4 + first]! <= apart[p * 4 + second]!) !== firstHasTopLeft) mask |= 1 << p;
	}
	restKey = keys[near]!;
	setKey = keys[near === first ? second : first]!;
	return mask;
}

/**
 * Splits a cell's four pixels into two colour groups: the mask of the pixels outside the top left pixel's group, with
 * the two colours in `restKey` (top left's group) and `setKey`. A flat cell has mask 0. Keys name colours (the packed
 * colour, or its xterm index); `a`..`d` are the packed colours the distances are measured on.
 */
function split(ka: number, kb: number, kc: number, kd: number, a: number, b: number, c: number, d: number): number {
	let other = -1;
	let mask = 0;
	let many = false;
	if (kb !== ka) {
		other = kb;
		mask = 2;
	}
	if (kc !== ka) {
		if (other < 0) other = kc;
		else if (kc !== other) many = true;
		mask |= 4;
	}
	if (kd !== ka) {
		if (other < 0) other = kd;
		else if (kd !== other) many = true;
		mask |= 8;
	}
	if (!many) {
		restKey = ka;
		setKey = other;
		return mask;
	}
	keys[0] = ka;
	keys[1] = kb;
	keys[2] = kc;
	keys[3] = kd;
	colours[0] = a;
	colours[1] = b;
	colours[2] = c;
	colours[3] = d;
	return nearestPair();
}

/**
 * Rows of quadrant cells for an RGB picture `w` pixels wide and `h` tall: `floor(w / 2)` cells per row, `floor(h / 2)`
 * rows, each ending with a reset. A glyph and its two colours are chosen per cell so that, of the two ways to draw the
 * same pixels (a glyph and its complement with the colours swapped), the one that needs fewer colour changes wins.
 */
export function quadrantRows(rgb: Uint8Array, w: number, h: number, depth: StageColourDepth = "truecolor"): string[] {
	const keyOf = depth === "256" ? xterm256 : identity;
	const spec = depth === "256" ? indexSpec : trueSpec;
	const stride = w * 3;
	const cells = w >> 1;
	const out: string[] = [];
	for (let cy = 0; cy * 2 + 1 < h; cy++) {
		let row = "";
		let fg = -1;
		let bg = -1;
		let i = cy * 2 * stride;
		for (let cx = 0; cx < cells; cx++, i += 6) {
			const j = i + stride;
			const a = (rgb[i]! << 16) | (rgb[i + 1]! << 8) | rgb[i + 2]!;
			const b = (rgb[i + 3]! << 16) | (rgb[i + 4]! << 8) | rgb[i + 5]!;
			const c = (rgb[j]! << 16) | (rgb[j + 1]! << 8) | rgb[j + 2]!;
			const d = (rgb[j + 3]! << 16) | (rgb[j + 4]! << 8) | rgb[j + 5]!;
			const ka = keyOf(a);
			const kb = b === a ? ka : keyOf(b);
			const kc = c === a ? ka : c === b ? kb : keyOf(c);
			const kd = d === a ? ka : d === b ? kb : d === c ? kc : keyOf(d);
			const mask = split(ka, kb, kc, kd, a, b, c, d);
			let glyph = mask;
			if (mask === 0) {
				// One colour: a space on it, or a full block when the foreground already has it.
				if (bg !== restKey && fg === restKey) glyph = 15;
				else if (bg !== restKey) {
					bg = restKey;
					row += `${ESC}48;${spec(bg)}m`;
				}
			} else {
				// The set pixels on the rest, or the rest on the set pixels (the complement glyph): whichever changes
				// fewer colours, and on a tie the larger group as background, so a lone dot is the foreground.
				const keep = (fg !== setKey ? 1 : 0) + (bg !== restKey ? 1 : 0);
				const swap = (fg !== restKey ? 1 : 0) + (bg !== setKey ? 1 : 0);
				const swapped = swap < keep || (swap === keep && SET_PIXELS[mask]! > 2);
				const wantFg = swapped ? restKey : setKey;
				const wantBg = swapped ? setKey : restKey;
				glyph = swapped ? 15 ^ mask : mask;
				const newFg = fg !== wantFg;
				const newBg = bg !== wantBg;
				if (newFg && newBg) row += `${ESC}38;${spec(wantFg)};48;${spec(wantBg)}m`;
				else if (newFg) row += `${ESC}38;${spec(wantFg)}m`;
				else if (newBg) row += `${ESC}48;${spec(wantBg)}m`;
				fg = wantFg;
				bg = wantBg;
			}
			row += GLYPHS[glyph]!;
		}
		out.push(row + RESET);
	}
	return out;
}
