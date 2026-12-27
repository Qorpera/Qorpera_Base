import { readBoundedCloudResponse } from "@qorpera/cloud-client/cloud-request";
import { withScopedCloudDeadline } from "./abort-scope.ts";
import { startsAsClaudeKey } from "./claude-key-text.ts";
import { type Cloud, CloudRpcError } from "./client.ts";
import { parseClaudeLogin, type WebClaudeLogin } from "./native-subscription.ts";
import { CloudShapeError, cloudRecord, cloudUuid, nonEmptyString, UUID_PATTERN } from "./parse.ts";
import { parseScopedCloudOrigin, postScopedCloudRpc } from "./scoped-rpc.ts";

export const CLAUDE_KEY_MIN_CAP_CENTS = 100;
export const CLAUDE_KEY_MAX_CAP_CENTS = 10_000_000;
export const CLAUDE_KEYS_URL = "https://platform.claude.com/settings/keys";

const API_KEY = /^sk-ant-api03-[A-Za-z0-9_-]{20,240}$/;
const CAPABILITY_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;
const REFUSALS = [
	"not_a_key",
	"wrong_kind",
	"not_accepted",
	"needs_workspace",
	"no_model",
	"model_not_allowed",
] as const;

export type ClaudeKeyRefusal = (typeof REFUSALS)[number];

export class ClaudeKeyRefusedError extends Error {
	readonly reason: ClaudeKeyRefusal | undefined;
	constructor(reason: ClaudeKeyRefusal | undefined) {
		super("The Claude API key was refused.");
		this.reason = reason;
	}
}

export interface ClaudeKeySave {
	readonly apiKey: string;
	readonly monthlyCapCents: number | null;
	readonly use: boolean;
	readonly replace: boolean;
}

export interface ClaudeKeySaved {
	readonly loginId: string;
	readonly checked: boolean;
}

export interface WebClaudeKey {
	save(input: ClaudeKeySave, signal?: AbortSignal): Promise<ClaudeKeySaved>;
	setCap(loginId: string, monthlyCapCents: number | null, signal?: AbortSignal): Promise<WebClaudeLogin>;
	retry(loginId: string, signal?: AbortSignal): Promise<WebClaudeLogin>;
}

export function claudeKeyProblem(apiKey: string): ClaudeKeyRefusal | undefined {
	if (API_KEY.test(apiKey)) return undefined;
	return startsAsClaudeKey(apiKey) && !apiKey.startsWith("sk-ant-api03-") ? "wrong_kind" : "not_a_key";
}

function capArgs(monthlyCapCents: number | null): { p_monthly_cap_cents: number | null; p_no_limit: boolean } {
	if (
		monthlyCapCents !== null &&
		(!Number.isSafeInteger(monthlyCapCents) ||
			monthlyCapCents < CLAUDE_KEY_MIN_CAP_CENTS ||
			monthlyCapCents > CLAUDE_KEY_MAX_CAP_CENTS)
	)
		throw new Error("Invalid monthly limit.");
	return { p_monthly_cap_cents: monthlyCapCents, p_no_limit: monthlyCapCents === null };
}

function parseTicket(value: unknown, profileId: string) {
	const input = cloudRecord(value, "Claude key ticket");
	if (
		input.schema !== "qorpera.claude-key-ticket/v1" ||
		typeof input.capability !== "string" ||
		!CAPABILITY_PATTERN.test(input.capability) ||
		cloudUuid(input.profileId, "Claude key ticket company") !== profileId
	)
		throw new CloudShapeError("Claude key ticket");
	return {
		ticketId: cloudUuid(input.ticketId, "Claude key ticket id"),
		capability: input.capability,
		serviceOrigin: parseScopedCloudOrigin(
			nonEmptyString(input.serviceOrigin, "Claude key origin", 2048),
			() => new CloudShapeError("Claude key origin"),
		),
	};
}

export function createWebClaudeKey(
	cloud: Cloud,
	company: string,
	memberId: string,
	companySignal: AbortSignal,
	current: () => void,
	fetchImplementation: typeof fetch = fetch,
): WebClaudeKey {
	const origin = parseScopedCloudOrigin(cloud.config.projectUrl);
	if (!UUID_PATTERN.test(company) || !UUID_PATTERN.test(memberId))
		throw new Error("Invalid Claude key configuration.");
	const profileId = company.toLowerCase();
	const rpc = (method: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> =>
		postScopedCloudRpc({
			cloud,
			origin,
			memberId,
			method,
			args,
			signals: [companySignal, signal],
			timeoutMs: 15_000,
			maxBytes: 32768,
			checkCurrent: current,
			authErrorMessage: "Sign in again to manage your Claude API key.",
			fetchImplementation,
			onStatus: async (response, readError) => {
				const failure = await readError();
				throw new CloudRpcError(
					method,
					{ code: failure.code, message: "The Claude API key request failed." },
					response.status,
				);
			},
		});
	const listed = async (method: string, args: Record<string, unknown>, signal?: AbortSignal) => {
		const login = parseClaudeLogin(await rpc(method, args, signal));
		if (login.loginId !== args.p_login_id) throw new CloudShapeError("Claude key");
		return login;
	};
	return {
		save: async (input, signal) => {
			const apiKey = input.apiKey.trim();
			const problem = claudeKeyProblem(apiKey);
			if (problem) throw new ClaudeKeyRefusedError(problem);
			const ticket = parseTicket(
				await rpc(
					"qorpera_begin_claude_key_save",
					{
						p_profile_id: profileId,
						...capArgs(input.monthlyCapCents),
						p_use: input.use,
						p_replace: input.replace,
					},
					signal,
				),
				profileId,
			);
			return withScopedCloudDeadline(
				[companySignal, signal],
				async (deadline) => {
					deadline.throwIfAborted();
					current();
					const response = await fetchImplementation(
						`${ticket.serviceOrigin}/v1/claude-keys/${ticket.ticketId}?company=${profileId}`,
						{
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({
								schema: "qorpera.claude-key-save-request/v1",
								capability: ticket.capability,
								apiKey,
							}),
							signal: deadline,
							redirect: "error",
							credentials: "omit",
							cache: "no-store",
						},
					);
					try {
						deadline.throwIfAborted();
						current();
						const bytes = await readBoundedCloudResponse(response, 32768, deadline);
						let answer: Record<string, unknown> = {};
						try {
							answer = cloudRecord(
								JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
								"Claude key answer",
							);
						} catch {}
						if (response.status === 422 && answer.schema === "qorpera.claude-key-refused/v1")
							throw new ClaudeKeyRefusedError(REFUSALS.find((reason) => reason === answer.reason));
						if (
							response.status !== 200 ||
							answer.schema !== "qorpera.claude-key-saved/v1" ||
							typeof answer.checked !== "boolean"
						)
							throw new Error("The Claude API key could not be saved.");
						return { loginId: cloudUuid(answer.loginId, "Claude key id"), checked: answer.checked };
					} finally {
						if (!response.body?.locked) void response.body?.cancel().catch(() => undefined);
					}
				},
				35_000,
			);
		},
		setCap: (loginId, monthlyCapCents, signal) =>
			listed("qorpera_set_claude_key_cap", { p_login_id: loginId, ...capArgs(monthlyCapCents) }, signal),
		retry: (loginId, signal) => listed("qorpera_retry_claude_key", { p_login_id: loginId }, signal),
	};
}
