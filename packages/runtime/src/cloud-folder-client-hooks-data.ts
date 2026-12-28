import { POSTGRES_UUID_PATTERN as UUID } from "@qorpera/contracts";
import type { EventHookAnswer, EventHookCreate } from "./cloud-event-hook-vault.ts";
import {
	compileKeySpec,
	counter,
	folderRecord,
	folderRecordSpec,
	folderUuid,
	invalid,
} from "./cloud-folder-client-schema.ts";
import type { CloudNativeToolBinding, CloudNativeToolIdentity } from "./cloud-native-tool-authority.ts";

export const SIGNED_HOOK_MS = 20_000;

export const CLOUD_HOOK_REFUSALS: ReadonlyMap<string, string> = new Map([
	...(
		[
			[
				"22023",
				"A hook name uses lowercase letters, digits and hyphens, starts with a letter and has at most 64 characters",
			],
			["22023", "A hook needs a purpose of one line, 1 to 512 characters"],
			["22023", "A hook body limit is between 1 KiB and 256 KiB"],
			["22023", "A hook accepts between 1 and 120 deliveries a minute"],
			["22023", "Only a signed hook names the site its secret is typed into"],
			["22023", "An HMAC hook names the site its secret is typed into"],
			["22023", "A site is a host name such as github.com"],
			["22023", "A Stripe hook's secret is taken from dashboard.stripe.com"],
			["22023", "A mailbox name is 1 to 64 lowercase letters, digits, dots, hyphens and underscores"],
			["22023", "This mailbox name is reserved"],
			["22023", "A mailbox name that reads as Qorpera is reserved"],
			["22023", "A mailbox purpose is one line of at most 512 characters"],
			["22023", "A new address is a name, a dot and the company's handle, like hello.acme"],
			["0A000", "Company mail is not set up yet"],
			["P0002", "No hook has this name"],
			["55000", "This hook was removed"],
			["55000", "A run this hook woke cannot remove it; pause it instead"],
			["54000", "A company has at most 20 mailboxes"],
			["54000", "A company has at most 50 hooks"],
			["23505", "This address is taken"],
			["23505", "A hook with this name already exists"],
			["42501", "Only owners and admins can open hooks; ask one of them"],
			["42501", "Only a member can choose the company's email handle"],
		] as const
	).map(([code, message]) => [`${code} ${message}`, message] as const),
	[
		"23505 logical operation key is already bound to other work",
		"That operationKey was used for a different request: use a new one",
	],
	["42501 Hook authority is unavailable", "Only an agent's own run opens or changes hooks, never a worker's"],
	[
		"55000 Wake requires an acknowledgement before work",
		"This conversation needs your first reply before any work: answer the member, then call again",
	],
	["55000 Wake public output is already final", "This run already sent its final reply, so it starts no more work"],
	["55000 Company execution is paused", "The company's work is paused, so nothing can be changed now"],
]);

const HOOK_SPEC = compileKeySpec(
	[
		"schema",
		"id",
		"companyId",
		"environmentId",
		"name",
		"purpose",
		"proof",
		"status",
		"maxBodyBytes",
		"perMinute",
		"createdAt",
	],
	["email", "lastReceivedAt", "signingSecret", "address", "path", "url"],
);
const HOOK_STATUS = { create: "active", pause: "paused", resume: "active", remove: "removed" } as const;

export type CloudCompanyFolderHookRequest =
	| {
			readonly action: "create";
			readonly kind: "hook";
			readonly name: string;
			readonly purpose: string;
			readonly maxBodyBytes?: number;
			readonly perMinute?: number;
			readonly operationKey: string;
	  }
	| (EventHookCreate & { readonly site: string })
	| {
			readonly action: "create";
			readonly kind: "mailbox";
			readonly localPart: string;
			readonly purpose: string;
			readonly operationKey: string;
	  }
	| { readonly action: "pause" | "resume" | "remove"; readonly hook: string; readonly operationKey: string };

export type CloudCompanyFolderHookAnswer =
	| {
			readonly receiptId: string;
			readonly action: CloudCompanyFolderHookRequest["action"];
			readonly hook: Readonly<Record<string, unknown>>;
			readonly secretSite?: string;
	  }
	| { readonly refused: string };

export interface CloudCompanyFolderSignedHooks {
	eventHook(
		request: { readonly binding: CloudNativeToolBinding; readonly request: EventHookCreate },
		signal: AbortSignal,
	): Promise<EventHookAnswer>;
}

export interface CloudCompanyFolderRunView {
	readonly viewId: string;
	readonly pass: string;
}

export type CloudCompanyDataPass =
	| { readonly state: "pass"; readonly pass: string; readonly files: number }
	| { readonly state: "no_database" | "too_many_files" | "too_many_folders" | "not_approved" };

export type CloudCompanyNumbersParam = string | number | boolean | null;

export type CloudCompanyNumbersAnswer =
	| {
			readonly state: "answer";
			readonly columns: readonly string[];
			readonly rows: readonly (readonly unknown[])[];
			readonly more: boolean;
			readonly asOf: string;
	  }
	| { readonly state: "refused" | "invalid" | "not_counted" | "not_connected"; readonly words: string };

export function parseOpenRunView(raw: unknown): CloudCompanyFolderRunView {
	const input = folderRecord(raw, ["schema", "viewId", "pass", "leaseUntil"]);
	if (
		input.schema !== "qorpera.folder-view/v1" ||
		typeof input.viewId !== "string" ||
		!UUID.test(input.viewId) ||
		typeof input.pass !== "string" ||
		!/^[A-Za-z0-9_-]{43}$/.test(input.pass) ||
		typeof input.leaseUntil !== "string"
	)
		invalid();
	return { viewId: input.viewId, pass: input.pass };
}

export function parseDataPass(raw: unknown): CloudCompanyDataPass {
	const input = folderRecord(raw, ["schema", "pass", "expiresAt", "files"]);
	if (
		input.schema !== "qorpera.data-pass/v1" ||
		typeof input.pass !== "string" ||
		!/^[A-Za-z0-9_-]{43}$/.test(input.pass) ||
		typeof input.expiresAt !== "string" ||
		counter(input.files) > 1000
	)
		invalid();
	return { state: "pass", pass: input.pass, files: input.files as number };
}

export function parseCompanyNumbers(raw: unknown): CloudCompanyNumbersAnswer {
	const input = folderRecord(raw, ["columns", "rows", "more", "asOf"], ["etag"]);
	if (
		!Array.isArray(input.columns) ||
		!input.columns.every((column) => typeof column === "string") ||
		!Array.isArray(input.rows) ||
		!input.rows.every((row) => Array.isArray(row) && row.length === (input.columns as unknown[]).length) ||
		typeof input.more !== "boolean" ||
		typeof input.asOf !== "string"
	)
		invalid();
	return {
		state: "answer",
		columns: input.columns as string[],
		rows: input.rows as unknown[][],
		more: input.more as boolean,
		asOf: input.asOf as string,
	};
}

export function parseManageHook(
	raw: unknown,
	request: CloudCompanyFolderHookRequest,
	signed: (EventHookCreate & { readonly site: string }) | undefined,
	identity: CloudNativeToolIdentity,
): Extract<CloudCompanyFolderHookAnswer, { readonly receiptId: string }> {
	const input = folderRecord(raw, ["schema", "runId", "receiptId", "action", "hook"], signed ? ["secretSite"] : []);
	const hook = folderRecordSpec(input.hook, HOOK_SPEC);
	const { address, path, url, signingSecret } = hook;
	if (
		input.schema !== "qorpera.agent-hook-receipt/v1" ||
		input.runId !== identity.runId ||
		input.action !== request.action ||
		hook.schema !== "qorpera.event-hook/v1" ||
		hook.companyId !== identity.companyId ||
		hook.environmentId !== identity.environmentId ||
		hook.status !== HOOK_STATUS[request.action] ||
		(signed
			? input.secretSite !== signed.site ||
				!signingSecret ||
				typeof signingSecret !== "object" ||
				Array.isArray(signingSecret) ||
				Object.keys(signingSecret).length !== 3 ||
				(signingSecret as Record<string, unknown>).connectorId !== "event_hook" ||
				(signingSecret as Record<string, unknown>).secretName !== `h${String(hook.id).replaceAll("-", "")}` ||
				(signingSecret as Record<string, unknown>).ready !== (signed.proof !== "stripe")
			: request.action === "create" && signingSecret !== undefined) ||
		(request.action !== "create"
			? hook.name !== request.hook || address !== undefined
			: request.kind === "hook"
				? hook.name !== request.name || hook.proof !== (signed ? signed.proof : "address")
				: typeof hook.name !== "string" ||
					!hook.name.startsWith("mail-") ||
					hook.proof !== "mail" ||
					typeof hook.email !== "string" ||
					!hook.email.startsWith(`${request.localPart}@`) ||
					address !== undefined) ||
		(address === undefined
			? path !== undefined || url !== undefined
			: typeof address !== "string" ||
				!/^[A-Za-z0-9_-]{43}$/.test(address) ||
				path !== `/functions/v1/event-intake/${address}` ||
				(url !== undefined && (typeof url !== "string" || !url.endsWith(`/functions/v1/event-intake/${address}`))))
	)
		invalid();
	folderUuid(hook.id);
	return {
		receiptId: folderUuid(input.receiptId),
		action: request.action,
		hook,
		...(signed ? { secretSite: signed.site } : {}),
	};
}
