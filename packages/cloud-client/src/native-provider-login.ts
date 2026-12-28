import { type JsonValue, parseRecord, UUID_ANY_CASE_PATTERN as UUID_PATTERN } from "@qorpera/contracts";
import type { NativeProviderLoginAuthorization } from "./cloud-native-subscription-control.ts";
import { readBoundedCloudResponse, withCloudDeadline } from "./cloud-request.ts";

const BRIDGE_LOGIN_REQUEST_SCHEMA = "qorpera.native-provider-login/v1";
const BRIDGE_LOGIN_RESPONSE_SCHEMA = "qorpera.native-provider-login-result/v1";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_BRIDGE_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_BRIDGE_TIMEOUT_MS = 30_000;

export interface NativeProviderLoginPrompt {
	loginId: string;
	status: "awaiting_member" | "completed" | "preparing";
	interactionUrl?: string;
	userCode?: string;
}

export interface NativeProviderIdentityBridge {
	beginLogin(authorization: NativeProviderLoginAuthorization): Promise<NativeProviderLoginPrompt>;
}

function bridgeUrl(value: string): URL {
	const url = new URL(value);
	if (
		(url.protocol !== "https:" &&
			!(url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost"))) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	) {
		throw new Error("Native provider bridge URL must use HTTPS or loopback transport");
	}
	return url;
}
export class HttpNativeProviderIdentityBridge implements NativeProviderIdentityBridge {
	readonly #loginUrl: string;
	readonly #fetch: typeof fetch;
	readonly #signal?: AbortSignal;
	readonly #timeoutMs: number;
	constructor(
		baseUrl: string,
		fetchImplementation: typeof fetch = fetch,
		options: { signal?: AbortSignal; timeoutMs?: number } = {},
	) {
		const timeoutMs = options.timeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS;
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
			throw new Error("Native provider bridge timeout is invalid");
		}
		this.#loginUrl = new URL("login", bridgeUrl(baseUrl)).href;
		this.#fetch = fetchImplementation;
		this.#signal = options.signal;
		this.#timeoutMs = timeoutMs;
	}

	async beginLogin(authorization: NativeProviderLoginAuthorization): Promise<NativeProviderLoginPrompt> {
		const ownershipIsValid =
			authorization.computeIdentityOwnershipKind === "member"
				? authorization.computeIdentityOwnerUserId !== undefined &&
					UUID_PATTERN.test(authorization.computeIdentityOwnerUserId) &&
					authorization.computeIdentityOwnerScopeKey === undefined
				: authorization.computeIdentityOwnershipKind === "company"
					? authorization.computeIdentityOwnerUserId === undefined &&
						authorization.computeIdentityOwnerScopeKey === undefined
					: (authorization.computeIdentityOwnershipKind === "department" ||
							authorization.computeIdentityOwnershipKind === "security_boundary") &&
						authorization.computeIdentityOwnerUserId === undefined &&
						typeof authorization.computeIdentityOwnerScopeKey === "string" &&
						authorization.computeIdentityOwnerScopeKey.length > 0 &&
						authorization.computeIdentityOwnerScopeKey.length <= 160 &&
						!/\0|\r|\n/.test(authorization.computeIdentityOwnerScopeKey);
		if (
			!TOKEN_PATTERN.test(authorization.capability) ||
			!Number.isFinite(Date.parse(authorization.expiresAt)) ||
			Date.parse(authorization.expiresAt) <= Date.now() ||
			!UUID_PATTERN.test(authorization.loginId) ||
			!UUID_PATTERN.test(authorization.computeIdentityId) ||
			(authorization.nativeHarness !== "codex-cli" && authorization.nativeHarness !== "claude-code") ||
			!ownershipIsValid
		) {
			throw new Error("Native provider login authority is invalid");
		}
		const raw = await withCloudDeadline(
			(signal) =>
				this.#request(
					this.#loginUrl,
					{
						schema: BRIDGE_LOGIN_REQUEST_SCHEMA,
						login_id: authorization.loginId,
						client_connection_id: authorization.clientConnectionId,
						compute_identity_id: authorization.computeIdentityId,
						compute_identity_ownership_kind: authorization.computeIdentityOwnershipKind,
						compute_identity_owner_user_id: authorization.computeIdentityOwnerUserId ?? null,
						compute_identity_owner_scope_key: authorization.computeIdentityOwnerScopeKey ?? null,
						provider: authorization.provider,
						native_harness: authorization.nativeHarness,
						login_capability: authorization.capability,
						expires_at: authorization.expiresAt,
					},
					signal,
					authorization.capability,
				),
			this.#timeoutMs,
			this.#signal,
		);
		const value = parseRecord(raw, "Native provider login response");
		if (
			value.schema !== BRIDGE_LOGIN_RESPONSE_SCHEMA ||
			value.login_id !== authorization.loginId ||
			(value.status !== "awaiting_member" && value.status !== "completed" && value.status !== "preparing") ||
			Object.keys(value).some(
				(key) => !["schema", "login_id", "status", "interaction_url", "user_code"].includes(key),
			)
		) {
			throw new Error("Native provider login response crossed the credential boundary");
		}
		const interactionUrl = value.interaction_url;
		if (interactionUrl !== null && interactionUrl !== undefined) {
			if (typeof interactionUrl !== "string") throw new Error("Native provider login URL is invalid");
			const parsed = new URL(interactionUrl);
			if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
				throw new Error("Native provider login URL is invalid");
			}
		}
		const userCode = value.user_code;
		if (
			userCode !== null &&
			userCode !== undefined &&
			(typeof userCode !== "string" || !userCode.trim() || userCode.length > 128 || /[\0\r\n]/.test(userCode))
		) {
			throw new Error("Native provider login code is invalid");
		}
		return {
			loginId: authorization.loginId,
			status: value.status,
			...(typeof interactionUrl === "string" ? { interactionUrl } : {}),
			...(typeof userCode === "string" ? { userCode } : {}),
		};
	}

	async #request(url: string, body: JsonValue, signal: AbortSignal, bearerToken: string): Promise<unknown> {
		if (!bearerToken) throw new Error("Native provider bridge capability is not configured");
		signal.throwIfAborted();
		const response = await this.#fetch(url, {
			method: "POST",
			headers: {
				accept: "application/json",
				authorization: `Bearer ${bearerToken}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
			redirect: "error",
			signal,
		});
		if (!response.ok) {
			void response.body?.cancel().catch(() => undefined);
			throw new Error(`Native provider bridge request failed (${response.status})`);
		}
		const bytes = await readBoundedCloudResponse(response, MAX_BRIDGE_RESPONSE_BYTES, signal);
		try {
			return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
		} catch {
			throw new Error("Native provider bridge returned invalid JSON");
		}
	}
}
