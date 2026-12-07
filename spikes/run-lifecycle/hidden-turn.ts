#!/usr/bin/env bun
/**
 * Hidden-turn spike: the six host questions `docs/run-lifecycle.md` 6.5 leaves to a real host.
 *
 * It drives the pinned omp in RPC mode against `fake-llm.ts` with `plugin/` linked into the profile, and
 * records what a prepared turn, an idle `display:false` + `nextTurn` + `triggerTurn` message, the same
 * message sent while streaming, and a request-only developer attachment actually do:
 *
 *   1. does the idle hidden message open a turn?
 *   2. is that turn's system prompt the previous prepared turn's, also after `setActiveTools`?
 *   3. does the fake model receive the message text as the last user-authored turn?
 *   4. is the message absent from RPC message frames, and present in the session file?
 *   5. is `before_agent_start` skipped on the idle path and given the text on the streaming path?
 *   6. do two requests with a non-persisted developer message at the tail let the second read the first's prefix?
 *
 * Usage: PATH=$PWD/node_modules/.bin:$PATH node_modules/.bin/bun spikes/run-lifecycle/hidden-turn.ts
 * Needs port 18559 free. Wipes and recreates the `storm-hidden-turn` profile and /tmp/storm-hidden-turn;
 * OMP_BIN picks another omp; HT_WORK and HT_PORT change the work dir and port.
 */
import type { Subprocess } from "bun";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

type Frame = { type?: string; [key: string]: unknown };
interface LlmEntry {
	ts: number;
	seq: number;
	model: string;
	stream: boolean;
	system: string[];
	messages: Array<{ role: string; text: string; cache: boolean }>;
	lastUser: string;
	marker: number;
	cache: { tokens: number; messages: number; requestTokens: number };
	directive: string;
	step: number;
	decision: { kind: "text"; text: string } | { kind: "tool"; name: string; args: Record<string, unknown> };
}
type ExtEntry = { kind: string; [key: string]: unknown };

const REPO = resolve(import.meta.dir, "../..");
const OMP = process.env.OMP_BIN ?? join(REPO, "node_modules/.bin/omp");
const PROFILE = "storm-hidden-turn";
const PORT = Number(process.env.HT_PORT ?? 18559);
const WORK = process.env.HT_WORK ?? "/tmp/storm-hidden-turn";
const PROJECT = join(WORK, "project");
const SESSIONS = join(WORK, "sessions");
const LLM_LOG = join(WORK, "llm.jsonl");
const EXT_LOG = join(WORK, "ext.jsonl");
const RESULTS = join(WORK, "results.jsonl");
const PLUGIN = join(import.meta.dir, "plugin");
const PROFILE_ROOT = join(homedir(), ".omp", "profiles", PROFILE);
const BLOCK = "HT-SYSTEM-BLOCK";
const ATTACH = "HT-ATTACH: supersedes the persisted block for this request only.";
const MODELS_YML = `providers:
  fake:
    baseUrl: http://127.0.0.1:${PORT}/v1
    apiKey: hidden-turn-dummy
    api: openai-completions
    models:
      - id: main
        contextWindow: 128000
        maxTokens: 4096
        cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1.25 }
        compat:
          cacheControlFormat: anthropic
`;

const readJsonl = <T>(path: string): T[] =>
	existsSync(path)
		? readFileSync(path, "utf8")
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as T)
		: [];
const b64 = (value: unknown): string => `b64:${Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64")}`;
const textOf = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(part => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : "")).join("");
};

async function until<T>(probe: () => T | undefined | Promise<T | undefined>, timeoutMs: number, label: string): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
		await Bun.sleep(100);
	}
}

class Rpc {
	readonly frames: Frame[] = [];
	readonly stderr: string[] = [];
	readonly #proc: Subprocess<"pipe", "pipe", "pipe">;
	#seq = 0;

	constructor() {
		const proc = Bun.spawn(
			[
				OMP,
				"--mode",
				"rpc",
				"--profile",
				PROFILE,
				"--no-title",
				"--auto-approve",
				"--session-dir",
				SESSIONS,
				"--model",
				"fake/main",
				"--smol",
				"fake/main",
				"--slow",
				"fake/main",
				"--plan",
				"fake/main",
			],
			{ cwd: PROJECT, env: { ...process.env, HT_LOG: EXT_LOG }, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
		);
		this.#proc = proc;
		void this.#pump();
		void (async () => {
			const decoder = new TextDecoder();
			for await (const chunk of proc.stderr) this.stderr.push(decoder.decode(chunk));
		})();
	}

	async #pump(): Promise<void> {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const chunk of this.#proc.stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (!line.startsWith("{")) continue;
				try {
					const frame = JSON.parse(line) as Frame;
					this.frames.push(frame);
					if (frame.type === "extension_ui_request") this.send({ type: "extension_ui_response", id: frame.id, cancelled: true });
				} catch {}
			}
		}
	}

	send(command: Frame): string {
		const id = typeof command.id === "string" ? command.id : `c${++this.#seq}`;
		this.#proc.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
		this.#proc.stdin.flush();
		return id;
	}

	async request(command: Frame): Promise<Frame> {
		const at = this.frames.length;
		const id = this.send(command);
		return until(() => this.frames.slice(at).find(frame => frame.type === "response" && frame.id === id), 20_000, `${command.type} response`);
	}

	/** Waits until the session reported settled after `from` and no frame has arrived for `quietMs`. */
	async quiet(from: number, label: string, quietMs = 2_000): Promise<void> {
		const deadline = Date.now() + 90_000;
		let seen = this.frames.length;
		let since = Date.now();
		for (;;) {
			await Bun.sleep(200);
			if (this.frames.length !== seen) {
				seen = this.frames.length;
				since = Date.now();
				continue;
			}
			const settled = this.find(frame => frame.type === "session_settled" || (frame.type === "prompt_result" && frame.sessionSettled === true), from);
			if (settled && Date.now() - since >= quietMs) return;
			if (Date.now() > deadline) throw new Error(`timeout waiting for quiet: ${label}`);
		}
	}

	find(match: (frame: Frame) => boolean, from = 0): Frame | undefined {
		return this.frames.slice(from).find(match);
	}

	async prompt(message: string): Promise<number> {
		const from = this.frames.length;
		this.send({ type: "prompt", message });
		await this.quiet(from, message.slice(0, 40));
		return from;
	}

	async command(text: string, kind: string, count = 1): Promise<ExtEntry[]> {
		const before = readJsonl<ExtEntry>(EXT_LOG).filter(entry => entry.kind === kind).length;
		this.send({ type: "prompt", message: text });
		await until(() => {
			const entries = readJsonl<ExtEntry>(EXT_LOG).filter(entry => entry.kind === kind);
			return entries.length >= before + count ? entries.slice(before) : undefined;
		}, 20_000, `${kind} after ${text.slice(0, 24)}`);
		return readJsonl<ExtEntry>(EXT_LOG).filter(entry => entry.kind === kind).slice(before);
	}

	async close(): Promise<void> {
		this.#proc.stdin.end();
		const exited = await Promise.race([this.#proc.exited.then(() => true), Bun.sleep(6_000).then(() => false)]);
		if (!exited) this.#proc.kill();
		await this.#proc.exited;
	}
}

interface SessionLog {
	/** Requests since this session started. */
	llm: () => LlmEntry[];
	/** Extension observations since this session started. */
	ext: () => ExtEntry[];
	/** Absolute log length, for `requestWith`. */
	llmCount: () => number;
}

async function session<T>(body: (rpc: Rpc, log: SessionLog) => Promise<T>): Promise<T> {
	const rpc = new Rpc();
	const llmAt = readJsonl<LlmEntry>(LLM_LOG).length;
	const extAt = readJsonl<ExtEntry>(EXT_LOG).length;
	const log: SessionLog = {
		llm: () => readJsonl<LlmEntry>(LLM_LOG).slice(llmAt),
		ext: () => readJsonl<ExtEntry>(EXT_LOG).slice(extAt),
		llmCount: () => readJsonl<LlmEntry>(LLM_LOG).length,
	};
	try {
		await until(() => rpc.find(frame => frame.type === "ready"), 40_000, `rpc ready | stderr: ${rpc.stderr.join("").slice(-500)}`);
		return await body(rpc, log);
	} catch (error) {
		throw new Error(`${String(error)} | stderr: ${rpc.stderr.join("").slice(-800)}`);
	} finally {
		await rpc.close();
	}
}

async function sessionFile(rpc: Rpc): Promise<string> {
	const state = await rpc.request({ type: "get_state" });
	const data = state.data;
	if (!data || typeof data !== "object" || !("sessionFile" in data) || typeof data.sessionFile !== "string") throw new Error(`no sessionFile in ${JSON.stringify(state).slice(0, 300)}`);
	return data.sessionFile;
}

/** The custom entries the session file saved for `customType`. */
function savedCustom(file: string, customType: string): Array<Record<string, unknown>> {
	return readJsonl<Record<string, unknown>>(file).filter(entry => entry.type === "custom_message" && entry.customType === customType);
}

/** Waits for a request after `from` whose last user-authored text contains `needle`. */
async function requestWith(from: number, needle: string): Promise<LlmEntry> {
	return until(() => readJsonl<LlmEntry>(LLM_LOG).slice(from).find(entry => entry.lastUser.includes(needle)), 30_000, `a request carrying ${needle}`);
}

const head = (text: string, max = 150): string => (text.length > max ? `${text.slice(0, max)}…` : text);
const systemKey = (entry: LlmEntry | undefined): string => (entry ? entry.system.join("\n\u0000\n") : "");
const sameSystem = (a: LlmEntry | undefined, b: LlmEntry | undefined): boolean => systemKey(a) !== "" && systemKey(a) === systemKey(b);
const lastMessage = (entry: LlmEntry): { role: string; text: string } | undefined => entry.messages.at(-1);

const results: Array<{ scenario: string; question: string; answer: boolean | "partial"; detail: string }> = [];

function result(scenario: string, question: string, answer: boolean | "partial", detail: string): void {
	results.push({ scenario, question, answer, detail });
	console.log(`\n=== ${scenario} / Q${question} ===\n${answer}\n${detail}`);
}

// ── setup ────────────────────────────────────────────────────────────────────────────────

rmSync(PROFILE_ROOT, { recursive: true, force: true });
rmSync(WORK, { recursive: true, force: true });
mkdirSync(join(PROFILE_ROOT, "agent"), { recursive: true });
mkdirSync(join(WORK, "home"), { recursive: true });
mkdirSync(PROJECT, { recursive: true });
writeFileSync(join(PROFILE_ROOT, "agent", "models.yml"), MODELS_YML);
writeFileSync(join(PROFILE_ROOT, "agent", "config.yml"), "setupVersion: 3\n");
writeFileSync(join(PROJECT, "note.txt"), "hidden-turn spike\n");
writeFileSync(join(PROJECT, "README.md"), "hidden-turn spike\n");
Bun.spawnSync(["git", "init", "-q"], { cwd: PROJECT });
Bun.spawnSync(["git", "-c", "user.email=spike@x", "-c", "user.name=spike", "add", "."], { cwd: PROJECT });
Bun.spawnSync(["git", "-c", "user.email=spike@x", "-c", "user.name=spike", "commit", "-qm", "init"], { cwd: PROJECT });
const link = Bun.spawnSync([OMP, "--profile", PROFILE, "plugin", "link", PLUGIN], { cwd: PROJECT, env: process.env });
if (link.exitCode !== 0) throw new Error(`plugin link failed (${link.exitCode}): ${link.stdout.toString()}${link.stderr.toString()}`);

const llm = Bun.spawn([process.execPath, join(import.meta.dir, "fake-llm.ts")], {
	env: { ...process.env, FAKE_LLM_PORT: String(PORT), FAKE_LLM_LOG: LLM_LOG },
	stdout: Bun.file(join(WORK, "fake-llm.log")),
	stderr: Bun.file(join(WORK, "fake-llm.err.log")),
});
await until(
	async () => ((await fetch(`http://127.0.0.1:${PORT}/v1/models`).catch(() => undefined))?.ok ? true : undefined),
	15_000,
	"fake llm ready",
);

try {
	// ── Q1–Q4, Q5-idle: a prepared turn, then one hidden turn from idle ───────────────────
	await session(async (rpc, log) => {
		const prep = await rpc.prompt("HT-PREP: prepared turn");
		await until(() => log.llm().find(entry => entry.lastUser.includes("HT-PREP")), 20_000, "prepared request");
		const prepared = log.llm().find(entry => entry.lastUser.includes("HT-PREP"));
		const beforeAgentStart = log.ext().filter(entry => entry.kind === "before_agent_start").length;
		const hidden = "HT-HIDDEN-IDLE: opens a turn from idle";
		const frameAt = rpc.frames.length;
		const llmAt = log.llmCount();
		await rpc.command(`/ht-idle ${b64(hidden)}`, "send");
		const hiddenEntry = await requestWith(llmAt, hidden);
		await rpc.quiet(frameAt, "hidden idle turn");
		const afterAgentStart = log.ext().filter(entry => entry.kind === "before_agent_start").length;
		const frames = rpc.frames.slice(frameAt);
		const customFrames = frames.filter(frame => {
			if (frame.type !== "message_start" && frame.type !== "message_end") return false;
			const message = frame.message;
			if (!message || typeof message !== "object") return false;
			const content = "content" in message ? textOf(message.content) : "";
			const customType = "customType" in message && typeof message.customType === "string" ? message.customType : "";
			return content.includes(hidden) || customType === "ht-hidden";
		});
		// A frame a consumer can paint: 10.2's new case 2 asks for no `message_end` whose `display` is true.
		const displayed = customFrames.filter(frame => {
			if (frame.type !== "message_end") return false;
			const message = frame.message;
			return message !== null && typeof message === "object" && "display" in message && message.display === true;
		});
		const displays = customFrames
			.filter(frame => frame.type === "message_end")
			.map(frame => {
				const message = frame.message;
				return message !== null && typeof message === "object" && "display" in message ? String(message.display) : "missing";
			});
		const extCustom = log.ext().filter(entry => (entry.kind === "message_start" || entry.kind === "message_end") && (entry.customType === "ht-hidden" || String(entry.head ?? "").includes(hidden)));
		const file = await sessionFile(rpc);
		const saved = savedCustom(file, "ht-hidden");
		const agentStarts = frames.filter(frame => frame.type === "agent_start").length;
		const last = lastMessage(hiddenEntry);
		result("idle", "1", agentStarts > 0 && hiddenEntry.decision.kind === "text", `frames after the send: ${frames.map(frame => String(frame.type)).join(", ")}; last answer ${JSON.stringify(hiddenEntry.decision)}; before_agent_start ${beforeAgentStart}→${afterAgentStart}`);
		result("idle", "2", sameSystem(prepared, hiddenEntry) && hiddenEntry.system.some(part => part.includes(BLOCK)), `prepared system ${prepared?.system.length ?? 0} parts, hidden ${hiddenEntry.system.length} parts, identical=${sameSystem(prepared, hiddenEntry)}, block present=${hiddenEntry.system.some(part => part.includes(BLOCK))}`);
		result("idle", "3", last !== undefined && last.text.includes(hidden) && (last.role === "user" || last.role === "developer"), `last request message role=${last?.role ?? "none"} text=${head(last?.text ?? "")}`);
		result("idle", "4", displayed.length === 0 && saved.length > 0, `RPC message frames for it: ${customFrames.length} (message_end display values ${JSON.stringify(displays)}, display=true ${displayed.length}); extension message events: ${extCustom.length}; session file custom_message entries: ${saved.length} display=${JSON.stringify(saved.map(entry => entry.display))}`);
		result("idle", "5", afterAgentStart === beforeAgentStart, `before_agent_start in the idle path: ${afterAgentStart - beforeAgentStart}`);
		return { prepared: prepared?.system, hidden: hiddenEntry.system, file, saved, customFrames, frameAt, prep, last };
	});

	// ── Q2 with a tool-roster change between the turns ────────────────────────────────────
	await session(async (rpc, log) => {
		await rpc.prompt("HT-PREP: prepared before tools");
		await until(() => log.llm().find(entry => entry.lastUser.includes("HT-PREP")), 20_000, "prepared request");
		const prepared = log.llm().find(entry => entry.lastUser.includes("HT-PREP"));
		await rpc.command("/ht-tools read", "tools");
		const hidden = "HT-HIDDEN-TOOLS: after setActiveTools";
		const llmAt = log.llmCount();
		await rpc.command(`/ht-idle ${b64(hidden)}`, "send");
		const hiddenEntry = await requestWith(llmAt, hidden);
		await rpc.quiet(rpc.frames.length - 1, "hidden tools turn");
		result("tools", "2", sameSystem(prepared, hiddenEntry) && hiddenEntry.system.some(part => part.includes(BLOCK)) ? true : "partial", `prepared ${prepared?.system.length ?? 0} parts, hidden ${hiddenEntry.system.length} parts, identical=${sameSystem(prepared, hiddenEntry)}, block present=${hiddenEntry.system.some(part => part.includes(BLOCK))}; active tools after set: ${JSON.stringify(log.ext().find(entry => entry.kind === "tools")?.active ?? null)}`);
	});

	// ── Q5-streaming and Q3 again: a hidden send from inside a tool call ──────────────────
	await session(async (rpc, log) => {
		const hidden = "HT-HIDDEN-STREAM: sent while streaming";
		await rpc.command(`/ht-stream ${b64(hidden)}`, "armed-stream");
		const llmAt = log.llmCount();
		const frameAt = rpc.frames.length;
		await rpc.prompt('HT-STEPS [{"tool":"read","args":{"path":"note.txt"}}]');
		const hiddenEntry = await requestWith(llmAt, hidden);
		await rpc.quiet(frameAt, "hidden streaming turn");
		const prompts = log.ext().filter(entry => entry.kind === "before_agent_start").map(entry => String(entry.promptHead ?? ""));
		const sawPrompt = prompts.some(prompt => prompt.includes(hidden));
		const last = lastMessage(hiddenEntry);
		result("stream", "5", sawPrompt, `before_agent_start prompts: ${JSON.stringify(prompts.map(prompt => head(prompt, 60)))}; send from ${JSON.stringify(log.ext().find(entry => entry.kind === "send")?.from ?? null)}`);
		result("stream", "3", last !== undefined && last.text.includes(hidden), `last request message role=${last?.role ?? "none"} text=${head(last?.text ?? "")}`);
	});

	// ── Q6: two requests of one turn, each with a request-only developer message at the tail ──
	await fetch(`http://127.0.0.1:${PORT}/reset-cache`).catch(() => undefined);
	await session(async (rpc, log) => {
		await rpc.command(`/ht-attach ${b64(ATTACH)}`, "attach");
		const llmAt = log.llmCount();
		await rpc.prompt('HT-STEPS [{"tool":"read","args":{"path":"note.txt"}},{"text":"done"}]');
		await until(() => log.llmCount() >= llmAt + 2, 30_000, "two requests in the cache turn");
		const [first, second] = log.llm().filter(entry => entry.directive.startsWith("HT-STEPS")).slice(-2);
		if (!first || !second) throw new Error(`expected two scripted requests, got ${JSON.stringify(log.llm().map(entry => entry.directive))}`);
		const attached = (entry: LlmEntry): boolean => {
			const last = entry.messages.at(-1);
			return last !== undefined && last.cache && last.text.includes(ATTACH);
		};
		const attachmentTokens = Math.max(1, Math.ceil(ATTACH.length / 4));
		const readFirst = second.cache.tokens >= first.cache.requestTokens;
		const readAttachment = second.cache.messages >= first.messages.length;
		result("cache", "6", readAttachment ? true : second.cache.tokens > 0 ? "partial" : false, `request 1: ${first.messages.length} messages, ${first.cache.requestTokens} tokens, marker=${first.marker} (last=${first.messages.length - 1}), attached=${attached(first)}; request 2: ${second.messages.length} messages, ${second.cache.requestTokens} tokens, marker=${second.marker} (last=${second.messages.length - 1}), attached=${attached(second)}; second read ${second.cache.messages}/${first.messages.length} messages and ${second.cache.tokens}/${first.cache.requestTokens} tokens; reads the whole first request=${readFirst}; reads its attachment message=${readAttachment}; attachment≈${attachmentTokens} tokens`);
	});

	writeFileSync(RESULTS, `${results.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	console.log(`\nresults: ${RESULTS}`);
	console.log(JSON.stringify(results, null, 2));
} finally {
	llm.kill();
	await llm.exited;
}
