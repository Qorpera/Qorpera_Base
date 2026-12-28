import type { Cloud } from "./client.ts";
import { array, CloudShapeError, cloudRecord, oneOf, UUID_PATTERN } from "./parse.ts";

export type EventHookStatus = "active" | "paused";

export interface EventHook {
	id: string;
	name: string;
	purpose: string;
	proof: string;
	status: EventHookStatus;
	url?: string;
	email?: string;
	signingSecretReady?: boolean;
	lastRefusal?: { receivedAt: string; reason: string };
	createdAt: string;
	lastReceivedAt?: string;
}

const HOOK_PATH = /^\/functions\/v1\/event-intake\/[A-Za-z0-9_-]{43}$/;

export function parseEventHook(value: unknown, projectUrl: string): EventHook {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid hook.");
	const input = value as Record<string, unknown>;
	if (
		input.schema !== "qorpera.event-hook/v1" ||
		typeof input.id !== "string" ||
		!UUID_PATTERN.test(input.id) ||
		typeof input.name !== "string" ||
		!input.name ||
		typeof input.proof !== "string" ||
		!input.proof ||
		(input.status !== "active" && input.status !== "paused")
	)
		throw new Error("Invalid hook.");
	const signing =
		input.signingSecret && typeof input.signingSecret === "object"
			? (input.signingSecret as Record<string, unknown>)
			: undefined;
	const refusal =
		signing?.lastRefusal && typeof signing.lastRefusal === "object"
			? (signing.lastRefusal as Record<string, unknown>)
			: undefined;
	return {
		id: input.id,
		name: input.name,
		purpose: typeof input.purpose === "string" ? input.purpose : "",
		proof: input.proof,
		status: input.status,
		...(input.proof !== "mail" && typeof input.path === "string" && HOOK_PATH.test(input.path)
			? { url: new URL(input.path, projectUrl).href }
			: {}),
		...(input.proof === "mail" && typeof input.email === "string" && input.email.includes("@")
			? { email: input.email }
			: {}),
		...(signing ? { signingSecretReady: signing.ready === true } : {}),
		...(typeof refusal?.receivedAt === "string" && typeof refusal.reason === "string" && refusal.reason
			? { lastRefusal: { receivedAt: refusal.receivedAt, reason: refusal.reason } }
			: {}),
		createdAt: typeof input.createdAt === "string" ? input.createdAt : "",
		...(typeof input.lastReceivedAt === "string" ? { lastReceivedAt: input.lastReceivedAt } : {}),
	};
}

export const MAIL_HANDLE = /^[a-z0-9]([a-z0-9-]{0,22}[a-z0-9])$/;
export const MAIL_BOX = /^[a-z0-9]([a-z0-9_-]{0,37}[a-z0-9])?$/;

export const MAIL_HANDLE_STATUSES = ["ours", "free", "taken", "invalid"] as const;
export type MailHandleStatus = (typeof MAIL_HANDLE_STATUSES)[number];

export interface MailHandles {
	domain: string | null;
	handles: string[];
}

export function parseMailHandles(value: unknown): MailHandles {
	const input = cloudRecord(value, "mail handles");
	const domain = input.domain;
	if (domain !== null && (typeof domain !== "string" || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)))
		throw new CloudShapeError("mail domain");
	const handles = array(input.handles, "mail handles").map((handle) => {
		if (typeof handle !== "string" || !MAIL_HANDLE.test(handle)) throw new CloudShapeError("mail handle");
		return handle;
	});
	return { domain, handles };
}

export interface WebEventHooks {
	list(signal?: AbortSignal): Promise<EventHook[]>;
	createHook(name: string, purpose: string, signal?: AbortSignal): Promise<EventHook>;
	createMailbox(localPart: string, purpose: string, signal?: AbortSignal): Promise<EventHook>;
	setStatus(hookId: string, status: EventHookStatus | "removed", signal?: AbortSignal): Promise<void>;
	mailHandles(signal?: AbortSignal): Promise<MailHandles>;
	handleStatus(handle: string, signal?: AbortSignal): Promise<MailHandleStatus>;
}

export function createWebEventHooks(
	cloud: Cloud,
	profile: { profileId: string; environmentId: string },
): WebEventHooks {
	if (!UUID_PATTERN.test(profile.profileId) || !UUID_PATTERN.test(profile.environmentId))
		throw new Error("Invalid company for hooks.");
	const parse = (value: unknown) => parseEventHook(value, cloud.config.projectUrl);
	const call = (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
		signal ? cloud.rpc(name, args, signal) : cloud.rpc(name, args);
	return {
		async list(signal) {
			signal?.throwIfAborted();
			const value = await call(
				"qorpera_list_event_hooks",
				{
					p_profile_id: profile.profileId,
					p_environment_id: profile.environmentId,
				},
				signal,
			);
			if (!Array.isArray(value)) throw new Error("Invalid hooks.");
			return value.map(parse);
		},
		async createHook(name, purpose, signal) {
			signal?.throwIfAborted();
			return parse(
				await call(
					"qorpera_create_event_hook",
					{
						p_profile_id: profile.profileId,
						p_environment_id: profile.environmentId,
						p_name: name,
						p_purpose: purpose,
						p_proof: "address",
					},
					signal,
				),
			);
		},
		async createMailbox(localPart, purpose, signal) {
			signal?.throwIfAborted();
			return parse(
				await call(
					"qorpera_create_company_mailbox",
					{
						p_profile_id: profile.profileId,
						p_environment_id: profile.environmentId,
						p_local_part: localPart,
						p_purpose: purpose,
					},
					signal,
				),
			);
		},
		async setStatus(hookId, status, signal) {
			signal?.throwIfAborted();
			if (!UUID_PATTERN.test(hookId)) throw new Error("Invalid hook.");
			await call("qorpera_set_event_hook_status", { p_hook_id: hookId, p_status: status }, signal);
		},
		async mailHandles(signal) {
			signal?.throwIfAborted();
			return parseMailHandles(
				await call("qorpera_company_mail_handles", { p_profile_id: profile.profileId }, signal),
			);
		},
		async handleStatus(handle, signal) {
			signal?.throwIfAborted();
			return oneOf(
				await call(
					"qorpera_company_mail_handle_status",
					{
						p_profile_id: profile.profileId,
						p_handle: handle,
					},
					signal,
				),
				MAIL_HANDLE_STATUSES,
				"mail handle status",
			);
		},
	};
}
