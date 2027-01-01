import type { CloudMemberFolderClient } from "@qorpera/cloud-client/cloud-member-folder";
import { type AppManifest, OWED_APPS } from "@qorpera/cloud-client/interface-apps";
import type { SurfaceAutomationSummary, SurfaceSession } from "@qorpera/contracts";
import type { User } from "@supabase/supabase-js";
import {
	APP_GROUP_NAME_LIMIT,
	type AppTile,
	type AppTreeNode,
	appColours,
	appsIn,
	arrangeAppsFully,
	colourApp,
	drawerKey,
	EMPTY_APP_LAYOUT,
	emblemApp,
	fileKey,
	flattenApps,
	groupIdOf,
	groupKey,
	groupsOf,
	isGroupKey,
	type MemberAppLayout,
	makeAppGroup,
	nodeKey,
	placeApp,
	renameAppGroup,
	suggestGroupName,
	ungroupApps,
	withoutRefused,
} from "../../cloud/app-groups.ts";
import type { InterfacePageName } from "../../cloud/interface-pages.ts";
import type { MemberContactPlacing } from "../../cloud/member-chats.ts";
import { UUID_PATTERN } from "../../cloud/parse.ts";
import {
	type CompanySidebar,
	containerOrder,
	PIN_LIMIT,
	SECTION_NAME_LIMIT,
	type SidebarOwnChanges,
	type SidebarRequest,
} from "../../cloud/sidebar.ts";
import type { CompanySite } from "../../cloud/sites.ts";
import type { HostedProfile, HostedSession, HostedStaffAgent } from "../../cloud/types.ts";
import { AGENT_LOOK, type AgentLook, stateLine } from "../../ui/agent-activity.ts";
import { AppGridDrag, orderApps } from "../../ui/app-grid-drag.ts";
import { appLookPanel } from "../../ui/app-look-picker.ts";
import { agentColor, agentFigure, colourNameHex, figureFor, playFigure, reviveFigures } from "../../ui/avatar.ts";
import { claudeCosts } from "../../ui/claude-words.ts";
import { companyDisplayName, companyInSentence } from "../../ui/company-name.ts";
import { type MenuEntry, menuPoint, openContextMenu, openMenu, pressToOpenMenu } from "../../ui/context-menu.ts";
import { waitForDeferredStyles } from "../../ui/deferred-styles.ts";
import { badge, button, confirmDialog, h, icon, initials, notice, personAvatar, replace } from "../../ui/dom.ts";
import { friendsCount } from "../../ui/friends-count.ts";
import { reviveGroupAvatars } from "../../ui/group-avatar.ts";
import { groupChatAvatar, isGroupChat } from "../../ui/group-chat.ts";
import { appIconEmblem, type Emblem, interfaceEmblem } from "../../ui/interface-emblem.ts";
import { matchesKey } from "../../ui/keys.ts";
import { easing, playOnce, reducedMotion } from "../../ui/motion.ts";
import { nameDialog } from "../../ui/name-dialog.ts";
import { attachPersonPicture, personPicturesEpoch } from "../../ui/person-pictures.ts";
import { phrase, presentationLocale, t, uiText } from "../../ui/preferences.ts";
import { quietScroll } from "../../ui/quiet-scroll.ts";
import { RAIL_ITEM, RailDrag, type RailDrop, railItemId } from "../../ui/rail-drag.ts";
import { glideRows, measureRows } from "../../ui/rail-flip.ts";
import { RailHover } from "../../ui/rail-hover.ts";
import { RailSelection } from "../../ui/rail-selection.ts";
import { railListSkeleton } from "../../ui/skeleton.ts";
import { type IdleLine, idleLine } from "../agent-line.ts";
import { type AuthController, displayName } from "../auth.ts";
import {
	type AutomationPerson,
	automationChoices,
	automationOwnerView,
	firstName,
	offerWaitsOn,
} from "../automation-owner.ts";
import {
	type AgentState,
	agentWorks,
	type CompanyController,
	isAgentPairSession,
	isAgentThreadSession,
	isPrimaryStaffSession,
	siteAnswer,
} from "../company.ts";
import { companySessionsOf } from "../company-sessions.ts";
import { CompanyWordmarkSlot } from "../company-wordmark.ts";
import { type CompanyApp, companyConcepts } from "../interface-apps.ts";
import { interfaceBadge } from "../interface-badge.ts";
import { type CompanyInterface, companyInterfaces, hiddenInterfaces } from "../interfaces.ts";
import { type PersonWhere, personWhere } from "../person-place.ts";
import { contactPlaces, MEMBERS_ZONE, type RailContact, railContacts, weave } from "../rail-contacts.ts";
import { appHash, conceptsHash, type Route, siteHash, surfaceHash } from "../router.ts";
import { scheduleWords } from "../schedule-words.ts";
import { automationClosedByClaude, automationOffForKey, automationOffOnKey } from "../surface-claude.ts";
import { surfaceLookOf, surfaceSubtitleOf } from "../surface-kinds.ts";
import { waitsToRun } from "../surface-usage.ts";
import {
	activeTaskSessions,
	isOpenChange,
	isRunningSession,
	openExplorations,
	type SurfacesStore,
	surfacesDisabledOf,
	surfacesOf,
} from "../surfaces-store.ts";
import { threadsOn } from "../threads.ts";
import type { WorkspaceActions } from "../workspace-actions.ts";
import type { AgentCardActions } from "./agent-details.ts";
import type { CardFootActions } from "./card-foot.ts";
import { type InviteCalls, openInviteSheet } from "./invite-sheet.ts";
import { memberPresence, personFace } from "./person-face.ts";
import { type FoundFile, fileHit, isPlumbing, oneCopyEach, settledPath } from "./search-files.ts";
import type { SearchHit, SearchMark, SearchSources, SearchWindow } from "./search-window.ts";
import { SessionRail } from "./session-rail.ts";
import { markSettingsPlace, type SettingsTab, settingsPlaces } from "./settings-places.ts";
import { CrewFigures, crewWave } from "./surface-crew.ts";
import type * as SurfaceMigrationSheetMod from "./surface-migration-sheet.ts";
import { isActionChange, SurfaceRail, surfaceTile } from "./surface-rail.ts";

/* The company shell: a rail with conversations and the account menu, and the
 * main pane. A compact toolbar keeps the rail accessible on small screens. */

export interface ShellContext {
	profiles: HostedProfile[];
	user: User | null;
	route: Route;
	auth: AuthController;
	/** Company invitations waiting for this account, for the menu's count. */
	invitations: number;
	accountAlerts?: number;
	openSettings: (tab?: SettingsTab) => void;
	openPlans: () => void;
	openFeedback: () => void;
	/** Friends, a window of its own beside the account (friends-window.ts). */
	openFriends: () => void;
	navigation?: { open: boolean; toggle: () => void };
	sidebar?: { hidden: boolean; toggle: () => void };
	/** What the rail's agent and group chat menus can do beyond the sidebar itself. */
	agentActions?: Pick<WorkspaceActions, "updateAgent" | "deleteAgent" | "updateGroup" | "deleteGroup">;
	/** A right-click on an agent opens its card beside the row; the rail adds Hide and Delete. */
	openAgentCard?: (
		agent: HostedStaffAgent,
		anchor: HTMLElement,
		card: AgentCardActions,
		findAnchor: () => HTMLElement | null,
	) => void;
	/** A right-click on a group chat opens its card the same way. */
	openGroupCard?: (
		session: HostedSession,
		anchor: HTMLElement,
		card: CardFootActions,
		findAnchor: () => HTMLElement | null,
	) => void;
	/** Hides a page (Mailbox, Members, Bank) from the member's own rail, or shows it again: a right-click on it, as on
	 * an agent (Jonas, 9 Nov 2026: each member's own, not the company's). */
	hideInterfacePage?: (page: InterfacePageName, hidden: boolean) => Promise<void>;
	/** Reads the member's pages again: after Reset sidebar, or its Undo, a hidden page may show or hide again. */
	refreshInterfacePages?: () => void;
	searchFolder?: () => Pick<CloudMemberFolderClient, "search" | "history">;
	searchBlocked?: () => boolean;
	openInFiles?: (path: string) => void;
	invites?: InviteCalls;
	prefetchCompanyWordmarks?: (profiles: readonly HostedProfile[]) => void;
}

/* The account menu is one long-lived element: the shell re-renders on every
 * store change, and rebuilding the menu would close it under the pointer. */
let accountMenu: HTMLElement | undefined;
let accountMenuOpen = false;
let accountTrigger: HTMLButtonElement | undefined;
/** The friends button left of the account (Jonas's sketch, 9 Nov 2026); it opens the Friends window. */
let accountFriends: HTMLButtonElement | undefined;
let accountPopover: HTMLElement | undefined;
let accountUserId: string | undefined;
/** What the menu last showed; a redraw that changes none of it leaves the menu alone. */
let accountShown: string | undefined;
/** The latest context: the menu's items act on it, not on the one they were built with. */
let accountContext: ShellContext | undefined;

function setAccountMenuOpen(open: boolean): void {
	accountMenuOpen = open;
	accountMenu?.classList.toggle("is-open", open);
	accountTrigger?.setAttribute("aria-expanded", String(open));
	if (accountPopover) accountPopover.hidden = !open;
}

function preserveAccountFocus(): () => void {
	const focused = document.activeElement;
	const scrollTop = accountPopover?.scrollTop ?? 0;
	const triggerFocused = focused === accountTrigger;
	const action = accountMenuOpen ? focused?.getAttribute("data-account-action") : undefined;
	return () => {
		if (accountMenuOpen && accountPopover) accountPopover.scrollTop = scrollTop;
		if (triggerFocused) accountTrigger?.focus({ preventScroll: true });
		else if (accountMenuOpen && action) {
			const target = [...(accountPopover?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])].find(
				(item) => item.getAttribute("data-account-action") === action,
			);
			target?.focus({ preventScroll: true });
		}
	};
}

function accountMenuElement(context: ShellContext, company?: CompanyController): HTMLElement {
	if (accountUserId !== context.user?.id || !accountMenu?.isConnected) setAccountMenuOpen(false);
	accountUserId = context.user?.id;
	if (!accountMenu) {
		accountTrigger = h("button", {
			type: "button",
			class: "account-trigger",
			"aria-haspopup": "menu",
			"aria-expanded": "false",
			onclick: (event: MouseEvent) => {
				event.stopPropagation();
				setAccountMenuOpen(!accountMenuOpen);
				if (accountMenuOpen) accountPopover?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
			},
		});
		accountPopover = h("div", { class: "account-popover", role: "menu", hidden: true });
		accountPopover.addEventListener("keydown", (event) => {
			const items = [...accountPopover!.querySelectorAll<HTMLElement>("[role=menuitem]")];
			const index = items.indexOf(document.activeElement as HTMLElement);
			const offset = matchesKey(event, "next") ? 1 : matchesKey(event, "previous") ? -1 : 0;
			const next = matchesKey(event, "first")
				? 0
				: matchesKey(event, "last")
					? items.length - 1
					: offset
						? (index + offset + items.length) % items.length
						: -1;
			if (next >= 0) {
				event.preventDefault();
				items[next]?.focus();
			}
		});
		accountFriends = h(
			"button",
			{
				type: "button",
				class: "account-friends",
				onclick: (event: MouseEvent) => {
					event.stopPropagation();
					setAccountMenuOpen(false);
					accountContext?.openFriends();
				},
			},
			icon("friends"),
		);
		accountMenu = h("div", { class: "account-menu" }, accountFriends, accountTrigger, accountPopover);
		document.addEventListener("click", (event) => {
			if (accountMenuOpen && !accountMenu?.contains(event.target as Node)) setAccountMenuOpen(false);
		});
		document.addEventListener("keydown", (event: KeyboardEvent) => {
			if (event.key === "Escape" && accountMenuOpen) {
				event.stopPropagation();
				setAccountMenuOpen(false);
				accountTrigger?.focus();
			}
		});
		window.addEventListener("hashchange", () => setAccountMenuOpen(false));
	}
	accountMenu.classList.toggle("account-menu-rail", Boolean(company));
	accountContext = context;
	const name = displayName(context.user);
	const accountAlerts = context.accountAlerts ?? 0;
	const shown = JSON.stringify([
		name,
		context.user?.id,
		personPicturesEpoch(),
		context.invitations,
		accountAlerts,
		Boolean(company),
		presentationLocale(),
	]);
	if (shown === accountShown) return accountMenu;
	accountTrigger!.setAttribute("aria-label", t("Profile: {name}", { name }));
	accountTrigger!.title = name;
	// Friends and the company invitations waiting for this account share the Friends window.
	const friendsLabel =
		context.invitations > 0
			? t("Friends: {count} company invitations waiting", { count: context.invitations })
			: t("Friends");
	accountFriends!.setAttribute("aria-label", friendsLabel);
	accountFriends!.title = friendsLabel;
	replace(accountFriends!, icon("friends"), context.invitations > 0 ? friendsCount(context.invitations) : null);
	const settingsItem = (tab: SettingsTab, iconName: string, label: string, count = 0) =>
		h(
			"button",
			{
				type: "button",
				class: "account-item",
				role: "menuitem",
				"data-account-action": tab === "general" ? "settings" : tab,
				onclick: () => {
					setAccountMenuOpen(false);
					accountContext?.openSettings(tab);
				},
			},
			icon(iconName),
			h("span", { class: "account-item-label" }, uiText(label)),
			count > 0 ? h("span", { class: "account-count" }, String(count)) : null,
		);
	const chip = h("span", { class: "account-chip", "aria-hidden": "true" }, initials(name));
	if (context.user) attachPersonPicture(chip, context.user.id);
	replace(
		accountTrigger!,
		chip,
		h("span", { class: "account-trigger-name" }, name),
		accountAlerts > 0 ? h("span", { class: "account-health-dot", "aria-hidden": "true" }) : null,
		company ? null : h("span", { class: "account-chevron", "aria-hidden": "true" }),
	);
	replace(
		accountPopover!,
		h("div", { class: "account-identity" }, h("strong", null, name)),
		settingsItem("general", "settings", phrase("Account and settings"), accountAlerts),
		h(
			"button",
			{
				type: "button",
				class: "account-item",
				role: "menuitem",
				"data-account-action": "friends",
				onclick: () => {
					setAccountMenuOpen(false);
					accountContext?.openFriends();
				},
			},
			icon("friends"),
			h("span", { class: "account-item-label" }, uiText(phrase("Friends"))),
			context.invitations > 0 ? h("span", { class: "account-count" }, String(context.invitations)) : null,
		),
		h(
			"button",
			{
				type: "button",
				class: "account-item",
				role: "menuitem",
				"data-account-action": "feedback",
				onclick: () => {
					setAccountMenuOpen(false);
					accountContext?.openFeedback();
				},
			},
			icon("feedback"),
			h("span", { class: "account-item-label" }, uiText("Feedback")),
		),
		h("div", { class: "account-separator", role: "separator" }),
		h(
			"button",
			{
				type: "button",
				class: "account-item account-signout",
				"data-account-action": "signout",
				role: "menuitem",
				onclick: () => {
					setAccountMenuOpen(false);
					void accountContext?.auth.signOut();
				},
			},
			icon("signout"),
			h("span", { class: "account-item-label" }, uiText("Sign out")),
		),
	);
	accountShown = shown;
	return accountMenu;
}

const topbarState = new WeakMap<HTMLElement, { key: string; toggle?: () => void; menu?: HTMLElement }>();

export function renderTopbar(
	container: HTMLElement,
	context: ShellContext,
	company: CompanyController | undefined,
): void {
	const menu = company ? undefined : accountMenuElement(context);
	const name = company?.profile.profileName ?? "";
	const key = `${name}:${Boolean(company)}:${context.route.name === "hub"}:${Boolean(context.navigation)}:${Boolean(context.navigation?.open)}:${presentationLocale()}`;
	const prev = topbarState.get(container);
	const unchanged =
		prev !== undefined &&
		prev.key === key &&
		prev.toggle === context.navigation?.toggle &&
		(company
			? context.navigation
				? container.childElementCount > 0
				: container.childElementCount === 0
			: menu !== undefined && prev.menu === menu && container.contains(menu));
	if (unchanged) return;
	const restoreFocus = preserveAccountFocus();
	// Company pages put the account in the rail. Only the mobile navigation
	// button needs a toolbar; pages without a rail keep the account here.
	container.classList.toggle("topbar-plain", !company);
	container.classList.toggle("topbar-company", Boolean(company));
	const lead =
		company || context.route.name === "hub" ? null : h("a", { class: "topbar-home", href: "#/" }, t("← Companies"));
	replace(
		container,
		context.navigation
			? h(
					"button",
					{
						type: "button",
						class: "icon-button mobile-navigation-toggle",
						"aria-label": t("Company navigation"),
						"aria-controls": "company-navigation",
						"aria-expanded": String(context.navigation.open),
						onclick: context.navigation.toggle,
					},
					icon("navigation"),
				)
			: null,
		lead,
		company ? h("span", { class: "topbar-name" }, name) : h("span", { class: "spacer" }),
		menu ?? null,
	);
	topbarState.set(container, { key, toggle: context.navigation?.toggle, menu });
	if (!company) restoreFocus();
}

/* The Co-Founder has its own full-width tier above other agents, never a
 * pinned-agent tile. Under it stand the member's pinned agents and group chats as
 * square cards, then the company's sections (Grok Bot's rail, 2026-09-24), then
 * Unassigned. Group chats are placed like agents (2026-09-27), among them. A
 * right-click on an agent or a group chat opens its menu (pin, move to a section,
 * rename, copy the conversation id, hide, delete); on a section, rename or delete it;
 * on the rail, make a new section. Agents and group chats drag between sections and
 * into or out of the pinned row. The company's other members are contacts (2026-11-10):
 * rows of the same kind, in a Members group at the foot of the list until their member
 * drags them among the agents or pins them, and hidden like an agent; where a contact
 * stands is each member's own (app/rail-contacts.ts). Search and creation share the
 * toolbar, with the account menu at the foot. Company management lives in settings. */

/* The rail's parts are built once per company: the toolbar with its search field,
 * the scrolling list and the foot. A store update changes what they show in place,
 * so the field is never moved (a dead-key or IME composition and the caret survive),
 * the list keeps its scroll position, and a row is rebuilt only when what it shows
 * has changed. */
interface RowEntry {
	readonly shown: string;
	readonly element: HTMLElement;
	readonly figures: readonly Element[];
	readonly state?: AgentState;
	readonly mentioned?: boolean;
}

interface HubRowEntry {
	readonly shown: string;
	readonly element: HTMLElement;
	readonly figure: Element | null;
	readonly standKey?: string;
	readonly stand?: HTMLElement;
}

function findByDataset(
	root: ParentNode,
	selector: string,
	match: (element: HTMLElement) => boolean,
): HTMLElement | null {
	for (const element of root.querySelectorAll<HTMLElement>(selector)) if (match(element)) return element;
	return null;
}

function hasUnavailableMotion(figures: readonly Element[]): boolean {
	for (const figure of figures) if (figure.hasAttribute("data-motion-unavailable")) return true;
	return false;
}

const shellListFormatters = new Map<string, Intl.ListFormat>();
function shellListFormat(locale: string): Intl.ListFormat {
	let formatter = shellListFormatters.get(locale);
	if (!formatter) {
		formatter = new Intl.ListFormat(locale);
		shellListFormatters.set(locale, formatter);
	}
	return formatter;
}

function agentModelKey(model: AgentModel): string {
	return `${model.id}\0${model.displayName}\0${model.templateId ?? ""}\0${model.appearance?.color ?? ""}\0${model.appearance?.creature ?? ""}\0${model.state}\0${model.idle?.text ?? ""}\0${model.idle?.tone ?? ""}\0${model.mentioned ? 1 : 0}\0${model.waiting?.what ?? ""}\0${model.waiting?.kind ?? ""}\0${model.decisions ?? 0}`;
}

function sessionModelKey(model: SessionModel): string {
	let agents = "";
	for (const agent of model.agents) {
		agents += `\x01${agent.id}\x02${agent.displayName}\x02${agent.templateId ?? ""}\x02${agent.appearance?.color ?? ""}\x02${agent.appearance?.creature ?? ""}`;
	}
	return `${model.title}\0${model.subtitle}\0${model.kind}\0${model.selected ? 1 : 0}\0${model.roomId ?? ""}\0${model.mentioned ? 1 : 0}\0${agents}`;
}

function memberModelKey(model: MemberModel): string {
	return `${model.userId}\0${model.name}\0${model.online ? 1 : 0}\0${model.line}\0${model.unread}\0${model.mentioned ? 1 : 0}\0${model.go ?? ""}`;
}

interface RailParts {
	readonly company: HTMLButtonElement;
	readonly companyWordmark: CompanyWordmarkSlot;
	readonly apps: HTMLButtonElement;
	readonly appsDrawer: HTMLElement;
	readonly appsOwed: HTMLElement;
	owedRows: Map<string, { shown: string; element: HTMLElement }>;
	readonly appsGrid: HTMLElement;
	appsOpen: boolean;
	appsRoute: string;
	interfaceRows: Map<string, { shown: string; element: HTMLElement }>;
	appsOrder: readonly string[];
	appTree: AppTreeNode[];
	appTiles: AppTile[];
	newProgram: HTMLElement | undefined;
	appRefused: ReadonlySet<string>;
	appLooks: ReadonlyMap<string, AppLook>;
	appGroupsOpen: Set<string>;
	groupRows: Map<string, { shown: string; element: HTMLElement }>;
	appKeysShown: string | undefined;
	appFolding: string | undefined;
	readonly appsDrag: AppGridDrag;
	readonly toolbar: HTMLElement;
	readonly close: HTMLButtonElement;
	readonly sidebarToggle: HTMLButtonElement;
	readonly add: HTMLAnchorElement;
	readonly searchToggle: HTMLButtonElement;
	readonly list: HTMLElement;
	readonly connection: HTMLElement;
	readonly foot: HTMLElement;
	readonly cofounderGroup: HTMLElement;
	readonly pinnedGroup: HTMLElement;
	sections: Map<string, SectionParts>;
	readonly unassigned: SectionParts;
	readonly members: SectionParts;
	readonly membersFold: MembersFold;
	readonly invite: HTMLButtonElement;
	readonly dock: HTMLElement;
	readonly dockHover: RailHover;
	readonly hiddenGroup: HiddenParts;
	loading: HTMLElement | undefined;
	readonly empty: HTMLElement;
	rows: Map<string, RowEntry>;
	sessionsCache?: {
		readonly sessions: readonly HostedSession[];
		readonly primary: ReadonlyMap<string, HostedSession>;
		readonly fallback: ReadonlyMap<string, HostedSession>;
	};
	notices: Map<string, { text: string; element: HTMLElement }>;
	locale: string;
	connectionShown: string;
	collapsed: boolean;
	layoutKey: string | undefined;
	readonly presenceElements: Set<HTMLElement>;
	readonly selection: RailSelection;
	readonly hover: RailHover;
	readonly known: Set<string>;
	settled: boolean;
	mentionsRead: boolean;
	context?: ShellContext;
	readonly drag: RailDrag;
	redraw: () => void;
}
interface MembersFold {
	readonly label: HTMLElement;
	readonly count: HTMLElement;
	readonly body: HTMLElement;
	open: boolean;
	holding: readonly string[];
	released: Set<string>;
	rowCount: number;
}
interface HiddenParts {
	readonly el: HTMLElement;
	readonly toggle: HTMLButtonElement;
	readonly label: HTMLElement;
	/** How many messages wait from contacts in the fold: a hidden contact is still heard. */
	readonly unread: HTMLElement;
	readonly count: HTMLElement;
	readonly chevron: HTMLElement;
	readonly list: HTMLElement;
	open: boolean;
}
const HIDDEN_OPEN_KEY = "qorpera.web.rail-hidden-open";
const AGENTS_OPEN_KEY = "qorpera.web.rail-agents-open";
const MEMBERS_OPEN_KEY = "qorpera.web.rail-members-open";
const INTERFACES_OPEN_KEY = "qorpera.web.rail-interfaces-open";
const APPS_OPEN_KEY = "qorpera.web.rail-apps-open";
/** The drawer's order is kept per company on this device, as whether it is open is (Jonas, 9 Nov 2026). */
const APPS_ORDER_KEY = "qorpera.web.rail-apps-order";
function storedAppsOrder(profileId: string): string[] {
	try {
		const value: unknown = JSON.parse(localStorage.getItem(`${APPS_ORDER_KEY}:${profileId}`) ?? "[]");
		return Array.isArray(value) ? value.filter((key): key is string => typeof key === "string") : [];
	} catch {
		return [];
	}
}
/** Which of the drawer's groups are open is kept per company on this device (Jonas, 11 Nov 2026). */
const APP_GROUPS_OPEN_KEY = "qorpera.web.rail-app-groups-open";
function storedGroupsOpen(profileId: string): Set<string> {
	try {
		const value: unknown = JSON.parse(localStorage.getItem(`${APP_GROUPS_OPEN_KEY}:${profileId}`) ?? "[]");
		return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
	} catch {
		return new Set();
	}
}
function storeGroupsOpen(profileId: string, open: ReadonlySet<string>): void {
	try {
		localStorage.setItem(`${APP_GROUPS_OPEN_KEY}:${profileId}`, JSON.stringify([...open]));
	} catch {
		/* The choice lasts this view. */
	}
}
function storeAppsOrder(profileId: string, order: readonly string[]): void {
	try {
		localStorage.setItem(`${APPS_ORDER_KEY}:${profileId}`, JSON.stringify(order));
	} catch {
		/* The order lasts this view. */
	}
}

function storedAppsOpen(profileId: string): boolean {
	try {
		return localStorage.getItem(`${APPS_OPEN_KEY}:${profileId}`) === "1";
	} catch {
		return false;
	}
}
function hiddenParts(redraw: () => void): HiddenParts {
	let open = false;
	try {
		open = localStorage.getItem(HIDDEN_OPEN_KEY) === "1";
	} catch {
		/* Storage may be unavailable; the group starts folded. */
	}
	const label = h("span", { class: "rail-hidden-label" });
	const unread = h("span", { class: "rail-hidden-unread", "aria-hidden": "true", hidden: true });
	const count = h("span", { class: "rail-hidden-count" });
	const chevron = h("span", { class: "rail-hidden-chevron", "aria-hidden": "true" }, icon("chevron-down"));
	const list = h("div", { class: "rail-section-list rail-hidden-list", id: "rail-hidden-list" });
	const toggle = h(
		"button",
		{ type: "button", class: "rail-hidden-toggle", "aria-controls": "rail-hidden-list" },
		label,
		unread,
		count,
		chevron,
	);
	const parts: HiddenParts = {
		el: h("div", { class: "rail-hidden" }, toggle, list),
		toggle,
		label,
		unread,
		count,
		chevron,
		list,
		open,
	};
	toggle.addEventListener("click", () => {
		parts.open = !parts.open;
		try {
			localStorage.setItem(HIDDEN_OPEN_KEY, parts.open ? "1" : "0");
		} catch {
			/* The choice lasts this visit. */
		}
		redraw();
	});
	return parts;
}
interface SectionParts {
	readonly el: HTMLElement;
	readonly title: HTMLElement;
	readonly list: HTMLElement;
}
let sectionTitles = 0;
function sectionParts(zone: string, sectionId?: string): SectionParts {
	const titleId = `rail-section-title-${++sectionTitles}`;
	const title = h("div", {
		class: "rail-section-title",
		id: titleId,
		...(sectionId ? { "data-section-id": sectionId } : {}),
	});
	const list = h("div", { class: "rail-section-list" });
	return {
		el: h(
			"div",
			{ class: "rail-section", role: "group", "aria-labelledby": titleId, "data-zone": zone },
			title,
			list,
		),
		title,
		list,
	};
}
function membersSection(): { section: SectionParts; fold: MembersFold } {
	const titleId = `rail-section-title-${++sectionTitles}`;
	const label = h("span", { class: "rail-agents-label" });
	const count = h("span", { class: "rail-agents-count" });
	const title = h(
		"button",
		{
			type: "button",
			class: "rail-section-title rail-agents-head",
			id: titleId,
			"aria-controls": "rail-members-body",
		},
		label,
		count,
		h("span", { class: "rail-agents-chevron", "aria-hidden": "true" }, icon("chevron-down")),
	);
	const list = h("div", { class: "rail-section-list" });
	const body = h(
		"div",
		{ class: "rail-agents-body", id: "rail-members-body" },
		h("div", { class: "rail-agents-inner" }, list),
	);
	let open = false;
	try {
		open = localStorage.getItem(MEMBERS_OPEN_KEY) === "1";
	} catch {
		// WHY: storage can be blocked; the section then starts folded.
	}
	return {
		section: {
			el: h(
				"div",
				{
					class: "rail-section rail-members",
					role: "group",
					"aria-labelledby": titleId,
					"data-zone": MEMBERS_ZONE,
				},
				title,
				body,
			),
			title,
			list,
		},
		fold: { label, count, body, open, holding: [], released: new Set(), rowCount: 0 },
	};
}

const membersHeld = (fold: MembersFold) => fold.holding.some((userId) => !fold.released.has(userId));

function paintMembersFold(parts: RailParts): void {
	const fold = parts.membersFold;
	const shown =
		fold.open || membersHeld(fold) || parts.collapsed || parts.members.el.classList.contains("is-opened-below");
	parts.members.el.classList.toggle("is-open", shown);
	parts.members.title.setAttribute("aria-expanded", String(shown));
	fold.body.toggleAttribute("inert", !shown);
	fold.count.textContent = String(fold.rowCount);
	fold.count.hidden = shown || fold.rowCount === 0;
	parts.members.title.setAttribute(
		"aria-label",
		shown || fold.rowCount === 0 ? t("Members") : t("Members: {count}", { count: fold.rowCount }),
	);
}

const railParts = new WeakMap<CompanyController, RailParts>();

/** The rail collapsed to its figure column (RailLayout, desktop only), where the search field is hidden. */
const isCollapsed = (element: Element) => element.closest(".rail-compact") !== null;

/** Makes a parent's children exactly these, removing first and then inserting only where
 * a child is out of place, so a child that keeps its place never leaves the page. */
/** A row built anew, once the company has loaded, says what changed (styles/motion.css): an
 * agent that starts work gets its dot and its line, a failed run folds the figure into a red
 * "!" (and unfolds it when the failure is dealt with), a mention's badge pops, finished work makes the figure cheer, and an agent the
 * company never listed before is placed like a card (a new chat drops in). */
function changedRow(
	before: RowEntry | undefined,
	afterState: AgentState | undefined,
	afterMentioned: boolean | undefined,
	element: HTMLElement,
	unseen: boolean,
	mentionsRead: boolean,
): void {
	if (before === undefined) {
		if (unseen) playOnce(element, element.dataset.agentId ? "is-hired" : "is-arriving");
		return;
	}
	if (before.state !== afterState)
		playOnce(
			element,
			afterState === "failed"
				? "state-failed"
				: before.state === "failed"
					? "state-recovered"
					: afterState === "working" || afterState === "computer"
						? "state-working"
						: "state-changed",
		);
	if (mentionsRead && !before.mentioned && afterMentioned) playOnce(element, "mention-arrived");
	if (before.state && agentWorks(before.state) && afterState === "idle")
		playFigure(element.querySelector(".figure"), "cheer");
}

function reconcile(parent: HTMLElement, children: readonly HTMLElement[]): void {
	const kept = new Set<Element>(children);
	for (const child of [...parent.children]) if (!kept.has(child)) child.remove();
	children.forEach((child, index) => {
		if (parent.children[index] !== child) parent.insertBefore(child, parent.children[index] ?? null);
	});
}

function partsFor(company: CompanyController, redraw: () => void): RailParts {
	let parts = railParts.get(company);
	if (!parts) {
		const searchToggle = h(
			"button",
			{ type: "button", class: "rail-search-toggle", "aria-haspopup": "dialog" },
			icon("search"),
		);
		const close = h("button", { type: "button", class: "icon-button rail-mobile-close" }, icon("close"));
		const sidebarToggle = h(
			"button",
			{
				type: "button",
				class: "icon-button rail-sidebar-toggle",
				"aria-controls": "company-navigation",
				"aria-expanded": "true",
				hidden: true,
			},
			icon("navigation"),
		);
		const add = h("a", { class: "rail-add icon-button", href: `#/c/${company.profile.profileId}/new` }, icon("plus"));
		const connection = h("div", { class: "rail-connection", role: "status", hidden: true });
		const list = h("div", { class: "rail-scroll", id: "rail-list-agents" });
		const dock = h("div", { class: "rail-dock" });
		const companyName = h("span", { class: "rail-company-name" });
		const companyWordmarkImage = h("img", {
			class: "rail-company-wordmark",
			alt: "",
			draggable: "false",
			hidden: true,
		});
		const companyButton = h(
			"button",
			{ type: "button", class: "rail-company", "aria-haspopup": "menu", "aria-expanded": "false" },
			companyWordmarkImage,
			companyName,
			h("span", { class: "rail-company-chevron", "aria-hidden": "true" }, icon("chevron-down")),
		);
		const companyWordmark = new CompanyWordmarkSlot(
			company.profile.profileId,
			companyButton,
			companyName,
			companyWordmarkImage,
			company.signal,
		);
		const apps = h(
			"button",
			{
				type: "button",
				class: "rail-apps icon-button",
				"aria-controls": "rail-apps-drawer",
				"aria-expanded": "false",
			},
			icon("grid"),
			h("span", { class: "rail-apps-dot", "aria-hidden": "true" }),
		);
		const appsGrid = h("div", { class: "rail-apps-grid" });
		const appsOwed = h("div", { class: "rail-apps-owed", hidden: true });
		const appsDrawer = h(
			"div",
			{ class: "rail-apps-drawer", id: "rail-apps-drawer", role: "group" },
			h("div", null, appsOwed, appsGrid),
		);
		const members = membersSection();
		const created: RailParts = {
			company: companyButton,
			companyWordmark,
			apps,
			appsDrawer,
			appsOwed,
			owedRows: new Map(),
			appsGrid,
			appsOpen: storedAppsOpen(company.profile.profileId),
			appsRoute: "",
			interfaceRows: new Map(),
			appsOrder: storedAppsOrder(company.profile.profileId),
			appTree: [],
			appTiles: [],
			newProgram: undefined,
			appRefused: new Set(),
			appLooks: new Map(),
			appGroupsOpen: storedGroupsOpen(company.profile.profileId),
			groupRows: new Map(),
			appKeysShown: undefined,
			appFolding: undefined,
			appsDrag: undefined as unknown as AppGridDrag,
			toolbar: h("div", { class: "rail-toolbar" }),
			close,
			sidebarToggle,
			add,
			searchToggle,
			list,
			connection,
			foot: h("div", { class: "rail-footer" }, connection),
			cofounderGroup: h("div", { class: "rail-cofounder", role: "group", "aria-label": "Co-Founder" }),
			pinnedGroup: h(
				"div",
				{ class: "rail-pinned", role: "group", "data-zone": "pinned" },
				h("span", { class: "rail-drop-slot" }),
			),
			sections: new Map(),
			unassigned: sectionParts("unassigned"),
			members: members.section,
			membersFold: members.fold,
			invite: h(
				"button",
				{ type: "button", class: "rail-row rail-row-invite" },
				h(
					"span",
					{ class: "rail-row-stand" },
					h("span", { class: "person-avatar invite-plus", "aria-hidden": "true" }, "+"),
				),
				h("span", { class: "rail-row-copy" }, h("strong")),
			),
			hiddenGroup: hiddenParts(() => created.redraw()),
			loading: undefined,
			empty: h("p", { class: "rail-empty" }),
			rows: new Map(),
			notices: new Map(),
			locale: "",
			connectionShown: "",
			collapsed: false,
			layoutKey: undefined,
			presenceElements: new Set(),
			selection: new RailSelection(),
			hover: new RailHover(list, company.signal),
			dock,
			dockHover: new RailHover(dock, company.signal, list),
			known: new Set(),
			settled: false,
			mentionsRead: false,
			drag: undefined as unknown as RailDrag,
			redraw,
		};
		created.members.title.addEventListener(
			"click",
			() => {
				const fold = created.membersFold;
				fold.open = !(fold.open || membersHeld(fold));
				fold.released = new Set(fold.holding);
				try {
					localStorage.setItem(MEMBERS_OPEN_KEY, fold.open ? "1" : "0");
				} catch {
					// WHY: storage can be blocked; the choice then lasts this visit.
				}
				paintMembersFold(created);
			},
			{ signal: company.signal },
		);
		created.invite.addEventListener(
			"click",
			() => {
				const invites = created.context?.invites;
				if (invites) openInviteSheet(company, invites, created.invite);
			},
			{ signal: company.signal },
		);
		(created as { drag: RailDrag }).drag = new RailDrag(list, () => dragHooks(company, created), company.signal);
		// The drawer's icons reorder by dragging (or Alt with an arrow); the order is the member's own, on this device.
		(created as { appsDrag: AppGridDrag }).appsDrag = new AppGridDrag(
			appsGrid,
			() => {
				const arranges = appsArrangeable(company);
				return {
					// While a reset is on its way nothing moves: what it brings back decides the order.
					canDrag: () => created.appsOpen && !created.apps.inert && !company.resettingSidebar(),
					drop: (order: string[], moved: string) => {
						// Where the cloud keeps the member's own arrangement, a move is a change of it; before, the order
						// is kept on this device.
						if (arranges) {
							moveInDrawer(company, created, order, moved);
							return;
						}
						created.appsOrder = order;
						storeAppsOrder(company.profile.profileId, order);
					},
					// Whatever changed while an icon was lifted draws now, the order kept or not.
					end: () => created.redraw(),
					...(arranges
						? {
								canMerge: (dragged: string, onto: string) => canMergeApps(created, dragged, onto),
								merge: (dragged: string, onto: string) => mergeApps(company, created, dragged, onto),
							}
						: {}),
				};
			},
			company.signal,
		);
		// A group's tile opens it into the grid, or folds it again (a drag's release is no click: the drag eats it).
		appsGrid.addEventListener(
			"click",
			(event) => {
				const tile = (event.target as Element).closest<HTMLElement>(".rail-app-group[data-app-key]");
				if (!tile) return;
				event.preventDefault();
				toggleAppGroup(company, created, groupIdOf(tile.dataset.appKey!));
			},
			{ signal: company.signal },
		);
		// The four windows open or close the interfaces; the choice is kept for this company on this device.
		apps.addEventListener(
			"click",
			() => {
				setAppsOpen(created, company.profile.profileId, !created.appsOpen);
				created.redraw();
			},
			{ signal: company.signal },
		);
		// The name opens the member's companies, this one checked, and New company under them. A press on the name
		// while its menu is open only closes it: the menu shuts on the press, before the click, so the press is noted
		// first (this listener is older than the menu's) and its click skipped.
		let pressClosesMenu = false;
		document.addEventListener(
			"pointerdown",
			(event) => {
				if (!created.toolbar.isConnected) return;
				pressClosesMenu =
					Boolean(openMenu()?.el.isConnected) &&
					companyButton.getAttribute("aria-expanded") === "true" &&
					event.target instanceof Node &&
					companyButton.contains(event.target);
			},
			{ capture: true, signal: company.signal },
		);
		companyButton.addEventListener(
			"pointerenter",
			() => {
				const profiles = created.context?.profiles;
				if (profiles && profiles.length > 1) created.context?.prefetchCompanyWordmarks?.(profiles);
			},
			{ signal: company.signal },
		);
		companyButton.addEventListener(
			"click",
			() => {
				if (pressClosesMenu) {
					pressClosesMenu = false;
					return;
				}
				if (openMenu()?.el.isConnected && companyButton.getAttribute("aria-expanded") === "true") return;
				const box = companyButton.getBoundingClientRect();
				const profiles = created.context?.profiles ?? [company.profile];
				if (profiles.length > 1) created.context?.prefetchCompanyWordmarks?.(profiles);
				companyButton.setAttribute("aria-expanded", "true");
				openContextMenu({
					label: t("Your companies"),
					x: box.left,
					y: box.bottom + 4,
					opener: companyButton,
					onClose: () => companyButton.setAttribute("aria-expanded", "false"),
					items: [
						...profiles.map(
							(profile): MenuEntry => ({
								label: companyDisplayName(profile.profileName),
								checked: profile.profileId === company.profile.profileId,
								select: () => {
									if (profile.profileId !== company.profile.profileId)
										location.hash = `#/c/${profile.profileId}`;
								},
							}),
						),
						{ kind: "separator" },
						...(created.context?.invites && company.store.get().team?.capabilities.manageMembers
							? [
									{
										label: t("Invite people"),
										icon: "friends",
										select: () => {
											const invites = created.context?.invites;
											if (invites) openInviteSheet(company, invites, companyButton);
										},
									},
								]
							: []),
						{
							label: t("New company"),
							icon: "plus",
							select: () => {
								location.hash = "#/new";
							},
						},
					],
				});
			},
			{ signal: company.signal },
		);
		add.addEventListener(
			"click",
			(event) => {
				if (!surfacesOf(company)) return;
				event.preventDefault();
				openNewInterface(company);
			},
			{ signal: company.signal },
		);
		searchToggle.addEventListener("click", () => openSearchWindow(company, created.context, searchToggle), {
			signal: company.signal,
		});
		list.addEventListener("contextmenu", (event) => openRailMenu(company, created, event), {
			signal: company.signal,
		});
		pressToOpenMenu(list, company.signal, (event) => openRailMenu(company, created, event));
		// A right-click on a page in the drawer hides it, as on an agent.
		appsDrawer.addEventListener("contextmenu", (event) => openDrawerMenu(company, created, event), {
			signal: company.signal,
		});
		pressToOpenMenu(appsDrawer, company.signal, (event) => openDrawerMenu(company, created, event));
		// Dragging has a keyboard twin: Alt with an arrow moves the focused agent, group chat or contact one place.
		list.addEventListener(
			"keydown",
			(event) => {
				const delta = matchesKey(event, "previous") ? -1 : matchesKey(event, "next") ? 1 : 0;
				const element = event.target as HTMLElement;
				const item = railItemOf(element);
				if (!event.altKey || !delta || !item) return;
				event.preventDefault();
				nudgeItem(company, element, item, delta);
			},
			{ signal: company.signal },
		);
		quietScroll(created.list);
		window.addEventListener(
			"qorpera-rail-resize",
			() => {
				if (!created.toolbar.isConnected) return;
				const rail = created.toolbar.parentElement;
				if (!rail || rail.hidden || isCollapsed(rail) === created.collapsed) return;
				created.redraw();
			},
			{ signal: company.signal },
		);
		parts = created;
		railParts.set(company, parts);
	}
	parts.redraw = redraw;
	// The parts outlive a language change: give them their words again and
	// build every row, notice and badge anew in the new language.
	const locale = presentationLocale();
	if (parts.locale !== locale) {
		parts.locale = locale;
		parts.company.title = t("Your companies");
		parts.apps.setAttribute("aria-label", t("Apps"));
		parts.apps.title = t("Apps");
		parts.appsDrawer.setAttribute("aria-label", t("Apps"));
		parts.interfaceRows = new Map();
		parts.pinnedGroup.setAttribute("aria-label", t("Pinned"));
		parts.membersFold.label.textContent = t("Members");
		parts.invite.querySelector("strong")!.textContent = t("Invite");
		const slot = parts.pinnedGroup.querySelector<HTMLElement>(".rail-drop-slot");
		if (slot) slot.textContent = t("Drop here to pin");
		parts.unassigned.title.textContent = t("Unassigned");
		parts.hiddenGroup.label.textContent = t("Hidden");
		parts.close.setAttribute("aria-label", t("Close company navigation"));
		parts.sidebarToggle.setAttribute("aria-label", t("Hide sidebar"));
		parts.sidebarToggle.title = t("Hide sidebar");
		parts.add.setAttribute("aria-label", t("New surface"));
		parts.add.title = t("New surface");
		parts.loading = undefined;
		parts.rows = new Map();
		parts.notices = new Map();
		parts.connectionShown = "";
	}
	return parts;
}

function statusDisc(look: AgentLook, className: string): HTMLElement | null {
	if (!look.disc) return null;
	// A failed run: the figure gives way to a red "!" until the failure is dealt with (styles/motion.css).
	if (look.disc === "failed") return h("span", { class: "alert-mark", "aria-hidden": "true" });
	return h("span", { class: className, "aria-hidden": "true" });
}

/** The link's name. No tooltip: the row already shows the name, and a hover
 * popup over every row was noise (Jonas, 9 Nov 2026). Any state also goes into the name,
 * which the compact rail needs: it hides the text beside the figure and the disc says
 * nothing aloud. What the agent waits on the member for is said too, while it works as
 * well, since the symbol the figure becomes says nothing aloud either. */
function railLabel(
	agent: Pick<AgentModel, "displayName" | "state" | "waiting" | "decisions"> & { mentioned?: boolean },
	look: AgentLook,
	idle?: IdleLine,
): { "aria-label": string } {
	// AGENT_LOOK keeps the English words; they are translated where they are drawn. A row's idle line, already in the
	// member's words, says the rest.
	const words = look.note ?? look.line;
	// Stopped at the member: what for takes the place of "Needs you"; with no words, "Needs you" says it alone.
	const decision = agent.state === "decision";
	const what = agent.waiting?.what;
	const waiting = what
		? t("Waiting for you: {what}", { what })
		: agent.waiting && !decision
			? t("Waiting for you")
			: undefined;
	const state = decision && what ? undefined : words ? t(words) : idle?.text;
	const mention = agent.mentioned ? t("You were mentioned") : undefined;
	const decisions = !agent.decisions
		? undefined
		: agent.decisions === 1
			? t("1 decision waits for you")
			: t("{count} decisions wait for you", { count: String(agent.decisions) });
	return { "aria-label": [agent.displayName, state, waiting, decisions, mention].filter(Boolean).join(" · ") };
}

/** An agent's figure on its stand in the rail: alive (it blinks and moves when left alone; the pointer over its row
 * moves nothing: Jonas, 13 Nov 2026, "It shouldn't be doing anything"), and asking when its
 * work waits on this member. Stopped at them, the figure becomes a "?" for a question to answer and a "!" for
 * anything else (an approval, a secret, a takeover, a draft, a decision with no words); working on something
 * else meanwhile, it comes back as that symbol between its spells of work. Its words are in the link's name. */
function railFigure(model: AgentModel, size: number, look: AgentLook): HTMLElement {
	const ask = model.waiting ? (model.waiting.kind === "question" ? "question" : "bang") : undefined;
	return agentFigure(model, model.displayName, {
		size,
		activity: look.figure,
		alive: true,
		ask: ask ?? (model.state === "decision" ? "bang" : undefined),
	});
}

/** "@" on a conversation where someone mentioned this member and they have not looked yet. */
function mentionBadge(mentioned: boolean | undefined): HTMLElement | null {
	return mentioned ? h("span", { class: "rail-mention", "aria-hidden": "true" }, "@") : null;
}

/* Each rail row is built from its model alone, and the model is also what decides
 * whether the row is rebuilt: whatever a row shows is in its key by construction.
 * Which row is current is set in place instead, since it changes with every navigation. */
interface AgentModel extends Pick<HostedStaffAgent, "id" | "displayName" | "templateId" | "appearance"> {
	state: AgentState;
	/** Someone mentioned this member in the agent's thread and they have not looked yet. */
	mentioned: boolean;
	/** The row's line while the agent does not work and needs no one (app/agent-line.ts), in the member's words. */
	idle?: IdleLine;
	/** Its work waits on this member (CompanyController.waitingFor): the newest item in a few words and its kind,
	 * when the cloud says. */
	waiting?: { what?: string; kind?: string };
	decisions?: number;
}
interface SessionModel {
	title: string;
	subtitle: string;
	kind: "Group chat" | "company";
	agents: HostedStaffAgent[];
	selected: boolean;
	/** A group chat's room: its row has a menu and, where the cloud places group chats, drags. */
	roomId?: string;
	mentioned: boolean;
}
function cofounderCard(model: AgentModel, href: string): HTMLElement {
	const look = AGENT_LOOK[model.state];
	return h(
		"a",
		{
			class: "cofounder-home",
			href,
			draggable: "false",
			"data-cofounder-id": model.id,
			...railLabel(model, look),
		},
		h(
			"span",
			{ class: "cofounder-stand" },
			railFigure(model, 82, look),
			statusDisc(look, "cofounder-status"),
			mentionBadge(model.mentioned),
			model.decisions
				? h("span", { class: "rail-decisions", "aria-hidden": "true" }, String(model.decisions))
				: null,
		),
		h("strong", null, model.displayName),
	);
}

/** A pinned group chat: the same square card, with the group's figures. */
function groupPinCard(model: SessionModel, href: string): HTMLElement {
	return h(
		"a",
		{
			class: "rail-pin rail-pin-group",
			href,
			draggable: "false",
			"data-room-id": model.roomId,
			"aria-label": [model.title, model.subtitle, model.mentioned ? t("You were mentioned") : ""]
				.filter(Boolean)
				.join(" · "),
		},
		h(
			"span",
			{ class: "rail-pin-stand" },
			groupChatAvatar(model.agents, { width: 62, height: 57, selected: model.selected }),
			mentionBadge(model.mentioned),
		),
		h("strong", { class: "rail-pin-name" }, model.title),
	);
}

/** A pinned agent: a square card with the figure over the name, as in Grok Bot. */
function pinCard(model: AgentModel, href: string): HTMLElement {
	const look = AGENT_LOOK[model.state];
	return h(
		"a",
		{
			class: "rail-pin",
			href,
			draggable: "false",
			"data-agent-id": model.id,
			style: `--agent-color: ${agentColor(model)}`,
			...railLabel(model, look),
		},
		h(
			"span",
			{ class: "rail-pin-stand" },
			railFigure(model, 52, look),
			statusDisc(look, "rail-row-status"),
			mentionBadge(model.mentioned),
		),
		h("strong", { class: "rail-pin-name" }, model.displayName),
	);
}

function agentRow(model: AgentModel, href: string): HTMLElement {
	const look = AGENT_LOOK[model.state];
	// Stopped at this member: what for, in the warning colour. A decision with no words (a proposal, a stopped run)
	// keeps "Needs you", in the same colour.
	const decision = model.state === "decision";
	const what = decision ? model.waiting?.what : undefined;
	const live = what ? t("Stopped: {what}", { what }) : stateLine(look);
	const line = live ?? model.idle?.text;
	const tone = decision ? "waiting" : live ? undefined : model.idle?.tone;
	return h(
		"a",
		{
			class: "rail-row rail-row-agent",
			href,
			draggable: "false",
			"data-agent-id": model.id,
			style: `--agent-color: ${agentColor(model)}`,
			...railLabel(model, look, model.idle),
		},
		h(
			"span",
			{ class: "rail-row-stand" },
			railFigure(model, 50, look),
			statusDisc(look, "rail-row-status"),
			mentionBadge(model.mentioned),
		),
		h(
			"span",
			{ class: "rail-row-copy" },
			h("strong", null, model.displayName),
			line ? h("small", tone ? { class: `rail-row-line is-${tone}` } : null, line) : null,
		),
	);
}

/** Another member of the company, as a contact: their face where an agent has a figure, green-dotted while they are
 * online, with how many of their messages wait. Under the name stands their newest unread message, else whether they
 * are online or when they last were. A row wherever an agent would be a row; in the pinned row a square card, the face
 * over the first name. */
interface MemberModel {
	userId: string;
	name: string;
	online: boolean;
	line: string;
	unread: number;
	/** Something waits: the count pops when it arrives, as a mention's badge does. */
	mentioned: boolean;
	go?: string;
}
function memberRow(model: MemberModel, href: string): HTMLElement {
	return h(
		"a",
		{
			class: "rail-row rail-row-member",
			href: model.go ?? href,
			draggable: "false",
			"data-member-id": model.userId,
			"aria-label": memberLabel(model),
		},
		h(
			"span",
			{ class: "rail-row-stand" },
			personFace(model.name, model.userId, model.online),
			countBadge(model.unread),
		),
		h(
			"span",
			{ class: "rail-row-copy" },
			h("strong", null, model.name),
			model.line ? h("small", null, model.line) : null,
		),
	);
}

function memberLabel(model: MemberModel): string {
	return [model.name, model.line, model.unread ? t("Unread: {count}", { count: model.unread }) : ""]
		.filter(Boolean)
		.join(" · ");
}
function memberCard(model: MemberModel, href: string): HTMLElement {
	return h(
		"a",
		{
			class: "rail-pin rail-pin-member",
			href: model.go ?? href,
			draggable: "false",
			"data-member-id": model.userId,
			"aria-label": memberLabel(model),
		},
		h(
			"span",
			{ class: "rail-pin-stand" },
			personFace(model.name, model.userId, model.online),
			countBadge(model.unread),
		),
		h("strong", { class: "rail-pin-name" }, model.name.trim().split(/\s+/)[0] ?? model.name),
	);
}

function sessionRow(model: SessionModel, href: string): HTMLElement {
	return h(
		"a",
		{
			class: model.kind === "Group chat" ? "rail-row rail-row-group" : "rail-row",
			href,
			"aria-label": [model.title, model.subtitle, model.mentioned ? t("You were mentioned") : ""]
				.filter(Boolean)
				.join(" · "),
			...(model.roomId ? { draggable: "false", "data-room-id": model.roomId } : {}),
		},
		h(
			"span",
			{ class: "rail-row-stand" },
			model.kind === "Group chat"
				? groupChatAvatar(model.agents, { width: 60, height: 55, selected: model.selected })
				: h("span", { class: "avatar small" }, model.title.slice(0, 1).toUpperCase()),
			mentionBadge(model.mentioned),
		),
		h("span", { class: "rail-row-copy" }, h("strong", null, model.title), h("small", null, model.subtitle)),
	);
}

export function renderRail(container: HTMLElement, company: CompanyController, context: ShellContext): void {
	const parts = partsFor(company, () => renderRail(container, company, context));
	// A lifted row keeps the rail still: the rows make way for it by hand (ui/rail-drag.ts), and what changed
	// meanwhile draws when it is let go.
	if (parts.drag.dragging) return;
	const restoreFocus = preserveAccountFocus();
	const route = context.route;
	const state = company.store.get();
	const profileId = company.profile.profileId;
	const activeSessionId = route.name === "company" && route.section === "chat" ? route.id : undefined;
	const activeStaffId = route.name === "company" && route.section === "staff" ? route.id : undefined;
	let sessionsCache = parts.sessionsCache;
	if (!sessionsCache || sessionsCache.sessions !== state.sessions) {
		const primary = new Map<string, HostedSession>();
		const fallback = new Map<string, HostedSession>();
		for (const session of state.sessions) {
			const staffId = session.staffAgentId;
			if (!staffId) continue;
			if (isAgentThreadSession(session)) {
				if (!primary.has(staffId)) primary.set(staffId, session);
			} else if (!primary.has(staffId) && !fallback.has(staffId) && isPrimaryStaffSession(session)) {
				fallback.set(staffId, session);
			}
		}
		sessionsCache = { sessions: state.sessions, primary, fallback };
		parts.sessionsCache = sessionsCache;
	}
	const sessionOf = (staffId: string) => sessionsCache.primary.get(staffId) ?? sessionsCache.fallback.get(staffId);
	const isActive = (staffId: string) =>
		activeStaffId === staffId || (activeSessionId !== undefined && sessionOf(staffId)?.sessionId === activeSessionId);
	const cofounderSessionId = state.organization?.cofounder.memberSessionId;
	const section = route.name === "company" ? route.section : undefined;
	// WHY: Surfaces lists Inbox, Money, Members and Databases in the rail itself; the old icon drawer above the
	// Co-Founder duplicated them, so a surface-first rail folds it (and its grid button) away and skips drawing it.
	const surfaces = surfacesOf(company);
	container.classList.toggle("has-surface-rail", surfaces !== undefined);
	const sessionRail =
		surfaces && !companySessionsOf(company)?.state.missing ? sessionRailFor(company, context.openPlans) : undefined;
	let legacyDrawerData:
		| {
				readonly interfacesShown: readonly CompanyInterface[];
				readonly owed: { websites: readonly CompanySite[]; apps: readonly CompanyApp[] };
				readonly postedApps: readonly CompanyApp[];
				readonly concepts: number;
		  }
		| undefined;
	if (surfaces !== undefined) {
		parts.apps.hidden = true;
		parts.apps.setAttribute("aria-expanded", "false");
		parts.apps.classList.remove("is-open");
		parts.appsDrawer.hidden = true;
		parts.appsDrawer.classList.remove("is-open");
		parts.appsDrawer.inert = true;
		if (parts.interfaceRows.size > 0 || parts.owedRows.size > 0 || parts.groupRows.size > 0) {
			parts.interfaceRows.clear();
			parts.owedRows.clear();
			parts.groupRows.clear();
			parts.appLooks = new Map();
			parts.appsGrid.replaceChildren();
			parts.appsOwed.replaceChildren();
			parts.appsOwed.hidden = true;
			parts.appKeysShown = undefined;
		}
	} else {
		const interfacesShown = companyInterfaces(company);
		const owed = owedViews(state.siteList ?? [], state.apps ?? [], state.sitesTakenDown);
		const owedAppsSet = new Set(owed.apps);
		const postedApps = (state.apps ?? []).filter(
			(app) =>
				app.manifest?.posted === true &&
				!app.manifest.concept &&
				!(state.whatsNew && app.name === "whats-new") &&
				!owedAppsSet.has(app),
		);
		const concepts = companyConcepts(state.apps ?? []).length;
		const hasApps =
			interfacesShown.length > 0 ||
			postedApps.length > 0 ||
			concepts > 0 ||
			state.whatsNew !== undefined ||
			owed.websites.length > 0 ||
			owed.apps.length > 0;
		const routeKey = route.name === "company" ? `${route.section}/${route.id ?? ""}` : "";
		if (routeKey !== parts.appsRoute) {
			parts.appsRoute = routeKey;
			if (
				(section === "interface" ||
					section === "app" ||
					section === "whats-new" ||
					section === "site" ||
					section === "new-program") &&
				!parts.appsOpen
			)
				setAppsOpen(parts, profileId, true);
		}
		const appsOpen = hasApps && parts.appsOpen;
		parts.apps.hidden = !hasApps;
		parts.apps.setAttribute("aria-expanded", String(appsOpen));
		parts.apps.classList.toggle("is-open", appsOpen);
		parts.appsDrawer.hidden = !hasApps;
		parts.appsDrawer.classList.toggle("is-open", appsOpen);
		parts.appsDrawer.inert = !appsOpen;
		legacyDrawerData = { interfacesShown, owed, postedApps, concepts };
	}
	parts.companyWordmark.update(company.profile.profileName, surfaces, surfacesDisabledOf(company));
	const searchLabel = `${t("Search")} (${shortcutLabel()})`;
	parts.searchToggle.setAttribute("aria-label", t("Search"));
	parts.searchToggle.setAttribute("aria-keyshortcuts", SEARCH_SHORTCUT);
	parts.searchToggle.title = searchLabel;
	searchTarget = { company, parts };
	const reattachedRail = parts.list.parentElement !== container;
	const { toolbar, close, sidebarToggle, apps, searchToggle, add } = parts;
	reconcile(
		toolbar,
		container.closest(".rail-website")
			? [close, sidebarToggle, parts.company, apps, searchToggle, add]
			: [close, parts.company, apps, searchToggle, add, sidebarToggle],
	);
	reconcile(container, [
		parts.toolbar,
		parts.appsDrawer,
		parts.list,
		...(sessionRail ? [sessionRail.places] : []),
		parts.foot,
	]);
	parts.collapsed = isCollapsed(container);
	parts.close.hidden = !context.navigation;
	parts.close.onclick = context.navigation?.toggle ?? null;
	parts.sidebarToggle.hidden = !context.sidebar;
	parts.sidebarToggle.setAttribute("aria-expanded", String(!context.sidebar?.hidden));
	parts.sidebarToggle.onclick = context.sidebar?.toggle ?? null;
	parts.add.hidden = sessionRail !== undefined || state.team?.capabilities.write === false;
	if (section === "new") parts.add.setAttribute("aria-current", "page");
	else parts.add.removeAttribute("aria-current");

	if (legacyDrawerData) {
		drawInterfaces(
			parts,
			company,
			legacyDrawerData.interfacesShown,
			legacyDrawerData.postedApps,
			legacyDrawerData.concepts,
			route,
		);
		drawOwed(parts, company, legacyDrawerData.owed, route);
	}
	parts.context = context;
	const active = state.staff.filter((agent) => agent.employmentStatus === "active");
	const cofounderId = company.cofounderId();
	const cofounder = cofounderId ? company.staffById(cofounderId) : undefined;
	const focusables = () => [
		...parts.list.querySelectorAll<HTMLElement>("a[href], a[data-href], button, [tabindex='0']"),
	];
	const focused =
		document.activeElement instanceof HTMLElement && parts.list.contains(document.activeElement)
			? document.activeElement
			: null;
	const index = focused ? focusables().indexOf(focused) : -1;
	let successor: HTMLElement | undefined;
	const rows = new Map<string, RowEntry>();
	const activeStates: Array<{ element: HTMLElement; current: boolean; key: string }> = [];
	let anyRowRebuilt = false;
	const row = <M>(
		key: string,
		href: string,
		model: M,
		shown: string,
		current: boolean,
		build: (model: M, href: string) => HTMLElement,
		meta?: { readonly state?: AgentState; readonly mentioned?: boolean },
	) => {
		const kept = parts.rows.get(key);
		let entry: RowEntry;
		if (kept?.shown === shown && !hasUnavailableMotion(kept.figures)) {
			entry = kept;
		} else {
			const element = build(model, href);
			const figures = [...element.querySelectorAll(".figure")];
			entry = {
				shown,
				element,
				figures,
				...(meta?.state !== undefined ? { state: meta.state } : {}),
				...(meta?.mentioned !== undefined ? { mentioned: meta.mentioned } : {}),
			};
			anyRowRebuilt = true;
			if (kept && kept.element === focused) successor = element;
			if (parts.settled)
				changedRow(kept, meta?.state, meta?.mentioned, element, !parts.known.has(href), parts.mentionsRead);
		}
		rows.set(key, entry);
		activeStates.push({ element: entry.element, current, key });
		return entry.element;
	};
	const mentionedIn = (sessionId: string | undefined) => Boolean(sessionId && state.mentions?.[sessionId]);
	const agentModel = (agent: HostedStaffAgent): AgentModel => {
		// A figure or colour just picked on the agent's card shows here before its save lands.
		const look = state.looks?.[agent.id];
		const shown = look
			? { ...agent, appearance: { ...agent.appearance, creature: look.figure, color: look.color } }
			: agent;
		const figure = figureFor(shown);
		const activity = company.agentState(agent.id);
		const waiting = company.waitingFor(agent.id);
		return {
			id: agent.id,
			displayName: agent.displayName,
			templateId: agent.templateId,
			// Resolved, so the pick and the roster's words for it once saved (a colour's name, no colour for the
			// figure's own shade) are one cache key, and the row is kept when the save lands.
			appearance: { color: agentColor(shown, figure), shape: "", creature: figure },
			// State is part of the cache key, including idle/failed transitions with the same figure.
			state: activity,
			...(activity === "idle" || activity === "failed"
				? {
						idle: idleLine({
							failed: activity === "failed",
							restingUntil: company.pausedRunFor(agent.id)?.paused?.until,
							note: state.agentNotes?.[agent.id],
							hiredAt: agent.createdAt,
						}),
					}
				: {}),
			mentioned: mentionedIn(
				agent.id === cofounder?.id && cofounderSessionId ? cofounderSessionId : sessionOf(agent.id)?.sessionId,
			),
			...(waiting
				? {
						waiting: {
							...(waiting.what ? { what: waiting.what } : {}),
							...(waiting.kind ? { kind: waiting.kind } : {}),
						},
					}
				: {}),
			...(agent.id === cofounder?.id && state.openDecisions ? { decisions: state.openDecisions } : {}),
		};
	};
	const surfaceRail = surfaceRailFor(company);
	const cofounderModel = cofounder ? agentModel(cofounder) : undefined;
	const cofounderElement =
		cofounder && cofounderModel && !sessionRail
			? row(
					`#/c/${profileId}`,
					`#/c/${profileId}`,
					cofounderModel,
					agentModelKey(cofounderModel),
					Boolean(
						section === "home" ||
							(cofounderSessionId && activeSessionId === cofounderSessionId) ||
							isActive(cofounder.id),
					),
					cofounderCard,
					{ state: cofounderModel.state, mentioned: cofounderModel.mentioned },
				)
			: null;
	// The sidebar: this member's pins and hidden agents and group chats, the company's
	// sections. A cloud without it shows every agent in one list, as before; one that
	// places agents only lists the group chats after them.
	const sidebar = state.sidebarUnavailable ? undefined : state.sidebar;
	// The company's other members, each a contact that opens this member's chat with them (Jonas, 10 Nov 2026). None
	// alone in the company, on a cloud without member chats, or before the first read. A contact stands where its
	// member put it (app/rail-contacts.ts): in the Members group, in the order the members joined, until then.
	const activeMemberId = route.name === "company" && route.section === "member" ? route.id?.toLowerCase() : undefined;
	const memberChats = state.memberChatsUnavailable ? undefined : state.memberChats;
	const { others, contacts } = companyContacts(company);
	const contactOf = new Map(contacts.map((contact) => [contact.userId, contact]));
	const contactsIn = (zone: string) => contacts.filter((contact) => contact.zone === zone);
	const memberElement = (userId: string, keyPrefix = "", build = memberRow) => {
		const member = others.get(userId)!;
		const chat = memberChats![userId]!;
		const presence = memberPresence(state, userId);
		const href = `#/c/${profileId}/member/${userId}`;
		const waiting =
			chat.unread > 0 && chat.last?.authorUserId === userId
				? (chat.last.text ??
					(chat.last.images?.length === 1
						? t("Photo")
						: chat.last.images?.length
							? t("{count} photos", { count: String(chat.last.images.length) })
							: undefined))
				: undefined;
		const where = waiting || !presence?.online ? undefined : personWhereIn(company, userId);
		const model: MemberModel = {
			userId,
			name: member.displayName,
			online: presence?.online === true,
			line: waiting ?? where?.label ?? presence?.text ?? "",
			unread: chat.unread,
			mentioned: chat.unread > 0,
			...(where ? { go: where.href } : {}),
		};
		return row(`${keyPrefix}${href}`, href, model, memberModelKey(model), activeMemberId === userId, build, {
			mentioned: model.mentioned,
		});
	};
	const roster = company.sidebarRoster();
	const rosterSet = new Set(roster);
	const rooms = company.groupChatRooms();
	const placedRooms: ReadonlyMap<string, HostedSession> = sidebar?.groupChats ? rooms : new Map();
	const pinned = (sidebar?.pinned ?? []).filter((itemId) => rosterSet.has(itemId));
	const pinnedSet = new Set(pinned);
	const hidden = new Set(sidebar?.hidden ?? []);
	const sectionNames = sidebar?.sections ?? [];
	const sectionIdSet = new Set(sectionNames.map((item) => item.sectionId));
	const surfacesStore = surfacesOf(company);
	const foldedAgents = surfacesStore?.state.foldedAgentIds ?? {};
	const shown = (agent: HostedStaffAgent | undefined): agent is HostedStaffAgent =>
		Boolean(agent) && !foldedAgents[agent!.id] && !hidden.has(agent!.id);
	const roomShown = (roomId: string) => !hidden.has(roomId);
	const contactShown = (contact: RailContact) => !contact.hidden;
	const agentElement = (agent: HostedStaffAgent) => {
		const model = agentModel(agent);
		return row(
			`#/c/${profileId}/staff/${agent.id}`,
			`#/c/${profileId}/staff/${agent.id}`,
			model,
			agentModelKey(model),
			isActive(agent.id),
			agentRow,
			{ state: model.state, mentioned: model.mentioned },
		);
	};
	const roomModel = (session: HostedSession, roomId: string): SessionModel => ({
		title: session.title,
		subtitle: state.groups?.[String(session.executionScope?.roomId)]?.subtitle ?? t("Group chat"),
		kind: "Group chat",
		agents: company.groupAgents(session.sessionId),
		selected: activeSessionId === session.sessionId,
		roomId,
		mentioned: mentionedIn(session.sessionId),
	});
	const roomElement = (roomId: string, keyPrefix = "", build = sessionRow) => {
		const session = placedRooms.get(roomId)!;
		const href = `#/c/${profileId}/chat/${session.sessionId}`;
		const model = roomModel(session, roomId);
		return row(
			`${keyPrefix}${href}`,
			href,
			model,
			sessionModelKey(model),
			activeSessionId === session.sessionId,
			build,
			{
				mentioned: model.mentioned,
			},
		);
	};
	const pinnedElements = surfaceRail
		? []
		: weave(pinned, contactsIn("pinned")).flatMap((itemId) => {
				const contact = contactOf.get(itemId);
				if (contact) return contactShown(contact) ? [memberElement(itemId, "pin:", memberCard)] : [];
				if (placedRooms.has(itemId)) return roomShown(itemId) ? [roomElement(itemId, "pin:", groupPinCard)] : [];
				const agent = company.staffById(itemId);
				if (!shown(agent)) return [];
				const model = agentModel(agent);
				return [
					row(
						`pin:#/c/${profileId}/staff/${agent.id}`,
						`#/c/${profileId}/staff/${agent.id}`,
						model,
						agentModelKey(model),
						isActive(agent.id),
						pinCard,
						{ state: model.state, mentioned: model.mentioned },
					),
				];
			});
	// A container's rows: the company's order of its agents and group chats, with the member's contacts woven in
	// before the pinned and hidden ones are left out, so a contact keeps its place beside one that is pinned or hidden.
	const inContainer = (sectionId: string | undefined) =>
		weave(
			sidebar ? containerOrder(sidebar, sectionId, roster) : sectionId ? [] : roster,
			contactsIn(sectionId ? `section:${sectionId}` : "unassigned"),
		)
			.filter((itemId) => !pinnedSet.has(itemId))
			.flatMap((itemId) => {
				const contact = contactOf.get(itemId);
				if (contact) return contactShown(contact) ? [memberElement(itemId)] : [];
				if (placedRooms.has(itemId)) return roomShown(itemId) ? [roomElement(itemId)] : [];
				const agent = company.staffById(itemId);
				return shown(agent) ? [agentElement(agent)] : [];
			});
	// The Members group: the contacts their member has put nowhere else, the dragged ones first, then as they joined.
	const memberIds = weave([], contactsIn(MEMBERS_ZONE)).filter((userId) => contactShown(contactOf.get(userId)!));
	const memberRows = memberIds.map((userId) => memberElement(userId));
	const sectionGroups = surfaceRail
		? []
		: (sidebar?.sections ?? []).map((item) => {
				let group = parts.sections.get(item.sectionId);
				if (!group) {
					group = sectionParts(`section:${item.sectionId}`, item.sectionId);
					parts.sections.set(item.sectionId, group);
				}
				return { group, name: item.name, rows: inContainer(item.sectionId) };
			});
	for (const [sectionId] of parts.sections) if (!sectionIdSet.has(sectionId)) parts.sections.delete(sectionId);
	const hiddenItems = roster.filter((itemId) => hidden.has(itemId));
	// With them, the pages an owner or admin hid, for owners and admins: from here they show them again.
	const hiddenPages = hiddenInterfaces(company);
	// And the contacts the member hid. A hidden contact can still write: how many of their messages wait stands on
	// the fold, so nothing a person sent goes unseen.
	const hiddenContacts = contacts.filter((contact) => contact.hidden);
	const hiddenUnread = hiddenContacts.reduce((sum, contact) => sum + (memberChats?.[contact.userId]?.unread ?? 0), 0);
	const hiddenCount = hiddenItems.length + hiddenPages.length + hiddenContacts.length;
	const hiddenGroup = parts.hiddenGroup;
	const hiddenRowElements = hiddenGroup.open
		? [
				...hiddenPages.map((entry) =>
					row(
						`hidden-page:${entry.name}`,
						"",
						{ name: entry.name, title: entry.file.name, emblem: entry.file.emblem },
						`${entry.name}\0${entry.file.name}\0${entry.file.emblem ?? ""}`,
						false,
						hiddenPageRow,
					),
				),
				...hiddenItems.flatMap((itemId) => {
					if (placedRooms.has(itemId)) return [roomElement(itemId, "hidden:")];
					const agent = company.staffById(itemId);
					if (!agent) return [];
					const model = agentModel(agent);
					return [
						row(
							`hidden:#/c/${profileId}/staff/${agent.id}`,
							`#/c/${profileId}/staff/${agent.id}`,
							model,
							agentModelKey(model),
							isActive(agent.id),
							agentRow,
							{ state: model.state, mentioned: model.mentioned },
						),
					];
				}),
				...hiddenContacts.map((contact) => memberElement(contact.userId, "hidden:")),
			]
		: [];
	const activeStaffIds = new Set(active.map((agent) => agent.id));
	const unassignedRows = surfaceRail
		? []
		: [
				...inContainer(undefined),
				...state.sessions
					.filter(
						(session) =>
							session.status === "open" &&
							!isAgentPairSession(session) &&
							!placedRooms.has(String(session.executionScope?.roomId).toLowerCase()) &&
							(!session.staffAgentId ||
								!activeStaffIds.has(session.staffAgentId) ||
								(session.executionScope &&
									("group" in session.executionScope ||
										("roomId" in session.executionScope && session.executionScope.agentThread !== true)))),
					)
					.map((session) => {
						const roomId = isGroupChat(session)
							? String(session.executionScope?.roomId).toLowerCase()
							: undefined;
						const href = `#/c/${profileId}/chat/${session.sessionId}`;
						const model: SessionModel =
							roomId && UUID_PATTERN.test(roomId)
								? roomModel(session, roomId)
								: {
										title: session.title,
										subtitle: isGroupChat(session)
											? (state.groups?.[String(session.executionScope?.roomId)]?.subtitle ?? t("Group chat"))
											: t("company"),
										kind: isGroupChat(session) ? ("Group chat" as const) : ("company" as const),
										agents: company.groupAgents(session.sessionId),
										selected: activeSessionId === session.sessionId,
										mentioned: mentionedIn(session.sessionId),
									};
						return row(
							href,
							href,
							model,
							sessionModelKey(model),
							activeSessionId === session.sessionId,
							sessionRow,
							{
								mentioned: model.mentioned,
							},
						);
					}),
			];
	// An error notice is built again only when its text changes, so it is not announced again.
	const notices = new Map<string, { text: string; element: HTMLElement }>();
	const errorNotice = (about: string, text: string | undefined, retry: () => HTMLElement) => {
		if (!text) return null;
		const kept = parts.notices.get(about);
		const entry = kept?.text === text ? kept : { text, element: notice("danger", text, retry()) };
		notices.set(about, entry);
		return entry.element;
	};
	const connectionNotice = () => {
		if (!state.connectionLost) return null;
		const text = t("Can't reach Qorpera. Trying again…");
		const kept = parts.notices.get("connection");
		const entry = kept?.text === text ? kept : { text, element: notice("neutral", text) };
		notices.set("connection", entry);
		return entry.element;
	};
	// After Reset sidebar: one line with Undo, until dismissed or the sidebar changes again.
	const resetNotice = () => {
		if (!state.sidebarReset) return null;
		const text = t("Sidebar reset to {company}'s.", { company: companyInSentence(company.profile.profileName) });
		const kept = parts.notices.get("reset");
		const entry =
			kept?.text === text
				? kept
				: {
						text,
						element: notice(
							"neutral",
							text,
							button(t("Undo"), () => void undoSidebarReset(company, parts), { small: true }),
							button(t("Dismiss"), () => company.store.set({ sidebarReset: undefined }), { small: true }),
						),
					};
		// Undo is pressed once: it waits while its request is on its way.
		const undo = entry.element.querySelector("button");
		if (undo) undo.disabled = state.sidebarReset.undoing === true;
		notices.set("reset", entry);
		return entry.element;
	};
	const anyRows =
		memberRows.length +
		pinnedElements.length +
		unassignedRows.length +
		hiddenCount +
		sectionGroups.reduce((n, g) => n + g.rows.length, 0);
	const waiting = (state.loading || state.connectionLost) && !state.staff.length;
	if (!waiting) parts.loading = undefined;
	else parts.loading ??= railListSkeleton();
	const empty = !state.loading && !state.connectionLost && !cofounderElement && !anyRows ? t("No agents yet.") : null;
	const listNotices = [
		connectionNotice(),
		errorNotice("sessions", state.sessionsError, () =>
			button(t("Retry conversations"), () => void company.refreshSessions(), { small: true }),
		),
		// Group details are decoration (names and figures of a group chat) and are read
		// again with every conversation refresh. A failure never shows in the rail: the
		// text would name cloud machinery, and there is nothing for the member to do.
		errorNotice("company", state.error, () =>
			button(t("Retry company"), () => void company.refreshAll(), { small: true }),
		),
		errorNotice("rail", state.railError, () =>
			button(t("Dismiss"), () => company.reportRailError(undefined), { small: true }),
		),
		resetNotice(),
	];
	const sectioned = sectionGroups.length > 0;
	const placing = state.memberContactPlacing === true && contacts.length > 0;
	const activeSurfaceSlug = route.name === "company" && route.section === "surface" ? route.id : undefined;
	const rowKeyOf = (el: HTMLElement) => el.getAttribute("data-href") ?? el.dataset.interfacePage ?? "";
	const layoutParts: string[] = [
		parts.collapsed ? "1" : "0",
		sidebar ? "1" : "0",
		surfaceRail ? (activeSurfaceSlug ?? "") : "",
		cofounderElement ? rowKeyOf(cofounderElement) : "",
		sectioned ? "1" : "0",
		placing ? "1" : "0",
		context.invites && state.team?.capabilities.manageMembers ? "1" : "0",
		hiddenGroup.open ? "1" : "0",
		String(hiddenCount),
		String(hiddenUnread),
		waiting ? "1" : "0",
		empty ?? "",
	];
	for (const entry of activeStates) if (entry.current) layoutParts.push(`cur:${entry.key}`);
	for (const el of pinnedElements) layoutParts.push(`pin:${rowKeyOf(el)}`);
	for (const { group, name, rows: sectionRows } of sectionGroups) {
		layoutParts.push(`sec:${group.title.dataset.sectionId ?? ""}:${name}`);
		for (const el of sectionRows) layoutParts.push(`sr:${rowKeyOf(el)}`);
	}
	for (const el of unassignedRows) layoutParts.push(`un:${rowKeyOf(el)}`);
	for (const el of memberRows) layoutParts.push(`mb:${rowKeyOf(el)}`);
	for (const el of hiddenRowElements) layoutParts.push(`hd:${rowKeyOf(el)}`);
	for (const [about, entry] of notices) layoutParts.push(`nt:${about}:${entry.text}`);
	const layoutKey = layoutParts.join("\x1f");
	const shouldMeasure =
		parts.layoutKey !== undefined &&
		(layoutKey !== parts.layoutKey || anyRowRebuilt || Boolean(parts.selection.moving));
	let places: ReturnType<typeof measureRows>;
	if (shouldMeasure) {
		parts.selection.measure(parts.list);
		places = measureRows(parts.list);
	}
	for (const { element, current } of activeStates) {
		if (element.classList.contains("active") !== current) element.classList.toggle("active", current);
		if (current) {
			if (element.getAttribute("aria-current") !== "page") element.setAttribute("aria-current", "page");
		} else if (element.hasAttribute("aria-current")) {
			element.removeAttribute("aria-current");
		}
	}
	hiddenGroup.count.textContent = String(hiddenCount);
	hiddenGroup.count.hidden = hiddenGroup.open;
	// Empty with nothing waiting, so the fold reads as its name and its count alone.
	hiddenGroup.unread.textContent = hiddenUnread === 0 ? "" : hiddenUnread > 99 ? "99+" : String(hiddenUnread);
	hiddenGroup.unread.hidden = hiddenUnread === 0 || hiddenGroup.open;
	hiddenGroup.chevron.hidden = !hiddenGroup.open;
	hiddenGroup.toggle.setAttribute("aria-expanded", String(hiddenGroup.open));
	hiddenGroup.toggle.setAttribute(
		"aria-label",
		[t("Hidden: {count}", { count: hiddenCount }), hiddenUnread ? t("Unread: {count}", { count: hiddenUnread }) : ""]
			.filter(Boolean)
			.join(" · "),
	);
	hiddenGroup.list.hidden = !hiddenGroup.open;
	reconcile(hiddenGroup.list, hiddenRowElements);
	if (empty && parts.empty.textContent !== empty) parts.empty.textContent = empty;
	// Drop zones exist only where the sidebar does; while searching, only rows that match show.
	const zone = (element: HTMLElement, on: boolean) => {
		const value = element.dataset.zone ?? "";
		if (on) element.dataset.dropZone = value;
		else delete element.dataset.dropZone;
	};
	zone(parts.pinnedGroup, Boolean(sidebar));
	parts.pinnedGroup.classList.toggle("is-empty", !pinnedElements.length);
	reconcile(parts.pinnedGroup, [...pinnedElements, parts.pinnedGroup.querySelector<HTMLElement>(".rail-drop-slot")!]);
	// A section title opens its menu from the keyboard only for members who can change it;
	// for everyone else it is just a label, never a tab stop.
	const organize = canOrganize(company);
	for (const { group, name, rows: sectionRows } of sectionGroups) {
		if (group.title.textContent !== name) group.title.textContent = name;
		zone(group.el, true);
		reconcile(group.list, sectionRows);
		if (organize) {
			group.title.tabIndex = 0;
			group.title.setAttribute("role", "button");
			group.title.setAttribute("aria-haspopup", "menu");
		} else {
			group.title.removeAttribute("tabindex");
			group.title.removeAttribute("role");
			group.title.removeAttribute("aria-haspopup");
		}
	}
	zone(parts.unassigned.el, Boolean(sidebar));
	parts.unassigned.title.hidden = !sectioned;
	// With no one in it, Unassigned is not a category: its title shows only while an agent
	// is dragged, so it can still be dropped there (styles/app.css).
	parts.unassigned.el.classList.toggle("is-empty", !unassignedRows.length);
	// Without sections the list is not a group: nothing would name it but a hidden title.
	if (sectioned) {
		parts.unassigned.el.setAttribute("role", "group");
		parts.unassigned.el.setAttribute("aria-labelledby", parts.unassigned.title.id);
	} else {
		parts.unassigned.el.removeAttribute("role");
		parts.unassigned.el.removeAttribute("aria-labelledby");
	}
	reconcile(parts.unassigned.list, unassignedRows);
	const canInvite = Boolean(context.invites && state.team?.capabilities.manageMembers);
	const people = memberRows.length + Number(canInvite);
	zone(parts.members.el, placing);
	parts.members.el.classList.toggle("is-empty", !people);
	reconcile(parts.members.list, canInvite ? [...memberRows, parts.invite] : memberRows);
	const membersFold = parts.membersFold;
	membersFold.rowCount = memberRows.length;
	membersFold.holding = memberIds.filter(
		(userId) => userId === activeMemberId || (memberChats?.[userId]?.unread ?? 0) > 0,
	);
	membersFold.released = new Set(membersFold.holding.filter((userId) => membersFold.released.has(userId)));
	paintMembersFold(parts);
	surfaceRail?.update(activeSurfaceSlug);
	sessionRail?.update({
		home: section === "home" || section === "agreement",
		...(route.name === "company" && (section === "thread" || section === "session") && route.id
			? { id: route.id }
			: {}),
		...(section === "letters" ? { slug: "letters" } : activeSurfaceSlug ? { slug: activeSurfaceSlug } : {}),
		members: {
			people,
			unread: memberIds.reduce((sum, userId) => sum + (memberChats?.[userId]?.unread ?? 0), 0),
			active: activeMemberId !== undefined,
		},
	});
	const plain = sessionRail && threadsOn(company) ? sessionRail.plain : undefined;
	const showsMembers = (people > 0 || placing) && (!plain || sessionRail?.membersOpen === true);
	parts.members.el.classList.toggle("is-opened-below", plain !== undefined);
	const interfaces =
		surfaceRail && sessionRail && !plain ? interfacesFoldFor(company, surfaceRail, parts.collapsed) : undefined;
	const companyAgents = active.filter(
		(agent) => agent.id !== cofounderId && !foldedAgents[agent.id] && !hidden.has(agent.id),
	);
	const workingStaff = companyAgents.filter((agent) => agentWorks(company.agentState(agent.id)));
	const scheduledStaff = companyAgents.filter(
		(agent) => !agentWorks(company.agentState(agent.id)) && Boolean(state.agentNotes?.[agent.id]?.next),
	);
	const idleStaff = companyAgents.filter(
		(agent) => !agentWorks(company.agentState(agent.id)) && !state.agentNotes?.[agent.id]?.next,
	);
	const activeAgentId =
		context.route.name === "company" && context.route.section === "staff"
			? context.route.id
			: activeSessionId
				? (state.sessions.find((session) => session.sessionId === activeSessionId)?.staffAgentId ?? undefined)
				: undefined;
	const agentsHub =
		surfaceRail && !plain
			? syncAgentsHub(company, {
					profileId,
					activeAgentId,
					workingStaff,
					scheduledStaff,
					idleStaff,
				})
			: null;
	// Collapsed, where section titles hide, a short line parts each group of agents from the
	// group above it: never under the Co-Founder, never around a section with no one in it.
	let above = interfaces !== undefined || (surfaceRail ? agentsHub !== null : pinnedElements.length > 0);
	for (const [element, count] of [
		...sectionGroups.map(({ group, rows: sectionRows }) => [group.el, sectionRows.length] as const),
		[parts.unassigned.el, unassignedRows.length] as const,
		[parts.members.el, people] as const,
	]) {
		element.classList.toggle("rail-divided", above && count > 0);
		above ||= count > 0;
	}
	reconcile(parts.cofounderGroup, cofounderElement ? [cofounderElement] : []);
	const legacyNodes = [
		sidebar || pinnedElements.length ? parts.pinnedGroup : null,
		...sectionGroups.map(({ group }) => group.el),
		unassignedRows.length || sectioned ? parts.unassigned.el : null,
	].filter((element) => element !== null);
	const reattachedSurfaceRail =
		surfaceRail !== undefined &&
		!plain &&
		(interfaces ? interfaces.el.parentElement !== parts.dock : surfaceRail.el.parentElement !== parts.list);
	const reattachedAgentsHub = agentsHub !== null && agentsHub.parentElement !== parts.dock;
	reconcile(
		parts.list,
		[
			...listNotices,
			cofounderElement ? parts.cofounderGroup : null,
			sessionRail ? sessionRail.el : null,
			surfaceRail && !interfaces && !plain ? surfaceRail.el : null,
			parts.loading ?? null,
			...(agentsHub || surfaceRail ? [] : legacyNodes),
			hiddenCount ? hiddenGroup.el : null,
			empty && !surfaceRail ? parts.empty : null,
			agentsHub || interfaces || plain || showsMembers ? parts.dock : null,
			parts.hover.attached ?? null,
			parts.selection.moving ?? null,
		].filter((element) => element !== null),
	);
	reconcile(
		parts.dock,
		[
			interfaces ? interfaces.el : null,
			agentsHub,
			showsMembers ? parts.members.el : null,
			plain ?? null,
			parts.dockHover.attached ?? null,
		].filter((element) => element !== null),
	);
	if (!plain && (!interfaces || interfaces.shown)) surfaceRail?.revealActive();
	if (shouldMeasure) parts.selection.move(parts.list);
	parts.hover.settle();
	parts.dockHover.settle();
	if (shouldMeasure) glideRows(parts.list, places);
	parts.layoutKey = layoutKey;
	parts.rows = rows;
	// Everything the company lists now is known from here on, drawn or not (hidden, filtered out).
	parts.known.add(`#/c/${profileId}`);
	for (const agent of state.staff) parts.known.add(`#/c/${profileId}/staff/${agent.id}`);
	for (const listed of state.sessions) parts.known.add(`#/c/${profileId}/chat/${listed.sessionId}`);
	for (const member of state.team?.members ?? []) parts.known.add(`#/c/${profileId}/member/${member.userId}`);
	if (!state.loading) parts.settled = true;
	parts.mentionsRead = parts.settled && state.mentions !== undefined;
	parts.notices = notices;
	// A row moved to a new place loses focus on the way, so it gets it back too.
	if (focused && document.activeElement !== focused) {
		const replacement = focused.isConnected ? focused : successor;
		if (replacement) replacement.focus({ preventScroll: true });
		else {
			const now = focusables();
			(now[Math.min(index, now.length - 1)] ?? parts.searchToggle).focus();
		}
	}

	const connection = state.realtime === "connected" ? "" : JSON.stringify([state.realtime, state.realtimeError ?? ""]);
	if (connection !== parts.connectionShown) {
		parts.connection.hidden = !connection;
		replace(
			parts.connection,
			connection
				? badge(
						state.realtime === "connecting" ? t("connecting") : t("live updates degraded"),
						state.realtime === "connecting" ? "neutral" : "warn",
						state.realtimeError ?? "",
					)
				: null,
		);
		parts.connectionShown = connection;
	}
	// The account menu is shared with the top bar; it moves back only when it is not here.
	const menu = accountMenuElement(context, company);
	if (menu.parentElement !== parts.foot) parts.foot.append(menu);
	paintPresence(container, parts, company);
	if (reattachedRail || reattachedSurfaceRail || reattachedAgentsHub) {
		reviveFigures(container);
		reviveGroupAvatars(container);
	}
	restoreFocus();
}

interface AgentsHubParts {
	readonly el: HTMLElement;
	readonly title: HTMLElement;
	readonly toggle: HTMLElement;
	readonly count: HTMLElement;
	readonly body: HTMLElement;
	open: boolean;
	held: boolean;
	activeAgentId: string | undefined;
	releasedFor: string | undefined;
	offersKey: string;
	releasedOffers: string | undefined;
	rowCount: number;
	readonly workingWrap: HTMLElement;
	readonly workingList: HTMLElement;
	readonly scheduledWrap: HTMLElement;
	readonly scheduledTitle: HTMLElement;
	readonly scheduledList: HTMLElement;
	readonly idleWrap: HTMLElement;
	readonly idleTitle: HTMLElement;
	readonly idleList: HTMLElement;
	readonly workingCrew: CrewFigures;
	readonly scheduledCrew: CrewFigures;
	workingRows: Map<string, HubRowEntry>;
	scheduledRows: Map<string, HubRowEntry>;
	idleRows: Map<string, HubRowEntry>;
	workingOrder: string;
	scheduledOrder: string;
	idleOrder: string;
}

interface AgentsHubInput {
	readonly profileId: string;
	readonly activeAgentId: string | undefined;
	readonly workingStaff: readonly HostedStaffAgent[];
	readonly scheduledStaff: readonly HostedStaffAgent[];
	readonly idleStaff: readonly HostedStaffAgent[];
}

const agentsHubs = new WeakMap<CompanyController, AgentsHubParts>();
function syncAgentsHub(company: CompanyController, input: AgentsHubInput): HTMLElement | null {
	const store = surfacesOf(company);
	if (!store) return null;
	const state = store.state;
	const tasks = activeTaskSessions(state);
	const explorations = state.surfaces
		.filter((surface) => surface.status === "active")
		.flatMap((surface) => {
			const workspace = state.workspaces[surface.id];
			const openList = openExplorations(workspace);
			if (!openList.length) return [];
			const sessionsById = new Map(workspace?.activeSessions.map((session) => [session.id, session]));
			return openList.map((exploration) => ({
				surface,
				exploration,
				variants: exploration.variantSessionIds
					.map((id) => sessionsById.get(id))
					.filter((session): session is NonNullable<typeof session> => Boolean(session)),
			}));
		});
	const automations = state.automations;
	const hasWorking = input.workingStaff.length > 0 || tasks.length > 0 || explorations.length > 0;
	const hasScheduled = automations.length > 0 || input.scheduledStaff.length > 0;
	const hasIdle = input.idleStaff.length > 0;
	if (!hasWorking && !hasScheduled && !hasIdle) return null;

	let hub = agentsHubs.get(company);
	if (!hub) {
		const title = h("span", { class: "rail-agents-label" }, t("Agents"));
		const count = h("span", { class: "rail-agents-count" });
		const toggle = h(
			"button",
			{ type: "button", class: "rail-section-title rail-agents-head", "aria-controls": "rail-agents-body" },
			title,
			count,
			h("span", { class: "rail-agents-chevron", "aria-hidden": "true" }, icon("chevron-down")),
		);
		const workingList = h("div", { class: "rail-agents-list" });
		const workingWrap = h("div", { class: "rail-agents-sub", hidden: true }, workingList);
		const scheduledTitle = h("div", { class: "rail-agents-subhead" }, t("Scheduled"));
		const scheduledList = h("div", { class: "rail-agents-list" });
		const scheduledWrap = h("div", { class: "rail-agents-sub", hidden: true }, scheduledTitle, scheduledList);
		const idleTitle = h("div", { class: "rail-agents-subhead" }, t("Ready"));
		const idleList = h("div", { class: "rail-agents-list" });
		const idleWrap = h("div", { class: "rail-agents-sub", hidden: true }, idleTitle, idleList);
		const body = h(
			"div",
			{ class: "rail-agents-body", id: "rail-agents-body" },
			h("div", { class: "rail-agents-inner" }, workingWrap, scheduledWrap, idleWrap),
		);
		const el = h("div", { class: "rail-agents-hub", role: "group", "aria-label": t("Agents") }, toggle, body);
		let open = false;
		try {
			open = localStorage.getItem(AGENTS_OPEN_KEY) === "1";
		} catch {
			// WHY: storage can be blocked; the section then starts folded.
		}
		const made: AgentsHubParts = {
			el,
			title,
			toggle,
			count,
			body,
			open,
			held: false,
			activeAgentId: undefined,
			releasedFor: undefined,
			offersKey: "",
			releasedOffers: undefined,
			rowCount: 0,
			workingWrap,
			workingList,
			scheduledWrap,
			scheduledTitle,
			scheduledList,
			idleWrap,
			idleTitle,
			idleList,
			workingCrew: new CrewFigures(),
			scheduledCrew: new CrewFigures(),
			workingRows: new Map(),
			scheduledRows: new Map(),
			idleRows: new Map(),
			workingOrder: "",
			scheduledOrder: "",
			idleOrder: "",
		};
		toggle.addEventListener("click", () => {
			made.open = !(made.open || made.held);
			made.held = false;
			made.releasedFor = made.activeAgentId;
			made.releasedOffers = made.offersKey;
			try {
				localStorage.setItem(AGENTS_OPEN_KEY, made.open ? "1" : "0");
			} catch {
				// WHY: storage can be blocked; the choice then lasts this visit.
			}
			paintAgentsFold(made);
		});
		hub = made;
		agentsHubs.set(company, hub);
	}

	const locale = presentationLocale();
	if (hub.title.textContent !== t("Agents")) hub.title.textContent = t("Agents");
	hub.el.setAttribute("aria-label", t("Agents"));

	const takeHubRow = (
		prev: ReadonlyMap<string, HubRowEntry>,
		next: Map<string, HubRowEntry>,
		key: string,
		shown: string,
		build: (kept: HubRowEntry | undefined) => { element: HTMLElement; standKey?: string; stand?: HTMLElement },
	): { element: HTMLElement; rebuilt: boolean } => {
		const kept = prev.get(key);
		if (kept && kept.shown === shown && !kept.figure?.hasAttribute("data-motion-unavailable")) {
			next.set(key, kept);
			return { element: kept.element, rebuilt: false };
		}
		const built = build(kept);
		const entry: HubRowEntry = {
			shown,
			element: built.element,
			figure: built.element.querySelector(".figure"),
			...(built.standKey !== undefined ? { standKey: built.standKey } : {}),
			...(built.stand !== undefined ? { stand: built.stand } : {}),
		};
		next.set(key, entry);
		return { element: built.element, rebuilt: true };
	};
	const reusableStand = (kept: HubRowEntry | undefined, standKey: string): HTMLElement | undefined =>
		kept?.standKey === standKey &&
		kept.stand &&
		!kept.stand.querySelector("[data-figure-disposed], [data-motion-unavailable]")
			? kept.stand
			: undefined;

	let anyHubRebuilt = false;

	hub.workingWrap.hidden = !hasWorking;
	const nextWorking = new Map<string, HubRowEntry>();
	const workingElements: HTMLElement[] = [];
	const workingOrderParts: string[] = [];
	let workingChanged = false;
	let workingCrewUsed = false;
	for (const agent of input.workingStaff) {
		const agentState = company.agentState(agent.id);
		const key = `agent:${agent.id}`;
		const figure = figureFor(agent);
		const shown = `${locale}\0${agent.id}\0${agent.displayName}\0${agentState}\0${agentColor(agent, figure)}\0${figure}`;
		workingOrderParts.push(key);
		const taken = takeHubRow(hub.workingRows, nextWorking, key, shown, () => {
			const look = AGENT_LOOK[agentState];
			return {
				element: h(
					"a",
					{
						class: "rail-agent-hub-row is-working",
						href: `#/c/${input.profileId}/staff/${agent.id}`,
						draggable: "false",
						"data-agent-id": agent.id,
					},
					h(
						"span",
						{ class: "rail-agent-hub-fig" },
						agentFigure(agent, agent.displayName, { size: 32, activity: look.figure, alive: true }),
					),
					h(
						"span",
						{ class: "rail-agent-hub-copy" },
						h("strong", null, agent.displayName),
						h("small", null, stateLine(look) ?? t("Working")),
					),
				),
			};
		});
		if (taken.rebuilt) workingChanged = true;
		workingElements.push(taken.element);
	}
	for (const { surface, exploration, variants } of explorations) {
		const running = variants.some(isRunningSession);
		const key = `exploration:${exploration.id}`;
		const standKey = `${exploration.id}\0${variants.map((variant) => `${variant.id}:${variant.state}:${isRunningSession(variant) ? 1 : 0}`).join(",")}`;
		const shown = `${locale}\0${surface.slug}\0${surface.title}\0${exploration.id}\0${exploration.title}\0${variants.length}\0${running ? 1 : 0}\0${standKey}`;
		workingOrderParts.push(key);
		const taken = takeHubRow(hub.workingRows, nextWorking, key, shown, (kept) => {
			let stand = reusableStand(kept, standKey);
			if (!stand) {
				workingCrewUsed = true;
				stand = hub.workingCrew.takeExploration(exploration, variants, 32);
			}
			const status: HTMLElement | string = running ? crewWave() : t("{count} options", { count: variants.length });
			return {
				standKey,
				stand,
				element: h(
					"button",
					{
						type: "button",
						class: `rail-agent-hub-row${running ? " is-working" : ""}`,
						"data-hub-exploration": exploration.id,
						onclick: () => {
							location.hash = surfaceHash(input.profileId, surface.slug);
							store.openExplorationDrawer(surface.id, exploration.id);
						},
					},
					stand,
					h(
						"span",
						{ class: "rail-agent-hub-copy" },
						h("strong", null, exploration.title),
						h("small", null, status),
					),
					h("span", { class: "rail-agent-surface-tag" }, surface.title),
				),
			};
		});
		if (taken.rebuilt) workingChanged = true;
		workingElements.push(taken.element);
	}
	for (const { surface, session, running } of tasks) {
		const liveChanges = session.changes.filter((change) => change.status !== "discarded");
		const actions = liveChanges.length > 0 && liveChanges.every((change) => isActionChange(change, surface));
		const open = liveChanges.filter(isOpenChange).length;
		const turn = store.turnHolder(session);
		const key = `session:${session.id}`;
		const waits = running && waitsToRun(session);
		const standKey = `${session.id}\0${session.state}\0${running ? 1 : 0}\0${waits ? 1 : 0}\0${turn?.waiting ? 1 : 0}\0${turn?.userId ?? ""}\0${turn?.name ?? ""}`;
		const shown = `${locale}\0${surface.slug}\0${surface.title}\0${session.id}\0${session.title}\0${session.state}\0${running ? 1 : 0}\0${open}\0${actions ? 1 : 0}\0${standKey}`;
		workingOrderParts.push(key);
		const taken = takeHubRow(hub.workingRows, nextWorking, key, shown, (kept) => {
			let stand = reusableStand(kept, standKey);
			if (!stand) {
				workingCrewUsed = true;
				stand = hub.workingCrew.take(session, 32, "", turn);
			}
			const status: HTMLElement | string = waits
				? t("Waiting")
				: running
					? crewWave()
					: session.state === "needs_input"
						? t("Paused")
						: actions
							? open > 1
								? t("{count} actions ready", { count: open })
								: t("Action ready")
							: open === 1
								? t("1 change ready")
								: open > 1
									? t("{count} changes ready", { count: open })
									: t("Ready");
			return {
				standKey,
				stand,
				element: h(
					"button",
					{
						type: "button",
						class: `rail-agent-hub-row${running ? " is-working" : ""}`,
						"data-hub-session": session.id,
						onclick: () => {
							location.hash = surfaceHash(input.profileId, surface.slug);
							if (!store.isDirectApply(surface)) store.openDrawer(surface.id, session.id);
						},
					},
					stand,
					h("span", { class: "rail-agent-hub-copy" }, h("strong", null, session.title), h("small", null, status)),
					h("span", { class: "rail-agent-surface-tag" }, surface.title),
				),
			};
		});
		if (taken.rebuilt) workingChanged = true;
		workingElements.push(taken.element);
	}
	const workingOrder = workingOrderParts.join("\x1f");
	if (workingChanged || workingOrder !== hub.workingOrder) {
		reconcile(hub.workingList, workingElements);
		hub.workingOrder = workingOrder;
		anyHubRebuilt = true;
	}
	if (workingCrewUsed) hub.workingCrew.settle();
	hub.workingRows = nextWorking;

	if (hub.scheduledTitle.textContent !== t("Scheduled")) hub.scheduledTitle.textContent = t("Scheduled");
	hub.scheduledWrap.hidden = !hasScheduled;
	const companyState = company.store.get();
	const viewer = company.userId;
	const role = companyState.team?.role;
	const members = companyState.team?.members ?? [];
	const surfaceTitleBySlug = new Map(state.surfaces.map((surface) => [surface.slug, surface.title]));
	const nextScheduled = new Map<string, HubRowEntry>();
	const scheduledElements: HTMLElement[] = [];
	const scheduledOrderParts: string[] = [];
	let scheduledChanged = false;
	let scheduledCrewUsed = false;
	for (const automation of automations) {
		const targetTitle = automation.targetSurfaceSlug
			? surfaceTitleBySlug.get(automation.targetSurfaceSlug)
			: undefined;
		const busy = Boolean(
			state.busy[`automation:${automation.id}`] || state.busy[`automation:delete:${automation.id}`],
		);
		const owned = automationOwnerView(automation, viewer, role, members, state.codesOnKey);
		const schedule = scheduleWords(automation.scheduleSummary);
		const when = targetTitle ? `${targetTitle} · ${schedule}` : schedule;
		const line = owned.note ? `${owned.note} · ${when}` : when;
		const offered = owned.offeredToYou;
		const closed = !automation.enabled && automationClosedByClaude(automation) !== undefined;
		const key = `automation:${automation.id}`;
		const faceKey = owned.face === "nobody" ? "nobody" : owned.face ? `${owned.face.userId}:${owned.face.name}` : "";
		const standKey = `${automation.id}\0${automation.enabled ? 1 : 0}\0${automation.title}`;
		const shown = `${locale}\0${automation.id}\0${automation.title}\0${line}\0${automation.enabled ? 1 : 0}\0${busy ? 1 : 0}\0${faceKey}\0${offered ? `${offered.offerId}:${offered.from.name}` : ""}\0${owned.mayTake ? 1 : 0}\0${closed ? 1 : 0}`;
		scheduledOrderParts.push(key);
		const taken = takeHubRow(hub.scheduledRows, nextScheduled, key, shown, (kept) => {
			let stand = reusableStand(kept, standKey);
			if (!stand) {
				scheduledCrewUsed = true;
				stand = hub.scheduledCrew.takeScheduled(automation.id, automation.enabled, 32, automation.title);
			}
			const answer = offered
				? h(
						"span",
						{ class: "rail-automation-answer" },
						...([true, false] as const).map((yes) =>
							h(
								"button",
								{
									type: "button",
									class: yes ? "is-yes" : "",
									disabled: busy,
									"aria-label": yes
										? t("Yes, take {title} from {name}", {
												title: automation.title,
												name: firstName(offered.from.name),
											})
										: t("No, leave {title} with {name}", {
												title: automation.title,
												name: firstName(offered.from.name),
											}),
									onclick: () => void store.answerAutomationOffer(automation.id, offered.offerId, yes),
								},
								icon(yes ? "check" : "close"),
							),
						),
					)
				: owned.mayTake
					? h(
							"button",
							{
								type: "button",
								class: "rail-automation-take",
								disabled: busy,
								onclick: () => void store.offerAutomation(automation.id, viewer),
							},
							t("Take it"),
						)
					: null;
			const toggle = h("button", {
				type: "button",
				class: "surface-switch",
				role: "switch",
				"aria-checked": String(automation.enabled),
				"aria-label": t("Turn {name} on or off", { name: automation.title }),
				disabled: busy || closed,
				onclick: (event: MouseEvent) => {
					event.stopPropagation();
					void toggleAutomation(company, store, automation.id);
				},
			});
			return {
				standKey,
				stand,
				element: h(
					"div",
					{
						class: `rail-agent-sched${automation.enabled ? "" : " is-paused"}${offered ? " is-offered" : ""}`,
						"data-scheduled-agent": automation.id,
					},
					h(
						"button",
						{
							type: "button",
							class: "rail-agent-hub-row",
							onclick: () => {
								const onDelete = canDeleteAutomation(company, store, automation)
									? () => void deleteAutomation(company, automation.id)
									: undefined;
								withSurfaceMigrationSheet(company, (mod) =>
									mod.openScheduleAgentSheet(store, automation, onDelete ? { onDelete } : undefined),
								);
							},
						},
						owned.face ? h("span", { class: "rail-automation-fig" }, stand, automationFace(owned.face)) : stand,
						h(
							"span",
							{ class: "rail-agent-hub-copy" },
							h("strong", null, automation.title),
							h("small", { title: line }, line),
						),
					),
					answer,
					toggle,
				),
			};
		});
		if (taken.rebuilt) scheduledChanged = true;
		scheduledElements.push(taken.element);
	}
	for (const agent of input.scheduledStaff) {
		const note = idleLine({
			failed: false,
			hiredAt: agent.createdAt,
			note: companyState.agentNotes?.[agent.id],
		});
		const figure = figureFor(agent);
		const key = `agent:${agent.id}`;
		const shown = `${locale}\0${agent.id}\0${agent.displayName}\0${agentColor(agent, figure)}\0${figure}\0${note?.text ?? ""}`;
		scheduledOrderParts.push(key);
		const taken = takeHubRow(hub.scheduledRows, nextScheduled, key, shown, () => ({
			element: h(
				"a",
				{
					class: "rail-agent-hub-row",
					href: `#/c/${input.profileId}/staff/${agent.id}`,
					draggable: "false",
					"data-agent-id": agent.id,
				},
				h(
					"span",
					{ class: "rail-agent-hub-fig" },
					agentFigure(agent, agent.displayName, { size: 32, activity: "Idle", alive: true }),
				),
				h(
					"span",
					{ class: "rail-agent-hub-copy" },
					h("strong", null, agent.displayName),
					note?.text ? h("small", null, note.text) : null,
				),
			),
		}));
		if (taken.rebuilt) scheduledChanged = true;
		scheduledElements.push(taken.element);
	}
	const scheduledOrder = scheduledOrderParts.join("\x1f");
	if (scheduledChanged || scheduledOrder !== hub.scheduledOrder) {
		reconcile(hub.scheduledList, scheduledElements);
		hub.scheduledOrder = scheduledOrder;
		anyHubRebuilt = true;
	}
	if (scheduledCrewUsed) hub.scheduledCrew.settle();
	hub.scheduledRows = nextScheduled;

	if (hub.idleTitle.textContent !== t("Ready")) hub.idleTitle.textContent = t("Ready");
	hub.idleWrap.hidden = !hasIdle;
	const nextIdle = new Map<string, HubRowEntry>();
	const idleElements: HTMLElement[] = [];
	const idleOrderParts: string[] = [];
	let idleChanged = false;
	for (const agent of input.idleStaff) {
		const figure = figureFor(agent);
		const key = `agent:${agent.id}`;
		const shown = `${locale}\0${agent.id}\0${agent.displayName}\0${agent.role ?? ""}\0${agentColor(agent, figure)}\0${figure}`;
		idleOrderParts.push(key);
		const taken = takeHubRow(hub.idleRows, nextIdle, key, shown, () => ({
			element: h(
				"a",
				{
					class: "rail-agent-hub-row",
					href: `#/c/${input.profileId}/staff/${agent.id}`,
					draggable: "false",
					"data-agent-id": agent.id,
				},
				h(
					"span",
					{ class: "rail-agent-hub-fig" },
					agentFigure(agent, agent.displayName, { size: 32, activity: "Idle", alive: true }),
				),
				h(
					"span",
					{ class: "rail-agent-hub-copy" },
					h("strong", null, agent.displayName),
					agent.role ? h("small", null, agent.role) : null,
				),
			),
		}));
		if (taken.rebuilt) idleChanged = true;
		idleElements.push(taken.element);
	}
	const idleOrder = idleOrderParts.join("\x1f");
	if (idleChanged || idleOrder !== hub.idleOrder) {
		reconcile(hub.idleList, idleElements);
		hub.idleOrder = idleOrder;
		anyHubRebuilt = true;
	}
	hub.idleRows = nextIdle;

	if (anyHubRebuilt || input.activeAgentId !== hub.activeAgentId) {
		for (const row of hub.body.querySelectorAll<HTMLElement>("[data-agent-id]")) {
			row.classList.toggle("active", row.dataset.agentId === input.activeAgentId);
		}
	}

	hub.rowCount =
		hub.workingList.childElementCount + hub.scheduledList.childElementCount + hub.idleList.childElementCount;
	const activeInside =
		input.activeAgentId !== undefined &&
		[input.workingStaff, input.scheduledStaff, input.idleStaff].some((list) =>
			list.some((agent) => agent.id === input.activeAgentId),
		);
	if (input.activeAgentId !== hub.activeAgentId) hub.releasedFor = undefined;
	hub.activeAgentId = input.activeAgentId;
	hub.offersKey = automations
		.flatMap((automation) => (offerWaitsOn(automation, viewer) && automation.offer ? [automation.offer.id] : []))
		.join(",");
	hub.held =
		(activeInside && hub.releasedFor !== input.activeAgentId) ||
		(hub.offersKey !== "" && hub.releasedOffers !== hub.offersKey);
	paintAgentsFold(hub);
	return hub.el;
}

function automationFace(face: AutomationPerson | "nobody"): HTMLElement {
	if (face === "nobody") return h("span", { class: "rail-automation-face is-nobody", title: t("Nobody") }, "?");
	const avatar = personAvatar(face.name, face.userId);
	avatar.classList.add("rail-automation-face");
	avatar.title = face.name;
	return avatar;
}

const renamingAutomations = new WeakMap<CompanyController, Set<string>>();
const deletingAutomations = new WeakMap<CompanyController, Set<string>>();
const removingHubItems = new WeakMap<CompanyController, Set<string>>();

function actionGuard(map: WeakMap<CompanyController, Set<string>>, company: CompanyController): Set<string> {
	let pending = map.get(company);
	if (!pending) {
		pending = new Set();
		map.set(company, pending);
	}
	return pending;
}

function canManageAutomation(
	company: CompanyController,
	store: SurfacesStore,
	automation: SurfaceAutomationSummary,
): boolean {
	if (automation.id.startsWith("local-")) return store.isLocalInteractive;
	const capabilities = company.store.get().team?.capabilities;
	return automation.ownable ? capabilities?.write === true : capabilities?.authorize === true;
}

function canRenameAutomation(
	company: CompanyController,
	store: SurfacesStore,
	automation: SurfaceAutomationSummary,
): boolean {
	return (
		canManageAutomation(company, store, automation) &&
		(automation.id.startsWith("local-") || automation.ownable || store.canRenameLegacyRoutine)
	);
}

function canDeleteAutomation(
	company: CompanyController,
	store: SurfacesStore,
	automation: SurfaceAutomationSummary,
): boolean {
	return (
		canManageAutomation(company, store, automation) &&
		(automation.id.startsWith("local-") || automation.ownable || store.canDeleteLegacyRoutine)
	);
}

async function copyRailId(company: CompanyController, id: string): Promise<void> {
	try {
		if (!navigator.clipboard) throw new Error("No clipboard");
		await navigator.clipboard.writeText(id);
	} catch {
		if (!company.signal.aborted) company.reportRailError(t("The ID could not be copied."));
	}
}

async function renameAutomation(company: CompanyController, automationId: string): Promise<void> {
	const pending = actionGuard(renamingAutomations, company);
	if (pending.has(automationId)) return;
	pending.add(automationId);
	try {
		const store = surfacesOf(company);
		const current = store?.state.automations.find((item) => item.id === automationId);
		if (!store || !current) return;
		const title = await nameDialog({
			title: t("Rename"),
			label: t("Name"),
			value: current.title,
			confirm: t("Rename"),
			maxLength: current.ownable ? 120 : 160,
			signal: company.signal,
		});
		if (!title) return;
		company.reportRailError(undefined);
		const updated = await store.updateScheduledAgent(automationId, { title });
		if (!updated && !company.signal.aborted)
			company.reportRailError(t("{name} could not be renamed.", { name: current.title }));
	} finally {
		pending.delete(automationId);
	}
}

async function deleteAutomation(company: CompanyController, automationId: string): Promise<void> {
	const pending = actionGuard(deletingAutomations, company);
	if (pending.has(automationId)) return;
	pending.add(automationId);
	try {
		const store = surfacesOf(company);
		const current = store?.state.automations.find((item) => item.id === automationId);
		if (!store || !current) return;
		const confirmed = await confirmDialog(
			t("Delete {name}? It is removed for everyone in the company.", { name: current.title }),
			t("Delete"),
			true,
			undefined,
			company.signal,
		);
		if (!confirmed) return;
		company.reportRailError(undefined);
		if (!(await store.deleteScheduledAgent(automationId)) && !company.signal.aborted)
			company.reportRailError(t("{name} could not be deleted.", { name: current.title }));
	} finally {
		pending.delete(automationId);
	}
}

export async function toggleAutomation(
	company: CompanyController,
	store: SurfacesStore,
	automationId: string,
	enabled?: boolean,
): Promise<void> {
	const automation = store.state.automations.find((item) => item.id === automationId);
	if (!automation) return;
	const onKey = automationOffOnKey(automation, company.userId);
	if (onKey || automationOffForKey(automation, company.userId)) {
		company.reportRailError(undefined);
		const costs = onKey || (await store.codesOnKeyNow());
		if (company.signal.aborted) return;
		if (costs === undefined) {
			company.reportRailError(t("That didn't work. Try again."));
			return;
		}
		const question = `${t("Turn on {title}? It runs on your Claude API key.", { title: automation.title })} ${claudeCosts()}`;
		if (costs && !(await confirmDialog(question, t("Turn on"), false, undefined, company.signal))) return;
	}
	await store.toggleAutomation(automationId, enabled ?? !automation.enabled);
}

function automationMenu(company: CompanyController, automationId: string): MenuEntry[] {
	const store = surfacesOf(company);
	const automation = store?.state.automations.find((item) => item.id === automationId);
	if (!store || !automation) return [];
	const team = company.store.get().team;
	const ownership = automationChoices(automation, company.userId, team?.role, team?.members ?? []).map(
		(choice): MenuEntry => {
			if (choice.kind === "hand")
				return {
					label: t("Hand to {name}", { name: firstName(choice.to.name) }),
					lead: personAvatar(choice.to.name, choice.to.userId),
					select: () => void store.offerAutomation(automationId, choice.to.userId),
				};
			if (choice.kind === "take")
				return { label: t("Take it"), select: () => void store.offerAutomation(automationId, company.userId) };
			return {
				label: t("Take the offer back"),
				select: () => void store.answerAutomationOffer(automationId, choice.offerId, false),
			};
		},
	);
	const items: MenuEntry[] = [...ownership];
	if (ownership.length) items.push({ kind: "separator" });
	if (canRenameAutomation(company, store, automation))
		items.push({ label: t("Rename"), icon: "edit", select: () => void renameAutomation(company, automationId) });
	items.push({ label: t("Copy ID"), icon: "copy", select: () => void copyRailId(company, automation.id) });
	if (canDeleteAutomation(company, store, automation))
		items.push(
			{ kind: "separator" },
			{
				label: t("Delete"),
				icon: "trash",
				danger: true,
				select: () => void deleteAutomation(company, automationId),
			},
		);
	return items;
}

function hubSessionMenu(company: CompanyController, sessionId: string): MenuEntry[] {
	const store = surfacesOf(company);
	const session = store?.session(sessionId);
	if (!store || !session) return [];
	const canRemove = store.isLocalInteractive || company.store.get().team?.capabilities.write === true;
	return [
		{ label: t("Copy ID"), icon: "copy", select: () => void copyRailId(company, session.id) },
		...(canRemove
			? [
					{ kind: "separator" as const },
					{
						label: t("Remove"),
						icon: "trash",
						danger: true,
						select: () => void removeHubSession(company, sessionId),
					},
				]
			: []),
	];
}

async function removeHubSession(company: CompanyController, sessionId: string): Promise<void> {
	const pending = actionGuard(removingHubItems, company);
	if (pending.has(sessionId)) return;
	pending.add(sessionId);
	try {
		const store = surfacesOf(company);
		const session = store?.session(sessionId);
		if (!store || !session) return;
		const running = isRunningSession(session);
		const open = session.changes.some(isOpenChange);
		if (running || open) {
			const question = running
				? t("Remove {title}? The agent stops and its unapproved changes are dropped.", { title: session.title })
				: t("Remove {title}? Its unapproved changes are dropped.", { title: session.title });
			if (!(await confirmDialog(question, t("Remove"), true, undefined, company.signal))) return;
		}
		company.reportRailError(undefined);
		if (!(await store.discardSession(sessionId)) && !company.signal.aborted)
			company.reportRailError(t("{name} could not be deleted.", { name: session.title }));
	} finally {
		pending.delete(sessionId);
	}
}

function findHubExploration(store: SurfacesStore, explorationId: string) {
	for (const workspace of Object.values(store.state.workspaces)) {
		const exploration = workspace.explorations.find((item) => item.id === explorationId);
		if (!exploration) continue;
		const variants = exploration.variantSessionIds
			.map((id) => workspace.activeSessions.find((session) => session.id === id))
			.filter((session): session is SurfaceSession => Boolean(session));
		return { exploration, variants };
	}
	return undefined;
}

function hubExplorationMenu(company: CompanyController, explorationId: string): MenuEntry[] {
	const store = surfacesOf(company);
	const found = store ? findHubExploration(store, explorationId) : undefined;
	if (!store || !found) return [];
	const canRemove = store.isLocalInteractive || company.store.get().team?.capabilities.write === true;
	return [
		{ label: t("Copy ID"), icon: "copy", select: () => void copyRailId(company, found.exploration.id) },
		...(canRemove
			? [
					{ kind: "separator" as const },
					{
						label: t("Remove"),
						icon: "trash",
						danger: true,
						select: () => void removeHubExploration(company, explorationId),
					},
				]
			: []),
	];
}

async function removeHubExploration(company: CompanyController, explorationId: string): Promise<void> {
	const pending = actionGuard(removingHubItems, company);
	if (pending.has(explorationId)) return;
	pending.add(explorationId);
	try {
		const store = surfacesOf(company);
		const found = store ? findHubExploration(store, explorationId) : undefined;
		if (!store || !found) return;
		const running = found.variants.some(isRunningSession);
		const open = found.variants.some((variant) => variant.changes.some(isOpenChange));
		if (running || open) {
			const question = running
				? t("Remove {title}? The agent stops and its unapproved changes are dropped.", {
						title: found.exploration.title,
					})
				: t("Remove {title}? Its unapproved changes are dropped.", { title: found.exploration.title });
			if (!(await confirmDialog(question, t("Remove"), true, undefined, company.signal))) return;
		}
		company.reportRailError(undefined);
		if (!(await store.discardExploration(found.exploration)) && !company.signal.aborted)
			company.reportRailError(t("{name} could not be deleted.", { name: found.exploration.title }));
	} finally {
		pending.delete(explorationId);
	}
}

function paintAgentsFold(hub: AgentsHubParts): void {
	const shown = hub.open || hub.held;
	hub.el.classList.toggle("is-open", shown);
	hub.toggle.setAttribute("aria-expanded", String(shown));
	hub.body.toggleAttribute("inert", !shown);
	hub.count.textContent = String(hub.rowCount);
	hub.count.hidden = shown;
	hub.toggle.setAttribute("aria-label", shown ? t("Agents") : t("Agents: {count}", { count: hub.rowCount }));
}

const sessionRails = new WeakMap<CompanyController, SessionRail>();
function sessionRailFor(company: CompanyController, openPlans: () => void): SessionRail {
	let rail = sessionRails.get(company);
	if (!rail) {
		rail = new SessionRail(company, openPlans);
		sessionRails.set(company, rail);
	}
	return rail;
}

interface InterfacesFold {
	readonly el: HTMLElement;
	readonly label: HTMLElement;
	readonly count: HTMLElement;
	readonly toggle: HTMLButtonElement;
	readonly body: HTMLElement;
	open: boolean;
	shown: boolean;
}

const interfacesFolds = new WeakMap<CompanyController, InterfacesFold>();
function interfacesFoldFor(company: CompanyController, rail: SurfaceRail, collapsed: boolean): InterfacesFold {
	let fold = interfacesFolds.get(company);
	if (!fold) {
		const label = h("span", { class: "rail-agents-label" });
		const count = h("span", { class: "rail-agents-count" });
		const body = h(
			"div",
			{ class: "rail-agents-body", id: "rail-interfaces-body" },
			h("div", { class: "rail-agents-inner" }, rail.el),
		);
		const toggle = h(
			"button",
			{ type: "button", class: "rail-section-title rail-agents-head", "aria-controls": "rail-interfaces-body" },
			label,
			count,
			h("span", { class: "rail-agents-chevron", "aria-hidden": "true" }, icon("chevron-down")),
		);
		let stored = false;
		try {
			stored = localStorage.getItem(INTERFACES_OPEN_KEY) === "1";
		} catch {
			// WHY: storage can be blocked; the section then starts folded.
		}
		const made: InterfacesFold = {
			el: h("div", { class: "rail-agents-hub rail-interfaces", role: "group" }, toggle, body),
			label,
			count,
			toggle,
			body,
			open: stored,
			shown: false,
		};
		toggle.addEventListener("click", () => {
			made.open = !made.open;
			try {
				localStorage.setItem(INTERFACES_OPEN_KEY, made.open ? "1" : "0");
			} catch {
				// WHY: storage can be blocked; the choice then lasts this visit.
			}
			paintInterfacesFold(company, made, false);
			if (made.shown) rail.revealActive();
		});
		fold = made;
		interfacesFolds.set(company, fold);
	}
	paintInterfacesFold(company, fold, collapsed);
	return fold;
}

function paintInterfacesFold(company: CompanyController, fold: InterfacesFold, collapsed: boolean): void {
	const count = surfacesOf(company)?.state.surfaces.filter((surface) => surface.status === "active").length ?? 0;
	fold.shown = fold.open || collapsed;
	fold.el.classList.toggle("is-open", fold.shown);
	fold.el.setAttribute("aria-label", t("Interfaces, mail and files"));
	fold.label.textContent = t("Interfaces, mail and files");
	fold.count.textContent = String(count);
	fold.count.hidden = fold.shown || count === 0;
	fold.toggle.setAttribute("aria-expanded", String(fold.shown));
	fold.body.toggleAttribute("inert", !fold.shown);
}

const surfaceRails = new WeakMap<CompanyController, SurfaceRail>();
function surfaceRailFor(company: CompanyController): SurfaceRail | undefined {
	const store = surfacesOf(company);
	if (!store) return undefined;
	let rail = surfaceRails.get(company);
	if (!rail) {
		rail = new SurfaceRail(
			store,
			company.profile.profileId,
			company.signal,
			{
				layout: () => company.store.get().surfaceRail?.layout,
				canArrange: () => company.canArrangeSurfaces(),
				change: (next) => void company.changeSurfaceRail(next),
				refuse: (message) => company.reportRailError(message),
			},
			(text) => company.reportRailError(text),
			(surface) => siteAnswer(company.store.get(), surface),
			{
				canManage: () => {
					const role = company.store.get().team?.role;
					return role === "owner" || role === "admin";
				},
				open: (surface) =>
					withSurfaceMigrationSheet(company, (mod) => mod.openSurfaceCodeSourceSheet(store, surface)),
			},
		);
		surfaceRails.set(company, rail);
	}
	return rail;
}

/* ---- Who is where ---------------------------------------------------------------- */

function placeOf(element: HTMLElement): string | undefined {
	const { agentId, cofounderId, roomId, appKey, owedPlace, surfaceSlug } = element.dataset;
	if (surfaceSlug) return `surface:${surfaceSlug.toLowerCase()}`;
	if (agentId || cofounderId) return `agent:${(agentId ?? cofounderId)!.toLowerCase()}`;
	if (roomId) return `room:${roomId.toLowerCase()}`;
	if (owedPlace) return owedPlace;
	if (!appKey) return undefined;
	return appKey.startsWith("app:") || appKey === "concepts" || appKey === "whats-new" ? appKey : `page:${appKey}`;
}

function paintPresence(container: HTMLElement, parts: RailParts, company: CompanyController): void {
	const places = company.peopleByPlace();
	if (places.size === 0) {
		if (parts.presenceElements.size === 0) return;
		for (const element of [...parts.presenceElements]) paintHere(element, [], parts.presenceElements);
		return;
	}
	const visited = new Set<HTMLElement>();
	const inApps = new Map<string, { userId: string; name: string }>();
	for (const element of container.querySelectorAll<HTMLElement>(
		"[data-surface-slug], [data-agent-id], [data-cofounder-id], [data-room-id], [data-app-key], [data-owed-place]",
	)) {
		visited.add(element);
		const place = placeOf(element);
		const people = (place && places.get(place)) || [];
		if (element.dataset.appKey || element.dataset.owedPlace)
			for (const person of people) inApps.set(person.userId, person);
		paintHere(element, people, parts.presenceElements);
	}
	visited.add(parts.apps);
	paintHere(parts.apps, parts.appsOpen ? [] : [...inApps.values()], parts.presenceElements);
	for (const element of [...parts.presenceElements]) {
		if (!visited.has(element)) paintHere(element, [], parts.presenceElements);
	}
}

function paintHere(
	element: HTMLElement,
	people: readonly { userId: string; name: string }[],
	painted: Set<HTMLElement>,
): void {
	if (!people.length) {
		if (!painted.has(element)) return;
		painted.delete(element);
		element.querySelector<HTMLElement>(":scope > .rail-here, :scope > * > .rail-here")?.remove();
		element.removeAttribute("aria-description");
		element.style.removeProperty("--here-count");
		return;
	}
	const kept = element.querySelector<HTMLElement>(":scope > .rail-here, :scope > * > .rail-here");
	// Who and by what name: a renamed member is drawn anew.
	const key = JSON.stringify(people.map((person) => [person.userId, person.name]));
	if (kept?.dataset.people === key) {
		painted.add(element);
		return;
	}
	const names = people.map((person) => person.name);
	const said =
		names.length === 1
			? t("{name} is here", { name: names[0]! })
			: t("{names} are here", { names: shellListFormat(presentationLocale()).format(names) });
	const marker = h(
		"span",
		{ class: "rail-here", "data-people": key, title: said, "aria-hidden": "true" },
		...people.slice(0, 3).map((person) => personAvatar(person.name, person.userId)),
		people.length > 3 ? h("span", { class: "rail-here-more" }, `+${people.length - 3}`) : null,
	);
	if (kept) kept.replaceWith(marker);
	else element.append(marker);
	// How many circles the marker draws (pictures and "+n"), so a row keeps its text clear of them.
	element.style.setProperty("--here-count", String(Math.min(people.length, 4)));
	// A card's marker sits against its figure (in the stand), not in the card's far corner.
	const stand = element.querySelector<HTMLElement>(":scope > .cofounder-stand, :scope > .rail-pin-stand");
	if (stand) stand.append(marker);
	element.setAttribute("aria-description", said);
	painted.add(element);
}

/* ---- The apps drawer --------------------------------------------------------------- */

function setAppsOpen(parts: RailParts, profileId: string, open: boolean): void {
	parts.appsOpen = open;
	try {
		localStorage.setItem(`${APPS_OPEN_KEY}:${profileId}`, open ? "1" : "0");
	} catch {
		/* The choice lasts this view. */
	}
}

/** What the owed row shows: each live website Qorpera did not take down, then each owed app that is made (its app.toml
 * read), whether or not it is posted: a view that is not made yet shows nothing. A concept is never one. */
export function owedViews(
	sites: readonly CompanySite[],
	apps: readonly CompanyApp[],
	takenDown: ReadonlySet<string> = new Set(),
): { websites: readonly CompanySite[]; apps: readonly CompanyApp[] } {
	return {
		websites: sites.filter((site) => site.kind === "files" && site.state === "live" && !takenDown.has(site.id)),
		apps: OWED_APPS.flatMap((name) => {
			const app = apps.find((entry) => entry.name === name);
			return app?.manifest && !app.manifest.concept && app.manifest.kit !== "program" ? [app] : [];
		}),
	};
}

/** The owed row: one tile a website (its globe, its title), leading to the site's view, then the owed apps, each as the
 * drawer draws an agent's app. Not dragged, not grouped, no menu: the platform puts them there. A tile is rebuilt only
 * when what it shows changes. */
function drawOwed(
	parts: RailParts,
	company: CompanyController,
	owed: { websites: readonly CompanySite[]; apps: readonly CompanyApp[] },
	route: Route,
): void {
	const profileId = company.profile.profileId;
	const rows = new Map<string, { shown: string; element: HTMLElement }>();
	const lit = (element: HTMLElement, on: boolean) => {
		element.classList.toggle("active", on);
		if (on) element.setAttribute("aria-current", "page");
		else element.removeAttribute("aria-current");
	};
	const elements: HTMLElement[] = [];
	for (const site of owed.websites) {
		const key = `site:${site.slug}`;
		const name = site.title ?? site.slug;
		const model = JSON.stringify([site.slug, name]);
		const kept = parts.owedRows.get(key);
		const element = kept?.shown === model ? kept.element : websiteIcon(name, siteHash(profileId, site.slug));
		rows.set(key, { shown: model, element });
		element.dataset.owedPlace = key;
		element.style.setProperty("--app-colour", colourHex("blue")!);
		lit(element, route.name === "company" && route.section === "site" && route.id === site.slug);
		elements.push(element);
	}
	// An owed app in its own colour and emblem; what else shows the app (its card in a message) draws it the same way.
	const looks = new Map(parts.appLooks);
	for (const app of owed.apps) {
		const manifest = app.manifest!;
		const key = `app:${app.name}`;
		const colour = colourHex(manifest.colour ?? undefined);
		const model = JSON.stringify([app.name, manifest.name, manifest.about, manifest.emblem]);
		const kept = parts.owedRows.get(key);
		const element = kept?.shown === model ? kept.element : agentAppIcon(manifest, appHash(profileId, app.name));
		rows.set(key, { shown: model, element });
		element.dataset.owedPlace = key;
		if (colour) element.style.setProperty("--app-colour", colour);
		else element.style.removeProperty("--app-colour");
		lit(element, route.name === "company" && route.section === "app" && route.id === app.name);
		looks.set(app.name, {
			key: JSON.stringify([manifest.emblem, colour ?? ""]),
			colour,
			emblem: () => interfaceEmblem(manifest.emblem, 34),
		});
		elements.push(element);
	}
	parts.appLooks = looks;
	parts.owedRows = rows;
	for (const [index, element] of elements.entries()) element.style.setProperty("--i", String(index));
	reconcile(parts.appsOwed, elements);
	parts.appsOwed.hidden = elements.length === 0;
}

/** The drawer under the top row: the pages that are on (Mailbox, Members, Bank and the agents' pages) as icons,
 * four to a row. An icon is rebuilt only when what it shows changes. The four windows carry a dot while the drawer
 * is closed and a page has something waiting. */
function drawInterfaces(
	parts: RailParts,
	company: CompanyController,
	shown: readonly CompanyInterface[],
	apps: readonly CompanyApp[],
	concepts: number,
	route: Route,
): void {
	const profileId = company.profile.profileId;
	const activeName = route.name === "company" && route.section === "interface" ? route.id : undefined;
	const rows = new Map<string, { shown: string; element: HTMLElement }>();
	let waiting = 0;
	// What waits in each entry and the colour of its emblem, by its key in the drawer.
	const counts = new Map<string, number>();
	const colours = new Map<string, string | undefined>();
	// The member's own icon for each entry (20260930732000), drawn in place of the entry's; part of each tile's model,
	// so a change draws the tile anew. One of the app's own icons is read when picked and not read yet.
	const own = company.store.get();
	const emblemChoice = (key: string): { model: string; draw?: () => SVGSVGElement } => {
		const chosen = own.appLayout?.layout.emblems?.[fileKey(key)];
		if (!chosen) return { model: "" };
		if (!chosen.startsWith("custom:")) return { model: chosen, draw: () => interfaceEmblem(chosen as Emblem, 34) };
		const app = key.startsWith("app:") ? key.slice("app:".length) : undefined;
		if (!app) return { model: "" };
		if (!own.appIcons?.[app]) void company.loadAppIcons(app);
		const drawn = own.appIcons?.[app]?.find((entry) => `custom:${entry.id}` === chosen);
		return drawn ? { model: `${chosen}@${drawn.seq}`, draw: () => appIconEmblem(drawn.icon, 34) } : { model: "" };
	};
	const withEmblem = (element: HTMLElement, choice: { draw?: () => SVGSVGElement }) => {
		if (choice.draw) element.querySelector(".rail-app-stand > svg.interface-emblem")?.replaceWith(choice.draw());
		return element;
	};
	const elements = shown.map((entry) => {
		const { name, file } = entry;
		const count = interfaceBadge(company, file);
		waiting += count;
		counts.set(name, count);
		colours.set(name, PAGE_COLOURS[name]);
		const choice = emblemChoice(name);
		const model = JSON.stringify([name, file.name, file.about, file.emblem, count, choice.model]);
		const kept = parts.interfaceRows.get(name);
		const element =
			kept?.shown === model ? kept.element : withEmblem(appIcon(entry, `#/c/${profileId}/i/${name}`, count), choice);
		rows.set(name, { shown: model, element });
		element.dataset.appKey = name;
		element.dataset.ownEmblem = pageEmblem(name, file.emblem) ?? "page";
		element.classList.toggle("active", name === activeName);
		if (name === activeName) element.setAttribute("aria-current", "page");
		else element.removeAttribute("aria-current");
		return element;
	});
	const activeApp = route.name === "company" && route.section === "app" ? route.id : undefined;
	const appChoices = new Map<string, { model: string; draw?: () => SVGSVGElement }>();
	for (const app of apps) {
		const manifest = app.manifest;
		if (!manifest) continue;
		const key = `app:${app.name}`;
		colours.set(key, manifest.colour ?? undefined);
		const choice = emblemChoice(key);
		appChoices.set(app.name, choice);
		const model = JSON.stringify([app.name, manifest.name, manifest.about, manifest.emblem, choice.model]);
		const kept = parts.interfaceRows.get(key);
		const element =
			kept?.shown === model
				? kept.element
				: withEmblem(agentAppIcon(manifest, appHash(profileId, app.name)), choice);
		element.classList.toggle("is-drawing", Boolean(own.appIconsDrawing?.[app.name]));
		rows.set(key, { shown: model, element });
		element.dataset.appKey = key;
		element.dataset.ownEmblem = manifest.emblem;
		element.classList.toggle("active", app.name === activeApp);
		if (app.name === activeApp) element.setAttribute("aria-current", "page");
		else element.removeAttribute("aria-current");
		elements.push(element);
	}
	// The company's concepts: one entry for the Concepts viewer, which lists them all.
	if (concepts > 0) {
		const key = "concepts";
		colours.set(key, "gold");
		const choice = emblemChoice(key);
		const model = JSON.stringify([key, t("Concepts"), concepts, choice.model]);
		const kept = parts.interfaceRows.get(key);
		const element = kept?.shown === model ? kept.element : withEmblem(conceptsIcon(conceptsHash(profileId)), choice);
		rows.set(key, { shown: model, element });
		element.dataset.appKey = key;
		element.dataset.ownEmblem = "board";
		const open = route.name === "company" && route.section === "concepts";
		element.classList.toggle("active", open);
		if (open) element.setAttribute("aria-current", "page");
		else element.removeAttribute("aria-current");
		elements.push(element);
	}
	// What's new (own code storage step 4): one entry while a project of the company makes a website, its badge the
	// changes ready to go live.
	const whatsNew = company.store.get().whatsNew;
	if (whatsNew) {
		const key = "whats-new";
		waiting += whatsNew.ready;
		// A group it stands in sums its count, as a page's; its spark is orange, beside the other platform pages' colours.
		counts.set(key, whatsNew.ready);
		colours.set(key, "orange");
		const choice = emblemChoice(key);
		const model = JSON.stringify([key, t("What's new"), whatsNew.ready, choice.model]);
		const kept = parts.interfaceRows.get(key);
		const element =
			kept?.shown === model
				? kept.element
				: withEmblem(whatsNewIcon(`#/c/${profileId}/whats-new`, whatsNew.ready), choice);
		rows.set(key, { shown: model, element });
		element.dataset.appKey = key;
		element.dataset.ownEmblem = "spark";
		const open = route.name === "company" && route.section === "whats-new";
		element.classList.toggle("active", open);
		if (open) element.setAttribute("aria-current", "page");
		else element.removeAttribute("aria-current");
		elements.push(element);
	}
	parts.interfaceRows = rows;
	const ordered = orderApps(elements, (element) => element.dataset.appKey ?? "", parts.appsOrder);
	// Groups (Jonas, 11 Nov 2026): the company's, from apps/groups.md, and the member's own changes over them. What
	// neither names stands loose in the order above.
	const state = company.store.get();
	const byKey = new Map(ordered.map((element) => [fileKey(element.dataset.appKey ?? ""), element]));
	const { tree, refused } = arrangeAppsFully(state.appGroups ?? [], state.appLayout?.layout ?? EMPTY_APP_LAYOUT, [
		...byKey.keys(),
	]);
	parts.appRefused = refused;
	const tiles = flattenApps(tree, parts.appGroupsOpen);
	// Apps in a group take the group's colour; the member's own colours over the drawer's (Jonas, 12 Nov 2026).
	const resolved = appColours(tree, state.appLayout?.layout ?? EMPTY_APP_LAYOUT, (key) => colours.get(drawerKey(key)));
	const colourOf = (key: string) => colourHex(resolved.get(key));
	parts.appLooks = new Map(
		apps.flatMap((app): [string, AppLook][] => {
			const manifest = app.manifest;
			if (!manifest) return [];
			const key = `app:${app.name}`;
			const choice = appChoices.get(app.name) ?? emblemChoice(key);
			const colour = colourOf(key);
			const emblem = choice.draw ?? (() => interfaceEmblem(manifest.emblem, 34));
			return [[app.name, { key: JSON.stringify([choice.model || manifest.emblem, colour ?? ""]), colour, emblem }]];
		}),
	);
	const groupRows = new Map<string, { shown: string; element: HTMLElement }>();
	const drawn = tiles.map((tile) => {
		let element: HTMLElement;
		if (tile.node.kind === "group") {
			const group = tile.node;
			const inside = appsIn(group);
			const count = inside.reduce((sum, key) => sum + (counts.get(drawerKey(key)) ?? 0), 0);
			const colour = colourOf(tile.key);
			// Its colour is set in place, not by drawing it anew: a colour picked from its menu keeps the focus on it
			// (review r2 F1 on #1694).
			const model = JSON.stringify([group.id, group.name, count]);
			const kept = parts.groupRows.get(group.id);
			element = kept?.shown === model ? kept.element : groupIcon(group.name, count, colour);
			if (colour) element.style.setProperty("--app-colour", colour);
			else element.style.removeProperty("--app-colour");
			groupRows.set(group.id, { shown: model, element });
			element.dataset.appKey = tile.key;
			element.classList.toggle("is-open", tile.open);
			element.setAttribute("aria-expanded", String(tile.open));
		} else {
			element = byKey.get(tile.key)!;
			const colour = colourOf(tile.key);
			if (colour) element.style.setProperty("--app-colour", colour);
			else element.style.removeProperty("--app-colour");
		}
		if (tile.chain.length) element.dataset.inGroup = tile.chain.join(" ");
		else delete element.dataset.inGroup;
		return element;
	});
	parts.groupRows = groupRows;
	parts.appTree = tree;
	parts.appTiles = tiles;
	// WHY: New program lives behind the Building section's + now, never as a drawer tile that cannot be removed.
	parts.newProgram = undefined;
	for (const [index, element] of drawn.entries()) element.style.setProperty("--i", String(index));
	// A lifted icon keeps the order the drag shows; the drag's end draws the drawer afresh.
	if (!parts.appsDrag.dragging) placeTiles(parts, drawn);
	const dot = waiting > 0 && !parts.appsOpen;
	parts.apps.classList.toggle("has-waiting", dot);
	const label = dot ? `${t("Apps")}, ${t("{count} waiting", { count: waiting })}` : t("Apps");
	if (parts.apps.getAttribute("aria-label") !== label) parts.apps.setAttribute("aria-label", label);
}

/** An interface's badge on its emblem (§3 `badge`): how many of its rows wait, said in its label too. */
function countBadge(count: number): HTMLElement | null {
	return count > 0
		? h("span", { class: "rail-mention rail-count", "aria-hidden": "true" }, count > 99 ? "99+" : String(count))
		: null;
}

/** How an agent's app is drawn: its emblem and the colour of it. `key` changes when either does. */
export interface AppLook {
	readonly key: string;
	/** The emblem's colour, or undefined for the text's own. */
	readonly colour: string | undefined;
	/** The emblem, drawn anew at each call. */
	readonly emblem: () => SVGSVGElement;
}

/** An agent's app as the drawer draws it, for its card in a message (app/application.ts): the member's own icon and
 * colour for it, or its group's colour (Jonas, 12 Nov 2026). An app that is not in the drawer (not posted, a concept,
 * or the rail not drawn yet) is drawn as its manifest says. Undefined for an app with no manifest. */
export function appLook(company: CompanyController, app: CompanyApp): AppLook | undefined {
	const manifest = app.manifest;
	if (!manifest) return undefined;
	const drawer = railParts.get(company)?.appLooks.get(app.name);
	if (drawer) return drawer;
	const colour = colourHex(manifest.colour ?? undefined);
	return {
		key: JSON.stringify([manifest.emblem, colour ?? ""]),
		colour,
		emblem: () => interfaceEmblem(manifest.emblem, 34),
	};
}

/** Each page's colour; an agent's app takes the colour its manifest names (Jonas, 11 Nov 2026: black only had
 * "little distinction and contrast"). Charcoal and none draw in the text's colour. */
const PAGE_COLOURS: Record<string, string> = { mailbox: "blue", members: "purple", bank: "green", data: "purple" };

function pageEmblem(name: string, emblem: Emblem | null): Emblem | null {
	return name === "bank" ? "bank" : name === "data" ? "drawers" : emblem;
}

export function pageLook(name: string): AppLook {
	const colour = colourHex(PAGE_COLOURS[name]);
	const emblem = pageEmblem(name, null);
	return { key: JSON.stringify([emblem, colour ?? ""]), colour, emblem: () => interfaceEmblem(emblem, 34) };
}
function colourHex(colour: string | undefined): string | undefined {
	return colour && colour !== "charcoal" ? colourNameHex(colour) : undefined;
}

/** A group's tile: two stacked cards in its first app's colour, its name under it, and what waits inside. Open, the
 * cards fan apart (styles/interfaces.css). */
function groupIcon(name: string, count: number, colour: string | undefined): HTMLElement {
	const ns = "http://www.w3.org/2000/svg";
	const svg = document.createElementNS(ns, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("width", "34");
	svg.setAttribute("height", "34");
	svg.setAttribute("aria-hidden", "true");
	svg.setAttribute("class", "interface-emblem group-emblem");
	const card = (cls: string, x: number, y: number) => {
		const rect = document.createElementNS(ns, "rect");
		for (const [attr, value] of Object.entries({ class: cls, x, y, width: 14, height: 14, rx: 3.5 }))
			rect.setAttribute(attr, String(value));
		svg.append(rect);
	};
	card("group-card-back", 7.5, 2.5);
	card("group-card-front", 2.5, 7.5);
	const waiting = count > 0 ? t("{count} waiting", { count }) : null;
	const tile = h(
		"button",
		{
			type: "button",
			class: "rail-app rail-app-group",
			"aria-expanded": "false",
			"aria-label": waiting ? `${t("Group {name}", { name })}, ${waiting}` : t("Group {name}", { name }),
		},
		h("span", { class: "rail-app-stand" }, svg, countBadge(count)),
		h("span", { class: "rail-app-name" }, name),
	);
	if (colour) tile.style.setProperty("--app-colour", colour);
	return tile;
}

/** Each tile on its way out of the drawer, and its fold into a group if it has one. The drawer draws a tile it shows
 * again with the same element, so a tile that comes back, or goes at the end of its way out, loses its fold (`fill`
 * holds the fold's end, small and clear, until cancelled), and only the latest way out ends one (review F1 on #1729). */
const leavingTiles = new WeakMap<HTMLElement, { readonly fold?: Animation }>();

/** A tile out of its way out: whole again, in the grid's flow, its fold cancelled. */
function unleave(element: HTMLElement): void {
	leavingTiles.get(element)?.fold?.cancel();
	leavingTiles.delete(element);
	element.classList.remove("is-leaving", "is-folding");
	for (const property of ["left", "top", "width"]) element.style.removeProperty(property);
}

/** Puts the drawer's tiles in the grid. When which tiles it shows changed (a group opened or folded, an app moved),
 * the tiles that stay glide to their new places, new ones grow in after them, and those that go fade where they stood. */
function placeTiles(parts: RailParts, drawn: readonly HTMLElement[]): void {
	const grid = parts.appsGrid;
	const keys = drawn.map((element) => element.dataset.appKey ?? "").join("\n");
	const changed = parts.appKeysShown !== undefined && parts.appKeysShown !== keys;
	parts.appKeysShown = keys;
	const animate = changed && parts.appsOpen && !reducedMotion() && typeof grid.animate === "function";
	const before = animate
		? new Map([...grid.children].map((child) => [child as HTMLElement, child.getBoundingClientRect()]))
		: undefined;
	const box = animate ? grid.getBoundingClientRect() : undefined;
	// A tile that went and comes back is an ordinary tile again.
	for (const element of drawn) if (element.classList.contains("is-leaving")) unleave(element);
	// A tile already on its way out (a group folded a moment ago) keeps that way out, its fold included (review F1,
	// round 3, on #1729), and stands in the grid until it ends, whatever is drawn meanwhile (round 4): another group
	// opening, or a draw that changes no tile, as the answer to the write that made a group is (14 Nov 2026).
	const kept = new Set(drawn);
	const going = ([...grid.children] as HTMLElement[]).filter(
		(element) => !kept.has(element) && leavingTiles.has(element),
	);
	// They stay where they stand, after the drawn tiles, never taken out and put back: that would start a plain fade
	// (a CSS animation) again from whole (review F1 on #1795).
	reconcile(grid, [...drawn, ...going]);
	// The draw gave each its key again: out of the drawer's order while it goes, as when it first left.
	for (const element of going) element.removeAttribute("data-app-key");
	// Folding a group: its tile, where its apps go back into (Jonas, 13 Nov 2026: "missing an animation when a group is
	// collapsing").
	const folding = parts.appFolding;
	parts.appFolding = undefined;
	if (!before || !box) return;
	const groupTile = folding ? drawn.find((element) => element.dataset.appKey === folding) : undefined;
	const target = groupTile?.querySelector(".rail-app-stand")?.getBoundingClientRect();
	const enteringTiles: HTMLElement[] = [];
	const moves: { element: HTMLElement; dx: number; dy: number }[] = [];
	for (const element of drawn) {
		const was = before.get(element);
		if (!was || element.classList.contains("is-leaving")) {
			enteringTiles.push(element);
			continue;
		}
		const now = element.getBoundingClientRect();
		const dx = was.left - now.left;
		const dy = was.top - now.top;
		if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) moves.push({ element, dx, dy });
	}
	if (enteringTiles.length > 0) {
		for (let i = 0; i < enteringTiles.length; i++) {
			const element = enteringTiles[i]!;
			element.style.setProperty("--enter-i", String(i));
			element.classList.remove("is-entering");
		}
		void grid.offsetWidth;
		for (const element of enteringTiles) {
			element.classList.add("is-entering");
			element.addEventListener("animationend", () => element.classList.remove("is-entering"), { once: true });
		}
	}
	for (const { element, dx, dy } of moves) {
		element.animate([{ translate: `${dx}px ${dy}px` }, { translate: "0 0" }], {
			duration: 400,
			easing: easing("--ease-out"),
		});
	}
	const centre = (rect: DOMRect) => ({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
	const leaving = [...before].filter(([element]) => !kept.has(element) && !leavingTiles.has(element));
	// Into the group's tile, the nearest first (review F3 on #1729: the drawer's order is not the distance once a row
	// wraps).
	const into = target ? centre(target) : undefined;
	const far = (rect: DOMRect) => (into ? Math.hypot(centre(rect).x - into.x, centre(rect).y - into.y) : 0);
	const turn = new Map(
		[...leaving].sort(([, a], [, b]) => far(a) - far(b)).map(([element], index) => [element, index] as const),
	);
	for (const [element, was] of leaving) {
		// Out of the drawer's order while it fades: no drag counts it (each draw gives a tile its key again).
		element.removeAttribute("data-app-key");
		element.classList.add("is-leaving");
		element.style.left = `${was.left - box.left}px`;
		element.style.top = `${was.top - box.top}px`;
		element.style.width = `${was.width}px`;
		grid.append(element);
		let ms = 240;
		let fold: Animation | undefined;
		if (into) {
			// Into the group's tile: each app shrinks and goes back behind it, a moment after the one nearer it.
			const from = centre(element.querySelector(".rail-app-stand")?.getBoundingClientRect() ?? was);
			const dx = into.x - from.x;
			const dy = into.y - from.y;
			const delay = Math.min(turn.get(element) ?? 0, 6) * 18;
			element.classList.add("is-folding");
			fold = element.animate(
				[
					{ translate: "0 0", scale: "1", opacity: 1 },
					{ opacity: 1, offset: 0.4 },
					{ translate: `${dx}px ${dy}px`, scale: "0.2", opacity: 0 },
				],
				{ duration: 340, delay, easing: easing("--ease-out"), fill: "both" },
			);
			ms = 340 + delay + 20;
		}
		const leave = { fold };
		leavingTiles.set(element, leave);
		setTimeout(() => {
			// Come back meanwhile, or gone again on a newer way out: not this one's to end.
			if (leavingTiles.get(element) !== leave) return;
			element.remove();
			unleave(element);
		}, ms);
	}
}

/** The member's document as the next change builds on it: without the places the drawer's arrangement refused. */
function ownAppLayout(company: CompanyController, parts: RailParts): MemberAppLayout | undefined {
	const layout = company.store.get().appLayout?.layout;
	return layout && withoutRefused(layout, parts.appRefused);
}

/** Whether the drawer's arrangement is the member's own to change (20260930728000). */
function appsArrangeable(company: CompanyController): boolean {
	const state = company.store.get();
	return Boolean(
		state.appLayout && !state.appLayoutUnavailable && company.ownSidebar() && !company.resettingSidebar(),
	);
}

function toggleAppGroup(company: CompanyController, parts: RailParts, id: string): void {
	if (parts.appGroupsOpen.has(id)) {
		parts.appGroupsOpen.delete(id);
		// A group inside folds with it.
		const group = parts.appTree.length
			? groupsOf(parts.appTree).find((entry) => entry.group.id === id)?.group
			: undefined;
		for (const inner of group ? groupsOf(group.items) : []) parts.appGroupsOpen.delete(inner.group.id);
		parts.appFolding = groupKey(id);
	} else parts.appGroupsOpen.add(id);
	storeGroupsOpen(company.profile.profileId, parts.appGroupsOpen);
	parts.redraw();
}

/** A drag or Alt-arrow move in the drawer: the moved tile joins the group of the tile before it (the group itself when
 * that tile is an open group's), standing after it. */
function moveInDrawer(company: CompanyController, parts: RailParts, order: readonly string[], moved: string): void {
	const layout = ownAppLayout(company, parts);
	if (!layout) return;
	const keys = order.map(fileKey);
	const key = fileKey(moved);
	const at = keys.indexOf(key);
	const previous = at > 0 ? parts.appTiles.find((tile) => tile.key === keys[at - 1]) : undefined;
	let group: string | null = null;
	let after: string | null = null;
	if (previous?.node.kind === "group" && previous.open) group = previous.node.id;
	else if (previous) {
		group = previous.chain.at(-1) ?? null;
		after = previous.key;
	}
	// A group never goes into itself; the drawer draws it back where it was.
	if (isGroupKey(key) && (group === groupIdOf(key) || previous?.chain.includes(groupIdOf(key)))) return;
	void company.changeAppLayout(placeApp(layout, parts.appTree, key, group, after));
}

/** An app held over another app makes a group of the two; over a group, goes into it. A group never goes into a group
 * this way, and no group stands deeper than one group in. */
function canMergeApps(parts: RailParts, dragged: string, onto: string): boolean {
	const from = parts.appTiles.find((tile) => tile.key === fileKey(dragged));
	const to = parts.appTiles.find((tile) => tile.key === fileKey(onto));
	if (!from || !to || from === to || from.node.kind === "group") return false;
	return to.node.kind === "group" || to.chain.length < 2;
}

function mergeApps(company: CompanyController, parts: RailParts, dragged: string, onto: string): void {
	const layout = ownAppLayout(company, parts);
	const to = parts.appTiles.find((tile) => tile.key === fileKey(onto));
	if (!layout || !to) return;
	const key = fileKey(dragged);
	if (to.node.kind === "group") {
		const last = to.node.items.at(-1);
		void company.changeAppLayout(placeApp(layout, parts.appTree, key, to.node.id, last ? nodeKey(last) : null));
		return;
	}
	const nameOf = (drawer: string) =>
		findByDataset(parts.appsGrid, "[data-app-key]", (el) => el.dataset.appKey === drawer)?.querySelector(
			".rail-app-name",
		)?.textContent ?? "";
	// Letting go makes the group at once, named from the two apps (Jonas, 12 Nov 2026: "if i drag interfaces over each
	// other and let go it should create a group"); Rename group in its menu changes the name. It starts folded, the two
	// apps going into its tile as a folding group's do (Jonas, 14 Nov 2026: "it should also start out collapsed").
	const name = suggestGroupName(nameOf(onto), nameOf(dragged), t("Group"));
	const id = `m-${crypto.randomUUID().slice(0, 8)}`;
	parts.appFolding = groupKey(id);
	void company.changeAppLayout(makeAppGroup(layout, parts.appTree, key, to.key, name, id));
}

/** A page's icon in the drawer: its emblem with its name under it. */
function appIcon(entry: CompanyInterface, href: string, count: number): HTMLElement {
	const file = entry.file;
	const waiting = count > 0 ? t("{count} waiting", { count }) : null;
	return h(
		"a",
		{
			class: "rail-app",
			href,
			draggable: "false",
			"data-interface-page": entry.name,
			...(waiting ? { "aria-label": `${file.name}, ${waiting}` } : {}),
		},
		h(
			"span",
			{ class: "rail-app-stand" },
			interfaceEmblem(pageEmblem(entry.name, file.emblem), 34),
			countBadge(count),
		),
		h("span", { class: "rail-app-name" }, file.name),
	);
}

/** An agent's posted app in the drawer: its emblem with its name under it, a link to the app's own page. A press on
 * the icon of the app that is already open reads the app again (application.ts follows a link to the open app's page
 * that way): the app's page has no Reload of its own. */
function agentAppIcon(manifest: AppManifest, href: string): HTMLElement {
	return h(
		"a",
		{
			class: "rail-app",
			href,
			draggable: "false",
		},
		h("span", { class: "rail-app-stand" }, interfaceEmblem(manifest.emblem, 34)),
		h("span", { class: "rail-app-name" }, manifest.name),
	);
}

/** The Concepts entry in the drawer: the concepts' emblem with "Concepts" under it, a link to the Concepts viewer. */
function conceptsIcon(href: string): HTMLElement {
	const label = t("Concepts");
	return h(
		"a",
		{
			class: "rail-app rail-concepts",
			href,
			draggable: "false",
		},
		h("span", { class: "rail-app-stand" }, interfaceEmblem("board", 34)),
		h("span", { class: "rail-app-name" }, label),
	);
}

function websiteIcon(name: string, href: string): HTMLElement {
	return h(
		"a",
		{ class: "rail-app rail-website", href, draggable: "false" },
		h("span", { class: "rail-app-stand" }, interfaceEmblem("globe", 34)),
		h("span", { class: "rail-app-name" }, name),
	);
}

/** The What's new entry in the drawer: its spark with "What's new" under it and how many changes are ready, a link to
 * the page. */
function whatsNewIcon(href: string, count: number): HTMLElement {
	const label = t("What's new");
	const waiting = count > 0 ? t("{count} waiting", { count }) : null;
	return h(
		"a",
		{
			class: "rail-app rail-whats-new",
			href,
			draggable: "false",
			...(waiting ? { "aria-label": `${label}, ${waiting}` } : {}),
		},
		h("span", { class: "rail-app-stand" }, interfaceEmblem("spark", 34), countBadge(count)),
		h("span", { class: "rail-app-name" }, label),
	);
}

/* ---- The rail's menus and dragging --------------------------------------------------- */

const newSectionId = () => crypto.randomUUID();

function sameName(sidebar: CompanySidebar, name: string, except?: string) {
	return sidebar.sections.find(
		(section) => section.sectionId !== except && section.name.toLocaleLowerCase() === name.toLocaleLowerCase(),
	);
}

/** What the rail places: an agent, a group chat or a member contact, known by the row it was picked from. */
interface RailItem {
	id: string;
	kind: "agent" | "room" | "member";
}
/** An agent or a group chat: what the company's sidebar itself places, pins and hides. A contact's place is its
 * member's own (app/rail-contacts.ts). */
interface SidebarItem {
	id: string;
	kind: "agent" | "room";
}

/** The item a rail element stands for, by its data attribute. */
function railItemOf(element: HTMLElement | undefined): RailItem | undefined {
	const agentId = element?.dataset.agentId;
	const roomId = element?.dataset.roomId;
	const memberId = element?.dataset.memberId;
	return agentId
		? { id: agentId, kind: "agent" }
		: roomId
			? { id: roomId, kind: "room" }
			: memberId
				? { id: memberId, kind: "member" }
				: undefined;
}

/** The company's other members this member has a chat with, in the order they joined, and each as a contact where
 * the rail draws it. */
function companyContacts(company: CompanyController) {
	const state = company.store.get();
	const chats = state.memberChatsUnavailable ? undefined : state.memberChats;
	const sidebar = state.sidebarUnavailable ? undefined : state.sidebar;
	const others = new Map(
		(state.team?.members ?? [])
			.filter((member) => member.userId !== company.userId && chats?.[member.userId])
			.map((member) => [member.userId, member]),
	);
	const contacts = railContacts(
		[...others.keys()],
		chats ?? {},
		sidebar ? new Set(sidebar.sections.map((item) => item.sectionId)) : undefined,
	);
	return { others, contacts };
}

/** The member's chats, where the cloud keeps contacts' places (20260930717000): what a contact's menu, drag and
 * Alt-arrow need. Undefined on a cloud that keeps none: contacts stay where the cloud lists them. */
function placedChats(company: CompanyController) {
	const state = company.store.get();
	return state.memberChatsUnavailable || state.memberContactPlacing !== true ? undefined : state.memberChats;
}

/** The pinned row or the Members group as the company holds it, whatever a search hides: the pinned agents and group
 * chats the company still has, with the member's contacts that show there among them. A menu's Pin and Unpin put a
 * contact after these. */
function keptOrder(company: CompanyController, zone: "pinned" | typeof MEMBERS_ZONE): string[] {
	const state = company.store.get();
	const sidebar = state.sidebarUnavailable ? undefined : state.sidebar;
	const roster = company.sidebarRoster();
	return weave(
		zone === "pinned" ? (sidebar?.pinned ?? []).filter((itemId) => roster.includes(itemId)) : [],
		companyContacts(company).contacts.filter((contact) => contact.zone === zone && !contact.hidden),
	);
}

/** Whether the pinned row has room for one more card. It holds PIN_LIMIT of them, whatever they are: the pinned
 * agents and group chats and the member's pinned contacts count alike, by drag and from a menu or a card. */
const pinnedRowFull = (company: CompanyController) => keptOrder(company, "pinned").length >= PIN_LIMIT;

/** Keeps the member's contacts where a zone's rows stand after a drop or a step (`order`, as the member sees the
 * zone then): each after the agent or group chat before it. `show` names a contact that shows again there. */
function settleContacts(company: CompanyController, zone: string, order: readonly string[], show?: string): void {
	const chats = placedChats(company);
	if (!chats) return;
	const changes = contactPlaces(zone, order, chats, show);
	if (changes.length) placeContacts(company, changes);
}

/** Keeps places the member just made; what an earlier try said in the rail goes with the new one. */
function placeContacts(company: CompanyController, changes: readonly MemberContactPlacing[]): void {
	company.reportRailError(undefined);
	company.memberChats.place(changes);
}

function personWhereIn(company: CompanyController, userId: string): PersonWhere | undefined {
	const state = company.store.get();
	const surfaces = surfacesOf(company)?.state.surfaces ?? [];
	return personWhere(company.profile.profileId, state.here, userId, {
		surface: (slug) => surfaces.find((surface) => surface.status === "active" && surface.slug.toLowerCase() === slug),
		agent: (id) => {
			const agent = state.staff.find((item) => item.id.toLowerCase() === id && item.employmentStatus === "active");
			return agent ? { id: agent.id, name: agent.displayName } : undefined;
		},
		room: (id) => {
			const session = state.sessions.find(
				(item) => isGroupChat(item) && String(item.executionScope?.roomId).toLowerCase() === id,
			);
			return session ? { sessionId: session.sessionId, title: session.title } : undefined;
		},
		page: (name) => companyInterfaces(company).find((entry) => entry.name === name)?.file.name,
	});
}

function contactMenu(company: CompanyController, userId: string): MenuEntry[] {
	const name = company.memberName(userId);
	const where = personWhereIn(company, userId);
	const chat = `#/c/${company.profile.profileId}/member/${userId}`;
	const items: MenuEntry[] = [
		...(where
			? [
					{
						label: t("Go to {name}", { name: name.trim().split(/\s+/)[0] || name }),
						lead: personAvatar(name, userId),
						select: () => {
							location.hash = where.href;
						},
					},
				]
			: []),
		{
			label: t("Message"),
			icon: "feedback",
			select: () => {
				location.hash = chat;
			},
		},
	];
	const contact = companyContacts(company).contacts.find((item) => item.userId === userId);
	if (!contact || !placedChats(company)) return items;
	items.push({ kind: "separator" });
	const state = company.store.get();
	const sidebar = state.sidebarUnavailable ? undefined : state.sidebar;
	if (sidebar && !contact.hidden && contact.zone === "pinned")
		items.push({
			label: t("Unpin"),
			icon: "unpin",
			// Back to the Members group, after the contacts there.
			select: () => settleContacts(company, MEMBERS_ZONE, [...keptOrder(company, MEMBERS_ZONE), userId]),
		});
	else if (sidebar && !contact.hidden)
		items.push({
			label: t("Pin"),
			icon: "pin",
			select: () => {
				if (pinnedRowFull(company)) company.reportRailError(t("The pinned row is full. Unpin something first."));
				else settleContacts(company, "pinned", [...keptOrder(company, "pinned"), userId]);
			},
		});
	items.push({
		label: contact.hidden ? t("Show in sidebar") : t("Hide from sidebar"),
		icon: contact.hidden ? "show" : "hide",
		select: () => {
			// Hidden, a contact keeps its place: shown again, it stands where it stood. Not in the pinned row: a hidden
			// contact loses its pin, as a hidden agent does, so the row's cards are always the ones that show. (A
			// contact another page left hidden with its pin comes back to the row only while it has room.)
			const unpinned =
				contact.zone === "pinned" && (!contact.hidden || pinnedRowFull(company))
					? contactPlaces(MEMBERS_ZONE, [...keptOrder(company, MEMBERS_ZONE), userId], placedChats(company) ?? {})
					: undefined;
			placeContacts(
				company,
				unpinned
					? unpinned.map((change) => (change.userId === userId ? { ...change, hidden: !contact.hidden } : change))
					: [{ userId, place: contact.place, hidden: !contact.hidden }],
			);
		},
	});
	return items;
}

/** Moves an agent or a group chat: the sidebar names each by its own kind of id. */
function moveRequest(
	item: SidebarItem,
	sectionId: string | null,
	options: { order?: string[]; unpin?: boolean } = {},
): SidebarRequest {
	return item.kind === "room"
		? { action: "move_room", roomId: item.id, sectionId, ...options }
		: { action: "move_agent", staffAgentId: item.id, sectionId, ...options };
}

function hideRequest(item: SidebarItem, hidden: boolean): SidebarRequest {
	return item.kind === "room"
		? { action: "set_hidden", roomId: item.id, hidden }
		: { action: "set_hidden", staffAgentId: item.id, hidden };
}

/** Asks for a new section's name and makes it; with an agent or a group chat, moves it
 * into the section (a name that already exists moves it there instead). */
async function askSectionName(company: CompanyController, item?: SidebarItem): Promise<void> {
	const name = await nameDialog({
		title: t("New section"),
		label: t("Section name"),
		confirm: t("Create"),
		maxLength: SECTION_NAME_LIMIT,
		signal: company.signal,
	});
	const sidebar = company.store.get().sidebar;
	if (!name || !sidebar) return;
	// A pinned item leaves the pinned row for its section, as when it is dragged there;
	// a hidden one is shown again.
	const unpin = item && sidebar.pinned.includes(item.id) ? { unpin: true } : {};
	if (item && sidebar.hidden.includes(item.id)) void company.changeSidebar(hideRequest(item, false));
	const existing = sameName(sidebar, name);
	if (existing && item) {
		// Naming a section that exists moves the item there.
		void company.changeSidebar(moveRequest(item, existing.sectionId, unpin));
		return;
	}
	if (existing) {
		company.reportRailError(t("A section called {name} already exists.", { name: `"${existing.name}"` }));
		return;
	}
	const placed = !item
		? {}
		: item.kind === "room"
			? { roomId: item.id, ...unpin }
			: { staffAgentId: item.id, ...unpin };
	void company.changeSidebar({ action: "create_section", sectionId: newSectionId(), name, ...placed });
}

/** Whether the member may change sections and places: always in their own sidebar (20260930727000); on an older
 * cloud, where a change is the company's, with the right to write. */
function canOrganize(company: CompanyController): boolean {
	const state = company.store.get();
	return company.ownSidebar() || Boolean(state.sidebar && !state.sidebarUnavailable && state.team?.capabilities.write);
}

/** Reset sidebar (Jonas, 11 Nov 2026): back to the company's sidebar, from the menu of the rail's empty space and of a
 * section's title. With nothing of the member's own it shows greyed out and says why. */
function resetEntries(company: CompanyController, parts: RailParts): MenuEntry[] {
	const own = company.ownSidebar() ? company.store.get().sidebar?.own : undefined;
	if (!own) return [];
	const changes = own.changes + (storedAppsOrder(company.profile.profileId).length ? 1 : 0);
	return [
		{ kind: "separator" },
		changes
			? {
					label: t("Reset sidebar…"),
					icon: "reset",
					hint: changes === 1 ? t("1 change of yours") : t("{count} changes of yours", { count: changes }),
					select: () => void askResetSidebar(company, parts),
				}
			: {
					label: t("Reset sidebar"),
					icon: "reset",
					hint: t("You have {company}'s sidebar", { company: companyInSentence(company.profile.profileName) }),
					disabled: true,
					select: () => {},
				},
	];
}

/** What a reset takes away, one line each, in the member's words. */
function ownChangeLines(company: CompanyController, own: SidebarOwnChanges): string[] {
	const lines: string[] = [];
	const rooms = company.groupChatRooms();
	const names = own.moved
		.map((id) => company.staffById(id)?.displayName ?? rooms.get(id)?.title)
		.filter((name): name is string => Boolean(name));
	if (names.length === 1) lines.push(t("{name} where you put it", { name: names[0]! }));
	else if (names.length > 1)
		lines.push(
			names.length <= 3
				? t("{names} where you put them", { names: names.join(", ") })
				: t("{count} agents and group chats where you put them", { count: names.length }),
		);
	for (const section of own.sections) {
		if (section.change === "added") lines.push(t("Your section {name}", { name: `"${section.name}"` }));
		else if (section.change === "renamed")
			lines.push(t("{from} renamed {name}", { from: `"${section.from ?? ""}"`, name: `"${section.name}"` }));
		else lines.push(t("{name} removed from your sidebar", { name: `"${section.name}"` }));
	}
	if (own.pinned) lines.push(own.pinned === 1 ? t("1 pinned") : t("{count} pinned", { count: own.pinned }));
	if (own.hidden) lines.push(own.hidden === 1 ? t("1 hidden") : t("{count} hidden", { count: own.hidden }));
	if (own.contacts)
		lines.push(
			own.contacts === 1
				? t("1 member placed or hidden")
				: t("{count} members placed or hidden", { count: own.contacts }),
		);
	if (own.pages) lines.push(own.pages === 1 ? t("1 page hidden") : t("{count} pages hidden", { count: own.pages }));
	if (own.apps)
		lines.push(
			own.apps === 1 ? t("1 app or group arranged") : t("{count} apps or groups arranged", { count: own.apps }),
		);
	if (own.surfaces) lines.push(t("The order and sections of your interfaces"));
	if (storedAppsOrder(company.profile.profileId).length) lines.push(t("The order of your apps"));
	return lines;
}

/** Asks first, listing what goes, then resets: the cloud takes the member's changes away and the apps drawer's order
 * on this device goes with them. The rail then offers Undo. */
async function askResetSidebar(company: CompanyController, parts: RailParts): Promise<void> {
	const own = company.store.get().sidebar?.own;
	if (!own) return;
	const sure = await confirmDialog(
		t("Reset your sidebar? These changes of yours go away, and you get {company}'s sidebar:", {
			company: companyInSentence(company.profile.profileName),
		}),
		t("Reset"),
		false,
		undefined,
		company.signal,
		ownChangeLines(company, own),
	);
	if (!sure) return;
	const profileId = company.profile.profileId;
	const appsOrder = storedAppsOrder(profileId);
	if (!(await company.resetSidebar())) return;
	storeAppsOrder(profileId, []);
	parts.appsOrder = [];
	parts.context?.refreshInterfacePages?.();
	company.store.set({ sidebarReset: { appsOrder } });
}

/** Undo of the reset just made: the member's changes come back, and the apps' order on this device too unless the
 * member ordered them again since. A failed Undo keeps its offer, to try again. */
async function undoSidebarReset(company: CompanyController, parts: RailParts): Promise<void> {
	const reset = company.store.get().sidebarReset;
	if (!reset || reset.undoing) return;
	const undoing = { ...reset, undoing: true };
	company.store.set({ sidebarReset: undoing });
	if (!(await company.resetSidebar(true))) {
		// Tried again from the same offer, unless a newer one (or nothing) took its place meanwhile.
		if (company.store.get().sidebarReset === undoing) company.store.set({ sidebarReset: reset });
		return;
	}
	const profileId = company.profile.profileId;
	if (!storedAppsOrder(profileId).length) {
		storeAppsOrder(profileId, reset.appsOrder);
		parts.appsOrder = reset.appsOrder;
	}
	parts.context?.refreshInterfacePages?.();
	company.store.set({ sidebarReset: undefined });
}

/** An agent's card from the rail: Pin or Unpin and Hide (or Show, for a hidden agent) where the member has a
 * sidebar, its conversation's id to copy, and Delete for owners and admins. Pinning and moving are drags; the name edits on the card. */
/** Pin or unpin from a card: this member's own pins, so no edit rights are needed, and a tap works where a drag
 * can't (a phone). Nothing to offer when the pinned row is full and the item is not in it. The click reads the
 * sidebar as it is then: a card stays open across refreshes, and another tab may have pinned meanwhile. */
function pinActions(company: CompanyController, sidebar: CompanySidebar, itemId: string): CardFootActions {
	const pinned = sidebar.pinned.includes(itemId);
	if (!pinned && pinnedRowFull(company)) return {};
	return {
		pinned,
		pin: () => {
			const now = company.store.get();
			const current = now.sidebarUnavailable ? undefined : now.sidebar;
			if (!current) return;
			// A pin list can still name an item deleted since it was read; the cloud refuses those.
			const roster = company.sidebarRoster();
			const pins = current.pinned.filter((pin) => roster.includes(pin));
			// What the card offered: already done elsewhere meanwhile is nothing to send.
			if (pinned !== pins.includes(itemId)) return;
			if (!pinned && pinnedRowFull(company)) {
				company.reportRailError(t("The pinned row is full. Unpin something first."));
				return;
			}
			void company.changeSidebar({
				action: "set_pins",
				order: pinned ? pins.filter((pin) => pin !== itemId) : [...pins, itemId],
			});
		},
	};
}

function agentCard(company: CompanyController, parts: RailParts, agent: HostedStaffAgent): AgentCardActions {
	const state = company.store.get();
	const actions = parts.context?.agentActions;
	const sidebar = state.sidebarUnavailable ? undefined : state.sidebar;
	const isCofounder = agent.id === company.cofounderId();
	const item: SidebarItem = { id: agent.id, kind: "agent" };
	const hidden = Boolean(sidebar?.hidden.includes(agent.id));
	const conversationId = company.primarySessionFor(agent.id)?.sessionId;
	return {
		...(conversationId ? { conversationId } : {}),
		...(sidebar && !isCofounder ? pinActions(company, sidebar, agent.id) : {}),
		...(sidebar && !isCofounder
			? { hidden, hide: () => void company.changeSidebar(hideRequest(item, !hidden)) }
			: {}),
		...(!isCofounder && state.team?.capabilities.authorize === true && actions?.deleteAgent
			? { remove: () => void deleteAgent(company, parts, agent) }
			: {}),
	};
}

/** A group chat's card from the rail: its conversation's id to copy, Pin or Unpin and Hide (or Show) where the
 * cloud places group chats, and Delete for owners and admins. Moving is a drag; the name edits on the card. */
function groupCard(
	company: CompanyController,
	parts: RailParts,
	session: HostedSession,
	roomId: string,
): CardFootActions {
	const state = company.store.get();
	const sidebar = state.sidebarUnavailable ? undefined : state.sidebar;
	const placeable = Boolean(sidebar?.groupChats) && company.groupChatRooms().has(roomId);
	const canAuthorize = state.team?.capabilities.authorize === true && state.team.capabilities.write === true;
	const item: SidebarItem = { id: roomId, kind: "room" };
	const hidden = Boolean(sidebar?.hidden.includes(roomId));
	return {
		conversationId: session.sessionId,
		...(placeable ? pinActions(company, sidebar!, roomId) : {}),
		...(placeable ? { hidden, hide: () => void company.changeSidebar(hideRequest(item, !hidden)) } : {}),
		...(canAuthorize && parts.context?.agentActions?.deleteGroup
			? { remove: () => void deleteGroup(company, parts, session, roomId) }
			: {}),
	};
}

async function deleteGroup(
	company: CompanyController,
	parts: RailParts,
	session: HostedSession,
	roomId: string,
): Promise<void> {
	const remove = parts.context?.agentActions?.deleteGroup;
	if (!remove) return;
	const confirmed = await confirmDialog(
		t("Delete {name}? The group chat is removed for everyone. This cannot be undone.", { name: session.title }),
		t("Delete"),
		true,
		undefined,
		company.signal,
	);
	if (!confirmed) return;
	try {
		await remove(session.sessionId, roomId, company.signal);
		const route = parts.context?.route;
		// The deleted group chat has nothing left to show.
		if (route?.name === "company" && route.section === "chat" && route.id === session.sessionId)
			location.hash = `#/c/${company.profile.profileId}`;
		// The cloud closes the conversation and drops the group chat from every sidebar.
		await Promise.all([company.refreshSessions(), company.refreshSidebar()]);
	} catch {
		if (!company.signal.aborted) company.reportRailError(t("{name} could not be deleted.", { name: session.title }));
	}
}

async function deleteAgent(company: CompanyController, parts: RailParts, agent: HostedStaffAgent): Promise<void> {
	const remove = parts.context?.agentActions?.deleteAgent;
	if (!remove) return;
	const confirmed = await confirmDialog(
		t(
			"Delete {name}? The agent leaves the company for everyone, with its conversations and routines. This cannot be undone.",
			{ name: agent.displayName },
		),
		t("Delete"),
		true,
		undefined,
		company.signal,
	);
	if (!confirmed) return;
	try {
		await remove(agent, company.signal);
		const route = parts.context?.route;
		// The deleted agent's page has nothing left to show.
		if (
			route?.name === "company" &&
			((route.section === "staff" && route.id === agent.id) ||
				(route.section === "chat" && route.id === company.primarySessionFor(agent.id)?.sessionId))
		)
			location.hash = `#/c/${company.profile.profileId}`;
		// The cloud closes the agent's conversations with it and drops it from every sidebar.
		await Promise.all([company.refreshStaff(), company.refreshSessions(), company.refreshSidebar()]);
	} catch (error) {
		if (company.signal.aborted) return;
		company.reportRailError(
			error instanceof Error && /projects this agent leads/i.test(error.message)
				? t("{name} could not be deleted. Hand over the projects it leads first.", { name: agent.displayName })
				: t("{name} could not be deleted.", { name: agent.displayName }),
		);
	}
}

function sectionMenu(company: CompanyController, parts: RailParts, sectionId: string): MenuEntry[] {
	const sidebar = company.store.get().sidebar;
	const section = sidebar?.sections.find((item) => item.sectionId === sectionId);
	if (!sidebar || !section || !canOrganize(company)) return [];
	return [
		{
			label: t("Rename section"),
			icon: "edit",
			select: async () => {
				const name = await nameDialog({
					title: t("Rename section"),
					label: t("Section name"),
					value: section.name,
					confirm: t("Rename"),
					maxLength: SECTION_NAME_LIMIT,
					signal: company.signal,
				});
				if (!name) return;
				const clash = sameName(company.store.get().sidebar ?? sidebar, name, sectionId);
				if (clash)
					company.reportRailError(t("A section called {name} already exists.", { name: `"${clash.name}"` }));
				else void company.changeSidebar({ action: "rename_section", sectionId, name });
			},
		},
		{ kind: "separator" },
		{
			label: t("Delete section"),
			icon: "trash",
			danger: true,
			select: async () => {
				const name = `"${section.name}"`;
				// In the member's own sidebar (20260930727000) nobody else's changes.
				const question = !company.ownSidebar()
					? t(
							"Delete the section {name}? Its agents and group chats move to Unassigned, for everyone in the company.",
							{ name },
						)
					: section.mine
						? t(
								"Delete your section {name}? Its agents and group chats go back to where the company keeps them.",
								{ name },
							)
						: t(
								"Remove {name} from your sidebar? Its agents and group chats move to Unassigned. Nobody else's sidebar changes.",
								{ name },
							);
				if (await confirmDialog(question, t("Delete section"), true, undefined, company.signal))
					void company.changeSidebar({ action: "delete_section", sectionId });
			},
		},
		...resetEntries(company, parts),
	];
}

/** Right-click anywhere in the rail list: an agent, a group chat, a contact, a section's title, or the rail itself. */
function openRailMenu(company: CompanyController, parts: RailParts, event: MouseEvent): void {
	const target = event.target as Element;
	if (parts.drag.dragging) {
		event.preventDefault();
		return;
	}
	if (event.defaultPrevented) return;
	// Shift with a mouse right-click keeps the browser's own menu (Open in new tab, Copy link).
	// A menu opened from the keyboard carries no pointer position.
	if (event.shiftKey && (event.clientX || event.clientY)) return;
	const agentElement = target.closest<HTMLElement>("[data-agent-id], [data-cofounder-id]");
	const roomElement = target.closest<HTMLElement>("[data-room-id]");
	const titleElement = target.closest<HTMLElement>(".rail-section-title[data-section-id]");
	const pageElement = target.closest<HTMLElement>("[data-interface-page]");
	const memberElement = target.closest<HTMLElement>("[data-member-id]");
	const scheduledElement = target.closest<HTMLElement>("[data-scheduled-agent]");
	const hubSessionElement = target.closest<HTMLElement>("[data-hub-session]");
	const hubExplorationElement = target.closest<HTMLElement>("[data-hub-exploration]");
	let items: MenuEntry[] = [];
	let label = t("Sidebar");
	let opener: HTMLElement = parts.list;
	let findOpener: (() => HTMLElement | null) | undefined;
	if (scheduledElement?.dataset.scheduledAgent) {
		const automationId = scheduledElement.dataset.scheduledAgent;
		items = automationMenu(company, automationId);
		label = t("{name} actions", { name: scheduledElement.querySelector("strong")?.textContent ?? t("Scheduled") });
		opener = scheduledElement.querySelector<HTMLElement>(".rail-agent-hub-row") ?? scheduledElement;
		findOpener = () => {
			const row = [...parts.list.querySelectorAll<HTMLElement>("[data-scheduled-agent]")].find(
				(item) => item.dataset.scheduledAgent === automationId,
			);
			return row?.querySelector<HTMLElement>(".rail-agent-hub-row") ?? row ?? null;
		};
	} else if (hubSessionElement?.dataset.hubSession) {
		const sessionId = hubSessionElement.dataset.hubSession;
		items = hubSessionMenu(company, sessionId);
		label = t("{name} actions", { name: hubSessionElement.querySelector("strong")?.textContent ?? t("Working") });
		opener = hubSessionElement;
		findOpener = () =>
			[...parts.list.querySelectorAll<HTMLElement>("[data-hub-session]")].find(
				(item) => item.dataset.hubSession === sessionId,
			) ?? null;
	} else if (hubExplorationElement?.dataset.hubExploration) {
		const explorationId = hubExplorationElement.dataset.hubExploration;
		items = hubExplorationMenu(company, explorationId);
		label = t("{name} actions", {
			name: hubExplorationElement.querySelector("strong")?.textContent ?? t("Working"),
		});
		opener = hubExplorationElement;
		findOpener = () =>
			[...parts.list.querySelectorAll<HTMLElement>("[data-hub-exploration]")].find(
				(item) => item.dataset.hubExploration === explorationId,
			) ?? null;
	} else if (memberElement?.dataset.memberId) {
		const userId = memberElement.dataset.memberId;
		const inHidden = Boolean(memberElement.closest(".rail-hidden"));
		items = contactMenu(company, userId);
		label = t("{name} actions", { name: memberElement.querySelector("strong")?.textContent ?? t("People") });
		opener = memberElement;
		findOpener = () =>
			findByDataset(
				inHidden ? parts.hiddenGroup.el : parts.list,
				"[data-member-id]",
				(el) => el.dataset.memberId === userId,
			);
	} else if (agentElement) {
		const agent = company.staffById(agentElement.dataset.agentId ?? agentElement.dataset.cofounderId);
		const open = parts.context?.openAgentCard;
		if (agent && open) {
			event.preventDefault();
			open(agent, agentElement, agentCard(company, parts, agent), () =>
				findByDataset(
					parts.list,
					"[data-agent-id], [data-cofounder-id]",
					(el) => el.dataset.agentId === agent.id || el.dataset.cofounderId === agent.id,
				),
			);
		}
		return;
	} else if (roomElement?.dataset.roomId) {
		const roomId = roomElement.dataset.roomId;
		const session = company.store
			.get()
			.sessions.find((item) => isGroupChat(item) && String(item.executionScope?.roomId).toLowerCase() === roomId);
		const open = parts.context?.openGroupCard;
		if (session && open) {
			event.preventDefault();
			open(session, roomElement, groupCard(company, parts, session, roomId), () =>
				findByDataset(parts.list, "[data-room-id]", (el) => el.dataset.roomId === roomId),
			);
		}
		return;
	} else if (pageElement?.dataset.interfacePage) {
		openPageMenu(company, parts, pageElement, event);
		return;
	} else if (titleElement?.dataset.sectionId) {
		const sectionId = titleElement.dataset.sectionId;
		items = sectionMenu(company, parts, sectionId);
		label = t("{name} actions", { name: titleElement.textContent ?? t("Section") });
		opener = titleElement;
		findOpener = () =>
			findByDataset(parts.list, ".rail-section-title[data-section-id]", (el) => el.dataset.sectionId === sectionId);
	} else if (!target.closest("a[href], a[data-href], button, input") && surfacesOf(company)) {
		const surfaces = surfaceRailFor(company);
		items = [
			...(surfaces?.canArrange() && (target.closest(".rail-surfaces") || !target.closest(".rail-dock"))
				? [{ label: t("New section"), icon: "section_plus", select: () => void surfaces.askNewSection() }]
				: []),
			...resetEntries(company, parts),
		];
		if (items[0]?.kind === "separator") items.shift();
	} else if (!target.closest("a[href], a[data-href], button, input") && canOrganize(company)) {
		items = [
			{ label: t("New section"), icon: "section_plus", select: () => void askSectionName(company) },
			...resetEntries(company, parts),
		];
	}
	// Nothing to offer: the browser's own menu stays.
	if (!items.length) return;
	event.preventDefault();
	const point = menuPoint(event, opener);
	openContextMenu({ label, x: point.x, y: point.y, items, opener, ...(findOpener ? { findOpener } : {}) });
}

/** Right-click in the apps drawer. Where the member arranges their own drawer (20260930728000): an app offers Move to
 * (each group, or loose) and a page also Hide; a group offers Rename and Ungroup; both end with Reset sidebar. Before
 * that, a page offers to hide it, and the agents' apps and Concepts offer nothing. */
function openDrawerMenu(company: CompanyController, parts: RailParts, event: MouseEvent): void {
	if (event.shiftKey && (event.clientX || event.clientY)) return;
	const tile = (event.target as Element).closest<HTMLElement>("[data-app-key]");
	if (!appsArrangeable(company) || !tile) {
		const element = (event.target as Element).closest<HTMLElement>("[data-interface-page]");
		if (element) openPageMenu(company, parts, element, event);
		return;
	}
	const key = fileKey(tile.dataset.appKey!);
	const name = tile.querySelector(".rail-app-name")?.textContent ?? key;
	// A group takes a colour of the member's own; an app its icon and colour in one panel (12 Nov 2026), where an app in a
	// group sets the group's colour.
	const items: MenuEntry[] = isGroupKey(key)
		? groupMenu(company, parts, groupIdOf(key))
		: [moveToMenu(company, parts, key), lookMenu(company, parts, key), ...pageMenuItems(company, parts, tile)];
	if (!items.length) return;
	event.preventDefault();
	const point = menuPoint(event, tile);
	const drawer = tile.dataset.appKey!;
	openContextMenu({
		label: t("{name} actions", { name }),
		x: point.x,
		y: point.y,
		opener: tile,
		findOpener: () => findByDataset(parts.appsGrid, "[data-app-key]", (el) => el.dataset.appKey === drawer),
		items: [...items, ...resetEntries(company, parts)],
	});
}

/** Move to: loose in the drawer, or any group, the one it is in checked. */
function moveToMenu(company: CompanyController, parts: RailParts, key: string): MenuEntry {
	const here = parts.appTiles.find((tile) => tile.key === key)?.chain.at(-1) ?? null;
	const move = (group: string | null) => () => {
		const layout = ownAppLayout(company, parts);
		if (!layout || group === here) return;
		const target = group ? groupsOf(parts.appTree).find((entry) => entry.group.id === group)?.group : undefined;
		const last = target ? target.items.at(-1) : parts.appTree.at(-1);
		void company.changeAppLayout(placeApp(layout, parts.appTree, key, group, last ? nodeKey(last) : null));
	};
	return {
		kind: "submenu",
		label: t("Move to"),
		icon: "section_plus",
		items: [
			{ label: t("No group"), checked: here === null, select: move(null) },
			...groupsOf(parts.appTree).map(({ group, depth }) => ({
				label: depth ? `${"\u2002".repeat(depth * 2)}${group.name}` : group.name,
				checked: here === group.id,
				select: move(group.id),
			})),
		],
	};
}

/** Colour for a group: the member's own colour for it and so for everything in it (Jonas, 12 Nov 2026), from the
 * palette row the apps' Icon and colour panel has; Default takes the member's choice away. */
function groupColourMenu(company: CompanyController, parts: RailParts, id: string): MenuEntry {
	const key = groupKey(id);
	return {
		kind: "panel",
		label: t("Colour"),
		icon: "palette",
		panel: () =>
			appLookPanel(
				() => ({
					ink:
						findByDataset(
							parts.appsGrid,
							"[data-app-key]",
							(el) => el.dataset.appKey === key,
						)?.style.getPropertyValue("--app-colour") || undefined,
					colour: {
						chosen: company.store.get().appLayout?.layout.colours?.[key] ?? null,
						choose: (colour) => {
							const mine = ownAppLayout(company, parts);
							if (mine && (mine.colours?.[key] ?? null) !== colour)
								void company.changeAppLayout(colourApp(mine, key, colour));
						},
					},
				}),
				(redraw) => company.store.subscribe(redraw),
			),
	};
}

/** Icon and colour (12 Nov 2026; ui/app-look-picker.ts): the member's own colour (an app in a group: the group's) and
 * icon for an entry of the drawer, and for an agent's app its own icons and Generate icon. Each choice is written to
 * the member's own layout at once; the panel follows the store while it is open. */
function lookMenu(company: CompanyController, parts: RailParts, key: string): MenuEntry {
	const appName = key.startsWith("app:") ? key.slice("app:".length) : undefined;
	const tileOf = () => {
		const target = drawerKey(key);
		return findByDataset(parts.appsGrid, "[data-app-key]", (el) => el.dataset.appKey === target);
	};
	return {
		kind: "panel",
		label: t("Icon and colour"),
		icon: "palette",
		panel: () => {
			if (appName) void company.loadAppIcons(appName);
			return appLookPanel(
				() => {
					const state = company.store.get();
					const layout = state.appLayout?.layout;
					const groupId = parts.appTiles.find((entry) => entry.key === key)?.chain.at(-1);
					const group = groupId
						? groupsOf(parts.appTree).find((entry) => entry.group.id === groupId)?.group
						: undefined;
					const colourKey = group ? groupKey(group.id) : key;
					const app = appName ? state.apps?.find((entry) => entry.name === appName) : undefined;
					const owner = app?.manifest?.owner
						? state.staff.find((agent) => agent.id === app.manifest?.owner && agent.employmentStatus === "active")
						: undefined;
					return {
						ink: tileOf()?.style.getPropertyValue("--app-colour") || undefined,
						colour: {
							chosen: layout?.colours?.[colourKey] ?? null,
							...(group ? { group: group.name } : {}),
							choose: (colour) => {
								const mine = ownAppLayout(company, parts);
								if (mine && (mine.colours?.[colourKey] ?? null) !== colour)
									void company.changeAppLayout(colourApp(mine, colourKey, colour));
							},
						},
						emblem: {
							own: (tileOf()?.dataset.ownEmblem ?? "page") as Emblem,
							chosen: layout?.emblems?.[key] ?? null,
							choose: (choice) => {
								const mine = ownAppLayout(company, parts);
								if (mine && (mine.emblems?.[key] ?? null) !== choice)
									void company.changeAppLayout(emblemApp(mine, key, choice));
							},
						},
						...(app?.manifest
							? {
									made: {
										icons: state.appIcons?.[app.name] ?? [],
										drawing: Boolean(state.appIconsDrawing?.[app.name]),
										agent: owner?.displayName ?? t("The Co-Founder"),
										generate: async () => {
											const asked = await company.requestAppIcons(app);
											return asked.ok ? null : asked.reason;
										},
									},
								}
							: {}),
					};
				},
				(redraw) => company.store.subscribe(redraw),
			);
		},
	};
}

/** A group's menu: Rename group, Colour and Ungroup, in the member's own drawer. */
function groupMenu(company: CompanyController, parts: RailParts, id: string): MenuEntry[] {
	const group = groupsOf(parts.appTree).find((entry) => entry.group.id === id)?.group;
	if (!group) return [];
	const companyTree = (company.store.get().appGroups ?? []) as AppTreeNode[];
	const companyName = groupsOf(companyTree).find((entry) => entry.group.id === id)?.group.name;
	return [
		{
			label: t("Rename group"),
			icon: "edit",
			select: async () => {
				const name = await nameDialog({
					title: t("Rename group"),
					label: t("Group name"),
					value: group.name,
					confirm: t("Rename"),
					maxLength: APP_GROUP_NAME_LIMIT,
					signal: company.signal,
				});
				const layout = ownAppLayout(company, parts);
				if (name && layout) void company.changeAppLayout(renameAppGroup(layout, id, name, companyName));
			},
		},
		groupColourMenu(company, parts, id),
		{
			label: t("Ungroup"),
			icon: "grid",
			select: () => {
				const layout = ownAppLayout(company, parts);
				if (!layout) return;
				parts.appGroupsOpen.delete(id);
				storeGroupsOpen(company.profile.profileId, parts.appGroupsOpen);
				void company.changeAppLayout(ungroupApps(layout, parts.appTree, id));
			},
		},
	];
}

/** A page's menu: Hide from sidebar in the drawer, Show in sidebar in Hidden. It changes the member's own rail only;
 * nothing the page showed is removed. On a cloud from before each member's own choice, the browser's own menu. */
function openPageMenu(company: CompanyController, parts: RailParts, element: HTMLElement, event: MouseEvent): void {
	const items = pageMenuItems(company, parts, element);
	if (!items.length) return;
	event.preventDefault();
	const page = element.dataset.interfacePage as InterfacePageName;
	const shown = parts.appsDrawer.contains(element);
	const name = element.dataset.pageName ?? element.querySelector(".rail-app-name")?.textContent ?? page;
	const point = menuPoint(event, element);
	openContextMenu({
		label: t("{name} actions", { name }),
		x: point.x,
		y: point.y,
		opener: element,
		findOpener: () =>
			findByDataset(
				shown ? parts.appsDrawer : parts.list,
				"[data-interface-page]",
				(el) => el.dataset.interfacePage === page,
			),
		items,
	});
}

/** Hide from sidebar (or Show in sidebar, in Hidden) for a page; nothing for anything else. */
function pageMenuItems(company: CompanyController, parts: RailParts, element: HTMLElement): MenuEntry[] {
	const page = element.dataset.interfacePage as InterfacePageName | undefined;
	const hide = parts.context?.hideInterfacePage;
	const pages = company.store.get().interfacePages;
	if (!page || !hide || !pages?.personal || !pages.pages.some((entry) => entry.page === page)) return [];
	const shown = parts.appsDrawer.contains(element);
	const name = element.dataset.pageName ?? element.querySelector(".rail-app-name")?.textContent ?? page;
	return [
		{
			label: shown ? t("Hide from sidebar") : t("Show in sidebar"),
			icon: shown ? "hide" : "show",
			select: () => {
				company.reportRailError(undefined);
				hide(page, shown).catch(() =>
					company.reportRailError(t("{page} could not be changed. Try again.", { page: name })),
				);
			},
		},
	];
}

/** A page hidden from the rail, in Hidden: its emblem and name. A press, like a right-click, offers to show it. */
function hiddenPageRow(model: {
	name: string;
	title: string;
	emblem: CompanyInterface["file"]["emblem"];
}): HTMLElement {
	const row = h(
		"button",
		{
			type: "button",
			class: "rail-row rail-row-page",
			"data-interface-page": model.name,
			"data-page-name": model.title,
			"aria-haspopup": "menu",
		},
		h("span", { class: "rail-row-stand" }, interfaceEmblem(pageEmblem(model.name, model.emblem), 34)),
		h("span", { class: "rail-row-copy" }, h("strong", null, model.title), h("small", null, t("Hidden for you"))),
	);
	row.addEventListener("click", (event) => {
		row.dispatchEvent(
			new MouseEvent("contextmenu", {
				bubbles: true,
				cancelable: true,
				clientX: event.clientX,
				clientY: event.clientY,
			}),
		);
	});
	return row;
}

/** The section an item stands in, or undefined for Unassigned (a placement in a section that is gone included). */
function homeSection(sidebar: CompanySidebar, itemId: string): string | undefined {
	const placed = sidebar.placements[itemId]?.sectionId;
	return placed && sidebar.sections.some((section) => section.sectionId === placed) ? placed : undefined;
}

/** A cloud before 20260930519000 keeps no order for what is in no section: it stands in the order it joined. */
const unassignedOrder = () =>
	t("Agents outside a section stay in the order they joined. Put them in a section to order them.");

function dragHooks(company: CompanyController, parts: RailParts) {
	const sidebarOf = () => {
		const state = company.store.get();
		return state.sidebarUnavailable ? undefined : state.sidebar;
	};
	const surfaces = surfaceRailFor(company);
	return {
		canDrag: (itemId: string) =>
			surfaces?.canDrag(itemId) ||
			(placedChats(company)?.[itemId] ? true : Boolean(sidebarOf()) && company.sidebarRoster().includes(itemId)),
		accepts: (zone: string, itemId: string) => {
			if (surfaces?.isOwnZone(zone) || surfaces?.canDrag(itemId)) return Boolean(surfaces?.accepts(zone, itemId));
			// The pinned row holds so many cards, whatever is dragged: one that is in it already moves within it.
			const pinnable = () => keptOrder(company, "pinned").includes(itemId) || !pinnedRowFull(company);
			// A contact lands in any zone: where it stands is its member's own.
			if (placedChats(company)?.[itemId]) return zone !== "pinned" || pinnable();
			const sidebar = sidebarOf();
			// The Members group takes contacts only.
			if (!sidebar || zone === MEMBERS_ZONE) return false;
			if (zone === "pinned") return pinnable();
			return canOrganize(company);
		},
		drop: ({ itemId, kind, zone, order }: RailDrop) => {
			if (kind === "surface") {
				surfaces?.drop(itemId, zone, order);
				return;
			}
			// A contact: only where it stands changes. Dragged out of Hidden, it shows again where it lands.
			if (kind === "member") {
				settleContacts(company, zone, dropInto(heldOrder(company, zone), itemId, order), itemId);
				return;
			}
			const item: SidebarItem = { id: itemId, kind };
			const sidebar = sidebarOf();
			if (!sidebar) return;
			// The member's contacts stand among a zone's rows, and the sidebar orders agents and group chats only: its
			// requests name those, and the contacts are then kept where the rows stand, here and in the zone the item
			// left (as the member saw it, before anything is drawn anew).
			const chats = placedChats(company);
			const placed = chats ? order.filter((member) => !chats[member]) : order;
			const from = findByDataset(
				parts.list,
				"[data-drop-zone] [data-agent-id], [data-drop-zone] [data-room-id]",
				(el) => el.dataset.agentId === itemId || el.dataset.roomId === itemId,
			)?.closest<HTMLElement>("[data-drop-zone]")?.dataset.dropZone;
			// Both zones' rows as the company holds them now, read before the sidebar change below moves the item (a
			// contact placed after it would move with it): only the item goes in or out, and contacts moved meanwhile
			// stay moved.
			const landed = dropInto(heldOrder(company, zone), itemId, order);
			const left =
				from && from !== zone ? heldOrder(company, from).filter((member) => member !== itemId) : undefined;
			const settle = () => {
				settleContacts(company, zone, landed);
				if (from && left) settleContacts(company, from, left);
			};
			const pinned = sidebar.pinned.includes(itemId);
			const into = (now: readonly string[]) => dropInto(now, itemId, placed);
			if (zone === "pinned") {
				// A pin list can still name an item deleted since it was read; the cloud refuses those.
				const roster = company.sidebarRoster();
				const pins = into(sidebar.pinned.filter((pin) => roster.includes(pin)));
				if (pins.join() !== sidebar.pinned.join()) void company.changeSidebar({ action: "set_pins", order: pins });
				settle();
				return;
			}
			const sectionId = zone === "unassigned" ? undefined : zone.slice("section:".length);
			// Dragged out of Hidden, the item is shown again where it lands.
			const wasHidden = sidebar.hidden.includes(itemId);
			// The rail shows no hidden or pinned items; the new order keeps them where they stood.
			const roster = company.sidebarRoster();
			const before = containerOrder(sidebar, sectionId, roster);
			const next = into(before);
			// Dropped where it stood among the agents, it may still have stepped over a contact: then only that moves.
			if (pinned || wasHidden || next.join() !== before.join()) {
				if (!sectionId && !pinned && !wasHidden && !homeSection(sidebar, itemId) && company.unassignedOrderLost()) {
					company.reportRailError(unassignedOrder());
					return;
				}
				if (wasHidden) void company.changeSidebar(hideRequest(item, false));
				void company.changeSidebar(
					moveRequest(item, sectionId ?? null, { order: next, ...(pinned ? { unpin: true } : {}) }),
				);
			}
			settle();
		},
		end: () => parts.redraw(),
	};
}

/** `itemId` put into `now` (a zone's rows as the company holds them now) where it was dropped among `dropped` (the
 * rows a lifted rail showed): before the first row that followed it there and is still in `now`, else last. The rail
 * is not drawn afresh while a row is lifted, so the rows it showed may be older than the company's: a pin made or a
 * contact moved meanwhile (on another device) stays so. */
function dropInto(now: readonly string[], itemId: string, dropped: readonly string[]): string[] {
	const next = now.filter((member) => member !== itemId);
	const following = dropped.slice(dropped.indexOf(itemId) + 1).find((member) => next.includes(member));
	next.splice(following ? next.indexOf(following) : next.length, 0, itemId);
	return next;
}

/** A zone's rows as the company holds them now, as the rail draws them with no search running: its agents and group
 * chats in their order with the member's contacts woven in, and nothing hidden, or pinned outside the pinned row. */
function heldOrder(company: CompanyController, zone: string): string[] {
	const state = company.store.get();
	const sidebar = state.sidebarUnavailable ? undefined : state.sidebar;
	const roster = company.sidebarRoster();
	const pinned = (sidebar?.pinned ?? []).filter((itemId) => roster.includes(itemId));
	const hidden = new Set(sidebar?.hidden ?? []);
	const contacts = companyContacts(company).contacts.filter((contact) => contact.zone === zone);
	for (const contact of contacts) if (contact.hidden) hidden.add(contact.userId);
	const sectionId = zone.startsWith("section:") ? zone.slice("section:".length) : undefined;
	const items =
		zone === "pinned"
			? pinned
			: zone === MEMBERS_ZONE
				? []
				: sidebar
					? containerOrder(sidebar, sectionId, roster)
					: sectionId
						? []
						: roster;
	return weave(items, contacts).filter(
		(itemId) => !hidden.has(itemId) && (zone === "pinned" || !pinned.includes(itemId)),
	);
}

/** Moves an agent, a group chat or a contact one place up or down among what the member sees in its zone: the
 * pinned row (the member's own order) or a section (the company's order of agents and group chats; hidden and pinned
 * ones keep their places). A contact's step, and a step over a contact, change only where the contact stands, which
 * is its member's own. */
function nudgeItem(company: CompanyController, element: HTMLElement, item: RailItem, delta: number): void {
	const itemId = item.id;
	// What the member sees in the row's zone. A row in Hidden stands in no zone: it has no place to move from.
	const zoneElement = element.closest<HTMLElement>("[data-drop-zone]");
	const zone = zoneElement?.dataset.dropZone;
	if (!zoneElement || !zone) return;
	const seen = [...zoneElement.querySelectorAll<HTMLElement>(RAIL_ITEM)].map((row) => railItemId(row)!);
	const at = seen.indexOf(itemId);
	const beside = seen[at + delta];
	if (at < 0 || !beside) return;
	const stepped = [...seen];
	stepped.splice(at, 1);
	stepped.splice(at + delta, 0, itemId);
	const settle = () => settleContacts(company, zone, stepped);
	if (item.kind === "member" || placedChats(company)?.[beside]) {
		settle();
		return;
	}
	const moved: SidebarItem = { id: itemId, kind: item.kind };
	const state = company.store.get();
	const sidebar = state.sidebarUnavailable ? undefined : state.sidebar;
	if (!sidebar) return;
	const roster = company.sidebarRoster();
	// Hidden items keep no visible place to move from; the sidebar may not place this one.
	if (sidebar.hidden.includes(itemId) || !roster.includes(itemId)) return;
	if (sidebar.pinned.includes(itemId)) {
		const order = sidebar.pinned.filter((pinned) => roster.includes(pinned));
		const from = order.indexOf(itemId);
		const to = from + delta;
		if (from < 0 || to < 0 || to >= order.length) return;
		order.splice(from, 1);
		order.splice(to, 0, itemId);
		void company.changeSidebar({ action: "set_pins", order });
		settle();
		return;
	}
	if (!canOrganize(company)) return;
	const sectionId = homeSection(sidebar, itemId);
	const order = containerOrder(sidebar, sectionId, roster);
	const visible = order.filter((member) => !sidebar.pinned.includes(member) && !sidebar.hidden.includes(member));
	const neighbour = visible[visible.indexOf(itemId) + delta];
	if (!neighbour) return;
	if (!sectionId && company.unassignedOrderLost()) {
		company.reportRailError(unassignedOrder());
		return;
	}
	order.splice(order.indexOf(itemId), 1);
	order.splice(order.indexOf(neighbour) + (delta > 0 ? 1 : 0), 0, itemId);
	void company.changeSidebar(moveRequest(moved, sectionId ?? null, { order }));
	settle();
}

const SEARCH_SHORTCUT = "Meta+K Control+K";
const RECENT_FILES = 20;
const FILE_SEARCH_MOST = 50;

let searchWindow: SearchWindow | undefined;
let searchTarget: { company: CompanyController; parts: RailParts } | undefined;
let searchShortcut = false;

function shortcutLabel(): string {
	return /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl+K";
}

function searchSources(company: CompanyController, context: ShellContext): SearchSources {
	const profileId = company.profile.profileId;
	const go = (href: string) => () => {
		location.hash = href;
	};
	const surfaceTitle = (slug: string) =>
		surfacesOf(company)?.state.surfaces.find((surface) => surface.slug === slug)?.title;
	const openFile = (path: string) => context.openInFiles?.(path);
	const marks = (needsYou: boolean, working: boolean): { marks?: SearchMark[] } => {
		const held: SearchMark[] = [];
		if (needsYou) held.push("needs-you");
		if (working) held.push("working");
		return held.length ? { marks: held } : {};
	};
	const hits = (): SearchHit[] => {
		const state = company.store.get();
		const found: SearchHit[] = [];
		const cofounderId = company.cofounderId();
		const sidebar = state.sidebarUnavailable ? undefined : state.sidebar;
		const sectionName = new Map(sidebar?.sections.map((section) => [section.sectionId, section.name]));
		const placedIn = (itemId: string) => sectionName.get(sidebar?.placements[itemId]?.sectionId ?? "") ?? "";
		const lastTalk = new Map<string, string>();
		for (const session of state.sessions) {
			const staffId = session.staffAgentId;
			if (staffId && session.updatedAt > (lastTalk.get(staffId) ?? "")) lastTalk.set(staffId, session.updatedAt);
		}
		for (const agent of state.staff) {
			if (agent.employmentStatus !== "active") continue;
			const href = agent.id === cofounderId ? `#/c/${profileId}` : `#/c/${profileId}/staff/${agent.id}`;
			const activity = company.agentState(agent.id);
			const at = lastTalk.get(agent.id);
			found.push({
				key: `agent:${agent.id}`,
				kind: "people",
				title: agent.displayName,
				detail: agent.role || t("Agent"),
				words: `${t("Agent")} ${placedIn(agent.id)}`,
				...(at ? { at } : {}),
				...marks(
					activity === "decision",
					activity === "working" || activity === "writing" || activity === "computer",
				),
				lead: () => agentFigure(agent, agent.displayName, { size: 28 }),
				open: go(href),
			});
		}
		const { others } = companyContacts(company);
		const memberChats = state.memberChatsUnavailable ? undefined : state.memberChats;
		for (const [userId, member] of others) {
			const chat = memberChats?.[userId];
			found.push({
				key: `member:${userId}`,
				kind: "people",
				title: member.displayName,
				detail: t("Member"),
				...(chat?.last ? { at: chat.last.createdAt } : {}),
				...marks((chat?.unread ?? 0) > 0, false),
				lead: () => personAvatar(member.displayName, userId),
				open: go(`#/c/${profileId}/member/${userId}`),
			});
		}
		for (const session of company.groupChatRooms().values())
			found.push({
				key: `chat:${session.sessionId}`,
				kind: "people",
				title: session.title,
				detail: t("Group chat"),
				at: session.updatedAt,
				...marks(Boolean(state.mentions?.[session.sessionId]), false),
				lead: () => groupChatAvatar(company.groupAgents(session.sessionId), { width: 28, height: 26 }),
				open: go(`#/c/${profileId}/chat/${session.sessionId}`),
			});
		const store = surfacesOf(company);
		for (const surface of store?.state.surfaces ?? []) {
			if (surface.status !== "active") continue;
			const look = surfaceLookOf(surface, store?.state.surfaceLooks);
			found.push({
				key: `surface:${surface.id}`,
				kind: "apps",
				title: surface.title,
				detail: surfaceSubtitleOf(surface, look),
				lead: () => surfaceTile(surface, look, "is-small"),
				open: go(surfaceHash(profileId, surface.slug)),
			});
		}
		for (const page of companyInterfaces(company))
			found.push({
				key: `page:${page.name}`,
				kind: "apps",
				title: page.file.name,
				detail: page.file.about ?? t("Page"),
				lead: () => icon("interfaces"),
				open: go(`#/c/${profileId}/i/${page.name}`),
			});
		for (const app of state.apps ?? []) {
			if (app.manifest?.posted !== true || app.manifest.concept) continue;
			found.push({
				key: `app:${app.name}`,
				kind: "apps",
				title: app.manifest.name,
				detail: app.manifest.about ?? t("App"),
				lead: () => icon("interfaces"),
				open: go(appHash(profileId, app.name)),
			});
		}
		const team = state.team;
		const deletes = Boolean(team && (team.capabilities.deleteCompany ?? team.role === "owner"));
		for (const place of settingsPlaces(deletes))
			found.push({
				key: `setting:${place.tab}:${place.label}`,
				kind: "settings",
				title: place.label,
				detail: place.area,
				words: `${t("Settings")} ${place.words}`,
				lead: () => icon(place.icon),
				open: () => {
					context.openSettings(place.tab);
					if (place.mark) markSettingsPlace(place.mark);
				},
			});
		return found;
	};
	const folder = context.searchFolder;
	return {
		profileId,
		companyName: company.profile.profileName,
		hits,
		revive: (key) => {
			const [, kind, path] = /^file:(file|folder|symlink):(.+)$/.exec(key) ?? [];
			const readable = company.store.get().team?.capabilities.read === true;
			return kind && path && readable && context.openInFiles
				? fileHit({ path, kind }, openFile, surfaceTitle)
				: undefined;
		},
		...(folder && company.store.get().team?.capabilities.read
			? {
					files: {
						search: async (query, limit, signal) => {
							const answer = await folder().search(query, Math.min(FILE_SEARCH_MOST, limit * 3), signal);
							const files = oneCopyEach(
								answer.entries.map((entry) => ({ path: entry.path, kind: entry.kind, at: entry.updatedAt })),
							);
							return {
								hits: files.slice(0, limit).map((file) => fileHit(file, openFile, surfaceTitle)),
								more: answer.more || files.length > limit,
							};
						},
						recent: async (signal) => {
							const page = await folder().history(null, 20, signal);
							const decided = new Set<string>();
							const recent: FoundFile[] = [];
							for (const item of page.items)
								for (const change of item.paths) {
									const settled = settledPath(change.path);
									if (decided.has(settled)) continue;
									decided.add(settled);
									if (change.op === "delete" || change.op === "move_out" || change.kind !== "file") continue;
									if (change.path.split("/", 1)[0] === "QorperaOS" || isPlumbing(change.path)) continue;
									recent.push({ path: change.path, kind: change.kind, at: item.at });
								}
							return recent.slice(0, RECENT_FILES).map((file) => fileHit(file, openFile, surfaceTitle));
						},
					},
				}
			: {}),
	};
}

let preloadedSearchWindow: typeof SearchWindow | undefined;
let preloadedSurfaceMigrationSheet: typeof SurfaceMigrationSheetMod | undefined;

export function registerLazyShellModules(modules: {
	readonly SearchWindow?: typeof SearchWindow;
	readonly surfaceMigrationSheet?: typeof SurfaceMigrationSheetMod;
}): void {
	if (modules.SearchWindow) preloadedSearchWindow = modules.SearchWindow;
	if (modules.surfaceMigrationSheet) preloadedSurfaceMigrationSheet = modules.surfaceMigrationSheet;
}

function withSurfaceMigrationSheet(
	company: CompanyController,
	run: (mod: typeof SurfaceMigrationSheetMod) => void,
): void {
	if (company.signal.aborted) return;
	if (preloadedSurfaceMigrationSheet) {
		run(preloadedSurfaceMigrationSheet);
		return;
	}
	void Promise.all([import("./lazy-quick.ts"), waitForDeferredStyles()])
		.then(([{ surfaceMigrationSheet: mod }]) => {
			preloadedSurfaceMigrationSheet = mod;
			if (!company.signal.aborted) run(mod);
		})
		.catch(() => {
			if (!company.signal.aborted) company.reportRailError(t("This view could not be loaded. Try again."));
		});
}

export function openNewInterface(company: CompanyController): void {
	const store = surfacesOf(company);
	if (!store) return;
	const role = company.store.get().team?.role;
	const canBindRepo = role === undefined || role === "owner" || role === "admin";
	withSurfaceMigrationSheet(company, (mod) =>
		mod.openCreateSurfaceSheet(store, { canConnectExistingRepo: canBindRepo }),
	);
}

function openSearchWindow(company: CompanyController, context: ShellContext | undefined, opener: HTMLElement): void {
	if (!context || company.signal.aborted) return;
	const mount = (Loaded: typeof SearchWindow) => {
		if (company.signal.aborted) return;
		searchWindow ??= new Loaded();
		searchWindow.open(searchSources(company, context), opener);
	};
	if (preloadedSearchWindow) mount(preloadedSearchWindow);
	else
		void Promise.all([import("./lazy-quick.ts"), waitForDeferredStyles()])
			.then(
				([
					{
						searchWindow: { SearchWindow: Loaded },
					},
				]) => {
					preloadedSearchWindow = Loaded;
					mount(Loaded);
				},
			)
			.catch(() => {
				if (!company.signal.aborted) company.reportRailError(t("Search could not be opened. Try again."));
			});
}

function anotherModalOpen(): boolean {
	return [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')].some(
		(element) =>
			!element.classList.contains("search-window") &&
			!element.closest(".is-leaving") &&
			(!(element instanceof HTMLDialogElement) || element.open),
	);
}

export function invalidateShellSearchFiles(profileId: string): void {
	searchWindow?.invalidateFiles(profileId);
}

export function clearShellCompanyState(company?: CompanyController): void {
	if (company) {
		const parts = railParts.get(company);
		if (parts) {
			parts.redraw = () => {};
			parts.drag.cancel();
			parts.appsDrag.cancel();
		}
	}
	if (!company || searchTarget?.company === company) {
		searchTarget = undefined;
		searchWindow?.reset();
	}
	if (!company) {
		accountContext = undefined;
		setAccountMenuOpen(false);
	}
}

export function installSearchShortcut(): void {
	if (searchShortcut) return;
	searchShortcut = true;
	document.addEventListener("keydown", (event) => {
		if (event.isComposing || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k") return;
		if (!(event.metaKey || event.ctrlKey) || (event.metaKey && event.ctrlKey)) return;
		if (searchWindow?.isOpen) {
			event.preventDefault();
			searchWindow.close();
			return;
		}
		const target = searchTarget;
		if (!target?.parts.context || target.company.signal.aborted) return;
		if (target.parts.context.searchBlocked?.()) return;
		if (anotherModalOpen()) return;
		event.preventDefault();
		openSearchWindow(target.company, target.parts.context, target.parts.searchToggle);
	});
}
