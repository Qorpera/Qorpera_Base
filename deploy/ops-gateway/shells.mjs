import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { resolveFileOrCredentialPath } from "./config.mjs";
import { redactSensitiveOutput } from "./fleet.mjs";

const execFileAsync = promisify(execFile);

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const REASON_PATTERN = /^(?=.*[^ ])[A-Za-z0-9 ._:+/#()-]{1,200}$/;
const MAX_WS_PAYLOAD_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;

export function computeWebSocketAccept(key) {
	return createHash("sha1").update(`${key}${WS_GUID}`, "utf8").digest("base64");
}

export function encodeWebSocketFrame(opcode, payloadBuf = Buffer.alloc(0)) {
	const len = payloadBuf.length;
	let header;
	if (len < 126) {
		header = Buffer.alloc(2);
		header[0] = 0x80 | (opcode & 0x0f);
		header[1] = len;
	} else if (len < 65536) {
		header = Buffer.alloc(4);
		header[0] = 0x80 | (opcode & 0x0f);
		header[1] = 126;
		header.writeUInt16BE(len, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = 0x80 | (opcode & 0x0f);
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(len), 2);
	}
	return Buffer.concat([header, payloadBuf]);
}

export function createWebSocketFrameDecoder(onFrame, onError) {
	let buf = Buffer.alloc(0);
	return {
		push(chunk) {
			buf = Buffer.concat([buf, chunk]);
			while (buf.length >= 2) {
				const first = buf[0];
				const second = buf[1];
				const opcode = first & 0x0f;
				const masked = Boolean(second & 0x80);
				let payloadLen = second & 0x7f;
				let offset = 2;
				if (!masked) {
					onError(new Error("Unmasked client WebSocket frame"));
					return;
				}
				if (payloadLen === 126) {
					if (buf.length < 4) return;
					payloadLen = buf.readUInt16BE(2);
					offset = 4;
				} else if (payloadLen === 127) {
					if (buf.length < 10) return;
					const big = buf.readBigUInt64BE(2);
					if (big > BigInt(MAX_WS_PAYLOAD_BYTES)) {
						onError(new Error("WebSocket frame exceeds limit"));
						return;
					}
					payloadLen = Number(big);
					offset = 10;
				}
				if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
					onError(new Error("WebSocket frame exceeds limit"));
					return;
				}
				if (buf.length < offset + 4 + payloadLen) return;
				const mask = buf.subarray(offset, offset + 4);
				offset += 4;
				const payload = Buffer.alloc(payloadLen);
				for (let i = 0; i < payloadLen; i++) {
					payload[i] = buf[offset + i] ^ mask[i & 3];
				}
				buf = buf.subarray(offset + payloadLen);
				onFrame({ opcode, payload });
			}
		},
	};
}

function buildTargetSshArgs(target, env) {
	const keyPath = resolveFileOrCredentialPath(target.sshKeyFile, `shells.targets.${target.name}.sshKeyFile`, env);
	const knownHostsPath = resolveFileOrCredentialPath(
		target.knownHostsFile,
		`shells.targets.${target.name}.knownHostsFile`,
		env,
	);
	const args = [
		"-o",
		"BatchMode=yes",
		"-o",
		"IdentitiesOnly=yes",
		"-o",
		"StrictHostKeyChecking=yes",
		"-o",
		`UserKnownHostsFile=${knownHostsPath}`,
		"-o",
		"ConnectTimeout=15",
		"-o",
		"ServerAliveInterval=20",
		"-p",
		String(target.sshPort ?? 22),
		"-i",
		keyPath,
	];
	if (target.jump) {
		args.push("-o", `ProxyCommand=ssh -o BatchMode=yes -o ConnectTimeout=15 -W %h:%p ${target.jump}`);
	}
	return args;
}

function defaultSpawnShell(target, { env = process.env } = {}) {
	const args = ["-tt", ...buildTargetSshArgs(target, env), `${target.sshUser}@${target.host}`];
	return spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"] });
}

function defaultExecShellCommand(target, command, { timeoutMs = 30_000, env = process.env } = {}) {
	const args = [...buildTargetSshArgs(target, env), `${target.sshUser}@${target.host}`, "--", command];
	return execFileAsync("ssh", args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
}

export class ShellManager {
	#config;
	#store;
	#env;
	#ports;
	#active = new Map();

	constructor(config, store, { env = process.env, ports = {} } = {}) {
		this.#config = config;
		this.#store = store;
		this.#env = env;
		this.#ports = {
			spawnShell: ports.spawnShell ?? defaultSpawnShell,
			execShellCommand: ports.execShellCommand ?? defaultExecShellCommand,
		};
		this.#reconcileInterrupted();
	}

	#reconcileInterrupted() {
		const nowIso = new Date().toISOString();
		for (const record of this.#store.listShells(200)) {
			if (record.status === "open") {
				record.status = "closed";
				record.closedAt = nowIso;
				record.closeReason = "gateway_restarted";
				this.#store.saveShell(record);
				try {
					appendFileSync(this.#store.shellTranscriptPath(record.id), "== closed (gateway_restarted)\n", "utf8");
				} catch {}
			}
		}
	}

	listTargets() {
		const cfg = this.#config.shells;
		if (!cfg?.enabled) return [];
		return Object.values(cfg.targets).map((t) => ({ name: t.name, host: t.host, sshUser: t.sshUser }));
	}

	list(limit = 50) {
		return this.#store.listShells(limit);
	}

	get(shellId) {
		return this.#store.getShell(shellId);
	}

	readTranscript(shellId) {
		const path = this.#store.shellTranscriptPath(shellId);
		if (!existsSync(path)) return "";
		return readFileSync(path, "utf8");
	}

	#appendTranscript(shellId, state, direction, text) {
		const clean = redactSensitiveOutput(text);
		const line = `[${new Date().toISOString()}] ${direction}: ${JSON.stringify(clean)}\n`;
		const bytes = Buffer.byteLength(line, "utf8");
		if (state.transcriptBytes + bytes <= MAX_TRANSCRIPT_BYTES) {
			appendFileSync(this.#store.shellTranscriptPath(shellId), line, "utf8");
			state.transcriptBytes += bytes;
		}
	}

	open(body, actor) {
		const cfg = this.#config.shells;
		if (!cfg || !cfg.enabled) {
			throw Object.assign(new Error("Break-glass shells are disabled on this gateway"), { statusCode: 503 });
		}
		if (this.#active.size >= cfg.maxConcurrent) {
			throw Object.assign(new Error(`Too many active shell sessions (${cfg.maxConcurrent} max)`), { statusCode: 429 });
		}
		const targetName = String(body?.target ?? "");
		const target = cfg.targets[targetName];
		if (!target) throw Object.assign(new Error(`Unknown shell target: ${targetName}`), { statusCode: 404 });
		const reason = String(body?.reason ?? "").trim();
		if (!REASON_PATTERN.test(reason)) {
			throw new Error("reason must be 1..200 safe ASCII characters");
		}
		const ttlSeconds =
			body?.ttlSeconds !== undefined ? Number(body.ttlSeconds) : cfg.defaultTtlSeconds;
		if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > cfg.maxTtlSeconds) {
			throw new Error(`ttlSeconds must be an integer 60..${cfg.maxTtlSeconds}`);
		}

		const shellId = `sh_${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}_${randomBytes(4).toString("hex")}`;
		const nowMs = Date.now();
		const expiresAtMs = nowMs + ttlSeconds * 1000;
		const record = {
			id: shellId,
			schema: "qorpera.ops-shell/v1",
			status: "open",
			target: targetName,
			host: target.host,
			reason,
			openedBy: { kind: actor.kind, id: actor.id, sessionId: actor.sessionId ?? null },
			createdAt: new Date(nowMs).toISOString(),
			expiresAt: new Date(expiresAtMs).toISOString(),
			closedAt: null,
			closeReason: null,
		};
		this.#store.saveShell(record);
		writeFileSync(this.#store.shellTranscriptPath(shellId), `== shell ${shellId} target=${targetName} reason=${reason}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});

		const timer = setTimeout(() => {
			this.close(shellId, "ttl_expired");
		}, ttlSeconds * 1000);
		timer.unref?.();

		const state = {
			record,
			target,
			expiresAtMs,
			timer,
			child: null,
			socket: null,
			transcriptBytes: 0,
		};
		this.#active.set(shellId, state);
		return record;
	}

	async execCommand(shellId, { command, timeoutMs = 30_000 } = {}) {
		const state = this.#active.get(shellId);
		if (!state || state.record.status !== "open" || Date.now() >= state.expiresAtMs) {
			throw Object.assign(new Error("Shell session is not active"), { statusCode: 409 });
		}
		if (typeof command !== "string" || command.trim().length === 0 || command.length > 4096 || command.includes("\0")) {
			throw new Error("command must be a non-empty string of at most 4096 characters");
		}
		const boundedTimeout = Math.max(1000, Math.min(120_000, Number(timeoutMs) || 30_000));
		this.#appendTranscript(shellId, state, "EXEC_IN", command);
		try {
			const { stdout, stderr } = await this.#ports.execShellCommand(state.target, command, {
				timeoutMs: boundedTimeout,
				env: this.#env,
			});
			const cleanOut = redactSensitiveOutput(stdout);
			const cleanErr = redactSensitiveOutput(stderr);
			if (cleanOut) this.#appendTranscript(shellId, state, "EXEC_OUT", cleanOut);
			if (cleanErr) this.#appendTranscript(shellId, state, "EXEC_ERR", cleanErr);
			return { shellId, target: state.record.target, exitCode: 0, stdout: cleanOut, stderr: cleanErr };
		} catch (error) {
			const cleanOut = redactSensitiveOutput(error.stdout ?? "");
			const cleanErr = redactSensitiveOutput(error.stderr ?? error.message ?? "");
			if (cleanOut) this.#appendTranscript(shellId, state, "EXEC_OUT", cleanOut);
			if (cleanErr) this.#appendTranscript(shellId, state, "EXEC_ERR", cleanErr);
			return {
				shellId,
				target: state.record.target,
				exitCode: Number.isSafeInteger(error.code) ? error.code : 1,
				stdout: cleanOut,
				stderr: cleanErr,
			};
		}
	}

	attachWebSocket(shellId, req, socket, head) {
		const state = this.#active.get(shellId);
		if (!state || state.record.status !== "open" || Date.now() >= state.expiresAtMs) {
			socket.write("HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		if (state.socket) {
			socket.write("HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		const wsKey = req.headers["sec-websocket-key"];
		if (typeof wsKey !== "string" || !wsKey) {
			socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		const accept = computeWebSocketAccept(wsKey);
		socket.write(
			[
				"HTTP/1.1 101 Switching Protocols",
				"Upgrade: websocket",
				"Connection: Upgrade",
				`Sec-WebSocket-Accept: ${accept}`,
				"",
				"",
			].join("\r\n"),
		);

		state.socket = socket;
		const sendJson = (obj) => {
			if (!socket.destroyed) {
				socket.write(encodeWebSocketFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8")));
			}
		};

		const child = this.#ports.spawnShell(state.target, { env: this.#env });
		state.child = child;
		sendJson({ type: "ready", shellId, target: state.record.target, expiresAt: state.record.expiresAt });

		child.stdout?.setEncoding("utf8").on("data", (chunk) => {
			const clean = redactSensitiveOutput(chunk);
			this.#appendTranscript(shellId, state, "OUT", clean);
			sendJson({ type: "output", data: clean });
		});
		child.stderr?.setEncoding("utf8").on("data", (chunk) => {
			const clean = redactSensitiveOutput(chunk);
			this.#appendTranscript(shellId, state, "ERR", clean);
			sendJson({ type: "output", data: clean });
		});
		child.on("close", (code) => {
			sendJson({ type: "exit", code: code ?? 0, reason: "process_exited" });
			this.close(shellId, "process_exited");
		});
		child.on("error", (error) => {
			sendJson({ type: "exit", code: 1, reason: redactSensitiveOutput(error.message) });
			this.close(shellId, "spawn_error");
		});

		const decoder = createWebSocketFrameDecoder(
			({ opcode, payload }) => {
				if (opcode === 0x8) {
					this.close(shellId, "client_closed");
					return;
				}
				if (opcode === 0x9) {
					if (!socket.destroyed) socket.write(encodeWebSocketFrame(0x0a, payload));
					return;
				}
				if (opcode === 0x1 || opcode === 0x2) {
					let msg;
					try {
						msg = JSON.parse(payload.toString("utf8"));
					} catch {
						return;
					}
					if (msg.type === "input" && typeof msg.data === "string") {
						this.#appendTranscript(shellId, state, "IN", msg.data);
						child.stdin?.write(msg.data);
					} else if (msg.type === "close") {
						this.close(shellId, "client_closed");
					} else if (msg.type === "ping") {
						sendJson({ type: "pong" });
					}
				}
			},
			() => {
				this.close(shellId, "protocol_error");
			},
		);

		if (head && head.length > 0) decoder.push(head);
		socket.on("data", (chunk) => decoder.push(chunk));
		socket.on("close", () => {
			if (this.#active.has(shellId)) this.close(shellId, "socket_closed");
		});
		socket.on("error", () => {
			if (this.#active.has(shellId)) this.close(shellId, "socket_error");
		});
	}

	close(shellId, reason = "owner_closed") {
		const state = this.#active.get(shellId);
		if (!state) {
			const existing = this.#store.getShell(shellId);
			if (!existing) throw Object.assign(new Error(`Unknown shell: ${shellId}`), { statusCode: 404 });
			return existing;
		}
		this.#active.delete(shellId);
		clearTimeout(state.timer);
		if (state.child) {
			try {
				state.child.kill("SIGTERM");
			} catch {}
		}
		if (state.socket && !state.socket.destroyed) {
			try {
				state.socket.write(encodeWebSocketFrame(0x8, Buffer.alloc(0)));
			} catch {}
			state.socket.destroy();
		}
		state.record.status = "closed";
		state.record.closedAt = new Date().toISOString();
		state.record.closeReason = reason;
		this.#store.saveShell(state.record);
		appendFileSync(this.#store.shellTranscriptPath(shellId), `== closed (${reason})\n`, "utf8");
		return state.record;
	}

	shutdown() {
		for (const shellId of [...this.#active.keys()]) {
			this.close(shellId, "gateway_shutdown");
		}
	}
}
