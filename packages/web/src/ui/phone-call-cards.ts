import {
	effectivePhoneContextStatus,
	effectivePhoneQuestionState,
	formatPhoneCountdown,
	PHONE_CALL_CONTEXT_MAX_CHARS,
	PHONE_CALL_POLICY_URL,
	PHONE_CALL_TERMS_URL,
	type PhoneCallContextRequest,
	type PhoneCallQuestion,
} from "@qorpera/contracts";
import type { ActionReviewAnswer, ActionReviewCard } from "../cloud/review-rules.ts";
import type { JsonValue } from "../cloud/types.ts";
import { stoppedCardNote } from "./card-notes.ts";
import { button, h, icon } from "./dom.ts";
import { t } from "./preferences.ts";

function reviewDetail(card: ActionReviewCard, key: string): string | undefined {
	return card.details.find(([k]) => k === key)?.[1];
}

function safeExternalUrl(candidate: string | undefined, fallback: string): string {
	if (!candidate) return fallback;
	try {
		const url = new URL(candidate);
		return url.protocol === "https:" ? url.href : fallback;
	} catch {
		return fallback;
	}
}

export interface PhoneCallReviewCardOptions {
	readonly answer?: (answer: ActionReviewAnswer, ruleText?: string) => void;
	readonly memberName: (userId: string) => string;
	readonly agentName?: string;
	readonly answerFailed?: boolean;
	readonly chainStopped?: boolean;
}

export function renderPhoneCallReviewCard(
	card: ActionReviewCard,
	resolved: Record<string, JsonValue> | undefined,
	options: PhoneCallReviewCardOptions,
): HTMLElement {
	const decision = typeof resolved?.decision === "string" ? resolved.decision : "";
	const state = !resolved ? "pending" : decision === "approved" ? "approved" : "declined";
	const stage = reviewDetail(card, "phoneCallStage") === "terms" ? "terms" : "call";
	const agentName = options.agentName || t("Your agent");
	const calleeName = reviewDetail(card, "calleeName");
	const destination = reviewDetail(card, "destination") || card.target || "";
	const calleeKind = reviewDetail(card, "calleeKind") === "person" ? "person" : "business";
	const purpose = reviewDetail(card, "purpose") || "";
	const calleeLabel = calleeName || destination || t("this number");

	if (state !== "pending") {
		const settledLabel =
			stage === "terms"
				? state === "approved"
					? t("Allowed")
					: t("Declined")
				: state === "approved"
					? t("Approved call · {callee}", { callee: calleeLabel })
					: t("Declined call · {callee}", { callee: calleeLabel });
		return h(
			"article",
			{
				class: "auth-card action-review-card phone-call-review-card is-folded",
				"data-decision-state": state,
				"data-review-id": card.reviewId,
				"data-phone-stage": stage,
				tabindex: "-1",
			},
			h(
				"span",
				{ class: `review-mark is-${state}`, "aria-hidden": "true" },
				icon(state === "approved" ? "check" : "close"),
			),
			h("p", { class: "review-folded" }, h("span", { class: "review-outcome" }, settledLabel)),
		);
	}

	const waitingFor =
		card.approverScope === "member"
			? t("Waiting for {name} to approve.", { name: card.approverName || t("the member") })
			: t("Waiting for an owner or admin to approve.");
	const failed =
		options.answerFailed && options.answer
			? h("p", { class: "review-failed" }, t("That answer did not reach the agent. Answer again."))
			: null;
	const stopped = options.chainStopped
		? h("p", { class: "review-stopped" }, stoppedCardNote(Boolean(options.answer)))
		: null;

	const titlebar = h(
		"header",
		{ class: "phone-call-review-titlebar" },
		icon("phone"),
		h("span", null, t("Phone call")),
	);

	if (stage === "terms") {
		const termsUrl = safeExternalUrl(reviewDetail(card, "termsUrl"), PHONE_CALL_TERMS_URL);
		const policyUrl = safeExternalUrl(reviewDetail(card, "policyUrl"), PHONE_CALL_POLICY_URL);
		return h(
			"article",
			{
				class: "auth-card action-review-card phone-call-review-card is-terms",
				"data-decision-state": state,
				"data-review-id": card.reviewId,
				"data-phone-stage": "terms",
				tabindex: "-1",
			},
			titlebar,
			h(
				"h3",
				{ class: "phone-call-review-heading" },
				t("{agent} wants to make phone calls for you", { agent: agentName }),
			),
			h(
				"p",
				{ class: "phone-call-terms-body" },
				t(
					"Use phone calls only to reach real businesses and consenting people on your behalf. Automated calls must not be used for spam, scams, harassment, impersonation, or emergency lines.",
				),
			),
			h(
				"p",
				{ class: "phone-call-terms-links" },
				h("a", { href: termsUrl, target: "_blank", rel: "noopener noreferrer" }, t("Terms of Service")),
				" · ",
				h("a", { href: policyUrl, target: "_blank", rel: "noopener noreferrer" }, t("Acceptable Use Policy")),
			),
			failed,
			stopped,
			options.answer
				? h(
						"div",
						{ class: "decision-actions" },
						h("button", { type: "button", class: "btn", onclick: () => options.answer?.("deny") }, t("Decline")),
						h(
							"button",
							{ type: "button", class: "btn btn-primary", onclick: () => options.answer?.("allow_once") },
							t("Accept"),
						),
					)
				: h("p", { class: "review-waiting" }, waitingFor),
		);
	}

	const heading = calleeName ? t("Call {callee}?", { callee: calleeName }) : t("Call this number?");
	return h(
		"article",
		{
			class: "auth-card action-review-card phone-call-review-card is-confirm",
			"data-decision-state": state,
			"data-review-id": card.reviewId,
			"data-phone-stage": "call",
			tabindex: "-1",
		},
		titlebar,
		h(
			"div",
			{ class: "phone-call-confirm-body" },
			h(
				"div",
				{ class: "phone-call-callee-icon", "aria-hidden": "true" },
				icon(calleeKind === "person" ? "person" : "storefront"),
			),
			h(
				"div",
				{ class: "phone-call-callee-copy" },
				h("h3", { class: "phone-call-review-heading" }, heading),
				destination ? h("p", { class: "phone-call-review-number" }, destination) : null,
				purpose ? h("p", { class: "phone-call-review-purpose" }, purpose) : null,
			),
		),
		failed,
		stopped,
		options.answer
			? h(
					"div",
					{ class: "decision-actions" },
					h("button", { type: "button", class: "btn", onclick: () => options.answer?.("deny") }, t("Cancel")),
					h(
						"button",
						{ type: "button", class: "btn btn-primary", onclick: () => options.answer?.("allow_once") },
						t("Call"),
					),
				)
			: h("p", { class: "review-waiting" }, waitingFor),
	);
}

export interface PhoneCallQuestionCardCallbacks {
	readonly canAnswer: boolean;
	readonly agentName: string;
	readonly callEnded: boolean;
	readonly onSubmit: (action: "send" | "skip", answer?: string) => Promise<void>;
}

export class PhoneCallQuestionCardController {
	readonly el: HTMLElement;
	readonly #input: HTMLInputElement;
	readonly #countdown: HTMLSpanElement;
	readonly #promptEl: HTMLElement;
	readonly #sendBtn: HTMLButtonElement;
	readonly #skipBtn: HTMLButtonElement;
	readonly #openBody: HTMLElement;
	readonly #settledWrap: HTMLElement;
	readonly #errorEl: HTMLElement;
	#question: PhoneCallQuestion;
	#callbacks: PhoneCallQuestionCardCallbacks;
	#busy = false;
	#expanded = false;
	#timer: ReturnType<typeof setInterval> | undefined;

	constructor(question: PhoneCallQuestion, callbacks: PhoneCallQuestionCardCallbacks) {
		this.#question = question;
		this.#callbacks = callbacks;
		this.#promptEl = h("h4", { class: "phone-call-inline-heading" }, question.prompt);
		this.#countdown = h("span", { class: "phone-call-countdown" });
		this.#input = h("input", {
			type: "text",
			class: "phone-call-question-input",
			maxlength: PHONE_CALL_CONTEXT_MAX_CHARS,
			value: question.prefill ?? "",
			placeholder:
				question.placeholder ||
				t("Type what {agent} should say", { agent: callbacks.agentName || t("Your agent") }),
		}) as HTMLInputElement;
		this.#errorEl = h("p", { class: "phone-call-inline-error", hidden: true });
		this.#skipBtn = button(t("Skip"), () => void this.#submit("skip"), { small: true });
		this.#sendBtn = button(t("Send"), () => void this.#submit("send"), { primary: true, small: true });
		this.#input.oninput = () => {
			this.#errorEl.hidden = true;
			this.#syncButtons();
		};
		this.#input.onkeydown = (event: KeyboardEvent) => {
			if (event.key === "Enter" && !event.isComposing) {
				event.preventDefault();
				if (!this.#sendBtn.disabled) void this.#submit("send");
			}
		};
		this.#openBody = h(
			"div",
			{ class: "phone-call-inline-body" },
			h("div", { class: "phone-call-review-titlebar" }, icon("phone"), h("span", null, t("Phone call"))),
			this.#promptEl,
			h("p", { class: "phone-call-inline-subtitle" }, this.#countdown),
			this.#input,
			this.#errorEl,
			h("div", { class: "phone-call-inline-actions" }, this.#skipBtn, this.#sendBtn),
		);
		this.#settledWrap = h("div", { class: "phone-call-inline-settled", hidden: true });
		this.el = h(
			"section",
			{ class: "phone-call-question-card", "data-question-id": question.id },
			this.#openBody,
			this.#settledWrap,
		);
		this.#render();
		this.#startTimer();
	}

	update(question: PhoneCallQuestion, callbacks: PhoneCallQuestionCardCallbacks): void {
		this.#question = question;
		this.#callbacks = callbacks;
		this.#render();
	}

	dispose(): void {
		if (this.#timer) {
			clearInterval(this.#timer);
			this.#timer = undefined;
		}
	}

	#startTimer(): void {
		if (this.#timer) return;
		this.#timer = setInterval(() => {
			if (this.#effectiveState() === "open") {
				this.#renderCountdown();
			} else {
				this.#render();
				this.dispose();
			}
		}, 1_000);
	}

	#effectiveState(): PhoneCallQuestion["state"] {
		return effectivePhoneQuestionState(this.#question, this.#callbacks.callEnded, Date.now());
	}

	#syncButtons(): void {
		const open = this.#effectiveState() === "open";
		const canAct = open && this.#callbacks.canAnswer && !this.#busy;
		this.#input.disabled = !canAct;
		this.#skipBtn.disabled = !canAct;
		this.#sendBtn.disabled = !canAct || !this.#input.value.trim();
	}

	#renderCountdown(): void {
		const remaining = Math.max(0, this.#question.deadlineAtMs - Date.now());
		this.#countdown.textContent = t("{callee} is asking · Respond in {time}", {
			callee: this.#question.askedBy,
			time: formatPhoneCountdown(remaining),
		});
	}

	#render(): void {
		const state = this.#effectiveState();
		this.el.dataset.questionState = state;
		if (state === "open") {
			this.#openBody.hidden = false;
			this.#settledWrap.hidden = true;
			this.#promptEl.textContent = this.#question.prompt;
			this.#renderCountdown();
			this.#syncButtons();
			return;
		}
		this.dispose();
		this.#openBody.hidden = true;
		this.#settledWrap.hidden = false;
		const label =
			state === "sent"
				? t("Submitted")
				: state === "skipped"
					? t("Skipped")
					: state === "timed_out"
						? t("No reply in time")
						: t("Call ended");
		const hasDetail = state === "sent" && Boolean(this.#question.answer);
		const chip = h(
			"button",
			{
				type: "button",
				class: "phone-call-settled-toggle",
				disabled: !hasDetail,
				"aria-expanded": hasDetail ? String(this.#expanded) : undefined,
				onclick: () => {
					if (!hasDetail) return;
					this.#expanded = !this.#expanded;
					this.#render();
				},
			},
			icon(state === "sent" ? "check" : "info"),
			h("span", { class: "phone-call-settled-label" }, label),
			h("span", { class: "phone-call-settled-prompt" }, this.#question.prompt),
		);
		const detail =
			hasDetail && this.#expanded
				? h(
						"div",
						{ class: "phone-call-settled-detail" },
						h("span", { class: "phone-call-settled-key" }, t("Your answer")),
						h("p", null, this.#question.answer ?? ""),
					)
				: null;
		this.#settledWrap.replaceChildren(chip, ...(detail ? [detail] : []));
	}

	async #submit(action: "send" | "skip"): Promise<void> {
		if (this.#busy || this.#effectiveState() !== "open" || !this.#callbacks.canAnswer) return;
		const answer = action === "send" ? this.#input.value.trim() : undefined;
		if (action === "send" && !answer) return;
		this.#busy = true;
		this.#errorEl.hidden = true;
		this.#syncButtons();
		try {
			await this.#callbacks.onSubmit(action, answer);
		} catch (error) {
			this.#errorEl.textContent =
				error instanceof Error ? error.message : t("Could not send your reply. Try again.");
			this.#errorEl.hidden = false;
		} finally {
			this.#busy = false;
			this.#syncButtons();
		}
	}
}

export interface PhoneCallContextCardCallbacks {
	readonly canResolve: boolean;
	readonly callEnded: boolean;
	readonly onResolve: (decision: "approved" | "denied", context?: string) => Promise<void>;
}

export class PhoneCallContextCardController {
	readonly el: HTMLElement;
	readonly #textarea: HTMLTextAreaElement;
	readonly #counter: HTMLSpanElement;
	readonly #sendBtn: HTMLButtonElement;
	readonly #cancelBtn: HTMLButtonElement;
	readonly #openBody: HTMLElement;
	readonly #settledWrap: HTMLElement;
	readonly #errorEl: HTMLElement;
	#request: PhoneCallContextRequest;
	#callbacks: PhoneCallContextCardCallbacks;
	#busy = false;
	#expanded = false;
	#dirty = false;
	#timer: ReturnType<typeof setInterval> | undefined;

	constructor(request: PhoneCallContextRequest, callbacks: PhoneCallContextCardCallbacks) {
		this.#request = request;
		this.#callbacks = callbacks;
		this.#textarea = h("textarea", {
			class: "phone-call-context-textarea",
			rows: 3,
			maxlength: PHONE_CALL_CONTEXT_MAX_CHARS,
			value: request.context,
			"aria-label": t("Send this to your call?"),
		}) as HTMLTextAreaElement;
		this.#counter = h("span", { class: "phone-call-context-count" });
		this.#errorEl = h("p", { class: "phone-call-inline-error", hidden: true });
		this.#cancelBtn = button(t("Cancel"), () => void this.#submit("denied"), { small: true });
		this.#sendBtn = button(t("Send"), () => void this.#submit("approved"), { primary: true, small: true });
		this.#textarea.oninput = () => {
			this.#dirty = true;
			this.#errorEl.hidden = true;
			this.#syncButtons();
		};
		this.#textarea.onkeydown = (event: KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.isComposing) {
				event.preventDefault();
				if (!this.#sendBtn.disabled) void this.#submit("approved");
			}
		};
		this.#openBody = h(
			"div",
			{ class: "phone-call-inline-body" },
			h(
				"div",
				{ class: "phone-call-review-titlebar" },
				icon("phone"),
				h("span", null, t("Phone call")),
				request.destination ? h("span", { class: "phone-call-inline-dest" }, `· ${request.destination}`) : null,
			),
			h("h4", { class: "phone-call-inline-heading" }, t("Send this to your call?")),
			this.#textarea,
			h(
				"div",
				{ class: "phone-call-inline-footer" },
				this.#counter,
				h("div", { class: "phone-call-inline-actions" }, this.#cancelBtn, this.#sendBtn),
			),
			this.#errorEl,
		);
		this.#settledWrap = h("div", { class: "phone-call-inline-settled", hidden: true });
		this.el = h(
			"section",
			{ class: "phone-call-context-card", "data-context-id": request.id },
			this.#openBody,
			this.#settledWrap,
		);
		this.#render();
		this.#startTimer();
	}

	update(request: PhoneCallContextRequest, callbacks: PhoneCallContextCardCallbacks): void {
		this.#request = request;
		this.#callbacks = callbacks;
		if (!this.#dirty) this.#textarea.value = request.context;
		this.#render();
	}

	dispose(): void {
		if (this.#timer) {
			clearInterval(this.#timer);
			this.#timer = undefined;
		}
	}

	#startTimer(): void {
		if (this.#timer) return;
		this.#timer = setInterval(() => {
			if (this.#effectiveStatus() !== "pending") {
				this.#render();
				this.dispose();
			}
		}, 1_000);
	}

	#effectiveStatus(): PhoneCallContextRequest["status"] {
		return effectivePhoneContextStatus(this.#request, this.#callbacks.callEnded, Date.now());
	}

	#syncButtons(): void {
		const pending = this.#effectiveStatus() === "pending";
		const canAct = pending && this.#callbacks.canResolve && !this.#busy;
		const len = [...this.#textarea.value].length;
		this.#counter.textContent = `${len}/${PHONE_CALL_CONTEXT_MAX_CHARS}`;
		this.#textarea.disabled = !canAct;
		this.#cancelBtn.disabled = !canAct;
		this.#sendBtn.disabled = !canAct || !this.#textarea.value.trim() || len > PHONE_CALL_CONTEXT_MAX_CHARS;
	}

	#render(): void {
		const status = this.#effectiveStatus();
		this.el.dataset.contextStatus = status;
		if (status === "pending") {
			this.#openBody.hidden = false;
			this.#settledWrap.hidden = true;
			this.#syncButtons();
			return;
		}
		this.dispose();
		this.#openBody.hidden = true;
		this.#settledWrap.hidden = false;
		const label =
			status === "approved" ? t("Approved to send") : status === "denied" ? t("Not sent") : t("Request expired");
		const detailText = this.#request.approvedContext ?? this.#request.context;
		const chip = h(
			"button",
			{
				type: "button",
				class: "phone-call-settled-toggle",
				"aria-expanded": String(this.#expanded),
				onclick: () => {
					this.#expanded = !this.#expanded;
					this.#render();
				},
			},
			icon(status === "approved" ? "check" : "close"),
			h("span", { class: "phone-call-settled-label" }, label),
		);
		const detail = this.#expanded ? h("div", { class: "phone-call-settled-detail" }, h("p", null, detailText)) : null;
		this.#settledWrap.replaceChildren(chip, ...(detail ? [detail] : []));
	}

	async #submit(decision: "approved" | "denied"): Promise<void> {
		if (this.#busy || this.#effectiveStatus() !== "pending" || !this.#callbacks.canResolve) return;
		const text = decision === "approved" ? this.#textarea.value.trim() : undefined;
		if (decision === "approved" && !text) return;
		this.#busy = true;
		this.#errorEl.hidden = true;
		this.#syncButtons();
		try {
			await this.#callbacks.onResolve(decision, text);
		} catch (error) {
			this.#errorEl.textContent =
				error instanceof Error ? error.message : t("Could not update context request. Try again.");
			this.#errorEl.hidden = false;
		} finally {
			this.#busy = false;
			this.#syncButtons();
		}
	}
}
