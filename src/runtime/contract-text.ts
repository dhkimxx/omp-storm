/**
 * The result contract a worker reads in its assignment: what Storm will judge it on, and how.
 *
 * Storm judges a worker by its lane's declared `results` (`result-evidence.ts`), but the assignment text never said
 * what those are, so workers reported in forms Storm then could not accept. This module renders one lane's contract as
 * one block of text for one task item. It is pure: it reads nothing, decides nothing about placement, and the
 * evaluator does not read the block back, so nothing here can change a verdict.
 *
 * Three rules shape every line:
 * - Least disclosure. No absolute host path is ever inserted. The literal an `answer` result must find in its cited
 *   source (`contains`) is never shown: a worker that sees it can copy the value and cite any line that holds it. The
 *   `contains` of a `change` or `artifact` is what the worker must produce, so it is shown, cut and labelled.
 * - Every inserted field is escaped, so a criterion that holds a newline, a control character or a fake `[storm:`
 *   header cannot imitate a header or an instruction. Fields are quoted with JSON rules plus the characters JSON leaves
 *   as they are, and the one header of the block is the only place `[storm:` appears raw.
 * - The acceptance rules say what `result-evidence.ts` really does, no more. Which results the machine can accept and
 *   which only a reviewer can decide is one function (`resultJudge`) that the tests run against the real evaluator on
 *   fixtures, so a line cannot drift from what the evaluator does.
 */
import { createHash } from "node:crypto";
import type { PlanLane, PlanLaneResult } from "../types.ts";

/** The one header of a block. A caller that looks for a delivered block looks for this word. */
export const CONTRACT_TAG = "[storm:계약]";
/** A citation the real parser (`answerCitations`) reads; a test pins that, so the hint cannot drift from the parser. */
export const CITATION_EXAMPLE = "src/a.ts:42";
/** The alias forms the same parser reads; exported so the test and the block cannot disagree. */
export const CITATION_ALIAS_FORMS = "path#L12, path#L12-L20, [텍스트](path#L12)";
/** The most UTF-8 bytes one block may hold. */
export const CONTRACT_MAX_BYTES = 2_400;
/** How much of a `contains` a worker sees; the judgement always uses the whole string. */
export const CONTAINS_SHOWN_CHARS = 120;
/** How much of a criterion a worker sees. The director wrote it for the plan; the block repeats it, never extends it. */
export const CRITERION_SHOWN_CHARS = 120;

/**
 * What one block may show of each field. A block that cannot fit even its first result with these is rendered again
 * with the compact set, so a worker is never handed a contract with no result in it unless nothing can fit.
 */
interface Caps {
	criterionChars: number;
	criterionBytes: number;
	containsChars: number;
	containsBytes: number;
	/** A path longer than this is not printed (a cut path would name a different file). */
	pathBytes: number;
	nameChars: number;
	scopeBytes: number;
}
const FULL_CAPS: Caps = { criterionChars: CRITERION_SHOWN_CHARS, criterionBytes: 400, containsChars: CONTAINS_SHOWN_CHARS, containsBytes: 400, pathBytes: 200, nameChars: 48, scopeBytes: 260 };
const COMPACT_CAPS: Caps = { criterionChars: 40, criterionBytes: 140, containsChars: 40, containsBytes: 140, pathBytes: 120, nameChars: 32, scopeBytes: 0 };

/** The opening sentence: the verdict is by the declared results, not by what the worker says. */
export const CONTRACT_HEADER = "Storm이 아래 결과로 완료를 판정합니다. 보고 문장은 근거가 아닙니다.";
/** §7.3: the last line of every block; what the worker's report must lead with, and what a declaration alone is worth. */
export const CONTRACT_REPORT_NOTE = "보고: 마칠 때 바꾼 파일(path:줄), 실행한 확인 명령과 종료 코드, 못 한 부분(막힌 이유)을 첫머리에 적으세요. 완료 선언만으로는 수용되지 않으며 Storm이 파일·검사·독립 리뷰로 판정합니다.";
/** Shown instead of the expected literal of an `answer` result. */
export const ANSWER_CONTAINS_NOTE = "근거 줄의 내용은 Storm이 직접 확인합니다.";
/** The scope line of an isolated item: the paths are relative to its own checkout. */
export const ISOLATED_SCOPE = "격리 체크아웃 안의 같은 상대 경로";
/**
 * Row 9/§5: what a checkout really is. Plan reply, worker contract, status and closeout all carry this sentence or
 * quote it; a checkout is a placement, not a filesystem boundary.
 */
export const CHECKOUT_PLACEMENT_NOTE = "분리 체크아웃은 작업을 두는 위치일 뿐 파일시스템 차단벽이 아닙니다. 셸은 체크아웃 밖 경로도 건드릴 수 있습니다.";
/** The same fact in one clause, for the worker contract's byte bound. */
export const CHECKOUT_PLACEMENT_SHORT = "체크아웃은 작업 위치일 뿐 차단벽이 아닙니다";
/** Row 7: the checkout is a point-in-time copy, including the user's uncommitted bytes; there is no clean common base. */
export const CHECKOUT_SNAPSHOT_NOTE = "체크아웃은 만들어진 시점의 사본이며 사용자의 미커밋 변경도 들어갑니다. 깨끗한 공통 기준이라는 보장은 없습니다.";
/** Row 11: Storm never claims a checkout cleanup it did not observe; the host owns it. */
export const CHECKOUT_CLEANUP_NOTE = "체크아웃 정리는 호스트가 맡으며 Storm은 지워졌는지 확인하지 못합니다.";
/**
 * Row 1/§5: an accepted retained artifact is judged on its own retained bytes, which are not the parent work tree. The
 * sentence says only that: it neither proves those bytes are absent from the parent nor that the parent is unchanged.
 * Every retained surface carries this sentence or the retained word (`view/results.ts`).
 */
export const RETAINED_SOURCE_NOTE = "판정 근거는 부모 작업 트리가 아니라 보존 산출물입니다. 부모에 그 바이트가 없다는 뜻도, 부모 트리가 그대로라는 뜻도 아닙니다.";
/** §5: a placement outside a plan has no recorded isolation fact on this host, so its work location is not established. */
export const PLANLESS_PLACEMENT_NOTE = "보조 워커의 작업 위치는 기록에 없을 수 있으니 호스트 기록에서 확인하세요.";
/**
 * §3.1/§7.2: A task item's `name` is the only channel that binds a worker to declared results: exactly a lane name
 * (the whole lane) or a result id (that one result). Any other name, or none, is an activity that changes no row.
 * Work on a placed worker continues with `write agent://<id>`, not a new spawn.
 */
export const LANE_ADDRESS_HINT = "결과를 만들거나 고치는 task는 name에 레인 이름(또는 개별 결과 id)을 그대로 적으세요(미지정·다른 이름은 판정과 무관한 보조 활동으로 기록됨). 스폰한 뒤 보완·후속 지시는 새 스폰 대신 write agent://<레인 이름>(또는 agent://<결과 id>, 실제 핸들은 결과의 agent와 storm status에 표시)으로 이어 가세요.";
/**
 * Fault 7: the per-role worker count beside a plan is a plan fact, not a limit. The host's `task.maxConcurrency` and the
 * write order decide how many run at once. Every surface that shows the number carries this note.
 */
export const PLAN_WORKER_COUNT_NOTE = "동시 실행 상한 아님";
/** Lane names a plan reply lists in one line; the rest are counted and named in `storm status` (bounded reply). */
export const PLAN_LANE_NAMES_SHOWN = 6;

/** What a result's per-result line says about who decides it once its conditions are met. */
export const JUDGE_TEXT = {
	machine: "조건을 충족하면 Storm이 기계로 인정합니다",
	reviewer: "조건을 충족해도 리뷰어가 판정합니다",
	never: "경로가 없어 Storm이 인정하지 못합니다",
	unavailable: "격리 change는 부모 통합 기록 전에는 수용되지 않습니다",
} as const;

const CHANGE_RULE =
	"change: 작업 시작 때 잡은 기준선과 비교해 대상 파일의 내용이 실제로 바뀌어야 합니다. 대상은 path가 있으면 그 파일, 없으면 레인의 파일 범위입니다. 요구 문자열이 있으면 바뀐 파일 안에 공백까지 그대로 있어야 합니다.";
/**
 * A target change is never judged by the isolated attempt alone. The work stays a candidate; only an explicit live
 * selection and a receipt can re-open judgment on the parent bytes. The advice names the real route for target work (a
 * shared lane), so only work the user chose to keep outside the target is declared as an artifact.
 */
export const ISOLATED_CHANGE_RULE =
	"격리 실행의 change는 이 시도만으로 수용되지 않습니다. 작업은 후보로 남고, 디렉터가 이 실행의 live 요청에서 정확한 후보 ID를 선택해 부모에 통합한 뒤에만 다시 판정됩니다. 자동 적용은 없습니다. 대상 트리에 바로 반영할 작업이면 공유 레인으로 계획하고, 반영하지 않고 보존할 작업만 artifact로 선언하세요.";
/**
 * The one plan-level sentence that teaches explicit selection: an isolated candidate is not written until the director
 * names its exact ID under the live ask. Shared by the plan reply, the plan view and the correction copy.
 */
export const INTEGRATION_SELECTION_NOTE = "격리 후보는 디렉터가 live 요청에서 정확한 후보 ID를 선택해야 부모 작업 트리에 반영됩니다. 자동 반영은 없습니다.";
/** The retained artifact's judged source is outside the parent tree; the note says what that does not prove. */
export const ISOLATED_ARTIFACT_RULE = `artifact: 이 시도에 결속된 보존 산출물 안에서 path를 읽습니다. ${RETAINED_SOURCE_NOTE} 요구 문자열은 그 파일 내용에, 패치라면 추가된 줄에 있어야 합니다.`;
const ARTIFACT_SHARED_RULE =
	"artifact: 공유 작업 트리에서는 change와 같게 기준선과 비교해 판정하며 path가 있어야 합니다. path가 없으면 인정되지 않습니다.";
const ANSWER_RULE = `answer: 답에 근거 위치를 path:line 형식으로 적으세요(예: ${CITATION_EXAMPLE}). Storm이 인용한 줄을 다시 읽고, 답 전체가 그 줄과 같거나 답이 값 하나(숫자, true/false, null, 따옴표 문자열, 키: 값)이고 그 줄의 값과 같을 때만 기계로 인정합니다. 서술형 답이나 기계로 확인하지 못하는 답은 리뷰어가 판정합니다. ${CITATION_ALIAS_FORMS} 형식도 같은 위치로 읽고, 범위는 첫 줄을 기준으로 읽습니다. Storm이 봉인했다고 알린 출처(git 조회, 웹 읽기, 검색, 명령 출력)는 source://id:줄 로 인용합니다. git은 파일처럼, 웹은 결과에 origin이 있고 그 주소 아래일 때만 기계로 인정하고, 검색과 명령 출력은 리뷰어가 판정합니다. 읽을 수 없는 위치만 인용하면 인정되지 않고, 결과에 path가 있으면 그 경로를, origin이 있으면 그 주소 아래 웹 출처를 인용해야 합니다. 요구 내용이 있는 결과는 인용한 줄에 그 내용이 있어야 하며, 답의 숫자·true/false 값이 어긋나면 인정되지 않습니다.`;
const CHECK_RULE =
	"검사: 이름이 붙은 승인된 검사를 Storm이 직접 실행해 통과해야 합니다. 통과하지 못했거나 아직 실행되지 못했으면 인정되지 않습니다.";

/** Who decides a result once its stated conditions are met; `cited` is an answer, which depends on the answer's form. */
export type ResultJudge = "machine" | "reviewer" | "never" | "cited" | "unavailable";

/**
 * What `evaluateSettledResults` does with a result whose stated conditions are all met, derived from
 * `evaluateChange` (a shared change or artifact), `evaluateArtifact` (a retained artifact) and `evaluateAnswer`. The
 * test sweeps every combination against the real evaluator, so this function and the evaluator cannot disagree.
 *
 * - a change with no `path` in a lane with no `files`: never accepted (`evaluateChange` has no baseline to compare).
 * - change, and a shared artifact: with neither `contains` nor `check` the change is only observed and a reviewer
 *   decides (`reviewable`); with either, meeting it is `accepted`. A shared artifact without `path` is always unmet.
 * - an isolated artifact: only `contains` is a machine condition; a `check` is an additional condition that must
 *   pass but never accepts by itself. Without `path` the retained artifact is only observed (a reviewer decides), and a
 *   `contains` has no path to be read at, so it is never met.
 */
export function resultJudge(result: Pick<PlanLaneResult, "kind" | "path" | "contains" | "check">, options: { isolated: boolean; laneHasFiles: boolean }): ResultJudge {
	if (result.kind === "answer") return "cited";
	// Row 2: an isolated change has no accepted outcome from its own attempt, whatever its path, literal or check says.
	// Integration can re-open judgment on the parent bytes only from a durable receipt under the live ask (C).
	if (result.kind === "change" && options.isolated) return "unavailable";
	// A change with no path is judged on the lane's files; with none of those either there is nothing to compare to a baseline.
	if (result.kind === "change" && result.path === undefined && !options.laneHasFiles) return "never";
	if (result.kind === "artifact" && options.isolated) {
		if (result.path === undefined) return result.contains === undefined ? "reviewer" : "never";
		return result.contains === undefined ? "reviewer" : "machine";
	}
	if (result.kind === "artifact" && result.path === undefined) return "never";
	return result.contains !== undefined || result.check !== undefined ? "machine" : "reviewer";
}

/** The characters JSON.stringify leaves as they are but that can hide or fake structure in a line of text. */
const INVISIBLE_RANGES: ReadonlyArray<readonly [number, number]> = [[0x7f, 0x9f], [0xad, 0xad], [0x61c, 0x61c], [0x180e, 0x180e], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff], [0xfff9, 0xfffb]];
/** Every opening/closing bracket and initial/final quote punctuation mark, which a reader may take for a header's edge. */
const BRACKET_PUNCTUATION = /[\p{Ps}\p{Pe}\p{Pi}\p{Pf}]/u;

/** A code point as JSON's `\uXXXX` escape(s); a non-BMP point becomes its surrogate pair, never a JS-only `\u{...}`. */
function unicodeEscape(code: number): string {
	if (code <= 0xffff) return `\\u${code.toString(16).padStart(4, "0")}`;
	const rest = code - 0x10000;
	return `${unicodeEscape(0xd800 + (rest >> 10))}${unicodeEscape(0xdc00 + (rest & 0x3ff))}`;
}

/**
 * Multi-line text with every character that can hide or fake structure written as its `\uXXXX` escape: the invisible and
 * bidirectional ranges above and the C0 controls other than tab, line feed and carriage return. Lines stay lines, so a
 * reader still sees the text's own layout; nothing else changes.
 */
export function escapeInvisible(text: string): string {
	return Array.from(text, char => {
		const code = char.codePointAt(0) ?? 0;
		const control = code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d;
		return control || INVISIBLE_RANGES.some(([from, to]) => code >= from && code <= to) ? unicodeEscape(code) : char;
	}).join("");
}

/** One field as a JSON string literal that cannot carry a newline, a control character or a raw bracket header in any bracket or width form. */
export function quote(value: string): string {
	return Array.from(JSON.stringify(value), char => {
		const code = char.codePointAt(0) ?? 0;
		return INVISIBLE_RANGES.some(([from, to]) => code >= from && code <= to) || BRACKET_PUNCTUATION.test(char) ? unicodeEscape(code) : char;
	}).join("");
}

const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");

/** A quoted field cut on whole characters to a character and a byte bound; `cut` says whether anything was dropped. */
function shown(value: string, maxChars: number, maxBytes: number): { text: string; cut: boolean } {
	const points = Array.from(value);
	const original = points.length;
	if (points.length > maxChars) points.length = maxChars;
	let text = quote(points.join(""));
	while (points.length > 0 && byteLength(text) > maxBytes) {
		points.pop();
		text = quote(points.join(""));
	}
	return { text, cut: points.length < original };
}

/** A workspace-relative path Storm may print: never absolute, never leaving the tree, no control characters. */
function relativePath(value: unknown): string | undefined {
	if (typeof value !== "string" || value === "" || value.trim() !== value) return undefined;
	if (/[\u0000-\u001f\u007f-\u009f]/u.test(value)) return undefined;
	if (value.startsWith("/") || value.startsWith("~") || value.startsWith("\\") || /^[A-Za-z]:/u.test(value) || value.includes("\\")) return undefined;
	if (value.split("/").some(segment => segment === ".." || segment === "")) return undefined;
	return value;
}

/** A path as a quoted value, or a fixed phrase when it is too long to show whole: a cut path would name another file. */
function pathValue(path: string, caps: Caps): string {
	const text = quote(path);
	return byteLength(text) <= caps.pathBytes ? text : "(너무 길어 생략)";
}

/** The lane's file scope as quoted workspace-relative paths, cut to a byte bound; unsafe entries are never printed. */
function scopeText(files: readonly string[] | undefined, caps: Caps): string | undefined {
	const safe = [...new Set((files ?? []).flatMap(file => relativePath(file) ?? []))].filter(file => byteLength(quote(file)) <= caps.pathBytes);
	if (safe.length === 0 || caps.scopeBytes <= 0) return undefined;
	const parts: string[] = [];
	let bytes = 0;
	for (const file of safe) {
		const part = quote(file);
		if (parts.length > 0 && bytes + byteLength(part) + 2 > caps.scopeBytes) break;
		parts.push(part);
		bytes += byteLength(part) + 2;
	}
	const rest = safe.length - parts.length;
	return `${parts.join(", ")}${rest > 0 ? ` (외 ${rest}개)` : ""}`;
}

/** The lines of one declared result. Always whole lines, so a cut never splits one. */
function resultLines(result: PlanLaneResult, options: LaneContractOptions, caps: Caps, laneHasFiles: boolean): string[] {
	const path = relativePath(result.path);
	const judge = resultJudge(result, { isolated: options.isolated, laneHasFiles });
	const head = [`- id: ${quote(result.id)}`, `종류: ${result.kind}`];
	if (path !== undefined) head.push(`경로: ${pathValue(path, caps)}`);
	if (result.origin !== undefined) head.push(`출처 주소: ${shown(result.origin, 256, caps.pathBytes).text}`);
	if (result.check !== undefined) head.push(`검사: ${shown(result.check, caps.nameChars, 160).text}`);
	if (judge !== "cited") head.push(`판정: ${JUDGE_TEXT[judge]}`);
	const lines = [head.join(", ")];
	const criterion = shown(result.criterion, caps.criterionChars, caps.criterionBytes);
	lines.push(`  기준: ${criterion.text}${criterion.cut ? ` (앞 ${caps.criterionChars}자 표시)` : ""}`);
	if (result.contains !== undefined) {
		if (result.kind === "answer") {
			lines.push(`  ${ANSWER_CONTAINS_NOTE}`);
		} else {
			const contains = shown(result.contains, caps.containsChars, caps.containsBytes);
			lines.push(`  요구 문자열${contains.cut ? `(앞 ${caps.containsChars}자 표시, 판정은 전체 문자열)` : ""}: ${contains.text}`);
		}
	}
	return lines;
}

/** The acceptance rules for exactly the kinds (and the check) among the shown results. */
function ruleLines(results: readonly PlanLaneResult[], options: { isolated: boolean }): string[] {
	const kinds = new Set(results.map(result => result.kind));
	const lines: string[] = [];
	if (kinds.has("change")) {
		lines.push(CHANGE_RULE);
		if (options.isolated) lines.push(ISOLATED_CHANGE_RULE);
	}
	if (kinds.has("artifact")) lines.push(options.isolated ? ISOLATED_ARTIFACT_RULE : ARTIFACT_SHARED_RULE);
	if (kinds.has("answer")) lines.push(ANSWER_RULE);
	if (results.some(result => result.check !== undefined)) lines.push(CHECK_RULE);
	return lines;
}

export interface LaneContractOptions {
	/** Whether this task item runs in its own checkout. Per item (from placement), never a global flag. */
	isolated: boolean;
	/**
	 * The results this attempt was bound to (a task item that named result ids). Absent means every result the lane
	 * declares; present means exactly those ids, in lane order. An id the lane does not declare renders nothing.
	 */
	targetResults?: readonly string[];
}

/**
 * The block for one lane and one task item, or undefined when no result is bound to it (nothing is judged by them).
 * At most `CONTRACT_MAX_BYTES` UTF-8 bytes, cut after a whole result; a cut block ends with a line that says how many
 * results it shows, and every block ends with the completion report rule.
 */
export function laneContractText(lane: PlanLane, options: LaneContractOptions): string | undefined {
	const named = options.targetResults === undefined ? undefined : new Set(options.targetResults);
	const results = (lane.results ?? []).filter(result => named === undefined || named.has(result.id));
	if (results.length === 0) return undefined;
	const full = render(lane, results, options, FULL_CAPS);
	if (full.shownCount > 0) return full.text;
	// Not even one result fits with the usual caps: a contract without a result is no contract, so show less of each field.
	const compact = render(lane, results, options, COMPACT_CAPS);
	return compact.shownCount > 0 ? compact.text : full.text;
}

/** One rendering with one set of caps: the most results, counted from the first, that fit the bound. */
function render(lane: PlanLane, results: readonly PlanLaneResult[], options: LaneContractOptions, caps: Caps): { text: string; shownCount: number } {
	const head = [`${CONTRACT_TAG} ${CONTRACT_HEADER}`, `레인: ${shown(lane.name, caps.nameChars, 160).text}, 종류: ${shown(lane.kind, caps.nameChars, 160).text}`];
	const scope = scopeText(lane.files, caps);
	if (scope !== undefined) head.push(`쓰기 범위: ${options.isolated ? `${ISOLATED_SCOPE} ` : ""}${scope}`);
	else if (options.isolated) head.push(`쓰기 범위: ${ISOLATED_SCOPE}`);
	// Row 9 and §5: the worker is told what its checkout is and is not, in every isolated contract.
	if (options.isolated) head.push(`배치: ${CHECKOUT_PLACEMENT_SHORT}. 시점: 만들어진 시점의 사본이고 사용자 미커밋 변경도 포함합니다.`);
	const units = results.map(result => resultLines(result, options, caps, (lane.files ?? []).length > 0));
	let text = "";
	for (let shownCount = results.length; shownCount >= 0; shownCount--) {
		const lines = [...head, ...ruleLines(results.slice(0, shownCount), options), ...units.slice(0, shownCount).flat()];
		if (shownCount < results.length) lines.push(`…(결과 ${results.length}개 중 ${shownCount}개 표시)`);
		text = lines.join("\n");
		if (byteLength(text) <= CONTRACT_MAX_BYTES) {
			// The report rule is the last line only when it costs no result or scope: results come first.
			const withNote = `${text}\n${CONTRACT_REPORT_NOTE}`;
			return { text: byteLength(withNote) <= CONTRACT_MAX_BYTES ? withNote : text, shownCount };
		}
	}
	return { text, shownCount: 0 };
}

/** A stable digest of a block, so a caller can tell whether a worker already has the current one. */
export function contractDigest(text: string): string {
	return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

/** The block and its digest, or undefined for a lane with no declared results. */
export function laneContract(lane: PlanLane, options: LaneContractOptions): { text: string; digest: string } | undefined {
	const text = laneContractText(lane, options);
	return text === undefined ? undefined : { text, digest: contractDigest(text) };
}
