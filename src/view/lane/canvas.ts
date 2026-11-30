/**
 * A Braille dot canvas with one colour per terminal cell.
 *
 * Every cell is 2 by 4 dots. A cell shows all its lit dots as one Braille glyph in the colour of its most energetic dot.
 * A terminal has no transparency, so "how bright" is a blend toward the background colour: energy 0 is the background,
 * 1 is the full colour, and above 1 the colour is pushed toward white on a dark terminal (toward a deep tone on a light
 * one, where white would vanish).
 *
 * Output has two modes:
 * - "truecolor": `38;2;r;g;b`, written only where the colour changes along the row. Blank cells keep the current colour
 *   (nothing is written for a space), and a colour within a few units of the current one is not rewritten. That is what
 *   keeps a frame cheap over SSH.
 * - "256": the nearest xterm 256-colour index; runs of the same index share one code.
 *
 * Every row is exactly `cw` cells wide as the host measures it: text is cut into graphemes and each one takes the
 * cells the host's `visibleWidth` gives it, so a Korean syllable or an emoji takes two.
 */
import { visibleWidth } from "../../tui/kit.ts";
import { blue, green, grey, type Look, mix, type Rgb, red } from "./colour.ts";

/** Shapes the energy-to-blend curve: perceived brightness against linear-light mixing (gentler on a light terminal). */
const ENERGY_CURVE_DARK = 1.8;
const ENERGY_CURVE_LIGHT = 1.2;
/** Energy below this lights nothing: the dot would be invisible anyway. */
const MIN_ENERGY = 0.03;
/** Energy at which the colour is fully white-hot. */
const MAX_ENERGY = 2;
/** A truecolor change smaller than this (sum of the channel differences) is not written. */
const SAME_COLOUR = 16;

const ESC = "\x1b[";
const RESET = `${ESC}0m`;

/** Bit of the dot at (column 0..1, row 0..3) in a Braille glyph. */
const BIT: readonly (readonly number[])[] = [
	[0x01, 0x02, 0x04, 0x40],
	[0x08, 0x10, 0x20, 0x80],
];
const BRAILLE: readonly string[] = Array.from({ length: 256 }, (_, mask) => (mask === 0 ? " " : String.fromCharCode(0x2800 + mask)));

const EMPTY = 0;
const TEXT = 1;
const CONTINUATION = 2;

/**
 * Code points that take no cell and are never drawn: control, combining and joiner characters, variation selectors
 * and the bidi controls (a name can never smuggle an escape sequence or a text-direction override into a row).
 */
function unseen(code: number): boolean {
	return code < 0x20 || (code >= 0x7f && code < 0xa0) || (code >= 0x300 && code <= 0x36f) || code === 0x61c ||
		(code >= 0x200b && code <= 0x200f) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) ||
		(code >= 0xfe00 && code <= 0xfe0f) || code === 0xfeff;
}

/** Display cells of one code point drawn alone: 0 for the unseen ones, else what the host measures (1 or 2). */
export function charWidth(code: number): number {
	if (unseen(code)) return 0;
	if (code < 0x7f) return 1;
	if (code >= 0xac00 && code <= 0xd7a3) return 2;
	return Math.min(2, visibleWidth(String.fromCodePoint(code)));
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Whether every code point of `text` is a grapheme of its own whatever stands beside it (Latin, Hangul syllables,
 * the punctuation, arrows and box glyphs the view writes): such a text is walked by code point.
 */
function simple(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c < 0x300 || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0x2010 && c <= 0x2027) || (c >= 0x2190 && c <= 0x21ff) || (c >= 0x2500 && c <= 0x259f)) continue;
		return false;
	}
	return true;
}

/** The pieces of `text` a terminal draws as one glyph each: its code points when `simple`, else its graphemes without the unseen code points. */
function glyphs(text: string): Iterable<string> {
	if (simple(text)) return text;
	let kept = "";
	for (const char of text) if (!unseen(char.codePointAt(0)!)) kept += char;
	const out: string[] = [];
	for (const { segment } of segmenter.segment(kept)) out.push(segment);
	return out;
}

/** Display cells of one piece of `glyphs`: 0 (not drawn), 1 or 2. */
function glyphWidth(glyph: string): number {
	const code = glyph.codePointAt(0)!;
	return glyph.length === (code > 0xffff ? 2 : 1) ? charWidth(code) : Math.min(2, visibleWidth(glyph));
}

/** Display cells of a text as the canvas draws it (what the host measures for the drawn row). */
export function textWidth(text: string): number {
	let width = 0;
	for (const glyph of glyphs(text)) width += glyphWidth(glyph);
	return width;
}

/**
 * The pieces of `text` a terminal draws as one glyph each, with the zero-width ones (controls, combining marks, joiners,
 * bidi controls) dropped. Cutting a name goes through this list, so a combining sequence or a ZWJ emoji is never split.
 */
export function graphemes(text: string): string[] {
	const out: string[] = [];
	for (const glyph of glyphs(text)) if (glyphWidth(glyph) > 0) out.push(glyph);
	return out;
}

/**
 * Cuts `text` to `width` display cells, ending in an ellipsis when something was cut, at a grapheme boundary. The
 * fallback for every label: a row can then be padded without measuring a half-drawn glyph.
 */
export function clipText(text: string, width: number): string {
	if (width <= 0) return "";
	if (textWidth(text) <= width) return text;
	let out = "";
	let used = 0;
	for (const glyph of graphemes(text)) {
		const w = glyphWidth(glyph);
		if (used + w > width - 1) break;
		out += glyph;
		used += w;
	}
	return `${out}…`;
}

// ---------------------------------------------------------------------------------------------------------------
// Colour reduction
// ---------------------------------------------------------------------------------------------------------------

const CUBE = [0, 95, 135, 175, 215, 255] as const;
const indexCache = new Map<Rgb, number>();

function nearestCubeLevel(v: number): number {
	let best = 0;
	for (let i = 1; i < CUBE.length; i++) if (Math.abs(CUBE[i]! - v) < Math.abs(CUBE[best]! - v)) best = i;
	return best;
}

/** The nearest xterm 256-colour index (6x6x6 cube or the grey ramp), by redmean distance. */
export function xterm256(rgb: Rgb): number {
	const cached = indexCache.get(rgb);
	if (cached !== undefined) return cached;
	const r = red(rgb);
	const g = green(rgb);
	const b = blue(rgb);
	const distance = (r2: number, g2: number, b2: number): number => {
		const mean = (r + r2) / 2;
		return (2 + mean / 256) * (r - r2) ** 2 + 4 * (g - g2) ** 2 + (2 + (255 - mean) / 256) * (b - b2) ** 2;
	};
	const [ir, ig, ib] = [nearestCubeLevel(r), nearestCubeLevel(g), nearestCubeLevel(b)];
	const cubeIndex = 16 + 36 * ir + 6 * ig + ib;
	const cubeDistance = distance(CUBE[ir]!, CUBE[ig]!, CUBE[ib]!);
	const step = Math.min(23, Math.max(0, Math.round(((r + g + b) / 3 - 8) / 10)));
	const level = 8 + step * 10;
	const index = distance(level, level, level) < cubeDistance ? 232 + step : cubeIndex;
	if (indexCache.size > 20000) indexCache.clear();
	indexCache.set(rgb, index);
	return index;
}

// ---------------------------------------------------------------------------------------------------------------
// Canvas
// ---------------------------------------------------------------------------------------------------------------

export class Canvas {
	readonly cw: number;
	readonly ch: number;
	readonly look: Look;
	readonly #mask: Uint8Array;
	readonly #energy: Float32Array;
	readonly #colour: Int32Array;
	readonly #kind: Uint8Array;
	readonly #wide: Uint8Array;
	readonly #bold: Uint8Array;
	readonly #glyph: string[];

	/** `cw` by `ch` terminal cells; dots are 2 by 4 per cell. */
	constructor(cw: number, ch: number, look: Look) {
		this.cw = Math.max(0, Math.floor(cw));
		this.ch = Math.max(0, Math.floor(ch));
		this.look = look;
		const size = this.cw * this.ch;
		this.#mask = new Uint8Array(size);
		this.#energy = new Float32Array(size);
		this.#colour = new Int32Array(size);
		this.#kind = new Uint8Array(size);
		this.#wide = new Uint8Array(size);
		this.#bold = new Uint8Array(size);
		this.#glyph = new Array<string>(size).fill("");
	}

	/**
	 * Lights the dot at dot coordinates (x, y). `energy` 0..1 is how bright it is against the background; above 1 pushes
	 * toward white for flashes. A cell shows the colour of its most energetic dot (the later call wins a tie). A cell
	 * that holds text ignores dots: glyphs stay readable on top of the picture.
	 */
	dot(x: number, y: number, colour: Rgb, energy: number): void {
		if (!(energy >= MIN_ENERGY)) return;
		const dx = Math.floor(x);
		const dy = Math.floor(y);
		// Not `>>`: it wraps at 2^32 and turns NaN and Infinity into cell 0. These comparisons are false for NaN.
		if (!(dx >= 0) || !(dy >= 0)) return;
		const cx = Math.floor(dx / 2);
		const cy = Math.floor(dy / 4);
		if (cx >= this.cw || cy >= this.ch) return;
		const i = cy * this.cw + cx;
		if (this.#kind[i] !== EMPTY) return;
		const lit = this.#mask[i]!;
		this.#mask[i] = lit | BIT[dx & 1]![dy & 3]!;
		const e = energy > MAX_ENERGY ? MAX_ENERGY : energy;
		if (lit === 0 || e >= this.#energy[i]!) {
			this.#energy[i] = e;
			this.#colour[i] = colour;
		}
	}

	/**
	 * Puts ordinary text on the cells starting at cell (cx, cy), replacing dots there. Returns the display cells the text
	 * occupies. A wide glyph (a Korean syllable, an emoji) takes two cells and is never split: if it would not fit before
	 * the right edge, drawing stops there; a wide glyph that starts left of the canvas is skipped whole. Control,
	 * combining and bidi characters take no cell and are dropped. Overwriting one half of an earlier wide glyph clears both.
	 */
	text(cx: number, cy: number, text: string, colour: Rgb, energy: number = 1, bold: boolean = false): number {
		const row = Math.floor(cy);
		if (!(row >= 0 && row < this.ch) || !Number.isFinite(cx)) return 0;
		const e = energy > MAX_ENERGY ? MAX_ENERGY : energy;
		let at = Math.floor(cx);
		let used = 0;
		for (const char of glyphs(text)) {
			const w = glyphWidth(char);
			if (w === 0) continue;
			if (at + w > this.cw) break;
			if (at >= 0) {
				const i = row * this.cw + at;
				this.#blank(i);
				if (w === 2) this.#blank(i + 1);
				this.#kind[i] = TEXT;
				this.#wide[i] = w;
				this.#glyph[i] = char;
				this.#colour[i] = colour;
				this.#energy[i] = e;
				this.#bold[i] = bold ? 1 : 0;
				if (w === 2) this.#kind[i + 1] = CONTINUATION;
			}
			at += w;
			used += w;
		}
		return used;
	}

	/** Empties the canvas so it can be drawn on again; cheaper than allocating a new one for every frame. */
	clear(): void {
		this.#kind.fill(EMPTY);
		this.#mask.fill(0);
		this.#energy.fill(0);
		this.#wide.fill(0);
		this.#bold.fill(0);
		this.#glyph.fill("");
	}

	/** Pulls every cell's colour toward grey by `amount` 0..1 (the freeze). */
	drain(amount: number): void {
		if (!(amount > 0)) return;
		const a = amount > 1 ? 1 : amount;
		for (let i = 0; i < this.#colour.length; i++) {
			if (this.#mask[i] === 0 && this.#kind[i] !== TEXT) continue;
			const c = this.#colour[i]!;
			this.#colour[i] = mix(c, grey(c), a);
		}
	}

	/** One string per row, exactly `cw` cells wide, each one self-contained (it opens with its own colour and closes with a reset). */
	rows(colour: "truecolor" | "256"): string[] {
		const out: string[] = [];
		for (let cy = 0; cy < this.ch; cy++) out.push(this.#ansiRow(cy, colour === "256"));
		return out;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Internals
	// -----------------------------------------------------------------------------------------------------------

	#reset(i: number): void {
		this.#kind[i] = EMPTY;
		this.#mask[i] = 0;
		this.#energy[i] = 0;
		this.#wide[i] = 0;
		this.#bold[i] = 0;
		this.#glyph[i] = "";
	}

	/** Empties a cell; the other half of a wide character that it belonged to goes too. */
	#blank(i: number): void {
		const kind = this.#kind[i];
		if (kind === CONTINUATION) {
			if (i > 0) this.#reset(i - 1);
		} else if (kind === TEXT && this.#wide[i] === 2 && i + 1 < this.#kind.length) {
			this.#reset(i + 1);
		}
		this.#reset(i);
	}

	/** The glyph a cell shows (a space for an empty cell). */
	#glyphAt(i: number): string {
		return this.#kind[i] === TEXT ? this.#glyph[i]! : BRAILLE[this.#mask[i]!]!;
	}

	/** The colour a cell is drawn in: its colour blended toward the background by its energy. */
	#shown(i: number): Rgb {
		const e = this.#energy[i]!;
		const base = this.#colour[i]!;
		const blended = mix(this.look.background, base, e >= 1 ? 1 : e ** (this.look.dark ? ENERGY_CURVE_DARK : ENERGY_CURVE_LIGHT));
		if (e <= 1) return blended;
		const hot = this.look.dark ? 0xffffff : mix(base, 0x000000, 0.6);
		return mix(blended, hot, Math.min(1, e - 1));
	}

	#ansiRow(cy: number, palette256: boolean): string {
		let out = "";
		let current = -1;
		let currentRgb: Rgb = -1;
		let bold = false;
		const base = cy * this.cw;
		for (let cx = 0; cx < this.cw; cx++) {
			const i = base + cx;
			const kind = this.#kind[i]!;
			if (kind === CONTINUATION) continue;
			const glyph = this.#glyphAt(i);
			if (glyph === " ") {
				out += " ";
				continue;
			}
			const wantBold = kind === TEXT && this.#bold[i] === 1;
			if (wantBold !== bold) {
				out += wantBold ? `${ESC}1m` : `${ESC}22m`;
				bold = wantBold;
			}
			const rgb = this.#shown(i);
			if (palette256) {
				const index = xterm256(rgb);
				if (index !== current) {
					out += `${ESC}38;5;${index}m`;
					current = index;
				}
			} else if (
				currentRgb < 0 ||
				Math.abs(red(rgb) - red(currentRgb)) + Math.abs(green(rgb) - green(currentRgb)) + Math.abs(blue(rgb) - blue(currentRgb)) > SAME_COLOUR
			) {
				out += `${ESC}38;2;${red(rgb)};${green(rgb)};${blue(rgb)}m`;
				currentRgb = rgb;
			}
			out += glyph;
		}
		return current >= 0 || currentRgb >= 0 || bold ? out + RESET : out;
	}
}
