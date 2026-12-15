/**
 * Sealed sources (docs/pre-plan-exploration.md §4): what a managed worker saw from outside the work tree, kept as it
 * saw it so an answer can cite it and a later check can re-read the same bytes without asking the outside again.
 *
 * A seal is two files under the session store, never the target tree: `<state>/sources/<runId>/<id>.txt` (the body,
 * at most `SOURCE_LIMITS.sourceBytes`, cut on a whole character) and `<id>.json` (who sealed it and where it came
 * from). Both are written atomically with mode 0600. The body's sha256 is in the metadata, so a seal changed on disk
 * is not a seal. Nothing here fetches, runs or judges anything: the caller hands over what the host already returned.
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { serialized } from "../fsutil.ts";
import { wholeUtf8Prefix } from "./checks.ts";
import { sessionStateDir } from "../session-scope.ts";
import { quote } from "./contract-text.ts";
import { sharedMap } from "./thread-state.ts";

/** The run id shape `run.ts` stores as a file name; kept here so the evidence reader does not import the ledger. */
const isRunId = (value: string): boolean => /^run-[0-9A-Za-z-]+$/u.test(value);

export const SOURCE_SCHEMA = "storm.source/v1";
export const SOURCE_SCHEME = "source://";
/** `s` and ten lowercase hex digits. */
export const SOURCE_ID_RE = /^s[0-9a-f]{10}$/u;

export interface SourceLimits {
	sourceBytes: number;
	runSources: number;
	runBytes: number;
	sessionBytes: number;
	keepRuns: number;
	labelChars: number;
}

export const SOURCE_LIMITS: Readonly<SourceLimits> = Object.freeze({
	/** One body; the evidence reader's own file bound, so a cited seal is read whole. */
	sourceBytes: 256 * 1024,
	runSources: 64,
	runBytes: 8 * 1024 * 1024,
	sessionBytes: 32 * 1024 * 1024,
	/** Finished runs whose seals stay besides the open one. */
	keepRuns: 3,
	/** Longest URL or command shown in a notice, a packet or the status. */
	labelChars: 120,
});

export type SourceKind = "git" | "web" | "search" | "shell";
export const SOURCE_KINDS: readonly SourceKind[] = ["git", "web", "search", "shell"];

/** Where a seal came from. Only the fields of its kind are present. */
export interface SourceOrigin {
	/** git: the argv Storm built (after `git`). */
	argv?: string[];
	/** shell: the command string the worker ran. */
	command?: string;
	/** git, shell: the exit code the host reported; null when it reported none. */
	exitCode?: number | null;
	/** web: the address the worker asked for and the one the page came from after redirects. */
	url?: string;
	finalUrl?: string;
	contentType?: string;
	/** search: the query and the provider/model omp reported. */
	query?: string;
	provider?: string;
	model?: string;
}

export interface SourceMeta {
	schema: typeof SOURCE_SCHEMA;
	id: string;
	kind: SourceKind;
	runId: string;
	lane: string;
	/** The host agent id of the worker that saw it: only its own answers may cite it. */
	agentId: string;
	capturedAt: string;
	sha256: string;
	bytes: number;
	lines: number;
	/** The body is a head: the host cut what the worker saw, or the seal bound cut what Storm kept. */
	truncated: boolean;
	origin: SourceOrigin;
	/** The run this seal was first written in, when a continued run carried it over with an accepted answer. */
	carriedFrom?: string;
	/** The host cut long lines at a column bound and no whole copy was kept: a line may end early, so none is matched by machine. */
	columnCut?: true;
}

export type SealOutcome =
	| { kind: "sealed"; meta: SourceMeta }
	| { kind: "full"; reason: string }
	| { kind: "failed"; reason: string };

export type SourceRead =
	/** `issued`: this process wrote (or carried) exactly this metadata; see `sourceReader`. */
	| { kind: "source"; meta: SourceMeta; content: string; file: string; issued: boolean }
	| { kind: "absent" }
	| { kind: "invalid"; reason: string };

/** Reads one seal of a run for its cited id; the caller binds the run and the worker. */
export type SourceReader = (id: string) => Promise<SourceRead>;

const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const DIGEST = /^[0-9a-f]{64}$/u;

export const sourcesRoot = (sessionDir: string): string => path.join(sessionStateDir(sessionDir), "sources");

function runSourcesDir(sessionDir: string, runId: string): string {
	if (!isRunId(runId)) throw new Error("실행 ID가 올바르지 않습니다");
	return path.join(sourcesRoot(sessionDir), runId);
}

/** The body file of one seal; the reviewer reads this path. */
export function sourceFile(sessionDir: string, runId: string, id: string): string {
	if (!SOURCE_ID_RE.test(id)) throw new Error("출처 id가 올바르지 않습니다");
	return path.join(runSourcesDir(sessionDir, runId), `${id}.txt`);
}

/**
 * The id of one sealed result: the run, the worker, the tool call and what was sealed (`content`, a digest of kind,
 * origin and body). A host may reuse a call id within one worker (a provider that numbers calls per turn), so the call
 * id alone could hand a later result an earlier seal; the same result sealed twice names the same seal.
 */
export function sourceId(runId: string, agentId: string, toolCallId: string, content: string): string {
	return `s${sha256(JSON.stringify([SOURCE_SCHEMA, runId, agentId, toolCallId, content])).slice(0, 10)}`;
}

/** What `sourceId` binds besides who sealed it: kind, origin and the body's digest. */
export function sealedContent(kind: SourceKind, origin: SourceOrigin, bodySha256: string): string {
	return sha256(JSON.stringify([kind, origin, bodySha256]));
}

export const sourceRef = (id: string): string => `${SOURCE_SCHEME}${id}`;

/** The id of an exact `source://<id>` reference, or undefined for anything else. */
export function parseSourceRef(value: unknown): string | undefined {
	if (typeof value !== "string" || !value.startsWith(SOURCE_SCHEME)) return undefined;
	const id = value.slice(SOURCE_SCHEME.length);
	return SOURCE_ID_RE.test(id) ? id : undefined;
}

/** `text` within `maxBytes`, cut on a whole UTF-8 character. */
export function capBody(text: string, maxBytes: number = SOURCE_LIMITS.sourceBytes): { text: string; cut: boolean } {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= maxBytes) return { text, cut: false };
	return { text: wholeUtf8Prefix(bytes.subarray(0, maxBytes)).toString("utf8"), cut: true };
}

/**
 * Seals this process issued, by metadata file, with the digest of the metadata as written. The store is plain files a
 * worker with a shell can write, and the body digest only catches damage: a worker could write a body and a matching
 * metadata file itself. So a seal counts for its run only when Storm issued exactly that metadata (and so that body)
 * here. A continued run checks the seals it carries over and issues them anew. Shared by every Storm module instance
 * on this thread, as the run's other facts are.
 */
const issued = sharedMap<string, string>("sources.issued");
const issueKey = (metaFile: string): string => path.resolve(metaFile);

/** Longest `where` field (`sourceWhere`): 120 characters, each at most a 12-character escape, and the quotes. */
export const SOURCE_WHERE_MAX = 2048;
/** Longest address a web seal keeps (asked or final). */
const MAX_URL = 16 * 1024;

const countLines = (text: string): number => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

/** Writes `data` to `file` through a temporary file in the same directory, readable by the owner only. */
async function writePrivate(file: string, data: string): Promise<void> {
	const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
	try {
		await fs.writeFile(tmp, data, { mode: 0o600 });
		await fs.rename(tmp, file);
	} catch (error) {
		await fs.rm(tmp, { force: true }).catch(() => undefined);
		throw error;
	}
}

/** What one run's directory holds: seal count and body bytes. A missing directory holds nothing. */
async function runUsage(dir: string): Promise<{ sources: number; bytes: number }> {
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch {
		return { sources: 0, bytes: 0 };
	}
	let sources = 0;
	let bytes = 0;
	for (const name of names) {
		if (!/^s[0-9a-f]{10}\.txt$/u.test(name)) continue;
		sources++;
		bytes += await fs.stat(path.join(dir, name)).then(stat => stat.size, () => 0);
	}
	return { sources, bytes };
}

/** Every seal of the session store: how many and how many body bytes. */
export async function sourceUsage(sessionDir: string): Promise<{ sources: number; bytes: number }> {
	let runs: string[];
	try {
		runs = await fs.readdir(sourcesRoot(sessionDir));
	} catch {
		return { sources: 0, bytes: 0 };
	}
	let sources = 0;
	let bytes = 0;
	for (const run of runs.filter(isRunId)) {
		const usage = await runUsage(path.join(sourcesRoot(sessionDir), run));
		sources += usage.sources;
		bytes += usage.bytes;
	}
	return { sources, bytes };
}

/**
 * Keeps the seals of `keepRunId` and of the `keepRuns` most recently written other runs; older runs' seals go. Then,
 * while the store is over `sessionBytes`, the oldest other run goes too. The open run is never removed here.
 */
export async function pruneSources(sessionDir: string, keepRunId: string | undefined, limits: Readonly<SourceLimits> = SOURCE_LIMITS): Promise<void> {
	const root = sourcesRoot(sessionDir);
	let names: string[];
	try {
		names = await fs.readdir(root);
	} catch {
		return;
	}
	const others: Array<{ dir: string; at: number }> = [];
	for (const name of names.filter(isRunId)) {
		if (name === keepRunId) continue;
		const dir = path.join(root, name);
		const at = await fs.stat(dir).then(stat => stat.mtimeMs, () => 0);
		others.push({ dir, at });
	}
	others.sort((a, b) => b.at - a.at);
	for (const old of others.splice(limits.keepRuns)) await fs.rm(old.dir, { recursive: true, force: true }).catch(() => undefined);
	let total = (await sourceUsage(sessionDir)).bytes;
	while (total > limits.sessionBytes && others.length > 0) {
		const oldest = others.pop()!;
		total -= (await runUsage(oldest.dir)).bytes;
		await fs.rm(oldest.dir, { recursive: true, force: true }).catch(() => undefined);
	}
}

export interface SealInput {
	sessionDir: string;
	runId: string;
	lane: string;
	agentId: string;
	toolCallId: string;
	kind: SourceKind;
	/** What the worker saw (or the host's whole copy of it); cut here to the seal bound. */
	body: string;
	/** The host already cut what the worker saw, or Storm could not read the whole copy. */
	truncated: boolean;
	origin: SourceOrigin;
	/** See `SourceMeta.columnCut`. */
	columnCut?: true;
	now?: number;
}

/**
 * Seals one tool result for one worker of one run. The same tool call seals once: a second call for it returns the
 * seal already written. A run over its count or byte bound seals nothing more (`full`); a write that fails says why
 * and leaves nothing half-written that a reader would take for a seal.
 */
export async function sealSource(input: SealInput, limits: Readonly<SourceLimits> = SOURCE_LIMITS): Promise<SealOutcome> {
	let dir: string;
	try {
		dir = runSourcesDir(input.sessionDir, input.runId);
	} catch (error) {
		return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
	}
	// What the reader would refuse is never written: a seal that cannot be read back would only look like evidence.
	if (input.agentId === "" || originProblem(input.kind, input.origin)) return { kind: "failed", reason: "출처 정보 형식이 올바르지 않습니다" };
	const capped = capBody(input.body, limits.sourceBytes);
	const bodySha = sha256(capped.text);
	const id = sourceId(input.runId, input.agentId, input.toolCallId, sealedContent(input.kind, input.origin, bodySha));
	return serialized(path.resolve(dir), async () => {
		try {
			// The same result sealed again is the seal already issued; a file at that id Storm did not issue is replaced.
			const existing = await readSource(input.sessionDir, input.runId, id);
			if (existing.kind === "source" && existing.issued) return { kind: "sealed", meta: existing.meta };
			const bytes = Buffer.byteLength(capped.text, "utf8");
			const usage = await runUsage(dir);
			if (usage.sources >= limits.runSources) return { kind: "full", reason: `이 실행의 출처가 ${limits.runSources}건에 이르렀습니다` };
			if (usage.bytes + bytes > limits.runBytes) return { kind: "full", reason: `이 실행의 출처가 ${Math.round(limits.runBytes / 1024 / 1024)}MiB에 이르렀습니다` };
			const meta: SourceMeta = {
				schema: SOURCE_SCHEMA,
				id,
				kind: input.kind,
				runId: input.runId,
				lane: input.lane,
				agentId: input.agentId,
				capturedAt: new Date(input.now ?? Date.now()).toISOString(),
				sha256: bodySha,
				bytes,
				lines: countLines(capped.text),
				truncated: input.truncated || capped.cut,
				origin: input.origin,
				...(input.columnCut === true ? { columnCut: true as const } : {}),
			};
			await fs.mkdir(dir, { recursive: true, mode: 0o700 });
			// The body first: metadata is what makes a seal, so a crash between the two leaves no seal at all.
			await writePrivate(path.join(dir, `${id}.txt`), capped.text);
			const metaText = `${JSON.stringify(meta, null, 2)}\n`;
			await writePrivate(path.join(dir, `${id}.json`), metaText);
			issued.set(issueKey(path.join(dir, `${id}.json`)), sha256(metaText));
			await pruneSources(input.sessionDir, input.runId, limits).catch(() => undefined);
			return { kind: "sealed", meta };
		} catch (error) {
			return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
		}
	});
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const optionalString = (value: unknown, max = 4096): boolean => value === undefined || (typeof value === "string" && value.length <= max);
const boundedString = (value: unknown, max: number): boolean => typeof value === "string" && value.length <= max;

function originProblem(kind: SourceKind, origin: unknown): boolean {
	if (!isRecord(origin)) return true;
	const exit = origin.exitCode;
	if (exit !== undefined && exit !== null && !Number.isSafeInteger(exit)) return true;
	if (kind === "git") return !Array.isArray(origin.argv) || origin.argv.length > 64 || !origin.argv.every(part => typeof part === "string" && part.length <= 4096);
	if (kind === "shell") return typeof origin.command !== "string" || origin.command.length > 64 * 1024;
	if (kind === "web") return !boundedString(origin.url, MAX_URL) || !boundedString(origin.finalUrl, MAX_URL) || !optionalString(origin.contentType, 256);
	return !optionalString(origin.query) || !optionalString(origin.provider, 256) || !optionalString(origin.model, 256);
}

function metaOf(value: unknown, runId: string, id: string): SourceMeta | undefined {
	if (!isRecord(value) || value.schema !== SOURCE_SCHEMA || value.id !== id || value.runId !== runId) return undefined;
	if (typeof value.kind !== "string" || !(SOURCE_KINDS as readonly string[]).includes(value.kind)) return undefined;
	if (typeof value.lane !== "string" || typeof value.agentId !== "string" || value.agentId === "") return undefined;
	if (typeof value.capturedAt !== "string" || !Number.isFinite(Date.parse(value.capturedAt))) return undefined;
	if (typeof value.sha256 !== "string" || !DIGEST.test(value.sha256)) return undefined;
	if (!Number.isSafeInteger(value.bytes) || (value.bytes as number) < 0 || (value.bytes as number) > SOURCE_LIMITS.sourceBytes) return undefined;
	if (!Number.isSafeInteger(value.lines) || (value.lines as number) < 0 || typeof value.truncated !== "boolean") return undefined;
	if (originProblem(value.kind as SourceKind, value.origin)) return undefined;
	if (value.carriedFrom !== undefined && (typeof value.carriedFrom !== "string" || !isRunId(value.carriedFrom))) return undefined;
	if (value.columnCut !== undefined && value.columnCut !== true) return undefined;
	return value as unknown as SourceMeta;
}

/**
 * One seal as written: metadata for this run and id, and a body whose bytes still hash to the recorded sha256. A seal
 * that is missing is `absent`; one that cannot be read, is not a regular file or changed since it was written is
 * `invalid` with the cause.
 */
export async function readSource(sessionDir: string, runId: string, id: string): Promise<SourceRead> {
	let file: string;
	try {
		file = sourceFile(sessionDir, runId, id);
	} catch (error) {
		return { kind: "invalid", reason: error instanceof Error ? error.message : String(error) };
	}
	const metaFile = file.replace(/\.txt$/u, ".json");
	let raw: string;
	try {
		const stat = await fs.lstat(metaFile);
		if (!stat.isFile() || stat.size > 1024 * 1024) return { kind: "invalid", reason: "출처 메타데이터가 일반 파일이 아닙니다" };
		raw = await fs.readFile(metaFile, "utf8");
	} catch (error) {
		return (error as { code?: unknown }).code === "ENOENT" ? { kind: "absent" } : { kind: "invalid", reason: "출처 메타데이터를 읽지 못했습니다" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { kind: "invalid", reason: "출처 메타데이터가 JSON이 아닙니다" };
	}
	const meta = metaOf(parsed, runId, id);
	if (meta === undefined) return { kind: "invalid", reason: "출처 메타데이터 형식이 올바르지 않습니다" };
	let body: Buffer;
	try {
		const stat = await fs.lstat(file);
		if (!stat.isFile()) return { kind: "invalid", reason: "출처 본문이 일반 파일이 아닙니다" };
		if (stat.size !== meta.bytes) return { kind: "invalid", reason: "출처 본문 크기가 봉인 당시와 다릅니다" };
		body = await fs.readFile(file);
	} catch (error) {
		return (error as { code?: unknown }).code === "ENOENT" ? { kind: "absent" } : { kind: "invalid", reason: "출처 본문을 읽지 못했습니다" };
	}
	if (sha256(body) !== meta.sha256) return { kind: "invalid", reason: "출처 본문이 봉인 당시와 다릅니다" };
	const isIssued = issued.get(issueKey(metaFile)) === sha256(raw);
	return { kind: "source", meta, content: body.toString("utf8"), file, issued: isIssued };
}

/**
 * A reader of one run's seals. With `agentId`, a seal another worker wrote reads as absent: an answer cites only what
 * its own worker saw.
 */
/**
 * A run's seals as evidence. Only seals this process issued count (`anyWriter` reads what is on disk, for the one
 * place that trusts the store as written: checking an earlier run's seals before carrying them into a continued run).
 * With `agentId`, only that worker's own seals of this run: another worker's, and one carried from an earlier run, are
 * no citation for new work.
 */
export function sourceReader(sessionDir: string, runId: string, agentId?: string, options: { anyWriter?: boolean } = {}): SourceReader {
	return async id => {
		const read = await readSource(sessionDir, runId, id);
		if (read.kind !== "source") return read;
		if (options.anyWriter !== true && !read.issued) return { kind: "invalid", reason: "이 실행에서 Storm이 봉인하지 않은 출처입니다" };
		if (agentId !== undefined && (read.meta.agentId !== agentId || read.meta.carriedFrom !== undefined)) return { kind: "absent" };
		return read;
	};
}

/**
 * Copies one verified seal of `fromRunId` into `toRunId`, bytes unchanged, so a continued run that keeps an answer
 * accepted on it re-checks its own store from then on. A seal already there is kept when it is the same body.
 */
export async function carrySource(sessionDir: string, fromRunId: string, toRunId: string, id: string): Promise<boolean> {
	if (fromRunId === toRunId) return (await readSource(sessionDir, toRunId, id)).kind === "source";
	const read = await readSource(sessionDir, fromRunId, id);
	if (read.kind !== "source") return false;
	let dir: string;
	try {
		dir = runSourcesDir(sessionDir, toRunId);
	} catch {
		return false;
	}
	return serialized(path.resolve(dir), async () => {
		const there = await readSource(sessionDir, toRunId, id);
		if (there.kind === "source" && there.issued) return there.meta.sha256 === read.meta.sha256;
		try {
			await fs.mkdir(dir, { recursive: true, mode: 0o700 });
			await writePrivate(path.join(dir, `${id}.txt`), read.content);
			const meta: SourceMeta = { ...read.meta, runId: toRunId, carriedFrom: read.meta.carriedFrom ?? fromRunId };
			const metaText = `${JSON.stringify(meta, null, 2)}\n`;
			await writePrivate(path.join(dir, `${id}.json`), metaText);
			issued.set(issueKey(path.join(dir, `${id}.json`)), sha256(metaText));
			return true;
		} catch {
			return false;
		}
	});
}

/** A URL as Storm shows it: parsed, without credentials, percent-encoded, within the label bound. */
export function cleanUrl(value: string | undefined, max: number = SOURCE_LIMITS.labelChars): string {
	if (value === undefined) return "(주소 없음)";
	let shown: string;
	try {
		const url = new URL(value);
		url.username = "";
		url.password = "";
		shown = url.href;
	} catch {
		return "(주소 읽지 못함)";
	}
	return shown.length > max ? `${shown.slice(0, max - 1)}…` : shown;
}

/** A command or a git line as one quoted field within the label bound. */
export function quotedLabel(value: string, max: number = SOURCE_LIMITS.labelChars): string {
	const points = Array.from(value.replace(/\s+/gu, " ").trim());
	const cut = points.length > max;
	return quote(cut ? `${points.slice(0, max - 1).join("")}…` : points.join(""));
}

/** The seal's kind as the user reads it. */
export const SOURCE_KIND_LABEL: Readonly<Record<SourceKind, string>> = {
	git: "git 조회",
	web: "웹 스냅샷",
	search: "검색 결과",
	shell: "명령 출력",
};

/** Where a seal came from in one short field: the address, the command or the provider. Nothing from the body. */
export function sourceWhere(meta: Pick<SourceMeta, "kind" | "origin">): string {
	const origin = meta.origin;
	// Even cleaned, an address is text a page's owner chose (a redirect sets the final one): it is quoted like a command.
	if (meta.kind === "web") return quote(cleanUrl(origin.finalUrl ?? origin.url));
	if (meta.kind === "git") return quotedLabel(["git", ...(origin.argv ?? []).filter(part => !part.startsWith("-c") && part !== "--no-pager")].join(" "));
	if (meta.kind === "shell") return quotedLabel(origin.command ?? "");
	const by = [origin.provider, origin.model].filter((part): part is string => typeof part === "string" && part !== "");
	return by.length === 0 ? "제공자 미확인" : quotedLabel(by.join("/"), 60);
}

/**
 * The line the worker gets after its tool call: the reference to cite and where its lines are numbered (the seal file,
 * read with `read`). It carries no body, and every outside value is cleaned (an address) or quoted (a command or the
 * file path), because this text sits where omp puts trusted context.
 */
export function sealNotice(meta: SourceMeta, file: string, whole = false): string {
	const ref = sourceRef(meta.id);
	const cut = meta.truncated ? ` 앞부분만 봉인했습니다(${Math.round(SOURCE_LIMITS.sourceBytes / 1024)}KiB 또는 호스트가 자른 곳까지).` : "";
	const shown = whole ? " 화면에는 일부만 보였지만 호스트가 저장한 전체 출력을 봉인했습니다." : "";
	return `[storm:출처] ${ref} (${SOURCE_KIND_LABEL[meta.kind]} · ${sourceWhere(meta)} · ${meta.lines}줄)로 봉인했습니다.${shown}${cut} 근거로 쓰려면 ${ref}:줄 로 인용하세요. 줄 번호는 봉인 파일을 read로 읽으면 보입니다: ${quote(file)}`;
}

/** Said once to a worker whose run has no room for another seal. */
export function sealFullNotice(reason: string): string {
	return `[storm:출처] ${reason}. 이 실행에서는 더 봉인하지 않으므로 이후 결과는 source:// 근거로 인용할 수 없습니다.`;
}

/** Said when a line-selector read of a page is not sealed: what the worker can do instead. */
export const SEAL_SELECTOR_NOTICE =
	"[storm:출처] 줄 선택자로 읽은 웹 결과는 봉인하지 않습니다. 이 페이지를 근거로 인용하려면 선택자 없이 읽으세요. 그 결과가 봉인되고, 줄은 페이지의 첫 줄을 1로 셉니다.";

const field = (value: unknown, max: number): string | undefined => {
	if (typeof value !== "string") return undefined;
	const line = value.replace(/[\r\n]+/gu, " ").trim();
	if (line === "") return undefined;
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/**
 * A `web_search` response as fixed text: the query, provider and model, the synthesized answer (a second-hand
 * summary, said so), every source and every citation. Undefined when the details carry no response.
 */
export function searchBody(details: unknown, query: unknown): { body: string; provider?: string; model?: string; query?: string } | undefined {
	const response = isRecord(details) ? details.response : undefined;
	if (!isRecord(response)) return undefined;
	const lines: string[] = [];
	const asked = field(query, 2000);
	const provider = field(response.provider, 120);
	const model = field(response.model, 120);
	if (asked !== undefined) lines.push(`query: ${asked}`);
	lines.push(`provider: ${provider ?? "unknown"}${model === undefined ? "" : ` · model: ${model}`}`);
	if (typeof response.answer === "string" && response.answer.trim() !== "") {
		lines.push("answer (synthesized by the search model, not a source):", response.answer.trimEnd());
	}
	const sources = Array.isArray(response.sources) ? response.sources : [];
	if (sources.length > 0) lines.push("sources:");
	sources.forEach((source, index) => {
		if (!isRecord(source)) return;
		lines.push(`${index + 1}. ${field(source.title, 300) ?? "(제목 없음)"} — ${field(source.url, 2000) ?? "(주소 없음)"}`);
		const snippet = field(source.snippet, 2000);
		if (snippet !== undefined) lines.push(`   ${snippet}`);
	});
	const citations = Array.isArray(response.citations) ? response.citations : [];
	if (citations.length > 0) lines.push("citations:");
	for (const citation of citations) {
		if (!isRecord(citation)) continue;
		const cited = field(citation.citedText, 2000);
		lines.push(`- ${field(citation.title, 300) ?? "(제목 없음)"} — ${field(citation.url, 2000) ?? "(주소 없음)"}${cited === undefined ? "" : `: ${cited}`}`);
	}
	return {
		body: `${lines.join("\n")}\n`,
		...(provider === undefined ? {} : { provider }),
		...(model === undefined ? {} : { model }),
		...(asked === undefined ? {} : { query: asked }),
	};
}
