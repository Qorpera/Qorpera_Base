import { spawn } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, writeSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer, type ServerResponse } from "node:http";
import { createConnection, createServer, type Socket } from "node:net";
import { isAbsolute, resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

/**
 * Keeps the native program's stdout and stderr blocking. Node creates process.stdout and process.stderr when they are
 * first read, and its own code reads them: Readable.pipe compares its destination with both, and a net.Socket's destroy
 * compares itself with stderr. Creating one sets O_NONBLOCK on the socket behind it, and the program inherits that very
 * open file. Codex's stdout writer takes any failed write as the end of the connection, so one message over the socket's
 * buffer (a PNG in a tool result, a large file's arguments) would leave the run silent for good, its lease renewing
 * (7 Nov 2026). So here they are plain writers of the same descriptors, and the real streams are never made.
 */
function keepInheritedStdioBlocking(): void {
	for (const [name, fd] of [
		["stdout", 1],
		["stderr", 2],
	] as const) {
		const stream = new Writable({
			write(chunk: Buffer, _encoding, done) {
				try {
					for (let written = 0; written < chunk.length; ) written += writeSync(fd, chunk, written);
					done();
				} catch (error) {
					done(error as Error);
				}
			},
		});
		// Only the entry's own lines come this way, never the program's: losing one is not worth an uncaught exception.
		stream.on("error", () => undefined);
		Object.defineProperty(process, name, { configurable: true, enumerable: true, value: stream });
	}
}

const MCP_SOCKET = "/run/qorpera-home/mcp.sock";
const MCP_BODY_BYTES = 4 * 1024 * 1024;
const MCP_KEEPALIVE_MS = 10_000;
const SEAL_MS = 10_000;

export async function serveNativeMcp(configPath: string, socketPath = MCP_SOCKET): Promise<HttpServer> {
	const config = JSON.parse(readFileSync(configPath, "utf8")) as {
		mcpServers: Record<string, { url: string; headers: { Authorization: string } }>;
	};
	const [given] = Object.values(config.mcpServers);
	if (!given?.url || !given.headers?.Authorization) throw new Error("Invalid native MCP configuration");
	const url = new URL(given.url);
	const waiting = new Map<string, ServerResponse>();
	const socket = createConnection(socketPath);
	let pending = "";
	const drop = (): void => {
		for (const reply of waiting.values()) reply.destroy();
		waiting.clear();
	};
	socket.setEncoding("utf8");
	socket.on("error", drop);
	socket.on("close", drop);
	socket.on("data", (chunk: string) => {
		const lines = (pending + chunk).split("\n");
		pending = lines.pop() ?? "";
		for (const line of lines) {
			const id = JSON.stringify((JSON.parse(line) as { id?: unknown }).id);
			const reply = waiting.get(id);
			waiting.delete(id);
			reply?.end(`event: message\ndata: ${line}\n\n`);
		}
	});
	const server = createHttpServer((request, reply) => {
		const refuse = (status: number): void => {
			reply.writeHead(status).end();
		};
		if (request.headers.authorization !== given.headers.Authorization) return refuse(403);
		if (request.method !== "POST" || request.url !== url.pathname) return refuse(405);
		const chunks: Buffer[] = [];
		let size = 0;
		request.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MCP_BODY_BYTES) request.destroy();
			else chunks.push(chunk);
		});
		request.on("end", () => {
			let message: { id?: unknown; method?: unknown };
			try {
				message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof message;
			} catch {
				return refuse(400);
			}
			if (socket.destroyed) return refuse(502);
			const id = JSON.stringify(message.id);
			if (id !== undefined && waiting.has(id)) return refuse(400);
			socket.write(`${JSON.stringify(message)}\n`);
			if (id === undefined || typeof message.method !== "string") return refuse(202);
			reply.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
			reply.write(": waiting\n\n");
			waiting.set(id, reply);
			const alive = setInterval(() => reply.write(": waiting\n\n"), MCP_KEEPALIVE_MS);
			reply.once("close", () => {
				clearInterval(alive);
				if (waiting.get(id) === reply) waiting.delete(id);
			});
		});
	});
	server.requestTimeout = 0;
	server.once("close", () => socket.destroy());
	await new Promise<void>((resolveListen, reject) => {
		server.once("error", reject);
		server.listen(Number(url.port), url.hostname, () => resolveListen());
	});
	return server;
}

// WHY: the program is stopped until the mount stage has made its own file impossible to start again, so nothing an
// organisation's settings name can start a second one here. A file on such a mount fails this check at once.
async function untilSealed(program: string): Promise<void> {
	for (const until = Date.now() + SEAL_MS; Date.now() < until; ) {
		try {
			accessSync(program, constants.X_OK);
		} catch {
			return;
		}
		await new Promise((resolveWait) => setTimeout(resolveWait, 2));
	}
	throw new Error("The program was not sealed");
}

/** Runs inside the empty network/PID namespace. The only outbound transport
 * is the mounted, host-filtered Unix relay; TLS remains native end-to-end. */
export async function runNativeIsolationChild(args: string[]): Promise<void> {
	keepInheritedStdioBlocking();
	const [relayPath, command, ...commandArgs] = args;
	if (!relayPath || !isAbsolute(relayPath) || !command || !isAbsolute(command))
		throw new Error("Invalid native namespace entry");
	const sockets = new Set<Socket>();
	const server = createServer((client) => {
		// WHY: two sockets a connection, and room for Claude Code's 32; the relay outside holds each run to its own cap.
		if (sockets.size >= 64) {
			client.destroy();
			return;
		}
		const relay = createConnection(relayPath);
		sockets.add(client);
		sockets.add(relay);
		const close = (): void => {
			client.destroy();
			relay.destroy();
			sockets.delete(client);
			sockets.delete(relay);
		};
		client.on("error", close);
		relay.on("error", close);
		client.once("close", close);
		relay.once("close", close);
		client.setTimeout(30_000, close);
		relay.setTimeout(30_000, close);
		client.pipe(relay);
		relay.pipe(client);
	});
	await new Promise<void>((resolveListen, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.removeListener("error", reject);
			resolveListen();
		});
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Native namespace proxy unavailable");
	const proxy = `http://127.0.0.1:${address.port}`;
	const { QORPERA_MCP_CONFIG: mcpConfig, QORPERA_SEALED_PROGRAM: sealedProgram, ...given } = process.env;
	const mcp = mcpConfig ? await serveNativeMcp(mcpConfig) : undefined;
	const direct = mcp ? "127.0.0.1" : "";
	const secretDescriptor =
		process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR === "3" ||
		process.env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR === "3";
	const child = spawn(command, commandArgs, {
		stdio: secretDescriptor ? ["inherit", "inherit", "inherit", 3] : "inherit",
		env: {
			...given,
			HTTPS_PROXY: proxy,
			HTTP_PROXY: proxy,
			https_proxy: proxy,
			http_proxy: proxy,
			ALL_PROXY: proxy,
			all_proxy: proxy,
			NO_PROXY: direct,
			no_proxy: direct,
		},
	});
	if (sealedProgram) {
		child.once("spawn", () => {
			child.kill("SIGSTOP");
			void untilSealed(sealedProgram).then(
				() => child.kill("SIGCONT"),
				() => child.kill("SIGKILL"),
			);
		});
	}
	const stop = (): void => {
		child.kill("SIGTERM");
	};
	server.on("error", () => child.kill("SIGKILL"));
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
	try {
		process.exitCode = await new Promise<number>((resolveExit, reject) => {
			child.once("error", reject);
			child.once("exit", (code) => resolveExit(code ?? 1));
		});
	} finally {
		process.removeListener("SIGTERM", stop);
		process.removeListener("SIGINT", stop);
		mcp?.closeAllConnections();
		mcp?.close();
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
	}
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
	runNativeIsolationChild(process.argv.slice(2)).catch(() => {
		process.stderr.write("Native namespace entry failed\n");
		process.exitCode = 1;
	});
}
