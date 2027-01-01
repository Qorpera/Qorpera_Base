import { TAKES_BACK_ANSWERS, type TakesBack, THREAD_TAKE_BACK_STATES, type ThreadTakeBack } from "@qorpera/contracts";
import { maybe, maybeUuid, text } from "./company-sessions.ts";
import { boundedInteger, cloudRecord, oneOf, timestamp } from "./parse.ts";

export type TakeBack = ThreadTakeBack;
export type { TakesBack };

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

export function parseTakesBack(value: unknown): TakesBack | null {
	return maybe(value ?? null, (item) => {
		const input = cloudRecord(item, "takes back");
		return {
			answer: oneOf(input.answer, TAKES_BACK_ANSWERS, "takes back"),
			why: text(input.why, "takes back"),
			with: text(input.with, "takes back"),
			seconds: maybe(input.seconds ?? null, (seconds) => boundedInteger(seconds, "takes back", 0, 10_000_000)),
			clean: input.clean === true,
			saved: input.saved === true,
		};
	});
}
