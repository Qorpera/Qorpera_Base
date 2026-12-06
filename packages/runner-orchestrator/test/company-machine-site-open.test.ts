import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	companyMachineSiteOpenCommand,
	companyMachineSiteOpenScriptCommand,
	siteOpenCheck,
	siteOpenInput,
	siteOpenOutcome,
} from "../src/company-machine-site-open.ts";

const ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const PASS = "p".repeat(43);
const ORIGIN = "https://app.qorpera.com";
const CHROMIUM = "/usr/lib/qorpera-chromium/chrome";
const PROFILE = "/home/desktop/.config/qorpera-chromium";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(server: Server): Promise<number> {
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const sockets = new Set<Socket>();
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	cleanups.push(
		() =>
			new Promise<void>((done) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => done());
			}),
	);
	return (server.address() as AddressInfo).port;
}

function clientFrames(buffer: Buffer): { texts: string[]; rest: Buffer } {
	const texts: string[] = [];
	let offset = 0;
	while (buffer.length - offset >= 2) {
		let length = (buffer[offset + 1] as number) & 0x7f;
		let header = 2;
		if (length === 126) {
			if (buffer.length - offset < 4) break;
			length = buffer.readUInt16BE(offset + 2);
			header = 4;
		}
		if (buffer.length - offset < header + 4 + length) break;
		const mask = buffer.subarray(offset + header, offset + header + 4);
		const payload = Buffer.from(buffer.subarray(offset + header + 4, offset + header + 4 + length));
		for (let index = 0; index < payload.length; index++)
			payload[index] = (payload[index] as number) ^ (mask[index % 4] as number);
		if (((buffer[offset] as number) & 0x0f) === 0x1) texts.push(payload.toString("utf8"));
		offset += header + 4 + length;
	}
	return { texts, rest: buffer.subarray(offset) };
}

function serverFrame(text: string): Buffer {
	const payload = Buffer.from(text, "utf8");
	const header =
		payload.length < 126
			? Buffer.from([0x81, payload.length])
			: Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
	return Buffer.concat([header, payload]);
}

type Devtools = { port: number; calls: { method: string; params: Record<string, unknown>; sessionId?: string }[] };

async function devtools(pages: { targetId: string; url: string }[]): Promise<Devtools> {
	const id = randomUUID();
	const calls: Devtools["calls"] = [];
	const server = createServer((request, reply) => {
		if (request.url !== "/json/version") return reply.writeHead(404).end();
		reply.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/${id}` }));
	});
	server.on("upgrade", (request: IncomingMessage, socket: Socket) => {
		const accept = createHash("sha1")
			.update(`${request.headers["sec-websocket-key"]}${ACCEPT_GUID}`)
			.digest("base64");
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
		);
		let rest: Buffer = Buffer.alloc(0);
		socket.on("data", (chunk: Buffer) => {
			const read = clientFrames(Buffer.concat([rest, chunk]));
			rest = read.rest;
			for (const text of read.texts) {
				const message = JSON.parse(text) as {
					id: number;
					method: string;
					params: Record<string, unknown>;
					sessionId?: string;
				};
				calls.push({
					method: message.method,
					params: message.params,
					...(message.sessionId ? { sessionId: message.sessionId } : {}),
				});
				const result =
					message.method === "Target.getTargets"
						? { targetInfos: pages.map((page) => ({ ...page, type: "page" })) }
						: message.method === "Target.attachToTarget"
							? { sessionId: "session-1" }
							: message.method === "Target.createTarget"
								? { targetId: "created-1" }
								: {};
				socket.write(serverFrame(JSON.stringify({ id: message.id, result })));
			}
		});
	});
	const port = await listen(server);
	return { port, calls };
}

async function door(answer: { status: number; cookie?: string }) {
	const asked: { origin: string | undefined; body: string }[] = [];
	const server = createServer((request, reply) => {
		let body = "";
		request.on("data", (chunk) => {
			body += chunk;
		});
		request.on("end", () => {
			asked.push({ origin: request.headers.origin, body });
			reply.writeHead(answer.status, {
				location: "/",
				...(answer.cookie ? { "set-cookie": answer.cookie } : {}),
			});
			reply.end();
		});
	});
	const port = await listen(server);
	return { url: `http://127.0.0.1:${port}/`, asked };
}

async function machine(port: number | null) {
	const root = await mkdtemp(join(tmpdir(), "site-open-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const boot = randomUUID();
	const proc = join(root, "proc");
	await mkdir(join(proc, "sys/kernel/random"), { recursive: true });
	await writeFile(join(proc, "sys/kernel/random/boot_id"), `${boot}\n`);
	await mkdir(join(proc, "net"), { recursive: true });
	const browser = join(root, "browser", "4242");
	await mkdir(join(browser, "fd"), { recursive: true });
	await symlink(CHROMIUM, join(browser, "exe"));
	await writeFile(join(browser, "status"), "Name:\tchrome\nUid:\t1001\t1001\t1001\t1001\n");
	await writeFile(join(browser, "cmdline"), `${CHROMIUM}\0--user-data-dir=${PROFILE}\0--remote-debugging-port=0\0`);
	await writeFile(
		join(browser, "stat"),
		`4242 (chrome) S ${Array.from({ length: 30 }, (_, index) => index + 1).join(" ")}\n`,
	);
	await symlink("socket:[777001]", join(browser, "fd", "7"));
	const tcp = (listening: number) =>
		`  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:${listening
			.toString(16)
			.toUpperCase()
			.padStart(
				4,
				"0",
			)} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 777001 1 0 100 0 0 10 0\n`;
	await writeFile(join(proc, "net/tcp"), port === null ? tcp(1) : tcp(port));
	if (port !== null) await cp(browser, join(proc, "4242"), { recursive: true, verbatimSymlinks: true });
	const passwd = join(root, "passwd");
	await writeFile(passwd, "root:x:0:0::/root:/bin/sh\ndesktop:x:1001:1001::/home/desktop:/bin/sh\n");
	const desktop = join(root, "desktop");
	return { root, boot, proc, passwd, desktop, browser };
}

function run(
	m: Awaited<ReturnType<typeof machine>>,
	input: string,
	overrides: Record<string, unknown> = {},
	boot = m.boot,
): Promise<number> {
	const given = JSON.stringify({
		proc: m.proc,
		passwd: m.passwd,
		desktop: m.desktop,
		chromium: CHROMIUM,
		profile: PROFILE,
		loopbackDoor: true,
		ms: 8000,
		...overrides,
	});
	const [command, ...args] = companyMachineSiteOpenScriptCommand(boot, { node: process.execPath, given });
	return new Promise((done) => {
		const child = spawn(command as string, args, { stdio: ["pipe", "ignore", "ignore"] });
		child.on("exit", (code) => done(code ?? -1));
		child.stdin.end(input);
	});
}

describe("a session computer opens its site (20260930961000)", () => {
	it("runs as a transient unit whose command holds the constant script and the boot alone", () => {
		const command = companyMachineSiteOpenCommand("b0075a1e-0000-4000-8000-000000000001");
		expect(command.slice(0, 7)).toEqual([
			"/usr/bin/systemd-run",
			"--quiet",
			"--wait",
			"--pipe",
			"--collect",
			"--expand-environment=no",
			"--slice=qorpera-machine.slice",
		]);
		expect(command).toContain("RuntimeMaxSec=14");
		expect(command).toContain("--description=qorpera member site open");
		expect(command.slice(-5)).toEqual([
			"/usr/bin/node",
			"--input-type=module",
			"-e",
			expect.stringContaining("__Host-qorpera_site"),
			"b0075a1e-0000-4000-8000-000000000001",
		]);
		const input = siteOpenInput(
			{ url: "https://brooks-app--p0.qorpera.site/", door: "https://brooks-app--p0.qorpera.site/", pass: PASS },
			ORIGIN,
		);
		expect(JSON.parse(input.toString("utf8"))).toEqual({
			url: "https://brooks-app--p0.qorpera.site/",
			door: "https://brooks-app--p0.qorpera.site/",
			pass: PASS,
			origin: ORIGIN,
		});
		expect(JSON.stringify(command)).not.toContain(PASS);
	});

	it("reads SQL's check strictly and maps the script's exits to fixed outcomes", () => {
		const schema = "qorpera.member-session-computer-open-check/v1";
		const door = "https://brooks-app.qorpera.site/";
		expect(siteOpenCheck({ schema, state: "ok", url: "https://brooks.example.com/", door, pass: PASS })).toEqual({
			url: "https://brooks.example.com/",
			door,
			pass: PASS,
		});
		for (const reason of [
			"MACHINE_NOT_RUNNING",
			"MACHINE_BOOT_CHANGED",
			"DESKTOP_MEMBER_IN_CONTROL",
			"SESSION_COMPUTER_GONE",
			"SITE_UNAVAILABLE",
		])
			expect(siteOpenCheck({ schema, state: "refused", reason })).toEqual({ refused: reason });
		for (const bad of [
			null,
			[],
			{ schema, state: "ok", url: "http://brooks-app.qorpera.site/", door, pass: PASS },
			{ schema, state: "ok", url: "https://brooks-app.qorpera.site/x", door, pass: PASS },
			{ schema, state: "ok", url: door, door: "http://brooks-app.qorpera.site/", pass: PASS },
			{ schema, state: "ok", url: door, pass: PASS },
			{ schema, state: "ok", url: "https://brooks-app.qorpera.site/", door, pass: "short" },
			{ schema, state: "ok", url: "https://brooks-app.qorpera.site/", door, pass: PASS, more: 1 },
			{ schema, state: "refused", reason: "SOMETHING" },
			{ schema: "other", state: "ok", url: "https://brooks-app.qorpera.site/", pass: PASS },
		])
			expect(() => siteOpenCheck(bad), JSON.stringify(bad)).toThrow("COMPANY_MACHINE_SITE_CHECK_INVALID");
		expect(siteOpenOutcome(0)).toEqual({ outcome: "opened" });
		expect(siteOpenOutcome(93)).toEqual({ refused: "SITE_UNREACHABLE" });
		expect(siteOpenOutcome(97)).toEqual({ refused: "MACHINE_BOOT_CHANGED" });
		expect(siteOpenOutcome(98)).toEqual({ refused: "MACHINE_IMAGE_WITHOUT_SCREEN" });
		for (const code of [1, 94, 95, 96, 137])
			expect(siteOpenOutcome(code)).toEqual({ refused: "DESKTOP_DID_NOT_OPEN" });
	});

	it("redeems the pass at the site's door, sets its cookie in the desktop's browser and reloads the site's tab", async () => {
		const site = await door({
			status: 303,
			cookie: "__Host-qorpera_site=tok.en/1; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=None; Partitioned",
		});
		const tools = await devtools([
			{ targetId: "other", url: "https://elsewhere.example/" },
			{ targetId: "site-tab", url: `${site.url}not-live` },
		]);
		const m = await machine(tools.port);
		await writeFile(m.desktop, "#!/bin/sh\nexit 0\n");
		const code = await run(m, JSON.stringify({ url: site.url, door: site.url, pass: PASS, origin: ORIGIN }));
		expect(code).toBe(0);
		expect(site.asked).toEqual([{ origin: ORIGIN, body: `pass=${PASS}&path=%2F` }]);
		const cookie = tools.calls.find((call) => call.method === "Storage.setCookies")?.params.cookies as Record<
			string,
			unknown
		>[];
		expect(cookie).toHaveLength(1);
		expect(cookie[0]).toMatchObject({
			name: "__Host-qorpera_site",
			value: "tok.en/1",
			url: site.url,
			path: "/",
			secure: true,
			httpOnly: true,
		});
		expect(tools.calls.map((call) => call.method)).toEqual([
			"Storage.setCookies",
			"Target.getTargets",
			"Target.attachToTarget",
			"Page.navigate",
			"Target.activateTarget",
		]);
		expect(tools.calls[2]?.params).toEqual({ targetId: "site-tab", flatten: true });
		expect(tools.calls[3]).toEqual({ method: "Page.navigate", params: { url: site.url }, sessionId: "session-1" });
	});

	it("starts the browser with desktop open when none runs, and opens a new tab when no tab shows the site", async () => {
		const site = await door({ status: 303, cookie: "__Host-qorpera_site=abc; Path=/; HttpOnly; Secure" });
		const tools = await devtools([]);
		const m = await machine(null);
		await writeFile(join(m.proc, "net/tcp"), "header\n");
		const tcp = `header\n   0: 0100007F:${tools.port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 0:0 0:0 0 1001 0 777001\n`;
		await writeFile(
			m.desktop,
			`#!/bin/sh\necho "$*" > ${join(m.root, "asked")}\ncp -R ${m.browser} ${join(m.proc, "4242")}\nprintf '%s' '${tcp}' > ${join(m.proc, "net/tcp")}\n`,
		);
		await chmod(m.desktop, 0o755);
		expect(await run(m, JSON.stringify({ url: site.url, door: site.url, pass: PASS, origin: ORIGIN }))).toBe(0);
		expect(tools.calls.map((call) => call.method)).toEqual([
			"Storage.setCookies",
			"Target.getTargets",
			"Target.createTarget",
			"Target.activateTarget",
		]);
		expect(tools.calls[2]?.params).toEqual({ url: site.url });
	});

	it("redeems at the platform host and opens the site where it is served, its primary domain (review F6)", async () => {
		const site = await door({ status: 303, cookie: "__Host-qorpera_site=abc; Path=/; HttpOnly; Secure" });
		const served = "http://127.0.0.1:1/";
		const tools = await devtools([{ targetId: "primary-tab", url: `${served}old` }]);
		const m = await machine(tools.port);
		await writeFile(m.desktop, "#!/bin/sh\nexit 0\n");
		expect(await run(m, JSON.stringify({ url: served, door: site.url, pass: PASS, origin: ORIGIN }))).toBe(0);
		expect(site.asked).toHaveLength(1);
		const cookie = tools.calls.find((call) => call.method === "Storage.setCookies")?.params.cookies as Record<
			string,
			unknown
		>[];
		expect(cookie[0]).toMatchObject({ url: site.url });
		expect(tools.calls[2]?.params).toEqual({ targetId: "primary-tab", flatten: true });
		expect(tools.calls[3]?.params).toEqual({ url: served });
	});

	it("refuses another boot, a machine without a desktop, a door it cannot reach and a pass the door refuses", async () => {
		const tools = await devtools([]);
		const m = await machine(tools.port);
		const refused = await door({ status: 401 });
		const input = (url: string) => JSON.stringify({ url, door: url, pass: PASS, origin: ORIGIN });
		expect(await run(m, input(refused.url), {}, randomUUID())).toBe(97);
		expect(await run(m, input(refused.url))).toBe(98);
		await writeFile(m.desktop, "#!/bin/sh\nexit 0\n");
		expect(await run(m, input(refused.url))).toBe(94);
		const closed = createServer();
		const closedPort = await listen(closed);
		await new Promise<void>((done) => closed.close(() => done()));
		expect(await run(m, input(`http://127.0.0.1:${closedPort}/`))).toBe(93);
		expect(await run(m, input("https://brooks-app.qorpera.site/"))).toBe(1);
		expect(await run(m, JSON.stringify({ url: refused.url, door: refused.url, pass: "x", origin: ORIGIN }))).toBe(1);
		expect(await run(m, JSON.stringify({ url: refused.url, pass: PASS, origin: ORIGIN }))).toBe(1);
		expect(tools.calls).toEqual([]);
	});
});
