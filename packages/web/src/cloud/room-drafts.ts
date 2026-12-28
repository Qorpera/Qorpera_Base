import { REALTIME_SUBSCRIBE_STATES, type RealtimeChannel } from "@supabase/supabase-js";
import type { Cloud } from "./client.ts";
import { array, boundedInteger, CloudShapeError, cloudRecord, cloudUuid, timestamp } from "./parse.ts";
import { type MessageQuote, parseQuotes, QUOTES_MAX } from "./quotes.ts";
import type { RealtimePhase } from "./realtime.ts";
import { freeTopicWithin, heldChannels } from "./realtime-channel.ts";

export interface RoomDraft {
	roomId: string;
	ownerUserId: string;
	body: string;
	quotes?: readonly MessageQuote[];
	revision: number;
	editorUserId: string;
	contributors: readonly string[];
	updatedAt: string;
}

export type RoomDraftWrite =
	| { status: "ok"; draft: RoomDraft }
	| { status: "stale"; draft: RoomDraft }
	| { status: "gone" };

export const ROOM_DRAFT_BYTES = 65536;

export function parseRoomDraft(value: unknown, roomId: string): RoomDraft {
	const input = cloudRecord(value, "room draft");
	if (input.schema !== "qorpera.room-draft/v1" || cloudUuid(input.roomId, "room draft room") !== roomId)
		throw new CloudShapeError("room draft");
	if (typeof input.body !== "string" || new TextEncoder().encode(input.body).length > ROOM_DRAFT_BYTES)
		throw new CloudShapeError("room draft text");
	const quotes = input.quotes === undefined ? undefined : parseQuotes(input.quotes, input.body);
	const readable = input.quotes === undefined || quotes !== undefined;
	return {
		roomId,
		ownerUserId: cloudUuid(input.ownerUserId, "room draft owner"),
		body: readable ? input.body : "",
		...(quotes ? { quotes } : {}),
		revision: boundedInteger(input.revision, "room draft revision", 0, Number.MAX_SAFE_INTEGER),
		editorUserId: cloudUuid(input.editorUserId, "room draft editor"),
		contributors: array(input.contributors, "room draft contributors")
			.slice(0, 64)
			.map((id) => cloudUuid(id, "room draft contributor")),
		updatedAt: timestamp(input.updatedAt, "room draft time"),
	};
}

export async function listRoomDrafts(cloud: Cloud, roomId: string): Promise<RoomDraft[]> {
	const input = cloudRecord(await cloud.rpc("qorpera_list_room_drafts", { p_room_id: roomId }), "room drafts");
	if (input.schema !== "qorpera.room-drafts/v1" || cloudUuid(input.roomId, "room drafts room") !== roomId)
		throw new CloudShapeError("room drafts");
	return array(input.drafts, "room drafts").map((draft) => parseRoomDraft(draft, roomId));
}

export class DraftQuotesError extends Error {
	readonly tooMany: boolean;

	constructor(tooMany: boolean) {
		super(tooMany ? "A draft holds more quotes than a message can." : "Draft quotes are invalid.");
		this.name = "DraftQuotesError";
		this.tooMany = tooMany;
	}
}

export async function putRoomDraft(
	cloud: Cloud,
	roomId: string,
	ownerUserId: string,
	baseRevision: number,
	body: string,
	quotes: readonly MessageQuote[],
): Promise<RoomDraftWrite> {
	const text = body.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
	if (quotes.length && !parseQuotes(quotes, text)) throw new DraftQuotesError(quotes.length > QUOTES_MAX);
	const input = cloudRecord(
		await cloud.rpc("qorpera_put_room_draft", {
			p_room_id: roomId,
			p_owner_user_id: ownerUserId,
			p_base_revision: baseRevision,
			p_body: text,
			p_quotes: quotes.map(({ start, end, source, ref }) => ({ start, end, source, ref })),
		}),
		"room draft write",
	);
	if (input.schema !== "qorpera.room-draft-write/v1") throw new CloudShapeError("room draft write");
	if (input.status === "gone") return { status: "gone" };
	if (input.status !== "ok" && input.status !== "stale") throw new CloudShapeError("room draft write");
	const draft = parseRoomDraft(input.draft, roomId);
	if (draft.ownerUserId !== ownerUserId) throw new CloudShapeError("room draft write");
	return { status: input.status, draft };
}

export interface RoomDraftSubscription {
	stop(): Promise<void>;
}

const RETRY_MS = 1_000;
const RETRY_MAX_MS = 30_000;

export function subscribeRoomDrafts(
	cloud: Cloud,
	roomId: string,
	onDraft: (draft: RoomDraft) => void,
	onHealth: (phase: RealtimePhase) => void,
): RoomDraftSubscription {
	const topic = `qorpera-room-drafts-${roomId}`;
	let stopped = false;
	let channel: RealtimeChannel | undefined;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let failures = 0;

	const attach = (): void => {
		if (stopped) return;
		const next = cloud.supabase
			.channel(topic, { config: { private: true } })
			.on("broadcast", { event: "draft" }, (message: { payload?: unknown }) => {
				if (stopped || next !== channel) return;
				try {
					onDraft(parseRoomDraft(message.payload, roomId));
				} catch {}
			});
		channel = next;
		next.subscribe((status) => {
			if (stopped || next !== channel) return;
			if (status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED) onHealth("connected");
			else if (status === REALTIME_SUBSCRIBE_STATES.CHANNEL_ERROR || status === REALTIME_SUBSCRIBE_STATES.TIMED_OUT)
				onHealth("degraded");
			else if (status === REALTIME_SUBSCRIBE_STATES.CLOSED) onHealth("stopped");
		});
	};

	const ensureFreeAndAttach = (): void => {
		if (stopped) return;
		// WHY: Never call channel(topic) while RealtimeClient still holds a leaving channel, or subscribe() becomes a no-op.
		void freeTopicWithin(cloud.supabase, topic, undefined).then((freed) => {
			if (stopped) return;
			if (freed) {
				failures = 0;
				attach();
				return;
			}
			onHealth("degraded");
			const delay = Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** Math.min(failures, 5));
			failures++;
			retryTimer = setTimeout(() => {
				retryTimer = undefined;
				ensureFreeAndAttach();
			}, delay);
		});
	};

	onHealth("connecting");
	if (heldChannels(cloud.supabase, topic).length === 0) attach();
	else ensureFreeAndAttach();

	return {
		async stop() {
			if (stopped) return;
			stopped = true;
			clearTimeout(retryTimer);
			retryTimer = undefined;
			const active = channel;
			channel = undefined;
			await freeTopicWithin(cloud.supabase, topic, active);
		},
	};
}
