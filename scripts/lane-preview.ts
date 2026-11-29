/**
 * A plain terminal player for the lane view: the product renderer (`laneViewFrame`: the stage and the lane graph) fed
 * with scripted runs.
 *
 *   node_modules/.bin/bun scripts/lane-preview.ts [--scenario full|happy|crowd|octopus|bee|ant|orca|owl|tour|handoffs|ennp]
 *       [--width N] [--rows N] [--speed X] [--no-motion] [--light] [--colour auto|none|truecolor|256] [--tier t2|t3]
 *       [--still MS] [--svg FILE] [--png FILE (T1 only)]
 *
 * It redraws in place at the widget's 85 ms tick and restores the terminal on exit; under the picture it prints the
 * run clock, the tier actually on screen (`graph` when the stage does not fit) and its one-line phrase.
 * Colour follows `COLORTERM`, `TERM` and `NO_COLOR`; `--colour` can override it. T2 needs true colour and otherwise
 * falls back to T3; `--still` defaults to plain text unless `--colour` is given. With colour on, `--svg` preserves both
 * halves of the cells, including background colours (`NO_COLOR` or `--colour none` strips them). `--png` encodes the T1
 * stage only, before host placement; for T2 and T3, use `--svg`. Both exports take their scenario time from `--still`.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { textWidth } from "../src/view/lane/canvas.ts";
import { lookOf } from "../src/view/lane/colour.ts";
import { type LaneFrameOptions, laneViewFrame, laneViewLiveliness, laneViewParts } from "../src/view/lane/frame.ts";
import { STAGE_ASSETS_DIR } from "../src/view/stage/baked.ts";
import { castLine } from "../src/view/stage/cast.ts";
import { stageLaneColours, stagePicture } from "../src/view/stage/render-pixels.ts";
import { stageAt } from "../src/view/stage/sequencer.ts";
import { encodeStageFrame, FRAME_BUDGET_BYTES } from "../src/view/stage/t1.ts";
import { type ScenarioName, SCENARIOS, scenarioMs, snapshotAt } from "./lane-preview-scenario.ts";

export const TICK_MS = 85;
type Colour = LaneFrameOptions["colour"];

interface Args {
	width: number | undefined;
	rows: number;
	motion: boolean;
	speed: number;
	still: number | undefined;
	scenario: ScenarioName;
	dark: boolean;
	colour: Colour | "none" | undefined;
	svg: string | undefined;
	png: string | undefined;
	tier: "t2" | "t3" | undefined;
}

const USAGE = `usage: bun scripts/lane-preview.ts [--scenario ${SCENARIOS.join("|")}] [--width N] [--rows N] [--speed X] [--no-motion] [--light] [--colour auto|none|truecolor|256] [--tier t2|t3] [--still MS] [--svg FILE] [--png FILE (T1)]`;

function parseArgs(argv: readonly string[]): Args | string {
	const args: Args = { width: undefined, rows: 10, motion: true, speed: 1, still: undefined, scenario: "full", dark: true, colour: undefined, svg: undefined, png: undefined, tier: undefined };
	const numbers = new Set(["--width", "--rows", "--speed", "--still"]);
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i]!;
		const next = argv[i + 1];
		let value = 0;
		if (numbers.has(flag)) {
			value = Number(next);
			if (next === undefined || !Number.isFinite(value)) return `${flag} needs a number`;
			i++;
		}
		if (flag === "--scenario") {
			if (!(SCENARIOS as readonly (string | undefined)[]).includes(next)) return `--scenario needs ${SCENARIOS.join(", ")}`;
			args.scenario = next as ScenarioName;
			i++;
		} else if (flag === "--colour" || flag === "--color") {
			if (next !== "auto" && next !== "none" && next !== "truecolor" && next !== "256") return "--colour needs auto, none, truecolor or 256";
			args.colour = next === "auto" ? undefined : next;
			i++;
		} else if (flag === "--svg" || flag === "--png") {
			if (next === undefined || next.startsWith("--")) return `${flag} needs a file name`;
			if (flag === "--svg") args.svg = next;
			else args.png = next;
			i++;
		} else if (flag === "--tier") {
			if (next !== "t2" && next !== "t3") return "--tier needs t2 or t3";
			args.tier = next;
			i++;
		} else if (flag === "--light") args.dark = false;
		else if (flag === "--no-motion") args.motion = false;
		else if (flag === "--width") args.width = Math.max(1, Math.floor(value));
		else if (flag === "--rows") args.rows = Math.max(1, Math.floor(value));
		else if (flag === "--speed") args.speed = value > 0 ? value : 1;
		else if (flag === "--still") args.still = value;
		else return `unknown argument ${flag}`;
	}
	if (args.svg !== undefined && args.still === undefined) return "--svg needs --still MS";
	if (args.png !== undefined && args.still === undefined) return "--png needs --still MS";
	if (args.png !== undefined && args.tier !== undefined) return "--png encodes T1; use --svg for text tiers";
	if (args.png !== undefined && args.svg !== undefined) return "choose either --png or --svg";
	return args;
}

/** No-colour and low-colour shells must not strip the only visible half of a T2 picture. */
function detectColour(env: NodeJS.ProcessEnv = process.env): Colour | "none" {
	if (env.NO_COLOR || env.TERM === "dumb") return "none";
	const colorterm = (env.COLORTERM ?? "").toLowerCase();
	if (colorterm.includes("truecolor") || colorterm.includes("24bit")) return "truecolor";
	return "256";
}

const ANSI = /\x1b\[[0-9;]*m/g;

// ---------------------------------------------------------------------------------------------------------------
// SVG still
// ---------------------------------------------------------------------------------------------------------------

const ANSI16 = [
	0x000000, 0xcd3131, 0x0dbc79, 0xe5e510, 0x2472c8, 0xbc3fbc, 0x11a8cd, 0xe5e5e5,
	0x666666, 0xf14c4c, 0x23d18b, 0xf5f543, 0x3b8eea, 0xd670d6, 0x29b8db, 0xffffff,
];

function xtermRgb(index: number): number {
	if (index < 16) return ANSI16[index]!;
	if (index >= 232) {
		const v = 8 + (index - 232) * 10;
		return (v << 16) | (v << 8) | v;
	}
	const level = (n: number): number => (n === 0 ? 0 : 55 + 40 * n);
	const n = index - 16;
	return (level(Math.floor(n / 36)) << 16) | (level(Math.floor(n / 6) % 6) << 8) | level(n % 6);
}

interface StyledCell { glyph: string; width: number; colour: number; background?: number; bold: boolean }
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The foreground and background of each display cluster, including both colours of a half-block cell. */
function parseAnsi(line: string, fallback: number): StyledCell[] {
	const out: StyledCell[] = [];
	let colour = fallback;
	let background: number | undefined;
	let bold = false;
	let at = 0;
	const sgr = /\x1b\[([0-9;]*)m/y;
	while (at < line.length) {
		if (line.charCodeAt(at) === 0x1b) {
			sgr.lastIndex = at;
			const match = sgr.exec(line);
			if (match === null) {
				at++;
				continue;
			}
			const codes = match[1]!.split(";").map(Number);
			for (let k = 0; k < codes.length; k++) {
				const code = codes[k]!;
				if (code === 0 || code === 39) {
					colour = fallback;
					if (code === 0) {
						bold = false;
						background = undefined;
					}
				} else if (code === 1) bold = true;
				else if (code === 22) bold = false;
				else if (code === 49) background = undefined;
				else if ((code === 38 || code === 48) && codes[k + 1] === 2) {
					const rgb = ((codes[k + 2] ?? 0) << 16) | ((codes[k + 3] ?? 0) << 8) | (codes[k + 4] ?? 0);
					if (code === 38) colour = rgb;
					else background = rgb;
					k += 4;
				} else if ((code === 38 || code === 48) && codes[k + 1] === 5) {
					const rgb = xtermRgb(codes[k + 2] ?? 0);
					if (code === 38) colour = rgb;
					else background = rgb;
					k += 2;
				}
			}
			at += match[0].length;
			continue;
		}
		const next = line.indexOf("\x1b", at);
		const end = next < 0 ? line.length : next;
		for (const { segment: glyph } of graphemes.segment(line.slice(at, end))) {
			out.push({ glyph, width: textWidth(glyph), colour, bold, ...(background === undefined ? {} : { background }) });
		}
		at = end;
	}
	return out;
}

const SVG_FONT_SIZE = 18;
const SVG_CELL_W = 10.8;
const SVG_CELL_H = 22;
const PNG_PX = 2400;

/** The two commands that turn the SVG into a PNG of exactly the picture (macOS: `qlmanage`, then `sips`). */
function svgHint(file: string, cols: number, rows: number): string {
	const width = cols * SVG_CELL_W + 20;
	const height = rows * SVG_CELL_H + 20;
	const side = Math.max(width, height);
	const crop = (n: number): number => Math.ceil((n / side) * PNG_PX);
	return `png: qlmanage -t -s ${PNG_PX} -o DIR ${file} && sips -c ${crop(height)} ${crop(width)} DIR/${file.split("/").pop()}.png`;
}

export function svgOf(lines: readonly string[], cols: number, dark: boolean): string {
	const background = lookOf(dark).background;
	const fallback = dark ? 0xd4d4d4 : 0x2b2f36;
	const hex = (rgb: number): string => `#${rgb.toString(16).padStart(6, "0")}`;
	const width = Math.ceil(cols * SVG_CELL_W + 20);
	const height = Math.ceil(lines.length * SVG_CELL_H + 20);
	const body: string[] = [];
	lines.forEach((line, row) => {
		let column = 0;
		for (const cell of parseAnsi(line, fallback)) {
			const left = 10 + column * SVG_CELL_W;
			const top = 10 + row * SVG_CELL_H;
			const width = cell.width * SVG_CELL_W;
			const rect = (y: number, h: number, rgb: number) =>
				body.push(`<rect x="${left.toFixed(1)}" y="${y}" width="${width.toFixed(1)}" height="${h}" fill="${hex(rgb)}"/>`);
			if (cell.background !== undefined) rect(top, SVG_CELL_H, cell.background);
			if (cell.glyph === "▀") rect(top, SVG_CELL_H / 2, cell.colour);
			else if (cell.glyph === "▄") rect(top + SVG_CELL_H / 2, SVG_CELL_H / 2, cell.colour);
			else if (cell.glyph === "█") rect(top, SVG_CELL_H, cell.colour);
			else if (cell.glyph !== " ") {
				const x = left + width / 2;
				const y = top + SVG_CELL_H * 0.78;
				const glyph = cell.glyph.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
				body.push(`<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" fill="${hex(cell.colour)}"${cell.bold ? ' font-weight="bold"' : ""}>${glyph}</text>`);
			}
			column += cell.width;
		}
	});
	// qlmanage scales a non-square SVG wrongly, so the picture sits in the middle of a square of the background colour;
	// `sips -c` crops around the centre, which cuts the square back to the picture (see `svgHint`).
	const side = Math.max(width, height);
	const shift = `translate(${((side - width) / 2).toFixed(1)} ${((side - height) / 2).toFixed(1)})`;
	return [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${side}" height="${side}" viewBox="0 0 ${side} ${side}">`,
		`<rect width="100%" height="100%" fill="${hex(background)}"/>`,
		`<g transform="${shift}" font-family="Menlo, 'Apple Braille', 'Apple SD Gothic Neo', monospace" font-size="${SVG_FONT_SIZE}" text-anchor="middle">`,
		...body,
		"</g>",
		"</svg>",
		"",
	].join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// Player
// ---------------------------------------------------------------------------------------------------------------

/** Which art the stage draws with: the baked index's sequence count. */
function artName(): string {
	const index = new URL("index.json", STAGE_ASSETS_DIR);
	if (!existsSync(index)) return "no baked art (index missing)";
	try {
		const parsed: unknown = JSON.parse(readFileSync(index, "utf8"));
		const sequences = typeof parsed === "object" && parsed !== null && "sequences" in parsed && typeof parsed.sequences === "object" && parsed.sequences !== null
			? Object.keys(parsed.sequences).length
			: 0;
		return `baked art (${sequences} sequences)`;
	} catch {
		return "no baked art (unreadable index)";
	}
}

function main(): void {
	const parsed = parseArgs(process.argv.slice(2));
	if (typeof parsed === "string") {
		process.stderr.write(`${parsed}\n${USAGE}\n`);
		process.exit(2);
	}
	const args = parsed;
	const columns = (): number => args.width ?? Math.max(20, process.stdout.columns ?? 100);
	const options = (colour: Colour): LaneFrameOptions => ({ motion: args.motion, maxRows: args.rows, colour, dark: args.dark });
	const depth = args.colour ?? (process.env.NO_COLOR || process.env.TERM === "dumb" ? "none" :
		args.svg !== undefined || args.png !== undefined ? "truecolor" : args.still !== undefined ? "none" : detectColour());
	const colour: Colour = depth === "truecolor" ? "truecolor" : "256";
	const tier = args.tier === "t2" && colour === "truecolor" ? "t2" : "t3";
	const asDisplayed = (lines: readonly string[]): readonly string[] => depth === "none" ? lines.map(line => line.replace(ANSI, "")) : lines;

	if (args.still !== undefined) {
		const t = args.still;
		const width = columns();
		const snapshot = snapshotAt(t, args.scenario);
		if (args.png !== undefined) {
			const parts = laneViewParts(snapshot, width, t, options(colour));
			if (parts === undefined) {
				process.stderr.write(`no stage at ${width} columns and ${args.rows} rows\n`);
				process.exit(2);
			}
			const picture = stagePicture(snapshot, parts.stageCols, parts.rows - 1, t, { motion: args.motion, dark: args.dark }, "t1");
			if (!picture.artAvailable) {
				process.stderr.write(`no T1 director art for this frame at ${width} columns and ${args.rows} rows; use --svg for T2/T3\n`);
				process.exit(2);
			}
			const data = encodeStageFrame({ w: picture.w, h: picture.h, rgb: picture.rgb, dark: args.dark, laneColours: stageLaneColours(snapshot, args.dark) });
			writeFileSync(args.png, Buffer.from(data, "base64"));
			const kib = (data.length / 1024).toFixed(1);
			process.stderr.write(`wrote ${args.png} (${picture.w}x${picture.h} px, stage ${parts.stageCols}x${parts.rows - 1} cells + phrase row, ${kib} KiB base64 of the ${FRAME_BUDGET_BYTES / 1024} KiB frame budget, ${artName()}): ${picture.phrase}\n`);
			return;
		}
		const lines = asDisplayed(laneViewFrame(snapshot, width, t, options(colour), tier));
		if (args.svg !== undefined) {
			writeFileSync(args.svg, svgOf(lines, width, args.dark));
			process.stderr.write(`wrote ${args.svg} (${width} columns, ${lines.length} rows)\n${svgHint(args.svg, width, lines.length)}\n`);
		} else {
			process.stdout.write(`${lines.join("\n")}\n`);
		}
		return;
	}

	const length = scenarioMs(args.scenario);
	const art = artName();
	const startedAt = Date.now();
	let drawn = 0;
	let stopped = false;
	const draw = (): void => {
		const t = (Date.now() - startedAt) * args.speed;
		const snapshot = snapshotAt(t, args.scenario);
		const lines = [...asDisplayed(laneViewFrame(snapshot, columns(), t, options(colour), tier))];
		const phrase = castLine(stageAt(snapshot).caption);
		const width = columns();
		const staged = laneViewParts(snapshot, width, t, options(colour), tier) !== undefined;
		const footer = `${(snapshot.now / 1000).toFixed(1).padStart(4)}s / ${length / 1000}s  ×${args.speed}  ${args.scenario}  ${laneViewLiveliness(snapshot, width, args.rows, tier)}  ${staged ? tier : "graph"} ${art}  ${phrase}  (Ctrl+C: 종료)`;
		lines.push(depth === "none" ? footer : `\x1b[2m${footer}\x1b[0m`);
		let out = drawn > 0 ? `\x1b[${drawn}A\r` : "";
		out += lines.map((line) => `${line}\x1b[K`).join("\n") + "\n";
		if (lines.length < drawn) out += "\x1b[J";
		drawn = lines.length;
		process.stdout.write(out);
	};
	const restore = (): void => {
		if (stopped) return;
		stopped = true;
		process.stdout.write("\x1b[0m\x1b[?25h");
	};
	process.stdout.write("\x1b[?25l");
	process.on("exit", restore);
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(0));
	draw();
	setInterval(draw, TICK_MS);
}

if (import.meta.main) main();
