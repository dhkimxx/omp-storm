/**
 * The checks of a plan that need the target tree. `validatePlan` reads no disk; this runs at submission, where the tree
 * is known, so a plan whose change can never be judged is refused while the director can still fix it.
 */
import { lstat } from "node:fs/promises";
import * as path from "node:path";
import type { RunPlan } from "../types.ts";

/**
 * A change is judged file by file on exactly the paths it names: its own `path`, or each of the lane's `files` when it
 * has none. A directory or a symbolic link there is never a regular file, so the change would stay unmet however the
 * work went, on a shared lane or an isolated one (whose write receipt names files, never their directory). A path that
 * does not exist yet is a file to create and passes.
 */
export async function planTargetProblems(root: string, plan: RunPlan): Promise<string[]> {
	const problems: string[] = [];
	const kindOf = async (relative: string): Promise<"directory" | "symlink" | undefined> => {
		const info = await lstat(path.join(root, ...relative.split("/"))).catch(() => undefined);
		if (info === undefined) return undefined;
		if (info.isSymbolicLink()) return "symlink";
		return info.isDirectory() ? "directory" : undefined;
	};
	for (const [laneIndex, lane] of plan.lanes.entries()) {
		const at = `plan.lanes[${laneIndex}]`;
		const changes = (lane.results ?? []).map((result, index) => ({ result, index })).filter(({ result }) => result.kind === "change");
		for (const { result, index } of changes) {
			if (result.path === undefined) continue;
			const kind = await kindOf(result.path);
			if (kind === "directory") problems.push(`${at}.results[${index}].path: 디렉터리입니다('${result.path}'). 변경은 파일 단위로 판정하니 바뀔 파일의 경로를 적으세요`);
			else if (kind === "symlink") problems.push(`${at}.results[${index}].path: 심볼릭 링크입니다('${result.path}'). 변경을 판정할 수 없으니 링크가 가리키는 실제 파일 경로를 적으세요`);
		}
		if (!changes.some(({ result }) => result.path === undefined)) continue;
		for (const [index, file] of (lane.files ?? []).entries()) {
			const kind = await kindOf(file);
			if (kind === "directory") {
				problems.push(`${at}.files[${index}]: 디렉터리입니다('${file}'). 경로 없는 변경 결과는 files의 파일마다 내용이 바뀌었는지로 판정하므로 디렉터리로는 충족될 수 없습니다. 바꿀 파일을 하나씩 적거나 결과에 path를 지정하세요`);
			} else if (kind === "symlink") {
				problems.push(`${at}.files[${index}]: 심볼릭 링크입니다('${file}'). 경로 없는 변경 결과를 판정할 수 없으니 링크가 가리키는 실제 파일 경로를 적으세요`);
			}
		}
	}
	return problems;
}
