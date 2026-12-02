import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { UUID_PATTERN as UUID } from "@qorpera/contracts";
import { parseCompanyComputerScreenshotAsset } from "./cloud-company-computer-screenshots.ts";
import { CloudCompanyPathRpcMissing, CloudCompanyPathRpcRefusal } from "./cloud-company-path-refusal.ts";
import type { CloudNativeFenceRequest } from "./cloud-native-result-fence.ts";
import {
	CLOUD_TOOL_REQUEST_MAX_MS,
	type CloudNativeToolBinding,
	type CloudNativeToolIdentity,
	cloudToolRequest,
	parseCloudNativeToolBinding,
} from "./cloud-native-tool-authority.ts";
import type { CloudNativeFencedResult } from "./cloud-native-tool-boundary.ts";

const SHA = /^[0-9a-f]{64}$/;

export type CloudCompanyPathRpc =
	// Workers and durable todos (runtime Step 5).
	| "qorpera_describe_agent_open_work"
	| "qorpera_record_runtime_observation_batch"
	| "qorpera_record_provider_usage_signal"
	// A light ask's run stores its answer (20260930761000).
	| "qorpera_native_light_ask_answer"
	| "qorpera_begin_native_company_execution_v2"
	// The admission split (M1b-4b-3): admit before any provider work, bind the composed context once.
	| "qorpera_begin_native_company_execution_v3"
	| "qorpera_bind_native_company_context"
	// The agent's home: whether this run has one, and which machine it is (20260930752000).
	| "qorpera_company_home_available"
	| "qorpera_close_home_session"
	// A Claude Code worker's run: its member's name and what it changed (20260930772000).
	| "qorpera_claude_worker_run_facts"
	| "qorpera_claude_worker_fall_back"
	| "qorpera_record_claude_run_usage"
	| "qorpera_record_gemini_run_usage"
	| "qorpera_record_gemini_voice_usage"
	| "qorpera_record_gemini_image_usage"
	| "qorpera_record_gemini_cap_reached"
	| "qorpera_record_gemini_key_error"
	| "qorpera_describe_company_run_context"
	| "qorpera_list_native_connector_tools"
	| "qorpera_assert_native_connector_operation"
	| "qorpera_read_company_run_context"
	// A card a room wake's answer answers, when the run's history no longer holds it (20260930525000).
	| "qorpera_read_company_run_card"
	| "qorpera_record_native_context_view"
	| "qorpera_fence_native_context"
	| "qorpera_assert_company_path_reads"
	// The run's check around a tool call: its authority and read set in one call (20260930618000).
	| "qorpera_check_native_run"
	| "qorpera_native_presence_register"
	| "qorpera_company_presence_scope"
	| "qorpera_native_presence_subject"
	| "qorpera_native_presence_forget"
	// Wake bus (runtime Step 3): authorized envelope, coworker delivery and policy guards.
	| "qorpera_read_native_wake"
	| "qorpera_send_coworker_message"
	| "qorpera_runtime_wake_policy"
	| "qorpera_assert_wake_work_allowed"
	| "qorpera_assert_wake_completion"
	// Auto-review (v130): rules, verdicts and approval cards for acting calls.
	| "qorpera_begin_action_review"
	| "qorpera_record_action_review"
	| "qorpera_await_action_review"
	| "qorpera_add_agent_review_rule"
	// Good will (20260930566000): a month's payments, and sorting them.
	| "qorpera_good_will_agent_list"
	| "qorpera_good_will_agent_mark"
	| "qorpera_cofounder_crew"
	| "qorpera_offer_agents_to_member"
	// The Co-Founder's senses: plain facts about the whole company for its company runs (20260930765000).
	| "qorpera_describe_company_senses"
	// Whether the run has a receipt under a key: end_role tells a repeat from a new call on an ended role (20260930766000).
	| "qorpera_folder_run_receipt_exists"
	// Machines agents start (2026-09-28).
	| "qorpera_native_machine_start"
	| "qorpera_native_machine_manage"
	| "qorpera_company_machines_available"
	// The folder core for folder-v2 companies (core C3): reads, listings, change sets and releases.
	| "qorpera_folder_read"
	| "qorpera_folder_list"
	| "qorpera_folder_commit"
	| "qorpera_folder_follow_up_run_commit"
	| "qorpera_folder_memory_commit"
	| "qorpera_memory_run_log_place"
	| "qorpera_memory_run_resume"
	| "qorpera_memory_run_resume_receipts"
	| "qorpera_memory_run_resume_record"
	| "qorpera_memory_step_narrow"
	| "qorpera_memory_step_hashes"
	| "qorpera_folder_record_release"
	| "qorpera_folder_run_view_open"
	// A run's data pass for the company data gateway (company databases, slice 5, 20260930750000), and one that carries
	// a member's yes to a step that destroys data (slice 7, 20260930764000).
	| "qorpera_run_data_pass"
	| "qorpera_run_data_pass_approved"
	| "qorpera_run_company_numbers"
	// Staging a folder-v2 file's bytes (core C1d).
	| "qorpera_folder_open_upload"
	| "qorpera_folder_seal_upload"
	| "qorpera_folder_renew_upload"
	// A folder-v2 run's own todos from the todo index (thin writers W1).
	| "qorpera_folder_agent_todos"
	// An approved call's review of the change set it commits (C2 R1).
	| "qorpera_folder_record_review"
	// A folder-v2 run's own routines from the routine index, and the login a routine save pins (thin writers W4c).
	| "qorpera_folder_agent_routines"
	| "qorpera_prepare_routine_login"
	// A folder-v2 run's workers: their files under the worker tool's request, a todo's workers, and a cancel (F2-5b).
	| "qorpera_folder_worker_commit"
	| "qorpera_folder_agent_workers"
	| "qorpera_folder_cancel_agent_worker"
	// Changes a view saved that wait for review (P40): a run's list, its apply and its close.
	| "qorpera_folder_agent_proposals"
	| "qorpera_folder_apply_proposal"
	| "qorpera_folder_close_proposal"
	// A coding session's archive (C3b).
	| "qorpera_folder_archive_coding_worker"
	// The company's code kept in Qorpera (20260930720000): an agent's undo of a change, how that request stands, and
	// what a customer will notice of a change, with a picture of it.
	| "qorpera_folder_request_code_undo"
	| "qorpera_folder_request_code_undo_v2"
	| "qorpera_folder_code_request"
	| "qorpera_folder_code_request_v2"
	| "qorpera_folder_code_status"
	| "qorpera_folder_code_claim_overlaps"
	| "qorpera_folder_code_history"
	| "qorpera_folder_code_query"
	| "qorpera_folder_code_lifecycle"
	| "qorpera_folder_code_github_sync"
	| "qorpera_folder_describe_code_change"
	// Existing code brought in as a repository kept in Qorpera (20260930736000): an agent's ask, and how it stands.
	| "qorpera_folder_request_code_import"
	| "qorpera_folder_code_import"
	// An agent's page and table changes in its conversation, with Undo (I10).
	| "qorpera_folder_note_interface_changes"
	| "qorpera_folder_emit_data_change_wakes"
	// Event wakes (W2): the company's hooks and one event's body.
	| "qorpera_list_agent_event_hooks"
	| "qorpera_read_agent_event"
	// A folder-v2 agent opens, pauses, resumes or removes one of the company's hooks or mailboxes (E3a).
	| "qorpera_folder_manage_hook"
	// Company mail (M2b): an agent's email from a mailbox, queued for the platform's sender; finding received mail.
	| "qorpera_send_agent_mail"
	| "qorpera_find_agent_mail"
	| "qorpera_manage_agent_mail"
	// Company accounts (A1-4): the company's accounts and mailboxes, and the id of the agent's todo by key.
	| "qorpera_find_company_accounts"
	// Summary trees (M1b-3): zoom, and the platform read of the tree blocks a zoom result or a view showed. The primary
	// view, its record and the branches (M1b-4a, M4).
	| "qorpera_memory_zoom"
	| "qorpera_memory_release"
	| "qorpera_memory_view"
	| "qorpera_memory_view_record"
	| "qorpera_memory_branches"
	// The conversation tree writer (M1b-4b-2, M1b-4b-3): the raw events and a batch's compaction record.
	| "qorpera_memory_events_run"
	| "qorpera_memory_compaction_record"
	// Company sites (20260930550000): a static website from the company folder at a private, password-protected link.
	| "qorpera_site_publish_check"
	| "qorpera_site_publish_begin"
	| "qorpera_site_publish_put"
	| "qorpera_site_publish_finish"
	| "qorpera_site_unpublish"
	// Private app links (v195, 20260930562000): the check before the review, and the share with its one-time claim.
	| "qorpera_site_share_check"
	| "qorpera_site_share_app"
	| "qorpera_site_agent_list_versions"
	| "qorpera_site_agent_activate_version"
	| "qorpera_native_surface_describe_senses"
	| "qorpera_native_surface_propose"
	| "qorpera_native_surface_start_session"
	| "qorpera_native_surface_steer_session"
	| "qorpera_native_surface_manage_automation"
	| "qorpera_native_surface_record_change"
	| "qorpera_native_surface_upsert_artifact"
	| "qorpera_native_surface_report_progress"
	| "qorpera_native_surface_read_session_turn"
	| "qorpera_native_surface_read_session_change"
	| "qorpera_native_surface_read_preview_change"
	| "qorpera_native_surface_session_images"
	| "qorpera_native_list_company_interfaces"
	| "qorpera_native_surface_complete_turn"
	| "qorpera_native_surface_renew_lease"
	| "qorpera_check_phone_call_terms"
	| "qorpera_record_phone_call_terms_acceptance"
	| "qorpera_place_phone_call"
	| "qorpera_get_phone_call";

/** Service-only transport. Never exposed as an arbitrary RPC tool. */
export interface CloudCompanyPathControl {
	/**
	 * `timeoutMs` is the caller's own budget for this call. Given, the transport waits that long instead of its
	 * own short stop; an outer budget above a shorter inner stop never applies (16 Oct 2026).
	 */
	call(
		method: CloudCompanyPathRpc,
		argumentsValue: Record<string, unknown>,
		signal: AbortSignal,
		timeoutMs?: number,
	): Promise<unknown>;
}

/** Only a positively identified SQL head conflict permits a rebuilt candidate. */
export class CloudCompanyHeadConflict extends Error {
	constructor() {
		super("Company File head changed");
	}
}

/** A verified file that is not UTF-8 text (or, for a trusted whole-file read,
 * larger than a text write). The bytes are intact; they are just not text here. */
export class CloudCompanyPathNotText extends Error {
	/** The whole file's size, from the entry a trusted whole-file read found; null for a range. */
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

/** The hash of the image an answer showed, as its text names it: company_read's `kind: "image"`, machine_screen's
 * `kind: "screen"` (20260930708000), make_picture's `kind: "picture"` (20260930746000); or undefined. */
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

/**
 * The run's context fence: before every model request it has SQL check the run's
 * read set and record the view the model gets. It reads and writes no file: the
 * folder core owns every read and write (CloudFolderNotebooks, the folder tools).
 */
export class CloudCompanyPathGateway {
	readonly #binding: CloudNativeToolBinding;
	readonly #identity: CloudNativeToolIdentity;
	readonly #control: CloudCompanyPathControl;
	/** The database has no one-call fence yet (a runtime ahead of 20260929400000). */
	#fenceUnavailable = false;
	/** The one-call run check: the database lacks it (a runtime ahead of 20260930618000), or it has answered this run. */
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

	/** Required before every model request, including prewarm and compaction. SQL checks
	 * the run's whole read set. The gateway itself names no path any more: a folder-v2
	 * run's reads come from the folder tools, so it sends none. `timeoutMs` is the caller's budget for the call. */
	async assertReadableContext(signal: AbortSignal, timeoutMs?: number): Promise<void> {
		const checked = await this.#call(
			"qorpera_assert_company_path_reads",
			{ ...this.#bound(), p_paths: [] },
			signal,
			timeoutMs,
		);
		if (checked !== null) throw new Error("Invalid Company File context authorization");
	}

	/**
	 * The run's two checks in one database call (qorpera_check_native_run, 20260930618000): its read set, then its
	 * authority, each made as the separate calls make it. Returns the authority as that call read it, or undefined when the
	 * database does not have the call yet; the caller then makes the separate calls. On the native host's entry point a
	 * call the database does not list is refused like any other, so a refusal before the call ever answered this run
	 * also says undefined: the separate calls then make the same checks, and a refusal of the run comes from them.
	 */
	async checkRun(signal: AbortSignal, timeoutMs?: number): Promise<unknown> {
		if (this.#checkUnavailable) return undefined;
		try {
			const authority = await this.#call("qorpera_check_native_run", this.#bound(), signal, timeoutMs);
			this.#checkAnswered = true;
			return authority;
		} catch (error) {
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

	/** Called by the native fence with host-fenced outputs only, before release. */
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

	/**
	 * The one database call before a model request (qorpera_fence_native_context,
	 * 20260929400000). In one transaction it makes every check the host made in four
	 * rounds: run authority and the run's read set, again, then records this view
	 * (which checks both itself), then both once more. Returns the run's authority as
	 * the last check read it, or undefined when the database does not have the call
	 * yet; the caller then makes the separate calls, all of them. It sends no path, so
	 * the call can report none kept.
	 */
	async fenceContextView(
		frame: CloudNativeFenceRequest,
		outputs: readonly CloudNativeFencedResult[],
		signal: AbortSignal,
	): Promise<unknown> {
		if (this.#fenceUnavailable) return undefined;
		const view = this.#contextView(frame, outputs);
		let value: unknown;
		try {
			// The run's retry decides how long each attempt waits (CloudNativeToolRun.assertActiveWith).
			value = await this.#call(
				"qorpera_fence_native_context",
				{ ...this.#bound(), p_paths: [], p_view: view },
				signal,
				CLOUD_TOOL_REQUEST_MAX_MS,
			);
		} catch (error) {
			// Nothing ran: PostgREST found no such function.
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
				// A folder image company_read showed is bound to its read: the released text names the image's hash. A screen
				// machine_screen showed (20260930708000), and a picture make_picture made (20260930746000), are bound to this
				// run's own answer, which names its hash the same way.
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
