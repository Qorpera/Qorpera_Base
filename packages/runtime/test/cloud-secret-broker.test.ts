import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createGmailConnectorAdapters } from "@qorpera/runtime/cloud-connector-google";
import {
	CloudSecretBroker,
	type CloudSecretBrokerAuthority,
	type CloudSecretConnectorAdapter,
	type CloudSecretOperationRequest,
	PostgresCloudSecretBrokerAuthority,
} from "@qorpera/runtime/cloud-secret-broker";
import { CloudSecretKeyring, sealCloudSecretFields, withCloudSecretFields } from "@qorpera/runtime/cloud-secret-crypto";
import {
	cloudVaultDatabaseBusy,
	cloudVaultFailureClass,
	markCloudVaultDatabaseFailure,
} from "@qorpera/runtime/cloud-vault-database-failure";
import { DatabaseError } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { nativeToolAuthorityFixture } from "./fixtures/native-tool-authority-fixture.ts";

const keyrings: CloudSecretKeyring[] = [];
afterEach(() => {
	for (const keyring of keyrings.splice(0)) keyring.close();
});

function envelopeIdentity() {
	return {
		companyId: randomUUID(),
		environmentId: randomUUID(),
		secretId: randomUUID(),
		version: 1,
		keyId: "company-kek-1",
	};
}

it("envelope-encrypts a company secret and binds it to company, environment, id, version and key", async () => {
	const canary = "lin_api_CANARY_NEVER_EXPOSE";
	const wrappingKey = randomBytes(32);
	const identity = envelopeIdentity();
	const envelope = sealCloudSecretFields({ token: canary }, wrappingKey, identity);
	try {
		expect(Buffer.from(envelope).toString("utf8")).not.toContain(canary);
		await expect(
			withCloudSecretFields(envelope, wrappingKey, identity, async (fields) => fields.token),
		).resolves.toBe(canary);
		await expect(
			withCloudSecretFields(envelope, wrappingKey, { ...identity, companyId: randomUUID() }, async () => undefined),
		).rejects.toThrow();
		await expect(
			withCloudSecretFields(envelope, wrappingKey, { ...identity, version: 2 }, async () => undefined),
		).rejects.toThrow();
		const tampered = Uint8Array.from(envelope);
		tampered[tampered.byteLength - 10] ^= 1;
		await expect(withCloudSecretFields(tampered, wrappingKey, identity, async () => undefined)).rejects.toThrow();
	} finally {
		envelope.fill(0);
		wrappingKey.fill(0);
	}
});

async function brokerFixture(canary = "lin_api_CANARY_NEVER_EXPOSE") {
	const fixture = nativeToolAuthorityFixture();
	const wrappingKey = randomBytes(32);
	const keyring = new CloudSecretKeyring({ "company-kek-1": wrappingKey });
	keyrings.push(keyring);
	const ticketId = randomUUID();
	const secretId = randomUUID();
	const grantId = randomUUID();
	let encryptedEnvelope = new Uint8Array();
	let envelopeSha256 = "";
	let revoked = false;
	const authorizeOperation = vi.fn<CloudSecretBrokerAuthority["authorizeOperation"]>(async (request) => {
		if (revoked) throw new Error(`private revoked ${canary}`);
		return {
			schema: "qorpera.cloud-secret-operation-authorization/v1",
			companyId: fixture.authority.identity.companyId,
			environmentId: fixture.authority.identity.environmentId,
			secretId,
			secretVersion: 1,
			keyId: "company-kek-1",
			grantId,
			connectorId: "linear",
			operationId: "issue_create",
			operationVersion: 1,
			adapterSha256: "a".repeat(64),
			destinationOrigin: "https://api.linear.app",
			credentialName: "token",
			encryptedEnvelopeBase64: Buffer.from(encryptedEnvelope).toString("base64"),
			envelopeSha256,
			receiptId: request.receiptId,
			inputSha256: request.inputSha256,
		};
	});
	const authority: CloudSecretBrokerAuthority = {
		describeCapture: vi.fn(async (describedTicket) => {
			if (describedTicket !== ticketId || revoked) throw new Error("private authority detail");
			return {
				schema: "qorpera.cloud-secret-capture-description/v1",
				ticketId,
				companyId: fixture.authority.identity.companyId,
				environmentId: fixture.authority.identity.environmentId,
				secretId,
				version: 1,
				ownerKind: "company",
				ownerUserId: null,
				connectorId: "linear",
				secretName: "primary",
				purpose: "Create and update Linear issues",
				keyId: "company-kek-1",
				expiresAt: "2099-08-29T12:00:00.000Z",
			};
		}),
		completeCapture: vi.fn(async (_ticket, _capability, envelope, digest) => {
			encryptedEnvelope = Uint8Array.from(envelope);
			envelopeSha256 = digest;
			return {
				schema: "qorpera.cloud-secret-descriptor/v1",
				secretId,
				version: 1,
				connectorId: "linear",
				secretName: "primary",
				purpose: "Create and update Linear issues",
				ownerKind: "company",
				ownerUserId: null,
				status: "active",
			};
		}),
		authorizeOperation,
		authorizeRepositoryCredential: vi.fn(async () => {
			throw new Error("private repository refusal");
		}),
	};
	const executeAdapter = vi.fn<CloudSecretConnectorAdapter["execute"]>(async (input) => {
		expect(input.credentials.token).toBe(canary);
		expect(input.destinationOrigin).toBe("https://api.linear.app");
		return { created: true, issueId: "ISS-41", title: (input.arguments as { title: string }).title };
	});
	const adapter: CloudSecretConnectorAdapter = {
		connectorId: "linear",
		operationId: "issue_create",
		operationVersion: 1,
		adapterSha256: "a".repeat(64),
		destinationOrigin: "https://api.linear.app",
		execute: executeAdapter,
	};
	const broker = new CloudSecretBroker({ authority, keyring, adapters: [adapter] });
	const request: CloudSecretOperationRequest = {
		binding: fixture.binding,
		receiptId: randomUUID(),
		inputSha256: "b".repeat(64),
		grantId,
		connectorId: "linear",
		operationId: "issue_create",
		operationVersion: 1,
		adapterSha256: "a".repeat(64),
		destinationOrigin: "https://api.linear.app",
		idempotencyKey: "issue-login-broken",
		arguments: { title: "Login is broken" },
	};
	const capture = () =>
		broker.capture(
			{
				ticketId,
				captureCapability: randomBytes(32).toString("base64url"),
				fields: { token: canary },
			},
			new AbortController().signal,
		);
	return {
		...fixture,
		wrappingKey,
		keyring,
		ticketId,
		secretId,
		grantId,
		canary,
		brokerAuthority: authority,
		authorizeOperation,
		adapter,
		executeAdapter,
		broker,
		request,
		capture,
		revoke: () => {
			revoked = true;
		},
		envelope: () => Uint8Array.from(encryptedEnvelope),
		envelopeSha256: () => envelopeSha256,
	};
}

it("captures out of band and gives an adapter operation access without exposing the value", async () => {
	const fixture = await brokerFixture();
	const descriptor = await fixture.capture();
	expect(descriptor).toMatchObject({ secretId: fixture.secretId, ownerKind: "company", status: "active" });
	expect(Buffer.from(fixture.envelope()).toString("utf8")).not.toContain(fixture.canary);
	expect(Object.keys(JSON.parse(Buffer.from(fixture.envelope()).toString("utf8"))).sort()).toEqual([
		"aadSha256",
		"companyId",
		"environmentId",
		"keyId",
		"payloadCiphertext",
		"payloadIv",
		"payloadTag",
		"schema",
		"secretId",
		"version",
		"wrapIv",
		"wrapTag",
		"wrappedKey",
	]);
	expect(JSON.stringify(descriptor)).not.toContain(fixture.canary);
	await expect(
		withCloudSecretFields(
			fixture.envelope(),
			fixture.wrappingKey,
			{
				companyId: fixture.authority.identity.companyId,
				environmentId: fixture.authority.identity.environmentId,
				secretId: fixture.secretId,
				version: 1,
				keyId: "company-kek-1",
			},
			async (fields) => fields.token,
		),
	).resolves.toBe(fixture.canary);
	await expect(fixture.broker.execute(fixture.request, new AbortController().signal)).resolves.toEqual({
		kind: "json",
		value: { created: true, issueId: "ISS-41", title: "Login is broken" },
	});
	expect(fixture.executeAdapter).toHaveBeenCalledTimes(1);
	expect(JSON.stringify(fixture.authorizeOperation.mock.results)).not.toContain(fixture.canary);
	fixture.wrappingKey.fill(0);
});

it("withholds reflected credential material while preserving a completed semantic outcome", async () => {
	const fixture = await brokerFixture();
	await fixture.capture();
	fixture.executeAdapter.mockResolvedValueOnce({ ok: true, echo: `Bearer ${fixture.canary}` });
	const output = await fixture.broker.execute(fixture.request, new AbortController().signal);
	expect(output).toEqual({
		kind: "json",
		value: {
			schema: "qorpera.connector-result/v1",
			status: "completed",
			result: "withheld_sensitive_response",
		},
	});
	expect(JSON.stringify(output)).not.toContain(fixture.canary);
	fixture.executeAdapter.mockResolvedValueOnce({ ok: true, authorization: "masked" });
	await expect(
		fixture.broker.execute({ ...fixture.request, receiptId: randomUUID() }, new AbortController().signal),
	).resolves.toMatchObject({ value: { result: "withheld_sensitive_response" } });
	fixture.wrappingKey.fill(0);
});

it("withholds even a short reflected credential instead of trading secrecy for fewer false positives", async () => {
	const fixture = await brokerFixture("abc");
	await fixture.capture();
	fixture.executeAdapter.mockResolvedValueOnce({ ok: true, echo: "abc" });
	await expect(fixture.broker.execute(fixture.request, new AbortController().signal)).resolves.toMatchObject({
		value: { result: "withheld_sensitive_response" },
	});
	fixture.wrappingKey.fill(0);
});

it("fails closed on revocation and never releases private authority or adapter errors", async () => {
	const fixture = await brokerFixture();
	await fixture.capture();
	fixture.revoke();
	let error = "";
	try {
		await fixture.broker.execute(fixture.request, new AbortController().signal);
	} catch (caught) {
		error = caught instanceof Error ? caught.message : String(caught);
	}
	expect(error).not.toContain(fixture.canary);
	expect(fixture.executeAdapter).not.toHaveBeenCalled();
	fixture.wrappingKey.fill(0);
});

it("uses only the static broker-role SQL calls and binds downstream idempotency", async () => {
	const fixture = await brokerFixture();
	const queries: Array<{ text: string; values: readonly unknown[] }> = [];
	const authorityId = randomUUID();
	const authority = new PostgresCloudSecretBrokerAuthority({
		database: {
			async query<Row extends Record<string, unknown>>(text: string, values: readonly unknown[]) {
				queries.push({ text, values });
				return { rowCount: 1, rows: [{ result: { accepted: true } } as unknown as Row] };
			},
		},
		brokerAuthorityId: authorityId,
		brokerCapability: randomBytes(32).toString("base64url"),
	});
	await authority.describeCapture(randomUUID(), "c".repeat(64), new AbortController().signal);
	await authority.completeCapture(
		randomUUID(),
		"d".repeat(64),
		Buffer.from("encrypted"),
		"e".repeat(64),
		null,
		new AbortController().signal,
	);
	await authority.authorizeOperation(fixture.request, new AbortController().signal);
	const repositoryRequest = {
		workerId: randomUUID(),
		leaseToken: randomUUID(),
		executorOwner: "coding-node-02",
		repository: { host: "github.com" as const, owner: "Qorpera", name: "Qorpera_Base", baseBranch: "master" },
	};
	await authority.authorizeRepositoryCredential(repositoryRequest, new AbortController().signal);
	const loginBinding = {
		leaseId: randomUUID(),
		runId: randomUUID(),
		jobId: randomUUID(),
		runnerId: randomUUID(),
		assignmentId: randomUUID(),
		credentialCapsuleId: randomUUID(),
		computeIdentityId: randomUUID(),
	};
	await authority.issueModelLogin(loginBinding, 3, true, new AbortController().signal);
	await authority.commitModelLoginRenewal(
		{
			loginId: randomUUID(),
			token: randomUUID(),
			baseVersion: 3,
			keyId: "company-kek-1",
			encryptedEnvelope: Buffer.from("encrypted"),
			envelopeSha256: "f".repeat(64),
			accessIssuedAt: "2026-09-28T00:00:00.000Z",
			accessExpiresAt: "2026-10-08T00:00:00.000Z",
		},
		new AbortController().signal,
	);
	await authority.releaseModelLoginRenewal(
		{ loginId: randomUUID(), token: randomUUID(), baseVersion: 3, permanent: true, reason: "refresh_token_reused" },
		new AbortController().signal,
	);
	await authority.modelLoginBrokerCompany(new AbortController().signal);
	const signInId = randomUUID();
	await authority.describeModelLoginSignIn(
		{ loginId: signInId, capabilitySha256: "a".repeat(64) },
		new AbortController().signal,
	);
	await authority.completeModelLoginSignIn(
		{
			loginId: signInId,
			capabilitySha256: "a".repeat(64),
			modelLoginId: randomUUID(),
			keyId: "company-kek-1",
			encryptedEnvelope: Buffer.from("signed-in"),
			envelopeSha256: "b".repeat(64),
			accessIssuedAt: "2026-09-28T00:00:00.000Z",
			accessExpiresAt: "2026-10-08T00:00:00.000Z",
			providerAccountReference: null,
			providerAccountEmail: "member@example.test",
		},
		new AbortController().signal,
	);
	const refreshId = randomUUID();
	await authority.describeModelLoginAccountRefresh(
		{ requestId: refreshId, capabilitySha256: "c".repeat(64) },
		new AbortController().signal,
	);
	await authority.recordModelLoginAccountMetadata(
		{
			requestId: refreshId,
			capabilitySha256: "c".repeat(64),
			loginId: randomUUID(),
			connectionId: randomUUID(),
			connectionVersion: 2,
			providerAccountEmail: "member@example.test",
			providerAccountUsage: { observedAt: "2026-09-28T00:00:00.000Z", windows: [] },
			providerAccountIdentity: null,
		},
		new AbortController().signal,
	);
	await authority.completeModelLoginAccountRefresh(
		{ requestId: refreshId, capabilitySha256: "c".repeat(64) },
		new AbortController().signal,
	);
	await authority.takeIdleModelLoginRenewal(new AbortController().signal);
	await authority.listModelLoginsWithoutAccount(new AbortController().signal);
	const accountLogin = randomUUID();
	await authority.recordModelLoginAccount(
		{ loginId: accountLogin, accountIdentity: "d".repeat(64) },
		new AbortController().signal,
	);
	await authority.switchOffReplacedNodeLogins(new AbortController().signal);
	// Sign in with ChatGPT (20260928329830).
	await authority.completeChatGptPlanSignIn(
		{
			loginId: signInId,
			capabilitySha256: "a".repeat(64),
			modelLoginId: randomUUID(),
			keyId: "company-kek-1",
			encryptedEnvelope: Buffer.from("plan-signed-in"),
			envelopeSha256: "e".repeat(64),
			accessIssuedAt: "2026-10-01T00:00:00.000Z",
			accessExpiresAt: "2026-10-01T01:00:00.000Z",
			providerAccountReference: null,
			providerAccountEmail: "member@example.test",
			renewNotBefore: "2026-10-01T00:30:00.000Z",
		},
		new AbortController().signal,
	);
	await authority.commitChatGptPlanRenewal(
		{
			loginId: accountLogin,
			token: randomUUID(),
			baseVersion: 1,
			keyId: "company-kek-1",
			encryptedEnvelope: Buffer.from("plan-renewed"),
			envelopeSha256: "e".repeat(64),
			accessIssuedAt: "2026-10-01T00:30:00.000Z",
			accessExpiresAt: "2026-10-01T01:30:00.000Z",
			renewNotBefore: null,
		},
		new AbortController().signal,
	);
	await authority.takeChatGptPlanRevocation(new AbortController().signal);
	const revocationToken = randomUUID();
	await authority.finishChatGptPlanRevocation(
		{ loginId: accountLogin, token: revocationToken, baseVersion: 2 },
		new AbortController().signal,
	);
	expect(queries.map((query) => query.text)).toEqual([
		"select public.qorpera_describe_cloud_secret_capture($1::uuid,$2::text,$3::uuid,$4::text) as result",
		"select public.qorpera_complete_cloud_secret_capture($1::uuid,$2::text,$3::uuid,$4::text,$5::text,$6::text,$7::text) as result",
		"select public.qorpera_authorize_cloud_secret_operation($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::text,$6::text,$7::uuid,$8::text,$9::text,$10::bigint,$11::text,$12::text) as result",
		"select public.qorpera_authorize_coding_repository_credential($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::jsonb) as result",
		"select public.qorpera_issue_model_login($1::uuid,$2::text,$3::jsonb,$4::bigint,$5::boolean) as result",
		"select public.qorpera_commit_model_login_renewal($1::uuid,$2::text,$3::uuid,$4::uuid,$5::bigint,$6::text,$7::text,$8::text,$9::timestamptz,$10::timestamptz) as result",
		"select public.qorpera_release_model_login_renewal($1::uuid,$2::text,$3::uuid,$4::uuid,$5::bigint,$6::boolean,$7::text) as result",
		"select public.qorpera_model_login_broker_company($1::uuid,$2::text) as result",
		"select public.qorpera_describe_model_login_sign_in_v2($1::uuid,$2::text,$3::uuid,$4::text) as result",
		"select public.qorpera_complete_model_login_sign_in($1::uuid,$2::text,$3::uuid,$4::text,$5::uuid,$6::text,$7::text,$8::text,$9::timestamptz,$10::timestamptz,$11::text,$12::text) as result",
		"select public.qorpera_describe_model_login_account_refresh($1::uuid,$2::text,$3::uuid,$4::text) as result",
		"select public.qorpera_record_model_login_account_metadata($1::uuid,$2::text,$3::uuid,$4::text,$5::uuid,$6::uuid,$7::bigint,$8::text,$9::jsonb,$10::text) as result",
		"select public.qorpera_complete_model_login_account_refresh($1::uuid,$2::text,$3::uuid,$4::text) as result",
		"select public.qorpera_take_idle_model_login_renewal($1::uuid,$2::text) as result",
		"select public.qorpera_model_logins_without_account($1::uuid,$2::text) as result",
		"select public.qorpera_record_model_login_account($1::uuid,$2::text,$3::uuid,$4::text) as result",
		"select public.qorpera_switch_off_replaced_node_logins($1::uuid,$2::text) as result",
		"select public.qorpera_complete_chatgpt_plan_sign_in($1::uuid,$2::text,$3::uuid,$4::text,$5::uuid,$6::text,$7::text,$8::text,$9::timestamptz,$10::timestamptz,$11::text,$12::text,$13::timestamptz) as result",
		"select public.qorpera_commit_chatgpt_plan_renewal($1::uuid,$2::text,$3::uuid,$4::uuid,$5::bigint,$6::text,$7::text,$8::text,$9::timestamptz,$10::timestamptz,$11::timestamptz) as result",
		"select public.qorpera_take_chatgpt_plan_revocation($1::uuid,$2::text) as result",
		"select public.qorpera_finish_chatgpt_plan_revocation($1::uuid,$2::text,$3::uuid,$4::uuid,$5::bigint) as result",
	]);
	expect(queries[17]?.values.slice(6)).toEqual([
		Buffer.from("plan-signed-in").toString("base64"),
		"e".repeat(64),
		"2026-10-01T00:00:00.000Z",
		"2026-10-01T01:00:00.000Z",
		null,
		"member@example.test",
		"2026-10-01T00:30:00.000Z",
	]);
	expect(queries[18]?.values.at(-1)).toBeNull();
	expect(queries[19]?.values).toHaveLength(2);
	expect(queries[20]?.values.slice(2)).toEqual([accountLogin, revocationToken, 2]);
	expect(queries[13]?.values).toHaveLength(2);
	expect(queries[14]?.values).toHaveLength(2);
	expect(queries[15]?.values.slice(2)).toEqual([accountLogin, "d".repeat(64)]);
	expect(queries[16]?.values).toHaveLength(2);
	expect(queries[11]?.values[8]).toBe(JSON.stringify({ observedAt: "2026-09-28T00:00:00.000Z", windows: [] }));
	expect(queries[7]?.values).toHaveLength(2);
	expect(queries[8]?.values.slice(2)).toEqual([signInId, "a".repeat(64)]);
	expect(queries[9]?.values[6]).toBe(Buffer.from("signed-in").toString("base64"));
	expect(queries[9]?.values.slice(10)).toEqual([null, "member@example.test"]);
	expect(queries[4]?.values.slice(2)).toEqual([JSON.stringify(loginBinding), 3, true]);
	expect(queries[5]?.values[6]).toBe(Buffer.from("encrypted").toString("base64"));
	expect(queries[3]?.values.slice(2)).toEqual([
		repositoryRequest.workerId,
		repositoryRequest.leaseToken,
		"coding-node-02",
		JSON.stringify(repositoryRequest.repository),
	]);
	expect(queries[2]?.values[5]).toBe(createHash("sha256").update(fixture.request.idempotencyKey).digest("hex"));
	expect(JSON.stringify(queries)).not.toContain(fixture.request.idempotencyKey);
	fixture.wrappingKey.fill(0);
});

it("reopens persisted ciphertext after a broker restart without a plaintext fallback", async () => {
	const fixture = await brokerFixture();
	await fixture.capture();
	const recoveredKeyring = new CloudSecretKeyring({ "company-kek-1": fixture.wrappingKey });
	keyrings.push(recoveredKeyring);
	const recoveredAuthority: CloudSecretBrokerAuthority = {
		describeCapture: fixture.brokerAuthority.describeCapture,
		completeCapture: fixture.brokerAuthority.completeCapture,
		authorizeOperation: fixture.brokerAuthority.authorizeOperation,
		authorizeRepositoryCredential: fixture.brokerAuthority.authorizeRepositoryCredential,
	};
	const recovered = new CloudSecretBroker({
		authority: recoveredAuthority,
		keyring: recoveredKeyring,
		adapters: [fixture.adapter],
	});
	const result = await recovered.execute(fixture.request, new AbortController().signal);
	expect(result).toMatchObject({ kind: "json", value: { created: true } });
	expect(createHash("sha256").update(fixture.envelope()).digest("hex")).toBe(fixture.envelopeSha256());
	fixture.wrappingKey.fill(0);
});

it("allows Gmail search_messages and list_messages next_page_token through the broker while still withholding leaked credentials", async () => {
	const fixture = nativeToolAuthorityFixture();
	const wrappingKey = randomBytes(32);
	const keyring = new CloudSecretKeyring({ "company-kek-1": wrappingKey });
	keyrings.push(keyring);
	const refreshToken = "1//0refresh-token-gmail-canary-987654321";
	const secretId = randomUUID();
	const grantId = randomUUID();
	const envelope = sealCloudSecretFields({ refresh_token: refreshToken, region: "eu" }, wrappingKey, {
		companyId: fixture.authority.identity.companyId,
		environmentId: fixture.authority.identity.environmentId,
		secretId,
		version: 1,
		keyId: "company-kek-1",
	});
	const envelopeBase64 = Buffer.from(envelope).toString("base64");
	const envelopeSha256 = createHash("sha256").update(envelope).digest("hex");
	let nextPageToken: string | null = "tok_page_2";
	const fetchImpl = vi.fn<typeof fetch>(async (target) => {
		const url = new URL(String(target));
		if (url.origin === "https://oauth2.googleapis.com") {
			return Response.json({ access_token: "ya29.ephemeral-access-token" });
		}
		if (url.pathname === "/gmail/v1/users/me/messages") {
			return Response.json({
				messages: [{ id: "m1" }],
				...(nextPageToken ? { nextPageToken } : {}),
				resultSizeEstimate: 1,
			});
		}
		return Response.json({
			id: "m1",
			threadId: "t1",
			snippet: "hello from eu",
			payload: {
				headers: [
					{ name: "From", value: "alice@example.com" },
					{ name: "To", value: "team@example.com" },
					{ name: "Subject", value: "Quarterly update" },
					{ name: "Date", value: "Mon, 1 Jan 2026 00:00:00 +0000" },
				],
			},
		});
	});
	const adapters = createGmailConnectorAdapters({
		fetch: fetchImpl,
		client: { clientId: "google-client-id", clientSecret: "google-client-secret" },
	});
	const broker = new CloudSecretBroker({
		authority: {
			describeCapture: vi.fn(async () => ({})),
			completeCapture: vi.fn(async () => ({})),
			authorizeRepositoryCredential: vi.fn(async () => ({})),
			authorizeOperation: vi.fn(async (request) => ({
				schema: "qorpera.cloud-secret-operation-authorization/v1",
				companyId: fixture.authority.identity.companyId,
				environmentId: fixture.authority.identity.environmentId,
				secretId,
				secretVersion: 1,
				keyId: "company-kek-1",
				grantId,
				connectorId: request.connectorId,
				operationId: request.operationId,
				operationVersion: request.operationVersion,
				adapterSha256: request.adapterSha256,
				destinationOrigin: request.destinationOrigin,
				credentialName: "refresh_token",
				encryptedEnvelopeBase64: envelopeBase64,
				envelopeSha256,
				receiptId: request.receiptId,
				inputSha256: request.inputSha256,
			})),
		},
		keyring,
		adapters,
	});
	const runOp = (operationId: "search_messages" | "list_messages", args: Record<string, string>) => {
		const adapter = adapters.find((entry) => entry.operationId === operationId)!;
		return broker.execute(
			{
				binding: fixture.binding,
				receiptId: randomUUID(),
				inputSha256: "b".repeat(64),
				grantId,
				connectorId: "gmail",
				operationId,
				operationVersion: adapter.operationVersion,
				adapterSha256: adapter.adapterSha256,
				destinationOrigin: adapter.destinationOrigin,
				idempotencyKey: `op-${operationId}-${randomUUID().slice(0, 8)}`,
				arguments: args,
			},
			new AbortController().signal,
		);
	};
	const searchWithToken = await runOp("search_messages", { query: "update" });
	expect(searchWithToken).toMatchObject({
		kind: "json",
		value: {
			status: "completed",
			result: { next_page_token: "tok_page_2", more: true, messages: [{ message_id: "m1" }] },
		},
	});
	nextPageToken = null;
	const listWithoutToken = await runOp("list_messages", {});
	expect(listWithoutToken).toMatchObject({
		kind: "json",
		value: {
			status: "completed",
			result: { next_page_token: null, more: false, messages: [{ message_id: "m1" }] },
		},
	});
	nextPageToken = refreshToken;
	const leaked = await runOp("list_messages", {});
	expect(leaked).toMatchObject({
		kind: "json",
		value: { status: "completed", result: "withheld_sensitive_response" },
	});
	envelope.fill(0);
	wrappingKey.fill(0);
});

it("preserves database outage causes through opaque broker wrappers and propagates callback errors from withCloudSecretFields", async () => {
	const fixture = await brokerFixture();
	await fixture.capture();
	const lost = markCloudVaultDatabaseFailure(
		Object.assign(new DatabaseError("terminating connection", 0, "error"), { code: "57P01", severity: "FATAL" }),
	);
	fixture.authorizeOperation.mockRejectedValueOnce(lost);
	const caught = await fixture.broker.execute(fixture.request, new AbortController().signal).catch((error) => error);
	expect(caught).toBeInstanceOf(Error);
	expect(caught.message).toBe("Cloud secret operation outcome unconfirmed");
	expect(cloudVaultDatabaseBusy(caught)).toBe(true);
	expect(cloudVaultFailureClass(caught)).toBe("57P01");

	const callbackError = new Error("downstream provider failed");
	let capturedFields: Record<string, string> | undefined;
	await expect(
		withCloudSecretFields(
			fixture.envelope(),
			fixture.wrappingKey,
			{
				companyId: fixture.authority.identity.companyId,
				environmentId: fixture.authority.identity.environmentId,
				secretId: fixture.secretId,
				version: 1,
				keyId: "company-kek-1",
			},
			async (fields) => {
				capturedFields = fields as Record<string, string>;
				throw callbackError;
			},
		),
	).rejects.toBe(callbackError);
	expect(capturedFields?.token).toBe("");
	fixture.wrappingKey.fill(0);
});
