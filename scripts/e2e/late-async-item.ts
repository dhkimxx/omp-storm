#!/usr/bin/env bun
/**
 * A late async item of an earlier ask, real host: `task.maxConcurrency: 1`; a run places a reader (held at the provider)
 * and a writer behind it; the user stops the turn with the host's abort, so the run waits in `interrupt`; the user's
 * next message runs in that same run; only then does the reader finish and the queued writer reach its spawn hook. The
 * interrupted turn revoked the item, so its late hook is refused with `CALL_INTERRUPTED` and the writer never runs;
 * the run keeps nothing for it.
 *
 * Usage:
 *   E2E_PORT=18908 E2E_WORK=/tmp/storm-e2e-late-async-item ./node_modules/.bin/bun scripts/e2e/late-async-item.ts
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CALL_INTERRUPTED } from "../../src/runtime/lanes.ts";
import { endedRun, LlmCursor, prepare, PROFILE_CONFIG, startFakeLlm, Suite, type Step, until, waitingRun } from "./harness.ts";
import { installProfile, Sessions } from "./phase1-kit.ts";
import { FACT_FILE, seedFact } from "./typed-fixture.ts";

const env = prepare("storm-e2e-late-async-item", 18908);
seedFact(env.project);
const suite = new Suite("E2E (a late async item)", env);
const check = suite.check.bind(suite);
const sessions = new Sessions(env);
const LATE_FILE = "late-async.txt";

const textOfFrame = (frame: { result?: unknown }): string => {
	const result = frame.result;
	if (result === null || typeof result !== "object" || !("content" in result)) return "";
	const content = (result as { content?: unknown }).content;
	return Array.isArray(content) ? content.map(part => (part !== null && typeof part === "object" && "text" in part ? String(part.text) : "")).join("\n") : "";
};

async function main(): Promise<void> {
	installProfile(env);
	writeFileSync(join(env.agentDir, "config.yml"), `${PROFILE_CONFIG}task:\n  maxConcurrency: 1\n`);
	await suite.step("approved team with automatic delegation on", async () => {
		const { teams } = await sessions.approve("on");
		check("the recommended team is approved with automatic delegation on", teams === 1, `approvals=${teams}`);
	}, 120_000, { always: true });

	await suite.step("an item placed before the interrupt is revoked and cannot start in the continuing run", async () => {
		const llm = new LlmCursor(env);
		await sessions.open(() => undefined, async (rpc, files) => {
			const before = files.runIds();
			const steps: Step[] = [
				{
					tasks: [
						{ agent: "storm-explorer", task: "Hold the permit", say: `E2E-CHILD-DELAY 20000 E2E-CHILD-READ ${FACT_FILE} E2E-CHILD-CLAIM permit-reader` },
						{ agent: "storm-implementer", task: "Wait for the permit", say: `E2E-CHILD-WRITE ${LATE_FILE} E2E-CHILD-CLAIM late-writer` },
					],
				},
			];
			await rpc.prompt(`E2E-STEPS ${JSON.stringify(steps)}`, 120_000);
			const opened = await until(() => files.runs().find(run => !before.has(run.runId) && run.status === "running"), 20_000, "the run to open");
			const placement = rpc.frames.filter(frame => frame.type === "tool_execution_end" && frame.toolName === "task").map(textOfFrame).join("\n");
			check("the call placed the reader and the writer behind it", placement.includes("storm-explorer") && placement.includes("storm-implementer"), placement.slice(0, 300));
			// The user stops the turn: the run stays open, waiting for the user's instruction.
			rpc.send({ type: "abort" });
			const waited = await waitingRun(files, opened.runId, "interrupt", 30_000);
			check("the interrupted run stays open in an interrupt wait", waited.status === "running" && waited.waiting?.cause === "interrupt" && waited.plan === undefined, `${waited.status}/${waited.waiting?.cause ?? "?"}`);

			// The user's next message continues the same run while the earlier ask's queued item is still waiting.
			const beforeTurn = files.runIds();
			await rpc.turn(`E2E-STEPS ${JSON.stringify([{ read: FACT_FILE, pauseMs: 25_000 }])}`, 120_000);
			check("the user's next message ran in the same run, not a new one", files.runIds().size === beforeTurn.size && files.run(opened.runId) !== undefined, `runs=${files.runIds().size}/${beforeTurn.size}`);
			await Bun.sleep(2_000);
			const current = files.run(opened.runId) ?? opened;
			const spawns = current.spawns ?? [];
			const blocked = spawns.filter(spawn => spawn.outcome === "blocked");
			const lateWriter = blocked.find(spawn => spawn.agent === "storm-implementer");
			// The interrupted turn revoked its unstarted placement. A hook that still arrives must be refused for the
			// interrupt itself, never as an unaccounted item, and must never reach the provider.
			check(
				"the earlier ask's queued writer was never routed into the continuing run",
				!spawns.some(spawn => spawn.outcome !== "blocked" && spawn.agent === "storm-implementer"),
				JSON.stringify(spawns.map(spawn => [spawn.spawnKey, spawn.agent, spawn.outcome, spawn.code])),
			);
			check(
				"where the continuing run saw the late item, the refusal names the interrupted turn",
				lateWriter === undefined || (lateWriter.code === "internal" && lateWriter.reason?.includes(CALL_INTERRUPTED) === true),
				JSON.stringify(blocked.map(spawn => [spawn.agent, spawn.code, spawn.reason])),
			);
			check("the late writer never ran and wrote nothing", !existsSync(join(env.project, LATE_FILE)) && !llm.of("child").some(entry => entry.lastUser.includes(`E2E-CHILD-WRITE ${LATE_FILE}`)), `file=${existsSync(join(env.project, LATE_FILE))}`);
			check("the run's own reader ran", (current.agents ?? []).some(agent => (agent.requests ?? 0) > 0), JSON.stringify(current.agents?.map(agent => [agent.id, agent.requests])));
			check("the run holds nothing for the late item: no plan, no result row for it", current.plan === undefined && (current.results ?? []).length === 0, JSON.stringify({ plan: current.plan ?? null, results: current.results ?? null }));
			if (current.status === "running") {
				await rpc.prompt("/storm stop");
				const ended = await endedRun(files, opened.runId, 30_000);
				check("the run the user left ends interrupted on /storm stop", ended.status === "stopped" && ended.endReason === "interrupted", `${ended.status}/${ended.endReason ?? "?"}`);
			}
			console.log(`late async: ${opened.runId} ${current.status}/${current.endReason ?? "?"} blocked=${JSON.stringify(blocked.map(spawn => [spawn.spawnKey, spawn.agent, spawn.code, spawn.reason]))}`);
		});
	}, 300_000);

	await suite.step("every omp session exited cleanly", async () => {
		check("no session exited non-zero", sessions.exitCodes.length > 0 && sessions.exitCodes.every(code => code === 0), `exit=${sessions.exitCodes.join(",")}`);
	}, 60_000, { always: true });
}

let code = 1;
const server = await startFakeLlm(env);
try {
	await main();
} catch (error) {
	suite.check("harness", false, error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
	server.kill();
	await server.exited;
	code = suite.finish();
}
process.exit(code);
