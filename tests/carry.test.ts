/**
 * Carry records: a team approved once in a git repository's TUI session enters its next TUI session, and the checks
 * that keep a stale, foreign, damaged or unprovable record out are the ones the design lists (4.5절). The record
 * tests come first; the flow tests after them fix what a session does with the records: which saves write them and
 * with which `carry`, silent import, suggestion at `/storm`, the automatic-delegation choice, and reset.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { readAutoDelegationChoice, writeAutoDelegation } from "../src/approval/auto.ts";
import {
	AUTO_DISCLOSURE,
	AUTO_OFF_DISCLOSURE,
	adoptCarry,
	carryAutoOff,
	carryLine,
	carryNotice,
	carryPaths,
	carryScope,
	carrySuppressed,
	carryTeamExists,
	gitDirIdentity,
	readCarry,
	readCarryAuto,
	realBirthtime,
	sameGitDir,
	writeCarryAuto,
	writeCarryTeam,
	writeCarryUsed,
} from "../src/approval/carry.ts";
import { lastTeamPath } from "../src/approval/last-team.ts";
import { configHash } from "../src/config/canonical.ts";
import { configPath, writeConfig } from "../src/config/store.ts";
import { approveAndSave, autoDelegationFlow, type FlowEnv, hubFlow, LAST_TEAM, resetFlow, teamlessFlow } from "../src/flows.ts";
import { type DecideHost, decideProposal } from "../src/proposals/decide.ts";
import { APPROVE, CANCEL, renderApproval } from "../src/proposals/present.ts";
import { isApproved, loadProjectState } from "../src/state.ts";
import type { StormConfig, TrialConfig } from "../src/types.ts";
import { git, gitRepo, makeProject, pick, scriptedUi, TEAM, type TestProject, withSession } from "./support.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SETTINGS = "설정";
const ROLLBACK = "이전 승인으로 되돌리기";
const AUTO = { enable: "자동 위임 켜기", disable: "자동 위임 끄기" } as const;
const CARRIED = "이전에 승인한 팀을 이 세션에 적용했습니다";

const COMMANDS: StormConfig = { ...TEAM, requiredChecks: [{ name: "t", argv: ["true"] }] };
const TRIAL: TrialConfig = {
	id: "reviewer-c-j-20261110T000000Z",
	role: "reviewer",
	model: "c/j",
	share: 0.5,
	maxSpawns: 10,
	startsAt: "2026-11-10T00:00:00.000Z",
	endsAt: "2026-11-17T00:00:00.000Z",
	budgetUsd: 5,
};
const WITH_TRIAL: StormConfig = { ...TEAM, trials: [TRIAL] };

/** Every selector authenticates at once. */
const allAuthenticated: NonNullable<FlowEnv["carryAuth"]> = async selectors => ({ ok: new Set(selectors.map(selector => selector.toLowerCase())), slow: new Set() });

let project: TestProject;
/** The first TUI session of the repository, on the live clock: approvals are stamped with the real time. */
let env: FlowEnv;

beforeEach(async () => {
	project = await makeProject();
	await gitRepo(project.root);
	env = { ...project.env, tui: true, carryAuth: allAuthenticated };
});
afterEach(() => project.remove());

const state = () => loadProjectState(env);
const paths = async () => carryPaths(env.agentDir, (await state()).repo.repoId);
/** Another TUI session of the same profile and repository. */
const session = (id: string): FlowEnv => ({ ...withSession(project, id), tui: true, carryAuth: allAuthenticated });

/** A readable team record with everything valid unless a test changes it. */
async function recordTeam(config: StormConfig = TEAM, over: { carry?: boolean; approvedAt?: string; target?: string } = {}): Promise<boolean> {
	const current = await state();
	return writeCarryTeam({
		agentDir: env.agentDir,
		repo: current.repo,
		target: over.target ?? current.repo.root,
		targetKey: current.store.targetKey,
		config,
		configHash: configHash(config),
		shadowedAgents: [],
		carry: over.carry ?? true,
		approvedAt: over.approvedAt ?? new Date(Date.now() - HOUR).toISOString(),
	});
}

/** The team record as it is on disk. */
async function teamRecord(): Promise<Record<string, unknown>> {
	return JSON.parse(await readFile((await paths()).team, "utf8")) as Record<string, unknown>;
}

async function editRecord(mutate: (record: Record<string, unknown>) => void): Promise<void> {
	const record = await teamRecord();
	mutate(record);
	await writeFile((await paths()).team, JSON.stringify(record));
}

const read = async (over: Partial<Parameters<typeof readCarry>[0]> = {}, from: FlowEnv = env) => {
	const current = await loadProjectState(from);
	return readCarry({ agentDir: from.agentDir, repo: current.repo, target: current.repo.root, shadows: [], credentials: allAuthenticated, ...over });
};
const reason = async (over: Partial<Parameters<typeof readCarry>[0]> = {}) => {
	const decision = await read(over);
	return decision.outcome === "suggest" ? decision.reason : decision.outcome;
};

describe("a record this session may carry", () => {
	test("a readable record imports with its team, approval time and auto choice", async () => {
		const approvedAt = new Date(Date.now() - HOUR).toISOString();
		await recordTeam(TEAM, { approvedAt });
		await writeCarryAuto(env.agentDir, (await state()).repo, "on");
		const decision = await read();
		expect(decision.outcome).toBe("import");
		if (decision.outcome !== "import") return;
		expect(decision.config).toEqual(TEAM);
		expect(decision.hash).toBe(configHash(TEAM));
		expect(decision.approvedAt).toBe(approvedAt);
		expect(decision.auto).toBe("on");
		expect(decision.unauthenticated).toEqual([]);
	});

	test("the record holds what the design lists, keyed by the repository", async () => {
		await recordTeam();
		const current = await state();
		const record = await teamRecord();
		expect(Object.keys(record).sort()).toEqual(["approvedAt", "carry", "commonDir", "config", "configHash", "repoId", "schema", "scope", "stormVersion", "target"]);
		expect(record).toMatchObject({ schema: "storm.carry/v1", repoId: current.repo.repoId, target: current.repo.root, configHash: configHash(TEAM), carry: true, scope: { shadowedAgents: [] } });
		expect(Object.keys(record.commonDir as object).sort()).toEqual(["birthtimeMs", "inode"]);
		// The three files live below the real profile, named by the repository and nothing else.
		const files = await paths();
		expect(path.dirname(files.team)).toBe(path.join(env.agentDir, "storm", "carry"));
		expect(path.basename(files.team)).toMatch(/^[0-9a-f]{64}\.json$/);
		expect(files.auto).toBe(files.team.replace(/\.json$/, ".auto.json"));
		expect(files.used).toBe(files.team.replace(/\.json$/, ".used.json"));
	});

	test("a linked worktree shares the record: a plain team carries there, a team with commands does not leave its worktree", async () => {
		const linked = path.join(project.tmp, "linked");
		await git(project.root, "worktree", "add", "-q", linked);
		const other: FlowEnv = { ...session("linked-session"), cwd: linked };
		expect((await loadProjectState(other)).repo.repoId).toBe((await state()).repo.repoId);
		await recordTeam();
		expect((await read({}, other)).outcome).toBe("import");
		await recordTeam(COMMANDS);
		const moved = await read({}, other);
		expect(moved.outcome === "suggest" && moved.reason).toBe("other-worktree");
	});

	test("a missing auto record is off, and a damaged one is off, never on", async () => {
		await recordTeam();
		const repo = (await state()).repo;
		expect(await readCarryAuto(env.agentDir, repo)).toBe("off");
		await writeFile((await paths()).auto, "{");
		expect(await readCarryAuto(env.agentDir, repo)).toBe("off");
		await writeFile((await paths()).auto, JSON.stringify({ schema: "storm.carry-auto/v9", auto: "on", at: new Date().toISOString() }));
		expect(await readCarryAuto(env.agentDir, repo)).toBe("off");
		// The team record is still used as it is.
		const decision = await read();
		expect(decision.outcome === "import" && decision.auto).toBe("off");
	});

	test("models that no longer log in are named while every role still has one that does", async () => {
		await recordTeam();
		const decision = await read({ credentials: async () => ({ ok: new Set(["a/x", "a/i", "b/r"]), slow: new Set() }) });
		expect(decision.outcome === "import" && decision.unauthenticated).toEqual(["b/z"]);
	});

	test("the last carry keeps a team alive past 30 days from its approval", async () => {
		await recordTeam(TEAM, { approvedAt: new Date(Date.now() - 45 * DAY).toISOString() });
		expect(await reason()).toBe("stale");
		await writeCarryUsed(env.agentDir, (await state()).repo, new Date(Date.now() - DAY));
		expect((await read()).outcome).toBe("import");
		// A damaged used record is no use at all: the approval time alone decides.
		await writeFile((await paths()).used, "{");
		expect(await reason()).toBe("stale");
	});
});

describe("records this build refuses (Storm recommendation only)", () => {
	test("a symlink at the record path is no record", async () => {
		await recordTeam();
		const target = (await paths()).team;
		const inside = path.join(path.dirname(target), "inside.json");
		await writeFile(inside, await readFile(target, "utf8"));
		await rm(target);
		await symlink(inside, target);
		expect((await read()).outcome).toBe("none");
	});

	test("a carry directory that is a link out of the profile is no record", async () => {
		await recordTeam();
		const dir = path.dirname((await paths()).team);
		const elsewhere = path.join(project.tmp, "elsewhere");
		await mkdir(elsewhere);
		await writeFile(path.join(elsewhere, path.basename((await paths()).team)), await readFile((await paths()).team, "utf8"));
		await rm(dir, { recursive: true });
		await symlink(elsewhere, dir);
		expect((await read()).outcome).toBe("none");
	});

	test("a record inside the target checkout is no record", async () => {
		await recordTeam();
		expect((await read()).outcome).toBe("import");
		// The same file, judged for a target that contains the profile: a checkout could have planted it.
		expect((await read({ target: project.tmp })).outcome).toBe("none");
	});

	test("a record over 256 KB, non-strict JSON, an unknown schema or a newer version is no record", async () => {
		await recordTeam();
		const file = (await paths()).team;
		const valid = await readFile(file, "utf8");
		await writeFile(file, `${valid}${" ".repeat(300 * 1024)}`);
		expect((await read()).outcome).toBe("none");
		await writeFile(file, valid.replace('"schema": "storm.carry/v1"', '"schema": "storm.carry/v1", "schema": "storm.carry/v1"'));
		expect((await read()).outcome).toBe("none");
		await writeFile(file, valid);
		await editRecord(record => {
			record.schema = "storm.carry/v2";
		});
		expect((await read()).outcome).toBe("none");
		await writeFile(file, valid);
		await editRecord(record => {
			record.stormVersion = "99.0.0";
		});
		expect((await read()).outcome).toBe("none");
		await writeFile(file, valid);
		expect((await read()).outcome).toBe("import");
	});

	test("another repository id, another git directory, another hash, an invalid config or a future time is no record", async () => {
		const refused = async (mutate: (record: Record<string, unknown>) => void): Promise<void> => {
			await recordTeam();
			await editRecord(mutate);
			expect((await read()).outcome).toBe("none");
			// A record nobody reads is no team record for the automatic-delegation rule either.
			expect(await carryTeamExists(env.agentDir, (await state()).repo)).toBe(false);
		};
		await refused(record => {
			record.repoId = "git-other-000000000000000000000000";
		});
		await refused(record => {
			(record.commonDir as Record<string, unknown>).inode = Number((record.commonDir as Record<string, unknown>).inode) + 1;
		});
		// The config no longer has the hash the user approved.
		await refused(record => {
			(record.config as Record<string, unknown>).rounds = 9;
		});
		// A config this build rejects, even under its own hash.
		await refused(record => {
			const config = { ...(record.config as Record<string, unknown>), priority: "fastest" };
			record.config = config;
			record.configHash = configHash(config as unknown as StormConfig);
		});
		await refused(record => {
			record.approvedAt = "2999-01-01T00:00:00.000Z";
		});
		await recordTeam();
		await writeFile((await paths()).used, JSON.stringify({ schema: "storm.carry-used/v1", lastUsedAt: "2999-01-01T00:00:00.000Z" }));
		expect((await read()).outcome).toBe("none");
	});

	test("a git directory made again at the same path is another repository when both sides have a birthtime", async () => {
		expect(realBirthtime({ birthtimeMs: 0, ctimeMs: 1_700_000_000_000 })).toBeNull();
		expect(realBirthtime({ birthtimeMs: 1_700_000_000_000, ctimeMs: 1_700_000_000_000 })).toBeNull();
		expect(realBirthtime({ birthtimeMs: 1_600_000_000_000, ctimeMs: 1_700_000_000_000 })).toBe(1_600_000_000_000);
		expect(sameGitDir({ inode: 7, birthtimeMs: 1 }, { inode: 7, birthtimeMs: 1 })).toBe(true);
		expect(sameGitDir({ inode: 7, birthtimeMs: 1 }, { inode: 7, birthtimeMs: 2 })).toBe(false);
		expect(sameGitDir({ inode: 7, birthtimeMs: 1 }, { inode: 8, birthtimeMs: 1 })).toBe(false);
		// One side without a birthtime: the inode alone.
		expect(sameGitDir({ inode: 7, birthtimeMs: null }, { inode: 7, birthtimeMs: 2 })).toBe(true);
		expect(sameGitDir({ inode: 7, birthtimeMs: 1 }, { inode: 7, birthtimeMs: null })).toBe(true);
		expect(sameGitDir({ inode: 7, birthtimeMs: null }, { inode: 8, birthtimeMs: null })).toBe(false);
	});
});

describe("a record that is only a suggestion", () => {
	test("a save without the scope line", async () => {
		await recordTeam(TEAM, { carry: false });
		expect(await reason()).toBe("carry-false");
	});

	test("older than 30 days", async () => {
		await recordTeam(TEAM, { approvedAt: new Date(Date.now() - 31 * DAY).toISOString() });
		expect(await reason()).toBe("stale");
		await recordTeam(TEAM, { approvedAt: new Date(Date.now() - 29 * DAY).toISOString() });
		expect((await read()).outcome).toBe("import");
	});

	test("a shadowing definition the record does not cover, or one nobody can attest", async () => {
		await recordTeam();
		const shadow = { agent: "storm-reviewer", path: "/x/storm-reviewer.md", scope: "project" as const, sha256: "ab" };
		expect(await reason({ shadows: [shadow] })).toBe("shadow");
		expect(await reason({ shadows: [{ ...shadow, path: "", sha256: "" }] })).toBe("shadow");
		// The same definition the record's approval saw is covered.
		const current = await state();
		await writeCarryTeam({
			agentDir: env.agentDir,
			repo: current.repo,
			target: current.repo.root,
			targetKey: current.store.targetKey,
			config: TEAM,
			configHash: configHash(TEAM),
			shadowedAgents: [shadow],
			carry: true,
			approvedAt: new Date(Date.now() - HOUR).toISOString(),
		});
		const covered = await read({ shadows: [shadow] });
		expect(covered.outcome === "import" && covered.shadows).toEqual([shadow]);
		expect(await reason({ shadows: [{ ...shadow, sha256: "cd" }] })).toBe("shadow");
	});

	test("a role whose models are all unauthenticated, and a check that does not finish within a second", async () => {
		await recordTeam();
		expect(await reason({ credentials: async () => ({ ok: new Set(["a/x", "a/i"]), slow: new Set() }) })).toBe("auth");
		// No answer at all, one lookup that only answered late, and a host with no probe: nothing is proven.
		expect(await reason({ credentials: () => new Promise(() => undefined) })).toBe("auth-unknown");
		expect(await reason({ credentials: async () => ({ ok: new Set(["a/x", "a/i", "b/r"]), slow: new Set(["b/z"]) }) })).toBe("auth-unknown");
		const current = await state();
		const blind = await readCarry({ agentDir: env.agentDir, repo: current.repo, target: current.repo.root, shadows: [] });
		expect(blind.outcome === "suggest" && blind.reason).toBe("auth-unknown");
	}, 5000);

	test("trials, unknown fields and retired fields, even in a record that says it may be carried", async () => {
		await recordTeam(WITH_TRIAL);
		expect(await reason()).toBe("trials");
		await recordTeam({ ...TEAM, typo: 1 } as StormConfig);
		expect(await reason()).toBe("unknown-field");
		await recordTeam({ ...TEAM, contract: "old" } as StormConfig);
		expect(await reason()).toBe("retired-field");
	});

	test("commands: only the worktree they were approved in, and only with a birthtime on both sides", async () => {
		await recordTeam(COMMANDS);
		const withBirthtime = (await gitDirIdentity((await state()).repo))?.birthtimeMs !== null;
		expect(await reason()).toBe(withBirthtime ? "import" : "no-birthtime");
		const other = path.join(project.tmp, "other-tree");
		await mkdir(other, { recursive: true });
		expect(await reason({ target: other })).toBe("other-worktree");
		// A filesystem without birthtime leaves only the inode: a plain team still carries, commands are suggested.
		await editRecord(record => {
			(record.commonDir as Record<string, unknown>).birthtimeMs = null;
		});
		expect(await reason()).toBe("no-birthtime");
		await recordTeam();
		await editRecord(record => {
			(record.commonDir as Record<string, unknown>).birthtimeMs = null;
		});
		expect((await read()).outcome).toBe("import");
	});
});

describe("the scope line", () => {
	const host = { git: true, tui: true, birthtime: true };

	test("one function decides its kind from the config and the host", () => {
		expect(carryScope(TEAM, host)).toBe("repo");
		expect(carryScope(TEAM, { ...host, birthtime: false })).toBe("repo");
		expect(carryScope(COMMANDS, host)).toBe("worktree");
		expect(carryScope({ ...TEAM, jobs: [{ name: "j", argv: ["true"] }] } as StormConfig, host)).toBe("worktree");
		// What would only ever be a suggestion gets no line.
		expect(carryScope(COMMANDS, { ...host, birthtime: false })).toBe("none");
		expect(carryScope(WITH_TRIAL, host)).toBe("none");
		expect(carryScope({ ...TEAM, typo: 1 } as StormConfig, host)).toBe("none");
		expect(carryScope({ ...TEAM, runtime: {} } as StormConfig, host)).toBe("none");
		expect(carryScope(TEAM, { ...host, git: false })).toBe("none");
		expect(carryScope(TEAM, { ...host, tui: false })).toBe("none");
	});

	test("it is the first line of the approval, alone or with the first approval's notice on the same line", () => {
		const repo = "이 승인은 이 저장소의 새 세션에도 적용됩니다(자동 위임 선택 포함) · 지우기: /storm reset";
		expect(carryLine("repo")).toBe(repo);
		expect(carryLine("worktree")).toBe("이 승인은 이 작업 트리의 새 세션에도 적용됩니다(자동 위임 선택 포함) · 지우기: /storm reset");
		const first = (view: Parameters<typeof renderApproval>[3]) => renderApproval("요약", undefined, TEAM, { context: "문맥", ...view }).split("\n")[0];
		expect(first({ carry: "repo" })).toBe(repo);
		expect(first({ carry: "repo", carryFirst: "on" })).toBe(`${AUTO_DISCLOSURE} · ${repo}`);
		expect(first({ carry: "worktree", carryFirst: "off" })).toBe(`자동 위임은 이 저장소에서 꺼 둔 대로 꺼져 있습니다(켜기: /storm auto) · ${carryLine("worktree")}`);
		expect(first({ carry: "none", carryFirst: "on" })).toBe("문맥");
		expect(first({})).toBe("문맥");
	});
});

describe("writing", () => {
	test("a failed write leaves no old record behind", async () => {
		await recordTeam();
		expect((await read()).outcome).toBe("import");
		// The record cannot be serialized: nothing replaces the old one, so the old one goes.
		const unwritable = { ...TEAM, rounds: 2n as unknown as number };
		const repo = await state();
		expect(
			await writeCarryTeam({ agentDir: env.agentDir, repo: repo.repo, target: repo.repo.root, targetKey: repo.store.targetKey, config: unwritable, configHash: configHash(TEAM), shadowedAgents: [], carry: true, approvedAt: new Date().toISOString() }),
		).toBe(false);
		expect(existsSync((await paths()).team)).toBe(false);
		expect((await read()).outcome).toBe("none");
		// The same when the git directory cannot be identified.
		await recordTeam();
		const current = await state();
		const warnings: string[] = [];
		expect(
			await writeCarryTeam(
				{
					agentDir: env.agentDir,
					repo: { ...current.repo, commonDir: path.join(project.tmp, "missing-git-dir") },
					target: current.repo.root,
					targetKey: current.store.targetKey,
					config: { ...TEAM, rounds: 2 },
					configHash: configHash({ ...TEAM, rounds: 2 }),
					shadowedAgents: [],
					carry: true,
					approvedAt: new Date().toISOString(),
				},
				{ warn: message => warnings.push(message) },
			),
		).toBe(false);
		expect(existsSync((await paths()).team)).toBe(false);
		// The old record is gone, so there is nothing to warn about.
		expect(warnings).toEqual([]);
	});

	test("an old record that can be neither replaced nor removed is a warning", async () => {
		const files = await paths();
		for (const file of [files.team, files.auto]) {
			await mkdir(file, { recursive: true });
			await writeFile(path.join(file, "in-the-way"), "");
		}
		const current = await state();
		const warnings: string[] = [];
		const warn = (message: string) => warnings.push(message);
		expect(
			await writeCarryTeam(
				{ agentDir: env.agentDir, repo: current.repo, target: current.repo.root, targetKey: current.store.targetKey, config: TEAM, configHash: configHash(TEAM), shadowedAgents: [], carry: true, approvedAt: new Date().toISOString() },
				{ warn },
			),
		).toBe(false);
		expect(await writeCarryAuto(env.agentDir, current.repo, "off", { warn })).toBe(false);
		expect(warnings).toHaveLength(2);
		expect(warnings[0]).toContain("팀 기록");
		expect(warnings[1]).toContain("자동 위임 선택");
		for (const warning of warnings) expect(warning).toContain("지우지 못했습니다");
	});

	test("a failed auto write removes the record and warns: an off choice never turns into on", async () => {
		const repo = (await state()).repo;
		await recordTeam();
		await writeCarryAuto(env.agentDir, repo, "on");
		const warnings: string[] = [];
		expect(await writeCarryAuto(env.agentDir, repo, "off", { now: new Date(Number.NaN), warn: message => warnings.push(message) })).toBe(false);
		expect(existsSync((await paths()).auto)).toBe(false);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("그 기록을 지웠습니다");
		expect(await readCarryAuto(env.agentDir, repo)).toBe("off");
		expect(await carryAutoOff(env.agentDir, repo)).toBe(true);
	});

	test("a target outside git writes nothing", async () => {
		const current = await state();
		const dir = { repoId: current.repo.repoId, kind: "dir" as const, root: current.repo.root };
		expect(await writeCarryTeam({ agentDir: env.agentDir, repo: dir, target: current.repo.root, targetKey: current.store.targetKey, config: TEAM, configHash: configHash(TEAM), shadowedAgents: [], carry: true, approvedAt: new Date().toISOString() })).toBe(false);
		expect(await writeCarryAuto(env.agentDir, dir, "on")).toBe(false);
		await writeCarryUsed(env.agentDir, dir);
		expect(existsSync(path.dirname((await paths()).team))).toBe(false);
	});

	test("the auto choice, the last use and the team are three files: writes that overlap change only their own value", async () => {
		await recordTeam();
		const repo = (await state()).repo;
		const files = await paths();
		const team = await readFile(files.team, "utf8");
		const used = new Date(Date.now() - 2 * HOUR);
		await Promise.all([writeCarryAuto(env.agentDir, repo, "on"), writeCarryUsed(env.agentDir, repo, used), writeCarryAuto(env.agentDir, repo, "on"), writeCarryUsed(env.agentDir, repo, used)]);
		expect(await readFile(files.team, "utf8")).toBe(team);
		expect(JSON.parse(await readFile(files.used, "utf8"))).toEqual({ schema: "storm.carry-used/v1", lastUsedAt: used.toISOString() });
		expect(JSON.parse(await readFile(files.auto, "utf8"))).toMatchObject({ schema: "storm.carry-auto/v1", auto: "on" });
		const decision = await read();
		expect(decision.outcome === "import" && decision.auto).toBe("on");
		expect(decision.outcome === "import" && decision.config).toEqual(TEAM);
		// The last choice wins, and the team record is still the same bytes.
		await writeCarryAuto(env.agentDir, repo, "off");
		expect(await readCarryAuto(env.agentDir, repo)).toBe("off");
		expect(await carryAutoOff(env.agentDir, repo)).toBe(true);
		expect(await readFile(files.team, "utf8")).toBe(team);
	});

	test("an explicit off is kept whatever the team records say; only an absent one lets the team record decide", async () => {
		const repo = (await state()).repo;
		// Nothing saved anywhere: a repository Storm has never seen starts with the first approval's default on.
		expect(await carryAutoOff(env.agentDir, repo)).toBe(false);
		// A saved off is the repository's choice on its own: no team record has to hold it up.
		await writeCarryAuto(env.agentDir, repo, "off");
		expect(await carryAutoOff(env.agentDir, repo)).toBe(true);
		// With no saved choice at all, a readable team record makes the repository off.
		await recordTeam();
		await rm((await paths()).auto);
		expect(await carryAutoOff(env.agentDir, repo)).toBe(true);
		// A saved on is on, team record or not.
		await writeCarryAuto(env.agentDir, repo, "on");
		expect(await carryAutoOff(env.agentDir, repo)).toBe(false);
		// A damaged choice is no choice: the team record decides, as it does for a record nobody wrote.
		await writeFile((await paths()).auto, "{\"schema\":\"storm.carry-auto/v1\",\"auto\":\"on\"");
		expect(await carryAutoOff(env.agentDir, repo)).toBe(true);
		expect(await readCarryAuto(env.agentDir, repo)).toBe("off");
		await rm((await paths()).team);
		expect(await carryAutoOff(env.agentDir, repo)).toBe(false);
	});

	test("a carry directory that is a symlink is written by nobody, and nothing reaches the directory it names", async () => {
		const elsewhere = path.join(project.tmp, "elsewhere");
		await mkdir(elsewhere, { recursive: true });
		await mkdir(path.join(env.agentDir, "storm"), { recursive: true });
		await symlink(elsewhere, carryPaths(env.agentDir, (await state()).repo.repoId).dir);
		const current = await state();
		const warnings: string[] = [];
		const warn = (message: string) => warnings.push(message);
		expect(
			await writeCarryTeam(
				{
					agentDir: env.agentDir,
					repo: current.repo,
					target: current.repo.root,
					targetKey: current.store.targetKey,
					config: TEAM,
					configHash: configHash(TEAM),
					shadowedAgents: [],
					carry: true,
					approvedAt: new Date().toISOString(),
				},
				{ warn },
			),
		).toBe(false);
		expect(await writeCarryAuto(env.agentDir, current.repo, "on", { warn })).toBe(false);
		await writeCarryUsed(env.agentDir, current.repo);
		expect(warnings).toHaveLength(2);
		for (const warning of warnings) expect(warning).toContain("storm/carry");
		// The directory the link names stays empty, and no reader finds a record below the profile either.
		expect(await readdir(elsewhere)).toEqual([]);
		expect((await read()).outcome).toBe("none");
	});

	test("a team record removes the older last-team file of that target", async () => {
		const current = await state();
		const legacy = lastTeamPath(env.agentDir, current.store.targetKey);
		await mkdir(path.dirname(legacy), { recursive: true });
		await writeFile(legacy, JSON.stringify({ schema: "storm.last-team/v1", savedAt: new Date().toISOString(), config: TEAM }));
		await recordTeam();
		expect(existsSync(legacy)).toBe(false);
	});
});

describe("adopting", () => {
	const importable = async () => {
		const decision = await read();
		if (decision.outcome !== "import") throw new Error("expected an importable record");
		return decision;
	};

	test("the team enters with where it came from, and the record is left as it was for the next session", async () => {
		await recordTeam();
		await writeCarryAuto(env.agentDir, (await state()).repo, "on");
		const team = await readFile((await paths()).team, "utf8");
		const decision = await importable();
		const next = session("carry-next");
		const adopted = await adoptCarry((await loadProjectState(next)).store, decision);
		expect(adopted?.auto).toBe("on");
		const loaded = await loadProjectState(next);
		expect(isApproved(loaded)).toBe(true);
		expect(loaded.config.status === "ok" && loaded.config.hash).toBe(decision.hash);
		expect(loaded.approval?.carriedFrom).toEqual({ approvedAt: decision.approvedAt, target: loaded.repo.root });
		expect(loaded.approval?.carryShown).toBe(true);
		expect(await readAutoDelegationChoice(loaded.sessionDir)).toBe("on");
		// Not its approvedAt, not `carry`: a third session imports the same record.
		expect(await readFile((await paths()).team, "utf8")).toBe(team);
		expect(existsSync((await paths()).used)).toBe(true);
		expect((await read()).outcome).toBe("import");
		expect((await loadProjectState(session("carry-third"))).config.status).toBe("missing");
	});

	test("a choice the session already made stays, and the notice says what is in force", async () => {
		await recordTeam(TEAM, { approvedAt: "2026-03-04T12:00:00.000Z" });
		await writeCarryUsed(env.agentDir, (await state()).repo);
		await writeCarryAuto(env.agentDir, (await state()).repo, "on");
		const decision = await importable();
		const next = await loadProjectState(session("carry-own-choice"));
		await writeAutoDelegation(next.sessionDir, false);
		const adopted = await adoptCarry(next.store, decision);
		expect(adopted?.auto).toBe("off");
		expect(await readAutoDelegationChoice(next.sessionDir)).toBe("off");
		if (adopted === undefined) throw new Error("expected an adoption");
		const hash = configHash(TEAM).replace(/^jcs-sha256:/, "").slice(0, 8);
		expect(hash).toHaveLength(8);
		expect(carryNotice(adopted, [])).toBe(`${CARRIED}(${hash} · 2026-03-04) · 자동 위임 꺼짐 · 바꾸려면 /storm`);
		expect(carryNotice({ ...adopted, auto: "on" }, ["b/z"])).toBe(`${CARRIED}(${hash} · 2026-03-04) · 자동 위임 켜짐 · 바꾸려면 /storm · 지금 인증되지 않는 모델: b/z`);
	});

	test("a record another session replaced while this one waited is not carried: the next /storm judges it", async () => {
		await recordTeam(TEAM, { approvedAt: new Date(Date.now() - HOUR).toISOString() });
		const decision = await importable();
		// The lock is taken after this read: another TUI session saves its own team first.
		await recordTeam({ ...TEAM, rounds: 3 }, { approvedAt: new Date().toISOString() });
		const racing = session("carry-racing");
		expect(await adoptCarry((await loadProjectState(racing)).store, decision)).toBeUndefined();
		expect((await loadProjectState(racing)).config.status).toBe("missing");
		// Nothing was approved for it and no use was recorded: the newer record is the one offered now.
		expect((await read()).outcome).toBe("import");
		const again = await read();
		expect(again.outcome === "import" && again.config.rounds).toBe(3);
		expect(existsSync((await paths()).used)).toBe(false);
		// The same when the record is gone altogether.
		const stale = await importable();
		await rm((await paths()).team);
		expect(await adoptCarry((await loadProjectState(session("carry-gone"))).store, stale)).toBeUndefined();
	});

	test("a config that is already there wins, valid or not: the adoption writes nothing", async () => {
		await recordTeam();
		const decision = await importable();
		const target = await loadProjectState(env);
		await writeConfig(target.sessionDir, { ...TEAM, rounds: 7 });
		expect(await adoptCarry(target.store, decision)).toBeUndefined();
		const loaded = await loadProjectState(env);
		expect(loaded.config.status === "ok" && loaded.config.config.rounds).toBe(7);
		expect(isApproved(loaded)).toBe(false);
		const broken = await loadProjectState(session("carry-broken"));
		await mkdir(broken.sessionDir, { recursive: true });
		await writeFile(configPath(broken.sessionDir), "{");
		expect(await adoptCarry(broken.store, decision)).toBeUndefined();
		expect(await readFile(configPath(broken.sessionDir), "utf8")).toBe("{");
		expect(await broken.store.list()).toEqual([]);
	});
});

describe("which saves write the record", () => {
	/** An unapproved config in the session, approved at `/storm`: the dialog and what it left. */
	const approveAtHub = async (from: FlowEnv, config: StormConfig) => {
		await writeConfig((await loadProjectState(from)).sessionDir, config);
		const f = scriptedUi([APPROVE]);
		await hubFlow(from, f.ui);
		expect(f.selects).toHaveLength(1);
		return f.selects[0]?.markdown ?? "";
	};

	test("an approval that showed the scope line is carried, with the automatic delegation it switched on", async () => {
		const markdown = await approveAtHub(env, TEAM);
		expect(markdown.split("\n")[0]).toBe(`${AUTO_DISCLOSURE} · ${carryLine("repo")}`);
		expect(markdown.split(AUTO_DISCLOSURE)).toHaveLength(2);
		const first = await state();
		expect(first.approval?.carryShown).toBe(true);
		expect(await teamRecord()).toMatchObject({ carry: true, approvedAt: first.approval?.approvedAt, configHash: configHash(TEAM) });
		expect(await readAutoDelegationChoice(first.sessionDir)).toBe("on");
		expect(await readCarryAuto(env.agentDir, first.repo)).toBe("on");

		// The next session: no approval dialog, the team, its approval and the choice; and the one after it the same.
		// `/storm` then goes on to the hub it was opened for (`pick(-1)`: 닫기).
		for (const id of ["carry-second", "carry-third"]) {
			const next = session(id);
			const f = scriptedUi([pick(-1)]);
			await hubFlow(next, f.ui);
			expect(f.selects.map(select => select.title)).toEqual(["Storm 메뉴"]);
			expect(f.notes).toHaveLength(1);
			expect(f.notes[0]).toContain(CARRIED);
			expect(f.notes[0]).toContain("자동 위임 켜짐");
			const loaded = await loadProjectState(next);
			expect(isApproved(loaded)).toBe(true);
			expect(loaded.approval?.carriedFrom?.approvedAt).toBe(first.approval?.approvedAt);
			expect(await readAutoDelegationChoice(loaded.sessionDir)).toBe("on");
			expect(await teamRecord()).toMatchObject({ carry: true, approvedAt: first.approval?.approvedAt });
		}
		// A carried session is not a first approval: a later change shows the line without the notice.
		const second = session("carry-second");
		await writeConfig((await loadProjectState(second)).sessionDir, { ...TEAM, rounds: 4 });
		const again = scriptedUi([APPROVE]);
		await hubFlow(second, again.ui);
		expect(again.selects[0]?.markdown?.split("\n")[0]).toBe(carryLine("repo"));
		expect(await teamRecord()).toMatchObject({ carry: true, configHash: configHash({ ...TEAM, rounds: 4 }) });
	});

	test("a later approval that shows the scope line saves the choice this repository has no record of yet", async () => {
		await approveAtHub(env, TEAM);
		const repo = (await state()).repo;
		const files = await paths();
		expect(await readCarryAuto(env.agentDir, repo)).toBe("on");
		// This session chooses off and approves another team: not its first approval, but the line it showed still names
		// the choice the next session starts with, and there is no record of one yet.
		await rm(files.auto);
		await writeAutoDelegation((await state()).sessionDir, false);
		await approveAtHub(env, { ...TEAM, rounds: 4 });
		expect((await state()).approval?.carryShown).toBe(true);
		expect(JSON.parse(await readFile(files.auto, "utf8"))).toMatchObject({ schema: "storm.carry-auto/v1", auto: "off" });
		expect(await readCarryAuto(env.agentDir, repo)).toBe("off");
		// A record that is already there is nobody else's to change, even when this session chose the other way.
		await writeAutoDelegation((await state()).sessionDir, true);
		await approveAtHub(env, { ...TEAM, rounds: 6 });
		expect(await readCarryAuto(env.agentDir, repo)).toBe("off");
	});

	test("a team with commands is approved for its worktree", async () => {
		const markdown = await approveAtHub(env, COMMANDS);
		const withBirthtime = (await gitDirIdentity((await state()).repo))?.birthtimeMs !== null;
		if (withBirthtime) expect(markdown.split("\n")[0]).toBe(`${AUTO_DISCLOSURE} · ${carryLine("worktree")}`);
		else expect(markdown).not.toContain("새 세션에도 적용됩니다");
		expect(await teamRecord()).toMatchObject({ carry: withBirthtime, target: project.root });
	});

	test("a team with a trial has no scope line: the record is a suggestion and the next session is asked", async () => {
		const markdown = await approveAtHub(env, WITH_TRIAL);
		expect(markdown).not.toContain("새 세션에도 적용됩니다");
		expect(markdown.startsWith(AUTO_DISCLOSURE)).toBe(true);
		const first = await state();
		expect(first.approval?.carryShown).toBeUndefined();
		expect(await teamRecord()).toMatchObject({ carry: false, configHash: configHash(WITH_TRIAL) });
		// The choice a line-less first approval switched on is this session's alone.
		expect(await readAutoDelegationChoice(first.sessionDir)).toBe("on");
		expect(existsSync((await paths()).auto)).toBe(false);

		const next = session("carry-after-trial");
		const f = scriptedUi([CANCEL]);
		await hubFlow(next, f.ui);
		expect(f.selects).toHaveLength(1);
		expect(f.selects[0]?.options).toEqual([APPROVE, LAST_TEAM.recommend, CANCEL]);
		expect(f.selects[0]?.markdown).toContain(LAST_TEAM.summary);
		expect(f.selects[0]?.markdown).toContain("c/j");
		expect((await loadProjectState(next)).config.status).toBe("missing");
	});

	test("keeping the current model after a trial saves without a dialog: the record becomes a suggestion", async () => {
		await approveAndSave(await state(), WITH_TRIAL, { shadowedAgents: [] });
		await writeAutoDelegation((await state()).sessionDir, false);
		await recordTeam(WITH_TRIAL, { carry: true });
		const f = scriptedUi([pick(1), pick(-1)]);
		await hubFlow(env, f.ui);
		const kept = await state();
		expect(kept.config.status === "ok" && kept.config.config).toEqual(TEAM);
		expect(kept.approval?.carryShown).toBeUndefined();
		expect(await teamRecord()).toMatchObject({ carry: false, configHash: configHash(TEAM), approvedAt: kept.approval?.approvedAt });
		expect(await reason()).toBe("carry-false");
	});

	test("rolling back rewrites the record from the restored approval: carried only if that approval showed the line", async () => {
		// Two approvals without the line, as 0.36 left them, under a record that may be carried.
		await approveAndSave(await state(), TEAM, { shadowedAgents: [] });
		await writeAutoDelegation((await state()).sessionDir, false);
		const plain = (await state()).approval;
		await approveAndSave(await state(), { ...TEAM, rounds: 2 }, { shadowedAgents: [] });
		await recordTeam({ ...TEAM, rounds: 2 });
		await hubFlow(env, scriptedUi([SETTINGS, ROLLBACK, pick(0), pick(0)]).ui);
		expect((await state()).config).toMatchObject({ hash: configHash(TEAM) });
		expect(await teamRecord()).toMatchObject({ carry: false, configHash: configHash(TEAM), approvedAt: plain?.approvedAt });
		expect(await reason()).toBe("carry-false");

		// The same in a session whose approvals showed the line.
		const shown = session("carry-rollback-shown");
		await approveAndSave(await loadProjectState(shown), TEAM, { shadowedAgents: [] }, { carry: true });
		await writeAutoDelegation((await loadProjectState(shown)).sessionDir, false);
		const lined = (await loadProjectState(shown)).approval;
		expect(lined?.carryShown).toBe(true);
		await approveAndSave(await loadProjectState(shown), { ...TEAM, rounds: 3 }, { shadowedAgents: [] }, { carry: true });
		expect(await teamRecord()).toMatchObject({ carry: true, configHash: configHash({ ...TEAM, rounds: 3 }) });
		await hubFlow(shown, scriptedUi([SETTINGS, ROLLBACK, pick(0), pick(0)]).ui);
		expect(await teamRecord()).toMatchObject({ carry: true, configHash: configHash(TEAM), approvedAt: lined?.approvedAt });
		expect((await read()).outcome).toBe("import");
	});

	test("rolling back to a carried approval keeps the time the user approved it", async () => {
		const approvedAt = new Date(Date.now() - 3 * DAY).toISOString();
		await recordTeam(TEAM, { approvedAt });
		const carried = session("carry-rollback-carried");
		await hubFlow(carried, scriptedUi([pick(-1)]).ui);
		expect((await loadProjectState(carried)).approval?.carriedFrom?.approvedAt).toBe(approvedAt);
		await approveAndSave(await loadProjectState(carried), { ...TEAM, rounds: 5 }, { shadowedAgents: [] }, { carry: true });
		expect((await teamRecord()).approvedAt).not.toBe(approvedAt);
		await hubFlow(carried, scriptedUi([SETTINGS, ROLLBACK, pick(0), pick(0)]).ui);
		expect(await teamRecord()).toMatchObject({ carry: true, configHash: configHash(TEAM), approvedAt });
	});

	test("the shared approval path, the storm tool included, shows the line and saves with it only in a TUI session", async () => {
		const decide = async (id: string, tui: boolean, config: StormConfig) => {
			const from = session(id);
			const f = scriptedUi([APPROVE]);
			const saved: Array<boolean | undefined> = [];
			const host: DecideHost = {
				ui: f.ui,
				loadState: () => loadProjectState(from),
				approveAndSave: (current, next, scope, carry) => {
					saved.push(carry);
					return approveAndSave(current, next, scope, carry === undefined ? {} : { carry });
				},
				carrySession: () => tui,
			};
			const decision = await decideProposal(host, await loadProjectState(from), { kind: "setup", summary: "팀", config });
			expect(decision.outcome).toBe("approved");
			return { saved, first: f.selects[0]?.markdown?.split("\n")[0], approval: (await loadProjectState(from)).approval };
		};
		const shown = await decide("carry-decide-tui", true, TEAM);
		expect(shown.first).toBe(carryLine("repo"));
		expect(shown.saved).toEqual([true]);
		expect(shown.approval?.carryShown).toBe(true);
		expect(await teamRecord()).toMatchObject({ carry: true, configHash: configHash(TEAM) });
		// No line for a team with a trial: the save is a suggestion.
		const lineless = await decide("carry-decide-trial", true, WITH_TRIAL);
		expect(lineless.first).not.toContain("새 세션에도 적용됩니다");
		expect(lineless.saved).toEqual([false]);
		expect(lineless.approval?.carryShown).toBeUndefined();
		expect(await teamRecord()).toMatchObject({ carry: false, configHash: configHash(WITH_TRIAL) });
		// Not a TUI session: no line, and the record stays as the last TUI save left it.
		const rpc = await decide("carry-decide-rpc", false, { ...TEAM, rounds: 2 });
		expect(rpc.first).not.toContain("새 세션에도 적용됩니다");
		expect(rpc.saved).toEqual([undefined]);
		expect(await teamRecord()).toMatchObject({ carry: false, configHash: configHash(WITH_TRIAL) });
	});

	test("an RPC session neither writes the record nor reads it", async () => {
		await recordTeam({ ...TEAM, rounds: 8 });
		const before = await readFile((await paths()).team, "utf8");
		const rpc: FlowEnv = { ...withSession(project, "carry-rpc"), tui: false, carryAuth: allAuthenticated };
		// A session without a team is not handed the record (this profile has no model to recommend one from).
		const empty = scriptedUi([]);
		await hubFlow(rpc, empty.ui);
		expect(empty.notes.some(note => note.includes(CARRIED))).toBe(false);
		expect((await loadProjectState(rpc)).config.status).toBe("missing");
		const markdown = await approveAtHub(rpc, TEAM);
		expect(markdown).not.toContain("새 세션에도 적용됩니다");
		expect(markdown.startsWith(AUTO_DISCLOSURE)).toBe(true);
		const approved = await loadProjectState(rpc);
		expect(isApproved(approved)).toBe(true);
		expect(approved.approval?.carryShown).toBeUndefined();
		expect(await readFile((await paths()).team, "utf8")).toBe(before);
		// Its /storm auto is this session's alone too.
		await autoDelegationFlow(rpc, scriptedUi([AUTO.disable]).ui);
		expect(await readAutoDelegationChoice(approved.sessionDir)).toBe("off");
		expect(existsSync((await paths()).auto)).toBe(false);
	});

	test("a directory outside git is approved per session as before", async () => {
		const plain = await makeProject();
		try {
			const outside: FlowEnv = { ...plain.env, tui: true, carryAuth: allAuthenticated };
			await writeConfig(plain.sessionDir, TEAM);
			const f = scriptedUi([APPROVE]);
			await hubFlow(outside, f.ui);
			expect(f.selects[0]?.markdown).not.toContain("새 세션에도 적용됩니다");
			expect(f.selects[0]?.markdown?.startsWith(AUTO_DISCLOSURE)).toBe(true);
			const approved = await loadProjectState(outside);
			expect(isApproved(approved)).toBe(true);
			expect(approved.approval?.carryShown).toBeUndefined();
			expect(existsSync(path.join(plain.agentDir, "storm", "carry"))).toBe(false);
			// Nothing is carried either: the next session starts without a team.
			const next: FlowEnv = { ...outside, sessionId: "carry-outside-next" };
			await hubFlow(next, scriptedUi([]).ui);
			expect((await loadProjectState(next)).config.status).toBe("missing");
		} finally {
			await plain.remove();
		}
	});
});

describe("a session without a team at /storm", () => {
	test("a record that cannot be carried now opens the approval dialog with its team; approving it makes it carried again", async () => {
		await recordTeam(TEAM, { carry: false, approvedAt: new Date(Date.now() - 2 * DAY).toISOString() });
		const next = session("carry-suggested");
		const f = scriptedUi([APPROVE]);
		await hubFlow(next, f.ui);
		expect(f.selects).toHaveLength(1);
		expect(f.selects[0]?.options).toEqual([APPROVE, LAST_TEAM.recommend, CANCEL]);
		const markdown = f.selects[0]?.markdown ?? "";
		expect(markdown).toContain("이 저장소에서 지난번에 승인한 팀입니다");
		expect(markdown).toContain("a/x, b/z");
		const loaded = await loadProjectState(next);
		expect(isApproved(loaded)).toBe(true);
		expect(loaded.approval?.carriedFrom).toBeUndefined();
		expect(loaded.approval?.carryShown).toBe(true);
		expect(await teamRecord()).toMatchObject({ carry: true, approvedAt: loaded.approval?.approvedAt });
		const third = session("carry-after-suggested");
		const g = scriptedUi([pick(-1)]);
		await hubFlow(third, g.ui);
		expect(g.notes[0]).toContain(CARRIED);
		expect(g.selects.map(select => select.title)).toEqual(["Storm 메뉴"]);
	});

	test("`/storm <request>` in a fresh session carries the team in without opening the hub", async () => {
		await recordTeam(TEAM, { approvedAt: new Date(Date.now() - DAY).toISOString() });
		const next = session("carry-then-request");
		const f = scriptedUi([]);
		expect(await teamlessFlow(next, f.ui)).toBe(true);
		// No dialog at all: the request that led here runs on the carried team.
		expect(f.selects).toEqual([]);
		expect(f.notes[0]).toContain(CARRIED);
		expect(isApproved(await loadProjectState(next))).toBe(true);

		// A suggestion only (here: not carried) asks once; cancelling leaves no team and the request ends.
		await recordTeam(TEAM, { carry: false });
		const other = session("suggest-then-request");
		const g = scriptedUi([CANCEL]);
		expect(await teamlessFlow(other, g.ui)).toBe(false);
		expect(g.selects).toHaveLength(1);
		expect((await loadProjectState(other)).config.status).toBe("missing");
	});

	test("a session that carried the team goes on to the hub, whose rows act on the carried team", async () => {
		await recordTeam(TEAM, { approvedAt: new Date(Date.now() - DAY).toISOString() });
		const next = session("carry-then-hub");
		const f = scriptedUi([SETTINGS, pick(-1)]);
		await hubFlow(next, f.ui);
		expect(f.selects.map(select => select.title)).toEqual(["Storm 메뉴", "Storm 설정"]);
		expect(f.notes[0]).toContain(CARRIED);
		expect(isApproved(await loadProjectState(next))).toBe(true);
	});

	test("the first approval in a repository that saved off, or saved nothing, keeps automatic delegation off", async () => {
		await recordTeam(TEAM, { carry: false });
		const repo = (await state()).repo;
		for (const saved of ["off", undefined] as const) {
			if (saved) await writeCarryAuto(env.agentDir, repo, saved);
			else await rm((await paths()).auto);
			const next = session(`carry-off-${saved}`);
			const f = scriptedUi([APPROVE]);
			await hubFlow(next, f.ui);
			expect(f.selects[0]?.markdown?.split("\n")[0]).toBe(`${AUTO_OFF_DISCLOSURE} · ${carryLine("repo")}`);
			expect(AUTO_OFF_DISCLOSURE).toBe("자동 위임은 이 저장소에서 꺼 둔 대로 꺼져 있습니다(켜기: /storm auto)");
			expect(f.selects[0]?.markdown).not.toContain(AUTO_DISCLOSURE);
			const loaded = await loadProjectState(next);
			expect(isApproved(loaded)).toBe(true);
			expect(await readAutoDelegationChoice(loaded.sessionDir)).toBe("off");
			expect(f.notes.some(note => note.includes("자동 위임을 켰습니다"))).toBe(false);
			expect(await readCarryAuto(env.agentDir, repo)).toBe("off");
			// That approval rewrote the record as carried; make it a suggestion again for the next round.
			await recordTeam(TEAM, { carry: false });
		}
		// With a saved on, the first approval switches it on as it always did.
		await writeCarryAuto(env.agentDir, repo, "on");
		const next = session("carry-on");
		const f = scriptedUi([APPROVE]);
		await hubFlow(next, f.ui);
		expect(f.selects[0]?.markdown?.split("\n")[0]).toBe(`${AUTO_DISCLOSURE} · ${carryLine("repo")}`);
		expect(await readAutoDelegationChoice((await loadProjectState(next)).sessionDir)).toBe("on");
	});

	test("/storm auto saves the choice for the repository: the next session starts with it", async () => {
		await approveAndSave(await state(), TEAM, { shadowedAgents: [] }, { carry: true });
		await writeAutoDelegation((await state()).sessionDir, true);
		const repo = (await state()).repo;
		const off = scriptedUi([AUTO.disable]);
		await autoDelegationFlow(env, off.ui);
		expect(off.notes.at(-1)).toContain("이 저장소의 새 세션도 이 선택으로 시작합니다");
		expect(JSON.parse(await readFile((await paths()).auto, "utf8"))).toMatchObject({ schema: "storm.carry-auto/v1", auto: "off" });
		const second = session("carry-auto-off");
		const f = scriptedUi([pick(-1)]);
		await hubFlow(second, f.ui);
		expect(f.notes[0]).toContain("자동 위임 꺼짐");
		expect(await readAutoDelegationChoice((await loadProjectState(second)).sessionDir)).toBe("off");
		// Switching it on there is the repository's last choice from then on; the first session keeps its own.
		await autoDelegationFlow(second, scriptedUi([AUTO.enable]).ui);
		expect(await readCarryAuto(env.agentDir, repo)).toBe("on");
		expect(await readAutoDelegationChoice((await state()).sessionDir)).toBe("off");
		const third = session("carry-auto-on");
		const g = scriptedUi([pick(-1)]);
		await hubFlow(third, g.ui);
		expect(g.notes[0]).toContain("자동 위임 켜짐");
		expect(await readAutoDelegationChoice((await loadProjectState(third)).sessionDir)).toBe("on");
	});

	test("a record this build refuses falls back to the older last-team suggestion, then to the recommendation", async () => {
		await recordTeam();
		await editRecord(record => {
			record.approvedAt = "2999-01-01T00:00:00.000Z";
		});
		const next = session("carry-refused");
		const legacy = lastTeamPath(env.agentDir, (await loadProjectState(next)).store.targetKey);
		await mkdir(path.dirname(legacy), { recursive: true });
		await writeFile(legacy, JSON.stringify({ schema: "storm.last-team/v1", savedAt: new Date().toISOString(), config: { ...TEAM, rounds: 6 } }));
		const f = scriptedUi([CANCEL]);
		await hubFlow(next, f.ui);
		expect(f.selects).toHaveLength(1);
		expect(f.selects[0]?.markdown).toContain("이 작업 대상에서 지난번에 승인한 팀입니다");
		// No readable team record: the first approval's default is on, as in a repository Storm never saw.
		expect(f.selects[0]?.markdown?.split("\n")[0]).toBe(`${AUTO_DISCLOSURE} · ${carryLine("repo")}`);
		await rm(legacy);
		const g = scriptedUi([]);
		await hubFlow(next, g.ui);
		expect(g.selects).toEqual([]);
		expect(g.notes.at(-1)).toContain("팀을 추천할 수 없습니다");
	});
});

describe("reset", () => {
	test("reset removes the three records and this session is not handed the team again in this process", async () => {
		await approveAndSave(await state(), TEAM, { shadowedAgents: [] }, { carry: true });
		const repo = (await state()).repo;
		await writeCarryUsed(env.agentDir, repo);
		await writeCarryAuto(env.agentDir, repo, "on");
		// Another session carried the team before the reset.
		const other = session("carry-before-reset");
		await hubFlow(other, scriptedUi([pick(-1)]).ui);
		expect(isApproved(await loadProjectState(other))).toBe(true);

		const f = scriptedUi([pick(0)]);
		expect(await resetFlow(env, f.ui)).toBe(true);
		const listed = f.selects[0]?.markdown ?? "";
		expect(listed).toContain("### 지울 것 (같은 저장소의 이어 쓰기 기록)");
		for (const part of ["팀 기록", "자동 위임 선택 기록", "사용 기록", "이미 들인 다른 세션의 승인과 팀 설정은 그대로입니다"]) expect(listed).toContain(part);
		expect(f.notes.at(-1)).toContain("이 저장소의 이어 쓰기 기록(팀·자동 위임·사용)도 지웠습니다");
		const files = await paths();
		for (const file of [files.team, files.auto, files.used]) expect(existsSync(file)).toBe(false);
		expect(await readCarryAuto(env.agentDir, repo)).toBe("off");
		expect(isApproved(await loadProjectState(other))).toBe(true);
		expect(carrySuppressed(env.agentDir, env.sessionId)).toBe(true);
		expect(carrySuppressed(env.agentDir, other.sessionId)).toBe(false);

		// A record written again (by another session) is offered here, never handed over; a new session carries it.
		await recordTeam();
		const g = scriptedUi([CANCEL]);
		await hubFlow(env, g.ui);
		expect(g.selects).toHaveLength(1);
		expect(g.selects[0]?.options).toEqual([APPROVE, LAST_TEAM.recommend, CANCEL]);
		expect(g.notes.some(note => note.includes(CARRIED))).toBe(false);
		expect((await state()).config.status).toBe("missing");
		const fresh = session("carry-after-reset");
		const h = scriptedUi([pick(-1)]);
		await hubFlow(fresh, h.ui);
		expect(h.notes[0]).toContain(CARRIED);
		expect(h.selects.map(select => select.title)).toEqual(["Storm 메뉴"]);
	});

	test("records the reset cannot remove are a warning: the session is gone and the reset still says it worked", async () => {
		await recordTeam();
		const repo = (await state()).repo;
		await writeCarryAuto(env.agentDir, repo, "on");
		const files = await paths();
		// A directory where a record belongs: removing it fails, after the session store is already deleted.
		await rm(files.team, { force: true });
		await mkdir(files.team, { recursive: true });
		await writeFile(path.join(files.team, "in-the-way"), "");
		const suggested = lastTeamPath(env.agentDir, (await state()).store.targetKey);
		await rm(suggested, { force: true });
		await mkdir(suggested, { recursive: true });
		await writeFile(path.join(suggested, "in-the-way"), "");
		const f = scriptedUi([pick(0)]);
		expect(await resetFlow(env, f.ui)).toBe(true);
		expect((await loadProjectState(env)).config.status).toBe("missing");
		const warning = f.notices.find(notice => notice.level === "warning");
		expect(warning?.text).toContain("지우지 못했습니다");
		expect(warning?.text).toContain("/storm reset");
	});

	test("a session holding nothing but the repository's records can still clear them", async () => {
		await recordTeam();
		const empty = session("carry-reset-empty");
		const f = scriptedUi([pick(0)]);
		expect(await resetFlow(empty, f.ui)).toBe(true);
		expect(f.selects[0]?.title).toBe("이 저장소의 이어 쓰기 기록을 지울까요? 되돌릴 수 없습니다.");
		expect(existsSync((await paths()).team)).toBe(false);
	});
});
