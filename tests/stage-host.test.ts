/**
 * The lane view's T1 stage on the host's real terminal driver, image store and frame writer (in memory), read back
 * through a small screen model (`vt.ts`). `bun test` has no terminal on stdout, so every other test draws the braille
 * stage: this file is the only one that reaches the role painter, the image rows, the still picture and the take-down.
 *
 * Terminals: WezTerm (kitty direct placements) and iTerm2 (OSC 1337) give image rows that measure 0 cells; Ghostty gives
 * placeholder cells. None of it has been seen on those terminals: the bytes are what the host writes for them.
 */
import { afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSurface, isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import { driverImages, TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { Emitter, MemoryStdin } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { h, loadTerminalFacts, registerRolePainters, signal } from "../src/tui/kit.ts";
import type { RunRecord } from "../src/types.ts";
import type { RunPhase } from "../src/view/appearance.ts";
import { stageColumns } from "../src/view/lane/frame.ts";
import { LiveStatus } from "../src/view/live.ts";
import { agentEntry, runRecord, spawnRecord } from "./fixtures.ts";
import { extensionTheme } from "./tui-host.ts";
import { Vt } from "./vt.ts";

const NOW = Date.parse("2026-11-20T09:03:00Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const ROWS = 40;
/** The environment variables that decide the tier or the image rows; a developer's own values must not. */
const ENV = ["TERM_PROGRAM", "TERM", "COLORTERM", "NO_COLOR", "SSH_CONNECTION", "SSH_TTY", "TMUX", "KITTY_WINDOW_ID", "PI_FORCE_IMAGE_PROTOCOL", "PI_KITTY_PLACEHOLDERS", "PI_NO_KITTY_PLACEHOLDERS"];

/** `count` implementer lanes with a running worker each (readers and writers: the octopus). */
function laneRun(count: number, over: Partial<RunRecord> = {}): RunRecord {
	const names = Array.from({ length: count }, (_, at) => `Lane${at}`);
	return runRecord({
		runId: "run-stage",
		status: "running",
		startedAt: iso(NOW - 180_000),
		turns: 1,
		maxRounds: 4,
		plan: { submittedAt: iso(NOW - 170_000), workers: { implementer: count }, lanes: names.map(name => ({ name, kind: "code" as const, role: "implementer" })) },
		agents: names.map(id => agentEntry({ id, state: "running", startedAt: NOW - 120_000, lastActivityAt: NOW - 1_000 })),
		spawns: names.map(name => spawnRecord({ spawnKey: name, lane: name })),
		...over,
	});
}

/**
 * `laneRun(4)` with ten declared results on Lane0, none met yet: its status `작업 중 0/10` fills the graph's 12-cell
 * right column to its last cell, the one cell a host's erase must never reach.
 */
function fullColumnRun(): RunRecord {
	const results = Array.from({ length: 10 }, (_, at) => ({ id: `r${at}`, kind: "answer" as const, criterion: `answer ${at}` }));
	const run = laneRun(4);
	return {
		...run,
		plan: { ...run.plan!, lanes: run.plan!.lanes.map(lane => (lane.name === "Lane0" ? { ...lane, results } : lane)) },
		results: results.map(result => ({ id: result.id, lane: "Lane0", state: "pending" as const })),
	};
}

class Stdout extends Emitter {
	readonly isTTY = true;
	constructor(public columns: number, public rows: number) {
		super();
	}
}

interface Rig {
	live: LiveStatus;
	vt: Vt;
	clock: { t: number };
	view: { on: boolean };
	/** What the widget mounted as: the image path needs a node. */
	mounted: () => "node" | "rows" | undefined;
	/** Renders asked for through the widget's own host (`requestRender`). */
	requests: () => number;
	/** Shows the run after `ms` more on the clock and paints; returns the bytes the terminal got since the last call. */
	show: (run: RunRecord, phase?: RunPhase, options?: { ms?: number; editing?: boolean; settings?: Settings }) => string;
	/** Paints without a record update; the bytes since the last call. */
	paint: (ms?: number) => string;
	size: (columns: number, rows: number) => void;
	/** Rows above the widget (the editor), to move it on screen. */
	above: (rows: string[]) => void;
	/** Ends the status, the backend and the driver (the driver holds the process's terminal until then). */
	stop: () => Promise<void>;
}

const rigs: Array<() => Promise<void>> = [];
const saved = { tty: Object.getOwnPropertyDescriptor(process.stdout, "isTTY"), env: new Map<string, string | undefined>() };

/** The real `LiveStatus` widget in a dock that the host's backend paints through its real driver into a `Vt`. */
async function rig(
	program: "WezTerm" | "iTerm.app" | "ghostty" | "kitty" | "ssh256",
	columns: number,
	Status: typeof LiveStatus = LiveStatus,
	cellReport = "",
): Promise<Rig> {
	const env: Record<string, string> = program === "ssh256"
		? { TERM: "xterm-256color", SSH_TTY: "/dev/pts/9" }
		: { TERM_PROGRAM: program, TERM: "xterm-256color", COLORTERM: "truecolor" };
	for (const name of ENV) delete process.env[name];
	Object.assign(process.env, env);
	Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
	const vt = new Vt(columns, ROWS);
	let bytes = "";
	const stdin = new MemoryStdin();
	const stdout = new Stdout(columns, ROWS);
	let probed = false;
	const driver = createTerminalDriver({
		env,
		platform: "darwin",
		conpty: false,
		tmux: () => null,
		sink: {
			write: (data: string) => {
				if (data.includes("\x1b[6n")) probed = true;
				bytes += data;
				vt.feed(data);
			},
			flush: () => Promise.resolve(),
		},
		stdin,
		stdout,
		events: new Emitter(),
	} as unknown as Parameters<typeof createTerminalDriver>[0]);
	const started = driver.start();
	stdin.emit("data", Buffer.from(`${cellReport}\x1b[?62c\x1b[?62c\x1b[?62c`));
	for (let turn = 0; !probed; turn++) {
		if (turn > 1000) throw new Error("the driver never queried the cursor position");
		await Promise.resolve();
	}
	stdin.emit("data", Buffer.from("\x1b[1;1R"));
	await started;

	const clock = { t: NOW };
	const view = { on: true };
	const live = new Status({ now: () => clock.t, laneView: () => view.on });
	const size = signal({ columns, rows: ROWS });
	const slot = signal<UiNode | undefined>(undefined);
	const above = signal<string[]>([]);
	let mounted: "node" | "rows" | undefined;
	let requests = 0;
	const uiHost = { requestRender: () => void requests++, size: () => size(), suspend: <R>(run: () => Promise<R>): Promise<R> => run() };
	const ui = {
		setStatus() {},
		setWidget(_key: string, content: unknown) {
			slot.peek()?.dispose();
			if (content === undefined) {
				slot.set(undefined);
				return;
			}
			const built = (content as (host: typeof uiHost, theme: unknown) => unknown)(uiHost, extensionTheme(currentTheme()));
			if (isUiNode(built)) {
				mounted = "node";
				slot.set(built);
			} else {
				mounted = "rows";
				const rows = built as { render(width: number): readonly string[] };
				slot.set(h("canvas", { paint: (width: number) => rows.render(width) }));
			}
		},
	};
	const ctx = { mode: "tui", hasUI: true, agent: { kind: "main", id: "main", name: "main" }, ui } as unknown as ExtensionContext;
	const root = h("col", { gap: "none" }, () => [h("canvas", { paint: () => above() }), slot()].filter(node => node !== undefined));
	const surface = createSurface(() => ({ dock: root }));
	const backend = new TermBackend({
		surface,
		driver,
		theme: () => currentTheme(),
		images: driverImages(driver.images, () => driver.capabilities),
		frameInterval: 0,
		clock: signal(0),
	} as unknown as ConstructorParameters<typeof TermBackend>[0]);
	backend.start();
	backend.renderNow();
	const taken = (): string => {
		const out = bytes;
		bytes = "";
		return out;
	};
	taken();
	let stopped = false;
	const stop = async (): Promise<void> => {
		if (stopped) return;
		stopped = true;
		live.clear();
		backend.stop();
		surface.dispose();
		await driver.stop();
	};
	rigs.push(stop);
	return {
		live,
		vt,
		clock,
		view,
		mounted: () => mounted,
		requests: () => requests,
		show(run, phase = "working", options = {}) {
			clock.t += options.ms ?? 100;
			const shown = (): boolean => live.show(ctx, run, phase, undefined, { directorEditing: options.editing === true });
			if (options.settings === undefined) shown();
			else withActiveSettings(options.settings, shown);
			backend.renderNow();
			return taken();
		},
		paint(ms = 0) {
			clock.t += ms;
			backend.renderNow();
			return taken();
		},
		size(nextColumns, nextRows) {
			size.set({ columns: nextColumns, rows: nextRows });
		},
		above: rows => above.set(rows),
		stop,
	};
}

/** The role painter and the terminal's facts load asynchronously the first time a load makes a status. */
async function painterLoaded(): Promise<void> {
	await registerRolePainters([]);
	await loadTerminalFacts();
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await promise;
}

beforeAll(async () => {
	for (const name of ENV) saved.env.set(name, process.env[name]);
	new LiveStatus();
	await painterLoaded();
});

afterEach(async () => {
	for (const stop of rigs.splice(0)) await stop();
	for (const [name, value] of saved.env) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	if (saved.tty === undefined) delete (process.stdout as { isTTY?: boolean }).isTTY;
	else Object.defineProperty(process.stdout, "isTTY", saved.tty);
});

const transmits = (bytes: string): number => bytes.match(/\x1b_Ga=t/g)?.length ?? 0;
const deletes = (bytes: string): number => bytes.match(/\x1b_Ga=d,d=I/g)?.length ?? 0;
const pictures = (bytes: string): number => transmits(bytes) + (bytes.match(/\x1b\]1337;File=/g)?.length ?? 0);
const STILL = (): Settings => Settings.isolated({ "tui.motion": "none" });
/** The text of screen row `row` from cell `from` on (a wide glyph's second cell holds nothing). */
const cells = (vt: Vt, row: number, from = 0): string => vt.grid[row]!.slice(from).join("");
/** The picture rows of a four-lane view: the status row is row 0; row 5 is the last lane, below the picture. */
const PICTURE_ROWS = [1, 2, 3, 4];

describe("image rows that measure no cells (WezTerm's direct placements, iTerm2)", () => {
	for (const program of ["WezTerm", "iTerm.app"] as const) {
		test(`${program}: the host's erase at the end of a picture row lands on a spare cell, never on the graph's last one`, async () => {
			const r = await rig(program, 100);
			// Lane0's status fills the graph's 12-cell right column to its last cell.
			const out = r.show(fullColumnRun(), "workers");
			expect(r.mounted()).toBe("node");
			expect(pictures(out)).toBe(1);
			const stage = stageColumns(99);
			// The phase is said once, in the status row; the trunk names the director.
			expect(cells(r.vt, 0)).toContain("워커 작업 중");
			for (const row of [...PICTURE_ROWS, 5]) expect(cells(r.vt, row)).not.toContain("워커 작업 중");
			expect(cells(r.vt, 1)).toContain("감독");
			expect(cells(r.vt, 2).trimEnd()).toEndWith("작업 중 0/10");
			for (const row of PICTURE_ROWS.slice(2)) expect(cells(r.vt, row).trimEnd()).toEndWith("작업 중");
			// The view is one column short of the terminal on every row but the status row; the erase clears that column.
			for (const row of [...PICTURE_ROWS, 5]) expect(r.vt.grid[row]![99]).toBe(" ");
			expect(r.vt.grid[2]!.slice(-3)).toEqual(["1", "0", " "]);
			// The last lane sits below the picture behind a blank stage column, in the same graph columns as the rows above.
			expect(r.vt.grid[5]!.slice(0, stage + 1).join("").trim()).toBe("");
			expect(cells(r.vt, 5, stage + 1).trimEnd()).toEndWith("작업 중");
			expect(cells(r.vt, 5, stage + 1).length).toBe(cells(r.vt, 4, stage + 1).length);
			// The same holds on every later frame.
			r.show(fullColumnRun(), "workers");
			r.show(fullColumnRun(), "workers", { ms: 5_000 });
			expect(cells(r.vt, 2).trimEnd()).toEndWith("작업 중 0/10");
			expect(r.vt.grid[2]!.slice(-3)).toEqual(["1", "0", " "]);
		});

		test(`${program}: nothing older stays beside the picture when the view lands on rows that held other text`, async () => {
			const settings = STILL();
			const run = laneRun(4);
			// The view drawn on an empty screen is what the screen must show however the rows were used before.
			const fresh = await rig(program, 120);
			fresh.show(run, "working", { settings });
			const stage = stageColumns(119);
			const want = fresh.vt.screen().slice(0, 8);
			const mark = program === "WezTerm" ? "█" : "▒";
			for (const row of PICTURE_ROWS) {
				expect(want[row]).toStartWith(mark.repeat(stage));
				expect(fresh.vt.grid[row]![stage]).toBe(" ");
			}
			await fresh.stop();

			// `/storm view` off, then on: the picture rows land on the status line's second row.
			const switched = await rig(program, 120);
			switched.view.on = false;
			switched.show(run, "working", { settings });
			expect(cells(switched.vt, 1).trim()).not.toBe("");
			expect(cells(switched.vt, 2).trim()).toBe("");
			switched.view.on = true;
			switched.show(run, "working", { ms: 0, settings });
			switched.show(run, "working", { ms: 0, settings });
			expect(switched.vt.screen().slice(0, 8)).toEqual(want);
			await switched.stop();

			// The editor above shrinks by a row: every row of the view moves up onto the row of another.
			const moved = await rig(program, 120);
			moved.above(["editor line one", "editor line two"]);
			moved.show(run, "working", { settings });
			moved.above(["editor line one"]);
			moved.show(run, "working", { ms: 0, settings });
			moved.show(run, "working", { ms: 0, settings });
			expect(moved.vt.screen().slice(1, 9)).toEqual(want);
		});
	}
	for (const { name, cellReport } of [
		{ name: "wide cell", cellReport: "\x1b[6;9;9t" },
		{ name: "tall cell", cellReport: "\x1b[6;144;18t" },
	]) {
		test(`iTerm2: a ${name} falls back to half blocks without a cropped tile or old text`, async () => {
			const r = await rig("iTerm.app", 120, LiveStatus, cellReport);
			const settings = STILL();
			const stage = stageColumns(120);
			r.show(laneRun(4), "between-rounds", { settings });
			r.live.clear();
			const cwd = "/tmp/linked-path/".repeat(3);
			const link = `\x1b]8;;file:///tmp/linked-path\x1b\\${cwd}\x1b]8;;\x1b\\`;
			r.above(["editor", ...PICTURE_ROWS.map(() => link)]);
			r.paint();
			for (const row of PICTURE_ROWS) expect(cells(r.vt, row)).toStartWith(cwd);

			r.above([]);
			const out = r.show(laneRun(4, { runId: "run-stage-next" }), "between-rounds", { settings });
			expect(pictures(out)).toBe(0);
			expect(out).toContain("▀");
			expect(r.vt.placements.size).toBe(0);
			for (const row of PICTURE_ROWS) expect(cells(r.vt, row)).not.toContain("linked-path");
			expect(cells(r.vt, 1, stage + 1)).toContain("감독");
			expect(cells(r.vt, 2, stage + 1).trimEnd()).toEndWith("작업 중");
		});
	}


	test("at 89 columns the spare column leaves no room for the stage beside direct placements: half blocks there, the picture from 90", async () => {
		const narrow = await rig("WezTerm", 89);
		const out = narrow.show(fullColumnRun(), "workers");
		expect(pictures(out)).toBe(0);
		expect(out).toContain("▀");
		expect(narrow.vt.placements.size).toBe(0);
		expect(cells(narrow.vt, 2)).toEndWith("작업 중 0/10");
		expect(cells(narrow.vt, 5)).not.toContain("문어");
		await narrow.stop();
		const wide = await rig("WezTerm", 90);
		expect(pictures(wide.show(fullColumnRun(), "workers"))).toBe(1);
		expect(wide.vt.placements.size).toBe(4);
		expect(cells(wide.vt, 2)).toEndWith("작업 중 0/10 ");
	});
});

describe("placeholder cells (kitty, Ghostty)", () => {
	test("kitty: the view fills the terminal's width, at 89 columns too, and the picture is sent once per frame", async () => {
		for (const columns of [89, 100]) {
			const r = await rig("kitty", columns);
			const out = r.show(fullColumnRun(), "workers");
			expect(r.mounted()).toBe("node");
			expect(transmits(out)).toBe(1);
			expect(out).not.toMatch(/\x1b\[\d+X/);
			expect(r.vt.grid[2]!.slice(-2)).toEqual(["1", "0"]);
			expect(cells(r.vt, 2)).toEndWith("작업 중 0/10");
			await r.stop();
		}
	});

	test("Ghostty: while the host holds the image back, half blocks keep the stage and graph readable", async () => {
		const r = await rig("ghostty", 100);
		r.view.on = false;
		r.show(laneRun(4), "between-rounds", { settings: STILL() });
		r.view.on = true;
		const out = r.show(laneRun(4), "between-rounds", { settings: STILL() });
		expect(r.mounted()).toBe("node");
		expect(transmits(out)).toBe(0);
		const stage = stageColumns(100);
		for (const row of PICTURE_ROWS) expect(cells(r.vt, row).slice(0, stage + 1)).toBe(`${"▀".repeat(stage)} `);
		// The phase is said once, in the status row above the picture.
		expect(cells(r.vt, 0)).toContain("다음 라운드 대기");
		for (const row of [...PICTURE_ROWS, 5]) expect(cells(r.vt, row)).not.toContain("라운드 대기");
		expect(cells(r.vt, 1)).toContain("감독");
		expect(cells(r.vt, 2).trimEnd()).toEndWith("작업 중");
	});
});

test("the 256-colour SSH host draws actual quadrant art beside intact graph labels", async () => {
	const r = await rig("ssh256", 120);
	const out = r.show(laneRun(4), "workers");
	expect(transmits(out)).toBe(0);
	const stage = stageColumns(120);
	const art = PICTURE_ROWS.map(row => cells(r.vt, row).slice(0, stage)).join("\n");
	expect(art).toMatch(/[▘▝▖▗▌▐▞▚▛▜▙▟]/u);
	expect(out).toMatch(/\x1b\[(?:38|48);5;/u);
	expect(out).not.toMatch(/\x1b\[(?:38|48);2;/u);
	expect(cells(r.vt, 1).slice(stage + 1)).toContain("감독");
});

describe("a still picture is never stale", () => {
	test("with motion off every record change that alters the picture sends it again, and an unchanged record sends nothing", async () => {
		/** A run without a plan: the director works alone (the owl), and its own edit changes its pose. */
		const solo = runRecord({ runId: "run-solo", status: "running", startedAt: iso(NOW - 60_000), turns: 1, maxRounds: 4 });
		for (const program of ["WezTerm", "iTerm.app"] as const) {
			const settings = STILL();
			const alone = await rig(program, 120);
			expect(pictures(alone.show(solo, "working", { settings }))).toBe(1);
			// The director edits a path itself, then stops.
			expect(pictures(alone.show(solo, "working", { settings, editing: true, ms: 5_000 }))).toBe(1);
			expect(pictures(alone.show(solo, "working", { settings, editing: false, ms: 5_000 }))).toBe(1);
			expect(pictures(alone.show(solo, "working", { settings, ms: 5_000 }))).toBe(0);
			await alone.stop();

			const r = await rig(program, 120);
			const budget = { perRunUsd: 5, warnAtUsd: 1, onExceed: "block-spawns" as const };
			const run = laneRun(3, { budget, costUsd: 0.1 });
			expect(pictures(r.show(run, "working", { settings }))).toBe(1);
			// iTerm2's picture rides on a text row and goes again whenever that row's text changes; kitty's goes only anew.
			const unchanged = (bytes: string): void => void (program === "WezTerm" && expect(transmits(bytes)).toBe(0));
			unchanged(r.show(run, "working", { settings }));
			// Spend crosses the warning line: the light dims.
			const spent = { ...run, costUsd: 1.5 };
			expect(pictures(r.show(spent, "working", { settings }))).toBe(1);
			// A replan swaps a lane for another in the same state.
			const swapped: RunRecord = {
				...spent,
				plan: { ...spent.plan!, lanes: spent.plan!.lanes!.map(lane => (lane.name === "Lane2" ? { ...lane, name: "Other" } : lane)) },
				agents: spent.agents!.map(agent => (agent.id === "Lane2" ? { ...agent, id: "Other" } : agent)),
				spawns: spent.spawns!.map(spawn => (spawn.lane === "Lane2" ? { ...spawn, spawnKey: "Other", lane: "Other" } : spawn)),
			};
			expect(pictures(r.show(swapped, "working", { settings }))).toBe(1);
			// A lane settles.
			const settled = { ...swapped, agents: swapped.agents!.map(agent => (agent.id === "Lane0" ? { ...agent, state: "idle" as const } : agent)) };
			expect(pictures(r.show(settled, "working", { settings }))).toBe(1);
			unchanged(r.show(settled, "working", { settings }));
			await r.stop();
		}
	});

	test("with motion on, a change the frame pace held back ends in one more paint of the new picture", async () => {
		const r = await rig("WezTerm", 120);
		const solo = runRecord({ runId: "run-solo", status: "running", startedAt: iso(NOW - 60_000), turns: 1, maxRounds: 4 });
		r.show(solo, "between-rounds");
		// Long after the last event: nothing moves.
		r.show(solo, "between-rounds", { ms: 60_000 });
		vi.useFakeTimers();
		try {
			// 10 ms later the record changes: inside the 85 ms pace the last picture is drawn again.
			expect(transmits(r.show(solo, "between-rounds", { ms: 10, editing: true }))).toBe(0);
			const asked = r.requests();
			// The pace has passed: the widget asks for the paint itself.
			r.clock.t += 90;
			vi.advanceTimersByTime(90);
			expect(r.requests()).toBeGreaterThan(asked);
		} finally {
			vi.useRealTimers();
		}
		expect(transmits(r.paint())).toBe(1);
	});
});

describe("a picture that leaves is taken down", () => {
	test("`/storm view` off, a terminal under 18 rows and the next run each delete the picture in the paint that stops drawing it", async () => {
		const r = await rig("WezTerm", 120);
		const run = laneRun(4);
		r.show(run);
		r.show(run);
		expect(r.vt.placements.size).toBe(4);
		// `/storm view` off: the single line, and no placement left over it.
		r.view.on = false;
		const off = r.show(run);
		expect(deletes(off)).toBeGreaterThanOrEqual(1);
		expect(off).not.toContain("a=p,");
		expect(r.vt.placements.size).toBe(0);
		expect(cells(r.vt, 0)).toContain("STORM");
		expect(cells(r.vt, 2).trim()).toBe("");
		// Hidden, it sends nothing more.
		const idle = r.show(run);
		expect(deletes(idle) + transmits(idle)).toBe(0);
		// Back on: the picture again.
		r.view.on = true;
		expect(transmits(r.show(run))).toBe(1);
		expect(r.vt.placements.size).toBe(4);
		// The terminal shrinks under the lane view's 18 rows.
		r.size(120, 17);
		const short = r.paint(100);
		expect(deletes(short)).toBeGreaterThanOrEqual(1);
		expect(r.vt.placements.size).toBe(0);
		expect(cells(r.vt, 0)).toContain("STORM");
		r.size(120, ROWS);
		r.show(run);
		expect(r.vt.placements.size).toBe(4);
		// The next run on the same widget: the old run's picture goes and the view is drawn in the same paint.
		const next = r.show({ ...run, runId: "run-next" });
		expect(deletes(next)).toBeGreaterThanOrEqual(1);
		expect(transmits(next)).toBeGreaterThanOrEqual(1);
		expect(r.vt.placements.size).toBe(4);
		expect(cells(r.vt, 1)).toContain("감독");
		// The run ends: the transparent frame under the same key deletes the last picture.
		r.live.clear();
		expect(deletes(r.paint())).toBeGreaterThanOrEqual(1);
	});

	test("a theme without true colour drops the stage to braille and takes the picture down", async () => {
		const r = await rig("WezTerm", 120);
		const run = laneRun(4);
		r.show(run);
		expect(r.vt.placements.size).toBe(4);
		const before = currentTheme();
		setCurrentTheme(loadThemeSync("dark", { depth: "256" }));
		try {
			const out = r.show(run);
			expect(deletes(out)).toBeGreaterThanOrEqual(1);
			expect(r.vt.placements.size).toBe(0);
			expect(cells(r.vt, 1)).toContain("감독");
		} finally {
			setCurrentTheme(before as ReturnType<typeof loadThemeSync>);
		}
	});
});

describe("a second load of the extension", () => {
	test("draws its lane view through whichever load's painter the host holds, and the first load's widgets keep drawing", async () => {
		// The host evaluates the extension's module graph again on every load; a query string does the same here.
		const again = "../src/view/live.ts?second-load";
		const second = (await import(again)) as { LiveStatus: typeof LiveStatus };
		expect(second.LiveStatus).not.toBe(LiveStatus);
		new second.LiveStatus();
		await painterLoaded();
		for (const Status of [second.LiveStatus, LiveStatus]) {
			const r = await rig("kitty", 120, Status);
			const out = r.show(laneRun(4));
			expect(r.mounted()).toBe("node");
			expect(transmits(out)).toBe(1);
			expect(cells(r.vt, 0)).toContain("STORM");
			expect(cells(r.vt, 1)).toContain("감독");
			await r.stop();
		}
	});
});
