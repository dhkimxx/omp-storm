/**
 * The subagent table of status and the storm tool: each agent's state, its context, and whether a follow-up would
 * pass. Context size never refuses one; only cleaned omp records do.
 */
import { roleTitle } from "../roles.ts";
import type { AgentEntry, AgentLiveState, InfoLine, InfoSpan } from "../types.ts";
import { laneAlias, type LaneTrack } from "../view/lane/model.ts";

const MIN = 60_000;
const HOUR = 3_600_000;

export interface AgentRow {
	entry: AgentEntry;
	/** ok: a follow-up passes · cleaned: its omp records were removed. */
	followUp: "ok" | "cleaned";
}

/** Each entry with its follow-up state, in the same order. */
export function agentRows(entries: readonly AgentEntry[]): AgentRow[] {
	return entries.map(entry => ({ entry, followUp: entry.cleanedAt !== undefined ? "cleaned" : "ok" }));
}

export function tokens(n: number): string {
	return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n));
}

export function duration(ms: number): string {
	if (ms < MIN) return `${Math.max(0, Math.round(ms / 1000))}초`;
	if (ms < HOUR) return `${Math.round(ms / MIN)}분`;
	const h = ms / HOUR;
	return `${Number.isInteger(h) ? h : h.toFixed(1)}시간`;
}

const STATE_LABEL: Record<AgentLiveState, string> = { running: "실행 중", idle: "유휴", parked: "보관" };
const FOLLOW_UP_LABEL: Record<AgentRow["followUp"], string> = { ok: "가능", cleaned: "정리됨" };

function cell(s: string): string {
	return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

const NO_AGENTS = "- 이 세션에서 아직 실행된 서브에이전트가 없습니다.";

/** A compact markdown table, one row per agent. */
export function renderAgentRows(rows: readonly AgentRow[], now: number): string {
	if (!rows.length) return NO_AGENTS;
	const out = ["| 서브에이전트 | 역할 | 모델 | 상태 | 유휴 | 컨텍스트 | 후속 지시 | 후속 가능 |", "|---|---|---|---|---|---|---|---|"];
	for (const { entry: e, followUp } of rows) {
		const idle = e.state === "running" ? "—" : duration(now - e.lastActivityAt);
		const role = e.role === undefined ? e.name : roleTitle(e.role);
		const lane = laneWord(e);
		out.push(
			`| ${cell(e.id)} | ${cell(lane === undefined ? role : `${role} · ${lane}`)} | ${cell(e.model ?? "—")} | ${STATE_LABEL[e.state]} | ${idle} | ${tokens(e.contextTokens)} | ${e.followUps}${userDirected(e)} | ${FOLLOW_UP_LABEL[followUp]} |`,
		);
	}
	return out.join("\n");
}

/** Stacked rows for the interactive status report; long IDs and model names wrap independently. */
export function agentStatusSpans({ entry, followUp }: AgentRow, now: number, graphLane?: string): readonly (readonly InfoSpan[])[] {
	const role = entry.role === undefined ? entry.name : roleTitle(entry.role);
	const state = entry.state === "running" ? STATE_LABEL[entry.state]
		: entry.state === "idle" ? `유휴 ${duration(now - entry.lastActivityAt)}`
		: `보관 · 유휴 ${duration(now - entry.lastActivityAt)}`;
	const lane = graphLane ?? laneWord(entry);
	return [
		[
			{ text: `- ${entry.id}`, tone: "accent" },
			...(lane === undefined ? [] : [{ text: ` · ${lane}`, tone: "accent" as const }]),
			{ text: ` · ${role} · ${state}`, tone: entry.state === "running" ? "success" : "muted" },
		],
		[{ text: `  ${entry.model ?? "—"} · 컨텍스트 ${tokens(entry.contextTokens)}`, tone: "muted" }],
		[{ text: `  후속 지시 ${entry.followUps}회${userDirected(entry)} · ${FOLLOW_UP_LABEL[followUp]}`, tone: followUp === "cleaned" ? "warning" : "muted" }],
	];
}

/**
 * Which lane of its run the worker is: the hub lists it only by its handle (`<run>-lane-N`), so this is how the user goes
 * from a lane on screen to its hub row. Undefined when the run recorded nothing for it.
 */
function laneWord(entry: AgentEntry): string | undefined {
	if (entry.lane === undefined) return undefined;
	return entry.lane === null ? "보조 활동" : `레인 ${entry.lane}`;
}

/**
 * The two counters of turns the user started or stopped from omp's hub, in the one wording every surface uses: per worker in
 * `/storm status` and `/storm agents`, as the run's total on the closeout card. Empty when both are zero.
 */
export function userTurnCounts(turns: number, stops: number): string[] {
	return [...(turns > 0 ? [`사용자 지시 ${turns}회`] : []), ...(stops > 0 ? [`사용자 정지 ${stops}회`] : [])];
}

/** User-directed turns and hub stops beside the director's follow-ups; nothing when there were none. */
function userDirected(entry: AgentEntry): string {
	const parts = userTurnCounts(entry.userTurns ?? 0, entry.userStops ?? 0);
	return parts.length === 0 ? "" : ` · ${parts.join(" · ")}`;
}

/**
 * Where the user talks to a worker directly: omp's Agent Hub. `/hub` always opens it; the key bound to it can be remapped
 * and is not given to extensions, so the hint names the command.
 */
export const HUB_HINT = "/hub에서 대화";

/** Control characters, bidi marks and line separators: the same class `visible()` in `view/render.ts` escapes. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;

function oneLine(text: string): string {
	return text.replace(UNSAFE, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** What the agent left behind beyond its status: changed files, review verdicts, a failed last turn. Empty when nothing. */
function agentEvidenceSpans(entry: AgentEntry): readonly InfoSpan[] {
	const parts: InfoSpan[][] = [];
	if ((entry.changes ?? 0) > 0) parts.push([{ text: `파일 변경 ${entry.changes}건`, tone: "muted" }]);
	const review = entry.review;
	if (review !== undefined && review.reviews > 0) {
		parts.push([
			{ text: `리뷰 ${review.reviews}회: 통과 ${review.passed}`, tone: "muted" },
			{ text: ` · 수정 필요 ${review.failed}`, tone: review.failed > 0 ? "warning" : "muted" },
		]);
	}
	if (entry.lastWorkFailed === true) parts.push([{ text: "마지막 작업 실패", tone: "warning" }]);
	if (!parts.length) return [];
	return [{ text: "  " }, ...parts.flatMap((part, i): InfoSpan[] => (i > 0 ? [{ text: " · ", tone: "muted" }, ...part] : part))];
}

/**
 * The human report of `/storm agents`: each agent as the status view's stacked rows (identity, lane and state, model and
 * context, follow-ups) plus one evidence row when there is any, so a 60-column terminal never wraps a wide table.
 * Every line is built from its spans and annotated in `info`; the Markdown alone is the plain fallback.
 * The model-facing table stays {@link renderAgentRows}. `withHub`: this session has omp's hub (the TUI); without it (RPC,
 * print) no row offers one.
 */
export function renderAgentReport(
	rows: readonly AgentRow[], now: number, info: InfoLine[], withHub = false,
	active?: { runId: string; lanes: readonly LaneTrack[] },
): string {
	const out: string[] = [];
	const styled = (spans: readonly InfoSpan[]): void => {
		const safe = spans.map(span => (span.tone ? { text: oneLine(span.text), tone: span.tone } : { text: oneLine(span.text) }));
		info.push({ index: out.length, spans: safe });
		out.push(safe.map(span => span.text).join(""));
	};
	if (!rows.length) {
		styled([{ text: NO_AGENTS, tone: "muted" }]);
	}
	const lanesByWorker = new Map<string, { index: number; lane: LaneTrack }>();
	active?.lanes.forEach((lane, index) => { if (lane.agent !== undefined) lanesByWorker.set(lane.agent, { index, lane }); });
	const matched = new Set<number>();
	for (const row of rows) {
		const graph = row.entry.runId === active?.runId ? lanesByWorker.get(row.entry.id) : undefined;
		if (graph !== undefined) matched.add(graph.index);
		const spans = agentStatusSpans(row, now, graph === undefined ? undefined : `${laneAlias(graph.lane.slot ?? graph.index)} 레인 ${graph.lane.name}`);
		// A cleaned worker has no omp records left to focus; every other row points to the hub, where there is one.
		const hint = withHub && row.followUp !== "cleaned";
		spans.forEach((line, at) => styled(at === spans.length - 1 && hint ? [...line, { text: ` · ${HUB_HINT}`, tone: "muted" }] : line));
		const evidence = agentEvidenceSpans(row.entry);
		if (evidence.length) styled(evidence);
	}
	active?.lanes.forEach((lane, index) => {
		if (!matched.has(index)) {
			const kind = lane.job === true ? "정형 작업" : lane.agent === undefined ? "배치된 워커 없음" : "목록에서 워커 확인 불가";
			styled([{ text: `- ${laneAlias(lane.slot ?? index)} 레인 ${lane.name}`, tone: "accent" }, { text: ` · ${kind}`, tone: "muted" }]);
		}
	});
	return out.join("\n");
}
