import { withAbortScopes } from "./abort-scope.ts";
import {
	companyStateFailure,
	folderStateFailure,
	ObjectDependency,
	ObjectDependencyError,
	postgrestErrorCode,
	readBoundedObjectResponse,
} from "./dependency.ts";
import { supabaseRequestHeaders } from "./supabase-headers.ts";
import { assertValidCaCertificate, createHttpsCaFetch, type HttpsCaTransport } from "./supabase-transport.ts";

const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

export type MemberCompanyRpc =
	| "qorpera_company_presence_scope"
	| "qorpera_room_image_begin"
	| "qorpera_room_image_download"
	| "qorpera_surface_image_begin"
	| "qorpera_surface_image_download"
	| "qorpera_member_folder_writer"
	| "qorpera_member_folder_read";

export type MemberCompanyPublisherRpc =
	| "qorpera_native_presence_subject"
	| "qorpera_room_image_commit"
	| "qorpera_surface_image_commit"
	| "qorpera_claim_connection_file"
	| "qorpera_finish_connection_file"
	| "qorpera_claim_coding_results_file"
	| "qorpera_finish_coding_results_file"
	| "qorpera_claim_bank_summary_file"
	| "qorpera_finish_bank_summary_file"
	| "qorpera_claim_digital_post_letter_file"
	| "qorpera_read_digital_post_chunk"
	| "qorpera_finish_digital_post_letter_file"
	| "qorpera_folder_authorize_object_download"
	| "qorpera_folder_open_upload"
	| "qorpera_folder_authorize_object_upload"
	| "qorpera_folder_confirm_object"
	| "qorpera_folder_seal_upload"
	| "qorpera_folder_renew_upload"
	| "qorpera_folder_commit"
	| "qorpera_folder_follow_up_commit"
	| "qorpera_folder_company_creation_claim"
	| "qorpera_folder_company_create"
	| "qorpera_folder_company_creation_release"
	| "qorpera_folder_company_creation_fail"
	| "qorpera_folder_follow_up_now"
	| "qorpera_memory_message_erase_due"
	| "qorpera_memory_message_erase_take"
	| "qorpera_memory_message_erase_open"
	| "qorpera_memory_message_erase_plan"
	| "qorpera_memory_message_erase_rewrite"
	| "qorpera_memory_message_erase_ask"
	| "qorpera_memory_message_erase_scrub"
	| "qorpera_memory_message_erase_request"
	| "qorpera_memory_message_erase_status"
	| "qorpera_folder_read"
	| "qorpera_surface_claim_pending_jobs_for_lane"
	| "qorpera_surface_complete_merge"
	| "qorpera_surface_complete_publish"
	| "qorpera_surface_renew_lease"
	| "qorpera_surface_save_folder_snapshot"
	| "qorpera_surface_load_folder_snapshot";

const NOT_FOUND_RPCS: ReadonlySet<string> = new Set([
	"qorpera_memory_message_erase_request",
	"qorpera_memory_message_erase_status",
]);

export interface MemberCompanyAuthority {
	member(
		method: MemberCompanyRpc,
		token: string,
		args: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<unknown>;
	publisher(method: MemberCompanyPublisherRpc, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

export class SupabaseMemberCompanyAuthority implements MemberCompanyAuthority {
	readonly #url: string;
	readonly #publishable: string;
	readonly #secret: string;
	readonly #fetch: typeof fetch;
	readonly #closeTransport: (() => void) | undefined;
	readonly #dependency: ObjectDependency;

	constructor(options: {
		projectUrl: string;
		publishableKey: string;
		secretKey: string;
		fetch?: typeof fetch;
		ca?: string;
		requestTimeoutMs?: number;
	}) {
		const url = new URL(options.projectUrl);
		if (
			url.protocol !== "https:" ||
			![url.origin, `${url.origin}/`].includes(options.projectUrl) ||
			[options.publishableKey, options.secretKey].some((key) => !key || key.length > 8192 || /[\0\r\n]/.test(key))
		)
			throw new Error("Invalid Company File authority configuration");
		this.#url = url.origin;
		this.#publishable = options.publishableKey;
		this.#secret = options.secretKey;
		let caTransport: HttpsCaTransport | undefined;
		if (options.ca !== undefined) {
			assertValidCaCertificate(options.ca);
			if (!options.fetch) caTransport = createHttpsCaFetch(options.ca);
		}
		this.#closeTransport = caTransport?.close;
		this.#fetch = options.fetch ?? caTransport?.fetch ?? fetch;
		this.#dependency = new ObjectDependency(options.requestTimeoutMs);
	}

	close(): void {
		this.#closeTransport?.();
	}

	member(
		method: MemberCompanyRpc,
		token: string,
		args: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<unknown> {
		if (!/^[A-Za-z0-9._~-]{1,8192}$/.test(token)) throw new ObjectDependencyError(401);
		return this.#rpc(method, args, this.#publishable, token, signal);
	}

	publisher(method: MemberCompanyPublisherRpc, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
		return this.#rpc(method, args, this.#secret, undefined, signal);
	}

	async #rpc(
		method: MemberCompanyRpc | MemberCompanyPublisherRpc,
		args: Record<string, unknown>,
		apiKey: string,
		token: string | undefined,
		signal: AbortSignal,
	): Promise<unknown> {
		signal.throwIfAborted();
		return this.#dependency.run(
			(deadline) =>
				withAbortScopes([signal, deadline], async (combined) => {
					const response = await this.#fetch(`${this.#url}/rest/v1/rpc/${method}`, {
						method: "POST",
						redirect: "error",
						headers: {
							...supabaseRequestHeaders(apiKey, token),
							"content-type": "application/json",
						},
						body: JSON.stringify(args),
						signal: combined,
					});
					if (!response.ok) {
						if (response.status === 500) {
							const code = await postgrestErrorCode(response, combined);
							if (code === "P0002" && NOT_FOUND_RPCS.has(method)) throw new ObjectDependencyError(404);
							throw code === "54000" ? new ObjectDependencyError(413) : companyStateFailure(code);
						}
						if (response.status === 400) {
							throw folderStateFailure(await postgrestErrorCode(response, combined), 400);
						}
						void response.body?.cancel().catch(() => undefined);
						throw new ObjectDependencyError(response.status);
					}
					if (response.status === 204) {
						void response.body?.cancel().catch(() => undefined);
						return null;
					}
					const bytes = await readBoundedObjectResponse(response, 8 * 1024 * 1024, combined);
					combined.throwIfAborted();
					return bytes.length ? (JSON.parse(UTF8_FATAL.decode(bytes)) as unknown) : null;
				}),
			signal,
		);
	}
}
