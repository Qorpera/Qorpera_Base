import { isRecord, isUuidAnyCase } from "@qorpera/contracts";
import { t } from "../ui/preferences.ts";
import { withScopedCloudDeadline } from "./abort-scope.ts";
import { type Cloud, CloudRpcError } from "./client.ts";
import { CLAUDE_PAYER, claudeRefused, type PayerChoice, payerArgs } from "./payer.ts";
import { type MessageQuote, parseQuotes } from "./quotes.ts";
import { fetchScopedCloudRpc, parseScopedCloudOrigin } from "./scoped-rpc.ts";

export interface RoomMessageInput {
	roomId: string;
	sessionId: string;
	environmentId: string;
	clientInputId: string;
	text: string;
	images?: readonly { objectSha256: string; bytes: number; mediaType: string }[];
	quotes?: readonly MessageQuote[];
	payer: PayerChoice;
	// WHY: Skip qorpera_list_company_rooms when roomId already came from the session scope; post RPC enforces authority.
	skipDiscovery?: boolean;
}
export interface RoomMessageReceipt {
	schema: "qorpera.company-room-post/v1";
	roomId: string;
	sessionId: string;
	inputId: string;
	occurrenceIds: readonly string[];
}
export interface WebRoomMessages {
	post(input: RoomMessageInput, signal?: AbortSignal): Promise<RoomMessageReceipt>;
}

function roomRecord(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw new Error("Invalid room response.");
	return value;
}
function roomUuid(value: unknown): string {
	if (!isUuidAnyCase(value)) throw new Error("Invalid room identity.");
	return value;
}

export function createWebRoomMessages(
	cloud: Cloud,
	profileId: string,
	memberId: string,
	companySignal: AbortSignal,
	current: (sessionId: string) => void,
): WebRoomMessages {
	roomUuid(profileId);
	roomUuid(memberId);
	const origin = parseScopedCloudOrigin(cloud.config.projectUrl, () => new Error("Invalid room configuration."));
	return {
		post: (input, signal) => {
			const request = { ...input };
			return withScopedCloudDeadline(
				[companySignal, signal],
				async (deadline): Promise<RoomMessageReceipt> => {
					const check = () => {
						deadline.throwIfAborted();
						current(request.sessionId);
					};
					check();
					if (
						Object.keys(request).some(
							(key) =>
								![
									"roomId",
									"sessionId",
									"environmentId",
									"clientInputId",
									"text",
									"images",
									"quotes",
									"payer",
									"skipDiscovery",
								].includes(key),
						)
					)
						throw new Error("Room messages support text, images and quotes only.");
					if (request.skipDiscovery !== undefined && typeof request.skipDiscovery !== "boolean")
						throw new Error("Room messages support text, images and quotes only.");
					const images = request.images ?? [];
					if (
						images.length > 5 ||
						images.some(
							(image) =>
								!/^[0-9a-f]{64}$/.test(image.objectSha256) ||
								!Number.isSafeInteger(image.bytes) ||
								image.bytes < 1 ||
								image.bytes > 8 * 1024 * 1024 ||
								!["image/png", "image/jpeg", "image/gif", "image/webp"].includes(image.mediaType),
						)
					)
						throw new Error("Room message images are invalid.");
					for (const value of [
						request.roomId,
						request.sessionId,
						request.environmentId,
						request.clientInputId,
						...(request.payer === CLAUDE_PAYER ? [] : [request.payer.sponsorBindingId]),
					])
						roomUuid(value);
					if (
						typeof request.text !== "string" ||
						!request.text.trim() ||
						request.text.includes("\0") ||
						new TextEncoder().encode(request.text).length > 65536 ||
						(request.payer !== CLAUDE_PAYER &&
							(!Number.isSafeInteger(request.payer.sponsorVersion) || request.payer.sponsorVersion < 1))
					)
						throw new Error("Room message is invalid.");
					const quotes = request.quotes?.length ? parseQuotes(request.quotes, request.text) : undefined;
					if (request.quotes?.length && !quotes) throw new Error("Room message quotes are invalid.");
					const rpc = (
						method: "qorpera_list_company_rooms" | "qorpera_post_company_room_message",
						args: Record<string, unknown>,
					): Promise<unknown> =>
						fetchScopedCloudRpc({
							cloud,
							origin,
							memberId,
							method,
							body: JSON.stringify(args),
							deadline,
							checkCurrent: () => current(request.sessionId),
							authErrorMessage: "Room member account changed.",
							onStatus: async (response, readError) => {
								if (response.status === 401 || response.status === 403)
									throw new CloudRpcError(
										method,
										{ message: "You do not have permission to post in this room.", code: "42501" },
										response.status,
									);
								const failure = await readError();
								if (failure.code === "QRC04")
									throw new CloudRpcError(
										method,
										{ message: "Claude is not available to you in this conversation.", code: failure.code },
										response.status,
									);
								throw new Error("Room response is unavailable.");
							},
						});
					if (!request.skipDiscovery) {
						const rooms = await rpc("qorpera_list_company_rooms", { p_profile_id: profileId });
						check();
						if (!Array.isArray(rooms)) throw new Error("Invalid room discovery.");
						const matches = rooms
							.map((value: unknown) => roomRecord(value))
							.filter((room) => room.roomId === request.roomId);
						if (matches.length !== 1) throw new Error("Room is unavailable.");
						const room = matches[0]!;
						if (
							room.status !== "active" ||
							room.sessionId !== request.sessionId ||
							room.environmentId !== request.environmentId ||
							!Array.isArray(room.members)
						)
							throw new Error("Room scope changed.");
						const members = room.members.map((value: unknown) => {
							const member = roomRecord(value);
							if (member.kind !== "member" && member.kind !== "staff_agent")
								throw new Error("Invalid room member.");
							return { kind: member.kind, id: roomUuid(member.id) };
						});
						if (members.filter((member) => member.kind === "member" && member.id === memberId).length !== 1)
							throw new Error("Room membership changed.");
						check();
					}
					const value = roomRecord(
						await rpc("qorpera_post_company_room_message", {
							p_room_id: request.roomId,
							p_client_input_id: request.clientInputId,
							p_body: {
								schema: "qorpera.session-prompt/v1",
								text: request.text,
								images: images.map((image) => ({ ...image })),
								...(quotes ? { quotes } : {}),
							},
							...payerArgs(request.payer),
						}),
					);
					if (
						value.schema !== "qorpera.company-room-post/v1" ||
						value.roomId !== request.roomId ||
						value.sessionId !== request.sessionId ||
						!Array.isArray(value.occurrenceIds) ||
						Object.keys(value).some(
							(key) => !["schema", "roomId", "sessionId", "inputId", "occurrenceIds"].includes(key),
						)
					)
						throw new Error("Room receipt does not match the request.");
					const inputId = roomUuid(value.inputId),
						occurrenceIds = value.occurrenceIds.map((id: unknown) => roomUuid(id));
					if (new Set(occurrenceIds).size !== occurrenceIds.length) throw new Error("Invalid room occurrences.");
					check();
					return {
						schema: "qorpera.company-room-post/v1",
						roomId: request.roomId,
						sessionId: request.sessionId,
						inputId,
						occurrenceIds,
					};
				},
				15000,
			)
				.then((result) => {
					companySignal.throwIfAborted();
					signal?.throwIfAborted();
					current(request.sessionId);
					return result;
				})
				.catch((error: unknown) => {
					if (error instanceof CloudRpcError && (error.denied || claudeRefused(error))) throw error;
					throw new Error(t("The message could not be confirmed. Try again."));
				});
		},
	};
}
