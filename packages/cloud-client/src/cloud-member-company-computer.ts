import { UUID_ANY_CASE_PATTERN as COMPANY_COMPUTER_UUID, isRecord } from "@qorpera/contracts";
import { readBoundedCloudResponse, withCloudDeadline } from "./cloud-request.ts";

export type MemberAgentMachineState = "running" | "starting" | "waiting" | "stopping" | "stopped";
const MACHINE_STATES: readonly MemberAgentMachineState[] = ["running", "starting", "waiting", "stopping", "stopped"];
export interface MemberAgentMachine {
	machineId: string;
	name: string;
	purpose: string;
	state: MemberAgentMachineState;
	lifetime: "task" | "always-on";
	desktopCapable: boolean;
	startedByAgent: boolean;
	screenUsedAt: string | null;
	screenAgentName: string | null;
	waitingFor: "hours" | "room" | null;
	control: MemberAgentMachineControl | null;
	epoch: number;
	others: string[];
	generation: number | null;
	memberSleepSeconds: number | null;
}
export interface MemberAgentMachineControl {
	mine: boolean;
	name: string;
	until: string;
	epoch: number | null;
	seat: number | null;
	press: string | null;
}
const OTHERS_SHOWN = 50;
export type MemberDesktopHold =
	| { state: "ok"; until: string; seat: number }
	| {
			state: "refused";
			reason:
				| "DESKTOP_MACHINE_TOO_SMALL"
				| "MACHINE_NOT_RUNNING"
				| "MACHINE_NEEDS_COMPANY_VIEW"
				| "DESKTOP_MEMBER_IN_CONTROL"
				| "TAKE_CALLED_OFF";
			memberName: string | null;
			epoch: number | null;
	  };
const HOLD_REFUSALS = [
	"DESKTOP_MACHINE_TOO_SMALL",
	"MACHINE_NOT_RUNNING",
	"MACHINE_NEEDS_COMPANY_VIEW",
	"DESKTOP_MEMBER_IN_CONTROL",
	"TAKE_CALLED_OFF",
] as const;
function epochOf(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function memberSleepOf(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 60 && value <= 604_800;
}
export interface MemberAgentMachines {
	canWake: boolean;
	canTakeOver: boolean;
	machines: MemberAgentMachine[];
}
export const MEMBER_AGENT_COMPUTER_REFUSALS = [
	"AGENT_UNAVAILABLE",
	"START_TOO_SOON",
	"MACHINE_TOO_LARGE",
	"MACHINES_UNAVAILABLE",
] as const;
export type MemberAgentComputerRefusal = (typeof MEMBER_AGENT_COMPUTER_REFUSALS)[number];
export type MemberAgentComputerStart =
	| { kind: "started" | "existing"; machineId: string; name: string; state: string }
	| { kind: "refused"; reason: MemberAgentComputerRefusal };
export interface MemberDesktopHandBack {
	handedBack: boolean;
	epoch: number;
	holding: boolean;
	seat: number | null;
}

function field(value: unknown, error: string): Record<string, unknown> {
	if (!isRecord(value)) throw new Error(error);
	return value;
}
function closedComputerRecord(value: unknown, keys: string): Record<string, unknown> {
	if (!isRecord(value) || Object.keys(value).sort().join() !== keys)
		throw new Error("Invalid Company Computer response");
	return value;
}
interface Options {
	companyId: string;
	environmentId: string;
	supabaseUrl: string;
	publishableKey: string;
	accessToken: (signal: AbortSignal) => Promise<string>;
	fetch?: typeof fetch;
	timeoutMs?: number;
}

export class CloudMemberCompanyComputerClient {
	readonly #options: Options;
	readonly #origin: string;
	readonly #fetch: typeof fetch;
	constructor(options: Options) {
		const url = new URL(options.supabaseUrl);
		if (
			!COMPANY_COMPUTER_UUID.test(options.companyId) ||
			!COMPANY_COMPUTER_UUID.test(options.environmentId) ||
			(url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
			url.username ||
			url.password ||
			url.pathname !== "/" ||
			url.search ||
			url.hash ||
			!options.publishableKey ||
			options.publishableKey.length > 8192 ||
			/[\0\r\n]/.test(options.publishableKey) ||
			(options.timeoutMs !== undefined &&
				(!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 30000))
		)
			throw new Error("Invalid Company Computer configuration");
		this.#options = { ...options };
		this.#origin = url.origin;
		this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
	}
	async #rpc(
		method: string,
		args: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<{ data: unknown; error: null }> {
		return withCloudDeadline(
			async (deadline) => {
				const token = await this.#options.accessToken(deadline);
				deadline.throwIfAborted();
				if (typeof token !== "string" || !/^[A-Za-z0-9._~-]{1,8192}$/.test(token))
					throw new Error("Member sign-in is unavailable");
				const request: RequestInit & Pick<Request, "cache"> = {
					method: "POST",
					redirect: "error",
					cache: "no-store",
					signal: deadline,
					headers: {
						authorization: `Bearer ${token}`,
						apikey: this.#options.publishableKey,
						"content-type": "application/json",
					},
					body: JSON.stringify(args),
				};
				const response = await this.#fetch(`${this.#origin}/rest/v1/rpc/${method}`, request);
				if (response.status !== 200) {
					void response.body?.cancel().catch(() => undefined);
					throw new Error("Company Computer access is unavailable");
				}
				const data = JSON.parse(
					new TextDecoder("utf-8", { fatal: true }).decode(
						await readBoundedCloudResponse(response, 256 * 1024, deadline),
					),
				);
				deadline.throwIfAborted();
				return { data, error: null };
			},
			this.#options.timeoutMs ?? 15000,
			signal,
		);
	}
	async agentMachines(staffAgentId: string, signal: AbortSignal): Promise<MemberAgentMachines> {
		if (!COMPANY_COMPUTER_UUID.test(staffAgentId)) throw new Error("Invalid agent machines request");
		const invalid = "Invalid agent machines";
		const value = field(
			(
				await this.#rpc(
					"qorpera_list_agent_machines",
					{ p_profile_id: this.#options.companyId, p_staff_agent_id: staffAgentId },
					signal,
				)
			).data,
			invalid,
		);
		if (
			value.schema !== "qorpera.agent-machines/v1" ||
			value.profileId !== this.#options.companyId ||
			value.staffAgentId !== staffAgentId ||
			typeof value.canWake !== "boolean" ||
			!Array.isArray(value.machines) ||
			value.machines.length > 20
		)
			throw new Error(invalid);
		const text = (input: unknown, max: number): input is string =>
			typeof input === "string" && input.length > 0 && [...input].length <= max;
		const machines = value.machines.map((input): MemberAgentMachine => {
			const row = field(input, invalid);
			if (
				typeof row.machineId !== "string" ||
				!COMPANY_COMPUTER_UUID.test(row.machineId) ||
				!text(row.name, 40) ||
				!text(row.purpose, 300) ||
				!MACHINE_STATES.includes(row.state as MemberAgentMachineState) ||
				(row.lifetime !== "task" && row.lifetime !== "always-on") ||
				typeof row.desktopCapable !== "boolean" ||
				typeof row.startedByAgent !== "boolean" ||
				(row.screenUsedAt !== null && !text(row.screenUsedAt, 64)) ||
				(row.screenAgentName !== null && !text(row.screenAgentName, 160)) ||
				(row.waitingFor !== null && row.waitingFor !== "hours" && row.waitingFor !== "room") ||
				(row.epoch !== undefined && !epochOf(row.epoch)) ||
				(row.others !== undefined &&
					(!Array.isArray(row.others) || !row.others.slice(0, OTHERS_SHOWN).every((name) => text(name, 256)))) ||
				(row.generation !== undefined && row.generation !== null && !epochOf(row.generation)) ||
				(row.memberSleepSeconds !== undefined &&
					row.memberSleepSeconds !== null &&
					!memberSleepOf(row.memberSleepSeconds))
			)
				throw new Error(invalid);
			let control: MemberAgentMachineControl | null = null;
			if (row.control !== undefined && row.control !== null) {
				const held = field(row.control, invalid);
				if (
					typeof held.mine !== "boolean" ||
					!text(held.name, 256) ||
					!text(held.until, 64) ||
					(held.epoch !== undefined && held.epoch !== null && (!held.mine || !epochOf(held.epoch))) ||
					(held.seat !== undefined && held.seat !== null && (!held.mine || !epochOf(held.seat))) ||
					(held.press !== undefined &&
						held.press !== null &&
						(!held.mine || typeof held.press !== "string" || !COMPANY_COMPUTER_UUID.test(held.press)))
				)
					throw new Error(invalid);
				control = {
					mine: held.mine,
					name: held.name,
					until: held.until,
					epoch: epochOf(held.epoch) ? held.epoch : null,
					seat: epochOf(held.seat) ? held.seat : null,
					press: typeof held.press === "string" ? held.press : null,
				};
			}
			return {
				machineId: row.machineId,
				name: row.name,
				purpose: row.purpose,
				state: row.state as MemberAgentMachineState,
				lifetime: row.lifetime,
				desktopCapable: row.desktopCapable,
				startedByAgent: row.startedByAgent,
				screenUsedAt: row.screenUsedAt as string | null,
				screenAgentName: row.screenAgentName as string | null,
				waitingFor: row.waitingFor as "hours" | "room" | null,
				control,
				epoch: epochOf(row.epoch) ? row.epoch : 0,
				others: Array.isArray(row.others) ? (row.others.slice(0, OTHERS_SHOWN) as string[]) : [],
				generation: epochOf(row.generation) ? row.generation : null,
				memberSleepSeconds: memberSleepOf(row.memberSleepSeconds) ? row.memberSleepSeconds : null,
			};
		});
		if (new Set(machines.map((machine) => machine.machineId)).size !== machines.length) throw new Error(invalid);
		if (value.canTakeOver !== undefined && typeof value.canTakeOver !== "boolean") throw new Error(invalid);
		return { canWake: value.canWake, canTakeOver: value.canTakeOver === true, machines };
	}
	async takeDesktop(machineId: string, epoch: number, press: string, signal: AbortSignal): Promise<MemberDesktopHold> {
		if (!epochOf(epoch)) throw new Error("Invalid hand-back epoch");
		if (!COMPANY_COMPUTER_UUID.test(press)) throw new Error("Invalid take-over press");
		const value = await this.#desktop(
			"qorpera_member_take_machine_desktop",
			machineId,
			{ p_epoch: epoch, p_press: press },
			signal,
		);
		if (
			value.state === "ok" &&
			Object.keys(value).sort().join() === "schema,seat,state,until" &&
			typeof value.until === "string" &&
			epochOf(value.seat)
		)
			return { state: "ok", until: value.until, seat: value.seat };
		if (
			value.state === "refused" &&
			HOLD_REFUSALS.includes(value.reason as (typeof HOLD_REFUSALS)[number]) &&
			(value.memberName === undefined || typeof value.memberName === "string") &&
			(value.reason === "TAKE_CALLED_OFF" ? epochOf(value.epoch) : value.epoch === undefined)
		)
			return {
				state: "refused",
				reason: value.reason as (typeof HOLD_REFUSALS)[number],
				memberName: (value.memberName as string | undefined) ?? null,
				epoch: epochOf(value.epoch) ? value.epoch : null,
			};
		throw new Error("Invalid desktop hold");
	}
	async keepDesktop(machineId: string, epoch: number, seat: number, signal: AbortSignal): Promise<string | null> {
		if (!epochOf(epoch)) throw new Error("Invalid hand-back epoch");
		if (!epochOf(seat)) throw new Error("Invalid desktop seat");
		const value = await this.#desktop(
			"qorpera_member_keep_machine_desktop",
			machineId,
			{ p_epoch: epoch, p_seat: seat },
			signal,
		);
		if (value.state === "ok" && typeof value.until === "string") return value.until;
		if (value.state === "ended") return null;
		throw new Error("Invalid desktop hold");
	}
	async handBackDesktop(
		machineId: string,
		reason: "handed_back" | "closed",
		epoch: number,
		seat: number | null,
		signal: AbortSignal,
	): Promise<MemberDesktopHandBack> {
		if (!epochOf(epoch)) throw new Error("Invalid hand-back epoch");
		if (seat !== null && !epochOf(seat)) throw new Error("Invalid desktop seat");
		const value = await this.#desktop(
			"qorpera_member_hand_back_machine_desktop",
			machineId,
			{ p_reason: reason, p_epoch: epoch, p_seat: seat },
			signal,
		);
		if (
			value.state === "ok" &&
			typeof value.handedBack === "boolean" &&
			epochOf(value.epoch) &&
			typeof value.holding === "boolean" &&
			(value.holding ? epochOf(value.seat) : value.seat === null)
		)
			return {
				handedBack: value.handedBack,
				epoch: value.epoch,
				holding: value.holding,
				seat: value.holding ? (value.seat as number) : null,
			};
		throw new Error("Invalid desktop hand-back");
	}
	async #desktop(
		method: string,
		machineId: string,
		args: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<Record<string, unknown>> {
		if (!COMPANY_COMPUTER_UUID.test(machineId)) throw new Error("Invalid machine");
		const value = field(
			(await this.#rpc(method, { p_profile_id: this.#options.companyId, p_machine_id: machineId, ...args }, signal))
				.data,
			"Invalid desktop hold",
		);
		if (value.schema !== "qorpera.member-machine-desktop/v1") throw new Error("Invalid desktop hold");
		return value;
	}
	async wakeMachine(machineId: string, signal: AbortSignal): Promise<void> {
		if (!COMPANY_COMPUTER_UUID.test(machineId)) throw new Error("Invalid machine");
		const value = field(
			(
				await this.#rpc(
					"qorpera_member_manage_company_machine",
					{ p_profile_id: this.#options.companyId, p_machine_id: machineId, p_action: "start" },
					signal,
				)
			).data,
			"Invalid machine wake",
		);
		if (value.machineId !== machineId) throw new Error("Invalid machine wake");
	}
	async startAgentComputer(staffAgentId: string, signal: AbortSignal): Promise<MemberAgentComputerStart> {
		if (!COMPANY_COMPUTER_UUID.test(staffAgentId)) throw new Error("Invalid agent");
		const value = field(
			(
				await this.#rpc(
					"qorpera_member_start_agent_computer",
					{ p_profile_id: this.#options.companyId, p_staff_agent_id: staffAgentId },
					signal,
				)
			).data,
			"Invalid computer start",
		);
		if (value.schema !== "qorpera.member-agent-computer/v1") throw new Error("Invalid computer start");
		if (value.state === "refused") {
			closedComputerRecord(value, "reason,schema,state");
			if (!(MEMBER_AGENT_COMPUTER_REFUSALS as readonly unknown[]).includes(value.reason))
				throw new Error("Invalid computer start");
			return { kind: "refused", reason: value.reason as MemberAgentComputerRefusal };
		}
		closedComputerRecord(value, "machine,schema,state");
		const machine = field(value.machine, "Invalid computer start");
		closedComputerRecord(machine, "machineId,name,state");
		if (
			(value.state !== "started" && value.state !== "existing") ||
			typeof machine.machineId !== "string" ||
			!COMPANY_COMPUTER_UUID.test(machine.machineId) ||
			typeof machine.name !== "string" ||
			!/^[a-z0-9][a-z0-9-]{0,39}$/.test(machine.name) ||
			typeof machine.state !== "string" ||
			!/^[a-z]{1,20}$/.test(machine.state)
		)
			throw new Error("Invalid computer start");
		return { kind: value.state, machineId: machine.machineId, name: machine.name, state: machine.state };
	}
}
