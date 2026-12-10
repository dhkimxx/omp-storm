/**
 * Storm's live instrument below the editor. On a roomy terminal it is the lane view: a status row, then the director's
 * trunk and one line per plan lane, as tall as what it draws (capped by `laneHeight`). Everywhere else it is the phase
 * with its radar and a row of what to act on; compact terminals get one static row, a second only when alerts need it.
 * A native (Tern) host gets a node tree instead, with the radar as a host-clocked `shimmer`; the only Storm-owned
 * repaint timer exists in the terminal drawing, and omp's motion setting or a still picture stops it at once.
 *
 * The host builds a widget lazily and once (`ui/dock/widgets.tsx`), so the state of a run does not live in the factory:
 * `LiveRunWidget` is created by `LiveStatus.show` and the factory only binds a view of it to the host that mounts it.
 */
import type { ExtensionContext, ExtensionRender, ExtensionRows, ExtensionTheme, ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { motionEffectsEnabled, onMotionChange, scopedSettings } from "../discovery/settings.ts";
import {
	activeTheme,
	depthOf,
	h,
	isDark,
	type JSXNode,
	loadTerminalFacts,
	nativeRendering,
	type PaintImages,
	presetOf,
	registerRolePainters,
	signal,
	span,
	type Span,
	symbolOf,
	terminalFacts,
	type Theme,
	truncate,
	type UiNode,
	visibleWidth,
} from "../tui/kit.ts";
import type { CandidateProjection } from "../runtime/integration-controller-port.ts";
import type { LaneReadinessView } from "../runtime/lanes.ts";
import type { LiveRunRecord } from "../types.ts";
import { RUN_APPEARANCE, settlingLook, STORM_MARK, waitingLook, waitingOf, type RunPhase } from "./appearance.ts";
import { LANE_MIN_COLUMNS, type LaneFrameOptions, laneViewBlinkDelay, laneViewFrame, laneViewLiveliness, laneViewParts } from "./lane/frame.ts";
import type { LaneSnapshot, LaneTrack } from "./lane/model.ts";
import { LaneTimeline } from "./lane/timeline.ts";
import { stagePlan } from "./stage/sequencer.ts";
import { stageLaneColours, stagePicture } from "./stage/render-pixels.ts";
import { supportsStageQuadrants } from "./stage/quadrants.ts";
import { joinStageRows, selectStageTier, type StageDrawTier, type StageImage, StageImageChannel, type StageTerminal } from "./stage/t1.ts";
import { type LiveLookup, type LiveMetricChip, type LiveMetricFacts, type LiveMetricForm, liveMetricFacts } from "./live-metrics.ts";

/** The widget's key in the host; unique to Storm's run and cleared when the run ends. */
export const LIVE_WIDGET_KEY = "storm-live";
const RADAR_TICK_MS = 85;
const RADAR_COLUMNS = 52;
/** The lane view needs this many terminal rows; below it the single line stays. */
export const LANE_MIN_ROWS = 18;
/** Lane frames repaint at the radar's pace, a little slower over SSH where the view's ~70 KB/s is felt. */
const LANE_TICK_MS = 85;
const LANE_SSH_TICK_MS = 120;
/** About four frames a second: the picture only breathes (waiting for the user). */
const LANE_SLOW_TICK_MS = 250;
/** One animation step never exceeds this, so a stalled event loop does not make the picture leap. */
const LANE_MAX_STEP_MS = 500;
/** The cap on the lane view's rows (status row included): a third of the terminal, between these two. */
const LANE_MIN_HEIGHT = 6;
const LANE_MAX_HEIGHT = 12;

/**
 * Rows each live widget drew at its last paint, kept until the widget stops (the dock drops and remounts a widget
 * whenever another one comes or goes, so a mount that is gone for a moment still holds its rows). The dock
 * bottom-aligns and loses the top rows of whatever overflows it, so a panel shown above the editor while the widget is
 * on screen budgets its height without them.
 */
const drawnRows = new Map<object, number>();

/** Rows the live widget takes below the editor right now (0 when none is mounted). */
export function liveWidgetRows(): number {
	let total = 0;
	for (const rows of drawnRows.values()) total += rows;
	return total;
}

/**
 * The most rows the lane view may take on a terminal of `terminalRows` rows: a third of it, between 6 and 12. It is a
 * cap, not a size: the view draws only the rows it needs and folds the lanes that do not fit into one summary row.
 */
export function laneHeight(terminalRows: number): number {
	return Math.min(LANE_MAX_HEIGHT, Math.max(LANE_MIN_HEIGHT, Math.floor(terminalRows / 3)));
}

function sshSession(): boolean {
	const env = process.env;
	return (env.SSH_CONNECTION ?? "") !== "" || (env.SSH_TTY ?? "") !== "";
}

function laneTickMs(): number {
	return sshSession() ? LANE_SSH_TICK_MS : LANE_TICK_MS;
}

/**
 * The role of the lane view's node: its painter draws the stage image and the lane text together, the way the image
 * spike found the host can animate a picture (`docs/spikes.md` S0).
 */
const STAGE_ROLE = "storm.lane-view";
/** How long the widget stays after its transparent frame was asked for, so the host paints it before removal. */
const STAGE_CLEAR_MS = 150;
/** Finishing the picture may hold the view briefly; it must never hold the run or the editor. */
const STAGE_CLOSE_LIMIT_MS = 6_000;

/**
 * What a lane view node carries for the role painter: its own drawing with the host's images at hand. The key is a
 * registered symbol and the painter keeps no state, because the host evaluates the extension's modules again on every
 * load while its painter registry stays: whichever load's painter is registered draws every load's nodes.
 */
const STAGE_PAINT = Symbol.for("omp-storm.lane-view.paint");
type StagePaint = (width: number, images: PaintImages | undefined) => readonly string[];
type StageNode = UiNode & { [STAGE_PAINT]?: StagePaint };
let stagePainter: Promise<boolean> | undefined;
let stagePainterReady = false;

/** One registration per load. Early mounts are usable before inline images are available. */
function prepareStagePainter(): Promise<boolean> {
	return stagePainter ??= Promise.all([
		registerRolePainters([[
			"canvas",
			STAGE_ROLE,
			(node: StageNode, cx) => {
				const paint = node[STAGE_PAINT];
				if (paint !== undefined) return { rows: paint(cx.width, cx.images) };
				// A node this painter does not know (another version's): its own text drawing, never a blank widget.
				const props: object = node.props();
				return { rows: "paint" in props && typeof props.paint === "function" ? (props.paint(cx.width) as readonly string[]) : [] };
			},
		]]),
		loadTerminalFacts(),
	]).then(([painted, facts]) => {
		return stagePainterReady = painted && facts;
	});
}

const stageQuadrantsFit = supportsStageQuadrants(visibleWidth);

/**
 * The terminal as the stage sees it. Undefined without a terminal on stdout (a pipe, a test run): the stage then keeps
 * the braille drawing every terminal can show.
 */
function stageTerminal(): StageTerminal | undefined {
	if (process.stdout.isTTY !== true) return undefined;
	const facts = terminalFacts();
	if (facts === undefined) return undefined;
	const ssh = sshSession();
	return { ...facts, ssh, ...(ssh && stageQuadrantsFit ? { quadrants: true as const } : {}) };
}

function plainTerminal(): boolean {
	return !!process.env.NO_COLOR || process.env.TERM === "dumb";
}

function drawingForHost(): "native" | "stage" | "rows" {
	if (nativeRendering()) return "native";
	return stagePainterReady && stageTerminal()?.images != null ? "stage" : "rows";
}

/** One stage, one image key (the host replaces a keyed picture in place): the run's id keeps a new run from reusing the last run's picture. */
const stageKey = (runId: string): string => `storm-stage:${runId}`;

/** The ASCII preset keeps Storm's identity without a glyph the terminal cannot render. */
const ASCII_MARK = "~ STORM";

/** Theme colour keys of the radar's three tiers; the head of the field is always bold. */
const RADAR_PALETTES = {
	working: { low: "dim", mid: "accent", high: "mdLink" },
	workers: { low: "dim", mid: "borderAccent", high: "mdLink" },
	verifying: { low: "dim", mid: "borderAccent", high: "success" },
} as const satisfies Record<"working" | "workers" | "verifying", { low: string; mid: string; high: string }>;

// Single-cell braille gives the instrument a direction and texture without emoji presentation or ambiguous-width blocks.
const RADAR = {
	working: "⠁⠈⠐⡀⣀⠤⠒⠉⠐⡀⣀⠤⠒⠉⠈⠂⠄⡀",
	workers: "⠠⠠⠤⠤⠤⠶⠶⠤⠤⠈⠈⠉⠉⠛⠛⠉⠉⠈",
	verifying: "⠈⠐⠠⢀⡀⠄⠂⠁⠁⠂⠄⡀⢀⠠⠐⠈⠈⠁",
	"waiting-user": "⠂⠂⠂⠂⠂⠂⠂⠂⣶⣶⠂⠂⠂⠂⠂⠂⠂⠂",
	"between-rounds": "⠂⠂⠂⠂⠂⠂⠂⠂⠤⠤⠂⠂⠂⠂⠂⠂⠂⠂",
	stopping: "⠤⠤⠤⠒⠒⠂⠂⠂⠂⠂⠂⠂⠂⠂⠂⠂⠂⠂",
} as const satisfies Record<RunPhase, string>;

// The ASCII preset keeps the same phase distinction without braille or other non-ASCII chrome.
const RADAR_ASCII = {
	working: "~-~-~-~-~-~-~-~-~-",
	workers: "->->->->->->->->->",
	verifying: "<===>-----<===>---",
	"waiting-user": "= = = = = = = = = ",
	"between-rounds": ".-.-.-.-.-.-.-.-.-",
	stopping: "|/|/|/|/|/|/|/|/|/",
} as const satisfies Record<RunPhase, string>;

const strong = (theme: Theme, text: string): string => theme.style("strong", text);

function radarFrame(phase: RunPhase, frame: number, theme: Theme, track: string): string {
	if (!(phase in RADAR_PALETTES)) return theme.fg(RUN_APPEARANCE[phase].tone, track);
	const motion = phase as keyof typeof RADAR_PALETTES;
	const { low, mid, high } = RADAR_PALETTES[motion];
	const length = track.length;
	// The wind rolls, workers move in one direction, and verification sweeps back and forth.
	const half = length / 2;
	const shift = frame % half;
	let field = track as string;
	if (shift !== 0 && motion === "working") field = track.slice(shift * 2) + track.slice(0, shift * 2);
	if (shift !== 0 && motion === "workers") field = track.slice(shift, half) + track.slice(0, shift) + track.slice(half + shift) + track.slice(half, half + shift);
	const sweep = frame % (motion === "verifying" ? 2 * (length - 1) : length);
	const head = motion === "verifying" && sweep >= length ? 2 * (length - 1) - sweep : sweep;
	const left = Math.max(0, head - 3);
	const right = Math.min(length, head + (motion === "verifying" ? 3 : 2));
	return (left ? theme.fg(low, field.slice(0, left)) : "") +
		theme.fg(mid, field.slice(left, head)) + strong(theme, theme.fg(high, field[head]!)) +
		theme.fg(mid, field.slice(head + 1, right)) +
		(right < length ? theme.fg(low, field.slice(right)) : "");
}

/** The single line's ANSI rows at one width, theme and colour mode; radar frames are built lazily, once each. */
interface LineLayout {
	columns: number;
	theme: Theme;
	plain: boolean;
	/** The first row is the phase with its radar; otherwise every row is still text. */
	radar: boolean;
	prefix: string;
	track: string;
	/** The chips under the radar; undefined when none fits, so no blank row is drawn. */
	metrics: string | undefined;
	still: readonly string[];
	frames: Array<readonly string[] | undefined>;
}

interface FittedChip {
	chip: LiveMetricChip;
	form: LiveMetricForm;
	formIndex: number;
}

const isAscii = (theme: Theme): boolean => presetOf(theme) === "ascii";
const sepOf = (theme: Theme): string => symbolOf(theme, "sep.dot");
/** The lead of a row of chips under the phase. */
const leadOf = (theme: Theme): string => (isAscii(theme) ? "> " : "› ");

/** The wind marker's ASCII form exists only in this widget; the footer keeps its own branding. */
function markFor(theme: Theme): string {
	return isAscii(theme) ? ASCII_MARK : STORM_MARK;
}

/** A true interactive TUI session: RPC, print and subagent sessions keep the plain status line. */
export function isLiveTui(ctx: ExtensionContext): boolean {
	return ctx.mode === "tui" && ctx.hasUI && ctx.agent.kind === "main";
}

/** The visible icon; ASCII's cost glyph is itself "$", which the amount or the word 예산 already carries. */
function chipIcon(chip: LiveMetricChip, theme: Theme): string {
	const icon = chip.icon === undefined ? "" : symbolOf(theme, chip.icon);
	return chip.key === "budget" && icon === "$" ? "" : icon;
}

type SegmentStyle = "dim" | "value" | "state";

interface Segment {
	readonly text: string;
	readonly style: SegmentStyle;
}

/** Chip text in the theme's glyphs: its separators are the theme's, and the ASCII preset spells the lookup's arrow `->`. */
function themed(text: string, theme: Theme): string {
	const separated = text.replaceAll(" · ", sepOf(theme));
	return isAscii(theme) ? separated.replace("→", "->") : separated;
}

/**
 * One chip as styled runs, the same for ANSI and native: a dim icon, the value bold in the chip's tone (a lookup stays
 * dim), the state words in that tone, then the muted suffix.
 */
function chipSegments(chip: LiveMetricChip, form: LiveMetricForm, theme: Theme): Segment[] {
	const out: Segment[] = [];
	const add = (text: string, style: SegmentStyle): void => {
		if (text === "") return;
		if (out.length > 0) out.push({ text: " ", style: "dim" });
		out.push({ text, style });
	};
	add(chipIcon(chip, theme), "dim");
	add(themed(form.value, theme), chip.key === "lookup" ? "dim" : "value");
	add(themed(chip.state ?? "", theme), "state");
	if (form.suffix !== undefined) out.push({ text: themed(form.suffix, theme), style: "dim" });
	return out;
}

interface ChipFitQuality {
	urgent: number;
	/** The budget chip: past its warning line it says what Storm does next, so it wins a tie of urgent counts. */
	spend: number;
	lookup: number;
	result: number;
	resultForm: number;
	count: number;
	richness: number;
}

function chipFitQuality(chips: readonly FittedChip[]): ChipFitQuality {
	let urgent = 0;
	let spend = 0;
	let lookup = 0;
	let resultForm = Number.MAX_SAFE_INTEGER;
	let richness = 0;
	for (const entry of chips) {
		if (entry.chip.urgent === true) urgent++;
		if (entry.chip.key === "budget") spend = 1;
		if (entry.chip.key === "lookup") lookup = 1;
		if (entry.chip.key === "results") resultForm = entry.formIndex;
		richness += entry.formIndex;
	}
	return { urgent, spend, lookup, result: Number(resultForm !== Number.MAX_SAFE_INTEGER), resultForm, count: chips.length, richness };
}

/** Urgent states first (the budget among them), then the lookup that leads further, then the result and its fullest form. */
function comparePrimary(a: ChipFitQuality, b: ChipFitQuality): number {
	return a.urgent - b.urgent || a.spend - b.spend || a.lookup - b.lookup || a.result - b.result || b.resultForm - a.resultForm;
}

function compareDetail(a: ChipFitQuality, b: ChipFitQuality): number {
	return a.count - b.count || b.richness - a.richness;
}

/** What earns a second row: more urgent states, the budget, or with an alert shown, the lookup a single row drops. */
function compareAlerts(a: ChipFitQuality, b: ChipFitQuality): number {
	return a.urgent - b.urgent || a.spend - b.spend || (a.urgent > 0 ? a.lookup - b.lookup : 0);
}

/** Pick whole chips, skipping a calm one rather than hiding a later urgent state or the lookup. */
function fitChips(chips: readonly LiveMetricChip[], available: number, theme: Theme): FittedChip[] {
	const sepWidth = visibleWidth(sepOf(theme));
	// Plain widths of whole forms, so emoji and preset glyphs are measured where the terminal will draw them.
	const widths = chips.map(chip => chip.forms.map(form => visibleWidth(chipSegments(chip, form, theme).map(segment => segment.text).join(""))));
	let best: FittedChip[] = [];
	let bestQuality = chipFitQuality([]);
	const visit = (index: number, used: number, chosen: FittedChip[]): void => {
		const quality = chipFitQuality(chosen);
		if ((comparePrimary(quality, bestQuality) || compareDetail(quality, bestQuality)) > 0) {
			best = [...chosen];
			bestQuality = quality;
		}
		if (index >= chips.length) return;
		const chip = chips[index]!;
		const gap = chosen.length === 0 ? 0 : sepWidth;
		for (let formIndex = 0; formIndex < chip.forms.length; formIndex++) {
			const width = widths[index]![formIndex]!;
			if (used + gap + width > available) continue;
			chosen.push({ chip, form: chip.forms[formIndex]!, formIndex });
			visit(index + 1, used + gap + width, chosen);
			chosen.pop();
		}
		visit(index + 1, used, chosen);
	};
	visit(0, 0, []);
	return best;
}

/** Where a row starts: the mark and the phase, the phase alone, or the lead of a row under it. */
type LineHead = "mark" | "phase" | "lead";

interface LiveLine {
	head: LineHead;
	chips: FittedChip[];
}

interface LineCandidate {
	lines: LiveLine[];
	quality: ChipFitQuality;
}

/** Urgent states, the lookup and the result first; then the mark; then the fuller chips. */
function betterLines(candidate: LineCandidate, current: LineCandidate | undefined): boolean {
	if (current === undefined) return true;
	const order = comparePrimary(candidate.quality, current.quality);
	if (order !== 0) return order > 0;
	const head = candidate.lines[0]!.head;
	if (head !== current.lines[0]!.head) return head === "mark";
	return compareDetail(candidate.quality, current.quality) > 0;
}

/**
 * The compact rows. The first holds the phase and the chips that fit beside it: the lane view's widths keep the mark,
 * narrower rows trade it for a chip if needed. With `maxLines` 2, a row under it holds the chips later in display order,
 * only when it shows urgent states one row drops, or with one, the lookup. Undefined when not even the phase fits: the
 * caller truncates the phase alone, never a chip.
 */
function compactLines(facts: LiveMetricFacts, columns: number, theme: Theme, maxLines: 1 | 2): LiveLine[] | undefined {
	const sepWidth = visibleWidth(sepOf(theme));
	const phaseWidth = visibleWidth(facts.phase.label);
	const markWidth = visibleWidth(markFor(theme)) + sepWidth + phaseWidth;
	const heads: Array<{ head: LineHead; room: number }> = [];
	if (columns >= markWidth) heads.push({ head: "mark", room: columns - markWidth - sepWidth });
	if (columns >= phaseWidth && (columns < LANE_MIN_COLUMNS || heads.length === 0)) heads.push({ head: "phase", room: columns - phaseWidth - sepWidth });
	if (heads.length === 0) return undefined;
	const chips = facts.chips;
	let one: LineCandidate | undefined;
	for (const { head, room } of heads) {
		const fitted = fitChips(chips, room, theme);
		const candidate: LineCandidate = { lines: [{ head, chips: fitted }], quality: chipFitQuality(fitted) };
		if (betterLines(candidate, one)) one = candidate;
	}
	if (maxLines === 1) return one!.lines;
	const rest = columns - visibleWidth(leadOf(theme));
	let two: LineCandidate | undefined;
	for (const { head, room } of heads) {
		// Like wrapping text: of equal splits, the one that fills the first row more.
		for (let split = chips.length - 1; split >= 0; split--) {
			const second = fitChips(chips.slice(split), rest, theme);
			if (second.length === 0) continue;
			const first = fitChips(chips.slice(0, split), room, theme);
			const candidate: LineCandidate = {
				lines: [{ head, chips: first }, { head: "lead", chips: second }],
				quality: chipFitQuality([...first, ...second]),
			};
			if (betterLines(candidate, two)) two = candidate;
		}
	}
	return two !== undefined && compareAlerts(two.quality, one!.quality) > 0 ? two.lines : one!.lines;
}

type LiveLayout = { readonly kind: "radar"; readonly metrics: FittedChip[] } | { readonly kind: "lines"; readonly lines: LiveLine[] | undefined };

/**
 * The single line's drawing, the same in ANSI and native. From 52 columns: the phase with its radar, then one row of
 * chips when any fits. Two compact rows without the radar take over only when they keep urgent states (or with one,
 * the lookup) that row drops. Below 52 columns, or where no radar is drawn, the compact rows.
 */
function liveLayout(facts: LiveMetricFacts, columns: number, theme: Theme, radar: boolean): LiveLayout {
	const lines = compactLines(facts, columns, theme, 2);
	if (!radar || columns < RADAR_COLUMNS || lines === undefined) return { kind: "lines", lines };
	const metrics = fitChips(facts.chips, columns - visibleWidth(leadOf(theme)), theme);
	const shown = chipFitQuality(lines.flatMap(line => line.chips));
	return compareAlerts(shown, chipFitQuality(metrics)) > 0 ? { kind: "lines", lines } : { kind: "radar", metrics };
}

/** ANSI chip chrome: a muted icon, lookup and detail; the value and the state words carry the chip's tone. */
function ansiChip(entry: FittedChip, theme: Theme): string {
	const tone = entry.chip.tone;
	return chipSegments(entry.chip, entry.form, theme)
		.map(segment =>
			segment.style === "dim" ? theme.fg("dim", segment.text) :
			segment.style === "value" ? strong(theme, theme.fg(tone, segment.text)) : theme.fg(tone, segment.text))
		.join("");
}

/** One ANSI row: its head, then whole chips with separators only between them. */
function ansiLine(facts: LiveMetricFacts, line: LiveLine, theme: Theme): string {
	const sep = theme.fg("dim", sepOf(theme));
	const chips = line.chips.map(entry => ansiChip(entry, theme)).join(sep);
	if (line.head === "lead") return `${theme.fg("dim", leadOf(theme))}${chips}`;
	const phase = theme.fg(facts.phase.tone, facts.phase.label);
	const head = line.head === "mark" ? `${strong(theme, theme.fg("accent", markFor(theme)))}${sep}${phase}` : phase;
	return chips === "" ? head : `${head}${sep}${chips}`;
}

/** The compact rows as ANSI; below the phase's own width only the phase truncates. */
function ansiLines(facts: LiveMetricFacts, lines: readonly LiveLine[] | undefined, columns: number, theme: Theme): string[] {
	if (lines === undefined) return [truncate(theme.fg(facts.phase.tone, facts.phase.label), columns, isAscii(theme) ? "..." : "…")];
	return lines.map(line => ansiLine(facts, line, theme));
}

/** The same chip chrome as ANSI, as spans. */
function chipSpans(entry: FittedChip, theme: Theme): Span[] {
	const tone = entry.chip.tone;
	return chipSegments(entry.chip, entry.form, theme).map(segment =>
		span(segment.text, segment.style === "dim" ? "dim" : segment.style === "value" ? `${tone} strong` : tone));
}

/** A whole chip text node with its full accessible sentence; the layout only includes forms that fit. */
function nativeChip(entry: FittedChip, theme: Theme): UiNode {
	return h("text", {
		spans: chipSpans(entry, theme),
		wrap: "none",
		truncate: "end",
		shrink: 0,
		role: `omp.storm.live.${entry.chip.key}`,
		aria: entry.chip.aria,
	});
}

function nativeMetricsRow(fitted: readonly FittedChip[], theme: Theme): UiNode {
	const children: UiNode[] = [h("text", { spans: [span(leadOf(theme), "dim")], wrap: "none", shrink: 0 })];
	for (const entry of fitted) {
		if (children.length > 1) children.push(h("text", { spans: [span(sepOf(theme), "dim")], wrap: "none", shrink: 0 }));
		children.push(nativeChip(entry, theme));
	}
	return h("row", { align: "baseline", gap: "none", role: "omp.storm.live.metrics" }, ...children);
}

function lineSpans(facts: LiveMetricFacts, line: LiveLine, theme: Theme): Span[] {
	const phase = span(facts.phase.label, facts.phase.tone);
	const spans: Span[] = line.head === "lead" ? [span(leadOf(theme), "dim")] :
		line.head === "mark" ? [span(markFor(theme), "accent"), span(sepOf(theme), "dim"), phase] : [phase];
	line.chips.forEach((entry, at) => {
		if (at > 0 || line.head !== "lead") spans.push(span(sepOf(theme), "dim"));
		spans.push(...chipSpans(entry, theme));
	});
	return spans;
}

/** The compact rows as native text, with one overall accessible sentence. */
function nativeLines(facts: LiveMetricFacts, lines: readonly LiveLine[] | undefined, theme: Theme): UiNode {
	const shown: readonly LiveLine[] = lines ?? [{ head: "phase", chips: [] }];
	const header = shown[0]!.head === "mark" ? `${markFor(theme)}${sepOf(theme)}${facts.phase.label}` : facts.phase.label;
	const aria = facts.chips.length === 0 ? header : `${header}: ${facts.chips.map(chip => chip.aria).join(" · ")}`;
	const text = (line: LiveLine, labelled: boolean): UiNode => h("text", {
		spans: lineSpans(facts, line, theme),
		wrap: "none",
		truncate: "end",
		shrink: 0,
		...(labelled ? { role: "omp.storm.live", aria } : {}),
	});
	if (shown.length === 1) return text(shown[0]!, true);
	return h("col", { gap: "none", role: "omp.storm.live", aria }, ...shown.map(line => text(line, false)));
}

/**
 * One session's live widget. `show` installs it once per active run and then updates it in place; `clear` removes it.
 * `beginSession` invalidates an older session's asynchronous status refresh so a late `syncSession` cannot install a
 * widget for a run the user already switched away from.
 */
export class LiveStatus {
	readonly #now: () => number;
	readonly #laneView: (ctx: ExtensionContext) => boolean;
	readonly #stage: (ctx: ExtensionContext) => boolean;
	#ui: ExtensionContext["ui"] | undefined;
	#widget: LiveRunWidget | undefined;
	/** Whether the host holds a widget built from `#widget`, and in which drawing (terminal rows or native nodes). */
	#installed: "rows" | "native" | "stage" | undefined;
	#statusCleared = false;
	#epoch = 0;
	#closing: NodeJS.Timeout | undefined;
	#awaitPainter: LiveRunWidget | undefined;

	/**
	 * `laneView` is the lane view switch and `stage` whether the lane view draws the animal stage beside its graph;
	 * both are asked on every `show` and default to on here. The user's view choice (`/storm view`) decides them.
	 */
	constructor(options: { now?: () => number; laneView?: (ctx: ExtensionContext) => boolean; stage?: (ctx: ExtensionContext) => boolean } = {}) {
		this.#now = options.now ?? Date.now;
		this.#laneView = options.laneView ?? (() => true);
		this.#stage = options.stage ?? (() => true);
		prepareStagePainter();
	}

	/** The current session generation; `syncSession` checks it again after every await. */
	epoch(): number {
		return this.#epoch;
	}

	isCurrent(epoch: number): boolean {
		return this.#epoch === epoch;
	}

	/** A switch, fork, new session or shutdown: nothing from before it may draw after it. */
	beginSession(): number {
		this.#epoch++;
		this.clear();
		return this.#epoch;
	}

	/** Resolve graph aliases from the same timeline that assigned them. */
	laneTracks(runId: string): readonly LaneTrack[] | undefined {
		return this.#widget?.laneTracks(runId);
	}

	/**
	 * Shows `run` in the editor widget when this host can draw one. The phase is view-only evidence from the
	 * controller and defaults to `working`; so is `evidence.directorEditing` (the director's own path edit holds the
	 * tree now). Returns false for every other host, whose caller keeps the plain `setStatus` text. Updates reuse the
	 * one widget and only ask it to repaint.
	 */
	show(
		ctx: ExtensionContext,
		run: LiveRunRecord,
		phase: RunPhase = "working",
		integration?: CandidateProjection,
		evidence: { directorEditing?: boolean; readiness?: LaneReadinessView } = {},
	): boolean {
		if (!isLiveTui(ctx)) return false;
		this.#stopClosing();
		const ui = ctx.ui;
		if (this.#ui !== undefined && this.#ui !== ui) {
			// The host was replaced: stop the old widget without asking the new host to clear it.
			this.#widget?.stop();
			this.#widget = undefined;
			this.#installed = undefined;
			this.#statusCleared = false;
		}
		const now = this.#now();
		const laneView = this.#laneView(ctx);
		const stage = this.#stage(ctx);
		const fresh = this.#widget === undefined;
		const widget = (this.#widget ??= new LiveRunWidget(run, now, phase, {
			clock: this.#now,
			laneView,
			stage,
			settings: scopedSettings(),
			...(integration === undefined ? {} : { integration }),
			directorEditing: evidence.directorEditing === true,
			...(evidence.readiness === undefined ? {} : { readiness: evidence.readiness }),
			onDropped: () => {
				// The host removed or replaced the widget underneath us: the next `show` installs it again.
				this.#installed = undefined;
				this.#statusCleared = false;
			},
		}));
		if (!fresh) widget.update(run, now, phase, laneView, integration, evidence.directorEditing === true, evidence.readiness, stage);
		const drawing = drawingForHost();
		if (this.#installed !== drawing && !this.#install(ui, widget, drawing)) {
			if (fresh) {
				widget.stop();
				this.#widget = undefined;
			}
			return false;
		}
		this.#ui = ui;
		if (drawing === "rows" && process.stdout.isTTY === true && !stagePainterReady && this.#awaitPainter !== widget) {
			this.#awaitPainter = widget;
			void prepareStagePainter().then(ready => {
				if (this.#awaitPainter !== widget) return;
				this.#awaitPainter = undefined;
				if (ready && this.#widget === widget && this.#ui === ui && this.#installed === "rows" && drawingForHost() === "stage") {
					this.#install(ui, widget, "stage");
				}
			});
		}
		// The run's label moved into the widget: the status line must not keep a second live copy.
		if (!this.#statusCleared) {
			ui.setStatus("storm", undefined);
			this.#statusCleared = true;
		}
		return true;
	}

	/** Once the durable final record is known, finish the visual close without delaying runtime cleanup. */
	finish(ctx: ExtensionContext, record: LiveRunRecord, idle: () => void): void {
		this.#stopClosing();
		const delay = this.#ui === ctx.ui ? this.#widget?.finish(record, this.#now()) ?? 0 : 0;
		const settled = () => {
			this.clear();
			idle();
		};
		if (delay <= 0) return settled();
		this.#closing = setTimeout(settled, delay);
		this.#closing.unref?.();
	}

	/** Ordinary idle refreshes must not tear down the brief final picture. Session switches still use `clear`. */
	settleIdle(): boolean {
		if (this.#closing !== undefined) return false;
		this.clear();
		return true;
	}

	#stopClosing(): void {
		clearTimeout(this.#closing);
		this.#closing = undefined;
	}

	/** Removes the widget, stops its animation and forgets the session's host. Safe to call more than once. */
	clear(): void {
		this.#stopClosing();
		this.#awaitPainter = undefined;
		const widget = this.#widget;
		const ui = this.#ui;
		this.#widget = undefined;
		this.#ui = undefined;
		this.#installed = undefined;
		this.#statusCleared = false;
		// A stage picture on screen is deleted by one transparent frame under its key before the widget goes.
		const clearing = widget?.stop() === "clearing";
		if (ui === undefined) return;
		const remove = (): void => {
			try {
				ui.setWidget(LIVE_WIDGET_KEY, undefined);
			} catch {
				// The host is going away or no longer accepts widgets; the widget's timer is already stopped.
			}
		};
		if (!clearing) return remove();
		const removal = ++this.#removals;
		const timer = setTimeout(() => {
			if (this.#removals === removal && this.#widget === undefined) remove();
		}, STAGE_CLEAR_MS);
		timer.unref?.();
	}

	/** Bumped by every `clear`; a delayed removal only runs when nothing came after it. */
	#removals = 0;

	#install(ui: ExtensionContext["ui"], widget: LiveRunWidget, drawing: "rows" | "native" | "stage"): boolean {
		try {
			ui.setWidget(LIVE_WIDGET_KEY, (host, theme) => widget.attach(host, theme), { placement: "belowEditor" });
		} catch {
			// Without a widget the caller falls back to the plain status line.
			return false;
		}
		this.#installed = drawing;
		return true;
	}
}

/** What the host mounted: its handle, the theme it handed over, and the theme that was active then. */
interface Mount {
	readonly ui: ExtensionUiHost;
	readonly theme: Theme;
	readonly mountedActive: Theme;
}

/** The ANSI row of the status line in lane mode, shaped for one width and theme. */
interface StatusRow {
	columns: number;
	theme: Theme;
	row: string;
}

/**
 * The state of one run's live widget, and what it draws. Two terminal drawings share it: the lane view (status row,
 * trunk and lanes) and the single status line with its radar; a native host gets nodes and clocks the radar itself.
 *
 * The widget returns exactly the rows it draws, so nothing blank ever sits under the last lane. The count follows the
 * content (a replan adds or drops a lane), the cap (`laneHeight` of the terminal as it is now) and which drawing
 * applies (the single line when the switch is off or the window is narrow, short or ASCII). omp 19.2's dock keeps
 * itself at the bottom of the screen and follows such a change: the editor moves by the difference, and a shortfall of
 * transcript shows above the editor, never under this widget. The count changes only on those discrete events, never
 * while animating or typing.
 */
class LiveRunWidget {
	#mount: { mount: Mount; token: object } | undefined;
	#phase: RunPhase;
	/** Shaped on a controller update or a semantic wake, never per animation frame. */
	#facts: LiveMetricFacts;
	#record: LiveRunRecord;
	readonly #onDropped: (() => void) | undefined;
	readonly #clock: () => number;
	readonly #settings: Settings | undefined;
	readonly #offMotion: () => void;
	/** omp's motion switch (`tui.motion`, `display.shimmer`), kept current by its change notification. */
	#motion: boolean;
	#stopped = false;
	#timer: NodeJS.Timeout | undefined;
	#timerPeriod = 0;
	#semanticTimer: NodeJS.Timeout | undefined;
	#semanticAt: number | undefined;
	#columns = 0;
	#frame = 0;
	#layout: LineLayout | undefined;
	#status: StatusRow | undefined;
	#laneView: boolean;
	/** Whether the lane view draws the animal stage beside its graph where it fits. */
	#stage: boolean;
	#runId: string;
	#integration: CandidateProjection | undefined;
	#timeline = new LaneTimeline();
	#closedAt: number | undefined;
	/** Animation time: advances only while the timer runs, so a restart continues the motion instead of jumping. */
	#animTime = 0;
	#animAt: number | undefined;
	/** Bumped when the native tree has to be built again (a native host's nodes read it). */
	readonly #revision = signal(0);
	/** The stage's image stream (T1): one key per run. */
	#channel: StageImageChannel;
	/** A transparent frame still to hand to the host under an old key, with the cells its picture took. */
	#clearing: { source: StageImage; columns: number; rows: number } | undefined;
	/** The cells of the stage picture the terminal shows; undefined while it shows none. */
	#imageBox: { columns: number; rows: number } | undefined;
	/** Whether the paint in progress drew the stage picture. */
	#pictured = false;
	/** Size, look and timeline revision the channel's last picture was drawn from. */
	#encodedKey: string | undefined;
	#missingArt = false;
	#drawTier: StageDrawTier = "t2";
	/** The host's image rows measured 0 cells where the terminal's facts promised placeholder cells. */
	#zeroWidth = false;
	/** One paint asked for after the pace held back a picture of a changed record. */
	#trailing: NodeJS.Timeout | undefined;

	constructor(
		run: LiveRunRecord,
		now: number,
		phase: RunPhase,
		options: {
			onDropped?: () => void;
			clock?: () => number;
			laneView?: boolean;
			stage?: boolean;
			settings?: Settings | undefined;
			integration?: CandidateProjection;
			directorEditing?: boolean;
			readiness?: LaneReadinessView;
		} = {},
	) {
		this.#phase = phase;
		this.#integration = options.integration;
		this.#record = run;
		this.#onDropped = options.onDropped;
		this.#clock = options.clock ?? Date.now;
		this.#laneView = options.laneView ?? true;
		this.#stage = options.stage ?? true;
		this.#settings = options.settings;
		this.#runId = run.runId;
		this.#channel = new StageImageChannel(stageKey(run.runId));
		this.#timeline.observe(run, phase, now, options.integration, options.directorEditing === true, options.readiness);
		this.#facts = this.#metrics(now);
		this.#motion = motionEffectsEnabled(this.#settings);
		this.#offMotion = onMotionChange(this.#settings, () => this.#motionChanged());
	}

	/**
	 * The host mounts the widget: terminal hosts get rows, a native host gets nodes. The factory may run again if the
	 * host rebuilds its dock; the newest mount is the one that draws.
	 */
	attach(ui: ExtensionUiHost, theme: ExtensionTheme): ExtensionRender {
		if (this.#stopped) return { render: () => [] };
		const mount: Mount = { ui, theme, mountedActive: activeTheme() };
		const token = {};
		// A rebuilt dock mounts afresh: the old mount's timer must not outlive it (the next render starts a new one).
		this.#stopTimer();
		this.#mount = { mount, token };
		if (nativeRendering()) {
			const node = h("col", { gap: "none" }, () => this.#nativeNode(mount));
			node.onDispose(() => this.#detach(token));
			return node;
		}
		// A terminal that draws images gets a node: its role painter reaches the host's images. The node's own
		// `paint` is the same drawing without them, for a host that did not take the painter.
		if (drawingForHost() === "stage") {
			const node: StageNode = h("canvas", { role: STAGE_ROLE, paint: (width: number) => this.#render(token, mount, width) });
			node[STAGE_PAINT] = (width, images) => this.#paintRows(token, mount, width, images);
			node.onDispose(() => this.#detach(token));
			return node;
		}
		const rows: ExtensionRows = {
			render: width => this.#render(token, mount, width),
			dispose: () => this.#detach(token),
		};
		return rows;
	}

	/**
	 * What the lane view's role painter draws: the widget's rows with the host's images at hand. Reads the revision, so
	 * the widget's own repaint requests reach the node.
	 *
	 * A picture that leaves is taken down by the rule of `t1.ts`: the host gets the transparent frame under the same
	 * key in the very paint that no longer draws it, which makes it delete the old picture. A stopped widget draws that
	 * frame's rows (it has nothing else to draw); a hidden stage and a changed run discard them and draw on.
	 */
	#paintRows(token: object, mount: Mount, width: number, images: PaintImages | undefined): readonly string[] {
		this.#revision();
		const clearing = this.#clearing;
		if (clearing !== undefined && images !== undefined) {
			this.#clearing = undefined;
			const cleared = images.rows(clearing.source, { maxColumns: clearing.columns, maxRows: clearing.rows, fallback: "" }).rows;
			if (this.#stopped) return cleared;
		}
		this.#pictured = false;
		const rows = this.#render(token, mount, width, images);
		if (!this.#pictured && images !== undefined && this.#mount?.token === token) {
			// The stage hid (the view switch, the terminal's size, the tier): only kitty keeps a picture that text does
			// not overwrite, so only there is the frame handed over.
			const gone = this.#takeDown();
			if (gone !== undefined && stageTerminal()?.images === "kitty") images.rows(gone.source, { maxColumns: gone.columns, maxRows: gone.rows, fallback: "" });
		}
		return rows;
	}

	/** The transparent frame for the picture on screen, with its cells; the channel then shows nothing. Undefined when no picture is up. */
	#takeDown(): { source: StageImage; columns: number; rows: number } | undefined {
		const box = this.#imageBox;
		if (box === undefined) return undefined;
		this.#imageBox = undefined;
		this.#encodedKey = undefined;
		return { source: this.#channel.clear(), ...box };
	}

	/** The host dropped a mount. Only the current one counts: an older one was replaced by a rebuild. */
	#detach(token: object): void {
		if (this.#mount?.token !== token) return;
		this.#mount = undefined;
		this.#stopTimer();
		this.#stopSemantic();
		this.#stopTrailing();
		if (!this.#stopped) this.#onDropped?.();
	}

	/**
	 * Stopped for good: the run ended, the session switched or the host was replaced. Idempotent. Returns "clearing"
	 * when a stage picture is on screen: the node paints its transparent frame once more, so the caller removes the
	 * widget a moment later.
	 */
	stop(): "clearing" | undefined {
		if (this.#stopped) return undefined;
		const clearing = this.#takeDown();
		const ui = this.#mount?.mount.ui;
		this.#stopped = true;
		this.#mount = undefined;
		drawnRows.delete(this);
		this.#stopTimer();
		this.#stopSemantic();
		this.#stopTrailing();
		this.#offMotion();
		this.#invalidate();
		if (clearing === undefined) return undefined;
		this.#clearing = clearing;
		this.#revision.set(this.#revision.peek() + 1);
		ui?.requestRender();
		return "clearing";
	}

	/**
	 * The controller's live record, phase or the view choice (lane view, stage) changed: repaint, but keep the one
	 * widget. The timeline sees every update, even one that changes no chip, because lanes move without them.
	 */
	update(
		run: LiveRunRecord,
		now: number,
		phase: RunPhase,
		laneView: boolean = this.#laneView,
		integration?: CandidateProjection,
		directorEditing = false,
		readiness?: LaneReadinessView,
		stage: boolean = this.#stage,
	): void {
		if (this.#stopped) return;
		if (run.runId !== this.#runId) {
			// One timeline belongs to one run.
			this.#runId = run.runId;
			this.#integration = undefined;
			this.#timeline = new LaneTimeline();
			this.#closedAt = undefined;
			// The last run's picture goes with a transparent frame under its key; the new run draws under its own.
			this.#clearing = this.#takeDown() ?? this.#clearing;
			this.#channel = new StageImageChannel(stageKey(run.runId));
			this.#encodedKey = undefined;
			this.#missingArt = false;
			this.#drawTier = "t2";
		}
		this.#integration = integration;
		this.#record = run;
		this.#timeline.observe(run, phase, now, this.#integration, directorEditing, readiness);
		const switched = laneView !== this.#laneView || stage !== this.#stage;
		this.#laneView = laneView;
		this.#stage = stage;
		const facts = this.#metrics(now, phase);
		const unchanged = this.#phase === phase && this.#facts.key === facts.key;
		this.#scheduleSemantic();
		if (unchanged && !switched && !this.#laneShown()) return;
		if (this.#phase !== phase) this.#frame = 0;
		this.#facts = facts;
		this.#phase = phase;
		this.#invalidate();
		this.#syncTimer();
		this.#requestRender();
	}

	finish(record: LiveRunRecord, now: number): number {
		if (record.runId !== this.#runId || this.#stopped || !this.#motion || !this.#laneShown()) return 0;
		this.#closedAt = this.#timeline.snapshot(now).now;
		this.update(record, now, "stopping");
		const snapshot = this.#snapshot(now);
		const terminal = stageTerminal();
		const mount = this.#mount?.mount;
		if (mount === undefined) return 0;
		const colour = terminal?.truecolor === true && depthOf(this.#themeOf(mount)) === "truecolor" ? "truecolor" : "256";
		const parts = laneViewParts(snapshot, this.#columns, this.#animTime, {
			maxRows: laneHeight(this.#terminalRows(mount.ui) ?? LANE_MIN_ROWS) - 1,
			motion: true,
			colour,
			dark: isDark(this.#themeOf(mount)),
			stage: this.#stage,
		}, this.#drawTier);
		if (parts === undefined) return 0;
		const until = stagePlan(snapshot).closeout?.until ?? 0;
		return Math.max(0, Math.min(STAGE_CLOSE_LIMIT_MS, until - snapshot.now));
	}

	laneTracks(runId: string): readonly LaneTrack[] | undefined {
		return runId === this.#runId ? this.#timeline.tracks : undefined;
	}

	#snapshot(now: number): LaneSnapshot {
		const snapshot = this.#timeline.snapshot(now);
		if (this.#phase !== "stopping" || snapshot.closedAt !== undefined) return snapshot;
		return this.#closedAt === undefined ? { ...snapshot, closingPending: true } : { ...snapshot, closedAt: this.#closedAt };
	}

	#metrics(now: number, phase = this.#phase): LiveMetricFacts {
		const lanes = this.#timeline.tracks;
		const lookup: LiveLookup | undefined = lanes.some(lane => lane.agent !== undefined) ? "hub" : lanes.length > 0 ? "agents" : undefined;
		const facts = liveMetricFacts(this.#record, phase, now, {
			...(this.#integration === undefined ? {} : { integration: this.#integration }),
			...(lookup === undefined ? {} : { lookup }),
		});
		// A waiting run, or a gate end still waiting on its workers, says so in the phase's place; the key carries it,
		// so the wait itself repaints.
		const look = waitingLook(this.#record, phase) ?? settlingLook(this.#record, phase);
		return look === undefined ? facts : { ...facts, phase: look, key: `${facts.key}|${look.label}|${look.tone}` };
	}

	/** Wake when a lane goes quiet or at the next eyelid edge, without a repeating frame timer for a resting stage. */
	#scheduleSemantic(): void {
		if (this.#mount === undefined || this.#columns === 0 || this.#record.status !== "running") return this.#stopSemantic();
		const now = this.#clock();
		const quiet = this.#laneView && this.#timeline.nextQuietAt > now ? this.#timeline.nextQuietAt : Infinity;
		const blink = this.#idleBlinkAt(now);
		const at = Math.min(quiet, blink);
		if (this.#semanticAt === at) return;
		this.#stopSemantic();
		if (!Number.isFinite(at)) return;
		this.#semanticAt = at;
		this.#semanticTimer = setTimeout(() => {
			this.#semanticAt = undefined;
			this.#semanticTimer = undefined;
			const revision = this.#timeline.revision;
			const now = this.#clock();
			this.#timeline.advanceQuiet(now);
			const facts = this.#metrics(now);
			if (facts.key !== this.#facts.key || revision !== this.#timeline.revision) {
				this.#facts = facts;
				this.#invalidate();
				this.#requestRender();
			} else if (now >= blink && this.#motion && this.#timer === undefined && this.#laneShown()) {
				this.#requestRender();
			}
			this.#scheduleSemantic();
		}, at - now);
		this.#semanticTimer.unref?.();
	}

	#idleBlinkAt(now: number): number {
		if (!this.#motion || this.#timer !== undefined || this.#mount === undefined || !this.#laneShown()) return Infinity;
		const rows = this.#terminalRows(this.#mount.mount.ui) ?? LANE_MIN_ROWS;
		const delay = laneViewBlinkDelay(this.#snapshot(now), this.#columns, laneHeight(rows) - 1, this.#drawTier, this.#stage);
		return delay === undefined ? Infinity : now + delay;
	}

	#stopSemantic(): void {
		clearTimeout(this.#semanticTimer);
		this.#semanticTimer = undefined;
		this.#semanticAt = undefined;
	}

	/** The theme to draw with: the one the host handed over, unless the user switched themes since. */
	#themeOf(mount: Mount): Theme {
		const active = activeTheme();
		return active === mount.mountedActive ? mount.theme : active;
	}

	/** The terminal's height as the host reports it; undefined when it cannot say. */
	#terminalRows(ui: ExtensionUiHost): number | undefined {
		const rows = ui.size().rows;
		return Number.isFinite(rows) && rows > 0 ? rows : undefined;
	}

	/** Whether the lane view is what this widget draws at the width it was last given. */
	#laneShown(): boolean {
		const current = this.#mount;
		if (current === undefined || this.#columns === 0) return false;
		return this.#laneEligible(this.#columns, this.#themeOf(current.mount), this.#terminalRows(current.mount.ui));
	}

	/** The lane view's conditions: terminal drawing, room in both directions, a glyph preset with Braille, switch on. */
	#laneEligible(columns: number, theme: Theme, rows: number | undefined): boolean {
		if (plainTerminal() || depthOf(theme) === "16" || stageTerminal()?.colors === 16) return false;
		if (!this.#laneView || nativeRendering()) return false;
		if (columns < LANE_MIN_COLUMNS || isAscii(theme)) return false;
		return rows !== undefined && rows >= LANE_MIN_ROWS;
	}

	#render(token: object, mount: Mount, width: number, images?: PaintImages): readonly string[] {
		if (this.#stopped || this.#mount?.token !== token) return [];
		const columns = Math.max(0, Math.floor(width));
		this.#columns = columns;
		if (columns === 0) this.#stopSemantic();
		else if (this.#semanticTimer === undefined) this.#scheduleSemantic();
		const theme = this.#themeOf(mount);
		const terminalRows = this.#terminalRows(mount.ui);
		const lane = columns > 0 && this.#laneEligible(columns, theme, terminalRows);
		// A wait with no turn of the run open folds to one compact row; the timeline stays for the next turn.
		const collapsed = waitingOf(this.#record, this.#phase);
		const rows = lane && !collapsed ? this.#laneRows(columns, theme, laneHeight(terminalRows ?? LANE_MIN_ROWS), images) : this.#singleRows(columns, theme);
		drawnRows.set(this, rows.length);
		if (plainTerminal()) return rows.map(row => row.replace(/\x1b\[[0-9;]*m/g, ""));
		const terminal = stageTerminal();
		if (terminal?.colors === 16 && depthOf(theme) !== "16") {
			return rows.map(row => row.replace(/\x1b\[(?:38|48);(?:2;\d+;\d+;\d+|5;\d+)m/g, ""));
		}
		if (terminal?.truecolor === false && depthOf(theme) === "truecolor") {
			return rows.map(row => row.replace(/\x1b\[(?:38|48);2;\d+;\d+;\d+m/g, ""));
		}
		return rows;
	}

	#singleRows(columns: number, theme: Theme): readonly string[] {
		this.#syncTimer();
		if (columns === 0) return [];
		if (waitingOf(this.#record, this.#phase)) return [this.#statusRow(columns, theme)];
		return this.#lineRows(columns, theme);
	}

	/** The status row, then the trunk and the lanes: as many rows as the picture needs, at most `height`. */
	#laneRows(columns: number, theme: Theme, height: number, images?: PaintImages): readonly string[] {
		const now = this.#clock();
		const snapshot = this.#snapshot(now);
		this.#syncTimer(snapshot);
		if (this.#timer !== undefined) {
			if (this.#animAt !== undefined) this.#animTime += Math.min(LANE_MAX_STEP_MS, Math.max(0, now - this.#animAt));
			this.#animAt = now;
		}
		const terminal = stageTerminal();
		const options: LaneFrameOptions = {
			motion: this.#motion,
			maxRows: height - 1,
			colour: terminal?.truecolor === true && depthOf(theme) === "truecolor" ? "truecolor" : "256",
			dark: isDark(theme),
			...(terminal?.quadrants === true ? { cells: "quadrant" as const } : {}),
			stage: this.#stage,
		};
		const status = this.#statusRow(columns, theme);
		const tier = this.#stageTier(terminal, theme, images);
		const image = tier === "t1" && images !== undefined ? this.#imageRows(snapshot, columns, options, images, now, terminal) : undefined;
		this.#drawTier = image !== undefined ? "t1" : tier === "t3" ? "t3" : "t2";
		if (this.#timer === undefined) this.#scheduleSemantic();
		if (image !== undefined) return [status, ...image];
		return [status, ...laneViewFrame(snapshot, columns, this.#animTime, options, this.#drawTier === "t3" ? "t3" : "t2")];
	}

	/** The tier the stage draws in now: the terminal's (`selectStageTier`), never T1 without the host's images or past the budget. */
	#stageTier(terminal: StageTerminal | undefined, theme: Theme, images: PaintImages | undefined): StageDrawTier {
		if (terminal === undefined) return "t3";
		const tier = selectStageTier({ ...terminal, truecolor: terminal.truecolor && depthOf(theme) === "truecolor" }, this.#motion);
		// Inline images use 1:2 logical cells. In a substantially different cell, the host's aspect-preserving fit
		// leaves a narrow/short tile in a still-reserved box; use text cells instead of a partial picture.
		const aspect = terminal.cell === undefined ? 0.5 : terminal.cell.w / terminal.cell.h;
		if (tier === "t1" && (aspect < 0.4 || aspect > 0.625)) return "t2";
		return tier === "t1" && (images === undefined || this.#channel.demoted || this.#missingArt) ? "t2" : tier;
	}

	/**
	 * The picture rows (placements step the cursor over the picture) with the graph beside them, then the graph rows
	 * below the picture behind a blank stage column. Without an image the caller draws T2: the host's fallback text is
	 * empty, never a caption over the stage.
	 *
	 * Image rows that measure 0 cells (direct placements, iTerm2, SIXEL: everything but kitty's placeholder cells) are
	 * laid out one column short of the terminal: the host ends such a row with an erase that clears the cell the cursor
	 * rests on, and that cell must be a spare one (`joinStageRows`).
	 *
	 * The picture is never stale: a still one (motion off) is encoded again exactly when its size, look or the record
	 * (the timeline's revision) changed; a moving one whose frame the pace held back while one of them changed gets one
	 * trailing paint.
	 */
	#imageRows(
		snapshot: LaneSnapshot,
		columns: number,
		options: LaneFrameOptions,
		images: PaintImages,
		now: number,
		terminal: StageTerminal | undefined,
	): readonly string[] | undefined {
		const placeholders = terminal?.images === "kitty" && terminal.placeholders && !this.#zeroWidth;
		const parts = laneViewParts(snapshot, placeholders ? columns : columns - 1, this.#animTime, options);
		if (parts === undefined) return undefined;
		const pictureRows = parts.rows;
		const want = `${parts.stageCols}x${pictureRows}|${options.dark}|${this.#timeline.revision}|${snapshot.closedAt ?? ""}`;
		const encoded = this.#channel.frames;
		const source = this.#channel.frame(now, laneTickMs(), () => {
			const picture = stagePicture(snapshot, parts.stageCols, pictureRows, this.#animTime, options, "t1");
			if (!picture.artAvailable) {
				this.#missingArt = true;
				return undefined;
			}
			return { w: picture.w, h: picture.h, rgb: picture.rgb, dark: options.dark, laneColours: stageLaneColours(snapshot, options.dark) };
		}, options.motion ? undefined : want);
		if (source === undefined) return undefined;
		if (this.#channel.frames !== encoded) this.#encodedKey = want;
		else if (want !== this.#encodedKey) this.#trailingPaint();
		const got = images.rows(source, { maxColumns: parts.stageCols, maxRows: pictureRows, fallback: "" });
		// Pending formats remain subscribed through the painter: show text cells until the host has a picture.
		if (got.state !== "image") return undefined;
		const first = got.rows[0];
		if (placeholders && first !== undefined && visibleWidth(first) === 0) {
			// The host places directly after all: lay the view out again with the spare column, from now on.
			this.#zeroWidth = true;
			return this.#imageRows(snapshot, columns, options, images, now, terminal);
		}
		this.#pictured = true;
		this.#imageBox = { columns: parts.stageCols, rows: pictureRows };
		return joinStageRows(got, parts.stageCols, pictureRows, parts.graph, parts.graphCols, visibleWidth, this.#channel.frames % 2 === 1);
	}

	/** Asks once for a paint after the picture's interval, so a record change the pace held back is drawn. */
	#trailingPaint(): void {
		if (this.#trailing !== undefined) return;
		const trailing = setTimeout(() => {
			if (this.#trailing !== trailing) return;
			this.#trailing = undefined;
			this.#requestRender();
		}, laneTickMs() * this.#channel.stretch);
		trailing.unref?.();
		this.#trailing = trailing;
	}

	#stopTrailing(): void {
		if (this.#trailing === undefined) return;
		clearTimeout(this.#trailing);
		this.#trailing = undefined;
	}

	/** Row zero: the same prioritised actions and facts as the compact line, on one row. */
	#statusRow(columns: number, theme: Theme): string {
		const cached = this.#status;
		if (cached?.columns === columns && cached.theme === theme) return cached.row;
		const row = ansiLines(this.#facts, compactLines(this.#facts, columns, theme, 1), columns, theme)[0] ?? "";
		this.#status = { columns, theme, row };
		return row;
	}

	/** The single line carries only the run's phase and facts, not a cast caption. */
	#lineRows(columns: number, theme: Theme): readonly string[] {
		const layout = this.#lineLayout(columns, theme);
		if (!layout.radar || !this.#ticking()) return layout.still;
		return (layout.frames[this.#frame] ??= [
			`${layout.prefix}${radarFrame(this.#phase, this.#frame, theme, layout.track)}${theme.fg("dim", "]")}`,
			...(layout.metrics === undefined ? [] : [layout.metrics]),
		]);
	}

	#lineLayout(columns: number, theme: Theme): LineLayout {
		const kept = this.#layout;
		if (kept?.columns === columns && kept.theme === theme && kept.plain === plainTerminal()) return kept;
		return (this.#layout = this.#buildLayout(columns, theme));
	}

	#buildLayout(columns: number, theme: Theme): LineLayout {
		const facts = this.#facts;
		const plain = plainTerminal();
		const plan = liveLayout(facts, columns, theme, !plain);
		if (plan.kind === "lines") {
			const still = ansiLines(facts, plan.lines, columns, theme);
			return { columns, theme, plain, radar: false, prefix: "", track: "", metrics: undefined, still, frames: [] };
		}
		const track = isAscii(theme) ? RADAR_ASCII[this.#phase] : RADAR[this.#phase];
		const header = `${strong(theme, theme.fg("accent", markFor(theme)))}${theme.fg("dim", sepOf(theme))}${theme.fg(facts.phase.tone, facts.phase.label)}`;
		const headerWidth = visibleWidth(markFor(theme)) + visibleWidth(sepOf(theme)) + visibleWidth(facts.phase.label);
		const gap = Math.max(1, columns - headerWidth - visibleWidth(track) - 2);
		const prefix = `${header}${" ".repeat(gap)}${theme.fg("dim", "[")}`;
		const metrics = plan.metrics.length === 0 ? undefined : ansiLine(facts, { head: "lead", chips: plan.metrics }, theme);
		const still = [`${prefix}${theme.fg(facts.phase.tone, track)}${theme.fg("dim", "]")}`, ...(metrics === undefined ? [] : [metrics])];
		return { columns, theme, plain, radar: true, prefix, track, metrics, still, frames: [] };
	}

	/**
	 * What a native host draws: the terminal's layout (`liveLayout`), the phase with the radar and a row of chips from 52
	 * columns, the compact rows otherwise. The radar is a `shimmer` the host clocks itself (it honours the host's reduced
	 * motion), so no Storm timer runs. Reads the revision, the theme and the terminal width, so it is built again when
	 * any of them changes.
	 */
	#nativeNode(mount: Mount): JSXNode {
		this.#revision();
		const theme = this.#themeOf(mount);
		const columns = Math.max(0, Math.floor(mount.ui.size().columns));
		this.#columns = columns;
		if (this.#semanticTimer === undefined) this.#scheduleSemantic();
		const layout = liveLayout(this.#facts, columns, theme, true);
		if (layout.kind === "lines") return nativeLines(this.#facts, layout.lines, theme);
		const track = isAscii(theme) ? RADAR_ASCII[this.#phase] : RADAR[this.#phase];
		const tone = this.#facts.phase.tone;
		const header = h("text", {
			spans: [span(markFor(theme), "accent"), span(sepOf(theme), "dim"), span(this.#facts.phase.label, tone)],
			wrap: "none",
			truncate: "end",
			shrink: 0,
		});
		const field = this.#animated()
			? h("shimmer", { text: track, palette: RADAR_PALETTES[this.#phase as keyof typeof RADAR_PALETTES] })
			: h("text", { spans: [span(track, tone)], wrap: "none", shrink: 0 });
		return h(
			"col",
			{ gap: "none" },
			h(
				"row",
				{ align: "baseline", gap: "none" },
				header,
				h("text", { spans: [span(" ")], wrap: "none", grow: 1, min: { w: "0ch" } }),
				h("text", { spans: [span("[", "dim")], shrink: 0 }),
				field,
				h("text", { spans: [span("]", "dim")], shrink: 0 }),
			),
			...(layout.metrics.length === 0 ? [] : [nativeMetricsRow(layout.metrics, theme)]),
		);
	}

	#animated(): boolean {
		return this.#motion && !waitingOf(this.#record, this.#phase) && RUN_APPEARANCE[this.#phase].motion;
	}

	/** The terminal radar moves: an animated phase, and the layout at this width draws the radar row. */
	#ticking(): boolean {
		const current = this.#mount;
		if (current === undefined || plainTerminal() || nativeRendering() || this.#columns < RADAR_COLUMNS || !this.#animated()) return false;
		return this.#lineLayout(this.#columns, this.#themeOf(current.mount)).radar;
	}

	/**
	 * The period of the one repaint timer, or undefined when nothing moves. The lane view follows its picture's
	 * liveliness: full pace, a slow pulse, or none; the radar follows its phase.
	 */
	#period(snapshot?: LaneSnapshot): number | undefined {
		if (this.#stopped || this.#mount === undefined || this.#columns === 0) return undefined;
		// A folded wait draws nothing that moves: no picture, no radar, no timer.
		if (waitingOf(this.#record, this.#phase)) return undefined;
		if (this.#laneShown()) {
			if (!this.#motion) return undefined;
			const terminalRows = this.#terminalRows(this.#mount.mount.ui);
			const liveliness = laneViewLiveliness(
				snapshot ?? this.#snapshot(this.#clock()), this.#columns, laneHeight(terminalRows ?? LANE_MIN_ROWS) - 1, this.#drawTier, this.#stage,
			);
			return liveliness === "still" ? undefined : liveliness === "slow" ? LANE_SLOW_TICK_MS : laneTickMs();
		}
		return this.#ticking() ? RADAR_TICK_MS : undefined;
	}

	/** One repaint timer, only while something on screen moves. */
	#syncTimer(snapshot?: LaneSnapshot): void {
		const period = this.#period(snapshot);
		if (period === undefined) {
			this.#stopTimer();
			return;
		}
		if (this.#timer !== undefined && this.#timerPeriod === period) return;
		if (this.#timer !== undefined) clearInterval(this.#timer);
		const timer = setInterval(() => {
			if (this.#timer !== timer) return;
			// In lane mode the render decides the pace (and whether to stop) from the frame's own snapshot.
			if (this.#laneShown()) {
				this.#requestRender();
				return;
			}
			if (this.#period() === undefined) {
				this.#stopTimer();
			} else {
				const length = RADAR[this.#phase].length;
				const cycle = this.#phase === "verifying" ? 2 * (length - 1) : length;
				this.#frame = (this.#frame + 1) % cycle;
			}
			this.#requestRender();
		}, period);
		timer.unref?.();
		this.#timer = timer;
		this.#timerPeriod = period;
	}

	#stopTimer(): void {
		if (this.#timer === undefined) return;
		clearInterval(this.#timer);
		this.#timer = undefined;
		// The next restart continues from the animation time reached, not from the wall clock.
		this.#animAt = undefined;
	}

	/** `tui.motion` or `display.shimmer` changed: the picture, the timer and a native radar follow at once. */
	#motionChanged(): void {
		if (this.#stopped) return;
		this.#motion = motionEffectsEnabled(this.#settings);
		this.#invalidate();
		this.#syncTimer();
		this.#requestRender();
	}

	#requestRender(): void {
		if (this.#stopped) return;
		this.#revision.set(this.#revision.peek() + 1);
		this.#mount?.mount.ui.requestRender();
	}

	#invalidate(): void {
		this.#layout = undefined;
		this.#status = undefined;
	}
}
