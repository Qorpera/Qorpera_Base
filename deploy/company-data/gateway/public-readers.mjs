import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { isoNow, outboundDataTraceHeaders, Refusal, refuse, withFetchTimeout } from "./http-server.mjs";

export const DATABASE_NAME = /^[a-z][a-z0-9_]{0,39}$/;
export const FILE_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const STEP_NAME = /^[0-9]{3}-[a-z0-9]+(-[a-z0-9]+)*$/;
export const TEST_SCHEMA_NAME = /^qorpera_test_[0-9a-f]{16}$/;
export const ENVIRONMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const SHA = /^[0-9a-f]{64}$/;
export const KEPT_PATH = /^data\/[a-z][a-z0-9_]{0,39}\/(database\.toml|(tables|queries|actions)\/[^/]{1,255})$/;
export const TICKET = /^([0-9]{3}-[a-z0-9]+(?:-[a-z0-9]+)*)\.([0-9a-f]{64})\.([0-9a-f]{64})$/;

export const LIMITS = Object.freeze({
	questionMs: 2_000,
	questionRows: 2_000,
	questionBytes: 256 * 1024,
	agentMs: 15_000,
	agentRows: 200,
	agentBytes: 24 * 1024,
	changeMs: 5_000,
	changeBytes: 1024 * 1024,
	stepMs: 60_000,
	stepLockMs: 5_000,
	applyMs: 45_000,
	questionTextBytes: 16 * 1024,
	stepTextBytes: 64 * 1024,
	steps: 500,
	watches: 24,
	watchMs: 20_000,
	watchAgainMs: 500,
	listenIdleMs: 45_000,
	readPoolIdleMs: 45_000,
	// WHY: Keep member folder read proofs longer than watchMs (20 s) so /watch reconnect cycles hit the cache.
	proofMs: 25_000,
	bodyBytes: 1024 * 1024,
	parameterBytes: 64 * 1024,
	companyBytes: 1024 ** 3,
	countMs: 1_500,
	sweepMs: 3_600_000,
	pageRows: 200,
	pageRowsUsual: 100,
	recordDays: 30,
	changesWrites: 25,
	changesWindow: 5_000,
	changesDays: 14,
	testSchemaTtlMs: 15 * 60 * 1000,
	testSchemaMaxTtlMs: 60 * 60 * 1000,
	testSchemasPerCompany: 8,
	testSchemasTotal: 128,
	idleInTransactionMs: 30_000,
});

export function companyDatabase(environmentId) {
	if (!ENVIRONMENT.test(environmentId)) refuse(404, "No such company");
	return `c_${environmentId.replace(/-/g, "")}`;
}

export class DataChangeNotifier {
	#triggers = new Map();
	#byEnv = new Map();
	#timers = new Map();
	#lastFired = new Map();
	#pending = new Map();
	#inFlight = new Map();

	register({ id, environmentId, database, tables = null, minIntervalMs = 60_000, onWake }) {
		if (typeof id !== "string" || !id || typeof onWake !== "function") throw new Error("Invalid data-change trigger");
		this.unregister(id);
		const tableSet = Array.isArray(tables) && tables.length > 0 ? new Set(tables.map((t) => String(t).toLowerCase())) : null;
		const trigger = { id, environmentId, database, tables: tableSet, minIntervalMs: Math.max(10, minIntervalMs), onWake };
		this.#triggers.set(id, trigger);
		let envSet = this.#byEnv.get(environmentId);
		if (!envSet) {
			envSet = new Set();
			this.#byEnv.set(environmentId, envSet);
		}
		envSet.add(trigger);
		return () => this.unregister(id);
	}

	unregister(id) {
		const trigger = this.#triggers.get(id);
		if (trigger) {
			this.#triggers.delete(id);
			const envSet = this.#byEnv.get(trigger.environmentId);
			if (envSet) {
				envSet.delete(trigger);
				if (envSet.size === 0) this.#byEnv.delete(trigger.environmentId);
			}
		}
		const timer = this.#timers.get(id);
		if (timer) clearTimeout(timer);
		this.#timers.delete(id);
		this.#pending.delete(id);
		this.#lastFired.delete(id);
		this.#inFlight.delete(id);
	}

	notify(environmentId, notice) {
		if (notice?.ddl) return;
		const envSet = this.#byEnv.get(environmentId);
		if (!envSet || envSet.size === 0) return;
		const now = performance.now();
		for (const trigger of [...envSet]) {
			if (this.#triggers.get(trigger.id) !== trigger) continue;
			if (notice !== null && notice.schema !== trigger.database) continue;
			if (notice !== null && notice.table !== null && trigger.tables && !trigger.tables.has(notice.table.toLowerCase())) continue;
			this.#enqueue(trigger, notice?.table ?? "*", now);
		}
	}

	notifyTrigger(id, tableName = "*") {
		const trigger = this.#triggers.get(id);
		if (!trigger) return;
		this.#enqueue(trigger, tableName, performance.now());
	}

	notifyTriggerNotice(id, notice) {
		if (notice?.ddl) return;
		const trigger = this.#triggers.get(id);
		if (!trigger) return;
		if (notice !== null && notice.schema !== trigger.database) return;
		if (notice !== null && notice.table !== null && trigger.tables && !trigger.tables.has(notice.table.toLowerCase())) return;
		this.#enqueue(trigger, notice?.table ?? "*", performance.now());
	}

	#enqueue(trigger, tableName, now) {
		let batch = this.#pending.get(trigger.id);
		if (!batch) {
			batch = new Set();
			this.#pending.set(trigger.id, batch);
		}
		batch.add(tableName);
		// WHY: Coalesce updates arriving while an onWake call is still running so slow webhooks cannot pile up concurrent wakes per trigger.
		if (this.#inFlight.get(trigger.id) === trigger) return;
		this.#scheduleOrFlush(trigger, now);
	}

	#scheduleOrFlush(trigger, now) {
		const last = this.#lastFired.get(trigger.id);
		const elapsed = last === undefined ? trigger.minIntervalMs : Math.max(0, now - last);
		if (elapsed >= trigger.minIntervalMs) {
			this.#flush(trigger);
		} else if (!this.#timers.has(trigger.id)) {
			const timer = setTimeout(() => {
				this.#timers.delete(trigger.id);
				if (this.#triggers.get(trigger.id) === trigger && this.#inFlight.get(trigger.id) !== trigger) {
					this.#flush(trigger);
				}
			}, trigger.minIntervalMs - elapsed);
			timer.unref?.();
			this.#timers.set(trigger.id, timer);
		}
	}

	#flush(trigger) {
		if (this.#inFlight.get(trigger.id) === trigger) return;
		const tables = [...(this.#pending.get(trigger.id) ?? [])];
		this.#pending.delete(trigger.id);
		if (tables.length === 0) return;
		this.#lastFired.set(trigger.id, performance.now());
		this.#inFlight.set(trigger.id, trigger);
		let pending;
		try {
			pending = Promise.resolve(
				trigger.onWake({ id: trigger.id, environmentId: trigger.environmentId, database: trigger.database, tables, at: isoNow() }),
			);
		} catch {
			pending = Promise.resolve();
		}
		pending
			.catch(() => undefined)
			.finally(() => {
				if (this.#inFlight.get(trigger.id) === trigger) this.#inFlight.delete(trigger.id);
				if (this.#triggers.get(trigger.id) !== trigger) return;
				if (this.#pending.has(trigger.id)) this.#scheduleOrFlush(trigger, performance.now());
			});
	}

	close() {
		for (const timer of this.#timers.values()) clearTimeout(timer);
		this.#timers.clear();
		this.#pending.clear();
		this.#inFlight.clear();
		this.#triggers.clear();
		this.#byEnv.clear();
		this.#lastFired.clear();
	}
}

export function validateHttpUrl(raw, label) {
	if (typeof raw !== "string" || raw.trim() === "" || /[\r\n\0]/.test(raw)) throw new Error(`${label} must be an http(s) URL`);
	let parsed;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error(`${label} must be an http(s) URL`);
	}
	if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
		throw new Error(`${label} must be an http(s) URL without credentials`);
	}
	return parsed.toString();
}

export async function readBoundedResponseText(response, maxBytes) {
	if (!response.body || typeof response.body.getReader !== "function") {
		const text = typeof response.text === "function" ? await response.text() : JSON.stringify(await response.json());
		if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > maxBytes) refuse(503, "Public data reader answer is too large");
		return text;
	}
	const reader = response.body.getReader();
	const chunks = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
			total += buf.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				refuse(503, "Public data reader answer is too large");
			}
			chunks.push(buf);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, total).toString("utf8");
}

export class Platform {
	#url;
	#key;
	#fetch;
	constructor({ url, publishableKey, fetch = globalThis.fetch }) {
		this.#url = url.replace(/\/+$/, "");
		this.#key = publishableKey;
		this.#fetch = fetch;
	}
	async #rpc(token, name, args, refusedAs = undefined) {
		return withFetchTimeout(8_000, async (signal) => {
			let response;
			try {
				response = await this.#fetch(`${this.#url}/rest/v1/rpc/${name}`, {
					method: "POST",
					headers: {
						apikey: this.#key,
						authorization: `Bearer ${token}`,
						"content-type": "application/json",
						...outboundDataTraceHeaders(),
					},
					body: JSON.stringify(args),
					redirect: "error",
					signal,
				});
			} catch {
				refuse(503, "The company folder did not answer");
			}
			if (response.status === 401) {
				void response.body?.cancel().catch(() => undefined);
				refuse(401, "Sign in again");
			}
			if (refusedAs !== undefined && (response.status === 403 || response.status === 404)) {
				void response.body?.cancel().catch(() => undefined);
				return refusedAs;
			}
			if (!response.ok) {
				void response.body?.cancel().catch(() => undefined);
				refuse(response.status === 403 || response.status === 404 ? 403 : 503, "The company folder refused the read");
			}
			try {
				return JSON.parse(await readBoundedResponseText(response, 4 * 1024 * 1024));
			} catch {
				refuse(503, "The company folder returned an unreadable answer");
			}
		});
	}
	async memberFolders(token, environmentId, parent, limit) {
		const answer = await this.#rpc(token, "qorpera_member_folder_list", {
			p_environment_id: environmentId,
			p_parent: parent,
			p_after: null,
			p_limit: limit,
		});
		return (Array.isArray(answer?.entries) ? answer.entries : [])
			.filter((entry) => entry.kind === "folder" && typeof entry.path === "string")
			.map((entry) => entry.path.slice(entry.path.lastIndexOf("/") + 1));
	}
	async memberMayWrite(token, environmentId, path) {
		const answer = await this.#rpc(token, "qorpera_member_folder_may_write", { p_environment_id: environmentId, p_path: path }, null);
		return answer?.write === true;
	}
	async memberReads(token, environmentId, paths) {
		const answer = await this.#rpc(token, "qorpera_member_folder_read_many", { p_environment_id: environmentId, p_paths: paths });
		const reads = Array.isArray(answer?.reads) ? answer.reads : [];
		return paths.map((_, index) => {
			const entry = reads[index]?.found === true ? reads[index].entry : null;
			return entry && entry.kind === "file" && SHA.test(entry.fileSha256 ?? "") ? { sha256: entry.fileSha256, bytes: entry.bytes } : null;
		});
	}
	async memberList(token, environmentId, parent, limit) {
		return (await this.memberListPage(token, environmentId, parent, limit)).files;
	}
	async memberListPage(token, environmentId, parent, limit) {
		const answer = await this.#rpc(token, "qorpera_member_folder_list", {
			p_environment_id: environmentId,
			p_parent: parent,
			p_after: null,
			p_limit: limit,
		});
		const files = (Array.isArray(answer?.entries) ? answer.entries : [])
			.filter((entry) => entry.kind === "file" && SHA.test(entry.fileSha256 ?? ""))
			.map((entry) => ({ name: entry.path.slice(entry.path.lastIndexOf("/") + 1), sha256: entry.fileSha256, bytes: entry.bytes }));
		if (typeof answer?.next !== "string") return { files, more: false };
		const after = await this.#rpc(token, "qorpera_member_folder_list", {
			p_environment_id: environmentId,
			p_parent: parent,
			p_after: answer.next,
			p_limit: 1,
		});
		return { files, more: !Array.isArray(after?.entries) || after.entries.length > 0 };
	}
	async redeemPass(pass) {
		const headers = { apikey: this.#key, "content-type": "application/json", ...outboundDataTraceHeaders() };
		// WHY: Legacy JWT anon keys require an Authorization bearer header alongside apikey; publishable keys do not.
		if (this.#key.startsWith("eyJ") && this.#key.split(".").length === 3) headers.authorization = `Bearer ${this.#key}`;
		const answer = await withFetchTimeout(8_000, async (signal) => {
			let response;
			try {
				response = await this.#fetch(`${this.#url}/rest/v1/rpc/qorpera_data_pass_redeem`, {
					method: "POST",
					headers,
					body: JSON.stringify({ p_pass: pass }),
					redirect: "error",
					signal,
				});
			} catch {
				refuse(503, "The platform did not answer");
			}
			if (!response.ok) {
				void response.body?.cancel().catch(() => undefined);
				refuse(503, "The platform refused the pass");
			}
			try {
				return JSON.parse(await readBoundedResponseText(response, 4 * 1024 * 1024));
			} catch {
				refuse(503, "The platform's answer is not a pass");
			}
		});
		if (answer === null) return null;
		const files = Array.isArray(answer?.files) ? answer.files : null;
		const machine = answer?.kind === "machine";
		if (
			answer?.schema !== "qorpera.data-pass-redeemed/v1" ||
			(answer.kind !== "run" && !machine) ||
			!ENVIRONMENT.test(answer.environmentId ?? "") ||
			(machine
				? !ENVIRONMENT.test(answer.viewId ?? "") || !ENVIRONMENT.test(answer.machineId ?? "") || (answer.allow ?? null) !== null
				: !ENVIRONMENT.test(answer.runId ?? "")) ||
			!ENVIRONMENT.test(answer.requesterUserId ?? "") ||
			!ENVIRONMENT.test(answer.staffAgentId ?? "") ||
			(answer.database !== null && !DATABASE_NAME.test(answer.database ?? "")) ||
			!files ||
			(answer.allow !== undefined && answer.allow !== null && !(typeof answer.allow === "string" && TICKET.test(answer.allow))) ||
			files.length > 1000 ||
			!files.every(
				(file) => KEPT_PATH.test(file?.path ?? "") && SHA.test(file.sha256 ?? "") && Number.isSafeInteger(file.bytes) && file.bytes >= 0,
			)
		)
			refuse(503, "The platform's answer is not a pass");
		return {
			environmentId: answer.environmentId,
			machineId: machine ? answer.machineId : null,
			requesterUserId: answer.requesterUserId,
			agentId: answer.staffAgentId,
			database: answer.database,
			files: new Map(files.map((file) => [file.path, { sha256: file.sha256, bytes: file.bytes }])),
			allow: answer.allow ?? null,
		};
	}
}

export function createHttpPublicReader({
	url,
	token = null,
	timeoutMs = 8_000,
	cacheMs = 0,
	maxBytes = LIMITS.questionTextBytes,
	fetch = globalThis.fetch,
}) {
	const endpoint = validateHttpUrl(url, "Public reader URL");
	if (token !== null && (typeof token !== "string" || token.trim() === "" || /[\r\n\0]/.test(token))) {
		throw new Error("Public reader token is invalid");
	}
	const ttl = Number.isInteger(cacheMs) ? Math.max(0, Math.min(60_000, cacheMs)) : 0;
	const timeout = Number.isInteger(timeoutMs) ? Math.max(500, Math.min(30_000, timeoutMs)) : 8_000;
	const cache = new Map();
	const inFlight = new Map();
	return async (environmentId, paths) => {
		if (!ENVIRONMENT.test(environmentId) || !Array.isArray(paths) || paths.length === 0) return new Map();
		const validPaths = [...new Set(paths.filter((p) => typeof p === "string" && KEPT_PATH.test(p)))];
		if (validPaths.length === 0) return new Map();
		const result = new Map();
		const waiting = [];
		const missing = [];
		const now = Date.now();
		for (const p of validPaths) {
			const cacheKey = `${environmentId}\0${p}`;
			if (ttl > 0) {
				const hit = cache.get(cacheKey);
				if (hit && now - hit.at < ttl) {
					cache.delete(cacheKey);
					cache.set(cacheKey, hit);
					result.set(p, hit.value);
					continue;
				}
			}
			const pending = inFlight.get(cacheKey);
			if (pending) {
				waiting.push([p, pending]);
				continue;
			}
			missing.push(p);
		}
		if (missing.length > 0) {
			const maxResponseBytes = Math.max(256 * 1024, missing.length * (maxBytes + 2048));
			const batch = withFetchTimeout(timeout, async (signal) => {
				let response;
				try {
					response = await fetch(endpoint, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							...(token ? { authorization: `Bearer ${token}` } : {}),
							...outboundDataTraceHeaders(),
						},
						body: JSON.stringify({ environmentId, paths: missing }),
						redirect: "error",
						signal,
					});
				} catch {
					refuse(503, "Public data reader did not answer");
				}
				if (response.status === 404) {
					void response.body?.cancel().catch(() => undefined);
					return {};
				}
				if (!response.ok) {
					void response.body?.cancel().catch(() => undefined);
					refuse(503, "Public data reader refused the read");
				}
				const raw = await readBoundedResponseText(response, maxResponseBytes);
				try {
					const decoded = JSON.parse(raw);
					if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
						refuse(503, "Public data reader returned an unreadable answer");
					}
					return decoded.files && typeof decoded.files === "object" && !Array.isArray(decoded.files) ? decoded.files : decoded;
				} catch (error) {
					if (error instanceof Refusal) throw error;
					refuse(503, "Public data reader returned an unreadable answer");
				}
			});
			for (const p of missing) {
				const cacheKey = `${environmentId}\0${p}`;
				const entry = batch.then((parsed) => {
					const val = Object.hasOwn(parsed, p) ? parsed[p] : null;
					const safeVal = typeof val === "string" && Buffer.byteLength(val, "utf8") <= maxBytes ? val : null;
					if (ttl > 0) {
						cache.delete(cacheKey);
						if (cache.size >= 1_024) cache.delete(cache.keys().next().value);
						cache.set(cacheKey, { at: Date.now(), value: safeVal });
					}
					return safeVal;
				});
				entry.catch(() => undefined);
				inFlight.set(cacheKey, entry);
				waiting.push([
					p,
					entry.finally(() => {
						if (inFlight.get(cacheKey) === entry) inFlight.delete(cacheKey);
					}),
				]);
			}
		}
		if (waiting.length > 0) {
			const resolved = await Promise.all(waiting.map(([, pending]) => pending));
			waiting.forEach(([p], index) => {
				result.set(p, resolved[index]);
			});
		}
		return result;
	};
}

export function createDirectoryPublicReader({ rootDir, maxBytes = LIMITS.questionTextBytes, cacheMs = 0 }) {
	if (typeof rootDir !== "string" || rootDir.trim() === "" || rootDir.includes("\0")) {
		throw new Error("Public reader directory is invalid");
	}
	const baseRoot = resolve(rootDir);
	const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
	const nonBlockFlag = fsConstants.O_NONBLOCK ?? 0;
	const ttl = Number.isInteger(cacheMs) ? Math.max(0, Math.min(60_000, cacheMs)) : 0;
	const fileCache = new Map();
	const envCache = new Map();
	let baseRealCache = null;

	const resolveEnvDir = async (environmentId, now) => {
		if (ttl > 0) {
			const hit = envCache.get(environmentId);
			if (hit && now - hit.at < ttl) {
				envCache.delete(environmentId);
				envCache.set(environmentId, hit);
				return hit.value;
			}
		}
		let envReal = null;
		try {
			const baseReal = ttl > 0 && baseRealCache && now - baseRealCache.at < ttl ? baseRealCache.value : await realpath(baseRoot);
			if (ttl > 0) baseRealCache = { at: now, value: baseReal };
			const candidate = resolve(baseReal, environmentId);
			if (candidate.startsWith(`${baseReal}${sep}`)) {
				const st = await lstat(candidate);
				if (st.isDirectory() && !st.isSymbolicLink()) {
					const resolvedEnv = await realpath(candidate);
					if (resolvedEnv.startsWith(`${baseReal}${sep}`)) envReal = resolvedEnv;
				}
			}
		} catch {
			envReal = null;
		}
		if (ttl > 0) {
			envCache.delete(environmentId);
			if (envCache.size >= 512) envCache.delete(envCache.keys().next().value);
			envCache.set(environmentId, { at: Date.now(), value: envReal });
		}
		return envReal;
	};

	const readOne = async (envReal, envPrefix, relPath) => {
		const fullPath = resolve(envReal, relPath);
		if (!fullPath.startsWith(envPrefix)) return null;
		let handle = null;
		try {
			// WHY: Include O_NONBLOCK so a FIFO in a public folder fails stat/isFile immediately instead of stalling open().
			handle = await open(fullPath, fsConstants.O_RDONLY | noFollowFlag | nonBlockFlag);
			const [st, fileReal] = await Promise.all([handle.stat(), realpath(fullPath)]);
			if (!st.isFile() || st.size > maxBytes || !fileReal.startsWith(envPrefix)) return null;
			const content = await handle.readFile("utf8");
			return Buffer.byteLength(content, "utf8") <= maxBytes ? content : null;
		} catch {
			return null;
		} finally {
			await handle?.close().catch(() => undefined);
		}
	};

	return async (environmentId, paths) => {
		const result = new Map();
		if (!ENVIRONMENT.test(environmentId) || !Array.isArray(paths) || paths.length === 0) return result;
		const now = Date.now();
		const missing = [];
		for (const relPath of paths) {
			if (typeof relPath !== "string" || !KEPT_PATH.test(relPath)) {
				result.set(relPath, null);
				continue;
			}
			if (ttl > 0) {
				const cacheKey = `${environmentId}\0${relPath}`;
				const hit = fileCache.get(cacheKey);
				if (hit && now - hit.at < ttl) {
					fileCache.delete(cacheKey);
					fileCache.set(cacheKey, hit);
					result.set(relPath, hit.value);
					continue;
				}
			}
			missing.push(relPath);
		}
		if (missing.length === 0) return result;
		const envReal = await resolveEnvDir(environmentId, now);
		if (!envReal) {
			for (const relPath of missing) result.set(relPath, null);
			return result;
		}
		const envPrefix = `${envReal}${sep}`;
		const uniqueMissing = [...new Set(missing)];
		const loaded = await Promise.all(uniqueMissing.map((relPath) => readOne(envReal, envPrefix, relPath)));
		const storedAt = Date.now();
		for (let i = 0; i < uniqueMissing.length; i++) {
			const relPath = uniqueMissing[i];
			const content = loaded[i];
			if (ttl > 0) {
				const cacheKey = `${environmentId}\0${relPath}`;
				fileCache.delete(cacheKey);
				if (fileCache.size >= 1_024) fileCache.delete(fileCache.keys().next().value);
				fileCache.set(cacheKey, { at: storedAt, value: content });
			}
			result.set(relPath, content);
		}
		return result;
	};
}

export function createTriggerWakeDispatcher({
	url,
	token = null,
	timeoutMs = 5_000,
	maxConcurrent = 32,
	maxQueued = 256,
	fetch = globalThis.fetch,
	onError = () => undefined,
}) {
	const endpoint = validateHttpUrl(url, "Trigger wake URL");
	if (token !== null && (typeof token !== "string" || token.trim() === "" || /[\r\n\0]/.test(token))) {
		throw new Error("Trigger wake token is invalid");
	}
	const timeout = Number.isInteger(timeoutMs) ? Math.max(500, Math.min(30_000, timeoutMs)) : 5_000;
	const concurrency = Number.isInteger(maxConcurrent) ? Math.max(1, Math.min(256, maxConcurrent)) : 32;
	const queueLimit = Number.isInteger(maxQueued) ? Math.max(0, Math.min(4_096, maxQueued)) : 256;
	let active = 0;
	const queue = [];
	const acquire = () => {
		if (active < concurrency) {
			active++;
			return Promise.resolve(true);
		}
		if (queue.length >= queueLimit) return Promise.resolve(false);
		return new Promise((resolve) => {
			queue.push(resolve);
		});
	};
	const release = () => {
		const next = queue.shift();
		if (next) {
			next(true);
		} else {
			active = Math.max(0, active - 1);
		}
	};
	return async (event) => {
		const acquired = await acquire();
		if (!acquired) {
			onError(new Error("Trigger wake queue is full"), event);
			return;
		}
		try {
			await withFetchTimeout(timeout, async (signal) => {
				const response = await fetch(endpoint, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						...(token ? { authorization: `Bearer ${token}` } : {}),
						...outboundDataTraceHeaders(),
					},
					body: JSON.stringify(event),
					redirect: "error",
					signal,
				});
				void response.body?.cancel().catch(() => undefined);
				if (!response.ok) {
					onError(new Error(`Trigger wake receiver returned HTTP ${response.status}`), event);
				}
			});
		} catch (error) {
			onError(error, event);
		} finally {
			release();
		}
	};
}
