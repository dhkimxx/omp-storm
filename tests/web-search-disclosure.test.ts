import { afterEach, describe, expect, test } from "bun:test";
import { configHash } from "../src/config/canonical.ts";
import { webSearchRoute } from "../src/discovery/settings.ts";
import { type PreflightInput, preflightReport, webSearchItem } from "../src/report/preflight.ts";
import { preflightApprovalText, preflightWebSearch } from "../src/report/preflight-text.ts";
import { renderApproval } from "../src/proposals/present.ts";
import { getLedgerRun, noteWebSearch, resetLedger, spendNote, startLedgerRun, WEB_SEARCH_LABELS_MAX, webSearchLabel } from "../src/runtime/ledger.ts";
import type { ConfigLoad, SpawnState, StormConfig } from "../src/types.ts";
import { webSearchLine } from "../src/view/render.ts";
import { approvalRecord, teamOf } from "./fixtures.ts";

afterEach(resetLedger);

const approved = (config: StormConfig): SpawnState => {
	const hash = configHash(config);
	const load: Extract<ConfigLoad, { status: "ok" }> = { status: "ok", path: "/s/config.json", config, hash, warnings: [] };
	return { config: load, approval: approvalRecord(hash), shadows: [] };
};
const input = (over: Partial<PreflightInput> = {}): PreflightInput => ({
	state: approved(teamOf({ implementer: "a/i" })),
	isolation: { enabled: true, apply: false },
	integration: false,
	...over,
});

describe("where web_search goes, before the run", () => {
	test("the route is read from the live settings, and an unreadable one is said, never guessed", () => {
		const settings = { getModelRole: (role: string) => (role === "web" ? " openrouter/sonar " : undefined) };
		expect(webSearchRoute(settings as never)).toMatchObject({ read: true, role: "openrouter/sonar" });
		expect(webSearchRoute({ getModelRole: () => "" } as never)).toEqual({ read: true });
		expect(webSearchRoute(undefined)).toEqual({ read: false });
		const broken = {
			getModelRole: () => {
				throw new Error("gone");
			},
		};
		expect(webSearchRoute(broken as never)).toEqual({ read: false });
		expect(webSearchRoute({} as never)).toEqual({ read: false });
	});

	test("the notice names the role or the default order, says the team approval does not cover it, and never blocks", () => {
		expect(webSearchItem({ read: true, role: "openrouter/sonar" })).toEqual({
			key: "web-search",
			status: "notice",
			label: "웹 검색",
			detail: "omp web 역할(openrouter/sonar) · 팀 승인 밖, 비용은 합계에 셈",
		});
		expect(webSearchItem({ read: true }).detail).toBe("omp web 역할(기본 순서) · 팀 승인 밖, 비용은 합계에 셈");
		expect(webSearchItem({ read: false }).detail).toContain("읽지 못함");
		expect(webSearchItem({ read: true, enabled: false }).detail).toContain("web_search.enabled=false");
		expect(webSearchItem({ read: false, enabled: false }).detail).toContain("web_search.enabled=false");
		const long = webSearchItem({ read: true, role: `p/${"m".repeat(200)}\u0007` }).detail!;
		expect(long).toContain("…");
		expect(long).not.toContain("\u0007");
	});

	test("the approval card shows the web line after the start check, and folds it into the defaults line on a compact first card", () => {
		const report = preflightReport(input({ webSearch: { read: true, role: "openrouter/sonar" } }));
		expect(report.items.find(item => item.key === "web-search")?.status).toBe("notice");
		expect(report.blocked).toBe(0);
		const detail = preflightWebSearch(report)!;
		expect(detail).toBe("omp web 역할(openrouter/sonar) · 팀 승인 밖, 비용은 합계에 셈");
		expect(preflightWebSearch(preflightReport(input()))).toBeUndefined();
		const team = teamOf({ implementer: "a/i" });
		const change = renderApproval(undefined, teamOf({ implementer: "a/x" }), team, { preflight: preflightApprovalText(report), webSearch: detail });
		const lines = change.split("\n");
		const check = lines.findIndex(line => line.startsWith("### 시작 전 점검"));
		expect(lines[check + 1]).toBe(`- 웹 검색: ${detail}`);
		expect(lines.filter(line => line.includes("웹 검색"))).toHaveLength(1);
		const first = renderApproval(undefined, undefined, team, { preflight: preflightApprovalText(report), webSearch: detail, compact: true });
		expect(first).not.toContain("- 웹 검색:");
		expect(first.split("\n").find(line => line.startsWith("- 그 밖의 설정(기본값)"))).toContain(`웹 검색 ${detail}`);
	});
});

describe("where web_search went, during and after the run", () => {
	const start = () =>
		startLedgerRun({ runId: "run-w", sessionId: "native-w", sessionDir: "/sessions/w", repoId: "repo", root: "/repo" });

	test("a result is labelled by the provider and model it names; a missing or empty provider is 'unknown'", () => {
		expect(webSearchLabel({ response: { provider: "anthropic", model: "claude-x" } })).toBe("anthropic/claude-x");
		expect(webSearchLabel({ response: { provider: "exa" } })).toBe("exa");
		expect(webSearchLabel({ response: { provider: "a b\n<c>", model: "m\u0000" } })).toBe("abc/m");
		for (const details of [undefined, null, "x", {}, { response: {} }, { response: { provider: "" } }, { response: { provider: "none" } }, { response: { provider: 7 } }]) {
			expect(webSearchLabel(details)).toBe("unknown");
		}
	});

	test("counts are per run, bounded in distinct labels, and reach the run's spend note", () => {
		start();
		expect(spendNote(getLedgerRun("run-w"))).toBeUndefined();
		noteWebSearch("run-w", "anthropic/claude-x");
		noteWebSearch("run-w", "anthropic/claude-x");
		noteWebSearch("no-such-run", "anthropic/claude-x");
		expect(spendNote(getLedgerRun("run-w"))).toEqual({ webSearches: { "anthropic/claude-x": 2 } });
		for (let i = 0; i < WEB_SEARCH_LABELS_MAX + 3; i++) noteWebSearch("run-w", `p${i}`);
		const counts = getLedgerRun("run-w")!.webSearches!;
		expect(Object.keys(counts)).toHaveLength(WEB_SEARCH_LABELS_MAX + 1);
		expect(counts.other).toBe(4);
		// A label already counted keeps counting under its own name.
		noteWebSearch("run-w", "anthropic/claude-x");
		expect(counts["anthropic/claude-x"]).toBe(3);
	});

	test("the status line lists the most used first, names unknown and other in words, and says whose setting it is", () => {
		expect(webSearchLine(undefined)).toBeUndefined();
		expect(webSearchLine({ webSearches: {} })).toBeUndefined();
		expect(webSearchLine({ webSearches: { "exa": 1, "anthropic/claude-x": 3, unknown: 2 } })).toBe(
			"웹 검색: anthropic/claude-x 3회, 제공자 미확인 2회, exa 1회 (omp web 역할, 팀 승인 밖)",
		);
		expect(webSearchLine({ webSearches: { a: 5, b: 4, c: 3, d: 2, e: 1, other: 1 } })).toBe("웹 검색: a 5회, b 4회, c 3회, d 2회 외 2개 (omp web 역할, 팀 승인 밖)");
	});
});
