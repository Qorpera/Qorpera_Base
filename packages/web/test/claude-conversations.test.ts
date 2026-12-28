// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompanyController } from "../src/app/company.ts";
import { OpenQuestions } from "../src/app/open-questions.ts";
import { createConversationStarter } from "../src/app/start-conversation.ts";
import { tellAgent } from "../src/app/tell-agent.ts";
import { ConversationView } from "../src/app/views/conversation.ts";
import { ClaudeKeyInTextError, CloudRpcError, claudeRefusal, translateCloudErrors } from "../src/cloud/client.ts";
import type { InteractionRequest } from "../src/cloud/interactions.ts";
import type { WebClaudeLogin, WebNativeSubscription } from "../src/cloud/native-subscription.ts";
import { asOpenCards } from "../src/cloud/open-decisions.ts";
import { parseRunRecovery, parseStaffExecutionActivity } from "../src/cloud/parse.ts";
import { CLAUDE_PAYER, type SessionClaude } from "../src/cloud/payer.ts";
import type { SessionInputWriter } from "../src/cloud/session-input.ts";
import type { SessionModel, SessionModelSelection } from "../src/cloud/session-model.ts";
import type { HostedRunRecovery, HostedSession, HostedStaffExecutionActivity } from "../src/cloud/types.ts";
import { fmtDate, fmtTime } from "../src/ui/dom.ts";
import { setLanguagePreference, t, untranslated } from "../src/ui/preferences.ts";
import { fixture, id, profileA, session, settle, staff, team, timestamp, userA, userB } from "./fixtures.ts";
import { folderFake } from "./folder-fake.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	document.body.replaceChildren();
	setLanguagePreference("system");
	translateCloudErrors((source) => source);
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const READY: SessionClaude = { runs: true, state: "ready", email: "me@example.com" };
const RESET = "2099-01-01T00:00:00.000Z";
const REFUSAL =
	"Claude can't answer you here right now. Sign in to Claude in Settings → AI subscriptions, or choose another model for this conversation.";
const CONNECT = "Connect a model account in Settings → AI subscriptions to send messages.";
const refused = (rpc = "qorpera_post_company_room_message") =>
	new CloudRpcError(rpc, { code: "QRC04", message: "Words of the server" }, 409);
const thread: HostedSession = {
	...session,
	staffAgentId: staff.id,
	executionScope: { roomId: id(130), agentThread: true },
};

function chatgpt(options: { usedUp?: boolean; refused?: boolean } = {}) {
	return {
		computeIdentity: {
			computeIdentityId: id(80),
			ownershipKind: "member" as const,
			ownerUserId: userA.id,
			displayName: "My compute",
			templateKey: "member",
			templateVersion: "1",
			capabilities: ["agent_turn"],
			policy: {},
			status: "active" as const,
			createdAt: timestamp,
			updatedAt: timestamp,
		},
		connections: [
			{
				connectionId: id(90),
				clientConnectionId: id(190),
				connectionVersion: 1,
				provider: "openai",
				nativeHarness: "codex-cli" as const,
				authorizationState: "active" as const,
				maxNativeConcurrency: 1,
				billingSource: "subscription",
				consentVersion: "1",
				consentedAt: timestamp,
				connectionStatus: "active" as const,
				sponsorBindingId: id(100),
				sponsorVersion: 1,
				providerAccountEmail: "gpt@example.com",
				...(options.usedUp ? { usageLimitResetAt: RESET } : {}),
				...(options.refused ? { loginStatus: "needs_sign_in" as const } : {}),
				policy: {
					implementationStatus: "supported" as const,
					enablementStatus: "enabled" as const,
					policyVersion: 1,
				},
			},
		],
	};
}
const NO_CHATGPT = { connections: [] };

function claudeLogin(n: number, more: Partial<WebClaudeLogin> = {}): WebClaudeLogin {
	return {
		loginId: id(n),
		clientConnectionId: id(n + 100),
		createdAt: timestamp,
		providerAccountEmail: `claude${n}@example.com`,
		...more,
	};
}

async function open(
	options: {
		claude?: SessionClaude;
		connections?: ReturnType<typeof chatgpt> | typeof NO_CHATGPT;
		logins?: WebClaudeLogin[];
		keyClosed?: boolean;
		write?: SessionInputWriter;
		opus?: string;
	} = {},
) {
	const f = fixture();
	const opus = options.opus ?? "claude-opus-5-6";
	const state = { claude: options.claude, logins: options.logins ?? [], modelId: opus, version: 0 };
	const write = vi.fn<SessionInputWriter>(options.write ?? (async () => ({ inputId: id(120) })));
	const company = new CompanyController(f.api, profileA, userA.id, write);
	const load = vi.spyOn(company, "loadConversation").mockResolvedValue();
	vi.spyOn(company, "refreshActivity").mockResolvedValue();
	company.store.set({ team, staff: [staff], sessions: [thread], loading: false });
	const model = (): SessionModel => ({
		sessionId: session.sessionId,
		modelId: state.modelId,
		reasoningEffort: "high",
		models: ["gpt-6.3-astra", opus],
		...(state.claude ? { claude: state.claude } : {}),
		version: state.version,
	});
	const read = vi.fn(async () => model());
	const set = vi.fn(async (_session: string, selection: SessionModelSelection): Promise<SessionModel> => {
		state.modelId = selection.modelId ?? state.modelId;
		state.version += 1;
		const { claude: _, ...value } = model();
		return value;
	});
	const native = {
		onboardingAvailable: false,
		beginProviderLogin: vi.fn(),
		listConnections: vi.fn(async () => structuredClone(options.connections ?? NO_CHATGPT)),
		selectSessionAccount: vi.fn(async () => (options.connections ?? NO_CHATGPT).connections[0]?.connectionId),
		listClaudeLogins: vi.fn(async () => ({
			signInOpen: true,
			...(options.keyClosed ? {} : { keyOpen: true }),
			logins: structuredClone(state.logins),
		})),
		useClaude: vi.fn(async (loginId: string) => {
			state.logins = state.logins.map((login) => ({ ...login, inUse: login.loginId === loginId }));
		}),
		requestSessionTurn: vi.fn(),
		createMemberSponsor: vi.fn(),
		revokeConnection: vi.fn(),
	} as unknown as WebNativeSubscription;
	const view = new ConversationView(company, session.sessionId, {
		nativeSubscription: native,
		sessionModel: { read, set },
		sendMessage: (sessionId, text, signal) => company.sendPrompt(sessionId, text, signal),
	});
	document.body.append(view.el);
	cleanups.push(() => {
		view.dispose();
		company.stop();
	});
	await settle();
	await settle();
	return {
		...f,
		company,
		native,
		read,
		set,
		write,
		view,
		state,
		load,
		conversation: company.conversation(session.sessionId),
	};
}
type Opened = Awaited<ReturnType<typeof open>>;

const sendButton = (f: Opened) => f.view.el.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!;
async function type(f: Opened, text: string): Promise<void> {
	const input = f.view.el.querySelector("textarea")!;
	input.value = text;
	input.dispatchEvent(new Event("input"));
	await settle();
}
async function look(): Promise<void> {
	window.dispatchEvent(new Event("focus"));
	await settle();
	await settle();
}
const loginRow = (f: Opened) =>
	[...f.view.el.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) =>
		item.getAttribute("aria-label")?.startsWith("Login"),
	);
const loginPage = (f: Opened) => f.view.el.querySelector<HTMLElement>(".composer-logins")!;
const listedLogins = (f: Opened) =>
	[...loginPage(f).querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].map((item) => [
		item.textContent,
		item.getAttribute("aria-checked"),
	]);

describe("a conversation on Claude", () => {
	it("sends with no ChatGPT login at all, and names no login to the cloud", async () => {
		const f = await open({ claude: READY });
		expect(f.view.el.textContent).not.toContain(CONNECT);
		await type(f, "Hello");
		expect(sendButton(f).disabled).toBe(false);
		sendButton(f).click();
		await settle();
		expect(f.write).toHaveBeenCalledOnce();
		expect(f.write.mock.calls[0]![5]).toBe(CLAUDE_PAYER);
	});

	it.each([
		["used up", { usedUp: true }],
		["refused", { refused: true }],
	])("is neither blocked nor labelled by a ChatGPT login that is %s", async (_name, login) => {
		const f = await open({ claude: READY, connections: chatgpt(login) });
		await type(f, "Hello");
		expect(sendButton(f).disabled).toBe(false);
		expect(f.view.el.querySelector(".session-execution")!.textContent).toBe("");
		sendButton(f).click();
		await settle();
		expect(f.write.mock.calls[0]![5]).toBe(CLAUDE_PAYER);
	});

	it("goes on when the ChatGPT accounts cannot be read", async () => {
		const f = await open({ claude: READY });
		vi.mocked(f.native.listConnections).mockRejectedValue(new Error("offline"));
		await look();
		await type(f, "Hello");
		expect(sendButton(f).disabled).toBe(false);
		expect(f.view.el.textContent).not.toContain("Model accounts are unavailable");
	});

	it("takes a message while Claude is used up, and says when it goes on", async () => {
		const f = await open({ claude: { ...READY, state: "used_up", resetsAt: RESET } });
		await type(f, "Hello");
		expect(sendButton(f).disabled).toBe(false);
		const line = f.view.el.querySelector(".session-execution")!.textContent;
		expect(line).toContain(`Claude is out of usage until ${fmtTime(RESET)}`);
		expect(line).toContain("A message you send now goes on when it resets.");
	});

	it("says to sign in when Claude cannot pay, never falls back to ChatGPT, and opens once it can", async () => {
		const f = await open({ claude: { ...READY, state: "sign_in" }, connections: chatgpt() });
		await type(f, "Hello");
		expect(sendButton(f).disabled).toBe(true);
		expect(f.view.el.querySelector(".session-execution")!.textContent).toBe(
			"Claude no longer accepts the sign-in for me@example.com. Sign in again in Settings → AI subscriptions, or choose another model for this conversation.",
		);
		f.state.claude = { runs: true, state: "none" };
		await look();
		expect(sendButton(f).disabled).toBe(true);
		expect(f.view.el.querySelector(".session-execution")!.textContent).toBe(REFUSAL);
		f.state.claude = READY;
		await look();
		expect(sendButton(f).disabled).toBe(false);
	});

	it("goes back to the ChatGPT login once the member picks GPT", async () => {
		const f = await open({ claude: READY, connections: chatgpt() });
		f.state.claude = { runs: false, state: "ready" };
		f.view.el.querySelector<HTMLButtonElement>(".composer-model-provider")!.click();
		await settle();
		await settle();
		expect(f.set).toHaveBeenCalledOnce();
		await type(f, "Hello");
		sendButton(f).click();
		await settle();
		expect(f.write.mock.calls[0]![5]).toMatchObject({ sponsorBindingId: id(100) });
	});
});

describe("a conversation the cloud says nothing of Claude about", () => {
	it("still asks for a ChatGPT login, reads the model once, and sends on that login when there is one", async () => {
		const without = await open();
		await type(without, "Hello");
		expect(sendButton(without).disabled).toBe(true);
		expect(without.view.el.textContent).toContain(CONNECT);
		await look();
		expect(without.read).toHaveBeenCalledOnce();
		await expect(without.company.answerInteraction(session.sessionId, id(60), "answered")).rejects.toThrow(
			"Select an active model account, then try again.",
		);
		const withLogin = await open({ connections: chatgpt() });
		await type(withLogin, "Hello");
		sendButton(withLogin).click();
		await settle();
		expect(withLogin.write.mock.calls[0]![5]).toMatchObject({ sponsorBindingId: id(100), sponsorVersion: 1 });
		expect(loginRow(withLogin)!.hidden).toBe(true);
	});

	it("still asks for a ChatGPT login where GPT answers", async () => {
		const f = await open({ claude: { runs: false, state: "ready" } });
		await type(f, "Hello");
		expect(sendButton(f).disabled).toBe(true);
		expect(f.view.el.textContent).toContain(CONNECT);
	});
});

describe("the cloud's refusal of Claude", () => {
	it("keeps the draft and the images, waits for no retry, reloads, and leaves the model open to choose", async () => {
		const f = await open({ claude: READY });
		const image = new File(["bytes"], "image.png", { type: "image/png" });
		f.conversation.set({ attachments: [image] });
		f.write.mockRejectedValueOnce(refused());
		await type(f, "Keep this");
		f.load.mockClear();
		f.state.claude = { runs: true, state: "none" };
		sendButton(f).click();
		await settle();
		await settle();
		const state = f.conversation.get();
		expect(state).toMatchObject({ draft: "Keep this", attachments: [image], sending: false, sendError: REFUSAL });
		expect(state.retrySend).toBeUndefined();
		expect(state.optimistic).toEqual([]);
		expect(f.load).toHaveBeenCalledWith(session.sessionId);
		expect(f.view.el.textContent!.split(REFUSAL)).toHaveLength(2);
		expect(f.view.el.textContent).not.toContain("Words of the server");
		const model = [...f.view.el.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) =>
			item.getAttribute("aria-label")?.startsWith("Model:"),
		)!;
		expect(model.disabled).toBe(false);
		f.state.claude = READY;
		await look();
		expect(f.conversation.get().sendError).toBeUndefined();
	});

	it("keeps an uncertain message's request and its warning when the cloud refuses the retry", async () => {
		const f = await open({ claude: READY });
		f.write.mockRejectedValueOnce(new Error("Lost reply")).mockRejectedValueOnce(refused());
		expect(await f.company.sendPrompt(session.sessionId, "Again")).toBe(false);
		expect(f.conversation.get().retrySend?.executionSponsor).toBe(CLAUDE_PAYER);
		expect(await f.company.sendPrompt(session.sessionId, "Again")).toBe(false);
		const first = f.write.mock.calls[0]![1];
		expect(f.conversation.get()).toMatchObject({
			draft: "Again",
			sendError: REFUSAL,
			retrySend: { clientInputId: first, text: "Again" },
		});
		await settle();
		expect(f.view.el.textContent).toContain("The earlier message may already have been accepted.");
		expect(await f.company.sendPrompt(session.sessionId, "Again")).toBe(true);
		expect(f.write.mock.calls.map((call) => call[1])).toEqual([first, first, first]);
		expect(f.conversation.get().retrySend).toBeUndefined();
	});

	it("reads the same in Danish", () => {
		translateCloudErrors(t);
		setLanguagePreference("da");
		expect(claudeRefusal()).toBe(
			"Claude kan ikke svare dig her lige nu. Log ind på Claude under Indstillinger → AI-abonnementer, eller vælg en anden model til denne samtale.",
		);
	});

	it("is told on a retry, a card, an approval and an email draft, with nothing left waiting", async () => {
		const f = await open({ claude: READY });
		const run: HostedStaffExecutionActivity = {
			runId: id(70),
			staffAgentId: staff.id,
			sourceKind: "room_delivery",
			jobStatus: "failed",
			activity: "needs_attention",
			updatedAt: timestamp,
		};
		f.company.store.set({ activity: [run] });
		const retry = vi.spyOn(f.api, "retryRoomDelivery").mockRejectedValue(refused("qorpera_retry_room_delivery"));
		await f.company.retryFailedRun(run.runId, session.sessionId);
		expect(retry).toHaveBeenCalledExactlyOnceWith(run.runId, CLAUDE_PAYER);
		expect(f.company.store.get().runRetries?.[run.runId]).toEqual({ pending: false, error: REFUSAL });

		const answer = vi.spyOn(f.api, "answerInteraction").mockRejectedValue(refused("qorpera_answer_interaction"));
		await expect(f.company.answerInteraction(session.sessionId, id(60), "answered")).rejects.toMatchObject({
			code: "QRC04",
			message: REFUSAL,
		});
		expect(answer.mock.calls[0]![5]).toBe(CLAUDE_PAYER);
		expect(f.conversation.get().interactionError).toBe(REFUSAL);
		expect(f.conversation.get().interactionAnswers).toBeUndefined();

		f.conversation.set({ interactionError: undefined });
		const review = vi.spyOn(f.api, "answerActionReview").mockRejectedValue(refused("qorpera_answer_action_review"));
		await expect(f.company.answerActionReview(session.sessionId, id(61), "allow_once")).rejects.toThrow(REFUSAL);
		expect(review.mock.calls[0]![4]).toBe(CLAUDE_PAYER);
		expect(f.conversation.get().interactionError).toBe(REFUSAL);

		vi.mocked(f.cloud.rpc).mockRejectedValue(refused("qorpera_prepare_email_draft_action"));
		const content = { to: ["a@example.com"], cc: [], subject: "Hi", body: "Hello" };
		await expect(f.company.actEmailDraft(session.sessionId, id(62), "send", content)).rejects.toThrow(REFUSAL);
		expect(vi.mocked(f.cloud.rpc).mock.calls.at(-1)![1]).toMatchObject({
			p_sponsor_binding_id: null,
			p_sponsor_version: null,
		});
		await expect(f.company.actEmailDraft(session.sessionId, id(62), "discard", content)).rejects.toThrow(REFUSAL);
	});

	it("comes before a secret is saved when Claude is known not to pay", async () => {
		const f = await open({ claude: { runs: true, state: "none" } });
		const secrets = vi.spyOn(f.api, "listSecretConnections");
		const request = { surface: "secret", title: "Key", payload: { name: "KEY", connectorId: "vault" } } as never;
		await expect(f.company.provideSecret(session.sessionId, id(63), request, "made-up")).rejects.toThrow();
		expect(secrets).not.toHaveBeenCalled();
		expect(f.conversation.get().interactionError).toBe(REFUSAL);
	});
});

describe("a thread someone else moved from Claude to GPT", () => {
	const denied = () =>
		new CloudRpcError(
			"qorpera_post_company_room_message",
			{ code: "42501", message: "You do not have permission to post in this room." },
			403,
		);
	const CHANGED = "This conversation now runs on another model. Press Send again.";
	function cloudSays(claude: SessionClaude | undefined, status = 200) {
		const fetch = vi.fn(async (_url: string | URL | Request) =>
			Response.json(
				{ session_id: session.sessionId, model_id: "gpt-6.3-astra", version: 1, ...(claude ? { claude } : {}) },
				{ status },
			),
		);
		vi.stubGlobal("fetch", fetch);
		cleanups.push(() => vi.unstubAllGlobals());
		return fetch;
	}

	it("keeps the draft, says the model changed, and sends on the ChatGPT login the next time", async () => {
		const f = await open({ claude: READY, connections: chatgpt() });
		const read = cloudSays({ runs: false, state: "ready" });
		f.write.mockRejectedValueOnce(denied());
		expect(await f.company.sendPrompt(session.sessionId, "Hello")).toBe(false);
		expect(String(read.mock.calls[0]![0])).toContain("/qorpera_get_session_model");
		expect(f.conversation.get()).toMatchObject({ draft: "Hello", sendError: CHANGED, claude: { runs: false } });
		expect(f.conversation.get().retrySend).toBeUndefined();
		expect(await f.company.sendPrompt(session.sessionId, "Hello")).toBe(true);
		expect(f.write.mock.calls[1]![5]).toMatchObject({ sponsorBindingId: id(100) });
	});

	it("keeps an uncertain message's request, and its retry goes on the ChatGPT login too", async () => {
		const f = await open({ claude: READY, connections: chatgpt() });
		cloudSays({ runs: false, state: "ready" });
		f.write.mockRejectedValueOnce(new Error("Lost reply")).mockRejectedValueOnce(denied());
		await f.company.sendPrompt(session.sessionId, "Hello");
		await f.company.sendPrompt(session.sessionId, "Hello");
		const first = f.write.mock.calls[0]![1];
		expect(f.conversation.get()).toMatchObject({ sendError: CHANGED, retrySend: { clientInputId: first } });
		expect(await f.company.sendPrompt(session.sessionId, "Hello")).toBe(true);
		expect(f.write.mock.calls[2]![1]).toBe(first);
		expect(f.write.mock.calls[2]![5]).toMatchObject({ sponsorBindingId: id(100) });
	});

	it("says there is no permission only where Claude still answers, and nothing of it when the model cannot be read", async () => {
		const f = await open({ claude: READY, connections: chatgpt() });
		cloudSays(READY);
		f.write.mockRejectedValue(denied());
		await f.company.sendPrompt(session.sessionId, "Hello");
		expect(f.conversation.get().sendError).toBe("You do not have permission to post in this room.");
		const unread = await open({ claude: READY, connections: chatgpt() });
		cloudSays(undefined, 500);
		unread.write.mockRejectedValue(denied());
		await unread.company.sendPrompt(session.sessionId, "Hello");
		expect(unread.conversation.get()).toMatchObject({
			draft: "Hello",
			sendError: "The message could not be confirmed. Try again.",
		});
	});

	it("says the same on a card, whose next answer goes on the ChatGPT login", async () => {
		const f = await open({ claude: READY, connections: chatgpt() });
		cloudSays({ runs: false, state: "none" });
		const answer = vi
			.spyOn(f.api, "answerInteraction")
			.mockRejectedValueOnce(
				new CloudRpcError(
					"qorpera_answer_interaction",
					{ code: "42501", message: "Room sponsor is unavailable" },
					403,
				),
			)
			.mockResolvedValue({ inputId: id(121), position: 1 });
		await expect(f.company.answerInteraction(session.sessionId, id(60), "answered")).rejects.toThrow(
			"This conversation now runs on another model. Try again to go on with it.",
		);
		await f.company.answerInteraction(session.sessionId, id(60), "answered");
		expect(answer.mock.calls[1]![5]).toMatchObject({ sponsorBindingId: id(100) });
	});
});

describe("a card from work on Claude in a thread that is on another model now", () => {
	const FROM_CLAUDE =
		"This came from work on Claude, so it needs a Claude sign-in. Sign in to Claude in Settings → AI subscriptions, or write a message in the conversation instead.";
	const GONE: SessionClaude = { runs: false, state: "none" };
	const run: HostedStaffExecutionActivity = {
		runId: id(70),
		staffAgentId: staff.id,
		sourceKind: "room_delivery",
		jobStatus: "failed",
		activity: "needs_attention",
		updatedAt: timestamp,
	};

	it("asks for a Claude sign-in or a message, never for another model, on a card, an approval and a retry", async () => {
		const f = await open({ claude: GONE, connections: chatgpt() });
		vi.spyOn(f.api, "answerInteraction").mockRejectedValue(refused("qorpera_answer_interaction"));
		await expect(f.company.answerInteraction(session.sessionId, id(60), "answered")).rejects.toThrow(FROM_CLAUDE);
		expect(f.conversation.get().interactionError).toBe(FROM_CLAUDE);
		vi.spyOn(f.api, "answerActionReview").mockRejectedValue(refused("qorpera_answer_action_review"));
		await expect(f.company.answerActionReview(session.sessionId, id(61), "deny")).rejects.toThrow(FROM_CLAUDE);
		f.company.store.set({ activity: [run] });
		vi.spyOn(f.api, "retryRoomDelivery").mockRejectedValue(refused("qorpera_retry_room_delivery"));
		await f.company.retryFailedRun(run.runId, session.sessionId);
		expect(f.company.store.get().runRetries?.[run.runId]).toEqual({ pending: false, error: FROM_CLAUDE });
	});

	it("saves no secret for it once the app knows: from the run, or from an earlier refusal", async () => {
		const request = { surface: "secret", title: "Key", payload: { name: "KEY", connectorId: "vault" } } as const;
		const f = await open({ claude: GONE, connections: chatgpt() });
		const list = vi.spyOn(f.api, "listSecretConnections").mockResolvedValue([]);
		vi.spyOn(f.api, "beginSecretCapture").mockResolvedValue({} as never);
		const capture = vi.spyOn(f.api, "captureSecret").mockResolvedValue({ secretId: id(64) } as never);
		vi.spyOn(f.api, "answerInteraction").mockRejectedValue(refused("qorpera_answer_interaction"));
		const provide = (card: string) => f.company.provideSecret(session.sessionId, card, request, "made-up");
		await expect(provide(id(63))).rejects.toThrow(FROM_CLAUDE);
		await expect(provide(id(63))).rejects.toThrow(FROM_CLAUDE);
		expect(capture).toHaveBeenCalledOnce();
		list.mockClear();
		f.conversation.set({
			projection: {
				...f.conversation.get().projection,
				items: [
					{
						kind: "interaction",
						id: id(65),
						sequence: 1,
						actorUserId: userA.id,
						createdAt: timestamp,
						runId: run.runId,
						request,
					},
				],
			},
		});
		f.company.store.set({
			recoveries: {
				[run.runId]: {
					runId: run.runId,
					sourceKind: "room_delivery",
					jobStatus: "failed",
					provider: "anthropic",
					own: true,
					unsettledOperations: 0,
				},
			},
		});
		await expect(provide(id(65))).rejects.toThrow(FROM_CLAUDE);
		expect(list).not.toHaveBeenCalled();
	});

	it("lets Claude pay for Try again on a delivered answer without a ChatGPT login", async () => {
		const f = await open({ claude: { runs: false, state: "used_up" } });
		f.company.store.set({ activity: [run] });
		const retry = vi.spyOn(f.api, "retryRoomDelivery").mockResolvedValue();
		await f.company.retryFailedRun(run.runId, session.sessionId);
		expect(retry).toHaveBeenCalledExactlyOnceWith(run.runId, CLAUDE_PAYER);
	});

	it("keeps Try again on an agent's first run when the cloud refuses Claude, with the reason", async () => {
		const f = await open({ claude: { runs: true, state: "none" } });
		const first = { ...run, sourceKind: "session_turn" as const };
		const recovery: HostedRunRecovery = {
			runId: run.runId,
			sourceKind: "session_turn",
			jobStatus: "failed",
			provider: "anthropic",
			own: true,
			loginEnded: true,
			requestedByUserId: userA.id,
			unsettledOperations: 0,
		};
		vi.spyOn(f.api, "listStaffActivity").mockResolvedValue([first]);
		vi.spyOn(f.api, "getRunRecovery").mockResolvedValue(recovery);
		f.company.store.set({ activity: [first], recoveries: { [run.runId]: recovery } });
		await settle();
		const button = () => f.view.el.querySelector<HTMLButtonElement>('.run-failure [data-action="retry-run"]');
		const retry = vi
			.spyOn(f.api, "retryFailedRun")
			.mockRejectedValue(refused("qorpera_resolve_failed_execution_run"));
		button()!.click();
		await settle();
		expect(retry).toHaveBeenCalledExactlyOnceWith(run.runId);
		expect(f.view.el.querySelector(".run-failure-error")!.textContent).toBe(REFUSAL);
		expect(button()!.textContent).toBe("Try again");
	});
});

describe("a card in a thread where GPT answers, for a member with only a ready Claude login", () => {
	const GPT: SessionClaude = { runs: false, state: "ready", email: "me@example.com" };
	const NEEDED =
		"This needs a ChatGPT login, or Claude chosen for this conversation. Add a login in Settings → AI subscriptions, or choose Claude as the model.";
	const noLogin = (rpc = "qorpera_answer_interaction") =>
		new CloudRpcError(rpc, { code: "42501", message: "Room sponsor is unavailable" }, 403);
	const show = (f: Opened, request: InteractionRequest) =>
		f.conversation.set({
			projection: {
				...f.conversation.get().projection,
				items: [
					{ kind: "interaction", id: id(60), sequence: 1, actorUserId: userA.id, createdAt: timestamp, request },
				],
			},
		});

	it("leaves it to the cloud whether Claude pays for the answer and the approval, but still takes no new message", async () => {
		const f = await open({ claude: GPT });
		const answer = vi.spyOn(f.api, "answerInteraction").mockResolvedValue({ inputId: id(121), position: 1 });
		await f.company.answerInteraction(session.sessionId, id(60), "answered", { values: ["A"] });
		expect(answer.mock.calls[0]![5]).toBe(CLAUDE_PAYER);
		const review = vi.spyOn(f.api, "answerActionReview").mockRejectedValue(new Error("stop"));
		await expect(f.company.answerActionReview(session.sessionId, id(61), "allow_once")).rejects.toThrow();
		expect(review.mock.calls[0]![4]).toBe(CLAUDE_PAYER);
		expect(await f.company.sendPrompt(session.sessionId, "Hello")).toBe(false);
		expect(f.write).not.toHaveBeenCalled();
		expect(f.conversation.get().sendError).toBe("Select an active model account before sending.");
	});

	it("asks for a login or for Claude in the thread when the cloud refuses, and marks nothing for sending again", async () => {
		const f = await open({ claude: GPT });
		vi.spyOn(f.api, "answerInteraction").mockRejectedValue(noLogin());
		await expect(f.company.answerInteraction(session.sessionId, id(60), "answered")).rejects.toThrow(NEEDED);
		expect(f.conversation.get().interactionError).toBe(NEEDED);
		vi.spyOn(f.api, "answerActionReview").mockRejectedValue(noLogin("qorpera_answer_action_review"));
		await expect(f.company.answerActionReview(session.sessionId, id(61), "deny")).rejects.toThrow(NEEDED);
		expect(f.conversation.get().interactionAnswers).toBeUndefined();
		expect(f.conversation.get().retrySend).toBeUndefined();
	});

	it("keeps the cloud's other refusals as they were", async () => {
		const f = await open({ claude: GPT });
		vi.spyOn(f.api, "answerInteraction").mockRejectedValue(
			new CloudRpcError(
				"qorpera_answer_interaction",
				{ code: "42501", message: "Only a member of this thread can wake its agent" },
				403,
			),
		);
		await expect(f.company.answerInteraction(session.sessionId, id(60), "answered")).rejects.toThrow();
		expect(f.conversation.get().interactionError).toContain("only members of the agent's thread can do that");
	});

	it.each([
		["used up", { usedUp: true }],
		["ready", {}],
	])("answers on a ChatGPT login that is %s", async (_name, login) => {
		const f = await open({ claude: GPT, connections: chatgpt(login) });
		const answer = vi.spyOn(f.api, "answerInteraction").mockResolvedValue({ inputId: id(121), position: 1 });
		await f.company.answerInteraction(session.sessionId, id(60), "answered");
		expect(answer.mock.calls[0]![5]).toMatchObject({ sponsorBindingId: id(100) });
	});

	it("lets go of a ChatGPT login whose sign-in is refused", async () => {
		const login = chatgpt();
		const f = await open({ claude: GPT, connections: login });
		expect(f.conversation.get().executionSponsor).toBeDefined();
		vi.mocked(f.native.listConnections).mockResolvedValue(chatgpt({ refused: true }) as never);
		await look();
		expect(f.conversation.get().executionSponsor).toBeUndefined();
		const answer = vi.spyOn(f.api, "answerInteraction").mockResolvedValue({ inputId: id(121), position: 1 });
		await f.company.answerInteraction(session.sessionId, id(60), "answered");
		expect(answer.mock.calls[0]![5]).toBe(CLAUDE_PAYER);
	});

	it("counts a used-up Claude like a ready one: the answer waits for the reset", async () => {
		const f = await open({ claude: { runs: false, state: "used_up", resetsAt: RESET } });
		const answer = vi.spyOn(f.api, "answerInteraction").mockResolvedValue({ inputId: id(121), position: 1 });
		await f.company.answerInteraction(session.sessionId, id(60), "answered");
		expect(answer.mock.calls[0]![5]).toBe(CLAUDE_PAYER);
	});

	it.each(["sign_in", "none"] as const)("asks for a login as before when Claude is %s", async (state) => {
		const f = await open({ claude: { runs: false, state } });
		const answer = vi.spyOn(f.api, "answerInteraction");
		await expect(f.company.answerInteraction(session.sessionId, id(60), "answered")).rejects.toThrow(
			"Select an active model account, then try again.",
		);
		expect(answer).not.toHaveBeenCalled();
	});

	it("keeps the typed answer in the card through a refusal, and lets it go once it is taken", async () => {
		const f = await open({ claude: GPT });
		const answer = vi.spyOn(f.api, "answerInteraction").mockRejectedValueOnce(noLogin());
		show(f, { surface: "question", title: "Which?", payload: { options: [{ label: "A" }], allowCustom: true } });
		await settle();
		const field = () => f.view.el.querySelector<HTMLInputElement>(".interaction-card .interaction-field");
		field()!.value = "My own words";
		field()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
		await settle();
		expect(answer.mock.calls[0]!.slice(3, 6)).toEqual(["answered", { values: ["My own words"] }, CLAUDE_PAYER]);
		expect(field()!.value).toBe("My own words");
		expect(f.view.el.textContent).toContain(NEEDED);
		answer.mockResolvedValueOnce({ inputId: id(121), position: 1 });
		field()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
		await settle();
		expect(answer).toHaveBeenCalledTimes(2);
		expect(field()).toBeNull();
	});

	it("keeps a pasted secret in its field when the answer is refused after the secret was saved", async () => {
		const f = await open({ claude: GPT });
		vi.spyOn(f.api, "listSecretConnections").mockResolvedValue([]);
		vi.spyOn(f.api, "beginSecretCapture").mockResolvedValue({} as never);
		const capture = vi.spyOn(f.api, "captureSecret").mockResolvedValue({ secretId: id(64) } as never);
		vi.spyOn(f.api, "answerInteraction").mockRejectedValue(noLogin());
		show(f, { surface: "secret", title: "Key", payload: { name: "KEY", connectorId: "vault", label: "Key" } });
		await settle();
		const field = () => f.view.el.querySelector<HTMLInputElement>(".interaction-secret")!;
		field().value = "made-up-value";
		field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
		await settle();
		await settle();
		expect(capture).toHaveBeenCalledOnce();
		expect(f.conversation.get().interactionError).toBe(NEEDED);
		expect(field().value).toBe("made-up-value");
	});
});

describe("an email that was sent while telling the agent was refused", () => {
	it.each([
		["Claude cannot pay", READY, refused("qorpera_answer_interaction"), REFUSAL],
		[
			"no login pays for this card",
			{ runs: false, state: "ready" } as SessionClaude,
			new CloudRpcError(
				"qorpera_answer_interaction",
				{ code: "42501", message: "Room sponsor is unavailable" },
				403,
			),
			"This needs a ChatGPT login, or Claude chosen for this conversation. Add a login in Settings → AI subscriptions, or choose Claude as the model.",
		],
	])("stays sent, says the agent was not told, and sends no email again: %s", async (_name, claude, refusal, said) => {
		vi.stubGlobal("crypto", webcrypto);
		cleanups.push(() => vi.unstubAllGlobals());
		const f = await open({ claude });
		const content = { to: ["a@example.com"], cc: [], subject: "Hi", body: "Hello" };
		const state = (status: string, actionId: string) => ({
			schema: "qorpera.email-draft-state/v1",
			companyId: profileA.profileId,
			from: "me@example.com",
			content,
			status,
			actionId,
			...(status === "sent" ? { messageId: "message", notificationPending: true } : { phase: "pending" }),
			...(status === "sending" ? { brokerOrigin: "https://broker.example.com" } : {}),
		});
		let actionId = "";
		vi.mocked(f.cloud.rpc).mockImplementation(async (name, args) => {
			if (name !== "qorpera_prepare_email_draft_action") return state("sent", actionId);
			expect(args).toMatchObject({ p_sponsor_binding_id: null, p_sponsor_version: null });
			actionId = String(args?.p_client_action_id);
			return state("sending", actionId);
		});
		const provider = vi.fn(async () => Response.json(state("sent", actionId)));
		vi.stubGlobal("fetch", provider);
		const answer = vi.spyOn(f.api, "answerInteraction").mockRejectedValue(refusal);
		expect(await f.company.actEmailDraft(session.sessionId, id(62), "send", content)).toMatchObject({
			status: "sent",
			notificationPending: true,
		});
		expect(answer.mock.calls[0]!.slice(1)).toEqual([actionId, id(62), "sent", {}, CLAUDE_PAYER]);
		expect(f.conversation.get().interactionError).toBe(said);
		expect(f.conversation.get().retrySend).toBeUndefined();
		answer.mockResolvedValue({ inputId: id(121), position: 1 });
		expect(await f.company.loadEmailDraft(session.sessionId, id(62))).toMatchObject({ notificationPending: false });
		expect(answer.mock.calls[1]![1]).toBe(actionId);
		expect(provider).toHaveBeenCalledOnce();
	});
});

describe("nulls to the cloud for a Claude payer", () => {
	it("goes with a retry, a card answer and an approval", async () => {
		const f = fixture();
		const rpc = vi.mocked(f.cloud.rpc);
		rpc.mockRejectedValue(new Error("stop"));
		await expect(f.api.retryRoomDelivery(id(1), CLAUDE_PAYER)).rejects.toThrow();
		await expect(f.api.answerInteraction(id(1), id(2), id(3), "answered", {}, CLAUDE_PAYER)).rejects.toThrow();
		await expect(f.api.answerActionReview(id(1), id(2), "deny", undefined, CLAUDE_PAYER)).rejects.toThrow();
		expect(rpc.mock.calls).toHaveLength(3);
		for (const [, args] of rpc.mock.calls)
			expect(args).toMatchObject({ p_sponsor_binding_id: null, p_sponsor_version: null });
	});
});

describe("the Login menu on Claude", () => {
	it("shows the one Claude login and says the choice covers all new Claude work", async () => {
		const f = await open({ claude: READY, connections: chatgpt(), logins: [claudeLogin(70, { inUse: true })] });
		expect(loginRow(f)!.hidden).toBe(false);
		expect(loginRow(f)!.getAttribute("aria-label")).toBe("Login: claude70@example.com");
		expect(listedLogins(f)).toEqual([["claude70@example.com", "true"]]);
		expect(loginPage(f).textContent).toContain(
			"Pays for all your new Claude work, in every conversation and company.",
		);
	});

	it("switches between two Claude logins, and leaves out one that needs a new sign-in", async () => {
		const f = await open({
			claude: READY,
			logins: [claudeLogin(70, { inUse: true }), claudeLogin(71), claudeLogin(72, { needsSignIn: true })],
		});
		expect(listedLogins(f)).toEqual([
			["claude70@example.com", "true"],
			["claude71@example.com", "false"],
		]);
		loginPage(f).querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')[1]!.click();
		await settle();
		expect(f.native.useClaude).toHaveBeenCalledExactlyOnceWith(id(71), expect.any(AbortSignal));
		expect(listedLogins(f)).toEqual([
			["claude70@example.com", "false"],
			["claude71@example.com", "true"],
		]);
	});
});

describe("the model menu", () => {
	const provider = (f: Opened) => f.view.el.querySelector<HTMLButtonElement>(".composer-model-provider")!;

	it.each(["claude-opus-5-5", "claude-opus-5-6"])(
		"says Claude answers, and that everyone who writes there needs Claude, on %s",
		async (opus) => {
			const f = await open({ claude: READY, opus });
			expect(provider(f).title).toContain("Claude answers here, on your Claude plan.");
			expect(f.view.el.querySelector(".composer-model-scope")!.textContent).toBe(
				"With Claude picked, everyone who writes here needs their own Claude account.",
			);
		},
	);

	it("says why Claude cannot be picked, and stays open for another choice", async () => {
		const f = await open({ claude: { runs: false, state: "none" }, connections: chatgpt() });
		f.state.modelId = "gpt-6.3-astra";
		f.state.version = 1;
		await look();
		f.set.mockRejectedValueOnce(new CloudRpcError("qorpera_set_session_model", { code: "QRC02", message: "x" }, 403));
		provider(f).click();
		await settle();
		expect(f.view.el.querySelector(".composer-model-status")!.textContent).toBe(
			"Claude is not available to you here. Sign in to Claude in Settings → AI subscriptions.",
		);
		expect(provider(f).disabled).toBe(false);
		await type(f, "Hello");
		expect(sendButton(f).disabled).toBe(false);
	});
});

describe("notes, questions and new conversations with only a Claude login", () => {
	function member(write = vi.fn<SessionInputWriter>(async () => ({ inputId: id(120) }))) {
		const f = fixture();
		const company = new CompanyController(f.api, profileA, userA.id, write);
		vi.spyOn(company, "loadConversation").mockResolvedValue();
		vi.spyOn(company, "refreshActivity").mockResolvedValue();
		vi.spyOn(company, "openStaffConversation").mockResolvedValue(session.sessionId);
		company.store.set({ team, staff: [staff], sessions: [thread], loading: false });
		cleanups.push(() => company.stop());
		const accounts = {
			listConnections: vi.fn(async () => NO_CHATGPT),
			selectSessionAccount: vi.fn(async (): Promise<string | undefined> => undefined),
			sessionClaude: vi.fn(async (): Promise<SessionClaude | undefined> => READY),
		};
		return { ...f, company, write, accounts };
	}

	it("sends a note to an agent on Claude", async () => {
		const f = member();
		expect(await tellAgent(f.company, f.accounts, staff.id, { text: "A note", quotes: [] })).toMatchObject({
			sent: true,
		});
		expect(f.write.mock.calls[0]![5]).toBe(CLAUDE_PAYER);
		expect(f.accounts.selectSessionAccount).not.toHaveBeenCalled();
	});

	it("answers a question wherever Claude is ready, and only votes where it is not", async () => {
		const f = member();
		const question = {
			interactionId: id(60),
			sessionId: session.sessionId,
			staffAgentId: staff.id,
			createdAt: timestamp,
			request: { surface: "question", title: "Which?", payload: { options: [{ label: "A" }] } },
		} as never;
		vi.spyOn(f.company, "listCompanyOpenDecisions").mockResolvedValue([
			{ ...asOpenCards([question])[0]!, votes: [] },
		]);
		const answer = vi.spyOn(f.api, "answerInteraction").mockResolvedValue({ inputId: id(121), position: 1 });
		const questions = new OpenQuestions(f.company, f.accounts);
		cleanups.push(() => questions.dispose());
		await questions.refresh();
		await settle();
		expect(questions.canAnswer(session.sessionId)).toBe(true);
		await questions.answer(question, "answered", { values: ["A"] });
		expect(answer.mock.calls[0]![5]).toBe(CLAUDE_PAYER);

		const gpt = member();
		gpt.accounts.sessionClaude.mockResolvedValue({ runs: false, state: "none" });
		vi.spyOn(gpt.company, "listCompanyOpenDecisions").mockResolvedValue([
			{ ...asOpenCards([question])[0]!, votes: [] },
		]);
		const others = new OpenQuestions(gpt.company, gpt.accounts);
		cleanups.push(() => others.dispose());
		await others.refresh();
		await settle();
		expect(others.canAnswer(session.sessionId)).toBe(false);

		const ready = member();
		ready.accounts.sessionClaude.mockResolvedValue({ runs: false, state: "ready" });
		vi.spyOn(ready.company, "listCompanyOpenDecisions").mockResolvedValue([
			{ ...asOpenCards([question])[0]!, votes: [] },
		]);
		const sent = vi.spyOn(ready.api, "answerInteraction").mockResolvedValue({ inputId: id(121), position: 1 });
		const third = new OpenQuestions(ready.company, ready.accounts);
		cleanups.push(() => third.dispose());
		await third.refresh();
		await settle();
		expect(third.canAnswer(session.sessionId)).toBe(true);
		await third.answer(question, "answered", { values: ["A"] });
		expect(sent.mock.calls[0]![5]).toBe(CLAUDE_PAYER);
	});

	it("decides thread by thread who can answer, also for a member with a ChatGPT login", async () => {
		const f = member();
		const other = id(17);
		const listed = (sessionId: string, interactionId: string) => ({
			...asOpenCards([
				{
					interactionId,
					sessionId,
					staffAgentId: staff.id,
					createdAt: timestamp,
					request: { surface: "question", title: "Which?", payload: { options: [{ label: "A" }] } },
				} as never,
			])[0]!,
			votes: [],
		});
		vi.spyOn(f.company, "listCompanyOpenDecisions").mockResolvedValue([
			listed(session.sessionId, id(60)),
			listed(other, id(61)),
		]);
		let claude: SessionClaude = { runs: true, state: "none" };
		const accounts = {
			listConnections: vi.fn(async () => chatgpt()),
			selectSessionAccount: vi.fn(async () => id(90)),
			sessionClaude: vi.fn(
				async (sessionId: string): Promise<SessionClaude | undefined> =>
					sessionId === other ? { runs: false, state: "none" } : claude,
			),
		};
		const questions = new OpenQuestions(f.company, accounts);
		cleanups.push(() => questions.dispose());
		await questions.refresh();
		await settle();
		expect([questions.canAnswer(session.sessionId), questions.canAnswer(other)]).toEqual([false, true]);
		claude = { runs: true, state: "ready" };
		const later = Date.now() + 11_000;
		vi.spyOn(Date, "now").mockReturnValue(later);
		await questions.refresh();
		await settle();
		expect(questions.canAnswer(session.sessionId)).toBe(true);
		expect(accounts.listConnections).toHaveBeenCalledOnce();
	});

	it("asks for no thread's model again where the cloud says nothing of Claude", async () => {
		const f = member();
		vi.spyOn(f.company, "listCompanyOpenDecisions").mockResolvedValue([
			{
				...asOpenCards([
					{
						interactionId: id(60),
						sessionId: session.sessionId,
						staffAgentId: staff.id,
						createdAt: timestamp,
						request: { surface: "question", title: "Which?", payload: { options: [{ label: "A" }] } },
					} as never,
				])[0]!,
				votes: [],
			},
		]);
		const accounts = {
			listConnections: vi.fn(async () => chatgpt()),
			selectSessionAccount: vi.fn(async () => id(90)),
			sessionClaude: vi.fn(async (): Promise<SessionClaude | undefined> => undefined),
		};
		const questions = new OpenQuestions(f.company, accounts);
		cleanups.push(() => questions.dispose());
		await questions.refresh();
		await settle();
		const later = Date.now() + 11_000;
		vi.spyOn(Date, "now").mockReturnValue(later);
		await questions.refresh();
		await settle();
		expect(questions.canAnswer(session.sessionId)).toBe(true);
		expect(accounts.sessionClaude).toHaveBeenCalledOnce();
	});

	function starter(f: ReturnType<typeof member>, conversationDefault = "claude-opus-5-6") {
		const fake = folderFake();
		return {
			fake,
			start: createConversationStarter({
				company: f.company,
				native: f.accounts,
				conversationDefault: async () => conversationDefault,
				folder: () => fake.folder,
				current: () => {},
				send: (sessionId, text, signal) => f.company.sendPrompt(sessionId, text, signal),
			}),
		};
	}

	it("starts a conversation with an agent whose thread is on Claude", async () => {
		const f = member();
		const { start } = starter(f, "gpt-6.3-astra");
		expect(await start([staff.id], "Hello", new AbortController().signal)).toBe(session.sessionId);
		expect(f.write.mock.calls[0]![5]).toBe(CLAUDE_PAYER);
	});

	it("starts a group chat when Claude is the member's default, and refuses one before anything is made otherwise", async () => {
		const f = member();
		const other = { ...staff, id: id(20), displayName: "Other agent" };
		f.company.store.set({ staff: [staff, other] });
		const { fake, start } = starter(f);
		vi.spyOn(f.company, "refreshSessions").mockImplementation(async () => {
			const roomId = fake.stateFolders().groups[0]!.roomId;
			f.company.store.set({ sessions: [{ ...session, executionScope: { roomId } }] });
		});
		await start([staff.id, other.id], "Hello", new AbortController().signal);
		expect(f.write.mock.calls[0]![5]).toBe(CLAUDE_PAYER);

		const gpt = member();
		gpt.company.store.set({ staff: [staff, other] });
		const refusedStart = starter(gpt, "gpt-6.3-astra");
		await expect(refusedStart.start([staff.id, other.id], "Hello", new AbortController().signal)).rejects.toThrow(
			CONNECT,
		);
		expect(refusedStart.fake.stateFolders().groups).toEqual([]);
	});

	it("still refuses a conversation where GPT answers", async () => {
		const f = member();
		f.accounts.sessionClaude.mockResolvedValue({ runs: false, state: "ready" });
		const { start } = starter(f);
		await expect(start([staff.id], "Hello", new AbortController().signal)).rejects.toThrow(CONNECT);
		expect(f.write).not.toHaveBeenCalled();
	});
});

describe("the card of a run Claude paid for", () => {
	const run: HostedStaffExecutionActivity = {
		runId: id(70),
		staffAgentId: staff.id,
		sourceKind: "session_turn",
		jobStatus: "failed",
		activity: "needs_attention",
		updatedAt: timestamp,
	};
	const recovery = (more: Partial<HostedRunRecovery> = {}): HostedRunRecovery => ({
		runId: run.runId,
		sourceKind: run.sourceKind,
		jobStatus: "failed",
		provider: "anthropic",
		own: true,
		requestedByUserId: userA.id,
		unsettledOperations: 0,
		...more,
	});
	const card = (f: Opened) => f.view.el.querySelector<HTMLElement>(".run-failure")!;

	it("offers its owner Try again after the login was signed out, and no one else", async () => {
		const f = await open({ claude: READY });
		const ended = { lastError: "Execution provider connection was revoked" };
		f.company.store.set({ activity: [run], recoveries: { [run.runId]: recovery(ended) } });
		await settle();
		expect(card(f).textContent).toContain("The Claude login that paid for this work is no longer signed in");
		expect(card(f).querySelector('[data-action="retry-run"]')).not.toBeNull();
		f.company.store.set({
			recoveries: { [run.runId]: recovery({ ...ended, own: false, requestedByUserId: userB.id }) },
		});
		await settle();
		expect(card(f).textContent).toContain("The member whose account it was can look at it");
		expect(card(f).querySelector('[data-action="retry-run"]')).toBeNull();
	});

	it("waits on its own login: no other login is offered and no other member is named", async () => {
		const f = await open({ claude: READY, connections: chatgpt() });
		f.company.store.set({
			activity: [
				{
					...run,
					jobStatus: "queued",
					activity: "waiting",
					paused: {
						until: RESET,
						sponsorBindingId: id(200),
						requestedByUserId: userB.id,
						paidByChatgptPlan: false,
						paidWhileAway: false,
						movable: false,
						provider: "anthropic",
						own: false,
					},
				},
			],
		});
		await settle();
		expect(card(f).textContent).toContain(
			`The work waits and goes on by itself when the limit resets (${fmtTime(RESET)}).`,
		);
		expect(card(f).textContent).not.toContain("can continue it now");
		expect(card(f).querySelector('[data-action="continue-run"]')).toBeNull();
	});

	it("tells the owner to sign in with the same account while work waits for a sign-in", async () => {
		const f = await open({ claude: { ...READY, state: "sign_in" } });
		f.company.store.set({
			activity: [
				{
					...run,
					jobStatus: "queued",
					activity: "waiting",
					paused: {
						until: RESET,
						sponsorBindingId: id(200),
						requestedByUserId: userA.id,
						paidByChatgptPlan: false,
						paidWhileAway: false,
						movable: false,
						signInRefused: true,
						needsSignIn: true,
						provider: "anthropic",
						own: true,
					},
				},
			],
		});
		await settle();
		expect(card(f).textContent).toContain("Sign in again with the same account in Settings → AI subscriptions");
	});

	it("is read with the provider and whose login it was, and without them from an older cloud", () => {
		const read = (more: Record<string, unknown>) =>
			parseRunRecovery({
				run: { run_id: id(70), source_kind: "session_turn" },
				job: { status: "failed" },
				...more,
			});
		expect(read({ provider: "anthropic", own: true, provider_outage: true, claude_login_ended: true })).toMatchObject(
			{ provider: "anthropic", own: true, providerOutage: true, loginEnded: true },
		);
		expect(read({})).not.toHaveProperty("provider");
		expect(read({})).not.toHaveProperty("own");
		const activity = {
			run_id: id(70),
			staff_agent_id: staff.id,
			source_kind: "session_turn",
			job_status: "queued",
			activity: "waiting",
			updated_at: timestamp,
			paused_until: RESET,
			sponsor_binding_id: id(200),
			paid_by_chatgpt_plan: false,
			paid_while_away: false,
			movable: false,
		};
		expect(
			parseStaffExecutionActivity([{ ...activity, provider: "anthropic", own: false }])[0]!.paused,
		).toMatchObject({
			provider: "anthropic",
			own: false,
		});
	});
});

describe("a member who pays with an API key", () => {
	const COSTS = "Anthropic bills you for what Claude uses.";
	const KEY_TEXT = "Please use sk-ant-api03-FixtureKeyNotReal0123456789 for this";
	const NOT_SENT =
		"This has an Anthropic API key in it, so it was not sent. Take the key out. A key belongs only in Settings → AI subscriptions.";
	const apiKey = (more: Partial<WebClaudeLogin> = {}): WebClaudeLogin => {
		const { providerAccountEmail: _, ...login } = claudeLogin(64);
		return { ...login, kind: "api_key", keyHint: "…cdef", inUse: true, ...more };
	};
	const paysByKey = (more: Partial<SessionClaude> = {}): SessionClaude => ({
		runs: true,
		state: "ready",
		kind: "api_key",
		keyHint: "…cdef",
		...more,
	});
	const line = (f: Opened) => f.view.el.querySelector(".session-execution")!.textContent;
	const press = (f: Opened, label: string) =>
		[...f.view.el.querySelectorAll("button")].find((item) => item.textContent === label)!.click();

	it("names the key, never an email or a plan", async () => {
		const f = await open({ claude: paysByKey(), logins: [apiKey()] });
		expect(loginRow(f)?.getAttribute("aria-label")).toBe("Login: Claude API key …cdef");
		expect(f.view.el.innerHTML).not.toContain("on your Claude plan");
		expect(f.view.el.innerHTML).toContain("Claude answers here, on your Claude API key.");
	});

	it("says which limit was reached, and when work goes on", async () => {
		for (const [holdReason, title, detail] of [
			[
				"cap",
				"You reached your monthly limit for Claude.",
				`Work goes on ${fmtDate(RESET)}, or when you raise the limit.`,
			],
			[
				"credit",
				"Your Anthropic account is out of credit.",
				"Add credit there, then press Try again in Settings → AI subscriptions.",
			],
			["own_limit", "You reached the limit you set at Anthropic.", `Work goes on ${fmtTime(RESET)}.`],
			["other", "Your Claude API key can't pay right now.", `Work goes on ${fmtTime(RESET)}.`],
		] as const) {
			const f = await open({
				claude: paysByKey({ state: "used_up", resetsAt: RESET, holdReason }),
				logins: [apiKey()],
			});
			expect(line(f)).toBe(`${title}${detail}`);
			f.view.dispose();
			document.body.replaceChildren();
		}
	});

	it("asks for a new key when the key is dead, and to turn on one that is not in use", async () => {
		const dead = await open({ claude: paysByKey({ state: "sign_in" }), logins: [apiKey({ needsSignIn: true })] });
		expect(line(dead)).toBe(
			"Your Claude API key no longer works. Add a new one in Settings → AI subscriptions, or choose another model for this conversation.",
		);
		dead.view.dispose();
		document.body.replaceChildren();
		const idle = await open({ claude: { runs: true, state: "none" }, logins: [apiKey({ inUse: false })] });
		expect(line(idle)).toBe(
			"Your Claude API key is not in use. Press Use this in Settings → AI subscriptions, or choose another model for this conversation.",
		);
	});

	it("does not tell them to connect an account in a conversation on ChatGPT", async () => {
		const f = await open({ logins: [apiKey()] });
		expect(line(f)).toBe(
			"This conversation runs on ChatGPT. Choose Claude as its model to use your API key, or connect ChatGPT in Settings → AI subscriptions.",
		);
	});

	it("goes from a used-up plan to the key only with the cost in front of them", async () => {
		const used = claudeLogin(60, { inUse: true, usedUpUntil: RESET });
		const f = await open({ claude: READY, logins: [used, apiKey({ inUse: false })] });
		expect(line(f)).toContain(`Keep going with your API key? ${COSTS}`);
		expect(f.native.useClaude).not.toHaveBeenCalled();
		press(f, "Continue");
		await settle();
		expect(f.native.useClaude).toHaveBeenCalledWith(id(64), expect.any(AbortSignal), true);
		expect(line(f)).toContain("New Claude work now uses Claude API key …cdef");
	});

	it("offers no key while keys are switched off", async () => {
		const used = claudeLogin(60, { inUse: true, usedUpUntil: RESET });
		const f = await open({ claude: READY, logins: [used, apiKey({ inUse: false })], keyClosed: true });
		expect(f.view.el.textContent).not.toContain("API key");
	});

	it("offers another plan before the key", async () => {
		const used = claudeLogin(60, { inUse: true, usedUpUntil: RESET });
		const f = await open({ claude: READY, logins: [used, apiKey({ inUse: false }), claudeLogin(61)] });
		expect(line(f)).toContain("Keep going with claude61@example.com");
		expect(line(f)).not.toContain(COSTS);
	});

	it("asks first when the key is picked among the logins, and when the cloud says it costs money", async () => {
		const f = await open({ claude: READY, logins: [claudeLogin(60, { inUse: true }), apiKey({ inUse: false })] });
		loginRow(f)!.click();
		[...loginPage(f).querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
			.find((item) => item.textContent === "Claude API key …cdef")!
			.click();
		await settle();
		expect(f.native.useClaude).not.toHaveBeenCalled();
		expect(line(f)).toContain(`Use your API key for new Claude work?${COSTS}`);
		press(f, "Use the key");
		await settle();
		expect(f.native.useClaude).toHaveBeenCalledWith(id(64), expect.any(AbortSignal), true);
		f.view.dispose();
		document.body.replaceChildren();

		const g = await open({
			claude: READY,
			logins: [claudeLogin(60, { inUse: true, usedUpUntil: RESET }), claudeLogin(61)],
		});
		vi.mocked(g.native.useClaude!).mockRejectedValueOnce(
			new CloudRpcError("qorpera_use_claude_login", { code: "QRC05", message: "x" }, 409),
		);
		press(g, "Continue");
		await settle();
		expect(line(g)).toContain(COSTS);
		press(g, "Use the key");
		await settle();
		expect(g.native.useClaude).toHaveBeenLastCalledWith(id(61), expect.any(AbortSignal), true);
	});

	it("never sends a key in a message, and keeps the text", async () => {
		const f = await open({ claude: paysByKey(), logins: [apiKey()] });
		await type(f, KEY_TEXT);
		sendButton(f).click();
		await settle();
		expect(f.write).not.toHaveBeenCalled();
		expect(f.view.el.querySelector("textarea")!.value).toBe(KEY_TEXT);
		expect(f.conversation.get().sendError).toBe(NOT_SENT);
		const start = createConversationStarter({
			company: f.company,
			native: f.native,
			folder: () => folderFake().folder,
			current: () => undefined,
			send: vi.fn(),
		} as unknown as Parameters<typeof createConversationStarter>[0]);
		await expect(start([staff.id], KEY_TEXT, new AbortController().signal)).rejects.toThrow(NOT_SENT);
		expect(f.company.memberChats.send(userB.id, KEY_TEXT)).toBe(false);
	});

	it("keeps a message open when a quote or anything later holds a key, and never as maybe sent", async () => {
		const f = await open({ claude: paysByKey(), logins: [apiKey()] });
		f.write.mockRejectedValueOnce(new ClaudeKeyInTextError());
		expect(await f.company.sendPrompt(session.sessionId, "Hello")).toBe(false);
		expect(f.conversation.get()).toMatchObject({ draft: "Hello", sendError: NOT_SENT, sending: false });
		expect(f.conversation.get().retrySend).toBeUndefined();
		expect(f.conversation.get().optimistic).toEqual([]);
		expect(await f.company.sendPrompt(session.sessionId, "Hello there")).toBe(true);
		f.write.mockClear();
		f.conversation.set({ quoteRecords: [{ words: KEY_TEXT, source: "Alice", ref: id(305) }] });
		expect(await f.company.sendPrompt(session.sessionId, `«${KEY_TEXT}» look`)).toBe(false);
		expect(f.write).not.toHaveBeenCalled();
	});

	it("never sends a key in the answer on a card, and says so there", async () => {
		const f = await open({ claude: paysByKey(), logins: [apiKey()] });
		const answer = vi.spyOn(f.api, "answerInteraction").mockResolvedValue({ inputId: id(121), position: 1 });
		const review = vi.spyOn(f.api, "answerActionReview");
		const answers: Record<string, string[] | { token: string }>[] = [
			{ values: [KEY_TEXT] },
			{ fields: { token: KEY_TEXT } },
		];
		for (const typed of answers) {
			await expect(f.company.answerInteraction(session.sessionId, id(60), "answered", typed)).rejects.toThrow(
				NOT_SENT,
			);
			expect(f.conversation.get().interactionError).toBe(NOT_SENT);
			expect(f.conversation.get().interactionAnswers).toBeUndefined();
		}
		await expect(f.company.answerActionReview(session.sessionId, id(61), "allow_once", KEY_TEXT)).rejects.toThrow(
			NOT_SENT,
		);
		expect([answer, review].map((call) => call.mock.calls.length)).toEqual([0, 0]);
		await f.company.answerInteraction(session.sessionId, id(60), "answered", { values: ["Blue"] });
		expect(answer).toHaveBeenCalledTimes(1);
	});

	it("asks its question also where Claude cannot pay", async () => {
		for (const claude of [
			{ runs: true, state: "none" },
			{ runs: true, state: "sign_in", email: "me@example.com" },
		] as const) {
			const logins = [
				claudeLogin(60, { inUse: claude.state === "sign_in", needsSignIn: claude.state === "sign_in" }),
			];
			const f = await open({ claude, logins: [...logins, apiKey({ inUse: false })] });
			loginRow(f)!.click();
			[...loginPage(f).querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
				.find((item) => item.textContent === "Claude API key …cdef")!
				.click();
			await settle();
			expect(line(f)).toContain(`Use your API key for new Claude work?${COSTS}`);
			press(f, "Use the key");
			await settle();
			expect(f.native.useClaude).toHaveBeenCalledWith(id(64), expect.any(AbortSignal), true);
			f.view.dispose();
			document.body.replaceChildren();
		}
	});

	it("sends a member with an unused key to Use this, not to a model the menu lacks", async () => {
		const f = await open({ logins: [apiKey({ inUse: false })] });
		expect(line(f)).toBe(
			"Your Claude API key is not in use. Press Use this in Settings → AI subscriptions, or connect ChatGPT there.",
		);
		f.view.dispose();
		document.body.replaceChildren();
		const plan = await open({ logins: [claudeLogin(60, { inUse: true }), apiKey({ inUse: false })] });
		expect(line(plan)).toBe(CONNECT);
	});

	it("reads the key of a paused and a failed run for its owner only", () => {
		const owned = { provider: "anthropic", kind: "api_key", keyHint: "…cdef", holdReason: "credit" };
		const run = (own: boolean) =>
			parseRunRecovery({
				run: { run_id: id(70), source_kind: "session_turn" },
				job: { status: "failed" },
				...owned,
				own,
			});
		expect(run(true).claudeKey).toEqual({ kind: "api_key", keyHint: "…cdef", holdReason: "credit" });
		expect(run(false)).not.toHaveProperty("claudeKey");
	});

	it("says it all in Danish", async () => {
		setLanguagePreference("da");
		translateCloudErrors(t);
		for (const claude of [
			paysByKey(),
			paysByKey({ state: "sign_in" }),
			...(["cap", "credit", "own_limit", "anthropic_cap", "busy", "other"] as const).map((holdReason) =>
				paysByKey({ state: "used_up", resetsAt: RESET, holdReason }),
			),
			paysByKey({ state: "used_up", holdReason: "cap" }),
		]) {
			const f = await open({ claude, logins: [apiKey()] });
			f.view.dispose();
			document.body.replaceChildren();
		}
		expect(untranslated()).toEqual([]);
	});
});
