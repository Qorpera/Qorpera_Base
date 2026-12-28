import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GITHUB_API_VERSION } from "../src/cloud-connector-github.ts";
import {
	CloudGitHubAutosyncs,
	type GitHubAutosyncAuthority,
	GitHubRepositoryHooks,
} from "../src/cloud-github-autosync.ts";
import { CloudSecretKeyring, sealCloudSecretFields } from "../src/cloud-secret-crypto.ts";

const TOKEN = "gho_token-canary-0000000000000000000000";
const COMPANY = "11111111-1111-4111-8111-111111111111";
const ENVIRONMENT = "22222222-2222-4222-8222-222222222222";
const CREDENTIAL = "33333333-3333-4333-8333-333333333333";
const SYNC = "44444444-4444-4444-8444-444444444444";
const CLAIM = "55555555-5555-4555-8555-555555555555";
const HOOK_SECRET_ID = "66666666-6666-4666-8666-666666666666";
const HOOK = "77777777-7777-4777-8777-777777777777";
const HOOK_URL = `https://api.qorpera.test/functions/v1/event-intake/${"a".repeat(43)}`;

interface Call {
	method: string;
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown> | undefined;
}

function github(...answers: Array<{ status: number; body?: unknown } | Error>) {
	const calls: Call[] = [];
	const fetch = vi.fn(async (url: URL | string, init?: RequestInit) => {
		calls.push({
			method: init?.method ?? "GET",
			url: String(url),
			headers: init?.headers as Record<string, string>,
			body: init?.body
				? (JSON.parse(Buffer.from(init.body as Uint8Array).toString("utf8")) as Record<string, unknown>)
				: undefined,
		});
		const answer = answers.shift();
		if (!answer) throw new Error("no answer left");
		if (answer instanceof Error) throw answer;
		return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status });
	});
	return { calls, hooks: new GitHubRepositoryHooks({ fetch: fetch as unknown as typeof globalThis.fetch }) };
}

const signal = () => AbortSignal.timeout(5000);
const install = (hooks: GitHubRepositoryHooks, githubHookId: number | null = null) =>
	hooks.install(TOKEN, "Acme", "Shop", { url: HOOK_URL, secret: "s".repeat(64), githubHookId }, signal());

afterEach(() => {
	vi.restoreAllMocks();
});

describe("GitHub's repository hooks", () => {
	it("adds a hook for pushes, pull requests, reviews and checks, signed with the secret", async () => {
		const { calls, hooks } = github({ status: 201, body: { id: 901, config: { url: HOOK_URL } } });
		expect(await install(hooks)).toEqual({ outcome: "installed", githubHookId: 901, refusal: null });
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ method: "POST", url: "https://api.github.com/repos/Acme/Shop/hooks" });
		expect(calls[0]?.headers).toMatchObject({
			authorization: `Bearer ${TOKEN}`,
			"x-github-api-version": GITHUB_API_VERSION,
			"user-agent": "qorpera-cloud-connector",
		});
		expect(calls[0]?.body).toEqual({
			name: "web",
			active: true,
			events: ["push", "pull_request", "pull_request_review", "check_run", "deployment_status"],
			config: { url: HOOK_URL, content_type: "json", secret: "s".repeat(64), insecure_ssl: "0" },
		});
	});

	it("points a hook GitHub already has at this address to the new secret, and asks it to say hello", async () => {
		const { calls, hooks } = github(
			{
				status: 422,
				body: { message: "Validation Failed", errors: [{ message: "Hook already exists on this repository" }] },
			},
			{
				status: 200,
				body: [
					{ id: 5, config: { url: "https://elsewhere.test/hook" } },
					{ id: 77, config: { url: HOOK_URL } },
				],
			},
			{ status: 200, body: { id: 77 } },
			{ status: 204 },
		);
		expect(await install(hooks)).toEqual({ outcome: "installed", githubHookId: 77, refusal: null });
		expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
			"POST https://api.github.com/repos/Acme/Shop/hooks",
			"GET https://api.github.com/repos/Acme/Shop/hooks?per_page=100",
			"PATCH https://api.github.com/repos/Acme/Shop/hooks/77",
			"POST https://api.github.com/repos/Acme/Shop/hooks/77/pings",
		]);
		expect(calls[2]?.body).toMatchObject({ active: true, config: { url: HOOK_URL, secret: "s".repeat(64) } });
	});

	it("updates the hook it made before, and adds a new one when GitHub no longer has it", async () => {
		const kept = github({ status: 200, body: { id: 31 } }, { status: 204 });
		expect(await install(kept.hooks, 31)).toEqual({ outcome: "installed", githubHookId: 31, refusal: null });
		expect(kept.calls[0]).toMatchObject({ method: "PATCH", url: "https://api.github.com/repos/Acme/Shop/hooks/31" });
		const gone = github({ status: 404, body: { message: "Not Found" } }, { status: 201, body: { id: 32 } });
		expect(await install(gone.hooks, 31)).toEqual({ outcome: "installed", githubHookId: 32, refusal: null });
	});

	it("says plainly why GitHub said no", async () => {
		expect(await install(github({ status: 404, body: { message: "Not Found" } }).hooks)).toEqual({
			outcome: "refused",
			githubHookId: null,
			refusal: "not_repo_admin",
		});
		expect(
			await install(
				github({
					status: 403,
					body: {
						message:
							"Although you appear to have the correct authorization credentials, the `Acme` organization has enabled OAuth App access restrictions, meaning that data access to third-parties is limited.",
					},
				}).hooks,
			),
		).toMatchObject({ outcome: "refused", refusal: "org_restricted" });
		expect(
			await install(github({ status: 403, body: { message: "Must have admin rights to Repository." } }).hooks),
		).toMatchObject({ outcome: "refused", refusal: "not_repo_admin" });
		expect(await install(github({ status: 401, body: { message: "Bad credentials" } }).hooks)).toMatchObject({
			outcome: "refused",
			refusal: "needs_github",
		});
	});

	it("tries again later when GitHub is down", async () => {
		expect(await install(github({ status: 502 }).hooks)).toEqual({
			outcome: "retry",
			githubHookId: null,
			refusal: null,
		});
		expect(await install(github({ status: 503, body: { message: "Unavailable" } }).hooks)).toMatchObject({
			outcome: "retry",
		});
	});

	it("removes the hook, and one GitHub no longer has counts as removed", async () => {
		const done = github({ status: 204 });
		expect(await done.hooks.remove(TOKEN, "Acme", "Shop", 901, signal())).toEqual({
			outcome: "removed",
			githubHookId: null,
			refusal: null,
		});
		expect(done.calls[0]).toMatchObject({
			method: "DELETE",
			url: "https://api.github.com/repos/Acme/Shop/hooks/901",
		});
		expect(await github({ status: 404 }).hooks.remove(TOKEN, "Acme", "Shop", 901, signal())).toMatchObject({
			outcome: "removed",
		});
		expect(await github({ status: 500 }).hooks.remove(TOKEN, "Acme", "Shop", 901, signal())).toMatchObject({
			outcome: "retry",
		});
	});
});

describe("the broker's auto-sync pass", () => {
	const wrappingKey = randomBytes(32);
	const keyring = () => new CloudSecretKeyring({ "company-kek-1": Buffer.from(wrappingKey) });
	const sealed = (secretId: string, fields: Record<string, string>) => {
		const envelope = Buffer.from(
			sealCloudSecretFields(fields, wrappingKey, {
				companyId: COMPANY,
				environmentId: ENVIRONMENT,
				secretId,
				version: 1,
				keyId: "company-kek-1",
			}),
		);
		return {
			secretId,
			secretVersion: 1,
			keyId: "company-kek-1",
			encryptedEnvelopeBase64: envelope.toString("base64"),
			envelopeSha256: createHash("sha256").update(envelope).digest("hex"),
		};
	};
	const job = (overrides: Record<string, unknown> = {}) => ({
		schema: "qorpera.github-autosync-job/v1",
		syncId: SYNC,
		claim: CLAIM,
		action: "install",
		githubRepo: "Acme/Shop",
		githubHookId: null,
		companyId: COMPANY,
		environmentId: ENVIRONMENT,
		keyId: "company-kek-1",
		credential: sealed(CREDENTIAL, { access_token: TOKEN }),
		hook: null,
		...overrides,
	});
	const authority = (jobs: unknown[]) => {
		const claims = [{ schema: "qorpera.github-autosync-claim/v1", jobs, settled: 0 }];
		const opened: Array<Parameters<GitHubAutosyncAuthority["openGitHubAutosyncHook"]>[0]> = [];
		const finished: Array<Parameters<GitHubAutosyncAuthority["finishGitHubAutosyncJob"]>[0]> = [];
		const fake: GitHubAutosyncAuthority = {
			claimGitHubAutosyncJobs: vi.fn(
				async () => claims.shift() ?? { schema: "qorpera.github-autosync-claim/v1", jobs: [], settled: 0 },
			),
			openGitHubAutosyncHook: vi.fn(async (opening) => {
				opened.push({ ...opening, encryptedEnvelope: Buffer.from(opening.encryptedEnvelope) });
				return { schema: "qorpera.github-autosync-hook/v1", hookId: HOOK, url: HOOK_URL };
			}),
			finishGitHubAutosyncJob: vi.fn(async (answer) => {
				finished.push(answer);
				return { outcome: answer.outcome };
			}),
		};
		return { fake, opened, finished };
	};

	it("makes the secret, opens the hook with it sealed, and gives GitHub the same secret", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { fake, opened, finished } = authority([job()]);
		const { calls, hooks } = github({ status: 201, body: { id: 901 } });
		const counts = await new CloudGitHubAutosyncs({
			authority: fake,
			keyring: keyring(),
			hooks,
			newId: () => HOOK_SECRET_ID,
		}).pass(signal());
		expect(counts).toMatchObject({ installed: 1, failed: 0 });
		expect(opened).toHaveLength(1);
		expect(opened[0]).toMatchObject({ syncId: SYNC, claim: CLAIM, secretId: HOOK_SECRET_ID, keyId: "company-kek-1" });
		expect(opened[0]?.envelopeSha256).toBe(createHash("sha256").update(opened[0]!.encryptedEnvelope).digest("hex"));
		const secret = await keyring().use(
			opened[0]!.encryptedEnvelope,
			{
				companyId: COMPANY,
				environmentId: ENVIRONMENT,
				secretId: HOOK_SECRET_ID,
				version: 1,
				keyId: "company-kek-1",
			},
			async (fields) => fields.signing_secret,
		);
		expect(secret).toMatch(/^[0-9a-f]{64}$/);
		expect(calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
		expect(calls[0]?.body).toMatchObject({ config: { url: HOOK_URL, secret } });
		expect(finished).toEqual([
			{ syncId: SYNC, claim: CLAIM, outcome: "installed", githubHookId: 901, refusal: null },
		]);
		expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
	});

	it("gives GitHub the hook's sealed secret when the hook is there already", async () => {
		const { fake, opened, finished } = authority([
			job({ hook: { ...sealed(HOOK_SECRET_ID, { signing_secret: "f".repeat(64) }), hookId: HOOK, url: HOOK_URL } }),
		]);
		const { calls, hooks } = github({ status: 201, body: { id: 902 } });
		await new CloudGitHubAutosyncs({ authority: fake, keyring: keyring(), hooks }).pass(signal());
		expect(opened).toHaveLength(0);
		expect(calls[0]?.body).toMatchObject({ config: { url: HOOK_URL, secret: "f".repeat(64) } });
		expect(finished[0]).toMatchObject({ outcome: "installed", githubHookId: 902 });
	});

	it("removes GitHub's hook, and answers retry when GitHub cannot be reached", async () => {
		const removing = authority([job({ action: "remove", githubHookId: 901 })]);
		const removed = github({ status: 204 });
		await new CloudGitHubAutosyncs({ authority: removing.fake, keyring: keyring(), hooks: removed.hooks }).pass(
			signal(),
		);
		expect(removed.calls[0]).toMatchObject({
			method: "DELETE",
			url: "https://api.github.com/repos/Acme/Shop/hooks/901",
		});
		expect(removing.finished[0]).toMatchObject({ outcome: "removed" });

		const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const down = authority([job()]);
		const unreachable = github(new TypeError("fetch failed"));
		const counts = await new CloudGitHubAutosyncs({
			authority: down.fake,
			keyring: keyring(),
			hooks: unreachable.hooks,
		}).pass(signal());
		expect(down.finished[0]).toEqual({
			syncId: SYNC,
			claim: CLAIM,
			outcome: "retry",
			githubHookId: null,
			refusal: null,
		});
		expect(counts.retried).toBe(1);
		quiet.mockRestore();
	});

	it("leaves a job it cannot read to the database's retry, and a damaged credential too", async () => {
		const { fake, finished } = authority([
			{ syncId: SYNC, claim: CLAIM, schema: "qorpera.github-autosync-job/v1", action: "nonsense" },
		]);
		await new CloudGitHubAutosyncs({ authority: fake, keyring: keyring(), hooks: github().hooks }).pass(signal());
		expect(finished).toEqual([{ syncId: SYNC, claim: CLAIM, outcome: "retry", githubHookId: null, refusal: null }]);
		const damaged = job();
		damaged.credential = { ...damaged.credential, envelopeSha256: "0".repeat(64) };
		const second = authority([damaged]);
		const untouched = github();
		await new CloudGitHubAutosyncs({ authority: second.fake, keyring: keyring(), hooks: untouched.hooks }).pass(
			signal(),
		);
		expect(untouched.calls).toHaveLength(0);
		expect(second.finished[0]).toMatchObject({ outcome: "retry" });
	});
});
