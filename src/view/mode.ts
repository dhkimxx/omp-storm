/**
 * What a live run draws under the editor, chosen with `/storm view` (or the hub's row) and kept for the whole omp
 * profile in `<agentDir>/storm/view.json`. Not consent and not part of the team: no approval covers it, and
 * `/storm reset` leaves it alone. A missing, damaged or unknown file is the default.
 */
import * as path from "node:path";
import { readJson, writeJsonAtomic } from "../fsutil.ts";

/** `lane`: the lane graph; `stage`: the graph with the animal stage beside it; `line`: the single status line. */
export type ViewMode = "lane" | "stage" | "line";

export const DEFAULT_VIEW_MODE: ViewMode = "lane";

const VIEW_SCHEMA = "storm.view/v1";

/** The choices in the order offered, each with what it draws. */
export const VIEW_MODES: ReadonlyArray<{ mode: ViewMode; label: string; description: string }> = [
	{ mode: "lane", label: "레인 뷰", description: "감독 줄기와 레인별 그래프(기본)" },
	{ mode: "stage", label: "레인 뷰 + 동물", description: "넓은 터미널에서는 왼쪽 무대에 동물이 지금 일하는 모양을 연기합니다" },
	{ mode: "line", label: "한 줄 현황", description: "레인 뷰 없이 한 줄만" },
];

export function viewModeLabel(mode: ViewMode): string {
	return VIEW_MODES.find(choice => choice.mode === mode)?.label ?? mode;
}

function isViewMode(value: unknown): value is ViewMode {
	return VIEW_MODES.some(choice => choice.mode === value);
}

export function viewModePath(agentDir: string): string {
	if (typeof agentDir !== "string" || !path.isAbsolute(agentDir)) throw new Error("에이전트 디렉터리는 절대 경로여야 합니다");
	return path.join(agentDir, "storm", "view.json");
}

/** The profile's saved choice; the default when there is none or it cannot be read. */
export async function readViewMode(agentDir: string): Promise<ViewMode> {
	const value = await readJson(viewModePath(agentDir)).catch(() => undefined);
	if (typeof value !== "object" || value === null) return DEFAULT_VIEW_MODE;
	const record = value as { schema?: unknown; mode?: unknown };
	return record.schema === VIEW_SCHEMA && isViewMode(record.mode) ? record.mode : DEFAULT_VIEW_MODE;
}

/** Saves the profile's choice, replacing the file whole. */
export async function writeViewMode(agentDir: string, mode: ViewMode, now: Date = new Date()): Promise<void> {
	await writeJsonAtomic(viewModePath(agentDir), { schema: VIEW_SCHEMA, mode, at: now.toISOString() });
}
