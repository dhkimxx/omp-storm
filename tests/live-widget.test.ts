/**
 * Live widget: the single status line with its radar (layout, metric chips, animation isolation, native and plain
 * terminal motion preferences) and the lane view above it (rows, height, timer, switch).
 *
 * The host is a plain `{ requestRender, size, suspend }` plus omp's real dark theme, as the dock hands them to a widget
 * factory; the widget's rows are read by calling `render` on what the factory returned. `mountWidget` (the real test
 * terminal) covers the last describe. Native (Tern) drawing is read off the node tree the factory returns.
 *
 * `describe("the live run widget")` tests the single line on purpose: its `LiveStatus` has the lane view switched
 * off, so a tall terminal in the test host cannot turn it into the lane view by accident. The lane view has its own
 * `describe` below.
 */
import { afterEach, describe, expect, spyOn, test, vi } from "bun:test";
import type { ExtensionContext, ExtensionRender, ExtensionUiFactory } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { isUiNode, setNativeRenderingForTest, type UiNode } from "@oh-my-pi/pi-tui";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { signal } from "../src/tui/kit.ts";
import { RUN_APPEARANCE, STORM_MARK, type RunPhase } from "../src/view/appearance.ts";
import * as frameModule from "../src/view/lane/frame.ts";
import { LANE_MIN_ROWS, laneHeight, LIVE_WIDGET_KEY, LiveStatus, liveWidgetRows } from "../src/view/live.ts";
import { LANE_HUB_HINT, liveMetricFacts } from "../src/view/live-metrics.ts";
import { NO_DECLARED_RESULTS } from "../src/runtime/result-facts.ts";
import type { LiveRunRecord, RunRecord, RunResult } from "../src/types.ts";
import { agentEntry, runRecord, spawnRecord } from "./fixtures.ts";
import { extensionTheme, mountWidget } from "./tui-host.ts";

const NOW = Date.parse("2026-11-20T09:03:00Z");
const RUN: RunRecord = runRecord({
	runId: "run-live",
	status: "running",
	startedAt: "2026-11-20T09:00:00.000Z",
	turns: 0,
	maxRounds: 4,
	costUsd: 0.12,
	budget: { perRunUsd: 5, onExceed: "block-spawns" },
	agents: [agentEntry({ id: "Impl", state: "running" }), agentEntry({ id: "Rev", state: "idle" })],
});
const ASCII_MARK = "~ STORM";
const WARN_BUDGET = { perRunUsd: 5, warnAtUsd: 4, onExceed: "block-spawns" as const };
/** Spend at its approved warning line, and nothing else to act on. */
const WARNED: RunRecord = { ...RUN, costUsd: 4, budget: WARN_BUDGET };
const WARN_METRICS = "› 💲 $4.00/$5.00 예산 경고 · /storm status";
const ASCII_WARN_METRICS = "> $4.00/$5.00 예산 경고 - /storm status";
/**
 * Four alerts at once and no lane to reach: a blocked declared result, a worker Storm stopped, a refused placement and
 * spend over its hard limit. The routine round, worker and elapsed counts of `RUN` are still there, undrawn.
 */
const ALERT: RunRecord = {
	...RUN,
	costUsd: 5.5,
	budget: WARN_BUDGET,
	results: [{ id: "docs", lane: "docs", state: "pending", remedy: "blocked" }],
	spawns: [
		spawnRecord({ spawnKey: "Impl", lane: "api", stop: { attempt: "a1", reason: "pooled-thread", at: NOW } }),
		spawnRecord({ spawnKey: "Late", lane: "docs", outcome: "blocked" }),
	],
};

/** What the factory returned: a rows object in a terminal host, a node tree in a native one. */
type Widget = { render(width: number): readonly string[]; dispose?(): void };

interface WidgetHost {
	ctx: ExtensionContext;
	/** The terminal the widget asks for its size; assign `rows` or `columns` to resize the window under a mounted widget. */
	terminal: { rows: number; columns: number };
	installs: Array<{ key: string; placement: string | undefined }>;
	statuses: Array<string | undefined>;
	/** The rows object each installed widget factory returned (a node tree in native hosts: see `nativeRoot`). */
	widgets: Map<string, Widget>;
	/** The node tree a native host got for the widget in the slot. */
	nodes: Map<string, UiNode>;
	/** How many times the widget asked the host to draw it again. */
	requestCount(): number;
}

/** The parts of a host the widget touches: status writes, one widget slot, render requests, terminal size. */
function widgetHost(rows = 40): WidgetHost {
	const statuses: Array<string | undefined> = [];
	const installs: Array<{ key: string; placement: string | undefined }> = [];
	const widgets = new Map<string, Widget>();
	const nodes = new Map<string, UiNode>();
	let requests = 0;
	const size = signal({ columns: 120, rows });
	const terminal = {
		get rows(): number {
			return size.peek().rows;
		},
		set rows(value: number) {
			size.set({ ...size.peek(), rows: value });
		},
		get columns(): number {
			return size.peek().columns;
		},
		set columns(value: number) {
			size.set({ ...size.peek(), columns: value });
		},
	};
	const uiHost = {
		requestRender() {
			requests++;
		},
		size: () => size(),
		suspend: <R>(run: () => Promise<R>): Promise<R> => run(),
	};
	const ui = {
		setStatus(_key: string, text: string | undefined) {
			statuses.push(text);
		},
		setWidget(key: string, content: unknown, options?: { placement?: string }) {
			if (content === undefined) {
				widgets.get(key)?.dispose?.();
				nodes.get(key)?.dispose();
				widgets.delete(key);
				nodes.delete(key);
				return;
			}
			if (Array.isArray(content)) return;
			const built: ExtensionRender = (content as ExtensionUiFactory)(uiHost, extensionTheme(currentTheme()));
			if (isUiNode(built)) nodes.set(key, built);
			else widgets.set(key, built as Widget);
			installs.push({ key, placement: options?.placement });
		},
	};
	return {
		ctx: { mode: "tui", hasUI: true, agent: { kind: "main", id: "main", name: "main" }, ui } as unknown as ExtensionContext,
		terminal,
		installs,
		statuses,
		widgets,
		nodes,
		requestCount: () => requests,
	};
}

function plain(rows: readonly string[]): string[] {
	return rows.map(row => Bun.stripANSI(row));
}

/** A node's props, as the host paints them (text, spans, palette, role, aria…). */
interface NodeView {
	kind: string;
	text: string | undefined;
	spans: readonly { t: string; s?: string }[];
	aria: string | undefined;
	role: string | undefined;
	palette: Record<string, string> | undefined;
	kids: NodeView[];
}

function view(node: UiNode): NodeView {
	const props = node.props() as {
		text?: string;
		spans?: readonly { t: string; s?: string }[];
		aria?: string;
		role?: string;
		palette?: Record<string, string>;
	};
	return {
		kind: node.kind,
		text: props.text,
		spans: props.spans ?? [],
		aria: props.aria,
		role: props.role,
		palette: props.palette,
		kids: node.children().map(view),
	};
}

function nodeText(node: NodeView): string {
	return node.text ?? node.spans.map(part => part.t).join("");
}

function flatText(node: NodeView): string {
	const own = nodeText(node);
	if (own.length > 0) return own;
	return node.kids.map(flatText).join("");
}

function styles(node: NodeView): string[] {
	return node.spans.map(part => part.s ?? "");
}

function metricChips(row: NodeView): NodeView[] {
	return row.kids.filter(node => node.role?.startsWith("omp.storm.live.") === true);
}

/** The chip nodes of a wide native drawing: its metrics row, when it has one. */
function nativeChips(drawn: NodeView): NodeView[] {
	const metrics = drawn.kids[1];
	return metrics === undefined ? [] : metricChips(metrics);
}

/**
 * The widget a native host draws for `host`, at `columns`: the tree under the slot's root. A wide host has a header
 * row (label, spacer, "[", field, "]") and a metrics row; a narrow one a single compact text node.
 */
function nativeDrawn(host: WidgetHost, columns = 100): NodeView {
	host.terminal.columns = columns;
	const root = host.nodes.get(LIVE_WIDGET_KEY);
	if (root === undefined) throw new Error("no native widget installed");
	const drawn = view(root).kids[0];
	if (drawn === undefined) throw new Error("the native widget drew nothing");
	return drawn;
}

/** A native (Tern) host showing `run`, the way the factory is mounted there; `show` runs inside `scope` when given. */
function nativeShow(run: RunRecord, phase: RunPhase = "working", scope?: Settings): { host: WidgetHost; live: LiveStatus } {
	setNativeRenderingForTest(true);
	const host = widgetHost();
	const live = liveForTest();
	if (scope === undefined) live.show(host.ctx, run, phase);
	else withActiveSettings(scope, () => live.show(host.ctx, run, phase));
	return { host, live };
}

const liveHeader = (phase: RunPhase): string => `${STORM_MARK} · ${RUN_APPEARANCE[phase].label}`;
const radar = /\[[⠁-⣿]{18}\]$/;

const activeWidgets: LiveStatus[] = [];
const realLaneViewFrame = frameModule.laneViewFrame;
const SSH_VARIABLES = ["SSH_CONNECTION", "SSH_TTY"] as const;
const savedEnv = new Map<string, string | undefined>([...SSH_VARIABLES, "NO_COLOR", "TERM"].map(name => [name, process.env[name]]));
const defaultTheme = currentTheme();

function restoreEnv(): void {
	for (const [name, value] of savedEnv) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
}

/** Makes the ASCII symbol preset the active theme, as `/settings` does; the mounted widget must follow it. */
function useAscii(): void {
	setCurrentTheme(loadThemeSync("dark", { symbolPreset: "ascii" }));
}

function useDefaultTheme(): void {
	setCurrentTheme(defaultTheme as ReturnType<typeof loadThemeSync>);
}

/** The single status line: the lane view is switched off, whatever the terminal's size. */
function liveForTest(): LiveStatus {
	const live = new LiveStatus({ now: () => NOW, laneView: () => false });
	activeWidgets.push(live);
	return live;
}

/** One microtask turn after omp's settings listener fired (it coalesces a burst into one). */
const settled = async (): Promise<void> => {
	await Promise.resolve();
	await Promise.resolve();
};

/** The session's settings with `tui.motion` / `display.shimmer`; `run` shows the run inside their scope, as a handler does. */
function inMotion<T>(overrides: Record<string, unknown>, run: (settings: Settings) => T): T {
	const settings = Settings.isolated(overrides);
	return withActiveSettings(settings, () => run(settings));
}

const setSetting = (settings: Settings, id: string, value: string): void => lookup(id)!.override(settings, value);

afterEach(() => {
	for (const live of activeWidgets.splice(0)) live.clear();
	restoreEnv();
	vi.useRealTimers();
	setNativeRenderingForTest(false);
	useDefaultTheme();
});

describe("the live run widget", () => {
	test("a run with nothing to act on draws its phase and radar alone: round, workers, time and calm spend are not drawn", () => {
		vi.useFakeTimers();
		const host = widgetHost();
		const live = liveForTest();
		expect(live.show(host.ctx, RUN)).toBe(true);
		expect(host.statuses).toEqual([undefined]);
		const component = host.widgets.get(LIVE_WIDGET_KEY)!;
		const header = liveHeader("working");
		for (const width of [120, 80, 60, 52]) {
			const rows = component.render(width);
			// No chip, so no metrics row: never a blank row under the radar.
			expect(rows).toHaveLength(1);
			expect(visibleWidth(rows[0]!)).toBeLessThanOrEqual(width);
			expect(plain(rows)[0]).toStartWith(header);
			expect(plain(rows)[0]).toMatch(radar);
			// The radar's own clock and nothing else: no wake for an elapsed minute.
			expect(vi.getTimerCount()).toBe(1);
		}
		const narrow: Array<[number, string]> = [[51, header], [30, header], [17, header], [16, "진행 중"], [7, "진행 중"]];
		for (const [width, expected] of narrow) {
			const rows = component.render(width);
			expect(plain(rows)).toEqual([expected]);
			expect(visibleWidth(rows[0]!)).toBeLessThanOrEqual(width);
			expect(vi.getTimerCount()).toBe(0);
		}
		// Below the phase word itself only the phase may truncate.
		const clipped = component.render(6);
		expect(plain(clipped)).toEqual(["진행 …"]);
		expect(visibleWidth(clipped[0]!)).toBeLessThanOrEqual(6);
		expect(component.render(0)).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
		// Round 1/4, workers 1/2, $0.12 of $5.00 and three minutes are the status report's, at every width.
		for (const width of [200, 120, 60, 30]) {
			expect(plain(component.render(width)).join("\n")).not.toMatch(/↻|👥|⏱|💲|라운드|1\/4|1\/2|\$|분/u);
		}

		// Waiting and stopping are not displaced when the width cannot hold more.
		for (const phase of ["waiting-user", "stopping"] as const) {
			live.show(host.ctx, RUN, phase);
			expect(plain(component.render(12))[0]).toBe(RUN_APPEARANCE[phase].label);
			expect(plain(component.render(8))[0]).toEndWith("…");
			expect(plain(component.render(6))[0]).toEndWith("…");
		}
		const radarOf = (phase: RunPhase): string => {
			live.show(host.ctx, RUN, phase);
			return plain(component.render(120))[0]!.match(radar)![0];
		};
		expect(new Set([radarOf("working"), radarOf("waiting-user"), radarOf("stopping")]).size).toBe(3);
		live.clear();
	});

	test("spend shows only past an approved line, in words that hold without colour; the hard limit says what Storm does", () => {
		vi.useFakeTimers();
		const host = widgetHost();
		const live = liveForTest();
		const unbudgeted: RunRecord = { ...RUN, costUsd: 99 };
		delete unbudgeted.budget;
		const component = () => host.widgets.get(LIVE_WIDGET_KEY)!;
		live.show(host.ctx, { ...RUN, costUsd: 3.5, budget: WARN_BUDGET });
		expect(component().render(120)).toHaveLength(1);
		live.show(host.ctx, WARNED);
		expect(plain(component().render(120))[1]).toBe(WARN_METRICS);
		live.show(host.ctx, { ...RUN, costUsd: 5, budget: WARN_BUDGET });
		expect(plain(component().render(120))[1]).toBe("› 💲 $5.00/$5.00 예산 한도 도달 · 새 배치 차단 · /storm status");
		live.show(host.ctx, { ...RUN, costUsd: 5.5, budget: { ...WARN_BUDGET, onExceed: "stop" } }, "stopping");
		expect(plain(component().render(120))[1]).toBe("› 💲 $5.50/$5.00 예산 초과 · 종료 중 · /storm status");
		// No approved budget means no warning or limit policy to apply, even at a large spend.
		live.show(host.ctx, unbudgeted);
		expect(component().render(120)).toHaveLength(1);
		live.clear();

		// The same thresholds in the native chips, drawn by a native host: the tone follows the words.
		const native = nativeShow({ ...RUN, costUsd: 3.5, budget: WARN_BUDGET });
		const budgetChip = () => nativeChips(nativeDrawn(native.host)).find(chip => chip.role === "omp.storm.live.budget");
		expect(budgetChip()).toBeUndefined();
		expect(nativeDrawn(native.host).kids).toHaveLength(1);

		native.live.show(native.host.ctx, WARNED);
		expect(nodeText(budgetChip()!)).toBe("💲 $4.00/$5.00 예산 경고");
		expect(styles(budgetChip()!)).toContain("warning strong");
		expect(styles(budgetChip()!)).toContain("warning");
		expect(budgetChip()!.aria).toBe("비용 $4.00 / 예산 $5.00, 예산 경고");

		native.live.show(native.host.ctx, { ...RUN, costUsd: 5.5, budget: WARN_BUDGET });
		expect(styles(budgetChip()!)).toContain("error strong");
		expect(styles(budgetChip()!)).toContain("error");
		expect(budgetChip()!.aria).toBe("비용 $5.50 / 예산 $5.00, 예산 초과, 새 배치 차단");

		native.live.show(native.host.ctx, unbudgeted);
		expect(budgetChip()).toBeUndefined();
	});

	test("a still phase stops the radar's clock at once; nothing else keeps time", () => {
		vi.useFakeTimers();
		const host = widgetHost();
		const live = liveForTest();
		live.show(host.ctx, WARNED);
		const component = host.widgets.get(LIVE_WIDGET_KEY)!;
		expect(vi.getTimerCount()).toBe(0);
		const first = component.render(120);
		expect(vi.getTimerCount()).toBe(1);
		const ticking = host.requestCount();
		vi.advanceTimersByTime(100);
		const next = component.render(120);
		expect(host.requestCount()).toBeGreaterThan(ticking);
		expect(plain(next)[0]).toStartWith(liveHeader("working"));
		expect(plain(next)[0]!.match(radar)?.[0]).not.toBe(plain(first)[0]!.match(radar)?.[0]);
		expect(next[1]).toBe(first[1]);

		for (const phase of ["waiting-user", "between-rounds", "stopping"] as const) {
			live.show(host.ctx, WARNED, phase);
			expect(vi.getTimerCount()).toBe(0);
			const requests = host.requestCount();
			vi.advanceTimersByTime(60_000);
			expect(host.requestCount()).toBe(requests);
			const [title, metrics] = plain(component.render(120));
			expect(title).toStartWith(liveHeader(phase));
			expect(title).toMatch(radar);
			expect(metrics).toBe(WARN_METRICS);
			expect(vi.getTimerCount()).toBe(0);
		}

		// Resume an active phase: one interval, not one more per pause.
		live.show(host.ctx, WARNED, "verifying");
		expect(vi.getTimerCount()).toBe(1);
		live.show(host.ctx, WARNED, "verifying");
		expect(vi.getTimerCount()).toBe(1);
		const resumed = host.requestCount();
		vi.advanceTimersByTime(100);
		expect(host.requestCount()).toBeGreaterThan(resumed);

		live.clear();
		expect(vi.getTimerCount()).toBe(0);
		const ended = host.requestCount();
		vi.advanceTimersByTime(1_000);
		expect(host.requestCount()).toBe(ended);
		expect(host.statuses).toEqual([undefined]);
	});

	test("simultaneous alerts: one row under the radar while they fit, then two compact rows that keep them, never a clipped chip", () => {
		vi.useFakeTimers();
		const host = widgetHost();
		const live = liveForTest();
		live.show(host.ctx, ALERT);
		const component = host.widgets.get(LIVE_WIDGET_KEY)!;
		const at = (width: number): string[] => plain(component.render(width));
		// Roomy: every alert and the lookup under the radar; the amount shortens before anything drops.
		expect(at(120)[0]).toMatch(radar);
		expect(at(120)[1]).toBe("› 🎯 이행 0/1 차단 1 · 워커 중단 1 · 워커 차단 1 · 💲 $5.50/$5.00 예산 초과 · 새 배치 차단 · /storm status");
		expect(at(100)[1]).toBe("› 🎯 이행 0/1 차단 1 · 워커 중단 1 · 워커 차단 1 · 💲 $5.50 예산 초과 · 새 배치 차단 · /storm status");
		expect(vi.getTimerCount()).toBe(1);
		// One row under a radar would drop an alert or the lookup: two compact rows keep them, and the radar gives way.
		expect(at(80)).toEqual([
			"≋ STORM · 진행 중 · 🎯 이행 0/1 차단 1 · 워커 중단 1 · 워커 차단 1",
			"› 💲 $5.50/$5.00 예산 초과 · 새 배치 차단 · /storm status",
		]);
		expect(vi.getTimerCount()).toBe(0);
		const sixty = at(60);
		expect(sixty).toEqual(["≋ STORM · 진행 중 · 🎯 이행 0/1 차단 1 · 워커 중단 1", "› 워커 차단 1 · 💲 예산 초과 · 새 배치 차단 · /storm status"]);
		expect(at(45)).toEqual(["진행 중 · 🎯 이행 0/1 차단 1 · 워커 중단 1", "› 워커 차단 1 · 💲 예산 초과 · 새 배치 차단"]);
		// Narrower, the two rows hold the most alerts that fit whole, spend and its action first among equals.
		expect(at(40)).toEqual(["진행 중 · 워커 중단 1 · 워커 차단 1", "› 💲 $5.50 예산 초과 · 새 배치 차단"]);
		expect(at(30)).toEqual(["진행 중 · 🎯 이행 0/1 차단 1", "› 워커 중단 1 · 워커 차단 1"]);
		expect(at(20)).toEqual([liveHeader("working"), "› 🎯 이행 0/1 차단 1"]);
		expect(at(12)).toEqual(["진행 중"]);
		for (const width of [120, 100, 89, 80, 72, 60, 52, 45, 40, 30, 20, 12]) {
			const rows = component.render(width);
			expect(rows.length).toBeLessThanOrEqual(2);
			for (const row of rows) {
				expect(visibleWidth(row)).toBeLessThanOrEqual(width);
				expect(Bun.stripANSI(row).trim()).not.toBe("");
			}
			const text = plain(rows).join("\n");
			// From 45 columns every alert keeps its words; the hard action is never shown without the state it answers.
			if (width >= 45) for (const word of ["이행 0/1 차단 1", "워커 중단 1", "워커 차단 1", "예산 초과 · 새 배치 차단"]) expect(text).toContain(word);
			if (width >= 60) expect(text).toContain("/storm status");
			if (text.includes("새 배치 차단")) expect(text).toContain("예산 초과 · 새 배치 차단");
			expect(text).not.toMatch(/↻|👥|⏱|라운드|분/u);
		}
		live.clear();

		// The lane view's one status row keeps the same order: worker states and spend with its action first.
		const lane = laneSetup();
		lane.show(ALERT);
		expect(plain(lane.component().render(80))[0]).toBe("≋ STORM · 진행 중 · 워커 중단 1 · 워커 차단 1 · 💲 예산 초과 · 새 배치 차단");
		expect(plain(lane.component().render(120))[0]).toBe(
			"≋ STORM · 진행 중 · 🎯 이행 0/1 차단 1 · 워커 중단 1 · 워커 차단 1 · 💲 $5.50 예산 초과 · 새 배치 차단 · /storm status",
		);
		lane.live.clear();

		// Native makes the same claims: chips with their own sentences under the radar, two text rows where ANSI has two.
		const native = nativeShow(ALERT);
		const chips = nativeChips(nativeDrawn(native.host, 100));
		expect(chips.map(chip => chip.role)).toEqual([
			"omp.storm.live.results",
			"omp.storm.live.stopped",
			"omp.storm.live.refused",
			"omp.storm.live.budget",
			"omp.storm.live.lookup",
		]);
		expect(chips.map(chip => chip.aria)).toEqual([
			"결과 이행 0/1 · 대기 1 · 차단 1",
			"Storm이 멈춘 워커 1",
			"Storm이 거부한 워커 배치 1",
			"비용 $5.50 / 예산 $5.00, 예산 초과, 새 배치 차단",
			"자세한 상태는 /storm status",
		]);
		expect(flatText(nativeDrawn(native.host, 100).kids[1]!)).toBe(
			"› 🎯 이행 0/1 차단 1 · 워커 중단 1 · 워커 차단 1 · 💲 $5.50 예산 초과 · 새 배치 차단 · /storm status",
		);
		const two = nativeDrawn(native.host, 60);
		expect(two.kind).toBe("col");
		expect(two.role).toBe("omp.storm.live");
		expect(two.kids.map(nodeText)).toEqual(sixty);
		expect(two.aria).toBe(`${liveHeader("working")}: ${chips.map(chip => chip.aria).join(" · ")}`);
		native.live.clear();
	});

	test("worker stops and refusals are worker action states: urgent beside a settled result, pointing at /storm status without a lane", () => {
		vi.useFakeTimers();
		const host = widgetHost();
		const live = liveForTest();
		const run: RunRecord = {
			...RUN,
			results: [{ id: "docs", lane: "docs", state: "accepted" }],
			spawns: [
				spawnRecord({ spawnKey: "Impl", lane: "docs", stop: { attempt: "a1", reason: "state-not-shared", at: NOW } }),
				spawnRecord({ spawnKey: "Late", lane: "docs", outcome: "blocked" }),
				spawnRecord({ spawnKey: "Again", lane: "docs", outcome: "blocked" }),
			],
		};
		live.show(host.ctx, run);
		const component = host.widgets.get(LIVE_WIDGET_KEY)!;
		// The declared result is settled, so there is no `선언된 결과 없음` notice: the worker states stand on their own.
		expect(plain(component.render(120))[1]).toBe("› 🎯 이행 1/1 · 워커 중단 1 · 워커 차단 2 · /storm status");
		expect(plain(component.render(30))).toEqual(["진행 중 · 워커 중단 1", "› 워커 차단 2 · /storm status"]);
		expect(plain(component.render(120)).join("\n")).not.toContain(NO_DECLARED_RESULTS);
		live.clear();

		// With lane workers to reach, the hub lookup serves instead of the status report.
		const lane = laneSetup();
		const base = laneRun();
		const stop = { attempt: "a1", reason: "pooled-thread" as const, at: NOW };
		lane.show({ ...base, spawns: base.spawns!.map(spawn => (spawn.spawnKey === "Api" ? { ...spawn, stop } : spawn)) });
		const status = plain(lane.component().render(120))[0]!;
		expect(status).toContain("워커 중단 1");
		expect(status).toEndWith(LANE_HUB_HINT);
		expect(status).not.toContain("/storm status");
		lane.live.clear();

		const native = nativeShow(run);
		expect(nativeChips(nativeDrawn(native.host)).map(chip => [chip.role, chip.aria])).toEqual([
			["omp.storm.live.results", "결과 이행 1/1"],
			["omp.storm.live.stopped", "Storm이 멈춘 워커 1"],
			["omp.storm.live.refused", "Storm이 거부한 워커 배치 2"],
			["omp.storm.live.lookup", "자세한 상태는 /storm status"],
		]);
		native.live.clear();
	});

	test("a blocked result and spend at its exact limit keep their words at every width; the criterion is never drawn", () => {
		const host = widgetHost();
		const live = liveForTest();
		const result = { id: "result-id", kind: "answer" as const, criterion: "Long deployment criterion with enough words to consume the full header" };
		const record: RunRecord = {
			...RUN,
			costUsd: 5,
			spend: { lowerBound: true },
			budget: { perRunUsd: 5, warnAtUsd: 4, onExceed: "block-spawns" },
			plan: { submittedAt: RUN.startedAt, workers: {}, lanes: [{ name: "Verify", kind: "review", role: "reviewer", results: [result] }] },
			results: [{ id: result.id, lane: "Verify", state: "pending", remedy: "blocked" }],
		};
		live.show(host.ctx, record, "workers");
		const widget = host.widgets.get(LIVE_WIDGET_KEY)!;
		for (const width of [52, 60, 89, 120]) {
			const rows = widget.render(width);
			const summary = plain(rows).join("\n");
			for (const word of ["이행 0/1 차단 1", "예산 한도 도달 · 새 배치 차단"]) expect(summary).toContain(word);
			expect(summary).not.toContain("초과");
			expect(summary).not.toContain(result.criterion);
			expect(rows.every(row => visibleWidth(row) <= width)).toBe(true);
		}
		// The amount and its lower bound are detail, kept where they fit.
		expect(plain(widget.render(120))[1]).toBe("› 🎯 이행 0/1 차단 1 · 💲 $5.00 (하한)/$5.00 예산 한도 도달 · 새 배치 차단 · /storm status");
		expect(plain(widget.render(60))).toEqual([
			`${liveHeader("workers")} · 🎯 이행 0/1 차단 1`,
			"› 💲 예산 한도 도달 · 새 배치 차단 · /storm status",
		]);
		live.show(host.ctx, { ...record, budget: { perRunUsd: 5, onExceed: "stop" } }, "stopping");
		const stopping = plain(widget.render(120)).join("\n");
		expect(stopping).toContain("예산 한도 도달 · 종료 중");
		expect(stopping).not.toContain("새 배치 차단");
	});

	test("a terminal radar follows omp's motion setting; held still, nothing keeps time", async () => {
		vi.useFakeTimers();
		const host = widgetHost();
		const live = liveForTest();
		await inMotion({}, async settings => {
			live.show(host.ctx, RUN);
			const component = host.widgets.get(LIVE_WIDGET_KEY)!;
			component.render(120);
			expect(vi.getTimerCount()).toBe(1);

			setSetting(settings, "display.shimmer", "disabled");
			await settled();
			expect(vi.getTimerCount()).toBe(0);
			const disabled = component.render(120);
			vi.advanceTimersByTime(500);
			expect(component.render(120)).toEqual(disabled);
			expect(vi.getTimerCount()).toBe(0);

			setSetting(settings, "display.shimmer", "classic");
			await settled();
			expect(vi.getTimerCount()).toBe(1);
			setSetting(settings, "tui.motion", "reduced");
			await settled();
			expect(vi.getTimerCount()).toBe(0);
			component.render(120);
			expect(vi.getTimerCount()).toBe(0);
			setSetting(settings, "tui.motion", "none");
			await settled();
			expect(vi.getTimerCount()).toBe(0);

			setSetting(settings, "tui.motion", "full");
			await settled();
			expect(vi.getTimerCount()).toBe(1);
			live.clear();
			expect(vi.getTimerCount()).toBe(0);
			// The listener went with the widget: a later change starts nothing.
			setSetting(settings, "tui.motion", "none");
			setSetting(settings, "tui.motion", "full");
			await settled();
			expect(vi.getTimerCount()).toBe(0);
		});
	});

	test("a run that starts under reduced motion draws its radar still and runs no timer", () => {
		vi.useFakeTimers();
		const host = widgetHost();
		const live = liveForTest();
		inMotion({ "tui.motion": "reduced" }, () => live.show(host.ctx, RUN));
		const rows = host.widgets.get(LIVE_WIDGET_KEY)!.render(120);
		expect(plain(rows)[0]).toMatch(radar);
		expect(vi.getTimerCount()).toBe(0);
		live.clear();
	});

	test("Tern draws the radar as a shimmer the host clocks, and keeps it still in compact mode, under reduced motion or in a still phase", () => {
		vi.useFakeTimers();
		const parts = (drawn: NodeView) => {
			const [header, metrics] = drawn.kids;
			const [label, , , field] = header!.kids;
			return { label: label!, field: field!, metrics: metrics! };
		};
		const native = nativeShow(WARNED);
		const { label, field, metrics } = parts(nativeDrawn(native.host, 100));
		expect(nodeText(label)).toBe(liveHeader("working"));
		expect(field.kind).toBe("shimmer");
		expect(`[${field.text}]`).toMatch(radar);
		expect(flatText(metrics)).toBe(WARN_METRICS);
		// The palette names theme colours the host knows.
		expect(Object.values(field.palette ?? {}).every(key => currentTheme().has(key))).toBe(true);
		// The host owns the animation, and nothing here reads the clock: Storm keeps no timer.
		expect(vi.getTimerCount()).toBe(0);
		const requests = native.host.requestCount();
		vi.advanceTimersByTime(60_000);
		expect(native.host.requestCount()).toBe(requests);

		expect(flatText(nativeDrawn(native.host, 38))).toBe("진행 중 · 💲 예산 경고 · /storm status");
		expect(nativeDrawn(native.host, 38).kind).toBe("text");

		// A still phase keeps the track as plain toned text.
		native.live.show(native.host.ctx, WARNED, "waiting-user");
		const waiting = parts(nativeDrawn(native.host, 100));
		expect(waiting.field.kind).toBe("text");
		expect(waiting.label.spans.map(part => part.s)).toEqual(["accent", "dim", "warning"]);
		native.live.show(native.host.ctx, WARNED, "working");
		expect(parts(nativeDrawn(native.host, 100)).field.kind).toBe("shimmer");
		native.live.clear();
		expect(native.host.nodes.size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("Tern keeps the radar still when omp's motion is reduced, off or its shimmer disabled, and follows a change", async () => {
		for (const overrides of [{ "tui.motion": "reduced" }, { "tui.motion": "none" }, { "display.shimmer": "disabled" }]) {
			const settings = Settings.isolated(overrides);
			const native = nativeShow(RUN, "working", settings);
			expect(nativeDrawn(native.host, 100).kids[0]!.kids[3]!.kind).toBe("text");
			native.live.clear();
		}
		const settings = Settings.isolated({ "tui.motion": "none" });
		const native = nativeShow(RUN, "working", settings);
		expect(nativeDrawn(native.host, 100).kids[0]!.kids[3]!.kind).toBe("text");
		setSetting(settings, "tui.motion", "full");
		await settled();
		expect(nativeDrawn(native.host, 100).kids[0]!.kids[3]!.kind).toBe("shimmer");
		setSetting(settings, "tui.motion", "reduced");
		await settled();
		expect(nativeDrawn(native.host, 100).kids[0]!.kids[3]!.kind).toBe("text");
	});

	test("a native drawing follows the terminal width and a theme switch; a host that flips to native gets nodes, and back", () => {
		vi.useFakeTimers();
		setNativeRenderingForTest(false);
		const host = widgetHost();
		const live = liveForTest();
		live.show(host.ctx, WARNED);
		host.widgets.get(LIVE_WIDGET_KEY)!.render(120);
		expect(vi.getTimerCount()).toBe(1);
		expect(host.nodes.size).toBe(0);

		// The process turns native: the next show installs the node tree, without a Storm timer.
		setNativeRenderingForTest(true);
		live.show(host.ctx, WARNED);
		expect(host.installs).toHaveLength(2);
		expect(host.nodes.size).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
		expect(nativeDrawn(host, 100).kids).toHaveLength(2);
		expect(nativeDrawn(host, 40).kind).toBe("text");
		expect(nativeDrawn(host, 100).kind).toBe("col");
		expect(flatText(nativeDrawn(host, 100))).toContain("≋ STORM");
		useAscii();
		expect(flatText(nativeDrawn(host, 100))).toContain(ASCII_MARK);
		expect(vi.getTimerCount()).toBe(0);

		// And back to the terminal: rows again, the timer returns with the first render.
		setNativeRenderingForTest(false);
		live.show(host.ctx, WARNED);
		expect(host.installs).toHaveLength(3);
		host.widgets.get(LIVE_WIDGET_KEY)!.render(120);
		expect(vi.getTimerCount()).toBe(1);
		live.clear();
	});

	test("the ASCII preset rebuilds the mark, radar and chips without braille; phases stay distinct", () => {
		useAscii();
		expect(currentTheme().symbols.preset).toBe("ascii");
		const host = widgetHost();
		const live = liveForTest();
		live.show(host.ctx, WARNED);
		const component = host.widgets.get(LIVE_WIDGET_KEY)!;
		const rows = component.render(60);
		expect(rows).toHaveLength(2);
		expect(plain(rows)[0]).toStartWith(`${ASCII_MARK} - 진행 중`);
		expect(plain(rows)[1]).toBe(ASCII_WARN_METRICS);
		expect(visibleWidth(rows[1]!)).toBe(39);
		expect(rows.every(row => visibleWidth(row) <= 60)).toBe(true);
		expect(plain(rows).join("\n")).not.toMatch(/[\u2801-\u28ff≋↻👥💲⏱›·…→]/u);

		const fieldOf = (phase: RunPhase): string => {
			live.show(host.ctx, WARNED, phase);
			const title = plain(component.render(60))[0]!;
			return title.slice(title.lastIndexOf("[") + 1, -1);
		};
		const working = fieldOf("working");
		const waiting = fieldOf("waiting-user");
		const stopping = fieldOf("stopping");
		expect(working).toBe("~-~-~-~-~-~-~-~-~-");
		expect(waiting).toBe("= = = = = = = = = ");
		expect(stopping).toBe("|/|/|/|/|/|/|/|/|/");
		expect(new Set([working, waiting, stopping]).size).toBe(3);

		live.clear();
		const nativeAscii = nativeShow(WARNED);
		const drawn = nativeDrawn(nativeAscii.host, 100);
		const [headerRow, metrics] = drawn.kids;
		expect(nodeText(headerRow!.kids[0]!)).toStartWith(`${ASCII_MARK} - `);
		expect(`[${headerRow!.kids[3]!.text}]`).toMatch(/^\[[ -~]{18}\]$/);
		expect(flatText(metrics!)).toBe(ASCII_WARN_METRICS);
		const asciiBudget = metricChips(metrics!).find(chip => chip.role === "omp.storm.live.budget")!;
		expect(nodeText(asciiBudget)).toBe("$4.00/$5.00 예산 경고");
		expect(asciiBudget.aria).toBe("비용 $4.00 / 예산 $5.00, 예산 경고");
		expect(flatText(nativeDrawn(nativeAscii.host, 38))).toBe("진행 중 - 예산 경고 - /storm status");
	});

	test("ASCII keeps every alert's words and the budget's action, with no non-ASCII chrome inside a chip", () => {
		useAscii();
		const host = widgetHost();
		const live = liveForTest();
		live.show(host.ctx, ALERT);
		const component = host.widgets.get(LIVE_WIDGET_KEY)!;
		expect(plain(component.render(120))[1]).toBe("> 이행 0/1 차단 1 - 워커 중단 1 - 워커 차단 1 - $5.50/$5.00 예산 초과 - 새 배치 차단 - /storm status");
		for (const width of [120, 80, 60, 52]) {
			const rows = component.render(width);
			const text = plain(rows).join("\n");
			expect(rows.every(row => visibleWidth(row) <= width)).toBe(true);
			expect(text).not.toMatch(/[\u2801-\u28ff≋↻👥💲⏱›·…→🎯]/u);
			expect(text).not.toContain("$ $");
			for (const word of ["이행 0/1 차단 1", "워커 중단 1", "워커 차단 1", "예산 초과 - 새 배치 차단"]) expect(text).toContain(word);
		}
		live.clear();
	});

	test("a runtime theme change invalidates the cached rows: the widget draws the theme active now, not the one it was built with", () => {
		vi.useFakeTimers();
		const host = widgetHost();
		const live = liveForTest();
		live.show(host.ctx, WARNED);
		const component = host.widgets.get(LIVE_WIDGET_KEY)!;
		expect(plain(component.render(60))[1]).toBe(WARN_METRICS);

		useAscii();
		expect(plain(component.render(60))[1]).toBe(ASCII_WARN_METRICS);
		expect(plain(component.render(60))[0]).toStartWith(`${ASCII_MARK} - 진행 중`);
		useDefaultTheme();
		expect(plain(component.render(60))[1]).toBe(WARN_METRICS);
		live.clear();
	});

	test("a live update reuses the component and redraws the new phase and the spend that crossed its line", () => {
		vi.useFakeTimers();
		const host = widgetHost();
		const live = liveForTest();
		live.show(host.ctx, RUN);
		const component = host.widgets.get(LIVE_WIDGET_KEY)!;
		expect(component.render(120)).toHaveLength(1);
		const installs = host.installs.length;
		expect(vi.getTimerCount()).toBe(1);

		const next: RunRecord = { ...RUN, turns: 1, costUsd: 4.2, budget: WARN_BUDGET };
		expect(live.show(host.ctx, next, "verifying")).toBe(true);
		expect(host.installs).toHaveLength(installs);
		expect(vi.getTimerCount()).toBe(1);
		const [heading, metrics] = plain(component.render(220));
		expect(heading).toStartWith(liveHeader("verifying"));
		expect(metrics).toBe("› 💲 $4.20/$5.00 예산 경고 · /storm status");
		expect(host.statuses).toEqual([undefined]);

		live.clear();
	});

	test("result progress states its own words, and repaints when only the ledger changes", () => {
		vi.useFakeTimers();
		const host = widgetHost();
		const live = liveForTest();
		const run: RunRecord = {
			...RUN,
			plan: {
				lanes: [
					{
						name: "api",
						kind: "code",
						role: "implementer",
						results: [{ id: "api", kind: "change", criterion: "API 검증" }],
					},
				],
				workers: { implementer: 1 },
				submittedAt: "2026-11-20T09:00:00.000Z",
			},
			results: [
				{ id: "api", lane: "api", state: "unmet", reason: "응답 계약이 다릅니다." },
				{ id: "docs", lane: "api", state: "accepted", reason: "문서 갱신을 확인했습니다." },
			],
		};
		live.show(host.ctx, run);
		const component = host.widgets.get(LIVE_WIDGET_KEY)!;
		// Unmet is urgent and the lane has no worker to reach: the lookup is the status report.
		for (const width of [200, 120, 60]) expect(plain(component.render(width))[1]).toBe("› 🎯 이행 1/2 미충족 · /storm status");
		// Narrow: the result and its lookup take two rows rather than lose the way to the details.
		expect(plain(component.render(30))).toEqual(["진행 중 · 🎯 이행 1/2 미충족", "› /storm status"]);
		for (const width of [200, 30]) expect(plain(component.render(width)).join("\n")).not.toContain("API 검증");

		// The counters stay identical; only the ledger settles. The key must still repaint the widget.
		const requests = host.requestCount();
		live.show(host.ctx, {
			...run,
			results: [
				{ id: "api", lane: "api", state: "accepted", reason: "응답 계약을 확인했습니다." },
				{ id: "docs", lane: "api", state: "accepted", reason: "문서 갱신을 확인했습니다." },
			],
		});
		expect(host.requestCount()).toBeGreaterThan(requests);
		expect(plain(component.render(200))[1]).toBe("› 🎯 이행 2/2 · /storm agents");
		live.clear();

		const native = nativeShow(run);
		const chips = nativeChips(nativeDrawn(native.host));
		expect(chips[0]!.role).toBe("omp.storm.live.results");
		expect(chips[0]!.aria).toBe("결과 이행 1/2 · 미충족 1");
		native.live.clear();
		setNativeRenderingForTest(false);
	});

	test("the result chip is the declared count and its state, never the criterion; the lane lookup outranks a calm result when narrow", () => {
		vi.useFakeTimers();
		const host = widgetHost();
		const live = liveForTest();
		const criterion = "report what e2e-tracked.txt line 1 says";
		const run: RunRecord = {
			...RUN,
			agents: [agentEntry({ id: "Impl", state: "running" })],
			plan: {
				lanes: [
					{
						name: "impl",
						kind: "code",
						role: "implementer",
						results: [{ id: "impl-answer", kind: "answer", criterion }],
					},
				],
				workers: { implementer: 1 },
				submittedAt: "2026-11-20T09:00:00.000Z",
			},
			results: [{ id: "impl-answer", lane: "impl", state: "pending" }],
		};
		live.show(host.ctx, run, "workers");
		const component = host.widgets.get(LIVE_WIDGET_KEY)!;
		for (const width of [120, 60]) {
			const rows = plain(component.render(width));
			expect(rows).toHaveLength(2);
			expect(rows[0]).toStartWith(liveHeader("workers"));
			expect(rows[1]).toBe("› 🎯 이행 0/1 대기 · /storm agents");
		}
		// Narrow: the route from a shortened lane name to its full name before a calm result; the phase stays.
		expect(plain(component.render(40))).toEqual([`${liveHeader("workers")} · /storm agents`]);
		expect(plain(component.render(30))).toEqual(["워커 작업 중 · /storm agents"]);
		for (const width of [120, 60, 40, 30]) {
			const text = plain(component.render(width)).join("\n");
			expect(text).not.toContain(criterion);
			// No worker is placed yet: nothing to talk to.
			expect(text).not.toContain("/hub");
		}

		// The lane view's status row: the same count, state and lookup.
		const lane = laneSetup();
		lane.show(run, "workers");
		for (const width of [60, 80]) {
			const header = lane.component().render(width)[0]!;
			expect(plain([header])[0]).toBe(`${liveHeader("workers")} · 🎯 이행 0/1 대기 · /storm agents`);
			expect(visibleWidth(header)).toBeLessThanOrEqual(width);
		}
		lane.live.clear();

		// The ASCII preset: no icon, the same words, no Unicode chrome.
		useAscii();
		expect(plain(component.render(120))[1]).toBe("> 이행 0/1 대기 - /storm agents");
		expect(plain(component.render(120)).join("\n")).not.toMatch(/[\u2801-\u28ff≋↻👥💲⏱›🎯·…→]/u);
		live.clear();
		useDefaultTheme();

		// Native: the same chips, and the result's counts as its accessible sentence.
		const native = nativeShow(run, "workers");
		for (const width of [60, 120]) {
			const chips = nativeChips(nativeDrawn(native.host, width));
			expect(chips.map(chip => chip.role)).toEqual(["omp.storm.live.results", "omp.storm.live.lookup"]);
			expect(nodeText(chips[0]!)).toBe("🎯 이행 0/1 대기");
			expect(chips[0]!.aria).toBe("결과 이행 0/1 · 대기 1");
			expect(chips[1]!.aria).toBe("전체 레인 이름은 /storm agents");
		}
	});

	test("an operator-excluded result is listed but never counted in scope; all excluded is no fraction and no success", () => {
		vi.useFakeTimers();
		const host = widgetHost();
		const live = liveForTest();
		const excluded = { id: "skip", state: "accepted", scope: "excluded-by-user" } as unknown as RunResult;
		const mixed: RunRecord = { ...RUN, results: [{ id: "blocked", lane: "api", state: "unmet", reason: "검증이 막혔습니다." }, excluded] };
		live.show(host.ctx, mixed);
		const component = host.widgets.get(LIVE_WIDGET_KEY)!;
		expect(plain(component.render(200))[1]).toBe("› 🎯 이행 0/1 미충족 · 제외 1 · /storm status");
		// Narrow, the excluded count yields first; the in-scope count and its state stay.
		expect(plain(component.render(30))).toEqual(["진행 중 · 🎯 이행 0/1 미충족", "› /storm status"]);
		for (const width of [200, 60, 30]) expect(plain(component.render(width)).join("\n")).not.toContain("0/2");

		live.show(host.ctx, { ...RUN, results: [excluded] });
		const all = plain(component.render(120));
		expect(all[1]).toBe("› 🎯 결과 전부 사용자 제외 1");
		expect(all.join("\n")).not.toMatch(/0\/0|이행/u);
		live.clear();

		const native = nativeShow(mixed);
		expect(nativeChips(nativeDrawn(native.host, 200))[0]!.aria).toBe("결과 이행 0/1 · 미충족 1 · 사용자 제외 1");
	});

	test("dispose or a replaced host stops the old component; the next show installs a fresh one", () => {
		vi.useFakeTimers();
		const host = widgetHost();
		const live = liveForTest();
		live.show(host.ctx, RUN);
		const first = host.widgets.get(LIVE_WIDGET_KEY)!;
		first.render(120);
		expect(vi.getTimerCount()).toBe(1);

		first.dispose?.();
		expect(vi.getTimerCount()).toBe(0);
		expect(first.render(120)).toEqual([]);

		live.show(host.ctx, { ...RUN, turns: 1 });
		expect(host.installs).toHaveLength(2);
		const second = host.widgets.get(LIVE_WIDGET_KEY)!;
		expect(second).not.toBe(first);
		second.render(120);
		expect(vi.getTimerCount()).toBe(1);

		// A new host object replaces the widget in place of the old session's component.
		const replacement = widgetHost();
		live.show(replacement.ctx, RUN, "waiting-user");
		expect(vi.getTimerCount()).toBe(0);
		const third = replacement.widgets.get(LIVE_WIDGET_KEY)!;
		expect(third).not.toBe(second);
		expect(plain(third.render(120))[0]).toStartWith(liveHeader("waiting-user"));

		live.clear();
		expect(vi.getTimerCount()).toBe(0);
		expect(replacement.widgets.size).toBe(0);
	});

	test("only the main TUI gets a widget; RPC keeps the plain path and a switch invalidates old work", () => {
		const host = widgetHost();
		const live = liveForTest();
		expect(live.show({ ...host.ctx, mode: "rpc" } as ExtensionContext, RUN, "working")).toBe(false);
		expect(host.installs).toHaveLength(0);
		expect(host.statuses).toEqual([]);
		expect(live.show({ ...host.ctx, agent: { kind: "sub" } } as ExtensionContext, RUN)).toBe(false);

		expect(live.show(host.ctx, RUN, "waiting-user")).toBe(true);
		const epoch = live.epoch();
		const next = live.beginSession();
		expect(next).not.toBe(epoch);
		expect(live.isCurrent(epoch)).toBe(false);
		expect(live.isCurrent(next)).toBe(true);
		expect(host.widgets.size).toBe(0);
	});
});

// ---- The lane view ----------------------------------------------------------------------------------------------

const LONG_LANE = "아주긴한글레인이름아주긴한글레인이름아주긴한글레인이름";
const iso = (ms: number): string => new Date(ms).toISOString();
/** The cap on the view's rows for a terminal of this many rows, written out again so a drifting constant is caught. */
const heightFor = (rows: number): number => Math.min(12, Math.max(6, Math.floor(rows / 3)));
/** What `laneRun()` draws: the status row, the trunk and one row for each of its four lanes. */
const LANE_RUN_ROWS = 6;
/** A plan of `count` lanes that have not started, so every one has a row to draw (or to fold). */
const manyLanes = (count: number): RunRecord => {
	const run = laneRun();
	return {
		...run,
		plan: { ...run.plan!, lanes: Array.from({ length: count }, (_, at) => ({ name: `Lane${at}`, kind: "code" as const, role: "implementer" })) },
		agents: [],
		spawns: [],
	};
};

/** A run with a plan: two workers running, a reviewer lane that waits for one of them, and a lane with a very long name. */
function laneRun(over: Partial<RunRecord> = {}, now = NOW): RunRecord {
	const worker = (id: string) => agentEntry({ id, state: "running", startedAt: now - 120_000, lastActivityAt: now - 1_000 });
	return runRecord({
		runId: "run-lane",
		status: "running",
		startedAt: iso(now - 180_000),
		turns: 1,
		maxRounds: 4,
		plan: {
			submittedAt: iso(now - 170_000),
			workers: { implementer: 3, reviewer: 1 },
			lanes: [
				{ name: "Api", kind: "code", role: "implementer" },
				{ name: "Ui", kind: "code", role: "implementer" },
				{ name: LONG_LANE, kind: "code", role: "implementer" },
				{ name: "Check", kind: "review", role: "reviewer", dependsOn: [{ lane: "Api", need: "reviewable" }] },
			],
		},
		agents: [worker("Api"), worker("Ui"), worker("Long")],
		spawns: [
			spawnRecord({ spawnKey: "Api", lane: "Api" }),
			spawnRecord({ spawnKey: "Ui", lane: "Ui" }),
			spawnRecord({ spawnKey: "Long", lane: LONG_LANE }),
		],
		...over,
	});
}

/** The same plan with every worker settled: the lanes idle and the picture has nothing running. */
function settledRun(over: Partial<RunRecord> = {}): RunRecord {
	const run = laneRun(over);
	return { ...run, agents: (run.agents ?? []).map(agent => ({ ...agent, state: "idle" })) };
}

interface LaneSetup {
	live: LiveStatus;
	clock: { now: number };
	host: WidgetHost;
	component: () => Widget;
	/** Shows the run through the status and returns nothing; the host's widget is `component()`. */
	show: (run: LiveRunRecord, phase?: RunPhase) => void;
}

/** A status with the lane view on (or following `switch`), on a host with a `rows` tall terminal and a movable clock. */
function laneSetup(options: { rows?: number; switch?: () => boolean; settings?: Settings } = {}): LaneSetup {
	const clock = { now: NOW };
	const live = new LiveStatus({ now: () => clock.now, laneView: options.switch ?? (() => true) });
	activeWidgets.push(live);
	const host = widgetHost(options.rows ?? 40);
	return {
		live,
		clock,
		host,
		component: () => host.widgets.get(LIVE_WIDGET_KEY)!,
		show: (run, phase = "working") => {
			if (options.settings === undefined) live.show(host.ctx, run, phase);
			else withActiveSettings(options.settings, () => live.show(host.ctx, run, phase));
		},
	};
}

/** A waiting or between-rounds picture first lets its last events play out; this is the clock step that ends that. */
const SETTLE_MS = 3_000;
const RADAR_ROW = /\[[⠁-⣿]{18}\]$/;

describe("the result chip with many workers", () => {
	test("a hundred workers remain one bounded count, not a list", () => {
		const spawns = Array.from({ length: 120 }, (_, index) => spawnRecord({ spawnKey: `w${index}`, agent: `storm-explorer-${index}` }));
		const agents = spawns.map((spawn, index) =>
			agentEntry({ id: spawn.spawnKey!, state: index % 2 === 0 ? "running" : "idle", changes: index % 4 === 0 ? 1 : 0 }),
		);
		const run = runRecord({ status: "running", startedAt: new Date(NOW - 180_000).toISOString(), spawns, agents });
		const facts = liveMetricFacts(run, "workers", NOW);
		const chip = facts.chips.find(item => item.key === "results")!;
		expect(chip.forms.length).toBeLessThanOrEqual(3);
		for (const form of chip.forms) expect(`${form.value}${form.suffix ?? ""}`.length).toBeLessThan(40);
		expect(chip.aria).toContain(NO_DECLARED_RESULTS);
		expect(chip.aria).not.toContain("storm-explorer");
		// A hundred and twenty placements are routine telemetry; the workers that recorded changes are evidence and stay.
		expect(chip.forms[0]!.suffix).toBe(" · 변경 기록 워커 30");
		for (const form of chip.forms) expect(`${form.value}${form.suffix ?? ""}`).not.toContain("120");
		expect(facts.chips.map(item => item.key)).toEqual(["results"]);
	});
});

describe("the live run widget in lane mode", () => {
	test("draws the status row without the radar, then only the rows the picture needs, never past the cap", () => {
		vi.useFakeTimers();
		for (const rows of [18, 21, 30, 40, 90]) {
			for (const columns of [60, 61, 100, 200]) {
				const lane = laneSetup({ rows });
				lane.show(laneRun());
				const drawn = lane.component().render(columns);
				const text = plain(drawn);
				// Four lanes need six rows; the cap of the smallest lane terminal is six, so the cap never cuts this plan.
				expect(drawn).toHaveLength(Math.min(LANE_RUN_ROWS, heightFor(rows)));
				expect(drawn.every(row => visibleWidth(row) <= columns)).toBe(true);
				// No blank row anywhere, least of all under the last lane.
				expect(text.every(row => row.trim() !== "")).toBe(true);
				// A run with workers and no declared results says so in its status row; the radar stays off it.
				expect(text[0]).toContain(NO_DECLARED_RESULTS);
				expect(text[0]).not.toMatch(RADAR_ROW);
				expect(text[0]!.includes("[")).toBe(false);
				// The trunk and at least one lane have something on them; nothing below the picture is invented.
				expect(text[1]!.trim()).not.toBe("");
				expect(text[2]!.trim()).not.toBe("");
				lane.live.clear();
			}
		}
	});

	test("more lanes than the cap allows fold into one summary row and the view stays at the cap", () => {
		for (const rows of [18, 24, 36, 50, 90]) {
			const lane = laneSetup({ rows });
			lane.show(manyLanes(30));
			const drawn = plain(lane.component().render(120));
			expect(drawn).toHaveLength(heightFor(rows));
			expect(drawn).toHaveLength(laneHeight(rows));
			expect(drawn.every(row => row.trim() !== "")).toBe(true);
			expect(drawn[0]).toStartWith(STORM_MARK);
			lane.live.clear();
		}
		// A plan that just fits is not folded: the cap is reached by the rows it needs, not by padding.
		const fits = laneSetup({ rows: 36 });
		fits.show(manyLanes(laneHeight(36) - 2));
		expect(plain(fits.component().render(120))).toHaveLength(laneHeight(36));
		fits.live.clear();
	});

	test("the view keeps the lane rows that fit, with nothing blank under it", () => {
		const lane = laneSetup({ rows: 50 });
		const heights: number[] = [];
		for (const count of [1, 3, 8, 2, 5]) {
			lane.show(manyLanes(count));
			const drawn = plain(lane.component().render(120));
			heights.push(drawn.length);
			expect(drawn.at(-1)!.trim()).not.toBe("");
			expect(drawn.every(row => row.trim() !== "")).toBe(true);
			// What the context panel subtracts from its budget is what the host really gives this widget.
			expect(liveWidgetRows()).toBe(drawn.length);
		}
		// The picture takes at least four rows; a graph taller than it keeps its last lane below the picture.
		expect(heights).toEqual([5, 5, 10, 5, 7]);
		lane.live.clear();
		expect(liveWidgetRows()).toBe(0);
	});

	test("row 0 is the single line's status: mark, phase and the same chips, nothing routine", () => {
		const lane = laneSetup();
		lane.show(RUN);
		expect(plain(lane.component().render(120))[0]).toBe(liveHeader("working"));
		lane.show(WARNED);
		// At the contract's smallest width the chips still fit whole beside the mark.
		for (const width of [120, 60]) {
			const row = lane.component().render(width)[0]!;
			expect(plain([row])[0]).toBe(`${liveHeader("working")} · 💲 $4.00/$5.00 예산 경고 · /storm status`);
			expect(visibleWidth(row)).toBeLessThanOrEqual(width);
		}
	});

	test("the hub route and run phase remain visible without an animal caption in either layout", () => {
		const lane = laneSetup();
		lane.show(laneRun());
		const wide = plain(lane.component().render(120));
		expect(wide[0]).toStartWith(STORM_MARK);
		expect(wide[0]).toEndWith(LANE_HUB_HINT);
		expect(visibleWidth(wide[0]!)).toBeLessThanOrEqual(120);
		expect(wide.join("\n")).not.toMatch(/문어|일을 나눠 맡기는 중/);
		// Use the detail route even on a crowded header rather than asking users to guess the worker handle.
		expect(plain(lane.component().render(60))[0]).toContain("/storm agents");
		lane.live.clear();
		// A run without lane workers offers nothing to talk to.
		const idle = laneSetup();
		idle.show(RUN);
		expect(plain(idle.component().render(120))[0]).not.toContain(LANE_HUB_HINT);
		idle.live.clear();

		// The compact view keeps the phase and radar without describing a picture that is not there.
		const host = widgetHost();
		const live = liveForTest();
		live.show(host.ctx, RUN);
		const [title] = plain(host.widgets.get(LIVE_WIDGET_KEY)!.render(120));
		expect(title).toStartWith(liveHeader("working"));
		expect(title).not.toMatch(/올빼미|직접 들여다보는 중/);
		expect(title).toMatch(RADAR_ROW);
		live.clear();
	});

	test("the boundary values: 18 rows and 60 columns are lane mode, one less is the single line", () => {
		const check = (rows: number, columns: number): readonly string[] => {
			const lane = laneSetup({ rows });
			lane.show(laneRun());
			const drawn = lane.component().render(columns);
			lane.live.clear();
			return drawn;
		};
		expect(check(18, 60)).toHaveLength(6);
		expect(check(17, 60).length).toBeLessThanOrEqual(2);
		expect(check(18, 59).length).toBeLessThanOrEqual(2);
		// The constants the widget exports are the same numbers.
		expect([LANE_MIN_ROWS, frameModule.LANE_MIN_COLUMNS]).toEqual([18, 60]);
	});

	test("a short or narrow terminal, the ASCII preset or an unknown height keeps the single line with its radar, exactly", () => {
		const lineOf = (host: WidgetHost, columns: number, phase: RunPhase = "working"): readonly string[] => {
			const live = liveForTest();
			live.show(host.ctx, RUN, phase);
			return host.widgets.get(LIVE_WIDGET_KEY)!.render(columns);
		};
		const laneOf = (host: WidgetHost, columns: number): readonly string[] => {
			const live = new LiveStatus({ now: () => NOW });
			activeWidgets.push(live);
			live.show(host.ctx, RUN, "working");
			return host.widgets.get(LIVE_WIDGET_KEY)!.render(columns);
		};
		const sameAsLine = (rows: number, columns: number): void => {
			const lineHost = widgetHost(rows);
			const laneHost = widgetHost(rows);
			const expected = lineOf(lineHost, columns);
			const actual = laneOf(laneHost, columns);
			expect(actual).toEqual(expected);
			expect(actual.length).toBeLessThanOrEqual(2);
		};
		sameAsLine(17, 120);
		sameAsLine(10, 120);
		sameAsLine(40, 59);
		sameAsLine(40, 52);
		sameAsLine(40, 30);
		// A host that cannot say how tall the terminal is gets the line too.
		const unknown = widgetHost();
		unknown.terminal.rows = Number.NaN;
		expect(laneOf(unknown, 120).length).toBeLessThanOrEqual(2);
		expect(plain(laneOf(unknown, 120))[0]).toMatch(RADAR_ROW);

		useAscii();
		sameAsLine(40, 120);
		expect(plain(laneOf(widgetHost(40), 120))[0]).toStartWith(ASCII_MARK);
	});

	test("native rendering draws the line as nodes, with no lane view or animation timer", () => {
		vi.useFakeTimers();
		setNativeRenderingForTest(true);
		const lane = laneSetup();
		lane.show(laneRun());
		// The factory returned a node tree, not rows, so there is nothing for a lane picture to be drawn into.
		expect(lane.host.widgets.size).toBe(0);
		expect(lane.host.nodes.size).toBe(1);
		expect(flatText(nativeDrawn(lane.host, 120))).toContain(RUN_APPEARANCE.working.label);
		expect(vi.getTimerCount()).toBe(1);
		lane.show(laneRun({ turns: 2 }), "verifying");
		expect(flatText(nativeDrawn(lane.host, 120))).toContain(RUN_APPEARANCE.verifying.label);
		expect(vi.getTimerCount()).toBe(1);
	});

	test("the row count follows the drawing: resizing, narrowing, the preset or the switch change it, and it is never padded", () => {
		vi.useFakeTimers();
		let on = true;
		const lane = laneSetup({ rows: 40, switch: () => on });
		lane.show(laneRun());
		const draw = (columns: number): readonly string[] => {
			const rows = lane.component().render(columns);
			expect(rows.every(row => visibleWidth(row) <= columns)).toBe(true);
			// Whatever the drawing, no row is blank, and the widget reports exactly the rows it returned.
			expect(rows.every(row => row !== "")).toBe(true);
			expect(liveWidgetRows()).toBe(rows.length);
			return rows;
		};
		expect(draw(120)).toHaveLength(LANE_RUN_ROWS);
		// Shorter window, still tall enough: the picture, the same rows.
		lane.host.terminal.rows = 24;
		expect(plain(draw(120))[1]!.trim()).not.toBe("");
		expect(draw(120)).toHaveLength(LANE_RUN_ROWS);
		// Too short for lane mode: the two rows of the single line, nothing under them.
		lane.host.terminal.rows = 12;
		const short = draw(120);
		expect(short).toHaveLength(2);
		expect(plain(short)[0]).toMatch(RADAR_ROW);
		expect(plain(short)[1]).toStartWith("›");
		lane.host.terminal.rows = 40;
		expect(draw(120)).toHaveLength(LANE_RUN_ROWS);
		// Narrow: the compact line alone, which still names the missing declared results.
		const narrow = draw(50);
		expect(narrow).toHaveLength(1);
		expect(plain(narrow)[0]).toContain(NO_DECLARED_RESULTS);
		expect(draw(0)).toEqual([]);
		expect(liveWidgetRows()).toBe(0);
		// The switch off mid-run, then on again.
		on = false;
		lane.show(laneRun());
		const off = draw(120);
		expect(off).toHaveLength(2);
		expect(plain(off)[0]).toMatch(RADAR_ROW);
		on = true;
		lane.show(laneRun());
		expect(plain(draw(120))[0]).not.toMatch(RADAR_ROW);
		expect(draw(120)).toHaveLength(LANE_RUN_ROWS);
		// The ASCII preset mid-run: the line without braille, two rows.
		useAscii();
		const ascii = draw(120);
		expect(ascii).toHaveLength(2);
		expect(plain(ascii)[0]).toStartWith(ASCII_MARK);
		expect(plain(ascii).join("\n")).not.toMatch(/[⠁-⣿]/);
		setCurrentTheme(defaultTheme as ReturnType<typeof loadThemeSync>);
		expect(draw(100)).toHaveLength(LANE_RUN_ROWS);
	});

	test("the count does not move while the picture animates, only when the plan, the cap or the drawing does", () => {
		vi.useFakeTimers();
		const lane = laneSetup({ rows: 40 });
		lane.show(laneRun());
		const counts = new Set<number>();
		for (let step = 0; step < 40; step++) {
			lane.clock.now += 400;
			counts.add(lane.component().render(120).length);
		}
		expect([...counts]).toEqual([LANE_RUN_ROWS]);
	});

	test("a run that starts in the single line grows into the view when it fits, and shrinks back when it does not", () => {
		const lane = laneSetup({ rows: 40 });
		lane.show(laneRun());
		const narrow = lane.component().render(50);
		expect(narrow.length).toBeLessThanOrEqual(2);
		expect(lane.component().render(120)).toHaveLength(LANE_RUN_ROWS);
		expect(lane.component().render(50).length).toBeLessThanOrEqual(2);
		lane.host.terminal.rows = 90;
		expect(lane.component().render(120)).toHaveLength(LANE_RUN_ROWS);
	});

	test("every lane row is exactly the terminal's width, with wide characters, emoji and bidi controls in lane names, in both colour modes", () => {
		const names = [LONG_LANE, "✅ tests", "⚡fast-path", "⭐core", "docs ✨", "rtl\u202ename\u2066x\u2069", "👍🏽 ok\u200b\ufeff", "🇰🇷 지역"];
		const base = laneRun();
		const run: RunRecord = {
			...base,
			plan: { ...base.plan!, lanes: names.map(name => ({ name, kind: "code" as const, role: "implementer" })) },
			agents: names.map((_, at) => agentEntry({ id: `w${at}`, state: "running", startedAt: NOW - 120_000, lastActivityAt: NOW - 1_000 })),
			spawns: names.map((name, at) => spawnRecord({ spawnKey: `w${at}`, lane: name })),
		};
		for (const depth of ["truecolor", "256"] as const) {
			setCurrentTheme(loadThemeSync("dark", { depth }));
			for (const columns of [60, 63, 80, 89, 100, 117, 120]) {
				const lane = laneSetup({ rows: 60 });
				lane.show(run);
				const rows = lane.component().render(columns);
				// The status row, the trunk and one row for each lane.
				expect(rows).toHaveLength(names.length + 2);
				expect(visibleWidth(rows[0]!)).toBeLessThanOrEqual(columns);
				expect(rows.slice(1).map(row => visibleWidth(row))).toEqual(rows.slice(1).map(() => columns));
				expect(rows.join("\n")).toMatch(depth === "256" ? /\x1b\[38;5;\d+m/ : /\x1b\[38;2;\d+;\d+;\d+m/);
				// A direction override in a name never reaches the terminal.
				expect(rows.join("\n")).not.toMatch(/[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/);
				lane.live.clear();
			}
		}
		const lane = laneSetup({ rows: 60 });
		lane.show(run);
		const text = plain(lane.component().render(120)).join("\n");
		for (const shown of ["✅ tests", "⚡fast-path", "⭐core", "docs ✨", "rtlnamex", "👍🏽 ok", "🇰🇷 지역"]) expect(text).toContain(shown);
	});

	test("the animation ticks at 85 ms, 120 ms over SSH, and about four frames a second while it only breathes", () => {
		vi.useFakeTimers();
		delete process.env.SSH_CONNECTION;
		delete process.env.SSH_TTY;
		const ticks = (phase: RunPhase, ms: number, env?: string): number => {
			if (env !== undefined) process.env[env] = "1";
			const lane = laneSetup();
			lane.show(laneRun(), phase);
			if (phase === "waiting-user") lane.clock.now += SETTLE_MS;
			lane.component().render(120);
			expect(vi.getTimerCount()).toBe(2);
			const before = lane.host.requestCount();
			vi.advanceTimersByTime(ms);
			const seen = lane.host.requestCount() - before;
			lane.live.clear();
			expect(vi.getTimerCount()).toBe(0);
			if (env !== undefined) delete process.env[env];
			return seen;
		};
		expect(ticks("working", 1_020)).toBe(12);
		expect(ticks("working", 1_020, "SSH_CONNECTION")).toBe(8);
		expect(ticks("working", 1_020, "SSH_TTY")).toBe(8);
		const slow = ticks("waiting-user", 1_000);
		expect(slow).toBeGreaterThanOrEqual(3);
		expect(slow).toBeLessThanOrEqual(5);
	});

	test("a still picture does not repaint for motion; activity adds only one animation timer", () => {
		vi.useFakeTimers();
		const lane = laneSetup();
		lane.show(settledRun(), "between-rounds");
		lane.component().render(120);
		expect(vi.getTimerCount()).toBe(1);
		const quiet = lane.host.requestCount();
		vi.advanceTimersByTime(5_000);
		expect(lane.host.requestCount()).toBe(quiet);

		lane.show(laneRun(), "working");
		expect(vi.getTimerCount()).toBe(2);
		lane.component().render(120);
		lane.show(laneRun({ turns: 2 }), "working");
		lane.component().render(120);
		expect(vi.getTimerCount()).toBe(2);

		// Waiting for the user slows it down but keeps the one timer.
		lane.show(laneRun(), "waiting-user");
		// The events of the moment before the wait play out at full pace first.
		expect(vi.getTimerCount()).toBe(2);
		lane.clock.now += SETTLE_MS;
		lane.component().render(120);
		expect(vi.getTimerCount()).toBe(2);
		const slowFrom = lane.host.requestCount();
		vi.advanceTimersByTime(1_000);
		expect(lane.host.requestCount() - slowFrom).toBeLessThanOrEqual(6);

		// And back to the full pace.
		lane.show(laneRun(), "working");
		lane.component().render(120);
		const fullFrom = lane.host.requestCount();
		vi.advanceTimersByTime(1_000);
		expect(lane.host.requestCount() - fullFrom).toBeGreaterThanOrEqual(10);

		lane.show(settledRun(), "between-rounds");
		// Only the animation timer while the last events play out: no worker runs, so no lane has a quiet deadline to
		// wake for, and the run's elapsed minute schedules no wake of its own.
		expect(vi.getTimerCount()).toBe(1);
		lane.clock.now += SETTLE_MS;
		lane.component().render(120);
		expect(vi.getTimerCount()).toBe(1);
		const stopped = lane.host.requestCount();
		vi.advanceTimersByTime(5_000);
		expect(lane.host.requestCount()).toBe(stopped);
	});

	test("a resting stage wakes for the blink edges and does not tick between them", () => {
		vi.useFakeTimers();
		const lane = laneSetup();
		const run = settledRun();
		const start = Date.parse(run.startedAt);
		let cycle = Math.ceil((lane.clock.now - start) / 3_400) * 3_400;
		if (cycle % 60_000 >= 56_600) cycle += 3_400;
		lane.clock.now = start + cycle;
		lane.show(run, "between-rounds");
		const art = () => plain(lane.component().render(120).slice(1, 5)).map(row => row.slice(0, 28));
		const open = art();
		expect(vi.getTimerCount()).toBe(1);
		const before = lane.host.requestCount();
		const advance = (ms: number): void => {
			lane.clock.now += ms;
			vi.advanceTimersByTime(ms);
		};
		advance(3_000);
		expect(lane.host.requestCount()).toBe(before);
		advance(140);
		expect(lane.host.requestCount()).toBe(before + 1);
		expect(art()).not.toEqual(open);
		advance(260);
		expect(lane.host.requestCount()).toBe(before + 2);
		expect(art()).toEqual(open);
	});

	test("with motion off the picture is still, with its colours; turning it on starts only the animation timer", async () => {
		vi.useFakeTimers();
		const settings = Settings.isolated({ "tui.motion": "none" });
		const lane = laneSetup({ settings });
		lane.show(laneRun());
		const first = lane.component().render(120);
		expect(vi.getTimerCount()).toBe(1);
		const requests = lane.host.requestCount();
		vi.advanceTimersByTime(5_000);
		expect(lane.host.requestCount()).toBe(requests);
		expect(lane.component().render(120)).toEqual(first);
		expect(first.some(row => row.includes("\x1b["))).toBe(true);
		expect(vi.getTimerCount()).toBe(1);

		// Motion back on: the timer comes back without another update, and the widget asks for a repaint.
		setSetting(settings, "tui.motion", "full");
		await settled();
		expect(vi.getTimerCount()).toBe(2);
		expect(lane.host.requestCount()).toBeGreaterThan(requests);
		setSetting(settings, "tui.motion", "reduced");
		await settled();
		expect(vi.getTimerCount()).toBe(1);
		// A disabled shimmer is the same switch for the lane view.
		setSetting(settings, "tui.motion", "full");
		setSetting(settings, "display.shimmer", "disabled");
		await settled();
		expect(vi.getTimerCount()).toBe(1);
	});

	test("a static terminal repaints when a worker goes quiet; an elapsed minute is no wake", () => {
		vi.useFakeTimers();
		const lane = laneSetup({ settings: Settings.isolated({ "tui.motion": "none" }) });
		lane.show(laneRun(), "workers");
		const component = lane.component();
		expect(plain(component.render(160))[0]).not.toMatch(/\d분/u);
		expect(plain(component.render(160)).join("\n")).not.toContain("조용");
		const before = lane.host.requestCount();
		lane.clock.now += 59_000;
		vi.advanceTimersByTime(59_000);
		expect(lane.host.requestCount()).toBe(before + 1);
		expect(plain(component.render(160)).join("\n")).toContain("조용");
		// The run's fourth minute begins a second later: nothing on screen reads the clock, so nothing repaints.
		lane.clock.now += 2_000;
		vi.advanceTimersByTime(2_000);
		expect(lane.host.requestCount()).toBe(before + 1);
		expect(plain(component.render(160))[0]).not.toMatch(/\d분/u);
	});

	test("no colour emits no escapes, and 16 colours keep actionable text instead of 256-colour graphics", () => {
		vi.useFakeTimers();
		const lane = laneSetup();
		lane.show(laneRun({ costUsd: 5, budget: { perRunUsd: 5, onExceed: "block-spawns" } }), "workers");
		process.env.NO_COLOR = "1";
		const mono = lane.component().render(120).join("\n");
		expect(mono).toContain("예산 한도 도달 · 새 배치 차단");
		expect(mono).not.toMatch(/\x1b|[▀\u2800-\u28ff]/u);
		delete process.env.NO_COLOR;
		setCurrentTheme(loadThemeSync("dark", { depth: "16" }));
		const low = lane.component().render(120).join("\n");
		expect(low).toContain("예산 한도 도달 · 새 배치 차단");
		expect(low).not.toMatch(/\x1b\[(?:38|48);[25];|▀/u);
	});

	test("the durable close plays briefly without leaving a widget after a session switch", () => {
		vi.useFakeTimers();
		const lane = laneSetup();
		const run = settledRun();
		lane.show(run, "stopping");
		lane.component().render(120);
		const idle = vi.fn();
		lane.live.finish(lane.host.ctx, { ...run, status: "stopped", endedAt: iso(lane.clock.now) }, idle);
		expect(idle).not.toHaveBeenCalled();
		expect(lane.live.settleIdle()).toBe(false);
		lane.clock.now += 4_000;
		vi.advanceTimersByTime(4_000);
		expect(idle).toHaveBeenCalledTimes(1);
		expect(lane.host.widgets.size).toBe(0);

		lane.show(run, "working");
		lane.component().render(120);
		lane.live.finish(lane.host.ctx, { ...run, status: "stopped", endedAt: iso(lane.clock.now) }, idle);
		lane.live.beginSession();
		vi.advanceTimersByTime(6_000);
		expect(idle).toHaveBeenCalledTimes(1);
		expect(lane.host.widgets.size).toBe(0);
	});

	test("no timer survives dispose, a replaced host, the end of the run or a switch to the single line's still phases", () => {
		vi.useFakeTimers();
		const lane = laneSetup();
		lane.show(laneRun());
		const first = lane.component();
		first.render(120);
		expect(vi.getTimerCount()).toBe(2);
		first.dispose?.();
		expect(vi.getTimerCount()).toBe(0);
		expect(first.render(120)).toEqual([]);
		const requests = lane.host.requestCount();
		vi.advanceTimersByTime(2_000);
		expect(lane.host.requestCount()).toBe(requests);

		// The host removed the widget: the next show installs a fresh one, with one timer.
		lane.show(laneRun());
		const second = lane.component();
		expect(second).not.toBe(first);
		second.render(120);
		expect(vi.getTimerCount()).toBe(2);

		const replacement = widgetHost();
		lane.live.show(replacement.ctx, laneRun(), "working");
		expect(vi.getTimerCount()).toBe(0);
		const third = replacement.widgets.get(LIVE_WIDGET_KEY)!;
		third.render(120);
		expect(vi.getTimerCount()).toBe(2);
		const before = lane.host.requestCount() + replacement.requestCount();
		lane.live.clear();
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(2_000);
		expect(lane.host.requestCount() + replacement.requestCount()).toBe(before);
		expect(replacement.widgets.size).toBe(0);
	});

	test("animation time continues where it stopped when the timer restarts; it never jumps by the idle gap", () => {
		vi.useFakeTimers();
		const lane = laneSetup();
		const times: number[] = [];
		const spy = spyOn(frameModule, "laneViewFrame").mockImplementation((snapshot, cols, t, options) => {
			times.push(t);
			return realLaneViewFrame(snapshot, cols, t, options);
		});
		try {
			lane.show(laneRun());
			const component = lane.component();
			component.render(120);
			for (const step of [85, 85, 85]) {
				lane.clock.now += step;
				vi.advanceTimersByTime(step);
				component.render(120);
			}
			const reached = times.at(-1)!;
			expect(times[0]).toBe(0);
			expect(reached).toBe(255);

			// Everything settles: no animation timer, but wall time can advance ten minutes.
			lane.show(settledRun(), "between-rounds");
			lane.clock.now += SETTLE_MS;
			component.render(120);
			expect(vi.getTimerCount()).toBe(1);
			expect(times.at(-1)).toBe(reached);
			lane.clock.now += 600_000;
			component.render(120);
			lane.show(laneRun({}, lane.clock.now), "working");
			expect(vi.getTimerCount()).toBe(2);
			times.length = 0;
			component.render(120);
			expect(times.at(-1)).toBe(reached);
			lane.clock.now += 85;
			vi.advanceTimersByTime(85);
			component.render(120);
			expect(times.at(-1)).toBe(reached + 85);
		} finally {
			spy.mockRestore();
		}
	});

	test("a stalled event loop moves the animation by a bounded step, not by the whole stall", () => {
		vi.useFakeTimers();
		const lane = laneSetup();
		const times: number[] = [];
		const spy = spyOn(frameModule, "laneViewFrame").mockImplementation((snapshot, cols, t, options) => {
			times.push(t);
			return realLaneViewFrame(snapshot, cols, t, options);
		});
		try {
			lane.show(laneRun());
			lane.component().render(120);
			lane.clock.now += 30_000;
			lane.component().render(120);
			expect(times.at(-1)!).toBeLessThanOrEqual(1_000);
		} finally {
			spy.mockRestore();
		}
	});

	test("the switch changes the drawing at once, in both directions, and repaints", () => {
		vi.useFakeTimers();
		let on = true;
		const lane = laneSetup({ switch: () => on });
		lane.show(laneRun());
		expect(plain(lane.component().render(120))[0]).not.toMatch(RADAR_ROW);
		const requests = lane.host.requestCount();

		on = false;
		lane.show(laneRun());
		expect(lane.host.requestCount()).toBeGreaterThan(requests);
		const line = lane.component().render(120);
		expect(plain(line)[0]).toStartWith(liveHeader("working"));
		expect(plain(line)[0]).toMatch(RADAR_ROW);
		// The radar row and the run's lookup notice below it. The radar's animation is the one timer: a lane's quiet
		// deadline and the stage's blink are woken for only while the lanes are drawn.
		expect(line).toHaveLength(2);
		expect(vi.getTimerCount()).toBe(1);

		on = true;
		lane.show(laneRun());
		const again = lane.component().render(120);
		expect(plain(again)[0]).not.toMatch(RADAR_ROW);
		expect(plain(again)[1]!.trim()).not.toBe("");
		expect(vi.getTimerCount()).toBe(2);
	});

	test("turning the view on mid-run draws the lanes from what the timeline recorded, as if it had been on all along", () => {
		const settings = Settings.isolated({ "tui.motion": "none" });
		/** The record at a moment: both workers run, then `Api` settles and `Ui` keeps going. */
		const recordAt = (moment: number): RunRecord => {
			const run = laneRun({}, moment);
			if (moment === NOW) return run;
			return { ...run, agents: (run.agents ?? []).map(agent => (agent.id === "Api" ? { ...agent, state: "idle" } : agent)) };
		};
		const play = (on: () => boolean, turnOn: () => void): readonly string[] => {
			const lane = laneSetup({ switch: on, settings });
			lane.show(recordAt(NOW));
			lane.component().render(120);
			lane.clock.now = NOW + 40_000;
			lane.show(recordAt(lane.clock.now));
			lane.clock.now = NOW + 80_000;
			turnOn();
			lane.show(recordAt(lane.clock.now));
			return lane.component().render(120);
		};
		let late = false;
		const mid = play(() => late, () => {
			late = true;
		});
		const always = play(() => true, () => undefined);
		expect(mid).toHaveLength(LANE_RUN_ROWS);
		expect(plain(mid).join("\n")).toContain("Api");
		expect(mid).toEqual(always);
	});

	test("a new run gets a new timeline: nothing of the earlier run's history reaches its picture", () => {
		const settings = Settings.isolated({ "tui.motion": "none" });
		const second = (): RunRecord =>
			laneRun({
				runId: "run-second",
				startedAt: iso(NOW - 10_000),
				plan: { submittedAt: iso(NOW - 9_000), workers: { implementer: 1 }, lanes: [{ name: "Zed", kind: "code", role: "implementer" }] },
				agents: [agentEntry({ id: "Zed", state: "running", startedAt: NOW - 5_000, lastActivityAt: NOW - 500 })],
				spawns: [spawnRecord({ spawnKey: "Zed", lane: "Zed" })],
			});
		const reused = laneSetup({ settings });
		reused.show(laneRun());
		reused.component().render(120);
		reused.clock.now += 20_000;
		reused.show(second());
		const fresh = laneSetup({ settings });
		fresh.clock.now = reused.clock.now;
		fresh.show(second());
		const rows = reused.component().render(120);
		expect(plain(rows).join("\n")).toContain("Zed");
		expect(plain(rows).join("\n")).not.toContain("Api");
		expect(rows).toEqual(fresh.component().render(120));
	});
});

describe("a waiting run in the live widget", () => {
	const wait = { since: "2026-11-20T09:02:00.000Z", cause: "stalled" as const, round: 1 };

	test("folds the lane view to one compact row and keeps the timeline for the next turn", () => {
		vi.useFakeTimers();
		const lane = laneSetup();
		const run = laneRun({ waiting: wait });
		lane.show(run, "between-rounds");
		const tracks = lane.live.laneTracks(run.runId);
		expect(tracks?.length).toBe(4);
		const rows = plain(lane.component().render(120));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toStartWith(`${STORM_MARK} · 지시 대기`);
		// The next turn draws the same timeline again: the fold threw no lane away.
		lane.show(laneRun(), "workers");
		const next = plain(lane.component().render(120));
		expect(next.length).toBeGreaterThan(1);
		expect(next.join("\n")).toContain("Api");
		lane.live.clear();
	});

	test("a wait while workers run keeps the picture and only adds 지시 대기", () => {
		const lane = laneSetup();
		lane.show(laneRun({ waiting: wait }), "workers");
		const rows = plain(lane.component().render(120));
		expect(rows.length).toBeGreaterThan(1);
		expect(rows[0]).toStartWith(`${STORM_MARK} · 워커 작업 중 · 지시 대기`);
		lane.live.clear();
	});

	test("the cause is named beside 지시 대기, and a review ask takes the stalled wait's place", () => {
		const lane = laneSetup();
		const base = laneRun();
		const head = (over: Partial<LiveRunRecord>): string => {
			lane.show({ ...base, ...over }, "between-rounds");
			return plain(lane.component().render(120))[0]!;
		};
		expect(head({ waiting: { ...wait, cause: "interrupt" } })).toContain("지시 대기 · 중단됨");
		expect(head({ waiting: { ...wait, cause: "blocked" }, results: [{ id: "api", lane: "docs", state: "pending", remedy: "blocked" }] })).toContain(
			"지시 대기 · 차단 1 · /storm status",
		);
		expect(head({ waiting: { ...wait, cause: "stalled" }, results: [{ id: "rev", lane: "docs", state: "reviewable" }] })).toContain("지시 대기 · 리뷰 필요 1");
		// An accepted row still waits on the run's review; only the controller's count can say so (4.3절 (다)).
		expect(head({ waiting: { ...wait, cause: "stalled" }, results: [{ id: "rev", lane: "docs", state: "accepted" }], reviewNeeded: 1 })).toContain("지시 대기 · 리뷰 필요 1");
		lane.live.clear();
	});

	test("a round in flight is a chip of the first row, from the second round on and hidden by nothing else", () => {
		const lane = laneSetup();
		const base = laneRun();
		const head = (over: { runRound?: number; maxRounds?: number }): string => {
			lane.show({ ...base, ...over }, "verifying");
			return plain(lane.component().render(120))[0]!;
		};
		// 6.1절: Storm이 보낸 라운드가 도는 동안 그 라운드가 보인다. A hidden round (6.5절) leaves no other trace.
		expect(head({ runRound: 3 })).toContain("라운드 3/4");
		const unbounded: LiveRunRecord = { ...base, runRound: 2 };
		delete unbounded.maxRounds;
		lane.show(unbounded, "verifying");
		expect(plain(lane.component().render(120))[0]!).toContain("라운드 2");
		// The first turn and a user's own turn are no round: nothing to name.
		expect(head({ runRound: 1 })).not.toContain("라운드");
		expect(head({})).not.toContain("라운드");
		// A narrow row keeps the phase and drops the calm round chip rather than a state worth acting on.
		const narrow = plain(lane.component().render(40))[0]!;
		expect(visibleWidth(narrow)).toBeLessThanOrEqual(40);
		lane.live.clear();
	});

	test("a dialog inside a turn is not the wait: the picture stays", () => {
		const lane = laneSetup();
		lane.show(laneRun({ waiting: wait }), "waiting-user");
		const rows = plain(lane.component().render(120));
		expect(rows.length).toBeGreaterThan(1);
		expect(rows[0]).toStartWith(`${STORM_MARK} · ${RUN_APPEARANCE["waiting-user"].label}`);
		expect(rows[0]).not.toContain("지시 대기");
		lane.live.clear();
	});

	test("the single-line host folds the same way", () => {
		const host = widgetHost();
		const live = liveForTest();
		live.show(host.ctx, laneRun({ waiting: wait }), "between-rounds");
		const rows = plain(host.widgets.get(LIVE_WIDGET_KEY)!.render(120));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toStartWith(`${STORM_MARK} · 지시 대기`);
		live.clear();
	});
});

// ---- Mounted in the real test terminal --------------------------------------------------------------------------

describe("the live run widget mounted in the host's terminal", () => {
	/** A context whose widget slot mounts the factory on pi-tui's test terminal, as the dock does. */
	function mounted(options: { rows?: number; columns?: number; native?: boolean } = {}) {
		const views: Array<ReturnType<typeof mountWidget>> = [];
		const ui = {
			setStatus: () => undefined,
			setWidget(_key: string, content: unknown) {
				if (content === undefined) return void views.splice(0).forEach(view => view.dispose());
				views.push(mountWidget(content as ExtensionUiFactory, { columns: 100, rows: 40, ...options }));
			},
		};
		const ctx = { mode: "tui", hasUI: true, agent: { kind: "main", id: "main", name: "main" }, ui } as unknown as ExtensionContext;
		return { ctx, view: () => views.at(-1)! };
	}

	test("the lane view paints at the host's size and a requested render repaints it with the new record", () => {
		vi.useFakeTimers();
		const host = mounted({ rows: 40, columns: 100 });
		const live = liveForTest();
		const lane = new LiveStatus({ now: () => NOW });
		activeWidgets.push(lane);
		lane.show(host.ctx, laneRun());
		const screen = host.view().screen();
		expect(screen[0]).toStartWith(STORM_MARK);
		expect(screen.filter(row => row.trim() !== "").length).toBeGreaterThan(2);
		expect(screen.some(row => row.includes("Api"))).toBe(true);
		expect(host.view().renderRequests()).toBe(0);

		// The picture asks for its own repaints while it moves; nothing but the widget's timer drives it.
		vi.advanceTimersByTime(300);
		expect(host.view().renderRequests()).toBeGreaterThan(0);
		lane.show(host.ctx, laneRun({ costUsd: 4, budget: WARN_BUDGET }));
		host.view().tick(0);
		expect(host.view().text()).toContain("예산 경고");
		live.clear();
		lane.clear();
		expect(vi.getTimerCount()).toBe(0);
	});

	test("the single line paints at the host's width, under the 60 columns and 18 rows of the lane view", () => {
		vi.useFakeTimers();
		for (const [rows, columns] of [[40, 50], [16, 120]] as const) {
			const host = mounted({ rows, columns });
			const live = new LiveStatus({ now: () => NOW });
			activeWidgets.push(live);
			live.show(host.ctx, RUN);
			const screen = host.view().screen();
			expect(screen[0]).toStartWith(STORM_MARK);
			expect(screen.length).toBeLessThanOrEqual(2);
			live.clear();
		}
	});

	test("a window resize under the mounted widget changes the drawing without a request from Storm", () => {
		vi.useFakeTimers();
		const host = mounted({ rows: 40, columns: 100 });
		const live = new LiveStatus({ now: () => NOW });
		activeWidgets.push(live);
		live.show(host.ctx, laneRun());
		const tall = host.view().screen();
		expect(tall.filter(row => row.trim() !== "").length).toBeGreaterThan(2);
		host.view().resize(100, 12);
		// Too short for the lane view now: the single line alone, nothing blank under it.
		const short = host.view().screen();
		expect(short[0]).toMatch(RADAR_ROW);
		expect(short.length).toBeLessThanOrEqual(2);
		expect(short.every(row => row.trim() !== "")).toBe(true);
		host.view().resize(100, 40);
		expect(host.view().screen()[0]).not.toMatch(RADAR_ROW);
	});

	test("a theme switch repaints the mounted widget by itself, and the mark follows the symbol preset", () => {
		vi.useFakeTimers();
		const host = mounted({ rows: 40, columns: 100 });
		const live = new LiveStatus({ now: () => NOW, laneView: () => false });
		activeWidgets.push(live);
		live.show(host.ctx, RUN);
		expect(host.view().screen()[0]).toStartWith(STORM_MARK);
		useAscii();
		host.view().tick(0);
		expect(host.view().screen()[0]).toStartWith(ASCII_MARK);
		useDefaultTheme();
		host.view().tick(0);
		expect(host.view().screen()[0]).toStartWith(STORM_MARK);
	});

	test("a native host draws the line from nodes: the header, the shimmer track and the chips", () => {
		const host = mounted({ rows: 40, columns: 100, native: true });
		setNativeRenderingForTest(true);
		const live = new LiveStatus({ now: () => NOW });
		activeWidgets.push(live);
		live.show(host.ctx, RUN);
		const text = host.view().text();
		expect(text).toContain(STORM_MARK);
		expect(text).toContain(RUN_APPEARANCE.working.label);
		live.show(host.ctx, ALERT);
		host.view().tick(0);
		expect(host.view().text()).toContain("워커 중단 1");
		expect(host.view().text()).toContain("예산 초과");
	});
});
