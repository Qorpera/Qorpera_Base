import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, gunzipSync } from "node:zlib";
import type { CloudCodingCommandReceipt, JsonValue, StudioBinaryRef } from "@qorpera/contracts";
import { parseSurfaceLayout, SURFACE_LAYOUT_SCHEMA } from "@qorpera/contracts";
import { describe, expect, it } from "vitest";
import { cloudActionEffect } from "../src/cloud-action-review.ts";
import type { CloudCompanyFolderClient } from "../src/cloud-company-folder-client.ts";
import {
	CloudToolArgumentRefusal,
	type CloudToolContext,
	CloudToolRefusal,
} from "../src/cloud-native-tool-boundary.ts";
import type { CloudNativeToolOperations } from "../src/cloud-native-tool-operations.ts";
import { CloudPictureChannel } from "../src/cloud-picture-channel.ts";
import { CLOUD_RUNTIME_TOOL_OPERATIONS } from "../src/cloud-runtime-observability.ts";
import type { StudioChatGptVoiceMachine } from "../src/cloud-studio-voice-recorder.ts";
import {
	createStageSurfaceArtifactTool,
	decodeArtifactOutput,
	normalizeArtifactDestPath,
	normalizeArtifactSourcePath,
	STUDIO_STAGE_ARTIFACT_SCHEMA,
	validateArtifactBytes,
} from "../src/cloud-surface-artifact-tool.ts";
import { prepareSurfaceCodingWorkspace } from "../src/cloud-surface-coding-tools.ts";
import {
	createInspectSurfaceTool,
	renderStudioPreviewHtml,
	STUDIO_INSPECT_SURFACE_SCHEMA,
} from "../src/cloud-surface-inspect-tool.ts";
import { createComposeSurfaceLayoutTool, STUDIO_COMPOSE_LAYOUT_SCHEMA } from "../src/cloud-surface-layout-tool.ts";
import {
	createStageSurfacePatchTool,
	createSurfacePatchSessionTracker,
	type SurfacePatchToolPort,
} from "../src/cloud-surface-tools.ts";

function extractUploadedGzipText(commands: readonly string[], fileName: string): string {
	const escaped = fileName.replaceAll(".", "\\.");
	const pattern = new RegExp(`printf '%s' '([^']+)' >>? \\S+/${escaped}(?:\\.p(\\d+))?`, "g");
	const parts: Array<{ readonly order: number; readonly data: string }> = [];
	let seq = 0;
	for (const cmd of commands) {
		for (const match of cmd.matchAll(pattern)) {
			const partIdx = match[2] !== undefined ? Number(match[2]) : seq++;
			parts.push({ order: partIdx, data: match[1] ?? "" });
		}
	}
	parts.sort((a, b) => a.order - b.order);
	const b64 = parts.map((p) => p.data).join("");
	return gunzipSync(Buffer.from(b64, "base64")).toString("utf8");
}

function crc32(data: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of data) {
		crc ^= byte;
		for (let i = 0; i < 8; i += 1) {
			crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, body: Buffer): Buffer {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(body.byteLength, 0);
	head.write(type, 4, "ascii");
	const tail = Buffer.alloc(4);
	tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
	return Buffer.concat([head, body, tail]);
}

function makeValidPng(): Buffer {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(2, 0);
	ihdr.writeUInt32BE(2, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	const raw = Buffer.alloc((1 + 2 * 4) * 2, 0xff);
	raw[0] = 0;
	raw[9] = 0;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw)),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

const VALID_PNG = makeValidPng();

function makeValidGlb(): Buffer {
	const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0.5, 1, 0]);
	const indices = new Uint16Array([0, 1, 2, 0]);
	const posBytes = Buffer.from(positions.buffer);
	const idxBytes = Buffer.from(indices.buffer);
	const binRaw = Buffer.concat([posBytes, idxBytes]);
	const binPad = (4 - (binRaw.byteLength % 4)) % 4;
	const binChunk = Buffer.concat([binRaw, Buffer.alloc(binPad)]);
	const gltf = {
		asset: { version: "2.0" },
		scene: 0,
		scenes: [{ nodes: [0] }],
		nodes: [{ name: "Band", mesh: 0 }],
		materials: [
			{
				name: "band_fabric",
				pbrMetallicRoughness: { baseColorFactor: [0.6, 0.55, 0.5, 1], roughnessFactor: 0.7 },
			},
		],
		meshes: [
			{
				primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }],
			},
		],
		buffers: [{ byteLength: binChunk.byteLength }],
		bufferViews: [
			{ buffer: 0, byteOffset: 0, byteLength: posBytes.byteLength },
			{ buffer: 0, byteOffset: posBytes.byteLength, byteLength: 6 },
		],
		accessors: [
			{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] },
			{ bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
		],
	};
	const jsonRaw = Buffer.from(JSON.stringify(gltf), "utf8");
	const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
	const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);
	const totalLen = 12 + 8 + jsonChunk.byteLength + 8 + binChunk.byteLength;
	const header = Buffer.alloc(12);
	header.write("glTF", 0, "ascii");
	header.writeUInt32LE(2, 4);
	header.writeUInt32LE(totalLen, 8);
	const jHead = Buffer.alloc(8);
	jHead.writeUInt32LE(jsonChunk.byteLength, 0);
	jHead.writeUInt32LE(0x4e4f534a, 4);
	const bHead = Buffer.alloc(8);
	bHead.writeUInt32LE(binChunk.byteLength, 0);
	bHead.writeUInt32LE(0x004e4942, 4);
	return Buffer.concat([header, jHead, jsonChunk, bHead, binChunk]);
}

const VALID_GLB = makeValidGlb();

const CONTEXT: CloudToolContext = {
	companyId: "11111111-1111-4111-8111-111111111111",
	runId: "22222222-2222-4222-8222-222222222222",
	callId: "call-1",
	argumentSha256: "0".repeat(64),
	signal: new AbortController().signal,
};

function makeReceipt(commandId: string, inputSha256: string, output: string, exitCode = 0): CloudCodingCommandReceipt {
	const buf = Buffer.from(output, "utf8");
	const head = buf.subarray(0, 65536).toString("utf8");
	const headBytes = Buffer.byteLength(head, "utf8");
	return {
		schema: "qorpera.coding-command-result/v2",
		workerId: "33333333-3333-4333-8333-333333333333",
		commandId,
		inputSha256,
		state: exitCode === 0 ? "succeeded" : "failed",
		exitCode,
		output: head,
		log: {
			offset: 0,
			nextOffset: headBytes,
			totalBytes: buf.byteLength,
			limitBytes: 16 * 1024 * 1024,
			limitReached: false,
		},
		truncated: headBytes < buf.byteLength,
	};
}

function makeShellMachine(
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
	recordedCommands?: string[],
): StudioChatGptVoiceMachine {
	let seq = 0;
	const receipts = new Map<string, CloudCodingCommandReceipt>();
	const rawOutputs = new Map<string, string>();
	const identity: StudioChatGptVoiceMachine["identity"] = {
		companyId: CONTEXT.companyId,
		environmentId: "11111111-1111-4111-8111-111111111112",
		runId: CONTEXT.runId,
		jobId: "55555555-5555-4555-8555-555555555555",
		runnerId: "66666666-6666-4666-8666-666666666666",
		assignmentId: "77777777-7777-4777-8777-777777777777",
		leaseId: "88888888-8888-4888-8888-888888888888",
		computeIdentityId: "99999999-9999-4999-8999-999999999999",
		staffAgentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
		staffVersion: 1,
		sessionId: null,
		requesterUserId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
		sponsorUserId: null,
		sponsorBindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
		sponsorVersion: 1,
		providerConnectionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4",
		providerConnectionVersion: 1,
		audienceKind: "company",
		audienceUserId: null,
		runtimeBundleId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5",
		runtimeBundleSha256: "a".repeat(64),
		reasoningEffort: "medium",
		reasoningPolicySha256: "b".repeat(64),
		provider: "openai",
		nativeHarness: "codex-cli",
		model: "gpt-6.1-sol",
	};
	return {
		scope: {
			workerId: "33333333-3333-4333-8333-333333333333",
			vmId: "44444444-4444-4444-8444-444444444444",
			requestId: "44444444-4444-4444-8444-444444444445",
			turn: 1,
		},
		identity,
		operations: {
			async execute(req) {
				const id = `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
				const sha = createHash("sha256").update(JSON.stringify(req.operation.arguments)).digest("hex");
				const result = await req.perform(req.operation, {
					identity,
					receiptId: id,
					inputSha256: sha,
					idempotencyKey: req.operation.logicalOperationKey,
					signal: req.signal,
				});
				return result.content;
			},
		},
		gateway: {
			async authorize() {
				return undefined;
			},
			async start(_scope, request) {
				const cmdBytes = Buffer.byteLength(request.command, "utf8");
				if (cmdBytes > 16_384) {
					throw new Error(`Command exceeded 16384-byte coding gateway limit (${cmdBytes} bytes)`);
				}
				recordedCommands?.push(request.command);
				let stdout = "";
				let exitCode = 0;
				try {
					stdout = execFileSync("/bin/sh", ["-c", request.command], {
						cwd,
						env,
						encoding: "utf8",
						maxBuffer: 20 * 1024 * 1024,
					});
				} catch (error) {
					const err = error as { status?: number; stdout?: string };
					exitCode = typeof err.status === "number" ? err.status : 1;
					stdout = typeof err.stdout === "string" ? err.stdout : "";
				}
				const receipt = makeReceipt(request.commandId, request.inputSha256, stdout, exitCode);
				receipts.set(request.commandId, receipt);
				rawOutputs.set(request.commandId, stdout);
				return receipt;
			},
			async read(_scope, request) {
				const full = receipts.get(request.commandId)!;
				const fullOut = rawOutputs.get(request.commandId) ?? full.output;
				const buf = Buffer.from(fullOut, "utf8");
				const offset = request.offset ?? 0;
				const limit = request.limit ?? 65536;
				const slice = buf.subarray(offset, offset + limit).toString("utf8");
				const nextOffset = offset + Buffer.byteLength(slice, "utf8");
				return {
					...full,
					output: slice,
					log: {
						offset,
						nextOffset,
						totalBytes: buf.byteLength,
						limitBytes: 16 * 1024 * 1024,
						limitReached: false,
					},
					truncated: nextOffset < buf.byteLength,
				};
			},
			async cancel(_scope, commandId) {
				return receipts.get(commandId) ?? makeReceipt(commandId, "0".repeat(64), "", 1);
			},
		},
	};
}

function writeFakeChromium(
	dir: string,
	scrollHeight = 2200,
	evalPayload?: {
		readonly scrollHeight: number;
		readonly brokenImages?: readonly string[];
		readonly stage3dErrors?: readonly string[];
	},
	fetchPaths?: readonly string[],
	fetchOutFile?: string,
): string {
	const fakeChrome = join(dir, "fake-chromium.mjs");
	const evalValue = evalPayload ?? scrollHeight;
	writeFileSync(
		fakeChrome,
		[
			"#!/usr/bin/env node",
			'import http from "node:http";',
			'import fs from "node:fs";',
			'import { createHash } from "node:crypto";',
			`const PNG_B64 = ${JSON.stringify(VALID_PNG.toString("base64"))};`,
			`const EVAL_VAL = ${JSON.stringify(evalValue)};`,
			`const FETCH_PATHS = ${JSON.stringify(fetchPaths ?? [])};`,
			`const FETCH_OUT = ${JSON.stringify(fetchOutFile ?? "")};`,
			"const server = http.createServer((req, res) => {",
			'  if (req.url === "/json/list") {',
			"    const port = server.address().port;",
			'    res.writeHead(200, { "Content-Type": "application/json" });',
			'    res.end(JSON.stringify([{ type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:" + port + "/devtools/page/1" }]));',
			"    return;",
			"  }",
			"  res.writeHead(404); res.end();",
			"});",
			'server.on("upgrade", (req, socket) => {',
			'  const key = req.headers["sec-websocket-key"];',
			'  const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");',
			'  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");',
			"  let buf = Buffer.alloc(0);",
			"  const sendFrame = (obj) => {",
			'    const payload = Buffer.from(JSON.stringify(obj), "utf8");',
			"    const header = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);",
			"    socket.write(Buffer.concat([header, payload]));",
			"  };",
			'  socket.on("data", (chunk) => {',
			"    buf = Buffer.concat([buf, chunk]);",
			"    while (buf.length >= 2) {",
			"      let len = buf[1] & 127, offset = 2;",
			"      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4; }",
			"      const masked = (buf[1] & 128) !== 0;",
			"      if (buf.length < offset + (masked ? 4 : 0) + len) return;",
			"      let payload = buf.subarray(offset + (masked ? 4 : 0), offset + (masked ? 4 : 0) + len);",
			"      if (masked) { const mask = buf.subarray(offset, offset + 4); payload = Buffer.from(payload.map((b, i) => b ^ mask[i & 3])); }",
			"      buf = buf.subarray(offset + (masked ? 4 : 0) + len);",
			"      if ((chunk[0] & 0x0f) === 8) { socket.end(); return; }",
			'      const msg = JSON.parse(payload.toString("utf8"));',
			'      if (msg.method === "Page.navigate") {',
			"        const navUrl = msg.params && msg.params.url;",
			"        void (async () => {",
			"          if (navUrl && FETCH_PATHS.length > 0) {",
			"            const origin = new URL(navUrl).origin;",
			"            const results = {};",
			"            for (const p of FETCH_PATHS) {",
			"              const r = await fetch(origin + p);",
			"              const b = Buffer.from(await r.arrayBuffer());",
			'              results[p] = { status: r.status, sha256: createHash("sha256").update(b).digest("hex"), bytes: b.byteLength };',
			"            }",
			"            if (FETCH_OUT) fs.writeFileSync(FETCH_OUT, JSON.stringify(results));",
			"          }",
			"          sendFrame({ id: msg.id, result: {} });",
			'          sendFrame({ method: "Page.loadEventFired", params: {} });',
			"        })();",
			"      }",
			'      else if (msg.method === "Runtime.evaluate") sendFrame({ id: msg.id, result: { result: { value: EVAL_VAL } } });',
			'      else if (msg.method === "Page.captureScreenshot") sendFrame({ id: msg.id, result: { data: PNG_B64 } });',
			"      else sendFrame({ id: msg.id, result: {} });",
			"    }",
			"  });",
			"});",
			'server.listen(0, "127.0.0.1", () => {',
			'  process.stderr.write("DevTools listening on ws://127.0.0.1:" + server.address().port + "/devtools/browser/1\\n");',
			"});",
			"setTimeout(() => process.exit(0), 15000);",
		].join("\n"),
		{ mode: 0o755 },
	);
	return fakeChrome;
}

describe("Studio visual inspect & draw tools", () => {
	it("registers inspect_surface, stage_surface_artifact, and compose_surface_layout in observability and action review", () => {
		expect(CLOUD_RUNTIME_TOOL_OPERATIONS).toContain("inspect_surface");
		expect(CLOUD_RUNTIME_TOOL_OPERATIONS).toContain("stage_surface_artifact");
		expect(CLOUD_RUNTIME_TOOL_OPERATIONS).toContain("compose_surface_layout");
		expect(cloudActionEffect({ name: "inspect_surface", source: "runtime" }, {})).toBe("read");
		expect(cloudActionEffect({ name: "stage_surface_artifact", source: "runtime" }, {})).toBe("internal");
		expect(cloudActionEffect({ name: "compose_surface_layout", source: "runtime" }, {})).toBe("internal");
	});

	it("compose_surface_layout applies tab and block mutations, validates strictly, and stages layout.json", async () => {
		let stagedLayout = "";
		const surfacePatch: SurfacePatchToolPort = {
			async stageSurfacePatch(_sessionId, req) {
				const op = req.ops[0];
				if (op?.op === "write_text") stagedLayout = op.content;
				return { changeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", seq: 1, openChangeCount: 1 };
			},
		};
		const tool = createComposeSurfaceLayoutTool({
			sessionId: "44444444-4444-4444-8444-444444444444",
			starter: "custom",
			readCurrentLayoutText: async () => null,
			surfacePatch,
		});
		const result = await tool.execute(
			{
				title: "Add KPI charts tab",
				summary: "Added Metrics tab with ARR bar chart and moved it first.",
				operations: [
					{ op: "add_tab", tab: { id: "metrics", title: "Metrics", blocks: [] } },
					{
						op: "add_block",
						tabId: "metrics",
						block: { type: "chart", id: "arr", from: "charts/arr.json", heading: "ARR" },
					},
					{ op: "rename_tab", tabId: "overview", title: "Home" },
					{ op: "reorder_tabs", tabIds: ["metrics", "overview", "reports"] },
				],
			},
			CONTEXT,
		);
		expect(result.kind).toBe("text");
		const payload = JSON.parse(result.kind === "text" ? result.value : "{}") as Record<string, JsonValue>;
		expect(payload.schema).toBe(STUDIO_COMPOSE_LAYOUT_SCHEMA);
		expect(payload.ok).toBe(true);
		const parsed = parseSurfaceLayout(JSON.parse(stagedLayout));
		expect(parsed.tabs.map((t) => `${t.id}:${t.title}`)).toEqual([
			"metrics:Metrics",
			"overview:Home",
			"reports:Reports",
		]);
		expect(parsed.tabs[0]?.blocks[0]).toEqual({
			type: "chart",
			id: "arr",
			from: "charts/arr.json",
			heading: "ARR",
		});

		await expect(
			tool.execute(
				{ operations: [{ op: "add_block", tabId: "overview", block: { type: "nonexistent" } }] },
				CONTEXT,
			),
		).rejects.toBeInstanceOf(CloudToolRefusal);
	});

	it("compose_surface_layout keeps the layout's colours on every compose and changes them only with set_colors", async () => {
		let staged = "";
		let current: string | null = null;
		const tool = createComposeSurfaceLayoutTool({
			sessionId: "44444444-4444-4444-8444-444444444444",
			starter: "analytics",
			readCurrentLayoutText: async () => current,
			surfacePatch: {
				async stageSurfacePatch(_sessionId, req) {
					const op = req.ops[0];
					if (op?.op === "write_text") staged = op.content;
					return { changeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", seq: 1, openChangeCount: 1 };
				},
			},
		});
		const compose = async (operations: JsonValue[]) => {
			await tool.execute({ operations }, CONTEXT);
			current = staged;
			return parseSurfaceLayout(JSON.parse(staged));
		};
		expect((await compose([{ op: "rename_tab", tabId: "now", title: "Today" }])).colors).toEqual({
			preset: "company",
		});
		expect((await compose([{ op: "set_colors", colors: { preset: "bright", down: "#b5543c" } }])).colors).toEqual({
			preset: "bright",
			down: "#b5543c",
		});
		expect((await compose([{ op: "remove_tab", tabId: "visitors" }])).colors).toEqual({
			preset: "bright",
			down: "#b5543c",
		});
		expect(await compose([{ op: "set_colors", colors: null }])).not.toHaveProperty("colors");
		await expect(
			tool.execute({ operations: [{ op: "set_colors", colors: { preset: "loud" } }] }, CONTEXT),
		).rejects.toThrow("operations[0].colors.preset must be one of company, one-colour, calm, bright");
		expect(tool.description).toContain("set_colors {op,colors} replaces them");
	});

	it("stage_surface_artifact validates paths, reads PNG from coding machine, stages binary, and returns inline image", async () => {
		const dir = mkdtempSync(join(tmpdir(), "qorpera-art-test-"));
		try {
			const pngRel = "chart.png";
			writeFileSync(join(dir, pngRel), VALID_PNG);
			const svgRel = "diagram.svg";
			writeFileSync(
				join(dir, svgRel),
				'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
			);
			symlinkSync("/etc/hosts", join(dir, "escape.png"));

			expect(() => normalizeArtifactSourcePath("/etc/passwd")).toThrow(CloudToolArgumentRefusal);
			expect(() => normalizeArtifactDestPath("layout.json", "surfaces/strategy", "image/png")).toThrow(
				CloudToolArgumentRefusal,
			);
			expect(normalizeArtifactSourcePath("/tmp/foo.png")).toEqual({ sourcePath: "/tmp/foo.png", ext: ".png" });
			expect(validateArtifactBytes(VALID_PNG, ".png")).toBeNull();
			expect(validateArtifactBytes(Buffer.from("not-a-png"), ".png")).toBeTruthy();
			expect(decodeArtifactOutput("garbage")).toBeNull();

			const stagedRefs: StudioBinaryRef[] = [];
			const stagedOps: unknown[] = [];
			const tool = createStageSurfaceArtifactTool({
				sessionId: "44444444-4444-4444-8444-444444444444",
				folderRoot: "surfaces/strategy",
				machine: makeShellMachine(dir),
				stageBytes: async (bytes, mediaType) => {
					const sha = createHash("sha256").update(bytes).digest("hex");
					const ref: StudioBinaryRef = {
						manifestSha256: sha,
						fileSha256: sha,
						bytes: bytes.byteLength,
						mediaType,
					};
					stagedRefs.push(ref);
					return ref;
				},
				surfacePatch: {
					async stageSurfacePatch(_sid, req) {
						stagedOps.push(...req.ops);
						return {
							changeId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
							seq: stagedOps.length,
							openChangeCount: 1,
						};
					},
				},
				pollMs: 10,
			});

			const pngRes = await tool.execute({ sourcePath: pngRel, destPath: "visuals/chart.png" }, CONTEXT);
			expect(pngRes.kind).toBe("json");
			if (pngRes.kind === "json") {
				const value = pngRes.value as Record<string, JsonValue>;
				expect(value.schema).toBe(STUDIO_STAGE_ARTIFACT_SCHEMA);
				expect(value.kind).toBe("artifact_image");
				expect(value.path).toBe("visuals/chart.png");
				expect(pngRes.image?.sha256).toBe(value.imageSha256);
				expect(pngRes.image?.png.byteLength).toBeGreaterThan(0);
			}
			expect(stagedRefs).toHaveLength(1);

			const svgRes = await tool.execute({ sourcePath: svgRel, destPath: "visuals/diagram.svg" }, CONTEXT);
			expect(svgRes.kind).toBe("text");
			expect(
				stagedOps.some(
					(op) =>
						(op as { op?: string; path?: string }).op === "write_text" &&
						(op as { path?: string }).path === "visuals/diagram.svg",
				),
			).toBe(true);

			await expect(
				tool.execute({ sourcePath: "escape.png", destPath: "visuals/escape.png" }, CONTEXT),
			).rejects.toBeInstanceOf(CloudToolRefusal);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("compose_surface_layout refuses with LAYOUT_READ_FAILED when reading layout.json fails and never overwrites with starter", async () => {
		let stagedCalls = 0;
		const tool = createComposeSurfaceLayoutTool({
			sessionId: "44444444-4444-4444-8444-444444444444",
			starter: "strategy",
			readCurrentLayoutText: async () => {
				throw new Error("folder service temporarily unavailable");
			},
			surfacePatch: {
				async stageSurfacePatch() {
					stagedCalls += 1;
					return { changeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", seq: 1, openChangeCount: 1 };
				},
			},
		});
		await expect(
			tool.execute({ operations: [{ op: "rename_tab", tabId: "plan", title: "Plan" }] }, CONTEXT),
		).rejects.toThrow("LAYOUT_READ_FAILED");
		expect(stagedCalls).toBe(0);
	});

	it("shares follow-up change targeting and staged layout state across compose_surface_layout, stage_surface_artifact, and stage_surface_patch", async () => {
		const dir = mkdtempSync(join(tmpdir(), "qorpera-tracker-test-"));
		try {
			writeFileSync(join(dir, "hero.png"), VALID_PNG);
			const changeA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
			const changeB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
			const calls: { readonly changeId?: string | null; readonly ops: readonly unknown[] }[] = [];
			const surfacePatch: SurfacePatchToolPort = {
				async stageSurfacePatch(_sid, req) {
					calls.push({ changeId: req.changeId ?? null, ops: req.ops });
					return {
						changeId: req.changeId ?? "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
						seq: calls.length,
						openChangeCount: 2,
						updated: Boolean(req.changeId),
					};
				},
			};
			const openChanges = [
				{
					changeId: changeA,
					seq: 1,
					status: "open",
					title: "First change",
					summary: "First",
					kind: "folder_patch",
					actionKind: null,
					parentSha: null,
					headSha: null,
					affectedPaths: ["layout.json"],
					previewBaseChangeIds: [],
					patchManifest: null,
					baseFiles: null,
				},
				{
					changeId: changeB,
					seq: 2,
					status: "open",
					title: "Second change",
					summary: "Second",
					kind: "folder_patch",
					actionKind: null,
					parentSha: null,
					headSha: null,
					affectedPaths: ["charts/arr.json"],
					previewBaseChangeIds: [],
					patchManifest: null,
					baseFiles: null,
				},
			];

			const ambiguousTracker = createSurfacePatchSessionTracker({
				openChanges,
				replyChangeId: null,
				folderRoot: "surfaces/strategy",
			});
			const ambiguousCompose = createComposeSurfaceLayoutTool({
				sessionId: "44444444-4444-4444-8444-444444444444",
				starter: "custom",
				readCurrentLayoutText: async () => null,
				surfacePatch,
				patchTracker: ambiguousTracker,
			});
			const ambiguousArtifact = createStageSurfaceArtifactTool({
				sessionId: "44444444-4444-4444-8444-444444444444",
				folderRoot: "surfaces/strategy",
				machine: makeShellMachine(dir),
				stageBytes: async (bytes, mediaType) => {
					const sha = createHash("sha256").update(bytes).digest("hex");
					return { manifestSha256: sha, fileSha256: sha, bytes: bytes.byteLength, mediaType };
				},
				surfacePatch,
				patchTracker: ambiguousTracker,
				pollMs: 10,
			});
			expect(() =>
				ambiguousCompose.parseArguments({ operations: [{ op: "rename_tab", tabId: "overview", title: "Home" }] }),
			).toThrow(CloudToolArgumentRefusal);
			expect(() =>
				ambiguousArtifact.parseArguments({ sourcePath: "hero.png", destPath: "visuals/hero.png" }),
			).toThrow(CloudToolArgumentRefusal);

			const replyTracker = createSurfacePatchSessionTracker({
				openChanges,
				replyChangeId: changeA,
				folderRoot: "surfaces/strategy",
			});
			const composeTool = createComposeSurfaceLayoutTool({
				sessionId: "44444444-4444-4444-8444-444444444444",
				starter: "custom",
				readCurrentLayoutText: async () => null,
				surfacePatch,
				patchTracker: replyTracker,
			});
			const artifactTool = createStageSurfaceArtifactTool({
				sessionId: "44444444-4444-4444-8444-444444444444",
				folderRoot: "surfaces/strategy",
				machine: makeShellMachine(dir),
				stageBytes: async (bytes, mediaType) => {
					const sha = createHash("sha256").update(bytes).digest("hex");
					return { manifestSha256: sha, fileSha256: sha, bytes: bytes.byteLength, mediaType };
				},
				surfacePatch,
				patchTracker: replyTracker,
				pollMs: 10,
			});
			const patchTool = createStageSurfacePatchTool(
				"44444444-4444-4444-8444-444444444444",
				surfacePatch,
				{
					folderRoot: "surfaces/strategy",
					waitingOps: [],
					readLayout: async () => null,
				},
				{ openChanges, replyChangeId: changeA, deferSessionCompletion: true, tracker: replyTracker },
			);

			await composeTool.execute(
				{
					operations: [
						{
							op: "add_tab",
							tab: {
								id: "metrics",
								title: "Metrics",
								blocks: [{ type: "artifacts", heading: "Visuals" }],
							},
						},
					],
				},
				CONTEXT,
			);
			expect(calls[0]?.changeId).toBe(changeA);

			await artifactTool.execute({ sourcePath: "hero.png", destPath: "visuals/hero.png", createNew: true }, CONTEXT);
			expect(calls[1]?.changeId).toBeNull();

			const parsedPatch = patchTool.parseArguments({
				title: "Merge layout",
				summary: "Merge extra metadata into layout",
				changeId: changeA,
				ops: [{ op: "merge_json", path: "layout.json", patch: { schema: SURFACE_LAYOUT_SCHEMA } }],
			});
			await expect(patchTool.prepare?.(parsedPatch, CONTEXT)).resolves.toBeDefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("previews the Strategy starter's Research tab as the page draws it: themes with their posts, newest post first", () => {
		const post = (report: Record<string, unknown>) => JSON.stringify(report);
		const library = JSON.stringify({
			line: "What we have found out, and what we still have to.",
			themes: [{ name: "Hardware" }, { name: "Hair" }],
		});
		const snapshot = {
			surfaceTitle: "Strategy",
			folderRoot: "surfaces/strategy",
			starter: "strategy" as const,
			files: {
				"surfaces/strategy/research.json": library,
				"surfaces/strategy/research/band.report.json": post({
					headline: "Nothing on sale does what our band must",
					theme: "hardware",
					date: "2026-01-10",
				}),
				"surfaces/strategy/research/maker.report.json": post({
					title: "Our name makes us its maker",
					theme: "Hardware",
					date: "2026-01-12",
				}),
				"surfaces/strategy/research/prepay.report.json": post({
					headline: "No money before it ships",
					theme: "Selling",
					date: "2026-01-11",
				}),
				"surfaces/strategy/plan/old.report.json": post({ headline: "Where <299> kr goes", date: "November" }),
				"surfaces/strategy/research/unread.report.json": post({
					headline: "A post whose evidence does not read",
					theme: "Hardware",
					question: "Is this a research post?",
					date: "2026-01-13",
				}),
				"surfaces/strategy/research/untitled.report.json": post({ theme: "Hardware", date: "2026-01-14" }),
				"surfaces/strategy/research/notes.json": post({ headline: "Not a post" }),
				"surfaces/other/research/elsewhere.report.json": post({ headline: "Another interface's post" }),
			},
			binaries: {},
		};
		const rendered = renderStudioPreviewHtml({ snapshot, tabId: "research", theme: "light" });
		expect(rendered.renderedBlocks).toEqual([{ type: "library", heading: "Research", filled: true }]);
		expect(rendered.warnings).toEqual([]);
		expect(rendered.html).toContain('<p class="pv-sub">What we have found out, and what we still have to.</p>');
		expect([...rendered.html.matchAll(/<span class="pv-pill">([^<]*)<\/span>/g)].map((match) => match[1])).toEqual([
			"Hardware · 2 posts",
			"Hair · no post yet",
			"Selling · 1 post",
		]);
		expect(
			[...rendered.html.matchAll(/<article class="pv-card"><strong>([^<]*)<\/strong>/g)].map((match) => match[1]),
		).toEqual([
			"A post whose evidence does not read",
			"Our name makes us its maker",
			"No money before it ships",
			"Nothing on sale does what our band must",
			"Where &#60;299&#62; kr goes",
		]);

		const empty = renderStudioPreviewHtml({
			snapshot: { ...snapshot, files: {} },
			tabId: "research",
			theme: "light",
		});
		expect(empty.renderedBlocks).toEqual([{ type: "library", heading: "Research", filled: false }]);
		expect(empty.html).toContain("No research posts staged yet");
		const named = renderStudioPreviewHtml({
			snapshot: { ...snapshot, files: { "surfaces/strategy/research.json": library } },
			tabId: "research",
			theme: "light",
		});
		expect(named.renderedBlocks).toEqual([{ type: "library", heading: "Research", filled: false }]);
		expect(named.html).toContain("Hair · no post yet");
	});

	it("inspect_surface renders Studio preview HTML, bounds commands under 16KB even with 2MB PNGs, and reports scroll pagination", async () => {
		const dir = mkdtempSync(join(tmpdir(), "qorpera-inspect-test-"));
		try {
			const fakeChrome = writeFakeChromium(dir, 2200);
			const hugePng = Buffer.alloc(2 * 1024 * 1024, 0x42);
			VALID_PNG.copy(hugePng, 0);

			const snapshot = {
				surfaceTitle: "Strategy",
				folderRoot: "surfaces/strategy",
				starter: "strategy" as const,
				files: {
					"surfaces/strategy/layout.json": JSON.stringify({
						schema: SURFACE_LAYOUT_SCHEMA,
						tabs: [
							{
								id: "plan",
								title: "Grand plan",
								blocks: [
									{ type: "chart", id: "mrr", from: "charts/mrr.json", heading: "MRR" },
									{
										type: "brand_mark",
										from: "visuals/base-mark.png",
										grounds: ["light"],
										heading: "Base mark",
									},
									{ type: "module", id: "sim", from: "modules/sim", heading: "Interactive sim" },
									{ type: "artifacts", heading: "Visuals" },
								],
							},
						],
					}),
					"surfaces/strategy/charts/mrr.json": JSON.stringify({
						kind: "bar",
						title: "MRR",
						unit: "$",
						yAxisMin: 0,
						yAxisMax: 40000,
						categories: ["Q1", "Q2"],
						series: [
							{
								name: "Actual",
								color: "#2b6cb0",
								data: [12000, { value: 24000, color: "#0f7a55" }],
								markLine: [{ value: 30000, label: "Goal" }],
							},
						],
					}),
					"surfaces/strategy/visuals/logo.svg": '<svg><script>alert(1)</script><circle r="5"/></svg>',
					"surfaces/strategy/visuals/large-graph.svg": `<svg xmlns="http://www.w3.org/2000/svg">${"<path d='M0 0 L10 10'/>".repeat(15_000)}</svg>`,
					"surfaces/strategy/modules/sim/index.html": `<!doctype html><html><body>${"<div data-x='1'>row</div>".repeat(2_000)}</body></html>`,
				},
				binaries: {
					"surfaces/strategy/visuals/hero.png": { bytes: VALID_PNG, mediaType: "image/png" },
					"surfaces/strategy/visuals/huge.png": { bytes: hugePng, mediaType: "image/png" },
				},
				knownBinaries: {
					"surfaces/strategy/visuals/base-mark.png": {
						bytes: 4096,
						mediaType: "image/png",
						inCompanyMount: true,
					},
				},
			};

			const rendered = renderStudioPreviewHtml({ snapshot, theme: "dark" });
			expect(rendered.html).toContain('data-theme="dark"');
			expect(rendered.html).toContain("<svg viewBox=");
			expect(rendered.html).toContain('fill="#2b6cb0"');
			expect(rendered.html).toContain('fill="#0f7a55"');
			expect(rendered.html).toContain("$40.0k");
			expect(rendered.html).toContain("Goal · $30.0k");
			expect(rendered.html).not.toContain("<script>");
			expect(rendered.html).toContain("/company-asset/visuals/base-mark.png");
			expect(rendered.html).toContain("2048 KB");
			expect(rendered.html).toContain("SVG · ");
			expect(rendered.html).toContain("HTML MODULE · ");
			expect(rendered.html).not.toContain("srcdoc=");
			expect(Buffer.byteLength(rendered.html, "utf8")).toBeLessThan(256_000);
			expect(rendered.warnings).toEqual([]);
			expect(rendered.renderedBlocks.find((b) => b.type === "chart")?.filled).toBe(true);
			expect(rendered.renderedBlocks.find((b) => b.type === "brand_mark")?.filled).toBe(true);
			expect(rendered.renderedBlocks.find((b) => b.type === "module")?.filled).toBe(true);

			const commands: string[] = [];
			const tool = createInspectSurfaceTool({
				machine: makeShellMachine(dir, { ...process.env, QORPERA_INSPECT_CHROMIUM: fakeChrome }, commands),
				loadSnapshot: async () => snapshot,
				pollMs: 10,
			});

			const firstShot = await tool.execute({ tab: "plan", theme: "dark", viewport: "desktop" }, CONTEXT);
			expect(firstShot.kind).toBe("json");
			if (firstShot.kind === "json") {
				const value = firstShot.value as Record<string, JsonValue>;
				expect(value.schema).toBe(STUDIO_INSPECT_SURFACE_SCHEMA);
				expect(value.kind).toBe("surface_screenshot");
				expect(value.tab).toBe("plan");
				expect(value.theme).toBe("dark");
				expect(value.fullPage).toBe(false);
				expect(value.scrollY).toBe(0);
				expect(value.scrollHeight).toBe(2200);
				expect(value.hasMoreBelow).toBe(true);
				expect(firstShot.image?.sha256).toBe(value.imageSha256);
				expect(firstShot.image?.png.byteLength).toBeGreaterThan(0);
			}
			expect(commands.length).toBeLessThanOrEqual(6);

			const scrolledShot = await tool.execute({ tab: "plan", viewport: "desktop", scrollY: 1400 }, CONTEXT);
			expect(scrolledShot.kind).toBe("json");
			if (scrolledShot.kind === "json") {
				const value = scrolledShot.value as Record<string, JsonValue>;
				expect(value.scrollY).toBe(1400);
				expect(value.hasMoreBelow).toBe(false);
			}

			const fullShot = await tool.execute({ tab: "plan", viewport: "desktop", fullPage: true }, CONTEXT);
			expect(fullShot.kind).toBe("json");
			if (fullShot.kind === "json") {
				const value = fullShot.value as Record<string, JsonValue>;
				expect(value.fullPage).toBe(true);
				expect(value.scrollY).toBe(0);
			}

			await expect(tool.execute({ tab: "missing" }, CONTEXT)).rejects.toBeInstanceOf(CloudToolRefusal);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("prepareSurfaceCodingWorkspace merges Base, Preview overlay, and staged binaries while skipping option-group binaries and clearing text overwrites", async () => {
		const dir = mkdtempSync(join(tmpdir(), "qorpera-prep-surface-"));
		try {
			const fakeChrome = writeFakeChromium(dir, 900);
			writeFileSync(join(dir, "fresh.png"), VALID_PNG);
			writeFileSync(join(dir, "alt.png"), VALID_PNG);

			const baseMarkRef: StudioBinaryRef = {
				manifestSha256: "1".repeat(64),
				fileSha256: "2".repeat(64),
				bytes: 2048,
				mediaType: "image/png",
			};
			const baseFiles = new Map<string, string>([
				[
					"surfaces/strategy/layout.json",
					JSON.stringify({
						schema: SURFACE_LAYOUT_SCHEMA,
						tabs: [
							{
								id: "plan",
								title: "Plan",
								blocks: [
									{ type: "brand_mark", from: "visuals/base-mark.png", grounds: ["light"], heading: "Mark" },
									{ type: "artifacts", heading: "Visuals" },
								],
							},
						],
					}),
				],
			]);
			let failLayoutRead = false;
			const folder = {
				async list(parent: string | null) {
					if (parent === "surfaces/strategy") {
						return {
							entries: [
								{
									path: "surfaces/strategy/layout.json",
									kind: "file",
									file: { bytes: baseFiles.get("surfaces/strategy/layout.json")!.length },
								},
								{ path: "surfaces/strategy/visuals", kind: "folder", file: null },
							],
						};
					}
					if (parent === "surfaces/strategy/visuals") {
						return {
							entries: [
								{
									path: "surfaces/strategy/visuals/base-mark.png",
									kind: "file",
									file: baseMarkRef,
								},
							],
						};
					}
					return { entries: [] };
				},
				async readRange(entry: { readonly path: string }) {
					const text = baseFiles.get(entry.path);
					if (text !== undefined) return Buffer.from(text, "utf8");
					return VALID_PNG;
				},
				async readText(path: string) {
					if (failLayoutRead && path === "surfaces/strategy/layout.json") {
						throw new Error("rpc timeout");
					}
					const text = baseFiles.get(path);
					return text === undefined ? null : { text };
				},
			} as unknown as CloudCompanyFolderClient;

			const recordedCommands: string[] = [];
			const machine = makeShellMachine(
				dir,
				{ ...process.env, QORPERA_INSPECT_CHROMIUM: fakeChrome },
				recordedCommands,
			);
			const prepared = await prepareSurfaceCodingWorkspace({
				workspaceKind: "surface_folder",
				surfaceSession: {
					sessionId: "44444444-4444-4444-8444-444444444444",
					surfaceSlug: "strategy",
					surfaceTitle: "Strategy",
					surfaceKind: "strategy",
					briefMarkdown: null,
					folderRoot: "surfaces/strategy",
					sourceKind: "folder",
					stageBytes: async (bytes, mediaType) => {
						const sha = createHash("sha256").update(bytes).digest("hex");
						return { manifestSha256: sha, fileSha256: sha, bytes: bytes.byteLength, mediaType };
					},
					stageSurfacePatch: async () => ({
						changeId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
						seq: 1,
						openChangeCount: 1,
					}),
				},
				folder,
				isClaudeTurn: false,
				newDisk: false,
				signal: CONTEXT.signal,
			});

			const tools = prepared.buildTools(
				machine.identity,
				machine.operations as unknown as CloudNativeToolOperations,
				machine,
			);
			const byName = new Map(tools.map((t) => [t.name, t]));
			const stageArtifact = byName.get("stage_surface_artifact")!;
			const stagePatch = byName.get("stage_surface_patch")!;
			const composeLayout = byName.get("compose_surface_layout")!;
			const inspectSurface = byName.get("inspect_surface")!;

			await stageArtifact.execute(
				{ sourcePath: "alt.png", destPath: "visuals/option-only.png", optionGroup: "hero-dir" },
				CONTEXT,
			);
			await stageArtifact.execute({ sourcePath: "fresh.png", destPath: "visuals/fresh.png" }, CONTEXT);

			const parsedOverwrite = stagePatch.parseArguments({
				title: "Replace with SVG",
				summary: "Overwrite path with text",
				ops: [{ op: "write_text", path: "visuals/fresh.png", content: "replaced" }],
			});
			await stagePatch.prepare?.(parsedOverwrite, CONTEXT);
			await stagePatch.execute(parsedOverwrite, CONTEXT);

			recordedCommands.length = 0;
			const shot = await inspectSurface.execute({ tab: "plan" }, CONTEXT);
			expect(shot.kind).toBe("json");
			if (shot.kind === "json") {
				const val = shot.value as Record<string, JsonValue>;
				expect(val.warnings).toEqual([]);
			}
			const renderedHtml = extractUploadedGzipText(recordedCommands, "index.html.gz.b64");
			expect(renderedHtml).toContain("/company-asset/visuals/base-mark.png");
			expect(renderedHtml).not.toContain("option-only.png");
			expect(renderedHtml).not.toContain("data:image/png;base64,");

			failLayoutRead = true;
			await expect(
				composeLayout.execute({ operations: [{ op: "rename_tab", tabId: "plan", title: "Renamed" }] }, CONTEXT),
			).rejects.toThrow("LAYOUT_READ_FAILED");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("renders stage_3d GLB, swatch_row, type_specimen, live modules, optionGroup inspect_surface, and broken-image warnings", async () => {
		const dir = mkdtempSync(join(tmpdir(), "qorpera-inspect-3d-"));
		try {
			writeFileSync(join(dir, "band.glb"), VALID_GLB);

			const rendered3d = renderStudioPreviewHtml({
				snapshot: {
					surfaceTitle: "ThetaBands",
					folderRoot: "surfaces/thetabands",
					starter: "product",
					files: {
						"surfaces/thetabands/layout.json": JSON.stringify({
							schema: SURFACE_LAYOUT_SCHEMA,
							tabs: [
								{
									id: "overview",
									title: "Overview",
									blocks: [
										{ type: "stage_3d", model: "object.json" },
										{ type: "title", name: "overview.json#/name", line: "overview.json#/line" },
										{ type: "swatch_row", from: "overview.json#/colourways" },
										{ type: "type_specimen", from: "type.json" },
										{ type: "module", id: "fit", from: "modules/fit", heading: "Fit guide" },
									],
								},
							],
						}),
						"surfaces/thetabands/object.json": JSON.stringify({
							model: "models/band.glb",
							tint: ["band_fabric"],
							parts: [{ name: "Band", node: "Band" }],
						}),
						"surfaces/thetabands/overview.json": JSON.stringify({
							name: "ThetaBands Soft Core",
							line: "A soft EEG headband for meditation.",
							colourways: [
								{ name: "Sandstone", hex: "#c8b8a2" },
								{ name: "Night", hex: "#1f242c" },
							],
						}),
						"surfaces/thetabands/type.json": JSON.stringify({ Display: "Newsreader", Body: "Inter" }),
						"surfaces/thetabands/modules/fit/index.html": "<!doctype html><html><body>Fit module</body></html>",
					},
					binaries: {
						"surfaces/thetabands/models/band.glb": { bytes: VALID_GLB, mediaType: "model/gltf-binary" },
					},
					knownBinaries: {},
				},
				theme: "light",
				assetUrls: {
					"surfaces/thetabands/models/band.glb": "/staged-asset/models/band.glb",
					"surfaces/thetabands/modules/fit/index.html": "/staged/modules/fit/index.html",
				},
			});

			expect(rendered3d.html).toContain('data-glb-url="/staged-asset/models/band.glb"');
			expect(rendered3d.html).toContain('data-tint-hex="#c8b8a2"');
			expect(rendered3d.html).toContain('data-tint="[&#34;band_fabric&#34;]"');
			expect(rendered3d.html).toContain("Sandstone");
			expect(rendered3d.html).toContain("Newsreader");
			expect(rendered3d.html).toContain('<iframe class="pv-module"');
			expect(rendered3d.html).toContain('src="/staged/modules/fit/index.html"');
			expect(rendered3d.html).not.toContain("HTML MODULE ·");
			expect(rendered3d.html).toContain("renderStage");
			expect(rendered3d.warnings).toEqual([]);

			const renderedStandIn = renderStudioPreviewHtml({
				snapshot: {
					surfaceTitle: "ThetaBands",
					folderRoot: "surfaces/thetabands",
					starter: "product",
					files: {
						"surfaces/thetabands/layout.json": JSON.stringify({
							schema: SURFACE_LAYOUT_SCHEMA,
							tabs: [
								{ id: "overview", title: "Overview", blocks: [{ type: "stage_3d", model: "object.json" }] },
							],
						}),
						"surfaces/thetabands/object.json": JSON.stringify({ kind: "headband", dimensions: "180 x 35 mm" }),
					},
					binaries: {},
					knownBinaries: {},
				},
				theme: "light",
			});
			expect(renderedStandIn.html).toContain("Stand-in preview");
			expect(renderedStandIn.warnings.some((w) => w.includes("stand-in"))).toBe(true);

			const fakeChrome = writeFakeChromium(dir, 960, {
				scrollHeight: 960,
				brokenImages: ["/staged/pictures/missing.png"],
				stage3dErrors: ["glTF missing mesh"],
			});
			const recordedCommands: string[] = [];
			const recordedPatches: {
				readonly changeId?: string | null;
				readonly title: string;
				readonly summary: string;
			}[] = [];
			const optChangeId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
			const machine = makeShellMachine(
				dir,
				{ ...process.env, QORPERA_INSPECT_CHROMIUM: fakeChrome },
				recordedCommands,
			);
			const pictures = new CloudPictureChannel();
			pictures.attach(async () => ({ png: VALID_PNG, revisedPrompt: "Studio render", transparent: false }));
			const folder = {
				async list() {
					return { entries: [] };
				},
				async readRange() {
					return VALID_PNG;
				},
				async readText() {
					return null;
				},
			} as unknown as CloudCompanyFolderClient;

			const prepared = await prepareSurfaceCodingWorkspace({
				workspaceKind: "surface_folder",
				surfaceSession: {
					sessionId: "44444444-4444-4444-8444-444444444444",
					surfaceSlug: "thetabands",
					surfaceTitle: "ThetaBands",
					surfaceKind: "product",
					surfaceIcon: "product",
					surfaceIsGlobal: false,
					briefMarkdown: null,
					folderRoot: "surfaces/thetabands",
					sourceKind: "folder",
					stageBytes: async (bytes, mediaType) => {
						const sha = createHash("sha256").update(bytes).digest("hex");
						return { manifestSha256: sha, fileSha256: sha, bytes: bytes.byteLength, mediaType };
					},
					stageSurfacePatch: async (_sid, req) => {
						recordedPatches.push({ changeId: req.changeId, title: req.title, summary: req.summary });
						return {
							changeId: req.changeId ?? optChangeId,
							seq: recordedPatches.length,
							openChangeCount: 1,
							updated: Boolean(req.changeId),
						};
					},
				},
				folder,
				pictures,
				isClaudeTurn: false,
				newDisk: false,
				signal: CONTEXT.signal,
			});

			const tools = prepared.buildTools(
				machine.identity,
				machine.operations as unknown as CloudNativeToolOperations,
				machine,
			);
			const byName = new Map(tools.map((t) => [t.name, t]));
			const stagePatch = byName.get("stage_surface_patch")!;
			const stageArtifact = byName.get("stage_surface_artifact")!;
			const makePicture = byName.get("make_picture")!;
			const inspectSurface = byName.get("inspect_surface")!;

			const parsedOpt = stagePatch.parseArguments({
				title: "Soft Core Headband",
				summary: "All-soft braided knit band with recessed pod.",
				optionGroup: "band-concepts",
				optionGroupTitle: "Headband concepts",
				ops: [
					{
						op: "write_text",
						path: "specs.json",
						content: JSON.stringify({
							overview: { tagline: "Soft Core braided knit EEG band." },
							colorways: [{ name: "Sandstone", hex: "#c8b8a2" }],
						}),
					},
					{
						op: "write_text",
						path: "object.json",
						content: JSON.stringify({ model: "models/band.glb", parts: [{ name: "Band", node: "Band" }] }),
					},
				],
			});
			await stagePatch.prepare?.(parsedOpt, CONTEXT);
			await stagePatch.execute(parsedOpt, CONTEXT);

			await stageArtifact.execute(
				{ sourcePath: "band.glb", destPath: "models/band.glb", changeId: optChangeId },
				CONTEXT,
			);
			await makePicture.execute(
				makePicture.parseArguments({
					path: "pictures/soft-core-hero.png",
					prompt: "Studio render of Soft Core band.",
					changeId: optChangeId,
				}),
				CONTEXT,
			);

			expect(recordedPatches[1]).toEqual({
				changeId: optChangeId,
				title: "Soft Core Headband",
				summary: "All-soft braided knit band with recessed pod.",
			});
			expect(recordedPatches[2]).toEqual({
				changeId: optChangeId,
				title: "Soft Core Headband",
				summary: "All-soft braided knit band with recessed pod.",
			});

			recordedCommands.length = 0;
			const defaultShot = await inspectSurface.execute({ tab: "overview" }, CONTEXT);
			expect(defaultShot.kind).toBe("json");
			const defaultHtml = extractUploadedGzipText(recordedCommands, "index.html.gz.b64");
			expect(defaultHtml).not.toContain("soft-core-hero.png");
			expect(defaultHtml).not.toContain("models/band.glb");

			recordedCommands.length = 0;
			const optionShot = await inspectSurface.execute({ tab: "overview", changeId: optChangeId }, CONTEXT);
			expect(optionShot.kind).toBe("json");
			if (optionShot.kind === "json") {
				const val = optionShot.value as Record<string, JsonValue>;
				const warns = val.warnings as string[];
				expect(warns.some((w) => w.includes("Broken images detected (1): /staged/pictures/missing.png"))).toBe(
					true,
				);
				expect(warns.some((w) => w.includes("3D stage render failed: glTF missing mesh"))).toBe(true);
			}
			const optionHtml = extractUploadedGzipText(recordedCommands, "index.html.gz.b64");
			expect(optionHtml).toContain("Soft Core");
			expect(optionHtml).toContain('data-glb-url="/staged-asset/models/band.glb"');
			expect(optionHtml).toContain("/staged/pictures/soft-core-hero.png");

			const stagedJson = JSON.parse(extractUploadedGzipText(recordedCommands, "staged.json.gz.b64")) as {
				files: Record<string, { b64?: string; text?: string }>;
				local: Record<string, { src: string; sha256: string }>;
			};
			expect(stagedJson.local["models/band.glb"]).toEqual({
				src: "band.glb",
				sha256: createHash("sha256").update(VALID_GLB).digest("hex"),
			});
			expect((stagedJson.files["pictures/soft-core-hero.png"]?.b64 ?? "").length).toBeGreaterThan(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("clears stale local assets on make_picture overwrite, checks disk sha-256, respects replaceAll, gates make_picture instructions, and validates same-turn option layout follow-ups", async () => {
		const dir = mkdtempSync(join(tmpdir(), "qorpera-review-fixes-"));
		try {
			const altPng = Buffer.from(VALID_PNG);
			const makeColorPng = (r: number, g: number, b: number): Buffer => {
				const ihdr = Buffer.alloc(13);
				ihdr.writeUInt32BE(2, 0);
				ihdr.writeUInt32BE(2, 4);
				ihdr[8] = 8;
				ihdr[9] = 6;
				const raw = Buffer.alloc((1 + 2 * 4) * 2, 0xff);
				raw[0] = 0;
				raw[9] = 0;
				for (const off of [1, 5, 10, 14]) {
					raw[off] = r;
					raw[off + 1] = g;
					raw[off + 2] = b;
				}
				return Buffer.concat([
					Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
					pngChunk("IHDR", ihdr),
					pngChunk("IDAT", deflateSync(raw)),
					pngChunk("IEND", Buffer.alloc(0)),
				]);
			};
			const blenderPng = makeColorPng(10, 20, 30);
			const generatedPng = makeColorPng(200, 100, 50);
			const mutatedPng = makeColorPng(1, 2, 3);
			const largeGlb = Buffer.concat([VALID_GLB, Buffer.alloc(160_000, 0)]);
			largeGlb.writeUInt32LE(largeGlb.byteLength, 8);
			writeFileSync(join(dir, "hero.png"), blenderPng);
			writeFileSync(join(dir, "large.glb"), largeGlb);
			const fetchOut = join(dir, "fetches.json");
			const fakeChrome = writeFakeChromium(
				dir,
				900,
				undefined,
				["/staged-asset/renders/hero.png", "/staged-asset/models/large.glb"],
				fetchOut,
			);
			const folder = {
				async list() {
					return { entries: [] };
				},
				async readRange() {
					return altPng;
				},
				async readText() {
					return null;
				},
			} as unknown as CloudCompanyFolderClient;

			const withoutPics = await prepareSurfaceCodingWorkspace({
				workspaceKind: "surface_folder",
				surfaceSession: {
					sessionId: "44444444-4444-4444-8444-444444444444",
					surfaceSlug: "thetabands",
					surfaceTitle: "ThetaBands",
					surfaceKind: "product",
					surfaceIcon: "product",
					surfaceIsGlobal: false,
					briefMarkdown: null,
					folderRoot: "surfaces/thetabands",
					sourceKind: "folder",
					stageSurfacePatch: async () => ({
						changeId: "11111111-1111-4111-8111-111111111119",
						seq: 1,
						openChangeCount: 1,
					}),
				},
				folder,
				isClaudeTurn: true,
				newDisk: false,
				signal: CONTEXT.signal,
			});
			expect(withoutPics.instructions).not.toContain("make_picture");
			expect(withoutPics.claudeSystemNote).not.toContain("make_picture");

			const priorOptId = "12121212-1212-4121-8121-121212121212";
			const optBId = "34343434-3434-4343-8343-343434343434";
			const sameTurnOptId = "56565656-5656-4565-8565-565656565656";
			let nextOptSeq = 0;
			const recordedCommands: string[] = [];
			const machine = makeShellMachine(
				dir,
				{ ...process.env, QORPERA_INSPECT_CHROMIUM: fakeChrome },
				recordedCommands,
			);
			const pictures = new CloudPictureChannel();
			pictures.attach(async () => ({ png: generatedPng, revisedPrompt: "Studio render", transparent: false }));
			const prepared = await prepareSurfaceCodingWorkspace({
				workspaceKind: "surface_folder",
				surfaceSession: {
					sessionId: "44444444-4444-4444-8444-444444444444",
					surfaceSlug: "thetabands",
					surfaceTitle: "ThetaBands",
					surfaceKind: "product",
					surfaceIcon: "product",
					surfaceIsGlobal: false,
					briefMarkdown: null,
					folderRoot: "surfaces/thetabands",
					sourceKind: "folder",
					openLayoutOps: [],
					sessionOpenChanges: [
						{
							changeId: priorOptId,
							seq: 1,
							status: "open",
							title: "Prior option",
							summary: "Earlier variant",
							kind: "folder_patch",
							actionKind: null,
							parentSha: null,
							headSha: null,
							optionGroupKey: "concepts",
							affectedPaths: ["renders/hero.png", "specs.json"],
							previewBaseChangeIds: [],
							patchManifest: [
								{
									op: "write_file",
									path: "renders/hero.png",
									file: {
										manifestSha256: "9".repeat(64),
										fileSha256: "8".repeat(64),
										bytes: 4096,
										mediaType: "image/png",
									},
								},
								{
									op: "write_text",
									path: "specs.json",
									content: JSON.stringify({ overview: { tagline: "OLD_REPLACED_TAGLINE" } }),
								},
							],
							baseFiles: null,
						},
					],
					stageBytes: async (bytes, mediaType) => {
						const sha = createHash("sha256").update(bytes).digest("hex");
						return { manifestSha256: sha, fileSha256: sha, bytes: bytes.byteLength, mediaType };
					},
					stageSurfacePatch: async (_sid, req) => {
						nextOptSeq += 1;
						const changeId =
							req.changeId ??
							(req.optionGroup === "concepts"
								? optBId
								: req.optionGroup === "layout-opts"
									? sameTurnOptId
									: "99999999-9999-4999-8999-999999999999");
						return { changeId, seq: nextOptSeq, openChangeCount: 2, updated: Boolean(req.changeId) };
					},
				},
				folder,
				pictures,
				isClaudeTurn: false,
				newDisk: false,
				signal: CONTEXT.signal,
			});

			const tools = prepared.buildTools(
				machine.identity,
				machine.operations as unknown as CloudNativeToolOperations,
				machine,
			);
			const byName = new Map(tools.map((t) => [t.name, t]));
			const stageArtifact = byName.get("stage_surface_artifact")!;
			const stagePatch = byName.get("stage_surface_patch")!;
			const makePicture = byName.get("make_picture")!;
			const inspectSurface = byName.get("inspect_surface")!;

			await stageArtifact.execute(
				{ sourcePath: "hero.png", destPath: "renders/hero.png", createNew: true },
				CONTEXT,
			);
			await stageArtifact.execute(
				{ sourcePath: "large.glb", destPath: "models/large.glb", createNew: true },
				CONTEXT,
			);

			writeFileSync(join(dir, "hero.png"), mutatedPng);
			writeFileSync(join(dir, "large.glb"), Buffer.concat([largeGlb.subarray(0, 16), Buffer.alloc(160_000, 7)]));
			const mutatedShot = await inspectSurface.execute({ tab: "overview" }, CONTEXT);
			expect(mutatedShot.kind).toBe("json");
			if (mutatedShot.kind === "json") {
				const warns = (mutatedShot.value as Record<string, JsonValue>).warnings as string[];
				expect(warns.some((w) => w.includes("models/large.glb") && w.includes("changed on disk"))).toBe(true);
			}
			const fetched = JSON.parse(execFileSync("cat", [fetchOut], { encoding: "utf8" })) as Record<
				string,
				{ status: number; sha256: string }
			>;
			expect(fetched["/staged-asset/renders/hero.png"]?.status).toBe(200);
			expect(fetched["/staged-asset/renders/hero.png"]?.sha256).toBe(
				createHash("sha256").update(blenderPng).digest("hex"),
			);
			expect(fetched["/staged-asset/models/large.glb"]?.status).toBe(404);

			await makePicture.execute(
				makePicture.parseArguments({
					path: "renders/hero.png",
					prompt: "Option B hero render",
					optionGroup: "concepts",
					optionGroupTitle: "Concepts",
				}),
				CONTEXT,
			);
			recordedCommands.length = 0;
			await inspectSurface.execute({ tab: "overview", changeId: optBId }, CONTEXT);
			const optBStaged = JSON.parse(extractUploadedGzipText(recordedCommands, "staged.json.gz.b64")) as {
				files: Record<string, { b64?: string }>;
				local: Record<string, { src: string; sha256: string }>;
			};
			expect(optBStaged.local["renders/hero.png"]).toBeUndefined();
			expect(optBStaged.files["renders/hero.png"]?.b64).toBe(generatedPng.toString("base64"));

			await makePicture.execute(
				makePicture.parseArguments({ path: "renders/hero.png", prompt: "Default override", createNew: true }),
				CONTEXT,
			);
			recordedCommands.length = 0;
			await inspectSurface.execute({ tab: "overview" }, CONTEXT);
			const defaultOverwritten = JSON.parse(extractUploadedGzipText(recordedCommands, "staged.json.gz.b64")) as {
				files: Record<string, { b64?: string }>;
				local: Record<string, { src: string; sha256: string }>;
			};
			expect(defaultOverwritten.local["renders/hero.png"]).toBeUndefined();
			expect(defaultOverwritten.files["renders/hero.png"]?.b64).toBe(generatedPng.toString("base64"));

			recordedCommands.length = 0;
			await inspectSurface.execute({ tab: "overview", changeId: priorOptId }, CONTEXT);
			const priorStagedCmds = recordedCommands.filter((cmd) => cmd.includes("staged.json.gz.b64"));
			expect(priorStagedCmds.length).toBeGreaterThan(0);
			const priorStaged = JSON.parse(extractUploadedGzipText(priorStagedCmds, "staged.json.gz.b64")) as {
				files: Record<string, { b64?: string }>;
				local: Record<string, { src: string; sha256: string }>;
			};
			expect(priorStaged.files["renders/hero.png"]).toBeUndefined();
			expect(priorStaged.local["renders/hero.png"]).toBeUndefined();

			const defaultSpecsPatch = stagePatch.parseArguments({
				title: "Default specs update",
				summary: "Adds default product tagline",
				createNew: true,
				ops: [
					{
						op: "write_text",
						path: "specs.json",
						content: JSON.stringify({ overview: { tagline: "DEFAULT_TURN_TAGLINE" } }),
					},
				],
			});
			await stagePatch.prepare?.(defaultSpecsPatch, CONTEXT);
			await stagePatch.execute(defaultSpecsPatch, CONTEXT);

			const replacePatch = stagePatch.parseArguments({
				title: "Prior option replaced",
				summary: "Replaced specs cleanly",
				changeId: priorOptId,
				replaceAll: true,
				ops: [
					{
						op: "write_text",
						path: "object.json",
						content: JSON.stringify({ kind: "headband" }),
					},
				],
			});
			await stagePatch.prepare?.(replacePatch, CONTEXT);
			await stagePatch.execute(replacePatch, CONTEXT);
			recordedCommands.length = 0;
			await inspectSurface.execute({ tab: "overview", changeId: priorOptId }, CONTEXT);
			const replacedHtml = extractUploadedGzipText(recordedCommands, "index.html.gz.b64");
			expect(replacedHtml).not.toContain("OLD_REPLACED_TAGLINE");
			expect(replacedHtml).toContain("DEFAULT_TURN_TAGLINE");

			const createOptLayout = stagePatch.parseArguments({
				title: "Custom layout option",
				summary: "Adds custom tab layout",
				optionGroup: "layout-opts",
				optionGroupTitle: "Layout options",
				ops: [
					{
						op: "write_text",
						path: "layout.json",
						content: JSON.stringify({
							schema: SURFACE_LAYOUT_SCHEMA,
							tabs: [{ id: "alt", title: "Alt", blocks: [{ type: "artifacts", heading: "Visuals" }] }],
						}),
					},
				],
			});
			await stagePatch.prepare?.(createOptLayout, CONTEXT);
			await stagePatch.execute(createOptLayout, CONTEXT);

			const partialTabsPatch = {
				tabs: [{ id: "alt-2", title: "Alt 2", blocks: [{ type: "artifacts", heading: "Visuals" }] }],
			};
			const defaultWithoutSchema = stagePatch.parseArguments({
				title: "Missing schema on default",
				summary: "Should fail without prior layout.json schema",
				createNew: true,
				ops: [{ op: "merge_json", path: "layout.json", patch: partialTabsPatch }],
			});
			await expect(stagePatch.prepare?.(defaultWithoutSchema, CONTEXT)).rejects.toBeInstanceOf(CloudToolRefusal);

			const followUpMerge = stagePatch.parseArguments({
				title: "Custom layout option",
				summary: "Follow-up merge on same-turn option layout",
				changeId: sameTurnOptId,
				ops: [{ op: "merge_json", path: "layout.json", patch: partialTabsPatch }],
			});
			const followUpPrepared = (await stagePatch.prepare?.(followUpMerge, CONTEXT)) as {
				layoutUnchecked?: boolean;
			};
			expect(followUpPrepared).toBeDefined();
			expect(followUpPrepared.layoutUnchecked).toBeUndefined();

			const siblingId = "78787878-7878-4787-8787-787878787878";
			const nonOptReplaceId = "89898989-8989-4898-8898-898989898989";
			const baseSpecs = JSON.stringify({
				overview: { tagline: "BASE_TAGLINE", weight: "42 g" },
			});
			const siblingFolder = {
				async list(parent: string | null) {
					if (parent === "surfaces/thetabands") {
						return {
							entries: [
								{ path: "surfaces/thetabands/specs.json", kind: "file", file: { bytes: baseSpecs.length } },
							],
						};
					}
					return { entries: [] };
				},
				async readRange(entry: { readonly path: string }) {
					if (entry.path === "surfaces/thetabands/specs.json") return Buffer.from(baseSpecs, "utf8");
					return altPng;
				},
				async readText(path: string) {
					return path === "surfaces/thetabands/specs.json" ? { text: baseSpecs } : null;
				},
			} as unknown as CloudCompanyFolderClient;
			const siblingCommands: string[] = [];
			const siblingMachine = makeShellMachine(
				dir,
				{ ...process.env, QORPERA_INSPECT_CHROMIUM: fakeChrome },
				siblingCommands,
			);
			const siblingPrepared = await prepareSurfaceCodingWorkspace({
				workspaceKind: "surface_folder",
				surfaceSession: {
					sessionId: "44444444-4444-4444-8444-444444444444",
					surfaceSlug: "thetabands",
					surfaceTitle: "ThetaBands",
					surfaceKind: "product",
					surfaceIcon: "product",
					surfaceIsGlobal: false,
					briefMarkdown: null,
					folderRoot: "surfaces/thetabands",
					sourceKind: "folder",
					openLayoutOps: [],
					sessionOpenChanges: [
						{
							changeId: siblingId,
							seq: 1,
							status: "open",
							title: "Sibling merge change",
							summary: "Merges tagline",
							kind: "folder_patch",
							actionKind: null,
							parentSha: null,
							headSha: null,
							affectedPaths: ["specs.json"],
							previewBaseChangeIds: [],
							patchManifest: [
								{
									op: "merge_json",
									path: "specs.json",
									patch: { overview: { tagline: "SIBLING_MERGED_TAGLINE" } },
								},
							],
							baseFiles: null,
						},
						{
							changeId: nonOptReplaceId,
							seq: 2,
							status: "open",
							title: "Non-option change",
							summary: "Will be replaced",
							kind: "folder_patch",
							actionKind: null,
							parentSha: null,
							headSha: null,
							affectedPaths: ["specs.json"],
							previewBaseChangeIds: [],
							patchManifest: [
								{
									op: "write_text",
									path: "specs.json",
									content: JSON.stringify({ overview: { tagline: "NON_OPT_OLD_TAGLINE" } }),
								},
							],
							baseFiles: null,
						},
					],
					stageSurfacePatch: async (_sid, req) => ({
						changeId: req.changeId ?? nonOptReplaceId,
						seq: 3,
						openChangeCount: 2,
						updated: Boolean(req.changeId),
					}),
				},
				folder: siblingFolder,
				isClaudeTurn: false,
				newDisk: false,
				signal: CONTEXT.signal,
			});
			const siblingTools = new Map(
				siblingPrepared
					.buildTools(
						siblingMachine.identity,
						siblingMachine.operations as unknown as CloudNativeToolOperations,
						siblingMachine,
					)
					.map((t) => [t.name, t]),
			);
			const siblingStagePatch = siblingTools.get("stage_surface_patch")!;
			const siblingInspect = siblingTools.get("inspect_surface")!;
			const replaceNonOpt = siblingStagePatch.parseArguments({
				title: "Non-option change",
				summary: "Replaced with 3D object only",
				changeId: nonOptReplaceId,
				replaceAll: true,
				ops: [{ op: "write_text", path: "object.json", content: JSON.stringify({ kind: "headband" }) }],
			});
			await siblingStagePatch.prepare?.(replaceNonOpt, CONTEXT);
			await siblingStagePatch.execute(replaceNonOpt, CONTEXT);
			siblingCommands.length = 0;
			await siblingInspect.execute({ tab: "overview", changeId: nonOptReplaceId }, CONTEXT);
			const siblingHtml = extractUploadedGzipText(siblingCommands, "index.html.gz.b64");
			expect(siblingHtml).toContain("SIBLING_MERGED_TAGLINE");
			expect(siblingHtml).toContain("42 g");
			expect(siblingHtml).not.toContain("NON_OPT_OLD_TAGLINE");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("inspect_surface accounts for base64+gzip expansion and keeps 8 incompressible staged PNGs plus local Blender renders within upload chunk bounds", async () => {
		const dir = mkdtempSync(join(tmpdir(), "qorpera-inspect-budget-"));
		try {
			const fakeChrome = writeFakeChromium(dir, 1200);
			const makeIncompressiblePng = (): Buffer => {
				const buf = randomBytes(23_500);
				VALID_PNG.copy(buf, 0);
				return buf;
			};
			const binaries: Record<string, { readonly bytes: Uint8Array; readonly mediaType: string }> = {};
			const localAssetPaths: Record<string, { readonly sourcePath: string; readonly sha256: string }> = {};
			for (let i = 0; i < 8; i += 1) {
				binaries[`surfaces/thetabands/pictures/shot-${i}.png`] = {
					bytes: makeIncompressiblePng(),
					mediaType: "image/png",
				};
			}
			for (let i = 0; i < 2; i += 1) {
				const bytes = makeIncompressiblePng();
				const file = `render-${i}.png`;
				writeFileSync(join(dir, file), bytes);
				const full = `surfaces/thetabands/renders/${file}`;
				binaries[full] = { bytes, mediaType: "image/png" };
				localAssetPaths[full] = {
					sourcePath: file,
					sha256: createHash("sha256").update(bytes).digest("hex"),
				};
			}
			const bigGlb = Buffer.concat([VALID_GLB, Buffer.alloc(500_000, 0)]);
			bigGlb.writeUInt32LE(bigGlb.byteLength, 8);
			writeFileSync(join(dir, "thetaband.glb"), bigGlb);
			localAssetPaths["surfaces/thetabands/thetaband.glb"] = {
				sourcePath: "thetaband.glb",
				sha256: createHash("sha256").update(bigGlb).digest("hex"),
			};

			const commands: string[] = [];
			const tool = createInspectSurfaceTool({
				machine: makeShellMachine(dir, { ...process.env, QORPERA_INSPECT_CHROMIUM: fakeChrome }, commands),
				loadSnapshot: async () => ({
					surfaceTitle: "ThetaBands",
					folderRoot: "surfaces/thetabands",
					starter: "product",
					files: {
						"surfaces/thetabands/object.json": JSON.stringify({
							model: "thetaband.glb",
							parts: [{ node: "Band" }],
						}),
						"surfaces/thetabands/specs.json": JSON.stringify({
							overview: { tagline: "Soft knit meditation headband.", weight: "44 g" },
						}),
					},
					binaries,
					localAssetPaths,
					knownBinaries: {},
				}),
				pollMs: 10,
			});

			const res = await tool.execute({ tab: "overview", viewport: "desktop" }, CONTEXT);
			expect(res.kind).toBe("json");
			const stagedChunks = commands.filter((cmd) => cmd.includes("staged.json.gz.b64"));
			expect(stagedChunks.length).toBeGreaterThan(16);
			expect(stagedChunks.length).toBeLessThanOrEqual(34);
			const stagedJson = JSON.parse(extractUploadedGzipText(stagedChunks, "staged.json.gz.b64")) as {
				files: Record<string, { b64?: string }>;
				local: Record<string, { src: string; sha256: string }>;
			};
			expect(Object.keys(stagedJson.files).filter((k) => k.startsWith("pictures/"))).toHaveLength(8);
			expect(stagedJson.local["thetaband.glb"]?.src).toBe("thetaband.glb");
			expect(stagedJson.local["renders/render-0.png"]?.src).toBe("render-0.png");

			const tightBinaries: Record<string, { readonly bytes: Uint8Array; readonly mediaType: string }> = {};
			const tightLocal: Record<string, { readonly sourcePath: string; readonly sha256: string }> = {};
			for (let i = 0; i < 4; i += 1) {
				tightBinaries[`surfaces/thetabands/pictures/pic-${i}.png`] = {
					bytes: makeIncompressiblePng(),
					mediaType: "image/png",
				};
			}
			const fallbackGlb = Buffer.concat([VALID_GLB, randomBytes(130_000)]);
			fallbackGlb.writeUInt32LE(fallbackGlb.byteLength, 8);
			writeFileSync(join(dir, "fallback.glb"), fallbackGlb);
			tightBinaries["surfaces/thetabands/fallback.glb"] = {
				bytes: fallbackGlb,
				mediaType: "model/gltf-binary",
			};
			tightLocal["surfaces/thetabands/fallback.glb"] = {
				sourcePath: "fallback.glb",
				sha256: createHash("sha256").update(fallbackGlb).digest("hex"),
			};
			const smallRender = makeIncompressiblePng();
			writeFileSync(join(dir, "detail.png"), smallRender);
			tightBinaries["surfaces/thetabands/renders/detail.png"] = {
				bytes: smallRender,
				mediaType: "image/png",
			};
			tightLocal["surfaces/thetabands/renders/detail.png"] = {
				sourcePath: "detail.png",
				sha256: createHash("sha256").update(smallRender).digest("hex"),
			};
			const moduleHtml = `<!doctype html><html><body>${"m".repeat(60_000)}</body></html>`;
			const tightCommands: string[] = [];
			const tightTool = createInspectSurfaceTool({
				machine: makeShellMachine(dir, { ...process.env, QORPERA_INSPECT_CHROMIUM: fakeChrome }, tightCommands),
				loadSnapshot: async () => ({
					surfaceTitle: "ThetaBands",
					folderRoot: "surfaces/thetabands",
					starter: "product",
					files: {
						"surfaces/thetabands/layout.json": JSON.stringify({
							schema: SURFACE_LAYOUT_SCHEMA,
							tabs: [
								{
									id: "overview",
									title: "Overview",
									blocks: [
										{ type: "stage_3d", model: "object.json" },
										{ type: "module", id: "fit", from: "modules/fit", heading: "Fit" },
										{ type: "artifacts", heading: "Visuals" },
									],
								},
							],
						}),
						"surfaces/thetabands/object.json": JSON.stringify({
							model: "fallback.glb",
							parts: [{ node: "Band" }],
						}),
						"surfaces/thetabands/modules/fit/index.html": moduleHtml,
					},
					binaries: tightBinaries,
					localAssetPaths: tightLocal,
					knownBinaries: {},
				}),
				pollMs: 10,
			});

			const tightRes = await tightTool.execute({ tab: "overview", viewport: "desktop" }, CONTEXT);
			expect(tightRes.kind).toBe("json");
			const tightStaged = JSON.parse(extractUploadedGzipText(tightCommands, "staged.json.gz.b64")) as {
				files: Record<string, { b64?: string; text?: string }>;
				local: Record<string, { src: string; sha256: string }>;
			};
			expect(tightStaged.files["modules/fit/index.html"]?.text).toBe(moduleHtml);
			expect(tightStaged.files["renders/detail.png"]?.b64).toBeTruthy();
			expect(tightStaged.files["fallback.glb"]).toBeUndefined();
			expect(tightStaged.local["fallback.glb"]?.src).toBe("fallback.glb");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("maps non-abort inspect step failures to CloudToolRefusal and preserves aborts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "surface-inspect-err-"));
		try {
			const baseMachine = makeShellMachine(dir, process.env, []);
			const refusingMachine: StudioChatGptVoiceMachine = {
				...baseMachine,
				operations: {
					async execute() {
						throw new Error("ambiguous downstream receipt");
					},
				},
			};
			const loadSnapshot = async () => ({
				surfaceTitle: "Strategy",
				folderRoot: "surfaces/strategy",
				starter: "product" as const,
				files: {
					"surfaces/strategy/layout.json": JSON.stringify({
						schema: SURFACE_LAYOUT_SCHEMA,
						tabs: [{ id: "overview", title: "Overview", blocks: [] }],
					}),
				},
				binaries: {},
				localAssetPaths: {},
				knownBinaries: {},
			});
			const refusedTool = createInspectSurfaceTool({
				machine: refusingMachine,
				loadSnapshot,
				pollMs: 10,
			});
			const failure = await refusedTool
				.execute({ tab: "overview", viewport: "desktop" }, CONTEXT)
				.catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(CloudToolRefusal);
			expect((failure as Error).message).toContain("INSPECT_SURFACE_UNAVAILABLE");

			const abortController = new AbortController();
			const abortErr = new DOMException("Aborted", "AbortError");
			const abortingMachine: StudioChatGptVoiceMachine = {
				...baseMachine,
				operations: {
					async execute() {
						abortController.abort(abortErr);
						throw abortErr;
					},
				},
			};
			const abortedTool = createInspectSurfaceTool({
				machine: abortingMachine,
				loadSnapshot,
				pollMs: 10,
			});
			const aborted = await abortedTool
				.execute({ tab: "overview", viewport: "desktop" }, { ...CONTEXT, signal: abortController.signal })
				.catch((error: unknown) => error);
			expect(aborted).toBe(abortErr);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps merge_json and replaceAll coherent across compose_surface_layout and inspect_surface, caches capture.cjs, surfaces stderr, isolates module iframes, encodes #/? paths, and renders stacked bars", async () => {
		const dir = mkdtempSync(join(tmpdir(), "surface-regressions-"));
		try {
			const rendered = renderStudioPreviewHtml({
				snapshot: {
					surfaceTitle: "Studio",
					folderRoot: "surfaces/studio",
					starter: "product",
					files: {
						"surfaces/studio/layout.json": JSON.stringify({
							schema: SURFACE_LAYOUT_SCHEMA,
							tabs: [
								{
									id: "overview",
									title: "Overview",
									blocks: [
										{ type: "module", id: "calc", from: "modules/calc", heading: "Calc" },
										{ type: "chart", file: "charts/revenue.json", heading: "Stacked Revenue" },
									],
								},
							],
						}),
						"surfaces/studio/modules/calc/index.html": "<!doctype html><html><body>Calc</body></html>",
						"surfaces/studio/charts/revenue.json": JSON.stringify({
							type: "bar",
							stacked: true,
							labels: ["Q1", "Q2"],
							series: [
								{ name: "Direct", values: [10, 20] },
								{ name: "Partner", values: [15, 25] },
							],
						}),
					},
					binaries: {
						"surfaces/studio/pictures/v1#draft?rev=2.png": { bytes: VALID_PNG, mediaType: "image/png" },
					},
					knownBinaries: {},
				},
				theme: "light",
			});
			expect(rendered.html).toContain('sandbox="allow-scripts"');
			expect(rendered.html).not.toContain("allow-same-origin");
			expect(rendered.html).toContain("45");

			const fakeChrome = writeFakeChromium(dir, 900);
			const recordedCommands: string[] = [];
			const machine = makeShellMachine(
				dir,
				{ ...process.env, QORPERA_INSPECT_CHROMIUM: fakeChrome },
				recordedCommands,
			);
			const baseLayout = JSON.stringify({
				schema: SURFACE_LAYOUT_SCHEMA,
				tabs: [
					{
						id: "overview",
						title: "Overview",
						blocks: [{ type: "title", name: "brief.json#/name", line: "brief.json#/line" }],
					},
				],
			});
			const baseBrief = JSON.stringify({ name: "Base Studio", line: "Base copy" });
			const changeId = "99999999-9999-4999-8999-999999999999";
			const folder = {
				async list() {
					return {
						entries: [
							{
								path: "surfaces/studio/layout.json",
								kind: "file",
								file: { bytes: Buffer.byteLength(baseLayout, "utf8"), mediaType: "application/json" },
							},
							{
								path: "surfaces/studio/brief.json",
								kind: "file",
								file: { bytes: Buffer.byteLength(baseBrief, "utf8"), mediaType: "application/json" },
							},
						],
					};
				},
				async readText(path: string) {
					if (path === "surfaces/studio/layout.json") return { text: baseLayout };
					if (path === "surfaces/studio/brief.json") return { text: baseBrief };
					return null;
				},
				async readRange(entry: { readonly path: string }) {
					if (entry.path === "surfaces/studio/layout.json") return Buffer.from(baseLayout, "utf8");
					if (entry.path === "surfaces/studio/brief.json") return Buffer.from(baseBrief, "utf8");
					return VALID_PNG;
				},
			} as unknown as CloudCompanyFolderClient;
			const prepared = await prepareSurfaceCodingWorkspace({
				workspaceKind: "surface_folder",
				surfaceSession: {
					sessionId: "44444444-4444-4444-8444-444444444444",
					surfaceSlug: "studio",
					surfaceTitle: "Studio",
					surfaceKind: "product",
					surfaceIcon: "product",
					surfaceIsGlobal: false,
					briefMarkdown: null,
					folderRoot: "surfaces/studio",
					sourceKind: "folder",
					sessionOpenChanges: [
						{
							changeId,
							seq: 1,
							status: "open",
							title: "Existing open",
							summary: "",
							kind: "folder_patch",
							actionKind: null,
							parentSha: null,
							headSha: null,
							affectedPaths: ["brief.json"],
							previewBaseChangeIds: [],
							patchManifest: [
								{
									op: "write_text",
									path: "brief.json",
									content: JSON.stringify({ name: "Draft", line: "Draft" }),
								},
							],
							baseFiles: null,
						},
					],
					replyChangeId: changeId,
					stageBytes: async (bytes, mediaType) => {
						const sha = createHash("sha256").update(bytes).digest("hex");
						return { manifestSha256: sha, fileSha256: sha, bytes: bytes.byteLength, mediaType };
					},
					stageSurfacePatch: async (_sid, req) => ({
						changeId: req.changeId ?? changeId,
						seq: 2,
						openChangeCount: 1,
						updated: Boolean(req.changeId),
					}),
				},
				folder,
				isClaudeTurn: false,
				newDisk: false,
				signal: CONTEXT.signal,
			});

			const tools = prepared.buildTools(
				machine.identity,
				machine.operations as unknown as CloudNativeToolOperations,
				machine,
			);
			const byName = new Map(tools.map((t) => [t.name, t]));
			const stagePatch = byName.get("stage_surface_patch")!;
			const composeLayout = byName.get("compose_surface_layout")!;
			const inspectSurface = byName.get("inspect_surface")!;

			const mergedPatch = stagePatch.parseArguments({
				title: "Merge tab",
				summary: "Adds extra tab and ghost file",
				ops: [
					{
						op: "merge_json",
						path: "layout.json",
						patch: {
							tabs: [
								{
									id: "overview",
									title: "Overview",
									blocks: [{ type: "title", name: "brief.json#/name", line: "brief.json#/line" }],
								},
								{ id: "specs", title: "Specs", blocks: [{ type: "title", name: "ghost.json#/name" }] },
							],
						},
					},
					{ op: "write_text", path: "ghost.json", content: JSON.stringify({ name: "GHOST_SENTINEL" }) },
				],
			});
			await stagePatch.prepare?.(mergedPatch, CONTEXT);
			await stagePatch.execute(mergedPatch, CONTEXT);

			const composeParsed = composeLayout.parseArguments({
				changeId,
				operations: [{ op: "rename_tab", tabId: "specs", title: "Specifications" }],
			});
			const composeRes = await composeLayout.execute(composeParsed, CONTEXT);
			expect(composeRes.kind).toBe("text");
			const composeBody = JSON.parse(String(composeRes.value)) as {
				tabs: readonly { id: string; title: string }[];
			};
			expect(composeBody.tabs[1]?.title).toBe("Specifications");

			const missingTabErr = await composeLayout
				.execute(
					composeLayout.parseArguments({ changeId, operations: [{ op: "remove_tab", tabId: "nonexistent" }] }),
					CONTEXT,
				)
				.catch((err: unknown) => err);
			expect(missingTabErr).toBeInstanceOf(CloudToolRefusal);
			expect((missingTabErr as Error).message).toContain("TAB_NOT_FOUND");

			await inspectSurface.execute(inspectSurface.parseArguments({ tab: "specs", viewport: "desktop" }), CONTEXT);
			const htmlFirst = extractUploadedGzipText(recordedCommands, "index.html.gz.b64");
			expect(htmlFirst).toContain("GHOST_SENTINEL");

			const replaceAllPatch = stagePatch.parseArguments({
				changeId,
				replaceAll: true,
				title: "Clean slate",
				summary: "Evicts ghost file",
				ops: [
					{
						op: "write_text",
						path: "brief.json",
						content: JSON.stringify({ name: "CLEAN_SLATE_ONLY" }),
					},
				],
			});
			await stagePatch.prepare?.(replaceAllPatch, CONTEXT);
			await stagePatch.execute(replaceAllPatch, CONTEXT);

			const cmdCountBeforeSecond = recordedCommands.length;
			await inspectSurface.execute(inspectSurface.parseArguments({ tab: "overview", viewport: "desktop" }), CONTEXT);
			const secondCommands = recordedCommands.slice(cmdCountBeforeSecond);
			expect(secondCommands.some((cmd) => cmd.includes("capture.cjs.b64"))).toBe(false);
			const htmlSecond = extractUploadedGzipText(secondCommands, "index.html.gz.b64");
			expect(htmlSecond).toContain("CLEAN_SLATE_ONLY");
			expect(htmlSecond).not.toContain("GHOST_SENTINEL");

			const failingChrome = join(dir, "fail-chrome.sh");
			writeFileSync(failingChrome, "#!/bin/sh\necho 'CHROMIUM_BOOM_DIAGNOSTIC' >&2\nexit 1\n", { mode: 0o755 });
			const failMachine = makeShellMachine(dir, { ...process.env, QORPERA_INSPECT_CHROMIUM: failingChrome }, []);
			const failInspect = createInspectSurfaceTool({
				machine: failMachine,
				loadSnapshot: async () => ({
					surfaceTitle: "Studio",
					folderRoot: "surfaces/studio",
					starter: "product",
					files: {
						"surfaces/studio/layout.json": baseLayout,
						"surfaces/studio/brief.json": baseBrief,
					},
					binaries: {},
					localAssetPaths: {},
					knownBinaries: {},
				}),
				pollMs: 10,
			});
			const failErr = await failInspect
				.execute({ tab: "overview", viewport: "desktop" }, CONTEXT)
				.catch((err: unknown) => err);
			expect(failErr).toBeInstanceOf(CloudToolRefusal);
			expect((failErr as Error).message).toContain("CHROMIUM_BOOM_DIAGNOSTIC");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
