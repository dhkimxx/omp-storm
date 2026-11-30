/**
 * The T1 stage: one picture per frame, sent as a 256-colour indexed PNG through the host's inline images (the path
 * the image spike measured, `docs/spikes.md` S0), and which tier the stage draws in.
 *
 * - One key per stage. The host's image store replaces a keyed picture in place (delete, then transmit under the same
 *   number); a fresh key per frame would leave earlier placements on screen in direct-placement terminals.
 * - Direct placements are rows that measure 0 cells: the host's writer only rewrites a row whose text changed, so a
 *   new picture under the same key would vanish. Such rows get a harmless SGR (`ESC[22m`) on every other frame.
 * - Before the stage leaves, it draws one transparent frame under its key so the last picture is deleted.
 * - Encoded PNG payload budget: at most 32 KiB per frame and 400 KiB in a rolling second. Overlarge frames fall back;
 *   a burst slows production up to 4x. The host owns protocol framing and retransmissions; this is not a wire cap.
 */
import type { Rgb } from "../lane/colour.ts";
import { indexedPng, rgbaPng } from "./png.ts";
import { stagePalette } from "./palette.ts";

/** T1 image, T2 block cells, T3 braille dots. */
export type StageDrawTier = "t1" | "t2" | "t3";

export const FRAME_BUDGET_BYTES = 32 * 1024;
export const RATE_BUDGET_BYTES = 400 * 1024;
export const MAX_STRETCH = 4;
/** Under half the budgets for this long, the interval halves again. */
const RELAX_MS = 3000;
/** The SGR a direct-placement row toggles so the writer redraws it. */
export const PLACEMENT_TOGGLE = "\x1b[22m";

/** What the stage knows about the terminal. */
export interface StageTerminal {
	/** The host's image protocol for this terminal, or null when it draws none. */
	images: "kitty" | "sixel" | "iterm" | null;
	multiplexer: "tmux" | "zellij" | "screen" | null;
	/** Kitty draws images as placeholder cells (they move with the text, inside tmux too). */
	placeholders: boolean;
	truecolor: boolean;
	colors?: 16 | 256 | 16_777_216;
	cell?: { readonly w: number; readonly h: number };
	/** The session runs over SSH. */
	ssh: boolean;
	/** The host measures every 2×2 block glyph as one cell. Used only over SSH. */
	quadrants?: true;
}

/**
 * SSH stays on text: single-width quadrants use T2 in truecolor or 256 colours. Other truecolor text uses half
 * blocks; other 256-colour text uses braille. Image protocol and multiplexer restrictions apply only off SSH.
 */
export function selectStageTier(terminal: StageTerminal, motion: boolean): StageDrawTier {
	if (terminal.ssh) return terminal.truecolor || (terminal.quadrants === true && (terminal.colors ?? 0) >= 256) ? "t2" : "t3";
	if (!terminal.truecolor) return "t3";
	if (terminal.images === null) return "t2";
	if (terminal.multiplexer !== null && !(terminal.multiplexer === "tmux" && terminal.images === "kitty" && terminal.placeholders)) return "t2";
	if (terminal.images === "sixel" && motion) return "t2";
	return "t1";
}

/** What `images.rows` takes: the host's `ImageSource`. */
export interface StageImage { key: string; data: string; mime: "image/png"; widthPx: number; heightPx: number }

/** The picture the channel encodes: opaque RGB and the lane colours on stage (they pick the palette). */
export interface StageImagePixels { w: number; h: number; rgb: Uint8Array; dark: boolean; laneColours: readonly Rgb[] }

/** A base64 indexed PNG of the picture, in the stage palette. Deterministic for the same pixels and colours. */
export function encodeStageFrame(pixels: StageImagePixels): string {
	const palette = stagePalette(pixels.dark, pixels.laneColours);
	return Buffer.from(indexedPng(pixels.rgb, pixels.w, pixels.h, palette.plte, palette.lut)).toString("base64");
}

/**
 * One stage's image stream: when a new frame is due, the budget, and the key every frame is sent under. It holds no
 * terminal: the painter hands its sources to the host.
 */
export class StageImageChannel {
	readonly key: string;
	readonly #encode: (pixels: StageImagePixels) => string;
	#stretch = 1;
	#demoted = false;
	#last: { at: number; source: StageImage } | undefined;
	#sent: { at: number; bytes: number }[] = [];
	#calmSince: number | undefined;
	#frames = 0;

	/** `encode` turns a picture into the base64 the host sends; the indexed PNG unless a caller measures another. */
	constructor(key: string, encode: (pixels: StageImagePixels) => string = encodeStageFrame) {
		this.key = key;
		this.#encode = encode;
	}

	/** How many times the base interval a frame waits now: 1, 2 or 4. */
	get stretch(): number {
		return this.#stretch;
	}

	/** The budget could not be kept: the stage draws T2 from now on. */
	get demoted(): boolean {
		return this.#demoted;
	}

	/** Frames encoded so far; its parity drives the direct-placement toggle. */
	get frames(): number {
		return this.#frames;
	}

	/** Whether a picture was sent that a clear frame must remove. */
	get showing(): boolean {
		return this.#last !== undefined;
	}

	/**
	 * The source to draw at `now`: a new frame when `intervalMs` (stretched) has passed since the last one, else the
	 * last one again. `still` frames are encoded only when `stillKey` changes (a still picture redraws on events).
	 * Undefined once demoted, or when there is no usable picture for a due frame.
	 */
	frame(now: number, intervalMs: number, pixels: () => StageImagePixels | undefined, still?: string): StageImage | undefined {
		if (this.#demoted) return undefined;
		const last = this.#last;
		if (last !== undefined) {
			if (still !== undefined ? still === this.#stillKey : now - last.at < intervalMs * this.#stretch) return last.source;
		}
		const picture = pixels();
		if (picture === undefined) return undefined;
		const data = this.#encode(picture);
		if (!this.#account(now, data.length)) return this.#demoted ? undefined : last?.source;
		const source: StageImage = { key: this.key, data, mime: "image/png", widthPx: picture.w, heightPx: picture.h };
		this.#stillKey = still;
		this.#last = { at: now, source };
		this.#frames++;
		return source;
	}

	#stillKey: string | undefined;

	/** The transparent frame that deletes the last picture under the key; the channel then shows nothing. */
	clear(): StageImage {
		const w = this.#last?.source.widthPx ?? 1;
		const h = this.#last?.source.heightPx ?? 1;
		this.#last = undefined;
		this.#stillKey = undefined;
		const data = Buffer.from(rgbaPng(new Uint8Array(w * h * 4), w, h)).toString("base64");
		return { key: this.key, data, mime: "image/png", widthPx: w, heightPx: h };
	}

	#account(now: number, bytes: number): boolean {
		if (bytes > FRAME_BUDGET_BYTES) {
			this.#demoted = true;
			return false;
		}
		while (this.#sent.length > 0 && now - this.#sent[0]!.at >= 1000) this.#sent.shift();
		const projected = this.#sent.reduce((sum, item) => sum + item.bytes, bytes);
		if (projected > RATE_BUDGET_BYTES) {
			this.#calmSince = undefined;
			if (this.#stretch < MAX_STRETCH) this.#stretch *= 2;
			else this.#demoted = true;
			return false;
		}
		this.#sent.push({ at: now, bytes });
		if (bytes * 2 > FRAME_BUDGET_BYTES || projected * 2 > RATE_BUDGET_BYTES || this.#stretch === 1) {
			this.#calmSince = undefined;
			return true;
		}
		this.#calmSince ??= now;
		if (now - this.#calmSince >= RELAX_MS) {
			this.#stretch /= 2;
			this.#calmSince = undefined;
		}
		return true;
	}
}

/** What `images.rows` returned: rows that may measure 0 cells (placements) and the cells the picture spans. */
export interface StageImageRows { rows: readonly string[]; columns: number }

/**
 * The view's rows: each stage image row, then the graph's row beside it. Direct placements erase the old text in
 * their box before drawing, then step the cursor over the picture (spaces afterward would erase the pixels).
 * The gap column and uncovered stage cells are written as spaces. The counts row is text, omitted when both sides
 * of it would be blank.
 *
 * The host's writer measures a placement row without the cells the cursor stepped over and ends it with an erase to
 * the end of the line, which clears the cell the cursor rests on: the caller lays such rows out one column short of
 * the terminal (`graphCols`), so the erase lands on a spare cell.
 */
export function joinStageRows(
	image: StageImageRows,
	stageCols: number,
	pictureRows: number,
	phrase: string,
	graph: readonly string[],
	graphCols: number,
	measure: (row: string) => number,
	toggle: boolean,
): string[] {
	const blank = " ".repeat(graphCols);
	const covered = Math.min(stageCols, Math.max(0, Math.floor(image.columns)));
	const erase = covered > 0 ? `\x1b[${covered}X` : "";
	const out: string[] = [];
	for (let i = 0; i < pictureRows; i++) {
		const right = graph[i] ?? blank;
		const cell = image.rows[i];
		if (cell === undefined) {
			out.push(`${" ".repeat(stageCols + 1)}${right}`);
			continue;
		}
		const width = measure(cell);
		const kitty = cell.includes("\x1b_G");
		const mark = toggle && kitty ? PLACEMENT_TOGGLE : "";
		if (width !== 0) {
			out.push(`${cell}${mark}${" ".repeat(Math.max(1, stageCols + 1 - width))}${right}`);
			continue;
		}
		// The host sends kitty's pixels before the rows, but each band's placement is in its own row. iTerm2/SIXEL
		// ride on the last row, with a saved cursor and a move to the top. Clear all their rows with that same write:
		// the writer can repaint a reserved row's graph without repainting the image.
		let draw = cell;
		if (cell.startsWith("\x1b7")) {
			if (erase !== "") draw = `\x1b7${erase}${`\x1b[A${erase}`.repeat(i)}\x1b8${cell}`;
		} else if (cell.startsWith("\x1b]1337;") || cell.startsWith("\x1bP")) {
			// The host leaves one-row sequences bare; iTerm2 can advance the cursor even for these.
			draw = `${erase}\x1b7${cell}\x1b8`;
		} else if (kitty) {
			draw = erase + cell;
		}
		const skip = covered > 0 ? `\x1b[${covered}C` : "";
		out.push(`${draw}${mark}${skip}${" ".repeat(stageCols + 1 - covered)}${right}`);
	}
	const footer = graph[pictureRows];
	if (footer !== undefined || phrase.trim() !== "") out.push(`${phrase} ${footer ?? blank}`);
	return out;
}
