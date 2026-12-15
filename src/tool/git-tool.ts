/**
 * `storm_git`: a read-only git query that Storm runs itself, for the director and for its workers alike. The model never
 * writes an argument list: it names a command and fills typed fields, and Storm builds the whole argv from fixed parts.
 * The process runs without a shell, with index refresh, optional locks, the fsmonitor hook, external diff drivers,
 * textconv filters and signature checks all off, so it neither writes the work tree or `.git/index` nor starts a program
 * the repository's config names for those steps. It is listed with the read-only tools (`READ_ONLY_TOOLS`): a read lane
 * that carries it stays a read lane and reserves nothing in the write order.
 *
 * What it does not cover (docs/pre-plan-exploration.md §3.1): a clean filter set by the user's git config or
 * `.gitattributes` (LFS, for one) runs when `status` or `diff` compares the work tree, as it does for Storm's own tree
 * reads (`treeAgainst`); and a git that does not know `GIT_NO_LAZY_FETCH` may fetch missing objects of a partial clone.
 */
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import type { ZodLikeSchema } from "@oh-my-pi/omptype/zod";
import { withJosa } from "../josa.ts";
import { runBoundedProcess } from "../runtime/checks.ts";

export const STORM_GIT_TOOL = "storm_git";

export const GIT_COMMANDS = ["status", "log", "show", "diff", "blame"] as const;
export type GitCommand = (typeof GIT_COMMANDS)[number];

export const GIT_QUERY_LIMITS = Object.freeze({
	/** Characters of one revision (`rev`, `base`). */
	revChars: 200,
	/** Characters of one path. */
	pathChars: 1_024,
	paths: 16,
	/** Characters of a `grep` or `pickaxe` string. */
	textChars: 200,
	logDefault: 20,
	logMax: 200,
	/** The most commits a `log` with patches may list. */
	patchLogMax: 5,
	/** Output shown: its first bytes and lines (omp's own read bound is 50 KiB). */
	outputBytes: 48 * 1024,
	outputLines: 1_000,
	/** Error output shown when git fails. */
	errorBytes: 4 * 1024,
	timeoutMs: 10_000,
});

export interface GitQuery {
	command: GitCommand;
	rev?: string | undefined;
	base?: string | undefined;
	paths?: readonly string[] | undefined;
	limit?: number | undefined;
	grep?: string | undefined;
	pickaxe?: string | undefined;
	patch?: boolean | undefined;
	stat?: boolean | undefined;
	file?: string | undefined;
	lines?: readonly number[] | undefined;
}

/**
 * The options every query starts with. `--literal-pathspecs` reads a path as a path, never as pathspec magic;
 * `--no-optional-locks` and `diff.autoRefreshIndex=false` keep `status` and `diff` from rewriting `.git/index`;
 * `core.fsmonitor=false` keeps the configured fsmonitor hook from running; `log.showSignature=false` keeps gpg out.
 */
export const GIT_GLOBAL_ARGS: readonly string[] = [
	"--no-pager",
	"--literal-pathspecs",
	"--no-optional-locks",
	"-c", "core.fsmonitor=false",
	"-c", "diff.autoRefreshIndex=false",
	"-c", "log.showSignature=false",
	"-c", "color.ui=false",
	"-c", "core.quotePath=false",
];

/** The environment every query adds: no optional locks, no lazy fetch of a partial clone, no prompt, no pager. */
export const GIT_ENV: Readonly<Record<string, string>> = Object.freeze({
	GIT_OPTIONAL_LOCKS: "0",
	GIT_NO_LAZY_FETCH: "1",
	GIT_TERMINAL_PROMPT: "0",
	GIT_PAGER: "cat",
});

const DIFF_SAFETY = ["--no-ext-diff", "--no-textconv"] as const;
const LOG_FORMAT = ["--format=%h %ad %an %s", "--date=short"] as const;
/** A revision: an object name, a ref, a reflog entry or an ancestry suffix. No range (`..`), no blob path (`:`). */
const REV = /^[A-Za-z0-9_./@{}~^+-]+$/u;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const UNSAFE_PATH = /[<>:"|?*\\]/u;

export type GitArgv = { ok: true; args: string[] } | { ok: false; reason: string };

function revProblem(value: string, field: string): string | undefined {
	if (value === "" || value.length > GIT_QUERY_LIMITS.revChars) return `${withJosa(field, "은/는")} 1~${GIT_QUERY_LIMITS.revChars}자여야 합니다.`;
	if (value.startsWith("-")) return `${withJosa(field, "은/는")} '-'로 시작할 수 없습니다.`;
	if (!REV.test(value)) return `${field}에는 영문·숫자와 . _ / @ { } ~ ^ + - 만 쓸 수 있습니다(공백, ':' 없이).`;
	if (value.includes("..")) return `${field}에 범위(..)를 쓸 수 없습니다. 범위의 앞쪽은 base로 주세요.`;
	return undefined;
}

/** A work-tree-relative path under the same rules as a result's evidence path: no escape, no `.git` or `.omp`. */
function pathProblem(value: string, field: string): string | undefined {
	if (value === "" || value.length > GIT_QUERY_LIMITS.pathChars || value.trim() !== value) return `${withJosa(field, "이/가")} 비었거나 너무 깁니다.`;
	if (CONTROL.test(value) || UNSAFE_PATH.test(value)) return `${field}에 쓸 수 없는 문자가 있습니다.`;
	if (value.startsWith("/") || value.startsWith("~") || /^[A-Za-z]:/u.test(value)) return `${withJosa(field, "은/는")} 작업 트리 상대 경로여야 합니다.`;
	for (const segment of value.split("/")) {
		if (segment === "" || segment === "." || segment === "..") return `${field}에 빈 칸이나 '.', '..' 구간이 있습니다.`;
		if (segment === ".git" || segment === ".omp") return `${withJosa(field, "은/는")} .git이나 .omp를 가리킬 수 없습니다.`;
	}
	return undefined;
}

function textProblem(value: string, field: string): string | undefined {
	if (value === "" || value.length > GIT_QUERY_LIMITS.textChars) return `${withJosa(field, "은/는")} 1~${GIT_QUERY_LIMITS.textChars}자여야 합니다.`;
	if (CONTROL.test(value)) return `${field}에 제어 문자가 있습니다.`;
	return undefined;
}

/** The fields a command reads; any other field given is refused, so a query never means less than it says. */
const FIELDS: Readonly<Record<GitCommand, readonly (keyof GitQuery)[]>> = {
	status: ["paths"],
	log: ["rev", "base", "paths", "limit", "grep", "pickaxe", "patch"],
	show: ["rev", "paths", "patch", "stat", "file"],
	diff: ["rev", "base", "paths", "stat"],
	blame: ["rev", "file", "lines"],
};

/**
 * The argument list after `git` for one query, or why there is none. Revisions follow `--end-of-options` and paths
 * follow `--`; `blame` reads the paths after `--end-of-options --` as revisions, so it relies on the revision check.
 */
export function gitQueryArgs(query: GitQuery): GitArgv {
	const command = query.command;
	if (!GIT_COMMANDS.includes(command)) return { ok: false, reason: `command는 ${GIT_COMMANDS.join(", ")} 중 하나여야 합니다.` };
	const allowed = new Set<keyof GitQuery>(["command", ...FIELDS[command]]);
	for (const [key, value] of Object.entries(query) as [keyof GitQuery, unknown][]) {
		if (value !== undefined && !allowed.has(key)) return { ok: false, reason: `${command}에는 ${withJosa(key, "을/를")} 쓰지 않습니다(쓸 수 있는 필드: ${FIELDS[command].join(", ") || "없음"}).` };
	}
	for (const [field, value] of [["rev", query.rev], ["base", query.base]] as const) {
		if (value === undefined) continue;
		const problem = revProblem(value, field);
		if (problem !== undefined) return { ok: false, reason: problem };
	}
	const paths = query.paths ?? [];
	if (paths.length > GIT_QUERY_LIMITS.paths) return { ok: false, reason: `paths는 ${GIT_QUERY_LIMITS.paths}개까지입니다.` };
	for (const value of paths) {
		const problem = pathProblem(value, "paths의 경로");
		if (problem !== undefined) return { ok: false, reason: problem };
	}
	if (query.file !== undefined) {
		const problem = pathProblem(query.file, "file");
		if (problem !== undefined) return { ok: false, reason: problem };
	}
	for (const [field, value] of [["grep", query.grep], ["pickaxe", query.pickaxe]] as const) {
		if (value === undefined) continue;
		const problem = textProblem(value, field);
		if (problem !== undefined) return { ok: false, reason: problem };
	}
	const revs = (...values: (string | undefined)[]): string[] => {
		const given = values.filter((value): value is string => value !== undefined);
		return given.length === 0 ? [] : ["--end-of-options", ...given];
	};
	const tail = paths.length === 0 ? [] : ["--", ...paths];

	switch (command) {
		case "status":
			return { ok: true, args: ["status", "--porcelain=v1", "-b", "--ignore-submodules=dirty", ...(paths.length === 0 ? [] : ["--", ...paths])] };
		case "log": {
			const limit = query.limit ?? GIT_QUERY_LIMITS.logDefault;
			if (!Number.isSafeInteger(limit) || limit < 1 || limit > GIT_QUERY_LIMITS.logMax) return { ok: false, reason: `limit는 1~${GIT_QUERY_LIMITS.logMax}이어야 합니다.` };
			if (query.patch === true && limit > GIT_QUERY_LIMITS.patchLogMax) {
				return { ok: false, reason: `patch가 있는 log는 limit ${GIT_QUERY_LIMITS.patchLogMax} 이하로만 봅니다.` };
			}
			if (query.base !== undefined && query.rev === undefined) return { ok: false, reason: "base를 주면 rev도 주세요(base..rev)." };
			const range = query.base === undefined ? revs(query.rev) : ["--end-of-options", `${query.base}..${query.rev}`];
			return {
				ok: true,
				args: [
					"log",
					...DIFF_SAFETY,
					"--no-show-signature",
					`--max-count=${limit}`,
					...LOG_FORMAT,
					...(query.grep === undefined ? [] : ["--fixed-strings", `--grep=${query.grep}`]),
					...(query.pickaxe === undefined ? [] : [`-S${query.pickaxe}`]),
					...(query.patch === true ? ["--patch"] : []),
					...range,
					...tail,
				],
			};
		}
		case "show": {
			if (query.rev === undefined) return { ok: false, reason: "show에는 rev가 필요합니다." };
			if (query.file !== undefined) {
				if (query.stat === true || query.patch !== undefined || paths.length > 0) return { ok: false, reason: "file이 있으면 stat, patch, paths 없이 그 파일 내용만 봅니다." };
				return { ok: true, args: ["show", ...DIFF_SAFETY, "--end-of-options", `${query.rev}:${query.file}`] };
			}
			const body = query.stat === true ? ["--stat"] : query.patch === false ? ["--no-patch"] : [];
			return { ok: true, args: ["show", ...DIFF_SAFETY, "--no-show-signature", ...body, ...revs(query.rev), ...tail] };
		}
		case "diff": {
			if (query.rev !== undefined && query.base === undefined) return { ok: false, reason: "rev를 주면 base도 주세요. base만 주면 그 커밋과 작업 트리를 비교합니다." };
			const range = query.base === undefined ? ["--end-of-options", "HEAD"] : revs(query.base, query.rev);
			return { ok: true, args: ["diff", ...DIFF_SAFETY, "--ignore-submodules=dirty", ...(query.stat === true ? ["--stat"] : []), ...range, ...tail] };
		}
		case "blame": {
			if (query.file === undefined) return { ok: false, reason: "blame에는 file이 필요합니다." };
			const lines = query.lines;
			let range: string[] = [];
			if (lines !== undefined) {
				const [start, end] = lines;
				if (lines.length !== 2 || start === undefined || end === undefined || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
					return { ok: false, reason: "lines는 [시작, 끝] 두 수이고 1 ≤ 시작 ≤ 끝이어야 합니다." };
				}
				range = ["-L", `${start},${end}`];
			}
			return { ok: true, args: ["blame", "--no-textconv", ...range, ...(query.rev === undefined ? [] : [query.rev]), "--", query.file] };
		}
	}
}

/** The whole argv Storm runs for one query in `root`. */
export function gitQueryArgv(root: string, args: readonly string[]): string[] {
	return ["git", ...GIT_GLOBAL_ARGS, "-C", root, ...args];
}

/** The query as one readable line: the subcommand and its arguments, without the fixed safety prefix. */
export function gitQueryLine(args: readonly string[]): string {
	return ["git", ...args.map(arg => (/^[A-Za-z0-9_./@{}~^+=,:%-]+$/u.test(arg) ? arg : JSON.stringify(arg)))].join(" ");
}

/** The first `maxLines` lines of `text`, and whether any were dropped. */
function headLines(text: string, maxLines: number): { text: string; cut: boolean } {
	let index = -1;
	for (let line = 0; line < maxLines; line++) {
		index = text.indexOf("\n", index + 1);
		if (index === -1) return { text, cut: false };
	}
	return index === text.length - 1 ? { text, cut: false } : { text: text.slice(0, index + 1), cut: true };
}

const kib = (bytes: number): string => `${(bytes / 1024).toFixed(1)}KiB`;

export interface GitQueryResult {
	ok: boolean;
	text: string;
	exitCode: number | null;
	/** What ran, without the safety prefix; absent when the query was refused before running. */
	line?: string;
	/** The arguments after `git` and its safety prefix; absent when the query was refused before running. */
	args?: string[];
	/** Only the head of the output is shown. */
	cut?: boolean;
}

/** Lines before the git output in a successful result: the query line and the exit/size line. */
export const GIT_HEADER_LINES = 2;

/** The git output of a successful result's text, without its header lines; line 1 is git's first line. */
export function gitOutputBody(text: string): string {
	const lines = text.split("\n").slice(GIT_HEADER_LINES);
	const body = lines.join("\n");
	return body === "(출력 없음)" ? "" : `${body}\n`;
}

/** Runs one query in `root` and renders the result for the model. Never throws. */
export async function runGitQuery(root: string, query: GitQuery, signal?: AbortSignal): Promise<GitQueryResult> {
	const built = gitQueryArgs(query);
	if (!built.ok) return { ok: false, text: `[storm_git] 실행하지 않았습니다: ${built.reason}`, exitCode: null };
	const line = gitQueryLine(built.args);
	const result = await runBoundedProcess({
		argv: gitQueryArgv(root, built.args),
		cwd: root,
		timeoutMs: GIT_QUERY_LIMITS.timeoutMs,
		outputLimitBytes: GIT_QUERY_LIMITS.outputBytes,
		keep: "head",
		env: GIT_ENV,
		...(signal === undefined ? {} : { signal }),
	});
	if (result.status === "spawn-error") {
		return { ok: false, text: `[storm_git] git을 실행하지 못했습니다${result.note === undefined ? "" : `: ${result.note}`}.`, exitCode: null, line };
	}
	if (result.status === "timed-out") {
		return { ok: false, text: `[storm_git] ${line}\n${GIT_QUERY_LIMITS.timeoutMs / 1000}초 안에 끝나지 않아 멈췄습니다. 범위(paths, limit, base)를 좁혀 다시 조회하세요.`, exitCode: result.exitCode, line };
	}
	if (result.status === "cancelled") return { ok: false, text: `[storm_git] ${line}\n취소되었습니다.`, exitCode: result.exitCode, line };
	const stderr = result.stderr.tail.slice(0, GIT_QUERY_LIMITS.errorBytes).trim();
	if (result.exitCode !== 0) {
		const old = /end-of-options/u.test(stderr) ? " 이 git은 --end-of-options를 모르는 옛 버전(2.24 미만)이라 조회하지 못했습니다." : "";
		return { ok: false, text: `[storm_git] ${line}\n종료 코드 ${result.exitCode ?? "없음"}.${old}${stderr === "" ? "" : `\n${stderr}`}`, exitCode: result.exitCode, line };
	}
	const shown = headLines(result.stdout.tail, GIT_QUERY_LIMITS.outputLines);
	const cut = result.stdout.truncated || shown.cut;
	const size = cut
		? `출력 ${kib(result.stdout.totalBytes)} 중 앞부분만 보입니다(최대 ${kib(GIT_QUERY_LIMITS.outputBytes)}·${GIT_QUERY_LIMITS.outputLines}줄). 범위를 좁혀 다시 조회하세요.`
		: `출력 ${kib(result.stdout.totalBytes)}`;
	const body = shown.text === "" ? "(출력 없음)" : shown.text.replace(/\n$/u, "");
	return { ok: true, text: `[storm_git] ${line}\n종료 코드 0 · ${size}\n${body}`, exitCode: 0, line, args: [...built.args], cut };
}

type Zod = ExtensionAPI["zod"];
export type GitToolSchema = ZodLikeSchema<GitQuery>;

export interface GitToolDetails {
	command: GitCommand;
	ok: boolean;
	exitCode: number | null;
	line?: string;
	/** What ran after `git` (no safety prefix): a sealed source's origin. */
	args?: string[];
	cut?: boolean;
}

const DESCRIPTION = `Read-only git query that Storm runs without a shell: status, log, show, diff, blame. It never changes the work tree or the index. Fill the fields; there are no raw arguments.
- status {paths?}: porcelain status.
- log {rev?, base?, paths?, limit?, grep?, pickaxe?, patch?}: one line per commit; base..rev for a range; patch needs limit <= ${GIT_QUERY_LIMITS.patchLogMax}.
- show {rev, paths?, stat?, patch?} or {rev, file}: a commit, or a file's content at rev.
- diff {base?, rev?, paths?, stat?}: HEAD vs the work tree, base vs the work tree, or base vs rev.
- blame {file, rev?, lines?}.
Output shows its first ${GIT_QUERY_LIMITS.outputLines} lines.`;

function gitParams(z: Zod): GitToolSchema {
	return z
		.object({
			command: z.enum(GIT_COMMANDS).describe("git subcommand"),
			rev: z.string().max(GIT_QUERY_LIMITS.revChars).optional().describe("revision: log start, show target, blame base, diff end"),
			base: z.string().max(GIT_QUERY_LIMITS.revChars).optional().describe("range start for log/diff (base..rev)"),
			paths: z.array(z.string().min(1).max(GIT_QUERY_LIMITS.pathChars)).max(GIT_QUERY_LIMITS.paths).optional().describe("work-tree-relative paths"),
			limit: z.number().int().min(1).max(GIT_QUERY_LIMITS.logMax).optional().describe(`log: commits (default ${GIT_QUERY_LIMITS.logDefault})`),
			grep: z.string().min(1).max(GIT_QUERY_LIMITS.textChars).optional().describe("log: fixed string in the message"),
			pickaxe: z.string().min(1).max(GIT_QUERY_LIMITS.textChars).optional().describe("log: commits that add or remove this string"),
			patch: z.boolean().optional().describe("log/show: include the patch"),
			stat: z.boolean().optional().describe("show/diff: per-file line counts only"),
			file: z.string().min(1).max(GIT_QUERY_LIMITS.pathChars).optional().describe("show: file content at rev; blame: the file"),
			lines: z.array(z.number().int().min(1)).min(2).max(2).optional().describe("blame: [start, end]"),
		})
		.strict() as unknown as GitToolSchema;
}

/**
 * The tool. It runs where the calling session works (`ctx.cwd`): the director's tree, a shared worker's tree, or an
 * isolated worker's own checkout. It opens no run and adds nothing to one.
 */
export function createGitTool(z: Zod): ToolDefinition<GitToolSchema, GitToolDetails> {
	return {
		name: STORM_GIT_TOOL,
		label: "Storm git",
		description: DESCRIPTION,
		parameters: gitParams(z),
		// Top-level like the read tools it stands beside: a worker without bash reaches git history only through it.
		loadMode: "essential",
		// Off until a Storm project's main session turns it on; a worker gets it from its definition's tool list.
		defaultInactive: true,
		approval: "read",
		async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionContext) {
			const result = await runGitQuery(ctx.cwd, params, signal);
			return {
				content: [{ type: "text", text: result.text }],
				details: {
					command: params.command,
					ok: result.ok,
					exitCode: result.exitCode,
					...(result.line === undefined ? {} : { line: result.line }),
					...(result.args === undefined ? {} : { args: result.args }),
					...(result.cut === true ? { cut: true } : {}),
				},
			};
		},
	};
}
