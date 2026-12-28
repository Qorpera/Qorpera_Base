import type { IncomingMessage } from "node:http";
import { withAbortScopes } from "./abort-scope.ts";

export class ObjectDependencyError extends Error {
	readonly status: number;
	readonly unavailable: boolean;
	readonly lockConflict: boolean;

	constructor(status: number, lockConflict = false) {
		super(status === 503 ? "Object dependency is unavailable" : "Object authority rejected the operation");
		this.name = "ObjectDependencyError";
		this.status = status;
		this.unavailable = status === 429 || status >= 500;
		this.lockConflict = lockConflict;
	}
}

export class ObjectStatementTimeout extends ObjectDependencyError {
	constructor() {
		super(503);
		this.name = "ObjectStatementTimeout";
	}
}

export class ObjectLockConflict extends ObjectDependencyError {
	constructor() {
		super(503, true);
		this.name = "ObjectLockConflict";
	}
}

// WHY: PostgREST returns SQLSTATE classes 40/55 and 57014 as HTTP 500; these describe one company's state and must not open the shared circuit.
export function companyStateFailure(code: unknown): ObjectDependencyError {
	if (code === "55000") return new ObjectDependencyError(423);
	if (code === "40001" || code === "40P01" || code === "55P03") return new ObjectDependencyError(409, true);
	if (code === "57014") return new ObjectStatementTimeout();
	return new ObjectDependencyError(500);
}

// WHY: PostgREST returns SQLSTATE 23514 (storage quota) as HTTP 400; map it to 413 without opening the circuit.
export function folderStateFailure(code: unknown, status: number): ObjectDependencyError {
	if (code === "23514") return new ObjectDependencyError(413);
	const failure = companyStateFailure(code);
	return failure.status === 500 ? new ObjectDependencyError(status) : failure;
}

export function unavailableStateFailure(code: unknown): ObjectDependencyError {
	if (code === "40001" || code === "40P01" || code === "55P03") return new ObjectLockConflict();
	if (code === "57014") return new ObjectStatementTimeout();
	return new ObjectDependencyError(500);
}

export async function postgrestErrorCode(response: Response, signal: AbortSignal): Promise<unknown> {
	return (await postgrestError(response, signal)).code;
}

export async function postgrestError(
	response: Response,
	signal: AbortSignal,
): Promise<{ code: unknown; message: unknown }> {
	const errorBody = new AbortController();
	try {
		const body: unknown = JSON.parse(
			new TextDecoder().decode(
				await boundedObjectOperation(
					() =>
						withAbortScopes([signal, errorBody.signal], (scoped) =>
							readBoundedObjectResponse(response, 16 * 1024, scoped),
						),
					250,
				),
			),
		);
		return body && typeof body === "object"
			? {
					code: "code" in body ? body.code : undefined,
					message: "message" in body ? body.message : undefined,
				}
			: { code: undefined, message: undefined };
	} catch {
		return { code: undefined, message: undefined };
	} finally {
		errorBody.abort();
	}
}

export interface ObjectDependencyHealth {
	status: "unknown" | "healthy" | "unavailable";
	checkedAt?: string;
}

export async function readBoundedObjectResponse(
	response: Response,
	maximumBytes: number,
	signal: AbortSignal,
): Promise<Uint8Array> {
	if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0 || maximumBytes > 8 * 1024 * 1024) {
		throw new Error("Object response bound is invalid");
	}
	const declared = response.headers.get("content-length");
	if (signal.aborted || (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maximumBytes))) {
		void response.body?.cancel().catch(() => undefined);
		signal.throwIfAborted();
		throw new ObjectDependencyError(503);
	}
	const reader = response.body?.getReader();
	if (!reader) return new Uint8Array();
	const cancel = (): void => {
		void reader.cancel().catch(() => undefined);
	};
	signal.addEventListener("abort", cancel, { once: true });
	let bytes = 0;
	const chunks: Uint8Array[] = [];
	try {
		for (;;) {
			signal.throwIfAborted();
			const chunk = await reader.read();
			signal.throwIfAborted();
			if (chunk.done) break;
			bytes += chunk.value.byteLength;
			if (bytes > maximumBytes) throw new ObjectDependencyError(503);
			chunks.push(chunk.value);
		}
		return Buffer.concat(chunks, bytes);
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
		reader.releaseLock();
	}
}

export async function boundedObjectOperation<T>(operation: () => Promise<T>, timeoutMs = 5_000): Promise<T> {
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
		throw new Error("Object operation deadline is invalid");
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new ObjectDependencyError(503)), timeoutMs);
	});
	try {
		return await Promise.race([Promise.resolve().then(operation), timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function consumeBoundedIncomingBody(
	request: IncomingMessage,
	expectedBytes: number,
	timeoutMs: number,
	options: { readonly signal?: AbortSignal; readonly onBytes?: (count: number) => void } | undefined,
	collect: boolean,
): Promise<Buffer | undefined> {
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
		throw new Error("Object operation deadline is invalid");
	if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0) throw new Error("Object request bound is invalid");
	const bodyController = new AbortController();
	const abortBody = (): void => {
		if (!request.complete) request.destroy();
	};
	const onParentAbort = (): void => bodyController.abort(options?.signal?.reason);
	const bodyTimer = setTimeout(() => bodyController.abort(new ObjectDependencyError(503)), timeoutMs);
	bodyController.signal.addEventListener("abort", abortBody, { once: true });
	if (options?.signal?.aborted) onParentAbort();
	else options?.signal?.addEventListener("abort", onParentAbort, { once: true });
	try {
		bodyController.signal.throwIfAborted();
		const chunks: Buffer[] | undefined = collect ? [] : undefined;
		let count = 0;
		for await (const part of request) {
			bodyController.signal.throwIfAborted();
			if (chunks) {
				const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
				count += chunk.length;
				options?.onBytes?.(count);
				if (count > expectedBytes) {
					abortBody();
					throw new ObjectDependencyError(413);
				}
				chunks.push(chunk);
			} else {
				count += Buffer.isBuffer(part) ? part.length : Buffer.byteLength(part);
				options?.onBytes?.(count);
				if (count > expectedBytes) {
					abortBody();
					throw new ObjectDependencyError(413);
				}
			}
		}
		bodyController.signal.throwIfAborted();
		if (count !== expectedBytes) throw new ObjectDependencyError(400);
		if (!chunks) return undefined;
		return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, count);
	} catch (error) {
		if (bodyController.signal.aborted) {
			const reason = bodyController.signal.reason;
			throw reason instanceof ObjectDependencyError ? reason : new ObjectDependencyError(503);
		}
		throw error;
	} finally {
		clearTimeout(bodyTimer);
		options?.signal?.removeEventListener("abort", onParentAbort);
		bodyController.signal.removeEventListener("abort", abortBody);
	}
}

export async function readBoundedIncomingBody(
	request: IncomingMessage,
	expectedBytes: number,
	timeoutMs = 5_000,
	options?: { readonly signal?: AbortSignal; readonly onBytes?: (count: number) => void },
): Promise<Buffer> {
	return (await consumeBoundedIncomingBody(request, expectedBytes, timeoutMs, options, true))!;
}

export async function drainBoundedIncomingBody(
	request: IncomingMessage,
	expectedBytes: number,
	timeoutMs = 5_000,
	options?: { readonly signal?: AbortSignal },
): Promise<void> {
	await consumeBoundedIncomingBody(request, expectedBytes, timeoutMs, options, false);
}

export class ObjectDependency {
	readonly #timeoutMs: number;
	readonly #cooldownMs: number;
	readonly #now: () => number;
	#retryAt = 0;
	#probing = false;
	#successes = 0;
	#health: ObjectDependencyHealth = { status: "unknown" };

	constructor(timeoutMs = 5_000, cooldownMs = 5_000, now: () => number = Date.now) {
		if (
			!Number.isSafeInteger(timeoutMs) ||
			timeoutMs < 1 ||
			timeoutMs > 30_000 ||
			!Number.isSafeInteger(cooldownMs) ||
			cooldownMs < 0 ||
			cooldownMs > 30_000
		) {
			throw new Error("Object dependency deadlines are invalid");
		}
		this.#timeoutMs = timeoutMs;
		this.#cooldownMs = cooldownMs;
		this.#now = now;
	}

	health(): ObjectDependencyHealth {
		return { ...this.#health };
	}

	async run<T>(operation: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal): Promise<T> {
		if (this.#retryAt > this.#now() || (this.#retryAt > 0 && this.#probing)) {
			throw new ObjectDependencyError(503);
		}
		const probe = this.#retryAt > 0;
		if (probe) this.#probing = true;
		const successes = this.#successes;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let expired = false;
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				expired = true;
				const error = new ObjectDependencyError(503);
				controller.abort(error);
				reject(error);
			}, this.#timeoutMs);
		});
		try {
			const result = await Promise.race([Promise.resolve().then(() => operation(controller.signal)), timeout]);
			this.#successes++;
			this.#retryAt = 0;
			this.#health = { status: "healthy", checkedAt: new Date(this.#now()).toISOString() };
			return result;
		} catch (error) {
			const failure = error instanceof ObjectDependencyError ? error : new ObjectDependencyError(503);
			controller.abort(failure);
			if (caller?.aborted && !expired) throw failure;
			if (failure instanceof ObjectLockConflict) throw failure;
			// WHY: Another call succeeded while this statement ran, so one slow statement leaves the circuit closed.
			if (failure instanceof ObjectStatementTimeout && this.#successes !== successes) throw failure;
			this.#health = {
				status: failure.unavailable ? "unavailable" : "healthy",
				checkedAt: new Date(this.#now()).toISOString(),
			};
			this.#retryAt = failure.unavailable ? this.#now() + this.#cooldownMs : 0;
			throw failure;
		} finally {
			if (timer) clearTimeout(timer);
			if (probe) this.#probing = false;
		}
	}
}
