import { parseRecord, parseUuid } from "@qorpera/contracts";
import { type Cloud, CloudRpcError } from "./client.ts";
import { parseScopedCloudOrigin, postScopedCloudRpc } from "./scoped-rpc.ts";

const TROUBLES = ["refused", "used_up", "signed_out", "works_again"] as const;

export interface NamedLogin {
	readonly login: string;
	readonly provider: "chatgpt" | "claude";
	readonly kind: "plan" | "api_key";
	readonly account: string | null;
}
export interface HeldCheckIn {
	readonly automationId: string;
	readonly routineId: string | null;
	readonly company: string;
	readonly title: string;
	readonly stopped: boolean;
	readonly offers: readonly NamedLogin[];
}
export interface LoginTrouble extends NamedLogin {
	readonly trouble: (typeof TROUBLES)[number];
	readonly refusal: string | null;
	readonly times: number;
	readonly until: string | null;
	readonly checkIns: readonly HeldCheckIn[];
}
export interface WebLoginTroubles {
	list(signal?: AbortSignal): Promise<readonly LoginTrouble[] | undefined>;
	continueOn(
		automationIds: readonly string[],
		login: NamedLogin,
		signal?: AbortSignal,
	): Promise<{ readonly troubles: readonly LoginTrouble[]; readonly continued: readonly string[] }>;
	tellLanguage(language: "en" | "da"): Promise<void>;
	leaveOff(automationIds: readonly string[], login: string, signal?: AbortSignal): Promise<readonly LoginTrouble[]>;
}

const invalid = () => new Error("The logins returned an invalid response.");
function words(value: unknown, most: number): string {
	if (typeof value !== "string" || !value.trim() || value.length > most) throw invalid();
	return value;
}
function rows(value: unknown): readonly unknown[] {
	if (!Array.isArray(value) || value.length > 500) throw invalid();
	return value;
}
function named(raw: Record<string, unknown>): NamedLogin {
	if ((raw.provider !== "chatgpt" && raw.provider !== "claude") || (raw.kind !== "plan" && raw.kind !== "api_key"))
		throw invalid();
	return {
		login: parseUuid(raw.login, "login"),
		provider: raw.provider,
		kind: raw.kind,
		account: (raw.account ?? null) === null ? null : words(raw.account, 320),
	};
}
function trouble(value: unknown): LoginTrouble[] {
	const raw = parseRecord(value, "logins");
	const kind = TROUBLES.find((item) => item === raw.trouble);
	if (!kind) return [];
	const until = raw.until ?? null;
	if (until !== null && (typeof until !== "string" || !Number.isFinite(Date.parse(until)))) throw invalid();
	const times = raw.times ?? 0;
	if (typeof times !== "number" || !Number.isSafeInteger(times) || times < 0) throw invalid();
	return [
		{
			...named(raw),
			trouble: kind,
			refusal: typeof raw.refusal === "string" ? raw.refusal : null,
			times,
			until,
			checkIns: rows(raw.checkIns).map((item) => {
				const row = parseRecord(item, "checkIn");
				if (typeof row.stopped !== "boolean") throw invalid();
				return {
					automationId: parseUuid(row.automationId, "automationId"),
					routineId: (row.routineId ?? null) === null ? null : parseUuid(row.routineId, "routineId"),
					company: words(row.company, 400),
					title: words(row.title, 400),
					stopped: row.stopped,
					offers: rows(row.offers).map((offer) => named(parseRecord(offer, "offer"))),
				};
			}),
		},
	];
}
function troubles(value: unknown): readonly LoginTrouble[] {
	const raw = parseRecord(value, "logins");
	if (raw.schema !== "qorpera.login-troubles/v1") throw invalid();
	return rows(raw.logins)
		.flatMap(trouble)
		.filter((item) => item.checkIns.length > 0);
}

export function createWebLoginTroubles(
	cloud: Cloud,
	memberId: string,
	account: AbortSignal,
	current: () => void,
): WebLoginTroubles {
	const origin = parseScopedCloudOrigin(cloud.config.projectUrl);
	const rpc = (method: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> =>
		postScopedCloudRpc({
			cloud,
			origin,
			memberId,
			method,
			args,
			signals: [account, signal],
			timeoutMs: 15_000,
			checkCurrent: current,
			authErrorMessage: "Sign in again to read your logins.",
		});
	return {
		list: (signal) =>
			rpc("qorpera_list_login_troubles", {}, signal).then(troubles, (error: unknown) => {
				if (error instanceof CloudRpcError && error.missing) return undefined;
				throw error;
			}),
		continueOn: async (automationIds, login, signal) => {
			const value = await rpc(
				"qorpera_continue_check_ins",
				{ p_automation_ids: automationIds, p_login: login.login, p_paid_by_the_use: login.kind === "api_key" },
				signal,
			);
			return {
				troubles: troubles(value),
				continued: rows(parseRecord(value, "logins").continued).map((id) => parseUuid(id, "continued")),
			};
		},
		tellLanguage: async (language) => {
			await rpc("qorpera_tell_app_language", { p_language: language });
		},
		leaveOff: async (automationIds, login, signal) =>
			troubles(
				await rpc("qorpera_leave_check_ins_off", { p_automation_ids: automationIds, p_login: login }, signal),
			),
	};
}
