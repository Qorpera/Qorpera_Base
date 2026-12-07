import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import pg from "pg";
import { companyDatabase, POOL_SIZE } from "../deploy/company-data/gateway/gateway.mjs";
import {
	createGatewayHarness,
	dockerUsable,
	ENV_A,
	LIMITS_HERE,
} from "../deploy/company-data/gateway/gateway-test-harness.mjs";
import { NodeAgent, readReleaseKeys, verifyReleaseFolder } from "../deploy/node-agent/qorpera-node-agent.mjs";
import { ObjectGatewayJournal } from "../packages/object-gateway/src/journal.ts";
import { encodePng as encodeDesktopPng, visibleRects } from "../packages/runner-orchestrator/src/company-machine-stream.ts";
import { readNodeReleaseImages } from "../packages/runner-orchestrator/src/runtime-node-releases.ts";
import { digitalPostTransport } from "../packages/runtime/src/cloud-connector-digital-post.ts";
import {
	EnableBankingClient,
	enableBankingToken,
} from "../packages/runtime/src/cloud-connector-enable-banking.ts";
import { createGitHubConnectorAdapters } from "../packages/runtime/src/cloud-connector-github.ts";
import {
	createGmailConnectorAdapters,
	createGoogleAccessTokenExchange,
} from "../packages/runtime/src/cloud-connector-google.ts";
import { folderImageView } from "../packages/runtime/src/cloud-folder-images.ts";
import { folderSearchText } from "../packages/runtime/src/cloud-folder-search-tool.ts";
import { CloudNativeToolBoundary } from "../packages/runtime/src/cloud-native-tool-boundary.ts";
import { createRoutedArtifactGcStorageProvider } from "../supabase/functions/artifact-gc-worker/artifact-gc-worker.ts";
import { handleMailOutbox } from "../supabase/functions/mail-outbox/mail-outbox.ts";
import { RUST_IMAGE } from "./run-on-node-plan.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
	const out = { outFile: "", withRust: false, livePg: false };
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === "--out" && argv[i + 1]) {
			out.outFile = resolve(argv[++i]);
		} else if (argv[i] === "--with-rust") {
			out.withRust = true;
		} else if (argv[i] === "--live-pg") {
			out.livePg = true;
		}
	}
	return out;
}

function ratio(beforeMs, afterMs) {
	return Number((beforeMs / Math.max(0.001, afterMs)).toFixed(2));
}

function roundMs(ms) {
	return Number(ms.toFixed(3));
}

function pngChunk(type, data) {
	const out = Buffer.allocUnsafe(12 + data.byteLength);
	out.writeUInt32BE(data.byteLength, 0);
	out.write(type, 4, 4, "ascii");
	Buffer.from(data).copy(out, 8);
	out.writeUInt32BE(crc32(out.subarray(4, 8 + data.byteLength)) >>> 0, 8 + data.byteLength);
	return out;
}

function makeTestPng(width, height, colorType) {
	const channels = colorType === 2 ? 3 : 4;
	const stride = width * channels + 1;
	const raw = Buffer.allocUnsafe(stride * height);
	for (let y = 0; y < height; y += 1) {
		const row = y * stride;
		raw[row] = 0;
		for (let x = 0; x < width; x += 1) {
			const p = row + 1 + x * channels;
			raw[p] = (x * 7 + y * 3) & 0xff;
			raw[p + 1] = (x * 5 + y * 11) & 0xff;
			raw[p + 2] = (x * 13 + y * 17) & 0xff;
			if (channels === 4) raw[p + 3] = 255;
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = colorType;
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw, { level: 1 })),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

async function withHttpServer(handler, work) {
	const server = createHttpServer(handler);
	await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
	const address = server.address();
	const url = `http://127.0.0.1:${address.port}`;
	try {
		return await work(url, server);
	} finally {
		await new Promise((resolvePromise) => server.close(() => resolvePromise()));
	}
}

function generateCert(dir, tag, cn) {
	const keyPath = join(dir, `${tag}.key`);
	const certPath = join(dir, `${tag}.crt`);
	execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", keyPath], { stdio: "ignore" });
	execFileSync(
		"openssl",
		[
			"req",
			"-new",
			"-x509",
			"-key",
			keyPath,
			"-out",
			certPath,
			"-days",
			"2",
			"-subj",
			`/CN=${cn}`,
			"-addext",
			`subjectAltName=DNS:${cn}`,
		],
		{ stdio: "ignore" },
	);
	return { keyPem: readFileSync(keyPath, "utf8"), certPem: readFileSync(certPath, "utf8") };
}

async function benchCat01StartupAndNodeAgent() {
	const dir = mkdtempSync(join(tmpdir(), "bench-node-agent-"));
	try {
		const root = join(dir, "root");
		const srcRelease = join(dir, "src-release");
		const keysDir = join(root, "usr/share/qorpera/release-keys");
		mkdirSync(keysDir, { recursive: true, mode: 0o755 });
		mkdirSync(srcRelease, { recursive: true, mode: 0o755 });

		const { privateKey, publicKey } = generateKeyPairSync("ed25519");
		const spkiDer = publicKey.export({ type: "spki", format: "der" });
		const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
		const keyId = createHash("sha256").update(spkiDer).digest("hex").slice(0, 16);
		writeFileSync(join(keysDir, `${keyId}.pem`), pem, { mode: 0o644 });

		const files = [];
		const artifactSize = 4 * 1024 * 1024;
		for (let i = 0; i < 4; i += 1) {
			const name = `artifact-${i}.bin`;
			const data = randomBytes(artifactSize);
			const sha = createHash("sha256").update(data).digest("hex");
			writeFileSync(join(srcRelease, name), data);
			files.push({ name, bytes: data.byteLength, sha256: sha });
		}
		const releaseDoc = {
			schema: "qorpera.node-release/v1",
			revision: 1,
			previousRevision: null,
			sourceCommit: "a".repeat(40),
			runtimeBundleSha256: "b".repeat(64),
			order: "either",
			files,
			roles: {
				provider: { component: "artifact-0.bin", env: {} },
				folder: { component: "artifact-1.bin", env: {} },
			},
		};
		const releaseBytes = Buffer.from(JSON.stringify(releaseDoc));
		writeFileSync(join(srcRelease, "release.json"), releaseBytes);
		writeFileSync(join(srcRelease, "release.sig"), `${sign(null, releaseBytes, privateKey).toString("base64")}\n`);

		const owner = process.getuid ? process.getuid() : 0;
		const keys = await readReleaseKeys({ folder: keysDir, legacy: join(dir, "missing.pem"), owner });
		const tVerify = performance.now();
		await verifyReleaseFolder(srcRelease, keys);
		const verifyMs = performance.now() - tVerify;

		const healthResult = await withHttpServer(
			(_req, res) => {
				setTimeout(() => {
					res.writeHead(200, { "content-type": "application/json" });
					res.end('{"ok":true}');
				}, 10);
			},
			async (baseUrl) => {
				const agent = new NodeAgent({
					root,
					owner: null,
					ports: {
						restart: async () => {},
						mainPid: async () => 1234,
						cmdline: async () => ["/usr/bin/node", join(root, "opt/qorpera-node/releases/1/artifact-0.bin")],
						healthy: async (url) => {
							const r = await fetch(url);
							await r.text();
							return r.ok;
						},
						journalSince: async () => "",
						isEnabled: async () => {
							const r = await fetch(`${baseUrl}/enabled`);
							await r.text();
							return r.ok;
						},
						sleep: async () => {},
					},
					now: () => new Date("2026-11-30T00:00:00.000Z"),
				});
				const tStage = performance.now();
				await agent.stage(srcRelease);
				const stageMs = performance.now() - tStage;

				const config = {
					roles: {
						provider: {
							unit: "qorpera-provider.service",
							exec: ["/usr/bin/node"],
							health: [`${baseUrl}/h1`, `${baseUrl}/h2`, `${baseUrl}/h3`, `${baseUrl}/h4`],
						},
						folder: { unit: "qorpera-folder.service", exec: ["/usr/bin/node"], health: [`${baseUrl}/h5`] },
						edge: { unit: "qorpera-edge.service", exec: ["/usr/bin/node"], health: [`${baseUrl}/h6`] },
						worker: { unit: "qorpera-worker.service", exec: ["/usr/bin/node"], health: [`${baseUrl}/h7`] },
					},
				};
				await agent.point("roles/provider", 1);
				const tRestart = performance.now();
				await agent.restartRole(config, "provider");
				await agent.assertSwitched(config, ["provider", "folder", "edge", "worker"]);
				const healthAndSwitchMs = performance.now() - tRestart;
				return { stageMs, healthAndSwitchMs };
			},
		);

		return {
			metric: "node_agent_verify_stage_16mib_and_health_checks",
			verify_4x4mib_ms: roundMs(verifyMs),
			stage_4x4mib_ms: roundMs(healthResult.stageMs),
			restart_health_and_switch_loopback_ms: roundMs(healthResult.healthAndSwitchMs),
		};
	} finally {
		try {
			chmodSync(join(dir, "root/opt/qorpera-node/releases/1"), 0o700);
		} catch {}
		rmSync(dir, { recursive: true, force: true });
	}
}

async function benchCat02Database(livePg) {
	if (!livePg) {
		return {
			metric: "company_data_gateway_live_pg_required",
			status: "pass --live-pg on Linux with Docker to benchmark live PostgreSQL 17.6",
			pool_keeper_size: POOL_SIZE.qorpera_data_keeper,
			pool_read_size: POOL_SIZE.r,
			pool_write_size: POOL_SIZE.w,
		};
	}
	if (!dockerUsable) {
		throw new Error("--live-pg requires Linux with Docker");
	}
	const h = createGatewayHarness();
	await h.start();
	try {
		h.put(ENV_A, {
			"data/desk/database.toml": 'format = "qorpera.database/v1"\nname = "Desk"\n',
			"data/desk/tables/001-tickets.sql":
				"create table tickets (id bigint generated always as identity primary key, title text not null);\n",
			"data/desk/actions/open-ticket.sql":
				"-- Open a ticket called :title.\ninsert into tickets (title) values (:title);\n",
		});
		const applied = await h.ask(h.owner, "apply", { database: "desk" });
		if (applied.status !== 200) {
			throw new Error(`live PG apply failed (${applied.status}): ${JSON.stringify(applied.value)}`);
		}
		const warm = await h.ask(h.owner, "change", {
			database: "desk",
			change: "open-ticket",
			params: { title: "warmup" },
		});
		if (warm.status !== 200 || warm.value.changed !== 1) {
			throw new Error(`live PG warmup change failed (${warm.status}): ${JSON.stringify(warm.value)}`);
		}

		return await h.withGateway({ limits: LIMITS_HERE }, async (gw) => {
			let unwatchedQueries = 0;
			let sizeQueries = 0;
			let sizeTargetSkips = 0;
			const targetDb = companyDatabase(ENV_A);
			const origClientQuery = pg.Client.prototype.query;
			const origPoolQuery = pg.Pool.prototype.query;
			pg.Client.prototype.query = function (config, values, callback) {
				const text = typeof config === "string" ? config : config?.text;
				if (typeof text === "string" && text.includes("qorpera_data.unwatched")) {
					unwatchedQueries += 1;
				}
				return origClientQuery.call(this, config, values, callback);
			};
			pg.Pool.prototype.query = function (config, values, callback) {
				const text = typeof config === "string" ? config : config?.text;
				if (typeof text === "string" && text.includes("pg_catalog.pg_database_size")) {
					sizeQueries += 1;
					const skipList = Array.isArray(values?.[0]) ? values[0] : [];
					if (skipList.includes(targetDb)) sizeTargetSkips += 1;
				}
				return origPoolQuery.call(this, config, values, callback);
			};
			try {
				const tChanges = performance.now();
				for (let i = 0; i < 60; i += 1) {
					const res = await h.ask(h.owner, "change", {
						database: "desk",
						change: "open-ticket",
						params: { title: `bench-${i}` },
					});
					if (res.status !== 200 || res.value.changed !== 1) {
						throw new Error(`live PG change ${i} failed (${res.status}): ${JSON.stringify(res.value)}`);
					}
				}
				const change60Ms = performance.now() - tChanges;

				const tWatch = performance.now();
				for (let i = 0; i < 20; i += 1) {
					await gw.watchOnce();
				}
				const watchOnce20Ms = performance.now() - tWatch;

				return {
					metric: "company_data_gateway_live_postgres_17_6",
					pool_keeper_size: POOL_SIZE.qorpera_data_keeper,
					pool_read_size: POOL_SIZE.r,
					pool_write_size: POOL_SIZE.w,
					change_60_ms: roundMs(change60Ms),
					unwatched_schema_queries: unwatchedQueries,
					watch_once_20_ms: roundMs(watchOnce20Ms),
					size_queries: sizeQueries,
					size_target_db_skips: sizeTargetSkips,
				};
			} finally {
				pg.Client.prototype.query = origClientQuery;
				pg.Pool.prototype.query = origPoolQuery;
			}
		});
	} finally {
		await h.stop();
	}
}

async function benchCat04CodingWork() {
	return withHttpServer(
		(req, res) => {
			setTimeout(() => {
				res.writeHead(200, { "content-type": "application/json" });
				if (req.url?.includes("/comments")) {
					res.end(JSON.stringify([{ user: { login: "bob" }, body: "LGTM", created_at: "2026-11-01T00:00:00Z" }]));
					return;
				}
				if (req.url?.includes("/files")) {
					res.end(JSON.stringify([{ filename: "src/app.ts", status: "modified", additions: 10, deletions: 2 }]));
					return;
				}
				res.end(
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
				);
			}, 12);
		},
		async (baseUrl) => {
			const loopbackFetch = (target, init) => {
				const parsed = new URL(String(target));
				return fetch(`${baseUrl}${parsed.pathname}${parsed.search}`, init);
			};
			const adapters = createGitHubConnectorAdapters(loopbackFetch);
			const getIssue = adapters.find((a) => a.operationId.endsWith("get_issue"));
			const getPr = adapters.find((a) => a.operationId.endsWith("get_pull_request"));

			const tIssue = performance.now();
			for (let i = 0; i < 5; i += 1) {
				await getIssue.execute({
					arguments: { owner: "org", repository: "repo", number: 7, comment_limit: 5 },
					credentials: { access_token: "ghp_123456789012345678901234" },
					credentialName: "access_token",
					destinationOrigin: "https://api.github.com",
					idempotencyKey: `github-issue-${i}`,
					signal: new AbortController().signal,
				});
			}
			const issueMs = performance.now() - tIssue;

			const tPr = performance.now();
			for (let i = 0; i < 5; i += 1) {
				await getPr.execute({
					arguments: { owner: "org", repository: "repo", number: 7 },
					credentials: { access_token: "ghp_123456789012345678901234" },
					credentialName: "access_token",
					destinationOrigin: "https://api.github.com",
					idempotencyKey: `github-pr-${i}`,
					signal: new AbortController().signal,
				});
			}
			const prMs = performance.now() - tPr;

			return {
				metric: "github_get_issue_and_pr_5x_loopback_12ms_rtt",
				get_issue_5x_ms: roundMs(issueMs),
				get_pr_5x_ms: roundMs(prMs),
			};
		},
	);
}

async function benchCat05ComputerUse() {
	const rawRgba1400x900 = makeTestPng(1400, 900, 6);
	const cleanRgb1280x720 = makeTestPng(1280, 720, 2);

	const tResize = performance.now();
	let resizeView;
	for (let i = 0; i < 3; i += 1) {
		resizeView = folderImageView(rawRgba1400x900, { maxWidth: 1280, maxHeight: 720 });
	}
	const resizeMs = (performance.now() - tResize) / 3;

	const tFullRgb = performance.now();
	for (let i = 0; i < 3; i += 1) {
		folderImageView(cleanRgb1280x720, { fastPathValidPng: false });
	}
	const fullRgbMs = (performance.now() - tFullRgb) / 3;

	const tFastRgb = performance.now();
	let fastView;
	for (let i = 0; i < 10; i += 1) {
		fastView = folderImageView(cleanRgb1280x720, { fastPathValidPng: true });
	}
	const fastRgbMs = (performance.now() - tFastRgb) / 10;

	const bgra = Buffer.allocUnsafe(1280 * 720 * 4);
	for (let i = 0; i < bgra.length; i += 4) {
		bgra[i] = (i * 3) & 0xff;
		bgra[i + 1] = (i * 7) & 0xff;
		bgra[i + 2] = (i * 11) & 0xff;
		bgra[i + 3] = 255;
	}
	const tDesktop = performance.now();
	let desktopPng;
	for (let i = 0; i < 5; i += 1) {
		desktopPng = await encodeDesktopPng(1280, 720, bgra);
	}
	const desktopEncodeMs = (performance.now() - tDesktop) / 5;

	const rects = Array.from({ length: 4096 }, (_, i) => ({
		x: (i * 37) % 1800,
		y: (i * 53) % 1000,
		width: 64 + (i % 128),
		height: 32 + (i % 64),
		pixels: Buffer.alloc(0),
	}));
	const tVis = performance.now();
	let keptCount = 0;
	for (let i = 0; i < 20; i += 1) {
		keptCount = visibleRects(rects).length;
	}
	const visibleRectsMs = (performance.now() - tVis) / 20;

	return {
		metric: "computer_use_image_view_and_desktop_stream",
		resize_1400x900_to_1120x720_ms: roundMs(resizeMs),
		resize_output_bytes: resizeView.png.byteLength,
		rgb_1280x720_reencode_ms: roundMs(fullRgbMs),
		rgb_1280x720_fast_path_ms: roundMs(fastRgbMs),
		rgb_1280x720_fast_path_speedup_x: ratio(fullRgbMs, fastRgbMs),
		fast_path_output_bytes: fastView.png.byteLength,
		desktop_encode_png_1280x720_ms: roundMs(desktopEncodeMs),
		desktop_encode_png_bytes: desktopPng.byteLength,
		visible_rects_4096_ms: roundMs(visibleRectsMs),
		visible_rects_kept: keptCount,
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

	const tAfter = performance.now();
	let out = "";
	for (let i = 0; i < 20; i += 1) out = folderSearchText(page, seal);
	const afterMs = performance.now() - tAfter;

	return {
		metric: "folder_search_text_fit_600_hits_x20",
		after_ms: roundMs(afterMs),
		output_bytes: Buffer.byteLength(out),
	};
}

async function benchCat07ReadsWritesAndStorage() {
	const dir = mkdtempSync(join(tmpdir(), "bench-journal-"));
	try {
		const journal = new ObjectGatewayJournal(dir, 100);
		const tAudit = performance.now();
		for (let i = 0; i < 50; i += 1) {
			await journal.audit({ seq: i, action: "folder_object_removed", sha256: String(i).padStart(64, "a") });
		}
		const audit50Ms = performance.now() - tAudit;

		const gcResult = await withHttpServer(
			(_req, res) => {
				setTimeout(() => {
					res.writeHead(200, { "content-type": "application/json" });
					res.end('{"ok":true}');
				}, 8);
			},
			async (baseUrl) => {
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
						removeSupabase: async (obj) => {
							const r = await fetch(`${baseUrl}/supa/${obj.path}`, { method: "DELETE" });
							await r.text();
						},
						removeNas: async (obj) => {
							const r = await fetch(`${baseUrl}/nas/${obj.path}`, { method: "DELETE" });
							await r.text();
						},
					});
				const t4 = performance.now();
				await makeProvider(4).remove(objects, "lease-4");
				const c4Ms = performance.now() - t4;

				const t12 = performance.now();
				await makeProvider(12).remove(objects, "lease-12");
				const c12Ms = performance.now() - t12;
				return { c4Ms, c12Ms };
			},
		);

		return {
			metric: "journal_audit_50_fsync_and_artifact_gc_48_loopback",
			journal_audit_50_ms: roundMs(audit50Ms),
			artifact_gc_48_conc4_ms: roundMs(gcResult.c4Ms),
			artifact_gc_48_conc12_ms: roundMs(gcResult.c12Ms),
			artifact_gc_speedup_x: ratio(gcResult.c4Ms, gcResult.c12Ms),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function benchCat08NetworkSecurity() {
	const refreshToken = "1//bench-refresh-token-value-1234567890";
	const oauthResult = await withHttpServer(
		(_req, res) => {
			setTimeout(() => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ access_token: "ya29.bench-access-token-1234567890", expires_in: 3600 }));
			}, 6);
		},
		async (baseUrl) => {
			let tokenHits = 0;
			const oauthFetch = async (_target, init) => {
				tokenHits += 1;
				return fetch(`${baseUrl}/token`, init);
			};
			const exchange = createGoogleAccessTokenExchange({ clientId: "cid", clientSecret: "csec" });

			const tConc = performance.now();
			await Promise.all(
				Array.from({ length: 20 }, () => exchange(refreshToken, oauthFetch, new AbortController().signal)),
			);
			const conc20Ms = performance.now() - tConc;
			const concHits = tokenHits;

			const tSeqUncached = performance.now();
			for (let i = 0; i < 25; i += 1) {
				const r = await oauthFetch(`${baseUrl}/token`, { method: "POST" });
				await r.json();
			}
			const seq25UncachedMs = performance.now() - tSeqUncached;

			const tSeqCached = performance.now();
			for (let i = 0; i < 25; i += 1) {
				await exchange(refreshToken, oauthFetch, new AbortController().signal);
			}
			const seq25CachedMs = performance.now() - tSeqCached;

			return { conc20Ms, concHits, seq25UncachedMs, seq25CachedMs };
		},
	);

	const certDir = mkdtempSync(join(tmpdir(), "bench-dp-certs-"));
	let mtlsResult;
	try {
		const clientCert = generateCert(certDir, "client", "qorpera-oces-bench");
		const serverCert = generateCert(certDir, "server", "localhost");
		let handshakes = 0;
		const httpsSrv = createHttpsServer(
			{ key: serverCert.keyPem, cert: serverCert.certPem, requestCert: true, rejectUnauthorized: false },
			(_req, res) => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end('{"content":[],"totalPages":1}');
			},
		);
		httpsSrv.on("secureConnection", () => {
			handshakes += 1;
		});
		await new Promise((resolvePromise) => httpsSrv.listen(0, "127.0.0.1", resolvePromise));
		const port = httpsSrv.address().port;
		try {
			handshakes = 0;
			const tUnpooled = performance.now();
			for (let i = 0; i < 25; i += 1) {
				await new Promise((resolvePromise, rejectPromise) => {
					const req = httpsRequest(
						{
							host: "localhost",
							port,
							servername: "localhost",
							ca: serverCert.certPem,
							cert: clientCert.certPem,
							key: clientCert.keyPem,
							minVersion: "TLSv1.2",
							method: "GET",
							path: `/apis/v1/memos/${i}`,
							agent: false,
						},
						(res) => {
							res.resume();
							res.once("end", resolvePromise);
						},
					);
					req.once("error", rejectPromise);
					req.end();
				});
			}
			const unpooledMs = performance.now() - tUnpooled;
			const unpooledHandshakes = handshakes;

			handshakes = 0;
			const send = digitalPostTransport(
				{ environment: "test", certificatePem: clientCert.certPem, privateKeyPem: clientCert.keyPem },
				{ host: "localhost", port, ca: serverCert.certPem },
			);
			const ac = new AbortController();
			const tPooled = performance.now();
			for (let i = 0; i < 25; i += 1) {
				const ans = await send({ method: "GET", path: `/apis/v1/memos/${i}`, headers: {} }, 4096, 5000, ac.signal);
				if (ans.status !== 200) throw new Error(`Digital Post bench HTTP ${ans.status}`);
			}
			const pooledMs = performance.now() - tPooled;
			const pooledHandshakes = handshakes;

			mtlsResult = { unpooledMs, pooledMs, unpooledHandshakes, pooledHandshakes };
		} finally {
			await new Promise((resolvePromise) => httpsSrv.close(() => resolvePromise()));
		}
	} finally {
		rmSync(certDir, { recursive: true, force: true });
	}

	const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const app = {
		applicationId: "app-bench",
		privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
	};
	const tJwtBefore = performance.now();
	for (let i = 0; i < 40; i += 1) {
		enableBankingToken(app, privateKey, new Date());
	}
	const jwtUncachedMs = performance.now() - tJwtBefore;

	const banking = new EnableBankingClient(
		app,
		async () => new Response(JSON.stringify({ balances: [] }), { status: 200 }),
	);
	const tJwtAfter = performance.now();
	for (let i = 0; i < 40; i += 1) {
		await banking.balances("acct-bench", new AbortController().signal);
	}
	const jwtCachedMs = performance.now() - tJwtAfter;

	const unblockResult = await withHttpServer(
		(req, res) => {
			setTimeout(() => {
				res.writeHead(200, { "content-type": "application/json" });
				if (req.url?.includes("/token")) {
					res.end(JSON.stringify({ access_token: "ya29.bench-access-token-1234567890", expires_in: 3600 }));
					return;
				}
				if (req.url?.endsWith("/filters") && req.method === "GET") {
					res.end(
						JSON.stringify({
							filter: [
								{ id: "f1", criteria: { from: "spam@example.com" }, action: { addLabelIds: ["TRASH"] } },
								{ id: "f2", criteria: { from: "spam@example.com" }, action: { addLabelIds: ["TRASH"] } },
								{ id: "f3", criteria: { from: "spam@example.com" }, action: { addLabelIds: ["TRASH"] } },
								{ id: "f4", criteria: { from: "spam@example.com" }, action: { addLabelIds: ["TRASH"] } },
							],
						}),
					);
					return;
				}
				res.end(JSON.stringify({ id: "ok" }));
			}, 8);
		},
		async (baseUrl) => {
			const adapters = createGmailConnectorAdapters({
				client: { clientId: "cid", clientSecret: "csec" },
				fetch: (target, init) => {
					const parsed = new URL(String(target));
					return fetch(`${baseUrl}${parsed.pathname}${parsed.search}`, init);
				},
			});
			const blockSender = adapters.find((a) => a.operationId.endsWith("block_sender"));
			const t0 = performance.now();
			await blockSender.execute({
				arguments: { sender: "spam@example.com", unblock: true },
				credentials: { refresh_token: refreshToken },
				credentialName: "refresh_token",
				destinationOrigin: "https://gmail.googleapis.com",
				idempotencyKey: "unblock-1",
				signal: new AbortController().signal,
			});
			return performance.now() - t0;
		},
	);

	return {
		metric: "oauth_cache_digital_post_mtls_and_enable_banking_jwt",
		oauth_20_concurrent_ms: roundMs(oauthResult.conc20Ms),
		oauth_20_concurrent_upstream_calls: oauthResult.concHits,
		oauth_25_seq_uncached_ms: roundMs(oauthResult.seq25UncachedMs),
		oauth_25_seq_cached_ms: roundMs(oauthResult.seq25CachedMs),
		oauth_25_seq_speedup_x: ratio(oauthResult.seq25UncachedMs, oauthResult.seq25CachedMs),
		digital_post_25_mtls_unpooled_ms: roundMs(mtlsResult.unpooledMs),
		digital_post_25_mtls_pooled_ms: roundMs(mtlsResult.pooledMs),
		digital_post_mtls_speedup_x: ratio(mtlsResult.unpooledMs, mtlsResult.pooledMs),
		digital_post_handshakes_unpooled: mtlsResult.unpooledHandshakes,
		digital_post_handshakes_pooled: mtlsResult.pooledHandshakes,
		enable_banking_40_jwt_uncached_ms: roundMs(jwtUncachedMs),
		enable_banking_40_jwt_cached_ms: roundMs(jwtCachedMs),
		enable_banking_jwt_speedup_x: ratio(jwtUncachedMs, jwtCachedMs),
		gmail_unblock_4_filters_loopback_ms: roundMs(unblockResult),
	};
}

async function benchCat09OrchestrationAndMail() {
	const rawMalformedRows = Array.from({ length: 16 }, (_, i) => ({
		mailId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
		leaseId: `10000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
		from: "",
		to: [],
		cc: [],
		subject: "bad",
		text: "bad",
		attemptCount: 1,
		headers: {},
	}));

	const mailResult = await withHttpServer(
		(_req, res) => {
			setTimeout(() => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end('{"ok":true}');
			}, 8);
		},
		async (baseUrl) => {
			let failCalls = 0;
			const req = new Request("https://edge.local/mail-outbox", {
				method: "POST",
				headers: { apikey: "worker-key" },
			});
			const t0 = performance.now();
			const res = await handleMailOutbox(req, {
				keys: ["worker-key"],
				pace: 0,
				sender: {
					send: async () => randomUUID(),
					messageId: async () => null,
				},
				store: () => ({
					claim: async () => rawMalformedRows,
					complete: async () => {},
					fail: async (mailId) => {
						failCalls += 1;
						const r = await fetch(`${baseUrl}/fail/${mailId}`, { method: "POST" });
						await r.text();
					},
					messageIdsDue: async () => [],
					recordMessageId: async () => {},
				}),
			});
			const body = await res.json();
			const elapsedMs = performance.now() - t0;
			if (res.status !== 200 || body.rejected !== 16 || failCalls !== 16) {
				throw new Error(`mail-outbox bench invalid outcome: status=${res.status} rejected=${body.rejected} failCalls=${failCalls}`);
			}
			return { elapsedMs, rejected: body.rejected, failCalls };
		},
	);

	const boundaryResult = await withHttpServer(
		(_req, res) => {
			setTimeout(() => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end('{"content":"ok"}');
			}, 10);
		},
		async (baseUrl) => {
			const ac = new AbortController();
			const tool = {
				name: "bench_read",
				description: "Read item",
				source: "company_file",
				parallelRead: true,
				inputSchema: {
					type: "object",
					properties: { id: { type: "number" } },
					required: ["id"],
					additionalProperties: false,
				},
				parseArguments: (v) => v,
				execute: async (args) => {
					const r = await fetch(`${baseUrl}/item/${args.id}`);
					return { kind: "text", value: await r.text() };
				},
			};
			const boundary = new CloudNativeToolBoundary({
				companyId: randomUUID(),
				runId: randomUUID(),
				tools: [tool],
				assertActive: async () => {},
				signal: ac.signal,
			});
			const t0 = performance.now();
			const replies = await Promise.all(
				Array.from({ length: 16 }, (_, i) => boundary.invoke(`call_${i}`, "qorpera", "bench_read", { id: i })),
			);
			const elapsedMs = performance.now() - t0;
			if (!replies.every((r) => r.success)) throw new Error("CloudNativeToolBoundary parallel read failed");
			return { elapsedMs };
		},
	);

	return {
		metric: "mail_outbox_16_rejected_and_tool_boundary_16_parallel_reads",
		mail_outbox_16_rejected_ms: roundMs(mailResult.elapsedMs),
		mail_outbox_rejected_verified: mailResult.rejected,
		tool_boundary_16_parallel_reads_ms: roundMs(boundaryResult.elapsedMs),
	};
}

async function benchCat10ReleaseKeysAndScan() {
	const dir = mkdtempSync(join(tmpdir(), "bench-releases-"));
	try {
		const keysDir = join(dir, "keys");
		const releasesDir = join(dir, "releases");
		mkdirSync(keysDir, { recursive: true, mode: 0o755 });
		mkdirSync(releasesDir, { recursive: true, mode: 0o755 });
		const keyPairs = [];
		for (let k = 0; k < 4; k += 1) {
			const { privateKey, publicKey } = generateKeyPairSync("ed25519");
			const spkiDer = publicKey.export({ type: "spki", format: "der" });
			const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
			const id = createHash("sha256").update(spkiDer).digest("hex").slice(0, 16);
			writeFileSync(join(keysDir, `${id}.pem`), pem, { mode: 0o644 });
			keyPairs.push({ id, privateKey });
		}
		const owner = process.getuid ? process.getuid() : 0;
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
			const signer = keyPairs[(r - 1) % keyPairs.length];
			const sig = sign(null, releaseJson, signer.privateKey).toString("base64");
			writeFileSync(join(rDir, "release.json"), releaseJson);
			writeFileSync(join(rDir, "release.sig"), sig);
		}
		const t0 = performance.now();
		const keys = await readReleaseKeys({ folder: keysDir, legacy: join(dir, "missing.pem"), owner });
		const images = await readNodeReleaseImages(releasesDir, {
			folder: keysDir,
			legacy: join(dir, "missing.pem"),
			owner,
		});
		const afterMs = performance.now() - t0;
		if (keys.length !== 4 || images.size !== 16) {
			throw new Error(`release verify bench mismatch: keys=${keys.length} images=${images.size}`);
		}
		return {
			metric: "release_4_distinct_keys_and_16_signed_releases_verify",
			after_ms: roundMs(afterMs),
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
				"qorpera-cargo-registry:/usr/local/cargo/registry",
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
		schema: "qorpera.benchmark-results/v2",
		ranAt: new Date().toISOString(),
		nodeVersion: process.version,
		platform: `${process.platform}-${process.arch}`,
		categories: {
			"01_startup_and_provisioning": await benchCat01StartupAndNodeAgent(),
			"02_database_and_sql": await benchCat02Database(args.livePg),
			"04_coding_work_and_git": await benchCat04CodingWork(),
			"05_computer_use_and_desktop": await benchCat05ComputerUse(),
			"06_search_and_indexing_ts": benchCat06SearchText(),
			"07_reads_writes_and_storage": await benchCat07ReadsWritesAndStorage(),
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
