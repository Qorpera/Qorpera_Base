import { randomBytes, randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { SURFACE_MAX_CHANGE_PATH_CHARS, SURFACE_MAX_CHANGE_PATHS } from "@qorpera/contracts";
import { describe, expect, it, vi } from "vitest";
import { BrokerCodingEnvironment } from "../../../deploy/coding-worker/coding-environment.ts";
import { CodingExecutorHttpControl } from "../../../deploy/coding-worker/control.ts";
import { BrokerMachineAccountFill } from "../../../deploy/coding-worker/machine-account-fill-broker.ts";
import { MemberMachineScreenControl } from "../../../deploy/coding-worker/member-control.ts";
import { BrokerRepositoryCredentials } from "../../../deploy/coding-worker/repository-credentials.ts";
import { withTimeoutSignal } from "../../../deploy/coding-worker/timeout-signal.ts";
import {
	CODING_STAGED_PATHS_REQUEST_BYTES,
	CodingControlBusy,
	CodingControlInvalid,
	CodingControlRefused,
} from "../../runner-orchestrator/src/coding-executor.ts";

describe("dedicated coding executor control", () => {
	it("uses a closed RPC set and fixed HTTPS origin without retries", async () => {
		const fetcher = vi.fn<typeof fetch>(async () => new Response("null", { status: 200 }));
		const control = new CodingExecutorHttpControl({
			supabaseUrl: "https://project.supabase.co",
			serviceRoleKey: "private",
			fetch: fetcher,
		});
		expect(
			await control.call("qorpera_claim_coding_session", { p_owner: "node" }, new AbortController().signal),
		).toBeNull();
		expect(fetcher).toHaveBeenCalledWith(
			"https://project.supabase.co/rest/v1/rpc/qorpera_claim_coding_session",
			expect.objectContaining({ redirect: "error", method: "POST" }),
		);
		await expect(
			control.call("qorpera_configure_coding_vm_policy", {}, new AbortController().signal),
		).rejects.toThrow("METHOD_INVALID");
		expect(fetcher).toHaveBeenCalledTimes(1);
		await control.call("qorpera_list_coding_machines", {}, new AbortController().signal);
		expect(fetcher).toHaveBeenLastCalledWith(
			"https://project.supabase.co/rest/v1/rpc/qorpera_list_coding_machines",
			expect.objectContaining({ redirect: "error", method: "POST" }),
		);
		await control.call("qorpera_route_coding_command", {}, new AbortController().signal);
		expect(fetcher).toHaveBeenLastCalledWith(
			"https://project.supabase.co/rest/v1/rpc/qorpera_route_coding_command",
			expect.objectContaining({ redirect: "error", method: "POST" }),
		);
		// G2-6b: the guest-facing listener's lease proof.
		await control.call("qorpera_native_binding_proven", {}, new AbortController().signal);
		expect(fetcher).toHaveBeenLastCalledWith(
			"https://project.supabase.co/rest/v1/rpc/qorpera_native_binding_proven",
			expect.objectContaining({ redirect: "error", method: "POST" }),
		);
		// F3 5g-4: a session's folder view.
		for (const method of ["qorpera_folder_view_open", "qorpera_folder_view_close"]) {
			await control.call(method, {}, new AbortController().signal);
			expect(fetcher).toHaveBeenLastCalledWith(
				`https://project.supabase.co/rest/v1/rpc/${method}`,
				expect.objectContaining({ redirect: "error", method: "POST" }),
			);
		}
		// 5h-2: the node's snapshot records.
		await control.call("qorpera_list_coding_snapshots", {}, new AbortController().signal);
		expect(fetcher).toHaveBeenLastCalledWith(
			"https://project.supabase.co/rest/v1/rpc/qorpera_list_coding_snapshots",
			expect.objectContaining({ redirect: "error", method: "POST" }),
		);
		// 5e: which companies with a code host on the node are being deleted.
		await control.call("qorpera_code_hosts_deleting", {}, new AbortController().signal);
		expect(fetcher).toHaveBeenLastCalledWith(
			"https://project.supabase.co/rest/v1/rpc/qorpera_code_hosts_deleting",
			expect.objectContaining({ redirect: "error", method: "POST" }),
		);
		// Nightly care of the repositories kept in Qorpera (own code storage, step 2a): due, step and finish.
		for (const method of ["qorpera_code_care_due", "qorpera_code_care_step", "qorpera_code_care_finish"]) {
			await control.call(method, {}, new AbortController().signal);
			expect(fetcher).toHaveBeenLastCalledWith(
				`https://project.supabase.co/rest/v1/rpc/${method}`,
				expect.objectContaining({ redirect: "error", method: "POST" }),
			);
		}
		// The change record of the repositories kept in Qorpera (own code storage, step 2b): a landing's report, the
		// record's files, the requests (undo, download, restore), a restore's record, the sessions a restore stranded
		// (step 6's follow-ups), and an import's look and record (step 6).
		for (const method of [
			"qorpera_record_code_change",
			"qorpera_code_change_files_due",
			"qorpera_code_change_files",
			"qorpera_code_change_files_written",
			"qorpera_code_requests_claim",
			"qorpera_code_request_step",
			"qorpera_code_request_finish",
			"qorpera_code_restore_record",
			"qorpera_code_restore_strand",
			"qorpera_code_import_looked",
			"qorpera_code_import_record",
		]) {
			await control.call(method, {}, new AbortController().signal);
			expect(fetcher).toHaveBeenLastCalledWith(
				`https://project.supabase.co/rest/v1/rpc/${method}`,
				expect.objectContaining({ redirect: "error", method: "POST" }),
			);
		}
		// Whether a repository kept in Qorpera has its checks run before a landing (own code storage, step 3).
		await control.call("qorpera_code_checks_switch", {}, new AbortController().signal);
		expect(fetcher).toHaveBeenLastCalledWith(
			"https://project.supabase.co/rest/v1/rpc/qorpera_code_checks_switch",
			expect.objectContaining({ redirect: "error", method: "POST" }),
		);
		// A repository's site, read from its storage and uploaded as a version (own code storage, step 4).
		for (const method of [
			"qorpera_code_sites_due",
			"qorpera_code_site_begin",
			"qorpera_code_site_list",
			"qorpera_code_site_missing",
			"qorpera_code_site_put",
			"qorpera_code_site_finish",
			"qorpera_code_site_failed",
		]) {
			await control.call(method, {}, new AbortController().signal);
			expect(fetcher).toHaveBeenLastCalledWith(
				`https://project.supabase.co/rest/v1/rpc/${method}`,
				expect.objectContaining({ redirect: "error", method: "POST" }),
			);
		}
		// The agent's, the member's and the operator's calls of the same step are not the executor's.
		for (const method of [
			"qorpera_folder_request_code_undo",
			"qorpera_request_code_download",
			"qorpera_request_code_restore",
		])
			await expect(control.call(method, {}, new AbortController().signal)).rejects.toThrow("METHOD_INVALID");
		// Putting a version live and going back are a member's, and the member's read is not the executor's either.
		for (const method of ["qorpera_put_code_release_live", "qorpera_code_release_back", "qorpera_list_code_releases"])
			await expect(control.call(method, {}, new AbortController().signal)).rejects.toThrow("METHOD_INVALID");
	});
	it("tells only a complete PostgREST 55P03 refusal apart as busy", async () => {
		const busy = {
			code: "55P03",
			details: null,
			hint: null,
			message: 'could not obtain lock on row in relation "qorpera_profiles"',
		};
		const answer = (status: number, body: string) => async () =>
			new Response(body, { status, headers: { "content-type": "application/json" } });
		const cases: [status: number, body: string, expected: string][] = [
			[500, JSON.stringify(busy), "CODING_CONTROL_BUSY"],
			[500, JSON.stringify({ ...busy, code: "40P01" }), "CODING_CONTROL_UNCONFIRMED"],
			[503, JSON.stringify(busy), "CODING_CONTROL_UNCONFIRMED"],
			[500, JSON.stringify({ ...busy, extra: 1 }), "CODING_CONTROL_UNCONFIRMED"],
			[500, JSON.stringify({ ...busy, details: 1 }), "CODING_CONTROL_UNCONFIRMED"],
			[500, JSON.stringify({ ...busy, message: "x".repeat(5000) }), "CODING_CONTROL_UNCONFIRMED"],
			[500, "55P03", "CODING_CONTROL_UNCONFIRMED"],
		];
		for (const [status, body, expected] of cases) {
			const fetcher = vi.fn<typeof fetch>(answer(status, body));
			const control = new CodingExecutorHttpControl({
				supabaseUrl: "https://project.supabase.co",
				serviceRoleKey: "private",
				fetch: fetcher,
			});
			const call = control.call("qorpera_begin_coding_turn", {}, new AbortController().signal);
			await expect(call).rejects.toThrow(expected);
			if (expected === "CODING_CONTROL_BUSY") await expect(call).rejects.toBeInstanceOf(CodingControlBusy);
			// The control never retries by itself.
			expect(fetcher).toHaveBeenCalledTimes(1);
		}
	});
	it("keeps a folder view's refusal, in the core's words, and no other", async () => {
		const refusal = (code: string, message: string) => JSON.stringify({ code, details: null, hint: null, message });
		const notCurrent = refusal("42501", "Folder view attachment is not current");
		const cases: [method: string, status: number, body: string, reason: string | null | undefined][] = [
			["qorpera_folder_view_open", 403, notCurrent, "Folder view attachment is not current"],
			// PostgREST's answer to 42501 without a role.
			["qorpera_folder_view_open", 401, notCurrent, "Folder view attachment is not current"],
			[
				"qorpera_folder_view_open",
				403,
				refusal("42501", "Company folder is unavailable"),
				"Company folder is unavailable",
			],
			[
				"qorpera_folder_view_open",
				400,
				refusal("22023", "Folder view anchor is invalid"),
				"Folder view anchor is invalid",
			],
			// A coding machine SQL marked to restart for the folder (F3 5g-5).
			[
				"qorpera_folder_view_open",
				403,
				refusal("42501", "Coding machine must restart first"),
				"Coding machine must restart first",
			],
			// A test machine that is stopping, moving or on another boot: its receipts say so (F3 6e-2a).
			[
				"qorpera_folder_view_open",
				403,
				refusal("42501", "Folder view machine is not current"),
				"Folder view machine is not current",
			],
			[
				"qorpera_folder_view_close",
				403,
				refusal("42501", "Folder view is unavailable"),
				"Folder view is unavailable",
			],
			// The open's other 42501 refusals are refusals without a reason (F3 6d).
			["qorpera_folder_view_open", 403, refusal("42501", "permission denied for function"), null],
			// Another method, message, SQLSTATE, status or body shape stays unconfirmed.
			["qorpera_attach_coding_session", 403, notCurrent, undefined],
			["qorpera_folder_view_close", 403, notCurrent, undefined],
			["qorpera_folder_view_open", 403, refusal("P0001", "Folder view attachment is not current"), undefined],
			["qorpera_folder_view_open", 500, notCurrent, undefined],
			["qorpera_folder_view_open", 403, JSON.stringify({ ...JSON.parse(notCurrent), extra: 1 }), undefined],
			["qorpera_folder_view_open", 403, "Folder view attachment is not current", undefined],
		];
		for (const [method, status, body, reason] of cases) {
			const fetcher = vi.fn<typeof fetch>(async () => new Response(body, { status }));
			const control = new CodingExecutorHttpControl({
				supabaseUrl: "https://project.supabase.co",
				serviceRoleKey: "private",
				fetch: fetcher,
			});
			const failure = await control.call(method, {}, new AbortController().signal).then(
				() => undefined,
				(error: unknown) => error,
			);
			if (reason === undefined) expect(failure).toEqual(new Error("CODING_CONTROL_UNCONFIRMED"));
			else {
				expect(failure).toBeInstanceOf(CodingControlRefused);
				expect(failure).toMatchObject({ detail: null, reason });
			}
			expect(fetcher).toHaveBeenCalledTimes(1);
		}
	});
	it("tells a view open's and a take-in's 42501 refusal apart, with its detail, and no other's (F3 6d)", async () => {
		const refusal = {
			code: "42501",
			details: "qorpera.test-machine/new-disk",
			hint: null,
			message: "Test machine disk was used without the folder check",
		};
		const answer = (status: number, body: string) => async () =>
			new Response(body, { status, headers: { "content-type": "application/json" } });
		const body = (change: Record<string, unknown> = {}) => JSON.stringify({ ...refusal, ...change });
		const open = "qorpera_folder_view_open";
		const inherit = "qorpera_folder_test_machine_inherit_reads";
		const unreadable = body({ details: "qorpera.test-machine/unreadable", message: "A read is no longer readable" });
		const refused = "CODING_CONTROL_REFUSED";
		const unconfirmed = "CODING_CONTROL_UNCONFIRMED";
		const cases: [method: string, status: number, body: string, expected: string, detail?: string | null][] = [
			[open, 403, body(), refused, refusal.details],
			[open, 401, body(), refused, refusal.details],
			// No detail, or one that is not a qorpera.* code, is a refusal without one.
			[open, 403, body({ details: null }), refused, null],
			[open, 403, body({ details: "pass abc" }), refused, null],
			[open, 403, body({ code: "22023" }), unconfirmed],
			[open, 400, body(), unconfirmed],
			[open, 500, body(), unconfirmed],
			[open, 403, body({ extra: 1 }), unconfirmed],
			[open, 403, "42501", unconfirmed],
			// Still busy, as every call.
			[open, 500, body({ code: "55P03" }), "CODING_CONTROL_BUSY"],
			// A test machine's take-in of reads, refused as no longer readable (6d-3b), and only its 42501.
			[inherit, 403, unreadable, refused, "qorpera.test-machine/unreadable"],
			[inherit, 403, body({ details: null, message: "Run is unavailable" }), refused, null],
			[inherit, 400, body({ code: "22023" }), unconfirmed],
			[inherit, 500, unreadable, unconfirmed],
			// Every other call's refusal stays unconfirmed.
			["qorpera_folder_view_close", 403, body(), unconfirmed],
			["qorpera_mark_company_machine_running", 403, body(), unconfirmed],
			// A member's read check of a machine's reads (20260930712000): its refusal hides that member's picture.
			[
				"qorpera_folder_member_machine_reads",
				403,
				body({
					details: "qorpera.test-machine/member-unreadable",
					message: "A read is not readable to the member",
				}),
				refused,
				"qorpera.test-machine/member-unreadable",
			],
			[
				"qorpera_folder_member_machine_reads",
				403,
				body({ details: null, message: "Member is unavailable" }),
				refused,
				null,
			],
			// The executor's read of a member's look is a plain call: a refusal fails the look.
			["qorpera_member_machine_screen_authority", 403, body({ details: null }), unconfirmed],
		];
		for (const [method, status, text, expected, detail] of cases) {
			const fetcher = vi.fn<typeof fetch>(answer(status, text));
			const control = new CodingExecutorHttpControl({
				supabaseUrl: "https://project.supabase.co",
				serviceRoleKey: "private",
				fetch: fetcher,
			});
			const call = control.call(method, {}, new AbortController().signal);
			await expect(call).rejects.toThrow(expected);
			if (expected === "CODING_CONTROL_REFUSED") {
				await expect(call).rejects.toBeInstanceOf(CodingControlRefused);
				await expect(call).rejects.toMatchObject({ detail });
			}
			expect(fetcher).toHaveBeenCalledTimes(1);
		}
	});
	it("tells a turn's renewal and describe refused as the lease's end, and a slow database's failures apart (R2)", async () => {
		const body = (code: string, message: string, change: Record<string, unknown> = {}) =>
			JSON.stringify({ code, details: null, hint: null, message, ...change });
		const lapsed = body("42501", "Coding session lease unavailable");
		const cancelled = body("55000", "Coding session was cancelled");
		const seconds = body("22023", "Coding lease invalid");
		const heartbeat = "qorpera_heartbeat_coding_session";
		const describe = "qorpera_describe_coding_turn";
		const refused = "CODING_CONTROL_REFUSED";
		const unconfirmed = "CODING_CONTROL_UNCONFIRMED";
		const cut = () =>
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(lapsed.slice(0, 20)));
					controller.error(new Error("connection reset"));
				},
			});
		const cases: [
			method: string,
			status: number,
			body: string | (() => ReadableStream<Uint8Array>),
			expected: string,
		][] = [
			// The SQLSTATEs the two raise on purpose, each with PostgREST's status for it.
			[heartbeat, 403, lapsed, refused],
			[heartbeat, 401, lapsed, refused],
			[heartbeat, 500, cancelled, refused],
			[heartbeat, 400, seconds, refused],
			[describe, 403, lapsed, refused],
			[describe, 500, cancelled, refused],
			// A slow database: asked again within the lease. A statement the kernel cancelled for its time wrote nothing,
			// like a busy row (10 Nov 2026); the two ask again after either.
			[heartbeat, 500, body("57014", "canceling statement due to statement timeout"), "CODING_CONTROL_BUSY"],
			[describe, 500, body("57014", "canceling statement due to statement timeout"), "CODING_CONTROL_BUSY"],
			[heartbeat, 500, body("55P03", "could not obtain lock on row"), "CODING_CONTROL_BUSY"],
			[heartbeat, 504, body("PGRST003", "Timed out acquiring connection from connection pool."), unconfirmed],
			[heartbeat, 502, "<html><body>Bad gateway</body></html>", unconfirmed],
			[heartbeat, 503, cancelled, unconfirmed],
			[heartbeat, 403, lapsed.slice(0, 30), unconfirmed],
			[heartbeat, 403, cut, unconfirmed],
			// A refusal's SQLSTATE with another's status, or another shape, is no refusal.
			[heartbeat, 403, seconds, unconfirmed],
			[heartbeat, 400, lapsed, unconfirmed],
			[describe, 403, body("P0001", "Coding session lease unavailable"), unconfirmed],
			[describe, 403, body("42501", "Coding session lease unavailable", { extra: 1 }), unconfirmed],
			// Every other call's stays as it was.
			["qorpera_claim_coding_session", 403, lapsed, unconfirmed],
			["qorpera_record_coding_progress", 403, lapsed, unconfirmed],
			["qorpera_complete_coding_turn", 500, cancelled, unconfirmed],
			["qorpera_begin_coding_turn", 400, seconds, unconfirmed],
		];
		for (const [method, status, text, expected] of cases) {
			const fetcher = vi.fn<typeof fetch>(
				async () =>
					new Response(typeof text === "string" ? text : text(), {
						status,
						headers: { "content-type": "application/json" },
					}),
			);
			const control = new CodingExecutorHttpControl({
				supabaseUrl: "https://project.supabase.co",
				serviceRoleKey: "private",
				fetch: fetcher,
			});
			const failure = await control.call(method, {}, new AbortController().signal).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect([method, status, (failure as Error).message]).toEqual([method, status, expected]);
			if (expected === refused) expect(failure).toMatchObject({ detail: null, reason: null });
			else expect(failure).not.toBeInstanceOf(CodingControlRefused);
			expect(fetcher).toHaveBeenCalledTimes(1);
		}
	});
	it("tells a statement the kernel cancelled for its time apart as busy: it wrote nothing either", async () => {
		const cancelled = {
			code: "57014",
			details: null,
			hint: null,
			message: "canceling statement due to statement timeout",
		};
		const cases: [status: number, expected: string][] = [
			[500, "CODING_CONTROL_BUSY"],
			[504, "CODING_CONTROL_BUSY"],
			[400, "CODING_CONTROL_UNCONFIRMED"],
			[503, "CODING_CONTROL_UNCONFIRMED"],
		];
		for (const [status, expected] of cases) {
			const fetcher = vi.fn<typeof fetch>(
				async () =>
					new Response(JSON.stringify(cancelled), { status, headers: { "content-type": "application/json" } }),
			);
			const control = new CodingExecutorHttpControl({
				supabaseUrl: "https://project.supabase.co",
				serviceRoleKey: "private",
				fetch: fetcher,
			});
			const call = control.call("qorpera_complete_coding_turn", {}, new AbortController().signal);
			await expect(call).rejects.toThrow(expected);
			if (expected === "CODING_CONTROL_BUSY") await expect(call).rejects.toBeInstanceOf(CodingControlBusy);
			expect(fetcher).toHaveBeenCalledTimes(1);
		}
	});
	it("keeps why a call stayed unconfirmed as its cause, for the log: the call, the status, the kernel's code and message", async () => {
		const answer = (status: number, body: string) =>
			new CodingExecutorHttpControl({
				supabaseUrl: "https://project.supabase.co",
				serviceRoleKey: "private",
				fetch: vi.fn<typeof fetch>(
					async () => new Response(body, { status, headers: { "content-type": "application/json" } }),
				),
			});
		const paused = { code: "55000", details: "row (1, secret)", hint: null, message: "Company execution is paused" };
		const cases: [status: number, body: string, why: string][] = [
			[500, JSON.stringify(paused), "qorpera_begin_coding_turn: HTTP 500 55000 Company execution is paused"],
			[
				400,
				JSON.stringify({ ...paused, code: "22023", message: "Coding  progress\nis invalid" }),
				"qorpera_begin_coding_turn: HTTP 400 22023 Coding progress is invalid",
			],
			[503, "upstream connect error", "qorpera_begin_coding_turn: HTTP 503"],
			[200, "not json", "qorpera_begin_coding_turn: answer not read"],
			[
				500,
				JSON.stringify({ ...paused, message: "m".repeat(900) }),
				`qorpera_begin_coding_turn: HTTP 500 55000 ${"m".repeat(300)}`.slice(
					0,
					300 + "qorpera_begin_coding_turn: ".length,
				),
			],
		];
		for (const [status, body, why] of cases) {
			const call = answer(status, body).call("qorpera_begin_coding_turn", {}, new AbortController().signal);
			// The message is the fixed code alone; the details, where a row's values would be, are never kept.
			await expect(call).rejects.toMatchObject({ message: "CODING_CONTROL_UNCONFIRMED", cause: { message: why } });
		}
	});
	it("tells a turn's report the kernel refused for what it carries apart, with why as its cause, and no other call's", async () => {
		const refused = {
			code: "23514",
			details: "Failing row contains (secret).",
			hint: null,
			message:
				'new row for relation "qorpera_coding_sessions" violates check constraint "qorpera_coding_sessions_artifacts_check"',
		};
		const cases: [method: string, status: number, code: string, invalid: boolean][] = [
			["qorpera_complete_coding_turn", 400, "23514", true],
			["qorpera_complete_coding_turn", 400, "22023", true],
			["qorpera_complete_coding_turn", 409, "23505", true],
			["qorpera_complete_coding_turn", 500, "23514", false],
			["qorpera_complete_coding_turn", 400, "P0001", false],
			["qorpera_complete_coding_turn", 403, "42501", false],
			["qorpera_begin_coding_turn", 400, "22023", false],
			["qorpera_record_coding_progress", 400, "23514", false],
		];
		for (const [method, status, code, invalid] of cases) {
			const fetcher = vi.fn<typeof fetch>(
				async () =>
					new Response(JSON.stringify({ ...refused, code }), {
						status,
						headers: { "content-type": "application/json" },
					}),
			);
			const control = new CodingExecutorHttpControl({
				supabaseUrl: "https://project.supabase.co",
				serviceRoleKey: "private",
				fetch: fetcher,
			});
			const call = control.call(method, {}, new AbortController().signal);
			const why = { message: `${method}: HTTP ${status} ${code} ${refused.message}` };
			if (invalid) {
				await expect(call).rejects.toBeInstanceOf(CodingControlInvalid);
				await expect(call).rejects.toMatchObject({ message: "CODING_CONTROL_INVALID", cause: why });
			} else {
				await expect(call).rejects.not.toBeInstanceOf(CodingControlInvalid);
				await expect(call).rejects.toMatchObject({ message: "CODING_CONTROL_UNCONFIRMED", cause: why });
			}
			expect(fetcher).toHaveBeenCalledTimes(1);
		}
	});
	it("sends a turn's report with the longest staged file list, and refuses a longer one before it leaves", async () => {
		const fetcher = vi.fn<typeof fetch>(async () => new Response("{}", { status: 200 }));
		const control = new CodingExecutorHttpControl({
			supabaseUrl: "https://project.supabase.co",
			serviceRoleKey: "private",
			fetch: fetcher,
		});
		const workerId = randomUUID();
		const longest = Array.from({ length: SURFACE_MAX_CHANGE_PATHS }, () =>
			"\u0001".repeat(SURFACE_MAX_CHANGE_PATH_CHARS),
		);
		const report = (affectedPaths: readonly string[]) => ({
			p_worker_id: workerId,
			p_lease_token: randomUUID(),
			p_outcome: "succeeded",
			p_summary: "\u0001".repeat(4000),
			p_needs: null,
			p_pull_request: null,
			p_checks: null,
			p_artifacts: [
				{
					kind: "staged",
					branch: `qorpera/coding/${workerId}`,
					baseSha: "a".repeat(40),
					headSha: "b".repeat(40),
					affectedPaths,
					diffStats: { filesChanged: 999999, additions: 99999999, deletions: 99999999 },
				},
			],
			p_harness_session_ref: "r".repeat(512),
			p_files_changed: 999999,
			p_options: null,
		});
		expect(Buffer.byteLength(JSON.stringify(report(longest)))).toBeGreaterThan(CODING_STAGED_PATHS_REQUEST_BYTES);
		expect(await control.call("qorpera_complete_coding_turn", report(longest), new AbortController().signal)).toEqual(
			{},
		);
		expect(fetcher).toHaveBeenCalledTimes(1);

		const longer = control.call(
			"qorpera_complete_coding_turn",
			report([...longest, ...longest]),
			new AbortController().signal,
		);
		await expect(longer).rejects.toBeInstanceOf(CodingControlInvalid);
		await expect(longer).rejects.toThrow("CODING_CONTROL_REQUEST_TOO_LARGE");
		await expect(
			control.call(
				"qorpera_record_coding_progress",
				{ p_last_step: "x".repeat(128 * 1024) },
				new AbortController().signal,
			),
		).rejects.toThrow("CODING_CONTROL_REQUEST_TOO_LARGE");
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
	it("does not wait on an error body that stalls", async () => {
		const fetcher = vi.fn<typeof fetch>(
			async () => new Response(new ReadableStream({ start() {} }), { status: 500 }),
		);
		const control = new CodingExecutorHttpControl({
			supabaseUrl: "https://project.supabase.co",
			serviceRoleKey: "private",
			fetch: fetcher,
		});
		const started = Date.now();
		await expect(control.call("qorpera_begin_coding_turn", {}, new AbortController().signal)).rejects.toThrow(
			"CODING_CONTROL_UNCONFIRMED",
		);
		expect(Date.now() - started).toBeLessThan(5000);
	});
	it("sanitizes failures and rejects credential-bearing destinations", async () => {
		const fetcher = vi.fn<typeof fetch>(async () => {
			throw new Error("secret-token");
		});
		const control = new CodingExecutorHttpControl({
			supabaseUrl: "https://project.supabase.co",
			serviceRoleKey: "private",
			fetch: fetcher,
		});
		const call = control.call("qorpera_heartbeat_coding_session", {}, new AbortController().signal);
		await expect(call).rejects.toThrow("CODING_CONTROL_UNCONFIRMED");
		// Nothing of what the transport said is kept, as its cause either.
		await expect(call).rejects.toMatchObject({ cause: { message: "qorpera_heartbeat_coding_session: no answer" } });
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(
			() =>
				new CodingExecutorHttpControl({
					supabaseUrl: "https://user:pass@project.supabase.co",
					serviceRoleKey: "private",
				}),
		).toThrow("CONFIG_INVALID");
	});

	it("detaches parent AbortSignal listeners after repeated RPCs and error reads", async () => {
		let count = 0;
		const control = new CodingExecutorHttpControl({
			supabaseUrl: "https://project.supabase.co",
			serviceRoleKey: "private",
			fetch: async () =>
				++count % 2 === 0
					? new Response(JSON.stringify({ code: "55P03", details: null, hint: null, message: "busy" }), {
							status: 500,
						})
					: new Response("null", { status: 200 }),
		});
		const parent = new AbortController();
		for (let i = 0; i < 200; i++) {
			await control.call("qorpera_claim_coding_session", { p_owner: "node" }, parent.signal).catch(() => undefined);
		}
		expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);
	});

	it("enforces withTimeoutSignal deadline, forwards parent abort reasons, and detaches listeners across all broker clients", async () => {
		const parent = new AbortController();
		expect(await withTimeoutSignal(parent.signal, 500, async () => "ok")).toBe("ok");
		expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);

		await expect(
			withTimeoutSignal(parent.signal, 500, async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);

		const startedAt = performance.now();
		let timedOutSignal: AbortSignal | undefined;
		await expect(
			withTimeoutSignal(parent.signal, 40, async (signal) => {
				timedOutSignal = signal;
				return await new Promise<never>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			}),
		).rejects.toThrow("Operation timed out");
		expect(timedOutSignal?.aborted).toBe(true);
		expect(performance.now() - startedAt).toBeLessThan(2_000);
		expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);

		const cancelParent = new AbortController();
		const cancelReason = new Error("caller-cancelled");
		await expect(
			withTimeoutSignal(cancelParent.signal, 5_000, async (signal) => {
				queueMicrotask(() => cancelParent.abort(cancelReason));
				return await new Promise<never>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			}),
		).rejects.toBe(cancelReason);
		expect(getEventListeners(cancelParent.signal, "abort")).toHaveLength(0);

		const executorToken = randomBytes(32).toString("base64url");
		const scope = { companyId: randomUUID(), workerId: randomUUID(), leaseToken: randomUUID() };
		const failFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));

		const memberControl = new MemberMachineScreenControl({
			supabaseUrl: "https://project.supabase.co",
			publishableKey: "sb_publishable_test_key",
			fetch: failFetch,
		});
		await expect(
			memberControl.begin(
				"member-token",
				{ companyId: scope.companyId, machineId: randomUUID(), confirmed: true },
				parent.signal,
			),
		).rejects.toThrow();
		expect(failFetch).toHaveBeenCalledTimes(1);
		expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);

		const envClient = new BrokerCodingEnvironment({
			origin: "https://broker.example",
			executorToken,
			executorOwner: "coding-node-01",
			fetch: failFetch,
		});
		await expect(envClient.environment(scope, parent.signal)).rejects.toThrow();
		expect(failFetch).toHaveBeenCalledTimes(2);
		expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);

		const fillClient = new BrokerMachineAccountFill({
			origin: "https://broker.example",
			executorToken,
			executorOwner: "coding-node-01",
			fetch: failFetch,
		});
		await expect(
			fillClient.seal(
				{
					companyId: scope.companyId,
					binding: {
						leaseId: randomUUID(),
						runId: randomUUID(),
						jobId: randomUUID(),
						runnerId: randomUUID(),
						assignmentId: randomUUID(),
						credentialCapsuleId: randomUUID(),
						computeIdentityId: randomUUID(),
						provider: "openai",
						nativeHarness: "codex-cli",
						model: "gpt-5",
					},
					receiptId: randomUUID(),
					idempotencyKey: "k1",
					envelope: "env",
					placementId: randomUUID(),
					bootId: randomUUID(),
					fillPublicKey: "pub",
				},
				parent.signal,
			),
		).rejects.toThrow();
		expect(failFetch).toHaveBeenCalledTimes(3);
		expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);

		const repoCreds = new BrokerRepositoryCredentials({
			origin: "https://broker.example",
			executorToken,
			executorOwner: "coding-node-01",
			fetch: failFetch,
		});
		await expect(
			repoCreds.withRepositoryToken(
				scope,
				{ host: "github.com", owner: "Qorpera", name: "Qorpera_Base", baseBranch: "master" },
				async () => undefined,
				parent.signal,
			),
		).rejects.toThrow();
		expect(failFetch).toHaveBeenCalledTimes(4);
		expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);
	});
});
