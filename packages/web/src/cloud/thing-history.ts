import type { Cloud } from "./client.ts";
import { each, maybe, maybeUuid, time, words } from "./company-sessions.ts";
import { type Decided, parseDecided } from "./decided.ts";
import { CloudShapeError, cloudRecord, cloudUuid, timestamp } from "./parse.ts";

export interface ThingPiece {
	readonly changeId: string;
	readonly sessionId: string;
	readonly title: string;
	readonly liveAt: string;
	readonly gone: { readonly at: string | null; readonly byUserId: string | null } | null;
	readonly decided: Decided | null;
}

export interface ThingHistory {
	readonly publishedAt: string | null;
	readonly pieces: readonly ThingPiece[];
}

export function parseThingHistory(value: unknown): ThingHistory {
	const input = cloudRecord(value, "thing history");
	if (input.schema !== "qorpera.thing-history/v1") throw new CloudShapeError("Unknown thing history schema");
	return {
		publishedAt: time(input.publishedAt, "thing history"),
		pieces: each(input.pieces, "thing piece", (item) => {
			const piece = cloudRecord(item, "thing piece");
			return {
				changeId: cloudUuid(piece.changeId, "thing piece"),
				sessionId: cloudUuid(piece.sessionId, "thing piece"),
				title: words(piece.title, "thing piece"),
				liveAt: timestamp(piece.liveAt, "thing piece"),
				gone: maybe(piece.gone, (away) => {
					const gone = cloudRecord(away, "thing piece");
					return { at: time(gone.at, "thing piece"), byUserId: maybeUuid(gone.byUserId, "thing piece") };
				}),
				decided: parseDecided(piece.decided),
			};
		}),
	};
}

export async function readThingHistory(cloud: Cloud, surfaceId: string, signal?: AbortSignal): Promise<ThingHistory> {
	return parseThingHistory(await cloud.rpc("qorpera_read_thing_history", { p_surface_id: surfaceId }, signal));
}
