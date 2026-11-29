import { randomBytes, randomUUID } from "node:crypto";
import { CODING_MACHINE_BASE_CONFIG, type CodingMachineStandbyClaim } from "./coding-machine.ts";
import type { LxdClient, LxdCreateInstanceRequest, LxdImageClient, LxdStandbyClient } from "./lxd-client.ts";
import { MACHINE_STANDBY_SCHEMA } from "./runtime-node-inventory.ts";

export const MACHINE_STANDBY_VM_PREFIX = "qorpera-machine-standby-";
export const MACHINE_STANDBY_VM_NAME = /^qorpera-machine-standby-[0-9a-f]{24}$/;
export const MACHINE_STANDBY_MAX_POOL_SIZE = 16;
export const MACHINE_STANDBY_CONCURRENCY = 2;

const HEX_64 = /^[0-9a-f]{64}$/;

export type CompanyMachineStandbyLxdClient = Pick<
	LxdClient,
	"getInstance" | "createInstance" | "setInstancePower" | "deleteInstance"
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

export interface CompanyMachineStandbyPoolOptions {
	readonly lxd: CompanyMachineStandbyLxdClient;
	readonly policy: CompanyMachineStandbyPolicy;
	readonly standbyPoolSize?: number;
	readonly replenishBackoffMs?: number;
	readonly cleanupTimeoutMs?: number;
	readonly report?: (event: Record<string, unknown>) => void;
}

interface StandbyEntry {
	readonly name: string;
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
			!Number.isFinite(cpus) ||
			cpus !== this.#policy.cpus ||
			!Number.isFinite(memoryBytes) ||
			memoryBytes !== this.#policy.memoryBytes ||
			!rootDevice ||
			rootDevice.pool !== this.#policy.storagePool ||
			!Number.isFinite(rootDiskBytes) ||
			rootDiskBytes !== this.#policy.rootDiskBytes
		) {
			return null;
		}
		while (true) {
			const entry = this.#ready.shift();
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
			if (!inst.name.startsWith(MACHINE_STANDBY_VM_PREFIX)) continue;
			if (this.#ownedNames.has(inst.name)) continue;
			await this.#destroyStandbyVm(inst.name);
			removed.push(inst.name);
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
		const toDelete = this.#ready.splice(0).map((entry) => entry.name);
		await Promise.all(toDelete.map((name) => this.#destroyStandbyVm(name)));
		await Promise.all([...this.#destroyTasks].map((p) => p.catch(() => undefined)));
	}

	#totalAllocated(): number {
		return this.#ready.length + this.#provisions.size + this.#claiming.size + this.#destroyTasks.size;
	}

	#ensureReplenished(): void {
		if (this.#closed || this.#standbyPoolSize === 0) return;
		if (this.#retryTimer) return;
		while (this.#provisions.size < MACHINE_STANDBY_CONCURRENCY && this.#totalAllocated() < this.#standbyPoolSize) {
			this.#launchProvision();
		}
	}

	#launchProvision(): void {
		const name = `${MACHINE_STANDBY_VM_PREFIX}${randomBytes(12).toString("hex")}`;
		const controller = new AbortController();
		const onShutdown = () => controller.abort(this.#shutdown.signal.reason ?? new Error("STANDBY_SHUTDOWN"));
		this.#shutdown.signal.addEventListener("abort", onShutdown, { once: true });
		this.#ownedNames.add(name);

		const handle: ProvisionHandle = { name, controller, done: Promise.resolve() };
		const task = this.#provisionOne(name, controller.signal)
			.then((entry) => {
				if (
					entry &&
					!this.#closed &&
					this.#ready.length + this.#claiming.size + this.#destroyTasks.size < this.#standbyPoolSize
				) {
					this.#failures = 0;
					this.#ready.push(entry);
					this.#report({ event: "machine-standby-ready", standbyName: entry.name });
				} else if (entry) {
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

	async #provisionOne(name: string, signal: AbortSignal): Promise<StandbyEntry | null> {
		let created = false;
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
			return {
				name,
				imageFingerprint: this.#policy.imageFingerprint,
				storagePool: this.#policy.storagePool,
				cpus: this.#policy.cpus,
				memoryBytes: this.#policy.memoryBytes,
				rootDiskBytes: this.#policy.rootDiskBytes,
				createdAt: Date.now(),
			};
		} catch (error) {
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
			if (existing.status === "Running" || existing.statusCode === 103) {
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
