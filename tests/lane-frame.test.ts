/**
 * The lane frame as the widget sees it: how many rows, how wide, what a still picture does with time, which colour
 * codes it writes, and what it costs.
 */
import { describe, expect, test } from "bun:test";
import { visibleWidth } from "../src/tui/kit.ts";
import { LANE_MIN_COLUMNS, type LaneFrameOptions, laneFrame, laneLiveliness, laneViewBlinkDelay, laneViewFrame, laneViewLiveliness, laneViewParts } from "../src/view/lane/frame.ts";
import { liveliness } from "../src/view/lane/effects.ts";
import { TRUNK_LABEL } from "../src/view/lane/layout.ts";
import type { LaneSnapshot, LaneSpan, LaneState, LaneTrack } from "../src/view/lane/model.ts";

const SECOND = 1000;
const SGR = /\x1b\[[0-9;]*m/g;

function lane(name: string, steps: readonly (readonly [number, LaneState])[], extra: Partial<LaneTrack> = {}): LaneTrack {
	const spans: LaneSpan[] = steps.map(([from, state], i) => {
		const next = steps[i + 1];
		return next === undefined ? { from: from * SECOND, state } : { from: from * SECOND, to: next[0] * SECOND, state };
	});
	return { name, label: "구현", dependsOn: [], spans, ...extra };
}

function snapshot(nowSeconds: number, lanes: readonly LaneTrack[], extra: Partial<LaneSnapshot> = {}): LaneSnapshot {
	return { now: nowSeconds * SECOND, phases: [{ from: 0, phase: "workers" }], rounds: [0], lanes, complete: false, ...extra };
}

function mixed(n: number, nowSeconds = 600): LaneSnapshot {
	const cycle: LaneState[] = ["running", "accepted", "reserved", "waiting", "quiet", "reviewing", "blocked", "excluded", "submitted", "unmet", "idle"];
	const lanes = Array.from({ length: n }, (_, i): LaneTrack => {
		const state = cycle[i % cycle.length]!;
		const start = (i * 7) % 300;
		const steps: (readonly [number, LaneState])[] = state === "reserved" || state === "waiting" ? [[start, state]] : [[start, "running"], [start + 100 + (i % 50), state]];
		return lane(`lane-${i}`, steps, { activity: (i % 4) / 3, dependsOn: i > 0 && i % 5 === 0 ? [`lane-${i - 1}`] : [], ...(i % 3 === 0 ? { progress: { met: i % 4, total: 4 } } : {}) });
	});
	return snapshot(nowSeconds, lanes, { rounds: [0, 120 * SECOND] });
}

/** The same picture as a different object, so nothing is served from the last call's memory. */
function copy(snap: LaneSnapshot): LaneSnapshot {
	return structuredClone(snap);
}

function options(extra: Partial<LaneFrameOptions> = {}): LaneFrameOptions {
	return { motion: true, maxRows: 12, colour: "truecolor", dark: true, ...extra };
}

function plain(row: string): string {
	return row.replace(SGR, "");
}

describe("shape", () => {
	test("at most maxRows rows, each exactly as wide as the terminal, for every size, colour, motion and time", () => {
		const times = [0, 17, 4_321, 123_456];
		for (const cols of [60, 61, 80, 99, 100, 121, 200]) {
			for (const maxRows of [1, 2, 3, 6, 9, 12]) {
				for (const n of [0, 1, 4, 11, 40, 256]) {
					const snap = mixed(n, n === 0 ? 5 : 900);
					for (const colour of ["truecolor", "256"] as const) {
						for (const motion of [true, false]) {
							const t = times[(cols + maxRows + n) % times.length]!;
							const rows = laneFrame(copy(snap), cols, t, options({ maxRows, colour, motion, dark: (cols + n) % 2 === 0 }));
							expect(rows.length).toBeGreaterThanOrEqual(1);
							expect(rows.length).toBeLessThanOrEqual(maxRows);
							for (const row of rows) expect(visibleWidth(row)).toBe(cols);
						}
					}
				}
			}
		}
	});

	test("a row is a single line and carries colour codes only", () => {
		const rows = laneFrame(mixed(12), 100, 1000, options());
		for (const row of rows) {
			expect(row).not.toMatch(/[\n\r]/);
			expect(plain(row)).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
		}
	});

	test("rows are the trunk, the lanes and a summary only when lanes fold", () => {
		expect(laneFrame(mixed(3), 100, 0, options())).toHaveLength(4);
		expect(laneFrame(mixed(10), 100, 0, options({ maxRows: 11 }))).toHaveLength(11);
		expect(laneFrame(mixed(40), 100, 0, options({ maxRows: 11 }))).toHaveLength(11);
		expect(laneFrame(snapshot(5, []), 100, 0, options())).toHaveLength(1);
		expect(laneFrame(mixed(40), 100, 0, options({ maxRows: 1 }))).toHaveLength(1);
	});

	test("nothing to draw below the minimum width or without rows", () => {
		expect(laneFrame(mixed(3), LANE_MIN_COLUMNS - 1, 0, options())).toEqual([]);
		expect(laneFrame(mixed(3), 0, 0, options())).toEqual([]);
		expect(laneFrame(mixed(3), 100, 0, options({ maxRows: 0 }))).toEqual([]);
		expect(laneFrame(mixed(3), LANE_MIN_COLUMNS, 0, options()).length).toBeGreaterThan(0);
	});

	test("the first row is the trunk and the trunk has something drawn on it", () => {
		const [trunk] = laneFrame(mixed(3), 100, 0, options());
		expect(plain(trunk!).trim().length).toBeGreaterThan(0);
	});
});

describe("labels in the picture", () => {
	const workerRun = snapshot(5, [lane("worker", [[0, "running"]], { progress: { met: 12, total: 40 } })]);
	const still = options({ motion: false });

	/** The trunk row names the director and ends on its time scale, with no phase word; the lane row keeps its name and status. */
	function expectWorkerRows(rows: readonly string[], cols: number): void {
		for (const row of rows) expect(visibleWidth(row)).toBe(cols);
		const trunk = plain(rows[0]!);
		expect(trunk).toContain(TRUNK_LABEL);
		expect(trunk.trimEnd()).toEndWith("30s");
		expect(trunk.replace(TRUNK_LABEL, "")).not.toMatch(/[가-힣]/);
		const worker = plain(rows[1]!);
		expect(worker).toContain("worker");
		expect(worker.trimEnd()).toMatch(/작업( 중)? 12\/40$/);
	}

	test("the graph alone keeps the time scale, the lane's name, status and result count, and no phase word", () => {
		for (const cols of [60, 88, 89, 90, 100]) expectWorkerRows(laneFrame(workerRun, cols, 0, still), cols);
		expect(laneViewFrame(workerRun, 88, 0, still)).toEqual(laneFrame(workerRun, 88, 0, still));
	});

	test("the same rows fit beside the stage, including direct placements with a spare cell", () => {
		expect(laneViewParts(workerRun, 89 - 1, 0, still)).toBeUndefined();
		for (const [cols, stageCols, directGraphCols] of [[89, 28, 0], [90, 28, 60], [100, 30, 68]] as const) {
			const parts = laneViewParts(workerRun, cols, 0, still)!;
			expect(parts.stageCols).toBe(stageCols);
			expect(parts.graphCols).toBe(cols - stageCols - 1);
			for (const tier of ["t2", "t3"] as const) expectWorkerRows(laneViewFrame(workerRun, cols, 0, still, tier), cols);
			if (directGraphCols > 0) {
				const direct = laneViewParts(workerRun, cols - 1, 0, still)!;
				expect(direct.stageCols).toBe(stageCols);
				expect(direct.graphCols).toBe(directGraphCols);
				expectWorkerRows(direct.graph, directGraphCols);
			}
		}
	});

	test("a view choice without the stage draws the graph alone at any width, and nothing runs the stage's clocks", () => {
		const noStage = options({ motion: false, stage: false });
		for (const cols of [89, 100, 160]) {
			expect(laneViewParts(workerRun, cols, 0, noStage)).toBeUndefined();
			for (const tier of ["t2", "t3"] as const) {
				expect(laneViewFrame(workerRun, cols, 0, noStage, tier)).toEqual(laneFrame(workerRun, cols, 0, noStage));
				expectWorkerRows(laneViewFrame(workerRun, cols, 0, noStage, tier), cols);
			}
			for (const tier of ["t1", "t2", "t3"] as const) {
				expect(laneViewLiveliness(workerRun, cols, 20, tier, false)).toBe(laneLiveliness(workerRun));
				expect(laneViewBlinkDelay(workerRun, cols, 20, tier, false)).toBeUndefined();
			}
		}
		// The same width with the stage left on still places it.
		expect(laneViewParts(workerRun, 100, 0, still)?.stageCols).toBe(30);
	});

	test("a crowded run keeps the graph at 89/90/100 columns instead of letting the stage shrink it", () => {
		const lanes = Array.from({ length: 14 }, (_, i) =>
			lane(`worker-shared-prefix-${String(i).padStart(2, "0")}`, [[i, "running"]]));
		const snap = snapshot(300, lanes);
		const still = options({ motion: false });
		for (const cols of [89, 90, 100]) {
			// No stage: the graph has the whole width, and its rows are exactly that wide.
			expect(laneViewParts(copy(snap), cols, 0, still)).toBeUndefined();
			expect(laneViewFrame(copy(snap), cols, 0, still)).toEqual(laneFrame(copy(snap), cols, 0, still));
			for (const row of laneFrame(copy(snap), cols, 0, still)) expect(visibleWidth(row)).toBe(cols);
		}
		// Wide enough for the stage, the graph keeps a full semantic width; the image tier needs one more column.
		const wide = laneViewParts(copy(snap), 112, 0, still, "t2")!;
		expect(wide.stageCols).toBeGreaterThanOrEqual(28);
		expect(wide.graphCols).toBeGreaterThanOrEqual(76);
		expect(laneViewParts(copy(snap), 112, 0, still, "t1")).toBeUndefined();
	});

	test("14 shared-prefix names stay different in the actual rows", () => {
		const lanes = Array.from({ length: 14 }, (_, i) =>
			lane(`worker-shared-prefix-${String(i).padStart(2, "0")}`, [[i, "running"]]));
		for (const cols of [60, 89]) {
			const rows = laneFrame(snapshot(300, lanes), cols, 0, options({ motion: false })).map(plain);
			const shown = rows.slice(1, 11).map((row) => row.slice(0, 10));
			expect(new Set(shown).size).toBe(shown.length);
			expect(shown.some((text) => text.includes("…"))).toBe(true);
		}
	});

	test("the stage needs four picture rows: three rows stay graph-only, four can stage", () => {
		const snap = mixed(6);
		expect(laneViewParts(copy(snap), 120, 0, options({ maxRows: 3 }))).toBeUndefined();
		const parts = laneViewParts(copy(snap), 120, 0, options({ maxRows: 4 }), "t2")!;
		expect(parts.rows).toBe(4);
		expect(parts.graph).toHaveLength(4);
		expect(parts.stageCols).toBeGreaterThanOrEqual(28);
		for (const row of parts.graph) expect(visibleWidth(row)).toBe(parts.graphCols);
	});

	test("neither text tier draws a footer: a sparse view is the picture's four rows, a tall one the graph's rows", () => {
		const tall = snapshot(60, Array.from({ length: 8 }, (_, i) => lane(`lane-${i}`, [[i, "running"]])));
		for (const tier of ["t2", "t3"] as const) {
			const sparse = laneViewParts(workerRun, 100, 0, still, tier)!;
			expect(sparse.graph).toHaveLength(2);
			expect(sparse.rows).toBe(4);
			const frame = laneViewFrame(workerRun, 100, 0, still, tier).map(plain);
			expect(frame).toHaveLength(sparse.rows);
			// Below the graph the picture goes on beside a blank graph; no row below carries counts or words.
			for (const row of frame.slice(sparse.graph.length)) {
				expect(row).toEndWith(" ".repeat(sparse.graphCols + 1));
				expect(row).not.toMatch(/[가-힣]/);
			}
			const parts = laneViewParts(tall, 100, 0, still, tier)!;
			expect(parts.graph).toHaveLength(9);
			expect(parts.rows).toBe(8);
			const rows = laneViewFrame(tall, 100, 0, still, tier).map(plain);
			expect(rows).toHaveLength(9);
			// The graph's last row sits below the picture, behind a blank stage column.
			expect(rows[8]).toStartWith(" ".repeat(parts.stageCols + 1));
			expect(rows[8]).toContain("lane-7");
		}
	});

	test("Korean names and role words keep every column in place", () => {
		const lanes = [
			lane("첫번째 레인", [[0, "running"]], { label: "탐색" }),
			lane("implementer-with-a-long-name", [[1, "running"]], { label: "구현" }),
			lane("혼합 mix 이름", [[2, "running"]], { label: "검토" }),
			lane("a", [[3, "quiet"]], { label: "설계" }),
		];
		for (const cols of [60, 80, 100, 160]) {
			const rows = laneFrame(snapshot(200, lanes), cols, 500, options({ colour: "256" }));
			expect(rows).toHaveLength(5);
			for (const row of rows) expect(visibleWidth(row)).toBe(cols);
			const starts = new Set<number>();
			lanes.forEach((l, i) => {
				const text = plain(rows[i + 1]!);
				const at = text.indexOf(l.label);
				expect(at).toBeGreaterThan(0);
				starts.add(visibleWidth(text.slice(0, at)));
			});
			expect(starts.size).toBe(1);
		}
	});

	test("a lane's name and role word are on its own row, in row order", () => {
		const lanes = [lane("first-lane", [[0, "running"]]), lane("second-lane", [[5, "running"]]), lane("third-lane", [[10, "running"]])];
		const rows = laneFrame(snapshot(100, lanes), 120, 0, options({ colour: "256", dark: false })).map(plain);
		expect(rows[1]).toContain("first-lane");
		expect(rows[2]).toContain("second-lane");
		expect(rows[3]).toContain("third-lane");
		expect(rows[0]).not.toContain("lane");
	});

	test("progress is in the row of its lane", () => {
		const lanes = [lane("one", [[0, "running"]], { progress: { met: 1, total: 3 } }), lane("two", [[5, "running"]])];
		const rows = laneFrame(snapshot(100, lanes), 100, 0, options({ colour: "256" })).map(plain);
		expect(rows[1]).toContain("1/3");
		expect(rows[2]).not.toContain("/");
	});
});

describe("colour", () => {
	test("truecolor writes 24-bit codes and no palette codes; 256 the other way round", () => {
		const snap = mixed(8);
		const truecolor = laneFrame(copy(snap), 100, 1000, options({ colour: "truecolor" })).join("");
		const palette = laneFrame(copy(snap), 100, 1000, options({ colour: "256" })).join("");
		expect(truecolor).toMatch(/38;2;\d+;\d+;\d+m/);
		expect(truecolor).not.toContain("38;5;");
		expect(palette).toMatch(/38;5;\d+m/);
		expect(palette).not.toContain("38;2;");
	});

	test("a light terminal is drawn with other colours than a dark one", () => {
		const snap = mixed(8);
		const dark = laneFrame(copy(snap), 100, 1000, options({ dark: true }));
		const light = laneFrame(copy(snap), 100, 1000, options({ dark: false }));
		expect(light.join("")).not.toBe(dark.join(""));
		// Colour is the difference; where things are is not.
		expect(light.map(plain)).toEqual(dark.map(plain));
	});
});

describe("time", () => {
	test("with motion off the picture does not depend on t", () => {
		const snaps = [mixed(9), mixed(40), snapshot(90, [lane("a", [[0, "running"]]), lane("b", [[5, "quiet"]])], { phases: [{ from: 0, phase: "waiting-user" }] })];
		for (const snap of snaps) {
			for (const colour of ["truecolor", "256"] as const) {
				const reference = laneFrame(copy(snap), 100, 0, options({ motion: false, colour }));
				for (const t of [1, 333, 2_300, 99_999, 3_600_000]) {
					expect(laneFrame(copy(snap), 100, t, options({ motion: false, colour }))).toEqual(reference);
				}
			}
		}
	});

	test("with motion on a working picture moves", () => {
		const snap = snapshot(120, [lane("a", [[0, "running"]], { activity: 1 }), lane("b", [[10, "running"]], { activity: 0.6 })]);
		const a = laneFrame(copy(snap), 100, 1000, options());
		const b = laneFrame(copy(snap), 100, 1530, options());
		expect(b.join("\n")).not.toBe(a.join("\n"));
	});

	test("asking again with the very same snapshot gives the same picture, and a changed snapshot a new one", () => {
		const snap = mixed(9);
		const still = options({ motion: false });
		const first = laneFrame(snap, 100, 0, still);
		expect(laneFrame(snap, 100, 7777, still)).toEqual(first);
		expect(laneFrame(snap, 100, 0, options({ motion: false, colour: "256" }))).not.toEqual(first);
		expect(laneFrame(snap, 100, 0, options({ motion: false, dark: false }))).not.toEqual(first);
		expect(laneFrame(snap, 100, 0, options({ motion: false, maxRows: 4 }))).toHaveLength(4);
		expect(laneFrame(snap, 100, 0, still)).toEqual(first);
		expect(laneFrame(snap, 120, 0, still).every((r) => visibleWidth(r) === 120)).toBe(true);
		// A still picture remembered for this snapshot does not answer a call that wants motion.
		const moving = options({ motion: true });
		expect(laneFrame(snap, 120, 1234, moving)).toEqual(laneFrame(copy(snap), 120, 1234, moving));
		expect(laneFrame(snap, 120, 1234, moving)).not.toEqual(laneFrame(snap, 120, 0, still));
		const later = { ...snap, now: snap.now + 90 * SECOND };
		expect(laneFrame(later, 100, 0, still)).not.toEqual(first);
	});

	test("frames of a moving picture differ over time but always keep their shape", () => {
		const snap = mixed(12, 300);
		for (let t = 0; t < 4_000; t += 83) {
			const rows = laneFrame(snap, 90, t, options({ colour: "256" }));
			expect(rows.length).toBeLessThanOrEqual(12);
			for (const row of rows) expect(visibleWidth(row)).toBe(90);
		}
	});
});

describe("liveliness", () => {
	test("is the effects' answer, one of the three words", () => {
		for (const snap of [mixed(0, 5), mixed(9), mixed(40), snapshot(60, [lane("a", [[0, "accepted"]])], { complete: true, phases: [{ from: 0, phase: "stopping" }] }), snapshot(60, [lane("a", [[0, "running"]])], { phases: [{ from: 0, phase: "waiting-user" }] })]) {
			const answer = laneLiveliness(snap);
			expect(["full", "slow", "still"]).toContain(answer);
			expect(answer).toBe(liveliness(snap));
		}
	});
});

describe("cost", () => {
	test("a frame of a busy run (256 lanes, 12 rows, 120 columns) stays well inside the twelve-per-second budget", () => {
		const snap = mixed(256, 7_200);
		const o = options({ maxRows: 12, colour: "truecolor" });
		for (let i = 0; i < 20; i++) laneFrame(snap, 120, i * 83, o);
		const frames = 300;
		const started = performance.now();
		for (let i = 0; i < frames; i++) laneFrame({ ...snap, now: snap.now + i * 83 }, 120, 2_000 + i * 83, o);
		const each = (performance.now() - started) / frames;
		// Measured near 1 ms; the bound is loose enough for a loaded machine and tight enough to catch a regression.
		expect(each).toBeLessThan(8);
	});

	test("a still picture asked for again with the same snapshot costs next to nothing", () => {
		const snap = mixed(40, 900);
		const o = options({ motion: false });
		laneFrame(snap, 120, 0, o);
		const started = performance.now();
		for (let i = 0; i < 2_000; i++) laneFrame(snap, 120, i, o);
		expect((performance.now() - started) / 2_000).toBeLessThan(0.1);
	});
});
