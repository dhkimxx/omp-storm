/**
 * Colour maths for the lane view: OKLCH in, packed sRGB out, mixing in linear light.
 * No dependencies; every function is pure.
 */

/** 0xRRGGBB. */
export type Rgb = number;
/** What the terminal looks like. */
export interface Look { dark: boolean; background: Rgb }

/** The background colour the view assumes for a dark or a light terminal (a terminal's real colour is unknown). */
export const DARK_BACKGROUND: Rgb = 0x101216;
export const LIGHT_BACKGROUND: Rgb = 0xf5f5f2;

export function lookOf(dark: boolean): Look {
	return { dark, background: dark ? DARK_BACKGROUND : LIGHT_BACKGROUND };
}

// sRGB byte -> linear light, one lookup per channel.
const TO_LINEAR = new Float64Array(256);
for (let i = 0; i < 256; i++) {
	const s = i / 255;
	TO_LINEAR[i] = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function toSrgbByte(linear: number): number {
	const v = linear <= 0 ? 0 : linear >= 1 ? 1 : linear;
	const s = v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
	return Math.round(s * 255);
}

export function red(rgb: Rgb): number { return (rgb >> 16) & 0xff; }
export function green(rgb: Rgb): number { return (rgb >> 8) & 0xff; }
export function blue(rgb: Rgb): number { return rgb & 0xff; }
export function pack(r: number, g: number, b: number): Rgb { return (r << 16) | (g << 8) | b; }

/** Linear-light channels of an OKLCH colour, not yet clamped. */
function oklchLinear(l: number, c: number, h: number): [number, number, number] {
	const rad = (h * Math.PI) / 180;
	const a = c * Math.cos(rad);
	const b = c * Math.sin(rad);
	const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
	return [
		4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
		-1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
		-0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
	];
}

const EPS = 1e-4;
function inGamut([r, g, b]: [number, number, number]): boolean {
	return r >= -EPS && r <= 1 + EPS && g >= -EPS && g <= 1 + EPS && b >= -EPS && b <= 1 + EPS;
}

/**
 * l 0..1, c 0..0.4, h in degrees; clamped into sRGB. A colour outside the gamut keeps its lightness and hue and loses
 * chroma (a plain channel clamp would shift the hue), so a rainbow of equal `l` stays equally bright.
 */
export function oklch(l: number, c: number, h: number): Rgb {
	const lightness = Math.min(1, Math.max(0, l));
	let chroma = Math.min(0.4, Math.max(0, c));
	let lin = oklchLinear(lightness, chroma, h);
	if (!inGamut(lin)) {
		let lo = 0;
		let hi = chroma;
		for (let i = 0; i < 14; i++) {
			const mid = (lo + hi) / 2;
			if (inGamut(oklchLinear(lightness, mid, h))) lo = mid;
			else hi = mid;
		}
		chroma = lo;
		lin = oklchLinear(lightness, chroma, h);
	}
	return pack(toSrgbByte(lin[0]), toSrgbByte(lin[1]), toSrgbByte(lin[2]));
}

/** Mixes in linear light; t = 0 gives a, 1 gives b. */
export function mix(a: Rgb, b: Rgb, t: number): Rgb {
	if (t <= 0) return a;
	if (t >= 1) return b;
	const channel = (shift: number): number => {
		const x = TO_LINEAR[(a >> shift) & 0xff]!;
		const y = TO_LINEAR[(b >> shift) & 0xff]!;
		return toSrgbByte(x + (y - x) * t);
	};
	return pack(channel(16), channel(8), channel(0));
}

/** The grey of the same luminance as `rgb`. */
export function grey(rgb: Rgb): Rgb {
	const y = 0.2126 * TO_LINEAR[red(rgb)]! + 0.7152 * TO_LINEAR[green(rgb)]! + 0.0722 * TO_LINEAR[blue(rgb)]!;
	const v = toSrgbByte(y);
	return pack(v, v, v);
}

/** Hues with a fixed meaning: red blocked, amber waiting for the user, green accepted. */
export const HUE_RED = 24;
export const HUE_AMBER = 78;
export const HUE_GREEN = 152;
/** No lane colour comes this close (in degrees) to a meaning hue, so a working lane never reads as one. */
export const MEANING_KEEP_OUT = 30;
/**
 * No hue a lane is ever painted with comes closer than this (in degrees) to a meaning hue: its base hue keeps
 * `MEANING_KEEP_OUT`, and every move of the hue (the line's drift, the rain's tail) is held back by `laneHueShift`.
 * Mixing with white, the background or the comet's heat moves a drawn cell's hue a few degrees more, so a cell on
 * screen stays at least 20 degrees away.
 */
export const MEANING_PAINT_MARGIN = 24;
const MEANING_HUES = [HUE_RED, HUE_AMBER, HUE_GREEN] as const;

/**
 * `hue` moved by `offset` degrees, as a lane may be painted. The move toward the nearest meaning hue on that side is
 * scaled down so it stops `MEANING_PAINT_MARGIN` short of it; `reach` is the largest offset the caller ever passes, so
 * a wave keeps its shape (only flatter on a tight side) and a lane far from every meaning hue keeps its full move.
 */
export function laneHueShift(hue: number, offset: number, reach: number = Math.abs(offset)): number {
	if (offset === 0 || reach <= 0) return hue;
	let room = Number.POSITIVE_INFINITY;
	for (const meaning of MEANING_HUES) {
		const ahead = offset > 0 ? meaning - hue : hue - meaning;
		room = Math.min(room, (((ahead % 360) + 360) % 360) - MEANING_PAINT_MARGIN);
	}
	return hue + offset * Math.min(1, Math.max(0, room) / reach);
}

/** Hue of the first lane; the golden angle then walks what is left of the wheel from here. */
const FIRST_HUE = 250;
/** The golden angle as a share of a turn: consecutive slots land as far apart as the arc allows. */
const GOLDEN_SHARE = 137.50776405003785 / 360;

/**
 * The arcs a lane hue may take: the wheel without the keep-out bands, each `[from, width]`, from `FIRST_HUE` round.
 * Bands that overlap (red and amber lie closer than two keep-outs) are merged into one before the gaps are taken.
 */
const LANE_ARCS: readonly (readonly [number, number])[] = (() => {
	const bands = [HUE_RED, HUE_AMBER, HUE_GREEN].map((h): [number, number] => [h - MEANING_KEEP_OUT, h + MEANING_KEEP_OUT]).sort((a, b) => a[0] - b[0]);
	const merged: [number, number][] = [];
	for (const [from, to] of bands) {
		const last = merged[merged.length - 1];
		if (last !== undefined && from <= last[1]) last[1] = Math.max(last[1], to);
		else merged.push([from, to]);
	}
	// The last band may reach round the wheel into the first one.
	while (merged.length > 1 && merged[merged.length - 1]![1] >= merged[0]![0] + 360) {
		const last = merged.pop()!;
		merged[0] = [last[0] - 360, Math.max(merged[0]![1], last[1] - 360)];
	}
	return merged.map(([, to], i) => {
		const next = i + 1 < merged.length ? merged[i + 1]![0] : merged[0]![0] + 360;
		return [to, next - to] as const;
	});
})();
const LANE_ARC_TOTAL = LANE_ARCS.reduce((sum, [, width]) => sum + width, 0);

/** Where a hue sits on the shrunken wheel of allowed arcs (0 to `LANE_ARC_TOTAL`). */
function arcOffset(hue: number): number {
	let offset = 0;
	for (const [from, width] of LANE_ARCS) {
		const into = (((hue - from) % 360) + 360) % 360;
		if (into < width) return offset + into;
		offset += width;
	}
	return 0;
}
const FIRST_OFFSET = arcOffset(FIRST_HUE);

/**
 * Hue in degrees for a lane slot. The wheel is shrunk by the keep-out bands around the meaning hues, the golden angle
 * spreads slots evenly over what is left, and the result is mapped back onto the allowed arcs.
 */
export function laneHue(index: number): number {
	let p = (((FIRST_OFFSET + index * GOLDEN_SHARE * LANE_ARC_TOTAL) % LANE_ARC_TOTAL) + LANE_ARC_TOTAL) % LANE_ARC_TOTAL;
	for (const [from, width] of LANE_ARCS) {
		if (p < width) return (from + p) % 360;
		p -= width;
	}
	return FIRST_HUE;
}
