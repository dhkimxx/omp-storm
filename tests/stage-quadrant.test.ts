/**
 * The T2 quadrant cells: the 2x2 SGR codec on real output (all sixteen glyphs read back through a decoder that knows
 * only Unicode, sparse dots, straight fills, truecolor and xterm 256, exact widths), and the raster that feeds it
 * (the same scene mask logic on 1x2-dot pixels, with the axes where the scene has them).
 */
import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { xterm256 } from "../src/view/lane/canvas.ts";
import { grey, lookOf, pack } from "../src/view/lane/colour.ts";
import type { LaneSnapshot, LaneTrack } from "../src/view/lane/model.ts";
import type { StageAssets } from "../src/view/stage/assets.ts";
import { quadrantRows, supportsStageQuadrants } from "../src/view/stage/quadrants.ts";
import { halfBlockRows, stageCellsFrame, stagePicture } from "../src/view/stage/render-pixels.ts";
import { stageFrame } from "../src/view/stage/render-braille.ts";
import { rasterStage, stagePixels } from "../src/view/stage/raster.ts";
import { stageScene, type StageScene } from "../src/view/stage/scene.ts";
import { stageAt } from "../src/view/stage/sequencer.ts";
import { actorMask, backgroundDots, dotClass, groundDots } from "../src/view/stage/terminal-art.ts";

const NO_ART: StageAssets = { meta: () => undefined, frame: () => undefined };
const ESCAPE = /\x1b\[[0-9;]*m/g;
const RESET = "\x1b[0m";

/** The sixteen quadrant glyphs by their Unicode names: which of top left, top right, bottom left, bottom right are filled. */
const T = true;
const F = false;
const QUADRANTS: Readonly<Record<number, readonly [boolean, boolean, boolean, boolean]>> = {
	0x20: [F, F, F, F], // SPACE
	0x2598: [T, F, F, F], // QUADRANT UPPER LEFT
	0x259d: [F, T, F, F], // QUADRANT UPPER RIGHT
	0x2596: [F, F, T, F], // QUADRANT LOWER LEFT
	0x2597: [F, F, F, T], // QUADRANT LOWER RIGHT
	0x2580: [T, T, F, F], // UPPER HALF BLOCK
	0x2584: [F, F, T, T], // LOWER HALF BLOCK
	0x258c: [T, F, T, F], // LEFT HALF BLOCK
	0x2590: [F, T, F, T], // RIGHT HALF BLOCK
	0x259a: [T, F, F, T], // QUADRANT UPPER LEFT AND LOWER RIGHT
	0x259e: [F, T, T, F], // QUADRANT UPPER RIGHT AND LOWER LEFT
	0x259b: [T, T, T, F], // QUADRANT UPPER LEFT AND UPPER RIGHT AND LOWER LEFT
	0x259c: [T, T, F, T], // QUADRANT UPPER LEFT AND UPPER RIGHT AND LOWER RIGHT
	0x2599: [T, F, T, T], // QUADRANT UPPER LEFT AND LOWER LEFT AND LOWER RIGHT
	0x259f: [F, T, T, T], // QUADRANT UPPER RIGHT AND LOWER LEFT AND LOWER RIGHT
	0x2588: [T, T, T, T], // FULL BLOCK
};
const BLOCK_GLYPHS = new Set(Object.keys(QUADRANTS).map(Number).filter(code => code !== 0x20));

interface Decoded {
	/** Pixels row by row: the packed colour (truecolor) or xterm index (256) a terminal would show; -1 for the default. */
	pixels: number[][];
	/** The code point of each cell's glyph, row by row. */
	glyphs: number[][];
}

/** What a terminal draws for `rows`: SGR state, one glyph per cell, each glyph's filled pixels in the foreground. */
function decode(rows: readonly string[]): Decoded {
	const pixels: number[][] = [];
	const glyphs: number[][] = [];
	for (const row of rows) {
		let fg = -1;
		let bg = -1;
		const top: number[] = [];
		const bottom: number[] = [];
		const codes: number[] = [];
		for (const [, params, glyph] of row.matchAll(/\x1b\[([0-9;]*)m|([^\x1b])/gu)) {
			if (params !== undefined) {
				const p = params.split(";").map(Number);
				for (let i = 0; i < p.length; ) {
					if (p[i] === 0) {
						fg = bg = -1;
						i++;
					} else if ((p[i] === 38 || p[i] === 48) && (p[i + 1] === 2 || p[i + 1] === 5)) {
						const colour = p[i + 1] === 2 ? pack(p[i + 2]!, p[i + 3]!, p[i + 4]!) : p[i + 2]!;
						if (p[i] === 38) fg = colour;
						else bg = colour;
						i += p[i + 1] === 2 ? 5 : 3;
					} else throw new Error(`unexpected SGR ${params}`);
				}
				continue;
			}
			const code = glyph!.codePointAt(0)!;
			const filled = QUADRANTS[code];
			if (filled === undefined) throw new Error(`not a quadrant glyph: U+${code.toString(16)}`);
			codes.push(code);
			top.push(filled[0] ? fg : bg, filled[1] ? fg : bg);
			bottom.push(filled[2] ? fg : bg, filled[3] ? fg : bg);
		}
		pixels.push(top, bottom);
		glyphs.push(codes);
	}
	return { pixels, glyphs };
}

/** An RGB picture from a pixel function. */
function picture(w: number, h: number, at: (x: number, y: number) => number): Uint8Array {
	const rgb = new Uint8Array(w * h * 3);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) rgb.set([(at(x, y) >> 16) & 0xff, (at(x, y) >> 8) & 0xff, at(x, y) & 0xff], (y * w + x) * 3);
	}
	return rgb;
}

const colourOf = (rgb: Uint8Array, w: number, x: number, y: number): number => pack(rgb[(y * w + x) * 3]!, rgb[(y * w + x) * 3 + 1]!, rgb[(y * w + x) * 3 + 2]!);

/** Every pixel of `rgb` as a terminal shows it after the codec: the packed colour, or its xterm index in 256. */
function shownPixels(rgb: Uint8Array, w: number, h: number, depth: "truecolor" | "256"): number[][] {
	return Array.from({ length: h }, (_, y) => Array.from({ length: w }, (_, x) => (depth === "256" ? xterm256(colourOf(rgb, w, x, y)) : colourOf(rgb, w, x, y))));
}

const PAPER = 0x24486c;
const INK = 0xe0b040;

describe("the quadrant codec", () => {
	test("every 2x2 pattern of two asymmetric colours reads back exactly, in any neighbourhood, and all sixteen glyphs are drawn", () => {
		const drawn = new Set<number>();
		for (const [ink, paper] of [[INK, PAPER], [PAPER, INK], [0x0a0b0c, 0xf0e0d0]] as const) {
			for (let left = 0; left < 16; left++) {
				for (let right = 0; right < 16; right++) {
					// Two cells side by side: the right cell's best encoding depends on the colours the left one left behind.
					const rgb = picture(4, 2, (x, y) => ((((x < 2 ? left : right) >> ((x % 2) + y * 2)) & 1) === 1 ? ink : paper));
					const rows = quadrantRows(rgb, 4, 2);
					const got = decode(rows);
					expect(got.pixels, `${left}/${right}`).toEqual(shownPixels(rgb, 4, 2, "truecolor"));
					for (const code of got.glyphs[0]!) drawn.add(code);
				}
			}
		}
		expect([...drawn].sort()).toEqual(Object.keys(QUADRANTS).map(Number).sort());
	});

	test("a sparse high-contrast dot survives, alone and among three near-background shades", () => {
		const bg = 0x101216;
		const dot = 0xfff0c0;
		for (const depth of ["truecolor", "256"] as const) {
			const lone = picture(8, 4, (x, y) => (x === 3 && y === 1 ? dot : bg));
			expect(decode(quadrantRows(lone, 8, 4, depth)).pixels, `${depth} lone dot`).toEqual(shownPixels(lone, 8, 4, depth));
			// The same dot beside a dim ground tick and a dim star: the dot is kept, the dim shades fold into the background.
			const near = [0x13151a, 0x101216, 0x15181e];
			const busy = picture(2, 2, (x, y) => (x === 1 && y === 1 ? dot : near[x + y]!));
			const shown = decode(quadrantRows(busy, 2, 2, depth)).pixels;
			expect(shown[1]![1], `${depth} dot colour`).toBe(depth === "256" ? xterm256(dot) : dot);
			const reference = depth === "256" ? xterm256(bg) : bg;
			for (const [x, y] of [[0, 0], [1, 0], [0, 1]] as const) {
				const shade = shown[y]![x]!;
				if (depth === "256") expect(shade, `${depth} shade ${x},${y}`).toBe(reference);
				else expect(Math.abs(((shade >> 16) & 0xff) - 0x10) + Math.abs(((shade >> 8) & 0xff) - 0x12) + Math.abs((shade & 0xff) - 0x16), `${depth} shade ${x},${y}`).toBeLessThanOrEqual(24);
			}
		}
	});

	test("three and four colours keep the two groups that matter: light stays light, dark stays dark, and a distinct accent wins over a shade", () => {
		const cases: readonly (readonly number[])[] = [
			[0x101216, 0x15181e, 0xf0e8d0, 0xe0e0f0],
			[0x101216, 0xf0e8d0, 0x15181e, 0x080a0c],
			[0x101216, 0x101216, 0xf0e8d0, 0x1a1c22],
		];
		for (const depth of ["truecolor", "256"] as const) {
			for (const colours of cases) {
				const rgb = picture(2, 2, (x, y) => colours[x + y * 2]!);
				const shown = decode(quadrantRows(rgb, 2, 2, depth)).pixels.flat();
				colours.forEach((colour, i) => {
					const light = (colour & 0xff) > 0x80;
					const got = shown[i === 0 ? 0 : i === 1 ? 1 : i === 2 ? 2 : 3]!;
					// Read what was drawn back as a colour of the same depth: its blue channel says light from dark.
					const gotBlue = depth === "256" ? xterm256Blue(got) : got & 0xff;
					expect(gotBlue > 0x80, `${depth} ${colours.map(c => c.toString(16)).join(",")} pixel ${i}`).toBe(light);
				});
			}
			// An amber accent among a body colour and the background is a different colour from both, and stays a different colour.
			const amber = 0xe8a020;
			const accent = picture(2, 2, (x, y) => [0x101216, 0x4a6fa5, 0x101216, amber][x + y * 2]!);
			const kept = new Set(decode(quadrantRows(accent, 2, 2, depth)).pixels.flat());
			expect(kept.size, `${depth} accent`).toBe(2);
			expect(kept.has(depth === "256" ? xterm256(0x101216) : 0x101216), `${depth} accent bg`).toBe(true);
		}
	});

	test("straight fills stay straight and cost almost nothing: few colour changes, a reset at the end of every row", () => {
		const left = 0x30507a;
		const right = 0xd0c8a0;
		const sgrCount = (row: string): number => row.match(ESCAPE)!.length;
		// A flat picture: one colour per row.
		const flat = quadrantRows(picture(16, 6, () => left), 16, 6);
		expect(flat).toHaveLength(3);
		for (const row of flat) {
			expect(sgrCount(row)).toBe(2);
			expect(row.endsWith(RESET)).toBe(true);
			expect(row.replace(ESCAPE, "")).toBe(" ".repeat(8));
		}
		// A vertical edge through the middle of a cell, and a horizontal one: each row is two colour settings and a reset.
		for (const [name, at] of [["vertical", (x: number) => (x < 7 ? left : right)], ["horizontal", (_x: number, y: number) => (y < 3 ? left : right)]] as const) {
			const rgb = picture(16, 6, (x, y) => at(x, y));
			const rows = quadrantRows(rgb, 16, 6);
			expect(decode(rows).pixels, name).toEqual(shownPixels(rgb, 16, 6, "truecolor"));
			for (const row of rows) {
				expect(sgrCount(row), name).toBeLessThanOrEqual(4);
				expect(row.endsWith(RESET), name).toBe(true);
			}
		}
	});

	test("truecolor and xterm 256 draw contrasting fields in their own depth, and 256 never writes a truecolor escape", () => {
		const fields = [0x0b1020, 0xf0e8d0, 0xc03030, 0x30c060];
		// Four fields, the vertical edge through the middle of a cell (x = 5) and the horizontal one between cells (y = 2).
		const rgb = picture(12, 6, (x, y) => fields[(x < 5 ? 0 : 1) + (y < 2 ? 0 : 2)]!);
		const truecolor = quadrantRows(rgb, 12, 6, "truecolor");
		expect(decode(truecolor).pixels).toEqual(shownPixels(rgb, 12, 6, "truecolor"));
		expect(truecolor.join("")).toContain("38;2;");
		const indexed = quadrantRows(rgb, 12, 6, "256");
		expect(decode(indexed).pixels).toEqual(shownPixels(rgb, 12, 6, "256"));
		expect(indexed.join("")).not.toMatch(/[34]8;2;/);
		expect(indexed.join("")).toMatch(/38;5;\d+/);
		for (const row of [...truecolor, ...indexed]) {
			expect(visibleWidth(row)).toBe(6);
			expect(row.endsWith(RESET)).toBe(true);
		}
		// Shades one step apart are two colours in truecolor and one xterm colour in 256: a calm field, with no glyph noise.
		const shades = picture(8, 4, (x, y) => ((x + y) % 2 === 0 ? 0x101216 : 0x111317));
		expect(xterm256(0x101216)).toBe(xterm256(0x111317));
		expect(decode(quadrantRows(shades, 8, 4, "truecolor")).pixels).toEqual(shownPixels(shades, 8, 4, "truecolor"));
		for (const row of quadrantRows(shades, 8, 4, "256")) expect(row.replace(ESCAPE, "")).toBe(" ".repeat(4));
	});

	test("rows are exactly their cells wide and carry no state between rows or pictures", () => {
		const noisy = picture(20, 8, (x, y) => pack((x * 37 + y * 11) & 0xff, (x * 5 + y * 71) & 0xff, (x * 19 + y * 3) & 0xff));
		const calm = picture(20, 8, (x) => (x < 9 ? 0x203040 : 0xc0c0a0));
		for (const depth of ["truecolor", "256"] as const) {
			const first = quadrantRows(calm, 20, 8, depth);
			const rows = quadrantRows(noisy, 20, 8, depth);
			// The same picture is the same bytes whatever was encoded before it.
			expect(quadrantRows(calm, 20, 8, depth)).toEqual(first);
			expect(rows).toHaveLength(4);
			for (const row of [...first, ...rows]) {
				expect(visibleWidth(row)).toBe(10);
				expect(row.endsWith(RESET)).toBe(true);
				expect(row.replaceAll(ESCAPE, "")).toMatch(/^[ ▀-▟]{10}$/u);
				// Each row sets its colours itself: before its first glyph there is already a colour.
				expect(row.startsWith("\x1b[")).toBe(true);
			}
			// An odd leftover pixel row or column is dropped, never half-drawn.
			expect(quadrantRows(picture(7, 5, () => 0x203040), 7, 5, depth).map(row => visibleWidth(row))).toEqual([3, 3]);
		}
	});

	test("the host's own width measure decides whether quadrants may be drawn", () => {
		expect(supportsStageQuadrants(visibleWidth)).toBe(true);
		expect(supportsStageQuadrants(() => 1)).toBe(true);
		expect(supportsStageQuadrants(glyph => (glyph === "▙" ? 2 : 1))).toBe(false);
		expect(supportsStageQuadrants(glyph => (glyph === "█" ? 0 : 1))).toBe(false);
		const asked = new Set<number>();
		supportsStageQuadrants(glyph => (asked.add(glyph.codePointAt(0)!), 1));
		expect(asked).toEqual(BLOCK_GLYPHS);
	});
});

/** The blue channel of the colour an xterm 256 index shows (cube or grey ramp), to tell light from dark. */
function xterm256Blue(index: number): number {
	if (index >= 232) return 8 + (index - 232) * 10;
	const level = (index - 16) % 6;
	return level === 0 ? 0 : 55 + level * 40;
}

function snapshot(states: LaneTrack["spans"][number]["state"][], intents: ("read" | "write")[] = []): LaneSnapshot {
	return {
		now: 60_000,
		phases: [{ from: 0, phase: "workers" }],
		rounds: [0],
		complete: false,
		milestones: [],
		lanes: states.map((state, i) => ({ name: `lane${i}`, label: "구현", dependsOn: [], spans: [{ from: 0, state }], slot: i, intent: intents[i] ?? "write" })),
	};
}

describe("the quadrant stage", () => {
	const snap = snapshot(["running", "running"], ["read", "write"]);
	const sceneOf = (cols: number, rows: number): StageScene =>
		stageScene({ snapshot: snap, moment: stageAt(snap, snap.now, true), cols, rows, t: 1_000, motion: true, tier: "t2" } as Parameters<typeof stageScene>[0]);
	/** The scene's world and nothing else, plus the given individuals. */
	const only = (scene: StageScene, individuals: StageScene["individuals"]): StageScene => {
		const { rainbow: _rainbow, wipe: _wipe, change: _change, ...rest } = scene;
		return { ...rest, individuals, pieces: [], pieceClusters: [], flock: [], arms: [], bolts: [], bursts: [] };
	};
	const raster = (scene: StageScene, dark: boolean, cells: "half" | "quadrant", cols = 28, rows = 4) =>
		rasterStage({ scene, snapshot: snap, tier: "t2", cols, rows, dark, liveT: 1_000, motion: false, assets: NO_ART, cells });

	test("a quadrant picture is twice as wide: pixel sizes by mode, T1 untouched, half the default", () => {
		expect(stagePixels("t2", 28, 4)).toEqual({ w: 28, h: 8 });
		expect(stagePixels("t2", 28, 4, "half")).toEqual({ w: 28, h: 8 });
		expect(stagePixels("t2", 28, 4, "quadrant")).toEqual({ w: 56, h: 8 });
		expect(stagePixels("t1", 28, 4, "quadrant")).toEqual(stagePixels("t1", 28, 4));
		const options = { motion: false, dark: true } as const;
		const half = stagePicture(snap, 36, 4, 0, options, "t2", NO_ART);
		const quad = stagePicture(snap, 36, 4, 0, { ...options, cells: "quadrant" }, "t2", NO_ART);
		expect([half.w, half.h]).toEqual([36, 8]);
		expect([quad.w, quad.h]).toEqual([72, 8]);
		expect(stagePicture(snap, 36, 4, 0, { ...options, cells: "half" }, "t2", NO_ART).rgb).toEqual(half.rgb);
		// The image tier ignores the request: same pixels as without it.
		const image = stagePicture(snap, 12, 4, 0, options, "t1", NO_ART);
		const asked = stagePicture(snap, 12, 4, 0, { ...options, cells: "quadrant" }, "t1", NO_ART);
		expect([asked.w, asked.h]).toEqual([image.w, image.h]);
		expect(asked.rgb).toEqual(image.rgb);
	});

	test("the actor lands where its mask says: one pixel per dot across, one per pair of dots down, nothing transposed or squeezed", () => {
		const scene = sceneOf(28, 4);
		const director = scene.individuals.find(item => item.lane === -1)!;
		const mask = actorMask(scene.species, "director", director.terminalBeat ?? 0)!;
		const ax = director.glyph === undefined ? mask.ax : Math.floor(mask.w / 2);
		const ay = director.glyph === undefined ? mask.ay : Math.floor(mask.h / 2);
		const pose = (dx: number): StageScene => only(scene, [{ ...director, x: director.x + dx }]);
		const bare = raster(only(scene, []), true, "quadrant");
		expect([bare.w, bare.h]).toEqual([56, 8]);
		const drawn = raster(pose(0), true, "quadrant");
		const left = Math.round(director.x) - (director.flip === true ? mask.w - ax : ax);
		const top = Math.floor((Math.round(director.y) - ay) / 2) * 2;
		let inked = 0;
		for (let y = 0; y < drawn.h; y++) {
			for (let x = 0; x < drawn.w; x++) {
				const pair = [dotClass(mask, x - left, y * 2 - top), dotClass(mask, x - left, y * 2 + 1 - top)];
				const here = colourOf(drawn.rgb, drawn.w, x, y);
				const before = colourOf(bare.rgb, bare.w, x, y);
				if (pair.every(cls => cls === undefined)) expect(here, `outside ${x},${y}`).toBe(before);
				else if (!pair.includes("hole")) {
					inked++;
					expect(here, `ink ${x},${y}`).not.toBe(before);
				}
			}
		}
		expect(inked).toBeGreaterThan(8);
		// A one-dot move is a one-pixel move: the same picture, shifted a column.
		const moved = raster(pose(1), true, "quadrant");
		let shifted = 0;
		for (let y = 0; y < drawn.h; y++) {
			for (let x = left; x < left + mask.w; x++) {
				const was = colourOf(drawn.rgb, drawn.w, x, y);
				if (was === colourOf(bare.rgb, bare.w, x, y)) continue;
				shifted++;
				expect(colourOf(moved.rgb, moved.w, x + 1, y), `shift ${x},${y}`).toBe(was);
			}
		}
		expect(shifted).toBe(inked);
	});

	test("the world and the effects use the same axes: a ground cue or the wipe line is one pixel wide per dot column", () => {
		for (const dark of [true, false]) {
			const scene = only(sceneOf(36, 7), []);
			const bg = lookOf(dark).background;
			const bare = raster(scene, dark, "quadrant", 36, 7);
			const cues = [...groundDots(scene.species, scene.width, scene.height, scene.backdropStep), ...backgroundDots(scene.species, scene.width, scene.height, scene.backdropStep)];
			const wanted = new Set(cues.map(cue => `${cue.x},${cue.y >> 1}`));
			let found = 0;
			for (let y = 0; y < bare.h; y++) {
				for (let x = 0; x < bare.w; x++) {
					const drawn = colourOf(bare.rgb, bare.w, x, y) !== bg;
					expect(drawn, `${dark ? "dark" : "light"} cue ${x},${y}`).toBe(wanted.has(`${x},${y}`));
					if (drawn) found++;
				}
			}
			expect(found).toBeGreaterThan(5);
			const wiped = raster({ ...scene, wipe: 31 }, dark, "quadrant", 36, 7);
			for (let y = 0; y < wiped.h; y++) {
				for (let x = 0; x < wiped.w; x++) {
					const same = colourOf(wiped.rgb, wiped.w, x, y) === colourOf(bare.rgb, bare.w, x, y);
					expect(same, `${dark ? "dark" : "light"} wipe ${x},${y}`).toBe(x !== 31);
				}
			}
		}
	});

	test("one gait cycle later, only the flowing details move and they stay visible in both palettes", () => {
		const review: LaneSnapshot = { ...snap, lanes: [{ ...snap.lanes[0]!, intent: "review" }, snap.lanes[1]!] };
		const cases = [
			{ species: "bee", input: snapshot(["running", "running"], ["read", "read"]), maxChangedRows: 1 },
			{ species: "octopus", input: snap, maxChangedRows: 3 },
			{ species: "orca", input: review, maxChangedRows: 1 },
		] as const;
		// 720 ms is a whole three-pose cycle; the two pictures have the same actors and neither falls on a blink.
		for (const { species, input, maxChangedRows } of cases) {
			const early = { ...input, now: 7_200 };
			const late = { ...input, now: 7_920 };
			expect(stageAt(early).species).toBe(species);
			for (const dark of [true, false]) {
				for (const cols of [28, 43]) {
					for (const mode of ["half", "quadrant", "braille"] as const) {
						const draw = (at: LaneSnapshot, motion: boolean) => {
							const options = { motion, dark, colour: "256" } as const;
							return mode === "braille"
								? stageFrame(at, cols, 4, 0, options, NO_ART)
								: stageCellsFrame(at, cols, 4, 0, { ...options, cells: mode }, NO_ART);
						};
						const a = draw(early, true);
						const b = draw(late, true);
						const label = `${species}, ${mode}, ${cols} cols, ${dark ? "dark" : "light"}`;
						const changed = a.filter((row, i) => row !== b[i]).length;
						if (cols === 28 && species !== "orca") expect(changed, label).toBe(0);
						else {
							expect(changed, label).toBeGreaterThan(0);
							expect(changed, label).toBeLessThanOrEqual(maxChangedRows);
						}
						expect(draw(late, false), label).toEqual(draw(early, false));
					}
				}
			}
		}
	});

	test("a blocked actor keeps its red rim through the raster and the codec, and the silhouette reads in both themes", () => {
		const scene = sceneOf(28, 4);
		const director = scene.individuals.find(item => item.lane === -1)!;
		for (const dark of [true, false]) {
			const bare = raster(only(scene, []), dark, "quadrant");
			const plain = raster(only(scene, [director]), dark, "quadrant");
			const blocked = raster(only(scene, [{ ...director, blocked: true }]), dark, "quadrant");
			const luminance = (rgb: Uint8Array, i: number): number => (grey(pack(rgb[i * 3]!, rgb[i * 3 + 1]!, rgb[i * 3 + 2]!)) >> 16) & 0xff;
			let strong = 0;
			for (let i = 0; i < bare.w * bare.h; i++) if (Math.abs(luminance(plain.rgb, i) - luminance(bare.rgb, i)) > 40) strong++;
			expect(strong, `${dark ? "dark" : "light"} contrast`).toBeGreaterThan(10);
			const redPixels = (rgb: Uint8Array): number => {
				let n = 0;
				for (let i = 0; i < rgb.length; i += 3) if (rgb[i]! > rgb[i + 1]! + 40 && rgb[i]! > rgb[i + 2]! + 40) n++;
				return n;
			};
			expect(redPixels(blocked.rgb), `${dark ? "dark" : "light"} rim`).toBeGreaterThan(redPixels(plain.rgb));
			const shown = decode(quadrantRows(blocked.rgb, blocked.w, blocked.h)).pixels.flat();
			expect(shown.filter(c => c >= 0 && ((c >> 16) & 0xff) > ((c >> 8) & 0xff) + 40 && ((c >> 16) & 0xff) > (c & 0xff) + 40).length, `${dark ? "dark" : "light"} coded rim`).toBeGreaterThan(0);
		}
	});

	test("an empty stage is calm: most of its cells are one flat colour", () => {
		for (const dark of [true, false]) {
			const bare = raster(only(sceneOf(36, 7), []), dark, "quadrant", 36, 7);
			const rows = quadrantRows(bare.rgb, bare.w, bare.h);
			const flat = rows.join("").replace(ESCAPE, "").split("").filter(glyph => glyph === " ").length;
			expect(flat / (36 * 7), dark ? "dark" : "light").toBeGreaterThan(0.8);
		}
	});

	test("the finished frame: every row is picture at its exact width, 256 only ever indexed, half unchanged", () => {
		for (const dark of [true, false]) {
			for (const cols of [28, 36, 48]) {
				for (const colour of ["truecolor", "256"] as const) {
					const rows = stageCellsFrame(snap, cols, 4, 1_000, { motion: true, dark, cells: "quadrant", colour }, NO_ART);
					expect(rows).toHaveLength(4);
					for (const row of rows) {
						expect(visibleWidth(row)).toBe(cols);
						if (colour === "256") expect(row).not.toMatch(/[34]8;2;/);
						expect(row.endsWith(RESET)).toBe(true);
						expect(row.replaceAll(ESCAPE, "")).toMatch(new RegExp(`^[ \\u2580-\\u259f]{${cols}}$`, "u"));
					}
					expect(decode(rows).glyphs.every(cells => cells.length === cols)).toBe(true);
					// The same picture rows give the same art: the frame is that picture through the codec and nothing else.
					const picture = stagePicture(snap, cols, rows.length, 1_000, { motion: true, dark, cells: "quadrant" }, "t2", NO_ART);
					expect(rows).toEqual(quadrantRows(picture.rgb, picture.w, picture.h, colour));
				}
			}
		}
		// What every existing caller gets is unchanged: half blocks in truecolor, whatever else is passed with them.
		const legacy = stageCellsFrame(snap, 36, 4, 1_000, { motion: true, dark: true }, NO_ART);
		expect(legacy).toHaveLength(4);
		expect(legacy.every(row => row.replaceAll(ESCAPE, "") === "▀".repeat(36))).toBe(true);
		const half = stagePicture(snap, 36, legacy.length, 1_000, { motion: true, dark: true }, "t2", NO_ART);
		expect(legacy).toEqual(halfBlockRows(half.rgb, half.w, half.h));
		expect(stageCellsFrame(snap, 36, 4, 1_000, { motion: true, dark: true, cells: "half" }, NO_ART)).toEqual(legacy);
		expect(stageCellsFrame(snap, 36, 4, 1_000, { motion: true, dark: true, colour: "256" }, NO_ART)).toEqual(legacy);
	});

	test("a still stage is remembered per mode and depth, never handed back for another", () => {
		const still = { motion: false, dark: true } as const;
		const half = stageCellsFrame(snap, 36, 4, 0, still);
		const quad = stageCellsFrame(snap, 36, 4, 0, { ...still, cells: "quadrant" });
		const indexed = stageCellsFrame(snap, 36, 4, 0, { ...still, cells: "quadrant", colour: "256" });
		expect(quad).not.toEqual(half);
		expect(indexed).not.toEqual(quad);
		expect(quad.join("")).toContain("38;2;");
		expect(indexed.join("")).not.toMatch(/[34]8;2;/);
		expect(half.every(row => row.replaceAll(ESCAPE, "") === "▀".repeat(36))).toBe(true);
		// Asking again, in any order, gives each mode its own picture back; time does not matter while motion is off.
		expect(stageCellsFrame(snap, 36, 4, 0, { ...still, cells: "quadrant", colour: "256" })).toBe(indexed);
		expect(stageCellsFrame(snap, 36, 4, 9_999, { ...still, cells: "quadrant", colour: "256" })).toBe(indexed);
		expect(stageCellsFrame(snap, 36, 4, 0, still)).toEqual(half);
		expect(stageCellsFrame(snap, 36, 4, 0, { ...still, cells: "quadrant" })).toEqual(quad);
		expect(stageCellsFrame(snap, 36, 4, 5, { ...still, cells: "quadrant", colour: "256" })).toEqual(indexed);
		expect(stageCellsFrame({ ...snap }, 36, 4, 0, { ...still, cells: "quadrant" })).toEqual(quad);
	});
});
