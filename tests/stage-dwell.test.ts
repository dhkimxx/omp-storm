/**
 * The cast's dwell and the phrase's timing (0.32.1): a work cast reaches the stage only once the record has held it for
 * `CAST_DWELL_MS`, so a brief cast (the owl between the gathering and the first busy lane, a bee before the writer
 * joins) never flashes; the phrase flips with the picture; and a live view, which only knows the record up to now,
 * shows the same stage as a replay of the whole record.
 */
import { describe, expect, test } from "bun:test";
import type { RunPhase } from "../src/view/appearance.ts";
import type { LaneIntent, LaneJudgment, LaneMilestone, LanePiece, LaneSnapshot, LaneSpan, LaneState, LaneTrack } from "../src/view/lane/model.ts";
import { CAST_PHRASE, type CastRule, GATHER_MS, stageTracks } from "../src/view/stage/cast.ts";
import { stagePhrase } from "../src/view/stage/render-pixels.ts";
import { stageScene } from "../src/view/stage/scene.ts";
import { CAST_DWELL_MS, type StageMoment, stageAt, stageBusy, stagePlan } from "../src/view/stage/sequencer.ts";

type Steps = readonly (readonly [number, LaneState])[];
interface LaneSpec {
	intent: LaneIntent;
	steps: Steps;
	unscoped?: true;
	stoppedAt?: readonly number[];
	pieces?: readonly LanePiece[];
	judgedAt?: readonly LaneJudgment[];
	startedAt?: number;
}

function spans(steps: Steps): LaneSpan[] {
	return steps.map(([from, state], i) => {
		const next = steps[i + 1];
		return next === undefined ? { from, state } : { from, to: next[0], state };
	});
}

function snap(
	lanes: readonly LaneSpec[],
	over: { now?: number; phases?: readonly (readonly [number, RunPhase])[]; milestones?: LaneMilestone[]; complete?: boolean; rounds?: number[]; budgetWarnAt?: number } = {},
): LaneSnapshot {
	const phases = (over.phases ?? [[0, "workers"]]).map(([from, phase], i, all) => {
		const next = all[i + 1];
		return next === undefined ? { from, phase } : { from, to: next[0], phase };
	});
	const tracks: LaneTrack[] = lanes.map((spec, i) => ({
		name: `lane${i}`,
		label: "구현",
		dependsOn: [],
		spans: spans(spec.steps),
		slot: i,
		intent: spec.intent,
		...(spec.unscoped === undefined ? {} : { unscoped: spec.unscoped }),
		...(spec.stoppedAt === undefined ? {} : { stoppedAt: spec.stoppedAt }),
		...(spec.pieces === undefined ? {} : { pieces: spec.pieces }),
		...(spec.judgedAt === undefined ? {} : { judgedAt: spec.judgedAt }),
		...(spec.startedAt === undefined ? {} : { startedAt: spec.startedAt }),
	}));
	return {
		now: over.now ?? 60_000,
		phases,
		rounds: over.rounds ?? [0],
		lanes: tracks,
		complete: over.complete ?? false,
		milestones: over.milestones ?? [{ at: 0, kind: "start" }],
		...(over.budgetWarnAt === undefined ? {} : { budgetWarnAt: over.budgetWarnAt }),
	};
}

/** The record as a live view had it at `t`: nothing that happened later. */
function prefix(full: LaneSnapshot, t: number): LaneSnapshot {
	const cut = <T extends { from: number; to?: number }>(items: readonly T[]): T[] =>
		items.filter(item => item.from <= t).map(item => {
			if (item.to === undefined || item.to <= t) return item;
			const { to: _to, ...open } = item;
			return open as T;
		});
	// A lane the run dropped was a drawn lane until it left (its last span, excluded, says when).
	const lanes = full.lanes.map(lane => ({ ...lane, spans: cut(lane.spans) }));
	const gone: LaneTrack[] = [];
	for (const lane of full.gone ?? []) (t < lane.spans.at(-1)!.from ? lanes : gone).push({ ...lane, spans: cut(lane.spans) });
	return {
		now: t,
		phases: cut(full.phases),
		rounds: full.rounds.filter(at => at <= t),
		lanes,
		...(gone.length === 0 ? {} : { gone }),
		complete: full.complete,
		milestones: (full.milestones ?? []).filter(item => item.at <= t),
		...(full.budgetWarnAt !== undefined && full.budgetWarnAt <= t ? { budgetWarnAt: full.budgetWarnAt } : {}),
	};
}

/**
 * What a viewer sees of a moment: the act's lanes so far and its progress, not how the plan stores it. Lanes are named,
 * because a dropped lane moves from the drawn lanes to the gone ones.
 */
function seen(moment: StageMoment, snapshot: LaneSnapshot, now: number): unknown {
	const tracks = stageTracks(snapshot);
	const names = (lanes: readonly number[]): string[] => lanes.map(lane => tracks[lane]!.name).sort();
	return {
		cast: moment.cast,
		caption: moment.caption,
		species: moment.species,
		transition: moment.transition,
		dim: moment.dim,
		// Before the closing act starts only that it has not started shows (a later, higher accent may still move it).
		closingAt: moment.closingAt === undefined ? undefined : moment.closingAt <= now ? moment.closingAt : "not yet",
		awaiting: names(moment.awaiting),
		offStage: names(moment.offStage),
		acts: moment.acts.map(item => ({ kind: item.act.kind, at: item.act.at, lanes: names(item.lanes), progress: item.progress })),
	};
}

const CUT_IN: readonly CastRule[] = ["waiting-user", "stopping", "gather"];
const times = (from: number, to: number, step: number): number[] => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step);

/** The first lane starts at `busyAt`, after the start's gathering. */
const firstLaneAt = (busyAt: number): LaneSnapshot => snap([{ intent: "write", steps: [[0, "reserved"], [busyAt, "running"]] }], { now: 20_000 });

describe("a brief cast never shows", () => {
	for (const busyAt of [2_600, GATHER_MS + CAST_DWELL_MS - 1]) {
		test(`start, gathering, first lane busy at ${busyAt} ms: the owl never appears, in picture or phrase`, () => {
			const full = firstLaneAt(busyAt);
			const plan = stagePlan(full);
			expect(plan.segments.map(segment => segment.cast.species)).not.toContain("owl");
			expect(plan.transitions.filter(item => item.from === "owl" || item.to === "owl")).toEqual([]);
			for (const t of times(0, 8_000, 25)) {
				const live = prefix(full, t);
				const moment = stageAt(live, t);
				expect(moment.species).not.toBe("owl");
				expect(moment.caption.phrase).not.toBe(CAST_PHRASE.solo);
				expect(stagePhrase(live, 36, 6, true)).not.toContain(CAST_PHRASE.solo);
			}
			// The starlings stay, in their final formation, until the writer's cast stood its dwell; then it takes over.
			expect(stageAt(full, busyAt + CAST_DWELL_MS - 1).cast.rule).toBe("gather");
			const flock = (t: number) => {
				const live = prefix(full, t);
				return stageScene({ snapshot: live, moment: stageAt(live, t), cols: 36, rows: 4, t, motion: true }).flock;
			};
			const formed = flock(GATHER_MS);
			expect(formed.length).toBeGreaterThan(0);
			expect(flock(busyAt + CAST_DWELL_MS - 1)).toEqual(formed);
			expect(plan.transitions.map(item => [item.from, item.to, item.at])).toEqual([["starling", "octopus", busyAt + CAST_DWELL_MS]]);
		});
	}

	test("a first lane at 12 s: the owl shows from 3.1 s, once it stood its dwell", () => {
		const full = firstLaneAt(12_000);
		expect(stageAt(full, GATHER_MS + CAST_DWELL_MS - 1).cast.rule).toBe("gather");
		expect(stagePlan(full).transitions[0]).toMatchObject({ from: "starling", to: "owl", at: GATHER_MS + CAST_DWELL_MS });
		expect(stageAt(full, 4_000)).toMatchObject({ species: "owl", caption: { phrase: CAST_PHRASE.solo } });
	});

	test("two lanes starting 300 ms apart, a reader then a writer: the bee never shows", () => {
		const full = snap([
			{ intent: "read", steps: [[0, "reserved"], [10_000, "running"]] },
			{ intent: "write", steps: [[0, "reserved"], [10_300, "running"]] },
		], { now: 20_000 });
		for (const t of times(0, 20_000, 20)) {
			const moment = stageAt(prefix(full, t), t);
			expect(moment.species).not.toBe("bee");
			expect(moment.caption.species).not.toBe("bee");
		}
		expect(stagePlan(full).transitions.map(item => [item.from, item.to])).toEqual([["starling", "owl"], ["owl", "octopus"]]);
	});

	test("waiting for the user cuts in at once and leaves at once; a still frame and the text line keep the record's cast", () => {
		const full = snap([{ intent: "write", steps: [[0, "running"]] }], { now: 20_000, phases: [[0, "workers"], [8_000, "waiting-user"], [9_000, "workers"]] });
		expect(stageAt(full, 8_000)).toMatchObject({ cast: { rule: "waiting-user" }, caption: { rule: "waiting-user" } });
		expect(stageAt(full, 9_000)).toMatchObject({ cast: { rule: "split" }, caption: { rule: "split" } });
		// Motion off: the owl between the gathering and the first busy lane is the record's, shown and named at once.
		const still = stageAt(firstLaneAt(2_600), 2_500, false);
		expect(still).toMatchObject({ species: "owl", caption: { phrase: CAST_PHRASE.solo } });
		expect(stagePhrase(prefix(firstLaneAt(2_600), 2_500), 36, 6, false)).toContain(CAST_PHRASE.solo);
	});

	test("the view keeps its pace while a cast waits out its dwell, so it wakes when the cast reaches the stage", () => {
		const full = snap([
			{ intent: "read", steps: [[0, "running"]] },
			{ intent: "write", steps: [[0, "reserved"], [10_000, "running"]] },
		], { now: 20_000 });
		expect(stageBusy(prefix(full, 9_000), 9_000)).toBe(false);
		expect(stageBusy(prefix(full, 10_300), 10_300)).toBe(true);
		const waiting = stageAt(prefix(full, 10_300), 10_300);
		expect(waiting).toMatchObject({ species: "bee", acts: [] });
		expect(waiting.transition).toBeUndefined();
	});

	test("an act recorded while a newer cast waits out its dwell plays after that cast's transition", () => {
		const full = snap([
			{ intent: "read", steps: [[0, "running"], [10_100, "submitted"]] },
			{ intent: "write", steps: [[0, "reserved"], [10_000, "running"]] },
		], { now: 20_000 });
		const plan = stagePlan(full);
		const handoff = plan.transitions.find(item => item.to === "octopus")!;
		expect(handoff.at).toBe(10_000 + CAST_DWELL_MS);
		const submit = plan.acts.find(act => act.kind === "submit")!;
		expect(submit.at).toBe(handoff.at + handoff.ms);
	});
});

describe("a wait cuts what is queued and a stop never returns on resumed work", () => {
	test("a short queued wait ends the handoff at the wait, holds the seen species and returns without stale text", () => {
		const full = snap([
			{ intent: "read", steps: [[0, "running"]] },
			{ intent: "write", steps: [[0, "reserved"], [5_000, "running"]] },
		], { now: 12_000, phases: [[0, "workers"], [5_800, "waiting-user"], [5_900, "workers"]] });
		const plan = stagePlan(full);
		const handoff = plan.transitions.find(item => item.to === "octopus")!;
		expect(handoff).toMatchObject({ at: 5_700, ms: 250, until: 5_800, kind: "crossfade" });
		const waited = stageAt(full, 5_850);
		expect(waited).toMatchObject({ cast: { rule: "waiting-user", species: "octopus" }, caption: { rule: "waiting-user", species: "octopus" } });
		expect(waited.transition).toBeUndefined();
		// Coming back: the same species enters at once, with no old transition and no stale phrase.
		const back = stageAt(full, 5_950);
		expect(back).toMatchObject({ cast: { rule: "split", species: "octopus" }, caption: { rule: "split", species: "octopus" } });
		expect(back.transition).toBeUndefined();
	});

	test("a stop delayed past the new work is dropped: the resumed worker plays work, not the old stop", () => {
		const full = snap([
			{ intent: "write", steps: [[0, "running"], [9_000, "idle"], [9_800, "running"]], stoppedAt: [9_500] },
			{ intent: "read", steps: [[0, "running"]] },
		], { now: 12_000 });
		const plan = stagePlan(full);
		expect(plan.acts.filter(act => act.kind === "user-stop")).toEqual([]);
		expect(plan.dropped.filter(act => act.kind === "user-stop").map(act => act.lanes)).toEqual([[0]]);
		const scene = (now: number) => stageScene({ snapshot: { ...full, now }, moment: stageAt({ ...full, now }, now), cols: 36, rows: 4, t: now, motion: true });
		// Before the restart it is off stage; after it, the worker plays its work loop.
		expect(scene(9_600).individuals.some(item => item.lane === 0)).toBe(false);
		expect(scene(10_000).individuals.every(item => !item.seq.endsWith("/user-stop"))).toBe(true);
		expect(scene(11_500).individuals.find(item => item.lane === 0)?.seq.endsWith("/work")).toBe(true);
	});

	test("an accent a wait drops does not spend the following accent's slot", () => {
		const full = snap([
			{ intent: "write", steps: [[0, "running"], [9_000, "accepted"]] },
			{ intent: "write", steps: [[0, "running"], [9_600, "accepted"]] },
			{ intent: "write", steps: [[0, "running"], [10_200, "accepted"]] },
			{ intent: "write", steps: [[0, "running"]] },
		], { now: 20_000, phases: [[0, "workers"], [10_000, "waiting-user"], [10_050, "workers"]] });
		const plan = stagePlan(full);
		expect(plan.acts.filter(act => act.kind === "accept").map(act => [act.at, act.lanes])).toEqual([[9_000, [0]], [10_500, [2]]]);
		expect(plan.dropped.filter(act => act.kind === "accept").map(act => [act.at, act.lanes, act.until])).toEqual([[10_500, [1], 10_000]]);
	});
});


function rng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

const STATES: readonly LaneState[] = ["running", "running", "quiet", "submitted", "reviewing", "accepted", "unmet", "blocked", "reserved", "waiting", "idle"];
const INTENTS: readonly LaneIntent[] = ["read", "write", "write", "job", "review"];

function randomRun(seed: number): LaneSnapshot {
	const r = rng(seed);
	const pick = <T,>(items: readonly T[]): T => items[Math.floor(r() * items.length)]!;
	const end = 30_000;
	const lanes: LaneSpec[] = Array.from({ length: 1 + Math.floor(r() * 4) }, () => {
		const steps: [number, LaneState][] = [[0, "reserved"]];
		for (let at = Math.floor(r() * 4_000); at < end; at += 100 + Math.floor(r() * (r() < 0.5 ? 900 : 5_000))) steps.push([at, pick(STATES)]);
		return { intent: pick(INTENTS), steps, ...(r() < 0.2 ? { unscoped: true as const } : {}) };
	});
	const phases: [number, RunPhase][] = [[0, "workers"]];
	for (let at = 2_000 + Math.floor(r() * 6_000); at < end - 3_000; at += 1_000 + Math.floor(r() * 7_000)) phases.push([at, pick(["workers", "waiting-user", "between-rounds", "workers"] as const)]);
	const complete = r() < 0.5;
	if (r() < 0.5) phases.push([end - 2_000, "stopping"]);
	const milestones: LaneMilestone[] = [{ at: 0, kind: "start" }];
	const replan = r() < 0.5 ? 5_000 + Math.floor(r() * 15_000) : undefined;
	if (replan !== undefined) milestones.push({ at: replan, kind: "replan" });
	const run = snap(lanes, {
		now: end,
		phases,
		milestones,
		complete,
		rounds: r() < 0.5 ? [0, 8_000 + Math.floor(r() * 10_000)] : [0],
		...(r() < 0.3 ? { budgetWarnAt: Math.floor(r() * end) } : {}),
	});
	// Half the replans drop the last lane: its history closes there and stays with the stage, undrawn.
	if (replan === undefined || run.lanes.length < 2 || r() < 0.5) return run;
	const dropped = run.lanes.at(-1)!;
	const kept = dropped.spans.filter(span => span.from < replan).map((span, i, all) => (i === all.length - 1 ? { ...span, to: replan } : span));
	return { ...run, lanes: run.lanes.slice(0, -1), gone: [{ ...dropped, spans: [...kept, { from: replan, state: "excluded" }] }] };
}

describe("over seeded random runs", () => {
	const seeds = Array.from({ length: 40 }, (_, i) => 1_000 + i * 7);

	test("live equals replay: the stage at t from the record so far is the stage at t from the whole record", () => {
		for (const seed of seeds) {
			const full = randomRun(seed);
			const points = new Set<number>(times(0, full.now, 97));
			for (const lane of stageTracks(full)) for (const span of lane.spans) for (const d of [0, 1, CAST_DWELL_MS - 1, CAST_DWELL_MS]) points.add(span.from + d);
			// Sample one replay before switching between independent live prefixes. Alternating them would needlessly
			// rebuild the same full-record plan at every point.
			const replay = [...points].filter(t => t <= full.now).map(t => [t, seen(stageAt(full, t), full, t)] as const);
			for (const [t, expected] of replay) {
				const live = prefix(full, t);
				expect(seen(stageAt(live, t), live, t), `seed ${seed} at ${t}`).toEqual(expected);
			}
		}
	});

	test("a work cast stays on stage at least its dwell unless a wait, a stop or a gathering cuts it", () => {
		for (const seed of seeds) {
			const full = randomRun(seed);
			const step = 10;
			let run: { rule: CastRule; pose: string; species: string; from: number } | undefined;
			for (const t of times(0, full.now, step)) {
				const cast = stageAt(full, t).cast;
				if (run !== undefined && run.rule === cast.rule && run.species === cast.species && run.pose === cast.pose) continue;
				if (run !== undefined && run.pose === "work" && run.from > 0 && !CUT_IN.includes(cast.rule)) {
					expect(t - run.from, `seed ${seed}: ${run.species}/${run.rule} from ${run.from}`).toBeGreaterThanOrEqual(CAST_DWELL_MS - step);
				}
				run = { rule: cast.rule, pose: cast.pose, species: cast.species, from: t };
			}
		}
	});

	test("an act starts only on the cast on stage: never during a transition nor while a newer cast waits", () => {
		for (const seed of seeds) {
			const full = randomRun(seed);
			const plan = stagePlan(full);
			for (const act of plan.acts) {
				if (act.kind === "waiting") continue;
				const moment = stageAt(full, act.at);
				expect(moment.transition, `seed ${seed}: ${act.kind} at ${act.at}`).toBeUndefined();
				expect(moment.species).toBe(moment.cast.species);
				expect(plan.pending.some(window => window.from <= act.at && act.at < window.to), `seed ${seed}: ${act.kind} at ${act.at}`).toBe(false);
			}
		}
	});

	test("the phrase never names a cast before the middle of the transition into it; still, it is the record's at once", () => {
		for (const seed of seeds) {
			const full = randomRun(seed);
			for (const t of times(0, full.now, 25)) {
				const moment = stageAt(full, t);
				if (moment.transition !== undefined && moment.transition.progress < 0.5 && moment.caption.rule !== "waiting-user") {
					expect(moment.caption.species, `seed ${seed} at ${t}`).toBe(moment.transition.from);
				}
				if (moment.transition === undefined) expect(moment.caption.species, `seed ${seed} at ${t}`).toBe(moment.species);
				const still = stageAt(full, t, false);
				expect(still.caption).toEqual(still.cast);
			}
		}
	});
});
