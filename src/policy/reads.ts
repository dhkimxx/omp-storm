/**
 * Which files the subagents of a run read. Child sessions note every file they read per run, so a director read can
 * be counted as one a subagent also made (the run's read statistics). Nothing here refuses a read: how much of a file
 * the director reads is its context size, which Storm protects by compacting, not by blocking.
 * Module-level on purpose: subagent sessions load this same module, so each child's reads land in the one map the
 * parent reads.
 */
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

const URL_SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i;
const SSH_URL = "ssh://";
/** One range of a read selector: `50`, `50-200`, `50-` (open), `50+150`, `-60` (last lines). */
const RANGE = /^(?:(\d+)(?:-(\d*)|\+(\d+))?|-(\d+))$/;
/**
 * Lines omp returns for a read without an end: the default of its `read.defaultLimit` setting. The setting itself is
 * not read (it takes an `omp config` call per run); a user who raised it gets larger pages than this counts.
 */
export const PAGE_LINES = 300;

/** `runId` → file key → ids of the run's subagents that read it. */
const runs = new Map<string, Map<string, Set<string>>>();

interface Selector {
	base: string;
	/** Lines the read asks for: its ranges together, each open-ended one and a read without ranges counted as one page. */
	lines: number;
}

function rangeLines(range: string): number | undefined {
	const m = RANGE.exec(range);
	if (!m) return undefined;
	const [, from, to, count, last] = m;
	if (last !== undefined) return Number(last);
	if (count !== undefined) return Number(count);
	if (to === undefined) return 1;
	if (to === "") return PAGE_LINES;
	return Math.max(1, Number(to) - Number(from) + 1);
}

/**
 * Splits the read tool's trailing selectors off a path (`:50`, `:50-200`, `:50+150`, `:-60`, `:5-16,960-973`,
 * `:raw`, `:2-4:raw`, `:raw:2-4`). Like omp, `raw` is matched without case.
 */
function splitSelector(path: string): Selector {
	let base = path;
	let ranged: number | undefined;
	for (;;) {
		const i = base.lastIndexOf(":");
		if (i <= 0) break;
		const part = base.slice(i + 1);
		if (part.toLowerCase() !== "raw") {
			const spans = part.split(",").map(rangeLines);
			if (spans.some(n => n === undefined)) break;
			ranged = (ranged ?? 0) + spans.reduce<number>((sum, n) => sum + (n ?? 0), 0);
		}
		base = base.slice(0, i);
	}
	return { base, lines: ranged ?? PAGE_LINES };
}

export interface ReadTarget extends Selector {
	/** The file as a key shared by every session of the process. */
	key: string;
	/** A directory listing: a trailing `/`, or a local path that stats as a directory. */
	dir: boolean;
	/** `ssh://` target. */
	remote: boolean;
}

/**
 * The file a `read` path names: local paths resolve against `cwd`, `ssh://host/path` keeps its host; selectors are
 * split off. Undefined for every other scheme (agent://, history://, skill://, local://, xd://, http(s):// …): those
 * are not working files, or not ones a subagent's read makes redundant.
 */
export function readTarget(path: string, cwd: string): ReadTarget | undefined {
	const trimmed = path.trim();
	if (trimmed === "") return undefined;
	const scheme = URL_SCHEME.exec(trimmed);
	if (scheme) {
		if (scheme[0].toLowerCase() !== SSH_URL) return undefined;
		const rest = trimmed.slice(SSH_URL.length);
		const slash = rest.indexOf("/");
		// The host part (`host` or `host:port`) carries no selector.
		const host = slash < 0 ? rest : rest.slice(0, slash);
		if (host === "") return undefined;
		const selector = splitSelector(withoutQuery(slash < 0 ? "/" : rest.slice(slash)));
		const file = selector.base || "/";
		return { ...selector, base: `${SSH_URL}${host}${file}`, key: `${SSH_URL}${host}${file}`, dir: file.endsWith("/"), remote: true };
	}
	const selector = splitSelector(withoutQuery(trimmed));
	const { base } = selector;
	if (base === "") return undefined;
	const expanded = base === "~" ? homedir() : base.startsWith("~/") ? homedir() + base.slice(1) : base;
	const key = resolve(cwd, expanded);
	return { ...selector, key, dir: base.endsWith("/") || isDirectory(key), remote: false };
}

/**
 * The path without the read tool's query (`file.json?q=.rows[0]`, an image's `?q=<question>`). omp splits a local
 * path at its first `?`, so a query is never part of the file name and the same file is one key with or without it.
 */
function withoutQuery(path: string): string {
	const at = path.indexOf("?");
	return at < 0 ? path : path.slice(0, at);
}

/**
 * Whether a path names a directory, for the read statistics only. Any failure (a name too long for the filesystem,
 * a permission error, a loop) is "not a directory": this index never refuses or fails a read, so it must never throw
 * out of a tool hook, where omp would block the call.
 */
function isDirectory(key: string): boolean {
	try {
		return statSync(key, { throwIfNoEntry: false })?.isDirectory() === true;
	} catch {
		return false;
	}
}

/** Starts the read index of a run; child reads of runs that are not open are ignored. */
export function openRunReads(runId: string): void {
	if (!runs.has(runId)) runs.set(runId, new Map());
}

/**
 * Notes a subagent's `read` of `path` (as the tool got it, against the child's `cwd`) in its run's index, ranged or
 * not. Directory listings, exempt URLs and runs that are not open are ignored.
 */
export function noteChildRead(runId: string, agentId: string, path: unknown, cwd: string): void {
	const files = runs.get(runId);
	if (!files || typeof path !== "string") return;
	const target = readTarget(path, cwd);
	if (!target || target.dir) return;
	let readers = files.get(target.key);
	if (!readers) {
		readers = new Set();
		files.set(target.key, readers);
	}
	readers.add(agentId);
}

/** Ids of the subagents of `runId` that read the file `key`, in first-read order. */
function childReaders(runId: string, key: string): string[] {
	return [...(runs.get(runId)?.get(key) ?? [])];
}

/** Drops and closes the read index of a finished run. */
export function clearRunReads(runId: string): void {
	runs.delete(runId);
}

export interface DirectorRead {
	/** A subagent of the run read this file too. */
	indexed: boolean;
}

/**
 * Classifies a director `read` during a run, for the run's read statistics only: it never refuses. Undefined when the
 * path is not a string or names no working file (internal URLs, remote URLs). A directory listing is never indexed.
 */
export function directorRead(input: { runId: string; path: unknown; cwd: string }): DirectorRead | undefined {
	if (typeof input.path !== "string") return undefined;
	const target = readTarget(input.path, input.cwd);
	if (!target) return undefined;
	if (target.dir) return { indexed: false };
	return { indexed: childReaders(input.runId, target.key).length > 0 };
}
