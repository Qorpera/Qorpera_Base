import { maybe, maybeUuid, time } from "./company-sessions.ts";
import { cloudRecord, oneOf } from "./parse.ts";

const HOW = ["yes", "no", "nobody"] as const;

export interface Decided {
	readonly how: (typeof HOW)[number];
	readonly byUserId: string | null;
	readonly at: string | null;
}

export function parseDecided(value: unknown): Decided | null {
	return maybe(value ?? null, (item) => {
		const input = cloudRecord(item, "decided");
		return {
			how: oneOf(input.how, HOW, "decided"),
			byUserId: maybeUuid(input.byUserId, "decided"),
			at: time(input.at, "decided"),
		};
	});
}
