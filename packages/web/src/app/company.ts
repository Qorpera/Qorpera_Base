import type { CloudMemberDataDescription } from "@qorpera/cloud-client/cloud-member-data";
import type { NativeExecutionConnections } from "@qorpera/cloud-client/cloud-native-subscription-control";
import type { MemberPhoneSettings, PhoneCallControlAction, PhoneCallRecord } from "@qorpera/contracts";
import { withAbortScopes } from "../cloud/abort-scope.ts";
import type { CloudApi } from "../cloud/api.ts";
import type { AppTreeNode, MemberAppLayout, MemberAppLayoutRead } from "../cloud/app-groups.ts";
import { holdsClaudeKey } from "../cloud/claude-key-text.ts";
import {
	ClaudeKeyInTextError,
	CloudRpcError,
	claudeKeyInText,
	claudeKeyRefusal,
	claudeRefusal,
	connectionLost,
	describeError,
} from "../cloud/client.ts";
import { createWebCodingEnvironment } from "../cloud/coding-environment.ts";
import {
	type CodingSession,
	type CodingSessionLogins,
	type CodingSessionRead,
	compareCodingSessions,
} from "../cloud/coding-session.ts";
import {
	rewriteStateFile,
	WebCompanyFolderRejectedError,
	type WebMemberFolder,
} from "../cloud/company-folder-writes.ts";
import { createWebConnectors } from "../cloud/connectors.ts";
import {
	type EmailDraftAction,
	EmailDraftClient,
	type EmailDraftContent,
	type EmailDraftEditor,
	type EmailDraftState,
} from "../cloud/email-drafts.ts";
import { createWebEventHooks } from "../cloud/event-hooks.ts";
import { createWebGitHubAutosync } from "../cloud/github-autosync.ts";
import { type GroupChatDetails, listGroupChatDetails, readGroupChatDetails } from "../cloud/group-details.ts";
import type { InteractionAnswer, InteractionOutcome, InteractionRequest } from "../cloud/interactions.ts";
import { type MemberChatSummary, memberChatCalls } from "../cloud/member-chats.ts";
import type { WebNativeSubscription } from "../cloud/native-subscription.ts";
import type { OpenDecision } from "../cloud/open-decisions.ts";
import type { OpenQuestion } from "../cloud/open-questions.ts";
import { buildCompanyHierarchy, type CompanyHierarchy, type HostedCompanyOrganization } from "../cloud/organization.ts";
import type { PageCursor } from "../cloud/pagination.ts";
import { UUID_PATTERN } from "../cloud/parse.ts";
import {
	CLAUDE_PAYER,
	claudeCanPay,
	claudeRefused,
	type PayerChoice,
	paysWithClaudeKey,
	type SessionClaude,
	sameSessionClaude,
} from "../cloud/payer.ts";
import type {
	PhoneCallContextResolutionResult,
	PhoneCallControlResult,
	PhoneCallQuestionAnswerResult,
} from "../cloud/phone-calls.ts";
import type { CloudPresenceHandle, PresenceMember } from "../cloud/presence.ts";
import type { FolderProposalPage } from "../cloud/proposals.ts";
import { type MessageQuote, QUOTES_MAX, sameQuotes } from "../cloud/quotes.ts";
import {
	type CompanyRealtimeSubscription,
	type RealtimePhase,
	type RealtimeResource,
	type RealtimeSubscription,
	subscribeCompanyRealtime,
} from "../cloud/realtime.ts";
import type { ActionReviewAnswer } from "../cloud/review-rules.ts";
import { sessionAttachmentProblem } from "../cloud/session-attachments.ts";
import {
	type RoomMessageTarget,
	type SessionExecutionSponsor,
	type SessionInputWriter,
	type SessionPayer,
	selectSessionExecutionSponsor,
} from "../cloud/session-input.ts";
import { createWebSessionModel, type WebSessionModel } from "../cloud/session-model.ts";
import { applySidebarRequest, type CompanySidebar, containerOrder, type SidebarRequest } from "../cloud/sidebar.ts";
import {
	isSectionsRequest,
	rewriteSectionsFile,
	SECTIONS_PATH,
	SectionsChangeRefusal,
	sectionsChange,
} from "../cloud/sidebar-sections-file.ts";
import type { CompanySiteHostingState, WebSiteHosting } from "../cloud/site-hosting.ts";
import type { CompanySite } from "../cloud/sites.ts";
import type { SurfaceRailLayout, SurfaceRailLayoutRead } from "../cloud/surface-rail-layout.ts";
import { isErased, projectTranscript, type TranscriptProjection } from "../cloud/transcript.ts";
import type {
	HostedProfile,
	HostedProfileTeam,
	HostedRunRecovery,
	HostedSession,
	HostedSessionEvent,
	HostedStaffAgent,
	HostedStaffExecutionActivity,
	JsonValue,
	PendingSessionInput,
} from "../cloud/types.ts";
import type { WaitingKind, WaitingWork } from "../cloud/waiting-work.ts";
import { appNoteHeader, appNoteLead, splitAppNote, withReply } from "../cloud/wall-reply.ts";
import { type WorksForCalls, worksForCalls } from "../cloud/works-for.ts";
import { attachmentProblemText } from "../ui/attachments.ts";
import type { FigureChoice } from "../ui/figure-picker.ts";
import { isGroupChat } from "../ui/group-chat.ts";
import { type MailAddressCalls, mailboxRefusal } from "../ui/mail-address.ts";
import type { MentionTarget } from "../ui/mentions.ts";
import { t } from "../ui/preferences.ts";
import type { AgentNotesState } from "./agent-notes.ts";
import { type AgentAtComputer, type AgentsAtComputers, AtComputerWatch } from "./agents-at-computers.ts";
import type { MailState } from "./company-mail.ts";
import { memberTimeZone, rememberTimeZoneRefused, timeZoneRefused } from "./company-time-zone.ts";
import { deepEqual } from "./deep-equal.ts";
import { GitHubAutosyncWatch } from "./github-autosync.ts";
import type { CompanyApp, CompanyAppIcon } from "./interface-apps.ts";
import type { InterfaceFolderState } from "./interface-folder.ts";
import type { InterfacePagesState } from "./interface-pages.ts";
import { heldWords, notSentWords } from "./letter-refused.ts";
import { MemberChats } from "./member-chats.ts";
import { type ActivitySource, type ActivityWatch, watchActivity } from "./online-mark.ts";
import { parsePresenceValue, presenceValue, sessionPlace } from "./presence-place.ts";
import {
	appendQuoted,
	brokenQuotes,
	type FieldEdit,
	keepQuotesWhole,
	placeQuotes,
	type QuotedText,
	type QuoteRecord,
	takeQuoteRecords,
} from "./quotes.ts";
import { Reconnect } from "./reconnect.ts";
import { RoomDrafts } from "./room-drafts.ts";
import { debounce, Store, throttle } from "./state.ts";
import { chooseThreadAccount } from "./tell-agent.ts";

export type Deployment = "loading" | "ready" | "not-deployed" | "not-seeded" | "error";

export type AgentState = "idle" | "working" | "writing" | "computer" | "decision" | "failed";

export function agentWorks(state: AgentState): boolean {
	return state === "working" || state === "writing" || state === "computer";
}

export interface FailedRun {
	activity: HostedStaffExecutionActivity;
	recovery?: HostedRunRecovery;
	earlier?: true;
}

const isFailedRun = (row: HostedStaffExecutionActivity) =>
	row.activity === "needs_attention" && (row.jobStatus === "failed" || row.jobStatus === "cancelled");

const pausedNow = (row: HostedStaffExecutionActivity) =>
	row.jobStatus === "queued" && row.paused !== undefined && Date.parse(row.paused.until) > Date.now();

function stillFailed(
	recoveries: Record<string, HostedRunRecovery>,
	activity: HostedStaffExecutionActivity[],
): Record<string, HostedRunRecovery> {
	const failed = new Set(activity.filter(isFailedRun).map((row) => row.runId));
	const kept = Object.entries(recoveries).filter(([runId]) => failed.has(runId));
	return kept.length === Object.keys(recoveries).length ? recoveries : Object.fromEntries(kept);
}

const RECOVERY_RECHECK_MS = 25_000;
const RECOVERY_RETRY_MS = 5_000;

function sidebarRefusal(error: unknown, request: SidebarRequest): string {
	if (error instanceof SectionsChangeRefusal) return error.message;
	if (error instanceof WebCompanyFolderRejectedError) {
		if (error.outcome === "denied")
			return t("Only owners, admins and contributors can change the company's sections.");
		if (error.problems.some((problem) => /^the Co-Founder stands above the sections/.test(problem)))
			return t("The Co-Founder stays on top, above the sections.");
	}
	if (error instanceof CloudRpcError) {
		const shared = ["create_section", "rename_section", "delete_section", "move_agent", "move_room"].includes(
			request.action,
		);
		if (error.code === "42501" && shared)
			return t("Only owners, admins and contributors can change the company's sections.");
		const own = ["23505", "P0002", "54000", "22023"].includes(error.code ?? "");
		if (own && error.message.trim() && !/request is invalid/i.test(error.message)) return error.message.trim();
	}
	return t("The sidebar could not be changed. Try again.");
}

function retryRefusal(error: unknown): string {
	if (error instanceof CardRefusal || claudeRefused(error)) return describeError(error);
	const message = error instanceof Error ? error.message : "";
	if (/author of the post/i.test(message)) return t("Only the person who wrote the message can try it again.");
	if (/sponsor|model account/i.test(message)) return t("Select an active model account, then try again.");
	if (/paused/i.test(message)) return t("Agents are paused for a moment while Qorpera updates. Try again shortly.");
	if (/already resolved/i.test(message)) return t("This run was already handled.");
	if (/already answered|durable operation|open proposal/i.test(message))
		return t("This run already did part of its work, so it cannot be repeated. Send the message again instead.");
	return t("It could not be tried again. Send the message again instead.");
}

export function needsModelAccount(error: unknown): boolean {
	return /sponsor|model account/i.test(error instanceof Error ? error.message : "");
}

class CardRefusal extends Error {}

class LetterHeld extends CardRefusal {}

const HELD_MS = 1_000;

const refusal = () => (paysWithClaudeKey() ? claudeKeyRefusal() : claudeRefusal());

const cardLoginNeeded = () =>
	new CardRefusal(
		t(
			"This needs a ChatGPT login, or Claude chosen for this conversation. Add a login in Settings → AI subscriptions, or choose Claude as the model.",
		),
	);

const cardNeedsClaude = () =>
	new CardRefusal(
		paysWithClaudeKey()
			? t(
					"This came from work on Claude, and your Claude API key can't pay for it right now. Look at it in Settings → AI subscriptions, or write a message in the conversation instead.",
				)
			: t(
					"This came from work on Claude, so it needs a Claude sign-in. Sign in to Claude in Settings → AI subscriptions, or write a message in the conversation instead.",
				),
	);

const cardModelChanged = () =>
	new CardRefusal(t("This conversation now runs on another model. Try again to go on with it."));

export function sessionPayer(
	conversation: Pick<ConversationState, "claude" | "executionSponsor">,
): SessionPayer | undefined {
	return conversation.claude?.runs ? CLAUDE_PAYER : conversation.executionSponsor;
}

function cardPayer(conversation: Pick<ConversationState, "claude" | "executionSponsor">): SessionPayer | undefined {
	const { claude } = conversation;
	return sessionPayer(conversation) ?? (claude && claudeCanPay(claude) ? CLAUDE_PAYER : undefined);
}

function payerChoice(payer: SessionPayer): PayerChoice {
	return payer === CLAUDE_PAYER
		? payer
		: { sponsorBindingId: payer.sponsorBindingId, sponsorVersion: payer.sponsorVersion };
}

function claudeRefusedAnswer(error: unknown): unknown {
	return claudeRefused(error) && error instanceof CloudRpcError
		? new CloudRpcError(error.rpc, { code: error.code, message: refusal() }, error.status)
		: error;
}

function answerRefusal(error: unknown): string {
	if (claudeRefused(error)) return describeError(error);
	const message = error instanceof Error ? error.message : "";
	if (error instanceof LetterHeld) return message;
	const notSent = notSentWords(message);
	if (notSent) return notSent;
	if (needsModelAccount(error)) return t("Select an active model account, then try again.");
	if (/paused/i.test(message)) return t("Agents are paused for a moment while Qorpera updates. Try again shortly.");
	if (/Only a member of this thread can wake its agent/.test(message))
		return t(
			"Your answer did not go. It would start this agent's work, and only members of the agent's thread can do that. Ask someone in that thread to answer.",
		);
	return describeError(error);
}

export interface CompanyState {
	profile: HostedProfile;
	team?: HostedProfileTeam;
	staff: HostedStaffAgent[];
	staffLoaded?: boolean;
	sessions: HostedSession[];
	sessionsLoaded?: boolean;
	sessionsError?: string;
	connectionLost?: boolean;
	groups?: Record<string, GroupChatDetails>;
	groupsError?: string;
	organization?: HostedCompanyOrganization;
	organizationState: Deployment;
	organizationError?: string;
	hierarchy: CompanyHierarchy;
	activity: HostedStaffExecutionActivity[];
	recoveries: Record<string, HostedRunRecovery>;
	runRetries?: Record<string, { pending: boolean; error?: string }>;
	roomRetryUnavailable?: boolean;
	acknowledgedRuns?: Record<string, true>;
	looks?: Readonly<Record<string, FigureChoice>>;
	sidebar?: CompanySidebar;
	sidebarUnavailable?: boolean;
	railError?: string;
	sidebarReset?: { appsOrder: readonly string[]; undoing?: boolean };
	realtime: RealtimePhase;
	realtimeError?: string;
	mentions?: Readonly<Record<string, number>>;
	openDecisions?: number;
	mentionsUnavailable?: boolean;
	mentionsReady?: boolean;
	approvals?: Readonly<Record<string, number>>;
	approvalsUnavailable?: boolean;
	waitingOnMe?: Readonly<Record<string, WaitingWork>>;
	waitingWorkUnavailable?: boolean;
	here?: readonly PresenceMember[];
	memberChats?: Readonly<Record<string, MemberChatSummary>>;
	memberChatsUnavailable?: boolean;
	memberContactPlacing?: boolean;
	waitingForHours?: boolean;
	hoursWaitUnavailable?: boolean;
	interfacePages?: InterfacePagesState;
	companyData?: CloudMemberDataDescription | null;
	interfaceFolder?: InterfaceFolderState;
	apps?: readonly CompanyApp[];
	appGroups?: readonly AppTreeNode[];
	appLayout?: MemberAppLayoutRead;
	appLayoutUnavailable?: boolean;
	surfaceRail?: SurfaceRailLayoutRead;
	surfaceRailUnavailable?: boolean;
	appIcons?: Readonly<Record<string, readonly CompanyAppIcon[]>>;
	appIconsDrawing?: Readonly<Record<string, { readonly since: number; readonly known: readonly string[] }>>;
	siteCount?: number;
	siteList?: readonly CompanySite[];
	siteListUnread?: boolean;
	sitesPublic?: ReadonlyMap<string, boolean>;
	sitesTakenDown?: ReadonlySet<string>;
	whatsNew?: { readonly ready: number };
	agentNotes?: AgentNotesState;
	atComputers?: AgentsAtComputers;
	atComputersUnavailable?: boolean;
	mail?: MailState;
	loading: boolean;
	error?: string;
	accessLost?: boolean;
}

export function siteServed(
	state: Pick<CompanyState, "siteList" | "siteListUnread">,
	surface: { readonly archetype: string; readonly siteSlug?: string | null },
): boolean | undefined {
	if (surface.archetype !== "live_build" || !surface.siteSlug) return false;
	if (state.siteList === undefined || state.siteListUnread) return undefined;
	return servedSite(state.siteList, surface.siteSlug) !== undefined;
}

function servedSite(list: readonly CompanySite[], slug: string): CompanySite | undefined {
	return list.find((site) => site.slug === slug && site.kind === "files" && site.state === "live");
}

export type SiteAnswer = "live" | "private" | "unknown";

export function siteAnswer(
	state: Pick<CompanyState, "siteList" | "siteListUnread" | "sitesPublic" | "sitesTakenDown">,
	surface: { readonly archetype: string; readonly siteSlug?: string | null },
): SiteAnswer {
	const served = siteServed(state, surface);
	if (served === undefined) return "unknown";
	if (!served || !state.siteList || !surface.siteSlug) return "private";
	const site = servedSite(state.siteList, surface.siteSlug);
	return site ? sitePublicAnswer(state, site.id) : "unknown";
}

export function sitePublicAnswer(
	state: Pick<CompanyState, "sitesPublic" | "sitesTakenDown">,
	siteId: string,
): SiteAnswer {
	if (state.sitesTakenDown?.has(siteId)) return "private";
	const isPublic = state.sitesPublic?.get(siteId);
	return isPublic === undefined ? "unknown" : isPublic ? "live" : "private";
}

interface PublishedSurface {
	readonly status: string;
	readonly archetype: string;
	readonly siteSlug: string | null;
	readonly publishStatus?: string;
	readonly liveHeadSha?: string | null;
}

export function sitesAwaited(state: Pick<CompanyState, "siteList">, surfaces: readonly PublishedSurface[]): string {
	const list = state.siteList;
	if (!list) return "";
	const awaited = surfaces.filter(
		(surface) =>
			surface.status === "active" &&
			surface.archetype === "live_build" &&
			surface.siteSlug &&
			surface.publishStatus !== "publishing" &&
			surface.publishStatus !== "failed" &&
			!servedSite(list, surface.siteSlug),
	);
	return awaited.length
		? JSON.stringify(awaited.map((surface) => [surface.siteSlug, surface.liveHeadSha ?? null]))
		: "";
}

export function readSitesOncePublished(
	read: () => void,
): (state: Pick<CompanyState, "siteList">, surfaces: readonly PublishedSurface[]) => void {
	let asked = "";
	return (state, surfaces) => {
		const awaited = sitesAwaited(state, surfaces);
		if (awaited === asked) return;
		asked = awaited;
		if (awaited) read();
	};
}

interface PublicWrites {
	finished: number;
	running: number;
}

const publicWrites = new WeakMap<Store<CompanyState>, PublicWrites>();

function publicWritesOf(store: Store<CompanyState>): PublicWrites {
	let writes = publicWrites.get(store);
	if (!writes) {
		writes = { finished: 0, running: 0 };
		publicWrites.set(store, writes);
	}
	return writes;
}

export function startPublicRead(store: Store<CompanyState>): (hosting: CompanySiteHostingState | undefined) => void {
	const writes = publicWritesOf(store);
	const finished = writes.finished;
	return (hosting) => {
		if (writes.running > 0 || writes.finished !== finished) return;
		const next = hosting
			? new Map([...hosting.sites.values()].map((entry) => [entry.siteId, entry.isPublic] as const))
			: undefined;
		const known = store.get().sitesPublic;
		if (next === undefined ? known === undefined : sameAnswers(known, next)) return;
		store.set({ sitesPublic: next });
	};
}

function sameAnswers(known: ReadonlyMap<string, boolean> | undefined, next: ReadonlyMap<string, boolean>): boolean {
	return known?.size === next.size && [...next].every(([siteId, isPublic]) => known.get(siteId) === isPublic);
}

export function hostingNotingPublic(store: Store<CompanyState>, hosting: WebSiteHosting): WebSiteHosting {
	const writes = publicWritesOf(store);
	return {
		...hosting,
		read: async (signal) => {
			const note = startPublicRead(store);
			const state = await hosting.read(signal);
			note(state);
			return state;
		},
		setPublic: async (siteId, isPublic, signal) => {
			writes.running += 1;
			try {
				const now = await hosting.setPublic(siteId, isPublic, signal);
				const known = store.get().sitesPublic;
				if (known?.get(siteId) !== now) store.set({ sitesPublic: new Map(known ?? []).set(siteId, now) });
				return now;
			} finally {
				writes.running -= 1;
				writes.finished += 1;
			}
		},
		setAccess: async (siteId, change, signal) => {
			writes.running += 1;
			try {
				const result = await hosting.setAccess(siteId, change, signal);
				const known = store.get().sitesPublic;
				if (known?.get(siteId) !== result.isPublic)
					store.set({ sitesPublic: new Map(known ?? []).set(siteId, result.isPublic) });
				return result;
			} finally {
				writes.running -= 1;
				writes.finished += 1;
			}
		},
		setSlug: async (siteId, slug, signal) => {
			const updated = await hosting.setSlug(siteId, slug, signal);
			const list = store.get().siteList;
			if (list?.some((item) => item.id === siteId && (item.slug !== updated.slug || item.url !== updated.url))) {
				store.set({
					siteList: list.map((item) =>
						item.id === siteId ? { ...item, slug: updated.slug, url: updated.url } : item,
					),
				});
			}
			return updated;
		},
	};
}

export interface ConversationState {
	sessionId: string;
	answering?: string;
	events: HostedSessionEvent[];
	pending: PendingSessionInput[];
	projection: TranscriptProjection;
	memoryGeneration?: number;
	loading: boolean;
	complete: boolean;
	error?: string;
	sending: boolean;
	sendError?: string;
	draft?: string;
	quoteRecords?: readonly QuoteRecord[];
	draftEpoch?: number;
	attachments?: File[];
	executionSponsor?: SessionExecutionSponsor;
	claude?: SessionClaude;
	retrySend?: {
		clientInputId: string;
		clientRequestId: string;
		text: string;
		quotes?: readonly MessageQuote[];
		files: File[];
		executionSponsor: SessionPayer;
		roomTarget?: RoomMessageTarget;
	};
	codingSessions?: CodingSession[];
	phoneCalls?: readonly PhoneCallRecord[];
	proposals?: FolderProposalPage;
	discardingProposals?: readonly string[];
	optimistic: {
		clientInputId: string;
		inputId?: string;
		text: string;
		quotes?: readonly MessageQuote[];
		attachmentCount?: number;
		createdAt: string;
		authorUserId: string;
	}[];
	interactionAnswers?: Record<string, InteractionAnswer>;
	interactionError?: string;
	hasEarlier?: boolean;
	earlierLoading?: boolean;
	earlierError?: string;
}

export function draftReplaced(state: Pick<ConversationState, "draftEpoch">): Pick<ConversationState, "draftEpoch"> {
	return { draftEpoch: (state.draftEpoch ?? 0) + 1 };
}

const APP_ICON_RETRY_MS = 30_000;
const MAX_CACHED_CONVERSATIONS = 25;
const MAX_DISCARDED_PROPOSALS = 256;
const MAX_EMAIL_DRAFT_EDITORS = 64;
const WARM_RESUME_STALE_MS = 5_000;
const WARM_RESUME_DEFER_MS = 300;
interface ActivityIndex {
	readonly newest: Map<string, HostedStaffExecutionActivity>;
	readonly earlierFailed: Map<string, HostedStaffExecutionActivity>;
}
const activityIndexByList = new WeakMap<readonly HostedStaffExecutionActivity[], ActivityIndex>();
const sessionIndexByList = new WeakMap<readonly HostedSession[], Map<string, HostedSession>>();
const staffIndexByList = new WeakMap<readonly HostedStaffAgent[], Map<string, HostedStaffAgent>>();
const memberNameByTeam = new WeakMap<HostedProfileTeam["members"], Map<string, string>>();

function activityIndex(activity: readonly HostedStaffExecutionActivity[]): ActivityIndex {
	let index = activityIndexByList.get(activity);
	if (!index) {
		const newest = new Map<string, HostedStaffExecutionActivity>();
		const earlierFailed = new Map<string, HostedStaffExecutionActivity>();
		for (const item of activity) {
			if (!item.staffAgentId) continue;
			if (item.superseded) {
				if (isFailedRun(item) && !earlierFailed.has(item.staffAgentId)) {
					earlierFailed.set(item.staffAgentId, item);
				}
				continue;
			}
			const current = newest.get(item.staffAgentId);
			if (!current || item.updatedAt.localeCompare(current.updatedAt) > 0) newest.set(item.staffAgentId, item);
		}
		index = { newest, earlierFailed };
		activityIndexByList.set(activity, index);
	}
	return index;
}

function sessionById(sessions: readonly HostedSession[], sessionId: string): HostedSession | undefined {
	let index = sessionIndexByList.get(sessions);
	if (!index) {
		index = new Map<string, HostedSession>();
		for (const item of sessions) index.set(item.sessionId, item);
		sessionIndexByList.set(sessions, index);
	}
	return index.get(sessionId);
}

function staffIndex(staff: readonly HostedStaffAgent[]): Map<string, HostedStaffAgent> {
	let index = staffIndexByList.get(staff);
	if (!index) {
		index = new Map<string, HostedStaffAgent>();
		for (const item of staff) index.set(item.id, item);
		staffIndexByList.set(staff, index);
	}
	return index;
}

function teamMemberNames(members: HostedProfileTeam["members"]): Map<string, string> {
	let index = memberNameByTeam.get(members);
	if (!index) {
		index = new Map<string, string>();
		for (const member of members) index.set(member.userId, member.displayName);
		memberNameByTeam.set(members, index);
	}
	return index;
}

function reconcileInteractionAnswers(
	answers: Record<string, InteractionAnswer> | undefined,
	projection: TranscriptProjection,
	pending: readonly PendingSessionInput[],
): Record<string, InteractionAnswer> | undefined {
	if (!answers) return undefined;
	const settled = new Set(
		projection.items.flatMap((item) => (item.kind === "interaction" && item.answer ? [item.id.toLowerCase()] : [])),
	);
	const failed = new Set(pending.flatMap((input) => (input.status === "failed" ? [input.inputId] : [])));
	const entries = Object.entries(answers);
	const kept = entries.filter(([id, answer]) => !settled.has(id) && !(answer.inputId && failed.has(answer.inputId)));
	if (kept.length === entries.length) return answers;
	return kept.length ? Object.fromEntries(kept) : undefined;
}

function reconcileOptimistic(state: Pick<ConversationState, "optimistic" | "pending" | "events">) {
	if (!state.optimistic.length) return state.optimistic;
	const wanted = new Set<string>();
	for (const item of state.optimistic) wanted.add(item.inputId ?? item.clientInputId);
	const matched = new Set<string>();
	for (const input of state.pending) {
		if (wanted.has(input.inputId)) {
			matched.add(input.inputId);
			if (matched.size === wanted.size) break;
		}
	}
	if (matched.size < wanted.size) {
		for (let i = state.events.length - 1; i >= 0; i--) {
			const inputId = state.events[i]!.sessionInputId;
			if (inputId && wanted.has(inputId)) {
				matched.add(inputId);
				if (matched.size === wanted.size) break;
			}
		}
	}
	if (matched.size === 0) return state.optimistic;
	return state.optimistic.filter((item) => !matched.has(item.inputId ?? item.clientInputId));
}

function newerCodingSessions(
	listed: readonly CodingSession[],
	known: readonly CodingSession[] | undefined,
): CodingSession[] {
	const byWorker = new Map((known ?? []).map((session) => [session.workerId, session]));
	return listed.map((session) => {
		const current = byWorker.get(session.workerId);
		return current && compareCodingSessions(current, session) > 0
			? { ...current, isOwner: session.isOwner ?? current.isOwner }
			: session;
	});
}

const EVENT_PAGE = 500;
const SESSIONS_OVERLAP_MS = 60_000;
const SESSIONS_FULL_MS = 5 * 60_000;
const NO_ID = "00000000-0000-0000-0000-000000000000";
const OPEN_FULL_MS = 10_000;
const OPEN_PARALLEL_COOLDOWN_MS = 400;
const ACTIVITY_HINT_COALESCE_MS = 250;
const WATCH_SKIP_MS = 1_500;
const HEARTBEAT_MS = 30_000;
const HIDDEN_PRESENCE_LEAVE_MS = 60_000;

type HintScheduler = (() => void) & { cancel(): void; reset(): void };

function readOnHint(read: () => void, intervalMs: number): HintScheduler {
	const atOnce = throttle(read, intervalMs);
	const afterTheWait = debounce(read, intervalMs);
	const schedule = (() =>
		typeof document !== "undefined" && document.visibilityState === "hidden"
			? afterTheWait()
			: atOnce()) as HintScheduler;
	schedule.cancel = () => {
		atOnce.cancel();
		afterTheWait.cancel();
	};
	schedule.reset = () => {
		atOnce.reset();
		afterTheWait.cancel();
	};
	return schedule;
}

function newestSession(sessions: readonly HostedSession[], after?: PageCursor): PageCursor | undefined {
	let newest = after;
	for (const session of sessions)
		if (
			!newest ||
			session.updatedAt > newest.time ||
			(session.updatedAt === newest.time && session.sessionId > newest.id)
		)
			newest = { time: session.updatedAt, id: session.sessionId };
	return newest;
}

function mergeSessions(current: readonly HostedSession[], changed: readonly HostedSession[]): HostedSession[] {
	const byId = new Map(current.map((session) => [session.sessionId, session]));
	for (const session of changed) byId.set(session.sessionId, session);
	return [...byId.values()].sort((a, b) =>
		a.updatedAt === b.updatedAt ? a.sessionId.localeCompare(b.sessionId) : a.updatedAt < b.updatedAt ? -1 : 1,
	);
}

const TAIL_PAGE = 200;
const TAIL_ITEMS = 150;
const TAIL_PAGES = 5;

function missingTailRead(error: unknown): boolean {
	return error instanceof CloudRpcError && (error.missing || error.code === "42883");
}

function erasedCopy(known: HostedSessionEvent | undefined, event: HostedSessionEvent): boolean {
	return known !== undefined && isErased(event.body) && !isErased(known.body);
}

function mergeEvents(...reads: readonly (readonly HostedSessionEvent[])[]): HostedSessionEvent[] {
	const bySequence = new Map<number, HostedSessionEvent>();
	for (const read of reads)
		for (const event of read) {
			const known = bySequence.get(event.sequence);
			if (!known || erasedCopy(known, event)) bySequence.set(event.sequence, event);
		}
	return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
}

function earlierOf(
	a: { events: readonly HostedSessionEvent[]; hasEarlier?: boolean },
	b: { events: readonly HostedSessionEvent[]; hasEarlier?: boolean },
): boolean {
	const start = (read: typeof a) => read.events[0]?.sequence ?? Number.POSITIVE_INFINITY;
	if (start(a) !== start(b)) return (start(a) < start(b) ? a.hasEarlier : b.hasEarlier) ?? false;
	return (a.hasEarlier ?? false) && (b.hasEarlier ?? false);
}

function takenBefore(
	pending: readonly PendingSessionInput[],
	events: readonly HostedSessionEvent[],
): PendingSessionInput[] {
	const start = events[0] ? Date.parse(events[0].createdAt) : Number.NaN;
	const read = new Set(events.flatMap((event) => (event.sessionInputId ? [event.sessionInputId] : [])));
	return pending.filter(
		(input) => input.status === "processing" && !read.has(input.inputId) && Date.parse(input.createdAt) < start,
	);
}

export function isAgentThreadSession(session: HostedSession): boolean {
	const scope = session.executionScope ?? {};
	return (
		!!session.staffAgentId &&
		session.status === "open" &&
		session.audience.kind === "company" &&
		"roomId" in scope &&
		scope.agentThread === true
	);
}
export function answersInteraction(session: HostedSession, actorUserId: string, userId: string): boolean {
	if (session.status !== "open") return false;
	if (isAgentThreadSession(session)) return actorUserId === userId;
	if (session.executionScope && "roomId" in session.executionScope) return false;
	return session.audience.kind === "member_private"
		? session.audience.userId === userId
		: session.createdByUserId === userId;
}
export function isAgentPairSession(session: HostedSession | undefined): boolean {
	const pair = session?.executionScope?.agentPair;
	return !session?.staffAgentId && Array.isArray(pair) && pair.length === 2;
}
export function isPrimaryStaffSession(session: HostedSession): boolean {
	if (!session.staffAgentId || session.status !== "open" || session.audience.kind !== "company") return false;
	if (isAgentThreadSession(session)) return true;
	const scope = session.executionScope ?? {};
	return !("autonomousLabel" in scope || "roomId" in scope || "group" in scope || "parentSession" in scope);
}

export class CompanyController {
	readonly store: Store<CompanyState>;
	readonly conversations = new Map<string, Store<ConversationState>>();
	readonly #api: CloudApi;
	#emailDraftClient: EmailDraftClient | undefined;
	#githubAutosync: GitHubAutosyncWatch | undefined;
	#worksFor: WorksForCalls | undefined;
	readonly #emailDraftEditors = new Map<string, EmailDraftEditor>();
	readonly #userId: string;
	readonly #writeInput: SessionInputWriter;
	#realtime: CompanyRealtimeSubscription | undefined;
	#sidebarRealtime: RealtimeSubscription | undefined;
	#sidebarPending = 0;
	#groupChatImagesRead: boolean | undefined;
	#groupRooms: { sessions: HostedSession[]; rooms: Map<string, HostedSession> } | undefined;
	#sidebarWrites: Promise<unknown> = Promise.resolve();
	#sectionsFolder: ((signal: AbortSignal) => WebMemberFolder) | undefined;
	#appLayoutReads = 0;
	#appLayoutPending = 0;
	#resetting = 0;
	#appLayoutStale = false;
	#appLayoutWrites: Promise<string | null | undefined> = Promise.resolve(undefined);
	#surfaceRailReads = 0;
	#surfaceRailPending = 0;
	#surfaceRailStale = false;
	#surfaceRailWrites: Promise<string | null | undefined> = Promise.resolve(undefined);
	#poll: ReturnType<typeof setInterval> | undefined;
	#skippedWhileHidden = false;
	#hiddenAt: number | undefined;
	#openSessionId: string | undefined;
	#stopped = false;
	#suspended = false;
	#suspendedAt: number | undefined;
	#resumeRevalidateTimer: ReturnType<typeof setTimeout> | undefined;
	#suppressNextConnectedCatchUp = false;
	#connectionFailures = 0;
	readonly #abort = new AbortController();
	#visitAbort = new AbortController();
	readonly #reconnect = new Reconnect(() => this.#tryAgain(), this.#abort.signal);
	readonly #versions = { team: 0, staff: 0, sessions: 0, groups: 0, organization: 0, activity: 0, sidebar: 0 };
	#polling = false;
	#connectedHeartbeatTick = 0;
	readonly #invalidations = new Set<(resource: RealtimeResource) => void>();
	readonly #conversationLoads = new Map<string, { promise: Promise<void>; repeat: boolean; full: boolean }>();
	readonly #staleConversations = new Set<string>();
	#sessionsCursor: PageCursor | undefined;
	#sessionsReadAt = 0;
	#sessionsFullRead: Promise<void> | undefined;
	#changedRead: Promise<void> | undefined;
	#changedAgain = false;
	readonly #conversationReadAt = new Map<string, { any: number; full: number }>();
	#sessionsWholeReads = 0;
	#openFullTimer: ReturnType<typeof setTimeout> | undefined;
	#connectedBefore = false;
	#timeZoneOffered = false;
	#spectatorsInvited = false;
	#tailMissing = false;
	readonly #readBackFor = new Map<string, Set<string>>();
	readonly #discardedProposals = new Set<string>();
	readonly #recoveryReads = new Map<string, { due: number; request: number }>();
	#recoveriesMissing = false;
	readonly roomDrafts: RoomDrafts;
	readonly memberChats: MemberChats;
	readonly #atComputers: AtComputerWatch;
	#mentionReads = 0;
	#approvalReads = 0;
	#hoursWaitReads = 0;
	#presence: CloudPresenceHandle | undefined;
	#presenceWatching = false;
	#present = false;
	#hiddenPresenceTimer: ReturnType<typeof setTimeout> | undefined;
	#activity: ActivitySource | undefined;
	#ownedActivity: ActivityWatch | undefined;
	readonly #seenLiveAt = new Map<string, number>();
	#tracked: string | null = null;
	#openPlace: string | undefined;

	constructor(
		api: CloudApi,
		profile: HostedProfile,
		userId: string,
		writeInput?: SessionInputWriter,
		activity?: ActivitySource,
	) {
		this.#api = api;
		this.#userId = userId;
		this.#activity = activity;
		const lead = (sessionId: string) => {
			const answering = this.conversation(sessionId, false).get().answering;
			return answering !== undefined && appNoteHeader(answering) ? appNoteLead(answering) : "";
		};
		const shift = (quotes: readonly MessageQuote[], by: number) =>
			quotes.map((quote) => ({ ...quote, start: quote.start + by, end: quote.end + by }));
		this.roomDrafts = new RoomDrafts(api, userId, this.#abort.signal, {
			sharedRoom: (sessionId) => this.#sharedDraftRoom(sessionId),
			draft: (sessionId) => lead(sessionId) + (this.conversation(sessionId).get().draft ?? ""),
			quotes: (sessionId) => shift(this.draftQuotes(sessionId), [...lead(sessionId)].length),
			broken: (sessionId) => this.draftBroken(sessionId),
			lead: (text) => splitAppNote(text)?.lead.length ?? 0,
			setDraft: (sessionId, text, quotes) =>
				this.conversation(sessionId).set((state) => {
					const note = splitAppNote(text);
					const draft = note ? note.rest : text;
					const by = note ? [...note.lead].length : 0;
					const own = shift(
						quotes.filter((quote) => quote.start >= by),
						-by,
					);
					const answering = note
						? { answering: note.line }
						: state.answering !== undefined && appNoteHeader(state.answering)
							? { answering: undefined }
							: {};
					return {
						draft,
						quoteRecords: takeQuoteRecords(state.quoteRecords ?? [], draft, own),
						...answering,
						...draftReplaced(state),
					};
				}),
		});
		this.#writeInput =
			writeInput ??
			(async () => {
				throw new Error(t("Sponsored message transport is unavailable."));
			});
		this.store = new Store<CompanyState>({
			profile,
			staff: [],
			sessions: [],
			organizationState: "loading",
			hierarchy: { primary: [], inactive: [] },
			activity: [],
			recoveries: {},
			realtime: "connecting",
			loading: true,
		});
		const chatCalls = memberChatCalls(api.cloud, profile.profileId);
		this.memberChats = new MemberChats({
			profileId: profile.profileId,
			userId,
			calls: () => chatCalls,
			available: () => {
				const state = this.store.get();
				return (
					!this.#stopped &&
					!state.accessLost &&
					!state.memberChatsUnavailable &&
					state.team?.capabilities.read === true &&
					state.team.members.some((member) => member.userId !== userId)
				);
			},
			visible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
			summaries: () => this.store.get().memberChats,
			setSummaries: (memberChats, placing) => {
				const merged = this.#mergeSeenLive(memberChats);
				this.store.set(
					placing === undefined ? { memberChats: merged } : { memberChats: merged, memberContactPlacing: placing },
				);
			},
			setUnavailable: () => this.store.set({ memberChatsUnavailable: true, memberChats: undefined }),
			placeFailed: () => this.reportRailError(t("The sidebar could not be changed. Try again.")),
			placed: () => {
				if (!this.ownSidebar()) return;
				this.store.set({ sidebarReset: undefined });
				void this.refreshSidebar();
			},
		});
		this.#atComputers = new AtComputerWatch({
			read: () => this.#api.listScreensInUse(this.profile.profileId, this.#visitAbort.signal),
			onChange: (atComputers) => {
				if (!this.#stopped) this.store.set({ atComputers });
			},
			onUnavailable: () => {
				if (!this.#stopped) this.store.set({ atComputers: undefined, atComputersUnavailable: true });
			},
			resting: () => this.#restsWhileHidden(),
		});
	}

	get profile(): HostedProfile {
		return this.store.get().profile;
	}

	get userId(): string {
		return this.#userId;
	}

	get signal(): AbortSignal {
		return this.#abort.signal;
	}

	get readSignal(): AbortSignal {
		return this.#visitAbort.signal;
	}

	get suspended(): boolean {
		return this.#suspended;
	}

	#subscribeRealtime(): void {
		if (this.#stopped || this.#suspended || this.#realtime) return;
		this.#realtime = subscribeCompanyRealtime(
			this.#api.cloud,
			this.profile.profileId,
			this.#userId,
			(resource) => this.#onHint(resource),
			(phase, error, recovered) => {
				if (this.#stopped || this.#suspended) return;
				const back =
					phase === "connected" &&
					this.#connectedBefore &&
					(this.store.get().realtime !== "connected" || recovered === true);
				if (phase === "connected") this.#connectedBefore = true;
				this.store.set({ realtime: phase, realtimeError: error });
				if (back) {
					if (this.#suppressNextConnectedCatchUp) {
						this.#suppressNextConnectedCatchUp = false;
					} else {
						this.#catchUp();
					}
				}
			},
		);
	}

	async start(): Promise<void> {
		if (this.#stopped || this.#realtime) return;
		this.#subscribeRealtime();
		await this.refreshAll();
		if (!this.#stopped && !this.#suspended && this.store.get().team?.capabilities.read) this.#atComputers.read();
		if (!this.#stopped && !this.#suspended) this.#poll = setInterval(() => void this.#tick(), HEARTBEAT_MS);
		if (!this.#stopped && typeof document !== "undefined") {
			if (document.visibilityState === "hidden") this.#hiddenAt = Date.now();
			document.addEventListener(
				"visibilitychange",
				() => {
					if (this.#stopped || this.#suspended) return;
					this.#seeMentions();
					this.memberChats.seen();
					if (document.visibilityState === "hidden") {
						this.#hiddenAt ??= Date.now();
						return;
					}
					this.#atComputers.returned();
					const away = this.#hiddenAt !== undefined && Date.now() - this.#hiddenAt >= HEARTBEAT_MS;
					this.#hiddenAt = undefined;
					if (!away && !this.#skippedWhileHidden) return;
					this.#skippedWhileHidden = false;
					void this.#tick(true);
				},
				{ signal: this.signal },
			);
		}
	}

	#cancelScheduledReads(): void {
		this.#refreshSidebarSoon.cancel();
		this.#refreshMentionsSoon.reset();
		this.#refreshOpenConversation.reset();
		this.#sessionsChangedSoon.reset();
		this.#refreshActivitySoon.reset();
		this.#refreshActivityOnHint.reset();
		this.#refreshStaffSoon.reset();
		this.#refreshTeamSoon.reset();
		this.#refreshCompanyFileSoon.reset();
		this.#refreshPhoneCallsSoon.reset();
	}

	// WHY: Park inactive companies in the warm LRU by pausing Realtime, presence, and timers without discarding warm state.
	suspend(): void {
		if (this.#stopped || this.#suspended) return;
		this.#suspended = true;
		this.#suspendedAt = Date.now();
		this.#suppressNextConnectedCatchUp = false;
		clearTimeout(this.#resumeRevalidateTimer);
		this.#resumeRevalidateTimer = undefined;
		this.#cancelScheduledReads();
		this.#visitAbort.abort();
		this.#realtime?.stop();
		this.#realtime = undefined;
		this.#sidebarRealtime?.stop();
		this.#sidebarRealtime = undefined;
		clearTimeout(this.#hiddenPresenceTimer);
		this.#hiddenPresenceTimer = undefined;
		void this.#presence?.stop().catch(() => {});
		this.#presence = undefined;
		this.#tracked = null;
		this.#present = false;
		clearInterval(this.#iconWatch);
		this.#iconWatch = undefined;
		if (this.#poll) {
			clearInterval(this.#poll);
			this.#poll = undefined;
		}
		clearTimeout(this.#watching);
		this.#watching = undefined;
		this.#watchUntil = 0;
		this.#watchSince = 0;
		clearTimeout(this.#openFullTimer);
		this.#openFullTimer = undefined;
		this.#reconnect.pause();
		this.#atComputers.pause();
		this.memberChats.pause();
		this.roomDrafts.pause();
		for (const id of this.conversations.keys()) this.#staleConversations.add(id);
		this.setOpenSession(undefined);
		this.#openPlace = undefined;
	}

	resume(): void {
		if (this.#stopped || !this.#suspended) return;
		this.#suspended = false;
		const parkedMs = this.#suspendedAt === undefined ? Number.POSITIVE_INFINITY : Date.now() - this.#suspendedAt;
		this.#suspendedAt = undefined;
		this.#visitAbort = new AbortController();
		const state = this.store.get();
		const coreComplete = Boolean(state.team && state.staffLoaded && state.sessionsLoaded);
		// WHY: Suppress redundant Realtime first-connect catch-up when resume already manages fresh or deferred revalidation.
		this.#suppressNextConnectedCatchUp = true;
		this.#subscribeRealtime();
		if (state.sidebar?.own) {
			this.#sidebarRealtime ??= this.#realtime?.followSidebar(() => this.#onHint("sidebar"));
		}
		if (!this.#poll) this.#poll = setInterval(() => void this.#tick(), HEARTBEAT_MS);
		this.#reconnect.resume();
		this.memberChats.resume();
		this.roomDrafts.resume();
		if (state.team?.capabilities.read) this.#atComputers.resume();
		if (this.#presenceWatching) this.#syncPresence();
		if (Object.keys(state.appIconsDrawing ?? {}).length > 0) this.#watchIcons();
		if (!coreComplete) {
			if (!state.team) void this.refreshTeam();
			if (!state.staffLoaded) void this.refreshStaff();
			if (!state.sessionsLoaded) void this.refreshSessions();
			void this.refreshActivity();
			void this.refreshSidebar();
			return;
		}
		if (parkedMs < WARM_RESUME_STALE_MS) return;
		void this.#sessionsChanged();
		void this.refreshActivity();
		this.#resumeRevalidateTimer = setTimeout(() => {
			this.#resumeRevalidateTimer = undefined;
			if (this.#stopped || this.#suspended) return;
			void this.refreshTeam();
			void this.refreshStaff();
			void this.refreshSidebar();
			void this.refreshMentions();
			void this.refreshHoursWait();
			void this.memberChats.refresh();
		}, WARM_RESUME_DEFER_MS);
	}

	#restsWhileHidden(): boolean {
		if (
			typeof document === "undefined" ||
			document.visibilityState !== "hidden" ||
			this.store.get().realtime !== "connected" ||
			!this.#realtime?.live()
		)
			return false;
		this.#skippedWhileHidden = true;
		return true;
	}

	stop(): void {
		if (this.#stopped) return;
		this.#stopped = true;
		clearTimeout(this.#resumeRevalidateTimer);
		this.#resumeRevalidateTimer = undefined;
		this.#cancelScheduledReads();
		this.#visitAbort.abort();
		this.#abort.abort();
		this.#atComputers.dispose();
		this.#githubAutosync?.stop();
		this.#emailDraftEditors.clear();
		this.#discardedProposals.clear();
		this.#recoveryReads.clear();
		this.#readBackFor.clear();
		this.#conversationReadAt.clear();
		this.#iconReads.clear();
		this.#iconReadRetryAt.clear();
		this.#notes.clear();
		for (const store of this.conversations.values())
			store.set((state) => ({
				draft: "",
				quoteRecords: undefined,
				...draftReplaced(state),
				attachments: [],
				retrySend: undefined,
				executionSponsor: undefined,
				claude: undefined,
			}));
		clearInterval(this.#iconWatch);
		this.#realtime?.stop();
		this.#sidebarRealtime?.stop();
		clearTimeout(this.#hiddenPresenceTimer);
		this.#hiddenPresenceTimer = undefined;
		void this.#presence?.stop().catch(() => {});
		this.#presence = undefined;
		this.#present = false;
		this.#ownedActivity?.stop();
		this.#ownedActivity = undefined;
		this.#seenLiveAt.clear();
		this.memberChats.stop();
		if (this.#poll) clearInterval(this.#poll);
		clearTimeout(this.#watching);
		clearTimeout(this.#openFullTimer);
		this.#invalidations.clear();
		this.#staleConversations.clear();
		queueMicrotask(() => {
			this.store.dispose();
			for (const store of this.conversations.values()) store.dispose();
		});
	}

	onInvalidate(listener: (resource: RealtimeResource) => void): () => void {
		this.#invalidations.add(listener);
		return () => this.#invalidations.delete(listener);
	}

	async refreshAll(): Promise<void> {
		if (this.#stopped || this.#suspended) return;
		this.store.set({ loading: true, error: undefined });
		const teamPromise = this.refreshTeam();
		const sessionsPromise = this.refreshSessions();
		const groupsPromise = Promise.all([teamPromise, sessionsPromise]).then(() => this.refreshGroups());
		const afterTeam = teamPromise.then(() => {
			if (this.#stopped || this.#suspended) return;
			void this.refreshMentions();
			void this.refreshHoursWait();
			void this.memberChats.refresh();
		});
		await Promise.all([
			teamPromise,
			this.refreshStaff(),
			sessionsPromise,
			this.refreshOrganization(),
			this.refreshActivity(),
			this.refreshSidebar(),
			groupsPromise,
			afterTeam,
		]);
		if (!this.#stopped && !this.#suspended) this.store.set({ loading: false });
	}

	async refreshHoursWait(): Promise<void> {
		if (
			this.#stopped ||
			this.#suspended ||
			this.store.get().hoursWaitUnavailable ||
			!this.store.get().team?.capabilities.read
		)
			return;
		const version = ++this.#hoursWaitReads;
		const signal = this.#visitAbort.signal;
		try {
			const waiting = await this.#api.companyWaitingForHours(this.profile.profileId, signal);
			if (this.#stopped || this.#suspended || signal.aborted || version !== this.#hoursWaitReads) return;
			if (waiting !== (this.store.get().waitingForHours === true)) this.store.set({ waitingForHours: waiting });
		} catch (error) {
			if (this.#stopped || this.#suspended || signal.aborted || version !== this.#hoursWaitReads) return;
			if (error instanceof CloudRpcError && error.missing)
				this.store.set({ hoursWaitUnavailable: true, waitingForHours: false });
		}
	}

	async refreshMentions(): Promise<void> {
		if (this.#stopped || this.#suspended) return;
		void this.refreshApprovals();
		if (this.store.get().mentionsUnavailable || !this.store.get().team?.capabilities.read) return;
		const version = ++this.#mentionReads;
		const signal = this.#visitAbort.signal;
		try {
			const sessions = await this.#api.listMemberMentions(this.profile.profileId, signal);
			if (this.#stopped || this.#suspended || signal.aborted || version !== this.#mentionReads) return;
			const mentions = Object.fromEntries(sessions.map((item) => [item.sessionId, item.count]));
			const current = this.store.get();
			if (!current.mentionsReady || !deepEqual(current.mentions, mentions)) {
				this.store.set({ mentions, mentionsReady: true });
			}
			this.#seeMentions();
		} catch (error) {
			if (this.#stopped || this.#suspended || signal.aborted || version !== this.#mentionReads) return;
			if (error instanceof CloudRpcError && error.missing)
				this.store.set({ mentionsUnavailable: true, mentions: {} });
		}
	}

	async refreshApprovals(): Promise<void> {
		if (this.#stopped || this.#suspended || !this.store.get().team?.capabilities.read) return;
		const signal = this.#visitAbort.signal;
		if (!this.store.get().waitingWorkUnavailable) {
			const version = ++this.#approvalReads;
			try {
				const work = await this.#api.listWaitingWork(this.profile.profileId, signal);
				if (this.#stopped || this.#suspended || signal.aborted || version !== this.#approvalReads) return;
				const waitingOnMe: Record<string, WaitingWork> = {};
				const approvals: Record<string, number> = {};
				for (const item of work) {
					waitingOnMe[item.staffAgentId] = item;
					if (item.approvals) approvals[item.staffAgentId] = item.approvals;
				}
				const current = this.store.get();
				if (!deepEqual(current.waitingOnMe, waitingOnMe) || !deepEqual(current.approvals, approvals)) {
					this.store.set({ waitingOnMe, approvals });
				}
				return;
			} catch (error) {
				if (this.#stopped || this.#suspended || signal.aborted || version !== this.#approvalReads) return;
				if (!(error instanceof CloudRpcError && error.missing)) return;
				this.store.set({ waitingWorkUnavailable: true, waitingOnMe: undefined });
			}
		}
		if (this.store.get().approvalsUnavailable) return;
		const version = ++this.#approvalReads;
		try {
			const waiting = await this.#api.listWaitingApprovals(this.profile.profileId, signal);
			if (this.#stopped || this.#suspended || signal.aborted || version !== this.#approvalReads) return;
			const approvals: Record<string, number> = {};
			for (const item of waiting) approvals[item.staffAgentId] = (approvals[item.staffAgentId] ?? 0) + item.count;
			if (!deepEqual(this.store.get().approvals, approvals)) this.store.set({ approvals });
		} catch (error) {
			if (this.#stopped || this.#suspended || signal.aborted || version !== this.#approvalReads) return;
			if (error instanceof CloudRpcError && error.missing)
				this.store.set({ approvalsUnavailable: true, approvals: {} });
		}
	}

	async listOpenQuestions(): Promise<OpenQuestion[]> {
		const state = this.store.get();
		if (this.#stopped || state.accessLost || !state.team?.capabilities.write) return [];
		return this.#api.listOpenQuestions(this.profile.profileId);
	}

	setOpenDecisions(count: number): void {
		if (!this.#stopped && (this.store.get().openDecisions ?? 0) !== count) this.store.set({ openDecisions: count });
	}

	async listOpenDecisions(): Promise<OpenDecision[]> {
		const state = this.store.get();
		if (this.#stopped || state.accessLost || !state.team?.capabilities.write) return [];
		return this.#api.listOpenDecisions(this.profile.profileId);
	}

	async listCompanyOpenDecisions(): Promise<OpenDecision[]> {
		const state = this.store.get();
		if (this.#stopped || state.accessLost || !state.team?.capabilities.read) return [];
		return this.#api.listCompanyOpenDecisions(this.profile.profileId);
	}

	async castDecisionVote(itemId: string, choice: string | undefined, note: string | undefined): Promise<void> {
		this.signal.throwIfAborted();
		const state = this.store.get();
		if (state.accessLost || !state.team?.capabilities.write) throw new Error(t("Voting is not available here."));
		await this.#api.castDecisionVote(this.profile.profileId, itemId, choice, note);
	}

	#seeMentions(): void {
		const sessionId = this.#openSessionId;
		const visible = typeof document === "undefined" || document.visibilityState !== "hidden";
		if (!sessionId || !visible || this.#stopped || !this.store.get().mentions?.[sessionId]) return;
		this.store.set((state) => {
			const { [sessionId]: _seen, ...rest } = state.mentions ?? {};
			return { mentions: rest };
		});
		void this.#api.markMentionsSeen(sessionId).catch(() => void this.refreshMentions());
	}

	mentionTargets(sessionId: string): MentionTarget[] {
		const state = this.store.get();
		const session = sessionById(state.sessions, sessionId);
		const roomId = session?.executionScope?.roomId;
		if (this.#stopped || !state.mentionsReady || !session || typeof roomId !== "string" || !state.team) return [];
		const memberNames = teamMemberNames(state.team.members);
		if (isAgentThreadSession(session))
			return state.team.members
				.filter((member) => member.userId !== this.#userId && member.role !== "viewer")
				.map((member) => ({ kind: "member", id: member.userId, name: member.displayName }));
		const group = state.groups?.[roomId];
		if (session.staffAgentId || !group) return [];
		return [
			...this.groupAgents(sessionId).map(
				(agent): MentionTarget => ({ kind: "agent", id: agent.id, name: agent.displayName }),
			),
			...group.members.flatMap((member): MentionTarget[] => {
				const display =
					member.kind === "member" && member.id !== this.#userId ? memberNames.get(member.id) : undefined;
				return display ? [{ kind: "member", id: member.id, name: display }] : [];
			}),
		];
	}

	async refreshTeam(): Promise<void> {
		if (this.#stopped || this.#suspended) return;
		const version = ++this.#versions.team;
		const signal = this.#visitAbort.signal;
		try {
			const team = await this.#api.getTeam(this.profile.profileId, signal);
			if (this.#stopped || signal.aborted || version !== this.#versions.team) return;
			const before = this.store
				.get()
				.team?.members.map((member) => member.userId)
				.join(" ");
			this.store.set({ team, accessLost: false });
			void this.#offerTimeZone(team);
			void this.#invitePendingSpectators(team);
			this.#joinPresence();
			if (before !== undefined && before !== team.members.map((member) => member.userId).join(" "))
				void this.memberChats.refresh();
		} catch (error) {
			if (this.#stopped || signal.aborted || version !== this.#versions.team) return;
			if (error instanceof CloudRpcError && error.denied) {
				this.store.set({
					accessLost: true,
					team: undefined,
					staff: [],
					sessions: [],
					groups: {},
					organization: undefined,
					hierarchy: { primary: [], inactive: [] },
					activity: [],
					recoveries: {},
				});
				for (const store of this.conversations.values())
					store.set((state) => ({
						events: [],
						pending: [],
						optimistic: [],
						draft: "",
						quoteRecords: undefined,
						...draftReplaced(state),
						attachments: [],
						projection: { items: [], hiddenCount: 0, lastSequence: 0 },
						hasEarlier: false,
						earlierLoading: false,
						earlierError: undefined,
					}));
				this.stop();
			} else if (!this.#lost(error)) this.store.set({ error: describeError(error) });
		}
	}

	async #invitePendingSpectators(team: HostedProfileTeam): Promise<void> {
		if (this.#spectatorsInvited || !team.capabilities.manageMembers) return;
		this.#spectatorsInvited = true;
		try {
			const invited = await this.#api.invitePendingSpectators(this.profile.profileId);
			if (!this.#stopped && invited.length) void this.refreshTeam();
		} catch (error) {
			if (this.#stopped || (error instanceof CloudRpcError && error.missing)) return;
			this.store.set({
				error: t(
					"The spectators picked for this company could not be invited yet. Opening it again tries once more.",
				),
			});
		}
	}

	async #offerTimeZone(team: HostedProfileTeam): Promise<void> {
		if (this.#timeZoneOffered || team.timeZone !== null || !team.capabilities.write) return;
		const profileId = this.profile.profileId;
		const zone = memberTimeZone();
		if (!zone || timeZoneRefused(profileId, zone)) return;
		this.#timeZoneOffered = true;
		try {
			const timeZone = await this.#api.ensureCompanyTimeZone(profileId, zone);
			const current = this.store.get().team;
			if (!this.#stopped && current?.timeZone === null) this.store.set({ team: { ...current, timeZone } });
		} catch (error) {
			if (error instanceof CloudRpcError && error.code === "22023") rememberTimeZoneRefused(profileId, zone);
		}
	}

	async refreshStaff(): Promise<void> {
		if (this.#stopped || this.#suspended) return;
		const version = ++this.#versions.staff;
		const signal = this.#visitAbort.signal;
		try {
			const staff = await this.#api.listStaff(this.profile.profileId, signal);
			if (this.#stopped || signal.aborted || version !== this.#versions.staff) return;
			this.store.set((state) => ({
				staff,
				staffLoaded: true,
				hierarchy: buildCompanyHierarchy(state.organization, staff),
			}));
		} catch (error) {
			if (this.#stopped || signal.aborted || version !== this.#versions.staff) return;
			if (!this.#lost(error)) this.store.set({ staffLoaded: true, error: describeError(error) });
		}
	}

	async refreshSessions(): Promise<void> {
		if (this.#stopped || this.#suspended) return;
		const version = ++this.#versions.sessions;
		const signal = this.#visitAbort.signal;
		const started = Date.now();
		const read = (async () => {
			try {
				const sessions = await this.#api.listSessions(this.profile.environmentId, signal);
				if (this.#stopped || signal.aborted || version !== this.#versions.sessions) return;
				this.#sessionsCursor = newestSession(sessions);
				this.#sessionsReadAt = started;
				this.#sessionsWholeReads += 1;
				this.store.set({ sessions, sessionsLoaded: true, sessionsError: undefined });
				if (!this.store.get().loading) await this.refreshGroups();
			} catch (error) {
				if (this.#stopped || signal.aborted || version !== this.#versions.sessions) return;
				this.store.set({
					sessionsLoaded: true,
					sessionsError: this.#lost(error) ? undefined : describeError(error),
				});
			}
		})();
		this.#sessionsFullRead = read;
		await read;
		if (this.#sessionsFullRead === read) this.#sessionsFullRead = undefined;
	}

	#lastParallelOpenRead: { sessionId: string; at: number } | undefined;

	#isOpenSessionActive(sessionId: string): boolean {
		if (this.#watchUntil > Date.now()) return true;
		const openSession = sessionById(this.store.get().sessions, sessionId);
		if (openSession?.staffAgentId) {
			const state = this.agentState(openSession.staffAgentId);
			if (state === "working" || state === "writing" || state === "computer") return true;
		}
		const conversation = this.conversations.get(sessionId)?.get();
		return Boolean(conversation && (conversation.sending || conversation.pending.length > 0));
	}

	async #sessionsChanged(): Promise<void> {
		if (this.#stopped || this.#suspended) return;
		if (this.#changedRead) {
			this.#changedAgain = true;
			return this.#changedRead;
		}
		const read = (async () => {
			do {
				this.#changedAgain = false;
				const open = this.#openSessionId;
				const lastParallel =
					open !== undefined && this.#lastParallelOpenRead?.sessionId === open ? this.#lastParallelOpenRead.at : 0;
				const parallelOpen =
					open !== undefined &&
					(typeof document === "undefined" || document.visibilityState !== "hidden") &&
					this.#isOpenSessionActive(open) &&
					Date.now() - lastParallel >= OPEN_PARALLEL_COOLDOWN_MS;
				// WHY: Overlap readSessionEvents with listSessions on active visible threads so agent replies paint in one RTT.
				if (parallelOpen) {
					this.#lastParallelOpenRead = { sessionId: open, at: Date.now() };
					this.#triggerOpenConversationRead(open);
				}
				const changed = await this.#readChangedSessions();
				if (this.#stopped || this.#suspended) return;
				const currentOpen = this.#openSessionId;
				if (
					currentOpen &&
					(!changed || changed.some((session) => session.sessionId === currentOpen)) &&
					!(parallelOpen && currentOpen === open)
				)
					this.#refreshOpenConversation();
				if (!changed || changed.some((session) => typeof session.executionScope?.roomId === "string"))
					this.#refreshMentionsSoon();
			} while (this.#changedAgain && !this.#stopped && !this.#suspended);
		})();
		this.#changedRead = read;
		try {
			await read;
		} finally {
			this.#changedRead = undefined;
		}
	}

	async #readChangedSessions(): Promise<HostedSession[] | undefined> {
		if (this.#sessionsFullRead) await this.#sessionsFullRead;
		if (this.#stopped || this.#suspended) return [];
		const cursor = this.#sessionsCursor;
		if (!cursor || Date.now() - this.#sessionsReadAt > SESSIONS_FULL_MS) {
			await this.refreshSessions();
			return undefined;
		}
		const since = Date.parse(cursor.time) - SESSIONS_OVERLAP_MS;
		const wholeReads = this.#sessionsWholeReads;
		const signal = this.#visitAbort.signal;
		try {
			const read = await this.#api.listSessions(
				this.profile.environmentId,
				signal,
				Number.isFinite(since) ? { time: new Date(since).toISOString(), id: NO_ID } : undefined,
			);
			if (this.#stopped || signal.aborted) return [];
			if (this.#sessionsFullRead || wholeReads !== this.#sessionsWholeReads) return undefined;
			const known = new Map(this.store.get().sessions.map((session) => [session.sessionId, session]));
			const changed = read.filter((session) => known.get(session.sessionId)?.updatedAt !== session.updatedAt);
			this.#sessionsCursor = newestSession(read, this.#sessionsCursor);
			if (changed.length)
				this.store.set((state) => ({ sessions: mergeSessions(state.sessions, changed), sessionsError: undefined }));
			else if (this.store.get().sessionsError) this.store.set({ sessionsError: undefined });
			if (
				!this.store.get().loading &&
				changed.some((session) => !session.staffAgentId && typeof session.executionScope?.roomId === "string")
			)
				await this.refreshGroups();
			return changed;
		} catch (error) {
			if (this.#stopped || signal.aborted) return [];
			this.store.set({ sessionsError: this.#lost(error) ? undefined : describeError(error) });
			return undefined;
		}
	}

	#lost(error: unknown): boolean {
		if (this.#stopped || !connectionLost(error)) return false;
		this.#connectionFailures += 1;
		if (!this.store.get().connectionLost) this.store.set({ connectionLost: true });
		this.#reconnect.lost();
		return true;
	}

	async #tryAgain(): Promise<boolean> {
		const failures = this.#connectionFailures;
		await this.refreshTeam();
		await Promise.all([this.refreshSessions(), this.refreshStaff(), this.refreshOrganization()]);
		if (this.#stopped || this.#connectionFailures !== failures) return false;
		this.store.set({ connectionLost: undefined });
		for (const listener of this.#invalidations) listener("sessions");
		if (this.#openSessionId) void this.loadConversation(this.#openSessionId);
		return true;
	}

	async refreshOrganization(): Promise<void> {
		if (this.#stopped || this.#suspended) return;
		const version = ++this.#versions.organization;
		const signal = this.#visitAbort.signal;
		try {
			const organization = await this.#api.getOrganization(this.profile.profileId, signal);
			if (this.#stopped || signal.aborted || version !== this.#versions.organization) return;
			this.store.set((state) => ({
				organization,
				organizationState: organization ? "ready" : "not-seeded",
				organizationError: undefined,
				hierarchy: buildCompanyHierarchy(organization, state.staff),
			}));
		} catch (error) {
			if (this.#stopped || signal.aborted || version !== this.#versions.organization) return;
			if (error instanceof CloudRpcError && error.missing) {
				this.store.set((state) => ({
					organizationState: "not-deployed",
					hierarchy: buildCompanyHierarchy(undefined, state.staff),
				}));
			} else if (!this.#lost(error)) {
				this.store.set({ organizationState: "error", organizationError: describeError(error) });
			}
		}
	}

	async refreshSidebar(): Promise<void> {
		if (this.#stopped || this.#suspended || this.store.get().sidebarUnavailable) return;
		const version = ++this.#versions.sidebar;
		const signal = this.#visitAbort.signal;
		try {
			const sidebar = await this.#api.readCompanySidebar(this.profile.profileId, signal);
			if (this.#stopped || signal.aborted || version !== this.#versions.sidebar || this.#sidebarPending) return;
			if (!deepEqual(this.store.get().sidebar, sidebar)) this.store.set({ sidebar });
			if (sidebar.own) {
				void this.refreshAppLayout();
				void this.refreshSurfaceRail();
			}
			this.#sidebarRealtime ??= this.#realtime?.followSidebar(() => this.#onHint("sidebar"));
		} catch (error) {
			if (this.#stopped || signal.aborted || version !== this.#versions.sidebar) return;
			if (error instanceof CloudRpcError && error.missing)
				this.store.set({ sidebarUnavailable: true, sidebar: undefined });
		}
	}

	sidebarRoster(): string[] {
		const cofounder = this.cofounderId();
		const agents = this.store
			.get()
			.staff.filter((agent) => agent.employmentStatus === "active" && agent.id !== cofounder)
			.map((agent) => agent.id);
		return this.store.get().sidebar?.groupChats ? [...agents, ...this.groupChatRooms().keys()] : agents;
	}

	groupChatRooms(): ReadonlyMap<string, HostedSession> {
		const sessions = this.store.get().sessions;
		if (this.#groupRooms?.sessions === sessions) return this.#groupRooms.rooms;
		const rooms = new Map<string, HostedSession>();
		const chats: { session: HostedSession; createdAtMs: number }[] = [];
		for (const session of sessions) {
			if (session.status === "open" && isGroupChat(session)) {
				chats.push({ session, createdAtMs: Date.parse(session.createdAt) });
			}
		}
		chats.sort(
			(a, b) =>
				a.createdAtMs - b.createdAtMs ||
				(a.session.sessionId < b.session.sessionId ? -1 : a.session.sessionId > b.session.sessionId ? 1 : 0),
		);
		for (const { session } of chats) {
			const roomId = String(session.executionScope?.roomId).toLowerCase();
			if (UUID_PATTERN.test(roomId) && !rooms.has(roomId)) rooms.set(roomId, session);
		}
		this.#groupRooms = { sessions, rooms };
		return rooms;
	}

	groupChatImages(): boolean | undefined {
		const state = this.store.get();
		if (state.sidebarUnavailable) return false;
		return state.sidebar ? state.sidebar.groupChats === true : this.#groupChatImagesRead;
	}

	async #groupChatImagesNow(): Promise<boolean | undefined> {
		const known = this.groupChatImages();
		if (known !== undefined) return known;
		try {
			const sidebar = await this.#api.readCompanySidebar(this.profile.profileId, this.signal);
			this.#groupChatImagesRead = sidebar.groupChats === true;
			void this.refreshSidebar();
		} catch (error) {
			if (error instanceof CloudRpcError && error.missing) this.#groupChatImagesRead = false;
		}
		return this.groupChatImages();
	}

	cofounderId(): string | undefined {
		const state = this.store.get();
		return (
			(state.organization ? this.staffById(state.organization.cofounder.staffAgentId)?.id : undefined) ??
			state.staff.find((agent) => agent.employmentStatus === "active" && agent.templateId === "co-founder")?.id
		);
	}

	useSectionsFile(folder: (signal: AbortSignal) => WebMemberFolder): void {
		this.#sectionsFolder = folder;
	}

	unassignedOrderLost(): boolean {
		const sidebar = this.store.get().sidebar;
		return this.#sectionsFolder !== undefined && sidebar?.own === undefined && sidebar?.unassignedOrder !== true;
	}

	ownSidebar(): boolean {
		const state = this.store.get();
		return Boolean(state.sidebar?.own && !state.sidebarUnavailable);
	}

	async resetSidebar(undo = false): Promise<boolean> {
		if (!this.ownSidebar()) return false;
		this.#resetting++;
		const reset = Promise.all([this.#appLayoutWrites, this.#surfaceRailWrites])
			.then(() => this.changeSidebar({ action: undo ? "undo_reset" : "reset" }))
			.then(async (done) => {
				if (done && !this.store.get().surfaceRailUnavailable) {
					this.#surfaceRailStale = true;
					void this.refreshSurfaceRail(true);
				}
				if (!done || this.store.get().appLayoutUnavailable) return done;
				this.#appLayoutStale = true;
				++this.#appLayoutReads;
				try {
					const read = await this.#api.readMemberAppLayout(this.profile.profileId, this.signal);
					if (!this.#stopped) this.store.set({ appLayout: read });
					this.#appLayoutStale = false;
				} catch (error) {
					if (error instanceof CloudRpcError && error.missing) {
						this.#appLayoutStale = false;
						this.store.set({ appLayoutUnavailable: true });
					}
				}
				return done;
			})
			.finally(() => {
				this.#resetting--;
			});
		this.#appLayoutWrites = reset.then(
			() => undefined,
			() => undefined,
		);
		this.#surfaceRailWrites = this.#appLayoutWrites;
		const done = await reset;
		if (done) void this.memberChats.refresh();
		return done;
	}

	appIconReader?: (app: string) => Promise<CompanyAppIcon[]>;
	appIconAccounts?: Pick<WebNativeSubscription, "listConnections" | "selectSessionAccount" | "sessionClaude">;
	readonly #iconReads = new Map<string, Promise<void>>();
	readonly #iconReadRetryAt = new Map<string, number>();
	#iconWatch?: ReturnType<typeof setInterval>;

	loadAppIcons(app: string, options?: { force?: boolean }): Promise<void> {
		const running = this.#iconReads.get(app);
		if (running || this.#stopped || !this.appIconReader) return running ?? Promise.resolve();
		if (!options?.force && (this.#iconReadRetryAt.get(app) ?? 0) > Date.now()) return Promise.resolve();
		const read = this.appIconReader(app)
			.then((icons) => {
				this.#iconReadRetryAt.delete(app);
				if (this.#stopped) return;
				const state = this.store.get();
				const drawing = state.appIconsDrawing?.[app];
				const done = drawing && icons.some((icon) => !drawing.known.includes(iconVersion(icon)));
				if (done || !deepEqual(state.appIcons?.[app], icons)) {
					this.store.set({
						appIcons: { ...state.appIcons, [app]: icons },
						...(done ? { appIconsDrawing: withoutKey(state.appIconsDrawing, app) } : {}),
					});
				}
			})
			.catch(() => {
				this.#iconReadRetryAt.set(app, Date.now() + APP_ICON_RETRY_MS);
			})
			.finally(() => this.#iconReads.delete(app));
		this.#iconReads.set(app, read);
		return read;
	}

	refreshAppIcons(): void {
		this.#iconReadRetryAt.clear();
		for (const app of Object.keys(this.store.get().appIcons ?? {})) void this.loadAppIcons(app, { force: true });
	}

	async requestAppIcons(app: CompanyApp): Promise<{ ok: true; agent: string } | { ok: false; reason: string }> {
		if (this.#stopped || !app.manifest) return { ok: false, reason: t("This company is no longer open.") };
		const state = this.store.get();
		const owner = app.manifest.owner
			? state.staff.find((agent) => agent.id === app.manifest?.owner && agent.employmentStatus === "active")
			: undefined;
		let sessionId: string | undefined;
		let name: string;
		try {
			if (owner) {
				sessionId = await this.openStaffConversation(owner);
				name = owner.displayName;
			} else {
				const opened = await this.openCofounderConversation();
				if (!opened.sessionId)
					return { ok: false, reason: opened.reason ?? t("The Co-Founder could not be reached.") };
				sessionId = opened.sessionId;
				name = this.staffById(this.cofounderId() ?? "")?.displayName ?? t("The Co-Founder");
			}
		} catch (error) {
			return { ok: false, reason: describeError(error) };
		}
		const text = t("Please draw 3 new icons for {name} (apps/{app}), from its name and what it shows.", {
			name: app.manifest.name,
			app: app.name,
		});
		const room = this.roomDrafts.room(sessionId);
		if (room) await room.refresh();
		const busy = () => {
			const now = this.conversation(sessionId, false).get();
			return (
				(room !== undefined && !room.usable()) ||
				Boolean((room?.draft(this.#userId)?.body ?? "").trim()) ||
				Boolean((now.draft ?? "").trim()) ||
				Boolean(now.attachments?.length) ||
				now.answering !== undefined ||
				Boolean(now.sending) ||
				Boolean(now.retrySend)
			);
		};
		const started = t("You have a message started to {agent}. Send or clear it, then press Generate icon again.", {
			agent: name,
		});
		if (this.#stopped) return { ok: false, reason: t("This company is no longer open.") };
		if (busy()) return { ok: false, reason: started };
		if (this.appIconAccounts) await chooseThreadAccount(this, this.appIconAccounts, sessionId);
		if (busy()) return { ok: false, reason: started };
		const known = (this.store.get().appIcons?.[app.name] ?? []).map(iconVersion);
		if (!(await this.sendNote(sessionId, text)))
			return {
				ok: false,
				reason: this.conversation(sessionId, false).get().sendError ?? t("The message could not be sent."),
			};
		this.store.set((now) => ({
			appIconsDrawing: { ...now.appIconsDrawing, [app.name]: { since: Date.now(), known } },
		}));
		this.#watchIcons();
		return { ok: true, agent: name };
	}

	#watchIcons(): void {
		if (this.#iconWatch) return;
		this.#iconWatch = setInterval(() => {
			const drawing = this.store.get().appIconsDrawing ?? {};
			const names = Object.keys(drawing);
			if (this.#stopped || !names.length) {
				clearInterval(this.#iconWatch);
				this.#iconWatch = undefined;
				return;
			}
			if (document.hidden) return;
			const now = Date.now();
			const stale = names.filter((name) => now - drawing[name]!.since > APP_ICONS_DRAWING_MS);
			if (stale.length)
				this.store.set((state) => ({
					appIconsDrawing: stale.reduce((all, name) => withoutKey(all, name), state.appIconsDrawing),
				}));
			for (const name of names) if (!stale.includes(name)) void this.loadAppIcons(name, { force: true });
		}, APP_ICONS_WATCH_MS);
	}

	resettingSidebar(): boolean {
		return this.#resetting > 0 || this.#appLayoutStale;
	}

	async refreshAppLayout(): Promise<void> {
		if (this.#stopped || this.#suspended || this.store.get().appLayoutUnavailable) return;
		const version = ++this.#appLayoutReads;
		const signal = this.#visitAbort.signal;
		try {
			const read = await this.#api.readMemberAppLayout(this.profile.profileId, signal);
			if (this.#stopped || signal.aborted || version !== this.#appLayoutReads || this.#appLayoutPending) return;
			this.#appLayoutStale = false;
			this.store.set({ appLayout: read });
		} catch (error) {
			if (this.#stopped || signal.aborted) return;
			if (error instanceof CloudRpcError && error.missing) this.store.set({ appLayoutUnavailable: true });
		}
	}

	async refreshSurfaceRail(force = false): Promise<void> {
		if (this.#stopped || this.#suspended || this.store.get().surfaceRailUnavailable) return;
		const version = ++this.#surfaceRailReads;
		const signal = this.#visitAbort.signal;
		try {
			const read = await this.#api.readMemberSurfaceRail(this.profile.profileId, signal);
			if (
				this.#stopped ||
				signal.aborted ||
				version !== this.#surfaceRailReads ||
				(this.#surfaceRailPending && !force)
			)
				return;
			this.#surfaceRailStale = false;
			if (!deepEqual(this.store.get().surfaceRail, read)) this.store.set({ surfaceRail: read });
		} catch (error) {
			if (this.#stopped || signal.aborted) return;
			if (error instanceof CloudRpcError && error.missing) {
				this.#surfaceRailStale = false;
				this.store.set({ surfaceRailUnavailable: true });
			}
		}
	}

	canArrangeSurfaces(): boolean {
		const state = this.store.get();
		return Boolean(state.surfaceRail && !state.surfaceRailUnavailable && !this.#resetting && !this.#surfaceRailStale);
	}

	async #commitMemberLayout<
		TLayout,
		TRead extends { readonly layout: TLayout; readonly updatedAt: string | null },
	>(options: {
		readonly current: TRead;
		readonly next: TLayout;
		readonly apply: (read: TRead) => Partial<CompanyState>;
		readonly getPending: () => number;
		readonly setPending: (count: number) => void;
		readonly bumpReads: () => void;
		readonly getQueue: () => Promise<string | null | undefined>;
		readonly setQueue: (queue: Promise<string | null | undefined>) => void;
		readonly save: (expected: string | null) => Promise<TRead>;
		readonly conflictCode: string;
		readonly conflictMessage: string;
		readonly failureMessage: string;
		readonly refresh: () => Promise<void>;
	}): Promise<boolean> {
		this.store.set({
			...options.apply({ ...options.current, layout: options.next }),
			railError: undefined,
			sidebarReset: undefined,
		});
		const behind = options.getPending() > 0;
		options.setPending(options.getPending() + 1);
		const write = options
			.getQueue()
			.then((last) => options.save(behind && last !== undefined ? last : options.current.updatedAt));
		options.setQueue(
			write.then(
				(read) => read.updatedAt,
				() => undefined,
			),
		);
		try {
			const read = await write;
			options.setPending(options.getPending() - 1);
			if (this.#stopped) return false;
			options.bumpReads();
			if (!options.getPending()) this.store.set(options.apply(read));
			void this.refreshSidebar();
			return true;
		} catch (error) {
			options.setPending(options.getPending() - 1);
			if (this.#stopped) return false;
			this.store.set({
				railError:
					error instanceof CloudRpcError && error.code === options.conflictCode
						? options.conflictMessage
						: options.failureMessage,
			});
			if (!options.getPending()) await options.refresh();
			return false;
		}
	}

	async changeSurfaceRail(next: SurfaceRailLayout): Promise<boolean> {
		const current = this.store.get().surfaceRail;
		if (this.#stopped || !current || !this.canArrangeSurfaces()) return false;
		return this.#commitMemberLayout({
			current,
			next,
			apply: (surfaceRail) => ({ surfaceRail }),
			getPending: () => this.#surfaceRailPending,
			setPending: (count) => {
				this.#surfaceRailPending = count;
			},
			bumpReads: () => {
				++this.#surfaceRailReads;
			},
			getQueue: () => this.#surfaceRailWrites,
			setQueue: (queue) => {
				this.#surfaceRailWrites = queue;
			},
			save: (expected) => this.#api.setMemberSurfaceRail(this.profile.profileId, next, expected),
			conflictCode: "QSR01",
			conflictMessage: t("Your interfaces changed in another tab. Try again."),
			failureMessage: t("The interfaces could not be arranged. Try again."),
			refresh: () => this.refreshSurfaceRail(),
		});
	}

	async changeAppLayout(next: MemberAppLayout): Promise<boolean> {
		const current = this.store.get().appLayout;
		if (this.#stopped || !current || this.#resetting || this.#appLayoutStale) return false;
		return this.#commitMemberLayout({
			current,
			next,
			apply: (appLayout) => ({ appLayout }),
			getPending: () => this.#appLayoutPending,
			setPending: (count) => {
				this.#appLayoutPending = count;
			},
			bumpReads: () => {
				++this.#appLayoutReads;
			},
			getQueue: () => this.#appLayoutWrites,
			setQueue: (queue) => {
				this.#appLayoutWrites = queue;
			},
			save: (expected) => this.#api.setMemberAppLayout(this.profile.profileId, next, expected),
			conflictCode: "QAL01",
			conflictMessage: t("Your apps changed in another tab. Try again."),
			failureMessage: t("The apps could not be arranged. Try again."),
			refresh: () => this.refreshAppLayout(),
		});
	}

	async changeSidebar(change: SidebarRequest): Promise<boolean> {
		const current = this.store.get();
		if (this.#stopped || !current.sidebar || current.sidebarUnavailable) return false;
		const request: SidebarRequest =
			current.sidebar.groupChats && (change.action === "set_pins" || change.action === "move_agent")
				? { ...change, groupChats: true }
				: change;
		const folder = this.#sectionsFolder;
		let send: () => Promise<CompanySidebar>;
		const roster = this.sidebarRoster();
		let drawn = applySidebarRequest(current.sidebar, request, roster);
		if (folder && current.sidebar.own === undefined && isSectionsRequest(request)) {
			const keeps = current.sidebar.unassignedOrder === true;
			let named: ReturnType<typeof sectionsChange>;
			try {
				named = sectionsChange(
					current.sidebar,
					request,
					keeps ? containerOrder(drawn, undefined, roster) : undefined,
				);
			} catch (error) {
				this.store.set({ railError: sidebarRefusal(error, request) });
				return false;
			}
			if (!keeps)
				drawn = {
					...drawn,
					placements: Object.fromEntries(Object.entries(drawn.placements).filter(([, place]) => place.sectionId)),
				};
			send = () => this.#writeSections(folder, named, "unpin" in request && request.unpin === true);
		} else send = () => this.#api.manageCompanySidebar(this.profile.profileId, request);
		this.store.set({
			sidebar: drawn,
			railError: undefined,
			sidebarReset: request.action === "undo_reset" ? current.sidebarReset : undefined,
		});
		this.#sidebarPending++;
		const write = this.#sidebarWrites.then(send);
		this.#sidebarWrites = write.catch(() => {});
		try {
			const sidebar = await write;
			this.#sidebarPending--;
			if (this.#stopped) return false;
			++this.#versions.sidebar;
			if (!this.#sidebarPending) this.store.set({ sidebar });
			return true;
		} catch (error) {
			this.#sidebarPending--;
			if (this.#stopped) return false;
			this.store.set({ railError: sidebarRefusal(error, request) });
			if (!this.#sidebarPending) await this.refreshSidebar();
			return false;
		}
	}

	async #writeSections(
		folder: (signal: AbortSignal) => WebMemberFolder,
		change: ReturnType<typeof sectionsChange>,
		unpin: boolean,
	): Promise<CompanySidebar> {
		const signal = this.#abort.signal;
		const check = () => signal.throwIfAborted();
		const client = folder(signal);
		const rooms = this.groupChatRooms();
		const words = (id: string) => this.staffById(id)?.displayName ?? rooms.get(id)?.title;
		await rewriteStateFile(
			client,
			{
				locate: async () => SECTIONS_PATH,
				rewrite: (text) => rewriteSectionsFile(text, change, words),
				key: () => `web:sidebar-sections:${crypto.randomUUID()}`,
				gone: t("This company has no sections file."),
				failure: t("The sidebar could not be changed. Try again."),
			},
			signal,
			check,
		);
		const sidebar = await this.#api.readCompanySidebar(this.profile.profileId, this.signal);
		check();
		const item =
			change.action === "move" ? change.item : change.action === "create_section" ? change.item : undefined;
		if (!unpin || !item || !sidebar.pinned.includes(item)) return sidebar;
		return this.#api.manageCompanySidebar(this.profile.profileId, {
			action: "set_pins",
			order: sidebar.pinned.filter((pinned) => pinned !== item),
			...(sidebar.groupChats ? { groupChats: true as const } : {}),
		});
	}

	reportRailError(text: string | undefined): void {
		if (!this.#stopped) this.store.set({ railError: text });
	}

	async refreshActivity(): Promise<void> {
		if (this.#stopped || this.#suspended) return;
		const version = ++this.#versions.activity;
		const signal = this.#visitAbort.signal;
		try {
			const activity = await this.#api.listStaffActivity(this.profile.environmentId, signal);
			if (this.#stopped || signal.aborted || version !== this.#versions.activity) return;
			const current = this.store.get();
			const recoveries = stillFailed(current.recoveries, activity);
			if (!deepEqual(current.activity, activity) || recoveries !== current.recoveries) {
				this.store.set({ activity, recoveries });
			}
			if (activity.some((item) => item.activity !== "needs_attention")) this.#watchWork(6_000);
			this.#settleStops();
			void this.#readRecoveries(activity);
		} catch {
			/* WHY: Activity is an indicator; transient read errors must not block the company. */
		}
	}

	async #readRecoveries(activity: HostedStaffExecutionActivity[]): Promise<void> {
		if (this.#recoveriesMissing || this.#stopped || this.#suspended) return;
		const now = performance.now();
		const failed = new Set(activity.filter(isFailedRun).map((row) => row.runId));
		for (const runId of this.#recoveryReads.keys()) if (!failed.has(runId)) this.#recoveryReads.delete(runId);
		const due = [...failed].filter((runId) => (this.#recoveryReads.get(runId)?.due ?? 0) <= now);
		if (!due.length) return;
		const signal = this.#visitAbort.signal;
		const answers = await Promise.all(
			due.map((runId) => {
				const request = (this.#recoveryReads.get(runId)?.request ?? 0) + 1;
				this.#recoveryReads.set(runId, { due: Number.POSITIVE_INFINITY, request });
				return this.#api.getRunRecovery(runId, signal).then(
					(recovery) => ({ runId, request, recovery }),
					(error: unknown) => ({ runId, request, error }),
				);
			}),
		);
		if (this.#stopped) return;
		if (signal.aborted) {
			for (const answer of answers) {
				const entry = this.#recoveryReads.get(answer.runId);
				if (entry?.request === answer.request) entry.due = 0;
			}
			return;
		}
		const read: HostedRunRecovery[] = [];
		for (const answer of answers) {
			const entry = this.#recoveryReads.get(answer.runId);
			if (entry?.request !== answer.request) continue;
			if ("recovery" in answer) {
				const { recovery } = answer;
				const changes = recovery.proposalId !== undefined || recovery.unsettledOperations > 0;
				entry.due = changes ? performance.now() + RECOVERY_RECHECK_MS : Number.POSITIVE_INFINITY;
				read.push(recovery);
			} else if (answer.error instanceof CloudRpcError && answer.error.missing) {
				this.#recoveriesMissing = true;
			} else {
				entry.due = performance.now() + RECOVERY_RETRY_MS;
			}
		}
		const known = this.store.get().recoveries;
		const changed = read.filter((recovery) => !deepEqual(known[recovery.runId], recovery));
		if (changed.length)
			this.store.set((state) => {
				const recoveries = { ...state.recoveries };
				for (const recovery of changed) recoveries[recovery.runId] = recovery;
				return { recoveries: stillFailed(recoveries, state.activity) };
			});
		this.#settleStops();
	}

	#settleStops(): void {
		const { activity, recoveries, acknowledgedRuns, team, accessLost } = this.store.get();
		if (!team?.capabilities.write || accessLost) return;
		for (const row of activity) {
			const recovery = recoveries[row.runId];
			if (row.jobStatus !== "cancelled" || !isFailedRun(row) || !recovery || recovery.proposalId) continue;
			if (acknowledgedRuns?.[row.runId]) continue;
			void this.dismissFailedRun(row.runId, { refresh: false }).then(
				() => this.refreshActivity(),
				() => undefined,
			);
		}
	}

	#recheckRecovery(runId: string): void {
		const entry = this.#recoveryReads.get(runId);
		if (entry) entry.due = 0;
	}

	async groupDetails(sessionId: string, viewSignal: AbortSignal): Promise<GroupChatDetails> {
		return withAbortScopes([this.signal, viewSignal], async (signal) => {
			const current = () => {
				signal.throwIfAborted();
				const state = this.store.get();
				const session = sessionById(state.sessions, sessionId);
				if (
					state.accessLost ||
					!state.team?.capabilities.read ||
					state.team.profileId !== this.profile.profileId ||
					!session ||
					session.staffAgentId ||
					typeof session.executionScope?.roomId !== "string" ||
					session.profileId !== this.profile.profileId ||
					session.environmentId !== this.profile.environmentId
				)
					throw new Error(t("This group chat is no longer available."));
				return session;
			};
			const session = current();
			const details = await readGroupChatDetails(this.#api.cloud, session, signal);
			if (current().executionScope?.roomId !== session.executionScope?.roomId)
				throw new Error(t("This group chat has changed. Open its details again."));
			const previous = this.store.get().groups?.[details.roomId];
			const latest =
				previous &&
				previous.roomId === details.roomId &&
				previous.sessionId === details.sessionId &&
				previous.environmentId === details.environmentId &&
				previous.version > details.version
					? previous
					: details;
			this.store.set((state) => ({ groups: { ...state.groups, [details.roomId]: latest } }));
			return latest;
		});
	}

	async refreshGroups(): Promise<void> {
		const state = this.store.get();
		const profile = this.profile;
		const canRead = () => {
			const current = this.store.get();
			return (
				!this.#stopped &&
				!this.#suspended &&
				!current.accessLost &&
				Boolean(current.team?.capabilities.read) &&
				current.team?.profileId === profile.profileId &&
				this.profile.profileId === profile.profileId &&
				this.profile.environmentId === profile.environmentId
			);
		};
		if (!canRead()) return;
		const version = ++this.#versions.groups;
		const signal = this.#visitAbort.signal;
		const sessions = state.sessions.filter(
			(session) =>
				!session.staffAgentId &&
				typeof session.executionScope?.roomId === "string" &&
				session.profileId === profile.profileId &&
				session.environmentId === profile.environmentId,
		);
		if (!sessions.length) {
			if (Object.keys(state.groups ?? {}).length > 0 || state.groupsError !== undefined) {
				this.store.set({ groups: {}, groupsError: undefined });
			}
			return;
		}
		try {
			const rooms = await listGroupChatDetails(this.#api.cloud, profile.profileId, signal);
			if (!canRead() || signal.aborted || version !== this.#versions.groups) return;
			const current = this.store.get();
			const groups: Record<string, GroupChatDetails> = {};
			for (const room of rooms) {
				const session = sessionById(current.sessions, room.sessionId);
				if (
					!session ||
					session.staffAgentId ||
					session.profileId !== profile.profileId ||
					session.environmentId !== profile.environmentId ||
					session.executionScope?.roomId !== room.roomId ||
					room.environmentId !== profile.environmentId
				)
					continue;
				const previous = current.groups?.[room.roomId];
				groups[room.roomId] =
					previous &&
					previous.roomId === room.roomId &&
					previous.sessionId === room.sessionId &&
					previous.environmentId === room.environmentId &&
					previous.version > room.version
						? previous
						: room;
			}
			if (!deepEqual(current.groups, groups) || current.groupsError !== undefined) {
				this.store.set({ groups, groupsError: undefined });
			}
		} catch (error) {
			if (canRead() && !signal.aborted && version === this.#versions.groups) {
				const groupsError = describeError(error);
				if (this.store.get().groupsError !== groupsError) this.store.set({ groupsError });
			}
		}
	}

	groupAgents(sessionId: string): HostedStaffAgent[] {
		const state = this.store.get();
		if (
			this.#stopped ||
			state.accessLost ||
			!state.team?.capabilities.read ||
			state.team.profileId !== this.profile.profileId
		)
			return [];
		const session = sessionById(state.sessions, sessionId);
		const roomId = session?.executionScope?.roomId;
		if (
			!session ||
			session.staffAgentId ||
			typeof roomId !== "string" ||
			session.profileId !== this.profile.profileId ||
			session.environmentId !== this.profile.environmentId
		)
			return [];
		const room = state.groups?.[roomId];
		if (
			!room ||
			room.roomId !== roomId ||
			room.sessionId !== sessionId ||
			room.environmentId !== session.environmentId
		)
			return [];
		return room.members.flatMap((member) => {
			const agent = member.kind === "staff_agent" ? this.staffById(member.id) : undefined;
			return agent?.employmentStatus === "active" && agent.profileId === this.profile.profileId ? [agent] : [];
		});
	}

	showLook(agentId: string, look: FigureChoice | undefined): void {
		const shown = this.store.get().looks?.[agentId];
		if (shown?.figure === look?.figure && shown?.color === look?.color) return;
		this.store.set((state) => {
			const looks = { ...(state.looks ?? {}) };
			if (look) looks[agentId] = look;
			else delete looks[agentId];
			return { looks };
		});
	}

	staffById(id: string | undefined): HostedStaffAgent | undefined {
		return id ? staffIndex(this.store.get().staff).get(id) : undefined;
	}

	memberName(userId: string | undefined): string {
		if (!userId) return t("Member");
		if (userId === this.#userId) return t("You");
		const members = this.store.get().team?.members;
		return (members ? teamMemberNames(members).get(userId) : undefined) ?? t("Member");
	}

	#newestActivity(staffAgentId: string | undefined): HostedStaffExecutionActivity | undefined {
		return staffAgentId ? activityIndex(this.store.get().activity).newest.get(staffAgentId) : undefined;
	}

	#earlierFailure(staffAgentId: string | undefined): HostedStaffExecutionActivity | undefined {
		return staffAgentId ? activityIndex(this.store.get().activity).earlierFailed.get(staffAgentId) : undefined;
	}

	activityFor(staffAgentId: string | undefined): HostedStaffExecutionActivity | undefined {
		const row = this.#newestActivity(staffAgentId);
		if (!row || !isFailedRun(row)) return row;
		const state = this.store.get();
		const recovery = state.recoveries[row.runId];
		if (recovery?.proposalId) return row;
		return state.acknowledgedRuns?.[row.runId] || (row.jobStatus === "cancelled" && recovery) ? undefined : row;
	}

	agentState(staffAgentId: string | undefined): AgentState {
		const row = this.activityFor(staffAgentId);
		const waiting = this.waitingFor(staffAgentId) !== undefined;
		if (!row) return waiting ? "decision" : "idle";
		if (pausedNow(row)) return waiting ? "decision" : "idle";
		if (row.activity !== "needs_attention") {
			if (row.jobStatus === "leased" && row.phase === "writing") return "writing";
			return this.atComputer(staffAgentId) ? "computer" : "working";
		}
		if (waiting || !isFailedRun(row)) return "decision";
		return row.jobStatus === "cancelled" || this.store.get().recoveries[row.runId]?.proposalId
			? "decision"
			: "failed";
	}

	atComputer(staffAgentId: string | undefined): AgentAtComputer | undefined {
		if (!staffAgentId) return undefined;
		const entry = this.store.get().atComputers?.[staffAgentId];
		return entry && entry.until > Date.now() ? entry : undefined;
	}

	waitingFor(staffAgentId: string | undefined): { count: number; what?: string; kind?: WaitingKind } | undefined {
		if (!staffAgentId) return undefined;
		const state = this.store.get();
		const work = state.waitingOnMe?.[staffAgentId];
		if (work)
			return {
				count: work.count,
				...(work.what ? { what: work.what } : {}),
				...(work.kind ? { kind: work.kind } : {}),
			};
		const approvals = state.approvals?.[staffAgentId];
		return approvals ? { count: approvals } : undefined;
	}

	agentsWaitingOnMe(): number {
		return this.store
			.get()
			.staff.filter((agent) => agent.employmentStatus === "active" && this.waitingFor(agent.id) !== undefined)
			.length;
	}

	pausedRunFor(staffAgentId: string | undefined): HostedStaffExecutionActivity | undefined {
		const row = this.activityFor(staffAgentId);
		return row && pausedNow(row) ? row : undefined;
	}

	async movePausedRun(runId: string, connectionId: string): Promise<void> {
		if (this.#stopped) return;
		try {
			await this.#api.movePausedRun(runId, connectionId);
		} finally {
			if (!this.#stopped) await this.refreshActivity();
		}
		if (!this.#stopped) this.#watchWork(20_000);
	}

	failedRunFor(staffAgentId: string | undefined): FailedRun | undefined {
		const current = this.activityFor(staffAgentId);
		if (current && isFailedRun(current)) return this.#failedRun(current);
		const earlier = this.#earlierFailure(staffAgentId);
		if (!earlier || this.store.get().acknowledgedRuns?.[earlier.runId]) return undefined;
		const failed = this.#failedRun(earlier);
		return failed && { ...failed, earlier: true };
	}

	#failedRun(row: HostedStaffExecutionActivity): FailedRun | undefined {
		const recovery = this.store.get().recoveries[row.runId];
		if (row.jobStatus === "cancelled" && !recovery?.proposalId) return undefined;
		return recovery ? { activity: row, recovery } : { activity: row };
	}

	canRetryFailedRun(failed: FailedRun): boolean {
		const state = this.store.get();
		const recovery = failed.recovery;
		if (!state.team?.capabilities.write || state.accessLost || recovery?.proposalId) return false;
		if (failed.activity.jobStatus === "cancelled") return false;
		if ((recovery?.unsettledOperations ?? 0) > 0 || recovery?.durableOutcome) return false;
		if (failed.activity.sourceKind === "session_turn")
			return (
				(recovery?.paidByChatgptPlan !== true && recovery?.provider !== "anthropic") ||
				recovery.requestedByUserId === this.#userId.toLowerCase()
			);
		return failed.activity.sourceKind === "room_delivery" && !state.roomRetryUnavailable;
	}

	async retryFailedRun(runId: string, sessionId: string): Promise<void> {
		if (this.#stopped || this.store.get().runRetries?.[runId]?.pending) return;
		const failed = this.store.get().activity.find((row) => row.runId === runId);
		if (!failed) return;
		const mark = (value: { pending: boolean; error?: string } | undefined) => {
			const runRetries = { ...(this.store.get().runRetries ?? {}) };
			if (value) runRetries[runId] = value;
			else delete runRetries[runId];
			this.store.set({ runRetries });
		};
		mark({ pending: true });
		try {
			if (failed.sourceKind === "session_turn")
				await this.#payCard(sessionId, undefined, () => this.#api.retryFailedRun(runId));
			else {
				const payer = cardPayer(this.conversation(sessionId, false).get());
				if (!payer) {
					mark({ pending: false, error: t("Select an active model account, then try again.") });
					return;
				}
				await this.#payCard(sessionId, payer, (chosen) => this.#api.retryRoomDelivery(runId, chosen));
			}
			mark(undefined);
		} catch (error) {
			if (this.#stopped) return;
			if (error instanceof CloudRpcError && error.missing) {
				mark({ pending: false, error: t("Trying again is not available yet. Send the message again instead.") });
				this.store.set({ roomRetryUnavailable: true });
			} else mark({ pending: false, error: retryRefusal(error) });
			if (claudeRefused(error) || error instanceof CardRefusal) void this.loadConversation(sessionId);
		} finally {
			this.#recheckRecovery(runId);
			await this.refreshActivity();
		}
	}

	async dismissFailedRun(runId: string, options: { refresh?: boolean } = {}): Promise<void> {
		if (this.#stopped) return;
		const mark = (acknowledged: boolean) =>
			this.store.set((state) => {
				const acknowledgedRuns = { ...(state.acknowledgedRuns ?? {}) };
				if (acknowledged) acknowledgedRuns[runId] = true;
				else delete acknowledgedRuns[runId];
				return { acknowledgedRuns };
			});
		mark(true);
		const { team, accessLost } = this.store.get();
		if ((team && !team.capabilities.write) || accessLost) return;
		try {
			await this.#api.acknowledgeFailedRun(runId);
		} catch (error) {
			if (this.#stopped) return;
			if (error instanceof CloudRpcError && error.status !== 401 && error.status !== 403) {
				await this.#api.discardFailedRun(runId).catch(() => undefined);
			} else {
				mark(false);
				throw error;
			}
		} finally {
			if (!this.#stopped && options.refresh !== false) {
				this.#recheckRecovery(runId);
				await this.refreshActivity();
			}
		}
	}

	#dismissFailureFor(sessionId: string): void {
		const state = this.store.get();
		const session = sessionById(state.sessions, sessionId);
		const current = this.#newestActivity(session?.staffAgentId);
		const row = current && isFailedRun(current) ? current : this.#earlierFailure(session?.staffAgentId);
		const recovery = row ? state.recoveries[row.runId] : undefined;
		if (
			row &&
			recovery &&
			row.sourceKind !== "proposal_review" &&
			!recovery.proposalId &&
			!state.acknowledgedRuns?.[row.runId]
		)
			void this.dismissFailedRun(row.runId, { refresh: false }).catch(() => undefined);
	}

	primarySessionFor(staffAgentId: string): HostedSession | undefined {
		const sessions = this.store.get().sessions.filter((session) => session.staffAgentId === staffAgentId);
		return sessions.find(isAgentThreadSession) ?? sessions.find(isPrimaryStaffSession);
	}

	async openStaffConversation(agent: HostedStaffAgent): Promise<string> {
		if (this.#stopped) throw new Error(t("This company is no longer open."));
		const existing = this.primarySessionFor(agent.id);
		if (existing) return existing.sessionId;
		const thread = await this.#api.agentThread(this.profile.environmentId, agent.id);
		await this.refreshSessions();
		return thread.sessionId;
	}

	async openCofounderConversation(): Promise<{ sessionId?: string; reason?: string }> {
		if (this.#stopped) return { reason: t("This company is no longer open.") };
		const { organization, organizationState, team, sessions, staff } = this.store.get();
		const cofounderId =
			organization?.cofounder.staffAgentId ??
			staff.find((agent) => agent.templateId === "co-founder" && agent.employmentStatus === "active")?.id;
		if (!cofounderId) {
			if (organizationState === "not-deployed") {
				return {
					reason: t(
						"The organization kernel (Order 0) is not deployed on this cloud yet, so there is no Co-Founder home here.",
					),
				};
			}
			return {
				reason: t("This company has no Co-Founder yet. The cloud seeds one when Order 0 bootstraps the company."),
			};
		}
		if (organization?.cofounder.memberSessionId) return { sessionId: organization.cofounder.memberSessionId };
		const thread = sessions.find((session) => session.staffAgentId === cofounderId && isAgentThreadSession(session));
		if (thread) return { sessionId: thread.sessionId };
		if (!team?.capabilities.read) return { reason: t("This company is not readable.") };
		try {
			const handle = await this.#api.agentThread(this.profile.environmentId, cofounderId);
			await this.refreshSessions();
			return { sessionId: handle.sessionId };
		} catch (error) {
			if (error instanceof CloudRpcError && error.missing) {
				return { reason: t("Agent threads are not deployed on this cloud yet.") };
			}
			return { reason: describeError(error) };
		}
	}

	conversation(sessionId: string, load = true): Store<ConversationState> {
		let store = this.conversations.get(sessionId);
		if (store) {
			this.conversations.delete(sessionId);
			this.conversations.set(sessionId, store);
			if (load && !this.#stopped && !this.#suspended) {
				const state = store.get();
				const stale = this.#staleConversations.delete(sessionId);
				if (
					stale ||
					(!this.#conversationLoads.has(sessionId) && state.loading && !state.complete && !state.error)
				) {
					void this.loadConversation(sessionId);
				}
			}
		} else {
			store = new Store<ConversationState>({
				sessionId,
				events: [],
				pending: [],
				projection: { items: [], hiddenCount: 0, lastSequence: 0 },
				loading: true,
				complete: false,
				sending: false,
				optimistic: [],
			});
			this.conversations.set(sessionId, store);
			this.#pruneConversations(sessionId);
			if (load && !this.#suspended) void this.loadConversation(sessionId);
		}
		return store;
	}

	setOpenSession(sessionId: string | undefined): void {
		this.#openSessionId = sessionId;
		if (sessionId) {
			const existing = this.conversations.get(sessionId);
			if (existing) {
				this.conversations.delete(sessionId);
				this.conversations.set(sessionId, existing);
				if (!this.#stopped && !this.#suspended) {
					const stale = this.#staleConversations.delete(sessionId);
					const state = existing.get();
					if (
						stale ||
						(!this.#conversationLoads.has(sessionId) &&
							!state.complete &&
							(state.loading || state.error !== undefined))
					) {
						void this.loadConversation(sessionId);
					}
				}
			}
		}
		this.#pruneConversations(sessionId);
		this.#trackOpen();
		this.#seeMentions();
	}

	#pruneConversations(protectedId?: string): void {
		if (this.conversations.size <= MAX_CACHED_CONVERSATIONS) return;
		for (const [id, store] of [...this.conversations]) {
			if (this.conversations.size <= MAX_CACHED_CONVERSATIONS) break;
			if (
				id === protectedId ||
				id === this.#openSessionId ||
				this.#conversationLoads.has(id) ||
				store.listenerCount > 0
			)
				continue;
			const state = store.get();
			if (
				state.optimistic.length > 0 ||
				Boolean(state.draft) ||
				Boolean(state.attachments?.length) ||
				state.sending ||
				Boolean(state.retrySend) ||
				state.answering !== undefined ||
				Boolean(state.interactionAnswers && Object.keys(state.interactionAnswers).length > 0) ||
				Boolean(state.interactionError) ||
				Boolean(state.sendError) ||
				Boolean(state.discardingProposals?.length) ||
				Boolean(state.earlierLoading) ||
				Boolean(state.earlierError) ||
				Boolean(state.quoteRecords?.length)
			)
				continue;
			store.dispose();
			this.conversations.delete(id);
			this.#staleConversations.delete(id);
			this.#conversationReadAt.delete(id);
			this.#readBackFor.delete(id);
		}
	}

	setOpenPlace(place: string | undefined): void {
		this.#openPlace = place;
		this.#trackOpen();
	}

	presentIn(sessionId: string): { userId: string; name: string }[] {
		return this.#peopleWhere((at) => at.sessionId === sessionId);
	}

	peopleByPlace(): Map<string, { userId: string; name: string }[]> {
		const places = new Map<string, { userId: string; name: string }[]>();
		const state = this.store.get();
		const seen = new Set<string>();
		for (const member of state.here ?? []) {
			const place = parsePresenceValue(member.staffAgentId).place;
			if (!place || member.userId === this.#userId || seen.has(`${member.userId} ${place}`)) continue;
			seen.add(`${member.userId} ${place}`);
			const list = places.get(place) ?? [];
			list.push({ userId: member.userId, name: this.#memberName(member.userId, member.name) });
			places.set(place, list);
		}
		return places;
	}

	#memberName(userId: string, fallback: string): string {
		const members = this.store.get().team?.members;
		return (members ? teamMemberNames(members).get(userId) : undefined) ?? fallback;
	}

	#peopleWhere(test: (at: { sessionId?: string; place?: string }) => boolean): { userId: string; name: string }[] {
		const seen = new Map<string, { userId: string; name: string }>();
		for (const member of this.store.get().here ?? [])
			if (
				member.userId !== this.#userId &&
				!seen.has(member.userId) &&
				test(parsePresenceValue(member.staffAgentId))
			)
				seen.set(member.userId, { userId: member.userId, name: this.#memberName(member.userId, member.name) });
		return [...seen.values()];
	}

	#mergeSeenLive(summaries: Readonly<Record<string, MemberChatSummary>>): Readonly<Record<string, MemberChatSummary>> {
		if (this.#seenLiveAt.size === 0) return summaries;
		let changed = false;
		const next: Record<string, MemberChatSummary> = { ...summaries };
		for (const [userId, chat] of Object.entries(summaries)) {
			const liveAt = this.#seenLiveAt.get(userId);
			if (liveAt === undefined) continue;
			const parsed = chat.lastSeenAt ? Date.parse(chat.lastSeenAt) : Number.NaN;
			if (Number.isFinite(parsed) && parsed >= liveAt) {
				this.#seenLiveAt.delete(userId);
				continue;
			}
			next[userId] = { ...chat, lastSeenAt: new Date(liveAt).toISOString() };
			changed = true;
		}
		return changed ? next : summaries;
	}

	#onPresenceMembers(members: PresenceMember[]): void {
		if (this.#stopped) return;
		const others = members.filter((member) => member.userId !== this.#userId);
		const previousActive = new Set(
			(this.store.get().here ?? []).filter((member) => member.staffAgentId !== null).map((member) => member.userId),
		);
		const nextActive = new Set(
			others.filter((member) => member.staffAgentId !== null).map((member) => member.userId),
		);
		const now = Date.now();
		let leftActive = false;
		for (const userId of nextActive) this.#seenLiveAt.set(userId, now);
		for (const userId of previousActive) {
			if (nextActive.has(userId)) continue;
			this.#seenLiveAt.set(userId, now);
			leftActive = true;
		}
		const summaries = this.store.get().memberChats;
		const merged = leftActive && summaries ? this.#mergeSeenLive(summaries) : undefined;
		this.store.set(merged ? { here: others, memberChats: merged } : { here: others });
		if (leftActive && (typeof document === "undefined" || document.visibilityState !== "hidden"))
			void this.memberChats.refresh();
	}

	#joinPresence(): void {
		const team = this.store.get().team;
		if (this.#stopped || !team?.members.some((member) => member.userId !== this.#userId)) return;
		if (!this.#presenceWatching) {
			this.#presenceWatching = true;
			if (!this.#activity) {
				this.#ownedActivity = watchActivity();
				this.#activity = this.#ownedActivity;
			}
			if (typeof document !== "undefined")
				document.addEventListener("visibilitychange", () => this.#syncPresence(), { signal: this.signal });
			const stopActivity = this.#activity.subscribe(() => this.#syncPresence());
			this.signal.addEventListener("abort", stopActivity, { once: true });
			const stopStore = this.store.subscribe(() => this.#trackOpen());
			this.signal.addEventListener("abort", stopStore, { once: true });
		}
		this.#syncPresence();
	}

	#syncPresence(): void {
		if (this.#stopped || this.#suspended || !this.#presenceWatching) return;
		const visible = typeof document === "undefined" || document.visibilityState !== "hidden";
		if (!visible) {
			this.#trackOpen();
			if (this.#presence && this.#hiddenPresenceTimer === undefined) {
				this.#hiddenPresenceTimer = setTimeout(() => {
					this.#hiddenPresenceTimer = undefined;
					if (this.#stopped || (typeof document !== "undefined" && document.visibilityState !== "hidden")) return;
					const presence = this.#presence;
					this.#presence = undefined;
					this.#tracked = null;
					this.#present = false;
					void presence?.stop().catch(() => {});
					this.store.set({ here: [] });
				}, HIDDEN_PRESENCE_LEAVE_MS);
			}
			return;
		}
		if (this.#hiddenPresenceTimer !== undefined) {
			clearTimeout(this.#hiddenPresenceTimer);
			this.#hiddenPresenceTimer = undefined;
		}
		if (!this.#presence) {
			try {
				this.#presence = this.#api.joinPresence(
					this.profile.profileId,
					(members) => this.#onPresenceMembers(members),
					() => {},
				);
			} catch {
				return;
			}
			this.#tracked = null;
			this.#present = false;
		}
		this.#trackOpen();
	}

	#trackOpen(): void {
		if (!this.#presence || this.#stopped || this.#suspended) return;
		const visible = typeof document === "undefined" || document.visibilityState !== "hidden";
		const active = visible && this.#activity?.active === true;
		const sessionId = this.#openSessionId;
		const place = sessionId ? sessionPlace(sessionById(this.store.get().sessions, sessionId)) : this.#openPlace;
		const open = visible ? presenceValue(sessionId, place) : null;
		if (!active && this.#present) {
			this.#present = false;
			this.#presence.setPresent?.(false);
		}
		if (open !== this.#tracked) {
			this.#tracked = open;
			this.#presence.setOpenThread(open);
		}
		if (active && !this.#present) {
			this.#present = true;
			this.#presence.setPresent?.(true);
		}
	}

	loadConversation(sessionId: string, options: { eventsOnly?: boolean } = {}): Promise<void> {
		if (this.#stopped || this.#suspended) return Promise.resolve();
		const full = !options.eventsOnly;
		const existing = this.#conversationLoads.get(sessionId);
		if (existing) {
			existing.repeat = true;
			existing.full ||= full;
			return existing.promise;
		}
		const request = { repeat: false, full, promise: Promise.resolve() };
		this.#conversationLoads.set(sessionId, request);
		request.promise = this.#loadConversation(sessionId, request).finally(() =>
			this.#conversationLoads.delete(sessionId),
		);
		return request.promise;
	}

	async #loadConversation(sessionId: string, request: { repeat: boolean; full: boolean }): Promise<void> {
		const store = this.conversations.get(sessionId);
		if (!store) return;
		do {
			const signal = this.#visitAbort.signal;
			if (this.#stopped || signal.aborted) return;
			request.repeat = false;
			const known = store.get();
			const full = request.full || !known.complete;
			request.full = false;
			let events: HostedSessionEvent[] = known.events;
			let copiedEvents = false;
			let places: Map<number, number> | undefined;
			let added = false;
			let replaced = false;
			const add = (read: readonly HostedSessionEvent[]) => {
				if (!read.length) return;
				if (!places) places = new Map(events.map((event, place) => [event.sequence, place]));
				for (const event of read) {
					const place = places.get(event.sequence);
					if (place === undefined) {
						if (!copiedEvents) {
							events = [...events];
							copiedEvents = true;
						}
						places.set(event.sequence, events.length);
						events.push(event);
						added = true;
					} else if (erasedCopy(events[place], event)) {
						if (!copiedEvents) {
							events = [...events];
							copiedEvents = true;
						}
						events[place] = event;
						replaced = true;
					}
				}
			};
			let hasEarlier: boolean | undefined;
			let failed = false;
			const live = () => !this.#stopped && !signal.aborted && !failed;
			const readForward = async (from: number): Promise<boolean> => {
				let after = from;
				for (;;) {
					const page = await this.#api.readSessionEvents(sessionId, after, EVENT_PAGE, signal);
					if (!live()) return false;
					add(page);
					if (page.length < EVENT_PAGE) return true;
					const next = page[page.length - 1]?.sequence ?? after;
					if (next <= after) throw new Error(t("The transcript cursor did not advance."));
					after = next;
				}
			};
			const readEvents = async (): Promise<boolean> => {
				if (!known.events.length && !this.#tailMissing) {
					try {
						const read = await this.#readTail(sessionId, [], undefined, live, signal);
						if (!read) return false;
						add(read.events);
						hasEarlier = read.hasEarlier;
						return true;
					} catch (error) {
						if (!missingTailRead(error) || !live()) throw error;
						this.#tailMissing = true;
					}
				}
				return readForward(known.projection.lastSequence);
			};
			const readPending = async (): Promise<PendingSessionInput[] | undefined> => {
				const pending: PendingSessionInput[] = [];
				let position = 0;
				for (;;) {
					const page = await this.#api.listSessionInputs(sessionId, position, 100, signal);
					if (!live()) return undefined;
					pending.push(...page.items);
					if (!page.hasMore) return pending;
					if (page.nextAfterPosition <= position || !page.items.length)
						throw new Error(t("The input cursor did not advance."));
					position = page.nextAfterPosition;
				}
			};
			const current = () => (store.get().events === known.events ? events : mergeEvents(store.get().events, events));
			const session = sessionById(this.store.get().sessions, sessionId);
			const agent = session && isPrimaryStaffSession(session) ? session : undefined;
			try {
				const [complete, read, listed, proposals, generation] = await Promise.all([
					readEvents(),
					full ? readPending() : Promise.resolve(undefined),
					full
						? this.#api.listCodingSessions(sessionId, signal).catch(() => undefined)
						: Promise.resolve(undefined),
					full && agent?.staffAgentId
						? this.#api.listAgentProposals(agent.environmentId, agent.staffAgentId, signal).catch(() => undefined)
						: Promise.resolve(undefined),
					full
						? this.#api.readSessionMemoryGeneration(sessionId, signal).catch(() => undefined)
						: Promise.resolve(undefined),
				]);
				const pending = full ? read : store.get().pending;
				if (this.#stopped || signal.aborted || !complete || !pending) {
					if (!this.#stopped && signal.aborted) this.#staleConversations.add(sessionId);
					return;
				}
				const reflected = store.get().memoryGeneration;
				// WHY: Cold open just fetched the current transcript; only re-read when previously cached events may predate an erase.
				const hadEvents = known.events.length > 0;
				const reread =
					generation !== undefined &&
					(reflected === undefined ? hadEvents && generation > 0 : generation !== reflected)
						? current()[0]?.sequence
						: undefined;
				if (reread !== undefined && !(await readForward(reread - 1))) {
					if (!this.#stopped && signal.aborted) this.#staleConversations.add(sessionId);
					return;
				}
				let merged = current();
				let earlier = hasEarlier ?? store.get().hasEarlier ?? false;
				const readBack = this.#readBackFor.get(sessionId);
				const taken = earlier ? takenBefore(pending, merged).filter((input) => !readBack?.has(input.inputId)) : [];
				if (taken.length) {
					const seen = readBack ?? new Set<string>();
					if (!readBack) this.#readBackFor.set(sessionId, seen);
					for (const input of taken) seen.add(input.inputId);
					const read = await this.#readTail(
						sessionId,
						merged,
						taken,
						() => !this.#stopped && !signal.aborted,
						signal,
					);
					if (!read) {
						if (!this.#stopped && signal.aborted) this.#staleConversations.add(sessionId);
						return;
					}
					merged = mergeEvents(store.get().events, read.events);
					earlier = earlierOf(read, store.get());
				}
				const latest = store.get();
				const eventsUnchanged = !added && !replaced && taken.length === 0 && latest.events === known.events;
				if (eventsUnchanged) merged = latest.events;
				const pendingChanged = full && !deepEqual(pending, latest.pending);
				const nextPending = pendingChanged ? pending : latest.pending;
				const projection =
					!eventsUnchanged || pendingChanged || !latest.complete
						? projectTranscript(merged, nextPending, latest.projection)
						: latest.projection;
				const optimistic =
					!eventsUnchanged || pendingChanged || latest.optimistic.length > 0
						? reconcileOptimistic({ optimistic: latest.optimistic, pending: nextPending, events: merged })
						: latest.optimistic;
				const interactionAnswers =
					projection !== latest.projection || nextPending !== latest.pending
						? reconcileInteractionAnswers(latest.interactionAnswers, projection, nextPending)
						: latest.interactionAnswers;
				const rawCoding = listed
					? newerCodingSessions(listed, latest.codingSessions)
					: (latest.codingSessions ?? []);
				const codingSessions =
					latest.codingSessions && deepEqual(rawCoding, latest.codingSessions) ? latest.codingSessions : rawCoding;
				const nextProposals = proposals ? this.#withoutDiscarded(proposals) : latest.proposals;
				const proposalsChanged = proposals !== undefined && !deepEqual(nextProposals, latest.proposals);
				const now = Date.now();
				this.#conversationReadAt.set(sessionId, {
					any: now,
					full: full ? now : (this.#conversationReadAt.get(sessionId)?.full ?? 0),
				});
				if (!this.#suspended) this.#staleConversations.delete(sessionId);
				const settled =
					latest.memoryGeneration === reflected &&
					(reread === undefined || (latest.events[0]?.sequence ?? reread) >= reread);
				const nextGeneration =
					generation === undefined ? latest.memoryGeneration : settled ? generation : undefined;
				const unchanged =
					!latest.loading &&
					latest.complete &&
					latest.error === undefined &&
					merged === latest.events &&
					nextPending === latest.pending &&
					projection === latest.projection &&
					optimistic === latest.optimistic &&
					interactionAnswers === latest.interactionAnswers &&
					codingSessions === latest.codingSessions &&
					!proposalsChanged &&
					nextGeneration === latest.memoryGeneration &&
					earlier === latest.hasEarlier;
				if (!unchanged) {
					store.set({
						events: merged,
						pending: nextPending,
						projection,
						loading: false,
						complete: true,
						error: undefined,
						optimistic,
						interactionAnswers,
						codingSessions,
						...(proposalsChanged ? { proposals: nextProposals } : {}),
						...(generation === undefined ? {} : { memoryGeneration: nextGeneration }),
						hasEarlier: earlier,
					});
				}
				if (
					projection.items.some((item) => item.kind === "phone_call") ||
					(latest.phoneCalls && latest.phoneCalls.length > 0)
				) {
					void this.refreshPhoneCalls(sessionId);
				}
			} catch (error) {
				failed = true;
				if (this.#stopped || signal.aborted) {
					if (!this.#stopped && signal.aborted) this.#staleConversations.add(sessionId);
					return;
				}
				const merged = current();
				const read =
					!this.#stopped && (events.length > known.events.length || replaced)
						? {
								events: merged,
								projection: projectTranscript(merged, store.get().pending),
								optimistic: reconcileOptimistic({
									optimistic: store.get().optimistic,
									pending: store.get().pending,
									events: merged,
								}),
								...(hasEarlier === undefined ? {} : { hasEarlier }),
							}
						: {};
				this.#lost(error);
				store.set({ ...read, loading: false, complete: false, error: describeError(error) });
				return;
			}
		} while (request.repeat && !this.#stopped && !this.#suspended);
	}

	async #readTail(
		sessionId: string,
		loaded: readonly HostedSessionEvent[],
		pending: readonly PendingSessionInput[] | undefined,
		live: () => boolean,
		signal: AbortSignal = this.#visitAbort.signal,
	): Promise<{ events: HostedSessionEvent[]; hasEarlier: boolean } | undefined> {
		const pages: HostedSessionEvent[][] = [];
		let disjoint = true;
		let oldestSeq = loaded[0]?.sequence;
		let oldestCreatedAt = loaded[0] ? Date.parse(loaded[0].createdAt) : Number.NaN;
		const seenInputIds = pending ? new Set<string>() : undefined;
		if (seenInputIds) {
			for (const event of loaded) if (event.sessionInputId) seenInputIds.add(event.sessionInputId);
		}
		const remainingPending = pending?.filter(
			(input) => input.status === "processing" && !seenInputIds?.has(input.inputId),
		);
		let hasEarlier = true;
		let projectedCount = 0;
		const assembleOlder = (): HostedSessionEvent[] => {
			if (pages.length === 0) return [];
			if (pages.length === 1) return pages[0]!;
			if (disjoint) {
				const combined: HostedSessionEvent[] = [];
				for (let index = pages.length - 1; index >= 0; index--) combined.push(...pages[index]!);
				return combined;
			}
			return mergeEvents(...pages);
		};
		for (let page = 0; page < TAIL_PAGES && hasEarlier; page++) {
			const read = await this.#api.readSessionEventsTail(sessionId, oldestSeq, TAIL_PAGE, signal);
			if (!live()) return undefined;
			let sortedRead: HostedSessionEvent[] = [];
			if (read.length) {
				let inOrder = true;
				for (let index = 1; index < read.length; index++) {
					if (read[index]!.sequence <= read[index - 1]!.sequence) {
						inOrder = false;
						break;
					}
				}
				sortedRead = inOrder ? read : [...read].sort((a, b) => a.sequence - b.sequence);
				if (oldestSeq !== undefined && sortedRead[sortedRead.length - 1]!.sequence >= oldestSeq) disjoint = false;
				if (oldestSeq === undefined || sortedRead[0]!.sequence < oldestSeq) {
					oldestSeq = sortedRead[0]!.sequence;
					oldestCreatedAt = Date.parse(sortedRead[0]!.createdAt);
				}
				pages.push(sortedRead);
				if (seenInputIds) {
					for (const event of sortedRead) if (event.sessionInputId) seenInputIds.add(event.sessionInputId);
				}
			}
			hasEarlier = read.length === TAIL_PAGE && (read[0]?.sequence ?? 1) > 1;
			if (remainingPending) {
				const stillWaiting = remainingPending.some(
					(input) => !seenInputIds!.has(input.inputId) && Date.parse(input.createdAt) < oldestCreatedAt,
				);
				if (!stillWaiting) break;
			} else {
				if (sortedRead.length) projectedCount += projectTranscript(sortedRead, []).items.length;
				if (projectedCount >= TAIL_ITEMS && projectTranscript(assembleOlder(), []).items.length >= TAIL_ITEMS)
					break;
			}
		}
		const older = assembleOlder();
		const events = loaded.length
			? older.length
				? disjoint && older[older.length - 1]!.sequence < loaded[0]!.sequence
					? [...older, ...loaded]
					: mergeEvents(older, loaded)
				: [...loaded]
			: older;
		return { events, hasEarlier };
	}

	async loadEarlier(sessionId: string): Promise<void> {
		const store = this.conversations.get(sessionId);
		const state = store?.get();
		if (!store || !state?.hasEarlier || state.earlierLoading || this.#stopped || this.#suspended) return;
		const signal = this.#visitAbort.signal;
		store.set({ earlierLoading: true, earlierError: undefined });
		try {
			const read = await this.#readTail(
				sessionId,
				state.events,
				undefined,
				() => !this.#stopped && !signal.aborted,
				signal,
			);
			if (!read) {
				if (!this.#stopped) store.set({ earlierLoading: false });
				return;
			}
			const current = store.get();
			const events = mergeEvents(read.events, current.events);
			const projection = projectTranscript(events, current.pending);
			store.set({
				events,
				projection,
				hasEarlier: earlierOf(read, current),
				earlierLoading: false,
				optimistic: reconcileOptimistic({ optimistic: current.optimistic, pending: current.pending, events }),
				interactionAnswers: reconcileInteractionAnswers(current.interactionAnswers, projection, current.pending),
				...(current.memoryGeneration === state.memoryGeneration ? {} : { memoryGeneration: undefined }),
			});
		} catch (error) {
			if (this.#stopped) return;
			if (signal.aborted) {
				store.set({ earlierLoading: false });
				return;
			}
			store.set({ earlierLoading: false, earlierError: describeError(error) });
		}
	}

	readCodingSession(workerId: string, afterEvent = 0, signal?: AbortSignal): Promise<CodingSessionRead> {
		return this.#api.readCodingSession(workerId, afterEvent, 200, signal ?? this.signal);
	}

	async refreshCodingSessions(sessionId: string): Promise<void> {
		const store = this.conversations.get(sessionId);
		if (!store || this.#stopped || this.#suspended) return;
		const signal = this.#visitAbort.signal;
		const listed = await this.#api.listCodingSessions(sessionId, signal);
		if (!this.#stopped && !signal.aborted)
			store.set({ codingSessions: newerCodingSessions(listed, store.get().codingSessions) });
	}

	async answerCodingSession(
		sessionId: string,
		workerId: string,
		text: string,
		clientRequestId: string,
	): Promise<void> {
		this.#mergeCodingSession(sessionId, await this.#api.answerCodingSession(workerId, text, clientRequestId));
	}

	async delegateCodingSession(sessionId: string, workerId: string, clientRequestId: string): Promise<void> {
		this.#mergeCodingSession(sessionId, await this.#api.delegateCodingSession(workerId, clientRequestId));
	}

	async archiveCodingSession(sessionId: string, workerId: string, clientRequestId: string): Promise<void> {
		this.#mergeCodingSession(sessionId, await this.#api.archiveCodingSession(workerId, clientRequestId));
	}

	listCodingSessionLogins(workerId: string, signal?: AbortSignal): Promise<CodingSessionLogins> {
		return this.#api.listCodingSessionLogins(workerId, signal ?? this.signal);
	}

	async chooseCodingSessionLogin(sessionId: string, workerId: string, connectionId: string): Promise<void> {
		this.#mergeCodingSession(sessionId, await this.#api.chooseCodingSessionLogin(workerId, connectionId));
	}

	#mergeCodingSession(sessionId: string, session: CodingSession): void {
		const store = this.conversations.get(sessionId);
		if (!store) return;
		const current = store.get().codingSessions ?? [];
		const merged = current.some((item) => item.workerId === session.workerId)
			? current.map((item) =>
					item.workerId === session.workerId && compareCodingSessions(session, item) >= 0
						? { ...session, isOwner: session.isOwner ?? item.isOwner }
						: item,
				)
			: [...current, session];
		store.set({ codingSessions: merged });
	}

	assertCanSend(sessionId: string): void {
		const state = this.store.get();
		const session = sessionById(state.sessions, sessionId);
		if (
			this.#stopped ||
			state.accessLost ||
			!state.team?.capabilities.write ||
			state.team.profileId !== this.profile.profileId ||
			!session ||
			session.status !== "open" ||
			session.profileId !== this.profile.profileId ||
			session.environmentId !== this.profile.environmentId
		)
			throw new Error(t("This conversation is not available for sending."));
	}

	setExecutionSponsor(sessionId: string, observed: NativeExecutionConnections, connectionId?: string): void {
		this.assertCanSend(sessionId);
		const executionSponsor = connectionId
			? selectSessionExecutionSponsor(observed, connectionId, this.#userId)
			: undefined;
		this.conversation(sessionId, false).set({ executionSponsor, sendError: undefined });
	}

	setSessionClaude(sessionId: string, claude: SessionClaude | undefined): void {
		const store = this.conversation(sessionId, false);
		const state = store.get();
		if (this.#stopped || sameSessionClaude(state.claude, claude)) return;
		const settled = !state.retrySend && (!claude?.runs || claudeCanPay(claude));
		store.set({ claude, ...(settled ? { sendError: undefined } : {}) });
	}

	discardSendRetry(sessionId: string): void {
		this.assertCanSend(sessionId);
		const store = this.conversation(sessionId, false);
		const state = store.get();
		if (state.sending) throw new Error(t("Wait for message submission before starting a new request."));
		if (!state.retrySend) return;
		const clientInputId = state.retrySend.clientInputId;
		store.set({
			retrySend: undefined,
			sendError: undefined,
			optimistic: state.optimistic.filter((item) => item.clientInputId !== clientInputId),
		});
	}

	#sharedDraftRoom(sessionId: string): string | undefined {
		const state = this.store.get();
		if (this.#stopped || state.accessLost || !state.team?.capabilities.write) return undefined;
		const session = sessionById(state.sessions, sessionId);
		if (session?.status !== "open") return undefined;
		let roomId: string | undefined;
		try {
			roomId = this.roomTargetFor(sessionId)?.roomId;
		} catch {
			return undefined;
		}
		if (!roomId) return undefined;
		const group = state.groups?.[roomId];
		const others = group
			? group.members.some((member) => member.kind === "member" && member.id !== this.#userId)
			: state.team.members.some((member) => member.userId !== this.#userId && member.role !== "viewer");
		return others ? roomId.toLowerCase() : undefined;
	}

	roomTargetFor(sessionId: string): RoomMessageTarget | undefined {
		const session = sessionById(this.store.get().sessions, sessionId);
		const scope = session?.executionScope;
		if (!session || !scope || !("roomId" in scope)) return undefined;
		if (typeof scope.roomId !== "string" || !UUID_PATTERN.test(scope.roomId))
			throw new Error(t("The team room conversation is unavailable."));
		const agentThread = isAgentThreadSession(session);
		return Object.freeze({
			roomId: scope.roomId,
			environmentId: session.environmentId,
			agentThread,
			images: agentThread || this.groupChatImages() === true,
		});
	}

	emailDraftEditor(interactionId: string): EmailDraftEditor {
		let editor = this.#emailDraftEditors.get(interactionId);
		if (editor) {
			this.#emailDraftEditors.delete(interactionId);
			this.#emailDraftEditors.set(interactionId, editor);
			return editor;
		}
		editor = {};
		this.#emailDraftEditors.set(interactionId, editor);
		while (this.#emailDraftEditors.size > MAX_EMAIL_DRAFT_EDITORS) {
			const oldest = this.#emailDraftEditors.keys().next().value;
			if (!oldest) break;
			this.#emailDraftEditors.delete(oldest);
		}
		return editor;
	}

	worksFor(): WorksForCalls {
		this.#worksFor ??= worksForCalls(this.#api.cloud, this.profile.profileId);
		return this.#worksFor;
	}

	async loadEmailDraft(sessionId: string, interactionId: string): Promise<EmailDraftState> {
		this.signal.throwIfAborted();
		if (this.store.get().accessLost || !this.store.get().team?.capabilities.read)
			throw new Error(t("This conversation is not available for sending."));
		this.#emailDraftClient ??= new EmailDraftClient(this.#api.cloud, this.#userId, this.signal);
		return this.#notifyEmailDraft(
			sessionId,
			interactionId,
			await this.#emailDraftClient.read(sessionId, interactionId),
		);
	}

	async actEmailDraft(
		sessionId: string,
		interactionId: string,
		action: EmailDraftAction,
		content: EmailDraftContent,
	): Promise<EmailDraftState> {
		this.assertCanSend(sessionId);
		this.#emailDraftClient ??= new EmailDraftClient(this.#api.cloud, this.#userId, this.signal);
		const result = await this.#notifyEmailDraft(
			sessionId,
			interactionId,
			await this.#emailDraftClient
				.act(sessionId, interactionId, action, content, this.#cardPayer(sessionId))
				.catch((error: unknown) => {
					throw claudeRefusedAnswer(error);
				}),
			true,
		);
		if (!this.#stopped && (result.status === "sent" || result.status === "discarded")) {
			void this.loadConversation(sessionId);
			void this.refreshActivity();
			this.#watchWork(20_000);
		}
		return result;
	}

	async #notifyEmailDraft(
		sessionId: string,
		interactionId: string,
		state: EmailDraftState,
		acted = false,
	): Promise<EmailDraftState> {
		if (!state.notificationPending || !state.actionId || (state.status !== "sent" && state.status !== "discarded"))
			return state;
		try {
			this.assertCanSend(sessionId);
			const { actionId, status } = state;
			await this.#payCard(
				sessionId,
				this.#cardPayer(sessionId),
				(payer) => this.#api.answerInteraction(sessionId, actionId, interactionId, status, {}, payer),
				interactionId,
			);
			void this.loadConversation(sessionId);
			void this.refreshActivity();
			this.#watchWork(20_000);
			return { ...state, notificationPending: false };
		} catch (error) {
			if (acted && (claudeRefused(error) || error instanceof CardRefusal))
				this.conversation(sessionId).set({ interactionError: describeError(error) });
			return state;
		}
	}

	async #submitCardAnswer(
		sessionId: string,
		cardId: string,
		optimistic: Omit<InteractionAnswer, "answeredBy" | "answeredAt" | "pending">,
		send: () => Promise<{ readonly inputId: string }>,
		options: { readonly reloadOnError?: boolean } = {},
	): Promise<void> {
		const store = this.conversation(sessionId);
		const key = cardId.toLowerCase();
		if (store.get().interactionAnswers?.[key]) return;
		store.set({
			interactionAnswers: {
				...store.get().interactionAnswers,
				[key]: { ...optimistic, answeredBy: this.#userId, answeredAt: new Date().toISOString(), pending: true },
			},
			interactionError: undefined,
		});
		try {
			const receipt = await send();
			const sent = store.get().interactionAnswers?.[key];
			if (sent)
				store.set({
					interactionAnswers: { ...store.get().interactionAnswers, [key]: { ...sent, inputId: receipt.inputId } },
				});
		} catch (error) {
			const { [key]: _dropped, ...rest } = store.get().interactionAnswers ?? {};
			store.set({
				interactionAnswers: Object.keys(rest).length ? rest : undefined,
				interactionError: answerRefusal(error),
			});
			if (options.reloadOnError || claudeRefused(error) || error instanceof CardRefusal)
				void this.loadConversation(sessionId);
			throw claudeRefusedAnswer(error);
		}
		void this.loadConversation(sessionId);
		void this.refreshActivity();
		void this.refreshApprovals();
		this.#watchWork(20_000);
	}

	#refuseKeyInAnswer(sessionId: string, answer: unknown): void {
		if (!holdsClaudeKey(answer)) return;
		this.conversation(sessionId).set({ interactionError: claudeKeyInText() });
		throw new CardRefusal(claudeKeyInText());
	}

	async answerInteraction(
		sessionId: string,
		interactionId: string,
		outcome: InteractionOutcome,
		answer: Record<string, JsonValue> = {},
	): Promise<void> {
		this.assertCanSend(sessionId);
		this.#refuseKeyInAnswer(sessionId, answer);
		await this.#submitCardAnswer(sessionId, interactionId, { outcome, answer }, async () => {
			return this.#payCard(
				sessionId,
				this.#cardPayer(sessionId),
				(payer) =>
					this.#api.answerInteraction(sessionId, crypto.randomUUID(), interactionId, outcome, answer, payer),
				interactionId,
			).catch((error: unknown) => {
				if (error instanceof CloudRpcError && error.missing)
					throw new Error(t("Answering cards here is not available yet. Reply in a message instead."));
				throw error;
			});
		});
	}

	async answerActionReview(
		sessionId: string,
		reviewId: string,
		answer: ActionReviewAnswer,
		ruleText?: string,
	): Promise<void> {
		const store = this.conversation(sessionId);
		const key = reviewId.toLowerCase();
		if (store.get().interactionAnswers?.[key]) return;
		try {
			this.assertCanSend(sessionId);
		} catch (error) {
			store.set({ interactionError: answerRefusal(error) });
			throw error;
		}
		this.#refuseKeyInAnswer(sessionId, ruleText);
		await this.#submitCardAnswer(
			sessionId,
			reviewId,
			{ outcome: answer === "deny" ? "declined" : "approved", answer: { answer } },
			async () => {
				const selected = cardPayer(this.conversation(sessionId).get());
				const receipt = await this.#payCard(sessionId, selected && payerChoice(selected), (payer) =>
					this.#api.answerActionReview(reviewId, crypto.randomUUID(), answer, ruleText, payer),
				).catch((error: unknown) => {
					if (error instanceof CloudRpcError && error.missing)
						throw new Error(t("Approvals are not available here yet. Reply in a message instead."));
					throw error;
				});
				if (receipt.answer !== null) return receipt;
				// WHY: the next yes sends it, and it must not be the second tap of the same double tap.
				await new Promise((done) => setTimeout(done, HELD_MS));
				throw new LetterHeld(heldWords(receipt.others, Date.now()));
			},
			{ reloadOnError: true },
		);
	}

	async discardProposal(sessionId: string, proposalId: string): Promise<void> {
		const store = this.conversation(sessionId);
		const id = proposalId.toLowerCase();
		const session = sessionById(this.store.get().sessions, sessionId);
		if (!session || store.get().discardingProposals?.includes(id)) return;
		store.set({ discardingProposals: [...(store.get().discardingProposals ?? []), id], interactionError: undefined });
		try {
			await this.#api.discardProposal(session.environmentId, id).catch((error: unknown) => {
				if (!(error instanceof CloudRpcError && error.code === "P0002")) throw error;
			});
			this.#discardedProposals.delete(id);
			this.#discardedProposals.add(id);
			while (this.#discardedProposals.size > MAX_DISCARDED_PROPOSALS) {
				const oldest = this.#discardedProposals.values().next().value;
				if (!oldest) break;
				this.#discardedProposals.delete(oldest);
			}
			const proposals = store.get().proposals;
			if (proposals) store.set({ proposals: this.#withoutDiscarded(proposals) });
		} catch (error) {
			store.set({ interactionError: describeError(error) });
			throw error;
		} finally {
			const discarding = store.get().discardingProposals?.filter((item) => item !== id) ?? [];
			store.set({ discardingProposals: discarding.length ? discarding : undefined });
			void this.loadConversation(sessionId);
		}
	}

	#withoutDiscarded(page: FolderProposalPage): FolderProposalPage {
		const proposals = page.proposals.filter((proposal) => !this.#discardedProposals.has(proposal.proposalId));
		return proposals.length === page.proposals.length ? page : { ...page, proposals };
	}

	#cardPayer(sessionId: string): PayerChoice {
		const payer = cardPayer(this.conversation(sessionId).get());
		if (!payer) throw new Error(t("Select an active model account, then try again."));
		return payerChoice(payer);
	}

	readonly #claudeCards = new Set<string>();

	async #payCard<P extends PayerChoice | undefined, T>(
		sessionId: string,
		payer: P,
		send: (payer: P) => Promise<T>,
		cardId?: string,
	): Promise<T> {
		const before = this.conversation(sessionId, false).get().claude;
		try {
			return await send(payer);
		} catch (error) {
			if (claudeRefused(error) && before && !before.runs) {
				if (cardId) this.#claudeCards.add(cardId.toLowerCase());
				throw cardNeedsClaude();
			}
			if (
				payer !== CLAUDE_PAYER ||
				!(error instanceof CloudRpcError && error.code === "42501" && needsModelAccount(error))
			)
				throw error;
			if (!before?.runs) throw cardLoginNeeded();
			if ((await this.#rereadClaude(sessionId)) !== false) throw error;
			throw cardPayer(this.conversation(sessionId, false).get()) === CLAUDE_PAYER
				? cardLoginNeeded()
				: cardModelChanged();
		}
	}

	#sessionModel: WebSessionModel | undefined;

	async #rereadClaude(sessionId: string): Promise<boolean | undefined> {
		try {
			this.#sessionModel ??= createWebSessionModel(this.#api.cloud, this.#userId, this.signal, () => {
				this.signal.throwIfAborted();
			});
			const { claude } = await this.#sessionModel.read(sessionId);
			this.setSessionClaude(sessionId, claude);
			return claude?.runs === true;
		} catch {
			return undefined;
		}
	}

	#cardNeedsClaude(sessionId: string, cardId: string): boolean {
		const { claude, projection } = this.conversation(sessionId).get();
		if (!claude || claude.runs || claudeCanPay(claude)) return false;
		const id = cardId.toLowerCase();
		if (this.#claudeCards.has(id)) return true;
		const card = projection.items.find((item) => item.kind === "interaction" && item.id.toLowerCase() === id);
		const recovery = card?.kind === "interaction" && card.runId ? this.store.get().recoveries[card.runId] : undefined;
		return recovery?.provider === "anthropic" && recovery.own === true;
	}

	#claudeCannotPay(sessionId: string): boolean {
		const claude = this.conversation(sessionId).get().claude;
		return claude?.runs === true && !claudeCanPay(claude);
	}

	#assertAnswerPayer(sessionId: string, cardId: string): void {
		if (this.#cardNeedsClaude(sessionId, cardId)) throw cardNeedsClaude();
		if (this.#claudeCannotPay(sessionId))
			throw new CloudRpcError("qorpera_answer_interaction", { code: "QRC04", message: refusal() }, 409);
		this.#cardPayer(sessionId);
	}

	secretSavedForCompany(request: InteractionRequest): boolean {
		const role = this.store.get().team?.role;
		const coding = request.payload.connectorId === "environment";
		return (role === "owner" || role === "admin") && (!coding || typeof request.payload.repository === "string");
	}

	async provideSecret(
		sessionId: string,
		interactionId: string,
		request: InteractionRequest,
		value: string,
	): Promise<void> {
		this.assertCanSend(sessionId);
		const store = this.conversation(sessionId);
		const name = typeof request.payload.name === "string" ? request.payload.name : "";
		const connectorId = typeof request.payload.connectorId === "string" ? request.payload.connectorId : "vault";
		const purpose = typeof request.payload.purpose === "string" ? request.payload.purpose : request.title;
		const coding = connectorId === "environment";
		const repository = typeof request.payload.repository === "string" ? request.payload.repository : undefined;
		const company = this.secretSavedForCompany(request);
		store.set({ interactionError: undefined });
		try {
			this.#assertAnswerPayer(sessionId, interactionId);
			const existing = (
				await this.#api.listSecretConnections(this.profile.profileId, this.profile.environmentId, this.signal)
			).find(
				(secret) =>
					secret.status === "active" &&
					secret.connectorId === connectorId &&
					secret.secretName === name &&
					(company ? secret.ownerKind === "company" : secret.ownerUserId === this.#userId),
			);
			const ticket = await this.#api.beginSecretCapture({
				profileId: this.profile.profileId,
				environmentId: this.profile.environmentId,
				ownerKind: company ? "company" : "member",
				...(company ? {} : { ownerUserId: this.#userId }),
				connectorId,
				secretName: name,
				purpose: purpose.slice(0, 512),
				...(existing ? { existingSecretId: existing.secretId } : {}),
			});
			const saved = await this.#api.captureSecret(ticket, value);
			if (coding && company && repository)
				await createWebCodingEnvironment(this.#api.cloud, this.profile, this.#userId)
					.grant(saved.secretId, repository)
					.catch((error: unknown) => {
						throw new Error(
							t("{variable} is saved, but it could not be given to {repository}: {error} Try again.", {
								variable: name.toUpperCase(),
								repository,
								error: describeError(error),
							}),
						);
					});
		} catch (error) {
			store.set({ interactionError: describeError(error) });
			throw error;
		}
		await this.answerInteraction(sessionId, interactionId, "provided", {});
	}

	canChooseMailAddress(): boolean {
		const role = this.store.get().team?.role;
		return role === "owner" || role === "admin";
	}

	githubAutosync(): GitHubAutosyncWatch {
		this.#githubAutosync ??= new GitHubAutosyncWatch({
			calls: createWebGitHubAutosync(this.#api.cloud, this.profile.profileId),
			connectors: createWebConnectors(this.#api.cloud, this.profile),
		});
		return this.#githubAutosync;
	}

	mailAddressCalls(sessionId: string, interactionId: string): MailAddressCalls {
		const hooks = createWebEventHooks(this.#api.cloud, this.profile);
		return {
			canChoose: this.canChooseMailAddress(),
			handles: (signal) => hooks.mailHandles(signal),
			status: (handle, signal) => hooks.handleStatus(handle, signal),
			choose: (handle) => this.chooseMailAddress(sessionId, interactionId, handle),
		};
	}

	async chooseMailAddress(sessionId: string, interactionId: string, handle: string): Promise<string> {
		this.assertCanSend(sessionId);
		this.conversation(sessionId).set({ interactionError: undefined });
		const hooks = createWebEventHooks(this.#api.cloud, this.profile);
		const localPart = handle;
		let address: string | undefined;
		try {
			this.#assertAnswerPayer(sessionId, interactionId);
			const kept = (await hooks.list()).find(
				(hook) => hook.proof === "mail" && hook.email?.split("@")[0] === localPart,
			);
			if (kept?.status === "paused") await hooks.setStatus(kept.id, "active");
			address = (kept ?? (await hooks.createMailbox(localPart, "The company's main email"))).email;
		} catch (error) {
			throw new Error(mailboxRefusal(error));
		}
		if (!address) throw new Error(t("The address could not be made. Try again."));
		await this.answerInteraction(sessionId, interactionId, "answered", { values: [address] });
		return address;
	}

	draftQuotes(sessionId: string): MessageQuote[] {
		const state = this.conversation(sessionId, false).get();
		return placeQuotes(state.draft ?? "", state.quoteRecords ?? []);
	}

	draftBroken(sessionId: string): boolean {
		const state = this.conversation(sessionId, false).get();
		return brokenQuotes(state.draft ?? "", state.quoteRecords ?? []).length > 0;
	}

	editDraft(
		sessionId: string,
		text: string,
		caret?: number,
		edit?: FieldEdit,
	): { text: string; caret: number | undefined } {
		const store = this.conversation(sessionId, false);
		const before = store.get().draft ?? "";
		const kept = keepQuotesWhole(before, store.get().quoteRecords ?? [], text, caret, edit);
		store.set({ draft: kept.text });
		return kept;
	}

	addToDraft(sessionId: string, addition: QuotedText): void {
		const store = this.conversation(sessionId);
		const state = store.get();
		const next = appendQuoted(state.draft ?? "", state.quoteRecords ?? [], addition);
		if (!next)
			throw new Error(
				t("That message already quotes the same words from another email. Send it or remove that quote first."),
			);
		if (placeQuotes(next.text, next.records).length > QUOTES_MAX)
			throw new Error(t("That message already quotes as much as one message can. Send it or remove a quote first."));
		store.set((now) => ({ draft: next.text, quoteRecords: next.records, ...draftReplaced(now) }));
		this.roomDrafts.input(sessionId);
	}

	setAnswering(sessionId: string, answering: string | undefined): void {
		this.conversation(sessionId, false).set({ answering });
		this.roomDrafts.input(sessionId);
	}

	async sendPrompt(sessionId: string, text: string, viewSignal?: AbortSignal): Promise<boolean> {
		if (this.#stopped || viewSignal?.aborted) return false;
		try {
			this.assertCanSend(sessionId);
		} catch {
			return false;
		}
		const store = this.conversation(sessionId);
		const files = [...(store.get().attachments ?? [])];
		const trimmed = withReply(store.get().answering, text.trim(), files.length);
		const quotes = placeQuotes(trimmed, store.get().quoteRecords ?? []);
		if ((!trimmed && !files.length) || store.get().sending) return false;
		if (holdsClaudeKey([trimmed, quotes])) {
			store.set({ sendError: claudeKeyInText() });
			return false;
		}
		if (brokenQuotes(trimmed, store.get().quoteRecords ?? []).length) {
			store.set({ sendError: t("A quote is missing one of its « » marks. Remove it, or put the mark back.") });
			return false;
		}
		if (quotes.length > QUOTES_MAX) {
			store.set({
				sendError: t("A message can hold at most {count} quotes. Remove some to send it.", { count: QUOTES_MAX }),
			});
			return false;
		}
		const problem = sessionAttachmentProblem(files);
		if (problem) {
			store.set({ sendError: attachmentProblemText(problem) });
			return false;
		}
		const retry = store.get().retrySend;
		const sameFiles = (other: readonly File[]) =>
			other.length === files.length && other.every((file, index) => file === files[index]);
		const sameRequest = retry?.text === trimmed && sameFiles(retry.files) && sameQuotes(retry.quotes ?? [], quotes);
		if (retry && !sameRequest) {
			store.set({
				draft: text,
				sendError: t(
					"The earlier message may already have been accepted. Choose {action} before sending changed text or images.",
					{ action: `"${t("Start a new message request")}"` },
				),
			});
			return false;
		}
		const session = sessionById(this.store.get().sessions, sessionId);
		if (files.length && isGroupChat(session) && this.groupChatImages() === undefined) {
			const images = await this.#groupChatImagesNow();
			if (this.#stopped || viewSignal?.aborted) return false;
			const now = store.get();
			if (now.sending || now.draft !== text || !sameFiles(now.attachments ?? [])) return false;
			if (images === undefined) {
				store.set({ sendError: t("Could not check whether this group chat takes images. Try again.") });
				return false;
			}
		}
		let roomTarget: RoomMessageTarget | undefined;
		try {
			const observed = this.roomTargetFor(sessionId);
			roomTarget = sameRequest ? retry.roomTarget : observed;
			if (
				observed?.roomId !== roomTarget?.roomId ||
				observed?.environmentId !== roomTarget?.environmentId ||
				observed?.agentThread !== roomTarget?.agentThread
			)
				throw new Error(t("The conversation destination changed. Refresh before starting a new request."));
			if (roomTarget && !roomTarget.images && files.length)
				throw new Error(t("Images are not supported in team rooms."));
			if (roomTarget && !trimmed) throw new Error(t("Add a message to send with the images."));
		} catch (error) {
			store.set({ sendError: claudeRefused(error) ? refusal() : describeError(error), draft: text });
			return false;
		}
		const executionSponsor =
			sameRequest && retry.executionSponsor !== CLAUDE_PAYER ? retry.executionSponsor : sessionPayer(store.get());
		if (!executionSponsor) {
			store.set({ sendError: t("Select an active model account before sending."), draft: text });
			return false;
		}
		const clientInputId = sameRequest ? retry.clientInputId : crypto.randomUUID();
		const clientRequestId = sameRequest ? retry.clientRequestId : clientInputId;
		this.roomDrafts.sending(sessionId);
		store.set((state) => ({
			sending: true,
			sendError: undefined,
			draft: text,
			optimistic: [
				...state.optimistic,
				{
					clientInputId,
					text: trimmed,
					...(quotes.length ? { quotes } : {}),
					attachmentCount: files.length,
					createdAt: new Date().toISOString(),
					authorUserId: this.#userId,
				},
			],
		}));
		try {
			const receipt = await withAbortScopes([this.signal, viewSignal], async (signal) => {
				const written = quotes.length
					? await this.#writeInput(
							sessionId,
							clientInputId,
							trimmed,
							signal,
							files,
							executionSponsor,
							roomTarget,
							quotes,
						)
					: roomTarget
						? await this.#writeInput(
								sessionId,
								clientInputId,
								trimmed,
								signal,
								files,
								executionSponsor,
								roomTarget,
							)
						: await this.#writeInput(sessionId, clientInputId, trimmed, signal, files, executionSponsor);
				if (this.#stopped) return undefined;
				signal.throwIfAborted();
				return written;
			});
			if (!receipt) return false;
			store.set((state) => {
				const rest = this.roomDrafts.sent(sessionId, text, state.draft ?? "", true);
				return {
					sending: false,
					retrySend: undefined,
					answering: undefined,
					draft: rest,
					quoteRecords: rest ? state.quoteRecords : undefined,
					...draftReplaced(state),
					attachments: sameFiles(state.attachments ?? []) ? [] : state.attachments,
					optimistic: reconcileOptimistic({
						...state,
						optimistic: state.optimistic.map((item) =>
							item.clientInputId === clientInputId ? { ...item, inputId: receipt.inputId } : item,
						),
					}),
				};
			});
			this.roomDrafts.settle(sessionId);
			this.#dismissFailureFor(sessionId);
			// WHY: Reconcile transcript in the background so the composer unlocks immediately once the post succeeds.
			void this.loadConversation(sessionId);
			void this.refreshActivity();
			this.#watchWork(20_000);
			return true;
		} catch (error) {
			if (this.#stopped) return false;
			this.roomDrafts.sent(sessionId, text, "", false);
			const denied = executionSponsor === CLAUDE_PAYER && error instanceof CloudRpcError && error.denied;
			const onClaude = denied ? await this.#rereadClaude(sessionId) : true;
			if (this.#stopped) return false;
			const modelChanged = onClaude === false;
			if (claudeRefused(error) || modelChanged || error instanceof ClaudeKeyInTextError) {
				store.set((state) => ({
					sending: false,
					sendError: modelChanged
						? t("This conversation now runs on another model. Press Send again.")
						: describeError(error),
					retrySend: sameRequest ? retry : undefined,
					optimistic: state.optimistic.filter((item) => item.clientInputId !== clientInputId),
				}));
				void this.loadConversation(sessionId);
				return false;
			}
			store.set((state) => ({
				sending: false,
				sendError:
					onClaude === undefined
						? t("The message could not be confirmed. Try again.")
						: claudeRefused(error)
							? refusal()
							: describeError(error),
				retrySend: {
					clientInputId,
					clientRequestId,
					text: trimmed,
					...(quotes.length ? { quotes } : {}),
					files,
					executionSponsor,
					...(roomTarget ? { roomTarget } : {}),
				},
				optimistic: state.optimistic.filter((item) => item.clientInputId !== clientInputId),
			}));
			return false;
		}
	}

	readonly #notes = new Map<string, number>();

	async sendNote(sessionId: string, text: string): Promise<boolean> {
		this.#notes.set(sessionId, (this.#notes.get(sessionId) ?? 0) + 1);
		try {
			return await this.sendPrompt(sessionId, text);
		} finally {
			const left = (this.#notes.get(sessionId) ?? 1) - 1;
			if (left > 0) this.#notes.set(sessionId, left);
			else this.#notes.delete(sessionId);
		}
	}

	noteOnItsWay(sessionId: string): boolean {
		return this.#notes.has(sessionId);
	}

	#watching: ReturnType<typeof setTimeout> | undefined;
	#watchUntil = 0;
	#watchSince = 0;
	#watchWork(forMs: number): void {
		if (this.#stopped || this.#suspended) return;
		this.#watchUntil = Math.max(this.#watchUntil, Date.now() + forMs);
		if (this.#watching) return;
		if (!this.#watchSince) this.#watchSince = Date.now();
		const wait = Date.now() - this.#watchSince < 120_000 ? 2_000 : 5_000;
		this.#watching = setTimeout(() => {
			this.#watching = undefined;
			if (this.#stopped || this.#suspended) return;
			if (Date.now() >= this.#watchUntil) {
				this.#watchSince = 0;
				return;
			}
			this.#watchWork(0);
			if (this.#restsWhileHidden()) return;
			if (this.store.get().realtime === "connected") {
				const open = this.#openSessionId;
				if (open && Date.now() - (this.#conversationReadAt.get(open)?.any ?? 0) >= WATCH_SKIP_MS)
					void this.loadConversation(open, { eventsOnly: true });
				this.#refreshActivitySoon();
				return;
			}
			if (this.#openSessionId) void this.loadConversation(this.#openSessionId);
			void this.refreshActivity();
		}, wait);
	}

	readonly #refreshSidebarSoon = debounce(() => {
		if (!this.#suspended) void this.refreshSidebar();
	}, 250);

	readonly #refreshMentionsSoon = throttle(() => {
		if (!this.#suspended) void this.refreshMentions();
	}, 5_000);

	#triggerOpenConversationRead(open: string): void {
		if (this.#suspended) return;
		const due = (this.#conversationReadAt.get(open)?.full ?? 0) + OPEN_FULL_MS - Date.now();
		void this.loadConversation(open, { eventsOnly: due > 0 });
		if (due > 0 && !this.#openFullTimer)
			this.#openFullTimer = setTimeout(() => {
				this.#openFullTimer = undefined;
				if (this.#stopped || this.#suspended || this.#openSessionId !== open) return;
				if (Date.now() - (this.#conversationReadAt.get(open)?.full ?? 0) >= OPEN_FULL_MS)
					void this.loadConversation(open);
			}, due);
	}

	readonly #refreshOpenConversation = readOnHint(() => {
		const open = this.#openSessionId;
		if (!open || this.#suspended) return;
		this.#triggerOpenConversationRead(open);
	}, 400);

	#catchUp(): void {
		if (this.#stopped || this.#suspended || this.store.get().loading) return;
		void this.#sessionsChanged();
		void this.refreshActivity();
		void this.refreshMentions();
		void this.refreshSidebar();
		this.memberChats.hinted();
		this.#atComputers.read();
		if (this.#openSessionId) void this.loadConversation(this.#openSessionId);
	}

	readonly #sessionsChangedSoon = readOnHint(() => {
		if (!this.#suspended) void this.#sessionsChanged();
	}, 250);

	readonly #refreshActivitySoon = throttle(() => {
		if (!this.#suspended) void this.refreshActivity();
	}, 3_000);
	// WHY: Dedicated activity hint cadence prevents a user's own sessions hint from starving real Working/Writing transitions for 3 s.
	readonly #refreshActivityOnHint = readOnHint(() => {
		if (!this.#suspended) void this.refreshActivity();
	}, ACTIVITY_HINT_COALESCE_MS);
	readonly #refreshStaffSoon = readOnHint(() => {
		if (this.#stopped || this.#suspended) return;
		void this.refreshStaff();
		void this.refreshOrganization();
	}, 250);
	readonly #refreshTeamSoon = readOnHint(() => {
		if (this.#stopped || this.#suspended) return;
		void this.refreshTeam();
	}, 250);
	readonly #refreshCompanyFileSoon = readOnHint(() => {
		if (this.#stopped || this.#suspended) return;
		void this.refreshGroups();
		const waiting = Object.values(this.store.get().recoveries).filter((recovery) => recovery.proposalId);
		for (const recovery of waiting) this.#recheckRecovery(recovery.runId);
		if (waiting.length) void this.refreshActivity();
	}, 250);
	readonly #refreshPhoneCallsSoon = readOnHint(() => {
		if (this.#stopped || this.#suspended || !this.#openSessionId) return;
		void this.refreshPhoneCalls(this.#openSessionId);
	}, 250);

	async refreshPhoneCalls(sessionId: string): Promise<void> {
		if (this.#stopped || this.#suspended) return;
		const store = this.conversations.get(sessionId);
		if (!store) return;
		try {
			const list = await this.#api.listSessionPhoneCalls(sessionId);
			if (this.#stopped || this.conversations.get(sessionId) !== store) return;
			const prev = store.get().phoneCalls;
			if (!prev || !deepEqual(prev, list)) {
				store.set({ phoneCalls: list });
			}
		} catch {
			return;
		}
	}

	#mergePhoneCall(sessionId: string, updated: PhoneCallRecord | undefined): void {
		if (!updated) return;
		const store = this.conversations.get(sessionId);
		if (!store) return;
		const existing = store.get().phoneCalls ?? [];
		const index = existing.findIndex((entry) => entry.callId === updated.callId);
		const next =
			index >= 0 ? existing.map((entry, idx) => (idx === index ? updated : entry)) : [...existing, updated];
		store.set({ phoneCalls: next });
	}

	async controlPhoneCall(
		sessionId: string,
		callId: string,
		control: PhoneCallControlAction,
		transferPhoneNumber?: string,
	): Promise<PhoneCallControlResult> {
		const res = await this.#api.controlPhoneCall(callId, control, transferPhoneNumber);
		this.#mergePhoneCall(sessionId, res.call);
		return res;
	}

	async answerPhoneCallQuestion(
		sessionId: string,
		questionId: string,
		action: "send" | "skip",
		answer?: string,
	): Promise<PhoneCallQuestionAnswerResult> {
		const res = await this.#api.answerPhoneCallQuestion(questionId, action, answer);
		this.#mergePhoneCall(sessionId, res.call);
		return res;
	}

	async resolvePhoneCallContext(
		sessionId: string,
		requestId: string,
		decision: "approved" | "denied",
		context?: string,
	): Promise<PhoneCallContextResolutionResult> {
		const res = await this.#api.resolvePhoneCallContext(requestId, decision, context);
		this.#mergePhoneCall(sessionId, res.call);
		return res;
	}

	downloadPhoneCallRecording(storagePath: string): Promise<Blob> {
		return this.#api.downloadPhoneCallRecording(storagePath);
	}

	getMemberPhoneSettings(): Promise<MemberPhoneSettings> {
		return this.#api.getMemberPhoneSettings();
	}

	setMemberPhoneNumber(phoneNumber: string | null): Promise<MemberPhoneSettings> {
		return this.#api.setMemberPhoneNumber(phoneNumber);
	}

	#onHint(resource: RealtimeResource): void {
		if (this.#stopped || this.#suspended) return;
		for (const listener of this.#invalidations) listener(resource);
		if (resource === "sessions") {
			this.#sessionsChangedSoon();
			this.#refreshActivitySoon();
		} else if (resource === "staff") {
			this.#refreshStaffSoon();
		} else if (resource === "access") {
			this.#refreshTeamSoon();
		} else if (resource === "sidebar") {
			this.#refreshSidebarSoon();
		} else if (resource === "member-chats") {
			this.memberChats.hinted();
		} else if (resource === "machines") {
			this.#atComputers.hinted();
		} else if (resource === "company-file") {
			this.#refreshCompanyFileSoon();
		} else if (resource === "activity") {
			this.#refreshActivityOnHint();
		} else if (resource === "phone-calls") {
			this.#refreshPhoneCallsSoon();
		}
	}

	async #tick(forceFull = false): Promise<void> {
		if (this.#stopped || this.#suspended || this.#polling || this.#restsWhileHidden()) return;
		this.#polling = true;
		try {
			const connected = this.store.get().realtime === "connected";
			if (!connected) {
				this.#connectedHeartbeatTick = 0;
				await this.refreshTeam();
				await Promise.all([this.refreshSessions(), this.refreshStaff(), this.refreshOrganization()]);
				if (!this.#stopped)
					for (const listener of this.#invalidations) {
						listener("sessions");
					}
				if (!this.#stopped && this.store.get().team?.capabilities.read) this.#atComputers.read();
			} else if (Date.now() - this.#sessionsReadAt > SESSIONS_FULL_MS)
				await (this.#sessionsFullRead ?? this.refreshSessions());
			// WHY: While Realtime is healthy, spread redundant fallback polls across every 4th heartbeat (2m) while keeping activity/hours at 30s.
			const runFallback = !connected || forceFull || ++this.#connectedHeartbeatTick % 4 === 0;
			if (runFallback) {
				if (!this.#stopped) for (const listener of this.#invalidations) listener("company-file");
				if (this.#openSessionId) await this.loadConversation(this.#openSessionId);
				await Promise.all([
					this.refreshActivity(),
					this.refreshSidebar(),
					this.refreshMentions(),
					this.refreshHoursWait(),
					this.memberChats.poll(),
				]);
			} else {
				await Promise.all([this.refreshActivity(), this.refreshHoursWait()]);
			}
		} finally {
			this.#polling = false;
		}
	}
}

const APP_ICONS_DRAWING_MS = 10 * 60_000;
const APP_ICONS_WATCH_MS = 10_000;

const iconVersion = (icon: CompanyAppIcon) => `${icon.id}@${icon.seq}`;

function withoutKey<T>(record: Readonly<Record<string, T>> | undefined, key: string): Record<string, T> {
	const { [key]: _gone, ...rest } = record ?? {};
	return rest;
}
