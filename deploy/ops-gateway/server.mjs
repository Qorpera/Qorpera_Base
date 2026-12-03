import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DeployManager } from "./deploys.mjs";
import { createFleetAdapter, redactSensitiveOutput, summarizeHealthSample } from "./fleet.mjs";
import { ShellManager } from "./shells.mjs";
import { AUTOMATION_SCOPES, OpsStore } from "./store.mjs";
import { TestRunManager } from "./test-runs.mjs";
import {
	buildAuthenticationOptions,
	buildRegistrationOptions,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from "./webauthn.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_PATH = join(HERE, "ui.html");
const CSRF_HEADER = "x-qorpera-ops-csrf";

function parseCookies(header) {
	const out = {};
	if (typeof header !== "string" || !header) return out;
	for (const part of header.split(";")) {
		const eq = part.indexOf("=");
		if (eq < 1) continue;
		const key = part.slice(0, eq).trim();
		const value = part.slice(eq + 1).trim();
		if (key) out[key] = decodeURIComponent(value);
	}
	return out;
}

function readJsonBody(req, maxBytes) {
	return new Promise((resolvePromise, rejectPromise) => {
		const chunks = [];
		let total = 0;
		let rejected = false;
		req.on("data", (chunk) => {
			if (rejected) return;
			total += chunk.length;
			if (total > maxBytes) {
				rejected = true;
				rejectPromise(Object.assign(new Error(`Request body exceeds ${maxBytes} bytes`), { statusCode: 413 }));
				req.resume();
				return;
			}
			chunks.push(chunk);
		});
		req.on("error", (error) => {
			if (!rejected) {
				rejected = true;
				rejectPromise(error);
			}
		});
		req.on("end", () => {
			if (rejected) return;
			const raw = Buffer.concat(chunks).toString("utf8").trim();
			if (!raw) {
				resolvePromise({});
				return;
			}
			try {
				resolvePromise(JSON.parse(raw));
			} catch {
				rejectPromise(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
			}
		});
	});
}

function sendJson(res, status, payload, extraHeaders = {}) {
	const body = `${JSON.stringify(payload)}\n`;
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(body, "utf8"),
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		"x-frame-options": "DENY",
		"referrer-policy": "no-referrer",
		...extraHeaders,
	});
	res.end(body);
}

function sendSseHeaders(res, extraHeaders = {}) {
	res.writeHead(200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-store",
		connection: "keep-alive",
		"x-accel-buffering": "no",
		"x-content-type-options": "nosniff",
		"x-frame-options": "DENY",
		"referrer-policy": "no-referrer",
		...extraHeaders,
	});
}

function writeSseEvent(res, event, data) {
	const serialized = typeof data === "string" ? data : JSON.stringify(data);
	const lines = serialized.split("\n").map((line) => `data: ${line}`);
	res.write(`event: ${event}\n${lines.join("\n")}\n\n`);
}

function makeSessionCookie(name, value, { isHttps, crossOriginAllowed, maxAgeSeconds }) {
	const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly"];
	if (isHttps) parts.push("Secure");
	parts.push(isHttps && crossOriginAllowed ? "SameSite=None" : "SameSite=Lax");
	if (maxAgeSeconds !== undefined) parts.push(`Max-Age=${maxAgeSeconds}`);
	return parts.join("; ");
}

export function createOpsGatewayApp(config, overrides = {}) {
	const store =
		overrides.store ??
		new OpsStore(config.stateDir, {
			sessionTtlSeconds: config.limits.sessionTtlSeconds,
			challengeTtlSeconds: config.limits.challengeTtlSeconds,
		});
	const fleet = overrides.fleet ?? createFleetAdapter(config, overrides.fleetOverrides);
	const testRuns = overrides.testRuns ?? new TestRunManager(config, store, overrides.testRunOverrides);
	const deploys = overrides.deploys ?? new DeployManager(config, store, overrides.deployOverrides);
	const shells = overrides.shells ?? new ShellManager(config, store, overrides.shellOverrides);
	const isHttps = config.publicOrigin.startsWith("https://");
	const cookieName = isHttps ? "__Host-qorpera_ops_session" : "qorpera_ops_session";
	const crossOriginAllowed = config.allowedOrigins.length > 1;
	const uiHtml = readFileSync(UI_PATH, "utf8");
	const enableHealthSampler = overrides.enableHealthSampler === true;
	const healthSampleIntervalMs = Number(overrides.healthSampleIntervalMs) || 60_000;
	let lastHealthSampleMs = 0;
	let healthTimer = null;
	let healthInFlight = null;
	let closing = false;

	function recordHealthSample(health, { force = false } = {}) {
		const now = Date.now();
		if (!force && now - lastHealthSampleMs < healthSampleIntervalMs) return;
		lastHealthSampleMs = now;
		try {
			store.appendHealthSample(summarizeHealthSample(health));
		} catch {}
	}

	function fetchFleetHealthCoalesced({ record = !enableHealthSampler, forceRecord = false } = {}) {
		if (healthInFlight) {
			if (forceRecord && !healthInFlight.willRecord) {
				healthInFlight.willRecord = true;
				healthInFlight.forceRecord = true;
			}
			return healthInFlight.promise;
		}
		const entry = { willRecord: Boolean(record || forceRecord), forceRecord: Boolean(forceRecord), promise: null };
		entry.promise = Promise.resolve()
			.then(() => fleet.getFleetHealth())
			.then((health) => {
				if (!closing && entry.willRecord) recordHealthSample(health, { force: entry.forceRecord });
				return health;
			})
			.finally(() => {
				if (healthInFlight === entry) healthInFlight = null;
			});
		healthInFlight = entry;
		return entry.promise;
	}

	async function sampleHealthNow() {
		if (closing || Object.keys(config.nodes).length === 0) return null;
		try {
			return await fetchFleetHealthCoalesced({ record: true, forceRecord: true });
		} catch {
			return null;
		}
	}

	function corsHeaders(req) {
		const origin = req.headers.origin;
		if (typeof origin !== "string" || !origin) return {};
		if (!config.allowedOrigins.includes(origin)) return null;
		return {
			"access-control-allow-origin": origin,
			"access-control-allow-credentials": "true",
			"access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
			"access-control-allow-headers": "Authorization, Content-Type, X-Qorpera-Ops-Csrf",
			vary: "Origin",
		};
	}

	function resolveClientKey(req) {
		const cfIp = req.headers["cf-connecting-ip"];
		if (typeof cfIp === "string" && cfIp.trim()) return cfIp.trim().slice(0, 64);
		return String(req.socket?.remoteAddress ?? "unknown").slice(0, 64);
	}

	function resolveActor(req) {
		const authHeader = req.headers.authorization;
		if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
			const rawToken = authHeader.slice("Bearer ".length).trim();
			const token = store.authenticateAutomationToken(rawToken);
			if (!token) return { kind: "invalid_token" };
			return {
				kind: "token",
				id: token.id,
				name: token.name,
				prefix: token.prefix,
				scopes: token.scopes,
				viaCookie: false,
			};
		}
		const cookies = parseCookies(req.headers.cookie);
		const sessionToken = cookies[cookieName];
		if (sessionToken) {
			const session = store.verifyOwnerSession(sessionToken);
			if (!session) return { kind: "anonymous" };
			return {
				kind: "owner",
				id: config.owner.id,
				sessionId: session.id,
				sessionToken,
				scopes: ["owner", ...AUTOMATION_SCOPES],
				viaCookie: true,
			};
		}
		return { kind: "anonymous" };
	}

	function checkCsrfIfCookieWrite(req, actor) {
		if (!actor.viaCookie) return true;
		if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return true;
		if (req.headers[CSRF_HEADER] !== "1") return false;
		const origin = req.headers.origin;
		if (typeof origin === "string" && origin.length > 0 && !config.allowedOrigins.includes(origin)) return false;
		return true;
	}

	function authorize(req, res, cors, { requireOwner = false, requireScope = null } = {}) {
		const actor = resolveActor(req);
		if (actor.kind === "invalid_token") {
			store.appendAudit({
				actorKind: "anonymous",
				actorId: "invalid-token",
				method: req.method,
				path: req.url,
				action: "auth.rejected",
				status: 401,
			});
			sendJson(res, 401, { error: "Invalid or revoked bearer token" }, cors);
			return null;
		}
		if (actor.kind === "anonymous") {
			sendJson(res, 401, { error: "Authentication required" }, cors);
			return null;
		}
		if (!checkCsrfIfCookieWrite(req, actor)) {
			sendJson(res, 403, { error: "Missing CSRF header or disallowed origin" }, cors);
			return null;
		}
		if (requireOwner && actor.kind !== "owner") {
			store.appendAudit({
				actorKind: actor.kind,
				actorId: actor.id,
				method: req.method,
				path: req.url,
				action: "auth.owner_required",
				status: 403,
			});
			sendJson(res, 403, { error: "Owner sign-in is required for this action" }, cors);
			return null;
		}
		if (requireScope && actor.kind !== "owner" && !actor.scopes.includes(requireScope)) {
			store.appendAudit({
				actorKind: actor.kind,
				actorId: actor.id,
				method: req.method,
				path: req.url,
				action: "auth.scope_denied",
				target: requireScope,
				status: 403,
			});
			sendJson(res, 403, { error: `Token lacks required scope: ${requireScope}` }, cors);
			return null;
		}
		return actor;
	}

	function audit(actor, req, action, status, target = null, detail = null) {
		store.appendAudit({
			actorKind: actor?.kind ?? "anonymous",
			actorId: actor?.id ?? "anonymous",
			method: req.method,
			path: new URL(req.url, config.publicOrigin).pathname,
			action,
			target,
			status,
			detail,
		});
	}

	async function handleRequest(req, res) {
		const cors = corsHeaders(req);
		if (cors === null) {
			sendJson(res, 403, { error: "Origin not allowed" });
			return;
		}
		if (req.method === "OPTIONS") {
			res.writeHead(204, { ...cors, "cache-control": "no-store" });
			res.end();
			return;
		}

		const url = new URL(req.url, config.publicOrigin);
		const pathname = url.pathname;

		try {
			if (req.method === "GET" && pathname === "/healthz") {
				sendJson(res, 200, { ok: true, service: "qorpera-ops-gateway", phase: 3 }, cors);
				return;
			}

			if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
				res.writeHead(200, {
					"content-type": "text/html; charset=utf-8",
					"cache-control": "no-store",
					"x-content-type-options": "nosniff",
					"x-frame-options": "DENY",
					"referrer-policy": "no-referrer",
					"content-security-policy":
						"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
				});
				res.end(uiHtml);
				return;
			}

			if (req.method === "GET" && pathname === "/v1/auth/state") {
				const actor = resolveActor(req);
				const summary = store.getOwnerSummary();
				sendJson(
					res,
					200,
					{
						...summary,
						publicOrigin: config.publicOrigin,
						rpId: config.rpId,
						owner: { name: config.owner.name, displayName: config.owner.displayName },
						authenticated: actor.kind === "owner" || actor.kind === "token",
						actor:
							actor.kind === "owner"
								? { kind: "owner", id: actor.id, sessionId: actor.sessionId }
								: actor.kind === "token"
									? { kind: "token", id: actor.id, name: actor.name, scopes: actor.scopes }
									: null,
						availableScopes: AUTOMATION_SCOPES,
					},
					cors,
				);
				return;
			}

			if (req.method === "POST" && pathname === "/v1/auth/enroll/options") {
				if (req.headers[CSRF_HEADER] !== "1") {
					sendJson(res, 403, { error: "Missing CSRF header" }, cors);
					return;
				}
				const clientKey = resolveClientKey(req);
				const body = await readJsonBody(req, config.limits.maxRequestBodyBytes);
				const summary = store.getOwnerSummary();
				const actor = resolveActor(req);
				let enrollmentMode = "owner";
				if (!summary.enrolled) {
					const bootCheck = store.verifyBootstrapToken(body.bootstrapToken, clientKey);
					if (!bootCheck.ok) {
						const status = bootCheck.reason === "rate_limited" ? 429 : 401;
						audit(null, req, "auth.enroll_options", status, null, bootCheck.reason);
						sendJson(
							res,
							status,
							{ error: status === 429 ? "Too many failed attempts; try later" : "Valid bootstrap enrollment token required" },
							cors,
						);
						return;
					}
					enrollmentMode = "bootstrap";
				} else if (actor.kind !== "owner") {
					sendJson(res, 401, { error: "Sign in as owner to register an additional passkey" }, cors);
					return;
				}
				const challenge = store.issueChallenge(
					"enroll",
					{
						mode: enrollmentMode,
						label: typeof body.label === "string" ? body.label.slice(0, 80) : "Passkey",
					},
					clientKey,
				);
				const options = buildRegistrationOptions({
					rpId: config.rpId,
					rpName: config.rpName,
					owner: config.owner,
					challenge,
					excludeCredentials: store.listPasskeys(),
					requireUserVerification: config.limits.requireUserVerification,
				});
				sendJson(res, 200, { options }, cors);
				return;
			}

			if (req.method === "POST" && pathname === "/v1/auth/enroll/verify") {
				if (req.headers[CSRF_HEADER] !== "1") {
					sendJson(res, 403, { error: "Missing CSRF header" }, cors);
					return;
				}
				const clientKey = resolveClientKey(req);
				const body = await readJsonBody(req, config.limits.maxRequestBodyBytes);
				const challenge = typeof body.challenge === "string" ? body.challenge : "";
				const pending = store.consumeChallenge(challenge, "enroll");
				if (!pending) {
					sendJson(res, 400, { error: "Challenge missing, expired or already used" }, cors);
					return;
				}
				const summary = store.getOwnerSummary();
				const actor = resolveActor(req);
				if (pending.meta.mode === "bootstrap") {
					const bootCheck = summary.enrolled
						? { ok: false, reason: "already_enrolled" }
						: store.verifyBootstrapToken(body.bootstrapToken, clientKey);
					if (!bootCheck.ok) {
						const status = bootCheck.reason === "rate_limited" ? 429 : 401;
						audit(null, req, "auth.enroll_verify", status, null, bootCheck.reason);
						sendJson(res, status, { error: "Bootstrap token invalid or already used" }, cors);
						return;
					}
				} else if (actor.kind !== "owner") {
					sendJson(res, 401, { error: "Owner session required" }, cors);
					return;
				}
				const verified = verifyRegistrationResponse({
					response: body.response,
					expectedChallenge: challenge,
					expectedOrigins: [config.publicOrigin],
					expectedRpId: config.rpId,
					requireUserVerification: config.limits.requireUserVerification,
				});
				const passkey = store.addPasskey({
					...verified,
					label: typeof body.label === "string" && body.label.trim() ? body.label : pending.meta.label,
				});
				const headers = { ...cors };
				let sessionInfo = null;
				if (actor.kind !== "owner") {
					const created = store.createOwnerSession({
						method: "passkey_enroll",
						userAgent: req.headers["user-agent"] ?? "",
					});
					headers["set-cookie"] = makeSessionCookie(cookieName, created.sessionToken, {
						isHttps,
						crossOriginAllowed,
						maxAgeSeconds: config.limits.sessionTtlSeconds,
					});
					sessionInfo = { id: created.sessionId, expiresAt: created.expiresAt };
				}
				audit({ kind: "owner", id: config.owner.id }, req, "auth.passkey_enrolled", 200, passkey.id);
				sendJson(res, 200, { ok: true, passkey, session: sessionInfo }, headers);
				return;
			}

			if (req.method === "POST" && pathname === "/v1/auth/login/options") {
				if (req.headers[CSRF_HEADER] !== "1") {
					sendJson(res, 403, { error: "Missing CSRF header" }, cors);
					return;
				}
				const passkeys = store.listPasskeys();
				if (passkeys.length === 0) {
					sendJson(res, 409, { error: "Owner passkey is not enrolled yet" }, cors);
					return;
				}
				const challenge = store.issueChallenge("login", {}, resolveClientKey(req));
				const options = buildAuthenticationOptions({
					rpId: config.rpId,
					challenge,
					allowCredentials: passkeys,
					requireUserVerification: config.limits.requireUserVerification,
				});
				sendJson(res, 200, { options }, cors);
				return;
			}

			if (req.method === "POST" && pathname === "/v1/auth/login/verify") {
				if (req.headers[CSRF_HEADER] !== "1") {
					sendJson(res, 403, { error: "Missing CSRF header" }, cors);
					return;
				}
				const body = await readJsonBody(req, config.limits.maxRequestBodyBytes);
				const challenge = typeof body.challenge === "string" ? body.challenge : "";
				const pending = store.consumeChallenge(challenge, "login");
				if (!pending) {
					sendJson(res, 400, { error: "Challenge missing, expired or already used" }, cors);
					return;
				}
				const credentialId = typeof body.credentialId === "string" ? body.credentialId : "";
				const credential = store.findPasskeyByCredentialId(credentialId);
				if (!credential) {
					audit(null, req, "auth.login", 401, null, "unknown_credential");
					sendJson(res, 401, { error: "Unknown passkey credential" }, cors);
					return;
				}
				let newSignCount;
				try {
					({ newSignCount } = verifyAuthenticationResponse({
						response: body.response,
						credential,
						expectedChallenge: challenge,
						expectedOrigins: [config.publicOrigin],
						expectedRpId: config.rpId,
						requireUserVerification: config.limits.requireUserVerification,
					}));
				} catch (error) {
					audit(null, req, "auth.login", 401, credential.id, error.message);
					sendJson(res, 401, { error: error.message }, cors);
					return;
				}
				store.recordPasskeyUse(credential.credentialId, newSignCount);
				const created = store.createOwnerSession({
					method: "passkey",
					userAgent: req.headers["user-agent"] ?? "",
				});
				audit({ kind: "owner", id: config.owner.id }, req, "auth.login", 200, credential.id);
				sendJson(
					res,
					200,
					{ ok: true, session: { id: created.sessionId, expiresAt: created.expiresAt } },
					{
						...cors,
						"set-cookie": makeSessionCookie(cookieName, created.sessionToken, {
							isHttps,
							crossOriginAllowed,
							maxAgeSeconds: config.limits.sessionTtlSeconds,
						}),
					},
				);
				return;
			}

			if (req.method === "POST" && pathname === "/v1/auth/recovery") {
				if (req.headers[CSRF_HEADER] !== "1") {
					sendJson(res, 403, { error: "Missing CSRF header" }, cors);
					return;
				}
				const body = await readJsonBody(req, config.limits.maxRequestBodyBytes);
				const result = store.redeemRecoveryCode(body.code, resolveClientKey(req));
				if (!result.ok) {
					const status = result.reason === "rate_limited" ? 429 : 401;
					audit(null, req, "auth.recovery", status, null, result.reason);
					sendJson(
						res,
						status,
						{ error: result.reason === "rate_limited" ? "Too many failed attempts; try later" : "Invalid recovery code" },
						cors,
					);
					return;
				}
				const created = store.createOwnerSession({
					method: "recovery_code",
					userAgent: req.headers["user-agent"] ?? "",
				});
				audit({ kind: "owner", id: config.owner.id }, req, "auth.recovery", 200, null, `remaining=${result.remaining}`);
				sendJson(
					res,
					200,
					{
						ok: true,
						remainingRecoveryCodes: result.remaining,
						session: { id: created.sessionId, expiresAt: created.expiresAt },
					},
					{
						...cors,
						"set-cookie": makeSessionCookie(cookieName, created.sessionToken, {
							isHttps,
							crossOriginAllowed,
							maxAgeSeconds: config.limits.sessionTtlSeconds,
						}),
					},
				);
				return;
			}

			if (req.method === "POST" && pathname === "/v1/auth/logout") {
				const actor = resolveActor(req);
				if (actor.kind === "owner") {
					if (!checkCsrfIfCookieWrite(req, actor)) {
						sendJson(res, 403, { error: "Missing CSRF header" }, cors);
						return;
					}
					store.revokeOwnerSession(actor.sessionToken);
					audit(actor, req, "auth.logout", 200);
				}
				sendJson(
					res,
					200,
					{ ok: true },
					{
						...cors,
						"set-cookie": makeSessionCookie(cookieName, "", {
							isHttps,
							crossOriginAllowed,
							maxAgeSeconds: 0,
						}),
					},
				);
				return;
			}

			if (req.method === "GET" && pathname === "/v1/auth/passkeys") {
				const actor = authorize(req, res, cors, { requireOwner: true });
				if (!actor) return;
				sendJson(res, 200, { passkeys: store.listPasskeys() }, cors);
				return;
			}

			const deletePasskeyMatch = req.method === "DELETE" && /^\/v1\/auth\/passkeys\/([0-9a-f]{16})$/.exec(pathname);
			if (deletePasskeyMatch) {
				const actor = authorize(req, res, cors, { requireOwner: true });
				if (!actor) return;
				const id = deletePasskeyMatch[1];
				const outcome = store.deletePasskey(id);
				if (!outcome.ok) {
					const status = outcome.reason === "not_found" ? 404 : 409;
					sendJson(
						res,
						status,
						{ error: outcome.reason === "last_passkey" ? "Cannot delete the last enrolled passkey" : "Passkey not found" },
						cors,
					);
					return;
				}
				audit(actor, req, "auth.passkey_deleted", 200, id);
				sendJson(res, 200, { ok: true, id }, cors);
				return;
			}

			if (req.method === "GET" && pathname === "/v1/tokens") {
				const actor = authorize(req, res, cors, { requireOwner: true });
				if (!actor) return;
				sendJson(res, 200, { tokens: store.listAutomationTokens(), availableScopes: AUTOMATION_SCOPES }, cors);
				return;
			}

			if (req.method === "POST" && pathname === "/v1/tokens") {
				const actor = authorize(req, res, cors, { requireOwner: true });
				if (!actor) return;
				const body = await readJsonBody(req, config.limits.maxRequestBodyBytes);
				const created = store.createAutomationToken({
					name: body.name,
					scopes: body.scopes,
					expiresInDays: body.expiresInDays ?? 90,
				});
				audit(actor, req, "tokens.create", 201, created.id, `scopes=${created.scopes.join(",")}`);
				sendJson(res, 201, created, cors);
				return;
			}

			const revokeTokenMatch = req.method === "DELETE" && /^\/v1\/tokens\/([0-9a-f]{16})$/.exec(pathname);
			if (revokeTokenMatch) {
				const actor = authorize(req, res, cors, { requireOwner: true });
				if (!actor) return;
				const id = revokeTokenMatch[1];
				if (!store.revokeAutomationToken(id)) {
					sendJson(res, 404, { error: "Token not found" }, cors);
					return;
				}
				audit(actor, req, "tokens.revoke", 200, id);
				sendJson(res, 200, { ok: true, id }, cors);
				return;
			}

			if (req.method === "GET" && pathname === "/v1/audit") {
				const actor = authorize(req, res, cors, { requireOwner: true });
				if (!actor) return;
				const data = store.readAudit({
					date: url.searchParams.get("date"),
					limit: url.searchParams.get("limit"),
				});
				sendJson(res, 200, data, cors);
				return;
			}

			if (req.method === "GET" && pathname === "/v1/fleet/overview") {
				const actor = authorize(req, res, cors, { requireScope: "fleet:read" });
				if (!actor) return;
				const overview = await fleet.getFleetOverview();
				audit(actor, req, "fleet.overview", 200);
				sendJson(res, 200, overview, cors);
				return;
			}

			if (req.method === "GET" && pathname === "/v1/fleet/health") {
				const actor = authorize(req, res, cors, { requireScope: "fleet:read" });
				if (!actor) return;
				const health = await fetchFleetHealthCoalesced();
				audit(actor, req, "fleet.health", 200);
				sendJson(res, 200, health, cors);
				return;
			}

			if (req.method === "GET" && pathname === "/v1/fleet/health/history") {
				const actor = authorize(req, res, cors, { requireScope: "fleet:read" });
				if (!actor) return;
				const history = store.readHealthHistory({
					minutes: url.searchParams.get("minutes") ?? undefined,
					limit: url.searchParams.get("limit") ?? undefined,
				});
				audit(actor, req, "fleet.health_history", 200, null, `minutes=${history.minutes} count=${history.samples.length}`);
				sendJson(res, 200, { ...history, sampleIntervalSeconds: Math.round(healthSampleIntervalMs / 1000) }, cors);
				return;
			}

			if (req.method === "GET" && pathname === "/v1/fleet/parity") {
				const actor = authorize(req, res, cors, { requireScope: "fleet:read" });
				if (!actor) return;
				const parity = await fleet.compareFleetParity();
				audit(actor, req, "fleet.parity", 200);
				sendJson(res, 200, parity, cors);
				return;
			}

			if (req.method === "GET" && pathname === "/v1/nodes") {
				const actor = authorize(req, res, cors, { requireScope: "fleet:read" });
				if (!actor) return;
				sendJson(res, 200, { nodes: fleet.listNodes() }, cors);
				return;
			}

			const nodeSubMatch =
				req.method === "GET" && /^\/v1\/nodes\/([a-z][a-z0-9-]{0,31})\/(status|services|logs|lxd|guard|parity)$/.exec(pathname);
			if (nodeSubMatch) {
				const actor = authorize(req, res, cors, { requireScope: "fleet:read" });
				if (!actor) return;
				const [, nodeName, verb] = nodeSubMatch;
				if (verb === "status") {
					const data = await fleet.getNodeStatus(nodeName);
					audit(actor, req, "node.status", 200, nodeName);
					sendJson(res, 200, data, cors);
					return;
				}
				if (verb === "services") {
					const data = await fleet.getNodeServices(nodeName);
					audit(actor, req, "node.services", 200, nodeName);
					sendJson(res, 200, data, cors);
					return;
				}
				if (verb === "lxd") {
					const data = await fleet.getNodeLxd(nodeName);
					audit(actor, req, "node.lxd", 200, nodeName);
					sendJson(res, 200, data, cors);
					return;
				}
				if (verb === "guard") {
					const data = await fleet.getNodeGuard(nodeName);
					audit(actor, req, "node.guard", 200, nodeName);
					sendJson(res, 200, data, cors);
					return;
				}
				if (verb === "parity") {
					const data = await fleet.getNodeParity(nodeName);
					audit(actor, req, "node.parity", 200, nodeName);
					sendJson(res, 200, data, cors);
					return;
				}
				if (verb === "logs") {
					const query = {
						unit: url.searchParams.get("unit") ?? "",
						lines: url.searchParams.get("lines") ?? undefined,
						since: url.searchParams.get("since") ?? undefined,
					};
					const follow =
						url.searchParams.get("follow") === "1" ||
						url.searchParams.get("follow") === "true" ||
						String(req.headers.accept ?? "").includes("text/event-stream");
					if (!follow) {
						const data = await fleet.getNodeLogs(nodeName, query);
						audit(actor, req, "node.logs", 200, `${nodeName}:${query.unit}`);
						sendJson(res, 200, data, cors);
						return;
					}
					const abortController = new AbortController();
					req.on("close", () => abortController.abort());
					const handle = fleet.streamNodeLogs(nodeName, query, {
						onEntry(entry) {
							if (!res.writableEnded) writeSseEvent(res, "log", entry);
						},
						onError(error) {
							if (!res.writableEnded) {
								writeSseEvent(res, "error", { error: redactSensitiveOutput(error.message) });
								res.end();
							}
						},
						onClose(info) {
							if (!res.writableEnded) {
								writeSseEvent(res, "end", info);
								res.end();
							}
						},
						signal: abortController.signal,
					});
					audit(actor, req, "node.logs_stream", 200, `${nodeName}:${query.unit}`);
					sendSseHeaders(res, cors);
					const keepAlive = setInterval(() => {
						if (!res.writableEnded) res.write(": keepalive\n\n");
					}, 15_000);
					res.on("close", () => {
						clearInterval(keepAlive);
						handle.stop();
					});
					return;
				}
			}

			if (req.method === "GET" && pathname === "/v1/databases") {
				const actor = authorize(req, res, cors, { requireScope: "db:read" });
				if (!actor) return;
				sendJson(res, 200, { databases: fleet.listDatabases() }, cors);
				return;
			}

			const dbQueryMatch = req.method === "POST" && /^\/v1\/db\/([a-z][a-z0-9-]{0,31})\/query$/.exec(pathname);
			if (dbQueryMatch) {
				const actor = authorize(req, res, cors, { requireScope: "db:read" });
				if (!actor) return;
				const target = dbQueryMatch[1];
				const body = await readJsonBody(req, config.limits.maxRequestBodyBytes);
				const result = await fleet.queryDatabase(target, { sql: body.sql, maxRows: body.maxRows });
				audit(actor, req, "db.query", 200, target, `rows=${result.rowCount} ms=${result.elapsedMs}`);
				sendJson(res, 200, result, cors);
				return;
			}

			if (req.method === "GET" && pathname === "/v1/test-runs") {
				const actor = authorize(req, res, cors, { requireScope: "tests:run" });
				if (!actor) return;
				sendJson(res, 200, { runs: testRuns.list(url.searchParams.get("limit") ?? 50) }, cors);
				return;
			}

			if (req.method === "POST" && pathname === "/v1/test-runs") {
				const actor = authorize(req, res, cors, { requireScope: "tests:run" });
				if (!actor) return;
				const maxBytes = config.limits.maxPatchBundleBytes * 2 + config.limits.maxRequestBodyBytes;
				const body = await readJsonBody(req, maxBytes);
				const record = testRuns.start(body, actor);
				audit(actor, req, "test_runs.start", 202, record.id, record.suite ?? "command");
				sendJson(res, 202, record, cors);
				return;
			}

			const testRunGetMatch = req.method === "GET" && /^\/v1\/test-runs\/([A-Za-z0-9_-]{8,64})$/.exec(pathname);
			if (testRunGetMatch) {
				const actor = authorize(req, res, cors, { requireScope: "tests:run" });
				if (!actor) return;
				const runId = testRunGetMatch[1];
				const record = testRuns.get(runId);
				if (!record) {
					sendJson(res, 404, { error: "Test run not found" }, cors);
					return;
				}
				const includeLog = url.searchParams.get("includeLog") === "1";
				sendJson(res, 200, includeLog ? { ...record, log: testRuns.readLog(runId) } : record, cors);
				return;
			}

			const testRunStreamMatch =
				req.method === "GET" && /^\/v1\/test-runs\/([A-Za-z0-9_-]{8,64})\/stream$/.exec(pathname);
			if (testRunStreamMatch) {
				const actor = authorize(req, res, cors, { requireScope: "tests:run" });
				if (!actor) return;
				const runId = testRunStreamMatch[1];
				if (!testRuns.get(runId)) {
					sendJson(res, 404, { error: "Test run not found" }, cors);
					return;
				}
				sendSseHeaders(res, cors);
				let keepAlive = null;
				const unsubscribe = testRuns.subscribe(runId, (event, payload) => {
					if (res.writableEnded) return;
					writeSseEvent(res, event, payload);
					if (event === "done") {
						if (keepAlive) clearInterval(keepAlive);
						res.end();
					}
				});
				if (!res.writableEnded) {
					keepAlive = setInterval(() => {
						if (!res.writableEnded) res.write(": keepalive\n\n");
					}, 15_000);
					res.on("close", () => {
						if (keepAlive) clearInterval(keepAlive);
						unsubscribe?.();
					});
				}
				return;
			}

			const testRunCancelMatch =
				req.method === "POST" && /^\/v1\/test-runs\/([A-Za-z0-9_-]{8,64})\/cancel$/.exec(pathname);
			if (testRunCancelMatch) {
				const actor = authorize(req, res, cors, { requireScope: "tests:run" });
				if (!actor) return;
				const runId = testRunCancelMatch[1];
				const outcome = testRuns.cancel(runId);
				audit(actor, req, "test_runs.cancel", 200, runId);
				sendJson(res, 200, outcome, cors);
				return;
			}

			if (req.method === "GET" && pathname === "/v1/deploys") {
				const actor = authorize(req, res, cors, { requireScope: "deploy:propose" });
				if (!actor) return;
				sendJson(res, 200, { deploys: deploys.list(url.searchParams.get("limit") ?? 50), activeDeployId: deploys.activeDeployId() }, cors);
				return;
			}

			if (req.method === "POST" && pathname === "/v1/deploys") {
				const actor = authorize(req, res, cors, { requireScope: "deploy:propose" });
				if (!actor) return;
				const body = await readJsonBody(req, config.limits.maxRequestBodyBytes);
				const record = await deploys.propose(body, actor);
				audit(actor, req, "deploys.propose", 201, record.id, `${record.plan.kind} ${record.status}`);
				sendJson(res, 201, record, cors);
				return;
			}

			const deployGetMatch = req.method === "GET" && /^\/v1\/deploys\/([A-Za-z0-9_-]{8,64})$/.exec(pathname);
			if (deployGetMatch) {
				const actor = authorize(req, res, cors, { requireScope: "deploy:propose" });
				if (!actor) return;
				const deployId = deployGetMatch[1];
				const record = deploys.get(deployId);
				if (!record) {
					sendJson(res, 404, { error: "Deploy not found" }, cors);
					return;
				}
				const includeLog = url.searchParams.get("includeLog") === "1";
				sendJson(res, 200, includeLog ? { ...record, log: deploys.readLog(deployId) } : record, cors);
				return;
			}

			const deployStreamMatch = req.method === "GET" && /^\/v1\/deploys\/([A-Za-z0-9_-]{8,64})\/stream$/.exec(pathname);
			if (deployStreamMatch) {
				const actor = authorize(req, res, cors, { requireScope: "deploy:propose" });
				if (!actor) return;
				const deployId = deployStreamMatch[1];
				if (!deploys.get(deployId)) {
					sendJson(res, 404, { error: "Deploy not found" }, cors);
					return;
				}
				sendSseHeaders(res, cors);
				let keepAlive = null;
				const unsubscribe = deploys.subscribe(deployId, (event, payload) => {
					if (res.writableEnded) return;
					writeSseEvent(res, event, payload);
					if (event === "done") {
						if (keepAlive) clearInterval(keepAlive);
						res.end();
					}
				});
				if (!res.writableEnded) {
					keepAlive = setInterval(() => {
						if (!res.writableEnded) res.write(": keepalive\n\n");
					}, 15_000);
					res.on("close", () => {
						if (keepAlive) clearInterval(keepAlive);
						unsubscribe?.();
					});
				}
				return;
			}

			const deployActionMatch =
				req.method === "POST" && /^\/v1\/deploys\/([A-Za-z0-9_-]{8,64})\/(approve|reject|resume|rollback|rehearse)$/.exec(pathname);
			if (deployActionMatch) {
				const actor = authorize(req, res, cors, { requireOwner: true });
				if (!actor) return;
				const [, deployId, action] = deployActionMatch;
				const body = await readJsonBody(req, config.limits.maxRequestBodyBytes);
				if (action === "rehearse") {
					const record = await deploys.rehearse(deployId, actor);
					audit(actor, req, "deploys.rehearse", 200, deployId, record.rehearsal?.ok ? "ok" : "failed");
					sendJson(res, 200, record, cors);
					return;
				}
				if (action === "approve") {
					const record = deploys.approve(deployId, body, actor);
					audit(actor, req, "deploys.approve", 202, deployId, record.planSha256.slice(0, 12));
					sendJson(res, 202, record, cors);
					return;
				}
				if (action === "reject") {
					const record = deploys.reject(deployId, actor);
					audit(actor, req, "deploys.reject", 200, deployId);
					sendJson(res, 200, record, cors);
					return;
				}
				if (action === "resume") {
					const record = deploys.resume(deployId, body, actor);
					audit(actor, req, "deploys.resume", 202, deployId, body.fromStep ?? "failed");
					sendJson(res, 202, record, cors);
					return;
				}
				const record = deploys.rollback(deployId, body, actor);
				audit(actor, req, "deploys.rollback", 202, deployId, body.reason ?? null);
				sendJson(res, 202, record, cors);
				return;
			}

			if (req.method === "GET" && pathname === "/v1/shells/targets") {
				const actor = authorize(req, res, cors, { requireOwner: true });
				if (!actor) return;
				sendJson(res, 200, { targets: shells.listTargets() }, cors);
				return;
			}

			if (req.method === "GET" && pathname === "/v1/shells") {
				const actor = authorize(req, res, cors, { requireOwner: true });
				if (!actor) return;
				sendJson(res, 200, { shells: shells.list(url.searchParams.get("limit") ?? 50) }, cors);
				return;
			}

			if (req.method === "POST" && pathname === "/v1/shells") {
				const actor = authorize(req, res, cors, { requireOwner: true });
				if (!actor) return;
				const body = await readJsonBody(req, config.limits.maxRequestBodyBytes);
				const record = shells.open(body, actor);
				audit(actor, req, "shells.open", 201, record.id, `${record.target} ${record.reason}`);
				sendJson(res, 201, record, cors);
				return;
			}

			const shellGetMatch = req.method === "GET" && /^\/v1\/shells\/([A-Za-z0-9_-]{8,64})$/.exec(pathname);
			if (shellGetMatch) {
				const actor = authorize(req, res, cors, { requireOwner: true });
				if (!actor) return;
				const shellId = shellGetMatch[1];
				const record = shells.get(shellId);
				if (!record) {
					sendJson(res, 404, { error: "Shell session not found" }, cors);
					return;
				}
				const includeTranscript = url.searchParams.get("includeTranscript") === "1";
				sendJson(res, 200, includeTranscript ? { ...record, transcript: shells.readTranscript(shellId) } : record, cors);
				return;
			}

			const shellExecMatch = req.method === "POST" && /^\/v1\/shells\/([A-Za-z0-9_-]{8,64})\/exec$/.exec(pathname);
			if (shellExecMatch) {
				const actor = authorize(req, res, cors, { requireOwner: true });
				if (!actor) return;
				const shellId = shellExecMatch[1];
				const body = await readJsonBody(req, config.limits.maxRequestBodyBytes);
				const result = await shells.execCommand(shellId, body);
				audit(actor, req, "shells.exec", 200, shellId, `exit=${result.exitCode}`);
				sendJson(res, 200, result, cors);
				return;
			}

			const shellCloseMatch = req.method === "DELETE" && /^\/v1\/shells\/([A-Za-z0-9_-]{8,64})$/.exec(pathname);
			if (shellCloseMatch) {
				const actor = authorize(req, res, cors, { requireOwner: true });
				if (!actor) return;
				const shellId = shellCloseMatch[1];
				const record = shells.close(shellId, "owner_closed");
				audit(actor, req, "shells.close", 200, shellId);
				sendJson(res, 200, record, cors);
				return;
			}

			sendJson(res, 404, { error: "Not found" }, cors);
		} catch (error) {
			const status = Number.isSafeInteger(error?.statusCode) ? error.statusCode : 400;
			sendJson(res, status, { error: redactSensitiveOutput(error?.message || "Request failed") }, cors);
		}
	}

	const server = createServer((req, res) => {
		void handleRequest(req, res);
	});

	server.on("upgrade", (req, socket, head) => {
		const url = new URL(req.url ?? "/", config.publicOrigin);
		const match = /^\/v1\/shells\/([A-Za-z0-9_-]{8,64})\/ws$/.exec(url.pathname);
		if (!match) {
			socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		const origin = req.headers.origin;
		if (typeof origin !== "string" || !config.allowedOrigins.includes(origin)) {
			socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		const actor = resolveActor(req);
		if (actor.kind !== "owner") {
			socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		audit(actor, req, "shells.ws_attach", 101, match[1]);
		shells.attachWebSocket(match[1], req, socket, head);
	});

	return {
		server,
		store,
		fleet,
		testRuns,
		deploys,
		shells,
		sampleHealthNow,
		async listen() {
			await new Promise((resolvePromise, rejectPromise) => {
				server.once("error", rejectPromise);
				server.listen(config.listen.port, config.listen.host, () => {
					server.off("error", rejectPromise);
					resolvePromise();
				});
			});
			if (enableHealthSampler && Object.keys(config.nodes).length > 0) {
				void sampleHealthNow();
				healthTimer = setInterval(() => {
					void sampleHealthNow();
				}, healthSampleIntervalMs);
				healthTimer.unref();
			}
			const address = server.address();
			return {
				host: typeof address === "object" && address ? address.address : config.listen.host,
				port: typeof address === "object" && address ? address.port : config.listen.port,
			};
		},
		async close() {
			closing = true;
			if (healthTimer) {
				clearInterval(healthTimer);
				healthTimer = null;
			}
			if (healthInFlight) {
				await Promise.allSettled([healthInFlight.promise]);
			}
			shells.shutdown();
			await testRuns.shutdown();
			await deploys.shutdown();
			await new Promise((resolvePromise) => server.close(() => resolvePromise()));
		},
	};
}
