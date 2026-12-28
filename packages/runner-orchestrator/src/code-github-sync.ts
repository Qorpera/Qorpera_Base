import { createReadStream } from "node:fs";
import { mkdtemp, open, readFile, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	type CloudCodingRepository,
	isUuid,
	parseCloudCodingRepository,
	parseGitHubCodingRepository,
} from "@qorpera/contracts";
import { CODE_FOLDER_ANY_SESSION, codeFolderRefuses } from "./code-folder-names.ts";
import {
	CODE_AREA_IN_QORPERA_REF,
	CodeHostJobFailure,
	CodeHostRefusal,
	MAX_PACK,
	moveBase,
	PLATFORM_COMMITTER,
	parseMergeTreeConflict,
	type Run,
	SHA,
	streamFileOut,
	tail,
	withJob,
} from "./code-host-jobs.ts";
import type { CodeHostJobs } from "./code-host-views.ts";
import { CODE_IMPORT_IMPORTED_HEADS } from "./code-import.ts";
import type { CodingRepositoryCredentials } from "./coding-executor-host.ts";
import {
	bundlePrerequisites,
	type CodingBrokerGitOutput,
	type CodingBrokerGitRunner,
	maskedSafeDisplayText,
	runCodingBrokerGit,
	streamGitPushObjects,
} from "./coding-git.ts";
import type { CodingSecretMask, CodingSecretMaskStream } from "./coding-secret-mask.ts";
import { checkDirectory, code as errorCodeIs } from "./lxd-office-journal-files.ts";

const SCHEMA = "qorpera.code-request-outcome/v1";
const GITHUB_API_ORIGIN = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const MAX_SYNC_BUNDLE_BYTES = 128 * 1024 ** 2;
const MAX_PR_RESPONSE_BYTES = 64 * 1024;
const SECRET_REGEX_TAIL_CHARS = 1024;
const MAX_FLAGGED_SECRET_PATHS = 20;
const ENV_FILE_NAME = /(^|\/)\.env(?:\.[^/]+)?$/i;
const ENV_FILE_EXEMPT = /\.(?:example|sample|template)$/i;
const MAX_LISTED_BYTES = 16 * 1024 ** 2;
const MAX_KNOWN_COMMITS = 1000;
const SHALLOW_FETCH_DEPTHS: readonly number[] = Array.from({ length: 13 }, (_, step) => 16 * 2 ** step);
const FETCH = ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head"] as const;
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const REFUSAL_CODE_PATTERN = /^(CODE_HOST|GITHUB_SYNC)_[A-Z0-9_]{1,100}$/;
const GITHUB_TOKEN_PATTERN = /^[A-Za-z0-9_]{20,512}$/;
const SECRET_PATTERNS: readonly RegExp[] = [
	/\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
	/\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
	/\bAKIA[0-9A-Z]{16}\b/,
	/\bsk_live_[0-9A-Za-z]{20,}\b/,
	/\bsk-ant-[A-Za-z0-9_-]{32,}\b/,
	/\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

export type CodeGitHubSyncOp = "sync" | "pull" | "push" | "create_pr";

export interface CodeGitHubSyncRequest {
	readonly kind: "github_sync";
	readonly requestId: string;
	readonly token: string;
	readonly companyId: string;
	readonly environmentId: string;
	readonly owner: string;
	readonly name: string;
	readonly op: CodeGitHubSyncOp;
	readonly githubRepo: string;
	readonly githubOwner: string;
	readonly githubName: string;
	readonly remoteBranch?: string;
	readonly localRef?: string;
	readonly allowDefaultBranch?: boolean;
	readonly headBranch?: string;
	readonly baseBranch?: string;
	readonly title?: string;
	readonly body?: string;
	readonly draft?: boolean;
	readonly sessionId?: string;
}

export type CodeGitHubSyncOutcome = { readonly schema: typeof SCHEMA } & (
	| {
			readonly state: "done";
			readonly result: "synced";
			readonly githubRepo: string;
			readonly remoteBranch: string;
			readonly remoteSha: string | null;
			readonly mainSha: string;
			readonly ahead: number;
			readonly behind: number;
			readonly diverged: boolean;
	  }
	| {
			readonly state: "done";
			readonly result: "pulled";
			readonly githubRepo: string;
			readonly remoteBranch: string;
			readonly mainBefore: string;
			readonly mainAfter: string;
			readonly remoteSha: string;
			readonly mode: "unchanged" | "fast-forward" | "merged";
			readonly commitsPulled: number;
	  }
	| {
			readonly state: "done";
			readonly result: "pushed";
			readonly githubRepo: string;
			readonly localRef: string;
			readonly remoteBranch: string;
			readonly headSha: string;
			readonly previousRemoteSha: string | null;
			readonly created: boolean;
	  }
	| {
			readonly state: "done";
			readonly result: "pr_created";
			readonly githubRepo: string;
			readonly number: number;
			readonly url: string;
			readonly prState: string;
			readonly headBranch: string;
			readonly baseBranch: string;
			readonly title: string;
			readonly headSha: string | null;
			readonly draft: boolean;
			readonly updatedAt: string;
			readonly sessionId?: string;
	  }
	| {
			readonly state: "refused";
			readonly code: string;
			readonly paths?: readonly string[];
			readonly messages?: readonly string[];
	  }
	| { readonly state: "busy" }
	| { readonly state: "failed"; readonly code: string }
);

export interface CodeGitHubSyncOptions {
	readonly hosts: Pick<CodeHostJobs, "run">;
	readonly credentials: CodingRepositoryCredentials;
	readonly scratchRoot: string;
	readonly runGit?: CodingBrokerGitRunner;
	readonly fetch?: typeof fetch;
	readonly report?: (event: Record<string, unknown>) => void;
	readonly fetchDepths?: readonly number[];
	readonly secrets?:
		| CodingSecretMask
		| ((request: CodeGitHubSyncRequest, signal: AbortSignal) => Promise<CodingSecretMask | undefined>);
}

export class GitHubSyncRefusal extends Error {
	readonly code: string;
	readonly paths: readonly string[];
	readonly messages: readonly string[];

	constructor(code: string, paths: readonly string[] = [], messages: readonly string[] = []) {
		super(messages[0] ? `${code}: ${messages[0]}` : code);
		this.name = "GitHubSyncRefusal";
		this.code = code;
		this.paths = Object.freeze([...paths]);
		this.messages = Object.freeze([...messages]);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBranchName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		Buffer.byteLength(value, "utf8") <= 200 &&
		BRANCH_PATTERN.test(value) &&
		!value.includes("..") &&
		!value.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock"))
	);
}

function isLocalRef(value: unknown): value is string {
	if (
		typeof value !== "string" ||
		!value ||
		Buffer.byteLength(value, "utf8") > 260 ||
		value.startsWith("-") ||
		/[\x00-\x20\x7f]/.test(value) ||
		value.startsWith("refs/qorpera/")
	) {
		return false;
	}
	if (SHA.test(value)) return true;
	if (value.startsWith("refs/heads/")) return isBranchName(value.slice("refs/heads/".length));
	if (value.startsWith("refs/tags/")) return isBranchName(value.slice("refs/tags/".length));
	return false;
}

function isWhole(value: unknown, least = 0): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= least;
}

function isSha(value: unknown): value is string {
	return typeof value === "string" && SHA.test(value);
}

function parseGitHubRepoString(value: unknown): {
	readonly githubRepo: string;
	readonly githubOwner: string;
	readonly githubName: string;
} {
	if (typeof value !== "string") throw new Error("CODE_REQUEST_INVALID");
	const parts = value.split("/");
	if (parts.length !== 2) throw new Error("CODE_REQUEST_INVALID");
	const parsed = parseGitHubCodingRepository({
		host: "github.com",
		owner: parts[0],
		name: parts[1],
		baseBranch: "main",
	});
	return {
		githubRepo: `${parsed.owner}/${parsed.name}`,
		githubOwner: parsed.owner,
		githubName: parsed.name,
	};
}

export function codeGitHubSyncRequestOf(value: unknown): CodeGitHubSyncRequest {
	const entry = isRecord(value) ? value : {};
	const { requestId, token, companyId, environmentId, kind, op, githubSync } = entry;
	if (
		kind !== "github_sync" ||
		![requestId, token, companyId, environmentId].every((id) => isUuid(id)) ||
		!isRecord(githubSync)
	)
		throw new Error("CODE_REQUEST_INVALID");
	const repo = parseCloudCodingRepository({
		host: "qorpera",
		owner: entry.owner,
		name: entry.name,
		baseBranch: "main",
	});
	if (op !== "sync" && op !== "pull" && op !== "push" && op !== "create_pr") throw new Error("CODE_REQUEST_INVALID");
	const syncOp: CodeGitHubSyncOp = op;
	const gh = parseGitHubRepoString(githubSync.githubRepo);
	const base = {
		kind: "github_sync" as const,
		requestId: requestId as string,
		token: token as string,
		companyId: companyId as string,
		environmentId: environmentId as string,
		owner: repo.owner,
		name: repo.name,
		op: syncOp,
		...gh,
	};
	if (syncOp === "sync" || syncOp === "pull") {
		if (!isBranchName(githubSync.remoteBranch)) throw new Error("CODE_REQUEST_INVALID");
		return { ...base, remoteBranch: githubSync.remoteBranch };
	}
	if (syncOp === "push") {
		if (!isBranchName(githubSync.remoteBranch) || !isLocalRef(githubSync.localRef))
			throw new Error("CODE_REQUEST_INVALID");
		if (githubSync.allowDefaultBranch !== undefined && typeof githubSync.allowDefaultBranch !== "boolean")
			throw new Error("CODE_REQUEST_INVALID");
		return {
			...base,
			remoteBranch: githubSync.remoteBranch,
			localRef: githubSync.localRef,
			allowDefaultBranch: githubSync.allowDefaultBranch === true,
		};
	}
	if (
		!isBranchName(githubSync.headBranch) ||
		!isBranchName(githubSync.baseBranch) ||
		typeof githubSync.title !== "string" ||
		!githubSync.title.trim() ||
		githubSync.title.length > 256
	)
		throw new Error("CODE_REQUEST_INVALID");
	if (
		githubSync.body !== undefined &&
		githubSync.body !== null &&
		(typeof githubSync.body !== "string" || githubSync.body.length > 20_000)
	)
		throw new Error("CODE_REQUEST_INVALID");
	if (githubSync.draft !== undefined && typeof githubSync.draft !== "boolean") throw new Error("CODE_REQUEST_INVALID");
	if (githubSync.sessionId !== undefined && githubSync.sessionId !== null && !isUuid(githubSync.sessionId))
		throw new Error("CODE_REQUEST_INVALID");
	return {
		...base,
		headBranch: githubSync.headBranch,
		baseBranch: githubSync.baseBranch,
		title: githubSync.title.trim(),
		...(typeof githubSync.body === "string" ? { body: githubSync.body } : {}),
		draft: githubSync.draft === true,
		...(typeof githubSync.sessionId === "string" ? { sessionId: githubSync.sessionId } : {}),
	};
}

export function codeGitHubSyncOutcomeOf(value: unknown): CodeGitHubSyncOutcome {
	if (!isRecord(value) || value.schema !== SCHEMA) throw new Error("CODE_GITHUB_SYNC_OUTCOME_INVALID");
	if (value.state === "busy") return { schema: SCHEMA, state: "busy" };
	if (value.state === "failed" && typeof value.code === "string" && /^[A-Z0-9_:]{1,120}$/.test(value.code)) {
		return { schema: SCHEMA, state: "failed", code: value.code };
	}
	if (value.state === "refused" && typeof value.code === "string" && REFUSAL_CODE_PATTERN.test(value.code)) {
		if (
			value.paths !== undefined &&
			(!Array.isArray(value.paths) || !value.paths.every((p) => typeof p === "string"))
		)
			throw new Error("CODE_GITHUB_SYNC_OUTCOME_INVALID");
		if (
			value.messages !== undefined &&
			(!Array.isArray(value.messages) || !value.messages.every((m) => typeof m === "string"))
		)
			throw new Error("CODE_GITHUB_SYNC_OUTCOME_INVALID");
		return {
			schema: SCHEMA,
			state: "refused",
			code: value.code,
			...(value.paths !== undefined ? { paths: value.paths.slice(0, 100) } : {}),
			...(value.messages !== undefined ? { messages: value.messages.slice(0, 30) } : {}),
		};
	}
	if (value.state === "done") {
		let githubRepo: string;
		try {
			githubRepo = parseGitHubRepoString(value.githubRepo).githubRepo;
		} catch {
			throw new Error("CODE_GITHUB_SYNC_OUTCOME_INVALID");
		}
		if (value.result === "synced") {
			if (
				!isBranchName(value.remoteBranch) ||
				!(value.remoteSha === null || isSha(value.remoteSha)) ||
				!isSha(value.mainSha) ||
				!isWhole(value.ahead) ||
				!isWhole(value.behind) ||
				typeof value.diverged !== "boolean"
			)
				throw new Error("CODE_GITHUB_SYNC_OUTCOME_INVALID");
			return {
				schema: SCHEMA,
				state: "done",
				result: "synced",
				githubRepo,
				remoteBranch: value.remoteBranch,
				remoteSha: value.remoteSha,
				mainSha: value.mainSha,
				ahead: value.ahead,
				behind: value.behind,
				diverged: value.diverged,
			};
		}
		if (value.result === "pulled") {
			if (
				!isBranchName(value.remoteBranch) ||
				!isSha(value.mainBefore) ||
				!isSha(value.mainAfter) ||
				!isSha(value.remoteSha) ||
				(value.mode !== "unchanged" && value.mode !== "fast-forward" && value.mode !== "merged") ||
				!isWhole(value.commitsPulled)
			)
				throw new Error("CODE_GITHUB_SYNC_OUTCOME_INVALID");
			return {
				schema: SCHEMA,
				state: "done",
				result: "pulled",
				githubRepo,
				remoteBranch: value.remoteBranch,
				mainBefore: value.mainBefore,
				mainAfter: value.mainAfter,
				remoteSha: value.remoteSha,
				mode: value.mode,
				commitsPulled: value.commitsPulled,
			};
		}
		if (value.result === "pushed") {
			if (
				!isLocalRef(value.localRef) ||
				!isBranchName(value.remoteBranch) ||
				!isSha(value.headSha) ||
				!(value.previousRemoteSha === null || isSha(value.previousRemoteSha)) ||
				typeof value.created !== "boolean"
			)
				throw new Error("CODE_GITHUB_SYNC_OUTCOME_INVALID");
			return {
				schema: SCHEMA,
				state: "done",
				result: "pushed",
				githubRepo,
				localRef: value.localRef,
				remoteBranch: value.remoteBranch,
				headSha: value.headSha,
				previousRemoteSha: value.previousRemoteSha,
				created: value.created,
			};
		}
		if (value.result === "pr_created") {
			if (
				!isWhole(value.number, 1) ||
				typeof value.url !== "string" ||
				!value.url.startsWith("https://") ||
				value.url.length > 512 ||
				typeof value.prState !== "string" ||
				!value.prState ||
				value.prState.length > 64 ||
				!isBranchName(value.headBranch) ||
				!isBranchName(value.baseBranch) ||
				typeof value.title !== "string" ||
				!value.title ||
				value.title.length > 256 ||
				!(value.headSha === null || isSha(value.headSha)) ||
				typeof value.draft !== "boolean" ||
				typeof value.updatedAt !== "string" ||
				!value.updatedAt ||
				value.updatedAt.length > 64 ||
				(value.sessionId !== undefined && !isUuid(value.sessionId))
			)
				throw new Error("CODE_GITHUB_SYNC_OUTCOME_INVALID");
			return {
				schema: SCHEMA,
				state: "done",
				result: "pr_created",
				githubRepo,
				number: value.number,
				url: value.url,
				prState: value.prState,
				headBranch: value.headBranch,
				baseBranch: value.baseBranch,
				title: value.title,
				headSha: value.headSha,
				draft: value.draft,
				updatedAt: value.updatedAt,
				...(value.sessionId !== undefined ? { sessionId: value.sessionId } : {}),
			};
		}
	}
	throw new Error("CODE_GITHUB_SYNC_OUTCOME_INVALID");
}

function brokerGitConfigs(): string[] {
	return [
		"core.hooksPath=/dev/null",
		"core.quotePath=false",
		"credential.helper=",
		"credential.interactive=false",
		"http.followRedirects=false",
		"http.sslVerify=true",
		"protocol.allow=never",
		"protocol.https.allow=always",
		"submodule.recurse=false",
		"fetch.recurseSubmodules=false",
		"fetch.writeCommitGraph=false",
		"maintenance.auto=false",
		"gc.auto=0",
		"transfer.fsckObjects=true",
		"fetch.fsckObjects=true",
		"receive.fsckObjects=true",
	];
}

function brokerGitEnv(scratch: string, remote?: string, token?: string): Record<string, string> {
	const env: Record<string, string> = {
		PATH: "/usr/bin:/bin",
		HOME: scratch,
		XDG_CONFIG_HOME: scratch,
		LANG: "C",
		LC_ALL: "C",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		GIT_ASKPASS: "/bin/false",
		GIT_NO_REPLACE_OBJECTS: "1",
		GIT_ALLOW_PROTOCOL: "https",
		GIT_OPTIONAL_LOCKS: "0",
	};
	if (remote !== undefined && token !== undefined) {
		if (!GITHUB_TOKEN_PATTERN.test(token))
			throw new GitHubSyncRefusal("GITHUB_SYNC_AUTH_REFUSED", [], ["GitHub token is unavailable."]);
		env.GIT_CONFIG_COUNT = "1";
		env.GIT_CONFIG_KEY_0 = `http.${remote}.extraHeader`;
		env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
	}
	return env;
}

type RunLocal = (
	args: readonly string[],
	long?: boolean,
	stream?: { readonly input?: Uint8Array; readonly output: CodingBrokerGitOutput },
) => Promise<string>;

function parseLsRemoteOutput(
	output: string,
	branchRef: string,
): { defaultBranch: string | null; headSha: string | null; branchSha: string | null } {
	let defaultBranch: string | null = null;
	let headSha: string | null = null;
	let branchSha: string | null = null;
	for (const line of output.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const symref = /^ref:\s+refs\/heads\/(.+)\tHEAD$/.exec(trimmed);
		if (symref?.[1]) {
			defaultBranch = symref[1];
			continue;
		}
		const match = /^([0-9a-f]{40})\t(.+)$/.exec(trimmed);
		if (match?.[1] && match[2] === branchRef) {
			branchSha = match[1];
		}
		if (match?.[1] && match[2] === "HEAD") headSha = match[1];
	}
	return { defaultBranch, headSha, branchSha };
}

function commitsListed(listing: string): string[] {
	return listing.split("\n").flatMap((line) => {
		const match = /^([0-9a-f]{40}) commit$/.exec(line);
		return match?.[1] ? [match[1]] : [];
	});
}

async function gitOutput(runLocal: RunLocal, args: readonly string[], input?: Uint8Array): Promise<string> {
	const chunks: Buffer[] = [];
	await runLocal(args, true, {
		...(input ? { input } : {}),
		output: { limit: MAX_LISTED_BYTES, write: (chunk) => void chunks.push(chunk) },
	});
	return Buffer.concat(chunks).toString("latin1");
}

async function shallowCommits(gitDir: string): Promise<ReadonlySet<string>> {
	try {
		return new Set((await readFile(join(gitDir, "shallow"), "latin1")).split("\n").filter((line) => SHA.test(line)));
	} catch (error) {
		if (errorCodeIs(error, "ENOENT")) return new Set();
		throw error;
	}
}

async function reachedKnown(
	runLocal: RunLocal,
	tip: string,
	known: readonly string[],
	boundary: ReadonlySet<string>,
): Promise<{ readonly base: readonly string[]; readonly news: number } | null> {
	const base = commitsListed(
		await gitOutput(
			runLocal,
			["cat-file", "--batch-check=%(objectname) %(objecttype)"],
			Buffer.from(known.map((sha) => `${sha}\n`).join("")),
		),
	);
	if (base.length === 0) return null;
	const news = (await gitOutput(runLocal, ["rev-list", tip, ...base.map((sha) => `^${sha}`)]))
		.split("\n")
		.filter(Boolean);
	return news.some((sha) => boundary.has(sha)) ? null : { base, news: news.length };
}

async function inspectKeptRepo(run: Run): Promise<{
	readonly area: Awaited<ReturnType<Run["prepare"]>>;
	readonly mainSha: string;
}> {
	const area = await run.prepare();
	if (!area.seeded) throw new CodeHostRefusal("CODE_HOST_NOT_SEEDED", [run.area]);
	const named = await run.refsNamed([CODE_AREA_IN_QORPERA_REF, "refs/heads/main"]);
	if (named(CODE_AREA_IN_QORPERA_REF) === null) throw new CodeHostRefusal("CODE_HOST_AREA_FROM_GITHUB", [run.area]);
	const mainSha = named("refs/heads/main");
	if (!mainSha) throw new CodeHostRefusal("CODE_HOST_AREA_NO_BASE", ["refs/heads/main"]);
	return { area, mainSha };
}

async function importBundleFromFile(run: Run, bundlePath: string, refName: string, expectedSha: string): Promise<void> {
	const bundleFile = `${run.directory}/sync.bundle`;
	const scratch = `${run.directory}/sync-scratch.git`;
	const put = await run.sh('umask 077; set -C; exec cat >"$1"', [bundleFile], {
		stdin: createReadStream(bundlePath),
	});
	if (put.status !== 0) throw new CodeHostJobFailure("CODE_HOST_SYNC_BUNDLE_WRITE_FAILED", tail(put.stderr));
	await run.gitOk(
		scratch,
		["init", "--quiet", "--bare", "--template=", "--ref-format=files", scratch],
		"CODE_HOST_SYNC_FAILED",
	);
	const alt = await run.sh('printf "%s\\n" "$2" >"$1"', [`${scratch}/objects/info/alternates`, `${run.repo}/objects`]);
	if (alt.status !== 0) throw new CodeHostJobFailure("CODE_HOST_SYNC_FAILED", tail(alt.stderr));
	await run.gitOk(scratch, ["bundle", "verify", "--quiet", bundleFile], "CODE_HOST_SYNC_BUNDLE_INVALID");
	await run.gitOk(
		scratch,
		[
			"fetch",
			"--quiet",
			"--no-tags",
			"--no-recurse-submodules",
			"--no-write-fetch-head",
			"--",
			bundleFile,
			`${refName}:${refName}`,
		],
		"CODE_HOST_SYNC_FAILED",
	);
	const resolved = (
		await run.gitOk(
			scratch,
			["rev-parse", "--verify", "--end-of-options", `${refName}^{commit}`],
			"CODE_HOST_SYNC_FAILED",
		)
	)
		.toString("latin1")
		.trim();
	if (resolved !== expectedSha) throw new CodeHostJobFailure("CODE_HOST_SYNC_HEAD_MISMATCH");
	await run.gitOk(scratch, ["repack", "-a", "-d", "-l", "-q"], "CODE_HOST_SYNC_FAILED");
	const listed = await run.command([
		"/usr/bin/find",
		`${scratch}/objects/pack`,
		"-maxdepth",
		"1",
		"-type",
		"f",
		"-name",
		"pack-*.pack",
		"-printf",
		"%s %p\\n",
	]);
	if (listed.status !== 0) throw new CodeHostJobFailure("CODE_HOST_SYNC_FAILED", tail(listed.stderr));
	for (const line of listed.stdout.toString("utf8").split("\n").filter(Boolean)) {
		const space = line.indexOf(" ");
		const size = Number(line.slice(0, space));
		if (!(size < MAX_PACK)) throw new CodeHostRefusal("CODE_HOST_PACK_TOO_LARGE", [`${size} bytes`]);
	}
	const moved = await run.sh(
		'src=$1 dst=$2; for p in "$src"/pack-*.pack; do [ -f "$p" ] || continue; b=$(basename "$p" .pack); cp -f -- "$src/$b.pack" "$dst/$b.pack.tmp" && cp -f -- "$src/$b.idx" "$dst/$b.idx.tmp" && mv -fT -- "$dst/$b.pack.tmp" "$dst/$b.pack" && mv -fT -- "$dst/$b.idx.tmp" "$dst/$b.idx" || exit 1; done',
		[`${scratch}/objects/pack`, `${run.repo}/objects/pack`],
	);
	if (moved.status !== 0) throw new CodeHostJobFailure("CODE_HOST_SYNC_FAILED", tail(moved.stderr));
}

async function readBundlePrerequisites(bundlePath: string): Promise<string[]> {
	const handle = await open(bundlePath, "r");
	try {
		const chunks: Buffer[] = [];
		let total = 0;
		const maxHeaderBytes = 1024 * 1024;
		while (total < maxHeaderBytes) {
			const chunk = Buffer.allocUnsafe(Math.min(65536, maxHeaderBytes - total));
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
			if (bytesRead === 0) break;
			chunks.push(chunk.subarray(0, bytesRead));
			total += bytesRead;
			if (Buffer.concat(chunks).includes("\n\n")) break;
		}
		return bundlePrerequisites(Buffer.concat(chunks));
	} finally {
		await handle.close();
	}
}

async function keepRemoteCommit(
	run: Run,
	bundlePath: string | null,
	refName: string,
	remoteSha: string,
): Promise<void> {
	if ((await run.git(run.repo, ["cat-file", "-e", `${remoteSha}^{commit}`])).status === 0) return;
	if (bundlePath === null)
		throw new CodeHostJobFailure("CODE_HOST_SYNC_FAILED", `the kept repository lacks ${remoteSha}`);
	await importBundleFromFile(run, bundlePath, refName, remoteSha);
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new Error("GITHUB_SYNC_RESPONSE_TOO_LARGE");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks).toString("utf8");
}

function extractGitHubErrorMessage(body: string): string | null {
	try {
		const parsed = JSON.parse(body) as unknown;
		if (!isRecord(parsed)) return null;
		if (Array.isArray(parsed.errors)) {
			for (const entry of parsed.errors) {
				if (isRecord(entry) && typeof entry.message === "string" && entry.message.trim()) {
					return entry.message.trim().slice(0, 240);
				}
			}
		}
		if (typeof parsed.message === "string" && parsed.message.trim()) {
			return parsed.message.trim().slice(0, 240);
		}
	} catch {
		return null;
	}
	return null;
}

function parseGitHubPullRequest(
	parsed: unknown,
	defaults: { readonly headBranch: string; readonly baseBranch: string; readonly title: string },
): {
	readonly number: number;
	readonly url: string;
	readonly prState: string;
	readonly headBranch: string;
	readonly baseBranch: string;
	readonly title: string;
	readonly headSha: string | null;
	readonly draft: boolean;
	readonly updatedAt: string;
} {
	if (!isRecord(parsed)) throw new Error("GITHUB_SYNC_RESPONSE_INVALID");
	const number = typeof parsed.number === "number" && Number.isSafeInteger(parsed.number) ? parsed.number : 0;
	const htmlUrl = typeof parsed.html_url === "string" ? parsed.html_url : "";
	const prState = typeof parsed.state === "string" ? parsed.state : "open";
	const headObj = isRecord(parsed.head) ? parsed.head : {};
	const baseObj = isRecord(parsed.base) ? parsed.base : {};
	const headSha = typeof headObj.sha === "string" && SHA.test(headObj.sha) ? headObj.sha : null;
	const updatedAt =
		typeof parsed.updated_at === "string" && parsed.updated_at ? parsed.updated_at : new Date().toISOString();
	if (number < 1 || !htmlUrl.startsWith("https://")) throw new Error("GITHUB_SYNC_RESPONSE_INVALID");
	return {
		number,
		url: htmlUrl,
		prState,
		headBranch: typeof headObj.ref === "string" && headObj.ref ? headObj.ref : defaults.headBranch,
		baseBranch: typeof baseObj.ref === "string" && baseObj.ref ? baseObj.ref : defaults.baseBranch,
		title: typeof parsed.title === "string" && parsed.title ? parsed.title.slice(0, 256) : defaults.title,
		headSha,
		draft: parsed.draft === true,
		updatedAt: updatedAt.slice(0, 64),
	};
}

export class CodeGitHubSync {
	readonly #hosts: Pick<CodeHostJobs, "run">;
	readonly #credentials: CodingRepositoryCredentials;
	readonly #scratchRoot: string;
	readonly #runGit: CodingBrokerGitRunner;
	readonly #fetchDepths: readonly number[];
	readonly #fetch: typeof fetch;
	readonly #report: (event: Record<string, unknown>) => void;
	readonly #secrets: CodeGitHubSyncOptions["secrets"];

	constructor(options: CodeGitHubSyncOptions) {
		this.#hosts = options.hosts;
		this.#credentials = options.credentials;
		this.#scratchRoot = options.scratchRoot;
		this.#runGit = options.runGit ?? runCodingBrokerGit;
		this.#fetchDepths = options.fetchDepths ?? SHALLOW_FETCH_DEPTHS;
		this.#fetch = options.fetch ?? fetch;
		this.#secrets = options.secrets;
		const report = options.report;
		this.#report = (event) => {
			try {
				report?.(event);
			} catch {
				undefined;
			}
		};
	}

	async run(request: CodeGitHubSyncRequest, signal: AbortSignal): Promise<CodeGitHubSyncOutcome> {
		try {
			if (request.op === "sync") return await this.#sync(request, signal);
			if (request.op === "pull") return await this.#pull(request, signal);
			if (request.op === "push") return await this.#push(request, signal);
			return await this.#createPr(request, signal);
		} catch (error) {
			if (signal.aborted) return { schema: SCHEMA, state: "busy" };
			if (error instanceof GitHubSyncRefusal) {
				return {
					schema: SCHEMA,
					state: "refused",
					code: error.code,
					...(error.paths.length > 0 ? { paths: [...error.paths] } : {}),
					...(error.messages.length > 0 ? { messages: [...error.messages] } : {}),
				};
			}
			if (error instanceof CodeHostRefusal && REFUSAL_CODE_PATTERN.test(error.code)) {
				return {
					schema: SCHEMA,
					state: "refused",
					code: error.code,
					...(error.paths.length > 0 ? { paths: [...error.paths] } : {}),
					...(error.messages.length > 0 ? { messages: [...error.messages] } : {}),
				};
			}
			const code =
				error instanceof CodeHostJobFailure
					? error.code
					: error instanceof Error && /^[A-Z][A-Z0-9_:]{1,100}$/.test(error.message)
						? error.message
						: "GITHUB_SYNC_FAILED";
			this.#report({
				event: "code-github-sync-error",
				requestId: request.requestId,
				op: request.op,
				githubRepo: request.githubRepo,
				error,
			});
			return { schema: SCHEMA, state: "failed", code };
		}
	}

	#githubRepository(request: CodeGitHubSyncRequest, branch: string): CloudCodingRepository {
		return parseGitHubCodingRepository({
			host: "github.com",
			owner: request.githubOwner,
			name: request.githubName,
			baseBranch: branch,
		});
	}

	#qorperaRepository(request: CodeGitHubSyncRequest): CloudCodingRepository {
		return parseCloudCodingRepository({
			host: "qorpera",
			owner: request.owner,
			name: request.name,
			baseBranch: "main",
		});
	}

	#remoteUrl(request: CodeGitHubSyncRequest): string {
		return `https://github.com/${request.githubOwner}/${request.githubName}.git`;
	}

	async #withBrokerScratch<T>(
		request: CodeGitHubSyncRequest,
		branch: string,
		signal: AbortSignal,
		use: (helpers: {
			readonly scratch: string;
			readonly cwd: string;
			readonly remote: string;
			readonly runLocal: RunLocal;
			runNetwork(args: readonly string[], long?: boolean): Promise<string>;
		}) => Promise<T>,
	): Promise<T> {
		const scratch = await mkdtemp(join(await realpath(this.#scratchRoot), ".gh-sync-"));
		const cwd = join(scratch, "repo.git");
		const remote = this.#remoteUrl(request);
		const prefix = ["--no-replace-objects", ...brokerGitConfigs().flatMap((config) => ["-c", config])];
		const ghRepo = this.#githubRepository(request, branch);
		const scope = {
			companyId: request.companyId,
			workerId: request.requestId,
			leaseToken: request.token,
		};
		try {
			await checkDirectory(scratch);
			const runLocal: RunLocal = async (args, long = false, stream) =>
				this.#runGit({
					cwd: args[0] === "init" ? scratch : cwd,
					scratchRoot: scratch,
					network: false,
					args: [...prefix, ...args],
					env: brokerGitEnv(scratch),
					signal,
					...(long ? { long } : {}),
					...(stream ? stream : {}),
				});
			const runNetwork = async (args: readonly string[], long = false): Promise<string> =>
				this.#credentials.withRepositoryToken(
					scope,
					ghRepo,
					async (token) =>
						this.#runGit({
							cwd,
							scratchRoot: scratch,
							network: true,
							args: [...prefix, ...args],
							env: brokerGitEnv(scratch, remote, token),
							signal,
							...(long ? { long } : {}),
						}),
					signal,
				);
			await runLocal(["init", "--bare", "--template=", cwd]);
			return await use({ scratch, cwd, remote, runLocal, runNetwork });
		} finally {
			await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((error: unknown) =>
				this.#report({
					event: "code-github-sync-cleanup-error",
					requestId: request.requestId,
					op: request.op,
					githubRepo: request.githubRepo,
					error,
				}),
			);
		}
	}

	async #knownCommits(request: CodeGitHubSyncRequest, remoteBranch: string, signal: AbortSignal): Promise<string[]> {
		return this.#hosts.run(
			request.companyId,
			request.environmentId,
			signal,
			(job) =>
				withJob(job, this.#qorperaRepository(request), async (run) => {
					const { mainSha } = await inspectKeptRepo(run);
					const refs = [
						`refs/remotes/github/${remoteBranch}`,
						`${CODE_IMPORT_IMPORTED_HEADS}${remoteBranch}`,
						`refs/heads/${remoteBranch}`,
					];
					const named = await run.refsNamed(refs);
					const tips = [...new Set([...refs.map(named).filter((sha): sha is string => sha !== null), mainSha])];
					const listed = await run.gitOk(
						run.repo,
						["rev-list", "--first-parent", `--max-count=${MAX_KNOWN_COMMITS}`, ...tips],
						"CODE_HOST_SYNC_FAILED",
					);
					return [
						...new Set([
							...tips,
							...listed
								.toString("latin1")
								.split("\n")
								.filter((line) => SHA.test(line)),
						]),
					];
				}),
			{ readOnly: true },
		);
	}

	async #withFetchedRemoteBranch<T>(
		request: CodeGitHubSyncRequest,
		remoteBranch: string,
		known: readonly string[],
		signal: AbortSignal,
		use: (fetched: { readonly remoteSha: string | null; readonly bundlePath: string | null }) => Promise<T>,
	): Promise<T> {
		const branchRef = `refs/heads/${remoteBranch}`;
		return this.#withBrokerScratch(
			request,
			remoteBranch,
			signal,
			async ({ scratch, cwd, remote, runLocal, runNetwork }) => {
				const lsOut = await runNetwork(["ls-remote", "--symref", "--", remote, "HEAD", branchRef]);
				const { branchSha } = parseLsRemoteOutput(lsOut, branchRef);
				if (!branchSha) return use({ remoteSha: null, bundlePath: null });
				if (known.includes(branchSha)) return use({ remoteSha: branchSha, bundlePath: null });
				const fetchBranch = (options: readonly string[]) =>
					runNetwork([...FETCH, ...options, remote, `+${branchSha}:${branchRef}`], true);
				let reached: Awaited<ReturnType<typeof reachedKnown>> = null;
				let shallow = false;
				for (const depth of known.length > 0 ? this.#fetchDepths : []) {
					await fetchBranch([`--depth=${depth}`]);
					const boundary = await shallowCommits(cwd);
					shallow = boundary.size > 0;
					reached = await reachedKnown(runLocal, branchSha, known, boundary);
					if (reached !== null || !shallow) break;
				}
				if (reached === null) {
					if (shallow) await fetchBranch(["--unshallow"]);
					else if (known.length === 0) await fetchBranch([]);
					reached = await reachedKnown(runLocal, branchSha, known, new Set());
				}
				if (reached?.news === 0) return use({ remoteSha: branchSha, bundlePath: null });
				const bundlePath = join(scratch, "fetched.bundle");
				await runLocal(
					["bundle", "create", "--quiet", bundlePath, branchRef, ...(reached?.base ?? []).map((sha) => `^${sha}`)],
					true,
				);
				const info = await stat(bundlePath);
				if (info.size > MAX_SYNC_BUNDLE_BYTES) {
					throw new GitHubSyncRefusal(
						"GITHUB_SYNC_BUNDLE_TOO_LARGE",
						[],
						["The fetched branch bundle exceeds the 128 MB sync limit."],
					);
				}
				return use({ remoteSha: branchSha, bundlePath });
			},
		);
	}

	async #computeSyncStats(
		run: Run,
		mainSha: string,
		remoteSha: string | null,
		remoteTrackingRef: string,
	): Promise<{
		readonly mainSha: string;
		readonly remoteSha: string | null;
		readonly ahead: number;
		readonly behind: number;
		readonly diverged: boolean;
	}> {
		if (remoteSha === null) {
			await run.git(run.repo, ["update-ref", "-d", remoteTrackingRef]);
			const aheadRaw = (await run.gitOk(run.repo, ["rev-list", "--count", mainSha], "CODE_HOST_SYNC_FAILED"))
				.toString("latin1")
				.trim();
			return {
				mainSha,
				remoteSha: null,
				ahead: Number(aheadRaw) || 0,
				behind: 0,
				diverged: false,
			};
		}
		await run.gitOk(run.repo, ["update-ref", remoteTrackingRef, remoteSha], "CODE_HOST_SYNC_FAILED");
		const lr = (
			await run.gitOk(
				run.repo,
				["rev-list", "--left-right", "--count", `${mainSha}...${remoteSha}`],
				"CODE_HOST_SYNC_FAILED",
			)
		)
			.toString("latin1")
			.trim();
		const [aheadText, behindText] = lr.split(/\s+/);
		const ahead = Number(aheadText ?? "0");
		const behind = Number(behindText ?? "0");
		return {
			mainSha,
			remoteSha,
			ahead,
			behind,
			diverged: ahead > 0 && behind > 0,
		};
	}

	async #sync(request: CodeGitHubSyncRequest, signal: AbortSignal): Promise<CodeGitHubSyncOutcome> {
		const remoteBranch = request.remoteBranch as string;
		const known = await this.#knownCommits(request, remoteBranch, signal);
		const qorperaRepo = this.#qorperaRepository(request);
		const remoteTrackingRef = `refs/remotes/github/${remoteBranch}`;
		const branchRef = `refs/heads/${remoteBranch}`;

		const stats = await this.#withFetchedRemoteBranch(
			request,
			remoteBranch,
			known,
			signal,
			async ({ remoteSha, bundlePath }) =>
				this.#hosts.run(request.companyId, request.environmentId, signal, (job) =>
					withJob(job, qorperaRepo, async (run) => {
						const { mainSha } = await inspectKeptRepo(run);
						if (remoteSha === null) {
							return this.#computeSyncStats(run, mainSha, null, remoteTrackingRef);
						}
						await keepRemoteCommit(run, bundlePath, branchRef, remoteSha);
						return this.#computeSyncStats(run, mainSha, remoteSha, remoteTrackingRef);
					}),
				),
		);

		return {
			schema: SCHEMA,
			state: "done",
			result: "synced",
			githubRepo: request.githubRepo,
			remoteBranch,
			remoteSha: stats.remoteSha,
			mainSha: stats.mainSha,
			ahead: stats.ahead,
			behind: stats.behind,
			diverged: stats.diverged,
		};
	}

	async #applyPullInRepo(
		run: Run,
		request: CodeGitHubSyncRequest,
		remoteBranch: string,
		remoteTrackingRef: string,
		remoteSha: string,
	): Promise<{
		readonly mainBefore: string;
		readonly mainAfter: string;
		readonly remoteSha: string;
		readonly mode: "unchanged" | "fast-forward" | "merged";
		readonly commitsPulled: number;
	}> {
		const { area, mainSha } = await inspectKeptRepo(run);
		await run.gitOk(run.repo, ["update-ref", remoteTrackingRef, remoteSha], "CODE_HOST_SYNC_FAILED");

		const remoteIsAncestor = await run.git(run.repo, ["merge-base", "--is-ancestor", remoteSha, mainSha]);
		if (remoteSha === mainSha || remoteIsAncestor.status === 0) {
			return {
				mainBefore: mainSha,
				mainAfter: mainSha,
				remoteSha,
				mode: "unchanged",
				commitsPulled: 0,
			};
		}

		const commitsPulledRaw = (
			await run.gitOk(run.repo, ["rev-list", "--count", `${mainSha}..${remoteSha}`], "CODE_HOST_SYNC_FAILED")
		)
			.toString("latin1")
			.trim();
		const commitsPulled = Number(commitsPulledRaw) || 0;

		const mainIsAncestor = await run.git(run.repo, ["merge-base", "--is-ancestor", mainSha, remoteSha]);
		if (mainIsAncestor.status === 0) {
			const records = await run.checkNames(run.repo, remoteSha);
			const refused = codeFolderRefuses(run.area, records, CODE_FOLDER_ANY_SESSION);
			if (refused.length) throw new CodeHostRefusal("CODE_HOST_NAMES_FOLDER_REFUSES", refused);
			await moveBase(run, area.main, "refs/heads/main", remoteSha, mainSha);
			return {
				mainBefore: mainSha,
				mainAfter: remoteSha,
				remoteSha,
				mode: "fast-forward",
				commitsPulled,
			};
		}

		const merged = await run.git(run.repo, [
			"merge-tree",
			"--write-tree",
			"-z",
			"--name-only",
			"--messages",
			mainSha,
			remoteSha,
		]);
		if (merged.status === 1) {
			const conflict = parseMergeTreeConflict(merged.stdout);
			throw new GitHubSyncRefusal("GITHUB_SYNC_CONFLICT", conflict.paths, conflict.messages);
		}
		const fields = merged.stdout.toString("utf8").split("\0");
		const tree = fields[0] ?? "";
		if (merged.status !== 0 || !SHA.test(tree)) {
			throw new CodeHostJobFailure("CODE_HOST_SYNC_FAILED", tail(merged.stderr));
		}
		const mergeCommit = (
			await run.gitOk(
				run.repo,
				[
					...PLATFORM_COMMITTER,
					"commit-tree",
					tree,
					"-p",
					mainSha,
					"-p",
					remoteSha,
					"-m",
					`Merge ${remoteBranch} from ${request.githubRepo}`,
				],
				"CODE_HOST_SYNC_FAILED",
			)
		)
			.toString("latin1")
			.trim();
		if (!SHA.test(mergeCommit)) throw new CodeHostJobFailure("CODE_HOST_SYNC_FAILED", "no merge commit");
		const records = await run.checkNames(run.repo, mergeCommit);
		const refused = codeFolderRefuses(run.area, records, CODE_FOLDER_ANY_SESSION);
		if (refused.length) throw new CodeHostRefusal("CODE_HOST_NAMES_FOLDER_REFUSES", refused);
		await moveBase(run, area.main, "refs/heads/main", mergeCommit, mainSha);
		return {
			mainBefore: mainSha,
			mainAfter: mergeCommit,
			remoteSha,
			mode: "merged",
			commitsPulled,
		};
	}

	async #pull(request: CodeGitHubSyncRequest, signal: AbortSignal): Promise<CodeGitHubSyncOutcome> {
		const remoteBranch = request.remoteBranch as string;
		const known = await this.#knownCommits(request, remoteBranch, signal);
		const qorperaRepo = this.#qorperaRepository(request);
		const remoteTrackingRef = `refs/remotes/github/${remoteBranch}`;
		const branchRef = `refs/heads/${remoteBranch}`;

		const pulled = await this.#withFetchedRemoteBranch(
			request,
			remoteBranch,
			known,
			signal,
			async ({ remoteSha, bundlePath }) => {
				if (remoteSha === null) {
					throw new GitHubSyncRefusal(
						"GITHUB_SYNC_REMOTE_BRANCH_MISSING",
						[],
						[`GitHub repository ${request.githubRepo} does not have branch ${remoteBranch}.`],
					);
				}
				return this.#hosts.run(request.companyId, request.environmentId, signal, (job) =>
					withJob(job, qorperaRepo, async (run) => {
						await inspectKeptRepo(run);
						await keepRemoteCommit(run, bundlePath, branchRef, remoteSha);
						return this.#applyPullInRepo(run, request, remoteBranch, remoteTrackingRef, remoteSha);
					}),
				);
			},
		);

		return {
			schema: SCHEMA,
			state: "done",
			result: "pulled",
			githubRepo: request.githubRepo,
			remoteBranch,
			mainBefore: pulled.mainBefore,
			mainAfter: pulled.mainAfter,
			remoteSha: pulled.remoteSha,
			mode: pulled.mode,
			commitsPulled: pulled.commitsPulled,
		};
	}

	async #exportLocalBundleToFile(
		request: CodeGitHubSyncRequest,
		localRef: string,
		remoteBranch: string,
		remote: { readonly previousSha: string | null; readonly tips: readonly string[] },
		bundlePath: string,
		signal: AbortSignal,
	): Promise<{ readonly headSha: string; readonly exported: boolean }> {
		const qorperaRepo = this.#qorperaRepository(request);
		const targetRef = `refs/heads/${remoteBranch}`;
		return this.#hosts.run(
			request.companyId,
			request.environmentId,
			signal,
			(job) =>
				withJob(job, qorperaRepo, async (run) => {
					await inspectKeptRepo(run);
					const resolved = await run.git(run.repo, [
						"rev-parse",
						"--verify",
						"--end-of-options",
						`${localRef}^{commit}`,
					]);
					const headSha = resolved.stdout.toString("latin1").trim();
					if (resolved.status !== 0 || !SHA.test(headSha)) {
						throw new CodeHostRefusal("CODE_HOST_REF_NOT_FOUND", [localRef]);
					}
					if (remote.previousSha === headSha) {
						return { headSha, exported: false };
					}
					const listed = await run.git(run.repo, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
						stdin: Buffer.from(remote.tips.map((sha) => `${sha}\n`).join("")),
					});
					if (listed.status !== 0) throw new CodeHostJobFailure("CODE_HOST_SYNC_FAILED", tail(listed.stderr));
					const held = commitsListed(listed.stdout.toString("latin1"));
					if (remote.previousSha !== null) {
						const ancestor = held.includes(remote.previousSha)
							? (await run.git(run.repo, ["merge-base", "--is-ancestor", remote.previousSha, headSha])).status
							: 1;
						if (ancestor === 1) {
							throw new GitHubSyncRefusal(
								"GITHUB_SYNC_NON_FAST_FORWARD",
								[],
								[
									`Remote branch ${remoteBranch} on ${request.githubRepo} has commits not in ${localRef}; pull or rebase before pushing.`,
								],
							);
						}
						if (ancestor !== 0) throw new CodeHostJobFailure("CODE_HOST_SYNC_FAILED", "merge-base failed");
					}
					const exclusions = held.map((sha) => `^${sha}`);
					const news = await run.gitOk(
						run.repo,
						["rev-list", "--max-count=1", headSha, ...exclusions],
						"CODE_HOST_SYNC_FAILED",
					);
					if (news.length === 0) return { headSha, exported: false };
					const scratch = `${run.directory}/export.git`;
					await run.gitOk(
						scratch,
						["init", "--quiet", "--bare", "--template=", "--ref-format=files", scratch],
						"CODE_HOST_SYNC_FAILED",
					);
					const alt = await run.sh('printf "%s\\n" "$2" >"$1"', [
						`${scratch}/objects/info/alternates`,
						`${run.repo}/objects`,
					]);
					if (alt.status !== 0) throw new CodeHostJobFailure("CODE_HOST_SYNC_FAILED", tail(alt.stderr));
					await run.gitOk(scratch, ["update-ref", targetRef, headSha], "CODE_HOST_SYNC_FAILED");
					const bundleFile = `${run.directory}/push.bundle`;
					await run.gitOk(
						scratch,
						["bundle", "create", "--quiet", bundleFile, targetRef, ...exclusions],
						"CODE_HOST_SYNC_FAILED",
					);
					const measured = await run.sh('sha256sum <"$1" && exec wc -c <"$1"', [bundleFile]);
					const [, sha256, bytesText] =
						/^([0-9a-f]{64}) [ *]-\n *(\d+)\n$/.exec(measured.stdout.toString("latin1")) ?? [];
					const bytes = Number(bytesText);
					if (measured.status !== 0 || !sha256 || !Number.isSafeInteger(bytes) || bytes < 1) {
						throw new CodeHostJobFailure("CODE_HOST_SYNC_FAILED", tail(measured.stderr));
					}
					if (bytes > MAX_SYNC_BUNDLE_BYTES) {
						throw new GitHubSyncRefusal(
							"GITHUB_SYNC_BUNDLE_TOO_LARGE",
							[],
							["The exported push bundle exceeds the 128 MB sync limit."],
						);
					}
					const handle = await open(bundlePath, "wx", 0o600);
					try {
						await streamFileOut(
							run,
							bundleFile,
							bytes,
							sha256,
							4 * 1024 ** 2,
							async (piece) => {
								let offset = 0;
								while (offset < piece.length) {
									const written = await handle.write(piece, offset, piece.length - offset);
									if (written.bytesWritten <= 0)
										throw new CodeHostJobFailure("CODE_HOST_SYNC_FAILED", "short write");
									offset += written.bytesWritten;
								}
							},
							"CODE_HOST_SYNC_FAILED",
							"bundle stream checksum mismatch",
						);
					} finally {
						await handle.close();
					}
					return { headSha, exported: true };
				}),
			{ readOnly: true },
		);
	}

	async #resolveSecretMask(
		request: CodeGitHubSyncRequest,
		signal: AbortSignal,
	): Promise<CodingSecretMask | undefined> {
		const source = this.#secrets;
		if (source === undefined) return undefined;
		return typeof source === "function" ? await source(request, signal) : source;
	}

	async #scanForSecrets(
		runLocal: RunLocal,
		headSha: string,
		excluded: readonly string[],
		mask: CodingSecretMask | undefined,
		signal: AbortSignal,
	): Promise<void> {
		signal.throwIfAborted();
		const activeMask = mask && mask.size > 0 ? mask : undefined;
		const flaggedPaths = new Set<string>();
		const displayPathFor = (path: Buffer | null, fallback: string): string => {
			if (path === null) return fallback;
			if (activeMask) return maskedSafeDisplayText(activeMask, path) ?? fallback;
			return path.toString("utf8");
		};
		const addFlagged = (label: string): void => {
			flaggedPaths.add(label);
			if (flaggedPaths.size >= MAX_FLAGGED_SECRET_PATHS) throw new Error("GITHUB_SYNC_SECRET_LIMIT_REACHED");
		};
		let objectState: {
			readonly label: string;
			readonly decoder: InstanceType<typeof TextDecoder>;
			readonly maskStream: CodingSecretMaskStream | null;
			tailText: string;
			flagged: boolean;
		} | null = null;
		const outcome = await streamGitPushObjects({
			head: headSha,
			excluded,
			filterBlobsOnly: true,
			step: async (args, output, input) => {
				try {
					await runLocal(args, true, { output, ...(input ? { input } : {}) });
					return true;
				} catch {
					if (signal.aborted) throw signal.reason;
					return false;
				}
			},
			onObjectListed({ oid, path }) {
				if (path !== null) {
					const rawPath = path.toString("utf8");
					if (ENV_FILE_NAME.test(rawPath) && !ENV_FILE_EXEMPT.test(rawPath)) {
						flaggedPaths.add(displayPathFor(path, oid.slice(0, 12)));
						return false;
					}
					if (activeMask) {
						const pathStream = activeMask.stream();
						pathStream.scan(path);
						pathStream.end();
						if (pathStream.matched) {
							flaggedPaths.add(displayPathFor(path, oid.slice(0, 12)));
							return false;
						}
					}
					return true;
				}
				return activeMask !== undefined;
			},
			onObjectStart(entry) {
				if (flaggedPaths.size >= MAX_FLAGGED_SECRET_PATHS) throw new Error("GITHUB_SYNC_SECRET_LIMIT_REACHED");
				if (entry.type !== "blob" && (entry.type !== "commit" || activeMask === undefined)) return null;
				const label = displayPathFor(entry.path, `commit:${entry.oid.slice(0, 12)}`);
				const state = {
					label,
					decoder: new TextDecoder("utf-8"),
					maskStream: activeMask ? activeMask.stream() : null,
					tailText: "",
					flagged: false,
				};
				objectState = state;
				return (chunk) => {
					if (state.flagged) return;
					if (state.maskStream?.scan(chunk)) {
						state.flagged = true;
						addFlagged(state.label);
						return;
					}
					if (entry.type === "blob") {
						const decoded = state.decoder.decode(chunk, { stream: true });
						const window = state.tailText + decoded;
						if (SECRET_PATTERNS.some((pattern) => pattern.test(window))) {
							state.flagged = true;
							addFlagged(state.label);
							return;
						}
						state.tailText =
							window.length > SECRET_REGEX_TAIL_CHARS ? window.slice(-SECRET_REGEX_TAIL_CHARS) : window;
					}
				};
			},
			onObjectEnd(entry) {
				const state = objectState;
				objectState = null;
				if (!state) return;
				state.maskStream?.end();
				if (!state.flagged && entry.type === "blob") {
					const decoded = state.decoder.decode();
					if (decoded) {
						const window = state.tailText + decoded;
						if (SECRET_PATTERNS.some((pattern) => pattern.test(window))) {
							addFlagged(state.label);
						}
					}
				}
			},
		});
		if (flaggedPaths.size > 0) {
			throw new GitHubSyncRefusal(
				"GITHUB_SYNC_SECRET_DETECTED",
				[...flaggedPaths].slice(0, MAX_FLAGGED_SECRET_PATHS),
				["Potential secret material or .env file detected in commits being pushed; remove it before pushing."],
			);
		}
		if (outcome === "invalid") {
			throw new GitHubSyncRefusal(
				"GITHUB_SYNC_SECRET_SCAN_LIMIT",
				[],
				["Commits being pushed exceed the secret scan size or object limit."],
			);
		}
	}

	async #push(request: CodeGitHubSyncRequest, signal: AbortSignal): Promise<CodeGitHubSyncOutcome> {
		const remoteBranch = request.remoteBranch as string;
		const localRef = request.localRef as string;
		if (!isLocalRef(localRef)) throw new Error("CODE_REQUEST_INVALID");
		const branchRef = `refs/heads/${remoteBranch}`;

		const pushed = await this.#withBrokerScratch(
			request,
			remoteBranch,
			signal,
			async ({ scratch, remote, runLocal, runNetwork }) => {
				const lsOut = await runNetwork(["ls-remote", "--symref", "--", remote, "HEAD", branchRef]);
				const {
					defaultBranch,
					headSha: remoteHeadSha,
					branchSha: previousRemoteSha,
				} = parseLsRemoteOutput(lsOut, branchRef);
				if (defaultBranch && defaultBranch === remoteBranch && !request.allowDefaultBranch) {
					throw new GitHubSyncRefusal(
						"GITHUB_SYNC_DEFAULT_BRANCH_PROTECTED",
						[],
						[
							`Pushing directly to GitHub's default branch (${defaultBranch}) is blocked unless allowDefaultBranch is true.`,
						],
					);
				}
				const tips = [...new Set([previousRemoteSha, remoteHeadSha].filter((sha): sha is string => sha !== null))];
				const bundlePath = join(scratch, "push.bundle");
				const { headSha, exported } = await this.#exportLocalBundleToFile(
					request,
					localRef,
					remoteBranch,
					{ previousSha: previousRemoteSha, tips },
					bundlePath,
					signal,
				);
				if (previousRemoteSha === headSha) return { headSha, previousRemoteSha, created: false };

				if (!exported) {
					await runNetwork([...FETCH, "--depth=1", remote, `${headSha}:refs/qorpera/head`], true);
				} else {
					const prerequisites = await readBundlePrerequisites(bundlePath);
					if (prerequisites.length > 0) {
						await runNetwork(
							[
								...FETCH,
								"--depth=1",
								remote,
								...prerequisites.map((sha, index) => `${sha}:refs/qorpera/prerequisite/${index}`),
							],
							true,
						);
					}
					await runLocal(["bundle", "verify", "--quiet", bundlePath]);
					await runLocal(["bundle", "unbundle", bundlePath]);
					await runLocal(["fsck", "--strict", "--no-reflogs", "--no-dangling", headSha], true);
					const mask = await this.#resolveSecretMask(request, signal);
					await this.#scanForSecrets(runLocal, headSha, prerequisites, mask, signal);
				}
				await runNetwork(
					[
						"push",
						"--porcelain",
						"--no-verify",
						"--recurse-submodules=no",
						"--",
						remote,
						`${headSha}:${branchRef}`,
					],
					true,
				);

				return { headSha, previousRemoteSha, created: previousRemoteSha === null };
			},
		);

		return {
			schema: SCHEMA,
			state: "done",
			result: "pushed",
			githubRepo: request.githubRepo,
			localRef,
			remoteBranch,
			headSha: pushed.headSha,
			previousRemoteSha: pushed.previousRemoteSha,
			created: pushed.created,
		};
	}

	async #createPr(request: CodeGitHubSyncRequest, signal: AbortSignal): Promise<CodeGitHubSyncOutcome> {
		const headBranch = request.headBranch as string;
		const baseBranch = request.baseBranch as string;
		const title = request.title as string;
		const ghRepo = this.#githubRepository(request, baseBranch);
		const scope = {
			companyId: request.companyId,
			workerId: request.requestId,
			leaseToken: request.token,
		};

		const created = await this.#credentials.withRepositoryToken(
			scope,
			ghRepo,
			async (token) => {
				if (!GITHUB_TOKEN_PATTERN.test(token)) {
					throw new GitHubSyncRefusal("GITHUB_SYNC_AUTH_REFUSED", [], ["GitHub token is unavailable."]);
				}
				const url = `${GITHUB_API_ORIGIN}/repos/${encodeURIComponent(request.githubOwner)}/${encodeURIComponent(request.githubName)}/pulls`;
				const headers = {
					authorization: `Bearer ${token}`,
					accept: "application/vnd.github+json",
					"x-github-api-version": GITHUB_API_VERSION,
					"user-agent": "qorpera-github-sync",
				};
				const response = await this.#fetch(url, {
					method: "POST",
					redirect: "error",
					signal,
					headers: {
						...headers,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						title,
						head: headBranch,
						base: baseBranch,
						...(request.body !== undefined ? { body: request.body } : {}),
						draft: request.draft === true,
					}),
				});
				const text = await readBoundedResponseText(response, MAX_PR_RESPONSE_BYTES);
				if (response.status === 422) {
					const detail = extractGitHubErrorMessage(text) ?? "GitHub rejected pull request creation.";
					if (/already exists/i.test(detail) || /already exists/i.test(text)) {
						try {
							const lookupUrl = `${url}?state=open&head=${encodeURIComponent(`${request.githubOwner}:${headBranch}`)}&base=${encodeURIComponent(baseBranch)}&per_page=1`;
							const existingResponse = await this.#fetch(lookupUrl, {
								method: "GET",
								redirect: "error",
								signal,
								headers,
							});
							if (existingResponse.status >= 200 && existingResponse.status < 300) {
								const existingText = await readBoundedResponseText(existingResponse, MAX_PR_RESPONSE_BYTES);
								const existingParsed = JSON.parse(existingText) as unknown;
								if (Array.isArray(existingParsed) && existingParsed.length > 0) {
									return parseGitHubPullRequest(existingParsed[0], { headBranch, baseBranch, title });
								}
							}
						} catch (lookupError) {
							if (signal.aborted) throw lookupError;
						}
					}
					throw new GitHubSyncRefusal("GITHUB_SYNC_PR_REFUSED", [], [detail]);
				}
				if (response.status === 401 || response.status === 403) {
					const detail = extractGitHubErrorMessage(text) ?? "GitHub refused access for pull request creation.";
					throw new GitHubSyncRefusal("GITHUB_SYNC_AUTH_REFUSED", [], [detail]);
				}
				if (response.status === 404) {
					throw new GitHubSyncRefusal(
						"GITHUB_SYNC_REPO_NOT_FOUND",
						[],
						[`GitHub repository ${request.githubRepo} was not found or is inaccessible.`],
					);
				}
				if (response.status < 200 || response.status >= 300) {
					throw new Error(`GITHUB_SYNC_HTTP_${response.status}`);
				}
				const parsed = JSON.parse(text) as unknown;
				return parseGitHubPullRequest(parsed, { headBranch, baseBranch, title });
			},
			signal,
		);

		return {
			schema: SCHEMA,
			state: "done",
			result: "pr_created",
			githubRepo: request.githubRepo,
			number: created.number,
			url: created.url,
			prState: created.prState,
			headBranch: created.headBranch,
			baseBranch: created.baseBranch,
			title: created.title,
			headSha: created.headSha,
			draft: created.draft,
			updatedAt: created.updatedAt,
			...(request.sessionId ? { sessionId: request.sessionId } : {}),
		};
	}
}
