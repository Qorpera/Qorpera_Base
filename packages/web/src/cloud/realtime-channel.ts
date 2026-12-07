import type { RealtimeChannel } from "@supabase/supabase-js";
import type { Cloud } from "./client.ts";

const LEAVE_WAIT_MS = 2_000;
const pendingRemovals = new WeakMap<RealtimeChannel, Promise<unknown>>();

export function heldChannels(supabase: Cloud["supabase"], topic: string): RealtimeChannel[] {
	return (supabase.getChannels?.() ?? []).filter((each) => each.topic === `realtime:${topic}` || each.topic === topic);
}

export function removeChannelOnce(supabase: Cloud["supabase"], each: RealtimeChannel): Promise<unknown> {
	let leaving = pendingRemovals.get(each);
	if (!leaving) {
		// WHY: Send at most one leave push per channel; duplicate removeChannel calls trigger delayed topic-wide _remove calls that drop a successor channel.
		leaving = supabase
			.removeChannel(each)
			.catch(() => undefined)
			.finally(() => {
				if (pendingRemovals.get(each) === leaving) pendingRemovals.delete(each);
			});
		pendingRemovals.set(each, leaving);
	}
	return leaving;
}

export async function freeTopicWithin(
	supabase: Cloud["supabase"],
	topic: string,
	active: RealtimeChannel | undefined,
): Promise<boolean> {
	const leaving = [...new Set([...(active ? [active] : []), ...heldChannels(supabase, topic)])];
	await Promise.all(
		leaving.map((each) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			// WHY: Bound removeChannel per held channel so a dropped Realtime socket cannot deadlock reconnect or stop.
			return Promise.race([
				removeChannelOnce(supabase, each),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, LEAVE_WAIT_MS);
				}),
			]).finally(() => {
				clearTimeout(timer);
			});
		}),
	);
	return heldChannels(supabase, topic).length === 0;
}
