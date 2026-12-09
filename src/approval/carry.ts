/**
 * Carry: the team one TUI session approved for a git repository, and the automatic-delegation choice saved beside it.
 *
 * Three profile-level records below `<agentDir>/storm/carry/`, keyed by the repository (`RepoIdentity.repoId`), so
 * linked worktrees of one repository share them and another repository never sees them:
 *
 * - `<key>.json`: the last team saved from a TUI session (`storm.carry/v1`), with the config snapshot and hash, the
 *   approved target, the shadowed definitions the user saw, when it was approved, and whether it may be carried
 *   (`carry: true` only for an approval whose scope line the user saw).
 * - `<key>.auto.json`: the automatic-delegation choice saved for this repository (`storm.carry-auto/v1`).
 * - `<key>.used.json`: when a session last carried the team (`storm.carry-used/v1`), for the 30-day limit.
 *
 * Each file holds one value, so a record is replaced whole and no reader ever modifies another's. Reading is
 * deliberately strict (path, regular file, 256 KB, strict JSON, known schema, not newer than this build): a record
 * that fails is no record, never an error the user sees. A failed write removes the old record so a stale team is
 * never suggested as current.
 *
 * The scope line (`carryLine`) says what an approval covers. `carryScope` decides between the repository, the one
 * worktree (a config with commands) and no line at all; without a line the approval still writes the team record,
 * with `carry: false`, so the next session sees it only as a suggestion.
 */
import { realpathSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
import * as path from "node:path";
import { configHash, parseStrictJson, sha256Hex } from "../config/canonical.ts";
import { isRecord, unknownFields, validateConfig } from "../config/schema.ts";
import { writeJsonAtomic } from "../fsutil.ts";
import { teamSelectors } from "../policy/model-check.ts";
import { parseModelEntry } from "../selector.ts";
import { STORM_VERSION } from "../roles.ts";
import type { ApprovalRecord, RepoIdentity, ShadowInfo, StormConfig } from "../types.ts";
import { initializeAutoDelegation, readAutoDelegationChoice } from "./auto.ts";
import { lastTeamPath } from "./last-team.ts";
import { unapprovedShadows } from "./shadow.ts";

const TEAM_SCHEMA = "storm.carry/v1";
const AUTO_SCHEMA = "storm.carry-auto/v1";
const USED_SCHEMA = "storm.carry-used/v1";
const MAX_BYTES = 256 * 1024;
const STALE_MS = 30 * 24 * 60 * 60 * 1000;
/** A credential answer that does not arrive within this window proves nothing, so the team is only suggested. */
export const CARRY_AUTH_MS = 1_000;

/** What a scope line covers; `none` renders no line and writes `carry: false`. */
export type CarryScope = "repo" | "worktree" | "none";

/** The facts `carryScope` reads: the target is a git repository, the session is a TUI, and birthtime was available. */
export interface CarryHost {
	git: boolean;
	tui: boolean;
	birthtime: boolean;
}

/** One approval dialog's carry decision: the line to render and the value `ApprovalStore.approve` records. */
export interface CarryApproval {
	scope: CarryScope;
	/** `true`: the line is shown; `false`: the save is only a suggestion for the next session. */
	write: boolean;
	/** A first approval merges the automatic-delegation notice into the same line. */
	first?: "on" | "off";
}

/** A git common directory's identity: its inode, and its birthtime when the filesystem reports a real one. */
export interface GitDirIdentity {
	inode: number;
	/** 0/ctime are what filesystems without birthtime report: that is no birthtime, not 1970. */
	birthtimeMs: number | null;
}

interface TeamRecord {
	schema: typeof TEAM_SCHEMA;
	stormVersion: string;
	repoId: string;
	commonDir: GitDirIdentity;
	target: string;
	config: StormConfig;
	configHash: string;
	scope: { shadowedAgents: ShadowInfo[] };
	approvedAt: string;
	carry: boolean;
}

/** What a credential lookup said: the selectors that authenticated, and those that did not answer in time. */
export interface CarryCredentials {
	ok: ReadonlySet<string>;
	slow: ReadonlySet<string>;
}

/** Why a sound record is not carried now (4.5절 6~12). */
export type CarrySuggestReason =
	| "carry-false"
	| "unknown-field"
	| "retired-field"
	| "trials"
	| "other-worktree"
	| "no-birthtime"
	| "stale"
	| "shadow"
	| "auth"
	| "auth-unknown";

/** A readable team record and why it may or may not enter this session. */
export type CarryDecision =
	| {
			outcome: "import";
			record: TeamRecord;
			config: StormConfig;
			hash: string;
			approvedAt: string;
			auto: "on" | "off";
			/** Selectors that do not authenticate now, though every role still has one that does; appended to the notice. */
			unauthenticated: string[];
			agentDir: string;
			repo: RepoIdentity;
			shadows: ShadowInfo[];
	  }
	/** Only worth an approval dialog at `/storm`: the record is sound but one of the carry conditions fails now. */
	| { outcome: "suggest"; record: TeamRecord; config: StormConfig; hash: string; approvedAt: string; reason: CarrySuggestReason }
	/** No record, or one this build refuses to read: Storm's own recommendation is the only offer. */
	| { outcome: "none" };

/** The import arm of {@link CarryDecision}: the record passed every check and may enter this session. */
export type CarryImportDecision = Extract<CarryDecision, { outcome: "import" }>;

export interface CarryReadInput {
	agentDir: string;
	repo: RepoIdentity;
	/** Canonical target of this session (the worktree an approval would bind to). */
	target: string;
	shadows: readonly ShadowInfo[];
	/** A bounded credential probe; absent means authentication cannot be proven, so the team is suggested only. */
	credentials?: (selectors: readonly string[]) => Promise<CarryCredentials>;
	now?: number;
}

/** The profile's physical path; a profile symlink is resolved before any carry path is derived from it. */
function profileReal(agentDir: string): string {
	try {
		return realpathSync(agentDir);
	} catch {
		return path.resolve(agentDir);
	}
}

const isWithin = (child: string, parent: string): boolean => child === parent || child.startsWith(parent + path.sep);

function assertAgentDir(agentDir: string): void {
	if (typeof agentDir !== "string" || !path.isAbsolute(agentDir)) throw new Error("에이전트 디렉터리는 절대 경로여야 합니다");
}

/** `<real profile>/storm/carry`: where every carry record lives, and the only directory a reader accepts. */
export function carryDir(agentDir: string): string {
	assertAgentDir(agentDir);
	return path.join(profileReal(agentDir), "storm", "carry");
}

/** The full sha256 of the repository identity: linked worktrees share it, a copied profile cannot collide. */
export function carryKey(repoId: string): string {
	if (typeof repoId !== "string" || repoId.trim() === "") throw new Error("저장소 id가 없습니다");
	return sha256Hex(repoId);
}

export interface CarryPaths {
	dir: string;
	team: string;
	auto: string;
	used: string;
}

/** The three record paths below one directory; a writer uses the directory it checked, a reader the profile's. */
function carryPathsIn(dir: string, repoId: string): CarryPaths {
	const key = carryKey(repoId);
	return { dir, team: path.join(dir, `${key}.json`), auto: path.join(dir, `${key}.auto.json`), used: path.join(dir, `${key}.used.json`) };
}

export function carryPaths(agentDir: string, repoId: string): CarryPaths {
	return carryPathsIn(carryDir(agentDir), repoId);
}

async function exists(file: string): Promise<boolean> {
	try {
		await lstat(file);
		return true;
	} catch {
		return false;
	}
}

/** A numeric `major.minor.patch` prefix; a record with no such version cannot be proven older than this build. */
function versionParts(version: unknown): [number, number, number] | undefined {
	if (typeof version !== "string") return undefined;
	const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
	return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function newerVersion(record: string, current: string): boolean {
	const a = versionParts(record);
	const b = versionParts(current);
	if (a === undefined || b === undefined) return true;
	for (let i = 0; i < 3; i++) {
		if (a[i]! !== b[i]!) return a[i]! > b[i]!;
	}
	return false;
}

/**
 * One carry file as strict data: a regular file (never a symlink) whose physical path stays below the carry directory
 * and outside the target checkout and the git common directory, at most 256 KB, strict JSON. Anything else is absent.
 */
async function readRecordFile(file: string, forbidden: readonly (string | undefined)[]): Promise<unknown> {
	let info;
	try {
		info = await lstat(file);
	} catch {
		return undefined;
	}
	if (!info.isFile() || info.size > MAX_BYTES) return undefined;
	let real: string;
	try {
		real = await realpath(file);
	} catch {
		return undefined;
	}
	const dir = await realpath(path.dirname(file)).catch(() => path.resolve(path.dirname(file)));
	if (!isWithin(real, dir) || real !== file) return undefined;
	for (const blocked of forbidden) if (blocked !== undefined && isWithin(real, blocked)) return undefined;
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(real));
	} catch {
		return undefined;
	}
	const parsed = parseStrictJson(text);
	return parsed.ok ? parsed.value : undefined;
}

function isTeamRecord(value: unknown): value is TeamRecord {
	if (!isRecord(value)) return false;
	const commonDir = value.commonDir;
	const scope = value.scope;
	return (
		value.schema === TEAM_SCHEMA &&
		typeof value.stormVersion === "string" &&
		typeof value.repoId === "string" &&
		isRecord(commonDir) &&
		typeof commonDir.inode === "number" &&
		(commonDir.birthtimeMs === null || typeof commonDir.birthtimeMs === "number") &&
		typeof value.target === "string" &&
		typeof value.configHash === "string" &&
		typeof value.approvedAt === "string" &&
		typeof value.carry === "boolean" &&
		isRecord(scope) &&
		Array.isArray(scope.shadowedAgents) &&
		isRecord(value.config)
	);
}

function isoMs(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : undefined;
}

/** Whether the config is one this version would draw a scope line for. `none` still writes the suggestion record. */
export function carryScope(config: StormConfig, host: CarryHost): CarryScope {
	if (!host.git || !host.tui) return "none";
	const checked = validateConfig(config);
	if (!checked.config) return "none";
	if ((config.trials?.length ?? 0) > 0) return "none";
	if (unknownFields(config).length > 0) return "none";
	if (hasRetiredFields(config)) return "none";
	if (hasCommands(config)) return host.birthtime ? "worktree" : "none";
	return "repo";
}

/** Verification commands or configured jobs: the approval binds to one worktree, not the whole repository. */
export function hasCommands(config: StormConfig): boolean {
	return (config.requiredChecks?.length ?? 0) > 0 || (config.jobs?.length ?? 0) > 0;
}

/**
 * Fields an older Storm accepted without a warning and this build ignores: a team carrying them is shown as a
 * suggestion only, so a reader never silently accepts a value nobody acts on.
 */
export function hasRetiredFields(config: StormConfig): boolean {
	if (!isRecord(config)) return false;
	const raw = config as unknown as Record<string, unknown>;
	if ("contract" in raw || "runtime" in raw || "contextCap" in raw) return true;
	if (isRecord(raw.roles)) {
		for (const role of Object.values(raw.roles)) if (isRecord(role) && "contextCap" in role) return true;
	}
	return false;
}

/**
 * A stat's birthtime when the filesystem reports a real one. A filesystem without birthtime answers 0 or the ctime,
 * and neither identifies when the directory was made.
 */
export function realBirthtime(info: { birthtimeMs: number; ctimeMs: number }): number | null {
	return info.birthtimeMs > 0 && info.birthtimeMs !== info.ctimeMs ? info.birthtimeMs : null;
}

/** The git common directory's identity, or undefined when it is not a git target or cannot be stat'ed. */
export async function gitDirIdentity(repo: RepoIdentity): Promise<GitDirIdentity | undefined> {
	if (repo.kind !== "git-common-dir" || repo.commonDir === undefined) return undefined;
	const info = await stat(repo.commonDir).catch(() => undefined);
	if (info === undefined || !info.isDirectory()) return undefined;
	return { inode: info.ino, birthtimeMs: realBirthtime(info) };
}

/** The scope line's sentence: what an approval of this team covers. */
export function carryLine(scope: Exclude<CarryScope, "none">): string {
	const where = scope === "repo" ? "저장소" : "작업 트리";
	return `이 승인은 이 ${where}의 새 세션에도 적용됩니다(자동 위임 선택 포함) · 지우기: /storm reset`;
}

/** What the first approval in a session tells about automatic delegation before its scope line. */
export const AUTO_DISCLOSURE = "승인하면 이 세션의 자동 위임이 켜집니다: 큰 수정과 명령은 팀에 넘기고, 읽기와 일반 대화는 메인 세션이 그대로 합니다. 자세한 내용과 끄기는 `/storm auto`.";

/** The first approval in a repository that already saved an off choice says so instead of promising it on. */
export const AUTO_OFF_DISCLOSURE = "자동 위임은 이 저장소에서 꺼 둔 대로 꺼져 있습니다(켜기: /storm auto)";

export function autoDisclosure(auto: "on" | "off"): string {
	return auto === "on" ? AUTO_DISCLOSURE : AUTO_OFF_DISCLOSURE;
}

/** The one line the approval dialog shows first: the scope, with a first approval's disclosure on the same line. */
export function carryFirstLine(scope: Exclude<CarryScope, "none">, first: "on" | "off"): string {
	return `${autoDisclosure(first)} · ${carryLine(scope)}`;
}

/**
 * The carry decision for one approval dialog: absent when this is not a TUI session on a git repository (the store
 * then writes no record), otherwise the scope line and the value to write. A `none` scope writes `carry: false`.
 */
export async function carryApproval(
	repo: RepoIdentity,
	config: StormConfig,
	tui: boolean,
	first?: "on" | "off",
): Promise<CarryApproval | undefined> {
	if (!tui || repo.kind !== "git-common-dir") return undefined;
	const identity = await gitDirIdentity(repo);
	const scope = carryScope(config, { git: true, tui: true, birthtime: identity !== undefined && identity.birthtimeMs !== null });
	return { scope, write: scope !== "none", ...(scope !== "none" && first !== undefined ? { first } : {}) };
}

/** The same directory: the inode, and the birthtime too when both the record and this read have one. */
export function sameGitDir(record: GitDirIdentity, now: GitDirIdentity): boolean {
	if (record.inode !== now.inode) return false;
	return record.birthtimeMs === null || now.birthtimeMs === null || record.birthtimeMs === now.birthtimeMs;
}

function carryAutoRecord(value: unknown): value is { schema: typeof AUTO_SCHEMA; auto: "on" | "off"; at: string } {
	return isRecord(value) && value.schema === AUTO_SCHEMA && (value.auto === "on" || value.auto === "off") && typeof value.at === "string";
}

function usedRecord(value: unknown): value is { schema: typeof USED_SCHEMA; lastUsedAt: string } {
	return isRecord(value) && value.schema === USED_SCHEMA && typeof value.lastUsedAt === "string";
}

interface LoadedTeam {
	record: TeamRecord;
	config: StormConfig;
	warnings: readonly string[];
	identity: GitDirIdentity;
	/** The later of the approval and the last carry, in ms. */
	latest: number;
}

/**
 * The team record this build accepts for this repository (4.5절 1~5): a strict file of the known schema, not newer
 * than this build, for this very git directory, whose config validates and still has the recorded hash, and whose
 * times are not in the future. Anything else is no record at all.
 */
async function loadTeam(agentDir: string, repo: RepoIdentity, target: string, now: number): Promise<LoadedTeam | undefined> {
	if (repo.kind !== "git-common-dir") return undefined;
	const identity = await gitDirIdentity(repo);
	if (identity === undefined) return undefined;
	const paths = carryPaths(agentDir, repo.repoId);
	const forbidden = [repo.commonDir, target];
	const record = await readRecordFile(paths.team, forbidden);
	if (!isTeamRecord(record)) return undefined;
	if (newerVersion(record.stormVersion, STORM_VERSION)) return undefined;
	if (record.repoId !== repo.repoId || !sameGitDir(record.commonDir, identity)) return undefined;
	const checked = validateConfig(record.config);
	if (!checked.config || configHash(record.config) !== record.configHash) return undefined;
	const approvedAt = isoMs(record.approvedAt);
	if (approvedAt === undefined) return undefined;
	// A damaged or missing used record is no lastUsedAt: the approval time alone decides.
	const used = await readRecordFile(paths.used, forbidden);
	const latest = Math.max(approvedAt, (usedRecord(used) ? isoMs(used.lastUsedAt) : undefined) ?? 0);
	if (latest > now) return undefined;
	return { record, config: checked.config, warnings: checked.warnings, identity, latest };
}

/**
 * Reads this repository's team record for the session that has no config. `none` means Storm's recommendation only
 * (bad path, unreadable file, another repository, a changed hash, a future timestamp); `suggest` means the record is
 * sound but not safe to carry now and is worth showing at `/storm`.
 */
export async function readCarry(input: CarryReadInput): Promise<CarryDecision> {
	const now = input.now ?? Date.now();
	const team = await loadTeam(input.agentDir, input.repo, input.target, now);
	if (team === undefined) return { outcome: "none" };
	const { record, config, identity } = team;
	const base = { record, config, hash: record.configHash, approvedAt: record.approvedAt };
	const suggest = (reason: CarrySuggestReason): CarryDecision => ({ outcome: "suggest", ...base, reason });
	if (!record.carry) return suggest("carry-false");
	if (team.warnings.length > 0) return suggest("unknown-field");
	// The schema accepts retired fields without a warning, so they are looked for by name.
	if (hasRetiredFields(config)) return suggest("retired-field");
	// Written `carry: false` by this build; a record another build wrote is checked again.
	if ((config.trials?.length ?? 0) > 0) return suggest("trials");
	if (hasCommands(config)) {
		// Commands never leave the worktree they were approved in, and only a directory proven the same keeps them.
		if (path.resolve(record.target) !== path.resolve(input.target)) return suggest("other-worktree");
		if (record.commonDir.birthtimeMs === null || identity.birthtimeMs === null) return suggest("no-birthtime");
	}
	if (now - team.latest > STALE_MS) return suggest("stale");
	// The same judgment a session makes: every definition attested, and none the record's approval did not see.
	if (input.shadows.some(shadow => shadow.sha256 === "") || unapprovedShadows(approvalOf(record), input.shadows).length > 0) {
		return suggest("shadow");
	}
	const selectors = teamSelectors(config);
	const probe = await probeAuth(input.credentials, selectors);
	// A lookup that did not answer within the second proves nothing: the team is not carried on a guess.
	if (probe === undefined || selectors.some(selector => probe.slow.has(selector.toLowerCase()))) return suggest("auth-unknown");
	const authenticated = (selector: string): boolean => probe.ok.has(selector.toLowerCase());
	for (const role of Object.values(config.roles)) {
		if (role.models.length > 0 && !role.models.some(model => authenticated(parseModelEntry(model).selector))) return suggest("auth");
	}
	return {
		outcome: "import",
		...base,
		auto: await readCarryAuto(input.agentDir, input.repo),
		unauthenticated: selectors.filter(selector => !authenticated(selector)),
		agentDir: input.agentDir,
		repo: input.repo,
		shadows: [...input.shadows],
	};
}

function approvalOf(record: TeamRecord): ApprovalRecord {
	return {
		schema: "storm.approval/v1",
		status: "active",
		target: "",
		configHash: record.configHash,
		approvedAt: record.approvedAt,
		scope: record.scope,
	};
}

/** The bounded probe; undefined when there is none or it does not answer in time, which proves nothing. */
async function probeAuth(
	probe: CarryReadInput["credentials"],
	selectors: readonly string[],
): Promise<CarryCredentials | undefined> {
	if (selectors.length === 0) return { ok: new Set(), slow: new Set() };
	if (probe === undefined) return undefined;
	const late = Promise.withResolvers<"late">();
	const timer = setTimeout(() => late.resolve("late"), CARRY_AUTH_MS);
	try {
		const answer = await Promise.race([probe(selectors).catch(() => undefined), late.promise]);
		return answer === undefined || answer === "late" ? undefined : answer;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * This repository's saved choice exactly as it is written, or undefined when there is no readable record. A damaged
 * file is no saved choice. Callers that must not turn absence into an off (the first approval's default and a later
 * save that only fills a missing record) tell the two apart here; a reader that only reports the choice uses
 * {@link readCarryAuto}.
 */
export async function carryAutoSaved(agentDir: string, repo: RepoIdentity): Promise<"on" | "off" | undefined> {
	if (repo.kind !== "git-common-dir") return undefined;
	const paths = carryPaths(agentDir, repo.repoId);
	const raw = await readRecordFile(paths.auto, [repo.commonDir, repo.root]);
	return carryAutoRecord(raw) ? raw.auto : undefined;
}

/** This repository's saved automatic-delegation choice; a missing or damaged record is off, never on. */
export async function readCarryAuto(agentDir: string, repo: RepoIdentity): Promise<"on" | "off"> {
	return (await carryAutoSaved(agentDir, repo)) ?? "off";
}

/**
 * Whether this repository has a team record this build accepts (4.5절 1~5). The auto-delegation off rule keys on it:
 * a record the reader would refuse is no record here either.
 */
export async function carryTeamExists(agentDir: string, repo: RepoIdentity, now: number = Date.now()): Promise<boolean> {
	return (await loadTeam(agentDir, repo, repo.root, now)) !== undefined;
}

/**
 * The team record's hash as it is on disk right now, for the recheck a carry makes under the session lock: undefined
 * when the record is gone or no longer readable, which is also "not the team this decision read".
 */
export async function currentCarryHash(agentDir: string, repo: RepoIdentity, target: string, now: number = Date.now()): Promise<string | undefined> {
	return (await loadTeam(agentDir, repo, target, now))?.record.configHash;
}

/**
 * Whether automatic delegation must start off in a session that fell back to a suggestion (4.6절). An explicit off is
 * kept whatever the team records say; only when nothing was saved does a readable team record make this repository
 * off. A damaged auto record is absence, so it never overrides a saved team.
 */
export async function carryAutoOff(agentDir: string, repo: RepoIdentity, now: number = Date.now()): Promise<boolean> {
	const saved = await carryAutoSaved(agentDir, repo);
	if (saved !== undefined) return saved === "off";
	return carryTeamExists(agentDir, repo, now);
}

export interface CarryTeamWrite {
	agentDir: string;
	repo: RepoIdentity;
	/** Canonical target the approval binds to. */
	target: string;
	/** `ApprovalStore.targetKey` of that target: names the older `last-team` file this record supersedes. */
	targetKey: string;
	config: StormConfig;
	configHash: string;
	shadowedAgents: readonly ShadowInfo[];
	/** Whether this save may be carried (the scope line was shown); otherwise it is a suggestion only. */
	carry: boolean;
	approvedAt: string;
}

export interface CarryWarn {
	/** Told about a record that could not be written or removed; the approval itself still stands. */
	warn?: (message: string) => void;
}

const TEAM_LEFT_BEHIND =
	"이 저장소의 팀 기록을 새로 쓰지 못했고 예전 기록도 지우지 못했습니다. 다음 세션이 예전 팀을 이어 쓸 수 있습니다. 지우려면 /storm reset 을 실행하세요.";
const AUTO_REMOVED =
	"자동 위임 선택을 이 저장소의 기록에 남기지 못해 그 기록을 지웠습니다. 이 저장소의 다음 세션은 자동 위임이 꺼진 채로 시작합니다.";
const AUTO_LEFT_BEHIND =
	"자동 위임 선택을 이 저장소의 기록에 남기지 못했고 예전 기록도 지우지 못했습니다. 다음 세션이 예전 선택으로 시작할 수 있습니다. 지우려면 /storm reset 을 실행하세요.";
const CARRY_PATH_REFUSED =
	"이어 쓰기 기록을 둘 위치(프로필의 storm/carry)가 심볼릭 링크를 거쳐 다른 곳을 가리켜 기록하지 않았습니다. 그 위치를 확인한 뒤 다시 승인하세요.";

/** Removes a record whose replacement failed; false when something is still at the path. */
async function removeRecord(file: string): Promise<boolean> {
	try {
		await rm(file, { force: true });
		return true;
	} catch {
		return false;
	}
}

/**
 * The carry directory a writer may use: `<real profile>/storm/carry`, created when missing. A `storm` or `carry`
 * directory that is a symlink (or otherwise resolves somewhere else) is undefined, so no writer follows it and no
 * record ends up outside this profile. Readers check the same physical path per file.
 */
async function writableCarryDir(agentDir: string): Promise<string | undefined> {
	const dir = carryDir(agentDir);
	await mkdir(dir, { recursive: true }).catch(() => undefined);
	try {
		return (await realpath(dir)) === dir ? dir : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Replaces this repository's team record whole (the last save wins) and removes the older `last-team` suggestion of
 * the target it was approved for. A failed write removes the old record, so the earlier team never looks current;
 * only a removal that fails too is worth a warning. A target outside git writes nothing, and so does a carry
 * directory that resolves outside this profile: nothing is removed there either.
 */
export async function writeCarryTeam(input: CarryTeamWrite, opts: CarryWarn = {}): Promise<boolean> {
	if (input.repo.kind !== "git-common-dir") return false;
	const dir = await writableCarryDir(input.agentDir);
	if (dir === undefined) {
		opts.warn?.(CARRY_PATH_REFUSED);
		return false;
	}
	const paths = carryPathsIn(dir, input.repo.repoId);
	try {
		const identity = await gitDirIdentity(input.repo);
		if (identity === undefined) throw new Error("git 공통 디렉터리를 확인하지 못했습니다");
		const record: TeamRecord = {
			schema: TEAM_SCHEMA,
			stormVersion: STORM_VERSION,
			repoId: input.repo.repoId,
			commonDir: identity,
			target: path.resolve(input.target),
			config: input.config,
			configHash: input.configHash,
			scope: { shadowedAgents: [...input.shadowedAgents] },
			approvedAt: input.approvedAt,
			carry: input.carry,
		};
		await writeJsonAtomic(paths.team, record);
	} catch {
		if (!(await removeRecord(paths.team))) opts.warn?.(TEAM_LEFT_BEHIND);
		return false;
	}
	// 0.36's suggestion for this target is superseded by this record; it must not outlive the new format.
	await rm(lastTeamPath(input.agentDir, input.targetKey), { force: true }).catch(() => undefined);
	return true;
}

/**
 * Replaces the repository's saved automatic-delegation choice. A failed write removes the record and warns: without
 * one the next session starts off, so a saved off never turns into on. A carry directory that resolves outside this
 * profile is not written to (and nothing is removed there); it says so instead.
 */
export async function writeCarryAuto(
	agentDir: string,
	repo: RepoIdentity,
	auto: "on" | "off",
	opts: CarryWarn & { now?: Date } = {},
): Promise<boolean> {
	if (repo.kind !== "git-common-dir") return false;
	const dir = await writableCarryDir(agentDir);
	if (dir === undefined) {
		opts.warn?.(CARRY_PATH_REFUSED);
		return false;
	}
	const paths = carryPathsIn(dir, repo.repoId);
	try {
		await writeJsonAtomic(paths.auto, { schema: AUTO_SCHEMA, auto, at: (opts.now ?? new Date()).toISOString() });
		return true;
	} catch {
		opts.warn?.((await removeRecord(paths.auto)) ? AUTO_REMOVED : AUTO_LEFT_BEHIND);
		return false;
	}
}

/**
 * Saves this repository's choice for the first time; a record that is already there is left exactly as it is, since
 * the choice it holds is another session's. A scope-line approval that is not the session's first still names the
 * choice the next session starts with, which it would otherwise have to guess from an absent record.
 */
export async function ensureCarryAuto(
	agentDir: string,
	repo: RepoIdentity,
	auto: "on" | "off",
	opts: CarryWarn & { now?: Date } = {},
): Promise<boolean> {
	if ((await carryAutoSaved(agentDir, repo)) !== undefined) return false;
	return writeCarryAuto(agentDir, repo, auto, opts);
}

/** Records that this session carried the team; a failed write is dropped so it never reads as a fresh use. */
export async function writeCarryUsed(agentDir: string, repo: RepoIdentity, now: Date = new Date()): Promise<void> {
	if (repo.kind !== "git-common-dir") return;
	const dir = await writableCarryDir(agentDir);
	if (dir === undefined) return;
	const paths = carryPathsIn(dir, repo.repoId);
	try {
		await writeJsonAtomic(paths.used, { schema: USED_SCHEMA, lastUsedAt: now.toISOString() });
	} catch {
		await rm(paths.used, { force: true }).catch(() => undefined);
	}
}

export interface CarryClearResult {
	team: boolean;
	auto: boolean;
	used: boolean;
}

/** `/storm reset`: removes the three records of this repository and reports which existed. */
export async function clearCarry(agentDir: string, repoId: string): Promise<CarryClearResult> {
	const paths = carryPaths(agentDir, repoId);
	const result: CarryClearResult = { team: false, auto: false, used: false };
	for (const kind of ["team", "auto", "used"] as const) {
		const file = paths[kind];
		const had = await exists(file).catch(() => false);
		if (had) {
			await rm(file, { force: true });
			result[kind] = true;
		}
	}
	return result;
}

/**
 * Sessions whose carry was suppressed after a reset in this process. Keyed by profile and native session id: the
 * reset session never imports again here, while a genuinely new session (its records gone) is unaffected.
 */
const suppressed = new Set<string>();

function suppressKey(agentDir: string, sessionId: string): string {
	return `${profileReal(agentDir)}\u0000${sessionId}`;
}

export function suppressCarry(agentDir: string, sessionId: string): void {
	suppressed.add(suppressKey(agentDir, sessionId));
}

export function carrySuppressed(agentDir: string, sessionId: string): boolean {
	return suppressed.has(suppressKey(agentDir, sessionId));
}

/** The carried approval's original identity: its approval time and the target it was approved for. */
export interface CarryOrigin {
	approvedAt: string;
	target: string;
}

export interface CarryAdoption {
	record: ApprovalRecord;
	hash: string;
	/** The original approval's time, which the notice and a later rollback show. */
	approvedAt: string;
	/** This session's automatic delegation after the carry: its own earlier choice when it had one. */
	auto: "on" | "off";
}

/**
 * Writes a carried team into a session that has no config: under the store's lock it rechecks the config is missing,
 * writes it exclusively and records the approval with `carriedFrom`. Undefined when another writer got there first,
 * or when the repository's team record is no longer the one this decision read (another session saved a team while
 * this one waited for the lock): that moment passes and the next `/storm` judges the record again.
 * The repository's auto choice is initialized only when this session has no choice of its own, and the team record
 * is left exactly as it was: rewriting it would move its `approvedAt` to now.
 */
export async function adoptCarry(
	store: CarryStore,
	decision: CarryImportDecision,
	opts: { beforePublish?: () => void; now?: Date } = {},
): Promise<CarryAdoption | undefined> {
	const target = path.resolve(decision.record.target);
	const record = await store.adopt(
		{
			config: decision.config,
			configHash: decision.hash,
			scope: { shadowedAgents: decision.shadows },
			carriedFrom: { approvedAt: decision.approvedAt, target },
		},
		{
			...(opts.beforePublish ? { beforePublish: opts.beforePublish } : {}),
			stillCurrent: async () => (await currentCarryHash(decision.agentDir, decision.repo, target, opts.now?.getTime() ?? Date.now())) === decision.hash,
		},
	);
	if (record === undefined) return undefined;
	await writeCarryUsed(decision.agentDir, decision.repo, opts.now);
	let auto: "on" | "off" = "off";
	try {
		await initializeAutoDelegation(store.sessionDir, decision.auto === "on");
		auto = (await readAutoDelegationChoice(store.sessionDir)) === "on" ? "on" : "off";
	} catch {
		// The team is approved either way; an unreadable choice is off, and /storm auto shows the actual state.
	}
	return { record, hash: decision.hash, approvedAt: decision.approvedAt, auto };
}

/** The store surface `adoptCarry` needs; `ApprovalStore` provides it. */
export interface ApprovalStoreAdopt {
	(
		input: {
			config: StormConfig;
			configHash: string;
			scope: { shadowedAgents: ShadowInfo[] };
			carriedFrom: CarryOrigin;
		},
		opts?: {
			beforePublish?: () => void;
			/** Asked under the lock: false means the record this decision read is gone or replaced, so nothing enters. */
			stillCurrent?: () => Promise<boolean>;
		},
	): Promise<ApprovalRecord | undefined>;
}

/** The store `adoptCarry` writes through; `ApprovalStore` provides both members. */
export interface CarryStore {
	sessionDir: string;
	adopt: ApprovalStoreAdopt;
}

/** The local date of an approval, for the carried notice. */
function carryDate(iso: string): string {
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return iso;
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** What the session says after a carry: one line, the models that no longer log in, and the command that changes it. */
export function carryNotice(adoption: CarryAdoption, unauthenticated: readonly string[]): string {
	const hash = adoption.hash.replace(/^jcs-sha256:/, "").slice(0, 8);
	const line = `이전에 승인한 팀을 이 세션에 적용했습니다(${hash} · ${carryDate(adoption.approvedAt)}) · 자동 위임 ${adoption.auto === "on" ? "켜짐" : "꺼짐"} · 바꾸려면 /storm`;
	return unauthenticated.length === 0 ? line : `${line} · 지금 인증되지 않는 모델: ${unauthenticated.join(", ")}`;
}
