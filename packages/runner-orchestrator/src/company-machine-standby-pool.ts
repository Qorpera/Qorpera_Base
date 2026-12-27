import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CODING_MACHINE_BASE_CONFIG, type CodingMachineStandbyClaim } from "./coding-machine.ts";
import { COMPANY_MACHINE_QEMU_CONF, lxdCompanyMachineName } from "./company-machine.ts";
import { setGuestClock } from "./company-machine-pause.ts";
import type { LxdClient, LxdCreateInstanceRequest, LxdImageClient, LxdStandbyClient } from "./lxd-client.ts";
import { MACHINE_STANDBY_SCHEMA, MACHINE_WARM_STANDBY_VM_NAME } from "./runtime-node-inventory.ts";

export const MACHINE_STANDBY_VM_PREFIX = "qorpera-machine-standby-";
export const MACHINE_STANDBY_VM_NAME = /^qorpera-machine-standby-[0-9a-f]{24}$/;
export const MACHINE_STANDBY_MAX_POOL_SIZE = 32;
export const MACHINE_STANDBY_CONCURRENCY = 2;

const HEX_64 = /^[0-9a-f]{64}$/;
const WARM_BOOT_TIMEOUT_MS = 60_000;
const WARM_BOOT_POLL_MS = 250;
const WARM_IPV4_TIMEOUT_MS = 4_000;
const WARM_IPV4_POLL_MS = 40;
const WARM_BASIC_CHECK = ["/usr/bin/systemctl", "is-active", "--quiet", "basic.target"] as const;
const WARM_IPV4_CHECK = ["/bin/sh", "-c", "ip -4 -o addr show scope global | grep -q 'inet '"] as const;

export type CompanyMachineStandbyLxdClient = Pick<
	LxdClient,
	"getInstance" | "createInstance" | "setInstancePower" | "deleteInstance" | "execInstance"
> &
	LxdStandbyClient &
	Partial<LxdImageClient>;

export interface CompanyMachineStandbyPolicy {
	readonly project: string;
	readonly imageFingerprint: string;
	readonly storagePool: string;
	readonly cpus: number;
	readonly memoryBytes: number;
	readonly rootDiskBytes: number;
}

export interface WarmMachineStandbyRecord {
	readonly placementId: string;
	readonly imageFingerprint: string;
	readonly cpus: number;
	readonly memoryBytes: number;
	readonly rootDiskBytes: number;
}

export interface CompanyMachineStandbyPoolOptions {
	readonly lxd: CompanyMachineStandbyLxdClient;
	readonly policy: CompanyMachineStandbyPolicy;
	readonly standbyPoolSize?: number;
	readonly warm?: boolean;
	readonly warmBootTimeoutMs?: number;
	readonly warmBootPollMs?: number;
	readonly warmIpv4TimeoutMs?: number;
	readonly registerStandby?: (record: WarmMachineStandbyRecord, signal: AbortSignal) => Promise<void>;
	readonly unregisterStandby?: (placementId: string, signal: AbortSignal) => Promise<void>;
	readonly syncStandbys?: (placementIds: readonly string[], signal: AbortSignal) => Promise<void>;
	readonly replenishBackoffMs?: number;
	readonly cleanupTimeoutMs?: number;
	readonly report?: (event: Record<string, unknown>) => void;
}

interface StandbyEntry {
	readonly name: string;
	readonly placementId?: string;
	readonly warm: boolean;
	readonly imageFingerprint: string;
	readonly storagePool: string;
	readonly cpus: number;
	readonly memoryBytes: number;
	readonly rootDiskBytes: number;
	readonly createdAt: number;
}

interface ProvisionHandle {
	readonly name: string;
	readonly controller: AbortController;
	readonly done: Promise<void>;
}

export class CompanyMachineStandbyPool {
	readonly #lxd: CompanyMachineStandbyLxdClient;
	readonly #policy: CompanyMachineStandbyPolicy;
	readonly #standbyPoolSize: number;
	readonly #warm: boolean;
	readonly #warmBootTimeoutMs: number;
	readonly #warmBootPollMs: number;
	readonly #warmIpv4TimeoutMs: number;
	readonly #registerStandby?: (record: WarmMachineStandbyRecord, signal: AbortSignal) => Promise<void>;
	readonly #unregisterStandby?: (placementId: string, signal: AbortSignal) => Promise<void>;
	readonly #syncStandbys?: (placementIds: readonly string[], signal: AbortSignal) => Promise<void>;
	readonly #replenishBackoffMs: number;
	readonly #cleanupTimeoutMs: number;
	readonly #report: (event: Record<string, unknown>) => void;

	readonly #shutdown = new AbortController();
	readonly #ready: StandbyEntry[] = [];
	readonly #provisions = new Set<ProvisionHandle>();
	readonly #claiming = new Set<string>();
	readonly #ownedNames = new Set<string>();
	readonly #destroyTasks = new Set<Promise<unknown>>();
	#retryTimer: ReturnType<typeof setTimeout> | undefined;
	#failures = 0;
	#closed = false;

	constructor(options: CompanyMachineStandbyPoolOptions) {
		if (!HEX_64.test(options.policy.imageFingerprint)) throw new Error("MACHINE_STANDBY_POOL_CONFIG_INVALID");
		const size = options.standbyPoolSize ?? 0;
		if (!Number.isSafeInteger(size) || size < 0 || size > MACHINE_STANDBY_MAX_POOL_SIZE)
			throw new Error("MACHINE_STANDBY_POOL_CONFIG_INVALID");
		this.#lxd = options.lxd;
		this.#policy = options.policy;
		this.#standbyPoolSize = size;
		this.#warm = options.warm === true;
		this.#warmBootTimeoutMs = options.warmBootTimeoutMs ?? WARM_BOOT_TIMEOUT_MS;
		this.#warmBootPollMs = options.warmBootPollMs ?? WARM_BOOT_POLL_MS;
		this.#warmIpv4TimeoutMs = options.warmIpv4TimeoutMs ?? WARM_IPV4_TIMEOUT_MS;
		this.#registerStandby = options.registerStandby;
		this.#unregisterStandby = options.unregisterStandby;
		this.#syncStandbys = options.syncStandbys;
		this.#replenishBackoffMs = options.replenishBackoffMs ?? 5_000;
		this.#cleanupTimeoutMs = options.cleanupTimeoutMs ?? 30_000;
		const report = options.report;
		this.#report = (event) => {
			try {
				report?.(event);
			} catch {
				undefined;
			}
		};
	}

	get size(): number {
		return this.#standbyPoolSize;
	}

	get warm(): boolean {
		return this.#warm;
	}

	readyCount(): number {
		return this.#ready.length;
	}

	start(): void {
		if (this.#closed || this.#standbyPoolSize === 0) return;
		this.#ensureReplenished();
	}

	async claimStandby(
		project: string,
		request: LxdCreateInstanceRequest,
		signal: AbortSignal,
	): Promise<CodingMachineStandbyClaim | null> {
		if (this.#closed || this.#standbyPoolSize === 0) return null;
		if (project !== this.#policy.project) return null;
		const fingerprint = request.source.fingerprint;
		if (fingerprint !== this.#policy.imageFingerprint) return null;
		const cpus = Number(request.config["limits.cpu"]);
		const memoryBytes = Number(request.config["limits.memory"]);
		const rootDevice = request.devices.root;
		const rootDiskBytes = Number(rootDevice?.size);
		if (
			!Number.isSafeInteger(cpus) ||
			cpus < 1 ||
			cpus > 64 ||
			!Number.isSafeInteger(memoryBytes) ||
			memoryBytes < 1073741824 ||
			!rootDevice ||
			rootDevice.pool !== this.#policy.storagePool ||
			!Number.isSafeInteger(rootDiskBytes) ||
			rootDiskBytes < this.#policy.rootDiskBytes
		) {
			return null;
		}
		if (this.#warm) {
			return this.#claimWarmStandby(request, fingerprint, cpus, memoryBytes, rootDiskBytes, signal);
		}
		return this.#claimStoppedStandby(request, fingerprint, signal);
	}

	async #claimWarmStandby(
		request: LxdCreateInstanceRequest,
		fingerprint: string,
		cpus: number,
		memoryBytes: number,
		rootDiskBytes: number,
		signal: AbortSignal,
	): Promise<CodingMachineStandbyClaim | null> {
		const idx = this.#ready.findIndex((entry) => entry.warm && entry.name === request.name);
		if (idx < 0) {
			const stray = await this.#lxd.getInstance(this.#policy.project, request.name, signal);
			if (stray && stray.config["user.qorpera.schema"] === MACHINE_STANDBY_SCHEMA) {
				await this.#destroyStandbyVm(request.name);
			}
			this.#ensureReplenished();
			return null;
		}
		const [entry] = this.#ready.splice(idx, 1);
		if (!entry) return null;
		this.#claiming.add(entry.name);
		let claimed = false;
		try {
			const compatible =
				cpus >= entry.cpus && memoryBytes === entry.memoryBytes && rootDiskBytes === entry.rootDiskBytes;
			const live = compatible ? await this.#lxd.getInstance(this.#policy.project, entry.name, signal) : undefined;
			const validLive =
				live !== undefined &&
				live.config["user.qorpera.schema"] === MACHINE_STANDBY_SCHEMA &&
				live.config["user.qorpera.standby_image"] === fingerprint &&
				((live.status === "Frozen" && live.statusCode === 110) ||
					(live.status === "Stopped" && live.statusCode === 102));
			if (!compatible || !validLive || !live) {
				await this.#destroyStandbyVm(entry.name);
				return null;
			}
			try {
				if (live.statusCode === 110) {
					await this.#lxd.setInstancePower(this.#policy.project, entry.name, "unfreeze", signal);
					await setGuestClock(this.#lxd, this.#policy.project, entry.name, signal);
					await this.#lxd.updateInstanceConfig(
						this.#policy.project,
						entry.name,
						{ config: request.config, devices: request.devices },
						signal,
					);
					await this.#waitForIpv4(entry.name, signal);
				} else {
					await this.#lxd.updateInstanceConfig(
						this.#policy.project,
						entry.name,
						{ config: request.config, devices: request.devices },
						signal,
					);
					await this.#lxd.setInstancePower(this.#policy.project, entry.name, "start", signal);
				}
				this.#ownedNames.delete(entry.name);
				claimed = true;
			} catch (error) {
				await this.#destroyStandbyVm(entry.name);
				if (signal.aborted) throw error;
				return null;
			}
		} finally {
			this.#claiming.delete(entry.name);
		}
		if (claimed) {
			this.#ensureReplenished();
			this.#report({
				event: "machine-standby-claimed",
				mode: "warm",
				standbyName: entry.name,
				instanceName: request.name,
				imageFingerprint: fingerprint,
			});
			return { operationId: randomUUID(), started: true, startOperationId: randomUUID() };
		}
		return null;
	}

	async #claimStoppedStandby(
		request: LxdCreateInstanceRequest,
		fingerprint: string,
		signal: AbortSignal,
	): Promise<CodingMachineStandbyClaim | null> {
		while (true) {
			const idx = this.#ready.findIndex((entry) => !entry.warm);
			if (idx < 0) break;
			const [entry] = this.#ready.splice(idx, 1);
			if (!entry) break;
			this.#claiming.add(entry.name);
			let claimed = false;
			let stopTrying = false;
			try {
				const live = await this.#lxd.getInstance(this.#policy.project, entry.name, signal);
				if (
					!live ||
					live.status !== "Stopped" ||
					live.statusCode !== 102 ||
					live.config["user.qorpera.schema"] !== MACHINE_STANDBY_SCHEMA ||
					live.config["user.qorpera.standby_image"] !== fingerprint
				) {
					this.#trackDestroy(this.#destroyStandbyVm(entry.name));
					continue;
				}
				try {
					await this.#lxd.updateInstanceConfig(
						this.#policy.project,
						entry.name,
						{ config: request.config, devices: request.devices },
						signal,
					);
				} catch (error) {
					const removed = await this.#trackDestroy(this.#destroyStandbyVm(entry.name));
					if (signal.aborted || !removed) throw error;
					stopTrying = true;
				}
				if (!stopTrying) {
					try {
						await this.#lxd.renameInstance(this.#policy.project, entry.name, request.name, signal);
					} catch (error) {
						await this.#trackDestroy(this.#destroyStandbyVm(entry.name));
						throw error;
					}
					this.#ownedNames.delete(entry.name);
					claimed = true;
				}
			} finally {
				this.#claiming.delete(entry.name);
			}
			if (claimed) {
				this.#ensureReplenished();
				this.#report({
					event: "machine-standby-claimed",
					mode: "stopped",
					standbyName: entry.name,
					instanceName: request.name,
					imageFingerprint: fingerprint,
				});
				return { operationId: randomUUID() };
			}
			if (stopTrying) break;
		}
		this.#ensureReplenished();
		return null;
	}

	async sweepOrphans(signal: AbortSignal): Promise<string[]> {
		const instances = await this.#lxd.listInstances(this.#policy.project, signal);
		const removed: string[] = [];
		for (const inst of instances) {
			signal.throwIfAborted();
			const isStandby =
				inst.name.startsWith(MACHINE_STANDBY_VM_PREFIX) ||
				(MACHINE_WARM_STANDBY_VM_NAME.test(inst.name) &&
					inst.config["user.qorpera.schema"] === MACHINE_STANDBY_SCHEMA);
			if (!isStandby) continue;
			if (this.#ownedNames.has(inst.name)) continue;
			await this.#destroyStandbyVm(inst.name);
			removed.push(inst.name);
		}
		if (this.#syncStandbys) {
			const liveIds = this.#ready.flatMap((entry) => (entry.placementId ? [entry.placementId] : []));
			await this.#syncStandbys(liveIds, signal);
		}
		return removed;
	}

	async waitIdle(): Promise<void> {
		while (this.#provisions.size > 0 || this.#destroyTasks.size > 0) {
			await Promise.all([
				...[...this.#provisions].map((h) => h.done.catch(() => undefined)),
				...[...this.#destroyTasks].map((p) => p.catch(() => undefined)),
			]);
		}
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#shutdown.abort(new Error("MACHINE_STANDBY_POOL_CLOSED"));
		if (this.#retryTimer) {
			clearTimeout(this.#retryTimer);
			this.#retryTimer = undefined;
		}
		for (const handle of this.#provisions) {
			handle.controller.abort(new Error("MACHINE_STANDBY_POOL_CLOSED"));
		}
		await Promise.all([...this.#provisions].map((h) => h.done.catch(() => undefined)));
		const readyEntries = this.#ready.splice(0);
		if (this.#syncStandbys) {
			await this.#syncStandbys([], AbortSignal.timeout(this.#cleanupTimeoutMs)).catch(() => undefined);
		} else if (this.#unregisterStandby) {
			await Promise.all(
				readyEntries
					.filter((entry) => entry.placementId !== undefined)
					.map((entry) =>
						this.#unregisterStandby!(entry.placementId!, AbortSignal.timeout(this.#cleanupTimeoutMs)).catch(
							() => undefined,
						),
					),
			);
		}
		await Promise.all(readyEntries.map((entry) => this.#destroyStandbyVm(entry.name)));
		await Promise.all([...this.#destroyTasks].map((p) => p.catch(() => undefined)));
	}

	#totalAllocated(): number {
		return this.#ready.length + this.#provisions.size + this.#claiming.size + this.#destroyTasks.size;
	}

	#ensureReplenished(): void {
		if (this.#closed || this.#standbyPoolSize === 0) return;
		if (this.#retryTimer) return;
		const concurrency = this.#warm ? 1 : MACHINE_STANDBY_CONCURRENCY;
		while (this.#provisions.size < concurrency && this.#totalAllocated() < this.#standbyPoolSize) {
			this.#launchProvision();
		}
	}

	#launchProvision(): void {
		const placementId = this.#warm ? randomUUID() : undefined;
		const name = placementId
			? lxdCompanyMachineName(placementId)
			: `${MACHINE_STANDBY_VM_PREFIX}${randomBytes(12).toString("hex")}`;
		const controller = new AbortController();
		const onShutdown = () => controller.abort(this.#shutdown.signal.reason ?? new Error("STANDBY_SHUTDOWN"));
		this.#shutdown.signal.addEventListener("abort", onShutdown, { once: true });
		this.#ownedNames.add(name);

		const handle: ProvisionHandle = { name, controller, done: Promise.resolve() };
		const task = this.#provisionOne(name, placementId, controller.signal)
			.then((entry) => {
				if (
					entry &&
					!this.#closed &&
					this.#ready.length + this.#claiming.size + this.#destroyTasks.size < this.#standbyPoolSize
				) {
					this.#failures = 0;
					this.#ready.push(entry);
					this.#report({
						event: "machine-standby-ready",
						mode: entry.warm ? "warm" : "stopped",
						standbyName: entry.name,
					});
				} else if (entry) {
					if (entry.placementId && this.#unregisterStandby) {
						void this.#unregisterStandby(entry.placementId, AbortSignal.timeout(this.#cleanupTimeoutMs)).catch(
							() => undefined,
						);
					}
					this.#trackDestroy(this.#destroyStandbyVm(entry.name));
				}
			})
			.catch((error) => {
				if (!this.#closed && !controller.signal.aborted) {
					this.#failures += 1;
					const backoff = Math.min(60_000, this.#replenishBackoffMs * 2 ** Math.min(this.#failures - 1, 4));
					this.#report({
						event: "machine-standby-provision-failed",
						standbyName: name,
						backoffMs: backoff,
						error: error instanceof Error ? error.message : String(error),
					});
					this.#retryTimer = setTimeout(() => {
						this.#retryTimer = undefined;
						this.#ensureReplenished();
					}, backoff);
					this.#retryTimer.unref();
				}
			})
			.finally(() => {
				this.#shutdown.signal.removeEventListener("abort", onShutdown);
				this.#provisions.delete(handle);
				if (!this.#closed) this.#ensureReplenished();
			});

		(handle as { done: Promise<void> }).done = task;
		this.#provisions.add(handle);
	}

	async #waitForWarmBoot(name: string, signal: AbortSignal): Promise<void> {
		const deadline = Date.now() + this.#warmBootTimeoutMs;
		while (Date.now() < deadline) {
			signal.throwIfAborted();
			try {
				await this.#lxd.execInstance(this.#policy.project, name, [...WARM_BASIC_CHECK], signal, 5);
				return;
			} catch {
				signal.throwIfAborted();
				await delay(this.#warmBootPollMs, undefined, { signal });
			}
		}
		throw new Error("MACHINE_STANDBY_WARM_BOOT_TIMEOUT");
	}

	async #waitForIpv4(name: string, signal: AbortSignal): Promise<void> {
		const deadline = Date.now() + this.#warmIpv4TimeoutMs;
		while (Date.now() < deadline) {
			signal.throwIfAborted();
			try {
				await this.#lxd.execInstance(this.#policy.project, name, [...WARM_IPV4_CHECK], signal, 2);
				return;
			} catch {
				signal.throwIfAborted();
				await delay(WARM_IPV4_POLL_MS, undefined, { signal });
			}
		}
	}

	async #provisionOne(
		name: string,
		placementId: string | undefined,
		signal: AbortSignal,
	): Promise<StandbyEntry | null> {
		let created = false;
		let registered = false;
		try {
			if (
				this.#lxd.hasImage &&
				!(await this.#lxd.hasImage(this.#policy.project, this.#policy.imageFingerprint, signal))
			) {
				throw new Error("MACHINE_STANDBY_IMAGE_MISSING");
			}
			created = true;
			await this.#lxd.createInstance(
				this.#policy.project,
				{
					name,
					type: "virtual-machine",
					profiles: [],
					source: { type: "image", fingerprint: this.#policy.imageFingerprint },
					config: {
						...CODING_MACHINE_BASE_CONFIG,
						"limits.cpu": String(this.#policy.cpus),
						"limits.memory": String(this.#policy.memoryBytes),
						"raw.qemu.conf": COMPANY_MACHINE_QEMU_CONF,
						"user.qorpera.schema": MACHINE_STANDBY_SCHEMA,
						"user.qorpera.standby_image": this.#policy.imageFingerprint,
					},
					devices: {
						root: {
							type: "disk",
							path: "/",
							pool: this.#policy.storagePool,
							size: String(this.#policy.rootDiskBytes),
						},
					},
				},
				signal,
			);
			signal.throwIfAborted();
			if (this.#warm && placementId) {
				await this.#lxd.setInstancePower(this.#policy.project, name, "start", signal);
				await this.#waitForWarmBoot(name, signal);
				await this.#lxd.setInstancePower(this.#policy.project, name, "freeze", signal);
				signal.throwIfAborted();
				if (this.#registerStandby) {
					await this.#registerStandby(
						{
							placementId,
							imageFingerprint: this.#policy.imageFingerprint,
							cpus: this.#policy.cpus,
							memoryBytes: this.#policy.memoryBytes,
							rootDiskBytes: this.#policy.rootDiskBytes,
						},
						signal,
					);
					registered = true;
				}
			}
			return {
				name,
				...(placementId ? { placementId } : {}),
				warm: this.#warm,
				imageFingerprint: this.#policy.imageFingerprint,
				storagePool: this.#policy.storagePool,
				cpus: this.#policy.cpus,
				memoryBytes: this.#policy.memoryBytes,
				rootDiskBytes: this.#policy.rootDiskBytes,
				createdAt: Date.now(),
			};
		} catch (error) {
			if (registered && placementId && this.#unregisterStandby) {
				await this.#unregisterStandby(placementId, AbortSignal.timeout(this.#cleanupTimeoutMs)).catch(
					() => undefined,
				);
			}
			if (created) await this.#destroyStandbyVm(name);
			else this.#ownedNames.delete(name);
			throw error;
		}
	}

	async #destroyStandbyVm(name: string): Promise<boolean> {
		const cleanupSignal = AbortSignal.timeout(this.#cleanupTimeoutMs);
		try {
			const existing = await this.#lxd.getInstance(this.#policy.project, name, cleanupSignal);
			if (!existing) return true;
			if (
				existing.status === "Running" ||
				existing.status === "Frozen" ||
				existing.statusCode === 103 ||
				existing.statusCode === 110
			) {
				await this.#lxd.setInstancePower(this.#policy.project, name, "stop", cleanupSignal);
			}
			await this.#lxd.deleteInstance(this.#policy.project, name, cleanupSignal);
			return true;
		} catch (error) {
			this.#report({
				event: "machine-standby-cleanup-failed",
				standbyName: name,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		} finally {
			this.#ownedNames.delete(name);
		}
	}

	#trackDestroy<T>(promise: Promise<T>): Promise<T> {
		const tracked = promise.finally(() => {
			this.#destroyTasks.delete(tracked);
			if (!this.#closed) this.#ensureReplenished();
		});
		this.#destroyTasks.add(tracked);
		return tracked;
	}
}
