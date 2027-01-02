import {
	readSurfaceFolderFiles,
	type SurfaceFolderContents,
	surfaceFolderRoots,
} from "@qorpera/cloud-client/surface-folder-files";
import { CloudSurfacesClient } from "@qorpera/cloud-client/surfaces";
import {
	inferSurfaceKind,
	isSurfaceLinkedDatabaseName,
	type StudioBinaryRef,
	type SurfaceSummary,
} from "@qorpera/contracts";
import type { User } from "@supabase/supabase-js";
import { withAbortScopes } from "../cloud/abort-scope.ts";
import { createWebAgreements } from "../cloud/agreements.ts";
import { CloudApi } from "../cloud/api.ts";
import { forgetChatGptPlanSignIn, takeChatGptPlanReturn } from "../cloud/chatgpt-plan-sign-in.ts";
import { type Cloud, CloudRpcError, describeError, translateCloudErrors } from "../cloud/client.ts";
import { createWebCodingEnvironment } from "../cloud/coding-environment.ts";
import { createWebCompanyAgents } from "../cloud/company-agents.ts";
import { WebCompanyFiles } from "../cloud/company-files.ts";
import { askCompanyNumbers } from "../cloud/company-numbers.ts";
import { type CompanyThing, readCompanySessions } from "../cloud/company-sessions.ts";
import { createWebConnectors, takeConnectorReturn } from "../cloud/connectors.ts";
import { createWebDefaultModels } from "../cloud/default-models.ts";
import { createDigitalPostKeys, readDigitalPost } from "../cloud/digital-post.ts";
import { createWebEventHooks } from "../cloud/event-hooks.ts";
import { interfacePageCalls } from "../cloud/interface-pages.ts";
import { askBeforeLetters, readLetters } from "../cloud/letters.ts";
import { createWebLoginTroubles } from "../cloud/login-troubles.ts";
import { connectExistingGoogleMailbox, pauseGoogleMailbox, reusableGoogleMailAccounts } from "../cloud/mail.ts";
import { createWebMemberNotifications } from "../cloud/member-notifications.ts";
import { createWebMissions } from "../cloud/missions.ts";
import { createWebNativeSubscription } from "../cloud/native-subscription.ts";
import { UUID_PATTERN } from "../cloud/parse.ts";
import { type CodeReleases, codeReleaseCalls } from "../cloud/releases.ts";
import { canPayForRoutine, createWebRoutines, latestVersions } from "../cloud/routines.ts";
import { createWebSessionAttachments } from "../cloud/session-attachments.ts";
import { createWebSessionInputWriter } from "../cloud/session-input.ts";
import { createWebSessionModel, modelProvider } from "../cloud/session-model.ts";
import { readSessionPage } from "../cloud/session-page.ts";
import { createWebSessionRunControl } from "../cloud/session-run-control.ts";
import { type CompanySiteHostingState, createWebSiteHosting } from "../cloud/site-hosting.ts";
import { type CompanySite, createWebSites } from "../cloud/sites.ts";
import { loadSkillSuggestions, SkillLists } from "../cloud/skills.ts";
import { createWebStandingWords } from "../cloud/standing-words.ts";
import { readThingHistory } from "../cloud/thing-history.ts";
import { createWebThreads } from "../cloud/threads.ts";
import type { HostedProfile } from "../cloud/types.ts";
import { agentFigure, nativeColorOf } from "../ui/avatar.ts";
import { watchBrowserBar } from "../ui/browser-bar.ts";
import { companyLogos, setCompanyLogos } from "../ui/company-logos.ts";
import { companyDisplayName, companyInSentence } from "../ui/company-name.ts";
import { waitForDeferredStyles } from "../ui/deferred-styles.ts";
import { button, h, icon, notice, replace } from "../ui/dom.ts";
import { installHoverGlides } from "../ui/hover-glide.ts";
import { disposeCardPictures, type InteractionCardApp, refreshAppPreviews } from "../ui/interaction-card.ts";
import { interfaceEmblem } from "../ui/interface-emblem.ts";
import { isPhoneLayout } from "../ui/layout.ts";
import { personPictures, setPersonPictures } from "../ui/person-pictures.ts";
import { applyLanguage, presentationLocale, t, watchTheme } from "../ui/preferences.ts";
import { RailLayout } from "../ui/rail-layout.ts";
import { blankSkeleton, pageSkeleton, railSkeleton, threadSkeleton } from "../ui/skeleton.ts";
import { deferOffFrame } from "../ui/time-slice.ts";
import { AgentNotes } from "./agent-notes.ts";
import { answerLetter, correctLetter, retryLetter } from "./answer-letter.ts";
import type { AppTellSource, HeldNote } from "./app-actions.ts";
import { AuthController, accountName, displayName, needsPassword } from "./auth.ts";
import { offersWaitingOn } from "./automation-owner.ts";
import {
	agentWorks,
	CompanyController,
	hostingNotingPublic,
	readSitesOncePublished,
	siteServed,
	startPublicRead,
} from "./company.ts";
import { agreementsOf, attachAgreements, CompanyAgreements } from "./company-agreements.ts";
import { CompanyDatabases } from "./company-data.ts";
import { CompanyLogos } from "./company-logos.ts";
import { CompanyMail } from "./company-mail.ts";
import { CompanyReading, readCompanyStanding } from "./company-reading.ts";
import { attachCompanySessions, CompanySessions, companySessionsOf } from "./company-sessions.ts";
import { CompanyWordmarkCache, companyWordmarks, setCompanyWordmarks } from "./company-wordmark.ts";
import { DATA_PAGE, wantDataList } from "./data-page.ts";
import { deepEqual } from "./deep-equal.ts";
import { attachEverybody, Everybody, everybodyOf } from "./everybody.ts";
import { folderImageReader } from "./folder-images.ts";
import type { FoundingController } from "./founding.ts";
import {
	type CompanyApp,
	CompanyApps,
	CompanyData,
	CompanyNumbers,
	companyConcepts,
	sharedFolderHints,
} from "./interface-apps.ts";
import { type InterfaceWrites, writesUnderSurfaceBar } from "./interface-claims.ts";
import { CompanyInterfaceFolder } from "./interface-folder.ts";
import { CompanyInterfacePages } from "./interface-pages.ts";
import { companyInterfaces, pagesOn } from "./interfaces.ts";
import { MemberPictures } from "./member-pictures.ts";
import { MissionsStore } from "./missions-store.ts";
import { newVersionNotice, runningBuildFiles, watchNewVersion } from "./new-version.ts";
import { watchOnline } from "./online-mark.ts";
import { OpenQuestions } from "./open-questions.ts";
import { isOwnName } from "./own-name.ts";
import { COMPANY_PRESENCE_PLACE } from "./presence-place.ts";
import { type CompanyReleaseReads, companyReleaseReads } from "./release-reads.ts";
import { currentRoute, navigate, type Route, routeHash, sessionHash } from "./router.ts";
import { createConversationStarter } from "./start-conversation.ts";
import { debounce } from "./state.ts";
import { isLayeredWebsite } from "./surface-kinds.ts";
import {
	attachSurfaces,
	isLocalSurfaceId,
	SurfacesStore,
	surfaceBySlug,
	surfacesDisabledOf,
	surfacesOf,
	surfacesStoreOf,
} from "./surfaces-store.ts";
import { showWaitingInTitle } from "./tab-title.ts";
import { noteReceiver, type TellAccounts, tellAgent } from "./tell-agent.ts";
import { attachThreads, Threads, threadsOf, threadsOn } from "./threads.ts";
import { createGroupDeleter, createGroupUpdater } from "./update-group.ts";
import type { AccountViewState } from "./views/account.ts";
import type { AgentDetails } from "./views/agent-details.ts";
import { savedAgentDraft } from "./views/agent-edits.ts";
import { AppPanel, type AppPanelHost, type SidePanelTarget, sameTarget } from "./views/app-panel.ts";
import type { CachedFolderListing, CompanyFolderBrowser } from "./views/company-folder.ts";
import { CompanyHome } from "./views/company-home.ts";
import { type ComputerPanelsLike, LazyComputerPanels } from "./views/computer-lazy.ts";
import type { ConceptsView } from "./views/concepts.ts";
import { type AgentPage, ConversationView } from "./views/conversation.ts";
import { ExecutionNotices } from "./views/execution-notices.ts";
import type { FeedbackView } from "./views/feedback.ts";
import type { FoundingView } from "./views/founding.ts";
import type { FriendsWindow } from "./views/friends-window.ts";
import { takeGoodWillReturn } from "./views/good-will-format.ts";
import type { GroupDetails } from "./views/group-details.ts";
import { HubController, renderHub } from "./views/hub.ts";
import { _bootHub } from "./views/lazy-boot-hub.ts";
import { LettersPage } from "./views/letters-page.ts";
import { LoginLine } from "./views/login-line.ts";
import type { MemberChatView } from "./views/member-chat.ts";
import {
	hasWebsiteIdea,
	keepWebsiteIdea,
	relabelNewCompany,
	renderNewCompany,
	type Viewer,
} from "./views/new-company.ts";
import type { NewConversationView } from "./views/new-conversation.ts";
import type { NewThread } from "./views/new-thread.ts";
import type { OwnInstructionsHost } from "./views/own-instructions.ts";
import { PlansDialog } from "./views/plans-dialog.ts";
import type { NewProgramPage, ProgramAddHost } from "./views/program-add.ts";
import type { QuestionDockHost } from "./views/question-dock.ts";
import { whatsNewEntry } from "./views/release-desk.ts";
import { mailboxHref } from "./views/session-list.ts";
import { threadsFailed, threadsUnread } from "./views/session-rail.ts";
import type { SettingsView } from "./views/settings.ts";
import type { MyGoodWillView } from "./views/settings-good-will.ts";
import type { SettingsTab } from "./views/settings-places.ts";
import {
	appLook,
	clearShellCompanyState,
	installSearchShortcut,
	invalidateShellSearchFiles,
	openNewInterface,
	renderRail,
	renderTopbar,
	type ShellContext,
	toggleAutomation,
} from "./views/shell.ts";
import { renderNameAsk, renderPasswordAsk, renderSignIn } from "./views/signin.ts";
import { sitePicture } from "./views/site-picture.ts";
import type { SiteView } from "./views/site-view.ts";
import { landStartCrown, settleStartCrown } from "./views/start-crown.ts";
import { decorateSurfaceFigure, surfacesBySlug } from "./views/surface-figure-row.ts";
import type { SurfaceMount, SurfaceView } from "./views/surface-view.ts";
import type { TeamFeedback } from "./views/team.ts";
import type { ThingPage } from "./views/thing-page.ts";
import type { ThreadPage } from "./views/thread-page.ts";
import type { WhatsNewView } from "./views/whats-new.ts";
import type { WorkspaceActions } from "./workspace-actions.ts";

interface LazyModule<T> {
	value: T | undefined;
	promise: Promise<T> | undefined;
}

function lazyModule<T>(load: () => Promise<T>): {
	get: () => T | undefined;
	set: (mod: T) => void;
	load: () => Promise<T>;
} {
	const state: LazyModule<T> = { value: undefined, promise: undefined };
	return {
		get: () => state.value,
		set: (mod: T) => {
			state.value = mod;
		},
		load: () => {
			if (state.value) return Promise.resolve(state.value);
			state.promise ??= load().then(
				(mod) => {
					state.value = mod;
					return mod;
				},
				(error: unknown) => {
					state.promise = undefined;
					throw error;
				},
			);
			return state.promise;
		},
	};
}

// WHY: Keep lazy-boot-hub anchored in main's static graph so lazy barrels never emit a separate hub chunk.
void _bootHub;

// WHY: Wait for deferred view stylesheets alongside lazy bundles so Surface and secondary views paint without FOUC.
const LETTERS_HOURS = 720;
const surfaceViewModule = lazyModule(() =>
	Promise.all([import("./views/surface-view.ts"), waitForDeferredStyles()]).then(([mod]) => mod),
);
const threadPageModule = lazyModule(() =>
	Promise.all([import("./views/lazy-thread.ts"), waitForDeferredStyles()]).then(([mod]) => mod),
);
// WHY: Splitting secondary views into four domain barrels keeps Cmd+K small without exploding boot preload chunks.
const lazyQuickModule = lazyModule(() =>
	Promise.all([import("./views/lazy-quick.ts"), waitForDeferredStyles()]).then(([mod]) => mod),
);
const lazyOpsModule = lazyModule(() =>
	Promise.all([import("./views/lazy-ops.ts"), waitForDeferredStyles()]).then(([mod]) => mod),
);
const lazySettingsModule = lazyModule(() =>
	Promise.all([import("./views/lazy-settings.ts"), waitForDeferredStyles()]).then(([mod]) => mod),
);
const lazyFoundingModule = lazyModule(() =>
	Promise.all([import("./views/lazy-founding.ts"), waitForDeferredStyles()]).then(([mod]) => mod),
);
const interfaceViewModule = lazyModule(() => lazyOpsModule.load().then((mod) => mod.interfaceView));
const companyFolderModule = lazyModule(() => lazyOpsModule.load().then((mod) => mod.companyFolder));
const foundingModule = lazyModule(() =>
	lazyFoundingModule.load().then((mod) => ({
		FoundingController: mod.foundingController.FoundingController,
		FoundingView: mod.foundingView.FoundingView,
	})),
);
const conceptsModule = lazyModule(() => lazyOpsModule.load().then((mod) => mod.concepts));
const newProgramModule = lazyModule(() => lazyOpsModule.load().then((mod) => mod.newProgram));
const siteViewModule = lazyModule(() => lazyOpsModule.load().then((mod) => mod.siteView));
const settingsViewModule = lazyModule(() => lazySettingsModule.load().then((mod) => mod.settingsView));
const friendsWindowModule = lazyModule(() => lazySettingsModule.load().then((mod) => mod.friendsWindow));
const feedbackViewModule = lazyModule(() => lazySettingsModule.load().then((mod) => mod.feedbackView));
const accountViewModule = lazyModule(() =>
	lazySettingsModule.load().then((mod) => ({
		renderAccount: mod.account.renderAccount,
		MyGoodWillView: mod.goodWill.MyGoodWillView,
	})),
);
const teamViewModule = lazyModule(() => lazySettingsModule.load().then((mod) => mod.teamView));
const memberChatModule = lazyModule(() => lazyQuickModule.load().then((mod) => mod.memberChat));
const newConversationModule = lazyModule(() => lazyQuickModule.load().then((mod) => mod.newConversation));
const whatsNewModule = lazyModule(() => lazyOpsModule.load().then((mod) => mod.whatsNew));
const agentDetailsModule = lazyModule(() => lazyOpsModule.load().then((mod) => mod.agentDetails));
const groupDetailsModule = lazyModule(() => lazyQuickModule.load().then((mod) => mod.groupDetails));

export function registerLazyApplicationModules(modules: {
	readonly lazyQuick?: typeof import("./views/lazy-quick.ts");
	readonly lazyOps?: typeof import("./views/lazy-ops.ts");
	readonly lazySettings?: typeof import("./views/lazy-settings.ts");
	readonly lazyFounding?: typeof import("./views/lazy-founding.ts");
	readonly interfaceView?: typeof import("./views/interface.ts");
	readonly surfaceView?: typeof import("./views/surface-view.ts");
	readonly threadPage?: typeof import("./views/lazy-thread.ts");
	readonly companyFolder?: typeof import("./views/company-folder.ts");
	readonly founding?: {
		readonly FoundingController: typeof FoundingController;
		readonly FoundingView: typeof FoundingView;
	};
	readonly concepts?: typeof import("./views/concepts.ts");
	readonly newProgram?: typeof import("./views/program-add.ts");
	readonly siteView?: typeof import("./views/site-view.ts");
	readonly settingsView?: typeof import("./views/settings.ts");
	readonly friendsWindow?: typeof import("./views/friends-window.ts");
	readonly feedbackView?: typeof import("./views/feedback.ts");
	readonly accountView?: {
		readonly renderAccount: typeof import("./views/account.ts").renderAccount;
		readonly MyGoodWillView: typeof MyGoodWillView;
	};
	readonly teamView?: typeof import("./views/team.ts");
	readonly memberChat?: typeof import("./views/member-chat.ts");
	readonly newConversation?: typeof import("./views/new-conversation.ts");
	readonly whatsNew?: typeof import("./views/whats-new.ts");
	readonly agentDetails?: typeof import("./views/agent-details.ts");
	readonly groupDetails?: typeof import("./views/group-details.ts");
}): void {
	if (modules.lazyQuick) {
		const mod = modules.lazyQuick;
		lazyQuickModule.set(mod);
		memberChatModule.set(mod.memberChat);
		newConversationModule.set(mod.newConversation);
		groupDetailsModule.set(mod.groupDetails);
	}
	if (modules.lazyOps) {
		const mod = modules.lazyOps;
		lazyOpsModule.set(mod);
		interfaceViewModule.set(mod.interfaceView);
		companyFolderModule.set(mod.companyFolder);
		conceptsModule.set(mod.concepts);
		newProgramModule.set(mod.newProgram);
		siteViewModule.set(mod.siteView);
		whatsNewModule.set(mod.whatsNew);
		agentDetailsModule.set(mod.agentDetails);
	}
	if (modules.lazySettings) {
		const mod = modules.lazySettings;
		lazySettingsModule.set(mod);
		settingsViewModule.set(mod.settingsView);
		friendsWindowModule.set(mod.friendsWindow);
		feedbackViewModule.set(mod.feedbackView);
		accountViewModule.set({
			renderAccount: mod.account.renderAccount,
			MyGoodWillView: mod.goodWill.MyGoodWillView,
		});
		teamViewModule.set(mod.teamView);
	}
	if (modules.lazyFounding) {
		const mod = modules.lazyFounding;
		lazyFoundingModule.set(mod);
		foundingModule.set({
			FoundingController: mod.foundingController.FoundingController,
			FoundingView: mod.foundingView.FoundingView,
		});
	}
	if (modules.interfaceView) interfaceViewModule.set(modules.interfaceView);
	if (modules.surfaceView) surfaceViewModule.set(modules.surfaceView);
	if (modules.threadPage) threadPageModule.set(modules.threadPage);
	if (modules.companyFolder) companyFolderModule.set(modules.companyFolder);
	if (modules.founding) foundingModule.set(modules.founding);
	if (modules.concepts) conceptsModule.set(modules.concepts);
	if (modules.newProgram) newProgramModule.set(modules.newProgram);
	if (modules.siteView) siteViewModule.set(modules.siteView);
	if (modules.settingsView) settingsViewModule.set(modules.settingsView);
	if (modules.friendsWindow) friendsWindowModule.set(modules.friendsWindow);
	if (modules.feedbackView) feedbackViewModule.set(modules.feedbackView);
	if (modules.accountView) accountViewModule.set(modules.accountView);
	if (modules.teamView) teamViewModule.set(modules.teamView);
	if (modules.memberChat) memberChatModule.set(modules.memberChat);
	if (modules.newConversation) newConversationModule.set(modules.newConversation);
	if (modules.whatsNew) whatsNewModule.set(modules.whatsNew);
	if (modules.agentDetails) agentDetailsModule.set(modules.agentDetails);
	if (modules.groupDetails) groupDetailsModule.set(modules.groupDetails);
}

const skillLists = new WeakMap<CompanyController, SkillLists>();

function sitesListed(list: readonly CompanySite[]): { siteCount: number; siteList: readonly CompanySite[] } {
	return { siteCount: list.length, siteList: list };
}

const appsByNameCache = new WeakMap<readonly CompanyApp[], Map<string, CompanyApp>>();
function appsByName(apps: readonly CompanyApp[]): Map<string, CompanyApp> {
	let index = appsByNameCache.get(apps);
	if (!index) {
		index = new Map(apps.map((app) => [app.name, app]));
		appsByNameCache.set(apps, index);
	}
	return index;
}

function cardAppOf(apps: readonly CompanyApp[] | undefined, name: string): InteractionCardApp | undefined {
	const found = apps ? appsByName(apps).get(name) : undefined;
	const manifest = found?.manifest;
	return manifest
		? {
				title: manifest.name,
				emblem: manifest.emblem,
				cover: manifest.cover ? `${found.path}/${manifest.cover}` : null,
			}
		: undefined;
}

export function linkedCompanyDatabaseNames(
	data: { readonly databases: readonly { readonly database: string }[] } | null | undefined,
): readonly string[] | undefined {
	if (!data) return undefined;
	return data.databases.map((db) => db.database).filter((name) => isSurfaceLinkedDatabaseName(name));
}

export function mountApplication(
	root: HTMLElement,
	cloud: Cloud,
	api = new CloudApi(cloud),
	workspaceActions: WorkspaceActions = {},
	options?: { readonly localeReady?: Promise<void> },
): () => void {
	translateCloudErrors(t);
	const auth = new AuthController(cloud);
	let hub = new HubController(api);
	let founding: { controller: FoundingController; view: FoundingView } | undefined;
	function teardownFounding(): void {
		if (!founding) return;
		founding.controller.dispose();
		founding = undefined;
		void hub.refresh();
	}
	const pictures = new MemberPictures(api);
	setPersonPictures(pictures);
	const logos = new CompanyLogos(api, { scope: cloud.config.projectUrl });
	setCompanyLogos(logos);
	const wordmarks = new CompanyWordmarkCache(cloud.config.projectUrl);
	setCompanyWordmarks(wordmarks);

	const topbar = h("header", { class: "topbar" });
	const rail = h("aside", { id: "company-navigation", class: "rail", "aria-label": t("Company navigation") });
	const main = h("main", { class: "main", tabindex: "-1" });
	const executionNotices = h("div", { class: "company-notices" });
	const loginLines = h("div", { class: "login-lines-slot" });
	let loginLine: LoginLine | undefined;
	const backdrop = h("button", {
		type: "button",
		class: "navigation-backdrop",
		"aria-label": t("Close company navigation"),
		onclick: () => setNavigationOpen(false),
	});
	const reopenRailBtn = h(
		"button",
		{
			type: "button",
			class: "icon-button rail-reopen-btn",
			"aria-label": t("Show sidebar"),
			title: t("Show sidebar"),
			"aria-controls": "company-navigation",
			"aria-expanded": "false",
			hidden: true,
			onclick: toggleSidebar,
		},
		icon("navigation"),
	);
	const versionLine = h("div", { class: "app-version-notice", hidden: true });
	const versionWatch = new AbortController();
	const frame = h(
		"div",
		{ class: "frame" },
		topbar,
		loginLines,
		h("div", { class: "body" }, backdrop, rail, reopenRailBtn, main),
		versionLine,
	);
	watchNewVersion(
		runningBuildFiles(),
		() => {
			versionLine.replaceChildren(
				newVersionNotice(root, () =>
					[...(company?.conversations.values() ?? [])].some((store) => (store.get().draft ?? "").trim() !== ""),
				),
			);
			versionLine.hidden = false;
		},
		versionWatch.signal,
	);
	const railLayout = new RailLayout(frame, rail);
	rail.after(railLayout.el);
	function toggleSidebar(): void {
		const toggle = rail.querySelector<HTMLButtonElement>(".rail-sidebar-toggle");
		const focused = document.activeElement === reopenRailBtn || document.activeElement === toggle;
		railLayout.toggleHidden();
		syncRailReopen();
		render();
		if (focused) (railLayout.hidden ? reopenRailBtn : toggle)?.focus({ preventScroll: true });
	}
	function syncRailReopen(): void {
		const show = !rail.hidden && railLayout.hidden && !isPhoneLayout();
		reopenRailBtn.hidden = !show;
		reopenRailBtn.setAttribute("aria-expanded", String(!railLayout.hidden));
	}
	window.addEventListener("qorpera-rail-resize", syncRailReopen, { signal: versionWatch.signal });
	installHoverGlides(versionWatch.signal);
	syncRailReopen();
	applyLanguage();
	window.addEventListener("languagechange", onLanguage);
	window.addEventListener("qorpera-language-change", onLanguage);
	window.addEventListener("qorpera-time-zone-change", redrawScreens);
	const unwatchTheme = watchTheme();
	const unwatchBrowserBar = watchBrowserBar(root);
	let disposed = false;
	let localePending = Boolean(options?.localeReady);
	let settings: SettingsView | undefined;
	let feedback: FeedbackView | undefined;
	let friendsWindow: FriendsWindow | undefined;
	const online = watchOnline(
		() => api.markOnline(),
		() => Boolean(auth.userId),
	);
	function closeFriends(restoreFocus = true): void {
		if (!friendsWindow) return;
		friendsWindow.dispose();
		friendsWindow = undefined;
		if (!restoreFocus) return;
		(
			settings?.el.querySelector<HTMLElement>(".settings-friends") ??
			frame.querySelector<HTMLElement>(".account-friends")
		)?.focus();
	}
	function openFriends(): void {
		if (friendsWindow || feedback || !auth.userId) return;
		const mount = (Loaded: typeof FriendsWindow) => {
			if (disposed || friendsWindow || feedback || !auth.userId) return;
			friendsWindow = new Loaded(api, hub, () => closeFriends(), settings?.friends);
			root.append(friendsWindow.el);
			friendsWindow.open();
		};
		const cached = friendsWindowModule.get();
		if (cached) mount(cached.FriendsWindow);
		else void friendsWindowModule.load().then((mod) => mount(mod.FriendsWindow));
	}
	function closeFeedback(restoreFocus = true): void {
		if (!feedback) return;
		feedback.dispose();
		feedback = undefined;
		if (restoreFocus) frame.querySelector<HTMLElement>(".account-trigger")?.focus();
	}
	function openFeedback(): void {
		if (feedback || settings || friendsWindow || !auth.userId) return;
		const mount = (Loaded: typeof FeedbackView) => {
			if (disposed || feedback || settings || friendsWindow || !auth.userId) return;
			feedback = new Loaded(api, () => closeFeedback());
			root.append(feedback.el);
			feedback.open();
		};
		const cached = feedbackViewModule.get();
		if (cached) mount(cached.FeedbackView);
		else void feedbackViewModule.load().then((mod) => mount(mod.FeedbackView));
	}
	function closeSettings(restoreFocus = true): void {
		if (settings) closeFriends(false);
		settings?.dispose();
		settings = undefined;
		frame.inert = false;
		if (restoreFocus) frame.querySelector<HTMLElement>(".account-trigger")?.focus();
	}
	let filesShown: { owner: CompanyController; browser: CompanyFolderBrowser } | undefined;
	let filesPending: { owner: CompanyController; path: string } | undefined;
	function filesSlug(controller: CompanyController): string {
		return (
			surfacesOf(controller)?.state.surfaces.find(
				(surface) => surface.archetype === "ops" && inferSurfaceKind(surface) === "files",
			)?.slug ?? "files"
		);
	}
	function openInFiles(path: string): void {
		const controller = company;
		if (!controller) return;
		if (settings) closeSettings(false);
		const shown = filesShown?.owner === controller ? filesShown.browser : undefined;
		shown?.reveal(path);
		filesPending = shown?.opened || surfacesDisabledOf(controller) ? undefined : { owner: controller, path };
		navigate({
			name: "company",
			profileId: controller.profile.profileId,
			section: "surface",
			id: filesSlug(controller),
		});
	}
	function openSettings(tab?: SettingsTab): void {
		if (settings || feedback || !auth.userId) return;
		closeFriends(false);
		const mount = (Loaded: typeof SettingsView) => {
			if (disposed || settings || feedback || !auth.userId) return;
			settings = new Loaded(
				api,
				auth,
				hub,
				profiles,
				company?.store.get().accessLost ? undefined : company,
				() => closeSettings(),
				companyRemovedHandler(),
				tab,
				openFriends,
				executionNotices,
			);
			frame.inert = true;
			root.append(settings.el);
			notices?.reveal();
			settings.focus();
		};
		const cached = settingsViewModule.get();
		if (cached) mount(cached.SettingsView);
		else void settingsViewModule.load().then((mod) => mount(mod.SettingsView));
	}
	function openSide(target: SidePanelTarget): void {
		if (!conversation?.el.isConnected || !sidePanel) return;
		const shown = conversation.beside;
		if (shown instanceof AppPanel && sameTarget(shown.target, target)) {
			void shown.reload(true);
			shown.focus();
			return;
		}
		conversation.showBeside(sidePanel(target));
	}
	function openApp(name: string): void {
		const controller = company;
		if (!controller) return;
		const route = currentRoute();
		if (isConcept(controller, name)) {
			if (
				conceptsView &&
				route.name === "company" &&
				route.profileId === controller.profile.profileId &&
				route.section === "concepts" &&
				conceptsView.selected === name
			) {
				conceptsView.reload();
				return;
			}
			navigate({ name: "company", profileId: controller.profile.profileId, section: "concepts", id: name });
			return;
		}
		if (
			appPage &&
			route.name === "company" &&
			route.profileId === controller.profile.profileId &&
			route.section === "app" &&
			route.id === name
		) {
			void appPage.reload(true);
			appPage.focus();
			return;
		}
		navigate({ name: "company", profileId: controller.profile.profileId, section: "app", id: name });
	}
	function isConcept(controller: CompanyController, name: string): boolean {
		return companyConcepts(controller.store.get().apps ?? []).some((app) => app.name === name);
	}
	function onFolderLink(event: MouseEvent): void {
		const page = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-open-page]") : null;
		if (page?.dataset.openPage && company && !event.defaultPrevented) {
			event.preventDefault();
			const profileId = company.profile.profileId;
			wantDataList(profileId, page.dataset.openAt);
			navigate({ name: "company", profileId, section: "interface", id: page.dataset.openPage });
			return;
		}
		const app = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-app-name]") : null;
		if (app?.dataset.appName && !event.defaultPrevented) {
			event.preventDefault();
			openApp(app.dataset.appName);
			return;
		}
		const surfaceTarget =
			event.target instanceof Element ? event.target.closest<HTMLElement>("[data-surface-slug]") : null;
		if (surfaceTarget?.dataset.surfaceSlug && company && !event.defaultPrevented) {
			event.preventDefault();
			const slug = surfaceTarget.dataset.surfaceSlug;
			const tab = surfaceTarget.dataset.surfaceTab;
			if (tab) surfacesOf(company)?.requestStudioTab(slug, tab);
			if (settings) closeSettings(false);
			if (surfaceView?.company === company && surfaceView.view.slug === slug && main.contains(surfaceView.view.el)) {
				surfaceView.view.update();
			} else {
				const before = location.hash;
				navigate({ name: "company", profileId: company.profile.profileId, section: "surface", id: slug });
				if (location.hash === before) render();
			}
			return;
		}
		const here = event.target instanceof Element ? event.target.closest<HTMLElement>("a[data-href]") : null;
		if (here && !event.defaultPrevented && appPage && here.getAttribute("data-href") === location.hash) {
			const route = currentRoute();
			const ordinary = event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
			if (ordinary && route.name === "company" && route.section === "app" && route.id) {
				event.preventDefault();
				openApp(route.id);
				return;
			}
		}
		const link = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-folder-path]") : null;
		const path = link?.dataset.folderPath;
		if (path === undefined || event.defaultPrevented) return;
		event.preventDefault();
		const fromConversation = conversation !== undefined && main.contains(link);
		if (fromConversation && conversation?.el.isConnected && sidePanel && /\.html?$/i.test(path)) {
			openSide({ kind: "page", path });
			return;
		}
		openInFiles(path);
	}
	root.addEventListener("click", onFolderLink);
	installSearchShortcut();
	const APP_CARD_SELECTOR = ".app-card[data-app-name], .surface-card[data-surface-slug], [data-preview-app]";
	const pendingCardRoots = new Set<Element>();
	let observedCardTarget: Element | undefined;
	let lastDecorated:
		| {
				readonly target: Element;
				readonly company: CompanyController;
				readonly apps: readonly CompanyApp[] | undefined;
				readonly appGroups: unknown;
				readonly appLayout: unknown;
				readonly appIcons: unknown;
				readonly surfaces: unknown;
		  }
		| undefined;
	const isDirectAppCard = (node: Element): boolean =>
		(node.classList.contains("app-card") && node.hasAttribute("data-app-name")) ||
		(node.classList.contains("surface-card") && node.hasAttribute("data-surface-slug")) ||
		node.hasAttribute("data-preview-app");
	const collectDecoratableRoots = (records: readonly MutationRecord[]): boolean => {
		let found = false;
		for (const record of records) {
			for (const node of record.addedNodes) {
				if (!(node instanceof Element)) continue;
				if (isDirectAppCard(node)) {
					pendingCardRoots.add(node);
					found = true;
					continue;
				}
				// WHY: Skip leaf streaming nodes in O(1) instead of running DOM selector scans across the tree.
				if (node.childElementCount === 0) continue;
				if (node.querySelector(APP_CARD_SELECTOR) !== null) {
					pendingCardRoots.add(node);
					found = true;
				}
			}
		}
		return found;
	};
	const decorateCardElement = (
		card: HTMLElement,
		activeCompany: CompanyController,
		byName: Map<string, CompanyApp>,
	): void => {
		const app = card.dataset.appName ? byName.get(card.dataset.appName) : undefined;
		const look = app && appLook(activeCompany, app);
		if (!app?.manifest || !look) return;
		const about = app.manifest.about ?? "";
		const shown = JSON.stringify([look.key, about, app.manifest.name]);
		if (card.dataset.shown === shown) return;
		card.dataset.shown = shown;
		card.querySelector(".app-card-emblem")?.replaceChildren(look.emblem());
		if (look.colour) card.style.setProperty("--app-colour", look.colour);
		else card.style.removeProperty("--app-colour");
		if (card.classList.contains("is-note")) {
			const title = card.querySelector<HTMLElement>(".app-card-title");
			if (title) title.textContent = app.manifest.name;
			return;
		}
		const note = card.querySelector<HTMLElement>(".app-card-note");
		if (!note) return;
		note.textContent = about || t("App");
		if (about) note.title = about;
		else note.removeAttribute("title");
	};
	const decorateAppCards = (roots?: readonly Element[]) => {
		const activeCompany = company;
		if (!activeCompany) return;
		const targets = roots ?? (observedCardTarget ? [observedCardTarget] : []);
		if (!targets.length) return;
		const companyState = activeCompany.store.get();
		const surfaces = surfacesOf(activeCompany);
		const apps = companyState.apps;
		if (!roots) {
			const target = targets[0]!;
			if (
				lastDecorated &&
				lastDecorated.target === target &&
				lastDecorated.company === activeCompany &&
				lastDecorated.apps === apps &&
				lastDecorated.appGroups === companyState.appGroups &&
				lastDecorated.appLayout === companyState.appLayout &&
				lastDecorated.appIcons === companyState.appIcons &&
				lastDecorated.surfaces === surfaces?.state.surfaces
			) {
				return;
			}
			lastDecorated = {
				target,
				company: activeCompany,
				apps,
				appGroups: companyState.appGroups,
				appLayout: companyState.appLayout,
				appIcons: companyState.appIcons,
				surfaces: surfaces?.state.surfaces,
			};
		}
		if (surfaces?.state.surfaces.length) {
			const bySlug = surfacesBySlug(surfaces);
			for (const target of targets) {
				if (!target.isConnected) continue;
				if (
					target instanceof HTMLElement &&
					target.classList.contains("surface-card") &&
					target.dataset.surfaceSlug
				) {
					decorateSurfaceFigure(target, surfaces, bySlug);
					continue;
				}
				for (const card of target.querySelectorAll<HTMLElement>(".surface-card[data-surface-slug]")) {
					decorateSurfaceFigure(card, surfaces, bySlug);
				}
			}
		}
		if (!apps?.length) return;
		const byName = appsByName(apps);
		const reader = cardImages.get(activeCompany);
		for (const target of targets) {
			if (!target.isConnected) continue;
			refreshAppPreviews(target, (name) => cardAppOf(apps, name), reader);
			if (target instanceof HTMLElement && target.classList.contains("app-card") && target.dataset.appName) {
				decorateCardElement(target, activeCompany, byName);
				continue;
			}
			for (const card of target.querySelectorAll<HTMLElement>(".app-card[data-app-name]")) {
				decorateCardElement(card, activeCompany, byName);
			}
		}
	};
	const hasDecoratableTargets = (): boolean =>
		Boolean(
			company &&
				((company.store.get().apps?.length ?? 0) > 0 || (surfacesOf(company)?.state.surfaces.length ?? 0) > 0),
		);
	let decorating = false;
	const appCardObserver = new MutationObserver((records) => {
		if (decorating || !hasDecoratableTargets() || !collectDecoratableRoots(records)) return;
		decorating = true;
		queueMicrotask(() => {
			try {
				const roots = [...pendingCardRoots];
				pendingCardRoots.clear();
				if (!disposed && roots.length) decorateAppCards(roots);
			} finally {
				appCardObserver.takeRecords();
				decorating = false;
			}
		});
	});
	const activeCardTarget = (): Element | undefined => {
		const route = currentRoute();
		if (route.name !== "company") return undefined;
		if (route.section === "chat" && conversation?.el.isConnected) return conversation.el;
		if (route.section === "app" && appPage?.el.isConnected) return appPage.el;
		if (route.section === "concepts" && conceptsView?.el.isConnected) return conceptsView.el;
		return undefined;
	};
	const syncAppCardObserver = (target: Element | undefined = activeCardTarget()): void => {
		const nextTarget =
			!disposed && company && !company.store.get().accessLost && hasDecoratableTargets() ? target : undefined;
		if (nextTarget === observedCardTarget) return;
		appCardObserver.disconnect();
		pendingCardRoots.clear();
		observedCardTarget = nextTarget;
		if (nextTarget) appCardObserver.observe(nextTarget, { childList: true, subtree: true });
	};
	let routeRevision = 0;
	let accountRevision = 0;
	holdWebsiteIdea();
	let connectorReturn = takeConnectorReturn();
	let planReturn = takeChatGptPlanReturn();
	let checkoutReturn = takeGoodWillReturn();
	let accountUserId: string | undefined;
	let navigationOpen = false;
	let navigationFocus: "rail" | "toggle" | undefined;
	let startError: HTMLElement | undefined;
	let pendingCompany:
		| { profileId: string; revision: number; promise: Promise<CompanyController | undefined> }
		| undefined;
	let resolvingRoute: number | undefined;
	let routeError: string | undefined;
	function captureRoute(): () => boolean {
		const revision = routeRevision,
			userId = auth.userId,
			hash = location.hash;
		return () => !disposed && revision === routeRevision && userId === auth.userId && hash === location.hash;
	}
	function setNavigationOpen(open: boolean, restoreFocus = true): void {
		navigationFocus = restoreFocus ? (open ? "rail" : navigationOpen ? "toggle" : undefined) : undefined;
		navigationOpen = open;
		frame.classList.toggle("navigation-open", open);
		syncNavigation();
		render();
	}
	function syncNavigation(): void {
		main.inert = navigationOpen && isPhoneLayout();
	}
	function onEscape(event: KeyboardEvent): void {
		if (
			event.key === "Escape" &&
			!event.isComposing &&
			navigationOpen &&
			!settings &&
			!feedback &&
			!event.defaultPrevented
		) {
			setNavigationOpen(false);
		}
	}
	function onRouteChange(): void {
		holdWebsiteIdea();
		connectorReturn = takeConnectorReturn() ?? connectorReturn;
		planReturn = takeChatGptPlanReturn() ?? planReturn;
		checkoutReturn = takeGoodWillReturn() ?? checkoutReturn;
		closeSettings(false);
		closeFeedback(false);
		closeFriends(false);
		routeRevision++;
		resolvingRoute = undefined;
		routeError = undefined;
		setNavigationOpen(false, false);
	}
	window.addEventListener("keydown", onEscape);
	window.addEventListener("resize", syncNavigation);

	const WARM_COMPANIES_MAX = 3;
	const WARM_SURFACES_MAX = 3;
	const warmCompanies = new Map<string, CompanyController>();
	const warmSurfaces = new Map<string, SurfaceView>();
	let companyActiveAbort: AbortController | undefined;
	let company: CompanyController | undefined;
	let notices: ExecutionNotices | undefined;
	let shownAccountAlerts = 0;
	let interfacePages: CompanyInterfacePages | undefined;
	let companyDatabases: CompanyDatabases | undefined;
	let interfaceFolder: CompanyInterfaceFolder | undefined;
	let surfaceFolderHints: { close(): Promise<void> } | undefined;
	let companyApps: CompanyApps | undefined;
	let agentNotes: AgentNotes | undefined;
	let sidePanel: ((target: SidePanelTarget) => AppPanel) | undefined;
	let appPage: AppPanel | undefined;
	let appReturn: string | undefined;
	let conceptsView: ConceptsView | undefined;
	let sitesRead: CompanyController | undefined;
	let sitesOncePublished: ReturnType<typeof readSitesOncePublished> | undefined;
	let companyHome: { readonly company: CompanyController; readonly view: CompanyHome } | undefined;
	let threadPage: { readonly company: CompanyController; readonly id: string; readonly view: ThreadPage } | undefined;
	let newThread: { readonly company: CompanyController; readonly view: NewThread } | undefined;
	let shownAgreement: string | undefined;
	let lettersPage: { readonly company: CompanyController; readonly view: LettersPage } | undefined;
	let thingPage: { readonly company: CompanyController; readonly view: ThingPage } | undefined;
	function closeThreadPage(): void {
		threadPage?.view.dispose();
		threadPage?.view.el.remove();
		threadPage = undefined;
	}
	function closeThingPage(): void {
		thingPage?.view.dispose();
		thingPage?.view.el.remove();
		thingPage = undefined;
		lettersPage?.view.dispose();
		lettersPage?.view.el.remove();
		lettersPage = undefined;
	}
	function closeCompanyHome(): void {
		if (!companyHome) return;
		companyHome.view.dispose();
		companyHome.view.el.remove();
		companyHome = undefined;
		placeLoginLine();
	}
	function placeLoginLine(): void {
		if (!loginLine) return;
		const place = companyHome?.view.showsLogin ? companyHome.view.loginSlot : loginLines;
		if (loginLine.el.parentElement !== place) place.replaceChildren(loginLine.el);
	}
	let siteView:
		| {
				readonly company: CompanyController;
				readonly slug: string;
				readonly view: SiteView;
				readonly el: HTMLElement;
		  }
		| undefined;
	let whatsNewPage:
		| { readonly company: CompanyController; readonly view: WhatsNewView; readonly el: HTMLElement }
		| undefined;
	const missionsClient = createWebMissions(cloud);
	const appMissions = new WeakMap<CompanyController, MissionsStore>();
	const openDecisionSurface = (controller: CompanyController, surfaceSlug: string, sessionId?: string): void => {
		if (sessionId) surfacesOf(controller)?.openSessionReview(surfaceSlug, sessionId);
		navigate({
			name: "company",
			profileId: controller.profile.profileId,
			section: "surface",
			id: surfaceSlug,
		});
	};
	let newProgramPage: { readonly company: CompanyController; readonly view: NewProgramPage } | undefined;
	let surfaceView: { readonly company: CompanyController; readonly view: SurfaceView } | undefined;
	const pendingSurfaceDisposals = new Set<() => void>();
	const flushPendingSurfaceDisposals = (): void => {
		for (const run of [...pendingSurfaceDisposals]) run();
	};
	const deferSurfaceDisposal = (view: SurfaceView): void => {
		view.deactivate();
		let cancel: (() => void) | undefined;
		const finish = () => {
			if (!pendingSurfaceDisposals.delete(finish)) return;
			cancel?.();
			cancel = undefined;
			view.dispose();
		};
		pendingSurfaceDisposals.add(finish);
		cancel = deferOffFrame(finish);
	};
	const disposeWarmSurfaces = (): void => {
		for (const view of warmSurfaces.values()) view.dispose();
		warmSurfaces.clear();
	};
	const stopWarmCompany = (profileId: string): void => {
		const cached = warmCompanies.get(profileId);
		if (!cached) return;
		warmCompanies.delete(profileId);
		cached.stop();
	};
	const clearWarmCompanies = (): void => {
		for (const cached of warmCompanies.values()) cached.stop();
		warmCompanies.clear();
	};
	const warmCompanyFor = (profileId: string): CompanyController | undefined => {
		const cached = warmCompanies.get(profileId);
		if (!cached) return undefined;
		if (
			disposed ||
			cached.userId !== auth.userId ||
			cached.signal.aborted ||
			cached.store.get().accessLost ||
			!profiles.some((item) => item.profileId === profileId)
		) {
			stopWarmCompany(profileId);
			return undefined;
		}
		return cached;
	};
	let releasesRead: CompanyController | undefined;
	let mail: CompanyMail | undefined;
	let computerPanels: ComputerPanelsLike | undefined;
	let conversation: ConversationView | undefined;
	let memberChat: { view: MemberChatView; company: CompanyController } | undefined;
	let agentCard: AgentDetails | GroupDetails | undefined;
	let agentPage: { agentId: string; page: AgentPage; until: number } | undefined;
	const cardImages = new WeakMap<CompanyController, ReturnType<typeof folderImageReader>>();
	// WHY: Scope folder listing SWR caches per company and authority so role changes never reuse stale listings.
	const folderListingCaches = new WeakMap<
		CompanyController,
		{ authority: string; cache: Map<string, CachedFolderListing> }
	>();
	const folderListingCacheFor = (
		controller: CompanyController,
		authority: string,
	): Map<string, CachedFolderListing> => {
		const existing = folderListingCaches.get(controller);
		if (existing && existing.authority === authority) return existing.cache;
		existing?.cache.clear();
		const created = new Map<string, CachedFolderListing>();
		folderListingCaches.set(controller, { authority, cache: created });
		return created;
	};
	const releaseReads = new WeakMap<CompanyController, CompanyReleaseReads>();
	const companyReleases = (controller: CompanyController): CompanyReleaseReads => {
		let reads = releaseReads.get(controller);
		if (!reads) {
			reads = companyReleaseReads(codeReleaseCalls(cloud, controller.profile.profileId), controller.signal);
			releaseReads.set(controller, reads);
		}
		return reads;
	};
	const showReleases = (controller: CompanyController, read: CodeReleases) => {
		const newest = companyReleases(controller).last ?? read;
		const nextWhatsNew = whatsNewEntry(controller, newest);
		if (deepEqual(controller.store.get().whatsNew, nextWhatsNew)) return;
		controller.store.set({ whatsNew: nextWhatsNew });
	};
	const appQuestions = new WeakMap<CompanyController, OpenQuestions>();
	const appData = new WeakMap<CompanyController, CompanyData>();
	const appNumbers = new WeakMap<CompanyController, CompanyNumbers>();
	const heldNotes = new WeakMap<
		CompanyController,
		{ readonly notes: Map<string, HeldNote>; readonly back: Map<string, () => void> }
	>();
	const askAccounts = new WeakMap<CompanyController, TellAccounts>();
	const appReading = new WeakMap<CompanyController, CompanyReading>();
	let newConversation: NewConversationView | undefined;
	let startingSession: { sessionId: string } | undefined;
	let profiles: HostedProfile[] = [];
	let teamFeedback: TeamFeedback = {};
	let accountState: AccountViewState = {};
	let accountPayments: MyGoodWillView | undefined;
	let accountPaymentsAbort: AbortController | undefined;
	let accountAbort = new AbortController();
	let unsubscribeCompany: (() => void) | undefined;

	const render = debounce(() => void draw().catch((error) => console.error("render failed:", error)), 10);

	function observeAccount(): void {
		const currentHub = hub;
		hub.store.subscribe(() => {
			if (hub !== currentHub) return;
			const hubState = currentHub.store.get();
			profiles = hubState.profiles;
			if (hubState.loaded) {
				const valid = new Set(profiles.map((item) => item.profileId));
				for (const profileId of [...warmCompanies.keys()]) {
					if (!valid.has(profileId)) stopWarmCompany(profileId);
				}
			}
			settings?.updateProfiles(profiles);
			render();
		});
	}
	observeAccount();
	function watchLogins(userId: string | undefined): void {
		loginLine?.dispose();
		loginLine = undefined;
		if (!userId) return;
		const client = createWebLoginTroubles(cloud, userId, accountAbort.signal, () => {
			if (disposed || auth.userId !== userId) throw new Error("The account changed.");
		});
		loginLine = new LoginLine(
			client,
			accountAbort.signal,
			() => openSettings("ai-subscriptions"),
			() => void notices?.refresh(),
		);
		loginLines.replaceChildren(loginLine.el);
	}
	auth.store.subscribe(() => {
		const userId = auth.userId;
		if (userId !== accountUserId) {
			const switchingAccount = accountUserId !== undefined;
			if (switchingAccount) checkoutReturn = undefined;
			if (switchingAccount && planReturn) {
				planReturn = undefined;
				forgetChatGptPlanSignIn();
			}
			closeSettings(false);
			closeFeedback(false);
			closeFriends(false);
			accountUserId = userId;
			accountAbort.abort();
			accountAbort = new AbortController();
			online.mark();
			pictures.reset();
			logos.setAccount(userId, switchingAccount);
			wordmarks.setAccount(userId, switchingAccount);
			accountRevision++;
			routeRevision++;
			teardownCompany(true);
			teardownFounding();
			hub.dispose();
			profiles = [];
			accountState = {};
			accountPaymentsAbort?.abort();
			accountPaymentsAbort = undefined;
			accountPayments?.dispose();
			accountPayments = undefined;
			resolvingRoute = undefined;
			routeError = undefined;
			navigationOpen = false;
			navigationFocus = undefined;
			syncNavigation();
			frame.classList.remove("navigation-open");
			topbar.replaceChildren();
			rail.replaceChildren();
			main.replaceChildren();
			hub = new HubController(api, userId);
			observeAccount();
			if (userId) void hub.refresh();
			watchLogins(userId);
		}
		render();
	});
	window.addEventListener("hashchange", onRouteChange);

	const wordmarkFolder = (profile: HostedProfile, userId: string, signal: AbortSignal) =>
		new WebCompanyFiles(
			cloud,
			profile,
			userId,
			"viewer",
			signal,
			() => {
				if (disposed || auth.userId !== userId) throw new Error(t("Company access changed."));
			},
			false,
		).folder();

	function openPlans(): void {
		const controller = company;
		const manage = () => openSettings("ai-subscriptions");
		if (!controller) {
			manage();
			return;
		}
		const accounts = createWebNativeSubscription(
			cloud,
			controller.profile.profileId,
			controller.userId,
			controller.signal,
			() => company === controller,
		);
		const { listClaudeLogins } = accounts;
		if (!listClaudeLogins) {
			manage();
			return;
		}
		void new PlansDialog({ read: (signal) => listClaudeLogins(signal), manage }).open();
	}
	function shellContext(user: User | null, route: Route): ShellContext {
		return {
			profiles,
			user,
			route,
			auth,
			openSettings,
			openPlans,
			openFeedback,
			openFriends,
			invites: api,
			invitations: hub.store.get().invitations.length,
			accountAlerts: notices?.count ?? 0,
			prefetchCompanyWordmarks: (list) => {
				const userId = auth.userId;
				if (!userId || disposed) return;
				const currentProfileId = company?.profile.profileId;
				const targets = list
					.filter((profile) => profile.profileId !== currentProfileId)
					.map((profile) => ({
						profileId: profile.profileId,
						createFolder: (signal: AbortSignal) => wordmarkFolder(profile, userId, signal),
					}));
				if (targets.length > 0) void wordmarks.prefetchMany(targets);
			},
			...(route.name === "company" && company && !company.store.get().accessLost
				? {
						navigation: { open: navigationOpen, toggle: () => setNavigationOpen(!navigationOpen) },
						sidebar: {
							hidden: railLayout.hidden,
							toggle: toggleSidebar,
						},
					}
				: {}),
		};
	}

	let shownLocale = presentationLocale();
	function onLanguage(): void {
		applyLanguage();
		if (disposed || presentationLocale() === shownLocale) return;
		shownLocale = presentationLocale();
		rail.setAttribute("aria-label", t("Company navigation"));
		backdrop.setAttribute("aria-label", t("Close company navigation"));
		reopenRailBtn.setAttribute("aria-label", t("Show sidebar"));
		reopenRailBtn.title = t("Show sidebar");
		railLayout.relabel();
		const tab = settings?.tab;
		closeSettings(false);
		redrawScreens();
		if (!tab) return;
		openSettings(tab);
		settings?.el.querySelector<HTMLElement>(".preference-picker-button")?.focus();
	}

	function redrawScreens(): void {
		if (disposed) return;
		relabelNewCompany(hub);
		if (founding) {
			const mod = foundingModule.get();
			if (mod)
				founding = {
					controller: founding.controller,
					view: new mod.FoundingView(founding.controller, founding.view.drafts()),
				};
		}
		const oldNotices = notices;
		notices = undefined;
		shownAccountAlerts = 0;
		oldNotices?.dispose();
		executionNotices.replaceChildren();
		conversation?.dispose();
		conversation = undefined;
		memberChat?.view.dispose();
		memberChat = undefined;
		appPage?.dispose();
		appPage = undefined;
		conceptsView?.dispose();
		conceptsView = undefined;
		closeCompanyHome();
		closeThreadPage();
		closeThingPage();
		siteView?.view.dispose();
		siteView = undefined;
		whatsNewPage?.view.dispose();
		whatsNewPage = undefined;
		newProgramPage?.view.dispose();
		newProgramPage = undefined;
		surfaceView?.view.dispose();
		surfaceView = undefined;
		disposeWarmSurfaces();
		flushPendingSurfaceDisposals();
		if (newConversation && !newConversation.hasInput) {
			newConversation.dispose();
			newConversation = undefined;
		}
		render();
	}

	function disposeCompanyViews(): void {
		interfaceViewModule.get()?.disposeInterface(main);
		const oldNotices = notices;
		notices = undefined;
		shownAccountAlerts = 0;
		oldNotices?.dispose();
		interfacePages?.dispose();
		interfacePages = undefined;
		companyDatabases?.dispose();
		companyDatabases = undefined;
		interfaceFolder?.dispose();
		interfaceFolder = undefined;
		void surfaceFolderHints?.close();
		surfaceFolderHints = undefined;
		companyApps?.dispose();
		companyApps = undefined;
		agentNotes?.dispose();
		agentNotes = undefined;
		sidePanel = undefined;
		closeCompanyHome();
		closeThreadPage();
		closeThingPage();
		appPage?.dispose();
		for (const el of [
			appPage?.el,
			siteView?.el,
			whatsNewPage?.el,
			newProgramPage?.view.el,
			surfaceView?.view.el,
			conceptsView?.el,
			conversation?.el,
			memberChat?.view.el,
			newConversation?.el,
		]) {
			if (el?.parentElement === main) el.remove();
		}
		appPage = undefined;
		appReturn = undefined;
		siteView?.view.dispose();
		siteView = undefined;
		whatsNewPage?.view.dispose();
		whatsNewPage = undefined;
		newProgramPage?.view.dispose();
		newProgramPage = undefined;
		surfaceView?.view.dispose();
		surfaceView = undefined;
		disposeWarmSurfaces();
		flushPendingSurfaceDisposals();
		conceptsView?.dispose();
		conceptsView = undefined;
		mail?.dispose();
		mail = undefined;
		agentCard?.dispose();
		agentCard = undefined;
		conversation?.dispose();
		conversation = undefined;
		memberChat?.view.dispose();
		memberChat = undefined;
		newConversation?.dispose();
		newConversation = undefined;
		computerPanels?.dispose();
		computerPanels = undefined;
	}

	function detachCompany(park: boolean): void {
		const active = company;
		lastDecorated = undefined;
		syncAppCardObserver(undefined);
		clearShellCompanyState(active);
		if (!disposed) railLayout.setWebsiteMode(false);
		disposeCompanyViews();
		executionNotices.replaceChildren();
		unsubscribeCompany?.();
		unsubscribeCompany = undefined;
		companyActiveAbort?.abort();
		companyActiveAbort = undefined;
		pendingCompany = undefined;
		company = undefined;
		sitesRead = undefined;
		sitesOncePublished = undefined;
		releasesRead = undefined;
		showWaitingInTitle(0);
		agentPage = undefined;
		teamFeedback = {};
		if (!active) return;
		const state = active.store.get();
		const cacheable =
			park &&
			!disposed &&
			!active.signal.aborted &&
			!state.accessLost &&
			!state.loading &&
			active.userId === auth.userId &&
			profiles.some((item) => item.profileId === active.profile.profileId);
		if (cacheable) {
			active.suspend();
			surfacesStoreOf(active)?.suspend();
			companySessionsOf(active)?.setActive(false);
			threadsOf(active)?.setActive(false);
			everybodyOf(active)?.setActive(false);
			agreementsOf(active)?.setActive(false);
			appQuestions.get(active)?.pause();
			appMissions.get(active)?.setAccess(false, false);
			appData.get(active)?.pause();
			appNumbers.get(active)?.pause();
			warmCompanies.delete(active.profile.profileId);
			warmCompanies.set(active.profile.profileId, active);
			while (warmCompanies.size > WARM_COMPANIES_MAX) {
				const oldestKey = warmCompanies.keys().next().value;
				if (!oldestKey) break;
				stopWarmCompany(oldestKey);
			}
			return;
		}
		active.stop();
	}

	function parkCompany(): void {
		detachCompany(true);
	}

	function teardownCompany(clearWarm = false): void {
		detachCompany(false);
		if (clearWarm) clearWarmCompanies();
	}

	function companyRemovedHandler(): (profileId: string) => void {
		const currentHub = hub;
		return (profileId) => {
			if (disposed || hub !== currentHub) return;
			logos.forget(profileId);
			wordmarks.forget(profileId);
			stopWarmCompany(profileId);
			void currentHub.companyRemoved(profileId);
			const route = currentRoute();
			if (route.name === "company" && route.profileId === profileId) {
				closeSettings(false);
				teardownCompany();
				navigate({ name: "hub" });
			}
		};
	}

	function createComputerPanels(
		controller: CompanyController,
		profile: HostedProfile,
		userId: string,
	): ComputerPanelsLike {
		return new LazyComputerPanels(
			(WebComputer) =>
				new WebComputer(cloud, profile, userId, controller.signal, () => {
					if (disposed || company !== controller || auth.userId !== userId || controller.store.get().accessLost)
						throw new Error(t("Company access is unavailable."));
				}),
			controller.signal,
			{
				hints: (listener) => controller.onInvalidate(listener),
				timeZone: () => controller.store.get().team?.timeZone,
				apps: () =>
					controller.store
						.get()
						.apps?.filter((app) => app.manifest !== null && app.manifest.kit !== "program")
						.map((app) => ({
							name: app.manifest?.name ?? app.name,
							path:
								app.manifest === null || app.manifest.entry === "index.html"
									? app.path
									: `${app.path}/${app.manifest.entry}`,
						})),
				chooseFile: (signal) => {
					const role = controller.store.get().team?.role;
					if (!role) return Promise.resolve(null);
					return lazyOpsModule.load().then(({ companyFolderChoose: { chooseInCompanyFolder } }) =>
						chooseInCompanyFolder(
							new WebCompanyFiles(cloud, profile, userId, role, controller.signal, () => {
								if (
									disposed ||
									company !== controller ||
									auth.userId !== userId ||
									controller.store.get().accessLost
								)
									throw new Error(t("Company access changed."));
							}),
							signal,
						),
					);
				},
			},
		);
	}

	function bindCompanyLogoIdentity(controller: CompanyController, surfaces: SurfacesStore): void {
		const activeSignal = companyActiveAbort
			? AbortSignal.any([controller.signal, companyActiveAbort.signal])
			: controller.signal;
		const syncCompanyLogo = () => {
			const team = controller.store.get().team;
			if (!team || !team.capabilities.write || controller.store.get().accessLost || activeSignal.aborted) return;
			const current = () => {
				if (
					disposed ||
					company !== controller ||
					auth.userId !== controller.userId ||
					controller.store.get().accessLost
				)
					throw new Error(t("Company access changed."));
			};
			void logos
				.sync(
					controller.profile.profileId,
					() =>
						new WebCompanyFiles(
							cloud,
							controller.profile,
							controller.userId,
							team.role,
							activeSignal,
							current,
						).folder(),
					activeSignal,
				)
				.catch(() => undefined);
		};
		logos.bindIdentity(controller.profile.profileId, surfaces, activeSignal, {
			disabled: surfacesDisabledOf(controller),
			onBaseLogoChange: syncCompanyLogo,
		});
	}

	async function ensureCompany(profileId: string): Promise<CompanyController | undefined> {
		if (company?.profile.profileId === profileId) {
			if (!company.signal.aborted || company.store.get().accessLost) return company;
			teardownCompany();
		}
		const warm = warmCompanyFor(profileId);
		if (warm) {
			warmCompanies.delete(profileId);
			parkCompany();
			if (!warm.signal.aborted && !warm.store.get().accessLost) {
				const latest = profiles.find((item) => item.profileId === profileId);
				if (latest && !deepEqual(latest, warm.profile)) {
					warm.store.set({ profile: latest });
				}
				company = warm;
				companyActiveAbort = new AbortController();
				computerPanels = createComputerPanels(warm, warm.profile, warm.userId);
				unsubscribeCompany = warm.store.subscribe(() => render());
				warm.resume();
				const warmSurfacesStore = surfacesStoreOf(warm);
				warmSurfacesStore?.resume();
				companySessionsOf(warm)?.setActive(true);
				threadsOf(warm)?.setActive(true);
				everybodyOf(warm)?.setActive(threadsOn(warm));
				agreementsOf(warm)?.setActive(threadsOn(warm));
				appQuestions.get(warm)?.resume();
				appData.get(warm)?.resume();
				appNumbers.get(warm)?.resume();
				if (warmSurfacesStore) bindCompanyLogoIdentity(warm, warmSurfacesStore);
				logos.resumeIdentity(profileId);
				return warm;
			}
			warm.stop();
		}
		if (pendingCompany?.profileId === profileId && pendingCompany.revision === routeRevision) {
			if (!profiles.some((item) => item.profileId === profileId)) return pendingCompany.promise;
			pendingCompany = undefined;
		}
		parkCompany();
		const current = captureRoute();
		const currentHub = hub;
		if (!profiles.find((item) => item.profileId === profileId) && currentHub.store.get().connectionLost)
			return undefined;
		let settled = false;
		let clearOnFinish = true;
		let pending: { profileId: string; revision: number; promise: Promise<CompanyController | undefined> } | undefined;
		const promise = (async () => {
			try {
				let profile = profiles.find((item) => item.profileId === profileId);
				if (!profile) {
					// WHY: Opening a company only needs the profile list; do not block boot on invitations or founding tables.
					await currentHub.ensureProfiles();
					if (!current()) return undefined;
					profile = currentHub.store.get().profiles.find((item) => item.profileId === profileId);
				}
				const userId = auth.userId;
				if (!current() || !profile || !userId) {
					if (current() && userId && !currentHub.store.get().connectionLost) clearOnFinish = false;
					return undefined;
				}
				const controller: CompanyController = new CompanyController(
					api,
					profile,
					userId,
					(sessionId, clientInputId, text, signal, files, executionSponsor, roomTarget) =>
						createWebSessionInputWriter(
							cloud,
							userId,
							controller.signal,
							(target) => {
								const route = currentRoute();
								if (
									disposed ||
									company !== controller ||
									auth.userId !== userId ||
									route.name !== "company" ||
									route.profileId !== profile.profileId ||
									!(
										(route.section === "chat" && route.id === target) ||
										((route.section === "new" || route.section === "home") &&
											startingSession?.sessionId === target) ||
										controller.noteOnItsWay(target)
									)
								)
									throw new Error(t("Company access is unavailable."));
								controller.assertCanSend(target);
								const observedRoom = controller.roomTargetFor(target);
								if (
									observedRoom?.roomId !== roomTarget?.roomId ||
									observedRoom?.environmentId !== roomTarget?.environmentId
								)
									throw new Error(t("The conversation destination changed. Refresh before sending."));
							},
							profile.profileId,
						)(sessionId, clientInputId, text, signal, files, executionSponsor, roomTarget),
					online,
				);
				company = controller;
				companyActiveAbort = new AbortController();
				const localDev =
					typeof location !== "undefined" &&
					(location.hostname === "127.0.0.1" || location.hostname === "localhost");
				const sandboxParam =
					typeof location !== "undefined" && new URLSearchParams(location.search).get("sandbox") === "1";
				const loadSurfaceCloudFiles = async (
					surface: SurfaceSummary,
					signal: AbortSignal,
				): Promise<SurfaceFolderContents | undefined> => {
					const team = controller.store.get().team;
					if (!team) return undefined;
					const roots = surfaceFolderRoots(surface);
					if (!roots.length) return { files: {}, binaries: {} };
					const readScope = new AbortController();
					const forwardAbort = () => readScope.abort();
					if (controller.signal.aborted || signal.aborted) {
						readScope.abort();
					} else {
						controller.signal.addEventListener("abort", forwardAbort, { once: true });
						signal.addEventListener("abort", forwardAbort, { once: true });
					}
					try {
						const folder = new WebCompanyFiles(
							cloud,
							controller.profile,
							controller.userId,
							team.role,
							readScope.signal,
							() => {
								if (
									disposed ||
									company !== controller ||
									auth.userId !== userId ||
									controller.store.get().accessLost
								)
									throw new Error(t("Company access changed."));
							},
							team.capabilities.write,
						).folder();
						return await readSurfaceFolderFiles(folder, roots, readScope.signal);
					} finally {
						controller.signal.removeEventListener("abort", forwardAbort);
						signal.removeEventListener("abort", forwardAbort);
					}
				};
				const readSurfaceCloudBinary = async (file: StudioBinaryRef, signal: AbortSignal): Promise<Uint8Array> => {
					const team = controller.store.get().team;
					const current = () => {
						if (disposed || company !== controller || auth.userId !== userId || controller.store.get().accessLost)
							throw new Error(t("Company access changed."));
					};
					current();
					if (!team) throw new Error(t("Company access changed."));
					const readSignal = AbortSignal.any([controller.signal, signal]);
					const folder = new WebCompanyFiles(
						cloud,
						controller.profile,
						controller.userId,
						team.role,
						readSignal,
						current,
						team.capabilities.write,
					).folder();
					const bytes = await folder.readFile(
						{ ...file, executable: (file as { readonly executable?: unknown }).executable === true },
						readSignal,
						file.bytes,
						{ cached: true },
					);
					current();
					return bytes;
				};
				const withLegacyRoutine = async (
					signal: AbortSignal,
					run: (
						routines: ReturnType<typeof createWebRoutines>,
						scopeSignal: AbortSignal,
						current: () => void,
					) => Promise<void>,
				): Promise<void> => {
					await withAbortScopes([controller.signal, signal], async (scopeSignal) => {
						const current = () => {
							scopeSignal.throwIfAborted();
							if (
								disposed ||
								company !== controller ||
								auth.userId !== userId ||
								controller.store.get().accessLost
							)
								throw new Error(t("Company access changed."));
							if (!controller.store.get().team?.capabilities.authorize)
								throw new Error(t("Only founders and admins can change this."));
						};
						current();
						const routines = createWebRoutines(cloud, controller.profile, scopeSignal, current, () => {
							current();
							const role = controller.store.get().team?.role;
							if (!role) throw new Error(t("Company access changed."));
							return new WebCompanyFiles(
								cloud,
								controller.profile,
								controller.userId,
								role,
								scopeSignal,
								current,
							).folder();
						});
						await run(routines, scopeSignal, current);
					});
				};
				const surfaces = new SurfacesStore({
					companyId: profile.profileId,
					companyName: profile.profileName,
					localInteractive: localDev,
					...(sandboxParam ? { sandboxMode: true } : {}),
					client: new CloudSurfacesClient(cloud.supabase),
					synthesize: () => ({
						companyId: profile.profileId,
						sites: controller.store.get().siteList ?? [],
						pages: companyInterfaces(controller).map((entry) => entry.name),
					}),
					migration: () => {
						const state = controller.store.get();
						const cofounderId = controller.cofounderId();
						return {
							companyId: profile.profileId,
							agents: state.staff
								.filter((agent) => agent.employmentStatus === "active" && agent.id !== cofounderId)
								.map((agent) => ({
									id: agent.id,
									handle: agent.displayName,
									name: agent.displayName,
									role: agent.role,
								})),
							boards: (state.apps ?? [])
								.filter((app) => app.manifest?.posted === true && !app.manifest.concept)
								.map((app) => ({
									name: app.name,
									title: app.manifest?.name ?? app.name,
									kit: app.manifest?.kit ?? null,
								})),
						};
					},
					signal: controller.signal,
					unavailableMessage: t("Surfaces aren't enabled for this company yet."),
					onNavigateSurface: (slug) =>
						navigate({ name: "company", profileId: profile.profileId, section: "surface", id: slug }),
					realtimeLive: () => controller.store.get().realtime === "connected",
					memberName: (memberId) => {
						const found = controller.store.get().team?.members.find((member) => member.userId === memberId);
						return found?.displayName || found?.email;
					},
					teammates: () =>
						(controller.store.get().team?.members ?? [])
							.filter((member) => member.userId !== controller.userId)
							.map((member) => ({ userId: member.userId, name: member.displayName || member.email })),
					peopleAtSurface: (slug) => controller.peopleByPlace().get(`surface:${slug.toLowerCase()}`) ?? [],
					userId,
					publishers: () =>
						(controller.store.get().team?.members ?? [])
							.filter((member) => member.role !== "viewer")
							.map((member) => ({ userId: member.userId, name: member.displayName || member.email })),
					loadCloudFiles: loadSurfaceCloudFiles,
					readCloudBinary: readSurfaceCloudBinary,
					renameLegacyRoutine: (routineId, clientRoutineId, title, signal) =>
						withLegacyRoutine(signal, (routines, scopeSignal, current) =>
							routines.rename(routineId, clientRoutineId, title, {
								userId: controller.userId,
								accounts: async () =>
									(
										await createWebNativeSubscription(
											cloud,
											controller.profile.profileId,
											controller.userId,
											scopeSignal,
											current,
										).listConnections()
									).connections,
							}),
						),
					codesOnKey: async (signal) => {
						const current = () => {
							signal.throwIfAborted();
							if (disposed || company !== controller || auth.userId !== userId)
								throw new Error(t("Company access changed."));
						};
						const { profileId } = controller.profile;
						const native = createWebNativeSubscription(cloud, profileId, userId, signal, current);
						const { logins } = await native.listClaudeLogins!(signal);
						if (!logins.some((login) => login.inUse && login.kind === "api_key")) return false;
						const model = (await createWebDefaultModels(cloud, profileId, userId, signal, current).read(signal))
							.storedCodingModel;
						return model !== null && modelProvider(model) === "anthropic";
					},
					automationLogins: async (signal) => {
						const current = () => {
							if (
								disposed ||
								company !== controller ||
								auth.userId !== userId ||
								controller.store.get().accessLost
							)
								throw new Error(t("Company access changed."));
						};
						const own = await createWebRoutines(cloud, controller.profile, signal, current, () => {
							throw new Error(t("Company access changed."));
						}).claude();
						const listed = await createWebNativeSubscription(
							cloud,
							controller.profile.profileId,
							controller.userId,
							signal,
							current,
						).listConnections();
						const chatGpt = latestVersions(listed.connections).some(
							(item) =>
								item.connectionStatus === "active" &&
								item.authorizationState === "active" &&
								item.allowAutonomous === true &&
								canPayForRoutine(item),
						);
						return [
							...(own?.available
								? [own.kind === "api_key" ? ("claude_key" as const) : ("claude" as const)]
								: []),
							...(chatGpt ? ["chatgpt" as const] : []),
						];
					},
					deleteLegacyRoutine: (routineId, clientRoutineId, signal) =>
						withLegacyRoutine(signal, (routines) => routines.delete(routineId, clientRoutineId)),
					uploadImage: async (surfaceId, clientInputId, file, signal) => {
						const current = () => {
							signal.throwIfAborted();
							if (
								disposed ||
								company !== controller ||
								auth.userId !== userId ||
								controller.store.get().accessLost
							)
								throw new Error(t("Company access changed."));
						};
						const bytes = new Uint8Array(await file.arrayBuffer());
						current();
						if (bytes.length !== file.size) throw new Error(t("The selected image changed."));
						const saved = await createWebSessionAttachments(cloud, userId, signal, current).uploadSurface(
							surfaceId,
							clientInputId,
							bytes,
							file.type,
							signal,
						);
						return { sha256: saved.sha256, bytes: saved.bytes, mediaType: saved.mediaType };
					},
					readImage: async (sessionId, clientInputId, image, signal) => {
						const current = () => {
							signal.throwIfAborted();
							if (
								disposed ||
								company !== controller ||
								auth.userId !== userId ||
								controller.store.get().accessLost
							)
								throw new Error(t("Company access changed."));
						};
						const bytes = await createWebSessionAttachments(cloud, userId, signal, current).readSurface(
							sessionId,
							clientInputId,
							{ sha256: image.sha256, bytes: image.bytes, mediaType: image.mediaType },
							signal,
						);
						current();
						return new Blob([new Uint8Array(bytes)], { type: image.mediaType });
					},
				});
				attachSurfaces(controller, surfaces);
				const sessions = new CompanySessions(
					(signal) => readCompanySessions(cloud, controller.profile.profileId, signal),
					controller.signal,
				);
				attachCompanySessions(controller, sessions);
				sessions.setActive(true);
				sessions.store.subscribe(() => {
					if (company === controller) render();
				});
				const threads = new Threads(
					createWebThreads(cloud, controller.profile.profileId),
					new CloudSurfacesClient(cloud.supabase),
					controller.profile.profileId,
					controller.signal,
				);
				attachThreads(controller, threads);
				threads.setActive(true);
				const everybody = new Everybody(
					createWebStandingWords(cloud, controller.profile.profileId),
					controller.signal,
					() => threads.state.view?.threads.filter((thread) => thread.state !== "ended").length ?? 0,
				);
				const agreements = new CompanyAgreements(
					createWebAgreements(cloud, controller.profile.profileId),
					controller.signal,
				);
				attachAgreements(controller, agreements);
				agreements.store.subscribe(() => {
					if (company === controller) render();
				});
				attachEverybody(controller, everybody);
				threads.store.subscribe(() => {
					everybody.setActive(threads.on && company === controller);
					agreements.setActive(threads.on && company === controller);
				});
				everybody.store.subscribe(() => {
					if (company === controller) render();
				});
				threads.store.subscribe(() => {
					if (company === controller) render();
				});
				controller.signal.addEventListener(
					"abort",
					controller.onInvalidate((resource) => {
						sessions.hint(resource);
						threads.hint(resource);
						everybody.hint(resource);
						agreements.hint(resource);
						if (lettersPage?.company === controller) lettersPage.view.hint(resource);
					}),
					{ once: true },
				);
				// WHY: Guard store listeners against parked warm companies so background updates never render an inactive company.
				surfaces.store.subscribe(() => {
					if (company === controller) render();
				});
				controller.store.subscribe(() => {
					if (company === controller) surfaces.resynthesize();
				});
				const stopSurfaceHints = controller.onInvalidate((resource) => {
					if (resource === "surfaces" || resource === "company-file") surfaces.onRealtimeHint(resource);
					if (resource === "surfaces") appMissions.get(controller)?.hint();
					if (resource === "company-file") {
						folderListingCaches.get(controller)?.cache.clear();
						invalidateShellSearchFiles(profile.profileId);
					}
				});
				controller.signal.addEventListener("abort", stopSurfaceHints, { once: true });
				void surfaces.load();
				void wordmarks.prefetch(
					profile.profileId,
					(signal) => wordmarkFolder(profile, userId, signal),
					controller.signal,
				);
				const syncIdentityFiles = () => {
					if (
						controller.signal.aborted ||
						company !== controller ||
						controller.store.get().accessLost ||
						!controller.store.get().team ||
						surfaces.state.source !== "cloud"
					) {
						return;
					}
					stopIdentitySync();
					surfaces.refreshPendingCloudFiles();
				};
				const stopIdentitySurfaces = surfaces.store.subscribe(syncIdentityFiles);
				const stopIdentityTeam = controller.store.subscribe(syncIdentityFiles);
				const stopIdentitySync = () => {
					stopIdentitySurfaces();
					stopIdentityTeam();
				};
				controller.signal.addEventListener("abort", stopIdentitySync, { once: true });
				bindCompanyLogoIdentity(controller, surfaces);
				const syncLogo = controller.store.subscribe(() => {
					const team = controller.store.get().team;
					if (!team || controller.store.get().accessLost) return;
					syncLogo();
					if (!team.capabilities.write || controller.signal.aborted) return;
					const activeSignal = companyActiveAbort
						? AbortSignal.any([controller.signal, companyActiveAbort.signal])
						: controller.signal;
					const current = () => {
						if (disposed || company !== controller || auth.userId !== userId || controller.store.get().accessLost)
							throw new Error(t("Company access changed."));
					};
					void logos
						.sync(
							profile.profileId,
							() => new WebCompanyFiles(cloud, profile, userId, team.role, activeSignal, current).folder(),
							activeSignal,
						)
						.catch(() => undefined);
				});
				controller.signal.addEventListener("abort", syncLogo, { once: true });
				controller.useSectionsFile((signal) => {
					const current = () => {
						if (disposed || company !== controller || auth.userId !== userId || controller.store.get().accessLost)
							throw new Error(t("Company access changed."));
					};
					current();
					const role = controller.store.get().team?.role;
					if (!role) throw new Error(t("Company access changed."));
					return new WebCompanyFiles(cloud, profile, userId, role, signal, current).folder();
				});
				if (planReturn && planReturn.signIn.companyId === controller.profile.profileId) {
					const outcome = planReturn;
					planReturn = undefined;
					if (outcome.signIn.memberId !== userId) forgetChatGptPlanSignIn();
					else {
						const plan = createWebNativeSubscription(
							cloud,
							profile.profileId,
							userId,
							accountAbort.signal,
							() => {
								if (auth.userId !== userId) throw new Error("The account changed.");
							},
						);
						const loadedSettings = lazySettingsModule.get();
						if (loadedSettings) {
							loadedSettings.settingsConnections.finishPlanSignIn(
								loadedSettings.settingsConnections.memberPlanSignIn(userId, profile.profileId),
								plan,
								outcome,
							);
						} else {
							void lazySettingsModule
								.load()
								.then(({ settingsConnections: { finishPlanSignIn, memberPlanSignIn } }) =>
									finishPlanSignIn(memberPlanSignIn(userId, profile.profileId), plan, outcome),
								);
						}
						queueMicrotask(() => {
							if (disposed || company !== controller) return;
							openSettings("ai-subscriptions");
						});
					}
				}
				if (connectorReturn?.connector === "bank") {
					const bankReturn = connectorReturn;
					const loadedOps = lazyOpsModule.get();
					if (loadedOps) loadedOps.bank.noteBankReturn(bankReturn);
					else void lazyOpsModule.load().then(({ bank: { noteBankReturn } }) => noteBankReturn(bankReturn));
				} else if (
					connectorReturn?.signIn.target === "github_autosync" &&
					connectorReturn.signIn.companyId === controller.profile.profileId.toLowerCase()
				) {
					void controller.githubAutosync().finishConnect(connectorReturn);
				} else if (connectorReturn?.signIn.target === "mailbox") {
					const mailboxReturn = connectorReturn;
					const loadedOps = lazyOpsModule.get();
					if (loadedOps) loadedOps.mailbox.noteGoogleMailReturn(mailboxReturn);
					else
						void lazyOpsModule.load().then(({ mailbox: { noteGoogleMailReturn } }) => {
							noteGoogleMailReturn(mailboxReturn);
							if (!disposed && company === controller) render();
						});
				} else if (connectorReturn) {
					const serviceReturn = connectorReturn;
					const openReturnedSettings = () => {
						if (!disposed && company === controller) openSettings("company-connections");
					};
					const loadedSettings = lazySettingsModule.get();
					if (loadedSettings) {
						loadedSettings.settingsServices.noteConnectorReturn(serviceReturn);
						queueMicrotask(openReturnedSettings);
					} else {
						void lazySettingsModule.load().then((mod) => {
							if (disposed || company !== controller) return;
							mod.settingsServices.noteConnectorReturn(serviceReturn);
							openReturnedSettings();
						});
					}
				}
				connectorReturn = undefined;
				computerPanels = createComputerPanels(controller, profile, userId);
				unsubscribeCompany = controller.store.subscribe(() => render());
				void controller.start();
				return controller;
			} finally {
				settled = true;
				if (clearOnFinish && pending && pendingCompany === pending) pendingCompany = undefined;
			}
		})();
		if (!settled || !clearOnFinish) {
			pending = { profileId, revision: routeRevision, promise };
			pendingCompany = pending;
		}
		return promise;
	}

	function openWithoutSessions(controller: CompanyController): void {
		const { organizationState, staffLoaded, hierarchy } = controller.store.get();
		if (!staffLoaded || organizationState === "loading") {
			showThreadSkeleton(t("Opening company"));
			return;
		}
		const cofounderId = controller.cofounderId();
		if (cofounderId) {
			navigate(
				{ name: "company", profileId: controller.profile.profileId, section: "staff", id: cofounderId },
				true,
			);
			return;
		}
		if (main.querySelector(":scope > .company-without-sessions")) return;
		const first = hierarchy.primary.find((node) => node.kind === "agent");
		const [before, after] = t("Start with {agent} or pick a conversation in the rail.").split("{agent}");
		const page = h(
			"section",
			{ class: "page company-without-sessions" },
			h("h1", null, companyDisplayName(controller.profile.profileName)),
			first
				? h(
						"p",
						null,
						before,
						h("a", { href: `#/c/${controller.profile.profileId}/staff/${first.canonicalId}` }, first.label),
						after,
					)
				: h("p", null, t("This company has no staff conversations yet.")),
		);
		replace(main, page);
		void controller.openCofounderConversation().then(({ reason }) => {
			if (reason && page.isConnected) page.firstElementChild?.after(notice("neutral", reason));
		});
	}

	async function resolveStaff(controller: CompanyController, staffId: string): Promise<void> {
		if (resolvingRoute === routeRevision) return;
		const revision = routeRevision;
		const current = captureRoute();
		resolvingRoute = revision;
		try {
			const agent = controller.staffById(staffId);
			if (!agent) throw new Error(t("This agent is not available in the company."));
			const sessionId = await controller.openStaffConversation(agent);
			if (current() && company === controller)
				navigate(
					{ name: "company", profileId: controller.profile.profileId, section: "chat", id: sessionId },
					true,
				);
		} catch (error) {
			if (current() && company === controller) {
				routeError = describeError(error);
				render();
			}
		} finally {
			if (resolvingRoute === revision) resolvingRoute = undefined;
		}
	}

	function showThreadSkeleton(label: string): void {
		frame.classList.add("has-thread");
		const shown = main.childElementCount === 1 ? main.firstElementChild : null;
		if (shown?.classList.contains("thread-skeleton")) {
			const name = shown.querySelector(".visually-hidden");
			if (name && name.textContent !== label) name.textContent = label;
			shown.querySelector(".mobile-navigation-toggle")?.setAttribute("aria-expanded", String(navigationOpen));
			return;
		}
		replace(main, threadSkeleton(label, { open: navigationOpen, toggle: () => setNavigationOpen(!navigationOpen) }));
	}

	async function draw(): Promise<void> {
		if (disposed) return;
		settleStartCrown();
		const current = captureRoute();
		const authState = auth.store.get();
		if (!authState.ready || localePending) {
			if (startError) replace(root!, startError);
			else if (!root!.querySelector(":scope > .boot")) replace(root!, blankSkeleton(t("Connecting to the cloud")));
			return;
		}
		if (!authState.session || (authState.step.name === "reset" && authState.step.verified)) {
			teardownCompany(true);
			let container = root!.querySelector<HTMLElement>(':scope > .auth:not([data-step="name"])');
			if (!container) {
				container = h("div", { class: "brand-field" });
				replace(root!, container);
			}
			renderSignIn(auth, container);
			return;
		}
		if (!accountName(authState.user)) {
			teardownCompany(true);
			if (root!.querySelector(':scope > .auth[data-step="name"]')) return;
			const container = h("div", { class: "brand-field" });
			replace(root!, container);
			renderNameAsk(auth, container, () => render());
			return;
		}
		if (needsPassword(authState.user)) {
			teardownCompany(true);
			if (root!.querySelector(':scope > .auth[data-step="password"]')) return;
			const container = h("div", { class: "brand-field" });
			replace(root!, container);
			renderPasswordAsk(auth, container, () => render());
			return;
		}
		if (!root!.contains(frame)) replace(root!, frame);
		const route: Route = currentRoute();
		if (route.name !== "account" && accountPayments) {
			accountPaymentsAbort?.abort();
			accountPaymentsAbort = undefined;
			accountPayments.dispose();
			accountPayments = undefined;
		}
		frame.classList.toggle(
			"has-thread",
			route.name === "company" &&
				(route.section === "chat" ||
					route.section === "new" ||
					route.section === "member" ||
					route.section === "thread" ||
					route.section === "session" ||
					route.section === "thing" ||
					route.section === "letters"),
		);
		frame.classList.toggle("has-concepts", route.name === "company" && route.section === "concepts");
		if (route.name !== "company") {
			parkCompany();
			rail.hidden = true;
			syncRailReopen();
			renderTopbar(topbar, shellContext(authState.user, route), undefined);
			if (route.name !== "found") teardownFounding();
			const viewer: Viewer | undefined =
				authState.user && auth.userId ? { userId: auth.userId, name: displayName(authState.user) } : undefined;
			if (route.name === "hub" && hasWebsiteIdea()) {
				navigate({ name: "new" }, true);
			} else if (route.name === "hub") {
				renderHub(hub, main, viewer);
				if (auth.userId && profiles.length > 0) {
					const userId = auth.userId;
					void logos.prefetchManyIdentity(
						profiles.map((profile) => ({
							profileId: profile.profileId,
							createFolder: (signal: AbortSignal) => wordmarkFolder(profile, userId, signal),
						})),
					);
				}
			} else if (route.name === "new") {
				renderNewCompany(hub, main, viewer);
			} else if (route.name === "found") {
				const userId = auth.userId!;
				const loadedFounding = foundingModule.get();
				if (!loadedFounding) {
					if (!main.querySelector(":scope > .page > .skeleton-page"))
						replace(main, h("section", { class: "page" }, pageSkeleton(t("Opening company"))));
					void foundingModule.load().then(() => {
						if (!disposed) render();
					});
					return;
				}
				if (founding?.controller.profileId !== route.profileId) {
					teardownFounding();
					const profileId = route.profileId;
					const controller = new loadedFounding.FoundingController(api, userId, profileId, {
						currentUserId: () => auth.userId,
						accountSignal: accountAbort.signal,
						onSeatChanged: () => void hub.refresh(),
						onCompanyReady: () => {
							const page = routeHash({ name: "found", profileId });
							const currentHub = hub;
							// WHY: Enter the ready company as soon as a fresh profile list confirms it instead of blocking navigation on full hub refresh (invitations/founding tables).
							void currentHub.refreshProfilesAfter().then(() => {
								if (disposed || hub !== currentHub || location.hash !== page) return;
								if (currentHub.store.get().profiles.some((item) => item.profileId === profileId)) {
									landStartCrown();
									navigate({ name: "company", profileId, section: "home" }, true);
									void currentHub.refresh();
								}
							});
						},
					});
					founding = { controller, view: new loadedFounding.FoundingView(controller) };
					let companyListed = false;
					controller.store.subscribe(() => {
						if (founding?.controller !== controller) return;
						const start = controller.store.get().table?.start;
						const autoOpening =
							start?.companyReady &&
							!start.firstRunWaitsUntil &&
							(start.firstRun === null ||
								start.firstRun === undefined ||
								start.firstRun === "queued" ||
								start.firstRun === "started");
						if (!companyListed && start?.companyReady && !autoOpening) {
							companyListed = true;
							void hub.refresh();
						}
						render();
					});
				}
				if (!main.contains(founding.view.el)) replace(main, founding.view.el);
				founding.view.update();
			} else if (route.name === "account") {
				const loadedAccount = accountViewModule.get();
				if (!loadedAccount) {
					if (!main.querySelector(":scope > .page > .skeleton-page"))
						replace(main, h("section", { class: "page" }, pageSkeleton(t("Account"))));
					void accountViewModule.load().then(() => {
						if (!disposed) render();
					});
					return;
				}
				const revision = accountRevision;
				loadedAccount.renderAccount(auth, main, accountState, (next) => {
					if (disposed || accountRevision !== revision) return;
					accountState = { ...accountState, ...next };
					render();
				});
				if (checkoutReturn) {
					accountPaymentsAbort?.abort();
					accountPaymentsAbort = undefined;
					accountPayments?.dispose();
					accountPayments = undefined;
				}
				if (!accountPayments) {
					accountPaymentsAbort = new AbortController();
					accountPayments = new loadedAccount.MyGoodWillView(
						() => api.getMyGoodWill(),
						accountPaymentsAbort.signal,
						checkoutReturn === "card-saved" ? t("Card saved. It pays the company's next invoice.") : undefined,
					);
				}
				checkoutReturn = undefined;
				main.append(accountPayments.el);
			}
			return;
		}
		teardownFounding();
		if (company?.profile.profileId !== route.profileId && !warmCompanyFor(route.profileId)) {
			topbar.classList.remove("topbar-plain");
			topbar.classList.add("topbar-company");
			replace(topbar);
			rail.hidden = route.section === "concepts";
			syncRailReopen();
			if (!rail.hidden) replace(rail, ...railSkeleton());
			if (
				route.section === "home" ||
				route.section === "chat" ||
				route.section === "staff" ||
				route.section === "new" ||
				route.section === "member"
			)
				showThreadSkeleton(t("Opening company"));
			else replace(main, h("section", { class: "page" }, pageSkeleton(t("Opening company"))));
		}
		const controller = await ensureCompany(route.profileId);
		if (!current()) return;
		if (!controller) {
			navigationOpen = false;
			navigationFocus = undefined;
			syncNavigation();
			frame.classList.remove("navigation-open");
			rail.hidden = true;
			syncRailReopen();
			renderTopbar(topbar, shellContext(authState.user, route), undefined);
			const hubState = hub.store.get();
			const transient = hubState.connectionLost || (!hubState.loaded && !hubState.error);
			replace(
				main,
				h(
					"section",
					{ class: "page" },
					notice(
						transient ? "neutral" : "danger",
						transient
							? t("Can't reach Qorpera. Trying again…")
							: (hubState.error ?? t("This company is not available to your account.")),
					),
					hubState.error && !transient
						? button(t("Try again"), () => {
								pendingCompany = undefined;
								void hub.refresh();
							})
						: null,
					h("a", { href: "#/" }, t("Back to companies")),
				),
			);
			return;
		}
		const agents = () => {
			const team = controller.store.get().team;
			if (!team?.capabilities.authorize) throw new Error(t("Only an owner or admin can change agents."));
			return createWebCompanyAgents(
				new WebCompanyFiles(cloud, controller.profile, controller.userId, team.role, controller.signal, () => {
					const now = controller.store.get();
					if (
						disposed ||
						company !== controller ||
						auth.userId !== controller.userId ||
						now.accessLost ||
						!now.team?.capabilities.authorize
					)
						throw new Error(t("Company access changed."));
				}),
				{ saved: savedAgentDraft, native: nativeColorOf },
			);
		};
		const agentActions: WorkspaceActions = {
			createAgent: (_profileId, draft, signal) => agents().create(draft, signal),
			updateAgent: (agent, draft, signal) => agents().update(agent, draft, signal),
			deleteAgent: (agent, signal) => agents().delete(agent, signal),
		};
		const companyCurrent = () => {
			const now = controller.store.get();
			if (disposed || company !== controller || auth.userId !== controller.userId || now.accessLost)
				throw new Error(t("Company access changed."));
		};
		const groupFolder = (signal: AbortSignal) => {
			companyCurrent();
			const team = controller.store.get().team;
			if (!team?.capabilities.authorize) throw new Error(t("Only an owner or admin can edit group chats."));
			return new WebCompanyFiles(cloud, controller.profile, controller.userId, team.role, signal, () => {
				companyCurrent();
				if (!controller.store.get().team?.capabilities.authorize)
					throw new Error(t("Group chat editing access changed."));
			}).folder();
		};
		const memberFolder = (current: () => void, lost: string) => {
			current();
			const role = controller.store.get().team?.role;
			if (!role) throw new Error(lost);
			return new WebCompanyFiles(
				cloud,
				controller.profile,
				controller.userId,
				role,
				controller.signal,
				current,
			).folder();
		};
		let missions = appMissions.get(controller);
		if (!missions) {
			missions = new MissionsStore(controller.profile.profileId, missionsClient, controller.signal);
			appMissions.set(controller, missions);
		}
		const membership = controller.store.get();
		missions.setAccess(
			!membership.accessLost &&
				membership.team?.capabilities.read === true &&
				!surfacesDisabledOf(controller) &&
				(surfacesOf(controller)?.state.surfaces.length ?? 0) > 0,
			membership.team?.capabilities.write === true,
		);
		const questionsHost = (): QuestionDockHost => {
			let questions = appQuestions.get(controller);
			if (!questions) {
				questions = new OpenQuestions(
					controller,
					createWebNativeSubscription(
						cloud,
						controller.profile.profileId,
						controller.userId,
						controller.signal,
						companyCurrent,
					),
				);
				appQuestions.set(controller, questions);
				controller.signal.addEventListener("abort", questions.watch(), { once: true });
			}
			return {
				questions,
				agent: (agentId) => controller.staffById(agentId),
				memberName: (userId) => controller.memberName(userId),
				image: (path, signal) => (cardImage ? cardImage(path, signal) : Promise.resolve(null)),
				app: (name) => cardApp(name),
				conversation: (sessionId) => controller.conversation(sessionId, false),
				cofounderId: controller.cofounderId(),
				openSurface: (surfaceSlug, sessionId) => openDecisionSurface(controller, surfaceSlug, sessionId),
				missions,
			};
		};
		questionsHost();
		const dataHost = (): CompanyData | undefined => {
			if (!cloud.config.memberCompanyGatewayUrl) return undefined;
			let data = appData.get(controller);
			if (!data) {
				data = new CompanyData(
					() => {
						const role = controller.store.get().team?.role;
						const client = role
							? new WebCompanyFiles(
									cloud,
									controller.profile,
									controller.userId,
									role,
									controller.signal,
									companyCurrent,
								).data()
							: undefined;
						if (!client) throw new Error(t("Company access changed."));
						return client;
					},
					controller.signal,
					companyCurrent,
				);
				appData.set(controller, data);
			}
			return data;
		};
		const numbersHost = (): CompanyNumbers => {
			let numbers = appNumbers.get(controller);
			if (!numbers) {
				numbers = new CompanyNumbers(
					(asked) => askCompanyNumbers(cloud, controller.profile.environmentId, asked),
					controller.signal,
					companyCurrent,
				);
				appNumbers.set(controller, numbers);
			}
			return numbers;
		};
		const appNotes = (): AppTellSource => {
			let accounts: TellAccounts | undefined;
			const kept = () => {
				let found = heldNotes.get(controller);
				if (!found) {
					found = { notes: new Map(), back: new Map() };
					heldNotes.set(controller, found);
				}
				return found;
			};
			return {
				receiver: (owner) => {
					const found = noteReceiver(controller, owner);
					return "agent" in found ? { agentId: found.agent.id } : found;
				},
				agent: (agentId) => controller.staffById(agentId),
				held: (app) => kept().notes.get(app),
				hold: (app, note, isBack) => {
					const { notes, back } = kept();
					if (note) notes.set(app, note);
					else notes.delete(app);
					if (note && isBack) back.get(app)?.();
				},
				listen: (app, listener) => {
					const { back } = kept();
					back.set(app, listener);
					return () => {
						if (back.get(app) === listener) back.delete(app);
					};
				},
				send: (agentId, note) => {
					accounts ??= createWebNativeSubscription(
						cloud,
						controller.profile.profileId,
						controller.userId,
						controller.signal,
						companyCurrent,
					);
					return tellAgent(controller, accounts, agentId, { text: note.text, quotes: [], header: note.header });
				},
			};
		};
		const readingHost = (): CompanyReading => {
			let reading = appReading.get(controller);
			if (!reading) {
				reading = new CompanyReading(
					{
						folder: () => memberFolder(companyCurrent, t("Company access changed.")),
						people: () => {
							const state = controller.store.get();
							return {
								staff: state.staff,
								working: (agentId) => agentWorks(controller.agentState(agentId)),
								cofounderId: controller.cofounderId(),
								members: state.team?.members ?? [],
								viewer: controller.userId,
							};
						},
						standing: () => readCompanyStanding(cloud, controller.profile.profileId),
					},
					controller.signal,
				);
				appReading.set(controller, reading);
			}
			return reading;
		};
		const cofounderFigure = (className: string) =>
			agentFigure(
				controller.staffById(controller.cofounderId()) ?? {
					id: "",
					displayName: "Co-Founder",
					appearance: { color: "", shape: "" },
					templateId: "co-founder",
				},
				"Co-Founder",
				{ size: 96, className },
			);
		const memberFirstName = (userId: string) => {
			const member = controller.store.get().team?.members.find((each) => each.userId === userId);
			const name = member ? member.displayName || member.email : "";
			return name ? (name.split(/\s+/)[0] ?? name) : null;
		};
		const programAdds = (): ProgramAddHost => ({
			writer: () => memberFolder(companyCurrent, t("Company access changed.")),
			userId: controller.userId,
			canWrite: () => controller.store.get().team?.capabilities.write === true,
			companyName: () => companyInSentence(controller.profile.profileName),
			appNames: () => (companyApps?.apps ?? []).map((app) => app.name),
			opened: (folder) => {
				try {
					companyCurrent();
				} catch {
					return;
				}
				navigate({ name: "company", profileId: controller.profile.profileId, section: "app", id: folder }, true);
			},
			cofounder: () => cofounderFigure("program-say-figure"),
		});
		const panelHost = (): AppPanelHost => ({
			programs: { userId: controller.userId, memberName: memberFirstName, adds: programAdds() },
			folder: () => memberFolder(companyCurrent, t("Company access changed.")),
			agents: () =>
				controller.store
					.get()
					.staff.filter((agent) => agent.employmentStatus === "active")
					.map((agent) => {
						const now = controller.agentState(agent.id);
						return {
							name: agent.displayName,
							role: agent.role,
							working: agentWorks(now),
						};
					}),
			reading: readingHost(),
			readApps: () => companyApps?.read() ?? Promise.resolve([]),
			apps: () => companyApps?.apps ?? [],
			agentName: (agentId) => (agentId ? (controller.staffById(agentId)?.displayName ?? null) : null),
			onFolderChange: (listener) => companyApps?.onChange(listener) ?? (() => {}),
			openInFiles,
			openApp,
			budgetKey: controller.profile.profileId,
			questions: questionsHost(),
			writer: () => memberFolder(companyCurrent, t("Company access changed.")),
			current: companyCurrent,
			data: dataHost(),
			numbers: numbersHost(),
			tell: appNotes(),
		});
		sidePanel = (target) =>
			new AppPanel(panelHost(), target, { kind: "beside", onClose: () => conversation?.closeBeside(true) });
		const messageErases = (current: () => void) => {
			current();
			const role = controller.store.get().team?.role;
			if (!role) throw new Error(t("Conversation access changed."));
			return new WebCompanyFiles(
				cloud,
				controller.profile,
				controller.userId,
				role,
				controller.signal,
				current,
			).messageErases();
		};
		const groupActions: Pick<WorkspaceActions, "updateGroup" | "deleteGroup"> = {
			updateGroup: createGroupUpdater({ company: controller, current: companyCurrent, folder: groupFolder }),
			deleteGroup: createGroupDeleter({ company: controller, current: companyCurrent, folder: groupFolder }),
		};
		rail.hidden = route.section === "concepts" || controller.store.get().accessLost === true;
		const surfaces = surfacesOf(controller);
		const activeSurface =
			!rail.hidden && route.section === "surface" && route.id && surfaces
				? surfaceBySlug(surfaces.state, route.id)
				: undefined;
		railLayout.setWebsiteMode(
			activeSurface !== undefined &&
				isLayeredWebsite(
					activeSurface,
					siteServed(controller.store.get(), activeSurface),
					surfaces?.state.surfaceLooks,
				),
		);
		syncRailReopen();
		const context = shellContext(authState.user, route);
		renderTopbar(topbar, context, rail.hidden ? undefined : controller);
		const showAgentPage = (agentId: string, page: AgentPage) => {
			if (conversation?.show(agentId, page, true)) return;
			agentPage = { agentId, page, until: Date.now() + AGENT_PAGE_WAIT_MS };
			navigate({ name: "company", profileId: controller.profile.profileId, section: "staff", id: agentId });
		};
		let cardImage = cardImages.get(controller);
		if (!cardImage) {
			const reader = folderImageReader(() => memberFolder(companyCurrent, t("Company access changed.")));
			cardImage = reader;
			cardImages.set(controller, reader);
			controller.signal.addEventListener("abort", () => disposeCardPictures(reader), { once: true });
		}
		const cardApp = (name: string) => cardAppOf(controller.store.get().apps, name);
		const releaseDesk = (shared = false) => ({
			client: shared ? companyReleases(controller).shared : companyReleases(controller).own,
			last: () => companyReleases(controller).last,
			options: {
				image: (path: string, signal: AbortSignal) => (cardImage ? cardImage(path, signal) : Promise.resolve(null)),
				listed: (read: CodeReleases) => showReleases(controller, read),
				takenDown: async (signal: AbortSignal) => {
					const sites = createWebSites(cloud, controller.profile);
					const access = await sites.access(signal);
					const slugs = new Set<string>();
					for (const id of access.takenDown.keys()) {
						const named = access.named.get(id);
						if (named) slugs.add(named.slug);
					}
					if ([...access.takenDown.keys()].every((id) => access.named.has(id))) return slugs;
					for (const site of await sites.list(signal)) if (access.takenDown.has(site.id)) slugs.add(site.slug);
					return slugs;
				},
			},
		});
		const siteHostingOf = () => {
			const client = hostingNotingPublic(controller.store, createWebSiteHosting(cloud, controller.profile));
			return (surface: SurfaceSummary) => {
				if (isLocalSurfaceId(surface.id) || !surface.siteSlug) return undefined;
				const site = liveWebsite(surface.siteSlug);
				return site ? { siteId: site.id, client } : undefined;
			};
		};
		const managesSites = () => {
			const role = controller.store.get().team?.role;
			return role === "owner" || role === "admin";
		};
		const ownInstructions: OwnInstructionsHost = {
			read: (surfaceId, signal) => new CloudSurfacesClient(cloud.supabase).readOwnInstructions(surfaceId, signal),
			follow: (surfaceId, follows) =>
				new CloudSurfacesClient(cloud.supabase).followOwnInstructions(surfaceId, follows),
			mayWrite: () => controller.store.get().team?.capabilities.write === true,
			mayManage: managesSites,
			own: (name) => isOwnName(controller, name),
		};
		const openAgentCard: ShellContext["openAgentCard"] = (agent, anchor, card, findAnchor) => {
			agentCard?.dispose();
			const mount = (Loaded: typeof AgentDetails) => {
				if (disposed || company !== controller || controller.signal.aborted) return;
				agentCard?.dispose();
				const opened = new Loaded(
					controller,
					agent,
					{
						...agentActions,
						...workspaceActions,
						routines: createWebRoutines(cloud, controller.profile, controller.signal, companyCurrent, () =>
							memberFolder(companyCurrent, t("Company access changed.")),
						),
						eventHooks: createWebEventHooks(cloud, controller.profile),
						nativeSubscription: createWebNativeSubscription(
							cloud,
							controller.profile.profileId,
							controller.userId,
							controller.signal,
							companyCurrent,
						),
					},
					() => {
						if (agentCard === opened) agentCard = undefined;
					},
					anchor,
					controller.signal,
					{
						computer: () => showAgentPage(agent.id, "computer"),
						...card,
					},
					"beside",
				);
				opened.dialog.findOpener = findAnchor;
				agentCard = opened;
			};
			const cached = agentDetailsModule.get();
			if (cached) mount(cached.AgentDetails);
			else void agentDetailsModule.load().then((mod) => mount(mod.AgentDetails));
		};
		const openGroupCard: ShellContext["openGroupCard"] = (session, anchor, card, findAnchor) => {
			agentCard?.dispose();
			const mount = (Loaded: typeof GroupDetails) => {
				if (disposed || company !== controller || controller.signal.aborted) return;
				agentCard?.dispose();
				const opened = new Loaded(
					controller,
					session.sessionId,
					() => {
						if (agentCard === opened) agentCard = undefined;
					},
					anchor,
					controller.signal,
					{ ...agentActions, ...groupActions, ...workspaceActions },
					card,
					"beside",
				);
				opened.dialog.findOpener = findAnchor;
				agentCard = opened;
			};
			const cached = groupDetailsModule.get();
			if (cached) mount(cached.GroupDetails);
			else void groupDetailsModule.load().then((mod) => mount(mod.GroupDetails));
		};
		showWaitingInTitle(
			controller.agentsWaitingOnMe() + offersWaitingOn(surfaces?.state.automations ?? [], controller.userId),
		);
		if (!rail.hidden) {
			try {
				renderRail(rail, controller, {
					...context,
					agentActions: { ...agentActions, ...groupActions, ...workspaceActions },
					openAgentCard,
					openGroupCard,
					hideInterfacePage: (page, hidden) =>
						(interfacePages?.hide(page, hidden) ?? Promise.resolve()).then(() => {
							if (controller.ownSidebar()) {
								controller.store.set({ sidebarReset: undefined });
								void controller.refreshSidebar();
							}
						}),
					refreshInterfacePages: () => void interfacePages?.refresh(),
					searchFolder: () => {
						const role = controller.store.get().team?.role;
						const current = () => {
							if (
								disposed ||
								company !== controller ||
								auth.userId !== controller.userId ||
								controller.store.get().accessLost
							)
								throw new Error(t("Company access changed."));
						};
						current();
						if (!role) throw new Error(t("Company access changed."));
						return new WebCompanyFiles(
							cloud,
							controller.profile,
							controller.userId,
							role,
							controller.signal,
							current,
						).folder();
					},
					openInFiles,
					searchBlocked: () => Boolean(settings || feedback || friendsWindow),
				});
			} catch (error) {
				console.error("rail render failed:", error);
			}
		}
		syncAppCardObserver();
		decorateAppCards();
		if (navigationFocus) {
			const target =
				navigationFocus === "rail"
					? rail.querySelector<HTMLElement>(".rail-toolbar .rail-company")
					: (frame.querySelector<HTMLButtonElement>(".main .mobile-navigation-toggle:not([hidden])") ??
						topbar.querySelector<HTMLButtonElement>(".mobile-navigation-toggle"));
			target?.focus();
			navigationFocus = undefined;
		}
		const state = controller.store.get();
		if (state.accessLost) {
			syncAppCardObserver(undefined);
			disposeCompanyViews();
			closeSettings(false);
			navigationOpen = false;
			navigationFocus = undefined;
			syncNavigation();
			frame.classList.remove("navigation-open");
			replace(
				main,
				h(
					"section",
					{ class: "page" },
					notice("danger", t("Your access to this company was revoked.")),
					h("a", { href: "#/" }, t("Back to companies")),
				),
			);
			return;
		}
		if (notices && !state.team?.capabilities.read) {
			notices.dispose();
			notices = undefined;
		}
		if (!notices && state.team?.capabilities.read) {
			const noticeAccess = () => {
				const selected = currentRoute();
				if (
					disposed ||
					company !== controller ||
					auth.userId !== controller.userId ||
					controller.store.get().accessLost ||
					!controller.store.get().team?.capabilities.read ||
					selected.name !== "company" ||
					selected.profileId !== controller.profile.profileId
				)
					throw new Error(t("Company notification access changed."));
			};
			const client = createWebMemberNotifications(
				cloud,
				controller.profile.profileId,
				controller.userId,
				controller.signal,
				noticeAccess,
			);
			const native = createWebNativeSubscription(
				cloud,
				controller.profile.profileId,
				controller.userId,
				controller.signal,
				noticeAccess,
			);
			const plan =
				native.setWorkWhileAway && native.recordRoutineOffer && native.chatGptPlanAvailable
					? {
							native: {
								listConnections: native.listConnections,
								setWorkWhileAway: native.setWorkWhileAway,
								recordRoutineOffer: native.recordRoutineOffer,
								chatGptPlanAvailable: native.chatGptPlanAvailable,
							},
							routines: createWebRoutines(cloud, controller.profile, controller.signal, noticeAccess, () =>
								memberFolder(noticeAccess, t("Company notification access changed.")),
							),
							memberId: controller.userId,
							canManage: () => controller.store.get().team?.capabilities.authorize === true,
						}
					: undefined;
			const createdNotices = new ExecutionNotices(
				client,
				controller.signal,
				() => (settings ? settings.focus() : main.focus({ preventScroll: true })),
				plan,
				(staffAgentId) => controller.store.get().staff.find((agent) => agent.id === staffAgentId)?.displayName,
				(userId) => controller.store.get().team?.members.find((member) => member.userId === userId)?.displayName,
				(count) => {
					if (disposed || notices !== createdNotices || count === shownAccountAlerts) return;
					shownAccountAlerts = count;
					render();
				},
				() => openSettings("ai-subscriptions"),
				() => controller.store.get().team?.capabilities.write === true,
				(item) => loginLine?.covers(item) === true,
			);
			notices = createdNotices;
			executionNotices.append(createdNotices.el);
		}
		if (interfaceFolder && !state.team?.capabilities.read) {
			interfacePages?.dispose();
			interfacePages = undefined;
			companyDatabases?.dispose();
			companyDatabases = undefined;
			controller.store.set({ interfacePages: undefined, companyData: undefined });
			interfaceFolder.dispose();
			interfaceFolder = undefined;
			void surfaceFolderHints?.close();
			surfaceFolderHints = undefined;
			companyApps?.dispose();
			companyApps = undefined;
			agentNotes?.dispose();
			agentNotes = undefined;
			controller.store.set({ agentNotes: undefined });
		}
		if (!interfaceFolder && state.team?.capabilities.read) {
			const folderCurrent = () => {
				const now = controller.store.get();
				if (
					disposed ||
					company !== controller ||
					auth.userId !== controller.userId ||
					now.accessLost ||
					!now.team?.capabilities.read
				)
					throw new Error(t("Company access changed."));
			};
			const files = new WebCompanyFiles(
				cloud,
				controller.profile,
				controller.userId,
				state.team.role,
				controller.signal,
				folderCurrent,
			);
			const hints = sharedFolderHints(files);
			surfaceFolderHints = hints(() => {
				surfacesOf(controller)?.onFolderHint();
			});
			const shared = {
				signal: files.signal,
				current: () => files.current(),
				folder: () => files.folder(),
				folderHints: hints,
			};
			const reader = new CompanyInterfaceFolder(shared, (folder) => {
				if (interfaceFolder !== reader) return;
				controller.store.set({ interfaceFolder: folder });
			});
			const databases = cloud.config.memberCompanyGatewayUrl
				? new CompanyDatabases(
						() => {
							const client = files.data();
							if (!client) throw new Error(t("Company access changed."));
							return client;
						},
						(described) => {
							if (companyDatabases === databases) {
								controller.store.set({ companyData: described });
								if (surfaceView?.company === controller) surfaceView.view.update();
							}
						},
						controller.signal,
					)
				: undefined;
			companyDatabases = databases;
			const pages = new CompanyInterfacePages(
				interfacePageCalls(cloud, controller.profile.environmentId),
				(next) => {
					if (interfacePages !== pages) return;
					controller.store.set({ interfacePages: next });
					reader.read(pagesOn(next));
					if (next?.pages.some((page) => page.page === DATA_PAGE)) databases?.open();
				},
				controller.signal,
			);
			interfacePages = pages;
			interfaceFolder = reader;
			pages.open();
			void reader.open();
			const apps = new CompanyApps(
				shared,
				(next) => {
					if (companyApps !== apps) return;
					controller.store.set({ apps: next });
					syncAppCardObserver();
					decorateAppCards();
					controller.refreshAppIcons();
				},
				(groups) => {
					if (companyApps !== apps) return;
					controller.store.set({ appGroups: groups });
				},
				// WHY: Skip 24 MiB legacy app prefetch on boot while the surface rail hides the legacy apps drawer.
				() => !rail.classList.contains("has-surface-rail"),
			);
			companyApps = apps;
			controller.appIconReader = (app) => apps.icons(app);
			controller.appIconAccounts = createWebNativeSubscription(
				cloud,
				controller.profile.profileId,
				controller.userId,
				controller.signal,
				companyCurrent,
			);
			apps.onRead(() => controller.refreshAppIcons());
			const routines = createWebRoutines(cloud, controller.profile, files.signal, folderCurrent, () =>
				files.folder(),
			);
			const notes = new AgentNotes(
				{
					agents: () =>
						controller.store
							.get()
							.staff.filter((agent) => agent.employmentStatus === "active")
							.map((agent) => agent.id),
					listRoutines: () => routines.list(),
					signal: files.signal,
				},
				(next) => {
					if (agentNotes === notes) controller.store.set({ agentNotes: next });
				},
			);
			agentNotes = notes;
			const notesFocusSignal = companyActiveAbort
				? AbortSignal.any([files.signal, companyActiveAbort.signal])
				: files.signal;
			window.addEventListener("focus", () => notes.changed(), { signal: notesFocusSignal });
			apps.onChange(() => notes.changed());
			apps.open();
			notes.open();
		}
		agentNotes?.agentsChanged();
		if (sitesRead !== controller && state.team?.capabilities.read) {
			sitesRead = controller;
			const activeSignal = companyActiveAbort
				? AbortSignal.any([controller.signal, companyActiveAbort.signal])
				: controller.signal;
			const sites = createWebSites(cloud, controller.profile);
			let sitesInFlight = false;
			let sitesPending = false;
			const readSites = () => {
				if (activeSignal.aborted || company !== controller) return;
				if (sitesInFlight) {
					sitesPending = true;
					return;
				}
				sitesInFlight = true;
				void sites
					.list(activeSignal)
					.then(
						async (list) => {
							if (activeSignal.aborted) return;
							const prevList = controller.store.get().siteList;
							if (prevList === undefined || !deepEqual(prevList, list)) controller.store.set(sitesListed(list));
							if (controller.store.get().siteListUnread) controller.store.set({ siteListUnread: false });
							// WHY: ask for taken-down sites only while a live files site exists; keep the last set on failure.
							if (list.some((site) => site.kind === "files" && site.state === "live")) {
								try {
									const access = await sites.access(activeSignal);
									if (activeSignal.aborted) return;
									const nextTaken = new Set(access.takenDown.keys());
									const prevTaken = controller.store.get().sitesTakenDown;
									if (
										!prevTaken ||
										prevTaken.size !== nextTaken.size ||
										[...nextTaken].some((slug) => !prevTaken.has(slug))
									)
										controller.store.set({ sitesTakenDown: nextTaken });
								} catch {
									if (activeSignal.aborted) return;
								}
								const notePublic = startPublicRead(controller.store);
								let hosting: CompanySiteHostingState | undefined;
								try {
									hosting = await createWebSiteHosting(cloud, controller.profile).read(activeSignal);
								} catch {
									hosting = undefined;
								}
								if (!activeSignal.aborted) notePublic(hosting);
							}
						},
						() => {
							if (activeSignal.aborted) return;
							controller.store.set({
								siteListUnread: true,
								...(controller.store.get().siteList === undefined ? { siteList: [] } : {}),
							});
						},
					)
					.finally(() => {
						sitesInFlight = false;
						if (sitesPending && !activeSignal.aborted && company === controller) {
							sitesPending = false;
							readSites();
						}
					});
			};
			readSites();
			window.addEventListener("focus", readSites, { signal: activeSignal });
			sitesOncePublished = readSitesOncePublished(readSites);
		} else if (state.team && !state.team.capabilities.read && state.siteList === undefined)
			controller.store.set({ siteList: [], siteListUnread: true });
		if (sitesRead === controller)
			sitesOncePublished?.(controller.store.get(), surfacesOf(controller)?.state.surfaces ?? []);
		if (releasesRead !== controller && state.team?.capabilities.read) {
			releasesRead = controller;
			const activeSignal = companyActiveAbort
				? AbortSignal.any([controller.signal, companyActiveAbort.signal])
				: controller.signal;
			const releases = companyReleases(controller).shared;
			let releasesInFlight = false;
			let releasesPending = false;
			const readReleases = () => {
				if (activeSignal.aborted || company !== controller) return;
				if (releasesInFlight) {
					releasesPending = true;
					return;
				}
				releasesInFlight = true;
				void releases
					.list(activeSignal)
					.then(
						(read) => {
							if (!activeSignal.aborted) showReleases(controller, read);
						},
						(error: unknown) => {
							if (!activeSignal.aborted && error instanceof CloudRpcError && (error.missing || error.denied)) {
								if (controller.store.get().whatsNew !== undefined)
									controller.store.set({ whatsNew: undefined });
							}
						},
					)
					.finally(() => {
						releasesInFlight = false;
						if (releasesPending && !activeSignal.aborted && company === controller) {
							releasesPending = false;
							readReleases();
						}
					});
			};
			readReleases();
			window.addEventListener("focus", readReleases, { signal: activeSignal });
		}
		if (mail && !state.team?.capabilities.read) {
			mail.dispose();
			mail = undefined;
		}
		if (!mail && state.team?.capabilities.read) {
			const accounts = createWebNativeSubscription(
				cloud,
				controller.profile.profileId,
				controller.userId,
				controller.signal,
				() => {
					const now = controller.store.get();
					if (
						disposed ||
						company !== controller ||
						auth.userId !== controller.userId ||
						now.accessLost ||
						!now.team?.capabilities.read
					)
						throw new Error(t("Company access changed."));
				},
			);
			const mailFolder = (signal: AbortSignal) => {
				const current = () => {
					const now = controller.store.get();
					if (disposed || company !== controller || auth.userId !== controller.userId || now.accessLost)
						throw new Error(t("Company access changed."));
				};
				current();
				const role = controller.store.get().team?.role;
				if (!role) throw new Error(t("Company access changed."));
				return new WebCompanyFiles(cloud, controller.profile, controller.userId, role, signal, current).folder();
			};
			const reader = new CompanyMail(
				controller,
				cloud,
				accounts,
				(read) => {
					if (mail === reader) controller.store.set({ mail: read });
				},
				mailFolder,
			);
			mail = reader;
			void reader.open();
		}
		if (route.section !== "chat") {
			conversation?.dispose();
			conversation = undefined;
			controller.setOpenSession(undefined);
		}
		if (route.section !== "member") {
			memberChat?.view.dispose();
			memberChat = undefined;
		}
		controller.setOpenPlace(
			route.section === "surface" && route.id
				? `surface:${route.id.toLowerCase()}`
				: route.section === "interface" && route.id
					? `page:${route.id}`
					: route.section === "app" && route.id
						? `app:${route.id}`
						: route.section === "staff" && route.id
							? `agent:${route.id.toLowerCase()}`
							: route.section === "site" && route.id
								? `site:${route.id}`
								: route.section === "concepts" || route.section === "whats-new"
									? route.section
									: COMPANY_PRESENCE_PLACE,
		);
		if (route.section !== "chat" && route.section !== "staff") agentPage = undefined;
		if (route.section === "chat") appReturn = routeHash(route);
		if (route.section === "app" || route.section === "concepts") companyApps?.warmIfNeeded();
		if (route.section !== "app" || (appPage && !sameTarget(appPage.target, { kind: "app", name: route.id ?? "" }))) {
			appPage?.dispose();
			appPage = undefined;
		}
		if (route.section !== "concepts") {
			conceptsView?.dispose();
			conceptsView = undefined;
		}
		if (route.section !== "home" || companyHome?.company !== controller) closeCompanyHome();
		if (
			(route.section !== "thread" && route.section !== "session") ||
			threadPage?.company !== controller ||
			threadPage.id !== `${route.section}:${route.id}`
		)
			closeThreadPage();
		if (route.section !== "thread" || route.id !== "new" || newThread?.company !== controller) newThread = undefined;
		if (route.section !== "letters" && lettersPage) {
			lettersPage.view.dispose();
			lettersPage.view.el.remove();
			lettersPage = undefined;
		}
		if (route.section !== "thing" || thingPage?.company !== controller || thingPage.view.slug !== route.id)
			closeThingPage();
		if (route.section !== "site" || siteView?.company !== controller || siteView.slug !== route.id) {
			siteView?.view.dispose();
			siteView = undefined;
		}
		if (route.section !== "whats-new" || whatsNewPage?.company !== controller) {
			whatsNewPage?.view.dispose();
			whatsNewPage = undefined;
		}
		if (route.section !== "new-program" || newProgramPage?.company !== controller) {
			newProgramPage?.view.dispose();
			newProgramPage = undefined;
		}
		if (route.section !== "surface" || surfaceView?.company !== controller || surfaceView.view.slug !== route.id) {
			if (surfaceView) {
				if (surfaceView.company === controller && !state.accessLost && !disposed) {
					// WHY: Keep recently visited surfaces warm so switching back paints instantly without skeleton flash.
					surfaceView.view.park();
					const key = `${controller.profile.profileId}:${surfaceView.view.slug}`;
					warmSurfaces.delete(key);
					warmSurfaces.set(key, surfaceView.view);
					while (warmSurfaces.size > WARM_SURFACES_MAX) {
						const oldestKey = warmSurfaces.keys().next().value;
						if (!oldestKey) break;
						const evicted = warmSurfaces.get(oldestKey);
						warmSurfaces.delete(oldestKey);
						if (evicted) deferSurfaceDisposal(evicted);
					}
				} else {
					deferSurfaceDisposal(surfaceView.view);
				}
			}
			surfaceView = undefined;
		}
		if (route.section !== "new") {
			newConversation?.dispose();
			newConversation = undefined;
		}
		if (route.section !== "interface") interfaceViewModule.get()?.disposeInterface(main);
		const interfaceWrites = (): InterfaceWrites => ({
			mailManage: () => {
				const environment = {
					profileId: controller.profile.profileId,
					environmentId: controller.profile.environmentId,
				};
				const keys = createDigitalPostKeys(cloud, environment);
				const connectors = createWebConnectors(cloud, controller.profile);
				const accounts = createWebNativeSubscription(
					cloud,
					controller.profile.profileId,
					controller.userId,
					controller.signal,
					companyCurrent,
				);
				return {
					hooks: createWebEventHooks(cloud, environment),
					digitalPost: {
						read: () => readDigitalPost(cloud, environment.environmentId),
						save: (apiKey, existingSecretId, abort) => keys.save(apiKey, existingSecretId, abort),
						disconnect: (secretId, abort) => keys.disconnect(secretId, abort),
					},
					routines: createWebRoutines(cloud, controller.profile, controller.signal, companyCurrent, () =>
						memberFolder(companyCurrent, t("Company access changed.")),
					),
					accounts: (signal) => accounts.listConnections(signal),
					google: {
						begin: (signal, mailboxId) => connectors.beginMailboxSignIn(signal, mailboxId),
						finish: (outcome, signal) => connectors.finishSignIn(outcome, signal),
						pause: (mailboxId, paused, signal) => pauseGoogleMailbox(cloud, mailboxId, paused, signal),
						existing: async (signal) => reusableGoogleMailAccounts(await connectors.list(signal)),
						connectExisting: (secretId, signal) =>
							connectExistingGoogleMailbox(cloud, environment.environmentId, secretId, signal),
						go: (url) => location.assign(url),
					},
				};
			},
			bankConnection: () => createWebConnectors(cloud, controller.profile),
			data: () => companyDatabases,
			dataAsk: (agentId, note) => {
				let accounts = askAccounts.get(controller);
				if (!accounts) {
					accounts = createWebNativeSubscription(
						cloud,
						controller.profile.profileId,
						controller.userId,
						controller.signal,
						companyCurrent,
					);
					askAccounts.set(controller, accounts);
				}
				return tellAgent(controller, accounts, agentId, note);
			},
		});
		const liveWebsite = (slug: string) =>
			controller.store
				.get()
				.siteList?.find((site) => site.slug === slug && site.kind === "files" && site.state === "live");
		const loadStudioFiles = async (
			surface: SurfaceSummary,
			signal: AbortSignal,
		): Promise<Readonly<Record<string, string>>> => {
			const roots = surfaceFolderRoots(surface);
			const team = controller.store.get().team;
			if (!roots.length || !team) return {};
			const readSignal = AbortSignal.any([controller.signal, signal]);
			const folder = new WebCompanyFiles(
				cloud,
				controller.profile,
				controller.userId,
				team.role,
				readSignal,
				companyCurrent,
				team.capabilities.write,
			).folder();
			return (await readSurfaceFolderFiles(folder, roots, readSignal)).files;
		};
		const surfaceMount = (surface: SurfaceSummary, signal: AbortSignal): SurfaceMount | undefined => {
			if (surface.archetype === "live_build" && surface.siteSlug) {
				const slug = surface.siteSlug;
				const website = () => liveWebsite(slug);
				if (!website()) return undefined;
				const loadedSite = siteViewModule.get();
				if (!loadedSite) {
					void siteViewModule.load().then(() => {
						if (!disposed && !signal.aborted) render();
					});
					return undefined;
				}
				const sites = createWebSites(cloud, controller.profile);
				const view = new loadedSite.SiteView(
					{
						site: website,
						pass: (site, passSignal) => sites.memberPass(site, passSignal),
						timeZone: () => controller.store.get().team?.timeZone,
						siteAlone: true,
					},
					slug,
					AbortSignal.any([controller.signal, signal]),
				);
				let wasPublishing = surface.publishStatus === "publishing";
				let lastUnpublished = surface.unpublishedChangeCount;
				let lastHeadSha = surface.liveHeadSha ?? null;
				return {
					el: h("div", { class: "surface-site is-alone" }, view.el),
					update: () => {
						view.update();
						const latest = surfacesOf(controller)?.state.surfaces.find((item) => item.id === surface.id);
						if (!latest) return;
						const nowPublishing = latest.publishStatus === "publishing";
						const nextHeadSha = latest.liveHeadSha ?? null;
						const publishFinished =
							(wasPublishing && !nowPublishing && latest.publishStatus !== "failed") ||
							(!wasPublishing && !nowPublishing && lastUnpublished > 0 && latest.unpublishedChangeCount === 0) ||
							(!nowPublishing &&
								latest.publishStatus !== "failed" &&
								nextHeadSha !== null &&
								lastHeadSha !== null &&
								nextHeadSha !== lastHeadSha);
						wasPublishing = nowPublishing;
						lastUnpublished = latest.unpublishedChangeCount;
						if (!nowPublishing && latest.publishStatus !== "failed") lastHeadSha = nextHeadSha;
						if (publishFinished) view.reload();
					},
					park: () => view.park(),
					activate: () => view.activate(),
					dispose: () => view.dispose(),
				};
			}
			if (surface.archetype !== "ops") return undefined;
			const page =
				surface.slug === "inbox" || surface.icon === "mail"
					? "mailbox"
					: surface.slug === "money" || surface.icon === "coin" || surface.icon === "bank"
						? "bank"
						: surface.slug === "data" || surface.icon === "database"
							? "data"
							: undefined;
			if (page) {
				const el = h("div", { class: "surface-ops" });
				let closed = false;
				const update = () => {
					if (closed) return;
					const mod = interfaceViewModule.get();
					if (!mod) {
						void interfaceViewModule.load().then(() => {
							if (!closed && !disposed && !signal.aborted) update();
						});
						return;
					}
					mod.renderInterface(el, controller, page, writesUnderSurfaceBar(interfaceWrites()));
				};
				return {
					el,
					update,
					dispose: () => {
						closed = true;
						interfaceViewModule.get()?.disposeInterface(el);
						el.replaceChildren();
					},
				};
			}
			if (!controller.store.get().team) return undefined;
			const el = h("div", { class: "surface-files" });
			let shown: { browser: CompanyFolderBrowser; stop: AbortController; authority: string } | undefined;
			let closedFiles = false;
			const close = () => {
				closedFiles = true;
				if (!shown) return;
				if (filesShown?.browser === shown.browser) filesShown = undefined;
				shown.stop.abort();
				shown.browser.dispose();
				shown = undefined;
			};
			const draw = () => {
				if (closedFiles) return;
				const team = controller.store.get().team;
				const authority =
					team && !controller.store.get().accessLost
						? JSON.stringify([team.role, team.capabilities.read, team.capabilities.write])
						: "";
				if (shown?.authority === authority) {
					if (filesPending?.owner === controller) {
						shown.browser.reveal(filesPending.path);
						filesPending = undefined;
					}
					return;
				}
				if (shown) {
					if (filesShown?.browser === shown.browser) filesShown = undefined;
					shown.stop.abort();
					shown.browser.dispose();
					shown = undefined;
				}
				el.replaceChildren();
				if (!team || !authority) return;
				const folderMod = companyFolderModule.get();
				if (!folderMod) {
					void companyFolderModule.load().then(() => {
						if (!closedFiles && !disposed && !signal.aborted) draw();
					});
					return;
				}
				const stop = new AbortController();
				const browser = new folderMod.CompanyFolderBrowser(
					el,
					new WebCompanyFiles(
						cloud,
						controller.profile,
						controller.userId,
						team.role,
						AbortSignal.any([controller.signal, signal, stop.signal]),
						companyCurrent,
						team.capabilities.write,
					),
					() => ({
						me: controller.userId,
						members: controller.store.get().team?.members ?? [],
						staff: controller.store.get().staff,
					}),
					{
						usage: () => api.getCompanyFile(controller.profile.environmentId),
						listingCache: folderListingCacheFor(controller, authority),
					},
				);
				shown = { browser, stop, authority };
				filesShown = { owner: controller, browser };
				if (filesPending?.owner === controller) browser.reveal(filesPending.path);
				void browser.open().then(
					() => {
						if (filesPending?.owner === controller) filesPending = undefined;
					},
					() => undefined,
				);
			};
			draw();
			return { el, update: draw, activate: () => shown?.browser.refreshUsage(), dispose: close };
		};
		const conversationStarter = () => {
			const current = captureRoute();
			const check = () => {
				if (!current() || company !== controller || controller.store.get().accessLost)
					throw new Error(t("Conversation access changed."));
			};
			return createConversationStarter({
				company: controller,
				native: createWebNativeSubscription(
					cloud,
					controller.profile.profileId,
					controller.userId,
					controller.signal,
					check,
				),
				conversationDefault: async (signal) =>
					(
						await createWebDefaultModels(
							cloud,
							controller.profile.profileId,
							controller.userId,
							controller.signal,
							check,
						).read(signal)
					).conversationModel,
				current: check,
				folder: (signal) => {
					check();
					const team = controller.store.get().team;
					if (!team?.capabilities.authorize) throw new Error(t("Only an owner or admin can create a group chat."));
					return new WebCompanyFiles(cloud, controller.profile, controller.userId, team.role, signal, () => {
						check();
						if (!controller.store.get().team?.capabilities.authorize)
							throw new Error(t("Group chat creation access changed."));
					}).folder();
				},
				send: async (sessionId, text, signal) => {
					check();
					const attempt = { sessionId };
					startingSession = attempt;
					try {
						return await controller.sendPrompt(sessionId, text, signal);
					} finally {
						if (startingSession === attempt) startingSession = undefined;
					}
				},
			});
		};
		switch (route.section) {
			case "new": {
				if (!newConversation) {
					const startConversation = conversationStarter();
					const loadedNewConversation = newConversationModule.get();
					if (!loadedNewConversation) {
						showThreadSkeleton(t("Opening conversation"));
						void newConversationModule.load().then(() => {
							if (!disposed) render();
						});
						return;
					}
					newConversation = new loadedNewConversation.NewConversationView(
						controller,
						{ ...agentActions, startConversation, ...workspaceActions },
						() => navigate({ name: "company", profileId: controller.profile.profileId, section: "home" }),
						() => setNavigationOpen(!navigationOpen),
					);
					replace(main, newConversation.el);
					if (!frame.inert) newConversation.focus();
				}
				newConversation.setNavigationOpen(navigationOpen);
				return;
			}
			case "letters": {
				const { profileId } = controller.profile;
				if (companySessionsOf(controller)?.state.view?.day.lettersOpen === false) {
					navigate({ name: "company", profileId, section: "home" }, true);
					return;
				}
				lettersPage ??= {
					company: controller,
					view: new LettersPage({
						read: (signal) => readLetters(cloud, profileId, { hours: LETTERS_HOURS }, signal),
						answerAt: (sessionId) => sessionHash(profileId, sessionId),
						answer: (letter, yes) => answerLetter(controller, letter, yes),
						correct: (letter, sendId, subject, text) => correctLetter(cloud, letter, sendId, subject, text),
						retry: (letter, sendId, retry) => retryLetter(cloud, letter, sendId, retry),
						askFirst: (on) => askBeforeLetters(cloud, profileId, on),
						mine: (name) => isOwnName(controller, name),
						mailbox: () => mailboxHref(controller),
						changed: () => void companySessionsOf(controller)?.refresh(),
						navigation: { open: () => navigationOpen, toggle: () => setNavigationOpen(!navigationOpen) },
					}),
				};
				if (lettersPage.view.el.parentElement !== main) {
					replace(main, lettersPage.view.el);
					lettersPage.view.show(route.id);
				} else lettersPage.view.update();
				return;
			}
			case "agreement":
			case "home": {
				if (state.team === undefined && !state.error) {
					showThreadSkeleton(t("Opening company"));
					return;
				}
				if (companySessionsOf(controller)?.state.missing) {
					closeCompanyHome();
					openWithoutSessions(controller);
					return;
				}
				if (!companyHome) {
					const startConversation = conversationStarter();
					const sites = createWebSites(cloud, controller.profile);
					const companySite = (thing: CompanyThing) =>
						controller.store
							.get()
							.siteList?.find(
								(site) => site.id === thing.site?.id && site.kind === "files" && site.state === "live",
							);
					companyHome = {
						company: controller,
						view: new CompanyHome(controller, {
							companyName: companyDisplayName(controller.profile.profileName),
							send: async (text, signal) => {
								const cofounderId = controller.cofounderId();
								if (!cofounderId) throw new Error(t("This company has no staff conversations yet."));
								return startConversation([cofounderId], text, signal);
							},
							pictured: (thing) => companySite(thing) !== undefined,
							picture: (thing, shown, signal) =>
								sitePicture(
									{
										site: () => companySite(thing),
										pass: (site, opening) => sites.memberPass(site, opening),
										load: () => siteViewModule.load(),
										shown,
									},
									thing.site?.slug ?? thing.slug,
									signal,
								),
							openLogins: () => openSettings("ai-subscriptions"),
							...(surfaces && state.team?.capabilities.write
								? { newInterface: () => openNewInterface(controller) }
								: {}),
							answerAgreement: async (agreement, answer, says) =>
								agreementsOf(controller)
									?.answer(agreement.agreementId, agreement.version, answer, says)
									.finally(() => void companySessionsOf(controller)?.refresh()),
							turnCheckInOn: () => {
								const checkIn = companySessionsOf(controller)?.state.view?.checkIn;
								const surfaces = surfacesOf(controller);
								if (checkIn && surfaces)
									void toggleAutomation(controller, surfaces, checkIn.id, true).then(() =>
										companySessionsOf(controller)?.refresh(),
									);
							},
						}),
					};
				}
				if (route.section === "agreement" && shownAgreement !== route.id) companyHome.view.showAgreement(route.id);
				shownAgreement = route.section === "agreement" ? route.id : undefined;
				companyHome.view.update();
				placeLoginLine();
				if (companyHome.view.el.parentElement !== main) replace(main, companyHome.view.el);
				return;
			}
			case "chat": {
				if (!conversation || conversation.sessionId !== route.id) {
					conversation?.dispose();
					const checkConversationAccess = (sessionId = route.id) => {
						const selected = currentRoute(),
							state = controller.store.get();
						const session = state.sessions.find((item) => item.sessionId === sessionId);
						if (
							disposed ||
							company !== controller ||
							auth.userId !== controller.userId ||
							state.accessLost ||
							!state.team?.capabilities.read ||
							!session ||
							session.profileId !== controller.profile.profileId ||
							session.environmentId !== controller.profile.environmentId ||
							selected.name !== "company" ||
							selected.profileId !== controller.profile.profileId ||
							selected.section !== "chat" ||
							selected.id !== sessionId
						)
							throw new Error(t("Conversation access changed."));
					};
					conversation = new ConversationView(
						controller,
						route.id ?? "",
						{
							sendMessage: (id, text, signal) => controller.sendPrompt(id, text, signal),
							skills: async (agentId) => {
								checkConversationAccess();
								const lists = skillLists.get(controller) ?? new SkillLists();
								skillLists.set(controller, lists);
								const current = () => {
									const state = controller.store.get();
									if (
										disposed ||
										company !== controller ||
										auth.userId !== controller.userId ||
										state.accessLost ||
										!state.team?.capabilities.read
									)
										throw new Error(t("Conversation access changed."));
								};
								return lists.get(agentId, async () => {
									current();
									const role = controller.store.get().team?.role;
									if (!role) throw new Error(t("Conversation access changed."));
									const folder = new WebCompanyFiles(
										cloud,
										controller.profile,
										controller.userId,
										role,
										controller.signal,
										current,
									).folder();
									return loadSkillSuggestions(folder, agentId, controller.signal);
								});
							},
							sessionModel: createWebSessionModel(
								cloud,
								controller.userId,
								controller.signal,
								checkConversationAccess,
							),
							updateGroup: createGroupUpdater({
								company: controller,
								current: checkConversationAccess,
								folder: (signal) => {
									checkConversationAccess();
									const team = controller.store.get().team;
									if (!team?.capabilities.authorize)
										throw new Error(t("Only an owner or admin can edit group chats."));
									return new WebCompanyFiles(
										cloud,
										controller.profile,
										controller.userId,
										team.role,
										signal,
										() => {
											checkConversationAccess();
											if (!controller.store.get().team?.capabilities.authorize)
												throw new Error(t("Group chat editing access changed."));
										},
									).folder();
								},
							}),
							nativeSubscription: createWebNativeSubscription(
								cloud,
								controller.profile.profileId,
								controller.userId,
								controller.signal,
								checkConversationAccess,
							),
							runControl: createWebSessionRunControl(
								cloud,
								controller.userId,
								controller.signal,
								checkConversationAccess,
							),
							previewAttachment: async (messageId, index, viewSignal) =>
								await withAbortScopes([controller.signal, viewSignal], async (signal) => {
									const check = () => {
										signal.throwIfAborted();
										const selected = currentRoute(),
											state = controller.store.get();
										const session = state.sessions.find((item) => item.sessionId === route.id);
										if (
											disposed ||
											company !== controller ||
											auth.userId !== controller.userId ||
											state.accessLost ||
											!state.team?.capabilities.read ||
											!session ||
											session.profileId !== controller.profile.profileId ||
											session.environmentId !== controller.profile.environmentId ||
											selected.name !== "company" ||
											selected.profileId !== controller.profile.profileId ||
											selected.section !== "chat" ||
											selected.id !== route.id
										)
											throw new Error(t("Attachment access changed."));
									};
									check();
									const message = controller
										.conversation(route.id!)
										.get()
										.projection.items.find((item) => item.id === messageId);
									const ref =
										message?.kind === "member" &&
										!message.pending &&
										Number.isSafeInteger(index) &&
										index >= 0
											? message.attachments?.[index]?.reference
											: undefined;
									if (!ref) throw new Error(t("This attachment is not available for preview."));
									const bytes = await createWebSessionAttachments(
										cloud,
										controller.userId,
										signal,
										check,
									).read(route.id!, messageId, ref, signal);
									check();
									return new Blob([new Uint8Array(bytes)], { type: ref.mediaType });
								}),
							routines: createWebRoutines(
								cloud,
								controller.profile,
								controller.signal,
								checkConversationAccess,
								() => memberFolder(() => checkConversationAccess(), t("Conversation access changed.")),
							),
							eventHooks: createWebEventHooks(cloud, controller.profile),
							folderImage: cardImage,
							folderApp: cardApp,
							decisions: questionsHost(),
							codeReleases: releaseDesk(true),
							companySites: { client: createWebSites(cloud, controller.profile), canManage: managesSites },
							messageErases: {
								request: (sessionId, eventId, signal) =>
									messageErases(() => checkConversationAccess(sessionId)).request(sessionId, eventId, signal),
								status: (erase, signal) =>
									messageErases(() => checkConversationAccess(erase.sessionId)).status(erase, signal),
							},
							...agentActions,
							...workspaceActions,
							computerPanels,
						},
						() => setNavigationOpen(!navigationOpen),
					);
					replace(main, conversation.el);
					syncAppCardObserver(conversation.el);
					decorateAppCards([conversation.el]);
					if (!frame.inert) conversation.focus();
				} else {
					if (!main.contains(conversation.el)) replace(main, conversation.el);
					conversation.update();
					syncAppCardObserver(conversation.el);
				}
				conversation.setNavigationOpen(navigationOpen);
				if (
					agentPage &&
					(Date.now() > agentPage.until || conversation.show(agentPage.agentId, agentPage.page, true))
				)
					agentPage = undefined;
				return;
			}
			case "member": {
				const userId = route.id?.toLowerCase() ?? "";
				if (!UUID_PATTERN.test(userId) || userId === controller.userId) {
					navigate({ name: "company", profileId: controller.profile.profileId, section: "home" }, true);
					return;
				}
				if (!state.team) {
					showThreadSkeleton(t("Opening company"));
					return;
				}
				if (memberChat?.view.userId !== userId || memberChat.company !== controller) {
					const loadedMemberChat = memberChatModule.get();
					if (!loadedMemberChat) {
						showThreadSkeleton(t("Opening company"));
						void memberChatModule.load().then(() => {
							if (!disposed) render();
						});
						return;
					}
					memberChat?.view.dispose();
					memberChat = {
						view: new loadedMemberChat.MemberChatView(controller, userId, () =>
							setNavigationOpen(!navigationOpen),
						),
						company: controller,
					};
					replace(main, memberChat.view.el);
					if (!frame.inert) memberChat.view.focus();
				} else {
					if (!main.contains(memberChat.view.el)) replace(main, memberChat.view.el);
					memberChat.view.update();
				}
				memberChat.view.setNavigationOpen(navigationOpen);
				return;
			}
			case "app": {
				if (route.id && isConcept(controller, route.id)) {
					navigate(
						{ name: "company", profileId: controller.profile.profileId, section: "concepts", id: route.id },
						true,
					);
					return;
				}
				if (appPage && main.contains(appPage.el)) return;
				const home = `#/c/${controller.profile.profileId}`;
				if (state.loading) {
					if (!main.querySelector(":scope > .page > .skeleton-page"))
						replace(main, h("section", { class: "page" }, pageSkeleton(t("Opening company"))));
					return;
				}
				if (!companyApps) {
					replace(
						main,
						h(
							"section",
							{ class: "page" },
							notice("danger", t("This can't be opened right now.")),
							h("a", { href: home }, t("Back to the company")),
						),
					);
					return;
				}
				appPage?.dispose();
				appPage = new AppPanel(
					panelHost(),
					{ kind: "app", name: route.id ?? "" },
					{
						kind: "page",
						back: appReturn
							? { href: appReturn, label: t("Back to the conversation") }
							: { href: home, label: t("Back to the company") },
					},
				);
				replace(main, appPage.el);
				syncAppCardObserver(appPage.el);
				decorateAppCards([appPage.el]);
				if (!frame.inert) appPage.focus();
				return;
			}
			case "concepts": {
				const home = `#/c/${controller.profile.profileId}`;
				if (state.loading) {
					if (!main.querySelector(":scope > .page > .skeleton-page"))
						replace(main, h("section", { class: "page" }, pageSkeleton(t("Opening company"))));
					return;
				}
				if (!companyApps) {
					replace(
						main,
						h(
							"section",
							{ class: "page" },
							notice("danger", t("This can't be opened right now.")),
							h("a", { href: home }, t("Back to the company")),
						),
					);
					return;
				}
				const named = route.id ? (state.apps ?? []).find((app) => app.name === route.id) : undefined;
				if (route.id && named?.manifest && !named.manifest.concept) {
					navigate(
						{ name: "company", profileId: controller.profile.profileId, section: "app", id: route.id },
						true,
					);
					return;
				}
				if (conceptsView && main.contains(conceptsView.el)) {
					conceptsView.update(state.apps ?? [], route.id);
					return;
				}
				const loadedConcepts = conceptsModule.get();
				if (!loadedConcepts) {
					if (!main.querySelector(":scope > .page > .skeleton-page"))
						replace(main, h("section", { class: "page" }, pageSkeleton(t("Opening company"))));
					void conceptsModule.load().then(() => {
						if (!disposed) render();
					});
					return;
				}
				conceptsView?.dispose();
				const reader = cardImage;
				conceptsView = new loadedConcepts.ConceptsView(
					{
						panel: panelHost(),
						profileId: controller.profile.profileId,
						companyName: () => controller.profile.profileName,
						back: () => appReturn ?? home,
						picture: (path, signal) => reader(path, signal),
					},
					state.apps ?? [],
					route.id,
				);
				replace(main, conceptsView.el);
				syncAppCardObserver(conceptsView.el);
				decorateAppCards([conceptsView.el]);
				if (!frame.inert) conceptsView.focus();
				return;
			}
			case "staff": {
				if (state.loading) {
					showThreadSkeleton(t("Opening company"));
					return;
				}
				if (routeError) {
					replace(main, notice("danger", routeError));
					return;
				}
				showThreadSkeleton(t("Opening conversation"));
				void resolveStaff(controller, route.id ?? "");
				return;
			}
			case "file": {
				navigate(
					{
						name: "company",
						profileId: controller.profile.profileId,
						section: "surface",
						id: filesSlug(controller),
					},
					true,
				);
				return;
			}
			case "interface": {
				const loadedInterface = interfaceViewModule.get();
				if (!loadedInterface) {
					if (!main.querySelector(":scope > .page > .skeleton-page"))
						replace(main, h("section", { class: "page" }, pageSkeleton(t("Opening company"))));
					void interfaceViewModule.load().then(() => {
						if (!disposed) render();
					});
					return;
				}
				loadedInterface.renderInterface(main, controller, route.id ?? "", interfaceWrites());
				return;
			}
			case "site": {
				const slug = route.id ?? "";
				const website = () =>
					controller.store
						.get()
						.siteList?.find((site) => site.slug === slug && site.kind === "files" && site.state === "live");
				if (!siteView) {
					if (state.siteList === undefined) {
						if (!main.querySelector(":scope > .page > .skeleton-page"))
							replace(main, h("section", { class: "page" }, pageSkeleton(t("Opening company"))));
						return;
					}
					if (!website()) {
						replace(
							main,
							h(
								"section",
								{ class: "page" },
								notice("danger", t("This website can't be shown here right now.")),
								h("a", { href: `#/c/${controller.profile.profileId}` }, t("Back to the company")),
							),
						);
						return;
					}
					const loadedSite = siteViewModule.get();
					if (!loadedSite) {
						if (!main.querySelector(":scope > .page > .skeleton-page"))
							replace(main, h("section", { class: "page" }, pageSkeleton(t("Opening company"))));
						void siteViewModule.load().then(() => {
							if (!disposed) render();
						});
						return;
					}
					const sites = createWebSites(cloud, controller.profile);
					const view = new loadedSite.SiteView(
						{
							site: website,
							pass: (site, signal) => sites.memberPass(site, signal),
							numbers: numbersHost(),
							timeZone: () => controller.store.get().team?.timeZone,
						},
						slug,
						controller.signal,
					);
					siteView = { company: controller, slug, view, el: h("section", { class: "page site-page" }, view.el) };
				}
				siteView.view.update();
				if (siteView.el.parentElement !== main) replace(main, siteView.el);
				return;
			}
			case "thread":
			case "session":
			case "thing": {
				const threads = threadsOf(controller);
				const known = threads?.state;
				if (known?.missing || known?.view?.on === false || (!surfaces && surfacesDisabledOf(controller))) {
					navigate(
						route.section === "thing" && surfaces
							? {
									name: "company",
									profileId: controller.profile.profileId,
									section: "surface",
									id: route.id ?? "",
								}
							: { name: "company", profileId: controller.profile.profileId, section: "home" },
						true,
					);
					return;
				}
				const loaded = surfaces && threads?.on ? threadPageModule.get() : undefined;
				if (!loaded || !threads || !surfaces) {
					if (known && !known.view && threadsFailed(controller)) {
						if (!main.querySelector(":scope > .threads-unread-page"))
							replace(
								main,
								h(
									"section",
									{ class: "page threads-unread-page" },
									h(
										"button",
										{
											type: "button",
											class: "icon-button mobile-navigation-toggle",
											"aria-label": t("Company navigation"),
											"aria-controls": "company-navigation",
											onclick: () => setNavigationOpen(!navigationOpen),
										},
										icon("navigation"),
									),
									threadsUnread(controller),
								),
							);
						return;
					}
					showThreadSkeleton(t("Opening company"));
					if (surfaces && threads?.on)
						void threadPageModule.load().then(() => {
							if (!disposed) render();
						});
					return;
				}
				const id = route.id ?? "";
				const profileId = controller.profile.profileId;
				const navigation = { open: () => navigationOpen, toggle: () => setNavigationOpen(!navigationOpen) };
				if (route.section === "thing") {
					thingPage ??= {
						company: controller,
						view: new loaded.ThingPage(controller, id, {
							store: surfaces,
							mount: surfaceMount,
							loadStudioFiles,
							live: { numbers: numbersHost(), data: dataHost() },
							address: (surface) => surface.externalHostUrl ?? surface.liveUrl ?? undefined,
							siteHosting: siteHostingOf(),
							managesSites,
							ownInstructions,
							history: (surfaceId, signal) => readThingHistory(cloud, surfaceId, signal),
							putLive: async (surface) => {
								try {
									await threads.surfaces.publishSurface(surface.id);
									await surfaces.refreshSurfaces();
									return undefined;
								} catch (error) {
									return describeError(error);
								}
							},
							navigation,
						}),
					};
					thingPage.view.update();
					if (thingPage.view.el.parentElement !== main) replace(main, thingPage.view.el);
					return;
				}
				if (route.section === "thread" && id === "new") {
					newThread ??= {
						company: controller,
						view: new loaded.NewThread(
							threads,
							(threadId) => navigate({ name: "company", profileId, section: "thread", id: threadId }, true),
							navigation,
							everybodyOf(controller)?.state.view?.words ?? [],
						),
					};
					if (newThread.view.el.parentElement !== main) {
						replace(main, newThread.view.el);
						newThread.view.focus();
					}
					return;
				}
				if (!threadPage) {
					const sites = createWebSites(cloud, controller.profile);
					const hasLive = (surface: SurfaceSummary) =>
						surface.siteSlug !== null && liveWebsite(surface.siteSlug) !== undefined;
					const live = (surface: SurfaceSummary, shown: (shown: boolean) => void, signal: AbortSignal) => {
						const site = () => (surface.siteSlug ? liveWebsite(surface.siteSlug) : undefined);
						return site()
							? sitePicture(
									{
										site,
										pass: (item, opening) => sites.memberPass(item, opening),
										load: () => siteViewModule.load(),
										shown,
									},
									surface.siteSlug ?? surface.slug,
									signal,
								)
							: undefined;
					};
					const left = () => navigate({ name: "company", profileId, section: "home" });
					const source =
						route.section === "thread"
							? new loaded.AgentThread(controller, threads, id, {
									live,
									isOwner: () => controller.store.get().team?.role === "owner",
									mayOpen: () => ["owner", "admin"].includes(controller.store.get().team?.role ?? ""),
									openToEverybody: async (siteId) => {
										await hostingNotingPublic(
											controller.store,
											createWebSiteHosting(cloud, controller.profile),
										).setPublic(siteId, true, controller.signal);
										await companySessionsOf(controller)?.refresh();
									},
									canWrite: () => controller.store.get().team?.capabilities.write === true,
									gone: left,
									hasLive,
									openLogins: () => openSettings("ai-subscriptions"),
									letters: (threadId, signal) => readLetters(cloud, profileId, { threadId }, signal),
									answerLetter: (letter, yes) => answerLetter(controller, letter, yes),
									correctLetter: (letter, sendId, subject, text) =>
										correctLetter(cloud, letter, sendId, subject, text),
									answerAgreement: async (agreement, answer, says) =>
										agreementsOf(controller)?.answer(agreement.agreementId, agreement.version, answer, says),
								})
							: new loaded.SessionThread(controller, surfaces, id, {
									read: (signal) => readSessionPage(cloud, id, signal),
									takeBack: (changeId) => new CloudSurfacesClient(cloud.supabase).takeBackChange(changeId),
									live,
									hasLive,
									canWrite: () => controller.store.get().team?.capabilities.write === true,
									moved: (to) => navigate({ name: "company", profileId, section: "session", id: to }, true),
									left,
								});
					threadPage = {
						company: controller,
						id: `${route.section}:${id}`,
						view: new loaded.ThreadPage(controller, source, navigation),
					};
				}
				threadPage.view.update();
				if (threadPage.view.el.parentElement !== main) {
					replace(main, threadPage.view.el);
					if (!frame.inert) threadPage.view.focus();
				}
				return;
			}
			case "surface": {
				if (!surfaces) {
					if (surfacesDisabledOf(controller)) {
						navigate({ name: "company", profileId: controller.profile.profileId, section: "home" }, true);
					} else if (surfacesStoreOf(controller)?.state.source === "loading") {
						if (!main.querySelector(":scope > .page > .skeleton-page"))
							replace(main, h("section", { class: "page" }, pageSkeleton(t("Opening company"))));
					}
					return;
				}
				if (!surfaceView) {
					const slug = route.id ?? "";
					const warmKey = `${controller.profile.profileId}:${slug}`;
					const cachedView = warmSurfaces.get(warmKey);
					if (cachedView) {
						warmSurfaces.delete(warmKey);
						surfaceView = { company: controller, view: cachedView };
						replace(main, cachedView.el);
						cachedView.activate();
						if (!frame.inert) cachedView.focus();
						return;
					}
				}
				if (!surfaceView) {
					const loadedSurface = surfaceViewModule.get();
					if (!loadedSurface) {
						if (!main.querySelector(":scope > .page > .skeleton-page"))
							replace(main, h("section", { class: "page" }, pageSkeleton(t("Opening company"))));
						void surfaceViewModule.load().then(() => {
							if (!disposed) render();
						});
						return;
					}
					const view = new loadedSurface.SurfaceView(
						{
							store: surfaces,
							mount: surfaceMount,
							siteHosting: siteHostingOf(),
							siteTakenDown: (surface) => {
								const site = surface.siteSlug ? liveWebsite(surface.siteSlug) : undefined;
								return site !== undefined && controller.store.get().sitesTakenDown?.has(site.id) === true;
							},
							managesSites,
							ownInstructions,
							githubAutosync: () => controller.githubAutosync(),
							createCompanySecret: (input, signal) =>
								createWebCodingEnvironment(cloud, controller.profile, controller.userId).capture(
									{ ownerKind: "company", name: input.name, value: input.value, purpose: input.purpose },
									signal,
								),
							plain: () => threadsOf(controller)?.state.view?.on === true,
							availableDatabases: () => linkedCompanyDatabaseNames(controller.store.get().companyData),
							refreshDatabases: () => companyDatabases?.refresh(),
							canWrite: () => controller.store.get().team?.capabilities.write === true,
							isSiteLive: (surface) => siteServed(controller.store.get(), surface),
							isMountLoading: (surface) => {
								const currentState = controller.store.get();
								if (currentState.accessLost) return false;
								if (surface.archetype === "live_build" && surface.siteSlug)
									return currentState.siteList === undefined;
								if (surface.archetype === "studio" && !isLocalSurfaceId(surface.id)) return !currentState.team;
								if (surface.archetype === "ops") {
									const isBuiltInPage =
										surface.slug === "inbox" ||
										surface.icon === "mail" ||
										surface.slug === "money" ||
										surface.icon === "coin" ||
										surface.icon === "bank" ||
										surface.slug === "data" ||
										surface.icon === "database";
									if (!isBuiltInPage) return !currentState.team;
								}
								return false;
							},
							openMigration: () => {
								void lazyQuickModule
									.load()
									.then(({ surfaceMigrationSheet: { openMigrationSheet } }) => openMigrationSheet(surfaces));
							},
							loadStudioFiles,
							live: { numbers: numbersHost(), data: dataHost() },
							sitePanel: true,
							cloudflare: () => {
								if (!managesSites()) return undefined;
								const connectors = createWebConnectors(cloud, controller.profile);
								const current = async (signal?: AbortSignal) =>
									(await connectors.list(signal)).find(
										(item) =>
											item.connectorId === "cloudflare" &&
											item.ownerKind === "company" &&
											item.secretName === "primary" &&
											item.status === "active",
									);
								return {
									connected: async (signal) => Boolean(await current(signal)),
									connect: async (token, signal) => {
										if (await current(signal)) throw new Error("Cloudflare is already connected.");
										await connectors.captureToken("cloudflare", token, undefined, signal);
										const fresh = await current(signal);
										if (!fresh) throw new Error("Cloudflare connection unavailable.");
										if (!fresh.availableToAllAgents) await connectors.grantAllAgents(fresh.secretId, signal);
									},
								};
							},
						},
						route.id ?? "",
					);
					surfaceView = { company: controller, view };
				}
				if (surfaceView.view.el.parentElement !== main) {
					replace(main, surfaceView.view.el);
					if (!frame.inert) surfaceView.view.focus();
				}
				surfaceView.view.update();
				return;
			}
			case "new-program": {
				if (state.team?.capabilities.write !== true) {
					if (!state.loading && state.team)
						navigate({ name: "company", profileId: controller.profile.profileId, section: "home" }, true);
					else if (!main.querySelector(":scope > .page > .skeleton-page"))
						replace(main, h("section", { class: "page" }, pageSkeleton(t("Opening company"))));
					return;
				}
				if (!newProgramPage) {
					const loadedProgram = newProgramModule.get();
					if (!loadedProgram) {
						if (!main.querySelector(":scope > .page > .skeleton-page"))
							replace(main, h("section", { class: "page" }, pageSkeleton(t("Opening company"))));
						void newProgramModule.load().then(() => {
							if (!disposed) render();
						});
						return;
					}
					const view = new loadedProgram.NewProgramPage(programAdds());
					newProgramPage = { company: controller, view };
				}
				const shown = newProgramPage.view.el.parentElement;
				if (shown?.parentElement !== main)
					replace(main, h("section", { class: "page program-new-page" }, newProgramPage.view.el));
				return;
			}
			case "whats-new": {
				if (!whatsNewPage) {
					const loadedWhatsNew = whatsNewModule.get();
					if (!loadedWhatsNew) {
						if (!main.querySelector(":scope > .page > .skeleton-page"))
							replace(main, h("section", { class: "page" }, pageSkeleton(t("What's new"))));
						void whatsNewModule.load().then(() => {
							if (!disposed) render();
						});
						return;
					}
					const desk = releaseDesk();
					const view = new loadedWhatsNew.WhatsNewView(controller, desk.client, controller.signal, desk.options);
					whatsNewPage = {
						company: controller,
						view,
						el: h(
							"section",
							{ class: "page whats-new-page" },
							h(
								"header",
								{ class: "sites-page-heading" },
								interfaceEmblem("spark", 40),
								h("div", null, h("h1", null, t("What's new"))),
							),
							view.el,
						),
					};
				}
				whatsNewPage.view.update();
				if (whatsNewPage.el.parentElement !== main) replace(main, whatsNewPage.el);
				return;
			}
			case "team": {
				const loadedTeam = teamViewModule.get();
				if (!loadedTeam) {
					if (!main.querySelector(":scope > .page > .skeleton-page"))
						replace(main, h("section", { class: "page" }, pageSkeleton(t("Team"))));
					void teamViewModule.load().then(() => {
						if (!disposed) render();
					});
					return;
				}
				loadedTeam.renderTeam(
					api,
					controller,
					main,
					teamFeedback,
					(next) => {
						if (!current() || company !== controller) return;
						teamFeedback = next;
						render();
					},
					{
						onCompanyRemoved: companyRemovedHandler(),
						addFriend: openFriends,
						openSubscriptions: () => openSettings("ai-subscriptions"),
					},
				);
				return;
			}
		}
	}

	if (options?.localeReady) {
		// WHY: Keep the boot skeleton until the Danish chunk lands while auth.start() and hub.refresh() overlap in parallel.
		void options.localeReady.finally(() => {
			localePending = false;
			if (disposed) return;
			applyLanguage();
			shownLocale = presentationLocale();
			rail.setAttribute("aria-label", t("Company navigation"));
			backdrop.setAttribute("aria-label", t("Close company navigation"));
			reopenRailBtn.setAttribute("aria-label", t("Show sidebar"));
			reopenRailBtn.title = t("Show sidebar");
			railLayout.relabel();
			render();
		});
	}
	if (hasWebsiteIdea() || currentRoute().name === "new") auth.showStep("create");
	void auth.start().then(
		() => render(),
		(error) => {
			if (disposed) return;
			startError = h(
				"section",
				{ class: "page" },
				notice("danger", t("The cloud could not be reached. {error}", { error: describeError(error) })),
				button(t("Try again"), () => location.reload()),
			);
			render();
		},
	);

	return () => {
		disposed = true;
		render.cancel();
		accountAbort.abort();
		accountPaymentsAbort?.abort();
		accountPaymentsAbort = undefined;
		appCardObserver.disconnect();
		railLayout.dispose();
		window.removeEventListener("languagechange", onLanguage);
		window.removeEventListener("qorpera-language-change", onLanguage);
		window.removeEventListener("qorpera-time-zone-change", redrawScreens);
		unwatchTheme();
		unwatchBrowserBar();
		closeSettings(false);
		closeFeedback(false);
		closeFriends(false);
		online.stop();
		auth.dispose();
		hub.dispose();
		teardownFounding();
		teardownCompany(true);
		clearShellCompanyState();
		accountPayments?.dispose();
		pictures.reset();
		if (personPictures() === pictures) setPersonPictures(undefined);
		logos.dispose();
		if (companyLogos() === logos) setCompanyLogos(undefined);
		wordmarks.dispose();
		if (companyWordmarks() === wordmarks) setCompanyWordmarks(undefined);
		window.removeEventListener("hashchange", onRouteChange);
		root.removeEventListener("click", onFolderLink);
		window.removeEventListener("keydown", onEscape);
		window.removeEventListener("resize", syncNavigation);
		versionWatch.abort();
	};
}

export const WEBSITE_KEYS = ["ide", "idea", "kind"] as const;
const AGENT_PAGE_WAIT_MS = 20_000;

function holdWebsiteIdea(): void {
	const route = currentRoute();
	const url = new URL(location.href);
	const fromLink = route.name === "new" && location.hash !== routeHash(route);
	const fromQuery = WEBSITE_KEYS.some((key) => url.searchParams.has(key));
	if (!fromLink && !fromQuery) return;
	const idea =
		(route.name === "new" ? route.idea : undefined) || url.searchParams.get("ide") || url.searchParams.get("idea");
	const kind = url.searchParams.get("kind");
	keepWebsiteIdea({ ...(idea ? { idea } : {}), ...(kind ? { kind } : {}) });
	for (const key of WEBSITE_KEYS) url.searchParams.delete(key);
	url.hash = routeHash({ name: "new" });
	history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}
