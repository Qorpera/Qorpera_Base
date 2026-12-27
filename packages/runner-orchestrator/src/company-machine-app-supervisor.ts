import { randomUUID } from "node:crypto";
import { CLOUD_MACHINE_GUEST_PATHS, isRecord, UUID_PATTERN } from "@qorpera/contracts";
import { lxdCompanyMachineName } from "./company-machine.ts";
import type { LxdTrackedClient } from "./lxd-client.ts";

export interface CompanyMachineAppAuthority {
	readonly machineId: string;
	readonly placementId: string;
	readonly bootId?: string | null;
	readonly runId?: string;
}

export interface CompanyMachineAppStartRequest {
	readonly slug: string;
	readonly command: string;
	readonly port: number;
	readonly healthPath?: string;
	readonly cwd?: string;
}

export interface CompanyMachineAppStartResult {
	readonly schema: "qorpera.machine-app-started/v1";
	readonly machineId: string;
	readonly slug: string;
	readonly unit: string;
	readonly port: number;
}

export interface CompanyMachineAppStopResult {
	readonly schema: "qorpera.machine-app-stopped/v1";
	readonly slug: string;
	readonly unit: string;
}

export interface CompanyMachineAppHealthResult {
	readonly schema: "qorpera.machine-app-health/v1";
	readonly slug: string;
	readonly unit: string;
	readonly activeState: string;
	readonly subState: string;
	readonly restarts: number;
	readonly port: number | null;
	readonly healthy: boolean;
	readonly lastStatus: number | null;
	readonly lastLatencyMs: number | null;
	readonly crashSummary: Record<string, unknown> | null;
}

export interface CompanyMachineAppReloadRequest {
	readonly slug: string;
	readonly port?: number;
	readonly healthPath?: string;
}

export interface CompanyMachineAppReloadResult {
	readonly schema: "qorpera.machine-app-reload/v1";
	readonly slug: string;
	readonly previousPort: number | null;
	readonly activePort: number;
	readonly healthy: boolean;
	readonly restarted: boolean;
}

export interface CompanyMachineAppLogsRequest {
	readonly slug: string;
	readonly grep?: string;
	readonly tail?: number;
	readonly stream?: "stdout" | "stderr" | "all";
	readonly since?: string;
}

export interface CompanyMachineAppLogLine {
	readonly ts: string;
	readonly seq: number;
	readonly stream: "stdout" | "stderr";
	readonly line: string;
}

export interface CompanyMachineAppLogsResult {
	readonly schema: "qorpera.machine-app-logs/v1";
	readonly slug: string;
	readonly lines: readonly CompanyMachineAppLogLine[];
	readonly totalMatched: number;
	readonly truncated: boolean;
	readonly crashSummary: Record<string, unknown> | null;
}

export interface CompanyMachineAppSupervisorPorts {
	readonly project: string;
	readonly client: Pick<LxdTrackedClient, "pushInstanceFile" | "execInstance" | "readInstanceFile">;
	readonly onBootShell: string;
	readonly currentBoot: (placementId: string) => string | undefined;
	readonly sleptSince: (placementId: string) => () => boolean;
	readonly checkFolder: (authority: CompanyMachineAppAuthority, signal: AbortSignal) => Promise<void>;
}

const APP_SLUG = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;
const APP_UNIT = /^[A-Za-z0-9@._:-]{1,128}$/;
const APP_STATE_TEXT = /^[^\p{Cc}\p{Cs}]{1,64}$/u;
const APP_SIGNAL_NAME = /^[A-Z0-9_]{1,32}$/;
const APP_GUEST_REFUSAL_CODE = /^[A-Z][A-Z0-9_:]{2,120}$/;
const PATHS = CLOUD_MACHINE_GUEST_PATHS;

function failAppInvalid(): never {
	throw new Error("COMPANY_MACHINE_APP_INVALID");
}

function hasExactKeys(record: Record<string, unknown>, expectedSorted: string): boolean {
	return Object.keys(record).sort().join(",") === expectedSorted;
}

function isValidPort(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function isValidIsoTimestamp(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 64 && !Number.isNaN(Date.parse(value));
}

function isValidHealthPath(value: unknown): value is string {
	return (
		typeof value === "string" &&
		(value === "" || (value.startsWith("/") && value.length <= 256 && !/[\x00-\x1f\x7f\s]/.test(value)))
	);
}

function validateAuthority(
	authority: CompanyMachineAppAuthority,
	currentBoot: (placementId: string) => string | undefined,
): string {
	if (
		!UUID_PATTERN.test(authority.machineId) ||
		!UUID_PATTERN.test(authority.placementId) ||
		typeof authority.bootId !== "string" ||
		!UUID_PATTERN.test(authority.bootId)
	) {
		failAppInvalid();
	}
	const knownBoot = currentBoot(authority.placementId);
	if (knownBoot !== undefined && knownBoot !== authority.bootId) {
		throw new Error("MACHINE_BOOT_CHANGED");
	}
	return authority.bootId;
}

function parseAppCrashSummary(value: unknown, expectedSlug: string): Record<string, unknown> | null {
	if (value === null) return null;
	if (!isRecord(value)) failAppInvalid();
	if (
		!hasExactKeys(value, "at,exitCode,oomKill,oomKilled,restartCount,schema,signal,slug,stderrTail") ||
		value.schema !== "qorpera.machine-app-crash/v1" ||
		value.slug !== expectedSlug ||
		!isValidIsoTimestamp(value.at) ||
		(value.exitCode !== null &&
			(typeof value.exitCode !== "number" ||
				!Number.isSafeInteger(value.exitCode) ||
				value.exitCode < 0 ||
				value.exitCode > 255)) ||
		(value.signal !== null && (typeof value.signal !== "string" || !APP_SIGNAL_NAME.test(value.signal))) ||
		typeof value.oomKill !== "number" ||
		!Number.isSafeInteger(value.oomKill) ||
		value.oomKill < 0 ||
		typeof value.oomKilled !== "boolean" ||
		typeof value.restartCount !== "number" ||
		!Number.isSafeInteger(value.restartCount) ||
		value.restartCount < 0 ||
		!Array.isArray(value.stderrTail) ||
		value.stderrTail.length > 100
	) {
		failAppInvalid();
	}
	const stderrTail: string[] = [];
	for (const entry of value.stderrTail) {
		if (typeof entry !== "string" || entry.length > 4096) failAppInvalid();
		stderrTail.push(entry);
	}
	return Object.freeze({
		schema: "qorpera.machine-app-crash/v1",
		slug: expectedSlug,
		at: value.at,
		exitCode: value.exitCode,
		signal: value.signal,
		oomKill: value.oomKill,
		oomKilled: value.oomKilled,
		restartCount: value.restartCount,
		stderrTail: Object.freeze(stderrTail),
	});
}

function parseAppStartResult(
	value: Record<string, unknown>,
	expectedMachineId: string,
	expectedSlug: string,
): CompanyMachineAppStartResult {
	if (
		!hasExactKeys(value, "machineId,port,schema,slug,unit") ||
		value.schema !== "qorpera.machine-app-started/v1" ||
		value.machineId !== expectedMachineId ||
		value.slug !== expectedSlug ||
		typeof value.unit !== "string" ||
		!APP_UNIT.test(value.unit) ||
		!isValidPort(value.port)
	) {
		failAppInvalid();
	}
	return Object.freeze({
		schema: "qorpera.machine-app-started/v1",
		machineId: expectedMachineId,
		slug: expectedSlug,
		unit: value.unit,
		port: value.port,
	});
}

function parseAppStopResult(value: Record<string, unknown>, expectedSlug: string): CompanyMachineAppStopResult {
	if (
		!hasExactKeys(value, "schema,slug,unit") ||
		value.schema !== "qorpera.machine-app-stopped/v1" ||
		value.slug !== expectedSlug ||
		typeof value.unit !== "string" ||
		!APP_UNIT.test(value.unit)
	) {
		failAppInvalid();
	}
	return Object.freeze({
		schema: "qorpera.machine-app-stopped/v1",
		slug: expectedSlug,
		unit: value.unit,
	});
}

function parseAppHealthResult(value: Record<string, unknown>, expectedSlug: string): CompanyMachineAppHealthResult {
	if (
		!hasExactKeys(
			value,
			"activeState,crashSummary,healthy,lastLatencyMs,lastStatus,port,restarts,schema,slug,subState,unit",
		) ||
		value.schema !== "qorpera.machine-app-health/v1" ||
		value.slug !== expectedSlug ||
		typeof value.unit !== "string" ||
		!APP_UNIT.test(value.unit) ||
		typeof value.activeState !== "string" ||
		!APP_STATE_TEXT.test(value.activeState) ||
		typeof value.subState !== "string" ||
		!APP_STATE_TEXT.test(value.subState) ||
		typeof value.restarts !== "number" ||
		!Number.isSafeInteger(value.restarts) ||
		value.restarts < 0 ||
		(value.port !== null && !isValidPort(value.port)) ||
		typeof value.healthy !== "boolean" ||
		(value.lastStatus !== null &&
			(typeof value.lastStatus !== "number" ||
				!Number.isSafeInteger(value.lastStatus) ||
				value.lastStatus < 0 ||
				value.lastStatus > 599)) ||
		(value.lastLatencyMs !== null &&
			(typeof value.lastLatencyMs !== "number" || !Number.isFinite(value.lastLatencyMs) || value.lastLatencyMs < 0))
	) {
		failAppInvalid();
	}
	return Object.freeze({
		schema: "qorpera.machine-app-health/v1",
		slug: expectedSlug,
		unit: value.unit,
		activeState: value.activeState,
		subState: value.subState,
		restarts: value.restarts,
		port: value.port,
		healthy: value.healthy,
		lastStatus: value.lastStatus,
		lastLatencyMs: value.lastLatencyMs,
		crashSummary: parseAppCrashSummary(value.crashSummary, expectedSlug),
	});
}

function parseAppReloadResult(value: Record<string, unknown>, expectedSlug: string): CompanyMachineAppReloadResult {
	if (
		!hasExactKeys(value, "activePort,healthy,previousPort,restarted,schema,slug") ||
		value.schema !== "qorpera.machine-app-reload/v1" ||
		value.slug !== expectedSlug ||
		(value.previousPort !== null && !isValidPort(value.previousPort)) ||
		!isValidPort(value.activePort) ||
		typeof value.healthy !== "boolean" ||
		typeof value.restarted !== "boolean"
	) {
		failAppInvalid();
	}
	return Object.freeze({
		schema: "qorpera.machine-app-reload/v1",
		slug: expectedSlug,
		previousPort: value.previousPort,
		activePort: value.activePort,
		healthy: value.healthy,
		restarted: value.restarted,
	});
}

function parseAppLogsResult(value: Record<string, unknown>, expectedSlug: string): CompanyMachineAppLogsResult {
	if (
		!hasExactKeys(value, "crashSummary,lines,schema,slug,totalMatched,truncated") ||
		value.schema !== "qorpera.machine-app-logs/v1" ||
		value.slug !== expectedSlug ||
		!Array.isArray(value.lines) ||
		value.lines.length > 500 ||
		typeof value.totalMatched !== "number" ||
		!Number.isSafeInteger(value.totalMatched) ||
		value.totalMatched < 0 ||
		typeof value.truncated !== "boolean"
	) {
		failAppInvalid();
	}
	const lines: CompanyMachineAppLogLine[] = [];
	for (const entry of value.lines) {
		if (
			!isRecord(entry) ||
			!hasExactKeys(entry, "line,seq,stream,ts") ||
			!isValidIsoTimestamp(entry.ts) ||
			typeof entry.seq !== "number" ||
			!Number.isSafeInteger(entry.seq) ||
			entry.seq < 0 ||
			(entry.stream !== "stdout" && entry.stream !== "stderr") ||
			typeof entry.line !== "string" ||
			Buffer.byteLength(entry.line, "utf8") > 65536
		) {
			failAppInvalid();
		}
		lines.push(
			Object.freeze({
				ts: entry.ts,
				seq: entry.seq,
				stream: entry.stream,
				line: entry.line,
			}),
		);
	}
	return Object.freeze({
		schema: "qorpera.machine-app-logs/v1",
		slug: expectedSlug,
		lines: Object.freeze(lines),
		totalMatched: value.totalMatched,
		truncated: value.truncated,
		crashSummary: parseAppCrashSummary(value.crashSummary, expectedSlug),
	});
}

export class CompanyMachineAppSupervisor {
	readonly #ports: CompanyMachineAppSupervisorPorts;

	constructor(ports: CompanyMachineAppSupervisorPorts) {
		this.#ports = ports;
	}

	async appStart(
		authority: CompanyMachineAppAuthority,
		request: CompanyMachineAppStartRequest,
		signal: AbortSignal,
	): Promise<CompanyMachineAppStartResult> {
		const slept = this.#ports.sleptSince(authority.placementId);
		const bootId = validateAuthority(authority, this.#ports.currentBoot);
		if (
			!APP_SLUG.test(request.slug) ||
			typeof request.command !== "string" ||
			!request.command.trim() ||
			request.command.includes("\0") ||
			Buffer.byteLength(request.command) > 16384 ||
			Buffer.byteLength(JSON.stringify(request.command)) > 32768 ||
			!isValidPort(request.port)
		) {
			failAppInvalid();
		}
		if (request.healthPath !== undefined && !isValidHealthPath(request.healthPath)) failAppInvalid();
		if (
			request.cwd !== undefined &&
			(typeof request.cwd !== "string" ||
				!request.cwd.startsWith("/") ||
				request.cwd.length > 512 ||
				/[\0\r\n]/.test(request.cwd))
		) {
			failAppInvalid();
		}
		await this.#ports.checkFolder(authority, signal);
		const payload = {
			slug: request.slug,
			command: request.command,
			port: request.port,
			...(request.healthPath !== undefined ? { healthPath: request.healthPath } : {}),
			...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
		};
		const value = await this.#runGuestCommand(authority.placementId, bootId, slept, ["app-start"], payload, signal);
		const parsed = parseAppStartResult(value, authority.machineId, request.slug);
		await this.#ports.checkFolder(authority, signal);
		return parsed;
	}

	async appStop(
		authority: CompanyMachineAppAuthority,
		slug: string,
		signal: AbortSignal,
	): Promise<CompanyMachineAppStopResult> {
		const slept = this.#ports.sleptSince(authority.placementId);
		const bootId = validateAuthority(authority, this.#ports.currentBoot);
		if (!APP_SLUG.test(slug)) failAppInvalid();
		await this.#ports.checkFolder(authority, signal);
		const value = await this.#runGuestCommand(authority.placementId, bootId, slept, ["app-stop", slug], null, signal);
		const parsed = parseAppStopResult(value, slug);
		await this.#ports.checkFolder(authority, signal);
		return parsed;
	}

	async appHealth(
		authority: CompanyMachineAppAuthority,
		slug: string,
		signal: AbortSignal,
	): Promise<CompanyMachineAppHealthResult> {
		const slept = this.#ports.sleptSince(authority.placementId);
		const bootId = validateAuthority(authority, this.#ports.currentBoot);
		if (!APP_SLUG.test(slug)) failAppInvalid();
		await this.#ports.checkFolder(authority, signal);
		const value = await this.#runGuestCommand(
			authority.placementId,
			bootId,
			slept,
			["app-health", slug],
			null,
			signal,
		);
		const parsed = parseAppHealthResult(value, slug);
		await this.#ports.checkFolder(authority, signal);
		return parsed;
	}

	async appReload(
		authority: CompanyMachineAppAuthority,
		request: CompanyMachineAppReloadRequest,
		signal: AbortSignal,
	): Promise<CompanyMachineAppReloadResult> {
		const slept = this.#ports.sleptSince(authority.placementId);
		const bootId = validateAuthority(authority, this.#ports.currentBoot);
		if (!APP_SLUG.test(request.slug)) failAppInvalid();
		if (request.port !== undefined && !isValidPort(request.port)) failAppInvalid();
		if (request.healthPath !== undefined && !isValidHealthPath(request.healthPath)) failAppInvalid();
		await this.#ports.checkFolder(authority, signal);
		const hasOptions = request.port !== undefined || request.healthPath !== undefined;
		const payload = hasOptions
			? {
					...(request.port !== undefined ? { port: request.port } : {}),
					...(request.healthPath !== undefined ? { healthPath: request.healthPath } : {}),
				}
			: null;
		const value = await this.#runGuestCommand(
			authority.placementId,
			bootId,
			slept,
			["app-reload", request.slug],
			payload,
			signal,
		);
		const parsed = parseAppReloadResult(value, request.slug);
		await this.#ports.checkFolder(authority, signal);
		return parsed;
	}

	async appLogs(
		authority: CompanyMachineAppAuthority,
		request: CompanyMachineAppLogsRequest,
		signal: AbortSignal,
	): Promise<CompanyMachineAppLogsResult> {
		const slept = this.#ports.sleptSince(authority.placementId);
		const bootId = validateAuthority(authority, this.#ports.currentBoot);
		if (!APP_SLUG.test(request.slug)) failAppInvalid();
		if (request.stream !== undefined && !["stdout", "stderr", "all"].includes(request.stream)) failAppInvalid();
		if (
			request.tail !== undefined &&
			(typeof request.tail !== "number" || !Number.isInteger(request.tail) || request.tail < 1 || request.tail > 500)
		) {
			failAppInvalid();
		}
		if (request.grep !== undefined && (typeof request.grep !== "string" || request.grep.length > 256))
			failAppInvalid();
		if (request.since !== undefined && !isValidIsoTimestamp(request.since)) failAppInvalid();
		await this.#ports.checkFolder(authority, signal);
		const payload = {
			...(request.grep !== undefined ? { grep: request.grep } : {}),
			...(request.tail !== undefined ? { tail: request.tail } : {}),
			...(request.stream !== undefined ? { stream: request.stream } : {}),
			...(request.since !== undefined ? { since: request.since } : {}),
		};
		const value = await this.#runGuestCommand(
			authority.placementId,
			bootId,
			slept,
			["app-logs", request.slug],
			payload,
			signal,
		);
		const parsed = parseAppLogsResult(value, request.slug);
		await this.#ports.checkFolder(authority, signal);
		return parsed;
	}

	async #runGuestCommand(
		placementId: string,
		bootId: string,
		slept: () => boolean,
		commandArgs: readonly string[],
		inboxPayload: Record<string, unknown> | null,
		signal: AbortSignal,
	): Promise<Record<string, unknown>> {
		const name = lxdCompanyMachineName(placementId);
		const nonce = randomUUID();
		const args = [...commandArgs];
		const awake = () => {
			if (slept()) throw new Error("MACHINE_BOOT_CHANGED");
		};
		awake();
		if (inboxPayload !== null) {
			const inboxId = randomUUID();
			await this.#ports.client.pushInstanceFile(
				this.#ports.project,
				name,
				`${PATHS.state}/inbox/${inboxId}.json`,
				JSON.stringify(inboxPayload),
				0o400,
				signal,
			);
			awake();
			args.push(inboxId);
		}
		await this.#ports.client.execInstance(
			this.#ports.project,
			name,
			["/bin/sh", "-c", this.#ports.onBootShell, bootId, "/usr/bin/node", PATHS.helper, nonce, ...args],
			signal,
		);
		const file = await this.#ports.client.readInstanceFile(
			this.#ports.project,
			name,
			`${PATHS.runtime}/replies/${nonce}.json`,
			65536,
			signal,
		);
		let decoded: unknown;
		try {
			decoded = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.content));
		} catch {
			failAppInvalid();
		}
		if (!isRecord(decoded)) failAppInvalid();
		if (decoded.schema === "qorpera.machine-guest-refusal/v1") {
			throw new Error(
				typeof decoded.code === "string" && APP_GUEST_REFUSAL_CODE.test(decoded.code)
					? decoded.code
					: "MACHINE_GUEST_REFUSED",
			);
		}
		return decoded;
	}
}
