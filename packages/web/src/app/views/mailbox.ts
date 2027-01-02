import type { NativeExecutionConnections } from "@qorpera/cloud-client/cloud-native-subscription-control";
import { cloudRoutineTriggerOfFile } from "@qorpera/cloud-client/cloud-routine-file";
import { CloudRpcError, describeError } from "../../cloud/client.ts";
import { WebCompanyFolderRejectedError, withProblems } from "../../cloud/company-folder-writes.ts";
import type { HostedConnectorReturn } from "../../cloud/connectors.ts";
import type { DigitalPostLetter } from "../../cloud/digital-post.ts";
import type { EventHook } from "../../cloud/event-hooks.ts";
import {
	type ExistingGoogleAccount,
	GOOGLE_FIRST_IMPORT_LIMIT,
	type GoogleMail,
	type MailAccount,
	type MailAddress,
	type MailAgent,
	type MailMember,
	type MailMessage,
	type MailMessageRef,
	type MailThreadAction,
	type MailThreadSummary,
	type MailWaitingItem,
	type MailWaitingSend,
} from "../../cloud/mail.ts";
import {
	canPayForRoutine,
	claudeLogin,
	latestVersions,
	type WebRoutine,
	WebRoutineChangedError,
	type WebRoutineFile,
	type WebRoutines,
} from "../../cloud/routines.ts";
import type { HostedStaffAgent } from "../../cloud/types.ts";
import { agentFigure } from "../../ui/avatar.ts";
import { isUnnamed } from "../../ui/company-name.ts";
import { type MenuEntry, openContextMenu } from "../../ui/context-menu.ts";
import {
	confirmDialog,
	fmtTime,
	formatPresentationDate,
	h,
	icon,
	notice,
	personAvatar,
	replace,
	spinner,
} from "../../ui/dom.ts";
import { mailFileList } from "../../ui/mail-files.ts";
import { MailFrame, mailHtmlToText, type SanitizedMailHtml, sanitizeMailHtml } from "../../ui/mail-frame.ts";
import { presentationDay, presentationLocale, presentationTimeZone, t, timeZoneOption } from "../../ui/preferences.ts";
import { uiScale } from "../../ui/scale.ts";
import type { CompanyController } from "../company.ts";
import {
	CompanyMail,
	digitalPostOf,
	type MailList,
	type MailListRequest,
	mailListKey,
	mailShown,
} from "../company-mail.ts";
import { mailList, mailRow, mailSummary } from "../interface-mail.ts";
import type { QuotedText } from "../quotes.ts";
import { isShown, messageText, show, shownKey } from "./interface.ts";
import { type DigitalPostClient, DigitalPostView } from "./settings-digital-post.ts";
import { type HookAction, type HooksClient, HooksView } from "./settings-hooks.ts";

type Tab = "inbox" | "starred" | "archived" | "sent" | "trash" | "addresses";

const INBOX: MailListRequest = {};
const STARRED: MailListRequest = { view: "starred" };
const ARCHIVED: MailListRequest = { view: "archived" };
const SENT: MailListRequest = { direction: "sent" };
const TRASH: MailListRequest = { view: "trash" };
const TOAST_MS = 4000;

function tabRequest(tab: Tab): MailListRequest {
	if (tab === "sent") return SENT;
	if (tab === "starred") return STARRED;
	if (tab === "archived") return ARCHIVED;
	if (tab === "trash") return TRASH;
	return INBOX;
}

interface MailboxToast {
	readonly text: string;
	readonly agent: string | null;
	readonly id: number;
	readonly action?: { readonly label: string; readonly run: () => void };
}

interface MailboxUi {
	readonly profileId: string;
	tab: Tab;
	open: string | null;
	letter: string | null;
	letterAgent: string | null;
	search: string;
	expanded: Record<string, boolean>;
	blockedLink: { readonly message: string; readonly href: string } | null;
	writing: boolean;
	write: Draft;
	replies: Record<string, Reply>;
	note: string;
	changing: string | null;
	answering: { readonly address: string; readonly agent: string; readonly on: boolean } | null;
	answerErrors: Record<string, string>;
	addAgent: string | null;
	addHow: string;
	pendingHow: Record<string, string>;
	postOpen: boolean;
	google: "closed" | "open" | "starting";
	googleLinking: string | null;
	googleError: string | null;
	howDrafts: Record<string, HowDraft>;
	unsubscribeLinks: Record<string, string>;
	acting: string | null;
	busy: boolean;
	error: string | null;
	toast: MailboxToast | null;
	pendingFocus: { readonly target: string; readonly carried: Element | null } | null;
	uiVersion: number;
}

interface Recipients {
	chips: string[];
	typed: string;
}

interface Draft {
	writer: string | null;
	to: Recipients;
	cc: Recipients;
	subject: string;
	text: string;
	from: string | null;
	send: { readonly id: string; readonly email: string } | null;
	error: string | null;
}

interface Reply extends Draft {
	readonly kind: "reply" | "all" | "forward";
	readonly message: MailMessageRef;
}

export function isMailDraftEmpty(draft: Pick<Draft, "to" | "cc" | "subject" | "text">): boolean {
	return (
		!draft.to.typed.trim() &&
		!draft.to.chips.length &&
		!draft.cc.typed.trim() &&
		!draft.cc.chips.length &&
		!draft.subject.trim() &&
		!draft.text.trim()
	);
}

const newDraft = (): Draft => ({
	writer: null,
	to: { chips: [], typed: "" },
	cc: { chips: [], typed: "" },
	subject: "",
	text: "",
	from: null,
	send: null,
	error: null,
});

interface MailFrameEntry {
	readonly html: string;
	readonly sanitized: SanitizedMailHtml;
	readonly frame: MailFrame;
	page: Page;
}

const uis = new WeakMap<HTMLElement, MailboxUi>();
const mailFrames = new WeakMap<MailboxUi, Map<string, MailFrameEntry>>();
const htmlTextCache = new WeakMap<MailboxUi, Map<string, { readonly html: string; readonly text: string }>>();
const frameSignals = new WeakMap<MailboxUi, AbortSignal>();

function disposeFrames(ui: MailboxUi): void {
	const frames = mailFrames.get(ui);
	if (frames) {
		for (const entry of frames.values()) entry.frame.dispose();
		frames.clear();
	}
	htmlTextCache.get(ui)?.clear();
}

function cachedHtmlText(ui: MailboxUi, key: string, html: string, usedTexts?: Set<string>): string {
	let cache = htmlTextCache.get(ui);
	if (!cache) {
		cache = new Map();
		htmlTextCache.set(ui, cache);
	}
	const existing = cache.get(key);
	if (existing && existing.html === html) {
		usedTexts?.add(key);
		return existing.text;
	}
	const text = mailHtmlToText(html);
	cache.set(key, { html, text });
	usedTexts?.add(key);
	return text;
}

function pruneMailCaches(ui: MailboxUi, usedFrames: Set<string>, usedTexts: Set<string>): void {
	const frames = mailFrames.get(ui);
	if (frames) {
		for (const [frameKey, entry] of frames) {
			if (usedFrames.has(frameKey)) continue;
			entry.frame.dispose();
			frames.delete(frameKey);
		}
	}
	const texts = htmlTextCache.get(ui);
	if (texts) {
		for (const textKey of texts.keys()) {
			if (!usedTexts.has(textKey)) texts.delete(textKey);
		}
	}
}

function disposeUi(ui: MailboxUi): void {
	disposeFrames(ui);
	const views = manageViews.get(ui);
	if (views) {
		views.hooks.dispose();
		views.post?.dispose();
		manageViews.delete(ui);
	}
}

export function disposeMailbox(container: HTMLElement): void {
	const ui = uis.get(container);
	if (ui) disposeUi(ui);
}

const objectIds = new WeakMap<object, number>();
let nextObjectId = 0;

function objectId(value: object | null | undefined): number {
	if (!value) return 0;
	let id = objectIds.get(value);
	if (id === undefined) {
		id = ++nextObjectId;
		objectIds.set(value, id);
	}
	return id;
}

const countFormatters = new Map<string, Intl.NumberFormat>();
function formatCount(value: number): string {
	const locale = presentationLocale();
	let fmt = countFormatters.get(locale);
	if (!fmt) {
		fmt = new Intl.NumberFormat(locale);
		countFormatters.set(locale, fmt);
	}
	return fmt.format(value);
}
const controllers = new WeakMap<CompanyController, number>();
let controllerCount = 0;
function controllerKey(company: CompanyController): number {
	let key = controllers.get(company);
	if (key === undefined) {
		key = ++controllerCount;
		controllers.set(company, key);
	}
	return key;
}
interface ManageViews {
	readonly company: CompanyController;
	readonly locale: string;
	readonly zone: string;
	readonly calls: MailboxManage;
	readonly hooks: HooksView;
	post: DigitalPostView | undefined;
	page: Page;
	shown: string;
	routines: { list: readonly WebRoutine[] | null; at: number; reading: number };
	existingGoogle: { list: readonly ExistingGoogleAccount[] | null; at: number; reading: number };
}
const manageViews = new WeakMap<MailboxUi, ManageViews>();
const refusedExistingGoogle = new WeakMap<CompanyController, Set<string>>();

function refusedGoogleSet(company: CompanyController): Set<string> {
	let refused = refusedExistingGoogle.get(company);
	if (!refused) {
		refused = new Set<string>();
		refusedExistingGoogle.set(company, refused);
	}
	return refused;
}
const ROUTINES_FRESH_MS = 30_000;
const answerings = new WeakMap<MailboxUi, Promise<void>>();
const answeredBy = new WeakMap<
	MailboxUi,
	Map<string, { readonly agents: readonly string[]; readonly read: readonly MailAddress[] | undefined }>
>();

function handlersOf(page: Page, address: string): readonly MailAgent[] {
	const read = page.company.store.get().mail?.addresses;
	const listed = read?.find((item) => item.address === address)?.handledBy ?? [];
	const kept = answeredBy.get(page.ui)?.get(address);
	if (!kept || kept.read !== read) return listed;
	return kept.agents.map(
		(staffAgentId) => listed.find((each) => each.staffAgentId === staffAgentId) ?? { staffAgentId },
	);
}
const chipMenus = new WeakMap<MailboxUi, string>();
const chipPresses = new WeakMap<MailboxUi, { readonly chip: string; readonly press: Event }>();
let toastIds = 0;

const ADDRESS = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MOST_RECIPIENTS = 10;
const isAddress = (text: string) => text.length <= 254 && ADDRESS.test(text.toLowerCase());
interface Entry {
	pointed: string | null;
	parts: { text: string; aside: boolean }[];
	end: number;
}
const POINTED = /<([^<>,;\n]*)>/y;
const PLAIN = /[^,;\n"(<]+/y;
function entriesOf(list: string): Entry[] {
	const entries: Entry[] = [];
	let pointed: string[] = [];
	let parts: Entry["parts"] = [];
	let unclear = false;
	let from = 0;
	const close = (stop: number, end: number) => {
		const [first] = pointed;
		const clear = first !== undefined && pointed.length === 1 && !unclear && isAddress(first);
		entries.push({
			pointed: clear ? first : first === undefined ? null : list.slice(from, stop).trim().replace(/\s+/g, " "),
			parts,
			end,
		});
		pointed = [];
		parts = [];
		unclear = false;
		from = end;
	};
	let at = 0;
	while (at < list.length) {
		const mark = list[at];
		let stop = at + 1;
		if (mark === "," || mark === ";" || mark === "\n") close(at, stop);
		else if (mark === '"' || mark === "(") {
			let open = 1;
			while (open && stop < list.length && list[stop] !== "\n") {
				const inside = list[stop];
				stop += inside === "\\" && stop + 1 < list.length && list[stop + 1] !== "\n" ? 2 : 1;
				if (inside === (mark === "(" ? ")" : '"')) open -= 1;
				else if (inside === "(" && mark === "(") open += 1;
			}
			parts.push({ text: list.slice(at, stop), aside: true });
		} else {
			POINTED.lastIndex = at;
			PLAIN.lastIndex = at;
			const point = mark === "<" ? POINTED.exec(list) : null;
			if (point) stop = at + point[0].length;
			else if (PLAIN.test(list)) stop = PLAIN.lastIndex;
			const address = point?.[1]?.trim().replace(/^mailto:/i, "");
			const plain = list.slice(at, stop);
			const last = parts.at(-1);
			if (address) pointed.push(address);
			else if (last && !last.aside) last.text += plain;
			else parts.push({ text: plain, aside: false });
			if (!address && pointed.length && plain.includes("@")) unclear = true;
		}
		at = stop;
	}
	close(list.length, list.length);
	return entries;
}
function asRecipients(text: string): string[] {
	const found: string[] = [];
	for (const entry of entriesOf(text)) {
		if (entry.pointed !== null) {
			found.push(entry.pointed);
			continue;
		}
		const words = entry.parts.flatMap((part) =>
			part.aside ? [part.text.trim()] : part.text.split(/\s+/).filter(Boolean),
		);
		let name: string[] = [];
		for (const word of [...words, null]) {
			if (word && !isAddress(word)) {
				name.push(word);
				continue;
			}
			if (name.length) found.push(name.join(" "));
			name = [];
			if (word) found.push(word);
		}
	}
	return found;
}
function pastedRecipients(text: string): string[] {
	const found: string[] = [];
	for (const entry of entriesOf(text)) {
		if (entry.pointed !== null) {
			found.push(entry.pointed);
			continue;
		}
		const addressed = entry.parts
			.filter((part) => !part.aside)
			.flatMap((part) => part.text.split(/[\s<>)[\]]+/))
			.map((word) => word.replace(/^mailto:/i, ""))
			.filter((word) => word.includes("@"));
		const whole = entry.parts
			.map((part) => part.text)
			.join("")
			.trim()
			.replace(/\s+/g, " ");
		if (addressed.some(isAddress)) found.push(...addressed);
		else if (whole) found.push(whole);
	}
	return found;
}

export type { ExistingGoogleAccount };

export interface GoogleMailboxCalls {
	readonly begin: (signal: AbortSignal, mailboxId?: string) => Promise<string>;
	readonly finish: (outcome: HostedConnectorReturn, signal: AbortSignal) => Promise<unknown>;
	readonly pause: (mailboxId: string, paused: boolean, signal?: AbortSignal) => Promise<void>;
	readonly existing?: (signal: AbortSignal) => Promise<readonly ExistingGoogleAccount[]>;
	readonly connectExisting?: (secretId: string, signal: AbortSignal) => Promise<unknown>;
	readonly go: (url: string) => void;
}

export interface MailboxManage {
	readonly hooks: HooksClient;
	readonly digitalPost: DigitalPostClient;
	readonly google?: GoogleMailboxCalls;
	readonly routines?: Pick<WebRoutines, "list" | "open" | "payer" | "save" | "setEnabled">;
	readonly accounts?: (signal: AbortSignal) => Promise<NativeExecutionConnections>;
}

export interface MailboxOptions {
	readonly manage?: () => MailboxManage;
}

export function renderMailbox(
	container: HTMLElement,
	company: CompanyController,
	name: string,
	options: MailboxOptions = {},
	moveFocus?: string,
): void {
	const profileId = company.profile.profileId;
	let ui = uis.get(container);
	if (!ui || ui.profileId !== profileId) {
		if (ui) disposeUi(ui);
		ui = {
			profileId,
			tab: "inbox",
			open: null,
			letter: null,
			letterAgent: null,
			search: "",
			expanded: {},
			blockedLink: null,
			writing: false,
			write: newDraft(),
			replies: {},
			note: "",
			changing: null,
			answering: null,
			answerErrors: {},
			addAgent: null,
			addHow: "",
			pendingHow: {},
			postOpen: false,
			google: "closed",
			googleLinking: null,
			googleError: null,
			howDrafts: {},
			unsubscribeLinks: {},
			acting: null,
			busy: false,
			error: null,
			toast: null,
			pendingFocus: null,
			uiVersion: 0,
		};
		uis.set(container, ui);
	}
	if (frameSignals.get(ui) !== company.signal) {
		if (frameSignals.has(ui)) disposeUi(ui);
		frameSignals.set(ui, company.signal);
		if (company.signal.aborted) disposeUi(ui);
		else company.signal.addEventListener("abort", () => disposeUi(ui), { once: true });
	}
	const state = company.store.get();
	const mail = state.mail;
	const stillShown = () => {
		const shown = container.firstElementChild;
		return shown instanceof HTMLElement && shown.dataset.interface === name && shown.dataset.profile === profileId;
	};
	const redraw = (focus?: string) => {
		ui.uiVersion += 1;
		if (stillShown()) renderMailbox(container, company, name, options, focus);
	};
	const request = tabRequest(ui.tab);
	const lists = ui.tab === "addresses" ? [] : [request];
	const threads = ui.open ? [ui.open] : [];
	const letters = ui.letter ? [ui.letter] : [];
	const computeKey = () => {
		const latestState = company.store.get();
		const latestMail = latestState.mail;
		const latestDigitalPost = latestMail ? digitalPostOf(latestMail) : null;
		const views = manageViews.get(ui);
		const activeReply = ui.open ? ui.replies[ui.open] : undefined;
		return JSON.stringify([
			profileId,
			controllerKey(company),
			company.userId,
			presentationLocale(),
			presentationTimeZone(),
			new Date().toDateString(),
			name,
			ui.uiVersion,
			ui.tab,
			ui.open,
			ui.letter,
			ui.letterAgent,
			ui.search,
			objectId(ui.expanded),
			ui.blockedLink?.message ?? null,
			ui.blockedLink?.href ?? null,
			ui.writing,
			objectId(ui.write),
			ui.write.writer,
			ui.write.from,
			ui.write.error,
			objectId(ui.replies),
			activeReply
				? [objectId(activeReply), activeReply.kind, activeReply.writer, activeReply.from, activeReply.error]
				: null,
			ui.changing,
			ui.answering ? [ui.answering.address, ui.answering.agent, ui.answering.on] : null,
			objectId(ui.answerErrors),
			ui.addAgent,
			ui.addHow !== "",
			objectId(ui.pendingHow),
			ui.postOpen,
			ui.google,
			ui.googleLinking,
			ui.googleError,
			objectId(ui.howDrafts),
			objectId(ui.unsubscribeLinks),
			ui.acting,
			ui.busy,
			ui.error,
			ui.toast?.id ?? null,
			[...(answeredBy.get(ui) ?? [])].map(([address, kept]) => [
				address,
				kept.agents.join(","),
				kept.read === latestMail?.addresses,
			]),
			objectId(views?.routines.list),
			objectId(views?.existingGoogle.list),
			latestState.team?.capabilities.write === true,
			latestState.team?.capabilities.authorize === true,
			objectId(latestState.team?.members),
			company.cofounderId() ?? null,
			objectId(latestState.staff),
			latestMail && latestDigitalPost
				? [
						objectId(latestMail.addresses),
						objectId(latestMail.waiting),
						objectId(latestMail.answers),
						objectId(latestMail.blockedSenders),
						latestMail.blockedSendersFailed === true,
						lists.map((each) => objectId(latestMail.lists[mailListKey(each)])),
						threads.map((thread) => [
							objectId(latestMail.threads[thread]),
							objectId(mailSummary(company, thread)),
						]),
						objectId(latestDigitalPost.connection),
						objectId(latestDigitalPost.letters),
						letters.map((letter) => objectId(latestDigitalPost.open[letter])),
					]
				: null,
		]);
	};
	const key = computeKey();
	const page: Page = {
		company,
		ui,
		name,
		profileId,
		redraw,
		options,
		updateSearch: () => {
			if (!stillShown() || ui.open !== null || ui.letter !== null || ui.tab === "addresses") return false;
			if (company.store.get() !== state) return false;
			const latestMail = state.mail;
			if (!latestMail || !mailShown(latestMail)) return false;
			const root = container.firstElementChild;
			const scroll = container.querySelector<HTMLElement>(".mailbox-scroll");
			if (!root || !scroll) return false;
			root.classList.add("is-settled");
			replace(scroll, listView(page));
			scroll.scrollTop = 0;
			shownKey(container, computeKey());
			return true;
		},
	};
	if (moveFocus === undefined && ui.pendingFocus !== null && document.activeElement !== ui.pendingFocus.carried) {
		ui.pendingFocus = null;
	}
	const targetFocus = moveFocus ?? ui.pendingFocus?.target;
	if (googleReturn?.signIn.companyId === profileId.toLowerCase()) void finishGoogle(page);
	if (!isShown(container, key) && !patchOpenThread(container, page, key, targetFocus)) {
		show(container, key, () => settle(container.firstElementChild, drawPage(page)), targetFocus);
	}
	if (targetFocus !== undefined) {
		const waitingForThread = ui.open !== null && mail?.threads[ui.open] === undefined;
		const drawn = [...container.querySelectorAll<HTMLElement>("[data-focus-key]")].some(
			(element) => element.dataset.focusKey === targetFocus,
		);
		ui.pendingFocus = waitingForThread && !drawn ? { target: targetFocus, carried: document.activeElement } : null;
	}
	CompanyMail.of(company)?.watch(lists, threads, stillShown, letters);
	if (ui.tab === "addresses" && mail && mail.blockedSenders === undefined && !mail.blockedSendersFailed) {
		void CompanyMail.of(company)?.readBlockedSenders();
	}
}

function settle(before: Element | null, drawn: HTMLElement): HTMLElement {
	if (!before?.matches(".mailbox")) return drawn;
	const body = (root: Element) => {
		const scroll = root.querySelector<HTMLElement>(".mailbox-scroll");
		return `${scroll?.dataset.scrollKey} ${scroll?.firstElementChild?.className}`;
	};
	if (body(before) === body(drawn)) drawn.classList.add("is-settled");
	for (const window of [".mailbox-write-panel", ".mailbox-reply"])
		if (before.querySelector(window)) drawn.querySelector(window)?.classList.add("is-settled");
	const toast = drawn.querySelector(".mailbox-toast");
	if (toast && before.querySelector(".mailbox-toast")?.textContent === toast.textContent)
		toast.classList.add("is-settled");
	return drawn;
}

interface Page {
	readonly company: CompanyController;
	readonly ui: MailboxUi;
	readonly name: string;
	readonly profileId: string;
	readonly redraw: (moveFocus?: string) => void;
	readonly updateSearch?: () => boolean;
	readonly options: MailboxOptions;
}

const canWrite = (page: Page) => page.company.store.get().team?.capabilities.write === true;

function agentName(page: Page, agentId: string | undefined, given?: string): string {
	return page.company.staffById(agentId)?.displayName || given || t("An agent");
}

function activeAgent(page: Page, agentId: string | undefined): HostedStaffAgent | undefined {
	const agent = page.company.staffById(agentId);
	return agent?.employmentStatus === "active" ? agent : undefined;
}

function agentsAtWork(page: Page): HostedStaffAgent[] {
	const cofounder = page.company.cofounderId();
	return page.company.store
		.get()
		.staff.filter((agent) => agent.employmentStatus === "active")
		.sort((a, b) => (a.id === cofounder ? -1 : b.id === cofounder ? 1 : a.displayName.localeCompare(b.displayName)));
}

function figure(page: Page, agentId: string | undefined, given: string | undefined, size: number): HTMLElement {
	return agentFigure(page.company.staffById(agentId), given ?? "", { size });
}

interface ListRenderContext {
	readonly locale: ReturnType<typeof presentationLocale>;
	readonly timeZone: string | undefined;
	readonly today: string;
	readonly asked: string;
	readonly membersById: ReadonlyMap<string, string | null>;
}

function makeListContext(page: Page): ListRenderContext {
	const locale = presentationLocale();
	const timeZone = timeZoneOption().timeZone;
	const today = presentationDay(new Date(), timeZone);
	const asked = page.ui.search.trim().toLocaleLowerCase(locale);
	const membersById = new Map<string, string | null>();
	for (const member of page.company.store.get().team?.members ?? []) {
		membersById.set(member.userId, member.displayName);
	}
	return { locale, timeZone, today, asked, membersById };
}

function memberName(page: Page, member: MailMember, membersById?: ReadonlyMap<string, string | null>): string {
	const known = membersById
		? membersById.get(member.userId)
		: page.company.store.get().team?.members.find((each) => each.userId === member.userId)?.displayName;
	return known || member.name || t("A member");
}

function memberLabel(page: Page, member: MailMember, membersById?: ReadonlyMap<string, string | null>): string {
	return member.userId === page.company.userId ? t("You") : memberName(page, member, membersById);
}

function memberFace(page: Page, member: MailMember, membersById?: ReadonlyMap<string, string | null>): HTMLElement {
	return personAvatar(memberName(page, member, membersById), member.userId);
}

function outside(text: string, tag: keyof HTMLElementTagNameMap = "span", className?: string): HTMLElement {
	return h(tag, { ...(className ? { class: className } : {}), title: t("From outside the company") }, text);
}

function when(at: string, ctx?: Pick<ListRenderContext, "locale" | "timeZone" | "today">): string {
	const date = new Date(at);
	if (Number.isNaN(date.getTime())) return "";
	const locale = ctx?.locale ?? presentationLocale();
	const timeZone = ctx ? ctx.timeZone : timeZoneOption().timeZone;
	const day = presentationDay(date, timeZone);
	const today = ctx?.today ?? presentationDay(new Date(), timeZone);
	if (day === today) return formatPresentationDate(date, "time", locale, timeZone);
	return formatPresentationDate(
		date,
		day.slice(0, 4) === today.slice(0, 4) ? "short-date" : "full-date",
		locale,
		timeZone,
	);
}

function say(
	page: Page,
	text: string,
	agent: string | null,
	moveFocus?: string,
	action?: { readonly label: string; readonly run: () => void },
): void {
	const id = ++toastIds;
	page.ui.toast = { text, agent, id, ...(action ? { action } : {}) };
	page.redraw(moveFocus);
	const { signal } = page.company;
	if (signal.aborted) return;
	const timer = setTimeout(() => {
		signal.removeEventListener("abort", stop);
		if (page.ui.toast?.id !== id) return;
		page.ui.toast = null;
		page.redraw();
	}, TOAST_MS);
	const stop = () => clearTimeout(timer);
	signal.addEventListener("abort", stop, { once: true });
}

function drawPage(page: Page): HTMLElement {
	const { ui, company } = page;
	const mail = company.store.get().mail;
	const off = mail !== undefined && !mailShown(mail);
	const usedFrames = new Set<string>();
	const usedTexts = new Set<string>();
	const body = !mail
		? spinner(t("Reading the mail"))
		: off
			? noAddress(page)
			: ui.letter
				? letterView(page, ui.letter)
				: ui.open
					? threadView(page, ui.open, usedFrames, usedTexts)
					: ui.tab === "addresses"
						? addressesView(page)
						: listView(page);
	pruneMailCaches(ui, usedFrames, usedTexts);
	const reading = mail !== undefined && !off && (ui.letter !== null || ui.open !== null);
	const writing = ui.writing && canWrite(page) && mail !== undefined && !off;
	const root = h(
		"section",
		{
			class: `mailbox${reading ? " is-reading" : ""}${writing ? " is-writing" : ""}`,
			"data-interface": page.name,
			"data-profile": page.profileId,
		},
		h(
			"div",
			{ class: "mailbox-frame" },
			off ? null : side(page),
			h(
				"div",
				{ class: "mailbox-main" },
				off ? null : bar(page),
				ui.error ? notice("danger", ui.error) : null,
				h(
					"div",
					{
						class: "mailbox-scroll",
						"data-scroll-key": JSON.stringify([page.profileId, ui.tab, ui.open, ui.letter]),
					},
					body,
				),
				ui.letter && mail && !off ? letterComposer(page, ui.letter) : null,
			),
		),
		writing ? writePanel(page) : null,
		ui.toast ? toast(page, ui.toast) : null,
	);
	if (ui.open && ui.letter === null && mail && !off) {
		const read = mail.threads[ui.open];
		if (read?.status === "ready") {
			threadPatchStates.set(root, computeThreadPatchState(page, ui.open, mailSummary(company, ui.open), read));
		}
	}
	return root;
}

function side(page: Page): HTMLElement {
	const { ui } = page;
	const waiting = waitingItems(page).length;
	const tabs: readonly [Tab, string, string][] = [
		["inbox", t("Inbox"), "inbox"],
		["starred", t("Starred"), "star"],
		["archived", t("Archived"), "archive"],
		["sent", t("Sent"), "external_communication"],
		["trash", t("Trash"), "trash"],
		["addresses", t("Addresses"), "at"],
	];
	return h(
		"div",
		{ class: "mailbox-side" },
		canWrite(page) && (page.company.store.get().mail?.addresses.length ?? 0) > 0
			? h(
					"button",
					{
						type: "button",
						class: "mailbox-write",
						title: t("Write"),
						"data-focus-key": "write",
						onclick: () => {
							const { to, subject, text } = ui.write;
							if (!to.typed && !to.chips.length && !subject && !text) ui.write.writer = null;
							ui.writing = true;
							page.redraw("write-to");
						},
					},
					icon("edit"),
					h("span", { class: "mailbox-write-word" }, t("Write")),
				)
			: null,
		h(
			"div",
			{ class: "mailbox-tabs", role: "tablist", "aria-label": t("Mailbox") },
			...tabs.map(([tab, label, glyph]) =>
				h(
					"button",
					{
						type: "button",
						role: "tab",
						class: "mailbox-tab",
						"aria-selected": String(ui.tab === tab),
						"data-focus-key": `tab:${tab}`,
						onclick: () => {
							ui.tab = tab;
							ui.open = null;
							ui.letter = null;
							ui.changing = null;
							ui.blockedLink = null;
							page.redraw(`tab:${tab}`);
						},
					},
					h("span", { class: "mailbox-tab-icon" }, icon(glyph)),
					h("span", { class: "mailbox-tab-label" }, label),
					tab === "inbox" && waiting > 0
						? h(
								"span",
								{ class: "mailbox-count", "aria-label": t("{count} waiting", { count: waiting }) },
								String(waiting),
							)
						: null,
				),
			),
		),
	);
}

function bar(page: Page): HTMLElement {
	const { ui } = page;
	return h(
		"header",
		{ class: "mailbox-bar" },
		ui.tab === "addresses" && !ui.open && !ui.letter
			? h("h1", { class: "mailbox-title" }, t("Addresses"))
			: h(
					"label",
					{ class: "mailbox-search" },
					icon("search"),
					h("span", { class: "visually-hidden" }, t("Search mail")),
					h("input", {
						type: "search",
						placeholder: t("Search mail"),
						value: ui.search,
						"data-focus-key": "search",
						oninput: (event: Event) => {
							const field = event.target as HTMLInputElement;
							const wasReading = ui.open !== null || ui.letter !== null;
							ui.search = field.value;
							ui.open = null;
							ui.letter = null;
							ui.blockedLink = null;
							if (!wasReading && page.updateSearch?.()) return;
							const list = field.closest(".mailbox")?.querySelector(".mailbox-scroll");
							if (list) list.scrollTop = 0;
							page.redraw();
						},
					}),
				),
	);
}

function toast(page: Page, item: MailboxToast): HTMLElement {
	return h(
		"div",
		{ class: "mailbox-toast", role: "status" },
		item.agent ? figure(page, item.agent, undefined, 28) : null,
		h("span", null, item.text),
		item.action
			? h(
					"button",
					{
						type: "button",
						class: "mailbox-toast-action",
						onclick: () => {
							const run = item.action?.run;
							page.ui.toast = null;
							page.redraw();
							run?.();
						},
					},
					item.action.label,
				)
			: null,
	);
}

function noAddress(page: Page): HTMLElement {
	const views = page.company.store.get().team?.capabilities.authorize === true ? manageOf(page) : null;
	return h(
		"div",
		{ class: "mailbox-empty" },
		h("h1", null, t("The company has no email address yet")),
		h("p", null, t("Make one, and pick the agent who answers what comes in.")),
		h("p", null, t("Letters from public authorities come here too, once Digital Post is connected.")),
		views
			? h("div", { class: "mailbox-manage" }, views.hooks.el, googleList(page))
			: h("p", { class: "mailbox-muted" }, t("An owner or admin makes the company's addresses.")),
	);
}

function manageOf(page: Page): ManageViews | null {
	const { company, ui, options } = page;
	if (!options.manage) return null;
	let views = manageViews.get(ui);
	if (
		views &&
		(views.company !== company ||
			company.signal.aborted ||
			views.locale !== presentationLocale() ||
			views.zone !== presentationTimeZone())
	) {
		views.hooks.dispose();
		views.post?.dispose();
		manageViews.delete(ui);
		views = undefined;
	}
	const access = { canManage: () => company.store.get().team?.capabilities.authorize === true };
	const changed = () => void CompanyMail.of(company)?.reread();
	if (!views) {
		const calls = options.manage();
		const drawn = () => manageViews.get(ui)?.page ?? page;
		views = {
			company,
			locale: presentationLocale(),
			zone: presentationTimeZone(),
			calls,
			page,
			shown: "",
			post: undefined,
			routines: { list: null, at: 0, reading: 0 },
			existingGoogle: { list: null, at: 0, reading: 0 },
			hooks: new HooksView(calls.hooks, company.signal, {
				access,
				kinds: ["mailbox"],
				unnamed: () => isUnnamed(company.profile.profileName),
				changed,
				card: (hook) => answerer(drawn(), calls, hook),
				form: () => newAnswerer(drawn(), calls),
				state: (hook) => {
					const google = googleOf(drawn(), hook);
					return hook.status === "paused" ? t("Paused") : google ? googleState(google) : null;
				},
				mark: (hook) => (googleOf(drawn(), hook) ? googleMark() : null),
				note: (hook) =>
					googleOf(drawn(), hook)?.state === "sign_in_again" ? t("Google asked you to sign in again") : null,
				action: (hook) => googleAction(drawn(), calls, hook),
				removal: (hook) =>
					googleOf(drawn(), hook)
						? t("Remove {name}? Mail stops coming in from Google. The mail already brought in stays.", {
								name: hook.email ?? hook.name,
							})
						: null,
				top: { beside: () => postPill(drawn()), below: () => postCard(drawn()) },
				added: (hook) => {
					const now = drawn();
					const agent = now.ui.addAgent;
					const how = now.ui.addHow;
					now.ui.addAgent = null;
					now.ui.addHow = "";
					dropDraft(now, "add");
					if (agent && hook.email)
						void answerWith(now, calls, { address: hook.email, hookId: hook.id }, agent, true, how);
				},
			}),
		};
		manageViews.set(ui, views);
	}
	views.page = page;
	if (access.canManage())
		views.post ??= new DigitalPostView(views.calls.digitalPost, company.signal, { access, changed });
	if (assigns(page, views.calls) && Date.now() - views.routines.at > ROUTINES_FRESH_MS) void readRoutines(page);
	if (access.canManage() && views.calls.google?.existing && Date.now() - views.existingGoogle.at > ROUTINES_FRESH_MS)
		void readExistingGoogle(page);
	views.hooks.update();
	const state = company.store.get();
	const shown = JSON.stringify([
		objectId(state.mail?.addresses),
		(state.mail?.addresses ?? []).map((address) =>
			handlersOf(page, address.address).map((each) => each.staffAgentId),
		),
		ui.answering ? [ui.answering.address, ui.answering.agent, ui.answering.on] : null,
		objectId(ui.answerErrors),
		ui.addAgent,
		objectId(views.routines.list),
		ui.addHow !== "",
		ui.postOpen,
		views.post !== undefined,
		assigns(page, views.calls),
		objectId(state.staff),
	]);
	if (views.shown !== shown) {
		views.shown = shown;
		views.hooks.redraw();
	}
	views.post?.update();
	return views;
}

function waitingItems(page: Page): readonly MailWaitingItem[] {
	const mail = page.company.store.get().mail;
	return (mail?.waiting ?? []).filter((item) => !mail?.answers[item.reviewId]?.answered);
}

function matches(ctx: ListRenderContext, ...words: (string | undefined)[]): boolean {
	if (!ctx.asked) return true;
	return words.some((word) => word?.toLocaleLowerCase(ctx.locale).includes(ctx.asked));
}

function listView(page: Page): HTMLElement {
	const { ui, company } = page;
	const mail = company.store.get().mail;
	const request = tabRequest(ui.tab);
	const list = mailList(company, request);
	if (!list) return spinner(t("Reading the mail"));
	const ctx = makeListContext(page);
	const waiting = ui.tab === "inbox" ? (mail?.waiting ?? []) : [];
	const waitingThreads = new Set(waiting.flatMap((item) => (item.thread ? [item.thread] : [])));
	const summaries = new Map(list.threads.map((item) => [item.thread, item]));
	const waitingRows = waiting
		.filter((item) => {
			const summary = item.thread ? summaries.get(item.thread) : undefined;
			return matches(ctx, item.subject, item.snippet, ...item.to, summary?.fromName, summary?.fromAddress);
		})
		.map((item) => waitingLine(page, item, item.thread ? summaries.get(item.thread) : undefined, ctx));
	const rest = list.threads.filter(
		(item) =>
			!waitingThreads.has(item.thread) &&
			matches(ctx, item.fromName, item.fromAddress, item.subject, item.snippet, item.address),
	);
	const oldest = list.next ? list.threads.at(-1)?.lastAt : undefined;
	const oldestMs = oldest === undefined ? undefined : Date.parse(oldest);
	const letters =
		ui.tab === "inbox"
			? digitalPostOf(mail).letters.filter(
					(letter) =>
						(oldestMs === undefined || Date.parse(letter.received) >= oldestMs) &&
						matches(ctx, letter.sender, letter.title, letter.snippet, letter.caseId),
				)
			: [];
	const rows = [
		...rest.map((item) => ({ at: Date.parse(item.lastAt), row: threadLine(page, item, ctx) })),
		...letters.map((letter) => ({ at: Date.parse(letter.received), row: letterLine(page, letter, ctx) })),
	]
		.sort((a, b) => b.at - a.at)
		.map((entry) => entry.row);
	const google = ui.tab === "inbox" ? googleLine(page) : null;
	const nobody = ui.tab === "inbox" ? nobodyAnswersLine(page) : null;
	if (list.status === "ready" && !rows.length && !waitingRows.length && !list.next) {
		if (ui.search.trim()) return h("p", { class: "mailbox-none" }, t("No mail matches."));
		if (ui.tab === "sent") return h("p", { class: "mailbox-none" }, t("Nothing has been sent yet."));
		if (ui.tab === "starred") return h("p", { class: "mailbox-none" }, t("No starred emails."));
		if (ui.tab === "archived") return h("p", { class: "mailbox-none" }, t("No archived emails."));
		if (ui.tab === "trash") return h("p", { class: "mailbox-none" }, t("Trash is empty."));
		const empty = fresh(page, mail?.addresses ?? []);
		return google || nobody ? h("div", { class: "mailbox-list" }, google, nobody, empty) : empty;
	}
	const sectionLabel =
		ui.tab === "sent"
			? t("Sent")
			: ui.tab === "starred"
				? t("Starred")
				: ui.tab === "archived"
					? t("Archived")
					: ui.tab === "trash"
						? t("Trash")
						: t("Everything else");
	return h(
		"div",
		{ class: "mailbox-list" },
		google,
		nobody,
		waitingRows.length
			? h(
					"section",
					{ "aria-labelledby": "mailbox-waiting" },
					h("h2", { id: "mailbox-waiting", class: "mailbox-section is-waiting" }, t("Waiting for you")),
					h("ul", { class: "mailbox-lines" }, ...waitingRows),
				)
			: null,
		h(
			"section",
			{ "aria-label": sectionLabel },
			waitingRows.length && rows.length ? h("h2", { class: "mailbox-section" }, t("Everything else")) : null,
			list.status === "error" && !list.threads.length
				? notice(
						"danger",
						h("p", null, list.error ?? t("The mail can't be read right now.")),
						h(
							"button",
							{
								type: "button",
								class: "mailbox-text",
								onclick: () => CompanyMail.of(company)?.retry(mailListKey(request)),
							},
							t("Try again"),
						),
					)
				: null,
			rows.length ? h("ul", { class: "mailbox-lines" }, ...rows) : null,
			olderButton(page, list, request),
		),
	);
}

function fresh(page: Page, addresses: readonly MailAddress[]): HTMLElement {
	const [first] = addresses;
	if (!first)
		return h(
			"div",
			{ class: "mailbox-empty" },
			h("h1", null, t("No Digital Post yet")),
			h("p", null, t("Letters from public authorities come here as Digital Post delivers them.")),
		);
	const [agent] = handlersOf(page, first.address);
	return h(
		"div",
		{ class: "mailbox-empty" },
		agent ? figure(page, agent.staffAgentId, agent.name, 84) : null,
		h("h1", null, agent || first.google ? t("{address} is ready", { address: first.address }) : t("No mail yet")),
		h(
			"p",
			null,
			agent
				? t("Nothing has arrived yet. {name} answers what comes in.", {
						name: agentName(page, agent.staffAgentId, agent.name),
					})
				: t("Nothing has arrived yet."),
		),
	);
}

function olderButton(page: Page, list: MailList, request: MailListRequest): HTMLElement | null {
	if (!list.next) return null;
	const loading = list.older === "loading";
	return h(
		"div",
		{ class: "mailbox-older" },
		list.older === "error" ? h("p", { role: "alert" }, t("Older mail can't be read.")) : null,
		h(
			"button",
			{
				type: "button",
				class: "mailbox-text",
				"data-focus-key": "older",
				disabled: loading,
				"aria-busy": loading ? "true" : null,
				onclick: () => CompanyMail.of(page.company)?.older(mailListKey(request)),
			},
			loading ? t("Reading older mail") : list.older === "error" ? t("Try again") : t("Show older"),
		),
	);
}

function partyText(summary: MailThreadSummary): string {
	return summary.fromName || summary.fromAddress || t("Unknown sender");
}

function accountSite(account: MailAccount | undefined): string {
	return account && !account.unknown && account.site ? account.site : t("unknown account");
}

function accountUse(page: Page, account: MailAccount): string {
	const used = account.unknown ? undefined : account.lastUsedBy;
	return used ? t("{name} used the account", { name: agentName(page, used) }) : t("Not known who used the account");
}

function openThread(page: Page, thread: string): void {
	page.ui.open = thread;
	page.ui.note = "";
	page.ui.blockedLink = null;
	page.redraw("back");
}

function wholeLine(open: () => void): (event: MouseEvent) => void {
	return (event) => {
		if (!(event.target as Element).closest("button, a")) open();
	};
}

const dash = () => h("span", { class: "mailbox-dash" }, " — ");

async function runThreadAction(
	page: Page,
	thread: string,
	action: MailThreadAction,
	options: { readonly closeAfter?: boolean } = {},
): Promise<void> {
	const reader = CompanyMail.of(page.company);
	if (!reader || page.company.signal.aborted) return;
	page.ui.error = null;
	if (options.closeAfter && page.ui.open === thread) {
		page.ui.open = null;
		page.redraw();
	}
	try {
		await reader.updateThreads([thread], action);
		if (page.company.signal.aborted) return;
		if (action === "trash") {
			say(page, t("Moved to Trash"), null, undefined, {
				label: t("Undo"),
				run: () => void runThreadAction(page, thread, "restore"),
			});
		} else if (action === "restore" || action === "unarchive") {
			say(page, t("Moved back to Inbox"), null);
		} else if (action === "archive") {
			say(page, t("Archived"), null, undefined, {
				label: t("Undo"),
				run: () => void runThreadAction(page, thread, "unarchive"),
			});
		}
	} catch (error) {
		if (page.company.signal.aborted) return;
		page.ui.error = describeError(error);
		page.redraw();
	}
}

async function runUnsubscribe(page: Page, thread: string, deliveryId?: string): Promise<void> {
	const reader = CompanyMail.of(page.company);
	if (!reader || page.ui.acting || page.company.signal.aborted) return;
	page.ui.acting = `unsub:${thread}`;
	page.ui.error = null;
	page.redraw();
	try {
		const outcome = await reader.unsubscribe(thread, deliveryId);
		page.ui.acting = null;
		if (page.company.signal.aborted) return;
		if (outcome.status === "browser_required") {
			const link = outcome.urls?.[0] ?? outcome.url;
			if (link) page.ui.unsubscribeLinks = { ...page.ui.unsubscribeLinks, [thread]: link };
			say(page, t("Open the sender's page to finish unsubscribing"), null);
			return;
		}
		say(page, t("Unsubscribe requested"), null);
	} catch (error) {
		page.ui.acting = null;
		if (page.company.signal.aborted) return;
		page.ui.error = describeError(error);
		page.redraw();
	}
}

async function runBlockSender(page: Page, sender: string, block: boolean, closeThread?: string): Promise<void> {
	const reader = CompanyMail.of(page.company);
	if (!reader || page.ui.acting || page.company.signal.aborted) return;
	if (block) {
		const confirmed = await confirmDialog(
			t("Block {sender}? Future emails from this sender go to Trash, and existing conversations move to Trash.", {
				sender,
			}),
			t("Block sender"),
			true,
			undefined,
			page.company.signal,
		);
		if (!confirmed || page.company.signal.aborted) return;
	}
	page.ui.acting = `block:${sender}`;
	page.ui.error = null;
	page.redraw();
	try {
		if (block) {
			const outcome = await reader.blockSender(sender, true);
			page.ui.acting = null;
			if (page.company.signal.aborted) return;
			if (closeThread && page.ui.open === closeThread) page.ui.open = null;
			const exactUndo = outcome.trashedThreads.length === outcome.trashedCount;
			say(page, t("Blocked {sender}", { sender }), null, undefined, {
				label: exactUndo ? t("Undo") : t("Unblock"),
				run: () => {
					void (async () => {
						if (page.company.signal.aborted) return;
						try {
							await reader.unblockSender(sender);
							if (page.company.signal.aborted) return;
							if (exactUndo) {
								for (let offset = 0; offset < outcome.trashedThreads.length; offset += 50) {
									if (page.company.signal.aborted) return;
									await reader.updateThreads(outcome.trashedThreads.slice(offset, offset + 50), "restore");
								}
								for (let offset = 0; offset < outcome.trashedArchivedThreads.length; offset += 50) {
									if (page.company.signal.aborted) return;
									await reader.updateThreads(
										outcome.trashedArchivedThreads.slice(offset, offset + 50),
										"archive",
									);
								}
							}
							if (page.company.signal.aborted) return;
							say(page, t("Unblocked {sender}", { sender }), null);
						} catch (error) {
							if (page.company.signal.aborted) return;
							page.ui.error = describeError(error);
							page.redraw();
						}
					})();
				},
			});
		} else {
			await reader.unblockSender(sender);
			page.ui.acting = null;
			if (page.company.signal.aborted) return;
			say(page, t("Unblocked {sender}", { sender }), null);
		}
	} catch (error) {
		page.ui.acting = null;
		if (page.company.signal.aborted) return;
		page.ui.error = describeError(error);
		page.redraw();
	}
}

function threadLine(page: Page, summary: MailThreadSummary, ctx: ListRenderContext): HTMLElement {
	const sent = page.ui.tab === "sent";
	const inTrash = page.ui.tab === "trash" || Boolean(summary.trashedAt);
	const inArchived = !inTrash && (page.ui.tab === "archived" || Boolean(summary.archivedAt));
	const writable = canWrite(page);
	const starred = summary.starred === true;
	const agentId = summary.handledBy?.staffAgentId;
	const agent = agentName(page, agentId, summary.handledBy?.name);
	const member = summary.sentBy;
	const sender = member ? memberLabel(page, member, ctx.membersById) : agent;
	const isNew = summary.state === "new";
	const unread = summary.unread && !sent;
	const who = summary.account
		? h("span", { class: "mailbox-who" }, icon("lock"), h("span", null, t("Account mail")))
		: h(
				"span",
				{ class: "mailbox-who" },
				sent ? h("span", { class: "mailbox-to-label" }, t("To:")) : null,
				outside(partyText(summary)),
				summary.direction === "sent" && !sent && (member || summary.handledBy)
					? h("span", { class: "mailbox-by" }, `, ${sender}`)
					: null,
				summary.messages > 1 ? h("span", { class: "mailbox-n" }, String(summary.messages)) : null,
				summary.senderUnchecked ? uncheckedMark() : null,
			);
	const line = summary.account
		? h(
				"span",
				{ class: "mailbox-line" },
				h("span", { class: "mailbox-subject" }, accountSite(summary.account)),
				h("span", { class: "mailbox-snippet" }, dash(), accountUse(page, summary.account)),
			)
		: h(
				"span",
				{ class: "mailbox-line" },
				isNew && !sent ? h("span", { class: "mailbox-state is-new" }, t("New")) : null,
				outside(summary.subject || t("(no subject)"), "span", "mailbox-subject"),
				summary.snippet
					? summary.direction === "sent"
						? h("span", { class: "mailbox-snippet" }, dash(), `${sender}: `, outside(summary.snippet))
						: h("span", { class: "mailbox-snippet" }, dash(), outside(summary.snippet))
					: null,
			);
	return h(
		"li",
		{
			class: `mailbox-row${unread ? " is-unread" : ""}${writable ? " has-tools" : ""}`,
			onclick: wholeLine(() => openThread(page, summary.thread)),
		},
		writable
			? h(
					"button",
					{
						type: "button",
						class: `mailbox-star${starred ? " is-starred" : ""}`,
						"aria-label": starred ? t("Remove star") : t("Star"),
						"aria-pressed": String(starred),
						title: starred ? t("Remove star") : t("Star"),
						onclick: (event: MouseEvent) => {
							event.stopPropagation();
							void runThreadAction(page, summary.thread, starred ? "unstar" : "star");
						},
					},
					icon("star"),
				)
			: null,
		h(
			"button",
			{
				type: "button",
				class: "mailbox-open",
				"data-focus-key": `row:${summary.thread}`,
				onclick: () => openThread(page, summary.thread),
			},
			h("span", { class: "mailbox-dot", "aria-hidden": "true" }),
			unread ? h("span", { class: "visually-hidden" }, t("Unread")) : null,
			who,
			line,
		),
		writable
			? h(
					"span",
					{ class: "mailbox-row-tools" },
					inArchived
						? h(
								"button",
								{
									type: "button",
									class: "mailbox-icon",
									"aria-label": t("Move back to Inbox"),
									title: t("Move back to Inbox"),
									onclick: (event: MouseEvent) => {
										event.stopPropagation();
										void runThreadAction(page, summary.thread, "unarchive");
									},
								},
								icon("restore"),
							)
						: null,
					h(
						"button",
						{
							type: "button",
							class: "mailbox-icon",
							"aria-label": inTrash ? t("Restore to Inbox") : t("Move to Trash"),
							title: inTrash ? t("Restore to Inbox") : t("Move to Trash"),
							onclick: (event: MouseEvent) => {
								event.stopPropagation();
								void runThreadAction(page, summary.thread, inTrash ? "restore" : "trash");
							},
						},
						icon(inTrash ? "restore" : "trash"),
					),
				)
			: null,
		h("span", { class: "mailbox-actions" }),
		member
			? h(
					"span",
					{
						class: "mailbox-handler",
						title:
							member.userId === page.company.userId
								? t("You sent it")
								: t("{name} sent it", { name: memberName(page, member, ctx.membersById) }),
					},
					memberFace(page, member, ctx.membersById),
				)
			: agentId
				? h(
						"span",
						{
							class: `mailbox-handler${isNew ? " is-new" : ""}`,
							title: isNew
								? t("{name} hasn't handled it yet", { name: agent })
								: t("{name} handles it", { name: agent }),
						},
						figure(page, agentId, summary.handledBy?.name, 26),
					)
				: h("span", { class: "mailbox-handler" }),
		h("time", { class: "mailbox-time", datetime: summary.lastAt }, when(summary.lastAt, ctx)),
	);
}

function answerButtons(
	page: Page,
	thread: string | undefined,
	reviewId: string,
	sessionId: string | undefined,
	files: { readonly see?: HTMLElement | null; readonly shown?: readonly string[] } = {},
): (HTMLElement | null)[] {
	const mail = page.company.store.get().mail;
	const given = mail?.answers[reviewId];
	if (!sessionId || !canWrite(page)) return [];
	const pending = given?.pending === true;
	const answer = (choice: "allow_once" | "deny") => () =>
		void CompanyMail.of(page.company)?.answer(
			thread,
			sessionId,
			reviewId,
			choice,
			choice === "allow_once" ? files.shown : undefined,
		);
	return [
		h(
			"button",
			{
				type: "button",
				class: "mailbox-text is-quiet",
				disabled: pending,
				"data-focus-key": `deny:${reviewId}`,
				onclick: answer("deny"),
			},
			t("Don't send"),
		),
		files.see === undefined
			? h(
					"button",
					{
						type: "button",
						class: "mailbox-text is-send",
						disabled: pending,
						"data-focus-key": `send:${reviewId}`,
						onclick: answer("allow_once"),
					},
					t("Send"),
				)
			: files.see,
	];
}

function agentHref(page: Page, agentId: string | undefined): string | null {
	const agent = activeAgent(page, agentId);
	if (!agent) return null;
	return agent.id === page.company.cofounderId() ? `#/c/${page.profileId}` : `#/c/${page.profileId}/staff/${agent.id}`;
}

function answerError(page: Page, reviewId: string, agentId: string | undefined, given?: string): HTMLElement | null {
	const answer = page.company.store.get().mail?.answers[reviewId];
	if (!answer?.error) return null;
	const name = agentName(page, agentId, given);
	const href = agentHref(page, agentId);
	return h(
		"p",
		{ class: "mailbox-error", role: "alert" },
		answer.needsAccount && href
			? t("This answer needs your model account. Answer it in {name}'s thread, where you can choose one.", { name })
			: answer.error,
		answer.needsAccount && href ? h("a", { href }, ` ${t("Open {name}'s thread", { name })}`) : null,
	);
}

function waitingLine(
	page: Page,
	item: MailWaitingItem,
	summary: MailThreadSummary | undefined,
	ctx: ListRenderContext,
): HTMLElement {
	const agentId = item.staffAgent?.staffAgentId;
	const agent = agentName(page, agentId, item.staffAgent?.name);
	const answered = page.company.store.get().mail?.answers[item.reviewId]?.answered !== undefined;
	const to = summary ? partyText(summary) : (item.to[0] ?? t("New email"));
	const href = agentHref(page, agentId);
	const recipients = [
		item.to.length ? t("to {who}", { who: item.to.join(", ") }) : null,
		item.cc.length ? t("cc {who}", { who: item.cc.join(", ") }) : null,
	]
		.filter((part): part is string => part !== null)
		.join(" · ");
	const content = [
		h("span", { class: "mailbox-dot", "aria-hidden": "true" }),
		h(
			"span",
			{ class: "mailbox-who" },
			summary ? outside(to) : h("span", null, to),
			summary && summary.messages > 1 ? h("span", { class: "mailbox-n" }, String(summary.messages)) : null,
		),
		h(
			"span",
			{ class: "mailbox-line" },
			h("span", { class: "mailbox-state is-waiting" }, t("Waiting for you")),
			item.files
				? h(
						"span",
						{ class: "mailbox-state is-files" },
						t(item.files === 1 ? "{count} file" : "{count} files", { count: String(item.files) }),
					)
				: null,
			recipients ? h("span", { class: "mailbox-recipients", title: recipients }, recipients) : null,
			h("span", { class: "mailbox-subject" }, item.subject || summary?.subject || t("(no subject)")),
			item.snippet ? h("span", { class: "mailbox-snippet" }, dash(), `${agent}: ${item.snippet}`) : null,
		),
	];
	const thread = item.thread;
	const seeFiles = !item.files
		? undefined
		: thread
			? h(
					"button",
					{
						type: "button",
						class: "mailbox-text is-send",
						"data-focus-key": `files:${item.reviewId}`,
						onclick: () => openThread(page, thread),
					},
					t("See files"),
				)
			: href
				? h(
						"a",
						{ class: "mailbox-text is-send", href, "data-focus-key": `files:${item.reviewId}` },
						t("See files"),
					)
				: null;
	return h(
		"li",
		{
			class: `mailbox-row is-waiting${answered ? " is-leaving" : ""}`,
			onclick: thread ? wholeLine(() => openThread(page, thread)) : null,
		},
		thread
			? h(
					"button",
					{
						type: "button",
						class: "mailbox-open",
						"data-focus-key": `row:${item.reviewId}`,
						onclick: () => openThread(page, thread),
					},
					...content,
				)
			: href
				? h(
						"a",
						{
							class: "mailbox-open",
							href,
							title: t("Open {name}'s thread", { name: agent }),
							"data-focus-key": `row:${item.reviewId}`,
						},
						...content,
					)
				: h("span", { class: "mailbox-open" }, ...content),
		h(
			"span",
			{ class: "mailbox-actions" },
			...answerButtons(page, thread, item.reviewId, item.sessionId, { see: seeFiles }),
		),
		h(
			"span",
			{ class: "mailbox-handler", title: t("{name} wants to send this", { name: agent }) },
			figure(page, agentId, item.staffAgent?.name, 26),
		),
		h("time", { class: "mailbox-time", datetime: item.createdAt }, when(item.createdAt, ctx)),
		answerError(page, item.reviewId, agentId, item.staffAgent?.name),
	);
}

const messageKey = (thread: string, message: MailMessage) => `${thread}:${message.kind}:${message.id}`;

function initials(name: string): string {
	return [...name.trim().split(/\s+/)]
		.map((part) => [...part][0] ?? "")
		.slice(0, 2)
		.join("")
		.toLocaleUpperCase(presentationLocale());
}

function threadEnvKey(page: Page): string {
	return JSON.stringify([
		page.profileId,
		controllerKey(page.company),
		page.company.userId,
		presentationLocale(),
		presentationTimeZone(),
		new Date().toDateString(),
		page.ui.tab,
		page.ui.open,
		canWrite(page),
	]);
}

function threadChrome(page: Page, thread: string, summary: MailThreadSummary | undefined): [HTMLElement, HTMLElement] {
	const { ui } = page;
	const handler = summary?.handledBy?.staffAgentId;
	const account = summary?.account;
	const title = account
		? h("h1", null, `${t("Account mail")} · ${accountSite(account)}`)
		: outside(summary?.subject || t("(no subject)"), "h1");
	const backLabel =
		ui.tab === "sent"
			? t("Back to Sent")
			: ui.tab === "starred"
				? t("Back to Starred")
				: ui.tab === "archived"
					? t("Back to Archived")
					: ui.tab === "trash"
						? t("Back to Trash")
						: t("Back to Inbox");
	const back = h(
		"button",
		{
			type: "button",
			class: "mailbox-icon",
			"aria-label": backLabel,
			"data-focus-key": "back",
			onclick: () => {
				ui.open = null;
				ui.blockedLink = null;
				page.redraw(`row:${thread}`);
			},
		},
		icon("back"),
	);
	const read = page.company.store.get().mail?.threads[thread];
	const readyThread = read?.status === "ready" ? read.thread : undefined;
	const starred = readyThread?.starred ?? summary?.starred ?? false;
	const trashed = Boolean(readyThread?.trashedAt ?? summary?.trashedAt);
	const archived = Boolean(readyThread?.archivedAt ?? summary?.archivedAt);
	const senderBlocked = readyThread?.senderBlocked === true;
	const unsubscribe = !account ? readyThread?.unsubscribe : undefined;
	const browserUnsubscribeUrl =
		ui.unsubscribeLinks[thread] ?? (unsubscribe?.status === "browser_required" ? unsubscribe.webUrl : undefined);
	const receivedFromAddress = [...(readyThread?.messages ?? [])]
		.reverse()
		.find((message) => message.kind === "received" && message.fromAddress)?.fromAddress;
	const senderAddress = !account
		? (receivedFromAddress ?? (summary?.direction === "received" ? summary.fromAddress : undefined))
		: undefined;
	const actingHere = ui.acting !== null;
	const toolbarActions =
		canWrite(page) && (readyThread || summary)
			? h(
					"div",
					{ class: "mailbox-toolbar-actions" },
					h(
						"button",
						{
							type: "button",
							class: `mailbox-icon mailbox-star${starred ? " is-starred" : ""}`,
							"aria-label": starred ? t("Remove star") : t("Star"),
							"aria-pressed": String(starred),
							title: starred ? t("Remove star") : t("Star"),
							onclick: () => void runThreadAction(page, thread, starred ? "unstar" : "star"),
						},
						icon("star"),
					),
					!trashed
						? h(
								"button",
								{
									type: "button",
									class: "mailbox-icon",
									"aria-label": archived ? t("Move back to Inbox") : t("Archive"),
									title: archived ? t("Move back to Inbox") : t("Archive"),
									onclick: () =>
										void runThreadAction(page, thread, archived ? "unarchive" : "archive", {
											closeAfter: !archived,
										}),
								},
								icon(archived ? "restore" : "archive"),
							)
						: null,
					h(
						"button",
						{
							type: "button",
							class: "mailbox-icon",
							"aria-label": trashed ? t("Restore to Inbox") : t("Move to Trash"),
							title: trashed ? t("Restore to Inbox") : t("Move to Trash"),
							onclick: () =>
								void runThreadAction(page, thread, trashed ? "restore" : "trash", { closeAfter: !trashed }),
						},
						icon(trashed ? "restore" : "trash"),
					),
					browserUnsubscribeUrl
						? h(
								"a",
								{
									href: browserUnsubscribeUrl,
									target: "_blank",
									rel: "noopener noreferrer",
									class: "mailbox-text",
									title: t("Opens the sender's unsubscribe page"),
								},
								icon("external"),
								t("Open unsubscribe page"),
							)
						: unsubscribe
							? unsubscribe.status === "queued" || unsubscribe.status === "succeeded"
								? h("span", { class: "mailbox-unsubscribe-status" }, t("Unsubscribed"))
								: unsubscribe.oneClick || unsubscribe.mailto
									? h(
											"button",
											{
												type: "button",
												class: "mailbox-text",
												disabled: actingHere,
												onclick: () => void runUnsubscribe(page, thread, unsubscribe.deliveryId),
											},
											icon("unsubscribe"),
											ui.acting === `unsub:${thread}` ? t("Unsubscribing…") : t("Unsubscribe"),
										)
									: unsubscribe.webUrl
										? h(
												"a",
												{
													href: unsubscribe.webUrl,
													target: "_blank",
													rel: "noopener noreferrer",
													class: "mailbox-text",
													title: t("Opens the sender's unsubscribe page"),
												},
												icon("unsubscribe"),
												t("Unsubscribe"),
											)
										: null
							: null,
					senderAddress
						? h(
								"button",
								{
									type: "button",
									class: "mailbox-text is-quiet",
									disabled: actingHere,
									title: senderBlocked ? t("Unblock sender") : t("Block {sender}", { sender: senderAddress }),
									onclick: () =>
										void runBlockSender(
											page,
											senderAddress,
											!senderBlocked,
											senderBlocked ? undefined : thread,
										),
								},
								icon("ban"),
								senderBlocked ? t("Unblock sender") : t("Block sender"),
							)
						: null,
				)
			: null;
	return [
		h(
			"div",
			{ class: "mailbox-toolbar" },
			h("div", { class: "mailbox-toolbar-group" }, back, toolbarActions),
			handler
				? h(
						"span",
						{ class: "mailbox-handled" },
						figure(page, handler, summary?.handledBy?.name, 24),
						t("{name} handles it", { name: agentName(page, handler, summary?.handledBy?.name) }),
					)
				: null,
		),
		h(
			"header",
			{ class: "mailbox-thread-head" },
			title,
			summary ? h("span", { class: "mailbox-label" }, summary.address) : null,
		),
	];
}

function olderMessagesBar(page: Page, thread: string, older: "idle" | "loading" | "error"): HTMLElement {
	const loading = older === "loading";
	return h(
		"div",
		{ class: "mailbox-older" },
		older === "error" ? h("p", { role: "alert" }, t("Older messages can't be read.")) : null,
		h(
			"button",
			{
				type: "button",
				class: "mailbox-text",
				disabled: loading,
				"aria-busy": loading ? "true" : null,
				"data-focus-key": "older-messages",
				onclick: () => CompanyMail.of(page.company)?.olderMessages(thread),
			},
			loading ? t("Reading older messages") : t("Show older messages"),
		),
	);
}

function threadView(page: Page, thread: string, usedFrames: Set<string>, usedTexts: Set<string>): HTMLElement {
	const { company } = page;
	const read = company.store.get().mail?.threads[thread];
	const summary = mailSummary(company, thread);
	const parts: (HTMLElement | null)[] = [...threadChrome(page, thread, summary)];
	if (read === undefined) parts.push(spinner(t("Reading the email")));
	else if (read.status === "gone")
		parts.push(h("p", { class: "mailbox-none" }, t("This email thread is no longer here.")));
	else if (read.status === "error")
		parts.push(
			notice(
				"danger",
				h("p", null, read.error),
				h(
					"button",
					{ type: "button", class: "mailbox-text", onclick: () => CompanyMail.of(company)?.retryThread(thread) },
					t("Try again"),
				),
			),
		);
	else {
		const shown = read.thread;
		if (shown.more) parts.push(olderMessagesBar(page, thread, read.older));
		const last = shown.messages.at(-1);
		parts.push(
			h(
				"ol",
				{ class: "mailbox-messages" },
				...shown.messages.map((message) =>
					messageItem(page, thread, message, message === last, summary, usedFrames, usedTexts),
				),
			),
			...shown.waiting.map((send) => draftItem(page, thread, send)),
			replyArea(page, thread, summary, last),
		);
	}
	return h("div", { class: "mailbox-thread", "data-thread": thread, "data-patch-env": threadEnvKey(page) }, ...parts);
}

interface MessageRenderState {
	readonly key: string;
	readonly open: boolean;
	readonly message: MailMessage;
	readonly address: string | null;
	readonly staff: readonly HostedStaffAgent[];
	readonly members: readonly { readonly userId: string; readonly displayName: string | null }[] | undefined;
	readonly blockedHref: string | null;
	readonly hasHtmlFrame: boolean;
}

const messageStates = new WeakMap<HTMLLIElement, MessageRenderState>();

interface ThreadPatchState {
	sideKey: string;
	chromeKey: string;
	olderKey: string;
	waitingKey: string;
	replyKey: string;
	writeKey: string;
	toastKey: number | null;
}

const threadPatchStates = new WeakMap<HTMLElement, ThreadPatchState>();

function computeThreadPatchState(
	page: Page,
	thread: string,
	summary: MailThreadSummary | undefined,
	read: {
		readonly thread: {
			readonly more: boolean;
			readonly waiting: readonly MailWaitingSend[];
			readonly messages: readonly MailMessage[];
			readonly starred?: boolean;
			readonly trashedAt?: string | null;
			readonly archivedAt?: string | null;
			readonly senderBlocked?: boolean;
			readonly unsubscribe?: unknown;
		};
		readonly older: "idle" | "loading" | "error";
	},
): ThreadPatchState {
	const { ui, company } = page;
	const state = company.store.get();
	const mail = state.mail;
	const last = read.thread.messages.at(-1);
	const reply = ui.replies[thread];
	const writing = ui.writing && canWrite(page);
	return {
		sideKey: JSON.stringify([ui.tab, waitingItems(page).length, canWrite(page), (mail?.addresses.length ?? 0) > 0]),
		chromeKey: JSON.stringify([
			objectId(summary),
			read.thread.starred ?? false,
			read.thread.trashedAt ?? null,
			read.thread.archivedAt ?? null,
			read.thread.senderBlocked === true,
			objectId(read.thread.unsubscribe as object | undefined),
			ui.unsubscribeLinks[thread] ?? null,
			ui.acting,
			objectId(state.staff),
		]),
		olderKey: JSON.stringify([read.thread.more, read.older]),
		waitingKey: JSON.stringify([
			objectId(read.thread.waiting),
			objectId(mail?.answers),
			objectId(state.staff),
			canWrite(page),
		]),
		replyKey: JSON.stringify([
			canWrite(page),
			objectId(summary),
			objectId(last),
			reply ? [objectId(reply), reply.kind, reply.writer, reply.from, reply.error] : null,
			ui.busy,
			objectId(state.staff),
			objectId(state.team?.members),
		]),
		writeKey: JSON.stringify([
			writing,
			writing ? [objectId(ui.write), ui.write.writer, ui.write.from, ui.write.error] : null,
			ui.busy,
			objectId(mail?.addresses),
			objectId(state.staff),
			objectId(state.team?.members),
		]),
		toastKey: ui.toast?.id ?? null,
	};
}

function messageStateOf(
	page: Page,
	thread: string,
	message: MailMessage,
	newest: boolean,
	summary: MailThreadSummary | undefined,
): MessageRenderState {
	const { ui, company } = page;
	const key = messageKey(thread, message);
	const open = ui.expanded[key] ?? newest;
	const blockedHref = ui.blockedLink?.message === key ? ui.blockedLink.href : null;
	const state = company.store.get();
	return {
		key,
		open,
		message,
		address: summary?.address ?? null,
		staff: state.staff,
		members: state.team?.members,
		blockedHref,
		hasHtmlFrame: open && message.kind === "received" && !message.account && Boolean(message.html),
	};
}

function sameMessageBase(prev: MessageRenderState, next: MessageRenderState): boolean {
	return (
		prev.key === next.key &&
		prev.open === next.open &&
		prev.message === next.message &&
		prev.address === next.address &&
		prev.staff === next.staff &&
		prev.members === next.members
	);
}

function htmlBars(page: Page, key: string): HTMLElement[] {
	const { ui } = page;
	const blocked = ui.blockedLink?.message === key ? ui.blockedLink : null;
	if (!blocked) return [];
	return [
		h(
			"div",
			{ class: "mailbox-html-bar" },
			h(
				"a",
				{
					class: "mailbox-text",
					href: blocked.href,
					target: "_blank",
					rel: "noopener noreferrer",
					onclick: () => {
						ui.blockedLink = null;
						page.redraw();
					},
				},
				t("Open link"),
			),
			h("span", { class: "mailbox-muted mailbox-link-url" }, blocked.href),
		),
	];
}

function patchOpenThread(container: HTMLElement, page: Page, key: string, targetFocus: string | undefined): boolean {
	const root = container.firstElementChild;
	if (!(root instanceof HTMLElement) || !root.matches(".mailbox")) return false;
	if (root.dataset.interface !== page.name || root.dataset.profile !== page.profileId) return false;
	const { ui, company } = page;
	if (ui.open === null || ui.letter !== null) return false;
	const mail = company.store.get().mail;
	if (!mail || !mailShown(mail)) return false;
	const read = mail.threads[ui.open];
	if (!read || read.status !== "ready") return false;
	const threadEl = root.querySelector<HTMLElement>(".mailbox-thread");
	if (!threadEl || threadEl.dataset.thread !== ui.open || threadEl.dataset.patchEnv !== threadEnvKey(page))
		return false;
	const listEl = threadEl.querySelector<HTMLOListElement>(".mailbox-messages");
	if (!listEl) return false;

	const summary = mailSummary(company, ui.open);
	const prevState = threadPatchStates.get(root);
	const nextState = computeThreadPatchState(page, ui.open, summary, read);

	const active = document.activeElement;
	const focused = active instanceof HTMLElement && container.contains(active) ? active : null;
	const focusKey = focused?.dataset.focusKey;
	const caret =
		active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
			? ([active.selectionStart, active.selectionEnd] as const)
			: undefined;
	const savedScrolls = new Map(
		[...root.querySelectorAll<HTMLElement>("[data-scroll-key]")].map((each) => [
			each.dataset.scrollKey,
			each.scrollTop,
		]),
	);

	root.classList.add("is-settled");
	const writing = ui.writing && canWrite(page);
	root.classList.toggle("is-writing", writing);

	if (!prevState || prevState.sideKey !== nextState.sideKey) {
		const oldSide = root.querySelector(":scope > .mailbox-frame > .mailbox-side");
		oldSide?.replaceWith(side(page));
	}

	const mainEl = root.querySelector<HTMLElement>(":scope > .mailbox-frame > .mailbox-main");
	const scrollEl = mainEl?.querySelector<HTMLElement>(":scope > .mailbox-scroll");
	if (mainEl && scrollEl) {
		const oldNotice = mainEl.querySelector(":scope > .notice");
		if (ui.error) {
			if (oldNotice?.textContent !== ui.error) {
				const nextNotice = notice("danger", ui.error);
				if (oldNotice) oldNotice.replaceWith(nextNotice);
				else scrollEl.before(nextNotice);
			}
		} else {
			oldNotice?.remove();
		}
	}

	if (!prevState || prevState.chromeKey !== nextState.chromeKey) {
		const [nextToolbar, nextHead] = threadChrome(page, ui.open, summary);
		threadEl.querySelector(":scope > .mailbox-toolbar")?.replaceWith(nextToolbar);
		threadEl.querySelector(":scope > .mailbox-thread-head")?.replaceWith(nextHead);
	}

	if (!prevState || prevState.olderKey !== nextState.olderKey) {
		const oldOlder = threadEl.querySelector(":scope > .mailbox-older");
		if (read.thread.more) {
			const nextOlder = olderMessagesBar(page, ui.open, read.older);
			if (oldOlder) oldOlder.replaceWith(nextOlder);
			else listEl.before(nextOlder);
		} else {
			oldOlder?.remove();
		}
	}

	const existingFrames = mailFrames.get(ui);
	const existingByKey = new Map<string, HTMLLIElement>();
	for (const child of [...listEl.children]) {
		if (child instanceof HTMLLIElement && child.dataset.messageKey) {
			existingByKey.set(child.dataset.messageKey, child);
		}
	}
	const usedFrames = new Set<string>();
	const usedTexts = new Set<string>();
	const last = read.thread.messages.at(-1);
	const desired: HTMLLIElement[] = [];
	for (const message of read.thread.messages) {
		const newest = message === last;
		const nextMsg = messageStateOf(page, ui.open, message, newest, summary);
		const existing = existingByKey.get(nextMsg.key);
		const prevMsg = existing ? messageStates.get(existing) : undefined;
		if (existing && prevMsg && sameMessageBase(prevMsg, nextMsg) && prevMsg.blockedHref === nextMsg.blockedHref) {
			if (nextMsg.open && message.kind === "received" && message.html) {
				const frameEntry = existingFrames?.get(nextMsg.key);
				if (frameEntry && frameEntry.html === message.html) {
					frameEntry.page = page;
					usedFrames.add(nextMsg.key);
				}
			}
			if (!nextMsg.open && message.kind === "received" && message.html && !message.text?.trim()) {
				usedTexts.add(nextMsg.key);
			}
			desired.push(existing);
			continue;
		}
		if (
			existing &&
			prevMsg &&
			sameMessageBase(prevMsg, nextMsg) &&
			prevMsg.hasHtmlFrame &&
			nextMsg.hasHtmlFrame &&
			message.kind === "received" &&
			message.html
		) {
			const frameEntry = mailFrameFor(page, nextMsg.key, message.html, usedFrames);
			const barsHost = existing.querySelector<HTMLElement>(".mailbox-html-bars");
			if (frameEntry && barsHost && existing.contains(frameEntry.frame.frame)) {
				replace(barsHost, ...htmlBars(page, nextMsg.key));
				messageStates.set(existing, nextMsg);
				desired.push(existing);
				continue;
			}
		}
		desired.push(messageItem(page, ui.open, message, newest, summary, usedFrames, usedTexts) as HTMLLIElement);
	}
	const desiredSet = new Set<Element>(desired);
	for (const child of [...listEl.children]) {
		if (!desiredSet.has(child)) child.remove();
	}
	let nextSibling: HTMLLIElement | null = null;
	for (let index = desired.length - 1; index >= 0; index -= 1) {
		const node = desired[index]!;
		if (node.parentElement !== listEl || node.nextElementSibling !== nextSibling) {
			if (nextSibling) nextSibling.before(node);
			else listEl.append(node);
		}
		nextSibling = node;
	}

	const waitingChanged = !prevState || prevState.waitingKey !== nextState.waitingKey;
	const replyChanged = !prevState || prevState.replyKey !== nextState.replyKey;
	if (waitingChanged) {
		for (const draft of [...threadEl.querySelectorAll(":scope > .mailbox-draft")]) draft.remove();
		const anchor = threadEl.querySelector(":scope > .mailbox-reply, :scope > .mailbox-answers");
		for (const send of read.thread.waiting) {
			const node = draftItem(page, ui.open, send);
			if (anchor) anchor.before(node);
			else threadEl.append(node);
		}
	}
	if (replyChanged) {
		const existingReply = threadEl.querySelector(":scope > .mailbox-reply, :scope > .mailbox-answers");
		const hadReply = existingReply?.matches(".mailbox-reply") === true;
		const nextReply = replyArea(page, ui.open, summary, last);
		if (nextReply) {
			if (hadReply && nextReply.matches(".mailbox-reply")) nextReply.classList.add("is-settled");
			if (existingReply) existingReply.replaceWith(nextReply);
			else threadEl.append(nextReply);
		} else {
			existingReply?.remove();
		}
	}

	if (!prevState || prevState.writeKey !== nextState.writeKey) {
		const oldWrite = root.querySelector(":scope > .mailbox-write-panel");
		if (writing) {
			const nextWrite = writePanel(page);
			if (oldWrite) {
				nextWrite.classList.add("is-settled");
				oldWrite.replaceWith(nextWrite);
			} else {
				const oldToastNode = root.querySelector(":scope > .mailbox-toast");
				if (oldToastNode) oldToastNode.before(nextWrite);
				else root.append(nextWrite);
			}
		} else {
			oldWrite?.remove();
		}
	}

	if (!prevState || prevState.toastKey !== nextState.toastKey) {
		const oldToast = root.querySelector(":scope > .mailbox-toast");
		if (ui.toast) {
			const nextToast = toast(page, ui.toast);
			if (oldToast?.textContent === nextToast.textContent) nextToast.classList.add("is-settled");
			if (oldToast) oldToast.replaceWith(nextToast);
			else root.append(nextToast);
		} else {
			oldToast?.remove();
		}
	}

	threadPatchStates.set(root, nextState);
	pruneMailCaches(ui, usedFrames, usedTexts);
	shownKey(container, key);

	const findControl = (named: string | undefined) =>
		named === undefined
			? undefined
			: [...container.querySelectorAll<HTMLElement>("[data-focus-key]")].find(
					(each) => each.dataset.focusKey === named,
				);
	const again = findControl(targetFocus) ?? (focused && !focused.isConnected ? findControl(focusKey) : undefined);
	if (again) {
		again.focus({ preventScroll: true });
		const field = again instanceof HTMLInputElement || again instanceof HTMLTextAreaElement ? again : undefined;
		if (field && again.dataset.focusKey === focusKey && caret && field === document.activeElement) {
			field.setSelectionRange(caret[0], caret[1]);
		}
	}
	for (const each of root.querySelectorAll<HTMLElement>("[data-scroll-key]")) {
		const top = savedScrolls.get(each.dataset.scrollKey);
		if (top !== undefined) each.scrollTop = top;
	}
	return true;
}

function openMailLink(page: Page, key: string, href: string): void {
	const { ui } = page;
	let parsed: URL;
	try {
		parsed = new URL(href);
	} catch {
		return;
	}
	if (parsed.protocol === "mailto:") {
		if (!canWrite(page) || (page.company.store.get().mail?.addresses.length ?? 0) === 0) return;
		let decoded: string;
		try {
			decoded = decodeURIComponent(parsed.pathname);
		} catch {
			return;
		}
		const addresses = decoded
			.split(",")
			.map((part) => part.trim())
			.filter(isAddress);
		if (!addresses.length) return;
		const subject =
			parsed.searchParams
				.get("subject")
				?.replace(/[\p{Cc}\s]+/gu, " ")
				.trim()
				.slice(0, 200) ?? "";
		const body = parsed.searchParams.get("body")?.slice(0, 20_000) ?? "";
		const emptyDraft = !ui.busy && isMailDraftEmpty(ui.write);
		if (emptyDraft) {
			ui.write = {
				...newDraft(),
				to: { chips: [...new Set(addresses)].slice(0, MOST_RECIPIENTS), typed: "" },
				subject,
				text: body,
			};
			ui.writing = true;
			ui.blockedLink = null;
			page.redraw(subject ? "write-text" : "write-subject");
			return;
		}
		ui.writing = true;
		ui.blockedLink = { message: key, href: parsed.href };
		page.redraw("write-to");
		return;
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;
	const tab = window.open(parsed.href, "_blank");
	if (tab) {
		tab.opener = null;
		if (ui.blockedLink?.message === key) {
			ui.blockedLink = null;
			page.redraw();
		}
		return;
	}
	ui.blockedLink = { message: key, href: parsed.href };
	page.redraw();
}

function mailFrameFor(page: Page, key: string, html: string, usedFrames: Set<string>): MailFrameEntry | null {
	const { ui } = page;
	let frames = mailFrames.get(ui);
	if (!frames) {
		frames = new Map();
		mailFrames.set(ui, frames);
	}
	const existing = frames.get(key);
	if (existing && existing.html === html) {
		existing.page = page;
		if (!existing.sanitized.hasContent) return null;
		usedFrames.add(key);
		return existing;
	}
	existing?.frame.dispose();
	frames.delete(key);
	const sanitized = sanitizeMailHtml(html, { allowRemoteImages: true });
	if (!sanitized.hasContent) return null;
	let entry: MailFrameEntry;
	const frame = new MailFrame(sanitized, t("From outside the company"), {
		onOpen: (href) => openMailLink(entry.page, key, href),
		onEscape: () => {
			if (entry.page.ui.writing) {
				entry.page.ui.writing = false;
				entry.page.redraw("write");
			}
		},
	});
	entry = { html, sanitized, frame, page };
	frames.set(key, entry);
	usedFrames.add(key);
	return entry;
}

function senderOf(message: MailMessage): string {
	return [message.fromName, message.fromAddress && message.fromName ? `<${message.fromAddress}>` : message.fromAddress]
		.filter((part): part is string => typeof part === "string" && part !== "")
		.join(" ");
}

function messageItem(
	page: Page,
	thread: string,
	message: MailMessage,
	newest: boolean,
	summary: MailThreadSummary | undefined,
	usedFrames: Set<string>,
	usedTexts: Set<string>,
): HTMLLIElement {
	const { ui } = page;
	const state = messageStateOf(page, thread, message, newest, summary);
	const { key, open } = state;
	const received = message.kind === "received";
	if (received && message.account) {
		const account = message.account;
		const used = account.unknown ? undefined : account.lastUsedBy;
		const item = h(
			"li",
			{ class: "mailbox-message is-account", "data-message-key": key },
			h("span", { class: "mailbox-lock", "aria-hidden": "true" }, icon("lock")),
			h(
				"span",
				null,
				account.unknown
					? t("Account mail (unknown account)")
					: used
						? t("{name} used the account", { name: agentName(page, used) })
						: t("Account mail"),
			),
			h("time", { class: "mailbox-time", datetime: message.at }, when(message.at)),
		);
		messageStates.set(item, state);
		return item;
	}
	const toggle = () => {
		ui.expanded = { ...ui.expanded, [key]: !open };
		page.redraw(`message:${key}`);
	};
	const member = received ? undefined : message.member;
	const agentId = received ? undefined : message.staffAgent?.staffAgentId;
	const agent = received ? "" : agentName(page, agentId, message.staffAgent?.name);
	const sender = senderOf(message);
	const name = received
		? message.fromName || message.fromAddress || t("Unknown sender")
		: member
			? memberLabel(page, member)
			: agent || sender;
	const avatar = received
		? h("span", { class: "mailbox-initials", "aria-hidden": "true" }, initials(name) || "?")
		: member
			? memberFace(page, member)
			: figure(page, agentId, message.staffAgent?.name, 40);
	const text = message.text ?? "";
	const html = received ? (message.html ?? "") : "";
	if (!open) {
		const flatSource = text.trim() ? text : html ? cachedHtmlText(ui, key, html, usedTexts) : "";
		const flat = flatSource.replace(/\s+/g, " ").trim();
		const item = h(
			"li",
			{ class: "mailbox-message is-folded", "data-message-key": key },
			h(
				"button",
				{
					type: "button",
					class: "mailbox-fold",
					"aria-expanded": "false",
					"data-focus-key": `message:${key}`,
					onclick: toggle,
				},
				avatar,
				received ? outside(name, "strong") : h("strong", null, name),
				received && message.senderUnchecked ? uncheckedMark() : null,
				received ? outside(flat, "span", "mailbox-snippet") : h("span", { class: "mailbox-snippet" }, flat),
				h("time", { class: "mailbox-time", datetime: message.at }, when(message.at)),
			),
		);
		messageStates.set(item, state);
		return item;
	}
	const status = received
		? null
		: message.status === "sent"
			? h("span", { class: "mailbox-status" }, t("Sent"))
			: message.status === "failed"
				? h("span", { class: "mailbox-status is-failed" }, t("Not sent"))
				: message.status === "cancelled"
					? h("span", { class: "mailbox-status is-failed" }, t("Cancelled"))
					: h("span", { class: "mailbox-status" }, t("Sending"));
	const htmlEntry = received && html ? mailFrameFor(page, key, html, usedFrames) : null;
	const showHtml = htmlEntry !== null;
	const truncated = showHtml ? received && message.htmlTruncated : received && message.textTruncated;
	const notes = [
		received && message.senderUnchecked
			? t("Sent with a form on a website. Nobody has checked that the address belongs to the sender.")
			: null,
		received && message.automated ? t("Automated email") : null,
		truncated ? t("This email is longer; only its start is shown.") : null,
		message.textCleared ? t("This email's text is no longer kept.") : null,
	].filter((note): note is string => note !== null);
	const files = message.attachments.map((attachment) => attachment.filename).join(", ");
	const to = received ? summary?.address : message.to.join(", ");
	const item = h(
		"li",
		{
			class: "mailbox-message",
			"data-message-key": key,
		},
		avatar,
		h(
			"div",
			{ class: "mailbox-message-body" },
			h(
				"button",
				{
					type: "button",
					class: "mailbox-message-head",
					"aria-expanded": "true",
					"data-focus-key": `message:${key}`,
					onclick: toggle,
				},
				h(
					"span",
					{ class: "mailbox-from" },
					received ? outside(name, "strong") : h("strong", null, name),
					received && message.fromAddress && message.fromName
						? outside(`<${message.fromAddress}>`, "span", "mailbox-muted")
						: null,
					received && message.senderUnchecked ? uncheckedMark() : null,
					received
						? h("span", { class: "mailbox-muted", title: t("From outside the company") }, `· ${t("outside")}`)
						: null,
					to ? h("span", { class: "mailbox-to" }, t("to {who}", { who: to })) : null,
				),
				h("span", { class: "mailbox-when" }, status, h("time", { datetime: message.at }, fmtTime(message.at))),
			),
			notes.length ? h("p", { class: "mailbox-note" }, notes.join(" ")) : null,
			showHtml ? h("div", { class: "mailbox-html-bars" }, ...htmlBars(page, key)) : null,
			showHtml
				? h("div", { class: "mailbox-html-body", title: t("From outside the company") }, htmlEntry.frame.frame)
				: text
					? received
						? outside(text, "p", "mailbox-text-body")
						: h("p", { class: "mailbox-text-body" }, text)
					: null,
			files
				? h("p", { class: "mailbox-files" }, icon("attach"), received ? outside(files) : h("span", null, files))
				: null,
		),
	);
	messageStates.set(item, { ...state, hasHtmlFrame: showHtml });
	return item;
}

const uncheckedMark = () => h("span", { class: "mailbox-state is-unchecked" }, t("Sender not checked"));

function draftItem(page: Page, thread: string, send: MailWaitingSend): HTMLElement {
	const agentId = send.staffAgent?.staffAgentId;
	const agent = agentName(page, agentId, send.staffAgent?.name);
	const given = page.company.store.get().mail?.answers[send.reviewId];
	const shown = send.attachments.flatMap((file) => (file.version ? [file.version] : []));
	const buttons = given?.answered
		? []
		: answerButtons(page, thread, send.reviewId, send.sessionId, shown.length ? { shown } : {});
	return h(
		"div",
		{ class: `mailbox-draft${given?.answered ? " is-leaving" : ""}`, "data-review-id": send.reviewId },
		figure(page, agentId, send.staffAgent?.name, 40),
		h(
			"div",
			{ class: "mailbox-message-body" },
			h(
				"div",
				{ class: "mailbox-draft-head" },
				h("strong", null, t("{name} wants to send this", { name: agent })),
				send.to.length ? h("span", { class: "mailbox-muted" }, t("to {who}", { who: send.to.join(", ") })) : null,
			),
			send.cc.length ? h("p", { class: "mailbox-draft-field" }, t("cc {who}", { who: send.cc.join(", ") })) : null,
			h("p", { class: "mailbox-draft-field is-subject" }, send.subject || t("(no subject)")),
			send.attachments.length ? mailFileList(send.attachments) : null,
			send.text ? h("p", { class: "mailbox-text-body" }, send.text) : null,
			buttons.length
				? h("div", { class: "mailbox-draft-actions" }, ...buttons.reverse())
				: given?.answered
					? null
					: h("p", { class: "mailbox-note" }, t("This send waits for someone who can answer it.")),
			answerError(page, send.reviewId, agentId, send.staffAgent?.name),
		),
	);
}

async function tell(
	page: Page,
	agentId: string,
	note: QuotedText,
	done: string,
	onSent: () => void,
	focus?: readonly [went: string, held: string],
): Promise<void> {
	const { ui } = page;
	const reader = CompanyMail.of(page.company);
	if (!reader || page.company.signal.aborted) return;
	ui.busy = true;
	ui.error = null;
	page.redraw();
	let went = false;
	try {
		const result = await reader.tell(agentId, note);
		ui.busy = false;
		if (page.company.signal.aborted) return;
		onSent();
		went = true;
		if (result.sent) {
			say(page, done, agentId, focus?.[0]);
			return;
		}
		location.hash = result.href;
	} catch (error) {
		ui.busy = false;
		if (page.company.signal.aborted) return;
		ui.error = error instanceof Error ? error.message : String(error);
	}
	page.redraw(focus?.[went ? 0 : 1]);
}

function openLetter(page: Page, folder: string): void {
	page.ui.letter = folder;
	page.ui.open = null;
	page.ui.note = "";
	page.ui.blockedLink = null;
	page.redraw("back");
}

function letterOf(page: Page, folder: string): DigitalPostLetter | undefined {
	return digitalPostOf(page.company.store.get().mail).letters.find((letter) => letter.folder === folder);
}

function letterLine(page: Page, letter: DigitalPostLetter, ctx: ListRenderContext): HTMLElement {
	return h(
		"li",
		{ class: "mailbox-row is-letter", onclick: wholeLine(() => openLetter(page, letter.folder)) },
		h(
			"button",
			{
				type: "button",
				class: "mailbox-open",
				"data-focus-key": `letter:${letter.messageUuid}`,
				onclick: () => openLetter(page, letter.folder),
			},
			h("span", { class: "mailbox-dot", "aria-hidden": "true" }),
			h("span", { class: "mailbox-who" }, outside(letter.sender)),
			h(
				"span",
				{ class: "mailbox-line" },
				letter.legalNotification ? h("span", { class: "mailbox-state is-legal" }, t("Legal effect")) : null,
				outside(letter.title, "span", "mailbox-subject"),
				letter.snippet ? h("span", { class: "mailbox-snippet" }, dash(), outside(letter.snippet)) : null,
			),
		),
		h("span", { class: "mailbox-actions" }),
		h("span", { class: "mailbox-handler mailbox-post", title: t("Digital Post") }, icon("company")),
		h("time", { class: "mailbox-time", datetime: letter.received }, when(letter.received, ctx)),
	);
}

function letterView(page: Page, folder: string): HTMLElement {
	const { company, ui } = page;
	const letter = letterOf(page, folder);
	const read = digitalPostOf(company.store.get().mail).open[folder];
	const back = h(
		"button",
		{
			type: "button",
			class: "mailbox-icon",
			"aria-label": t("Back to Inbox"),
			"data-focus-key": "back",
			onclick: () => {
				ui.letter = null;
				page.redraw(letter ? `letter:${letter.messageUuid}` : undefined);
			},
		},
		icon("back"),
	);
	const flags = letter
		? [
				letter.legalNotification ? t("Legal effect") : null,
				letter.mandatory ? t("Mandatory post") : null,
				letter.replyBy ? t("Reply by {when}", { when: fmtTime(letter.replyBy) }) : null,
				letter.caseId ? t("Case {id}", { id: letter.caseId }) : null,
			].filter((flag): flag is string => flag !== null)
		: [];
	const parts: (HTMLElement | null)[] = [
		h("div", { class: "mailbox-toolbar" }, back),
		h(
			"header",
			{ class: "mailbox-thread-head" },
			letter ? outside(letter.title, "h1") : h("h1", null, t("Digital Post")),
			letter ? h("span", { class: "mailbox-label" }, t("Digital Post")) : null,
		),
		letter
			? h(
					"div",
					{ class: "mailbox-letter-from" },
					h("span", { class: "mailbox-initials", "aria-hidden": "true" }, icon("company")),
					h(
						"span",
						{ class: "mailbox-from" },
						outside(letter.sender, "strong"),
						flags.length ? h("span", { class: "mailbox-flags" }, flags.join(" · ")) : null,
					),
					h("time", { class: "mailbox-when", datetime: letter.received }, fmtTime(letter.received)),
				)
			: null,
	];
	if (read === undefined) parts.push(spinner(t("Reading the letter")));
	else if (read.status === "gone")
		parts.push(h("p", { class: "mailbox-none" }, t("This letter is no longer in the company folder.")));
	else if (read.status === "large")
		parts.push(
			h(
				"p",
				{ class: "mailbox-none" },
				t("This letter is too long to show here. Open its folder to read it and its documents."),
			),
		);
	else if (read.status === "error") parts.push(notice("danger", h("p", null, read.error)));
	else {
		parts.push(
			read.letter.text
				? outside(read.letter.text, "div", "mailbox-letter-text")
				: h("p", { class: "mailbox-muted" }, t("The letter's text is in its documents.")),
		);
		if (read.letter.documents.length)
			parts.push(
				h(
					"ul",
					{ class: "mailbox-documents", "aria-label": t("Documents") },
					...read.letter.documents.map((name) =>
						h(
							"li",
							null,
							h(
								"button",
								{ type: "button", class: "mailbox-text", "data-folder-path": `${folder}/${name}` },
								icon("file"),
								outside(name),
							),
						),
					),
				),
			);
	}
	parts.push(
		h(
			"p",
			{ class: "mailbox-muted mailbox-folder" },
			h(
				"button",
				{ type: "button", class: "mailbox-text is-quiet", "data-folder-path": folder },
				icon("folder"),
				t("Open the letter's folder"),
			),
		),
	);
	return h("div", { class: "mailbox-thread is-letter" }, ...parts);
}

function letterComposer(page: Page, folder: string): HTMLElement | null {
	const { company, ui } = page;
	const letter = letterOf(page, folder);
	if (!canWrite(page) || !letter) return null;
	const cofounder = company.cofounderId();
	const agents = company.store.get().staff.filter((agent) => agent.employmentStatus === "active");
	const agentId =
		ui.letterAgent && agents.some((agent) => agent.id === ui.letterAgent)
			? ui.letterAgent
			: (cofounder ?? agents[0]?.id);
	if (!agentId) return null;
	const agent = agentName(page, agentId);
	const placeholder = t("Tell {name} what to do with this letter", { name: agent });
	const send = async () => {
		const words = ui.note.trim();
		if (!words || ui.busy) return;
		const note: QuotedText = {
			text: `${t("About the Digital Post letter {id} (its folder in {folder} ends with its id): ", {
				id: letter.messageUuid,
				folder: folder.split("/").slice(0, 2).join("/"),
			})}${words}`,
			quotes: [],
		};
		await tell(page, agentId, note, t("{name} has your note", { name: agent }), () => {
			ui.note = "";
		});
	};
	return h(
		"form",
		{
			class: "mailbox-composer",
			onsubmit: (event: Event) => {
				event.preventDefault();
				void send();
			},
		},
		h(
			"select",
			{
				class: "mailbox-agent-pick",
				"aria-label": t("Who the note goes to"),
				disabled: ui.busy,
				onchange: (event: Event) => {
					ui.letterAgent = (event.target as HTMLSelectElement).value;
					page.redraw("note");
				},
			},
			...agents.map((each) => h("option", { value: each.id, selected: each.id === agentId }, each.displayName)),
		),
		h("label", { class: "visually-hidden", for: "mailbox-note" }, placeholder),
		h("input", {
			id: "mailbox-note",
			placeholder,
			value: ui.note,
			disabled: ui.busy,
			autocomplete: "off",
			"data-focus-key": "note",
			oninput: (event: Event) => {
				ui.note = (event.target as HTMLInputElement).value;
			},
		}),
		h(
			"button",
			{
				type: "submit",
				class: "mailbox-icon",
				"aria-label": t("Send to {name}", { name: agent }),
				disabled: ui.busy,
			},
			icon("send"),
		),
	);
}

function digitalPostAddress(page: Page, agents: readonly HostedStaffAgent[]): HTMLElement | null {
	const { company, ui } = page;
	const post = digitalPostOf(company.store.get().mail);
	const connection = post.connection;
	if (!connection?.connected && !post.letters.length) return null;
	const cofounder = company.cofounderId();
	const choosing = ui.changing === "digital-post";
	const standing = !connection?.connected
		? t("Not connected")
		: connection.status === "refused"
			? t("Digital Post refused the key")
			: connection.status === "failed"
				? t("Not reached at the last try")
				: connection.status === "waiting"
					? t("Connecting")
					: connection.fetchedAt
						? t("Checked {when}", { when: when(connection.fetchedAt) })
						: t("Connected");
	return h(
		"li",
		{ class: "mailbox-address is-digital-post" },
		h(
			"div",
			{ class: "mailbox-address-row" },
			h(
				"span",
				{ class: "mailbox-address-name" },
				h("strong", null, icon("company"), t("Digital Post")),
				h("span", { class: "mailbox-muted" }, t("Letters from public authorities")),
			),
			h("span", { class: "mailbox-address-agent mailbox-muted" }, standing),
			h(
				"span",
				{ class: "mailbox-muted" },
				h("strong", { class: "mailbox-week" }, String(post.letters.length)),
				` ${post.letters.length === 1 ? t("letter") : t("letters")}`,
			),
			canWrite(page) && cofounder
				? h(
						"button",
						{
							type: "button",
							class: "mailbox-text is-quiet",
							"aria-expanded": String(choosing),
							"data-focus-key": "change:digital-post",
							onclick: () => {
								ui.changing = choosing ? null : "digital-post";
								page.redraw("change:digital-post");
							},
						},
						t("Choose who reads it"),
					)
				: null,
		),
		choosing && cofounder
			? h(
					"div",
					{ class: "mailbox-picks", role: "group", "aria-label": t("Who should read it?") },
					h("span", { class: "mailbox-muted" }, t("Who should read it?")),
					...agents.map((agent) =>
						h(
							"button",
							{
								type: "button",
								class: "mailbox-pick",
								disabled: ui.busy,
								onclick: () => {
									void tell(
										page,
										cofounder,
										{
											text: t(
												"Please have {name} read the company's Digital Post: a routine that wakes on new letters in digital-post/ (a file change, the whole folder), reads each letter's letter.md and acts on it.",
												{ name: agent.displayName },
											),
											quotes: [],
										},
										t("Asked {cofounder} to have {name} read Digital Post", {
											cofounder: agentName(page, cofounder),
											name: agent.displayName,
										}),
										() => {
											ui.changing = null;
										},
									);
								},
							},
							figure(page, agent.id, agent.displayName, 30),
							agent.displayName,
						),
					),
				)
			: null,
	);
}

const googleMark = () =>
	h("img", { class: "mailbox-google-mark", src: "./assets/provider-gmail.svg", alt: "", width: 16, height: 16 });

const count = formatCount;

let googleReturn: HostedConnectorReturn | undefined;
export function noteGoogleMailReturn(outcome: HostedConnectorReturn | undefined): void {
	googleReturn =
		outcome?.connector === "gmail" && (outcome.signIn.target === undefined || outcome.signIn.target === "mailbox")
			? outcome
			: undefined;
}

const GOOGLE_REFUSALS = [
	"address_taken",
	"wrong_account",
	"declined",
	"expired",
	"not_allowed",
	"browser_mismatch",
	"state_unknown",
] as const;
const OWNERS_ONLY = "Only founders and admins can add, pause or remove them.";

function refusalOf(error: unknown): string | undefined {
	const reason = (error as { reason?: unknown } | undefined)?.reason;
	if (typeof reason === "string") return reason;
	if (!(error instanceof CloudRpcError)) return undefined;
	const said = [error.message, error.details, error.hint].join(" ");
	const matched = GOOGLE_REFUSALS.find((code) => said.includes(code));
	if (matched) return matched;
	if (error.code === "42501") return "not_allowed";
	if (error.code === "54000") return "limit_reached";
	if (error.code === "0A000") return "mail_unavailable";
	return undefined;
}

function refusedAddress(error: unknown): string | undefined {
	const address = (error as { address?: unknown } | undefined)?.address;
	return typeof address === "string" && address ? address : undefined;
}

function googleRefusal(reason: unknown, expected?: string): string {
	switch (reason) {
		case "wrong_account":
			return expected
				? t("Sign in with {address}.", { address: expected })
				: t("Sign in with the Google account this address belongs to.");
		case "not_allowed":
			return t(OWNERS_ONLY);
		case "declined":
			return t("Google was not given access. Nothing was brought in.");
		case "expired":
			return t("The sign-in took too long. Try again.");
		case "browser_mismatch":
			return t("The sign-in was finished in another browser. Start it again here.");
		case "state_unknown":
			return t("This sign-in link is no longer valid. Try again.");
		case "address_taken":
			return t("This address is already brought in by another company.");
		case "limit_reached":
			return t("This company has reached its address limit. Remove an address first.");
		case "connection_unavailable":
			return t("This Google connection can no longer be used here. Sign in with Google instead.");
		case "mail_unavailable":
			return t("Company mail is not set up yet.");
		default:
			return t("Google mail could not be brought in. Try again.");
	}
}

async function readExistingGoogle(page: Page): Promise<void> {
	const views = manageViews.get(page.ui);
	const existing = views?.calls.google?.existing;
	if (!views || !existing) return;
	const kept = views.existingGoogle;
	const reading = ++kept.reading;
	kept.at = Date.now();
	try {
		const list = await existing(page.company.signal);
		if (kept.reading !== reading || page.company.signal.aborted) return;
		const refused = refusedExistingGoogle.get(page.company);
		kept.list = refused ? list.filter((account) => !refused.has(account.secretId)) : list;
	} catch {
		return;
	}
	page.redraw();
}

async function finishGoogle(page: Page): Promise<void> {
	const outcome = googleReturn;
	const views = page.options.manage ? manageOf(page) : null;
	const google = views?.calls.google;
	if (!outcome || !google) return;
	googleReturn = undefined;
	const { company, ui } = page;
	ui.open = null;
	ui.letter = null;
	try {
		if (outcome.connection === "failed") throw Object.assign(new Error("refused"), { reason: outcome.reason });
		await google.finish(outcome, company.signal);
		if (company.signal.aborted) return;
		ui.tab = "inbox";
		ui.google = "closed";
		ui.googleError = null;
	} catch (error) {
		if (company.signal.aborted) return;
		ui.tab = "addresses";
		ui.google = "open";
		ui.googleError = googleRefusal(refusalOf(error), refusedAddress(error));
	}
	page.redraw();
	views.hooks.refresh();
	void readExistingGoogle(page);
	await CompanyMail.of(company)?.reread();
}

async function startGoogle(page: Page, google: GoogleMailboxCalls): Promise<void> {
	const { company, ui } = page;
	ui.google = "starting";
	ui.googleError = null;
	page.redraw("google-sign-in");
	try {
		const url = await google.begin(company.signal);
		if (company.signal.aborted) return;
		google.go(url);
	} catch (error) {
		if (company.signal.aborted) return;
		ui.google = "open";
		ui.googleError = startRefusal(error);
		page.redraw("google-sign-in");
	}
}

async function connectExistingGoogle(page: Page, google: GoogleMailboxCalls, secretId: string): Promise<void> {
	if (!google.connectExisting) return;
	const { company, ui } = page;
	ui.googleLinking = secretId;
	ui.googleError = null;
	page.redraw(`google-existing:${secretId}`);
	try {
		await google.connectExisting(secretId, company.signal);
		if (company.signal.aborted) return;
		ui.googleLinking = null;
		ui.google = "closed";
		ui.googleError = null;
		ui.tab = "inbox";
		ui.open = null;
		ui.letter = null;
		page.redraw();
		manageViews.get(ui)?.hooks.refresh();
		void readExistingGoogle(page);
		await CompanyMail.of(company)?.reread();
	} catch (error) {
		if (company.signal.aborted) return;
		ui.googleLinking = null;
		const reason =
			refusalOf(error) ??
			(error instanceof CloudRpcError && error.code === "22023" ? "connection_unavailable" : undefined);
		ui.googleError = googleRefusal(reason, refusedAddress(error));
		if (reason === "connection_unavailable") {
			refusedGoogleSet(company).add(secretId);
			const kept = manageViews.get(ui)?.existingGoogle;
			if (kept?.list) kept.list = kept.list.filter((account) => account.secretId !== secretId);
			ui.google = "open";
			page.redraw("google-sign-in");
			return;
		}
		page.redraw(`google-existing:${secretId}`);
	}
}

function startRefusal(error: unknown): string {
	const reason = refusalOf(error);
	if (reason === "not_allowed" || reason === "limit_reached" || reason === "mail_unavailable") {
		return googleRefusal(reason);
	}
	return t("The sign-in at Google could not be started. Try again.");
}

function addressOf(page: Page, hook: EventHook): MailAddress | undefined {
	const email = hook.email?.toLowerCase();
	if (!email) return undefined;
	return page.company.store.get().mail?.addresses.find((address) => address.address.toLowerCase() === email);
}

function googleOf(page: Page, hook: EventHook): GoogleMail | undefined {
	return addressOf(page, hook)?.google;
}

function googleState(google: GoogleMail): string | null {
	if (google.state === "paused") return t("Paused");
	if (google.state === "live" && google.capped)
		return t("The newest {count} messages are here.", { count: count(GOOGLE_FIRST_IMPORT_LIMIT) });
	return null;
}

function googleAction(page: Page, calls: MailboxManage, hook: EventHook): HookAction | null {
	const google = googleOf(page, hook);
	const client = calls.google;
	if (!google || !client) return null;
	if (google.state === "sign_in_again")
		return {
			label: t("Sign in"),
			pill: true,
			failed: startRefusal,
			run: async (signal) => {
				const url = await client.begin(signal, addressOf(page, hook)?.hookId ?? hook.id);
				if (!signal.aborted) client.go(url);
			},
		};
	if (hook.status === "paused") return null;
	const paused = google.state === "paused";
	return {
		label: paused ? t("Resume") : t("Pause"),
		failed: (error) =>
			refusalOf(error) === "not_allowed" ? t(OWNERS_ONLY) : t("It could not be changed. Try again."),
		run: (signal) => client.pause(addressOf(page, hook)?.hookId ?? hook.id, !paused, signal),
	};
}

function googleRow(page: Page): HTMLElement | null {
	const { company, ui } = page;
	const state = company.store.get();
	const views = manageViews.get(ui);
	const google = views?.calls.google;
	if (state.team?.capabilities.authorize !== true || !google) return null;
	const open = ui.google !== "closed";
	const busy = ui.google === "starting" || ui.googleLinking !== null;
	const listed = new Set((state.mail?.addresses ?? []).map((address) => address.address.toLowerCase()));
	const refused = refusedExistingGoogle.get(company);
	const seen = new Set<string>();
	const existing = google.connectExisting
		? (views?.existingGoogle.list ?? []).filter((account) => {
				if (refused?.has(account.secretId)) return false;
				const lower = account.address.toLowerCase();
				if (listed.has(lower) || seen.has(lower)) return false;
				seen.add(lower);
				return true;
			})
		: [];
	return h(
		"li",
		{ class: "mailbox-address is-google" },
		h(
			"div",
			{ class: "mailbox-address-row" },
			h(
				"span",
				{ class: "mailbox-address-name" },
				h("strong", null, googleMark(), t("Mail at Google")),
				h("span", { class: "mailbox-muted" }, t("Bring your mail in. It stays at Google too.")),
			),
			open
				? h(
						"button",
						{
							type: "button",
							class: "mailbox-text is-quiet",
							"aria-expanded": "true",
							"aria-controls": "mailbox-google-open",
							disabled: busy,
							"data-focus-key": "google",
							onclick: () => {
								ui.google = "closed";
								ui.googleError = null;
								page.redraw("google");
							},
						},
						t("Cancel"),
					)
				: h(
						"button",
						{
							type: "button",
							class: "mailbox-answer",
							"aria-expanded": "false",
							disabled: busy,
							"data-focus-key": "google",
							onclick: () => {
								ui.google = "open";
								page.redraw("google-sign-in");
							},
						},
						t("Connect Google"),
					),
		),
		existing.length
			? h(
					"div",
					{ class: "mailbox-google-existing" },
					...existing.map((account) =>
						h(
							"div",
							{ class: "mailbox-google-existing-item" },
							h(
								"p",
								null,
								t(
									"{address} is connected in Company connections. Everyone in the company and your agents can read this mail.",
									{ address: account.address },
								),
							),
							h(
								"button",
								{
									type: "button",
									class: "mailbox-primary",
									disabled: busy,
									"data-focus-key": `google-existing:${account.secretId}`,
									onclick: () => void connectExistingGoogle(page, google, account.secretId),
								},
								ui.googleLinking === account.secretId
									? t("Bringing in…")
									: t("Bring in {address}", { address: account.address }),
							),
						),
					),
					!open && ui.googleError ? h("p", { class: "mailbox-error", role: "alert" }, ui.googleError) : null,
				)
			: null,
		open
			? h(
					"div",
					{ class: "mailbox-google-open", id: "mailbox-google-open" },
					h(
						"p",
						null,
						t("You sign in at Google once. Everyone in the company and your agents can read this mail."),
					),
					h(
						"button",
						{
							type: "button",
							class: "mailbox-primary",
							disabled: busy,
							"data-focus-key": "google-sign-in",
							onclick: () => void startGoogle(page, google),
						},
						t("Sign in at Google"),
					),
					ui.googleError ? h("p", { class: "mailbox-error", role: "alert" }, ui.googleError) : null,
				)
			: null,
	);
}

function googleList(page: Page): HTMLElement | null {
	const row = googleRow(page);
	return row ? h("ul", { class: "mailbox-address-list" }, row) : null;
}

function nobodyAnswersLine(page: Page): HTMLElement | null {
	const { ui, company } = page;
	const free = (company.store.get().mail?.addresses ?? []).flatMap(({ address, hookId, status, google }) =>
		hookId && status === "active" && !google && !handlersOf(page, address).length ? [{ address, hookId }] : [],
	);
	if (!free.length) return null;
	const calls = company.store.get().team?.capabilities.authorize === true ? manageOf(page)?.calls : undefined;
	return h(
		"div",
		{ class: "mailbox-nobody-answers", role: "status" },
		...free.map((target) => {
			const setting = ui.answering?.address === target.address ? ui.answering : null;
			const said = ui.answerErrors[target.address];
			const chip = `inbox-answerer:${target.hookId}`;
			return h(
				"div",
				{ class: "mailbox-answer-line" },
				h("span", null, t("No agent answers {address}.", { address: target.address })),
				calls && assigns(page, calls)
					? agentChip(
							page,
							chip,
							setting?.agent ?? null,
							setting ? t("Setting it up") : t("Choose who answers"),
							() =>
								agentsAtWork(page).map((agent) => ({
									label: agent.displayName,
									lead: figure(page, agent.id, undefined, 22),
									select: () => void answerWith(page, calls, target, agent.id, true, undefined, chip),
								})),
							setting !== null,
						)
					: null,
				said ? h("p", { class: "mailbox-error", role: "alert" }, said) : null,
			);
		}),
	);
}

function googleLine(page: Page): HTMLElement | null {
	const google = (page.company.store.get().mail?.addresses ?? []).flatMap((address) =>
		address.google ? [address.google] : [],
	);
	if (google.some((each) => each.state === "sign_in_again"))
		return h(
			"p",
			{ class: "mailbox-google-line is-waiting", role: "status" },
			googleMark(),
			h("span", null, t("Mail from Google is paused until you sign in again.")),
		);
	const coming = (page.company.store.get().mail?.addresses ?? []).flatMap((address) =>
		address.google?.state === "bringing_in" && address.status !== "paused" ? [address.google] : [],
	);
	if (!coming.length) return null;
	const broughtIn = coming.reduce((sum, each) => sum + each.broughtIn, 0);
	const totals = coming.flatMap((each) => {
		const capped = each.total === null ? null : Math.min(each.total, GOOGLE_FIRST_IMPORT_LIMIT);
		return capped === null || capped < each.broughtIn ? [] : [capped];
	});
	const total = totals.length === coming.length ? totals.reduce((sum, each) => sum + each, 0) : null;
	return h(
		"p",
		{ class: "mailbox-google-line", role: "status" },
		googleMark(),
		h(
			"span",
			null,
			`${t("Bringing in your mail from Google")} · `,
			h("strong", { class: "mailbox-google-count" }, count(broughtIn)),
			total === null ? null : ` ${t("of {total}", { total: count(total) })}`,
		),
	);
}

function blockedSendersSection(page: Page): HTMLElement | null {
	const mail = page.company.store.get().mail;
	const failed = mail?.blockedSendersFailed === true;
	const blocked = mail?.blockedSenders ?? [];
	if (!failed && !blocked.length) return null;
	const writable = canWrite(page);
	return h(
		"section",
		{ class: "mailbox-blocked", "aria-labelledby": "mailbox-blocked-heading" },
		h("h2", { id: "mailbox-blocked-heading", class: "mailbox-blocked-heading" }, t("Blocked senders")),
		failed
			? notice(
					"danger",
					h("p", null, t("Could not load blocked senders.")),
					h(
						"button",
						{
							type: "button",
							class: "mailbox-text",
							onclick: () => void CompanyMail.of(page.company)?.readBlockedSenders(true),
						},
						t("Try again"),
					),
				)
			: null,
		blocked.length
			? h(
					"p",
					{ class: "mailbox-muted mailbox-blocked-note" },
					t("Future emails from these senders go straight to Trash."),
				)
			: null,
		blocked.length
			? h(
					"ul",
					{ class: "mailbox-address-list" },
					...blocked.map((entry) =>
						h(
							"li",
							{ class: "mailbox-blocked-row" },
							h("span", { class: "mailbox-blocked-sender" }, entry.sender),
							writable
								? h(
										"button",
										{
											type: "button",
											class: "mailbox-text is-quiet",
											disabled: page.ui.acting === `block:${entry.sender}`,
											onclick: () => void runBlockSender(page, entry.sender, false),
										},
										t("Unblock"),
									)
								: null,
						),
					),
				)
			: null,
	);
}

function addressesView(page: Page): HTMLElement {
	const { company } = page;
	const views = manageOf(page);
	const post = digitalPostAddress(page, agentsAtWork(page));
	const row = views ? googleRow(page) : null;
	const postList = post || row ? h("ul", { class: "mailbox-address-list" }, row, post) : null;
	const blocked = blockedSendersSection(page);
	const refused = page.ui.googleError && !row ? notice("danger", h("p", null, page.ui.googleError)) : null;
	if (views)
		return h(
			"div",
			{ class: "mailbox-addresses" },
			h("div", { class: "mailbox-manage" }, refused, views.hooks.el, postList),
			blocked,
		);
	const rows = (company.store.get().mail?.addresses ?? []).map((address) => {
		const [handler] = address.handledBy;
		return h(
			"li",
			{ class: "mailbox-address" },
			h(
				"div",
				{ class: "mailbox-address-row" },
				h("span", { class: "mailbox-address-name" }, h("strong", null, address.address)),
				h(
					"span",
					{ class: "mailbox-address-agent" },
					handler ? figure(page, handler.staffAgentId, handler.name, 30) : null,
					handler
						? t("{name} answers it", { name: agentName(page, handler.staffAgentId, handler.name) })
						: t("No agent answers it yet"),
				),
			),
		);
	});
	return h(
		"div",
		{ class: "mailbox-addresses" },
		h("ul", { class: "mailbox-address-list" }, ...rows),
		postList,
		blocked,
	);
}

function assigns(page: Page, calls: MailboxManage): boolean {
	return (
		page.company.store.get().team?.capabilities.authorize === true &&
		calls.routines !== undefined &&
		calls.accounts !== undefined
	);
}

function agentChip(
	page: Page,
	name: string,
	agentId: string | null,
	label: string,
	items: () => MenuEntry[],
	waits = false,
): HTMLElement {
	const chip = h(
		"button",
		{
			type: "button",
			class: `mailbox-pick mailbox-answerer${agentId ? " is-current" : ""}`,
			disabled: page.ui.answering !== null,
			"aria-busy": waits ? "true" : null,
			"data-focus-key": name,
		},
		agentId ? figure(page, agentId, undefined, 24) : h("span", { class: "mailbox-nobody" }, icon("plus")),
		h("span", { class: "mailbox-writer-name" }, label),
		icon("chevron-down"),
	);
	menuOn(page, chip, name, t("Who answers it"), items);
	return chip;
}

function answerer(page: Page, calls: MailboxManage, hook: EventHook): HTMLElement | null {
	const { ui } = page;
	const email = hook.email;
	if (!email) return null;
	const handlers = handlersOf(page, email);
	const nameOf = (agentId: string) =>
		agentName(page, agentId, handlers.find((each) => each.staffAgentId === agentId)?.name);
	const setting = ui.answering?.address === email ? ui.answering : null;
	const answering = handlers.map((each) => each.staffAgentId).filter((agentId) => agentId !== setting?.agent);
	if (setting?.on) answering.push(setting.agent);
	const [first, second, ...more] = answering;
	const names = !first
		? null
		: !second
			? nameOf(first)
			: more.length
				? t("{name} and {count} more", { name: nameOf(first), count: more.length + 1 })
				: t("{first} and {second}", { first: nameOf(first), second: nameOf(second) });
	const google = googleOf(page, hook);
	const week =
		google && google.state !== "sign_in_again"
			? h(
					"span",
					{ class: "mailbox-muted mailbox-google-week" },
					h("strong", { class: "mailbox-week" }, count(google.lastWeek)),
					` ${t("in the last 7 days")}`,
				)
			: null;
	if (!assigns(page, calls))
		return h(
			"div",
			{ class: "mailbox-answer-line" },
			h(
				"span",
				{ class: "mailbox-address-agent" },
				first ? figure(page, first, undefined, 24) : null,
				names ? t("{name} answers it", { name: names }) : t("No agent answers it yet"),
			),
			week,
		);
	const said = ui.answerErrors[email];
	const target = { address: email, hookId: hook.id };
	return h(
		"div",
		{ class: "mailbox-answer-line" },
		h(
			"span",
			{ class: "mailbox-address-agent" },
			first || setting
				? h("span", { class: "mailbox-muted" }, setting ? t("Setting it up") : t("Answered by"))
				: null,
			agentChip(
				page,
				`answerer:${hook.id}`,
				first ?? null,
				names ?? t("Choose who answers"),
				() => {
					const listed = agentsAtWork(page).map((agent) => agent.id);
					for (const each of handlers) if (!listed.includes(each.staffAgentId)) listed.push(each.staffAgentId);
					const items = listed.map((agentId): MenuEntry => {
						const on = handlers.some((each) => each.staffAgentId === agentId);
						return {
							label: nameOf(agentId),
							lead: figure(page, agentId, undefined, 22),
							checked: on,
							multiple: true,
							select: () => void answerWith(page, calls, target, agentId, !on),
						};
					});
					if (handlers.length) items.push({ kind: "separator" });
					for (const each of handlers) {
						const name = nameOf(each.staffAgentId);
						const routine = answeringRoutine(page, hook.id, each.staffAgentId);
						items.push({
							kind: "panel",
							icon: "edit",
							label:
								routine && !splitHow(routine.prompt).how
									? t("Tell {name} how to answer", { name })
									: t("How {name} answers", { name }),
							panel: (close) => howPanel(page, calls, target, each.staffAgentId, close),
						});
					}
					return items;
				},
				setting !== null,
			),
		),
		week,
		said ? h("p", { class: "mailbox-error", role: "alert" }, said) : null,
	);
}

function newAnswerer(page: Page, calls: MailboxManage): HTMLElement | null {
	const { ui } = page;
	if (!assigns(page, calls)) return null;
	const chosen = activeAgent(page, ui.addAgent ?? undefined);
	const pick = (agentId: string | null) => () => {
		ui.addAgent = agentId;
		page.redraw("add-answerer");
	};
	return h(
		"div",
		{ class: "mailbox-answer-line is-new" },
		h(
			"span",
			{ class: "mailbox-address-agent" },
			chosen ? h("span", { class: "mailbox-muted" }, t("Answered by")) : null,
			agentChip(page, "add-answerer", chosen?.id ?? null, chosen?.displayName ?? t("Choose who answers"), () => {
				const agents = agentsAtWork(page);
				const items: MenuEntry[] = [
					{
						label: t("Nobody"),
						lead: h("span", { class: "mailbox-nobody" }),
						checked: !chosen,
						select: pick(null),
					},
				];
				if (agents.length) items.push({ kind: "separator" });
				for (const agent of agents)
					items.push({
						label: agent.displayName,
						lead: figure(page, agent.id, undefined, 22),
						checked: agent.id === chosen?.id,
						select: pick(agent.id),
					});
				if (chosen) {
					const name = chosen.displayName;
					items.push(
						{ kind: "separator" },
						{
							kind: "panel",
							icon: "edit",
							label: ui.addHow ? t("How {name} answers", { name }) : t("Tell {name} how to answer", { name }),
							panel: (close) => newHowPanel(page, name, close),
						},
					);
				}
				return items;
			}),
		),
	);
}

function payingAccount(connections: NativeExecutionConnections) {
	const able = latestVersions(
		connections.connections.filter(
			(item) => item.connectionStatus === "active" && item.authorizationState === "active" && !claudeLogin(item),
		),
	).filter((item) => canPayForRoutine(item, true));
	return able.find((item) => item.allowAutonomous === true) ?? able[0];
}

function answerWith(
	page: Page,
	calls: MailboxManage,
	target: { readonly address: string; readonly hookId: string },
	agentId: string,
	on: boolean,
	given?: string,
	focus = `answerer:${target.hookId}`,
): Promise<void> {
	const how = given ?? (on ? page.ui.pendingHow[target.address] : undefined);
	const before = page.ui.answering ? answerings.get(page.ui) : undefined;
	const next = () => giveAddress(page, calls, target, agentId, on, focus, how);
	const turn = before ? before.then(next, next) : next();
	answerings.set(page.ui, turn);
	return turn;
}

function filterListeners(all: readonly WebRoutine[], hookId: string): WebRoutine[] {
	return all.filter((routine) =>
		routine.triggers.some(
			(trigger) => trigger.kind === "listener" && trigger.source === "event" && trigger.hookId === hookId,
		),
	);
}

async function listeners(routines: NonNullable<MailboxManage["routines"]>, hookId: string): Promise<WebRoutine[]> {
	return filterListeners(await routines.list(), hookId);
}

function newestFirst(a: WebRoutine, b: WebRoutine): number {
	return Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || (a.routineId < b.routineId ? -1 : 1);
}

async function giveAddress(
	page: Page,
	calls: MailboxManage,
	target: { readonly address: string; readonly hookId: string },
	agentId: string,
	on: boolean,
	focus: string,
	how?: string,
): Promise<void> {
	const { company, ui } = page;
	const { routines, accounts } = calls;
	const agent = activeAgent(page, agentId);
	if (!routines || !accounts || (on && !agent) || company.signal.aborted) return;
	const name = agentName(page, agentId);
	ui.answering = { address: target.address, agent: agentId, on };
	const { [target.address]: _said, ...rest } = ui.answerErrors;
	ui.answerErrors = rest;
	page.redraw();
	const atWork = (routine: WebRoutine) => routine.status === "active";
	let lastAllRoutines: readonly WebRoutine[] | null = null;
	const own = async () => {
		const all = await routines.list();
		lastAllRoutines = all;
		return filterListeners(all, target.hookId).filter((routine) => routine.staffAgentId === agentId);
	};
	const stop = (routine: WebRoutine) => routines.setEnabled(routine, undefined, false, crypto.randomUUID());
	let wasAtWork = new Set<string>();
	let began = false;
	let failure: unknown;
	let held: { readonly answers: boolean; readonly twice: boolean } | null = null;
	let unread: unknown;
	try {
		try {
			const before = await own();
			wasAtWork = new Set(before.filter(atWork).map((routine) => routine.routineId));
			if (!on) for (const routine of before) if (atWork(routine)) await stop(routine);
			if (on && !wasAtWork.size) {
				const account = payingAccount(await accounts(company.signal));
				if (!account)
					throw new Error(
						t(
							"An agent answers email by itself on one of your own model accounts, and none of yours can pay for that. Connect one in Settings → AI subscriptions.",
						),
					);
				const [paused] = before.filter((routine) => routine.status === "paused").sort(newestFirst);
				began = true;
				if (paused) await routines.setEnabled(paused, account, true, crypto.randomUUID());
				if (
					!paused ||
					!(await own()).some((routine) => routine.routineId === paused.routineId && atWork(routine))
				) {
					await routines.save(
						{
							clientRoutineId: crypto.randomUUID(),
							staffAgentId: agentId,
							title: t("Answer email to {address}", { address: target.address }),
							prompt: withHow(
								t(
									"Read each email that arrives at {address} and handle it for the company. Answer the sender when the email needs an answer, as a reply to that email. Leave automatic email, and email that needs no answer, unanswered. When you can't settle something yourself, tell the member who should, and say what you need.",
									{ address: target.address },
								),
								how ?? "",
							),
							trigger: {
								id: "file",
								kind: "listener",
								source: "event",
								hookId: target.hookId,
								only: ["mail.received"],
								timeZone: presentationTimeZone(),
								replyPolicy: "optional",
							},
							effort: "low",
						},
						account,
						crypto.randomUUID(),
					);
				}
			}
		} catch (error) {
			failure = error;
		}
		if (company.signal.aborted) return;
		try {
			let now = (await own()).filter(atWork);
			const older =
				on && began
					? now
							.filter((routine) => !wasAtWork.has(routine.routineId))
							.sort(newestFirst)
							.slice(1)
					: [];
			if (older.length) {
				for (const routine of older)
					await stop(routine)
						.catch(() => stop(routine))
						.catch(() => {});
				now = (await own()).filter(atWork);
			}
			held = {
				answers: now.length > 0,
				twice: older.some((routine) => now.some((each) => each.routineId === routine.routineId)),
			};
		} catch (error) {
			unread = error;
		}
		if (company.signal.aborted) return;
		const fresh =
			(await (CompanyMail.of(company)
				?.addressesAfresh()
				.catch(() => false) ?? Promise.resolve(false))) === true;
		if (company.signal.aborted) return;
		const kept = answeredBy.get(ui) ?? new Map();
		answeredBy.set(ui, kept);
		if (fresh) kept.delete(target.address);
		else if (held) {
			const agents = handlersOf(page, target.address)
				.map((each) => each.staffAgentId)
				.filter((each) => each !== agentId);
			if (held.answers) agents.push(agentId);
			kept.set(target.address, { agents, read: company.store.get().mail?.addresses });
		}
		const views = manageViews.get(ui);
		if (views && lastAllRoutines !== null) {
			views.routines.reading += 1;
			views.routines.list = lastAllRoutines;
			views.routines.at = Date.now();
		} else {
			await readRoutines(page).catch(() => {});
		}
	} finally {
		ui.answering = null;
	}
	if (company.signal.aborted) return;
	const listed = handlersOf(page, target.address);
	const reached = held !== null && held.answers === on;
	if (held && reached && !held.twice) {
		if (on && how) {
			const { [target.address]: _kept, ...others } = ui.pendingHow;
			ui.pendingHow = others;
		}
		say(
			page,
			!on
				? t("{name} no longer answers {address}", { name, address: target.address })
				: listed.some((each) => each.staffAgentId !== agentId)
					? t("{name} answers {address} too", { name, address: target.address })
					: t("{name} answers {address}", { name, address: target.address }),
			on ? agentId : null,
			focus,
		);
		return;
	}
	if (on && how) ui.pendingHow = { ...ui.pendingHow, [target.address]: how };
	ui.answerErrors = {
		...ui.answerErrors,
		[target.address]: !held
			? describeError(unread)
			: held.twice
				? t(
						"{name} has more than one routine for this address at work, and wakes more than once for an email. Take {name} off the address and give it to {name} again.",
						{ name },
					)
				: failure instanceof WebCompanyFolderRejectedError
					? withProblems(t("The address could not be given to the agent."), failure.problems)
					: failure !== undefined
						? describeError(failure)
						: on
							? t("{name}'s routine for this address did not start. {name}'s routines say why.", { name })
							: t("It could not be changed. Try again."),
	};
	page.redraw(focus);
}

const HOW_HEADING = "How to answer";

function splitHow(prompt: string): { readonly base: string; readonly how: string } {
	const lines = prompt.split("\n");
	const at = lines.findIndex((line) => line.trim() === `## ${HOW_HEADING}`);
	if (at < 0) return { base: prompt.trim(), how: "" };
	return {
		base: lines.slice(0, at).join("\n").trim(),
		how: lines
			.slice(at + 1)
			.join("\n")
			.trim(),
	};
}

function withHow(prompt: string, how: string): string {
	const { base } = splitHow(prompt);
	const words = how.trim();
	return words ? `${base}\n\n## ${HOW_HEADING}\n\n${words}` : base;
}

async function readRoutines(page: Page): Promise<void> {
	const views = manageViews.get(page.ui);
	const routines = views?.calls.routines;
	if (!views || !routines) return;
	const kept = views.routines;
	const reading = ++kept.reading;
	kept.at = Date.now();
	try {
		const list = await routines.list();
		if (kept.reading !== reading || page.company.signal.aborted) return;
		kept.list = list;
	} catch {
		return;
	}
	page.redraw();
}

function answeringRoutine(page: Page, hookId: string, agentId: string): WebRoutine | undefined {
	const list = manageViews.get(page.ui)?.routines.list ?? [];
	return list
		.filter(
			(routine) =>
				routine.staffAgentId === agentId &&
				routine.status === "active" &&
				routine.triggers.some(
					(trigger) => trigger.kind === "listener" && trigger.source === "event" && trigger.hookId === hookId,
				),
		)
		.sort(newestFirst)[0];
}

interface HowDraft {
	readonly words: string;
	readonly base: string | null;
}

function dropDraft(page: Page, key: string): void {
	const { [key]: _draft, ...rest } = page.ui.howDrafts;
	page.ui.howDrafts = rest;
}

function howField(
	page: Page,
	key: string,
	name: string,
	text: string,
	submit: () => void,
	base: () => string | null = () => null,
): HTMLTextAreaElement {
	const field: HTMLTextAreaElement = h("textarea", {
		rows: "4",
		maxlength: "4000",
		placeholder: t(
			"For example: answer in Danish, short and warm. Sign as the team. Ask me before you promise a price or a date.",
		),
		"aria-label": t("How {name} answers", { name }),
		"data-autofocus": "",
		oninput: () => {
			const kept = page.ui.howDrafts[key];
			page.ui.howDrafts = { ...page.ui.howDrafts, [key]: { words: field.value, base: kept ? kept.base : base() } };
		},
		onkeydown: (event: KeyboardEvent) => {
			if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
				event.preventDefault();
				submit();
			}
		},
	});
	field.value = text;
	return field;
}

function howPanel(
	page: Page,
	calls: MailboxManage,
	target: { readonly address: string; readonly hookId: string },
	agentId: string,
	close: () => void,
): { el: HTMLElement; dispose: () => void } {
	const { company } = page;
	const { routines, accounts } = calls;
	const name = agentName(page, agentId);
	let gone = false;
	let opened: WebRoutineFile | null = null;
	let saving = false;
	let saveId = crypto.randomUUID();
	const save = () => void store();
	const draftKey = `${target.hookId}:${agentId}`;
	const draft = page.ui.howDrafts[draftKey];
	let fileHow: string | null = null;
	const field = howField(page, draftKey, name, draft?.words ?? "", save, () => fileHow);
	field.readOnly = true;
	const note = h("p", { class: "mailbox-how-note", hidden: true });
	const error = h("p", { class: "mailbox-error", role: "alert", hidden: true });
	const button = h(
		"button",
		{ type: "button", class: "mailbox-text is-send", disabled: true, onclick: save },
		t("Save"),
	);
	const tell = (text: string | null) => {
		error.textContent = text ?? "";
		error.hidden = !text;
	};
	const ready = (on: boolean) => {
		field.readOnly = !on;
		button.disabled = !on;
	};
	const load = async (keepWords: boolean): Promise<boolean> => {
		if (!routines) throw new Error(t("This routine could not be opened."));
		const [routine] = (await listeners(routines, target.hookId))
			.filter((each) => each.staffAgentId === agentId && each.status === "active")
			.sort(newestFirst);
		if (!routine) throw new Error(t("{name} no longer answers {address}", { name, address: target.address }));
		const [file, payer] = await Promise.all([
			routines.open(routine),
			routines.payer(routine.routineId).catch(() => null),
		]);
		if (gone || company.signal.aborted) return false;
		opened = file;
		const how = splitHow(file.file.instructions).how;
		fileHow = how;
		const kept = page.ui.howDrafts[draftKey];
		if (!keepWords && !kept) field.value = how;
		const changed = kept !== undefined && kept.base !== null && kept.base !== how;
		if (kept) page.ui.howDrafts = { ...page.ui.howDrafts, [draftKey]: { words: kept.words, base: how } };
		const other =
			payer?.payer === "member" && payer.payerUserId && payer.payerUserId !== company.userId
				? (company.store.get().team?.members.find((member) => member.userId === payer.payerUserId)?.displayName ??
					t("another member"))
				: null;
		note.textContent = other
			? t("{name} answers on {member}'s model account now. Saving moves it to yours.", { name, member: other })
			: "";
		note.hidden = !other;
		return changed;
	};
	const changedMeanwhile = () =>
		t("How {name} answers was changed meanwhile. Save again to put your words in its place.", { name });
	const store = async () => {
		if (saving || gone || !opened || !routines || !accounts) return;
		const file = opened;
		saving = true;
		ready(false);
		button.textContent = t("Saving…");
		tell(null);
		const words = field.value.trim();
		try {
			const trigger = cloudRoutineTriggerOfFile(file.file);
			if (!trigger) throw new Error(t("This routine could not be opened."));
			const account = payingAccount(await accounts(company.signal));
			if (!account)
				throw new Error(
					t(
						"An agent answers email by itself on one of your own model accounts, and none of yours can pay for that. Connect one in Settings → AI subscriptions.",
					),
				);
			await routines.save(
				{
					clientRoutineId: file.file.id,
					staffAgentId: agentId,
					title: file.file.title,
					prompt: withHow(file.file.instructions, words),
					trigger,
					effort: file.file.effort,
					opened: file,
				},
				account,
				saveId,
			);
		} catch (failure) {
			saving = false;
			if (company.signal.aborted) return;
			button.textContent = t("Save");
			const said =
				failure instanceof WebRoutineChangedError
					? changedMeanwhile()
					: failure instanceof WebCompanyFolderRejectedError
						? withProblems(t("How {name} answers could not be saved.", { name }), failure.problems)
						: describeError(failure);
			if (gone) {
				page.ui.answerErrors = { ...page.ui.answerErrors, [target.address]: said };
				page.redraw();
				return;
			}
			if (failure instanceof WebRoutineChangedError) {
				opened = null;
				saveId = crypto.randomUUID();
				await load(true).catch(() => {});
			}
			if (company.signal.aborted) return;
			ready(!gone && opened !== null);
			tell(said);
			return;
		}
		if (company.signal.aborted) return;
		dropDraft(page, draftKey);
		if (!gone) close();
		await readRoutines(page);
		if (company.signal.aborted) return;
		say(
			page,
			words
				? t("Saved how {name} answers {address}", { name, address: target.address })
				: t("{name} answers {address} without your instructions now", { name, address: target.address }),
			agentId,
			`answerer:${target.hookId}`,
		);
	};
	load(false).then(
		(changed) => {
			ready(!gone);
			if (changed && !gone) tell(changedMeanwhile());
		},
		(failure: unknown) => {
			if (!gone) tell(describeError(failure));
		},
	);
	const el = h(
		"div",
		{ class: "mailbox-how-panel" },
		h("span", { class: "mailbox-how-title" }, t("How {name} answers", { name })),
		field,
		note,
		error,
		h(
			"div",
			{ class: "mailbox-how-foot" },
			button,
			h(
				"button",
				{
					type: "button",
					class: "mailbox-text is-quiet",
					onclick: () => {
						dropDraft(page, draftKey);
						close();
					},
				},
				t("Cancel"),
			),
		),
	);
	return {
		el,
		dispose: () => {
			gone = true;
		},
	};
}

function newHowPanel(page: Page, name: string, close: () => void): { el: HTMLElement } {
	const { ui } = page;
	const done = () => {
		ui.addHow = field.value.trim();
		dropDraft(page, "add");
		close();
		page.redraw("add-answerer");
	};
	const field = howField(page, "add", name, ui.howDrafts.add?.words ?? ui.addHow, done);
	const el = h(
		"div",
		{ class: "mailbox-how-panel" },
		h("span", { class: "mailbox-how-title" }, t("How {name} answers", { name })),
		field,
		h(
			"div",
			{ class: "mailbox-how-foot" },
			h("button", { type: "button", class: "mailbox-text is-send", onclick: done }, t("Save")),
			h(
				"button",
				{
					type: "button",
					class: "mailbox-text is-quiet",
					onclick: () => {
						dropDraft(page, "add");
						close();
					},
				},
				t("Cancel"),
			),
		),
	);
	return { el };
}

function postPill(page: Page): HTMLElement | null {
	const { ui } = page;
	if (!manageViews.get(ui)?.post) return null;
	const open = ui.postOpen;
	return h(
		"button",
		{
			type: "button",
			class: "btn hook-add mailbox-post-pill",
			"aria-expanded": String(open),
			"data-focus-key": "post-pill",
			onclick: () => {
				ui.postOpen = !open;
				page.redraw("post-pill");
			},
		},
		t("Digital Post"),
	);
}

function postCard(page: Page): HTMLElement | null {
	const post = manageViews.get(page.ui)?.post;
	return page.ui.postOpen && post ? post.el : null;
}

function addRecipients(list: Recipients, texts: readonly string[]): string[] {
	const added: string[] = [];
	for (const text of texts) {
		const recipient = text.trim();
		if (!recipient || list.chips.some((each) => each.toLowerCase() === recipient.toLowerCase())) continue;
		list.chips.push(recipient);
		added.push(recipient);
	}
	return added;
}

function edited(draft: Draft, field: Element): void {
	if (!draft.error) return;
	draft.error = null;
	field.closest("form")?.querySelector(".mailbox-write-error")?.remove();
}

function recipientsRow(page: Page, draft: Draft, line: "to" | "cc", named: boolean, key: string): HTMLElement {
	const { ui } = page;
	const list = draft[line];
	const label = line === "to" ? t("To") : t("Cc");
	const input = h("input", {
		value: list.typed,
		autocomplete: "off",
		autocapitalize: "off",
		spellcheck: "false",
		inputmode: named ? undefined : "email",
		disabled: ui.busy,
		"aria-label": label,
		"data-focus-key": key,
	});
	const hint = () => {
		input.placeholder =
			list.chips.length || line === "cc" ? "" : named ? t("Name or email address") : t("Email address");
	};
	const chip = (recipient: string): HTMLElement => {
		const wrong = named || isAddress(recipient) ? null : t("Not an email address");
		const drawn: HTMLElement = h(
			"span",
			{ class: `mailbox-chip${wrong ? " is-invalid" : ""}`, title: wrong },
			h("span", { class: "mailbox-chip-text" }, recipient),
			wrong ? h("span", { class: "visually-hidden" }, wrong) : null,
			h(
				"button",
				{
					type: "button",
					class: "mailbox-chip-remove",
					disabled: ui.busy,
					"aria-label": t("Remove {name}", { name: recipient }),
					onclick: () => {
						const index = list.chips.indexOf(recipient);
						if (index >= 0) list.chips.splice(index, 1);
						drawn.remove();
						edited(draft, input);
						hint();
						input.focus();
					},
				},
				icon("close"),
			),
		);
		return drawn;
	};
	const add = (texts: readonly string[]) => {
		for (const recipient of addRecipients(list, texts)) input.before(chip(recipient));
		hint();
	};
	const take = () => {
		if (!input.value.trim()) return;
		add(asRecipients(input.value));
		input.value = "";
		list.typed = "";
		edited(draft, input);
	};
	input.addEventListener("input", (event) => {
		edited(draft, input);
		if (!(event as InputEvent).isComposing) {
			const cut = entriesOf(input.value).at(-2)?.end ?? 0;
			const ended = asRecipients(input.value.slice(0, cut));
			const rest = input.value.slice(cut);
			const words = rest.trimStart().split(/\s+/);
			let spaced = 0;
			if (!/[<"(]/.test(rest)) while (spaced < words.length - 1 && isAddress(words[spaced] ?? "")) spaced += 1;
			if (cut || spaced) {
				add([...ended, ...words.slice(0, spaced)]);
				input.value = words.slice(spaced).join(" ");
			}
		}
		list.typed = input.value;
	});
	input.addEventListener("keydown", (event) => {
		if (event.isComposing) return;
		if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
			event.preventDefault();
			take();
		} else if (event.key === "Backspace" && !input.value && list.chips.length) {
			list.chips.pop();
			input.previousElementSibling?.remove();
			edited(draft, input);
			hint();
		}
	});
	input.addEventListener("blur", () => {
		queueMicrotask(() => {
			if (input.isConnected && document.activeElement !== input) take();
		});
	});
	input.addEventListener("paste", (event) => {
		const start = input.selectionStart ?? input.value.length;
		const end = input.selectionEnd ?? start;
		const pasted = event.clipboardData?.getData("text") ?? "";
		if (!pasted.trim()) return;
		const found = (named ? asRecipients : pastedRecipients)(
			input.value.slice(0, start) + pasted + input.value.slice(end),
		);
		if (found.length < 2 && !found.some(isAddress)) return;
		event.preventDefault();
		add(found);
		input.value = "";
		list.typed = "";
		edited(draft, input);
	});
	hint();
	return h(
		"div",
		{
			class: "mailbox-write-row mailbox-write-to",
			onclick: (event: MouseEvent) => {
				if (!(event.target as Element).closest("button, input")) input.focus();
			},
		},
		h("span", { class: "mailbox-write-label", "aria-hidden": "true" }, label),
		...list.chips.map(chip),
		input,
	);
}

function ownFace(page: Page): HTMLElement {
	const { company } = page;
	const me = company.store.get().team?.members.find((member) => member.userId === company.userId)?.displayName;
	return personAvatar(me || t("You"), company.userId);
}

function menuOn(page: Page, chip: HTMLElement, name: string, label: string, items: () => MenuEntry[]): void {
	const { ui } = page;
	chip.setAttribute("aria-haspopup", "menu");
	chip.setAttribute("aria-expanded", String(chipMenus.get(ui) === name));
	const open = () => {
		const container = chip.closest(".mailbox")?.parentElement;
		const drawn = () =>
			chip.isConnected ? chip : (container?.querySelector<HTMLElement>(`[data-focus-key="${name}"]`) ?? null);
		const box = chip.getBoundingClientRect();
		openContextMenu({
			label,
			x: box.left,
			y: box.bottom + 4 * uiScale(),
			opener: chip,
			findOpener: drawn,
			onClose: (press) => {
				chipMenus.delete(ui);
				if (press) chipPresses.set(ui, { chip: name, press });
				else chipPresses.delete(ui);
				drawn()?.setAttribute("aria-expanded", "false");
			},
			items: items(),
		});
		chipMenus.set(ui, name);
		chip.setAttribute("aria-expanded", "true");
	};
	// WHY: A press on the chip while its menu is open only shuts it; the menu names that press, so its click opens
	// nothing. A click from the keyboard has no press before it.
	let shuts = false;
	chip.addEventListener("pointerdown", (event) => {
		const shut = chipPresses.get(ui);
		shuts = shut?.chip === name && shut.press === event;
	});
	chip.addEventListener("click", (event) => {
		const shut = shuts && event.detail > 0;
		shuts = false;
		if (!shut) open();
	});
}

function writerChip(page: Page, draft: Draft, name: string): HTMLElement {
	const { ui } = page;
	const agents = agentsAtWork(page);
	const chosen = agents.find((agent) => agent.id === draft.writer);
	const writer = h(
		"button",
		{
			type: "button",
			class: `mailbox-pick mailbox-writer${chosen ? " is-current" : ""}`,
			disabled: ui.busy,
			"data-focus-key": name,
		},
		chosen ? figure(page, chosen.id, undefined, 24) : ownFace(page),
		h("span", { class: "mailbox-writer-name" }, chosen ? chosen.displayName : t("You")),
		icon("chevron-down"),
	);
	const pick = (id: string | null) => {
		if (ui.busy) return;
		draft.writer = id;
		draft.error = null;
		page.redraw(name);
	};
	menuOn(page, writer, name, t("Who writes it"), () => {
		const items: MenuEntry[] = [{ label: t("You"), lead: ownFace(page), checked: !chosen, select: () => pick(null) }];
		if (agents.length) items.push({ kind: "separator" });
		for (const agent of agents)
			items.push({
				label: agent.displayName,
				lead: figure(page, agent.id, undefined, 22),
				checked: agent.id === chosen?.id,
				select: () => pick(agent.id),
			});
		return items;
	});
	return writer;
}

interface OwnSend {
	readonly from: string | undefined;
	readonly subject: string;
	readonly replyTo?: MailMessageRef;
	readonly keys: {
		readonly from: string;
		readonly to: string;
		readonly cc: string;
		readonly subject: string;
		readonly text: string;
		readonly send: string;
	};
	readonly gone: () => void;
	readonly kept: () => void;
	readonly done: readonly [text: string, focus: string];
}

async function sendOwn(page: Page, draft: Draft, how: OwnSend): Promise<void> {
	const { company, ui } = page;
	const reader = CompanyMail.of(company);
	if (!reader) return;
	for (const list of [draft.to, draft.cc]) {
		addRecipients(list, asRecipients(list.typed));
		list.typed = "";
	}
	const to = [...draft.to.chips];
	const cc = draft.cc.chips.filter((copy) => !to.some((each) => each.toLowerCase() === copy.toLowerCase()));
	const wrong = [...to, ...cc].find((recipient) => !isAddress(recipient));
	const subject = how.subject.replace(/\s+/g, " ").trim();
	const { from, keys } = how;
	const held: readonly [why: string, field: string] | null = !from
		? [t("The company has no email address yet"), keys.from]
		: !to.length
			? [t("Add who the email goes to"), keys.to]
			: wrong
				? [t("{address} is not an email address", { address: wrong }), to.includes(wrong) ? keys.to : keys.cc]
				: to.length + cc.length > MOST_RECIPIENTS
					? [t("An email goes to at most {count} addresses", { count: MOST_RECIPIENTS }), keys.to]
					: !subject
						? [t("The email needs a subject"), keys.subject]
						: !draft.text.trim()
							? [t("The email needs its text"), keys.text]
							: null;
	if (held || !from) {
		draft.error = held?.[0] ?? null;
		page.redraw(held?.[1]);
		return;
	}
	const email = {
		from,
		to,
		...(cc.length ? { cc } : {}),
		subject,
		text: draft.text.trimEnd(),
		...(how.replyTo ? { replyTo: how.replyTo } : {}),
	};
	const written = JSON.stringify(email);
	if (draft.send?.email !== written) draft.send = { id: crypto.randomUUID(), email: written };
	const sendId = draft.send.id;
	ui.busy = true;
	draft.error = null;
	page.redraw();
	const kept = (why: string) => {
		ui.busy = false;
		how.kept();
		draft.error = why;
		page.redraw(keys.send);
	};
	try {
		const receipt = await reader.send({ sendId, ...email });
		if (company.signal.aborted) {
			ui.busy = false;
			return;
		}
		const ended =
			receipt.status === "failed"
				? t("This email could not be sent. Send it again to try once more.")
				: receipt.status === "cancelled"
					? t("This email was cancelled before it went. Send it again if it should still go.")
					: null;
		if (ended) {
			draft.send = null;
			kept(ended);
			return;
		}
		how.gone();
		ui.busy = false;
		say(page, how.done[0], null, how.done[1]);
	} catch (error) {
		if (company.signal.aborted) {
			ui.busy = false;
			return;
		}
		kept(describeError(error));
	}
}

function writePanel(page: Page): HTMLElement {
	const { company, ui } = page;
	const draft = ui.write;
	const chosen = agentsAtWork(page).find((agent) => agent.id === draft.writer);
	const addresses = company.store.get().mail?.addresses ?? [];
	const inUse = addresses.filter((address) => address.status === "active");
	const own = inUse.length ? inUse : addresses;
	const from = (
		chosen
			? (addresses.find((address) => address.handledBy.some((each) => each.staffAgentId === chosen.id)) ??
				addresses[0])
			: (own.find((address) => address.address === draft.from) ?? own[0])
	)?.address;
	const close = () => {
		ui.writing = false;
		page.redraw("write");
	};
	const sender =
		!chosen && from && own.length > 1
			? h(
					"button",
					{ type: "button", class: "mailbox-pick mailbox-sender", disabled: ui.busy, "data-focus-key": "from" },
					h("span", { class: "mailbox-sender-name" }, from),
					icon("chevron-down"),
				)
			: null;
	if (sender)
		menuOn(page, sender, "from", t("Which address it goes from"), () =>
			own.map((address) => ({
				label: address.address,
				checked: address.address === from,
				select: () => {
					if (ui.busy) return;
					draft.from = address.address;
					draft.error = null;
					page.redraw("from");
				},
			})),
		);
	const sent = () => {
		ui.writing = false;
		ui.write = newDraft();
	};
	const submit = async () => {
		if (ui.busy) return;
		if (!chosen) {
			await sendOwn(page, draft, {
				from,
				subject: draft.subject,
				keys: {
					from: "writer",
					to: "write-to",
					cc: "write-to",
					subject: "write-subject",
					text: "write-text",
					send: "write-send",
				},
				gone: sent,
				kept: () => {
					ui.writing = true;
				},
				done: [t("Your email is on its way"), "write"],
			});
			return;
		}
		const to = [...draft.to.chips, draft.to.typed.trim()].filter(Boolean).join(", ");
		const words = draft.text.trim();
		if (!to) {
			draft.error = t("Add who the email goes to");
			page.redraw("write-to");
			return;
		}
		if (!words) {
			draft.error = t("The email needs its text");
			page.redraw("write-text");
			return;
		}
		await tell(
			page,
			chosen.id,
			{
				text: from
					? t("Please write an email to {to} from {from}: {words}", { to, from, words })
					: t("Please write an email to {to}: {words}", { to, words }),
				quotes: [],
			},
			t("{name} is writing it", { name: chosen.displayName }),
			sent,
			["write", "write-send"],
		);
	};
	return h(
		"form",
		{
			class: "mailbox-write-panel",
			role: "dialog",
			"aria-labelledby": "mailbox-write-title",
			"data-scroll-key": "write",
			onsubmit: (event: Event) => {
				event.preventDefault();
				void submit();
			},
			onkeydown: (event: KeyboardEvent) => {
				if (event.key === "Escape") close();
				else if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.isComposing) {
					event.preventDefault();
					void submit();
				}
			},
		},
		h(
			"div",
			{ class: "mailbox-write-head" },
			h("h2", { id: "mailbox-write-title" }, t("New email")),
			h(
				"button",
				{ type: "button", class: "mailbox-icon", "aria-label": t("Close"), onclick: close },
				icon("close"),
			),
		),
		h(
			"div",
			{ class: "mailbox-write-row", role: "group", "aria-label": t("Who writes it") },
			h("span", { class: "mailbox-write-label" }, t("Writer")),
			writerChip(page, draft, "writer"),
		),
		sender
			? h(
					"div",
					{ class: "mailbox-write-row", role: "group", "aria-label": t("Which address it goes from") },
					h("span", { class: "mailbox-write-label" }, t("From")),
					sender,
				)
			: null,
		recipientsRow(page, draft, "to", Boolean(chosen), "write-to"),
		chosen
			? null
			: h(
					"label",
					{ class: "mailbox-write-row" },
					h("span", { class: "mailbox-write-label" }, t("Subject")),
					h("input", {
						value: draft.subject,
						maxlength: "200",
						autocomplete: "off",
						disabled: ui.busy,
						"data-focus-key": "write-subject",
						oninput: (event: Event) => {
							const field = event.target as HTMLInputElement;
							draft.subject = field.value;
							edited(draft, field);
						},
						onkeydown: (event: KeyboardEvent) => {
							if (event.key !== "Enter" || event.metaKey || event.ctrlKey || event.isComposing) return;
							event.preventDefault();
							(event.currentTarget as HTMLElement).closest("form")?.querySelector("textarea")?.focus();
						},
					}),
				),
		h(
			"label",
			{ class: "mailbox-write-text" },
			h("span", { class: "visually-hidden" }, chosen ? t("What should it say") : t("Write your email")),
			h(
				"textarea",
				{
					rows: "11",
					maxlength: chosen ? undefined : "20000",
					placeholder: chosen ? t("What should it say?") : t("Write your email"),
					disabled: ui.busy,
					"data-focus-key": "write-text",
					"data-scroll-key": "write-text",
					oninput: (event: Event) => {
						const field = event.target as HTMLTextAreaElement;
						draft.text = field.value;
						edited(draft, field);
					},
				},
				draft.text,
			),
		),
		draft.error ? h("p", { class: "mailbox-write-error", role: "alert" }, draft.error) : null,
		h(
			"div",
			{ class: "mailbox-write-foot" },
			h(
				"button",
				{ type: "submit", class: "mailbox-primary", disabled: ui.busy, "data-focus-key": "write-send" },
				chosen ? t("Ask {name} to write it", { name: chosen.displayName }) : ui.busy ? t("Sending") : t("Send"),
			),
			chosen
				? h(
						"span",
						{ class: "mailbox-muted" },
						`${t("{name} writes and sends it", { name: chosen.displayName })} `,
						from ? h("span", { class: "mailbox-from-address" }, t("from {address}", { address: from })) : null,
					)
				: from && !sender
					? h(
							"span",
							{ class: "mailbox-muted" },
							h("span", { class: "mailbox-from-address" }, t("from {address}", { address: from })),
						)
					: null,
		),
	);
}

function ownAddress(page: Page, address: string): boolean {
	const plain = address.toLowerCase().replace(/\+[^@]*(?=@)/, "");
	return (page.company.store.get().mail?.addresses ?? []).some((own) => own.address.toLowerCase() === plain);
}

function outsiders(page: Page, listed: readonly string[], known: readonly string[] = []): string[] {
	const found: string[] = [];
	for (const address of listed.flatMap(pastedRecipients).filter(isAddress)) {
		const again = [...known, ...found].some((each) => each.toLowerCase() === address.toLowerCase());
		if (!again && !ownAddress(page, address)) found.push(address);
	}
	return found;
}

function answerRecipients(page: Page, message: MailMessage, all: boolean): { to: string[]; cc: string[] } {
	if (message.kind === "sent") {
		const to = outsiders(page, message.to);
		return { to, cc: all ? outsiders(page, message.cc, to) : [] };
	}
	const asked = outsiders(page, message.replyTo);
	const sender = asked.length ? asked : outsiders(page, message.fromAddress ? [message.fromAddress] : []);
	if (!all) return { to: sender, cc: [] };
	const to = [...sender, ...outsiders(page, message.to, sender)];
	return { to, cc: outsiders(page, message.cc, to) };
}

function answerSubject(subject: string | undefined, forward: boolean): string {
	const plain = (subject ?? "").replace(/[\p{Cc}\s]+/gu, " ").trim() || t("(no subject)");
	const marked = (forward ? /^fwd?:/i : /^re:/i).test(plain);
	return [...(marked ? plain : `${forward ? "Fwd" : "Re"}: ${plain}`)].slice(0, 200).join("");
}

function forwarded(message: MailMessage, summary: MailThreadSummary): string {
	const to = message.kind === "received" && !message.to.length ? [summary.address] : message.to;
	const sent = new Date(message.at).toLocaleString(presentationLocale(), {
		dateStyle: "medium",
		timeStyle: "short",
		timeZone: presentationTimeZone(),
	});
	const bodyText = message.text?.trim()
		? message.text
		: message.kind === "received" && message.html
			? mailHtmlToText(message.html)
			: "";
	const lines = [
		`---------- ${t("Forwarded message")} ----------`,
		`${t("From")}: ${senderOf(message)}`,
		`${t("Date")}: ${sent}`,
		`${t("Subject")}: ${message.subject ?? summary.subject ?? ""}`,
		`${t("To")}: ${to.join(", ")}`,
		...(message.cc.length ? [`${t("Cc")}: ${message.cc.join(", ")}`] : []),
		"",
		bodyText,
	];
	return [...`\n\n${lines.join("\n")}`].slice(0, 20_000).join("");
}

function replyArea(
	page: Page,
	thread: string,
	summary: MailThreadSummary | undefined,
	newest: MailMessage | undefined,
): HTMLElement | null {
	const { ui } = page;
	if (!canWrite(page) || !summary || summary.account || !newest) return null;
	if (newest.kind === "received" && newest.account) return null;
	const reply = ui.replies[thread];
	if (reply) return replyBox(page, thread, summary, reply);
	const one = answerRecipients(page, newest, false);
	const everyone = answerRecipients(page, newest, true);
	const answer = (kind: Reply["kind"], label: string, glyph: string) =>
		h(
			"button",
			{
				type: "button",
				class: "mailbox-answer",
				"data-focus-key": `answer:${kind}`,
				onclick: (event: MouseEvent) => {
					const root = (event.currentTarget as HTMLElement).closest(".mailbox")?.parentElement;
					const forward = kind === "forward";
					const { to, cc } = forward ? { to: [], cc: [] } : kind === "all" ? everyone : one;
					ui.replies = {
						...ui.replies,
						[thread]: {
							...newDraft(),
							kind,
							message: { kind: newest.kind, id: newest.id },
							from: summary.address,
							to: { chips: [...to], typed: "" },
							cc: { chips: [...cc], typed: "" },
							subject: answerSubject(newest.subject ?? summary.subject, forward),
							text: forward ? forwarded(newest, summary) : "",
						},
					};
					page.redraw(to.length ? "reply-text" : "reply-to");
					root?.querySelector(".mailbox-reply")?.scrollIntoView?.({ block: "nearest" });
				},
			},
			icon(glyph),
			label,
		);
	return h(
		"div",
		{ class: "mailbox-answers" },
		answer("reply", t("Reply"), "reply"),
		everyone.to.length + everyone.cc.length > one.to.length ? answer("all", t("Reply all"), "reply_all") : null,
		answer("forward", t("Forward"), "forward"),
	);
}

function replyBox(page: Page, thread: string, summary: MailThreadSummary, reply: Reply): HTMLElement {
	const { ui } = page;
	const forward = reply.kind === "forward";
	const chosen = forward ? undefined : agentsAtWork(page).find((agent) => agent.id === reply.writer);
	const from = reply.from ?? summary.address;
	const [label, glyph] =
		reply.kind === "all"
			? [t("Reply all"), "reply_all"]
			: forward
				? [t("Forward"), "forward"]
				: [t("Reply"), "reply"];
	const drop = () => {
		const { [thread]: _gone, ...rest } = ui.replies;
		ui.replies = rest;
	};
	const submit = async () => {
		if (ui.busy) return;
		if (!chosen) {
			await sendOwn(page, reply, {
				from,
				subject: reply.subject,
				...(forward ? {} : { replyTo: reply.message }),
				keys: {
					from: "reply-send",
					to: "reply-to",
					cc: "reply-cc",
					subject: "reply-send",
					text: "reply-text",
					send: "reply-send",
				},
				gone: drop,
				kept: () => {
					ui.open = thread;
					ui.letter = null;
				},
				done: [forward ? t("Your email is on its way") : t("Your reply is on its way"), "answer:reply"],
			});
			return;
		}
		const words = reply.text.trim();
		if (!words) {
			reply.error = t("The email needs its text");
			page.redraw("reply-text");
			return;
		}
		const quoted = messageText(
			t("Please answer the email {subject} from {from_name}: "),
			mailRow(summary),
			"mail",
			(_column, value) => String(value ?? ""),
		);
		if (!quoted) {
			reply.error = t("That didn't work. Try again.");
			page.redraw("reply-send");
			return;
		}
		await tell(
			page,
			chosen.id,
			{ text: `${quoted.text}${words}`, quotes: quoted.quotes },
			t("{name} is writing it", { name: chosen.displayName }),
			drop,
			["answer:reply", "reply-send"],
		);
	};
	return h(
		"div",
		{ class: "mailbox-reply" },
		chosen ? figure(page, chosen.id, undefined, 40) : ownFace(page),
		h(
			"form",
			{
				class: "mailbox-reply-box",
				"aria-label": label,
				onsubmit: (event: Event) => {
					event.preventDefault();
					void submit();
				},
				onkeydown: (event: KeyboardEvent) => {
					if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || event.isComposing) return;
					event.preventDefault();
					void submit();
				},
			},
			h(
				"div",
				{ class: "mailbox-reply-head" },
				h("span", { class: "mailbox-reply-kind" }, icon(glyph), label),
				forward ? null : writerChip(page, reply, "reply-writer"),
			),
			chosen ? null : recipientsRow(page, reply, "to", false, "reply-to"),
			!chosen && (reply.cc.chips.length || reply.cc.typed)
				? recipientsRow(page, reply, "cc", false, "reply-cc")
				: null,
			h(
				"label",
				{ class: "mailbox-write-text" },
				h(
					"span",
					{ class: "visually-hidden" },
					chosen ? t("What should it say") : forward ? t("Write your email") : t("Write your reply"),
				),
				h(
					"textarea",
					{
						rows: "6",
						maxlength: chosen ? undefined : "20000",
						placeholder: chosen
							? t("What should it say?")
							: forward
								? t("Write your email")
								: t("Write your reply"),
						disabled: ui.busy,
						"data-focus-key": "reply-text",
						"data-scroll-key": "reply-text",
						oninput: (event: Event) => {
							const field = event.target as HTMLTextAreaElement;
							reply.text = field.value;
							edited(reply, field);
						},
					},
					reply.text,
				),
			),
			reply.error ? h("p", { class: "mailbox-write-error", role: "alert" }, reply.error) : null,
			h(
				"div",
				{ class: "mailbox-write-foot" },
				h(
					"button",
					{ type: "submit", class: "mailbox-primary", disabled: ui.busy, "data-focus-key": "reply-send" },
					chosen ? t("Ask {name} to write it", { name: chosen.displayName }) : ui.busy ? t("Sending") : t("Send"),
				),
				chosen
					? h("span", { class: "mailbox-muted" }, t("{name} writes and sends it", { name: chosen.displayName }))
					: from
						? h(
								"span",
								{ class: "mailbox-muted" },
								h("span", { class: "mailbox-from-address" }, t("from {address}", { address: from })),
							)
						: null,
				h(
					"button",
					{
						type: "button",
						class: "mailbox-icon mailbox-reply-discard",
						title: t("Discard"),
						"aria-label": t("Discard"),
						disabled: ui.busy,
						onclick: () => {
							drop();
							page.redraw(`answer:${reply.kind}`);
						},
					},
					icon("trash"),
				),
			),
		),
	);
}
