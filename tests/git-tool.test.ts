import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { READ_ONLY_TOOLS, toolCapability } from "../src/policy/capability.ts";
import { supervisorToolBlock } from "../src/policy/supervisor.ts";
import { GIT_GLOBAL_ARGS, GIT_QUERY_LIMITS, gitQueryArgs, gitQueryArgv, runGitQuery, STORM_GIT_TOOL, type GitQuery } from "../src/tool/git-tool.ts";

const args = (query: GitQuery): string[] => {
	const built = gitQueryArgs(query);
	if (!built.ok) throw new Error(built.reason);
	return built.args;
};
const refused = (query: GitQuery): string => {
	const built = gitQueryArgs(query);
	if (built.ok) throw new Error(`accepted: ${built.args.join(" ")}`);
	return built.reason;
};

describe("storm_git arguments", () => {
	test("every command gets its fixed safety flags; revisions follow --end-of-options and paths follow --", () => {
		expect(args({ command: "status" })).toEqual(["status", "--porcelain=v1", "-b", "--ignore-submodules=dirty"]);
		expect(args({ command: "status", paths: ["src"] })).toEqual(["status", "--porcelain=v1", "-b", "--ignore-submodules=dirty", "--", "src"]);
		const log = args({ command: "log", rev: "HEAD~2", paths: ["src/a.ts"], limit: 3, grep: "fix", pickaxe: "needle" });
		expect(log.slice(0, 4)).toEqual(["log", "--no-ext-diff", "--no-textconv", "--no-show-signature"]);
		expect(log).toContain("--max-count=3");
		expect(log).toContain("--fixed-strings");
		expect(log).toContain("--grep=fix");
		expect(log).toContain("-Sneedle");
		expect(log.slice(-4)).toEqual(["--end-of-options", "HEAD~2", "--", "src/a.ts"]);
		expect(args({ command: "log", base: "v1", rev: "v2" }).slice(-2)).toEqual(["--end-of-options", "v1..v2"]);
		expect(args({ command: "show", rev: "HEAD", stat: true })).toEqual(["show", "--no-ext-diff", "--no-textconv", "--no-show-signature", "--stat", "--end-of-options", "HEAD"]);
		expect(args({ command: "show", rev: "HEAD", file: "src/a.ts" })).toEqual(["show", "--no-ext-diff", "--no-textconv", "--end-of-options", "HEAD:src/a.ts"]);
		expect(args({ command: "diff" })).toEqual(["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "--end-of-options", "HEAD"]);
		expect(args({ command: "diff", base: "main", rev: "topic", paths: ["a"], stat: true })).toEqual([
			"diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "--stat", "--end-of-options", "main", "topic", "--", "a",
		]);
		// blame reads paths after `--end-of-options --` as revisions, so it has none and relies on the revision check.
		expect(args({ command: "blame", file: "a.ts", rev: "HEAD", lines: [2, 4] })).toEqual(["blame", "--no-textconv", "-L", "2,4", "HEAD", "--", "a.ts"]);
		expect(args({ command: "log" })).toContain(`--max-count=${GIT_QUERY_LIMITS.logDefault}`);
	});

	test("the whole argv starts with the global safety options and binds the root", () => {
		const argv = gitQueryArgv("/repo", ["status"]);
		expect(argv.slice(0, 1 + GIT_GLOBAL_ARGS.length)).toEqual(["git", ...GIT_GLOBAL_ARGS]);
		for (const flag of ["--no-optional-locks", "--literal-pathspecs", "core.fsmonitor=false", "diff.autoRefreshIndex=false", "log.showSignature=false"]) {
			expect(argv).toContain(flag);
		}
		expect(argv.slice(-3)).toEqual(["-C", "/repo", "status"]);
	});

	test("a revision cannot be an option, a range, a blob path or carry spaces", () => {
		for (const rev of ["-p", "--output=/tmp/x", "a..b", "HEAD:secret", "HEAD x", "HEAD\nx", "", "x".repeat(201)]) {
			expect(refused({ command: "log", rev })).not.toBe("");
			expect(refused({ command: "blame", file: "a", rev })).not.toBe("");
		}
		expect(refused({ command: "diff", base: "--cached" })).toContain("'-'");
		// Reflog and ancestry forms are fine.
		expect(args({ command: "show", rev: "HEAD@{1}~2^" })).toContain("HEAD@{1}~2^");
	});

	test("a path stays inside the tree and away from .git and .omp", () => {
		for (const bad of ["/etc/passwd", "../x", "a/../../x", "~/x", "C:/x", ".git/config", "a/.omp/b", "a//b", "a\\b", "a:b"]) {
			expect(refused({ command: "log", paths: [bad] })).not.toBe("");
			expect(refused({ command: "show", rev: "HEAD", file: bad })).not.toBe("");
		}
		expect(refused({ command: "status", paths: Array.from({ length: GIT_QUERY_LIMITS.paths + 1 }, (_, i) => `p${i}`) })).toContain(String(GIT_QUERY_LIMITS.paths));
	});

	test("a field the command does not read is refused, and the bounded forms hold", () => {
		expect(refused({ command: "status", rev: "HEAD" })).toContain("rev");
		expect(refused({ command: "blame", file: "a", paths: ["b"] })).toContain("paths");
		expect(refused({ command: "log", patch: true, limit: GIT_QUERY_LIMITS.patchLogMax + 1 })).toContain(String(GIT_QUERY_LIMITS.patchLogMax));
		expect(args({ command: "log", patch: true, limit: GIT_QUERY_LIMITS.patchLogMax })).toContain("--patch");
		expect(refused({ command: "log", limit: 0 })).not.toBe("");
		expect(refused({ command: "log", base: "a" })).toContain("rev");
		expect(refused({ command: "diff", rev: "a" })).toContain("base");
		expect(refused({ command: "show" })).toContain("rev");
		expect(refused({ command: "show", rev: "HEAD", file: "a", stat: true })).not.toBe("");
		expect(refused({ command: "blame" })).toContain("file");
		expect(refused({ command: "blame", file: "a", lines: [5, 2] })).not.toBe("");
		expect(refused({ command: "log", grep: "a\u0000b" })).not.toBe("");
	});
});

describe("storm_git is a read tool", () => {
	test("a definition that lists it stays read-only, and the automatic director may call it", () => {
		expect(READ_ONLY_TOOLS[STORM_GIT_TOOL]).toBe(true);
		expect(toolCapability(["read", "grep", STORM_GIT_TOOL]).readOnly).toBe(true);
		expect(supervisorToolBlock(STORM_GIT_TOOL, { command: "log" })).toBeUndefined();
		expect(supervisorToolBlock(STORM_GIT_TOOL, { command: "log" }, undefined, true)).toBeUndefined();
	});
});

const git = (root: string, ...rest: string[]): string =>
	execFileSync("git", ["-C", root, ...rest], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root } });

describe("storm_git on a real repository", () => {
	let root: string;
	let marker: string;

	beforeEach(async () => {
		root = await mkdtemp(path.join(tmpdir(), "storm-git-"));
		marker = path.join(root, "..", `${path.basename(root)}-ran`);
		git(root, "init", "-q", "-b", "main");
		git(root, "config", "user.email", "storm@example.invalid");
		git(root, "config", "user.name", "Storm Test");
		git(root, "config", "commit.gpgsign", "false");
		await writeFile(path.join(root, "a.txt"), "one\ntwo\nthree\n");
		git(root, "add", "a.txt");
		git(root, "commit", "-q", "-m", "first");
		await writeFile(path.join(root, "a.txt"), "one\ntwo\nthree\nfour\n");
		git(root, "commit", "-q", "-am", "second adds four");
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
		await rm(marker, { force: true });
	});

	/** A program that leaves a mark when anything runs it. */
	async function trap(): Promise<string> {
		const script = path.join(root, "..", `${path.basename(root)}-trap.sh`);
		await writeFile(script, `#!/bin/sh\ntouch '${marker}'\ncat "$@" 2>/dev/null\nexit 0\n`);
		await chmod(script, 0o755);
		return script;
	}

	test("log, show and blame answer from history", async () => {
		const log = await runGitQuery(root, { command: "log" });
		expect(log.ok).toBe(true);
		expect(log.text).toContain("second adds four");
		expect(log.text).toContain("first");
		expect(log.text.split("\n")[1]).toMatch(/^종료 코드 0 · 출력 /u);
		const shown = await runGitQuery(root, { command: "show", rev: "HEAD~1", file: "a.txt" });
		expect(shown.text).toContain("three");
		expect(shown.text).not.toContain("four");
		const blame = await runGitQuery(root, { command: "blame", file: "a.txt", lines: [4, 4] });
		expect(blame.ok).toBe(true);
		expect(blame.text).toContain("four");
		const picked = await runGitQuery(root, { command: "log", pickaxe: "four" });
		expect(picked.text).toContain("second adds four");
		expect(picked.text).not.toContain(" first");
	});

	test("status and diff on a dirty tree leave .git/index exactly as it was", async () => {
		await writeFile(path.join(root, "a.txt"), "changed\n");
		await writeFile(path.join(root, "new.txt"), "new\n");
		const index = path.join(root, ".git", "index");
		const before = { bytes: await readFile(index), mtime: (await stat(index)).mtimeMs };
		// Make the index's stat data stale so a refreshing git would rewrite it.
		await new Promise(resolve => setTimeout(resolve, 20));
		const status = await runGitQuery(root, { command: "status" });
		expect(status.text).toContain(" M a.txt");
		expect(status.text).toContain("?? new.txt");
		const diff = await runGitQuery(root, { command: "diff" });
		expect(diff.text).toContain("+changed");
		expect(await readFile(index)).toEqual(before.bytes);
		expect((await stat(index)).mtimeMs).toBe(before.mtime);
		expect(existsSync(path.join(root, ".git", "index.lock"))).toBe(false);
	});

	test("an fsmonitor hook, an external diff driver and a textconv filter never run", async () => {
		const script = await trap();
		git(root, "config", "core.fsmonitor", script);
		git(root, "config", "diff.external", script);
		git(root, "config", "diff.conv.textconv", script);
		await writeFile(path.join(root, ".gitattributes"), "*.txt diff=conv\n");
		await writeFile(path.join(root, "a.txt"), "dirty\n");
		for (const query of [
			{ command: "status" },
			{ command: "diff" },
			{ command: "diff", base: "HEAD~1", rev: "HEAD" },
			{ command: "log", patch: true, limit: 2 },
			{ command: "show", rev: "HEAD" },
			{ command: "blame", file: "a.txt" },
		] satisfies GitQuery[]) {
			const result = await runGitQuery(root, query);
			expect(result.ok).toBe(true);
			expect(existsSync(marker)).toBe(false);
		}
	});

	test("a long answer shows its head and says it was cut", async () => {
		const lines = Array.from({ length: GIT_QUERY_LIMITS.outputLines + 50 }, (_, i) => `line ${i + 1}`).join("\n");
		await writeFile(path.join(root, "big.txt"), `${lines}\n`);
		git(root, "add", "big.txt");
		git(root, "commit", "-q", "-m", "big");
		const result = await runGitQuery(root, { command: "show", rev: "HEAD", file: "big.txt" });
		expect(result.ok).toBe(true);
		expect(result.text).toContain("line 1\n");
		expect(result.text).toContain(`line ${GIT_QUERY_LIMITS.outputLines}`);
		expect(result.text).not.toContain(`line ${GIT_QUERY_LIMITS.outputLines + 1}\n`);
		expect(result.text).toContain("앞부분만 보입니다");
		const wide = "x".repeat(GIT_QUERY_LIMITS.outputBytes + 1_000);
		await writeFile(path.join(root, "wide.txt"), `${wide}\n`);
		git(root, "add", "wide.txt");
		git(root, "commit", "-q", "-m", "wide");
		const cut = await runGitQuery(root, { command: "show", rev: "HEAD", file: "wide.txt" });
		expect(cut.text).toContain("앞부분만 보입니다");
		expect(cut.text.length).toBeLessThan(GIT_QUERY_LIMITS.outputBytes + 1_000);
	});

	test("a failing query names its exit code and git's own words; a refused one runs nothing", async () => {
		const missing = await runGitQuery(root, { command: "show", rev: "no-such-ref" });
		expect(missing.ok).toBe(false);
		expect(missing.text).toContain("종료 코드 128");
		const refusedQuery = await runGitQuery(root, { command: "log", rev: "--all" });
		expect(refusedQuery.ok).toBe(false);
		expect(refusedQuery.line).toBeUndefined();
		expect(refusedQuery.text).toContain("실행하지 않았습니다");
	});
});
