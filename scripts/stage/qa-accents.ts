/**
 * Colour meanings: amber is waiting for the user, red is blocked, green is accepted (`docs/stage.md`), and an
 * individual is drawn in its lane's colour. This lists every lane colour slot's hue and how far it sits from each
 * meaning hue, so a lane that is merely working cannot be mistaken for a meaning by colour alone; and how close the
 * slot's painted hues come (the line's drift both ways, the rain's tail), which every lane may be drawn in.
 *
 *   node_modules/.bin/bun scripts/stage/qa-accents.ts [--slots N] [--min DEGREES] [--paint DEGREES]
 *
 * A slot whose hue is closer than `--min` (default `MEANING_KEEP_OUT`, 30 degrees) to a meaning hue, or whose painted
 * hues come closer than `--paint` (default `MEANING_PAINT_MARGIN`, 24 degrees), is flagged; the exit code is 1 when
 * any is.
 */
import { HUE_AMBER, HUE_GREEN, HUE_RED, laneHue, laneHueShift, MEANING_KEEP_OUT, MEANING_PAINT_MARGIN } from "../../src/view/lane/colour.ts";
import { DRIFT_DEGREES } from "../../src/view/lane/effects/lanes.ts";

const MEANINGS = { red: HUE_RED, amber: HUE_AMBER, green: HUE_GREEN } as const;

function main(): void {
	const argv = process.argv.slice(2);
	const option = (flag: string, fallback: number): number => {
		const at = argv.indexOf(flag);
		const value = at >= 0 ? Number(argv[at + 1]) : Number.NaN;
		return Number.isFinite(value) ? value : fallback;
	};
	const slots = option("--slots", 12);
	const min = option("--min", MEANING_KEEP_OUT);
	const paint = option("--paint", MEANING_PAINT_MARGIN);
	const distance = (hue: number, meaning: number): number => Math.abs(((hue - meaning + 540) % 360) - 180);
	const rows: Record<string, string>[] = [];
	let flagged = 0;
	for (let slot = 0; slot < slots; slot++) {
		const hue = laneHue(slot);
		const row: Record<string, string> = { slot: String(slot), hue: hue.toFixed(1) };
		let near = "";
		for (const [name, meaning] of Object.entries(MEANINGS)) {
			const d = distance(hue, meaning);
			row[name] = d.toFixed(1);
			if (d < min) near += `${near === "" ? "" : ", "}${name}`;
		}
		// The drift sways the hue both ways; the rain's tail moves it up to 40 degrees one way.
		const painted = [-1, -0.5, 0.5, 1].map(k => laneHueShift(hue, k * DRIFT_DEGREES, DRIFT_DEGREES)).concat([10, 20, 30, 40].map(k => laneHueShift(hue, k, 40)));
		const closest = Math.min(...painted.flatMap(h => Object.values(MEANINGS).map(meaning => distance(h, meaning))));
		row.painted = closest.toFixed(1);
		if (closest < paint) near += `${near === "" ? "" : ", "}painted`;
		row["reads as"] = near === "" ? "-" : near;
		if (near !== "") flagged++;
		rows.push(row);
	}
	console.log(`lane colour slots against the meaning hues (degrees of OKLCH hue; flagged under ${min}, painted under ${paint})`);
	console.table(rows);
	console.log(`${flagged} of ${slots} slots read as a meaning colour`);
	if (flagged > 0) process.exitCode = 1;
}

if (import.meta.main) main();
