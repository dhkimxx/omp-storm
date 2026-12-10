import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { DEFAULT_VIEW_MODE, readViewMode, VIEW_MODES, viewModeLabel, viewModePath, writeViewMode } from "../src/view/mode.ts";

describe("the profile's view choice", () => {
	let agentDir: string;
	beforeEach(async () => {
		agentDir = await mkdtemp(path.join(tmpdir(), "storm-view-"));
	});
	afterEach(async () => {
		await rm(agentDir, { recursive: true, force: true });
	});

	test("the lane view without the stage is the default, offered first among the three", async () => {
		expect(DEFAULT_VIEW_MODE).toBe("lane");
		expect(VIEW_MODES.map(choice => choice.mode)).toEqual(["lane", "stage", "line"]);
		expect(VIEW_MODES.every(choice => /[가-힣]/.test(choice.label) && choice.description.length > 0)).toBe(true);
		expect(viewModeLabel("stage")).toBe("레인 뷰 + 동물");
		expect(await readViewMode(agentDir)).toBe("lane");
	});

	test("a saved choice is read back; a damaged, foreign or unknown file is the default", async () => {
		await writeViewMode(agentDir, "stage", new Date("2026-12-10T00:00:00Z"));
		expect(viewModePath(agentDir)).toBe(path.join(agentDir, "storm", "view.json"));
		expect(JSON.parse(await readFile(viewModePath(agentDir), "utf8"))).toEqual({ schema: "storm.view/v1", mode: "stage", at: "2026-12-10T00:00:00.000Z" });
		expect(await readViewMode(agentDir)).toBe("stage");
		await writeViewMode(agentDir, "line");
		expect(await readViewMode(agentDir)).toBe("line");

		await mkdir(path.dirname(viewModePath(agentDir)), { recursive: true });
		for (const text of ["{", JSON.stringify({ schema: "storm.view/v2", mode: "line" }), JSON.stringify({ schema: "storm.view/v1", mode: "animals" }), "null"]) {
			await writeFile(viewModePath(agentDir), text);
			expect(await readViewMode(agentDir)).toBe("lane");
		}
	});

	test("a relative profile path is refused rather than written next to the working directory", async () => {
		expect(() => viewModePath("relative/agent")).toThrow();
		await expect(writeViewMode("relative/agent", "stage")).rejects.toThrow();
	});
});
