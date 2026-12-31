import { PresenceSignatures } from "@qorpera/cloud-client/presence-signatures";
import { REALTIME_SUBSCRIBE_STATES, type RealtimeChannel } from "@supabase/supabase-js";
import { holdsClaudeKey } from "./claude-key-text.ts";
import { type Cloud, CloudRpcError } from "./client.ts";
import { array, cloudRecord, cloudUuid, UUID_PATTERN } from "./parse.ts";
import { freeTopicWithin, heldChannels } from "./realtime-channel.ts";

export type FoundingField = "name" | "vision" | "role";

export interface FoundingPresenceTab {
	clientId: string;
	userId: string;
	visible: boolean;
	field: FoundingField | null;
}

export interface FoundingLive {
	clientId: string;
	userId: string;
	field: FoundingField;
	text: string;
	caret: number | null;
	typing: boolean;
	own: boolean;
}

export type FoundingPresenceHealth = "connecting" | "connected" | "degraded" | "unavailable" | "stopped";

export interface FoundingPresenceListener {
	tabs(tabs: FoundingPresenceTab[]): void;
	live(live: FoundingLive): void;
	health(health: FoundingPresenceHealth): void;
}

export interface FoundingPresenceHandle {
	setState(visible: boolean, field: FoundingField | null): void;
	sendLive(field: FoundingField, text: string, caret: number | null, typing: boolean, own: boolean): void;
	stop(): Promise<void>;
}

export const FOUNDING_LIVE_MAX_UNITS = 5000;
const IDENTITY_TTL_MS = 60_000;
const MAX_TRACKED_CLIENTS = 512;
const MAX_REPLAY_GUARD_CLIENTS = 4_096;

function capMap<K, V>(map: Map<K, V>, max: number): void {
	while (map.size > max) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}
const UNKNOWN_TTL_MS = 5_000;
const SYNC_RETRY_MS = 3_000;
const HEARTBEAT_MS = 60_000;
const RETRY_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const FIELDS: readonly FoundingField[] = ["name", "vision", "role"];
const SIGNATURE = /^[A-Za-z0-9+/]{40,240}={0,2}$/;

function field(value: unknown): FoundingField | null | undefined {
	if (value === null) return null;
	return FIELDS.find((item) => item === value);
}

function sequenceOf(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function signedBytes(
	profileId: string,
	clientId: string,
	sequence: number,
	kind: "state" | "live",
	body: readonly unknown[],
): Uint8Array<ArrayBuffer> {
	return new TextEncoder().encode(
		JSON.stringify(["qorpera.founding-presence/v1", profileId, clientId, sequence, kind, ...body]),
	);
}

interface Identity {
	clientId: string;
	userId: string;
	publicKey: string;
}

function identity(value: unknown): Identity {
	const input = cloudRecord(value, "table presence device");
	if (typeof input.public_key !== "string" || !SIGNATURE.test(input.public_key))
		throw new Error("Invalid table presence key");
	return {
		clientId: cloudUuid(input.client_id, "table presence device"),
		userId: cloudUuid(input.user_id, "table presence person"),
		publicKey: input.public_key,
	};
}

export function joinFoundingPresence(
	cloud: Cloud,
	profileId: string,
	listener: FoundingPresenceListener,
): FoundingPresenceHandle {
	const clientId = crypto.randomUUID();
	const topic = `qorpera-founding-${profileId}`;
	const signatures = new PresenceSignatures();
	let stopped = false;
	let channel: RealtimeChannel | undefined;
	let subscribed = false;
	let connectGeneration = 0;
	let removal: Promise<unknown> = Promise.resolve();
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let failures = 0;
	let registration: Promise<void> | undefined;
	let state: { visible: boolean; field: FoundingField | null } = { visible: true, field: null };
	let sequence = 0;
	let outbound = Promise.resolve();
	let syncGeneration = 0;
	let syncTimer: ReturnType<typeof setTimeout> | undefined;
	const identities = new Map<string, { identity: Identity | undefined; at: number }>();
	const lookups = new Map<string, Promise<Identity | undefined>>();
	const lastState = new Map<string, number>();
	const lastLive = new Map<string, number>();
	const inbound = new Map<string, Promise<void>>();
	const lifetime = new AbortController();
	let reported = "";

	const report = (tabs: FoundingPresenceTab[]): void => {
		const key = JSON.stringify(tabs.map((tab) => [tab.clientId, tab.userId, tab.visible, tab.field]).sort());
		if (key === reported) return;
		reported = key;
		listener.tabs(tabs);
	};

	const finalRefusal = (error: unknown): boolean =>
		error instanceof CloudRpcError && (error.missing || error.code === "42501");

	const end = (health: FoundingPresenceHealth, leave = true): void => {
		stopped = true;
		subscribed = false;
		// WHY: Abort in-flight presence RPCs and release cached client maps when presence stops.
		lifetime.abort();
		clearTimeout(retryTimer);
		clearTimeout(syncTimer);
		clearInterval(heartbeat);
		const active = channel;
		channel = undefined;
		if (leave && (active || heldChannels(cloud.supabase, topic).length > 0)) {
			void freeTopicWithin(cloud.supabase, topic, active);
		}
		identities.clear();
		lookups.clear();
		lastState.clear();
		lastLive.clear();
		report([]);
		listener.health(health);
	};

	const register = (): Promise<void> => {
		registration ??= signatures
			.publicKey()
			.then((publicKey) =>
				cloud.rpc(
					"qorpera_register_founding_presence",
					{
						p_profile_id: profileId,
						p_client_id: clientId,
						p_public_key: publicKey,
					},
					lifetime.signal,
				),
			)
			.then(() => undefined)
			.finally(() => {
				registration = undefined;
			});
		return registration;
	};

	const resolve = async (remotes: readonly string[]): Promise<Map<string, Identity>> => {
		const resolved = new Map<string, Identity>();
		const waits: Promise<void>[] = [];
		const unknown: string[] = [];
		const now = Date.now();
		for (const [id, entry] of identities) {
			if (now - entry.at >= (entry.identity ? IDENTITY_TTL_MS : UNKNOWN_TTL_MS)) identities.delete(id);
		}
		for (const remote of new Set(remotes)) {
			const known = identities.get(remote);
			if (known && now - known.at < (known.identity ? IDENTITY_TTL_MS : UNKNOWN_TTL_MS)) {
				if (known.identity) resolved.set(remote, known.identity);
				continue;
			}
			const pending = lookups.get(remote);
			if (pending)
				waits.push(
					pending.then((who) => {
						if (who) resolved.set(remote, who);
					}),
				);
			else unknown.push(remote);
		}
		if (unknown.length > 0) {
			const batch = cloud
				.rpc("qorpera_list_founding_presence", { p_profile_id: profileId, p_client_ids: unknown }, lifetime.signal)
				.then((value) => {
					const found = new Map(
						array(value, "table presence devices")
							.map(identity)
							.map((who) => [who.clientId, who] as const),
					);
					const at = Date.now();
					for (const remote of unknown) {
						const knownIdentity = found.get(remote);
						identities.set(remote, { identity: knownIdentity, at });
						if (!knownIdentity) {
							lastState.delete(remote);
							lastLive.delete(remote);
						}
					}
					capMap(identities, MAX_TRACKED_CLIENTS);
					return found;
				});
			for (const remote of unknown) {
				const one = batch.then((found) => found.get(remote));
				lookups.set(remote, one);
				void one.then(
					() => lookups.delete(remote),
					() => lookups.delete(remote),
				);
				waits.push(
					one.then((who) => {
						if (who) resolved.set(remote, who);
					}),
				);
			}
		}
		await Promise.all(waits);
		return resolved;
	};

	const publish = (kind: "state" | "live", body: readonly unknown[], payload: Record<string, unknown>): void => {
		if (stopped || !subscribed || !channel) return;
		const target = channel;
		const number = ++sequence;
		outbound = outbound
			.then(async () => {
				if (stopped || target !== channel) return;
				const signature = await signatures.sign(signedBytes(profileId, clientId, number, kind, body));
				if (stopped || target !== channel) return;
				if (kind === "state") await target.track({ ...payload, sequence: number, signature });
				else
					await target.send({
						type: "broadcast",
						event: "live",
						payload: { ...payload, client_id: clientId, sequence: number, signature },
					});
			})
			.catch(() => undefined);
	};

	const track = (): void => publish("state", [state.visible, state.field], { ...state });

	const sync = (source: RealtimeChannel): void => {
		if (source !== channel || stopped) return;
		clearTimeout(syncTimer);
		syncTimer = undefined;
		const generation = ++syncGeneration;
		const candidates = Object.entries(source.presenceState<Record<string, unknown>>()).flatMap(([key, metas]) => {
			const remote = key.toLowerCase();
			if (remote === clientId || !UUID_PATTERN.test(remote)) return [];
			return metas.flatMap((meta) => {
				const at = field(meta.field);
				const number = sequenceOf(meta.sequence);
				return typeof meta.visible === "boolean" &&
					at !== undefined &&
					number !== undefined &&
					typeof meta.signature === "string"
					? [{ remote, visible: meta.visible, field: at, number, signature: meta.signature }]
					: [];
			});
		});
		resolve(candidates.map((candidate) => candidate.remote))
			.then(async (who) => {
				const checked = await Promise.all(
					candidates.map(async (candidate) => {
						const person = who.get(candidate.remote);
						const bytes = signedBytes(profileId, candidate.remote, candidate.number, "state", [
							candidate.visible,
							candidate.field,
						]);
						return person && (await PresenceSignatures.verify(person.publicKey, bytes, candidate.signature))
							? { ...candidate, userId: person.userId }
							: undefined;
					}),
				);
				if (source !== channel || stopped || generation !== syncGeneration) return;
				const newest = new Map<string, NonNullable<(typeof checked)[number]>>();
				for (const tab of checked) {
					if (!tab || tab.number < (lastState.get(tab.remote) ?? 0)) continue;
					const prior = newest.get(tab.remote);
					if (!prior || prior.number < tab.number) newest.set(tab.remote, tab);
				}
				for (const tab of newest.values()) lastState.set(tab.remote, tab.number);
				capMap(lastState, MAX_REPLAY_GUARD_CLIENTS);
				report(
					[...newest.values()].map((tab) => ({
						clientId: tab.remote,
						userId: tab.userId,
						visible: tab.visible,
						field: tab.field,
					})),
				);
			})
			.catch(() => {
				if (source !== channel || stopped || generation !== syncGeneration) return;
				syncTimer = setTimeout(() => {
					syncTimer = undefined;
					if (generation === syncGeneration) sync(source);
				}, SYNC_RETRY_MS);
			});
	};

	const received = (source: RealtimeChannel, payload: unknown): void => {
		if (source !== channel || stopped || !payload || typeof payload !== "object" || Array.isArray(payload)) return;
		const data = payload as Record<string, unknown>;
		const at = field(data.field);
		const number = sequenceOf(data.sequence);
		const remote = typeof data.client_id === "string" ? data.client_id.toLowerCase() : "";
		const text = typeof data.text === "string" && data.text.length <= FOUNDING_LIVE_MAX_UNITS ? data.text : undefined;
		const caret =
			data.caret === null
				? null
				: typeof data.caret === "number" && Number.isSafeInteger(data.caret) && data.caret >= 0
					? data.caret
					: undefined;
		const typing = data.typing;
		const own = data.own;
		const signature = data.signature;
		if (
			!at ||
			number === undefined ||
			remote === clientId ||
			!UUID_PATTERN.test(remote) ||
			text === undefined ||
			caret === undefined ||
			(caret !== null && caret > text.length) ||
			typeof typing !== "boolean" ||
			typeof own !== "boolean" ||
			typeof signature !== "string"
		)
			return;
		const turn = (inbound.get(remote) ?? Promise.resolve())
			.then(async () => {
				const person = (await resolve([remote])).get(remote);
				if (!person || number <= (lastLive.get(remote) ?? 0)) return;
				const bytes = signedBytes(profileId, remote, number, "live", [at, text, caret, typing, own]);
				if (!(await PresenceSignatures.verify(person.publicKey, bytes, signature))) return;
				if (source !== channel || stopped || number <= (lastLive.get(remote) ?? 0)) return;
				lastLive.set(remote, number);
				capMap(lastLive, MAX_REPLAY_GUARD_CLIENTS);
				listener.live({ clientId: remote, userId: person.userId, field: at, text, caret, typing, own });
			})
			.catch(() => undefined)
			.finally(() => {
				if (inbound.get(remote) === turn) inbound.delete(remote);
			});
		inbound.set(remote, turn);
	};

	const retry = (failed: RealtimeChannel | undefined): void => {
		if (stopped || retryTimer) return;
		subscribed = false;
		clearTimeout(syncTimer);
		syncTimer = undefined;
		if (failed && failed === channel) {
			channel = undefined;
			removal = freeTopicWithin(cloud.supabase, topic, failed).then(() => undefined);
		}
		report([]);
		listener.health("degraded");
		const delay = Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** Math.min(failures, 5));
		failures++;
		retryTimer = setTimeout(() => {
			retryTimer = undefined;
			connect();
		}, delay);
	};

	const connect = (): void => {
		if (stopped) return;
		const generation = ++connectGeneration;
		listener.health("connecting");
		Promise.all([removal, register()])
			.then(async () => {
				if (stopped || generation !== connectGeneration) return;
				const previous = channel;
				channel = undefined;
				// WHY: Wait until no leaving channel holds the topic before calling channel(topic), or subscribe() becomes a no-op.
				const freed = await freeTopicWithin(cloud.supabase, topic, previous);
				if (stopped || generation !== connectGeneration) return;
				if (!freed) {
					retry(undefined);
					return;
				}
				const next = cloud.supabase.channel(topic, {
					config: { private: true, presence: { key: clientId }, broadcast: { self: false } },
				});
				channel = next;
				next.on("presence", { event: "sync" }, () => sync(next));
				next.on("broadcast", { event: "live" }, (message: { payload?: unknown }) =>
					received(next, message.payload),
				);
				next.subscribe((status) => {
					if (next !== channel || stopped) return;
					if (status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED) {
						subscribed = true;
						failures = 0;
						listener.health("connected");
						track();
					} else if (
						status === REALTIME_SUBSCRIBE_STATES.CHANNEL_ERROR ||
						status === REALTIME_SUBSCRIBE_STATES.TIMED_OUT ||
						status === REALTIME_SUBSCRIBE_STATES.CLOSED
					)
						retry(next);
				});
			})
			.catch((error: unknown) => {
				if (stopped || generation !== connectGeneration) return;
				if (finalRefusal(error)) end("unavailable");
				else retry(undefined);
			});
	};

	connect();
	heartbeat = setInterval(() => {
		const active = channel;
		if (stopped || !active) return;
		register().catch((error: unknown) => {
			// WHY: Belt-and-braces guard so a late heartbeat failure cannot tear down a replaced channel if registration coalescing ever changes.
			if (stopped || active !== channel) return;
			if (finalRefusal(error)) end("unavailable");
			else retry(active);
		});
	}, HEARTBEAT_MS);

	return {
		setState(visible, at) {
			if (state.visible === visible && state.field === at) return;
			state = { visible, field: at };
			track();
		},
		sendLive(at, text, caret, typing, own) {
			if (holdsClaudeKey(text)) return;
			const words = text.slice(0, FOUNDING_LIVE_MAX_UNITS);
			const place = caret === null ? null : Math.max(0, Math.min(caret, words.length));
			publish("live", [at, words, place, typing, own], { field: at, text: words, caret: place, typing, own });
		},
		async stop() {
			if (stopped) return;
			const active = channel;
			channel = undefined;
			end("stopped", false);
			if (active || heldChannels(cloud.supabase, topic).length > 0) {
				await freeTopicWithin(cloud.supabase, topic, active);
			}
			await registration?.catch(() => undefined);
			await cloud
				.rpc("qorpera_unregister_founding_presence", { p_profile_id: profileId, p_client_id: clientId })
				.catch(() => undefined);
		},
	};
}
