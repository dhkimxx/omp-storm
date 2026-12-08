import { describe, expect, test } from "bun:test";
import {
	buildRoundMessage,
	causeSentence,
	decideTurn,
	gateCounts,
	nextRemedy,
	REVIEW_ASK_MAX,
	reviewDue,
	reviewGate,
	turnProgressed,
	ZERO_BASELINE,
	type CoverageResult,
	type Gate,
	type TurnBaseline,
} from "../src/runtime/rounds.ts";
import type { AgentEntry, StormConfig } from "../src/types.ts";
import { agentEntry, teamOf } from "./fixtures.ts";

const TEAM: StormConfig = teamOf({ implementer: "a/i", reviewer: "a/r" });
const NO_REVIEWER: StormConfig = teamOf({ implementer: "a/i", reviewer: "a/r" }, { disabledRoles: ["reviewer"] });

type Unverified = Extract<Gate, { state: "unverified" }>;
type Now = { edits: number; ledger?: string; counts: { changes: number; reviews: number; requests: number } };

/** An unverified gate; the turn rules read only its cause, by, unread, result and witness. */
const gate = (over: Partial<Unverified> = {}): Unverified => ({ state: "unverified", cause: "no-review", changes: 1, reviews: 0, requests: 0, ...over });

const baseline = (over: Partial<TurnBaseline> = {}): TurnBaseline => ({ ...ZERO_BASELINE, ...over });

const now = (over: Partial<{ edits: number; ledger: string; changes: number; reviews: number; requests: number }> = {}): Now => ({
	edits: over.edits ?? 0,
	...(over.ledger === undefined ? {} : { ledger: over.ledger }),
	counts: { changes: over.changes ?? 0, reviews: over.reviews ?? 0, requests: over.requests ?? 0 },
});

const decide = (over: Partial<Parameters<typeof decideTurn>[0]> = {}) =>
	decideTurn({ gate: gate(), turns: 1, overBudget: false, elapsedMs: 0, since: baseline(), now: now(), ...over });

/** A gate whose only open row the user set aside; its witness is the one the baseline recorded. */
const setAsideGate = (): Unverified =>
	gate({ cause: "results", result: "r1", resultState: "unmet", resultRemedy: "set-aside", resultProgress: "r1|unmet|set-aside||" });

const row = (over: Partial<CoverageResult> = {}): CoverageResult => ({ id: "r1", lane: "work", state: "unmet", ...over });

const reviewerAgent = (reviews: number, requests = 1): AgentEntry =>
	agentEntry({
		id: "Rev",
		name: "storm-reviewer",
		role: "reviewer",
		requests,
		changes: 0,
		review: { reviews, passed: reviews, failed: 0, findings: [0, 0, 0, 0] },
	});

describe("turnProgressed", () => {
	test("a first turn that only built the plan moved nothing", () => {
		const g = gate({ cause: "results", result: "r1", resultState: "pending", resultRemedy: "work", resultProgress: "r1|pending|work||" });
		const since = baseline({ ledger: "" });
		const turn = now({ ledger: "" });
		expect(turnProgressed(g, since, turn)).toBe(false);
		expect(decide({ gate: g, since, now: turn })).toEqual({ action: "wait", gate: g, cause: "stalled" });
	});

	test("worker changes, review verdicts, director edits and non-result requests each make progress", () => {
		expect(decide({ gate: gate({ changes: 1 }), now: now({ changes: 1 }) })).toEqual({ action: "continue", gate: gate({ changes: 1 }), round: 2 });
		expect(decide({ gate: gate({ reviews: 1 }), now: now({ reviews: 1 }) })).toEqual({ action: "continue", gate: gate({ reviews: 1 }), round: 2 });
		expect(decide({ gate: gate({ cause: "lanes", lane: "build" }), now: now({ edits: 1 }) })).toEqual({
			action: "continue",
			gate: gate({ cause: "lanes", lane: "build" }),
			round: 2,
		});
		// A request count extends an ordinary cause, never a contracted result: a new repair must change the row.
		expect(decide({ now: now({ requests: 1 }) })).toEqual({ action: "continue", gate: gate(), round: 2 });
		const results = gate({ cause: "results", result: "r1", resultState: "unmet", resultRemedy: "work", resultProgress: "r1|unmet|work||" });
		const since = baseline({ result: "r1|unmet|work||", ledger: "" });
		expect(turnProgressed(results, since, now({ requests: 1, ledger: "" }))).toBe(false);
		expect(decide({ gate: results, since, now: now({ requests: 1, ledger: "" }) })).toEqual({ action: "wait", gate: results, cause: "stalled" });
	});

	test("any row changing state or a lane finishing is progress even when the named witness holds", () => {
		// Two answer lanes: only one was submitted. The change count is 0 and the named row's witness is unchanged.
		const g = gate({ cause: "results", result: "r2", resultState: "unmet", resultRemedy: "work", resultProgress: "r2|unmet|work||" });
		const since = baseline({ result: "r2|unmet|work||", ledger: "r1:accepted" });
		const progressed = now({ ledger: "r1:reviewable,r2:unmet" });
		expect(turnProgressed(g, since, progressed)).toBe(true);
		expect(decide({ gate: g, since, now: progressed })).toEqual({ action: "continue", gate: g, round: 2 });
		// An attempt id alone is not in the mark: the same rows in the same states moved nothing.
		const attemptOnly = gate({ ...g, resultAttempt: "job:B0:B0" });
		expect(turnProgressed(attemptOnly, since, now({ ledger: "r1:accepted" }))).toBe(false);
	});

	test("the named witness must change and both sides must exist", () => {
		const g = gate({ cause: "results", result: "r1", resultState: "unmet", resultRemedy: "work", resultProgress: "r1|unmet|work||v2" });
		expect(turnProgressed(g, baseline({ result: "r1|unmet|work||v1", ledger: "" }), now({ ledger: "" }))).toBe(true);
		// A witness first seen is not progress.
		expect(turnProgressed(g, baseline({ ledger: "" }), now({ ledger: "" }))).toBe(false);
	});

	test("an outside writer moving the tree again is never progress, whatever the counts say", () => {
		const repeat = gate({ cause: "stale-review", by: "tree", reviews: 4 });
		const since = baseline({ tree: true, reviews: 0, ledger: "" });
		expect(turnProgressed(repeat, since, now({ reviews: 4, ledger: "r1:accepted" }))).toBe(false);
		expect(decide({ gate: repeat, since, now: now({ reviews: 4, ledger: "r1:accepted" }) })).toEqual({ action: "wait", gate: repeat, cause: "stalled" });
		// The user's own adjustment is a new external fact and outranks the tree-repeat guard.
		expect(turnProgressed(repeat, since, now(), { adjusted: true })).toBe(true);
	});

	test("a tree change with the same numbers, marks and witness moved nothing Storm owns", () => {
		const g = gate({ cause: "lanes", lane: "build", changes: 0, reviews: 0, requests: 0 });
		expect(turnProgressed(g, baseline({ ledger: "" }), now({ ledger: "" }))).toBe(false);
		expect(decide({ gate: g, since: baseline({ ledger: "" }), now: now({ ledger: "" }) })).toEqual({ action: "wait", gate: g, cause: "stalled" });
	});
});

describe("decideTurn ends", () => {
	test("limits and budget win over any progress", () => {
		expect(decide({ turns: 3, maxRounds: 3, now: now({ changes: 9 }) })).toEqual({ action: "end", reason: "round-limit" });
		expect(decide({ minutes: 1, elapsedMs: 60_000, now: now({ changes: 9 }) })).toEqual({ action: "end", reason: "time-limit" });
		expect(decide({ overBudget: true, now: now({ changes: 9 }) })).toEqual({ action: "end", reason: "budget" });
	});

	test("a passed gate ends verified, or without declared results when every row is excluded", () => {
		expect(decide({ gate: { state: "passed" } })).toEqual({ action: "end", reason: "verified" });
		expect(decide({ gate: { state: "passed" }, allExcluded: true })).toEqual({ action: "end", reason: "no-declared-results" });
		expect(decide({ gate: { state: "passed" }, noDeclaredResults: true })).toEqual({ action: "end", reason: "no-declared-results" });
	});

	test("a gate with nothing to verify ends as its own reason", () => {
		expect(decide({ gate: { state: "none", why: "quick-only" } })).toEqual({ action: "end", reason: "unreviewed" });
		expect(decide({ gate: { state: "none", why: "no-changes" } })).toEqual({ action: "end", reason: "no-changes" });
		expect(decide({ gate: { state: "none", why: "no-reviewer" } })).toEqual({ action: "end", reason: "no-reviewer" });
	});

	test("the end order is the gate, then the budget, then the round limit, then the time limit", () => {
		expect(decide({ gate: { state: "passed" }, overBudget: true, turns: 4, maxRounds: 4 })).toEqual({ action: "end", reason: "verified" });
		expect(decide({ gate: { state: "none", why: "no-changes" }, overBudget: true })).toEqual({ action: "end", reason: "no-changes" });
		expect(decide({ overBudget: true, turns: 4, maxRounds: 4, minutes: 1, elapsedMs: 60_000 })).toEqual({ action: "end", reason: "budget" });
		expect(decide({ turns: 4, maxRounds: 4, minutes: 1, elapsedMs: 60_000 })).toEqual({ action: "end", reason: "round-limit" });
		// A reached limit is reported before the blocker's wait.
		const blocked = gate({ cause: "results", result: "r1", resultState: "unmet", resultRemedy: "blocked", resultProgress: "r1|unmet|blocked||" });
		expect(decide({ gate: blocked, turns: 4, maxRounds: 4 })).toEqual({ action: "end", reason: "round-limit" });
	});

	test("worker-only changes with nothing declared end as no-declared-results unless the shared tree moved", () => {
		const workerOnly = gate({ cause: "no-review" });
		expect(decide({ gate: workerOnly, noDeclaredResults: true })).toEqual({ action: "end", reason: "no-declared-results" });
		expect(decide({ gate: workerOnly, noDeclaredResults: true, parentChanged: true, since: baseline({ ledger: "" }), now: now({ ledger: "" }) })).toEqual({
			action: "wait",
			gate: workerOnly,
			cause: "stalled",
		});
	});

	test("no input makes the turn rules end as no-progress", () => {
		const quiet = baseline({ ledger: "" });
		const cases = [
			decide({ gate: gate({ changes: 0 }), since: quiet, now: now({ ledger: "" }) }),
			decide({ gate: gate({ cause: "results", result: "r1", resultState: "unmet", resultRemedy: "blocked", resultProgress: "r1|unmet|blocked||" }) }),
			decide({ gate: setAsideGate(), since: baseline({ result: "r1|unmet|set-aside||", ledger: "" }), now: now({ ledger: "", changes: 2 }) }),
			decide({ turns: 5, maxRounds: 5 }),
		];
		for (const decision of cases) expect(decision.action === "end" ? decision.reason : decision.action).not.toBe("no-progress");
	});
});

describe("decideTurn waits", () => {
	test("a hard blocked row waits whatever else the turn did", () => {
		const blocked = gate({ cause: "results", result: "r1", resultState: "unmet", resultRemedy: "blocked", resultProgress: "r1|unmet|blocked||" });
		expect(decide({ gate: blocked, now: now({ changes: 9, edits: 2, ledger: "r1:unmet" }) })).toEqual({ action: "wait", gate: blocked, cause: "blocked" });
	});

	test("only set-aside rows being open waits even when the turn made progress", () => {
		const aside = setAsideGate();
		expect(decide({ gate: aside, since: baseline({ result: "r1|unmet|set-aside||" }), now: now({ changes: 2, edits: 1 }) })).toEqual({
			action: "wait",
			gate: aside,
			cause: "stalled",
		});
	});

	test("an adjustment makes progress without moving any count, and judging twice gives the same answer", () => {
		const input = {
			gate: gate({ changes: 0 }),
			turns: 2,
			overBudget: false,
			elapsedMs: 0,
			minutes: undefined,
			adjusted: true,
			since: baseline({ ledger: "" }),
			now: now({ ledger: "" }),
		};
		const before = structuredClone(input);
		const first = decideTurn(input);
		expect(first).toEqual({ action: "continue", gate: input.gate, round: 3 });
		expect(decideTurn(input)).toEqual(first);
		// The decision never clears the flag or moves the baseline: the same input stays the same answer.
		expect(input).toEqual(before);
	});
});

describe("reviewDue and review rounds", () => {
	const quiet = (): { since: TurnBaseline; now: Now } => ({ since: baseline({ ledger: "", from: "round" }), now: now({ ledger: "" }) });

	test("a review cause on a readable tree with a usable reviewer is due", () => {
		for (const cause of ["no-review", "stale-review", "unbound", "no-proof"] as const) {
			expect(reviewDue(gate({ cause }), baseline(), true)).toBe(true);
		}
	});

	test("nothing else is due: no reviewer, an unreadable tree, a fixable finding or a failed check", () => {
		for (const cause of ["incorrect", "p0", "coverage", "lanes"] as const) {
			expect(reviewDue(gate({ cause }), baseline(), true)).toBe(false);
		}
		expect(reviewDue(gate({ cause: "no-review" }), baseline(), false)).toBe(false);
		expect(reviewDue(gate({ cause: "no-proof", unread: true }), baseline(), true)).toBe(false);
		expect(reviewDue({ state: "passed" }, baseline(), true)).toBe(false);
		expect(reviewDue({ state: "none", why: "no-changes" }, baseline(), true)).toBe(false);
		// A tree-only repeat is not a new review.
		expect(reviewDue(gate({ cause: "stale-review", by: "tree" }), baseline({ tree: true }), true)).toBe(false);
	});

	test("a results gate is review-only exactly when its remedy is review", () => {
		const review = gate({ cause: "results", result: "r1", resultState: "reviewable", resultRemedy: "review", resultProgress: "r1|reviewable|review||" });
		expect(reviewDue(review, baseline(), true)).toBe(true);
		expect(reviewDue(gate({ cause: "results", result: "r1", resultRemedy: "work" }), baseline(), true)).toBe(false);
	});

	test("a quiet turn is asked to review, then capped at REVIEW_ASK_MAX", () => {
		const g = gate({ cause: "no-proof", changes: 0, reviews: 0, requests: 0 });
		const { since, now: turn } = quiet();
		expect(decide({ gate: g, since, now: turn, reviewerUsable: true, reviewAsks: 0 })).toEqual({ action: "continue", gate: g, round: 2, review: true });
		expect(decide({ gate: g, since, now: turn, reviewerUsable: true, reviewAsks: REVIEW_ASK_MAX - 1 })).toEqual({
			action: "continue",
			gate: g,
			round: 2,
			review: true,
		});
		expect(decide({ gate: g, since, now: turn, reviewerUsable: true, reviewAsks: REVIEW_ASK_MAX })).toEqual({ action: "wait", gate: g, cause: "stalled" });
	});

	test("no requeue without a usable reviewer, after a wait, or when the round limit is already reached", () => {
		const g = gate({ cause: "no-proof", changes: 0, reviews: 0, requests: 0 });
		const { since, now: turn } = quiet();
		expect(decide({ gate: g, since, now: turn, reviewAsks: 0 })).toEqual({ action: "wait", gate: g, cause: "stalled" });
		expect(decide({ gate: g, since: { ...since, from: "wait" }, now: turn, reviewerUsable: true, reviewAsks: 0 })).toEqual({
			action: "wait",
			gate: g,
			cause: "stalled",
		});
		expect(decide({ gate: g, since, now: turn, reviewerUsable: true, reviewAsks: 0, turns: 2, maxRounds: 2 })).toEqual({ action: "end", reason: "round-limit" });
	});

	test("progress on a review-only gate still marks the round as a review round", () => {
		const g = gate({ cause: "no-proof", changes: 0 });
		const since = baseline({ ledger: "" });
		expect(decide({ gate: g, since, now: now({ edits: 1, ledger: "" }), reviewerUsable: true })).toEqual({
			action: "continue",
			gate: g,
			round: 2,
			review: true,
		});
	});

	test("a director edit after a wait continues, and a review-only state becomes a review round", () => {
		const g = gate({ cause: "no-review", changes: 0 });
		const since = baseline({ from: "wait", ledger: "r1:accepted" });
		const turn = now({ edits: 1, ledger: "r1:accepted" });
		expect(decide({ gate: g, since, now: turn })).toEqual({ action: "continue", gate: g, round: 2 });
		expect(decide({ gate: g, since, now: turn, reviewerUsable: true })).toEqual({ action: "continue", gate: g, round: 2, review: true });
		// A wait return with nothing moved does not restart the review work.
		expect(decide({ gate: g, since, now: now({ ledger: "r1:accepted" }), reviewerUsable: true, reviewAsks: 0 })).toEqual({
			action: "wait",
			gate: g,
			cause: "stalled",
		});
	});
});

describe("gateCounts", () => {
	test("it counts the same ledger numbers the gate does", () => {
		const writer = agentEntry({ changes: 2, requests: 3 });
		const reviewer = reviewerAgent(3, 2);
		expect(gateCounts([writer, reviewer], TEAM)).toEqual({ changes: 2, reviews: 3, requests: 5 });
		expect(gateCounts([writer, reviewer], NO_REVIEWER)).toEqual({ changes: 2, reviews: 0, requests: 5 });
		expect(reviewGate([writer, reviewer], TEAM)).toMatchObject({ state: "unverified", changes: 2, reviews: 3, requests: 5 });
	});

	test("a results gate that zeroes its counts still reports the real ledger numbers, and that alone is no progress", () => {
		const reviewer = reviewerAgent(3, 2);
		const g = reviewGate([reviewer], TEAM, undefined, { lanes: [], reviewer: true, results: [row()] });
		if (g.state !== "unverified") throw new Error("expected an unverified gate");
		// The gate replaced a no-changes gate: its own counts are zeroed, but a wait-return baseline keeps the real ones.
		expect(g.changes).toBe(0);
		expect(g.reviews).toBe(0);
		const counts = gateCounts([reviewer], TEAM);
		expect(counts).toEqual({ changes: 0, reviews: 3, requests: 2 });
		const since = baseline({
			reviews: counts.reviews,
			requests: counts.requests,
			ledger: "",
			...(g.resultProgress === undefined ? {} : { result: g.resultProgress }),
		});
		const turn: Now = { edits: 0, ledger: "", counts };
		expect(turnProgressed(g, since, turn)).toBe(false);
		// The turn only re-planned: waiting is right even though the gate's numbers are zero.
		expect(decide({ gate: g, since, now: turn })).toEqual({ action: "wait", gate: g, cause: "stalled" });
	});
});

describe("set-aside rows", () => {
	test("the mark turns a row's ordinary action into set-aside, but never hides a blocker", () => {
		expect(nextRemedy(row({ setAside: true }))).toBe("set-aside");
		expect(nextRemedy(row({ setAside: true, state: "reviewable" }), true)).toBe("set-aside");
		expect(nextRemedy(row({ setAside: true, remedy: "blocked", unblock: "login" }))).toBe("blocked");
		expect(nextRemedy(row({ setAside: true, state: "reviewable" }), false)).toBe("blocked");
		// Without the mark nothing changes.
		expect(nextRemedy(row())).toBe("work");
		expect(nextRemedy(row({ state: "reviewable" }), true)).toBe("review");
	});

	test("an open row the user did not set aside is named first; only set-aside rows make the gate wait", () => {
		const both = reviewGate([], TEAM, undefined, { lanes: [], reviewer: true, results: [row({ id: "aside", setAside: true }), row({ id: "normal" })] });
		expect(both).toMatchObject({ state: "unverified", cause: "results", result: "normal", resultRemedy: "work" });
		const onlyAside = reviewGate([], TEAM, undefined, { lanes: [], reviewer: true, results: [row({ id: "aside", setAside: true })] });
		expect(onlyAside).toMatchObject({ state: "unverified", cause: "results", result: "aside", resultRemedy: "set-aside" });
		if (onlyAside.state !== "unverified") throw new Error("expected an unverified gate");
		expect(
			decide({
				gate: onlyAside,
				since: baseline({ ledger: "", ...(onlyAside.resultProgress === undefined ? {} : { result: onlyAside.resultProgress }) }),
				now: now({ edits: 1 }),
			}),
		).toEqual({
			action: "wait",
			gate: onlyAside,
			cause: "stalled",
		});
	});

	test("a blocked row keeps the blocked wait even when it was set aside", () => {
		const g = reviewGate([], TEAM, undefined, {
			lanes: [],
			reviewer: true,
			results: [row({ id: "aside", setAside: true, remedy: "blocked", unblock: "provider login" })],
		});
		if (g.state !== "unverified") throw new Error("expected an unverified gate");
		expect(g.resultRemedy).toBe("blocked");
		expect(decide({ gate: g })).toEqual({ action: "wait", gate: g, cause: "blocked" });
	});
});

describe("start baseline", () => {
	test("an inherited accepted row is in the baseline, so an idle first turn is not progress", () => {
		const g = gate({ cause: "coverage", evidence: "missing", changes: 0, reviews: 0, requests: 0 });
		const since = baseline({ ledger: "r1:accepted" });
		const turn = now({ ledger: "r1:accepted" });
		expect(turnProgressed(g, since, turn)).toBe(false);
		expect(decide({ gate: g, since, now: turn })).toEqual({ action: "wait", gate: g, cause: "stalled" });
	});
});

describe("buildRoundMessage additions", () => {
	const base = { runId: "run-1", round: 2, gate: gate({ cause: "lanes", lane: "build" }), reviewer: "storm-reviewer" };

	test("without the new inputs the message is the old one", () => {
		const text = buildRoundMessage(base);
		expect(text).toContain("The run plan still has an unfinished lane.");
		expect(text).toContain("Unfinished lane: `build`.");
		expect(text).not.toContain("Official results:");
		expect(text).not.toContain("Set aside until the user asks");
		expect(text).not.toContain("Review is the next step");
	});

	test("the official line goes right after the cause line and before the details", () => {
		const official = "Official results: accepted 1/2 · awaiting review 1 · unmet 0 · blocked 0 · not started 0";
		const text = buildRoundMessage({ ...base, official });
		const lines = text.split("\n");
		const cause = lines.findIndex(line => line.includes("Storm checked the run"));
		expect(lines[cause + 1]).toBe(official);
		expect(lines.findIndex(line => line.includes("Unfinished lane:"))).toBeGreaterThan(cause + 1);
	});

	test("a review round carries the reviewer task, the attach note and Storm's brief, never 'the only step left'", () => {
		const brief = "[storm:review] Review task from Storm for run run-1 (not a verdict). Judge the exact current work tree.";
		const text = buildRoundMessage({ ...base, review: { reviewer: "storm-reviewer", brief } });
		expect(text).toContain("Review is the next step, and Storm drives it. Do not report to the user first.");
		expect(text).toContain('Send one task to `storm-reviewer` now: task({ agent: "storm-reviewer", task: "Review the current tree for this run." })');
		expect(text).toContain("Storm attaches the review task below to that call; you do not need to restate it.");
		expect(text).toContain(brief);
		expect(text.indexOf(brief)).toBeGreaterThan(text.indexOf("Storm attaches the review task below"));
		expect(text).not.toContain("the only step left");
		// The ordinary cause instruction is replaced, not added.
		expect(text).not.toContain("The lane's own role completes it");
	});

	test("a review round with scoped answer batches uses the existing batch instruction", () => {
		const text = buildRoundMessage({ ...base, review: { reviewer: "storm-reviewer", batches: { answers: 2, batches: 2, slots: 1 } } });
		expect(text).toContain("Review is the next step, and Storm drives it.");
		expect(text).toContain("Storm holds 2 reviewable submissions waiting for review in 2 batches.");
		expect(text).toContain("Run at most 1 at once");
	});

	test("the set-aside line names at most three rows and counts the rest", () => {
		const text = buildRoundMessage({ ...base, setAside: ["r1", "r2", "r3", "r4", "r5"] });
		expect(text).toContain("Set aside until the user asks: r1, r2, r3 (+2). Do not restart them.");
		expect(text.indexOf("Set aside until the user asks")).toBeGreaterThan(text.indexOf("Storm checked the run"));
		expect(text.indexOf("Set aside until the user asks")).toBeLessThan(text.indexOf("Unfinished lane:"));
	});

	test("causeSentence names each cause the message explains", () => {
		expect(causeSentence(gate({ cause: "no-review" }))).toBe("Files changed during the run and no review verdict was given.");
		expect(causeSentence(gate({ cause: "p0" }))).toBe("A P0 finding from a review is still unresolved.");
		expect(causeSentence(gate({ cause: "results" }))).toBe("A declared required result is still open.");
		expect(buildRoundMessage(base)).toContain(causeSentence(base.gate));
	});
});
