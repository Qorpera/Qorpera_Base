import { hasExactKeys, isRecord } from "./wire-values.ts";

export const CLOUD_CODING_REPOSITORY_HOSTS = ["github.com", "qorpera"] as const;
export type CloudCodingRepositoryHost = (typeof CLOUD_CODING_REPOSITORY_HOSTS)[number];

export interface CloudCodingRepository {
	readonly host: CloudCodingRepositoryHost;
	readonly owner: string;
	readonly name: string;
	readonly baseBranch: string;
}

export interface CloudCodingPullRequest {
	readonly url: string;
	readonly number: number;
	readonly headSha: string;
}

const REPOSITORY_KEYS = /* @__PURE__ */ Object.freeze(["host", "owner", "name", "baseBranch"]);
const PULL_REQUEST_KEYS = /* @__PURE__ */ Object.freeze(["url", "number", "headSha"]);

function closed(value: unknown, keys: readonly string[]): Record<string, unknown> {
	if (!isRecord(value) || !hasExactKeys(value, keys)) throw new Error("INVALID_CODING_CONTRACT");
	return value;
}

function positive(value: unknown): number {
	if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error("INVALID_CODING_VERSION");
	return value as number;
}

export function parseCloudCodingBranch(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length > 200 ||
		value !== value.trim() ||
		!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) ||
		value.includes("..") ||
		value.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock"))
	)
		throw new Error("INVALID_CODING_BRANCH");
	return value;
}

export const CLOUD_CODING_QORPERA_BASE_BRANCH = "main";

export function parseCloudCodingRepository(value: unknown): CloudCodingRepository {
	const input = closed(value, REPOSITORY_KEYS);
	const valid =
		input.host === "github.com"
			? typeof input.owner === "string" &&
				/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(input.owner) &&
				typeof input.name === "string" &&
				/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/.test(input.name)
			: input.host === "qorpera" &&
				typeof input.owner === "string" &&
				/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/.test(input.owner) &&
				typeof input.name === "string" &&
				/^[a-z0-9_](?:[a-z0-9_.-]{0,98}[a-z0-9_-])?$/.test(input.name) &&
				input.baseBranch === CLOUD_CODING_QORPERA_BASE_BRANCH;
	if (!valid) throw new Error("INVALID_CODING_REPOSITORY");
	return Object.freeze({
		host: input.host as CloudCodingRepositoryHost,
		owner: input.owner as string,
		name: input.name as string,
		baseBranch: parseCloudCodingBranch(input.baseBranch),
	});
}

export function parseGitHubCodingRepository(value: unknown): CloudCodingRepository & { readonly host: "github.com" } {
	const repository = parseCloudCodingRepository(value);
	if (repository.host !== "github.com") throw new Error("INVALID_CODING_REPOSITORY");
	return repository as CloudCodingRepository & { readonly host: "github.com" };
}

export function parseCloudCodingPullRequest(value: unknown, repository: CloudCodingRepository): CloudCodingPullRequest {
	const input = closed(value, PULL_REQUEST_KEYS);
	const target = parseCloudCodingRepository(repository);
	if (target.host !== "github.com") throw new Error("INVALID_CODING_PULL_REQUEST");
	const number = positive(input.number);
	if (
		input.url !== `https://github.com/${target.owner}/${target.name}/pull/${number}` ||
		typeof input.headSha !== "string" ||
		input.headSha.length !== 40 ||
		!/^[0-9a-f]{40}$/.test(input.headSha)
	)
		throw new Error("INVALID_CODING_PULL_REQUEST");
	return Object.freeze({ url: input.url, number, headSha: input.headSha });
}
