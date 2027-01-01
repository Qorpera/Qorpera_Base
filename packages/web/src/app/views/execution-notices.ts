import { withAbortScopes } from "../../cloud/abort-scope.ts";
import { formatUsdCents, formatUsdMicrodollars } from "../../cloud/gemini-key.ts";
import type { MemberNotification, WebMemberNotifications } from "../../cloud/member-notifications.ts";
import {
	PlanSwitchBusyError,
	planLogin,
	type WebMemberConnection,
	type WebNativeSubscription,
} from "../../cloud/native-subscription.ts";
import type { WebRoutine, WebRoutines } from "../../cloud/routines.ts";
import { claudeHoldText, deadClaudeKey } from "../../ui/claude-words.ts";
import { button, fmtDate, h } from "../../ui/dom.ts";
import { matchesKey } from "../../ui/keys.ts";
import { t } from "../../ui/preferences.ts";
import { goodWillName, kroner, monthName } from "./good-will-format.ts";

type Client = Pick<WebMemberNotifications, "listNotifications" | "acknowledgeNotification">;
export interface PlanOffer {
	native: Pick<WebNativeSubscription, "listConnections"> &
		Required<Pick<WebNativeSubscription, "setWorkWhileAway" | "recordRoutineOffer" | "chatGptPlanAvailable">>;
	routines: Pick<WebRoutines, "list" | "setEnabled">;
	memberId: string;
	canManage: () => boolean;
}
interface Offer {
	notices: readonly Waiting[];
	routines: readonly WebRoutine[];
	plan: WebMemberConnection;
}
const waitsForPlan = (routine: WebRoutine, memberId: string) =>
	routine.status === "paused" &&
	routine.pauseReason === "needs_model_account" &&
	routine.runsForUserId === memberId &&
	!routine.claude &&
	!routine.triggers.some((trigger) => trigger.kind === "listener");
type Waiting = MemberNotification & {
	subject: { schema: "routine-needs-model-account"; routineId: string; title: string };
};
const waiting = (item: MemberNotification): item is Waiting =>
	item.subject.schema === "routine-needs-model-account" && item.subject.refused !== true;
function offerable(
	connections: readonly WebMemberConnection[],
	offered: ReadonlySet<string>,
	answered: ReadonlySet<string>,
) {
	const newest = new Map<string, WebMemberConnection>();
	for (const item of connections) {
		const current = newest.get(item.connectionId);
		if (!current || current.connectionVersion < item.connectionVersion) newest.set(item.connectionId, item);
	}
	return [...newest.values()].find(
		(item) =>
			planLogin(item) &&
			item.connectionStatus === "active" &&
			item.authorizationState === "active" &&
			item.allowAutonomous !== true &&
			!answered.has(item.connectionId) &&
			(!item.routineOfferShownAt || offered.has(item.connectionId)),
	);
}

function sentence(
	item: MemberNotification,
	agentName?: (staffAgentId: string) => string | undefined,
	memberName?: (userId: string) => string | undefined,
	canWrite = true,
): string | undefined {
	const subject = item.subject;
	switch (subject.schema) {
		case "claude-routine-waits": {
			const { title } = subject;
			const key = subject.key === true;
			if (key && subject.claude === "sign_in")
				return t("{title} waits because your Claude API key no longer works. Add a new one in Settings.", {
					title,
				});
			if (key && subject.over && subject.claude === "ended")
				return t(
					"The last run of {title} did not finish, because your Claude API key no longer pays for it here.",
					{
						title,
					},
				);
			if (subject.claude === "sign_in") return t("{title} waits for you to sign in to Claude again.", { title });
			if (subject.over)
				return subject.claude === "off"
					? t("The last run of {title} did not finish, because Claude could not run work here.", { title })
					: t("The last run of {title} did not finish, because your Claude login no longer pays for it here.", {
							title,
						});
			if (subject.claude === "off")
				return subject.automation
					? `${t("{title} is paused because Claude can't run work here right now.", { title })} ${t("It goes on by itself when Claude works here again.")}`
					: `${t("{title} was paused because Claude could not run work here.", { title })}${canWrite ? ` ${t("Turn it on again once Claude works here.")}` : ""}`;
			const stopped = key
				? t("{title} is paused because your Claude API key no longer pays for it here.", { title })
				: t("{title} is paused because your Claude login no longer pays for it here.", { title });
			if (!canWrite) return stopped;
			if (key)
				return `${stopped} ${
					subject.automation
						? t("It goes on by itself once a key is in use in Settings.")
						: t("Add a key in Settings and press Use this, then turn it on again.")
				}`;
			return `${stopped} ${
				subject.automation
					? t("It goes on by itself once you are signed in to Claude in Settings.")
					: t("Once you are signed in to Claude in Settings, turn it on again.")
			}`;
		}
		case "claude-login-ends": {
			const date = fmtDate(subject.until);
			return subject.account
				? t(
						"Your Claude login {account} works until {date}. Sign in again in Settings before then, and your chats and routines go on.",
						{ account: subject.account, date },
					)
				: t(
						"One of your Claude logins works until {date}. Sign in again in Settings before then, and your chats and routines go on.",
						{ date },
					);
		}
		case "claude-key-held":
			return subject.reason === "refused" ? deadClaudeKey() : claudeHoldText(subject.reason, subject.until);
		case "qorpera.member-notification.routine-payer-changed/v1": {
			const agent = agentName?.(subject.staffAgentId) ?? t("An agent");
			const member = (subject.changedByUserId && memberName?.(subject.changedByUserId)) || t("A member");
			if (subject.payer === "company")
				return t("{agent}'s routine no longer runs on your login. {member} moved it to the company's account.", {
					agent,
					member,
				});
			return subject.payerUserId === subject.changedByUserId
				? t("{agent}'s routine no longer runs on your login. {member} moved it to their login.", { agent, member })
				: t("{agent}'s routine no longer runs on your login. {member} moved it to {payer}'s login.", {
						agent,
						member,
						payer: (subject.payerUserId && memberName?.(subject.payerUserId)) || t("another member"),
					});
		}
		case "qorpera.member-notification.interface-supervision-ended/v1": {
			const member = memberName?.(subject.supervisorUserId) || t("A member");
			const name = subject.key
				?.map((value) => (Array.isArray(value) ? value.join(", ") : value === null ? "" : String(value)))
				.filter((value) => value !== "")
				.join(", ");
			const area = name ? t("the area {name}", { name }) : t("an area");
			if (subject.reason === "withdrawn")
				return t("{member} stopped supervising the agents in {area}.", { member, area });
			if (subject.reason === "released")
				return t("{member} no longer supervises the agents in {area}.", { member, area });
			if (subject.reason === "gone")
				return t("{member} no longer supervises the agents in {area}: the area is gone.", { member, area });
			return t("{member} left the company, so the agents in {area} have no supervisor.", { member, area });
		}
		case "qorpera.member-notification.run-no-progress/v1":
			return undefined;
		case "qorpera.member-notification.provider-usage-limit/v1": {
			if (subject.accountEmail === undefined || !subject.runStopped) return undefined;
			const account = subject.accountEmail;
			return account
				? t(
						"Your login {account} reached its usage limit, and the work it paid for stopped. It does not go on by itself.",
						{
							account,
						},
					)
				: t("Your login reached its usage limit, and the work it paid for stopped. It does not go on by itself.");
		}
		case "qorpera.member-notification.good-will-card-failed/v1":
			return subject.mine
				? t(
						"Your card could not pay {month}'s {name} of {amount}. Stripe tries again, or open the invoice to pay it another way.",
						{
							month: monthName(subject.month),
							name: goodWillName().toLocaleLowerCase(),
							amount: kroner(subject.dueOre),
						},
					)
				: t(
						"The company's card could not pay {month}'s {name} of {amount}. Stripe tries again, or open the invoice to pay it another way.",
						{
							month: monthName(subject.month),
							name: goodWillName().toLocaleLowerCase(),
							amount: kroner(subject.dueOre),
						},
					);
		case "qorpera.member-notification.gemini-cap-reached/v1":
			return t(
				"Your monthly Gemini API spend cap of {cap} was reached ({spent} used in {month}). Raise the cap in Settings or switch models to continue.",
				{
					cap: formatUsdCents(subject.monthlyCapCents),
					spent: formatUsdMicrodollars(subject.spendMicrodollars),
					month: monthName(subject.month),
				},
			);
		case "qorpera.member-notification.machine-capacity/v1":
			return undefined;
		case "routine-needs-model-account":
			return subject.refused ? refusedRoutine(subject.title, subject.refusal) : undefined;
	}
}

function refusedRoutine(title: string, refusal: string | undefined): string {
	const why = (): string => {
		switch (refusal) {
			case undefined:
			case "chatgpt":
				return t(
					"{title} is paused because ChatGPT refused its last runs. Your ChatGPT subscription may have ended. Check the login in Settings → AI subscriptions, then turn it on again.",
					{ title },
				);
			case "model_not_allowed":
				return t(
					"{title} is paused because your Claude organisation does not allow its model. Ask the organisation's admin to allow it, then turn the routine on again.",
					{ title },
				);
			case "key_no_access":
				return t(
					"{title} is paused because your Claude API key can't use its model. Check at Anthropic what the key may use, then turn the routine on again.",
					{ title },
				);
			case "organisation_settings":
				return t(
					"{title} is paused because your Claude organisation's settings do not allow Claude to work here. Ask the organisation's admin, then turn the routine on again.",
					{ title },
				);
			default:
				return t(
					"{title} is paused because the account that pays refused its last runs. Check it in Settings → AI subscriptions, then turn the routine on again.",
					{ title },
				);
		}
	};
	return `${why()} ${t("If you have another login, you can choose it in the agent's Routines instead.")}`;
}

function told(items: readonly MemberNotification[]): MemberNotification[] {
	return items.filter((item) => !item.acknowledgedAt && sentence(item) !== undefined);
}

export class ExecutionNotices {
	readonly el = h("section", { class: "execution-notices", "aria-label": t("Company updates"), hidden: true });
	readonly #client: Client;
	readonly #lifetime = new AbortController();
	readonly #restoreFocus: (() => void) | undefined;
	readonly #plan: PlanOffer | undefined;
	readonly #agentName: ((staffAgentId: string) => string | undefined) | undefined;
	readonly #memberName: ((userId: string) => string | undefined) | undefined;
	readonly #onCountChange: ((count: number) => void) | undefined;
	readonly #openSubscriptions: (() => void) | undefined;
	readonly #canWrite: () => boolean;
	readonly #toldElsewhere: (item: MemberNotification) => boolean;
	#lastCount = 0;
	#items: readonly MemberNotification[] = [];
	#offer: Offer | undefined;
	readonly #offered = new Set<string>();
	readonly #answered = new Set<string>();
	readonly #turnedOn = new Set<string>();
	#offerChecked = "";
	#offerBusy: "on" | "not-now" | undefined;
	#offerError: string | undefined;
	#offerDone: string | undefined;
	readonly #hidden = new Set<string>();
	#request: AbortController | undefined;
	#timer: ReturnType<typeof setInterval> | undefined;
	#acking = false;
	#drawn = "";

	constructor(
		client: Client,
		signal: AbortSignal,
		restoreFocus?: () => void,
		plan?: PlanOffer,
		agentName?: (staffAgentId: string) => string | undefined,
		memberName?: (userId: string) => string | undefined,
		onCountChange?: (count: number) => void,
		openSubscriptions?: () => void,
		canWrite: () => boolean = () => true,
		toldElsewhere: (item: MemberNotification) => boolean = () => false,
	) {
		this.#client = client;
		this.#restoreFocus = restoreFocus;
		this.#plan = plan;
		this.#agentName = agentName;
		this.#memberName = memberName;
		this.#onCountChange = onCountChange;
		this.#openSubscriptions = openSubscriptions;
		this.#canWrite = canWrite;
		this.#toldElsewhere = toldElsewhere;
		if (signal.aborted) {
			this.dispose();
			return;
		}
		signal.addEventListener("abort", () => this.dispose(), { once: true, signal: this.#lifetime.signal });
		let lastFront: { type: string; at: number } | undefined;
		const onFront = (event: Event) => {
			if (document.visibilityState === "hidden") return;
			const now = Date.now();
			if (lastFront && lastFront.type !== event.type && now - lastFront.at < 250) return;
			lastFront = { type: event.type, at: now };
			void this.refresh();
		};
		window.addEventListener("focus", onFront, { signal: this.#lifetime.signal });
		window.addEventListener("online", () => void this.refresh(), { signal: this.#lifetime.signal });
		document.addEventListener("visibilitychange", onFront, { signal: this.#lifetime.signal });
		this.#timer = setInterval(() => void this.refresh(), 30_000);
		void this.refresh();
	}

	get count(): number {
		const visibleItems = this.#items.filter((entry) => !this.#hidden.has(entry.notificationId)).length;
		return visibleItems + (this.#offer ? 1 : 0);
	}

	reveal(): void {
		if (!this.#lifetime.signal.aborted && this.#offer) this.#drawOffer(this.#offer);
	}

	#notifyCount(): void {
		const next = this.count;
		if (next === this.#lastCount) return;
		this.#lastCount = next;
		this.#onCountChange?.(next);
	}

	async refresh(): Promise<void> {
		if (
			this.#lifetime.signal.aborted ||
			this.#request ||
			this.#acking ||
			this.#offerBusy ||
			document.visibilityState === "hidden"
		)
			return;
		const request = new AbortController();
		this.#request = request;
		await withAbortScopes([request.signal, this.#lifetime.signal], async (signal) => {
			try {
				const items = await this.#client!.listNotifications(signal);
				if (signal.aborted) return;
				this.#items = told(items).filter((item) => !this.#toldElsewhere(item));
				if (!this.#offerDone)
					this.#offer = await this.#readOffer(items, signal).catch((error: unknown) => {
						if (signal.aborted) throw error;
						this.#offerChecked = "";
						return undefined;
					});
			} catch {
				if (signal.aborted) return;
				this.#items = [];
				this.#offer = undefined;
				this.#offerChecked = "";
			} finally {
				if (this.#request === request) this.#request = undefined;
				if (!signal.aborted) this.#draw();
			}
		});
	}

	async #readOffer(items: readonly MemberNotification[], signal: AbortSignal): Promise<Offer | undefined> {
		const plan = this.#plan;
		const notices = items.filter(
			(item): item is Waiting => !item.acknowledgedAt && waiting(item) && !this.#hidden.has(item.notificationId),
		);
		if (!plan || !notices.length) return undefined;
		const key = notices
			.map((item) => item.notificationId)
			.sort()
			.join();
		if (this.#offer && key === this.#offerChecked) return this.#offer;
		if (key === this.#offerChecked) return undefined;
		this.#offerChecked = key;
		const [available, listedConnections, listedRoutines] = await Promise.all([
			plan.native.chatGptPlanAvailable(signal),
			plan.native.listConnections(signal),
			plan.routines.list(),
		]);
		if (!available) return undefined;
		const connection = offerable(listedConnections.connections, this.#offered, this.#answered);
		if (!connection) return undefined;
		const routines = listedRoutines.filter((routine) => waitsForPlan(routine, plan.memberId));
		return routines.length ? { notices, routines, plan: connection } : undefined;
	}

	async #turnOn(): Promise<void> {
		const offer = this.#offer;
		const plan = this.#plan;
		if (this.#lifetime.signal.aborted || this.#acking || this.#offerBusy || !offer || !plan) return;
		const signal = this.#lifetime.signal;
		const id = offer.plan.connectionId;
		this.#request?.abort();
		this.#request = undefined;
		this.#offerBusy = "on";
		this.#offerError = undefined;
		this.#draw();
		let still: WebRoutine[] | undefined;
		let started = 0;
		try {
			if (!this.#turnedOn.has(id)) {
				await plan.native.setWorkWhileAway(id, true, signal);
				this.#turnedOn.add(id);
			}
			this.#answered.add(id);
			still = (await plan.routines.list()).filter((entry) => waitsForPlan(entry, plan.memberId));
			if (still.length && plan.canManage()) {
				const account = (await plan.native.listConnections(signal)).connections
					.filter((item) => item.connectionId === id && item.allowAutonomous === true)
					.sort((a, b) => b.connectionVersion - a.connectionVersion)[0];
				if (!account) throw new Error("The plan did not turn on");
				for (const routine of still) {
					await plan.routines.setEnabled(routine, account, true, crypto.randomUUID());
					started += 1;
				}
			} else if (still.length)
				this.#offerDone =
					still.length === 1
						? t("Your ChatGPT plan now works while you're away. Ask the agent to set {title} up again.", {
								title: still[0]!.title,
							})
						: new Set(still.map((routine) => routine.staffAgentId)).size > 1
							? t(
									"Your ChatGPT plan now works while you're away. Ask the agents to set those routines up again.",
								)
							: t(
									"Your ChatGPT plan now works while you're away. Ask the agent to set those routines up again.",
								);
			await Promise.all(
				offer.notices.map(async (item) => {
					await this.#client.acknowledgeNotification(item.notificationId, signal).catch(() => undefined);
					this.#hidden.add(item.notificationId);
				}),
			);
			if (!this.#offerDone) this.#offer = undefined;
		} catch (error) {
			if (!signal.aborted)
				this.#offerError = !this.#turnedOn.has(id)
					? error instanceof PlanSwitchBusyError
						? t("Busy right now. Try again in a moment.")
						: t("“Work while you're away” could not be turned on. Try again.")
					: !still
						? t("“Work while you're away” is on, but your routines could not be checked. Try again.")
						: still.length - started > 1
							? t("“Work while you're away” is on, but the routines could not be started. Try again.")
							: t("“Work while you're away” is on, but the routine could not be started. Try again.");
		} finally {
			this.#offerBusy = undefined;
			if (!signal.aborted) this.#draw();
		}
	}

	async #notNow(): Promise<void> {
		const offer = this.#offer;
		if (this.#lifetime.signal.aborted || this.#acking || this.#offerBusy || !offer) return;
		this.#request?.abort();
		this.#request = undefined;
		this.#offerBusy = "not-now";
		this.#answered.add(offer.plan.connectionId);
		this.#draw();
		await Promise.all(
			offer.notices.map(async (item) => {
				await this.#client
					.acknowledgeNotification(item.notificationId, this.#lifetime.signal)
					.catch(() => undefined);
				this.#hidden.add(item.notificationId);
			}),
		);
		this.#offerBusy = undefined;
		if (!this.#lifetime.signal.aborted) {
			this.#offer = undefined;
			this.#draw();
		}
	}

	#closeDone(): void {
		this.#offerDone = undefined;
		this.#offer = undefined;
		this.#draw();
	}

	async #acknowledge(): Promise<void> {
		if (this.#lifetime.signal.aborted || this.#acking) return;
		const item = this.#items.find((entry) => !this.#hidden.has(entry.notificationId));
		if (!item) return;
		this.#request?.abort();
		this.#request = undefined;
		this.#acking = true;
		this.#draw();
		try {
			const receipt = await this.#client.acknowledgeNotification(item.notificationId, this.#lifetime.signal);
			if (this.#lifetime.signal.aborted) return;
			if (
				receipt.notificationId !== item.notificationId ||
				receipt.profileId !== item.profileId ||
				!receipt.acknowledgedAt
			)
				throw new Error("Notification receipt mismatch");
		} catch {
			// WHY: failed acknowledgments are never replayed; the line stays closed for this session either way.
		} finally {
			if (!this.#lifetime.signal.aborted) {
				this.#hidden.add(item.notificationId);
				this.#acking = false;
				this.#draw();
			}
		}
	}

	#draw(): void {
		if (this.#offer) {
			this.#drawOffer(this.#offer);
			return;
		}
		const item = this.#items.find((entry) => !this.#hidden.has(entry.notificationId));
		const text = item && sentence(item, this.#agentName, this.#memberName, this.#canWrite());
		const key = JSON.stringify([item?.notificationId, text, this.#acking]);
		if (key === this.#drawn) {
			this.#notifyCount();
			return;
		}
		const focused = this.el.contains(document.activeElement);
		const focusedAction = focused ? (document.activeElement as HTMLElement).dataset.action : undefined;
		if (text) {
			const dismiss = button(t("Dismiss"), (event) => event.detail < 2 && void this.#acknowledge(), {
				small: true,
			});
			dismiss.dataset.action = "dismiss-notification";
			if (this.#acking) dismiss.setAttribute("aria-disabled", "true");
			const signIn =
				this.#openSubscriptions &&
				this.#canWrite() &&
				(item?.subject.schema === "claude-key-held" ||
					item?.subject.schema === "claude-login-ends" ||
					(item?.subject.schema === "claude-routine-waits" && item.subject.claude !== "off" && !item.subject.over))
					? button(t("Settings"), () => this.#openSubscriptions?.(), { small: true })
					: null;
			if (signIn) signIn.dataset.action = "open-subscriptions";
			this.el.replaceChildren(
				h(
					"div",
					{
						class: "company-notice",
						role: "status",
						onkeydown: (event: KeyboardEvent) => {
							if (!matchesKey(event, "dismiss")) return;
							event.preventDefault();
							event.stopPropagation();
							void this.#acknowledge();
						},
					},
					h("p", null, text),
					item?.subject.schema === "qorpera.member-notification.good-will-card-failed/v1" &&
						item.subject.invoiceUrl
						? h(
								"a",
								{
									class: "btn btn-small",
									href: item.subject.invoiceUrl,
									target: "_blank",
									rel: "noopener noreferrer",
								},
								t("Open the invoice"),
							)
						: null,
					signIn,
					dismiss,
				),
			);
		} else this.el.replaceChildren();
		this.el.hidden = !text;
		if (focused) {
			const buttons = [...this.el.querySelectorAll<HTMLElement>("button[data-action]")];
			const target =
				(focusedAction ? buttons.find((item) => item.dataset.action === focusedAction) : undefined) ?? buttons[0];
			if (target) target.focus({ preventScroll: true });
			else this.#restoreFocus?.();
		}
		this.#drawn = key;
		this.#notifyCount();
	}

	#drawOffer(offer: Offer): void {
		const first = offer.routines[0]!;
		const key = JSON.stringify([
			"plan",
			offer.plan.connectionId,
			offer.routines.map((routine) => routine.routineId),
			this.#offerBusy,
			this.#offerError,
			this.#offerDone,
		]);
		if (
			!this.#offered.has(offer.plan.connectionId) &&
			this.el.isConnected &&
			document.visibilityState === "visible"
		) {
			this.#offered.add(offer.plan.connectionId);
			void this.#plan?.native
				.recordRoutineOffer(offer.plan.connectionId, this.#lifetime.signal)
				.catch(() => undefined);
		}
		if (key === this.#drawn) {
			this.#notifyCount();
			return;
		}
		const focused = this.el.contains(document.activeElement);
		const card = (text: (Node | string | null)[], ...actions: HTMLElement[]) =>
			h(
				"div",
				{
					class: "company-notice",
					role: "status",
					onkeydown: (event: KeyboardEvent) => {
						if (!matchesKey(event, "dismiss")) return;
						event.preventDefault();
						event.stopPropagation();
						if (this.#offerDone) this.#closeDone();
						else void this.#notNow();
					},
				},
				h("p", null, ...text),
				...actions,
			);
		if (this.#offerDone) {
			const close = button(t("Dismiss"), (event) => event.detail < 2 && this.#closeDone(), { small: true });
			close.dataset.action = "dismiss-plan";
			this.el.replaceChildren(card([this.#offerDone], close));
		} else {
			const turnOn = button(
				this.#offerBusy === "on" ? t("Turning on…") : t("Turn on"),
				(event) => event.detail < 2 && void this.#turnOn(),
				{ small: true, primary: true },
			);
			turnOn.dataset.action = "turn-on-plan";
			const notNow = button(t("Not now"), (event) => event.detail < 2 && void this.#notNow(), { small: true });
			notNow.dataset.action = "not-now-plan";
			if (this.#offerBusy) for (const item of [turnOn, notNow]) item.setAttribute("aria-disabled", "true");
			this.el.replaceChildren(
				card(
					[
						offer.routines.length > 1
							? t("{count} routines can run while you're away.", { count: offer.routines.length })
							: t("{title} can run while you're away.", { title: first.title }),
						" ",
						offer.routines.length > 1
							? t("Turn on “Work while you're away” so your ChatGPT plan can run them.")
							: t("Turn on “Work while you're away” so your ChatGPT plan can run it."),
						this.#offerError ? " " : null,
						this.#offerError ? h("span", { role: "alert" }, this.#offerError) : null,
					],
					turnOn,
					notNow,
				),
			);
		}
		this.el.hidden = false;
		if (focused) this.el.querySelector<HTMLElement>("button[data-action]")?.focus({ preventScroll: true });
		this.#drawn = key;
		this.#notifyCount();
	}

	dispose(): void {
		this.#lifetime.abort();
		this.#request?.abort();
		clearInterval(this.#timer);
		this.#items = [];
		this.#offer = undefined;
		this.#notifyCount();
		this.el.replaceChildren();
		this.el.hidden = true;
		this.el.remove();
	}
}
