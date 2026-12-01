/**
 * The pixel tiers of the stage: the T1 palette and its PNG, the image channel's budget, key and clearing frame,
 * the rows a painter puts beside the lane graph, the T2 half-block cells, the tier choice, and the baked-asset loader.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { Canvas } from "../src/view/lane/canvas.ts";
import { grey, lookOf, pack } from "../src/view/lane/colour.ts";
import { LANE_MIN_COLUMNS } from "../src/view/lane/frame.ts";
import { layout, RETAINED_STATE_WORD, STATE_WORD } from "../src/view/lane/layout.ts";
import type { LanePiece, LaneSnapshot, LaneState, LaneTrack } from "../src/view/lane/model.ts";
import type { Species } from "../src/view/stage/cast.ts";
import { sequenceId, type StageAssets } from "../src/view/stage/assets.ts";
import { BakedAssets, STAGE_ASSETS, STAGE_ASSETS_SCHEMA } from "../src/view/stage/baked.ts";
import { stagePalette } from "../src/view/stage/palette.ts";
import { decodePng, indexedPng } from "../src/view/stage/png.ts";
import { halfBlockRows, stageCellsFrame, stageLaneColours, stagePicture } from "../src/view/stage/render-pixels.ts";
import { paintStage, stageFrame } from "../src/view/stage/render-braille.ts";
import { quadrantRows } from "../src/view/stage/quadrants.ts";
import { ARM_ROOT_RATIO, ARM_TIP_WIDTH_PX, armRadius, changeMask, pixelsPerDot, rasterStage, type RasterPicture } from "../src/view/stage/raster.ts";
import { ANT_DIRECTOR_BASE_PX, ANT_FLOOR_PX, ANT_WORKER_FEET_PX, changeStyle, LOW_TIER_GLYPH, requestableSequences, stageScene, type StageScene } from "../src/view/stage/scene.ts";
import { stageAt } from "../src/view/stage/sequencer.ts";
import { actorMask, birdMask, dotClass, groundDots, markAt, stateMark, type DotClass, type DotMask, type TerminalBeat } from "../src/view/stage/terminal-art.ts";
import { FAKE_ART } from "./stage-fake-art.ts";
import {
	encodeStageFrame,
	FRAME_BUDGET_BYTES,
	joinStageRows,
	PLACEMENT_TOGGLE,
	selectStageTier,
	type StageDrawTier,
	StageImageChannel,
	type StageImagePixels,
	type StageTerminal,
} from "../src/view/stage/t1.ts";

const ANSI = /\x1b\[[0-9;]*m/g;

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

/** A picture with a gradient and one bright square, so the palette and the dither both matter. */
function picture(w: number, h: number): StageImagePixels {
	const rgb = new Uint8Array(w * h * 3);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const i = (y * w + x) * 3;
			rgb[i] = 16 + Math.round((x / w) * 80);
			rgb[i + 1] = 18;
			rgb[i + 2] = 22 + Math.round((y / h) * 120);
			if (x > w / 3 && x < w / 2 && y > h / 3 && y < h / 2) rgb.set([250, 250, 250], i);
		}
	}
	return { w, h, rgb, dark: true, laneColours: [0x66aaff, 0xffaa66] };
}

describe("the T1 palette and frame", () => {
	test("the same picture and lanes give the same bytes; the palette is cached and keyed by lanes and look", () => {
		const a = encodeStageFrame(picture(90, 36));
		const b = encodeStageFrame(picture(90, 36));
		expect(a).toBe(b);
		const palette = stagePalette(true, [0x66aaff, 0xffaa66]);
		expect(stagePalette(true, [0x66aaff, 0xffaa66])).toBe(palette);
		expect(palette.plte.length).toBe(768);
		expect(stagePalette(true, [0x66aaff]).plte).not.toEqual(palette.plte);
		expect(stagePalette(false, [0x66aaff, 0xffaa66]).plte).not.toEqual(palette.plte);
	});

	test("an indexed PNG decodes back to its size, and a palette colour comes back as itself", () => {
		const palette = stagePalette(true, [0x66aaff]);
		const bg = [palette.plte[0]!, palette.plte[1]!, palette.plte[2]!];
		const rgb = new Uint8Array(8 * 4 * 3);
		for (let i = 0; i < 32; i++) rgb.set(bg, i * 3);
		const decoded = decodePng(indexedPng(rgb, 8, 4, palette.plte, palette.lut));
		expect([decoded.w, decoded.h]).toEqual([8, 4]);
		// The background is entry 0; a flat area in it stays it under the ordered dither.
		const centre = (1 * 8 + 1) * 4;
		expect(Math.abs(decoded.rgba[centre]! - bg[0]!) + Math.abs(decoded.rgba[centre + 2]! - bg[2]!)).toBeLessThanOrEqual(12);
		expect(decoded.rgba[centre + 3]).toBe(255);
	});

	test("a new palette costs a frame only the colours it shows: the lookup starts empty and fills as frames meet keys", () => {
		const palette = stagePalette(false, [0x123456, 0x654321, 0xabcdef]);
		const table = palette.lut.index;
		expect(table.every(index => index === -1)).toBe(true);
		const { w, h, rgb } = picture(90, 36);
		const first = indexedPng(rgb, w, h, palette.plte, palette.lut);
		const met = (): number => table.reduce((count, index) => count + (index >= 0 ? 1 : 0), 0);
		expect(met()).toBeGreaterThan(0);
		expect(met()).toBeLessThan(w * h);
		// The filled table gives the same bytes again.
		expect(indexedPng(rgb, w, h, palette.plte, palette.lut)).toEqual(first);
		// Every key holds the nearest palette entry (the first of equally near ones), exactly as a search of the whole
		// palette gives it: a picture of scattered colours meets thousands of keys.
		const noise = new Uint8Array(256 * 64 * 3);
		let seed = 12345;
		for (let i = 0; i < noise.length; i++) noise[i] = (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24;
		indexedPng(noise, 256, 64, palette.plte, palette.lut);
		expect(met()).toBeGreaterThan(8_000);
		const nearest = (key: number): number => {
			const [r, g, b] = [((key >> 11) << 3) | 4, (((key >> 5) & 63) << 2) | 2, ((key & 31) << 3) | 4];
			let best = 0;
			let bestD = Number.POSITIVE_INFINITY;
			for (let i = 0; i < 256; i++) {
				const d = (palette.plte[i * 3]! - r) ** 2 * 3 + (palette.plte[i * 3 + 1]! - g) ** 2 * 4 + (palette.plte[i * 3 + 2]! - b) ** 2 * 2;
				if (d < bestD) [best, bestD] = [i, d];
			}
			return best;
		};
		const wrong: number[] = [];
		table.forEach((index, key) => {
			if (index >= 0 && index !== nearest(key)) wrong.push(key);
		});
		expect(wrong).toEqual([]);
	});
});

describe("the image channel", () => {
	const pixels = (): StageImagePixels => picture(4, 4);
	const sized = (bytes: number) => (): string => "A".repeat(bytes);

	test("one key for every frame and for the clearing frame; between due frames the last source is drawn again", () => {
		const channel = new StageImageChannel("storm-stage:run-1");
		const first = channel.frame(0, 85, pixels)!;
		expect(first.key).toBe("storm-stage:run-1");
		expect(channel.frame(40, 85, pixels)).toBe(first);
		const second = channel.frame(90, 85, pixels)!;
		expect(second.key).toBe(first.key);
		expect(channel.frames).toBe(2);
		expect(channel.showing).toBe(true);
		const clear = channel.clear();
		expect(clear.key).toBe(first.key);
		expect([clear.widthPx, clear.heightPx]).toEqual([4, 4]);
		const transparent = decodePng(Buffer.from(clear.data, "base64"));
		expect(transparent.rgba.every((value, i) => i % 4 !== 3 || value === 0)).toBe(true);
		expect(channel.showing).toBe(false);
	});

	test("a still picture is encoded again only when its record changes", () => {
		let encoded = 0;
		const channel = new StageImageChannel("k", () => `${++encoded}`);
		channel.frame(0, 85, pixels, "a");
		channel.frame(5_000, 85, pixels, "a");
		expect(encoded).toBe(1);
		channel.frame(5_100, 85, pixels, "b");
		expect(encoded).toBe(2);
	});

	test("the payload cap admits 32 KiB but does not send a byte over it or replace the last visible frame", () => {
		let bytes = FRAME_BUDGET_BYTES;
		const channel = new StageImageChannel("k", () => "A".repeat(bytes));
		expect(channel.frame(0, 85, pixels)?.data.length).toBe(FRAME_BUDGET_BYTES);
		bytes++;
		expect(channel.frame(85, 85, pixels)).toBeUndefined();
		expect(channel.frames).toBe(1);
		expect(channel.demoted).toBe(true);
		expect(channel.showing).toBe(true);
	});

	test("over 400 KiB a second even at 4x, the stage drops to T2 and the channel draws nothing more", () => {
		const channel = new StageImageChannel("k", sized(30 * 1024));
		let last: unknown = null;
		for (let t = 0; t < 3_000 && !channel.demoted; t += 10) last = channel.frame(t, 10, pixels);
		expect(channel.demoted).toBe(true);
		expect(last).toBeUndefined();
		expect(channel.frame(5_000, 10, pixels)).toBeUndefined();
	});

	test("a frame no interval can save drops to T2 at once", () => {
		const channel = new StageImageChannel("k", sized(FRAME_BUDGET_BYTES * 2 + 1));
		expect(channel.frame(0, 85, pixels)).toBeUndefined();
		expect(channel.demoted).toBe(true);
	});

	test("under half the budget for a while, the interval comes back down", () => {
		let size = 30 * 1024;
		const channel = new StageImageChannel("k", () => "A".repeat(size));
		for (let t = 0; t <= 130; t += 10) channel.frame(t, 10, pixels);
		expect(channel.stretch).toBe(2);
		size = 1024;
		for (let t = 200; t < 5_000; t += 85) channel.frame(t, 85, pixels);
		expect(channel.stretch).toBe(1);
	});
});

describe("the painter's rows", () => {
	const measure = (row: string): number => (row.includes("\x1b_G") ? 0 : visibleWidth(row));
	const placement = "\x1b_Ga=p,i=1\x1b\\";

	test("kitty direct placements clear and step over their span, toggle on odd frames only, and keep the graph beside them", () => {
		const bands = ["\x1b_Ga=p,i=1,p=1\x1b\\", "\x1b_Ga=p,i=1,p=2\x1b\\"];
		const graph = ["g0", "g1"];
		expect(joinStageRows({ rows: bands, columns: 10 }, 10, 2, graph, 2, measure, true)).toEqual(bands.map((band, i) => `\x1b[10X${band}${PLACEMENT_TOGGLE}\x1b[10C g${i}`));
		expect(joinStageRows({ rows: bands, columns: 10 }, 10, 2, graph, 2, measure, false)).toEqual(bands.map((band, i) => `\x1b[10X${band}\x1b[10C g${i}`));
		// A row of text cells is padded to the gap, never stepped over; a picture row the image did not reach is blank cells.
		const rows = joinStageRows({ rows: [placement, "abc"], columns: 10 }, 10, 3, graph, 2, measure, true);
		expect(rows).toEqual([`\x1b[10X${placement}${PLACEMENT_TOGGLE}\x1b[10C g0`, `abc${" ".repeat(8)}g1`, " ".repeat(13)]);
	});

	test("a sparse graph adds no row below the picture; every graph row past a crowded picture is the graph alone", () => {
		const image = { rows: [placement, placement], columns: 10 };
		const beside = (graph: string): string => `\x1b[10X${placement}${PLACEMENT_TOGGLE}\x1b[10C ${graph}`;
		expect(joinStageRows(image, 10, 2, ["g0"], 2, measure, true)).toEqual([beside("g0"), beside("  ")]);
		const crowded = joinStageRows(image, 10, 2, ["g0", "g1", "g2", "g3"], 2, measure, true);
		expect(crowded.slice(0, 2)).toEqual([beside("g0"), beside("g1")]);
		// Below the picture: blank stage cells and the gap, then the graph; no erase, placement or toggle reaches them.
		expect(crowded.slice(2)).toEqual([`${" ".repeat(11)}g2`, `${" ".repeat(11)}g3`]);
	});

	test("a picture narrower than the stage leaves no cell beside it unwritten, and one that covers nothing is all spaces", () => {
		const reserved = "\x1b[0m";
		const [narrow] = joinStageRows({ rows: [reserved], columns: 7 }, 10, 1, ["g"], 1, () => 0, false);
		expect(narrow).toBe(`${reserved}\x1b[7C    g`);
		const [none] = joinStageRows({ rows: [reserved], columns: 0 }, 10, 1, ["g"], 1, () => 0, false);
		expect(none).toBe(`${reserved}${" ".repeat(11)}g`);
		// The host never reports more cells than it was given; a wrong report cannot push the graph off its column.
		const [over] = joinStageRows({ rows: [reserved], columns: 99 }, 10, 1, ["g"], 1, () => 0, false);
		expect(over).toBe(`${reserved}\x1b[10C g`);
		// A kitty placement erases only the cells it spans; a graph row below the picture starts at the same column.
		expect(joinStageRows({ rows: [placement], columns: 7 }, 10, 1, ["g", "h"], 1, measure, true)).toEqual([
			`\x1b[7X${placement}${PLACEMENT_TOGGLE}\x1b[7C    g`,
			`${" ".repeat(11)}h`,
		]);
	});
});

describe("T2 half blocks", () => {
	test("the top pixel is the foreground and the bottom one the background, one cell per column", () => {
		const rgb = new Uint8Array([
			255, 0, 0, 0, 255, 0,
			0, 0, 255, 255, 255, 255,
		]);
		const [row] = halfBlockRows(rgb, 2, 2);
		expect(row).toBe("\x1b[38;2;255;0;0m\x1b[48;2;0;0;255m▀\x1b[38;2;0;255;0m\x1b[48;2;255;255;255m▀\x1b[0m");
	});

	test("the T2 stage is the picture's half blocks on every row, at the rows and width it is given", () => {
		const snap = snapshot(["running", "running"], ["read", "write"]);
		for (const cols of [28, 36, 48]) {
			const rows = stageCellsFrame(snap, cols, 4, 1_000, { motion: true, dark: true });
			expect(rows).toHaveLength(4);
			for (const row of rows) expect(row.replace(ANSI, "")).toBe("▀".repeat(cols));
			const picture = stagePicture(snap, cols, rows.length, 1_000, { motion: true, dark: true }, "t2");
			expect(rows).toEqual(halfBlockRows(picture.rgb, picture.w, picture.h));
		}
		const still = stageCellsFrame(snap, 36, 4, 0, { motion: false, dark: false });
		expect(stageCellsFrame(snap, 36, 4, 9_999, { motion: false, dark: false })).toEqual(still);
	});

	test("lanes past the stage's slots gather as a drawn swarm, and the stage spends no row on their count", () => {
		const crowd = (lanes: number): LaneSnapshot => snapshot(Array.from({ length: lanes }, () => "running" as const), ["read", "write"]);
		let crowded = 0;
		for (const lanes of [7, 16, 30]) {
			for (const cols of [28, 29, 30, 36, 48]) {
				const snap = crowd(lanes);
				const scene = stageScene({ snapshot: snap, moment: stageAt(snap, snap.now, true), cols, rows: 4, t: 0, motion: false, tier: "t2" } as Parameters<typeof stageScene>[0]);
				if (scene.swarm === undefined) continue;
				crowded++;
				const { swarm: _swarm, ...alone } = scene;
				const [swarmed, bare] = [scene, alone].map(s => rasterStage({ scene: s, snapshot: snap, tier: "t2", cols, rows: 4, dark: true, liveT: 0, motion: false, assets: STAGE_ASSETS }).rgb);
				expect(swarmed, `${lanes} lanes, ${cols} cols: swarm ink`).not.toEqual(bare);
				const rows = stageCellsFrame(snap, cols, 4, 0, { motion: true, dark: true });
				expect(rows).toHaveLength(4);
				for (const row of rows) expect(row.replace(ANSI, "")).toBe("▀".repeat(cols));
			}
		}
		expect(crowded).toBeGreaterThanOrEqual(10);
	});
});

describe("choosing the tier", () => {
	const terminal = (over: Partial<StageTerminal>): StageTerminal => ({ images: "kitty", multiplexer: null, placeholders: true, truecolor: true, ssh: false, ...over });
	const rows: Array<[string, StageTerminal, boolean, StageDrawTier]> = [
		["kitty", terminal({}), true, "t1"],
		["iTerm2", terminal({ images: "iterm", placeholders: false }), true, "t1"],
		["SIXEL moving", terminal({ images: "sixel", placeholders: false }), true, "t2"],
		["SIXEL still", terminal({ images: "sixel", placeholders: false }), false, "t1"],
		["no images", terminal({ images: null }), true, "t2"],
		["SSH", terminal({ ssh: true }), true, "t2"],
		["SSH with single-width quadrants at 256 colours", terminal({ ssh: true, truecolor: false, colors: 256, quadrants: true }), true, "t2"],
		["SSH at 256 colours without single-width quadrants", terminal({ ssh: true, truecolor: false, colors: 256 }), true, "t3"],
		["SSH at unknown depth stays conservative", terminal({ ssh: true, truecolor: false, quadrants: true }), true, "t3"],
		["tmux with kitty placeholders", terminal({ multiplexer: "tmux" }), true, "t1"],
		["tmux with direct placement", terminal({ multiplexer: "tmux", placeholders: false }), true, "t2"],
		["256 colours", terminal({ truecolor: false }), true, "t3"],
	];
	for (const [name, term, motion, tier] of rows) test(name, () => expect(selectStageTier(term, motion)).toBe(tier));
});

describe("the baked assets (format v1)", () => {
	const dir = mkdtempSync(join(tmpdir(), "storm-stage-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	/** A grey+alpha (colour type 4) PNG whose pixel at column x has grey = x and alpha 255. */
	function greyAlpha(w: number, h: number): Uint8Array {
		const chunk = (type: string, data: Uint8Array): Buffer => {
			const head = Buffer.alloc(8);
			head.writeUInt32BE(data.length, 0);
			head.write(type, 4, "latin1");
			const crc = Buffer.alloc(4);
			crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
			return Buffer.concat([head, data, crc]);
		};
		const ihdr = Buffer.alloc(13);
		ihdr.writeUInt32BE(w, 0);
		ihdr.writeUInt32BE(h, 4);
		ihdr[8] = 8;
		ihdr[9] = 4;
		const raw = Buffer.alloc((w * 2 + 1) * h);
		for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([x, 255], y * (w * 2 + 1) + 1 + x * 2);
		return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
	}

	// Three 18x18 frames side by side; T2 frames are 2x2 (one pixel per half cell).
	writeFileSync(join(dir, "work-t1.png"), greyAlpha(54, 18));
	writeFileSync(join(dir, "work-t2.png"), greyAlpha(6, 2));
	writeFileSync(join(dir, "work-accent.png"), greyAlpha(54, 18));
	writeFileSync(join(dir, "index.json"), JSON.stringify({
		schema: STAGE_ASSETS_SCHEMA,
		cell: { w: 9, h: 18 },
		sequences: {
			"octopus/worker/work": { w: 18, h: 18, anchor: { x: 9, y: 9 }, frameMs: 100, frames: 3, loop: true, t1: "work-t1.png", t2: "work-t2.png", accent: { t1: "work-accent.png", t2: "work-t2.png" } },
			"octopus/worker/broken": { w: 18 },
		},
	}));
	const assets = new BakedAssets(pathToFileURL(`${dir}/`));
	const work = sequenceId("octopus", "worker", "work");

	test("a baked sequence reads its meta and cuts the frame for the time, looping", () => {
		expect(assets.baked(work)).toBe(true);
		expect(assets.meta(work)).toEqual({ durationMs: 300, loop: true, size: { w: 18, h: 18 }, anchor: { x: 9, y: 9 } });
		const frameAt = (t: number): number => assets.frame(work, t, "t1")!.rgba[0]!;
		// Grey at the frame's first column is its x on the sheet: frame k starts at 18 * k.
		expect([frameAt(0), frameAt(150), frameAt(250), frameAt(350)]).toEqual([0, 18, 36, 0]);
		const t2 = assets.frame(work, 150, "t2")!;
		expect([t2.tier, t2.w, t2.h, t2.rgba[0]]).toEqual(["t2", 2, 2, 2]);
		expect(assets.accent(work, 0, "t1")?.w).toBe(18);
	});

	test("an unbaked or malformed sequence draws nothing", () => {
		const bee = sequenceId("bee", "worker", "work");
		expect(assets.baked(bee)).toBe(false);
		expect(assets.meta(bee)).toBeUndefined();
		expect(assets.frame(bee, 0, "t1")).toBeUndefined();
		expect(assets.accent(bee, 0, "t1")).toBeUndefined();
		expect(assets.baked(sequenceId("octopus", "worker", "broken"))).toBe(false);
		// No index at all: nothing is baked and nothing is drawn.
		const none = new BakedAssets(pathToFileURL(`${tmpdir()}/storm-no-such-dir/`));
		expect(none.baked(work)).toBe(false);
		expect(none.frame(work, 0, "t1")).toBeUndefined();
	});

	test("no shape of index.json throws, at load or while drawing: the stage draws what is well formed and nothing else", () => {
		const good = { w: 18, h: 18, anchor: { x: 9, y: 9 }, frameMs: 100, frames: 3, loop: true, t1: "work-t1.png", t2: "work-t2.png" };
		const index = (sequences: unknown, over: object = {}): string => JSON.stringify({ schema: STAGE_ASSETS_SCHEMA, cell: { w: 9, h: 18 }, sequences, ...over });
		const entry = (over: object): string => index({ [work]: { ...good, ...over } });
		const snap = snapshot(["running", "running"], ["read", "write"]);
		const shapes: Array<[name: string, json: string, baked: boolean]> = [
			["the value null", "null", false],
			["a string", "\"index\"", false],
			["a number", "5", false],
			["an array", "[]", false],
			["truncated", "{\"schema\":", false],
			["cell: null", index({ [work]: good }, { cell: null }), false],
			["cell: a string", index({ [work]: good }, { cell: "9x18" }), false],
			["sequences: null", index(null), false],
			["sequences: an array", index([good]), false],
			["sequences: a string", index("work"), false],
			["an entry that is null", index({ [work]: null }), false],
			["anchor: null", entry({ anchor: null }), false],
			["anchor: strings", entry({ anchor: { x: "9", y: "9" } }), false],
			["frames: 2.5", entry({ frames: 2.5 }), false],
			["w: 10.3", entry({ w: 10.3 }), false],
			["h: 1e999", entry({ h: 1 }).replace("\"h\":1", "\"h\":1e999"), false],
			["accent: null", entry({ accent: null }), true],
			["accent: a string", entry({ accent: "work-accent.png" }), true],
			["accent: numbers", entry({ accent: { t1: 1, t2: 2 } }), true],
			["a sheet that is missing", entry({ t1: "missing.png", accent: { t1: "missing.png", t2: "missing.png" } }), true],
			["fields this version does not know", entry({ sha256: { t1: "ab", t2: "cd" }, note: [1, 2] }), true],
		];
		for (const [name, json, baked] of shapes) {
			const at = mkdtempSync(join(dir, "shape-"));
			for (const sheet of ["work-t1.png", "work-t2.png", "work-accent.png"]) writeFileSync(join(at, sheet), readFileSync(join(dir, sheet)));
			writeFileSync(join(at, "index.json"), json);
			const drawn = (): unknown => {
				const shaped = new BakedAssets(pathToFileURL(`${at}/`));
				for (const tier of ["t1", "t2"] as const) {
					shaped.meta(work);
					shaped.frame(work, 150, tier);
					shaped.accent(work, 150, tier);
				}
				stagePicture(snap, 28, 4, 500, { motion: true, dark: true }, "t1", shaped);
				stageCellsFrame(snap, 28, 4, 500, { motion: true, dark: true }, shaped);
				return shaped.baked(work);
			};
			expect(drawn, name).not.toThrow();
			expect(drawn(), name).toBe(baked);
		}
		// A malformed accent drops the accent only; an unknown field changes nothing.
		const at = mkdtempSync(join(dir, "accent-"));
		for (const sheet of ["work-t1.png", "work-t2.png"]) writeFileSync(join(at, sheet), readFileSync(join(dir, sheet)));
		writeFileSync(join(at, "index.json"), entry({ accent: null, sha256: "x" }));
		const shaped = new BakedAssets(pathToFileURL(`${at}/`));
		expect(shaped.accent(work, 0, "t1")).toBeUndefined();
		expect(shaped.frame(work, 0, "t1")?.w).toBe(18);
		expect(shaped.meta(work)).toEqual(assets.meta(work)!);
	});
});

test("the octopus's arms run from its body to every arm tip on stage", () => {
	const snap = snapshot(["running", "running", "running"], ["read", "write", "write"]);
	const scene = stageScene({ snapshot: snap, moment: stageAt(snap, snap.now, false), cols: 36, rows: 4, t: 0, motion: false });
	expect(scene.species).toBe("octopus");
	const tips = scene.individuals.filter(item => item.lane >= 0);
	expect(scene.arms.map(arm => arm.lane)).toEqual(tips.map(item => item.lane));
	for (const arm of scene.arms) {
		const tip = tips.find(item => item.lane === arm.lane)!;
		expect([arm.to.x, arm.to.y]).toEqual([tip.x, tip.y]);
	}
	const bee = snapshot(["running", "running"], ["read", "read"]);
	expect(stageScene({ snapshot: bee, moment: stageAt(bee, bee.now, false), cols: 36, rows: 4, t: 0, motion: false }).arms).toEqual([]);
});

test("light octopus ink separates the body and arms from their water in T1 and T2", () => {
	const snap = snapshot(["running", "running", "running"], ["read", "write", "write"]);
	const [cols, rows] = [40, 7];
	const scene = stageScene({ snapshot: snap, moment: stageAt(snap, snap.now, false), cols, rows, t: 0, motion: false });
	const body = scene.individuals.find(item => item.lane === -1)!;
	const arm = scene.arms[0]!;
	const water: typeof scene = { ...scene, individuals: [], arms: [] };
	const palette = stagePalette(false, stageLaneColours(snap, false));
	for (const tier of ["t1", "t2"] as const) {
		const draw = (scene: typeof water) => {
			const { w, h, rgb } = rasterStage({ scene, snapshot: snap, tier, cols, rows, dark: false, liveT: 0, motion: false, assets: STAGE_ASSETS });
			const pixels = tier === "t1" ? decodePng(indexedPng(rgb, w, h, palette.plte, palette.lut)).rgba : rgb;
			const stride = tier === "t1" ? 4 : 3;
			return (x: number, y: number): number => {
				const i = (y * w + x) * stride;
				return grey(pack(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!)) & 0xff;
			};
		};
		const actor = draw(scene);
		const background = draw(water);
		const k = pixelsPerDot(tier);
		const bodyInk: number[] = [];
		// The middle of the mantle; exclude the dark eye accents and bright rim.
		for (let y = Math.ceil((body.y - 2.8) * k); y <= (body.y - 1) * k; y++) {
			for (let x = Math.ceil((body.x - 2) * k); x <= (body.x + 2) * k; x++) bodyInk.push(background(x, y) - actor(x, y));
		}
		bodyInk.sort((a, b) => a - b);
		expect(bodyInk[Math.floor(bodyInk.length / 2)]!, `${tier} mantle`).toBeGreaterThan(75);

		// The stroke midway to the tip; allow its antialiasing to put the strongest ink in the neighboring pixel.
		const armInk = [0.35, 0.45, 0.55, 0.65].map(u => {
			const v = 1 - u;
			const x = Math.floor((v * v * arm.from.x + 2 * v * u * arm.control.x + u * u * arm.to.x) * k);
			const y = Math.floor((v * v * arm.from.y + 2 * v * u * arm.control.y + u * u * arm.to.y) * k);
			return Math.max(...[y - 1, y, y + 1].map(py => background(x, py) - actor(x, py)));
		});
		expect(armInk.reduce((sum, value) => sum + value, 0) / armInk.length, `${tier} arm`).toBeGreaterThan(tier === "t1" ? 90 : 50);
	}
});

describe("backgrounds and species changes", () => {
	const bgFrame = (tier: "t1" | "t2") => {
		const [w, h] = tier === "t1" ? [432, 90] : [48, 10];
		const rgba = new Uint8ClampedArray(w * h * 4);
		for (let i = 0; i < w * h; i++) rgba.set([255, 255, 255, 255], i * 4);
		return { tier, w, h, rgba } as const;
	};
	/** Art with only a background for the owl. */
	const onlyBackground: StageAssets = {
		meta: id => (id === "owl/fx/background" ? { durationMs: 1000, loop: true, size: { w: 432, h: 90 }, anchor: { x: 0, y: 0 } } : undefined),
		frame: (id, _t, tier) => (id === "owl/fx/background" ? bgFrame(tier) : undefined),
	};

	test("the background sits on the stage's floor, cut at its width; above it the stage stays empty; without the sequence nothing is drawn", () => {
		const snap = snapshot([]);
		const moment = stageAt(snap, snap.now, false);
		const scene = stageScene({ snapshot: snap, moment, cols: 20, rows: 6, t: 0, motion: false });
		expect(scene.species).toBe("owl");
		const pixel = (rgb: Uint8Array, w: number, x: number, y: number): number[] => [...rgb.subarray((y * w + x) * 3, (y * w + x) * 3 + 3)];
		const drawn = rasterStage({ scene, snapshot: snap, tier: "t1", cols: 20, rows: 6, dark: true, liveT: 0, motion: false, assets: onlyBackground });
		expect([drawn.w, drawn.h]).toEqual([180, 108]);
		const bg = pixel(drawn.rgb, drawn.w, 5, 5);
		// 108 - 90 = 18 empty rows on top, then the background.
		expect(pixel(drawn.rgb, drawn.w, 5, 17)).toEqual(bg);
		expect(pixel(drawn.rgb, drawn.w, 5, 40)).not.toEqual(bg);
		const bare = rasterStage({ scene, snapshot: snap, tier: "t1", cols: 20, rows: 6, dark: true, liveT: 0, motion: false, assets: { meta: () => undefined, frame: () => undefined } });
		expect(pixel(bare.rgb, bare.w, 5, 40)).toEqual(bg);
	});

	test("each change of the species-change table (docs/stage.md \"종 전환\") has its edge; a pair it does not name sweeps", () => {
		expect(changeStyle("bee", "octopus")).toBe("rise");
		expect(changeStyle("octopus", "ant")).toBe("sink");
		expect(changeStyle("ant", "orca")).toBe("rise");
		expect(changeStyle("orca", "octopus")).toBe("sweep");
		expect(changeStyle("bee", "owl")).toBe("dim");
		expect(changeStyle("owl", "ant")).toBe("radial");
		expect(changeStyle("octopus", "starling")).toBe("fade");
		const rise = { from: "bee", to: "octopus", progress: 0.5, style: "rise" } as const;
		// The water has risen halfway: the bottom is the new world, the top still the old.
		expect(changeMask(rise, 10, 99, 100, 100, 1)).toBe(1);
		expect(changeMask(rise, 10, 1, 100, 100, 1)).toBe(0);
		const sink = { ...rise, style: "sink" } as const;
		expect(changeMask(sink, 10, 1, 100, 100, 1)).toBe(1);
		expect(changeMask(sink, 10, 99, 100, 100, 1)).toBe(0);
	});

	test("during a handoff the leaving species retreats, the arriving one gathers, and a piece keeps its place", () => {
		// Bee for 5 s, then a writer joins: the octopus stands its 0.7 s dwell and takes over in a handoff at 5.7 s.
		const lanes: LaneTrack[] = [
			{ name: "a", label: "", dependsOn: [], slot: 0, intent: "read", spans: [{ from: 0, state: "running" }], pieces: [{ id: "r", state: "pending" }] },
			{ name: "b", label: "", dependsOn: [], slot: 1, intent: "write", spans: [{ from: 0, to: 5_000, state: "reserved" }, { from: 5_000, state: "running" }] },
		];
		const at = (now: number): LaneSnapshot => ({ now, phases: [{ from: 0, phase: "workers" }], rounds: [0], complete: false, milestones: [], lanes });
		const scene = (now: number) => {
			const snap = at(now);
			return stageScene({ snapshot: snap, moment: stageAt(snap, now), cols: 36, rows: 4, t: now, motion: true });
		};
		const before = scene(5_690);
		const start = scene(5_701);
		const mid = scene(6_300);
		expect(before.species).toBe("bee");
		expect(mid.change).toMatchObject({ from: "bee", to: "octopus", style: "rise" });
		const seqs = mid.individuals.map(item => item.seq);
		expect(seqs.filter(seq => seq.startsWith("bee/")).every(seq => seq.endsWith("/excluded"))).toBe(true);
		expect(seqs.filter(seq => seq.startsWith("octopus/")).every(seq => seq.endsWith("/gather"))).toBe(true);
		expect(seqs.some(seq => seq.startsWith("bee/"))).toBe(true);
		const piece = (s: ReturnType<typeof scene>) => s.pieces.find(p => p.id === "r")!;
		expect(Math.abs(piece(start).x - piece(before).x)).toBeLessThan(1);
		expect(Math.abs(piece(start).y - piece(before).y)).toBeLessThan(1);
		// After the handoff the octopus works in its own poses and no change is left.
		const after = scene(7_700);
		expect(after.change).toBeUndefined();
		expect(after.individuals.every(item => item.seq.startsWith("octopus/") && !item.seq.endsWith("/gather"))).toBe(true);
	});

	test("orcas swimming left along the bottom of their orbit are mirrored", () => {
		const snap = snapshot(["reviewing", "reviewing", "reviewing", "reviewing"]);
		const scene = stageScene({ snapshot: snap, moment: stageAt(snap, snap.now, false), cols: 40, rows: 4, t: 0, motion: false });
		expect(scene.species).toBe("orca");
		const workers = scene.individuals.filter(item => item.lane >= 0);
		const centre = scene.individuals.find(item => item.lane < 0)!.y;
		for (const item of workers) expect(item.flip === true).toBe(item.y > centre + 0.01);
	});

	test("between rounds every species' director rests; at work it does not", () => {
		for (const [states, intents] of [[["running", "running"], ["read", "write"]], [[], []], [["reviewing"], ["write"]]] as const) {
			const base = snapshot([...states], [...intents]);
			const resting: LaneSnapshot = { ...base, phases: [{ from: 0, to: 30_000, phase: "workers" }, { from: 30_000, phase: "between-rounds" }] };
			const director = (snap: LaneSnapshot) => stageScene({ snapshot: snap, moment: stageAt(snap, snap.now, false), cols: 36, rows: 4, t: 0, motion: false }).individuals.find(item => item.lane < 0)!.seq;
			expect(director(resting)).toMatch(/\/director\/rest$/);
			expect(director(base)).toMatch(/\/director\/work$/);
		}
	});

	test("at T2 the flock is hand-authored bird silhouettes, independent of the T1 sheets", () => {
		const snap: LaneSnapshot = { ...snapshot(["running"], ["read"]), now: 500, milestones: [{ at: 0, kind: "start" }] };
		const scene = stageScene({ snapshot: snap, moment: stageAt(snap, 500, true), cols: 30, rows: 4, t: 500, motion: true });
		expect(scene.species).toBe("starling");
		expect(scene.flock.length).toBeGreaterThan(0);
		/** A dim bird: grey 64, fully opaque, 18x18 at T1 and 2x2 at T2. */
		const dimBird = (tier: "t1" | "t2") => {
			const side = tier === "t1" ? 18 : 2;
			const rgba = new Uint8ClampedArray(side * side * 4);
			for (let i = 0; i < side * side; i++) rgba.set([64, 64, 64, 255], i * 4);
			return { tier, w: side, h: side, rgba } as const;
		};
		const withBird: StageAssets = {
			meta: id => (id === "starling/worker/fly" ? { durationMs: 166, loop: true, size: { w: 18, h: 18 }, anchor: { x: 9, y: 9 } } : undefined),
			frame: (id, _t, tier) => (id === "starling/worker/fly" ? dimBird(tier) : undefined),
		};
		const none: StageAssets = { meta: () => undefined, frame: () => undefined };
		const draw = (tier: "t1" | "t2", assets: StageAssets, s = scene) => rasterStage({ scene: s, snapshot: snap, tier, cols: 30, rows: 4, dark: true, liveT: 500, motion: true, assets }).rgb;
		expect(draw("t2", withBird)).toEqual(draw("t2", none));
		expect(draw("t1", withBird)).not.toEqual(draw("t1", none));
		// The flock is more than dots: its chevrons span several half-block pixels, not one each.
		const birds = draw("t2", none);
		const empty = draw("t2", none, { ...scene, flock: [] });
		let changed = 0;
		for (let i = 0; i < birds.length; i += 3) if (birds[i] !== empty[i] || birds[i + 1] !== empty[i + 1] || birds[i + 2] !== empty[i + 2]) changed++;
		expect(changed).toBeGreaterThan(18);
	});

	test("the octopus's arm meets the tip sprite at its width: 5.2 px at T1, the same share of a cell at T2, never under a pixel", () => {
		expect(armRadius(1, pixelsPerDot("t1")) * 2).toBeCloseTo(ARM_TIP_WIDTH_PX, 5);
		// Thick at the body, thin at the tip: the root is 1.8 times the tip's width.
		expect(armRadius(0, pixelsPerDot("t1")) / armRadius(1, pixelsPerDot("t1"))).toBeCloseTo(ARM_ROOT_RATIO, 5);
		expect(armRadius(1, pixelsPerDot("t2"))).toBe(Math.max(0.5, (ARM_TIP_WIDTH_PX / 2 / 9) * 1));
	});

	test("ants stand on the burrow floor whatever the stage's height: 5 and 12 rows", () => {
		const snap = snapshot(["running", "reserved"], ["write", "write"]);
		snap.lanes.forEach(lane => Object.assign(lane, { unscoped: true }));
		// The ant art's own boxes: a worker 45x36 anchored at (22,18), the structure 72x63 anchored on its base (36,57).
		const antArt: StageAssets = {
			meta: id => (id.startsWith("ant/worker/") ? { durationMs: 1000, loop: true, size: { w: 45, h: 36 }, anchor: { x: 22, y: 18 } }
				: id.startsWith("ant/director/") ? { durationMs: 1000, loop: true, size: { w: 72, h: 63 }, anchor: { x: 36, y: 57 } }
				: undefined),
			frame: () => undefined,
		};
		for (const rows of [4, 11]) {
			const scene = stageScene({ snapshot: snap, moment: stageAt(snap, snap.now, false), cols: 36, rows, t: 0, motion: false, assets: antArt });
			expect(scene.species).toBe("ant");
			const k = pixelsPerDot("t1");
			const floor = rows * 18 - ANT_FLOOR_PX;
			const director = scene.individuals.find(item => item.lane < 0)!;
			expect(director.y * k + ANT_DIRECTOR_BASE_PX).toBeCloseTo(floor, 5);
			for (const ant of scene.individuals.filter(item => item.lane >= 0)) expect(ant.y * k + ANT_WORKER_FEET_PX).toBeCloseTo(floor, 5);
		}
	});

	test("every individual's sprite box stays inside the picture, the octopus's upper arm tips on a four-row picture too", () => {
		const snap = snapshot(["running", "running", "running", "running", "running", "running"], ["read", "write", "read", "write", "read", "write"]);
		for (const rows of [4, 7, 11]) {
			const scene = stageScene({ snapshot: snap, moment: stageAt(snap, snap.now, false), cols: 36, rows, t: 0, motion: false });
			expect(scene.species).toBe("octopus");
			const k = pixelsPerDot("t1");
			for (const item of scene.individuals) {
				const box = STAGE_ASSETS.meta(item.seq)!;
				expect(item.y * k - box.anchor.y).toBeGreaterThanOrEqual(-1e-6);
				expect(item.y * k - box.anchor.y + box.size.h).toBeLessThanOrEqual(rows * 18 + 1e-6);
			}
		}
	});
});

describe("the director's own edit and the finale's species", () => {
	const director = (snap: LaneSnapshot) =>
		stageScene({ snapshot: snap, moment: stageAt(snap, snap.now, false), cols: 36, rows: 4, t: 0, motion: false }).individuals.find(item => item.lane < 0)!.seq;

	test("while the director edits a file itself, the owl re-grips its piece; other species' directors do not change", () => {
		const alone = snapshot(["idle"]);
		expect(director(alone)).toBe("owl/director/work");
		expect(director({ ...alone, directorEditing: true })).toBe("owl/director/edit");
		const busy = snapshot(["running", "running"], ["read", "write"]);
		expect(director({ ...busy, directorEditing: true })).toBe("octopus/director/work");
	});

	test("the finale belongs to the team that did the work, though the owl stood in when the last lane settled", () => {
		const done: LaneSnapshot = {
			now: 20_000,
			phases: [{ from: 0, to: 15_000, phase: "workers" }, { from: 15_000, phase: "stopping" }],
			rounds: [0],
			complete: true,
			milestones: [],
			lanes: [
				{ name: "a", label: "", dependsOn: [], slot: 0, intent: "read", spans: [{ from: 0, to: 10_000, state: "running" }, { from: 10_000, state: "accepted" }] },
				{ name: "b", label: "", dependsOn: [], slot: 1, intent: "write", spans: [{ from: 0, to: 11_000, state: "running" }, { from: 11_000, state: "accepted" }] },
			],
		};
		expect(stageAt(done, 12_000).cast.species).toBe("owl");
		expect(stageAt(done, 20_000).cast).toMatchObject({ species: "octopus", pose: "finale" });
	});
});

describe("pieces never cover the director", () => {
	const pieces: LanePiece[] = [{ id: "p1", state: "accepted" }, { id: "p2", state: "accepted" }, { id: "p3", state: "pending" }, { id: "p4", state: "reviewable" }];
	const casts: Array<[Species, LaneSnapshot]> = [
		["octopus", snapshot(["running", "running"], ["read", "write"])],
		["bee", snapshot(["running", "running"], ["read", "read"])],
		["ant", (() => {
			const s = snapshot(["running", "reserved"], ["write", "write"]);
			s.lanes.forEach(lane => Object.assign(lane, { unscoped: true }));
			return s;
		})()],
		["orca", snapshot(["reviewing", "reviewing"])],
		["owl", snapshot(["idle", "submitted"])],
	];
	for (const [species, base] of casts) {
		for (const rows of [4, 7, 11]) {
			test(`${species}, ${rows} picture rows: every piece is clear of the director's sprite box`, () => {
				const snap: LaneSnapshot = { ...base, lanes: base.lanes.map(lane => ({ ...lane, pieces })) };
				const scene = stageScene({ snapshot: snap, moment: stageAt(snap, snap.now, false), cols: 36, rows, t: 0, motion: false });
				expect(scene.species).toBe(species);
				const director = scene.individuals.find(item => item.lane < 0)!;
				const meta = STAGE_ASSETS.meta(director.seq)!;
				const k = pixelsPerDot("t1");
				const box = { x0: director.x * k - meta.anchor.x, y0: director.y * k - meta.anchor.y };
				expect(scene.pieces.length).toBeGreaterThan(0);
				for (const piece of scene.pieces) {
					// The piece as drawn: a disc of 0.7 dot around (x + 0.5, y).
					const [px, py, r] = [(piece.x + 0.5) * k, piece.y * k, 0.7 * k];
					const overlaps = px + r > box.x0 && px - r < box.x0 + meta.size.w && py + r > box.y0 && py - r < box.y0 + meta.size.h;
					expect(overlaps, `${piece.id} at ${piece.x.toFixed(1)},${piece.y.toFixed(1)}`).toBe(false);
				}
			});
		}
	}
});

describe("the art holds exactly the sequences the scene can ask for", () => {
	const index = (() => {
		try {
			return JSON.parse(readFileSync(new URL("../assets/stage/index.json", import.meta.url), "utf8")) as { sequences: Record<string, unknown> };
		} catch {
			return undefined;
		}
	})();
	for (const species of ["octopus", "bee", "ant", "orca", "owl", "starling"] as const) {
		// With baked art in the package, every species must be complete; only a checkout without the art skips.
		test.skipIf(index === undefined)(`${species}: every requestable sequence is baked`, () => {
			const missing = requestableSequences(species).filter(id => index!.sequences[id] === undefined);
			expect(missing).toEqual([]);
		});
	}
	// The other direction: the package ships no art the scene never draws.
	test.skipIf(index === undefined)("nothing is baked that the scene cannot ask for", () => {
		const requestable = new Set<string>((["octopus", "bee", "ant", "orca", "owl", "starling"] as const).flatMap(species => requestableSequences(species)));
		const unused = Object.keys(index!.sequences).filter(id => !requestable.has(id));
		expect(unused).toEqual([]);
	});
	test("the list is the scene's: a species' ids all name it, and the owl and starlings have no lane workers' poses", () => {
		for (const species of ["octopus", "bee", "ant", "orca", "owl", "starling"] as const) {
			expect(requestableSequences(species).every(id => id.startsWith(`${species}/`))).toBe(true);
		}
		expect(requestableSequences("owl").some(id => id.startsWith("owl/worker/"))).toBe(false);
		expect(requestableSequences("owl")).toContain("owl/director/edit");
		expect(requestableSequences("starling")).toEqual(["starling/fx/background", "starling/director/gather", "starling/worker/fly"]);
	});
});

describe("hand-authored terminal art", () => {
	const NO_ART: StageAssets = { meta: () => undefined, frame: () => undefined };
	const SPECIES = ["octopus", "bee", "ant", "orca", "owl", "starling"] as const;

	/** One working cast per species; the starlings gather from a replan a second ago. */
	function speciesSnapshot(species: Species): LaneSnapshot {
		switch (species) {
			case "octopus":
				return snapshot(["running", "running"], ["read", "write"]);
			case "bee":
				return snapshot(["running", "running"], ["read", "read"]);
			case "ant": {
				const s = snapshot(["running", "running", "reserved"], ["write", "write", "write"]);
				Object.assign(s.lanes[0]!, { job: true, intent: "job", unscoped: true });
				s.lanes[1]!.unscoped = true;
				return s;
			}
			case "orca":
				return snapshot(["reviewing", "reviewing"], ["write", "write"]);
			case "owl":
				return snapshot(["idle", "submitted"], ["write", "read"]);
			case "starling":
				return { ...snapshot(["running"], ["read"]), milestones: [{ at: 0, kind: "start" }, { at: 59_000, kind: "replan" }] };
		}
	}

	const sceneOf = (snap: LaneSnapshot, cols: number, rows: number, tier: "t1" | "t2" | "t3"): StageScene =>
		stageScene({ snapshot: snap, moment: stageAt(snap, snap.now, true), cols, rows, t: 1_000, motion: true, tier } as Parameters<typeof stageScene>[0]);

	/** The picture with its actors, results and weather removed: what the species' world alone puts on stage. */
	const bareOf = (scene: StageScene): StageScene => {
		const { rainbow: _rainbow, wipe: _wipe, change: _change, ...rest } = scene;
		return { ...rest, individuals: [], pieces: [], pieceClusters: [], flock: [], arms: [], bolts: [], bursts: [] };
	};

	const pixels = (snap: LaneSnapshot, cols: number, rows: number, dark = true) =>
		stagePicture(snap, cols, rows, 1_000, { motion: true, dark }, "t2", NO_ART).rgb;

	const lum = (rgb: Uint8Array): Int16Array => {
		const out = new Int16Array(rgb.length / 3);
		for (let i = 0; i < out.length; i++) out[i] = (grey(pack(rgb[i * 3]!, rgb[i * 3 + 1]!, rgb[i * 3 + 2]!)) >> 16) & 0xff;
		return out;
	};
	const differing = (a: Int16Array, b: Int16Array, min = 24): number => {
		let n = 0;
		for (let i = 0; i < a.length; i++) if (Math.abs(a[i]! - b[i]!) > min) n++;
		return n;
	};

	const braille = (snap: LaneSnapshot, cols: number, rows: number, dark = true, motion = false, t = 0): string[] =>
		stageFrame({ ...snap }, cols, rows, t, { motion, colour: "256", dark }, NO_ART).map(row => row.replace(ANSI, ""));

	const differingCells = (a: readonly string[], b: readonly string[]): number => {
		let n = 0;
		for (let row = 0; row < a.length; row++) {
			const x = [...a[row]!];
			const y = [...b[row]!];
			for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) n++;
		}
		return n;
	};

	const countDots = (mask: DotMask | undefined, cls: DotClass): number => {
		if (mask === undefined) return 0;
		let n = 0;
		for (let y = 0; y < mask.h; y++) for (let x = 0; x < mask.w; x++) if (dotClass(mask, x, y) === cls) n++;
		return n;
	};

	test("waiting and blocked marks appear above or beside their own actor, not detached from it", () => {
		const waiting: LaneSnapshot = {
			...speciesSnapshot("octopus"),
			phases: [{ from: 0, to: 58_000, phase: "workers" }, { from: 58_000, phase: "waiting-user" }],
		};
		const cases = [
			{ snap: waiting, who: -1, cols: 43, rows: 7, actor: [8, 13, 32, 14], icon: [22, 9, 3, 3] },
			{ snap: snapshot(["blocked", "reviewing"]), who: 0, cols: 32, rows: 5, actor: [40, 3, 10, 6], icon: [51, 4, 4, 3] },
		] as const;
		const look = lookOf(true);
		for (const { snap, who, cols, rows, actor, icon } of cases) {
			const scene = sceneOf(snap, cols, rows, "t2");
			const subject = scene.individuals.find(item => item.lane === who)!;
			const bare = bareOf(scene);
			const shown = { ...bare, individuals: [subject] };
			for (const [mode, sx, sy] of [["quadrant", 1, 2], ["half", 2, 2], ["braille", 2, 4]] as const) {
				const inside = (x: number, y: number, [left, top, w, h]: readonly [number, number, number, number]) =>
					x >= Math.floor(left / sx) && x <= Math.floor((left + w - 1) / sx) &&
					y >= Math.floor(top / sy) && y <= Math.floor((top + h - 1) / sy);
				let changed: (i: number) => boolean;
				if (mode === "braille") {
					const draw = (frame: StageScene): string => {
						const canvas = new Canvas(cols, rows, look);
						paintStage(frame, snap, canvas, { dark: true, bg: look.background }, 0, false, NO_ART);
						return canvas.rows("256").join("").replace(ANSI, "");
					};
					const [before, after] = [draw(bare), draw(shown)];
					changed = i => before[i] !== after[i];
				} else {
					const draw = (frame: StageScene): Uint8Array =>
						rasterStage({ scene: frame, snapshot: snap, cols, rows, tier: "t2", cells: mode, dark: true, liveT: 0, motion: false, assets: NO_ART }).rgb;
					const [before, after] = [draw(bare), draw(shown)];
					changed = i => before[i * 3] !== after[i * 3] || before[i * 3 + 1] !== after[i * 3 + 1] || before[i * 3 + 2] !== after[i * 3 + 2];
				}
				const width = (cols * 2) / sx;
				let ink = 0;
				for (let y = 0; y < (rows * 4) / sy; y++) {
					for (let x = 0; x < width; x++) {
						if (inside(x, y, actor) || !changed(y * width + x)) continue;
						expect(inside(x, y, icon), `${mode}, lane ${who}: mark at ${x},${y}`).toBe(true);
						ink++;
					}
				}
				expect(ink, `${mode}, lane ${who}: visible mark`).toBeGreaterThan(0);
			}
		}
	});

	test("the hero masks carry every species' major cue, including cues that survive without colour", () => {
		const runs = (mask: DotMask, y: number, cls: DotClass): number => {
			let n = 0;
			let inked = false;
			for (let x = 0; x < mask.w; x++) {
				const hit = dotClass(mask, x, y) === cls;
				if (hit && !inked) n++;
				inked = hit;
			}
			return n;
		};
		const mostRuns = (mask: DotMask, cls: DotClass, firstRow = 0): number =>
			Math.max(...mask.rows.slice(firstRow).map((_, i) => runs(mask, firstRow + i, cls)));
		const ants = actorMask("ant", "director")!;
		expect([ants.w, ants.h]).toEqual([32, 14]);
		expect(countDots(ants, "body")).toBeGreaterThan(40);
		// Narrow joins, not a filled rectangle across the three lobes.
		expect(mostRuns(ants, "body")).toBeGreaterThanOrEqual(3);
		expect(runs(ants, 0, "thin")).toBe(2); // Two feelers rather than a single plume.
		const bees = actorMask("bee", "director")!;
		expect(countDots(bees, "shade")).toBeGreaterThan(8);
		// Octopus: a dome with eyes above separated arm tips.
		const octopus = actorMask("octopus", "director")!;
		expect(countDots(octopus, "eye")).toBeGreaterThan(1);
		expect(mostRuns(octopus, "body", 9)).toBeGreaterThanOrEqual(4);
		// Orca: a long body and the two-tone white flank.
		const orca = actorMask("orca", "director")!;
		expect(countDots(orca, "body")).toBeGreaterThan(30);
		expect(countDots(orca, "shade")).toBeGreaterThan(8);
		// The owl has two dark sockets even before adding an eye highlight.
		const owl = actorMask("owl", "director")!;
		expect(countDots(owl, "hole")).toBeGreaterThanOrEqual(8);
		expect(mostRuns(owl, "hole")).toBeGreaterThanOrEqual(2);
		expect(countDots(owl, "eye")).toBe(8);
		expect(countDots(owl, "shade")).toBe(2);
		// A vertical beak centered between the sockets, not a bright line across the chest.
		expect(dotClass(owl, owl.ax, 8)).toBe("shade");
		expect(dotClass(owl, owl.ax, 9)).toBe("shade");
		// Starling: spread wings are large thin/body strokes; the flock bird stays tiny.
		const starling = actorMask("starling", "director")!;
		expect(countDots(starling, "thin")).toBeGreaterThan(10);
		expect(countDots(starling, "body")).toBeGreaterThan(8);
		expect(countDots(birdMask(false), "body")).toBeGreaterThan(2);
		expect(countDots(birdMask(false), "thin")).toBeGreaterThan(1);
		// The owl has no worker: null art is honest, not a made-up animal.
		expect(actorMask("owl", "worker")).toBeUndefined();
	});

	test("all ant poses bend three broad legs around a shared planted foot", () => {
		for (const role of ["director", "worker"] as const) {
			const base = actorMask("ant", role, 0)!;
			const brace = [...base.rows[base.h - 1]!.matchAll(/\++/g)][1]?.index;
			const footRows = new Set<string>();
			for (const beat of [0, 1, 2] as const) {
				const ant = actorMask("ant", role, beat)!;
				expect(ant.rows.map(row => row.replaceAll("+", " "))).toEqual(base.rows.map(row => row.replaceAll("+", " ")));
				const floor = ant.rows[ant.h - 1]!;
				const feet = [...floor.matchAll(/\++/g)];
				expect(feet).toHaveLength(3);
				expect(feet.every(([foot]) => foot.length >= 2)).toBe(true);
				expect(feet[1]?.index).toBe(brace);
				footRows.add(floor);
			}
			expect(footRows.size).toBe(3);
		}

		const snap = speciesSnapshot("ant");
		for (const cols of [28, 43]) {
			const scene = sceneOf(snap, cols, 4, "t2");
			const hero = scene.individuals.find(item => item.lane < 0)!;
			const mask = actorMask("ant", "director")!;
			const furrow = groundDots("ant", scene.width, scene.height).filter(dot => dot.tone === "ground");
			expect(furrow.length).toBeGreaterThan(0);
			expect(Math.min(...furrow.map(dot => dot.x)) - (Math.round(hero.x) + mask.w - mask.ax)).toBeGreaterThanOrEqual(4);
		}
	});

	test("every bee pose preserves a gap between the wings after 2x2 sampling", () => {
		for (const beat of [0, 1, 2] as const) {
			for (const role of ["director", "worker"] as const) {
				const bee = actorMask("bee", role, beat)!;
				// Sample the wing area only; the feeler to its right is a separate head detail.
				const [top, end] = role === "director" ? [2, 22] : [0, 8];
				let wingRow = "";
				for (let x = 0; x < end; x += 2) {
					const hasThin = bee.rows.slice(top, top + 2).some(row => row.slice(x, x + 2).includes("+"));
					wingRow += hasThin ? "+" : " ";
				}
				expect(wingRow.match(/\++/g), `${role} beat ${beat}`).toHaveLength(2);
			}
			for (const species of ["bee", "orca"] as const) {
				expect(countDots(actorMask(species, "worker", beat), "shade")).toBe(1);
			}
		}
	});

	test("all three work poses move in place without moving their face or status mark", () => {
		const boxOf = (mask: DotMask): readonly number[] => {
			let x0 = mask.w;
			let y0 = mask.h;
			let x1 = -1;
			let y1 = -1;
			for (let y = 0; y < mask.h; y++) {
				for (let x = 0; x < mask.w; x++) {
					if (dotClass(mask, x, y) === undefined) continue;
					x0 = Math.min(x0, x);
					y0 = Math.min(y0, y);
					x1 = Math.max(x1, x);
					y1 = Math.max(y1, y);
				}
			}
			return [x0, y0, x1, y1];
		};
		const inkOf = (mask: DotMask): Map<string, DotClass> => {
			const out = new Map<string, DotClass>();
			for (let y = 0; y < mask.h; y++) {
				for (let x = 0; x < mask.w; x++) {
					const cls = dotClass(mask, x, y);
					if (cls !== undefined) out.set(`${x},${y}`, cls);
				}
			}
			return out;
		};
		for (const species of ["ant", "bee", "octopus", "orca"] as const) {
			for (const role of ["director", "worker"] as const) {
				const base = actorMask(species, role, 0)!;
				expect([base.w, base.h, base.ax, base.ay]).toEqual(role === "director" ? [32, 14, 16, 7] : [10, 6, 5, 3]);
				const baseInk = inkOf(base);
				const baseMark = markAt(base, 0, 0, stateMark("review")!);
				for (const beat of [1, 2] as const) {
					const pose = actorMask(species, role, beat)!;
					const name = `${species}/${role} beat ${beat}`;
					expect([pose.w, pose.h, pose.ax, pose.ay], `${name} box`).toEqual([base.w, base.h, base.ax, base.ay]);
					expect(boxOf(pose), `${name} ink boundary`).toEqual(boxOf(base));
					expect(markAt(pose, 0, 0, stateMark("review")!), `${name} mark`).toEqual(baseMark);
					const poseInk = inkOf(pose);
					for (const [key, cls] of baseInk) {
						if (cls === "eye" || cls === "shade") expect(poseInk.get(key), `${name} identity cue ${key}`).toBe(cls);
					}
					expect(pose.rows, `${name} is visibly a different pose`).not.toEqual(base.rows);
				}
				expect(actorMask(species, role, 2)?.rows).not.toEqual(actorMask(species, role, 1)?.rows);
			}
		}
		expect(actorMask("owl", "director", 1)).toBe(actorMask("owl", "director", 0));
		expect(actorMask("owl", "worker", 1)).toBeUndefined();
		expect(actorMask("starling", "director", 2)).toBe(actorMask("starling", "director", 0));
	});

	test("the director's blink survives both terminal palettes at minimum stage size", () => {
		for (const species of SPECIES) {
			const snap = speciesSnapshot(species);
			const scene = bareOf(sceneOf(snap, 28, 4, "t2"));
			const { blink: _unused, ...director } = sceneOf(snap, 28, 4, "t2").individuals.find(item => item.lane < 0)!;
			const open = { ...scene, individuals: [director] };
			const closed = { ...scene, individuals: [{ ...director, blink: true as const }] };
			for (const dark of [true, false]) {
				const quadrant = (pose: StageScene): string[] => {
					const p = rasterStage({ scene: pose, snapshot: snap, tier: "t2", cells: "quadrant", cols: 28, rows: 4, dark, liveT: 0, motion: true, assets: NO_ART });
					return quadrantRows(p.rgb, p.w, p.h, "256");
				};
				const braille = (pose: StageScene): string[] => {
					const look = lookOf(dark);
					const canvas = new Canvas(28, 4, look);
					paintStage(pose, snap, canvas, { dark, bg: look.background }, 0, true, NO_ART);
					return canvas.rows("256");
				};
				expect(quadrant(closed), `${species} quadrant blink, dark=${dark}`).not.toEqual(quadrant(open));
				expect(braille(closed), `${species} braille blink, dark=${dark}`).not.toEqual(braille(open));
			}
		}
	});

	test("a beat changes the drawn body at 28x4 in both text tiers, with the eye and anchor fixed", () => {
		const withBeat = (scene: StageScene, beat: TerminalBeat): StageScene => ({
			...scene,
			individuals: scene.individuals.map(item => ({ ...item, terminalBeat: beat })),
		});
		const t2Of = (scene: StageScene, snap: LaneSnapshot, beat: TerminalBeat): RasterPicture =>
			rasterStage({ scene: withBeat(scene, beat), snapshot: snap, tier: "t2", cols: 28, rows: 4, dark: true, liveT: 1_000, motion: false, assets: NO_ART });
		const t3Of = (scene: StageScene, snap: LaneSnapshot, beat: TerminalBeat): string[] => {
			const canvas = new Canvas(28, 4, lookOf(true));
			paintStage(withBeat(scene, beat), snap, canvas, { dark: true, bg: lookOf(true).background }, 1_000, false, NO_ART);
			return canvas.rows("256").map(row => row.replace(ANSI, ""));
		};
		for (const species of ["ant", "bee", "octopus", "orca"] as const) {
			const snap = speciesSnapshot(species);
			const scene = sceneOf(snap, 28, 4, "t2");
			const base = t2Of(scene, snap, 0);
			const alt = t2Of(scene, snap, 1);
			expect(differing(lum(base.rgb), lum(alt.rgb), 8), `${species} T2 beat geometry`).toBeGreaterThan(3);

			// The hero's anchor and eyes stay where they were; only limbs and wings move around them.
			const director = scene.individuals.find(item => item.lane === -1)!;
			const mask = actorMask(species, "director", 0)!;
			const ax = director.glyph === undefined ? mask.ax : Math.floor(mask.w / 2);
			const ay = director.glyph === undefined ? mask.ay : Math.floor(mask.h / 2);
			const x0 = Math.round(director.x) - (director.flip === true ? mask.w - ax : ax);
			const y0 = Math.round(director.y) - ay;
			const pixelAt = (picture: RasterPicture, dx: number, dy: number): readonly number[] => {
				const px = Math.floor(x0 / 2) + Math.floor(dx / 2);
				const py = Math.floor(y0 / 2) + Math.floor(dy / 2);
				const i = (py * picture.w + px) * 3;
				return [picture.rgb[i]!, picture.rgb[i + 1]!, picture.rgb[i + 2]!];
			};
			let eyes = 0;
			for (let y = 0; y < mask.h; y++) {
				for (let x = 0; x < mask.w; x++) {
					if (dotClass(mask, x, y) !== "eye") continue;
					eyes++;
					expect(pixelAt(alt, x, y), `${species} eye ${x},${y}`).toEqual(pixelAt(base, x, y));
				}
			}
			expect(eyes, `${species} eye`).toBeGreaterThan(0);

			expect(differingCells(t3Of(scene, snap, 0), t3Of(scene, snap, 1)), `${species} T3 beat geometry`).toBeGreaterThan(0);
		}
	});

	test("art time alone does not move a beat-less individual: the old one-dot bob is gone", () => {
		const snap = speciesSnapshot("bee");
		const scene = sceneOf(snap, 28, 4, "t2");
		// Strip the scene's beat so only the old time-driven bob could move the body here.
		const at = (t: number) => ({ ...scene, individuals: scene.individuals.map(({ terminalBeat: _beat, ...item }) => ({ ...item, t })) });
		// 2080 ms is where the removed sine bob was one dot up for the director; art time must not matter now.
		const t2Of = (t: number) => rasterStage({ scene: at(t), snapshot: snap, tier: "t2", cols: 28, rows: 4, dark: true, liveT: 0, motion: true, assets: NO_ART });
		expect(t2Of(2080).rgb).toEqual(t2Of(0).rgb);
		const t3Of = (t: number): string[] => {
			const canvas = new Canvas(28, 4, lookOf(true));
			paintStage(at(t), snap, canvas, { dark: true, bg: lookOf(true).background }, 0, true, NO_ART);
			return canvas.rows("256").map(row => row.replace(ANSI, ""));
		};
		expect(t3Of(2080)).toEqual(t3Of(0));
	});

	test("every species has a separate silhouette at 28x4 and 36x7 in both text tiers", () => {
		for (const [cols, rows] of [[28, 4], [36, 7]] as const) {
			const pictures = new Map<(typeof SPECIES)[number], { t2: Int16Array; braille: string[] }>();
			for (const species of SPECIES) {
				const snap = speciesSnapshot(species);
				const scene = sceneOf(snap, cols, rows, "t2");
				const drawn = stagePicture(snap, cols, rows, 1_000, { motion: true, dark: true }, "t2", NO_ART);
				const bare = rasterStage({ scene: bareOf(scene), snapshot: snap, tier: "t2", cols, rows, dark: true, liveT: 1_000, motion: true, assets: NO_ART });
				expect(drawn.w).toBe(cols);
				expect(drawn.h).toBe(rows * 2);
				expect(differing(lum(drawn.rgb), lum(bare.rgb), 20), `${species} ${cols}x${rows} actor ink`).toBeGreaterThan(8);
				const rowsOut = braille(snap, cols, rows, true, true, 1_000);
				expect(rowsOut, `${species} ${cols}x${rows} braille rows`).toHaveLength(rows);
				expect(rowsOut.every(row => visibleWidth(row) === cols), `${species} ${cols}x${rows} braille width`).toBe(true);
				expect(rowsOut.join("").replace(/[ ⠀]/gu, "").length, `${species} ${cols}x${rows} braille ink`).toBeGreaterThan(4);
				pictures.set(species, { t2: lum(drawn.rgb), braille: rowsOut });
			}
			for (let i = 0; i < SPECIES.length; i++) {
				for (let k = i + 1; k < SPECIES.length; k++) {
					const a = pictures.get(SPECIES[i]!)!;
					const b = pictures.get(SPECIES[k]!)!;
					expect(differing(a.t2, b.t2, 20), `${SPECIES[i]} vs ${SPECIES[k]} T2 ${cols}x${rows}`).toBeGreaterThan(3);
					expect(differingCells(a.braille, b.braille), `${SPECIES[i]} vs ${SPECIES[k]} T3 ${cols}x${rows}`).toBeGreaterThan(1);
				}
			}
		}
	});

	test("at 28x4 one large hero dominates compact lane markers in actual pixels", () => {
		for (const species of SPECIES) {
			const snap = speciesSnapshot(species);
			const scene = sceneOf(snap, 28, 4, "t2");
			const director = scene.individuals.find(item => item.lane === -1)!;
			expect(director.glyph, `${species} director glyph`).toEqual(LOW_TIER_GLYPH.director);
			const actors = scene.individuals.filter(item => item.lane >= 0);
			for (const actor of actors) expect(actor.glyph, `${species} marker glyph`).toEqual(LOW_TIER_GLYPH.actor);
			const drawn = stagePicture(snap, 28, 4, 1_000, { motion: true, dark: true }, "t2", NO_ART);
			const bare = rasterStage({ scene: bareOf(scene), snapshot: snap, tier: "t2", cols: 28, rows: 4, dark: true, liveT: 1_000, motion: true, assets: NO_ART });
			const a = lum(drawn.rgb);
			const b = lum(bare.rgb);
			const inkAt = (cx: number, cy: number, mask: DotMask): number => {
				const x0 = Math.round(cx) - Math.floor(mask.w / 2);
				const y0 = Math.round(cy) - Math.floor(mask.h / 2);
				let n = 0;
				for (let py = Math.max(0, Math.floor(y0 / 2)); py <= Math.min(drawn.h - 1, Math.floor((y0 + mask.h - 1) / 2)); py++) {
					for (let px = Math.max(0, Math.floor(x0 / 2)); px <= Math.min(drawn.w - 1, Math.floor((x0 + mask.w - 1) / 2)); px++) {
						if (Math.abs(a[py * drawn.w + px]! - b[py * drawn.w + px]!) > 20) n++;
					}
				}
				return n;
			};
			const hero = inkAt(director.x, director.y, actorMask(species, "director")!);
			expect(hero, `${species} hero ink`).toBeGreaterThan(10);
			for (const actor of actors) {
				const marker = inkAt(actor.x, actor.y, actorMask(species, "worker")!);
				expect(marker * 2, `${species} marker ${actor.lane} (${marker}) vs hero ${hero}`).toBeLessThan(hero);
			}
		}
	});

	test("the owl's two eye holes stay holes even with an accepted result behind them", () => {
		const snap = speciesSnapshot("owl");
		const scene = sceneOf(snap, 28, 4, "t2");
		const director = scene.individuals.find(item => item.lane === -1)!;
		const owl = actorMask("owl", "director")!;
		const holes: { x: number; y: number }[] = [];
		for (let y = 0; y < owl.h; y++) for (let x = 0; x < owl.w; x++) if (dotClass(owl, x, y) === "hole") holes.push({ x, y });
		expect(new Set(holes.map(hole => hole.x)).size).toBeGreaterThanOrEqual(4);
		const x0 = Math.round(director.x) - Math.floor(owl.w / 2);
		const y0 = Math.round(director.y) - Math.floor(owl.h / 2);
		const hole = holes[0]!;
		const withPiece = {
			...scene,
			pieces: [{ id: "behind", lane: 0, x: x0 + hole.x, y: y0 + hole.y, state: "accepted" as const, excluded: false, alpha: 1 }],
		};
		const p = rasterStage({ scene: withPiece, snapshot: snap, tier: "t2", cols: 28, rows: 4, dark: true, liveT: 0, motion: false, assets: NO_ART });
		const i = (Math.floor((y0 + hole.y) / 2) * p.w + Math.floor((x0 + hole.x) / 2)) * 3;
		const bg = lookOf(true).background;
		expect([p.rgb[i], p.rgb[i + 1], p.rgb[i + 2]]).toEqual([(bg >> 16) & 0xff, (bg >> 8) & 0xff, bg & 0xff]);
	});

	test("T2 reads on dark and light themes, keeps a strong top/bottom ink, and does not sample the T1 sheets", () => {
		const snap = speciesSnapshot("octopus");
		const scene = sceneOf(snap, 28, 4, "t2");
		const bare = bareOf(scene);
		const dark = stagePicture(snap, 28, 4, 1_000, { motion: true, dark: true }, "t2", NO_ART);
		const light = stagePicture(snap, 28, 4, 1_000, { motion: true, dark: false }, "t2", NO_ART);
		expect(dark.rgb).not.toEqual(light.rgb);
		for (const [name, p, darkLook] of [["dark", dark, true], ["light", light, false]] as const) {
			const bg = rasterStage({ scene: bare, snapshot: snap, tier: "t2", cols: 28, rows: 4, dark: darkLook, liveT: 1_000, motion: true, assets: NO_ART });
			const a = lum(p.rgb);
			const b = lum(bg.rgb);
			let strong = 0;
			for (let i = 0; i < a.length; i++) if (Math.abs(a[i]! - b[i]!) > 40) strong++;
			expect(strong, `${name} theme contrast`).toBeGreaterThan(10);
		}
		// The T1 path still uses the art; T2's silhouettes are the same with or without the sheets.
		const t2Art = stageCellsFrame(snap, 28, 4, 1_000, { motion: true, dark: true }, NO_ART);
		const t2Fake = stageCellsFrame(snap, 28, 4, 1_000, { motion: true, dark: true }, STAGE_ASSETS);
		expect(t2Art).toEqual(t2Fake);
		const t1None = stagePicture(snap, 28, 4, 1_000, { motion: true, dark: true }, "t1", NO_ART);
		const t1Baked = stagePicture(snap, 28, 4, 1_000, { motion: true, dark: true }, "t1", STAGE_ASSETS);
		expect(t1None.rgb).not.toEqual(t1Baked.rgb);
	});

	test("rain is absent from both text tiers, so it cannot hide the smallest actors", () => {
		const snap = speciesSnapshot("octopus");
		const scene = sceneOf(snap, 40, 7, "t3");
		const dry = { ...scene, rain: 0 };
		const rainy = { ...scene, rain: 1 };
		const t2 = (s: typeof scene) => rasterStage({ scene: s, snapshot: snap, tier: "t2", cols: 40, rows: 7, dark: true, liveT: 0, motion: true, assets: NO_ART }).rgb;
		expect(t2(dry)).toEqual(t2(rainy));
		const paint = (s: typeof scene): string[] => {
			const canvas = new Canvas(40, 7, lookOf(true));
			paintStage(s, snap, canvas, { dark: true, bg: lookOf(true).background }, 0, true, NO_ART);
			return canvas.rows("truecolor");
		};
		expect(paint(dry)).toEqual(paint(rainy));
	});

	test("StagePicture.artAvailable is true for T2 and only for a drawable T1 director", () => {
		const snap = speciesSnapshot("octopus");
		expect(stagePicture(snap, 36, 4, 0, { motion: false, dark: true }, "t2", NO_ART).artAvailable).toBe(true);
		expect(stagePicture(snap, 36, 4, 0, { motion: false, dark: true }, "t1", FAKE_ART).artAvailable).toBe(true);
		const missingDirector: StageAssets = {
			meta: id => (id.endsWith("/director/work") ? undefined : FAKE_ART.meta(id)),
			frame: (id, t, tier) => (id.endsWith("/director/work") ? undefined : FAKE_ART.frame(id, t, tier)),
		};
		expect(stagePicture(snap, 36, 4, 0, { motion: false, dark: true }, "t1", missingDirector).artAvailable).toBe(false);
		const missingSheet: StageAssets = {
			meta: id => (id.endsWith("/director/work") ? FAKE_ART.meta(id) : undefined),
			frame: () => undefined,
		};
		expect(stagePicture(snap, 36, 4, 0, { motion: false, dark: true }, "t1", missingSheet).artAvailable).toBe(false);
		// A scene with no director at all is not a drawable picture, even if a worker's sheet is present.
		const scene = sceneOf(snap, 36, 4, "t1");
		const workerOnly = { ...scene, individuals: scene.individuals.filter(item => item.lane >= 0) };
		expect(rasterStage({ scene: workerOnly, snapshot: snap, tier: "t1", cols: 36, rows: 4, dark: true, liveT: 0, motion: false, assets: FAKE_ART }).artAvailable).toBe(false);
	});

	test("mixed acceptance shows each result's own mark, so the picture never reads as all applied or all kept", () => {
		const accepted = (kept: readonly number[]): LaneSnapshot => {
			const s = snapshot(["running", "accepted", "accepted"], ["read", "write", "write"]);
			for (const lane of kept) Object.assign(s.lanes[lane]!, { retained: true });
			return s;
		};
		const [mixed, applied, retained] = [accepted([2]), accepted([]), accepted([1, 2])];
		expect(differingCells(braille(mixed, 40, 7), braille(applied, 40, 7)), "mixed vs applied T3").toBeGreaterThan(0);
		expect(differingCells(braille(mixed, 40, 7), braille(retained, 40, 7)), "mixed vs kept T3").toBeGreaterThan(0);
		const t2 = (s: LaneSnapshot) => lum(pixels(s, 40, 7, true));
		expect(differing(t2(mixed), t2(applied), 20), "mixed vs applied T2").toBeGreaterThan(0);
		expect(differing(t2(mixed), t2(retained), 20), "mixed vs kept T2").toBeGreaterThan(0);
	});

	test("a state is a shape above the head, and the graph beside the minimum stage names it: wait, blocked, approval, retained", () => {
		const stateSnap = (second: LaneState, retained = false): LaneSnapshot => {
			const s = snapshot(["running", second], ["read", "write"]);
			if (retained) Object.assign(s.lanes[1]!, { retained: true });
			return s;
		};
		const work = stateSnap("running");
		const wait = stateSnap("reserved");
		const blocked = stateSnap("blocked");
		const accepted = stateSnap("accepted");
		const kept = stateSnap("accepted", true);
		const frames = [work, wait, blocked, accepted, kept].map(s => braille(s, 40, 7));
		for (let i = 0; i < frames.length; i++) {
			for (let k = i + 1; k < frames.length; k++) expect(differingCells(frames[i]!, frames[k]!), `${i} vs ${k} 40x7`).toBeGreaterThan(0);
		}
		// At the 28x4 minimum the marks give way; the graph, even at its narrowest, names the lane's state whole.
		const status = (s: LaneSnapshot): string | undefined => layout(s, LANE_MIN_COLUMNS, 4).labels.find(label => label.side === "right" && label.lane === 1)?.text;
		expect(status(work)).toBe(STATE_WORD.running);
		expect(status(wait)).toBe(STATE_WORD.reserved);
		expect(status(blocked)).toBe(STATE_WORD.blocked);
		expect(status(accepted)).toBe(STATE_WORD.accepted);
		expect(status(kept)).toBe(RETAINED_STATE_WORD);
		// T2 carries the same marks, so state reads from the still picture too.
		const t2 = (s: LaneSnapshot) => lum(pixels(s, 40, 7, true));
		expect(differing(t2(work), t2(blocked), 20)).toBeGreaterThan(2);
		expect(differing(t2(work), t2(wait), 20)).toBeGreaterThan(2);
		expect(differing(t2(accepted), t2(kept), 20), "approval vs kept").toBeGreaterThan(0);
	});

	test("an unknown result is neutral, not a spray of lane colours", () => {
		const snap = speciesSnapshot("octopus");
		const scene = sceneOf(snap, 28, 4, "t2");
		const bare = bareOf(scene);
		const at = (state: "pending" | "reviewable" | "accepted" | "unmet", x: number): { r: number; g: number; b: number }[] => {
			const withPiece = {
				...bare,
				pieces: [{ id: state, lane: 0, x, y: 7, state, excluded: false, alpha: 1 }],
			};
			const ink = rasterStage({ scene: withPiece, snapshot: snap, tier: "t2", cols: 28, rows: 4, dark: true, liveT: 0, motion: false, assets: NO_ART });
			const base = rasterStage({ scene: bare, snapshot: snap, tier: "t2", cols: 28, rows: 4, dark: true, liveT: 0, motion: false, assets: NO_ART });
			const out: { r: number; g: number; b: number }[] = [];
			for (let py = Math.floor(7 / 2) - 2; py <= Math.floor(7 / 2) + 2; py++) {
				for (let px = Math.floor(x / 2) - 2; px <= Math.floor(x / 2) + 2; px++) {
					if (px < 0 || py < 0 || px >= ink.w || py >= ink.h) continue;
					const i = (py * ink.w + px) * 3;
					if (ink.rgb[i] === base.rgb[i] && ink.rgb[i + 1] === base.rgb[i + 1] && ink.rgb[i + 2] === base.rgb[i + 2]) continue;
					out.push({ r: ink.rgb[i]!, g: ink.rgb[i + 1]!, b: ink.rgb[i + 2]! });
				}
			}
			return out;
		};
		const pending = at("pending", 8);
		const reviewable = at("reviewable", 14);
		const accepted = at("accepted", 20);
		const unmet = at("unmet", 26);
		expect(pending.length).toBeGreaterThan(0);
		expect(reviewable.length).toBeGreaterThan(0);
		expect(accepted.length).toBeGreaterThan(0);
		expect(unmet.length).toBeGreaterThan(0);
		for (const c of [...pending, ...reviewable]) expect(Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b)).toBeLessThanOrEqual(24);
		expect(accepted.some(c => c.g > c.r + 8 && c.g > c.b + 8)).toBe(true);
		expect(unmet.some(c => c.r > c.g + 8 && c.r > c.b + 8)).toBe(true);
	});

	test("a result never covers an actor's head: pieces are behind the actors", () => {
		const snap = speciesSnapshot("octopus");
		const scene = sceneOf(snap, 36, 7, "t2");
		const director = scene.individuals.find(item => item.lane === -1)!;
		const mask = actorMask("octopus", "director")!;
		const head = {
			...scene,
			pieces: [{ id: "cover", lane: 0, x: director.x, y: director.y - mask.ay + 2, state: "accepted" as const, excluded: false, alpha: 1 }],
		};
		const noPiece = { ...scene, pieces: [] };
		const withPiece = rasterStage({ scene: head, snapshot: snap, tier: "t2", cols: 36, rows: 7, dark: true, liveT: 0, motion: false, assets: NO_ART });
		const without = rasterStage({ scene: noPiece, snapshot: snap, tier: "t2", cols: 36, rows: 7, dark: true, liveT: 0, motion: false, assets: NO_ART });
		const x0 = Math.round(director.x) - mask.ax;
		const y0 = Math.round(director.y) - mask.ay;
		for (let dy = 0; dy < 4; dy++) {
			for (let dx = 0; dx < mask.w; dx++) {
				if (dotClass(mask, dx, dy) === undefined) continue;
				const px = Math.floor((x0 + dx) / 2);
				const py = Math.floor((y0 + dy) / 2);
				if (px < 0 || py < 0 || px >= withPiece.w || py >= withPiece.h) continue;
				const i = (py * withPiece.w + px) * 3;
				expect([withPiece.rgb[i], withPiece.rgb[i + 1], withPiece.rgb[i + 2]], `head ${dx},${dy}`).toEqual([without.rgb[i], without.rgb[i + 1], without.rgb[i + 2]]);
			}
		}
	});

	test("motion off is one sampled frame at any time, in both text tiers", () => {
		const snap = speciesSnapshot("octopus");
		expect(stageCellsFrame(snap, 28, 4, 0, { motion: false, dark: true })).toEqual(stageCellsFrame({ ...snap }, 28, 4, 9_999, { motion: false, dark: true }));
		expect(stageFrame({ ...snap }, 28, 4, 0, { motion: false, colour: "256", dark: true })).toEqual(stageFrame({ ...snap }, 28, 4, 9_999, { motion: false, colour: "256", dark: true }));
	});

	test("the braille stage is the painted scene at the rows it is given, with no row kept for words", () => {
		const snap = speciesSnapshot("octopus");
		for (const [cols, rows] of [[28, 4], [36, 7]] as const) {
			for (const dark of [true, false]) {
				const look = lookOf(dark);
				const scene = stageScene({ snapshot: snap, moment: stageAt(snap, snap.now, false), cols, rows, t: 0, motion: false, assets: NO_ART, tier: "t3" } as Parameters<typeof stageScene>[0]);
				const canvas = new Canvas(cols, rows, look);
				paintStage(scene, snap, canvas, { dark, bg: look.background }, 0, false, NO_ART);
				for (const colour of ["truecolor", "256"] as const) {
					expect(stageFrame({ ...snap }, cols, rows, 0, { motion: false, colour, dark }, NO_ART), `${cols}x${rows} ${colour}, dark=${dark}`).toEqual(canvas.rows(colour));
				}
			}
		}
	});

	test("a terminal pattern for a real TUI run", () => {
		if (process.env.STAGE_PIXELS_REPORT !== "1") return;
		const ramp = " .:-=+*#%@";
		for (const species of SPECIES) {
			const snap = speciesSnapshot(species);
			console.log(`\n== ${species} 28x4 T2 luminance ==`);
			const picture = stagePicture(snap, 28, 4, 1_000, { motion: true, dark: true }, "t2", NO_ART);
			for (let y = 0; y < picture.h; y++) {
				let line = "";
				for (let x = 0; x < picture.w; x++) {
					const i = (y * picture.w + x) * 3;
					const g = (grey(pack(picture.rgb[i]!, picture.rgb[i + 1]!, picture.rgb[i + 2]!)) >> 16) & 0xff;
					line += ramp[Math.min(9, Math.floor(g / 26))];
				}
				console.log(line);
			}
			console.log(`-- ${species} 28x4 T3 --`);
			console.log(braille(snap, 28, 4).join("\n"));
		}
	});
});
