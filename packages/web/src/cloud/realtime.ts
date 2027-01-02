import { REALTIME_SUBSCRIBE_STATES, type RealtimeChannel } from "@supabase/supabase-js";
import type { Cloud } from "./client.ts";
import { freeTopicWithin, heldChannels } from "./realtime-channel.ts";

export type RealtimeResource =
	| "sessions"
	| "staff"
	| "access"
	| "company-file"
	| "sidebar"
	| "member-chats"
	| "machines"
	| "surfaces"
	| "activity"
	| "phone-calls"
	| "threads";
export type RealtimePhase = "connecting" | "connected" | "degraded" | "stopped";

export interface RealtimeSubscription {
	stop(): void;
	live(): boolean;
}

export type RealtimeHealth = (phase: RealtimePhase, error?: string, recovered?: boolean) => void;

export function liveHintTopic(profileId: string, userId: string): string {
	return `qorpera-live-${profileId.toLowerCase()}-${userId.toLowerCase()}`;
}

const HINT_EVENTS: readonly RealtimeResource[] = [
	"sessions",
	"staff",
	"access",
	"company-file",
	"sidebar",
	"member-chats",
	"machines",
	"surfaces",
	"activity",
	"phone-calls",
	"threads",
];

function refusedJoin(error: string | undefined): boolean {
	return error !== undefined && /permissions? to read from this channel topic/i.test(error);
}

interface ChannelSource {
	open(): RealtimeChannel;
	topic(): string;
	refused?(error: string | undefined): boolean;
	joined?(): void;
}

export const RESUBSCRIBE_DELAYS_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000, 30_000];

export const RESUME_GRACE_MS = 5_000;

function pageHidden(): boolean {
	return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function keepSubscribed(cloud: Cloud, source: ChannelSource, onHealth: RealtimeHealth): RealtimeSubscription {
	let channel: RealtimeChannel | undefined;
	let failed = false;
	let subscribed = false;
	let missed = false;
	let failures = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let renewing = false;
	let stopped = false;
	const listening = new AbortController();
	let quietUntil = 0;
	let unreported: string | undefined;
	let grace: ReturnType<typeof setTimeout> | undefined;

	const report = (error: string): void => {
		if (stopped) return;
		if (!pageHidden() && Date.now() >= quietUntil) {
			unreported = undefined;
			onHealth("degraded", error);
			return;
		}
		unreported = error;
		if (!pageHidden()) holdReport(quietUntil - Date.now());
	};
	const holdReport = (wait: number): void => {
		clearTimeout(grace);
		grace = setTimeout(
			() => {
				grace = undefined;
				if (stopped || subscribed || unreported === undefined || pageHidden()) return;
				const error = unreported;
				unreported = undefined;
				onHealth("degraded", error);
			},
			Math.max(0, wait),
		);
	};
	const resumed = (): void => {
		if (stopped || pageHidden()) return;
		quietUntil = Date.now() + RESUME_GRACE_MS;
		if (unreported !== undefined) holdReport(RESUME_GRACE_MS);
		tryNow();
	};

	const subscribe = (): void => {
		const current = source.open();
		channel = current;
		failed = false;
		subscribed = false;
		current.subscribe((status, error) => {
			if (stopped || current !== channel) return;
			if (status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED) {
				failed = false;
				subscribed = true;
				failures = 0;
				clearTimeout(timer);
				timer = undefined;
				clearTimeout(grace);
				grace = undefined;
				unreported = undefined;
				const recovered = missed;
				missed = false;
				source.joined?.();
				onHealth("connected", undefined, recovered);
			} else if (
				status === REALTIME_SUBSCRIBE_STATES.CHANNEL_ERROR ||
				status === REALTIME_SUBSCRIBE_STATES.TIMED_OUT ||
				status === REALTIME_SUBSCRIBE_STATES.CLOSED
			) {
				failed = true;
				subscribed = false;
				missed = true;
				if (
					cloud.supabase.realtime?.isConnected() !== false &&
					source.refused?.(error instanceof Error ? error.message : undefined)
				) {
					tryNow();
					return;
				}
				report(error instanceof Error ? error.message : status);
				schedule();
			}
		});
	};

	const schedule = (): void => {
		if (stopped || renewing || timer !== undefined) return;
		const delay = RESUBSCRIBE_DELAYS_MS[Math.min(failures, RESUBSCRIBE_DELAYS_MS.length - 1)];
		failures++;
		timer = setTimeout(() => {
			timer = undefined;
			void renew();
		}, delay);
	};

	const renew = async (): Promise<void> => {
		if (stopped || renewing) return;
		const realtime = cloud.supabase.realtime;
		if (realtime && !realtime.isConnected() && channel && channel.state !== "closed") {
			try {
				realtime.connect();
			} catch {}
			schedule();
			return;
		}
		renewing = true;
		const old = channel;
		channel = undefined;
		const topic = source.topic();
		const freed = await freeTopicWithin(cloud.supabase, topic, old);
		if (stopped) {
			renewing = false;
			return;
		}
		if (!freed) {
			renewing = false;
			report("Realtime channel cleanup timed out");
			schedule();
			return;
		}
		try {
			await cloud.supabase.realtime?.setAuth();
		} catch (error) {
			renewing = false;
			if (!stopped) {
				report(error instanceof Error ? error.message : "Realtime authentication failed");
				schedule();
			}
			return;
		}
		renewing = false;
		if (!stopped) subscribe();
	};

	const tryNow = (): void => {
		if (stopped || renewing || !failed) return;
		clearTimeout(timer);
		timer = undefined;
		void renew();
	};
	if (typeof window !== "undefined") {
		window.addEventListener("focus", tryNow, { signal: listening.signal });
		window.addEventListener("online", tryNow, { signal: listening.signal });
		window.addEventListener("pageshow", resumed, { signal: listening.signal });
	}
	if (typeof document !== "undefined") {
		document.addEventListener("visibilitychange", resumed, { signal: listening.signal });
		document.addEventListener("resume", resumed, { signal: listening.signal });
	}

	onHealth("connecting");
	failed = true;
	void renew();
	return {
		live: () => subscribed && !stopped,
		stop() {
			if (stopped) return;
			stopped = true;
			clearTimeout(timer);
			timer = undefined;
			clearTimeout(grace);
			grace = undefined;
			listening.abort();
			const active = channel;
			channel = undefined;
			const topic = source.topic();
			if (active || heldChannels(cloud.supabase, topic).length > 0) {
				void freeTopicWithin(cloud.supabase, topic, active);
			}
			onHealth("stopped");
		},
	};
}

export interface CompanyRealtimeSubscription extends RealtimeSubscription {
	followSidebar(onChange: () => void): RealtimeSubscription;
}

export function subscribeCompanyRealtime(
	cloud: Cloud,
	profileId: string,
	userId: string,
	onChange: (resource: RealtimeResource) => void,
	onHealth: RealtimeHealth,
): CompanyRealtimeSubscription {
	const topic = liveHintTopic(profileId, userId);
	let refusals = 0;
	let onSidebar: (() => void) | undefined;
	const subscription = keepSubscribed(
		cloud,
		{
			topic: () => topic,
			open: () => {
				let channel: RealtimeChannel = cloud.supabase.channel(topic, { config: { private: true } });
				for (const resource of HINT_EVENTS)
					channel = channel.on("broadcast", { event: resource }, () => {
						if (resource === "sidebar") onSidebar?.();
						else onChange(resource);
					});
				return channel;
			},
			refused: (error) => {
				if (!refusedJoin(error) || refusals >= 1) return false;
				refusals++;
				return true;
			},
			joined: () => {
				refusals = 0;
			},
		},
		onHealth,
	);
	return {
		live: () => subscription.live(),
		stop() {
			subscription.stop();
			onSidebar = undefined;
		},
		followSidebar(listener) {
			onSidebar = listener;
			return {
				live: () => subscription.live(),
				stop() {
					if (onSidebar === listener) onSidebar = undefined;
				},
			};
		},
	};
}
