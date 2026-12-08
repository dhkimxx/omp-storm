#!/usr/bin/env bun
/**
 * Direct user intervention through omp's Agent Hub (0.32 I2, I3, I4), on the real host on a pty: the hub (`alt+a`) and a
 * worker focused from it (Enter) exist only in the TUI. A disposable git checkout, an isolated HOME/profile, the pinned
 * omp and the local fake LLM; no paid calls.
 *
 *   1. I2 admitted: a writer that finished its turn is focused in the hub and told what to do. Its new turn runs under this
 *      run's approval and write place (it really changes a file), the ledger counts a user turn, and the director's next
 *      request carries the one line `사용자가 <lane>의 워커에게 직접 지시함`, never the prompt itself.
 *   2. I3: in the same focused view the user switches the worker to a model its role does not approve (`/switch`) and
 *      prompts again. The request is not sent to the provider, the worker's own view says why and the two ways on, and the
 *      director is told both causes (`MODEL_CHANGE_CAUSES`). Switched back to an approved model, the same worker writes again
 *      under the run's approval. `/storm` offers `역할 <R>에 <model> 승인`; the picker opens on the stopped model, the approval
 *      dialog saves it, the user is told what happens next, the director gets one line, and the work it sends again runs on a
 *      new worker on the newly approved model (a live planned run admits that spawn under the new approval).
 *   3. I2 read-only: another lane's shell-capable writer is running and holds the write place. The same prompt to the
 *      idle writer goes on read-only: its first write is refused with `[storm:user-turn]`, naming the lane that holds it.
 *   4. I4: that running writer is stopped from the hub with `x`. The ledger counts a user stop, the result is not
 *      accepted (it ended before judgment) and the director is told `사용자가 허브에서 <lane>의 워커를 멈춤`.
 *
 * Host facts used (omp 19.2.1): `alt+a` opens the hub (`app.agents.hub`), `j` moves the selection (`❯`), Enter focuses
 * the agent and `x` kills it with the label "Interrupted by user" (ui/overlays/pickers/agent-hub.tsx); a focused submit
 * goes to the worker's own `prompt()` (input-controller.ts `#submitToFocusedSession`), and `←←` on an empty composer
 * returns to the main session.
 *
 * Usage:
 *   E2E_PORT=18815 E2E_WORK=/tmp/storm-e2e-hub-intervention ./node_modules/.bin/bun scripts/e2e/hub-intervention.ts
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MODEL_CHANGE_CAUSES, roleEntries } from "../../src/policy/model-check.ts";
import { APPROVE } from "../../src/proposals/present.ts";
import { modelStopLabel } from "../../src/report/model-stop.ts";
import { roleTitle } from "../../src/roles.ts";
import { USER_TURN_TAG, userStopDirectorNotice, userTurnDirectorNotice } from "../../src/runtime/user-turn.ts";
import type { RunRecord } from "../../src/types.ts";
import { FULL_VIEW } from "../../src/ui/common.ts";
import { endedRun, focused, KEY, laneSpawnKey, type LlmEntry, LlmCursor, prepare, startFakeLlm, type Step, StormFiles, Suite, TEAM_PROVIDERS, Tui, until } from "./harness.ts";
import { installProfile, MAIN, Sessions } from "./phase1-kit.ts";

const env = prepare("storm-e2e-hub-intervention", 18815);
const suite = new Suite("E2E (hub intervention)", env);
const check = suite.check.bind(suite);
const sessions = new Sessions(env);
const b64 = (value: unknown): string => `b64:${Buffer.from(JSON.stringify(value)).toString("base64")}`;
/** Lets a worker held by `E2E-CHILD-UNTIL <name>` answer. */
const release = (name: string): void => writeFileSync(join(dirname(env.llmLog), name), "go\n");
const fileText = (name: string): string | undefined => (existsSync(join(env.project, name)) ? readFileSync(join(env.project, name), "utf8") : undefined);
/** A director request carries `text` anywhere in what reached the provider. */
const directorHeard = (llm: LlmCursor, text: string): LlmEntry | undefined => llm.of("main").find(entry => JSON.stringify(entry).includes(text));
/** Box edges and spaces removed, so a sentence the terminal wrapped across rows still matches. */
const flat = (text: string): string => text.replace(/[│╭╮╰╯─█\s]/g, "");

/** Moves the focus of a Storm menu down to the row that starts with `label` and confirms it (as scripts/e2e/tui.ts does). */
async function pickMenuRow(tui: Tui, from: number, title: string, label: string): Promise<number> {
	let current = await tui.seen(from, text => (text.includes(title) ? focused(text) : undefined), `the ${title} menu`, 15_000);
	for (let move = 0; !current.startsWith(label); move++) {
		if (move === 20) throw new Error(`${title} did not offer ${label}`);
		const previous = current;
		const mark = await tui.press(KEY.down, text => {
			const next = focused(text);
			return next !== undefined && next !== previous;
		}, `the next row in ${title}`, 8_000);
		current = focused(tui.text(mark))!;
	}
	return tui.send(KEY.enter);
}

/** Picks `label` in the approval dialog, through its full view when the dialog shows that first. */
async function answerDialog(tui: Tui, from: number, label: string): Promise<number> {
	let mark = from;
	for (let round = 0; round < 3; round++) {
		const offered = await tui.selector(mark);
		if (offered.includes(label)) return tui.pick(offered, label);
		if (!offered.includes(FULL_VIEW)) throw new Error(`the dialog offers neither ${label} nor its full view: ${offered.join(", ")}`);
		const opened = await tui.pick(offered, FULL_VIEW);
		await tui.shows("PgDn", opened);
		mark = tui.send(KEY.enter);
	}
	throw new Error(`the dialog never offered ${label}`);
}

async function openHub(tui: Tui): Promise<void> {
	tui.send("\x1ba");
	await until(() => (tui.screen().viewport.some(row => row.includes("Agent Hub")) ? true : undefined), 30_000, "the Agent Hub to open");
}

/**
 * The run opened after `before`, once it settles or waits, then closed with `/storm stop` when it still waits so its
 * final record (with the agent ledger) is on disk. The waiting lifecycle no longer ends a quiet run by itself.
 */
async function settledRun(tui: Tui, files: StormFiles, before: ReadonlySet<string>): Promise<RunRecord> {
	const current = await until(
		() => {
			const candidate = files.runs().find(run => !before.has(run.runId));
			return candidate !== undefined && (candidate.endedAt !== undefined || candidate.waiting !== undefined) ? candidate : undefined;
		},
		180_000,
		"the run to settle or wait",
	);
	if (current.status !== "running") return current;
	await tui.submit("/storm stop");
	return endedRun(files, current.runId, 120_000);
}

/** Moves the hub's selection (`❯`) down to the row of agent `id`. */
async function selectHubRow(tui: Tui, id: string): Promise<void> {
	for (let step = 0; step < 12; step++) {
		if (tui.screen().viewport.some(row => /│ ❯ /u.test(row) && row.includes(id))) return;
		tui.send("j");
		await Bun.sleep(400);
	}
	throw new Error(`the hub never selected ${id}:\n${tui.screenText()}`);
}

/** Opens the hub, focuses agent `id` with Enter and waits until the hub has given the screen to the worker's view. */
async function focusWorker(tui: Tui, id: string): Promise<void> {
	await openHub(tui);
	await selectHubRow(tui, id);
	tui.send(KEY.enter);
	await until(() => (!tui.screen().viewport.some(row => row.includes("Agent Hub")) ? true : undefined), 30_000, "the hub to close on the focused worker");
	await Bun.sleep(1_500);
}

/** `←←` on an empty composer: back to the main session. */
async function unfocus(tui: Tui): Promise<void> {
	tui.send("\x1b[D");
	await Bun.sleep(80);
	tui.send("\x1b[D");
	await Bun.sleep(1_500);
}

/** The worker's write in the turn the user started, and what the host answered it. */
async function userWrite(llm: LlmCursor, path: string): Promise<{ answered: string }> {
	await until(() => llm.of("child").find(entry => entry.decision.tool === "write" && JSON.stringify(entry.decision.args ?? {}).includes(path)), 90_000, `the worker to write ${path}`);
	const done = await until(() => llm.of("child").find(entry => entry.decision.text === "E2E-USER-DONE" && entry.lastTool !== ""), 90_000, "the worker to answer after its write");
	return { answered: done.lastTool };
}

const agentOf = (run: RunRecord, id: string | undefined) => run.agents?.find(agent => agent.id === id);

async function main(): Promise<void> {
	installProfile(env);
	await suite.step("approved team", async () => {
		const { teams } = await sessions.approve("off");
		check("one approved team", teams === 1, `approvals=${teams}`);
	}, 120_000);

	await suite.step("I2 admitted and I3: a hub prompt writes under the run's approval; a hub model change is stopped and offered for approval", async () => {
		const owned = sessions.owned;
		if (owned === undefined) throw new Error("the fixture session was not created");
		const files = new StormFiles(env, owned.id);
		const tui = new Tui(env, { model: MAIN, flags: ["--motion", "none"], resume: owned.id, sessionDir: owned.dir });
		try {
			await tui.ready();
			const llm = new LlmCursor(env);
			const fixResult = [{ id: "fix-change", kind: "change", criterion: "hub-fix.txt holds the user's change", path: "hub-fix.txt", contains: "storm user change" }];
			const holdResult = [{ id: "hold-answer", kind: "answer", criterion: "report when released" }];
			// No closing text step: the director's turns end on `waiting` until the re-send's condition (the approval line) holds.
			const steps: Step[] = [
				{ storm: { action: "plan", plan: { lanes: [
					{ name: "Fix", kind: "code", role: "implementer", files: ["hub-fix.txt"], goal: "edit hub-fix.txt", results: fixResult },
					{ name: "Hold", kind: "explore", role: "explorer", goal: "stay running", results: holdResult },
				] } } },
				{ tasks: [
					{ name: "Fix", agent: "storm-implementer", task: "Look at hub-fix.txt", say: "E2E-CHILD-CLAIM FIX-FIRST" },
					{ name: "Hold", agent: "storm-explorer", task: "Stay until released", say: "E2E-CHILD-UNTIL hold-one E2E-CHILD-CLAIM HOLD-DONE" },
				] },
				// I3 last mile: once told the user approved the stopped model, the director sends the work to a new worker.
				{ tasks: [{ name: "Fix", agent: "storm-implementer", task: "Do the Fix work again", say: "E2E-CHILD-CLAIM RESENT-DONE" }], after: "승인함" },
			];
			// I3 below: a fake model the approved team does not give the implementer role, and an approved entry to switch back to.
			const entries = roleEntries(files.config(), "implementer");
			const approved = new Set(entries.map(entry => entry.selector));
			const outside = Object.entries(TEAM_PROVIDERS).flatMap(([provider, models]) => models.map(model => `${provider}/${model.id}`)).find(selector => !approved.has(selector));
			if (outside === undefined) throw new Error(`every fake model is approved for the implementer: ${[...approved].join(", ")}`);
			const home = entries[0];
			if (home === undefined) throw new Error("the implementer role has no approved model");
			const offer = modelStopLabel({ roleId: "implementer", model: outside }).replace(/ 승인$/u, "");
			let fixId: string | undefined;
			const before = files.runIds();
			await tui.submit(`/storm E2E-ROUTE ${b64({ action: "run" })} E2E-STEPS ${b64(steps)}`);
			try {
				await until(() => llm.of("child").find(entry => entry.decision.text === "FIX-FIRST"), 90_000, "the Fix worker's first answer");
				// The director read Fix's delivery and is now paused on Hold: the run stays live.
				await until(() => llm.of("main").find(entry => entry.users.some(text => text.includes("FIX-FIRST"))), 60_000, "the director to read Fix's answer");
				await Bun.sleep(2_000);
				const live = await until(() => files.runs().find(run => !before.has(run.runId) && run.status === "running"), 20_000, "the run to be live");
				const fix = laneSpawnKey(live, "Fix");
				if (fix === undefined) throw new Error(`no Fix worker: ${JSON.stringify(live.spawns)}`);
				fixId = fix;

				// 1. I2: focus the settled writer in the hub and tell it what to do.
				const admitted = new LlmCursor(env);
				await focusWorker(tui, fix);
				await tui.submit("please change it E2E-USER-WRITE hub-fix.txt");
				const { answered } = await userWrite(admitted, "hub-fix.txt");
				check("the user's turn writes under the run's approval: the write is not refused", !answered.includes("[storm:"), answered.slice(0, 300));
				check("the file holds the user's change", fileText("hub-fix.txt") === "storm user change\n", JSON.stringify(fileText("hub-fix.txt")));
				const told = await until(() => directorHeard(admitted, userTurnDirectorNotice("Fix", fix)), 90_000, "the director's line about the user's turn");
				check("the director's next request carries the one line about the user's turn", told !== undefined);
				check("and not the prompt itself", !admitted.of("main").some(entry => JSON.stringify(entry).includes("please change it")));

				// 2. I3: switch the focused worker to that model, then prompt it.
				const switched = new LlmCursor(env);
				// `/switch <model>` is the focused view's typed model change (`/model` alone only opens the picker; with an argument
				// the host refuses it there: slash-commands/builtin-modes.ts `model` has no `allowArgs`). Both set the viewed agent's model.
				const modelMark = await tui.submit(`/switch ${outside}`);
				await tui.shows(/model: \S*/u, modelMark, 20_000);
				await Bun.sleep(1_000);
				await tui.submit("again E2E-USER-WRITE hub-fix2.txt");
				await Bun.sleep(8_000);
				const sent = switched.of("child").filter(entry => entry.model === outside.split("/")[1] || entry.model === outside);
				check("the request on the unapproved model never reached the provider", sent.length === 0, JSON.stringify(sent.map(entry => entry.model)));
				check("and the worker changed nothing", fileText("hub-fix2.txt") === undefined);
				// The reason is on the screen of the focused worker, not only in the director's context.
				const reason = await until(() => (flat(tui.history().join("\n")).includes(flat("[storm:model-mismatch] 요청을 보내지 않았습니다")) ? true : undefined), 20_000, "the stop's reason in the focused view").catch(() => false);
				check("the focused worker's view says why its request was not sent and the two ways on", reason, tui.screenText().slice(-1200));

				// 2a. Switched back to the approved model, the same worker goes on: the next prompt writes under the run's approval.
				const reverted = new LlmCursor(env);
				const backMark = await tui.submit(`/switch ${home.selector}${home.effort === undefined ? "" : `:${home.effort}`}`);
				await tui.shows(/model: \S*/u, backMark, 20_000);
				await Bun.sleep(1_000);
				await tui.submit("back again E2E-USER-WRITE hub-fix.txt");
				const { answered: back } = await userWrite(reverted, "hub-fix.txt");
				check("after switching back, the same worker writes again under the run's approval", !back.includes("[storm:"), back.slice(0, 300));
				const backModels = new Set(reverted.of("child").map(entry => entry.model));
				check("and its requests ran on the approved model", backModels.size > 0 && [...backModels].every(model => approved.has(model) || approved.has(`${home.selector.split("/")[0]}/${model}`)), JSON.stringify([...backModels]));
				await unfocus(tui);

				// 2b. The menu item for the stopped model, the picker, the approval dialog.
				const menuMark = await tui.submit("/storm");
				const label = await until(() => (tui.screenText().includes(offer) ? true : undefined), 60_000, "the /storm menu to offer approving the stopped model").catch(() => false);
				check("/storm offers 역할 <R>에 <model> 승인 after the stop", label, `${offer} | ${tui.text(menuMark).slice(-600)}`);
				const chosen = await pickMenuRow(tui, menuMark, "Storm 메뉴", offer);
				// The picker opens on the stopped model; Enter keeps it.
				await tui.shows("Storm 모델 선택", chosen, 20_000);
				await until(() => (tui.screenText().includes(outside.split("/")[1] ?? outside) ? true : undefined), 10_000, "the picker to show the stopped model");
				await Bun.sleep(500);
				const picked = tui.send(KEY.enter);
				await answerDialog(tui, picked, APPROVE);
				const saved = await until(() => (files.config().roles.implementer?.models.some(entry => entry.startsWith(outside)) ? files.config() : undefined), 30_000, "the approved team to name the stopped model").catch(() => undefined);
				check("approving the item replaces the role's slot with the stopped model", saved !== undefined, JSON.stringify(files.config().roles.implementer));
				const userLine = await until(() => (flat(tui.history().join("\n")).includes(flat("이제 새로 시작하는")) ? true : undefined), 20_000, "the user's confirmation").catch(() => false);
				check("the user is told that new workers run on it and the stopped one does not", userLine, tui.screenText().slice(-800));
			} finally {
				release("hold-one");
			}
			const heard = await until(() => directorHeard(llm, MODEL_CHANGE_CAUSES), 120_000, "the director to be told why the worker stopped").catch(() => undefined);
			check("the stop notice names both causes (hub /model or /effort, a later extension)", heard !== undefined);
			const approvedLine = await until(() => llm.of("main").find(entry => {
				const text = JSON.stringify(entry);
				return text.includes(`사용자가 역할 ${roleTitle("implementer")}에 ${outside}`) && text.includes("승인함");
			}), 120_000, "the director's line about the approval").catch(() => undefined);
			check("the director's next request carries the one line about the approval", approvedLine !== undefined);
			const resent = await until(() => llm.of("child").find(entry => entry.users.some(text => text.includes("RESENT-DONE"))), 120_000, "the re-sent work to reach a new worker").catch(() => undefined);
			check("the re-sent work runs on the newly approved model", resent !== undefined && (resent.model === outside || outside.endsWith(`/${resent.model}`)), JSON.stringify(resent ? { model: resent.model, effort: resent.effort } : "no request"));
			const run = await files.finishedRun(before, 180_000);
			check("the ledger counts exactly the two admitted hub prompts, not the model-stopped prompt", agentOf(run, fixId)?.userTurns === 2, JSON.stringify(agentOf(run, fixId)));
			check("the stop is recorded as a model outside the approval", run.spawns.some(spawn => spawn.spawnKey === fixId && spawn.ran?.verdict === "mismatch" && spawn.ran.model === outside), JSON.stringify(run.spawns.map(spawn => spawn.ran)));
		} finally {
			await tui.close();
		}
	}, 600_000);

	await suite.step("I2 read-only and I4: a held write place keeps the user's turn read-only; a hub stop is the user's", async () => {
		const owned = sessions.owned;
		if (owned === undefined) throw new Error("the fixture session was not created");
		const files = new StormFiles(env, owned.id);
		const tui = new Tui(env, { model: MAIN, flags: ["--motion", "none"], resume: owned.id, sessionDir: owned.dir });
		try {
			await tui.ready();
			await until(() => (files.runs().every(run => run.status !== "running") ? true : undefined), 120_000, "the earlier run to end");
			const llm = new LlmCursor(env);
			const change = (id: string, path: string) => [{ id, kind: "change", criterion: `${path} is changed`, path, contains: "storm" }];
			const steps: Step[] = [
				{ storm: { action: "plan", plan: { lanes: [
					{ name: "Two", kind: "code", role: "implementer", files: ["hub-two.txt"], goal: "edit hub-two.txt", results: change("two-change", "hub-two.txt") },
					{ name: "Busy", kind: "code", role: "implementer", files: ["hub-busy.txt"], goal: "hold the write place", results: change("busy-change", "hub-busy.txt") },
				] } } },
				{ tasks: [{ name: "Two", agent: "storm-implementer", task: "Look at hub-two.txt", say: "E2E-CHILD-CLAIM TWO-FIRST" }] },
				{ tasks: [{ name: "Busy", agent: "storm-implementer", task: "Hold the place", say: "E2E-CHILD-UNTIL busy-one E2E-CHILD-CLAIM BUSY-DONE" }], afterResult: "TWO-FIRST" },
				{ awaitChild: true },
			];
			const before = files.runIds();
			await tui.submit(`/storm E2E-ROUTE ${b64({ action: "run" })} E2E-STEPS ${b64(steps)}`);
			try {
				await until(() => llm.of("child").find(entry => entry.lastUser.includes("busy-one") || entry.users.some(text => text.includes("busy-one"))), 120_000, "the Busy writer to be running");
				await Bun.sleep(3_000);
				const live = await until(() => files.runs().find(run => !before.has(run.runId) && run.status === "running"), 20_000, "the run to be live");
				const two = laneSpawnKey(live, "Two");
				const busy = laneSpawnKey(live, "Busy");
				if (two === undefined || busy === undefined) throw new Error(`workers missing: ${JSON.stringify(live.spawns)}`);

				// 3. I2 read-only: Busy (bash: an unbounded writer) holds the place.
				const readOnly = new LlmCursor(env);
				await focusWorker(tui, two);
				await tui.submit("please change it E2E-USER-WRITE hub-two.txt");
				const { answered } = await userWrite(readOnly, "hub-two.txt");
				check("the first write of the user's turn is refused as read-only", answered.includes(USER_TURN_TAG) && answered.includes("읽기 전용"), answered.slice(0, 400));
				check("and the refusal names the lane holding the place", answered.includes("Busy"), answered.slice(0, 400));
				check("nothing was written", fileText("hub-two.txt") === undefined);
				await unfocus(tui);

				// 4. I4: stop the running writer from the hub.
				const stopped = new LlmCursor(env);
				await openHub(tui);
				await selectHubRow(tui, busy);
				tui.send("x");
				await Bun.sleep(2_000);
				tui.send("\x1b");
				const told = await until(() => directorHeard(stopped, userStopDirectorNotice("Busy", busy)), 120_000, "the director's line about the hub stop").catch(() => undefined);
				check("the director is told the user stopped that worker", told !== undefined);
			} finally {
				release("busy-one");
			}
			const run = await settledRun(tui, files, before);
			const busy = laneSpawnKey(run, "Busy");
			check("the ledger counts the user's stop", agentOf(run, busy)?.userStops === 1, JSON.stringify(agentOf(run, busy)));
			check("the stopped attempt's result was not accepted", run.results?.find(row => row.id === "busy-change")?.state !== "accepted", JSON.stringify(run.results?.find(row => row.id === "busy-change")));
			const two = laneSpawnKey(run, "Two");
			check("a read-only user turn is not counted as a user-directed attempt", agentOf(run, two)?.userTurns === undefined, JSON.stringify(agentOf(run, two)));
		} finally {
			await tui.close();
		}
	}, 600_000);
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
