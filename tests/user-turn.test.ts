import { describe, expect, test } from "bun:test";
import { agentRows, HUB_HINT, renderAgentReport, renderAgentRows } from "../src/report/agents.ts";
import { latestModelStop, modelStopLabel, newestModelStop } from "../src/report/model-stop.ts";
import { writeRun } from "../src/runtime/run.ts";
import { MODEL_CHANGE_CAUSES, modelMismatchNotice, modelStopUserNotice } from "../src/policy/model-check.ts";
import { userDirectedLine } from "../src/runtime/unplanned.ts";
import {
	admitUserTurn,
	endUserTurn,
	isUserStop,
	registerUserTurnDirector,
	unregisterUserTurnDirector,
	USER_INTERRUPT_LABEL,
	USER_TURN_NO_RUN,
	userOriginInputs,
	userStopDirectorNotice,
	userTurnDirectorNotice,
} from "../src/runtime/user-turn.ts";
import type { AgentEntry, InfoLine, SpawnRecord, StormConfig } from "../src/types.ts";
import { makeProject, TEAM } from "./support.ts";
import { runRecord } from "./fixtures.ts";

const assistant = { role: "assistant", content: [], stopReason: "stop", timestamp: 1 };

describe("which new input is the user's (I2)", () => {
	test("a hub prompt (attribution user) counts; a director steer, a peer message, an agent prompt and a synthetic one do not", () => {
		const messages = [
			{ role: "user", content: "old user prompt", attribution: "user", timestamp: 0 },
			assistant,
			{ role: "custom", customType: "irc:incoming", attribution: "agent", timestamp: 2 },
			{ role: "user", content: "steer", attribution: "agent", parentIrc: { from: "Main", body: "steer" }, timestamp: 3 },
			{ role: "user", content: "assignment", attribution: "agent", timestamp: 4 },
			{ role: "user", content: "continue", attribution: "user", synthetic: true, timestamp: 5 },
			{ role: "user", content: "do it this way", attribution: "user", timestamp: 6 },
		];
		// Only input after the worker's last answer is new; an earlier user prompt is history, not this request.
		expect(userOriginInputs(messages)).toEqual([6]);
		expect(userOriginInputs(messages.slice(0, 6))).toEqual([]);
		// A revive replays history and adds no input of its own.
		expect(userOriginInputs([{ role: "user", content: "x", attribution: "user", timestamp: 0 }, assistant])).toEqual([]);
	});

	test("only a developer continue marked userInitiated is the user's new input; a skill prompt is not", () => {
		const continued = { role: "developer", content: [{ type: "text", text: "continue" }], attribution: "agent", synthetic: true, userInitiated: true, timestamp: 2 };
		const automated = { ...continued, userInitiated: false, timestamp: 3 };
		const skill = { role: "custom", customType: "skill-prompt", attribution: "user", timestamp: 4 };
		expect(userOriginInputs([assistant, continued, automated, skill])).toEqual([2]);
		expect(userOriginInputs([continued, assistant, automated, skill])).toEqual([]);
	});
});

describe("asking the run's director", () => {
	test("no live run, or a run this thread does not hold, is read-only with the way on", async () => {
		expect(await admitUserTurn(undefined, { childId: "W", childName: "storm-implementer" })).toEqual({ kind: "read-only", reason: USER_TURN_NO_RUN });
		expect(await admitUserTurn("run-unknown", { childId: "W", childName: "storm-implementer" })).toEqual({ kind: "read-only", reason: USER_TURN_NO_RUN });
		expect(USER_TURN_NO_RUN).toContain("/storm");
		expect(USER_TURN_NO_RUN).toContain("새 워커");
	});

	test("the registered director decides and settles the exact dispatch; a failed or removed director leaves the turn read-only", async () => {
		const runId = "run-a";
		const request = { childId: "W", childName: "n" };
		const end = { childId: "W", dispatch: "dispatch-1", quiet: true };
		const ends: unknown[] = [];
		const admitted = { kind: "admitted" as const, lane: "fix", dispatch: end.dispatch };
		registerUserTurnDirector(runId, { admit: async () => admitted, ended: async event => { ends.push(event); } });
		try {
			expect(await admitUserTurn(runId, request)).toEqual(admitted);
			await endUserTurn(runId, end);
			expect(ends).toEqual([end]);
			registerUserTurnDirector(runId, {
				admit: async () => { throw new Error("boom"); },
				ended: async () => { throw new Error("boom"); },
			});
			expect(await admitUserTurn(runId, request)).toEqual({ kind: "read-only", reason: USER_TURN_NO_RUN });
			await endUserTurn(runId, end);
		} finally {
			unregisterUserTurnDirector(runId);
		}
		expect(await admitUserTurn(runId, request)).toEqual({ kind: "read-only", reason: USER_TURN_NO_RUN });
	});

	test("the director's line names the lane and the transcript, never the body", () => {
		expect(userTurnDirectorNotice("fix", "W1")).toBe("사용자가 fix의 워커에게 직접 지시함 (history://W1)");
		expect(userTurnDirectorNotice(undefined, "W1")).toContain("계획 밖 워커 W1");
		expect(userStopDirectorNotice("fix", "W1")).toContain("판정 전");
	});
});

describe("a hub stop (I4)", () => {
	const aborted = (errorMessage: string) => [{ role: "user", content: "x", timestamp: 0 }, { role: "assistant", content: [], stopReason: "aborted", errorMessage, timestamp: 1 }];

	test("the user's interrupt counts only when Storm did not stop the worker itself", () => {
		expect(isUserStop(aborted(USER_INTERRUPT_LABEL), false)).toBe(true);
		// Storm's own stop (spend, model check, pooled thread) aborts with the same label.
		expect(isUserStop(aborted(USER_INTERRUPT_LABEL), true)).toBe(false);
		// The host's own budget, time or shutdown aborts carry other labels.
		expect(isUserStop(aborted("Request was aborted"), false)).toBe(false);
		expect(isUserStop([assistant], false)).toBe(false);
		expect(isUserStop([], false)).toBe(false);
	});
});

const entry = (over: Partial<AgentEntry>): AgentEntry => ({
	id: "W1",
	name: "storm-implementer",
	role: "implementer",
	state: "idle",
	startedAt: 0,
	lastActivityAt: 0,
	contextTokens: 0,
	requests: 0,
	costUsd: 0,
	followUps: 1,
	...over,
});

describe("what status, /storm agents and the closeout show", () => {
	test("/storm agents points every live row to the hub where there is one, and counts the user's turns apart", () => {
		const info: InfoLine[] = [];
		const rows = agentRows([entry({ userTurns: 2, userStops: 1 }), entry({ id: "W2", cleanedAt: 5 })]);
		const text = renderAgentReport(rows, 1_000, info, true);
		const lines = text.split("\n");
		expect(lines.filter(line => line.includes(HUB_HINT))).toHaveLength(1);
		// The hint names the command that always opens the hub, never a key the user may have remapped.
		expect(HUB_HINT).toStartWith("/hub");
		expect(text).not.toContain("alt+a");
		expect(text).toContain("후속 지시 1회 · 사용자 지시 2회 · 사용자 정지 1회");
		// A cleaned worker has nothing left to focus in the hub.
		expect(lines.find(line => line.includes("정리됨"))).not.toContain(HUB_HINT);
		// RPC and print have no hub: no row offers one.
		expect(renderAgentReport(rows, 1_000, [])).not.toContain(HUB_HINT);
		expect(renderAgentRows(agentRows([entry({ userTurns: 2 })]), 1_000)).toContain("| 1 · 사용자 지시 2회 |");
		expect(renderAgentRows(agentRows([entry({})]), 1_000)).not.toContain("사용자");
	});

	test("each row names the lane its run placed the worker on, so a hub row can be found from the lane view", () => {
		const rows = agentRows([
			entry({ id: "run-1-lane-1", lane: "api" }),
			entry({ id: "run-1-lane-2", lane: "web" }),
			entry({ id: "run-1-lane-3", lane: null }),
			entry({ id: "other" }),
		]);
		const lines = renderAgentReport(rows, 1_000, [], true).split("\n");
		expect(lines.find(line => line.startsWith("- run-1-lane-1"))).toContain("· 레인 api ·");
		expect(lines.find(line => line.startsWith("- run-1-lane-2"))).toContain("· 레인 web ·");
		expect(lines.find(line => line.startsWith("- run-1-lane-3"))).toContain("· 계획 밖 ·");
		// A worker the run recorded nothing for gets no lane word at all.
		const other = lines.find(line => line.startsWith("- other"));
		expect(other).not.toContain("레인");
		expect(other).not.toContain("계획 밖");
		// The model-facing table carries it in the role cell.
		expect(renderAgentRows(rows, 1_000)).toContain("| run-1-lane-1 | 구현 · 레인 api |");
	});

	test("the closeout line sums user turns and stops in the same words the rows use, and says nothing when there were none", () => {
		expect(userDirectedLine({ agents: [entry({ userTurns: 1 }), entry({ id: "W2", userTurns: 2, userStops: 1 })] })).toBe("사용자 지시 3회 · 사용자 정지 1회(판정 전 종료)");
		expect(userDirectedLine({ agents: [entry({ userTurns: 1 })] })).toBe("사용자 지시 1회");
		expect(userDirectedLine({ agents: [entry({})] })).toBeUndefined();
		expect(userDirectedLine({})).toBeUndefined();
	});
});

describe("a worker stopped for a model changed in the hub (I3)", () => {
	const spawn = (over: Partial<SpawnRecord>): SpawnRecord => ({ ts: "2026-11-28T00:00:00Z", agent: "storm-implementer", invocationKind: "task", requested: [], outcome: "routed", role: "implementer", ...over });
	const team: StormConfig = structuredClone(TEAM);

	test("the newest stop on what the role does not approve becomes the menu item; an approved or verified one does not", () => {
		const run = {
			spawns: [
				spawn({ ran: { model: "zz/old", verdict: "mismatch" } }),
				spawn({ ran: { model: "zz/new", effort: "high", verdict: "mismatch" } }),
				spawn({ ran: { model: "a/i", verdict: "verified" } }),
			],
		};
		const stop = latestModelStop(run, team);
		expect(stop).toEqual({ roleId: "implementer", model: "zz/new", effort: "high" });
		expect(modelStopLabel(stop!)).toContain("zz/new (high) 승인");
		expect(modelStopLabel(stop!).startsWith("역할 ")).toBe(true);
		// Approved since: the item is gone.
		const approved: StormConfig = structuredClone(team);
		approved.roles.implementer!.models = [...approved.roles.implementer!.models, "zz/new:high", "zz/old"];
		expect(latestModelStop(run, approved)).toBeUndefined();
		expect(latestModelStop(undefined, team)).toBeUndefined();
		const { role: _role, ...roleless } = spawn({ ran: { model: "zz/new", verdict: "mismatch" } });
		expect(latestModelStop({ spawns: [roleless] }, team)).toBeUndefined();
	});

	test("the item follows the request check itself: an approval at a higher effort or with no effort ends it", () => {
		const stop = { spawns: [spawn({ ran: { model: "a/i", effort: "high", verdict: "mismatch" } })] };
		const withEntries = (...models: string[]): StormConfig => ({ ...team, roles: { ...team.roles, implementer: { ...team.roles.implementer!, models } } });
		// The role allows a/i only at low: high is still refused, for its effort.
		expect(latestModelStop(stop, withEntries("a/i:low"))).toEqual({ roleId: "implementer", model: "a/i", effort: "high" });
		// An approved effort above what ran passes the check, so nothing is offered any more.
		expect(latestModelStop(stop, withEntries("a/i:xhigh"))).toBeUndefined();
		// An entry with no effort constrains the model only.
		expect(latestModelStop(stop, withEntries("a/i"))).toBeUndefined();
		// A stop whose effort was not read cannot be approved away: the check would stop it again for that, not for the model.
		expect(latestModelStop({ spawns: [spawn({ ran: { model: "a/i", verdict: "mismatch" } })] }, withEntries("a/i:low"))).toBeUndefined();
		expect(latestModelStop({ spawns: [spawn({ ran: { model: "zz/other", verdict: "mismatch" } })] }, withEntries("a/i"))).toEqual({ roleId: "implementer", model: "zz/other" });
	});

	test("the stop notice names both changes (hub, later extension) and the two different ways on", () => {
		const text = modelMismatchNotice("storm-implementer", { ok: false, reason: "model", observed: "zz/new:high", approved: ["a/i"] }, "implementer");
		expect(text).toContain(MODEL_CHANGE_CAUSES);
		expect(MODEL_CHANGE_CAUSES).toContain("/model");
		expect(MODEL_CHANGE_CAUSES).toContain("/effort");
		expect(MODEL_CHANGE_CAUSES).toContain("나중에 불러온 확장");
		// Switching back lets the same worker go on; approving the value means new workers, not this one.
		expect(text).toContain("되돌리면 이 워커는 다음 지시");
		expect(text).toContain("/storm 메뉴의 '역할 구현에 … 승인'");
		expect(text).toContain("새 워커에 보내세요");
		const user = modelStopUserNotice({ reason: "effort", observed: "a/i:xhigh" }, "implementer");
		expect(user.startsWith("[storm:model-mismatch]")).toBe(true);
		expect(user).toContain("/switch");
		expect(user).toContain("'역할 구현에 … 승인'");
		// Without the worker's role (a reused worker first admitted by a follow-up) the menu has no stop item: both notices point
		// to the ordinary edit item instead.
		const roleless = modelStopUserNotice({ reason: "model", observed: "zz/x" });
		expect(roleless).toContain("/storm 메뉴의 '모델·effort 수정' 항목");
		expect(roleless).not.toContain("'역할");
		const director = modelMismatchNotice("storm-implementer", { ok: false, reason: "model", observed: "zz/x", approved: ["a/i"] });
		expect(director).toContain("/storm 메뉴의 '모델·effort 수정' 항목으로 승인하면");
		expect(director).not.toContain("'역할");
	});
});

describe("the /storm menu reads the stop from the newest run, live or finished (I3)", () => {
	test("a stop in a run that is still going is offered; an older finished run's stop does not stand in for it", async () => {
		const project = await makeProject();
		try {
			const ran = (model: string) => ({ ts: "2026-11-28T00:00:00Z", agent: "storm-implementer", invocationKind: "task" as const, requested: [], outcome: "routed" as const, role: "implementer", ran: { model, verdict: "mismatch" as const } });
			await writeRun(project.sessionDir, runRecord({ runId: "run-20261128-100000-aaaa", status: "done", spawns: [ran("zz/old")] }));
			// The live run (status running) is what the hub change happened in.
			await writeRun(project.sessionDir, runRecord({ runId: "run-20261128-110000-bbbb", status: "running", spawns: [ran("zz/live")] }));
			expect(await newestModelStop(project.sessionDir, TEAM)).toEqual({ roleId: "implementer", model: "zz/live", runId: "run-20261128-110000-bbbb", live: true });
			const empty = await makeProject();
			try {
				expect(await newestModelStop(empty.sessionDir, TEAM)).toBeUndefined();
			} finally {
				await empty.remove();
			}
		} finally {
			await project.remove();
		}
	});
});
