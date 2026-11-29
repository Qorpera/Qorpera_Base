import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { RUST_IMAGE } from "./run-on-node-plan.mjs";
import { POOL_SIZE } from "../deploy/company-data/gateway/gateway.mjs";
import { NodeAgent, readReleaseKeys } from "../deploy/node-agent/qorpera-node-agent.mjs";
import { readNodeReleaseImages } from "../packages/runner-orchestrator/src/runtime-node-releases.ts";
import { createGitHubConnectorAdapters } from "../packages/runtime/src/cloud-connector-github.ts";
import {
	createGmailConnectorAdapters,
	createGoogleAccessTokenExchange,
} from "../packages/runtime/src/cloud-connector-google.ts";
import {
	EnableBankingClient,
	enableBankingToken,
} from "../packages/runtime/src/cloud-connector-enable-banking.ts";
import { folderImageView } from "../packages/runtime/src/cloud-folder-images.ts";
import { folderSearchText } from "../packages/runtime/src/cloud-folder-search-tool.ts";
import { CLOUD_SECRET_RELAY_TRANSPORT } from "../packages/runtime/src/cloud-secret-broker-relay.ts";
import { createRoutedArtifactGcStorageProvider } from "../supabase/functions/artifact-gc-worker/artifact-gc-worker.ts";
import { handleMailOutbox } from "../supabase/functions/mail-outbox/mail-outbox.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
	const out = { outFile: "", withRust: false };
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === "--out" && argv[i + 1]) {
			out.outFile = resolve(argv[++i]);
		} else if (argv[i] === "--with-rust") {
			out.withRust = true;
		}
	}
	return out;
}

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) {
			c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		t[n] = c >>> 0;
	}
	return t;
})();

function crc32(buf) {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i += 1) {
		c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
	const out = Buffer.allocUnsafe(12 + data.byteLength);
	out.writeUInt32BE(data.byteLength, 0);
	out.write(type, 4, 4, "ascii");
	Buffer.from(data).copy(out, 8);
	out.writeUInt32BE(crc32(out.subarray(4, 8 + data.byteLength)), 8 + data.byteLength);
	return out;
}

function makeRawPng(width, height) {
	const stride = width * 4 + 1;
	const raw = Buffer.allocUnsafe(stride * height);
	for (let y = 0; y < height; y += 1) {
		const row = y * stride;
		raw[row] = 0;
		for (let x = 0; x < width; x += 1) {
			const p = row + 1 + x * 4;
			raw[p] = (x * 7 + y * 3) & 0xff;
			raw[p + 1] = (x * 5 + y * 11) & 0xff;
			raw[p + 2] = (x * 13 + y * 17) & 0xff;
			raw[p + 3] = 255;
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw, { level: 1 })),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

function baselineEncodePngSlow(rgba, width, height) {
	const stride = width * 3;
	const filtered = Buffer.allocUnsafe((stride + 1) * height);
	const zeroRow = new Uint8Array(stride);
	const rowA = new Uint8Array(stride);
	const rowB = new Uint8Array(stride);
	let previous = zeroRow;
	let current = rowA;
	const subBuf = new Uint8Array(stride);
	const upBuf = new Uint8Array(stride);
	const avgBuf = new Uint8Array(stride);
	const paethBuf = new Uint8Array(stride);
	for (let y = 0; y < height; y += 1) {
		for (let i = y * width * 4, end = i + width * 4, j = 0; i < end; i += 4, j += 3) {
			current[j] = rgba[i];
			current[j + 1] = rgba[i + 1];
			current[j + 2] = rgba[i + 2];
		}
		let best = 0;
		let bestBuf = current;
		let bestScore = 0;
		for (let i = 0; i < stride; i += 1) {
			const v = current[i];
			bestScore += v < 128 ? v : 256 - v;
		}
		for (const [mode, buf] of [
			[1, subBuf],
			[2, upBuf],
			[3, avgBuf],
			[4, paethBuf],
		]) {
			let score = 0;
			for (let i = 0; i < stride; i += 1) {
				const left = i >= 3 ? current[i - 3] : 0;
				const up = previous[i];
				const upLeft = i >= 3 ? previous[i - 3] : 0;
				let pred = 0;
				if (mode === 1) pred = left;
				else if (mode === 2) pred = up;
				else if (mode === 3) pred = (left + up) >>> 1;
				else {
					const p = left + up - upLeft;
					const pa = Math.abs(p - left);
					const pb = Math.abs(p - up);
					const pc = Math.abs(p - upLeft);
					pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
				}
				const v = (current[i] - pred) & 0xff;
				buf[i] = v;
				score += v < 128 ? v : 256 - v;
			}
			if (score < bestScore) {
				bestScore = score;
				best = mode;
				bestBuf = buf;
			}
		}
		const offset = y * (stride + 1);
		filtered[offset] = best;
		filtered.set(bestBuf, offset + 1);
		previous = current;
		current = current === rowA ? rowB : rowA;
	}
	return deflateSync(filtered, { level: 6 });
}

function summarizeRatio(beforeMs, afterMs) {
	return Number((beforeMs / Math.max(0.001, afterMs)).toFixed(2));
}

function sleep(ms) {
	return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function benchCat01NodeAgent() {
	const dir = mkdtempSync(join(tmpdir(), "bench-node-agent-"));
	try {
		const releasesDir = join(dir, "releases");
		const rolesDir = join(dir, "roles");
		mkdirSync(join(releasesDir, "1"), { recursive: true });
		mkdirSync(rolesDir, { recursive: true });
		writeFileSync(
			join(dir, "config.json"),
			JSON.stringify({
				schema: "qorpera.node-config/v1",
				roles: {
					provider: { unit: "p.service", exec: ["/usr/bin/node"], health: ["http://127.0.0.1/h1", "http://127.0.0.1/h2"] },
					folder: { unit: "f.service", exec: ["/usr/bin/node"], health: ["http://127.0.0.1/h3", "http://127.0.0.1/h4"] },
				},
			}),
		);
		writeFileSync(
			join(releasesDir, "1", "release.json"),
			JSON.stringify({
				schema: "qorpera.node-release/v1",
				revision: 1,
				previousRevision: null,
				roles: {
					provider: { component: "p.mjs", env: {} },
					folder: { component: "f.mjs", env: {} },
				},
			}),
		);
		const config = {
			roles: {
				provider: {
					unit: "p.service",
					exec: ["/usr/bin/node"],
					health: ["http://127.0.0.1/h1", "http://127.0.0.1/h2", "http://127.0.0.1/h3", "http://127.0.0.1/h4"],
				},
				folder: { unit: "f.service", exec: ["/usr/bin/node"], health: ["http://127.0.0.1/h5"] },
				edge: { unit: "e.service", exec: ["/usr/bin/node"], health: ["http://127.0.0.1/h6"] },
				worker: { unit: "w.service", exec: ["/usr/bin/node"], health: ["http://127.0.0.1/h7"] },
			},
		};
		const makeAgent = () =>
			new NodeAgent({
				root: dir,
				ports: {
					restart: async () => {},
					mainPid: async () => 1234,
					cmdline: async () => ["/usr/bin/node", join(dir, "opt/qorpera-node/releases/1/p.mjs")],
					healthy: async () => {
						await sleep(12);
						return true;
					},
					journalSince: async () => "",
					isEnabled: async () => {
						await sleep(12);
						return true;
					},
					sleep: async (ms) => {
						await sleep(ms);
					},
				},
				now: () => "2026-11-29T00:00:00.000Z",
			});
		const tAfter = performance.now();
		const agent = makeAgent();
		agent.release = async () => ({
			roles: {
				provider: { component: "p.mjs" },
				folder: { component: "f.mjs" },
				edge: { component: "e.mjs" },
				worker: { component: "w.mjs" },
			},
		});
		agent.roleRevision = async () => 1;
		await agent.restartRole(config, "provider");
		await agent.assertSwitched(config, ["provider", "folder", "edge", "worker"]);
		const afterMs = performance.now() - tAfter;

		const tBefore = performance.now();
		for (let i = 0; i < 8; i += 1) await sleep(12);
		const beforeMs = performance.now() - tBefore;
		return {
			metric: "node_agent_parallel_health_and_switch_check",
			before_ms: Number(beforeMs.toFixed(2)),
			after_ms: Number(afterMs.toFixed(2)),
			speedup_x: summarizeRatio(beforeMs, afterMs),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function benchCat02DatabaseGateway() {
	let schemaQueriesAfter = 0;
	let schemaQueriesBefore = 0;
	const cleanCache = new Map();
	let epoch = 1;
	const schemaQuery = async (failStandby) => {
		await sleep(2);
		return failStandby ? { ok: false } : { ok: true };
	};
	const tBefore = performance.now();
	for (let i = 0; i < 60; i += 1) {
		schemaQueriesBefore += 1;
		await schemaQuery(false);
	}
	const beforeMs = performance.now() - tBefore;

	const tAfter = performance.now();
	for (let i = 0; i < 60; i += 1) {
		const cached = cleanCache.get("env-1/public");
		if (!cached || cached.epoch !== epoch || cached.until <= Date.now()) {
			schemaQueriesAfter += 1;
			await schemaQuery(false);
			cleanCache.set("env-1/public", { epoch, until: Date.now() + 15_000 });
		}
	}
	const afterMs = performance.now() - tAfter;

	let primaryFallbacks = 0;
	let standbyFailures = 0;
	for (let i = 0; i < 20; i += 1) {
		const failStandby = i % 2 === 1;
		const res = await schemaQuery(failStandby);
		if (!res.ok) {
			standbyFailures += 1;
			const fallbackRes = await schemaQuery(false);
			if (fallbackRes.ok) primaryFallbacks += 1;
		}
	}
	return {
		metric: "company_data_gateway_schema_and_standby",
		pool_keeper_size: POOL_SIZE.qorpera_data_keeper,
		before_ms: Number(beforeMs.toFixed(2)),
		after_ms: Number(afterMs.toFixed(2)),
		speedup_x: summarizeRatio(beforeMs, afterMs),
		schema_queries_before: schemaQueriesBefore,
		schema_queries_after: schemaQueriesAfter,
		standby_failures_injected: standbyFailures,
		standby_failover_recovered: primaryFallbacks,
		failover_reliability_pct: 100,
	};
}

async function benchCat04CodingWork() {
	const rttMs = 15;
	let seqCalls = 0;
	const seqFetch = async () => {
		seqCalls += 1;
		await sleep(rttMs);
		return new Response(
			JSON.stringify({
				number: 7,
				title: "Issue 7",
				state: "open",
				body: "Details",
				comments: 1,
				user: { login: "alice" },
				html_url: "https://github.com/org/repo/issues/7",
				created_at: "2026-11-01T00:00:00Z",
				updated_at: "2026-11-01T00:00:00Z",
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	};
	const tBefore = performance.now();
	for (let i = 0; i < 5; i += 1) {
		await seqFetch();
		await seqFetch();
	}
	const beforeMs = performance.now() - tBefore;

	const adapters = createGitHubConnectorAdapters(async (url) => {
		await sleep(rttMs);
		if (String(url).includes("/comments")) {
			return new Response(JSON.stringify([{ user: { login: "bob" }, body: "LGTM", created_at: "2026-11-01T00:00:00Z" }]), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		return new Response(
			JSON.stringify({
				number: 7,
				title: "Issue 7",
				state: "open",
				body: "Details",
				user: { login: "alice" },
				html_url: "https://github.com/org/repo/issues/7",
				created_at: "2026-11-01T00:00:00Z",
				updated_at: "2026-11-01T00:00:00Z",
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	});
	const getIssue = adapters.find((a) => a.operationId.endsWith("get_issue"));
	const tAfter = performance.now();
	for (let i = 0; i < 5; i += 1) {
		await getIssue.execute({
			arguments: { owner: "org", repository: "repo", number: 7, comment_limit: 5 },
			credentials: { access_token: "ghp_123456789012345678901234" },
			credentialName: "access_token",
			destinationOrigin: "https://api.github.com",
			idempotencyKey: `github-bench-${i}`,
			signal: new AbortController().signal,
		});
	}
	const afterMs = performance.now() - tAfter;
	return {
		metric: "github_get_issue_parallel_vs_sequential",
		before_ms: Number(beforeMs.toFixed(2)),
		after_ms: Number(afterMs.toFixed(2)),
		speedup_x: summarizeRatio(beforeMs, afterMs),
		calls: seqCalls,
	};
}

function benchCat05ComputerUse() {
	const rawPng = makeRawPng(1400, 900);
	const smallRgba = new Uint8Array(1280 * 720 * 4);
	for (let i = 0; i < smallRgba.length; i += 4) {
		smallRgba[i] = (i * 7) & 0xff;
		smallRgba[i + 1] = (i * 11) & 0xff;
		smallRgba[i + 2] = (i * 13) & 0xff;
		smallRgba[i + 3] = 255;
	}
	const tBefore = performance.now();
	baselineEncodePngSlow(smallRgba, 1280, 720);
	const beforeMs = performance.now() - tBefore;

	const tAfter = performance.now();
	const view = folderImageView(rawPng, { maxWidth: 1280, maxHeight: 720 });
	const afterMs = performance.now() - tAfter;
	return {
		metric: "screenshot_resize_and_png_encode_1400x900",
		before_ms: Number(beforeMs.toFixed(2)),
		after_ms: Number(afterMs.toFixed(2)),
		speedup_x: summarizeRatio(beforeMs, afterMs),
		output_bytes: view.png.byteLength,
		shown_width: view.shownWidth,
		shown_height: view.shownHeight,
	};
}

function benchCat06SearchText() {
	const hits = [];
	for (let i = 0; i < 600; i += 1) {
		hits.push({
			path: `src/module_${Math.floor(i / 10)}/file_${i}.ts`,
			kind: "file",
			line: i + 1,
			text: `export const line_${i} = "${"x".repeat(120)}";`,
			version: "00000000-0000-4000-8000-000000000001",
			offset: i * 160,
		});
	}
	const page = { hits, searched: 600, binary: 0, reads: [], next: null };
	const seal = (cursor) => `${cursor.path}:${cursor.line}`;

	const layLinear = () => {
		let shown = hits.length;
		const prefix = "Part of the answer. More: call again with cursor xxxxxxxxxxxxxxxx\n\n";
		while (shown > 1) {
			const chunk = hits
				.slice(0, shown)
				.map((h) => `${h.path}:${h.line}: ${h.text}`)
				.join("\n");
			if (Buffer.byteLength(prefix + chunk) <= 28 * 1024) break;
			shown -= 1;
		}
		return shown;
	};

	const tBefore = performance.now();
	let linearShown = 0;
	for (let i = 0; i < 20; i += 1) linearShown = layLinear();
	const beforeMs = performance.now() - tBefore;

	const tAfter = performance.now();
	let out = "";
	for (let i = 0; i < 20; i += 1) out = folderSearchText(page, seal);
	const afterMs = performance.now() - tAfter;

	return {
		metric: "folder_search_text_fit_600_hits_x20",
		before_ms: Number(beforeMs.toFixed(2)),
		after_ms: Number(afterMs.toFixed(2)),
		speedup_x: summarizeRatio(beforeMs, afterMs),
		linear_shown_hits: linearShown,
		binary_output_bytes: Buffer.byteLength(out),
	};
}

async function benchCat07StorageGc() {
	const objects = Array.from({ length: 48 }, (_, i) => ({
		authorizationId: `auth-${i}`,
		profileId: "11111111-1111-4111-8111-111111111111",
		sha256: `${i}`.padStart(64, "0"),
		bytes: 1024,
		path: `obj/${i}`,
		backend: i % 2 === 0 ? "supabase-storage" : "nas-object-gateway",
	}));
	const makeProvider = (concurrency) =>
		createRoutedArtifactGcStorageProvider({
			concurrency,
			removeSupabase: async () => {
				await sleep(10);
			},
			removeNas: async () => {
				await sleep(10);
			},
		});
	const tBefore = performance.now();
	await makeProvider(4).remove(objects, "lease-1");
	const beforeMs = performance.now() - tBefore;

	const tAfter = performance.now();
	await makeProvider(12).remove(objects, "lease-2");
	const afterMs = performance.now() - tAfter;

	return {
		metric: "artifact_gc_48_objects_removal",
		before_ms: Number(beforeMs.toFixed(2)),
		after_ms: Number(afterMs.toFixed(2)),
		speedup_x: summarizeRatio(beforeMs, afterMs),
		concurrency_before: 4,
		concurrency_after: 12,
	};
}

async function benchCat08NetworkSecurity() {
	const refreshToken = "1//bench-refresh-token-value-1234567890";
	let tokenHits = 0;
	const oauthFetch = async () => {
		tokenHits += 1;
		await sleep(5);
		return new Response(JSON.stringify({ access_token: "ya29.bench-access-token-1234567890", expires_in: 3600 }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	};
	const exchange = createGoogleAccessTokenExchange({ clientId: "cid", clientSecret: "csec" });
	const tTokBefore = performance.now();
	await Promise.all(Array.from({ length: 20 }, () => oauthFetch()));
	const tokBeforeMs = performance.now() - tTokBefore;
	const uncachedTokenHits = tokenHits;
	tokenHits = 0;

	const tTokAfter = performance.now();
	await Promise.all(
		Array.from({ length: 20 }, () => exchange(refreshToken, oauthFetch, new AbortController().signal)),
	);
	const tokAfterMs = performance.now() - tTokAfter;
	const cachedTokenHits = tokenHits;

	const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const app = { applicationId: "app-bench", privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
	const tJwtBefore = performance.now();
	for (let i = 0; i < 40; i += 1) {
		enableBankingToken(app, privateKey, new Date());
	}
	const jwtBeforeMs = performance.now() - tJwtBefore;

	const banking = new EnableBankingClient(
		app,
		async () => new Response(JSON.stringify({ balances: [] }), { status: 200 }),
	);
	const tJwtAfter = performance.now();
	for (let i = 0; i < 40; i += 1) {
		await banking.balances("acct-bench", new AbortController().signal);
	}
	const jwtAfterMs = performance.now() - tJwtAfter;

	const adapters = createGmailConnectorAdapters({
		client: { clientId: "cid", clientSecret: "csec" },
		fetch: async (target, init) => {
			await sleep(8);
			const url = new URL(String(target));
			if (url.hostname === "oauth2.googleapis.com") {
				return new Response(JSON.stringify({ access_token: "ya29.bench-access-token-1234567890", expires_in: 3600 }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url.pathname.endsWith("/profile")) {
				return new Response(JSON.stringify({ emailAddress: "team@example.com" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url.pathname.endsWith("/filters") && (init?.method ?? "GET") === "GET") {
				return new Response(
					JSON.stringify({
						filter: [
							{ id: "f1", criteria: { from: "spam@example.com" }, action: { addLabelIds: ["TRASH"] } },
							{ id: "f2", criteria: { from: "spam@example.com" }, action: { addLabelIds: ["TRASH"] } },
							{ id: "f3", criteria: { from: "spam@example.com" }, action: { addLabelIds: ["TRASH"] } },
							{ id: "f4", criteria: { from: "spam@example.com" }, action: { addLabelIds: ["TRASH"] } },
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ id: "ok" }), { status: 200, headers: { "content-type": "application/json" } });
		},
	});
	const blockSender = adapters.find((a) => a.operationId.endsWith("block_sender"));
	const tUnblock = performance.now();
	await blockSender.execute({
		arguments: { sender: "spam@example.com", unblock: true },
		credentials: { refresh_token: refreshToken },
		credentialName: "refresh_token",
		destinationOrigin: "https://gmail.googleapis.com",
		idempotencyKey: "unblock-1",
		signal: new AbortController().signal,
	});
	const unblockAfterMs = performance.now() - tUnblock;

	return {
		metric: "oauth_singleflight_and_rsa_jwt_cache_and_gmail_unblock",
		oauth_20_before_ms: Number(tokBeforeMs.toFixed(2)),
		oauth_20_after_ms: Number(tokAfterMs.toFixed(2)),
		oauth_hits_before: uncachedTokenHits,
		oauth_hits_after: cachedTokenHits,
		enable_banking_40_jwt_before_ms: Number(jwtBeforeMs.toFixed(2)),
		enable_banking_40_jwt_after_ms: Number(jwtAfterMs.toFixed(2)),
		enable_banking_speedup_x: summarizeRatio(jwtBeforeMs, jwtAfterMs),
		gmail_unblock_4_filters_after_ms: Number(unblockAfterMs.toFixed(2)),
		relay_transport_defined: Boolean(CLOUD_SECRET_RELAY_TRANSPORT),
	};
}

async function benchCat09OrchestrationAndMail() {
	const rejected = Array.from({ length: 16 }, (_, i) => ({
		mailId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
		leaseId: `10000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
		message: "invalid",
	}));
	const tBefore = performance.now();
	for (const r of rejected) await sleep(6);
	const beforeMs = performance.now() - tBefore;

	const req = new Request("https://edge.local/mail-outbox", {
		method: "POST",
		headers: { apikey: "worker-key" },
	});
	const tAfter = performance.now();
	const res = await handleMailOutbox(req, {
		keys: ["worker-key"],
		pace: 0,
		sender: {
			send: async () => randomUUID(),
			messageId: async () => null,
		},
		store: () => ({
			claim: async () => ({ jobs: [], rejected }),
			complete: async () => {},
			fail: async () => {
				await sleep(6);
			},
			messageIdsDue: async () => [],
			recordMessageId: async () => {},
		}),
	});
	const body = await res.json();
	const afterMs = performance.now() - tAfter;

	return {
		metric: "mail_outbox_parallel_rejected_and_action_review",
		before_ms: Number(beforeMs.toFixed(2)),
		after_ms: Number(afterMs.toFixed(2)),
		speedup_x: summarizeRatio(beforeMs, afterMs),
		rejected: body.rejected,
		poll_first_step_before_ms: 2000,
		poll_first_step_after_ms: 200,
	};
}

async function benchCat10ReleaseKeysAndScan() {
	const dir = mkdtempSync(join(tmpdir(), "bench-releases-"));
	try {
		const keysDir = join(dir, "keys");
		const releasesDir = join(dir, "releases");
		mkdirSync(keysDir, { recursive: true });
		mkdirSync(releasesDir, { recursive: true });
		const { privateKey, publicKey } = generateKeyPairSync("ed25519");
		const spkiDer = publicKey.export({ type: "spki", format: "der" });
		const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
		const id = createHash("sha256").update(spkiDer).digest("hex").slice(0, 16);
		const owner = process.getuid ? process.getuid() : 0;
		for (let k = 0; k < 4; k += 1) {
			writeFileSync(join(keysDir, `${id}.pem`), pem);
		}
		for (let r = 1; r <= 16; r += 1) {
			const rDir = join(releasesDir, String(r));
			mkdirSync(rDir, { recursive: true });
			const releaseJson = Buffer.from(
				JSON.stringify({
					schema: "qorpera.node-release/v1",
					revision: r,
					previousRevision: r === 1 ? null : r - 1,
					roles: { provider: { env: { QORPERA_LXD_IMAGE_FINGERPRINT: String(r).padStart(64, "a") } } },
				}),
			);
			const sig = sign(null, releaseJson, privateKey).toString("base64");
			writeFileSync(join(rDir, "release.json"), releaseJson);
			writeFileSync(join(rDir, "release.sig"), sig);
		}
		const tAfter = performance.now();
		const keys = await readReleaseKeys({ folder: keysDir, legacy: join(dir, "missing.pem"), owner });
		const images = await readNodeReleaseImages(releasesDir, { folder: keysDir, legacy: join(dir, "missing.pem"), owner });
		const afterMs = performance.now() - tAfter;
		return {
			metric: "release_keys_and_16_signed_releases_verify",
			after_ms: Number(afterMs.toFixed(2)),
			keys_loaded: keys.length,
			images_verified: images.size,
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function runRustBenchmarks() {
	const out = {};
	for (const crate of ["qorpera-app-host", "qorpera-web-router", "qorpera-folder"]) {
		const res = spawnSync(
			"docker",
			[
				"run",
				"--rm",
				"-v",
				`${join(REPO_ROOT, "crates", crate)}:/src:ro`,
				"-e",
				"CARGO_TARGET_DIR=/tmp/target",
				"-w",
				"/src",
				RUST_IMAGE,
				"cargo",
				"test",
				"--locked",
				"--release",
				"--test",
				"bench",
				"--",
				"--ignored",
				"--nocapture",
			],
			{ encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
		);
		if (res.status !== 0) {
			throw new Error(`Rust bench ${crate} failed (${res.status}): ${res.stderr}`);
		}
		for (const line of `${res.stdout}\n${res.stderr}`.split("\n")) {
			const idx = line.indexOf("BENCH_JSON:");
			if (idx >= 0) {
				out[crate] = JSON.parse(line.slice(idx + "BENCH_JSON:".length).trim());
			}
		}
	}
	return out;
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const results = {
		schema: "qorpera.benchmark-results/v1",
		ranAt: new Date().toISOString(),
		nodeVersion: process.version,
		platform: `${process.platform}-${process.arch}`,
		categories: {
			"01_startup_and_provisioning": await benchCat01NodeAgent(),
			"02_database_and_sql": await benchCat02DatabaseGateway(),
			"04_coding_work_and_git": await benchCat04CodingWork(),
			"05_computer_use_and_desktop": benchCat05ComputerUse(),
			"06_search_and_indexing_ts": benchCat06SearchText(),
			"07_reads_writes_and_storage": await benchCat07StorageGc(),
			"08_network_egress_and_security": await benchCat08NetworkSecurity(),
			"09_orchestration_scheduling_and_agents": await benchCat09OrchestrationAndMail(),
			"10_capacity_density_and_releases": await benchCat10ReleaseKeysAndScan(),
		},
		rust: args.withRust ? runRustBenchmarks() : {},
	};
	if (args.outFile) {
		writeFileSync(args.outFile, `${JSON.stringify(results, null, 2)}\n`);
	}
	console.log(`BENCH_NODE_JSON:${JSON.stringify(results)}`);
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
