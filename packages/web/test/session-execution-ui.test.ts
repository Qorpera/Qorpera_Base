// @vitest-environment jsdom
import type { NativeExecutionConnections } from "@qorpera/cloud-client/cloud-native-subscription-control";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompanyController } from "../src/app/company.ts";
import { ConversationView } from "../src/app/views/conversation.ts";
import type {
	WebClaudeLogin,
	WebExecutionConnections,
	WebNativeSubscription,
} from "../src/cloud/native-subscription.ts";
import { AGENT_SEND_SCHEMA, projectTranscript, RUNNER_ENTRY_SCHEMA } from "../src/cloud/transcript.ts";
import type { HostedStaffExecutionActivity, PausedRun } from "../src/cloud/types.ts";
import { fmtTime } from "../src/ui/dom.ts";
import { deferred, fixture, id, profileA, session, settle, staff, team, timestamp, userA, userB } from "./fixtures.ts";

let dispose: (() => void) | undefined;
afterEach(() => {
	dispose?.();
	dispose = undefined;
	document.body.replaceChildren();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

function connections(count = 2): NativeExecutionConnections {
	return {
		computeIdentity: {
			computeIdentityId: id(80),
			ownershipKind: "member",
			ownerUserId: userA.id,
			displayName: "My compute",
			templateKey: "member",
			templateVersion: "1",
			capabilities: ["agent_turn"],
			policy: {},
			status: "active",
			createdAt: timestamp,
			updatedAt: timestamp,
		},
		connections: [80, 81, 82].slice(0, count).map((n) => ({
			connectionId: id(n + 10),
			clientConnectionId: id(n + 110),
			connectionVersion: 1,
			provider: "openai",
			nativeHarness: "codex-cli",
			authorizationState: "active",
			maxNativeConcurrency: 1,
			billingSource: "subscription",
			consentVersion: "1",
			consentedAt: timestamp,
			connectionStatus: "active",
			sponsorBindingId: id(n + 20),
			sponsorVersion: 1,
			policy: { implementationStatus: "supported", enablementStatus: "enabled", policyVersion: 1 },
		})),
	};
}
function withSponsorVersion(observed: NativeExecutionConnections, sponsorVersion: number): NativeExecutionConnections {
	return { ...observed, connections: observed.connections.map((c) => ({ ...c, sponsorVersion })) };
}
/** Account selection is automatic; there must never be a conversation picker. */
function selector(): HTMLSelectElement | null {
	return document.querySelector<HTMLSelectElement>('[aria-label="Model account for this conversation"]');
}
function withUsage(remaining: readonly (number | undefined)[]): NativeExecutionConnections {
	const observed = connections(Math.max(2, remaining.length));
	return {
		...observed,
		connections: observed.connections.map((connection, index) => ({
			...connection,
			providerAccountReference: `codex-cli:${"a".repeat(64)}`,
			...(remaining[index] === undefined
				? {}
				: {
						providerAccountUsage: {
							observedAt: new Date().toISOString(),
							windows: [
								{
									id: "primary" as const,
									label: "5 hours",
									usedPercent: 100 - remaining[index]!,
									resetAt: "2099-01-01T00:00:00.000Z",
								},
							],
						},
					}),
		})),
	};
}

function setup(
	room = false,
	observed: NativeExecutionConnections = connections(),
	selectSessionAccount?: WebNativeSubscription["selectSessionAccount"],
	refreshAccountMetadata?: WebNativeSubscription["refreshAccountMetadata"],
	chooseSessionAccount?: WebNativeSubscription["chooseSessionAccount"],
	more: Pick<
		WebNativeSubscription,
		"countSessionsOnAccount" | "chooseSessionsAccount" | "listClaudeLogins" | "useClaude"
	> = {},
) {
	const f = fixture();
	const company = new CompanyController(f.api, profileA, userA.id);
	company.store.set({
		team,
		staff: [staff],
		sessions: [
			{
				...session,
				staffAgentId: room ? undefined : staff.id,
				executionScope: room ? { roomId: id(190) } : undefined,
			},
		],
		loading: false,
	});
	const listConnections = vi.fn(async () => structuredClone(observed));
	const native: WebNativeSubscription = {
		onboardingAvailable: false,
		beginProviderLogin: vi.fn(),
		listConnections,
		...(selectSessionAccount ? { selectSessionAccount } : {}),
		...(refreshAccountMetadata ? { refreshAccountMetadata } : {}),
		...(chooseSessionAccount ? { chooseSessionAccount } : {}),
		...more,
		requestSessionTurn: vi.fn(),
		createMemberSponsor: vi.fn(),
		revokeConnection: vi.fn(),
	};
	const sendMessage = vi.fn(async () => true);
	const read = vi.fn(async () => ({ sessionId: session.sessionId, staffAgentId: staff.id, run: null }));
	const cancel = vi.fn(async () => "cancelled" as const);
	const view = new ConversationView(company, session.sessionId, {
		nativeSubscription: native,
		sendMessage,
		runControl: room ? { read, cancel } : undefined,
	});
	document.body.append(view.el);
	dispose = () => {
		view.dispose();
		company.stop();
	};
	const sponsor = () => company.conversation(session.sessionId).get().executionSponsor;
	const send = () => view.el.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!;
	return {
		...f,
		company,
		native,
		listConnections,
		view,
		sendMessage,
		read,
		cancel,
		sponsor,
		send,
	};
}
/** Accounts are re-read when the member returns to the window; there is no refresh button. */
function refresh(): void {
	window.dispatchEvent(new Event("focus"));
}
function type(view: ConversationView, text: string): void {
	const input = view.el.querySelector("textarea")!;
	input.value = text;
	input.dispatchEvent(new Event("input"));
}
function buttonNamed(view: ConversationView, label: string): HTMLButtonElement | undefined {
	return [...view.el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
}
const CONNECT_HINT = "Connect a model account in Settings → AI subscriptions to send messages.";
const OUT_OF_USAGE = `Out of usage until ${fmtTime("2099-01-01T00:00:00.000Z")}`;

describe("a spectator", () => {
	it("is shown no model accounts or usage, only that they read along", async () => {
		const f = setup(false, connections(0));
		await settle();
		expect(f.view.el.textContent).toContain(CONNECT_HINT);
		f.company.store.set({ team: { ...team, role: "viewer", capabilities: { ...team.capabilities, write: false } } });
		refresh();
		await settle();
		expect(f.view.el.textContent).not.toContain(CONNECT_HINT);
		expect(f.view.el.textContent).not.toContain("AI subscriptions");
		expect(f.view.el.textContent).toContain("You're a spectator: you read along, and the founders write.");
	});
});

describe("reading the accounts", () => {
	const showing = (state: DocumentVisibilityState) =>
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
	afterEach(() => {
		Reflect.deleteProperty(document, "visibilityState");
	});

	it("does not ask again for the accounts it just read before it refreshes their usage", async () => {
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const hydrate = vi.fn(async () => {});
		const observed = withUsage([80, 40]);
		const f = setup(true, observed, select, hydrate);
		await settle();
		expect(hydrate).toHaveBeenCalledTimes(1);
		expect(hydrate.mock.calls[0]).toEqual([expect.any(AbortSignal), false, observed]);
		expect(f.listConnections).toHaveBeenCalledTimes(1);
	});

	it("asks on no clock while the tab is hidden, and at once when it is back", async () => {
		vi.useFakeTimers();
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const f = setup(true, withUsage([80, 40]), select);
		await settle();
		const reads = () => [select.mock.calls.length, f.listConnections.mock.calls.length];
		showing("hidden");
		const before = reads();
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		// 7 Nov 2026: a thread left open in a hidden tab asked twice a minute all night, at 102 ms a call.
		expect(reads()).toEqual(before);
		showing("visible");
		document.dispatchEvent(new Event("visibilitychange"));
		await settle();
		expect(reads()).toEqual([before[0]! + 1, before[1]! + 1]);
		// Back on the clock.
		await vi.advanceTimersByTimeAsync(30_000);
		expect(reads()).toEqual([before[0]! + 2, before[1]! + 2]);
	});

	it("reads on its clock after a return no event told of", async () => {
		vi.useFakeTimers();
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const f = setup(true, withUsage([80, 40]), select);
		await settle();
		showing("hidden");
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		const before = f.listConnections.mock.calls.length;
		showing("visible");
		await vi.advanceTimersByTimeAsync(30_000);
		expect(f.listConnections.mock.calls.length).toBe(before + 1);
	});
});

describe("room startup usage refresh", () => {
	it("selects a known eligible account and sends while the optional usage probe remains pending", async () => {
		const pending = deferred<void>();
		const hydrate = vi.fn(() => pending.promise);
		const select = vi.fn(async () => id(90));
		const f = setup(false, connections(), select, hydrate);
		await settle();
		expect(hydrate).toHaveBeenCalledTimes(1);
		expect(select).toHaveBeenCalledOnce();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		type(f.view, "Send without waiting for usage");
		await settle();
		expect(f.send().disabled).toBe(false);
		f.send().click();
		await settle();
		expect(f.sendMessage).toHaveBeenCalledExactlyOnceWith(
			session.sessionId,
			"Send without waiting for usage",
			expect.any(AbortSignal),
		);
		expect(select.mock.calls.length).toBeGreaterThan(1);
		expect(hydrate).toHaveBeenCalledTimes(1);
	});
	it("keeps send disabled, without a status message, until authoritative selection resolves", async () => {
		const pending = deferred<string>();
		const select = vi.fn(() => pending.promise);
		const f = setup(false, connections(), select);
		await settle();
		type(f.view, "Keep my draft");
		await settle();
		expect(f.send().disabled).toBe(true);
		expect(f.view.el.querySelector(".session-execution [role='status']")).toBeNull();
		pending.resolve(id(90));
		await settle();
		expect(f.send().disabled).toBe(false);
	});
	it("keeps eligible accounts usable after a failed optional probe without rapidly retrying it", async () => {
		const hydrate = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
		const select = vi.fn(async () => id(90));
		const f = setup(false, connections(), select, hydrate);
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		type(f.view, "Hello");
		await settle();
		expect(f.send().disabled).toBe(false);
		expect(f.view.el.textContent).not.toContain("Model accounts are unavailable");
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(hydrate).toHaveBeenCalledOnce();
		expect(f.send().disabled).toBe(false);
	});
	it("polls and follows the cloud's account choice without overlapping a slow optional probe", async () => {
		vi.useFakeTimers();
		const pending = deferred<void>();
		const hydrate = vi.fn(() => pending.promise);
		const select = vi.fn(async () => id(90));
		const f = setup(true, withUsage([80, 40]), select, hydrate);
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		select.mockResolvedValue(id(91));
		f.listConnections.mockResolvedValue(withUsage([0, 40]));
		await vi.advanceTimersByTimeAsync(30_000);
		expect(f.sponsor()?.connectionId).toBe(id(91));
		await vi.advanceTimersByTimeAsync(90_000);
		expect(hydrate).toHaveBeenCalledOnce();
		expect(select).toHaveBeenCalledTimes(5);
		// Successful hydration can discover that the second account is now exhausted.
		select.mockResolvedValue(id(90));
		f.listConnections.mockResolvedValue(withUsage([80, 0]));
		pending.resolve();
		await settle();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(hydrate).toHaveBeenCalledOnce();
	});
	it("offers the retry of an uncertain app's note, whose text opens with the app's line", async () => {
		const f = setup();
		await settle();
		f.company.conversation(session.sessionId).set({
			draft: "Hello",
			answering: "app:orders-board#1043 · Lund, A",
			retrySend: {
				clientInputId: id(150),
				clientRequestId: id(150),
				text: "> app:orders-board#1043 · Lund, A\n\nHello",
				files: [],
				executionSponsor: f.sponsor()!,
			},
		});
		await settle();
		expect(f.send().disabled).toBe(false);
		// Without the app's line it is another message, which waits for the retry to be settled.
		f.company.conversation(session.sessionId).set({ answering: undefined });
		await settle();
		expect(f.send().disabled).toBe(true);
	});
	it("does not send when the note's line changes during an explicit account check", async () => {
		const f = setup();
		await settle();
		f.company.conversation(session.sessionId).set({ answering: "app:orders-board#1043 · Lund, A" });
		type(f.view, "Young couples");
		await settle();
		const pending = deferred<NativeExecutionConnections>();
		f.listConnections.mockImplementationOnce(() => pending.promise);
		refresh();
		f.view.el.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		f.company.conversation(session.sessionId).set({ answering: "app:orders-board#1044 · Berg, B" });
		pending.resolve(connections());
		await settle();
		expect(f.sendMessage).not.toHaveBeenCalled();
	});
	it("sends what Enter pressed a moment before Send opened, if the text is still the same", async () => {
		const f = setup();
		await settle();
		const pending = deferred<NativeExecutionConnections>();
		f.listConnections.mockImplementationOnce(() => pending.promise);
		refresh();
		type(f.view, "Hello");
		const field = f.view.el.querySelector("textarea")!;
		expect(f.send().disabled).toBe(true);
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		expect(f.sendMessage).not.toHaveBeenCalled();
		pending.resolve(connections());
		await settle();
		expect(f.sendMessage).toHaveBeenCalledOnce();
	});
	it.each(["the note's line", "the files"] as const)(
		"does not send what Enter held when %s changed before Send opened",
		async (change) => {
			const f = setup();
			await settle();
			const pending = deferred<NativeExecutionConnections>();
			f.listConnections.mockImplementationOnce(() => pending.promise);
			refresh();
			type(f.view, "Hello");
			f.view.el
				.querySelector("textarea")!
				.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			f.company
				.conversation(session.sessionId)
				.set(
					change === "the note's line"
						? { answering: "app:orders-board#1043 · Lund, A" }
						: { attachments: [new File(["bytes"], "image.png", { type: "image/png" })] },
				);
			pending.resolve(connections());
			await settle();
			expect(f.sendMessage).not.toHaveBeenCalled();
		},
	);
	it("does not cancel a send when a newly due optional probe resolves during its account check", async () => {
		vi.useFakeTimers();
		const hydrate = vi.fn(async () => {});
		const select = vi.fn(async () => id(90));
		const observed = withUsage([80, 40]);
		observed.connections[0]!.providerAccountUsage!.windows[0]!.resetAt = new Date(Date.now() + 30_000).toISOString();
		const f = setup(true, observed, select, hydrate);
		await settle();
		await vi.advanceTimersByTimeAsync(1_000);
		type(f.view, "Send after the metadata interval");
		await settle();
		// Pass the known reset without firing the background poll first.
		vi.setSystemTime(Date.now() + 60_000);
		f.send().click();
		await settle();
		expect(hydrate).toHaveBeenCalledTimes(2);
		expect(f.sendMessage).toHaveBeenCalledExactlyOnceWith(
			session.sessionId,
			"Send after the metadata interval",
			expect.any(AbortSignal),
		);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(f.sendMessage).toHaveBeenCalledOnce();
	});
	it.each(["retry", "sending"] as const)("keeps account identity when a probe finishes during %s", async (mode) => {
		vi.useFakeTimers();
		const pending = deferred<void>();
		const hydrate = vi.fn(() => pending.promise);
		const select = vi.fn(async () => id(90));
		const f = setup(true, withUsage([80, 40]), select, hydrate);
		await settle();
		const original = f.sponsor()!;
		const retained = {
			clientInputId: id(150),
			clientRequestId: id(150),
			text: "Hello",
			files: [],
			executionSponsor: original,
		};
		f.company.conversation(session.sessionId).set({
			draft: "Hello",
			...(mode === "retry" ? { retrySend: retained } : { sending: true }),
		});
		select.mockResolvedValue(id(91));
		f.listConnections.mockResolvedValue(withUsage([0, 80]));
		pending.resolve();
		await settle();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(select).toHaveBeenCalledOnce();
		expect(f.sponsor()).toBe(original);
		if (mode === "retry") expect(f.company.conversation(session.sessionId).get().retrySend).toBe(retained);
	});
	it.each(["disposed", "access lost"] as const)(
		"aborts the optional probe when %s and ignores its late result",
		async (mode) => {
			vi.useFakeTimers();
			const pending = deferred<void>();
			const hydrate = vi.fn<NonNullable<WebNativeSubscription["refreshAccountMetadata"]>>(() => pending.promise);
			const select = vi.fn(async () => id(90));
			const f = setup(true, withUsage([80, 40]), select, hydrate);
			await settle();
			const signal = hydrate.mock.calls[0]![0]!;
			expect(signal.aborted).toBe(false);
			if (mode === "disposed") f.view.dispose();
			else f.company.store.set({ accessLost: true });
			await settle();
			expect(signal.aborted).toBe(true);
			pending.resolve();
			await settle();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(select).toHaveBeenCalledOnce();
			expect(f.listConnections).toHaveBeenCalledOnce();
		},
	);
});

describe("conversation execution account", () => {
	it("reads the accounts again by itself after a failed read, sooner first, and at once when the tab comes back", async () => {
		vi.useFakeTimers();
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const f = setup(true, withUsage([80, 40]), select);
		await settle();
		type(f.view, "Hello");
		await settle();
		expect(f.send().disabled).toBe(false);
		// 3 Nov 2026: one failed read locked the composer until the page was reloaded.
		f.listConnections.mockRejectedValue(new Error("Failed to fetch"));
		refresh();
		await settle();
		expect(f.send().disabled).toBe(true);
		expect(f.view.el.textContent).toContain("Model accounts are unavailable. Trying again…");
		const reads = () => f.listConnections.mock.calls.length;
		let before = reads();
		await vi.advanceTimersByTimeAsync(1_999);
		expect(reads()).toBe(before);
		await vi.advanceTimersByTimeAsync(1);
		expect(reads()).toBe(before + 1);
		// Still failing: the next wait is longer (5 s), and the line stays up while it reads again.
		expect(f.view.el.textContent).toContain("Model accounts are unavailable. Trying again…");
		before = reads();
		await vi.advanceTimersByTimeAsync(4_999);
		expect(reads()).toBe(before);
		f.listConnections.mockResolvedValue(withUsage([80, 40]));
		await vi.advanceTimersByTimeAsync(1);
		expect(reads()).toBe(before + 1);
		expect(f.view.el.textContent).not.toContain("Model accounts are unavailable");
		expect(f.send().disabled).toBe(false);
		// A success starts the waits over; a tab coming back reads at once.
		f.listConnections.mockRejectedValue(new Error("Failed to fetch"));
		refresh();
		await settle();
		expect(f.send().disabled).toBe(true);
		f.listConnections.mockResolvedValue(withUsage([80, 40]));
		before = reads();
		document.dispatchEvent(new Event("visibilitychange"));
		await settle();
		expect(reads()).toBe(before + 1);
		expect(f.send().disabled).toBe(false);
	});

	it("does not select Claude even when its reported allowance exceeds Codex", async () => {
		const observed = withUsage([20, 100]);
		observed.connections[1]!.provider = "anthropic";
		observed.connections[1]!.nativeHarness = "claude-code";
		const f = setup(true, observed);
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		f.listConnections.mockResolvedValue({ ...observed, connections: [observed.connections[1]!] });
		refresh();
		await settle();
		type(f.view, "Hello");
		expect(f.send().disabled).toBe(true);
	});

	it("polls the authoritative selection without window focus and waits on an exhausted account", async () => {
		vi.useFakeTimers();
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const choose = vi.fn(async (_session: string, connection: string) => connection);
		const f = setup(true, withUsage([80, 40]), select, undefined, choose);
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		// The cloud keeps the conversation's account at its limit (20260930059000); a message waits on it (20260930575000).
		f.listConnections.mockResolvedValue(withUsage([0, 40]));
		await vi.advanceTimersByTimeAsync(30_000);
		expect(f.sponsor()?.connectionId).toBe(id(90));
		type(f.view, "Hello");
		await settle();
		expect(f.send().disabled).toBe(false);
		expect(f.view.el.textContent).toContain(OUT_OF_USAGE);
		expect(f.view.el.textContent).not.toContain("Your model accounts have reached");
		expect(f.view.el.textContent).not.toContain("Choose a login to continue.");
		// The member disconnected that account: the cloud gives the conversation no account until the member picks one.
		select.mockResolvedValue(undefined);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(f.view.el.textContent).toContain("Choose a login to continue.");
		expect(f.send().disabled).toBe(true);
		expect(choose).not.toHaveBeenCalled();
		select.mockResolvedValue(id(91));
		buttonNamed(f.view, "Use Model account 1")!.click();
		await settle();
		expect(choose).toHaveBeenCalledExactlyOnceWith(session.sessionId, id(91), expect.any(AbortSignal));
		expect(f.sponsor()?.connectionId).toBe(id(91));
		expect(select).toHaveBeenCalledTimes(4);
	});

	it("resumes sending at a known quota reset before the next regular poll", async () => {
		vi.useFakeTimers();
		const resetAt = Date.now() + 10_000;
		const observed = withUsage([0, 0]);
		observed.connections[0]!.usageLimitResetAt = new Date(resetAt).toISOString();
		observed.connections[0]!.providerAccountUsage!.windows[0]!.resetAt = new Date(resetAt).toISOString();
		const select = vi.fn(async () => (Date.now() >= resetAt ? id(90) : undefined));
		const f = setup(true, observed, select);
		await settle();
		type(f.view, "Waiting for reset");
		expect(f.send().disabled).toBe(true);
		await vi.advanceTimersByTimeAsync(11_000);
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(f.send().disabled).toBe(false);
		expect(select).toHaveBeenCalledTimes(2);
	});

	it("asks for usage once per opened thread and again only once a known reset has passed", async () => {
		vi.useFakeTimers();
		const hydrate = vi.fn(async () => {});
		const select = vi.fn(async () => id(90));
		const observed = withUsage([80, 40]);
		const resetAt = Date.now() + 200_000;
		observed.connections[0]!.providerAccountUsage!.windows[0]!.resetAt = new Date(resetAt).toISOString();
		const f = setup(true, observed, select, hydrate);
		await settle();
		expect(hydrate).toHaveBeenCalledOnce();
		type(f.view, "Hello");
		await settle();
		f.send().click();
		await settle();
		expect(f.sendMessage).toHaveBeenCalledOnce();
		// An idle thread never asks on a clock: the account poll keeps running alone.
		await vi.advanceTimersByTimeAsync(150_000);
		expect(hydrate).toHaveBeenCalledOnce();
		expect(select.mock.calls.length).toBeGreaterThan(3);
		// The reset passes: one new observation, then quiet again.
		await vi.advanceTimersByTimeAsync(51_000);
		expect(hydrate).toHaveBeenCalledTimes(2);
		f.listConnections.mockResolvedValue(withUsage([80, 40]));
		await vi.advanceTimersByTimeAsync(300_000);
		expect(hydrate).toHaveBeenCalledTimes(2);
	});

	it.each(["retry", "sending"] as const)("never automatically switches an account during %s", async (mode) => {
		vi.useFakeTimers();
		const select = vi.fn(async () => id(90));
		const hydrate = vi.fn(async () => {});
		const f = setup(true, withUsage([80, 40]), select, hydrate);
		await settle();
		const original = f.sponsor()!;
		const retained = {
			clientInputId: id(150),
			clientRequestId: id(150),
			text: "Hello",
			files: [],
			executionSponsor: original,
		};
		f.company.conversation(session.sessionId).set({
			draft: "Hello",
			...(mode === "retry" ? { retrySend: retained } : { sending: true }),
		});
		select.mockResolvedValue(id(91));
		f.listConnections.mockResolvedValue(withUsage([0, 80]));
		await vi.advanceTimersByTimeAsync(90_000);
		expect(select).toHaveBeenCalledOnce();
		expect(hydrate).toHaveBeenCalledOnce();
		expect(f.sponsor()).toBe(original);
		if (mode === "retry") expect(f.company.conversation(session.sessionId).get().retrySend).toBe(retained);
	});

	it.each(["disposed", "access lost"] as const)("stops scheduled account checks when %s", async (mode) => {
		vi.useFakeTimers();
		const select = vi.fn(async () => id(90));
		const hydrate = vi.fn(async () => {});
		const f = setup(true, withUsage([80, 40]), select, hydrate);
		await settle();
		if (mode === "disposed") f.view.dispose();
		else f.company.store.set({ accessLost: true });
		await settle();
		const reads = f.listConnections.mock.calls.length;
		await vi.advanceTimersByTimeAsync(120_000);
		expect(f.listConnections).toHaveBeenCalledTimes(reads);
		expect(select).toHaveBeenCalledOnce();
		expect(hydrate).toHaveBeenCalledOnce();
	});

	it("keeps group-chat text and the member's own account without single-agent run or turn history", async () => {
		const f = setup(true);
		await settle();
		const state = f.company.conversation(session.sessionId);
		state.set({
			draft: "Hello team",
			projection: {
				...state.get().projection,
				items: [
					{
						kind: "member",
						id: id(191),
						sequence: 1,
						authorUserId: userA.id,
						text: "Earlier room message",
						attachmentCount: 0,
						createdAt: timestamp,
					},
				],
			},
		});
		await settle();
		expect(f.view.el.querySelector(".messages")!.textContent).toContain("Earlier room message");
		expect(f.view.el.textContent).not.toContain("Execution history");
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(f.send().disabled).toBe(false);
		f.send().click();
		await settle();
		refresh();
		await settle();
		expect(f.sendMessage).toHaveBeenCalledExactlyOnceWith(session.sessionId, "Hello team", expect.any(AbortSignal));
		expect(f.listConnections).toHaveBeenCalledTimes(3);
		expect(f.read).not.toHaveBeenCalled();
		expect(f.cancel).not.toHaveBeenCalled();
		expect(f.native.requestSessionTurn).not.toHaveBeenCalled();
		expect(f.native.createMemberSponsor).not.toHaveBeenCalled();
	});

	it("takes picked, pasted and dropped images in group chats once the cloud does", async () => {
		const f = setup(true);
		// The cloud that places group chats in the sidebar also takes their images (20260928030000).
		f.company.store.set({ sidebar: { sections: [], placements: {}, pinned: [], hidden: [], groupChats: true } });
		await settle();
		const image = new File(["image"], "local.png", { type: "image/png" });
		const input = f.view.el.querySelector<HTMLInputElement>('input[type="file"]')!;
		Object.defineProperty(input, "files", { value: [image] });
		input.dispatchEvent(new Event("change"));
		const shell = f.view.el.querySelector(".composer-shell")!;
		const paste = new Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(paste, "clipboardData", { value: { files: [image] } });
		shell.dispatchEvent(paste);
		await settle();
		expect(f.company.conversation(session.sessionId).get().attachments).toEqual([image, image]);
		expect(f.company.roomTargetFor(session.sessionId)).toMatchObject({ agentThread: false, images: true });
		// A room post carries text: images wait for a message.
		expect(f.send().disabled).toBe(true);
		expect(f.view.el.querySelector(".composer")!.textContent).toContain("Add a message to send with the images.");
		f.company.conversation(session.sessionId).set({ draft: "Here is the banner" });
		await settle();
		expect(f.send().disabled).toBe(false);
		f.view.el.querySelector<HTMLButtonElement>(".composer-more")!.click();
		const menu = f.view.el.querySelector<HTMLElement>(".composer-menu")!;
		const attachItem = [...menu.querySelectorAll<HTMLButtonElement>("button")].find(
			(item) => item.textContent === "Attach files",
		)!;
		expect(attachItem.disabled).toBe(false);
		expect(menu.querySelector<HTMLElement>(".composer-menu-note")!.hidden).toBe(true);
		expect(f.view.el.querySelector(".composer")!.textContent).toContain(
			"Images stay on this device until you send. Up to 5 images, 8 MiB total.",
		);
	});
	it("lets images be chosen in a group chat while the cloud's answer is not known yet", async () => {
		const f = setup(true);
		await settle();
		expect(f.company.groupChatImages()).toBeUndefined();
		const image = new File(["image"], "local.png", { type: "image/png" });
		const input = f.view.el.querySelector<HTMLInputElement>('input[type="file"]')!;
		Object.defineProperty(input, "files", { value: [image] });
		input.dispatchEvent(new Event("change"));
		await settle();
		expect(f.company.conversation(session.sessionId).get().attachments).toEqual([image]);
		expect(f.view.el.querySelector<HTMLElement>(".composer-menu-note")!.hidden).toBe(true);
		// With no text yet, the images wait for a message.
		expect(f.view.el.querySelector(".composer")!.textContent).toContain("Add a message to send with the images.");
	});
	it("rejects picker, pasted and dropped images in group chats on a cloud that keeps them text-only", async () => {
		// One login: the menu has no Login row, so it holds no live control.
		const f = setup(true, connections(1));
		// The sidebar read answered without group chats: this cloud keeps them text-only.
		f.company.store.set({ sidebar: { sections: [], placements: {}, pinned: [], hidden: [] } });
		await settle();
		f.company.conversation(session.sessionId).set({ draft: "Keep team text" });
		await settle();
		const image = new File(["image"], "local.png", { type: "image/png" });
		const input = f.view.el.querySelector<HTMLInputElement>('input[type="file"]')!;
		Object.defineProperty(input, "files", { value: [image] });
		input.dispatchEvent(new Event("change"));
		const shell = f.view.el.querySelector(".composer-shell")!;
		const paste = new Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(paste, "clipboardData", { value: { files: [image] } });
		shell.dispatchEvent(paste);
		const drop = new Event("drop", { bubbles: true, cancelable: true });
		Object.defineProperty(drop, "dataTransfer", { value: { files: [image] } });
		shell.dispatchEvent(drop);
		await settle();
		expect(paste.defaultPrevented).toBe(true);
		expect(drop.defaultPrevented).toBe(true);
		expect(f.company.conversation(session.sessionId).get().attachments ?? []).toEqual([]);
		expect(f.company.conversation(session.sessionId).get().draft).toBe("Keep team text");
		const more = f.view.el.querySelector<HTMLButtonElement>(".composer-more")!;
		expect(more.hidden).toBe(false);
		expect(more.disabled).toBe(false);
		more.click();
		const menu = f.view.el.querySelector<HTMLElement>(".composer-menu")!;
		expect(menu.hidden).toBe(false);
		const attachItem = [...menu.querySelectorAll<HTMLButtonElement>("button")].find(
			(item) => item.textContent === "Attach files",
		)!;
		expect(attachItem.disabled).toBe(true);
		expect(menu.querySelector<HTMLElement>(".composer-menu-note")!.hidden).toBe(false);
		expect(menu.querySelector<HTMLElement>(".composer-menu-note")!.textContent).toBe(
			"Images are not supported in group chats. Use Company File.",
		);
		expect(menu.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.hidden).toBe(true);
		expect(document.activeElement).toBe(menu);
		menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		expect(menu.hidden).toBe(true);
		expect(document.activeElement).toBe(more);
		expect(f.view.el.querySelector(".thread-status .notice")).toBeNull();
		expect(f.sendMessage).not.toHaveBeenCalled();
	});
	it("does not attribute a room agent reply to the room title or its human creator", async () => {
		const f = setup(true);
		await settle();
		const execution = { kind: "run" as const, id: id(193), claimantId: id(194), runnerAssignmentId: id(195) };
		f.company.conversation(session.sessionId).set({
			projection: projectTranscript([
				{
					sessionId: session.sessionId,
					eventId: id(192),
					sequence: 1,
					eventType: "message",
					actorUserId: userA.id,
					eventHash: "a".repeat(64),
					createdAt: timestamp,
					execution,
					body: {
						schema: RUNNER_ENTRY_SCHEMA,
						entry: {
							type: "message",
							id: id(192),
							execution,
							message: { role: "assistant", content: [{ type: "text", text: "Room response" }] },
							delivery: { schema: AGENT_SEND_SCHEMA, phase: "final" },
						},
					},
				},
			]),
		});
		await settle();
		const reply = f.view.el.querySelector<HTMLElement>(".from-agent")!;
		expect(reply.querySelector(".message-author")!.textContent).toBe("Agent reply · speaker unavailable");
		expect(reply.getAttribute("aria-label")).toMatch(/^Agent reply · /);
		expect(reply.dataset.sentAt).toBeTruthy();
		expect(reply.getAttribute("aria-label")).not.toContain(session.title);
		expect(reply.getAttribute("aria-label")).not.toContain(f.company.memberName(userA.id));
		expect(reply.textContent).toContain("Room response");
	});

	it("chooses the member's single usable account for them and shows no account controls", async () => {
		const f = setup(false, connections(1));
		expect(f.sponsor()).toBeUndefined();
		await settle();
		expect(f.sponsor()).toMatchObject({ connectionId: id(90), sponsorBindingId: id(100), sponsorVersion: 1 });
		expect(selector()).toBeNull();
		expect(f.view.el.querySelector(".session-execution label")).toBeNull();
		expect(f.view.el.textContent).not.toContain("Execution history");
		expect(f.view.el.textContent).not.toContain(CONNECT_HINT);
		type(f.view, "Hello");
		await settle();
		expect(f.send().disabled).toBe(false);
		expect(f.native.createMemberSponsor).not.toHaveBeenCalled();
		expect(f.native.requestSessionTurn).not.toHaveBeenCalled();
	});

	it("chooses the most remaining allowance once and keeps that account across quota changes", async () => {
		const f = setup(true, withUsage([20, 80]));
		await settle();
		expect(selector()).toBeNull();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		expect(f.view.el.textContent).not.toContain("codex-cli:");
		f.listConnections.mockResolvedValue(withUsage([95, 40]));
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		type(f.view, "Hello");
		await settle();
		f.send().click();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		expect(selector()).toBeNull();

		// Reopening this room retains its account in company conversation state.
		f.view.dispose();
		const reopened = new ConversationView(f.company, session.sessionId, { nativeSubscription: f.native });
		document.body.append(reopened.el);
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		reopened.dispose();

		// A new room independently chooses the current highest allowance.
		const nextSession = {
			...session,
			sessionId: id(192),
			clientSessionId: id(193),
			executionScope: { roomId: id(194) },
		};
		f.company.store.set({ sessions: [...f.company.store.get().sessions, nextSession] });
		const next = new ConversationView(f.company, nextSession.sessionId, { nativeSubscription: f.native });
		document.body.append(next.el);
		await settle();
		expect(f.company.conversation(nextSession.sessionId).get().executionSponsor?.connectionId).toBe(id(90));
		expect(selector()).toBeNull();
		next.dispose();
	});

	it("keeps an exhausted account until it resets and replaces only a disconnected one", async () => {
		const f = setup(true, withUsage([80, 40]));
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		// The payer never changes without the member (20260930059000): no move to the account with room.
		f.listConnections.mockResolvedValue(withUsage([0, 40]));
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		// A message may still be sent: it waits on that account and goes on by itself once it resets (20260930575000).
		type(f.view, "Hello");
		await settle();
		expect(f.send().disabled).toBe(false);
		expect(f.view.el.textContent).toContain(OUT_OF_USAGE);
		expect(f.view.el.textContent).toContain("Keep going with Model account 1");
		f.listConnections.mockResolvedValue(withUsage([30, 40]));
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(f.send().disabled).toBe(false);
		// An owner or admin's disable is not the member's choice: the account stays.
		const disabled = withUsage([30, 40]);
		disabled.connections[0]!.connectionStatus = "disabled";
		f.listConnections.mockResolvedValue(disabled);
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(f.view.el.textContent).toContain(
			"This conversation's model account can't be used right now. Check it in Settings → AI subscriptions.",
		);
		expect(f.view.el.textContent).not.toContain(CONNECT_HINT);
		// An account the member disconnected leaves the conversation waiting for the member's own pick.
		const disconnected = withUsage([30, 40]);
		disconnected.connections[0]!.connectionStatus = "revoked";
		f.listConnections.mockResolvedValue(disconnected);
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(f.send().disabled).toBe(true);
		expect(f.view.el.textContent).toContain("Choose a login to continue.");
		buttonNamed(f.view, "Use Model account 1")!.click();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		expect(f.send().disabled).toBe(false);
		expect(selector()).toBeNull();
	});

	it("lets the member move an exhausted conversation to another of their logins, never on its own", async () => {
		const f = setup(true, withUsage([80, 40]));
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		f.listConnections.mockResolvedValue(withUsage([0, 40]));
		refresh();
		await settle();
		// The conversation keeps its account, and a message waits on it; the other login is offered, not taken.
		expect(f.sponsor()?.connectionId).toBe(id(90));
		type(f.view, "Hello");
		await settle();
		expect(f.send().disabled).toBe(false);
		expect(f.view.el.textContent).toContain(OUT_OF_USAGE);
		expect(f.view.el.textContent).toContain("Keep going with Model account 1");
		expect(f.view.el.querySelector(".usage-wall-more")).toBeNull();
		buttonNamed(f.view, "Continue")!.click();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		expect(f.send().disabled).toBe(false);
		expect(f.view.el.querySelector(".usage-wall")).toBeNull();
	});

	it("offers the member's other login when the conversation's own login is disabled", async () => {
		const f = setup(true, withUsage([80, 40]));
		await settle();
		const disabled = withUsage([30, 40]);
		disabled.connections[0]!.connectionStatus = "disabled";
		f.listConnections.mockResolvedValue(disabled);
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(f.view.el.querySelector(".usage-wall-title")?.textContent).toBe(
			"This conversation's model account can't be used right now. Check it in Settings → AI subscriptions.",
		);
		expect(f.view.el.textContent).toContain("Keep going with Model account 1");
		buttonNamed(f.view, "Continue")!.click();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
	});

	it("offers no other login when the member has none that can pay", async () => {
		const f = setup(true, withUsage([80, 40]));
		await settle();
		f.listConnections.mockResolvedValue(withUsage([0, 0]));
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(f.view.el.querySelector(".usage-wall-title")?.textContent).toBe(OUT_OF_USAGE);
		expect(f.view.el.querySelector(".usage-wall-sub")?.textContent).toBe(
			"A message you send now goes on when it resets.",
		);
		expect(f.view.el.querySelector(".usage-wall-actions")).toBeNull();
	});

	it("offers the first other login in the row and the rest as names under it", async () => {
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const choose = vi.fn(async (_session: string, connection: string) => connection);
		const f = setup(true, withUsage([80, 40, 60]), select, undefined, choose);
		await settle();
		f.listConnections.mockResolvedValue(withUsage([0, 40, 60]));
		refresh();
		await settle();
		expect(f.view.el.querySelector(".usage-wall-sub")?.textContent).toBe("Keep going with Model account 1");
		expect(f.view.el.querySelector(".usage-wall-more")?.textContent).toBe("Or use Model account 2");
		expect(buttonNamed(f.view, "Continue")!.title).toBe("Use Model account 1");
		select.mockResolvedValue(id(91));
		buttonNamed(f.view, "Model account 2")!.click();
		await settle();
		expect(choose).toHaveBeenCalledExactlyOnceWith(session.sessionId, id(91), expect.any(AbortSignal));
		expect(f.sponsor()?.connectionId).toBe(id(91));
	});

	it("moves an exhausted conversation through the cloud's choice only on the member's click", async () => {
		vi.useFakeTimers();
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const choose = vi.fn(async (_session: string, connection: string) => connection);
		const f = setup(true, withUsage([80, 40]), select, undefined, choose);
		await settle();
		f.listConnections.mockResolvedValue(withUsage([0, 40]));
		await vi.advanceTimersByTimeAsync(30_000);
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(f.view.el.textContent).toContain("Keep going with Model account 1");
		expect(choose).not.toHaveBeenCalled();
		select.mockResolvedValue(id(91));
		buttonNamed(f.view, "Continue")!.click();
		await settle();
		expect(choose).toHaveBeenCalledExactlyOnceWith(session.sessionId, id(91), expect.any(AbortSignal));
		expect(f.sponsor()?.connectionId).toBe(id(91));
	});

	it("moves every chat waiting on the exhausted login to another of the member's logins with one click", async () => {
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const choose = vi.fn(async (_session: string, connection: string) => connection);
		const countSessionsOnAccount = vi.fn(async () => 3);
		const moving = deferred<number>();
		const chooseSessionsAccount = vi.fn(() => moving.promise);
		const f = setup(true, withUsage([80, 40]), select, undefined, choose, {
			countSessionsOnAccount,
			chooseSessionsAccount,
		});
		await settle();
		expect(countSessionsOnAccount).not.toHaveBeenCalled();
		f.listConnections.mockResolvedValue(withUsage([0, 40]));
		refresh();
		await settle();
		expect(countSessionsOnAccount).toHaveBeenCalledExactlyOnceWith(id(90), expect.any(AbortSignal));
		refresh();
		await settle();
		expect(countSessionsOnAccount).toHaveBeenCalledOnce();
		expect(f.view.el.querySelector(".usage-wall-title")?.textContent).toBe(OUT_OF_USAGE);
		expect(f.view.el.querySelector(".usage-wall-sub")?.textContent).toBe("Keep going with Model account 1");
		expect(buttonNamed(f.view, "Just this one")!.title).toBe("Use Model account 1");
		expect(buttonNamed(f.view, "Continue")).toBeUndefined();
		const all = buttonNamed(f.view, "All 3 chats")!;
		expect(all.title).toBe("Use Model account 1 for all 3 chats waiting on this login");
		expect(all.disabled).toBe(false);
		expect(chooseSessionsAccount).not.toHaveBeenCalled();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		type(f.view, "Hello");
		await settle();
		expect(f.send().disabled).toBe(false);
		select.mockResolvedValue(id(91));
		all.click();
		await settle();
		expect(chooseSessionsAccount).toHaveBeenCalledExactlyOnceWith(id(90), id(91), expect.any(AbortSignal));
		expect(buttonNamed(f.view, "Just this one")).toBeUndefined();
		expect(buttonNamed(f.view, "All 3 chats")).toBeUndefined();
		expect(f.send().disabled).toBe(true);
		moving.resolve(3);
		await settle();
		expect(choose).not.toHaveBeenCalled();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		expect(f.view.el.querySelector(".usage-wall-title")?.textContent).toBe("3 chats moved to Model account 1");
		expect(f.view.el.querySelector(".usage-wall-ring.done")).not.toBeNull();
		expect(f.view.el.querySelector(".usage-wall-sub")).toBeNull();
		expect(f.view.el.querySelector(".session-execution")!.querySelectorAll("button").length).toBe(0);
		expect(f.send().disabled).toBe(false);
		f.listConnections.mockResolvedValue(withUsage([40, 0]));
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		expect(f.view.el.textContent).not.toContain("moved to");
		expect(f.view.el.querySelector(".usage-wall-title")?.textContent).toBe(OUT_OF_USAGE);
		expect(f.view.el.querySelector(".usage-wall-sub")?.textContent).toBe("Keep going with Model account 1");
		expect(countSessionsOnAccount).toHaveBeenLastCalledWith(id(91), expect.any(AbortSignal));
		expect(buttonNamed(f.view, "All 3 chats")!.title).toBe(
			"Use Model account 1 for all 3 chats waiting on this login",
		);
		expect(buttonNamed(f.view, "Just this one")).toBeDefined();
		f.listConnections.mockResolvedValue(withUsage([40, 40]));
		refresh();
		await settle();
		expect(f.view.el.querySelector(".usage-wall")).toBeNull();
	});

	it("never shows the moved card again after the new login ran out while no other login could pay", async () => {
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const choose = vi.fn(async (_session: string, connection: string) => connection);
		const countSessionsOnAccount = vi.fn(async () => 3);
		const chooseSessionsAccount = vi.fn(async () => 3);
		const f = setup(true, withUsage([0, 40]), select, undefined, choose, {
			countSessionsOnAccount,
			chooseSessionsAccount,
		});
		await settle();
		select.mockResolvedValue(id(91));
		buttonNamed(f.view, "All 3 chats")!.click();
		await settle();
		expect(f.view.el.querySelector(".usage-wall-title")?.textContent).toBe("3 chats moved to Model account 1");
		f.listConnections.mockResolvedValue(withUsage([0, 0]));
		refresh();
		await settle();
		expect(f.view.el.textContent).not.toContain("moved to");
		f.listConnections.mockResolvedValue(withUsage([0, 40]));
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		expect(f.view.el.textContent).not.toContain("moved to");
		expect(f.view.el.querySelector(".usage-wall")).toBeNull();
	});

	it("offers no move of all chats while no other chat waits on the login, and asks again only when it is stuck anew", async () => {
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const choose = vi.fn(async (_session: string, connection: string) => connection);
		const countSessionsOnAccount = vi.fn(async () => 1);
		const chooseSessionsAccount = vi.fn(async () => 1);
		const f = setup(true, withUsage([80, 40]), select, undefined, choose, {
			countSessionsOnAccount,
			chooseSessionsAccount,
		});
		await settle();
		f.listConnections.mockResolvedValue(withUsage([0, 40]));
		refresh();
		await settle();
		expect(countSessionsOnAccount).toHaveBeenCalledOnce();
		expect(buttonNamed(f.view, "Continue")).toBeDefined();
		expect(buttonNamed(f.view, "Just this one")).toBeUndefined();
		countSessionsOnAccount.mockResolvedValue(2);
		refresh();
		await settle();
		expect(countSessionsOnAccount).toHaveBeenCalledOnce();
		expect(buttonNamed(f.view, "All 2 chats")).toBeUndefined();
		f.listConnections.mockResolvedValue(withUsage([80, 40]));
		refresh();
		await settle();
		expect(countSessionsOnAccount).toHaveBeenCalledOnce();
		f.listConnections.mockResolvedValue(withUsage([0, 40]));
		refresh();
		await settle();
		expect(countSessionsOnAccount).toHaveBeenCalledTimes(2);
		expect(buttonNamed(f.view, "All 2 chats")).toBeDefined();
		expect(chooseSessionsAccount).not.toHaveBeenCalled();
	});

	it("says so when this chat stays on its login after the others moved, and does not offer the same move again", async () => {
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const countSessionsOnAccount = vi.fn(async () => 3);
		const chooseSessionsAccount = vi.fn(async () => 2);
		const f = setup(true, withUsage([80, 40]), select, undefined, vi.fn(), {
			countSessionsOnAccount,
			chooseSessionsAccount,
		});
		await settle();
		f.listConnections.mockResolvedValue(withUsage([0, 40]));
		refresh();
		await settle();
		buttonNamed(f.view, "All 3 chats")!.click();
		await settle();
		expect(chooseSessionsAccount).toHaveBeenCalledOnce();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(f.view.el.querySelector(".usage-wall-title")?.textContent).toBe("2 other chats moved to Model account 1");
		expect(f.view.el.querySelector(".usage-wall-sub")?.textContent).toBe(
			"This chat stays on its login: the work waiting in it can't move to Model account 1.",
		);
		expect(f.view.el.querySelectorAll(".usage-wall").length).toBe(1);
		expect(f.view.el.querySelector(".session-execution")!.querySelectorAll("button").length).toBe(0);
	});

	it("says so when the chats could not be moved, and keeps the chat's login", async () => {
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const choose = vi.fn(async (_session: string, connection: string) => connection);
		const countSessionsOnAccount = vi.fn(async () => 2);
		const chooseSessionsAccount = vi.fn(async (): Promise<number> => {
			throw new Error("Cloud execution response was unavailable.");
		});
		const f = setup(true, withUsage([80, 40]), select, undefined, choose, {
			countSessionsOnAccount,
			chooseSessionsAccount,
		});
		await settle();
		f.listConnections.mockResolvedValue(withUsage([0, 40]));
		refresh();
		await settle();
		buttonNamed(f.view, "All 2 chats")!.click();
		await settle();
		expect(chooseSessionsAccount).toHaveBeenCalledOnce();
		expect(f.view.el.textContent).toContain("The chats could not be moved. Try again.");
		expect(f.view.el.textContent).not.toContain("moved to");
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(choose).not.toHaveBeenCalled();
	});

	it("says so when no chat was left on the login to move", async () => {
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const f = setup(true, withUsage([80, 40]), select, undefined, vi.fn(), {
			countSessionsOnAccount: vi.fn(async () => 2),
			chooseSessionsAccount: vi.fn(async () => 0),
		});
		await settle();
		f.listConnections.mockResolvedValue(withUsage([0, 40]));
		refresh();
		await settle();
		select.mockResolvedValue(id(91));
		buttonNamed(f.view, "All 2 chats")!.click();
		await settle();
		expect(f.view.el.textContent).toContain("No chats were waiting on that login any more.");
	});

	it("names no account of the conversation once the cloud gives it none", async () => {
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const f = setup(true, withUsage([80, 40]), select);
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		select.mockResolvedValue(undefined);
		f.listConnections.mockResolvedValue(withUsage([0, 0]));
		refresh();
		await settle();
		type(f.view, "Hello");
		await settle();
		expect(f.send().disabled).toBe(true);
		expect(f.view.el.textContent).toContain("Your model accounts have reached their usage limits.");
		expect(f.view.el.textContent).not.toContain("This conversation's model account");
	});

	it("names the member's accounts when a new conversation finds them all exhausted", async () => {
		const f = setup(true, withUsage([0, 0]));
		await settle();
		expect(f.sponsor()).toBeUndefined();
		type(f.view, "Hello");
		await settle();
		expect(f.send().disabled).toBe(true);
		expect(f.view.el.textContent).toContain(
			"Your model accounts have reached their usage limits. Sending resumes when an account resets.",
		);
	});

	it("uses the least remaining window, ranks unknown quota last and ignores expired windows", async () => {
		const observed = withUsage([90, 30]);
		observed.connections[0]!.providerAccountUsage!.windows = [
			...observed.connections[0]!.providerAccountUsage!.windows,
			{
				id: "secondary",
				label: "Weekly",
				usedPercent: 95,
				resetAt: "2099-01-01T00:00:00.000Z",
			},
		];
		const f = setup(true, observed);
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		// Losing current account makes an account with measured allowance preferable to unknown.
		f.company.setExecutionSponsor(session.sessionId, observed, undefined);
		f.listConnections.mockResolvedValue(withUsage([undefined, 10]));
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		f.company.setExecutionSponsor(session.sessionId, observed, undefined);
		const expired = withUsage([0, 0]);
		expired.connections[0]!.providerAccountUsage!.windows[0]!.resetAt = "2020-01-01T00:00:00.000Z";
		f.listConnections.mockResolvedValue(expired);
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
	});

	it("treats stale observations as unknown and resolves equal allowance deterministically", async () => {
		const observed = withUsage([100, 25]);
		observed.connections[0]!.providerAccountUsage!.observedAt = "2020-01-01T00:00:00.000Z";
		const f = setup(true, observed);
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		f.company.setExecutionSponsor(session.sessionId, observed, undefined);
		const staleExhaustion = withUsage([0, 0]);
		staleExhaustion.connections[0]!.providerAccountUsage!.observedAt = "2020-01-01T00:00:00.000Z";
		f.listConnections.mockResolvedValue(staleExhaustion);
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		f.company.setExecutionSponsor(session.sessionId, observed, undefined);
		const tied = withUsage([50, 50]);
		f.listConnections.mockResolvedValue({ ...tied, connections: [...tied.connections].reverse() });
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
	});

	it("ranks by room on one scale, a login known to work first and a refusing login last (20260930559000)", async () => {
		const day = 86_400_000;
		// Login 90's weekly window and login 91's 30-day window, used this much, resetting in so many days.
		const logins = (
			weekly: readonly [number, number],
			monthly: readonly [number, number],
			turns: readonly ({ refused: boolean; completed: boolean } | undefined)[] = [],
		): WebExecutionConnections => {
			const observed = withUsage([0, 0]);
			const now = Date.now();
			const windows = [
				{ label: "Weekly", usedPercent: weekly[0], days: weekly[1], windowSeconds: 604_800 },
				{ label: "Current window", usedPercent: monthly[0], days: monthly[1], windowSeconds: 2_592_000 },
			];
			return {
				...observed,
				connections: observed.connections.map((connection, index) => ({
					...connection,
					providerAccountUsage: {
						observedAt: new Date(now).toISOString(),
						windows: [
							{
								id: "primary" as const,
								label: windows[index]!.label,
								usedPercent: windows[index]!.usedPercent,
								resetAt: new Date(now + windows[index]!.days * day).toISOString(),
								windowSeconds: windows[index]!.windowSeconds,
							},
						],
					},
					...(turns[index] ? { recentTurns: turns[index] } : {}),
				})),
			};
		};
		// 50% left of a week that resets in a day (350) beats 97% left of 30 days with 27 to go (about 108).
		const f = setup(true, logins([50, 1], [3, 27]));
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		// With six days to go the week has less room (about 58), so the 30-day login comes first...
		f.company.setExecutionSponsor(session.sessionId, logins([50, 6], [3, 27]), undefined);
		f.listConnections.mockResolvedValue(logins([50, 6], [3, 27]));
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		// ...unless only the weekly login completed a run this week: a login known to work comes first.
		f.company.setExecutionSponsor(session.sessionId, logins([50, 6], [3, 27]), undefined);
		f.listConnections.mockResolvedValue(
			logins(
				[50, 6],
				[3, 27],
				[
					{ refused: false, completed: true },
					{ refused: false, completed: false },
				],
			),
		);
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		// A login known to work needs 20% left in each window to come first.
		f.company.setExecutionSponsor(session.sessionId, logins([50, 6], [3, 27]), undefined);
		f.listConnections.mockResolvedValue(
			logins(
				[85, 6],
				[3, 27],
				[
					{ refused: false, completed: true },
					{ refused: false, completed: false },
				],
			),
		);
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		// A login whose provider refused its last three runs comes last, however much room it has.
		f.company.setExecutionSponsor(session.sessionId, logins([50, 6], [3, 27]), undefined);
		f.listConnections.mockResolvedValue(
			logins(
				[50, 6],
				[3, 27],
				[
					{ refused: false, completed: false },
					{ refused: true, completed: true },
				],
			),
		);
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
	});

	it("follows its binding to the member's new connection and honors authoritative usage-limit signals", async () => {
		const f = setup(true, withUsage([90, 40]));
		await settle();
		// The member signed in again: the conversation's binding now pays with their new connection.
		const moved = withUsage([90, 40]);
		moved.connections[0]!.usageLimitResetAt = "2099-01-01T00:00:00.000Z";
		moved.connections[1]!.sponsorBindingId = id(100);
		moved.connections[1]!.sponsorVersion = 2;
		f.listConnections.mockResolvedValue(moved);
		refresh();
		await settle();
		expect(f.sponsor()).toMatchObject({ connectionId: id(91), sponsorBindingId: id(100), sponsorVersion: 2 });
		// At its limit the conversation keeps that connection, though the other account's block has expired.
		const reset = withUsage([undefined, 0]);
		reset.connections[0]!.usageLimitResetAt = "2020-01-01T00:00:00.000Z";
		f.listConnections.mockResolvedValue(reset);
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		// An expired authoritative block no longer prevents a new choice after all quota windows reset.
		f.company.setExecutionSponsor(session.sessionId, reset, undefined);
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
	});

	it("reads the server's sticky room account and connections in parallel and picks the server's choice", async () => {
		const selectAccount = vi.fn(async () => id(90));
		const f = setup(true, withSponsorVersion(withUsage([20, 90]), 2), selectAccount);
		await settle();
		expect(selectAccount).toHaveBeenCalledExactlyOnceWith(session.sessionId, expect.any(AbortSignal));
		expect(f.sponsor()).toMatchObject({ connectionId: id(90), sponsorVersion: 2 });
		expect(selector()).toBeNull();
		// The server's choice wins (here a replaced disconnected account) even while the old quota observation looks usable.
		selectAccount.mockResolvedValue(id(91));
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
	});

	it("does not silently choose locally when server account selection is unavailable", async () => {
		const selectAccount = vi.fn(async (): Promise<string | undefined> => undefined);
		const f = setup(true, withUsage([80, 90]), selectAccount);
		await settle();
		type(f.view, "Hello");
		await settle();
		expect(f.sponsor()).toBeUndefined();
		expect(f.send().disabled).toBe(true);
		selectAccount.mockResolvedValue(id(90));
		refresh();
		await settle();
		expect(f.send().disabled).toBe(false);
		selectAccount.mockRejectedValue(new Error("private server error"));
		refresh();
		await settle();
		expect(f.send().disabled).toBe(true);
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(f.view.el.textContent).toContain("Model accounts are unavailable");
		expect(f.view.el.textContent).not.toContain("private server error");
	});

	it("never invokes server reselection for an uncertain retry", async () => {
		const selectAccount = vi.fn(async () => id(90));
		const f = setup(true, withUsage([80, 90]), selectAccount);
		await settle();
		const retained = {
			clientInputId: id(150),
			clientRequestId: id(150),
			text: "Hello",
			files: [],
			executionSponsor: f.sponsor()!,
		};
		f.company.conversation(session.sessionId).set({ draft: "Hello", retrySend: retained });
		f.listConnections.mockResolvedValue(withUsage([0, 90]));
		refresh();
		await settle();
		expect(selectAccount).toHaveBeenCalledOnce();
		expect(f.company.conversation(session.sessionId).get().retrySend).toBe(retained);
		expect(f.send().disabled).toBe(false);
		expect(f.sponsor()?.connectionId).toBe(id(90));
	});

	it("sends immediately with the cached room account, suppresses duplicates, and refreshes in the background", async () => {
		const selectAccount = vi.fn(async () => id(90));
		const f = setup(true, withUsage([80, 90]), selectAccount);
		await settle();
		type(f.view, "Hello");
		await settle();
		const sending = deferred<boolean>();
		let sentAccount: string | undefined;
		f.sendMessage.mockImplementation(async () => {
			sentAccount = f.sponsor()?.connectionId;
			return sending.promise;
		});
		const postRefresh = deferred<string>();
		selectAccount.mockReturnValueOnce(postRefresh.promise);
		f.send().click();
		f.send().click();
		f.view.el.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		expect(selectAccount).toHaveBeenCalledTimes(1);
		expect(f.sendMessage).toHaveBeenCalledExactlyOnceWith(session.sessionId, "Hello", expect.any(AbortSignal));
		expect(sentAccount).toBe(id(90));
		expect(f.send().disabled).toBe(true);
		f.view.el.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		expect(f.sendMessage).toHaveBeenCalledOnce();
		sending.resolve(true);
		await settle();
		expect(selectAccount).toHaveBeenCalledTimes(2);
		expect(f.send().disabled).toBe(false);
		postRefresh.resolve(id(91));
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
	});

	it.each(["draft", "attachments"])(
		"cancels queued submission when %s change during an account refresh",
		async (change) => {
			const selectAccount = vi.fn(async () => id(90));
			const f = setup(false, withUsage([80, 90]), selectAccount);
			await settle();
			const state = f.company.conversation(session.sessionId);
			const originalFile = new File(["first"], "first.png", { type: "image/png" });
			state.set({ draft: "Original", attachments: change === "attachments" ? [originalFile] : [] });
			await settle();
			const selection = deferred<string>();
			selectAccount.mockReturnValueOnce(selection.promise);
			refresh();
			f.view.el
				.querySelector("textarea")!
				.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			const editedFile = new File(["second"], "second.png", { type: "image/png" });
			if (change === "draft") type(f.view, "Edited draft");
			else state.set({ attachments: [editedFile] });
			await settle();
			selection.resolve(id(91));
			await settle();
			expect(f.sendMessage).not.toHaveBeenCalled();
			expect(state.get().draft).toBe(change === "draft" ? "Edited draft" : "Original");
			if (change === "attachments") expect(state.get().attachments?.[0]).toBe(editedFile);
			expect(f.send().disabled).toBe(false);
		},
	);

	it("never sends after the conversation is disposed during an account refresh", async () => {
		const selectAccount = vi.fn(async () => id(90));
		const f = setup(true, withUsage([80, 90]), selectAccount);
		await settle();
		type(f.view, "Keep draft");
		await settle();
		const selection = deferred<string>();
		selectAccount.mockReturnValueOnce(selection.promise);
		refresh();
		f.view.el.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		f.view.dispose();
		selection.resolve(id(91));
		await settle();
		expect(f.sendMessage).not.toHaveBeenCalled();
		expect(f.company.conversation(session.sessionId).get().draft).toBe("Keep draft");
	});

	it("refreshes account state and keeps the draft intact when a send fails due to an unavailable account", async () => {
		const selectAccount = vi.fn(async () => id(90));
		const f = setup(true, withUsage([80, 90]), selectAccount);
		await settle();
		type(f.view, "Keep draft");
		await settle();
		f.sendMessage.mockResolvedValueOnce(false);
		selectAccount.mockRejectedValue(new Error("unavailable"));
		f.send().click();
		await settle();
		expect(f.sendMessage).toHaveBeenCalledOnce();
		expect(f.company.conversation(session.sessionId).get().draft).toBe("Keep draft");
		expect(f.send().disabled).toBe(true);
	});

	it.each(["access lost", "write revoked", "company stopped"])("cancels queued submission when %s", async (change) => {
		const selectAccount = vi.fn(async () => id(90));
		const f = setup(true, withUsage([80, 90]), selectAccount);
		await settle();
		type(f.view, "Keep draft");
		await settle();
		const selection = deferred<string>();
		selectAccount.mockReturnValueOnce(selection.promise);
		refresh();
		f.view.el.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		if (change === "access lost") f.company.store.set({ accessLost: true });
		else if (change === "write revoked")
			f.company.store.set({ team: { ...team, capabilities: { ...team.capabilities, write: false } } });
		else f.company.stop();
		await settle();
		selection.resolve(id(91));
		await settle();
		expect(f.sendMessage).not.toHaveBeenCalled();
		if (change !== "company stopped")
			expect(f.company.conversation(session.sessionId).get().draft).toBe("Keep draft");
	});

	it("does not replace a retry that appears while an account refresh is pending", async () => {
		const selectAccount = vi.fn(async () => id(90));
		const f = setup(true, withUsage([80, 90]), selectAccount);
		await settle();
		type(f.view, "Hello");
		await settle();
		const retained = {
			clientInputId: id(150),
			clientRequestId: id(150),
			text: "Hello",
			files: [],
			executionSponsor: f.sponsor()!,
		};
		const selection = deferred<string>();
		selectAccount.mockReturnValueOnce(selection.promise);
		refresh();
		f.view.el.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		f.company.conversation(session.sessionId).set({ retrySend: retained });
		selection.resolve(id(91));
		await settle();
		expect(f.sendMessage).not.toHaveBeenCalled();
		expect(f.company.conversation(session.sessionId).get().retrySend).toBe(retained);
		expect(f.sponsor()).toBe(retained.executionSponsor);
		expect(f.send().disabled).toBe(false);
	});

	it("sends an exact uncertain retry without refreshing or changing its original account", async () => {
		const selectAccount = vi.fn(async () => id(90));
		const f = setup(true, withUsage([80, 90]), selectAccount);
		await settle();
		const retained = {
			clientInputId: id(150),
			clientRequestId: id(150),
			text: "Hello",
			files: [],
			executionSponsor: f.sponsor()!,
		};
		f.company.conversation(session.sessionId).set({ draft: "Hello", retrySend: retained });
		await settle();
		f.sendMessage.mockResolvedValue(false);
		selectAccount.mockRejectedValue(new Error("must not select"));
		f.send().click();
		await settle();
		expect(f.sendMessage).toHaveBeenCalledExactlyOnceWith(session.sessionId, "Hello", expect.any(AbortSignal));
		expect(selectAccount).toHaveBeenCalledOnce();
		expect(f.company.conversation(session.sessionId).get().retrySend).toBe(retained);
		expect(f.sponsor()?.connectionId).toBe(id(90));
	});

	it("never chooses another member's account or a connection lacking an active binding", async () => {
		const mine = connections();
		const f = setup(false, { ...mine, computeIdentity: { ...mine.computeIdentity!, ownerUserId: userB.id } });
		await settle();
		type(f.view, "Hello");
		await settle();
		expect(f.sponsor()).toBeUndefined();
		expect(selector()).toBeNull();
		expect(f.send().disabled).toBe(true);
		expect(f.view.el.textContent).toContain(CONNECT_HINT);
		f.listConnections.mockResolvedValue({
			...mine,
			connections: [{ ...mine.connections[0]!, sponsorBindingId: undefined, sponsorVersion: undefined }],
		});
		refresh();
		await settle();
		expect(f.sponsor()).toBeUndefined();
		expect(f.send().disabled).toBe(true);
		expect(f.view.el.textContent).toContain(CONNECT_HINT);
		// Only the bound account is usable, so it is the one chosen, without a picker.
		f.listConnections.mockResolvedValue({
			...mine,
			connections: [
				{ ...mine.connections[0]!, sponsorBindingId: undefined, sponsorVersion: undefined },
				mine.connections[1]!,
			],
		});
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		expect(selector()).toBeNull();
		expect(f.send().disabled).toBe(false);
		expect(f.view.el.textContent).not.toContain(CONNECT_HINT);
		expect(f.native.createMemberSponsor).not.toHaveBeenCalled();
	});

	it("locks an uncertain retry to its original sponsor across refreshes", async () => {
		const f = setup();
		await settle();
		const selected = f.sponsor()!;
		const retained = {
			clientInputId: id(150),
			clientRequestId: id(150),
			text: "Hello",
			files: [],
			executionSponsor: selected,
		};
		f.company.conversation(session.sessionId).set({ retrySend: retained });
		await settle();
		expect(selector()).toBeNull();
		f.listConnections.mockResolvedValue(withSponsorVersion(withUsage([0, 100]), 2));
		refresh();
		await settle();
		expect(selector()).toBeNull();
		expect(f.sponsor()).toEqual(selected);
		expect(f.company.conversation(session.sessionId).get().retrySend).toBe(retained);
		expect(f.view.el.textContent).toContain("Retry keeps the original model account");
	});

	it("re-binds the same account at its new sponsor version on refresh, but not during a retry", async () => {
		const f = setup(false, withUsage([20, 80]));
		await settle();
		expect(f.sponsor()).toMatchObject({ connectionId: id(91), sponsorVersion: 1 });
		f.listConnections.mockResolvedValue(withSponsorVersion(connections(), 2));
		refresh();
		await settle();
		expect(f.sponsor()).toMatchObject({ connectionId: id(91), sponsorVersion: 2 });
		type(f.view, "Hello");
		await settle();
		expect(f.send().disabled).toBe(false);
		f.company.conversation(session.sessionId).set({
			retrySend: {
				clientInputId: id(150),
				clientRequestId: id(150),
				text: "Hello",
				files: [],
				executionSponsor: f.sponsor()!,
			},
		});
		f.listConnections.mockResolvedValue(withSponsorVersion(connections(), 3));
		refresh();
		await settle();
		expect(f.sponsor()).toMatchObject({ connectionId: id(91), sponsorVersion: 2 });
		expect(f.company.conversation(session.sessionId).get().retrySend?.executionSponsor).toMatchObject({
			sponsorVersion: 2,
		});
	});

	it("explicitly releases a failed attempt while preserving the draft, the files and the conversation's account", async () => {
		const f = setup();
		await settle();
		const selected = f.sponsor()!;
		const image = new File(["image"], "local.png", { type: "image/png" });
		f.company.conversation(session.sessionId).set({ sending: true });
		await settle();
		f.company.conversation(session.sessionId).set({
			sending: false,
			draft: "Keep this draft",
			attachments: [image],
			retrySend: {
				clientInputId: id(150),
				clientRequestId: id(150),
				text: "Keep this draft",
				files: [image],
				executionSponsor: selected,
			},
		});
		await settle();
		expect(selector()).toBeNull();
		expect(f.view.el.textContent).toContain("The earlier message may already have been accepted");
		f.listConnections.mockResolvedValue(withUsage([0, 80]));
		refresh();
		await settle();
		buttonNamed(f.view, "Start a new message request")!.click();
		await settle();
		const state = f.company.conversation(session.sessionId).get();
		expect(state.retrySend).toBeUndefined();
		expect(state.draft).toBe("Keep this draft");
		expect(state.attachments?.[0]).toBe(image);
		expect(selector()).toBeNull();
		// Releasing the request is not a choice of another account: the exhausted account stays (20260930059000).
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(f.view.el.textContent).toContain(OUT_OF_USAGE);
		expect(f.sendMessage).not.toHaveBeenCalled();
		expect(f.native.requestSessionTurn).not.toHaveBeenCalled();
	});

	it.each(["direct draft", "room draft", "direct image"])(
		"requires explicit abandonment for an edited %s even with a valid sponsor",
		async (change) => {
			const f = setup(change === "room draft");
			await settle();
			const state = f.company.conversation(session.sessionId);
			const selected = state.get().executionSponsor!;
			const retained = {
				clientInputId: id(150),
				clientRequestId: id(150),
				text: "Original",
				files: [],
				executionSponsor: selected,
			};
			state.set({ draft: "Original", retrySend: retained });
			await settle();
			const send = f.view.el.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!;
			expect(send.disabled).toBe(false);
			const files = change === "direct image" ? [new File(["new image"], "new.png", { type: "image/png" })] : [];
			const draft = change === "direct image" ? "Original" : "Edited";
			state.set({ draft, attachments: files });
			await settle();
			expect(send.disabled).toBe(true);
			send.click();
			expect(f.sendMessage).not.toHaveBeenCalled();
			expect(state.get().retrySend).toBe(retained);
			expect(selector()).toBeNull();
			[...f.view.el.querySelectorAll<HTMLButtonElement>("button")]
				.find((b) => b.textContent === "Start a new message request")!
				.click();
			await settle();
			expect(state.get()).toMatchObject({ draft, attachments: files, executionSponsor: selected });
			expect(state.get().retrySend).toBeUndefined();
			expect(send.disabled).toBe(false);
			expect(f.sendMessage).not.toHaveBeenCalled();
		},
	);
	it("requires current account authority for an edited draft after an uncertain send", async () => {
		const f = setup();
		await settle();
		const selected = f.sponsor()!;
		f.company.conversation(session.sessionId).set({
			draft: "Original",
			retrySend: {
				clientInputId: id(150),
				clientRequestId: id(150),
				text: "Original",
				files: [],
				executionSponsor: selected,
			},
		});
		f.listConnections.mockRejectedValue(new Error("Unavailable"));
		refresh();
		await settle();
		expect(f.send().disabled).toBe(false);
		type(f.view, "Changed message");
		await settle();
		expect(f.send().disabled).toBe(true);
	});

	it("picks up a newly connected account when returning from account settings", async () => {
		const f = setup(false, { ...connections(), connections: [] });
		await settle();
		type(f.view, "Hello");
		await settle();
		expect(f.view.el.textContent).toContain(CONNECT_HINT);
		expect(f.send().disabled).toBe(true);
		f.listConnections.mockResolvedValue(connections(1));
		refresh();
		await settle();
		expect(f.listConnections).toHaveBeenCalledTimes(2);
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(f.view.el.textContent).not.toContain(CONNECT_HINT);
		expect(f.send().disabled).toBe(false);
	});

	it("clears account data on access loss and reads nothing after disposal", async () => {
		const f = setup();
		await settle();
		const pending = deferred<NativeExecutionConnections>();
		f.listConnections.mockReturnValueOnce(pending.promise);
		refresh();
		f.company.store.set({ accessLost: true });
		await settle();
		pending.resolve(connections());
		await settle();
		expect(f.view.el.querySelector(".session-execution")!.textContent).toBe("");
		f.view.dispose();
		window.dispatchEvent(new Event("online"));
		await settle();
		expect(f.native.createMemberSponsor).not.toHaveBeenCalled();
		expect(f.listConnections).toHaveBeenCalledTimes(2);
	});
});

/** The Login row of the composer's "Chat settings and more" menu. */
function loginRow(view: ConversationView): HTMLButtonElement {
	return [...view.el.querySelectorAll<HTMLButtonElement>('.composer-menu button[aria-haspopup="menu"]')].find((item) =>
		item.textContent?.startsWith("Login"),
	)!;
}
function loginPage(view: ConversationView): HTMLElement {
	return view.el.querySelector<HTMLElement>(".composer-logins")!;
}
function openMenu(view: ConversationView): void {
	view.el.querySelector<HTMLButtonElement>('[aria-label="Chat settings and more"]')!.click();
}
function openLogins(view: ConversationView): HTMLElement {
	openMenu(view);
	loginRow(view).click();
	return loginPage(view);
}
/** Each listed login's name and whether it is ticked. */
function logins(page: HTMLElement): [string, string | null][] {
	return [...page.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].map((item) => [
		item.textContent ?? "",
		item.getAttribute("aria-checked"),
	]);
}
function login(page: HTMLElement, name: string): HTMLButtonElement {
	return [...page.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(
		(item) => item.textContent === name,
	)!;
}
function key(name: string): void {
	document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
}

describe("the composer's Login page", () => {
	it("shows no Login row unless two or more of the member's own logins can pay", async () => {
		const f = setup(false, connections(1));
		await settle();
		openMenu(f.view);
		expect(loginRow(f.view).hidden).toBe(true);
		// Two logins, one used up: one can pay.
		f.listConnections.mockResolvedValue(withUsage([0, 40]));
		refresh();
		await settle();
		expect(loginRow(f.view).hidden).toBe(true);
		// Another member's logins are never offered.
		const mine = connections();
		f.listConnections.mockResolvedValue({
			...mine,
			computeIdentity: { ...mine.computeIdentity!, ownerUserId: userB.id },
		});
		refresh();
		await settle();
		expect(loginRow(f.view).hidden).toBe(true);
		f.listConnections.mockResolvedValue(mine);
		refresh();
		await settle();
		expect(loginRow(f.view).hidden).toBe(false);
	});

	it("shows no Login row where the cloud chooses but the member's pick can't reach it", async () => {
		const f = setup(
			false,
			withUsage([80, 40]),
			vi.fn(async (): Promise<string | undefined> => id(90)),
		);
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(loginRow(f.view).hidden).toBe(true);
	});

	it("lists the member's logins as the login choice numbers them, the current one ticked, never Claude", async () => {
		const codex = withUsage([20, 80]);
		codex.connections[1]!.providerAccountEmail = "jonas@example.com";
		const observed: NativeExecutionConnections = {
			...codex,
			connections: [
				...codex.connections,
				{
					...codex.connections[0]!,
					connectionId: id(95),
					clientConnectionId: id(195),
					sponsorBindingId: id(96),
					provider: "anthropic",
					nativeHarness: "claude-code",
					// More room than either Codex login: still never offered for chat.
					providerAccountUsage: {
						observedAt: new Date().toISOString(),
						windows: [{ id: "primary", label: "5 hours", usedPercent: 0, resetAt: "2099-01-01T00:00:00.000Z" }],
					},
				},
			],
		};
		const f = setup(false, observed);
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		const page = openLogins(f.view);
		expect(page.hidden).toBe(false);
		expect(loginRow(f.view).getAttribute("aria-label")).toBe("Login: jonas@example.com");
		expect(loginRow(f.view).getAttribute("aria-expanded")).toBe("true");
		expect(logins(page)).toEqual([
			["jonas@example.com", "true"],
			["Model account 2", "false"],
		]);
		expect(page.textContent).toContain(
			"Pays for your messages in this conversation. Applies from your next message.",
		);
		expect(document.activeElement).toBe(login(page, "jonas@example.com"));
		// The page leaves with its row once only one login can pay.
		f.listConnections.mockResolvedValue({
			...observed,
			connections: observed.connections.map((connection) =>
				connection.connectionId === id(90)
					? { ...connection, usageLimitResetAt: "2099-01-01T00:00:00.000Z" }
					: connection,
			),
		});
		refresh();
		await settle();
		expect(loginRow(f.view).hidden).toBe(true);
		expect(page.hidden).toBe(true);
		expect(f.view.el.querySelector<HTMLElement>(".composer-menu")?.hidden).toBe(false);
		expect(document.activeElement).toBe(buttonNamed(f.view, "Attach files"));
		expect(f.sponsor()?.connectionId).toBe(id(91));
	});

	it("moves a group chat to the login the member picks, and only then", async () => {
		const f = setup(true, withUsage([20, 80]));
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		const page = openLogins(f.view);
		expect(page.textContent).toContain("Pays for your messages in this group chat. Applies from your next message.");
		// The login that pays already stays as it is.
		login(page, "Model account 1").click();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		login(page, "Model account 2").click();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(logins(page)).toEqual([
			["Model account 1", "false"],
			["Model account 2", "true"],
		]);
		expect(loginRow(f.view).getAttribute("aria-label")).toBe("Login: Model account 2");
		// A later read never moves it back to the login with more allowance.
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		type(f.view, "Hello");
		await settle();
		expect(f.send().disabled).toBe(false);
	});

	it("moves the conversation through the cloud's choice once, with the picked login", async () => {
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const choose = vi.fn(async (_session: string, connection: string) => connection);
		const f = setup(false, withUsage([80, 40]), select, undefined, choose);
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		const page = openLogins(f.view);
		expect(logins(page)).toEqual([
			["Model account 1", "true"],
			["Model account 2", "false"],
		]);
		login(page, "Model account 1").click();
		await settle();
		expect(choose).not.toHaveBeenCalled();
		select.mockResolvedValue(id(91));
		login(page, "Model account 2").click();
		await settle();
		expect(choose).toHaveBeenCalledExactlyOnceWith(session.sessionId, id(91), expect.any(AbortSignal));
		expect(f.sponsor()?.connectionId).toBe(id(91));
		expect(logins(page)).toEqual([
			["Model account 1", "false"],
			["Model account 2", "true"],
		]);
		expect(page.hidden).toBe(false);
	});

	it("says on the page when the cloud refuses the pick, and keeps the conversation's login", async () => {
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const choose = vi.fn(async (_session: string, _connection: string): Promise<string> => {
			throw new Error("refused");
		});
		const f = setup(false, withUsage([80, 40]), select, undefined, choose);
		await settle();
		const page = openLogins(f.view);
		login(page, "Model account 2").click();
		await settle();
		expect(choose).toHaveBeenCalledOnce();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(page.querySelector('[role="status"]')?.textContent).toBe("The login could not be chosen. Try again.");
		expect(login(page, "Model account 2").disabled).toBe(false);
	});

	it("is locked while a message is on its way, a retry waits or the member can't write", async () => {
		const pending = deferred<boolean>();
		const f = setup(false, withUsage([20, 80]));
		f.sendMessage.mockReturnValueOnce(pending.promise);
		await settle();
		type(f.view, "Hello");
		await settle();
		const page = openLogins(f.view);
		expect(login(page, "Model account 2").disabled).toBe(false);
		f.send().click();
		await settle();
		expect(f.sendMessage).toHaveBeenCalledOnce();
		expect(loginRow(f.view).disabled).toBe(true);
		expect(login(page, "Model account 2").disabled).toBe(true);
		login(page, "Model account 2").click();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		// Going back while the row is disabled leaves focus in the menu, so Escape still closes it.
		key("Escape");
		expect(page.hidden).toBe(true);
		expect(document.activeElement).toBe(buttonNamed(f.view, "Attach files"));
		pending.resolve(true);
		await settle();
		expect(login(page, "Model account 2").disabled).toBe(false);
		// An uncertain retry keeps its original login.
		f.company.conversation(session.sessionId).set({
			retrySend: {
				clientInputId: id(150),
				clientRequestId: id(150),
				text: "Hello",
				files: [],
				executionSponsor: f.sponsor()!,
			},
		});
		await settle();
		expect(loginRow(f.view).disabled).toBe(true);
		expect(login(page, "Model account 2").disabled).toBe(true);
		f.company.conversation(session.sessionId).set({ retrySend: undefined });
		await settle();
		expect(login(page, "Model account 2").disabled).toBe(false);
		f.company.conversation(session.sessionId).set({ sending: true });
		await settle();
		expect(loginRow(f.view).disabled).toBe(true);
		expect(f.view.el.querySelector<HTMLElement>(".composer-menu")?.hidden).toBe(true);
		f.company.conversation(session.sessionId).set({ sending: false });
		f.company.store.set({ team: { ...team, capabilities: { ...team.capabilities, write: false } } });
		await settle();
		expect(loginRow(f.view).disabled).toBe(true);
		expect(f.sponsor()?.connectionId).toBe(id(91));
	});

	it("leaves focus in the message field when the Login row goes away", async () => {
		const f = setup(false, withUsage([20, 80]));
		await settle();
		const page = openLogins(f.view);
		const field = f.view.el.querySelector("textarea")!;
		field.focus();
		f.listConnections.mockResolvedValue(withUsage([0, 80]));
		refresh();
		await settle();
		expect(loginRow(f.view).hidden).toBe(true);
		expect(page.hidden).toBe(true);
		expect(document.activeElement).toBe(field);
	});

	it("offers no pick where the cloud chooses until it has answered again after a send", async () => {
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const choose = vi.fn(async (_session: string, connection: string) => connection);
		const f = setup(false, withUsage([80, 40]), select, undefined, choose);
		await settle();
		expect(loginRow(f.view).hidden).toBe(false);
		// A read made while a message is on its way does not ask the cloud: a pick then would stay local.
		f.company.conversation(session.sessionId).set({ sending: true });
		refresh();
		await settle();
		f.company.conversation(session.sessionId).set({ sending: false });
		await settle();
		expect(select).toHaveBeenCalledOnce();
		expect(loginRow(f.view).hidden).toBe(true);
		refresh();
		await settle();
		expect(select).toHaveBeenCalledTimes(2);
		expect(loginRow(f.view).hidden).toBe(false);
		expect(choose).not.toHaveBeenCalled();
		expect(f.sponsor()?.connectionId).toBe(id(90));
	});

	it("opens and closes from the keyboard as the Model page does", async () => {
		const f = setup(false, withUsage([20, 80]));
		await settle();
		openMenu(f.view);
		expect(document.activeElement).toBe(buttonNamed(f.view, "Attach files"));
		key("ArrowDown");
		expect(document.activeElement).toBe(loginRow(f.view));
		key("ArrowRight");
		const page = loginPage(f.view);
		expect(page.hidden).toBe(false);
		expect(document.activeElement).toBe(login(page, "Model account 1"));
		key("ArrowDown");
		expect(document.activeElement).toBe(login(page, "Model account 2"));
		key("ArrowDown");
		expect(document.activeElement).toBe(buttonNamed(f.view, "Login"));
		key("ArrowLeft");
		expect(page.hidden).toBe(true);
		expect(loginRow(f.view).getAttribute("aria-expanded")).toBe("false");
		expect(document.activeElement).toBe(loginRow(f.view));
		key("ArrowRight");
		expect(page.hidden).toBe(false);
		key("Escape");
		expect(page.hidden).toBe(true);
		expect(document.activeElement).toBe(loginRow(f.view));
		key("Escape");
		expect(f.view.el.querySelector<HTMLElement>(".composer-menu")?.hidden).toBe(true);
		expect(document.activeElement).toBe(f.view.el.querySelector('[aria-label="Chat settings and more"]'));
		expect(f.sponsor()?.connectionId).toBe(id(91));
	});
});

describe("a failed run at its login's usage limit", () => {
	const STOPPED = "The model account paying for this work reached its usage limit, so the work stopped.";
	const LIMIT = `${STOPPED} It does not move to another account.`;
	it("says when the limit resets, from the member's own login that paid for the run", async () => {
		const reset = new Date(Date.now() + 3 * 3_600_000).toISOString();
		const later = new Date(Date.now() + 2 * 86_400_000).toISOString();
		const observed = connections();
		// The first login's weekly window is full until `reset`; its 5-hour window has room. The second login has room.
		const f = setup(false, {
			...observed,
			connections: observed.connections.map((connection, index) => ({
				...connection,
				providerAccountUsage: {
					observedAt: new Date().toISOString(),
					windows: [
						{ id: "primary" as const, label: "5 hours", usedPercent: 40, resetAt: later },
						{ id: "secondary" as const, label: "Week", usedPercent: index === 0 ? 100 : 70, resetAt: reset },
					],
				},
			})),
		});
		await settle();
		const run = {
			runId: id(170),
			staffAgentId: staff.id,
			sourceKind: "session_turn" as const,
			jobStatus: "failed" as const,
			activity: "needs_attention" as const,
			updatedAt: timestamp,
		};
		const recovery = {
			runId: run.runId,
			sourceKind: run.sourceKind,
			jobStatus: run.jobStatus,
			lastError: "Native provider bridge request failed (422) [code=NATIVE_CODEX_TURN_COMPLETION:BUDGET_EXHAUSTED]",
			usageLimit: true,
			unsettledOperations: 0,
		};
		const reason = () => f.view.el.querySelector(".run-failure-reason")?.textContent;
		// The first login paid (its sponsor binding): its full window's reset. The second login can pay now, so the
		// member may continue the work with it.
		f.company.store.set({ activity: [run], recoveries: { [run.runId]: { ...recovery, sponsorBindingId: id(100) } } });
		await settle();
		expect(reason()).toBe(
			`${STOPPED} It can run again when the limit resets (${fmtTime(reset)}), or you can continue it now with another of your logins.`,
		);
		// The second login has no full window: no time is known.
		f.company.store.set({ recoveries: { [run.runId]: { ...recovery, sponsorBindingId: id(101) } } });
		await settle();
		expect(reason()).toBe(`${LIMIT} It can run again once the limit resets.`);
		// Another member's login, which this member's list does not hold, or a cloud that names no binding: no time.
		f.company.store.set({ recoveries: { [run.runId]: { ...recovery, sponsorBindingId: id(199) } } });
		await settle();
		expect(reason()).toBe(`${LIMIT} It can run again once the limit resets.`);
		f.company.store.set({ recoveries: { [run.runId]: recovery } });
		await settle();
		expect(reason()).toBe(`${LIMIT} It can run again once the limit resets.`);
		// This member's own login refused by ChatGPT: they check it or pick another, and no reset is said.
		f.company.store.set({
			recoveries: {
				[run.runId]: {
					...recovery,
					usageLimit: false,
					sponsorBindingId: id(100),
					lastError:
						"Native provider bridge request failed (422) [code=NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED]",
				},
			},
		});
		await settle();
		expect(reason()).toBe(
			"ChatGPT refused or could not answer this run's request. The ChatGPT subscription behind it may have ended. Check the login that pays for it in Settings → AI subscriptions, or choose another login for this conversation.",
		);
		expect([...f.view.el.querySelectorAll(".run-failure button")].map((item) => item.textContent)).toEqual([
			"Dismiss",
		]);
		const turnedAway = {
			...recovery,
			usageLimit: false,
			rateLimited: true,
			requestedByUserId: userA.id,
			sponsorBindingId: id(100),
			lastError: "Native provider bridge request failed (422) [code=NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED]",
		};
		const ownMessage = "Your message didn't go through: ChatGPT got too many requests at once. The login is fine.";
		const turnedAwayRun = "ChatGPT turned this run away because too many requests came at once. The login is fine.";
		const buttons = () => [...f.view.el.querySelectorAll(".run-failure button")].map((item) => item.textContent);
		f.company.store.set({ recoveries: { [run.runId]: turnedAway } });
		await settle();
		expect(reason()).toBe(ownMessage);
		f.company.store.set({
			activity: [{ ...run, sourceKind: "room_delivery" as const }],
			recoveries: { [run.runId]: { ...turnedAway, sourceKind: "room_delivery" as const } },
		});
		await settle();
		expect(reason()).toBe(ownMessage);
		expect(buttons()).toEqual(["Try again", "Dismiss"]);
		f.company.store.set({
			recoveries: {
				[run.runId]: { ...turnedAway, sourceKind: "room_delivery" as const, requestedByUserId: userB.id },
			},
		});
		await settle();
		expect(reason()).toBe(turnedAwayRun);
		f.company.store.set({
			activity: [{ ...run, sourceKind: "wake" as const }],
			recoveries: { [run.runId]: { ...turnedAway, sourceKind: "wake" as const } },
		});
		await settle();
		expect(reason()).toBe(turnedAwayRun);
		f.company.store.set({ activity: [run] });
		// Another member's login refused: the card is the agent's, so this member reads who can act.
		f.company.store.set({
			recoveries: {
				[run.runId]: {
					...recovery,
					usageLimit: false,
					sponsorBindingId: id(199),
					lastError:
						"Native provider bridge request failed (422) [code=NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED]",
				},
			},
		});
		await settle();
		expect(reason()).toBe(
			"ChatGPT refused or could not answer this run's request. The ChatGPT subscription behind it may have ended. The member whose login pays for it can check that login in Settings → AI subscriptions.",
		);
	});
});

describe("continuing a run that stopped at its login's usage limit", () => {
	const STOPPED = "The model account paying for this work reached its usage limit, so the work stopped.";
	const LATER = fmtTime("2099-01-01T00:00:00.000Z");
	const NOTE = "Your last run stopped because a login reached its usage limit. Please continue that work.";
	const run = {
		runId: id(171),
		staffAgentId: staff.id,
		sourceKind: "wake" as const,
		jobStatus: "failed" as const,
		activity: "needs_attention" as const,
		updatedAt: timestamp,
	};
	const recovery = {
		runId: run.runId,
		sourceKind: run.sourceKind,
		jobStatus: run.jobStatus,
		lastError:
			"Native provider bridge request failed (422) [code=NATIVE_CODEX_TURN_COMPLETION:BUDGET_EXHAUSTED]; durable attempt output requires review",
		usageLimit: true,
		unsettledOperations: 0,
		durableOutcome: true,
		requestedByUserId: userA.id,
		// The first login (connection id(90)) paid.
		sponsorBindingId: id(100),
	};
	const reason = (view: ConversationView) => view.el.querySelector(".run-failure-reason")?.textContent;
	const buttons = (view: ConversationView) =>
		[...view.el.querySelectorAll(".run-failure button")].map((item) => item.textContent);
	const continueButton = (view: ConversationView) =>
		view.el.querySelector<HTMLButtonElement>('.run-failure [data-action="continue-run"]');

	it("offers the member whose login paid their other login, and goes on there with one click", async () => {
		// The founder's case (9 Nov 2026): the agent's work stopped on the first login, while the thread already pays
		// with the second, which has room.
		const f = setup(false, withUsage([0, 40]));
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(91));
		f.company.store.set({ activity: [run], recoveries: { [run.runId]: recovery } });
		await settle();
		expect(reason(f.view)).toBe(
			`${STOPPED} It can run again when the limit resets (${LATER}), or you can continue it now with another of your logins.`,
		);
		expect(buttons(f.view)).toEqual(["Continue with Model account 1", "Dismiss"]);
		expect(continueButton(f.view)?.dataset.connectionId).toBe(id(91));
		expect(f.sendMessage).not.toHaveBeenCalled();
		continueButton(f.view)!.click();
		await settle();
		// The member's own message, on the login they chose: nothing else moved.
		expect(f.sendMessage).toHaveBeenCalledExactlyOnceWith(session.sessionId, NOTE, expect.any(AbortSignal));
		expect(f.sponsor()?.connectionId).toBe(id(91));
	});

	it("moves the conversation to the chosen login by the cloud's choice, then asks the agent to go on", async () => {
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const choose = vi.fn(async (_session: string, connection: string) => connection);
		const f = setup(false, withUsage([0, 40]), select, undefined, choose);
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		f.company.store.set({ activity: [run], recoveries: { [run.runId]: recovery } });
		await settle();
		expect(buttons(f.view)).toEqual(["Continue with Model account 1", "Dismiss"]);
		expect(choose).not.toHaveBeenCalled();
		select.mockResolvedValue(id(91));
		continueButton(f.view)!.click();
		await settle();
		expect(choose).toHaveBeenCalledExactlyOnceWith(session.sessionId, id(91), expect.any(AbortSignal));
		expect(f.sponsor()?.connectionId).toBe(id(91));
		expect(f.sendMessage).toHaveBeenCalledExactlyOnceWith(session.sessionId, NOTE, expect.any(AbortSignal));
	});

	it("never sends when the cloud keeps the conversation on another login", async () => {
		// A turn of the member's waiting at the used-up login keeps it the conversation's (20260930580000).
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const choose = vi.fn(async (_session: string, connection: string) => connection);
		const f = setup(false, withUsage([0, 40]), select, undefined, choose);
		await settle();
		f.company.store.set({ activity: [run], recoveries: { [run.runId]: recovery } });
		await settle();
		continueButton(f.view)!.click();
		await settle();
		expect(choose).toHaveBeenCalledOnce();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(f.sendMessage).not.toHaveBeenCalled();
		expect(f.view.el.querySelector(".run-failure-note")?.textContent).toBe(
			"The login could not be chosen. Try again.",
		);
	});

	it("never sends on another login the account check chose after the pick", async () => {
		// Another tab picks the used-up login again between the pick's read and the send's (review r1 of #1595).
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const choose = vi.fn(async (_session: string, connection: string) => connection);
		const f = setup(false, withUsage([0, 40]), select, undefined, choose);
		await settle();
		f.company.store.set({ activity: [run], recoveries: { [run.runId]: recovery } });
		await settle();
		const reads = select.mock.calls.length;
		select.mockResolvedValueOnce(id(91));
		continueButton(f.view)!.click();
		await settle();
		expect(choose).toHaveBeenCalledExactlyOnceWith(session.sessionId, id(91), expect.any(AbortSignal));
		// The pick's read said the chosen login; the send's own read said the used-up one: nothing is sent.
		expect(select.mock.calls.length).toBe(reads + 2);
		expect(f.sendMessage).not.toHaveBeenCalled();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		expect(f.view.el.querySelector("textarea")!.value).toBe("");
		expect(f.company.conversation(session.sessionId).get().draft ?? "").toBe("");
		expect(f.view.el.querySelector(".run-failure-note")?.textContent).toBe(
			"The login could not be chosen. Try again.",
		);
	});

	it("keeps a message the member has started, and lets them send it on the chosen login", async () => {
		const f = setup(false, withUsage([0, 40]));
		await settle();
		f.company.store.set({ activity: [run], recoveries: { [run.runId]: recovery } });
		type(f.view, "My own words");
		await settle();
		continueButton(f.view)!.click();
		await settle();
		expect(f.sendMessage).not.toHaveBeenCalled();
		expect(f.view.el.querySelector("textarea")!.value).toBe("My own words");
		expect(f.view.el.querySelector(".run-failure-note")?.textContent).toBe(
			"Send your message to continue with Model account 1.",
		);
		expect(f.sponsor()?.connectionId).toBe(id(91));
	});

	it("offers nothing when no other login of the member's can pay, or the work is not theirs to move", async () => {
		const f = setup(false, withUsage([0, 0]));
		await settle();
		f.company.store.set({ activity: [run], recoveries: { [run.runId]: recovery } });
		await settle();
		// None of their other logins can pay now: the work waits for the reset, as before.
		expect(reason(f.view)).toBe(
			`${STOPPED} It does not move to another account. It can run again when the limit resets (${LATER}).`,
		);
		expect(buttons(f.view)).toEqual(["Dismiss"]);
		// Another member's login paid: no offer here, and the card names who can continue it.
		f.listConnections.mockResolvedValue(withUsage([40, 40]));
		refresh();
		await settle();
		f.company.store.set({
			team: {
				...team,
				members: [
					{
						userId: userB.id,
						email: "b@example.invalid",
						displayName: "Anna",
						role: "contributor",
						joinedAt: timestamp,
					},
				],
			},
			recoveries: { [run.runId]: { ...recovery, sponsorBindingId: id(199), requestedByUserId: userB.id } },
		});
		await settle();
		expect(reason(f.view)).toBe(
			`${STOPPED} It can run again once the limit resets. Only Anna can continue it now with another of their logins.`,
		);
		expect(buttons(f.view)).toEqual(["Dismiss"]);
		// Her ChatGPT plan paid: no other login continues a plan's work, so no one is named for it.
		f.company.store.set({
			recoveries: {
				[run.runId]: {
					...recovery,
					sponsorBindingId: id(199),
					requestedByUserId: userB.id,
					paidByChatgptPlan: true,
				},
			},
		});
		await settle();
		expect(reason(f.view)).toBe(
			`${STOPPED} It does not move to another account. It can run again once the limit resets.`,
		);
		expect(buttons(f.view)).toEqual(["Dismiss"]);
		// A ChatGPT plan's limit is told in OpenAI's words, with no other login offered.
		f.company.store.set({ recoveries: { [run.runId]: { ...recovery, paidByChatgptPlan: true } } });
		await settle();
		expect(reason(f.view)).toBe(
			"ChatGPT · Usage limit reached. Review your plan or this app's limit in ChatGPT settings.",
		);
		expect(continueButton(f.view)).toBeNull();
		// Another failure is not a usage limit: nothing to continue with.
		f.company.store.set({
			recoveries: {
				[run.runId]: {
					...recovery,
					usageLimit: false,
					lastError:
						"Native provider bridge request failed (422) [code=NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED]",
				},
			},
		});
		await settle();
		expect(continueButton(f.view)).toBeNull();
		// Their own login, but they may not write here.
		f.company.store.set({
			team: { ...team, role: "viewer", capabilities: { ...team.capabilities, write: false } },
			recoveries: { [run.runId]: recovery },
		});
		await settle();
		expect(continueButton(f.view)).toBeNull();
		expect(reason(f.view)).toBe(
			`${STOPPED} It does not move to another account. It can run again once the limit resets.`,
		);
	});
});

describe("a run waiting at its login's usage limit", () => {
	const WAITS =
		"The model account paying for this work reached its usage limit. The work waits and goes on by itself when the limit resets";
	const until = "2099-01-01T00:00:00.000Z";
	const paused = (sponsorBindingId: string, extra: Partial<PausedRun> = {}): HostedStaffExecutionActivity => ({
		runId: id(172),
		staffAgentId: staff.id,
		sourceKind: "wake",
		jobStatus: "queued",
		activity: "waiting",
		paused: {
			until,
			sponsorBindingId,
			requestedByUserId: userA.id,
			paidByChatgptPlan: false,
			paidWhileAway: true,
			movable: true,
			...extra,
		},
		updatedAt: timestamp,
	});
	/** The member's logins as the list reads them, each allowed to work while they are away unless said otherwise. */
	const away = (
		observed: NativeExecutionConnections,
		extra: Record<string, unknown>[] = [],
	): NativeExecutionConnections => ({
		...observed,
		connections: observed.connections.map((connection, index) => ({
			...connection,
			allowAutonomous: true,
			...extra[index],
		})),
	});
	const title = (view: ConversationView) => view.el.querySelector(".run-failure-title")?.textContent;
	const reason = (view: ConversationView) => view.el.querySelector(".run-failure-reason")?.textContent;
	const buttons = (view: ConversationView) =>
		[...view.el.querySelectorAll(".run-failure button")].map((item) => item.textContent);
	const continueButton = (view: ConversationView) =>
		view.el.querySelector<HTMLButtonElement>('.run-failure [data-action="continue-run"]');

	it("offers the member whose login pays to move it, and moves the run itself with one click", async () => {
		// The first login (connection id(90), binding id(100)) pays and is at its limit; the second has room.
		const f = setup(false, away(withUsage([0, 40])));
		await settle();
		const move = vi.spyOn(f.api, "movePausedRun").mockResolvedValue(undefined);
		f.company.store.set({ activity: [paused(id(100))] });
		await settle();
		expect(title(f.view)).toBe("Fixture agent is waiting to go on");
		expect(reason(f.view)).toBe(
			`${WAITS} (${fmtTime(until)}), or you can continue it now with another of your logins.`,
		);
		// Nothing to dismiss: the line goes when the run goes on.
		expect(buttons(f.view)).toEqual(["Continue with Model account 1"]);
		expect(f.company.agentState(staff.id)).toBe("idle");
		continueButton(f.view)!.click();
		await settle();
		// The run itself moves and goes on there: no message is sent, so it never also comes back on the old login.
		expect(move).toHaveBeenCalledExactlyOnceWith(id(172), id(91));
		expect(f.sendMessage).not.toHaveBeenCalled();
		expect(f.view.el.querySelector(".run-failure")).toBeNull();
	});

	it("says so when the move is refused, and keeps the line", async () => {
		const f = setup(false, away(withUsage([0, 40])));
		await settle();
		vi.spyOn(f.api, "movePausedRun").mockRejectedValue(new Error("This login cannot pay for this work now"));
		vi.mocked(f.api.listStaffActivity).mockResolvedValue([paused(id(100))]);
		f.company.store.set({ activity: [paused(id(100))] });
		await settle();
		continueButton(f.view)!.click();
		await settle();
		expect(f.view.el.querySelector(".run-failure-note")?.textContent).toBe("The work could not be moved. Try again.");
		expect(buttons(f.view)).toEqual(["Continue with Model account 1"]);
	});

	it("offers nothing to anyone else, nor for a ChatGPT plan, nor without another login that can pay", async () => {
		const f = setup(false, away(withUsage([0, 0])));
		await settle();
		f.company.store.set({ activity: [paused(id(100))] });
		await settle();
		expect(reason(f.view)).toBe(`${WAITS} (${fmtTime(until)}).`);
		expect(buttons(f.view)).toEqual([]);
		// Another member's login pays: the line names who can move it.
		f.listConnections.mockResolvedValue(away(withUsage([40, 40])));
		refresh();
		await settle();
		f.company.store.set({
			team: {
				...team,
				members: [
					{
						userId: userB.id,
						email: "b@example.invalid",
						displayName: "Anna",
						role: "contributor",
						joinedAt: timestamp,
					},
				],
			},
			activity: [paused(id(199), { requestedByUserId: userB.id })],
		});
		await settle();
		expect(reason(f.view)).toBe(
			`${WAITS} (${fmtTime(until)}). Only Anna can continue it now with another of their logins.`,
		);
		expect(continueButton(f.view)).toBeNull();
		// A ChatGPT plan's work stays on it, the member's own or not.
		f.company.store.set({ activity: [paused(id(100), { paidByChatgptPlan: true })] });
		await settle();
		expect(reason(f.view)).toBe(`${WAITS} (${fmtTime(until)}).`);
		expect(continueButton(f.view)).toBeNull();
		f.company.store.set({ activity: [paused(id(199), { requestedByUserId: userB.id, paidByChatgptPlan: true })] });
		await settle();
		expect(reason(f.view)).toBe(`${WAITS} (${fmtTime(until)}).`);
		// Their own login, but they may not write here.
		f.company.store.set({
			team: { ...team, role: "viewer", capabilities: { ...team.capabilities, write: false } },
			activity: [paused(id(100))],
		});
		await settle();
		expect(continueButton(f.view)).toBeNull();
	});

	it("says a rate-limit wait tries again by itself and offers no other login, even when the cloud says movable", async () => {
		const f = setup(false, away(withUsage([0, 40])));
		await settle();
		f.company.store.set({ activity: [paused(id(100), { rateLimited: true, movable: true })] });
		await settle();
		expect(title(f.view)).toBe("Fixture agent is waiting to go on");
		expect(reason(f.view)).toBe(
			"ChatGPT is busy with too many requests at once. This work waits a few minutes and then tries again by itself. The login is fine.",
		);
		expect(continueButton(f.view)).toBeNull();
		expect(buttons(f.view)).toEqual([]);
	});

	it("offers only logins the move can use, and none for work that cannot move", async () => {
		const f = setup(false, away(withUsage([0, 40])));
		await settle();
		// A routine's run, or one that no longer resumes: the cloud never moves it.
		f.company.store.set({ activity: [paused(id(100), { movable: false })] });
		await settle();
		expect(reason(f.view)).toBe(`${WAITS} (${fmtTime(until)}).`);
		expect(continueButton(f.view)).toBeNull();
		// A login that may not work while the member is away never takes over a login that may.
		f.listConnections.mockResolvedValue(away(withUsage([0, 40]), [{}, { allowAutonomous: false }]));
		refresh();
		await settle();
		f.company.store.set({ activity: [paused(id(100))] });
		await settle();
		expect(continueButton(f.view)).toBeNull();
		f.company.store.set({ activity: [paused(id(100), { paidWhileAway: false })] });
		await settle();
		expect(buttons(f.view)).toEqual(["Continue with Model account 1"]);
		// Never onto a ChatGPT plan.
		f.listConnections.mockResolvedValue(away(withUsage([0, 40]), [{}, { loginKind: "chatgpt_plan" }]));
		refresh();
		await settle();
		f.company.store.set({ activity: [paused(id(100), { paidWhileAway: false })] });
		await settle();
		expect(continueButton(f.view)).toBeNull();
	});

	it("shows above an earlier failure, and the failure again once the run goes on", async () => {
		const f = setup(false, away(withUsage([0, 40])));
		await settle();
		const earlier: HostedStaffExecutionActivity = {
			runId: id(173),
			staffAgentId: staff.id,
			sourceKind: "wake",
			jobStatus: "failed",
			activity: "needs_attention",
			superseded: true,
			updatedAt: timestamp,
		};
		f.company.store.set({ activity: [earlier, paused(id(100))] });
		await settle();
		expect(title(f.view)).toBe("Fixture agent is waiting to go on");
		// The reset passed: the run is the agent's work again, and the earlier failure keeps its own line.
		f.company.store.set({ activity: [earlier, paused(id(100), { until: "2000-01-01T00:00:00.000Z" })] });
		await settle();
		expect(title(f.view)).toBe("An earlier run of Fixture agent did not finish");
	});
});

describe("a login ChatGPT no longer accepts", () => {
	function refused(remaining: readonly (number | undefined)[]): WebExecutionConnections {
		const observed: WebExecutionConnections = withUsage(remaining);
		return {
			...observed,
			connections: observed.connections.map((connection, index) =>
				index === 0
					? { ...connection, providerAccountEmail: "dead@example.test", loginStatus: "needs_sign_in" as const }
					: connection,
			),
		};
	}

	it("says so before the usage-limit sentence, and never sends on it", async () => {
		const f = setup(true, refused([undefined, 0]));
		await settle();
		expect(f.sponsor()).toBeUndefined();
		type(f.view, "Hello");
		await settle();
		expect(f.send().disabled).toBe(true);
		expect(f.view.el.textContent).toContain(
			"ChatGPT no longer accepts the sign-in for dead@example.test. Sign in again in Settings → AI subscriptions.",
		);
		expect(f.view.el.textContent).not.toContain("Your model accounts have reached their usage limits.");
	});

	it("says so for the conversation's own login, and offers another login that can pay", async () => {
		const select = vi.fn(async (): Promise<string | undefined> => id(90));
		const f = setup(
			true,
			refused([undefined, 60]),
			select,
			undefined,
			vi.fn(async () => id(91)),
		);
		await settle();
		type(f.view, "Hello");
		await settle();
		expect(f.send().disabled).toBe(true);
		expect(f.view.el.textContent).toContain(
			"ChatGPT no longer accepts the sign-in for dead@example.test. Sign in again in Settings → AI subscriptions.",
		);
	});

	it("does not wait on its usage limit: the sign-in sentence, and nothing can be sent", async () => {
		const f = setup(true, withUsage([80, 40]));
		await settle();
		f.listConnections.mockResolvedValue(refused([0, 0]));
		refresh();
		await settle();
		expect(f.sponsor()?.connectionId).toBe(id(90));
		type(f.view, "Hello");
		await settle();
		expect(f.send().disabled).toBe(true);
		expect(f.view.el.querySelector(".usage-wall-title")?.textContent).toBe(
			"ChatGPT no longer accepts the sign-in for dead@example.test. Sign in again in Settings → AI subscriptions.",
		);
		expect(f.view.el.querySelector(".usage-wall-sub")).toBeNull();
		expect(f.view.el.textContent).not.toContain("Out of usage");
	});

	it("keeps the usage-limit sentence when no login needs a new sign-in", async () => {
		const f = setup(true, withUsage([0, 0]));
		await settle();
		type(f.view, "Hello");
		await settle();
		expect(f.view.el.textContent).not.toContain("ChatGPT no longer accepts");
		expect(f.view.el.textContent).toContain("Your model accounts have reached their usage limits.");
	});
});

describe("the chat's card when the Claude login in use is used up", () => {
	const until = new Date(Date.now() + 3 * 3_600_000).toISOString();
	const work: WebClaudeLogin = {
		loginId: id(60),
		clientConnectionId: id(61),
		createdAt: timestamp,
		providerAccountEmail: "work@example.com",
		inUse: true,
		usedUpUntil: until,
	};
	const home: WebClaudeLogin = {
		loginId: id(62),
		clientConnectionId: id(63),
		createdAt: timestamp,
		providerAccountEmail: "home@example.com",
	};
	function claudeSetup(logins: WebClaudeLogin[]) {
		const listed = { signInOpen: true, logins };
		const listClaudeLogins = vi.fn(async (_signal?: AbortSignal) => structuredClone(listed));
		const useClaude = vi.fn(async (loginId: string) => {
			listed.logins = listed.logins.map((login) => ({ ...login, inUse: login.loginId === loginId }));
		});
		const f = setup(false, connections(), undefined, undefined, undefined, { listClaudeLogins, useClaude });
		return { ...f, listed, listClaudeLogins, useClaude };
	}
	const title = (view: ConversationView) => view.el.querySelector(".usage-wall-title")?.textContent;

	it("names the used-up login and the one to keep going with in any chat, and moves new Claude work only on Continue", async () => {
		const f = claudeSetup([{ ...work }, { ...home }]);
		await settle();
		expect(title(f.view)).toBe(`Claude is out of usage until ${fmtTime(until)}`);
		expect(f.view.el.querySelector(".usage-wall-sub")!.textContent).toBe(
			"work@example.com is used up. Keep going with home@example.com",
		);
		type(f.view, "Hello");
		await settle();
		expect(f.send().disabled).toBe(false);
		refresh();
		await settle();
		expect(f.useClaude).not.toHaveBeenCalled();
		buttonNamed(f.view, "Continue")!.click();
		await settle();
		expect(f.useClaude).toHaveBeenCalledWith(id(62), expect.any(AbortSignal));
		expect(title(f.view)).toBe("New Claude work now uses home@example.com");
		expect(f.view.el.querySelector(".usage-wall-ring.done")).not.toBeNull();
		expect(buttonNamed(f.view, "Continue")).toBeUndefined();
		refresh();
		await settle();
		expect(title(f.view)).toBe("New Claude work now uses home@example.com");
	});

	it("says so when Continue could not switch the login, and keeps the card", async () => {
		const f = claudeSetup([{ ...work }, { ...home }]);
		await settle();
		f.useClaude.mockRejectedValueOnce(new Error("refused"));
		buttonNamed(f.view, "Continue")!.click();
		await settle();
		expect(f.view.el.textContent).toContain("The Claude login could not be switched. Try again.");
		expect(title(f.view)).toBe(`Claude is out of usage until ${fmtTime(until)}`);
	});

	it("reads the Claude logins once a minute at most, not on every read of the accounts", async () => {
		const f = claudeSetup([{ ...work }, { ...home }]);
		await settle();
		refresh();
		await settle();
		refresh();
		await settle();
		expect(f.native.listClaudeLogins).toHaveBeenCalledTimes(1);
	});

	it("shows nothing while no other login has room, or the login in use has room", async () => {
		for (const logins of [
			[{ ...work }, { ...home, usedUpUntil: until }],
			[{ ...work }],
			[{ ...work, usedUpUntil: new Date(Date.now() - 60_000).toISOString() }, { ...home }],
		]) {
			const f = claudeSetup(logins);
			await settle();
			expect(f.view.el.querySelector(".usage-wall")).toBeNull();
			expect(f.useClaude).not.toHaveBeenCalled();
			dispose?.();
			dispose = undefined;
			document.body.replaceChildren();
		}
	});

	it("keeps background Claude login check live after refresh returns and aborts it on dispose", async () => {
		const pendingLogins = deferred<{ signInOpen: boolean; logins: WebClaudeLogin[] }>();
		const f = claudeSetup([{ ...work }, { ...home }]);
		let observedSignal: AbortSignal | undefined;
		f.listClaudeLogins.mockReset();
		f.listClaudeLogins.mockImplementation((signal?: AbortSignal) => {
			observedSignal = signal;
			return pendingLogins.promise;
		});
		refresh();
		await settle();
		expect(observedSignal).toBeDefined();
		expect(observedSignal?.aborted).toBe(false);
		dispose?.();
		dispose = undefined;
		expect(observedSignal?.aborted).toBe(true);
		pendingLogins.resolve({ signInOpen: true, logins: [{ ...work }, { ...home }] });
		await settle();
	});

	it("reuses cached company connections across thread switches and unlocks Send at 0 ms when returning to a visited thread", async () => {
		const sessionB = { ...session, sessionId: id(170), title: "Second thread" };
		const selectAccount = vi.fn(async () => id(90));
		const f = setup(false, withUsage([80, 90]), selectAccount);
		f.company.store.set({
			sessions: [
				{ ...session, staffAgentId: staff.id },
				{ ...sessionB, staffAgentId: staff.id },
			],
		});
		await settle();
		expect(f.listConnections).toHaveBeenCalledTimes(1);
		expect(selectAccount).toHaveBeenCalledTimes(1);

		f.view.dispose();
		const viewB = new ConversationView(f.company, sessionB.sessionId, {
			sendMessage: f.sendMessage,
			nativeSubscription: f.native,
		});
		document.body.append(viewB.el);
		await settle();
		expect(f.listConnections).toHaveBeenCalledTimes(1);
		expect(selectAccount).toHaveBeenCalledTimes(2);

		viewB.dispose();
		f.company.conversation(session.sessionId).set({ draft: "Instant reply" });
		const backgroundCheck = deferred<string>();
		selectAccount.mockReturnValueOnce(backgroundCheck.promise);
		const viewA2 = new ConversationView(f.company, session.sessionId, {
			sendMessage: f.sendMessage,
			nativeSubscription: f.native,
		});
		document.body.append(viewA2.el);
		dispose = () => {
			viewA2.dispose();
			f.company.stop();
		};
		const sendA2 = viewA2.el.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!;
		expect(sendA2.disabled).toBe(false);
		expect(f.listConnections).toHaveBeenCalledTimes(1);
		backgroundCheck.resolve(id(90));
		await settle();
		expect(sendA2.disabled).toBe(false);
	});
});
