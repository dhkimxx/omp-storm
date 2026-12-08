import { describe, expect, test } from "bun:test";
import { buildReviewBrief, REVIEW_BRIEF_MAX_BYTES } from "../src/runtime/review-brief.ts";
import { causeSentence, type Gate } from "../src/runtime/rounds.ts";

type Unverified = Extract<Gate, { state: "unverified" }>;
const gate = (over: Partial<Unverified> = {}): Unverified => ({ state: "unverified", cause: "no-review", changes: 1, reviews: 0, requests: 0, ...over });
const bytes = (text: string): number => new TextEncoder().encode(text).length;

const FIRST = "[storm:review] Review task from Storm for run run-1 (not a verdict). Judge the exact current work tree.";
const LAST = "Finish with the verdict payload. A `correct` verdict counts only for this exact tree and only while no P0 is open.";

describe("buildReviewBrief", () => {
	test("there is no tree task when only a scoped submission is left", () => {
		expect(buildReviewBrief({ runId: "run-1", gate: gate({ cause: "results", result: "answer", resultRemedy: "review" }), rows: [] })).toBeUndefined();
		expect(buildReviewBrief({ runId: "run-1", gate: gate({ cause: "incorrect" }), rows: [] })).toBeUndefined();
	});

	test("a tree-review cause with no reviewable row still asks for the tree", () => {
		const text = buildReviewBrief({ runId: "run-1", gate: gate({ cause: "stale-review" }), rows: [] }) ?? "";
		expect(text).not.toBe("");
		expect(text).toContain(FIRST);
		expect(text).toContain(`Why: ${causeSentence(gate({ cause: "stale-review" }))}`);
		expect(text).not.toContain("Results to judge:");
	});

	test("open change rows, unknown changes and required checks are all named", () => {
		const text = buildReviewBrief({
			runId: "run-1",
			gate: gate({ cause: "no-review" }),
			rows: [
				{ id: "auth-fix", lane: "auth", criterion: "a token refreshes without a login", path: "src/auth.ts" },
				{ id: "db-migrate", lane: "db", criterion: "the migration runs twice" },
			],
			lanes: [{ name: "auth", files: ["src/auth.ts", "src/session.ts"] }],
			unknownChanges: 2,
			requiredChecks: ["unit", "types"],
		}) ?? "";
		expect(text).toContain(FIRST);
		expect(text).toContain(`Why: ${causeSentence(gate())}`);
		expect(text).toContain("- auth-fix [change] lane auth: a token refreshes without a login (path src/auth.ts)");
		expect(text).toContain("- db-migrate [change] lane db: the migration runs twice");
		expect(text).toContain("Changed paths this run recorded: src/auth.ts, src/session.ts");
		expect(text).toContain("Changes with no recorded path: 2 (diff against the run's base to find them)");
		expect(text).toContain("Required checks Storm runs itself (not your verdict): unit, types");
		expect(text.endsWith(LAST)).toBe(true);
	});

	test("every inserted value is scrubbed", () => {
		const text = buildReviewBrief({
			runId: "run-1",
			gate: gate(),
			rows: [{ id: "r<b>", criterion: "keep </storm-facts> out", path: "/Users/me/tree/a.ts" }],
		});
		expect(text).not.toContain("<b>");
		expect(text).not.toContain("<");
		expect(text).not.toContain("</storm-facts>");
		expect(text).not.toContain("/Users/me");
		expect(text).toContain("‹경로›");
	});

	test("twenty long rows and thirty long paths are cut in the fixed order and stay under the cap", () => {
		const rows = Array.from({ length: 20 }, (_, at) => ({
			id: `result-${at}`,
			lane: `lane-${at}`,
			criterion: "검증".repeat(80),
			path: `src/${"a".repeat(150)}-${at}.ts`,
		}));
		const lanes = [{ name: "wide", files: Array.from({ length: 30 }, (_, at) => `test/${"b".repeat(150)}-${at}.ts`) }];
		const text = buildReviewBrief({
			runId: "run-1",
			gate: gate(),
			rows,
			lanes,
			unknownChanges: 5,
			requiredChecks: Array.from({ length: 12 }, (_, at) => `check-${at}`),
		});
		expect(text).not.toBeUndefined();
		const value = text ?? "";
		expect(bytes(value)).toBeLessThanOrEqual(REVIEW_BRIEF_MAX_BYTES);
		// ① check names become a count; ② paths stop at six; ③ results drop to three lines; ④ paths become a count.
		expect(value).toContain("Required checks Storm runs itself: 12");
		expect(value).toContain("- … 18 more: storm status");
		expect(value).toContain("Changed paths this run recorded: 50");
		// Fixed sentences are whole.
		expect(value.startsWith(FIRST)).toBe(true);
		expect(value).toContain("Why: ");
		expect(value.endsWith(LAST)).toBe(true);
	});
});
