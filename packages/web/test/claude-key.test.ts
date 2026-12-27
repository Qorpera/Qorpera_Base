// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionsView } from "../src/app/views/settings-connections.ts";
import { ClaudeKeyRefusedError, type ClaudeKeySave, createWebClaudeKey } from "../src/cloud/claude-key.ts";
import { CloudRpcError } from "../src/cloud/client.ts";
import type { MemberDefaultModels, MemberDefaultModelsUpdate } from "../src/cloud/default-models.ts";
import {
	createWebNativeSubscription,
	type WebClaudeLogin,
	type WebClaudeLogins,
} from "../src/cloud/native-subscription.ts";
import { noteClaudeLogins } from "../src/cloud/payer.ts";
import { fmtDate, fmtTime } from "../src/ui/dom.ts";
import { setLanguagePreference, untranslated } from "../src/ui/preferences.ts";
import { fixture, id, profileA, settle, timestamp, userA } from "./fixtures.ts";

const KEY = "sk-ant-api03-FixtureKeyNotReal0123456789abcdef";
const LATER = "2099-01-01T12:00:00.000Z";
const COSTS = "Anthropic bills you for what Claude uses.";
let view: ConnectionsView;

afterEach(() => {
	view?.dispose();
	document.body.replaceChildren();
	noteClaudeLogins([]);
	setLanguagePreference("system");
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const plan = (more: Partial<WebClaudeLogin> = {}): WebClaudeLogin => ({
	loginId: id(70),
	clientConnectionId: id(71),
	createdAt: timestamp,
	providerAccountEmail: "work@example.com",
	inUse: true,
	...more,
});
const key = (more: Partial<WebClaudeLogin> = {}): WebClaudeLogin => ({
	loginId: id(74),
	clientConnectionId: id(75),
	createdAt: timestamp,
	kind: "api_key",
	keyHint: "…cdef",
	inUse: false,
	monthlyCapCents: 5000,
	monthSpendMicrousd: 12_400_000,
	...more,
});

describe("saving a Claude API key", () => {
	const ticketId = id(82);
	const capability = "a".repeat(64);
	const input: ClaudeKeySave = { apiKey: ` ${KEY} `, monthlyCapCents: 5000, use: true, replace: false };
	function client(vault: () => Response | Promise<Response>, ticket: Record<string, unknown> = {}) {
		const f = fixture();
		const requests: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
		const fetchImpl = vi.fn(async (target: string | URL | Request, init?: RequestInit) => {
			const url = String(target);
			requests.push({ url, init: init!, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
			if (url.startsWith("https://vault.example/")) return vault();
			return Response.json({
				schema: "qorpera.claude-key-ticket/v1",
				ticketId,
				capability,
				serviceOrigin: "https://vault.example",
				profileId: profileA.profileId,
				expiresAt: LATER,
				...ticket,
			});
		});
		const signal = new AbortController().signal;
		return {
			requests,
			key: createWebClaudeKey(
				f.cloud,
				profileA.profileId,
				userA.id,
				signal,
				() => undefined,
				fetchImpl as unknown as typeof fetch,
			),
		};
	}
	const saved = () =>
		Response.json({ schema: "qorpera.claude-key-saved/v1", loginId: id(74), keyHint: "…cdef", checked: false });

	it("sends the key once, to the vault only, without cookies or redirects", async () => {
		const f = client(saved);
		await expect(f.key.save(input)).resolves.toEqual({ loginId: id(74), checked: false });
		expect(f.requests.map((request) => request.url)).toEqual([
			"https://fixture.invalid/rest/v1/rpc/qorpera_begin_claude_key_save",
			`https://vault.example/v1/claude-keys/${ticketId}?company=${profileA.profileId}`,
		]);
		expect(f.requests[0]!.body).toEqual({
			p_profile_id: profileA.profileId,
			p_monthly_cap_cents: 5000,
			p_no_limit: false,
			p_use: true,
			p_replace: false,
		});
		expect(f.requests[1]!.body).toEqual({
			schema: "qorpera.claude-key-save-request/v1",
			capability,
			apiKey: KEY,
		});
		expect(f.requests[1]!.init).toMatchObject({ credentials: "omit", redirect: "error" });
		expect(JSON.stringify(f.requests[1]!.init.headers)).not.toMatch(/authorization|apikey/i);
	});

	it("says no limit in so many words", async () => {
		const f = client(saved);
		await f.key.save({ ...input, monthlyCapCents: null });
		expect(f.requests[0]!.body).toMatchObject({ p_monthly_cap_cents: null, p_no_limit: true });
		await expect(f.key.save({ ...input, monthlyCapCents: 50 })).rejects.toThrow("Invalid monthly limit");
	});

	it("refuses another kind of key before anything is sent", async () => {
		const f = client(saved);
		for (const [apiKey, reason] of [
			["sk-ant-admin01-FixtureNotReal0123456789abcdef", "wrong_kind"],
			["sk-ant-oat01-FixtureNotReal0123456789abcdef", "wrong_kind"],
			["sk-proj-something", "not_a_key"],
			["sk-ant-api03-short", "not_a_key"],
		] as const)
			await expect(f.key.save({ ...input, apiKey })).rejects.toMatchObject({ reason });
		expect(f.requests).toEqual([]);
	});

	it("reads why the vault refused, and never repeats the key in an error", async () => {
		for (const reason of [
			"not_a_key",
			"wrong_kind",
			"not_accepted",
			"needs_workspace",
			"no_model",
			"model_not_allowed",
		]) {
			const f = client(() => Response.json({ schema: "qorpera.claude-key-refused/v1", reason }, { status: 422 }));
			await expect(f.key.save(input)).rejects.toMatchObject({ reason });
		}
		const later = client(() =>
			Response.json({ schema: "qorpera.claude-key-refused/v1", reason: "new_reason" }, { status: 422 }),
		);
		await expect(later.key.save(input)).rejects.toMatchObject({ reason: undefined });
		for (const vault of [
			() => new Response(KEY, { status: 500 }),
			() => Response.json({ schema: "qorpera.cloud-secret-error/v1" }, { status: 503 }),
			() => Response.json({ schema: "qorpera.cloud-secret-error/v1" }, { status: 403 }),
			() => Response.json({ schema: "other" }),
			() => Promise.reject(new TypeError("Failed to fetch")),
		]) {
			const failure = await client(vault)
				.key.save(input)
				.catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(Error);
			expect(failure).not.toBeInstanceOf(ClaudeKeyRefusedError);
			expect(String(failure)).not.toContain("sk-ant");
		}
	});

	it("sends the key nowhere when the ticket is for another company or no https origin", async () => {
		for (const ticket of [
			{ profileId: id(99) },
			{ serviceOrigin: "http://vault.example" },
			{ capability: "short" },
		]) {
			const f = client(saved, ticket);
			await expect(f.key.save(input)).rejects.toThrow();
			expect(f.requests).toHaveLength(1);
		}
	});
});

describe("the list of Claude logins", () => {
	function listed(answer: unknown, status = 200) {
		const f = fixture();
		const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
			Response.json(answer, { status }),
		);
		vi.stubGlobal("fetch", fetch);
		const signal = new AbortController().signal;
		return {
			fetch,
			native: createWebNativeSubscription(f.cloud, profileA.profileId, userA.id, signal, () => undefined),
		};
	}
	const row = { loginId: id(70), clientConnectionId: id(71), createdAt: timestamp, providerAccountEmail: null };
	const list = (login: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
		schema: "qorpera.claude-logins/v1",
		signInOpen: true,
		readable: true,
		logins: [{ ...row, ...login }],
		...more,
	});

	it("reads an older database as before", async () => {
		const f = listed(list({ providerAccountEmail: "a@example.com", inUse: true, status: "active" }));
		await expect(f.native.listClaudeLogins!()).resolves.toEqual({
			signInOpen: true,
			readable: true,
			logins: [
				{
					loginId: id(70),
					clientConnectionId: id(71),
					createdAt: timestamp,
					providerAccountEmail: "a@example.com",
					inUse: true,
				},
			],
		});
	});

	it("reads a key, and survives a kind or reason it does not know", async () => {
		const own = {
			kind: "api_key",
			keyHint: "…cdef",
			monthlyCapCents: null,
			monthSpendMicrousd: 5,
			trouble: "credit",
		};
		const f = listed(list({ ...own, hold: { reason: "cap", until: LATER } }, { keyOpen: true }));
		const read = await f.native.listClaudeLogins!();
		expect(read.keyOpen).toBe(true);
		expect(read.logins[0]).toMatchObject({ ...own, hold: { reason: "cap", until: LATER }, usedUpUntil: LATER });
		const odd = listed(list({ ...own, trouble: null, hold: { reason: "moon", until: null } }));
		expect((await odd.native.listClaudeLogins!()).logins[0]!.hold).toEqual({ reason: "other" });
		const later = listed(list({ kind: "team_key" }));
		expect((await later.native.listClaudeLogins!()).logins[0]!.kind).toBe("other");
	});

	it("says that it costs money only when the member agreed, and hears the cloud's question", async () => {
		const f = listed({ loginId: id(74), status: "revoked" });
		await f.native.useClaude!(id(74));
		await f.native.useClaude!(id(74), undefined, true);
		await f.native.signOutClaude!(id(74), undefined, id(70));
		await f.native.signOutClaude!(id(74), undefined, id(70), { costsMoney: true });
		await f.native.signOutClaude!(id(74), undefined, undefined, { none: true });
		expect(f.fetch.mock.calls.map(([, init]) => JSON.parse(String(init!.body)))).toEqual([
			{ p_login_id: id(74) },
			{ p_login_id: id(74), p_costs_money: true },
			{ p_login_id: id(74), p_next_login_id: id(70) },
			{ p_login_id: id(74), p_next_login_id: id(70), p_costs_money: true },
			{ p_login_id: id(74), p_none: true },
		]);
		const asks = listed({ code: "QRC05", message: "Costs money" }, 409);
		await expect(asks.native.useClaude!(id(74))).rejects.toMatchObject({ code: "QRC05" });
		await expect(asks.native.signOutClaude!(id(70), undefined, id(74))).rejects.toMatchObject({ code: "QRC05" });
	});
});

const models = (more: Partial<MemberDefaultModels> = {}): MemberDefaultModels =>
	({
		conversationModel: "gpt-6.3-astra",
		conversationEffort: "low",
		codingModel: "gpt-6.3-astra",
		codingEffort: "high",
		storedConversationModel: null,
		storedCodingModel: null,
		conversationModels: ["gpt-6.3-astra", "claude-opus-5-6"],
		codingModels: ["gpt-6.3-astra", "claude-opus-5-6"],
		conversationEfforts: {},
		codingEfforts: {},
		version: 4,
		...more,
	}) as MemberDefaultModels;

async function open(
	logins: WebClaudeLogin[],
	options: { keyOpen?: boolean; readable?: boolean; defaults?: Partial<MemberDefaultModels>; connect?: boolean } = {},
) {
	const listed: WebClaudeLogins = {
		signInOpen: true,
		readable: options.readable ?? false,
		...(options.keyOpen === false ? {} : { keyOpen: true }),
		logins,
	};
	const change = (next: readonly WebClaudeLogin[]) => {
		listed.logins = next;
	};
	const client = {
		listConnections: vi.fn(async () => ({ connections: [] })),
		revokeConnection: vi.fn(),
		createMemberSponsor: vi.fn(),
		onboardingAvailable: options.connect ?? true,
		beginProviderLogin: vi.fn(async (request: { clientLoginId: string; clientConnectionId: string }) => ({
			loginId: request.clientLoginId,
			clientConnectionId: request.clientConnectionId,
			status: "awaiting_member",
			interactionUrl: "https://claude.com/cai/oauth/authorize?code=true&state=fixture",
			expiresAt: LATER,
			submitCode,
		})),
		listClaudeLogins: vi.fn(async () => structuredClone(listed)),
		readClaude: vi.fn(async () => id(99)),
		useClaude: vi.fn(async (loginId: string, _signal?: AbortSignal, _costs?: true) =>
			change(listed.logins.map((login) => ({ ...login, inUse: login.loginId === loginId }))),
		),
		signOutClaude: vi.fn(async (loginId: string, _signal?: AbortSignal, next?: string, _choice?: object) =>
			change(
				listed.logins
					.filter((login) => login.loginId !== loginId)
					.map((login) => (next ? { ...login, inUse: login.loginId === next } : login)),
			),
		),
	};
	const submitCode = vi.fn(async () => "completed" as const);
	const vault = {
		save: vi.fn(async (input: ClaudeKeySave) => {
			change([
				...listed.logins
					.filter((login) => !input.replace || login.kind !== "api_key")
					.map((login) => (input.use ? { ...login, inUse: false } : login)),
				key({ loginId: id(76), inUse: input.use, monthlyCapCents: input.monthlyCapCents }),
			]);
			return { loginId: id(76), checked: true };
		}),
		setCap: vi.fn(async (_loginId: string, monthlyCapCents: number | null) => {
			change(listed.logins.map((login) => (login.kind === "api_key" ? { ...login, monthlyCapCents } : login)));
			return listed.logins[0]!;
		}),
		retry: vi.fn(async () => {
			change(listed.logins.map(({ hold: _, trouble: __, usedUpUntil: ___, ...login }) => login));
			return listed.logins[0]!;
		}),
	};
	const state = models(options.defaults);
	const defaults = {
		read: vi.fn(async () => state),
		set: vi.fn(async (update: MemberDefaultModelsUpdate) => ({ ...state, ...update }) as MemberDefaultModels),
	};
	const changed = vi.fn();
	view = new ConnectionsView(
		client as unknown as ConstructorParameters<typeof ConnectionsView>[0],
		new AbortController().signal,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		changed,
		{ client: vault, defaults },
	);
	document.body.append(view.el);
	await settle();
	await settle();
	return { client, vault, defaults, changed, listed, change, submitCode };
}
const card = (loginId: string) => view.el.querySelector<HTMLElement>(`[data-claude-login-id="${loginId}"]`)!;
const buttons = (root: Element) => [...root.querySelectorAll("button")].map((item) => item.textContent);
function press(root: Element, label: string) {
	[...root.querySelectorAll("button")].find((item) => item.textContent === label)!.click();
}
const picker = () => {
	view.el.querySelector<HTMLButtonElement>(".connection-add")!.click();
	return [...view.el.querySelectorAll<HTMLButtonElement>(".connection-provider-picker button")];
};
const form = () => view.el.querySelector<HTMLElement>(".claude-key-form")!;
const field = () => form().querySelector<HTMLInputElement>(".service-token")!;
const box = (n: number) => form().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[n]!;
async function openForm() {
	picker()
		.find((item) => item.textContent === "Claude API key")!
		.click();
	await settle();
}
async function submit(value = KEY) {
	field().value = value;
	form().querySelector("form")!.requestSubmit();
	await settle();
	await settle();
}
const said = () => form().querySelector('[role="status"]')!.textContent;

describe("adding a key in Settings", () => {
	it("is one more choice, and only where the cloud takes keys and the member has none", async () => {
		await open([]);
		expect(picker().map((item) => item.textContent)).toEqual(["ChatGPT / Codex", "Claude", "Claude API key"]);
		view.dispose();
		await open([], { keyOpen: false });
		expect(picker().map((item) => item.textContent)).toEqual(["ChatGPT / Codex", "Claude"]);
		view.dispose();
		await open([key()]);
		expect(picker().map((item) => item.textContent)).toEqual(["ChatGPT / Codex", "Claude"]);
	});

	it("hides what is typed, asks for a limit, and says that it costs money", async () => {
		const f = await open([]);
		await openForm();
		expect([field().type, field().autocomplete]).toEqual(["password", "off"]);
		expect(form().textContent).toContain(`${COSTS} The key is not shown again.`);
		expect(form().querySelector("a")!.href).toBe("https://platform.claude.com/settings/keys");
		await submit();
		expect(said()).toBe("Set a monthly limit from $1 to $100,000, or choose No limit.");
		expect(f.vault.save).not.toHaveBeenCalled();
		form().querySelector<HTMLInputElement>('input[type="number"]')!.value = "50";
		await submit();
		expect(f.vault.save).toHaveBeenCalledWith(
			{ apiKey: KEY, monthlyCapCents: 5000, use: false, replace: false },
			expect.any(AbortSignal),
		);
		expect(form()).toBeNull();
		expect(view.el.textContent).toContain("The key is saved.");
		expect(f.defaults.set).not.toHaveBeenCalled();
		expect(card(id(76)).textContent).toContain("Not in use.");
	});

	it("clears the key on save, failure, cancel and leaving, and shows it nowhere", async () => {
		const f = await open([]);
		await openForm();
		box(0).click();
		f.vault.save.mockRejectedValueOnce(new ClaudeKeyRefusedError("not_accepted"));
		const input = field();
		await submit();
		expect(input.value).toBe("");
		expect(said()).toBe("Anthropic did not accept this key. Check it and paste it again.");
		expect(document.body.innerHTML).not.toContain("sk-ant-api03-Fixture");
		input.value = KEY;
		press(form(), "Cancel");
		expect([input.value, form()]).toEqual(["", null]);
		await openForm();
		const other = field();
		other.value = KEY;
		view.dispose();
		expect(other.value).toBe("");
	});

	it("says in plain words why each kind of key is refused", async () => {
		const f = await open([]);
		await openForm();
		box(0).click();
		const words = new Set<string>();
		for (const reason of [
			"not_a_key",
			"wrong_kind",
			"not_accepted",
			"needs_workspace",
			"no_model",
			"model_not_allowed",
		] as const) {
			f.vault.save.mockRejectedValueOnce(new ClaudeKeyRefusedError(reason));
			await submit();
			words.add(said()!);
		}
		expect(words.size).toBe(6);
		expect(said()).toContain("Your Claude organisation does not allow Opus 5.6");
	});

	it("never takes a key saved elsewhere as proof that this one was saved", async () => {
		const refusal = (code: string) => new CloudRpcError("qorpera_begin_claude_key_save", { code, message: "x" }, 409);
		const other = key({ loginId: id(76), keyHint: "…zzzz", inUse: true });
		for (const [error, words] of [
			[
				refusal("23505"),
				"You already have a Claude API key, so this one was not saved. Use Replace key on it instead.",
			],
			[refusal("55000"), "The key could not be saved. Paste it and try again."],
			[new ClaudeKeyRefusedError("not_accepted"), "Anthropic did not accept this key. Check it and paste it again."],
			[new TypeError("Failed to fetch"), "The key could not be saved. Paste it and try again."],
		] as const) {
			const f = await open([]);
			await openForm();
			box(0).click();
			box(1).click();
			f.vault.save.mockImplementationOnce(async () => {
				f.change([other]);
				throw error;
			});
			await submit();
			expect(said()).toBe(words);
			expect(view.el.textContent).not.toContain("The key is saved");
			expect(f.defaults.set).not.toHaveBeenCalled();
			view.dispose();
		}
	});

	it("reads the list again before it says that a save failed", async () => {
		const f = await open([]);
		await openForm();
		box(0).click();
		f.vault.save.mockImplementationOnce(async () => {
			f.change([key({ loginId: id(76) })]);
			throw new TypeError("Failed to fetch");
		});
		await submit();
		expect(form()).toBeNull();
		expect(view.el.textContent).toContain("The key is saved.");
		view.dispose();

		const g = await open([]);
		await openForm();
		box(0).click();
		g.vault.save.mockRejectedValue(new TypeError("Failed to fetch"));
		await submit();
		expect(said()).toBe("The key could not be saved. Paste it and try again.");
		g.client.listClaudeLogins.mockRejectedValueOnce(new Error("offline"));
		await submit();
		expect(said()).toBe("Qorpera could not see whether the key was saved. Press Refresh before you try again.");
	});

	it.each(["claude-opus-5-5", "claude-opus-5-6"])(
		"makes Claude (%s) the default for chats and coding only when the member ticks it, and keeps a Claude model they chose",
		async (opus) => {
			const f = await open([plan()], {
				defaults: { storedCodingModel: "claude-fable-5-2", conversationModels: ["gpt-6.3-astra", opus] },
			});
			await openForm();
			expect(form().textContent).toContain(
				"New Claude work then uses the key instead of work@example.com. The key then pays for Fable 5.2 for coding, which you already chose.",
			);
			expect(box(1).checked).toBe(false);
			box(0).click();
			box(1).click();
			await submit();
			expect(f.vault.save.mock.calls[0]![0]).toMatchObject({ monthlyCapCents: null, use: true });
			expect(f.defaults.set).toHaveBeenCalledTimes(1);
			expect(f.defaults.set.mock.calls[0]![0]).toMatchObject({
				conversationModel: opus,
				expectedVersion: 4,
			});
			expect(f.defaults.set.mock.calls[0]![0]).not.toHaveProperty("codingModel");
			expect(f.changed).toHaveBeenCalled();
			expect(card(id(76)).querySelector(".badge")!.textContent).toBe("In use");
		},
	);

	it("says so when the key is saved but the default models could not be changed", async () => {
		const f = await open([], { defaults: { conversationModels: ["gpt-6.3-astra"] } });
		await openForm();
		box(0).click();
		box(1).click();
		await submit();
		expect(f.defaults.set).not.toHaveBeenCalled();
		expect(view.el.textContent).toContain(
			"The key is saved and in use. Choose Claude under Default models to use it for new chats and coding.",
		);
	});

	it("names the setting in Danish when the default models could not be changed", async () => {
		setLanguagePreference("da");
		await open([], { defaults: { conversationModels: ["gpt-6.3-astra"] } });
		picker()
			.find((item) => item.textContent === "Claude API-nøgle")!
			.click();
		await settle();
		box(0).click();
		box(1).click();
		await submit();
		expect(view.el.textContent).toContain(
			"Nøglen er gemt og i brug. Vælg Claude under Standardmodeller for at bruge den til nye chats og kodning.",
		);
	});

	it("can be added where no other account can", async () => {
		await open([], { connect: false });
		expect(view.el.textContent).not.toContain("Adding accounts is not available yet.");
		expect(
			picker()
				.filter((item) => !item.disabled)
				.map((item) => item.textContent),
		).toEqual(["Claude API key"]);
	});
});

describe("the key's card", () => {
	it("shows the hint, what it spent and its limit, and none of a plan's usage", async () => {
		const f = await open([key({ inUse: true })], { readable: true });
		expect(card(id(74)).querySelector("strong")!.textContent).toBe("Claude API key In use");
		expect(card(id(74)).textContent).toContain("Key …cdef");
		expect(card(id(74)).textContent).toContain("$12.40 of $50 this month (Qorpera's estimate)");
		expect(buttons(card(id(74)))).toEqual(["Replace key", "Remove key", "Change limit"]);
		expect(card(id(74)).querySelector(".connection-usage")).toBeNull();
		press(view.el, "Refresh");
		await settle();
		expect(f.client.readClaude).not.toHaveBeenCalled();
		expect(view.el.textContent).not.toContain("Usage could not be refreshed");
		view.dispose();
		await open([key({ monthlyCapCents: null })]);
		expect(card(id(74)).textContent).toContain("$12.40 this month (Qorpera's estimate)");
	});

	it("reads only the plan's usage when the member has both", async () => {
		const f = await open([plan(), key()], { readable: true });
		await settle();
		expect(f.client.readClaude.mock.calls.map(([request]: unknown[]) => request)).toEqual([
			{ loginId: id(70), force: false },
		]);
	});

	it("changes the limit in place", async () => {
		const f = await open([key({ inUse: true })]);
		press(card(id(74)), "Change limit");
		const amount = () => card(id(74)).querySelector<HTMLInputElement>('input[type="number"]')!;
		expect(amount().value).toBe("50");
		amount().value = "0.2";
		card(id(74)).querySelector("form")!.requestSubmit();
		expect(card(id(74)).textContent).toContain("Set a monthly limit from $1 to $100,000");
		amount().value = "80";
		card(id(74)).querySelector("form")!.requestSubmit();
		await settle();
		expect(f.vault.setCap).toHaveBeenCalledWith(id(74), 8000, expect.any(AbortSignal));
		expect(card(id(74)).textContent).toContain("$12.40 of $80 this month");
	});

	it("says why it waits, and offers Try again for every reason but the monthly limit", async () => {
		const time = fmtTime(LATER);
		for (const [login, words, again] of [
			[
				{ hold: { reason: "cap", until: LATER } },
				`You reached your monthly limit for Claude. Work goes on ${fmtDate(LATER)}, or when you raise the limit.`,
				false,
			],
			[
				{ hold: { reason: "credit", until: LATER } },
				"Your Anthropic account is out of credit. Add credit there, then press Try again.",
				true,
			],
			[
				{ hold: { reason: "own_limit", until: LATER } },
				`You reached the limit you set at Anthropic. Work goes on ${time}.`,
				true,
			],
			[
				{ hold: { reason: "anthropic_cap", until: LATER } },
				`Your Anthropic account reached its spending limit. Work goes on ${time}.`,
				true,
			],
			[
				{ hold: { reason: "busy", until: LATER } },
				`Anthropic gets too many requests on your API key right now. Work goes on ${time}.`,
				true,
			],
			[
				{ hold: { reason: "other", until: LATER } },
				`Your Claude API key can't pay right now. Work goes on ${time}.`,
				true,
			],
			[
				{ trouble: "credit" },
				"Your Anthropic account is out of credit. Add credit there, then press Try again.",
				true,
			],
		] as const) {
			const f = await open([key({ inUse: true, ...login })]);
			expect(card(id(74)).textContent).toContain(words);
			expect(buttons(card(id(74))).includes("Try again")).toBe(again);
			if (again) {
				press(card(id(74)), "Try again");
				await settle();
				expect(f.vault.retry).toHaveBeenCalledWith(id(74), expect.any(AbortSignal));
				expect(card(id(74)).textContent).not.toContain(words);
			}
			view.dispose();
		}
	});

	it("asks for a new key when this one is dead, never for a sign-in", async () => {
		await open([key({ inUse: true, needsSignIn: true })]);
		expect(card(id(74)).textContent).toContain("This key no longer works. Replace it with a new one.");
		expect(buttons(card(id(74)))).toEqual(["Replace key", "Remove key", "Change limit"]);
		expect(view.el.textContent).not.toMatch(/Sign in again|sign-in/);
	});

	it("replaces a working key with nothing but the new key in the form", async () => {
		const f = await open([key({ inUse: true })]);
		press(card(id(74)), "Replace key");
		await settle();
		expect([...form().querySelectorAll("input")].map((item) => item.type)).toEqual(["password"]);
		await submit();
		expect(f.vault.save.mock.calls[0]![0]).toEqual({
			apiKey: KEY,
			monthlyCapCents: null,
			use: false,
			replace: true,
		});
		expect(f.defaults.set).not.toHaveBeenCalled();
	});

	it("closes the replace form when the key it replaces is gone, so a limit is asked for again", async () => {
		const f = await open([key({ inUse: true })]);
		press(card(id(74)), "Replace key");
		await settle();
		const input = field();
		input.value = KEY;
		press(card(id(74)), "Remove key");
		press(card(id(74)).querySelector(".is-ready")!, "Remove key");
		await settle();
		await settle();
		expect([form(), input.value]).toEqual([null, ""]);
		expect(view.el.textContent).toContain("The key you were replacing is gone. Add the new one with Add account.");
		await openForm();
		await submit();
		expect(said()).toContain("Set a monthly limit");
		expect(f.vault.save).not.toHaveBeenCalled();
		view.dispose();

		const g = await open([key({ inUse: true })]);
		press(card(id(74)), "Replace key");
		await settle();
		g.vault.save.mockImplementationOnce(async () => {
			g.change([]);
			throw new CloudRpcError("qorpera_begin_claude_key_save", { code: "55000", message: "x" }, 400);
		});
		await submit();
		await settle();
		expect(form()).toBeNull();
	});

	it("says that a removed key still exists at Anthropic, and asks first", async () => {
		const f = await open([key({ inUse: true })]);
		press(card(id(74)), "Remove key");
		expect(f.client.signOutClaude).not.toHaveBeenCalled();
		const strip = () => card(id(74)).querySelector(".is-ready")!;
		expect(strip().textContent).toContain("The key still exists at Anthropic. Delete it there too.");
		press(strip(), "Remove key");
		await settle();
		expect(f.client.signOutClaude).toHaveBeenCalledWith(id(74), expect.any(AbortSignal), undefined);
		view.dispose();
		const g = await open([key({ inUse: true }), plan({ inUse: false })]);
		press(card(id(74)), "Remove key");
		expect(strip().textContent).toContain("New Claude work moves to work@example.com.");
		press(strip(), "Remove key");
		await settle();
		expect(g.client.signOutClaude).toHaveBeenCalledWith(id(74), expect.any(AbortSignal), id(70));
	});
});

describe("from a plan to a key", () => {
	const strip = (loginId: string) => card(loginId).querySelector<HTMLElement>(".is-ready")!;

	it("says that it costs money before Use this moves anything", async () => {
		const f = await open([plan(), key()]);
		press(card(id(74)), "Use this");
		await settle();
		expect(f.client.useClaude).not.toHaveBeenCalled();
		expect(strip(id(74)).textContent).toContain(`Use your API key for new Claude work?${COSTS}`);
		press(strip(id(74)), "Cancel");
		expect(strip(id(74))).toBeNull();
		press(card(id(74)), "Use this");
		press(strip(id(74)), "Use the key");
		await settle();
		expect(f.client.useClaude).toHaveBeenCalledWith(id(74), expect.any(AbortSignal), true);
		expect(card(id(74)).querySelector(".badge")!.textContent).toBe("In use");
	});

	it("asks the same when only the cloud knows that it is a key", async () => {
		const f = await open([plan(), plan({ loginId: id(72), providerAccountEmail: "home@example.com", inUse: false })]);
		f.client.useClaude.mockRejectedValueOnce(
			new CloudRpcError("qorpera_use_claude_login", { code: "QRC05", message: "x" }, 409),
		);
		press(card(id(72)), "Use this");
		await settle();
		expect(strip(id(72)).textContent).toContain(COSTS);
		expect(view.el.textContent).not.toContain("could not be switched");
		press(strip(id(72)), "Use the key");
		await settle();
		expect(f.client.useClaude).toHaveBeenLastCalledWith(id(72), expect.any(AbortSignal), true);
	});

	it("signs out of the only plan without turning the key on, unless the member says so", async () => {
		const f = await open([plan(), key()]);
		press(card(id(70)), "Sign out");
		expect(strip(id(70)).textContent).toContain(`You can use your API key for new Claude work instead. ${COSTS}`);
		expect(buttons(strip(id(70)))).toEqual(["Sign out", "Sign out and use the key", "Cancel"]);
		press(strip(id(70)), "Sign out");
		await settle();
		expect(f.client.signOutClaude).toHaveBeenCalledWith(id(70), expect.any(AbortSignal), undefined, { none: true });
		expect(card(id(74)).textContent).toContain("Not in use.");
		expect(buttons(card(id(74)))).toContain("Use this");
		view.dispose();
		const g = await open([plan(), key()]);
		press(card(id(70)), "Sign out");
		press(strip(id(70)), "Sign out and use the key");
		await settle();
		expect(g.client.signOutClaude).toHaveBeenCalledWith(id(70), expect.any(AbortSignal), id(74), {
			costsMoney: true,
		});
	});

	it("offers no way to a key while keys are switched off, but still removes it", async () => {
		const f = await open([plan(), key()], { keyOpen: false });
		expect(buttons(card(id(74)))).toEqual(["Remove key", "Change limit"]);
		press(card(id(70)), "Sign out");
		expect(view.el.textContent).not.toContain(COSTS);
		press(strip(id(70)), "Sign out");
		await settle();
		expect(f.client.signOutClaude).toHaveBeenCalledWith(id(70), expect.any(AbortSignal), undefined, { none: true });
	});

	it("moves to another plan as before, and offers the key only beside it", async () => {
		const f = await open([
			plan(),
			plan({ loginId: id(72), providerAccountEmail: "home@example.com", inUse: false }),
			key(),
		]);
		press(card(id(70)), "Sign out");
		expect(strip(id(70)).textContent).toContain("New Claude work moves to home@example.com.");
		press(strip(id(70)), "Sign out");
		await settle();
		expect(f.client.signOutClaude).toHaveBeenCalledWith(id(70), expect.any(AbortSignal), id(72));
	});

	it("can turn on a plan that is alone and not in use", async () => {
		await open([plan({ inUse: false })]);
		expect(card(id(70)).textContent).toContain("Not in use.");
		expect(buttons(card(id(70)))).toEqual(["Use this", "Sign out"]);
	});
});

describe("a key in the wrong place", () => {
	it("never leaves the sign-in code box", async () => {
		const f = await open([]);
		picker()
			.find((item) => item.textContent === "Claude")!
			.click();
		await settle();
		const code = () => view.el.querySelector<HTMLInputElement>(".connection-code input")!;
		code().value = KEY;
		code().dispatchEvent(new Event("input"));
		await settle();
		expect(f.submitCode).not.toHaveBeenCalled();
		expect(code().value).toBe("");
		expect(view.el.textContent).toContain(
			"That is an API key, not the code from Claude. Add it with Add account, Claude API key.",
		);
	});
});

it("has Danish for the form, the card and every question", async () => {
	setLanguagePreference("da");
	const f = await open([plan(), key({ hold: { reason: "credit", until: LATER } })]);
	press(card(id(74)), "Brug denne");
	press(card(id(74)), "Fjern nøgle");
	press(card(id(74)), "Skift grænse");
	press(card(id(70)), "Log ud");
	expect(view.el.textContent).toContain("Anthropic sender dig regningen for det, Claude bruger.");
	f.change([]);
	press(view.el, "Opdater");
	await settle();
	picker()
		.find((item) => item.textContent === "Claude API-nøgle")!
		.click();
	await settle();
	expect(form().textContent).toContain("Månedlig grænse");
	expect(untranslated()).toEqual([]);
});
