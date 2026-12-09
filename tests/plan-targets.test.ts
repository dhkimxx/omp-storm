/** The plan checks that need the target tree: a change aimed where it can never be judged is refused at submission. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planTargetProblems } from "../src/plan/targets.ts";
import type { PlanLane, RunPlan } from "../src/types.ts";

let root: string;

beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "storm-plan-targets-")));
	await mkdir(join(root, "src", "plan"), { recursive: true });
	await writeFile(join(root, "src", "a.ts"), "a\n");
	await symlink(join(root, "src", "a.ts"), join(root, "link.ts"));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

const planOf = (...lanes: PlanLane[]): RunPlan => ({ lanes, workers: {}, submittedAt: "2026-12-09T00:00:00.000Z" });
const lane = (over: Partial<PlanLane>): PlanLane => ({ name: "core", kind: "code", role: "implementer", ...over }) as PlanLane;
const pathless = { id: "changed", kind: "change", criterion: "the parser changed" } as const;

describe("plan targets", () => {
	test("a pathless change over a directory or a link in files is refused, naming the entry and the fix", async () => {
		const problems = await planTargetProblems(root, planOf(lane({ files: ["src/a.ts", "src/plan", "link.ts", "src/new.ts"], results: [pathless] })));
		expect(problems).toEqual([
			expect.stringMatching(/^plan\.lanes\[0\]\.files\[1\]: 디렉터리입니다\('src\/plan'\).*바꿀 파일을 하나씩 적거나 결과에 path를 지정하세요$/),
			expect.stringMatching(/^plan\.lanes\[0\]\.files\[2\]: 심볼릭 링크입니다\('link\.ts'\)/),
		]);
	});

	test("a change's own path is held to the same rule", async () => {
		const problems = await planTargetProblems(root, planOf(lane({ results: [{ ...pathless, path: "src/plan" }, { ...pathless, id: "linked", path: "link.ts" }] })));
		expect(problems).toEqual([
			expect.stringMatching(/^plan\.lanes\[0\]\.results\[0\]\.path: 디렉터리입니다/),
			expect.stringMatching(/^plan\.lanes\[0\]\.results\[1\]\.path: 심볼릭 링크입니다/),
		]);
	});

	test("a directory stays a valid write scope when no change is judged over it, and files yet to exist pass", async () => {
		expect(await planTargetProblems(root, planOf(
			lane({ files: ["src/plan"], results: [{ ...pathless, path: "src/plan/validate.ts" }] }),
			lane({ name: "notes", kind: "explore", role: "explorer", files: ["src/plan"], results: [{ id: "answer", kind: "answer", criterion: "explained", path: "src/plan" }] }),
			lane({ name: "fresh", files: ["src/fresh/new.ts"], results: [pathless] }),
		))).toEqual([]);
		// A tree that cannot be read yields nothing to refuse: the spawn-time capture still decides.
		expect(await planTargetProblems(join(root, "missing"), planOf(lane({ files: ["src/plan"], results: [pathless] })))).toEqual([]);
	});
});
