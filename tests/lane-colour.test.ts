/**
 * Lane hues keep away from the meaning hues (red blocked, amber waiting for the user, green accepted), so a lane that is
 * merely working never reads as one of them by colour.
 */
import { describe, expect, test } from "bun:test";
import { HUE_AMBER, HUE_GREEN, HUE_RED, laneHue, laneHueShift, MEANING_KEEP_OUT, MEANING_PAINT_MARGIN } from "../src/view/lane/colour.ts";
import { DRIFT_DEGREES } from "../src/view/lane/effects/lanes.ts";
import { laneFrame } from "../src/view/lane/frame.ts";
import type { LaneSnapshot, LaneTrack } from "../src/view/lane/model.ts";

const distance = (a: number, b: number): number => Math.abs(((a - b + 540) % 360) - 180);
/** OKLab of an OKLCH colour (no gamut clamp): the distance a viewer reads between two colours. */
const lab = (l: number, c: number, h: number): [number, number, number] => [l, c * Math.cos((h * Math.PI) / 180), c * Math.sin((h * Math.PI) / 180)];

describe("lane hues", () => {
	test("the keep-out is 30 degrees and the first eight slots are spread over what is left", () => {
		expect(MEANING_KEEP_OUT).toBe(30);
		expect(Array.from({ length: 8 }, (_, i) => Number(laneHue(i).toFixed(1)))).toEqual([250, 321, 206.1, 277.1, 348.2, 233.2, 304.3, 189.3]);
	});

	test("no slot comes within the keep-out of a meaning hue, red and amber's merged band included", () => {
		for (let slot = 0; slot < 200; slot++) {
			const hue = laneHue(slot);
			for (const meaning of [HUE_RED, HUE_AMBER, HUE_GREEN]) expect(distance(hue, meaning), `slot ${slot} hue ${hue}`).toBeGreaterThanOrEqual(MEANING_KEEP_OUT - 1e-9);
			// Red's and amber's bands overlap: the hues between them belong to neither lane nor arc.
			expect(hue > HUE_RED && hue < HUE_AMBER, `slot ${slot} hue ${hue}`).toBe(false);
		}
	});

	test("on a dark terminal the closest lane line colour stays 0.13 away from every meaning colour", () => {
		const meanings = [lab(0.8, 0.2, HUE_GREEN), lab(0.84, 0.17, HUE_AMBER), lab(0.66, 0.225, HUE_RED)];
		let closest = Number.POSITIVE_INFINITY;
		for (let slot = 0; slot < 12; slot++) {
			const line = lab(0.76, 0.2, laneHue(slot));
			for (const meaning of meanings) closest = Math.min(closest, Math.hypot(line[0] - meaning[0], line[1] - meaning[1], line[2] - meaning[2]));
		}
		expect(closest).toBeGreaterThanOrEqual(0.13);
		expect(Number(closest.toFixed(3))).toBe(0.134);
	});
});

const MEANINGS = [HUE_RED, HUE_AMBER, HUE_GREEN] as const;
const nearest = (hue: number): number => Math.min(...MEANINGS.map(meaning => distance(hue, meaning)));

/** OKLCH lightness, chroma and hue of a packed sRGB colour as the terminal shows it. */
function oklchOf(r: number, g: number, b: number): { c: number; h: number } {
	const lin = (v: number): number => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
	const [R, G, B] = [lin(r), lin(g), lin(b)];
	const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
	const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
	const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
	const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
	const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
	return { c: Math.hypot(a, bb), h: ((Math.atan2(bb, a) * 180) / Math.PI + 360) % 360 };
}

describe("every colour a lane is painted in", () => {
	test("the drift and the rain's tail stop short of a meaning hue; a lane far from one keeps its full drift", () => {
		for (let slot = 0; slot < 300; slot++) {
			const hue = laneHue(slot);
			for (let k = -20; k <= 20; k++) {
				const drifted = laneHueShift(hue, (DRIFT_DEGREES * k) / 20, DRIFT_DEGREES);
				expect(nearest(drifted), `slot ${slot} hue ${hue} drift ${k}`).toBeGreaterThanOrEqual(MEANING_PAINT_MARGIN - 1e-9);
			}
			for (let k = 1; k <= 4; k++) expect(nearest(laneHueShift(hue, 10 * k, 40)), `slot ${slot} rain ${k}`).toBeGreaterThanOrEqual(MEANING_PAINT_MARGIN - 1e-9);
		}
		// The first lane (250°) is 98° from green and 134° from red: it sways the full drift both ways.
		expect(laneHueShift(250, DRIFT_DEGREES, DRIFT_DEGREES)).toBe(250 + DRIFT_DEGREES);
		expect(laneHueShift(250, -DRIFT_DEGREES, DRIFT_DEGREES)).toBe(250 - DRIFT_DEGREES);
		// A lane at the edge of its arc (122°: green 30° above, amber 44° below) sways only 6° toward green and 20° toward
		// amber, each stopping 24° short.
		expect(laneHueShift(122, DRIFT_DEGREES, DRIFT_DEGREES)).toBeCloseTo(128, 9);
		expect(laneHueShift(122, -DRIFT_DEGREES, DRIFT_DEGREES)).toBeCloseTo(102, 9);
	});

	test("in the drawn lane graph, lanes at the edges of their arcs never take a colour near a meaning hue", () => {
		// Slots whose hues sit right at the keep-out: 182.9 (green below), 352.1 (red above), 122.0 (green above), 108.2 (amber below).
		const slots = [20, 25, 109, 224];
		for (const slot of slots) expect(nearest(laneHue(slot))).toBeLessThan(MEANING_KEEP_OUT + 3);
		const lanes: LaneTrack[] = slots.map((slot, i) => ({
			name: `lane${i}`, label: "구현", dependsOn: [], slot, intent: "write", activity: 0.9,
			spans: [{ from: 0, to: 1_000, state: "reserved" }, { from: 1_000, state: "running" }],
		}));
		const worst: number[] = [];
		for (const now of [3_000, 7_300, 12_100, 18_700]) {
			const snapshot: LaneSnapshot = { now, phases: [{ from: 0, phase: "working" }], rounds: [0], lanes, complete: false };
			for (const t of [0, 333, 1_234, 4_567, 9_876]) {
				for (const row of laneFrame(structuredClone(snapshot), 120, now + t, { motion: true, maxRows: 10, colour: "truecolor", dark: true })) {
					for (const match of row.matchAll(/38;2;(\d+);(\d+);(\d+)m/g)) {
						const { c, h } = oklchOf(Number(match[1]), Number(match[2]), Number(match[3]));
						// Near-grey cells say nothing by hue.
						if (c >= 0.06) worst.push(nearest(h));
					}
				}
			}
		}
		expect(worst.length).toBeGreaterThan(100);
		// The cells on screen also mix with white, the background and the comets' heat: they stay 20° away.
		expect(Math.min(...worst)).toBeGreaterThanOrEqual(20);
	});
});
