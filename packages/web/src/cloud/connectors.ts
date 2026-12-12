import { readBoundedCloudResponse, withCloudDeadline } from "@qorpera/cloud-client/cloud-request";
import { isRecord } from "@qorpera/contracts";
import { type Cloud, CloudRpcError } from "./client.ts";
import { UUID_PATTERN } from "./parse.ts";

export type HostedConnectorId = "gmail" | "google_drive" | "github" | "cloudflare";
export type SignInConnectorId = HostedConnectorId | "bank";

export interface WebBankChoice {
	readonly name: string;
	readonly country: string;
	readonly psuType: "business" | "personal";
}

export const HOSTED_CONNECTORS: ReadonlyArray<{
	id: HostedConnectorId;
	label: string;
	logo: string;
	token?: true;
	tokenOnly?: true;
}> = [
	{ id: "gmail", label: "Gmail", logo: "provider-gmail.svg" },
	{ id: "google_drive", label: "Google Drive", logo: "provider-drive.svg" },
	{ id: "github", label: "GitHub", logo: "provider-github.svg", token: true },
	{ id: "cloudflare", label: "Cloudflare", logo: "provider-cloudflare.svg", token: true, tokenOnly: true },
];

export function connectorTokenLooksValid(token: string): boolean {
	const trimmed = token.trim();
	return trimmed.length > 0 && trimmed.length <= 4096 && !/\s/.test(trimmed);
}

export interface HostedConnectorConnection {
	secretId: string;
	version: number;
	connectorId: string;
	secretName: string;
	purpose: string;
	ownerKind: "company" | "member";
	ownerUserId: string | null;
	status: "active" | "revoked";
	accountLabel: string | null;
	connectedByUserId: string | null;
	availableToAllAgents: boolean;
	activeGrantCount: number;
	createdAt: string;
	updatedAt: string;
}

export interface HostedConnectorCaptureTicket {
	ticketId: string;
	captureCapability: string;
	serviceOrigin: string;
	expiresAt: string;
}

export interface HostedConnectorSignIn {
	ticketId: string;
	connectorId: SignInConnectorId;
	companyId: string;
	serviceOrigin: string;
	browserProof: string;
	startedAt: number;
	target?: "mailbox" | "github_autosync";
}

export interface HostedConnectorReturn {
	connector: SignInConnectorId;
	connection: "confirm" | "failed";
	confirmation?: string;
	reason?: string;
	signIn: HostedConnectorSignIn;
}

const SIGN_IN_KEY = "qorpera.connector-sign-in.v1";
const SIGN_IN_TTL_MS = 15 * 60_000;
const CONFIRM_DEADLINE_MS = 45_000;

function readSignIn(): HostedConnectorSignIn | undefined {
	try {
		const text = sessionStorage.getItem(SIGN_IN_KEY);
		if (!text) return undefined;
		const value = JSON.parse(text) as Record<string, unknown>;
		if (
			typeof value.ticketId !== "string" ||
			!UUID_PATTERN.test(value.ticketId) ||
			typeof value.connectorId !== "string" ||
			!CONNECTOR_IDS.has(value.connectorId) ||
			typeof value.companyId !== "string" ||
			!UUID_PATTERN.test(value.companyId) ||
			typeof value.serviceOrigin !== "string" ||
			typeof value.browserProof !== "string" ||
			!/^[A-Za-z0-9_-]{43}$/.test(value.browserProof) ||
			typeof value.startedAt !== "number" ||
			(value.target !== undefined && value.target !== "mailbox" && value.target !== "github_autosync")
		)
			return undefined;
		const origin = new URL(value.serviceOrigin);
		if (origin.protocol !== "https:" || origin.origin !== value.serviceOrigin) return undefined;
		return value as unknown as HostedConnectorSignIn;
	} catch {
		return undefined;
	}
}

function forgetSignIn(): void {
	try {
		sessionStorage.removeItem(SIGN_IN_KEY);
	} catch {}
}

function base64Url(bytes: Uint8Array): string {
	let text = "";
	for (const byte of bytes) text += String.fromCharCode(byte);
	return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(text: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
	return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const CONNECTOR_IDS = new Set<string>([...HOSTED_CONNECTORS.map((connector) => connector.id), "bank"]);

function connectorRecord(value: unknown, label: string): Record<string, unknown> {
	if (!isRecord(value)) throw new Error(`Invalid ${label}.`);
	return value;
}

function text(value: unknown, label: string): string {
	if (typeof value !== "string" || !value) throw new Error(`Invalid ${label}.`);
	return value;
}

export function parseConnectorConnections(value: unknown): HostedConnectorConnection[] {
	if (!Array.isArray(value)) throw new Error("Invalid connections.");
	return value.map((item) => {
		const input = connectorRecord(item, "connection");
		if (input.schema !== "qorpera.cloud-secret-descriptor/v1") throw new Error("Invalid connection.");
		const status = input.status === "revoked" ? "revoked" : "active";
		return {
			secretId: text(input.secretId, "connection id"),
			version: typeof input.version === "number" ? input.version : 1,
			connectorId: text(input.connectorId, "connector"),
			secretName: text(input.secretName, "connection name"),
			purpose: typeof input.purpose === "string" ? input.purpose : "",
			ownerKind: input.ownerKind === "company" ? "company" : "member",
			ownerUserId: typeof input.ownerUserId === "string" ? input.ownerUserId : null,
			status,
			accountLabel: typeof input.accountLabel === "string" ? input.accountLabel : null,
			connectedByUserId:
				typeof input.connectedByUserId === "string" && UUID_PATTERN.test(input.connectedByUserId)
					? input.connectedByUserId
					: null,
			availableToAllAgents: input.availableToAllAgents === true,
			activeGrantCount: typeof input.activeGrantCount === "number" ? input.activeGrantCount : 0,
			createdAt: typeof input.createdAt === "string" ? input.createdAt : "",
			updatedAt: typeof input.updatedAt === "string" ? input.updatedAt : "",
		};
	});
}

function parseTicket(value: unknown): HostedConnectorCaptureTicket {
	const input = connectorRecord(value, "capture ticket");
	if (input.schema !== "qorpera.cloud-secret-capture/v1") throw new Error("Invalid capture ticket.");
	const origin = new URL(text(input.serviceOrigin, "broker origin"));
	if (origin.protocol !== "https:" || origin.origin !== origin.href.replace(/\/$/, ""))
		throw new Error("Invalid broker origin.");
	const ticketId = text(input.ticketId, "ticket id");
	if (!UUID_PATTERN.test(ticketId)) throw new Error("Invalid capture ticket.");
	return {
		ticketId,
		captureCapability: text(input.captureCapability, "capture capability"),
		serviceOrigin: origin.origin,
		expiresAt: text(input.expiresAt, "ticket expiry"),
	};
}

export function takeConnectorReturn(): HostedConnectorReturn | undefined {
	const hash = location.hash;
	const at = hash.indexOf("?");
	if (at < 0) return undefined;
	const params = new URLSearchParams(hash.slice(at + 1));
	const connector = params.get("connector");
	const connection = params.get("connection");
	if (!connector || !CONNECTOR_IDS.has(connector) || (connection !== "confirm" && connection !== "failed"))
		return undefined;
	history.replaceState(null, "", hash.slice(0, at) || "#/");
	const signIn = readSignIn();
	if (!signIn || signIn.connectorId !== connector || Date.now() - signIn.startedAt > SIGN_IN_TTL_MS) {
		forgetSignIn();
		return undefined;
	}
	const confirmation = params.get("confirmation") ?? "";
	if (connection === "confirm" && !/^[A-Za-z0-9_-]{43}$/.test(confirmation)) {
		forgetSignIn();
		return undefined;
	}
	if (connection === "failed") forgetSignIn();
	const reason = params.get("reason") ?? undefined;
	return {
		connector: connector as SignInConnectorId,
		connection,
		...(connection === "confirm" ? { confirmation } : {}),
		...(reason ? { reason } : {}),
		signIn,
	};
}

export interface SecretCaptureTarget {
	ownerKind: "company" | "member";
	ownerUserId: string | null;
	connectorId: string;
	secretName: string;
	purpose: string;
	existingSecretId: string | undefined;
}

export interface SecretCapture {
	ticket(target: SecretCaptureTarget, signal?: AbortSignal): Promise<HostedConnectorCaptureTicket>;
	call(
		url: string,
		body: unknown,
		signal: AbortSignal | undefined,
		deadlineMs?: number,
	): Promise<{ status: number; value: unknown }>;
	post(url: string, body: unknown, signal: AbortSignal | undefined): Promise<unknown>;
	send(
		issued: HostedConnectorCaptureTicket,
		fields: Readonly<Record<string, string>>,
		signal: AbortSignal | undefined,
	): Promise<void>;
}

const KEPT_TICKET_MARGIN_MS = 60_000;

export function createKeptReplacements(
	capture: SecretCapture,
): (
	key: string,
	target: SecretCaptureTarget,
	fields: Readonly<Record<string, string>>,
	signal: AbortSignal | undefined,
) => Promise<void> {
	const kept = new Map<string, HostedConnectorCaptureTicket>();
	async function sendKeeping(
		key: string,
		issued: HostedConnectorCaptureTicket,
		fields: Readonly<Record<string, string>>,
		signal: AbortSignal | undefined,
	): Promise<void> {
		try {
			await capture.send(issued, fields, signal);
		} catch (error) {
			kept.set(key, issued);
			throw error;
		}
	}
	return async (key, target, fields, signal) => {
		const reused = kept.get(key);
		kept.delete(key);
		if (reused !== undefined && Date.parse(reused.expiresAt) - Date.now() > KEPT_TICKET_MARGIN_MS) {
			try {
				await capture.send(reused, fields, signal);
			} catch (error) {
				if (signal?.aborted) {
					kept.set(key, reused);
					throw error;
				}
				const fresh = await capture.ticket(target, signal).catch((begin: unknown) => {
					kept.set(key, reused);
					throw begin instanceof CloudRpcError && begin.code === "23505" ? error : begin;
				});
				await sendKeeping(key, fresh, fields, signal);
				return;
			}
		}
		await sendKeeping(key, await capture.ticket(target, signal), fields, signal);
	};
}

export function createSecretCapture(
	cloud: Cloud,
	profile: { profileId: string; environmentId: string },
	fetchImplementation: typeof fetch = fetch,
): SecretCapture {
	const company = profile.profileId.toLowerCase();
	async function call(
		url: string,
		body: unknown,
		signal: AbortSignal | undefined,
		deadlineMs = 30_000,
	): Promise<{ status: number; value: unknown }> {
		return withCloudDeadline(
			async (deadline) => {
				const response = await fetchImplementation(url, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
					signal: deadline,
					redirect: "error",
					cache: "no-store",
					credentials: "omit",
				});
				const bytes = await readBoundedCloudResponse(response, 64 * 1024, deadline);
				let value: unknown = null;
				try {
					value = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
				} catch {
					value = null;
				}
				return { status: response.status, value };
			},
			deadlineMs,
			signal,
		);
	}
	async function post(url: string, body: unknown, signal: AbortSignal | undefined): Promise<unknown> {
		const answer = await call(url, body, signal);
		if (answer.status !== 200) throw new Error("The connection could not be started. Try again.");
		return answer.value;
	}
	return {
		async ticket(target, signal) {
			const args = {
				p_profile_id: profile.profileId,
				p_environment_id: profile.environmentId,
				p_owner_kind: target.ownerKind,
				p_owner_user_id: target.ownerUserId,
				p_connector_id: target.connectorId,
				p_secret_name: target.secretName,
				p_purpose: target.purpose,
				p_existing_secret_id: target.existingSecretId ?? null,
			};
			return parseTicket(
				await (signal
					? cloud.rpc("qorpera_begin_cloud_secret_capture", args, signal)
					: cloud.rpc("qorpera_begin_cloud_secret_capture", args)),
			);
		},
		call,
		post,
		async send(issued, fields, signal) {
			await post(
				`${issued.serviceOrigin}/v1/captures/${issued.ticketId}?company=${company}`,
				{
					schema: "qorpera.cloud-secret-capture-request/v1",
					captureCapability: issued.captureCapability,
					fields,
				},
				signal,
			);
		},
	};
}

export interface WebConnectors {
	list(signal?: AbortSignal): Promise<HostedConnectorConnection[]>;
	beginSignIn(
		connectorId: SignInConnectorId,
		existingSecretId: string | undefined,
		signal?: AbortSignal,
		bank?: WebBankChoice,
	): Promise<string>;
	beginMailboxSignIn(signal?: AbortSignal, mailboxId?: string): Promise<string>;
	beginGitHubAutosyncSignIn(existingSecretId: string | undefined, signal?: AbortSignal): Promise<string>;
	finishSignIn(outcome: HostedConnectorReturn, signal?: AbortSignal): Promise<string | null>;
	captureToken(
		connectorId: HostedConnectorId,
		token: string,
		existingSecretId: string | undefined,
		signal?: AbortSignal,
	): Promise<void>;
	grantAllAgents(secretId: string, signal?: AbortSignal): Promise<void>;
	disconnect(secretId: string, signal?: AbortSignal): Promise<void>;
}

export function createWebConnectors(
	cloud: Cloud,
	profile: { profileId: string; environmentId: string },
	fetchImplementation: typeof fetch = fetch,
): WebConnectors {
	if (!UUID_PATTERN.test(profile.profileId) || !UUID_PATTERN.test(profile.environmentId))
		throw new Error("Invalid company for connectors.");
	const company = profile.profileId.toLowerCase();
	const capture = createSecretCapture(cloud, profile, fetchImplementation);
	const label = (connectorId: SignInConnectorId) =>
		HOSTED_CONNECTORS.find((connector) => connector.id === connectorId)?.label ?? connectorId;
	async function ticket(connectorId: SignInConnectorId, existingSecretId: string | undefined, signal?: AbortSignal) {
		return capture.ticket(
			{
				ownerKind: "company",
				ownerUserId: null,
				connectorId,
				secretName: "primary",
				purpose: connectorId === "bank" ? "Company bank" : `${label(connectorId)} account`,
				existingSecretId,
			},
			signal,
		);
	}
	async function start(
		connectorId: SignInConnectorId,
		issued: HostedConnectorCaptureTicket,
		returnTo: string,
		signal: AbortSignal | undefined,
		bank?: WebBankChoice,
		target?: "mailbox" | "github_autosync",
	): Promise<string> {
		const browserProof = base64Url(crypto.getRandomValues(new Uint8Array(32)));
		const answer = await capture.call(
			`${issued.serviceOrigin}/v1/oauth/${issued.ticketId}/start?company=${company}`,
			{
				schema: "qorpera.cloud-connector-oauth-start/v2",
				captureCapability: issued.captureCapability,
				returnTo,
				browserProofSha256: await sha256Hex(browserProof),
				...(bank ? { bank: { name: bank.name, country: bank.country, psuType: bank.psuType } } : {}),
			},
			signal,
		);
		if (answer.status !== 200) {
			const failed = isRecord(answer.value) ? answer.value : undefined;
			const reason =
				failed?.schema === "qorpera.cloud-connector-oauth-failed/v1" && typeof failed.reason === "string"
					? failed.reason
					: undefined;
			throw Object.assign(new Error("The connection could not be started. Try again."), reason ? { reason } : {});
		}
		const started = connectorRecord(answer.value, "sign-in start");
		const url = new URL(text(started.authorizationUrl, "sign-in URL"));
		if (url.protocol !== "https:") throw new Error("Invalid sign-in URL.");
		const signIn: HostedConnectorSignIn = {
			ticketId: issued.ticketId,
			connectorId,
			companyId: company,
			serviceOrigin: issued.serviceOrigin,
			browserProof,
			startedAt: Date.now(),
			...(target ? { target } : {}),
		};
		try {
			sessionStorage.setItem(SIGN_IN_KEY, JSON.stringify(signIn));
		} catch {
			throw new Error("This browser does not allow the sign-in to be finished here.");
		}
		return url.href;
	}
	return {
		async list(signal) {
			signal?.throwIfAborted();
			const args = {
				p_profile_id: profile.profileId,
				p_environment_id: profile.environmentId,
			};
			return parseConnectorConnections(
				await (signal
					? cloud.rpc("qorpera_list_cloud_secret_connections", args, signal)
					: cloud.rpc("qorpera_list_cloud_secret_connections", args)),
			);
		},
		async beginSignIn(connectorId, existingSecretId, signal, bank) {
			if ((connectorId === "bank") !== (bank !== undefined)) throw new Error("Invalid bank sign-in.");
			if (HOSTED_CONNECTORS.find((item) => item.id === connectorId)?.tokenOnly)
				throw new Error("This service connects with an API token.");
			const returnTo = `${location.origin}/${location.hash}`;
			return start(connectorId, await ticket(connectorId, existingSecretId, signal), returnTo, signal, bank);
		},
		async beginGitHubAutosyncSignIn(existingSecretId, signal) {
			const returnTo = `${location.origin}/${location.hash}`;
			return start(
				"github",
				await ticket("github", existingSecretId),
				returnTo,
				signal,
				undefined,
				"github_autosync",
			);
		},
		async beginMailboxSignIn(signal, mailboxId) {
			signal?.throwIfAborted();
			if (mailboxId !== undefined && !UUID_PATTERN.test(mailboxId)) throw new Error("Invalid mailbox.");
			const returnTo = `${location.origin}/${location.hash}`;
			const args = {
				p_environment_id: profile.environmentId,
				...(mailboxId === undefined ? {} : { p_mailbox_id: mailboxId }),
			};
			const issued = parseTicket(
				await (signal
					? cloud.rpc("qorpera_begin_google_mailbox", args, signal)
					: cloud.rpc("qorpera_begin_google_mailbox", args)),
			);
			return start("gmail", issued, returnTo, signal, undefined, "mailbox");
		},
		async finishSignIn(outcome, signal) {
			const signIn = outcome.signIn;
			forgetSignIn();
			if (outcome.connection !== "confirm" || !outcome.confirmation || signIn.companyId !== company)
				throw new Error("This sign-in cannot be finished here.");
			const answer = await capture.call(
				`${signIn.serviceOrigin}/v1/oauth/${signIn.ticketId}/confirm?company=${company}`,
				{
					schema: "qorpera.cloud-connector-oauth-confirm/v1",
					confirmation: outcome.confirmation,
					browserProof: signIn.browserProof,
				},
				signal,
				CONFIRM_DEADLINE_MS,
			);
			const value =
				answer.value && typeof answer.value === "object" ? (answer.value as Record<string, unknown>) : {};
			if (answer.status !== 200 || value.schema !== "qorpera.cloud-connector-oauth-confirmed/v1") {
				const reason = typeof value.reason === "string" ? value.reason : "provider_error";
				const address = typeof value.address === "string" && value.address ? { address: value.address } : {};
				throw Object.assign(new Error("The sign-in could not be finished."), { reason, ...address });
			}
			return typeof value.accountLabel === "string" ? value.accountLabel : null;
		},
		async captureToken(connectorId, token, existingSecretId, signal) {
			if (!connectorTokenLooksValid(token)) throw new Error("That does not look like a token.");
			const trimmed = token.trim();
			const connector = HOSTED_CONNECTORS.find((item) => item.id === connectorId);
			if (!connector?.token) throw new Error("This service only connects by signing in.");
			const issued = await ticket(connectorId, existingSecretId, signal);
			await capture.send(issued, { access_token: trimmed }, signal);
		},
		async grantAllAgents(secretId, signal) {
			signal?.throwIfAborted();
			const args = {
				p_profile_id: profile.profileId,
				p_environment_id: profile.environmentId,
				p_secret_id: secretId,
				p_staff_agent_ids: null,
			};
			await (signal
				? cloud.rpc("qorpera_grant_cloud_connector", args, signal)
				: cloud.rpc("qorpera_grant_cloud_connector", args));
		},
		async disconnect(secretId, signal) {
			signal?.throwIfAborted();
			const args = { p_profile_id: profile.profileId, p_secret_id: secretId };
			await (signal
				? cloud.rpc("qorpera_revoke_cloud_secret", args, signal)
				: cloud.rpc("qorpera_revoke_cloud_secret", args));
		},
	};
}
