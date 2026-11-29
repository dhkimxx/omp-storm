/**
 * The stage keeps to the record (0.32.1 review findings): a retained acceptance is no integrated one, the finale and
 * an accepted piece wait for their acts, pieces keep their places across the owl, a wait cuts a transition and keeps
 * its species, the view stays awake for a queued accent, a block after a wait is its own act, the plan follows every
 * field it reads, and a worker the user stopped leaves the stage until the record shows it working again.
 */
import { describe, expect, test } from "bun:test";
import type { RunPhase } from "../src/view/appearance.ts";
import type { LaneIntent, LaneMilestone, LanePiece, LaneSnapshot, LaneSpan, LaneState, LaneTrack } from "../src/view/lane/model.ts";
import { sequenceId } from "../src/view/stage/assets.ts";
import { STAGE_ASSETS } from "../src/view/stage/baked.ts";
import type { Species } from "../src/view/stage/cast.ts";
import { type StageScene, stageScene } from "../src/view/stage/scene.ts";
import { ACTS, stageAt, stageBusy, stagePlan } from "../src/view/stage/sequencer.ts";

type Steps = readonly (readonly [number, LaneState])[];
interface LaneSpec extends Partial<Omit<LaneTrack, "spans">> { steps: Steps }

function spans(steps: Steps): LaneSpan[] {
	return steps.map(([from, state], i) => {
		const next = steps[i + 1];
		return next === undefined ? { from, state } : { from, to: next[0], state };
	});
}

function snap(
	lanes: readonly LaneSpec[],
	over: { now?: number; phases?: readonly (readonly [number, RunPhase])[]; milestones?: LaneMilestone[]; complete?: boolean } = {},
): LaneSnapshot {
	const phases = (over.phases ?? [[0, "workers"]]).map(([from, phase], i, all) => {
		const next = all[i + 1];
		return next === undefined ? { from, phase } : { from, to: next[0], phase };
	});
	const tracks: LaneTrack[] = lanes.map(({ steps, ...spec }, i) => ({ name: `lane${i}`, label: "구현", dependsOn: [], slot: i, intent: "write" as LaneIntent, ...spec, spans: spans(steps) }));
	return { now: over.now ?? 60_000, phases, rounds: [0], lanes: tracks, complete: over.complete ?? false, milestones: over.milestones ?? [] };
}

const at = (snapshot: LaneSnapshot, now: number, motion = true): StageScene =>
	stageScene({ snapshot: { ...snapshot, now }, moment: stageAt({ ...snapshot, now }, now, motion), cols: 36, rows: 4, t: now, motion });
const piece = (scene: StageScene, id: string) => scene.pieces.find(item => item.id === id)!;
const distance = (a: { x: number; y: number }, b: { x: number; y: number }): number => Math.hypot(a.x - b.x, a.y - b.y);
const accepted = (id: string): LanePiece[] => [{ id, state: "accepted" }];

describe("a retained acceptance is no integrated one", () => {
	const lanes = (retained: boolean): LaneSpec[] => [
		{ steps: [[0, "running"], [10_000, "accepted"]], pieces: accepted("k1"), judgedAt: [{ at: 10_000, kind: "accept" }], ...(retained ? { retained: true as const } : {}) },
		{ intent: "read", steps: [[0, "running"]] },
		{ steps: [[0, "running"]] },
	];

	test("it plays no accept act and its piece stays with the lane, not in the director's ring", () => {
		const kept = snap(lanes(true));
		const applied = snap(lanes(false));
		expect(stagePlan(kept).acts.filter(act => act.kind === "accept")).toEqual([]);
		expect(stagePlan(applied).acts.filter(act => act.kind === "accept")).toHaveLength(1);
		for (const [snapshot, inRing] of [[kept, false], [applied, true]] as const) {
			const scene = at(snapshot, 20_000);
			const director = scene.individuals.find(item => item.lane === -1)!;
			const worker = scene.individuals.find(item => item.lane === 0)!;
			const k1 = piece(scene, "k1");
			expect(distance(k1, director) < distance(k1, worker)).toBe(inRing);
			expect(scene.bursts.filter(burst => burst.kind === "accept")).toEqual([]);
		}
	});
});

describe("the closing act and the accept act are clocked from when they play", () => {
	// One writer accepted at 7 s: the owl takes the stage. The run stops complete at 12 s: the team (the octopus) hands
	// over from the owl, and the finale waits for that handoff.
	const done = snap([{ steps: [[0, "running"], [7_000, "accepted"]], pieces: accepted("w1"), judgedAt: [{ at: 7_000, kind: "accept" }] }], {
		phases: [[0, "workers"], [12_000, "stopping"]],
		complete: true,
	});

	test("the rainbow is not there before the finale plays, grows while it plays and stays after", () => {
		const finale = stagePlan(done).acts.find(act => act.kind === "finale")!;
		expect(stagePlan(done).transitions.find(item => item.at >= 12_000)).toMatchObject({ from: "owl", to: "octopus", at: 12_000 });
		expect(finale.at).toBeGreaterThan(12_000);
		expect(at(done, 12_100).rainbow).toBeUndefined();
		expect(at(done, finale.at - 1).rainbow).toBeUndefined();
		expect(at(done, finale.at).rainbow).toBe(0);
		expect(at(done, finale.at + finale.ms / 2).rainbow).toBeCloseTo(0.5, 5);
		expect(at(done, finale.at + finale.ms + 1_000).rainbow).toBe(1);
		// The finale's sprites start with the act, not with the phase.
		const director = at(done, finale.at).individuals.find(item => item.lane === -1)!;
		expect(director.seq).toBe(sequenceId("octopus", "director", "finale"));
		expect(director.t).toBe(0);
		// A still picture shows the end state.
		expect(at(done, 12_100, false).rainbow).toBe(1);
	});

	test("an accepted piece waits home until its delayed accept act, then travels once", () => {
		// A block at 7 s takes the accent slot; the acceptance recorded at 7.1 s plays at 8.5 s.
		const snapshot = snap([
			{ steps: [[0, "running"], [7_000, "blocked"]], pieces: [{ id: "a1", state: "pending" }], judgedAt: [{ at: 7_000, kind: "blocked" }] },
			{ steps: [[0, "running"], [7_100, "accepted"]], pieces: accepted("b1"), judgedAt: [{ at: 7_100, kind: "accept" }] },
			{ intent: "read", steps: [[0, "running"]] },
			{ steps: [[0, "running"]] },
		]);
		const act = stagePlan(snapshot).acts.find(item => item.kind === "accept")!;
		expect(act.at).toBe(8_500);
		const home = piece(at(snapshot, 7_200), "b1");
		expect(piece(at(snapshot, 8_400), "b1")).toMatchObject({ x: home.x, y: home.y });
		// The act starts from home: no jump at its first frame.
		expect(distance(piece(at(snapshot, 8_500), "b1"), home)).toBeLessThan(0.5);
		const ring = piece(at(snapshot, 12_000), "b1");
		expect(distance(ring, home)).toBeGreaterThan(2);
	});
});

describe("pieces keep their places across a change of species", () => {
	test("leaving the owl, every piece starts from its own place, not one shared spot", () => {
		const lanes: LaneSpec[] = ["a", "b", "c"].map(name => ({
			intent: "read" as const,
			steps: [[0, "reserved"], [10_000, "running"]] as const,
			pieces: [{ id: `${name}1`, state: "pending" as const }, { id: `${name}2`, state: "pending" as const }],
		}));
		const snapshot = snap(lanes);
		const change = stagePlan(snapshot).transitions.find(item => item.from === "owl")!;
		expect(change).toMatchObject({ to: "bee", kind: "handoff" });
		const before = at(snapshot, change.at - 1).pieces;
		const start = at(snapshot, change.at + 1).pieces;
		expect(new Set(start.map(item => `${item.x.toFixed(1)},${item.y.toFixed(1)}`)).size).toBe(start.length);
		for (const item of start) expect(distance(item, before.find(other => other.id === item.id)!)).toBeLessThan(1);
	});
});

describe("waiting for the user", () => {
	test("cuts a handoff in progress: the stage freezes in the species it waits with", () => {
		const snapshot = snap([
			{ intent: "read", steps: [[0, "running"]] },
			{ steps: [[0, "reserved"], [5_000, "running"]] },
		], { phases: [[0, "workers"], [6_000, "waiting-user"]] });
		expect(stageAt(snapshot, 5_900).transition).toMatchObject({ from: "bee", to: "octopus", kind: "handoff" });
		const moment = stageAt(snapshot, 6_100);
		expect(moment.transition).toBeUndefined();
		expect(moment.species).toBe("octopus");
		expect(moment.cast.rule).toBe("waiting-user");
		const scene = at(snapshot, 6_100);
		expect(scene.change).toBeUndefined();
		expect(scene.individuals.every(item => !item.seq.endsWith("/gather") && !item.seq.endsWith("/excluded"))).toBe(true);
	});

	test("first seen already waiting, it keeps its species while the workers settle", () => {
		const snapshot = snap([
			{ steps: [[0, "running"], [5_000, "accepted"]] },
			{ intent: "read", steps: [[0, "running"]] },
		], { phases: [[0, "waiting-user"]] });
		expect(stagePlan(snapshot).transitions).toEqual([]);
		expect(stageAt(snapshot, 6_000).species).toBe("octopus");
		expect(stageAt(snapshot, 6_000, false).species).toBe("octopus");
	});

	test("a block recorded after the wait began is its own act, not cut with one from before", () => {
		const snapshot = snap([
			{ steps: [[0, "running"], [9_000, "blocked"]], pieces: [{ id: "a", state: "pending" }], judgedAt: [{ at: 9_000, kind: "blocked" }] },
			{ steps: [[0, "running"], [9_400, "blocked"]], pieces: [{ id: "b", state: "pending" }], judgedAt: [{ at: 9_400, kind: "blocked" }] },
			{ intent: "read", steps: [[0, "running"]] },
		], { phases: [[0, "workers"], [9_100, "waiting-user"]] });
		const blocks = stagePlan(snapshot).acts.filter(act => act.kind === "blocked");
		// Lane 0's act is cut by the wait; lane 1's, recorded after it, plays whole in the next accent slot.
		expect(blocks.map(act => [act.lanes, act.until - act.at])).toEqual([[[0], 100], [[1], ACTS.blocked.ms]]);
		const late = blocks[1]!;
		expect(stageAt(snapshot, late.at + 100).acts.map(item => [item.act.kind, item.lanes])).toContainEqual(["blocked", [1]]);
	});
});

describe("the view stays awake for what is still to play", () => {
	test("between a block and the accent the budget holds back, the stage is busy", () => {
		const snapshot = snap([
			{ steps: [[0, "submitted"]], pieces: [{ id: "a", state: "reviewable" }], judgedAt: [{ at: 10_000, kind: "blocked" }] },
			{ steps: [[0, "submitted"]], pieces: accepted("b"), judgedAt: [{ at: 10_700, kind: "accept" }] },
		], { phases: [[0, "between-rounds"]] });
		const accept = stagePlan(snapshot).acts.find(act => act.kind === "accept")!;
		expect(accept.at).toBe(11_500);
		// From the moment the acceptance is recorded until its act has played, the view must keep waking.
		for (const now of [10_700, 11_000, 11_400, 12_000]) expect(stageBusy({ ...snapshot, now }, now), `at ${now}`).toBe(true);
		expect(stageBusy({ ...snapshot, now: 20_000 }, 20_000)).toBe(false);
	});
});

describe("the plan follows every field it reads", () => {
	test("a scripted track that differs only in `job` is another plan", () => {
		const track = (job: boolean): LaneTrack => ({ name: "a", label: "구현", dependsOn: [], slot: 0, spans: [{ from: 0, state: "running" }], ...(job ? { job: true as const } : {}) });
		const reader = snap([{ intent: "read", steps: [[0, "running"]] }]).lanes[0]!;
		const writer = snap([]);
		const plain = track(false);
		const lanesOf = (first: LaneTrack): LaneTrack[] => [first, reader];
		const asWriter: LaneSnapshot = { ...writer, lanes: lanesOf(plain) };
		// Same spans array, only `job` differs: a plan keyed without `job` would be reused.
		const asJob: LaneSnapshot = { ...writer, lanes: lanesOf({ ...track(true), spans: plain.spans }) };
		expect(stageAt(asWriter, 1_000).species).toBe("octopus");
		expect(stageAt(asJob, 1_000).species).toBe("ant");
	});
});

describe("a worker the user stopped", () => {
	const lanes = (back?: number): LaneSpec[] => [
		{ steps: back === undefined ? [[0, "running"], [10_000, "idle"]] : [[0, "running"], [10_000, "idle"], [back, "running"]], stoppedAt: [10_000] },
		{ intent: "read", steps: [[0, "running"]] },
		{ steps: [[0, "running"]] },
	];
	const shows = (scene: StageScene, lane: number): boolean => scene.individuals.some(item => item.lane === lane);

	test("plays its stop act as long as its art, then is off the stage until the record shows it working again", () => {
		const snapshot = snap(lanes());
		const act = stagePlan(snapshot).acts.find(item => item.kind === "user-stop")!;
		expect(act.ms).toBe(ACTS["user-stop"].ms);
		const during = at(snapshot, act.at + 500).individuals.find(item => item.lane === 0)!;
		expect(during.seq.endsWith("/user-stop")).toBe(true);
		expect(shows(at(snapshot, act.at + act.ms + 1), 0)).toBe(false);
		expect(shows(at(snapshot, 20_000), 0)).toBe(false);
		// Its piece-less place stays: the others do not move up.
		expect(at(snapshot, 20_000).individuals.filter(item => item.lane >= 0).map(item => item.lane)).toEqual([1, 2]);
		// A still picture shows the same end state.
		expect(shows(at(snapshot, 20_000, false), 0)).toBe(false);
		// A follow-up brings it back.
		const back = snap(lanes(15_000));
		expect(shows(at(back, 14_000), 0)).toBe(false);
		expect(shows(at(back, 16_000), 0)).toBe(true);
	});

	test("its act and the user's turn last as long as their baked sequences, for every species", () => {
		for (const species of ["octopus", "bee", "ant", "orca"] as const satisfies readonly Species[]) {
			expect(STAGE_ASSETS.meta(sequenceId(species, "worker", "user-stop"))?.durationMs, species).toBe(ACTS["user-stop"].ms);
			expect(STAGE_ASSETS.meta(sequenceId(species, "worker", "user-steer"))?.durationMs, species).toBe(ACTS["user-steer"].ms);
		}
	});
});
