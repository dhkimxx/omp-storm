/**
 * Layout of the lane view: a lane snapshot in, geometry out (strands, marks, labels). No colour, no drawing and no
 * animation time live here.
 *
 * Time axis: the picture covers the smallest step of LADDER_S that is at least 8% longer than the run so far, mapped
 * linearly onto the graph area, so the head ("now") sits between about 65% and 92% of its width.
 *
 * Rows: the trunk, then the shown lanes ordered by start time, then a summary row when lanes are folded. The height is
 * `maxRows` at most. When the lanes do not fit, `FOLD_RANK` decides which ones go into the summary: finished lanes
 * first, then work that asks nothing of anyone, then running work, and last the unresolved user/action states (blocked,
 * refused, unmet, an explicit dependency wait) and retained work. The summary keeps their counts, numerically, before
 * any decorative count. Every lane keeps its index, so its hue and its marks do not move when others fold.
 *
 * The trunk row: the director's name, then the time scale at the graph's right end while the head leaves it room. The
 * run phase is not drawn here: the live header above the view already names it, so the right column holds lane status
 * alone. That column stays wide enough for every status word whole, the retained word and the `≈` of a lane observed
 * late included.
 *
 * Identity: a name that has to be cut keeps a distinctive tail, not a shared prefix; when even that cannot fit, a stable
 * compact id takes its place, so two lanes never render as the same string. The whole lane set decides the tail, so a
 * fold or a resize does not change which tail a lane shows. A cut never splits a grapheme.
 *
 * Facts the timeline may withhold: a reserved lane's stem is a prep guide and flashes only at a proven genuine start
 * (`startedAt`, else the first active span — never registration). A lane reattached before `observedFrom` draws that
 * stretch as an approximate idle line and shows no event or round tick from before the observation. A retained
 * acceptance draws no merge and its trunk band; a mixed lane draws only the merge its applied result supports.
 *
 * Routing (the "rake"):
 * - Lanes whose starts lie within GROUP_DOTS dots of the first start of a group share one stem: a vertical line that
 *   drops from the trunk at the group's first start. Every lane peels off to the right on its own row with a small
 *   quarter arc; the stem keeps going down past it to the next lane of the group. Peeling always goes right, so a
 *   group never crosses itself.
 * - A lane that starts later, outside every group window, gets its own stem at its own start. That stem passes the rows
 *   of lanes above it that are still running. Where it crosses one, the crossed lane is cut by a one-dot gap on each
 *   side of the stem: the stem passes over, the lane stays readable. Finished lanes have left the row by then.
 * - An accepted lane joins the trunk by the mirror of the peel: a small arc up at the end of its row, then one vertical
 *   straight to the trunk at the accept time. Crossed lanes above get the same gap. Joins that would land less than
 *   JOIN_GAP dots apart are pushed left so two verticals never merge into one smear.
 * - A dependency link is a vertical dotted strand at the moment the wait ended (or now, while it still lasts), from the
 *   prerequisite's row to the waiting lane's row. It is faint, so it crosses without gaps.
 */
import type { RunPhase } from "../appearance.ts";
import { laneAlias, type LanePiece, type LaneSnapshot, type LaneState, type LaneTrack } from "./model.ts";
import { clipText, graphemes, textWidth } from "./canvas.ts";
import type { Label, Mark, PathPoint, Scene, Strand } from "./scene.ts";

const LADDER_S = [30, 45, 60, 90, 120, 180, 300, 480, 720, 1200, 1800, 2700, 3600, 5400, 7200, 10800, 14400, 21600, 28800, 43200, 86400];
/** Dot y of the trunk inside its row, and of a lane inside its row (rows are 4 dots tall). */
const TRUNK_Y = 1;
const LANE_Y_OFFSET = 1;
/** Size of the peel and join arcs in dots. */
const ARC = 3;
/** Lanes starting within this many dots of a group's first start share its stem. */
const GROUP_DOTS = 6;
/** Join columns closer than this are pushed apart. */
const JOIN_GAP = 2;
/** Spacing of the nodes on a job lane, in dots. */
const JOB_STEP = 10;

/** What the trunk row is called. */
export const TRUNK_LABEL = "감독";
/** The word a lane row ends with for each state. A retained acceptance says so rather than reading as applied work. */
export const STATE_WORD: Record<LaneState, string> = {
	reserved: "예약", waiting: "선행 대기", running: "작업 중", quiet: "조용", submitted: "제출", reviewing: "검토 중",
	accepted: "승인", unmet: "미충족", blocked: "막힘", excluded: "제외", idle: "유휴", refused: "거부",
};
/**
 * The accepted state's word when every accepted result was kept outside the parent (B7, §5). It says where the judged
 * source is, and is the longest status word: the narrow right column is sized to carry it whole.
 */
export const RETAINED_STATE_WORD = "부모밖 보존";
/** The accepted state's word when some accepted results were applied and others kept outside the parent. */
const MIXED_STATE_WORD = "승인+보존";
/** The right column below 80 columns: every lane status word whole, with the `≈` of a lane observed late. */
const NARROW_RIGHT_COLUMNS = Math.max(
	...[...Object.values(STATE_WORD), RETAINED_STATE_WORD, MIXED_STATE_WORD].map((word) => textWidth(`≈${word}`)),
);
/**
 * How early a lane in this state folds into the summary row when the lanes do not fit: higher folds first. Finished
 * lanes go first, then work that is not asking anything of anyone (reserved, idle, quiet), then a result waiting for a
 * verdict, then running work. Unresolved user/action states (blocked, refused, unmet, an explicit dependency wait) fold
 * last, so a crowded picture keeps the rows that need a person, even when the work itself would be prettier.
 */
const FOLD_RANK: Record<LaneState, number> = {
	accepted: 9, excluded: 9, reserved: 8, idle: 7, quiet: 6, submitted: 5, running: 4, reviewing: 3, waiting: 2,
	blocked: 1, unmet: 1, refused: 1,
};
const FINISHED_RANK = 9;
/**
 * Short, complete words: the folded summary counts with them, and a lane's status falls back to one when its full word
 * and its progress do not fit the column together.
 */
const SUMMARY_WORD: Record<LaneState, string> = {
	reserved: "예약", waiting: "대기", running: "작업", quiet: "조용", submitted: "제출", reviewing: "검토",
	accepted: "승인", unmet: "미충족", blocked: "막힘", excluded: "제외", idle: "유휴", refused: "거부",
};
const SUMMARY_RETAINED = "보존";
/** A folded summary lists these first, whatever their count: the states that ask something of a person. */
const SUMMARY_PRIORITY: readonly string[] = ["blocked", "refused", "unmet", "waiting", "retained"];

// ---------------------------------------------------------------------------------------------------------------
// Text helpers (display width, not string length)
// ---------------------------------------------------------------------------------------------------------------

/** Pads with spaces to `width` display cells (and never cuts). */
function padEnd(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - textWidth(text)));
}

function fmtSpan(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 90) return `${s}s`;
	if (s < 5400) return `${Math.round(s / 60)}m`;
	return `${Math.round(s / 3600)}h`;
}

function clamp(v: number, lo: number, hi: number): number {
	return Math.max(lo, Math.min(hi, v));
}

// ---------------------------------------------------------------------------------------------------------------
// Snapshot helpers
// ---------------------------------------------------------------------------------------------------------------

function niceSpan(now: number): number {
	for (const s of LADDER_S) if (s * 1000 >= now * 1.08) return s * 1000;
	return Math.ceil((now * 1.08) / 86_400_000) * 86_400_000;
}

function lastState(lane: LaneTrack): LaneState {
	return lane.spans[lane.spans.length - 1]!.state;
}

function isTerminal(state: LaneState): boolean {
	return state === "accepted" || state === "blocked" || state === "excluded" || state === "refused";
}

/**
 * The lanes to fold, given the lanes that could be shown and the rows there are for them. `keep` lanes stay; the rest
 * go into the summary row. Finished lanes fold in the order they finished, every other kind folds latest-planned first,
 * so the lanes that stay are the ones that matter now and, among equals, the ones that come first in the plan.
 */
function chooseFolded(lanes: readonly LaneTrack[], candidates: readonly number[], keep: number): Set<number> {
	const rank = new Map<number, number>();
	const key = new Map<number, number>();
	for (const i of candidates) {
		const lane = lanes[i]!;
		const last = lane.spans[lane.spans.length - 1]!;
		const r = FOLD_RANK[last.state];
		rank.set(i, r);
		key.set(i, r === FINISHED_RANK ? last.from : -i);
	}
	const order = [...candidates].sort((a, b) => rank.get(b)! - rank.get(a)! || key.get(a)! - key.get(b)! || a - b);
	return new Set(order.slice(0, candidates.length - keep));
}

// ---------------------------------------------------------------------------------------------------------------
// The timeline's optional facts
// ---------------------------------------------------------------------------------------------------------------

/** States a worker reaches by working; a first active span is a reasonable genuine start, a reservation is not. */
const ACTIVE_START: Partial<Record<LaneState, true>> = { running: true, quiet: true, submitted: true, reviewing: true };

/** The run-relative moment a lane genuinely started, or undefined while it is only reserved/waiting. */
function genuineStart(lane: LaneTrack): number | undefined {
	if (Number.isFinite(lane.startedAt)) return Math.max(0, lane.startedAt!);
	const at = lane.spans.findIndex((s) => ACTIVE_START[s.state] === true);
	if (at < 0) return undefined;
	const first = lane.spans[0]!;
	if (at === 0) return ACTIVE_START[first.state] === true ? first.from : undefined;
	return lane.spans[at]!.from;
}

function acceptedPieces(lane: LaneTrack): readonly LanePiece[] | undefined {
	if (lane.pieces === undefined) return undefined;
	return lane.pieces.filter((p) => p.state === "accepted" && p.excluded !== true);
}

/** Every accepted result was kept outside the parent: not one merge applies to the target. */
function retainedOnly(lane: LaneTrack): boolean {
	if (lastState(lane) !== "accepted") return false;
	const pieces = acceptedPieces(lane);
	if (pieces === undefined || pieces.length === 0) return lane.retained === true;
	return pieces.every((p) => p.retained === true);
}

/** At least one accepted result was applied, so a merge fact is supported (and a retained one may sit beside it). */
function appliedAccepted(lane: LaneTrack): boolean {
	if (lastState(lane) !== "accepted") return false;
	const pieces = acceptedPieces(lane);
	if (pieces === undefined || pieces.length === 0) return lane.retained !== true;
	return pieces.some((p) => p.retained !== true);
}

function mixedRetained(lane: LaneTrack): boolean {
	if (lastState(lane) !== "accepted") return false;
	const pieces = acceptedPieces(lane);
	return pieces !== undefined && pieces.some((p) => p.retained === true) && pieces.some((p) => p.retained !== true);
}

// ---------------------------------------------------------------------------------------------------------------
// Names: distinct at every width, stable across a resize or a fold
// ---------------------------------------------------------------------------------------------------------------

const NAME_TAIL = 16;
const NAME_BREAK = new Set(["-", "_", ".", "/", " ", ":", "·", "|"]);

/** The shortest tail of one name that no other lane shares, grown to a readable token boundary. */
function distinctiveTail(parts: readonly string[][], i: number, alias: string): string {
	const own = parts[i]!;
	if (own.length === 0) return "";
	const cap = Math.min(own.length, NAME_TAIL);
	for (let len = Math.min(4, own.length); len <= cap; len++) {
		const start = own.length - len;
		let unique = true;
		for (let j = 0; j < parts.length && unique; j++) {
			if (j === i) continue;
			const other = parts[j]!;
			if (other.length < len) continue;
			let same = true;
			for (let k = 0; k < len; k++) {
				if (other[other.length - len + k] !== own[start + k]) { same = false; break; }
			}
			if (same) unique = false;
		}
		if (!unique) continue;
		let from = start;
		while (from > 0 && !NAME_BREAK.has(own[from - 1]!) && own.length - from < NAME_TAIL) from--;
		return own.slice(from).join("");
	}
	return `${own.slice(-Math.min(4, own.length)).join("")}${alias}`;
}

/**
 * The display name of every lane at `width` cells. A unique short name stays whole; a name that must be cut keeps a
 * distinctive tail (never a shared prefix), and a tail that cannot fit becomes a stable compact id, so two different
 * lanes never render the same string. Computed from the whole lane set, not the shown rows, so folding changes nothing.
 */
function fitNames(lanes: readonly LaneTrack[], width: number): string[] {
	const names = lanes.map(lane => lane.name);
	if (names.length === 1) return [clipText(names[0]!, width)];
	const parts = names.map((name) => graphemes(name));
	const aliases = lanes.map((lane, index) => laneAlias(lane.slot ?? index));
	const tails = parts.map((_, i) => distinctiveTail(parts, i, aliases[i]!));
	const reserved = new Set(aliases);
	const count = new Map<string, number>();
	for (const name of names) count.set(name, (count.get(name) ?? 0) + 1);
	const out = names.map((name, i) => {
		if (width <= 0) return "";
		if (reserved.has(name) && aliases[i] !== name) return clipText(aliases[i]!, width);
		if (count.get(name) === 1 && textWidth(name) <= width) return name;
		const tail = tails[i]!;
		const marked = `…${tail}`;
		if (textWidth(marked) <= width) return marked;
		// With no room for the marked tail, a compact id is still distinct; a bare tail could coincide with another
		// lane's short full name, so it is never the fallback.
		const id = aliases[i]!;
		if (textWidth(id) <= width) return id;
		return clipText(id, width);
	});
	// An ellipsised tail can equal someone else's full name. All compact ids are already reserved above.
	const seen = new Map<string, number[]>();
	out.forEach((text, i) => {
		const group = seen.get(text);
		if (group === undefined) seen.set(text, [i]);
		else group.push(i);
	});
	for (const group of seen.values()) {
		if (group.length < 2) continue;
		for (const i of group) out[i] = clipText(aliases[i]!, width);
	}
	return out;
}

// ---------------------------------------------------------------------------------------------------------------
// The folded summary: action states before decoration
// ---------------------------------------------------------------------------------------------------------------

interface SummaryGroup { key: string; word: string; n: number; priority: boolean }

function summaryGroups(lanes: readonly LaneTrack[], folded: readonly number[]): { priority: SummaryGroup[]; other: SummaryGroup[] } {
	const map = new Map<string, SummaryGroup>();
	for (const i of folded) {
		const lane = lanes[i]!;
		const state = lastState(lane);
		const retained = state === "accepted" && retainedOnly(lane);
		const key = retained ? "retained" : state;
		const word = retained ? SUMMARY_RETAINED : SUMMARY_WORD[state];
		const group = map.get(key);
		if (group === undefined) map.set(key, { key, word, n: 1, priority: SUMMARY_PRIORITY.includes(key) });
		else group.n++;
	}
	const all = [...map.values()];
	const rank = (group: SummaryGroup): number => SUMMARY_PRIORITY.indexOf(group.key);
	return {
		priority: all.filter((g) => g.priority).sort((a, b) => rank(a) - rank(b)),
		other: all.filter((g) => !g.priority).sort((a, b) => b.n - a.n || a.key.localeCompare(b.key)),
	};
}

function groupWords(groups: readonly SummaryGroup[]): string {
	return groups.map((g) => `${g.word}${g.n}`).join("·");
}

/** The left summary: the folded total, then the action counts; only then other states, as far as the row allows. */
function summaryLine(total: string, groups: readonly SummaryGroup[], room: number): { left: string; showTotal: boolean } {
	if (groups.length === 0) return { left: clipText(total, room), showTotal: true };
	const spaced = [total, ...groups.map((g) => `${g.word} ${g.n}`)].join(" · ");
	if (textWidth(spaced) <= room) return { left: spaced, showTotal: true };
	const tight = `${total}·${groupWords(groups)}`;
	if (textWidth(tight) <= room) return { left: tight, showTotal: true };
	const counts = groupWords(groups);
	if (textWidth(counts) <= room) return { left: counts, showTotal: false };
	const kept = [...groups];
	while (kept.length > 1 && textWidth(groupWords(kept)) > room) kept.pop();
	return { left: clipText(groupWords(kept), room), showTotal: false };
}

function groupText(group: SummaryGroup, width: number): string {
	const spaced = `${group.word} ${group.n}`;
	if (textWidth(spaced) <= width) return spaced;
	const tight = `${group.word}${group.n}`;
	return textWidth(tight) <= width ? tight : clipText(tight, width);
}

// ---------------------------------------------------------------------------------------------------------------
// Curves
// ---------------------------------------------------------------------------------------------------------------

interface Pt { x: number; y: number }

/** Rounds a parametric curve into dots, dropping repeats so consecutive points touch. */
function sample(n: number, at: (u: number) => Pt): Pt[] {
	const out: Pt[] = [];
	for (let i = 0; i <= n; i++) {
		const p = at(i / n);
		const q = { x: Math.round(p.x), y: Math.round(p.y) };
		const last = out[out.length - 1];
		if (last === undefined || last.x !== q.x || last.y !== q.y) out.push(q);
	}
	return out;
}

/** From (sx, yTop) heading down, turning to head right, ending at (sx + rx, yTop + ry). */
function peelArc(sx: number, yTop: number, rx: number, ry: number): Pt[] {
	return sample(4 * (rx + ry) + 2, (u) => {
		const a = (Math.PI / 2) * u;
		return { x: sx + rx * (1 - Math.cos(a)), y: yTop + ry * Math.sin(a) };
	});
}

/** From (xl, y) heading right, turning to head up, ending at (xl + rx, y - ry). */
function joinArc(xl: number, y: number, rx: number, ry: number): Pt[] {
	return sample(4 * (rx + ry) + 2, (u) => {
		const a = (Math.PI / 2) * u;
		return { x: xl + rx * Math.sin(a), y: y - ry * (1 - Math.cos(a)) };
	});
}

/** Spreads `at` linearly over a point list, from `from` to `to`. */
function ramp(points: readonly Pt[], from: number, to: number): PathPoint[] {
	const n = points.length;
	return points.map((p, i) => ({ x: p.x, y: p.y, at: n <= 1 ? to : Math.round(from + ((to - from) * i) / (n - 1)) }));
}

/** Cuts a lane's flat run where a vertical passes over it; a point at `keepX` is never cut (the head stays whole). */
function splitAtGaps(points: readonly PathPoint[], gapXs: readonly number[], keepX: number): PathPoint[][] {
	const pieces: PathPoint[][] = [];
	let piece: PathPoint[] = [];
	for (const p of points) {
		const cut = p.x !== keepX && gapXs.some((gx) => Math.abs(p.x - gx) <= 1);
		if (cut) {
			if (piece.length > 0) pieces.push(piece);
			piece = [];
		} else {
			piece.push(p);
		}
	}
	if (piece.length > 0) pieces.push(piece);
	return pieces;
}

// ---------------------------------------------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------------------------------------------

/** A vertical line that other lanes' rows are cut for. `members` are the lanes it belongs to and never cuts. */
interface Vertical { x: number; bottom: number; members: ReadonlySet<number> }

interface Placed {
	index: number;
	row: number;
	y: number;
	start: number;
	/** Peel point: the dot where the lane's own line begins. */
	xs: number;
	group: number;
}

export function layout(snapshot: LaneSnapshot, cols: number, maxRows: number): Scene {
	cols = Math.max(0, Math.floor(cols));
	// --- Areas --------------------------------------------------------------------------------------------------
	let rw = cols >= 100 ? 18 : cols >= 80 ? 14 : NARROW_RIGHT_COLUMNS;
	let lw = clamp(Math.round(cols * 0.22), 16, 22);
	if (cols - lw - rw - 2 < 8) {
		lw = Math.max(4, Math.min(lw, cols - rw - 10));
		rw = Math.max(4, Math.min(rw, cols - lw - 10));
	}
	const cx0 = Math.min(lw + 1, Math.max(0, cols - 4));
	const cx1 = Math.min(cols, Math.max(cx0 + 4, cols - rw - 1));
	const x0 = cx0 * 2;
	const x1 = cx1 * 2 - 1;
	const wd = x1 - x0 + 1;

	const lanes = snapshot.lanes;
	const observedFrom = Number.isFinite(snapshot.observedFrom) ? Math.max(0, snapshot.observedFrom!) : 0;
	const now = Number.isFinite(snapshot.now) ? Math.max(0, snapshot.now) : 0;
	const span = niceSpan(now);
	const X = (ms: number): number => x0 + clamp(Math.round((ms / span) * (wd - 1)), 0, wd - 1);
	const msAt = (x: number): number => ((x - x0) / (wd - 1)) * span;
	const headX = X(now);

	const lastPhase = snapshot.phases[snapshot.phases.length - 1];
	const phase: RunPhase = lastPhase?.phase ?? "working";
	const phaseAge = lastPhase === undefined ? 0 : Math.max(0, now - lastPhase.from);

	// --- Rows: shown lanes in start order, the rest folded ----------------------------------------------------------
	// A lane without spans has no history to draw: it is neither shown nor folded.
	const startOf = (i: number): number => Math.min(lanes[i]!.spans[0]!.from, now);
	const candidates: number[] = [];
	lanes.forEach((lane, i) => { if (lane.spans.length > 0) candidates.push(i); });
	const room = Math.max(0, maxRows - 1);
	let shown = candidates;
	let folded: number[] = [];
	if (room === 0) {
		shown = [];
	} else if (candidates.length > room) {
		const foldSet = chooseFolded(lanes, candidates, room - 1);
		shown = candidates.filter((i) => !foldSet.has(i));
		folded = candidates.filter((i) => foldSet.has(i));
	}
	shown = [...shown].sort((a, b) => startOf(a) - startOf(b) || a - b);
	const rowOf: number[] = lanes.map(() => -1);
	shown.forEach((laneIndex, r) => { rowOf[laneIndex] = r + 1; });
	const rows = maxRows < 1 ? 0 : 1 + shown.length + (folded.length > 0 ? 1 : 0);
	const yOf = (row: number): number => 4 * row + LANE_Y_OFFSET;
	const indexOfName = new Map<string, number>();
	lanes.forEach((lane, i) => { if (!indexOfName.has(lane.name)) indexOfName.set(lane.name, i); });

	const strands: Strand[] = [];
	const marks: Mark[] = [];
	const labels: Label[] = [];
	// An event that lands on a cell where the same kind already sits is not lost: the newest one keeps the cell and the
	// lane's label carries how many were collapsed there.
	const markCells = new Map<string, Mark>();
	const collapsed = new Map<number, number>();
	const pushMark = (mark: Mark): void => {
		const key = `${mark.kind}:${mark.lane}:${mark.cx}:${mark.cy}`;
		const prev = markCells.get(key);
		if (prev === undefined) {
			markCells.set(key, mark);
			marks.push(mark);
			return;
		}
		if (mark.at > prev.at) prev.at = mark.at;
		collapsed.set(mark.lane, (collapsed.get(mark.lane) ?? 0) + 1);
	};

	// --- Trunk and the width still to come ---------------------------------------------------------------------
	const trunkPoints: PathPoint[] = [];
	for (let x = x0; x <= headX; x++) trunkPoints.push({ x, y: TRUNK_Y, at: Math.min(Math.round(msAt(x)), now) });
	strands.push({ kind: "trunk", lane: -1, state: null, from: 0, to: now, open: true, points: trunkPoints });
	const futurePoints: PathPoint[] = [];
	for (let x = headX + 1; x <= x1; x++) futurePoints.push({ x, y: TRUNK_Y, at: Math.round(msAt(x)) });
	if (futurePoints.length > 0) strands.push({ kind: "future", lane: -1, state: null, from: now, to: span, open: false, points: futurePoints });

	// --- Groups, stems and peel points -----------------------------------------------------------------------------
	const placed = new Map<number, Placed>();
	const verticals: Vertical[] = [];
	let groupId = -1;
	let groupX = 0;
	let groupMembers: number[] = [];
	let prev: Placed | undefined;
	const closeGroup = (): void => {
		if (groupMembers.length === 0) return;
		const last = placed.get(groupMembers[groupMembers.length - 1]!)!;
		verticals.push({ x: groupX, bottom: last.y - ARC, members: new Set(groupMembers) });
	};
	for (const laneIndex of shown) {
		const row = rowOf[laneIndex]!;
		const y = yOf(row);
		const start = startOf(laneIndex);
		const first = groupId < 0 || X(start) - groupX > GROUP_DOTS;
		if (first) {
			closeGroup();
			groupId++;
			groupX = X(start);
			groupMembers = [];
			prev = undefined;
		}
		const rx = Math.max(0, Math.min(ARC, headX - groupX));
		const xs = groupX + rx;
		const here: Placed = { index: laneIndex, row, y, start, xs, group: groupId };
		placed.set(laneIndex, here);
		groupMembers.push(laneIndex);

		// The stem for this lane: down from the trunk (or from where the previous lane peeled), then the arc to the right.
		const yStart = prev === undefined ? TRUNK_Y : prev.y - ARC;
		const stem: Pt[] = [];
		for (let yy = yStart; yy <= y - ARC - 1; yy++) stem.push({ x: groupX, y: yy });
		stem.push(...peelArc(groupX, y - ARC, rx, ARC));
		const tFrom = prev === undefined ? start : prev.start;
		strands.push({
			kind: "stem", lane: laneIndex, state: lanes[laneIndex]!.spans[0]!.state, from: tFrom, to: start, open: false,
			points: ramp(stem, tFrom, start),
		});
		// A reserved branch is a prep guide: the stem shows where the lane will leave the trunk, but nothing flashes
		// until the record proves a genuine start (never at registration).
		const startAt = genuineStart(lanes[laneIndex]!);
		if (startAt !== undefined && startAt <= now && startAt >= observedFrom) {
			pushMark({ kind: "start", lane: laneIndex, cx: xs >> 1, cy: row, at: startAt });
		}
		prev = here;
	}
	closeGroup();

	// --- Joins: accepted lanes climb to the trunk at their accept time ------------------------------------------------
	interface Join { xj: number; rx: number; xl: number }
	const joins = new Map<number, Join>();
	// A retained acceptance stays on its own lane: it was kept outside the target, never applied to the trunk (B7).
	const accepted = shown.filter((i) => appliedAccepted(lanes[i]!))
		.sort((a, b) => lanes[b]!.spans[lanes[b]!.spans.length - 1]!.from - lanes[a]!.spans[lanes[a]!.spans.length - 1]!.from || b - a);
	const columns: number[] = [];
	for (const laneIndex of accepted) {
		const lane = lanes[laneIndex]!;
		const at = lane.spans[lane.spans.length - 1]!.from;
		const here = placed.get(laneIndex)!;
		let xj = Math.max(here.xs, X(at));
		while (columns.some((c) => Math.abs(c - xj) < JOIN_GAP) && xj - 1 > here.xs) xj--;
		columns.push(xj);
		const rx = Math.min(ARC, xj - here.xs);
		joins.set(laneIndex, { xj, rx, xl: xj - rx });
		verticals.push({ x: xj, bottom: here.y - ARC, members: new Set([laneIndex]) });
	}

	// --- Lanes: one strand per state span, plus joins, links and the marks of their events ------------------------
	for (const laneIndex of shown) {
		const lane = lanes[laneIndex]!;
		const here = placed.get(laneIndex)!;
		const { row, y, xs, start } = here;
		const lastSpan = lane.spans[lane.spans.length - 1]!;
		const terminal = isTerminal(lastSpan.state);
		const earlier = terminal ? lane.spans.slice(0, -1) : lane.spans;
		// A lane that was first seen already finished has no earlier span: its own end state stands for the stretch.
		const real = earlier.length > 0 ? earlier : [{ from: start, to: lastSpan.from, state: lastSpan.state }];
		const join = joins.get(laneIndex);
		const xEnd = join !== undefined ? join.xl : terminal ? clamp(X(lastSpan.from), xs, headX) : headX;
		const cap = terminal ? lastSpan.from : now;
		const atOf = (x: number): number => Math.round(clamp(msAt(x), start, Math.max(start, cap)));
		const gapXs = verticals.filter((v) => !v.members.has(laneIndex) && y > TRUNK_Y && y < v.bottom).map((v) => v.x);

		// Boundaries between the spans, in dots. A stretch before `observedFrom` was reattached, not watched: it is
		// drawn as a plain idle line, never as a state the view did not see.
		interface Run { from: number; to: number; state: LaneState; last: boolean }
		const runs: Run[] = [];
		real.forEach((s, i) => {
			const last = i === real.length - 1;
			const end = s.to ?? cap;
			if (observedFrom > s.from && observedFrom < end) {
				runs.push({ from: s.from, to: observedFrom, state: "idle", last: false });
				runs.push({ from: observedFrom, to: end, state: s.state, last });
			} else {
				runs.push({ from: s.from, to: end, state: observedFrom > s.from ? "idle" : s.state, last });
			}
		});
		let begin = xs;
		for (const run of runs) {
			const end = run.last ? xEnd : clamp(X(run.to), begin, xEnd);
			let a = begin === xs ? xs : begin + 1;
			if (a > end) {
				if (!run.last) continue;
				a = end;
			}
			const points: PathPoint[] = [];
			for (let x = a; x <= end; x++) points.push({ x, y, at: atOf(x) });
			const pieces = splitAtGaps(points, gapXs, headX);
			pieces.forEach((piece, k) => {
				strands.push({
					kind: "lane", lane: laneIndex, state: run.state, from: run.from, to: run.to,
					open: !terminal && run.last && k === pieces.length - 1, points: piece,
				});
			});
			if (a <= end) begin = end;
		}

		// The join: arc up, then straight to the trunk.
		if (join !== undefined) {
			const arcPts = joinArc(join.xl, y, join.rx, ARC);
			const climb: Pt[] = [];
			for (let yy = y - ARC - 1; yy >= TRUNK_Y; yy--) climb.push({ x: join.xj, y: yy });
			const from = atOf(join.xl);
			strands.push({
				kind: "join", lane: laneIndex, state: "accepted", from, to: lastSpan.from, open: false,
				points: ramp([...arcPts, ...climb], from, lastSpan.from),
			});
			if (lastSpan.from >= observedFrom) pushMark({ kind: "accept", lane: laneIndex, cx: join.xj >> 1, cy: 0, at: lastSpan.from });
		}

		// Events along the row. Nothing before the observation began is drawn as a watched event.
		for (const s of real) {
			if (s.state === "unmet" && s.from >= observedFrom) {
				pushMark({ kind: "unmet", lane: laneIndex, cx: clamp(X(s.from), xs, xEnd) >> 1, cy: row, at: s.from });
			}
		}
		if (lastSpan.state === "blocked" && lastSpan.from >= observedFrom) {
			pushMark({ kind: "blocked", lane: laneIndex, cx: xEnd >> 1, cy: row, at: lastSpan.from });
		}
		if (lastSpan.state === "excluded" && lastSpan.from >= observedFrom) {
			pushMark({ kind: "excluded", lane: laneIndex, cx: xEnd >> 1, cy: row, at: lastSpan.from });
		}
		if (!terminal && now >= observedFrom) {
			marks.push({ kind: "head", lane: laneIndex, cx: headX >> 1, cy: row, at: now });
			if (lastSpan.state === "reviewing" && lastSpan.from >= observedFrom) {
				marks.push({ kind: "review", lane: laneIndex, cx: headX >> 1, cy: row, at: lastSpan.from });
			}
		}
		if (lane.job === true) {
			const done = lastSpan.state === "accepted";
			for (let x = xs + 2; x <= xEnd - 4; x += JOB_STEP) {
				const at = atOf(x);
				if (at >= observedFrom) marks.push({ kind: "job", lane: laneIndex, cx: x >> 1, cy: row, at, done });
			}
		}

		// Dependency links: dotted verticals from the prerequisite's row at the moment the wait ended (or now).
		const deps = lanes[laneIndex]!.waitingOn ?? lane.dependsOn;
		for (const s of lane.spans) {
			if (s.state !== "waiting") continue;
			const stillWaiting = s.to === undefined;
			const when = s.to ?? now;
			if (when < observedFrom) continue;
			const lx = clamp(X(when), xs, headX);
			for (const dep of deps) {
				const depIndex = indexOfName.get(dep) ?? -1;
				const depRow = depIndex < 0 ? -1 : rowOf[depIndex]!;
				if (depRow < 0 || depIndex === laneIndex) continue;
				const yDep = yOf(depRow);
				const step = y > yDep ? 1 : -1;
				const line: Pt[] = [];
				for (let yy = yDep; yy !== y + step; yy += step) line.push({ x: lx, y: yy });
				strands.push({ kind: "link", lane: laneIndex, state: "waiting", from: s.from, to: when, open: stillWaiting, points: ramp(line, when, when) });
			}
		}
	}

	// --- Marks on the trunk --------------------------------------------------------------------------------------
	// Rounds before the observation began were not watched; the record cannot prove where they were.
	snapshot.rounds.forEach((offset, i) => {
		if (offset >= observedFrom) marks.push({ kind: "round", lane: -1, cx: X(offset) >> 1, cy: 0, at: offset, round: i + 1 });
	});
	// Accepted lanes without a row still join the trunk, at their accept time, when an applied result supports it.
	lanes.forEach((lane, i) => {
		const last = lane.spans[lane.spans.length - 1];
		if (last !== undefined && rowOf[i]! < 0 && last.from >= observedFrom && appliedAccepted(lanes[i]!)) {
			pushMark({ kind: "accept", lane: i, cx: X(last.from) >> 1, cy: 0, at: last.from });
		}
	});
	marks.push({ kind: "trunk-head", lane: -1, cx: headX >> 1, cy: 0, at: now });


	// --- Labels ---------------------------------------------------------------------------------------------------
	// The trunk row names the director only; the phase is the live header's.
	labels.push({ side: "left", lane: -1, cx: 0, cy: 0, width: textWidth(TRUNK_LABEL), text: TRUNK_LABEL });

	// The role word sits in a column of its own, so every lane's word starts at the same cell. The lane's name is the
	// row's identity and keeps the room it had: the hub's name for a worker (`run-…-lane-N`) is long and only its tail
	// tells workers apart, so a cut name keeps that tail, and two lanes never render the same string.
	const roleW = clamp(Math.ceil(lw * 0.3), 4, 7);
	const names = new Map<number, string[]>();
	const namesAt = (width: number): string[] => {
		const kept = names.get(width);
		if (kept !== undefined) return kept;
		const fitted = fitNames(lanes, width);
		names.set(width, fitted);
		return fitted;
	};
	for (const laneIndex of shown) {
		const lane = lanes[laneIndex]!;
		const row = rowOf[laneIndex]!;
		const second = lane.label;
		let note = second === "" ? "" : ` ${clipText(second, roleW)}`;
		// A dependency whose producer folded still has to be discoverable: its name takes the role column of the
		// waiting row (`↳base`), so the row shows what it waits for instead of an unexplained stop.
		const state = lastState(lane);
		if (state === "waiting" && roleW >= 2) {
			const deps = lanes[laneIndex]!.waitingOn ?? lane.dependsOn;
			const foldedDep = deps.find((dep) => {
				const at = indexOfName.get(dep);
				return at !== undefined && at !== laneIndex && rowOf[at]! < 0;
			});
			if (foldedDep !== undefined) note = ` ↳${namesAt(roleW - 1)[indexOfName.get(foldedDep)!]}`;
		}
		const nameW = note === "" ? lw : lw - 1 - roleW;
		const primary = padEnd(namesAt(nameW)[laneIndex]!, nameW);
		const left = clipText(primary + note, lw);
		labels.push({ side: "left", lane: laneIndex, cx: 0, cy: row, width: textWidth(left), text: left, split: primary.length });
		// State word, then the progress when the lane has several results; the word gives way before the progress does.
		const progress = lane.progress !== undefined && lane.progress.total > 1 ? ` ${lane.progress.met}/${lane.progress.total}` : "";
		const retained = retainedOnly(lanes[laneIndex]!);
		const stateText = retained
			? RETAINED_STATE_WORD
			: mixedRetained(lane) ? MIXED_STATE_WORD : STATE_WORD[state];
		// A lane that was already alive when observation began is shown for what the record proves, not as a watched
		// history: the state carries a `≈` and nothing before `observedFrom` draws an event.
		const approx = observedFrom > 0 && lane.spans[0]!.from < observedFrom;
		const extra = collapsed.get(laneIndex) ?? 0;
		const tally = extra > 0 ? `×${extra}` : "";
		const prefix = approx ? "≈" : "";
		const short = retained ? "보존" : stateText === MIXED_STATE_WORD ? "보존+" : state === "unmet" ? "미달" : SUMMARY_WORD[state];
		const room = rw - progress.length;
		const word = [
			`${prefix}${stateText}${tally}`, `${stateText}${tally}`, `${prefix}${stateText}`, stateText,
			`${prefix}${short}${tally}`, `${short}${tally}`, `${prefix}${short}`, short,
		].find(text => textWidth(text) <= room);
		// Never pass off a fragment as a state word. Where even the short word cannot fit, state wins over the count.
		const right = word === undefined ? short : word + progress;
		labels.push({ side: "right", lane: laneIndex, cx: cols - rw, cy: row, width: textWidth(right), text: right, split: (word ?? short).length });
	}
	if (folded.length > 0) {
		// The summary row has no lane lines in the graph area, so its counts may use that space: the action states
		// (blocked, refused, unmet, an explicit wait, retained work) are never dropped for a decorative count.
		const groups = summaryGroups(lanes, folded);
		const total = `+${folded.length} 레인`;
		const rest = groups.other[0];
		const rightText = rest === undefined ? "" : groupText(rest, rw);
		const room = rightText === "" ? Math.max(1, cols - 1) : Math.max(1, cols - rw - 1);
		const line = summaryLine(total, groups.priority, room);
		// When the action counts take the left's whole room, the total (not a decorative group) takes the right.
		const text = line.showTotal ? rightText : clipText(total, rw);
		const left = line.left;
		labels.push({ side: "left", lane: -1, cx: 0, cy: rows - 1, width: textWidth(left), text: left });
		if (text !== "") labels.push({ side: "right", lane: -1, cx: cols - rw, cy: rows - 1, width: textWidth(text), text });
	}
	// The scale stays at the right end of the trunk when it does not run into the head.
	const scale = fmtSpan(span);
	const scaleW = textWidth(scale);
	if ((headX >> 1) + 3 < cx1 - scaleW) labels.push({ side: "scale", lane: -1, cx: cx1 - scaleW, cy: 0, width: scaleW, text: scale });

	return {
		snapshot, cols, rows, phase, phaseAge, span, graph: { cx0, cx1 }, headX, rowOf, strands, marks, labels,
	};
}
