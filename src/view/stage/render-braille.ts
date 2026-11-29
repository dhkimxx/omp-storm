/**
 * The stage on the braille canvas (T3): hand-authored dot silhouettes at 2 by 4 dots per cell, the pieces, the flock,
 * the world cue, and the one-line phrase on the stage's last row so species and state read without colour or motion.
 *
 * The braille tier does not sample the T1 sheets. At this size a 45-pixel ant becomes a few midpoint samples of its own
 * outlines; the masks in `terminal-art.ts` are drawn for the terminal, so an ant has antennae, three body beads and
 * legs, an owl two eyes, and a state has a mark above the head (pause bars, a cross, a ring) as well as a meaning
 * colour. Rain is absent: it is a full-canvas texture that would hide the smallest actors.
 */
import { Canvas } from "../lane/canvas.ts";
import { laneHue, lookOf, mix, type Rgb } from "../lane/colour.ts";
import { BASE_CHROMA, BASE_HUE, greenOf, greyOf, hot, lineColour, redOf, textGrey, type Tint, white } from "../lane/effects/colours.ts";
import { hash } from "../lane/effects/math.ts";
import type { LaneSnapshot } from "../lane/model.ts";
import type { StageAssets } from "./assets.ts";
import { STAGE_ASSETS } from "./baked.ts";
import { lightActorEnergy, stageAmber } from "./palette.ts";
import { stagePhraseFor } from "./render-pixels.ts";
import { stageAt } from "./sequencer.ts";
import { type StageScene, stageScene } from "./scene.ts";
import {
	actorMask,
	backgroundDots,
	birdMask,
	clusterLooks,
	CLUSTER_SPOTS,
	dotClass,
	fallbackMask,
	groundDots,
	markAt,
	markOf,
	pieceLookOf,
	pieceMask,
	stateMark,
	type DotClass,
	type DotMask,
} from "./terminal-art.ts";

/** Below this many rows the stage is not drawn; the lane view grows to it while the stage is there. */
export const STAGE_MIN_ROWS = 5;

export interface StageFrameOptions { motion: boolean; colour: "truecolor" | "256"; dark: boolean }

const CLASS_ENERGY: Readonly<Record<DotClass, number>> = { hole: 1, eye: 1.15, shade: 1.05, body: 1, thin: 0.8 };
const AMBER_BLINK_MS = 2400;

/** Each species' world in one dim colour of the director's ice-blue family. */
const WORLD_HUE: Readonly<Record<StageScene["species"], number>> = { octopus: 225, bee: 205, ant: 238, orca: 212, owl: 255, starling: 218 };

/** Stamps a dot mask on the canvas, clipped to the picture rows: the phrase row beneath it stays text. */
function stamp(canvas: Canvas, sprite: DotMask, x0: number, y0: number, colour: (cls: DotClass) => Rgb, energy: number, edge: Rgb | undefined, maxX: number, maxY: number, blink = false): void {
	const lit = (x: number, y: number): boolean => (dotClass(sprite, x, y, blink) === undefined ? false : true);
	for (let y = 0; y < sprite.h; y++) {
		const py = y0 + y;
		if (py < 0 || py >= maxY) continue;
		for (let x = 0; x < sprite.w; x++) {
			const px = x0 + x;
			if (px < 0 || px >= maxX) continue;
			const cls = dotClass(sprite, x, y, blink);
			if (cls === undefined) continue;
			const rim = edge !== undefined && (!lit(x - 1, y) || !lit(x + 1, y) || !lit(x, y - 1) || !lit(x, y + 1));
			canvas.dot(px, py, rim ? edge! : colour(cls), energy * CLASS_ENERGY[cls]);
		}
	}
}

/** Paints `scene` onto `canvas`; `liveT` keeps the amber blink going while everything else stands still. */
export function paintStage(scene: StageScene, snapshot: LaneSnapshot, canvas: Canvas, tint: Tint, liveT: number, motion: boolean, _assets: StageAssets): void {
	const { width: w, height: h, light } = scene;
	const hueOf = (lane: number): number => laneHue(snapshot.lanes[lane]?.slot ?? lane);
	const laneColour = (lane: number): Rgb => lineColour(tint, hueOf(lane));
	const ice = lineColour(tint, BASE_HUE, BASE_CHROMA);
	const grey = greyOf(tint);
	const groundInk = lineColour(tint, WORLD_HUE[scene.species], 0.09);
	const ink = tint.dark ? (energy: number): number => energy : lightActorEnergy;
	// At the 28x4 minimum a separate state glyph would land on a marker; the caption carries the state there.
	const showMarks = scene.width >= 64 && scene.height >= 20;

	for (const cue of backgroundDots(scene.species, w, h, Math.floor(scene.backgroundT / 300))) canvas.dot(cue.x, cue.y, textGrey(tint), 0.24 * light);
	for (const cue of groundDots(scene.species, w, h)) canvas.dot(cue.x, cue.y, cue.tone === "rim" ? ice : groundInk, (cue.tone === "dim" ? 0.32 : 0.5) * light);

	// The events stand behind the actors so a piece or a spark never covers a face.
	if (scene.rainbow !== undefined) {
		const director = scene.individuals.find(item => item.lane === -1);
		const cx = director?.x ?? w / 2;
		const r = Math.min(w * 0.45, h * 1.1);
		const steps = Math.ceil(r * 3);
		for (let i = 0; i <= steps * scene.rainbow; i++) {
			const a = Math.PI + (Math.PI * i) / steps;
			for (let band = 0; band < 3; band++) canvas.dot(cx + (r - band) * Math.cos(a), h - 1 + (r - band) * 0.55 * Math.sin(a), lineColour(tint, 20 + (i / steps) * 300), 0.7 * light);
		}
	}
	for (const bolt of scene.bolts) {
		const fade = 1 - bolt.progress;
		let x = bolt.x;
		for (let y = Math.max(0, bolt.y - 10); y < bolt.y; y++) {
			if (y % 2 === 0) x += hash(y * 17 + Math.round(bolt.x)) < 0.5 ? -1 : 1;
			canvas.dot(x, y, hot(tint, 24), 1.6 * fade);
		}
	}
	for (const burst of scene.bursts) {
		const r = 2 + burst.progress * 8;
		const colour = burst.kind === "accept" ? greenOf(tint) : laneColour(burst.lane);
		for (let i = 0; i < 12; i++) {
			const a = (Math.PI * 2 * i) / 12;
			canvas.dot(burst.x + r * Math.cos(a), burst.y + r * 0.6 * Math.sin(a), colour, 1.2 * (1 - burst.progress));
		}
	}
	if (scene.wipe !== undefined) for (let y = 0; y < h; y++) canvas.dot(scene.wipe, y, textGrey(tint), 0.5);

	for (const arm of scene.arms) {
		const colour = laneColour(arm.lane);
		const steps = 24;
		for (let s = 0; s <= steps; s++) {
			const u = s / steps;
			const v = 1 - u;
			const x = v * v * arm.from.x + 2 * v * u * arm.control.x + u * u * arm.to.x;
			const y = v * v * arm.from.y + 2 * v * u * arm.control.y + u * u * arm.to.y;
			canvas.dot(x, y, colour, ink((0.75 - 0.35 * u) * arm.alpha * light));
		}
	}

	const pieceEnergy = (look: string): number => (look === "excluded" ? 0.35 : look === "pending" ? 0.55 : look === "accepted" ? 1.2 : 0.95);
	const pieceColour = (look: string): Rgb => (look === "accepted" ? greenOf(tint) : look === "unmet" ? redOf(tint) : look === "reviewable" ? white(tint) : grey);
	for (const piece of scene.pieces) {
		const look = pieceLookOf(piece.state, piece.excluded, snapshot.lanes[piece.lane]?.retained === true);
		const mask = pieceMask(look);
		stamp(canvas, mask, Math.round(piece.x) - mask.ax, Math.round(piece.y) - mask.ay, () => pieceColour(look), pieceEnergy(look) * light, undefined, w, h);
	}
	for (const cluster of scene.pieceClusters ?? []) {
		const retained = cluster.lane >= 0 && snapshot.lanes[cluster.lane]?.retained === true;
		clusterLooks(cluster).forEach((look, i) => {
			const spot = CLUSTER_SPOTS[i]!;
			const shown = retained && look === "accepted" ? "retained" : look;
			const mask = pieceMask(shown);
			stamp(canvas, mask, Math.round(cluster.x + spot.x) - mask.ax, Math.round(cluster.y + spot.y) - mask.ay, () => pieceColour(shown), pieceEnergy(shown) * light, undefined, w, h);
		});
	}

	// Text-tier scenes trade the arm curves for glyph spacing; the octopus still needs arms to read as an octopus.
	const body = scene.individuals.find(item => item.lane === -1);
	if (scene.species === "octopus" && scene.arms.length === 0 && body !== undefined) {
		for (const item of scene.individuals) {
			if (item.lane < 0) continue;
			const from = { x: body.x + 2, y: body.y + 2 };
			const tipX = item.x - (item.glyph === undefined ? 1 : 4);
			const control = { x: (from.x + tipX) / 2, y: (from.y + item.y) / 2 + (item.y > body.y ? 3 : -3) };
			for (let s = 0; s <= 12; s++) {
				const u = s / 12;
				const v = 1 - u;
				const x = v * v * from.x + 2 * v * u * control.x + u * u * tipX;
				const y = v * v * from.y + 2 * v * u * control.y + u * u * item.y;
				if (y >= 0 && y < h) canvas.dot(x, y, laneColour(item.lane), ink(0.7 * light));
			}
		}
	}

	for (const item of scene.individuals) {
		const role = item.lane < 0 ? "director" : "worker";
		const sprite = actorMask(scene.species, role) ?? fallbackMask();
		const pose = item.seq.slice(item.seq.lastIndexOf("/") + 1);
		const moving = motion && (pose === "work" || pose === "quiet" || pose === "gather");
		const bob = moving && Math.sin(item.t / 520 + (item.lane < 0 ? 0 : item.lane * 1.7)) < 0 ? -1 : 0;
		const blink = motion && scene.species === "owl" && role === "director" && Math.sin((liveT / AMBER_BLINK_MS) * Math.PI * 2) > 0.96;
		let colour = item.lane < 0 ? ice : laneColour(item.lane);
		if (item.amber === true) {
			const pulse = motion ? 0.5 + 0.5 * Math.sin((liveT / AMBER_BLINK_MS) * Math.PI * 2) : 1;
			colour = mix(ice, stageAmber(tint), 0.45 + 0.55 * pulse);
		}
		if (item.lane >= 0 && (item.state === "excluded" || item.state === "idle" || item.state === "refused")) colour = mix(colour, grey, 0.6);
		if ((item.flash ?? 0) > 0) colour = mix(colour, greenOf(tint), item.flash!);
		const retained = item.lane >= 0 && snapshot.lanes[item.lane]?.retained === true;
		// A text-tier slot is the glyph's centre; the image tier's anchor is the art's own (feet, arm tip).
		const ax = item.glyph === undefined ? sprite.ax : Math.floor(sprite.w / 2);
		const ay = item.glyph === undefined ? sprite.ay : Math.floor(sprite.h / 2);
		const x0 = Math.round(item.x) - (item.flip === true ? sprite.w - ax : ax);
		const y0 = Math.round(item.y) - ay + bob;
		const colourOf = (cls: DotClass): Rgb => (cls === "hole" ? tint.bg : cls === "eye" ? (item.amber === true ? stageAmber(tint) : white(tint)) : cls === "shade" ? white(tint) : colour);
		stamp(canvas, sprite, x0, y0, colourOf, item.alpha * light, item.blocked === true ? redOf(tint) : undefined, w, h, blink);
		const mark = markOf(item.state, retained, item.blocked === true, item.amber === true);
		const markMask = stateMark(mark);
		if (markMask !== undefined && showMarks) {
			const at = markAt(sprite, x0, y0, markMask);
			const markColour = mark === "blocked" || mark === "unmet" ? redOf(tint) : mark === "accepted" ? greenOf(tint) : mark === "wait" && item.amber === true ? stageAmber(tint) : mark === "retained" || mark === "excluded" ? grey : white(tint);
			stamp(canvas, markMask, at.x, at.y, () => markColour, item.alpha * light, undefined, w, h);
		}
	}

	if (scene.flock.length > 0) {
		const stride = Math.max(1, Math.ceil(scene.flock.length / 8));
		scene.flock.forEach((item, i) => {
			if (i % stride !== 0) return;
			const bird = birdMask(motion && Math.sin(liveT / 180 + i) > 0);
			const colour = item.lane < 0 ? ice : laneColour(item.lane);
			stamp(canvas, bird, Math.round(item.x) - bird.ax, Math.round(item.y) - bird.ay, cls => (cls === "thin" ? mix(colour, grey, 0.3) : colour), 0.95 * light, undefined, w, h);
		});
	}

	if (scene.swarm !== undefined) {
		const { x, y, lanes } = scene.swarm;
		lanes.slice(0, 6).forEach((lane, k) => canvas.dot(x - 4 + hash(k * 5 + 1) * 6, y - 3 + hash(k * 5 + 2) * 4, laneColour(lane), 0.6 * light));
	}
}

interface Memo {
	snapshot: LaneSnapshot;
	cols: number;
	rows: number;
	colour: StageFrameOptions["colour"];
	dark: boolean;
	lines: readonly string[];
}
let still: Memo | undefined;
let canvas: Canvas | undefined;

/**
 * The stage: `rows` strings of exactly `cols` cells. The last row is the phrase; the rows above are the picture.
 * With `motion` false the result does not depend on `t` and is kept for the same snapshot and look.
 */
export function stageFrame(snapshot: LaneSnapshot, cols: number, rows: number, t: number, options: StageFrameOptions, assets: StageAssets = STAGE_ASSETS): readonly string[] {
	const width = Math.floor(cols);
	const height = Math.floor(rows);
	if (!(width >= 1) || !(height >= 2)) return [];
	if (!options.motion && still !== undefined && still.snapshot === snapshot && still.cols === width && still.rows === height && still.colour === options.colour && still.dark === options.dark) {
		return still.lines;
	}
	const look = lookOf(options.dark);
	if (canvas === undefined || canvas.cw !== width || canvas.ch !== height || canvas.look.dark !== options.dark) canvas = new Canvas(width, height, look);
	else canvas.clear();
	const tint: Tint = { dark: options.dark, bg: look.background };
	const moment = stageAt(snapshot, snapshot.now, options.motion);
	const scene = stageScene({ snapshot, moment, cols: width, rows: height - 1, t, motion: options.motion, assets, tier: "t3" } as Parameters<typeof stageScene>[0]);
	canvas.text(0, height - 1, stagePhraseFor(snapshot, moment, scene, width), textGrey(tint), 1);
	paintStage(scene, snapshot, canvas, tint, t, options.motion, assets);
	const lines = canvas.rows(options.colour);
	if (!options.motion) still = { snapshot, cols: width, rows: height, colour: options.colour, dark: options.dark, lines };
	return lines;
}
