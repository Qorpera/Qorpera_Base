import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	CLAUDE_API_KEY_FIELD,
	type ClaudeKeyCheckAuthority,
	type ClaudeKeyProber,
	ClaudeKeyRefusedError,
	type ClaudeKeyVaultAuthority,
	CloudClaudeKeyChecks,
	CloudClaudeKeyVault,
	claudeKeyHint,
	claudeKeyShapeRefusal,
	isClaudeApiKeyFormat,
	parseClaudeKeyForRun,
	probeClaudeApiKey,
} from "@qorpera/runtime/cloud-claude-key-vault";
import { CloudClaudeLoginRenewer } from "@qorpera/runtime/cloud-claude-login-renewal";
import { type ClaudeLoginRunAuthority, CloudClaudeLoginVault } from "@qorpera/runtime/cloud-claude-login-vault";
import { CLAUDE_LOGIN_FILES_SCHEMA } from "@qorpera/runtime/cloud-model-login-sign-in";
import type { ModelLoginRunBinding } from "@qorpera/runtime/cloud-model-login-vault";
import { CLAUDE_LOGIN_FIELD } from "@qorpera/runtime/cloud-model-login-vault-sign-in";
import {
	CloudSecretBroker,
	PostgresCloudSecretBrokerAuthority,
	PostgresCloudSecretBrokerPrincipal,
} from "@qorpera/runtime/cloud-secret-broker";
import {
	HttpCloudSecretBrokerService,
	openClaudeCredentialForRun,
	openClaudeLoginForRun,
} from "@qorpera/runtime/cloud-secret-broker-http";
import {
	type CloudSecretBrokerCompanies,
	SharedCloudSecretBrokerCompanies,
} from "@qorpera/runtime/cloud-secret-broker-shared";
import { CloudSecretKeyring } from "@qorpera/runtime/cloud-secret-crypto";
import { markCloudVaultDatabaseFailure } from "@qorpera/runtime/cloud-vault-database-failure";
import { afterEach, describe, expect, it, vi } from "vitest";

const CANARY = "CanaryClaudeKey";
const KEY = `sk-ant-api03-${CANARY}_0123456789-${"Ab1".repeat(20)}wxYZ`;
const ORIGIN = "https://app.qorpera.example";
const signal = () => AbortSignal.timeout(5_000);
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const busy = () => markCloudVaultDatabaseFailure(new Error("database away"), "call deadline");

const output: string[] = [];
function captureOutput(): void {
	for (const method of ["log", "info", "warn", "error", "debug"] as const)
		vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
			output.push(args.map(String).join(" "));
		});
	for (const stream of [process.stdout, process.stderr])
		vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => {
			output.push(String(chunk));
			return true;
		});
}
afterEach(() => {
	vi.restoreAllMocks();
	expect(output.join("\n")).not.toContain(CANARY);
	output.length = 0;
});

function binding(): ModelLoginRunBinding {
	return {
		leaseId: randomUUID(),
		runId: randomUUID(),
		jobId: randomUUID(),
		runnerId: randomUUID(),
		assignmentId: randomUUID(),
		credentialCapsuleId: randomUUID(),
		computeIdentityId: randomUUID(),
	};
}

const accepted: ClaudeKeyProber = async () => ({ probe: "accepted", confirmed: true });

function standIn(probe: ClaudeKeyProber = accepted) {
	const keyring = new CloudSecretKeyring({}, { "vault-root-1": randomBytes(32) });
	const row = {
		ticketId: randomUUID(),
		capability: randomBytes(32).toString("hex"),
		profileId: randomUUID(),
		owner: randomUUID(),
		loginId: randomUUID(),
		keyId: "vault-root-1",
		version: 1,
		remaining: 12_500_000 as number | null,
		envelope: undefined as Buffer | undefined,
		hint: "",
		checked: undefined as boolean | undefined,
		refusal: undefined as string | undefined,
	};
	const sent: Uint8Array[] = [];
	const authority: ClaudeKeyVaultAuthority = {
		describeClaudeKeyTicket: vi.fn(async (request) => {
			if (request.ticketId !== row.ticketId || request.capabilitySha256 !== sha(row.capability))
				throw Object.assign(new Error("Claude key ticket is unavailable"), { code: "42501" });
			return {
				schema: "qorpera.claude-key-ticket-description/v1",
				ticketId: row.ticketId,
				profileId: row.profileId,
				ownerUserId: row.owner,
				claudeLoginId: row.loginId,
				keyId: row.keyId,
				expiresAt: new Date(Date.now() + 600_000).toISOString(),
			};
		}),
		completeClaudeKeySave: vi.fn(async (completion) => {
			sent.push(completion.encryptedEnvelope);
			expect(completion.envelopeSha256).toBe(sha(completion.encryptedEnvelope));
			if (row.envelope && sha(row.envelope) !== completion.envelopeSha256)
				throw Object.assign(new Error("Claude key ticket is spent"), { code: "42501" });
			row.envelope = Buffer.from(completion.encryptedEnvelope);
			row.hint = completion.keyHint;
			row.checked = completion.checked;
			return { schema: "qorpera.claude-key-saved/v1", loginId: row.loginId, keyHint: row.hint };
		}),
	};
	const openAnswer = (): Record<string, unknown> => {
		if (row.refusal) return { schema: "qorpera.claude-login-for-run/v1", state: "refused", reason: row.refusal };
		if (!row.envelope) throw new Error("no key");
		return {
			schema: "qorpera.claude-login-for-run/v1",
			state: "open",
			claudeLoginId: row.loginId,
			ownerUserId: row.owner,
			keyId: row.keyId,
			version: row.version,
			envelopeSha256: sha(row.envelope),
			encryptedEnvelopeBase64: row.envelope.toString("base64"),
			kind: "api_key",
			remainingMicrousd: row.remaining,
		};
	};
	const runAuthority: ClaudeLoginRunAuthority = {
		openClaudeLoginForRun: vi.fn(async (_binding, _signal, knownVersion) =>
			!row.refusal && knownVersion === row.version
				? {
						schema: "qorpera.claude-login-for-run/v1",
						state: "current",
						claudeLoginId: row.loginId,
						version: row.version,
					}
				: openAnswer(),
		),
		openClaudeLoginForSealBack: vi.fn(async () => openAnswer()),
		sealClaudeLoginBack: vi.fn(async () => {
			throw new Error("a key is never sealed back");
		}),
	};
	const vault = new CloudClaudeKeyVault({ authority, keyring, probe });
	const save = (apiKey = KEY) =>
		vault.saveFromTicket({ ticketId: row.ticketId, capability: row.capability, apiKey }, signal());
	return { keyring, row, sent, authority, openAnswer, runAuthority, vault, save };
}

async function reasonOf(work: Promise<unknown>): Promise<string> {
	const error = await work.then(
		() => undefined,
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(ClaudeKeyRefusedError);
	expect(String(error)).not.toContain(CANARY);
	return (error as ClaudeKeyRefusedError).reason;
}

const NO_DATA_KEPT = "In order to access this model, your organization or workspace must have data retention enabled.";

describe("the shape of a Claude API key", () => {
	it("takes a developer key and names what it refuses", () => {
		expect(claudeKeyShapeRefusal(KEY)).toBeNull();
		expect(isClaudeApiKeyFormat(KEY)).toBe(true);
		const body = "Ab1".repeat(20);
		for (const kind of ["admin01", "admin", "api01", "oat01", "ort01", "api04", "something"])
			expect(claudeKeyShapeRefusal(`sk-ant-${kind}-${body}`)).toBe("wrong_kind");
		for (const text of [
			"",
			"hello",
			`sk-${body}`,
			`AIza${body}`,
			"sk-ant-api03-short",
			`sk-ant-api03-${body} x`,
			`sk-ant-api03-${body}\n${body}`,
			`${KEY}é`,
			`sk-ant-api03-${"a".repeat(5_000)}`,
		])
			expect(claudeKeyShapeRefusal(text)).toBe("not_a_key");
		expect(claudeKeyHint(KEY)).toBe("…wxYZ");
		expect(() => claudeKeyHint("sk-ant-admin01-abc")).toThrow("Claude API key is invalid");
	});
});

describe("the one free call to Anthropic", () => {
	const answering = (status: number, body: unknown = {}) =>
		vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(body, { status }));
	const error = (type: string, message: string) => ({ type: "error", error: { type, message } });

	it("counts the tokens of one word, with the key in its header alone", async () => {
		const fetcher = answering(200, { input_tokens: 8 });
		expect(await probeClaudeApiKey(KEY, signal(), { fetch: fetcher as typeof fetch })).toEqual({
			probe: "accepted",
			confirmed: true,
		});
		expect(fetcher).toHaveBeenCalledTimes(1);
		const [url, init] = fetcher.mock.calls[0]!;
		expect(url).toBe("https://api.anthropic.com/v1/messages/count_tokens");
		expect(init).toMatchObject({
			method: "POST",
			redirect: "error",
			headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": KEY },
		});
		expect(JSON.parse(String(init?.body))).toEqual({
			model: "claude-opus-5-6",
			messages: [{ role: "user", content: "Hello" }],
		});
	});

	it.each([
		[401, error("authentication_error", "API key is invalid."), "not_accepted", true],
		[401, "<html>proxy</html>", "not_accepted", false],
		[
			400,
			error(
				"invalid_request_error",
				"This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header.",
			),
			"needs_workspace",
			true,
		],
		[403, error("permission_error", "no permission"), "no_model", true],
		[400, error("invalid_request_error", NO_DATA_KEPT), "model_not_allowed", true],
		[404, error("not_found_error", "no such page"), "no_model", true],
		[404, error("not_found_error", "model: claude-opus-5-6"), "model_not_allowed", true],
		[403, error("permission_error", "model: claude-opus-5-6"), "model_not_allowed", true],
		[400, error("invalid_request_error", "You have reached your specified API usage limits."), "unclear", false],
		[402, error("billing_error", "credit"), "unclear", false],
		[429, error("rate_limit_error", "slow down"), "unclear", false],
		[500, error("api_error", "x"), "unclear", false],
		[529, error("overloaded_error", "x"), "unclear", false],
		[204, undefined, "unclear", false],
	] as const)("reads %i as what it proves (%j)", async (status, body, probe, confirmed) => {
		const fetcher = async () => (status === 204 ? new Response(null, { status }) : Response.json(body, { status }));
		expect(await probeClaudeApiKey(KEY, signal(), { fetch: fetcher as typeof fetch })).toEqual({ probe, confirmed });
	});

	it("takes a network fault, an endless answer and a slow Anthropic as unclear, and never repeats their words", async () => {
		captureOutput();
		const failing = async () => {
			throw new Error(`bad header ${KEY}`);
		};
		expect(await probeClaudeApiKey(KEY, signal(), { fetch: failing as typeof fetch })).toEqual({
			probe: "unclear",
			confirmed: false,
		});
		const endless = async () =>
			new Response(
				new ReadableStream({ pull: (controller) => controller.enqueue(new Uint8Array(4096).fill(0x20)) }),
				{ status: 400 },
			);
		expect((await probeClaudeApiKey(KEY, signal(), { fetch: endless as typeof fetch })).probe).toBe("unclear");
		const slow = (_url: unknown, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new Error(`gave up on ${KEY}`)), { once: true });
			});
		expect((await probeClaudeApiKey(KEY, signal(), { fetch: slow as typeof fetch, deadlineMs: 20 })).probe).toBe(
			"unclear",
		);
		const stopped = new AbortController();
		const stopping = probeClaudeApiKey(KEY, stopped.signal, { fetch: slow as typeof fetch });
		stopped.abort(new Error("the vault stops"));
		await expect(stopping).rejects.toThrow("the vault stops");
	});
});

describe("saving a key", () => {
	it("seals it under the member's key as version 1 with one field, sends the hint only, and wipes the envelope", async () => {
		captureOutput();
		const f = standIn();
		expect(await f.save(`  ${KEY}\n`)).toEqual({
			schema: "qorpera.claude-key-saved/v1",
			loginId: f.row.loginId,
			keyHint: "…wxYZ",
			checked: true,
		});
		const fields = await f.keyring.useMember(
			f.row.envelope as Buffer,
			{ memberId: f.row.owner, loginId: f.row.loginId, version: 1, keyId: f.row.keyId },
			async (value) => ({ ...value }),
		);
		expect(fields).toEqual({ [CLAUDE_API_KEY_FIELD]: KEY });
		expect(CLAUDE_API_KEY_FIELD).toBe("anthropic_api_key");
		const { encryptedEnvelope, ...clear } = vi.mocked(f.authority.completeClaudeKeySave).mock.calls[0]![0];
		expect(JSON.stringify(clear)).not.toContain(CANARY);
		expect(encryptedEnvelope.every((byte) => byte === 0)).toBe(true);
		expect(clear).toEqual({
			ticketId: f.row.ticketId,
			capabilitySha256: sha(f.row.capability),
			keyId: "vault-root-1",
			envelopeSha256: sha(f.row.envelope as Buffer),
			keyHint: "…wxYZ",
			checked: true,
		});
	});

	it("refuses a wrong shape before the database, and a wrong ticket before Anthropic", async () => {
		captureOutput();
		const probe = vi.fn(accepted);
		const f = standIn(probe);
		expect(await reasonOf(f.save(`sk-ant-admin01-${CANARY}${"a".repeat(30)}`))).toBe("wrong_kind");
		expect(await reasonOf(f.save(`sk-ant-oat01-${CANARY}${"a".repeat(30)}`))).toBe("wrong_kind");
		expect(await reasonOf(f.save(CANARY))).toBe("not_a_key");
		expect(f.authority.describeClaudeKeyTicket).not.toHaveBeenCalled();
		await expect(
			f.vault.saveFromTicket({ ticketId: randomUUID(), capability: f.row.capability, apiKey: KEY }, signal()),
		).rejects.toThrow("Claude key ticket is unavailable");
		expect(probe).not.toHaveBeenCalled();
	});

	it.each(["not_accepted", "needs_workspace", "no_model", "model_not_allowed"] as const)(
		"saves nothing when the call says %s",
		async (probe) => {
			captureOutput();
			const f = standIn(async () => ({ probe, confirmed: false }));
			expect(await reasonOf(f.save())).toBe(probe);
			expect(f.authority.completeClaudeKeySave).not.toHaveBeenCalled();
		},
	);

	it("saves a key it could not check, and says so", async () => {
		const f = standIn(async () => ({ probe: "unclear", confirmed: false }));
		expect(await f.save()).toMatchObject({ checked: false });
		expect(f.row.checked).toBe(false);
	});

	it("asks again with the same envelope when the save's answer is lost, and never after a refusal", async () => {
		captureOutput();
		const f = standIn();
		const real = vi.mocked(f.authority.completeClaudeKeySave).getMockImplementation()!;
		vi.mocked(f.authority.completeClaudeKeySave).mockImplementationOnce(async (completion, scope) => {
			await real(completion, scope);
			throw busy();
		});
		expect(await f.save()).toMatchObject({ loginId: f.row.loginId, checked: true });
		expect(f.authority.completeClaudeKeySave).toHaveBeenCalledTimes(2);
		expect(f.sent[0]).toBe(f.sent[1]);
		expect(f.sent.every((bytes) => bytes.every((byte) => byte === 0))).toBe(true);

		const refused = standIn();
		vi.mocked(refused.authority.completeClaudeKeySave).mockRejectedValue(
			markCloudVaultDatabaseFailure(Object.assign(new Error("no"), { code: "42501", severity: "ERROR" })),
		);
		await expect(refused.save()).rejects.toThrow("no");
		expect(refused.authority.completeClaudeKeySave).toHaveBeenCalledTimes(1);

		const away = standIn();
		vi.mocked(away.authority.completeClaudeKeySave).mockImplementation(async (completion) => {
			away.sent.push(completion.encryptedEnvelope);
			throw busy();
		});
		await expect(away.save()).rejects.toThrow("database away");
		expect(away.authority.completeClaudeKeySave).toHaveBeenCalledTimes(3);
		expect(away.sent[0]?.every((byte) => byte === 0)).toBe(true);
	});

	it("reads both database answers strictly", async () => {
		captureOutput();
		const probe = vi.fn(accepted);
		const f = standIn(probe);
		const described = (await f.authority.describeClaudeKeyTicket(
			{ ticketId: f.row.ticketId, capabilitySha256: sha(f.row.capability) },
			signal(),
		)) as Record<string, unknown>;
		const { expiresAt: _expiresAt, ...short } = described;
		for (const answer of [
			null,
			short,
			{ ...described, extra: 1 },
			{ ...described, schema: "qorpera.gemini-key-ticket-description/v1" },
			{ ...described, ticketId: randomUUID() },
			{ ...described, ownerUserId: "someone" },
			{ ...described, claudeLoginId: null },
			{ ...described, profileId: 1 },
			{ ...described, keyId: "../x" },
			{ ...described, keyId: "vault-root-9" },
			{ ...described, expiresAt: "soon" },
		]) {
			vi.mocked(f.authority.describeClaudeKeyTicket).mockResolvedValueOnce(answer);
			await expect(f.save()).rejects.toThrow();
		}
		expect(probe).not.toHaveBeenCalled();
		const saved = { schema: "qorpera.claude-key-saved/v1", loginId: f.row.loginId, keyHint: "…wxYZ" };
		for (const answer of [
			undefined,
			{ ...saved, checked: true },
			{ ...saved, loginId: randomUUID() },
			{ ...saved, keyHint: KEY },
			{ ...saved, keyHint: "…abcd" },
			{ ...saved, schema: "x" },
		]) {
			vi.mocked(f.authority.completeClaudeKeySave).mockResolvedValueOnce(answer);
			await expect(f.save()).rejects.toThrow("Claude key save");
		}
	});
});

describe("opening a key for a run", () => {
	async function opened(
		options: { renewer?: ConstructorParameters<typeof CloudClaudeLoginVault>[0]["renewer"] } = {},
	) {
		const f = standIn();
		await f.save();
		const login = new CloudClaudeLoginVault({ authority: f.runAuthority, keyring: f.keyring, ...options });
		return { ...f, login };
	}

	it("answers a key in its own shape, never the login's, and asks no renewal for it", async () => {
		captureOutput();
		const checkForRun = vi.fn(async () => "reopen" as const);
		const f = await opened({ renewer: { checkForRun } });
		for (const remaining of [12_500_000, 0, null]) {
			f.row.remaining = remaining;
			expect(await f.login.open({ binding: binding() }, signal())).toEqual({
				schema: "qorpera.claude-key-for-run/v1",
				state: "open",
				claudeLoginId: f.row.loginId,
				version: 1,
				apiKey: KEY,
				remainingMicrousd: remaining,
			});
		}
		expect(await f.login.open({ binding: binding(), knownVersion: 7 }, signal())).toMatchObject({ apiKey: KEY });
		expect(checkForRun).not.toHaveBeenCalled();
	});

	it("answers a poll and a refusal as for a plan login, also when the database refuses to renew a key", async () => {
		captureOutput();
		const f = await opened();
		const refuse = async () => {
			throw Object.assign(new Error("a key is never renewed"), { code: "42501" });
		};
		const login = new CloudClaudeLoginVault({
			authority: f.runAuthority,
			keyring: f.keyring,
			renewer: new CloudClaudeLoginRenewer({
				authority: {
					takeClaudeLoginRenewal: refuse,
					takeIdleClaudeLoginRenewal: refuse,
					commitClaudeLoginRenewal: refuse,
					releaseClaudeLoginRenewal: refuse,
				},
				checker: { checkClaudeLogin: refuse },
				keyring: f.keyring,
			}),
		});
		expect(await login.open({ binding: binding(), knownVersion: 1 }, signal())).toEqual({
			schema: "qorpera.claude-login-files-for-run/v1",
			state: "current",
			claudeLoginId: f.row.loginId,
			version: 1,
		});
		f.row.refusal = "SIGNED_OUT";
		expect(await login.open({ binding: binding(), knownVersion: 1 }, signal())).toEqual({
			schema: "qorpera.claude-login-files-for-run/v1",
			state: "refused",
			reason: "SIGNED_OUT",
		});
	});

	it("refuses every answer that is not exactly a key's", async () => {
		captureOutput();
		const f = await opened();
		const good = f.openAnswer();
		const { remainingMicrousd: _remaining, ...withoutRemaining } = good;
		const { kind: _kind, ...withoutKind } = good;
		for (const answer of [
			withoutRemaining,
			withoutKind,
			{ ...good, extra: 1 },
			{ ...good, kind: "plan" },
			{ ...good, kind: null },
			{ ...good, state: "current" },
			{ ...good, schema: "qorpera.claude-key-for-run/v1" },
			{ ...good, remainingMicrousd: -1 },
			{ ...good, remainingMicrousd: 1.5 },
			{ ...good, remainingMicrousd: "5" },
			{ ...good, version: 0 },
			{ ...good, ownerUserId: randomUUID() },
			{ ...good, claudeLoginId: randomUUID() },
			{ ...good, keyId: "vault-root-9" },
			{ ...good, envelopeSha256: "0".repeat(64) },
			{ ...good, encryptedEnvelopeBase64: "" },
		]) {
			vi.mocked(f.runAuthority.openClaudeLoginForRun).mockResolvedValueOnce(answer);
			await expect(f.login.open({ binding: binding() }, signal())).rejects.toThrow();
		}
		expect(await f.login.open({ binding: binding() }, signal())).toMatchObject({ apiKey: KEY });
	});

	it("never takes a plan's envelope for a key's or a key's for a plan's, and seals no key back", async () => {
		captureOutput();
		const f = await opened();
		const identity = { memberId: f.row.owner, loginId: f.row.loginId, version: 1, keyId: f.row.keyId };
		const keyEnvelope = f.row.envelope as Buffer;
		const files = { ".credentials.json": Buffer.from("{}").toString("base64") };
		const planFile = JSON.stringify({ schema: CLAUDE_LOGIN_FILES_SCHEMA, files });
		const envelopes: Record<string, string>[] = [
			{ [CLAUDE_LOGIN_FIELD]: planFile },
			{ [CLAUDE_LOGIN_FIELD]: planFile, [CLAUDE_API_KEY_FIELD]: KEY },
			{ [CLAUDE_API_KEY_FIELD]: `sk-ant-oat01-${"a".repeat(40)}` },
		];
		for (const fields of envelopes) {
			f.row.envelope = Buffer.from(f.keyring.sealMember(fields, identity));
			await expect(f.login.open({ binding: binding() }, signal())).rejects.toThrow("another kind of login");
		}
		f.row.envelope = keyEnvelope;
		const { kind: _kind, remainingMicrousd: _remaining, ...asPlan } = f.openAnswer();
		vi.mocked(f.runAuthority.openClaudeLoginForRun).mockResolvedValueOnce(asPlan);
		await expect(f.login.open({ binding: binding() }, signal())).rejects.toThrow("another kind of login");
		await expect(
			f.login.sealBack(
				{
					binding: binding(),
					claudeLoginId: f.row.loginId,
					baseVersion: 1,
					baseEnvelopeSha256: sha(keyEnvelope),
					files,
				},
				signal(),
			),
		).rejects.toThrow("Claude login seal-back is invalid");
		expect(f.runAuthority.sealClaudeLoginBack).not.toHaveBeenCalled();
	});
});

describe("the vault's routes", () => {
	async function served(probe: ClaudeKeyProber = accepted, withKeys = true) {
		const f = standIn(probe);
		const refuse = async () => {
			throw new Error("not in this test");
		};
		const companyId = f.row.profileId;
		const companies: CloudSecretBrokerCompanies = {
			resolve: async (id) =>
				id === companyId
					? {
							companyId,
							broker: new CloudSecretBroker({
								authority: {
									describeCapture: refuse,
									completeCapture: refuse,
									authorizeOperation: refuse,
									authorizeRepositoryCredential: refuse,
								},
								keyring: f.keyring,
								adapters: [],
							}),
							modelLogins: {} as never,
							modelLoginSignIns: undefined,
							modelLoginUsage: {} as never,
							claudeLogins: new CloudClaudeLoginVault({ authority: f.runAuthority, keyring: f.keyring }),
							...(withKeys ? { claudeKeys: f.vault } : {}),
						}
					: undefined,
			signingIn: () => undefined,
		};
		const runtimeToken = randomBytes(32).toString("base64url");
		const service = new HttpCloudSecretBrokerService(companies, runtimeToken, {
			memberOrigins: [ORIGIN],
			proveBinding: async () => undefined,
		});
		const port = await service.start();
		const run = binding();
		const base = `http://127.0.0.1:${port}`;
		const post = (
			body: unknown,
			options: { company?: string; ticket?: string; origin?: string; method?: string } = {},
		) =>
			fetch(`${base}/v1/claude-keys/${options.ticket ?? f.row.ticketId}?company=${options.company ?? companyId}`, {
				method: options.method ?? "POST",
				headers: { origin: options.origin ?? ORIGIN, "content-type": "application/json" },
				...(options.method === "OPTIONS" ? {} : { body: JSON.stringify(body) }),
			});
		return {
			...f,
			service,
			post,
			run,
			request: { schema: "qorpera.claude-key-save-request/v1", capability: f.row.capability, apiKey: KEY },
			client: {
				origin: base,
				runtimeToken,
				companyId,
				holder: () => `job.${run.jobId}.${randomBytes(32).toString("base64url")}`,
				allowLoopback: true,
			},
		};
	}

	it("saves from the member's page and opens for a proven run", async () => {
		captureOutput();
		const f = await served();
		try {
			expect((await f.post(undefined, { method: "OPTIONS" })).status).toBe(204);
			const saved = await f.post(f.request);
			expect(saved.status).toBe(200);
			expect(saved.headers.get("access-control-allow-origin")).toBe(ORIGIN);
			expect(saved.headers.get("cache-control")).toBe("no-store");
			expect(await saved.text()).toBe(
				`{"schema":"qorpera.claude-key-saved/v1","loginId":"${f.row.loginId}","keyHint":"…wxYZ","checked":true}`,
			);
			expect(await openClaudeCredentialForRun(f.client, f.run, signal())).toEqual({
				claudeLoginId: f.row.loginId,
				version: 1,
				apiKey: KEY,
				remainingMicrousd: 12_500_000,
			});
			expect(await openClaudeCredentialForRun(f.client, f.run, signal(), 1)).toEqual({
				current: true,
				claudeLoginId: f.row.loginId,
				version: 1,
			});
			const refusal = await openClaudeLoginForRun(f.client, f.run, signal()).catch((error: unknown) => error);
			expect(String(refusal)).toBe("Error: Claude login is an API key, which this caller does not take");
			f.row.refusal = "NOT_OPEN";
			expect(await openClaudeCredentialForRun(f.client, f.run, signal())).toEqual({ refused: "NOT_OPEN" });
		} finally {
			await f.service.close();
		}
	});

	it("names each refusal with 422 and nothing of the key, and a malformed key needs no ticket", async () => {
		captureOutput();
		let reason: "not_accepted" | "needs_workspace" | "no_model" | "model_not_allowed" = "not_accepted";
		const f = await served(async () => ({ probe: reason, confirmed: true }));
		try {
			const answer = async (body: unknown, options: Parameters<typeof f.post>[1] = {}) => {
				const reply = await f.post(body, options);
				return `${reply.status} ${await reply.text()}`;
			};
			const refused = (name: string) => `422 {"schema":"qorpera.claude-key-refused/v1","reason":"${name}"}`;
			for (reason of ["not_accepted", "needs_workspace", "no_model", "model_not_allowed"] as const)
				expect(await answer(f.request)).toBe(refused(reason));
			const ticket = randomUUID();
			expect(await answer({ ...f.request, apiKey: "not-a-key" }, { ticket })).toBe(refused("not_a_key"));
			expect(await answer({ ...f.request, apiKey: "" }, { ticket })).toBe(refused("not_a_key"));
			expect(await answer({ ...f.request, apiKey: `sk-ant-admin01-${"a".repeat(40)}` }, { ticket })).toBe(
				refused("wrong_kind"),
			);
			const unavailable = '403 {"schema":"qorpera.cloud-secret-error/v1","error":"unavailable"}';
			for (const body of [
				{ ...f.request, extra: KEY },
				{ ...f.request, schema: "qorpera.gemini-key-save-request/v1" },
				{ ...f.request, capability: "short" },
				{ ...f.request, apiKey: [KEY] },
				{ capability: f.row.capability, apiKey: KEY },
				KEY,
			])
				expect(await answer(body)).toBe(unavailable);
			expect(await answer(f.request, { ticket })).toBe(unavailable);
			expect(await answer(f.request, { origin: "https://elsewhere.example" })).toBe(unavailable);
			expect(await answer(f.request, { company: randomUUID() })).toMatch(/^404 /);
			expect(f.authority.completeClaudeKeySave).not.toHaveBeenCalled();
		} finally {
			await f.service.close();
		}
	});

	it("answers busy when the database is away, and not found where no keys are kept", async () => {
		captureOutput();
		const f = await served();
		vi.mocked(f.authority.describeClaudeKeyTicket).mockRejectedValueOnce(busy());
		const without = await served(accepted, false);
		try {
			expect((await f.post(f.request)).status).toBe(503);
			expect((await without.post(without.request)).status).toBe(404);
		} finally {
			await f.service.close();
			await without.service.close();
		}
	});

	it("reads the vault's answer strictly on the run host", () => {
		const good = {
			schema: "qorpera.claude-key-for-run/v1",
			state: "open",
			claudeLoginId: randomUUID(),
			version: 1,
			apiKey: KEY,
			remainingMicrousd: null,
		};
		expect(parseClaudeKeyForRun(good)).toEqual({
			claudeLoginId: good.claudeLoginId,
			version: 1,
			apiKey: KEY,
			remainingMicrousd: null,
		});
		const { remainingMicrousd: _remaining, ...short } = good;
		for (const answer of [
			short,
			{ ...good, extra: 1 },
			{ ...good, state: "current" },
			{ ...good, schema: "qorpera.claude-login-files-for-run/v1" },
			{ ...good, claudeLoginId: "x" },
			{ ...good, version: "1" },
			{ ...good, apiKey: `sk-ant-oat01-${CANARY}${"a".repeat(30)}` },
			{ ...good, remainingMicrousd: -1 },
			{ ...good, remainingMicrousd: 0.5 },
		]) {
			let thrown = "";
			try {
				parseClaudeKeyForRun(answer);
			} catch (error) {
				thrown = String(error);
			}
			expect(thrown).toContain("Claude API key");
			expect(thrown).not.toContain(CANARY);
		}
	});
});

describe("checking a refused key", () => {
	function waiting(probe: ClaudeKeyProber, count = 1) {
		const f = standIn();
		const finished: { claudeLoginId: string; token: string; outcome: string }[] = [];
		const checks = Array.from({ length: count }, () => {
			const loginId = randomUUID();
			const envelope = Buffer.from(
				f.keyring.sealMember(
					{ [CLAUDE_API_KEY_FIELD]: KEY },
					{ memberId: f.row.owner, loginId, version: 1, keyId: f.row.keyId },
				),
			);
			return {
				claudeLoginId: loginId,
				ownerUserId: f.row.owner,
				keyId: f.row.keyId,
				version: 1,
				envelopeSha256: sha(envelope),
				encryptedEnvelopeBase64: envelope.toString("base64"),
				token: randomUUID(),
			} as Record<string, unknown>;
		});
		const expected = checks.map((check) => ({ claudeLoginId: check.claudeLoginId, token: check.token }));
		const authority: ClaudeKeyCheckAuthority = {
			takeClaudeKeyCheck: vi.fn(async () => ({
				schema: "qorpera.claude-key-check/v1",
				check: checks.shift() ?? null,
			})),
			finishClaudeKeyCheck: vi.fn(async (finish) => {
				finished.push(finish);
				return { schema: "qorpera.claude-key-check-done/v1", state: "released" };
			}),
		};
		const passes = new CloudClaudeKeyChecks({ authority, keyring: f.keyring, probe });
		return { ...f, checks, expected, finished, checkAuthority: authority, passes };
	}

	it.each([
		["accepted", true, "ok"],
		["not_accepted", true, "refused"],
		["not_accepted", false, "unknown"],
		["needs_workspace", true, "unknown"],
		["no_model", true, "unknown"],
		["model_not_allowed", true, "unknown"],
		["unclear", false, "unknown"],
	] as const)("takes %s (confirmed %s) as %s", async (probe, confirmed, outcome) => {
		const f = waiting(async (apiKey) => {
			expect(apiKey).toBe(KEY);
			return { probe, confirmed };
		});
		expect(await f.passes.pass(signal())).toBe(1);
		expect(f.finished).toEqual([{ ...f.expected[0], outcome }]);
	});

	it("never takes a fault for a refusal, and goes on to the next key", async () => {
		captureOutput();
		let calls = 0;
		const f = waiting(async () => {
			calls += 1;
			if (calls === 1) throw new Error(`fault with ${KEY}`);
			return { probe: "accepted", confirmed: true };
		}, 4);
		f.checks[1]!.ownerUserId = randomUUID();
		vi.mocked(f.checkAuthority.finishClaudeKeyCheck).mockImplementationOnce(async (finish) => {
			f.finished.push(finish);
			throw new Error(`lost ${KEY}`);
		});
		expect(await f.passes.pass(signal())).toBe(4);
		expect(f.finished.map((finish) => finish.outcome)).toEqual(["unknown", "unknown", "ok", "ok"]);
		expect(output.join("\n")).toContain("its outcome was not recorded (class: other)");
	});

	it("reads what it takes strictly, and takes a few keys in one pass", async () => {
		captureOutput();
		const many = waiting(accepted, 12);
		expect(await many.passes.pass(signal())).toBe(8);
		const probe = vi.fn(accepted);
		const f = waiting(probe);
		const [check] = f.checks;
		const { token: _token, ...short } = check!;
		for (const answer of [
			null,
			{ schema: "qorpera.claude-key-check/v1" },
			{ schema: "qorpera.claude-login-renewal/v1", check },
			{ schema: "qorpera.claude-key-check/v1", check, extra: 1 },
			{ schema: "qorpera.claude-key-check/v1", check: short },
			{ schema: "qorpera.claude-key-check/v1", check: { ...check, kind: "api_key" } },
			{ schema: "qorpera.claude-key-check/v1", check: { ...check, token: "x" } },
			{ schema: "qorpera.claude-key-check/v1", check: { ...check, envelopeSha256: "0".repeat(64) } },
		]) {
			vi.mocked(f.checkAuthority.takeClaudeKeyCheck).mockResolvedValueOnce(answer);
			await expect(f.passes.pass(signal())).rejects.toThrow("Claude key check");
		}
		expect(probe).not.toHaveBeenCalled();
		expect(f.finished).toEqual([]);
	});

	it("runs apart from the renewals: neither a hanging nor a failing key check holds a real login's renewal", async () => {
		captureOutput();
		const f = standIn();
		const renewals: string[] = [];
		let takes = 0;
		let release: (() => void) | undefined;
		const principal = {
			companies: async () => ({
				schema: "qorpera.broker-principal-companies/v1",
				keyId: "vault-root-1",
				registered: [],
				unregistered: [],
			}),
			register: async () => undefined,
			authority: () => ({}) as never,
			eventVerificationsDue: async () => ({}),
			bankSyncsDue: async () => ({}),
			digitalPostSyncsDue: async () => ({}),
			takeClaudeLoginRenewal: async () => ({ schema: "qorpera.claude-login-renewal/v1", renewal: null }),
			takeIdleClaudeLoginRenewal: async () => {
				renewals.push("idle");
				return { schema: "qorpera.claude-login-renewal/v1", renewal: null };
			},
			commitClaudeLoginRenewal: async () => ({}),
			releaseClaudeLoginRenewal: async () => ({}),
			takeClaudeKeyCheck: async () => {
				takes += 1;
				if (takes > 1) throw new Error(`fault ${KEY}`);
				await new Promise<void>((resolve) => {
					release = resolve;
				});
				return { schema: "qorpera.claude-key-check/v1", check: null };
			},
			finishClaudeKeyCheck: async () => ({}),
		};
		const companies = new SharedCloudSecretBrokerCompanies({
			principal: principal as never,
			keyring: f.keyring,
			adapters: [],
			helper: {
				renew: async () => ({ outcome: "transient" as const, reason: "unused" }),
				beginSignIn: async () => ({ status: "preparing" as const }),
				readSignIn: async () => ({ status: "unknown" as const }),
				listCompletedSignIns: async () => [],
				finishSignIn: async () => undefined,
				checkClaudeLogin: async () => ({ outcome: "unchanged" as const }),
			},
		});
		const checking = companies.checkClaudeKeys();
		await companies.upkeep();
		expect(renewals).toEqual(["idle"]);
		expect(takes).toBe(1);
		release?.();
		await checking;
		await expect(companies.checkClaudeKeys()).rejects.toThrow();
		await companies.upkeep();
		expect(renewals).toEqual(["idle", "idle"]);

		vi.useFakeTimers();
		try {
			companies.start();
			await vi.advanceTimersByTimeAsync(75_000);
			expect(takes).toBeGreaterThan(2);
			expect(output.join("\n")).toContain("a background pass failed (class: other)");
			await companies.close();
		} finally {
			vi.useRealTimers();
		}
		const after = takes;
		await companies.checkClaudeKeys();
		expect(takes).toBe(after);
	});
});

describe("the database calls", () => {
	it("name step 6's functions with their arguments in order", async () => {
		const queries: { text: string; values: readonly unknown[] }[] = [];
		const database = {
			async query<Row extends Record<string, unknown>>(text: string, values: readonly unknown[]) {
				queries.push({ text, values });
				return { rowCount: 1, rows: [{ result: null } as unknown as Row] };
			},
		};
		const authorityId = randomUUID();
		const authority = new PostgresCloudSecretBrokerAuthority({
			database,
			brokerAuthorityId: authorityId,
			brokerCapability: randomBytes(32).toString("base64url"),
		});
		const ticketId = randomUUID();
		const capabilitySha256 = "a".repeat(64);
		await authority.describeClaudeKeyTicket({ ticketId, capabilitySha256 }, signal());
		await authority.completeClaudeKeySave(
			{
				ticketId,
				capabilitySha256,
				keyId: "vault-root-1",
				encryptedEnvelope: Buffer.from("sealed"),
				envelopeSha256: "b".repeat(64),
				keyHint: "…wxYZ",
				checked: false,
			},
			signal(),
		);
		const principalId = randomUUID();
		const principal = new PostgresCloudSecretBrokerPrincipal({
			database,
			principalId,
			principalSecret: randomBytes(32).toString("base64url"),
		});
		const claudeLoginId = randomUUID();
		const token = randomUUID();
		await principal.takeClaudeKeyCheck(signal());
		await principal.finishClaudeKeyCheck({ claudeLoginId, token, outcome: "refused" }, signal());
		const own = queries[0]?.values[1];
		const principals = queries[2]?.values[1];
		expect(queries).toEqual([
			{
				text: "select public.qorpera_describe_claude_key_ticket($1::uuid,$2::text,$3::uuid,$4::text) as result",
				values: [authorityId, own, ticketId, capabilitySha256],
			},
			{
				text: "select public.qorpera_complete_claude_key_save($1::uuid,$2::text,$3::uuid,$4::text,$5::text,$6::text,$7::text,$8::text,$9::boolean) as result",
				values: [
					authorityId,
					own,
					ticketId,
					capabilitySha256,
					"vault-root-1",
					Buffer.from("sealed").toString("base64"),
					"b".repeat(64),
					"…wxYZ",
					false,
				],
			},
			{
				text: "select public.qorpera_take_claude_key_check($1::uuid,$2::text) as result",
				values: [principalId, principals],
			},
			{
				text: "select public.qorpera_finish_claude_key_check($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text) as result",
				values: [principalId, principals, claudeLoginId, token, "refused"],
			},
		]);
	});
});
