import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
	readBoundedCloudResponse,
	supabaseServiceHeaders,
	withCloudDeadline,
} from "@qorpera/cloud-client/cloud-request";
import {
	parseNativeAccountRefreshDescription,
	parseNativeAccountRefreshRequest,
} from "@qorpera/cloud-client/native-account-refresh";
import { isUuidAnyCase, type JsonValue, parseRecord, UUID_ANY_CASE_PATTERN as UUID_PATTERN } from "@qorpera/contracts";
import {
	CLOUD_AGENT_NO_FINAL_SEND_CODE,
	CloudAgentNoFinalSend,
	type CloudAgentSendInput,
	type CloudAgentSendReceipt,
	parseCloudAgentSendInput,
	parseCloudAgentSendReceipt,
} from "./cloud-agent-mouth.ts";
import { codingErrorCode } from "./cloud-coding-error-code.ts";
import {
	CloudControlRpcEnded,
	CloudControlRpcRefused,
	cloudControlEndedCode,
	cloudControlErrorBody,
	cloudControlRefusalCode,
	cloudControlTransientCode,
	cloudPostgrestError,
} from "./cloud-control-errors.ts";
import { geminiProviderDiagnostic, geminiProviderFailureCode } from "./cloud-gemini-tool-session.ts";
import { bearerTokenMatches, readBoundedJsonBody } from "./cloud-http-server-kit.ts";
import { nativeRuntimeFailureCode, nativeRuntimeFailureMetadata } from "./cloud-native-failure.ts";
import {
	isNativeHostPublishableKey,
	NativeHostCredentialError,
	type NativeHostDispatch,
	type NativeHostJobCredential,
} from "./cloud-native-host-dispatch.ts";
import type {
	CompleteNativeProviderLoginInput,
	NativeCompanyExecutionRequest,
	NativeCredentialCapsuleStore,
	NativeProviderAccountMetadata,
	NativeProviderAccountRefresh,
	NativeProviderControlPlane,
	NativeProviderHost,
	NativeProviderLoginDescription,
	NativeProviderLoginRequest,
} from "./cloud-native-provider-host.ts";
import {
	type CloudNativeToolAuthorityReader,
	type CloudNativeToolBinding,
	cloudToolRequest,
	parseCloudNativeToolBinding,
} from "./cloud-native-tool-authority.ts";
import type {
	CloudNativeToolOperationControlPlane,
	CompleteFolderToolOperationInput,
	CompleteToolOperationInput,
} from "./cloud-native-tool-operations.ts";
import type { BeginCloudRunnerOperationInput } from "./cloud-runner-broker.ts";
import { CloudRuntimeDiagnosticError } from "./cloud-runtime-observability.ts";
import {
	type CloudInteractionRequestInput,
	type CloudInteractionRequestReceipt,
	parseCloudInteractionRequestData,
	parseCloudInteractionRequestReceipt,
} from "./cloud-thread-interactions.ts";

const LOGIN_SCHEMA = "qorpera.native-provider-login/v1";
const EXECUTION_SCHEMA = "qorpera.native-company-execution/v1";
const CANCEL_SCHEMA = "qorpera.native-provider-cancel/v1";
const STOP_HOLD_MS = 7_000;
const STOP_LINGER_MS = 2_000;
// WHY: the unit is killed ten seconds after it was asked to stop, and the runner has to have heard and written down why by then.
const STOP_WITHIN_MS = 9_500;
const EXECUTE_KEEPALIVE_MS = 60_000;
const RESULT_SCHEMA = "qorpera.native-provider-result/v1";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_CAPSULE_BYTES = 64 * 1024 * 1024 + 1024 * 1024;
const CAPSULE_BUCKET = "qorpera-native-compute-capsules";

function nativeCloudBaseUrl(value: string): URL {
	const url = new URL(value);
	if (
		(url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.pathname !== "/"
	)
		throw new Error("Native cloud URL must be an HTTPS origin or loopback transport");
	return url;
}

function serviceUuid(value: unknown, label: string): string {
	if (!isUuidAnyCase(value)) throw new Error(`${label} is invalid`);
	return value;
}

function text(value: unknown, label: string, maximum = 512): string {
	if (typeof value !== "string" || !value.trim() || value.length > maximum || /[\0\r\n]/.test(value)) {
		throw new Error(`${label} is invalid`);
	}
	return value;
}

function nullableUuid(value: unknown, label: string): string | undefined {
	return value === null || value === undefined ? undefined : serviceUuid(value, label);
}

function nullableText(value: unknown, label: string, maximum = 512): string | undefined {
	return value === null || value === undefined ? undefined : text(value, label, maximum);
}

function internalRejectionCategory(error: unknown): string {
	let current = error;
	for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
		const code = (current as NodeJS.ErrnoException).code;
		if (current.name === "AbortError" || code === "ABORT_ERR") return "cancelled";
		if (current.name === "TimeoutError" || code === "ETIMEDOUT") return "timeout";
		if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EROFS", "EISDIR", "ENOTEMPTY"].includes(code ?? "")) {
			return "filesystem";
		}
		if (["ENOSPC", "EMFILE", "ENFILE", "ENOMEM"].includes(code ?? "")) return "resource";
		if (["EPIPE", "ERR_STREAM_WRITE_AFTER_END"].includes(code ?? "")) return "process";
		if (current.cause instanceof Error) {
			current = current.cause;
			continue;
		}
		if (current.name === "TypeError") return "type-error";
		if (current.name === "SyntaxError") return "syntax-error";
		if (current.name === "RangeError") return "range-error";
		if (current.name === "AggregateError") return "aggregate-error";
		return "error";
	}
	return "unknown";
}

const MOUTH_STATE = / \[mouth=(?:uninitialized|initialized|ready|send-unconfirmed|delivered)\]$/;
const HARNESS_UNAVAILABLE =
	"authentication|model|provider allowance|provider capacity|provider context|provider network|provider policy|local sandbox|provider request|provider authorization|provider tool schema|harness configuration|harness internal|public message transport";
const HARNESS_EXITED = new RegExp(
	`^Provider harness exited with [A-Za-z0-9_-]{1,32}(?: \\((${HARNESS_UNAVAILABLE}) unavailable\\))?$`,
);
const CODEX_TURN_INCOMPLETE = new RegExp(
	`^Codex did not complete its turn(?: \\((${HARNESS_UNAVAILABLE}) unavailable\\))?$`,
);
const EXECUTION_STAGE_FAILED =
	/^Native provider execution (initial-authority-validation|temporary-workspace|credential-download|credential-opening|harness-execution|completion-authority-validation|credential-sealing|credential-upload|authority-monitor|cleanup|internal-completion) stage failed(?: \((storage-budget|unsupported-entry|invalid-path|symbolic-link|filesystem-(?:not-found|permission|read-only|layout)|resource-(?:capacity|file-descriptors|memory)|process-pipe|cancelled|timeout|unknown)\))?$/;
const HARNESS_OUTPUT_LIMIT = "Provider harness output exceeded its byte limit";

export function nativeProviderFailureCode(error: unknown): string {
	const fits = (code: string) => /^[A-Z][A-Z0-9_]{0,41}(:[A-Z0-9][A-Z0-9_]{0,41})?$/.test(code);
	const upper = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
	const coded = (code: string) => (fits(code) ? code : "UNCLASSIFIED");
	if (error instanceof NativeHostCredentialError) return error.code;
	let current = error;
	for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
		const own = codingErrorCode(current);
		if (/^(?:CODING|THREAD)_/.test(own) && fits(own)) return own;
		if (current instanceof CloudAgentNoFinalSend) return CLOUD_AGENT_NO_FINAL_SEND_CODE;
		current = current.cause;
	}
	const namedCode = nativeRuntimeFailureCode(error);
	if (namedCode) return namedCode;
	const geminiCode = geminiProviderFailureCode(error);
	if (geminiCode) return coded(geminiCode);
	const failure = nativeRuntimeFailureMetadata(error);
	if (failure) return coded(`NATIVE_${upper(failure.stage)}:${upper(failure.category)}`);
	const message = (error instanceof Error ? error.message : "").replace(MOUTH_STATE, "");
	const stage = EXECUTION_STAGE_FAILED.exec(message);
	if (stage) return coded(`NATIVE_${upper(stage[1])}${stage[2] ? `:${upper(stage[2])}` : ""}`);
	const exited = HARNESS_EXITED.exec(message);
	if (exited) return coded(`HARNESS_EXITED${exited[1] ? `:${upper(exited[1])}` : ""}`);
	const incomplete = CODEX_TURN_INCOMPLETE.exec(message);
	if (incomplete) return coded(`CODEX_TURN_INCOMPLETE${incomplete[1] ? `:${upper(incomplete[1])}` : ""}`);
	if (message === HARNESS_OUTPUT_LIMIT) return "HARNESS_OUTPUT_LIMIT";
	return "UNCLASSIFIED";
}
function safeRequestDiagnostic(error: unknown): string {
	const failure = nativeRuntimeFailureMetadata(error);
	const gemini = geminiProviderDiagnostic(error);
	if (failure)
		return `Native provider execution failed (stage=${failure.stage}, category=${failure.category}${failure.codexError === null ? "" : `, codexError=${failure.codexError}`}${gemini ? `, ${gemini}` : ""})`;
	if (gemini) return `Gemini provider execution failed (${gemini})`;
	const message = error instanceof Error ? error.message : "";
	const diagnostic = message.replace(MOUTH_STATE, "");
	if (
		HARNESS_EXITED.test(diagnostic) ||
		CODEX_TURN_INCOMPLETE.test(diagnostic) ||
		EXECUTION_STAGE_FAILED.test(diagnostic) ||
		diagnostic === HARNESS_OUTPUT_LIMIT
	) {
		return message;
	}
	const messageSha256 = createHash("sha256").update(message).digest("hex").slice(0, 16);
	return `internal rejection (${internalRejectionCategory(error)}; message-sha256=${messageSha256})`;
}

function ownership(
	value: unknown,
	ownerUserId: unknown,
	ownerScopeKey: unknown,
): Pick<
	NativeProviderLoginRequest,
	"computeIdentityOwnershipKind" | "computeIdentityOwnerUserId" | "computeIdentityOwnerScopeKey"
> {
	if (value !== "member" && value !== "company" && value !== "department" && value !== "security_boundary") {
		throw new Error("Native compute ownership is invalid");
	}
	const userId = nullableUuid(ownerUserId, "Native compute owner user id");
	const scopeKey = nullableText(ownerScopeKey, "Native compute owner scope", 160);
	if (
		(value === "member" && (!userId || scopeKey)) ||
		(value === "company" && (userId || scopeKey)) ||
		((value === "department" || value === "security_boundary") && (userId || !scopeKey))
	) {
		throw new Error("Native compute ownership is inconsistent");
	}
	return {
		computeIdentityOwnershipKind: value,
		...(userId ? { computeIdentityOwnerUserId: userId } : {}),
		...(scopeKey ? { computeIdentityOwnerScopeKey: scopeKey } : {}),
	};
}

function parseHarness(value: unknown): "codex-cli" | "claude-code" {
	if (value !== "codex-cli" && value !== "claude-code") throw new Error("Native harness is invalid");
	return value;
}

function parseProvider(value: unknown): "openai" | "anthropic" {
	if (value !== "openai" && value !== "anthropic") throw new Error("Native provider is invalid");
	return value;
}

function parseLogin(value: unknown): NativeProviderLoginRequest {
	const input = parseRecord(value, "Native login request");
	if (input.schema !== LOGIN_SCHEMA || !TOKEN_PATTERN.test(String(input.login_capability))) {
		throw new Error("Native login request is invalid");
	}
	return {
		loginId: serviceUuid(input.login_id, "Native login id"),
		clientConnectionId: serviceUuid(input.client_connection_id, "Native client connection id"),
		computeIdentityId: serviceUuid(input.compute_identity_id, "Native compute identity id"),
		...ownership(
			input.compute_identity_ownership_kind,
			input.compute_identity_owner_user_id,
			input.compute_identity_owner_scope_key,
		),
		provider: parseProvider(input.provider),
		nativeHarness: parseHarness(input.native_harness),
		capability: input.login_capability as string,
		expiresAt: new Date(text(input.expires_at, "Native login expiry", 64)).toISOString(),
	};
}

function parseExecution(value: unknown): NativeCompanyExecutionRequest {
	const input = parseRecord(value, "Native execution request");
	if (input.schema !== EXECUTION_SCHEMA) throw new Error("Native execution schema is invalid");
	const authority = parseRecord(input.authority, "Native execution authority");
	const job = parseRecord(input.job, "Native execution job");
	if (
		authority.authentication_mode !== "native_subscription" ||
		Object.keys(input).some((key) => !["schema", "authority", "job", "native_host"].includes(key)) ||
		Object.keys(job).some((key) => !["job_id", "attempt_count", "lease_token"].includes(key)) ||
		!Number.isSafeInteger(job.attempt_count) ||
		(job.attempt_count as number) < 1
	) {
		throw new Error("Native execution request is invalid");
	}
	const model = text(authority.model, "Native execution model", 160);
	return {
		authority: {
			leaseId: serviceUuid(authority.lease_id, "Native lease id"),
			runId: serviceUuid(authority.run_id, "Native run id"),
			credentialCapsuleId: serviceUuid(authority.credential_capsule_id, "Native capsule id"),
			encryptedCapsuleReference: text(authority.encrypted_capsule_reference, "Native capsule reference"),
			attestationPolicySha256: text(authority.attestation_policy_sha256, "Native attestation hash", 64),
			computeIdentityId: serviceUuid(authority.compute_identity_id, "Native compute identity id"),
			runnerId: serviceUuid(authority.runner_id, "Native runner id"),
			assignmentId: serviceUuid(authority.assignment_id, "Native assignment id"),
			provider: parseProvider(authority.provider),
			nativeHarness: parseHarness(authority.native_harness),
			model,
			expiresAt: new Date(text(authority.expires_at, "Native authority expiry", 64)).toISOString(),
		},
		job: {
			jobId: serviceUuid(job.job_id, "Native job id"),
			jobType: "agent_turn" as const,
			requiredCapability: "agent_turn" as const,
			attemptCount: job.attempt_count as number,
			payload: null,
		},
		runtime: "company-path-v1",
	};
}

function parseNativeHostCredential(value: unknown): NativeHostJobCredential | undefined {
	const input = parseRecord(value, "Native execution request");
	if (input.schema !== "qorpera.native-company-execution/v1") return undefined;
	const job = parseRecord(input.job, "Native execution job");
	if (job.lease_token === undefined && input.native_host === undefined) return undefined;
	const nativeHost = parseRecord(input.native_host, "Native host credential");
	if (
		typeof job.lease_token !== "string" ||
		!TOKEN_PATTERN.test(job.lease_token) ||
		Object.keys(nativeHost).some((key) => key !== "publishable_key" && key !== "identity_credential") ||
		!isNativeHostPublishableKey(nativeHost.publishable_key) ||
		(nativeHost.identity_credential !== undefined &&
			(typeof nativeHost.identity_credential !== "string" || !TOKEN_PATTERN.test(nativeHost.identity_credential)))
	)
		throw new NativeHostCredentialError("NATIVE_HOST_CREDENTIAL", "Native host credential is invalid");
	return {
		leaseToken: job.lease_token,
		publishableKey: nativeHost.publishable_key,
		...(typeof nativeHost.identity_credential === "string"
			? { identityCredential: nativeHost.identity_credential }
			: {}),
	};
}

function tokenMatches(expected: string, authorization: string | undefined): boolean {
	return bearerTokenMatches(expected, authorization);
}

const DEFAULT_CONNECTION_CONCURRENCY = 64;

function sourceMatches(expected: string | undefined, remoteAddress: string | undefined): boolean {
	if (!expected) return true;
	const normalized = remoteAddress?.startsWith("::ffff:") ? remoteAddress.slice("::ffff:".length) : remoteAddress;
	return normalized === expected;
}

export class SupabaseNativeProviderControlPlane
	implements NativeProviderControlPlane, CloudNativeToolAuthorityReader, CloudNativeToolOperationControlPlane
{
	readonly #rpcUrl: string;
	readonly #serviceKey: string;
	readonly #fetch: typeof fetch;
	readonly #identityEpoch?: { computeIdentityId: string; epoch: number };
	readonly #connectionConcurrency: number;

	constructor(
		baseUrl: string,
		serviceKey: string,
		fetchImplementation: typeof fetch = fetch,
		identityEpoch?: { computeIdentityId: string; epoch: number },
		policy?: { connectionConcurrency?: number },
	) {
		const url = new URL("/rest/v1/rpc/", nativeCloudBaseUrl(baseUrl));
		if (!serviceKey.trim() || /[\0\r\n]/.test(serviceKey)) throw new Error("Native service key is invalid");
		this.#rpcUrl = url.href;
		this.#serviceKey = serviceKey;
		this.#fetch = fetchImplementation;
		const concurrency = policy?.connectionConcurrency ?? DEFAULT_CONNECTION_CONCURRENCY;
		if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 64)
			throw new Error("Native connection concurrency policy is invalid");
		this.#connectionConcurrency = concurrency;
		if (identityEpoch && (!Number.isSafeInteger(identityEpoch.epoch) || identityEpoch.epoch < 0))
			throw new Error("Native identity generation is invalid");
		this.#identityEpoch = identityEpoch
			? {
					computeIdentityId: serviceUuid(identityEpoch.computeIdentityId, "Native local identity id"),
					epoch: identityEpoch.epoch,
				}
			: undefined;
	}

	async listAccountRefreshes(
		computeIdentityId: string,
		signal?: AbortSignal,
	): Promise<NativeProviderAccountRefresh[]> {
		if (!this.#identityEpoch || this.#identityEpoch.computeIdentityId !== computeIdentityId)
			throw new Error("Native host has no matching local identity generation");
		const result = await this.#rpc(
			"qorpera_list_native_provider_account_refreshes",
			{
				p_compute_identity_id: computeIdentityId,
				p_recovery_epoch: this.#identityEpoch.epoch,
			},
			signal,
		);
		if (!Array.isArray(result) || result.length > 64) throw new Error("Native account refresh list is invalid");
		return result.map((entry) => {
			const value = parseRecord(entry, "Native account refresh");
			if (!Number.isSafeInteger(value.connection_version) || (value.connection_version as number) < 1)
				throw new Error("Native account connection version is invalid");
			const capsuleId = serviceUuid(value.credential_capsule_id, "Native account capsule id");
			const reference = value.encrypted_capsule_reference;
			if (
				typeof reference !== "string" ||
				(reference !== `native-capsule/${capsuleId}` &&
					!(reference.startsWith("model-login/") && UUID_PATTERN.test(reference.slice("model-login/".length))))
			)
				throw new Error("Native account capsule reference is invalid");
			return {
				connectionId: serviceUuid(value.connection_id, "Native account connection id"),
				connectionVersion: value.connection_version as number,
				capsuleId,
				encryptedCapsuleReference: reference,
				nativeHarness: parseHarness(value.native_harness),
			};
		});
	}

	async describeAccountRefresh(requestId: string, capability: string, signal?: AbortSignal) {
		const value = parseNativeAccountRefreshDescription(
			await this.#rpc(
				"qorpera_describe_native_account_refresh_route",
				{
					p_request_id: requestId,
					p_capability_sha256: createHash("sha256").update(capability).digest("hex"),
				},
				signal,
			),
		);
		if (
			!this.#identityEpoch ||
			value.requestId !== requestId ||
			value.computeIdentityId !== this.#identityEpoch.computeIdentityId
		)
			throw new Error("Account refresh identity mismatch");
		return value;
	}

	async completeAccountRefresh(requestId: string, capability: string, signal?: AbortSignal): Promise<boolean> {
		if (!this.#identityEpoch) throw new Error("Account refresh identity unavailable");
		return (
			(await this.#rpc(
				"qorpera_complete_native_account_refresh",
				{
					p_request_id: requestId,
					p_capability_sha256: createHash("sha256").update(capability).digest("hex"),
					p_recovery_epoch: this.#identityEpoch.epoch,
				},
				signal,
			)) === true
		);
	}

	async recordAccountMetadata(
		computeIdentityId: string,
		account: NativeProviderAccountRefresh,
		metadata: NativeProviderAccountMetadata,
		signal?: AbortSignal,
	): Promise<void> {
		if (!this.#identityEpoch || this.#identityEpoch.computeIdentityId !== computeIdentityId)
			throw new Error("Native host has no matching local identity generation");
		await this.#rpc(
			"qorpera_record_native_provider_account_metadata",
			{
				p_compute_identity_id: computeIdentityId,
				p_recovery_epoch: this.#identityEpoch.epoch,
				p_connection_id: account.connectionId,
				p_connection_version: account.connectionVersion,
				p_credential_capsule_id: account.capsuleId,
				p_provider_account_email: metadata.providerAccountEmail ?? null,
				p_provider_account_usage: metadata.providerAccountUsage ?? null,
				p_provider_account_identity: metadata.providerAccountIdentity ?? null,
			},
			signal,
		);
	}

	async describeLogin(
		loginId: string,
		capability: string,
		signal?: AbortSignal,
	): Promise<NativeProviderLoginDescription> {
		const value = parseRecord(
			await this.#rpc(
				"qorpera_describe_native_provider_login",
				{
					p_login_id: loginId,
					p_capability_sha256: createHash("sha256").update(capability).digest("hex"),
				},
				signal,
			),
			"Native login description",
		);
		return {
			loginId: serviceUuid(value.login_id, "Native login id"),
			profileId: serviceUuid(value.profile_id, "Native login profile id"),
			clientConnectionId: serviceUuid(value.client_connection_id, "Native client connection id"),
			computeIdentityId: serviceUuid(value.compute_identity_id, "Native compute identity id"),
			...ownership(
				value.compute_identity_ownership_kind,
				value.compute_identity_owner_user_id,
				value.compute_identity_owner_scope_key,
			),
			provider: parseProvider(value.provider),
			nativeHarness: parseHarness(value.native_harness),
			expiresAt: new Date(text(value.expires_at, "Native login expiry", 64)).toISOString(),
		};
	}

	async completeLogin(input: CompleteNativeProviderLoginInput, signal?: AbortSignal): Promise<void> {
		await this.#rpc(
			"qorpera_complete_native_provider_login",
			{
				p_login_id: input.loginId,
				p_capability_sha256: createHash("sha256").update(input.capability).digest("hex"),
				p_capsule_id: input.capsuleId,
				p_encrypted_capsule_reference: input.encryptedCapsuleReference,
				p_attestation_policy_sha256: input.attestationPolicySha256,
				p_provider_account_reference: input.providerAccountReference ?? null,
				p_provider_account_email: input.providerAccountEmail ?? null,
				p_billing_source: "personal_subscription",
				p_consent_version: "qorpera-native-subscription-v1",
				p_quota_policy: {
					monthly_microusd: 1,
					reservation_microusd: 1,
					max_calls_per_run: 128,
					max_input_tokens_per_run: 100_000_000,
					max_output_tokens_per_run: 100_000_000,
					max_concurrent_runs: this.#connectionConcurrency,
				},
			},
			signal,
		);
	}

	async validateExecution(request: NativeCompanyExecutionRequest, signal?: AbortSignal): Promise<void> {
		if (!this.#identityEpoch || this.#identityEpoch.computeIdentityId !== request.authority.computeIdentityId)
			throw new Error("Native host has no matching local identity generation");
		const result = parseRecord(
			await this.#rpc(
				"qorpera_validate_native_provider_execution_lease",
				{
					p_lease_id: request.authority.leaseId,
					p_run_id: request.authority.runId,
					p_job_id: request.job.jobId,
					p_runner_id: request.authority.runnerId,
					p_assignment_id: request.authority.assignmentId,
					p_credential_capsule_id: request.authority.credentialCapsuleId,
					p_compute_identity_id: request.authority.computeIdentityId,
					p_provider: request.authority.provider,
					p_native_harness: request.authority.nativeHarness,
				},
				signal,
			),
			"Native execution generation",
		);
		if (result.compute_identity_epoch !== this.#identityEpoch.epoch)
			throw new Error("Native execution generation differs from this identity volume");
	}

	async describeToolAuthority(binding: CloudNativeToolBinding, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"qorpera_describe_native_tool_authority",
			{ p_binding: parseCloudNativeToolBinding(binding) },
			signal,
		);
	}

	async beginToolOperation(
		binding: CloudNativeToolBinding,
		input: BeginCloudRunnerOperationInput,
		signal: AbortSignal,
	): Promise<unknown> {
		if (input.operationKind !== "cloud_tool") throw new Error("Invalid native tool operation kind");
		return this.#rpc(
			"qorpera_begin_native_tool_operation",
			{
				p_binding: parseCloudNativeToolBinding(binding),
				p_receipt_id: input.receiptId,
				p_logical_operation_key: input.logicalOperationKey,
				p_input_sha256: input.inputSha256,
				p_downstream_idempotency_sha256: createHash("sha256").update(input.downstreamIdempotencyKey).digest("hex"),
				p_requires_company_revision: input.requiresCompanyRevision,
			},
			signal,
		);
	}

	async completeToolOperation(
		binding: CloudNativeToolBinding,
		input: CompleteToolOperationInput,
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"qorpera_complete_native_tool_operation",
			{
				p_binding: parseCloudNativeToolBinding(binding),
				p_receipt_id: input.receiptId,
				p_input_sha256: input.inputSha256,
				p_result: input.result,
			},
			signal,
		);
	}

	async completeFolderToolOperation(
		binding: CloudNativeToolBinding,
		input: CompleteFolderToolOperationInput,
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"qorpera_folder_complete_run_receipt",
			{
				p_binding: parseCloudNativeToolBinding(binding),
				p_receipt_id: input.receiptId,
				p_input_sha256: input.inputSha256,
				p_result: input.result,
				p_folder_commit_id: input.folderCommitId,
			},
			signal,
		);
	}

	async sendMessage(
		request: NativeCompanyExecutionRequest,
		input: CloudAgentSendInput,
		signal?: AbortSignal,
	): Promise<CloudAgentSendReceipt> {
		const message = parseCloudAgentSendInput(input);
		const receipt = await this.#rpc(
			"qorpera_send_native_agent_message",
			{
				p_lease_id: request.authority.leaseId,
				p_run_id: request.authority.runId,
				p_job_id: request.job.jobId,
				p_runner_id: request.authority.runnerId,
				p_assignment_id: request.authority.assignmentId,
				p_credential_capsule_id: request.authority.credentialCapsuleId,
				p_compute_identity_id: request.authority.computeIdentityId,
				p_provider: request.authority.provider,
				p_native_harness: request.authority.nativeHarness,
				p_idempotency_key: message.idempotencyKey,
				p_text: message.text,
				p_phase: message.phase,
			},
			signal,
		);
		return parseCloudAgentSendReceipt(receipt, request.authority.runId);
	}

	async appendInteractionRequest(
		request: NativeCompanyExecutionRequest,
		input: CloudInteractionRequestInput,
		signal?: AbortSignal,
	): Promise<CloudInteractionRequestReceipt> {
		const data = parseCloudInteractionRequestData(input.data);
		const receipt = await this.#rpc(
			"qorpera_append_native_interaction_request",
			{
				p_lease_id: request.authority.leaseId,
				p_run_id: request.authority.runId,
				p_job_id: request.job.jobId,
				p_runner_id: request.authority.runnerId,
				p_assignment_id: request.authority.assignmentId,
				p_credential_capsule_id: request.authority.credentialCapsuleId,
				p_compute_identity_id: request.authority.computeIdentityId,
				p_provider: request.authority.provider,
				p_native_harness: request.authority.nativeHarness,
				p_event_id: input.eventId,
				p_data: data,
			},
			signal,
		);
		return parseCloudInteractionRequestReceipt(receipt, input.eventId);
	}

	async #rpc(name: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
		return cloudToolRequest(
			async (requestSignal) => {
				const response = await this.#fetch(new URL(name, this.#rpcUrl), {
					method: "POST",
					headers: {
						...supabaseServiceHeaders(this.#serviceKey),
						"content-type": "application/json",
					},
					body: JSON.stringify(body),
					redirect: "error",
					signal: requestSignal,
				}).catch((error: unknown) => {
					if (requestSignal.aborted) throw error;
					throw new CloudRuntimeDiagnosticError("transport_unavailable", "Native control-plane RPC failed");
				});
				if (!response.ok) {
					const text = await cloudControlErrorBody(response);
					let error: { code: string; message: string } | undefined;
					try {
						error = text ? cloudPostgrestError(JSON.parse(text)) : undefined;
					} catch {
						error = undefined;
					}
					if (error && cloudControlRefusalCode(error.code))
						throw new CloudControlRpcRefused(
							error.code,
							error.message,
							`Native control-plane RPC failed (${response.status})`,
						);
					if (error && cloudControlTransientCode(error.code) && cloudControlEndedCode(error.code))
						throw new CloudControlRpcEnded(`Native control-plane RPC failed (${response.status})`);
					if (
						(error && cloudControlTransientCode(error.code)) ||
						(!error && (response.status >= 500 || response.status === 408 || response.status === 429))
					)
						throw new CloudRuntimeDiagnosticError(
							"transport_unavailable",
							`Native control-plane RPC failed (${response.status})`,
						);
					throw new Error(`Native control-plane RPC failed (${response.status})`);
				}
				if (!response.body) throw new Error("Native control-plane RPC returned no body");
				const reader = response.body.getReader();
				const cancel = (): void => {
					void reader.cancel().catch(() => undefined);
				};
				requestSignal.addEventListener("abort", cancel, { once: true });
				const chunks: Uint8Array[] = [];
				let bytes = 0;
				try {
					while (true) {
						requestSignal.throwIfAborted();
						const next = await reader.read().catch((error: unknown) => {
							if (requestSignal.aborted) throw error;
							throw new CloudRuntimeDiagnosticError("transport_unavailable", "Native control-plane RPC failed");
						});
						requestSignal.throwIfAborted();
						if (next.done) break;
						bytes += next.value.byteLength;
						if (bytes > MAX_REQUEST_BYTES)
							throw new Error("Native control-plane response exceeds its byte limit");
						chunks.push(next.value);
					}
					return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
				} finally {
					requestSignal.removeEventListener("abort", cancel);
					cancel();
				}
			},
			signal ?? new AbortController().signal,
			30_000,
		);
	}
}

export class SupabaseNativeCredentialCapsuleStore implements NativeCredentialCapsuleStore {
	readonly #objectUrl: string;
	readonly #fetch: typeof fetch;

	constructor(baseUrl: string, fetchImplementation: typeof fetch) {
		const url = new URL(`/storage/v1/object/${CAPSULE_BUCKET}/`, nativeCloudBaseUrl(baseUrl));
		this.#objectUrl = url.href;
		this.#fetch = fetchImplementation;
	}

	async put(reference: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
		if (bytes.byteLength > MAX_CAPSULE_BYTES) throw new Error("Native capsule exceeds its encrypted byte limit");
		await withCloudDeadline(
			async (requestSignal) => {
				const response = await this.#fetch(this.#url(reference), {
					method: "POST",
					headers: { "content-type": "application/octet-stream", "x-upsert": "true" },
					body: Uint8Array.from(bytes).buffer,
					redirect: "error",
					signal: requestSignal,
				});
				void response.body?.cancel().catch(() => undefined);
				requestSignal.throwIfAborted();
				if (!response.ok) throw new Error(`Native capsule upload failed (${response.status})`);
			},
			30_000,
			signal,
		);
	}

	async get(reference: string, signal?: AbortSignal): Promise<Uint8Array> {
		return withCloudDeadline(
			async (requestSignal) => {
				const response = await this.#fetch(this.#url(reference), {
					redirect: "error",
					signal: requestSignal,
				});
				if (!response.ok) {
					void response.body?.cancel().catch(() => undefined);
					throw new Error(`Native capsule download failed (${response.status})`);
				}
				return readBoundedCloudResponse(response, MAX_CAPSULE_BYTES, requestSignal);
			},
			30_000,
			signal,
		);
	}

	#url(reference: string): string {
		const matched = /^native-capsule\/([0-9a-f-]{36})$/.exec(reference);
		if (!matched || !UUID_PATTERN.test(matched[1] as string)) throw new Error("Native capsule reference is invalid");
		return new URL(`${matched[1]}.capsule`, this.#objectUrl).href;
	}
}

export class HttpNativeProviderHostService {
	readonly #host: NativeProviderHost;
	readonly #token: string;
	readonly #listenHost: string;
	readonly #port: number;
	readonly #trustedSource?: string;
	readonly #executions = new Map<string, { controller: AbortController; runId: string; assignmentId: string }>();
	readonly #inFlight = new Set<Promise<void>>();
	readonly #letGo = new AbortController();
	readonly #dispatch?: NativeHostDispatch;
	#server?: Server;

	constructor(
		host: NativeProviderHost,
		token: string,
		listenHost = "127.0.0.1",
		port = 0,
		trustedSource?: string,
		dispatch?: NativeHostDispatch,
	) {
		if (!TOKEN_PATTERN.test(token)) throw new Error("Native provider host token is invalid");
		if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) throw new Error("Native provider port is invalid");
		if (trustedSource !== undefined && isIP(trustedSource) !== 4) {
			throw new Error("Native provider trusted source is invalid");
		}
		this.#host = host;
		this.#token = token;
		this.#listenHost = listenHost;
		this.#port = port;
		this.#trustedSource = trustedSource;
		this.#dispatch = dispatch;
	}

	async start(): Promise<number> {
		if (this.#server) throw new Error("Native provider host is already started");
		const server = createServer((request, response) => void this.#handle(request, response));
		server.headersTimeout = 10_000;
		server.requestTimeout = 15_000;
		server.maxHeadersCount = 32;
		this.#server = server;
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(this.#port, this.#listenHost, () => {
				server.off("error", reject);
				resolve();
			});
		});
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Native provider host address is unavailable");
		return address.port;
	}

	async close(): Promise<void> {
		const server = this.#server;
		this.#server = undefined;
		for (const { controller } of this.#executions.values())
			controller.abort(new Error("Native provider host stopped"));
		this.#executions.clear();
		// WHY: the runner gives the run's lease back as soon as its connection ends, and a thread's memory is saved under that lease.
		const held = this.#inFlight.size > 0 && this.#host.holdsAtStop();
		const began = performance.now();
		const left = (most: number): number => Math.max(0, Math.min(most, STOP_WITHIN_MS - (performance.now() - began)));
		const settled = (within: number): Promise<unknown> =>
			Promise.race([Promise.allSettled([...this.#inFlight]), delay(within, undefined, { ref: false })]);
		if (held) {
			await settled(STOP_HOLD_MS);
			this.#letGo.abort();
			await settled(left(STOP_LINGER_MS));
		}
		if (server) {
			const closed = new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
			server.closeAllConnections();
			await closed;
		}
		// WHY: systemd stops the runner with this host, and a runner that is stopped no longer reports why its run ended.
		if (held) return await delay(left(STOP_LINGER_MS));
		while (this.#inFlight.size > 0) {
			await Promise.allSettled([...this.#inFlight]);
		}
	}

	#lettingGo(): Promise<never> {
		const letGo = new Promise<never>((_resolve, reject) => {
			this.#letGo.signal.addEventListener("abort", () => reject(new Error("THREAD_CUT_OFF")), { once: true });
		});
		letGo.catch(() => undefined);
		return letGo;
	}

	async #readBody(request: IncomingMessage): Promise<unknown> {
		return readBoundedJsonBody(request, {
			maxBytes: MAX_REQUEST_BYTES,
			timeoutMs: 10_000,
			timeoutError: "Native request body deadline exceeded",
			tooLargeError: "Native provider request is too large",
		});
	}

	async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		response.setHeader("cache-control", "no-store");
		if (request.method === "GET" && request.url === "/healthz") {
			response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}\n');
			return;
		}
		if (
			request.method !== "POST" ||
			!["/login", "/account-refresh", "/execute", "/cancel"].includes(request.url ?? "")
		) {
			response.writeHead(404).end();
			return;
		}
		if (!sourceMatches(this.#trustedSource, request.socket.remoteAddress)) {
			response.writeHead(403).end();
			return;
		}
		if (
			request.url !== "/login" &&
			request.url !== "/account-refresh" &&
			!tokenMatches(this.#token, request.headers.authorization)
		) {
			response.writeHead(401, { connection: "close" }).end();
			return;
		}
		try {
			const body = await this.#readBody(request);
			if (!this.#server || response.destroyed) throw new Error("Native provider request stopped");
			let value: JsonValue;
			if (request.url === "/account-refresh") {
				const parsed = parseNativeAccountRefreshRequest(body);
				if (!tokenMatches(parsed.capability, request.headers.authorization)) {
					response.writeHead(401).end();
					return;
				}
				value = await this.#host.refreshRequestedAccountMetadata(parsed);
			} else if (request.url === "/login") {
				const parsed = parseLogin(body);
				if (!tokenMatches(parsed.capability, request.headers.authorization)) {
					response.writeHead(401).end();
					return;
				}
				value = await this.#host.beginLogin(parsed);
			} else if (request.url === "/execute") {
				const parsed = parseExecution(body);
				const credential = parseNativeHostCredential(body);
				if (this.#executions.has(parsed.authority.leaseId))
					throw new Error("Native execution lease is already active");
				const releaseCredential = this.#dispatch?.begin(parsed.job.jobId, credential) ?? (() => {});
				let executeValue: JsonValue | undefined;
				let executeError: unknown;
				let hasExecuteError = false;
				const tracked = (async () => {
					try {
						const controller = new AbortController();
						this.#executions.set(parsed.authority.leaseId, {
							controller,
							runId: parsed.authority.runId,
							assignmentId: parsed.authority.assignmentId,
						});
						const disconnected = (): void => {
							if (!response.writableFinished) controller.abort(new Error("Native runner connection closed"));
						};
						response.once("close", disconnected);
						response.writeHead(200, { "content-type": "application/json" });
						response.flushHeaders();
						const keepalive = setInterval(() => {
							if (!response.destroyed && !response.writableEnded) response.write("\n");
						}, EXECUTE_KEEPALIVE_MS);
						keepalive.unref();
						try {
							executeValue = {
								schema: RESULT_SCHEMA,
								lease_id: parsed.authority.leaseId,
								result: await Promise.race([this.#host.execute(parsed, controller.signal), this.#lettingGo()]),
							};
						} finally {
							clearInterval(keepalive);
							response.off("close", disconnected);
							this.#executions.delete(parsed.authority.leaseId);
						}
					} catch (error) {
						executeError = error;
						hasExecuteError = true;
					} finally {
						releaseCredential();
					}
				})();
				this.#inFlight.add(tracked);
				try {
					await tracked;
				} finally {
					this.#inFlight.delete(tracked);
				}
				if (hasExecuteError) throw executeError;
				value = executeValue as JsonValue;
			} else {
				const cancel = parseRecord(body, "Native provider cancellation");
				if (
					cancel.schema !== CANCEL_SCHEMA ||
					Object.keys(cancel).some(
						(key) => !["schema", "lease_id", "run_id", "assignment_id", "reason"].includes(key),
					) ||
					(cancel.reason !== "cancelled" && cancel.reason !== "deadline_exceeded")
				)
					throw new Error("Native provider cancellation is invalid");
				const leaseId = serviceUuid(cancel.lease_id, "Native cancellation lease id");
				const runId = serviceUuid(cancel.run_id, "Native cancellation run id");
				const assignmentId = serviceUuid(cancel.assignment_id, "Native cancellation assignment id");
				const active = this.#executions.get(leaseId);
				if (active && (active.runId !== runId || active.assignmentId !== assignmentId))
					throw new Error("Native cancellation scope differs");
				active?.controller.abort(new Error("Native execution cancelled"));
				value = { cancelled: active !== undefined };
			}
			if (!response.headersSent) response.writeHead(200, { "content-type": "application/json" });
			response.end(`${JSON.stringify(value)}\n`);
		} catch (error) {
			const code = nativeProviderFailureCode(error);
			console.error(
				`Native provider request rejected: ${safeRequestDiagnostic(error)} [code=${code}]`.replace(
					/[A-Za-z0-9_-]{43}/g,
					"[redacted]",
				),
			);
			const rejected = `${JSON.stringify({ error: "request rejected", code })}\n`;
			if (!response.destroyed && response.headersSent) response.end(rejected);
			else if (!response.destroyed)
				response.writeHead(422, { "content-type": "application/json", connection: "close" }).end(rejected);
		}
	}
}
