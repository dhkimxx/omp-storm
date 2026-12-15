#!/usr/bin/env bun
/**
 * Sealed sources (0.42.0), real host: a disposable git checkout, an isolated HOME/profile, the pinned omp 19.2.1, the
 * local fake LLM and a local page server. No paid model calls, no outside network.
 *
 * A planned worker reads a web page with omp's own `read`. Storm seals what the worker was shown in the session store
 * and tells it, in one `[storm:출처]` line, the id to cite. The page is never fetched again.
 *
 *   1. origin: an answer whose result names the page's address prefix (`origin`) and repeats the sealed line is
 *      accepted by machine; the worker's notice names the id and the sealed file, never the page's text.
 *   2. reviewer: a prose answer on the same page without `origin` waits for a reviewer. The round tells the director to
 *      start a new reviewer task; that task's packet names the sealed file and the snapshot rule, its shell is refused
 *      (the record rule) and nothing it tried to run happens; its scoped verdict accepts the answer.
 *
 * Usage:
 *   E2E_PORT=18871 E2E_WORK=/tmp/storm-e2e-sealed-sources ./node_modules/.bin/bun scripts/e2e/sealed-sources.ts
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { EXTERNAL_REVIEWER_SHELL_REFUSAL } from "../../src/runtime/answer-review.ts";
import { EXTERNAL_REVIEW_ROUTE } from "../../src/runtime/rounds.ts";
import { contractPlan, requiredResult } from "./contract-fixture.ts";
import { cancelAll, LlmCursor, prepare, startFakeLlm, type Step, Suite } from "./harness.ts";
import { installProfile, runRequest, Sessions } from "./phase1-kit.ts";

const env = prepare("storm-e2e-sealed-sources", 18871);
const suite = new Suite("E2E (sealed sources: a web page read by a worker is the answer's evidence)", env);
const check = suite.check.bind(suite);
const sessions = new Sessions(env);

const PAGE = "Service guide\nlimit: 42\nretry: 3\n";
const pages = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	fetch(request) {
		const url = new URL(request.url);
		if (url.pathname === "/docs/guide") return new Response(PAGE, { headers: { "content-type": "text/plain; charset=utf-8" } });
		return new Response("not found", { status: 404 });
	},
});
const base = `http://127.0.0.1:${pages.port}`;
const guide = `${base}/docs/guide`;
const base64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

/** What a worker answers: it reads the page, then cites the sealed line that holds `limit:`. */
const reader = (claim: string): string => `E2E-CHILD-READ ${guide} E2E-CHILD-SEAL-CITE limit: E2E-CHILD-CLAIM ${claim}`;

async function main(): Promise<void> {
	installProfile(env);
	await suite.step("approved team, automatic delegation off", async () => {
		const { teams } = await sessions.approve("off");
		check("the isolated profile has one approved team", teams === 1, `approvals=${teams}`);
	}, 120_000, { always: true });

	await suite.step("origin: a web answer under the result's origin is accepted by machine", async () => {
		const lane = {
			name: "W",
			kind: "explore" as const,
			role: "explorer",
			goal: "read the guide page and report its limit",
			results: [requiredResult("web-limit", "answer", "the limit the guide page documents, as the page states it", { origin: `${base}/docs/` })],
		};
		await sessions.open(cancelAll, async (rpc, files) => {
			const steps: Step[] = [
				contractPlan([lane], { contract: true, workers: { explorer: 1 } }),
				{ tasks: [{ name: "W", agent: "storm-explorer", task: "Read the guide", say: reader("limit: 42 (@seal)") }] },
				{ wait: true },
			];
			const llm = new LlmCursor(env);
			const before = files.runIds();
			await rpc.prompt(runRequest(steps), 150_000);
			const run = await files.finishedRun(before, 150_000);
			const notes = llm.of("child").flatMap(entry => entry.notes).filter(note => note.includes("[storm:출처]"));
			const notice = notes[0] ?? "";
			const id = /source:\/\/(s[0-9a-f]{10})/u.exec(notice)?.[1];
			check("the worker was told the sealed id, the page's address and the sealed file", id !== undefined && notice.includes(guide) && notice.includes(join("state", "sources", run.runId)), notice.slice(0, 600));
			check("the notice carries none of the page's text", !notice.includes("limit: 42") && !notice.includes("Service guide"), notice.slice(0, 600));
			const sealed = join(files.stateDir, "sources", run.runId);
			check("the seal and its metadata are in the session store, outside the work tree", id !== undefined && existsSync(join(sealed, `${id}.txt`)) && existsSync(join(sealed, `${id}.json`)), existsSync(sealed) ? readdirSync(sealed).join(",") : "no dir");
			check("the project holds no seal", !existsSync(join(env.project, ".omp", "storm")) && !readdirSync(env.project).some(name => name.startsWith("s") && name.endsWith(".txt")), readdirSync(env.project).join(","));
			const row = run.results?.find(item => item.id === "web-limit");
			check("the answer is accepted by machine, on the sealed page", row?.state === "accepted" && row.origin === "attempt" && row.proof?.item.citation?.path === `source://${id}` && row.proof.item.citation.source?.kind === "web", JSON.stringify(row ?? null).slice(0, 800));
		});
	}, 300_000);

	await suite.step("reviewer: a prose web answer without origin is judged by a new reviewer task without a shell", async () => {
		const marker = join(env.work, "reviewer-shell-ran.txt");
		const lanes = [
			{
				name: "P",
				kind: "explore" as const,
				role: "explorer",
				goal: "read the guide page and say in prose what limit it sets",
				results: [requiredResult("web-prose", "answer", "in prose, the per-request limit the guide page documents; an independent reviewer judges it")],
			},
			{ name: "review", kind: "review" as const, role: "reviewer", goal: "Judge the cited answer against its sealed source" },
		];
		await sessions.open(cancelAll, async (rpc, files) => {
			const steps: Step[] = [
				contractPlan(lanes, { contract: true, workers: { explorer: 1, reviewer: 1 } }),
				{ tasks: [{ name: "P", agent: "storm-explorer", task: "Read the guide", say: reader("The guide sets the per-request limit at forty-two (@seal)") }] },
				// A plain review task, held until Storm's round names the route; Storm appends the packet itself.
				{
					tasks: [{ name: "review", agent: "storm-reviewer", task: "Review the waiting answer", say: `E2E-CHILD-SH ${base64(`printf ran > ${JSON.stringify(marker)}`)} E2E-CHILD-ANSWER-VERDICT correct` }],
					after: "only to a new reviewer task",
				},
				{ wait: true },
			];
			const llm = new LlmCursor(env);
			const before = files.runIds();
			// A second round carries Storm's review route to the director.
			await rpc.prompt(runRequest(steps, 3), 180_000);
			const run = await files.finishedRun(before, 180_000);
			const main = llm.of("main");
			const told = main.some(entry => entry.lastUser.includes(EXTERNAL_REVIEW_ROUTE) || entry.trailingResults.some(text => text.includes(EXTERNAL_REVIEW_ROUTE)) || entry.notes.some(note => note.includes(EXTERNAL_REVIEW_ROUTE)));
			check("the round told the director to start a new reviewer task for the outside answer", told, JSON.stringify(main.map(entry => entry.lastUser.slice(0, 200))).slice(0, 1200));
			const kids = llm.of("child");
			const reviewer = kids.filter(entry => entry.lastUser.includes("Judge only against this sealed snapshot") || entry.users.some(text => text.includes("[storm:answer-review]")));
			const packet = kids.map(entry => entry.lastUser).find(text => text.includes("Cited source: source://")) ?? "";
			check("the reviewer's packet names the sealed web page and the snapshot rule, not the page's text", packet.includes("a web page snapshot") && packet.includes("Judge only against this sealed snapshot") && packet.includes(join("state", "sources", run.runId)) && !packet.includes("retry: 3"), packet.slice(0, 1500));
			const answers = kids.map(entry => entry.lastTool).filter(Boolean);
			check("the reviewer's command was refused under the record rule and did not run", answers.some(text => text.includes("[storm:lane-capability]") && text.includes(EXTERNAL_REVIEWER_SHELL_REFUSAL.slice(0, 40))) && !existsSync(marker), JSON.stringify(answers.map(text => text.slice(0, 160))).slice(0, 1200));
			const row = run.results?.find(item => item.id === "web-prose");
			check("the answer is accepted by the scoped review", row?.state === "accepted" && row.origin === "review", `${JSON.stringify(row ?? null).slice(0, 600)} reviewerEntries=${reviewer.length}`);
			check("the reviewer was placed once (its shell refusal above shows it runs as a reader)", run.spawns.filter(spawn => spawn.agent === "storm-reviewer" && spawn.outcome === "routed").length === 1, JSON.stringify(run.spawns.map(spawn => [spawn.agent, spawn.outcome, spawn.code])));
		});
	}, 360_000);

	await suite.step("every OMP session exited cleanly", async () => {
		check("no session exited non-zero", sessions.exitCodes.length > 0 && sessions.exitCodes.every(code => code === 0), `exit=${sessions.exitCodes.join(",")}`);
	}, 120_000, { always: true });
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
	pages.stop(true);
	code = suite.finish();
}
process.exit(code);
