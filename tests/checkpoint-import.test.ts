/**
 * Checkpoint import: a resumed run keeps only what the current tree, session artifact root or cited source still
 * proves. Each refusal has a passing control so a module that refuses everything cannot pass.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	captureCheckpointProof,
	normalizeCheckpointPlan,
	type ResultProof,
	revalidateCheckpointProof,
} from "../src/runtime/checkpoint-import.ts";
import {
	type ArtifactEvidenceSource,
	captureSharedBaseline,
	evaluateSettledResults,
	observeExistingArtifact,
	type ResultEvidenceItem,
	resultContractIdentity,
} from "../src/runtime/result-evidence.ts";
import { sealSource, sourceFile, sourceReader } from "../src/runtime/sources.ts";
import type { PlanLaneResult, RunPlan, RunResult, StormConfig } from "../src/types.ts";
import { teamOf } from "./fixtures.ts";

const ATTEMPT = "job:v1:Spawn0";
const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");

let root: string;
let artifacts: string;
const dirs: string[] = [];

beforeEach(async () => {
	root = await realpath(await mkdtemp(path.join(os.tmpdir(), "storm-import-root-")));
	artifacts = await realpath(await mkdtemp(path.join(os.tmpdir(), "storm-import-artifacts-")));
	dirs.push(root, artifacts);
});

afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function write(relative: string, content: string, base = root): Promise<string> {
	const file = path.join(base, relative);
	await mkdir(path.dirname(file), { recursive: true });
	await writeFile(file, content);
	return file;
}

/** One accepted item from the real S1 evaluator: the same shape the controller settles with. */
async function acceptedItem(
	result: PlanLaneResult,
	opts: { artifact?: ArtifactEvidenceSource; answer?: { text: string; line: number }; change?: string; sharedArtifact?: true } = {},
	expected: "accepted" | "reviewable" = "accepted",
): Promise<ResultEvidenceItem> {
	const mode = result.kind === "artifact"
		? { artifactMode: (opts.sharedArtifact === true ? "shared" : "isolated") as "shared" | "isolated" }
		: {};
	const baseline = await captureSharedBaseline({
		lane: "work",
		results: [result],
		root,
		...mode,
	});
	if (!baseline.ok) throw new Error(baseline.reason);
	if (opts.change !== undefined && result.path !== undefined) await write(result.path, opts.change);
	const evaluation = await evaluateSettledResults({
		lane: "work",
		attemptId: ATTEMPT,
		results: [result],
		shared: { root, baseline: baseline.baseline },
		...mode,
		...(opts.artifact === undefined ? {} : { artifact: opts.artifact }),
		...(opts.answer === undefined
			? {}
			: { answer: { text: opts.answer.text, citations: [{ path: result.path ?? "", line: opts.answer.line }] } }),
	});
	if (!evaluation.ok) throw new Error(evaluation.reason);
	const item = evaluation.report.results[0];
	if (item === undefined || item.state !== expected) throw new Error(`expected ${expected}: ${item?.reason ?? "missing item"}`);
	return item;
}

/** The row the controller would persist with a captured proof, or a forced shape for a hostile-record test. */
function storedRow(result: PlanLaneResult, item: ResultEvidenceItem, artifact?: ArtifactEvidenceSource): RunResult {
	const proof = captureCheckpointProof(item, artifact);
	if (proof === undefined) throw new Error("the item has no capturable proof");
	return {
		id: result.id,
		state: "accepted",
		attemptId: item.attemptId,
		identity: item.identity,
		contract: result,
		...(item.contentVersion === undefined ? {} : { contentVersion: item.contentVersion }),
		proof,
		origin: "attempt",
	};
}

/** A row whose identity matches the contract but whose proof is written by hand (an untrusted store). */
function forgedRow(result: PlanLaneResult, proof: ResultProof, over: Partial<RunResult> = {}): RunResult {
	return {
		id: result.id,
		state: "accepted",
		attemptId: proof.item.attemptId,
		identity: proof.item.identity,
		contract: result,
		...(proof.item.contentVersion === undefined ? {} : { contentVersion: proof.item.contentVersion }),
		proof,
		origin: "attempt",
		...over,
	};
}

function forgedItem(result: PlanLaneResult, over: Partial<ResultEvidenceItem> = {}): ResultEvidenceItem {
	return {
		id: result.id,
		identity: resultContractIdentity(result),
		kind: result.kind,
		criterion: result.criterion,
		attemptId: ATTEMPT,
		state: "accepted",
		...(result.path === undefined ? {} : { path: result.path }),
		digest: sha256("answer text"),
		contentVersion: sha256("content version"),
		...(result.kind === "answer" ? { citation: { path: result.path ?? "notes.md", line: 1, digest: sha256("cited\n") } } : {}),
		...over,
	};
}

const changeResult = (id: string, file: string): PlanLaneResult => ({
	id,
	kind: "change",
	criterion: "the accepted line is present",
	path: file,
	contains: "accepted line",
});

describe("adopted shared artifact", () => {
	const result: PlanLaneResult = { id: "reference", kind: "artifact", criterion: "reference output", path: "out/ref.txt", contains: "ready" };

	test("persists the exact receipt and re-proves current bytes only for a fresh review", async () => {
		const file = await write("out/ref.txt", "ready");
		const observed = await observeExistingArtifact({ root, result, attemptId: ATTEMPT, sha256: sha256("ready"), adoptedAt: 1 });
		if (!observed.ok) throw new Error(observed.reason);
		const proof = captureCheckpointProof(observed.item);
		if (proof === undefined) throw new Error("missing checkpoint proof");
		expect(proof).toEqual({ item: observed.item });
		const row = forgedRow(result, proof, { state: "reviewable" });
		const input = { row, result, root, forReview: true as const };
		expect(await revalidateCheckpointProof(input)).toEqual({ ok: true });
		expect((await revalidateCheckpointProof({ row, result, root })).ok).toBe(false);
		expect((await revalidateCheckpointProof({ row: { ...row, state: "accepted" }, result, root })).ok).toBe(false);
		expect((await revalidateCheckpointProof({ ...input, isolated: true })).ok).toBe(false);
		expect((await revalidateCheckpointProof({ ...input, row: { ...row, attemptId: "other-attempt" } })).ok).toBe(false);
		for (const item of [
			{ ...proof.item, path: "out/other.txt" },
			{ ...proof.item, adoptedAt: -1 },
			{ ...proof.item, contentVersion: sha256("forged content version") },
		]) {
			expect((await revalidateCheckpointProof({ ...input, row: forgedRow(result, { item }, { state: "reviewable" }) })).ok).toBe(false);
		}
		const artifact: ArtifactEvidenceSource = { attemptId: ATTEMPT, path: file };
		expect(captureCheckpointProof(observed.item, artifact)).toBeUndefined();
		expect((await revalidateCheckpointProof({ ...input, row: { ...row, proof: { ...proof, artifact } } })).ok).toBe(false);

		await write("out/ref.txt", "ready but changed");
		expect((await revalidateCheckpointProof(input)).ok).toBe(false);
		await write("out/ref.txt", "ready");
		expect(await revalidateCheckpointProof(input)).toEqual({ ok: true });
		const checkResult = { ...result, check: "unit" };
		const checked = await observeExistingArtifact({ root, result: checkResult, attemptId: ATTEMPT, sha256: sha256("ready"), adoptedAt: 1 });
		if (!checked.ok) throw new Error(checked.reason);
		const checkedRow = storedRow(checkResult, checked.item);
		const refusal = await revalidateCheckpointProof({ ...input, row: { ...checkedRow, state: "reviewable" }, result: checkResult });
		expect(refusal).toMatchObject({ ok: false, reason: expect.stringContaining("필수 검사") });
	});
});

describe("accepted change", () => {
	test("imports while the current tree has the accepted content and reopens when it changes", async () => {
		const result = changeResult("change-1", "src/app.ts");
		await write("src/app.ts", "base\n");
		const item = await acceptedItem(result, { change: "base\naccepted line\n" });
		const row = storedRow(result, item);
		expect(await revalidateCheckpointProof({ row, result, root })).toEqual({ ok: true });

		await write("src/app.ts", "base changed again\n");
		const changed = await revalidateCheckpointProof({ row, result, root });
		expect(changed.ok).toBe(false);
		if (!changed.ok) expect(changed.reason).toContain("현재 트리에서 수용된 결과를 확인하지 못했습니다");

		// The exact accepted content makes the same row usable again: the refusal was the content, not a latch.
		await write("src/app.ts", "base\naccepted line\n");
		expect(await revalidateCheckpointProof({ row, result, root })).toEqual({ ok: true });
	});

	test("a proof whose contract identity or content version differs from the row is refused", async () => {
		const result = changeResult("change-1", "src/app.ts");
		await write("src/app.ts", "base\n");
		const item = await acceptedItem(result, { change: "base\naccepted line\n" });
		const row = storedRow(result, item);
		expect((await revalidateCheckpointProof({ row: { ...row, contentVersion: sha256("other") }, result, root })).ok).toBe(false);
		expect((await revalidateCheckpointProof({ row: { ...row, attemptId: "job:v1:Other" }, result, root })).ok).toBe(false);
		const withoutContract = { ...row };
		delete withoutContract.contract;
		expect((await revalidateCheckpointProof({ row: withoutContract, result, root })).ok).toBe(false);
	});

	test("a check-backed or review-accepted row needs a current judgement, never old proof", async () => {
		const result = changeResult("change-1", "src/app.ts");
		await write("src/app.ts", "base\n");
		const item = await acceptedItem(result, { change: "base\naccepted line\n" });
		const row = storedRow(result, item);
		const checked: PlanLaneResult = { ...result, check: "unit-check" };
		const checkedItem: ResultEvidenceItem = { ...item, identity: resultContractIdentity(checked) };
		const rejected = await revalidateCheckpointProof({ row: forgedRow(checked, { item: checkedItem }), result: checked, root });
		expect(rejected.ok).toBe(false);
		if (!rejected.ok) expect(rejected.reason).toContain("필수 검사");
		const review = await revalidateCheckpointProof({ row: { ...row, origin: "review" }, result, root });
		expect(review.ok).toBe(false);
		if (!review.ok) expect(review.reason).toContain("리뷰");
	});

	test("a reviewable submission must still match its exact file before a fresh reviewer can use it", async () => {
		const result: PlanLaneResult = { id: "new-review", kind: "change", criterion: "show the new behaviour", path: "src/app.ts" };
		await write(result.path!, "base\n");
		const item = await acceptedItem(result, { change: "base\nnew behaviour\n" }, "reviewable");
		const row = { ...storedRow(result, item), state: "reviewable" as const };
		expect((await revalidateCheckpointProof({ row, result, root })).ok).toBe(false);
		expect(await revalidateCheckpointProof({ row, result, root, forReview: true })).toEqual({ ok: true });
		await write(result.path!, "base\nsomething different\n");
		expect((await revalidateCheckpointProof({ row, result, root, forReview: true })).ok).toBe(false);
	});
});

describe("shared reviewable artifact", () => {
	const result: PlanLaneResult = { id: "new-artifact", kind: "artifact", criterion: "the artifact is ready", path: "out/new.txt" };

	test("captures a reviewable shared artifact proof and re-proves its current bytes only for a fresh review", async () => {
		await write(result.path!, "base\n");
		const item = await acceptedItem(result, { change: "artifact bytes\n", sharedArtifact: true }, "reviewable");
		expect(item).toMatchObject({ kind: "artifact", state: "reviewable", path: result.path });
		expect(item.artifact).toBeUndefined();
		const proof = captureCheckpointProof(item);
		expect(proof).toMatchObject({ item: expect.objectContaining({ kind: "artifact", state: "reviewable", path: result.path }) });
		expect(proof?.artifact).toBeUndefined();
		const row = { ...storedRow(result, item), state: "reviewable" as const };
		// A live submission is usable only for the review that checks these bytes, never as an old verdict.
		expect((await revalidateCheckpointProof({ row, result, root })).ok).toBe(false);
		expect(await revalidateCheckpointProof({ row, result, root, forReview: true })).toEqual({ ok: true });
		await write(result.path!, "artifact bytes changed\n");
		expect((await revalidateCheckpointProof({ row, result, root, forReview: true })).ok).toBe(false);
	});

	test("a reviewable retained artifact keeps its host-bound source rule", async () => {
		await write(result.path!, "base\n");
		const item = await acceptedItem(result, { change: "artifact bytes\n", sharedArtifact: true }, "reviewable");
		// The retained form is the marked one: no parent-tree proof may stand in for its source.
		const retained: ResultEvidenceItem = { ...item, artifact: "file" };
		expect(captureCheckpointProof(retained)).toBeUndefined();
		const row = forgedRow(result, { item: retained }, { state: "reviewable" });
		expect((await revalidateCheckpointProof({ row, result, root, forReview: true })).ok).toBe(false);
	});
});

describe("answer anchor", () => {
	test("an address whose quoted form is long still travels with the proof", async () => {
		const session = await realpath(await mkdtemp(path.join(os.tmpdir(), "storm-import-session-")));
		dirs.push(session);
		const runId = "run-20261214-long";
		// Brackets stay as they are in a URL path and are escaped when quoted: the shown field grows past 200 characters.
		const url = `https://docs.example.com/guide/${"(x)".repeat(40)}`;
		const sealed = await sealSource({
			sessionDir: session, runId, lane: "work", agentId: "worker-1", toolCallId: "call-1", kind: "web",
			body: "Guide\nvalue: 42\n", truncated: false, origin: { url, finalUrl: url },
		});
		if (sealed.kind !== "sealed") throw new Error("not sealed");
		const result: PlanLaneResult = { id: "answer-1", kind: "answer", criterion: "report the value", origin: "https://docs.example.com/guide" };
		const evaluation = await evaluateSettledResults({
			lane: "work", attemptId: ATTEMPT, results: [result], shared: { root },
			answer: { text: `value: 42 (source://${sealed.meta.id}:2)`, citations: [{ path: `source://${sealed.meta.id}`, line: 2 }] },
			sources: sourceReader(session, runId, "worker-1"),
		});
		if (!evaluation.ok) throw new Error(evaluation.reason);
		const item = evaluation.report.results[0] as ResultEvidenceItem;
		expect(item.state).toBe("accepted");
		const where = item.citation?.source?.where ?? "";
		expect(where.length).toBeGreaterThan(200);
		const row = storedRow(result, item);
		expect(row.proof?.item.citation?.source?.where).toBe(where);
		expect(await revalidateCheckpointProof({ row, result, root, sources: sourceReader(session, runId) })).toEqual({ ok: true });
	});

	test("a sealed anchor is re-checked in the run's store, never fetched again, and reopens when the seal is gone or changed", async () => {
		const session = await realpath(await mkdtemp(path.join(os.tmpdir(), "storm-import-session-")));
		dirs.push(session);
		const runId = "run-20261214-seal";
		const sealed = await sealSource({
			sessionDir: session, runId, lane: "work", agentId: "worker-1", toolCallId: "call-1", kind: "web",
			body: "Guide\nvalue: 42\n", truncated: false,
			origin: { url: "https://docs.example.com/guide", finalUrl: "https://docs.example.com/guide" },
		});
		if (sealed.kind !== "sealed") throw new Error("not sealed");
		const result: PlanLaneResult = { id: "answer-1", kind: "answer", criterion: "report the value", origin: "https://docs.example.com/guide" };
		const evaluation = await evaluateSettledResults({
			lane: "work", attemptId: ATTEMPT, results: [result], shared: { root },
			answer: { text: `value: 42 (source://${sealed.meta.id}:2)`, citations: [{ path: `source://${sealed.meta.id}`, line: 2 }] },
			sources: sourceReader(session, runId, "worker-1"),
		});
		if (!evaluation.ok) throw new Error(evaluation.reason);
		const item = evaluation.report.results[0] as ResultEvidenceItem;
		expect(item.state).toBe("accepted");
		const row = storedRow(result, item);
		// The shown summary travels with the proof; the body never does.
		expect(row.proof?.item.citation).toMatchObject({ path: `source://${sealed.meta.id}`, line: 2, source: { kind: "web", where: '"https://docs.example.com/guide"', truncated: false } });
		const sources = sourceReader(session, runId);
		expect(await revalidateCheckpointProof({ row, result, root, sources })).toEqual({ ok: true });
		// Without the run's store there is nothing to re-check: the row reopens rather than trusting the record.
		expect((await revalidateCheckpointProof({ row, result, root })).ok).toBe(false);
		// A web origin needs a web seal under it: the same proof against another origin does not hold.
		const elsewhere: PlanLaneResult = { ...result, origin: "https://other.example/" };
		expect((await revalidateCheckpointProof({ row: { ...row, identity: resultContractIdentity(elsewhere), contract: elsewhere, proof: { item: { ...item, identity: resultContractIdentity(elsewhere) } } }, result: elsewhere, root, sources })).ok).toBe(false);
		await writeFile(sourceFile(session, runId, sealed.meta.id), "Guide\nvalue: 43\n");
		const changed = await revalidateCheckpointProof({ row, result, root, sources });
		expect(changed.ok).toBe(false);
		await rm(sourceFile(session, runId, sealed.meta.id).replace(/\.txt$/u, ".json"));
		const gone = await revalidateCheckpointProof({ row, result, root, sources });
		expect(gone.ok).toBe(false);
		if (!gone.ok) expect(gone.reason).toContain("지워졌습니다");
	});

	test("re-reads exactly the saved citation and reopens when that source changes", async () => {
		const result: PlanLaneResult = { id: "answer-1", kind: "answer", criterion: "report the value", path: "notes.md", contains: "42" };
		await write("notes.md", "value: 42\nother: 7\n");
		const item = await acceptedItem(result, { answer: { text: "the value is 42", line: 1 } });
		const row = storedRow(result, item);
		expect(row.proof?.item.citation).toMatchObject({ path: "notes.md", line: 1 });
		expect(await revalidateCheckpointProof({ row, result, root })).toEqual({ ok: true });

		await write("notes.md", "value: 43\nother: 7\n");
		const changed = await revalidateCheckpointProof({ row, result, root });
		expect(changed.ok).toBe(false);
		if (!changed.ok) expect(changed.reason).toContain("수용 당시와 다릅니다");
	});

	test("never searches for another citation with the same content", async () => {
		const result: PlanLaneResult = { id: "answer-1", kind: "answer", criterion: "report the value", path: "notes.md", contains: "42" };
		await write("notes.md", "value: 42\n");
		await write("other.md", "value: 42\n");
		const item = await acceptedItem(result, { answer: { text: "the value is 42", line: 1 } });
		const row = storedRow(result, item);
		// Same bytes, same digest, but a different source: the recorded anchor is the requirement's path.
		const forged = forgedRow(result, { item: { ...item, citation: { path: "other.md", line: 1, digest: sha256("value: 42\n") } } });
		const checked = await revalidateCheckpointProof({ row: forged, result, root });
		expect(checked.ok).toBe(false);
		if (!checked.ok) expect(checked.reason).toContain("요구 경로와 다릅니다");
		expect(await revalidateCheckpointProof({ row, result, root })).toEqual({ ok: true });
	});

	test("an escaping citation path is refused before any read", async () => {
		const result: PlanLaneResult = { id: "answer-1", kind: "answer", criterion: "report the value", path: "../escape.md", contains: "cited" };
		const item = forgedItem(result, { citation: { path: "../escape.md", line: 1, digest: sha256("cited source\n") } });
		const checked = await revalidateCheckpointProof({ row: forgedRow(result, { item }), result, root });
		expect(checked.ok).toBe(false);
		if (!checked.ok) expect(checked.reason).toContain("올바르지 않습니다");
	});

	test("a cited symlink is never read, even when its target has the saved digest", async () => {
		const target = await write("real.md", "cited source\n");
		await symlink(target, path.join(root, "link.md"));
		const result: PlanLaneResult = { id: "answer-1", kind: "answer", criterion: "report the value", path: "link.md", contains: "cited" };
		const identity = resultContractIdentity(result);
		const item: ResultEvidenceItem = {
			id: result.id,
			identity,
			kind: "answer",
			criterion: result.criterion,
			attemptId: ATTEMPT,
			state: "accepted",
			path: "link.md",
			digest: sha256("answer text"),
			contentVersion: sha256("content version"),
			citation: { path: "link.md", line: 1, digest: sha256("cited source\n") },
		};
		const checked = await revalidateCheckpointProof({ row: forgedRow(result, { item }), result, root });
		expect(checked.ok).toBe(false);
		if (!checked.ok) expect(checked.reason).toContain("symbolic-link");
	});
});

describe("retained artifact", () => {
	const artifactResult: PlanLaneResult = {
		id: "artifact-1",
		kind: "artifact",
		criterion: "the retained output carries the line",
		path: "out.txt",
		contains: "artifact content",
	};

	async function artifactFixture(): Promise<{ item: ResultEvidenceItem; source: ArtifactEvidenceSource; file: string }> {
		const file = await write(path.join("spawn", "out.txt"), "artifact content\n", artifacts);
		const source: ArtifactEvidenceSource = { attemptId: ATTEMPT, path: file, form: "file" };
		const item = await acceptedItem(artifactResult, { artifact: source });
		return { item, source, file };
	}

	test("imports only from this session's artifacts dir and reopens when the source changes", async () => {
		const { item, source } = await artifactFixture();
		const row = storedRow(artifactResult, item, source);
		expect(await revalidateCheckpointProof({ row, result: artifactResult, root, artifactsDir: artifacts, isolated: true })).toEqual({ ok: true });

		const otherDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "storm-import-empty-")));
		dirs.push(otherDir);
		const outside = await revalidateCheckpointProof({ row, result: artifactResult, root, artifactsDir: otherDir, isolated: true });
		expect(outside.ok).toBe(false);
		if (!outside.ok) expect(outside.reason).toContain("밖");
		expect((await revalidateCheckpointProof({ row, result: artifactResult, root, isolated: true })).ok).toBe(false);

		await writeFile(source.path, "artifact content changed\n");
		expect((await revalidateCheckpointProof({ row, result: artifactResult, root, artifactsDir: artifacts, isolated: true })).ok).toBe(false);

		await unlink(source.path);
		const gone = await revalidateCheckpointProof({ row, result: artifactResult, root, artifactsDir: artifacts, isolated: true });
		expect(gone.ok).toBe(false);
		if (!gone.ok) expect(gone.reason).toContain("찾을 수 없습니다");
	});

	test("a symlinked retained source is refused even inside the artifacts dir", async () => {
		const { item, file } = await artifactFixture();
		const link = path.join(path.dirname(file), "link.txt");
		await symlink(file, link);
		const source: ArtifactEvidenceSource = { attemptId: ATTEMPT, path: link, form: "file" };
		const row = storedRow(artifactResult, item, source);
		const checked = await revalidateCheckpointProof({ row, result: artifactResult, root, artifactsDir: artifacts, isolated: true });
		expect(checked.ok).toBe(false);
		if (!checked.ok) expect(checked.reason).toContain("심볼릭 링크");
	});

	test("an isolated artifact without a retained source is never imported", async () => {
		const { item } = await artifactFixture();
		const row = storedRow(artifactResult, item);
		const checked = await revalidateCheckpointProof({ row, result: artifactResult, root, artifactsDir: artifacts, isolated: true });
		expect(checked.ok).toBe(false);
		if (!checked.ok) expect(checked.reason).toContain("보존된 호스트 산출물 근거");
	});
});

describe("proof capture", () => {
	test("clones only bounded fields and never attaches a mixed lane's artifact to a change row", async () => {
		const result = changeResult("change-1", "src/app.ts");
		await write("src/app.ts", "base\n");
		const item = await acceptedItem(result, { change: "base\naccepted line\n" });
		const source: ArtifactEvidenceSource = { attemptId: ATTEMPT, path: path.join(artifacts, "unused.patch"), form: "patch" };
		const proof = captureCheckpointProof(
			{ ...item, reason: "raw model wording", checkDeferred: true, check: { name: "x", status: "passed", configHash: "h", tree: "t" } },
			source,
		);
		expect(proof?.artifact).toBeUndefined();
		expect(proof?.item.reason).toBeUndefined();
		expect(proof?.item.check).toBeUndefined();
		expect(proof?.item.checkDeferred).toBeUndefined();
		expect(captureCheckpointProof({ ...item, state: "unmet" })).toBeUndefined();
		expect(captureCheckpointProof({ ...item, identity: "not-a-digest" })).toBeUndefined();
		const withoutVersion = { ...item };
		delete withoutVersion.contentVersion;
		expect(captureCheckpointProof(withoutVersion)).toBeUndefined();
	});
});

describe("plan normalization", () => {
	const config: StormConfig = teamOf(
		{ explorer: "a/x", implementer: "a/i", reviewer: "a/r" },
		{ jobs: [{ name: "unit", argv: ["/bin/sh", "-c", "true"] }] },
	);
	function plan(over: Partial<RunPlan> = {}): RunPlan {
		return {
			lanes: [
				{
					name: "job",
					kind: "run",
					role: "quick",
					job: "unit",
					results: [{ id: "job-output", kind: "answer", criterion: "stdout shows the pass line", contains: "pass" }],
				},
				{
					name: "write",
					kind: "code",
					role: "implementer",
					progress: "half done",
					files: ["src/app.ts"],
					results: [{ id: "change-1", kind: "change", criterion: "the line is present", path: "src/app.ts", contains: "line" }],
				},
			],
			workers: { implementer: 3 },
			submittedAt: "2026-11-20T09:00:00.000Z",
			note: "the remaining decision",
			...over,
		};
	}

	test("a job lane's internal role is omitted, so the deterministic run lane parses again", () => {
		const normalized = normalizeCheckpointPlan(config, plan());
		expect(normalized).toBeDefined();
		if (normalized === undefined) return;
		expect(normalized.lanes.map(lane => lane.name)).toEqual(["job", "write"]);
		expect(normalized.lanes[0]).toMatchObject({ job: "unit", role: "quick" });
		expect(normalized.lanes[1]?.progress).toBeUndefined();
		// The run's live-worker allowance is re-derived, never imported from the old record.
		expect(normalized.workers).toEqual({ implementer: 1 });
		expect(normalized.note).toBe("the remaining decision");
		expect(normalized.submittedAt).toBe("2026-11-20T09:00:00.000Z");
	});

	test("the stored plan still has to pass the plan validator against the current team", () => {
		expect(normalizeCheckpointPlan(config, plan({ lanes: [{ name: "x", kind: "code", role: "implementer" }] }))).toBeUndefined();
		expect(
			normalizeCheckpointPlan(config, {
				...plan(),
				lanes: [
					{
						name: "x",
						kind: "code",
						role: "ghost",
						results: [{ id: "r", kind: "change", criterion: "c", path: "src/app.ts", contains: "x" }],
					},
				],
			}),
		).toBeUndefined();
		expect(normalizeCheckpointPlan({ ...config, disabledRoles: ["implementer"] }, plan())).toBeUndefined();
		expect(normalizeCheckpointPlan({ ...config, jobs: [] }, plan())).toBeUndefined();
		expect(normalizeCheckpointPlan(config, { lanes: "x" })).toBeUndefined();
		expect(
			normalizeCheckpointPlan(config, {
				...plan(),
				lanes: [
					{
						name: "w",
						kind: "code",
						role: "implementer",
						files: ["../escape"],
						results: [{ id: "r", kind: "change", criterion: "c", path: "a", contains: "x" }],
					},
				],
			}),
		).toBeUndefined();
	});
});

describe("tree observation rows and v1 records", () => {
	const TREE = "tree:run-20261201-101500-0aaaaaaaaaaaa";

	test("an attempt-less tree observation keeps its label and re-proves the current bytes", async () => {
		const result = changeResult("tree-change", "src/app.ts");
		await write("src/app.ts", "base\n");
		const observed = await acceptedItem(result, { change: "base\naccepted line\n" });
		const item: ResultEvidenceItem = { ...observed, attemptId: TREE };
		const row: RunResult = { ...storedRow(result, item), origin: "tree", observedAfter: { kind: "director-edit" } };
		expect(row.proof?.item.attemptId).toBe(TREE);
		expect(await revalidateCheckpointProof({ row, result, root })).toEqual({ ok: true });
		// The observation source is row metadata: importing the proof neither reads nor rewrites it.
		expect(row).toMatchObject({ origin: "tree", attemptId: TREE, observedAfter: { kind: "director-edit" } });

		await write("src/app.ts", "base changed again\n");
		const changed = await revalidateCheckpointProof({ row, result, root });
		expect(changed.ok).toBe(false);
		if (!changed.ok) expect(changed.reason).toContain("현재 트리에서 수용된 결과를 확인하지 못했습니다");

		await write("src/app.ts", "base\naccepted line\n");
		expect(await revalidateCheckpointProof({ row, result, root })).toEqual({ ok: true });
	});

	test("a reviewable tree observation still waits for a fresh review", async () => {
		const result: PlanLaneResult = { id: "tree-review", kind: "change", criterion: "show the new behaviour", path: "src/app.ts" };
		await write(result.path!, "base\n");
		const observed = await acceptedItem(result, { change: "base\nnew behaviour\n" }, "reviewable");
		const item: ResultEvidenceItem = { ...observed, attemptId: TREE };
		const row: RunResult = {
			...storedRow(result, item),
			state: "reviewable",
			origin: "tree",
			observedAfter: { kind: "round-check" },
		};
		expect((await revalidateCheckpointProof({ row, result, root })).ok).toBe(false);
		expect(await revalidateCheckpointProof({ row, result, root, forReview: true })).toEqual({ ok: true });
		await write(result.path!, "base\nsomething different\n");
		expect((await revalidateCheckpointProof({ row, result, root, forReview: true })).ok).toBe(false);
	});

	test("a v1 row without the new fields imports unchanged", async () => {
		const result = changeResult("v1-change", "src/app.ts");
		await write("src/app.ts", "base\n");
		const item = await acceptedItem(result, { change: "base\naccepted line\n" });
		const row = storedRow(result, item);
		// The stored v1 record in full, as an older version wrote it: no workModel, dispatches or observedAfter.
		const stored = JSON.stringify({
			schema: "storm.run/v1",
			runId: "run-20261120-090000-aaaa",
			configHash: "h",
			startedAt: "2026-11-20T09:00:00.000Z",
			status: "done",
			task: "task",
			costUsd: 0,
			costByModel: {},
			spawns: [],
			results: [row],
		});
		const record = JSON.parse(stored) as { workModel?: 2; results: RunResult[] };
		const before = JSON.stringify(record);
		expect(record.workModel).toBeUndefined();
		expect(record.results[0]?.observedAfter).toBeUndefined();
		expect(await revalidateCheckpointProof({ row: record.results[0]!, result, root })).toEqual({ ok: true });
		// Reading a v1 row imports its proof as it stands; nothing is rewritten or back-filled.
		expect(JSON.stringify(record)).toBe(before);
	});
});
