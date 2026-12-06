import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, readlink } from "node:fs/promises";
import { isUuid } from "@qorpera/contracts";
import { type CompanyAccountFill, CompanyComputerFillKey } from "./cloud-company-account-fill-box.ts";
import { companyAccountFillHost } from "./cloud-company-computer-account-fill.ts";
import {
	COMPANY_COMPUTER_SITE_SAMPLE,
	COMPANY_COMPUTER_SITE_STOP_CODES,
	type CompanyComputerSiteStopReason,
	companyComputerCheckFrame,
	companyComputerSiteStop,
} from "./cloud-company-computer-site-stops.ts";

export const MACHINE_ACCOUNT_FILL_TARGET_SCHEMA = "qorpera.machine-account-fill-target/v1";
export const MACHINE_ACCOUNT_FILL_READY_SCHEMA = "qorpera.machine-account-fill-ready/v1";
export const MACHINE_ACCOUNT_FILL_RESULT_SCHEMA = "qorpera.machine-account-fill-result/v1";
export const MACHINE_ACCOUNT_FILL_REFUSALS = [
	"DESKTOP_NOT_RUNNING",
	"BROWSER_NOT_OPEN",
	"BROWSER_UNVERIFIED",
	"NO_FOCUSED_PAGE",
	"FILL_WRONG_SITE",
	"FILL_IN_FRAME",
	"FILL_WRONG_BOX",
	"FILL_PAGE_CHANGED",
	"SITE_STOP_CAPTCHA",
	"SITE_STOP_HUMAN_CHECK",
	"SITE_STOP_UNUSUAL_ACTIVITY",
	"SITE_STOP_BLOCKED",
	"FILL_LOST",
	"FILL_BOX_REFUSED",
	"FILL_NO_BOX",
	"FILL_EXPIRED",
	"BROWSER_NOT_ANSWERING",
	"MACHINE_BOOT_CHANGED",
	"FILL_TARGET_INVALID",
] as const;
export type MachineAccountFillRefusal = (typeof MACHINE_ACCOUNT_FILL_REFUSALS)[number];
export type MachineAccountFillCode = "FILLED" | MachineAccountFillRefusal;

const BOX_TYPES: Readonly<Record<"login" | "password" | "code", readonly string[]>> = {
	login: ["text", "email", "tel"],
	password: ["password"],
	code: ["text", "tel", "number", "password"],
};
export const MACHINE_ACCOUNT_FILL_MS = 20_000;
const TARGET_MAX_BYTES = 8192;
const BOX_MAX_BYTES = 16384;
const PROC_SCAN_CONCURRENCY = 32;

export type MachineFillFocus =
	| { readonly kind: "none" }
	| { readonly kind: "frame" }
	| { readonly kind: "other" }
	| { readonly kind: "input"; readonly type: string; readonly usable: boolean };

export class MachineFillPageChanged extends Error {
	constructor() {
		super("FILL_PAGE_CHANGED");
	}
}

export type MachineFillLanded = "filled" | "moved" | "changed" | "lost";

export interface MachineFillPage {
	readonly id: string;
	bind(): Promise<void>;
	address(): Promise<string>;
	stop(): Promise<CompanyComputerSiteStopReason | undefined>;
	focus(): Promise<MachineFillFocus>;
	insert(value: string, hosts: readonly string[]): Promise<MachineFillLanded>;
}

export interface MachineFillBrowser {
	focusedPage(): Promise<MachineFillPage | "none" | "many">;
	close(): void;
}

export interface MachineAccountFillPorts {
	bootId(): Promise<string>;
	browser(
		signal: AbortSignal,
	): Promise<MachineFillBrowser | "DESKTOP_NOT_RUNNING" | "BROWSER_NOT_OPEN" | "BROWSER_UNVERIFIED">;
	key(): CompanyComputerFillKey;
	now(): number;
}

const TARGET_KEYS = [
	"accountId",
	"bootId",
	"companyId",
	"companyMachineId",
	"field",
	"hosts",
	"placementId",
	"receiptId",
	"schema",
].join();
const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

interface Target {
	readonly companyId: string;
	readonly companyMachineId: string;
	readonly placementId: string;
	readonly bootId: string;
	readonly receiptId: string;
	readonly accountId: string;
	readonly field: "login" | "password" | "code";
	readonly hosts: readonly string[];
}

export function parseMachineAccountFillTarget(value: unknown): Target | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const input = value as Record<string, unknown>;
	if (Object.keys(input).sort().join() !== TARGET_KEYS || input.schema !== MACHINE_ACCOUNT_FILL_TARGET_SCHEMA)
		return null;
	const ids = [
		input.companyId,
		input.companyMachineId,
		input.placementId,
		input.bootId,
		input.receiptId,
		input.accountId,
	];
	const hosts = input.hosts;
	if (
		!ids.every((id) => isUuid(id)) ||
		(input.field !== "login" && input.field !== "password" && input.field !== "code") ||
		!Array.isArray(hosts) ||
		hosts.length < 1 ||
		hosts.length > 5 ||
		!hosts.every((host) => typeof host === "string" && host.length <= 253 && HOST.test(host)) ||
		new Set(hosts).size !== hosts.length
	)
		return null;
	return {
		companyId: input.companyId as string,
		companyMachineId: input.companyMachineId as string,
		placementId: input.placementId as string,
		bootId: input.bootId as string,
		receiptId: input.receiptId as string,
		accountId: input.accountId as string,
		field: input.field,
		hosts: [...(hosts as string[])],
	};
}

async function pageRefusal(
	page: MachineFillPage,
	hosts: readonly string[],
	field: Target["field"],
): Promise<MachineAccountFillRefusal | undefined> {
	if (companyAccountFillHost(await page.address(), hosts) === null) return "FILL_WRONG_SITE";
	const stop = await page.stop();
	if (stop) return COMPANY_COMPUTER_SITE_STOP_CODES[stop] as MachineAccountFillRefusal;
	const focus = await page.focus();
	if (focus.kind === "frame") return "FILL_IN_FRAME";
	if (focus.kind !== "input" || !focus.usable || !BOX_TYPES[field].includes(focus.type)) return "FILL_WRONG_BOX";
	return undefined;
}

class LineReader {
	readonly #source: AsyncIterator<Buffer | string>;
	#held: Buffer = Buffer.alloc(0);
	#ended = false;
	constructor(stdin: AsyncIterable<Buffer | string>) {
		this.#source = stdin[Symbol.asyncIterator]();
	}
	async line(maxBytes: number): Promise<Buffer | null> {
		for (;;) {
			const end = this.#held.indexOf(10);
			if (end >= 0) {
				const line = Buffer.from(this.#held.subarray(0, end));
				const rest = Buffer.from(this.#held.subarray(end + 1));
				this.#held.fill(0);
				this.#held = rest;
				if (line.length <= maxBytes) return line;
				line.fill(0);
				return null;
			}
			if (this.#held.length > maxBytes || this.#ended) {
				this.#held.fill(0);
				this.#held = Buffer.alloc(0);
				return null;
			}
			const next = await this.#source.next();
			if (next.done) {
				this.#ended = true;
				continue;
			}
			const chunk = typeof next.value === "string" ? Buffer.from(next.value) : next.value;
			const joined = Buffer.concat([this.#held, chunk]);
			this.#held.fill(0);
			if (typeof next.value !== "string") chunk.fill(0);
			this.#held = joined;
		}
	}
	async drain(): Promise<void> {
		this.#held.fill(0);
		this.#held = Buffer.alloc(0);
		if (this.#ended) return;
		for (;;) {
			const next = await this.#source.next();
			if (next.done) break;
			if (typeof next.value !== "string") next.value.fill(0);
		}
		this.#ended = true;
	}
}

function json(line: Buffer | null): unknown {
	if (!line) return null;
	try {
		return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(line));
	} catch {
		return null;
	} finally {
		line.fill(0);
	}
}

const LANDED_CODES: Readonly<Record<MachineFillLanded, MachineAccountFillCode>> = {
	filled: "FILLED",
	moved: "FILL_WRONG_BOX",
	changed: "FILL_PAGE_CHANGED",
	lost: "FILL_LOST",
};

async function raceWithAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T | "expired"> {
	if (signal.aborted) return "expired";
	let onAbort: (() => void) | undefined;
	const abortPromise = new Promise<"expired">((resolve) => {
		onAbort = () => resolve("expired");
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		return await Promise.race([work, abortPromise]);
	} finally {
		if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
	}
}

export async function fillAccountOnMachine(options: {
	stdin: AsyncIterable<Buffer | string>;
	stdout: { write(text: string): unknown };
	ports: MachineAccountFillPorts;
	signal: AbortSignal;
}): Promise<MachineAccountFillCode> {
	const { ports, signal } = options;
	const lines = new LineReader(options.stdin);
	const say = (value: Record<string, string>) => options.stdout.write(`${JSON.stringify(value)}\n`);
	let answered: MachineAccountFillCode | undefined;
	const result = (code: MachineAccountFillCode): MachineAccountFillCode => {
		if (answered) return answered;
		answered = code;
		say({ schema: MACHINE_ACCOUNT_FILL_RESULT_SCHEMA, code });
		return code;
	};
	let browser: MachineFillBrowser | undefined;
	let typed = false;
	const run = async (): Promise<MachineAccountFillCode> => {
		const target = parseMachineAccountFillTarget(json(await lines.line(TARGET_MAX_BYTES)));
		if (!target) return result("FILL_TARGET_INVALID");
		const boot = (await ports.bootId()).trim();
		if (boot !== target.bootId) return result("MACHINE_BOOT_CHANGED");
		const opened = await ports.browser(signal);
		if (typeof opened === "string") return result(opened);
		browser = opened;
		if (signal.aborted) return result("FILL_EXPIRED");
		const page = await browser.focusedPage();
		if (page === "none" || page === "many") return result("NO_FOCUSED_PAGE");
		await page.bind();
		const early = await pageRefusal(page, target.hosts, target.field);
		if (early) return result(early);
		if (signal.aborted) return result("FILL_EXPIRED");
		const key = ports.key();
		say({ schema: MACHINE_ACCOUNT_FILL_READY_SCHEMA, publicKey: key.publicKey });
		const box = json(await lines.line(BOX_MAX_BYTES));
		if (!box) return result("FILL_NO_BOX");
		let fill: CompanyAccountFill;
		try {
			fill = key.open(
				box,
				{
					companyId: target.companyId,
					companyMachineId: target.companyMachineId,
					placementId: target.placementId,
					bootId: boot,
					receiptId: target.receiptId,
					accountId: target.accountId,
					field: target.field,
				},
				ports.now(),
			);
		} catch {
			return result("FILL_BOX_REFUSED");
		}
		const now = await browser.focusedPage();
		if (now === "none" || now === "many" || now.id !== page.id) return result("NO_FOCUSED_PAGE");
		await now.bind();
		const late = await pageRefusal(now, fill.hosts, target.field);
		if (late) return result(late);
		if (signal.aborted) return result("FILL_EXPIRED");
		typed = true;
		const landed = await now.insert(fill.value, fill.hosts);
		return result(LANDED_CODES[landed]);
	};
	try {
		const running = run().catch((error: unknown) =>
			result(
				typed
					? "FILL_LOST"
					: error instanceof MachineFillPageChanged
						? "FILL_PAGE_CHANGED"
						: "BROWSER_NOT_ANSWERING",
			),
		);
		const outcome = await raceWithAbort(running, signal);
		if (outcome === "expired") return result(typed ? "FILL_LOST" : "FILL_EXPIRED");
		await raceWithAbort(
			lines.drain().catch(() => undefined),
			signal,
		);
		return outcome;
	} finally {
		browser?.close();
	}
}

const DISPLAY_SOCKET = "/tmp/.X11-unix/X1";
export const MACHINE_CHROMIUM = "/usr/lib/qorpera-chromium/chrome";
export const MACHINE_CHROMIUM_PROFILE = "/home/desktop/.config/qorpera-chromium";
const CALL_MS = 3000;

async function desktopUid(root: string): Promise<number | null> {
	try {
		const line = (await readFile(`${root}/etc/passwd`, "utf8"))
			.split("\n")
			.find((entry) => entry.startsWith("desktop:"));
		const uid = line?.split(":")[2];
		return uid && /^[0-9]+$/.test(uid) ? Number(uid) : null;
	} catch {
		return null;
	}
}

async function mapBounded<T>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T) => Promise<void>,
): Promise<void> {
	let cursor = 0;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (cursor < items.length) {
			const item = items[cursor]!;
			cursor += 1;
			await worker(item);
		}
	});
	await Promise.all(workers);
}

export async function machineChromiumPort(
	options: { proc?: string; root?: string; chromium?: string; profile?: string } = {},
): Promise<{ port: number } | "absent" | "other"> {
	const proc = options.proc ?? "/proc";
	const chromium = options.chromium ?? MACHINE_CHROMIUM;
	const profile = `--user-data-dir=${options.profile ?? MACHINE_CHROMIUM_PROFILE}`;
	const uid = await desktopUid(options.root ?? "");
	if (uid === null) return "absent";
	const pids = (await readdir(proc)).filter((name) => /^[1-9][0-9]*$/.test(name));
	const browsers: { pid: string; started: bigint }[] = [];
	await mapBounded(pids, PROC_SCAN_CONCURRENCY, async (pid) => {
		try {
			if ((await readlink(`${proc}/${pid}/exe`)) !== chromium) return;
			if (Number(/^Uid:\s+([0-9]+)/m.exec(await readFile(`${proc}/${pid}/status`, "utf8"))?.[1]) !== uid) return;
			const words = (await readFile(`${proc}/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean);
			const argv = words.length === 1 ? (words[0] as string).split(" ") : words;
			if (!argv.includes(profile) || argv.some((argument) => argument.startsWith("--type="))) return;
			const stat = await readFile(`${proc}/${pid}/stat`, "utf8");
			const started = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
			if (!started || !/^[0-9]+$/.test(started)) return;
			browsers.push({ pid, started: BigInt(started) });
		} catch {
			return;
		}
	});
	if (browsers.length === 0) return "absent";
	browsers.sort((a, b) => (a.started < b.started ? -1 : a.started > b.started ? 1 : 0));
	const oldestBrowser = browsers[0]!;
	const [tcpResult, fdNames] = await Promise.all([
		readFile(`${proc}/net/tcp`, "utf8").catch(() => null),
		readdir(`${proc}/${oldestBrowser.pid}/fd`).catch(() => null),
	]);
	if (tcpResult === null || fdNames === null) return "other";
	const sockets = new Set<string>();
	await mapBounded(fdNames, PROC_SCAN_CONCURRENCY, async (fd) => {
		const link = await readlink(`${proc}/${oldestBrowser.pid}/fd/${fd}`).catch(() => "");
		const inode = /^socket:\[([0-9]+)\]$/.exec(link)?.[1];
		if (inode) sockets.add(inode);
	});
	for (const line of tcpResult.split("\n").slice(1)) {
		const fields = line.trim().split(/\s+/);
		const local = /^0100007F:([0-9A-F]{4})$/.exec(fields[1] ?? "");
		if (local?.[1] && fields[3] === "0A" && fields[9] && sockets.has(fields[9]))
			return { port: Number.parseInt(local[1], 16) };
	}
	return "other";
}

async function browserAddress(port: number, signal: AbortSignal): Promise<string | null> {
	try {
		const answer = await fetch(`http://127.0.0.1:${port}/json/version`, {
			redirect: "error",
			signal: AbortSignal.any([signal, AbortSignal.timeout(CALL_MS)]),
		});
		if (answer.status !== 200) return null;
		const text = await answer.text();
		if (text.length > 8192) return null;
		const address = (JSON.parse(text) as { webSocketDebuggerUrl?: unknown }).webSocketDebuggerUrl;
		return typeof address === "string" &&
			new RegExp(`^ws://127\\.0\\.0\\.1:${port}/devtools/browser/[0-9a-f-]{36}$`).test(address)
			? address
			: null;
	} catch {
		return null;
	}
}

type DevToolsMessage = {
	id?: number;
	result?: unknown;
	error?: { message?: string };
	method?: string;
	params?: unknown;
	sessionId?: string;
};
type DevToolsListener = (method: string, params: Record<string, unknown>) => void;

class DevTools {
	readonly #socket: WebSocket;
	readonly #pending = new Map<number, { resolve(value: Record<string, unknown>): void; reject(error: Error): void }>();
	readonly #listeners = new Map<string, DevToolsListener>();
	#next = 1;
	constructor(socket: WebSocket) {
		this.#socket = socket;
		socket.addEventListener("message", (event) => {
			if (typeof event.data !== "string") return;
			let message: DevToolsMessage;
			try {
				message = JSON.parse(event.data) as DevToolsMessage;
			} catch {
				return;
			}
			if (message.id === undefined) {
				if (typeof message.method !== "string") return;
				const params =
					message.params && typeof message.params === "object" ? (message.params as Record<string, unknown>) : {};
				const session =
					message.sessionId ??
					(message.method === "Target.detachedFromTarget" && typeof params.sessionId === "string"
						? params.sessionId
						: undefined);
				if (session !== undefined) this.#listeners.get(session)?.(message.method, params);
				return;
			}
			const waiting = this.#pending.get(message.id);
			if (!waiting) return;
			this.#pending.delete(message.id);
			if (message.error || !message.result || typeof message.result !== "object")
				waiting.reject(new Error("DEVTOOLS_CALL_FAILED"));
			else waiting.resolve(message.result as Record<string, unknown>);
		});
		const fail = () => {
			for (const waiting of this.#pending.values()) waiting.reject(new Error("DEVTOOLS_CLOSED"));
			this.#pending.clear();
			for (const listener of this.#listeners.values()) listener("Inspector.detached", {});
		};
		socket.addEventListener("close", fail);
		socket.addEventListener("error", fail);
	}
	static connect(url: string, signal: AbortSignal): Promise<DevTools> {
		return new Promise((resolve, reject) => {
			if (signal.aborted) {
				reject(new Error("DEVTOOLS_UNREACHABLE"));
				return;
			}
			const socket = new WebSocket(url);
			let settled = false;
			const cleanup = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", onFail);
				socket.removeEventListener("open", onOpen);
				socket.removeEventListener("error", onFail);
			};
			const onFail = () => {
				if (settled) return;
				settled = true;
				cleanup();
				socket.close();
				reject(new Error("DEVTOOLS_UNREACHABLE"));
			};
			const onOpen = () => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(new DevTools(socket));
			};
			const timer = setTimeout(onFail, CALL_MS);
			signal.addEventListener("abort", onFail, { once: true });
			socket.addEventListener("open", onOpen, { once: true });
			socket.addEventListener("error", onFail, { once: true });
		});
	}
	listen(sessionId: string, listener: DevToolsListener): void {
		this.#listeners.set(sessionId, listener);
	}
	call(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
		const id = this.#next++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error("DEVTOOLS_CALL_TIMEOUT"));
			}, CALL_MS);
			this.#pending.set(id, {
				resolve: (value) => {
					clearTimeout(timer);
					resolve(value);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});
			try {
				this.#socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
			} catch {
				this.#pending.delete(id);
				clearTimeout(timer);
				reject(new Error("DEVTOOLS_CLOSED"));
			}
		});
	}
	close(): void {
		this.#socket.close();
	}
}

const DEEP_ACTIVE = `(() => {
	let element = document.activeElement;
	while (element && element.shadowRoot && element.shadowRoot.activeElement) element = element.shadowRoot.activeElement;
	return element ?? document.body ?? document.documentElement;
})()`;
const DESCRIBE = `function () {
	const tag = this.tagName;
	if (tag === "IFRAME" || tag === "FRAME" || tag === "OBJECT" || tag === "EMBED") return { kind: "frame" };
	if (tag === "BODY" || tag === "HTML") return { kind: "none" };
	if (tag !== "INPUT") return { kind: "other" };
	return { kind: "input", type: this.type, usable: !this.disabled && !this.readOnly && this.isConnected };
}`;
const VISIBLE = `function () {
	if (!this.isConnected) return false;
	if (typeof this.checkVisibility === "function" && !this.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
		return false;
	const box = this.getBoundingClientRect();
	return box.width > 0 && box.height > 0;
}`;
const FRAMES = `(() => {
	const found = [];
	const visible = ${VISIBLE};
	const walk = (root, depth) => {
		for (const element of root.querySelectorAll("iframe, frame")) found.push({ url: element.src || "", visible: visible.call(element) });
		if (depth < 4) for (const host of root.querySelectorAll("*")) if (host.shadowRoot) walk(host.shadowRoot, depth + 1);
	};
	walk(document, 0);
	return found.slice(0, 64);
})()`;
const SHOWN = `(() => {
	const text = (document.body && document.body.innerText) || "";
	return { title: document.title, text: text.slice(0, ${COMPANY_COMPUTER_SITE_SAMPLE}), length: text.length };
})()`;
const SET = `function (value, hosts, stamp) {
	if (globalThis.qorperaAccountFillDocument !== stamp || this.ownerDocument !== document) return "changed";
	const address = new URL(location.href);
	if (address.protocol !== "https:" || address.username || address.password || address.port || !hosts.includes(address.hostname))
		return "changed";
	let active = document.activeElement;
	while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
	if (!this.isConnected || active !== this || !document.hasFocus()) return "moved";
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(this, value);
	this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
	this.dispatchEvent(new Event("change", { bubbles: true }));
	return "set";
}`;
const SETTLE_MS = 200;
const SCAN_BUDGET = 250_000;
const LANDED = `async function (value) {
	const settle = () => new Promise((resolve) => setTimeout(resolve, ${SETTLE_MS}));
	const scan = () => {
		const copies = [];
		const roots = [document];
		let visited = 0;
		while (roots.length > 0) {
			const root = roots.pop();
			const walker = (root.ownerDocument || root).createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
			for (let element = walker.nextNode(); element; element = walker.nextNode()) {
				if (++visited > ${SCAN_BUDGET}) return { complete: false, copies };
				if (element.shadowRoot) roots.push(element.shadowRoot);
				const tag = element.tagName;
				if ((tag === "INPUT" || tag === "TEXTAREA") && element !== this && typeof element.value === "string" && element.value.includes(value))
					copies.push(element);
				if (tag === "IFRAME" || tag === "FRAME" || tag === "OBJECT") {
					let inner = null;
					try {
						inner = element.contentDocument;
					} catch {
						return { complete: false, copies };
					}
					if (inner) roots.push(inner);
					else if (element.contentWindow) {
						try {
							void element.contentWindow.location.href;
							return { complete: false, copies };
						} catch {
							void 0;
						}
					}
				}
			}
		}
		return { complete: true, copies };
	};
	const kept = () => {
		let active = document.activeElement;
		while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
		return this.isConnected && active === this && this.value === value;
	};
	await settle();
	let look = scan();
	if (kept() && look.complete && look.copies.length === 0) {
		await settle();
		look = scan();
		if (kept() && look.complete && look.copies.length === 0) return "filled";
	}
	const empty = (field) => {
		const own = field.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
		Object.getOwnPropertyDescriptor(own, "value").set.call(field, "");
		field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
	};
	empty(this);
	for (const field of look.copies) empty(field);
	return "lost";
}`;
const WORLD = "qorpera-account-fill";
const NAVIGATIONS = new Set([
	"Page.frameRequestedNavigation",
	"Page.frameScheduledNavigation",
	"Page.frameStartedNavigating",
	"Page.frameStartedLoading",
	"Page.frameNavigated",
	"Page.navigatedWithinDocument",
	"Page.documentOpened",
	"Page.frameDetached",
]);
const ENDINGS = new Set(["Inspector.detached", "Inspector.targetCrashed", "Target.detachedFromTarget"]);

interface FrameTree {
	frame: { id: string; url: string; loaderId: string };
	childFrames?: FrameTree[];
}

class DevToolsPage implements MachineFillPage {
	readonly id: string;
	readonly #tools: DevTools;
	readonly #session: string;
	#world: number | undefined;
	#document: { frameId: string; loaderId: string; world: number; stamp: string } | undefined;
	#main: string | undefined;
	#changed = false;
	#focused: string | undefined;
	constructor(tools: DevTools, id: string, session: string) {
		this.#tools = tools;
		this.id = id;
		this.#session = session;
	}
	async #tree(): Promise<FrameTree> {
		return (await this.#tools.call("Page.getFrameTree", {}, this.#session)).frameTree as FrameTree;
	}
	async #isolatedWorld(frameId: string): Promise<number> {
		const made = await this.#tools.call(
			"Page.createIsolatedWorld",
			{ frameId, worldName: WORLD, grantUniveralAccess: false },
			this.#session,
		);
		if (typeof made.executionContextId !== "number") throw new Error("DEVTOOLS_CALL_FAILED");
		return made.executionContextId;
	}
	async bind(): Promise<void> {
		if (this.#document) {
			await this.#unchanged();
			return;
		}
		// WHY: Listen to Page domain events rather than Runtime domain so sites cannot detect DevTools instrumentation.
		this.#main = (await this.#tree()).frame.id;
		this.#tools.listen(this.#session, (method, params) => {
			const frame =
				typeof params.frameId === "string" ? params.frameId : (params.frame as { id?: unknown } | undefined)?.id;
			if (ENDINGS.has(method) || (NAVIGATIONS.has(method) && frame === this.#main)) this.#changed = true;
		});
		await this.#tools.call("Page.enable", {}, this.#session);
		const before = (await this.#tree()).frame;
		const world = await this.#isolatedWorld(before.id);
		const stamp = randomUUID();
		const stamped = await this.#tools.call(
			"Runtime.evaluate",
			{ expression: `globalThis.qorperaAccountFillDocument = "${stamp}"`, contextId: world, returnByValue: true },
			this.#session,
		);
		const after = (await this.#tree()).frame;
		if (
			stamped.exceptionDetails ||
			this.#changed ||
			before.id !== this.#main ||
			after.id !== before.id ||
			after.loaderId !== before.loaderId
		)
			throw new MachineFillPageChanged();
		this.#document = { frameId: before.id, loaderId: before.loaderId, world, stamp };
	}
	async #unchanged(): Promise<FrameTree> {
		const bound = this.#document;
		if (!bound) throw new Error("FILL_PAGE_NOT_BOUND");
		if (this.#changed) throw new MachineFillPageChanged();
		const tree = await this.#tree();
		if (this.#changed || tree.frame.id !== bound.frameId || tree.frame.loaderId !== bound.loaderId)
			throw new MachineFillPageChanged();
		return tree;
	}
	async #within<T>(work: (world: number) => Promise<T>): Promise<T> {
		const bound = this.#document;
		if (!bound) throw new Error("FILL_PAGE_NOT_BOUND");
		if (this.#changed) throw new MachineFillPageChanged();
		let answer: T;
		try {
			answer = await work(bound.world);
		} catch (error) {
			await this.#unchanged();
			throw error;
		}
		if (this.#changed) throw new MachineFillPageChanged();
		return answer;
	}
	async #evaluate(expression: string, byValue = true): Promise<{ value?: unknown; objectId?: string }> {
		const answer = await this.#within((world) =>
			this.#tools.call(
				"Runtime.evaluate",
				{ expression, contextId: world, returnByValue: byValue, awaitPromise: false },
				this.#session,
			),
		);
		if (answer.exceptionDetails) throw new Error("DEVTOOLS_CALL_FAILED");
		return (answer.result ?? {}) as { value?: unknown; objectId?: string };
	}
	async #on(objectId: string, declaration: string, args: unknown[] = [], awaitPromise = false): Promise<unknown> {
		const answer = await this.#within(() =>
			this.#tools.call(
				"Runtime.callFunctionOn",
				{
					objectId,
					functionDeclaration: declaration,
					arguments: args.map((value) => ({ value })),
					returnByValue: true,
					awaitPromise,
				},
				this.#session,
			),
		);
		if (answer.exceptionDetails) throw new Error("DEVTOOLS_CALL_FAILED");
		return (answer.result as { value?: unknown } | undefined)?.value;
	}
	async focused(): Promise<boolean> {
		const expression = "document.visibilityState === 'visible' && document.hasFocus()";
		if (this.#document) return (await this.#evaluate(expression)).value === true;
		const call = async () => {
			this.#world ??= await this.#isolatedWorld((await this.#tree()).frame.id);
			return this.#tools.call(
				"Runtime.evaluate",
				{ expression, contextId: this.#world, returnByValue: true, awaitPromise: false },
				this.#session,
			);
		};
		let answer: Record<string, unknown>;
		try {
			answer = await call();
		} catch {
			this.#world = undefined;
			answer = await call();
		}
		return (answer.result as { value?: unknown } | undefined)?.value === true;
	}
	async address(): Promise<string> {
		return (await this.#unchanged()).frame.url;
	}
	async stop(): Promise<CompanyComputerSiteStopReason | undefined> {
		const reason = await this.#stop();
		await this.#unchanged();
		return reason;
	}
	async #stop(): Promise<CompanyComputerSiteStopReason | undefined> {
		const children: FrameTree[] = [];
		const walk = (node: FrameTree) => {
			for (const child of node.childFrames ?? []) {
				children.push(child);
				walk(child);
			}
		};
		walk(await this.#unchanged());
		for (const child of children.slice(0, 64)) {
			if (!companyComputerCheckFrame({ url: child.frame.url })) continue;
			let visible: boolean | undefined;
			try {
				const owner = await this.#tools.call("DOM.getFrameOwner", { frameId: child.frame.id }, this.#session);
				const node = await this.#within((world) =>
					this.#tools.call(
						"DOM.resolveNode",
						{ backendNodeId: owner.backendNodeId, executionContextId: world },
						this.#session,
					),
				);
				const objectId = (node.object as { objectId?: string } | undefined)?.objectId;
				if (objectId) visible = (await this.#on(objectId, VISIBLE)) === true;
			} catch {
				visible = undefined;
			}
			const reason = companyComputerCheckFrame({
				url: child.frame.url,
				...(visible === undefined ? {} : { visible }),
			});
			if (reason) return reason;
		}
		const named = (await this.#evaluate(FRAMES)).value;
		if (Array.isArray(named))
			for (const frame of named as Array<{ url?: unknown; visible?: unknown }>) {
				if (typeof frame.url !== "string" || typeof frame.visible !== "boolean") continue;
				const reason = companyComputerCheckFrame({ url: frame.url, visible: frame.visible });
				if (reason) return reason;
			}
		const shown = (await this.#evaluate(SHOWN)).value as { title?: unknown; text?: unknown; length?: unknown };
		return typeof shown?.title === "string" && typeof shown.text === "string" && typeof shown.length === "number"
			? companyComputerSiteStop({ title: shown.title, text: shown.text, length: shown.length })
			: undefined;
	}
	async focus(): Promise<MachineFillFocus> {
		const element = await this.#evaluate(DEEP_ACTIVE, false);
		this.#focused = element.objectId;
		if (!element.objectId) return { kind: "none" };
		const described = (await this.#on(element.objectId, DESCRIBE)) as Record<string, unknown> | undefined;
		if (described?.kind === "input")
			return {
				kind: "input",
				type: typeof described.type === "string" ? described.type : "",
				usable: described.usable === true,
			};
		return { kind: described?.kind === "frame" ? "frame" : described?.kind === "other" ? "other" : "none" };
	}
	async insert(value: string, hosts: readonly string[]): Promise<MachineFillLanded> {
		const box = this.#focused;
		const bound = this.#document;
		if (!box || !bound) return "moved";
		try {
			if (companyAccountFillHost((await this.#unchanged()).frame.url, hosts) === null) return "changed";
		} catch (error) {
			if (error instanceof MachineFillPageChanged) return "changed";
			throw error;
		}
		if (this.#changed) return "changed";
		let set: unknown;
		try {
			const answer = await this.#tools.call(
				"Runtime.callFunctionOn",
				{
					objectId: box,
					functionDeclaration: SET,
					arguments: [{ value }, { value: [...hosts] }, { value: bound.stamp }],
					returnByValue: true,
				},
				this.#session,
			);
			set = answer.exceptionDetails ? "failed" : (answer.result as { value?: unknown } | undefined)?.value;
		} catch (error) {
			if (error instanceof Error && error.message === "DEVTOOLS_CALL_FAILED")
				return (await this.#unchanged().then(
					() => false,
					(failure: unknown) => failure instanceof MachineFillPageChanged,
				))
					? "changed"
					: "lost";
			return "lost";
		}
		if (set === "moved" || set === "changed") return set;
		if (set !== "set") return "lost";
		try {
			const landed = await this.#on(box, LANDED, [value], true);
			if (companyAccountFillHost((await this.#unchanged()).frame.url, hosts) === null) return "lost";
			return landed === "filled" ? "filled" : "lost";
		} catch {
			return "lost";
		}
	}
}

class DevToolsBrowser implements MachineFillBrowser {
	readonly #tools: DevTools;
	readonly #pages = new Map<string, DevToolsPage>();
	constructor(tools: DevTools) {
		this.#tools = tools;
	}
	async focusedPage(): Promise<MachineFillPage | "none" | "many"> {
		const targets = (await this.#tools.call("Target.getTargets")).targetInfos;
		if (!Array.isArray(targets)) return "none";
		const focused: DevToolsPage[] = [];
		for (const target of (targets as Array<{ targetId?: unknown; type?: unknown }>).slice(0, 64)) {
			if (target.type !== "page" || typeof target.targetId !== "string") continue;
			let page = this.#pages.get(target.targetId);
			try {
				if (!page) {
					const attached = await this.#tools.call("Target.attachToTarget", {
						targetId: target.targetId,
						flatten: true,
					});
					if (typeof attached.sessionId !== "string") continue;
					page = new DevToolsPage(this.#tools, target.targetId, attached.sessionId);
					this.#pages.set(target.targetId, page);
				}
				if (await page.focused()) focused.push(page);
			} catch (error) {
				if (error instanceof MachineFillPageChanged) throw error;
			}
		}
		if (focused.length > 1) return "many";
		return focused[0] ?? "none";
	}
	close(): void {
		this.#tools.close();
	}
}

export function machineChromium(
	options: { socket?: string; profile?: string; proc?: string; root?: string; chromium?: string } = {},
): MachineAccountFillPorts["browser"] {
	return async (signal) => {
		if (!existsSync(options.socket ?? DISPLAY_SOCKET)) return "DESKTOP_NOT_RUNNING";
		const port = await machineChromiumPort(options);
		if (port === "absent") return "BROWSER_NOT_OPEN";
		if (port === "other") return "BROWSER_UNVERIFIED";
		const address = await browserAddress(port.port, signal);
		if (!address) return "BROWSER_UNVERIFIED";
		try {
			return new DevToolsBrowser(await DevTools.connect(address, signal));
		} catch {
			return "BROWSER_NOT_OPEN";
		}
	};
}

export async function runMachineAccountFillCli(options: {
	argv: readonly string[];
	stdin: AsyncIterable<Buffer | string>;
	stdout: { write(text: string): unknown };
	ports?: MachineAccountFillPorts;
	deadlineMs?: number;
}): Promise<number> {
	if (options.argv.length > 0) {
		options.stdout.write(
			`${JSON.stringify({ schema: MACHINE_ACCOUNT_FILL_RESULT_SCHEMA, code: "FILL_TARGET_INVALID" })}\n`,
		);
		return 0;
	}
	const ports = options.ports ?? {
		bootId: () => readFile("/proc/sys/kernel/random/boot_id", "utf8"),
		browser: machineChromium(),
		key: () => new CompanyComputerFillKey(),
		now: Date.now,
	};
	const deadline = AbortSignal.timeout(options.deadlineMs ?? MACHINE_ACCOUNT_FILL_MS);
	await fillAccountOnMachine({ stdin: options.stdin, stdout: options.stdout, ports, signal: deadline });
	return 0;
}
