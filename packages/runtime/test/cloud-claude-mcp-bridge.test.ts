import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOUD_CLAUDE_MCP_SERVER_NAME, CloudClaudeMcpBridge } from "@qorpera/runtime/cloud-claude-mcp-bridge";
import {
	type CloudNativeTool,
	CloudNativeToolBoundary,
	CloudToolArgumentRefusal,
} from "@qorpera/runtime/cloud-native-tool-boundary";
import { afterEach, describe, expect, it } from "vitest";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);
const TINY_PNG_SHA = createHash("sha256").update(TINY_PNG).digest("hex");

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function rpcExchange(socketPath: string, lines: readonly string[], expectResponses: number): Promise<unknown[]> {
	return await new Promise((resolve, reject) => {
		const socket = connect(socketPath);
		const responses: unknown[] = [];
		let buf = "";
		socket.on("error", reject);
		socket.on("connect", () => {
			for (const line of lines) socket.write(`${line}\n`);
		});
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			buf += chunk;
			let idx = buf.indexOf("\n");
			while (idx >= 0) {
				const raw = buf.slice(0, idx);
				buf = buf.slice(idx + 1);
				if (raw) responses.push(JSON.parse(raw));
				if (responses.length >= expectResponses) {
					socket.destroy();
					resolve(responses);
					return;
				}
				idx = buf.indexOf("\n");
			}
		});
		socket.once("close", () => {
			if (responses.length < expectResponses)
				reject(new Error(`closed early (${responses.length}/${expectResponses})`));
		});
	});
}

describe("CloudClaudeMcpBridge", () => {
	it("serves initialize, tools/list, tools/call (text, image, and refusal) over a private Unix socket", async () => {
		const dir = await mkdtemp(join(tmpdir(), "qorpera-mcp-"));
		tempDirs.push(dir);
		const controller = new AbortController();
		const tools: CloudNativeTool[] = [
			{
				name: "coding_finish",
				description: "Finish the coding turn.",
				source: "worker",
				inputSchema: {
					type: "object",
					properties: { summary: { type: "string" } },
					required: ["summary"],
					additionalProperties: false,
				},
				parseArguments(value) {
					if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid");
					const summary = (value as Record<string, unknown>).summary;
					if (typeof summary !== "string" || !summary.trim())
						throw new CloudToolArgumentRefusal("summary is required");
					return { summary };
				},
				async execute(value) {
					return {
						kind: "text",
						value: JSON.stringify({ ok: true, summary: (value as { summary: string }).summary }),
					};
				},
			},
			{
				name: "coding_view_attachment",
				description: "Inspect an uploaded image.",
				source: "worker",
				images: true,
				inputSchema: { type: "object", properties: {}, additionalProperties: false },
				parseArguments() {
					return {};
				},
				async execute() {
					return {
						kind: "json",
						value: { shown: true, imageSha256: TINY_PNG_SHA },
						image: { png: TINY_PNG, sha256: TINY_PNG_SHA },
					};
				},
			},
		];
		const boundary = new CloudNativeToolBoundary({
			companyId: "00000000-0000-4000-8000-000000000001",
			runId: "00000000-0000-4000-8000-000000000002",
			tools,
			assertActive: async () => {},
			signal: controller.signal,
		});
		const bridge = new CloudClaudeMcpBridge({ boundary, signal: controller.signal });
		await bridge.listen(dir);
		try {
			expect(bridge.declaredMcpToolNames).toEqual([
				`mcp__${CLOUD_CLAUDE_MCP_SERVER_NAME}__coding_finish`,
				`mcp__${CLOUD_CLAUDE_MCP_SERVER_NAME}__coding_view_attachment`,
			]);
			const socketStat = await stat(bridge.socketPath);
			expect(socketStat.mode & 0o777).toBe(0o600);

			const replies = (await rpcExchange(
				bridge.socketPath,
				[
					JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: { protocolVersion: "2025-03-26" },
					}),
					JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
					JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
					JSON.stringify({
						jsonrpc: "2.0",
						id: 3,
						method: "tools/call",
						params: { name: "coding_finish", arguments: { summary: "Built feature" } },
					}),
					JSON.stringify({
						jsonrpc: "2.0",
						id: 4,
						method: "tools/call",
						params: { name: "coding_view_attachment", arguments: {} },
					}),
					JSON.stringify({
						jsonrpc: "2.0",
						id: 5,
						method: "tools/call",
						params: { name: "coding_finish", arguments: { summary: "" } },
					}),
					JSON.stringify({ jsonrpc: "2.0", id: 6, method: "unknown/method" }),
					JSON.stringify({
						jsonrpc: "2.0",
						id: 7,
						method: "initialize",
						params: { protocolVersion: "2099-01-01" },
					}),
					"{not-json",
				],
				8,
			)) as Array<{ id: unknown; result?: Record<string, unknown>; error?: { code: number; message: string } }>;

			const byId = (id: number | null) => replies.find((reply) => reply.id === id);

			expect(byId(1)).toMatchObject({
				id: 1,
				result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
			});
			expect((byId(2)?.result?.tools as Array<{ name: string }>).map((t) => t.name)).toEqual([
				"coding_finish",
				"coding_view_attachment",
			]);
			expect(byId(3)?.result?.isError).toBe(false);
			const finishContent = byId(3)?.result?.content as Array<{ type: string; text?: string }>;
			expect(finishContent[0]?.type).toBe("text");
			expect(finishContent[0]?.text).toContain("Built feature");

			expect(byId(4)?.result?.isError).toBe(false);
			const imageContent = byId(4)?.result?.content as Array<{
				type: string;
				text?: string;
				mimeType?: string;
				data?: string;
			}>;
			expect(imageContent).toHaveLength(2);
			expect(imageContent[1]).toEqual({
				type: "image",
				mimeType: "image/png",
				data: TINY_PNG.toString("base64"),
			});

			expect(byId(5)?.result?.isError).toBe(true);
			const refusedContent = byId(5)?.result?.content as Array<{ type: string; text?: string }>;
			expect(refusedContent[0]?.text).toContain("summary is required");

			expect(byId(6)?.error).toMatchObject({ code: -32601 });
			expect(byId(7)).toMatchObject({
				id: 7,
				result: { protocolVersion: "2024-11-05" },
			});
			expect(byId(null)?.error).toMatchObject({ code: -32700 });
		} finally {
			const socketPath = bridge.socketPath;
			await bridge.close();
			boundary.close();
			await expect(stat(socketPath)).rejects.toThrow();
		}
	});

	it("dispatches parallelRead tools/call concurrently without head-of-line blocking ping or tools/list", async () => {
		const dir = await mkdtemp(join(tmpdir(), "qorpera-mcp-par-"));
		tempDirs.push(dir);
		const controller = new AbortController();
		let active = 0;
		let maxActive = 0;
		let releaseSlow!: () => void;
		const slowGate = new Promise<void>((resolve) => {
			releaseSlow = resolve;
		});
		const tools: CloudNativeTool[] = [
			{
				name: "parallel_read",
				description: "Read in parallel.",
				source: "company_file",
				parallelRead: true,
				inputSchema: {
					type: "object",
					properties: { item: { type: "number" } },
					required: ["item"],
					additionalProperties: false,
				},
				parseArguments(value) {
					return value;
				},
				async execute(value) {
					active += 1;
					maxActive = Math.max(maxActive, active);
					await new Promise((resolve) => setTimeout(resolve, 60));
					active -= 1;
					return { kind: "text", value: JSON.stringify(value) };
				},
			},
			{
				name: "slow_write",
				description: "Slow mutating call.",
				source: "runtime",
				inputSchema: { type: "object", properties: {}, additionalProperties: false },
				parseArguments() {
					return {};
				},
				async execute() {
					await slowGate;
					return { kind: "text", value: "done" };
				},
			},
		];
		const boundary = new CloudNativeToolBoundary({
			companyId: "00000000-0000-4000-8000-000000000001",
			runId: "00000000-0000-4000-8000-000000000002",
			tools,
			assertActive: async () => {},
			signal: controller.signal,
		});
		const bridge = new CloudClaudeMcpBridge({ boundary, signal: controller.signal });
		await bridge.listen(dir);
		try {
			const replies = (await rpcExchange(
				bridge.socketPath,
				[1, 2, 3, 4].map((item) =>
					JSON.stringify({
						jsonrpc: "2.0",
						id: item,
						method: "tools/call",
						params: { name: "parallel_read", arguments: { item } },
					}),
				),
				4,
			)) as Array<{ id: number; result?: { isError: boolean } }>;
			expect(replies).toHaveLength(4);
			expect(replies.every((r) => r.result?.isError === false)).toBe(true);
			expect(maxActive).toBe(4);

			const arrivalOrder: number[] = [];
			await new Promise<void>((resolve, reject) => {
				const socket = connect(bridge.socketPath);
				let buf = "";
				socket.on("error", reject);
				socket.on("connect", () => {
					socket.write(
						`${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "slow_write", arguments: {} } })}\n`,
					);
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" })}\n`);
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/list" })}\n`);
				});
				socket.setEncoding("utf8");
				socket.on("data", (chunk: string) => {
					buf += chunk;
					let idx = buf.indexOf("\n");
					while (idx >= 0) {
						const raw = buf.slice(0, idx);
						buf = buf.slice(idx + 1);
						if (raw) {
							const msg = JSON.parse(raw) as { id: number };
							arrivalOrder.push(msg.id);
							if (arrivalOrder.includes(11) && arrivalOrder.includes(12)) releaseSlow();
							if (arrivalOrder.length === 3) {
								socket.destroy();
								resolve();
								return;
							}
						}
						idx = buf.indexOf("\n");
					}
				});
			});
			expect(arrivalOrder.slice(0, 2)).toEqual([11, 12]);
			expect(arrivalOrder[2]).toBe(10);
		} finally {
			releaseSlow();
			await bridge.close();
			boundary.close();
		}
	});

	it("bounds concurrent in-flight tool calls per socket without blocking ping", async () => {
		const dir = await mkdtemp(join(tmpdir(), "qorpera-mcp-cap-"));
		tempDirs.push(dir);
		const controller = new AbortController();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const boundary = new CloudNativeToolBoundary({
			companyId: "00000000-0000-4000-8000-000000000001",
			runId: "00000000-0000-4000-8000-000000000002",
			tools: [
				{
					name: "hold",
					description: "Wait on gate.",
					source: "runtime",
					inputSchema: { type: "object", properties: {}, additionalProperties: false },
					parseArguments() {
						return {};
					},
					async execute() {
						await gate;
						return { kind: "text", value: "ok" };
					},
				},
			],
			assertActive: async () => {},
			signal: controller.signal,
		});
		const bridge = new CloudClaudeMcpBridge({ boundary, signal: controller.signal });
		await bridge.listen(dir);
		try {
			const lines = Array.from({ length: 65 }, (_, idx) =>
				JSON.stringify({
					jsonrpc: "2.0",
					id: idx + 1,
					method: "tools/call",
					params: { name: "hold", arguments: {} },
				}),
			);
			lines.push(JSON.stringify({ jsonrpc: "2.0", id: 999, method: "ping" }));
			const immediate: Array<{ id: number; error?: { code: number }; result?: unknown }> = [];
			await new Promise<void>((resolve, reject) => {
				const socket = connect(bridge.socketPath);
				let buf = "";
				socket.on("error", reject);
				socket.on("connect", () => {
					for (const line of lines) socket.write(`${line}\n`);
				});
				socket.setEncoding("utf8");
				socket.on("data", (chunk: string) => {
					buf += chunk;
					let idx = buf.indexOf("\n");
					while (idx >= 0) {
						const raw = buf.slice(0, idx);
						buf = buf.slice(idx + 1);
						if (raw) {
							immediate.push(JSON.parse(raw));
							if (immediate.length === 2) {
								release();
								socket.destroy();
								resolve();
								return;
							}
						}
						idx = buf.indexOf("\n");
					}
				});
			});
			expect(immediate.find((r) => r.id === 65)?.error?.code).toBe(-32000);
			expect(immediate.find((r) => r.id === 999)?.result).toEqual({});
		} finally {
			release();
			await bridge.close();
			boundary.close();
		}
	});
});
