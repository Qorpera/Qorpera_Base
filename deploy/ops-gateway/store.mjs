import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const AUTOMATION_SCOPES = Object.freeze(["fleet:read", "db:read", "tests:run", "deploy:propose"]);

const SCOPE_SET = new Set(AUTOMATION_SCOPES);
const MAX_SESSIONS = 32;
const MAX_CHALLENGES_PER_SOURCE = 8;
const MAX_TOTAL_CHALLENGES = 512;
const MAX_RATE_BUCKETS = 1024;
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX_FAILURES = 10;
const TOKEN_LAST_USED_PERSIST_MS = 60_000;
const MAX_HEALTH_HISTORY_LINES = 1440;
const HEALTH_COMPACT_THRESHOLD = 2000;

function sha256Hex(value) {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeHexEqual(a, b) {
	if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || a.length === 0) return false;
	return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function ensurePrivateDir(dir) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		chmodSync(dir, 0o700);
	} catch {}
}

function writeAtomicJson(filePath, data) {
	ensurePrivateDir(dirname(filePath));
	const temp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	const body = `${JSON.stringify(data, null, 2)}\n`;
	let fd = null;
	try {
		fd = openSync(temp, "wx", 0o600);
		writeSync(fd, body, 0, "utf8");
		fsyncSync(fd);
		closeSync(fd);
		fd = null;
		renameSync(temp, filePath);
	} catch (error) {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {}
		}
		rmSync(temp, { force: true });
		throw error;
	}
}

function readJsonOrDefault(filePath, fallback) {
	if (!existsSync(filePath)) return fallback();
	return JSON.parse(readFileSync(filePath, "utf8"));
}

function defaultOwnerState() {
	return {
		schema: "qorpera.ops-owner-state/v1",
		passkeys: [],
		recoveryCodes: [],
		enrollment: null,
		sessions: [],
	};
}

function defaultTokensState() {
	return {
		schema: "qorpera.ops-tokens-state/v1",
		tokens: [],
	};
}

function hashRecoveryCode(code, saltHex) {
	return scryptSync(code, Buffer.from(saltHex, "hex"), 32).toString("hex");
}

function formatRecoveryCode(bytes) {
	const hex = bytes.toString("hex").toUpperCase();
	return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

export function normalizeRecoveryCode(raw) {
	return String(raw ?? "")
		.trim()
		.toUpperCase()
		.replace(/[^A-F0-9]/g, "")
		.replace(/^([A-F0-9]{4})([A-F0-9]{4})([A-F0-9]{4})([A-F0-9]{4})$/, "$1-$2-$3-$4");
}

export class OpsStore {
	#stateDir;
	#auditDir;
	#testRunsDir;
	#deploysDir;
	#shellsDir;
	#ownerPath;
	#tokensPath;
	#healthHistoryPath;
	#healthSampleWrites = 0;
	#now;
	#sessionTtlMs;
	#challengeTtlMs;
	#challenges = new Map();
	#failedAuthByBucket = new Map();
	#lastTokenTouch = new Map();

	constructor(stateDir, { now = () => Date.now(), sessionTtlSeconds = 12 * 3600, challengeTtlSeconds = 300 } = {}) {
		this.#stateDir = stateDir;
		this.#auditDir = join(stateDir, "audit");
		this.#testRunsDir = join(stateDir, "test-runs");
		this.#deploysDir = join(stateDir, "deploys");
		this.#shellsDir = join(stateDir, "shells");
		this.#ownerPath = join(stateDir, "owner.json");
		this.#tokensPath = join(stateDir, "tokens.json");
		this.#healthHistoryPath = join(stateDir, "health-history.jsonl");
		this.#now = now;
		this.#sessionTtlMs = sessionTtlSeconds * 1000;
		this.#challengeTtlMs = challengeTtlSeconds * 1000;
		ensurePrivateDir(this.#stateDir);
		ensurePrivateDir(this.#auditDir);
		ensurePrivateDir(this.#testRunsDir);
		ensurePrivateDir(this.#deploysDir);
		ensurePrivateDir(this.#shellsDir);
	}

	#readOwner() {
		const state = readJsonOrDefault(this.#ownerPath, defaultOwnerState);
		const nowMs = this.#now();
		state.sessions = (state.sessions ?? []).filter((session) => Date.parse(session.expiresAt) > nowMs);
		if (state.enrollment && Date.parse(state.enrollment.expiresAt) <= nowMs) state.enrollment = null;
		return state;
	}

	#writeOwner(state) {
		writeAtomicJson(this.#ownerPath, state);
	}

	#readTokens() {
		return readJsonOrDefault(this.#tokensPath, defaultTokensState);
	}

	#writeTokens(state) {
		writeAtomicJson(this.#tokensPath, state);
	}

	isRateLimited(bucketKey = "default") {
		const cutoff = this.#now() - AUTH_WINDOW_MS;
		const existing = this.#failedAuthByBucket.get(bucketKey);
		if (!existing) return false;
		const fresh = existing.filter((ts) => ts >= cutoff);
		if (fresh.length === 0) {
			this.#failedAuthByBucket.delete(bucketKey);
			return false;
		}
		this.#failedAuthByBucket.set(bucketKey, fresh);
		return fresh.length >= AUTH_MAX_FAILURES;
	}

	recordAuthFailure(bucketKey = "default") {
		const cutoff = this.#now() - AUTH_WINDOW_MS;
		const existing = this.#failedAuthByBucket.get(bucketKey) ?? [];
		const fresh = existing.filter((ts) => ts >= cutoff);
		fresh.push(this.#now());
		this.#failedAuthByBucket.set(bucketKey, fresh);
		if (this.#failedAuthByBucket.size > MAX_RATE_BUCKETS) {
			for (const [key, list] of this.#failedAuthByBucket.entries()) {
				const kept = list.filter((ts) => ts >= cutoff);
				if (kept.length === 0) this.#failedAuthByBucket.delete(key);
				else this.#failedAuthByBucket.set(key, kept);
				if (this.#failedAuthByBucket.size <= MAX_RATE_BUCKETS) break;
			}
		}
	}

	getOwnerSummary() {
		const state = this.#readOwner();
		return {
			enrolled: state.passkeys.length > 0,
			passkeyCount: state.passkeys.length,
			hasBootstrapEnrollment: Boolean(state.enrollment),
			remainingRecoveryCodes: state.recoveryCodes.filter((item) => !item.usedAt).length,
		};
	}

	initBootstrapEnrollment({ ttlSeconds = 1800, recoveryCodeCount = 8 } = {}) {
		const state = this.#readOwner();
		if (state.passkeys.length > 0) {
			throw new Error("Owner passkey is already enrolled; sign in to add another passkey");
		}
		const token = randomBytes(32).toString("base64url");
		const expiresAt = new Date(this.#now() + ttlSeconds * 1000).toISOString();
		const plainCodes = [];
		const storedCodes = [];
		for (let i = 0; i < recoveryCodeCount; i++) {
			const code = formatRecoveryCode(randomBytes(8));
			const saltHex = randomBytes(16).toString("hex");
			plainCodes.push(code);
			storedCodes.push({
				id: randomBytes(8).toString("hex"),
				saltHex,
				hashHex: hashRecoveryCode(code, saltHex),
				usedAt: null,
			});
		}
		state.enrollment = { tokenHash: sha256Hex(token), expiresAt };
		state.recoveryCodes = storedCodes;
		this.#writeOwner(state);
		return { bootstrapToken: token, expiresAt, recoveryCodes: plainCodes };
	}

	verifyBootstrapToken(rawToken, clientKey = "default") {
		const bucket = `bootstrap:${clientKey}`;
		if (this.isRateLimited(bucket)) return { ok: false, reason: "rate_limited" };
		if (typeof rawToken !== "string" || rawToken.length < 16) {
			this.recordAuthFailure(bucket);
			return { ok: false, reason: "invalid" };
		}
		const state = this.#readOwner();
		if (!state.enrollment) {
			this.recordAuthFailure(bucket);
			return { ok: false, reason: "invalid" };
		}
		const ok = safeHexEqual(sha256Hex(rawToken), state.enrollment.tokenHash);
		if (!ok) {
			this.recordAuthFailure(bucket);
			return { ok: false, reason: "invalid" };
		}
		return { ok: true };
	}

	issueChallenge(kind, meta = {}, clientKey = "default") {
		const nowMs = this.#now();
		for (const [key, item] of this.#challenges.entries()) {
			if (item.expiresAt <= nowMs) this.#challenges.delete(key);
		}
		let forClient = 0;
		for (const item of this.#challenges.values()) {
			if (item.clientKey === clientKey) forClient++;
		}
		if (forClient >= MAX_CHALLENGES_PER_SOURCE || this.#challenges.size >= MAX_TOTAL_CHALLENGES) {
			throw Object.assign(new Error("Too many pending login challenges from this address; try shortly"), {
				statusCode: 429,
			});
		}
		const challenge = randomBytes(32).toString("base64url");
		this.#challenges.set(challenge, { kind, clientKey, expiresAt: nowMs + this.#challengeTtlMs, meta });
		return challenge;
	}

	consumeChallenge(challenge, expectedKind) {
		if (typeof challenge !== "string" || challenge.length === 0) return null;
		const entry = this.#challenges.get(challenge);
		this.#challenges.delete(challenge);
		if (!entry || entry.kind !== expectedKind || entry.expiresAt <= this.#now()) return null;
		return entry;
	}

	listPasskeys() {
		const state = this.#readOwner();
		return state.passkeys.map((key) => ({
			id: key.id,
			credentialId: key.credentialId,
			algorithm: key.algorithm,
			label: key.label,
			transports: key.transports ?? [],
			createdAt: key.createdAt,
			lastUsedAt: key.lastUsedAt,
		}));
	}

	findPasskeyByCredentialId(credentialId) {
		const state = this.#readOwner();
		return state.passkeys.find((key) => key.credentialId === credentialId) ?? null;
	}

	addPasskey({ credentialId, publicKeyPem, algorithm, signCount, transports = [], label = "Passkey" }) {
		const state = this.#readOwner();
		if (state.passkeys.some((key) => key.credentialId === credentialId)) {
			throw new Error("Passkey credential is already registered");
		}
		const nowIso = new Date(this.#now()).toISOString();
		const entry = {
			id: randomBytes(8).toString("hex"),
			credentialId,
			publicKeyPem,
			algorithm,
			signCount,
			transports,
			label: String(label || "Passkey").trim().slice(0, 80) || "Passkey",
			createdAt: nowIso,
			lastUsedAt: nowIso,
		};
		state.passkeys.push(entry);
		state.enrollment = null;
		this.#writeOwner(state);
		return {
			id: entry.id,
			credentialId: entry.credentialId,
			algorithm: entry.algorithm,
			label: entry.label,
			createdAt: entry.createdAt,
		};
	}

	recordPasskeyUse(credentialId, newSignCount) {
		const state = this.#readOwner();
		const found = state.passkeys.find((key) => key.credentialId === credentialId);
		if (!found) return false;
		found.signCount = newSignCount;
		found.lastUsedAt = new Date(this.#now()).toISOString();
		this.#writeOwner(state);
		return true;
	}

	deletePasskey(id) {
		const state = this.#readOwner();
		const index = state.passkeys.findIndex((key) => key.id === id);
		if (index < 0) return { ok: false, reason: "not_found" };
		if (state.passkeys.length <= 1) return { ok: false, reason: "last_passkey" };
		state.passkeys.splice(index, 1);
		this.#writeOwner(state);
		return { ok: true };
	}

	redeemRecoveryCode(rawCode, clientKey = "default") {
		const bucket = `recovery:${clientKey}`;
		if (this.isRateLimited(bucket)) return { ok: false, reason: "rate_limited" };
		const normalized = normalizeRecoveryCode(rawCode);
		if (!/^[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/.test(normalized)) {
			this.recordAuthFailure(bucket);
			return { ok: false, reason: "invalid" };
		}
		const state = this.#readOwner();
		for (const item of state.recoveryCodes) {
			if (item.usedAt) continue;
			const computed = hashRecoveryCode(normalized, item.saltHex);
			if (safeHexEqual(computed, item.hashHex)) {
				item.usedAt = new Date(this.#now()).toISOString();
				this.#writeOwner(state);
				return {
					ok: true,
					remaining: state.recoveryCodes.filter((code) => !code.usedAt).length,
				};
			}
		}
		this.recordAuthFailure(bucket);
		return { ok: false, reason: "invalid" };
	}

	createOwnerSession({ method = "passkey", userAgent = "" } = {}) {
		const state = this.#readOwner();
		const rawToken = randomBytes(32).toString("base64url");
		const nowMs = this.#now();
		const nowIso = new Date(nowMs).toISOString();
		const expiresAt = new Date(nowMs + this.#sessionTtlMs).toISOString();
		const session = {
			id: randomBytes(8).toString("hex"),
			tokenHash: sha256Hex(rawToken),
			createdAt: nowIso,
			expiresAt,
			lastUsedAt: nowIso,
			method,
			userAgent: String(userAgent ?? "").slice(0, 200),
		};
		state.sessions.push(session);
		if (state.sessions.length > MAX_SESSIONS) {
			state.sessions = state.sessions.slice(-MAX_SESSIONS);
		}
		this.#writeOwner(state);
		return { sessionId: session.id, sessionToken: rawToken, expiresAt };
	}

	verifyOwnerSession(rawToken) {
		if (typeof rawToken !== "string" || rawToken.length < 20) return null;
		const digest = sha256Hex(rawToken);
		const state = this.#readOwner();
		const found = state.sessions.find((session) => safeHexEqual(session.tokenHash, digest));
		if (!found) return null;
		return {
			id: found.id,
			method: found.method,
			createdAt: found.createdAt,
			expiresAt: found.expiresAt,
		};
	}

	revokeOwnerSession(rawToken) {
		if (typeof rawToken !== "string" || rawToken.length < 20) return false;
		const digest = sha256Hex(rawToken);
		const state = this.#readOwner();
		const before = state.sessions.length;
		state.sessions = state.sessions.filter((session) => !safeHexEqual(session.tokenHash, digest));
		if (state.sessions.length !== before) {
			this.#writeOwner(state);
			return true;
		}
		return false;
	}

	createAutomationToken({ name, scopes, expiresInDays = 90 }) {
		const cleanName = String(name ?? "").trim();
		if (cleanName.length < 1 || cleanName.length > 80 || /[\0\r\n]/.test(cleanName)) {
			throw new Error("Token name must be 1..80 single-line characters");
		}
		if (!Array.isArray(scopes) || scopes.length === 0) {
			throw new Error("At least one scope is required");
		}
		const uniqueScopes = [...new Set(scopes)];
		for (const scope of uniqueScopes) {
			if (!SCOPE_SET.has(scope)) {
				throw new Error(`Unsupported automation scope: ${scope}`);
			}
		}
		if (!Number.isSafeInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) {
			throw new Error("expiresInDays must be an integer 1..365");
		}
		const prefix = randomBytes(4).toString("hex");
		const secret = randomBytes(24).toString("hex");
		const plaintext = `qops_${prefix}_${secret}`;
		const nowMs = this.#now();
		const record = {
			id: randomBytes(8).toString("hex"),
			name: cleanName,
			prefix: `qops_${prefix}`,
			tokenHash: sha256Hex(plaintext),
			scopes: uniqueScopes.sort(),
			createdAt: new Date(nowMs).toISOString(),
			expiresAt: new Date(nowMs + expiresInDays * 86400 * 1000).toISOString(),
			lastUsedAt: null,
			revokedAt: null,
		};
		const state = this.#readTokens();
		state.tokens.push(record);
		this.#writeTokens(state);
		return {
			id: record.id,
			name: record.name,
			prefix: record.prefix,
			scopes: record.scopes,
			createdAt: record.createdAt,
			expiresAt: record.expiresAt,
			token: plaintext,
		};
	}

	listAutomationTokens() {
		const state = this.#readTokens();
		return state.tokens.map((record) => ({
			id: record.id,
			name: record.name,
			prefix: record.prefix,
			scopes: record.scopes,
			createdAt: record.createdAt,
			expiresAt: record.expiresAt,
			lastUsedAt: record.lastUsedAt,
			revokedAt: record.revokedAt,
		}));
	}

	revokeAutomationToken(id) {
		const state = this.#readTokens();
		const found = state.tokens.find((record) => record.id === id);
		if (!found) return false;
		if (!found.revokedAt) {
			found.revokedAt = new Date(this.#now()).toISOString();
			this.#writeTokens(state);
		}
		return true;
	}

	authenticateAutomationToken(rawToken) {
		if (typeof rawToken !== "string" || !/^qops_[0-9a-f]{8}_[0-9a-f]{48}$/.test(rawToken)) return null;
		const digest = sha256Hex(rawToken);
		const nowMs = this.#now();
		const state = this.#readTokens();
		const found = state.tokens.find((record) => safeHexEqual(record.tokenHash, digest));
		if (!found || found.revokedAt || Date.parse(found.expiresAt) <= nowMs) return null;
		const lastTouched = this.#lastTokenTouch.get(found.id) ?? 0;
		if (nowMs - lastTouched >= TOKEN_LAST_USED_PERSIST_MS) {
			found.lastUsedAt = new Date(nowMs).toISOString();
			this.#lastTokenTouch.set(found.id, nowMs);
			this.#writeTokens(state);
		}
		return {
			id: found.id,
			name: found.name,
			prefix: found.prefix,
			scopes: found.scopes,
		};
	}

	appendAudit({ actorKind, actorId, method, path, action, target = null, status, detail = null }) {
		const nowIso = new Date(this.#now()).toISOString();
		const day = nowIso.slice(0, 10);
		const line = JSON.stringify({
			at: nowIso,
			actorKind,
			actorId,
			method,
			path,
			action,
			target,
			status,
			detail: detail ? String(detail).slice(0, 300) : null,
		});
		const filePath = join(this.#auditDir, `${day}.jsonl`);
		appendFileSync(filePath, `${line}\n`, { encoding: "utf8", mode: 0o600 });
	}

	readAudit({ date = null, limit = 200 } = {}) {
		const bounded = Math.max(1, Math.min(1000, Number(limit) || 200));
		const day = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : new Date(this.#now()).toISOString().slice(0, 10);
		const filePath = join(this.#auditDir, `${day}.jsonl`);
		if (!existsSync(filePath)) return { date: day, entries: [] };
		const lines = readFileSync(filePath, "utf8").split("\n").filter(Boolean);
		const entries = [];
		for (const line of lines.slice(-bounded).reverse()) {
			try {
				entries.push(JSON.parse(line));
			} catch {}
		}
		return { date: day, entries };
	}

	testRunMetaPath(runId) {
		if (!/^[A-Za-z0-9_-]{8,64}$/.test(runId)) throw new Error("Invalid runId");
		return join(this.#testRunsDir, `${runId}.json`);
	}

	testRunLogPath(runId) {
		if (!/^[A-Za-z0-9_-]{8,64}$/.test(runId)) throw new Error("Invalid runId");
		return join(this.#testRunsDir, `${runId}.log`);
	}

	saveTestRun(record) {
		writeAtomicJson(this.testRunMetaPath(record.id), record);
	}

	getTestRun(runId) {
		const path = this.testRunMetaPath(runId);
		if (!existsSync(path)) return null;
		return JSON.parse(readFileSync(path, "utf8"));
	}

	listTestRuns(limit = 50) {
		const bounded = Math.max(1, Math.min(200, Number(limit) || 50));
		const files = readdirSync(this.#testRunsDir).filter((name) => name.endsWith(".json"));
		const items = [];
		for (const name of files) {
			try {
				items.push(JSON.parse(readFileSync(join(this.#testRunsDir, name), "utf8")));
			} catch {}
		}
		items.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
		return items.slice(0, bounded);
	}

	deployMetaPath(deployId) {
		if (!/^[A-Za-z0-9_-]{8,64}$/.test(deployId)) throw new Error("Invalid deployId");
		return join(this.#deploysDir, `${deployId}.json`);
	}

	deployLogPath(deployId) {
		if (!/^[A-Za-z0-9_-]{8,64}$/.test(deployId)) throw new Error("Invalid deployId");
		return join(this.#deploysDir, `${deployId}.log`);
	}

	deployPacketsDir(deployId) {
		if (!/^[A-Za-z0-9_-]{8,64}$/.test(deployId)) throw new Error("Invalid deployId");
		return join(this.#deploysDir, `${deployId}.packets`);
	}

	saveDeploy(record) {
		writeAtomicJson(this.deployMetaPath(record.id), record);
	}

	getDeploy(deployId) {
		const path = this.deployMetaPath(deployId);
		if (!existsSync(path)) return null;
		return JSON.parse(readFileSync(path, "utf8"));
	}

	listDeploys(limit = 50) {
		const bounded = Math.max(1, Math.min(200, Number(limit) || 50));
		const files = readdirSync(this.#deploysDir).filter((name) => name.endsWith(".json"));
		const items = [];
		for (const name of files) {
			try {
				items.push(JSON.parse(readFileSync(join(this.#deploysDir, name), "utf8")));
			} catch {}
		}
		items.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
		return items.slice(0, bounded);
	}

	shellMetaPath(shellId) {
		if (!/^[A-Za-z0-9_-]{8,64}$/.test(shellId)) throw new Error("Invalid shellId");
		return join(this.#shellsDir, `${shellId}.json`);
	}

	shellTranscriptPath(shellId) {
		if (!/^[A-Za-z0-9_-]{8,64}$/.test(shellId)) throw new Error("Invalid shellId");
		return join(this.#shellsDir, `${shellId}.transcript.log`);
	}

	saveShell(record) {
		writeAtomicJson(this.shellMetaPath(record.id), record);
	}

	getShell(shellId) {
		const path = this.shellMetaPath(shellId);
		if (!existsSync(path)) return null;
		return JSON.parse(readFileSync(path, "utf8"));
	}

	listShells(limit = 50) {
		const bounded = Math.max(1, Math.min(200, Number(limit) || 50));
		const files = readdirSync(this.#shellsDir).filter((name) => name.endsWith(".json"));
		const items = [];
		for (const name of files) {
			try {
				items.push(JSON.parse(readFileSync(join(this.#shellsDir, name), "utf8")));
			} catch {}
		}
		items.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
		return items.slice(0, bounded);
	}

	appendHealthSample(sample) {
		ensurePrivateDir(this.#stateDir);
		appendFileSync(this.#healthHistoryPath, `${JSON.stringify(sample)}\n`, { encoding: "utf8", mode: 0o600 });
		this.#healthSampleWrites += 1;
		if (this.#healthSampleWrites % 60 === 1) {
			this.#compactHealthHistoryIfNeeded();
		}
	}

	#compactHealthHistoryIfNeeded() {
		if (!existsSync(this.#healthHistoryPath)) return;
		const lines = readFileSync(this.#healthHistoryPath, "utf8").split("\n").filter(Boolean);
		if (lines.length <= HEALTH_COMPACT_THRESHOLD) return;
		const cutoffMs = this.#now() - 24 * 60 * 60 * 1000;
		const recent = lines.filter((line) => {
			try {
				const ts = Date.parse(JSON.parse(line).at ?? "");
				return Number.isFinite(ts) && ts >= cutoffMs;
			} catch {
				return false;
			}
		});
		const trimmed = recent.slice(-MAX_HEALTH_HISTORY_LINES);
		const kept = trimmed.length ? `${trimmed.join("\n")}\n` : "";
		const temp = `${this.#healthHistoryPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
		let fd = null;
		try {
			fd = openSync(temp, "wx", 0o600);
			writeSync(fd, kept, 0, "utf8");
			fsyncSync(fd);
			closeSync(fd);
			fd = null;
			renameSync(temp, this.#healthHistoryPath);
		} catch (error) {
			if (fd !== null) {
				try {
					closeSync(fd);
				} catch {}
			}
			rmSync(temp, { force: true });
			throw error;
		}
	}

	readHealthHistory({ minutes = 60, limit = MAX_HEALTH_HISTORY_LINES } = {}) {
		const boundedMinutes = Math.max(1, Math.min(1440, Number(minutes) || 60));
		const boundedLimit = Math.max(1, Math.min(MAX_HEALTH_HISTORY_LINES, Number(limit) || MAX_HEALTH_HISTORY_LINES));
		if (!existsSync(this.#healthHistoryPath)) {
			return { minutes: boundedMinutes, samples: [] };
		}
		const cutoffMs = this.#now() - boundedMinutes * 60_000;
		const lines = readFileSync(this.#healthHistoryPath, "utf8").split("\n").filter(Boolean);
		const samples = [];
		for (const line of lines) {
			try {
				const parsed = JSON.parse(line);
				const ts = Date.parse(parsed.at ?? "");
				if (Number.isFinite(ts) && ts >= cutoffMs) samples.push(parsed);
			} catch {}
		}
		return {
			minutes: boundedMinutes,
			samples: samples.slice(-boundedLimit),
		};
	}
}
