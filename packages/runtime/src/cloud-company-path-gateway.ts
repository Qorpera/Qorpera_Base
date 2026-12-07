import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { UUID_PATTERN as UUID } from "@qorpera/contracts";
import { parseCompanyComputerScreenshotAsset } from "./cloud-company-computer-screenshots.ts";
import { CloudCompanyPathRpcMissing, CloudCompanyPathRpcRefusal } from "./cloud-company-path-refusal.ts";
import {
	CLOUD_COMPANY_PATH_RPC_MANIFEST,
	type CloudCompanyPathRpc,
	type CloudCompanyPathRpcSpec,
} from "./cloud-company-path-rpc-manifest.ts";
import type { CloudNativeFenceRequest } from "./cloud-native-result-fence.ts";
import {
	CLOUD_TOOL_REQUEST_MAX_MS,
	type CloudNativeToolBinding,
	type CloudNativeToolIdentity,
	cloudToolRequest,
	parseCloudNativeToolBinding,
} from "./cloud-native-tool-authority.ts";
import type { CloudNativeFencedResult } from "./cloud-native-tool-boundary.ts";

export { CLOUD_COMPANY_PATH_RPC_MANIFEST, type CloudCompanyPathRpc, type CloudCompanyPathRpcSpec };

const SHA = /^[0-9a-f]{64}$/;

export interface CloudCompanyPathControl {
	call(
		method: CloudCompanyPathRpc,
		argumentsValue: Record<string, unknown>,
		signal: AbortSignal,
		timeoutMs?: number,
	): Promise<unknown>;
}

export class CloudCompanyHeadConflict extends Error {
	constructor() {
		super("Company File head changed");
	}
}

export class CloudCompanyPathNotText extends Error {
	readonly bytes: number | null;
	constructor(message = "Company File range is not UTF-8 text", bytes: number | null = null) {
		super(message);
		this.bytes = bytes;
	}
}

export interface CloudCompanyPathResult {
	schema: "qorpera.company-path-result/v1";
	state: "applied" | "proposed";
	operationKey: string;
	path: string;
	version: string | null;
	snapshotId: string | null;
	receiptId: string;
	proposalId: string | null;
}

function closed(value: unknown, keys: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		keys.some((key) => !Object.hasOwn(value, key)) ||
		Object.keys(value).some((key) => !keys.includes(key) && !optional.includes(key))
	)
		throw new Error("Invalid Company File data");
	return value as Record<string, unknown>;
}

function shownImageSha256(text: unknown, shownKind: "image" | "screen" | "picture"): string | undefined {
	if (typeof text !== "string") return undefined;
	let answer: unknown;
	try {
		answer = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!answer || typeof answer !== "object" || Array.isArray(answer)) return undefined;
	const { kind, imageSha256 } = answer as { kind?: unknown; imageSha256?: unknown };
	return kind === shownKind && typeof imageSha256 === "string" && SHA.test(imageSha256) ? imageSha256 : undefined;
}

function version(value: unknown, nullable = false): string | null {
	if (nullable && value === null) return null;
	if (typeof value !== "string" || !UUID.test(value)) throw new Error("Invalid Company File version");
	return value;
}

function integer(value: unknown, minimum: number, maximum: number): number {
	if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum)
		throw new Error("Invalid Company File bound");
	return value as number;
}

export class CloudCompanyPathGateway {
	readonly #binding: CloudNativeToolBinding;
	readonly #identity: CloudNativeToolIdentity;
	readonly #control: CloudCompanyPathControl;
	#fenceUnavailable = false;
	#checkUnavailable = false;
	#checkAnswered = false;
	readonly #contextOutputCache = new Map<
		string,
		{
			readonly raw: string;
			readonly kind: CloudNativeFencedResult["kind"];
			readonly imageSha256: string | undefined;
			readonly entry: Record<string, unknown>;
		}
	>();

	constructor(options: {
		binding: CloudNativeToolBinding;
		identity: CloudNativeToolIdentity;
		control: CloudCompanyPathControl;
	}) {
		this.#binding = parseCloudNativeToolBinding(options.binding);
		if (
			Object.entries(this.#binding).some(
				([key, value]) =>
					key !== "credentialCapsuleId" && options.identity[key as keyof CloudNativeToolIdentity] !== value,
			) ||
			!UUID.test(options.identity.companyId) ||
			!UUID.test(options.identity.environmentId)
		)
			throw new Error("Company File gateway does not match the admitted run");
		this.#identity = Object.freeze({ ...options.identity });
		this.#control = options.control;
	}

	async #call(
		method: CloudCompanyPathRpc,
		argumentsValue: Record<string, unknown>,
		signal: AbortSignal,
		timeoutMs?: number,
	): Promise<unknown> {
		return await cloudToolRequest(
			(requestSignal) => this.#control.call(method, argumentsValue, requestSignal, timeoutMs),
			signal,
			timeoutMs,
		);
	}

	#bound(): { p_environment_id: string; p_binding: CloudNativeToolBinding } {
		return { p_environment_id: this.#identity.environmentId, p_binding: this.#binding };
	}

	async assertReadableContext(signal: AbortSignal, timeoutMs?: number): Promise<void> {
		const checked = await this.#call(
			"qorpera_assert_company_path_reads",
			{ ...this.#bound(), p_paths: [] },
			signal,
			timeoutMs,
		);
		if (checked !== null) throw new Error("Invalid Company File context authorization");
	}

	async checkRun(signal: AbortSignal, timeoutMs?: number): Promise<unknown> {
		if (this.#checkUnavailable) return undefined;
		try {
			const authority = await this.#call("qorpera_check_native_run", this.#bound(), signal, timeoutMs);
			this.#checkAnswered = true;
			return authority;
		} catch (error) {
			// WHY: The host entry point refuses unlisted RPCs with 42501, so an initial refusal falls back to the separate checks.
			if (
				!signal.aborted &&
				(error instanceof CloudCompanyPathRpcMissing ||
					(error instanceof CloudCompanyPathRpcRefusal && !this.#checkAnswered))
			) {
				this.#checkUnavailable = true;
				return undefined;
			}
			throw error;
		}
	}

	async recordContextView(
		frame: CloudNativeFenceRequest,
		outputs: readonly CloudNativeFencedResult[],
		signal: AbortSignal,
	): Promise<void> {
		this.#assertContextReceipt(
			await this.#call(
				"qorpera_record_native_context_view",
				{ ...this.#bound(), p_view: this.#contextView(frame, outputs) },
				signal,
			),
			frame,
		);
	}

	async fenceContextView(
		frame: CloudNativeFenceRequest,
		outputs: readonly CloudNativeFencedResult[],
		signal: AbortSignal,
	): Promise<unknown> {
		if (this.#fenceUnavailable) return undefined;
		const view = this.#contextView(frame, outputs);
		let value: unknown;
		try {
			value = await this.#call(
				"qorpera_fence_native_context",
				{ ...this.#bound(), p_paths: [], p_view: view },
				signal,
				CLOUD_TOOL_REQUEST_MAX_MS,
			);
		} catch (error) {
			if (error instanceof CloudCompanyPathRpcMissing && !signal.aborted) {
				this.#fenceUnavailable = true;
				return undefined;
			}
			throw error;
		}
		const fenced = closed(value, ["schema", "authority", "receipt", "kept"]);
		if (
			fenced.schema !== "qorpera.native-context-fence/v1" ||
			!Array.isArray(fenced.kept) ||
			fenced.kept.length !== 0
		)
			throw new Error("Native context provenance was not confirmed");
		this.#assertContextReceipt(fenced.receipt, frame);
		return fenced.authority;
	}

	#contextView(frame: CloudNativeFenceRequest, outputs: readonly CloudNativeFencedResult[]): Record<string, unknown> {
		return {
			schema: "qorpera.native-context-view/v1",
			requestId: frame.requestId,
			threadId: frame.threadId,
			turnId: frame.turnId || null,
			purpose: frame.purpose,
			outputs: outputs.map((output) => {
				if (output.capture === undefined) {
					const cached = this.#contextOutputCache.get(output.callId);
					if (
						cached &&
						cached.raw === output.output &&
						cached.kind === output.kind &&
						cached.imageSha256 === output.imageSha256
					)
						return cached.entry;
				}
				const envelope = JSON.parse(output.output) as {
					status?: string;
					provenance?: {
						companyReadId?: string;
						companyId?: string;
						runId?: string;
						tool?: string;
						source?: string;
					};
					content?: { sha256?: string; text?: string; includedBytes?: number };
				};
				const capture = output.capture ? parseCompanyComputerScreenshotAsset(output.capture) : undefined;
				const ownKind =
					envelope.provenance?.tool === "machine_screen"
						? "screen"
						: envelope.provenance?.tool === "make_picture"
							? "picture"
							: undefined;
				const shown =
					!capture &&
					output.imageSha256 !== undefined &&
					envelope.status === "ok" &&
					((envelope.provenance?.tool === "company_read" &&
						typeof envelope.provenance.companyReadId === "string" &&
						shownImageSha256(envelope.content?.text, "image") === output.imageSha256) ||
						(ownKind !== undefined &&
							envelope.provenance?.source === "runtime" &&
							envelope.provenance.companyReadId === undefined &&
							envelope.provenance.companyId === this.#identity.companyId &&
							envelope.provenance.runId === this.#identity.runId &&
							shownImageSha256(envelope.content?.text, ownKind) === output.imageSha256));
				if (
					(output.imageSha256 !== capture?.sha256 && !shown) ||
					(capture &&
						(envelope.status !== "ok" ||
							envelope.provenance?.tool !== "computer_screenshot" ||
							envelope.provenance?.companyId !== this.#identity.companyId ||
							envelope.provenance?.runId !== this.#identity.runId ||
							typeof envelope.content?.text !== "string" ||
							!isDeepStrictEqual(JSON.parse(envelope.content.text), capture)))
				)
					throw new Error("Native capture provenance changed");
				const readId = envelope.provenance?.companyReadId;
				if (
					readId &&
					(envelope.provenance?.companyId !== this.#identity.companyId ||
						envelope.provenance?.runId !== this.#identity.runId ||
						!UUID.test(readId) ||
						typeof envelope.content?.sha256 !== "string" ||
						!SHA.test(envelope.content.sha256) ||
						typeof envelope.content.text !== "string" ||
						envelope.content.includedBytes !== Buffer.byteLength(envelope.content.text))
				)
					throw new Error("Company File output provenance changed");
				const entry: Record<string, unknown> = {
					...(capture ? { capture } : {}),
					callId: output.callId,
					kind: output.kind,
					sha256: createHash("sha256").update(output.output).digest("hex"),
					bytes: Buffer.byteLength(output.output),
					readId: readId ?? null,
					readSha256: readId ? envelope.content!.sha256! : null,
					includedBytes: readId ? envelope.content!.includedBytes! : null,
					includedSha256: readId ? createHash("sha256").update(envelope.content!.text!).digest("hex") : null,
				};
				if (output.capture === undefined) {
					this.#contextOutputCache.set(output.callId, {
						raw: output.output,
						kind: output.kind,
						imageSha256: output.imageSha256,
						entry,
					});
					if (this.#contextOutputCache.size > 8_192) {
						const oldest = this.#contextOutputCache.keys().next().value;
						if (oldest !== undefined) this.#contextOutputCache.delete(oldest);
					}
				}
				return entry;
			}),
		};
	}

	#assertContextReceipt(value: unknown, frame: CloudNativeFenceRequest): void {
		const receipt = closed(value, ["schema", "viewId", "requestId", "sha256", "ordinal"]);
		if (
			receipt.schema !== "qorpera.native-context-view-receipt/v1" ||
			receipt.requestId !== frame.requestId ||
			typeof receipt.sha256 !== "string" ||
			!SHA.test(receipt.sha256)
		)
			throw new Error("Native context provenance was not confirmed");
		version(receipt.viewId);
		integer(receipt.ordinal, 1, 2_147_483_647);
	}
}
