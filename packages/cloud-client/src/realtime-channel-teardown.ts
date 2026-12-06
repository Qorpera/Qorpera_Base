import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import { withCloudDeadline } from "./cloud-request.ts";

export type RealtimeChannelClient = Pick<SupabaseClient, "channel" | "removeChannel">;

const REMOVE_CHANNEL_TIMEOUT_MS = 2_000;

const pendingRemovals = new WeakMap<object, Map<string, Promise<string>>>();
const abandonedChannels = new WeakMap<object, Map<string, Set<RealtimeChannel>>>();

function markAbandonedChannel(client: RealtimeChannelClient, topic: string, channel: RealtimeChannel): void {
	let byTopic = abandonedChannels.get(client);
	if (!byTopic) {
		byTopic = new Map();
		abandonedChannels.set(client, byTopic);
	}
	let channels = byTopic.get(topic);
	if (!channels) {
		channels = new Set();
		byTopic.set(topic, channels);
	}
	channels.add(channel);
}

function clearAbandonedChannel(client: RealtimeChannelClient, topic: string, channel: RealtimeChannel): void {
	const byTopic = abandonedChannels.get(client);
	const channels = byTopic?.get(topic);
	if (!channels) return;
	channels.delete(channel);
	if (channels.size === 0) byTopic?.delete(topic);
}

export function hasPendingRealtimeCleanup(client: RealtimeChannelClient, topic: string): boolean {
	if (pendingRemovals.get(client)?.has(topic)) return true;
	const abandoned = abandonedChannels.get(client)?.get(topic);
	return abandoned !== undefined && abandoned.size > 0;
}

export function removeRealtimeChannel(
	client: RealtimeChannelClient,
	topic: string,
	channel: RealtimeChannel,
): Promise<string> {
	let byTopic = pendingRemovals.get(client);
	if (!byTopic) {
		byTopic = new Map();
		pendingRemovals.set(client, byTopic);
	}
	const previous = byTopic.get(topic);
	const run = (): Promise<string> =>
		withCloudDeadline(() => client.removeChannel(channel), REMOVE_CHANNEL_TIMEOUT_MS)
			.catch(() => "error")
			.then((status) => {
				if (status === "ok") clearAbandonedChannel(client, topic, channel);
				else markAbandonedChannel(client, topic, channel);
				return status;
			});
	let settled!: Promise<string>;
	const finish = (status: string): string => {
		if (byTopic.get(topic) === settled) byTopic.delete(topic);
		return status;
	};
	settled = (previous ? previous.then(run, run) : run()).then(finish);
	byTopic.set(topic, settled);
	return settled;
}

export async function drainRealtimeChannelCleanup(
	client: RealtimeChannelClient,
	topic: string,
	isStopped: () => boolean = () => false,
): Promise<boolean> {
	while (!isStopped()) {
		const pending = pendingRemovals.get(client)?.get(topic);
		if (!pending) break;
		await pending;
	}
	if (isStopped()) return false;
	const abandoned = abandonedChannels.get(client)?.get(topic);
	if (!abandoned || abandoned.size === 0) return true;
	const stale = [...abandoned];
	const results = await Promise.all(stale.map((channel) => removeRealtimeChannel(client, topic, channel)));
	if (isStopped()) return false;
	while (!isStopped()) {
		const pending = pendingRemovals.get(client)?.get(topic);
		if (!pending) break;
		await pending;
	}
	if (isStopped()) return false;
	const remaining = abandonedChannels.get(client)?.get(topic);
	return results.every((status) => status === "ok") && (!remaining || remaining.size === 0);
}
