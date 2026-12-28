export function supabaseServiceHeaders(serviceKey: string): Record<string, string> {
	const headers: Record<string, string> = { apikey: serviceKey };
	if (serviceKey.startsWith("eyJ") && serviceKey.split(".").length === 3)
		headers.authorization = `Bearer ${serviceKey}`;
	return headers;
}

export class CloudRequestTimeoutError extends Error {
	constructor(
		message = "Cloud service did not respond before the request deadline. Retry when the service recovers.",
	) {
		super(message);
		this.name = "CloudRequestTimeoutError";
	}
}

export class CloudResponseLimitError extends Error {
	constructor() {
		super("Cloud response exceeds its byte limit");
		this.name = "CloudResponseLimitError";
	}
}

export async function withCloudDeadline<T>(
	operation: (signal: AbortSignal) => Promise<T>,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<T> {
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
		throw new Error("Cloud request deadline is invalid");
	}
	signal?.throwIfAborted();
	const controller = new AbortController();
	const onParentAbort = (): void => controller.abort(signal?.reason);
	if (signal) signal.addEventListener("abort", onParentAbort, { once: true });
	const combined = controller.signal;
	let rejectAbort: () => void = () => {};
	const cancelled = new Promise<never>((_resolve, reject) => {
		rejectAbort = () => reject(combined.reason);
		combined.addEventListener("abort", rejectAbort, { once: true });
	});
	const timer = setTimeout(() => controller.abort(new CloudRequestTimeoutError()), timeoutMs);
	(timer as { unref?: () => void }).unref?.();
	try {
		return await Promise.race([
			Promise.resolve().then(() => {
				combined.throwIfAborted();
				return operation(combined);
			}),
			cancelled,
		]);
	} catch (error) {
		controller.abort(error);
		throw error;
	} finally {
		clearTimeout(timer);
		if (signal) signal.removeEventListener("abort", onParentAbort);
		combined.removeEventListener("abort", rejectAbort);
	}
}

export async function readBoundedCloudResponse(
	response: Response,
	maximumBytes: number,
	signal: AbortSignal,
): Promise<Uint8Array> {
	if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0 || maximumBytes > 128 * 1024 * 1024)
		throw new Error("Cloud response byte limit is invalid");
	const declared = response.headers.get("content-length");
	if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maximumBytes)) {
		void response.body?.cancel().catch(() => undefined);
		throw new CloudResponseLimitError();
	}
	const reader = response.body?.getReader();
	if (!reader) {
		signal.throwIfAborted();
		return new Uint8Array();
	}
	const cancel = (): void => {
		void reader.cancel().catch(() => undefined);
	};
	signal.addEventListener("abort", cancel, { once: true });
	const chunks: Uint8Array[] = [];
	let length = 0;
	let finished = false;
	try {
		for (;;) {
			signal.throwIfAborted();
			const next = await reader.read();
			signal.throwIfAborted();
			if (next.done) {
				finished = true;
				break;
			}
			length += next.value.byteLength;
			if (length > maximumBytes) throw new CloudResponseLimitError();
			chunks.push(next.value);
		}
		if (chunks.length === 0) return new Uint8Array();
		if (chunks.length === 1) return chunks[0]!;
		const bytes = new Uint8Array(length);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return bytes;
	} finally {
		signal.removeEventListener("abort", cancel);
		if (!finished) cancel();
		reader.releaseLock();
	}
}
