#!/usr/bin/env bun
/**
 * Scripted OpenAI-compatible chat-completions server for the hidden-turn spike.
 *
 * It records every request as one JSON line (leading system prompts, every message's role and text,
 * where the host put `cache_control`, and how much of the previous request's prefix a prefix-caching
 * provider could read), then answers from a fixed script:
 *
 *   HT-STEPS [{ "tool": "read", "args": { ... } } | { "text": "..." }]
 *                           the newest user message carrying it scripts the turn, one assistant step
 *                           per request after it; a `read` step is a real tool call, so the turn has a
 *                           second request
 *   anything else           one assistant text reply
 *
 * The cache simulation is Anthropic-shaped: a `cache_control` part marks the prefix to write, and the
 * next request reads the longest prefix of whole messages it shares with any stored write. It reports
 * `prompt_tokens_details.cached_tokens` in usage, which omp reads as the assistant message's cacheRead.
 *
 * Env: FAKE_LLM_PORT (18559), FAKE_LLM_LOG (/tmp/storm-hidden-turn/llm.jsonl).
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

interface JsonSchema {
	type?: string | string[];
	properties?: Record<string, JsonSchema>;
	required?: string[];
	enum?: unknown[];
	default?: unknown;
	anyOf?: JsonSchema[];
	oneOf?: JsonSchema[];
}
interface Tool {
	type: "function";
	function: { name: string; description?: string; parameters?: JsonSchema };
}
interface Message {
	role: string;
	content?: unknown;
	tool_calls?: unknown;
}
interface ChatRequest {
	model: string;
	messages: Message[];
	tools?: Tool[];
	stream?: boolean;
}
type Decision = { kind: "text"; text: string } | { kind: "tool"; name: string; args: Record<string, unknown> };

const PORT = Number(process.env.FAKE_LLM_PORT ?? 18559);
const LOG = process.env.FAKE_LLM_LOG ?? "/tmp/storm-hidden-turn/llm.jsonl";

mkdirSync(dirname(LOG), { recursive: true });

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : ""))
		.join("");
}

/** Coarse token estimate, enough to compare cached against sent bytes deterministically. */
const tokensOf = (text: string): number => Math.max(1, Math.ceil(text.length / 4));

function cacheMark(message: Message): boolean {
	if (!Array.isArray(message.content)) return false;
	return message.content.some(part => {
		if (!part || typeof part !== "object") return false;
		return "cache_control" in part && part.cache_control !== undefined;
	});
}

const sameMessage = (a: Message, b: Message): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Writes the host asked a prefix-caching provider to keep, each an array of messages through its marker. */
const cacheWrites: Message[][] = [];

function cacheRead(messages: Message[], marker: number): { tokens: number; messages: number; requestTokens: number } {
	const prefix = messages.slice(0, marker + 1);
	const requestTokens = messages.reduce((sum, message) => sum + tokensOf(textOf(message.content)), 0);
	let best = 0;
	for (const written of cacheWrites) {
		const limit = Math.min(prefix.length, written.length);
		let matched = 0;
		while (matched < limit) {
			const current = prefix[matched];
			const earlier = written[matched];
			if (current === undefined || earlier === undefined || !sameMessage(current, earlier)) break;
			matched++;
		}
		best = Math.max(best, matched);
	}
	let tokens = 0;
	for (let index = 0; index < best; index++) {
		const message = prefix[index];
		if (message !== undefined) tokens += tokensOf(textOf(message.content));
	}
	return { tokens, messages: best, requestTokens };
}

function schemaOf(tools: Tool[] | undefined, name: string): JsonSchema | undefined {
	return tools?.find(tool => tool.function.name === name)?.function.parameters;
}

function sample(schema: JsonSchema | undefined): unknown {
	if (!schema) return "OK";
	if (schema.enum?.length) return schema.enum[0];
	if (schema.default !== undefined) return schema.default;
	const variant = schema.anyOf?.[0] ?? schema.oneOf?.[0];
	if (variant) return sample(variant);
	const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
	if (type === "object") return requiredArgs(schema);
	if (type === "array") return [];
	if (type === "boolean") return true;
	if (type === "number" || type === "integer") return 0;
	if (type === "null") return null;
	return "OK";
}

function requiredArgs(schema: JsonSchema | undefined): Record<string, unknown> {
	const args: Record<string, unknown> = {};
	for (const key of schema?.required ?? []) args[key] = sample(schema?.properties?.[key]);
	return args;
}

/** The newest user-authored text, custom messages included; `undefined` when the tail is tool output. */
function lastUserText(messages: readonly Message[]): { index: number; text: string } | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message !== undefined && (message.role === "user" || message.role === "developer")) return { index, text: textOf(message.content) };
	}
	return undefined;
}

function decide(request: ChatRequest): { decision: Decision; directive: string; step: number; lastUser: string } {
	const messages = request.messages;
	const lastUser = lastUserText(messages)?.text ?? "";
	if (lastUser.includes("HT-HIDDEN")) return { decision: { kind: "text", text: "hidden-ack" }, directive: "HT-HIDDEN", step: 0, lastUser };
	// The request-only attachment may sit after the user prompt, so find the scripted prompt, not just the tail.
	const at = messages.findLastIndex(message => {
		if (message.role !== "user" && message.role !== "developer") return false;
		return textOf(message.content).includes("HT-STEPS");
	});
	if (at < 0) return { decision: { kind: "text", text: "done" }, directive: "", step: 0, lastUser };
	const scripted = messages[at];
	if (scripted === undefined) return { decision: { kind: "text", text: "done" }, directive: "", step: 0, lastUser };
	const directive = textOf(scripted.content).match(/HT-STEPS[ \t]+(\[[\s\S]*\])/);
	if (!directive?.[1]) return { decision: { kind: "text", text: "done" }, directive: "", step: 0, lastUser };
	const steps = JSON.parse(directive[1]) as Array<{ tool?: string; args?: Record<string, unknown>; text?: string }>;
	const step = messages.slice(at).filter(message => message.role === "assistant").length;
	const picked = steps[step];
	if (!picked) return { decision: { kind: "text", text: "done" }, directive: "HT-STEPS", step, lastUser };
	if (picked.tool) {
		const args = { ...requiredArgs(schemaOf(request.tools, picked.tool)), ...(picked.args ?? {}) };
		return { decision: { kind: "tool", name: picked.tool, args }, directive: `HT-STEPS:${picked.tool}`, step, lastUser };
	}
	return { decision: { kind: "text", text: picked.text ?? "done" }, directive: "HT-STEPS:text", step, lastUser };
}

const chunk = (id: string, model: string, delta: Record<string, unknown>, finish: string | null, usage?: Record<string, unknown>): string =>
	`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;

const callOf = (decision: Extract<Decision, { kind: "tool" }>) => ({
	id: `call_${crypto.randomUUID().slice(0, 8)}`,
	type: "function",
	function: { name: decision.name, arguments: JSON.stringify(decision.args) },
});

function stream(model: string, decision: Decision, usage: Record<string, unknown>): Response {
	const id = `chatcmpl-${crypto.randomUUID()}`;
	const parts =
		decision.kind === "text"
			? [chunk(id, model, { role: "assistant", content: decision.text }, null), chunk(id, model, {}, "stop")]
			: [chunk(id, model, { role: "assistant", content: null, tool_calls: [{ index: 0, ...callOf(decision) }] }, null), chunk(id, model, {}, "tool_calls")];
	parts.push(chunk(id, model, {}, null, usage), "data: [DONE]\n\n");
	return new Response(parts.join(""), { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

function completion(model: string, decision: Decision, usage: Record<string, unknown>): Response {
	const message =
		decision.kind === "text" ? { role: "assistant", content: decision.text } : { role: "assistant", content: null, tool_calls: [callOf(decision)] };
	return Response.json({
		id: `chatcmpl-${crypto.randomUUID()}`,
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model,
		choices: [{ index: 0, message, finish_reason: decision.kind === "text" ? "stop" : "tool_calls" }],
		usage,
	});
}

let seq = 0;

Bun.serve({
	hostname: "127.0.0.1",
	port: PORT,
	async fetch(req) {
		const url = new URL(req.url);
		if (url.pathname === "/reset-cache") {
			cacheWrites.length = 0;
			return Response.json({ ok: true });
		}
		if (req.method === "GET" && url.pathname.endsWith("/models")) return Response.json({ object: "list", data: [{ id: "main", object: "model", owned_by: "spike" }] });
		if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
		const request = (await req.json()) as ChatRequest;
		const marker = request.messages.findLastIndex(cacheMark);
		const read = cacheRead(request.messages, marker >= 0 ? marker : request.messages.length - 1);
		if (marker >= 0) cacheWrites.push(request.messages.slice(0, marker + 1));
		const picked = decide(request);
		const usage = {
			prompt_tokens: read.requestTokens,
			completion_tokens: 5,
			total_tokens: read.requestTokens + 5,
			prompt_tokens_details: { cached_tokens: read.tokens },
		};
		appendFileSync(
			LOG,
			`${JSON.stringify({
				ts: Date.now(),
				seq: ++seq,
				model: request.model,
				stream: request.stream === true,
				system: request.messages.filter(message => message.role === "system").map(message => textOf(message.content)),
				messages: request.messages.map(message => ({ role: message.role, text: textOf(message.content).slice(0, 400), cache: cacheMark(message) })),
				lastUser: picked.lastUser.slice(0, 200),
				marker,
				cache: read,
				directive: picked.directive,
				step: picked.step,
				decision: picked.decision,
			})}\n`,
		);
		return request.stream ? stream(request.model, picked.decision, usage) : completion(request.model, picked.decision, usage);
	},
});
console.log(`fake-llm listening on http://127.0.0.1:${PORT}/v1, log ${LOG}`);
