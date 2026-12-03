import { createHash, createHmac } from "node:crypto";
import { CloudRequestTimeoutError, withCloudDeadline } from "@qorpera/cloud-client/cloud-request";
import {
	type CloudCodingRepository,
	isRecord,
	isUuidAnyCase,
	type JsonValue,
	parseCloudCodingRepository,
	UUID_ANY_CASE_PATTERN as UUID,
} from "@qorpera/contracts";
import type { BankSyncAuthority } from "./cloud-bank-sync.ts";
import type { ClaudeLoginRenewalAuthority } from "./cloud-claude-login-renewal.ts";
import type { ClaudeLoginRunAuthority } from "./cloud-claude-login-vault.ts";
import {
	type CodingValueAuthority,
	type CodingValueCaptureAnswer,
	type CodingValueCaptureCall,
	type CodingValueCaptureKey,
	type CodingValueCaptureRequest,
	type CodingValueCaptureVersion,
	type CodingValuePrepareAnswer,
	type CodingValueRefusal,
	CodingValueVault,
} from "./cloud-coding-value-vault.ts";
import {
	type CompanyAccountAnswer,
	type CompanyAccountAuthority,
	type CompanyAccountCall,
	type CompanyAccountFillAnswer,
	type CompanyAccountFillRequest,
	type CompanyAccountMachineFillRequest,
	type CompanyAccountOpening,
	type CompanyAccountRefusal,
	type CompanyAccountRequest,
	type CompanyAccountState,
	CompanyAccountVault,
} from "./cloud-company-account-vault.ts";
import { parseDigitalPostKey } from "./cloud-connector-digital-post.ts";
import type { ConnectorTokenRevocationAuthority } from "./cloud-connector-token-revocation.ts";
import type { DigitalPostSyncAuthority } from "./cloud-digital-post-sync.ts";
import {
	type EventHookAnswer,
	type EventHookAuthority,
	type EventHookCaptureAnswer,
	type EventHookCaptureRequest,
	type EventHookCaptureVersion,
	type EventHookCreate,
	type EventHookFillAnswer,
	type EventHookFillRequest,
	type EventHookOpening,
	type EventHookRefusal,
	type EventHookRequest,
	type EventHookStripeOpening,
	EventHookVault,
} from "./cloud-event-hook-vault.ts";
import type { EventVerificationAuthority } from "./cloud-event-verification.ts";
import type { GeminiKeyVaultAuthority } from "./cloud-gemini-key-vault.ts";
import type { GitHubAutosyncAuthority } from "./cloud-github-autosync.ts";
import type { GmailMailboxAuthority } from "./cloud-gmail-mailbox.ts";
import type {
	AccountModelLoginAuthority,
	ModelLoginAuthority,
	ModelLoginRunBinding,
} from "./cloud-model-login-vault.ts";
import type { ModelLoginSignInAuthority } from "./cloud-model-login-vault-sign-in.ts";
import type { ModelLoginUsageAuthority } from "./cloud-model-login-vault-usage.ts";
import type { CloudNativeToolBinding } from "./cloud-native-tool-authority.ts";
import type { CloudToolContent } from "./cloud-native-tool-boundary.ts";
import type { CloudSecretEnvelopeIdentity, CloudSecretKeyring } from "./cloud-secret-crypto.ts";
import { cloudToolJsonText } from "./cloud-tool-json.ts";
import { markCloudVaultDatabaseFailure } from "./cloud-vault-database-failure.ts";

const SHA = /^[0-9a-f]{64}$/;
const IDENTIFIER = /^[a-z][a-z0-9_-]{0,63}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const OPERATION_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CAPABILITY = /^[A-Za-z0-9_-]{32,256}$/;
const EXECUTOR_OWNER = /^[A-Za-z0-9_.:-]{1,120}$/;
/** GitHub OAuth, app and personal access tokens: letters, digits, underscores. */
const REPOSITORY_TOKEN = /^[A-Za-z0-9_]{20,512}$/;
/** A coding session's environment variable name: the vault name in upper case (5j-1). */
const ENVIRONMENT_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/** An MCP server's origin as the vault keeps it (5j-6a): lower case, no `:443`, at most 267 characters. */
const MCP_ORIGIN = /^https:\/\/[a-z0-9.-]{1,253}(?::[1-9][0-9]{0,4})?$/;
/** An MCP sign-in's value goes after its prefix on one header line: visible ASCII with inner spaces, at most 4 KiB. */
const MCP_SIGN_IN_VALUE = /^[\x21-\x7e](?:[\x20-\x7e]{0,4094}[\x21-\x7e])?$/;
const MCP_HEADER_PREFIX = /^(?:[A-Za-z][A-Za-z0-9_-]{0,31} )?$/;
/** The headers an MCP sign-in never names (qorpera_coding_mcp_header_allowed, 5j-6a): the ones the relay sets or
 * forwards itself, and the ones that would change how the request travels. */
const MCP_RESERVED_HEADERS = new Set([
	"host",
	"connection",
	"keep-alive",
	"transfer-encoding",
	"te",
	"trailer",
	"upgrade",
	"content-length",
	"content-type",
	"content-encoding",
	"cookie",
	"accept",
	"accept-encoding",
	"expect",
	"forwarded",
	"via",
	"origin",
	"referer",
	"x-real-ip",
	"last-event-id",
]);
/** A coding session's repository as its relay requests name it: `<owner>/<name>`, GitHub's rules. */
const REPOSITORY_PATH = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;

/** The shortest environment value, in UTF-8 bytes, the vault takes or hands out. It equals
 * `CODING_SECRET_MASK_MINIMUM_BYTES` in packages/runner-orchestrator/src/coding-secret-mask.ts (5j-2), so
 * every value a coding machine is given is long enough to be masked in its output. The runtime does not
 * import that package, so the two are kept equal by hand. */
export const CODING_ENVIRONMENT_VALUE_MINIMUM_BYTES = 8;
/** The most older values one answer masks (5j-4), as qorpera_authorize_coding_environment caps them. */
export const CODING_ENVIRONMENT_MASK_MAXIMUM = 64;

export interface CloudSecretCaptureRequest {
	readonly ticketId: string;
	readonly captureCapability: string;
	readonly fields: Readonly<Record<string, string>>;
}

export interface CloudSecretDescriptor {
	readonly schema: "qorpera.cloud-secret-descriptor/v1";
	readonly secretId: string;
	readonly version: number;
	readonly connectorId: string;
	readonly secretName: string;
	readonly purpose: string;
	readonly ownerKind: "company" | "member";
	readonly ownerUserId: string | null;
	readonly status: "active";
	/** Non-secret account identity shown to members, e.g. the mailbox address
	 * or GitHub login. Set by OAuth captures; null for typed tokens. */
	readonly accountLabel?: string | null;
}

/** What the OAuth start route may learn about a ticket before any provider
 * contact: the connector and owner class, never the ticket's key or scope. */
export interface CloudSecretCaptureSummary {
	readonly ticketId: string;
	/** The ticket's company profile id (not a secret). */
	readonly companyId: string;
	readonly connectorId: string;
	readonly ownerKind: "company" | "member";
	readonly expiresAt: string;
}

export interface CloudSecretOperationRequest {
	readonly binding: CloudNativeToolBinding;
	readonly receiptId: string;
	readonly inputSha256: string;
	readonly grantId: string;
	readonly connectorId: string;
	readonly operationId: string;
	readonly operationVersion: number;
	readonly adapterSha256: string;
	readonly destinationOrigin: string;
	readonly idempotencyKey: string;
	readonly arguments: JsonValue;
}

export interface CloudSecretCaptureDescription extends CloudSecretEnvelopeIdentity {
	readonly schema: "qorpera.cloud-secret-capture-description/v1";
	readonly ticketId: string;
	readonly ownerKind: "company" | "member";
	readonly ownerUserId: string | null;
	readonly connectorId: string;
	readonly secretName: string;
	readonly purpose: string;
	readonly expiresAt: string;
}

export interface CloudSecretOperationAuthorization extends CloudSecretEnvelopeIdentity {
	readonly schema: "qorpera.cloud-secret-operation-authorization/v1";
	readonly grantId: string;
	readonly connectorId: string;
	readonly operationId: string;
	readonly operationVersion: number;
	readonly adapterSha256: string;
	readonly destinationOrigin: string;
	readonly credentialName: string;
	readonly encryptedEnvelopeBase64: string;
	readonly envelopeSha256: string;
	readonly receiptId: string;
	readonly inputSha256: string;
}

/** A coding executor asking for the repository token of one session it holds
 * (bundle v88). Naming only: the kernel checks every part against the lease. */
export interface CodingRepositoryCredentialRequest {
	readonly workerId: string;
	readonly leaseToken: string;
	readonly executorOwner: string;
	readonly repository: CloudCodingRepository;
}

/** The only answer that ever carries a token out of the broker. It goes to the
 * executor's Git broker, never into a repository VM, a model turn or a log. */
export interface CodingRepositoryCredential {
	readonly schema: "qorpera.coding-repository-credential/v1";
	readonly token: string;
}

export interface CodingRepositoryCredentialAuthorization extends CloudSecretEnvelopeIdentity {
	readonly schema: "qorpera.coding-repository-credential-authorization/v1";
	readonly connectorId: "github";
	readonly credentialName: "access_token";
	readonly encryptedEnvelopeBase64: string;
	readonly envelopeSha256: string;
	readonly workerId: string;
	readonly repository: CloudCodingRepository;
}

/** A coding executor asking for the environment of one session it holds (5j-3).
 * Naming only: the kernel checks every part against the lease. */
export interface CodingEnvironmentRequest {
	readonly workerId: string;
	readonly leaseToken: string;
	readonly executorOwner: string;
}

export type AppSecretScope = "build" | "test" | "runtime";
export type AppSecretTargetEnv = "dev" | "prod";

export interface AppSecretsRequest {
	readonly siteId: string;
	readonly scope: AppSecretScope;
	readonly targetEnv: AppSecretTargetEnv;
	readonly executorOwner: string;
	readonly machineIdSha256: string;
	readonly deploymentId?: string;
}

export interface AppSecrets {
	readonly schema: "qorpera.app-secrets/v1";
	readonly siteId: string;
	readonly slug: string;
	readonly scope: AppSecretScope;
	readonly targetEnv: AppSecretTargetEnv;
	readonly secrets: Readonly<Record<string, string>>;
}

interface AppSecretEntry {
	readonly name: string;
	readonly secretId: string;
	readonly version: number;
	readonly keyId: string;
	readonly ownerKind: "company";
	readonly scope: AppSecretScope;
	readonly targetEnv: AppSecretTargetEnv;
	readonly encryptedEnvelopeBase64: string;
	readonly envelopeSha256: string;
}

interface AppSecretsAuthorization {
	readonly schema: "qorpera.app-secrets-authorization/v1";
	readonly companyId: string;
	readonly environmentId: string;
	readonly siteId: string;
	readonly slug: string;
	readonly scope: AppSecretScope;
	readonly targetEnv: AppSecretTargetEnv;
	readonly secrets: readonly AppSecretEntry[];
}

/** The only answer that ever carries environment values out of the broker: each
 * variable's name and value, in the authorization's order. It goes to the executor,
 * which starts the session's processes with it, never into a model turn or a log.
 * `mask` (5j-4) holds the older values used on the session's machine by its member,
 * each once and none of the environment's: the executor masks them in the output and
 * never puts them in an environment. */
export interface CodingEnvironment {
	readonly schema: "qorpera.coding-environment/v1";
	readonly environment: Readonly<Record<string, string>>;
	readonly mask: readonly string[];
}

export interface CodingEnvironmentSecret {
	readonly name: string;
	readonly secretId: string;
	readonly version: number;
	readonly keyId: string;
	readonly ownerKind: "company" | "member";
	readonly encryptedEnvelopeBase64: string;
	readonly envelopeSha256: string;
}

export interface CodingEnvironmentAuthorization {
	readonly schema: "qorpera.coding-environment-authorization/v1";
	readonly companyId: string;
	readonly environmentId: string;
	readonly workerId: string;
	readonly repository: CloudCodingRepository | null;
	readonly secrets: readonly CodingEnvironmentSecret[];
	/** The older versions for the output's mask only (5j-4); none from a database before 20260930514000. */
	readonly maskSecrets: readonly CodingEnvironmentSecret[];
}

/** A coding session's request through the broker to an MCP server (5j-6b): the session and the server's origin.
 * Naming only: the kernel checks every part against the lease. */
export interface CodingMcpSignInRequest extends CodingEnvironmentRequest {
	readonly origin: string;
}

/** A coding session's fetch through the broker (5j-6b): the session and the repository it names
 * (`<owner>/<name>`), which must be the session's own. Naming only: the kernel checks the session. */
export interface CodingRepositoryFetchRequest extends CodingEnvironmentRequest {
	readonly repository: string;
}

/** Where the broker's relay sends one coding session's request (5j-6b), and the header that signs it in. It
 * never leaves the broker process: the relay sends the header upstream and never answers with it. */
export interface CodingRelaySignIn {
	readonly origin: string;
	/** The repository on GitHub (`/<owner>/<name>.git`) for a fetch; empty for an MCP server. */
	readonly path: string;
	readonly headerName: string;
	readonly headerValue: string;
}

interface CodingMcpSignInAuthorization {
	readonly companyId: string;
	readonly environmentId: string;
	readonly signIn:
		| (CloudSecretEnvelopeIdentity & {
				readonly headerName: string;
				readonly headerPrefix: string;
				readonly encryptedEnvelopeBase64: string;
				readonly envelopeSha256: string;
		  })
		| null;
}

interface CodingRepositoryFetchAuthorization extends CloudSecretEnvelopeIdentity {
	readonly encryptedEnvelopeBase64: string;
	readonly envelopeSha256: string;
	readonly repository: CloudCodingRepository;
}

export interface CloudSecretBrokerAuthority {
	claimEmailDraftAction?(actionId: string, capabilitySha256: string, signal: AbortSignal): Promise<unknown>;
	finishEmailDraftAction?(
		actionId: string,
		capabilitySha256: string,
		result: JsonValue,
		signal: AbortSignal,
	): Promise<unknown>;
	describeCapture(ticketId: string, captureCapabilitySha256: string, signal: AbortSignal): Promise<unknown>;
	completeCapture(
		ticketId: string,
		captureCapabilitySha256: string,
		encryptedEnvelope: Uint8Array,
		envelopeSha256: string,
		accountLabel: string | null,
		signal: AbortSignal,
	): Promise<unknown>;
	authorizeOperation(request: CloudSecretOperationRequest, signal: AbortSignal): Promise<unknown>;
	authorizeRepositoryCredential(request: CodingRepositoryCredentialRequest, signal: AbortSignal): Promise<unknown>;
	/** A coding session's environment secrets (5j-3); a broker whose database role cannot run the
	 * function leaves this out and refuses every environment request. */
	authorizeCodingEnvironment?(request: CodingEnvironmentRequest, signal: AbortSignal): Promise<unknown>;
	authorizeAppSecrets?(request: AppSecretsRequest, signal: AbortSignal): Promise<unknown>;
	/** A coding session's MCP sign-in for one origin, and the company's GitHub connection for its own fetch (5j-6b);
	 * a broker whose database role cannot run the functions leaves these out and refuses every relay request. */
	authorizeCodingMcpSignIn?(request: CodingMcpSignInRequest, signal: AbortSignal): Promise<unknown>;
	authorizeCodingRepositoryFetch?(request: CodingRepositoryFetchRequest, signal: AbortSignal): Promise<unknown>;
	/** Company website accounts (A1); a broker whose database cannot serve them leaves these out. */
	describeCompanyAccountOpen?: CompanyAccountAuthority["describeCompanyAccountOpen"];
	openCompanyAccount?: CompanyAccountAuthority["openCompanyAccount"];
	setCompanyAccountState?: CompanyAccountAuthority["setCompanyAccountState"];
	readCompanyAccountFill?: CompanyAccountAuthority["readCompanyAccountFill"];
	readCompanyAccountMachineFill?: CompanyAccountAuthority["readCompanyAccountMachineFill"];
	/** Signed hooks' secrets (E3b-2, E3b-3); a broker whose database cannot serve them leaves these out. */
	describeSignedHook?: EventHookAuthority["describeSignedHook"];
	openSignedHook?: EventHookAuthority["openSignedHook"];
	readEventHookFill?: EventHookAuthority["readEventHookFill"];
	/** Stripe hooks' captured secrets (E3c-2); without them a Stripe create or capture is refused as unavailable. */
	openStripeHook?: EventHookAuthority["openStripeHook"];
	describeHookCaptureKey?: EventHookAuthority["describeHookCaptureKey"];
	replaceHookCaptureKey?: EventHookAuthority["replaceHookCaptureKey"];
	readHookCapture?: EventHookAuthority["readHookCapture"];
	storeHookCapture?: EventHookAuthority["storeHookCapture"];
	describeGoogleMailboxTicket?(
		ticketId: string,
		captureCapabilitySha256: string,
		signal: AbortSignal,
	): Promise<unknown>;
	completeGoogleMailboxCapture?(
		ticketId: string,
		captureCapabilitySha256: string,
		encryptedEnvelope: Uint8Array,
		envelopeSha256: string,
		address: string,
		signal: AbortSignal,
	): Promise<unknown>;
	/** Coding values an agent takes off a service's page (20260930695000, 20260930698000); without all four, every such
	 * capture is refused as unavailable. */
	describeCodingValueCapture?: CodingValueAuthority["describeCodingValueCapture"];
	prepareCodingValueCapture?: CodingValueAuthority["prepareCodingValueCapture"];
	readCodingValueCapture?: CodingValueAuthority["readCodingValueCapture"];
	storeCodingValueCapture?: CodingValueAuthority["storeCodingValueCapture"];
}

export interface CloudSecretPostgresClient {
	query<Row extends Record<string, unknown>>(
		text: string,
		values: readonly unknown[],
	): Promise<{ readonly rowCount: number | null; readonly rows: readonly Row[] }>;
}

export interface CloudSecretConnectorAdapter {
	readonly connectorId: string;
	readonly operationId: string;
	readonly operationVersion: number;
	readonly adapterSha256: string;
	readonly destinationOrigin: string;
	execute(input: {
		readonly arguments: JsonValue;
		readonly credentials: Readonly<Record<string, string>>;
		readonly credentialName: string;
		readonly destinationOrigin: string;
		readonly idempotencyKey: string;
		readonly signal: AbortSignal;
	}): Promise<JsonValue>;
}

function plainRecord(value: unknown, label: string): Record<string, unknown> {
	if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) {
		throw new Error(`${label} is invalid`);
	}
	return value;
}

function exact(input: Record<string, unknown>, keys: readonly string[], label: string): void {
	if (Object.keys(input).sort().join() !== [...keys].sort().join()) throw new Error(`${label} is invalid`);
}

function brokerUuid(value: unknown, label: string): string {
	if (!isUuidAnyCase(value)) throw new Error(`${label} is invalid`);
	return value;
}

function integer(value: unknown, label: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(`${label} is invalid`);
	return value as number;
}

function identifier(value: unknown, label: string): string {
	if (typeof value !== "string" || !IDENTIFIER.test(value)) throw new Error(`${label} is invalid`);
	return value;
}

function parseCaptureDescription(value: unknown): CloudSecretCaptureDescription {
	const input = plainRecord(value, "Cloud secret capture description");
	exact(
		input,
		[
			"schema",
			"ticketId",
			"companyId",
			"environmentId",
			"secretId",
			"version",
			"ownerKind",
			"ownerUserId",
			"connectorId",
			"secretName",
			"purpose",
			"keyId",
			"expiresAt",
		],
		"Cloud secret capture description",
	);
	if (
		input.schema !== "qorpera.cloud-secret-capture-description/v1" ||
		(input.ownerKind !== "company" && input.ownerKind !== "member") ||
		(input.ownerKind === "company" ? input.ownerUserId !== null : !UUID.test(String(input.ownerUserId))) ||
		typeof input.secretName !== "string" ||
		!IDENTIFIER.test(input.secretName) ||
		typeof input.purpose !== "string" ||
		!input.purpose ||
		input.purpose.length > 512 ||
		typeof input.keyId !== "string" ||
		!KEY_ID.test(input.keyId) ||
		typeof input.expiresAt !== "string" ||
		!Number.isFinite(Date.parse(input.expiresAt))
	)
		throw new Error("Cloud secret capture description is invalid");
	return {
		schema: "qorpera.cloud-secret-capture-description/v1",
		ticketId: brokerUuid(input.ticketId, "Cloud secret capture ticket"),
		companyId: brokerUuid(input.companyId, "Cloud secret company"),
		environmentId: brokerUuid(input.environmentId, "Cloud secret environment"),
		secretId: brokerUuid(input.secretId, "Cloud secret id"),
		version: integer(input.version, "Cloud secret version"),
		ownerKind: input.ownerKind,
		ownerUserId: input.ownerUserId as string | null,
		connectorId: identifier(input.connectorId, "Cloud secret connector"),
		secretName: input.secretName,
		purpose: input.purpose,
		keyId: input.keyId,
		expiresAt: new Date(input.expiresAt).toISOString(),
	};
}

const ACCOUNT_LABEL = /^[^\s\0]{1,254}$/;

function parseCloudSecretAccountLabel(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string" || !ACCOUNT_LABEL.test(value))
		throw new Error("Cloud secret account label is invalid");
	return value;
}

function parseDescriptor(value: unknown, description: CloudSecretCaptureDescription): CloudSecretDescriptor {
	const input = plainRecord(value, "Cloud secret descriptor");
	const keys = [
		"schema",
		"secretId",
		"version",
		"connectorId",
		"secretName",
		"purpose",
		"ownerKind",
		"ownerUserId",
		"status",
	];
	exact(input, Object.hasOwn(input, "accountLabel") ? [...keys, "accountLabel"] : keys, "Cloud secret descriptor");
	parseCloudSecretAccountLabel(input.accountLabel);
	if (
		input.schema !== "qorpera.cloud-secret-descriptor/v1" ||
		input.secretId !== description.secretId ||
		input.version !== description.version ||
		input.connectorId !== description.connectorId ||
		input.secretName !== description.secretName ||
		input.purpose !== description.purpose ||
		input.ownerKind !== description.ownerKind ||
		input.ownerUserId !== description.ownerUserId ||
		input.status !== "active"
	)
		throw new Error("Cloud secret descriptor differs from its capture");
	return structuredClone(input) as unknown as CloudSecretDescriptor;
}

function parseAuthorization(value: unknown, request: CloudSecretOperationRequest): CloudSecretOperationAuthorization {
	const input = plainRecord(value, "Cloud secret operation authorization");
	exact(
		input,
		[
			"schema",
			"companyId",
			"environmentId",
			"secretId",
			"secretVersion",
			"keyId",
			"grantId",
			"connectorId",
			"operationId",
			"operationVersion",
			"adapterSha256",
			"destinationOrigin",
			"credentialName",
			"encryptedEnvelopeBase64",
			"envelopeSha256",
			"receiptId",
			"inputSha256",
		],
		"Cloud secret operation authorization",
	);
	if (input.schema !== "qorpera.cloud-secret-operation-authorization/v1")
		throw new Error("Cloud secret operation authorization is invalid");
	if (
		input.grantId !== request.grantId ||
		input.connectorId !== request.connectorId ||
		input.operationId !== request.operationId ||
		input.operationVersion !== request.operationVersion ||
		input.adapterSha256 !== request.adapterSha256 ||
		input.destinationOrigin !== request.destinationOrigin ||
		input.receiptId !== request.receiptId ||
		input.inputSha256 !== request.inputSha256 ||
		typeof input.keyId !== "string" ||
		!KEY_ID.test(input.keyId) ||
		typeof input.credentialName !== "string" ||
		!IDENTIFIER.test(input.credentialName) ||
		typeof input.encryptedEnvelopeBase64 !== "string" ||
		!/^[A-Za-z0-9+/=\r\n]+$/.test(input.encryptedEnvelopeBase64) ||
		typeof input.envelopeSha256 !== "string" ||
		!SHA.test(input.envelopeSha256)
	)
		throw new Error("Cloud secret operation authorization differs from its request");
	return {
		schema: "qorpera.cloud-secret-operation-authorization/v1",
		companyId: brokerUuid(input.companyId, "Cloud secret company"),
		environmentId: brokerUuid(input.environmentId, "Cloud secret environment"),
		secretId: brokerUuid(input.secretId, "Cloud secret id"),
		version: integer(input.secretVersion, "Cloud secret version"),
		keyId: input.keyId,
		grantId: request.grantId,
		connectorId: request.connectorId,
		operationId: request.operationId,
		operationVersion: request.operationVersion,
		adapterSha256: request.adapterSha256,
		destinationOrigin: request.destinationOrigin,
		credentialName: input.credentialName,
		encryptedEnvelopeBase64: input.encryptedEnvelopeBase64,
		envelopeSha256: input.envelopeSha256,
		receiptId: request.receiptId,
		inputSha256: request.inputSha256,
	};
}

export function parseCodingRepositoryCredentialRequest(value: {
	readonly workerId: unknown;
	readonly leaseToken: unknown;
	readonly executorOwner: unknown;
	readonly repository: unknown;
}): CodingRepositoryCredentialRequest {
	if (typeof value.executorOwner !== "string" || !EXECUTOR_OWNER.test(value.executorOwner))
		throw new Error("Coding repository credential request is invalid");
	return {
		workerId: brokerUuid(value.workerId, "Coding worker").toLowerCase(),
		leaseToken: brokerUuid(value.leaseToken, "Coding lease").toLowerCase(),
		executorOwner: value.executorOwner,
		repository: parseCloudCodingRepository(value.repository),
	};
}

function parseRepositoryAuthorization(
	value: unknown,
	request: CodingRepositoryCredentialRequest,
): CodingRepositoryCredentialAuthorization {
	const input = plainRecord(value, "Coding repository credential authorization");
	exact(
		input,
		[
			"schema",
			"companyId",
			"environmentId",
			"secretId",
			"secretVersion",
			"keyId",
			"connectorId",
			"credentialName",
			"encryptedEnvelopeBase64",
			"envelopeSha256",
			"workerId",
			"repository",
		],
		"Coding repository credential authorization",
	);
	const repository = parseCloudCodingRepository(input.repository);
	if (
		input.schema !== "qorpera.coding-repository-credential-authorization/v1" ||
		input.connectorId !== "github" ||
		input.credentialName !== "access_token" ||
		typeof input.workerId !== "string" ||
		input.workerId.toLowerCase() !== request.workerId ||
		JSON.stringify(repository) !== JSON.stringify(request.repository) ||
		typeof input.keyId !== "string" ||
		!KEY_ID.test(input.keyId) ||
		typeof input.encryptedEnvelopeBase64 !== "string" ||
		!/^[A-Za-z0-9+/=\r\n]+$/.test(input.encryptedEnvelopeBase64) ||
		typeof input.envelopeSha256 !== "string" ||
		!SHA.test(input.envelopeSha256)
	)
		throw new Error("Coding repository credential authorization differs from its request");
	return {
		schema: "qorpera.coding-repository-credential-authorization/v1",
		companyId: brokerUuid(input.companyId, "Cloud secret company"),
		environmentId: brokerUuid(input.environmentId, "Cloud secret environment"),
		secretId: brokerUuid(input.secretId, "Cloud secret id"),
		version: integer(input.secretVersion, "Cloud secret version"),
		keyId: input.keyId,
		connectorId: "github",
		credentialName: "access_token",
		encryptedEnvelopeBase64: input.encryptedEnvelopeBase64,
		envelopeSha256: input.envelopeSha256,
		workerId: request.workerId,
		repository,
	};
}

export function parseCodingEnvironmentRequest(value: {
	readonly workerId: unknown;
	readonly leaseToken: unknown;
	readonly executorOwner: unknown;
}): CodingEnvironmentRequest {
	if (typeof value.executorOwner !== "string" || !EXECUTOR_OWNER.test(value.executorOwner))
		throw new Error("Coding environment request is invalid");
	return {
		workerId: brokerUuid(value.workerId, "Coding worker").toLowerCase(),
		leaseToken: brokerUuid(value.leaseToken, "Coding lease").toLowerCase(),
		executorOwner: value.executorOwner,
	};
}

export function parseAppSecretsRequest(value: {
	readonly siteId: unknown;
	readonly scope: unknown;
	readonly targetEnv: unknown;
	readonly executorOwner: unknown;
	readonly machineIdSha256: unknown;
	readonly deploymentId?: unknown;
}): AppSecretsRequest {
	const scope = value.scope;
	const targetEnv = value.targetEnv;
	if (
		(scope !== "build" && scope !== "test" && scope !== "runtime") ||
		(targetEnv !== "dev" && targetEnv !== "prod") ||
		typeof value.executorOwner !== "string" ||
		!EXECUTOR_OWNER.test(value.executorOwner) ||
		typeof value.machineIdSha256 !== "string" ||
		!SHA.test(value.machineIdSha256)
	) {
		throw new Error("App secrets request is invalid");
	}
	const hasDeployment = value.deploymentId !== undefined && value.deploymentId !== null;
	if (scope === "runtime" && !hasDeployment) {
		throw new Error("App secrets request is invalid");
	}
	const deploymentId = hasDeployment
		? brokerUuid(value.deploymentId, "Hosted app deployment").toLowerCase()
		: undefined;
	return {
		siteId: brokerUuid(value.siteId, "Hosted app site").toLowerCase(),
		scope,
		targetEnv,
		executorOwner: value.executorOwner,
		machineIdSha256: value.machineIdSha256.toLowerCase(),
		...(deploymentId === undefined ? {} : { deploymentId }),
	};
}

const APP_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;

function parseAppSecretEntry(entry: unknown, request: AppSecretsRequest): AppSecretEntry {
	const secret = plainRecord(entry, "App secret");
	exact(
		secret,
		[
			"name",
			"secretId",
			"secretVersion",
			"keyId",
			"ownerKind",
			"scope",
			"targetEnv",
			"encryptedEnvelopeBase64",
			"envelopeSha256",
		],
		"App secret",
	);
	if (
		typeof secret.name !== "string" ||
		!ENVIRONMENT_NAME.test(secret.name) ||
		secret.ownerKind !== "company" ||
		secret.scope !== request.scope ||
		secret.targetEnv !== request.targetEnv ||
		typeof secret.keyId !== "string" ||
		!KEY_ID.test(secret.keyId) ||
		typeof secret.encryptedEnvelopeBase64 !== "string" ||
		secret.encryptedEnvelopeBase64.length === 0 ||
		secret.encryptedEnvelopeBase64.length > 262_144 ||
		typeof secret.envelopeSha256 !== "string" ||
		!SHA.test(secret.envelopeSha256)
	) {
		throw new Error("App secret is invalid");
	}
	return {
		name: secret.name,
		secretId: brokerUuid(secret.secretId, "Cloud secret").toLowerCase(),
		version: integer(secret.secretVersion, "Cloud secret version"),
		keyId: secret.keyId,
		ownerKind: "company",
		scope: request.scope,
		targetEnv: request.targetEnv,
		encryptedEnvelopeBase64: secret.encryptedEnvelopeBase64,
		envelopeSha256: secret.envelopeSha256.toLowerCase(),
	};
}

function parseAppSecretsAuthorization(value: unknown, request: AppSecretsRequest): AppSecretsAuthorization {
	const input = plainRecord(value, "App secrets authorization");
	exact(
		input,
		["schema", "companyId", "environmentId", "siteId", "slug", "scope", "targetEnv", "secrets"],
		"App secrets authorization",
	);
	if (
		input.schema !== "qorpera.app-secrets-authorization/v1" ||
		typeof input.siteId !== "string" ||
		input.siteId.toLowerCase() !== request.siteId ||
		typeof input.slug !== "string" ||
		!APP_SLUG_PATTERN.test(input.slug) ||
		input.scope !== request.scope ||
		input.targetEnv !== request.targetEnv ||
		!Array.isArray(input.secrets)
	) {
		throw new Error("App secrets authorization differs from its request");
	}
	const companyId = brokerUuid(input.companyId, "Cloud secret company");
	const environmentId = brokerUuid(input.environmentId, "Cloud secret environment");
	const names = new Set<string>();
	const secrets = input.secrets.map((entry: unknown): AppSecretEntry => {
		const secret = parseAppSecretEntry(entry, request);
		if (names.has(secret.name)) throw new Error("App secret is invalid");
		names.add(secret.name);
		return secret;
	});
	return {
		schema: "qorpera.app-secrets-authorization/v1",
		companyId,
		environmentId,
		siteId: request.siteId,
		slug: input.slug,
		scope: request.scope,
		targetEnv: request.targetEnv,
		secrets,
	};
}

function parseCodingEnvironmentAuthorization(
	value: unknown,
	request: CodingEnvironmentRequest,
): CodingEnvironmentAuthorization {
	const input = plainRecord(value, "Coding environment authorization");
	const keys = ["schema", "companyId", "environmentId", "workerId", "repository", "secrets"];
	exact(
		input,
		Object.hasOwn(input, "maskSecrets") ? [...keys, "maskSecrets"] : keys,
		"Coding environment authorization",
	);
	// A database before 20260930514000 answers no maskSecrets: then there are none.
	const maskSecrets = Object.hasOwn(input, "maskSecrets") ? input.maskSecrets : [];
	if (
		input.schema !== "qorpera.coding-environment-authorization/v1" ||
		typeof input.workerId !== "string" ||
		input.workerId.toLowerCase() !== request.workerId ||
		!Array.isArray(input.secrets) ||
		!Array.isArray(maskSecrets) ||
		maskSecrets.length > CODING_ENVIRONMENT_MASK_MAXIMUM
	)
		throw new Error("Coding environment authorization differs from its request");
	const repository = input.repository === null ? null : parseCloudCodingRepository(input.repository);
	const companyId = brokerUuid(input.companyId, "Cloud secret company");
	const environmentId = brokerUuid(input.environmentId, "Cloud secret environment");
	// The database settles a member's and the company's secret of the same name before it
	// answers, so a repeated name here means the answer is not the one it promised. The
	// mask's versions may repeat a name: they are older values, never an environment.
	const names = new Set<string>();
	const secrets = input.secrets.map((entry: unknown): CodingEnvironmentSecret => {
		const secret = parseCodingEnvironmentSecret(entry);
		if (names.has(secret.name)) throw new Error("Coding environment secret is invalid");
		names.add(secret.name);
		return secret;
	});
	return {
		schema: "qorpera.coding-environment-authorization/v1",
		companyId,
		environmentId,
		workerId: request.workerId,
		repository,
		secrets,
		maskSecrets: maskSecrets.map(parseCodingEnvironmentSecret),
	};
}

function parseCodingEnvironmentSecret(entry: unknown): CodingEnvironmentSecret {
	const secret = plainRecord(entry, "Coding environment secret");
	exact(
		secret,
		["name", "secretId", "secretVersion", "keyId", "ownerKind", "encryptedEnvelopeBase64", "envelopeSha256"],
		"Coding environment secret",
	);
	if (
		typeof secret.name !== "string" ||
		!ENVIRONMENT_NAME.test(secret.name) ||
		(secret.ownerKind !== "company" && secret.ownerKind !== "member") ||
		typeof secret.keyId !== "string" ||
		!KEY_ID.test(secret.keyId) ||
		typeof secret.encryptedEnvelopeBase64 !== "string" ||
		!/^[A-Za-z0-9+/=\r\n]+$/.test(secret.encryptedEnvelopeBase64) ||
		typeof secret.envelopeSha256 !== "string" ||
		!SHA.test(secret.envelopeSha256)
	)
		throw new Error("Coding environment secret is invalid");
	return {
		name: secret.name,
		secretId: brokerUuid(secret.secretId, "Cloud secret id"),
		version: integer(secret.secretVersion, "Cloud secret version"),
		keyId: secret.keyId,
		ownerKind: secret.ownerKind,
		encryptedEnvelopeBase64: secret.encryptedEnvelopeBase64,
		envelopeSha256: secret.envelopeSha256,
	};
}

/** An environment secret's one value: exactly the field `value`, at least the minimum in UTF-8 bytes so a
 * coding machine can mask it in its output, and without NUL, which no environment variable can hold. The
 * error never carries the value. */
function environmentValue(fields: Readonly<Record<string, string>>): string {
	const names = Object.keys(fields);
	const value = names.length === 1 && names[0] === "value" ? fields.value : undefined;
	if (
		typeof value !== "string" ||
		Buffer.byteLength(value, "utf8") < CODING_ENVIRONMENT_VALUE_MINIMUM_BYTES ||
		value.includes("\0")
	)
		throw new Error("Coding environment value is invalid");
	return value;
}

export function parseCodingMcpSignInRequest(value: {
	readonly workerId: unknown;
	readonly leaseToken: unknown;
	readonly executorOwner: unknown;
	readonly origin: unknown;
}): CodingMcpSignInRequest {
	if (typeof value.origin !== "string" || !MCP_ORIGIN.test(value.origin))
		throw new Error("Coding MCP sign-in request is invalid");
	return { ...parseCodingEnvironmentRequest(value), origin: value.origin };
}

export function parseCodingRepositoryFetchRequest(value: {
	readonly workerId: unknown;
	readonly leaseToken: unknown;
	readonly executorOwner: unknown;
	readonly repository: unknown;
}): CodingRepositoryFetchRequest {
	if (typeof value.repository !== "string" || !REPOSITORY_PATH.test(value.repository))
		throw new Error("Coding repository fetch request is invalid");
	return { ...parseCodingEnvironmentRequest(value), repository: value.repository };
}

/** The kernel's answer for one MCP sign-in. `companyId` is the shared vault's company the request came for, which
 * the session must belong to; a one-company broker names none. */
function parseCodingMcpSignInAuthorization(
	value: unknown,
	request: CodingMcpSignInRequest,
	companyId: string | undefined,
): CodingMcpSignInAuthorization {
	const input = plainRecord(value, "Coding MCP sign-in authorization");
	exact(
		input,
		["schema", "companyId", "environmentId", "workerId", "origin", "signIn"],
		"Coding MCP sign-in authorization",
	);
	const company = brokerUuid(input.companyId, "Cloud secret company");
	if (
		input.schema !== "qorpera.coding-mcp-sign-in-authorization/v1" ||
		typeof input.workerId !== "string" ||
		input.workerId.toLowerCase() !== request.workerId ||
		(companyId !== undefined && company.toLowerCase() !== companyId.toLowerCase()) ||
		input.origin !== request.origin
	)
		throw new Error("Coding MCP sign-in authorization differs from its request");
	const environmentId = brokerUuid(input.environmentId, "Cloud secret environment");
	if (input.signIn === null) return { companyId: company, environmentId, signIn: null };
	const signIn = plainRecord(input.signIn, "Coding MCP sign-in");
	exact(
		signIn,
		[
			"secretId",
			"secretVersion",
			"keyId",
			"ownerKind",
			"kind",
			"headerName",
			"headerPrefix",
			"encryptedEnvelopeBase64",
			"envelopeSha256",
		],
		"Coding MCP sign-in",
	);
	if (
		(signIn.ownerKind !== "company" && signIn.ownerKind !== "member") ||
		// OAuth sign-ins are 5j-7's; until then the relay sends only an API key.
		signIn.kind !== "api_key" ||
		typeof signIn.headerName !== "string" ||
		!/^[a-z0-9][a-z0-9-]{0,63}$/.test(signIn.headerName) ||
		/^(?:proxy|x-forwarded|mcp|sec)-/.test(signIn.headerName) ||
		MCP_RESERVED_HEADERS.has(signIn.headerName) ||
		typeof signIn.headerPrefix !== "string" ||
		!MCP_HEADER_PREFIX.test(signIn.headerPrefix) ||
		typeof signIn.keyId !== "string" ||
		!KEY_ID.test(signIn.keyId) ||
		typeof signIn.encryptedEnvelopeBase64 !== "string" ||
		!/^[A-Za-z0-9+/=\r\n]+$/.test(signIn.encryptedEnvelopeBase64) ||
		typeof signIn.envelopeSha256 !== "string" ||
		!SHA.test(signIn.envelopeSha256)
	)
		throw new Error("Coding MCP sign-in is invalid");
	return {
		companyId: company,
		environmentId,
		signIn: {
			companyId: company,
			environmentId,
			secretId: brokerUuid(signIn.secretId, "Cloud secret id"),
			version: integer(signIn.secretVersion, "Cloud secret version"),
			keyId: signIn.keyId,
			headerName: signIn.headerName,
			headerPrefix: signIn.headerPrefix,
			encryptedEnvelopeBase64: signIn.encryptedEnvelopeBase64,
			envelopeSha256: signIn.envelopeSha256,
		},
	};
}

/** The kernel's answer for one fetch: the company's GitHub connection and the session's repository, which must be
 * the one the request names (GitHub compares owner and name without case). `companyId` as above. */
function parseCodingRepositoryFetchAuthorization(
	value: unknown,
	request: CodingRepositoryFetchRequest,
	companyId: string | undefined,
): CodingRepositoryFetchAuthorization {
	const input = plainRecord(value, "Coding repository fetch authorization");
	exact(
		input,
		[
			"schema",
			"companyId",
			"environmentId",
			"secretId",
			"secretVersion",
			"keyId",
			"connectorId",
			"credentialName",
			"encryptedEnvelopeBase64",
			"envelopeSha256",
			"workerId",
			"repository",
		],
		"Coding repository fetch authorization",
	);
	const repository = parseCloudCodingRepository(input.repository);
	const company = brokerUuid(input.companyId, "Cloud secret company");
	if (
		input.schema !== "qorpera.coding-repository-fetch-authorization/v1" ||
		input.connectorId !== "github" ||
		input.credentialName !== "access_token" ||
		typeof input.workerId !== "string" ||
		input.workerId.toLowerCase() !== request.workerId ||
		(companyId !== undefined && company.toLowerCase() !== companyId.toLowerCase()) ||
		`${repository.owner}/${repository.name}`.toLowerCase() !== request.repository.toLowerCase() ||
		typeof input.keyId !== "string" ||
		!KEY_ID.test(input.keyId) ||
		typeof input.encryptedEnvelopeBase64 !== "string" ||
		!/^[A-Za-z0-9+/=\r\n]+$/.test(input.encryptedEnvelopeBase64) ||
		typeof input.envelopeSha256 !== "string" ||
		!SHA.test(input.envelopeSha256)
	)
		throw new Error("Coding repository fetch authorization differs from its request");
	return {
		companyId: company,
		environmentId: brokerUuid(input.environmentId, "Cloud secret environment"),
		secretId: brokerUuid(input.secretId, "Cloud secret id"),
		version: integer(input.secretVersion, "Cloud secret version"),
		keyId: input.keyId,
		encryptedEnvelopeBase64: input.encryptedEnvelopeBase64,
		envelopeSha256: input.envelopeSha256,
		repository,
	};
}

/** An MCP sign-in's one value (5j-6b): exactly the field `value`, which the relay sends after the sign-in's prefix
 * on one header line, so visible ASCII with inner spaces only (no CR, LF or NUL) and at most 4 KiB. The error never
 * carries the value. */
function mcpSignInValue(fields: Readonly<Record<string, string>>): string {
	const names = Object.keys(fields);
	const value = names.length === 1 && names[0] === "value" ? fields.value : undefined;
	if (typeof value !== "string" || !MCP_SIGN_IN_VALUE.test(value))
		throw new Error("Coding MCP sign-in value is invalid");
	return value;
}

/** A Digital Post connection's key (RUNTIME-DIGITAL-POST.md): exactly the field `api_key`, which must read as the API
 * key Administrativ Adgang shows, so a key the sync could never use is not sealed. Its system id (not a secret) becomes
 * the connection's account label. The error never carries the value. */
function digitalPostCaptureLabel(fields: Readonly<Record<string, string>>): string {
	const names = Object.keys(fields);
	const value = names.length === 1 && names[0] === "api_key" ? fields.api_key : undefined;
	try {
		return parseDigitalPostKey(value ?? "").systemId;
	} catch {
		throw new Error("Digital Post API key is invalid");
	}
}

function adapterKey(value: {
	connectorId: string;
	operationId: string;
	operationVersion: number;
	adapterSha256: string;
	destinationOrigin: string;
}): string {
	return [
		value.connectorId,
		value.operationId,
		String(value.operationVersion),
		value.adapterSha256,
		value.destinationOrigin,
	].join("\0");
}

function sensitiveFingerprints(fields: Readonly<Record<string, string>>): readonly string[] {
	const fingerprints = new Set<string>();
	for (const value of Object.values(fields)) {
		for (const candidate of [
			value,
			encodeURIComponent(value),
			Buffer.from(value, "utf8").toString("base64"),
			Buffer.from(value, "utf8").toString("base64url"),
		]) {
			if (candidate.length > 0) fingerprints.add(candidate);
		}
	}
	return [...fingerprints];
}

function containsSensitiveOutput(
	value: JsonValue,
	fingerprints: readonly string[],
	ancestors = new Set<object>(),
): boolean {
	if (typeof value === "string") return fingerprints.some((candidate) => value.includes(candidate));
	if (value === null || typeof value === "boolean" || typeof value === "number") return false;
	if (typeof value !== "object" || ancestors.has(value)) return true;
	ancestors.add(value);
	try {
		if (Array.isArray(value)) return value.some((item) => containsSensitiveOutput(item, fingerprints, ancestors));
		for (const [key, child] of Object.entries(value)) {
			if (
				/(?:authorization|proxy_authorization|cookie|set_cookie|password|passwd|secret|token|api_?key|credential|session)/i.test(
					key,
				)
			) {
				return true;
			}
			if (containsSensitiveOutput(child, fingerprints, ancestors)) return true;
		}
		return false;
	} finally {
		ancestors.delete(value);
	}
}

const WITHHELD_RESULT: CloudToolContent = Object.freeze({
	kind: "json",
	value: Object.freeze({
		schema: "qorpera.connector-result/v1",
		status: "completed",
		result: "withheld_sensitive_response",
	}),
});

/**
 * The only component that unwraps connector credentials. It never exposes a
 * get/reveal/export method: capture commits ciphertext, and execution returns
 * only a reduced, secret-fenced connector result.
 */
export interface GoogleMailboxTicket {
	readonly mailboxId: string | null;
	readonly address: string | null;
}

export type GoogleMailboxConnection =
	| {
			readonly outcome: "created" | "relinked" | "linked";
			readonly mailboxId: string;
			readonly address: string;
	  }
	| { readonly refused: "address_taken" | "wrong_account"; readonly address: string | null; readonly message: string };

const GOOGLE_ADDRESS = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function parseGoogleMailboxTicket(value: unknown): GoogleMailboxTicket | null {
	if (value === null) return null;
	const input = plainRecord(value, "Google mailbox ticket");
	exact(input, ["schema", "mailboxId", "address"], "Google mailbox ticket");
	if (
		input.schema !== "qorpera.google-mailbox-ticket/v1" ||
		(input.mailboxId !== null && !UUID.test(String(input.mailboxId))) ||
		(input.address !== null && !GOOGLE_ADDRESS.test(String(input.address)))
	)
		throw new Error("Google mailbox ticket is invalid");
	return { mailboxId: input.mailboxId as string | null, address: input.address as string | null };
}

function parseGoogleMailboxConnection(value: unknown): GoogleMailboxConnection {
	const input = plainRecord(value, "Google mailbox connection");
	if (input.schema === "qorpera.google-mailbox-refused/v1") {
		if (
			(input.reason !== "address_taken" && input.reason !== "wrong_account") ||
			typeof input.message !== "string" ||
			input.message.length > 400 ||
			(input.reason === "wrong_account" && !GOOGLE_ADDRESS.test(String(input.address)))
		)
			throw new Error("Google mailbox connection is invalid");
		return {
			refused: input.reason,
			address: input.reason === "wrong_account" ? (input.address as string) : null,
			message: input.message,
		};
	}
	if (
		input.schema !== "qorpera.google-mailbox-connected/v1" ||
		(input.outcome !== "created" && input.outcome !== "relinked" && input.outcome !== "linked") ||
		!UUID.test(String(input.mailboxId)) ||
		!GOOGLE_ADDRESS.test(String(input.address))
	)
		throw new Error("Google mailbox connection is invalid");
	return { outcome: input.outcome, mailboxId: input.mailboxId as string, address: input.address as string };
}

export class CloudSecretBroker {
	readonly #authority: CloudSecretBrokerAuthority;
	readonly #keys: CloudSecretKeyring;
	readonly #adapters = new Map<string, CloudSecretConnectorAdapter>();
	readonly #companyAccounts: CompanyAccountVault | undefined;
	readonly #eventHooks: EventHookVault | undefined;
	readonly #codingValues: CodingValueVault | undefined;

	constructor(options: {
		authority: CloudSecretBrokerAuthority;
		keyring: CloudSecretKeyring;
		adapters: readonly CloudSecretConnectorAdapter[];
	}) {
		this.#authority = options.authority;
		this.#keys = options.keyring;
		const {
			describeCompanyAccountOpen,
			openCompanyAccount,
			setCompanyAccountState,
			readCompanyAccountFill,
			readCompanyAccountMachineFill,
		} = options.authority;
		this.#companyAccounts =
			describeCompanyAccountOpen && openCompanyAccount && setCompanyAccountState && readCompanyAccountFill
				? new CompanyAccountVault({
						authority: {
							describeCompanyAccountOpen: describeCompanyAccountOpen.bind(options.authority),
							openCompanyAccount: openCompanyAccount.bind(options.authority),
							setCompanyAccountState: setCompanyAccountState.bind(options.authority),
							readCompanyAccountFill: readCompanyAccountFill.bind(options.authority),
							...(readCompanyAccountMachineFill
								? { readCompanyAccountMachineFill: readCompanyAccountMachineFill.bind(options.authority) }
								: {}),
						},
						keys: options.keyring,
					})
				: undefined;
		const { describeSignedHook, openSignedHook, readEventHookFill } = options.authority;
		const { openStripeHook, describeHookCaptureKey, replaceHookCaptureKey, readHookCapture, storeHookCapture } =
			options.authority;
		this.#eventHooks =
			describeSignedHook && openSignedHook && readEventHookFill
				? new EventHookVault({
						authority: {
							describeSignedHook: describeSignedHook.bind(options.authority),
							openSignedHook: openSignedHook.bind(options.authority),
							readEventHookFill: readEventHookFill.bind(options.authority),
							openStripeHook: openStripeHook?.bind(options.authority),
							describeHookCaptureKey: describeHookCaptureKey?.bind(options.authority),
							replaceHookCaptureKey: replaceHookCaptureKey?.bind(options.authority),
							readHookCapture: readHookCapture?.bind(options.authority),
							storeHookCapture: storeHookCapture?.bind(options.authority),
						},
						keys: options.keyring,
					})
				: undefined;
		const { describeCodingValueCapture, prepareCodingValueCapture, readCodingValueCapture, storeCodingValueCapture } =
			options.authority;
		this.#codingValues =
			describeCodingValueCapture && prepareCodingValueCapture && readCodingValueCapture && storeCodingValueCapture
				? new CodingValueVault({
						authority: {
							describeCodingValueCapture: describeCodingValueCapture.bind(options.authority),
							prepareCodingValueCapture: prepareCodingValueCapture.bind(options.authority),
							readCodingValueCapture: readCodingValueCapture.bind(options.authority),
							storeCodingValueCapture: storeCodingValueCapture.bind(options.authority),
						},
						keys: options.keyring,
					})
				: undefined;
		for (const adapter of options.adapters) {
			if (
				!IDENTIFIER.test(adapter.connectorId) ||
				!IDENTIFIER.test(adapter.operationId) ||
				!Number.isSafeInteger(adapter.operationVersion) ||
				adapter.operationVersion < 1 ||
				!SHA.test(adapter.adapterSha256) ||
				new URL(adapter.destinationOrigin).origin !== adapter.destinationOrigin ||
				!adapter.destinationOrigin.startsWith("https://")
			)
				throw new Error("Cloud secret connector adapter is invalid");
			const key = adapterKey(adapter);
			if (this.#adapters.has(key)) throw new Error("Cloud secret connector adapter is duplicated");
			this.#adapters.set(key, adapter);
		}
	}

	async capture(
		request: CloudSecretCaptureRequest,
		signal: AbortSignal,
		accountLabel: string | null = null,
	): Promise<CloudSecretDescriptor> {
		try {
			return await this.#capture(request, signal, parseCloudSecretAccountLabel(accountLabel));
		} catch {
			throw new Error("Cloud secret capture was not confirmed");
		}
	}

	/** Lets the OAuth start route confirm a ticket and learn its connector
	 * before sending the member to the provider. Nothing is committed. */
	async describeCapture(
		request: Omit<CloudSecretCaptureRequest, "fields">,
		signal: AbortSignal,
	): Promise<CloudSecretCaptureSummary> {
		try {
			const description = await this.#describe(request, signal);
			return {
				ticketId: description.ticketId,
				companyId: description.companyId,
				connectorId: description.connectorId,
				ownerKind: description.ownerKind,
				expiresAt: description.expiresAt,
			};
		} catch {
			throw new Error("Cloud secret capture is unavailable");
		}
	}

	async #describe(
		request: Omit<CloudSecretCaptureRequest, "fields">,
		signal: AbortSignal,
	): Promise<CloudSecretCaptureDescription> {
		if (!UUID.test(request.ticketId) || !CAPABILITY.test(request.captureCapability)) {
			throw new Error("Cloud secret capture request is invalid");
		}
		const capabilitySha256 = createHash("sha256").update(request.captureCapability).digest("hex");
		const description = parseCaptureDescription(
			await this.#authority.describeCapture(request.ticketId, capabilitySha256, signal),
		);
		if (description.ticketId !== request.ticketId || Date.parse(description.expiresAt) <= Date.now()) {
			throw new Error("Cloud secret capture is unavailable");
		}
		return description;
	}

	async #capture(
		request: CloudSecretCaptureRequest,
		signal: AbortSignal,
		accountLabel: string | null,
	): Promise<CloudSecretDescriptor> {
		const description = await this.#describe(request, signal);
		// A coding session's environment secret (5j-3) is handed out only if it has the shape and length the
		// coding machine can mask, so a value that could never be handed out is not sealed either.
		if (description.connectorId === "environment") environmentValue(request.fields);
		// So is an MCP sign-in (5j-6b) only if the relay can send it on one header line.
		if (description.connectorId === "mcp") mcpSignInValue(request.fields);
		// And a Digital Post key only if it reads as one; the connection is labelled with its system id.
		const label = description.connectorId === "digital_post" ? digitalPostCaptureLabel(request.fields) : accountLabel;
		const capabilitySha256 = createHash("sha256").update(request.captureCapability).digest("hex");
		const envelope = this.#keys.seal(request.fields, description);
		try {
			const envelopeSha256 = createHash("sha256").update(envelope).digest("hex");
			return parseDescriptor(
				await this.#authority.completeCapture(
					request.ticketId,
					capabilitySha256,
					envelope,
					envelopeSha256,
					label,
					signal,
				),
				description,
			);
		} finally {
			envelope.fill(0);
		}
	}

	async googleMailboxTicket(
		request: Omit<CloudSecretCaptureRequest, "fields">,
		signal: AbortSignal,
	): Promise<GoogleMailboxTicket | null> {
		const describe = this.#authority.describeGoogleMailboxTicket;
		if (!describe || !UUID.test(request.ticketId) || !CAPABILITY.test(request.captureCapability)) return null;
		const capabilitySha256 = createHash("sha256").update(request.captureCapability).digest("hex");
		return parseGoogleMailboxTicket(await describe.call(this.#authority, request.ticketId, capabilitySha256, signal));
	}

	async captureGoogleMailbox(
		request: CloudSecretCaptureRequest,
		address: string,
		signal: AbortSignal,
	): Promise<GoogleMailboxConnection> {
		const complete = this.#authority.completeGoogleMailboxCapture;
		if (!complete) throw new Error("Google mailboxes are unavailable");
		const description = await this.#describe(request, signal);
		if (description.connectorId !== "gmail" || description.ownerKind !== "company")
			throw new Error("Cloud secret capture is unavailable");
		const capabilitySha256 = createHash("sha256").update(request.captureCapability).digest("hex");
		const envelope = this.#keys.seal(request.fields, description);
		try {
			const envelopeSha256 = createHash("sha256").update(envelope).digest("hex");
			return parseGoogleMailboxConnection(
				await complete.call(
					this.#authority,
					request.ticketId,
					capabilitySha256,
					envelope,
					envelopeSha256,
					address,
					signal,
				),
			);
		} finally {
			envelope.fill(0);
		}
	}

	/** One company_account tool call of an agent's run (A1): an account's facts or the database's refusal, never a value. */
	companyAccount(request: CompanyAccountRequest, signal: AbortSignal): Promise<CompanyAccountAnswer> {
		if (!this.#companyAccounts) return Promise.reject(new Error("Company accounts unavailable"));
		return this.#companyAccounts.handle(request, signal);
	}

	/** One vault_fill of the Company Computer's browser (A1-3): the value sealed to that computer's boot key. */
	companyAccountFill(
		request: CompanyAccountFillRequest,
		signal: AbortSignal,
	): Promise<CompanyAccountFillAnswer | CompanyAccountRefusal> {
		if (!this.#companyAccounts) return Promise.reject(new Error("Company accounts unavailable"));
		return this.#companyAccounts.fill(request, signal);
	}

	companyAccountMachineFill(
		request: CompanyAccountMachineFillRequest,
		signal: AbortSignal,
	): Promise<CompanyAccountFillAnswer | CompanyAccountRefusal> {
		if (!this.#companyAccounts) return Promise.reject(new Error("Company accounts unavailable"));
		return this.#companyAccounts.machineFill(request, signal);
	}

	/** One signed manage_hook create of an agent's run (E3b-2): the hook's receipt or the database's refusal; the
	 * secret never leaves. */
	eventHook(request: EventHookRequest, signal: AbortSignal): Promise<EventHookAnswer> {
		if (!this.#eventHooks) return Promise.reject(new Error("Event hooks unavailable"));
		return this.#eventHooks.handle(request, signal);
	}

	/** One vault_fill of a hook's secret into the Company Computer's browser (E3b-3): the secret sealed to that
	 * computer's boot key. */
	eventHookFill(request: EventHookFillRequest, signal: AbortSignal): Promise<EventHookFillAnswer | EventHookRefusal> {
		if (!this.#eventHooks) return Promise.reject(new Error("Event hooks unavailable"));
		return this.#eventHooks.fill(request, signal);
	}

	/** One vault_capture of a Stripe hook's signing secret off the Company Computer's page (E3c-2): the version the
	 * vault holds after it; the secret never leaves. */
	eventHookCapture(
		request: EventHookCaptureRequest,
		signal: AbortSignal,
	): Promise<EventHookCaptureAnswer | EventHookRefusal> {
		if (!this.#eventHooks) return Promise.reject(new Error("Event hooks unavailable"));
		return this.#eventHooks.capture(request, signal);
	}

	/** A vault_capture of a coding value, before the office reads the page (20260930695000): the value's capture key
	 * made, made again or kept. */
	codingValuePrepare(
		call: CodingValueCaptureCall,
		signal: AbortSignal,
	): Promise<CodingValuePrepareAnswer | CodingValueRefusal> {
		if (!this.#codingValues) return Promise.reject(new Error("Coding values unavailable"));
		return this.#codingValues.prepare(call, signal);
	}

	/** The same vault_capture after it, with the office's box: the version the vault holds, granted to the call's
	 * repository; the value never leaves. */
	codingValueCapture(
		request: CodingValueCaptureRequest,
		signal: AbortSignal,
	): Promise<CodingValueCaptureAnswer | CodingValueRefusal> {
		if (!this.#codingValues) return Promise.reject(new Error("Coding values unavailable"));
		return this.#codingValues.capture(request, signal);
	}

	async execute(request: CloudSecretOperationRequest, signal: AbortSignal): Promise<CloudToolContent> {
		try {
			return await this.#execute(request, signal);
		} catch {
			throw new Error("Cloud secret operation outcome unconfirmed");
		}
	}

	/** A member capability is bound by the kernel to one card and exact edits.
	 * Claim commits before touching Gmail; a duplicate or an interrupted process
	 * can only read its receipt, never issue a second provider mutation. */
	async executeEmailDraft(actionId: string, capability: string, signal: AbortSignal): Promise<JsonValue> {
		if (
			!UUID.test(actionId) ||
			!CAPABILITY.test(capability) ||
			!this.#authority.claimEmailDraftAction ||
			!this.#authority.finishEmailDraftAction
		)
			throw new Error("Email draft action unavailable");
		const hash = createHash("sha256").update(capability).digest("hex");
		const claim = plainRecord(
			await this.#authority.claimEmailDraftAction(actionId, hash, signal),
			"Email draft claim",
		);
		if (claim.execute === false) return claim.state as JsonValue;
		if (claim.execute !== true || !["save", "send", "discard"].includes(String(claim.action)))
			throw new Error("Email draft claim invalid");
		let result: JsonValue = { status: "unconfirmed" };
		try {
			if (claim.action === "discard" && claim.draftId === null) result = { deleted: true };
			else {
				const operationId =
					claim.action === "save"
						? claim.draftId
							? "update_draft"
							: "create_draft"
						: claim.action === "send"
							? claim.draftId
								? "send_draft"
								: "send_message"
							: "delete_draft";
				const adapters = [...this.#adapters.values()].filter(
					(adapter) => adapter.connectorId === "gmail" && adapter.operationId === operationId,
				);
				if (adapters.length !== 1) throw new Error("Gmail draft adapter unavailable");
				const adapter = adapters[0];
				const identity: CloudSecretEnvelopeIdentity = {
					companyId: brokerUuid(claim.companyId, "Email company"),
					environmentId: brokerUuid(claim.environmentId, "Email environment"),
					secretId: brokerUuid(claim.secretId, "Email secret"),
					version: integer(claim.version, "Email secret version"),
					keyId: String(claim.keyId),
				};
				const envelope = Buffer.from(String(claim.encryptedEnvelopeBase64), "base64");
				try {
					if (createHash("sha256").update(envelope).digest("hex") !== claim.envelopeSha256)
						throw new Error("Email envelope invalid");
					result = await this.#keys.use(envelope, identity, async (credentials) => {
						const content = plainRecord(claim.content, "Email content");
						const argumentsValue: JsonValue =
							claim.action === "discard"
								? { draft_id: String(claim.draftId) }
								: {
										...(content as Record<string, JsonValue>),
										...(claim.draftId ? { draft_id: String(claim.draftId) } : {}),
										...(claim.replyTo ? { reply_to_message_id: String(claim.replyTo) } : {}),
									};
						const output = await adapter.execute({
							arguments: argumentsValue,
							credentials,
							credentialName: "refresh_token",
							destinationOrigin: adapter.destinationOrigin,
							idempotencyKey: actionId,
							signal,
						});
						if (containsSensitiveOutput(output, sensitiveFingerprints(credentials)))
							return { status: "unconfirmed" };
						const response = plainRecord(output, "Gmail result");
						if (response.status === "completed") return response.result as JsonValue;
						// Only a definitive rejection is retryable with a NEW member action.
						// Provider/server failures, malformed success and transport errors may have sent.
						if (
							response.status === "failed" &&
							["authorization_required", "forbidden", "invalid_request", "not_found", "rate_limited"].includes(
								String(response.reason),
							)
						)
							return {
								status: "failed",
								error:
									response.reason === "authorization_required" || response.reason === "forbidden"
										? "Reconnect Gmail to allow this email action."
										: "Gmail refused this email action. Review the draft and try again.",
							};
						return { status: "unconfirmed" };
					});
				} finally {
					envelope.fill(0);
				}
			}
		} catch {
			result = { status: "unconfirmed" };
		}
		// Completion has its own deadline: aborting a browser/provider call must
		// not skip persistence of a success or ambiguous result.
		return (await this.#authority.finishEmailDraftAction(
			actionId,
			hash,
			result,
			AbortSignal.timeout(5000),
		)) as JsonValue;
	}

	async #execute(request: CloudSecretOperationRequest, signal: AbortSignal): Promise<CloudToolContent> {
		if (
			!UUID.test(request.receiptId) ||
			!UUID.test(request.grantId) ||
			!SHA.test(request.inputSha256) ||
			!IDENTIFIER.test(request.connectorId) ||
			!IDENTIFIER.test(request.operationId) ||
			!Number.isSafeInteger(request.operationVersion) ||
			request.operationVersion < 1 ||
			!SHA.test(request.adapterSha256) ||
			!OPERATION_KEY.test(request.idempotencyKey) ||
			cloudToolJsonText(request.arguments).length > 64 * 1024
		)
			throw new Error("Cloud secret operation request is invalid");
		const authorization = parseAuthorization(await this.#authority.authorizeOperation(request, signal), request);
		const envelope = Buffer.from(authorization.encryptedEnvelopeBase64, "base64");
		if (createHash("sha256").update(envelope).digest("hex") !== authorization.envelopeSha256) {
			envelope.fill(0);
			throw new Error("Cloud secret envelope digest differs");
		}
		const adapter = this.#adapters.get(adapterKey(request));
		if (!adapter) {
			envelope.fill(0);
			throw new Error("Cloud secret connector adapter is unavailable");
		}
		try {
			return await this.#keys.use(envelope, authorization, async (fields) => {
				if (!Object.hasOwn(fields, authorization.credentialName)) {
					throw new Error("Cloud secret credential field is unavailable");
				}
				const result = await adapter.execute({
					arguments: structuredClone(request.arguments),
					credentials: fields,
					credentialName: authorization.credentialName,
					destinationOrigin: authorization.destinationOrigin,
					idempotencyKey: request.idempotencyKey,
					signal,
				});
				cloudToolJsonText(result, 32 * 1024);
				if (containsSensitiveOutput(result, sensitiveFingerprints(fields))) return structuredClone(WITHHELD_RESULT);
				return { kind: "json", value: structuredClone(result) };
			});
		} finally {
			envelope.fill(0);
		}
	}

	/**
	 * The coding executor's repository token (bundle v88): the company's GitHub
	 * connection, released only for a session the kernel confirms the executor
	 * holds right now. The token goes back to the executor's Git broker and
	 * nowhere else; every failure is the same opaque refusal.
	 */
	async repositoryCredential(
		request: CodingRepositoryCredentialRequest,
		signal: AbortSignal,
	): Promise<CodingRepositoryCredential> {
		try {
			return await this.#repositoryCredential(request, signal);
		} catch {
			throw new Error("Coding repository credential is unavailable");
		}
	}

	async #repositoryCredential(
		value: CodingRepositoryCredentialRequest,
		signal: AbortSignal,
	): Promise<CodingRepositoryCredential> {
		const request = parseCodingRepositoryCredentialRequest(value);
		const authorization = parseRepositoryAuthorization(
			await this.#authority.authorizeRepositoryCredential(request, signal),
			request,
		);
		const envelope = Buffer.from(authorization.encryptedEnvelopeBase64, "base64");
		try {
			if (createHash("sha256").update(envelope).digest("hex") !== authorization.envelopeSha256)
				throw new Error("Cloud secret envelope digest differs");
			return await this.#keys.use(envelope, authorization, async (fields) => {
				const token = Object.hasOwn(fields, authorization.credentialName)
					? fields[authorization.credentialName]
					: undefined;
				if (typeof token !== "string" || !REPOSITORY_TOKEN.test(token))
					throw new Error("Cloud secret credential field is unavailable");
				signal.throwIfAborted();
				return { schema: "qorpera.coding-repository-credential/v1", token };
			});
		} finally {
			envelope.fill(0);
		}
	}

	/**
	 * A coding session's environment (5j-3): the member's and the company's
	 * environment secrets, released only for a session the kernel confirms the
	 * executor holds right now. The values go back to the executor and nowhere
	 * else; one bad secret refuses the whole answer, and every failure is the
	 * same opaque refusal.
	 */
	async codingEnvironment(request: CodingEnvironmentRequest, signal: AbortSignal): Promise<CodingEnvironment> {
		try {
			return await this.#codingEnvironment(request, signal);
		} catch {
			throw new Error("Coding environment is unavailable");
		}
	}

	async #codingEnvironment(value: CodingEnvironmentRequest, signal: AbortSignal): Promise<CodingEnvironment> {
		if (!this.#authority.authorizeCodingEnvironment) throw new Error("Coding environment is unavailable");
		const request = parseCodingEnvironmentRequest(value);
		const authorization = parseCodingEnvironmentAuthorization(
			await this.#authority.authorizeCodingEnvironment(request, signal),
			request,
		);
		// One envelope at a time, so at most one decoded envelope is in memory before it is zeroed.
		const open = async (secret: CodingEnvironmentSecret): Promise<string> => {
			const envelope = Buffer.from(secret.encryptedEnvelopeBase64, "base64");
			try {
				if (createHash("sha256").update(envelope).digest("hex") !== secret.envelopeSha256)
					throw new Error("Cloud secret envelope digest differs");
				const identity = {
					companyId: authorization.companyId,
					environmentId: authorization.environmentId,
					secretId: secret.secretId,
					version: secret.version,
					keyId: secret.keyId,
				};
				return await this.#keys.use(envelope, identity, async (fields) => environmentValue(fields));
			} finally {
				envelope.fill(0);
			}
		};
		const environment: Record<string, string> = {};
		for (const secret of authorization.secrets) environment[secret.name] = await open(secret);
		// The older values (5j-4), each once and none the environment already holds.
		const mask = new Set<string>();
		for (const secret of authorization.maskSecrets) mask.add(await open(secret));
		for (const value of Object.values(environment)) mask.delete(value);
		signal.throwIfAborted();
		return { schema: "qorpera.coding-environment/v1", environment, mask: [...mask] };
	}

	async appSecrets(request: AppSecretsRequest, signal: AbortSignal): Promise<AppSecrets> {
		try {
			return await this.#appSecrets(request, signal);
		} catch {
			throw new Error("App secrets are unavailable");
		}
	}

	async #appSecrets(value: AppSecretsRequest, signal: AbortSignal): Promise<AppSecrets> {
		if (!this.#authority.authorizeAppSecrets) throw new Error("App secrets are unavailable");
		const request = parseAppSecretsRequest(value);
		const authorization = parseAppSecretsAuthorization(
			await this.#authority.authorizeAppSecrets(request, signal),
			request,
		);
		const secrets: Record<string, string> = {};
		for (const secret of authorization.secrets) {
			const envelope = Buffer.from(secret.encryptedEnvelopeBase64, "base64");
			try {
				if (createHash("sha256").update(envelope).digest("hex") !== secret.envelopeSha256)
					throw new Error("Cloud secret envelope digest differs");
				const identity = {
					companyId: authorization.companyId,
					environmentId: authorization.environmentId,
					secretId: secret.secretId,
					version: secret.version,
					keyId: secret.keyId,
				};
				secrets[secret.name] = await this.#keys.use(envelope, identity, async (fields) => environmentValue(fields));
			} finally {
				envelope.fill(0);
			}
		}
		signal.throwIfAborted();
		return {
			schema: "qorpera.app-secrets/v1",
			siteId: authorization.siteId,
			slug: authorization.slug,
			scope: authorization.scope,
			targetEnv: authorization.targetEnv,
			secrets,
		};
	}

	/**
	 * A coding session's MCP sign-in for one server (5j-6b), for the broker's relay: the header the
	 * session's request is sent upstream with, released only for a session the kernel confirms the
	 * executor holds right now. `companyId` is the shared vault's company the request came for. The
	 * header stays in the broker process; no sign-in for the origin and every failure are the same
	 * opaque refusal.
	 */
	async codingMcpSignIn(
		request: CodingMcpSignInRequest,
		signal: AbortSignal,
		companyId?: string,
	): Promise<CodingRelaySignIn> {
		try {
			return await this.#codingMcpSignIn(request, signal, companyId);
		} catch {
			throw new Error("Coding MCP sign-in is unavailable");
		}
	}

	async #codingMcpSignIn(
		value: CodingMcpSignInRequest,
		signal: AbortSignal,
		companyId: string | undefined,
	): Promise<CodingRelaySignIn> {
		if (!this.#authority.authorizeCodingMcpSignIn) throw new Error("Coding MCP sign-in is unavailable");
		const request = parseCodingMcpSignInRequest(value);
		const { signIn } = parseCodingMcpSignInAuthorization(
			await this.#authority.authorizeCodingMcpSignIn(request, signal),
			request,
			companyId,
		);
		if (!signIn) throw new Error("Coding MCP sign-in is unavailable");
		const envelope = Buffer.from(signIn.encryptedEnvelopeBase64, "base64");
		try {
			if (createHash("sha256").update(envelope).digest("hex") !== signIn.envelopeSha256)
				throw new Error("Cloud secret envelope digest differs");
			return await this.#keys.use(envelope, signIn, async (fields) => {
				const headerValue = `${signIn.headerPrefix}${mcpSignInValue(fields)}`;
				signal.throwIfAborted();
				return { origin: request.origin, path: "", headerName: signIn.headerName, headerValue };
			});
		} finally {
			envelope.fill(0);
		}
	}

	/**
	 * A running coding session's fetch of its own repository (5j-6b), for the broker's relay: the
	 * company's GitHub connection as the header GitHub's smart HTTP takes, released only for a session
	 * the kernel confirms the executor holds right now and only for the session's repository.
	 * `companyId` as above. The token stays in the broker process; every failure is the same opaque
	 * refusal.
	 */
	async codingRepositoryFetch(
		request: CodingRepositoryFetchRequest,
		signal: AbortSignal,
		companyId?: string,
	): Promise<CodingRelaySignIn> {
		try {
			return await this.#codingRepositoryFetch(request, signal, companyId);
		} catch {
			throw new Error("Coding repository fetch is unavailable");
		}
	}

	async #codingRepositoryFetch(
		value: CodingRepositoryFetchRequest,
		signal: AbortSignal,
		companyId: string | undefined,
	): Promise<CodingRelaySignIn> {
		if (!this.#authority.authorizeCodingRepositoryFetch) throw new Error("Coding repository fetch is unavailable");
		const request = parseCodingRepositoryFetchRequest(value);
		const authorization = parseCodingRepositoryFetchAuthorization(
			await this.#authority.authorizeCodingRepositoryFetch(request, signal),
			request,
			companyId,
		);
		const envelope = Buffer.from(authorization.encryptedEnvelopeBase64, "base64");
		try {
			if (createHash("sha256").update(envelope).digest("hex") !== authorization.envelopeSha256)
				throw new Error("Cloud secret envelope digest differs");
			return await this.#keys.use(envelope, authorization, async (fields) => {
				const token = Object.hasOwn(fields, "access_token") ? fields.access_token : undefined;
				if (typeof token !== "string" || !REPOSITORY_TOKEN.test(token))
					throw new Error("Cloud secret credential field is unavailable");
				signal.throwIfAborted();
				// The session's repository as the kernel names it, never the request's spelling.
				const { owner, name } = authorization.repository;
				return {
					origin: "https://github.com",
					path: `/${owner}/${name}.git`,
					headerName: "authorization",
					headerValue: `Basic ${Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")}`,
				};
			});
		} finally {
			envelope.fill(0);
		}
	}
}

/** Least-privilege broker authority. The database login is the NOINHERIT
 * `qorpera_secret_broker` role and can execute only the custody RPCs (capture
 * description and completion, operation, repository credential, coding
 * environment, MCP sign-in and repository fetch authorization, handing a live
 * run its model login and saving or
 * giving back one renewal); it has no table privileges and never holds a
 * Supabase service key. */
export class PostgresCloudSecretBrokerAuthority
	implements
		CloudSecretBrokerAuthority,
		ModelLoginAuthority,
		ModelLoginSignInAuthority,
		ModelLoginUsageAuthority,
		ClaudeLoginRunAuthority,
		GeminiKeyVaultAuthority,
		ConnectorTokenRevocationAuthority,
		EventVerificationAuthority,
		GitHubAutosyncAuthority,
		CompanyAccountAuthority,
		EventHookAuthority,
		CodingValueAuthority,
		BankSyncAuthority,
		DigitalPostSyncAuthority,
		GmailMailboxAuthority
{
	readonly #database: CloudSecretPostgresClient;
	readonly #brokerAuthorityId: string;
	readonly #brokerCapabilitySha256: string;

	constructor(options: {
		database: CloudSecretPostgresClient;
		brokerAuthorityId: string;
		brokerCapability: string;
	}) {
		this.#database = options.database;
		this.#brokerAuthorityId = brokerUuid(options.brokerAuthorityId, "Cloud secret broker authority");
		if (!CAPABILITY.test(options.brokerCapability)) throw new Error("Cloud secret broker capability is invalid");
		this.#brokerCapabilitySha256 = createHash("sha256").update(options.brokerCapability).digest("hex");
	}

	claimEmailDraftAction(actionId: string, capabilitySha256: string, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_claim_email_draft_action($1::uuid,$2::text,$3::uuid,$4::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, actionId, capabilitySha256],
			signal,
		);
	}

	finishEmailDraftAction(
		actionId: string,
		capabilitySha256: string,
		result: JsonValue,
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_finish_email_draft_action($1::uuid,$2::text,$3::uuid,$4::text,$5::jsonb) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, actionId, capabilitySha256, JSON.stringify(result)],
			signal,
		);
	}

	describeCapture(ticketId: string, captureCapabilitySha256: string, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_describe_cloud_secret_capture($1::uuid,$2::text,$3::uuid,$4::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, ticketId, captureCapabilitySha256],
			signal,
		);
	}

	completeCapture(
		ticketId: string,
		captureCapabilitySha256: string,
		encryptedEnvelope: Uint8Array,
		envelopeSha256: string,
		accountLabel: string | null,
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_complete_cloud_secret_capture($1::uuid,$2::text,$3::uuid,$4::text,$5::text,$6::text,$7::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				ticketId,
				captureCapabilitySha256,
				Buffer.from(encryptedEnvelope).toString("base64"),
				envelopeSha256,
				accountLabel,
			],
			signal,
		);
	}

	describeCompanyAccountOpen(call: CompanyAccountCall, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_describe_company_account_open($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::text,$6::text) as result",
			this.#companyAccountCall(call),
			signal,
		);
	}

	async openCompanyAccount(
		call: CompanyAccountCall,
		opening: CompanyAccountOpening,
		signal: AbortSignal,
	): Promise<unknown> {
		const envelope = Buffer.from(opening.encryptedEnvelope);
		try {
			return await this.#rpc(
				"select public.qorpera_open_company_account($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::text,$6::text,$7::uuid,$8::uuid,$9::uuid,$10::text,$11::text[],$12::text,$13::text,$14::uuid,$15::text,$16::bytea,$17::text) as result",
				[
					...this.#companyAccountCall(call),
					opening.secretId,
					opening.companyId,
					opening.environmentId,
					opening.site,
					[...opening.signInHosts],
					opening.login,
					opening.purpose,
					opening.todoId,
					opening.keyId,
					envelope,
					opening.envelopeSha256,
				],
				signal,
			);
		} finally {
			// A query still queued for a connection after the deadline is sent with zeros; the database's
			// digest check refuses it (42501) before anything is written.
			envelope.fill(0);
		}
	}

	describeSignedHook(binding: CloudNativeToolBinding, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_folder_describe_signed_hook($1::uuid,$2::text,$3::jsonb) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, JSON.stringify(binding)],
			signal,
		);
	}

	async openSignedHook(
		binding: CloudNativeToolBinding,
		request: EventHookCreate,
		opening: EventHookOpening,
		signal: AbortSignal,
	): Promise<unknown> {
		const envelope = Buffer.from(opening.encryptedEnvelope);
		try {
			return await this.#rpc(
				"select public.qorpera_folder_open_signed_hook($1::uuid,$2::text,$3::jsonb,$4::jsonb,$5::uuid,$6::uuid,$7::uuid,$8::text,$9::bytea,$10::text) as result",
				[
					this.#brokerAuthorityId,
					this.#brokerCapabilitySha256,
					JSON.stringify(binding),
					JSON.stringify(request),
					opening.secretId,
					opening.companyId,
					opening.environmentId,
					opening.keyId,
					envelope,
					opening.envelopeSha256,
				],
				signal,
			);
		} finally {
			// A query still queued for a connection after the deadline is sent with zeros; the database's
			// envelope check refuses it (42501) before anything is written.
			envelope.fill(0);
		}
	}

	readEventHookFill(request: EventHookFillRequest, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_fill_event_hook_secret($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::text,$6::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				JSON.stringify(request.binding),
				request.receiptId,
				request.envelope,
				createHash("sha256").update(request.idempotencyKey).digest("hex"),
			],
			signal,
		);
	}

	openStripeHook(
		binding: CloudNativeToolBinding,
		request: EventHookCreate,
		opening: EventHookStripeOpening,
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_folder_open_stripe_hook($1::uuid,$2::text,$3::jsonb,$4::jsonb,$5::uuid,$6::uuid,$7::uuid,$8::text,$9::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				JSON.stringify(binding),
				JSON.stringify(request),
				opening.secretId,
				opening.companyId,
				opening.environmentId,
				opening.keyId,
				opening.capturePublicKey,
			],
			signal,
		);
	}

	describeHookCaptureKey(binding: CloudNativeToolBinding, hookId: string, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_folder_describe_hook_capture_key($1::uuid,$2::text,$3::jsonb,$4::uuid) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, JSON.stringify(binding), hookId],
			signal,
		);
	}

	replaceHookCaptureKey(
		binding: CloudNativeToolBinding,
		hookId: string,
		keyId: string,
		publicKey: string,
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_folder_replace_hook_capture_key($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::text,$6::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, JSON.stringify(binding), hookId, keyId, publicKey],
			signal,
		);
	}

	readHookCapture(request: EventHookFillRequest, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_folder_read_hook_capture($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::text,$6::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				JSON.stringify(request.binding),
				request.receiptId,
				request.envelope,
				createHash("sha256").update(request.idempotencyKey).digest("hex"),
			],
			signal,
		);
	}

	async storeHookCapture(
		request: EventHookFillRequest,
		stored: EventHookCaptureVersion,
		signal: AbortSignal,
	): Promise<unknown> {
		const envelope = Buffer.from(stored.encryptedEnvelope);
		try {
			return await this.#rpc(
				"select public.qorpera_folder_store_hook_capture($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::text,$6::text,$7::uuid,$8::bigint,$9::uuid,$10::uuid,$11::text,$12::bytea,$13::text) as result",
				[
					this.#brokerAuthorityId,
					this.#brokerCapabilitySha256,
					JSON.stringify(request.binding),
					request.receiptId,
					request.envelope,
					createHash("sha256").update(request.idempotencyKey).digest("hex"),
					stored.secretId,
					stored.version,
					stored.companyId,
					stored.environmentId,
					stored.keyId,
					envelope,
					stored.envelopeSha256,
				],
				signal,
			);
		} finally {
			// As openSignedHook: a query sent late carries zeros, which the database's envelope check refuses.
			envelope.fill(0);
		}
	}

	/** A coding value call's arguments after the broker's own: the binding, receipt, envelope and idempotency digest. */
	#codingValueCall(call: CodingValueCaptureCall): unknown[] {
		return [
			this.#brokerAuthorityId,
			this.#brokerCapabilitySha256,
			JSON.stringify(call.binding),
			call.receiptId,
			call.envelope,
			createHash("sha256").update(call.idempotencyKey).digest("hex"),
		];
	}

	describeCodingValueCapture(call: CodingValueCaptureCall, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_folder_describe_coding_value_capture($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::text,$6::text) as result",
			this.#codingValueCall(call),
			signal,
		);
	}

	prepareCodingValueCapture(
		call: CodingValueCaptureCall,
		key: CodingValueCaptureKey,
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_folder_prepare_coding_value_capture($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::text,$6::text,$7::uuid,$8::text,$9::text) as result",
			[...this.#codingValueCall(call), key.secretId, key.keyId, key.publicKey],
			signal,
		);
	}

	readCodingValueCapture(call: CodingValueCaptureCall, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_folder_read_coding_value_capture($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::text,$6::text) as result",
			this.#codingValueCall(call),
			signal,
		);
	}

	async storeCodingValueCapture(
		call: CodingValueCaptureCall,
		stored: CodingValueCaptureVersion,
		signal: AbortSignal,
	): Promise<unknown> {
		const envelope = Buffer.from(stored.encryptedEnvelope);
		try {
			return await this.#rpc(
				"select public.qorpera_folder_store_coding_value_capture($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::text,$6::text,$7::uuid,$8::bigint,$9::uuid,$10::uuid,$11::text,$12::bytea,$13::text) as result",
				[
					...this.#codingValueCall(call),
					stored.secretId,
					stored.version,
					stored.companyId,
					stored.environmentId,
					stored.keyId,
					envelope,
					stored.envelopeSha256,
				],
				signal,
			);
		} finally {
			// As openSignedHook: a query sent late carries zeros, which the database's envelope check refuses.
			envelope.fill(0);
		}
	}

	setCompanyAccountState(
		call: CompanyAccountCall,
		accountId: string,
		status: CompanyAccountState,
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_set_company_account_state($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::text,$6::text,$7::uuid,$8::text) as result",
			[...this.#companyAccountCall(call), accountId, status],
			signal,
		);
	}

	readCompanyAccountFill(request: CompanyAccountFillRequest, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_fill_company_account($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::text,$6::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				JSON.stringify(request.binding),
				request.receiptId,
				request.envelope,
				createHash("sha256").update(request.idempotencyKey).digest("hex"),
			],
			signal,
		);
	}

	readCompanyAccountMachineFill(request: CompanyAccountMachineFillRequest, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_fill_company_account_on_machine($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::text,$6::text,$7::text,$8::uuid,$9::uuid,$10::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				JSON.stringify(request.binding),
				request.receiptId,
				request.envelope,
				createHash("sha256").update(request.idempotencyKey).digest("hex"),
				request.executorOwner,
				request.placementId,
				request.bootId,
				request.fillPublicKey,
			],
			signal,
		);
	}

	/** The broker and the tool call, as every company account function takes them first. */
	#companyAccountCall(call: CompanyAccountCall): unknown[] {
		return [
			this.#brokerAuthorityId,
			this.#brokerCapabilitySha256,
			JSON.stringify(call.binding),
			call.receiptId,
			call.inputSha256,
			createHash("sha256").update(call.idempotencyKey).digest("hex"),
		];
	}

	authorizeOperation(request: CloudSecretOperationRequest, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_authorize_cloud_secret_operation($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::text,$6::text,$7::uuid,$8::text,$9::text,$10::bigint,$11::text,$12::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				JSON.stringify(request.binding),
				request.receiptId,
				request.inputSha256,
				createHash("sha256").update(request.idempotencyKey).digest("hex"),
				request.grantId,
				request.connectorId,
				request.operationId,
				request.operationVersion,
				request.adapterSha256,
				request.destinationOrigin,
			],
			signal,
		);
	}

	authorizeRepositoryCredential(request: CodingRepositoryCredentialRequest, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_authorize_coding_repository_credential($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::jsonb) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				request.workerId,
				request.leaseToken,
				request.executorOwner,
				JSON.stringify(request.repository),
			],
			signal,
		);
	}

	authorizeCodingEnvironment(request: CodingEnvironmentRequest, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_authorize_coding_environment($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				request.workerId,
				request.leaseToken,
				request.executorOwner,
			],
			signal,
		);
	}

	authorizeAppSecrets(request: AppSecretsRequest, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_authorize_app_secrets($1::uuid,$2::text,$3::uuid,$4::text,$5::text,$6::text,$7::text,$8::uuid) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				request.siteId,
				request.scope,
				request.targetEnv,
				request.executorOwner,
				request.machineIdSha256,
				request.deploymentId ?? null,
			],
			signal,
		);
	}

	authorizeCodingMcpSignIn(request: CodingMcpSignInRequest, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_authorize_coding_mcp_sign_in($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				request.workerId,
				request.leaseToken,
				request.executorOwner,
				request.origin,
			],
			signal,
		);
	}

	authorizeCodingRepositoryFetch(request: CodingRepositoryFetchRequest, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_authorize_coding_repository_fetch($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				request.workerId,
				request.leaseToken,
				request.executorOwner,
			],
			signal,
		);
	}

	issueModelLogin(
		binding: ModelLoginRunBinding,
		knownVersion: number | null,
		allowRenewal: boolean,
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_issue_model_login($1::uuid,$2::text,$3::jsonb,$4::bigint,$5::boolean) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, JSON.stringify(binding), knownVersion, allowRenewal],
			signal,
		);
	}

	commitModelLoginRenewal(
		renewal: Parameters<ModelLoginAuthority["commitModelLoginRenewal"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_commit_model_login_renewal($1::uuid,$2::text,$3::uuid,$4::uuid,$5::bigint,$6::text,$7::text,$8::text,$9::timestamptz,$10::timestamptz) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				renewal.loginId,
				renewal.token,
				renewal.baseVersion,
				renewal.keyId,
				Buffer.from(renewal.encryptedEnvelope).toString("base64"),
				renewal.envelopeSha256,
				renewal.accessIssuedAt,
				renewal.accessExpiresAt,
			],
			signal,
		);
	}

	releaseModelLoginRenewal(
		release: Parameters<ModelLoginAuthority["releaseModelLoginRenewal"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_release_model_login_renewal($1::uuid,$2::text,$3::uuid,$4::uuid,$5::bigint,$6::boolean,$7::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				release.loginId,
				release.token,
				release.baseVersion,
				release.permanent,
				release.reason,
			],
			signal,
		);
	}

	/** Company delete D6: this authority's queued connector tokens (20260928269500). */
	claimConnectorTokenRevocations(limit: number, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_claim_connector_token_revocations($1::uuid,$2::text,$3::integer) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, limit],
			signal,
		);
	}

	/** The company's bank sync, when it is due (20260930523000). */
	claimBankSync(signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_claim_bank_sync($1::uuid,$2::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256],
			signal,
		);
	}

	recordBankTransactions(
		input: Parameters<BankSyncAuthority["recordBankTransactions"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_record_bank_transactions($1::uuid,$2::text,$3::uuid,$4::bigint,$5::uuid,$6::jsonb,$7::jsonb) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.secretId,
				input.version,
				input.lease,
				JSON.stringify(input.accountKeys),
				JSON.stringify(input.transactions),
			],
			signal,
		);
	}

	/** The company's days by kind for the leased sync's range (20260930769000). */
	recordBankDays(input: Parameters<BankSyncAuthority["recordBankDays"]>[0], signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_record_bank_days($1::uuid,$2::text,$3::uuid,$4::bigint,$5::uuid,$6::jsonb,$7::date,$8::date,$9::jsonb) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.secretId,
				input.version,
				input.lease,
				JSON.stringify(input.accountKeys),
				input.from,
				input.to,
				JSON.stringify(input.days),
			],
			signal,
		);
	}

	finishBankSync(input: Parameters<BankSyncAuthority["finishBankSync"]>[0], signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_finish_bank_sync($1::uuid,$2::text,$3::uuid,$4::bigint,$5::uuid,$6::text,$7::jsonb,$8::timestamptz,$9::text,$10::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.secretId,
				input.version,
				input.lease,
				input.outcome,
				input.summary === null ? null : JSON.stringify(input.summary),
				input.consentUntil,
				input.fetch,
				input.error,
			],
			signal,
		);
	}

	/** The company's Digital Post sync, when it is due (20260930529000). */
	claimDigitalPostSync(signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_claim_digital_post_sync($1::uuid,$2::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256],
			signal,
		);
	}

	keepDigitalPostLetter(
		input: Parameters<DigitalPostSyncAuthority["keepDigitalPostLetter"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_keep_digital_post_letter($1::uuid,$2::text,$3::uuid,$4::bigint,$5::uuid,$6::uuid,$7::jsonb,$8::jsonb) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.secretId,
				input.version,
				input.lease,
				input.memoId,
				JSON.stringify(input.summary),
				JSON.stringify(input.files),
			],
			signal,
		);
	}

	heldDigitalPostLetters(
		input: Parameters<DigitalPostSyncAuthority["heldDigitalPostLetters"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_digital_post_held_among($1::uuid,$2::text,$3::uuid,$4::bigint,$5::uuid,$6::jsonb) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.secretId,
				input.version,
				input.lease,
				JSON.stringify(input.memoIds),
			],
			signal,
		);
	}

	stageDigitalPostChunk(
		input: Parameters<DigitalPostSyncAuthority["stageDigitalPostChunk"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_stage_digital_post_chunk($1::uuid,$2::text,$3::uuid,$4::bigint,$5::uuid,$6::uuid,$7::integer,$8::integer,$9::bytea) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.secretId,
				input.version,
				input.lease,
				input.letterId,
				input.fileIndex,
				input.chunkIndex,
				Buffer.from(input.content.buffer, input.content.byteOffset, input.content.byteLength),
			],
			signal,
		);
	}

	sealDigitalPostLetter(
		input: Parameters<DigitalPostSyncAuthority["sealDigitalPostLetter"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_seal_digital_post_letter($1::uuid,$2::text,$3::uuid,$4::bigint,$5::uuid,$6::uuid) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.secretId,
				input.version,
				input.lease,
				input.letterId,
			],
			signal,
		);
	}

	holdDigitalPostLetter(
		input: Parameters<DigitalPostSyncAuthority["holdDigitalPostLetter"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_hold_digital_post_letter($1::uuid,$2::text,$3::uuid,$4::bigint,$5::uuid,$6::uuid,$7::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.secretId,
				input.version,
				input.lease,
				input.memoId,
				input.reason,
			],
			signal,
		);
	}

	finishDigitalPostSync(
		input: Parameters<DigitalPostSyncAuthority["finishDigitalPostSync"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_finish_digital_post_sync($1::uuid,$2::text,$3::uuid,$4::bigint,$5::uuid,$6::text,$7::uuid,$8::jsonb,$9::integer,$10::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.secretId,
				input.version,
				input.lease,
				input.outcome,
				input.systemId,
				JSON.stringify(input.receipted),
				input.scanPage,
				input.error,
			],
			signal,
		);
	}

	describeGoogleMailboxTicket(
		ticketId: string,
		captureCapabilitySha256: string,
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_describe_google_mailbox_ticket($1::uuid,$2::text,$3::uuid,$4::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, ticketId, captureCapabilitySha256],
			signal,
		);
	}

	completeGoogleMailboxCapture(
		ticketId: string,
		captureCapabilitySha256: string,
		encryptedEnvelope: Uint8Array,
		envelopeSha256: string,
		address: string,
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_complete_google_mailbox_capture($1::uuid,$2::text,$3::uuid,$4::text,$5::text,$6::text,$7::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				ticketId,
				captureCapabilitySha256,
				Buffer.from(encryptedEnvelope).toString("base64"),
				envelopeSha256,
				address,
			],
			signal,
		);
	}

	claimGoogleMailbox(signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_claim_google_mailbox($1::uuid,$2::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256],
			signal,
		);
	}

	googleMailKnownAmong(
		input: Parameters<GmailMailboxAuthority["googleMailKnownAmong"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_google_mail_known_among($1::uuid,$2::text,$3::uuid,$4::uuid,$5::jsonb) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.mailboxId,
				input.lease,
				JSON.stringify(input.gmailIds),
			],
			signal,
		);
	}

	bringInGoogleMail(
		input: Parameters<GmailMailboxAuthority["bringInGoogleMail"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_bring_in_google_mail($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,$7::boolean,$8::timestamptz,$9::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.mailboxId,
				input.lease,
				input.gmailId,
				input.gmailThreadId,
				input.imported,
				input.receivedAt,
				input.message,
			],
			signal,
		);
	}

	finishGoogleMailboxPass(
		input: Parameters<GmailMailboxAuthority["finishGoogleMailboxPass"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_finish_google_mailbox_pass($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,$7::text,$8::integer,$9::boolean,$10::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.mailboxId,
				input.lease,
				input.outcome,
				input.historyId,
				input.pageToken,
				input.total,
				input.capped,
				input.error,
			],
			signal,
		);
	}

	claimGoogleMailSends(limit: number, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_claim_google_mail_sends($1::uuid,$2::text,$3::integer) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, limit],
			signal,
		);
	}

	recordGoogleMailDraft(
		input: Parameters<GmailMailboxAuthority["recordGoogleMailDraft"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_record_google_mail_draft($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.mailId,
				input.lease,
				input.draftId,
				input.draftMessageId,
			],
			signal,
		);
	}

	completeGoogleMailSend(
		input: Parameters<GmailMailboxAuthority["completeGoogleMailSend"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_complete_google_mail_send($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,$7::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.mailId,
				input.lease,
				input.gmailId,
				input.gmailThreadId,
				input.messageId,
			],
			signal,
		);
	}

	failGoogleMailSend(
		input: Parameters<GmailMailboxAuthority["failGoogleMailSend"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_fail_google_mail_send($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::boolean,$7::boolean) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.mailId,
				input.lease,
				input.error,
				input.retryable,
				input.refused,
			],
			signal,
		);
	}

	applyGoogleMailLabelChanges(
		input: Parameters<NonNullable<GmailMailboxAuthority["applyGoogleMailLabelChanges"]>>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_apply_google_mail_label_changes($1::uuid,$2::text,$3::uuid,$4::uuid,$5::jsonb) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.mailboxId,
				input.lease,
				JSON.stringify(input.changes),
			],
			signal,
		);
	}

	claimGoogleMailActions(limit: number, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_claim_google_mail_actions($1::uuid,$2::text,$3::integer) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, limit],
			signal,
		);
	}

	completeGoogleMailAction(
		input: Parameters<NonNullable<GmailMailboxAuthority["completeGoogleMailAction"]>>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_complete_google_mail_action($1::uuid,$2::text,$3::uuid,$4::uuid) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, input.actionId, input.lease],
			signal,
		);
	}

	failGoogleMailAction(
		input: Parameters<NonNullable<GmailMailboxAuthority["failGoogleMailAction"]>>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_fail_google_mail_action($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::boolean,$7::boolean) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				input.actionId,
				input.lease,
				input.error,
				input.retryable,
				input.refused,
			],
			signal,
		);
	}

	/** Signed hooks W1b: the company's deliveries waiting for a signature check (20260929998000). */
	claimEventVerifications(limit: number, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_claim_event_verifications($1::uuid,$2::text,$3::integer) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, limit],
			signal,
		);
	}

	finishEventVerification(
		answer: Parameters<EventVerificationAuthority["finishEventVerification"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_finish_event_verification($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,$7::text,$8::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				answer.deliveryId,
				answer.claim,
				answer.verdict,
				answer.key,
				answer.type,
				answer.reason,
			],
			signal,
		);
	}

	claimGitHubAutosyncJobs(limit: number, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_claim_github_autosync_jobs($1::uuid,$2::text,$3::integer) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, limit],
			signal,
		);
	}

	openGitHubAutosyncHook(
		opening: Parameters<GitHubAutosyncAuthority["openGitHubAutosyncHook"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_github_autosync_open_hook($1::uuid,$2::text,$3::uuid,$4::uuid,$5::uuid,$6::text,$7::bytea,$8::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				opening.syncId,
				opening.claim,
				opening.secretId,
				opening.keyId,
				Buffer.from(opening.encryptedEnvelope),
				opening.envelopeSha256,
			],
			signal,
		);
	}

	finishGitHubAutosyncJob(
		answer: Parameters<GitHubAutosyncAuthority["finishGitHubAutosyncJob"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_finish_github_autosync_job($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::bigint,$7::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				answer.syncId,
				answer.claim,
				answer.outcome,
				answer.githubHookId,
				answer.refusal,
			],
			signal,
		);
	}

	completeConnectorTokenRevocation(
		answer: Parameters<ConnectorTokenRevocationAuthority["completeConnectorTokenRevocation"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_complete_connector_token_revocation($1::uuid,$2::text,$3::uuid,$4::bigint,$5::text,$6::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				answer.secretId,
				answer.version,
				answer.outcome,
				answer.error,
			],
			signal,
		);
	}

	takeIdleModelLoginRenewal(signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_take_idle_model_login_renewal($1::uuid,$2::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256],
			signal,
		);
	}

	listModelLoginsWithoutAccount(signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_model_logins_without_account($1::uuid,$2::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256],
			signal,
		);
	}

	recordModelLoginAccount(
		account: Parameters<ModelLoginAuthority["recordModelLoginAccount"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_record_model_login_account($1::uuid,$2::text,$3::uuid,$4::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, account.loginId, account.accountIdentity],
			signal,
		);
	}

	switchOffReplacedNodeLogins(signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_switch_off_replaced_node_logins($1::uuid,$2::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256],
			signal,
		);
	}

	describeModelLoginSignIn(
		request: Parameters<ModelLoginSignInAuthority["describeModelLoginSignIn"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_describe_model_login_sign_in_v2($1::uuid,$2::text,$3::uuid,$4::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, request.loginId, request.capabilitySha256],
			signal,
		);
	}

	modelLoginBrokerCompany(signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_model_login_broker_company($1::uuid,$2::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256],
			signal,
		);
	}

	completeModelLoginSignIn(
		completion: Parameters<ModelLoginSignInAuthority["completeModelLoginSignIn"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_complete_model_login_sign_in($1::uuid,$2::text,$3::uuid,$4::text,$5::uuid,$6::text,$7::text,$8::text,$9::timestamptz,$10::timestamptz,$11::text,$12::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				completion.loginId,
				completion.capabilitySha256,
				completion.modelLoginId,
				completion.keyId,
				Buffer.from(completion.encryptedEnvelope).toString("base64"),
				completion.envelopeSha256,
				completion.accessIssuedAt,
				completion.accessExpiresAt,
				completion.providerAccountReference,
				completion.providerAccountEmail,
			],
			signal,
		);
	}

	/** An account sign-in's completion (20260930548000): the login sealed under its member's key, linked into every
	 * company of the member that the shared vault serves. */
	completeAccountModelLoginSignIn(
		completion: Parameters<ModelLoginSignInAuthority["completeModelLoginSignIn"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_complete_account_model_login_sign_in($1::uuid,$2::text,$3::uuid,$4::text,$5::uuid,$6::text,$7::text,$8::text,$9::timestamptz,$10::timestamptz,$11::text,$12::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				completion.loginId,
				completion.capabilitySha256,
				completion.modelLoginId,
				completion.keyId,
				Buffer.from(completion.encryptedEnvelope).toString("base64"),
				completion.envelopeSha256,
				completion.accessIssuedAt,
				completion.accessExpiresAt,
				completion.providerAccountReference,
				completion.providerAccountEmail,
			],
			signal,
		);
	}

	/** A Claude sign-in's completion (20260930564000): Claude Code's login files, sealed under the member's key, become
	 * the member's Claude login (coding sessions only; nothing else reads it). */
	completeClaudeLoginSignIn(
		completion: Parameters<NonNullable<ModelLoginSignInAuthority["completeClaudeLoginSignIn"]>>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_complete_claude_login_sign_in($1::uuid,$2::text,$3::uuid,$4::text,$5::uuid,$6::text,$7::text,$8::text,$9::text,$10::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				completion.loginId,
				completion.capabilitySha256,
				completion.claudeLoginId,
				completion.keyId,
				Buffer.from(completion.encryptedEnvelope).toString("base64"),
				completion.envelopeSha256,
				completion.providerAccountReference,
				completion.providerAccountEmail,
			],
			signal,
		);
	}

	/** A Claude Code worker's run (20260930771000): its member's sealed Claude login, when the database says this run
	 * may have it now (the open route's: the worker at work). */
	openClaudeLoginForRun(binding: ModelLoginRunBinding, signal: AbortSignal, knownVersion?: number): Promise<unknown> {
		return knownVersion === undefined
			? this.#rpc(
					"select public.qorpera_open_claude_login_for_run($1::uuid,$2::text,$3::jsonb) as result",
					[this.#brokerAuthorityId, this.#brokerCapabilitySha256, JSON.stringify(binding)],
					signal,
				)
			: this.#rpc(
					"select public.qorpera_open_claude_login_for_run($1::uuid,$2::text,$3::jsonb,$4::bigint) as result",
					[this.#brokerAuthorityId, this.#brokerCapabilitySha256, JSON.stringify(binding), knownVersion],
					signal,
				);
	}

	/** The same login re-opened for the vault's seal-back, which keeps the files the run did not send: every check of
	 * the open but the worker at work (a worker that reported or was cancelled still seals back while its lease holds). */
	openClaudeLoginForSealBack(binding: ModelLoginRunBinding, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_open_claude_login_for_seal_back($1::uuid,$2::text,$3::jsonb) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, JSON.stringify(binding)],
			signal,
		);
	}

	/** The files Claude Code changed in the run, sealed as the login's next version (a compare-and-swap). */
	sealClaudeLoginBack(
		seal: Parameters<ClaudeLoginRunAuthority["sealClaudeLoginBack"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_seal_claude_login_back($1::uuid,$2::text,$3::jsonb,$4::uuid,$5::bigint,$6::text,$7::text,$8::text,$9::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				JSON.stringify(seal.binding),
				seal.claudeLoginId,
				seal.baseVersion,
				seal.baseEnvelopeSha256,
				seal.keyId,
				Buffer.from(seal.encryptedEnvelope).toString("base64"),
				seal.envelopeSha256,
			],
			signal,
		);
	}

	describeGeminiKeyTicket(
		request: Parameters<GeminiKeyVaultAuthority["describeGeminiKeyTicket"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_describe_gemini_key_ticket($1::uuid,$2::text,$3::uuid,$4::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, request.ticketId, request.capabilitySha256],
			signal,
		);
	}

	completeGeminiKeySave(
		completion: Parameters<GeminiKeyVaultAuthority["completeGeminiKeySave"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_complete_gemini_key_save($1::uuid,$2::text,$3::uuid,$4::text,$5::text,$6::text,$7::text,$8::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				completion.ticketId,
				completion.capabilitySha256,
				completion.keyId,
				Buffer.from(completion.encryptedEnvelope).toString("base64"),
				completion.envelopeSha256,
				completion.keyHint,
			],
			signal,
		);
	}

	openGeminiKeyForRun(binding: ModelLoginRunBinding, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_open_gemini_key_for_run($1::uuid,$2::text,$3::jsonb) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, JSON.stringify(binding)],
			signal,
		);
	}

	describeGeminiKeyCheck(
		request: Parameters<NonNullable<GeminiKeyVaultAuthority["describeGeminiKeyCheck"]>>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_describe_gemini_key_check($1::uuid,$2::text,$3::uuid,$4::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, request.ticketId, request.capabilitySha256],
			signal,
		);
	}

	completeGeminiKeyCheck(
		completion: Parameters<NonNullable<GeminiKeyVaultAuthority["completeGeminiKeyCheck"]>>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_complete_gemini_key_check($1::uuid,$2::text,$3::uuid,$4::text,$5::text,$6::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				completion.ticketId,
				completion.capabilitySha256,
				completion.status,
				completion.errorCode,
			],
			signal,
		);
	}

	/** Sign in with ChatGPT (20260928329830): a plan sign-in's completion, with OpenAI's earliest renewal. */
	completeChatGptPlanSignIn(
		completion: Parameters<ModelLoginSignInAuthority["completeChatGptPlanSignIn"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_complete_chatgpt_plan_sign_in($1::uuid,$2::text,$3::uuid,$4::text,$5::uuid,$6::text,$7::text,$8::text,$9::timestamptz,$10::timestamptz,$11::text,$12::text,$13::timestamptz) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				completion.loginId,
				completion.capabilitySha256,
				completion.modelLoginId,
				completion.keyId,
				Buffer.from(completion.encryptedEnvelope).toString("base64"),
				completion.envelopeSha256,
				completion.accessIssuedAt,
				completion.accessExpiresAt,
				completion.providerAccountReference,
				completion.providerAccountEmail,
				completion.renewNotBefore,
			],
			signal,
		);
	}

	commitChatGptPlanRenewal(
		renewal: Parameters<ModelLoginAuthority["commitChatGptPlanRenewal"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_commit_chatgpt_plan_renewal($1::uuid,$2::text,$3::uuid,$4::uuid,$5::bigint,$6::text,$7::text,$8::text,$9::timestamptz,$10::timestamptz,$11::timestamptz) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				renewal.loginId,
				renewal.token,
				renewal.baseVersion,
				renewal.keyId,
				Buffer.from(renewal.encryptedEnvelope).toString("base64"),
				renewal.envelopeSha256,
				renewal.accessIssuedAt,
				renewal.accessExpiresAt,
				renewal.renewNotBefore,
			],
			signal,
		);
	}

	takeChatGptPlanRevocation(signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_take_chatgpt_plan_revocation($1::uuid,$2::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256],
			signal,
		);
	}

	finishChatGptPlanRevocation(
		revocation: Parameters<ModelLoginAuthority["finishChatGptPlanRevocation"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_finish_chatgpt_plan_revocation($1::uuid,$2::text,$3::uuid,$4::uuid,$5::bigint) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				revocation.loginId,
				revocation.token,
				revocation.baseVersion,
			],
			signal,
		);
	}

	describeModelLoginAccountRefresh(
		request: Parameters<ModelLoginUsageAuthority["describeModelLoginAccountRefresh"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_describe_model_login_account_refresh($1::uuid,$2::text,$3::uuid,$4::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, request.requestId, request.capabilitySha256],
			signal,
		);
	}

	recordModelLoginAccountMetadata(
		metadata: Parameters<ModelLoginUsageAuthority["recordModelLoginAccountMetadata"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_record_model_login_account_metadata($1::uuid,$2::text,$3::uuid,$4::text,$5::uuid,$6::uuid,$7::bigint,$8::text,$9::jsonb,$10::text) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				metadata.requestId,
				metadata.capabilitySha256,
				metadata.loginId,
				metadata.connectionId,
				metadata.connectionVersion,
				metadata.providerAccountEmail,
				metadata.providerAccountUsage === null ? null : JSON.stringify(metadata.providerAccountUsage),
				metadata.providerAccountIdentity,
			],
			signal,
		);
	}

	completeModelLoginAccountRefresh(
		request: Parameters<ModelLoginUsageAuthority["completeModelLoginAccountRefresh"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_complete_model_login_account_refresh($1::uuid,$2::text,$3::uuid,$4::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, request.requestId, request.capabilitySha256],
			signal,
		);
	}

	describeClaudeLoginRead(
		request: { requestId: string; capabilitySha256: string },
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_describe_claude_login_read($1::uuid,$2::text,$3::uuid,$4::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, request.requestId, request.capabilitySha256],
			signal,
		);
	}

	claimClaudeLoginReset(
		request: { requestId: string; capabilitySha256: string; claim: string },
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_claim_claude_login_reset($1::uuid,$2::text,$3::uuid,$4::text,$5::uuid) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				request.requestId,
				request.capabilitySha256,
				request.claim,
			],
			signal,
		);
	}

	recordClaudeLoginRead(
		record: Parameters<NonNullable<ModelLoginUsageAuthority["recordClaudeLoginRead"]>>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_record_claude_login_read($1::uuid,$2::text,$3::uuid,$4::text,$5::jsonb,$6::jsonb,$7::jsonb) as result",
			[
				this.#brokerAuthorityId,
				this.#brokerCapabilitySha256,
				record.requestId,
				record.capabilitySha256,
				record.usage === null ? null : JSON.stringify(record.usage),
				record.resets === null ? null : JSON.stringify(record.resets),
				record.reset === null ? null : JSON.stringify(record.reset),
			],
			signal,
		);
	}

	/** The daily usage check's refresh, if a login at its usage limit is due a reading (20260930575000). */
	beginModelLoginUsageRecheck(request: { capabilitySha256: string }, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(
			"select public.qorpera_begin_model_login_usage_recheck($1::uuid,$2::text,$3::text) as result",
			[this.#brokerAuthorityId, this.#brokerCapabilitySha256, request.capabilitySha256],
			signal,
		);
	}

	#rpc(text: string, values: readonly unknown[], signal: AbortSignal): Promise<unknown> {
		return oneCloudSecretRpc(this.#database, text, values, signal);
	}
}

/** One broker database call: exactly one row with a `result`, within 5 s. A call that passed its own 5 s (not its
 * caller's signal) waited on the database: it is marked as the database's failure, as the client's own are. */
async function oneCloudSecretRpc(
	database: CloudSecretPostgresClient,
	text: string,
	values: readonly unknown[],
	signal: AbortSignal,
): Promise<unknown> {
	try {
		return await withCloudDeadline(
			async () => {
				const result = await database.query<{ result: unknown }>(text, values);
				if (result.rowCount !== 1 || result.rows.length !== 1 || !("result" in (result.rows[0] ?? {}))) {
					throw new Error("Cloud secret authority returned invalid data");
				}
				return result.rows[0]?.result;
			},
			5000,
			signal,
		);
	} catch (error) {
		throw error instanceof CloudRequestTimeoutError && !signal.aborted
			? markCloudVaultDatabaseFailure(error, "call deadline")
			: error;
	}
}

const PRINCIPAL_SECRET = /^[A-Za-z0-9_-]{43}$/;

/** The shared vault's capabilities (Vault By Default), all derived from its one principal secret so both
 * copies of the vault hold the same ones and nothing is stored: its own, which lets it register new
 * companies, and each company's, whose hash is that company's authority row. */
export function sharedBrokerCapability(principalSecret: string, companyId?: string): string {
	if (!PRINCIPAL_SECRET.test(principalSecret)) throw new Error("Shared cloud secret broker secret is invalid");
	const label =
		companyId === undefined
			? "qorpera.broker-principal/v1"
			: `qorpera.broker-authority/v1:${brokerUuid(companyId, "Shared cloud secret broker company").toLowerCase()}`;
	return createHmac("sha256", Buffer.from(principalSecret, "base64url")).update(label).digest("base64url");
}

/** The shared vault's principal: it lists the companies it serves and registers new ones, and hands out
 * each company's own authority, which every existing broker call uses unchanged. It also keeps its members'
 * account model logins (20260930548000): their renewals, idle pass, accounts and switch-off are its own calls. */
export class PostgresCloudSecretBrokerPrincipal implements AccountModelLoginAuthority, ClaudeLoginRenewalAuthority {
	readonly #database: CloudSecretPostgresClient;
	readonly #principalId: string;
	readonly #principalSecret: string;
	readonly #capabilitySha256: string;

	constructor(options: { database: CloudSecretPostgresClient; principalId: string; principalSecret: string }) {
		this.#database = options.database;
		this.#principalId = brokerUuid(options.principalId, "Shared cloud secret broker principal");
		this.#principalSecret = options.principalSecret;
		this.#capabilitySha256 = createHash("sha256")
			.update(sharedBrokerCapability(options.principalSecret))
			.digest("hex");
	}

	/** The companies it serves and the new companies it should register. */
	companies(signal: AbortSignal): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_broker_principal_companies($1::uuid,$2::text) as result",
			[this.#principalId, this.#capabilitySha256],
			signal,
		);
	}

	/** The served companies with signed deliveries due a check (W1b): one call a pass. */
	eventVerificationsDue(signal: AbortSignal): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_broker_principal_event_verifications_due($1::uuid,$2::text) as result",
			[this.#principalId, this.#capabilitySha256],
			signal,
		);
	}

	githubAutosyncDue(signal: AbortSignal): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_broker_principal_github_autosync_due($1::uuid,$2::text) as result",
			[this.#principalId, this.#capabilitySha256],
			signal,
		);
	}

	/** The served companies with a bank sync due (20260930523000): one call a pass. */
	bankSyncsDue(signal: AbortSignal): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_broker_principal_bank_syncs_due($1::uuid,$2::text) as result",
			[this.#principalId, this.#capabilitySha256],
			signal,
		);
	}

	/** The served companies with a Digital Post sync due (20260930529000): one call a pass. */
	digitalPostSyncsDue(signal: AbortSignal): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_broker_principal_digital_post_syncs_due($1::uuid,$2::text) as result",
			[this.#principalId, this.#capabilitySha256],
			signal,
		);
	}

	googleMailboxesDue(signal: AbortSignal): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_broker_principal_google_mailboxes_due($1::uuid,$2::text) as result",
			[this.#principalId, this.#capabilitySha256],
			signal,
		);
	}

	/** Registers a new company: its authority row carries the hash of the capability derived for it. */
	register(companyId: string, signal: AbortSignal): Promise<unknown> {
		const capability = sharedBrokerCapability(this.#principalSecret, companyId);
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_register_company_with_broker_principal($1::uuid,$2::text,$3::uuid,$4::text) as result",
			[this.#principalId, this.#capabilitySha256, companyId, createHash("sha256").update(capability).digest("hex")],
			signal,
		);
	}

	commitAccountModelLoginRenewal(
		renewal: Parameters<AccountModelLoginAuthority["commitAccountModelLoginRenewal"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_commit_account_model_login_renewal($1::uuid,$2::text,$3::uuid,$4::uuid,$5::bigint,$6::text,$7::text,$8::text,$9::timestamptz,$10::timestamptz) as result",
			[
				this.#principalId,
				this.#capabilitySha256,
				renewal.loginId,
				renewal.token,
				renewal.baseVersion,
				renewal.keyId,
				Buffer.from(renewal.encryptedEnvelope).toString("base64"),
				renewal.envelopeSha256,
				renewal.accessIssuedAt,
				renewal.accessExpiresAt,
			],
			signal,
		);
	}

	releaseAccountModelLoginRenewal(
		release: Parameters<AccountModelLoginAuthority["releaseAccountModelLoginRenewal"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_release_account_model_login_renewal($1::uuid,$2::text,$3::uuid,$4::uuid,$5::bigint,$6::boolean,$7::text) as result",
			[
				this.#principalId,
				this.#capabilitySha256,
				release.loginId,
				release.token,
				release.baseVersion,
				release.permanent,
				release.reason,
			],
			signal,
		);
	}

	takeClaudeLoginRenewal(
		request: Parameters<ClaudeLoginRenewalAuthority["takeClaudeLoginRenewal"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_take_claude_login_renewal($1::uuid,$2::text,$3::uuid,$4::text) as result",
			[this.#principalId, this.#capabilitySha256, request.claudeLoginId, request.purpose],
			signal,
		);
	}

	takeIdleClaudeLoginRenewal(signal: AbortSignal): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_take_idle_claude_login_renewal($1::uuid,$2::text) as result",
			[this.#principalId, this.#capabilitySha256],
			signal,
		);
	}

	commitClaudeLoginRenewal(
		commit: Parameters<ClaudeLoginRenewalAuthority["commitClaudeLoginRenewal"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_commit_claude_login_renewal($1::uuid,$2::text,$3::uuid,$4::uuid,$5::bigint,$6::text,$7::text,$8::text,$9::text) as result",
			[
				this.#principalId,
				this.#capabilitySha256,
				commit.claudeLoginId,
				commit.token,
				commit.baseVersion,
				commit.baseEnvelopeSha256,
				commit.keyId,
				Buffer.from(commit.encryptedEnvelope).toString("base64"),
				commit.envelopeSha256,
			],
			signal,
		);
	}

	releaseClaudeLoginRenewal(
		release: Parameters<ClaudeLoginRenewalAuthority["releaseClaudeLoginRenewal"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_release_claude_login_renewal($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text) as result",
			[this.#principalId, this.#capabilitySha256, release.claudeLoginId, release.token, release.outcome],
			signal,
		);
	}

	takeIdleAccountModelLoginRenewal(signal: AbortSignal): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_take_idle_account_model_login_renewal($1::uuid,$2::text) as result",
			[this.#principalId, this.#capabilitySha256],
			signal,
		);
	}

	listAccountModelLoginsWithoutAccount(signal: AbortSignal): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_account_model_logins_without_account($1::uuid,$2::text) as result",
			[this.#principalId, this.#capabilitySha256],
			signal,
		);
	}

	recordAccountModelLoginAccount(
		account: Parameters<AccountModelLoginAuthority["recordAccountModelLoginAccount"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_record_account_model_login_account($1::uuid,$2::text,$3::uuid,$4::text) as result",
			[this.#principalId, this.#capabilitySha256, account.loginId, account.accountIdentity],
			signal,
		);
	}

	switchOffReplacedByAccountLogins(signal: AbortSignal): Promise<unknown> {
		return oneCloudSecretRpc(
			this.#database,
			"select public.qorpera_switch_off_replaced_by_account_logins($1::uuid,$2::text) as result",
			[this.#principalId, this.#capabilitySha256],
			signal,
		);
	}

	/** A registered company's own authority: every existing broker call with its derived capability. */
	authority(companyId: string, authorityId: string): PostgresCloudSecretBrokerAuthority {
		return new PostgresCloudSecretBrokerAuthority({
			database: this.#database,
			brokerAuthorityId: authorityId,
			brokerCapability: sharedBrokerCapability(this.#principalSecret, companyId),
		});
	}
}
