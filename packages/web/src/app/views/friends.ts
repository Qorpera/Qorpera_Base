import type { CloudApi } from "../../cloud/api.ts";
import { CloudRpcError, describeError } from "../../cloud/client.ts";
import type { HostedAccountMatch, HostedFriend, HostedIncomingProfileInvitation } from "../../cloud/types.ts";
import { companyDisplayName, companyNameText, isUnnamed } from "../../ui/company-name.ts";
import { button, companyLogo, fmtDate, h, notice, personAvatar, replace } from "../../ui/dom.ts";
import { presentationLocale, presentationTimeZone, t, uiText } from "../../ui/preferences.ts";
import { listSkeleton } from "../../ui/skeleton.ts";
import { Store } from "../state.ts";
import type { HubController } from "./hub.ts";
import { lastOnline, personFace } from "./person-face.ts";
import { roleLabel } from "./team.ts";

export { lastOnline, personFace };

export interface FriendsState {
	loading: boolean;
	loaded?: boolean;
	friends: HostedFriend[];
	error?: string;
	message?: string;
	busy?: string;
	sending?: boolean;
	query?: string;
	lookup?: AddressLookup;
	lookupMissing?: boolean;
}

export interface AddressLookup {
	address: string;
	account?: HostedAccountMatch | null;
	failed?: string;
}

const LOOKUP_DELAY_MS = 250;
const NO_ACCOUNT_KEPT_MS = 60_000;

export class FriendsController {
	readonly store = new Store<FriendsState>({ loading: true, friends: [] });
	readonly #api: CloudApi;
	#disposed = false;
	readonly #found = new Map<string, { account: HostedAccountMatch | null; at: number }>();
	readonly #asking = new Map<string, Promise<HostedAccountMatch | null>>();
	#lookupTimer: ReturnType<typeof setTimeout> | undefined;
	#reads = 0;
	#lookupTurn = 0;

	constructor(api: CloudApi) {
		this.#api = api;
	}

	dispose(): void {
		this.#disposed = true;
		clearTimeout(this.#lookupTimer);
		this.store.dispose();
	}

	type(query: string): void {
		void this.#take(query, false);
	}

	lookUpNow(): Promise<void> {
		return this.#take(this.store.get().query ?? "", true);
	}

	#take(query: string, now: boolean): Promise<void> {
		if (this.#disposed) return Promise.resolve();
		clearTimeout(this.#lookupTimer);
		const turn = ++this.#lookupTurn;
		const state = this.store.get();
		const address = query.trim().toLowerCase();
		if (!EMAIL.test(address) || state.lookupMissing || isFriend(state, address)) {
			this.store.set({ query, lookup: undefined });
			return Promise.resolve();
		}
		const answer = this.#found.get(address);
		if (answer && (answer.account || Date.now() - answer.at < NO_ACCOUNT_KEPT_MS)) {
			this.store.set({ query, lookup: { address, account: answer.account } });
			return Promise.resolve();
		}
		this.store.set({ query, lookup: { address } });
		if (now || this.#asking.has(address)) return this.#lookUp(address, turn);
		this.#lookupTimer = setTimeout(() => void this.#lookUp(address, turn), LOOKUP_DELAY_MS);
		return Promise.resolve();
	}

	async #lookUp(address: string, turn: number): Promise<void> {
		let asking = this.#asking.get(address);
		if (!asking) {
			asking = this.#api.findAccountByEmail(address);
			this.#asking.set(address, asking);
			void asking
				.then(
					(account) => void this.#found.set(address, { account, at: Date.now() }),
					() => {},
				)
				.finally(() => this.#asking.delete(address));
		}
		try {
			const account = await asking;
			if (!this.#disposed && turn === this.#lookupTurn) this.store.set({ lookup: { address, account } });
		} catch (error) {
			if (this.#disposed || turn !== this.#lookupTurn) return;
			if (error instanceof CloudRpcError && error.missing)
				this.store.set({ lookupMissing: true, lookup: undefined });
			else this.store.set({ lookup: { address, failed: describeError(error) } });
		}
	}

	async refresh(): Promise<void> {
		if (this.#disposed) return;
		const read = ++this.#reads;
		this.store.set({ loading: true, error: undefined });
		try {
			const friends = await this.#api.listFriends();
			if (this.#disposed || read !== this.#reads) return;
			this.store.set({ friends, loading: false, loaded: true });
		} catch (error) {
			if (this.#disposed || read !== this.#reads) return;
			this.store.set({ loading: false, error: describeError(error) });
			return;
		}
		const { query = "", lookup } = this.store.get();
		const address = query.trim().toLowerCase();
		if (lookup?.address !== address || lookup.failed || isFriend(this.store.get(), address)) this.type(query);
	}

	async request(email: string): Promise<void> {
		if (this.#disposed || this.store.get().sending) return;
		const address = email.trim().toLowerCase();
		if (!address) return;
		this.store.set({ sending: true, error: undefined, message: undefined });
		try {
			await this.#api.sendFriendRequest(address);
			await this.refresh();
			this.store.set({ message: t("Request sent to {email}.", { email: address }) });
		} catch (error) {
			this.store.set({ error: describeError(error) });
		} finally {
			this.store.set({ sending: false });
		}
	}

	async respond(friend: HostedFriend, accept: boolean): Promise<void> {
		if (this.#disposed) return;
		this.store.set({ busy: friend.userId, error: undefined, message: undefined });
		try {
			await this.#api.respondFriendRequest(friend.userId, accept);
			await this.refresh();
		} catch (error) {
			this.store.set({ error: describeError(error) });
		} finally {
			this.store.set({ busy: undefined });
		}
	}

	async remove(friend: HostedFriend): Promise<void> {
		if (this.#disposed) return;
		this.store.set({ busy: friend.userId, error: undefined, message: undefined });
		try {
			await this.#api.removeFriend(friend.userId);
			await this.refresh();
		} catch (error) {
			this.store.set({ error: describeError(error) });
		} finally {
			this.store.set({ busy: undefined });
		}
	}
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isFriend(state: FriendsState, address: string): boolean {
	return state.friends.some((friend) => friend.email.toLowerCase() === address);
}

type RowMeta = string | { text: string; title: string; online: boolean };

function personRow(
	friend: Pick<HostedFriend, "userId" | "email" | "displayName">,
	meta: RowMeta,
	...actions: HTMLElement[]
): HTMLElement {
	const presence = typeof meta === "string" ? undefined : meta;
	return h(
		"div",
		{ class: "person-row" },
		presence
			? personFace(friend.displayName, friend.userId, presence.online)
			: personAvatar(friend.displayName, friend.userId),
		h(
			"div",
			{ class: "person-copy" },
			h("strong", null, friend.displayName),
			h("span", { class: "muted small" }, friend.email),
		),
		h(
			"span",
			{
				class: presence?.online ? "small person-meta person-meta-online" : "muted small person-meta",
				...(presence?.title ? { title: presence.title } : {}),
			},
			typeof meta === "string" ? meta : meta.text,
		),
		h("div", { class: "person-actions" }, ...actions),
	);
}

function friendMeta(friend: HostedFriend, now: number): RowMeta {
	const since = t("since {date}", { date: fmtDate(friend.since) });
	const seen = lastOnline(friend.lastSeenAt, now);
	return seen ? { text: seen.text, title: t("Friends {since}", { since }), online: seen.online } : since;
}

function invitationRow(
	hub: HubController,
	invitation: HostedIncomingProfileInvitation,
	busy: boolean,
	friends: readonly HostedFriend[],
): HTMLElement {
	const inviter = friends.find((friend) => friend.userId === invitation.invitedByUserId);
	const name = inviter ? inviter.displayName || inviter.email : undefined;
	const spectator = invitation.role === "viewer";
	return h(
		"div",
		{ class: "person-row person-invitation" },
		inviter
			? personAvatar(name ?? "", invitation.invitedByUserId)
			: companyLogo(invitation.profileId, "person-company", isUnnamed(invitation.profileName)),
		h(
			"div",
			{ class: "person-copy" },
			h("strong", null, companyNameText(invitation.profileName)),
			h(
				"span",
				{ class: "muted small" },
				spectator
					? name
						? t("{name} invited you as a spectator · no subscription needed", { name })
						: t("Invited as a spectator · no subscription needed")
					: t("Invited as {role} · expires {date}", {
							role: roleLabel(invitation.role),
							date: fmtDate(invitation.expiresAt),
						}),
			),
		),
		h(
			"div",
			{ class: "person-actions" },
			button(t("Decline"), () => void hub.respondInvitation(invitation, false), { disabled: busy }),
			button(t("Join"), () => void hub.respondInvitation(invitation, true), { primary: true, disabled: busy }),
		),
	);
}

function group(title: string, rows: HTMLElement[]): HTMLElement | null {
	return rows.length
		? h("div", { class: "panel-group" }, h("div", { class: "panel-group-title" }, title), ...rows)
		: null;
}

function typed(state: FriendsState): { query: string; lookup?: AddressLookup; invitable: boolean } {
	const query = (state.query ?? "").trim().toLowerCase();
	if (!EMAIL.test(query) || isFriend(state, query)) return { query, invitable: false };
	if (state.lookupMissing) return { query, invitable: true };
	const lookup = state.lookup?.address === query ? state.lookup : { address: query };
	return { query, lookup, invitable: Boolean(lookup.account && !lookup.account.self) };
}

interface FriendsShownSnapshot {
	readonly locale: string;
	readonly timeZone: string | undefined;
	readonly minute: number;
	readonly loading: boolean;
	readonly empty: string | null;
	readonly foundId: string | undefined;
	readonly foundName: string | undefined;
	readonly foundEmail: string | undefined;
	readonly checkingQuery: string | false;
	readonly outcome: string | null;
	readonly lookupFailed: string | undefined;
	readonly busyInvitation: string | undefined;
	readonly busyFriend: string | undefined;
	readonly allFriends: readonly HostedFriend[];
	readonly invitations: readonly HostedIncomingProfileInvitation[];
	readonly incoming: readonly HostedFriend[];
	readonly outgoing: readonly HostedFriend[];
	readonly accepted: readonly HostedFriend[];
}

function sameFriends(left: readonly HostedFriend[], right: readonly HostedFriend[]): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index += 1) {
		const a = left[index]!;
		const b = right[index]!;
		if (
			a !== b &&
			(a.userId !== b.userId ||
				a.displayName !== b.displayName ||
				a.email !== b.email ||
				a.status !== b.status ||
				a.direction !== b.direction ||
				a.since !== b.since ||
				a.lastSeenAt !== b.lastSeenAt)
		)
			return false;
	}
	return true;
}

function sameInvitations(
	left: readonly HostedIncomingProfileInvitation[],
	right: readonly HostedIncomingProfileInvitation[],
): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index += 1) {
		const a = left[index]!;
		const b = right[index]!;
		if (
			a !== b &&
			(a.id !== b.id ||
				a.profileId !== b.profileId ||
				a.profileName !== b.profileName ||
				a.role !== b.role ||
				a.expiresAt !== b.expiresAt ||
				a.invitedByUserId !== b.invitedByUserId)
		)
			return false;
	}
	return true;
}

function sameFriendsSnapshot(left: FriendsShownSnapshot | undefined, right: FriendsShownSnapshot): boolean {
	return (
		left !== undefined &&
		left.locale === right.locale &&
		left.timeZone === right.timeZone &&
		left.minute === right.minute &&
		left.loading === right.loading &&
		left.empty === right.empty &&
		left.foundId === right.foundId &&
		left.foundName === right.foundName &&
		left.foundEmail === right.foundEmail &&
		left.checkingQuery === right.checkingQuery &&
		left.outcome === right.outcome &&
		left.lookupFailed === right.lookupFailed &&
		left.busyInvitation === right.busyInvitation &&
		left.busyFriend === right.busyFriend &&
		sameFriends(left.allFriends, right.allFriends) &&
		sameInvitations(left.invitations, right.invitations) &&
		sameFriends(left.incoming, right.incoming) &&
		sameFriends(left.outgoing, right.outgoing) &&
		sameFriends(left.accepted, right.accepted)
	);
}

interface FriendsParts {
	readonly page: HTMLElement;
	readonly title: HTMLElement;
	readonly notices: HTMLElement;
	readonly submit: HTMLButtonElement;
	readonly results: HTMLElement;
	locale: string;
	saidCompanyError: string | undefined;
	saidError: string | undefined;
	saidMessage: string | undefined;
	saidDrawn: boolean;
	shown: FriendsShownSnapshot | undefined;
}
const tabParts = new WeakMap<FriendsController, FriendsParts>();

function partsFor(friends: FriendsController): FriendsParts {
	let parts = tabParts.get(friends);
	if (!parts) {
		const input = h("input", {
			type: "text",
			placeholder: t("Search friends, or type an email to add someone"),
			autocomplete: "off",
			spellcheck: "false",
			"aria-label": t("Search friends, or type an email to add someone"),
		});
		input.addEventListener("input", () => friends.type(input.value));
		const sendTyped = () => {
			const { query, invitable } = typed(friends.store.get());
			if (!invitable || friends.store.get().sending) return;
			void friends.request(query).then(() => {
				if (friends.store.get().error) return;
				input.value = "";
				friends.type("");
			});
		};
		const send = (event: Event) => {
			event.preventDefault();
			sendTyped();
		};
		const submit = h("button", { type: "submit", class: "btn btn-primary" }, t("Send request"));
		input.addEventListener("keydown", (event) => {
			// WHY: Safari reports the Enter that ends an IME composition as keyCode 229, not isComposing.
			if (event.key !== "Enter" || event.isComposing || event.keyCode === 229 || !submit.disabled) return;
			const { query, lookup } = typed(friends.store.get());
			if (!lookup || lookup.account !== undefined) return;
			event.preventDefault();
			void friends.lookUpNow().then(() => {
				if (typed(friends.store.get()).query === query) sendTyped();
			});
		});
		const title = h("h1");
		const notices = h("div");
		const results = h("div");
		parts = {
			page: h(
				"section",
				{ class: "page friends" },
				title,
				h(
					"p",
					{ class: "settings-lead" },
					t("Invite friends into your companies. Invitations to join other companies show up here too."),
				),
				notices,
				h("div", { class: "panel" }, h("form", { class: "panel-search", onsubmit: send }, input, submit), results),
			),
			title,
			notices,
			submit,
			results,
			locale: "",
			saidCompanyError: undefined,
			saidError: undefined,
			saidMessage: undefined,
			saidDrawn: false,
			shown: undefined,
		};
		tabParts.set(friends, parts);
	}
	return parts;
}

export function renderFriends(friends: FriendsController, hub: HubController, container: HTMLElement): void {
	const parts = partsFor(friends);
	if (!parts.page.isConnected) parts.shown = undefined;
	if (parts.page.parentElement !== container) replace(container, parts.page);
	const state = friends.store.get();
	const companies = hub.store.get();
	const busy = (friend: HostedFriend) => state.busy === friend.userId;
	const { query, lookup, invitable } = typed(state);
	const matches = (...texts: string[]) => !query || texts.some((text) => text.toLowerCase().includes(query));
	const matching = state.friends.filter((friend) => matches(friend.displayName, friend.email));
	const incoming = matching.filter((friend) => friend.status === "pending" && friend.direction === "incoming");
	const outgoing = matching.filter((friend) => friend.status === "pending" && friend.direction === "outgoing");
	const accepted = matching.filter((friend) => friend.status === "accepted");
	const invitations = companies.invitations.filter((invitation) =>
		matches(companyDisplayName(invitation.profileName)),
	);
	parts.submit.disabled = !invitable || state.sending === true;
	const label = state.sending ? t("Sending…") : t("Send request");
	if (parts.submit.textContent !== label) parts.submit.textContent = label;
	const locale = presentationLocale();
	if (locale !== parts.locale) {
		parts.locale = locale;
		replace(parts.title, uiText("Friends"));
	}
	const companyError = companies.invitations.length ? companies.error : undefined;
	if (
		!parts.saidDrawn ||
		companyError !== parts.saidCompanyError ||
		state.error !== parts.saidError ||
		state.message !== parts.saidMessage
	) {
		parts.saidDrawn = true;
		parts.saidCompanyError = companyError;
		parts.saidError = state.error;
		parts.saidMessage = state.message;
		replace(
			parts.notices,
			companyError ? notice("danger", companyError) : null,
			state.error ? notice("danger", state.error) : null,
			state.message ? notice("ok", state.message) : null,
		);
	}
	const found = lookup?.account && !lookup.account.self ? lookup.account : undefined;
	const checking = Boolean(lookup && lookup.account === undefined && !lookup.failed);
	const outcome =
		lookup?.account === null
			? t("No Qorpera account uses {email}.", { email: query })
			: lookup?.account?.self
				? t("That is your own address.")
				: null;
	const listed = incoming.length + outgoing.length + accepted.length > 0;
	const loading = !listed && state.loading && !state.loaded;
	const empty =
		listed || loading || lookup
			? null
			: query
				? invitable
					? t("Nobody here by that address. Send {email} a friend request.", { email: query })
					: t("Nobody here by that name.")
				: t("No friends yet. Add someone by their Qorpera email address.");
	const now = Date.now();
	const shown: FriendsShownSnapshot = {
		locale,
		timeZone: presentationTimeZone(),
		minute: Math.floor(now / 60_000),
		loading,
		empty,
		foundId: found?.userId,
		foundName: found?.displayName,
		foundEmail: found?.email,
		checkingQuery: checking && query,
		outcome,
		lookupFailed: lookup?.failed,
		busyInvitation: companies.busyInvitation,
		busyFriend: state.busy,
		allFriends: state.friends,
		invitations,
		incoming,
		outgoing,
		accepted,
	};
	if (sameFriendsSnapshot(parts.shown, shown)) return;
	parts.shown = shown;
	replace(
		parts.results,
		found ? group(t("Add a friend"), [personRow(found, "")]) : null,
		checking ? listSkeleton(t("Looking up {email}", { email: query }), 1) : null,
		lookup?.failed
			? notice(
					"danger",
					lookup.failed,
					" ",
					button(t("Try again"), () => void friends.lookUpNow(), { small: true }),
				)
			: null,
		outcome ? h("p", { class: "panel-empty muted" }, outcome) : null,
		group(
			t("Company invitations"),
			invitations.map((invitation) =>
				invitationRow(hub, invitation, companies.busyInvitation === invitation.id, state.friends),
			),
		),
		group(
			t("Requests for you"),
			incoming.map((friend) =>
				personRow(
					friend,
					t("asked {date}", { date: fmtDate(friend.since) }),
					button(t("Decline"), () => void friends.respond(friend, false), { disabled: busy(friend) }),
					button(t("Accept"), () => void friends.respond(friend, true), { primary: true, disabled: busy(friend) }),
				),
			),
		),
		group(
			t("Sent"),
			outgoing.map((friend) =>
				personRow(
					friend,
					t("sent {date}", { date: fmtDate(friend.since) }),
					button(t("Cancel"), () => void friends.remove(friend), { disabled: busy(friend) }),
				),
			),
		),
		group(
			accepted.length ? t("Friends ({count})", { count: accepted.length }) : t("Friends"),
			accepted.map((friend) =>
				personRow(
					friend,
					friendMeta(friend, now),
					button(t("Remove"), () => void friends.remove(friend), { disabled: busy(friend) }),
				),
			),
		),
		loading ? listSkeleton(t("Loading friends")) : null,
		empty ? h("p", { class: "panel-empty muted" }, empty) : null,
	);
}
