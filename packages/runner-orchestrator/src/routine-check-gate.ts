import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { performance } from "node:perf_hooks";

export type RoutineCheckBeforeWake =
	| {
			readonly kind: "http_probe";
			readonly url: string;
			readonly expectStatus?: number;
			readonly timeoutMs?: number;
	  }
	| {
			readonly kind: "code_checks";
			readonly repo?: string;
			readonly timeoutMs?: number;
	  };

export interface RoutineCheckProbeOutcome {
	readonly ok: boolean;
	readonly status: number | null;
	readonly summary: string;
	readonly detail: string | null;
}

export interface RoutineCheckGateDecision {
	readonly healthy: boolean;
	readonly previousHealthy: boolean | null;
	readonly stateChanged: boolean;
	readonly shouldWake: boolean;
	readonly consecutiveFailures: number;
	readonly status: number | null;
	readonly summary: string;
	readonly detail: string | null;
	readonly durationMs: number;
}

export interface RoutineProbeResolvedAddress {
	readonly address: string;
	readonly family: number;
}

export type RoutineProbeDnsLookup = (hostname: string) => Promise<readonly RoutineProbeResolvedAddress[]>;

export interface RoutineCheckGateOptions {
	readonly fetch?: typeof fetch;
	readonly lookup?: RoutineProbeDnsLookup;
	readonly allowLocalhost?: boolean;
	readonly runCodeChecks?: (
		input: { readonly repo?: string; readonly timeoutMs: number },
		signal: AbortSignal,
	) => Promise<{ readonly ok: boolean; readonly summary: string; readonly detail?: string | null }>;
	readonly recordResult?: (
		input: { readonly healthy: boolean; readonly summary: string; readonly detail: string | null },
		signal: AbortSignal,
	) => Promise<{
		readonly previousHealthy: boolean | null;
		readonly stateChanged: boolean;
		readonly shouldWake: boolean;
		readonly consecutiveFailures: number;
	}>;
}

const DEFAULT_HTTP_TIMEOUT_MS = 5_000;
const DEFAULT_CODE_CHECKS_TIMEOUT_MS = 60_000;
const REPO_PATTERN = /^[a-z0-9]([a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_][a-z0-9_.-]{0,99}$/;
const HTTPS_URL_PATTERN = /^https:\/\/[^/@\s\u0000-\u001f\u007f]+(\/[^\s\u0000-\u001f\u007f]*)?$/;
const BLOCKED_HOSTS = new Set([
	"localhost",
	"metadata.google.internal",
	"metadata.goog",
	"instance-data",
	"169.254.169.254",
]);

function stripBrackets(host: string): string {
	return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	const octets: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const n = Number.parseInt(part, 10);
		if (n < 0 || n > 255) return null;
		octets.push(n);
	}
	return octets as unknown as readonly [number, number, number, number];
}

function isPrivateOrLinkLocalIpv4(a: number, b: number, c: number): boolean {
	if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
	if (a === 198 && (b === 18 || b === 19)) return true;
	if (a === 198 && b === 51 && c === 100) return true;
	if (a === 203 && b === 0 && c === 113) return true;
	return false;
}

function parseIpv6Bytes(raw: string): Uint8Array | null {
	const zoneIndex = raw.indexOf("%");
	const ip = zoneIndex === -1 ? raw : raw.slice(0, zoneIndex);
	const halves = ip.split("::");
	if (halves.length > 2) return null;
	const parseGroups = (segment: string, allowIpv4Tail: boolean): number[] | null => {
		if (segment === "") return [];
		const parts = segment.split(":");
		const out: number[] = [];
		for (let i = 0; i < parts.length; i += 1) {
			const part = parts[i]!;
			if (part.includes(".")) {
				if (!allowIpv4Tail || i !== parts.length - 1) return null;
				const v4 = parseIpv4Octets(part);
				if (!v4) return null;
				out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
			} else {
				if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
				out.push(Number.parseInt(part, 16));
			}
		}
		return out;
	};
	let groups: number[];
	if (halves.length === 2) {
		const left = parseGroups(halves[0]!, false);
		const right = parseGroups(halves[1]!, true);
		if (!left || !right) return null;
		const missing = 8 - (left.length + right.length);
		if (missing < 1) return null;
		groups = [...left, ...new Array<number>(missing).fill(0), ...right];
	} else {
		const parsed = parseGroups(halves[0]!, true);
		if (!parsed || parsed.length !== 8) return null;
		groups = parsed;
	}
	const bytes = new Uint8Array(16);
	for (let i = 0; i < 8; i += 1) {
		const g = groups[i]!;
		bytes[i * 2] = (g >> 8) & 0xff;
		bytes[i * 2 + 1] = g & 0xff;
	}
	return bytes;
}

function bytesAllZero(bytes: Uint8Array, start: number, endExclusive: number): boolean {
	for (let i = start; i < endExclusive; i += 1) {
		if (bytes[i] !== 0) return false;
	}
	return true;
}

function isIpv6LoopbackBytes(bytes: Uint8Array): boolean {
	return bytesAllZero(bytes, 0, 15) && bytes[15] === 1;
}

function isPrivateOrLinkLocalIpv6Bytes(bytes: Uint8Array): boolean {
	if (bytesAllZero(bytes, 0, 12)) return true;
	if (bytesAllZero(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
		return isPrivateOrLinkLocalIpv4(bytes[12]!, bytes[13]!, bytes[14]!);
	}
	if (bytesAllZero(bytes, 0, 8) && bytes[8] === 0xff && bytes[9] === 0xff && bytes[10] === 0 && bytes[11] === 0) {
		return true;
	}
	if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && bytesAllZero(bytes, 4, 12)) {
		return true;
	}
	if (
		bytes[0] === 0x00 &&
		bytes[1] === 0x64 &&
		bytes[2] === 0xff &&
		bytes[3] === 0x9b &&
		bytes[4] === 0x00 &&
		bytes[5] === 0x01
	) {
		return true;
	}
	if (bytes[0] === 0x01 && bytes[1] === 0x00 && bytesAllZero(bytes, 2, 8)) return true;
	if (bytes[0] === 0x20 && bytes[1] === 0x01 && (bytes[2]! & 0xfe) === 0x00) return true;
	if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true;
	if (bytes[0] === 0x20 && bytes[1] === 0x02) return true;
	if ((bytes[0]! & 0xfe) === 0xfc) return true;
	if (bytes[0] === 0xfe && ((bytes[1]! & 0xc0) === 0x80 || (bytes[1]! & 0xc0) === 0xc0)) return true;
	if (bytes[0] === 0xff) return true;
	return false;
}

function isLoopbackIp(address: string): boolean {
	const cleaned = stripBrackets(address);
	const version = isIP(cleaned);
	if (version === 4) return cleaned === "127.0.0.1";
	if (version === 6) {
		const bytes = parseIpv6Bytes(cleaned);
		return bytes !== null && isIpv6LoopbackBytes(bytes);
	}
	return false;
}

export function isPrivateOrLinkLocalIp(host: string): boolean {
	const stripped = stripBrackets(host);
	const zoneIndex = stripped.indexOf("%");
	const cleaned = zoneIndex === -1 ? stripped : stripped.slice(0, zoneIndex);
	const version = isIP(cleaned);
	if (version === 4) {
		const octets = parseIpv4Octets(cleaned);
		if (!octets) return true;
		return isPrivateOrLinkLocalIpv4(octets[0], octets[1], octets[2]);
	}
	if (version === 6) {
		const bytes = parseIpv6Bytes(cleaned);
		if (!bytes) return true;
		return isPrivateOrLinkLocalIpv6Bytes(bytes);
	}
	return false;
}

function isLocalHostname(host: string): boolean {
	return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

export function parseRoutineCheckBeforeWake(value: unknown): RoutineCheckBeforeWake | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "object" || Array.isArray(value)) return undefined;
	const input = value as Record<string, unknown>;
	if (input.kind === "http_probe") {
		if (Object.keys(input).some((key) => !["kind", "url", "expectStatus", "timeoutMs"].includes(key))) {
			return undefined;
		}
		if (
			typeof input.url !== "string" ||
			input.url.length < 10 ||
			input.url.length > 1024 ||
			!HTTPS_URL_PATTERN.test(input.url)
		) {
			return undefined;
		}
		if (
			input.expectStatus !== undefined &&
			(!Number.isSafeInteger(input.expectStatus) ||
				(input.expectStatus as number) < 100 ||
				(input.expectStatus as number) > 599)
		) {
			return undefined;
		}
		if (
			input.timeoutMs !== undefined &&
			(!Number.isSafeInteger(input.timeoutMs) ||
				(input.timeoutMs as number) < 500 ||
				(input.timeoutMs as number) > 30_000)
		) {
			return undefined;
		}
		return {
			kind: "http_probe",
			url: input.url,
			...(input.expectStatus === undefined ? {} : { expectStatus: input.expectStatus as number }),
			...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs as number }),
		};
	}
	if (input.kind === "code_checks") {
		if (Object.keys(input).some((key) => !["kind", "repo", "timeoutMs"].includes(key))) {
			return undefined;
		}
		if (input.repo !== undefined && (typeof input.repo !== "string" || !REPO_PATTERN.test(input.repo))) {
			return undefined;
		}
		if (
			input.timeoutMs !== undefined &&
			(!Number.isSafeInteger(input.timeoutMs) ||
				(input.timeoutMs as number) < 1000 ||
				(input.timeoutMs as number) > 300_000)
		) {
			return undefined;
		}
		return {
			kind: "code_checks",
			...(input.repo === undefined ? {} : { repo: input.repo }),
			...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs as number }),
		};
	}
	return undefined;
}

export function validateRoutineProbeUrl(rawUrl: string, allowLocalhost = false): URL {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new RangeError("Probe URL is malformed");
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw new RangeError("Probe URL must use http or https");
	}
	if (url.username !== "" || url.password !== "") {
		throw new RangeError("Probe URL must not contain credentials");
	}
	const host = url.hostname.toLowerCase().replace(/\.+$/, "");
	const isLocal = isLocalHostname(host);
	if (isLocal && allowLocalhost) return url;
	if (url.protocol !== "https:") {
		throw new RangeError("Non-local probe URL must use https");
	}
	if (
		BLOCKED_HOSTS.has(host) ||
		host.endsWith(".local") ||
		host.endsWith(".internal") ||
		isPrivateOrLinkLocalIp(host)
	) {
		throw new RangeError("Probe URL target host is blocked");
	}
	return url;
}

async function defaultDnsLookup(hostname: string): Promise<readonly RoutineProbeResolvedAddress[]> {
	return await dnsLookup(hostname, { all: true, verbatim: true });
}

export async function resolveAndValidateProbeAddress(
	url: URL,
	options?: { readonly allowLocalhost?: boolean; readonly lookup?: RoutineProbeDnsLookup },
): Promise<RoutineProbeResolvedAddress> {
	const allowLocalhost = options?.allowLocalhost === true;
	const host = url.hostname.toLowerCase().replace(/\.+$/, "");
	const bare = stripBrackets(host);
	const literalVersion = isIP(bare);
	if (literalVersion !== 0) {
		if (!(allowLocalhost && isLocalHostname(host)) && isPrivateOrLinkLocalIp(bare)) {
			throw new RangeError("Probe URL target host is blocked");
		}
		return { address: bare, family: literalVersion };
	}
	const lookup = options?.lookup ?? defaultDnsLookup;
	const resolved = await lookup(bare);
	if (resolved.length === 0) {
		throw new RangeError("Probe URL hostname did not resolve");
	}
	for (const entry of resolved) {
		const version = isIP(entry.address);
		if (version === 0) throw new RangeError("Probe URL resolved to an invalid address");
		const entryLocal = isLoopbackIp(entry.address);
		if (!(allowLocalhost && isLocalHostname(host) && entryLocal) && isPrivateOrLinkLocalIp(entry.address)) {
			throw new RangeError("Probe URL resolved to a blocked IP address");
		}
	}
	return resolved[0]!;
}

export function sendPinnedIpProbe(
	url: URL,
	target: RoutineProbeResolvedAddress,
	signal: AbortSignal,
): Promise<{ readonly status: number }> {
	return new Promise((resolvePromise, rejectPromise) => {
		const isHttps = url.protocol === "https:";
		const port = url.port ? Number.parseInt(url.port, 10) : isHttps ? 443 : 80;
		const path = `${url.pathname}${url.search}`;
		const bareHostname = stripBrackets(url.hostname);
		let settled = false;
		const settleResolve = (value: { readonly status: number }) => {
			if (settled) return;
			settled = true;
			resolvePromise(value);
		};
		const settleReject = (error: unknown) => {
			if (settled) return;
			settled = true;
			rejectPromise(error);
		};
		const handleResponse = (res: {
			statusCode?: number;
			on(event: string, listener: () => void): void;
			destroy(): void;
		}) => {
			const status = res.statusCode ?? 0;
			res.on("error", () => undefined);
			settleResolve({ status });
			res.destroy();
			req.destroy();
		};
		const req = isHttps
			? httpsRequest(
					{
						host: target.address,
						family: target.family,
						port,
						path,
						method: "GET",
						servername: isIP(bareHostname) === 0 ? bareHostname : undefined,
						headers: { host: url.host, "user-agent": "qorpera-routine-probe/1" },
						signal,
					},
					handleResponse,
				)
			: httpRequest(
					{
						host: target.address,
						family: target.family,
						port,
						path,
						method: "GET",
						headers: { host: url.host, "user-agent": "qorpera-routine-probe/1" },
						signal,
					},
					handleResponse,
				);
		req.on("error", settleReject);
		req.end();
	});
}

export function evaluateCheckGateTransition(
	previousHealthy: boolean | null,
	currentHealthy: boolean,
	previousConsecutiveFailures = 0,
): {
	readonly previousHealthy: boolean | null;
	readonly stateChanged: boolean;
	readonly shouldWake: boolean;
	readonly consecutiveFailures: number;
} {
	const stateChanged = previousHealthy !== null && previousHealthy !== currentHealthy;
	const consecutiveFailures = currentHealthy ? 0 : previousConsecutiveFailures + 1;
	const shouldWake = !currentHealthy || stateChanged;
	return { previousHealthy, stateChanged, shouldWake, consecutiveFailures };
}

function sanitizeSummary(raw: string): string {
	const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
	return (cleaned || "Check completed").slice(0, 500);
}

async function runHttpProbe(
	check: Extract<RoutineCheckBeforeWake, { kind: "http_probe" }>,
	options: RoutineCheckGateOptions,
	signal: AbortSignal,
): Promise<RoutineCheckProbeOutcome> {
	const expectStatus = check.expectStatus ?? 200;
	const timeoutMs = check.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
	const allowLocalhost = options.allowLocalhost === true;
	let url: URL;
	try {
		url = validateRoutineProbeUrl(check.url, allowLocalhost);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Probe URL rejected";
		return { ok: false, status: null, summary: sanitizeSummary(message), detail: message };
	}
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	signal.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		let status: number;
		if (options.fetch) {
			await resolveAndValidateProbeAddress(url, { allowLocalhost, lookup: options.lookup });
			const response = await options.fetch(url.toString(), {
				method: "GET",
				redirect: "manual",
				signal: controller.signal,
			});
			await response.body?.cancel().catch(() => undefined);
			status = response.status;
		} else {
			const resolved = await resolveAndValidateProbeAddress(url, { allowLocalhost, lookup: options.lookup });
			const answer = await sendPinnedIpProbe(url, resolved, controller.signal);
			status = answer.status;
		}
		const ok = status === expectStatus;
		return {
			ok,
			status,
			summary: ok ? `HTTP ${status} OK` : `HTTP ${status} (expected ${expectStatus})`,
			detail: ok ? null : `GET ${url.origin}${url.pathname} returned ${status}, expected ${expectStatus}`,
		};
	} catch (error) {
		if (signal.aborted) throw error;
		const message = error instanceof Error ? error.message : "HTTP probe error";
		return {
			ok: false,
			status: null,
			summary: sanitizeSummary(`HTTP probe failed: ${message}`),
			detail: message.slice(0, 2000),
		};
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
	}
}

export async function runRoutineCheckBeforeWake(
	check: RoutineCheckBeforeWake,
	previous: { readonly healthy: boolean | null; readonly consecutiveFailures?: number },
	options: RoutineCheckGateOptions,
	signal: AbortSignal,
): Promise<RoutineCheckGateDecision> {
	signal.throwIfAborted();
	const started = performance.now();
	let outcome: RoutineCheckProbeOutcome;
	if (check.kind === "http_probe") {
		outcome = await runHttpProbe(check, options, signal);
	} else {
		if (!options.runCodeChecks) {
			throw new Error("code_checks runner is not configured");
		}
		const timeoutMs = check.timeoutMs ?? DEFAULT_CODE_CHECKS_TIMEOUT_MS;
		const result = await options.runCodeChecks(
			{ ...(check.repo === undefined ? {} : { repo: check.repo }), timeoutMs },
			signal,
		);
		outcome = {
			ok: result.ok,
			status: null,
			summary: sanitizeSummary(result.summary),
			detail: result.detail === undefined || result.detail === null ? null : result.detail.slice(0, 2000),
		};
	}
	const durationMs = Math.max(0, Math.round(performance.now() - started));
	const transition = options.recordResult
		? await options.recordResult({ healthy: outcome.ok, summary: outcome.summary, detail: outcome.detail }, signal)
		: evaluateCheckGateTransition(previous.healthy, outcome.ok, previous.consecutiveFailures ?? 0);
	return Object.freeze({
		healthy: outcome.ok,
		previousHealthy: transition.previousHealthy,
		stateChanged: transition.stateChanged,
		shouldWake: transition.shouldWake,
		consecutiveFailures: transition.consecutiveFailures,
		status: outcome.status,
		summary: outcome.summary,
		detail: outcome.detail,
		durationMs,
	});
}
