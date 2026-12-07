/**
 * OMP Storm hidden-turn spike extension. Loaded into the profile by `omp plugin link`, it answers the six
 * host questions of `docs/run-lifecycle.md` 6.5: what `before_agent_start` sees, what an idle hidden
 * `nextTurn` message opens, what a streaming one becomes, and what a non-persisted developer attachment
 * does to the request tail. One JSON line per observation goes to HT_LOG.
 *
 * Commands (payloads are base64 so the command line carries no directive text):
 *   /ht-idle b64:<text>     send display:false + nextTurn + triggerTurn once idle
 *   /ht-stream b64:<text>   arm the next `read` tool call to send the same message while streaming
 *   /ht-tools <a,b,...>     pi.setActiveTools() between turns
 *   /ht-attach b64:<text>   append that text as a developer message to every request
 *   /ht-detach              stop appending
 */
import { appendFileSync } from "node:fs";

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const LOG = process.env.HT_LOG ?? "/tmp/storm-hidden-turn/ext.jsonl";
/** The block `before_agent_start` appends; every prepared turn carries it once. */
const BLOCK = "HT-SYSTEM-BLOCK: prepared turn";

function log(entry: Record<string, unknown>): void {
	appendFileSync(LOG, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`);
}

const decode = (payload: string): string => (payload.startsWith("b64:") ? Buffer.from(payload.slice(4), "base64").toString("utf8") : payload);

const who = (ctx: ExtensionContext): string => `${ctx.agent.kind}:${ctx.agent.id}:${ctx.agent.name}`;

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(part => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : "")).join("");
}

export default function stormHiddenTurn(pi: ExtensionAPI): void {
	let streamText: string | undefined;
	let attach: string | undefined;

	pi.on("session_start", (_event, ctx) => {
		log({ kind: "session_start", who: who(ctx), host: ctx.mode, idle: ctx.isIdle(), tools: pi.getActiveTools() });
	});

	pi.on("before_agent_start", (event, ctx) => {
		log({
			kind: "before_agent_start",
			who: who(ctx),
			reason: event.reason,
			promptHead: event.prompt.slice(0, 120),
			systemHead: event.systemPrompt.slice(0, 2).map(part => part.slice(0, 60)),
			systemParts: event.systemPrompt.length,
			systemHasBlock: event.systemPrompt.some(part => part.includes(BLOCK)),
		});
		return { systemPrompt: [...event.systemPrompt, BLOCK] };
	});

	pi.on("context", event => {
		log({ kind: "context", messages: event.messages.length, attach: attach !== undefined });
		if (attach === undefined) return undefined;
		// A request-only message: never appended to the session, the same text each request of a turn.
		const attachment: { role: "developer"; content: string; timestamp: number } = { role: "developer", content: attach, timestamp: Date.now() };
		return { messages: [...event.messages, attachment] };
	});

	pi.on("agent_start", (_event, ctx) => {
		log({ kind: "agent_start", who: who(ctx), idle: ctx.isIdle() });
	});

	pi.on("agent_end", (event, ctx) => {
		log({ kind: "agent_end", who: who(ctx), willContinue: event.willContinue ?? false, idle: ctx.isIdle() });
	});

	const messageLine = (kind: string, message: unknown, ctx: ExtensionContext): Record<string, unknown> => {
		if (!message || typeof message !== "object") return { kind, who: who(ctx), message: String(message) };
		const role = "role" in message && typeof message.role === "string" ? message.role : null;
		const customType = "customType" in message && typeof message.customType === "string" ? message.customType : null;
		const display = "display" in message && typeof message.display === "boolean" ? message.display : null;
		const content = "content" in message ? message.content : undefined;
		return { kind, who: who(ctx), role, customType, display, head: textOf(content).slice(0, 80) };
	};

	pi.on("message_start", (event, ctx) => {
		log(messageLine("message_start", event.message, ctx));
	});

	pi.on("message_end", (event, ctx) => {
		log(messageLine("message_end", event.message, ctx));
	});

	pi.on("tool_call", (event, ctx) => {
		if (streamText === undefined || event.toolName !== "read") return undefined;
		const text = streamText;
		streamText = undefined;
		log({ kind: "send", from: "streaming-tool-call", who: who(ctx), idle: ctx.isIdle(), text });
		pi.sendMessage({ customType: "ht-hidden", content: text, display: false, excludeFromContext: false, attribution: "agent" }, { deliverAs: "nextTurn", triggerTurn: true });
		return undefined;
	});

	pi.registerCommand("ht-idle", {
		description: "HT spike: idle pi.sendMessage(display:false, nextTurn, triggerTurn) with b64 text",
		handler: async (args, ctx) => {
			await ctx.waitForIdle();
			const text = decode(args.trim());
			log({ kind: "send", from: "idle-command", who: who(ctx), idle: ctx.isIdle(), text });
			pi.sendMessage({ customType: "ht-hidden", content: text, display: false, excludeFromContext: false, attribution: "agent" }, { deliverAs: "nextTurn", triggerTurn: true });
		},
	});

	pi.registerCommand("ht-stream", {
		description: "HT spike: arm the next read tool call to send a hidden message while streaming",
		handler: async args => {
			streamText = decode(args.trim());
			log({ kind: "armed-stream", text: streamText });
		},
	});

	pi.registerCommand("ht-tools", {
		description: "HT spike: pi.setActiveTools(names)",
		handler: async (args, ctx) => {
			const names = args
				.trim()
				.split(",")
				.map(name => name.trim())
				.filter(Boolean);
			await pi.setActiveTools(names);
			log({ kind: "tools", who: who(ctx), requested: names, active: pi.getActiveTools(), idle: ctx.isIdle() });
		},
	});

	pi.registerCommand("ht-attach", {
		description: "HT spike: append b64 text as a developer message to every request",
		handler: async args => {
			attach = decode(args.trim());
			log({ kind: "attach", text: attach });
		},
	});

	pi.registerCommand("ht-detach", {
		description: "HT spike: stop appending the developer message",
		handler: async () => {
			attach = undefined;
			log({ kind: "detach" });
		},
	});
}
