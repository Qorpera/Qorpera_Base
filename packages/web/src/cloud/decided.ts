import { known, maybe, maybeUuid, time } from "./company-sessions.ts";
import { cloudRecord, oneOf } from "./parse.ts";

const HOW = ["yes", "no", "nobody", "dropped"] as const;
const WITH = ["agent", "thing"] as const;

export interface Decided {
	readonly how: (typeof HOW)[number];
	readonly byUserId: string | null;
	readonly at: string | null;
	readonly with?: (typeof WITH)[number] | undefined;
}

export function parseDecided(value: unknown): Decided | null {
	return maybe(value ?? null, (item) => {
		const input = cloudRecord(item, "decided");
		return {
			how: oneOf(input.how, HOW, "decided"),
			byUserId: maybeUuid(input.byUserId, "decided"),
			at: time(input.at, "decided"),
			with: known(input.with, WITH),
		};
	});
}
