import { textWidth } from "../lane/canvas.ts";
import type { LaneSnapshot } from "../lane/model.ts";
import { stateAt } from "./cast.ts";

/** The graph already names the lanes. The stage only needs counts, in priority order. */
const STATES = ["막힘", "미충족", "대기", "수용", "보존", "검토", "제외"] as const;
const SEPARATOR_WIDTH = textWidth("·");
type State = (typeof STATES)[number];
interface Token { text: string; width: number }
let memo: { snapshot: LaneSnapshot; offStage: readonly number[]; tokens: readonly Token[] } | undefined;

function stateTokens(snapshot: LaneSnapshot, offStage: readonly number[]): readonly Token[] {
	if (memo?.snapshot === snapshot && memo.offStage.length === offStage.length && memo.offStage.every((lane, i) => lane === offStage[i])) return memo.tokens;
	const counts: Partial<Record<State, number>> = {};
	for (let i = 0; i < snapshot.lanes.length; i++) {
		if (offStage.includes(i)) continue;
		const lane = snapshot.lanes[i]!;
		const state = stateAt(lane, snapshot.now);
		const word: State | undefined = state === "blocked" || state === "refused" ? "막힘"
			: state === "unmet" ? "미충족"
			: state === "reserved" || state === "waiting" ? "대기"
			: state === "accepted" ? (lane.retained === true ? "보존" : "수용")
			: state === "submitted" || state === "reviewing" ? "검토"
			: state === "excluded" ? "제외"
			: undefined;
		if (word !== undefined) counts[word] = (counts[word] ?? 0) + 1;
	}
	const tokens: Token[] = [];
	for (const word of STATES) {
		const count = counts[word];
		if (count === undefined || (word === "보존" && counts.수용 !== undefined)) continue;
		// Never let one half of mixed acceptance imply all accepted work was applied or all was retained.
		const text = word === "수용" && counts.보존 !== undefined ? `수용${count}·보존${counts.보존}` : `${word}${count}`;
		tokens.push({ text, width: textWidth(text) });
	}
	memo = { snapshot, offStage, tokens };
	return tokens;
}

/** Plain summary: no animal name or narration; never cut a count or trade away the hidden-actor count. */
export function stageSummary(snapshot: LaneSnapshot, offStage: readonly number[], hidden: number | undefined, cols: number): string {
	const overflow = hidden === undefined ? "" : `외${hidden}`;
	let room = cols - textWidth(overflow);
	if (room < 0) return "";
	let summary = "";
	for (const token of stateTokens(snapshot, offStage)) {
		const width = token.width + (summary !== "" || overflow !== "" ? SEPARATOR_WIDTH : 0);
		if (width > room) break;
		room -= width;
		summary += summary === "" ? token.text : `·${token.text}`;
	}
	if (summary === "") return overflow;
	return overflow === "" ? summary : `${summary}·${overflow}`;
}
