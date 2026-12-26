import type {
	NativeExecutionConnections,
	NativeProviderHarness,
	SessionTurnRequestResult,
} from "@qorpera/cloud-client/cloud-native-subscription-control";
import { withScopedCloudDeadline } from "./abort-scope.ts";
import { SESSION_PROMPT_SCHEMA } from "./api.ts";
import type { Cloud } from "./client.ts";
import { createWebNativeSubscription, type WebNativeSubscription } from "./native-subscription.ts";
import { UUID_PATTERN } from "./parse.ts";
import { CLAUDE_PAYER } from "./payer.ts";
import { type MessageQuote, parseQuotes } from "./quotes.ts";
import { createWebRoomMessages, type WebRoomMessages } from "./room-messages.ts";
import { parseScopedCloudOrigin } from "./scoped-rpc.ts";
import { createWebSessionAttachments, sessionAttachmentIssue } from "./session-attachments.ts";
export interface SessionExecutionSponsor {
	readonly connectionId: string;
	readonly provider: string;
	readonly nativeHarness: NativeProviderHarness;
	readonly sponsorBindingId: string;
	readonly sponsorVersion: number;
	readonly computeIdentityId: string;
	readonly workerClass: "managed_sandbox";
}

export type SessionPayer = SessionExecutionSponsor | typeof CLAUDE_PAYER;

export function selectSessionExecutionSponsor(
	observed: NativeExecutionConnections,
	connectionId: string,
	memberId: string,
): SessionExecutionSponsor {
	const identity = observed.computeIdentity;
	const connection = observed.connections.find((item) => item.connectionId === connectionId);
	if (
		!identity ||
		identity.status !== "active" ||
		identity.ownerUserId !== memberId ||
		!UUID_PATTERN.test(identity.computeIdentityId) ||
		!connection ||
		connection.provider !== "openai" ||
		connection.nativeHarness !== "codex-cli" ||
		connection.connectionStatus !== "active" ||
		connection.authorizationState !== "active" ||
		connection.policy.implementationStatus !== "supported" ||
		connection.policy.enablementStatus !== "enabled" ||
		!connection.sponsorBindingId ||
		!UUID_PATTERN.test(connection.sponsorBindingId) ||
		!Number.isSafeInteger(connection.sponsorVersion) ||
		connection.sponsorVersion! < 1
	)
		throw new Error("The selected model account is unavailable for execution.");
	return Object.freeze({
		connectionId: connection.connectionId,
		provider: connection.provider,
		nativeHarness: connection.nativeHarness,
		sponsorBindingId: connection.sponsorBindingId,
		sponsorVersion: connection.sponsorVersion!,
		computeIdentityId: identity.computeIdentityId,
		workerClass: "managed_sandbox",
	});
}

export interface RoomMessageTarget {
	readonly roomId: string;
	readonly environmentId: string;
	readonly agentThread: boolean;
	readonly images: boolean;
}

export type SessionInputWriter = (
	sessionId: string,
	clientInputId: string,
	text: string,
	signal: AbortSignal,
	files?: readonly File[],
	payer?: SessionPayer,
	roomTarget?: RoomMessageTarget,
	quotes?: readonly MessageQuote[],
) => Promise<Pick<SessionTurnRequestResult, "inputId">>;

export function createWebSessionInputWriter(
	cloud: Cloud,
	memberId: string,
	companySignal: AbortSignal,
	current: (sessionId: string) => void,
	profileId: string,
): SessionInputWriter {
	parseScopedCloudOrigin(cloud.config.projectUrl, () => new Error("Invalid member input configuration."));
	if (!UUID_PATTERN.test(memberId) || !UUID_PATTERN.test(profileId))
		throw new Error("Invalid member input configuration.");
	let roomMessages: WebRoomMessages | undefined;
	let nativeSubscription: WebNativeSubscription | undefined;
	return (sessionId, clientInputId, text, signal, files = [], payer, roomTarget, quotes = []) => {
		const room = roomTarget ? { ...roomTarget } : undefined;
		const quoted = quotes.length
			? parseQuotes(
					quotes.map((quote) => ({ ...quote })),
					text,
				)
			: undefined;
		return withScopedCloudDeadline(
			[companySignal, signal],
			async (deadline) => {
				if (
					!UUID_PATTERN.test(sessionId) ||
					!UUID_PATTERN.test(clientInputId) ||
					(!text.trim() && !files.length) ||
					new TextEncoder().encode(text).length > 65536
				)
					throw new Error("Message is empty or too large.");
				if (quotes.length && !quoted) throw new Error("Message quotes are invalid.");
				if (
					!payer ||
					(payer !== CLAUDE_PAYER &&
						(!UUID_PATTERN.test(payer.sponsorBindingId) ||
							!UUID_PATTERN.test(payer.computeIdentityId) ||
							!Number.isSafeInteger(payer.sponsorVersion) ||
							payer.sponsorVersion < 1 ||
							payer.workerClass !== "managed_sandbox"))
				)
					throw new Error("Select an active model account before sending.");
				const sponsor = payer === CLAUDE_PAYER ? undefined : { ...payer };
				const issue = sessionAttachmentIssue(files);
				if (issue) throw new Error(issue);
				const check = () => {
					deadline.throwIfAborted();
					current(sessionId);
				};
				check();
				if (room && !room.images && files.length)
					throw new Error("Images are not supported in team rooms. Use Company File.");
				const images: { objectSha256: string; bytes: number; mediaType: string }[] = [];
				if (files.length) {
					const client = createWebSessionAttachments(cloud, memberId, deadline, check);
					// WHY: Read every selected file in parallel before staging any upload, then upload concurrently (<= 5 files).
					const selected = await Promise.all(
						files.map(async (file) => {
							const bytes = new Uint8Array(await file.arrayBuffer());
							check();
							if (bytes.length !== file.size) throw new Error("The selected image changed.");
							return { bytes, mediaType: file.type };
						}),
					);
					check();
					const uploaded = await Promise.all(
						selected.map(async (file) => {
							check();
							const image = await client.upload(sessionId, clientInputId, file.bytes, file.mediaType, deadline);
							check();
							return { objectSha256: image.sha256, bytes: image.bytes, mediaType: image.mediaType };
						}),
					);
					images.push(...uploaded);
				}
				if (room) {
					roomMessages ??= createWebRoomMessages(cloud, profileId, memberId, companySignal, current);
					return roomMessages.post(
						{
							roomId: room.roomId,
							environmentId: room.environmentId,
							sessionId,
							clientInputId,
							text,
							...(images.length ? { images } : {}),
							...(quoted ? { quotes: quoted } : {}),
							payer: sponsor
								? { sponsorBindingId: sponsor.sponsorBindingId, sponsorVersion: sponsor.sponsorVersion }
								: CLAUDE_PAYER,
							skipDiscovery: true,
						},
						deadline,
					);
				}
				nativeSubscription ??= createWebNativeSubscription(
					cloud,
					profileId,
					memberId,
					companySignal,
					(activeSessionId) => {
						if (activeSessionId !== undefined) current(activeSessionId);
					},
				);
				const receipt = await nativeSubscription.requestSessionTurn(
					{
						sessionId,
						clientInputId,
						clientRequestId: clientInputId,
						body: { schema: SESSION_PROMPT_SCHEMA, text, images, ...(quoted ? { quotes: quoted } : {}) },
						sponsorMode: "member_connection",
						...(sponsor
							? {
									sponsorBindingId: sponsor.sponsorBindingId,
									sponsorVersion: sponsor.sponsorVersion,
									computeIdentityId: sponsor.computeIdentityId,
									workerClass: sponsor.workerClass,
								}
							: {}),
					},
					deadline,
				);
				check();
				return receipt;
			},
			files.length ? 75000 : 15000,
		);
	};
}
