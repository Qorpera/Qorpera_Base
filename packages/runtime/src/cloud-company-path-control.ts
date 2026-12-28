import { outboundTraceHeaders } from "@qorpera/cloud-client/node/trace-context";
import {
	CloudCompanyHeadConflict,
	type CloudCompanyPathControl,
	type CloudCompanyPathRpc,
} from "./cloud-company-path-gateway.ts";
import {
	CloudCompanyFolderRpcError,
	CloudCompanyPathRpcMissing,
	CloudCompanyPathRpcParentMissing,
	CloudCompanyPathRpcPrecondition,
	CloudCompanyPathRpcRefusal,
} from "./cloud-company-path-refusal.ts";
import { CLOUD_COMPANY_PATH_RPC_MANIFEST, type CloudCompanyPathRpcSpec } from "./cloud-company-path-rpc-manifest.ts";
import {
	CloudControlRpcEnded,
	CloudControlRpcRefused,
	cloudControlEndedCode,
	cloudControlRefusalCode,
	cloudPostgrestError,
} from "./cloud-control-errors.ts";
import { NativeHostCallUnknown } from "./cloud-native-host-dispatch.ts";
import { CLOUD_TOOL_REQUEST_MAX_MS, cloudToolRequest } from "./cloud-native-tool-authority.ts";
import { CloudRuntimeDiagnosticError } from "./cloud-runtime-observability.ts";

const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;

export class HttpCloudCompanyPathControl implements CloudCompanyPathControl {
	readonly #url: string;
	readonly #serviceKey: string;
	readonly #fetch: typeof fetch;

	constructor(options: { supabaseUrl: string; serviceRoleKey: string; fetch?: typeof fetch }) {
		const url = new URL(options.supabaseUrl);
		if (
			url.protocol !== "https:" ||
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			url.pathname !== "/" ||
			!options.serviceRoleKey ||
			/[\r\n\0]/.test(options.serviceRoleKey)
		)
			throw new Error("Invalid Company File control configuration");
		this.#url = url.origin;
		this.#serviceKey = options.serviceRoleKey;
		this.#fetch = options.fetch ?? fetch;
	}

	call(
		method: CloudCompanyPathRpc,
		argumentsValue: Record<string, unknown>,
		signal: AbortSignal,
		timeoutMs?: number,
	): Promise<unknown> {
		if (!Object.hasOwn(CLOUD_COMPANY_PATH_RPC_MANIFEST, method))
			throw new Error("Unknown Company File control operation");
		const spec: CloudCompanyPathRpcSpec = CLOUD_COMPANY_PATH_RPC_MANIFEST[method];
		const body = JSON.stringify(argumentsValue);
		if (Buffer.byteLength(body) > 16 * 1024 * 1024) throw new Error("Company File control request too large");
		return cloudToolRequest(
			async (requestSignal) => {
				const headers: Record<string, string> = {
					apikey: this.#serviceKey,
					"content-type": "application/json",
					...outboundTraceHeaders(),
				};
				if (this.#serviceKey.startsWith("eyJ") && this.#serviceKey.split(".").length === 3)
					headers.authorization = `Bearer ${this.#serviceKey}`;
				const response = await this.#fetch(`${this.#url}/rest/v1/rpc/${method}`, {
					method: "POST",
					redirect: "error",
					signal: requestSignal,
					headers,
					body,
				}).catch((error: unknown) => {
					if (error instanceof NativeHostCallUnknown) throw error;
					throw new CloudRuntimeDiagnosticError("transport_unavailable", "Company File authority unavailable");
				});
				if (requestSignal.aborted) {
					void response.body?.cancel().catch(() => undefined);
					requestSignal.throwIfAborted();
				}
				if (response.status === 204 && spec.voidResponse === true) {
					void response.body?.cancel().catch(() => undefined);
					return null;
				}
				const maximum = response.ok ? (spec.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES) : 4096;
				const unreadable = (message: string): CloudRuntimeDiagnosticError =>
					new CloudRuntimeDiagnosticError(
						response.status >= 500 ? "transport_unavailable" : "invalid_response",
						message,
					);
				const reader = response.body?.getReader();
				if (!reader)
					throw new CloudRuntimeDiagnosticError("invalid_response", "Company File authority unavailable");
				const cancel = (): void => {
					void reader.cancel().catch(() => undefined);
				};
				requestSignal.addEventListener("abort", cancel, { once: true });
				const chunks: Uint8Array[] = [];
				let count = 0;
				try {
					for (;;) {
						requestSignal.throwIfAborted();
						const chunk = await reader.read().catch(() => {
							throw new CloudRuntimeDiagnosticError(
								"transport_unavailable",
								"Company File authority unavailable",
							);
						});
						if (chunk.done) break;
						count += chunk.value.byteLength;
						if (count > maximum) throw unreadable("Company File control response too large");
						chunks.push(chunk.value);
					}
				} finally {
					requestSignal.removeEventListener("abort", cancel);
					cancel();
					reader.releaseLock();
				}
				requestSignal.throwIfAborted();
				let value: unknown;
				try {
					const payload = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
					value = JSON.parse(UTF8_FATAL.decode(payload));
				} catch {
					throw unreadable("Company File authority unavailable");
				}
				if (!response.ok) {
					const postgrestError = (code: string): boolean =>
						!!value &&
						typeof value === "object" &&
						!Array.isArray(value) &&
						Object.keys(value).sort().join() === "code,details,hint,message" &&
						(value as Record<string, unknown>).code === code &&
						typeof (value as Record<string, unknown>).message === "string" &&
						["details", "hint"].every(
							(key) =>
								(value as Record<string, unknown>)[key] === null ||
								typeof (value as Record<string, unknown>)[key] === "string",
						);
					const folderCode =
						spec.folder === true && value && typeof value === "object" && !Array.isArray(value)
							? (value as Record<string, unknown>).code
							: undefined;
					if (
						typeof folderCode === "string" &&
						/^(?:[0-9A-Z]{5}|PGRST[1-9][0-9]{2})$/.test(folderCode) &&
						postgrestError(folderCode)
					)
						throw new CloudCompanyFolderRpcError(folderCode, (value as { message: string }).message);
					if ((response.status === 401 || response.status === 403) && postgrestError("42501"))
						throw new CloudCompanyPathRpcRefusal((value as { message: string }).message);
					if (response.status === 412 && postgrestError("PT412")) throw new CloudCompanyPathRpcPrecondition();
					if (response.status === 424 && postgrestError("PT424")) throw new CloudCompanyPathRpcParentMissing();
					if (
						(method === "qorpera_fence_native_context" || method === "qorpera_check_native_run") &&
						response.status === 404 &&
						postgrestError("PGRST202")
					)
						throw new CloudCompanyPathRpcMissing();
					if (
						response.status === 409 &&
						value &&
						typeof value === "object" &&
						!Array.isArray(value) &&
						Object.keys(value).every((key) => ["code", "message", "details", "hint"].includes(key)) &&
						(value as Record<string, unknown>).code === "PT409"
					)
						throw new CloudCompanyHeadConflict();
					const refused = cloudPostgrestError(value);
					if (
						refused &&
						(cloudControlRefusalCode(refused.code) ||
							(method === "qorpera_memory_run_resume_record" && refused.code === "23505") ||
							(method === "qorpera_native_surface_archive" && refused.code === "P0002"))
					)
						throw new CloudControlRpcRefused(refused.code, refused.message, "Company File authority unavailable");
					const category =
						response.status === 401 || response.status === 403
							? "authority_unavailable"
							: response.status === 412
								? "stale_version"
								: response.status === 400 || response.status === 422
									? "invalid_arguments"
									: "transport_unavailable";
					if (category === "transport_unavailable" && refused && cloudControlEndedCode(refused.code))
						throw new CloudControlRpcEnded("Company File authority unavailable", refused.code);
					throw new CloudRuntimeDiagnosticError(category, "Company File authority unavailable");
				}
				return value;
			},
			signal,
			timeoutMs ?? (method === "qorpera_fence_native_context" ? CLOUD_TOOL_REQUEST_MAX_MS : 3000),
		);
	}
}
