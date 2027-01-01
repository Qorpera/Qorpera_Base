import { THREAD_TAKE_BACK_STATES, type ThreadTakeBack } from "@qorpera/contracts";
import { maybe, maybeUuid } from "./company-sessions.ts";
import { cloudRecord, oneOf, timestamp } from "./parse.ts";

export type TakeBack = ThreadTakeBack;

export function parseTakeBack(value: unknown): TakeBack | null {
	return maybe(value ?? null, (item) => {
		const input = cloudRecord(item, "take back");
		return {
			state: oneOf(input.state, THREAD_TAKE_BACK_STATES, "take back"),
			byUserId: maybeUuid(input.byUserId, "take back"),
			at: timestamp(input.at, "take back"),
		};
	});
}
