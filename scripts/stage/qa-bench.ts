/**
 * Stage performance (`docs/stage.md` "성능과 크기"): what one stage frame costs at every stage size the lane view can give it.
 *
 *   node_modules/.bin/bun scripts/stage/qa-bench.ts [--frames N] [--case name,...] [--cols N,...] [--rows N,...]
 *       [--mode dark|light|both] [--fake]
 *
 * For stage widths 28, 40 and 48 columns and lane views of 5, 8 and 12 rows (the stage's picture rows plus its phrase
 * row), with a full cast (ten lanes: the individual cap on stage, the rest in the swarm, two pieces each), the species'
 * background, rain and a species change in progress, it times per frame:
 *
 * - T1 compose + encode: scene, composite (`stagePicture`, 9x18 px per cell) and the 256-colour indexed PNG in base64
 *   (`encodeStageFrame`). The budget covers this encoded payload, not host protocol, repeated placements or graph bytes.
 * - T2 render: the half-block rows with the phrase row (`stageCellsFrame`).
 * - T3 render: the braille rows with the phrase row (`stageFrame`), in 256 colours as a non-truecolour terminal gets it.
 *
 * Each size is timed in a dark and a light theme. `ennp` is the challenge fixture (`scripts/lane-preview-scenario.ts`)
 * at 330m: fourteen lanes, four action states, a retained result and the whole stage path. `--case`, `--cols`, `--rows`
 * and `--mode` scope a run; for example `--case ennp --cols 28 --rows 8 --mode light --frames 60`.
 *
 * Frames advance at the widget's 85 ms tick, a few warm-up frames first (sheet decoding; the palette lookup fills as
 * frames meet colours). The art is the baked art (with `--fake`, the tests' procedural fake art).
 * A species whose background art is missing (the fake art has none) gets a stand-in background of the stage's full
 * size, so the composite always pays for one; the baked art has every background.
 */
import { performance } from "node:perf_hooks";
import type { LaneIntent, LaneSnapshot, LaneSpan, LaneState, LaneTrack } from "../../src/view/lane/model.ts";
import type { SequenceId, SequenceMeta, StageAssets, StageFrame, StageTier } from "../../src/view/stage/assets.ts";
import { T1_CELL_PX } from "../../src/view/stage/assets.ts";
import { FAKE_ART } from "../../tests/stage-fake-art.ts";
import { STAGE_ASSETS } from "../../src/view/stage/baked.ts";
import { stageCellsFrame, stageLaneColours, stagePicture } from "../../src/view/stage/render-pixels.ts";
import { stageFrame } from "../../src/view/stage/render-braille.ts";
import { CAST_DWELL_MS, HANDOFF_MS, stageAt } from "../../src/view/stage/sequencer.ts";
import { encodeStageFrame, FRAME_BUDGET_BYTES } from "../../src/view/stage/t1.ts";
import { snapshotAt } from "../lane-preview-scenario.ts";

const CPU_BUDGET_MS = 2;
const TICK_MS = 85;
const WARMUP = 6;
const COLUMNS = [28, 40, 48] as const;
const ROWS = [5, 8, 12] as const;
const HANDOFF_JOB_AT = 59_400;
/** The middle of the handoff the job's start causes: 59.4s + 0.7s dwell + half of 1.2s. */
const HANDOFF_MID = HANDOFF_JOB_AT + CAST_DWELL_MS + HANDOFF_MS / 2;
/** The ENNP fixture at 330m: fourteen lanes, four action states, three actors plus the swarm in text tiers. */
const ENNP_BENCH_AT = 19_800_000;

/** A background loop of the largest stage, grey plus alpha, for species whose background is not baked. */
class WithBackgrounds implements StageAssets {
	readonly #frames = new Map<StageTier, StageFrame>();

	/** Whether any stand-in background was drawn: the report says so. */
	standIns = false;

	constructor(readonly base: StageAssets) {}

	meta(id: SequenceId): SequenceMeta | undefined {
		const kept = this.base.meta(id);
		if (kept !== undefined || !id.endsWith("/fx/background")) return kept;
		const w = 48 * T1_CELL_PX.w;
		const h = 12 * T1_CELL_PX.h;
		this.standIns = true;
		return { durationMs: 4_000, loop: true, size: { w, h }, anchor: { x: 0, y: 0 } };
	}

	frame(id: SequenceId, tMs: number, tier: StageTier): StageFrame | undefined {
		const kept = this.base.frame(id, tMs, tier);
		if (kept !== undefined || !id.endsWith("/fx/background")) return kept;
		let frame = this.#frames.get(tier);
		if (frame === undefined) {
			const w = tier === "t1" ? 48 * T1_CELL_PX.w : 48;
			const h = tier === "t1" ? 12 * T1_CELL_PX.h : 24;
			const rgba = new Uint8ClampedArray(w * h * 4);
			// Rolling hills of coverage with grain: most pixels drawn, as a painted backdrop would be.
			for (let y = 0; y < h; y++) {
				for (let x = 0; x < w; x++) {
					const ridge = h * (0.45 + 0.15 * Math.sin(x / (w / 9)));
					if (y < ridge) continue;
					const i = (y * w + x) * 4;
					const v = 120 + ((x * 31 + y * 17) % 60);
					rgba[i] = v;
					rgba[i + 1] = v;
					rgba[i + 2] = v;
					rgba[i + 3] = 200;
				}
			}
			frame = tier === "t1" ? { tier: "t1", w, h, rgba } : { tier: "t2", w, h, rgba };
			this.#frames.set(tier, frame);
		}
		return frame;
	}

	accent(id: SequenceId, tMs: number, tier: StageTier): StageFrame | undefined {
		return this.base.accent?.(id, tMs, tier);
	}
}

/** A full cast for each working species, a completed cast that hands off to a lone job, and the ENNP challenge. */
type Case = "octopus" | "bee" | "ant" | "orca" | "handoff" | "ennp";
const CASES: readonly Case[] = ["octopus", "bee", "ant", "orca", "handoff", "ennp"];
type Mode = "dark" | "light";

function track(i: number, intent: LaneIntent, steps: readonly (readonly [number, LaneState])[], extra: Partial<LaneTrack> = {}): LaneTrack {
	const spans: LaneSpan[] = steps.map(([from, state], k) => (k + 1 < steps.length ? { from, to: steps[k + 1]![0], state } : { from, state }));
	return {
		name: `lane-${i}`,
		label: "구현",
		dependsOn: [],
		spans,
		slot: i,
		intent,
		activity: 0.3 + (i % 3) * 0.3,
		pieces: [{ id: `r${i}a`, state: i % 4 === 0 ? "accepted" : "pending" }, { id: `r${i}b`, state: "pending" }],
		...extra,
	};
}

function snapshotOf(kind: Case, now: number): LaneSnapshot {
	if (kind === "ennp") return snapshotAt(ENNP_BENCH_AT, "ennp");
	const lanes: LaneTrack[] = [];
	for (let i = 0; i < 10; i++) {
		const intent: LaneIntent = kind === "bee" ? "read" : kind === "orca" && i === 0 ? "review" : kind === "ant" && i === 0 ? "job" : i % 2 === 0 ? "read" : "write";
		// The handoff case ends every other lane at the job's start, so the job is the only running lane afterwards.
		const steps: [number, LaneState][] = kind === "handoff"
			? i === 0
				? [[0, "reserved"], [HANDOFF_JOB_AT, "running"]]
				: [[0, "reserved"], [1_000, i === 9 ? "blocked" : "running"], [HANDOFF_JOB_AT, "accepted"]]
			: [[0, "reserved"], [1_000, kind === "orca" && i > 0 && i < 4 ? "reviewing" : i === 9 ? "blocked" : "running"]];
		const job = (kind === "ant" || kind === "handoff") && i === 0;
		lanes.push(track(i, kind === "handoff" && i === 0 ? "job" : intent, steps, job ? { job: true } : {}));
	}
	const snapshot: LaneSnapshot = { now, phases: [{ from: 0, phase: "workers" }], rounds: [0], lanes, complete: false, milestones: [{ at: 0, kind: "start" }] };
	if (kind === "handoff") {
		const running = lanes.filter(lane => lane.spans[lane.spans.length - 1]!.state === "running");
		if (running.length !== 1 || running[0]!.job !== true) throw new Error("the handoff fixture must leave the job as its only running lane");
		if (stageAt(snapshot).transition?.kind !== "handoff") throw new Error("the handoff fixture must compose both backgrounds");
	}
	return snapshot;
}

interface Stats { median: number; p95: number; max: number }
function stats(values: number[]): Stats {
	const sorted = [...values].sort((a, b) => a - b);
	const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
	return { median: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1]! };
}

interface Bench { t1: Stats; t1Bytes: Stats; t2: Stats; t2Bytes: Stats; t3: Stats; t3Bytes: Stats }

function bench(kind: Case, cols: number, rows: number, frames: number, assets: StageAssets, mode: Mode): Bench {
	const t1: number[] = [];
	const t1Bytes: number[] = [];
	const t2: number[] = [];
	const t2Bytes: number[] = [];
	const t3: number[] = [];
	const t3Bytes: number[] = [];
	const dark = mode === "dark";
	const options = { motion: true, dark };
	const handoff = kind === "handoff" ? snapshotOf(kind, HANDOFF_MID) : undefined;
	const ennp = kind === "ennp" ? snapshotOf(kind, ENNP_BENCH_AT) : undefined;
	if (handoff !== undefined && stageAt(handoff).transition?.kind !== "handoff") {
		throw new Error("handoff benchmark must compose both backgrounds");
	}
	for (let k = 0; k < frames + WARMUP; k++) {
		const t = 60_000 + k * TICK_MS;
		// The handoff and the challenge stay at their documented moment; the others advance in run time too.
		const snapshot = handoff ?? ennp ?? snapshotOf(kind, t);
		let start = performance.now();
		const picture = stagePicture(snapshot, cols, rows - 1, t, options, "t1", assets);
		const data = encodeStageFrame({ w: picture.w, h: picture.h, rgb: picture.rgb, dark, laneColours: stageLaneColours(snapshot, dark) });
		const t1Ms = performance.now() - start;
		start = performance.now();
		const cells = stageCellsFrame(snapshot, cols, rows, t, options, assets);
		const t2Ms = performance.now() - start;
		start = performance.now();
		const braille = stageFrame(snapshot, cols, rows, t, { ...options, colour: "256" }, assets);
		const t3Ms = performance.now() - start;
		if (k < WARMUP) continue;
		t1.push(t1Ms);
		t1Bytes.push(data.length);
		t2.push(t2Ms);
		t2Bytes.push(Buffer.byteLength(cells.join("\n")));
		t3.push(t3Ms);
		t3Bytes.push(Buffer.byteLength(braille.join("\n")));
	}
	return { t1: stats(t1), t1Bytes: stats(t1Bytes), t2: stats(t2), t2Bytes: stats(t2Bytes), t3: stats(t3), t3Bytes: stats(t3Bytes) };
}

/** A comma list from `--flag`, or `fallback` when the flag is absent. */
function choice<T extends string>(argv: readonly string[], flag: string, fallback: readonly T[], allowed?: readonly T[]): readonly T[] | undefined {
	const at = argv.indexOf(flag);
	if (at < 0) return fallback;
	const raw = argv[at + 1];
	if (raw === undefined) return undefined;
	const values = raw.split(",").map(value => value.trim()).filter(value => value !== "");
	if (values.length === 0) return undefined;
	if (allowed !== undefined && values.some(value => !(allowed as readonly string[]).includes(value))) return undefined;
	return values as T[];
}

/** A comma list of positive integers from `--flag`, or `fallback` when the flag is absent. */
function numbers(argv: readonly string[], flag: string, fallback: readonly number[], min: number): readonly number[] | undefined {
	const at = argv.indexOf(flag);
	if (at < 0) return fallback;
	const raw = argv[at + 1];
	if (raw === undefined) return undefined;
	const values = raw.split(",").map(value => Number(value.trim()));
	if (values.length === 0 || values.some(value => !Number.isFinite(value) || value < min)) return undefined;
	return values.map(value => Math.floor(value));
}

function main(): void {
	const argv = process.argv.slice(2);
	const framesAt = argv.indexOf("--frames");
	const frames = framesAt >= 0 ? Math.max(20, Number(argv[framesAt + 1]) || 120) : 120;
	const cases = choice(argv, "--case", CASES, CASES);
	const columns = numbers(argv, "--cols", COLUMNS, 1);
	const rows = numbers(argv, "--rows", ROWS, 2);
	const modeChoice = choice<Mode | "both">(argv, "--mode", ["dark", "light"], ["dark", "light", "both"]);
	if (cases === undefined) throw new Error(`--case needs a comma list of ${CASES.join(",")}`);
	if (columns === undefined) throw new Error("--cols needs a comma list of widths");
	if (rows === undefined) throw new Error("--rows needs a comma list of 2 or more");
	if (modeChoice === undefined) throw new Error("--mode needs dark, light or both");
	const modes: readonly Mode[] = modeChoice.includes("both") ? ["dark", "light"] : modeChoice as readonly Mode[];
	const fake = argv.includes("--fake");
	const assets = new WithBackgrounds(fake ? FAKE_ART : STAGE_ASSETS);
	const ms = (n: number): string => n.toFixed(2);
	const kib = (n: number): string => (n / 1024).toFixed(1);
	const table: Record<string, string>[] = [];
	let over = 0;
	for (const cols of columns) {
		for (const rowCount of rows) {
			for (const mode of modes) {
				// The worst case over the casts, by p95 time, for each tier.
				let worstT1: { kind: Case; result: Bench } | undefined;
				let worstT2: { kind: Case; result: Bench } | undefined;
				let worstT3: { kind: Case; result: Bench } | undefined;
				let maxBytes = 0;
				for (const kind of cases) {
					const result = bench(kind, cols, rowCount, frames, assets, mode);
					if (worstT1 === undefined || result.t1.p95 > worstT1.result.t1.p95) worstT1 = { kind, result };
					if (worstT2 === undefined || result.t2.p95 > worstT2.result.t2.p95) worstT2 = { kind, result };
					if (worstT3 === undefined || result.t3.p95 > worstT3.result.t3.p95) worstT3 = { kind, result };
					maxBytes = Math.max(maxBytes, result.t1Bytes.max);
				}
				const t1 = worstT1!.result;
				const t2 = worstT2!.result;
				const t3 = worstT3!.result;
				const ok = t1.t1.p95 <= CPU_BUDGET_MS && t2.t2.p95 <= CPU_BUDGET_MS && t3.t3.p95 <= CPU_BUDGET_MS && maxBytes <= FRAME_BUDGET_BYTES;
				if (!ok) over++;
				table.push({
					stage: `${cols}x${rowCount}`,
					mode,
					"T1 px": `${cols * T1_CELL_PX.w}x${(rowCount - 1) * T1_CELL_PX.h}`,
					"T1 p95 ms": `${ms(t1.t1.p95)} (${worstT1!.kind})`,
					"T1 KiB med/max": `${kib(t1.t1Bytes.median)}/${kib(maxBytes)}`,
					"T2 p95 ms": `${ms(t2.t2.p95)} (${worstT2!.kind})`,
					"T2 KiB med": kib(t2.t2Bytes.median),
					"T3 p95 ms": `${ms(t3.t3.p95)} (${worstT3!.kind})`,
					"T3 KiB med": kib(t3.t3Bytes.median),
					budget: ok ? "ok" : "OVER",
				});
			}
		}
	}
	console.log(`stage frame cost, ${frames} frames per cast after ${WARMUP} warm-up, worst of ${cases.join("/")} in ${modes.join("+")} theme; art: ${fake ? "fake" : "baked"}${assets.standIns ? " + stand-in backgrounds" : ""}`);
	console.log(`budget: ${CPU_BUDGET_MS} ms CPU per frame (p95 every tier), ${FRAME_BUDGET_BYTES / 1024} KiB per T1 frame (base64 payload, not wire or host protocol); T2/T3 KiB is terminal text`);
	console.table(table);
	if (over > 0) process.exitCode = 1;
}

if (import.meta.main) main();
