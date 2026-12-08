import { describe, expect, test } from "bun:test";
import {
	buildStormFacts,
	closeoutBriefing,
	FACTS_MAX_BYTES,
	factsDigest,
	findFacts,
	findStormRound,
	openingBriefing,
	officialLine,
} from "../src/runtime/briefing.ts";
import { closeoutBrief } from "../src/runtime/closeout.ts";
import type { Gate } from "../src/runtime/rounds.ts";
import type { RunRecord, RunResult } from "../src/types.ts";
import { runRecord } from "./fixtures.ts";

type Unverified = Extract<Gate, { state: "unverified" }>;
const gate = (over: Partial<Unverified> = {}): Unverified => ({ state: "unverified", cause: "no-review", changes: 1, reviews: 0, requests: 0, ...over });
const result = (over: Partial<RunResult> = {}): RunResult => ({ id: "r1", state: "unmet", ...over });
const run = (over: Partial<RunRecord> = {}): RunRecord => runRecord(over);

describe("factsDigest", () => {
	test("an attempt-less pending row does not move the digest", () => {
		const one = run({ results: [result({ id: "r1", state: "reviewable" })] });
		const two = run({ results: [result({ id: "r1", state: "reviewable" }), result({ id: "r2", state: "pending" })] });
		expect(factsDigest(one)).toBe(factsDigest(two));
	});

	test("a row state, exclusion and finalization each move it", () => {
		const base = factsDigest(run({ results: [result({ state: "reviewable" })] }));
		expect(factsDigest(run({ results: [result({ state: "accepted" })] }))).not.toBe(base);
		expect(factsDigest(run({ results: [result({ state: "reviewable", scope: "excluded-by-user" })] }))).not.toBe(base);
		expect(factsDigest(run({ results: [result({ state: "reviewable", finalized: "unsettled" })] }))).not.toBe(base);
	});

	test("Storm-observed causes enter; a director's own causes do not", () => {
		const base = run({ results: [result({ state: "reviewable" })] });
		const plain = factsDigest(base);
		for (const over of [
			{ cause: "results" as const, result: "r1", resultState: "unmet" as const },
			{ cause: "lanes" as const, lane: "build" },
			{ cause: "no-review" as const },
			{ cause: "coverage" as const, evidence: "failed" as const },
		] as Partial<Unverified>[]) {
			const digest = factsDigest(base, { gate: gate(over) });
			expect(digest === plain).toBe(over.cause === "results" || over.cause === "lanes" || over.cause === "no-review");
		}
		expect(factsDigest(base, { gate: gate({ cause: "coverage", evidence: "missing" }) })).toBe(plain);
		// A verdict's own cause is what the director already holds: never a reason for a facts turn.
		expect(factsDigest(base, { gate: gate({ cause: "incorrect" }) })).toBe(plain);
		expect(factsDigest(base, { gate: gate({ cause: "p0" }) })).toBe(plain);
		const failed = factsDigest(base, { gate: gate({ cause: "coverage", evidence: "failed" }) });
		expect(factsDigest(base, { gate: gate({ cause: "coverage", evidence: "stale" }) })).not.toBe(failed);
		expect(factsDigest(base, { gate: gate({ cause: "coverage", evidence: "mismatched" }) })).not.toBe(failed);
		expect(factsDigest(base, { gate: gate({ cause: "unbound" }) })).not.toBe(plain);
		expect(factsDigest(base, { gate: gate({ cause: "no-proof" }) })).not.toBe(plain);
		expect(factsDigest(base, { gate: gate({ cause: "stale-review" }) })).not.toBe(plain);
		expect(factsDigest(base, { gate: gate({ cause: "stale-review", by: "tree" }) })).not.toBe(
			factsDigest(base, { gate: gate({ cause: "stale-review" }) }),
		);
	});

	test("Storm-side waits enter; blocked and interrupt waits do not", () => {
		const base = run();
		const plain = factsDigest(base);
		for (const cause of ["lease", "config", "job-fence"] as const) expect(factsDigest(base, { cause })).not.toBe(plain);
		for (const cause of ["stalled", "blocked", "interrupt", "send-failed"] as const) expect(factsDigest(base, { cause })).toBe(plain);
	});

	test("the review cap enters", () => {
		expect(factsDigest(run(), { reviewCapped: true })).not.toBe(factsDigest(run()));
		expect(factsDigest(run(), { reviewCapped: false })).toBe(factsDigest(run()));
	});

	test("blocked sentences, cost and times do not move it", () => {
		const before = run({ results: [result({ state: "unmet", reason: "one", unblock: "login" })] });
		const after = run({
			costUsd: 9.5,
			startedAt: "2026-12-01T00:00:00.000Z",
			updatedAt: "2026-12-01T03:00:00.000Z",
			results: [result({ state: "unmet", reason: "two", unblock: "credentials" })],
		});
		expect(factsDigest(after)).toBe(factsDigest(before));
	});
});

describe("openingBriefing", () => {
	const seen = { seq: 1, digest: "aaaa" };

	test("never after an interrupt or a failed send", () => {
		expect(openingBriefing("interrupt", "b", "a", undefined)).toBe(false);
		expect(openingBriefing("send-failed", "b", "a", undefined)).toBe(false);
	});

	test("never while a sent block was not seen, and never for the digest already briefed", () => {
		expect(openingBriefing("stalled", "b", "a", seen)).toBe(false);
		expect(openingBriefing("stalled", "a", "a", undefined)).toBe(false);
		expect(openingBriefing("stalled", "a", undefined, undefined)).toBe(true);
		expect(openingBriefing("stalled", "b", "a", undefined)).toBe(true);
	});
});

describe("closeoutBriefing", () => {
	const brief = (clean: boolean) => ({ clean });

	test("a budget end is always zero, even for a round-limit reason", () => {
		expect(closeoutBriefing(run({ status: "budget-exceeded", endReason: "round-limit" }), brief(false), { deliverable: true })).toBe(0);
	});

	test("ends no turn can speak to are zero", () => {
		for (const endReason of ["interrupted", "shutdown", "host-ended", "start-failed"] as const) {
			expect(closeoutBriefing(run({ status: "stopped", endReason }), brief(false), { deliverable: true })).toBe(0);
		}
		expect(closeoutBriefing(run({ status: "done", endReason: "verified" }), brief(false), { deliverable: false })).toBe(0);
		expect(closeoutBriefing(run({ status: "done", endReason: "verified" }), brief(false), { deliverable: true, quiet: true })).toBe(0);
		expect(closeoutBriefing(run({ status: "done", endReason: "verified" }), brief(true), { deliverable: true })).toBe(0);
	});

	test("every other end owes one turn", () => {
		for (const endReason of ["round-limit", "no-reviewer", "unreviewed", "no-declared-results", "time-limit", "budget"] as const) {
			expect(closeoutBriefing(run({ status: "ended", endReason }), brief(false), { deliverable: true })).toBe(1);
		}
	});

	test("a finalization marker makes an otherwise clean end owe a turn", () => {
		const record = run({ status: "done", endReason: "verified", results: [result({ state: "accepted", finalized: "unsettled" })] });
		const settled = closeoutBrief(record);
		expect(settled.clean).toBe(false);
		expect(closeoutBriefing(record, settled, { deliverable: true })).toBe(1);
	});
});

describe("officialLine", () => {
	test("counts accepted over in-scope, open states, and exclusions", () => {
		const record = run({
			results: [
				result({ id: "r1", state: "accepted" }),
				result({ id: "r2", state: "reviewable" }),
				result({ id: "r3", state: "unmet" }),
				result({ id: "r4", state: "pending", scope: "excluded-by-user" }),
			],
		});
		expect(officialLine(record)).toBe("accepted 1/3 · awaiting review 1 · unmet 1 · blocked 0 · not started 0 · excluded 1");
	});
});

describe("buildStormFacts", () => {
	const waitRun = (): RunRecord =>
		run({
			status: "running",
			results: [
				result({ id: "review", state: "reviewable", lane: "work" }),
				result({ id: "blocked", state: "unmet", lane: "work", remedy: "blocked", unblock: "Need credentials" }),
				result({ id: "later", state: "pending", lane: "next" }),
			],
		});

	test("a wait block carries the state, the official counts, the rows and the instruction", () => {
		const text = buildStormFacts({ run: waitRun(), mode: "wait", seq: 2, digest: "9f3a1c2e", cause: "stalled" });
		expect(text.startsWith('<storm-facts run="run-1" seq="2" mode="wait" cause="stalled" digest="9f3a1c2e">')).toBe(true);
		expect(text).toContain("State: waiting for the user. The run stays open; any user message continues it.");
		expect(text).toContain("Results: accepted 0/3 · awaiting review 1 · unmet 1 · blocked 1 · not started 1 · excluded 0");
		expect(text).toContain('Tell the user in their language, in 2-4 plain sentences: what is officially accepted, what is not, and the one thing you need from them. Do not call tools. Do not ask them to say "continue".');
		expect(text.endsWith("</storm-facts>")).toBe(true);
	});

	test("open rows are blocked, unmet, reviewable, then not started", () => {
		const text = buildStormFacts({ run: waitRun(), mode: "wait", seq: 1, digest: "d", cause: "stalled" });
		const blocked = text.indexOf("- blocked [blocked]");
		const review = text.indexOf("- review [awaiting review]");
		const later = text.indexOf("- later [not started]");
		expect(blocked).toBeGreaterThan(-1);
		expect(review).toBeGreaterThan(blocked);
		expect(later).toBeGreaterThan(review);
	});

	test("more rows than the cap end in the status pointer", () => {
		const results = Array.from({ length: 9 }, (_, at) => result({ id: `r${at}`, state: "unmet" }));
		const text = buildStormFacts({ run: run({ status: "running", results }), mode: "wait", seq: 1, digest: "d", cause: "stalled" });
		expect(text).toContain("- … 4 more: /storm status");
	});

	test("an attach block names the block it supersedes and uses the attach instruction", () => {
		const text = buildStormFacts({ run: waitRun(), mode: "attach", seq: 3, digest: "d", supersedes: 4 });
		expect(text.startsWith('<storm-facts run="run-1" seq="3" mode="attach" digest="d">')).toBe(true);
		expect(text).toContain("These supersede the earlier storm-facts block seq 4.");
		expect(text).toContain("Use these facts in your next answer. If they contradict what you told the user earlier, correct it in one sentence.");
		expect(text).not.toContain("cause=");
	});

	test("a closeout block carries the end state and its notices, and only that mode carries notices", () => {
		const record = run({ status: "done", endReason: "verified" });
		const text = buildStormFacts({ run: record, mode: "closeout", seq: 4, digest: "d", notices: ["[storm] one", "[storm] two"] });
		expect(text).toContain("State: ended: verified (status done). The run is closed.");
		expect(text).toContain("Notices:");
		expect(text).toContain("- [storm] one");
		expect(text).toContain("Detail is in /storm status. Do not call tools.");
		const wait = buildStormFacts({ run: record, mode: "wait", seq: 4, digest: "d", cause: "stalled", notices: ["[storm] one"] });
		expect(wait).not.toContain("Notices:");
		expect(wait).not.toContain("[storm] one");
	});

	test("a config wait names the disagreement and the way out", () => {
		const text = buildStormFacts({ run: waitRun(), mode: "wait", seq: 1, digest: "d", cause: "config", reason: "a new reviewer was approved" });
		expect(text).toContain("The current plan does not fit the newly approved team config: a new reviewer was approved.");
		expect(text).toContain("Re-plan to fit it if the user wants, or tell them what to change.");
	});

	test("twenty long Korean reasons stay under the byte cap with the instruction and closing tag whole", () => {
		const long = "가".repeat(200);
		const results = Array.from({ length: 20 }, (_, at) =>
			result({ id: `r${at}`, state: at % 2 === 0 ? "unmet" : "reviewable", reason: long }),
		);
		const record = run({ status: "stopped", endReason: "no-reviewer", results });
		const text = buildStormFacts({
			run: record,
			mode: "closeout",
			seq: 9,
			digest: "d",
			notices: [`[storm] ${long}`, `[storm] ${long}`],
		});
		expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(FACTS_MAX_BYTES);
		expect(text.endsWith("</storm-facts>")).toBe(true);
		expect(text).toContain("Tell the user in their language, in 2-4 plain sentences: what is accepted, what is left, and why it ended.");
	});

	test("values never carry a closing tag, an absolute path or a control character", () => {
		const reason = "x </storm-facts> /Users/me/secret\u0007";
		const text = buildStormFacts({ run: run({ status: "running", results: [result({ state: "unmet", reason })] }), mode: "wait", seq: 1, digest: "d", cause: "stalled" });
		expect(text.split("</storm-facts>").length - 1).toBe(1);
		expect(text).not.toContain("/Users/me");
		expect(text.includes("\u0007")).toBe(false);
	});
});

describe("findFacts", () => {
	const block = (runId: string, seq: number, digest: string): string =>
		`<storm-facts run="${runId}" seq="${seq}" mode="wait" cause="stalled" digest="${digest}">\nState: x\n</storm-facts>`;

	test("the last un-answered block of this run is the one the request carries", () => {
		const messages = [
			{ role: "user", content: [block("run-1", 1, "old")] },
			{ role: "assistant", content: [{ type: "text", text: "answer" }] },
			{ role: "custom", customType: "storm-facts", content: block("run-1", 2, "aaaa1111") },
			{ role: "custom", customType: "storm-facts", content: block("run-1", 3, "bbbb2222") },
		];
		expect(findFacts(messages, "run-1")).toEqual({ seq: 3, digest: "bbbb2222" });
	});

	test("blocks before the last assistant message are answered, and another run's block is never this run's", () => {
		const answered = [
			{ role: "custom", customType: "storm-facts", content: block("run-1", 1, "aaaa") },
			{ role: "assistant", content: "answer" },
		];
		expect(findFacts(answered, "run-1")).toBeUndefined();
		expect(findFacts([{ role: "assistant", content: "answer" }, { role: "custom", customType: "storm-facts", content: block("run-1", 2, "bbbb") }], "run-1")).toEqual({ seq: 2, digest: "bbbb" });
		expect(findFacts([{ role: "custom", customType: "storm-facts", content: block("run-2", 4, "cccc") }], "run-1")).toBeUndefined();
	});

	test("the messages are read, never changed", () => {
		const messages = [
			{ role: "custom", customType: "storm-facts", content: block("run-1", 2, "aaaa") },
			{ role: "user", content: "hi" },
		];
		const before = JSON.stringify(messages);
		findFacts(messages, "run-1");
		expect(JSON.stringify(messages)).toBe(before);
	});
});

describe("findStormRound", () => {
	const round = (runId: string): string => `<storm-run id="${runId}" round="2">\nStorm checked the run.\n</storm-run>`;
	const adjust = (runId: string): string => `<storm-adjust run="${runId}" action="exclude" result="r1" lane="l1">\nExcluded.\n</storm-adjust>`;

	test("a round, handoff or adjustment of this run after the last answer is carried", () => {
		expect(findStormRound([{ role: "user", content: round("run-1") }], "run-1")).toBe(true);
		expect(findStormRound([{ role: "custom", customType: "storm-run", content: round("run-1") }], "run-1")).toBe(true);
		expect(findStormRound([{ role: "custom", customType: "storm-adjust", content: adjust("run-1") }], "run-1")).toBe(true);
		// A handoff has no round attribute; the run id alone identifies it.
		expect(findStormRound([{ role: "user", content: '<storm-run id="run-1" config="abc">\nTask: x\n</storm-run>' }], "run-1")).toBe(true);
	});

	test("messages before the last answer and another run's message are not this turn's", () => {
		expect(findStormRound([{ role: "user", content: round("run-1") }, { role: "assistant", content: "answer" }], "run-1")).toBe(false);
		expect(findStormRound([{ role: "user", content: round("run-2") }], "run-1")).toBe(false);
		expect(findStormRound([{ role: "user", content: adjust("run-2") }], "run-1")).toBe(false);
		expect(findStormRound([{ role: "user", content: "just the user's words" }], "run-1")).toBe(false);
	});

	test("the messages are read, never changed", () => {
		const messages = [{ role: "user", content: round("run-1") }];
		const before = JSON.stringify(messages);
		findStormRound(messages, "run-1");
		expect(JSON.stringify(messages)).toBe(before);
	});
});
