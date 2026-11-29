/**
 * The preview: `scripts/lane-preview.ts` can show every species, every handoff of the species-change table
 * (`docs/stage.md` "종 전환"), the tour and the ENNP challenge. Each scenario is cut the way the player cuts it and
 * read through the real sequencer.
 */
import { describe, expect, test } from "bun:test";
import { laneViewFrame } from "../src/view/lane/frame.ts";
import type { Species } from "../src/view/stage/cast.ts";
import { changeStyle } from "../src/view/stage/scene.ts";
import { stageAt, stagePlan } from "../src/view/stage/sequencer.ts";
import { type ScenarioName, scenarioMs, snapshotAt } from "../scripts/lane-preview-scenario.ts";
import { svgOf } from "../scripts/lane-preview.ts";

/** The species a scenario shows over one loop, sampled at the player's tick. */
function speciesOver(name: ScenarioName): Set<Species> {
	const seen = new Set<Species>();
	for (let t = 0; t < scenarioMs(name); t += 85) seen.add(stageAt(snapshotAt(t, name)).species);
	return seen;
}

describe("the preview scenarios", () => {
	test("each species scenario shows its species after the starlings gather", () => {
		for (const species of ["octopus", "bee", "ant", "orca", "owl"] as const) {
			expect(stageAt(snapshotAt(14_000, species)).species, species).toBe(species);
		}
	});

	test("the handoffs scenario plays every handoff of the species-change table in full", () => {
		const last = snapshotAt(scenarioMs("handoffs") - 1, "handoffs");
		const transitions = stagePlan(last).transitions.filter(item => item.from !== "starling");
		const pairs = transitions.map(item => `${item.from}>${item.to}:${item.kind}:${changeStyle(item.from, item.to)}`);
		expect(pairs).toEqual([
			"bee>octopus:handoff:rise",
			"octopus>ant:handoff:sink",
			"ant>orca:handoff:rise",
			"orca>octopus:handoff:sweep",
			"octopus>owl:handoff:dim",
			"owl>bee:handoff:radial",
		]);
	});

	test("the tour shows every species, and the player draws every scenario in both text tiers", () => {
		expect([...speciesOver("tour")].sort()).toEqual(["ant", "bee", "octopus", "orca", "owl", "starling"]);
		for (const name of ["octopus", "bee", "ant", "orca", "owl", "tour", "handoffs", "ennp"] as const) {
			for (const tier of ["t2", "t3"] as const) {
				const rows = laneViewFrame(snapshotAt(12_000, name), 140, 12_000, { motion: true, maxRows: 10, colour: "truecolor", dark: true }, tier);
				expect(rows.length, `${name} ${tier}`).toBeGreaterThanOrEqual(5);
			}
		}
	});

	test("the ENNP challenge keeps fourteen lanes, action states, partial results and a scripted close", () => {
		const sparse = snapshotAt(720_000, "ennp");
		const dense = snapshotAt(6_000_000, "ennp");
		const overflow = snapshotAt(19_800_000, "ennp");
		expect(sparse.lanes).toHaveLength(2);
		expect(dense.lanes).toHaveLength(12);
		expect(overflow.lanes).toHaveLength(14);
		expect(overflow.lanes.every(lane => lane.name.startsWith("ennp-vlm/"))).toBe(true);
		const states = new Set(overflow.lanes.map(lane => lane.spans[lane.spans.length - 1]!.state));
		for (const state of ["blocked", "refused", "unmet", "waiting"] as const) expect(states.has(state), state).toBe(true);
		expect(overflow.lanes.find(lane => lane.name === "ennp-vlm/ledger-audit")?.retained).toBe(true);
		expect(dense.lanes.find(lane => lane.name === "ennp-vlm/vlm-probe")?.progress).toEqual({ met: 2, total: 3 });
		expect(snapshotAt(scenarioMs("ennp") - 1, "ennp").closedAt).toBe(21_000_000);
	});

	test("half-block SVG proof preserves the foreground and the lower background, including reset", () => {
		const svg = svgOf(["\x1b[38;2;240;64;16m\x1b[48;2;16;72;240m▀\x1b[0m "], 2, true);
		expect(svg).toContain('<rect x="10.0" y="10" width="10.8" height="22" fill="#1048f0"/>');
		expect(svg).toContain('<rect x="10.0" y="10" width="10.8" height="11" fill="#f04010"/>');
		expect(svg.match(/#1048f0/g)).toHaveLength(1);
		expect(svg).not.toContain("▀");
	});

	test("256-colour backgrounds and wide graphemes keep one cell per display column", () => {
		const svg = svgOf(["\x1b[48;5;21m \x1b[0m\x1b[38;5;196m가\x1b[0m나"], 5, true);
		expect(svg).toContain('<rect x="10.0" y="10" width="10.8" height="22" fill="#0000ff"/>');
		expect(svg).toContain('<text x="31.6" y="27.2" fill="#ff0000">가</text>');
		expect(svg).toContain('<text x="53.2" y="27.2" fill="#d4d4d4">나</text>');
	});
});
