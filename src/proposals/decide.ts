/**
 * The one path from a proposed config to a saved, approved one, shared by the /storm flows and the storm tool:
 * gate, validate, show, and write only on the exact approval label and only if nothing moved underneath.
 */
import { type CarryApproval, carryApproval } from "../approval/carry.ts";
import { configHash } from "../config/canonical.ts";
import { validateConfig } from "../config/schema.ts";
import { isApproved, type ProjectState } from "../state.ts";
import type { ApprovalScope, InfoLine, Proposal, ShadowInfo, StormConfig, UiPort } from "../types.ts";
import { APPROVAL_CHECK, shadowBlock } from "../policy/spawn.ts";
import { presentProposal } from "./present.ts";

export interface DecideHost {
	ui: UiPort;
	/** Project state read fresh (no cache). */
	loadState(): Promise<ProjectState>;
	/** Writes the approval first, then the config; returns the new config hash. */
	approveAndSave(state: ProjectState, config: StormConfig, scope: ApprovalScope, carry?: boolean): Promise<string>;
	/**
	 * Whether this session may leave a carry record at all (a TUI session). Absent/false: the approval writes none, as
	 * in RPC, print or ACP. The repository check is made by `carryApproval` itself.
	 */
	carrySession?: () => boolean;
}

export type Decision =
	| { outcome: "approved"; hash: string }
	| { outcome: "cancelled" }
	/** The proposal equals the approved current config. */
	| { outcome: "unchanged" }
	| { outcome: "rejected"; reason: string }
	/** The user picked one of the caller's extra options. */
	| { outcome: "extra"; extra: string };

export const NEEDS_APPROVAL =
	"지금 팀 설정이 승인되지 않아 바꾸지 않았습니다. 사용자가 /storm 에서 먼저 승인(또는 이전 승인으로 되돌리기)해야 합니다.";

/**
 * Whether the session, target, config file or shadowing definitions changed between two reads (while a dialog was
 * open). A valid file is known by its config hash; a missing or invalid one by its status and bytes, so a file that
 * appears or is edited while still invalid counts too and is not overwritten. Session and target are compared because
 * an approval is authority for one session's store and one canonical worktree only.
 */
export function movedSince(before: ProjectState, now: ProjectState): boolean {
	const file = ({ config }: ProjectState) =>
		config.status === "ok" ? config.hash : config.status === "invalid" ? `invalid:${config.rawSha256 ?? ""}` : "missing";
	const shadows = (s: ProjectState) =>
		s.shadows
			.map((x) => `${x.path}\n${x.sha256}`)
			.sort()
			.join("\n");
	return (
		before.sessionDir !== now.sessionDir ||
		before.repo.kind !== now.repo.kind ||
		before.repo.root !== now.repo.root ||
		file(before) !== file(now) ||
		shadows(before) !== shadows(now)
	);
}

/**
 * Why no approval can be offered while the session's routed definitions include one that cannot be attested (an empty
 * digest: no live discovery handle, a failed discovery, an unreadable file), in the spawn gate's own words; undefined
 * when every definition is attested. Every approval route asks this before it shows a dialog.
 */
export function unattestedRefusal(shadows: readonly ShadowInfo[]): string | undefined {
	return shadowBlock({ approval: undefined, shadows: shadows.filter(shadow => shadow.sha256 === "") })?.reason.replace(` ${APPROVAL_CHECK}`, "");
}

export async function decideProposal(
	host: DecideHost,
	state: ProjectState,
	proposal: Proposal,
	opts: {
		warnings?: readonly string[];
		context?: string;
		preflight?: string;
		/** Where `web_search` goes (`preflightWebSearch`): outside the approval, shown beside it. */
		webSearch?: string;
		notes?: string;
		notesInfo?: readonly InfoLine[];
		extraOptions?: readonly string[];
		compact?: boolean;
		/** A caller that already read the session's host facts passes them once: same dialog, same write value. */
		carry?: CarryApproval;
	} = {},
): Promise<Decision> {
	// A definition nobody can attest is one no approval can cover: offering "승인" would write a record that never holds.
	const unattested = unattestedRefusal(state.shadows);
	if (unattested !== undefined) return { outcome: "rejected", reason: unattested };
	const approved = isApproved(state);
	// A change is shown as a diff against the current config, so that config must be one the user approved:
	// otherwise "승인" on a small diff would approve the whole unseen file. Only a setup shows the whole team.
	if (proposal.kind !== "setup" && !approved) return { outcome: "rejected", reason: NEEDS_APPROVAL };
	const checked = validateConfig(proposal.config);
	if (!checked.config) return { outcome: "rejected", reason: `제안한 팀 설정이 올바르지 않습니다: ${checked.errors.join("; ")}` };
	const baseHash = state.config.status === "ok" ? state.config.hash : null;
	if (approved && configHash(proposal.config) === baseHash) return { outcome: "unchanged" };

	// The scope line and the value the approval writes come from one read, so the dialog never promises a narrower or
	// wider carry than the record. A route without a TUI host writes no carry record at all.
	const carry = opts.carry ?? (host.carrySession?.() ? await carryApproval(state.repo, proposal.config, true) : undefined);
	const answer = await presentProposal(host.ui, proposal, approved && state.config.status === "ok" ? state.config.config : undefined, {
		shadows: state.shadows,
		warnings: [...checked.warnings, ...(opts.warnings ?? [])],
		...(opts.context ? { context: opts.context } : {}),
		...(opts.preflight ? { preflight: opts.preflight } : {}),
		...(opts.webSearch ? { webSearch: opts.webSearch } : {}),
		...(opts.notes ? { notes: opts.notes } : {}),
		...(opts.notesInfo ? { notesInfo: opts.notesInfo } : {}),
		...(opts.extraOptions ? { extraOptions: opts.extraOptions } : {}),
		...(opts.compact ? { compact: true } : {}),
		...(carry ? { carry: carry.scope, ...(carry.first ? { carryFirst: carry.first } : {}) } : {}),
	});
	if (answer === "cancelled") return { outcome: "cancelled" };
	if (answer !== "approved") return { outcome: "extra", extra: answer.extra };

	const fresh = await host.loadState();
	if (movedSince(state, fresh)) {
		return { outcome: "rejected", reason: "승인하는 사이 팀 설정이나 가림 정의가 바뀌어 적용하지 않았습니다. 다시 요청하세요." };
	}
	const hash = await host.approveAndSave(
		fresh,
		proposal.config,
		{ shadowedAgents: fresh.shadows },
		carry?.write,
	);
	return { outcome: "approved", hash };
}
