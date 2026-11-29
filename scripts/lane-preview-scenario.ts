/**
 * Scripted Storm runs for looking at the lane view without a real run. `snapshotAt(t, name)` cuts a script at time `t`
 * the way a live run would see it: spans that have not started are gone and spans still running are open.
 *
 * - `full`: one minute that loops. It passes through every phase and every lane state: a dependency wait, an unmet lane
 *   that retries, a user exclusion, a blocked lane, a job lane, an idle lane and two round boundaries.
 * - `happy`: every lane is accepted, so the run ends in the finale and then holds a calm picture.
 * - `crowd`: twelve lanes with staggered starts for folding and for the shared stems; it ends in lights out.
 *
 * The stage's species, one each, after the starlings gather at the start:
 * - `octopus`: readers and writers at once. `bee`: readers only. `ant`: a job, then one unscoped writer with another
 *   waiting for its turn. `orca`: submissions under review. `owl`: no worker busy, the director alone.
 * - `tour`: every species and transition in one loop: a start, bee to octopus to ant to orca to owl, a replan, a wait
 *   for the user, a blocked lane and a complete finish.
 * - `handoffs`: every handoff of the species-change table (`docs/stage.md` "종 전환"), each species standing longer
 *   than three seconds so the change plays in full: bee to octopus (water rises), octopus to ant (sinks into soil), ant
 *   to orca (water rises), orca to octopus, octopus to owl (lights dim), owl to bee (the owl's light spreads).
 */
import type { LaneIntent, LaneJudgment, LaneMilestone, LanePiece, LaneSnapshot, LaneSpan, LaneState, LaneTrack, PhaseSpan } from "../src/view/lane/model.ts";
import type { RunPhase } from "../src/view/appearance.ts";

export const SCENARIOS = ["full", "happy", "crowd", "octopus", "bee", "ant", "orca", "owl", "tour", "handoffs", "ennp"] as const;
export type ScenarioName = (typeof SCENARIOS)[number];

type Step = readonly [from: number, state: LaneState];
type Role = "explorer" | "implementer" | "reviewer" | "quick" | "architect";
const ROLE_WORD: Record<Role, string> = { explorer: "탐색", implementer: "구현", reviewer: "검토", quick: "빠른", architect: "설계" };
/** What a scripted lane's worker may do, from its role the way the timeline reads a plan lane's kind. */
const ROLE_INTENT: Record<Role, LaneIntent> = { explorer: "read", implementer: "write", reviewer: "review", quick: "write", architect: "read" };

interface LaneScript {
	name: string;
	role: Role;
	job?: true;
	dependsOn: readonly string[];
	/** How many results the lane answers for; above 1 its progress is shown. */
	results?: number;
	/** Each entry starts at `from` and ends where the next one starts; the last one stays open. */
	steps: readonly Step[];
	/** A writer without a file list. */
	unscoped?: true;
	/** The worker's hub name. */
	agent?: string;
	/** The lane's required results with their ledger states; overrides `results` for its progress and pieces. */
	pieces?: readonly LanePiece[];
	/** Every accepted result was kept outside the target, not applied. */
	retained?: true;
	/** Unresolved prerequisite edges while the lane is waiting. */
	waitingOn?: readonly string[];
	/** Proven start offset; absent when the first active span is the only evidence. */
	startedAt?: number;
	/** Offsets of direct user instructions from the hub. */
	steeredAt?: readonly number[];
	/** Offsets of user stops from the hub. */
	stoppedAt?: readonly number[];
	/** Ledger judgments the view watched. */
	judgedAt?: readonly LaneJudgment[];
}

interface Scenario {
	ms: number;
	/** Offsets of the round starts; the first is 0. */
	rounds: readonly number[];
	phases: ReadonlyArray<readonly [from: number, phase: RunPhase]>;
	lanes: readonly LaneScript[];
	/** When the team gathered; the start at 0 when absent. */
	milestones?: readonly LaneMilestone[];
	budgetWarnAt?: number;
	/** Run offset at which the view attached, when it did not see the run from its start. */
	observedFrom?: number;
}

const FULL: Scenario = {
	ms: 60_000,
	rounds: [0, 36_000, 52_000],
	phases: [
		[0, "working"], [3_000, "workers"], [20_000, "verifying"], [29_000, "waiting-user"], [33_000, "between-rounds"],
		[36_000, "working"], [39_000, "workers"], [46_000, "verifying"], [50_000, "between-rounds"], [52_000, "working"],
		[55_000, "stopping"],
	],
	lanes: [
		{
			name: "탐색-구조", role: "explorer", dependsOn: [],
			steps: [[1_500, "reserved"], [3_000, "running"], [11_000, "submitted"], [20_000, "reviewing"], [24_000, "accepted"]],
		},
		{
			// Unmet at the first review, retried in round two, accepted at the end of the second verification.
			name: "구현-API", role: "implementer", dependsOn: [], results: 2,
			steps: [
				[1_500, "reserved"], [3_000, "running"], [9_000, "quiet"], [12_000, "running"], [19_000, "submitted"],
				[20_500, "reviewing"], [27_000, "unmet"], [39_000, "running"], [45_000, "submitted"],
				[46_000, "reviewing"], [50_000, "accepted"],
			],
		},
		{
			// Waits for the explorer's result before it may start.
			name: "테스트-작성", role: "reviewer", dependsOn: ["탐색-구조"],
			steps: [[1_500, "waiting"], [11_000, "running"], [18_000, "submitted"], [20_000, "reviewing"], [26_000, "accepted"]],
		},
		{
			name: "빌드-잡", role: "quick", job: true, dependsOn: [],
			steps: [[1_500, "reserved"], [3_000, "running"], [16_000, "accepted"]],
		},
		{
			name: "설계-검토", role: "architect", dependsOn: [],
			steps: [[1_500, "reserved"], [3_000, "running"], [14_000, "blocked"]],
		},
		{
			// Settles without finishing, then the user drops it while the run waits for an answer.
			name: "문서-초안", role: "quick", dependsOn: [],
			steps: [[1_500, "reserved"], [3_000, "running"], [8_000, "idle"], [30_000, "excluded"]],
		},
	],
};

const HAPPY: Scenario = {
	ms: 58_000,
	rounds: [0, 30_000],
	phases: [
		[0, "working"], [3_000, "workers"], [18_000, "verifying"], [27_000, "between-rounds"], [30_000, "working"],
		[32_000, "workers"], [38_000, "verifying"], [44_000, "working"], [46_000, "stopping"],
	],
	lanes: [
		{
			name: "탐색-구조", role: "explorer", dependsOn: [],
			steps: [[1_500, "reserved"], [3_000, "running"], [10_000, "submitted"], [18_000, "reviewing"], [22_000, "accepted"]],
		},
		{
			// Unmet once, retried in round two, accepted at the second verification.
			name: "구현-API", role: "implementer", dependsOn: [], results: 3,
			steps: [
				[1_500, "reserved"], [3_000, "running"], [8_000, "quiet"], [10_500, "running"], [17_000, "submitted"],
				[18_500, "reviewing"], [25_000, "unmet"], [32_000, "running"], [37_000, "submitted"],
				[38_000, "reviewing"], [43_000, "accepted"],
			],
		},
		{
			name: "테스트-작성", role: "reviewer", dependsOn: ["탐색-구조"],
			steps: [[1_500, "waiting"], [10_000, "running"], [16_000, "submitted"], [18_000, "reviewing"], [23_500, "accepted"]],
		},
		{
			name: "빌드-잡", role: "quick", job: true, dependsOn: [],
			steps: [[1_500, "reserved"], [3_000, "running"], [14_000, "accepted"]],
		},
		{
			name: "설계-검토", role: "architect", dependsOn: [],
			steps: [[1_500, "reserved"], [3_000, "running"], [12_000, "submitted"], [18_000, "reviewing"], [21_000, "accepted"]],
		},
		{
			name: "문서-초안", role: "quick", dependsOn: [],
			steps: [[1_500, "reserved"], [3_000, "running"], [7_000, "idle"], [11_000, "running"], [15_500, "submitted"], [18_000, "reviewing"], [26_000, "accepted"]],
		},
	],
};

/** A scripted lane's fields beyond its name, role and steps. */
type LaneExtras = Partial<Omit<LaneScript, "name" | "role" | "steps" | "dependsOn">> & { dependsOn?: readonly string[] };

/** A lane with a name, a role, its steps and any ledger facts the challenge needs. */
function scriptedLane(name: string, role: Role, steps: readonly Step[], extra: LaneExtras = {}): LaneScript {
	const lane: LaneScript = { name, role, dependsOn: extra.dependsOn ?? [], steps };
	if (extra.job) lane.job = true;
	if (extra.results !== undefined) lane.results = extra.results;
	if (extra.unscoped) lane.unscoped = true;
	if (extra.agent !== undefined) lane.agent = extra.agent;
	if (extra.pieces !== undefined) lane.pieces = extra.pieces;
	if (extra.retained) lane.retained = true;
	if (extra.waitingOn !== undefined) lane.waitingOn = extra.waitingOn;
	if (extra.startedAt !== undefined) lane.startedAt = extra.startedAt;
	if (extra.steeredAt !== undefined) lane.steeredAt = extra.steeredAt;
	if (extra.stoppedAt !== undefined) lane.stoppedAt = extra.stoppedAt;
	if (extra.judgedAt !== undefined) lane.judgedAt = extra.judgedAt;
	return lane;
}

/**
 * Twelve lanes that start in four waves (at 1.5 s, 6 s, 9 s and 14 s), so lanes that start together share a stem and a
 * short terminal has to fold the finished ones. It ends in `stopping` with work left over (lights out).
 */
const CROWD: Scenario = {
	ms: 78_000,
	rounds: [0, 45_000],
	phases: [
		[0, "working"], [3_000, "workers"], [30_000, "verifying"], [36_000, "waiting-user"], [40_000, "between-rounds"],
		[45_000, "working"], [48_000, "workers"], [59_000, "verifying"], [66_000, "working"], [70_000, "stopping"],
	],
	lanes: [
		scriptedLane("탐색-구조", "explorer", [[1_500, "reserved"], [3_000, "running"], [14_000, "submitted"], [31_000, "reviewing"], [35_000, "accepted"]]),
		scriptedLane("탐색-의존", "explorer", [[1_500, "reserved"], [3_000, "running"], [11_000, "submitted"], [31_000, "reviewing"], [36_000, "accepted"]]),
		scriptedLane("구현-API", "implementer", [
			[1_500, "reserved"], [3_000, "running"], [9_000, "quiet"], [12_000, "running"], [28_000, "submitted"], [31_500, "reviewing"],
			[38_000, "unmet"], [48_000, "running"], [58_000, "submitted"], [60_500, "reviewing"], [65_000, "accepted"],
		], { results: 2 }),
		scriptedLane("구현-UI", "implementer", [[1_500, "reserved"], [3_000, "running"], [24_000, "submitted"], [32_000, "reviewing"], [37_000, "accepted"]]),
		scriptedLane("테스트-단위", "reviewer", [[6_000, "waiting"], [14_500, "running"], [26_000, "submitted"], [32_500, "reviewing"], [38_500, "accepted"]], { dependsOn: ["탐색-구조"] }),
		scriptedLane("테스트-통합", "reviewer", [[6_000, "waiting"], [36_500, "running"], [47_000, "submitted"], [60_500, "reviewing"], [66_000, "accepted"]], { dependsOn: ["탐색-의존"] }),
		scriptedLane("빌드-잡", "quick", [[6_000, "reserved"], [7_000, "running"], [18_000, "accepted"]], { job: true }),
		scriptedLane("설계-검토", "architect", [[9_000, "reserved"], [10_000, "running"], [22_000, "blocked"]]),
		scriptedLane("보안-점검", "reviewer", [[9_000, "reserved"], [10_000, "running"], [27_000, "submitted"], [31_500, "reviewing"], [39_000, "accepted"]]),
		scriptedLane("문서-초안", "quick", [[14_000, "reserved"], [15_000, "running"], [21_000, "idle"], [37_000, "excluded"]]),
		scriptedLane("이전-작업", "implementer", [
			[14_000, "reserved"], [15_000, "running"], [25_000, "quiet"], [28_000, "running"], [29_500, "submitted"], [32_000, "reviewing"], [40_000, "accepted"],
		]),
		scriptedLane("성능-측정", "explorer", [[14_000, "reserved"], [15_000, "running"], [29_000, "accepted"]], { job: true }),
	],
};

/** A loop that stays on one species after the start's gathering: lanes appear at 1 s and run from 3 s to the end. */
function species(lanes: readonly LaneScript[]): Scenario {
	return { ms: 30_000, rounds: [0], phases: [[0, "working"], [3_000, "workers"]], lanes };
}

const OCTOPUS = species([
	{ name: "탐색-구조", role: "explorer", dependsOn: [], agent: "Explore", steps: [[1_000, "reserved"], [3_000, "running"]] },
	{ name: "구현-API", role: "implementer", dependsOn: [], agent: "ApiImpl", results: 2, steps: [[1_000, "reserved"], [3_000, "running"], [14_000, "submitted"], [18_000, "running"]] },
	{ name: "구현-UI", role: "implementer", dependsOn: [], agent: "UiImpl", steps: [[1_000, "reserved"], [3_000, "running"], [11_000, "quiet"], [16_000, "running"]] },
	{ name: "설계-자문", role: "architect", dependsOn: [], agent: "Advisor", steps: [[1_000, "reserved"], [4_000, "running"]] },
]);

const BEE = species([
	{ name: "탐색-구조", role: "explorer", dependsOn: [], agent: "Structure", steps: [[1_000, "reserved"], [3_000, "running"]] },
	{ name: "탐색-의존", role: "explorer", dependsOn: [], agent: "Deps", steps: [[1_000, "reserved"], [3_000, "running"], [12_000, "quiet"], [15_000, "running"]] },
	{ name: "탐색-문서", role: "explorer", dependsOn: [], agent: "Docs", steps: [[1_000, "reserved"], [3_500, "running"]] },
	{ name: "설계-자문", role: "architect", dependsOn: [], agent: "Advisor", steps: [[1_000, "reserved"], [4_000, "running"]] },
]);

const ANT = species([
	{ name: "빌드-잡", role: "quick", job: true, dependsOn: [], steps: [[1_000, "reserved"], [3_000, "running"], [12_000, "accepted"]] },
	{ name: "구현-마이그", role: "implementer", unscoped: true, dependsOn: [], agent: "Migrate", steps: [[1_000, "reserved"], [12_000, "running"]] },
	{ name: "구현-정리", role: "implementer", unscoped: true, dependsOn: [], agent: "Cleanup", steps: [[1_000, "reserved"]] },
]);

const ORCA = species([
	{ name: "구현-API", role: "implementer", dependsOn: [], agent: "ApiImpl", results: 2, steps: [[1_000, "reserved"], [3_000, "running"], [9_000, "submitted"], [10_000, "reviewing"], [22_000, "accepted"]] },
	{ name: "구현-UI", role: "implementer", dependsOn: [], agent: "UiImpl", steps: [[1_000, "reserved"], [3_000, "running"], [8_000, "submitted"], [10_000, "reviewing"], [24_000, "unmet"]] },
	{ name: "리뷰", role: "reviewer", dependsOn: ["구현-API"], agent: "Review", steps: [[1_000, "waiting"], [9_500, "running"]] },
]);

const OWL: Scenario = {
	ms: 24_000,
	rounds: [0, 12_000],
	phases: [[0, "working"], [12_000, "between-rounds"], [14_000, "working"]],
	lanes: [
		{ name: "탐색-구조", role: "explorer", dependsOn: [], agent: "Explore", results: 2, steps: [[0, "accepted"]] },
		{ name: "구현-API", role: "implementer", dependsOn: [], agent: "ApiImpl", results: 3, steps: [[0, "idle"]] },
		{ name: "구현-UI", role: "implementer", dependsOn: [], agent: "UiImpl", steps: [[0, "submitted"]] },
	],
};

/** Every species and transition in one loop; the times are where the record would change. */
const TOUR: Scenario = {
	ms: 64_000,
	rounds: [0, 33_000],
	milestones: [{ at: 0, kind: "start" }, { at: 36_000, kind: "replan" }],
	budgetWarnAt: 40_000,
	phases: [
		[0, "working"], [2_500, "workers"], [27_000, "working"], [33_000, "between-rounds"], [35_000, "working"], [37_000, "workers"],
		[46_000, "waiting-user"], [50_000, "workers"], [55_000, "stopping"],
	],
	lanes: [
		// Bee: two readers from 2.5 s.
		{ name: "탐색-구조", role: "explorer", dependsOn: [], agent: "Structure", results: 1, steps: [[1_000, "reserved"], [2_500, "running"], [16_000, "submitted"], [20_000, "reviewing"], [26_000, "accepted"]] },
		{ name: "탐색-의존", role: "explorer", dependsOn: [], agent: "Deps", results: 1, steps: [[1_000, "reserved"], [2_500, "running"], [15_000, "submitted"], [20_000, "reviewing"], [25_500, "accepted"]] },
		// Octopus from 9 s: a writer joins the readers.
		{ name: "구현-API", role: "implementer", dependsOn: [], agent: "ApiImpl", results: 2, steps: [[1_000, "reserved"], [9_000, "running"], [15_500, "submitted"], [20_000, "reviewing"], [26_500, "accepted"]] },
		// Ant from 16 s: the job runs while the others wait for their verdict.
		{ name: "빌드-잡", role: "quick", job: true, dependsOn: [], steps: [[1_000, "reserved"], [16_000, "running"], [20_000, "accepted"]] },
		// Orca from 20 s: the reviews; one lane is refused at 23 s (a blocked act).
		{ name: "설계-검토", role: "architect", dependsOn: [], agent: "Design", steps: [[1_000, "reserved"], [9_500, "running"], [14_000, "idle"], [23_000, "blocked"], [30_000, "excluded"]] },
		// After the replan at 36 s: a new writer and reader, octopus again; then a wait for the user and the finale.
		{ name: "구현-UI", role: "implementer", dependsOn: [], agent: "UiImpl", results: 1, steps: [[36_000, "reserved"], [38_000, "running"], [52_000, "submitted"], [53_000, "accepted"]] },
		{ name: "탐색-테스트", role: "explorer", dependsOn: [], agent: "Tests", results: 1, steps: [[36_000, "reserved"], [38_500, "running"], [51_000, "submitted"], [53_500, "accepted"]] },
	],
};

/** One full handoff after another; the comments give the second each species takes the stage. */
const HANDOFFS: Scenario = {
	ms: 44_000,
	rounds: [0],
	phases: [[0, "working"], [2_000, "workers"], [33_000, "working"], [38_000, "workers"]],
	lanes: [
		// Bee from the end of the gathering: readers only; at 33 s they submit (owl) and at 38 s they are sent back to read (bee again).
		{ name: "탐색-구조", role: "explorer", dependsOn: [], agent: "Structure", steps: [[1_000, "reserved"], [2_000, "running"], [33_000, "submitted"], [38_000, "running"]] },
		{ name: "탐색-의존", role: "explorer", dependsOn: [], agent: "Deps", steps: [[1_000, "reserved"], [2_000, "running"], [33_000, "submitted"], [38_000, "running"]] },
		// Octopus from 9 s: a writer joins the readers.
		{ name: "구현-API", role: "implementer", dependsOn: [], agent: "ApiImpl", steps: [[1_000, "reserved"], [9_000, "running"], [33_000, "submitted"]] },
		// Ant from 15 s: the job runs.
		{ name: "빌드-잡", role: "quick", job: true, dependsOn: [], steps: [[1_000, "reserved"], [15_000, "running"], [21_000, "accepted"]] },
		// Orca from 21 s: the reviewer runs; octopus again from 27 s when it is done.
		{ name: "리뷰", role: "reviewer", dependsOn: [], agent: "Review", steps: [[1_000, "reserved"], [21_000, "running"], [27_000, "idle"]] },
	],
};

/**
 * The ENNP challenge: a 5h58m run (`docs/history.md`) rebuilt from its shape, not its private transcript. Fourteen lanes
 * share the prefix `ennp-vlm/`, so every narrow graph has to keep a distinctive tail; three are real jobs, five read,
 * one was stopped from the hub, one was steered from it, and its results are partially met. The view attached ten
 * minutes in, so the first stretch is the record's history, not what it watched. Action states (blocked, refused, an
 * unmet retry, a dependency wait) stay until the stopping phase, and a retained acceptance is kept outside the target.
 *
 * Points for visual acceptance: 12m is sparse (two lanes, one accepted reader and one reading), 100m dense (twelve
 * lanes, orca), 330m overflow (fourteen lanes, four action states, three actors plus the swarm in T2/T3) and 355m
 * stopping. The run loops at 358m.
 */
const ENNP: Scenario = {
	ms: 21_480_000,
	rounds: [0, 7_800_000, 18_000_000],
	milestones: [{ at: 0, kind: "start" }, { at: 18_000_000, kind: "replan" }],
	budgetWarnAt: 16_800_000,
	observedFrom: 600_000,
	phases: [
		[0, "working"], [3_000, "workers"], [6_000_000, "verifying"], [7_200_000, "waiting-user"],
		[7_800_000, "workers"], [15_000_000, "verifying"], [17_400_000, "between-rounds"],
		[18_000_000, "working"], [18_300_000, "workers"], [20_400_000, "verifying"], [21_000_000, "stopping"],
	],
	lanes: [
		// The first wave: two readers. The parse reader finishes before the view attaches at 10m; the review reader is
		// still going at the sparse point and is accepted only at the end of the first verification.
		scriptedLane("ennp-vlm/parse-svg", "explorer", [
			[180_000, "reserved"], [240_000, "running"], [360_000, "submitted"], [420_000, "reviewing"], [480_000, "accepted"],
		], {
			agent: "parse-svg", results: 2,
			pieces: [{ id: "parse-a", state: "accepted" }, { id: "parse-b", state: "accepted" }],
			judgedAt: [{ at: 480_000, kind: "accept", resultId: "parse-b" }],
		}),
		scriptedLane("ennp-vlm/spec-review", "architect", [
			[180_000, "reserved"], [300_000, "running"], [4_500_000, "submitted"], [5_700_000, "reviewing"], [6_600_000, "accepted"],
		], {
			agent: "spec-review", results: 2,
			judgedAt: [{ at: 6_600_000, kind: "accept", resultId: "spec-b" }],
		}),
		// The second wave: readers, a job pair and the writers that make the middle dense.
		scriptedLane("ennp-vlm/tokenizer", "explorer", [
			[1_500_000, "reserved"], [1_620_000, "running"], [4_800_000, "quiet"], [8_400_000, "running"],
			[15_600_000, "submitted"], [16_500_000, "reviewing"], [19_200_000, "accepted"],
		], { agent: "tokenizer", judgedAt: [{ at: 19_200_000, kind: "accept", resultId: "tokenizer" }] }),
		scriptedLane("ennp-vlm/memory-trace", "explorer", [
			[1_500_000, "reserved"], [1_800_000, "running"], [3_900_000, "submitted"], [6_000_000, "reviewing"], [7_200_000, "blocked"],
		], { agent: "memory-trace", judgedAt: [{ at: 7_200_000, kind: "blocked", resultId: "trace" }] }),
		scriptedLane("ennp-vlm/render-braille", "implementer", [
			[1_800_000, "reserved"], [2_100_000, "running"], [3_600_000, "quiet"], [5_400_000, "running"],
			[7_500_000, "submitted"], [8_100_000, "reviewing"], [12_000_000, "idle"],
		], { agent: "render-braille", stoppedAt: [12_000_000] }),
		scriptedLane("ennp-vlm/render-pixels", "implementer", [
			[1_800_000, "reserved"], [2_100_000, "running"], [7_800_000, "submitted"], [8_400_000, "reviewing"],
			[19_200_000, "unmet"], [21_000_000, "running"],
		], { agent: "render-pixels", steeredAt: [10_800_000], judgedAt: [{ at: 19_200_000, kind: "unmet", resultId: "pixels" }] }),
		scriptedLane("ennp-vlm/bench-ttft", "quick", [
			[2_400_000, "reserved"], [2_700_000, "running"], [6_000_000, "accepted"],
		], { agent: "bench-ttft", job: true, judgedAt: [{ at: 6_000_000, kind: "accept", resultId: "ttft" }] }),
		scriptedLane("ennp-vlm/bench-tps", "quick", [
			[2_400_000, "reserved"], [3_000_000, "running"], [7_200_000, "accepted"],
		], { agent: "bench-tps", job: true, results: 2, judgedAt: [{ at: 7_200_000, kind: "accept", resultId: "tps-b" }] }),
		// Partial results: two of three met while the lane still runs; three by its acceptance.
		scriptedLane("ennp-vlm/vlm-probe", "implementer", [
			[2_700_000, "reserved"], [3_000_000, "running"], [5_400_000, "quiet"], [7_200_000, "running"],
			[15_000_000, "submitted"], [15_900_000, "reviewing"], [19_800_000, "accepted"],
		], { agent: "vlm-probe", results: 3, judgedAt: [{ at: 19_800_000, kind: "accept", resultId: "probe-c" }] }),
		// The dependency wait that outlives the replan; its prerequisite is the probe above.
		scriptedLane("ennp-vlm/eval-holdout", "reviewer", [
			[2_700_000, "waiting"], [20_700_000, "running"], [21_300_000, "submitted"],
		], { agent: "eval-holdout", dependsOn: ["ennp-vlm/vlm-probe"], waitingOn: ["ennp-vlm/vlm-probe"], results: 2 }),
		// Kept outside the target: accepted, but never integrated, so the graph says 보존 and the stage draws no merge.
		scriptedLane("ennp-vlm/ledger-audit", "reviewer", [
			[3_600_000, "reserved"], [3_900_000, "running"], [12_000_000, "submitted"], [12_600_000, "reviewing"], [17_400_000, "accepted"],
		], { agent: "ledger-audit", retained: true, judgedAt: [{ at: 17_400_000, kind: "accept", resultId: "audit" }] }),
		scriptedLane("ennp-vlm/docs-note", "quick", [
			[3_600_000, "reserved"], [3_900_000, "running"], [5_400_000, "refused"],
		], { agent: "docs-note" }),
		// The replan at 5h adds the release gate and a last reader; the stopping phase finds the gate accepted.
		scriptedLane("ennp-vlm/release-gate", "quick", [
			[18_000_000, "reserved"], [18_300_000, "running"], [21_000_000, "accepted"],
		], { agent: "release-gate", job: true, results: 3 }),
		scriptedLane("ennp-vlm/nightly-eval", "explorer", [
			[18_000_000, "reserved"], [18_600_000, "running"], [20_400_000, "quiet"],
		], { agent: "nightly-eval" }),
	],
};

const SCRIPTS: Record<ScenarioName, Scenario> = {
	full: FULL, happy: HAPPY, crowd: CROWD, octopus: OCTOPUS, bee: BEE, ant: ANT, orca: ORCA, owl: OWL, tour: TOUR,
	handoffs: HANDOFFS, ennp: ENNP,
};

/** Length in ms of one loop of a scenario. */
export function scenarioMs(name: ScenarioName = "full"): number {
	return SCRIPTS[name].ms;
}

function cutSpans(steps: readonly Step[], now: number): LaneSpan[] {
	const spans: LaneSpan[] = [];
	steps.forEach(([from, state], i) => {
		if (from > now) return;
		const end = steps[i + 1]?.[0];
		spans.push(end !== undefined && end <= now ? { from, to: end, state } : { from, state });
	});
	return spans;
}

function activityOf(state: LaneState, seed: number, now: number): number | undefined {
	if (state === "running") return 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(now / 1_700 + seed * 2.1));
	if (state === "quiet") return 0.05;
	return undefined;
}

export function snapshotAt(t: number, name: ScenarioName = "full"): LaneSnapshot {
	const script = SCRIPTS[name];
	const now = Math.floor(((t % script.ms) + script.ms) % script.ms);
	const phases: PhaseSpan[] = [];
	script.phases.forEach(([from, phase], i) => {
		if (from > now) return;
		const end = script.phases[i + 1]?.[0];
		phases.push(end !== undefined && end <= now ? { from, to: end, phase } : { from, phase });
	});
	const lanes: LaneTrack[] = [];
	script.lanes.forEach((laneScript, i) => {
		const spans = cutSpans(laneScript.steps, now);
		const current = spans[spans.length - 1];
		if (current === undefined) return;
		const track: LaneTrack = {
			name: laneScript.name,
			label: ROLE_WORD[laneScript.role],
			dependsOn: laneScript.dependsOn,
			spans,
			slot: i,
			intent: laneScript.job ? "job" : ROLE_INTENT[laneScript.role],
		};
		if (laneScript.job) track.job = true;
		if (laneScript.unscoped) track.unscoped = true;
		if (laneScript.agent !== undefined) track.agent = laneScript.agent;
		if (laneScript.pieces !== undefined) track.pieces = laneScript.pieces;
		if (laneScript.retained && current.state === "accepted") track.retained = true;
		if (laneScript.startedAt !== undefined && laneScript.startedAt <= now) track.startedAt = laneScript.startedAt;
		if (laneScript.waitingOn !== undefined && current.state === "waiting") track.waitingOn = laneScript.waitingOn;
		if (laneScript.steeredAt !== undefined) {
			const moments = laneScript.steeredAt.filter((at) => at <= now);
			if (moments.length > 0) track.steeredAt = moments;
		}
		if (laneScript.stoppedAt !== undefined) {
			const moments = laneScript.stoppedAt.filter((at) => at <= now);
			if (moments.length > 0) track.stoppedAt = moments;
		}
		if (laneScript.judgedAt !== undefined) {
			const moments = laneScript.judgedAt.filter((judgment) => judgment.at <= now);
			if (moments.length > 0) track.judgedAt = moments;
		}
		const activity = activityOf(current.state, i, now);
		if (activity !== undefined) track.activity = activity;
		const total = laneScript.pieces?.length ?? laneScript.results;
		if (total !== undefined && total > 1) {
			const met = laneScript.pieces === undefined
				? (current.state === "accepted" ? total : total - 1)
				: laneScript.pieces.filter((piece) => piece.state === "accepted" && piece.excluded !== true).length;
			track.progress = { met, total };
		}
		lanes.push(track);
	});
	const inScope = lanes.filter((lane) => lane.spans[lane.spans.length - 1]!.state !== "excluded");
	const latestPhase = phases[phases.length - 1];
	return {
		now,
		phases,
		rounds: script.rounds.filter((offset) => offset <= now),
		lanes,
		complete: inScope.length > 0 && inScope.every((lane) => lane.spans[lane.spans.length - 1]!.state === "accepted"),
		milestones: (script.milestones ?? [{ at: 0, kind: "start" }]).filter((milestone) => milestone.at <= now),
		...(script.budgetWarnAt !== undefined && script.budgetWarnAt <= now ? { budgetWarnAt: script.budgetWarnAt } : {}),
		...(script.observedFrom !== undefined && script.observedFrom > 0 && script.observedFrom <= now ? { observedFrom: script.observedFrom } : {}),
		// A scripted run has no durable final record; its stopping phase start is the close the picture may play.
		...(latestPhase?.phase === "stopping" ? { closedAt: latestPhase.from } : {}),
	};
}
