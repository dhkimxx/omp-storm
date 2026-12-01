import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { captureDeclaredPaths, captureRunBaseline, ensureBaselineForLane, type RunBaselineSnapshot } from "../src/runtime/run-baseline.ts";
import { evaluateSettledResults, resultContractIdentity } from "../src/runtime/result-evidence.ts";
import type { Exec, PlanLane, PlanLaneResult, RunPlan } from "../src/types.ts";
import { exec, git } from "./support.ts";

const dirs: string[] = [];

afterEach(async () => {
	for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

const digest = (content: string | Uint8Array) => createHash("sha256").update(content).digest("hex");

async function repo(label: string): Promise<string> {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `storm-run-baseline-${label}-`)));
	dirs.push(root);
	await git(root, "init");
	return root;
}

async function put(root: string, relative: string, content: string): Promise<void> {
	const file = path.join(root, relative);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content);
}

async function commit(root: string, message = "base"): Promise<string> {
	await git(root, "add", "-A");
	await git(root, "commit", "-m", message);
	return (await exec("git", ["-C", root, "rev-parse", "HEAD"])).stdout.trim();
}

function recording(base: Exec): { exec: Exec; calls: string[][] } {
	const calls: string[][] = [];
	const wrapped: Exec = async (command, args, options) => {
		calls.push([command, ...args]);
		return base(command, args, options);
	};
	return { exec: wrapped, calls };
}

function change(id: string, file?: string, extra: Partial<PlanLaneResult> = {}): PlanLaneResult {
	return { id, kind: "change", criterion: `${id} is updated`, ...(file === undefined ? {} : { path: file }), ...extra };
}

function artifact(id: string, file: string): PlanLaneResult {
	return { id, kind: "artifact", criterion: `${id} output`, path: file };
}

function lane(name: string, results: PlanLaneResult[], files?: string[]): PlanLane {
	return { name, kind: "code", role: "storm-implementer", results, ...(files === undefined ? {} : { files }) };
}

function planOf(...lanes: PlanLane[]): RunPlan {
	return { lanes, workers: {}, submittedAt: "2026-01-01T00:00:00.000Z" };
}

async function ensure(
	snapshot: RunBaselineSnapshot,
	laneValue: PlanLane,
	artifactMode: "shared" | "isolated" = "shared",
) {
	return ensureBaselineForLane(snapshot, { lane: laneValue, results: laneValue.results ?? [], artifactMode });
}

describe("run baseline start snapshot", () => {
	test("a clean tracked file is read from disk; a file changed before the declaration is restored with filters", async () => {
		const root = await repo("filters");
		await put(root, ".gitattributes", "*.txt text eol=crlf\n");
		await put(root, "clean.txt", "clean\n");
		await put(root, "changed.txt", "before\n");
		const base = await commit(root);
		const recorder = recording(exec);
		const snapshot = await captureRunBaseline({ exec: recorder.exec, root, baseCommit: base });
		expect(snapshot.truncated).toBe(false);

		await put(root, "changed.txt", "after\n");
		const api = lane("api", [change("clean", "clean.txt"), change("changed", "changed.txt", { contains: "after" })]);
		await captureDeclaredPaths(snapshot, { exec: recorder.exec, plan: planOf(api) });

		// `eol=crlf` makes `cat-file --filters` differ from the LF checkout: only the disk read is the start bytes.
		expect(snapshot.pathStates.get("clean.txt")).toMatchObject({ state: "file", bytes: 6, digest: digest("clean\n") });
		expect(snapshot.pathStates.get("changed.txt")).toMatchObject({ state: "file", bytes: 8, digest: digest("before\r\n") });
		expect(snapshot.pathStates.get("changed.txt")?.digest).not.toBe(digest("after\n"));
		const filters = recorder.calls.filter(args => args.includes("cat-file") && args.includes("--filters"));
		expect(filters).toHaveLength(1);
		expect(filters[0]).toContain("--path=changed.txt");

		const prepared = await ensure(snapshot, api);
		if (!prepared.ok) throw new Error(prepared.reason);
		const evaluated = await evaluateSettledResults({
			lane: "api", attemptId: "attempt-1", results: api.results ?? [], shared: { root, baseline: prepared.baseline },
		});
		if (!evaluated.ok) throw new Error(evaluated.reason);
		expect(evaluated.report.results[0]).toMatchObject({ id: "clean", state: "unmet" });
		expect(evaluated.report.results[1]).toMatchObject({ id: "changed", state: "accepted" });
	});

	test("non-UTF-8 filtered bytes fall back to the declaration-time disk snapshot", async () => {
		const root = await repo("binary");
		const baseBytes = Buffer.from([0x00, 0xff, 0xfe, 0x01, 0x80]);
		await fs.writeFile(path.join(root, "blob.bin"), baseBytes);
		const base = await commit(root);
		const recorder = recording(exec);
		const snapshot = await captureRunBaseline({ exec: recorder.exec, root, baseCommit: base });
		const modified = Buffer.from([0x00, 0xfd, 0xfc, 0x02, 0x81]);
		await fs.writeFile(path.join(root, "blob.bin"), modified);
		const api = lane("api", [change("blob", "blob.bin")]);
		await captureDeclaredPaths(snapshot, { exec: recorder.exec, plan: planOf(api) });

		// The filtered read is attempted, but decoded text cannot attest non-UTF-8 bytes; the disk snapshot survives.
		const filters = recorder.calls.filter(args => args.includes("cat-file") && args.includes("--filters"));
		expect(filters).toHaveLength(1);
		expect(snapshot.pathStates.get("blob.bin")).toMatchObject({ state: "file", bytes: modified.length, digest: digest(modified) });
		expect(snapshot.pathStates.get("blob.bin")?.digest).not.toBe(digest(baseBytes));
	});

	test("a pre-existing dirty file stays unmet; a post-declaration edit and commit stay a change", async () => {
		const root = await repo("t01");
		await put(root, ".keep", "");
		await put(root, "report.json", '{\n  "total": 0\n}\n');
		const base = await commit(root);
		const dirty = '{\n  "total": 42,\n  "source": "user owning this file"\n}\n';
		await put(root, "report.json", dirty);
		const snapshot = await captureRunBaseline({ exec, root, baseCommit: base });
		const api = lane("api", [change("report", "report.json", { contains: '"total": 42' })]);
		await captureDeclaredPaths(snapshot, { exec, plan: planOf(api) });
		expect(snapshot.pathStates.get("report.json")).toMatchObject({ state: "file", bytes: Buffer.byteLength(dirty), digest: digest(dirty) });

		const prepared = await ensure(snapshot, api);
		if (!prepared.ok) throw new Error(prepared.reason);
		const unchanged = await evaluateSettledResults({
			lane: "api", attemptId: "attempt-1", results: api.results ?? [], shared: { root, baseline: prepared.baseline },
		});
		if (!unchanged.ok) throw new Error(unchanged.reason);
		expect(unchanged.report.results[0]).toMatchObject({ state: "unmet" });
		expect(unchanged.report.results[0]?.reason).toContain("바뀐 내용이 없습니다");

		await put(root, "report.json", '{\n  "total": 42,\n  "source": "worker wrote this"\n}\n');
		await commit(root, "worker commit");
		const changed = await evaluateSettledResults({
			lane: "api", attemptId: "attempt-1", results: api.results ?? [], shared: { root, baseline: prepared.baseline },
		});
		if (!changed.ok) throw new Error(changed.reason);
		expect(changed.report.results[0]).toMatchObject({ state: "accepted" });
	});

	test("a git-ignored file declared later is frozen at its declaration-time bytes", async () => {
		const root = await repo("ignored");
		await put(root, ".gitignore", "dist/\n");
		await commit(root);
		await put(root, "dist/report.json", '{"ready":true}\n');
		const base = (await exec("git", ["-C", root, "rev-parse", "HEAD"])).stdout.trim();
		const snapshot = await captureRunBaseline({ exec, root, baseCommit: base });
		expect(snapshot.dirtyPaths.has("dist/report.json")).toBe(false);
		const api = lane("api", [change("report", "dist/report.json", { contains: "ready" })]);
		await captureDeclaredPaths(snapshot, { exec, plan: planOf(api) });
		expect(snapshot.pathStates.get("dist/report.json")).toMatchObject({
			state: "file", bytes: Buffer.byteLength('{"ready":true}\n'), digest: digest('{"ready":true}\n'),
		});

		const prepared = await ensure(snapshot, api);
		if (!prepared.ok) throw new Error(prepared.reason);
		const unchanged = await evaluateSettledResults({
			lane: "api", attemptId: "attempt-1", results: api.results ?? [], shared: { root, baseline: prepared.baseline },
		});
		if (!unchanged.ok) throw new Error(unchanged.reason);
		expect(unchanged.report.results[0]).toMatchObject({ state: "unmet" });
	});

	test("skip-worktree and assume-unchanged paths are non-standard and fall back to disk", async () => {
		const root = await repo("tags");
		await put(root, "skip.txt", "s0\n");
		await put(root, "assume.txt", "a0\n");
		const base = await commit(root);
		await git(root, "update-index", "--skip-worktree", "skip.txt");
		await git(root, "update-index", "--assume-unchanged", "assume.txt");
		const snapshot = await captureRunBaseline({ exec, root, baseCommit: base });
		expect([...snapshot.nonStandardTrackedPaths].sort()).toEqual(["assume.txt", "skip.txt"]);

		await put(root, "skip.txt", "s1\n");
		await put(root, "assume.txt", "a1\n");
		const api = lane("api", [change("skip", "skip.txt"), change("assume", "assume.txt")]);
		await captureDeclaredPaths(snapshot, { exec, plan: planOf(api) });
		expect(snapshot.pathStates.get("skip.txt")?.digest).toBe(digest("s1\n"));
		expect(snapshot.pathStates.get("assume.txt")?.digest).toBe(digest("a1\n"));
		expect(snapshot.pathStates.get("skip.txt")?.digest).not.toBe(digest("s0\r\n"));
	});

	test("a missing exec, an expired budget, or more than 256 dirty paths truncates and uses the disk snapshot", async () => {
		const root = await repo("truncated");
		await put(root, ".keep", "");
		await put(root, "tracked.txt", "start\n");
		const base = await commit(root);

		const noExec = await captureRunBaseline({ root, plan: planOf(lane("api", [change("t", "tracked.txt")])) });
		expect(noExec.truncated).toBe(true);
		expect(noExec.pathStates.get("tracked.txt")?.digest).toBe(digest("start\n"));

		const expired = await captureRunBaseline({ exec, root, baseCommit: base, deadlineMs: 0 });
		expect(expired.truncated).toBe(true);

		await put(root, "tracked.txt", "declared\n");
		for (let index = 0; index < 257; index += 1) await put(root, `dirty-${index}.txt`, "x\n");
		const crowded = await captureRunBaseline({ exec, root, baseCommit: base });
		expect(crowded.truncated).toBe(true);
		const api = lane("api", [change("t", "tracked.txt")]);
		await captureDeclaredPaths(crowded, { exec, plan: planOf(api) });
		expect(crowded.pathStates.get("tracked.txt")?.digest).toBe(digest("declared\n"));
	});

	test("a read leaves .git/index unchanged when a tracked file was touched", async () => {
		const root = await repo("index");
		await put(root, ".keep", "");
		const base = await commit(root);
		const index = path.join(root, ".git", "index");
		const future = new Date(Date.now() + 3_600_000);
		await fs.utimes(path.join(root, ".keep"), future, future);
		const before = await fs.readFile(index);
		await captureRunBaseline({ exec, root, baseCommit: base });
		expect(await fs.readFile(index)).toEqual(before);
	});
});

describe("per-lane baseline assembly", () => {
	test("fails closed without a captured path and assembles entries from the cache", async () => {
		const root = await repo("ensure");
		await put(root, "report.txt", "start\n");
		const base = await commit(root);
		const snapshot = await captureRunBaseline({ exec, root, baseCommit: base });
		const api = lane("api", [change("report", "report.txt")]);
		const early = await ensure(snapshot, api);
		expect(early.ok).toBe(false);
		expect(early.ok ? "" : early.reason).toContain("포착되지 않은 경로");

		await captureDeclaredPaths(snapshot, { exec, plan: planOf(api) });
		const prepared = await ensure(snapshot, api);
		if (!prepared.ok) throw new Error(prepared.reason);
		expect(prepared.baseline.entries).toEqual([{
			resultId: "report",
			identity: resultContractIdentity((api.results ?? [])[0]!),
			path: "report.txt",
			state: "file",
			bytes: 6,
			digest: digest("start\n"),
			truncated: false,
		}]);
	});

	test("a lane declaring more paths than the ceiling fails instead of reading a partial baseline", async () => {
		const root = await repo("ceiling");
		await put(root, ".keep", "");
		const base = await commit(root);
		const files = Array.from({ length: 33 }, (_, index) => `wide-${index}.txt`);
		const wide = lane("wide", [change("all")], files);
		for (const file of files) await put(root, file, "x\n");
		const snapshot = await captureRunBaseline({ exec, root, baseCommit: base, plan: planOf(wide) });
		const prepared = await ensure(snapshot, wide, "shared");
		expect(prepared.ok).toBe(false);
		expect(prepared.ok ? "" : prepared.reason).toContain("32개를 넘습니다");
	});

	test("artifact mode and pathless changes pick the same targets as the evidence module", async () => {
		const root = await repo("targets");
		await put(root, "c.txt", "c\n");
		await put(root, "out.txt", "o\n");
		await put(root, "a.txt", "a\n");
		await put(root, "b.txt", "b\n");
		const base = await commit(root);
		const api = lane("api", [change("c", "c.txt"), artifact("a", "out.txt")]);
		const files = lane("files", [change("all")], ["a.txt", "b.txt"]);
		const snapshot = await captureRunBaseline({ exec, root, baseCommit: base, plan: planOf(api, files) });
		const shared = await ensure(snapshot, api, "shared");
		if (!shared.ok) throw new Error(shared.reason);
		expect(shared.baseline.entries.map(entry => entry.path)).toEqual(["c.txt", "out.txt"]);
		const isolated = await ensure(snapshot, api, "isolated");
		if (!isolated.ok) throw new Error(isolated.reason);
		expect(isolated.baseline.entries.map(entry => entry.path)).toEqual(["c.txt"]);
		const pathless = await ensure(snapshot, files);
		if (!pathless.ok) throw new Error(pathless.reason);
		expect(pathless.baseline.entries.map(entry => [entry.resultId, entry.path])).toEqual([
			["all", "a.txt"],
			["all", "b.txt"],
		]);
	});

	test("a declared symlink is an unsafe path state, never a followed file", async () => {
		const root = await repo("symlink");
		await put(root, ".keep", "");
		await put(root, "real.txt", "real\n");
		await commit(root);
		await fs.symlink("real.txt", path.join(root, "link.txt"));
		const base = (await exec("git", ["-C", root, "rev-parse", "HEAD"])).stdout.trim();
		const api = lane("api", [change("link", "link.txt")]);
		const snapshot = await captureRunBaseline({ exec, root, baseCommit: base, plan: planOf(api) });
		expect(snapshot.pathStates.get("link.txt")).toMatchObject({ state: "unsafe", detail: "symbolic-link" });
		const prepared = await ensure(snapshot, api);
		if (!prepared.ok) throw new Error(prepared.reason);
		const evaluated = await evaluateSettledResults({
			lane: "api", attemptId: "attempt-1", results: api.results ?? [], shared: { root, baseline: prepared.baseline },
		});
		if (!evaluated.ok) throw new Error(evaluated.reason);
		expect(evaluated.report.results[0]?.state).toBe("unmet");
		expect(evaluated.report.results[0]?.reason).toContain("안전한 파일이 아닙니다");
	});
});
