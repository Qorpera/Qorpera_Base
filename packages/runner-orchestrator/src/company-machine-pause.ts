import { setTimeout as delay } from "node:timers/promises";
import { CLOUD_MACHINE_GUEST_PATHS } from "@qorpera/contracts";
import type { LxdClient } from "./lxd-client.ts";

const PATHS = CLOUD_MACHINE_GUEST_PATHS;
export const GUEST_CLOCK_TOLERANCE_MS = 2000;
const GUEST_CLOCK_READ_BACK_MS = 1000;
const GUEST_CLOCK_TRIES = 3;
const GUEST_CLOCK_RETRY_MS = 50;
const GUEST_CLOCK_EXEC_SECONDS = 4;
export const HOST_MEMORY_SPARE_BYTES = 8 * 1024 ** 3;

export const GUEST_CLOCK_SET = `date -s "@$1" >/dev/null && now=$(date +%s%3N) && [ "$((now - $2))" -ge 0 ] && [ "$((now - $2))" -le ${GUEST_CLOCK_READ_BACK_MS} ] || exit 1`;

export const COMPANY_MACHINE_WOKEN = `${GUEST_CLOCK_SET}; systemctl is-enabled --quiet docker.service 2>/dev/null && systemctl --no-block start docker.service; exit 0`;

export async function setGuestClock(
	lxd: Pick<LxdClient, "execInstance">,
	project: string,
	name: string,
	signal: AbortSignal,
	options: { readonly now?: () => number; readonly script?: string } = {},
): Promise<void> {
	const now = options.now ?? Date.now;
	for (let tries = 1; ; tries++) {
		const asked = now();
		let failure: unknown = new Error("MACHINE_CLOCK_UNCONFIRMED");
		try {
			await lxd.execInstance(
				project,
				name,
				["/bin/sh", "-c", options.script ?? GUEST_CLOCK_SET, "clock", (asked / 1000).toFixed(3), String(asked)],
				signal,
				GUEST_CLOCK_EXEC_SECONDS,
			);
			// WHY: the guest took `asked` at some moment of this call, so it is behind the host by no more than the call took.
			if (now() - asked <= GUEST_CLOCK_TOLERANCE_MS) return;
		} catch (error) {
			failure = error;
		}
		signal.throwIfAborted();
		if (tries >= GUEST_CLOCK_TRIES) throw new Error("MACHINE_CLOCK_UNCONFIRMED", { cause: failure });
		await delay(GUEST_CLOCK_RETRY_MS, undefined, { signal });
	}
}

const FOLDER_UNIT = "qorpera-machine-folder.service";
const STOPPED_UNITS = [PATHS.slice, "docker.service", "containerd.service", FOLDER_UNIT].join(" ");
const REVOKED_FILES = [
	"/run/qorpera-folder/view.json",
	"/run/qorpera-folder/state",
	`${PATHS.runtime}/lease.json`,
	`${PATHS.runtime}/replies`,
	"/run/qorpera-view",
	"/run/qorpera-screen/shots",
].join(" ");
const LOST = '{"schema":"qorpera.machine-command-completion/v1","state":"lost","exitCode":null}';
export const COMPANY_MACHINE_BEFORE_PAUSE = [
	"agent=$(systemctl show --property=MainPID --value lxd-agent.service) || exit 1",
	'[ "$agent" -gt 1 ] || exit 1',
	'end_calls() { for round in 1 2 3; do ended=; for pid in $(cat /sys/fs/cgroup/system.slice/lxd-agent.service/cgroup.procs); do [ "$pid" = "$agent" ] || [ "$pid" = "$$" ] || { kill -KILL "$pid" 2>/dev/null && ended=1; }; done; [ -n "$ended" ] || return 0; sleep 0.02; done; return 1; }',
	"end_calls || exit 1",
	`systemctl stop ${STOPPED_UNITS} 2>/dev/null`,
	`for unit in ${STOPPED_UNITS}; do case "$(systemctl show --property=ActiveState --value "$unit")" in inactive | failed) ;; *) exit 1 ;; esac; done`,
	`systemctl reset-failed ${FOLDER_UNIT} 2>/dev/null`,
	"mountpoint -q /company && exit 1",
	`rm -rf ${REVOKED_FILES} || exit 1`,
	`for command in ${PATHS.state}/commands/*/; do [ -f "$command/intent.json" ] && [ ! -e "$command/completion.json" ] || continue; (umask 377 && set -C && printf %s '${LOST}' >"$command/completion.json") || exit 1; done`,
	"sync || exit 1",
	"end_calls",
].join("; ");

export interface PausedMachine {
	readonly placementId: string;
	readonly memoryBytes: number;
	readonly asleepSince: number;
}

export class PausedMachineMemory {
	readonly limitBytes: number;
	readonly #machines = new Map<string, PausedMachine>();
	readonly #leaving = new Map<string, "off" | "awake">();

	constructor(limitBytes = 0) {
		if (!Number.isSafeInteger(limitBytes) || limitBytes < 0) throw new Error("COMPANY_MACHINE_PAUSED_MEMORY_INVALID");
		this.limitBytes = limitBytes;
	}

	get size(): number {
		return this.#machines.size;
	}

	get bytes(): number {
		let bytes = 0;
		for (const machine of this.#machines.values()) bytes += machine.memoryBytes;
		return bytes;
	}

	has(placementId: string): boolean {
		return this.#machines.has(placementId);
	}

	add(machine: PausedMachine): void {
		this.#machines.set(machine.placementId, machine);
	}

	delete(placementId: string): void {
		this.#machines.delete(placementId);
	}

	keep(placementIds: ReadonlySet<string>): void {
		for (const placementId of this.#machines.keys())
			if (!placementIds.has(placementId)) this.#machines.delete(placementId);
	}

	async leaves<T>(placementId: string, to: "off" | "awake", use: () => Promise<T>): Promise<T> {
		this.#leaving.set(placementId, to);
		try {
			return await use();
		} finally {
			this.#leaving.delete(placementId);
		}
	}

	longestAsleep(room: {
		readonly forBytes?: number;
		readonly shortBytes?: number;
		readonly among: ReadonlyMap<string, number>;
	}): string[] {
		let over = this.bytes + (room.forBytes ?? 0) - this.limitBytes;
		let short = room.shortBytes ?? 0;
		for (const [placementId, to] of this.#leaving) {
			const bytes = this.#machines.get(placementId)?.memoryBytes ?? 0;
			over -= bytes;
			if (to === "off") short -= bytes;
		}
		const turn = (machine: PausedMachine) => room.among.get(machine.placementId) as number;
		const chosen: string[] = [];
		for (const machine of [...this.#machines.values()]
			.filter((machine) => room.among.has(machine.placementId) && !this.#leaving.has(machine.placementId))
			.sort(
				(a, b) => turn(a) - turn(b) || a.asleepSince - b.asleepSince || a.placementId.localeCompare(b.placementId),
			)) {
			if (over <= 0 && short <= 0) break;
			chosen.push(machine.placementId);
			over -= machine.memoryBytes;
			short -= machine.memoryBytes;
		}
		return chosen;
	}
}
