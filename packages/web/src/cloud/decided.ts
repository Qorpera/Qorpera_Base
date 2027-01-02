import { known, maybe, maybeUuid, time } from "./company-sessions.ts";
import { cloudRecord, oneOf } from "./parse.ts";

const HOW = ["yes", "no", "nobody", "dropped"] as const;
const WITH = ["agent", "thing"] as const;

export interface TakenBack {
	readonly byUserId: string | null;
	readonly at: string | null;
}

export interface Decided {
	readonly how: (typeof HOW)[number];
	readonly byUserId: string | null;
	readonly at: string | null;
	readonly with?: (typeof WITH)[number] | undefined;
	readonly takenBack?: TakenBack | undefined;
}

export function parseTakenBack(value: unknown): TakenBack | null {
	return maybe(value ?? null, (item) => {
		const input = cloudRecord(item, "taken back");
		return { byUserId: maybeUuid(input.byUserId ?? null, "taken back"), at: time(input.at ?? null, "taken back") };
	});
}

export function parseDecided(value: unknown): Decided | null {
	return maybe(value ?? null, (item) => {
		const input = cloudRecord(item, "decided");
		const takenBack = parseTakenBack(input.takenBack);
		return {
			how: oneOf(input.how, HOW, "decided"),
			byUserId: maybeUuid(input.byUserId, "decided"),
			at: time(input.at, "decided"),
			with: known(input.with, WITH),
			...(takenBack ? { takenBack } : {}),
		};
	});
}
