import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const CLOSE_GRACE_MS = 1_000;

export interface PhoneBridgeWebSocketHandlers {
	message(text: string): void;
	close(reason: string): void;
}

export class PhoneBridgeWebSocket {
	readonly #socket: Duplex;
	readonly #handlers: PhoneBridgeWebSocketHandlers;
	readonly #isClient: boolean;
	#buffer: Buffer = Buffer.alloc(0);
	#fragments: Buffer[] = [];
	#fragmentBytes = 0;
	#fragmentOpcode = 0;
	#closing = false;
	#closed = false;
	#closeTimer: ReturnType<typeof setTimeout> | undefined;

	private constructor(socket: Duplex, handlers: PhoneBridgeWebSocketHandlers, isClient: boolean) {
		this.#socket = socket;
		this.#handlers = handlers;
		this.#isClient = isClient;
		socket.on("data", (chunk: Buffer) => this.#onData(chunk));
		socket.on("error", (error: Error) => this.#end(`WebSocket error: ${error.message}`));
		socket.once("close", () => {
			if (this.#closeTimer) {
				clearTimeout(this.#closeTimer);
				this.#closeTimer = undefined;
			}
			this.#end("WebSocket closed");
		});
	}

	static accept(
		request: IncomingMessage,
		socket: Duplex,
		head: Buffer,
		handlers: PhoneBridgeWebSocketHandlers,
	): PhoneBridgeWebSocket | null {
		const key = request.headers["sec-websocket-key"];
		if (typeof key !== "string" || !key.trim()) {
			socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return null;
		}
		const accept = createHash("sha1").update(`${key.trim()}${WS_GUID}`).digest("base64");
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
		const ws = new PhoneBridgeWebSocket(socket, handlers, false);
		if (head.byteLength > 0) ws.#onData(head);
		return ws;
	}

	static connect(
		url: URL,
		headers: Readonly<Record<string, string>>,
		handlers: PhoneBridgeWebSocketHandlers,
		timeoutMs = 15_000,
	): Promise<PhoneBridgeWebSocket> {
		if (url.protocol !== "ws:" && url.protocol !== "wss:") {
			return Promise.reject(new Error("WebSocket URL must use ws: or wss:"));
		}
		const secure = url.protocol === "wss:";
		const key = randomBytes(16).toString("base64");
		return new Promise((resolve, reject) => {
			const req = (secure ? httpsRequest : httpRequest)({
				protocol: secure ? "https:" : "http:",
				hostname: url.hostname,
				port: url.port || (secure ? 443 : 80),
				path: `${url.pathname}${url.search}`,
				method: "GET",
				headers: {
					connection: "Upgrade",
					upgrade: "websocket",
					"sec-websocket-key": key,
					"sec-websocket-version": "13",
					...headers,
				},
				timeout: timeoutMs,
			});
			req.once("upgrade", (response, socket, head) => {
				const expectedAccept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
				if (
					response.statusCode !== 101 ||
					String(response.headers.upgrade ?? "").toLowerCase() !== "websocket" ||
					response.headers["sec-websocket-accept"] !== expectedAccept
				) {
					socket.destroy();
					reject(new Error(`WebSocket upgrade failed (${response.statusCode ?? 0})`));
					return;
				}
				const ws = new PhoneBridgeWebSocket(socket, handlers, true);
				if (head.byteLength > 0) ws.#onData(head);
				resolve(ws);
			});
			req.once("response", (response) => {
				response.resume();
				reject(new Error(`WebSocket handshake rejected (${response.statusCode ?? 0})`));
			});
			req.once("timeout", () => req.destroy(new Error("WebSocket handshake timed out")));
			req.once("error", reject);
			req.end();
		});
	}

	get closed(): boolean {
		return this.#closed;
	}

	send(text: string): void {
		if (this.#closing || this.#closed || this.#socket.destroyed) return;
		this.#writeFrame(0x1, Buffer.from(text, "utf8"));
	}

	close(code = 1000): void {
		if (this.#closed || this.#closing) return;
		this.#closing = true;
		const body = Buffer.allocUnsafe(2);
		body.writeUInt16BE(code, 0);
		try {
			this.#writeFrame(0x8, body);
		} catch {
			this.#socket.destroy();
			return;
		}
		this.#closeTimer = setTimeout(() => this.#socket.destroy(), CLOSE_GRACE_MS);
	}

	#writeFrame(opcode: number, payload: Buffer): void {
		const len = payload.byteLength;
		const maskBit = this.#isClient ? 0x80 : 0x00;
		let headerLen = 2;
		if (len >= 126 && len <= 0xffff) headerLen += 2;
		else if (len > 0xffff) headerLen += 8;
		const maskLen = this.#isClient ? 4 : 0;
		const frame = Buffer.allocUnsafe(headerLen + maskLen + len);
		frame[0] = 0x80 | (opcode & 0x0f);
		if (len < 126) {
			frame[1] = maskBit | len;
		} else if (len <= 0xffff) {
			frame[1] = maskBit | 126;
			frame.writeUInt16BE(len, 2);
		} else {
			frame[1] = maskBit | 127;
			frame.writeBigUInt64BE(BigInt(len), 2);
		}
		if (this.#isClient) {
			const mask = randomBytes(4);
			mask.copy(frame, headerLen);
			for (let i = 0; i < len; i++) {
				frame[headerLen + 4 + i] = payload[i]! ^ mask[i & 3]!;
			}
		} else {
			payload.copy(frame, headerLen);
		}
		this.#socket.write(frame);
	}

	#onData(chunk: Buffer): void {
		if (this.#closed || chunk.byteLength === 0) return;
		this.#buffer = this.#buffer.byteLength === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
		while (this.#buffer.byteLength >= 2) {
			const b0 = this.#buffer[0]!;
			const b1 = this.#buffer[1]!;
			const fin = (b0 & 0x80) !== 0;
			const opcode = b0 & 0x0f;
			const masked = (b1 & 0x80) !== 0;
			let payloadLen = b1 & 0x7f;
			let offset = 2;
			if (payloadLen === 126) {
				if (this.#buffer.byteLength < 4) return;
				payloadLen = this.#buffer.readUInt16BE(2);
				offset = 4;
			} else if (payloadLen === 127) {
				if (this.#buffer.byteLength < 10) return;
				const big = this.#buffer.readBigUInt64BE(2);
				if (big > BigInt(MAX_MESSAGE_BYTES)) {
					this.#fail("Frame exceeds size limit");
					return;
				}
				payloadLen = Number(big);
				offset = 10;
			}
			if (payloadLen > MAX_MESSAGE_BYTES) {
				this.#fail("Frame exceeds size limit");
				return;
			}
			const maskOffset = offset;
			if (masked) offset += 4;
			if (this.#buffer.byteLength < offset + payloadLen) return;
			const payload = Buffer.allocUnsafe(payloadLen);
			this.#buffer.copy(payload, 0, offset, offset + payloadLen);
			if (masked) {
				for (let i = 0; i < payloadLen; i++) {
					payload[i] = payload[i]! ^ this.#buffer[maskOffset + (i & 3)]!;
				}
			}
			this.#buffer = this.#buffer.subarray(offset + payloadLen);
			this.#handleFrame(fin, opcode, payload);
			if (this.#closed) return;
		}
	}

	#handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
		if (opcode === 0x8) {
			if (!this.#closing) {
				this.#closing = true;
				try {
					this.#writeFrame(0x8, payload.subarray(0, 2));
				} catch {
					undefined;
				}
			}
			this.#socket.destroy();
			return;
		}
		if (opcode === 0x9) {
			if (!this.#closing && !this.#closed) this.#writeFrame(0xa, payload);
			return;
		}
		if (opcode === 0xa) return;
		if (opcode === 0x1 || opcode === 0x2) {
			if (fin) {
				if (opcode === 0x1) this.#handlers.message(payload.toString("utf8"));
				return;
			}
			this.#fragmentOpcode = opcode;
			this.#fragments = [payload];
			this.#fragmentBytes = payload.byteLength;
			return;
		}
		if (opcode === 0x0 && this.#fragmentOpcode !== 0) {
			this.#fragmentBytes += payload.byteLength;
			if (this.#fragmentBytes > MAX_MESSAGE_BYTES) {
				this.#fail("Fragmented message exceeds size limit");
				return;
			}
			this.#fragments.push(payload);
			if (fin) {
				const combined = Buffer.concat(this.#fragments);
				const doneOpcode = this.#fragmentOpcode;
				this.#fragments = [];
				this.#fragmentBytes = 0;
				this.#fragmentOpcode = 0;
				if (doneOpcode === 0x1) this.#handlers.message(combined.toString("utf8"));
			}
		}
	}

	#fail(reason: string): void {
		this.#end(reason);
		this.#socket.destroy();
	}

	#end(reason: string): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#buffer = Buffer.alloc(0);
		this.#fragments = [];
		this.#handlers.close(reason);
	}
}
