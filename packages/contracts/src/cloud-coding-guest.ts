import { hasExactKeys, hasLoneSurrogate, isRecord, isUuid, utf8ByteLength } from "./wire-values.ts";

const CODE = /^(?:[A-Z][A-Z0-9_]{2,80}(?::[A-Z][A-Z0-9_]{0,63})?|AbortError|TimeoutError)$/;
const SIGNAL = /^SIG[A-Z0-9]{2,12}$/;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export const CODING_GUEST = /* @__PURE__ */ Object.freeze({
	node: "/usr/bin/node",
	agent: "/opt/qorpera-guest/agent.mjs",
	relayBinary: "/opt/qorpera-guest/qorpera-coding-relay",
	state: "/var/lib/qorpera-guest",
	runtime: "/run/qorpera-guest",
	folder: "/run/qorpera-folder",
	folderProgram: "/opt/qorpera-folder/qorpera-folder",
	maxInputBytes: 65536,
	maxPageBytes: 1048576,
	maxWaitMs: 20000,
	segmentBytes: 1048576,
	segments: 8,
	minUid: 200000,
	maxUid: 524287,
	maxStatusCommands: 256,
	usageProcesses: 8192,
	maxThreadHomes: 4096,
});

export const CODING_PACKAGE_CACHES = /* @__PURE__ */ Object.freeze({
	root: "/var/cache/qorpera-packages",
	group: "qorpera-coding",
	limitBytes: 8_589_934_592,
	ageDays: 30,
	tools: /* @__PURE__ */ Object.freeze<readonly CodingPackageCacheTool[]>([
		/* @__PURE__ */ Object.freeze({
			folder: "npm",
			variables: ["npm_config_cache"],
			settings: {},
			trees: ["_npx/*"],
		}),
		/* @__PURE__ */ Object.freeze({
			folder: "pnpm",
			variables: ["npm_config_store_dir", "pnpm_config_store_dir"],
			settings: {},
			trees: ["v*/links/*"],
		}),
		/* @__PURE__ */ Object.freeze({ folder: "pip", variables: ["PIP_CACHE_DIR"], settings: {}, trees: [] }),
		/* @__PURE__ */ Object.freeze({
			folder: "uv",
			variables: ["UV_CACHE_DIR"],
			settings: {},
			trees: ["archive-v*/*", "environments-v*/*", "builds-v*/*"],
		}),
		/* @__PURE__ */ Object.freeze({
			folder: "ms-playwright",
			variables: ["PLAYWRIGHT_BROWSERS_PATH"],
			settings: { PLAYWRIGHT_SKIP_BROWSER_GC: "1" },
			trees: ["*"],
		}),
		/* @__PURE__ */ Object.freeze({
			folder: "cargo",
			variables: ["CARGO_HOME"],
			settings: {},
			trees: ["registry/src/*", "git/checkouts/*"],
		}),
		/* @__PURE__ */ Object.freeze({
			folder: "go-mod",
			variables: ["GOMODCACHE"],
			settings: {},
			trees: ["*"],
		}),
		/* @__PURE__ */ Object.freeze({
			folder: "go-build",
			variables: ["GOCACHE"],
			settings: {},
			trees: [],
		}),
		/* @__PURE__ */ Object.freeze({
			folder: "bun",
			variables: ["BUN_INSTALL_CACHE_DIR"],
			settings: {},
			trees: ["*"],
		}),
		/* @__PURE__ */ Object.freeze({
			folder: "turbo",
			variables: ["TURBO_CACHE_DIR"],
			settings: {},
			trees: [],
		}),
		/* @__PURE__ */ Object.freeze({
			folder: "sccache",
			variables: ["SCCACHE_DIR"],
			settings: {},
			trees: [],
		}),
		/* @__PURE__ */ Object.freeze({
			folder: "node-compile-cache",
			variables: ["NODE_COMPILE_CACHE"],
			settings: {},
			trees: [],
		}),
	]),
});

export const CODING_CHECK_CACHES = /* @__PURE__ */ Object.freeze({
	root: "/var/cache/qorpera-check-caches",
	owner: "root",
	group: "root",
	mode: "0755",
	limitBytes: 8_589_934_592,
	ageDays: 30,
});

export interface CodingPackageCacheTool {
	readonly folder: string;
	readonly variables: readonly string[];
	readonly settings: Readonly<Record<string, string>>;
	readonly trees: readonly string[];
}

export const CODING_PACKAGE_CACHE_ENVIRONMENT: Readonly<Record<string, string>> = /* @__PURE__ */ Object.freeze(
	/* @__PURE__ */ Object.fromEntries(
		/* @__PURE__ */ CODING_PACKAGE_CACHES.tools.flatMap(({ folder, variables, settings }) => [
			...variables.map((variable) => [variable, `${CODING_PACKAGE_CACHES.root}/${folder}`]),
			...Object.entries(settings),
		]),
	),
);

export type CodingGuestVerb =
	| "mount"
	| "run"
	| "output"
	| "cancel"
	| "quiesce"
	| "stop-session"
	| "status"
	| "status-all"
	| "thread-homes";

export const CODING_GUEST_VERBS: readonly CodingGuestVerb[] = /* @__PURE__ */ Object.freeze([
	"mount",
	"run",
	"output",
	"cancel",
	"quiesce",
	"stop-session",
	"status",
	"status-all",
	"thread-homes",
]);

export interface CodingGuestView {
	readonly environmentId: string;
	readonly viewId: string;
	readonly pass: string;
}

export interface CodingGuestMountRequest {
	readonly schema: "qorpera.coding-guest-mount/v1" | "qorpera.coding-guest-mount/v2";
	readonly workerId: string;
	readonly uid: number;
	readonly gid: number;
	readonly view: CodingGuestView;
}

export interface CodingGuestRunRequest {
	readonly schema: "qorpera.coding-guest-run/v1";
	readonly workerId: string;
	readonly commandId: string;
	readonly uid: number;
	readonly gid: number;
	readonly command: string;
	readonly cwd: string;
	readonly environment: Readonly<Record<string, string>>;
	readonly timeoutMs: number | null;
}

export interface CodingGuestOutputRequest {
	readonly schema: "qorpera.coding-guest-output/v1";
	readonly workerId: string;
	readonly commandId: string;
	readonly offset: number;
	readonly maxBytes: number;
	readonly waitMs: number;
}

export interface CodingGuestCancelRequest {
	readonly schema: "qorpera.coding-guest-cancel/v1";
	readonly workerId: string;
	readonly commandId: string;
}

export interface CodingGuestSessionRequest {
	readonly schema: "qorpera.coding-guest-session/v1";
	readonly workerId: string;
}

export interface CodingGuestStatusAllRequest {
	readonly schema: "qorpera.coding-guest-status-all/v1";
	readonly workerIds: readonly string[];
}

export interface CodingGuestThreadHomesRequest {
	readonly schema: "qorpera.coding-guest-thread-homes/v1";
	readonly ended: readonly number[];
}

export interface CodingGuestRequests {
	mount: CodingGuestMountRequest;
	run: CodingGuestRunRequest;
	output: CodingGuestOutputRequest;
	cancel: CodingGuestCancelRequest;
	quiesce: CodingGuestSessionRequest;
	"stop-session": CodingGuestSessionRequest;
	status: CodingGuestSessionRequest;
	"status-all": CodingGuestStatusAllRequest;
	"thread-homes": CodingGuestThreadHomesRequest;
}

export type CodingGuestCommandState = "running" | "exited" | "cancelled" | "timed_out" | "lost";

export interface CodingGuestExit {
	readonly code: number | null;
	readonly signal: string | null;
}

export interface CodingGuestCommand {
	readonly commandId: string;
	readonly state: CodingGuestCommandState;
	readonly exit: CodingGuestExit | null;
	readonly end: number;
}

export interface CodingGuestMountAnswer {
	readonly schema: "qorpera.coding-guest-mounted/v1";
	readonly workerId: string;
	readonly viewId: string;
	readonly mount: "mounted" | "closed" | "unanswered";
	readonly packageCaches?: boolean;
}

export interface CodingGuestCommandAnswer extends CodingGuestCommand {
	readonly schema: "qorpera.coding-guest-command/v1";
	readonly workerId: string;
}

export interface CodingGuestOutputAnswer extends CodingGuestCommand {
	readonly schema: "qorpera.coding-guest-output/v1";
	readonly workerId: string;
	readonly offset: number;
	readonly bytes: number;
	readonly gap: number;
}

export interface CodingGuestSessionQuiescedAnswer {
	readonly schema: "qorpera.coding-guest-session-quiesced/v1";
	readonly workerId: string;
}

export interface CodingGuestSessionStoppedAnswer {
	readonly schema: "qorpera.coding-guest-session-stopped/v1";
	readonly workerId: string;
}

export interface CodingGuestUsage {
	readonly bootId: string;
	readonly uptimeMs: number;
	readonly cpuUsageUsec: number;
	readonly ioBytes: number;
	readonly ioComplete: boolean;
}

export interface CodingGuestStatusAnswer {
	readonly schema: "qorpera.coding-guest-status/v2";
	readonly workerId: string;
	readonly commands: readonly CodingGuestCommand[];
	readonly usage: CodingGuestUsage;
}

export interface CodingGuestStatusAllSession {
	readonly workerId: string;
	readonly commands: readonly CodingGuestCommand[];
	readonly usage: CodingGuestUsage;
}

export interface CodingGuestStatusAllAnswer {
	readonly schema: "qorpera.coding-guest-status-all/v1";
	readonly bootId: string;
	readonly uptimeMs: number;
	readonly sessions: readonly CodingGuestStatusAllSession[];
}

export interface CodingGuestThreadHomesAnswer {
	readonly schema: "qorpera.coding-guest-thread-homes/v1";
	readonly homes: readonly number[];
}

export interface CodingGuestAnswers {
	mount: CodingGuestMountAnswer;
	run: CodingGuestCommandAnswer;
	output: CodingGuestOutputAnswer;
	cancel: CodingGuestCommandAnswer;
	quiesce: CodingGuestSessionQuiescedAnswer;
	"stop-session": CodingGuestSessionStoppedAnswer;
	status: CodingGuestStatusAnswer;
	"status-all": CodingGuestStatusAllAnswer;
	"thread-homes": CodingGuestThreadHomesAnswer;
}

export interface CodingGuestRefusal {
	readonly schema: "qorpera.coding-guest-refusal/v1";
	readonly code: string;
}

const VIEW_KEYS = /* @__PURE__ */ Object.freeze(["environmentId", "pass", "viewId"]);
const EXIT_KEYS = /* @__PURE__ */ Object.freeze(["code", "signal"]);
const REFUSAL_KEYS = /* @__PURE__ */ Object.freeze(["code", "schema"]);
const COMMAND_ITEM_KEYS = /* @__PURE__ */ Object.freeze(["commandId", "end", "exit", "state"]);
const USAGE_KEYS = /* @__PURE__ */ Object.freeze(["bootId", "cpuUsageUsec", "ioBytes", "ioComplete", "uptimeMs"]);
const STATUS_ALL_ANSWER_KEYS = /* @__PURE__ */ Object.freeze(["bootId", "schema", "sessions", "uptimeMs"]);
const STATUS_ALL_SESSION_KEYS = /* @__PURE__ */ Object.freeze(["commands", "usage", "workerId"]);
const MOUNT_ANSWER_V1_KEYS = /* @__PURE__ */ Object.freeze(["mount", "schema", "viewId", "workerId"]);
const MOUNT_ANSWER_V2_KEYS = /* @__PURE__ */ Object.freeze(["mount", "packageCaches", "schema", "viewId", "workerId"]);
const THREAD_HOMES_ANSWER_KEYS = /* @__PURE__ */ Object.freeze(["homes", "schema"]);
const COMMAND_ANSWER_KEYS = /* @__PURE__ */ Object.freeze(["commandId", "end", "exit", "schema", "state", "workerId"]);
const OUTPUT_ANSWER_KEYS = /* @__PURE__ */ Object.freeze([
	"bytes",
	"commandId",
	"end",
	"exit",
	"gap",
	"offset",
	"schema",
	"state",
	"workerId",
]);
const SESSION_ANSWER_KEYS = /* @__PURE__ */ Object.freeze(["schema", "workerId"]);
const STATUS_ANSWER_KEYS = /* @__PURE__ */ Object.freeze(["commands", "schema", "usage", "workerId"]);

const REQUEST_KEYS: Readonly<Record<CodingGuestVerb, readonly string[]>> = /* @__PURE__ */ Object.freeze({
	mount: /* @__PURE__ */ Object.freeze(["gid", "schema", "uid", "view", "workerId"]),
	run: /* @__PURE__ */ Object.freeze([
		"command",
		"commandId",
		"cwd",
		"environment",
		"gid",
		"schema",
		"timeoutMs",
		"uid",
		"workerId",
	]),
	output: /* @__PURE__ */ Object.freeze(["commandId", "maxBytes", "offset", "schema", "waitMs", "workerId"]),
	cancel: /* @__PURE__ */ Object.freeze(["commandId", "schema", "workerId"]),
	quiesce: /* @__PURE__ */ Object.freeze(["schema", "workerId"]),
	"stop-session": /* @__PURE__ */ Object.freeze(["schema", "workerId"]),
	status: /* @__PURE__ */ Object.freeze(["schema", "workerId"]),
	"status-all": /* @__PURE__ */ Object.freeze(["schema", "workerIds"]),
	"thread-homes": /* @__PURE__ */ Object.freeze(["ended", "schema"]),
});

export const CODING_GUEST_MOUNT_V2 = "qorpera.coding-guest-mount/v2";

const REQUEST_SCHEMAS: Readonly<Record<CodingGuestVerb, string>> = /* @__PURE__ */ Object.freeze({
	mount: "qorpera.coding-guest-mount/v1",
	run: "qorpera.coding-guest-run/v1",
	output: "qorpera.coding-guest-output/v1",
	cancel: "qorpera.coding-guest-cancel/v1",
	quiesce: "qorpera.coding-guest-session/v1",
	"stop-session": "qorpera.coding-guest-session/v1",
	status: "qorpera.coding-guest-session/v1",
	"status-all": "qorpera.coding-guest-status-all/v1",
	"thread-homes": "qorpera.coding-guest-thread-homes/v1",
});

function object(value: unknown, keys: readonly string[], error: string): Record<string, unknown> {
	if (!isRecord(value) || !hasExactKeys(value, keys)) throw new Error(error);
	return value;
}

function id(value: unknown, error: string): string {
	if (!isUuid(value)) throw new Error(error);
	return value;
}

function count(value: unknown, max: number, error: string): number {
	if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > max) throw new Error(error);
	return Number(value);
}

function sessionUid(value: unknown, error: string): number {
	if (!Number.isSafeInteger(value) || Number(value) < CODING_GUEST.minUid || Number(value) > CODING_GUEST.maxUid)
		throw new Error(error);
	return Number(value);
}

function sessionUids(value: unknown, error: string): readonly number[] {
	if (!Array.isArray(value) || value.length > CODING_GUEST.maxThreadHomes) throw new Error(error);
	const uids = value.map((uid) => sessionUid(uid, error));
	if (new Set(uids).size !== uids.length) throw new Error(error);
	return Object.freeze(uids);
}

function text(value: unknown, maxBytes: number): value is string {
	return (
		typeof value === "string" &&
		!value.includes("\0") &&
		!hasLoneSurrogate(value) &&
		utf8ByteLength(value) <= maxBytes
	);
}

function absolutePath(value: unknown): value is string {
	return (
		text(value, 4096) &&
		value.startsWith("/") &&
		(value === "/" ||
			value
				.slice(1)
				.split("/")
				.every((part) => part !== "" && part !== "." && part !== ".."))
	);
}

function codingView(value: unknown, error: string): CodingGuestView {
	const view = object(value, VIEW_KEYS, error);
	if (!Object.values(view).every((field) => typeof field === "string" && /^[\x21-\x7e]{1,256}$/.test(field)))
		throw new Error(error);
	return Object.freeze({
		environmentId: view.environmentId as string,
		viewId: view.viewId as string,
		pass: view.pass as string,
	});
}

export function parseCodingGuestRequest<V extends CodingGuestVerb>(verb: V, value: unknown): CodingGuestRequests[V] {
	const error = "Invalid coding guest request";
	if (!CODING_GUEST_VERBS.includes(verb)) throw new Error(error);
	const input = object(value, REQUEST_KEYS[verb], error);
	if (input.schema !== REQUEST_SCHEMAS[verb] && !(verb === "mount" && input.schema === CODING_GUEST_MOUNT_V2))
		throw new Error(error);
	if (verb === "status-all") {
		if (!Array.isArray(input.workerIds) || input.workerIds.length > CODING_GUEST.maxStatusCommands)
			throw new Error(error);
		const workerIds = input.workerIds.map((entry) => id(entry, error));
		if (new Set(workerIds).size !== workerIds.length) throw new Error(error);
		const parsed: CodingGuestStatusAllRequest = Object.freeze({
			schema: "qorpera.coding-guest-status-all/v1",
			workerIds: Object.freeze(workerIds),
		});
		return parsed as CodingGuestRequests[V];
	}
	if (verb === "thread-homes") {
		const parsed: CodingGuestThreadHomesRequest = Object.freeze({
			schema: "qorpera.coding-guest-thread-homes/v1",
			ended: sessionUids(input.ended, error),
		});
		return parsed as CodingGuestRequests[V];
	}
	id(input.workerId, error);
	if ("commandId" in input) id(input.commandId, error);
	if (verb === "mount" || verb === "run") {
		sessionUid(input.uid, error);
		sessionUid(input.gid, error);
	}
	if (verb === "mount") {
		const parsed: CodingGuestMountRequest = Object.freeze({
			schema: input.schema as CodingGuestMountRequest["schema"],
			workerId: input.workerId as string,
			uid: input.uid as number,
			gid: input.gid as number,
			view: codingView(input.view, error),
		});
		return parsed as CodingGuestRequests[V];
	}
	if (verb === "run") {
		const environment = input.environment;
		if (
			!text(input.command, 16384) ||
			!input.command.trim() ||
			!absolutePath(input.cwd) ||
			!isRecord(environment) ||
			Object.keys(environment).length > 256 ||
			!Object.entries(environment).every(([name, setting]) => ENVIRONMENT_NAME.test(name) && text(setting, 32768)) ||
			(input.timeoutMs !== null && (!Number.isSafeInteger(input.timeoutMs) || Number(input.timeoutMs) < 1000))
		)
			throw new Error(error);
		const parsed: CodingGuestRunRequest = Object.freeze({
			schema: "qorpera.coding-guest-run/v1",
			workerId: input.workerId as string,
			commandId: input.commandId as string,
			uid: input.uid as number,
			gid: input.gid as number,
			command: input.command,
			cwd: input.cwd,
			environment: Object.freeze({ ...(environment as Record<string, string>) }),
			timeoutMs: input.timeoutMs as number | null,
		});
		return parsed as CodingGuestRequests[V];
	}
	if (verb === "output") {
		count(input.offset, Number.MAX_SAFE_INTEGER, error);
		if (count(input.maxBytes, CODING_GUEST.maxPageBytes, error) < 1) throw new Error(error);
		count(input.waitMs, CODING_GUEST.maxWaitMs, error);
	}
	return Object.freeze({ ...input }) as unknown as CodingGuestRequests[V];
}

function exit(value: unknown, error: string): CodingGuestExit | null {
	if (value === null) return null;
	const input = object(value, EXIT_KEYS, error);
	if (
		input.code === null
			? typeof input.signal !== "string" || !SIGNAL.test(input.signal)
			: input.signal !== null ||
				!Number.isSafeInteger(input.code) ||
				Number(input.code) < 0 ||
				Number(input.code) > 255
	)
		throw new Error(error);
	return Object.freeze({ code: input.code as number | null, signal: input.signal as string | null });
}

function command(input: Record<string, unknown>, error: string): CodingGuestCommand {
	const state = input.state;
	const ended = exit(input.exit, error);
	if (
		typeof state !== "string" ||
		!["running", "exited", "cancelled", "timed_out", "lost"].includes(state) ||
		(state === "exited" ? ended === null : (state === "running" || state === "lost") && ended !== null)
	)
		throw new Error(error);
	return {
		commandId: id(input.commandId, error),
		state: state as CodingGuestCommandState,
		exit: ended,
		end: count(input.end, Number.MAX_SAFE_INTEGER, error),
	};
}

function parseStatusSessionPayload(
	commandsRaw: unknown,
	usageRaw: unknown,
	error: string,
): { readonly commands: readonly CodingGuestCommand[]; readonly usage: CodingGuestUsage } {
	if (!Array.isArray(commandsRaw) || commandsRaw.length > CODING_GUEST.maxStatusCommands) throw new Error(error);
	const commands = commandsRaw.map((item) => Object.freeze(command(object(item, COMMAND_ITEM_KEYS, error), error)));
	if (new Set(commands.map((item) => item.commandId)).size !== commands.length) throw new Error(error);
	const usage = object(usageRaw, USAGE_KEYS, error);
	if (typeof usage.ioComplete !== "boolean") throw new Error(error);
	return {
		commands: Object.freeze(commands),
		usage: Object.freeze({
			bootId: id(usage.bootId, error),
			uptimeMs: count(usage.uptimeMs, Number.MAX_SAFE_INTEGER, error),
			cpuUsageUsec: count(usage.cpuUsageUsec, Number.MAX_SAFE_INTEGER, error),
			ioBytes: count(usage.ioBytes, Number.MAX_SAFE_INTEGER, error),
			ioComplete: usage.ioComplete,
		}),
	};
}

export function parseCodingGuestRefusal(value: unknown): CodingGuestRefusal | undefined {
	if (!isRecord(value)) return undefined;
	if (value.schema !== "qorpera.coding-guest-refusal/v1") return undefined;
	const input = object(value, REFUSAL_KEYS, "Invalid coding guest refusal");
	if (typeof input.code !== "string" || !CODE.test(input.code)) throw new Error("Invalid coding guest refusal");
	return Object.freeze({ schema: "qorpera.coding-guest-refusal/v1", code: input.code });
}

export function parseCodingGuestAnswer<V extends CodingGuestVerb>(
	verb: V,
	request: CodingGuestRequests[V],
	value: unknown,
): CodingGuestAnswers[V] {
	const error = "Invalid coding guest answer";
	if (!CODING_GUEST_VERBS.includes(verb) || !isRecord(value)) throw new Error(error);
	if (verb === "status-all") {
		const asked = request as CodingGuestStatusAllRequest;
		const input = object(value, STATUS_ALL_ANSWER_KEYS, error);
		if (input.schema !== "qorpera.coding-guest-status-all/v1" || !Array.isArray(input.sessions))
			throw new Error(error);
		const bootId = id(input.bootId, error);
		const uptimeMs = count(input.uptimeMs, Number.MAX_SAFE_INTEGER, error);
		if (input.sessions.length !== asked.workerIds.length) throw new Error(error);
		const expected = new Set(asked.workerIds);
		const seenWorkers = new Set<string>();
		const sessions = input.sessions.map((entry) => {
			const row = object(entry, STATUS_ALL_SESSION_KEYS, error);
			const sessionWorkerId = id(row.workerId, error);
			if (!expected.has(sessionWorkerId) || seenWorkers.has(sessionWorkerId)) throw new Error(error);
			seenWorkers.add(sessionWorkerId);
			const payload = parseStatusSessionPayload(row.commands, row.usage, error);
			if (payload.usage.bootId !== bootId || payload.usage.uptimeMs !== uptimeMs) throw new Error(error);
			return Object.freeze({
				workerId: sessionWorkerId,
				commands: payload.commands,
				usage: payload.usage,
			});
		});
		const parsed: CodingGuestStatusAllAnswer = Object.freeze({
			schema: "qorpera.coding-guest-status-all/v1",
			bootId,
			uptimeMs,
			sessions: Object.freeze(sessions),
		});
		return parsed as CodingGuestAnswers[V];
	}
	if (verb === "thread-homes") {
		const input = object(value, THREAD_HOMES_ANSWER_KEYS, error);
		if (input.schema !== "qorpera.coding-guest-thread-homes/v1") throw new Error(error);
		const parsed: CodingGuestThreadHomesAnswer = Object.freeze({
			schema: "qorpera.coding-guest-thread-homes/v1",
			homes: sessionUids(input.homes, error),
		});
		return parsed as CodingGuestAnswers[V];
	}
	const { workerId } = request as Exclude<
		CodingGuestRequests[V],
		CodingGuestStatusAllRequest | CodingGuestThreadHomesRequest
	>;
	if (value.workerId !== workerId) throw new Error(error);
	if (verb === "mount") {
		const word =
			(request as CodingGuestMountRequest).schema === CODING_GUEST_MOUNT_V2 && Object.hasOwn(value, "packageCaches");
		const input = object(value, word ? MOUNT_ANSWER_V2_KEYS : MOUNT_ANSWER_V1_KEYS, error);
		if (
			input.schema !== "qorpera.coding-guest-mounted/v1" ||
			input.viewId !== (request as CodingGuestMountRequest).view.viewId ||
			typeof input.mount !== "string" ||
			!["mounted", "closed", "unanswered"].includes(input.mount) ||
			(word && typeof input.packageCaches !== "boolean")
		)
			throw new Error(error);
		const parsed: CodingGuestMountAnswer = Object.freeze({
			schema: "qorpera.coding-guest-mounted/v1",
			workerId,
			viewId: input.viewId as string,
			mount: input.mount as CodingGuestMountAnswer["mount"],
			...(word ? { packageCaches: input.packageCaches as boolean } : {}),
		});
		return parsed as CodingGuestAnswers[V];
	}
	if (verb === "run" || verb === "cancel") {
		const input = object(value, COMMAND_ANSWER_KEYS, error);
		const read = command(input, error);
		if (
			input.schema !== "qorpera.coding-guest-command/v1" ||
			read.commandId !== (request as CodingGuestCancelRequest).commandId
		)
			throw new Error(error);
		const parsed: CodingGuestCommandAnswer = Object.freeze({
			schema: "qorpera.coding-guest-command/v1",
			workerId,
			...read,
		});
		return parsed as CodingGuestAnswers[V];
	}
	if (verb === "output") {
		const asked = request as CodingGuestOutputRequest;
		const input = object(value, OUTPUT_ANSWER_KEYS, error);
		const read = command(input, error);
		const offset = count(input.offset, Number.MAX_SAFE_INTEGER, error);
		const bytes = count(input.bytes, asked.maxBytes, error);
		const gap = count(input.gap, Number.MAX_SAFE_INTEGER, error);
		if (
			input.schema !== "qorpera.coding-guest-output/v1" ||
			read.commandId !== asked.commandId ||
			offset !== asked.offset + gap ||
			offset + bytes > read.end
		)
			throw new Error(error);
		const parsed: CodingGuestOutputAnswer = Object.freeze({
			schema: "qorpera.coding-guest-output/v1",
			workerId,
			...read,
			offset,
			bytes,
			gap,
		});
		return parsed as CodingGuestAnswers[V];
	}
	if (verb === "quiesce" || verb === "stop-session") {
		const schema =
			verb === "quiesce" ? "qorpera.coding-guest-session-quiesced/v1" : "qorpera.coding-guest-session-stopped/v1";
		const input = object(value, SESSION_ANSWER_KEYS, error);
		if (input.schema !== schema) throw new Error(error);
		return Object.freeze({ schema, workerId }) as CodingGuestAnswers[V];
	}
	const input = object(value, STATUS_ANSWER_KEYS, error);
	if (input.schema !== "qorpera.coding-guest-status/v2") throw new Error(error);
	const payload = parseStatusSessionPayload(input.commands, input.usage, error);
	const parsed: CodingGuestStatusAnswer = Object.freeze({
		schema: "qorpera.coding-guest-status/v2",
		workerId,
		commands: payload.commands,
		usage: payload.usage,
	});
	return parsed as CodingGuestAnswers[V];
}
