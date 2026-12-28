import type { SurfaceSession, SurfaceSummary } from "@qorpera/contracts";
import { h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import { claudeSessionText, closedByClaude } from "../surface-claude.ts";
import { waitLine, waitsToRun } from "../surface-usage.ts";
import { isRunningSession, isVerifyingSession, type SurfacesStore } from "../surfaces-store.ts";

type AgentDisplayStatus = "working" | "waiting" | "applying" | "needs_input" | "failed" | "replied";

function agentStatusOf(session: SurfaceSession): AgentDisplayStatus {
	if (session.state === "needs_input") return "needs_input";
	if (session.state === "failed") return "failed";
	if (isRunningSession(session)) return waitsToRun(session) ? "waiting" : "working";
	if (session.changes.some((change) => change.status === "merging")) return "applying";
	return "replied";
}

function statusLabelOf(status: AgentDisplayStatus): string {
	switch (status) {
		case "working":
			return t("Working");
		case "waiting":
			return t("Waiting");
		case "applying":
			return t("Applying");
		case "needs_input":
			return t("Needs reply");
		case "failed":
			return t("Failed");
		case "replied":
			return t("Replied");
	}
}

function latestAgentExcerpt(session: SurfaceSession): string | null {
	for (let index = session.messages.length - 1; index >= 0; index -= 1) {
		const message = session.messages[index]!;
		if (message.authorKind === "member" || message.authorKind === "note") continue;
		const cleaned = claudeSessionText(message.text).replace(/\s+/g, " ").trim();
		if (cleaned) return cleaned.length <= 260 ? cleaned : `${cleaned.slice(0, 257).trimEnd()}…`;
	}
	return null;
}

function progressSummaryOf(session: SurfaceSession): string | null {
	const steps = session.progressSteps;
	if (!steps?.length) return null;
	const done = steps.filter((step) => step.status === "done" || step.status === "skipped").length;
	const active = steps.find((step) => step.status === "in_progress") ?? steps.find((step) => step.status === "failed");
	const fraction = `${done}/${steps.length}`;
	return active ? `${fraction} · ${active.label}` : fraction;
}

function replyPlaceholderFor(status: AgentDisplayStatus): string {
	switch (status) {
		case "needs_input":
			return t("Answer…");
		case "failed":
			return t("Reply to retry…");
		case "working":
		case "waiting":
		case "applying":
			return t("Steer this agent…");
		case "replied":
			return t("Reply…");
	}
}

export class SurfaceAgentsWindow {
	readonly el = h("aside", { class: "surface-agents-window", hidden: true });
	readonly #store: SurfacesStore;
	readonly #signal: AbortSignal;
	readonly #canWrite: (() => boolean) | undefined;
	readonly #pill = h("button", {
		type: "button",
		class: "surface-agents-pill",
		"aria-expanded": "false",
	});
	readonly #headTitle = h("span", { class: "surface-agents-head-title" }, t("Running agents"));
	readonly #headCount = h("span", { class: "surface-agents-head-count" });
	readonly #collapseBtn = h(
		"button",
		{
			type: "button",
			class: "surface-agents-collapse",
			"aria-label": t("Minimize running agents"),
			title: t("Minimize"),
		},
		icon("chevron-down"),
	);
	readonly #statusStrip = h("div", { class: "surface-agents-status", hidden: true });
	readonly #list = h("div", { class: "surface-agents-list" });
	readonly #card = h(
		"section",
		{ class: "surface-agents-card", hidden: true, "aria-label": t("Running agents") },
		h("header", { class: "surface-agents-head" }, this.#headTitle, this.#headCount, this.#collapseBtn),
		this.#statusStrip,
		this.#list,
	);
	readonly #drafts = new Map<string, string>();
	#surfaceId = "";
	#expanded = false;
	#lastAttentionKey = "";
	#renderedKey = "";

	constructor(store: SurfacesStore, signal: AbortSignal, canWrite?: () => boolean) {
		this.#store = store;
		this.#signal = signal;
		this.#canWrite = canWrite;
		this.el.append(this.#pill, this.#card);
		this.#pill.addEventListener(
			"click",
			() => {
				this.#expanded = true;
				this.#syncExpanded();
			},
			{ signal },
		);
		this.#collapseBtn.addEventListener(
			"click",
			() => {
				this.#expanded = false;
				this.#syncExpanded();
			},
			{ signal },
		);
		this.#card.addEventListener(
			"click",
			(event) => {
				this.#onCardClick(event);
			},
			{ signal },
		);
		this.#card.addEventListener(
			"submit",
			(event) => {
				event.preventDefault();
				this.#onCardSubmit(event);
			},
			{ signal },
		);
		this.#card.addEventListener(
			"input",
			(event) => {
				const input = event.target;
				if (!(input instanceof HTMLInputElement) || !input.dataset.session) return;
				this.#drafts.set(input.dataset.session, input.value);
			},
			{ signal },
		);
	}

	update(surface: SurfaceSummary | undefined): void {
		if (!surface || this.#signal.aborted) {
			this.el.hidden = true;
			this.#renderedKey = "";
			return;
		}
		if (this.#surfaceId !== surface.id) {
			this.#surfaceId = surface.id;
			this.#expanded = false;
			this.#lastAttentionKey = "";
			this.#renderedKey = "";
			this.#drafts.clear();
		}
		const state = this.#store.state;
		const workspace = state.workspaces[surface.id];
		const sessions = (workspace?.activeSessions ?? []).filter(
			(session) =>
				!isVerifyingSession(session) && (!session.missionId || session.question || session.state === "failed"),
		);
		const canReply = this.#store.canStartSessions(surface) && this.#canWrite?.() !== false;
		const historyBusy = Boolean(state.busy[`history:${surface.id}`] || surface.history?.busy);
		const historyError = !historyBusy ? surface.history?.lastError?.trim() || null : null;
		const historyErrorDirection = historyError ? (surface.history?.lastErrorDirection ?? null) : null;
		const publishBusy = Boolean(state.busy[`publish:${surface.id}`] || surface.publishStatus === "publishing");
		const publishFailed = surface.publishStatus === "failed";
		const hasActivity = sessions.length > 0 || historyBusy || Boolean(historyError) || publishBusy || publishFailed;
		if (!hasActivity) {
			this.el.hidden = true;
			this.#renderedKey = "";
			return;
		}
		this.el.hidden = false;

		const statuses = sessions.map((session) => ({ session, status: agentStatusOf(session) }));
		const needsInputCount = statuses.filter((entry) => entry.status === "needs_input").length;
		const failedCount = statuses.filter((entry) => entry.status === "failed").length;
		const workingCount = statuses.filter(
			(entry) => entry.status === "working" || entry.status === "waiting" || entry.status === "applying",
		).length;
		const repliedCount = statuses.filter((entry) => entry.status === "replied").length;

		const attentionItems = statuses
			.filter((entry) => entry.status === "needs_input" || entry.status === "failed" || entry.status === "replied")
			.map((entry) => `${entry.session.id}:${entry.status}:${entry.session.updatedAt}`);
		if (publishFailed) attentionItems.push(`publish-failed:${surface.lastPublishError ?? ""}`);
		if (historyError) attentionItems.push(`history-failed:${historyErrorDirection ?? ""}:${historyError}`);
		const attentionKey = attentionItems.join("|");
		if (attentionKey && attentionKey !== this.#lastAttentionKey) {
			this.#lastAttentionKey = attentionKey;
			this.#expanded = true;
		} else if (!attentionKey) {
			this.#lastAttentionKey = "";
		}

		const pillTone =
			needsInputCount > 0
				? "is-attention"
				: failedCount > 0 || publishFailed || Boolean(historyError)
					? "is-failed"
					: workingCount > 0 || publishBusy || historyBusy
						? "is-working"
						: "is-replied";
		const pillText =
			needsInputCount > 0
				? needsInputCount === 1
					? t("Agent needs reply")
					: t("{count} agents need reply", { count: needsInputCount })
				: failedCount > 0 || publishFailed
					? t("Update failed")
					: historyError
						? t("History step failed")
						: historyBusy
							? t("Stepping version…")
							: publishBusy
								? t("Updating live…")
								: workingCount > 0
									? workingCount === 1
										? t("1 agent working")
										: t("{count} agents working", { count: workingCount })
									: repliedCount === 1
										? t("1 agent reply")
										: t("{count} agent replies", { count: repliedCount });

		const key = JSON.stringify([
			surface.id,
			canReply,
			historyBusy,
			historyError,
			historyErrorDirection,
			publishBusy,
			publishFailed,
			surface.lastPublishError ?? null,
			pillTone,
			pillText,
			statuses.map(({ session, status }) => [
				session.id,
				session.title,
				status,
				session.currentActivity ?? null,
				progressSummaryOf(session),
				session.question,
				latestAgentExcerpt(session),
				waitLine(session) ?? null,
				closedByClaude(session) ?? null,
				Boolean(state.busy[`reply:${session.id}`]),
				Boolean(state.busy[`stop-turn:${session.id}`]),
				Boolean(state.busy[`discard-session:${session.id}`]),
			]),
		]);
		if (key === this.#renderedKey) {
			this.#syncExpanded();
			return;
		}
		this.#renderedKey = key;

		this.#pill.className = `surface-agents-pill ${pillTone}`;
		this.#pill.replaceChildren(
			h("span", { class: `surface-agents-dot ${pillTone}`, "aria-hidden": "true" }),
			h("span", { class: "surface-agents-pill-label" }, pillText),
		);
		this.#headCount.textContent = String(
			Math.max(sessions.length, publishBusy || publishFailed || historyBusy || Boolean(historyError) ? 1 : 0),
		);

		const statusRows: HTMLElement[] = [];
		if (publishFailed) {
			statusRows.push(
				h(
					"div",
					{ class: "surface-agents-status-row" },
					h(
						"span",
						{ class: "surface-agents-status-text" },
						surface.lastPublishError?.trim() || t("Live update failed."),
					),
					canReply
						? h(
								"button",
								{
									type: "button",
									class: "btn btn-small",
									"data-agents-act": "retry-publish",
								},
								t("Retry"),
							)
						: null,
				),
			);
		}
		if (historyError) {
			statusRows.push(
				h(
					"div",
					{ class: "surface-agents-status-row" },
					h("span", { class: "surface-agents-status-text" }, historyError),
					canReply && historyErrorDirection
						? h(
								"button",
								{
									type: "button",
									class: "btn btn-small",
									"data-agents-act": "retry-history",
									"data-direction": historyErrorDirection,
								},
								t("Retry"),
							)
						: null,
				),
			);
		}
		if (statusRows.length === 0 && (historyBusy || publishBusy)) {
			statusRows.push(
				h(
					"div",
					{ class: "surface-agents-status-row" },
					h("span", { class: "surface-state is-running", "aria-hidden": "true" }),
					h(
						"span",
						{ class: "surface-agents-status-text" },
						historyBusy ? t("Stepping version…") : t("Updating live…"),
					),
				),
			);
		}
		if (statusRows.length > 0) {
			this.#statusStrip.hidden = false;
			this.#statusStrip.className = `surface-agents-status${publishFailed || Boolean(historyError) ? " is-failed" : ""}`;
			this.#statusStrip.replaceChildren(...statusRows);
		} else {
			this.#statusStrip.hidden = true;
			this.#statusStrip.replaceChildren();
		}

		const focused = document.activeElement;
		const focusedSessionId =
			focused instanceof HTMLInputElement && this.#list.contains(focused) ? focused.dataset.session : undefined;
		const selectionStart = focused instanceof HTMLInputElement ? focused.selectionStart : null;
		const selectionEnd = focused instanceof HTMLInputElement ? focused.selectionEnd : null;

		const liveSessionIds = new Set(sessions.map((session) => session.id));
		for (const draftId of this.#drafts.keys()) {
			if (!liveSessionIds.has(draftId)) this.#drafts.delete(draftId);
		}

		this.#list.replaceChildren(
			...statuses.map(({ session, status }) => {
				const isWorking = status === "working" || status === "waiting";
				const payer = waitLine(session);
				const closed = closedByClaude(session);
				const isBusy =
					Boolean(state.busy[`reply:${session.id}`]) ||
					Boolean(state.busy[`stop-turn:${session.id}`]) ||
					Boolean(state.busy[`discard-session:${session.id}`]);
				const progress = progressSummaryOf(session);
				const excerpt = status === "needs_input" && session.question ? null : latestAgentExcerpt(session);
				const draft = this.#drafts.get(session.id) ?? "";
				const replyInput = h("input", {
					type: "text",
					class: "surface-agent-reply-input",
					value: draft,
					placeholder: closed ?? replyPlaceholderFor(status),
					disabled: !canReply || isBusy || closed !== undefined,
					"data-session": session.id,
					"aria-label": t("Reply to {title}", { title: session.title }),
				});
				return h(
					"article",
					{ class: `surface-agent-card is-${status}`, "data-session-id": session.id },
					h(
						"div",
						{ class: "surface-agent-head" },
						h("span", { class: `surface-agents-dot is-${status}`, "aria-hidden": "true" }),
						h("strong", { class: "surface-agent-title", title: session.title }, session.title),
						h("span", { class: "surface-agent-badge" }, statusLabelOf(status)),
						isWorking
							? h(
									"button",
									{
										type: "button",
										class: "surface-agent-icon-btn",
										disabled: !canReply || isBusy,
										"aria-label": t("Stop agent"),
										title: t("Stop agent"),
										"data-agents-act": "stop",
										"data-session": session.id,
									},
									icon("stop"),
								)
							: h(
									"button",
									{
										type: "button",
										class: "surface-agent-icon-btn",
										disabled: !canReply || isBusy,
										"aria-label": t("Dismiss"),
										title: t("Dismiss"),
										"data-agents-act": "dismiss",
										"data-session": session.id,
									},
									icon("close"),
								),
					),
					session.currentActivity ? h("p", { class: "surface-agent-activity" }, session.currentActivity) : null,
					payer ? h("p", { class: "surface-agent-activity" }, payer) : null,
					progress ? h("p", { class: "surface-agent-progress" }, progress) : null,
					status === "needs_input" && session.question
						? h(
								"div",
								{ class: "surface-agent-question" },
								h("p", { class: "surface-agent-question-text" }, session.question.text),
								session.question.options.length > 0
									? h(
											"div",
											{ class: "surface-agent-options" },
											...session.question.options.map((option) =>
												h(
													"button",
													{
														type: "button",
														class: "btn btn-small surface-agent-option",
														disabled: !canReply || isBusy || closed !== undefined,
														"data-agents-act": "option",
														"data-session": session.id,
														"data-option": option,
													},
													option,
												),
											),
										)
									: null,
							)
						: excerpt
							? h("p", { class: "surface-agent-excerpt" }, excerpt)
							: null,
					canReply
						? h(
								"form",
								{ class: "surface-agent-reply", "data-session": session.id },
								replyInput,
								h(
									"button",
									{
										type: "submit",
										class: "surface-agent-reply-send",
										disabled: isBusy || closed !== undefined,
										"aria-label": t("Send reply"),
										title: t("Send reply"),
									},
									icon("send"),
								),
							)
						: null,
				);
			}),
		);

		if (focusedSessionId) {
			const restored = [...this.#list.querySelectorAll<HTMLInputElement>("input.surface-agent-reply-input")].find(
				(item) => item.dataset.session === focusedSessionId,
			);
			if (restored && !restored.disabled) {
				restored.focus({ preventScroll: true });
				if (selectionStart !== null && selectionEnd !== null) {
					restored.setSelectionRange(selectionStart, selectionEnd);
				}
			}
		}

		this.#syncExpanded();
	}

	#syncExpanded(): void {
		this.#pill.hidden = this.#expanded;
		this.#pill.setAttribute("aria-expanded", String(this.#expanded));
		this.#card.hidden = !this.#expanded;
		this.el.classList.toggle("is-expanded", this.#expanded);
	}

	#onCardClick(event: MouseEvent): void {
		const target = (event.target as Element).closest<HTMLElement>("[data-agents-act]");
		if (!target || !this.#card.contains(target)) return;
		const act = target.dataset.agentsAct;
		const sessionId = target.dataset.session;
		if (act === "retry-publish" && this.#surfaceId) {
			void this.#store.publish(this.#surfaceId);
			return;
		}
		if (act === "retry-history" && this.#surfaceId) {
			const direction = target.dataset.direction;
			if (direction === "back" || direction === "forward") {
				void this.#store.stepHistory(this.#surfaceId, direction);
			}
			return;
		}
		if (!sessionId) return;
		if (act === "stop") {
			void this.#store.stopSessionTurn(sessionId);
			return;
		}
		if (act === "dismiss") {
			this.#drafts.delete(sessionId);
			void this.#store.discardSession(sessionId);
			return;
		}
		if (act === "option") {
			const option = target.dataset.option?.trim();
			if (option) void this.#store.reply(sessionId, option);
		}
	}

	#onCardSubmit(event: SubmitEvent): void {
		const form = event.target;
		if (!(form instanceof HTMLFormElement)) return;
		const sessionId = form.dataset.session;
		if (!sessionId) return;
		const input = form.querySelector<HTMLInputElement>("input.surface-agent-reply-input");
		const text = input?.value.trim() ?? "";
		if (!text) return;
		this.#drafts.delete(sessionId);
		if (input) input.value = "";
		void this.#store.reply(sessionId, text).then((ok) => {
			if (!ok && !this.#drafts.has(sessionId)) {
				this.#drafts.set(sessionId, text);
				if (input?.isConnected && !input.value) input.value = text;
			}
		});
	}
}
