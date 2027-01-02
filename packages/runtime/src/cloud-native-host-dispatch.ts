import { supabaseServiceHeaders } from "@qorpera/cloud-client/cloud-request";
import { UUID_PATTERN } from "@qorpera/contracts";
import type { WebSocketLikeConstructor } from "@supabase/realtime-js";
import { CLOUD_COMPANY_PATH_RPC_MANIFEST, type CloudCompanyPathRpcSpec } from "./cloud-company-path-rpc-manifest.ts";

const NON_PATH_NATIVE_HOST_CALLS: ReadonlyArray<readonly [string, "standard" | "long"]> = [
	["qorpera_append_native_interaction_request", "standard"],
	["qorpera_apply_company_path_approval", "standard"],
	["qorpera_apply_company_path_approval_v3", "standard"],
	["qorpera_assert_native_office_captures", "standard"],
	["qorpera_authorize_coding_turn", "standard"],
	["qorpera_begin_native_coding_execution", "standard"],
	["qorpera_begin_native_company_execution_v2", "standard"],
	["qorpera_begin_native_tool_operation", "standard"],
	["qorpera_check_company_path_mutation", "standard"],
	["qorpera_commit_company_path_mutation", "standard"],
	["qorpera_complete_native_tool_operation", "standard"],
	["qorpera_confirm_company_path_read", "standard"],
	["qorpera_describe_native_tool_authority", "standard"],
	["qorpera_folder_complete_run_receipt", "standard"],
	["qorpera_folder_worker_parent_run", "standard"],
	["qorpera_list_company_paths", "standard"],
	["qorpera_list_company_paths_v2", "standard"],
	["qorpera_memory_view_reference_check_run", "standard"],
	["qorpera_native_company_file_write", "standard"],
	["qorpera_native_company_file_write_source", "standard"],
	["qorpera_native_office_capture", "standard"],
	["qorpera_native_office_descriptor", "standard"],
	["qorpera_native_office_operation", "standard"],
	["qorpera_native_office_screen", "standard"],
	["qorpera_native_office_start", "standard"],
	["qorpera_native_office_start_descriptor", "standard"],
	["qorpera_prepare_company_path_approval", "standard"],
	["qorpera_prepare_company_path_mutation", "standard"],
	["qorpera_read_coding_turn_context", "standard"],
	["qorpera_coding_own_instructions", "standard"],
	["qorpera_read_company_path", "standard"],
	["qorpera_read_company_path_v2", "standard"],
	["qorpera_read_native_office_capture", "standard"],
	["qorpera_record_coding_context_view", "standard"],
	["qorpera_self_approve_organization_proposal", "standard"],
	["qorpera_send_native_agent_message", "standard"],
	["qorpera_submit_coding_turn", "standard"],
	["qorpera_validate_native_provider_execution_lease", "long"],
	["qorpera_verify_company_path_file", "standard"],
	["qorpera_verify_company_path_tree", "standard"],
];

export const NATIVE_HOST_CALLS: ReadonlyMap<string, "standard" | "long"> = new Map<string, "standard" | "long">(
	[
		...Object.entries(CLOUD_COMPANY_PATH_RPC_MANIFEST).flatMap(
			([name, spec]): Array<readonly [string, "standard" | "long"]> => {
				const { hostBudget } = spec as CloudCompanyPathRpcSpec;
				return hostBudget === null ? [] : [[name, hostBudget]];
			},
		),
		...NON_PATH_NATIVE_HOST_CALLS,
	].sort(([left], [right]) => left.localeCompare(right, "en")),
);

export const NATIVE_HOST_IDENTITY_CALLS: ReadonlySet<string> = new Set([
	"qorpera_complete_native_account_refresh",
	"qorpera_complete_native_provider_login",
	"qorpera_compute_identity_login_in_vault",
	"qorpera_describe_native_account_refresh_route",
	"qorpera_describe_native_provider_login",
	"qorpera_identity_recovery_runtime_state",
	"qorpera_list_native_provider_account_refreshes",
	"qorpera_record_native_provider_account_metadata",
]);

export class NativeHostCallUnknown extends Error {
	constructor() {
		super("Not a native host call");
		this.name = "NativeHostCallUnknown";
	}
}

export class NativeHostCredentialError extends Error {
	readonly code: "NATIVE_HOST_CREDENTIAL" | "NATIVE_HOST_BUSY";

	constructor(code: "NATIVE_HOST_CREDENTIAL" | "NATIVE_HOST_BUSY", message: string) {
		super(message);
		this.name = "NativeHostCredentialError";
		this.code = code;
	}
}

export interface NativeHostJobCredential {
	readonly leaseToken: string;
	readonly publishableKey: string;
	readonly identityCredential?: string;
}

export interface NativeHostIdentityCredential {
	readonly computeIdentityId: string;
	readonly credential: string;
	readonly publishableKey: string;
}

const RPC_PATH = /^\/rest\/v1\/rpc\/([a-z0-9_]{1,128})$/;
const LEASE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const CAPSULE_OBJECT_PATH = /^\/storage\/v1\/object\/qorpera-native-compute-capsules\/([^/]+)\.capsule$/;
export const NATIVE_HOLDER_HEADER = "x-qorpera-identity";

export function isNativeHostPublishableKey(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 4096) return false;
	if (/^sb_publishable_[A-Za-z0-9_-]{8,}$/.test(value)) return true;
	const parts = value.split(".");
	if (parts.length !== 3 || !value.startsWith("eyJ") || !parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part)))
		return false;
	try {
		const claims: unknown = JSON.parse(Buffer.from(parts[1] as string, "base64url").toString("utf8"));
		return typeof claims === "object" && claims !== null && (claims as { role?: unknown }).role === "anon";
	} catch {
		return false;
	}
}

export class NativeHostDispatch {
	readonly fetch: typeof fetch;
	readonly #origin: string;
	readonly #fetch: typeof fetch;
	#identity: NativeHostIdentityCredential;
	#job: { jobId: string; leaseToken: string; publishableKey: string } | undefined;

	constructor(options: { supabaseUrl: string; identity: NativeHostIdentityCredential; fetch?: typeof fetch }) {
		this.#origin = new URL(options.supabaseUrl).origin;
		this.#identity = checkedIdentity(options.identity);
		this.#fetch = options.fetch ?? fetch;
		this.fetch = (input, init) => this.#dispatch(input, init);
	}

	begin(jobId: string, credential: NativeHostJobCredential | undefined): () => void {
		if (!UUID_PATTERN.test(jobId) || !credential || !LEASE_TOKEN.test(credential.leaseToken))
			throw new NativeHostCredentialError("NATIVE_HOST_CREDENTIAL", "Native host calls need the job's lease token");
		if (!isNativeHostPublishableKey(credential.publishableKey))
			throw new NativeHostCredentialError(
				"NATIVE_HOST_CREDENTIAL",
				"Native host calls need the project's publishable key",
			);
		if (credential.identityCredential !== undefined && !LEASE_TOKEN.test(credential.identityCredential))
			throw new NativeHostCredentialError("NATIVE_HOST_CREDENTIAL", "Native host identity credential is invalid");
		if (this.#job)
			throw new NativeHostCredentialError("NATIVE_HOST_BUSY", "Native host calls already serve another job");
		if (credential.identityCredential !== undefined)
			this.#identity = { ...this.#identity, credential: credential.identityCredential };
		const held = { jobId, leaseToken: credential.leaseToken, publishableKey: credential.publishableKey };
		this.#job = held;
		return () => {
			if (this.#job === held) this.#job = undefined;
		};
	}

	holderHeader(): string {
		const job = this.#job;
		return job ? `job.${job.jobId}.${job.leaseToken}` : `identity.${this.#identity.credential}`;
	}

	async #dispatch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.origin !== this.#origin) return this.#fetch(input, init);
		if (url.pathname.startsWith("/storage/v1/")) return this.#storage(url, input, init);
		const name = RPC_PATH.exec(url.pathname)?.[1];
		const identityCall = name !== undefined && NATIVE_HOST_IDENTITY_CALLS.has(name);
		const budget = name === undefined || identityCall ? undefined : NATIVE_HOST_CALLS.get(name);
		if (name === undefined || (!identityCall && budget === undefined)) throw new NativeHostCallUnknown();
		if (
			input instanceof Request ||
			init?.method !== "POST" ||
			typeof init.body !== "string" ||
			url.search ||
			!isJsonObject(init.body)
		)
			throw new Error("Native host call is malformed");
		const headers = new Headers(init.headers);
		headers.delete("apikey");
		headers.delete("authorization");
		headers.set("content-type", "application/json");
		if (identityCall) {
			const identity = this.#identity;
			for (const [header, value] of Object.entries(supabaseServiceHeaders(identity.publishableKey)))
				headers.set(header, value);
			// WHY: Splice validated JSON object verbatim so large integers are not rounded by JSON.parse/stringify.
			const body = `{"p_compute_identity_id":${JSON.stringify(identity.computeIdentityId)},"p_credential":${JSON.stringify(identity.credential)},"p_name":${JSON.stringify(name)},"p_args":${init.body}}`;
			return this.#fetch(`${this.#origin}/rest/v1/rpc/qorpera_native_identity_call`, {
				...init,
				redirect: "error",
				headers,
				body,
			});
		}
		const job = this.#job;
		if (!job) throw new Error("Native host call outside a job");
		for (const [header, value] of Object.entries(supabaseServiceHeaders(job.publishableKey)))
			headers.set(header, value);
		const entry = budget === "long" ? "qorpera_native_host_call_long" : "qorpera_native_host_call";
		// WHY: Splice validated JSON object verbatim so large integers are not rounded by JSON.parse/stringify.
		const body = `{"p_job_id":${JSON.stringify(job.jobId)},"p_job_lease_token":${JSON.stringify(job.leaseToken)},"p_name":${JSON.stringify(name)},"p_args":${init.body}}`;
		return this.#fetch(`${this.#origin}/rest/v1/rpc/${entry}`, { ...init, redirect: "error", headers, body });
	}

	#storage(url: URL, input: string | URL | Request, init?: RequestInit): Promise<Response> {
		const method = init?.method ?? "GET";
		const capsule = CAPSULE_OBJECT_PATH.exec(url.pathname)?.[1];
		if (
			input instanceof Request ||
			capsule === undefined ||
			!UUID_PATTERN.test(capsule) ||
			url.search ||
			(method !== "GET" && method !== "POST")
		)
			throw new Error("Not a native host Storage call");
		const publishableKey = this.#job?.publishableKey ?? this.#identity.publishableKey;
		const headers = new Headers(init?.headers);
		headers.set("apikey", publishableKey);
		headers.set("authorization", `Bearer ${publishableKey}`);
		headers.set(NATIVE_HOLDER_HEADER, this.holderHeader());
		return this.#fetch(url.href, { ...init, redirect: "error", headers });
	}
}

export function nativeHostRealtimeTransport(dispatch: NativeHostDispatch): WebSocketLikeConstructor {
	class NativeHostRealtimeSocket extends WebSocket {
		constructor(address: string | URL, protocols?: string | string[]) {
			super(address, { protocols, headers: { [NATIVE_HOLDER_HEADER]: dispatch.holderHeader() } });
		}
	}
	// WHY: Node's WebSocket matches realtime-js at runtime; only undici's TypeScript overload signatures differ.
	return NativeHostRealtimeSocket as unknown as WebSocketLikeConstructor;
}

function isJsonObject(body: string): boolean {
	try {
		const value: unknown = JSON.parse(body);
		return typeof value === "object" && value !== null && !Array.isArray(value);
	} catch {
		return false;
	}
}

function checkedIdentity(identity: NativeHostIdentityCredential): NativeHostIdentityCredential {
	if (
		!UUID_PATTERN.test(identity.computeIdentityId) ||
		!LEASE_TOKEN.test(identity.credential) ||
		!isNativeHostPublishableKey(identity.publishableKey)
	)
		throw new NativeHostCredentialError("NATIVE_HOST_CREDENTIAL", "Native host identity credential is invalid");
	return { ...identity };
}
