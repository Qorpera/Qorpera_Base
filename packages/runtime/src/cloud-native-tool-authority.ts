import { performance } from "node:perf_hooks";
import { isRecord, UUID_ANY_CASE_PATTERN as UUID, UUID_PATTERN } from "@qorpera/contracts";
import {
	cloudControlBackoffMs,
	cloudControlEnded,
	cloudControlPause,
	cloudControlRetryable,
} from "./cloud-control-errors.ts";
import { CloudRuntimeDiagnosticError } from "./cloud-runtime-observability.ts";
import { type CloudRuntimeReasoningEffort, isCloudRuntimeReasoningEffort } from "./cloud-runtime-policy.ts";

export const CLOUD_NATIVE_TOOL_AUTHORITY_SCHEMA = "qorpera.native-tool-authority/v1";
export const CLOUD_NATIVE_TOOL_AUTHORITY_WINDOW_MS = 30_000;
const REQUEST_TIMEOUT_MS = 5_000;
export const CLOUD_TOOL_REQUEST_MAX_MS = 300_000;
const REFRESH_MS = 10_000;
const SHA256 = /^[0-9a-f]{64}$/;

export type CloudNativePayer =
	| { readonly provider: "openai"; readonly nativeHarness: "codex-cli" }
	| { readonly provider: "anthropic"; readonly nativeHarness: "claude-code" };

export function cloudNativePayer(provider: unknown, nativeHarness: unknown): CloudNativePayer | undefined {
	if (provider === "openai" && nativeHarness === "codex-cli") return { provider, nativeHarness };
	if (provider === "anthropic" && nativeHarness === "claude-code") return { provider, nativeHarness };
	return undefined;
}

export interface CloudNativeToolBinding {
	readonly leaseId: string;
	readonly runId: string;
	readonly jobId: string;
	readonly runnerId: string;
	readonly assignmentId: string;
	readonly credentialCapsuleId: string;
	readonly computeIdentityId: string;
	readonly provider: CloudNativePayer["provider"];
	readonly nativeHarness: CloudNativePayer["nativeHarness"];
	readonly model: string;
}

export interface CloudNativeToolIdentity {
	readonly companyId: string;
	readonly environmentId: string;
	readonly runId: string;
	readonly jobId: string;
	readonly runnerId: string;
	readonly assignmentId: string;
	readonly leaseId: string;
	readonly computeIdentityId: string;
	readonly staffAgentId: string;
	readonly staffVersion: number;
	readonly sessionId: string | null;
	readonly requesterUserId: string;
	readonly sponsorUserId: string | null;
	readonly sponsorBindingId: string;
	readonly sponsorVersion: number;
	readonly providerConnectionId: string;
	readonly providerConnectionVersion: number;
	readonly audienceKind: "company" | "member_private";
	readonly audienceUserId: string | null;
	readonly runtimeBundleId: string;
	readonly runtimeBundleSha256: string;
	readonly reasoningEffort: CloudRuntimeReasoningEffort;
	readonly reasoningPolicySha256: string;
	readonly provider: CloudNativePayer["provider"];
	readonly nativeHarness: CloudNativePayer["nativeHarness"];
	readonly model: string;
}

export interface CloudNativeToolAuthority {
	readonly schema: typeof CLOUD_NATIVE_TOOL_AUTHORITY_SCHEMA;
	readonly identity: CloudNativeToolIdentity;
	readonly validForMs: number;
}

export interface CloudNativeToolAuthorityReader {
	describeToolAuthority(binding: CloudNativeToolBinding, signal: AbortSignal): Promise<unknown>;
	readonly runRowMs?: number;
}

function authorityObject(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw new Error("Invalid cloud tool authority");
	return value;
}

export function parseCloudNativeToolBinding(value: unknown): CloudNativeToolBinding {
	const input = authorityObject(value);
	const payer = cloudNativePayer(input.provider, input.nativeHarness);
	const keys = ["leaseId", "runId", "jobId", "runnerId", "assignmentId", "credentialCapsuleId", "computeIdentityId"];
	if (
		keys.some((key) => typeof input[key] !== "string" || !UUID.test(input[key] as string)) ||
		Object.keys(input).some((key) => ![...keys, "provider", "nativeHarness", "model"].includes(key)) ||
		!payer ||
		typeof input.model !== "string" ||
		!input.model.trim() ||
		input.model.length > 160 ||
		/[\0\r\n]/.test(input.model)
	)
		throw new Error("Invalid cloud tool binding");
	return Object.freeze({
		leaseId: input.leaseId as string,
		runId: input.runId as string,
		jobId: input.jobId as string,
		runnerId: input.runnerId as string,
		assignmentId: input.assignmentId as string,
		credentialCapsuleId: input.credentialCapsuleId as string,
		computeIdentityId: input.computeIdentityId as string,
		...payer,
		model: input.model,
	});
}

export function isNativeJobHolder(value: unknown): value is string {
	const [kind, jobId, token, ...rest] = typeof value === "string" ? value.split(".") : [];
	return kind === "job" && UUID_PATTERN.test(jobId ?? "") && /^[A-Za-z0-9_-]{43}$/.test(token ?? "") && !rest.length;
}

export function parseCloudNativeToolAuthority(
	value: unknown,
	binding: CloudNativeToolBinding,
): CloudNativeToolAuthority {
	const input = authorityObject(value);
	const identity = authorityObject(input.identity);
	const uuidKeys = [
		"companyId",
		"environmentId",
		"runId",
		"jobId",
		"runnerId",
		"assignmentId",
		"leaseId",
		"computeIdentityId",
		"staffAgentId",
		"requesterUserId",
		"sponsorBindingId",
		"providerConnectionId",
		"runtimeBundleId",
	] as const;
	const nullableUuidKeys = ["sessionId", "sponsorUserId", "audienceUserId"] as const;
	const versionKeys = ["staffVersion", "sponsorVersion", "providerConnectionVersion"] as const;
	if (
		input.schema !== CLOUD_NATIVE_TOOL_AUTHORITY_SCHEMA ||
		Object.keys(input).some((key) => !["schema", "identity", "validForMs"].includes(key)) ||
		!Number.isSafeInteger(input.validForMs) ||
		(input.validForMs as number) < 1 ||
		(input.validForMs as number) > CLOUD_NATIVE_TOOL_AUTHORITY_WINDOW_MS ||
		uuidKeys.some((key) => typeof identity[key] !== "string" || !UUID.test(identity[key] as string)) ||
		nullableUuidKeys.some(
			(key) => identity[key] !== null && (typeof identity[key] !== "string" || !UUID.test(identity[key] as string)),
		) ||
		versionKeys.some((key) => !Number.isSafeInteger(identity[key]) || (identity[key] as number) < 1) ||
		!(["company", "member_private"] as const).includes(identity.audienceKind as "company" | "member_private") ||
		typeof identity.runtimeBundleSha256 !== "string" ||
		!SHA256.test(identity.runtimeBundleSha256) ||
		!isCloudRuntimeReasoningEffort(identity.reasoningEffort) ||
		typeof identity.reasoningPolicySha256 !== "string" ||
		!SHA256.test(identity.reasoningPolicySha256) ||
		(identity.audienceKind === "company" && identity.audienceUserId !== null) ||
		(identity.audienceKind === "member_private" &&
			(identity.audienceUserId === null || identity.audienceUserId !== identity.requesterUserId)) ||
		Object.keys(identity).some(
			(key) =>
				![
					...uuidKeys,
					...nullableUuidKeys,
					...versionKeys,
					"audienceKind",
					"runtimeBundleSha256",
					"reasoningEffort",
					"reasoningPolicySha256",
					"provider",
					"nativeHarness",
					"model",
				].includes(key),
		) ||
		[
			"leaseId",
			"runId",
			"jobId",
			"runnerId",
			"assignmentId",
			"computeIdentityId",
			"provider",
			"nativeHarness",
			"model",
		].some((key) => identity[key] !== binding[key as keyof CloudNativeToolBinding])
	)
		throw new Error("Cloud tool authority does not match its run");
	const projected = Object.fromEntries(
		[
			...uuidKeys,
			...nullableUuidKeys,
			...versionKeys,
			"audienceKind",
			"runtimeBundleSha256",
			"reasoningEffort",
			"reasoningPolicySha256",
			"provider",
			"nativeHarness",
			"model",
		].map((key) => [key, identity[key]]),
	) as unknown as CloudNativeToolIdentity;
	return Object.freeze({
		schema: CLOUD_NATIVE_TOOL_AUTHORITY_SCHEMA,
		identity: Object.freeze(projected),
		validForMs: input.validForMs as number,
	});
}

export const CLOUD_PAIRED_REQUEST_TIMEOUT_MS = 10_000;
export const CLOUD_RUN_ROW_READ_MS = 20_000;
export const CLOUD_RUN_ROW_LONG_READ_MS = 37_000;
export const CLOUD_RUN_ROW_WRITE_MS = CLOUD_RUN_ROW_READ_MS;
export const CLOUD_NATIVE_FENCE_CALL_TIMEOUT_MS = CLOUD_RUN_ROW_LONG_READ_MS;

export async function cloudRunRowWrite<T>(
	run: CloudNativeToolRun | undefined,
	write: (signal: AbortSignal) => Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	return run
		? (await run.retry(write, signal, CLOUD_RUN_ROW_WRITE_MS, CLOUD_RUN_ROW_WRITE_MS)).value
		: cloudToolRequest(write, signal, CLOUD_RUN_ROW_WRITE_MS);
}

export function cloudToolRequest<T>(
	operation: (signal: AbortSignal) => Promise<T>,
	signal: AbortSignal,
	timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > CLOUD_TOOL_REQUEST_MAX_MS)
		throw new Error("Invalid cloud tool request deadline");
	if (signal.aborted)
		return Promise.reject(new CloudRuntimeDiagnosticError("cancelled", "Cloud tool authority unavailable"));
	const request = new AbortController();
	let timedOut = false;
	const onParentAbort = (): void => request.abort(signal.reason);
	signal.addEventListener("abort", onParentAbort, { once: true });
	const timer = setTimeout(() => {
		timedOut = true;
		request.abort();
	}, timeoutMs);
	let abort: () => void = () => undefined;
	return new Promise<T>((resolve, reject) => {
		abort = (): void =>
			reject(
				new CloudRuntimeDiagnosticError(timedOut ? "timeout" : "cancelled", "Cloud tool authority unavailable"),
			);
		request.signal.addEventListener("abort", abort, { once: true });
		if (request.signal.aborted) abort();
		else
			Promise.resolve()
				.then(() => {
					request.signal.throwIfAborted();
					return operation(request.signal);
				})
				.then(resolve, reject);
	}).finally(() => {
		clearTimeout(timer);
		signal.removeEventListener("abort", onParentAbort);
		request.signal.removeEventListener("abort", abort);
	});
}

async function withCombinedAbort<T>(
	a: AbortSignal,
	b: AbortSignal,
	use: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	if (a === b) return use(a);
	const controller = new AbortController();
	const abortFromA = () => controller.abort(a.reason);
	const abortFromB = () => controller.abort(b.reason);
	if (a.aborted) controller.abort(a.reason);
	else if (b.aborted) controller.abort(b.reason);
	else {
		a.addEventListener("abort", abortFromA, { once: true });
		b.addEventListener("abort", abortFromB, { once: true });
	}
	try {
		return await use(controller.signal);
	} finally {
		a.removeEventListener("abort", abortFromA);
		b.removeEventListener("abort", abortFromB);
	}
}

interface CheckWaiter {
	readonly signal: AbortSignal;
	readonly resolve: () => void;
	readonly reject: (error: unknown) => void;
	onAbort?: () => void;
}

interface CheckBatch {
	readonly waiters: Set<CheckWaiter>;
	readonly abort: AbortController;
	timeoutMs: number | undefined;
	started: boolean;
}

export class CloudNativeToolRun {
	readonly binding: CloudNativeToolBinding;
	readonly signal: AbortSignal;
	readonly #reader: CloudNativeToolAuthorityReader;
	readonly #holdMs: number | undefined;
	readonly #runRowMs: number | undefined;
	readonly #parentSignal: AbortSignal;
	readonly #onParentAbort: () => void;
	readonly #stop = new AbortController();
	#identity?: CloudNativeToolIdentity;
	#identityText?: string;
	#deadline = 0;
	#validForMs = 0;
	#readAt = Number.NEGATIVE_INFINITY;
	#watchdog?: ReturnType<typeof setTimeout>;
	#refresh?: ReturnType<typeof setTimeout>;
	#activeBatch: CheckBatch | null = null;
	#queuedBatch: CheckBatch | null = null;
	#flushScheduled = false;

	private constructor(
		binding: CloudNativeToolBinding,
		reader: CloudNativeToolAuthorityReader,
		signal: AbortSignal,
		holdMs: number | undefined,
		runRowMs: number | undefined,
	) {
		this.binding = parseCloudNativeToolBinding(binding);
		this.#reader = reader;
		this.#holdMs = holdMs;
		this.#runRowMs = runRowMs;
		this.#parentSignal = signal;
		this.#onParentAbort = () => this.close(signal.reason);
		if (signal.aborted) this.#stop.abort(signal.reason);
		else signal.addEventListener("abort", this.#onParentAbort, { once: true });
		this.signal = this.#stop.signal;
		this.signal.addEventListener(
			"abort",
			() => {
				clearTimeout(this.#watchdog);
				clearTimeout(this.#refresh);
				this.#parentSignal.removeEventListener("abort", this.#onParentAbort);
			},
			{ once: true },
		);
	}

	static async open(
		binding: CloudNativeToolBinding,
		reader: CloudNativeToolAuthorityReader,
		signal: AbortSignal,
		holdMs?: number,
	): Promise<CloudNativeToolRun> {
		if (holdMs !== undefined && (!Number.isSafeInteger(holdMs) || holdMs < CLOUD_NATIVE_TOOL_AUTHORITY_WINDOW_MS))
			throw new Error("Cloud tool authority hold is invalid");
		const runRowMs = reader.runRowMs;
		if (
			runRowMs !== undefined &&
			(!Number.isSafeInteger(runRowMs) || runRowMs < 1 || runRowMs > CLOUD_TOOL_REQUEST_MAX_MS)
		)
			throw new Error("Cloud tool authority reader is invalid");
		const run = new CloudNativeToolRun(binding, reader, signal, holdMs, runRowMs);
		try {
			await run.assertActive(signal);
			return run;
		} catch {
			run.close();
			throw new Error("Cloud tool authority unavailable");
		}
	}

	get identity(): CloudNativeToolIdentity {
		if (!this.#identity) throw new Error("Cloud tool run is not admitted");
		return this.#identity;
	}

	markChecked(checkedAt = performance.now()): void {
		if (this.signal.aborted || !this.#identity || checkedAt >= this.#deadline) return;
		// WHY: Authoritative SQL RPCs verify live run authority without extending server lease deadlines.
		if (checkedAt > this.#readAt) this.#readAt = checkedAt;
	}

	async assertActive(signal: AbortSignal, timeoutMs?: number): Promise<void> {
		const runRowMs = this.#runRowMs;
		await this.#check(
			signal,
			runRowMs === undefined ? timeoutMs : Math.max(timeoutMs ?? REQUEST_TIMEOUT_MS, runRowMs),
		);
	}

	async assertFresh(signal: AbortSignal, maxAgeMs: number, timeoutMs?: number): Promise<void> {
		if (this.signal.aborted) {
			this.close();
			throw new Error("Cloud tool authority unavailable", { cause: this.signal.reason });
		}
		if (signal !== this.signal && signal.aborted) {
			throw new Error("Cloud tool authority unavailable", { cause: signal.reason });
		}
		const now = performance.now();
		const boundedMs = Math.min(maxAgeMs, this.#validForMs);
		// WHY: honor server validForMs within a short bounded window after a live check without weakening lease expiry or hold fences.
		if (this.#identity && now < this.#deadline && now - this.#readAt < boundedMs) return;
		await this.assertActive(signal, timeoutMs);
	}

	async assertActiveWith(
		read: (signal: AbortSignal) => Promise<unknown>,
		signal: AbortSignal,
		timeoutMs?: number,
		runRowMs?: number,
	): Promise<boolean> {
		return withCombinedAbort(signal, this.signal, async (combined) => {
			try {
				combined.throwIfAborted();
				if (this.#identity && performance.now() >= this.#deadline) throw new Error("Cloud tool authority expired");
				const { value, started } = await this.retry(read, combined, timeoutMs, runRowMs);
				if (value === undefined) return false;
				this.#apply(value, started, combined);
				return true;
			} catch (error) {
				if (!this.#isCallerOnlyAbort(signal, error)) this.close();
				throw new Error("Cloud tool authority unavailable", { cause: error });
			}
		});
	}

	async retry<T>(
		read: (signal: AbortSignal) => Promise<T>,
		signal: AbortSignal,
		timeoutMs?: number,
		runRowMs?: number,
	): Promise<{ value: T; started: number }> {
		return withCombinedAbort(signal, this.signal, async (combined) => {
			const begun = performance.now();
			const limit = (): number => (this.#identity ? this.#deadline : begun + CLOUD_NATIVE_TOOL_AUTHORITY_WINDOW_MS);
			let attemptLimitMs = timeoutMs ?? REQUEST_TIMEOUT_MS;
			for (let attempt = 0; ; attempt += 1) {
				combined.throwIfAborted();
				const started = performance.now();
				try {
					const attemptMs = Math.min(attemptLimitMs, Math.floor(limit() - started));
					if (attemptMs < 1) throw new Error("Cloud tool authority unavailable");
					return { value: await cloudToolRequest(read, combined, attemptMs), started };
				} catch (error) {
					if (error instanceof CloudRuntimeDiagnosticError && error.category === "timeout")
						attemptLimitMs = Math.min(CLOUD_TOOL_REQUEST_MAX_MS, attemptLimitMs * 2);
					const pause = cloudControlBackoffMs(attempt);
					if (combined.aborted || !cloudControlRetryable(error) || performance.now() + pause >= limit())
						throw error;
					const copyMs =
						runRowMs === undefined || cloudControlEnded(error)
							? 0
							: Math.ceil(started + runRowMs - performance.now());
					const waitMs = Math.max(pause, copyMs);
					if (!this.#identity && performance.now() + waitMs >= limit()) throw error;
					await cloudControlPause(waitMs, combined);
				}
			}
		});
	}

	#isCallerOnlyAbort(signal: AbortSignal, error: unknown): boolean {
		if (signal === this.signal || !signal.aborted || this.signal.aborted) return false;
		if (this.#identity && performance.now() >= this.#deadline) return false;
		return (
			error === signal.reason ||
			(error instanceof CloudRuntimeDiagnosticError && error.category === "cancelled") ||
			(error instanceof Error && error.name === "AbortError")
		);
	}

	#check(signal: AbortSignal, timeoutMs: number | undefined): Promise<void> {
		if (this.signal.aborted) {
			this.close();
			return Promise.reject(new Error("Cloud tool authority unavailable", { cause: this.signal.reason }));
		}
		if (signal !== this.signal && signal.aborted) {
			return Promise.reject(new Error("Cloud tool authority unavailable", { cause: signal.reason }));
		}
		const effectiveTimeout = timeoutMs ?? REQUEST_TIMEOUT_MS;
		let batch = this.#queuedBatch;
		if (!batch) {
			batch = {
				waiters: new Set(),
				abort: new AbortController(),
				timeoutMs: effectiveTimeout,
				started: false,
			};
			this.#queuedBatch = batch;
		} else {
			batch.timeoutMs = Math.max(batch.timeoutMs ?? REQUEST_TIMEOUT_MS, effectiveTimeout);
		}
		const target = batch;
		return new Promise<void>((resolve, reject) => {
			const waiter: CheckWaiter = { signal, resolve, reject };
			if (signal !== this.signal) {
				const onAbort = (): void => {
					// WHY: a caller signal derived from this.signal aborts when check closes the run; let check's cause win.
					if (this.signal.aborted) return;
					target.waiters.delete(waiter);
					reject(new Error("Cloud tool authority unavailable", { cause: signal.reason }));
					if (target.waiters.size === 0) {
						if (target.started) target.abort.abort(signal.reason);
						else if (this.#queuedBatch === target) this.#queuedBatch = null;
					}
				};
				waiter.onAbort = onAbort;
				signal.addEventListener("abort", onAbort, { once: true });
			}
			target.waiters.add(waiter);
			this.#scheduleFlush();
		});
	}

	#scheduleFlush(): void {
		if (this.#activeBatch || this.#flushScheduled || !this.#queuedBatch) return;
		this.#flushScheduled = true;
		queueMicrotask(() => {
			this.#flushScheduled = false;
			if (this.#activeBatch || !this.#queuedBatch) return;
			const batch = this.#queuedBatch;
			this.#queuedBatch = null;
			if (batch.waiters.size === 0) return;
			this.#activeBatch = batch;
			void this.#runBatch(batch);
		});
	}

	async #runBatch(batch: CheckBatch): Promise<void> {
		batch.started = true;
		const read = (requestSignal: AbortSignal): Promise<unknown> =>
			this.#reader.describeToolAuthority(this.binding, requestSignal);
		try {
			await withCombinedAbort(batch.abort.signal, this.signal, async (combined) => {
				combined.throwIfAborted();
				if (this.#identity && performance.now() >= this.#deadline) throw new Error("Cloud tool authority expired");
				// WHY: one RPC serves every caller queued before it started, preserving post-arrival freshness.
				const { value, started } = await this.retry(read, combined, batch.timeoutMs, this.#runRowMs);
				this.#apply(value, started, combined);
			});
			const waiters = [...batch.waiters];
			batch.waiters.clear();
			for (const waiter of waiters) {
				if (waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
				waiter.resolve();
			}
		} catch (error) {
			const callerOnlyAbort =
				batch.waiters.size === 0 &&
				batch.abort.signal.aborted &&
				!this.signal.aborted &&
				!(this.#identity && performance.now() >= this.#deadline) &&
				(error === batch.abort.signal.reason ||
					(error instanceof CloudRuntimeDiagnosticError && error.category === "cancelled") ||
					(error instanceof Error && error.name === "AbortError"));
			if (!callerOnlyAbort) this.close();
			const waiters = [...batch.waiters];
			batch.waiters.clear();
			const failure = new Error("Cloud tool authority unavailable", { cause: error });
			for (const waiter of waiters) {
				if (waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
				waiter.reject(failure);
			}
		} finally {
			this.#activeBatch = null;
			if (this.#queuedBatch) {
				const next = this.#queuedBatch;
				this.#queuedBatch = null;
				if (next.waiters.size > 0) {
					this.#activeBatch = next;
					void this.#runBatch(next);
				}
			}
		}
	}

	#apply(value: unknown, started: number, signal: AbortSignal): void {
		const authority = parseCloudNativeToolAuthority(value, this.binding);
		signal.throwIfAborted();
		const identityText = JSON.stringify(authority.identity);
		if (this.#identityText && this.#identityText !== identityText) throw new Error("Cloud tool authority changed");
		if (started <= this.#readAt) return;
		const deadline =
			started +
			(this.#holdMs !== undefined && authority.validForMs === CLOUD_NATIVE_TOOL_AUTHORITY_WINDOW_MS
				? this.#holdMs
				: authority.validForMs);
		if (deadline <= performance.now()) throw new Error("Cloud tool authority expired");
		this.#readAt = started;
		this.#validForMs = authority.validForMs;
		this.#identity = authority.identity;
		this.#identityText = identityText;
		this.#deadline = deadline;
		clearTimeout(this.#watchdog);
		clearTimeout(this.#refresh);
		this.#watchdog = setTimeout(() => this.close(), Math.max(1, deadline - performance.now()));
		this.#refresh = setTimeout(
			() => {
				void this.assertActive(this.signal).catch(() => undefined);
			},
			Math.min(REFRESH_MS, Math.max(1, (deadline - performance.now()) / 2)),
		);
	}

	close(reason?: unknown): void {
		clearTimeout(this.#watchdog);
		clearTimeout(this.#refresh);
		this.#parentSignal.removeEventListener("abort", this.#onParentAbort);
		if (reason !== undefined) this.#stop.abort(reason);
		else this.#stop.abort();
	}
}
