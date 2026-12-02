import { supabaseServiceHeaders } from "@qorpera/cloud-client/cloud-request";
import { UUID_PATTERN } from "@qorpera/contracts";
import type { WebSocketLikeConstructor } from "@supabase/realtime-js";

/** G2-2 to G2-5: the native host reaches the database, Storage and Realtime without the service key, and holds none
 * (G2-5). A call it makes inside a job goes through the entry points of migration 20260928409985 with the publishable
 * key and that job's lease token, so it acts for that job's run only; a call it makes between jobs goes through
 * qorpera_native_identity_call (migration 20260930005000) with the holder's identity credential. Any other database
 * call is refused here. A credential capsule's Storage request carries the publishable key and the holder's credential
 * in the x-qorpera-identity header, which the capsule bucket's policies read (migration 20260930103000); so does the
 * presence client's WebSocket (nativeHostRealtimeTransport). Any other Storage request is refused. */

/** The native host's calls inside a job, and the entry point (statement budget) of each: qorpera_native_host_calls as
 * migrations 20260928409985, 20260928429982 (find_mail), 20260928429984 (save_attachment, which legacy sweep D4,
 * 20260930333000, took out again), 20260929999965 (company_account), 20260929999970 (the run's folder view),
 * 20260930093000 (proposals, P40b), 20260930106000 (manage_hook), 20260930202000 (zoom, M1b-3), 20260930203000 (the
 * release of tree blocks, M1b-3), 20260930204000 (the primary view and its record, M1b-4a), 20260930220000 (branches,
 * M4), 20260930231000 (run logs, W1b), 20260930300000 (tree writer, M1b-4b-2), 20260930300100 (the admission split,
 * M1b-4b-3), 20260930340000 (resumed attempts, W5b-2), 20260930341000 (worker memory, W4b), 20260930539000 (a
 * resumed attempt's receipts in Agent notebooks), 20260930550000 (company sites), 20260930566000 (good will),
 * 20260930618000 (the run's check around a tool call), 20260930702000 (the Co-Founder's offers of agents),
 * 20260930720000 (an agent's undo and description of a change in the company's code), 20260930736000 (an agent's
 * import of existing code into it), 20260930750000 (a run's data pass for the company data gateway), 20260930752000
 * (the agent's home: the run's offer and its session's close), 20260930761000 (a light ask's answer) and
 * 20260930772000 (a Claude Code worker's facts of its own run) list them,
 * without the two
 * identity calls, which the host makes between jobs (G2-3), and without the agents' old todo, worker, routine and
 * sidebar writers, which legacy sweep D6 (20260930335000) took out. The long budget is the lease validator's and, since 20260930109500, the model request's
 * fence's. */
export const NATIVE_HOST_CALLS: ReadonlyMap<string, "standard" | "long"> = new Map<string, "standard" | "long">([
	["qorpera_add_agent_review_rule", "standard"],
	["qorpera_append_native_interaction_request", "standard"],
	["qorpera_apply_company_path_approval", "standard"],
	["qorpera_apply_company_path_approval_v3", "standard"],
	["qorpera_assert_company_path_reads", "standard"],
	["qorpera_assert_native_connector_operation", "standard"],
	["qorpera_assert_native_office_captures", "standard"],
	["qorpera_authorize_coding_turn", "standard"],
	["qorpera_await_action_review", "standard"],
	["qorpera_begin_action_review", "standard"],
	["qorpera_begin_native_coding_execution", "standard"],
	["qorpera_begin_native_company_execution_v2", "standard"],
	["qorpera_begin_native_company_execution_v3", "standard"],
	["qorpera_begin_native_tool_operation", "standard"],
	["qorpera_bind_native_company_context", "standard"],
	["qorpera_check_company_path_mutation", "standard"],
	["qorpera_check_native_run", "standard"],
	["qorpera_check_phone_call_terms", "standard"],
	["qorpera_claude_worker_fall_back", "standard"],
	["qorpera_claude_worker_run_facts", "standard"],
	["qorpera_close_home_session", "standard"],
	["qorpera_cofounder_crew", "standard"],
	["qorpera_commit_company_path_mutation", "standard"],
	["qorpera_company_home_available", "standard"],
	["qorpera_company_machines_available", "standard"],
	["qorpera_company_presence_scope", "standard"],
	["qorpera_complete_native_tool_operation", "standard"],
	["qorpera_confirm_company_path_read", "standard"],
	["qorpera_describe_agent_open_work", "standard"],
	["qorpera_describe_company_run_context", "standard"],
	["qorpera_describe_company_senses", "standard"],
	["qorpera_describe_native_tool_authority", "standard"],
	["qorpera_fence_native_context", "long"],
	["qorpera_find_agent_mail", "standard"],
	["qorpera_find_company_accounts", "standard"],
	["qorpera_folder_agent_proposals", "standard"],
	["qorpera_folder_agent_routines", "standard"],
	["qorpera_folder_agent_todos", "standard"],
	["qorpera_folder_agent_workers", "standard"],
	["qorpera_folder_apply_proposal", "standard"],
	["qorpera_folder_archive_coding_worker", "standard"],
	["qorpera_folder_cancel_agent_worker", "standard"],
	["qorpera_folder_close_proposal", "standard"],
	["qorpera_folder_code_claim_overlaps", "standard"],
	["qorpera_folder_code_github_sync", "standard"],
	["qorpera_folder_code_history", "standard"],
	["qorpera_folder_code_import", "standard"],
	["qorpera_folder_code_lifecycle", "standard"],
	["qorpera_folder_code_query", "standard"],
	["qorpera_folder_code_request", "standard"],
	["qorpera_folder_code_request_v2", "standard"],
	["qorpera_folder_code_status", "standard"],
	["qorpera_folder_commit", "standard"],
	["qorpera_folder_complete_run_receipt", "standard"],
	["qorpera_folder_describe_code_change", "standard"],
	["qorpera_folder_emit_data_change_wakes", "standard"],
	["qorpera_folder_follow_up_run_commit", "standard"],
	["qorpera_folder_list", "standard"],
	["qorpera_folder_manage_hook", "standard"],
	["qorpera_folder_memory_commit", "standard"],
	["qorpera_folder_note_interface_changes", "standard"],
	["qorpera_folder_open_upload", "standard"],
	["qorpera_folder_read", "standard"],
	["qorpera_folder_record_release", "standard"],
	["qorpera_folder_run_receipt_exists", "standard"],
	["qorpera_folder_run_view_open", "standard"],
	["qorpera_folder_record_review", "standard"],
	["qorpera_folder_renew_upload", "standard"],
	["qorpera_folder_request_code_import", "standard"],
	["qorpera_folder_request_code_undo", "standard"],
	["qorpera_folder_request_code_undo_v2", "standard"],
	["qorpera_folder_seal_upload", "standard"],
	["qorpera_folder_worker_commit", "standard"],
	["qorpera_folder_worker_parent_run", "standard"],
	["qorpera_get_phone_call", "standard"],
	["qorpera_good_will_agent_list", "standard"],
	["qorpera_good_will_agent_mark", "standard"],
	["qorpera_list_agent_event_hooks", "standard"],
	["qorpera_list_company_paths", "standard"],
	["qorpera_list_company_paths_v2", "standard"],
	["qorpera_list_native_connector_tools", "standard"],
	["qorpera_manage_agent_mail", "standard"],
	["qorpera_memory_branches", "standard"],
	["qorpera_memory_compaction_record", "standard"],
	["qorpera_memory_events_run", "standard"],
	["qorpera_memory_release", "standard"],
	["qorpera_memory_run_log_place", "standard"],
	["qorpera_memory_run_resume", "standard"],
	["qorpera_memory_run_resume_receipts", "standard"],
	["qorpera_memory_run_resume_record", "standard"],
	["qorpera_memory_step_hashes", "standard"],
	["qorpera_memory_step_narrow", "standard"],
	["qorpera_memory_view", "standard"],
	["qorpera_memory_view_record", "standard"],
	["qorpera_memory_view_reference_check_run", "standard"],
	["qorpera_memory_zoom", "standard"],
	["qorpera_native_company_file_write", "standard"],
	["qorpera_native_company_file_write_source", "standard"],
	["qorpera_native_light_ask_answer", "standard"],
	["qorpera_native_list_company_interfaces", "standard"],
	["qorpera_native_machine_manage", "standard"],
	["qorpera_native_machine_start", "standard"],
	["qorpera_native_office_capture", "standard"],
	["qorpera_native_office_descriptor", "standard"],
	["qorpera_native_surface_complete_turn", "standard"],
	["qorpera_native_surface_describe_senses", "standard"],
	["qorpera_native_surface_manage_automation", "standard"],
	["qorpera_native_surface_propose", "standard"],
	["qorpera_native_surface_read_preview_change", "standard"],
	["qorpera_native_surface_read_session_change", "standard"],
	["qorpera_native_surface_read_session_turn", "standard"],
	["qorpera_native_surface_record_change", "standard"],
	["qorpera_native_surface_report_progress", "standard"],
	["qorpera_native_surface_renew_lease", "standard"],
	["qorpera_native_surface_session_images", "standard"],
	["qorpera_native_surface_start_session", "standard"],
	["qorpera_native_surface_steer_session", "standard"],
	["qorpera_native_surface_upsert_artifact", "standard"],
	["qorpera_native_office_operation", "standard"],
	["qorpera_native_office_screen", "standard"],
	["qorpera_native_office_start", "standard"],
	["qorpera_native_office_start_descriptor", "standard"],
	["qorpera_native_presence_forget", "standard"],
	["qorpera_native_presence_register", "standard"],
	["qorpera_native_presence_subject", "standard"],
	["qorpera_offer_agents_to_member", "standard"],
	["qorpera_place_phone_call", "standard"],
	["qorpera_prepare_company_path_approval", "standard"],
	["qorpera_prepare_company_path_mutation", "standard"],
	["qorpera_prepare_routine_login", "standard"],
	["qorpera_read_agent_event", "standard"],
	["qorpera_read_coding_turn_context", "standard"],
	["qorpera_read_company_path", "standard"],
	["qorpera_read_company_path_v2", "standard"],
	["qorpera_read_company_run_card", "standard"],
	["qorpera_read_company_run_context", "standard"],
	["qorpera_read_native_office_capture", "standard"],
	["qorpera_read_native_wake", "standard"],
	["qorpera_record_action_review", "standard"],
	["qorpera_record_claude_run_usage", "standard"],
	["qorpera_record_coding_context_view", "standard"],
	["qorpera_record_gemini_cap_reached", "standard"],
	["qorpera_record_gemini_key_error", "standard"],
	["qorpera_record_gemini_run_usage", "standard"],
	["qorpera_record_gemini_voice_usage", "standard"],
	["qorpera_record_gemini_image_usage", "standard"],
	["qorpera_record_native_context_view", "standard"],
	["qorpera_record_phone_call_terms_acceptance", "standard"],
	["qorpera_record_provider_usage_signal", "standard"],
	["qorpera_record_runtime_observation_batch", "standard"],
	["qorpera_run_company_numbers", "standard"],
	["qorpera_run_data_pass", "standard"],
	["qorpera_run_data_pass_approved", "standard"],
	["qorpera_self_approve_organization_proposal", "standard"],
	["qorpera_send_agent_mail", "standard"],
	["qorpera_send_coworker_message", "standard"],
	["qorpera_send_native_agent_message", "standard"],
	["qorpera_site_agent_activate_version", "standard"],
	["qorpera_site_agent_list_versions", "standard"],
	["qorpera_site_publish_begin", "standard"],
	["qorpera_site_publish_check", "standard"],
	["qorpera_site_publish_finish", "standard"],
	["qorpera_site_publish_put", "standard"],
	["qorpera_site_share_app", "standard"],
	["qorpera_site_share_check", "standard"],
	["qorpera_site_unpublish", "standard"],
	["qorpera_submit_coding_turn", "standard"],
	["qorpera_validate_native_provider_execution_lease", "long"],
	["qorpera_verify_company_path_file", "standard"],
	["qorpera_verify_company_path_tree", "standard"],
]);

/** The database calls the host makes between jobs (its identity's recovery state and vault custody, the account
 * metadata loop, a login guest's sign-in and account refresh), as qorpera_native_identity_calls lists them (migration
 * 20260930005000). They go through qorpera_native_identity_call with the holder's identity credential, which the node
 * host bound to the holder's machine; the entry point allows each holder kind only its own. */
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

/** A database call no list of this host's names (neither NATIVE_HOST_CALLS nor NATIVE_HOST_IDENTITY_CALLS): a fault
 * of the host's own lists, never a lost answer, so asking again changes nothing. Its words are the ones it always had;
 * its class lets a client keep it apart from a transport failure. */
export class NativeHostCallUnknown extends Error {
	constructor() {
		super("Not a native host call");
		this.name = "NativeHostCallUnknown";
	}
}

/** Why the host refused an execution's credential: a fixed code for the runner's failure (no token or key, or a
 * previous job still holding the host). */
export class NativeHostCredentialError extends Error {
	readonly code: "NATIVE_HOST_CREDENTIAL" | "NATIVE_HOST_BUSY";

	constructor(code: "NATIVE_HOST_CREDENTIAL" | "NATIVE_HOST_BUSY", message: string) {
		super(message);
		this.name = "NativeHostCredentialError";
		this.code = code;
	}
}

/** What a job brings for its calls: the runner job's lease token and the project's publishable key, and on an
 * execution host's slot the identity credential of this run's machine (a warm host's next run is a new machine). */
export interface NativeHostJobCredential {
	readonly leaseToken: string;
	readonly publishableKey: string;
	readonly identityCredential?: string;
}

/** The holder's identity credential (G2-3): its identity, the credential the node host bound to its machine, and the
 * project's publishable key. */
export interface NativeHostIdentityCredential {
	readonly computeIdentityId: string;
	readonly credential: string;
	readonly publishableKey: string;
}

const RPC_PATH = /^\/rest\/v1\/rpc\/([a-z0-9_]{1,128})$/;
const LEASE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** A credential capsule's object, as SupabaseNativeCredentialCapsuleStore names it: `<capsule id>.capsule`. */
const CAPSULE_OBJECT_PATH = /^\/storage\/v1\/object\/qorpera-native-compute-capsules\/([^/]+)\.capsule$/;
/** The request header the capsule bucket's and the presence topic's policies read the holder's credential from. */
export const NATIVE_HOLDER_HEADER = "x-qorpera-identity";

/** A publishable key: a modern `sb_publishable_` key, or a legacy JWT whose role is anon. Never a secret key. */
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

/** One process-level holder: a native host serves one job at a time, and a warm Codex spare started in one job is
 * used by the next, so the credential is the current job's, never carried in an async context. */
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

	/** Holds the job's credential while the job runs. The returned release drops it, also on a warm host whose next
	 * job brings its own. A job that brings its machine's identity credential (an execution host's slot) replaces the
	 * host's: the previous run's machine is released, so its credential no longer works. */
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

	/** The holder's credential as the x-qorpera-identity header carries it: the current job's lease token while a job
	 * runs, the holder's identity credential otherwise. */
	holderHeader(): string {
		const job = this.#job;
		return job ? `job.${job.jobId}.${job.leaseToken}` : `identity.${this.#identity.credential}`;
	}

	async #dispatch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
		const url = new URL(input instanceof Request ? input.url : input);
		// Another origin: sent as before. On the project's, a credential capsule's Storage request or a database call
		// through an entry point, each with the publishable key; anything else is refused, so nothing rides on the
		// service key.
		if (url.origin !== this.#origin) return this.#fetch(input, init);
		if (url.pathname.startsWith("/storage/v1/")) return this.#storage(url, input, init);
		const name = RPC_PATH.exec(url.pathname)?.[1];
		const identityCall = name !== undefined && NATIVE_HOST_IDENTITY_CALLS.has(name);
		const budget = name === undefined || identityCall ? undefined : NATIVE_HOST_CALLS.get(name);
		// Any other database call is a listed call through an entry point, or refused: never the service key.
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
			// The original arguments are spliced in as sent, so no value is re-encoded on the way.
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
		// The original arguments are spliced in as sent, so no value is re-encoded on the way.
		const body = `{"p_job_id":${JSON.stringify(job.jobId)},"p_job_lease_token":${JSON.stringify(job.leaseToken)},"p_name":${JSON.stringify(name)},"p_args":${init.body}}`;
		return this.#fetch(`${this.#origin}/rest/v1/rpc/${entry}`, { ...init, redirect: "error", headers, body });
	}

	/** A credential capsule's download or upload: the publishable key (Storage needs it as the bearer too) and the
	 * holder's credential, which the bucket's policies hold to the holder's own capsules (migration 20260930103000). */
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

/** The presence client's WebSocket (Realtime's transport): Node's own, with the holder's credential on the upgrade
 * request, which Realtime hands to the presence topic's policies (migration 20260930103000). Each connection, a
 * reconnect included, carries the credential current when it opens. */
export function nativeHostRealtimeTransport(dispatch: NativeHostDispatch): WebSocketLikeConstructor {
	class NativeHostRealtimeSocket extends WebSocket {
		constructor(address: string | URL, protocols?: string | string[]) {
			super(address, { protocols, headers: { [NATIVE_HOLDER_HEADER]: dispatch.holderHeader() } });
		}
	}
	// Node's WebSocket is the one realtime-js uses by default; only the declared types differ (undici's event listener
	// overloads, and realtime-js's index signature on the constructor).
	return NativeHostRealtimeSocket as unknown as WebSocketLikeConstructor;
}

/** The arguments are one JSON object, so splicing them in as sent adds no key to the entry point's own. */
function isJsonObject(body: string): boolean {
	try {
		const value: unknown = JSON.parse(body);
		return typeof value === "object" && value !== null && !Array.isArray(value);
	} catch {
		return false;
	}
}

/** The holder's identity credential, checked once: a uuid identity, a 43-character credential and the project's
 * publishable key (never a secret key: isNativeHostPublishableKey takes only a publishable key or an anon JWT). */
function checkedIdentity(identity: NativeHostIdentityCredential): NativeHostIdentityCredential {
	if (
		!UUID_PATTERN.test(identity.computeIdentityId) ||
		!LEASE_TOKEN.test(identity.credential) ||
		!isNativeHostPublishableKey(identity.publishableKey)
	)
		throw new NativeHostCredentialError("NATIVE_HOST_CREDENTIAL", "Native host identity credential is invalid");
	return { ...identity };
}
