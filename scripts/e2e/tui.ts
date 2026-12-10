#!/usr/bin/env bun
/**
 * OMP Storm end-to-end check in omp's interactive TUI, on a pty: what only that host has. Setup through Storm's
 * approval, the role editor, a plain request, a run Storm drives back until its changes are reviewed, a native ask
 * that holds and then resumes the same run, Escape pausing the run instead of ending it, shutdown while it waits,
 * and narrow motion-off runs in dark and light. The waiting lifecycle: a clean run's judgment is the status line
 * (no record in the conversation), an incomplete run draws no card either, a number typed after one is ordinary model
 * input, Escape leaves the run open in a wait the user's next message continues, and a run stopped with `/storm stop`
 * is resumed from the hub's first row. A run Storm drives back reaches the director on the hidden channel: the
 * conversation draws no round or handoff text. An old session's saved card is a fixed fixture here: it is still
 * drawn, and it restores no choice.
 * Same isolated profile and fake LLM as run.ts; Storm is installed as a plugin.
 *
 * Usage: npm run e2e:tui   (env: see harness.ts)
 *
 * omp 19.2 paints by diff, so what is "on the screen" is read from the harness's emulated screen (`tui.screen()`,
 * `tui.history()`, `selector()`, `statusLine(tui)`), and "what was painted since this key" from `tui.text(from)`.
 * `E2E_ONLY=<part of a scenario name>` runs one scenario alone: scenarios after the setup ones approve the team over
 * RPC first (`ensureApprovedTeam`), so each can be tried and judged on its own.
 *
 * Which scenario judges which Storm surface (the surface slices of the 19.2 port), so a failure points at its owner:
 *   setup (3 scenarios) ........ selection dialogs and context panel (C), model picker (D), omp's own forms
 *   a plain request ............ live widget and footer (A)
 *   a short clean run .......... the one-fact record (B)
 *   an incomplete run, resumed card ... the closeout record (B), with no numbered choice
 *   a native ask ............... omp's own ask form, live widget (A)
 *   a run sent back ............ live widget (A), `/storm status` overlay (C)
 *   three lane view scenarios ... the lane view (A): its own height, no blank row under it, folding past the cap
 *   narrow motion off, over SSH, without colour, under 60, ASCII ... live widget single line or plain row (A),
 *                                 `/storm` hub and status overlay (C)
 *   Escape flow, shutdown ...... omp's ask form, footer (A), closeout card (B)
 *
 * The driver is closed-loop: every key is followed by a wait for the repaint it must cause, and every check by a
 * wait for the state it asserts, so a slow machine only makes the run longer. Storm's files and the model request
 * log are what is asserted; the screen is read to know what has the focus. Directive payloads are typed as base64,
 * so no key of them means anything to the composer.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { lastTeamPath } from "../../src/approval/last-team.ts";
import { readAutoDelegationChoice } from "../../src/approval/auto.ts";
import { writeViewMode } from "../../src/view/mode.ts";
import { APPROVE } from "../../src/proposals/present.ts";
import { ROLES, STORM_VERSION } from "../../src/roles.ts";
import { parseModelEntry } from "../../src/selector.ts";
import type { RunRecord, StormConfig } from "../../src/types.ts";
import { idleAppearance, RUN_APPEARANCE, type RunPhase, STORM_MARK } from "../../src/view/appearance.ts";
import { LANE_MIN_COLUMNS, stageColumns } from "../../src/view/lane/frame.ts";
import { STAGE_MIN_ROWS } from "../../src/view/stage/render-braille.ts";
import { STATE_WORD, TRUNK_LABEL } from "../../src/view/lane/layout.ts";
import type { LaneState } from "../../src/view/lane/model.ts";
import { LANE_MIN_ROWS, laneHeight } from "../../src/view/live.ts";
import { priorityLabel } from "../../src/view/render.ts";
import { GOAL_LABEL, goalText } from "../../src/view/closeout.ts";
import { activeMs, goalTotals } from "../../src/runtime/goal.ts";
import { endLabel, STATUS_LABEL } from "../../src/runtime/rounds.ts";
import {
	approveTeam, CLOSEOUT_DETAIL, CLOSEOUT_HEADING, endedRun, factsOf, focused, hubLabel, KEY, LlmCursor, type LlmEntry, linkPlugin, modelId, modelsYml, persistedStormRecords,
	price, PROFILE_CONFIG, prepare, Rpc, sessionFileIn, type Step, statusLine, StormFiles, Suite, startFakeLlm, TEAM_PROVIDERS, Tui,
	until, waitingRun, cancelAll,
} from "./harness.ts";
import { FACT_CLAIM, FACT_FILE, FACT_LINE, seedFact } from "./typed-fixture.ts";

/** Option labels Storm does not export: the card's model editor, the advanced form, the hub's role editor row and the role list's exit. */
const CHANGE_MODELS = "모델 바꾸기";
const ADVANCED = "고급 설정";
const EDIT_MODELS = "모델·effort 수정";
const DONE = "완료";
const FULL_VIEW = "전체 내용 보기";
/** Key hints of Storm's report overlay, which Enter closes. */
const OVERLAY_HINT = "PgDn";
/** The disclosure a first team approval carries, and the setup-time question this change removed. */
const TURNS_AUTO_ON = "승인하면 이 세션의 자동 위임이 켜집니다";
const OLD_PROMPT = "자동 위임을 켤까요?";
/** The label of omp's form panel's last stop. */
const FORM_SUBMIT = "Submit";
/** Exact user text materialized in the seed transcript before every interactive launch. */
const SESSION_SEED = "Storm TUI fixture transcript.";

const env = prepare("storm-e2e-tui", 18559);
seedFact(env.project);
const suite = new Suite("E2E (tui)", env);
const check = suite.check.bind(suite);

/**
 * The native TUI session every scenario opens: created once through the public RPC host (so its id and transcript are
 * real and materialized), then resumed with `--resume <id>` for each interactive scenario. Storm's per-session store
 * is therefore the one this suite builds up; a different session would start with no team.
 */
let ownedSession: { id: string; dir: string } | undefined;

const b64 = (value: unknown): string => `b64:${Buffer.from(JSON.stringify(value)).toString("base64")}`;
const mains = (entries: LlmEntry[]): LlmEntry[] => entries.filter(entry => entry.who === "main");
/**
 * The read-only probes in this TUI file deliver one sourced observation: the child reads the typed fixture file and
 * cites its exact line, restating its signed typed value, so every probing lane has a real result that the official
 * answer evidence accepts mechanically. The fixture file name is as wide as the old tracked file's (15 columns), so
 * the result label and every width/wrap measurement below render exactly as before.
 */
const TRACKED_CLAIM = FACT_CLAIM;
/** The probes' declared criterion: long enough that a live row which repeated it would push out what a person acts on. */
const TRACKED_CRITERION = `report what ${FACT_FILE} line 1 says`;
const trackedAnswer = (id: string): Record<string, unknown> => ({ id, kind: "answer", criterion: TRACKED_CRITERION, path: FACT_FILE, contains: FACT_LINE });
const readProbe = `E2E-CHILD-READ ${FACT_FILE} E2E-CHILD-CLAIM ${TRACKED_CLAIM}`;
const plan = (name: string, kind: string): Step => ({ storm: { action: "plan", plan: { lanes: [{ name, kind, results: [trackedAnswer(`${name}-answer`)] }] } } });
const primary = (config: StormConfig | undefined, role: string): string | undefined => modelId(config?.roles[role]?.models[0]);
const OUTSIDE = "interview-outside";
/** The calm footer an approved team with automatic delegation shows when no run is live. */
const IDLE = idleAppearance({ team: "approved", auto: "on", resume: false });
/** The same footer while a stopped run can be continued. */
const RESUME = idleAppearance({ team: "approved", auto: "on", resume: true });
/** A native ask form with a named text control: its label becomes the question, its placeholder is visible. It carries
 * the managed-decision marker a Storm director must use for a genuine user choice. */
const ASK_FORM = '<form data-storm-decision="e2e-tui-ask-v1" data-storm-reason="user-choice"><fieldset><legend>E2E 확인</legend><label>E2E-QUESTION <input name="e2e-answer" placeholder="E2E-ANSWER"></label></fieldset></form>';
const ASK_ANSWER = "resume-ok";
/** The file the incomplete run's implementer writes and no reviewer ever judges. */
const CARD_FILE = "e2e-card.txt";
/** The hub's first row while a stopped, unfinished run can be resumed. */
const MENU_RESUME = "끝나지 않은 실행 이어 가기";
/** A card an older session saved: the fixture appended to the session file, read back on a resume. */
const OLD_CARD = `### ${CLOSEOUT_HEADING}\n\n- 감독 설명: E2E-OLD-CARD was written by an earlier session\n- 수용 1/1\n\n${CLOSEOUT_DETAIL}`;
/** The official label of a done run, as the settled status line and the status view print it. */
const STATUS_DONE = STATUS_LABEL.done;
/** The incomplete run's id; later unrelated handoffs must not carry its facts. */
let cardRunId: string | undefined;

/** The widget's static header text: the shared mark, then the shared phase label. */
const phaseHeader = (phase: RunPhase): string => `${STORM_MARK} · ${RUN_APPEARANCE[phase].label}`;

const RADAR_FIELD = /\[[\u2801-\u28ff]{18}\]/;
/** Where the workers are found: the whole lookup where it fits, and its first step alone where it does not. */
const LOOKUP_FULL = "/storm agents → /hub";
const LOOKUP = "/storm agents";
/**
 * The round, worker, elapsed-time and spend counters, in either symbol preset. `/storm status` holds them; the live row
 * keeps its width for the phase, the declared progress, a warning and the lookup.
 */
const ROUTINE_TELEMETRY = /[↻👥⏱💲]|\b(?:loop|AG)\s*\d|\bt:\s*\d|\d\s*라운드|\d+분|\$\d/u;
const HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7a3]/u;
/** What a stage cell may hold: blank, Braille dots, block and quadrant pieces. A letter, digit or Hangul there is a caption. */
const STAGE_ART = /^[\s\u2800-\u28ff\u2580-\u259f]*$/u;
/** The chips row under a single-line header, behind the preset's lead (`› `, `> ` in ASCII); it names the lookup. */
const chipsRow = (text: string, preset: "unicode" | "ascii" = "unicode"): string | undefined => {
	const lead = preset === "unicode" ? "› " : "> ";
	return text.split("\n").map(line => line.trim()).findLast(line => line.startsWith(lead) && line.includes(LOOKUP));
};

function radarFrames(text: string, phase: RunPhase): Set<string> {
	const head = phaseHeader(phase);
	return new Set(text.split("\n").flatMap(line => {
		const field = line.includes(head) ? line.match(RADAR_FIELD)?.[0] : undefined;
		return field ? [field] : [];
	}));
}
// The lane view (the default live view where the terminal is big enough): a status row, the director's trunk row,
// one row per lane. Its rows are found by the trunk label and Braille, never by colour. From 89 columns the stage stands
// left of the graph, so a graph row starts after the stage's cells and a blank column: its label follows a space.
const BRAILLE = /[\u2800-\u28ff]/u;
/** Whether a row's graph part starts with `label` (at the row's start, or after the stage and its blank column). */
const graphStartsWith = (row: string, label: string): boolean => row.trimStart().startsWith(label) || row.includes(` ${label}`);
/** Whether `row` is the director's trunk row of the lane view. */
const isTrunkRow = (row: string): boolean => graphStartsWith(row, TRUNK_LABEL) && BRAILLE.test(row);
/** Whether `row` is the lane view's row of `lane`. */
const isLaneRow = (row: string, lane: string): boolean => graphStartsWith(row, `${lane} `) && BRAILLE.test(row);
/** The distinct trunk rows painted in `text`: the picture moves, so a live run shows more than one. */
function trunkFrames(text: string): Set<string> {
	return new Set(text.split("\n").map(row => row.trimEnd()).filter(isTrunkRow));
}
/**
 * The status row, trunk and lane rows, within the cap. A stage is at least four picture rows beside the graph; a
 * taller graph's last row sits under the picture, so the stage adds no row of its own.
 */
const laneViewRows = (columns: number, rows: number, laneCount: number): number =>
	Math.min(laneHeight(rows), Math.max(2 + laneCount, stageColumns(columns) > 0 ? 1 + STAGE_MIN_ROWS : 0));
/** The states a lane's row showed, in order of appearance, without consecutive repeats. */
function laneSequence(text: string, lane: string): LaneState[] {
	const sequence: LaneState[] = [];
	for (const row of text.split("\n")) {
		const line = row.trim();
		if (!isLaneRow(line, lane)) continue;
		const state = (Object.entries(STATE_WORD) as Array<[LaneState, string]>).find(([, word]) => line.endsWith(word) || new RegExp(`${word} \\d+/\\d+$`, "u").test(line))?.[0];
		if (state !== undefined && sequence.at(-1) !== state) sequence.push(state);
	}
	return sequence;
}
/** Whether `wanted` appears in `sequence` in that order, other states allowed in between. */
const inOrder = (sequence: readonly LaneState[], wanted: readonly LaneState[]): boolean => {
	let at = 0;
	for (const state of sequence) if (state === wanted[at]) at++;
	return at === wanted.length;
};

/** The state word a lane's row ends with on the screen a person sees now, if the row is there. */
function shownState(tui: Tui, lane: string): LaneState | undefined {
	const row = liveScreen(tui)?.viewport.find(line => isLaneRow(line, lane));
	if (row === undefined) return undefined;
	return (Object.entries(STATE_WORD) as Array<[LaneState, string]>).find(([, word]) => row.trimEnd().endsWith(word) || new RegExp(`${word} \\d+/\\d+$`, "u").test(row.trimEnd()))?.[0];
}

/**
 * A session of its own with a team approved over RPC (as result-direction.ts does): its workers are addressable by
 * lane name, which a follow-up to a lane's worker needs. The transcript carries `seedText`.
 */
async function seedOwnSession(seedText: string, auto: "on" | "off" = "off"): Promise<{ id: string; dir: string }> {
	const seed = new Rpc(env, cancelAll, { model: "fake/general-b" });
	try {
		await seed.ready();
		await seed.turn(seedText);
		await approveTeam(seed, auto);
		await seed.identify();
		return { id: seed.sessionId, dir: seed.sessionDir };
	} finally {
		await seed.close();
	}
}

/** Where the live widget sits on the screen a person sees. */
interface LiveScreen {
	/** Viewport row of the status row (`≋ STORM · <phase> …`). */
	status: number;
	/** Whether the row under it is the trunk (the lane view) rather than the single line's second row or blank. */
	lanes: boolean;
	/** The viewport rows from the status row down, without trailing blank rows. */
	rows: string[];
	viewport: string[];
	/** Blank screen rows under the widget's last drawn row; the dock sits at the bottom, so any is a padded widget. */
	blankUnder: number;
}
function liveScreen(tui: Tui): LiveScreen | undefined {
	const { viewport } = tui.screen();
	const labels = Object.values(RUN_APPEARANCE).map(appearance => appearance.label);
	const status = viewport.findLastIndex(row => row.startsWith(`${STORM_MARK} · `) && labels.some(label => row.includes(label)));
	if (status < 0) return undefined;
	const rows = viewport.slice(status);
	while (rows.length > 1 && rows.at(-1) === "") rows.pop();
	return { status, lanes: isTrunkRow(viewport[status + 1] ?? ""), rows, viewport, blankUnder: viewport.length - status - rows.length };
}
/** The last rendered row carrying a live phase header, without surrounding box edges or padding. */
function phaseRow(text: string, phase: RunPhase): string | undefined {
	const header = phaseHeader(phase);
	return text
		.split("\n")
		.map(row => row.trim())
		.filter(row => row.includes(header))
		.at(-1);
}

/**
 * Whether the footer names the approved team's idle state, calm or resumable. The head must be exact: a live
 * widget's `≋ STORM · 다음 라운드 대기 …` also contains "대기" and must not pass for a restored idle footer.
 */
function idleFooter(line: string | undefined): boolean {
	if (line === undefined) return false;
	return [IDLE.label, RESUME.label].some(label => {
		const head = `${STORM_MARK} · ${label}`;
		return line === head || line.startsWith(`${head} · `);
	});
}

async function readyForSubmission(tui: Tui): Promise<void> {
	await tui.ready();
	// OMP can already paint the composer and accept typing while startup still disables Enter. Replay starts
	// after the submit gate is lifted and the prior draft has been restored, so wait for the resumed transcript.
	await tui.shows(SESSION_SEED);
}

async function session<T>(
	body: (tui: Tui, files: StormFiles) => Promise<T>,
	model = "fake/general-b",
	flags: string[] = [],
	{ owner = ownedSession, ...size }: { columns?: number; rows?: number; owner?: typeof ownedSession } = {},
): Promise<T> {
	if (owner === undefined) throw new Error("the TUI fixture session was not created");
	const tui = new Tui(env, { model, flags: ["--motion", "full", ...flags], resume: owner.id, sessionDir: owner.dir, ...size });
	try {
		await readyForSubmission(tui);
		return await body(tui, new StormFiles(env, tui.sessionId));
	} finally {
		await tui.close();
	}
}

/** Types a command that starts a Storm run and waits until the run has ended and everything about it is written. */
async function runOf(tui: Tui, files: StormFiles, command: string, timeoutMs: number): Promise<RunRecord> {
	const before = files.runIds();
	await tui.submit(command);
	return files.finishedRun(before, timeoutMs);
}

/**
 * Appends a fixed card an older session saved to its native session file, so a resume replays it. The host reads the
 * file at launch: call before opening the next TUI.
 */
function appendOldCard(sessionFile: string | undefined): void {
	if (sessionFile === undefined) throw new Error("the fixture session has no native session file");
	const lines = readFileSync(sessionFile, "utf8").split("\n").filter(line => line.trim() !== "");
	const last = lines.length === 0 ? undefined : (JSON.parse(lines.at(-1)!) as { id?: string });
	const entry = {
		type: "custom_message",
		customType: "storm-report",
		content: OLD_CARD,
		display: true,
		attribution: "agent",
		excludeFromContext: true,
		id: `e2e-old-card-${Date.now()}`,
		...(last?.id === undefined ? {} : { parentId: last.id }),
		timestamp: new Date().toISOString(),
	};
	appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
}

/**
 * Answers Storm's dialog drawn after raw offset `from` with `label`; returns the offset at the answer. A context too
 * long for the screen holds the accepting options back until its full view was opened: open it, close it, answer.
 */
async function answer(tui: Tui, from: number, label: string): Promise<number> {
	let mark = from;
	for (let round = 0; round < 3; round++) {
		const offered = await tui.selector(mark);
		if (offered.includes(label)) return tui.pick(offered, label);
		if (!offered.includes(FULL_VIEW)) throw new Error(`the dialog offers neither ${label} nor its full view: ${offered.join(", ")}`);
		const opened = await tui.pick(offered, FULL_VIEW);
		await tui.shows(OVERLAY_HINT, opened);
		// Closing the overlay brings the dialog back: the next round waits for it.
		mark = tui.send(KEY.enter);
	}
	throw new Error(`the dialog never offered ${label}`);
}

/**
 * The effort the picker has selected, from its status row (`thinking Off · 이 역할에만 …`). The steps row under it
 * (`effort Auto  [Off]  Low  High`) lists every step and would match first-to-last, so only `thinking` counts.
 */
const pickerLevel = (text: string): string | undefined =>
	[...text.matchAll(/\bthinking\s+(Auto|Off|Min|Low|Med|High|XHigh|Max)\b/gi)].at(-1)?.[1]?.toLowerCase();

async function stepEffort(tui: Tui, level: string): Promise<void> {
	await tui.press(KEY.right, painted => pickerLevel(painted) === level, `the picker to show effort ${level}`, 10_000);
}

/**
 * The rich menu the host draws now: a label with its description beside it, in its own box. The pty driver cannot read
 * it as a selector (its hint row is not the selector's), so the screen is read for its title and rows.
 */
function richMenu(tui: Tui): { title: string; rows: string[] } | undefined {
	const viewport = tui.screen().viewport;
	// The current dialog owns the lowest hint row; a composer under it has none.
	const hint = viewport.findLastIndex(row => /Enter 선택|⏎ select/u.test(row));
	if (hint < 0) return undefined;
	const top = viewport.slice(0, hint).findLastIndex(row => row.startsWith("╭─"));
	if (top < 0) return undefined;
	const title = (/^╭─\s*(.*?)\s*─+╮?\s*$/u.exec(viewport[top]!)?.[1] ?? "").trim();
	const rows = viewport
		.slice(top + 1, hint)
		.map(row => row.replace(/[│█]/gu, " ").replace(/\s+/gu, " ").trim())
		.filter(row => row.length > 0 && !/^[↑↓]/u.test(row))
		.map(row => (row.startsWith("❯ ") ? row.slice(2) : row));
	return { title, rows };
}

/** Waits for the rich menu titled `title`, painted after `from`, and returns its rows (a label with its description). */
async function richMenuRows(tui: Tui, from: number, title: string): Promise<string[]> {
	return tui.seen(
		from,
		text => {
			const menu = richMenu(tui);
			return menu !== undefined && menu.title === title && text.includes(title) ? menu.rows : undefined;
		},
		`the ${title} menu`,
		15_000,
	);
}

/** Moves a rich menu's focus down to the row `match` accepts, one repaint per key, then selects it. */
async function pickMenu(tui: Tui, from: number, title: string, match: (row: string) => boolean, what: string): Promise<number> {
	let current = await tui.seen(from, text => (text.includes(title) ? focused(text) : undefined), `the ${title} menu`, 15_000);
	for (let move = 0; !match(current); move++) {
		if (move === 20) throw new Error(`${title} did not offer ${what}: ${current}`);
		const previous = current;
		const mark = await tui.press(KEY.down, text => {
			const next = focused(text);
			return next !== undefined && next !== previous;
		}, `the next row in ${title}`, 8_000);
		current = focused(tui.text(mark))!;
	}
	return tui.send(KEY.enter);
}

/** The effort an effort-list row names, or undefined for 「모델 기본값」(an entry with no effort). */
const effortLabel = (row: string): string | undefined => /^(minimal|low|medium|high|xhigh|max)\b/.exec(row)?.[1];

/** A key typed into the focused field of a form, and the repaint that shows omp took it. */
interface Edit {
	key: string;
	what: string;
	effect(text: string): boolean;
}

/**
 * Replaces a prefilled number: Ctrl-A, then Ctrl-K, empty the line wherever the cursor is, and the new value is typed.
 * The three keys go in one write; the field's row shows exactly the new value in the repaint.
 */
const RETYPE = (value: string): Edit => ({ key: `\x01\x0b${value}`, what: `show ${value}`, effect: text => text.split("\n").some(row => row.replace(/[│█\s]/g, "") === value) });

/**
 * Fills the form that draws `heading` after `from`. Adjacent pages can have the same field count. One Tab per
 * field moves the focus to Submit. Each key waits for its repaint before the next one is sent.
 */
async function submitForm(tui: Tui, from: number, heading: string, fields: number, edits: Readonly<Record<number, readonly Edit[]>> = {}): Promise<number> {
	let label = await tui.seen(from, text => text.includes(heading) ? focused(text) : undefined, `the form for ${heading}`);
	for (let field = 1; field <= fields; field++) {
		const where = `field ${field} of ${fields} («${label}»)`;
		for (const edit of edits[field - 1] ?? []) await tui.press(edit.key, edit.effect, `${where} to ${edit.what}`);
		const tab = await tui.press(KEY.tab, text => focused(text) !== undefined, `the focus to move on from ${where}`);
		label = focused(tui.text(tab)) ?? "";
		if ((label === FORM_SUBMIT) !== (field === fields)) throw new Error(`Tab ${field} of ${fields} put the focus on «${label}»`);
	}
	return tui.send(KEY.enter);
}

/**
 * The setup cases build the approved team this session's later screens read. `E2E_ONLY` selects one case, so a
 * stateful screen selected on its own would open the fixture's correctly blank session and fail far from the cause.
 * Name the missing prerequisite before launching the TUI rather than weakening the screen assertion.
 */
function requireApprovedTeam(files: StormFiles, name: string): void {
	if (!existsSync(files.configFile) || files.approvals().length === 0) {
		throw new Error(`${name} needs the approved team built by the setup cases; run the suite without E2E_ONLY (a single E2E_ONLY selector skips that setup)`);
	}
}

/** How a narrow run's terminal presents itself: a local one, a session over SSH, or one that asks for no colour. */
type NarrowTerminal = "local" | "ssh" | "no-color";

/**
 * The fixture as omp sees it from a terminal of that kind: the same profile, work dir and session, plus only the
 * variable that terminal sets. An SSH session is known by `SSH_CONNECTION`; `NO_COLOR` asks for plain text.
 */
function terminalEnv(terminal: NarrowTerminal): typeof env {
	if (terminal === "local") return env;
	const set = terminal === "ssh" ? { SSH_CONNECTION: "192.0.2.10 52000 192.0.2.20 22" } : { NO_COLOR: "1" };
	return { ...env, childEnv: { ...env.childEnv, ...set } };
}

/**
 * The narrow, motion-off run in one terminal appearance; the light variant proves no theme assumption. At 60 columns
 * and 18 rows or more the lane view is drawn (still, with motion off); below either the old single line with its radar
 * is, so `columns` and `rows` choose which of the two is proven. A terminal without colour draws neither: one plain
 * row. Whichever is drawn says what a person acts on (the phase, the declared progress, where the workers are found)
 * and leaves the round, worker, time and spend counters to `/storm status`.
 */
async function narrowMotionOff(background: "dark" | "light", columns = LANE_MIN_COLUMNS, rows = 30, terminal: NarrowTerminal = "local"): Promise<void> {
	if (ownedSession === undefined) throw new Error("the TUI fixture session was not created");
	const files = new StormFiles(env, ownedSession.id);
	requireApprovedTeam(files, `${background}: narrow motion-off`);
	const plain = terminal === "no-color";
	const lanes = !plain && columns >= LANE_MIN_COLUMNS && rows >= LANE_MIN_ROWS;
	const tui = new Tui(terminalEnv(terminal), { model: "fake/general-b", flags: ["--motion", "none"], columns, rows, background, resume: ownedSession.id, sessionDir: ownedSession.dir });
	const named = (name: string): string => `${background}, ${columns}x${rows}${terminal === "local" ? "" : `, ${terminal}`}: ${name}`;
	try {
		await readyForSubmission(tui);
		await tui.seen(0, () => (idleFooter(statusLine(tui)) ? true : undefined), named("narrow idle footer"), 30_000);
		const idle = statusLine(tui);
		check(named("the narrow footer uses the shared mark and an idle state"), idleFooter(idle), idle ?? "no status line");
		check(named("the narrow footer fits the terminal"), Bun.stringWidth(idle ?? "") <= columns, `${Bun.stringWidth(idle ?? "")} > ${columns}: ${idle}`);
		const before = files.runIds();
		const steps: Step[] = [plan("impl", "code"), { task: ["storm-implementer"], names: ["impl"], say: `E2E-CHILD-DELAY 6000 ${readProbe}` }, { awaitChild: true }];
		const started = await tui.submit(`/storm E2E-ROUTE ${b64({ action: "run" })} E2E-STEPS ${b64(steps)}`);
		await tui.seen(started, text => (phaseRow(text, "workers") !== undefined ? true : undefined), named("workers phase"), 30_000);
		const active = await tui.seen(started, text => {
			// The lane view's status row and the plain row carry the chips themselves; with lanes, the live lane proves active work.
			if (lanes || plain) {
				const header = phaseRow(text, "workers");
				return header?.includes("0/1") && header.includes(LOOKUP) && (plain || laneSequence(text, "impl").includes("running")) ? header : undefined;
			}
			// Under the radar the whole lookup fits: its hub step appears once the lane has its worker.
			const chips = chipsRow(text);
			return chips?.includes("0/1") && chips.includes(LOOKUP_FULL) ? chips : undefined;
		}, named(lanes ? "an active lane with its declared progress and worker lookup" : plain ? "one plain row with the declared progress and worker lookup" : "the row under the radar with the declared progress and the whole worker lookup"), 20_000);
		// Let the child's request land and the row repaint once; then the still row is what motion off should hold.
		let first = phaseRow(tui.text(started), "workers");
		let stableSince = Date.now();
		while (Date.now() - stableSince < 700) {
			await Bun.sleep(50);
			const row = phaseRow(tui.text(started), "workers");
			if (row !== first) {
				first = row;
				stableSince = Date.now();
			}
		}
		check(
			named("the live status names no round, worker, time or spend counter and no long criterion"),
			[first, active].every(row => row !== undefined && !ROUTINE_TELEMETRY.test(row) && !row.includes(TRACKED_CRITERION)),
			`${first} / ${active}`,
		);
		if (lanes) {
			// The status row loses its radar (the trunk carries the motion); every row of the view fits the terminal.
			const live = liveScreen(tui);
			check(
				named("the status row and the lane view fit the terminal width"),
				first !== undefined && !RADAR_FIELD.test(first) && live?.lanes === true && [first, active, ...(live?.rows ?? [])].every(line => Bun.stringWidth(line) <= columns),
				`${first} / ${active} / ${live?.rows.join(" | ")}`,
			);
			// The phase is named once, in the status row: the director's row names the director and no phase.
			const trunk = live?.rows[1] ?? "";
			check(named("the director's row carries no phase word of its own"), isTrunkRow(trunk) && !HANGUL.test(trunk.replace(TRUNK_LABEL, "")), trunk);
			// Motion off: the picture is repainted only when the run changes (the time axis moves with it), never on a
			// timer. At the 85 ms tick, 800 ms would paint about nine different trunk rows.
			const mark = tui.raw.length;
			await Bun.sleep(800);
			const second = phaseRow(tui.text(started), "workers");
			const painted = trunkFrames(tui.text(mark));
			const again = liveScreen(tui);
			check(
				named("motion off leaves the picture still: no timer repaints it"),
				first !== undefined && second === first && painted.size <= 2 && live !== undefined && again?.status === live.status,
				`${first === second}, ${painted.size} trunk rows in 800 ms, status row ${live?.status} → ${again?.status}`,
			);
		} else if (plain) {
			// NO_COLOR is a plain terminal: no picture and no radar at any size, the chips on the header's own row.
			const live = liveScreen(tui);
			check(
				named("without colour the live status is one plain row at the bottom, with no radar or picture, within the terminal"),
				first !== undefined && live !== undefined && live.rows.length === 1 && live.blankUnder === 0 && !RADAR_FIELD.test(first) && !BRAILLE.test(live.rows[0]!) &&
					Bun.stringWidth(first) <= columns && trunkFrames(tui.text(started)).size === 0,
				`${first} / ${live?.rows.join(" | ")}`,
			);
			await Bun.sleep(800);
			const second = phaseRow(tui.text(started), "workers");
			check(named("motion off leaves the plain row still"), first !== undefined && second === first, `${first} → ${second}`);
		} else {
			check(
				named("the single line keeps its phase, radar, declared progress and worker lookup within the terminal"),
				first !== undefined && RADAR_FIELD.test(first) && [first, active].every(line => Bun.stringWidth(line) <= columns) && trunkFrames(tui.text(started)).size === 0,
				`${first} / ${active}`,
			);
			await Bun.sleep(800);
			const second = phaseRow(tui.text(started), "workers");
			check(named("motion off leaves the radar still"), first !== undefined && second === first && radarFrames(tui.text(started), "workers").size === 1, `${first} → ${second}`);
		}
		const run = await files.finishedRun(before, 120_000);
		check(named("the narrow run verifies its accepted answer"),
			run.results?.some(row => row.id === "impl-answer" && row.state === "accepted") === true && run.status === "done" && run.endReason === "verified", `${run.status} ${run.endReason}`);
		await suite.eventually(
			named("the narrow status line carries the settled run"),
			() => statusLine(tui)?.startsWith(`${STORM_MARK} · 직전 실행 ✓ ${STATUS_DONE}`) === true,
			() => statusLine(tui) ?? "no status line",
			30_000,
		);
		if (background === "dark" && columns === LANE_MIN_COLUMNS && rows === 30 && terminal === "local") {
			const hub = await tui.submit("/storm");
			const full = await pickMenu(tui, hub, "Storm 메뉴", row => row.startsWith("전체 현황"), "전체 현황");
			check("the narrow hub reaches the dashboard without a second link above the menu", !tui.text(hub).includes("전체 현황은 /storm status"));
			await tui.shows(OVERLAY_HINT, full);
			const storage = await tui.press("4", text => text.includes("Storm 세션 데이터") || text.includes("저장 공간"), "the storage tab to show its actual inventory");
			const storageReport = tui.text(storage);
			check("a storage coverage gap has the OMP warning icon and a readable reason", /⚠[^\n]*(측정 불가|집계 누락|일부 누락)/u.test(storageReport));
			const runtime = await tui.press("\x1b[D", text => text.includes("서브에이전트") && text.includes("컨텍스트") && text.includes("후속 지시"), "Left to show readable worker details on the runtime tab");
			check("the narrow runtime view keeps worker metrics out of a wrapped table", !tui.text(runtime).includes("┌──"));
			check("the storage tab is reachable directly at 60 columns", tui.text(storage).includes("Storm 세션 데이터") || tui.text(storage).includes("저장 공간"));
			tui.send(KEY.enter);
		}
	} finally {
		await tui.close();
	}
}

/** OMP's ASCII setting, not a separate Storm switch. Change only the isolated fixture for this session. */
async function asciiDashboard(): Promise<void> {
	if (ownedSession === undefined) throw new Error("the TUI fixture session was not created");
	const files = new StormFiles(env, ownedSession.id);
	requireApprovedTeam(files, "the ASCII dashboard");
	const profile = join(env.agentDir, "config.yml");
	const original = readFileSync(profile, "utf8");
	writeFileSync(profile, `${original.trimEnd()}\nsymbolPreset: ascii\n`);
	const columns = 60;
	const resume = ownedSession;
	/** The ASCII preset spells the lookup's arrow `->`; around the Korean words a row draws ASCII alone. */
	const lookupAscii = LOOKUP_FULL.replace("→", "->");
	const asciiOnly = /^[\x20-\x7e\uac00-\ud7a3]*$/u;

	/**
	 * A roomy ASCII terminal: the spare width stays spare. The row keeps the compact progress and the whole lookup, and
	 * never brings back the long criterion or the round, worker, spend and time counters `/storm status` holds.
	 */
	async function asciiWideStatus(): Promise<void> {
		const wideColumns = 160;
		const wide = new Tui(env, { model: "fake/general-b", flags: ["--motion", "none"], columns: wideColumns, rows: 30, resume: resume.id, sessionDir: resume.dir });
		try {
			await readyForSubmission(wide);
			const before = files.runIds();
			const steps: Step[] = [plan("impl", "code"), { task: ["storm-implementer"], names: ["impl"], say: `E2E-CHILD-DELAY 2500 ${readProbe}` }, { awaitChild: true }];
			const started = await wide.submit(`/storm E2E-ROUTE ${b64({ action: "run" })} E2E-STEPS ${b64(steps)}`);
			const chips = await wide.seen(started, text => {
				const row = chipsRow(text, "ascii");
				return row?.includes("0/1") && row.includes(lookupAscii) ? row : undefined;
			}, "the wide ASCII row with the declared progress and the whole lookup", 20_000);
			check(
				"the wide ASCII row is the compact progress and the whole lookup: no criterion, round, worker, spend or time fills the spare width",
				/^> 이행 0\/1(?: |$)/u.test(chips) && chips.endsWith(lookupAscii) && !chips.includes(TRACKED_CRITERION) && !ROUTINE_TELEMETRY.test(chips),
				chips,
			);
			check("the wide ASCII row fits and draws only ASCII chrome around its Korean words", Bun.stringWidth(chips) <= wideColumns && asciiOnly.test(chips), chips);
			await files.finishedRun(before, 30_000);
		} finally {
			await wide.close();
		}
	}

	const tui = new Tui(env, { model: "fake/general-b", flags: ["--motion", "none"], columns, rows: 30, resume: resume.id, sessionDir: resume.dir });
	let closed = false;
	try {
		await readyForSubmission(tui);
		const before = files.runIds();
		const steps: Step[] = [plan("impl", "code"), { task: ["storm-implementer"], names: ["impl"], say: `E2E-CHILD-DELAY 2500 ${readProbe}` }, { awaitChild: true }];
		const started = await tui.submit(`/storm E2E-ROUTE ${b64({ action: "run" })} E2E-STEPS ${b64(steps)}`);
		const displayed = await tui.seen(started, text => {
			const state = text.split("\n").findLast(line => line.includes("STORM") && line.includes(RUN_APPEARANCE.workers.label));
			const chips = chipsRow(text, "ascii");
			return state && chips?.includes("0/1") && chips.includes(lookupAscii) ? { state: state.trim(), chips } : undefined;
		}, "the 60-column Storm phase and progress-first ASCII status with the worker lookup", 20_000);
		check(
			"the 60-column ASCII row leads with the declared progress and keeps the whole lookup, with no criterion or routine counter",
			/^> 이행 0\/1(?: |$)/u.test(displayed.chips) && displayed.chips.endsWith(lookupAscii) && !displayed.chips.includes(TRACKED_CRITERION) && !ROUTINE_TELEMETRY.test(displayed.chips),
			displayed.chips,
		);
		check(
			"the ASCII preset uses its own mark, phase and radar without Braille",
			displayed.state.startsWith(`~ STORM - ${RUN_APPEARANCE.workers.label}`) &&
				!/[\u2800-\u28ff]/u.test(displayed.state) &&
				/\[[ -~]{18}\]$/.test(displayed.state),
			`${displayed.state} / ${displayed.chips}`,
		);
		check(
			"the measured ASCII rows fit the actual terminal and draw only ASCII chrome around their Korean words",
			[displayed.state, displayed.chips].every(line => Bun.stringWidth(line) <= columns && asciiOnly.test(line)),
			`${displayed.state} / ${displayed.chips}`,
		);
		const run = await files.finishedRun(before, 30_000);
		check("the ASCII view run verifies its accepted answer",
			run.results?.some(row => row.id === "impl-answer" && row.state === "accepted") === true && run.status === "done" && run.endReason === "verified", `${run.status} ${run.endReason}`);
		const status = await tui.submit("/storm status");
		await tui.shows(OVERLAY_HINT, status);
		const storage = await tui.press("4", text => text.includes("Storm 세션 데이터") || text.includes("저장 공간"), "the ASCII status storage tab");
		check("the ASCII tab uses the host's warning symbol, not a Unicode glyph", /\[!\][^\n]*(측정 불가|집계 누락|일부 누락)/.test(tui.text(storage)));
		tui.send(KEY.enter);
		await tui.close();
		closed = true;
		// The roomier row must not spend its spare width on what the compact row left to `/storm status`.
		await asciiWideStatus();
	} finally {
		if (!closed) await tui.close();
		writeFileSync(profile, original);
	}
}

/**
 * A scenario that needs the approved team the setup scenarios build. Run whole, the team is already there. Run alone
 * (`E2E_ONLY`) or after a failed setup, the team is approved through RPC on the same native session first, so one
 * scenario can be tried, and one failed screen does not take every later scenario down with it. The two setup
 * scenarios that edit models through the picker are not covered: they are the only ones that need each other.
 */
async function ensureApprovedTeam(): Promise<void> {
	if (ownedSession === undefined) throw new Error("the TUI fixture session was not created");
	const files = new StormFiles(env, ownedSession.id);
	if (existsSync(files.configFile) && files.approvals().length > 0) return;
	const rpc = new Rpc(env, cancelAll, { model: "fake/general-b", resume: ownedSession.id, sessionDir: ownedSession.dir });
	try {
		await rpc.ready();
		await approveTeam(rpc, "on");
	} finally {
		await rpc.close();
	}
}

const scenario = (name: string, body: () => Promise<void>, timeoutMs?: number): Promise<void> =>
	suite.step(name, async () => {
		// The suite shares one profile, and a new TUI session carries in (or is offered) the repository's last approved
		// team. Every scenario here starts its new sessions from the recommendation, so an earlier scenario's team (its
		// required checks, its models) must not carry over: the carry records and the old suggestion are cleared.
		rmSync(dirname(lastTeamPath(env.agentDir, "0".repeat(64))), { recursive: true, force: true });
		rmSync(join(env.agentDir, "storm", "carry"), { recursive: true, force: true });
		await ensureApprovedTeam();
		await body();
	}, timeoutMs);

async function main(): Promise<void> {
	const outside = { id: OUTSIDE, cost: price(2, 8), context: 110_000, efforts: ["low", "high"] } as const;
	writeFileSync(join(env.agentDir, "models.yml"), modelsYml(env.port, { ...TEAM_PROVIDERS, fake: [...TEAM_PROVIDERS.fake, outside] }));
	writeFileSync(join(env.agentDir, "config.yml"), PROFILE_CONFIG);
	// The lane view scenarios judge the animal stage, which the profile's view choice turns on (the default has none).
	await writeViewMode(env.agentDir, "stage");
	for (const [name, content] of Object.entries({ "note.txt": "e2e note\n", "note2.txt": "e2e second note\n", "note3.txt": "e2e third note\n" })) writeFileSync(join(env.project, name), content);
	linkPlugin(env);

	// One real native session for the whole interactive suite: created through RPC so its id is public and its
	// transcript materialized, then resumed by every TUI scenario below. Storm's store for it starts empty.
	const seed = new Rpc(env, cancelAll, { model: "fake/general-b" });
	try {
		await seed.ready();
		await seed.turn(SESSION_SEED);
		await seed.identify();
		if (seed.sessionFile === undefined || !existsSync(seed.sessionFile)) throw new Error("the TUI fixture session wrote no transcript");
		ownedSession = { id: seed.sessionId, dir: seed.sessionDir };
	} finally {
		await seed.close();
	}

	await suite.step(
		"setup: edit the first recommendation, then approve",
		async () => {
			const llm = new LlmCursor(env);
			await session(async (tui, files) => {
				const typed = await tui.submit("/storm");
				const offered = await tui.selector(typed);
				check(
					"the first team offers its model editor and advanced settings before anything is saved",
					offered.includes(CHANGE_MODELS) && offered.includes(ADVANCED) && !offered.includes("역할별로 고르기") && !offered.includes(EDIT_MODELS) && !existsSync(files.configFile),
					JSON.stringify(offered),
				);
				if (offered.includes(FULL_VIEW)) check("a clipped proposal withholds approval", !offered.includes(APPROVE));
				// 모델 바꾸기 opens the role list; the role's 모델 바꾸기 opens omp's whole model list at once (Storm's choice
				// starred, no shortlist in between), and a model picked at Auto asks its effort next.
				let mark = await answer(tui, typed, CHANGE_MODELS);
				mark = await pickMenu(tui, mark, "바꿀 역할을 고르세요", row => row.startsWith("탐색"), "탐색");
				mark = await pickMenu(tui, mark, "탐색", row => row.startsWith(CHANGE_MODELS), CHANGE_MODELS);
				await tui.shows("Storm 모델 선택", mark);
				const starred = await tui.seen(mark, () => tui.screen().viewport.find(row => row.includes("★ 추천")), "Storm's recommendation starred in the picker", 15_000);
				const recommended = /[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/.exec(starred)?.[0];
				check(
					"the role's model change opens the full list with Storm's choice starred and no shortlist",
					recommended !== undefined && !tui.text(mark).includes("모델을 고르세요") && tui.screen().viewport.some(row => row.includes("fake2/")) && tui.screen().viewport.some(row => row.includes("fake/")),
					tui.screen().viewport.join("\n"),
				);
				// Another catalog model than Storm's choice, found by typing; the outside model stays for the next step.
				const chosen = ["fake/general-b", "fake2/general-e", "fake/premium-c", "fake/cheap-a"].find(selector => selector !== recommended)!;
				await tui.press(chosen, text => text.includes(chosen) && pickerLevel(text) === "auto", `the picker to find ${chosen} at its default`);
				mark = tui.send(KEY.enter);
				const next = await tui.seen(mark, text => (text.includes(`${chosen} · effort를 고르세요`) ? "effort" : text.includes("바꿀 역할을 고르세요") ? "roles" : undefined), "the effort list or the role list after the pick", 15_000);
				let alternative: string | undefined;
				if (next === "effort") {
					const efforts = await richMenuRows(tui, mark, `${chosen} · effort를 고르세요`);
					alternative = efforts.find(row => effortLabel(row) !== undefined && effortLabel(row) !== effortLabel(efforts[0] ?? "")) ?? efforts[0];
					if (alternative === undefined) throw new Error(`the chosen model offers no effort: ${JSON.stringify(efforts)}`);
					mark = await pickMenu(tui, mark, `${chosen} · effort를 고르세요`, row => row === alternative, alternative);
				}
				mark = await pickMenu(tui, mark, "바꿀 역할을 고르세요", row => row.startsWith(DONE), DONE);
				await tui.selector(mark);
				check("editing the recommendation in setup still requires approval", !existsSync(files.configFile));
				// `answer` opens the full view when the panel is cut, so the disclosure is on screen either way.
				const approved = await answer(tui, mark, APPROVE);
				check("the edited proposal still discloses that approval turns automatic delegation on", tui.text(mark).includes(TURNS_AUTO_ON), tui.text(mark).slice(-400));
				// Storm writes the approval and the config, then the personal choice the approval now implies.
				await suite.eventually("approve saves the config and one approval", () => existsSync(files.configFile) && files.approvals().length === 1, () => `approvals=${files.approvals().length}`);
				check(
					"the approved team keeps the chosen model and its effort",
					parseModelEntry(files.config().roles.explorer?.models[0] ?? "").selector === chosen &&
						parseModelEntry(files.config().roles.explorer?.models[0] ?? "").effort === (alternative === undefined ? undefined : effortLabel(alternative)),
					`${files.config().roles.explorer?.models[0]} expected=${chosen}:${alternative === undefined ? "-" : effortLabel(alternative)}`,
				);
				if (files.storeDir() === undefined) throw new Error("the approval store is missing");
				const deadline = Date.now() + 15_000;
				while (Date.now() < deadline && (await readAutoDelegationChoice(files.sessionDir)) !== "on") await Bun.sleep(50);
				check("the single team approval persisted automatic delegation on", (await readAutoDelegationChoice(files.sessionDir)) === "on", await readAutoDelegationChoice(files.sessionDir));
				check("no separate automatic-delegation prompt followed approval", !tui.text(approved).includes(OLD_PROMPT), tui.text(approved).slice(-400));
				// The composer answers rather than a hidden prompt taking the keys.
				const status = await tui.submit("/storm status");
				await tui.shows(OVERLAY_HINT, status);
				const report = tui.text(status);
				const heading = `${STORM_MARK} · ${IDLE.label} · v${STORM_VERSION}`;
				const head = report.indexOf(heading);
				check("the overview leads with the shared mark and idle state without listing role models", head >= 0 && !report.includes("역할별 모델"), report.slice(Math.max(0, head), Math.max(0, head) + 300));
				const team = await tui.press("2", text => text.includes("팀 설정") && text.includes("승인됨"), "the team tab after setup");
				check("the team tab shows the approved priority", tui.text(team).includes(`우선순위 ${priorityLabel(files.config().priority)}`), `priority=${files.config().priority}`);
				const workers = files.config().roles.implementer?.workers;
				check("the fresh team shows the implementer range without a duplicate team limit",
					typeof workers === "object" && workers.min === 1 && workers.max === 4 &&
					!Object.hasOwn(files.config(), "parallelism") && !tui.text(team).includes("병렬도"),
					tui.text(team).slice(-400));
				tui.send(KEY.enter);
				await suite.eventually("the calm idle footer names the approved team", () => idleFooter(statusLine(tui)), () => statusLine(tui) ?? "no status line");
				const calm = statusLine(tui);
				await Bun.sleep(500);
				check("the idle footer stays still", statusLine(tui) === calm, `${calm} → ${statusLine(tui)}`);
				check("no model request during setup", llm.all().filter(entry => entry.who !== "side").length === 0, `requests=${llm.all().length}`);
			});
		},
		180_000,
	);

	await suite.step(
		"setup: role pages open the full model picker with its effort",
		async () => {
			if (ownedSession === undefined) throw new Error("the TUI fixture session was not created");
			const files = new StormFiles(env, ownedSession.id);
			const before = files.config();
			const approvals = files.approvals().length;
			const llm = new LlmCursor(env);
			await session(async (tui, files) => {
				let mark = await answer(tui, await tui.submit("/storm setup"), CHANGE_MODELS);
				mark = await pickMenu(tui, mark, "바꿀 역할을 고르세요", row => row.startsWith("탐색"), "탐색");
				// The role menu's 모델 바꾸기 opens omp's full model list at once: no shortlist in between.
				mark = await pickMenu(tui, mark, "탐색", row => row.startsWith(CHANGE_MODELS), CHANGE_MODELS);
				await tui.shows("Storm 모델 선택", mark);
				check("the full picker opens without a shortlist", !tui.text(mark).includes("모델을 고르세요"), tui.text(mark).slice(-400));
				await tui.press(OUTSIDE, text => text.includes(OUTSIDE) && pickerLevel(text) === "auto", "the native picker to find the outside model at its default");
				await stepEffort(tui, "off");
				await tui.press(KEY.enter, text => text.includes("Off는 Storm effort가 아닙니다"), "Off to be refused without leaving the native picker");
				await stepEffort(tui, "low");
				// omp's pick brought the effort with the model, so the role list comes back and no effort list follows.
				const picked = tui.send(KEY.enter);
				await tui.shows("바꿀 역할을 고르세요", picked);
				check("the native pick's effort asks nothing more", !tui.text(picked).includes("effort를 고르세요"), tui.text(picked).slice(-400));
				mark = await pickMenu(tui, picked, "바꿀 역할을 고르세요", row => row.startsWith(DONE), DONE);
				// Worker ranges moved to 고급 설정: one form for every role, then the run settings.
				mark = await answer(tui, mark, ADVANCED);
				const settings = await submitForm(tui, mark, "탐색 워커 최대", 2 * ROLES.length + 6, { 1: [RETYPE("3")] });
				await tui.selector(settings);
				check("role and advanced pages don't save without approval", files.approvals().length === approvals && JSON.stringify(files.config()) === JSON.stringify(before));
				await answer(tui, settings, APPROVE);
				await suite.eventually("the selected model, its effort and worker limit are saved", () => {
					const role = files.config().roles.explorer;
					return role?.models[0] === `fake/${OUTSIDE}:low` && typeof role.workers === "object" && role.workers.max === 3 && files.approvals().length === approvals + 1;
				});
				check("the other roles keep their models", primary(files.config(), "implementer") === primary(before, "implementer"));
				check(
					"re-setup neither asks the automatic-delegation question nor turns it off",
					(await readAutoDelegationChoice(files.sessionDir)) === "on" && !tui.text(settings).includes(OLD_PROMPT),
					await readAutoDelegationChoice(files.sessionDir),
				);
				check("setup made no model request", llm.all().filter(entry => entry.who !== "side").length === 0);
				const ordinary = new LlmCursor(env);
				await tui.submit("hello after the model picker");
				await until(() => mains(ordinary.all())[0], 15_000, "the first main request after the interview");
				check("the native picker did not switch the session model", mains(ordinary.all())[0]?.model === "general-b");
			});
		},
		240_000,
	);

	await scenario("carry: a TUI approval with the scope line takes the team into a new session of the repository", async () => {
		const carryDir = join(env.agentDir, "storm", "carry");
		/** A new native session with a transcript and no Storm team yet. */
		const bareSession = async (text: string): Promise<{ id: string; dir: string }> => {
			const seed = new Rpc(env, cancelAll, { model: "fake/general-b" });
			try {
				await seed.ready();
				await seed.turn(text);
				await seed.identify();
				return { id: seed.sessionId, dir: seed.sessionDir };
			} finally {
				await seed.close();
			}
		};
		const first = await bareSession("Storm carry fixture: first session.");
		const approving = new Tui(env, { model: "fake/general-b", flags: ["--motion", "none"], resume: first.id, sessionDir: first.dir });
		try {
			await approving.ready();
			const typed = await approving.submit("/storm");
			await approving.selector(typed);
			// The line wraps inside the dialog's frame: compare without spaces, breaks and border glyphs.
			const flat = (text: string): string => text.replace(/[\s│┃|]+/gu, "");
			check("the first approval says it covers new sessions of this repository", flat(approving.text(typed)).includes(flat("이 승인은 이 저장소의 새 세션에도 적용됩니다")), approving.text(typed).slice(-600));
			await answer(approving, typed, APPROVE);
			const firstFiles = new StormFiles(env, first.id);
			await suite.eventually("the approval is saved and the repository's team record written", () => firstFiles.approvals().length === 1 && existsSync(carryDir) && readdirSync(carryDir).some(name => /^[0-9a-f]{64}\.json$/.test(name)), () => (existsSync(carryDir) ? readdirSync(carryDir).join(",") : "no carry dir"));
		} finally {
			await approving.close();
		}

		const second = await bareSession("Storm carry fixture: second session.");
		const carried = new Tui(env, { model: "fake/general-b", flags: ["--motion", "none"], resume: second.id, sessionDir: second.dir });
		try {
			await carried.ready();
			await carried.shows("이전에 승인한 팀을 이 세션에 적용했습니다", 0, 30_000);
			const secondFiles = new StormFiles(env, second.id);
			const firstFiles = new StormFiles(env, first.id);
			check("the new session holds the same team and its own approval, asked nothing", secondFiles.approvals().length === 1 && secondFiles.configBytes() !== null && JSON.stringify(secondFiles.config()) === JSON.stringify(firstFiles.config()), `approvals=${secondFiles.approvals().length}`);
			check("the carried session took the repository's automatic-delegation choice", (await readAutoDelegationChoice(secondFiles.sessionDir)) === "on", await readAutoDelegationChoice(secondFiles.sessionDir));
		} finally {
			await carried.close();
		}
	}, 240_000);

	await suite.step("setup: one approved Storm slot can change effort without walking the interview", async () => {
		await session(async (tui, files) => {
			const before = files.config();
			const approvals = files.approvals().length;
			const bytes = files.configBytes();
			const llm = new LlmCursor(env);
			// Changing the team lives in the hub's 설정 panel.
			const hub = await tui.submit("/storm");
			const settings = await pickMenu(tui, hub, "Storm 메뉴", row => row.startsWith("설정"), "설정");
			const roles = await pickMenu(tui, settings, "Storm 설정", row => row.startsWith(EDIT_MODELS), EDIT_MODELS);
			const roleRows = await richMenuRows(tui, roles, "바꿀 역할을 고르세요");
			check(
				"the role list carries the role's model and effective effort without a second list",
				roleRows.some(row => row.startsWith("탐색") && row.includes(OUTSIDE) && row.includes("low")),
				JSON.stringify(roleRows),
			);
			// One role's model picker, opened on the model it runs on at its effort: no interview, no slot list, no shortlist.
			const pickRole = async (from: number): Promise<number> => {
				const role = await pickMenu(tui, from, "바꿀 역할을 고르세요", row => row.startsWith("탐색"), "탐색");
				const menu = await richMenuRows(tui, role, "탐색");
				check(
					"the role menu names the model and its effective draft effort",
					menu.some(row => row.startsWith(CHANGE_MODELS) && row.includes(OUTSIDE) && row.includes("low")),
					JSON.stringify(menu),
				);
				return pickMenu(tui, role, "탐색", row => row.startsWith(CHANGE_MODELS), CHANGE_MODELS);
			};
			const openPicker = async (from: number): Promise<number> => {
				await tui.seen(from, text => (text.includes("Storm 모델 선택") && text.includes(OUTSIDE) && pickerLevel(text) === "low" ? true : undefined), "the picker on the role's model at its effort", 15_000);
				return from;
			};
			const first = await openPicker(await pickRole(roles));
			check("the picker opens on the role's model, marked current, at the effort it runs with", tui.text(first).includes("(현재)") && !tui.text(first).includes("모델을 고르세요"), tui.text(first).slice(-400));
			await tui.press(KEY.right, text => pickerLevel(text) === "high", "the picker to step to high");
			const escaped = tui.send("\x1b");
			await richMenuRows(tui, escaped, "바꿀 역할을 고르세요");
			check("Escape returns to role selection without writing the pending effort", files.configBytes() === bytes && files.approvals().length === approvals);
			await openPicker(await pickRole(escaped));
			await stepEffort(tui, "high");
			// The picker carries the model and its effort together: no effort list follows.
			const edited = tui.send(KEY.enter);
			await richMenuRows(tui, edited, "바꿀 역할을 고르세요");
			check("a pick with its effort asks nothing more", !tui.text(edited).includes("effort를 고르세요"), tui.text(edited).slice(-400));
			const reviewMark = await pickMenu(tui, edited, "바꿀 역할을 고르세요", row => row.startsWith(DONE), DONE);
			await tui.selector(reviewMark);
			const diff = tui.text(reviewMark);
			check("the approval shows the old and new effort even though the model name did not change", diff.includes(`${OUTSIDE}:low`) && diff.includes(`${OUTSIDE}:high`));
			check("the in-memory draft keeps high while the approved file still has low", files.configBytes() === bytes && files.approvals().length === approvals);
			await answer(tui, reviewMark, APPROVE);
			await suite.eventually(
				"the one-slot effort is saved only after approval",
				() => files.config().roles.explorer?.models[0] === `fake/${OUTSIDE}:high` && files.approvals().length === approvals + 1,
			);
			const expected = structuredClone(before);
			expected.roles.explorer!.models[0] = `fake/${OUTSIDE}:high`;
			check("the other slots, roles and policies stay unchanged", JSON.stringify(files.config()) === JSON.stringify(expected));
			check("partial editing makes no model call", mains(llm.all()).length === 0);
			await tui.submit("Hello. No repository task.");
			const main = await until(() => mains(llm.all())[0], 15_000, "the next main provider request");
			check("the role editor never changed the main OMP model or effort", main.model === OUTSIDE && main.effort === "low", JSON.stringify(main));
		}, `fake/${OUTSIDE}`, ["--thinking", "low"]);
	}, 180_000);

	await scenario(
		"a plain request delivers a verified answer without file changes",
		async () => {
			const llm = new LlmCursor(env);
			await session(async (tui, files) => {
				const steps: Step[] = [plan("impl", "code"), { task: ["storm-implementer"], names: ["impl"], say: readProbe }];
				const run = await runOf(tui, files, `/storm E2E-ROUTE ${b64({ action: "run" })} E2E-STEPS ${b64(steps)}`, 150_000);
				check("one side turn routed it", llm.of("route").length === 1, `route=${llm.of("route").length}`);
				check("one turn, ended with accepted evidence", run.turns === 1 && run.endReason === "verified" && run.status === "done", `turns=${run.turns} ${run.endReason} ${run.status}`);
				check("its subagent ran on the approved model", run.spawns.length === 1 && run.spawns[0]?.outcome === "routed" && run.agents?.length === 1, JSON.stringify(run.spawns.map(spawn => spawn.outcome)));
				check("it ended once", files.index().filter(line => line.runId === run.runId).length === 1);
				// The end is the status line's one sentence: the conversation gets no card, and the next prompt drops the line.
				await suite.eventually(
					"the status line carries the settled run",
					() => statusLine(tui)?.startsWith(`${STORM_MARK} · 직전 실행 ✓ ${STATUS_DONE}`) === true,
					() => statusLine(tui) ?? "no status line",
					30_000,
				);
				check("the end draws no closeout record in the conversation", !tui.history().some(row => row.includes(CLOSEOUT_HEADING)), tui.history().slice(-8).join("\n"));
				check(
					"the start posts no announcement and the handoff was not drawn",
					tui.history().every(row => !row.includes("Storm 실행을 시작합니다") && !row.includes("이번에 만들 결과") && !row.includes("<storm-run")),
					tui.history().slice(-8).join("\n"),
				);
			});
		},
		240_000,
	);

	await scenario("a short clean automatic run leaves no record in the conversation and the status line carries its judgment", async () => {
		const llm = new LlmCursor(env);
		await session(async (tui, files) => {
			const scope = { name: "scope", kind: "explore", goal: "Locate the first input boundary", results: [trackedAnswer("scope-answer")] };
			const compare = { name: "compare", kind: "code", goal: "Compare the current evidence without changing files", results: [trackedAnswer("compare-answer")] };
			const setPlan = (...lanes: Array<typeof scope & { progress?: string }>): Step => ({ storm: { action: "plan", plan: { lanes } } });
			const steps: Step[] = [
				setPlan(scope),
				{ task: ["storm-explorer"], names: ["scope"], say: readProbe },
				setPlan({ ...scope, goal: "Located the first input boundary (완료)" }, compare),
				setPlan({ ...scope, progress: "Located the first input boundary (완료)" }, compare),
				{ task: ["storm-implementer"], names: ["compare"], say: readProbe },
			];
			const before = files.runIds();
			const sessionFile = sessionFileIn(ownedSession!.dir, ownedSession!.id);
			const savedBefore = sessionFile === undefined ? 0 : persistedStormRecords(sessionFile).length;
			await tui.submit(`E2E-STEPS ${b64(steps)}`);
			const run = await files.finishedRun(before, 60_000);
			// A clean run's judgment is the status line; the conversation gets neither a record nor a start notice.
			const line = await until(() => {
				const value = statusLine(tui);
				return value?.startsWith(`${STORM_MARK} · 직전 실행 ✓ ${STATUS_DONE}`) && value.includes("결과 2/2") ? value : undefined;
			}, 20_000, "the settled status line of the clean run");
			check("the status line names the completion and the accepted results", line.includes("필수 결과 이행"), line);
			const screen = tui.history();
			check(
				"the conversation holds no closeout title or card",
				screen.every(row => !row.includes(CLOSEOUT_HEADING) && !row.includes("직접:")),
				JSON.stringify(screen.filter(row => row.includes(CLOSEOUT_HEADING) || row.includes("직접:"))),
			);
			check(
				"no start announcement or hidden handoff was drawn",
				screen.every(row => !row.includes("Storm 실행을 시작합니다") && !row.includes("이번에 만들 결과") && !row.includes("<storm-run")),
				JSON.stringify(screen.filter(row => row.includes("실행을 시작합니다") || row.includes("<storm-run"))),
			);
			check(
				"the session file saved no closeout record for this run",
				sessionFile !== undefined && persistedStormRecords(sessionFile).length === savedBefore && persistedStormRecords(sessionFile).every(entry => entry.details?.runId !== run.runId),
				`saved=${sessionFile === undefined ? "no file" : persistedStormRecords(sessionFile).length} before=${savedBefore}`,
			);
			check(
				"updating progress preserves real completed coverage even though a changed goal was refused",
				run.endReason === "verified" && run.turns === 1 && run.spawns.filter(spawn => spawn.outcome === "routed").length === 2 &&
					run.plan?.lanes[0]?.goal === scope.goal && run.plan?.lanes[0]?.progress?.includes("(완료)") === true,
				`${run.status}/${run.endReason} in ${run.turns} turns`,
			);
			check("the director was told to leave an assigned goal alone", mains(llm.all()).some(entry => entry.lastTool.includes("계획 레인 'scope'") && entry.lastTool.includes("progress")));
			check("the start opened exactly one run and used no classifier", files.runIds().size === before.size + 1 && llm.of("route").length === 0);
			// No menu was registered, so a bare number is ordinary model input and dispatches nothing.
			const ordinary = new LlmCursor(env);
			const after = files.runIds().size;
			await tui.submit("1");
			await until(() => mains(ordinary.all()).find(entry => /(?:^|\n)1\s*$/.test(entry.lastUser)), 15_000, "a number after the settled line");
			check("a number after the one-line status is ordinary model input and starts no run", files.runIds().size === after && ordinary.of("route").length === 0);
			await suite.eventually("the settled line drops on the next user prompt", () => idleFooter(statusLine(tui)), () => statusLine(tui) ?? "no status line", 30_000);
		});
	}, 180_000);

	await scenario("an incomplete run draws no card: the status line and the status view carry it, and an old saved card still replays", async () => {
		if (ownedSession === undefined) throw new Error("the TUI fixture session was not created");
		const resume = ownedSession;
		const files = new StormFiles(env, resume.id);
		requireApprovedTeam(files, "the incomplete run without a card");
		const columns = 60;
		const changed = join(env.project, CARD_FILE);
		// The declared file change is accepted, but the run is still incomplete: no independent review was performed.
		const steps: Step[] = [
			{ storm: { action: "plan", plan: { lanes: [{ name: "impl", kind: "code", results: [{ id: "card-change", kind: "change", criterion: `the implementer wrote ${CARD_FILE}`, path: CARD_FILE, contains: "storm child change" }] }] } } },
			{ task: ["storm-implementer"], names: ["impl"], say: `E2E-CHILD-WRITE ${CARD_FILE}` },
		];
		const sessionFile = sessionFileIn(resume.dir, resume.id);
		const savedBefore = sessionFile === undefined ? 0 : persistedStormRecords(sessionFile).length;
		let card: RunRecord | undefined;
		const tui = new Tui(env, { model: "fake/general-b", flags: ["--motion", "none"], columns, rows: 40, resume: resume.id, sessionDir: resume.dir });
		try {
			await readyForSubmission(tui);
			const before = files.runIds();
			await tui.submit(`/storm E2E-ROUTE ${b64({ action: "run", rounds: 2 })} E2E-STEPS ${b64(steps)}`);
			card = await files.finishedRun(before, 150_000);
			check("the accepted result does not certify an unreviewed run", card.status === "stopped" && card.endReason === "round-limit" && card.results?.some(row => row.id === "card-change" && row.state === "accepted") === true, `${card.status}/${card.endReason}`);
			await suite.eventually(
				"the settled status line names the round limit and the accepted result",
				() => {
					const line = statusLine(tui);
					return line?.startsWith(`${STORM_MARK} · 직전 실행 ⚠ 중단 · 라운드 한도`) === true && line.includes("결과 1/1");
				},
				() => statusLine(tui) ?? "no status line",
				30_000,
			);
			const painted = tui.history();
			check(
				"the conversation holds no closeout card or title",
				painted.every(row => !row.includes(CLOSEOUT_HEADING)),
				JSON.stringify(painted.filter(row => row.includes(CLOSEOUT_HEADING))),
			);
			check(
				"the end saved no closeout record",
				sessionFile !== undefined && persistedStormRecords(sessionFile).length === savedBefore && persistedStormRecords(sessionFile).every(entry => entry.details?.runId !== card!.runId),
				`saved=${sessionFile === undefined ? "no file" : persistedStormRecords(sessionFile).length} before=${savedBefore}`,
			);
			// A round-limit end owes one closeout facts turn: it opens unseen and must settle before a command is typed.
			const closeout = new LlmCursor(env);
			const facts = await until(
				() => {
					const found = factsOf(closeout.all()).filter(block => block.run === card!.runId);
					return found.length > 0 ? found : undefined;
				},
				20_000,
				"the round-limit facts turn",
			).catch(() => []);
			check("the round-limit end owes exactly one closeout facts turn", facts.length === 1 && facts[0]?.mode === "closeout", JSON.stringify(facts));
			await Bun.sleep(1_500);
			// The status view carries the run, its end and the open row without a model request.
			const quiet = new LlmCursor(env);
			const statusMark = await tui.submit("/storm status");
			await tui.shows(OVERLAY_HINT, statusMark);
			const status = tui.text(statusMark);
			check("the status view names the run, its end and the open result", status.includes(card.runId) && status.includes("card-change") && status.includes(endLabel("round-limit")), status.slice(0, 1200));
			check("the status view asked the model nothing", quiet.all().length === 0, JSON.stringify(quiet.all().map(entry => [entry.who, entry.lastUser.slice(0, 80)])));
			tui.send(KEY.enter);
			// No menu was registered, so a bare number is ordinary model input and dispatches nothing.
			const runs = files.runIds().size;
			const ordinary = new LlmCursor(env);
			await tui.submit("1");
			await until(() => mains(ordinary.all()).find(entry => /(?:^|\n)1\s*$/.test(entry.lastUser)), 20_000, "a number after the settled line");
			check("a number is not a numbered choice: it is model input and starts no run", files.runIds().size === runs && ordinary.of("route").length === 0);
			cardRunId = card.runId;
		} finally {
			await tui.close();
			rmSync(changed, { force: true });
		}

		// An older session's card is a fixed fixture in a session of its own: a restart draws it, and it restores no choice.
		const old = await seedOwnSession(SESSION_SEED);
		appendOldCard(sessionFileIn(old.dir, old.id));
		const oldFiles = new StormFiles(env, old.id);
		const again = new Tui(env, { model: "fake/general-b", flags: ["--motion", "none"], columns, rows: 40, resume: old.id, sessionDir: old.dir });
		try {
			await readyForSubmission(again);
			await again.shows("E2E-OLD-CARD", 0, 30_000);
			const replay = again.history().join("\n");
			check(
				"the old saved card is drawn again from the session file",
				replay.includes(CLOSEOUT_HEADING) && replay.includes("E2E-OLD-CARD"),
				again.history().slice(-12).join("\n"),
			);
			const runs = oldFiles.runIds().size;
			const ordinary = new LlmCursor(env);
			await again.submit("1");
			await until(() => mains(ordinary.all()).find(entry => /(?:^|\n)1\s*$/.test(entry.lastUser)), 20_000, "a number after the restart");
			check("a restart restores no numbered choice: the number is model input and starts no run", oldFiles.runIds().size === runs && ordinary.of("route").length === 0);
		} finally {
			await again.close();
		}
	}, 360_000);

	await scenario("a run stopped with /storm stop is resumed from the hub's first row and carries the goal's totals", async () => {
		if (ownedSession === undefined) throw new Error("the TUI fixture session was not created");
		const resume = ownedSession;
		const files = new StormFiles(env, resume.id);
		requireApprovedTeam(files, "the goal totals across a hub resume");
		const tui = new Tui(env, { model: "fake/general-b", flags: ["--motion", "none"], resume: resume.id, sessionDir: resume.dir });
		try {
			await readyForSubmission(tui);
			const before = files.runIds();
			// A plan-only turn makes no progress: the run stays open, waiting for the user.
			await tui.submit(`/storm E2E-ROUTE ${b64({ action: "run" })} E2E-STEPS ${b64([plan("scan", "design")] as Step[])}`);
			const opened = await until(() => files.runs().find(run => !before.has(run.runId)), 30_000, "the planned run to open");
			const waiting = await waitingRun(files, opened.runId, undefined, 60_000);
			check(
				"the plan-only turn leaves the run open in a wait",
				waiting.status === "running" && waiting.endedAt === undefined && waiting.waiting !== undefined,
				`${waiting.status}/${waiting.waiting?.cause ?? "?"}`,
			);
			// /storm stop closes it; the hub then offers the resume as its first row.
			await tui.submit("/storm stop");
			const stopped = await endedRun(files, opened.runId, 60_000);
			check("the stop closes the waiting run as interrupted", stopped.status === "stopped" && stopped.endReason === "interrupted", `${stopped.status}/${stopped.endReason ?? "?"}`);
			const closedIds = files.runIds();
			const menu = await tui.submit("/storm");
			const first = await tui.seen(menu, text => (text.includes("Storm 메뉴") ? focused(text) : undefined), "the hub menu", 15_000);
			check("the hub offers the stopped run's resume first", hubLabel(first, MENU_RESUME), first);
			await pickMenu(tui, menu, "Storm 메뉴", row => row.startsWith(MENU_RESUME), MENU_RESUME);
			const openedAgain = await until(() => files.runs().find(run => !closedIds.has(run.runId)), 90_000, "the resumed run to open");
			const resumed = await waitingRun(files, openedAgain.runId, undefined, 90_000);
			check(
				"the resume continues the stopped run and carries its cost, time and rounds",
				resumed.resumeOf === stopped.runId && resumed.followUpOf === undefined && resumed.goal?.firstRunId === stopped.runId && resumed.goal.runs === 1 &&
					resumed.goal.usd === stopped.costUsd && resumed.goal.ms === activeMs(stopped) && resumed.goal.turns === stopped.turns,
				`resumeOf=${resumed.resumeOf} goal=${JSON.stringify(resumed.goal ?? null)} stopped=${stopped.costUsd}/${activeMs(stopped)}/${stopped.turns}`,
			);
			const statusMark = await tui.submit("/storm status");
			await tui.shows(OVERLAY_HINT, statusMark);
			const view = tui.text(statusMark);
			const expected = goalText(goalTotals(resumed, Date.now()));
			check("the status view carries the goal's totals for the resumed run", expected !== undefined && view.includes(`${GOAL_LABEL}: ${expected}`), `expected=${expected} ${view.slice(0, 900)}`);
			tui.send(KEY.enter);
			// The resumed run replays the plan and waits again; stop it so the scenarios after this one start with no open run.
			await tui.submit("/storm stop");
			const closed = await endedRun(files, resumed.runId, 60_000);
			check("the resumed run closes as interrupted too", closed.endReason === "interrupted", `${closed.status}/${closed.endReason ?? "?"}`);
		} finally {
			await tui.close();
		}
	}, 300_000);

	await scenario(
		"a native ask pauses the run and its answer resumes it",
		async () => {
			const llm = new LlmCursor(env);
			await session(async (tui, files) => {
				const steps: Step[] = [plan("scan", "explore"), { ask: ASK_FORM }, { task: ["storm-explorer"], names: ["scan"], say: `E2E-CHILD-DELAY 1200 ${readProbe}` }, { awaitChild: true }];
				const before = files.runIds();
				const started = await tui.submit(`/storm E2E-ROUTE ${b64({ action: "run" })} E2E-STEPS ${b64(steps)}`);
				await tui.seen(
					started,
					text =>
						text.includes(phaseHeader("waiting-user")) &&
						text.includes("E2E-QUESTION") &&
						text.includes("E2E-ANSWER") &&
						text.includes("Submit")
							? true
							: undefined,
					"the native ask while the run waits",
					60_000,
				);
				const shown = tui.text(started);
				const askAt = shown.lastIndexOf("E2E 확인");
				const askPanel = askAt >= 0 ? shown.slice(askAt) : shown;
				check("the live widget shows the waiting phase", shown.includes(phaseHeader("waiting-user")), shown.slice(-500));
				check(
					"the ask is omp's native form with a named control",
					shown.includes("Ask") && askPanel.includes("E2E-QUESTION") && askPanel.includes("E2E-ANSWER"),
					askPanel.slice(-600),
				);
				check("the native ask offers Submit", askPanel.includes("Submit"), askPanel.slice(-600));
				check(
					"waiting for the user shows the lane view under a status row that has no radar field",
					trunkFrames(shown).size >= 1 && radarFrames(shown, "waiting-user").size === 0,
					`trunk=${trunkFrames(shown).size} radar=${radarFrames(shown, "waiting-user").size}`,
				);
				const live = await until(() => files.runs().find(run => !before.has(run.runId) && run.status === "running"), 20_000, "the asked run to be active");
				await tui.press(ASK_ANSWER, text => text.includes(ASK_ANSWER), "the ask control to show the answer");
				/** The exact answer as the fake provider saw it, not merely text left in the form. */
				const answerArrived = (): boolean =>
					mains(llm.all()).some(entry => entry.lastTool.includes("e2e-answer") && entry.lastTool.includes(ASK_ANSWER));
				/** The Ask result card the host adds once the answer was submitted (check glyph differs by version). */
				const answerResult = (text: string): boolean => text.includes(`✔ ${ASK_ANSWER}`) || text.includes(`✓ ${ASK_ANSWER}`);
				// One host focuses Submit on the first Enter; another submits on it. Wait for whichever actually happened,
				// then send the second Enter only when the form still shows Submit focused.
				const first = tui.send(KEY.enter);
				const outcome = await until(
					() => {
						const text = tui.text(first);
						if (answerArrived() || answerResult(text)) return "submitted" as const;
						if (focused(text) === "Submit") return "focus" as const;
						return undefined;
					},
					60_000,
					"the ask to focus Submit or submit",
				);
				if (outcome === "focus") {
					// Give the submit-on-first-Enter path one local provider round before pressing again.
					const grace = Date.now() + 1_500;
					let submitted = false;
					while (!submitted && Date.now() < grace) {
						await Bun.sleep(50);
						submitted = answerArrived() || answerResult(tui.text(first));
					}
					if (!submitted) tui.send(KEY.enter);
				}
				const frames = await tui.seen(
					first,
					text => {
						const rows = trunkFrames(text);
						return rows.size >= 2 && phaseRow(text, "workers") !== undefined ? rows : undefined;
					},
					"the answered run to resume with at least two distinct frames of the lane view's trunk",
					15_000,
				);
				console.log(`     real trunk frames: ${frames.size}`);
				await until(answerArrived, 30_000, "the named answer to reach the director");
				const run = await files.finishedRun(before, 150_000);
				check("the answer resumed the same run", run.runId === live.runId && run.status !== "running", `${run.runId} vs ${live.runId} ${run.status}`);
				const unrelated = mains(llm.all()).map(entry => entry.lastUser).find(user => user.includes(`<storm-run id="${run.runId}"`)) ?? "";
				check(
					"an unrelated new run's handoff carries no earlier run's final facts",
					run.followUpOf === undefined && run.resumeOf === undefined && unrelated !== "" && !unrelated.includes("E2E-CARD-RESULT") && (cardRunId === undefined || !unrelated.includes(cardRunId)),
					unrelated.slice(0, 800),
				);
				check("the answered run verifies its result after one round", run.endReason === "verified" && run.turns === 1, `${run.status} ${run.endReason} turns=${run.turns}`);
				await suite.eventually(
					"the status line carries the answered run",
					() => statusLine(tui)?.startsWith(`${STORM_MARK} · 직전 실행 ✓ ${STATUS_DONE}`) === true,
					() => statusLine(tui) ?? "no status line",
					30_000,
				);
			});
		},
		180_000,
	);

	await scenario(
		"a run is sent back until its changes are reviewed",
		async () => {
			// Keep the low warning threshold and required check out of the shared team's later viewport tests.
			const owner = await seedOwnSession(SESSION_SEED, "on");
			const changed = join(env.project, "e2e-rounded.txt");
			const llm = new LlmCursor(env);
			const files = new StormFiles(env, owner.id);
			const approvals = files.approvals().length;
			files.editConfig(config => {
				// The warning line sits under the first billed request: the live row must show the crossed warning with its
				// limit. Spend under a warning line is routine and stays in `/storm status`; the run ends well inside the limit.
				config.budget = { perRunUsd: 0.01, warnAtUsd: 0.000001, onExceed: "block-spawns" };
				// A real required check, not a test hook: it holds the verifying phase long enough to see it.
				config.requiredChecks = [{ name: "e2e-verify-hold", argv: [process.execPath, "-e", "setTimeout(() => process.exit(0), 4000)"] }];
			});
			try {
				await session(async (tui, files) => {
					await answer(tui, await tui.submit("/storm"), APPROVE);
					await suite.eventually(
						"the budget and the required check are approved",
						() => files.approvals().length === approvals + 1,
						() => `approvals=${files.approvals().length}`,
						30_000,
					);
					const steps: Step[] = [
						{
							storm: {
								action: "plan",
								plan: {
									lanes: [
										{
											name: "impl",
											kind: "code",
											results: [{ id: "impl-change", kind: "change", criterion: "the implementer wrote the change under review", path: "e2e-rounded.txt", contains: "storm child change" }],
										},
										// A final review gate judges the integrated tree and owes no separate result of its own.
										{ name: "review", kind: "review" },
									],
								},
							},
						},
						{ task: ["storm-implementer"], names: ["impl"], say: "E2E-CHILD-WRITE e2e-rounded.txt" },
						{ task: ["storm-reviewer"], names: ["review"], say: "E2E-CHILD-VERDICT correct", after: '<storm-run id="' },
						// Round 2's turn stays open on this call for eight seconds, so the status line and report can be read
						// while the round is really in flight.
						{ read: FACT_FILE, pauseMs: 8_000 },
					];
					const before = files.runIds();
					const started = await tui.submit(`/storm E2E-ROUTE ${b64({ action: "run" })} E2E-STEPS ${b64(steps)}`);
					await suite.eventually(
						"the lane view's status row names the crossed budget warning and its limit, with no round, worker or time counter",
						() => {
							const live = liveScreen(tui);
							const status = live?.rows[0] ?? "";
							return live?.lanes === true && status.includes("예산 경고") && status.includes("$0.01") && !/[↻👥⏱]|\d\s*라운드|\d+분/u.test(status);
						},
						() => liveScreen(tui)?.rows.slice(0, 2).join(" | ") ?? "no live widget",
						30_000,
					);
					const live = await until(() => files.runs().find(candidate => !before.has(candidate.runId)), 30_000, "the run to open");
					const roundTag = `<storm-run id="${live.runId}" round="2">`;
					// The round runs on the hidden channel: the director receives it, the conversation draws nothing. Watch
					// the status line while the round is in flight, before the run settles.
					const roundLine = (async (): Promise<string> => {
						const deadline = Date.now() + 180_000;
						while (Date.now() < deadline) {
							const line = statusLine(tui);
							if (line?.includes("라운드 2")) return line;
							if (files.run(live.runId)?.endedAt !== undefined) break;
							await Bun.sleep(50);
						}
						return "";
					})();
					await until(
						() => mains(llm.all()).some(entry => entry.lastUser.replace(/^<system-reminder>[\s\S]*?<\/system-reminder>\s*/, "").startsWith(roundTag)),
						120_000,
						"the hidden round to reach the director",
					);
					// The model can take the round's text inside the turn still waiting on round 1's background job; the round is
					// Storm's own once its turn opens and the status line names it. Open the report then: the paused read keeps
					// that turn in flight.
					const inFlight = await roundLine;
					const roundMark = await tui.submit("/storm status");
					await tui.shows(OVERLAY_HINT, roundMark);
					// The overlay may first paint while the screen still catches up with the round; give it the paused read's time.
					await tui.shows(/-\s*라운드 2(?:\/\d+)? ·/u, roundMark, 6_000).catch(() => undefined);
					const roundView = tui.text(roundMark);
					check("the status view names the round in flight", /-\s*라운드 2(?:\/\d+)? ·/u.test(roundView), roundView.slice(0, 900));
					tui.send(KEY.enter);
					const verifying = await tui.seen(
						started,
						text => (phaseRow(text, "verifying") !== undefined ? text : undefined),
						"the verifying phase while the real required check runs",
						120_000,
					);
					const currentCheck = "e2e-verify-hold passed(0)";
					check("verification in flight does not display this run's final evidence", !verifying.includes(currentCheck));
					const run = await files.finishedRun(before, 240_000);
					await suite.eventually(
						"the status line carries the verified run",
						() => {
							const line = statusLine(tui);
							return line?.startsWith(`${STORM_MARK} · 직전 실행 ✓ ${STATUS_DONE}`) === true && line.includes("결과 1/1") && line.includes("리뷰 통과");
						},
						() => statusLine(tui) ?? "no status line",
						20_000,
					);
					check(
						"the verified run's status line carries its judgment, not a card or check receipts",
						!tui.history().some(row => row.includes(currentCheck) || row.includes(CLOSEOUT_HEADING)),
						tui.history().slice(-8).join("\n"),
					);
					const stormMessages = [...new Set(mains(llm.all()).map(entry => entry.lastUser.replace(/^<system-reminder>[\s\S]*?<\/system-reminder>\s*/, "")))].filter(user => user.startsWith("<storm-run"));
					check(
						"Storm sent round 2 by itself, exactly once",
						stormMessages.length === 2 && stormMessages.filter(user => user.startsWith(roundTag)).length === 1,
						`storm=${stormMessages.map(user => user.slice(0, 50)).join(" | ")}`,
					);
					// The hidden round is the newest main request: it kept the previous turn's system prompt and was not drawn.
					const director = mains(llm.all());
					const roundAt = director.findIndex(entry => entry.lastUser.replace(/^<system-reminder>[\s\S]*?<\/system-reminder>\s*/, "").startsWith(roundTag));
					check(
						"the hidden round reached the director with the previous turn's system prompt",
						roundAt > 0 && director[roundAt]!.systemSha256 !== undefined && director[roundAt]!.systemSha256 === director[roundAt - 1]!.systemSha256,
						`at=${roundAt} hashes=${director.slice(Math.max(0, roundAt - 2), roundAt + 1).map(entry => entry.systemSha256).join(",")}`,
					);
					check(
						"the conversation never draws the handoff or the round text",
						tui.history().every(row => !row.includes("<storm-run") && !row.includes("Storm 실행을 시작합니다")),
						tui.history().slice(-8).join("\n"),
					);
					const implementer = run.agents?.find(agent => agent.role === "implementer");
					const reviewer = run.agents?.find(agent => agent.role === "reviewer");
					check("round 1's file change is counted", implementer?.changes === 1 && existsSync(changed), `changes=${implementer?.changes} file=${existsSync(changed)}`);
					check("round 2's verdict passes", reviewer?.lastVerdict?.correct === true, JSON.stringify(reviewer?.lastVerdict));
					check(
						"the real required check ran and passed under the verifying phase",
						run.checks?.some(evidence => evidence.name === "e2e-verify-hold" && evidence.status === "passed") === true,
						JSON.stringify(run.checks),
					);
					check("the run ends verified after two rounds", run.status === "done" && run.endReason === "verified" && run.turns === 2, `${run.status} ${run.endReason} turns=${run.turns}`);
					const lines = files.index().filter(line => line.runId === run.runId);
					check(
						"the index line agrees, once",
						lines.length === 1 && lines[0]?.status === "done" && lines[0]?.endReason === "verified" && lines[0]?.turns === 2,
						JSON.stringify(lines),
					);
					const status = await tui.submit("/storm status");
					await tui.shows(OVERLAY_HINT, status);
					await tui.shows(/완료|리뷰 통과/, status);
					const top = tui.text(status);
					const heading = `${STORM_MARK} · ${IDLE.label} · v${STORM_VERSION}`;
					const head = top.indexOf(heading);
					check("the overview leads with the shared state and last run, without the team detail", head >= 0 && top.includes("마지막 실행") && !top.includes("역할별 모델"), top.slice(0, 300));
					check("the budget amount and partially filled meter are visible together", top.includes("$0.01") && top.includes(run.runId) && /█+░+/.test(top));
					check("the required check's evidence lives on the status overview", /e2e-verify-hold[^\n]*통과/u.test(top), top.slice(0, 1200));
					const team = await tui.press("2", text => text.includes("팀 설정") && text.includes("승인됨"), "team tab with the approved configuration");
					check("the team tab keeps the approved priority and roles", tui.text(team).includes(`우선순위 ${priorityLabel(files.config().priority)}`));
					const overview = await tui.press("\x1b[D", text => text.includes("마지막 실행"), "Left to return to the overview");
					check("overview takes no focus away from the report", tui.text(overview).includes(run.runId));
					tui.send(KEY.enter);
					// The settled line stands until the next user prompt; closing a report is not one.
					await suite.eventually(
						"the status line still carries the settled run after the report",
						() => statusLine(tui)?.startsWith(`${STORM_MARK} · 직전 실행 ✓ ${STATUS_DONE}`) === true,
						() => statusLine(tui) ?? "no status line",
						30_000,
					);
					// The design's round piece (6.1절): the status line names the round in flight. The live widget does not
					// draw it yet (WP13f); this stays the scenario's last check so the red one hides nothing else.
					check("the status line names the round in flight", inFlight.includes("라운드 2"), inFlight || (statusLine(tui) ?? "no status line"));
				}, undefined, [], { owner });
			} finally {
				rmSync(changed, { force: true });
			}
		},
		300_000,
	);

	await scenario(
		"the lane view follows a real run with several lanes: as tall as it draws, a usable editor, lane states, the switch",
		async () => {
			const [origin, api, ui] = ["origin", "api-verify", "ui-preview"] as const;
			const view = { columns: 120, rows: 36 };
			// The unstarted lane keeps three lane rows under the trunk: a graph no taller than the stage's four picture rows.
			const drawn = laneViewRows(view.columns, view.rows, 3);
			const answerResult = (id: string, criterion: string): Record<string, unknown> => ({ id, kind: "answer", criterion, path: FACT_FILE, contains: FACT_LINE });
			const retryRelease = "release-lane-view-retry";
			const steps: Step[] = [
				{
					storm: {
						action: "plan",
						plan: {
							lanes: [
								{ name: origin, kind: "explore", role: "explorer", results: [answerResult("origin-count", "원본 행 수")] },
								{ name: api, kind: "explore", role: "explorer", results: [answerResult("api-check", "API 검증")] },
								{ name: ui, kind: "explore", role: "explorer", results: [answerResult("ui-preview", "UI 미리보기")] },
							],
						},
					},
				},
				{ tasks: [{ name: origin, agent: "storm-explorer", task: "Report the original line from source", say: readProbe }] },
				{ wait: true },
				// No source citation and a long delay: the lane runs for a while, then settles genuinely unmet.
				{ tasks: [{ name: api, agent: "storm-explorer", task: "Verify the API criterion from source", say: "E2E-CHILD-DELAY 15000 E2E-CHILD-CLAIM not verified yet" }] },
				{ wait: true },
				{
					followUp: `agent://@${api}`,
					content: `Retry the failed API verification against source. ${readProbe}`,
					after: 'action="retry"',
					releaseFile: { name: retryRelease, receipt: "not verified yet" },
				},
				{ wait: true },
			];
			const owned = await seedOwnSession("Storm lane view fixture transcript.");
			const laneTui = new Tui(env, { model: "fake/general-b", flags: ["--motion", "full"], resume: owned.id, sessionDir: owned.dir, ...view });
			try {
				await laneTui.ready();
				await laneTui.shows("Storm lane view fixture transcript.");
				await (async (tui: Tui, files: StormFiles): Promise<void> => {
					const before = files.runIds();
					const started = await tui.submit(`/storm E2E-ROUTE ${b64({ action: "run" })} E2E-STEPS ${b64(steps)}`);
					const run = await until(
						() => files.runs().find(candidate => !before.has(candidate.runId) && candidate.status === "running" && candidate.plan?.lanes.length === 3),
						60_000,
						"the run with three lanes to be bound",
					);
					await tui.seen(started, text => ([origin, api, ui].every(lane => laneSequence(text, lane).length > 0) ? true : undefined), "a lane view row for each of the three lanes", 30_000);
					// Every sample of the lane view: where its status row sits, how many rows it draws, how many blanks are under it.
					const seen: Array<{ status: number; rows: number; blankUnder: number }> = [];
					const sample = (): LiveScreen | undefined => {
						const screen = liveScreen(tui);
						if (screen?.lanes) seen.push({ status: screen.status, rows: screen.rows.length, blankUnder: screen.blankUnder });
						return screen;
					};
					const first = await until(() => sample(), 20_000, "the live widget on the screen");
					check("the lane view sits under the editor: status row, trunk, then one row per lane", first.lanes && [origin, api, ui].every(lane => first.rows.some(row => isLaneRow(row, lane))), first.rows.join("\n"));
					check(
						"the view is as tall as what it draws, within the cap, and every row fits the terminal",
						first.rows.length === drawn && first.rows.length <= laneHeight(view.rows) && first.viewport.every(row => Bun.stringWidth(row) <= view.columns),
						`rows=${first.rows.length} drawn=${drawn} cap=${laneHeight(view.rows)} status=${first.status} screen=${first.viewport.length}`,
					);
					check(
						"no blank row under the last lane: the last lane is the bottom row of the screen",
						first.blankUnder === 0 && (first.viewport.at(-1) ?? "").trim() !== "",
						`blank rows under the view: ${first.blankUnder}\n${first.viewport.slice(first.status).join("\n")}`,
					);
					// At 120 columns the stage stands left of the graph, and every one of its cells is picture: no state count,
					// caption or tally of actors it could not draw sits under or beside the art.
					const stageCols = stageColumns(view.columns);
					const stageCells = first.rows.slice(1).map(row => row.slice(0, stageCols));
					check(
						"the stage beside the graph is art alone: no caption, state count or hidden-actor tally in its cells",
						stageCols > 0 && stageCells.every(cells => STAGE_ART.test(cells)) && stageCells.some(cells => cells.trim() !== ""),
						first.rows.join("\n"),
					);
					const trunk = first.rows[1] ?? "";
					check("the director's row carries no phase word of its own: the status row names the phase", isTrunkRow(trunk) && !HANGUL.test(trunk.replace(TRUNK_LABEL, "")), trunk);
					await suite.eventually(
						"the wide status row keeps the declared progress and the whole worker lookup, with no round, worker, time or spend counter",
						() => {
							const status = liveScreen(tui)?.rows[0] ?? "";
							return /\d\/3\b/u.test(status) && status.includes(LOOKUP_FULL) && !ROUTINE_TELEMETRY.test(status) && Bun.stringWidth(status) <= view.columns;
						},
						() => liveScreen(tui)?.rows[0] ?? "no live widget",
						20_000,
					);
					const lead = trunkFrames(tui.text(started));
					await suite.eventually("the trunk moves: two distinct frames", () => trunkFrames(tui.text(started)).size >= Math.max(2, lead.size), () => `frames=${trunkFrames(tui.text(started)).size}`, 15_000);

					// The editor stays usable while the view animates: typed text appears above the status row, and goes again.
					const typed = "lane-view-typing";
					tui.send(typed);
					const above = await until(() => {
						const screen = sample();
						return screen !== undefined && screen.viewport.slice(0, screen.status).some(row => row.includes(typed)) ? screen : undefined;
					}, 15_000, "the typed text in the editor above the live widget");
					check("typing in the editor works and the widget did not move", above.status === first.status, `${above.status} vs ${first.status}`);
					tui.send("\x7f".repeat(typed.length));
					await until(() => {
						const screen = sample();
						return screen !== undefined && !screen.viewport.some(row => row.includes(typed)) ? true : undefined;
					}, 15_000, "the typed text to be erased");

					// The independent lane settles first; the API lane is the one running a long time.
					await until(() => {
						const current = files.run(run.runId);
						return current?.results?.find(row => row.id === "origin-count")?.state === "accepted" ? true : undefined;
					}, 60_000, "the origin result to be accepted");
					// How late the picture shows what the record already says: what is painted after the record changed.
					const acceptedAt = Date.now();
					await until(() => (shownState(tui, origin) === "accepted" ? true : undefined), 20_000, "the origin lane to show accepted");
					const acceptedLag = Date.now() - acceptedAt;
					await tui.seen(started, text => (laneSequence(text, api).includes("running") ? true : undefined), "the api lane to show running", 20_000);

					// `/storm view` turns the picture into the single line, in the same place, and back; its chooser also offers
					// the graph without the stage.
					const VIEW_TITLE = "실행 중 화면을 고르세요";
					const STAGE_VIEW = "레인 뷰 + 동물";
					const pickView = async (label: string): Promise<void> => {
						const opened = await tui.submit("/storm view");
						await pickMenu(tui, opened, VIEW_TITLE, row => row.startsWith(label) && (label === STAGE_VIEW || !row.startsWith(STAGE_VIEW)), label);
					};
					await pickView("한 줄 현황");
					const single = await until(() => {
						const screen = sample();
						return screen !== undefined && !screen.lanes && RADAR_FIELD.test(screen.rows[0] ?? "") ? screen : undefined;
					}, 20_000, "the single line with its radar after /storm view");
					check(
						"the switch leaves the single line as tall as it is, at the bottom, with nothing blank under it",
						single.rows.length === 2 && single.blankUnder === 0 && single.status === single.viewport.length - 2,
						`${single.status} of ${single.viewport.length}, ${single.blankUnder} blank under: ${single.rows.join(" | ")}`,
					);
					await pickView("레인 뷰");
					const plainLanes = await until(() => {
						const screen = sample();
						return screen?.lanes === true && (screen.rows[1] ?? "").startsWith(TRUNK_LABEL) ? screen : undefined;
					}, 20_000, "the lane view without the stage after picking 레인 뷰");
					check(
						"레인 뷰 draws the graph from the first column with no stage art beside it",
						plainLanes.blankUnder === 0 && [origin, api, ui].every(lane => plainLanes.rows.some(row => row.startsWith(`${lane} `))),
						plainLanes.rows.join("\n"),
					);
					await pickView(STAGE_VIEW);
					const back = await until(() => {
						const screen = sample();
						return screen?.lanes === true && !(screen.rows[1] ?? "").startsWith(TRUNK_LABEL) ? screen : undefined;
					}, 20_000, "the stage back after picking 레인 뷰 + 동물");
					check("switching it on again restores the picture at its own size", back.status === first.status && back.blankUnder === 0 && [origin, api, ui].every(lane => back.rows.some(row => isLaneRow(row, lane))), `${back.status} vs ${first.status}`);

					// The user's two inputs: the unstarted lane leaves the plan, the unmet one is retried.
					await tui.submit("UI는 빼고 API만 계속해");
					await tui.seen(started, text => (laneSequence(text, ui).includes("excluded") ? true : undefined), "the ui lane to show excluded", 30_000);
					await until(() => (files.run(run.runId)?.results?.find(row => row.id === "api-check")?.state === "unmet" ? true : undefined), 60_000, "the api result to settle unmet");
					const unmetAt = Date.now();
					await until(() => (shownState(tui, api) === "unmet" ? true : undefined), 20_000, "the api lane to show unmet");
					const unmetLag = Date.now() - unmetAt;
					console.log(`     the view followed the record: accepted after ${acceptedLag} ms, unmet after ${unmetLag} ms`);
					check("a change in the record reaches the view within the controller's 2 s refresh and a repaint", acceptedLag <= 4_000 && unmetLag <= 4_000, `${acceptedLag} ms, ${unmetLag} ms`);
					sample();
					await tui.submit("실패한 API 검증만 다시 해");
					await until(() => (files.run(run.runId)?.adjustments?.some(entry => entry.kind === "retry" && entry.id === "api-check") ? true : undefined), 20_000, "the retry request");
					writeFileSync(join(env.work, retryRelease), "");
					await tui.seen(started, text => (inOrder(laneSequence(text, api), ["running", "unmet", "running", "accepted"]) ? true : undefined), "the api lane to run, fail, retry and be accepted on the view", 90_000);
					sample();
					const finished = await files.finishedRun(before, 120_000);
					const painted = tui.text(started);
					check("the independent lane went to accepted and the excluded lane ended excluded", laneSequence(painted, origin).at(-1) === "accepted" && laneSequence(painted, ui).at(-1) === "excluded", `${laneSequence(painted, origin)} / ${laneSequence(painted, ui)}`);
					check("the retry reads on the view as unmet then running again", inOrder(laneSequence(painted, api), ["running", "unmet", "running", "accepted"]), laneSequence(painted, api).join(" > "));
					// The excluded lane leaves the plan; beside the stage's four picture rows the view may keep its height. Its status
					// row moves only when its row count does and no other time (typing, the switch and the retry never moved it),
					// and nothing blank is ever under it.
					const sizes = new Map<number, Set<number>>();
					for (const entry of seen) sizes.set(entry.rows, (sizes.get(entry.rows) ?? new Set<number>()).add(entry.status));
					check(
						"the picture moves only when its row count does, and never has a blank row under it",
						seen.length > 0 && seen.every(entry => entry.blankUnder === 0) && [...sizes.values()].every(statuses => statuses.size === 1),
						JSON.stringify([...sizes].map(([rows, statuses]) => [rows, [...statuses]])),
					);
					check("the run ended accepted for every in-scope result", finished.results?.every(row => row.state === "accepted" || row.scope === "excluded-by-user") === true, JSON.stringify(finished.results?.map(row => [row.id, row.state])));
					await suite.eventually(
						"the status line carries the settled lane-view run",
						() => statusLine(tui)?.startsWith(`${STORM_MARK} · 직전 실행 ✓ ${STATUS_DONE}`) === true,
						() => statusLine(tui) ?? "no status line",
						60_000,
					);
					check("the lane view is gone after the run", liveScreen(tui) === undefined || !liveScreen(tui)!.lanes);
				})(laneTui, new StormFiles(env, owned.id));
			} finally {
				await laneTui.close();
			}
		},
		420_000,
	);

	await scenario(
		"the lane view shows the review of submitted answers: submitted, then reviewing on the lanes judged",
		async () => {
			const seedText = "Storm lane view review fixture transcript.";
			const owned = await seedOwnSession(seedText);
			const source = "report.json";
			writeFileSync(join(env.project, source), '{\n  "total": 42,\n  "source": "user owning this file"\n}\n');
			const claim = `The ${source} source field says a user owns this file, so Storm must leave its figures untouched (${source}:3)`;
			const answerResult = (id: string): Record<string, unknown> => ({ id, kind: "answer", criterion: `The answer explains ${id} from ${source}; an independent reviewer judges the prose.`, path: source });
			const steps: Step[] = [
				{
					storm: {
						action: "plan",
						plan: {
							lanes: [
								{ name: "explain-a", kind: "explore", role: "explorer", goal: "Explain a", results: [answerResult("a-answer")] },
								{ name: "explain-b", kind: "explore", role: "explorer", goal: "Explain b", results: [answerResult("b-answer")] },
								// A review gate that declares no dependency is the director's batch review of every submitted answer.
								{ name: "review", kind: "review", goal: "Judge the answers" },
							],
						},
					},
				},
				{
					tasks: [
						{ name: "explain-a", agent: "storm-explorer", task: "Explain a", say: `E2E-CHILD-READ ${source} E2E-CHILD-CLAIM ${claim}` },
						{ name: "explain-b", agent: "storm-explorer", task: "Explain b", say: `E2E-CHILD-READ ${source} E2E-CHILD-CLAIM ${claim}` },
					],
				},
				// Held until Storm says answers wait for review; the delay keeps the review on the screen long enough to see.
				{ task: ["storm-reviewer"], names: ["review"], say: "E2E-CHILD-DELAY 6000 E2E-CHILD-ANSWER-VERDICT-ALL correct", after: "waiting for review" },
			];
			const tui = new Tui(env, { model: "fake/general-b", flags: ["--motion", "full"], resume: owned.id, sessionDir: owned.dir, columns: 120, rows: 36 });
			try {
				await tui.ready();
				await tui.shows(seedText);
				const files = new StormFiles(env, owned.id);
				const before = files.runIds();
				const started = await tui.submit(`/storm E2E-ROUTE ${b64({ action: "run" })} E2E-STEPS ${b64(steps)}`);
				const run = await files.finishedRun(before, 120_000);
				const painted = tui.text(started);
				// The widget goes with the run, so the verdict that ends it may never be painted: the record says accepted, below.
				const expected: LaneState[] = ["submitted", "reviewing"];
				for (const lane of ["explain-a", "explain-b"]) {
					check(`${lane} reads submitted, then reviewing on the view`, inOrder(laneSequence(painted, lane), expected), laneSequence(painted, lane).join(" > "));
				}
				check("the review gate's own lane runs while it judges", laneSequence(painted, "review").includes("running"), laneSequence(painted, "review").join(" > "));
				check("the run verified both answers", run.endReason === "verified" && run.results?.every(row => row.state === "accepted") === true, `${run.status} ${run.endReason}`);
			} finally {
				await tui.close();
			}
		},
		240_000,
	);

	await scenario(
		"the lane view is as tall as its lanes and no taller: nothing blank under it at 120x50 and 80x24, past the cap it folds",
		async () => {
			const owned = await seedOwnSession("Storm lane view fit fixture transcript.");
			const answerResult = (id: string): Record<string, unknown> => ({ id, kind: "answer", criterion: `report ${id}`, path: FACT_FILE, contains: FACT_LINE });
			// `started` lanes get a worker that is held for a while; the rest stay planned, so the view has every lane to draw.
			const fit = async (columns: number, rows: number, laneCount: number): Promise<void> => {
				const named = (name: string): string => `${columns}x${rows}, ${laneCount} lanes: ${name}`;
				// Lane names are unique per call: a worker name from an earlier run of this session may not be reused.
				const names = Array.from({ length: laneCount }, (_, at) => `fit${columns}-${at + 1}`);
				const workers = names.slice(0, 2);
				const steps: Step[] = [
					{ storm: { action: "plan", plan: { lanes: names.map(name => ({ name, kind: "explore", role: "explorer", results: [answerResult(`${name}-r`)] })) } } },
					{ tasks: workers.map(name => ({ name, agent: "storm-explorer", task: `Report ${name} from source`, say: `E2E-CHILD-DELAY 8000 ${readProbe}` })) },
					{ wait: true },
				];
				const tui = new Tui(env, { model: "fake/general-b", flags: ["--motion", "full"], resume: owned.id, sessionDir: owned.dir, columns, rows });
				try {
					await tui.ready();
					await tui.shows("Storm lane view fit fixture transcript.");
					const files = new StormFiles(env, owned.id);
					const before = files.runIds();
					await tui.submit(`/storm E2E-ROUTE ${b64({ action: "run" })} E2E-STEPS ${b64(steps)}`);
					const run = await until(() => files.runs().find(candidate => !before.has(candidate.runId) && candidate.status === "running" && candidate.plan?.lanes.length === laneCount), 60_000, named("the run to be bound"));
					const screen = await until(
						() => workers.every(name => shownState(tui, name) === "running") ? liveScreen(tui) : undefined,
						30_000, named("both worker rows showing active work"),
					);
					const cap = laneHeight(rows);
					const expected = laneViewRows(columns, rows, laneCount);
					check(named(`the view is ${expected} rows: its own size, never past the cap of ${cap}`), screen.lanes && screen.rows.length === expected, `${screen.rows.length} rows\n${screen.rows.join("\n")}`);
					check(named("no blank row under the view: its last row is the bottom row of the screen"), screen.blankUnder === 0 && (screen.viewport.at(-1) ?? "").trim() !== "", `${screen.blankUnder} blank rows under\n${screen.viewport.slice(-expected - 2).join("\n")}`);
					check(named("the status row and the director's trunk are on the screen and every row fits the width"), screen.rows[0]!.startsWith(STORM_MARK) && isTrunkRow(screen.rows[1] ?? "") && screen.rows.every(row => Bun.stringWidth(row) <= columns), screen.rows.join("\n"));
					if (2 + laneCount <= cap) {
						check(named("every lane has its row"), names.every(name => screen.rows.some(row => isLaneRow(row, name))), screen.rows.join("\n"));
					} else {
						check(named("lanes past the cap are folded into one summary row"), /(^|\s)\+\d+ 레인/u.test(screen.rows.at(-1) ?? "") && screen.rows.slice(2, -1).every(row => names.some(name => isLaneRow(row, name))), screen.rows.join("\n"));
					}
					// The editor is usable with the view that size: typed text shows above the status row, and the view stays put.
					const typed = "fit-typing";
					tui.send(typed);
					const above = await until(() => {
						const live = liveScreen(tui);
						return live !== undefined && live.viewport.slice(0, live.status).some(row => row.includes(typed)) ? live : undefined;
					}, 15_000, named("the typed text in the editor above the view"));
					check(named("typing did not move the view"), above.status === screen.status && above.blankUnder === 0, `${above.status} vs ${screen.status}`);
					tui.send("\x7f".repeat(typed.length));
					await until(() => (liveScreen(tui)?.viewport.some(row => row.includes(typed)) ? undefined : true), 15_000, named("the typed text to be erased"));
					// The unstarted lanes keep open results: the run waits instead of ending, so close it once the view was read.
					await tui.submit("/storm stop");
					await endedRun(files, run.runId, 120_000);
				} finally {
					await tui.close();
				}
			};
			await fit(120, 50, 2);
			await fit(80, 24, 15);
		},
		300_000,
	);

	await scenario(
		"a narrow terminal with motion off keeps the live status still in both backgrounds",
		async () => {
			await narrowMotionOff("dark");
			await narrowMotionOff("light");
		},
		300_000,
	);

	await scenario(
		"a terminal under 60 columns or 18 rows keeps the single line with its radar",
		async () => {
			await narrowMotionOff("dark", LANE_MIN_COLUMNS - 1, 30);
			await narrowMotionOff("light", 100, LANE_MIN_ROWS - 1);
		},
		300_000,
	);

	await scenario(
		"a narrow terminal over SSH or without colour keeps a useful live status",
		async () => {
			await narrowMotionOff("dark", LANE_MIN_COLUMNS, 30, "ssh");
			await narrowMotionOff("dark", LANE_MIN_COLUMNS, 30, "no-color");
		},
		300_000,
	);

	await scenario("the OMP ASCII preset keeps the live chips and status usable", asciiDashboard, 90_000);

	await scenario("the host's Escape flow pauses the run in a wait and the next message continues it", async () => {
		await session(async (tui, files) => {
			const before = files.runIds();
			const steps: Step[] = [plan("scan", "design"), { ask: ASK_FORM }, { awaitChild: true }];
			const started = await tui.submit(`/storm E2E-ROUTE ${b64({ action: "run" })} E2E-STEPS ${b64(steps)}`);
			await tui.seen(
				started,
				text => (text.includes(phaseHeader("waiting-user")) && text.includes("E2E-QUESTION") && text.includes("Submit") ? true : undefined),
				"the cancellable native ask",
				30_000,
			);
			const live = await until(() => files.runs().find(run => !before.has(run.runId) && run.status === "running"), 20_000, "the asked run to be active");
			// In a terminal form, the first Escape releases focus back to the composer; the second interrupts the turn.
			await tui.press("\x1b", text => text.includes("answer the questions above, or type here to skip them"), "Escape to return focus to the composer", 10_000);
			const cancelled = tui.send("\x1b");
			const waiting = await waitingRun(files, live.runId, "interrupt", 30_000);
			check(
				"Escape interrupts the turn, not the run: the run stays open waiting for the user",
				waiting.status === "running" && waiting.endedAt === undefined,
				`${waiting.status}/${waiting.waiting?.cause ?? "?"}`,
			);
			await tui.seen(
				cancelled,
				() => (statusLine(tui)?.startsWith(`${STORM_MARK} · 지시 대기 · 중단됨`) ? true : undefined),
				"the waiting status line after Escape",
				30_000,
			);
			const painted = tui.history();
			check(
				"the interruption draws no closeout card",
				painted.every(row => !row.includes(CLOSEOUT_HEADING)),
				JSON.stringify(painted.filter(row => row.includes(CLOSEOUT_HEADING))),
			);
			// The user's next message is a turn of the same run: no new run opens.
			const llm = new LlmCursor(env);
			const runs = files.runIds();
			await tui.submit("carry on, nothing to answer");
			await until(() => mains(llm.all()).find(entry => entry.lastUser.includes("carry on, nothing to answer")), 30_000, "the next user turn to reach the director");
			check("the next message continues the same run", files.runIds().size === runs.size && files.run(live.runId) !== undefined, `${files.runIds().size}/${runs.size}`);
			await until(
				() => {
					const run = files.run(live.runId);
					return run !== undefined && (run.endedAt !== undefined || run.waiting !== undefined) ? true : undefined;
				},
				60_000,
				"the same run to settle or wait after the user's turn",
			);
			check("the user's turn drew no closeout record for the run", !tui.history().some(row => row.includes(CLOSEOUT_HEADING)), tui.history().slice(-8).join("\n"));
			// Leave the session with no open run for the scenarios after this one.
			if (files.run(live.runId)?.status === "running") {
				await tui.submit("/storm stop");
				const closed = await endedRun(files, live.runId, 60_000);
				check("the close after the user's turn is the same run", closed.runId === live.runId, closed.runId);
			}
		});
	}, 210_000);

	await scenario(
		"shutdown while an ask waits ends the run and leaves it resumable",
		async () => {
			// Its own session: the suite's shared one would carry every earlier scenario's turns into the router's
			// ephemeral context, which has a byte ceiling this long transcript reaches.
			const owner = await seedOwnSession(SESSION_SEED, "on");
			const files = new StormFiles(env, owner.id);
			const before = files.runIds();
			const tui = new Tui(env, { model: "fake/general-b", resume: owner.id, sessionDir: owner.dir });
			let runId: string | undefined;
			try {
				await readyForSubmission(tui);
				const steps: Step[] = [plan("scan", "explore"), { ask: ASK_FORM }, { awaitChild: true }];
				const started = await tui.submit(`/storm E2E-ROUTE ${b64({ action: "run" })} E2E-STEPS ${b64(steps)}`);
				await tui.seen(
					started,
					text => (text.includes(phaseHeader("waiting-user")) && text.includes("E2E-QUESTION") ? true : undefined),
					"the ask waiting at shutdown",
					60_000,
				);
				const live = await until(() => files.runs().find(run => !before.has(run.runId) && run.status === "running"), 20_000, "the waiting run to be active");
				runId = live.runId;
			} finally {
				await tui.close();
			}
			if (runId === undefined) throw new Error("the waiting run never appeared on disk");
			const ended = await until(
				() => {
					const run = files.run(runId!);
					return run !== undefined && run.status !== "running" && run.endedAt !== undefined ? run : undefined;
				},
				30_000,
				"the waiting run to end at shutdown",
			);
			check("shutdown ends the waiting run", ended.endReason === "shutdown", `${ended.status} ${ended.endReason}`);
			check("the ended run is indexed once", files.index().filter(line => line.runId === runId).length === 1);
			await session(async next => {
				await suite.eventually(
					"the shutdown run is offered as resumable in the shared footer",
					() => {
						const line = statusLine(next);
						return line !== undefined && line.includes(STORM_MARK) && line.includes(RESUME.label);
					},
					() => statusLine(next) ?? "no status line",
					30_000,
				);
			}, "fake/general-b", [], { owner });
		},
		180_000,
	);
	// A refused `task` call is the one tool result omp 19.2's own view cannot draw when it is a plain block (`details: {}`):
	// the block's first paint threw inside a listener (a logged warning), and the next thing that read the block outside
	// a listener (expanding the output, another refusal, resuming the session file) killed omp. The lane-write refusal
	// below waits its 1.5 s first, so the block is painted pending before the refusal arrives: the state a real model leaves.
	await scenario(
		"a refused task call leaves a transcript omp can keep drawing: expanding it, a second refusal and a resume do not kill omp",
		async () => {
			// Its own session: the transcript this scenario keeps drawing must not be the suite's shared one, whose
			// earlier turns alone put the router's ephemeral context near its byte ceiling.
			const owner = await seedOwnSession(SESSION_SEED, "on");
			const llm = new LlmCursor(env);
			const logDir = join(env.agentDir, "..", "logs");
			/** What omp's own log holds that a healthy session never writes: a rejected listener or an uncaught exception. */
			const hostFaults = (): string[] =>
				(existsSync(logDir) ? readdirSync(logDir) : []).flatMap(name =>
					readFileSync(join(logDir, name), "utf8").split("\n").filter(line => /AgentSession listener rejected|Uncaught exception|"reason":"uncaught_exception"/.test(line)),
				);
			const faultsBefore = hostFaults().length;
			const died = (tui: Tui): boolean => /\[(Uncaught Exception|Fatal Error)\]/.test(tui.screenText());
			/** Presses Ctrl+O and waits for omp to say the expansion changed, or for its crash screen. */
			const expand = async (tui: Tui, label: string): Promise<boolean> => {
				const from = tui.send("\x0f");
				const answered = await until(() => (/Tool output expansion: (enabled|disabled)/.test(tui.text(from)) ? true : died(tui) ? false : undefined), 15_000, `omp to answer Ctrl+O (${label})`).catch(() => false);
				return answered && !died(tui);
			};
			const file = FACT_FILE;
			const result = (id: string) => [{ id, kind: "change", criterion: `${id} is written`, path: file, contains: id }];
			const holder = { name: "W0", kind: "run", role: "quick", files: [file], goal: "hold the shared file", results: result("w-write") };
			const overlap = { name: "X0", kind: "code", role: "quick", files: [file], goal: "overlap the holder", results: result("x-write") };
			const steps: Step[] = [
				{ storm: { action: "plan", plan: { lanes: [holder, overlap], workers: { quick: 3 } } } },
				{ task: ["storm-quick"], as: "W", say: "E2E-CHILD-DELAY 50000" },
				{ task: ["storm-quick"], as: "X", say: "E2E-REFUSED-CHILD" },
				{ task: ["storm-quick"], as: "Y", say: "E2E-REFUSED-CHILD" },
			];
			// The second call names no planned lane, so Storm refuses it with a different code: both count.
			const refusalsTold = (): number => mains(llm.all()).filter(entry => entry.lastTool.startsWith("[storm:lane")).length;
			await session(async (tui, files) => {
				const before = files.runIds();
				await tui.submit(`/storm E2E-ROUTE ${b64({ action: "run" })} E2E-STEPS ${b64(steps)}`);
				const told = await until(() => mains(llm.all()).find(entry => entry.lastTool.includes("[storm:lane-write]")), 60_000, "the refusal to reach the director");
				check("the director is still told why the call was refused, in the refusal's own words", told.lastTool.includes("[storm:lane-write]"), told.lastTool.slice(0, 200));
				await Bun.sleep(3_000);
				check("the refused call's first paint did not make omp reject a listener", hostFaults().length === faultsBefore && !died(tui), hostFaults().slice(faultsBefore).join("\n").slice(0, 400));
				const live = await until(() => files.runs().find(run => !before.has(run.runId) && run.status === "running"), 20_000, "the run to be active");
				check("the refused item started no worker, and the run kept the one it had admitted", llm.of("child").every(entry => !entry.lastUser.includes("E2E-REFUSED-CHILD")) && live.status === "running");

				check("expanding the transcript output after a refused call leaves omp running", await expand(tui, "first"), tui.screenText().slice(-300));
				check("the user can read why the call was refused", tui.history().some(row => row.includes("[storm:lane-write]")), tui.history().slice(-12).join("\n"));
				// The second refused call is the next task call after a block that was painted pending: it follows the first at once.
				await until(() => (refusalsTold() >= 2 ? true : undefined), 60_000, "the second refusal to reach the director");
				await Bun.sleep(2_000);
				check("a second refused call leaves omp running, and so does collapsing the output again", !died(tui) && (await expand(tui, "second")), tui.screenText().slice(-300));
				check("omp's log holds no rejected listener or uncaught exception after both refusals", hostFaults().length === faultsBefore, hostFaults().slice(faultsBefore).join("\n").slice(0, 600));
			}, "fake/general-b", [], { owner });
			// The refusal is in the session file now: resuming it draws every block again, outside any listener.
			const reopened = new Tui(env, { model: "fake/general-b", flags: ["--motion", "full"], resume: owner.id, sessionDir: owner.dir });
			try {
				const opened = await readyForSubmission(reopened).then(() => true, () => false);
				check("the session file with refused calls opens again", opened && !died(reopened), reopened.screenText().slice(-300));
				check("expanding the resumed transcript leaves omp running", opened && (await expand(reopened, "after resume")), reopened.screenText().slice(-300));
				check("the resumed session's log holds no rejected listener or uncaught exception", hostFaults().length === faultsBefore, hostFaults().slice(faultsBefore).join("\n").slice(0, 600));
			} finally {
				await reopened.close();
			}
		},
		240_000,
	);

}

let code = 1;
const server = await startFakeLlm(env);
try {
	await main();
} catch (error) {
	// Outside any step (the profile could not be prepared): still a failure in the summary.
	suite.check("harness", false, error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
	server.kill();
	await server.exited;
	code = suite.finish();
}
process.exit(code);
