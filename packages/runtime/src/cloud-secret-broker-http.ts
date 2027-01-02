import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { readBoundedCloudResponse, withCloudDeadline } from "@qorpera/cloud-client/cloud-request";
import { isRecord, type JsonValue, UUID_ANY_CASE_PATTERN as UUID } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import { CHATGPT_PLAN_CONFIRM_ROUTE_MS, ChatGptPlanSignInError } from "./cloud-chatgpt-plan-sign-in.ts";
import {
	CLAUDE_KEY_FOR_RUN_SCHEMA,
	type ClaudeKeyForRun,
	ClaudeKeyRefusedError,
	type CloudClaudeKeyVault,
	parseClaudeKeyForRun,
} from "./cloud-claude-key-vault.ts";
import {
	type ClaudeLoginFileName,
	type CloudClaudeLoginVault,
	claudeLoginSealFiles,
} from "./cloud-claude-login-vault.ts";
import {
	CLAUDE_YEAR_KEY_FOR_RUN_SCHEMA,
	type OpenedClaudeYearKey,
	parseClaudeYearKeyForRun,
} from "./cloud-claude-year-key.ts";
import {
	CODING_VALUE_CAPTURE_REQUEST_SCHEMA,
	CODING_VALUE_PREPARE_REQUEST_SCHEMA,
	type CodingValueCaptureAnswer,
	type CodingValueCaptureCall,
	type CodingValueCaptureRequest,
	type CodingValuePrepareAnswer,
	type CodingValueRefusal,
	parseCodingValueCaptureAnswer,
	parseCodingValuePrepareAnswer,
	parseCodingValueRequest,
} from "./cloud-coding-value-vault.ts";
import {
	COMPANY_ACCOUNT_FILL_REQUEST_SCHEMA,
	COMPANY_ACCOUNT_REQUEST_SCHEMA,
	type CompanyAccountAnswer,
	type CompanyAccountFillAnswer,
	type CompanyAccountFillRequest,
	type CompanyAccountRefusal,
	type CompanyAccountRequest,
	parseCompanyAccountAnswer,
	parseCompanyAccountFillAnswer,
	parseCompanyAccountFillRequest,
	parseCompanyAccountMachineFillRequest,
	parseCompanyAccountRequest,
} from "./cloud-company-account-vault.ts";
import {
	BANK_CONNECTOR_ID,
	type CloudBankChoice,
	CloudBankStartError,
	CloudConnectorOAuthError,
	type CloudConnectorOAuthFlows,
	type CloudConnectorOAuthStarted,
	connectorReturnLocation,
} from "./cloud-connector-oauth.ts";
import {
	EVENT_HOOK_CAPTURE_REQUEST_SCHEMA,
	EVENT_HOOK_FILL_REQUEST_SCHEMA,
	EVENT_HOOK_REQUEST_SCHEMA,
	type EventHookAnswer,
	type EventHookCaptureAnswer,
	type EventHookCaptureRequest,
	type EventHookFillAnswer,
	type EventHookFillRequest,
	type EventHookRefusal,
	type EventHookRequest,
	parseEventHookAnswer,
	parseEventHookCaptureAnswer,
	parseEventHookCaptureRequest,
	parseEventHookFillAnswer,
	parseEventHookFillRequest,
	parseEventHookRequest,
} from "./cloud-event-hook-vault.ts";
import {
	type CloudGeminiKeyVault,
	type GeminiKeyForRun,
	GeminiKeyInvalidError,
	isGeminiApiKeyFormat,
} from "./cloud-gemini-key-vault.ts";
import type { GmailMailboxClient } from "./cloud-gmail-mailbox.ts";
import { bearerTokenMatches, readBoundedJsonBody, writeJsonResponse } from "./cloud-http-server-kit.ts";
import { CLAUDE_LOGIN_FILES } from "./cloud-model-login-sign-in.ts";
import {
	type CloudModelLoginVault,
	type ModelLoginIssue,
	type ModelLoginIssueRequest,
	type ModelLoginRunBinding,
	parseModelLoginRunBinding,
} from "./cloud-model-login-vault.ts";
import { ClaudeCodeRefused, type CloudModelLoginSignIns } from "./cloud-model-login-vault-sign-in.ts";
import type { CloudModelLoginUsage } from "./cloud-model-login-vault-usage.ts";
import { isNativeJobHolder, parseCloudNativeToolBinding } from "./cloud-native-tool-authority.ts";
import type { CloudToolContent } from "./cloud-native-tool-boundary.ts";
import {
	type AppSecretsRequest,
	CloudSecretBroker,
	type CloudSecretCaptureRequest,
	type CloudSecretOperationRequest,
	type CodingEnvironmentRequest,
	type CodingMcpSignInRequest,
	type CodingRelaySignIn,
	type CodingRepositoryCredentialRequest,
	type CodingRepositoryFetchRequest,
	type GoogleMailboxConnection,
	parseAppSecretsRequest,
	parseCodingEnvironmentRequest,
	parseCodingMcpSignInRequest,
	parseCodingRepositoryCredentialRequest,
	parseCodingRepositoryFetchRequest,
} from "./cloud-secret-broker.ts";
import {
	CLOUD_SECRET_RELAY_TRANSPORT,
	type CloudSecretRelayTransport,
	openCloudSecretRelay,
} from "./cloud-secret-broker-relay.ts";
import type { CloudSecretBrokerCompanies } from "./cloud-secret-broker-shared.ts";
import { cloudToolJsonText } from "./cloud-tool-json.ts";
import {
	CloudSecretBrokerBusyError,
	cloudVaultDatabaseBusy,
	cloudVaultFailureClass,
} from "./cloud-vault-database-failure.ts";

const SHA = /^[0-9a-f]{64}$/;
const IDENTIFIER = /^[a-z][a-z0-9_-]{0,63}$/;
const OPERATION_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MAX_REQUEST_BYTES = 96 * 1024;
const MAX_RESPONSE_BYTES = 48 * 1024;
const MAX_CONCURRENT_RELAYS = 64;
// WHY: Cover a 35 s model-login renewal plus three 15 s save retries (80 s) while still closing inside TimeoutStopSec=90.
export const CLOUD_SECRET_BROKER_SHUTDOWN_GRACE_MS = 82_000;
const RELAY_HEADER_VALUE = /^[\x21-\x7e](?:[\x20-\x7e]{0,4094}[\x21-\x7e])?$/;
const MCP_RELAY_IDLE_MS = 5 * 60_000;
const GIT_RELAY_IDLE_MS = 2 * 60_000;
const MCP_RELAY_HEADERS = ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"];

function plainRecord(value: unknown, label: string): Record<string, unknown> {
	if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) {
		throw new Error(`${label} is invalid`);
	}
	return value;
}

function exact(value: Record<string, unknown>, keys: readonly string[], label: string): void {
	if (Object.keys(value).sort().join() !== [...keys].sort().join()) throw new Error(`${label} is invalid`);
}

export type NativeBindingProof = (binding: object, holder: string) => Promise<void>;

function tokenMatches(expected: string, authorization: string | undefined): boolean {
	return bearerTokenMatches(expected, authorization);
}

function parseFields(value: unknown): Record<string, string> {
	const input = plainRecord(value, "Cloud secret fields");
	if (Object.keys(input).length < 1 || Object.keys(input).length > 16)
		throw new Error("Cloud secret fields are invalid");
	const output: Record<string, string> = {};
	for (const [name, field] of Object.entries(input)) {
		if (!IDENTIFIER.test(name) || typeof field !== "string" || !field || Buffer.byteLength(field) > 32 * 1024) {
			throw new Error("Cloud secret fields are invalid");
		}
		output[name] = field;
	}
	return output;
}

function parseCapture(value: unknown, ticketId: string): CloudSecretCaptureRequest {
	const input = plainRecord(value, "Cloud secret capture request");
	exact(input, ["schema", "captureCapability", "fields"], "Cloud secret capture request");
	if (
		input.schema !== "qorpera.cloud-secret-capture-request/v1" ||
		typeof input.captureCapability !== "string" ||
		!/^[A-Za-z0-9_-]{32,256}$/.test(input.captureCapability)
	)
		throw new Error("Cloud secret capture request is invalid");
	return { ticketId, captureCapability: input.captureCapability, fields: parseFields(input.fields) };
}

function parseOperation(value: unknown): CloudSecretOperationRequest {
	const input = plainRecord(value, "Cloud secret operation request");
	exact(
		input,
		[
			"schema",
			"binding",
			"receiptId",
			"inputSha256",
			"grantId",
			"connectorId",
			"operationId",
			"operationVersion",
			"adapterSha256",
			"destinationOrigin",
			"idempotencyKey",
			"arguments",
		],
		"Cloud secret operation request",
	);
	if (
		input.schema !== "qorpera.cloud-secret-operation-request/v1" ||
		typeof input.receiptId !== "string" ||
		!UUID.test(input.receiptId) ||
		typeof input.inputSha256 !== "string" ||
		!SHA.test(input.inputSha256) ||
		typeof input.grantId !== "string" ||
		!UUID.test(input.grantId) ||
		typeof input.connectorId !== "string" ||
		!IDENTIFIER.test(input.connectorId) ||
		typeof input.operationId !== "string" ||
		!IDENTIFIER.test(input.operationId) ||
		!Number.isSafeInteger(input.operationVersion) ||
		(input.operationVersion as number) < 1 ||
		typeof input.adapterSha256 !== "string" ||
		!SHA.test(input.adapterSha256) ||
		typeof input.destinationOrigin !== "string" ||
		new URL(input.destinationOrigin).origin !== input.destinationOrigin ||
		!input.destinationOrigin.startsWith("https://") ||
		typeof input.idempotencyKey !== "string" ||
		!OPERATION_KEY.test(input.idempotencyKey)
	)
		throw new Error("Cloud secret operation request is invalid");
	cloudToolJsonText(input.arguments, 64 * 1024);
	return {
		binding: parseCloudNativeToolBinding(input.binding),
		receiptId: input.receiptId,
		inputSha256: input.inputSha256,
		grantId: input.grantId,
		connectorId: input.connectorId,
		operationId: input.operationId,
		operationVersion: input.operationVersion as number,
		adapterSha256: input.adapterSha256,
		destinationOrigin: input.destinationOrigin,
		idempotencyKey: input.idempotencyKey,
		arguments: structuredClone(input.arguments) as JsonValue,
	};
}

function parseRepositoryCredentialRequest(value: unknown): CodingRepositoryCredentialRequest {
	const input = plainRecord(value, "Coding repository credential request");
	exact(
		input,
		["schema", "workerId", "leaseToken", "executorOwner", "repository"],
		"Coding repository credential request",
	);
	if (input.schema !== "qorpera.coding-repository-credential-request/v1")
		throw new Error("Coding repository credential request is invalid");
	return parseCodingRepositoryCredentialRequest({
		workerId: input.workerId,
		leaseToken: input.leaseToken,
		executorOwner: input.executorOwner,
		repository: input.repository,
	});
}

function parseCodingEnvironmentHttpRequest(value: unknown): CodingEnvironmentRequest {
	const input = plainRecord(value, "Coding environment request");
	const keys = ["schema", "workerId", "leaseToken", "executorOwner"];
	exact(input, Object.hasOwn(input, "repository") ? [...keys, "repository"] : keys, "Coding environment request");
	if (input.schema !== "qorpera.coding-environment-request/v1")
		throw new Error("Coding environment request is invalid");
	return parseCodingEnvironmentRequest({
		workerId: input.workerId,
		leaseToken: input.leaseToken,
		executorOwner: input.executorOwner,
		...(Object.hasOwn(input, "repository") ? { repository: input.repository ?? "" } : {}),
	});
}

function parseAppSecretsHttpRequest(value: unknown): AppSecretsRequest {
	const input = plainRecord(value, "App secrets request");
	const allowed = ["schema", "siteId", "scope", "targetEnv", "executorOwner", "machineIdSha256", "deploymentId"];
	const required = ["schema", "siteId", "scope", "targetEnv", "executorOwner", "machineIdSha256"];
	if (
		Object.keys(input).some((key) => !allowed.includes(key)) ||
		required.some((key) => !Object.hasOwn(input, key)) ||
		input.schema !== "qorpera.app-secrets-request/v1"
	) {
		throw new Error("App secrets request is invalid");
	}
	return parseAppSecretsRequest({
		siteId: input.siteId,
		scope: input.scope,
		targetEnv: input.targetEnv,
		executorOwner: input.executorOwner,
		machineIdSha256: input.machineIdSha256,
		...(Object.hasOwn(input, "deploymentId") ? { deploymentId: input.deploymentId } : {}),
	});
}

interface RelayRequest {
	readonly method: "GET" | "POST" | "DELETE";
	readonly path: string;
	readonly headers: Readonly<Record<string, string>>;
}

type RelayShape =
	| { readonly kind: "mcp"; readonly binding: CodingMcpSignInRequest; readonly relay: RelayRequest }
	| {
			readonly kind: "git";
			readonly binding: CodingRepositoryFetchRequest;
			readonly relay: RelayRequest;
			readonly answerType: string;
	  };

function relayHeader(request: IncomingMessage, name: string): string | undefined {
	const values = request.headersDistinct[name];
	if (values === undefined) return undefined;
	if (values.length !== 1 || !RELAY_HEADER_VALUE.test(values[0])) throw new Error("Coding relay request is invalid");
	return values[0];
}

function relayHeaders(request: IncomingMessage, names: readonly string[]): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const name of names) {
		const value = relayHeader(request, name);
		if (value !== undefined) headers[name] = value;
	}
	return headers;
}

function relayBinding(
	request: IncomingMessage,
	url: URL,
): { workerId: unknown; leaseToken: unknown; executorOwner: unknown } {
	const keys = [...url.searchParams.keys()];
	if (keys.length > 1 || keys.some((key) => key !== "company")) throw new Error("Coding relay request is invalid");
	return {
		workerId: relayHeader(request, "x-qorpera-coding-worker"),
		leaseToken: relayHeader(request, "x-qorpera-coding-lease"),
		executorOwner: relayHeader(request, "x-qorpera-coding-executor"),
	};
}

function relayBody(request: IncomingMessage): Record<string, string> {
	const length = relayHeader(request, "content-length");
	if (request.method === "POST") return length === undefined ? {} : { "content-length": length };
	if (request.headers["transfer-encoding"] !== undefined || (length !== undefined && length !== "0"))
		throw new Error("Coding relay request is invalid");
	return {};
}

function parseMcpRelayRequest(request: IncomingMessage, url: URL): RelayShape {
	const target = relayHeader(request, "x-qorpera-mcp-url");
	if (
		target === undefined ||
		!/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:[/?][^#]*)?$/.test(target) ||
		request.headers["content-encoding"] !== undefined
	)
		throw new Error("Coding relay request is invalid");
	const server = new URL(target);
	if (server.username || server.password || server.hash) throw new Error("Coding relay request is invalid");
	return {
		kind: "mcp",
		binding: parseCodingMcpSignInRequest({ ...relayBinding(request, url), origin: server.origin }),
		relay: {
			method: request.method as RelayRequest["method"],
			path: `${server.pathname}${server.search}`,
			headers: { ...relayHeaders(request, MCP_RELAY_HEADERS), ...relayBody(request) },
		},
	};
}

function parseGitRelayRequest(request: IncomingMessage, url: URL, refs: boolean): RelayShape {
	const headers = relayHeaders(request, ["content-type", "content-encoding", "accept", "git-protocol"]);
	const type = headers["content-type"];
	const encoding = headers["content-encoding"];
	if (
		(headers["git-protocol"] !== undefined && !/^version=[0-9]$/.test(headers["git-protocol"])) ||
		(refs
			? type !== undefined || encoding !== undefined
			: type !== "application/x-git-upload-pack-request" || (encoding !== undefined && encoding !== "gzip"))
	)
		throw new Error("Coding relay request is invalid");
	return {
		kind: "git",
		binding: parseCodingRepositoryFetchRequest({
			...relayBinding(request, url),
			repository: relayHeader(request, "x-qorpera-coding-repository"),
		}),
		relay: {
			method: refs ? "GET" : "POST",
			path: refs ? "/info/refs?service=git-upload-pack" : "/git-upload-pack",
			headers: { ...headers, ...relayBody(request), "user-agent": "qorpera-cloud-secret-broker" },
		},
		answerType: refs ? "application/x-git-upload-pack-advertisement" : "application/x-git-upload-pack-result",
	};
}

function relayAnswerHeader(answer: IncomingMessage, name: string): string | undefined {
	const value = answer.headers[name];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !RELAY_HEADER_VALUE.test(value)) throw new Error("Coding relay answer is refused");
	return value;
}

function parseModelLoginRequest(value: unknown): ModelLoginIssueRequest {
	const input = plainRecord(value, "Model login request");
	exact(input, ["schema", "binding", "knownVersion"], "Model login request");
	if (
		input.schema !== "qorpera.model-login-request/v1" ||
		(input.knownVersion !== null &&
			(typeof input.knownVersion !== "number" ||
				!Number.isSafeInteger(input.knownVersion) ||
				input.knownVersion < 1))
	)
		throw new Error("Model login request is invalid");
	return { binding: parseModelLoginRunBinding(input.binding), knownVersion: input.knownVersion };
}

function parseClaudeLoginOpenRequest(value: unknown): { binding: ModelLoginRunBinding; knownVersion?: number } {
	const input = plainRecord(value, "Claude login request");
	exact(
		input,
		input.knownVersion === undefined ? ["schema", "binding"] : ["schema", "binding", "knownVersion"],
		"Claude login request",
	);
	if (
		input.schema !== "qorpera.claude-login-open-request/v1" ||
		(input.knownVersion !== undefined &&
			(typeof input.knownVersion !== "number" ||
				!Number.isSafeInteger(input.knownVersion) ||
				input.knownVersion < 1))
	)
		throw new Error("Claude login request is invalid");
	return {
		binding: parseModelLoginRunBinding(input.binding),
		...(input.knownVersion === undefined ? {} : { knownVersion: input.knownVersion as number }),
	};
}

function parseClaudeLoginSealRequest(value: unknown): {
	binding: ModelLoginRunBinding;
	claudeLoginId: string;
	baseVersion: number;
	baseEnvelopeSha256: string;
	files: Record<string, string>;
} {
	const input = plainRecord(value, "Claude login seal-back");
	exact(
		input,
		["schema", "binding", "claudeLoginId", "baseVersion", "baseEnvelopeSha256", "files"],
		"Claude login seal-back",
	);
	if (
		input.schema !== "qorpera.claude-login-seal-request/v1" ||
		typeof input.claudeLoginId !== "string" ||
		!UUID.test(input.claudeLoginId) ||
		typeof input.baseVersion !== "number" ||
		!Number.isSafeInteger(input.baseVersion) ||
		input.baseVersion < 1 ||
		typeof input.baseEnvelopeSha256 !== "string" ||
		!SHA.test(input.baseEnvelopeSha256)
	)
		throw new Error("Claude login seal-back is invalid");
	return {
		binding: parseModelLoginRunBinding(input.binding),
		claudeLoginId: input.claudeLoginId.toLowerCase(),
		baseVersion: input.baseVersion,
		baseEnvelopeSha256: input.baseEnvelopeSha256,
		files: claudeLoginSealFiles(input.files),
	};
}

function parseClaudeKeySaveRequest(
	value: unknown,
	ticketId: string,
): { ticketId: string; capability: string; apiKey: string } {
	const input = plainRecord(value, "Claude key save request");
	exact(input, ["schema", "capability", "apiKey"], "Claude key save request");
	if (
		input.schema !== "qorpera.claude-key-save-request/v1" ||
		typeof input.capability !== "string" ||
		!/^[A-Za-z0-9_-]{32,256}$/.test(input.capability) ||
		typeof input.apiKey !== "string"
	)
		throw new Error("Claude key save request is invalid");
	return { ticketId: ticketId.toLowerCase(), capability: input.capability, apiKey: input.apiKey };
}

function parseGeminiKeySaveRequest(
	value: unknown,
	ticketId: string,
): { ticketId: string; capability: string; apiKey: string } {
	const input = plainRecord(value, "Gemini key save request");
	exact(input, ["schema", "capability", "apiKey"], "Gemini key save request");
	if (
		input.schema !== "qorpera.gemini-key-save-request/v1" ||
		typeof input.capability !== "string" ||
		!/^[A-Za-z0-9_-]{32,256}$/.test(input.capability) ||
		typeof input.apiKey !== "string" ||
		input.apiKey.length > 512
	)
		throw new Error("Gemini key save request is invalid");
	return { ticketId: ticketId.toLowerCase(), capability: input.capability, apiKey: input.apiKey };
}

function parseGeminiKeyCheckRequest(value: unknown, ticketId: string): { ticketId: string; capability: string } {
	const input = plainRecord(value, "Gemini key check request");
	exact(input, ["schema", "capability"], "Gemini key check request");
	if (
		input.schema !== "qorpera.gemini-key-check-request/v1" ||
		typeof input.capability !== "string" ||
		!/^[A-Za-z0-9_-]{32,256}$/.test(input.capability)
	)
		throw new Error("Gemini key check request is invalid");
	return { ticketId: ticketId.toLowerCase(), capability: input.capability };
}

function parseGeminiKeyOpenRequest(value: unknown): ModelLoginRunBinding {
	const input = plainRecord(value, "Gemini key open request");
	exact(input, ["schema", "binding"], "Gemini key open request");
	if (input.schema !== "qorpera.gemini-key-open-request/v1") throw new Error("Gemini key open request is invalid");
	return parseModelLoginRunBinding(input.binding);
}

function parseModelLogin(value: unknown): ModelLoginIssue {
	const input = plainRecord(value, "Model login");
	if (input.loginKind !== undefined) {
		exact(input, ["schema", "loginKind", "version", "accessExpiresAt", "accessToken"], "Model login");
		if (
			input.schema !== "qorpera.model-login/v1" ||
			input.loginKind !== "chatgpt_plan" ||
			typeof input.version !== "number" ||
			!Number.isSafeInteger(input.version) ||
			input.version < 1 ||
			typeof input.accessExpiresAt !== "string" ||
			!Number.isFinite(Date.parse(input.accessExpiresAt)) ||
			(input.accessToken !== null &&
				(typeof input.accessToken !== "string" || !/^[\x21-\x7e]{1,16384}$/.test(input.accessToken)))
		)
			throw new Error("Model login is invalid");
		return {
			schema: "qorpera.model-login/v1",
			loginKind: "chatgpt_plan",
			version: input.version,
			accessExpiresAt: input.accessExpiresAt,
			accessToken: input.accessToken,
		};
	}
	exact(input, ["schema", "version", "accessExpiresAt", "authJson"], "Model login");
	if (
		input.schema !== "qorpera.model-login/v1" ||
		typeof input.version !== "number" ||
		!Number.isSafeInteger(input.version) ||
		input.version < 1 ||
		typeof input.accessExpiresAt !== "string" ||
		!Number.isFinite(Date.parse(input.accessExpiresAt)) ||
		(input.authJson !== null && typeof input.authJson !== "string")
	)
		throw new Error("Model login is invalid");
	return {
		schema: "qorpera.model-login/v1",
		version: input.version,
		accessExpiresAt: input.accessExpiresAt,
		authJson: input.authJson,
	};
}

function parseContent(value: unknown): CloudToolContent {
	const input = plainRecord(value, "Cloud secret broker response");
	exact(input, ["kind", "value"], "Cloud secret broker response");
	if ((input.kind !== "text" && input.kind !== "json") || (input.kind === "text" && typeof input.value !== "string"))
		throw new Error("Cloud secret broker response is invalid");
	cloudToolJsonText(input, 32 * 1024);
	return structuredClone(input) as CloudToolContent;
}

function parseOAuthStart(value: unknown): {
	captureCapability: string;
	returnTo: string;
	browserProofSha256: string;
	bank?: CloudBankChoice;
} {
	const input = plainRecord(value, "Connector authorization start");
	const bank = Object.hasOwn(input, "bank") ? plainRecord(input.bank, "Connector authorization start") : undefined;
	exact(
		input,
		["schema", "captureCapability", "returnTo", "browserProofSha256", ...(bank ? ["bank"] : [])],
		"Connector authorization start",
	);
	if (bank) exact(bank, ["name", "country", "psuType"], "Connector authorization start");
	if (
		input.schema !== "qorpera.cloud-connector-oauth-start/v2" ||
		typeof input.captureCapability !== "string" ||
		!/^[A-Za-z0-9_-]{32,256}$/.test(input.captureCapability) ||
		typeof input.returnTo !== "string" ||
		input.returnTo.length > 2048 ||
		typeof input.browserProofSha256 !== "string" ||
		!/^[0-9a-f]{64}$/.test(input.browserProofSha256)
	)
		throw new Error("Connector authorization start is invalid");
	return {
		captureCapability: input.captureCapability,
		returnTo: input.returnTo,
		browserProofSha256: input.browserProofSha256,
		...(bank ? { bank: bank as unknown as CloudBankChoice } : {}),
	};
}

function parseOAuthConfirm(value: unknown): { confirmation: string; browserProof: string } {
	const input = plainRecord(value, "Connector authorization confirmation");
	exact(input, ["schema", "confirmation", "browserProof"], "Connector authorization confirmation");
	if (
		input.schema !== "qorpera.cloud-connector-oauth-confirm/v1" ||
		typeof input.confirmation !== "string" ||
		!/^[A-Za-z0-9_-]{43}$/.test(input.confirmation) ||
		typeof input.browserProof !== "string" ||
		!/^[A-Za-z0-9_-]{43}$/.test(input.browserProof)
	)
		throw new Error("Connector authorization confirmation is invalid");
	return { confirmation: input.confirmation, browserProof: input.browserProof };
}

async function readRequest(request: IncomingMessage): Promise<unknown> {
	return readBoundedJsonBody(request, {
		maxBytes: MAX_REQUEST_BYTES,
		timeoutMs: 10_000,
		timeoutError: "Cloud secret broker request timed out",
		tooLargeError: "Cloud secret broker request is too large",
		zeroize: true,
	});
}

function response(reply: ServerResponse, status: number, value: JsonValue, headers: Record<string, string> = {}): void {
	writeJsonResponse(reply, status, value, { headers, closeUnread: true });
}

function redirect(reply: ServerResponse, location: string): void {
	reply.writeHead(303, {
		location,
		"cache-control": "no-store",
		"content-length": 0,
		"referrer-policy": "no-referrer",
	});
	reply.end();
}

function plainPage(reply: ServerResponse, status: number, text: string): void {
	const body = `${text}\n`;
	reply.writeHead(status, {
		"content-type": "text/plain; charset=utf-8",
		"content-length": Buffer.byteLength(body),
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		"referrer-policy": "no-referrer",
	});
	reply.end(body);
}

export function parseMemberOrigin(value: unknown): string {
	if (typeof value !== "string") throw new Error("Cloud secret broker member origin is invalid");
	const url = new URL(value);
	if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/")
		throw new Error("Cloud secret broker member origin is invalid");
	return url.origin;
}

function corsHeaders(origin: string): Record<string, string> {
	return {
		"access-control-allow-origin": origin,
		"access-control-allow-methods": "POST",
		"access-control-allow-headers": "content-type",
		"access-control-max-age": "600",
		vary: "origin",
	};
}

export interface HttpCloudSecretBrokerServiceOptions {
	readonly host?: string;
	readonly port?: number;
	readonly memberOrigins?: readonly string[];
	readonly oauth?: CloudConnectorOAuthFlows;
	readonly gmailMailbox?: Pick<GmailMailboxClient, "address">;
	readonly codingExecutorToken?: string;
	readonly relayTransport?: CloudSecretRelayTransport;
	readonly proveBinding?: NativeBindingProof;
	readonly modelLogins?: CloudModelLoginVault;
	readonly modelLoginSignIns?: CloudModelLoginSignIns;
	readonly modelLoginUsage?: CloudModelLoginUsage;
	readonly geminiKeys?: CloudGeminiKeyVault;
}

interface RequestScope {
	readonly companyId?: string;
	readonly broker: CloudSecretBroker;
	readonly modelLogins: CloudModelLoginVault | undefined;
	readonly modelLoginSignIns: CloudModelLoginSignIns | undefined;
	readonly modelLoginUsage: CloudModelLoginUsage | undefined;
	readonly claudeLogins?: CloudClaudeLoginVault;
	readonly claudeKeys?: CloudClaudeKeyVault;
	readonly geminiKeys?: CloudGeminiKeyVault;
}

export class HttpCloudSecretBrokerService {
	readonly #broker: CloudSecretBroker | undefined;
	readonly #companies: CloudSecretBrokerCompanies | undefined;
	readonly #runtimeToken: string;
	readonly #host: string;
	readonly #port: number;
	readonly #memberOrigins: ReadonlySet<string>;
	readonly #oauth: CloudConnectorOAuthFlows | undefined;
	readonly #gmailMailbox: Pick<GmailMailboxClient, "address"> | undefined;
	readonly #codingExecutorToken: string | undefined;
	readonly #relayTransport: CloudSecretRelayTransport;
	readonly #proveBinding: NativeBindingProof | undefined;
	readonly #modelLogins: CloudModelLoginVault | undefined;
	readonly #modelLoginSignIns: CloudModelLoginSignIns | undefined;
	readonly #modelLoginUsage: CloudModelLoginUsage | undefined;
	readonly #geminiKeys: CloudGeminiKeyVault | undefined;
	#server?: Server;
	#closingServer?: Server;
	#closing = false;
	#closePromise?: Promise<void>;
	#inFlight = 0;
	#activeRelays = 0;
	#shutdown = new AbortController();
	readonly #relayAborts = new Set<AbortController>();
	readonly #drainWaiters = new Set<() => void>();
	readonly #backgroundTasks = new Set<Promise<void>>();

	constructor(
		target: CloudSecretBroker | CloudSecretBrokerCompanies,
		runtimeToken: string,
		hostOrOptions: string | HttpCloudSecretBrokerServiceOptions = "127.0.0.1",
		port = 0,
		memberOrigins: readonly string[] = [],
	) {
		const options: HttpCloudSecretBrokerServiceOptions =
			typeof hostOrOptions === "string" ? { host: hostOrOptions, port, memberOrigins } : hostOrOptions;
		const host = options.host ?? "127.0.0.1";
		const listenPort = options.port ?? 0;
		const origins = options.memberOrigins ?? [];
		if (
			!TOKEN.test(runtimeToken) ||
			!["127.0.0.1", "::1"].includes(host) ||
			!Number.isSafeInteger(listenPort) ||
			listenPort < 0 ||
			listenPort > 65_535 ||
			origins.length > 16 ||
			(options.codingExecutorToken !== undefined &&
				(!TOKEN.test(options.codingExecutorToken) || options.codingExecutorToken === runtimeToken))
		) {
			throw new Error("Cloud secret broker service configuration is invalid");
		}
		if (target instanceof CloudSecretBroker) this.#broker = target;
		else {
			if (options.modelLogins || options.modelLoginSignIns || options.modelLoginUsage || options.geminiKeys)
				throw new Error("Cloud secret broker service configuration is invalid");
			this.#companies = target;
		}
		this.#runtimeToken = runtimeToken;
		this.#host = host;
		this.#port = listenPort;
		this.#memberOrigins = new Set(origins.map(parseMemberOrigin));
		this.#oauth = options.oauth;
		this.#gmailMailbox = options.gmailMailbox;
		this.#codingExecutorToken = options.codingExecutorToken;
		this.#relayTransport = options.relayTransport ?? CLOUD_SECRET_RELAY_TRANSPORT;
		this.#proveBinding = options.proveBinding;
		this.#modelLogins = options.modelLogins;
		this.#modelLoginSignIns = options.modelLoginSignIns;
		this.#modelLoginUsage = options.modelLoginUsage;
		this.#geminiKeys = options.geminiKeys;
	}

	async start(): Promise<number> {
		if (this.#server) throw new Error("Cloud secret broker service is already running");
		this.#closing = false;
		this.#closePromise = undefined;
		this.#shutdown = new AbortController();
		const server = createServer((request, reply) => {
			void this.#handle(request, reply).catch(() => reply.destroy());
		});
		// WHY: Disable server-wide requestTimeout so long streaming POST relays are not cut at 15 s; headersTimeout bounds headers, readRequest() bounds JSON bodies, #relay sets idleMs, and early rejections close unread bodies.
		server.requestTimeout = 0;
		server.headersTimeout = 10_000;
		server.keepAliveTimeout = 5000;
		server.maxRequestsPerSocket = 10;
		server.maxConnections = 256;
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(this.#port, this.#host, () => {
				server.removeListener("error", reject);
				resolve();
			});
		});
		this.#server = server;
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Cloud secret broker service address is invalid");
		return address.port;
	}

	get requestTimeout(): number | undefined {
		return this.#server?.requestTimeout;
	}

	get maxConnections(): number | undefined {
		return this.#server?.maxConnections;
	}

	#notifyDrain(): void {
		if (this.#inFlight === 0 && this.#backgroundTasks.size === 0) {
			for (const notify of [...this.#drainWaiters]) notify();
		}
	}

	async close(graceMs = CLOUD_SECRET_BROKER_SHUTDOWN_GRACE_MS): Promise<void> {
		if (this.#closePromise) return this.#closePromise;
		const server = this.#server;
		if (!server) return;
		this.#closing = true;
		this.#server = undefined;
		this.#closingServer = server;
		const shuttingDown = (async () => {
			// WHY: Abort long-lived streaming relays at once while letting non-relay requests and oauth.abandon drain within grace before TimeoutStopSec.
			const shutdownError = new Error("Cloud secret broker shutting down");
			for (const controller of this.#relayAborts) controller.abort(shutdownError);
			const closed = new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
			const boundedGraceMs = Number.isFinite(graceMs) ? Math.max(0, graceMs) : CLOUD_SECRET_BROKER_SHUTDOWN_GRACE_MS;
			const deadlineAt = Date.now() + boundedGraceMs;
			server.closeIdleConnections();
			let timedOut = boundedGraceMs === 0;
			if ((this.#inFlight > 0 || this.#backgroundTasks.size > 0) && boundedGraceMs > 0) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await new Promise<void>((resolve) => {
						const done = () => {
							this.#drainWaiters.delete(done);
							resolve();
						};
						this.#drainWaiters.add(done);
						if (this.#inFlight === 0 && this.#backgroundTasks.size === 0) {
							done();
							return;
						}
						timer = setTimeout(() => {
							timedOut = true;
							done();
						}, boundedGraceMs);
						timer.unref?.();
					});
				} finally {
					if (timer) clearTimeout(timer);
				}
			}
			if (timedOut || this.#inFlight > 0 || this.#backgroundTasks.size > 0) {
				this.#shutdown.abort(shutdownError);
			}
			if (this.#inFlight > 0 || boundedGraceMs === 0) {
				server.closeAllConnections();
				await closed;
				return;
			}
			server.closeIdleConnections();
			let closeTimer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					closed,
					new Promise<void>((resolve) => {
						closeTimer = setTimeout(
							() => {
								this.#shutdown.abort(shutdownError);
								server.closeAllConnections();
								resolve();
							},
							Math.max(1, deadlineAt - Date.now()),
						);
						closeTimer.unref?.();
					}),
				]);
			} finally {
				if (closeTimer) clearTimeout(closeTimer);
			}
			await closed;
		})();
		this.#closePromise = shuttingDown;
		try {
			await shuttingDown;
		} finally {
			if (this.#closingServer === server) this.#closingServer = undefined;
			if (this.#closePromise === shuttingDown) this.#closePromise = undefined;
		}
	}

	#scoped<T>(
		work: (signal: AbortSignal) => Promise<T>,
		deadlineMs: number,
		extra: readonly AbortSignal[] = [],
	): Promise<T> {
		return withAbortScopes([this.#shutdown.signal, ...extra], work, deadlineMs);
	}

	async #scope(companyId: string | undefined): Promise<RequestScope | undefined> {
		const companies = this.#companies;
		if (!companies) {
			return {
				broker: this.#broker as CloudSecretBroker,
				modelLogins: this.#modelLogins,
				modelLoginSignIns: this.#modelLoginSignIns,
				modelLoginUsage: this.#modelLoginUsage,
				...(this.#geminiKeys ? { geminiKeys: this.#geminiKeys } : {}),
			};
		}
		if (companyId === undefined || !UUID.test(companyId)) return undefined;
		return this.#scoped((signal) => companies.resolve(companyId, signal), 10_000);
	}

	async #proven(request: IncomingMessage, binding: object): Promise<void> {
		const holder = request.headers["x-qorpera-identity"];
		if (!isNativeJobHolder(holder) || !this.#proveBinding) throw new Error("Native binding proof is missing");
		await this.#proveBinding(binding, holder);
	}

	async #relay(path: string, url: URL, request: IncomingMessage, reply: ServerResponse): Promise<void> {
		if (this.#closing || this.#activeRelays >= MAX_CONCURRENT_RELAYS) {
			response(reply, 503, { schema: "qorpera.cloud-secret-error/v1", error: "busy" }, { connection: "close" });
			return;
		}
		const controller = new AbortController();
		const onReplyClose = (): void => controller.abort();
		const onShutdown = (): void => controller.abort(this.#shutdown.signal.reason);
		reply.once("close", onReplyClose);
		if (this.#shutdown.signal.aborted) controller.abort(this.#shutdown.signal.reason);
		else this.#shutdown.signal.addEventListener("abort", onShutdown, { once: true });
		this.#activeRelays += 1;
		this.#relayAborts.add(controller);
		try {
			const mcp = path === "/v1/coding-mcp";
			const methods = mcp ? ["GET", "POST", "DELETE"] : [path.endsWith("/refs") ? "GET" : "POST"];
			if (!methods.includes(request.method ?? "")) {
				response(reply, 404, { schema: "qorpera.cloud-secret-error/v1", error: "not_found" });
				return;
			}
			const shape = mcp
				? parseMcpRelayRequest(request, url)
				: parseGitRelayRequest(request, url, path.endsWith("/refs"));
			const scope = await this.#scope(url.searchParams.get("company")?.toLowerCase());
			if (!scope) {
				response(reply, 404, { schema: "qorpera.cloud-secret-error/v1", error: "not_found" });
				return;
			}
			const signIn: CodingRelaySignIn = await this.#scoped(
				(signal) =>
					shape.kind === "mcp"
						? scope.broker.codingMcpSignIn(shape.binding, signal, scope.companyId)
						: scope.broker.codingRepositoryFetch(shape.binding, signal, scope.companyId),
				10_000,
				[controller.signal],
			);
			const idleMs = shape.kind === "mcp" ? MCP_RELAY_IDLE_MS : GIT_RELAY_IDLE_MS;
			const onRequestTimeout = () => controller.abort();
			const onReplyTimeout = () => reply.destroy();
			request.setTimeout(idleMs, onRequestTimeout);
			let answer: IncomingMessage | undefined;
			try {
				answer = await openCloudSecretRelay(
					this.#relayTransport,
					{
						origin: signIn.origin,
						method: shape.relay.method,
						path: `${signIn.path}${shape.relay.path}`,
						headers: { ...shape.relay.headers, [signIn.headerName]: signIn.headerValue },
						body: shape.relay.method === "POST" ? request : undefined,
						idleMs,
					},
					controller.signal,
				);
				const status = answer.statusCode ?? 0;
				const type = relayAnswerHeader(answer, "content-type");
				const session = shape.kind === "mcp" ? relayAnswerHeader(answer, "mcp-session-id") : undefined;
				const encoding = answer.headers["content-encoding"];
				if (
					status < 200 ||
					(status >= 300 && status < 400) ||
					status > 599 ||
					(encoding !== undefined && encoding !== "identity") ||
					(shape.kind === "git" && status === 200 && type !== shape.answerType)
				)
					throw new Error("Coding relay answer is refused");
				reply.writeHead(status, {
					"cache-control": "no-store",
					...(type === undefined ? {} : { "content-type": type }),
					...(session === undefined ? {} : { "mcp-session-id": session }),
				});
				reply.flushHeaders();
				reply.setTimeout(idleMs, onReplyTimeout);
				await pipeline(answer, reply);
			} catch (error) {
				controller.abort(error);
				answer?.destroy();
				throw error;
			} finally {
				request.off("timeout", onRequestTimeout);
				reply.off("timeout", onReplyTimeout);
				reply.setTimeout(0);
			}
		} finally {
			reply.off("close", onReplyClose);
			this.#shutdown.signal.removeEventListener("abort", onShutdown);
			this.#relayAborts.delete(controller);
			this.#activeRelays -= 1;
		}
	}

	async #dispatchRuntimeRoute(
		path: string,
		request: IncomingMessage,
		reply: ServerResponse,
		scope: RequestScope,
	): Promise<boolean> {
		if (!tokenMatches(this.#runtimeToken, request.headers.authorization)) return false;
		const routes: Readonly<
			Record<
				string,
				{
					readonly available: boolean;
					readonly deadlineMs: number;
					readonly handle: (body: unknown, signal: AbortSignal) => Promise<JsonValue>;
					readonly bindingOf: (body: unknown) => object;
				}
			>
		> = {
			"/v1/operations": {
				available: true,
				deadlineMs: 35_000,
				bindingOf: (body) => (body as CloudSecretOperationRequest).binding,
				handle: async (body, signal) =>
					(await scope.broker.execute(body as CloudSecretOperationRequest, signal)) as unknown as JsonValue,
			},
			"/v1/company-accounts": {
				available: true,
				deadlineMs: 35_000,
				bindingOf: (body) => (body as CompanyAccountRequest).binding,
				handle: async (body, signal) =>
					(await scope.broker.companyAccount(body as CompanyAccountRequest, signal)) as unknown as JsonValue,
			},
			"/v1/company-account-fills": {
				available: true,
				deadlineMs: 35_000,
				bindingOf: (body) => (body as CompanyAccountFillRequest).binding,
				handle: async (body, signal) =>
					(await scope.broker.companyAccountFill(
						body as CompanyAccountFillRequest,
						signal,
					)) as unknown as JsonValue,
			},
			"/v1/event-hooks": {
				available: true,
				deadlineMs: 12_000,
				bindingOf: (body) => (body as EventHookRequest).binding,
				handle: async (body, signal) =>
					(await scope.broker.eventHook(body as EventHookRequest, signal)) as unknown as JsonValue,
			},
			"/v1/event-hook-fills": {
				available: true,
				deadlineMs: 15_000,
				bindingOf: (body) => (body as EventHookFillRequest).binding,
				handle: async (body, signal) =>
					(await scope.broker.eventHookFill(body as EventHookFillRequest, signal)) as unknown as JsonValue,
			},
			"/v1/event-hook-captures": {
				available: true,
				deadlineMs: 15_000,
				bindingOf: (body) => (body as EventHookCaptureRequest).binding,
				handle: async (body, signal) =>
					(await scope.broker.eventHookCapture(body as EventHookCaptureRequest, signal)) as unknown as JsonValue,
			},
			"/v1/coding-value-captures": {
				available: true,
				deadlineMs: 15_000,
				bindingOf: (body) => {
					const value = body as ReturnType<typeof parseCodingValueRequest>;
					return "prepare" in value ? value.prepare.binding : value.capture.binding;
				},
				handle: async (body, signal) => {
					const value = body as ReturnType<typeof parseCodingValueRequest>;
					return ("prepare" in value
						? await scope.broker.codingValuePrepare(value.prepare, signal)
						: await scope.broker.codingValueCapture(value.capture, signal)) as unknown as JsonValue;
				},
			},
			"/v1/model-logins": {
				available: scope.modelLogins !== undefined,
				deadlineMs: 60_000,
				bindingOf: (body) => (body as ModelLoginIssueRequest).binding,
				handle: async (body, signal) => ({
					...(await (scope.modelLogins as CloudModelLoginVault).issue(body as ModelLoginIssueRequest, signal)),
				}),
			},
			"/v1/claude-logins/open": {
				available: scope.claudeLogins !== undefined,
				deadlineMs: 20_000,
				bindingOf: (body) => (body as ReturnType<typeof parseClaudeLoginOpenRequest>).binding,
				handle: async (body, signal) => ({
					...(await (scope.claudeLogins as CloudClaudeLoginVault).open(
						body as ReturnType<typeof parseClaudeLoginOpenRequest>,
						signal,
					)),
				}),
			},
			"/v1/claude-logins/seal": {
				available: scope.claudeLogins !== undefined,
				deadlineMs: 20_000,
				bindingOf: (body) => (body as ReturnType<typeof parseClaudeLoginSealRequest>).binding,
				handle: async (body, signal) => ({
					...(await (scope.claudeLogins as CloudClaudeLoginVault).sealBack(
						body as ReturnType<typeof parseClaudeLoginSealRequest>,
						signal,
					)),
				}),
			},
			"/v1/gemini-keys/open": {
				available: scope.geminiKeys !== undefined,
				deadlineMs: 20_000,
				bindingOf: (body) => body as ModelLoginRunBinding,
				handle: async (body, signal) => ({
					...(await (scope.geminiKeys as CloudGeminiKeyVault).open(body as ModelLoginRunBinding, signal)),
				}),
			},
		};
		const parsers: Readonly<Record<string, (value: unknown) => unknown>> = {
			"/v1/operations": parseOperation,
			"/v1/company-accounts": parseCompanyAccountRequest,
			"/v1/company-account-fills": parseCompanyAccountFillRequest,
			"/v1/event-hooks": parseEventHookRequest,
			"/v1/event-hook-fills": parseEventHookFillRequest,
			"/v1/event-hook-captures": parseEventHookCaptureRequest,
			"/v1/coding-value-captures": parseCodingValueRequest,
			"/v1/model-logins": parseModelLoginRequest,
			"/v1/claude-logins/open": parseClaudeLoginOpenRequest,
			"/v1/claude-logins/seal": parseClaudeLoginSealRequest,
			"/v1/gemini-keys/open": parseGeminiKeyOpenRequest,
		};
		const route = Object.hasOwn(routes, path) ? routes[path] : undefined;
		const parse = Object.hasOwn(parsers, path) ? parsers[path] : undefined;
		if (!route || !parse || !route.available) return false;
		const parsed = parse(await readRequest(request));
		await this.#proven(request, route.bindingOf(parsed));
		const answer = await this.#scoped((signal) => route.handle(parsed, signal), route.deadlineMs);
		response(reply, 200, answer);
		return true;
	}

	async #dispatchExecutorRoute(
		path: string,
		request: IncomingMessage,
		reply: ServerResponse,
		scope: RequestScope,
	): Promise<boolean> {
		if (
			this.#codingExecutorToken === undefined ||
			!tokenMatches(this.#codingExecutorToken, request.headers.authorization)
		)
			return false;
		const routes: Readonly<
			Record<
				string,
				{
					readonly deadlineMs: number;
					readonly handle: (raw: unknown, signal: AbortSignal) => Promise<JsonValue>;
				}
			>
		> = {
			"/v1/repository-credentials": {
				deadlineMs: 10_000,
				handle: async (raw, signal) => {
					const credential = await scope.broker.repositoryCredential(
						parseRepositoryCredentialRequest(raw),
						signal,
					);
					return { schema: credential.schema, token: credential.token };
				},
			},
			"/v1/coding-environment": {
				deadlineMs: 10_000,
				handle: async (raw, signal) => {
					const environment = await scope.broker.codingEnvironment(parseCodingEnvironmentHttpRequest(raw), signal);
					if (environment.schema === "qorpera.coding-environment-refused/v1") return { ...environment };
					return {
						schema: environment.schema,
						environment: { ...environment.environment },
						mask: [...environment.mask],
						...(environment.secretIds ? { secretIds: { ...environment.secretIds } } : {}),
						...(environment.notReleased ? { notReleased: { ...environment.notReleased } } : {}),
					};
				},
			},
			"/v1/app-secrets": {
				deadlineMs: 10_000,
				handle: async (raw, signal) => {
					const appSecrets = await scope.broker.appSecrets(parseAppSecretsHttpRequest(raw), signal);
					return {
						schema: appSecrets.schema,
						siteId: appSecrets.siteId,
						slug: appSecrets.slug,
						scope: appSecrets.scope,
						targetEnv: appSecrets.targetEnv,
						secrets: { ...appSecrets.secrets },
					};
				},
			},
			"/v1/machine-account-fills": {
				deadlineMs: 12_000,
				handle: async (raw, signal) =>
					(await scope.broker.companyAccountMachineFill(
						parseCompanyAccountMachineFillRequest(raw),
						signal,
					)) as unknown as JsonValue,
			},
		};
		const route = Object.hasOwn(routes, path) ? routes[path] : undefined;
		if (!route) return false;
		const raw = await readRequest(request);
		const answer = await this.#scoped((signal) => route.handle(raw, signal), route.deadlineMs);
		response(reply, 200, answer);
		return true;
	}

	async #handle(request: IncomingMessage, reply: ServerResponse): Promise<void> {
		if (this.#closing) {
			response(reply, 503, { schema: "qorpera.cloud-secret-error/v1", error: "busy" }, { connection: "close" });
			return;
		}
		this.#inFlight += 1;
		let cors: Record<string, string> = {};
		try {
			const url = new URL(request.url ?? "/", "http://cloud-secret-broker.invalid");
			const path = url.pathname;
			const capture = /^\/v1\/captures\/([0-9a-f-]{36})$/i.exec(path);
			const claudeKeySave = /^\/v1\/claude-keys\/([0-9a-f-]{36})$/i.exec(path);
			const geminiKeySave = /^\/v1\/gemini-keys\/([0-9a-f-]{36})$/i.exec(path);
			const geminiKeyCheck = /^\/v1\/gemini-keys\/([0-9a-f-]{36})\/check$/i.exec(path);
			const emailDraft = /^\/v1\/email-drafts\/([0-9a-f-]{36})$/i.exec(path);
			const oauthStart = /^\/v1\/oauth\/([0-9a-f-]{36})\/start$/i.exec(path);
			const oauthConfirm = /^\/v1\/oauth\/([0-9a-f-]{36})\/confirm$/i.exec(path);
			const signIn = /^\/v1\/model-logins\/([0-9a-f-]{36})\/login$/i.exec(path);
			const planCallback = /^\/v1\/model-logins\/([0-9a-f-]{36})\/chatgpt-plan\/callback$/i.exec(path);
			const planConfirm = /^\/v1\/model-logins\/([0-9a-f-]{36})\/chatgpt-plan\/confirm$/i.exec(path);
			const claudeCode = /^\/v1\/model-logins\/([0-9a-f-]{36})\/claude\/code$/i.exec(path);
			const accountRefresh = /^\/v1\/model-logins\/([0-9a-f-]{36})\/account-refresh$/i.exec(path);
			const memberRoute = Boolean(
				(capture && UUID.test(capture[1])) ||
					(claudeKeySave && UUID.test(claudeKeySave[1])) ||
					(geminiKeySave && UUID.test(geminiKeySave[1])) ||
					(geminiKeyCheck && UUID.test(geminiKeyCheck[1])) ||
					(emailDraft && UUID.test(emailDraft[1])) ||
					(oauthStart && UUID.test(oauthStart[1])) ||
					(oauthConfirm && UUID.test(oauthConfirm[1])),
			);
			const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
			const allowedOrigin = origin !== undefined && this.#memberOrigins.has(origin) ? origin : undefined;
			cors = memberRoute && allowedOrigin ? corsHeaders(allowedOrigin) : {};
			if (request.method === "OPTIONS") {
				if (memberRoute && allowedOrigin) {
					reply.writeHead(204, { ...cors, "cache-control": "no-store" });
					reply.end();
				} else response(reply, 404, { schema: "qorpera.cloud-secret-error/v1", error: "not_found" });
				return;
			}
			if (request.method === "GET" && path === "/v1/oauth/callback") {
				await this.#oauthCallback(url, reply);
				return;
			}
			if (
				path === "/v1/coding-mcp" ||
				path === "/v1/coding-repository-fetch/refs" ||
				path === "/v1/coding-repository-fetch/upload-pack"
			) {
				if (
					this.#codingExecutorToken === undefined ||
					!tokenMatches(this.#codingExecutorToken, request.headers.authorization)
				)
					response(reply, 404, { schema: "qorpera.cloud-secret-error/v1", error: "not_found" });
				else await this.#relay(path, url, request, reply);
				return;
			}
			if (request.method !== "POST" || request.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
				response(reply, 404, { schema: "qorpera.cloud-secret-error/v1", error: "not_found" });
				return;
			}
			if (memberRoute && origin !== undefined && !allowedOrigin) {
				response(reply, 403, { schema: "qorpera.cloud-secret-error/v1", error: "unavailable" });
				return;
			}
			const companyId = (
				signIn?.[1] ??
				planCallback?.[1] ??
				planConfirm?.[1] ??
				claudeCode?.[1] ??
				accountRefresh?.[1] ??
				url.searchParams.get("company") ??
				undefined
			)?.toLowerCase();
			const scope = await this.#scope(companyId);
			if (!scope) {
				response(reply, 404, { schema: "qorpera.cloud-secret-error/v1", error: "not_found" }, cors);
				return;
			}
			if (capture && UUID.test(capture[1])) {
				const parsed = parseCapture(await readRequest(request), capture[1]);
				const descriptor = await this.#scoped((signal) => scope.broker.capture(parsed, signal), 15_000);
				response(reply, 200, descriptor as unknown as JsonValue, cors);
				return;
			}
			if (claudeKeySave && UUID.test(claudeKeySave[1])) {
				if (!scope.claudeKeys) {
					response(reply, 404, { schema: "qorpera.cloud-secret-error/v1", error: "not_found" }, cors);
					return;
				}
				const claudeKeys = scope.claudeKeys;
				const parsed = parseClaudeKeySaveRequest(await readRequest(request), claudeKeySave[1]);
				try {
					const saved = await this.#scoped((signal) => claudeKeys.saveFromTicket(parsed, signal), 30_000);
					response(reply, 200, { ...saved }, cors);
				} catch (error) {
					if (!(error instanceof ClaudeKeyRefusedError)) throw error;
					response(reply, 422, { schema: "qorpera.claude-key-refused/v1", reason: error.reason }, cors);
				}
				return;
			}
			if (geminiKeySave && UUID.test(geminiKeySave[1])) {
				if (!scope.geminiKeys) {
					response(reply, 404, { schema: "qorpera.cloud-secret-error/v1", error: "not_found" }, cors);
					return;
				}
				const geminiKeys = scope.geminiKeys;
				try {
					const parsed = parseGeminiKeySaveRequest(await readRequest(request), geminiKeySave[1]);
					const saved = await this.#scoped((signal) => geminiKeys.saveFromTicket(parsed, signal), 20_000);
					response(reply, 200, { ...saved }, cors);
				} catch (error) {
					if (error instanceof GeminiKeyInvalidError) {
						response(reply, 403, { schema: "qorpera.gemini-key-error/v1", reason: "invalid_key" }, cors);
						return;
					}
					throw error;
				}
				return;
			}
			if (geminiKeyCheck && UUID.test(geminiKeyCheck[1])) {
				if (!scope.geminiKeys) {
					response(reply, 404, { schema: "qorpera.cloud-secret-error/v1", error: "not_found" }, cors);
					return;
				}
				const geminiKeys = scope.geminiKeys;
				const parsed = parseGeminiKeyCheckRequest(await readRequest(request), geminiKeyCheck[1]);
				const checked = await this.#scoped((signal) => geminiKeys.checkFromTicket(parsed, signal), 20_000);
				response(reply, 200, { ...checked }, cors);
				return;
			}
			if (emailDraft && UUID.test(emailDraft[1])) {
				const input = plainRecord(await readRequest(request), "Email draft action");
				exact(input, ["schema", "capability"], "Email draft action");
				if (input.schema !== "qorpera.email-draft-action/v1" || typeof input.capability !== "string")
					throw new Error("Email draft action invalid");
				const draftId = emailDraft[1];
				const capability = input.capability;
				const state = await this.#scoped(
					(signal) => scope.broker.executeEmailDraft(draftId, capability, signal),
					60_000,
				);
				response(reply, 200, state, cors);
				return;
			}
			if ((oauthStart && UUID.test(oauthStart[1])) || (oauthConfirm && UUID.test(oauthConfirm[1]))) {
				if (!this.#oauth) {
					response(reply, 404, { schema: "qorpera.cloud-secret-error/v1", error: "not_found" }, cors);
					return;
				}
				const oauth = this.#oauth;
				if (oauthStart) {
					const start = parseOAuthStart(await readRequest(request));
					const ticketId = oauthStart[1].toLowerCase();
					const summary = await this.#scoped(
						(signal) =>
							scope.broker.describeCapture({ ticketId, captureCapability: start.captureCapability }, signal),
						10_000,
					);
					if (summary.ownerKind !== "company") throw new Error("Connector sign-in requires a company ticket");
					const begin = {
						ticketId,
						captureCapability: start.captureCapability,
						companyId: summary.companyId,
						connectorId: summary.connectorId,
						returnTo: start.returnTo,
						browserProofSha256: start.browserProofSha256,
					};
					if ((summary.connectorId === BANK_CONNECTOR_ID) !== (start.bank !== undefined))
						throw new Error("Connector authorization start is invalid");
					const bank = start.bank;
					let started: CloudConnectorOAuthStarted;
					if (bank) {
						try {
							started = await this.#scoped(
								(signal) => oauth.beginBank({ ...begin, bank, ticketExpiresAt: summary.expiresAt }, signal),
								20_000,
							);
						} catch (error) {
							if (error instanceof CloudBankStartError) {
								console.error(
									`Bank sign-in start failed (reason: ${error.reason}${error.providerReason ? `, provider: ${error.providerReason}` : ""}).`,
								);
								response(
									reply,
									403,
									{ schema: "qorpera.cloud-connector-oauth-failed/v1", reason: error.reason },
									cors,
								);
								return;
							}
							throw error;
						}
					} else {
						started = oauth.begin(begin);
					}
					response(
						reply,
						200,
						{
							schema: "qorpera.cloud-connector-oauth-started/v1",
							connectorId: summary.connectorId,
							authorizationUrl: started.authorizationUrl,
							expiresAt: started.expiresAt,
						},
						cors,
					);
					return;
				}
				const confirm = parseOAuthConfirm(await readRequest(request));
				let completion: Awaited<ReturnType<CloudConnectorOAuthFlows["confirm"]>>;
				try {
					completion = await this.#scoped(
						(signal) =>
							oauth.confirm(
								{
									ticketId: (oauthConfirm as RegExpExecArray)[1],
									...confirm,
									...(scope.companyId === undefined ? {} : { companyId: scope.companyId }),
								},
								signal,
							),
						20_000,
					);
				} catch (error) {
					response(
						reply,
						403,
						{
							schema: "qorpera.cloud-connector-oauth-failed/v1",
							reason: error instanceof CloudConnectorOAuthError ? error.reason : "provider_error",
						},
						cors,
					);
					return;
				}
				const mailbox =
					completion.connectorId === "gmail" && this.#gmailMailbox
						? await this.#scoped(
								(signal) =>
									scope.broker.googleMailboxTicket(
										{ ticketId: completion.ticketId, captureCapability: completion.captureCapability },
										signal,
									),
								3_000,
							)
						: null;
				if (mailbox && this.#gmailMailbox) {
					await this.#connectGoogleMailbox(scope.broker, this.#gmailMailbox, completion, reply, cors);
					return;
				}
				try {
					await this.#scoped(
						(signal) =>
							scope.broker.capture(
								{
									ticketId: completion.ticketId,
									captureCapability: completion.captureCapability,
									fields: completion.fields,
								},
								signal,
								completion.accountLabel,
							),
						15_000,
					);
				} catch (error) {
					const abandonTask = this.#scoped((signal) => oauth.abandon(completion, signal), 20_000)
						.catch(() => undefined)
						.finally(() => {
							this.#backgroundTasks.delete(abandonTask);
							this.#notifyDrain();
						});
					this.#backgroundTasks.add(abandonTask);
					if (cloudVaultDatabaseBusy(error)) throw error;
					response(reply, 403, { schema: "qorpera.cloud-connector-oauth-failed/v1", reason: "expired" }, cors);
					return;
				}
				response(
					reply,
					200,
					{
						schema: "qorpera.cloud-connector-oauth-confirmed/v1",
						connectorId: completion.connectorId,
						accountLabel: completion.accountLabel,
					},
					cors,
				);
				return;
			}
			if (signIn && UUID.test(signIn[1]) && scope.modelLoginSignIns !== undefined) {
				const authorization = request.headers.authorization;
				if (typeof authorization !== "string" || !authorization.startsWith("Bearer "))
					throw new Error("Vault sign-in capability is missing");
				const modelLoginSignIns = scope.modelLoginSignIns;
				const body = await readRequest(request);
				const companyIdValue = signIn[1];
				const capability = authorization.slice("Bearer ".length);
				const answer = await this.#scoped(
					(signal) => modelLoginSignIns.signIn({ companyId: companyIdValue, capability, body }, signal),
					25_000,
				);
				this.#companies?.signingIn(signIn[1]);
				response(reply, 200, { ...answer });
				return;
			}
			if (planCallback && UUID.test(planCallback[1]) && scope.modelLoginSignIns !== undefined) {
				const input = plainRecord(await readRequest(request), "ChatGPT plan callback");
				exact(input, ["schema", "state", "code", "error", "clientId"], "ChatGPT plan callback");
				if (input.schema !== "qorpera.chatgpt-plan-callback/v1")
					throw new Error("ChatGPT plan callback is invalid");
				let answer: JsonValue;
				try {
					const received = scope.modelLoginSignIns.receiveChatGptPlan({
						companyId: planCallback[1],
						state: input.state,
						code: input.code,
						error: input.error,
						clientId: input.clientId,
					});
					answer = {
						schema: "qorpera.chatgpt-plan-callback-result/v1",
						status: "confirm",
						...received,
						reason: null,
					};
				} catch (error) {
					answer = {
						schema: "qorpera.chatgpt-plan-callback-result/v1",
						status: "failed",
						confirmation: null,
						reason: error instanceof ChatGptPlanSignInError ? error.reason : "provider_error",
					};
				}
				response(reply, 200, answer);
				return;
			}
			if (planConfirm && UUID.test(planConfirm[1]) && scope.modelLoginSignIns !== undefined) {
				const authorization = request.headers.authorization;
				if (typeof authorization !== "string" || !authorization.startsWith("Bearer "))
					throw new Error("Vault sign-in capability is missing");
				const modelLoginSignIns = scope.modelLoginSignIns;
				const body = await readRequest(request);
				const companyIdValue = planConfirm[1];
				const capability = authorization.slice("Bearer ".length);
				let answer: JsonValue;
				try {
					answer = {
						...(await this.#scoped(
							(signal) =>
								modelLoginSignIns.confirmChatGptPlan({ companyId: companyIdValue, capability, body }, signal),
							CHATGPT_PLAN_CONFIRM_ROUTE_MS,
						)),
					};
				} catch (error) {
					if (!(error instanceof ChatGptPlanSignInError)) throw error;
					answer = { schema: "qorpera.chatgpt-plan-confirm-failed/v1", reason: error.reason };
					response(reply, 403, answer);
					return;
				}
				response(reply, 200, answer);
				return;
			}
			if (claudeCode && UUID.test(claudeCode[1]) && scope.modelLoginSignIns !== undefined) {
				const authorization = request.headers.authorization;
				if (typeof authorization !== "string" || !authorization.startsWith("Bearer "))
					throw new Error("Vault sign-in capability is missing");
				const modelLoginSignIns = scope.modelLoginSignIns;
				const body = await readRequest(request);
				const companyIdValue = claudeCode[1];
				const capability = authorization.slice("Bearer ".length);
				try {
					const answer = await this.#scoped(
						(signal) =>
							modelLoginSignIns.submitClaudeCode({ companyId: companyIdValue, capability, body }, signal),
						34_000,
					);
					response(reply, 200, { ...answer });
				} catch (error) {
					if (!(error instanceof ClaudeCodeRefused)) throw error;
					response(reply, 403, { schema: "qorpera.claude-sign-in-code-failed/v1", reason: "code_not_accepted" });
				}
				return;
			}
			if (accountRefresh && UUID.test(accountRefresh[1]) && scope.modelLoginUsage !== undefined) {
				const authorization = request.headers.authorization;
				if (typeof authorization !== "string" || !authorization.startsWith("Bearer "))
					throw new Error("Vault account refresh capability is missing");
				const modelLoginUsage = scope.modelLoginUsage;
				const body = await readRequest(request);
				const companyIdValue = accountRefresh[1];
				const capability = authorization.slice("Bearer ".length);
				const answer = await this.#scoped(
					(signal) => modelLoginUsage.refresh({ companyId: companyIdValue, capability, body }, signal),
					25_000,
				);
				response(reply, 200, { ...answer });
				return;
			}
			if (await this.#dispatchRuntimeRoute(path, request, reply, scope)) return;
			if (await this.#dispatchExecutorRoute(path, request, reply, scope)) return;
			response(reply, 404, { schema: "qorpera.cloud-secret-error/v1", error: "not_found" });
		} catch (error) {
			if (!reply.headersSent && !reply.destroyed) {
				if (cloudVaultDatabaseBusy(error)) {
					console.error(
						`Cloud secret broker: the database could not serve a request (class: ${cloudVaultFailureClass(error)}); answered busy.`,
					);
					response(
						reply,
						503,
						{ schema: "qorpera.cloud-secret-error/v1", error: "busy" },
						{ ...cors, "retry-after": "5" },
					);
				} else response(reply, 403, { schema: "qorpera.cloud-secret-error/v1", error: "unavailable" }, cors);
			} else {
				reply.destroy();
			}
		} finally {
			this.#inFlight -= 1;
			if (this.#closingServer) {
				if (reply.writableFinished || reply.destroyed) this.#closingServer.closeIdleConnections();
				else reply.once("finish", () => this.#closingServer?.closeIdleConnections());
			}
			this.#notifyDrain();
		}
	}

	async #connectGoogleMailbox(
		broker: CloudSecretBroker,
		gmail: Pick<GmailMailboxClient, "address">,
		completion: Awaited<ReturnType<CloudConnectorOAuthFlows["confirm"]>>,
		reply: ServerResponse,
		cors: Record<string, string>,
	): Promise<void> {
		let connection: GoogleMailboxConnection;
		try {
			const address = await this.#scoped(
				(signal) => gmail.address(completion.fields.refresh_token ?? "", signal),
				8_000,
			);
			connection = await this.#scoped(
				(signal) =>
					broker.captureGoogleMailbox(
						{
							ticketId: completion.ticketId,
							captureCapability: completion.captureCapability,
							fields: completion.fields,
						},
						address,
						signal,
					),
				10_000,
			);
		} catch (error) {
			if (cloudVaultDatabaseBusy(error)) throw error;
			response(reply, 403, { schema: "qorpera.cloud-connector-oauth-failed/v1", reason: "expired" }, cors);
			return;
		}
		if ("refused" in connection) {
			response(
				reply,
				403,
				{
					schema: "qorpera.cloud-connector-oauth-failed/v1",
					reason: connection.refused,
					...(connection.address === null ? {} : { address: connection.address }),
					message: connection.message,
				},
				cors,
			);
			return;
		}
		response(
			reply,
			200,
			{
				schema: "qorpera.cloud-connector-oauth-confirmed/v1",
				connectorId: completion.connectorId,
				accountLabel: connection.address,
				mailbox: { mailboxId: connection.mailboxId, address: connection.address, outcome: connection.outcome },
			},
			cors,
		);
	}

	async #oauthCallback(url: URL, reply: ServerResponse): Promise<void> {
		if (!this.#oauth) {
			plainPage(reply, 404, "Not found.");
			return;
		}
		const query = {
			state: url.searchParams.get("state") ?? undefined,
			code: url.searchParams.get("code") ?? undefined,
			error: url.searchParams.get("error") ?? undefined,
		};
		try {
			const receipt = this.#oauth.receive(query);
			redirect(
				reply,
				connectorReturnLocation(receipt.returnTo, receipt.connectorId, "confirm", {
					confirmation: receipt.confirmation,
				}),
			);
		} catch (error) {
			if (error instanceof CloudConnectorOAuthError && error.returnTo && error.connectorId) {
				redirect(
					reply,
					connectorReturnLocation(error.returnTo, error.connectorId, "failed", { reason: error.reason }),
				);
				return;
			}
			plainPage(
				reply,
				400,
				"This sign-in link is no longer valid. Go back to Qorpera and start the connection again.",
			);
		}
	}
}

function brokerOrigin(value: string, allowLoopback = false): string {
	const url = new URL(value);
	if (
		(url.protocol !== "https:" &&
			!(allowLoopback && url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.pathname !== "/"
	)
		throw new Error("Cloud secret broker URL is invalid");
	return url.origin;
}

export class HttpCloudSecretBrokerClient {
	readonly #origin: string;
	readonly #runtimeToken: string;
	readonly #companyId: string;
	readonly #holder: () => string;
	readonly #fetch: typeof fetch;

	constructor(options: {
		origin: string;
		runtimeToken: string;
		companyId: string;
		holder: () => string;
		allowLoopback?: boolean;
		fetch?: typeof fetch;
	}) {
		this.#origin = brokerOrigin(options.origin, options.allowLoopback);
		if (!TOKEN.test(options.runtimeToken)) throw new Error("Cloud secret broker client token is invalid");
		if (typeof options.companyId !== "string" || !UUID.test(options.companyId))
			throw new Error("Cloud secret broker client company is invalid");
		this.#runtimeToken = options.runtimeToken;
		this.#companyId = options.companyId.toLowerCase();
		this.#holder = options.holder;
		this.#fetch = options.fetch ?? fetch;
	}

	execute(request: CloudSecretOperationRequest, signal: AbortSignal): Promise<CloudToolContent> {
		return this.#postJson(
			"/v1/operations",
			{ schema: "qorpera.cloud-secret-operation-request/v1", ...request },
			parseContent,
			35_000,
			"Cloud secret broker rejected the operation",
			signal,
		);
	}

	companyAccountFill(
		request: CompanyAccountFillRequest,
		signal: AbortSignal,
	): Promise<CompanyAccountFillAnswer | CompanyAccountRefusal> {
		return this.#postJson(
			"/v1/company-account-fills",
			{ schema: COMPANY_ACCOUNT_FILL_REQUEST_SCHEMA, ...request },
			parseCompanyAccountFillAnswer,
			20_000,
			"Cloud secret broker rejected the company account fill",
			signal,
		);
	}

	companyAccount(request: CompanyAccountRequest, signal: AbortSignal): Promise<CompanyAccountAnswer> {
		return this.#postJson(
			"/v1/company-accounts",
			{ schema: COMPANY_ACCOUNT_REQUEST_SCHEMA, ...request },
			parseCompanyAccountAnswer,
			35_000,
			"Cloud secret broker rejected the company account call",
			signal,
		);
	}

	eventHook(request: EventHookRequest, signal: AbortSignal): Promise<EventHookAnswer> {
		return this.#postJson(
			"/v1/event-hooks",
			{ schema: EVENT_HOOK_REQUEST_SCHEMA, ...request },
			parseEventHookAnswer,
			15_000,
			"Cloud secret broker rejected the event hook call",
			signal,
		);
	}

	eventHookFill(request: EventHookFillRequest, signal: AbortSignal): Promise<EventHookFillAnswer | EventHookRefusal> {
		return this.#postJson(
			"/v1/event-hook-fills",
			{ schema: EVENT_HOOK_FILL_REQUEST_SCHEMA, ...request },
			parseEventHookFillAnswer,
			20_000,
			"Cloud secret broker rejected the event hook fill",
			signal,
		);
	}

	eventHookCapture(
		request: EventHookCaptureRequest,
		signal: AbortSignal,
	): Promise<EventHookCaptureAnswer | EventHookRefusal> {
		return this.#postJson(
			"/v1/event-hook-captures",
			{ schema: EVENT_HOOK_CAPTURE_REQUEST_SCHEMA, ...request },
			parseEventHookCaptureAnswer,
			20_000,
			"Cloud secret broker rejected the event hook capture",
			signal,
		);
	}

	codingValuePrepare(
		call: CodingValueCaptureCall,
		signal: AbortSignal,
	): Promise<CodingValuePrepareAnswer | CodingValueRefusal> {
		return this.#postJson(
			"/v1/coding-value-captures",
			{ schema: CODING_VALUE_PREPARE_REQUEST_SCHEMA, ...call },
			parseCodingValuePrepareAnswer,
			20_000,
			"Cloud secret broker rejected the coding value capture",
			signal,
		);
	}

	codingValueCapture(
		request: CodingValueCaptureRequest,
		signal: AbortSignal,
	): Promise<CodingValueCaptureAnswer | CodingValueRefusal> {
		return this.#postJson(
			"/v1/coding-value-captures",
			{ schema: CODING_VALUE_CAPTURE_REQUEST_SCHEMA, ...request },
			parseCodingValueCaptureAnswer,
			20_000,
			"Cloud secret broker rejected the coding value capture",
			signal,
		);
	}

	#postJson<T>(
		path: string,
		body: object,
		parse: (value: unknown) => T,
		deadlineMs: number,
		rejectedError: string,
		signal: AbortSignal,
	): Promise<T> {
		return withCloudDeadline(
			async (requestSignal) => {
				const responseValue = await this.#fetch(`${this.#origin}${path}?company=${this.#companyId}`, {
					method: "POST",
					redirect: "error",
					headers: {
						authorization: `Bearer ${this.#runtimeToken}`,
						"x-qorpera-identity": this.#holder(),
						"content-type": "application/json",
					},
					body: cloudToolJsonText(body),
					signal: requestSignal,
				});
				if (!responseValue.ok) {
					void responseValue.body?.cancel().catch(() => undefined);
					throw new Error(rejectedError);
				}
				const bytes = await readBoundedCloudResponse(responseValue, MAX_RESPONSE_BYTES, requestSignal);
				try {
					return parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
				} catch {
					throw new Error("Cloud secret broker returned invalid data");
				} finally {
					bytes.fill(0);
				}
			},
			deadlineMs,
			signal,
		);
	}
}

export async function issueModelLogin(
	options: {
		origin: string;
		runtimeToken: string;
		companyId: string;
		holder: () => string;
		allowLoopback?: boolean;
		fetch?: typeof fetch;
	},
	request: ModelLoginIssueRequest,
	signal: AbortSignal,
): Promise<ModelLoginIssue> {
	const origin = brokerOrigin(options.origin, options.allowLoopback);
	if (!TOKEN.test(options.runtimeToken) || typeof options.companyId !== "string" || !UUID.test(options.companyId))
		throw new Error("Model login client is invalid");
	const body = JSON.stringify({
		schema: "qorpera.model-login-request/v1",
		binding: parseModelLoginRunBinding(request.binding),
		knownVersion: request.knownVersion,
	});
	return withCloudDeadline(
		async (requestSignal) => {
			const responseValue = await (options.fetch ?? fetch)(
				`${origin}/v1/model-logins?company=${options.companyId.toLowerCase()}`,
				{
					method: "POST",
					redirect: "error",
					headers: {
						authorization: `Bearer ${options.runtimeToken}`,
						"x-qorpera-identity": options.holder(),
						"content-type": "application/json",
					},
					body,
					signal: requestSignal,
				},
			);
			if (!responseValue.ok) {
				void responseValue.body?.cancel().catch(() => undefined);
				if (responseValue.status === 503) throw new CloudSecretBrokerBusyError();
				throw new Error("Cloud secret broker refused the model login");
			}
			const bytes = await readBoundedCloudResponse(responseValue, MAX_RESPONSE_BYTES, requestSignal);
			try {
				return parseModelLogin(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
			} catch {
				throw new Error("Cloud secret broker returned an invalid model login");
			} finally {
				bytes.fill(0);
			}
		},
		65_000,
		signal,
	);
}

export interface ClaudeLoginRunClient {
	readonly origin: string;
	readonly runtimeToken: string;
	readonly companyId: string;
	readonly holder: () => string;
	readonly allowLoopback?: boolean;
	readonly fetch?: typeof fetch;
}

export interface OpenedClaudeLogin {
	readonly claudeLoginId: string;
	readonly version: number;
	readonly envelopeSha256: string;
	readonly files: ReadonlyMap<ClaudeLoginFileName, Buffer>;
	readonly fileSha256: Readonly<Partial<Record<ClaudeLoginFileName, string>>>;
}

export type OpenedClaudeKey = Omit<ClaudeKeyForRun, "schema" | "state">;

const MAX_CLAUDE_LOGIN_RESPONSE_BYTES = 64 * 1024;

async function claudeLoginCall(
	options: ClaudeLoginRunClient,
	route: "open" | "seal",
	body: Buffer,
	signal: AbortSignal,
): Promise<unknown> {
	const origin = brokerOrigin(options.origin, options.allowLoopback);
	if (!TOKEN.test(options.runtimeToken) || typeof options.companyId !== "string" || !UUID.test(options.companyId))
		throw new Error("Claude login client is invalid");
	try {
		return await withCloudDeadline(
			async (requestSignal) => {
				const responseValue = await (options.fetch ?? fetch)(
					`${origin}/v1/claude-logins/${route}?company=${options.companyId.toLowerCase()}`,
					{
						method: "POST",
						redirect: "error",
						headers: {
							authorization: `Bearer ${options.runtimeToken}`,
							"x-qorpera-identity": options.holder(),
							"content-type": "application/json",
						},
						body,
						signal: requestSignal,
					},
				);
				if (!responseValue.ok) {
					void responseValue.body?.cancel().catch(() => undefined);
					if (responseValue.status === 503) throw new CloudSecretBrokerBusyError();
					throw new Error("Cloud secret broker refused the Claude login");
				}
				const bytes = await readBoundedCloudResponse(responseValue, MAX_CLAUDE_LOGIN_RESPONSE_BYTES, requestSignal);
				try {
					return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
				} catch {
					throw new Error("Cloud secret broker returned an invalid Claude login");
				} finally {
					bytes.fill(0);
				}
			},
			25_000,
			signal,
		);
	} finally {
		body.fill(0);
	}
}

export async function openClaudeLoginForRun(
	options: ClaudeLoginRunClient,
	binding: ModelLoginRunBinding,
	signal: AbortSignal,
): Promise<OpenedClaudeLogin | { readonly refused: "SIGNED_OUT" | "NOT_OPEN" }>;
export async function openClaudeLoginForRun(
	options: ClaudeLoginRunClient,
	binding: ModelLoginRunBinding,
	signal: AbortSignal,
	knownVersion: number | undefined,
): Promise<
	| OpenedClaudeLogin
	| { readonly refused: "SIGNED_OUT" | "NOT_OPEN" }
	| { readonly current: true; readonly claudeLoginId: string; readonly version: number }
>;
export async function openClaudeLoginForRun(
	options: ClaudeLoginRunClient,
	binding: ModelLoginRunBinding,
	signal: AbortSignal,
	knownVersion?: number,
): Promise<
	| OpenedClaudeLogin
	| { readonly refused: "SIGNED_OUT" | "NOT_OPEN" }
	| { readonly current: true; readonly claudeLoginId: string; readonly version: number }
> {
	const opened = await openClaudeCredentialForRun(options, binding, signal, knownVersion);
	if ("apiKey" in opened) throw new Error("Claude login is an API key, which this caller does not take");
	if ("yearKey" in opened) throw new Error("Claude login is a year key, which this caller does not take");
	return opened;
}

export async function openClaudeCredentialForRun(
	options: ClaudeLoginRunClient,
	binding: ModelLoginRunBinding,
	signal: AbortSignal,
	knownVersion?: number,
): Promise<
	| OpenedClaudeLogin
	| OpenedClaudeKey
	| OpenedClaudeYearKey
	| { readonly refused: "SIGNED_OUT" | "NOT_OPEN" }
	| { readonly current: true; readonly claudeLoginId: string; readonly version: number }
> {
	if (knownVersion !== undefined && (!Number.isSafeInteger(knownVersion) || knownVersion < 1))
		throw new Error("Claude login version is invalid");
	const answer = plainRecord(
		await claudeLoginCall(
			options,
			"open",
			Buffer.from(
				JSON.stringify({
					schema: "qorpera.claude-login-open-request/v1",
					binding: parseModelLoginRunBinding(binding),
					...(knownVersion === undefined ? {} : { knownVersion }),
				}),
			),
			signal,
		),
		"Claude login",
	);
	if (answer.schema === CLAUDE_KEY_FOR_RUN_SCHEMA) return parseClaudeKeyForRun(answer);
	if (answer.schema === CLAUDE_YEAR_KEY_FOR_RUN_SCHEMA) return parseClaudeYearKeyForRun(answer);
	if (answer.schema !== "qorpera.claude-login-files-for-run/v1") throw new Error("Claude login is invalid");
	if (answer.state === "refused") {
		exact(answer, ["schema", "state", "reason"], "Claude login");
		if (answer.reason !== "SIGNED_OUT" && answer.reason !== "NOT_OPEN") throw new Error("Claude login is invalid");
		return { refused: answer.reason };
	}
	if (answer.state === "current") {
		exact(answer, ["schema", "state", "claudeLoginId", "version"], "Claude login");
		if (
			knownVersion === undefined ||
			answer.version !== knownVersion ||
			typeof answer.claudeLoginId !== "string" ||
			!UUID.test(answer.claudeLoginId)
		)
			throw new Error("Claude login is invalid");
		return { current: true, claudeLoginId: answer.claudeLoginId.toLowerCase(), version: knownVersion };
	}
	exact(answer, ["schema", "state", "claudeLoginId", "version", "envelopeSha256", "files"], "Claude login");
	const { claudeLoginId, version, envelopeSha256 } = answer;
	if (
		answer.state !== "open" ||
		typeof claudeLoginId !== "string" ||
		!UUID.test(claudeLoginId) ||
		typeof version !== "number" ||
		!Number.isSafeInteger(version) ||
		version < 1 ||
		typeof envelopeSha256 !== "string" ||
		!SHA.test(envelopeSha256)
	)
		throw new Error("Claude login is invalid");
	const files = new Map<ClaudeLoginFileName, Buffer>();
	const fileSha256: Partial<Record<ClaudeLoginFileName, string>> = {};
	for (const [name, text] of Object.entries(claudeLoginSealFiles(answer.files))) {
		const bytes = Buffer.from(text, "base64");
		files.set(name as ClaudeLoginFileName, bytes);
		fileSha256[name as ClaudeLoginFileName] = createHash("sha256").update(bytes).digest("hex");
	}
	return { claudeLoginId: claudeLoginId.toLowerCase(), version, envelopeSha256, files, fileSha256 };
}

export type ClaudeLoginSealBase = Pick<
	OpenedClaudeLogin,
	"claudeLoginId" | "version" | "envelopeSha256" | "fileSha256"
>;

export type ClaudeLoginSealResult =
	| { readonly state: "unchanged"; readonly opened: ClaudeLoginSealBase }
	| {
			readonly schema: "qorpera.claude-login-seal/v1";
			readonly state: "sealed";
			readonly claudeLoginId: string;
			readonly version: number;
			readonly envelopeSha256: string;
			readonly opened: ClaudeLoginSealBase;
	  }
	| {
			readonly schema: "qorpera.claude-login-seal/v1";
			readonly state: "stale";
			readonly claudeLoginId: string;
			readonly version: number;
	  }
	| {
			readonly schema: "qorpera.claude-login-seal/v1";
			readonly state: "refused";
			readonly reason: "SIGNED_OUT" | "NOT_OPEN";
	  };

export async function sealClaudeLoginBack(
	options: ClaudeLoginRunClient,
	request: {
		readonly binding: ModelLoginRunBinding;
		readonly opened: ClaudeLoginSealBase;
		readonly files: ReadonlyMap<string, Uint8Array>;
	},
	signal: AbortSignal,
): Promise<ClaudeLoginSealResult> {
	if (
		!request.files.has(".credentials.json") ||
		[...request.files.keys()].some((name) => !(CLAUDE_LOGIN_FILES as readonly string[]).includes(name))
	)
		throw new Error("Only Claude Code's login files are sealed back");
	const digests = new Map(
		[...request.files].map(([name, bytes]) => [name, createHash("sha256").update(bytes).digest("hex")] as const),
	);
	if ([...digests].every(([name, digest]) => request.opened.fileSha256[name as ClaudeLoginFileName] === digest))
		return { state: "unchanged", opened: request.opened };
	const files: Record<string, string> = {};
	for (const [name, bytes] of request.files) files[name] = Buffer.from(bytes).toString("base64");
	const answer = plainRecord(
		await claudeLoginCall(
			options,
			"seal",
			Buffer.from(
				JSON.stringify({
					schema: "qorpera.claude-login-seal-request/v1",
					binding: parseModelLoginRunBinding(request.binding),
					claudeLoginId: request.opened.claudeLoginId,
					baseVersion: request.opened.version,
					baseEnvelopeSha256: request.opened.envelopeSha256,
					files: claudeLoginSealFiles(files),
				}),
			),
			signal,
		),
		"Claude login seal-back",
	);
	if (answer.schema !== "qorpera.claude-login-seal/v1") throw new Error("Claude login seal-back is invalid");
	if (answer.state === "refused") {
		exact(answer, ["schema", "state", "reason"], "Claude login seal-back");
		if (answer.reason !== "SIGNED_OUT" && answer.reason !== "NOT_OPEN")
			throw new Error("Claude login seal-back is invalid");
		return { schema: "qorpera.claude-login-seal/v1", state: "refused", reason: answer.reason };
	}
	const claudeLoginId = request.opened.claudeLoginId;
	const { version } = answer;
	if (
		answer.claudeLoginId !== claudeLoginId ||
		typeof version !== "number" ||
		!Number.isSafeInteger(version) ||
		version < 1
	)
		throw new Error("Claude login seal-back is invalid");
	if (answer.state === "stale") {
		exact(answer, ["schema", "state", "claudeLoginId", "version"], "Claude login seal-back");
		return { schema: "qorpera.claude-login-seal/v1", state: "stale", claudeLoginId, version };
	}
	exact(answer, ["schema", "state", "claudeLoginId", "version", "envelopeSha256"], "Claude login seal-back");
	const { envelopeSha256 } = answer;
	if (
		answer.state !== "sealed" ||
		version !== request.opened.version + 1 ||
		typeof envelopeSha256 !== "string" ||
		!SHA.test(envelopeSha256)
	)
		throw new Error("Claude login seal-back is invalid");
	return {
		schema: "qorpera.claude-login-seal/v1",
		state: "sealed",
		claudeLoginId,
		version,
		envelopeSha256,
		opened: {
			claudeLoginId,
			version,
			envelopeSha256,
			fileSha256: { ...request.opened.fileSha256, ...Object.fromEntries(digests) },
		},
	};
}

export type GeminiKeyRunClient = ClaudeLoginRunClient;

export async function openGeminiKeyForRun(
	options: GeminiKeyRunClient,
	binding: ModelLoginRunBinding,
	signal: AbortSignal,
): Promise<GeminiKeyForRun> {
	const origin = brokerOrigin(options.origin, options.allowLoopback);
	if (!TOKEN.test(options.runtimeToken) || typeof options.companyId !== "string" || !UUID.test(options.companyId))
		throw new Error("Gemini key client is invalid");
	const body = Buffer.from(
		JSON.stringify({
			schema: "qorpera.gemini-key-open-request/v1",
			binding: parseModelLoginRunBinding(binding),
		}),
	);
	try {
		const raw = await withCloudDeadline(
			async (requestSignal) => {
				const responseValue = await (options.fetch ?? fetch)(
					`${origin}/v1/gemini-keys/open?company=${options.companyId.toLowerCase()}`,
					{
						method: "POST",
						redirect: "error",
						headers: {
							authorization: `Bearer ${options.runtimeToken}`,
							"x-qorpera-identity": options.holder(),
							"content-type": "application/json",
						},
						body,
						signal: requestSignal,
					},
				);
				if (!responseValue.ok) {
					void responseValue.body?.cancel().catch(() => undefined);
					if (responseValue.status === 503) throw new CloudSecretBrokerBusyError();
					throw new Error("Cloud secret broker refused the Gemini key");
				}
				const bytes = await readBoundedCloudResponse(responseValue, MAX_RESPONSE_BYTES, requestSignal);
				try {
					return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
				} catch {
					throw new Error("Cloud secret broker returned an invalid Gemini key response");
				} finally {
					bytes.fill(0);
				}
			},
			25_000,
			signal,
		);
		const answer = plainRecord(raw, "Gemini key");
		if (answer.schema !== "qorpera.gemini-key-for-run/v1") throw new Error("Gemini key is invalid");
		if (answer.state === "refused") {
			if (answer.reason === "REVOKED") {
				exact(answer, ["schema", "state", "reason"], "Gemini key");
				return { schema: "qorpera.gemini-key-for-run/v1", state: "refused", reason: "REVOKED" };
			}
			if (answer.reason === "CAP_REACHED") {
				exact(
					answer,
					["schema", "state", "reason", "spendMonth", "monthSpendMicrodollars", "monthlyCapCents"],
					"Gemini key",
				);
				if (
					typeof answer.spendMonth !== "string" ||
					!/^\d{4}-(0[1-9]|1[0-2])$/.test(answer.spendMonth) ||
					typeof answer.monthSpendMicrodollars !== "number" ||
					!Number.isSafeInteger(answer.monthSpendMicrodollars) ||
					answer.monthSpendMicrodollars < 0 ||
					typeof answer.monthlyCapCents !== "number" ||
					!Number.isSafeInteger(answer.monthlyCapCents) ||
					answer.monthlyCapCents < 100
				)
					throw new Error("Gemini key is invalid");
				return {
					schema: "qorpera.gemini-key-for-run/v1",
					state: "refused",
					reason: "CAP_REACHED",
					spendMonth: answer.spendMonth,
					monthSpendMicrodollars: answer.monthSpendMicrodollars,
					monthlyCapCents: answer.monthlyCapCents,
				};
			}
			throw new Error("Gemini key is invalid");
		}
		exact(
			answer,
			["schema", "state", "geminiKeyId", "apiKey", "spendMonth", "monthSpendMicrodollars", "monthlyCapCents"],
			"Gemini key",
		);
		if (
			answer.state !== "open" ||
			typeof answer.geminiKeyId !== "string" ||
			!UUID.test(answer.geminiKeyId) ||
			!isGeminiApiKeyFormat(answer.apiKey) ||
			typeof answer.spendMonth !== "string" ||
			!/^\d{4}-(0[1-9]|1[0-2])$/.test(answer.spendMonth) ||
			typeof answer.monthSpendMicrodollars !== "number" ||
			!Number.isSafeInteger(answer.monthSpendMicrodollars) ||
			answer.monthSpendMicrodollars < 0 ||
			(answer.monthlyCapCents !== null &&
				(typeof answer.monthlyCapCents !== "number" ||
					!Number.isSafeInteger(answer.monthlyCapCents) ||
					answer.monthlyCapCents < 100))
		)
			throw new Error("Gemini key is invalid");
		return {
			schema: "qorpera.gemini-key-for-run/v1",
			state: "open",
			geminiKeyId: answer.geminiKeyId.toLowerCase(),
			apiKey: answer.apiKey,
			spendMonth: answer.spendMonth,
			monthSpendMicrodollars: answer.monthSpendMicrodollars,
			monthlyCapCents: answer.monthlyCapCents,
		};
	} finally {
		body.fill(0);
	}
}
