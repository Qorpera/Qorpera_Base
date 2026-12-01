import { isUuid } from "./wire-values.ts";

// The coding guest agent's protocol (F3 step 5g-2b; deploy/first-node/RUNTIME-FOLDER-CODING-MACHINES.md "The guest
// agent", "Mounts in the VM", "Commands and sessions"). The agent is root's program in a member's coding machine and
// is untrusted: the executor drives it only over LXD exec, one verb per exec (`/usr/bin/node <agent> <verb>`), with
// the request as JSON on stdin (never in an argument, LXD config or a unit's environment) and the answer as one JSON
// line on stdout. `output` follows its line with exactly the bytes the line names. Both sides parse with these
// functions: the agent its requests, the executor every answer as bounded, untrusted data. The executor's journal and
// SQL stay the truth; an answer is an observation.

const CODE = /^(?:[A-Z][A-Z0-9_]{2,80}(?::[A-Z][A-Z0-9_]{0,63})?|AbortError|TimeoutError)$/;
const SIGNAL = /^SIG[A-Z0-9]{2,12}$/;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** The agent's fixed places and bounds. */
export const CODING_GUEST = /* @__PURE__ */ Object.freeze({
	node: "/usr/bin/node",
	/** Pushed by the executor at each start; 5f makes the folder (root 0755). */
	agent: "/opt/qorpera-guest/agent.mjs",
	relayBinary: "/opt/qorpera-guest/qorpera-coding-relay",
	/** On the machine's disk: each session's commands, their intents and their output rings. */
	state: "/var/lib/qorpera-guest",
	/** In memory: a command's input until systemd opened it, and the session networks' allocation. */
	runtime: "/run/qorpera-guest",
	/** In memory: each session's view file, the folder program's state and its mount. */
	folder: "/run/qorpera-folder",
	folderProgram: "/opt/qorpera-folder/qorpera-folder",
	/** A request on stdin. */
	maxInputBytes: 65536,
	/** One `output` answer's bytes. */
	maxPageBytes: 1048576,
	/** How long `output` waits for new bytes while the command runs. */
	maxWaitMs: 20000,
	/** A command's output ring: this many segments of this size; anything older is a gap. */
	segmentBytes: 1048576,
	segments: 8,
	/** Session uids (SQL allocates one per session). */
	minUid: 200000,
	maxUid: 524287,
	/** One `status` answer's commands. */
	maxStatusCommands: 256,
	/** The most of the machine's processes one `status` reads for the session's bytes. */
	usageProcesses: 8192,
});

/** The machine's package caches (own code storage, step 6, part W): download caches its sessions and Qorpera's checks
 * share. A machine serves one member, one agent and one repository, and every session user there is root through sudo,
 * so a cache its sessions share crosses no line that exists. The guest agent makes the folder and one per tool (root,
 * group `group`, 2775, the group's rwx as access and default ACL entries) at the first mount of each boot, empties whole
 * tool folders, least recently used first, while they hold more than `limitBytes`, and tmpfiles removes the files
 * not read, written or changed for `ageDays`, but in a tool's `trees`, which the agent removes whole, at boot, when
 * nothing in one was used for as long. The executor points each tool at its folder in every session command's and every checks command's
 * environment (CODING_PACKAGE_CACHE_ENVIRONMENT), over a company value of the same name. Download caches only: no build
 * cache, and not Go, cargo or mise, whose caches hold configuration or programs. Not yarn 1 either: it makes its cache's
 * folders with its own umask applied (0755), so another session could read them but not add to them (EACCES in the
 * image's proof, 12 Nov 2026). pnpm 10 reads `npm_config_store_dir`, pnpm 12 only `pnpm_config_store_dir`: both are
 * set. The executor sets them only for a machine whose agent said the caches are ready (`packageCaches` in the mount
 * answer), so a machine whose agent is older, or whose folder could not be made, works as before.
 *
 * A tool's own cleanup, run by one session, cannot see what another session's projects (in their 0700 homes) still
 * use. Playwright's is the one that deletes what is in use: its browser GC treats another user's unreadable install
 * as gone and removes that user's browsers (seen on node01, 12 Nov 2026), so it is off
 * (`PLAYWRIGHT_SKIP_BROWSER_GC=1`) and the agent's age of whole trees cleans instead. npm's, pnpm's, pip's and uv's
 * own cleanups only cost a download again (`lanes/own-code-storage/build6/W.md`). */
export const CODING_PACKAGE_CACHES = /* @__PURE__ */ Object.freeze({
	root: "/var/cache/qorpera-packages",
	group: "qorpera-coding",
	/** 8 GiB, written out: `**` would keep this object in every bundle of contracts, used or not. */
	limitBytes: 8_589_934_592,
	/** tmpfiles' age (`<ageDays>d`), and the age of a whole tree. */
	ageDays: 30,
	tools: /* @__PURE__ */ Object.freeze<readonly CodingPackageCacheTool[]>([
		/* @__PURE__ */ Object.freeze({
			folder: "npm",
			variables: ["npm_config_cache"],
			settings: {},
			trees: ["_npx/*"],
		}),
		// pnpm 10 reads npm's name for it; 11 and later only their own. Its global virtual store (off by default) links
		// projects into the store.
		/* @__PURE__ */ Object.freeze({
			folder: "pnpm",
			variables: ["npm_config_store_dir", "pnpm_config_store_dir"],
			settings: {},
			trees: ["v*/links/*"],
		}),
		/* @__PURE__ */ Object.freeze({ folder: "pip", variables: ["PIP_CACHE_DIR"], settings: {}, trees: [] }),
		// uv's unpacked wheels, which venvs link to and which a later install links from, and its own environments.
		/* @__PURE__ */ Object.freeze({
			folder: "uv",
			variables: ["UV_CACHE_DIR"],
			settings: {},
			trees: ["archive-v*/*", "environments-v*/*", "builds-v*/*"],
		}),
		// Browsers run from here, each a tree.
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
/** One tool of the machine's package caches. */
export interface CodingPackageCacheTool {
	/** Its folder under the root. */
	readonly folder: string;
	/** The variables that point the tool at its folder. */
	readonly variables: readonly string[];
	/** The rest of what it needs to share its folder: set beside the variables. */
	readonly settings: Readonly<Record<string, string>>;
	/** Patterns, below the folder (`*` any one name), of trees the tool runs or links from in place: one missing a part
	 * is broken, not only smaller. tmpfiles ages none of their files; the agent removes one whole at boot when nothing
	 * in it was read, written or changed for `ageDays`. */
	readonly trees: readonly string[];
}
/** Each tool's variables and its folder, and its settings, as every session command and every checks command of a
 * machine whose caches are ready gets them. Every call is marked pure, so a program that does not use it (the coding
 * guest's four helpers, which must stay within CODING_GUEST_HELPER_MAX_BYTES) bundles none of it. */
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
	| "status-all";
export const CODING_GUEST_VERBS: readonly CodingGuestVerb[] = /* @__PURE__ */ Object.freeze([
	"mount",
	"run",
	"output",
	"cancel",
	"quiesce",
	"stop-session",
	"status",
	"status-all",
]);

/** A coding view the node's folder service opened for the session (5g-4 opens it). */
export interface CodingGuestView {
	readonly environmentId: string;
	readonly viewId: string;
	readonly pass: string;
}
/** Shows the session's newest view at /run/qorpera-folder/mounts/<worker32>, owned by the session's uid. `v2` (own code
 * storage, step 6) asks the same and also that the answer say whether the machine's package caches are ready
 * (`packageCaches`): an agent from before refuses it as an invalid request, having done nothing, and is asked again in
 * `v1`; an agent asked in `v1` answers exactly as before, so an executor from before reads it. */
export interface CodingGuestMountRequest {
	readonly schema: "qorpera.coding-guest-mount/v1" | "qorpera.coding-guest-mount/v2";
	readonly workerId: string;
	readonly uid: number;
	readonly gid: number;
	readonly view: CodingGuestView;
}
/** Starts a command once per commandId: the same request again only reads its state, another is refused. */
export interface CodingGuestRunRequest {
	readonly schema: "qorpera.coding-guest-run/v1";
	readonly workerId: string;
	readonly commandId: string;
	readonly uid: number;
	readonly gid: number;
	/** Run by `bash --noprofile --norc -c`. */
	readonly command: string;
	readonly cwd: string;
	/** The whole environment, built by the executor; nothing of the guest's is added. */
	readonly environment: Readonly<Record<string, string>>;
	/** A deadline the agent chose; null runs it until it exits or is cancelled. */
	readonly timeoutMs: number | null;
}
/** Reads a command's output from `offset`; waits up to `waitMs` while it runs and has nothing new. */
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
/** `quiesce`, `stop-session` and `status`. */
export interface CodingGuestSessionRequest {
	readonly schema: "qorpera.coding-guest-session/v1";
	readonly workerId: string;
}
export interface CodingGuestStatusAllRequest {
	readonly schema: "qorpera.coding-guest-status-all/v1";
	readonly workerIds: readonly string[];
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
}

/** running: its unit runs it; exited: bash ended (exit says how); cancelled: the executor stopped it; timed_out: its
 * deadline stopped it; lost: it ended with no record of how (the machine restarted, or its unit is gone). */
export type CodingGuestCommandState = "running" | "exited" | "cancelled" | "timed_out" | "lost";
/** How bash ended: one of the two is set. */
export interface CodingGuestExit {
	readonly code: number | null;
	readonly signal: string | null;
}
export interface CodingGuestCommand {
	readonly commandId: string;
	readonly state: CodingGuestCommandState;
	readonly exit: CodingGuestExit | null;
	/** Every byte the command printed so far; final once the state is not running. */
	readonly end: number;
}
export interface CodingGuestMountAnswer {
	readonly schema: "qorpera.coding-guest-mounted/v1";
	readonly workerId: string;
	readonly viewId: string;
	/** mounted: the program's mount is up; closed: the node closed or refused the view; unanswered: not yet. */
	readonly mount: "mounted" | "closed" | "unanswered";
	/** Only in the answer to a `v2` request: whether the machine's package caches (CODING_PACKAGE_CACHES) are made this
	 * boot. Read as false when absent. */
	readonly packageCaches?: boolean;
}
/** `run` and `cancel`. */
export interface CodingGuestCommandAnswer extends CodingGuestCommand {
	readonly schema: "qorpera.coding-guest-command/v1";
	readonly workerId: string;
}
/** Followed by exactly `bytes` bytes of output, which start at `offset`. `gap` is how many bytes before `offset` the
 * ring had already dropped since the requested offset. */
export interface CodingGuestOutputAnswer extends CodingGuestCommand {
	readonly schema: "qorpera.coding-guest-output/v1";
	readonly workerId: string;
	readonly offset: number;
	readonly bytes: number;
	readonly gap: number;
}
/** Nothing of the session runs any more (its commands, its user manager), and its view is still mounted. */
export interface CodingGuestSessionQuiescedAnswer {
	readonly schema: "qorpera.coding-guest-session-quiesced/v1";
	readonly workerId: string;
}
export interface CodingGuestSessionStoppedAnswer {
	readonly schema: "qorpera.coding-guest-session-stopped/v1";
	readonly workerId: string;
}
/** The session's work so far, on its boot's clock: what the executor's one idle rule (`@qorpera/contracts` idle-rule)
 * compares between two looks, to tell busy commands from waiting ones. */
export interface CodingGuestUsage {
	readonly bootId: string;
	/** When it was read: /proc/uptime. */
	readonly uptimeMs: number;
	/** The processor time of the session's slice and of its user's slice (the user manager and what that started). */
	readonly cpuUsageUsec: number;
	/** The bytes their running processes passed to read and write calls so far (/proc/<pid>/io rchar + wchar), the
	 * command relays' aside. */
	readonly ioBytes: number;
	/** False when the machine ran more processes than one `status` reads (CODING_GUEST.usageProcesses), so `ioBytes` may
	 * leave some of the session's out. The executor counts such a look busy: what it cannot see never lets the machine
	 * sleep. */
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
export interface CodingGuestAnswers {
	mount: CodingGuestMountAnswer;
	run: CodingGuestCommandAnswer;
	output: CodingGuestOutputAnswer;
	cancel: CodingGuestCommandAnswer;
	quiesce: CodingGuestSessionQuiescedAnswer;
	"stop-session": CodingGuestSessionStoppedAnswer;
	status: CodingGuestStatusAnswer;
	"status-all": CodingGuestStatusAllAnswer;
}
/** Any verb's refusal: nothing was started, or the outcome is unknown and a read shows it. */
export interface CodingGuestRefusal {
	readonly schema: "qorpera.coding-guest-refusal/v1";
	readonly code: string;
}

function object(value: unknown, keys: string, error: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join() !== keys)
		throw new Error(error);
	return value as Record<string, unknown>;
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
function text(value: unknown, maxBytes: number): value is string {
	return (
		typeof value === "string" &&
		!value.includes("\0") &&
		!/[\ud800-\udfff]/u.test(value) &&
		Buffer.byteLength(value) <= maxBytes
	);
}
/** An absolute path without `.` or `..` parts, empty parts or a trailing slash (but `/`). */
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

const REQUEST_KEYS: Record<CodingGuestVerb, string> = {
	mount: "gid,schema,uid,view,workerId",
	run: "command,commandId,cwd,environment,gid,schema,timeoutMs,uid,workerId",
	output: "commandId,maxBytes,offset,schema,waitMs,workerId",
	cancel: "commandId,schema,workerId",
	quiesce: "schema,workerId",
	"stop-session": "schema,workerId",
	status: "schema,workerId",
	"status-all": "schema,workerIds",
};
export const CODING_GUEST_MOUNT_V2 = "qorpera.coding-guest-mount/v2";
const REQUEST_SCHEMAS: Record<CodingGuestVerb, string> = {
	mount: "qorpera.coding-guest-mount/v1",
	run: "qorpera.coding-guest-run/v1",
	output: "qorpera.coding-guest-output/v1",
	cancel: "qorpera.coding-guest-cancel/v1",
	quiesce: "qorpera.coding-guest-session/v1",
	"stop-session": "qorpera.coding-guest-session/v1",
	status: "qorpera.coding-guest-session/v1",
	"status-all": "qorpera.coding-guest-status-all/v1",
};

/** The view's three fields are printable ASCII without spaces: the folder program reads them from a file. */
function codingView(value: unknown, error: string): CodingGuestView {
	const view = object(value, "environmentId,pass,viewId", error);
	if (!Object.values(view).every((field) => typeof field === "string" && /^[\x21-\x7e]{1,256}$/.test(field)))
		throw new Error(error);
	return Object.freeze({
		environmentId: view.environmentId as string,
		viewId: view.viewId as string,
		pass: view.pass as string,
	});
}

/** A verb's request, closed and bounded. Never quotes the input in its error: a view's pass or an environment's
 * secret may be in it. */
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
		return Object.freeze({
			schema: "qorpera.coding-guest-status-all/v1",
			workerIds: Object.freeze(workerIds),
		}) as never;
	}
	id(input.workerId, error);
	if ("commandId" in input) id(input.commandId, error);
	if (verb === "mount" || verb === "run") {
		sessionUid(input.uid, error);
		sessionUid(input.gid, error);
	}
	if (verb === "mount") return Object.freeze({ ...input, view: codingView(input.view, error) }) as never;
	if (verb === "run") {
		const environment = input.environment;
		if (
			!text(input.command, 16384) ||
			!input.command.trim() ||
			!absolutePath(input.cwd) ||
			!environment ||
			typeof environment !== "object" ||
			Array.isArray(environment) ||
			Object.keys(environment).length > 256 ||
			!Object.entries(environment).every(([name, setting]) => ENVIRONMENT_NAME.test(name) && text(setting, 32768)) ||
			(input.timeoutMs !== null && (!Number.isSafeInteger(input.timeoutMs) || Number(input.timeoutMs) < 1000))
		)
			throw new Error(error);
		return Object.freeze({ ...input, environment: Object.freeze({ ...environment }) }) as never;
	}
	if (verb === "output") {
		count(input.offset, Number.MAX_SAFE_INTEGER, error);
		if (count(input.maxBytes, CODING_GUEST.maxPageBytes, error) < 1) throw new Error(error);
		count(input.waitMs, CODING_GUEST.maxWaitMs, error);
	}
	return Object.freeze({ ...input }) as never;
}

function exit(value: unknown, error: string): CodingGuestExit | null {
	if (value === null) return null;
	const input = object(value, "code,signal", error);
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

/** A refusal, or undefined when the line is not one. */
export function parseCodingGuestRefusal(value: unknown): CodingGuestRefusal | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	if ((value as Record<string, unknown>).schema !== "qorpera.coding-guest-refusal/v1") return undefined;
	const input = object(value, "code,schema", "Invalid coding guest refusal");
	if (typeof input.code !== "string" || !CODE.test(input.code)) throw new Error("Invalid coding guest refusal");
	return Object.freeze({ schema: "qorpera.coding-guest-refusal/v1", code: input.code });
}

/** A verb's answer line (already parsed JSON), checked against the request it answers. A refusal is not an answer:
 * read it with parseCodingGuestRefusal first. */
export function parseCodingGuestAnswer<V extends CodingGuestVerb>(
	verb: V,
	request: CodingGuestRequests[V],
	value: unknown,
): CodingGuestAnswers[V] {
	const error = "Invalid coding guest answer";
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(error);
	if (verb === "status-all") {
		const asked = request as CodingGuestStatusAllRequest;
		const input = object(value, "bootId,schema,sessions,uptimeMs", error);
		if (input.schema !== "qorpera.coding-guest-status-all/v1" || !Array.isArray(input.sessions))
			throw new Error(error);
		const bootId = id(input.bootId, error);
		const uptimeMs = count(input.uptimeMs, Number.MAX_SAFE_INTEGER, error);
		if (input.sessions.length !== asked.workerIds.length) throw new Error(error);
		const expected = new Set(asked.workerIds);
		const seenWorkers = new Set<string>();
		const sessions = input.sessions.map((entry) => {
			const row = object(entry, "commands,usage,workerId", error);
			const sessionWorkerId = id(row.workerId, error);
			if (!expected.has(sessionWorkerId) || seenWorkers.has(sessionWorkerId)) throw new Error(error);
			seenWorkers.add(sessionWorkerId);
			if (!Array.isArray(row.commands) || row.commands.length > CODING_GUEST.maxStatusCommands)
				throw new Error(error);
			const commands = row.commands.map((item) =>
				Object.freeze(command(object(item, "commandId,end,exit,state", error), error)),
			);
			if (new Set(commands.map((item) => item.commandId)).size !== commands.length) throw new Error(error);
			const usage = object(row.usage, "bootId,cpuUsageUsec,ioBytes,ioComplete,uptimeMs", error);
			if (typeof usage.ioComplete !== "boolean") throw new Error(error);
			const usageBootId = id(usage.bootId, error);
			const usageUptimeMs = count(usage.uptimeMs, Number.MAX_SAFE_INTEGER, error);
			if (usageBootId !== bootId || usageUptimeMs !== uptimeMs) throw new Error(error);
			return Object.freeze({
				workerId: sessionWorkerId,
				commands: Object.freeze(commands),
				usage: Object.freeze({
					bootId: usageBootId,
					uptimeMs: usageUptimeMs,
					cpuUsageUsec: count(usage.cpuUsageUsec, Number.MAX_SAFE_INTEGER, error),
					ioBytes: count(usage.ioBytes, Number.MAX_SAFE_INTEGER, error),
					ioComplete: usage.ioComplete,
				}),
			});
		});
		return Object.freeze({
			schema: "qorpera.coding-guest-status-all/v1",
			bootId,
			uptimeMs,
			sessions: Object.freeze(sessions),
		}) as never;
	}
	const workerId = (request as Exclude<CodingGuestRequests[V], CodingGuestStatusAllRequest>).workerId;
	if ((value as Record<string, unknown>).workerId !== workerId) throw new Error(error);
	if (verb === "mount") {
		// A v1 answer is exactly the four keys, as before; a v2 request's may also say whether the caches are ready.
		const word = (request as CodingGuestMountRequest).schema === CODING_GUEST_MOUNT_V2 && "packageCaches" in value;
		const input = object(
			value,
			word ? "mount,packageCaches,schema,viewId,workerId" : "mount,schema,viewId,workerId",
			error,
		);
		if (
			input.schema !== "qorpera.coding-guest-mounted/v1" ||
			input.viewId !== (request as CodingGuestMountRequest).view.viewId ||
			typeof input.mount !== "string" ||
			!["mounted", "closed", "unanswered"].includes(input.mount) ||
			(word && typeof input.packageCaches !== "boolean")
		)
			throw new Error(error);
		return Object.freeze({ ...input }) as never;
	}
	if (verb === "run" || verb === "cancel") {
		const input = object(value, "commandId,end,exit,schema,state,workerId", error);
		const read = command(input, error);
		if (
			input.schema !== "qorpera.coding-guest-command/v1" ||
			read.commandId !== (request as CodingGuestCancelRequest).commandId
		)
			throw new Error(error);
		return Object.freeze({ schema: "qorpera.coding-guest-command/v1", workerId, ...read }) as never;
	}
	if (verb === "output") {
		const asked = request as CodingGuestOutputRequest;
		const input = object(value, "bytes,commandId,end,exit,gap,offset,schema,state,workerId", error);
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
		return Object.freeze({
			schema: "qorpera.coding-guest-output/v1",
			workerId,
			...read,
			offset,
			bytes,
			gap,
		}) as never;
	}
	if (verb === "quiesce" || verb === "stop-session") {
		const schema =
			verb === "quiesce" ? "qorpera.coding-guest-session-quiesced/v1" : "qorpera.coding-guest-session-stopped/v1";
		const input = object(value, "schema,workerId", error);
		if (input.schema !== schema) throw new Error(error);
		return Object.freeze({ schema, workerId }) as never;
	}
	const input = object(value, "commands,schema,usage,workerId", error);
	if (
		input.schema !== "qorpera.coding-guest-status/v2" ||
		!Array.isArray(input.commands) ||
		input.commands.length > CODING_GUEST.maxStatusCommands
	)
		throw new Error(error);
	const commands = input.commands.map((entry) =>
		Object.freeze(command(object(entry, "commandId,end,exit,state", error), error)),
	);
	if (new Set(commands.map((entry) => entry.commandId)).size !== commands.length) throw new Error(error);
	const usage = object(input.usage, "bootId,cpuUsageUsec,ioBytes,ioComplete,uptimeMs", error);
	if (typeof usage.ioComplete !== "boolean") throw new Error(error);
	return Object.freeze({
		schema: "qorpera.coding-guest-status/v2",
		workerId,
		commands: Object.freeze(commands),
		usage: Object.freeze({
			bootId: id(usage.bootId, error),
			uptimeMs: count(usage.uptimeMs, Number.MAX_SAFE_INTEGER, error),
			cpuUsageUsec: count(usage.cpuUsageUsec, Number.MAX_SAFE_INTEGER, error),
			ioBytes: count(usage.ioBytes, Number.MAX_SAFE_INTEGER, error),
			ioComplete: usage.ioComplete,
		}),
	}) as never;
}
