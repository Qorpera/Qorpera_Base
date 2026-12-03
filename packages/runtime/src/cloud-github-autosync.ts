import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isUuid, SHA256_HEX_PATTERN } from "@qorpera/contracts";
import { withAbortScope } from "./abort-scope.ts";
import { GITHUB_API_VERSION } from "./cloud-connector-github.ts";
import { type ConnectorResponse, connectorRequest } from "./cloud-connector-http.ts";
import { EVENT_HOOK_SECRET_FIELD } from "./cloud-event-verification.ts";
import type { CloudSecretKeyring } from "./cloud-secret-crypto.ts";

export const GITHUB_AUTOSYNC_EVENTS = ["push", "pull_request", "pull_request_review", "check_run"] as const;
export type GitHubAutosyncRefusal = "not_repo_admin" | "org_restricted" | "needs_github";
export type GitHubAutosyncAnswer =
	| { outcome: "installed"; githubHookId: number; refusal: null }
	| { outcome: "removed"; githubHookId: null; refusal: null }
	| { outcome: "refused"; githubHookId: null; refusal: GitHubAutosyncRefusal }
	| { outcome: "retry"; githubHookId: null; refusal: null };

export interface GitHubAutosyncAuthority {
	claimGitHubAutosyncJobs(limit: number, signal: AbortSignal): Promise<unknown>;
	openGitHubAutosyncHook(
		opening: {
			syncId: string;
			claim: string;
			secretId: string;
			keyId: string;
			encryptedEnvelope: Uint8Array;
			envelopeSha256: string;
		},
		signal: AbortSignal,
	): Promise<unknown>;
	finishGitHubAutosyncJob(
		answer: { syncId: string; claim: string } & GitHubAutosyncAnswer,
		signal: AbortSignal,
	): Promise<unknown>;
}

const CLAIM_LIMIT = 4;
const CLAIMS_PER_PASS = 2;
const PASS_EVERY_MS = 5000;
const DATABASE_DEADLINE_MS = 10_000;
const GITHUB_DEADLINE_MS = 15_000;
const GITHUB_ORIGIN = "https://api.github.com";
const GITHUB_REPO = /^([A-Za-z0-9][A-Za-z0-9_-]{0,38})\/([A-Za-z0-9_.-]{1,100})$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const HOOK_URL = /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?\/functions\/v1\/event-intake\/[A-Za-z0-9_-]{43}$/;
const RETRY: GitHubAutosyncAnswer = { outcome: "retry", githubHookId: null, refusal: null };
const refused = (refusal: GitHubAutosyncRefusal): GitHubAutosyncAnswer => ({
	outcome: "refused",
	githubHookId: null,
	refusal,
});

interface Sealed {
	readonly secretId: string;
	readonly version: number;
	readonly keyId: string;
	readonly envelope: string;
	readonly envelopeSha256: string;
}

interface Job {
	readonly syncId: string;
	readonly claim: string;
	readonly action: "install" | "remove";
	readonly owner: string;
	readonly repository: string;
	readonly githubHookId: number | null;
	readonly companyId: string;
	readonly environmentId: string;
	readonly keyId: string;
	readonly credential: Sealed;
	readonly hook: (Sealed & { readonly url: string }) | null;
}

type Held = Pick<Job, "syncId" | "claim">;

function sealed(value: unknown): Sealed | undefined {
	const input = value as Record<string, unknown> | null;
	if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
	const envelope = typeof input.encryptedEnvelopeBase64 === "string" ? input.encryptedEnvelopeBase64 : "";
	if (
		!isUuid(input.secretId) ||
		!Number.isSafeInteger(input.secretVersion) ||
		(input.secretVersion as number) < 1 ||
		typeof input.keyId !== "string" ||
		!KEY_ID.test(input.keyId) ||
		!envelope ||
		envelope.length > 180_000 ||
		!BASE64.test(envelope) ||
		typeof input.envelopeSha256 !== "string" ||
		!SHA256_HEX_PATTERN.test(input.envelopeSha256)
	)
		return undefined;
	return {
		secretId: input.secretId,
		version: input.secretVersion as number,
		keyId: input.keyId,
		envelope,
		envelopeSha256: input.envelopeSha256,
	};
}

function parseJob(input: Record<string, unknown>): Job | undefined {
	const repository = typeof input.githubRepo === "string" ? GITHUB_REPO.exec(input.githubRepo) : null;
	const credential = sealed(input.credential);
	const hookInput = input.hook as Record<string, unknown> | null;
	const hookSealed = hookInput === null ? null : sealed(hookInput);
	const hookUrl = hookInput && typeof hookInput.url === "string" ? hookInput.url : "";
	const hookId = input.githubHookId;
	if (
		input.schema !== "qorpera.github-autosync-job/v1" ||
		(input.action !== "install" && input.action !== "remove") ||
		!repository ||
		!credential ||
		!isUuid(input.companyId) ||
		!isUuid(input.environmentId) ||
		typeof input.keyId !== "string" ||
		!KEY_ID.test(input.keyId) ||
		(hookId !== null && (!Number.isSafeInteger(hookId) || (hookId as number) < 1)) ||
		(hookInput !== null && (!hookSealed || !HOOK_URL.test(hookUrl) || !isUuid(hookInput.hookId)))
	)
		return undefined;
	return {
		syncId: input.syncId as string,
		claim: input.claim as string,
		action: input.action,
		owner: repository[1] as string,
		repository: repository[2] as string,
		githubHookId: hookId as number | null,
		companyId: input.companyId,
		environmentId: input.environmentId,
		keyId: input.keyId,
		credential,
		hook: hookSealed ? { ...hookSealed, url: hookUrl } : null,
	};
}

function parseClaim(value: unknown): { jobs: Array<Job | Held>; settled: number } {
	const claim = value as Record<string, unknown> | null;
	if (
		!claim ||
		typeof claim !== "object" ||
		Object.keys(claim).sort().join() !== "jobs,schema,settled" ||
		claim.schema !== "qorpera.github-autosync-claim/v1" ||
		!Array.isArray(claim.jobs) ||
		claim.jobs.length > CLAIM_LIMIT ||
		!Number.isSafeInteger(claim.settled)
	)
		throw new Error("GitHub auto-sync claim is invalid");
	const jobs: Array<Job | Held> = [];
	for (const item of claim.jobs) {
		const input = item as Record<string, unknown> | null;
		if (!input || typeof input !== "object" || !isUuid(input.syncId) || !isUuid(input.claim)) continue;
		jobs.push(parseJob(input) ?? { syncId: input.syncId, claim: input.claim });
	}
	return { jobs, settled: claim.settled as number };
}

function parseOpening(value: unknown): string {
	const opening = value as Record<string, unknown> | null;
	if (
		!opening ||
		opening.schema !== "qorpera.github-autosync-hook/v1" ||
		!isUuid(opening.hookId) ||
		typeof opening.url !== "string" ||
		!HOOK_URL.test(opening.url)
	)
		throw new Error("GitHub auto-sync hook is invalid");
	return opening.url;
}

function json(response: ConnectorResponse): unknown {
	try {
		return JSON.parse(Buffer.from(response.bytes).toString("utf8")) as unknown;
	} catch {
		return null;
	}
}

/** GitHub's answer to a hook call that did not succeed, as the card says it, or a retry. */
export function gitHubHookRefusal(response: ConnectorResponse): GitHubAutosyncAnswer {
	if (response.status === 401) return refused("needs_github");
	if (response.status === 403) {
		const message = (json(response) as Record<string, unknown> | null)?.message;
		return refused(
			typeof message === "string" && /OAuth App access restrictions/i.test(message)
				? "org_restricted"
				: "not_repo_admin",
		);
	}
	if (response.status === 404) return refused("not_repo_admin");
	return RETRY;
}

/** GitHub's repository hooks, with the company connection's token. */
export class GitHubRepositoryHooks {
	readonly #fetch: typeof fetch;

	constructor(options: { fetch?: typeof fetch } = {}) {
		this.#fetch = options.fetch ?? fetch;
	}

	async #call(
		token: string,
		method: "GET" | "POST" | "PATCH" | "DELETE",
		path: string,
		body: unknown,
		signal: AbortSignal,
	): Promise<ConnectorResponse> {
		return connectorRequest({
			fetch: this.#fetch,
			origin: GITHUB_ORIGIN,
			path,
			method,
			headers: {
				authorization: `Bearer ${token}`,
				accept: "application/vnd.github+json",
				"x-github-api-version": GITHUB_API_VERSION,
				"user-agent": "qorpera-cloud-connector",
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			...(method === "GET" ? { query: { per_page: "100" } } : {}),
			signal,
			deadlineMs: GITHUB_DEADLINE_MS,
			maximumBytes: 512 * 1024,
		});
	}

	/** Adds the hook, or points the one there already (GitHub's id, or the one with this address) at this secret. GitHub
	 * says hello to a new hook by itself; an existing one is asked to. */
	async install(
		token: string,
		owner: string,
		repository: string,
		hook: { url: string; secret: string; githubHookId: number | null },
		signal: AbortSignal,
	): Promise<GitHubAutosyncAnswer> {
		const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/hooks`;
		const config = { url: hook.url, content_type: "json", secret: hook.secret, insecure_ssl: "0" };
		const update = async (id: number): Promise<GitHubAutosyncAnswer | undefined> => {
			const answer = await this.#call(
				token,
				"PATCH",
				`${base}/${id}`,
				{ active: true, events: GITHUB_AUTOSYNC_EVENTS, config },
				signal,
			);
			if (answer.status === 404) return undefined;
			if (answer.status !== 200) return gitHubHookRefusal(answer);
			await this.#call(token, "POST", `${base}/${id}/pings`, undefined, signal).catch(() => undefined);
			return { outcome: "installed", githubHookId: id, refusal: null };
		};
		if (hook.githubHookId !== null) {
			const updated = await update(hook.githubHookId);
			if (updated) return updated;
		}
		const created = await this.#call(
			token,
			"POST",
			base,
			{ name: "web", active: true, events: GITHUB_AUTOSYNC_EVENTS, config },
			signal,
		);
		if (created.status === 201) {
			const id = (json(created) as Record<string, unknown> | null)?.id;
			return Number.isSafeInteger(id) && (id as number) > 0
				? { outcome: "installed", githubHookId: id as number, refusal: null }
				: RETRY;
		}
		if (created.status !== 422) return gitHubHookRefusal(created);
		const listed = await this.#call(token, "GET", base, undefined, signal);
		if (listed.status !== 200) return gitHubHookRefusal(listed);
		const hooks = json(listed);
		const same = Array.isArray(hooks)
			? hooks.find((item) => (item as { config?: { url?: unknown } } | null)?.config?.url === hook.url)
			: undefined;
		const id = (same as { id?: unknown } | undefined)?.id;
		if (!Number.isSafeInteger(id) || (id as number) < 1) return RETRY;
		return (await update(id as number)) ?? RETRY;
	}

	/** Removes GitHub's hook; one GitHub no longer has counts as removed. */
	async remove(
		token: string,
		owner: string,
		repository: string,
		githubHookId: number,
		signal: AbortSignal,
	): Promise<GitHubAutosyncAnswer> {
		const answer = await this.#call(
			token,
			"DELETE",
			`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/hooks/${githubHookId}`,
			undefined,
			signal,
		);
		if (answer.status === 204 || answer.status === 404)
			return { outcome: "removed", githubHookId: null, refusal: null };
		return gitHubHookRefusal(answer);
	}
}

export interface GitHubAutosyncCounts {
	installed: number;
	removed: number;
	refused: number;
	retried: number;
	settled: number;
	failed: number;
}

/** One company authority's GitHub auto-sync installs and removals: claims, does each on GitHub, records the answer.
 * The GitHub token and the hook's secret are opened in memory for that one call and never logged. */
export class CloudGitHubAutosyncs {
	readonly #authority: GitHubAutosyncAuthority;
	readonly #keyring: Pick<CloudSecretKeyring, "use" | "seal" | "has">;
	readonly #hooks: Pick<GitHubRepositoryHooks, "install" | "remove">;
	readonly #random: (bytes: number) => Uint8Array;
	readonly #newId: () => string;

	constructor(options: {
		authority: GitHubAutosyncAuthority;
		keyring: Pick<CloudSecretKeyring, "use" | "seal" | "has">;
		hooks?: Pick<GitHubRepositoryHooks, "install" | "remove">;
		random?: (bytes: number) => Uint8Array;
		newId?: () => string;
	}) {
		this.#authority = options.authority;
		this.#keyring = options.keyring;
		this.#hooks = options.hooks ?? new GitHubRepositoryHooks();
		this.#random = options.random ?? ((bytes) => randomBytes(bytes));
		this.#newId = options.newId ?? randomUUID;
	}

	async pass(signal: AbortSignal): Promise<GitHubAutosyncCounts> {
		const counts: GitHubAutosyncCounts = { installed: 0, removed: 0, refused: 0, retried: 0, settled: 0, failed: 0 };
		for (let round = 0; round < CLAIMS_PER_PASS && !signal.aborted; round += 1) {
			const claim = parseClaim(
				await this.#authority.claimGitHubAutosyncJobs(
					CLAIM_LIMIT,
					AbortSignal.any([signal, AbortSignal.timeout(DATABASE_DEADLINE_MS)]),
				),
			);
			counts.settled += claim.settled;
			for (const job of claim.jobs) {
				if (signal.aborted) break;
				const answer = "action" in job ? await this.#run(job, signal) : RETRY;
				try {
					const result = (await this.#authority.finishGitHubAutosyncJob(
						{ syncId: job.syncId, claim: job.claim, ...answer },
						AbortSignal.timeout(DATABASE_DEADLINE_MS),
					)) as Record<string, unknown> | null;
					if (result?.outcome === "installed") counts.installed += 1;
					else if (result?.outcome === "removed") counts.removed += 1;
					else if (result?.outcome === "refused") counts.refused += 1;
					else if (result?.outcome === "retry") counts.retried += 1;
					else counts.failed += 1;
				} catch {
					counts.failed += 1;
				}
			}
			if (claim.jobs.length === 0) break;
		}
		return counts;
	}

	async #run(job: Job, signal: AbortSignal): Promise<GitHubAutosyncAnswer> {
		try {
			return await this.#open(job.credential, job, async (fields) => {
				const token = Object.hasOwn(fields, "access_token") ? fields.access_token : undefined;
				if (!token) return refused("needs_github");
				if (job.action === "remove")
					return job.githubHookId === null
						? { outcome: "removed", githubHookId: null, refusal: null }
						: this.#hooks.remove(token, job.owner, job.repository, job.githubHookId, signal);
				if (job.hook) {
					const hook = job.hook;
					return this.#open(hook, job, async (hookFields) => {
						const secret = Object.hasOwn(hookFields, EVENT_HOOK_SECRET_FIELD)
							? hookFields[EVENT_HOOK_SECRET_FIELD]
							: undefined;
						if (!secret) return RETRY;
						return this.#hooks.install(
							token,
							job.owner,
							job.repository,
							{ url: hook.url, secret, githubHookId: job.githubHookId },
							signal,
						);
					});
				}
				return this.#openHook(job, token, signal);
			});
		} catch {
			return RETRY;
		}
	}

	async #openHook(job: Job, token: string, signal: AbortSignal): Promise<GitHubAutosyncAnswer> {
		if (!this.#keyring.has(job.keyId)) return RETRY;
		const bytes = this.#random(32);
		if (bytes.byteLength !== 32) throw new Error("GitHub auto-sync secret is malformed");
		const secret = Buffer.from(bytes).toString("hex");
		bytes.fill(0);
		const secretId = this.#newId();
		if (!isUuid(secretId)) throw new Error("GitHub auto-sync secret id is malformed");
		const encryptedEnvelope = this.#keyring.seal(
			{ [EVENT_HOOK_SECRET_FIELD]: secret },
			{ companyId: job.companyId, environmentId: job.environmentId, secretId, version: 1, keyId: job.keyId },
		);
		let url: string;
		try {
			url = parseOpening(
				await this.#authority.openGitHubAutosyncHook(
					{
						syncId: job.syncId,
						claim: job.claim,
						secretId,
						keyId: job.keyId,
						encryptedEnvelope,
						envelopeSha256: createHash("sha256").update(encryptedEnvelope).digest("hex"),
					},
					AbortSignal.any([signal, AbortSignal.timeout(DATABASE_DEADLINE_MS)]),
				),
			);
		} finally {
			encryptedEnvelope.fill(0);
		}
		return this.#hooks.install(
			token,
			job.owner,
			job.repository,
			{ url, secret, githubHookId: job.githubHookId },
			signal,
		);
	}

	async #open<T>(secret: Sealed, job: Job, use: (fields: Readonly<Record<string, string>>) => Promise<T>): Promise<T> {
		const envelope = Buffer.from(secret.envelope, "base64");
		try {
			if (createHash("sha256").update(envelope).digest("hex") !== secret.envelopeSha256)
				throw new Error("GitHub auto-sync envelope is damaged");
			return await this.#keyring.use(
				envelope,
				{
					companyId: job.companyId,
					environmentId: job.environmentId,
					secretId: secret.secretId,
					version: secret.version,
					keyId: secret.keyId,
				},
				use,
			);
		} finally {
			envelope.fill(0);
		}
	}
}

/** Runs one pass and logs what happened, by count only. */
export async function logGitHubAutosyncPass(
	syncs: Pick<CloudGitHubAutosyncs, "pass">,
	signal: AbortSignal,
): Promise<void> {
	try {
		const { installed, removed, refused, retried, settled, failed } = await syncs.pass(signal);
		if (refused > 0 || retried > 0 || failed > 0)
			console.error(
				`GitHub auto-sync: ${installed} installed, ${removed} removed, ${refused} refused, ${retried} offered again, ${settled} settled, ${failed} not recorded.`,
			);
	} catch {
		console.error("GitHub auto-sync: a pass stopped on an error; the next pass tries again.");
	}
}

/** A single-company broker's loop: a pass every five seconds, so Turn on reaches GitHub promptly. */
export class CloudGitHubAutosyncUpkeep {
	readonly #syncs: Pick<CloudGitHubAutosyncs, "pass">;
	readonly #passEveryMs: number;
	readonly #firstPassMs: number;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#running: Promise<void> | undefined;
	readonly #closing = new AbortController();
	#started = false;

	constructor(options: { syncs: Pick<CloudGitHubAutosyncs, "pass">; passEveryMs?: number; firstPassMs?: number }) {
		this.#syncs = options.syncs;
		this.#passEveryMs = options.passEveryMs ?? PASS_EVERY_MS;
		this.#firstPassMs = options.firstPassMs ?? 3000 + Math.floor(Math.random() * this.#passEveryMs);
	}

	start(): void {
		if (this.#started || this.#closing.signal.aborted) return;
		this.#started = true;
		const loop = (): void => {
			if (this.#closing.signal.aborted) return;
			this.#running = withAbortScope(this.#closing.signal, (signal) =>
				logGitHubAutosyncPass(this.#syncs, signal),
			).finally(() => {
				this.#running = undefined;
				if (!this.#closing.signal.aborted) this.#timer = setTimeout(loop, this.#passEveryMs);
			});
		};
		this.#timer = setTimeout(loop, this.#firstPassMs);
	}

	async close(): Promise<void> {
		this.#closing.abort();
		clearTimeout(this.#timer);
		await this.#running;
	}
}
