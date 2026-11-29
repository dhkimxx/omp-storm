/**
 * `bake.ts --check`, CI's guard that the baked stage art is what a bake of its sources wrote. Each case runs the check on
 * a copy of the bake script and `assets/stage` in a temp folder: it passes as baked, and names the sequence whose
 * sources changed, appeared or went away, a missing, swapped, truncated or wrongly sized sheet, an index entry that
 * disagrees with its spec, a PNG nothing names, and a changed bake tool.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");

interface Index { sequences: Record<string, { frames: number; sheets: Record<string, string> }> }
function editIndex(dir: string, edit: (index: Index) => void): void {
	const path = join(dir, "assets/stage/index.json");
	const index = JSON.parse(readFileSync(path, "utf8")) as Index;
	edit(index);
	writeFileSync(path, JSON.stringify(index));
}
const copies: string[] = [];

/** A temp folder holding the bake script, its encoder and `assets/stage`, with the repo's node_modules linked in. */
function copy(): string {
	const dir = mkdtempSync(join(tmpdir(), "storm-bake-check-"));
	copies.push(dir);
	mkdirSync(join(dir, "scripts/stage"), { recursive: true });
	for (const name of ["bake.ts", "png.ts"]) copyFileSync(join(REPO, "scripts/stage", name), join(dir, "scripts/stage", name));
	cpSync(join(REPO, "assets/stage"), join(dir, "assets/stage"), { recursive: true });
	symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
	return dir;
}

function check(dir: string): { code: number; out: string } {
	const run = Bun.spawnSync([process.execPath, "scripts/stage/bake.ts", "--check"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
	return { code: run.exitCode, out: `${run.stdout.toString()}${run.stderr.toString()}` };
}

afterEach(() => {
	for (const dir of copies.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("bake --check", () => {
	test("passes when index.json matches the sources", () => {
		const result = check(copy());
		expect(result.out).toContain("stage assets match their sources");
		expect(result.code).toBe(0);
	});

	test("names a sequence whose key SVG changed", () => {
		const dir = copy();
		appendFileSync(join(dir, "assets/stage/src/octopus/worker/rest.a.svg"), "<!-- moved -->\n");
		const result = check(dir);
		expect(result.code).toBe(1);
		expect(result.out).toContain("octopus/worker/rest: sources changed since the last bake");
	});

	test("names a sequence with sources but no bake, and a bake whose sources are gone", () => {
		const dir = copy();
		const src = join(dir, "assets/stage/src/octopus/worker");
		copyFileSync(join(src, "rest.json"), join(src, "rest-again.json"));
		rmSync(join(src, "quiet.json"));
		const result = check(dir);
		expect(result.code).toBe(1);
		expect(result.out).toContain("octopus/worker/rest-again: has sources but is not baked");
		expect(result.out).toContain("octopus/worker/quiet: baked, but its sources are gone");
	});

	test("names a missing sheet", () => {
		const dir = copy();
		rmSync(join(dir, "assets/stage/octopus/worker/rest.t2.png"));
		const result = check(dir);
		expect(result.code).toBe(1);
		expect(result.out).toContain("octopus/worker/rest: octopus/worker/rest.t2.png is missing");
	});

	test("names a sheet that is not the one the bake wrote: another sequence's, or truncated", () => {
		const dir = copy();
		copyFileSync(join(dir, "assets/stage/octopus/worker/ready.t1.png"), join(dir, "assets/stage/octopus/worker/rest.t1.png"));
		truncateSync(join(dir, "assets/stage/bee/worker/work.t1.png"), 100);
		const result = check(dir);
		expect(result.code).toBe(1);
		expect(result.out).toContain("octopus/worker/rest: octopus/worker/rest.t1.png is not the sheet the bake wrote");
		expect(result.out).toContain("bee/worker/work: bee/worker/work.t1.png is not the sheet the bake wrote");
	});

	test("names a sheet whose pixels cannot hold the sequence's frames, even with its hash recorded", () => {
		const dir = copy();
		const sheet = (id: string): string => join(dir, `assets/stage/${id}.t1.png`);
		copyFileSync(sheet("octopus/worker/work"), sheet("octopus/worker/rest"));
		editIndex(dir, index => {
			index.sequences["octopus/worker/rest"]!.sheets["octopus/worker/rest.t1.png"] = createHash("sha256").update(readFileSync(sheet("octopus/worker/rest"))).digest("hex");
		});
		const result = check(dir);
		expect(result.code).toBe(1);
		expect(result.out).toMatch(/octopus\/worker\/rest: octopus\/worker\/rest\.t1\.png is \d+x45, 20 frames need 720x45/);
	});

	test("names an index entry that disagrees with its spec", () => {
		const dir = copy();
		editIndex(dir, index => {
			index.sequences["octopus/worker/rest"]!.frames = 999;
		});
		const result = check(dir);
		expect(result.code).toBe(1);
		expect(result.out).toContain("octopus/worker/rest: index.json has frames 999, its sources give 20");
	});

	test("names a PNG the index does not name", () => {
		const dir = copy();
		writeFileSync(join(dir, "assets/stage/octopus/worker/stray.t1.png"), Buffer.alloc(5 * 1024 * 1024));
		const result = check(dir);
		expect(result.code).toBe(1);
		expect(result.out).toContain("octopus/worker/stray.t1.png: a PNG index.json does not name");
	});

	test("asks for a rebake when the bake tool changed", () => {
		const dir = copy();
		appendFileSync(join(dir, "scripts/stage/png.ts"), "\n// changed\n");
		const result = check(dir);
		expect(result.code).toBe(1);
		expect(result.out).toContain("rebake needed");
	});
});
