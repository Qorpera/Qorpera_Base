export const SITE_DOOR_ORIGIN = "https://app.qorpera.com";

export const COMPANY_MACHINE_SITE_OPEN = String.raw`
import { spawn } from "node:child_process";
import { readFile, readdir, readlink } from "node:fs/promises";
const [boot, given] = process.argv.slice(1);
const o = { proc: "/proc", passwd: "/etc/passwd", desktop: "/usr/local/bin/desktop",
	chromium: "/usr/lib/qorpera-chromium/chrome", profile: "/home/desktop/.config/qorpera-chromium", loopbackDoor: false,
	ms: 12000, ...(given ? JSON.parse(given) : {}) };
const quit = (code) => process.exit(code);
const until = Date.now() + o.ms;
const left = () => Math.max(1, until - Date.now());
try {
	if ((await readFile(o.proc + "/sys/kernel/random/boot_id", "utf8")).trim() !== boot) quit(97);
} catch {
	quit(97);
}
try {
	await readFile(o.desktop);
} catch {
	quit(98);
}
let text = "";
for await (const chunk of process.stdin) {
	text += chunk;
	if (text.length > 4096) quit(1);
}
const asked = JSON.parse(text);
const door = o.loopbackDoor ? /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/$/ : /^https:\/\/[a-z0-9][a-z0-9.-]{0,252}\/$/;
if (typeof asked.url !== "string" || !door.test(asked.url) || typeof asked.door !== "string" || !door.test(asked.door)
	|| typeof asked.pass !== "string"
	|| !/^[A-Za-z0-9_-]{43}$/.test(asked.pass) || typeof asked.origin !== "string"
	|| !/^https:\/\/[a-z0-9.-]{1,200}$/.test(asked.origin)) quit(1);
const site = new URL(asked.url);
const passDoor = new URL(asked.door);
let answer;
try {
	answer = await fetch(new URL("/__qorpera/member", passDoor), { method: "POST", redirect: "manual",
		headers: { origin: asked.origin, "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ pass: asked.pass, path: "/" }).toString(), signal: AbortSignal.timeout(Math.min(6000, left())) });
} catch {
	quit(93);
}
await answer.body?.cancel().catch(() => undefined);
const cookie = answer.status === 303 ? answer.headers.getSetCookie().map((line) => {
	const [pair, ...rest] = line.split(";");
	const at = pair.indexOf("=");
	const age = rest.map((part) => part.trim()).find((part) => /^max-age=[0-9]{1,9}$/i.test(part));
	return { name: pair.slice(0, at).trim(), value: pair.slice(at + 1).trim(), age: age ? Number(age.slice(8)) : 43200 };
}).find((one) => one.name === "__Host-qorpera_site" && /^[A-Za-z0-9._~+/=-]{1,4096}$/.test(one.value)) : undefined;
if (!cookie) quit(94);
async function browserPort() {
	const uid = (await readFile(o.passwd, "utf8")).split("\n").find((line) => line.startsWith("desktop:"))?.split(":")[2];
	if (!uid) return null;
	const found = [];
	for (const pid of (await readdir(o.proc)).filter((name) => /^[1-9][0-9]*$/.test(name))) {
		try {
			if ((await readlink(o.proc + "/" + pid + "/exe")) !== o.chromium) continue;
			if (/^Uid:\s+([0-9]+)/m.exec(await readFile(o.proc + "/" + pid + "/status", "utf8"))?.[1] !== uid) continue;
			const words = (await readFile(o.proc + "/" + pid + "/cmdline", "utf8")).split("\0").filter(Boolean);
			const argv = words.length === 1 ? words[0].split(" ") : words;
			if (!argv.includes("--user-data-dir=" + o.profile) || argv.some((word) => word.startsWith("--type="))) continue;
			const stat = await readFile(o.proc + "/" + pid + "/stat", "utf8");
			const started = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
			const sockets = new Set();
			for (const fd of await readdir(o.proc + "/" + pid + "/fd")) {
				const inode = /^socket:\[([0-9]+)\]$/.exec(await readlink(o.proc + "/" + pid + "/fd/" + fd).catch(() => ""))?.[1];
				if (inode) sockets.add(inode);
			}
			found.push({ started: BigInt(started), sockets });
		} catch {}
	}
	found.sort((a, b) => (a.started < b.started ? -1 : a.started > b.started ? 1 : 0));
	if (found.length === 0) return null;
	for (const line of (await readFile(o.proc + "/net/tcp", "utf8")).split("\n").slice(1)) {
		const fields = line.trim().split(/\s+/);
		const local = /^0100007F:([0-9A-F]{4})$/.exec(fields[1] ?? "");
		if (local && fields[3] === "0A" && found[0].sockets.has(fields[9])) return Number.parseInt(local[1], 16);
	}
	return null;
}
let port = await browserPort();
if (port === null) {
	const opened = await new Promise((done) => {
		const child = spawn(o.desktop, ["open", site.href], { stdio: "ignore" });
		child.on("error", () => done(1));
		child.on("exit", (code) => done(code ?? 1));
	});
	if (opened !== 0) quit(95);
	while (port === null && Date.now() < until) {
		await new Promise((done) => setTimeout(done, 200));
		port = await browserPort();
	}
	if (port === null) quit(96);
}
let address;
try {
	const version = await fetch("http://127.0.0.1:" + port + "/json/version", { redirect: "error",
		signal: AbortSignal.timeout(Math.min(3000, left())) });
	address = (await version.json()).webSocketDebuggerUrl;
} catch {
	quit(96);
}
if (typeof address !== "string" || !new RegExp("^ws://127\\.0\\.0\\.1:" + port + "/devtools/browser/[0-9a-f-]{36}$").test(address))
	quit(96);
const socket = new WebSocket(address);
const waiting = new Map();
let next = 0;
setTimeout(() => quit(96), left()).unref();
await new Promise((done, failed) => {
	socket.addEventListener("open", done, { once: true });
	socket.addEventListener("error", failed, { once: true });
}).catch(() => quit(96));
socket.addEventListener("message", (event) => {
	const message = JSON.parse(String(event.data));
	const call = waiting.get(message.id);
	if (!call) return;
	waiting.delete(message.id);
	if (message.error || !message.result) call.failed(new Error("DEVTOOLS"));
	else call.done(message.result);
});
socket.addEventListener("close", () => quit(96));
const call = (method, params, sessionId) => new Promise((done, failed) => {
	next += 1;
	waiting.set(next, { done, failed });
	socket.send(JSON.stringify({ id: next, method, params, ...(sessionId ? { sessionId } : {}) }));
});
try {
	await call("Storage.setCookies", { cookies: [{ name: cookie.name, value: cookie.value, url: passDoor.origin + "/", path: "/",
		secure: true, httpOnly: true, sameSite: "None", expires: Math.floor(Date.now() / 1000) + cookie.age }] });
	const pages = (await call("Target.getTargets", {})).targetInfos.filter((target) => {
		try {
			return target.type === "page" && new URL(target.url).host === site.host;
		} catch {
			return false;
		}
	});
	let targetId = pages[0]?.targetId;
	if (targetId) {
		const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
		await call("Page.navigate", { url: site.href }, sessionId);
	} else targetId = (await call("Target.createTarget", { url: site.href })).targetId;
	await call("Target.activateTarget", { targetId });
} catch {
	quit(96);
}
quit(0);
`;

const SITE_OPEN_UNIT_SECONDS = 14;
const SITE_OPEN_DESCRIPTION = "qorpera member site open";

export function companyMachineSiteOpenCommand(
	bootId: string,
	options: { seconds?: number; path?: string; slice?: string; node?: string; given?: string } = {},
): string[] {
	return [
		"/usr/bin/systemd-run",
		"--quiet",
		"--wait",
		"--pipe",
		"--collect",
		"--expand-environment=no",
		`--slice=${options.slice ?? "qorpera-machine.slice"}`,
		"-p",
		`RuntimeMaxSec=${options.seconds ?? SITE_OPEN_UNIT_SECONDS}`,
		"-p",
		"KillMode=control-group",
		"-p",
		"KillSignal=SIGKILL",
		`--description=${SITE_OPEN_DESCRIPTION}`,
		`--setenv=PATH=${options.path ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"}`,
		"--setenv=HOME=/root",
		"--setenv=LANG=C.UTF-8",
		"--setenv=USER=root",
		"--",
		...companyMachineSiteOpenScriptCommand(bootId, options),
	];
}

export function companyMachineSiteOpenScriptCommand(
	bootId: string,
	options: { node?: string; given?: string } = {},
): string[] {
	return [
		options.node ?? "/usr/bin/node",
		"--input-type=module",
		"-e",
		COMPANY_MACHINE_SITE_OPEN,
		bootId,
		...(options.given === undefined ? [] : [options.given]),
	];
}

export type CompanyMachineSiteOpenOutcome = { readonly outcome: "opened" } | { readonly refused: string };

const SITE_OPEN_EXITS: Readonly<Record<number, CompanyMachineSiteOpenOutcome>> = Object.freeze({
	0: { outcome: "opened" },
	93: { refused: "SITE_UNREACHABLE" },
	97: { refused: "MACHINE_BOOT_CHANGED" },
	98: { refused: "MACHINE_IMAGE_WITHOUT_SCREEN" },
});

export function siteOpenOutcome(exitCode: number): CompanyMachineSiteOpenOutcome {
	return SITE_OPEN_EXITS[exitCode] ?? { refused: "DESKTOP_DID_NOT_OPEN" };
}

export interface CompanyMachineSiteDoor {
	readonly url: string;
	readonly door: string;
	readonly pass: string;
}

const SITE_URL = /^https:\/\/[a-z0-9][a-z0-9.-]{0,252}\/$/;
const SITE_PASS = /^[A-Za-z0-9_-]{43}$/;
const SITE_CHECK_REFUSALS = new Set([
	"MACHINE_NOT_RUNNING",
	"MACHINE_BOOT_CHANGED",
	"DESKTOP_MEMBER_IN_CONTROL",
	"SESSION_COMPUTER_GONE",
	"SITE_UNAVAILABLE",
]);

export function siteOpenCheck(value: unknown): CompanyMachineSiteDoor | { readonly refused: string } {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("COMPANY_MACHINE_SITE_CHECK_INVALID");
	const answer = value as Record<string, unknown>;
	const keys = Object.keys(answer).sort().join();
	if (answer.schema !== "qorpera.member-session-computer-open-check/v1")
		throw new Error("COMPANY_MACHINE_SITE_CHECK_INVALID");
	if (
		answer.state === "ok" &&
		keys === "door,pass,schema,state,url" &&
		typeof answer.url === "string" &&
		SITE_URL.test(answer.url) &&
		typeof answer.door === "string" &&
		SITE_URL.test(answer.door) &&
		typeof answer.pass === "string" &&
		SITE_PASS.test(answer.pass)
	)
		return { url: answer.url, door: answer.door, pass: answer.pass };
	if (
		answer.state === "refused" &&
		keys === "reason,schema,state" &&
		typeof answer.reason === "string" &&
		SITE_CHECK_REFUSALS.has(answer.reason)
	)
		return { refused: answer.reason };
	throw new Error("COMPANY_MACHINE_SITE_CHECK_INVALID");
}

export function siteOpenInput(door: CompanyMachineSiteDoor, origin: string): Buffer {
	return Buffer.from(JSON.stringify({ url: door.url, door: door.door, pass: door.pass, origin }), "utf8");
}
