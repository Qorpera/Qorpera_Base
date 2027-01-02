import type { ClaudeKeyPayer } from "@qorpera/cloud-client/surfaces";
import type { RunProvider } from "../cloud/types.ts";
import { claudeHold, claudeHoldText } from "./claude-words.ts";
import { button, fmtTime, h } from "./dom.ts";
import { matchesKey } from "./keys.ts";
import { phrase, t } from "./preferences.ts";

/** What stopped the run, from the cloud's own error text (which names machinery,
 * not causes) and the job status. One classification feeds both the sentence the
 * member reads and whether Try again is worth offering. */
export type RunFailureKind =
	| "computer_hours"
	| "usage_limit"
	| "rate_limited"
	| "sign_in_refused"
	| "provider_refused"
	| "gemini_cap"
	| "gemini_billing"
	| "gemini_quota"
	| "gemini_key"
	| "gemini_outage"
	| "gemini_rejected"
	| "claude_organisation"
	| "claude_key_model"
	| "claude_model_not_allowed"
	| "connection"
	| "login_unavailable"
	| "credential"
	| "dispatch"
	| "completion_refused"
	| "lost"
	| "step_timeout"
	| "timeout"
	| "bridge"
	| "no_reply"
	| "no_submission"
	| "cancelled"
	| "other";

export function classifyRunFailure(
	lastError: string | undefined,
	jobStatus: "failed" | "cancelled",
	usageLimit?: boolean,
	rateLimited?: boolean,
	signInRefused?: boolean,
): RunFailureKind {
	// The company ran out of computer hours and its hour to finish running work ended: the one
	// code that decides the class, since it names the company's hours, not Qorpera's machinery.
	if ((lastError ?? "").includes("[code=COMPUTER_HOURS_EXHAUSTED]")) return "computer_hours";
	// The cloud recorded a usage-limit signal for this run: the bridge's refusal it was saved with names only
	// a spent budget, which a full context window shares. When the cloud says (true or false), it decides;
	// only an older cloud, which says nothing, leaves it to the error text below.
	if (usageLimit === true) return "usage_limit";
	if (rateLimited === true) return "rate_limited";
	if (signInRefused === true) return "sign_in_refused";
	// The run ended, but the cloud refused its completion because work was left unsettled, such as a save whose outcome
	// is unknown (30 October 2026). The runner fails it at once with this code; it used to go silent and read as lost
	// contact minutes later.
	if ((lastError ?? "").includes("[code=RUN_COMPLETION_REFUSED]")) return "completion_refused";
	if ((lastError ?? "").includes("[code=GEMINI_API:CAP_REACHED]")) return "gemini_cap";
	if ((lastError ?? "").includes("[code=GEMINI_API:BILLING_REQUIRED]")) return "gemini_billing";
	if ((lastError ?? "").includes("[code=GEMINI_API:QUOTA_EXHAUSTED]")) return "gemini_quota";
	if ((lastError ?? "").includes("[code=GEMINI_API:KEY_REJECTED]")) return "gemini_key";
	if ((lastError ?? "").includes("[code=GEMINI_API:PROVIDER_OUTAGE]")) return "gemini_outage";
	if (
		(lastError ?? "").includes("[code=GEMINI_API:MODEL_UNAVAILABLE]") ||
		(lastError ?? "").includes("[code=GEMINI_API:REQUEST_REJECTED]")
	)
		return "gemini_rejected";
	if (/\[code=(?:CODING_)?CLAUDE_ORGANISATION_SETTINGS\]/.test(lastError ?? "")) return "claude_organisation";
	if (/\[code=(?:CODING_)?CLAUDE_KEY_NO_ACCESS\]/.test(lastError ?? "")) return "claude_key_model";
	if (/\[code=(?:CODING_)?CLAUDE_MODEL_NOT_ALLOWED\]/.test(lastError ?? "")) return "claude_model_not_allowed";
	// The agent's turn ended without its final send_message, so the member got no reply (10 November 2026). Nothing was
	// refused: the runtime's own code says so, and older runs carry the stage's code with the category "unknown", which
	// only that ending produces. A member's stop stays a stop; any other category at that stage reads as below.
	if (
		(lastError ?? "").includes("[code=AGENT_TURN_ENDED_WITHOUT_FINAL_SEND]") ||
		(lastError ?? "").includes("[code=NATIVE_PUBLIC_COMPLETION:UNKNOWN]")
	)
		return jobStatus === "cancelled" ? "cancelled" : "no_reply";
	if ((lastError ?? "").includes("[code=CODING_TURN_ENDED_WITHOUT_SUBMISSION]"))
		return jobStatus === "cancelled" ? "cancelled" : "no_submission";
	// Any other refused step carries the provider's fixed code (e.g. "[code=NATIVE_CREDENTIAL_SEALING:STORAGE_BUDGET]").
	// Most name Qorpera's own machinery, not a member's account, so the words inside a code never decide the class: the
	// step stays "bridge", as it was before the code. Only its category can (the part after the colon, from the runtime's
	// closed list), or a whole code that names one step: a step that ran out of time
	// ("[code=NATIVE_PROMPT_COMPOSITION:TIMEOUT]") took too long, it was not refused (Jonas, 21 October 2026).
	const timedOut = / \[code=(?:[A-Z0-9_]{1,42}:)?(?:[A-Z0-9_]{0,41}_)?(?:TIMEOUT|TIMED_OUT)\]/.test(lastError ?? "");
	// A step whose code's category is "cancelled" ("[code=NATIVE_CODEX_TURN_COMPLETION:CANCELLED]") was stopped from
	// Qorpera's side while it ran, e.g. when the run's authority could not be read through a database outage (28
	// October 2026): it was not refused.
	const stepCancelled = / \[code=[A-Z0-9_]{1,42}:CANCELLED\]/.test(lastError ?? "");
	// The turn itself failed with the category "provider_failed" (the whole code): Codex ended it with the model
	// provider's own error, which it reads only once the turn is under way (ChatGPT refused the login's request, as for a
	// workspace plan's login whose Codex turns all failed on 3 November 2026, or could not answer it). The member checks
	// the login paying for the run first. The same category at an earlier step (initialize, configuration, skills,
	// thread or turn start) is the pinned Codex refusing one of the run's requests on the host, which never reached
	// ChatGPT: Qorpera's side, as before.
	const providerFailed = / \[code=(?:NATIVE_CODEX_TURN_COMPLETION|NATIVE_CLAUDE_ENGINE):PROVIDER_FAILED\]/.test(
		lastError ?? "",
	);
	// The category "transport_unavailable": a connection dropped or could not be made while a step worked (to ChatGPT,
	// or a cloud call of the run), whichever side it was. It is usually brief, so the run is worth trying again.
	const connectionLost = / \[code=[A-Z0-9_]{1,42}:TRANSPORT_UNAVAILABLE\]/.test(lastError ?? "");
	// The host could not download the run's login before the model started (the whole code, with or without a category
	// other than a timeout or a cancellation, which read as theirs above): the login vault or its store refused it (a
	// login signed out since, a binding it does not accept) or failed.
	const loginUnavailable = / \[code=NATIVE_CREDENTIAL_DOWNLOAD(?::[A-Z0-9_]{1,42})?\]/.test(lastError ?? "");
	const error = (lastError ?? "").replace(/ \[code=[A-Z0-9_:]{1,85}\]/g, "");
	// A rate limit is not a usage limit: it passes by itself (contract 17).
	if (usageLimit === undefined && /usage limit|quota/i.test(error)) return "usage_limit";
	if (/not signed in|sign.?in|unauthori[sz]ed|credential|token (is )?(expired|invalid)/i.test(error))
		return "credential";
	if (/dispatch failed|provider request failed|no computer could start/i.test(error)) return "dispatch";
	// A run has no time limit (2026-09-24): a lapsed lease means the run's renewals stopped reaching the cloud,
	// never that it ran too long. Its computer or Qorpera's own database may have stopped answering (21 October 2026:
	// the database), so the member reads that Qorpera lost contact with the run, not which side failed. A step
	// cancelled from Qorpera's side reads the same, unless a member stopped the run.
	if (/lease expired/i.test(error)) return "lost";
	if (stepCancelled) return jobStatus === "cancelled" ? "cancelled" : "lost";
	// One request inside the run got no answer in time (the model socket, the secret broker, a cloud call's own
	// request deadline, a step whose code's category is a timeout): the run itself was not too long.
	if (timedOut || /timed? ?out|did not respond/i.test(error)) return "step_timeout";
	// Only runs from before the time limit was removed carry an expired run deadline.
	if (/deadline expired/i.test(error)) return "timeout";
	if (providerFailed) return "provider_refused";
	if (connectionLost) return "connection";
	if (loginUnavailable) return "login_unavailable";
	if (/bridge request failed/i.test(error)) return "bridge";
	if (jobStatus === "cancelled") return "cancelled";
	return "other";
}

const CLAUDE_ORGANISATION = phrase(
	"Your Anthropic organisation's settings do not allow Claude to work here. Ask its administrator, or use another key.",
);
const CLAUDE_ORGANISATION_FOR_OTHERS = phrase(
	"The Anthropic organisation behind the account that pays does not allow Claude to work here. The member whose account it is can ask its administrator, or use another key.",
);
const CLAUDE_KEY_MODEL = phrase("This key can't use this model. Choose another model, or a key that can.");
const CLAUDE_KEY_MODEL_FOR_OTHERS = phrase(
	"The key that pays can't use this model. The member whose key it is can choose another model, or a key that can.",
);
const CLAUDE_MODEL_NOT_ALLOWED = phrase(
	"Your Claude organisation does not allow this model. Opus 5.6 and Fable 5.2 normally need 30-day data retention, and on an Enterprise plan an admin must turn on Opus 5.6. Ask the organisation's admin.",
);
const CLAUDE_MODEL_NOT_ALLOWED_FOR_OTHERS = phrase(
	"The Claude organisation behind the account that pays does not allow this model. The member whose account it is can ask the organisation's admin to allow it.",
);

const REASONS: Record<RunFailureKind, string> = {
	claude_organisation: CLAUDE_ORGANISATION,
	claude_key_model: CLAUDE_KEY_MODEL,
	claude_model_not_allowed: CLAUDE_MODEL_NOT_ALLOWED,
	computer_hours: phrase("The company is out of computer hours. New work starts again once hours are added."),
	// A usage limit stops the work: it never moves to another account (founder decision 2026-10-01).
	usage_limit: phrase(
		"The model account paying for this work reached its usage limit, so the work stopped. It does not move to another account. It can run again once the limit resets.",
	),
	rate_limited: phrase("ChatGPT turned this run away because too many requests came at once. The login is fine."),
	sign_in_refused: phrase(
		"ChatGPT no longer accepts this login's sign-in, so the work stopped. Sign in again in Settings → AI subscriptions.",
	),
	// The member whose login paid checks it or picks another one; the work never moves to another login by itself.
	provider_refused: phrase(
		"ChatGPT refused or could not answer this run's request. The ChatGPT subscription behind it may have ended. Check the login that pays for it in Settings → AI subscriptions, or choose another login for this conversation.",
	),
	gemini_cap: phrase(
		"Your monthly Gemini spend cap was reached, so the work stopped. Raise the cap in Settings → AI subscriptions or switch models to continue.",
	),
	gemini_billing: phrase(
		"Google reported that billing or AI Ultra credits are not active for your Gemini API key. Check your credits in Google AI Studio or switch models.",
	),
	gemini_quota: phrase(
		"Google turned this Gemini request away due to a quota or rate limit. Check your credits in Google AI Studio, or wait a moment.",
	),
	gemini_key: phrase(
		"Google rejected your Gemini API key, so the work stopped. Replace the key in Settings → AI subscriptions.",
	),
	gemini_outage: phrase(
		"Google's Gemini service had a temporary server error while this run was working. This is usually brief.",
	),
	gemini_rejected: phrase(
		"Google's Gemini service rejected this request. Check the key in Settings → AI subscriptions, or choose another model for this conversation.",
	),
	// Try again is offered as for lost contact; the words never ask for it, since the cloud refuses it once work took
	// effect.
	connection: phrase("The run lost its connection while it was working. This is usually brief."),
	login_unavailable: phrase(
		"The run could not load the login that pays for it. Check that login in Settings → AI subscriptions, or choose another login for this conversation.",
	),
	credential: phrase("Your model account needs to be connected again."),
	dispatch: phrase("No computer could be started for this run. The problem is on Qorpera's side."),
	// Try again is refused while a save is unsettled, so the words never ask for it. A founder has nothing to check: a new
	// message carries the work on (Jonas, 7 Nov 2026, plain words for someone who just had an idea).
	completion_refused: phrase("The run ended before all of its work was saved. Send a message to carry on."),
	lost: phrase("Qorpera lost contact with this run. The problem is on Qorpera's side."),
	step_timeout: phrase("One of the run's steps got no answer in time. The problem is on Qorpera's side."),
	timeout: phrase("The run took too long and was stopped."),
	bridge: phrase("The run started, but one of its steps was refused. The problem is on Qorpera's side."),
	// Try again is offered as for lost contact; the words never ask for it.
	no_reply: phrase("The agent finished without sending its answer. The problem is on Qorpera's side."),
	no_submission: phrase("The coding session ended without finishing its work. The problem is on Qorpera's side."),
	cancelled: phrase("The run was stopped before it finished."),
	other: phrase("The run stopped because of an internal error."),
};

/** The same, for a member whose own login did not pay for the run, or when the web cannot tell: the card is the agent's,
 * so every member reads it, and only the member whose login it is can check it. */
const REASONS_FOR_OTHERS: Partial<Record<RunFailureKind, string>> = {
	claude_organisation: CLAUDE_ORGANISATION_FOR_OTHERS,
	claude_key_model: CLAUDE_KEY_MODEL_FOR_OTHERS,
	claude_model_not_allowed: CLAUDE_MODEL_NOT_ALLOWED_FOR_OTHERS,
	sign_in_refused: phrase(
		"ChatGPT no longer accepts the sign-in of the login that pays for this run, so the work stopped. The member whose login it is can sign in again in Settings → AI subscriptions.",
	),
	provider_refused: phrase(
		"ChatGPT refused or could not answer this run's request. The ChatGPT subscription behind it may have ended. The member whose login pays for it can check that login in Settings → AI subscriptions.",
	),
	gemini_cap: phrase(
		"The monthly Gemini spend cap paying for this run was reached, so the work stopped. The member whose Gemini key pays for it can raise the cap in Settings → AI subscriptions.",
	),
	gemini_billing: phrase(
		"Google reported that billing or credits are not active for the Gemini API key paying for this run. The member whose key it is can check it in Settings → AI subscriptions.",
	),
	gemini_quota: phrase(
		"Google turned this Gemini request away due to a quota or rate limit. The member whose Gemini key pays for it can check it in Settings → AI subscriptions.",
	),
	gemini_key: phrase(
		"Google rejected the Gemini API key paying for this run, so the work stopped. The member whose key it is can replace it in Settings → AI subscriptions.",
	),
	gemini_rejected: phrase(
		"Google's Gemini service rejected this request. The member whose Gemini key pays for it can check it in Settings → AI subscriptions.",
	),
	login_unavailable: phrase(
		"The run could not load the login that pays for it. The member whose login it is can check it in Settings → AI subscriptions.",
	),
};

const CLAUDE_OUTAGE = phrase(
	"Claude had too much to do or a server error while this run was working. This is usually brief, and the login is fine.",
);

const CLAUDE_PASSED_BY = phrase("This waited for a new Claude sign-in. A newer message went on without it.");
const CLAUDE_KEY_PASSED_BY = phrase("This waited for a working Claude API key. A newer message went on without it.");
const CLAUDE_KEY_ENDED = phrase(
	"The Claude API key that paid for this work is gone, so the work stopped. Add a key in Settings → AI subscriptions and press Use this, or choose another model for this conversation.",
);
const CLAUDE_KEY_REASONS: Partial<Record<RunFailureKind, string>> = {
	rate_limited: phrase("Claude turned this run away because too many requests came at once. Your API key is fine."),
	sign_in_refused: phrase(
		"Claude no longer accepts your API key, so the work stopped. Add a new one in Settings → AI subscriptions.",
	),
	provider_refused: phrase(
		"Claude refused or could not answer this run's request. Check at Anthropic what your API key may use, or choose another model for this conversation.",
	),
	login_unavailable: phrase(
		"The run could not load your Claude API key. Check it in Settings → AI subscriptions, or choose another model for this conversation.",
	),
	credential: phrase(
		"The run could not load your Claude API key. Check it in Settings → AI subscriptions, or choose another model for this conversation.",
	),
};
const CLAUDE_KEY_NOT_ACCEPTED = phrase(
	"Claude did not accept your API key. The work waits a few minutes and then tries again by itself.",
);
const CLAUDE_KEY_DEAD = phrase(
	"Your Claude API key no longer works. The work waits until {time}. Add a new key in Settings → AI subscriptions, and it goes on.",
);
const CLAUDE_ACCOUNT_NOT_ACCEPTED = phrase(
	"Claude did not accept the account that pays for this work. The work waits a few minutes and then tries again by itself.",
);
const ROUTINE_LOGIN_CHANGED = phrase(
	"This waited for the login that paid for it. Another login pays for this work now, so this run ended and the next one starts on the new login.",
);
const CLAUDE_LOGIN_ENDED = phrase(
	"The Claude login that paid for this work is no longer signed in, so the work stopped. Sign in to Claude in Settings → AI subscriptions, or choose another model for this conversation.",
);

const CLAUDE_LOGIN_ENDED_FOR_OTHERS = phrase(
	"The Claude account that paid for this work no longer pays for it, so the work stopped. The member whose account it was can look at it in Settings → AI subscriptions.",
);

const CLAUDE_REASONS: Partial<Record<RunFailureKind, string>> = {
	rate_limited: phrase("Claude turned this run away because too many requests came at once. The login is fine."),
	sign_in_refused: phrase(
		"Claude no longer accepts this login's sign-in, so the work stopped. Sign in again in Settings → AI subscriptions.",
	),
	provider_refused: phrase(
		"Claude refused or could not answer this run's request. Check the login that pays for it in Settings → AI subscriptions, or choose another model for this conversation.",
	),
	login_unavailable: phrase(
		"The run could not load the Claude login that pays for it. Check that login in Settings → AI subscriptions, or choose another model for this conversation.",
	),
	credential: phrase("Your Claude login needs to be connected again in Settings → AI subscriptions."),
};

const CLAUDE_REASONS_FOR_OTHERS: Partial<Record<RunFailureKind, string>> = {
	sign_in_refused: phrase(
		"Claude no longer accepts the account that pays for this run, so the work stopped. The member whose account it is can look at it in Settings → AI subscriptions.",
	),
	provider_refused: phrase(
		"Claude refused or could not answer this run's request. The member whose account pays for it can look at it in Settings → AI subscriptions.",
	),
	login_unavailable: REASONS_FOR_OTHERS.login_unavailable!,
	credential: REASONS_FOR_OTHERS.login_unavailable!,
};

export function claudeLoginEnded(run: { readonly loginEnded?: boolean; readonly lastError?: string }): boolean {
	return run.loginEnded === true || /provider connection was revoked/i.test(run.lastError ?? "");
}

/** What the web knows of the login that paid for a failed run (SessionExecutionView.payer): whether it is the reading
 * member's own, and when its usage limit resets. */
export interface RunPayer {
	own?: boolean;
	provider?: RunProvider;
	claudeKey?: ClaudeKeyPayer;
	/** Said only for a usage limit, and only while it is ahead. */
	resetsAt?: string;
	/** The card offers the member whose own login paid their other logins that can pay now ("Continue with …"). */
	continuable?: boolean;
	/** For anyone else: the name of the member whose login paid, the only one who can continue the work on another
	 * login of theirs. */
	payerName?: string;
}

/** Where OpenAI sends a member to manage their ChatGPT plan's usage (Sign in with ChatGPT UI guidelines). */
export const MANAGE_USAGE_URL = "https://chatgpt.com/settings/usage";

/** A member's own ChatGPT plan reached its usage limit: OpenAI's words, with ChatGPT named. */
export function planUsageLimitReason(): string {
	return t("ChatGPT · Usage limit reached. Review your plan or this app's limit in ChatGPT settings.");
}

/** "Manage usage": opens the member's ChatGPT usage settings in a new tab. */
export function manageUsageLink(): HTMLElement {
	const link = h(
		"a",
		{ class: "btn btn-small", href: MANAGE_USAGE_URL, target: "_blank", rel: "noopener noreferrer" },
		t("Manage usage"),
	);
	link.dataset.action = "manage-usage";
	return link;
}

/** Why a run stopped, in the member's words. What it asks of the paying login's member is said to that member only
 * (`payer.own`); anyone else reads who can act. */
export function runFailureReason(
	lastError: string | undefined,
	jobStatus: "failed" | "cancelled",
	usageLimit?: boolean,
	payer: RunPayer = {},
	rateLimited?: boolean,
	ownMessage?: boolean,
	signInRefused?: boolean,
	stopped: { readonly outage?: boolean; readonly loginEnded?: boolean } = {},
): string {
	const kind = classifyRunFailure(lastError, jobStatus, usageLimit, rateLimited, signInRefused);
	const claude = payer.provider === "anthropic";
	const key = claude && payer.own === true ? payer.claudeKey : undefined;
	if ((lastError ?? "").includes("[code=CLAUDE_SIGN_IN_PASSED_BY]"))
		return t(key ? CLAUDE_KEY_PASSED_BY : CLAUDE_PASSED_BY);
	if ((lastError ?? "").includes("[code=ROUTINE_LOGIN_CHANGED]")) return t(ROUTINE_LOGIN_CHANGED);
	if (key && stopped.loginEnded) return t(CLAUDE_KEY_ENDED);
	if (claude && stopped.loginEnded) return t(payer.own === true ? CLAUDE_LOGIN_ENDED : CLAUDE_LOGIN_ENDED_FOR_OTHERS);
	if (claude && stopped.outage && !usageLimit && !rateLimited && !signInRefused) return t(CLAUDE_OUTAGE);
	if (kind === "rate_limited" && ownMessage === true)
		return t(claude ? CLAUDE_MESSAGE_RATE_LIMITED : MESSAGE_RATE_LIMITED);
	if (key && kind === "usage_limit")
		return `${claudeHold(key.holdReason, undefined).title} ${t("The work stopped. Look at your key in Settings → AI subscriptions, then start it again.")}`;
	if (key && CLAUDE_KEY_REASONS[kind]) return t(CLAUDE_KEY_REASONS[kind]);
	const resetsAt = payer.resetsAt;
	const time = kind === "usage_limit" && resetsAt && Date.parse(resetsAt) > Date.now() ? fmtTime(resetsAt) : undefined;
	// The work never moves by itself. The member whose own login paid may continue it with another login of theirs that
	// can pay now (the card's "Continue with …"); anyone else reads who can.
	if (kind === "usage_limit" && payer.own === true && payer.continuable === true)
		return time
			? t(
					"The model account paying for this work reached its usage limit, so the work stopped. It can run again when the limit resets ({time}), or you can continue it now with another of your logins.",
					{ time },
				)
			: t(
					"The model account paying for this work reached its usage limit, so the work stopped. It can run again once the limit resets, or you can continue it now with another of your logins.",
				);
	if (kind === "usage_limit" && payer.own !== true && payer.payerName)
		return t(
			"The model account paying for this work reached its usage limit, so the work stopped. It can run again once the limit resets. Only {name} can continue it now with another of their logins.",
			{ name: payer.payerName },
		);
	if (time)
		return t(
			"The model account paying for this work reached its usage limit, so the work stopped. It does not move to another account. It can run again when the limit resets ({time}).",
			{ time },
		);
	const claudeReason = claude
		? ((payer.own === true ? undefined : CLAUDE_REASONS_FOR_OTHERS[kind]) ?? CLAUDE_REASONS[kind])
		: undefined;
	return t(claudeReason ?? (payer.own === true ? undefined : REASONS_FOR_OTHERS[kind]) ?? REASONS[kind]);
}

export function runWaitingReason(
	until: string,
	payer: RunPayer = {},
	rateLimited?: boolean,
	signInRefused?: boolean,
	needsSignIn?: boolean,
): string {
	const claude = payer.provider === "anthropic";
	const key = claude && payer.own === true ? payer.claudeKey : undefined;
	if (key && needsSignIn === true) return t(CLAUDE_KEY_DEAD, { time: fmtTime(until) });
	if (key && signInRefused === true) return t(CLAUDE_KEY_NOT_ACCEPTED);
	if (key && rateLimited !== true) return claudeHoldText(key.holdReason, until);
	if (claude && needsSignIn === true)
		return t(payer.own === true ? CLAUDE_NEEDS_SIGN_IN : CLAUDE_NEEDS_SIGN_IN_FOR_OTHERS, { time: fmtTime(until) });
	if (signInRefused === true)
		return t(claude ? (payer.own === true ? CLAUDE_SIGN_IN_WAIT : CLAUDE_ACCOUNT_NOT_ACCEPTED) : SIGN_IN_WAIT);
	if (rateLimited === true) return t(claude ? CLAUDE_RATE_LIMIT_WAIT : RATE_LIMIT_WAIT);
	const time = fmtTime(until);
	if (payer.own === true && payer.continuable === true)
		return t(
			"The model account paying for this work reached its usage limit. The work waits and goes on by itself when the limit resets ({time}), or you can continue it now with another of your logins.",
			{ time },
		);
	if (payer.own !== true && payer.payerName)
		return t(
			"The model account paying for this work reached its usage limit. The work waits and goes on by itself when the limit resets ({time}). Only {name} can continue it now with another of their logins.",
			{ time, name: payer.payerName },
		);
	return t(
		"The model account paying for this work reached its usage limit. The work waits and goes on by itself when the limit resets ({time}).",
		{ time },
	);
}

const MESSAGE_RATE_LIMITED = phrase(
	"Your message didn't go through: ChatGPT got too many requests at once. The login is fine.",
);

const RATE_LIMIT_WAIT = phrase(
	"ChatGPT is busy with too many requests at once. This work waits a few minutes and then tries again by itself. The login is fine.",
);

const SIGN_IN_WAIT = phrase(
	"ChatGPT did not accept this login's sign-in. Qorpera is renewing it, and the work tries again by itself in a few minutes.",
);

const CLAUDE_MESSAGE_RATE_LIMITED = phrase(
	"Your message didn't go through: Claude got too many requests at once. The login is fine.",
);

const CLAUDE_RATE_LIMIT_WAIT = phrase(
	"Claude is busy with too many requests at once. This work waits a few minutes and then tries again by itself. The login is fine.",
);

const CLAUDE_SIGN_IN_WAIT = phrase(
	"Claude did not accept this login's sign-in. The work waits a few minutes and then tries again by itself.",
);

const CLAUDE_NEEDS_SIGN_IN = phrase(
	"Claude no longer accepts the login that pays for this work. The work waits until {time}. Sign in again with the same account in Settings → AI subscriptions, and it goes on.",
);

const CLAUDE_NEEDS_SIGN_IN_FOR_OTHERS = phrase(
	"Claude no longer accepts the account that pays for this work. The work waits until {time}. It goes on when the member whose account it is fixes it in Settings → AI subscriptions.",
);

// The coding executor's own words for a turn that ended with no coding_finish or
// coding_ask, or that was stopped (runner-orchestrator coding-executor.ts). Any
// other failure it reports carries the run's last error after its own prefix.
const CODING_TURN_ENDED = "The coding turn ended without a submission.";
const CODING_TURN_STOPPED = "The coding turn was stopped before it finished.";

const CODING_REASONS: Record<RunFailureKind, string> = {
	claude_organisation: CLAUDE_ORGANISATION,
	claude_key_model: CLAUDE_KEY_MODEL,
	claude_model_not_allowed: CLAUDE_MODEL_NOT_ALLOWED,
	no_submission: phrase(
		"The session's last turn ended without saving its work or asking a question. The workspace is kept; a follow-up continues it.",
	),
	// Cut off an hour after the company ran out of computer hours (20260928259270).
	computer_hours: phrase(
		"The company ran out of computer hours. The workspace is kept; a follow-up continues once hours are added.",
	),
	usage_limit: phrase(
		"The model account paying for this session reached its usage limit. The workspace is kept; a follow-up waits and goes on by itself once the limit resets.",
	),
	rate_limited: phrase(
		"ChatGPT turned the session's request away because too many requests came at once. The login is fine. The workspace is kept; a follow-up continues it.",
	),
	sign_in_refused: phrase(
		"ChatGPT no longer accepts the sign-in of the login that pays for this session. Sign in again in Settings → AI subscriptions. The workspace is kept; a follow-up continues it.",
	),
	provider_refused: phrase(
		"ChatGPT refused or could not answer the session's request. The ChatGPT subscription behind it may have ended. Check the login that pays for it in Settings → AI subscriptions. The workspace is kept; a follow-up continues it.",
	),
	gemini_cap: phrase(
		"Your monthly Gemini spend cap was reached. Raise the cap in Settings → AI subscriptions. The workspace is kept; a follow-up continues it.",
	),
	gemini_billing: phrase(
		"Google reported that billing or credits are not active for the Gemini API key. Check Google AI Studio. The workspace is kept; a follow-up continues it.",
	),
	gemini_quota: phrase(
		"Google turned this Gemini request away due to a quota or rate limit. The workspace is kept; a follow-up continues it.",
	),
	gemini_key: phrase(
		"Google rejected the Gemini API key. Replace the key in Settings → AI subscriptions. The workspace is kept; a follow-up continues it.",
	),
	gemini_outage: phrase(
		"Google's Gemini service had a temporary server error while the session worked. The workspace is kept; a follow-up continues it.",
	),
	gemini_rejected: phrase(
		"Google's Gemini service rejected the session's request. The workspace is kept; a follow-up continues it.",
	),
	connection: phrase(
		"The session lost its connection while it was working. The workspace is kept; a follow-up continues it.",
	),
	login_unavailable: phrase(
		"The session could not load the login that pays for it. Check that login in Settings → AI subscriptions. The workspace is kept; a follow-up continues it.",
	),
	credential: phrase(
		"The model account needs to be connected again. The workspace is kept; a follow-up continues it once the account is connected.",
	),
	dispatch: phrase("No computer could be started for the session. The workspace is kept; a follow-up tries again."),
	completion_refused: phrase(
		"The session ended before all of its work was saved. The workspace is kept; a follow-up continues it.",
	),
	lost: phrase("Qorpera lost contact with this session. The workspace is kept; a follow-up starts it again."),
	step_timeout: phrase(
		"One of the session's steps got no answer in time. The workspace is kept; a follow-up continues it.",
	),
	timeout: phrase("The session took too long and was stopped. The workspace is kept; a follow-up continues it."),
	bridge: phrase(
		"Something on Qorpera's side refused one of the session's steps. The workspace is kept; a follow-up continues it.",
	),
	// A coding session never ends its turn this way; its words are the refused step's.
	no_reply: phrase(
		"Something on Qorpera's side refused one of the session's steps. The workspace is kept; a follow-up continues it.",
	),
	cancelled: phrase("The session was stopped before it finished. The workspace is kept; a follow-up continues it."),
	other: phrase("The session stopped because of an internal error. The workspace is kept; a follow-up continues it."),
};

/** The same, for a member who does not own the session, whose owner's login pays for it, or when the web cannot tell. */
const CODING_REASONS_FOR_OTHERS: Partial<Record<RunFailureKind, string>> = {
	provider_refused: phrase(
		"ChatGPT refused or could not answer the session's request. The ChatGPT subscription behind it may have ended. The member whose login pays for it can check that login in Settings → AI subscriptions. The workspace is kept; a follow-up continues it.",
	),
	login_unavailable: phrase(
		"The session could not load the login that pays for it. The member whose login it is can check it in Settings → AI subscriptions. The workspace is kept; a follow-up continues it.",
	),
};

const CODING_PROVIDER_OUTAGE = phrase(
	"ChatGPT was overloaded or had a server error while the session worked. This is usually brief, and the login is fine. The workspace is kept; a follow-up continues it.",
);

const CLAUDE_CODING_SIGNED_OUT = phrase(
	"Claude no longer accepts the sign-in of the login that pays for this session. Sign in again in Settings → AI subscriptions. The workspace is kept; a follow-up continues it.",
);

const CLAUDE_CODING_SIGNED_OUT_FOR_OTHERS = phrase(
	"Claude no longer accepts the account that pays for this session. The member whose account it is can look at it in Settings → AI subscriptions. The workspace is kept; a follow-up continues it.",
);

const CLAUDE_CODING_KEY_DEAD = phrase(
	"Claude no longer accepts your API key. Add a new one in Settings → AI subscriptions. The workspace is kept; a follow-up continues it.",
);

const CLAUDE_CODING_KEY_REFUSED = phrase(
	"Claude refused or could not answer the session's request. Check at Anthropic what your API key may use. The workspace is kept; a follow-up continues it.",
);

const CLAUDE_CODING_RATE_LIMITED = phrase(
	"The Claude account paying for this session reached its usage limit. The workspace is kept; try a follow-up once the limit resets.",
);

const CLAUDE_CODING_NOT_OPEN = phrase(
	"Claude is not enabled for your account in this company. Ask an owner or admin to enable it, or choose another default model in Settings → AI subscriptions. The workspace is kept; a follow-up continues it.",
);

const CLAUDE_CODING_NOT_OPEN_FOR_OTHERS = phrase(
	"Claude is not enabled for the session owner in this company. An owner or admin can enable it, or they can choose another default model in Settings → AI subscriptions. The workspace is kept; a follow-up continues it.",
);

const CLAUDE_CODING_OUTPUT_LIMIT = phrase(
	"The session's output grew too large for one turn. The workspace is kept; a follow-up continues it.",
);

const CLAUDE_CODING_DECLINED = phrase(
	"Claude's safety rules stopped this request. The files are kept. Word the task differently, or choose another model.",
);

const CLAUDE_CODING_BUSY = phrase(
	"Claude turned the session's request away because too many requests came at once. The login is fine. The workspace is kept; a follow-up continues it.",
);

const CLAUDE_CODING_REFUSED = phrase(
	"Claude refused or could not answer the session's request. Check the login that pays for it in Settings → AI subscriptions. The workspace is kept; a follow-up continues it.",
);

const CLAUDE_CODING_REFUSED_FOR_OTHERS = phrase(
	"Claude refused or could not answer the session's request. The member whose account pays for it can look at it in Settings → AI subscriptions. The workspace is kept; a follow-up continues it.",
);

const CLAUDE_CODING_OUTAGE = phrase(
	"Claude had too much to do or a server error while the session worked. This is usually brief, and the login is fine. The workspace is kept; a follow-up continues it.",
);

function codingClaudeKindReason(kind: RunFailureKind, mine: boolean): string | undefined {
	switch (kind) {
		case "rate_limited":
			return CLAUDE_CODING_BUSY;
		case "sign_in_refused":
			return mine ? CLAUDE_CODING_SIGNED_OUT : CLAUDE_CODING_SIGNED_OUT_FOR_OTHERS;
		case "provider_refused":
			return mine ? CLAUDE_CODING_REFUSED : CLAUDE_CODING_REFUSED_FOR_OTHERS;
	}
	return undefined;
}

function codingClaudeReason(code: string | undefined, mine: boolean): string | undefined {
	switch (code) {
		case "CODING_CLAUDE_SIGNED_OUT":
			return mine ? CLAUDE_CODING_SIGNED_OUT : CLAUDE_CODING_SIGNED_OUT_FOR_OTHERS;
		case "CODING_CLAUDE_RATE_LIMITED":
			return CLAUDE_CODING_RATE_LIMITED;
		case "CODING_CLAUDE_BUSY":
			return CLAUDE_CODING_BUSY;
		case "CODING_CLAUDE_UNAVAILABLE":
			return CLAUDE_CODING_OUTAGE;
		case "CODING_CLAUDE_LOGIN_UNAVAILABLE":
			return (mine ? undefined : CODING_REASONS_FOR_OTHERS.login_unavailable) ?? CODING_REASONS.login_unavailable;
		case "CODING_CLAUDE_NOT_OPEN":
			return mine ? CLAUDE_CODING_NOT_OPEN : CLAUDE_CODING_NOT_OPEN_FOR_OTHERS;
		case "CODING_CLAUDE_ORGANISATION_SETTINGS":
			return mine ? CLAUDE_ORGANISATION : CLAUDE_ORGANISATION_FOR_OTHERS;
		case "CODING_CLAUDE_KEY_NO_ACCESS":
			return mine ? CLAUDE_KEY_MODEL : CLAUDE_KEY_MODEL_FOR_OTHERS;
		case "CODING_CLAUDE_MODEL_NOT_ALLOWED":
			return mine ? CLAUDE_MODEL_NOT_ALLOWED : CLAUDE_MODEL_NOT_ALLOWED_FOR_OTHERS;
		case "CODING_CLAUDE_OUTPUT_LIMIT":
			return CLAUDE_CODING_OUTPUT_LIMIT;
		case "CODING_CLAUDE_DECLINED":
			return CLAUDE_CODING_DECLINED;
	}
	return undefined;
}

/** A change to code kept in Qorpera that did not go in for its checks (own code storage, step 3): the executor's codes,
 * which the cloud keeps as the failed turn's code. The executor's own words name the check, its command and the end of
 * its output, for the agents; a founder reads only that nothing was saved, and whether the change or Qorpera stopped
 * it. The session's owning agent follows up by itself, so nothing is asked of the founder. */
const CODING_CHECKS_FAILED = phrase("Not saved yet: the change did not pass its tests, so the code is as it was.");
const CODING_CHECKS_NOT_RUN = phrase("Not saved yet: Qorpera could not test the change just now. Nothing was lost.");

function codingChecksReason(code: string | undefined): string | undefined {
	switch (code) {
		// A check failed, or the checks file is gone or broken, or the site the checks built cannot go out (step 4: no
		// index.html, over the limits, a secret in it): the change's own doing.
		case "CODING_CHECKS_FAILED":
		case "CODING_CHECKS_REFUSED":
		case "CODING_CHECKS_SITE_REFUSED":
			return CODING_CHECKS_FAILED;
		// The checks could not run, or main moved twice while they ran: never the code's fault.
		case "CODING_CHECKS_DID_NOT_RUN":
		case "CODING_CHECKS_MAIN_MOVED":
			return CODING_CHECKS_NOT_RUN;
	}
	return undefined;
}

/** A session whose workspace could not be made for the names of the files it would hold, or for a file too large (own
 * code storage, the import's follow-ups, part N): the code host's codes, which the cloud keeps as the failed turn's
 * code, or at the end of the executor's summary. That summary is the agent's (the paths, the session's branch, git);
 * a member reads only that the session could not start, that trying again will not help, and that the agent knows what
 * to do. The code decides before any word of the summary is read, since the summary names the refused paths. */
const CODING_NAMES_REFUSED = phrase(
	"The session could not start: the code holds file names that Qorpera cannot keep. Trying again will not help. The agent knows what to do next.",
);
const CODING_FILE_TOO_LARGE = phrase(
	"The session could not start: the code holds a file that is too large for Qorpera to keep. Trying again will not help. The agent knows what to do next.",
);
/** A change the code host refused at its landing for the same reasons (migration 20260930743000): the turn ran, and its
 * change was not saved. The executor's own codes for it (CODING_LAND_*), not the code host's, tell the two apart; the
 * agent's words say what to rename or take out. */
const CODING_LAND_NAMES_REFUSED = phrase(
	"The change was not saved: it holds file names that Qorpera cannot keep. The agent has been told to rename them and try again.",
);
const CODING_LAND_FILE_TOO_LARGE = phrase(
	"The change was not saved: it holds a file that is too large for Qorpera to keep. The agent has been told to take it out and try again.",
);

function codingNamesReason(code: string | undefined): string | undefined {
	switch (code) {
		case "CODE_HOST_NAMES_FOLDER_REFUSES":
		case "CODE_HOST_NAMES_NOT_UTF8":
		case "CODE_HOST_NAMES_NOT_NFC":
		case "CODE_HOST_NAMES_DIFFER_BY_CASE":
			return CODING_NAMES_REFUSED;
		case "CODE_HOST_FILE_TOO_LARGE":
			return CODING_FILE_TOO_LARGE;
		case "CODING_LAND_NAMES_REFUSED":
			return CODING_LAND_NAMES_REFUSED;
		case "CODING_LAND_FILE_TOO_LARGE":
			return CODING_LAND_FILE_TOO_LARGE;
	}
	return undefined;
}

/** What the kernel tells about a coding turn that stopped at its login's usage limit (20260929993000). */
export interface CodingUsageLimit {
	usageLimit?: boolean;
	paidByChatgptPlan?: boolean;
	/** The member reading it owns the session, so the plan (the login that pays) is theirs. */
	mine?: boolean;
	claude?: boolean;
	claudeKey?: ClaudeKeyPayer;
}

/** Why a coding session's turn failed, in the member's words, and that its
 * workspace is kept. The reason is the kernel's "executor-lease-expired" or the
 * executor's summary, which carries the run's last error and its fixed code;
 * both name machinery, so neither is ever shown as it is. A turn the kernel says
 * stopped at a usage limit is told as one, in OpenAI's words for the owner's plan;
 * a change that did not go in for its checks says only that it was not saved, a
 * session whose workspace was refused for its files only that it could not start,
 * and a landing refused for them only that the change was not saved. */
export function codingFailureReason(reason: string | undefined, limit: CodingUsageLimit = {}, code?: string): string {
	const mine = limit.mine === true;
	const key = mine ? limit.claudeKey : undefined;
	if (key && limit.usageLimit === true)
		return `${claudeHoldText(key.holdReason, undefined)} ${t("The workspace is kept; a follow-up continues it.")}`;
	if (limit.usageLimit === true)
		return limit.paidByChatgptPlan === true && mine
			? `${planUsageLimitReason()} ${t("The workspace is kept; a follow-up continues it.")}`
			: t(CODING_REASONS.usage_limit);
	if (code === "provider_outage") return t(limit.claude ? CLAUDE_CODING_OUTAGE : CODING_PROVIDER_OUTAGE);
	const claudeCode =
		codingClaudeReason(code, mine) ??
		codingClaudeReason(reason?.match(/\[code=(CODING_CLAUDE_[A-Z_]{1,40})\]\s*$/)?.[1], mine);
	if (key && claudeCode === CLAUDE_CODING_SIGNED_OUT) return t(CLAUDE_CODING_KEY_DEAD);
	if (key && claudeCode === CLAUDE_CODING_REFUSED) return t(CLAUDE_CODING_KEY_REFUSED);
	if (claudeCode) return t(claudeCode);
	const checks =
		codingChecksReason(code) ?? codingChecksReason(reason?.match(/\[code=(CODING_CHECKS_[A-Z_]{1,40})\]\s*$/)?.[1]);
	if (checks) return t(checks);
	const names =
		codingNamesReason(code) ??
		codingNamesReason(reason?.match(/\[code=((?:CODE_HOST|CODING_LAND)_[A-Z0-9_]{1,40})\]\s*$/)?.[1]);
	if (names) return t(names);
	const byCode =
		code !== undefined && /^[A-Z0-9_]{1,42}(?::[A-Z0-9_]{1,42})?$/.test(code) && !reason?.includes("[code=");
	if (byCode) reason = ` [code=${code}]`;
	if (reason === "company-works-in-threads")
		return t(
			"This company works in threads now, so this session does not go on. Tell the thread the work belongs to. What was made here is kept.",
		);
	if (reason === "executor-lease-expired") return t(CODING_REASONS.lost);
	if (reason === CODING_TURN_ENDED || reason?.includes("[code=CODING_TURN_ENDED_WITHOUT_SUBMISSION]"))
		return t(CODING_REASONS.no_submission);
	const classified = classifyRunFailure(reason, reason === CODING_TURN_STOPPED ? "cancelled" : "failed");
	const kind = byCode && classified === "other" ? "bridge" : classified;
	if (key && kind === "sign_in_refused") return t(CLAUDE_CODING_KEY_DEAD);
	if (key && kind === "provider_refused") return t(CLAUDE_CODING_KEY_REFUSED);
	return t(
		(limit.claude ? codingClaudeKindReason(kind, mine) : undefined) ??
			(mine ? undefined : CODING_REASONS_FOR_OTHERS[kind]) ??
			CODING_REASONS[kind],
	);
}

/** Whether the run was interrupted rather than refused: Qorpera lost contact with
 * it, a step got no answer in time or lost its connection, it was stopped for time,
 * cancelled, never got a computer, or the agent finished its turn without sending its
 * answer. Those are worth trying again as they are.
 * A reached usage limit, a disconnected account, a login ChatGPT refused or that
 * could not be loaded, or a company out of computer hours need someone to act
 * first, so their card offers Dismiss only and says what to do.
 * A refused completion keeps the Try again it had when it read as lost contact: the
 * card still hides it while the run's save is unsettled (canRetryFailedRun), and
 * its reason says a person checks that save first. */
export function runFailureInterrupted(
	lastError: string | undefined,
	jobStatus: "failed" | "cancelled",
	usageLimit?: boolean,
	rateLimited?: boolean,
	signInRefused?: boolean,
	claudeStopped?: boolean,
): boolean {
	if (claudeStopped === true && !usageLimit && !signInRefused) return true;
	const kind = classifyRunFailure(lastError, jobStatus, usageLimit, rateLimited, signInRefused);
	return (
		kind === "lost" ||
		kind === "rate_limited" ||
		kind === "gemini_quota" ||
		kind === "gemini_outage" ||
		kind === "completion_refused" ||
		kind === "step_timeout" ||
		kind === "connection" ||
		kind === "timeout" ||
		kind === "dispatch" ||
		kind === "no_reply" ||
		kind === "no_submission" ||
		kind === "cancelled"
	);
}

export interface RunFailureCard {
	/** Who did not answer, e.g. "Yang Tang did not finish this run". */
	title: string;
	reason?: string;
	/** Absent when this run cannot be tried again (or the cloud cannot do it yet). */
	retry?: () => void;
	retrying?: boolean;
	/** What went wrong with the last Try again. */
	retryError?: string;
	/** Absent for a run that waits rather than failed: there is nothing to dismiss. */
	dismiss?: () => void;
	/** A link that replaces Try again, e.g. "Review" for a run that left a proposal. */
	action?: HTMLElement;
	/** A run that stopped at its usage limit, for the member whose own login paid: their other logins that can pay now,
	 * each a "Continue with …" button. Nothing goes on until they pick one. */
	continueWith?: RunFailureContinue;
}

export interface RunFailureContinue {
	logins: readonly { connectionId: string; account: string }[];
	choose: (connectionId: string) => void;
	/** The login being continued with now. */
	continuing?: string;
	/** No pick now: a read of the logins or a message is on its way. */
	waiting?: boolean;
	/** What the last pick left to say: that it failed, or that the member's own message continues the work. */
	note?: string;
}

/** A failed run, shown as one quiet line right above the composer, in the same
 * band and shape as a company notice, with Dismiss and, for an interrupted run,
 * Try again. Dismissing is durable: the run stops counting against the agent. A run
 * waiting at its login's usage limit takes the same line with no Dismiss. */
export function runFailureCard(card: RunFailureCard): HTMLElement {
	const busy = card.retrying === true;
	const guarded = (action: () => void) => (event: MouseEvent) => {
		if (!busy && event.detail < 2) action();
	};
	const primary =
		card.action ??
		(card.retry
			? button(
					busy ? t("Trying again…") : t("Try again"),
					guarded(() => card.retry?.()),
					{ small: true },
				)
			: null);
	if (primary instanceof HTMLButtonElement && !card.action) {
		primary.classList.add("run-failure-primary");
		primary.dataset.action = "retry-run";
		if (busy) primary.setAttribute("aria-disabled", "true");
	}
	const onDismiss = card.dismiss;
	const dismiss = onDismiss ? button(t("Dismiss"), guarded(onDismiss), { small: true }) : null;
	if (dismiss) {
		dismiss.classList.add("run-failure-secondary");
		dismiss.dataset.action = "dismiss-run";
		if (busy) dismiss.setAttribute("aria-disabled", "true");
	}
	const offer = card.continueWith;
	const held = offer !== undefined && (offer.continuing !== undefined || offer.waiting === true);
	const logins = (offer?.logins ?? []).map((login) => {
		const choose = button(
			offer?.continuing === login.connectionId
				? t("Continuing…")
				: t("Continue with {account}", { account: login.account }),
			(event: MouseEvent) => {
				if (!held && event.detail < 2) offer?.choose(login.connectionId);
			},
			{ small: true },
		);
		choose.classList.add("run-failure-continue");
		choose.dataset.action = "continue-run";
		choose.dataset.connectionId = login.connectionId;
		if (held) choose.setAttribute("aria-disabled", "true");
		return choose;
	});
	return h(
		"div",
		{
			class: "run-failure",
			role: "group",
			"aria-label": card.title,
			onkeydown: (event: KeyboardEvent) => {
				if (!onDismiss || !matchesKey(event, "dismiss")) return;
				event.preventDefault();
				event.stopPropagation();
				if (!busy) onDismiss();
			},
		},
		h(
			"div",
			{ class: logins.length ? "run-failure-card has-logins" : "run-failure-card" },
			h(
				"p",
				{ class: "run-failure-text" },
				h("strong", { class: "run-failure-title", role: "alert" }, card.title),
				card.reason ? " " : null,
				card.reason ? h("span", { class: "run-failure-reason" }, card.reason) : null,
				card.retryError ? " " : null,
				card.retryError ? h("span", { class: "run-failure-error", role: "alert" }, card.retryError) : null,
				offer?.note ? " " : null,
				offer?.note ? h("span", { class: "run-failure-note", role: "status" }, offer.note) : null,
			),
			h("div", { class: "run-failure-actions" }, primary, ...logins, dismiss),
		),
	);
}
