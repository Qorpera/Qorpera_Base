import {
	COMPANY_PATH_PRESENCE_SCHEMA,
	COMPANY_PATH_PRESENCE_TTL_MS,
	type CompanyPathActivity,
	type CompanyPathExtent,
	type CompanyPathPresenceStatement,
	type CompanyPathPresenceView,
	type CompanyPathPresenceWire,
	type CompanyPresenceIdentity,
	type CompanyPresencePathRoutes,
	type CompanyPresenceRoute,
	companyPresenceBytes,
	companyPresenceOverlap,
	companyPresencePaths,
	parseCompanyPathPresence,
	parseCompanyPresenceIdentity,
	parseCompanyPresenceRoutes,
} from "@qorpera/cloud-client/company-path-presence";
import { PresenceSignatures } from "@qorpera/cloud-client/presence-signatures";
import type { RealtimeChannel, RealtimeClient } from "@supabase/realtime-js";
import { withAbortScopes } from "./abort-scope.ts";
import type { CloudCompanyPathControl, CloudCompanyPathRpc } from "./cloud-company-path-gateway.ts";
import {
	type CloudNativeToolBinding,
	type CloudNativeToolIdentity,
	cloudToolRequest,
	parseCloudNativeToolBinding,
} from "./cloud-native-tool-authority.ts";

type PresenceClient = Pick<RealtimeClient, "channel" | "removeChannel">;
export interface CloudCompanyPathPresence {
	observe(
		path: string,
		extent: CompanyPathExtent,
		activity: CompanyPathActivity,
		signal: AbortSignal,
	): Promise<CompanyPathPresenceView>;
	close(): Promise<void>;
}
export type CloudCompanyPathPresenceFactory = (
	binding: CloudNativeToolBinding,
	identity: CloudNativeToolIdentity,
	signal: AbortSignal,
) => CloudCompanyPathPresence | undefined;

const OBSERVATION_DEADLINE_MS = 2000;
const RENEWAL_MS = 10_000;

function unavailableView(path: string): CompanyPathPresenceView {
	return {
		schema: "qorpera.company-path-presence-view/v1",
		state: "unavailable",
		observedAt: Date.now(),
		paths: [{ path, participants: [] }],
	};
}

export async function observeCloudCompanyPathPresence(
	presence: CloudCompanyPathPresence | undefined,
	path: string,
	extent: CompanyPathExtent,
	activity: CompanyPathActivity,
	signal: AbortSignal,
): Promise<CompanyPathPresenceView | undefined> {
	if (!presence) return undefined;
	try {
		return await cloudToolRequest(
			(requestSignal) => presence.observe(path, extent, activity, requestSignal),
			signal,
			OBSERVATION_DEADLINE_MS,
		);
	} catch {
		return unavailableView(path);
	}
}

function closed(value: unknown, keys: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join() !== keys)
		throw new Error("INVALID_NATIVE_PRESENCE_RESPONSE");
	return value as Record<string, unknown>;
}
interface Claim {
	path: string;
	extent: CompanyPathExtent;
	activity: CompanyPathActivity;
}

export class CloudNativeCompanyPresence implements CloudCompanyPathPresence {
	readonly #binding: CloudNativeToolBinding;
	readonly #identity: CloudNativeToolIdentity;
	readonly #control: CloudCompanyPathControl;
	readonly #clientFactory: () => PresenceClient;
	readonly #lazy: boolean;
	#client: PresenceClient | undefined;
	readonly #stop = new AbortController();
	readonly #parentSignal: AbortSignal;
	readonly #signal: AbortSignal;
	readonly #signatures = new PresenceSignatures();
	readonly #clientId = crypto.randomUUID();
	#timer: ReturnType<typeof setInterval> | undefined;
	#idleTimer: ReturnType<typeof setTimeout> | undefined;
	readonly #onParentAbort: () => void;
	#activated = false;
	#registered = false;
	#channel: RealtimeChannel | undefined;
	#connected = false;
	#closed = false;
	#closing: Promise<void> | undefined;
	#pending: Promise<void> | undefined;
	#claims: Claim[] = [];
	#revision = 0;
	#publishedRevision = 0;
	#sequence = 0;
	#registration: CompanyPresenceIdentity | undefined;
	#statements: CompanyPathPresenceWire[] = [];
	#truncated = false;
	readonly #seen = new Map<string, number>();

	constructor(options: {
		binding: CloudNativeToolBinding;
		identity: CloudNativeToolIdentity;
		control: CloudCompanyPathControl;
		client: PresenceClient | (() => PresenceClient);
		signal: AbortSignal;
		lazy?: boolean;
	}) {
		if (options.identity.audienceKind !== "company" || options.identity.runId !== options.binding.runId)
			throw new Error("INVALID_NATIVE_PRESENCE_AUDIENCE");
		this.#binding = parseCloudNativeToolBinding(options.binding);
		this.#identity = Object.freeze({ ...options.identity });
		this.#control = options.control;
		this.#lazy = options.lazy === true;
		if (typeof options.client === "function") {
			this.#clientFactory = options.client;
		} else {
			const fixed = options.client;
			this.#client = fixed;
			this.#clientFactory = () => fixed;
		}
		this.#parentSignal = options.signal;
		this.#signal = this.#stop.signal;
		this.#onParentAbort = () => {
			this.#stop.abort(this.#parentSignal.reason);
			void this.close();
		};
		if (this.#parentSignal.aborted) {
			this.#stop.abort(this.#parentSignal.reason);
		} else {
			this.#parentSignal.addEventListener("abort", this.#onParentAbort, { once: true });
		}
		if (!this.#lazy) {
			this.#activate();
			if (this.#signal.aborted) void this.close();
			else void this.#refresh();
		} else if (this.#signal.aborted) {
			void this.close();
		}
	}

	#activate(): void {
		if (this.#activated || this.#closed) return;
		this.#activated = true;
		if (this.#lazy) return;
		this.#timer = setInterval(() => {
			void this.#refresh();
		}, RENEWAL_MS);
		this.#timer.unref?.();
	}

	#clearIdleTimer(): void {
		if (!this.#idleTimer) return;
		clearTimeout(this.#idleTimer);
		this.#idleTimer = undefined;
	}

	#scheduleIdleDisconnect(): void {
		if (!this.#lazy || this.#closed) return;
		this.#clearIdleTimer();
		this.#idleTimer = setTimeout(() => {
			this.#idleTimer = undefined;
			if (this.#closed || this.#pending) return;
			this.#registration = undefined;
			this.#claims = [];
			if (this.#channel) this.#disconnect(this.#channel);
			if (this.#registered) {
				this.#registered = false;
				void this.#call(
					"qorpera_native_presence_forget",
					{ p_binding: this.#binding, p_client_id: this.#clientId },
					new AbortController().signal,
				).catch(() => undefined);
			}
		}, COMPANY_PATH_PRESENCE_TTL_MS);
		this.#idleTimer.unref?.();
	}

	#presenceClient(): PresenceClient {
		if (!this.#client) this.#client = this.#clientFactory();
		return this.#client;
	}

	#call(method: CloudCompanyPathRpc, args: Record<string, unknown>, signal = this.#signal): Promise<unknown> {
		return cloudToolRequest((requestSignal) => this.#control.call(method, args, requestSignal), signal, 3000);
	}
	async #scope(paths: string[], signal: AbortSignal): Promise<CompanyPresencePathRoutes[]> {
		const row = closed(
			await this.#call(
				"qorpera_company_presence_scope",
				{
					p_environment_id: this.#identity.environmentId,
					p_binding: this.#binding,
					p_paths: paths,
				},
				signal,
			),
			"companyId,environmentId,paths,schema",
		);
		if (
			row.schema !== "qorpera.company-presence-scope/v1" ||
			row.companyId !== this.#identity.companyId ||
			row.environmentId !== this.#identity.environmentId
		)
			throw new Error("NATIVE_PRESENCE_SCOPE_CHANGED");
		const scoped = parseCompanyPresenceRoutes(row.paths, paths);
		if (scoped.some((item) => !item.routes.some((route) => route.path === item.path)))
			throw new Error("NATIVE_PRESENCE_PATH_UNAVAILABLE");
		return scoped;
	}
	#current(value: CompanyPathPresenceWire): boolean {
		const now = Date.now();
		return (
			value.companyId === this.#identity.companyId &&
			value.environmentId === this.#identity.environmentId &&
			value.expiresAt > now &&
			value.issuedAt <= now + 2000 &&
			value.issuedAt >= now - COMPANY_PATH_PRESENCE_TTL_MS
		);
	}
	#readState(channel: RealtimeChannel): void {
		if (this.#closed || channel !== this.#channel || !this.#connected) return;
		const state = Object.entries(channel.presenceState());
		this.#truncated = state.length > 64;
		this.#statements = [];
		for (const [clientId, metas] of state.slice(0, 64)) {
			if (metas.length > 4) this.#truncated = true;
			for (const meta of metas.slice(0, 4)) {
				try {
					const { presence_ref: _ref, ...payload } = meta;
					const value = parseCompanyPathPresence(payload);
					if (value.clientId === clientId && clientId !== this.#clientId && this.#current(value))
						this.#statements.push(value);
				} catch {
					void 0;
				}
			}
		}
	}
	#disconnect(channel: RealtimeChannel): void {
		if (channel !== this.#channel) return;
		this.#channel = undefined;
		this.#connected = false;
		this.#statements = [];
		if (this.#client) void this.#client.removeChannel(channel).catch(() => undefined);
	}
	#awaitPending(pending: Promise<void>, signal: AbortSignal): Promise<void> {
		if (signal === this.#signal) return pending;
		if (signal.aborted) return Promise.reject(signal.reason ?? new Error("NATIVE_PRESENCE_ABORTED"));
		return new Promise<void>((resolve, reject) => {
			const onAbort = (): void => reject(signal.reason ?? new Error("NATIVE_PRESENCE_ABORTED"));
			signal.addEventListener("abort", onAbort, { once: true });
			pending.then(
				() => {
					signal.removeEventListener("abort", onAbort);
					resolve();
				},
				(error) => {
					signal.removeEventListener("abort", onAbort);
					reject(error);
				},
			);
		});
	}
	#refresh(signal = this.#signal): Promise<void> {
		if (this.#pending) return this.#awaitPending(this.#pending, signal);
		if (this.#closed) return Promise.resolve();
		const pending = this.#tick(signal)
			.catch(() => {
				this.#registration = undefined;
				if (this.#channel) this.#disconnect(this.#channel);
				if (this.#lazy && !this.#closed) {
					this.#clearIdleTimer();
					if (this.#registered) {
						this.#registered = false;
						void this.#call(
							"qorpera_native_presence_forget",
							{ p_binding: this.#binding, p_client_id: this.#clientId },
							new AbortController().signal,
						).catch(() => undefined);
					}
				}
			})
			.finally(() => {
				if (this.#pending === pending) this.#pending = undefined;
			});
		this.#pending = pending;
		return pending;
	}
	#subscribe(next: RealtimeChannel, signal: AbortSignal): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			let settled = false;
			const finish = (error?: Error): void => {
				if (settled) return;
				settled = true;
				clearTimeout(deadline);
				signal.removeEventListener("abort", onAbort);
				if (error) reject(error);
				else resolve();
			};
			const onAbort = (): void => {
				this.#disconnect(next);
				finish(new Error("NATIVE_PRESENCE_SUBSCRIBE_ABORTED"));
			};
			const deadline = setTimeout(() => {
				this.#disconnect(next);
				finish(new Error("NATIVE_PRESENCE_SUBSCRIBE_TIMEOUT"));
			}, OBSERVATION_DEADLINE_MS);
			deadline.unref?.();
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
			next.subscribe((status) => {
				if (this.#closed || next !== this.#channel) {
					finish(new Error("NATIVE_PRESENCE_CHANNEL_CLOSED"));
					return;
				}
				if (status === "SUBSCRIBED") {
					this.#connected = true;
					this.#readState(next);
					if (!settled) {
						finish();
					} else {
						void this.#publish(this.#signal).catch(() => this.#disconnect(next));
					}
				} else if (status === "CLOSED" || status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
					this.#disconnect(next);
					finish(new Error(`NATIVE_PRESENCE_${status}`));
				}
			});
		});
	}
	async #tick(signal: AbortSignal): Promise<void> {
		const publicKey = await this.#signatures.publicKey();
		signal.throwIfAborted();
		const identity = parseCompanyPresenceIdentity(
			await this.#call(
				"qorpera_native_presence_register",
				{
					p_binding: this.#binding,
					p_client_id: this.#clientId,
					p_public_key: publicKey,
				},
				signal,
			),
		);
		this.#registered = true;
		if (
			identity.companyId !== this.#identity.companyId ||
			identity.environmentId !== this.#identity.environmentId ||
			identity.runId !== this.#binding.runId ||
			identity.staffAgentId !== this.#identity.staffAgentId ||
			identity.clientId !== this.#clientId ||
			identity.publicKey !== publicKey ||
			identity.expiresAt <= Date.now() ||
			identity.expiresAt > Date.now() + COMPANY_PATH_PRESENCE_TTL_MS + 2000
		)
			throw new Error("NATIVE_PRESENCE_IDENTITY_CHANGED");
		this.#registration = identity;
		signal.throwIfAborted();
		if (!this.#channel) {
			const next = this.#presenceClient().channel(`qorpera-presence-${identity.companyId}`, {
				config: { private: true, presence: { key: this.#clientId }, broadcast: { self: false } },
			});
			this.#channel = next;
			next.on("presence", { event: "sync" }, () => this.#readState(next));
			await this.#subscribe(next, signal);
			signal.throwIfAborted();
			await this.#publish(signal);
			this.#readState(next);
		} else {
			await this.#publish(signal);
			if (this.#channel) this.#readState(this.#channel);
		}
	}
	async #publish(signal = this.#signal): Promise<void> {
		const channel = this.#channel,
			identity = this.#registration,
			revision = this.#revision;
		if (!channel || !identity || !this.#connected || this.#closed) return;
		const claims = this.#claims.slice();
		const scope = claims.length
			? await this.#scope(
					claims.map((claim) => claim.path),
					signal,
				)
			: [];
		const routes = new Map<string, CompanyPresenceRoute>();
		for (const [index, entry] of scope.entries())
			for (const route of entry.routes) {
				const value: CompanyPresenceRoute = {
					token: route.token,
					relation: route.path === entry.path ? "self" : "below",
					extent: claims[index].extent,
					activity: claims[index].activity,
				};
				routes.set(JSON.stringify(value), value);
			}
		const issuedAt = Date.now(),
			expiresAt = Math.min(identity.expiresAt, issuedAt + COMPANY_PATH_PRESENCE_TTL_MS);
		if (expiresAt <= issuedAt || revision !== this.#revision || this.#closed || channel !== this.#channel) return;
		const statement: CompanyPathPresenceStatement = {
			schema: COMPANY_PATH_PRESENCE_SCHEMA,
			companyId: identity.companyId,
			environmentId: identity.environmentId,
			clientId: identity.clientId,
			sequence: ++this.#sequence,
			issuedAt,
			expiresAt,
			routes: [...routes.values()],
		};
		const signature = await this.#signatures.sign(companyPresenceBytes(statement));
		if (revision !== this.#revision || this.#closed || channel !== this.#channel) return;
		const tracked = await cloudToolRequest(() => channel.track({ ...statement, signature }), signal, 3000);
		if (tracked !== "ok") throw new Error("NATIVE_PRESENCE_PUBLISH_UNAVAILABLE");
		this.#publishedRevision = revision;
	}

	async observe(
		path: string,
		extent: CompanyPathExtent,
		activity: CompanyPathActivity,
		signal: AbortSignal,
	): Promise<CompanyPathPresenceView> {
		const result: CompanyPathPresenceView = {
			schema: "qorpera.company-path-presence-view/v1",
			state: "unavailable",
			observedAt: Date.now(),
			paths: [{ path, participants: [] }],
		};
		try {
			const paths = companyPresencePaths([path]);
			this.#activate();
			this.#claims = [{ path, extent, activity }];
			const targetRevision = ++this.#revision;
			return await withAbortScopes([signal, this.#signal], async (combined) => {
				const hadPending = this.#pending !== undefined;
				await this.#refresh(combined);
				if (hadPending && !this.#closed && this.#publishedRevision < targetRevision) {
					await this.#refresh(combined);
				}
				const scoped = await this.#scope(paths, combined);
				const channel = this.#channel;
				if (!channel || !this.#connected || this.#closed) return result;
				this.#readState(channel);
				this.#scheduleIdleDisconnect();
				const routes = scoped[0].routes;
				const candidates = this.#statements.filter((value) => this.#current(value));
				let partial = this.#truncated || candidates.length > 32;
				const newest = new Map<
					string,
					{
						statement: CompanyPathPresenceWire;
						identity: CompanyPresenceIdentity;
						allowed: CompanyPresencePathRoutes[];
					}
				>();
				for (let index = 0; index < Math.min(32, candidates.length); index += 4) {
					await Promise.all(
						candidates.slice(index, index + 4).map(async (statement) => {
							try {
								const value = await this.#call(
									"qorpera_native_presence_subject",
									{
										p_environment_id: this.#identity.environmentId,
										p_client_id: statement.clientId,
										p_paths: paths,
									},
									combined,
								);
								if (value === null) return;
								const row = closed(value, "identity,paths,schema");
								if (row.schema !== "qorpera.native-presence-subject/v1")
									throw new Error("INVALID_NATIVE_PRESENCE_SUBJECT");
								const identity = parseCompanyPresenceIdentity(row.identity);
								const allowed = parseCompanyPresenceRoutes(row.paths, paths);
								if (
									identity.companyId !== this.#identity.companyId ||
									identity.environmentId !== this.#identity.environmentId ||
									identity.clientId !== statement.clientId ||
									identity.runId === this.#binding.runId ||
									identity.expiresAt < statement.expiresAt ||
									!this.#current(statement)
								)
									return;
								if (
									!(await PresenceSignatures.verify(
										identity.publicKey,
										companyPresenceBytes(statement),
										statement.signature,
									))
								)
									return;
								if (statement.sequence < (this.#seen.get(statement.clientId) ?? 0) || !this.#current(statement))
									return;
								const previous = newest.get(statement.clientId);
								if (!previous || previous.statement.sequence < statement.sequence)
									newest.set(statement.clientId, { statement, identity, allowed });
							} catch {
								partial = true;
							}
						}),
					);
				}
				if (this.#closed || channel !== this.#channel || !this.#connected) return result;
				for (const { statement, identity, allowed } of newest.values()) {
					if (!this.#current(statement) || statement.sequence < (this.#seen.get(statement.clientId) ?? 0))
						continue;
					this.#seen.set(statement.clientId, statement.sequence);
					if (this.#seen.size > 256) this.#seen.delete(this.#seen.keys().next().value!);
					for (const claim of statement.routes) {
						const route = routes.find(
							(route) =>
								route.token === claim.token &&
								allowed[0].routes.some((item) => item.path === route.path && item.token === route.token),
						);
						const overlap = route && companyPresenceOverlap(claim, route.path, path);
						if (
							overlap &&
							!result.paths[0].participants.some(
								(item) =>
									item.runId === identity.runId &&
									item.overlap === overlap &&
									item.activity === claim.activity,
							)
						)
							result.paths[0].participants.push({
								staffAgentId: identity.staffAgentId,
								runId: identity.runId,
								activity: claim.activity,
								overlap,
								expiresAt: statement.expiresAt,
							});
					}
				}
				const current = await this.#scope(paths, combined);
				if (JSON.stringify(current) !== JSON.stringify(scoped) || this.#closed || channel !== this.#channel)
					return { ...result, paths: [{ path, participants: [] }] };
				result.observedAt = Date.now();
				result.paths[0].participants = result.paths[0].participants.filter(
					(item) => item.expiresAt > result.observedAt,
				);
				result.state = partial ? "partial" : "available";
				return result;
			});
		} catch {
			return { ...result, paths: [{ path, participants: [] }] };
		}
	}
	close(): Promise<void> {
		if (this.#closing) return this.#closing;
		this.#closed = true;
		this.#parentSignal.removeEventListener("abort", this.#onParentAbort);
		this.#stop.abort();
		clearInterval(this.#timer);
		this.#timer = undefined;
		this.#clearIdleTimer();
		const channel = this.#channel;
		const client = this.#client;
		const shouldCleanup = this.#registered || channel !== undefined || this.#pending !== undefined;
		this.#channel = undefined;
		this.#connected = false;
		this.#registered = false;
		this.#statements = [];
		this.#claims = [];
		// WHY: lazy instances that never observed skip registration, WS, and forget RPCs on ~99% of turns.
		if (!shouldCleanup) {
			this.#closing = Promise.resolve();
			return this.#closing;
		}
		this.#closing = (async () => {
			await this.#pending;
			await Promise.allSettled([
				...(channel && client ? [client.removeChannel(channel)] : []),
				this.#call(
					"qorpera_native_presence_forget",
					{ p_binding: this.#binding, p_client_id: this.#clientId },
					new AbortController().signal,
				),
			]);
		})();
		return this.#closing;
	}
}
