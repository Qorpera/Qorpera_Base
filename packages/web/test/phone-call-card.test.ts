// @vitest-environment jsdom
import type { PhoneCallRecord } from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionReviewCard } from "../src/cloud/review-rules.ts";
import { projectTranscript } from "../src/cloud/transcript.ts";
import { renderActionReviewCard } from "../src/ui/authorization-card.ts";
import { PhoneCallCardController } from "../src/ui/phone-call-card.ts";

const CALL_ID = "14320000-0000-4000-8000-000000000401";
const COMPANY_ID = "14320000-0000-4000-8000-000000000101";
const SESSION_ID = "14320000-0000-4000-8000-000000000301";
const REVIEW_ID = "14320000-0000-4000-8000-000000000501";

function baseCall(overrides: Partial<PhoneCallRecord> = {}): PhoneCallRecord {
	return {
		callId: CALL_ID,
		companyId: COMPANY_ID,
		sessionId: SESSION_ID,
		agentName: "Co-Founder",
		conversationId: "xai_conv_42",
		voiceProvider: "xai",
		calleeKind: "business",
		name: "Acme Bakery",
		toE164: "+14155550199",
		toDisplay: "+1 (415) 555-0199",
		purpose: "Confirm pickup time",
		status: "in_progress",
		startedAtMs: Date.now() - 12_000,
		connectedAtMs: Date.now() - 10_000,
		liveTranscript: "live",
		transferAvailable: true,
		transcript: [
			{ kind: "speech", seq: 1, speaker: "callee", text: "Acme Bakery, how can I help?", atMs: Date.now() - 8_000 },
			{ kind: "action", seq: 2, action: "pressed", keys: "2", atMs: Date.now() - 6_000 },
			{ kind: "action", seq: 3, action: "shared", text: "Order 42", atMs: Date.now() - 4_000 },
		],
		questions: [],
		contextRequests: [],
		...overrides,
	};
}

describe("phone call cards and live transcript", () => {
	let root: HTMLElement;
	let controller: PhoneCallCardController | undefined;

	beforeEach(() => {
		root = document.createElement("div");
		document.body.append(root);
	});

	afterEach(() => {
		controller?.dispose();
		controller = undefined;
		document.body.replaceChildren();
		vi.restoreAllMocks();
	});

	it("renders phone call terms and call confirmation cards without Always allow", () => {
		const answers: string[] = [];
		const termsCard: ActionReviewCard = {
			reviewId: REVIEW_ID,
			title: "Accept phone calling terms",
			summary: "Accept phone calling terms",
			details: [
				["phoneCallStage", "terms"],
				["termsUrl", "https://qorpera.com/terms"],
				["policyUrl", "https://qorpera.com/acceptable-use"],
			],
			tool: "place_phone_call",
			builtIn: "none",
			rules: [],
			approverScope: "member",
			approverUserId: "user-1",
			approverName: "Ann",
			alwaysAllow: false,
		};
		const termsEl = renderActionReviewCard(termsCard, undefined, {
			agentName: "Co-Founder",
			memberName: () => "Ann",
			answer: (ans) => answers.push(ans),
		});
		expect(termsEl.textContent).toContain("Co-Founder wants to make phone calls for you");
		expect(termsEl.textContent).not.toContain("Always allow");
		const buttons = [...termsEl.querySelectorAll("button")];
		expect(buttons.map((b) => b.textContent)).toEqual(["Decline", "Accept"]);
		buttons[1]!.click();
		expect(answers).toEqual(["allow_once"]);

		const settledTerms = renderActionReviewCard(
			termsCard,
			{ decision: "approved", answeredBy: "user-1" },
			{ agentName: "Co-Founder", memberName: () => "Ann" },
		);
		expect(settledTerms.textContent).toContain("Allowed");

		const confirmCard: ActionReviewCard = {
			...termsCard,
			title: "Call Acme Bakery?",
			target: "+1 (415) 555-0199",
			details: [
				["phoneCallStage", "call"],
				["calleeKind", "business"],
				["calleeName", "Acme Bakery"],
				["destination", "+1 (415) 555-0199"],
				["purpose", "Confirm pickup time"],
			],
		};
		const confirmEl = renderActionReviewCard(confirmCard, undefined, {
			agentName: "Co-Founder",
			memberName: () => "Ann",
			answer: (ans) => answers.push(ans),
		});
		expect(confirmEl.textContent).toContain("Call Acme Bakery?");
		expect(confirmEl.textContent).toContain("+1 (415) 555-0199");
		expect(confirmEl.textContent).toContain("Confirm pickup time");
		expect([...confirmEl.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Cancel", "Call"]);
	});

	it("renders live phone call transcript, interactive question/context cards, controls, and recording player", async () => {
		const controls: Array<{ control: string; num?: string }> = [];
		const questionAnswers: Array<{ id: string; action: string; answer?: string }> = [];
		const contextResolutions: Array<{ id: string; decision: string; context?: string }> = [];

		const call = baseCall({
			questions: [
				{
					id: "q-1",
					callId: CALL_ID,
					askedBy: "Acme Bakery",
					prompt: "What time works for pickup?",
					createdAtMs: Date.now(),
					deadlineAtMs: Date.now() + 45_000,
					state: "open",
				},
			],
			contextRequests: [
				{
					id: "ctx-1",
					callId: CALL_ID,
					destination: "Acme Bakery",
					context: "Billing zip 2100",
					status: "pending",
					createdAtMs: Date.now(),
					deadlineAtMs: Date.now() + 60_000,
				},
			],
		});

		controller = new PhoneCallCardController(call, {
			canControl: true,
			memberPhoneNumber: "+4512345678",
			onControl: async (control, num) => {
				controls.push({ control, num });
			},
			onAnswerQuestion: async (id, action, answer) => {
				questionAnswers.push({ id, action, answer });
			},
			onResolveContext: async (id, decision, context) => {
				contextResolutions.push({ id, decision, context });
			},
			onLoadRecording: async () => new Blob([new Uint8Array(64)], { type: "audio/wav" }),
		});
		root.append(controller.el);

		expect(controller.el.classList.contains("is-open")).toBe(true);
		expect(controller.el.textContent).toContain("Acme Bakery");
		expect(controller.el.textContent).toContain("Co-Founder pressed 2");
		expect(controller.el.textContent).toContain("Shared context: Order 42");
		expect(controller.el.textContent).toContain("What time works for pickup?");
		expect(controller.el.textContent).toContain("Send this to your call?");

		const qInput = controller.el.querySelector<HTMLInputElement>(".phone-call-question-input")!;
		qInput.value = "3:30pm";
		qInput.dispatchEvent(new Event("input"));
		const qSend = controller.el.querySelector<HTMLButtonElement>(".phone-call-question-card .btn-primary")!;
		qSend.click();
		expect(questionAnswers).toEqual([{ id: "q-1", action: "send", answer: "3:30pm" }]);

		const ctxArea = controller.el.querySelector<HTMLTextAreaElement>(".phone-call-context-textarea")!;
		ctxArea.value = "Billing zip 2100 Copenhagen";
		ctxArea.dispatchEvent(new Event("input"));
		const ctxSend = controller.el.querySelector<HTMLButtonElement>(".phone-call-context-card .btn-primary")!;
		ctxSend.click();
		expect(contextResolutions).toEqual([
			{ id: "ctx-1", decision: "approved", context: "Billing zip 2100 Copenhagen" },
		]);

		const footerButtons = [...controller.el.querySelectorAll<HTMLButtonElement>(".phone-call-footer button")];
		expect(footerButtons.map((b) => b.textContent)).toEqual(["Take over", "End call"]);
		footerButtons[0]!.click();
		const confirmTakeOver = document.querySelector<HTMLButtonElement>(".confirm-dialog .btn-primary")!;
		expect(document.querySelector(".confirm-dialog")?.textContent).toContain("+45 12 34 56 78");
		confirmTakeOver.click();
		await Promise.resolve();
		expect(controls).toEqual([{ control: "transfer", num: undefined }]);

		controller.update(
			baseCall({
				status: "ended",
				outcome: "answered",
				endReason: "completed",
				durationMs: 42_000,
				recording: {
					status: "ready",
					storagePath: `${COMPANY_ID}/${CALL_ID}.wav`,
					mimeType: "audio/wav",
					peaks: Array.from({ length: 123 }, () => 0.5),
				},
			}),
			{
				canControl: true,
				memberPhoneNumber: "+4512345678",
				onControl: async () => undefined,
				onAnswerQuestion: async () => undefined,
				onResolveContext: async () => undefined,
				onLoadRecording: async () => new Blob([new Uint8Array(64)], { type: "audio/wav" }),
			},
		);

		expect(controller.el.querySelectorAll(".phone-call-wave-bar").length).toBe(123);
		const rateBtn = controller.el.querySelector<HTMLButtonElement>(".phone-call-rate-btn")!;
		expect(rateBtn.textContent).toBe("1×");
		rateBtn.click();
		expect(controller.el.querySelector(".phone-call-rate-btn")?.textContent).toBe("1.5×");
	});

	it("projects qorpera.phone-call/v1 session_info events into TranscriptPhoneCall items", () => {
		const projection = projectTranscript(
			[
				{
					sessionId: SESSION_ID,
					sequence: 1,
					eventId: "14320000-0000-4000-8000-000000000901",
					eventType: "session_info",
					eventHash: "a".repeat(64),
					actorUserId: "14320000-0000-4000-8000-00000000000a",
					body: {
						schema: "qorpera.phone-call/v1",
						callId: CALL_ID,
						toE164: "+14155550199",
						toDisplay: "+1 (415) 555-0199",
						calleeName: "Acme Bakery",
						calleeKind: "business",
						purpose: "Confirm pickup",
						agentName: "Co-Founder",
					},
					createdAt: "2026-12-01T10:00:00.000Z",
				},
			],
			[],
		);
		expect(projection.items).toHaveLength(1);
		expect(projection.items[0]?.kind).toBe("phone_call");
		if (projection.items[0]?.kind === "phone_call") {
			expect(projection.items[0].anchor.callId).toBe(CALL_ID);
			expect(projection.items[0].anchor.calleeName).toBe("Acme Bakery");
		}
	});
});
