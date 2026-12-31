// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanyController, type ConversationState } from "../src/app/company.ts";
import { MissionsStore } from "../src/app/missions-store.ts";
import type { OpenQuestions, OpenQuestionsState } from "../src/app/open-questions.ts";
import { Store } from "../src/app/state.ts";
import { ConversationView } from "../src/app/views/conversation.ts";
import { SETTLE_MS } from "../src/app/views/decision-dock.ts";
import type { QuestionDockHost } from "../src/app/views/question-dock.ts";
import type { OpenDraft } from "../src/cloud/open-decisions.ts";
import type { OpenQuestion } from "../src/cloud/open-questions.ts";
import { actionReviewCard } from "../src/cloud/review-rules.ts";
import type { TranscriptCard, TranscriptInteraction, TranscriptItem } from "../src/cloud/transcript.ts";
import { fixture, id, profileA, session, settle, staff, team, userA } from "./fixtures.ts";
import { makeMission, missionClient } from "./helpers/mission.ts";

const card: TranscriptInteraction = {
	kind: "interaction",
	id: id(730),
	sequence: 1,
	actorUserId: userA.id,
	createdAt: "2026-09-05T10:00:00Z",
	request: { surface: "question", title: "Approve the mission?", payload: { options: [{ label: "Approve" }] } },
};
const listed: OpenQuestion = {
	sessionId: session.sessionId,
	interactionId: card.id,
	sequence: 1,
	actorUserId: userA.id,
	staffAgentId: staff.id,
	request: card.request,
	createdAt: card.createdAt,
};

let dispose: (() => void) | undefined;
beforeEach(() => {
	vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No external requests in this fixture")));
});
afterEach(() => {
	dispose?.();
	dispose = undefined;
	document.body.replaceChildren();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	localStorage.clear();
	sessionStorage.clear();
});

function setup(cofounder: boolean, missions?: MissionsStore) {
	const f = fixture();
	const company = new CompanyController(f.api, profileA, userA.id);
	vi.spyOn(company, "loadConversation").mockResolvedValue();
	vi.spyOn(company, "cofounderId").mockReturnValue(cofounder ? staff.id : id(799));
	company.store.set({ team, staff: [staff], sessions: [{ ...session, staffAgentId: staff.id }], loading: false });
	company
		.conversation(session.sessionId)
		.set({ loading: false, projection: { items: [card], hiddenCount: 0, lastSequence: 1 } });
	const store = new Store<OpenQuestionsState>({
		questions: [listed],
		decisions: [{ ...listed, kind: "question" }],
		read: true,
		unavailable: false,
	});
	const stopped = vi.fn();
	const openSurface = vi.fn();
	const answered = vi.fn(async () => {});
	const approved = vi.fn(async () => {});
	const decisions: QuestionDockHost = {
		missions,
		openSurface,
		questions: {
			store,
			watch: () => stopped,
			refresh: async () => {},
			forget: () => {},
			answer: answered,
			answerApproval: approved,
			hold: () => {},
			release: () => {},
			draftEditor: (draft: OpenDraft) => company.emailDraftEditor(draft.interactionId),
			draftUnsettled: () => false,
			unsettledDrafts: () => [],
			conversationState: (sessionId: string) => company.conversations.get(sessionId)?.get(),
			mayVote: () => true,
			canAnswer: () => store.get().hasLogin,
			viewerId: userA.id,
			loadDraft: async () => ({
				from: "jonas@mywave.test",
				content: { to: ["ada@acme.test"], cc: [], subject: "Our offer", body: "Hello Ada" },
				status: "ready",
			}),
		} as unknown as OpenQuestions,
		agent: (agentId) => company.staffById(agentId),
		memberName: () => "Jonas",
		conversation: (sessionId) => company.conversation(sessionId, false) as Store<ConversationState>,
	};
	const view = new ConversationView(company, session.sessionId, {
		decisions,
	});
	document.body.append(view.el);
	dispose = () => {
		view.dispose();
		company.stop();
	};
	const show = (items: TranscriptItem[]) =>
		company
			.conversation(session.sessionId)
			.set({ loading: false, projection: { items, hiddenCount: 0, lastSequence: items.length } });
	const reopen = () =>
		company.conversation(session.sessionId).set({
			projection: { items: [{ ...card, answerFailed: true }], hiddenCount: 0, lastSequence: 1 },
		});
	return { view, openSurface, company, store, stopped, answered, approved, reopen, show };
}

function waitingApproval(f: ReturnType<typeof setup>, reviewId: string, more: object = {}): TranscriptCard {
	const data = {
		schema: "qorpera.action-review/v1",
		reviewId,
		title: "Send an email",
		summary: "It writes to someone outside the company.",
		builtIn: "none",
		approverScope: "member",
		approverUserId: userA.id,
		alwaysAllow: false,
		...more,
	};
	const request: TranscriptCard = {
		kind: "authorization_request",
		id: reviewId,
		sequence: 1,
		actorUserId: userA.id,
		body: { entry: { type: "custom", customType: "authorization_request", data } },
		createdAt: "2026-09-05T10:00:00Z",
	};
	f.show([request]);
	const review = actionReviewCard(data);
	if (!review) throw new Error("review expected");
	f.store.set({
		questions: [],
		decisions: [
			{
				kind: "approval",
				sessionId: session.sessionId,
				interactionId: reviewId,
				staffAgentId: staff.id,
				createdAt: request.createdAt,
				review,
			},
		],
	});
	return request;
}

describe("open decisions in the Co-Founder's chat", () => {
	it("stand right above the message box, and a docked card is not drawn in the thread as well", async () => {
		const f = setup(true);
		await settle();
		const dock = f.view.el.querySelector<HTMLElement>(".thread-foot > .decision-dock");
		expect(dock?.hidden).toBe(false);
		expect(dock?.nextElementSibling?.classList.contains("composer")).toBe(true);
		expect(dock?.querySelector(".interaction-title")?.textContent).toBe("Approve the mission?");
		expect(f.view.el.querySelectorAll(".interaction-card")).toHaveLength(1);
		expect(f.view.el.querySelector(".messages .interaction-card")).toBeNull();

		f.store.set({ questions: [], decisions: [] });
		await settle();
		expect(f.view.el.querySelector<HTMLElement>(".decision-dock")?.hidden).toBe(true);
		expect(f.view.el.querySelector(".messages .interaction-card .interaction-title")?.textContent).toBe(
			"Approve the mission?",
		);

		f.view.dispose();
		expect(f.stopped).toHaveBeenCalled();
		expect(document.querySelector(".decision-dock")).toBeNull();
	});

	it("become a block of their own in the chat when decided, with Undo while the answer is held", async () => {
		const f = setup(true);
		await settle();
		f.view.el.querySelector<HTMLButtonElement>(".decision-dock .interaction-options .btn")?.click();
		await settle();
		const block = f.view.el.querySelector<HTMLElement>(".messages .decided");
		expect(block?.querySelector(".decided-rule")?.textContent).toBe("Decided");
		expect(block?.querySelector(".decided-ask")?.textContent).toBe("Approve the mission?");
		expect(block?.querySelector(".decided-answer")?.textContent).toBe("Approve");
		expect(f.view.el.querySelector<HTMLElement>(".decision-dock")?.hidden).toBe(true);
		expect(f.view.el.querySelector(".messages .interaction-card")).toBeNull();
		expect(f.answered).not.toHaveBeenCalled();

		block?.querySelector<HTMLButtonElement>(".decided-undo")?.click();
		await settle();
		expect(f.view.el.querySelector(".messages .decided")).toBeNull();
		expect(f.view.el.querySelector<HTMLElement>(".decision-dock")?.hidden).toBe(false);
		expect(f.answered).not.toHaveBeenCalled();

		f.view.el.querySelector<HTMLButtonElement>(".decision-dock .interaction-options .btn")?.click();
		await settle();
		f.view.dispose();
		expect(f.answered).toHaveBeenCalledTimes(1);
		expect(f.answered).toHaveBeenCalledWith({ ...listed, kind: "question" }, "answered", { values: ["Approve"] });
	});

	it("show the card again when a sent answer never reached the agent", async () => {
		const f = setup(true);
		await settle();
		f.view.el.querySelector<HTMLButtonElement>(".decision-dock .interaction-options .btn")?.click();
		await settle();
		window.dispatchEvent(new Event("pagehide"));
		await settle();
		expect(f.answered).toHaveBeenCalledTimes(1);
		expect(f.view.el.querySelector(".messages .decided .decided-by span")?.textContent).toBe(
			`Sent to ${staff.displayName}`,
		);
		expect(f.view.el.querySelector(".messages .interaction-card")).toBeNull();

		f.store.set({ questions: [], decisions: [] });
		f.reopen();
		await settle();
		expect(f.view.el.querySelector(".messages .decided")).toBeNull();
		expect(f.view.el.querySelector(".messages .interaction-card .interaction-title")?.textContent).toBe(
			"Approve the mission?",
		);
	});

	it("show a docked approval once: not in the thread as well, and back there when the dock lets go", async () => {
		const f = setup(true);
		waitingApproval(f, id(731));
		await settle();
		expect(f.view.el.querySelector(".decision-dock .auth-card h3")?.textContent).toBe("Send an email");
		expect(f.view.el.querySelector(".messages .auth-card")).toBeNull();

		f.store.set({ decisions: [] });
		await settle();
		expect(f.view.el.querySelector(".decision-dock .auth-card")).toBeNull();
		expect(f.view.el.querySelector(".messages .auth-card h3")?.textContent).toBe("Send an email");
	});

	it("show an approval again when its sent answer never reached the agent", async () => {
		const f = setup(true);
		const request = waitingApproval(f, id(732));
		await settle();
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 20));
		[...f.view.el.querySelectorAll<HTMLButtonElement>(".decision-dock button")]
			.find((button) => button.textContent === "Allow once")
			?.click();
		await settle();
		window.dispatchEvent(new Event("pagehide"));
		await settle();
		expect(f.approved).toHaveBeenCalledTimes(1);
		expect(f.view.el.querySelector(".messages .decided .decided-rule")?.textContent).toBe("Allowed once");
		expect(f.view.el.querySelector(".messages .decided .decided-by span")?.textContent).toBe(
			`Sent to ${staff.displayName}`,
		);
		expect(f.view.el.querySelector(".messages .auth-card")).toBeNull();

		f.store.set({ decisions: [] });
		f.show([{ ...request, answerFailed: true }]);
		await settle();
		expect(f.view.el.querySelector(".messages .decided")).toBeNull();
		expect(f.view.el.querySelector(".messages .auth-card h3")?.textContent).toBe("Send an email");
		expect(f.view.el.querySelector(".messages .auth-card")?.textContent).toContain("Answer again");
	});

	it("send the versions of the files that the card showed along with the yes, from above the box and from the thread", async () => {
		const files = [5, 6].map((n) => ({ filename: `${n}.pdf`, path: `sales/${n}.pdf`, size: 9, version: id(n) }));
		const f = setup(true);
		waitingApproval(f, id(735), { tool: "send_mail", files });
		await settle();
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 20));
		const send = (where: string) =>
			[...f.view.el.querySelectorAll<HTMLButtonElement>(`${where} button`)]
				.find((button) => button.textContent === "Send email")
				?.click();
		send(".decision-dock");
		await settle();
		window.dispatchEvent(new Event("pagehide"));
		await settle();
		expect((f.approved.mock.calls as unknown[][]).map((call) => call.slice(1))).toEqual([
			["allow_once", undefined, [id(5), id(6)]],
		]);

		const answer = vi.spyOn(f.company, "answerActionReview").mockResolvedValue(undefined);
		waitingApproval(f, id(736), { tool: "send_mail", files });
		f.store.set({ decisions: [] });
		await settle();
		send(".messages");
		await settle();
		expect(answer.mock.calls).toEqual([[session.sessionId, id(736), "allow_once", undefined, [id(5), id(6)]]]);
	});

	it("put a refused approval back, open, with the reason in plain words", async () => {
		const f = setup(true);
		waitingApproval(f, id(733));
		await settle();
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 20));
		const refusal =
			"Your answer did not go. It would start this agent's work, and only members of the agent's thread can do that. Ask someone in that thread to answer.";
		f.approved.mockImplementationOnce(async () => {
			f.company.conversation(session.sessionId).set({ interactionError: refusal });
			throw new Error("Only a member of this thread can wake its agent");
		});
		const press = (label: string) =>
			[...f.view.el.querySelectorAll<HTMLButtonElement>(".decision-dock button")].find(
				(button) => button.textContent === label,
			);
		press("Allow once")?.click();
		await settle();
		window.dispatchEvent(new Event("pagehide"));
		await settle();
		expect(f.approved).toHaveBeenCalledTimes(1);
		expect(f.view.el.querySelector(".messages .decided")).toBeNull();
		expect(f.view.el.querySelector(".decision-dock .auth-card h3")?.textContent).toBe("Send an email");
		expect(press("Allow once")?.disabled).toBe(false);
		expect(f.view.el.querySelector(".decision-dock .decision-error")?.textContent).toBe(refusal);
	});

	it("show a docked Gmail draft once: not in the thread as well, and back there when the dock lets go", async () => {
		const f = setup(true);
		const letter: TranscriptInteraction = {
			kind: "interaction",
			id: id(734),
			sequence: 1,
			actorUserId: userA.id,
			createdAt: "2026-09-05T10:00:00Z",
			request: {
				surface: "draft",
				title: "New email",
				payload: {
					platform: "email",
					connectorId: "gmail",
					to: ["ada@acme.test"],
					cc: [],
					subject: "Our offer",
					body: "Hello Ada",
				},
			},
		};
		f.show([letter]);
		f.store.set({
			questions: [],
			decisions: [
				{
					kind: "draft",
					sessionId: session.sessionId,
					interactionId: letter.id,
					sequence: 1,
					actorUserId: userA.id,
					staffAgentId: staff.id,
					request: letter.request,
					createdAt: letter.createdAt,
				},
			],
		});
		await settle();
		expect(f.view.el.querySelector<HTMLTextAreaElement>(".decision-dock .email-draft-body")?.value).toBe("Hello Ada");
		expect(f.view.el.querySelector(".messages .email-draft-card")).toBeNull();

		f.view.el.querySelector<HTMLTextAreaElement>(".decision-dock .email-draft-body")!.value = "Hello Ada, again";
		f.view.el
			.querySelector<HTMLTextAreaElement>(".decision-dock .email-draft-body")
			?.dispatchEvent(new Event("input", { bubbles: true }));
		f.store.set({ decisions: [] });
		await settle();
		expect(f.view.el.querySelector(".decision-dock .email-draft-card")).toBeNull();
		expect(f.view.el.querySelector<HTMLTextAreaElement>(".messages .email-draft-body")?.value).toBe(
			"Hello Ada, again",
		);
	});

	it("are gathered in no other agent's thread", async () => {
		const f = setup(false);
		await settle();
		expect(f.view.el.querySelector(".decision-dock")).toBeNull();
		expect(f.view.el.querySelector(".messages .interaction-card .interaction-title")?.textContent).toBe(
			"Approve the mission?",
		);
	});

	const update = (n: number, text: string): TranscriptItem => ({
		kind: "agent",
		id: id(400 + n),
		sequence: n,
		text,
		attachmentCount: 0,
		phase: "final",
		runId: id(500 + n),
		wokenBy: "agent",
		createdAt: `2026-09-05T10:0${n}:00Z`,
	});
	it("asks once for a verified outcome, binds approval to the review and warns before publishing", async () => {
		vi.useFakeTimers();
		const ac = new AbortController();
		const ready = makeMission({ profileId: profileA.profileId });
		const updated = {
			...ready,
			reviewToken: "b".repeat(64),
			tasks: ready.tasks.map((task) => ({ ...task, autoPublish: task.taskKey === "web" })),
		};
		const client = missionClient(ready);
		client.listMissions.mockResolvedValueOnce([{ ...ready, status: "active" }]);
		const missions = new MissionsStore(ready.profileId, client, ac.signal);
		missions.setAccess(true, true);
		const f = setup(true, missions);
		try {
			f.store.set({ questions: [], decisions: [] });
			f.show([update(2, "Checkout is being updated.")]);
			await settle();
			const dock = f.view.el.querySelector<HTMLElement>(".decision-dock")!;
			const primary = () => dock.querySelector<HTMLButtonElement>(".decision-actions .btn-primary");
			expect(dock.hidden).toBe(true);
			expect(f.view.el.textContent).not.toContain(ready.title);
			await missions.refresh();
			await vi.advanceTimersByTimeAsync(SETTLE_MS + 1);
			expect(dock.querySelectorAll(".decision-stage .auth-card")).toHaveLength(1);
			expect(dock.querySelector(".decision-surface-strip")).toBeNull();
			expect(f.view.el.querySelector(".messages")?.textContent).not.toContain(ready.title);
			expect(dock.textContent).toContain(ready.title);
			expect(dock.textContent).not.toMatch(/mission|agent|tasks|orderId|checkout endpoint/i);
			expect(primary()?.textContent).toBe("Review changes");
			primary()!.click();
			const links = [...dock.querySelectorAll<HTMLButtonElement>(".interaction-options [aria-label^=Review]")];
			expect(links.map((link) => link.textContent)).toEqual(["Backend API", "Customer Web"]);
			primary()!.click();
			expect(client.shipMission).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(SETTLE_MS + 1);
			links[1]!.click();
			expect(f.openSurface).toHaveBeenCalledWith("customer-web", "99999999-9999-4999-8999-999999999999");
			expect(client.shipMission).not.toHaveBeenCalled();
			const prior = primary()!;
			expect(prior.textContent).toBe("Approve changes");
			client.shipMission.mockRejectedValueOnce(new Error("Mission approval changed"));
			client.getMission.mockResolvedValueOnce(updated);
			prior.click();
			prior.click();
			await settle();
			expect(client.shipMission).toHaveBeenCalledTimes(1);
			expect(client.shipMission).toHaveBeenCalledWith(ready.id, ready.reviewToken, expect.any(AbortSignal));
			expect(dock.querySelector("[role=alert]")?.textContent).toContain("Review them again");
			expect(dock.textContent).not.toContain("Mission");
			expect(dock.textContent).toContain("Approval also publishes changes on Customer Web.");
			expect(primary()?.textContent).toBe("Review changes");
			prior.click();
			primary()!.click();
			expect(client.shipMission).toHaveBeenCalledTimes(1);
			expect(primary()?.textContent).toBe("Approve and publish");
			await vi.advanceTimersByTimeAsync(SETTLE_MS + 1);
			primary()!.click();
			await settle();
			expect(client.shipMission).toHaveBeenCalledTimes(2);
			expect(client.shipMission).toHaveBeenLastCalledWith(ready.id, updated.reviewToken, expect.any(AbortSignal));
			expect(dock.hidden).toBe(true);
			expect(f.view.el.textContent).not.toContain(ready.title);
		} finally {
			ac.abort();
			vi.useRealTimers();
		}
	});

	it("uses the same decision tabs as questions and lets the member defer without approving", async () => {
		const ac = new AbortController();
		const ready = makeMission({ profileId: profileA.profileId });
		const client = missionClient(ready);
		const missions = new MissionsStore(ready.profileId, client, ac.signal);
		missions.setAccess(true, true);
		try {
			const f = setup(true, missions);
			await settle();
			const dock = f.view.el.querySelector<HTMLElement>(".decision-dock")!;
			const stage = dock.querySelector(".decision-stage")!;
			const tabs = dock.querySelector(".decision-tabs")!;
			expect(stage.querySelector(".interaction-title")?.textContent).toBe(card.request.title);
			expect(stage.textContent).not.toContain(ready.title);
			expect(tabs.querySelectorAll("[role=tab]")).toHaveLength(2);
			tabs.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
			expect(stage.querySelectorAll(".decision-card")).toHaveLength(1);
			expect(stage.querySelector(".review-headline")?.textContent).toBe(ready.title);
			const later = stage.querySelector<HTMLButtonElement>(".decision-actions .btn")!;
			expect(later.textContent).toBe("Not now");
			later.click();
			await missions.refresh();
			expect(stage.querySelector(".interaction-title")?.textContent).toBe(card.request.title);
			expect(dock.textContent).not.toContain(ready.title);
			f.store.set({ questions: [], decisions: [] });
			await settle();
			expect(dock.hidden).toBe(true);
			client.listMissions.mockResolvedValueOnce([{ ...ready, reviewToken: "c".repeat(64) }]);
			await missions.refresh();
			expect(stage.querySelector(".review-headline")?.textContent).toBe(ready.title);
			missions.setAccess(true, false);
			await settle();
			expect(dock.hidden).toBe(true);
			expect(f.answered).not.toHaveBeenCalled();
			expect(client.shipMission).not.toHaveBeenCalled();
		} finally {
			ac.abort();
		}
	});

	it("does not load linked approvals when talking to another agent", async () => {
		const ac = new AbortController();
		const client = missionClient(makeMission({ profileId: profileA.profileId }));
		const missions = new MissionsStore(profileA.profileId, client, ac.signal);
		missions.setAccess(true, true);
		try {
			const f = setup(false, missions);
			await settle();
			expect(client.listMissions).not.toHaveBeenCalled();
			expect(f.view.el.querySelector(".decision-surface-strip")).toBeNull();
		} finally {
			ac.abort();
		}
	});
	const folds = (f: ReturnType<typeof setup>) =>
		[...f.view.el.querySelectorAll(".messages .thread-fold")].map((row) => row.textContent);

	it("keeps unasked updates on one folded line when only an approval the dock shows stands between them", async () => {
		const f = setup(true);
		const request = waitingApproval(f, id(310));
		f.show([
			update(2, "Webdesign has your brief."),
			{ ...request, sequence: 3 },
			update(4, "Three versions are ready."),
		]);
		await settle();
		expect(f.view.el.querySelector(".messages .auth-card")).toBeNull();
		expect(folds(f)).toEqual(["2 updatesThree versions are ready."]);
	});

	it("keeps them on one line too when only the answer of an approval card stands between them", async () => {
		const f = setup(false);
		const request = waitingApproval(f, id(311));
		f.store.set({ questions: [], decisions: [] });
		const answer: TranscriptItem = {
			kind: "authorization_decision",
			id: id(312),
			sequence: 4,
			actorUserId: userA.id,
			body: {
				entry: { type: "custom", customType: "authorization_decision", data: { requestEventId: request.id } },
			},
			createdAt: "2026-09-05T10:03:00Z",
		};
		f.show([request, update(2, "Webdesign has your brief."), answer, update(5, "Three versions are ready.")]);
		await settle();
		expect(folds(f)).toEqual(["2 updatesThree versions are ready."]);
	});

	it("releases thread subscriptions once a sent decision settles in projection and caps retained sent entries", async () => {
		vi.useFakeTimers();
		try {
			const f = setup(true);
			await vi.advanceTimersByTimeAsync(0);
			const otherSessionId = id(798);
			const otherStore = f.company.conversation(otherSessionId, false);
			let activeSubscriptions = 0;
			const originalSubscribe = otherStore.subscribe.bind(otherStore);
			vi.spyOn(otherStore, "subscribe").mockImplementation((listener) => {
				activeSubscriptions += 1;
				const stop = originalSubscribe(listener);
				return () => {
					activeSubscriptions -= 1;
					stop();
				};
			});

			const pendingDecision = { ...listed, sessionId: otherSessionId, interactionId: id(797) };
			f.store.set({ questions: [pendingDecision], decisions: [{ ...pendingDecision, kind: "question" as const }] });
			await vi.advanceTimersByTimeAsync(SETTLE_MS + 10);
			f.view.el.querySelector<HTMLButtonElement>(".decision-dock .interaction-options .btn")?.click();
			await vi.advanceTimersByTimeAsync(0);
			window.dispatchEvent(new Event("pagehide"));
			await vi.advanceTimersByTimeAsync(0);
			expect(f.answered).toHaveBeenCalledTimes(1);

			// WHY: A queued pending answer on another thread can still fail, so the dock must keep watching it.
			f.store.set({ questions: [], decisions: [] });
			await vi.advanceTimersByTimeAsync(0);
			expect(activeSubscriptions).toBe(1);
			expect(f.view.el.querySelectorAll(".messages .decided")).toHaveLength(1);
			otherStore.set({
				loading: false,
				projection: {
					items: [
						{
							kind: "interaction",
							id: pendingDecision.interactionId,
							sequence: 1,
							actorUserId: userA.id,
							createdAt: listed.createdAt,
							request: listed.request,
							answer: {
								outcome: "answered",
								answer: { values: ["Approve"] },
								answeredBy: userA.id,
								answeredAt: "2026-09-05T10:01:00Z",
								pending: true,
							},
						},
					],
					hiddenCount: 0,
					lastSequence: 1,
				},
			});
			await vi.advanceTimersByTimeAsync(0);
			expect(activeSubscriptions).toBe(1);

			// WHY: If that queued answer fails delivery, the retained subscription drops the receipt in the open thread.
			otherStore.set({
				loading: false,
				projection: {
					items: [
						{
							kind: "interaction",
							id: pendingDecision.interactionId,
							sequence: 1,
							actorUserId: userA.id,
							createdAt: listed.createdAt,
							request: listed.request,
							answerFailed: true,
						},
					],
					hiddenCount: 0,
					lastSequence: 1,
				},
			});
			await vi.advanceTimersByTimeAsync(0);
			expect(activeSubscriptions).toBe(0);
			expect(f.view.el.querySelectorAll(".messages .decided")).toHaveLength(0);

			// WHY: Once a sent answer is durably written (not pending, not failed), the dock releases its subscription.
			const settledDecision = { ...listed, sessionId: otherSessionId, interactionId: id(799) };
			f.store.set({ questions: [settledDecision], decisions: [{ ...settledDecision, kind: "question" as const }] });
			await vi.advanceTimersByTimeAsync(SETTLE_MS + 10);
			f.view.el.querySelector<HTMLButtonElement>(".decision-dock .interaction-options .btn")?.click();
			await vi.advanceTimersByTimeAsync(0);
			window.dispatchEvent(new Event("pagehide"));
			await vi.advanceTimersByTimeAsync(0);
			f.store.set({ questions: [], decisions: [] });
			await vi.advanceTimersByTimeAsync(0);
			expect(activeSubscriptions).toBe(1);

			otherStore.set({
				loading: false,
				projection: {
					items: [
						{
							kind: "interaction",
							id: settledDecision.interactionId,
							sequence: 2,
							actorUserId: userA.id,
							createdAt: listed.createdAt,
							request: listed.request,
							answer: {
								outcome: "answered",
								answer: { values: ["Approve"] },
								answeredBy: userA.id,
								answeredAt: "2026-09-05T10:02:00Z",
							},
						},
					],
					hiddenCount: 0,
					lastSequence: 2,
				},
			});
			await vi.advanceTimersByTimeAsync(0);
			expect(activeSubscriptions).toBe(0);

			// WHY: Answering more than 50 decisions across a long session must cap retained sent entries at 50.
			for (let index = 0; index < 55; index++) {
				const decisionId = id(800 + index);
				const next = { ...listed, interactionId: decisionId };
				f.store.set({ questions: [next], decisions: [{ ...next, kind: "question" as const }] });
				await vi.advanceTimersByTimeAsync(SETTLE_MS + 10);
				f.view.el.querySelector<HTMLButtonElement>(".decision-dock .interaction-options .btn")?.click();
				await vi.advanceTimersByTimeAsync(0);
				window.dispatchEvent(new Event("pagehide"));
				await vi.advanceTimersByTimeAsync(0);
			}
			expect(f.view.el.querySelectorAll(".messages .decided")).toHaveLength(50);
		} finally {
			vi.useRealTimers();
		}
	});
});
