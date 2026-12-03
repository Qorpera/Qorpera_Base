import type { Cloud } from "./client.ts";
import { array, CloudShapeError, cloudRecord, UUID_PATTERN } from "./parse.ts";

export type GitHubAutosyncRepoState = "none" | "installing" | "on" | "refused" | "removing" | "off";
export type GitHubAutosyncRefusal = "not_repo_admin" | "org_restricted" | "needs_github" | "github_unreachable";
export type GitHubAutosyncPullState = "queued" | "pulled" | "unchanged" | "refused" | "failed";

export interface GitHubAutosyncPiece {
	readonly id: string;
	readonly title: string;
	readonly icon: string;
}

export interface GitHubAutosyncRepo {
	/** The repository as GitHub spells it: Owner/Name. */
	readonly github: string;
	readonly owner: string;
	readonly name: string;
	readonly state: GitHubAutosyncRepoState;
	readonly refusal: GitHubAutosyncRefusal | null;
	readonly answeredAt: string | null;
	readonly lastPushAt: string | null;
	readonly lastPull: { readonly state: GitHubAutosyncPullState; readonly commits: number | null } | null;
	/** A push came while a pull was on its way: it is pulled when that one ends. */
	readonly pullWaiting: boolean;
	readonly pieces: readonly GitHubAutosyncPiece[];
}

export interface GitHubAutosyncStatus {
	readonly canManage: boolean;
	/** The company's GitHub connection reaches the repositories. */
	readonly connected: boolean;
	readonly repos: readonly GitHubAutosyncRepo[];
}

export type GitHubAutosyncCardState = "none" | "ask" | "working" | "on" | "connect" | "refused" | "off";

const GITHUB_REPO = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const STATES: readonly GitHubAutosyncRepoState[] = ["none", "installing", "on", "refused", "removing", "off"];
const REFUSALS: readonly GitHubAutosyncRefusal[] = [
	"not_repo_admin",
	"org_restricted",
	"needs_github",
	"github_unreachable",
];
const PULLS: readonly GitHubAutosyncPullState[] = ["queued", "pulled", "unchanged", "refused", "failed"];

const optionalTime = (value: unknown): string | null =>
	typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;

function parseRepo(value: unknown): GitHubAutosyncRepo {
	const input = cloudRecord(value, "GitHub auto-sync repository");
	if (
		typeof input.github !== "string" ||
		!GITHUB_REPO.test(input.github) ||
		typeof input.owner !== "string" ||
		typeof input.name !== "string" ||
		!STATES.includes(input.state as GitHubAutosyncRepoState)
	)
		throw new CloudShapeError("GitHub auto-sync repository");
	const pull = input.lastPull === null || input.lastPull === undefined ? null : cloudRecord(input.lastPull, "pull");
	return {
		github: input.github,
		owner: input.owner,
		name: input.name,
		state: input.state as GitHubAutosyncRepoState,
		refusal: REFUSALS.includes(input.refusal as GitHubAutosyncRefusal)
			? (input.refusal as GitHubAutosyncRefusal)
			: null,
		answeredAt: optionalTime(input.answeredAt),
		lastPushAt: optionalTime(input.lastPushAt),
		lastPull:
			pull && PULLS.includes(pull.state as GitHubAutosyncPullState)
				? {
						state: pull.state as GitHubAutosyncPullState,
						commits: Number.isSafeInteger(pull.commits) ? (pull.commits as number) : null,
					}
				: null,
		pullWaiting: input.pullWaiting === true,
		pieces: array(input.pieces ?? [], "pieces").flatMap((entry) => {
			const piece = cloudRecord(entry, "piece");
			return typeof piece.id === "string" && UUID_PATTERN.test(piece.id) && typeof piece.title === "string"
				? [{ id: piece.id, title: piece.title, icon: typeof piece.icon === "string" ? piece.icon : "" }]
				: [];
		}),
	};
}

export function parseGitHubAutosyncStatus(value: unknown): GitHubAutosyncStatus {
	const input = cloudRecord(value, "GitHub auto-sync");
	if (
		input.schema !== "qorpera.github-autosync/v1" ||
		typeof input.canManage !== "boolean" ||
		typeof input.connected !== "boolean"
	)
		throw new CloudShapeError("GitHub auto-sync");
	return { canManage: input.canManage, connected: input.connected, repos: array(input.repos, "repos").map(parseRepo) };
}

/** What the card shows for the repositories it speaks for: one state for them all, the one that asks most of the member
 * first. */
export function gitHubAutosyncCardState(
	status: GitHubAutosyncStatus,
	repos: readonly GitHubAutosyncRepo[] = status.repos,
): GitHubAutosyncCardState {
	if (repos.length === 0) return "none";
	const has = (state: GitHubAutosyncRepoState) => repos.some((repo) => repo.state === state);
	if (repos.some((repo) => repo.refusal === "needs_github")) return "connect";
	if (has("refused")) return "refused";
	if (has("installing")) return "working";
	if (repos.every((repo) => repo.state === "on")) return "on";
	if (repos.every((repo) => repo.state === "off" || repo.state === "removing")) return "off";
	if (!status.connected) return "connect";
	return has("on") && !has("none") ? "on" : "ask";
}

export interface WebGitHubAutosync {
	status(signal?: AbortSignal): Promise<GitHubAutosyncStatus>;
	turnOn(github?: string, signal?: AbortSignal): Promise<GitHubAutosyncStatus>;
	turnOff(github?: string, signal?: AbortSignal): Promise<GitHubAutosyncStatus>;
}

export function createWebGitHubAutosync(cloud: Cloud, profileId: string): WebGitHubAutosync {
	if (!UUID_PATTERN.test(profileId)) throw new Error("Invalid company for GitHub auto-sync.");
	const call = async (name: string, github: string | undefined, signal: AbortSignal | undefined) => {
		if (github !== undefined && !GITHUB_REPO.test(github)) throw new Error("Invalid GitHub repository.");
		return parseGitHubAutosyncStatus(
			await cloud.rpc(
				name,
				{ p_profile_id: profileId, ...(github === undefined ? {} : { p_github: github }) },
				signal,
			),
		);
	};
	return {
		status: (signal) => call("qorpera_github_autosync_status", undefined, signal),
		turnOn: (github, signal) => call("qorpera_github_autosync_turn_on", github, signal),
		turnOff: (github, signal) => call("qorpera_github_autosync_turn_off", github, signal),
	};
}
