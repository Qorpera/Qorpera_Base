import { type InteractionAnswer, type InteractionOutcome, questionInput } from "../../cloud/interactions.ts";
import type { OpenQuestion } from "../../cloud/open-questions.ts";
import type { HostedStaffAgent, JsonValue } from "../../cloud/types.ts";
import { agentFigure } from "../../ui/avatar.ts";
import { h, icon, replace } from "../../ui/dom.ts";
import { type InteractionCardContext, renderInteractionCard } from "../../ui/interaction-card.ts";
import type { MailAddressCalls } from "../../ui/mail-address.ts";
import { presentationLocale, t } from "../../ui/preferences.ts";
import type { ConversationState } from "../company.ts";
import type { MissionsStore } from "../missions-store.ts";
import { ANSWERED_HOLD_MS, type OpenQuestions, questionApps } from "../open-questions.ts";
import type { Store } from "../state.ts";

export interface QuestionDockHost {
	readonly questions: OpenQuestions;
	readonly agent: (agentId: string) => HostedStaffAgent | undefined;
	readonly memberName: (userId: string | undefined) => string;
	readonly image?: InteractionCardContext["image"];
	readonly app?: InteractionCardContext["app"];
	readonly conversation: (sessionId: string) => Store<ConversationState>;
	readonly cofounderId?: string;
	readonly openSurface?: (surfaceSlug: string, sessionId?: string) => void;
	readonly missions?: MissionsStore;
}

export type QuestionMatch = (apps: ReadonlySet<string>) => boolean;

const FOLDED_KEY = "qorpera.web.question-dock-folded";

function storedFolded(): boolean {
	try {
		return localStorage.getItem(FOLDED_KEY) === "1";
	} catch {
		return false;
	}
}

function storeFolded(folded: boolean): void {
	try {
		localStorage.setItem(FOLDED_KEY, folded ? "1" : "0");
	} catch {}
}

const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

interface Held {
	readonly question: OpenQuestion;
	readonly answer: InteractionAnswer;
}

export class QuestionDock {
	readonly el: HTMLElement;
	readonly #host: QuestionDockHost;
	readonly #lifetime = new AbortController();
	#match: QuestionMatch;
	#folded = storedFolded();
	#current: string | undefined;
	readonly #held = new Map<string, Held>();
	readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
	readonly #errors = new Map<string, string>();
	readonly #typed = new Map<string, string>();
	#watched: { sessionId: string; stop: () => void } | undefined;
	#shownKey = "";
	#count = 0;
	#stopWatch: () => void;
	#cardAbort: AbortController | undefined;

	constructor(host: QuestionDockHost, match: QuestionMatch) {
		this.#host = host;
		this.#match = match;
		this.el = h("aside", { class: "question-dock", "aria-label": t("Questions for you"), hidden: true });
		const unsubscribe = host.questions.store.subscribe(() => this.#draw());
		this.#stopWatch = host.questions.watch();
		this.#lifetime.signal.addEventListener("abort", unsubscribe, { once: true });
		this.#draw();
	}

	setMatch(match: QuestionMatch): void {
		this.#match = match;
		this.#shownKey = "";
		this.#draw();
	}

	dispose(): void {
		this.#lifetime.abort();
		this.#cardAbort?.abort();
		this.#cardAbort = undefined;
		this.#stopWatch();
		this.#watched?.stop();
		this.#watched = undefined;
		for (const timer of this.#timers.values()) clearTimeout(timer);
		this.#timers.clear();
		this.el.remove();
	}

	#after(key: string, ms: number, fn: () => void): void {
		const prior = this.#timers.get(key);
		if (prior !== undefined) clearTimeout(prior);
		if (this.#lifetime.signal.aborted) return;
		const timer = setTimeout(() => {
			if (this.#timers.get(key) === timer) this.#timers.delete(key);
			if (this.#lifetime.signal.aborted) return;
			fn();
		}, ms);
		this.#timers.set(key, timer);
	}

	#cancelTimer(key: string): void {
		const timer = this.#timers.get(key);
		if (timer === undefined) return;
		clearTimeout(timer);
		this.#timers.delete(key);
	}

	#cards(): OpenQuestion[] {
		const here = (question: OpenQuestion) => this.#match(questionApps(question.request));
		const listed = this.#host.questions.store.get().questions.filter(here);
		const ids = new Set(listed.map((question) => question.interactionId));
		const held = [...this.#held.values()]
			.map((entry) => entry.question)
			.filter((question) => !ids.has(question.interactionId) && here(question));
		return [...listed, ...held].sort((a, b) =>
			a.createdAt === b.createdAt
				? a.interactionId.localeCompare(b.interactionId)
				: a.createdAt < b.createdAt
					? 1
					: -1,
		);
	}

	#answerOf(question: OpenQuestion): InteractionAnswer | undefined {
		return (
			this.#held.get(question.interactionId)?.answer ??
			this.#host.questions.conversationState(question.sessionId)?.interactionAnswers?.[
				question.interactionId.toLowerCase()
			]
		);
	}

	#draw(): void {
		if (this.#lifetime.signal.aborted) return;
		const cards = this.#cards();
		const current = cards.find((card) => card.interactionId === this.#current) ?? cards[0];
		this.#current = current?.interactionId;
		this.#watch(current?.sessionId);
		const arriving = cards.length > this.#count;
		this.#count = cards.length;
		if (!current) {
			this.#shownKey = "";
			if (!this.el.hidden) this.#leave();
			return;
		}
		this.#cancelTimer("leave");
		this.el.classList.remove("is-leaving");
		const answer = this.#answerOf(current);
		const index = cards.indexOf(current);
		const canChooseMail =
			questionInput(current.request) === "mail_address" ? this.#host.questions.canChooseMailAddress() : null;
		const key = JSON.stringify([
			current.interactionId,
			answer && [answer.outcome, answer.answer, answer.pending],
			this.#errors.get(current.interactionId),
			index,
			cards.length,
			this.#folded,
			this.#held.has(current.interactionId),
			presentationLocale(),
			canChooseMail,
		]);
		if (key === this.#shownKey && !this.el.hidden) return;
		const fresh =
			this.el.hidden || this.#shownKey === "" || !this.#shownKey.startsWith(`["${current.interactionId}"`);
		this.#shownKey = key;
		this.#cardAbort?.abort();
		this.#cardAbort = undefined;
		this.el.hidden = false;
		if (fresh) this.el.classList.remove("is-flying");
		this.el.classList.toggle("is-folded", this.#folded);
		this.el.classList.toggle("is-answered", Boolean(answer));
		replace(
			this.el,
			...(this.#folded ? [this.#pill(current, cards.length)] : this.#open(current, answer, index, cards)),
		);
		if (fresh) this.#play("is-arriving");
		else if (arriving && this.#folded) this.#play("is-nudging");
	}

	#open(current: OpenQuestion, answer: InteractionAnswer | undefined, index: number, cards: OpenQuestion[]) {
		const agent = this.#host.agent(current.staffAgentId);
		const name = agent?.displayName ?? t("The agent");
		const answered = Boolean(answer);
		const declined = answer !== undefined && ["declined", "dismissed", "discarded"].includes(answer.outcome);
		const sent = this.#held.has(current.interactionId);
		const control = (iconName: string, label: string, onclick: () => void, extra = "") =>
			h(
				"button",
				{
					type: "button",
					class: `question-dock-button ${extra}`.trim(),
					title: label,
					"aria-label": label,
					onclick,
				},
				icon(iconName),
			);
		const step = (delta: number) => {
			const next = cards[(index + delta + cards.length) % cards.length];
			if (!next) return;
			this.#current = next.interactionId;
			this.#draw();
		};
		const head = h(
			"header",
			{ class: "question-dock-head" },
			h(
				"span",
				{ class: "question-dock-figure" },
				agentFigure(agent, name, { size: 34, activity: answered ? "Done" : "Waiting", ask: "question" }),
			),
			h(
				"span",
				{ class: "question-dock-copy" },
				h(
					"strong",
					{ class: "question-dock-title", "aria-live": "polite" },
					!answered
						? t("{name} asks you", { name })
						: declined
							? t("Skipped")
							: sent
								? t("Sent to {name}", { name })
								: t("Sending to {name}…", { name }),
				),
				sent && !declined ? h("small", { class: "question-dock-note" }, t("{name} is on it", { name })) : null,
			),
			cards.length > 1
				? h(
						"span",
						{ class: "question-dock-steps" },
						control("back", t("Previous question"), () => step(-1)),
						h(
							"span",
							{ class: "question-dock-count" },
							t("{index} of {count}", { index: String(index + 1), count: String(cards.length) }),
						),
						control("back", t("Next question"), () => step(1), "is-next"),
					)
				: null,
			control("chevron-down", t("Hide the question"), () => this.#setFolded(true)),
		);
		const cardAbort = new AbortController();
		this.#cardAbort = cardAbort;
		const address = !answered && questionInput(current.request) === "mail_address";
		const card = renderInteractionCard(
			{
				id: current.interactionId,
				actorUserId: current.actorUserId,
				request: current.request,
				createdAt: current.createdAt,
				...(answer ? { answer } : {}),
			},
			{
				agentName: name,
				memberName: (userId) => this.#host.memberName(userId),
				canAnswer: !answered,
				inDock: true,
				signal: cardAbort.signal,
				...(this.#host.image ? { image: this.#host.image } : {}),
				...(this.#host.app ? { app: this.#host.app } : {}),
				...(address ? { mailAddress: this.#mailAddress(current, cardAbort.signal) } : {}),
				typed: this.#typed.get(current.interactionId),
				onTyped: (text) => this.#typed.set(current.interactionId, text),
				answer: (outcome, value) => this.#answer(current, outcome, value),
			},
		);
		const error = this.#errors.get(current.interactionId);
		return [
			head,
			h("div", { class: "question-dock-card" }, card),
			error ? h("p", { class: "question-dock-error", role: "alert" }, error) : null,
			sent && !declined ? h("span", { class: "question-dock-burst", "aria-hidden": "true" }, icon("check")) : null,
		];
	}

	#pill(current: OpenQuestion, count: number): HTMLElement {
		const agent = this.#host.agent(current.staffAgentId);
		const name = agent?.displayName ?? t("The agent");
		const label =
			count > 1 ? t("{count} questions for you", { count: String(count) }) : t("{name} asks you", { name });
		return h(
			"button",
			{
				type: "button",
				class: "question-dock-pill",
				"aria-expanded": "false",
				onclick: () => this.#setFolded(false),
			},
			h(
				"span",
				{ class: "question-dock-figure" },
				agentFigure(agent, name, { size: 26, activity: "Waiting", ask: "question" }),
			),
			h("span", { class: "question-dock-pill-label" }, label),
			count > 1 ? h("span", { class: "question-dock-badge" }, String(count)) : null,
		);
	}

	#mailAddress(question: OpenQuestion, signal: AbortSignal): MailAddressCalls {
		const calls = this.#host.questions.mailAddressCalls(question);
		return {
			...calls,
			choose: async (handle) => {
				this.#errors.delete(question.interactionId);
				let address: string;
				try {
					address = await calls.choose(handle);
				} catch (error) {
					if (signal.aborted && !this.#lifetime.signal.aborted) {
						const said = this.#host.questions.conversationState(question.sessionId)?.interactionError;
						this.#errors.set(
							question.interactionId,
							said ??
								(error instanceof Error && error.message
									? error.message
									: t("The address could not be made. Try again.")),
						);
						this.#shownKey = "";
						this.#draw();
					}
					throw error;
				}
				this.#typed.delete(question.interactionId);
				if (this.#lifetime.signal.aborted) return address;
				const answer = this.#host.questions.conversationState(question.sessionId)?.interactionAnswers?.[
					question.interactionId.toLowerCase()
				] ?? {
					outcome: "answered",
					answer: { values: [address] },
					answeredAt: new Date().toISOString(),
				};
				this.#hold(question, { ...answer, pending: false });
				this.#shownKey = "";
				this.#draw();
				return address;
			},
		};
	}

	async #answer(question: OpenQuestion, outcome: InteractionOutcome, value: Record<string, JsonValue>): Promise<void> {
		this.#errors.delete(question.interactionId);
		try {
			await this.#host.questions.answer(question, outcome, value);
		} catch (error) {
			if (!this.#lifetime.signal.aborted) {
				const said = this.#host.questions.conversationState(question.sessionId)?.interactionError;
				this.#errors.set(
					question.interactionId,
					said ??
						(error instanceof Error && error.message
							? error.message
							: t("Your answer could not be sent. Try again.")),
				);
				this.#shownKey = "";
				this.#draw();
			}
			throw error;
		}
		this.#typed.delete(question.interactionId);
		if (this.#lifetime.signal.aborted) return;
		const answer = this.#host.questions.conversationState(question.sessionId)?.interactionAnswers?.[
			question.interactionId.toLowerCase()
		] ?? {
			outcome,
			answer: value,
			answeredAt: new Date().toISOString(),
		};
		this.#hold(question, { ...answer, pending: false });
		this.#shownKey = "";
		this.#draw();
	}

	#hold(question: OpenQuestion, answer: InteractionAnswer): void {
		if (this.#lifetime.signal.aborted) return;
		this.#held.set(question.interactionId, { question, answer });
		this.#after(question.interactionId, ANSWERED_HOLD_MS, () => {
			const go = () => {
				if (this.#lifetime.signal.aborted) return;
				this.#held.delete(question.interactionId);
				this.#host.questions.forget(question.interactionId);
				if (this.#current === question.interactionId) this.#current = undefined;
				this.#shownKey = "";
				this.#draw();
			};
			if (reducedMotion() || this.el.hidden || this.#current !== question.interactionId) return go();
			this.el.classList.add("is-flying");
			this.#after(`${question.interactionId}:fly`, 260, () => {
				this.el.classList.remove("is-flying");
				go();
			});
		});
		this.#after(`${question.interactionId}:read`, ANSWERED_HOLD_MS + 1_000, () => {
			void this.#host.questions.refresh();
		});
	}

	#watch(sessionId: string | undefined): void {
		if (this.#watched?.sessionId === sessionId) return;
		this.#watched?.stop();
		this.#watched = sessionId
			? { sessionId, stop: this.#host.conversation(sessionId).subscribe(() => this.#draw()) }
			: undefined;
	}

	#setFolded(folded: boolean): void {
		this.#folded = folded;
		storeFolded(folded);
		this.#shownKey = "";
		this.#draw();
		const target = folded
			? this.el.querySelector<HTMLElement>(".question-dock-pill")
			: this.el.querySelector<HTMLElement>(".question-dock-card button:not([aria-disabled='true'])");
		target?.focus({ preventScroll: true });
	}

	#play(name: string): void {
		if (reducedMotion()) return;
		this.el.classList.remove(name);
		// WHY: Force reflow so re-adding the animation class restarts the CSS transition.
		void this.el.offsetWidth;
		this.el.classList.add(name);
		this.el.addEventListener("animationend", () => this.el.classList.remove(name), {
			once: true,
			signal: this.#lifetime.signal,
		});
	}

	#leave(): void {
		this.#cardAbort?.abort();
		this.#cardAbort = undefined;
		if (reducedMotion()) {
			this.el.hidden = true;
			replace(this.el);
			return;
		}
		this.el.classList.add("is-leaving");
		this.#after("leave", 220, () => {
			this.el.classList.remove("is-leaving");
			if (this.#cards().length === 0) {
				this.el.hidden = true;
				replace(this.el);
			}
		});
	}
}
