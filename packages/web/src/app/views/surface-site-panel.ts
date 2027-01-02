import {
	type CompanyCodeRepositorySummary,
	isSurfaceExternalHostUrl,
	isSurfaceRepositorySubpath,
	normalizeSurfaceRepositorySubpath,
	type SurfaceExternalHostProvider,
	type SurfacePublishTarget,
	type SurfaceSession,
	type SurfaceSummary,
} from "@qorpera/contracts";
import {
	type CompanySiteHostingState,
	type CustomDomainStatus,
	domainDnsSetup,
	isApexHostname,
	registrableDomain,
	type SiteAccess,
	type SiteAccessChange,
	type SiteCustomDomain,
	type SiteDnsRecord,
	type SiteHostingEntry,
	siteAccessOf,
	siteDnsRecords,
	validateCustomDomainInput,
	validateSiteAccessChange,
} from "../../cloud/site-hosting.ts";
import { conversationTimestampLabel } from "../../ui/conversation-timestamps.ts";
import { h, icon } from "../../ui/dom.ts";
import { phrase, presentationLocale, t } from "../../ui/preferences.ts";
import { clashLine, gaveUpLine, leftOutLine } from "../surface-clashes.ts";
import { claudeCannotStart } from "../surface-claude.ts";
import { isExternallyHostedWebsite } from "../surface-kinds.ts";
import { waitLine, waitsToRun } from "../surface-usage.ts";
import {
	hasConflictedChange,
	isRunningSession,
	type LayerPublishRun,
	layerProposals,
	type SurfaceLayer,
	type SurfacesStore,
	unpublishedChanges,
} from "../surfaces-store.ts";
import { toClipboard } from "./site-shared.ts";
import { addressRefusal, type SurfaceSiteHosting } from "./surface-address-sheet.ts";
import { LayerProposalPicker } from "./surface-layer-proposals.ts";
import { publishReviewControls } from "./surface-publish-sheet.ts";
import { sessionMark } from "./surface-session-drawer.ts";

export interface SurfaceCloudflareAccess {
	connected(signal?: AbortSignal): Promise<boolean>;
	connect(token: string, signal?: AbortSignal): Promise<void>;
}

export interface SurfaceSitePanelHost {
	readonly store: SurfacesStore;
	readonly previewReady: (surfaceId: string) => boolean;
	readonly siteHosting?: (surface: SurfaceSummary) => SurfaceSiteHosting | undefined;
	readonly siteTakenDown?: (surface: SurfaceSummary) => boolean;
	readonly managesSites?: () => boolean;
	readonly canWrite?: () => boolean;
	readonly cloudflare?: () => SurfaceCloudflareAccess | undefined;
	readonly moreSettings?: (anchor: HTMLElement) => void;
	readonly changed: () => void;
	readonly signal: AbortSignal;
}

export type SitePanelGate =
	| { readonly kind: "private"; readonly name: string; readonly pending: boolean }
	| { readonly kind: "offline"; readonly name: string; readonly message: string; readonly pending: boolean };

type AddStep = "idle" | "enter" | "where" | "cf" | "cfrun" | "dns";
type Wizard = 0 | 1 | 2 | 3;
type PublishWord = "edge" | "pr" | "push";

interface HostDraft {
	readonly previous: SurfaceSummary;
	repositoryKey: string;
	repositorySubpath: string;
	provider: SurfaceExternalHostProvider;
	url: string;
	target: SurfacePublishTarget;
}

interface Loaded {
	readonly state: CompanySiteHostingState;
	readonly entry: SiteHostingEntry;
}

export const SITE_PANEL_POLL_MS = 15_000;
export const SITE_PANEL_DONE_MS = 5_000;
export const SITE_PANEL_ARM_MS = 4_000;
const COPIED_MS = 1_600;
const DEFAULT_OFFLINE_MESSAGE = phrase("We are making some changes. Back soon.");
const PROVIDERS: readonly SurfaceExternalHostProvider[] = ["cloudflare", "vercel", "custom"];
const WIZARD_TARGETS: readonly SurfacePublishTarget[] = ["github_pr", "github_push", "qorpera_edge"];
const SEGMENT_TARGETS: readonly SurfacePublishTarget[] = ["qorpera_edge", "github_pr", "github_push"];
const HOST_DASHBOARDS: Readonly<Record<SurfaceExternalHostProvider, string | null>> = {
	cloudflare: "https://dash.cloudflare.com",
	vercel: "https://vercel.com/dashboard",
	custom: null,
};

function wordOf(target: SurfacePublishTarget): PublishWord {
	return target === "github_pr" ? "pr" : target === "github_push" ? "push" : "edge";
}

function layerTime({ session }: SurfaceLayer): number {
	return session.changes.reduce(
		(latest, change) => Math.max(latest, Date.parse(change.createdAt)),
		Date.parse(session.createdAt),
	);
}

function hostName(provider: SurfaceExternalHostProvider | null | undefined): string {
	return provider === "cloudflare" ? "Cloudflare" : provider === "vercel" ? "Vercel" : t("your host");
}

function hostNameCap(provider: SurfaceExternalHostProvider | null | undefined): string {
	return provider === "cloudflare" ? "Cloudflare" : provider === "vercel" ? "Vercel" : t("Your host");
}

function hostOfUrl(url: string | null | undefined): string {
	if (!url) return "";
	try {
		return new URL(url).host;
	} catch {
		return url.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
	}
}

export function normalizeExternalHostUrl(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const withScheme = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
	const cleaned = withScheme.replace(/^https:\/\/[^/]+/i, (origin) => origin.toLowerCase()).replace(/\/+$/, "");
	return isSurfaceExternalHostUrl(cleaned) ? cleaned : null;
}

function repoLabel(repo: CompanyCodeRepositorySummary): string {
	return repo.sourceUrl?.replace(/^https:\/\/github\.com\//, "") || repo.repositoryKey;
}

function websiteBranch(previous: SurfaceSummary, repo: CompanyCodeRepositorySummary): string {
	return repo.repositoryKey === previous.repositoryKey ? (previous.defaultBranch ?? "main") : repo.sourceBranch;
}

const CONNECTION_PROBLEMS = new Set([
	phrase("Finish open website conversations and review their layers before switching repositories."),
	phrase("Review and publish or undo unpublished changes before switching repositories."),
	phrase("Wait for website jobs to finish before switching repositories."),
	phrase("Publishing settings changed. Reopen the guide to review them."),
	phrase("The GitHub repository or branch changed. Reopen the guide to review it."),
	phrase("This Interface has just moved to another repository. Try again."),
]);

function liveDomain(entry: SiteHostingEntry | undefined): SiteCustomDomain | undefined {
	const domains = entry?.domains ?? [];
	return (
		domains.find((domain) => domain.isPrimary && domain.status === "tls_active") ??
		domains.find((domain) => domain.status === "tls_active")
	);
}

function domainWaiting(status: CustomDomainStatus): boolean {
	return status === "pending_dns" || status === "failed" || status === "moved";
}

export function siteDomainRecords(state: CompanySiteHostingState, domain: SiteCustomDomain): SiteDnsRecord[] {
	const dns = domainDnsSetup(state, domain);
	if (domain.proxied) {
		const routed = dns.cnameTarget ? { ...dns, recordType: "CNAME" as const } : dns;
		return siteDnsRecords(domain.hostname, routed);
	}
	const records = siteDnsRecords(domain.hostname, dns);
	return domain.isApex ? records : records.filter((record) => record.type !== "TXT");
}

function recordName(record: SiteDnsRecord): string {
	return record.host || "@";
}

function accessProblemText(problem: string): string {
	if (problem === "Keep the message to one short paragraph.") return t("Keep the message to one short paragraph.");
	return t("Write a short message for visitors.");
}

function domainProblemText(problem: string): string {
	if (problem === "IP addresses cannot be added as custom domains.")
		return t("IP addresses cannot be added as custom domains.");
	if (problem === "Platform domains cannot be added as custom domains.")
		return t("Platform domains cannot be added as custom domains.");
	return t("Enter a valid domain name such as example.dk or www.example.dk.");
}

export class SurfaceSitePanel {
	readonly el = h("aside", { class: "surface-site-panel", "aria-label": t("Site") });
	readonly #host: SurfaceSitePanelHost;
	readonly #picker: LayerProposalPicker;
	readonly #top = h("div", { class: "surface-site-top" });
	readonly #count = h("span", { class: "surface-site-count" });
	readonly #liveLabel = h("span", null, t("Published"));
	readonly #live = h(
		"button",
		{
			type: "button",
			class: "surface-site-seg-btn",
			"data-key": "show-live",
			onClick: () => {
				const store = this.#host.store;
				if (store.state.mode === "live") return;
				if (this.#conversationId) store.closeDrawer();
				store.setMode("live");
			},
		},
		h("span", { class: "surface-site-live-dot", "aria-hidden": "true" }),
		this.#liveLabel,
	);
	readonly #preview = h(
		"button",
		{
			type: "button",
			class: "surface-site-seg-btn",
			"data-key": "show-preview",
			onClick: () => this.#togglePreview(),
		},
		t("Preview"),
		this.#count,
	);
	readonly #modes = h(
		"div",
		{ class: "surface-site-seg", role: "group", "aria-label": t("Show on the page") },
		this.#live,
		this.#preview,
	);
	readonly #items = h("div", { class: "surface-site-items" });
	readonly #current = h("div", { class: "surface-site-current" });
	readonly #conversation = h("div", { class: "surface-site-conversation", hidden: true }, this.#current);
	readonly #following = h("div", { class: "surface-site-layer-list" });
	readonly #body = h("div", { class: "surface-site-body" }, this.#items, this.#conversation, this.#following);
	readonly #foot = h("div", { class: "surface-site-foot" });
	readonly #content = h("div", { class: "surface-site-content" }, this.#body, this.#foot);
	readonly #askSlot = h("div", { class: "surface-site-ask" });
	readonly #publishSlot = h("div", { class: "surface-site-publish-slot" });
	readonly #messageInput = h("textarea", { class: "surface-site-input", rows: 2, maxlength: 280 });
	readonly #domainInput = h("input", {
		class: "surface-site-input",
		type: "text",
		autocomplete: "off",
		spellcheck: "false",
		placeholder: t("shop.example.com"),
	});
	readonly #agentConsent = h("input", { type: "checkbox", "data-key": "cf-grant" });
	readonly #tokenInput = h("input", {
		class: "surface-site-input",
		type: "password",
		autocomplete: "off",
		placeholder: t("Token with Zone, DNS, Edit"),
	});
	readonly #folderInput = h("input", {
		class: "surface-site-input",
		type: "text",
		autocomplete: "off",
		spellcheck: "false",
		placeholder: t("e.g. packages/web"),
	});
	readonly #urlInput = h("input", {
		class: "surface-site-input",
		type: "url",
		autocomplete: "off",
		spellcheck: "false",
		placeholder: t("https://example.com"),
	});
	#surface: SurfaceSummary | undefined;
	#favicon: HTMLCanvasElement | undefined;
	#target: SurfaceSiteHosting | undefined;
	#loaded: Loaded | undefined;
	#readFailed = false;
	#reading: AbortController | undefined;
	#pollTimer: ReturnType<typeof setTimeout> | undefined;
	#siteOpen = false;
	#folded = false;
	#conversationId?: string;
	#pending: SiteAccess | null = null;
	#accessStep: "idle" | "applying" | "done" = "idle";
	#accessProblem: string | undefined;
	#accessTimer: ReturnType<typeof setTimeout> | undefined;
	#alsoPublish = false;
	#reviewOpen = false;
	#askOpen = false;
	#reviewBusy = false;
	#confirmUndo?: string;
	#reviewProblem?: string;
	#armed = false;
	#armedFor = "";
	#armTimer: ReturnType<typeof setTimeout> | undefined;
	#doneTimer: ReturnType<typeof setTimeout> | undefined;
	#doneFor: LayerPublishRun | undefined;
	#copied = "";
	#copiedTimer: ReturnType<typeof setTimeout> | undefined;
	#wizard: Wizard = 0;
	#draft: HostDraft | undefined;
	#repos: readonly CompanyCodeRepositorySummary[] | undefined;
	#reposRequest = 0;
	#reposFailed = false;
	#hostProblem: string | undefined;
	#hostSaving = false;
	#add: AddStep = "idle";
	#addHost = "";
	#addProblem: string | undefined;
	#addBusy = false;
	#dnsAt: "cf" | "other" = "other";
	#proxied = true;
	#cfConnected: boolean | undefined;
	#cfSessionId: string | undefined;
	#checking = false;
	#shownKey = "";
	#composer: HTMLElement | undefined;

	constructor(host: SurfaceSitePanelHost) {
		this.#host = host;
		this.#picker = new LayerProposalPicker({
			store: host.store,
			canWrite: host.canWrite,
			previewReady: host.previewReady,
			changed: () => {
				if (host.signal.aborted) return;
				this.#paint(true);
				this.#host.changed();
			},
		});
		this.el.append(this.#top, this.#content);
		this.#foot.append(this.#askSlot, this.#publishSlot);
		this.#domainInput.addEventListener("keydown", (event) => {
			if (event.key !== "Enter") return;
			event.preventDefault();
			this.#submitDomain();
		});
		this.#folderInput.addEventListener("input", () => {
			if (this.#draft) this.#draft.repositorySubpath = this.#folderInput.value;
			if (this.#hostProblem) {
				this.#hostProblem = undefined;
				this.#paint(true);
			}
		});
		this.#urlInput.addEventListener("input", () => {
			if (this.#draft) this.#draft.url = this.#urlInput.value;
			if (this.#hostProblem) {
				this.#hostProblem = undefined;
				this.#paint(true);
			}
		});
		this.#agentConsent.addEventListener("change", () => this.#syncTokenButton());
		this.#tokenInput.addEventListener("input", () => this.#syncTokenButton());
		this.#messageInput.addEventListener("input", () => {
			if (this.#pending === "offline") this.#host.changed();
		});
		host.signal.addEventListener("abort", () => this.#reset());
	}

	escape(): boolean {
		if (!this.#surface || this.el.hidden) return false;
		if (this.#folded) {
			this.#togglePreview();
			this.#preview.focus({ preventScroll: true });
			return true;
		}
		return !this.#conversationId && this.#picker.escape(this.#surface.id);
	}

	get siteOpen(): boolean {
		return this.#siteOpen;
	}

	get tall(): boolean {
		return this.#siteOpen || (!this.#folded && this.#host.store.state.mode !== "live");
	}

	adoptConversation(conversation: HTMLElement): void {
		if (conversation.parentElement !== this.#conversation) this.#conversation.append(conversation);
	}

	#togglePreview(): void {
		const store = this.#host.store;
		if (store.state.mode !== "preview") {
			store.setMode("preview");
			return;
		}
		this.#folded = !this.#folded;
		this.#disarm();
		if (this.#confirmUndo) {
			this.#confirmUndo = undefined;
			this.#paint(true);
		}
		this.#syncSize();
		this.#host.changed();
	}

	#syncSize(): void {
		const tall = this.tall;
		this.el.classList.toggle("is-tall", tall);
		this.#content.inert = !tall;
		this.#preview.setAttribute("aria-expanded", String(tall));
		this.#preview.title = tall && this.#host.store.state.mode === "preview" ? t("Hide changes") : t("Show changes");
	}

	adoptComposer(composer: HTMLElement): void {
		this.#composer = composer;
		if (composer.parentElement !== this.#askSlot) this.#askSlot.append(composer);
	}

	gate(): SitePanelGate | undefined {
		const surface = this.#surface;
		const entry = this.#loaded?.entry;
		if (!surface || !entry || this.#served() || this.#takenDown()) return undefined;
		const name = this.#siteName();
		if (this.#siteOpen && this.#pending && this.#pending !== "live") {
			return this.#pending === "private"
				? { kind: "private", name, pending: true }
				: {
						kind: "offline",
						name,
						message: this.#messageInput.value.trim() || t(DEFAULT_OFFLINE_MESSAGE),
						pending: true,
					};
		}
		if (this.#siteOpen && this.#pending === "live") return undefined;
		if (this.#host.store.state.mode !== "live") return undefined;
		const access = siteAccessOf(entry);
		if (access === "offline")
			return { kind: "offline", name, message: entry.offlineMessage ?? t(DEFAULT_OFFLINE_MESSAGE), pending: false };
		return undefined;
	}

	close(): void {
		if (!this.#siteOpen || this.#hostSaving || this.#addBusy) return;
		this.#siteOpen = false;
		this.#clearSecrets();
		if (this.#add === "cf") this.#add = "idle";
		this.#pending = this.#accessStep === "applying" ? this.#pending : null;
		this.#wizard = 0;
		this.#paint(true);
		this.#host.changed();
	}

	setFavicon(pixels: Uint8ClampedArray): void {
		if (!this.#surface || pixels.length !== 40 * 40 * 4) return;
		const canvas = document.createElement("canvas");
		canvas.width = canvas.height = 40;
		const context = canvas.getContext("2d");
		if (!context) return;
		const icon = context.createImageData(40, 40);
		icon.data.set(pixels);
		context.putImageData(icon, 0, 0);
		this.#favicon = canvas;
		this.#top.querySelector(".surface-site-bead")?.replaceChildren(canvas);
	}

	update(surface: SurfaceSummary | undefined): void {
		const newSource = surface?.id !== this.#surface?.id || surface?.repositoryKey !== this.#surface?.repositoryKey;
		if (surface?.id !== this.#surface?.id) this.#reset();
		if (
			newSource ||
			surface?.repositorySubpath !== this.#surface?.repositorySubpath ||
			surface?.defaultBranch !== this.#surface?.defaultBranch ||
			surface?.siteSlug !== this.#surface?.siteSlug ||
			surface?.externalHostUrl !== this.#surface?.externalHostUrl
		) {
			this.#favicon = undefined;
			this.#shownKey = "";
		}
		this.#surface = surface;
		if (newSource && surface?.externalHostUrl && !this.#repos) void this.#loadRepos();
		if (!surface) {
			this.#shownKey = "";
			return;
		}
		const target = this.#host.siteHosting?.(surface);
		if (target?.siteId !== this.#target?.siteId || target?.client !== this.#target?.client) {
			this.#target = target;
			this.#loaded = undefined;
			this.#readFailed = false;
			this.#clearSecrets();
			if (target) void this.#read();
		}
		const run = this.#host.store.layerPublish(surface.id);
		if (run?.step === "done" && this.#doneFor !== run) {
			this.#doneFor = run;
			clearTimeout(this.#doneTimer);
			this.#doneTimer = setTimeout(() => this.#host.store.clearLayerPublish(surface.id), SITE_PANEL_DONE_MS);
		}
		this.#paint(false);
		if (this.#conversationId && this.tall) this.#host.store.seeNotes(this.#conversationId);
	}

	#clearSecrets(): void {
		this.#tokenInput.value = "";
		this.#agentConsent.checked = false;
	}

	#reset(): void {
		this.#picker.reset();
		this.#folded = false;
		this.#conversationId = undefined;
		this.#reviewOpen = false;
		this.#askOpen = false;
		this.#reviewBusy = false;
		this.#confirmUndo = undefined;
		this.#reviewProblem = undefined;
		this.#stopTimers();
		this.#reading?.abort();
		this.#reading = undefined;
		this.#target = undefined;
		this.#loaded = undefined;
		this.#clearSecrets();
		this.#cfConnected = undefined;
		this.#reposRequest += 1;
		this.#repos = undefined;
		this.#hostSaving = false;
		this.#addBusy = false;
		this.#siteOpen = false;
		this.#pending = null;
		this.#accessStep = "idle";
		this.#accessProblem = undefined;
		this.#alsoPublish = false;
		this.#armed = false;
		this.#wizard = 0;
		this.#draft = undefined;
		this.#add = "idle";
		this.#addHost = "";
		this.#addProblem = undefined;
		this.#cfSessionId = undefined;
		this.#shownKey = "";
	}

	#stopTimers(): void {
		clearTimeout(this.#pollTimer);
		clearTimeout(this.#armTimer);
		clearTimeout(this.#doneTimer);
		clearTimeout(this.#accessTimer);
		clearTimeout(this.#copiedTimer);
	}

	#takenDown(): boolean {
		return this.#surface !== undefined && this.#host.siteTakenDown?.(this.#surface) === true;
	}

	#publicOff(): boolean {
		return this.#loaded?.state.publicEnabled === false;
	}

	#access(entry: SiteHostingEntry): SiteAccess {
		if (this.#takenDown()) return "offline";
		const access = siteAccessOf(entry);
		return access === "live" && this.#publicOff() ? "private" : access;
	}

	#served(): boolean {
		return Boolean(this.#surface && isExternallyHostedWebsite(this.#surface));
	}

	#sourceLabel(surface: SurfaceSummary): string {
		const repo = this.#repos?.find((item) => item.repositoryKey === surface.repositoryKey);
		return repo ? repoLabel(repo) : (surface.repositoryKey ?? "GitHub");
	}

	#edgeName(): string {
		return (
			liveDomain(this.#loaded?.entry)?.hostname || hostOfUrl(this.#surface?.liveUrl) || this.#surface?.title || ""
		);
	}

	#siteName(): string {
		const surface = this.#surface;
		if (this.#served()) return hostOfUrl(surface?.externalHostUrl);
		return this.#edgeName();
	}

	#canManage(): boolean {
		return this.#host.managesSites?.() === true;
	}

	async #read(): Promise<void> {
		const target = this.#target;
		if (!target) return;
		this.#reading?.abort();
		const reading = new AbortController();
		this.#reading = reading;
		clearTimeout(this.#pollTimer);
		try {
			const state = await target.client.read(AbortSignal.any([reading.signal, this.#host.signal]));
			if (reading.signal.aborted || target !== this.#target) return;
			const entry = state.sites.get(target.siteId);
			this.#loaded = entry ? { state, entry } : undefined;
			this.#readFailed = !entry;
		} catch {
			if (reading.signal.aborted || target !== this.#target) return;
			this.#readFailed = true;
		}
		this.#settleAddFlow();
		this.#paint(false);
		this.#host.changed();
		this.#schedule();
	}

	#schedule(): void {
		clearTimeout(this.#pollTimer);
		const waiting = this.#loaded?.entry.domains.some((domain) => domain.status !== "tls_active");
		if (!waiting && this.#add !== "cfrun" && this.#add !== "dns") return;
		this.#pollTimer = setTimeout(() => {
			if (!this.#host.signal.aborted) void this.#read();
		}, SITE_PANEL_POLL_MS);
	}

	#paintKey(): string {
		const surface = this.#surface;
		const store = this.#host.store;
		const state = store.state;
		if (!surface) return "";
		const workspace = store.workspace(surface.id);
		return JSON.stringify([
			surface,
			state.mode,
			state.layersOn,
			state.layerTrial,
			state.drawer?.sessionId,
			this.#host.previewReady(surface.id),
			store.isPreviewSyncing(surface.id),
			store.layerPreviewIssue(surface.id),
			workspace?.previewState.primary.status,
			workspace?.previewState.primary.kept?.leftOut ?? null,
			workspace?.reconciliations?.map(({ id, status }) => [id, status]) ?? null,
			store.toCombine(surface.id) ?? null,
			store.canStartSessions(surface),
			state.layerPublish[surface.id] ?? null,
			store.hasPendingWebsiteChanges(surface)
				? [
						unpublishedChanges(state, surface.id).map(({ change }) => [change, state.busy[`undo:${change.id}`]]),
						store.publishTeammates(),
						state.busy[`publish-ask:${surface.id}`],
					]
				: null,
			workspace?.activeSessions ?? null,
			workspace?.explorations ?? null,
			this.#loaded?.entry ?? null,
			this.#loaded?.state.edgeCnameTarget ?? null,
			this.#takenDown(),
			this.#publicOff(),
			this.#readFailed,
			this.#siteOpen,
			this.#pending,
			this.#accessStep,
			this.#accessProblem ?? null,
			this.#alsoPublish,
			this.#armed,
			this.#reviewOpen,
			this.#copied,
			this.#wizard,
			this.#draft ?? null,
			this.#repos?.length ?? null,
			this.#reposFailed,
			this.#hostProblem ?? null,
			this.#hostSaving,
			this.#add,
			this.#addHost,
			this.#addProblem ?? null,
			this.#addBusy,
			this.#dnsAt,
			this.#proxied,
			this.#cfConnected ?? null,
			this.#cfSessionId ?? null,
			this.#checking,
			this.#canManage(),
			this.#host.canWrite?.(),
			store.isSurfaceMerging(surface.id),
			Boolean(state.busy[`surface:external-host:${surface.id}`]),
		]);
	}

	#paint(force: boolean): void {
		const surface = this.#surface;
		if (!surface) return;
		if (!this.#canManage()) this.#clearSecrets();
		const store = this.#host.store;
		this.#picker.sync(surface.id);
		const picking = store.state.layerTrial?.surfaceId === surface.id;
		if (
			picking ||
			this.#siteOpen ||
			store.state.drawer ||
			store.state.mode === "live" ||
			!store.hasPendingWebsiteChanges(surface)
		)
			this.#reviewOpen = false;
		if (picking || this.#siteOpen || store.state.drawer || this.#armed || !store.hasPendingWebsiteChanges(surface)) {
			this.#confirmUndo = undefined;
			this.#askOpen = false;
		}
		if (
			this.#armed &&
			(this.#siteOpen ||
				picking ||
				store.state.drawer ||
				!this.#host.previewReady(surface.id) ||
				store.state.mode !== "preview" ||
				this.#armedFor !== store.layerPublishKey(surface))
		) {
			this.#armed = false;
			clearTimeout(this.#armTimer);
		}
		const key = this.#paintKey();
		if (!force && key === this.#shownKey) return;
		this.#shownKey = key;
		const focused = document.activeElement;
		const field = focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement ? focused : undefined;
		const focusKey =
			focused instanceof HTMLElement && this.el.contains(focused) && !(focused instanceof HTMLInputElement)
				? focused.dataset.key
				: undefined;
		const top = this.#body.scrollTop;
		const before = this.#body.querySelector<HTMLElement>(".surface-proposal.is-open .surface-proposal-head");
		const previousKey = before?.dataset.key;
		const selectedVersion = () =>
			this.#body.querySelector<HTMLElement>('.surface-proposal-version[aria-pressed="true"]')?.dataset.key;
		const previousVersion = before ? selectedVersion() : undefined;
		const height = before?.parentElement?.offsetHeight;
		const byKey = (key: string) =>
			[...this.el.querySelectorAll<HTMLElement>("[data-key]")].find((item) => item.dataset.key === key);
		const drawer = store.state.drawer;
		const reading =
			!this.#siteOpen && drawer?.surfaceId === surface.id && store.session(drawer.sessionId)
				? drawer.sessionId
				: undefined;
		const changedThread = reading !== this.#conversationId;
		const previousThread = this.#conversationId;
		this.#conversationId = reading;
		if (this.#siteOpen || store.state.mode !== "preview" || (changedThread && reading)) this.#folded = false;
		this.el.classList.toggle("is-site-open", this.#siteOpen);
		this.#drawTop(surface);
		this.#syncSize();
		const showLayers = !this.#siteOpen && !reading;
		this.#foot.hidden = !showLayers || this.#picker.editing;
		this.el.classList.toggle("is-picking", picking && !reading);
		this.#conversation.hidden = !reading;
		this.#current.replaceChildren();
		this.#following.replaceChildren();
		this.#items.replaceChildren(
			this.#siteOpen
				? this.#wizard > 0
					? this.#wizardView(surface)
					: this.#siteView(surface)
				: this.#layersView(surface),
		);
		if (showLayers && !picking) this.#publishSlot.replaceChildren(this.#publishView(surface));
		else this.#publishSlot.replaceChildren();
		this.#publishSlot.hidden = picking;
		this.#body.scrollTop = top;
		if (changedThread && !this.#siteOpen) {
			if (reading) this.#conversation.scrollIntoView?.({ block: "nearest" });
			else if (previousThread && this.tall) byKey(`open:${previousThread}`)?.focus({ preventScroll: true });
		}
		const expanded = this.#body.querySelector<HTMLElement>(".surface-proposal.is-open .surface-proposal-head");
		if (previousKey !== expanded?.dataset.key) {
			const motion = !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
			const opened = expanded?.parentElement;
			if (opened && expanded) {
				const animation =
					motion &&
					opened.animate?.([{ height: `${expanded.offsetHeight}px` }, { height: `${opened.offsetHeight}px` }], {
						duration: 200,
						easing: "ease-out",
					});
				const reveal = () => opened.scrollIntoView?.({ block: "nearest" });
				if (animation) animation.onfinish = reveal;
				else reveal();
			}
			if (motion && previousKey && height) {
				const closed = byKey(previousKey)?.parentElement;
				closed?.animate?.([{ height: `${height}px` }, { height: `${closed.offsetHeight}px` }], {
					duration: 160,
					easing: "ease-out",
				});
			}
		} else if (expanded && previousVersion !== selectedVersion()) {
			expanded.parentElement?.scrollIntoView?.({ block: "nearest" });
		}
		if (this.#composer && this.#composer.parentElement !== this.#askSlot) this.#askSlot.append(this.#composer);
		if (field && this.el.contains(field)) field.focus({ preventScroll: true });
		if (focusKey) byKey(focusKey)?.focus({ preventScroll: true });
		this.#syncTokenButton();
	}

	#status(): { readonly tone: string; readonly short: string } {
		const surface = this.#surface;
		if (this.#served())
			return { tone: "is-live", short: t("Live on {host}", { host: hostNameCap(surface?.externalHostProvider) }) };
		if (this.#accessStep === "applying") return { tone: "is-updating", short: t("Updating…") };
		if (this.#takenDown()) return { tone: "is-offline", short: t("Taken down") };
		const entry = this.#loaded?.entry;
		if (!entry) return { tone: "is-unknown", short: this.#readFailed || !this.#target ? t("Site") : t("Checking…") };
		const access = this.#access(entry);
		if (access === "private") return { tone: "is-private", short: t("Not live yet") };
		if (access === "offline") return { tone: "is-offline", short: t("Offline") };
		return { tone: "is-live", short: t("Live for everyone") };
	}

	#drawTop(surface: SurfaceSummary): void {
		const store = this.#host.store;
		const name = this.#siteName();
		const status = this.#status();
		const address = h(
			"button",
			{
				type: "button",
				class: "surface-site-address",
				title: `${name} · ${status.short}`,
				"aria-expanded": String(this.#siteOpen),
				"aria-label": t("Domain and hosting for {site}", { site: name }),
				"data-key": "address",
				onClick: () => this.#toggleSite(),
			},
			h("span", { class: "surface-site-bead", "aria-hidden": "true" }, this.#favicon ?? icon("globe")),
			h(
				"span",
				{ class: "surface-site-address-copy" },
				h("span", { class: "surface-site-address-name" }, name),
				h(
					"span",
					{ class: `surface-site-status ${status.tone}` },
					h("span", { class: "surface-site-dot", "aria-hidden": "true" }),
					status.short,
				),
			),
			h(
				"span",
				{ class: "surface-site-chevron", "aria-hidden": "true" },
				icon(this.#siteOpen ? "chevron" : "chevron-down"),
			),
		);
		if (this.#siteOpen) {
			this.#top.replaceChildren(
				address,
				h(
					"button",
					{
						type: "button",
						class: "surface-site-done",
						"aria-label": t("Close domain and hosting"),
						"data-key": "site-done",
						onClick: () => this.close(),
					},
					t("Done"),
				),
			);
			return;
		}
		const preview = store.state.mode !== "live";
		const ready = store.layers(surface.id).filter((layer) => layer.ready).length;
		const open = status.tone === "is-live";
		this.#liveLabel.textContent = open ? t("Live now") : t("Published");
		this.#live.classList.toggle("is-open", open);
		this.#live.setAttribute("aria-pressed", String(!preview));
		this.#preview.setAttribute("aria-pressed", String(preview));
		this.#count.textContent = String(ready);
		this.#count.classList.toggle("has-layers", ready > 0);
		if (this.#modes.parentElement === this.#top) this.#top.firstElementChild?.replaceWith(address);
		else this.#top.replaceChildren(address, this.#modes);
	}

	#toggleSite(): void {
		if (this.#siteOpen) {
			this.close();
			return;
		}
		this.#siteOpen = true;
		const store = this.#host.store;
		if (this.#conversationId) store.closeDrawer();
		if (this.#surface && store.state.layerTrial) store.tryLayerVersion(this.#surface.id);
		this.#accessProblem = undefined;
		this.#wizard = 0;
		this.#copied = "";
		this.#hostProblem = undefined;
		if (this.#target) void this.#read();
		this.#paint(true);
		this.#host.changed();
	}

	#layersView(surface: SurfaceSummary): HTMLElement {
		const store = this.#host.store;
		const layers = store
			.layers(surface.id)
			.sort((a, b) => layerTime(b) - layerTime(a) || a.session.id.localeCompare(b.session.id));
		const run = store.layerPublish(surface.id);
		const busy = Boolean(run && run.step !== "done" && run.step !== "failed");
		const proposals = layerProposals(store.workspace(surface.id));
		let n = 0;
		const rows = layers.map((layer) => {
			if (layer.ready) n += 1;
			return this.#layerRow(surface, layer, layer.ready ? n : 0, busy);
		});
		const nested = proposals.find((item) => item.parentId && item.id === store.state.layerTrial?.proposalId);
		const proposalRows = proposals
			.filter((proposal) => !proposal.parentId)
			.map((proposal) => this.#picker.row(surface, nested?.parentId === proposal.id ? nested : proposal, busy));
		if (this.#conversationId) {
			const index = layers.findIndex((layer) => layer.session.id === this.#conversationId);
			if (index < 0) return h("div");
			const gaveUp = this.#gaveUpView(layers[index]!.session);
			this.#current.replaceChildren(rows[index]!, ...(gaveUp ? [gaveUp] : []));
			this.#following.replaceChildren(...rows.slice(index + 1), ...proposalRows);
			return h("div", { class: "surface-site-layer-list" }, ...rows.slice(0, index));
		}
		return h(
			"div",
			{ class: "surface-site-layers" },
			this.#picker.notice(),
			this.#waitsLine(surface),
			this.#includedChanges(surface, busy),
			rows.length + proposalRows.length > 0
				? h("div", { class: "surface-site-layer-list" }, ...rows, ...proposalRows)
				: store.hasPendingWebsiteChanges(surface)
					? null
					: h("p", { class: "surface-site-empty" }, t("Ask for a change to preview it here.")),
		);
	}

	#gaveUpView({ gaveUp }: SurfaceSession): HTMLElement | null {
		if (!gaveUp) return null;
		const { says, part, saw, same, strangerSaw } = gaveUp;
		return h(
			"div",
			{ class: "surface-site-gave-up" },
			h("p", null, t("It set out to show: “{words}”", { words: says })),
			h("p", null, t("What does not hold: {words}", { words: part })),
			h("p", null, t("What its agent saw: {words}", { words: saw })),
			strangerSaw
				? h(
						"p",
						null,
						same === false
							? t("Another agent looked and did not see the same: {words}", { words: strangerSaw })
							: t("What another agent saw: {words}", { words: strangerSaw }),
					)
				: same === false
					? h("p", null, t("Another agent looked and did not see the same."))
					: null,
		);
	}

	#doubts(surface: SurfaceSummary): readonly string[] {
		return this.#host.store.layers(surface.id).flatMap(({ on, session }) => {
			const line = on ? gaveUpLine(session) : undefined;
			return line ? [`“${session.title || session.prompt}”: ${line}`] : [];
		});
	}

	#waitsLine(surface: SurfaceSummary): HTMLElement | null {
		const store = this.#host.store;
		const ready = store.layers(surface.id).filter((layer) => layer.ready);
		if (!ready.length) return null;
		const building = store.isShownBeingBuilt(surface.id);
		const shown = ready.filter(({ on }) => on).length;
		const working = store.workspace(surface.id)?.previewState.primary.status === "reconciling";
		const says = !shown
			? t("Switch a change on to see it.")
			: !building
				? ""
				: !working
					? t("Being built, it takes a few minutes. Until then you see the page as it is now.")
					: shown > 1
						? t("An agent is combining them. Until then you see the page as it is now.")
						: t("An agent is fitting it to the app as it is now. Until then you see the page as it is now.");
		return h(
			"p",
			{ class: "surface-site-waits", role: "status" },
			h("strong", null, ready.length === 1 ? t("1 waits") : t("{count} wait", { count: ready.length })),
			says ? " " : "",
			says,
		);
	}

	#layerRow(surface: SurfaceSummary, layer: SurfaceLayer, n: number, busy: boolean): HTMLElement {
		const store = this.#host.store;
		const session = layer.session;
		const mark = sessionMark(session);
		const working = mark.mark === "is-running";
		const doubt = gaveUpLine(session);
		const meta = hasConflictedChange(session)
			? t("Needs a fix")
			: working
				? mark.label || session.currentActivity?.trim() || t("Building")
				: mark.mark === "is-failed" ||
						mark.mark === "is-asking" ||
						(isRunningSession(session) && waitsToRun(session))
					? mark.label
					: [doubt, clashLine(session)].filter(Boolean).join(" · ") ||
						conversationTimestampLabel(new Date(layerTime(layer)));
		const title = session.title || session.prompt;
		const reading = this.#conversationId === session.id;
		const row = h(
			"div",
			{ class: `surface-site-layer${layer.on ? " is-on" : ""}${working ? " is-working" : ""}` },
			h(
				"button",
				{
					type: "button",
					class: "surface-site-layer-open",
					"data-key": `open:${session.id}`,
					title: reading ? t("Close conversation") : t("Open {title}", { title }),
					"aria-expanded": String(reading),
					onClick: () => (reading ? store.closeDrawer() : store.openDrawer(surface.id, session.id)),
				},
				h(
					"span",
					{ class: `surface-site-layer-n${layer.on ? " is-on" : ""}`, "aria-hidden": "true" },
					n > 0 ? String(n) : "",
				),
				h(
					"span",
					{ class: "surface-site-layer-copy" },
					h("b", null, title),
					h("span", { class: doubt && meta.startsWith(doubt) ? "is-doubted" : mark.mark }, meta),
				),
				icon("chevron-down"),
			),
		);
		if (layer.ready) {
			row.append(
				h("button", {
					type: "button",
					class: "surface-switch surface-site-switch",
					role: "switch",
					"aria-checked": String(layer.on),
					"aria-label": layer.on
						? t("Hide {title} on the preview", { title })
						: t("Show {title} on the preview", { title }),
					disabled: busy,
					"data-key": `layer:${session.id}`,
					onClick: () => {
						this.#disarm();
						void store.setLayerOn(surface.id, session.id, !layer.on);
					},
				}),
			);
		} else if (working) {
			row.append(
				h("span", { class: "surface-state is-running", role: "img", "aria-label": t("Still being built") }),
			);
		}
		return row;
	}

	#includedChanges(surface: SurfaceSummary, busy: boolean): HTMLElement | null {
		const store = this.#host.store;
		if (!store.hasPendingWebsiteChanges(surface)) return null;
		const entries = unpublishedChanges(store.state, surface.id);
		const count = Math.max(entries.length, surface.unpublishedChangeCount);
		const locked =
			busy ||
			this.#reviewBusy ||
			Boolean(store.state.layerTrial) ||
			surface.publishStatus === "publishing" ||
			store.isSurfaceMerging(surface.id);
		const readOnly = locked || !store.canStartSessions(surface) || this.#host.canWrite?.() === false;
		const { list, askNote, declineBtn, picker, askBtn } = publishReviewControls(store, surface, {
			entries,
			readOnly,
			choosing: this.#askOpen,
			publishing: locked,
			confirmUndo: this.#confirmUndo,
		});
		if (declineBtn) {
			declineBtn.className = "surface-publish-ask-act";
			declineBtn.textContent = t("Decline");
			askNote?.append(declineBtn);
		}
		const open = this.#reviewOpen || this.#armed;
		if (!open && !askNote && !this.#reviewProblem) return null;
		const review = h(
			"div",
			{ class: "surface-site-review" },
			askNote,
			open
				? h(
						"div",
						{ class: "surface-site-review-body" },
						h("b", null, t("Also included when you publish")),
						list,
						count > entries.length
							? h("span", { class: "surface-site-note" }, t("Check the full preview for earlier edits."))
							: null,
						askBtn,
						picker,
					)
				: null,
			this.#reviewProblem ? h("span", { class: "surface-site-problem", role: "alert" }, this.#reviewProblem) : null,
		);
		review.addEventListener("click", (event) => {
			const action = (event.target as Element).closest<HTMLButtonElement>("button[data-act]");
			if (!action || action.disabled || readOnly || this.#reviewBusy || this.#host.canWrite?.() === false) return;
			const { act, change, user } = action.dataset;
			if (this.#armed && (act === "ask-menu" || act === "rollback")) this.#reviewOpen = true;
			this.#disarm();
			this.#reviewProblem = undefined;
			if (act === "ask-menu" || (act === "rollback" && change !== this.#confirmUndo)) {
				this.#askOpen = act === "ask-menu" && !this.#askOpen;
				this.#confirmUndo = change;
				this.#paint(true);
				this.#body
					.querySelector<HTMLElement>(
						this.#askOpen
							? ".surface-publish-ask-person"
							: change
								? "[data-confirming]"
								: '[data-act="ask-menu"]',
					)
					?.focus();
				return;
			}
			const request =
				act === "rollback" && change
					? store.rollbackChange(change)
					: act === "ask" && user
						? store.askToPublish(surface.id, user)
						: act === "withdraw-ask"
							? store.withdrawPublishAsk(surface.id)
							: act === "decline-ask"
								? store.declinePublishAsk(surface.id)
								: undefined;
			if (!request) return;
			this.#reviewBusy = true;
			this.#confirmUndo = undefined;
			this.#askOpen = false;
			this.#paint(true);
			void request.then((ok) => {
				if (this.#surface?.id !== surface.id || this.#host.signal.aborted) return;
				this.#reviewBusy = false;
				if (!ok) this.#reviewProblem = store.state.error || t("That didn't work. Try again.");
				else if (act === "rollback") store.clearLayerPublish(surface.id);
				this.#paint(true);
			});
		});
		return review;
	}

	#publishView(surface: SurfaceSummary): HTMLElement {
		const store = this.#host.store;
		const run = store.layerPublish(surface.id);
		if (run && (run.step === "build" || run.step === "review" || run.step === "ship"))
			return this.#runView(surface, run);
		if (run?.step === "done") return this.#doneView(surface, run);
		const block = store.layerApprovalBlock(surface.id);
		if (block)
			return h(
				"div",
				{ class: "surface-site-publish-idle" },
				block === "mission" && this.#host.canWrite?.() !== false
					? h(
							"a",
							{
								class: "surface-site-publish",
								href: `#/c/${store.companyId}`,
								"data-key": "open-cofounder",
							},
							t("Open Co-Founder chat"),
						)
					: null,
				h(
					"span",
					{ class: "surface-site-note", role: "status" },
					block === "mission"
						? t("Related changes are reviewed together in the Co-Founder chat.")
						: this.#heldBack(surface),
				),
			);
		const on = store.layers(surface.id).filter((layer) => layer.on).length;
		const target = surface.publishTarget ?? "qorpera_edge";
		const word = wordOf(target);
		const pending = store.hasPendingWebsiteChanges(surface);
		const shown = this.#shownTogether(surface);
		const previewReady = this.#host.previewReady(surface.id);
		const issue = (on > 0 || pending) && !previewReady ? store.layerPreviewIssue(surface.id) : undefined;
		const buildsOn = issue ? this.#buildsOn(surface) : "";
		const review =
			pending && !this.#armed
				? h(
						"button",
						{
							type: "button",
							class: "surface-site-review-link",
							"data-key": "review-changes",
							"aria-expanded": String(this.#reviewOpen),
							onClick: () => {
								this.#reviewOpen = !this.#reviewOpen;
								this.#askOpen = false;
								this.#confirmUndo = undefined;
								this.#paint(true);
								if (this.#reviewOpen) this.#body.scrollTop = 0;
							},
						},
						this.#reviewOpen ? t("Close review") : t("Review included changes"),
					)
				: null;
		if (issue === "failed") {
			const primary = store.workspace(surface.id)?.previewState.primary;
			const leftOut = leftOutLine(primary?.kept?.leftOut);
			const held = store.toCombine(surface.id);
			if (held) return this.#combineView(surface, held, leftOut, review);
			return h(
				"div",
				{ class: "surface-site-publish-idle" },
				review,
				h(
					"button",
					{
						type: "button",
						class: "surface-site-publish",
						"data-key": "retry-preview",
						onClick: () => void store.retryPreview(surface.id),
					},
					t("Retry preview"),
				),
				h(
					"span",
					{ class: "surface-site-note", role: "status" },
					leftOut
						? `${leftOut} ${t("Switch off what is left out to publish the rest.")}`
						: buildsOn || t("Preview unavailable. Try again."),
				),
			);
		}
		const armed = this.#armed && previewReady && (on > 0 || pending);
		const label =
			word === "pr"
				? armed
					? t("Confirm pull request")
					: t("Open a pull request")
				: word === "push"
					? armed
						? t("Confirm push")
						: t("Push to {branch}", { branch: surface.defaultBranch ?? "main" })
					: armed
						? shown.count > 1
							? t("Confirm: publish {count} changes", { count: shown.count })
							: t("Confirm publish")
						: shown.count > 1
							? t("Publish {count} changes", { count: shown.count })
							: t("Publish");
		const entry = this.#loaded?.entry;
		if (
			word === "edge" &&
			!on &&
			!pending &&
			run?.step !== "failed" &&
			surface.publishStatus !== "publishing" &&
			this.#canManage() &&
			entry?.liveDeploymentId &&
			!this.#publicOff() &&
			this.#access(entry) === "private"
		) {
			return h(
				"div",
				{ class: "surface-site-publish-idle" },
				h(
					"button",
					{
						type: "button",
						class: "surface-site-publish",
						"data-key": "go-live",
						onClick: () => {
							this.#toggleSite();
							this.#pickAccess("live");
						},
					},
					t("Go live"),
				),
				h("span", { class: "surface-site-note" }, t("It is published, but only the company can open it.")),
			);
		}
		const note =
			run?.step === "failed"
				? (run.error ?? t("Publishing stopped. Check the site before retrying."))
				: !on && !pending
					? ""
					: issue === "changed"
						? t("The repository has changed since these edits were prepared. Check the included changes.")
						: issue === "conflicted"
							? buildsOn || t("These changes clash. Switch off a change or ask for a fix.")
							: !previewReady
								? t("Check the preview before publishing.")
								: armed
									? this.#armedNote(surface, word)
									: "";
		return h(
			"div",
			{ class: "surface-site-publish-idle" },
			review,
			shown.says ? h("span", { class: "surface-site-together", role: "status" }, shown.says) : null,
			...this.#doubts(surface).map((line) => h("span", { class: "surface-site-doubt", role: "status" }, line)),
			surface.autoPublish && on > 0
				? h("span", { class: "surface-site-note" }, t("Publishing turns off auto-publish on approval."))
				: null,
			h(
				"button",
				{
					type: "button",
					class: `surface-site-publish${armed ? " is-armed" : ""}`,
					disabled:
						(!on && !pending) ||
						!previewReady ||
						this.#reviewBusy ||
						!store.canStartSessions(surface) ||
						this.#host.canWrite?.() === false ||
						store.isSurfaceMerging(surface.id) ||
						surface.publishStatus === "publishing",
					"data-key": "publish",
					onClick: () => this.#publishClick(surface),
				},
				label,
			),
			h(
				"span",
				{
					class: `surface-site-note${run?.step === "failed" ? " is-problem" : ""}`,
					role: run?.step === "failed" ? "alert" : null,
				},
				note,
			),
		);
	}

	#shownTogether(surface: SurfaceSummary): { readonly count: number; readonly says: string } {
		const store = this.#host.store;
		const landed = unpublishedChanges(store.state, surface.id).map(({ change }) => change.title);
		const unnamed = Math.max(0, surface.unpublishedChangeCount - landed.length);
		const going = store.layerSelection(surface.id);
		const titles = [
			...going.map(({ id, changes }) => {
				const session = store.session(id);
				const title = session?.title || session?.prompt || "";
				return changes.length > 1 ? `${title} (${changes.length})` : title;
			}),
			...landed,
		];
		const count = going.reduce((sum, { changes }) => sum + changes.length, landed.length + unnamed);
		const stands = this.#host.previewReady(surface.id) || store.layerPreviewIssue(surface.id) === "changed";
		if (count < 2 || store.state.mode === "live" || !stands) return { count, says: "" };
		const named = unnamed ? [...titles, t("{count} more", { count: unnamed })] : titles;
		return {
			count,
			says: t("Shows {count} changes together: {titles}", {
				count,
				titles: new Intl.ListFormat(presentationLocale(), { type: "conjunction" }).format(named),
			}),
		};
	}

	#combineView(
		surface: SurfaceSummary,
		{ tried, asking }: NonNullable<ReturnType<SurfacesStore["toCombine"]>>,
		leftOut: string | undefined,
		review: HTMLElement | null,
	): HTMLElement {
		const store = this.#host.store;
		return h(
			"div",
			{ class: "surface-site-publish-idle" },
			review,
			h(
				"span",
				{ class: "surface-site-note", role: "status" },
				tried
					? t("An agent tried to combine them and could not. Switch one of them off, or have it try again.")
					: `${leftOut ?? t("These changes can't be combined as they are.")} ${t("Switch one of them off, or have an agent combine them. It starts only when you press.")}`,
			),
			h(
				"button",
				{
					type: "button",
					class: "surface-site-publish",
					"data-key": "combine",
					disabled: asking || !store.canStartSessions(surface) || this.#host.canWrite?.() === false,
					onClick: () => void store.combine(surface.id),
				},
				asking ? t("Starting…") : t("Combine them"),
			),
		);
	}

	#buildsOn(surface: SurfaceSummary): string {
		const store = this.#host.store;
		const sessions = store.workspace(surface.id)?.activeSessions ?? [];
		const on = new Set(store.layerSelection(surface.id).map(({ id }) => id));
		const bases = new Set(
			sessions
				.filter(({ id }) => on.has(id))
				.flatMap(({ changes }) =>
					changes.flatMap((change) => [...change.dependsOnChangeIds, ...(change.previewBaseChangeIds ?? [])]),
				),
		);
		const missing = sessions.filter(
			(session) =>
				!on.has(session.id) && session.changes.some((change) => change.status === "staged" && bases.has(change.id)),
		);
		if (!missing.length) return "";
		const titles = missing.map((session) => `“${session.title || session.prompt}”`);
		return t("It builds on another change. Switch on {titles} too.", {
			titles: new Intl.ListFormat(presentationLocale(), { type: "conjunction" }).format(titles),
		});
	}

	#heldBack(surface: SurfaceSummary): string {
		const on = this.#host.store.layers(surface.id).filter((layer) => layer.on);
		const blocked = on.filter(({ session }) => session.approvalBlock === "verification");
		if (on.length < 2 || blocked.length === on.length) return t("These changes must pass checks before approval.");
		return t("{titles} must pass checks first, and holds back what is switched on beside it.", {
			titles: new Intl.ListFormat(presentationLocale(), { type: "conjunction" }).format(
				blocked.map(({ session }) => `“${session.title || session.prompt}”`),
			),
		});
	}

	#armedNote(surface: SurfaceSummary, word: PublishWord): string {
		const repo = this.#sourceLabel(surface);
		if (word === "pr") return t("Click again to open a pull request on {repo}.", { repo });
		if (word === "push")
			return t("Click again to push to {branch}. Check {host} for deployment status.", {
				branch: surface.defaultBranch ?? "main",
				host: hostNameCap(surface.externalHostProvider),
			});
		const access = this.#loaded ? this.#access(this.#loaded.entry) : "live";
		if (access === "private" && this.#loaded && siteAccessOf(this.#loaded.entry) === "live")
			return t("Click again to publish. Everyone can open it as soon as sites can go live.");
		return access === "live"
			? t("Click again to put them live on {site}.", { site: this.#siteName() })
			: access === "private"
				? t("Click again to publish. Only the company can open it until you go live.")
				: t("Click again. Visitors see them once the site is live again.");
	}

	#publishClick(surface: SurfaceSummary): void {
		const store = this.#host.store;
		if (!this.tall || this.#conversationId || this.#siteOpen || store.state.mode !== "preview") return;
		if (store.layerPublish(surface.id)?.step === "failed") store.clearLayerPublish(surface.id);
		if (
			this.#reviewBusy ||
			store.layerApprovalBlock(surface.id) ||
			store.state.layerTrial ||
			!this.#host.previewReady(surface.id) ||
			this.#host.canWrite?.() === false
		)
			return;
		const key = store.layerPublishKey(surface);
		if (!this.#armed || this.#armedFor !== key) {
			this.#armedFor = key;
			this.#armed = true;
			clearTimeout(this.#armTimer);
			this.#armTimer = setTimeout(() => this.#disarm(), SITE_PANEL_ARM_MS);
			this.#paint(true);
			if (store.hasPendingWebsiteChanges(surface)) this.#body.scrollTop = 0;
			return;
		}
		this.#disarm();
		void store.publishLayers(surface.id);
	}

	#disarm(): void {
		clearTimeout(this.#armTimer);
		if (!this.#armed) return;
		this.#armed = false;
		this.#paint(true);
	}

	#runView(surface: SurfaceSummary, run: LayerPublishRun): HTMLElement {
		const word = wordOf(run.target);
		const repo = this.#sourceLabel(surface);
		const order = ["build", "review", "ship"] as const;
		const at = order.indexOf(run.step as (typeof order)[number]);
		const note =
			run.step === "build"
				? t("Building the website")
				: run.step === "review"
					? t("Checking the merged result")
					: word === "pr"
						? t("Opening a pull request on {repo}", { repo })
						: word === "push"
							? t("Pushing to {branch} on {repo}", { branch: surface.defaultBranch ?? "main", repo })
							: t("Shipping to {site}", { site: this.#siteName() });
		const shipLabel = word === "pr" ? t("Open PR") : word === "push" ? t("Push") : t("Ship");
		return h(
			"div",
			{ class: "surface-site-run", role: "status" },
			h(
				"div",
				{ class: "surface-site-run-head" },
				h("span", { class: "surface-site-run-icon", "aria-hidden": "true" }, icon("send")),
				h("span", { class: "surface-site-run-copy" }, h("b", null, t("Publishing")), h("span", null, note)),
			),
			h(
				"div",
				{ class: "surface-site-stages" },
				...order.map((step, index) =>
					h(
						"div",
						{ class: `surface-site-stage${index < at ? " is-done" : index === at ? " is-doing" : ""}` },
						h("span", { class: "surface-site-stage-bar", "aria-hidden": "true" }),
						h(
							"span",
							{ class: "surface-site-stage-label" },
							index < at ? icon("check") : null,
							step === "build" ? t("Build") : step === "review" ? t("Review") : shipLabel,
						),
					),
				),
			),
		);
	}

	#doneView(surface: SurfaceSummary, run: LayerPublishRun): HTMLElement {
		const word = wordOf(run.target);
		const host = hostNameCap(surface.externalHostProvider);
		const repo = this.#sourceLabel(surface);
		const access = this.#loaded ? this.#access(this.#loaded.entry) : "live";
		const title =
			word === "pr"
				? run.prNumber
					? t("Pull request #{number} opened", { number: run.prNumber })
					: t("Pull request opened")
				: word === "push"
					? t("Pushed to {branch}", { branch: surface.defaultBranch ?? "main" })
					: access === "live"
						? t("Live on {site}", { site: this.#siteName() })
						: access === "private"
							? t("Published, not live yet")
							: t("Published, site still offline");
		const note =
			word === "pr"
				? t("After merging on {repo}, check {host} for deployment status.", { repo, host })
				: word === "push"
					? t("Check {host} for deployment status.", { host })
					: t("Published just now");
		return h(
			"div",
			{ class: "surface-site-done-card", role: "status" },
			h("span", { class: "surface-site-done-icon", "aria-hidden": "true" }, icon("check")),
			h("span", { class: "surface-site-run-copy" }, h("b", null, title), h("span", null, note)),
		);
	}

	#siteView(surface: SurfaceSummary): HTMLElement {
		return h(
			"div",
			{ class: "surface-site-sheet" },
			h("h2", null, t("Who can see the site")),
			this.#served() ? this.#servedNote(surface) : this.#accessCard(surface),
			h("h2", null, t("Publishing")),
			this.#publishingCard(surface),
			h("h2", null, t("Domains")),
			this.#domainsView(surface),
			this.#host.moreSettings && !this.#served()
				? h(
						"button",
						{
							type: "button",
							class: "surface-site-link",
							"data-key": "more-settings",
							onClick: (event: Event) =>
								this.#host.moreSettings?.(
									this.#top.querySelector<HTMLElement>(".surface-site-address") ??
										(event.currentTarget as HTMLElement),
								),
						},
						icon("settings"),
						t("More site settings"),
					)
				: null,
		);
	}

	#servedNote(surface: SurfaceSummary): HTMLElement {
		const host = hostNameCap(surface.externalHostProvider);
		const dashboard = HOST_DASHBOARDS[surface.externalHostProvider ?? "custom"] ?? surface.externalHostUrl;
		return h(
			"div",
			{ class: "surface-site-card" },
			h(
				"span",
				{ class: "surface-site-card-copy" },
				h("b", null, t("{host} serves {site}", { host, site: this.#siteName() })),
				h(
					"span",
					null,
					t(
						"Who can see it is set there, since Qorpera only sends it changes. Switch Publish to Qorpera Edge to control it here.",
					),
				),
			),
			dashboard
				? h(
						"a",
						{
							class: "surface-site-btn",
							href: dashboard,
							target: "_blank",
							rel: "noopener noreferrer",
							"data-key": "open-host",
						},
						t("Open {host}", { host }),
						icon("external"),
					)
				: null,
		);
	}

	#accessCard(surface: SurfaceSummary): HTMLElement {
		const entry = this.#loaded?.entry;
		if (!entry) {
			return h(
				"div",
				{ class: "surface-site-card" },
				h(
					"span",
					{ class: "surface-site-note" },
					this.#readFailed || !this.#target
						? t("The site settings could not be read. Try again in a moment.")
						: t("Checking…"),
				),
			);
		}
		const status = this.#access(entry);
		const takenDown = this.#takenDown();
		const stored = siteAccessOf(entry);
		const shown = takenDown ? stored : (this.#pending ?? stored);
		const busy = this.#accessStep === "applying";
		const manage = this.#canManage();
		const labels: Readonly<Record<SiteAccess, string>> = {
			live: t("Live"),
			private: t("Company only"),
			offline: t("Offline"),
		};
		const segment = h(
			"div",
			{ class: "surface-site-seg is-wide", role: "group", "aria-label": t("Site status") },
			...(["live", "private", "offline"] as const).map((access) =>
				h(
					"button",
					{
						type: "button",
						class: `surface-site-seg-btn is-${access}`,
						"aria-pressed": String(shown === access),
						disabled: busy || !manage || takenDown || (access === "live" && this.#publicOff()),
						"data-key": `access:${access}`,
						onClick: () => this.#pickAccess(access),
					},
					h("span", { class: "surface-site-dot", "aria-hidden": "true" }),
					labels[access],
				),
			),
		);
		const card = h("div", { class: "surface-site-card" }, segment);
		if (takenDown) {
			card.append(
				h("span", { class: "surface-site-note" }, t("Qorpera took this site down, so this cannot change now.")),
			);
			return card;
		}
		if (!this.#pending) {
			if (this.#accessProblem)
				card.append(h("span", { class: "surface-site-problem", role: "alert" }, this.#accessProblem));
			else if (this.#accessStep === "done")
				card.append(
					h(
						"span",
						{ class: "surface-site-ok", role: "status" },
						icon("check"),
						status === "live"
							? t("{site} is live for everyone", { site: this.#siteName() })
							: status === "private"
								? t("Only the company can open {site}", { site: this.#siteName() })
								: t("{site} is offline", { site: this.#siteName() }),
					),
				);
			card.append(
				h(
					"span",
					{ class: "surface-site-note" },
					status === "live"
						? t("Anyone can visit. Publishing puts layers here right away.")
						: status === "private"
							? t("It is not live yet. Visitors see a page that says so, and members open the site from here.")
							: t("Visitors get your back-soon message. Domains, HTTPS and your layers are untouched."),
				),
			);
			if (!manage)
				card.append(h("span", { class: "surface-site-note" }, t("Only founders and admins can change this.")));
			else if (this.#publicOff())
				card.append(
					h("span", { class: "surface-site-note" }, t("Sites cannot go live for everyone yet.")),
					...(stored === "live"
						? [
								h(
									"span",
									{ class: "surface-site-note" },
									t("It is set to Live, so everyone can open it as soon as sites can go live."),
								),
							]
						: []),
				);
			return card;
		}
		card.append(this.#pendingView(surface, stored, this.#pending));
		return card;
	}

	#copyButton(key: string, text: string): HTMLButtonElement {
		return h(
			"button",
			{
				type: "button",
				class: "surface-site-copy",
				"data-key": `copy:${key}`,
				onClick: () => {
					void toClipboard(text).then((copied) => {
						if (!copied) return;
						this.#copied = key;
						clearTimeout(this.#copiedTimer);
						this.#copiedTimer = setTimeout(() => {
							this.#copied = "";
							this.#paint(true);
						}, COPIED_MS);
						this.#paint(true);
					});
				},
			},
			this.#copied === key ? t("Copied") : t("Copy"),
		);
	}

	#pickAccess(access: SiteAccess): void {
		const entry = this.#loaded?.entry;
		if (!entry) return;
		this.#alsoPublish = false;
		this.#accessProblem = undefined;
		this.#accessStep = "idle";
		this.#pending = access === siteAccessOf(entry) ? null : access;
		if (this.#pending === "offline") this.#messageInput.value = entry.offlineMessage ?? t(DEFAULT_OFFLINE_MESSAGE);
		this.#paint(true);
		this.#host.changed();
		if (this.#pending === "offline") queueMicrotask(() => this.#messageInput.focus());
	}

	#pendingView(surface: SurfaceSummary, stored: SiteAccess, pending: SiteAccess): HTMLElement {
		const store = this.#host.store;
		const site = this.#siteName();
		const busy = this.#accessStep === "applying";
		const on = store.layers(surface.id).filter((layer) => layer.on).length;
		const run = store.layerPublish(surface.id);
		const offerPublish =
			pending === "live" &&
			!store.layerApprovalBlock(surface.id) &&
			this.#host.previewReady(surface.id) &&
			this.#host.canWrite?.() !== false &&
			on > 0 &&
			(!run || run.step === "done" || run.step === "failed");
		const copy: Readonly<Record<SiteAccess, { title: string; body: string; action: string; busy: string }>> = {
			live: {
				title: t("Put {site} live", { site }),
				body:
					stored === "offline"
						? t("It is offline now. Anyone will be able to visit, and they get what you last published.")
						: t(
								"Only the company can open it now. Anyone will be able to visit, and they get what you last published.",
							),
				action: t("Put site live"),
				busy: t("Going live…"),
			},
			private: {
				title: t("Make {site} not live", { site }),
				body: t(
					"Visitors see a page that says it is not live yet, and search engines stop indexing it. The company can still open it.",
				),
				action: t("Make it not live"),
				busy: t("Closing the site…"),
			},
			offline: {
				title: t("Take {site} offline", { site }),
				body: t("Visitors see a short page with your message. Bring it back any time; nothing is deleted."),
				action: t("Take site offline"),
				busy: t("Taking offline…"),
			},
		};
		const chosen = copy[pending];
		this.#messageInput.disabled = busy;
		return h(
			"div",
			{ class: "surface-site-pending" },
			h("span", { class: "surface-site-card-copy" }, h("b", null, chosen.title), h("span", null, chosen.body)),
			pending === "offline"
				? h(
						"label",
						{ class: "surface-site-field" },
						h("span", null, t("Message for visitors")),
						this.#messageInput,
					)
				: null,
			offerPublish
				? h(
						"div",
						{ class: "surface-site-toggle-row" },
						h("span", null, t("Also publish selected changes ({count})", { count: on })),
						h("button", {
							type: "button",
							class: "surface-switch surface-site-switch",
							role: "switch",
							"aria-checked": String(this.#alsoPublish),
							"aria-label": t("Also publish selected changes ({count})", { count: on }),
							disabled: busy,
							"data-key": "also-publish",
							onClick: () => {
								this.#alsoPublish = !this.#alsoPublish;
								this.#paint(true);
							},
						}),
					)
				: null,
			offerPublish && surface.autoPublish && this.#alsoPublish
				? h("span", { class: "surface-site-note" }, t("Publishing turns off auto-publish on approval."))
				: null,
			pending === "live"
				? null
				: h(
						"span",
						{ class: "surface-site-note is-eye" },
						icon("show"),
						t("The page shows what visitors will get."),
					),
			this.#accessProblem ? h("span", { class: "surface-site-problem", role: "alert" }, this.#accessProblem) : null,
			h(
				"div",
				{ class: "surface-site-actions" },
				h(
					"button",
					{
						type: "button",
						class: "surface-site-btn",
						disabled: busy,
						"data-key": "access-cancel",
						onClick: () => {
							this.#pending = null;
							this.#alsoPublish = false;
							this.#accessProblem = undefined;
							this.#paint(true);
							this.#host.changed();
						},
					},
					t("Cancel"),
				),
				h(
					"button",
					{
						type: "button",
						class: `surface-site-btn is-primary is-${pending}`,
						disabled: busy,
						"data-key": "access-apply",
						onClick: () => void this.#applyAccess(surface),
					},
					busy ? h("span", { class: "surface-site-spinner", "aria-hidden": "true" }) : null,
					busy ? chosen.busy : chosen.action,
				),
			),
		);
	}

	async #applyAccess(surface: SurfaceSummary): Promise<void> {
		const target = this.#target;
		const pending = this.#pending;
		const loaded = this.#loaded;
		if (!this.#canManage() || !target || !pending || !loaded || this.#accessStep === "applying") return;
		const change: SiteAccessChange =
			pending === "live"
				? { access: "live" }
				: pending === "private"
					? { access: "private" }
					: { access: "offline", message: this.#messageInput.value.trim() };
		const problem = validateSiteAccessChange(change);
		if (problem) {
			this.#accessProblem = accessProblemText(problem);
			this.#paint(true);
			return;
		}
		const publishKey =
			pending === "live" &&
			!this.#host.store.layerApprovalBlock(surface.id) &&
			this.#alsoPublish &&
			this.#host.previewReady(surface.id) &&
			this.#host.canWrite?.() !== false &&
			this.#host.store.layers(surface.id).some((layer) => layer.on)
				? this.#host.store.layerPublishKey(surface)
				: undefined;
		this.#accessStep = "applying";
		this.#accessProblem = undefined;
		this.#paint(true);
		this.#host.changed();
		try {
			const result = await target.client.setAccess(target.siteId, change, this.#host.signal);
			if (target !== this.#target) return;
			const entry = { ...loaded.entry, isPublic: result.isPublic, offlineMessage: result.offlineMessage };
			const sites = new Map(loaded.state.sites).set(target.siteId, entry);
			this.#loaded = { state: { ...loaded.state, sites }, entry };
			this.#clearSecrets();
			this.#pending = null;
			this.#alsoPublish = false;
			this.#accessStep = "done";
			clearTimeout(this.#accessTimer);
			this.#accessTimer = setTimeout(() => {
				if (this.#accessStep !== "done") return;
				this.#accessStep = "idle";
				this.#paint(true);
			}, SITE_PANEL_DONE_MS);
			if (publishKey && this.#surface) {
				if (
					publishKey !== this.#host.store.layerPublishKey(this.#surface) ||
					!this.#host.previewReady(surface.id) ||
					this.#host.canWrite?.() === false
				) {
					this.#accessProblem = t("The site is live. Layers changed, so review them before publishing.");
				} else {
					this.#siteOpen = false;
					this.#host.store.setMode("preview");
					void this.#host.store.publishLayers(surface.id);
				}
			}
		} catch (error) {
			if (target !== this.#target) return;
			this.#accessStep = "idle";
			this.#accessProblem = addressRefusal(error, phrase("The change did not go through. Try again."));
		}
		this.#paint(true);
		this.#host.changed();
	}

	#publishingCard(surface: SurfaceSummary): HTMLElement {
		const store = this.#host.store;
		const manage = this.#canManage();
		if (!surface.externalHostUrl) {
			return h(
				"div",
				{ class: "surface-site-card" },
				h(
					"span",
					{ class: "surface-site-card-copy" },
					h("b", null, t("Publish goes to Qorpera Edge")),
					h(
						"span",
						null,
						t(
							"Qorpera builds the site and serves {site}. Already have the site on GitHub and a host? Connect it and keep working the way you do.",
							{ site: this.#siteName() },
						),
					),
				),
				h(
					"button",
					{
						type: "button",
						class: "surface-site-btn",
						disabled: !manage,
						"data-key": "connect-host",
						onClick: () => this.#startWizard(surface),
					},
					h("img", { class: "surface-site-logo", src: "./assets/provider-github.svg", alt: "" }),
					t("Connect a site you already host"),
				),
			);
		}
		const target = surface.publishTarget ?? "qorpera_edge";
		const extHost = hostOfUrl(surface.externalHostUrl);
		const hostLine =
			target === "qorpera_edge"
				? t("Served by Qorpera Edge · {site}", { site: this.#edgeName() })
				: surface.externalHostProvider === "custom"
					? t("Hosted elsewhere · {site}", { site: extHost })
					: t("Hosted on {host} · {site}", { host: hostNameCap(surface.externalHostProvider), site: extHost });
		const run = store.layerPublish(surface.id);
		const saving =
			Boolean(store.state.busy[`surface:external-host:${surface.id}`]) ||
			surface.publishStatus === "publishing" ||
			Boolean(run && run.step !== "done" && run.step !== "failed");
		const shortLabels: Readonly<Record<SurfacePublishTarget, string>> = {
			qorpera_edge: t("Qorpera Edge"),
			github_pr: t("Pull request"),
			github_push: t("Push"),
		};
		return h(
			"div",
			{ class: "surface-site-card" },
			h(
				"div",
				{ class: "surface-site-repo" },
				h("img", { class: "surface-site-logo", src: "./assets/provider-github.svg", alt: "" }),
				h(
					"span",
					{ class: "surface-site-card-copy" },
					h("b", null, surface.repositoryKey ? this.#sourceLabel(surface) : t("No repository")),
					surface.repositorySubpath
						? h("span", null, t("Folder {folder}", { folder: surface.repositorySubpath }))
						: null,
					h("span", null, hostLine),
				),
				h(
					"button",
					{
						type: "button",
						class: "surface-site-btn is-small",
						disabled: !manage || saving,
						"data-key": "change-host",
						onClick: () => this.#startWizard(surface),
					},
					t("Change"),
				),
			),
			h(
				"div",
				{ class: "surface-site-target" },
				surface.autoPublish
					? h("span", { class: "surface-site-note" }, t("GitHub publishing turns off auto-publish on approval."))
					: null,
				h("span", null, t("Publish to")),
				h(
					"div",
					{ class: "surface-site-seg", role: "group", "aria-label": t("Publish to") },
					...SEGMENT_TARGETS.map((option) =>
						h(
							"button",
							{
								type: "button",
								class: "surface-site-seg-btn",
								"aria-pressed": String(target === option),
								disabled: !manage || saving,
								"data-key": `target:${option}`,
								onClick: () => void this.#setTarget(surface, option),
							},
							shortLabels[option],
						),
					),
				),
			),
			h(
				"span",
				{ class: "surface-site-note" },
				this.#targetNote(
					surface.externalHostProvider ?? "custom",
					this.#sourceLabel(surface),
					target,
					surface.defaultBranch ?? "main",
				),
			),
			h(
				"button",
				{
					type: "button",
					class: "surface-site-link is-quiet",
					disabled: !manage || saving,
					"data-key": "disconnect-host",
					onClick: () => void this.#setTarget(surface, null),
				},
				t("Disconnect host and keep repository"),
			),
			this.#hostProblem ? h("span", { class: "surface-site-problem", role: "alert" }, this.#hostProblem) : null,
		);
	}

	#targetNote(
		provider: SurfaceExternalHostProvider,
		repo: string,
		target: SurfacePublishTarget,
		branch: string,
	): string {
		const hostCap = hostNameCap(provider);
		if (target === "github_pr")
			return t("Changes arrive as a pull request to {branch} on {repo}. {host} deploys them when you merge.", {
				branch,
				repo,
				host: hostCap,
			});
		if (target === "github_push")
			return t("Changes go straight to {branch} on {repo}. {host} deploys them right away.", {
				branch,
				repo,
				host: hostCap,
			});
		return t("Qorpera builds {repo} and serves it at {site}. Connect the domain separately when you’re ready.", {
			site: this.#edgeName(),
			repo,
		});
	}

	async #setTarget(surface: SurfaceSummary, target: SurfacePublishTarget | null): Promise<void> {
		if ((surface.publishTarget ?? "qorpera_edge") === target || this.#hostSaving) return;
		this.#disarm();
		this.#pending = null;
		this.#hostProblem = undefined;
		const problem = await this.#host.store.connectSurfaceWebsite({
			previous: surface,
			source: null,
			externalHostUrl: target ? (surface.externalHostUrl ?? null) : null,
			externalHostProvider: target ? (surface.externalHostProvider ?? null) : null,
			publishTarget: target ?? "qorpera_edge",
		});
		if (surface.id !== this.#surface?.id || this.#host.signal.aborted || this.#wizard || !this.#siteOpen) return;
		if (problem) {
			this.#hostProblem = CONNECTION_PROBLEMS.has(problem)
				? t(problem)
				: t("Publishing settings could not be saved. Try again.");
		}
		this.#paint(true);
		this.#host.changed();
	}

	#startWizard(surface: SurfaceSummary, address?: string): void {
		this.#wizard = 1;
		this.#hostProblem = undefined;
		this.#draft = {
			previous: surface,
			repositoryKey: surface.repositoryKey ?? "",
			repositorySubpath: surface.repositorySubpath ?? "",
			provider: surface.externalHostProvider ?? "cloudflare",
			url: address ?? surface.externalHostUrl ?? "",
			target: surface.externalHostUrl ? (surface.publishTarget ?? "github_pr") : "github_pr",
		};
		this.#repos = undefined;
		this.#reposFailed = false;
		this.#folderInput.value = this.#draft.repositorySubpath;
		this.#urlInput.value = this.#draft.url;
		this.#paint(true);
		void this.#loadRepos();
	}

	async #loadRepos(): Promise<void> {
		const request = ++this.#reposRequest;
		this.#reposFailed = false;
		try {
			const repos = await this.#host.store.listCodeRepositories(this.#host.signal);
			if (request !== this.#reposRequest || this.#host.signal.aborted) return;
			this.#repos = repos.filter((repo) => repo.sourceUrl?.startsWith("https://github.com/"));
		} catch {
			if (request !== this.#reposRequest || this.#host.signal.aborted) return;
			this.#reposFailed = true;
			this.#repos = undefined;
		}
		this.#paint(true);
	}

	#wizardView(surface: SurfaceSummary): HTMLElement {
		const draft = this.#draft;
		const step = this.#wizard;
		if (!draft) return h("div");
		const titles: Readonly<Record<1 | 2 | 3, { title: string; sub: string }>> = {
			1: {
				title: t("Which repository is the site?"),
				sub: t("Qorpera reads the code from GitHub, so every layer is previewed on the real site."),
			},
			2: {
				title: t("Where does it run today?"),
				sub: t("Choose the host that deploys your site from GitHub. Your DNS can be somewhere else."),
			},
			3: {
				title: t("What should Publish do?"),
				sub: t("Pick how finished layers leave Qorpera. You can switch any time."),
			},
		};
		const shown = titles[step === 0 ? 1 : step];
		const body = step === 1 ? this.#repoStep(draft) : step === 2 ? this.#hostStep(draft) : this.#targetStep(draft);
		const nextDisabled =
			this.#hostSaving || (step === 1 && !this.#repos?.some((repo) => repo.repositoryKey === draft.repositoryKey));
		return h(
			"div",
			{ class: "surface-site-wizard" },
			h(
				"div",
				{ class: "surface-site-wizard-head" },
				h(
					"button",
					{
						type: "button",
						class: "surface-site-icon-btn",
						"aria-label": t("Back"),
						disabled: this.#hostSaving,
						"data-key": "wizard-back",
						onClick: () => {
							this.#wizard = (step > 1 ? step - 1 : 0) as Wizard;
							this.#hostProblem = undefined;
							this.#paint(true);
						},
					},
					icon("back"),
				),
				h(
					"span",
					{ class: "surface-site-card-copy" },
					h("b", null, t("Connect a site you already host")),
					h("span", null, t("Step {step} of 3", { step })),
				),
			),
			h(
				"div",
				{ class: "surface-site-progress", "aria-hidden": "true" },
				...[1, 2, 3].map((index) => h("span", { class: index <= step ? "is-on" : "" })),
			),
			h("h3", null, shown.title),
			h("p", { class: "surface-site-note" }, shown.sub),
			body,
			this.#hostProblem ? h("span", { class: "surface-site-problem", role: "alert" }, this.#hostProblem) : null,
			h(
				"div",
				{ class: "surface-site-actions" },
				h(
					"button",
					{
						type: "button",
						class: "surface-site-btn",
						disabled: this.#hostSaving,
						"data-key": "wizard-cancel",
						onClick: () => {
							this.#wizard = 0;
							this.#draft = undefined;
							this.#hostProblem = undefined;
							this.#paint(true);
						},
					},
					t("Cancel"),
				),
				h(
					"button",
					{
						type: "button",
						class: "surface-site-btn is-primary",
						disabled: nextDisabled,
						"data-key": "wizard-next",
						onClick: () => void this.#wizardNext(surface),
					},
					step === 3 ? (this.#hostSaving ? t("Connecting…") : t("Connect site")) : t("Continue"),
				),
			),
		);
	}

	#choice(
		key: string,
		pressed: boolean,
		label: string,
		note: string,
		press: () => void,
		end?: Node | null,
		badge?: string,
	): HTMLElement {
		return h(
			"button",
			{
				type: "button",
				class: "surface-site-choice",
				disabled: this.#hostSaving,
				"aria-pressed": String(pressed),
				"data-key": key,
				onClick: press,
			},
			h("span", { class: "surface-site-radio", "aria-hidden": "true" }),
			h(
				"span",
				{ class: "surface-site-card-copy" },
				h(
					"span",
					{ class: "surface-site-choice-title" },
					h("b", null, label),
					badge ? h("span", { class: "surface-site-badge" }, badge) : null,
				),
				h("span", null, note),
			),
			end ?? null,
		);
	}

	#repoStep(draft: HostDraft): HTMLElement {
		const repos = this.#repos;
		const pick = (key: string) => {
			if (draft.repositoryKey === key) return;
			draft.repositoryKey = key;
			draft.repositorySubpath = key === draft.previous.repositoryKey ? (draft.previous.repositorySubpath ?? "") : "";
			this.#folderInput.value = draft.repositorySubpath;
			this.#hostProblem = undefined;
			this.#paint(true);
		};
		if (!repos)
			return h(
				"p",
				{ class: "surface-site-note" },
				this.#reposFailed
					? t("The repositories could not be loaded. Try again in a moment.")
					: t("Loading repositories…"),
			);
		if (repos.length === 0)
			return h(
				"p",
				{ class: "surface-site-note" },
				t("No GitHub repositories are connected yet. Connect GitHub in Company connections first."),
			);
		return h(
			"div",
			{ class: "surface-site-choices" },
			...repos.map((repo) =>
				this.#choice(
					`repo:${repo.repositoryKey}`,
					draft.repositoryKey === repo.repositoryKey,
					repoLabel(repo),
					t("Branch {branch}", { branch: websiteBranch(draft.previous, repo) }),
					() => pick(repo.repositoryKey),
					h("img", { class: "surface-site-logo", src: "./assets/provider-github.svg", alt: "" }),
				),
			),
			repos.some((repo) => repo.repositoryKey === draft.repositoryKey)
				? h("label", { class: "surface-site-field" }, h("span", null, t("Subfolder (optional)")), this.#folderInput)
				: null,
		);
	}

	#hostStep(draft: HostDraft): HTMLElement {
		const notes: Readonly<Record<SurfaceExternalHostProvider, string>> = {
			cloudflare: t("Pages or Workers connected to GitHub"),
			vercel: t("Deploys from GitHub on every push"),
			custom: t("Netlify, your own server or anything else"),
		};
		const labels: Readonly<Record<SurfaceExternalHostProvider, string>> = {
			cloudflare: "Cloudflare",
			vercel: "Vercel",
			custom: t("Somewhere else"),
		};
		return h(
			"div",
			{ class: "surface-site-choices" },
			...PROVIDERS.map((provider) =>
				this.#choice(
					`provider:${provider}`,
					draft.provider === provider,
					labels[provider],
					notes[provider],
					() => {
						draft.provider = provider;
						this.#paint(true);
					},
					provider === "cloudflare"
						? h("img", { class: "surface-site-logo", src: "./assets/provider-cloudflare.svg", alt: "" })
						: provider === "custom"
							? icon("globe")
							: h("span", { class: "surface-site-vercel", "aria-hidden": "true" }),
				),
			),
			h("label", { class: "surface-site-field" }, h("span", null, t("Address visitors use today")), this.#urlInput),
		);
	}

	#targetStep(draft: HostDraft): HTMLElement {
		const selected = this.#repos?.find((item) => item.repositoryKey === draft.repositoryKey);
		const repo = selected ? repoLabel(selected) : draft.repositoryKey;
		const branch = selected ? websiteBranch(draft.previous, selected) : "main";
		const labels: Readonly<Record<SurfacePublishTarget, string>> = {
			github_pr: t("Open a pull request"),
			github_push: t("Push to {branch}", { branch }),
			qorpera_edge: t("Qorpera Edge"),
		};
		const hostCap = hostNameCap(draft.provider);
		const flow =
			draft.target === "qorpera_edge"
				? [t("Qorpera builds"), t("Qorpera Edge"), this.#edgeName()]
				: draft.target === "github_pr"
					? [t("Pull request"), t("You merge"), t("{host} deploys", { host: hostCap })]
					: [t("Push to {branch}", { branch }), t("{host} deploys", { host: hostCap })];
		return h(
			"div",
			{ class: "surface-site-choices" },
			...WIZARD_TARGETS.map((target) =>
				this.#choice(
					`wizard-target:${target}`,
					draft.target === target,
					labels[target],
					this.#targetNote(draft.provider, repo, target, branch),
					() => {
						draft.target = target;
						this.#paint(true);
					},
					null,
					target === "github_pr" ? t("Recommended") : undefined,
				),
			),
			h(
				"div",
				{ class: "surface-site-flow" },
				draft.repositorySubpath ? h("span", null, t("Folder {folder}", { folder: draft.repositorySubpath })) : null,
				draft.repositorySubpath && draft.target !== "qorpera_edge"
					? h(
							"span",
							{ class: "surface-site-note" },
							t("Preview uses this folder. GitHub receives the full commit."),
						)
					: null,
				h("span", { class: "surface-site-note" }, t("Connecting won’t publish the site or change DNS.")),
				(draft.repositoryKey !== draft.previous.repositoryKey ||
					draft.repositorySubpath !== (draft.previous.repositorySubpath ?? "")) &&
					draft.previous.activeSessionCount
					? h(
							"span",
							{ class: "surface-site-note" },
							t("When you switch repositories, finished conversations without edits move to history."),
						)
					: null,
				this.#surface?.autoPublish && draft.target !== "qorpera_edge"
					? h("span", { class: "surface-site-note" }, t("GitHub publishing turns off auto-publish on approval."))
					: null,
				h("span", null, t("When you click Publish")),
				h(
					"div",
					{ class: "surface-site-flow-steps" },
					...flow
						.flatMap((label, index) => [
							h("span", { class: "surface-site-flow-step" }, label),
							index < flow.length - 1 ? icon("chevron") : null,
						])
						.filter((node): node is HTMLElement | SVGSVGElement => node !== null),
				),
			),
		);
	}

	async #wizardNext(surface: SurfaceSummary): Promise<void> {
		const draft = this.#draft;
		if (!draft) return;
		if (this.#wizard === 1) {
			const folder = normalizeSurfaceRepositorySubpath(this.#folderInput.value);
			if (folder && !isSurfaceRepositorySubpath(folder)) {
				this.#hostProblem = t("Use a relative subfolder like packages/web.");
				this.#paint(true);
				this.#folderInput.focus();
				return;
			}
			draft.repositorySubpath = folder ?? "";
			this.#folderInput.value = draft.repositorySubpath;
		}
		if (this.#wizard === 2 && !normalizeExternalHostUrl(this.#urlInput.value)) {
			this.#hostProblem = t("Enter a valid https:// address such as https://example.com.");
			this.#paint(true);
			return;
		}
		if (this.#wizard < 3) {
			this.#wizard = (this.#wizard + 1) as Wizard;
			this.#hostProblem = undefined;
			this.#paint(true);
			return;
		}
		const url = normalizeExternalHostUrl(this.#urlInput.value);
		if (!url) {
			this.#wizard = 2;
			this.#hostProblem = t("Enter a valid https:// address such as https://example.com.");
			this.#paint(true);
			return;
		}
		const repo = this.#repos?.find((item) => item.repositoryKey === draft.repositoryKey);
		if (!repo?.sourceUrl || this.#hostSaving || draft.previous.id !== surface.id) return;
		this.#hostSaving = true;
		this.#hostProblem = undefined;
		this.#paint(true);
		const problem = await this.#host.store.connectSurfaceWebsite({
			previous: draft.previous,
			source: {
				repositoryKey: repo.repositoryKey,
				repositorySubpath: draft.repositorySubpath || null,
				githubRepository: repoLabel(repo),
				defaultBranch: websiteBranch(draft.previous, repo),
			},
			externalHostUrl: url,
			externalHostProvider: draft.provider,
			publishTarget: draft.target,
		});
		if (this.#draft !== draft || this.#host.signal.aborted) return;
		this.#hostSaving = false;
		if (problem) {
			this.#hostProblem = CONNECTION_PROBLEMS.has(problem)
				? t(problem)
				: t("The site could not be connected. Try again.");
			this.#paint(true);
			return;
		}
		this.#wizard = 0;
		this.#draft = undefined;
		this.#pending = null;
		this.#disarm();
		this.#paint(true);
		this.#host.changed();
	}

	#domainsView(surface: SurfaceSummary): HTMLElement {
		const loaded = this.#loaded;
		const rows: HTMLElement[] = [];
		const native =
			loaded?.state.hostsDomain && loaded.entry.slug
				? `${loaded.entry.slug}.${loaded.state.hostsDomain}`
				: hostOfUrl(surface.liveUrl);
		if (this.#served()) {
			const host = hostNameCap(surface.externalHostProvider);
			rows.push(
				this.#domainRow(
					hostOfUrl(surface.externalHostUrl),
					t("Pointed at {host}, managed there", { host: hostName(surface.externalHostProvider) }),
					t("On {host}", { host }),
					surface.externalHostProvider === "cloudflare" ? "is-cf" : "is-ok",
					surface.externalHostUrl ?? undefined,
				),
			);
			if (native)
				rows.push(
					this.#domainRow(
						native,
						t("Qorpera Edge address. Its access settings still apply."),
						t("Connected"),
						"is-ok",
					),
				);
			return h("div", { class: "surface-site-domains" }, ...rows);
		}
		const main = liveDomain(loaded?.entry);
		for (const domain of loaded?.entry.domains ?? []) {
			const waiting = domainWaiting(domain.status);
			const note = waiting
				? t("Waiting for the DNS records")
				: domain.status === "dns_verified"
					? t("HTTPS ready in a few minutes")
					: domain.proxied
						? t("Proxied through Cloudflare")
						: domain.id === main?.id
							? t("Main address")
							: t("Also opens the site");
			rows.push(
				this.#domainRow(
					domain.hostname,
					note,
					waiting ? t("Pending") : t("Connected"),
					waiting ? "is-wait" : domain.proxied ? "is-cf" : "is-ok",
					waiting ? () => this.#resumeDomain(domain) : undefined,
				),
			);
		}
		if (native) rows.push(this.#domainRow(native, t("Free address, always on"), t("Connected"), "is-ok"));
		return h("div", { class: "surface-site-domains" }, ...rows, this.#addView(surface));
	}

	#domainRow(name: string, note: string, badge: string, tone: string, action?: string | (() => void)): HTMLElement {
		const parts = [
			h(
				"span",
				{ class: `surface-site-domain-icon ${tone}`, "aria-hidden": "true" },
				tone === "is-cf"
					? h("img", { class: "surface-site-logo", src: "./assets/provider-cloudflare.svg", alt: "" })
					: icon("globe"),
			),
			h("span", { class: "surface-site-card-copy" }, h("b", null, name), h("span", null, note)),
			h("span", { class: `surface-site-badge ${tone}` }, badge),
		];
		if (typeof action === "string")
			return h(
				"a",
				{
					class: "surface-site-domain",
					"data-key": "open-site",
					href: action,
					target: "_blank",
					rel: "noopener noreferrer",
					"aria-label": t("Open {host}", { host: name }),
				},
				...parts,
				icon("external"),
			);
		return action
			? h(
					"button",
					{ type: "button", class: "surface-site-domain", "data-key": `domain:${name}`, onClick: action },
					...parts,
				)
			: h("div", { class: "surface-site-domain" }, ...parts);
	}

	#resumeDomain(domain: SiteCustomDomain): void {
		this.#addHost = domain.hostname;
		this.#dnsAt = domain.proxied ? "cf" : "other";
		this.#proxied = domain.proxied;
		this.#add = "dns";
		this.#addProblem = undefined;
		this.#paint(true);
	}

	#addView(surface: SurfaceSummary): HTMLElement | null {
		const manage = this.#canManage();
		const loaded = this.#loaded;
		if (!loaded) return null;
		if (this.#add === "idle") {
			if (!manage || !loaded.state.domainsEnabled) return null;
			return h(
				"button",
				{
					type: "button",
					class: "surface-site-link",
					"data-key": "add-domain",
					onClick: () => {
						this.#add = "enter";
						this.#addProblem = undefined;
						this.#domainInput.value = "";
						this.#paint(true);
						queueMicrotask(() => this.#domainInput.focus());
					},
				},
				icon("plus"),
				t("Connect a domain you own"),
			);
		}
		const cancel = h(
			"button",
			{
				type: "button",
				class: "surface-site-btn",
				"data-key": "add-cancel",
				disabled: this.#addBusy,
				onClick: () => this.#cancelAdd(),
			},
			t("Cancel"),
		);
		const problem = this.#addProblem
			? h("span", { class: "surface-site-problem", role: "alert" }, this.#addProblem)
			: null;
		if (this.#add === "enter") {
			return h(
				"div",
				{ class: "surface-site-pending" },
				h("label", { class: "surface-site-field" }, h("span", null, t("Domain")), this.#domainInput),
				problem,
				manage && !surface.externalHostUrl
					? h(
							"button",
							{
								type: "button",
								class: "surface-site-link",
								"data-key": "domain-connect-host",
								onClick: () => {
									const address = normalizeExternalHostUrl(this.#domainInput.value);
									this.#cancelAdd();
									this.#startWizard(surface, address ?? undefined);
								},
							},
							t("Already hosted? Connect via GitHub"),
						)
					: null,
				h(
					"div",
					{ class: "surface-site-actions" },
					cancel,
					h(
						"button",
						{
							type: "button",
							class: "surface-site-btn is-primary",
							"data-key": "add-continue",
							onClick: () => this.#submitDomain(),
						},
						t("Continue"),
					),
				),
			);
		}
		if (this.#add === "where") {
			return h(
				"div",
				{ class: "surface-site-pending" },
				h(
					"span",
					{ class: "surface-site-card-copy" },
					h("b", null, t("Where is the DNS for {domain}?", { domain: this.#addHost })),
					h("span", null, t("Cloudflare works a little differently, so we ask.")),
				),
				h(
					"button",
					{
						type: "button",
						class: "surface-site-choice is-next",
						"data-key": "dns-cloudflare",
						disabled: this.#addBusy,
						onClick: () => {
							this.#dnsAt = "cf";
							this.#proxied = true;
							this.#add = "cf";
							this.#cfConnected = undefined;
							this.#tokenInput.value = "";
							this.#agentConsent.checked = false;
							void this.#checkCloudflare();
							this.#paint(true);
						},
					},
					h("img", { class: "surface-site-logo", src: "./assets/provider-cloudflare.svg", alt: "" }),
					h(
						"span",
						{ class: "surface-site-card-copy" },
						h("b", null, t("Cloudflare")),
						h("span", null, t("Keep the orange cloud. We can add the records for you.")),
					),
					icon("chevron"),
				),
				h(
					"button",
					{
						type: "button",
						class: "surface-site-choice is-next",
						"data-key": "dns-elsewhere",
						disabled: this.#addBusy,
						onClick: () => {
							this.#dnsAt = "other";
							this.#proxied = false;
							void this.#addDomain(surface, false, "dns");
						},
					},
					icon("globe"),
					h(
						"span",
						{ class: "surface-site-card-copy" },
						h("b", null, t("Somewhere else")),
						h("span", null, t("GoDaddy, Namecheap, one.com and the rest")),
					),
					icon("chevron"),
				),
				problem,
				h("div", { class: "surface-site-actions" }, cancel),
			);
		}
		if (this.#add === "cf") return this.#cloudflareView(surface, cancel, problem);
		if (this.#add === "cfrun") return this.#cloudflareRun(loaded);
		return this.#dnsView(loaded, cancel, problem);
	}

	#cloudflareView(surface: SurfaceSummary, cancel: HTMLElement, problem: HTMLElement | null): HTMLElement {
		const connected = this.#cfConnected === true;
		this.#agentConsent.disabled = this.#addBusy;
		this.#tokenInput.disabled = this.#addBusy;
		const canAuto = this.#canManage() && Boolean(this.#host.cloudflare?.());
		return h(
			"div",
			{ class: "surface-site-pending" },
			h(
				"span",
				{ class: "surface-site-card-copy" },
				h("b", null, t("{domain} on Cloudflare", { domain: this.#addHost })),
				h(
					"span",
					null,
					connected
						? t("Cloudflare is already connected, so we can add the records for you.")
						: t("Connect Cloudflare once and we add the records for you, now and later."),
				),
			),
			h(
				"div",
				{ class: "surface-site-toggle-row" },
				h(
					"span",
					{ class: "surface-site-card-copy" },
					h("b", null, t("Keep Cloudflare proxy on")),
					h(
						"span",
						null,
						this.#proxied
							? t("Orange cloud stays. We check a TXT record instead.")
							: t("DNS only. Traffic comes straight to Qorpera."),
					),
				),
				h("button", {
					type: "button",
					class: "surface-switch surface-site-switch is-cf",
					role: "switch",
					"aria-checked": String(this.#proxied),
					"aria-label": t("Keep Cloudflare proxy on"),
					"data-key": "proxy",
					disabled: this.#addBusy,
					onClick: () => {
						this.#proxied = !this.#proxied;
						this.#paint(true);
					},
				}),
			),
			canAuto && !connected
				? h("label", { class: "surface-site-field" }, h("span", null, t("Cloudflare API token")), this.#tokenInput)
				: null,
			canAuto && !connected
				? h(
						"label",
						{ class: "surface-site-note surface-site-consent" },
						this.#agentConsent,
						t("Save this zone’s token in Company connections and allow all company agents to use it."),
					)
				: null,
			canAuto && connected
				? h(
						"span",
						{ class: "surface-site-ok" },
						h("span", { class: "surface-site-dot", "aria-hidden": "true" }),
						t("Cloudflare is connected."),
					)
				: null,
			problem,
			h(
				"div",
				{ class: "surface-site-actions" },
				h(
					"button",
					{
						type: "button",
						class: "surface-site-btn",
						disabled: this.#addBusy,
						"data-key": "cf-manual",
						onClick: () => void this.#addDomain(surface, this.#proxied, "dns"),
					},
					t("Add them myself"),
				),
				h("span", { class: "surface-site-spacer" }),
				cancel,
				canAuto
					? h(
							"button",
							{
								type: "button",
								class: "surface-site-btn is-primary",
								disabled:
									this.#addBusy ||
									(!connected && (!this.#tokenInput.value.trim() || !this.#agentConsent.checked)),
								"data-key": "cf-auto",
								onClick: () => void this.#autoCloudflare(surface),
							},
							connected ? t("Add records") : t("Connect and add"),
						)
					: null,
			),
		);
	}

	#syncTokenButton(): void {
		const button = this.el.querySelector<HTMLButtonElement>('[data-key="cf-auto"]');
		if (button)
			button.disabled =
				this.#addBusy ||
				(this.#cfConnected !== true && (!this.#tokenInput.value.trim() || !this.#agentConsent.checked));
	}

	async #checkCloudflare(): Promise<void> {
		const access = this.#host.cloudflare?.();
		if (!access) return;
		try {
			this.#cfConnected = await access.connected(this.#host.signal);
		} catch {
			this.#cfConnected = false;
		}
		this.#paint(true);
	}

	#pendingDomain(): SiteCustomDomain | undefined {
		return this.#loaded?.entry.domains.find((domain) => domain.hostname === this.#addHost);
	}

	#cloudflareSteps(loaded: Loaded): { readonly label: string; readonly at: number }[] {
		const domain = this.#pendingDomain();
		const records = domain ? siteDomainRecords(loaded.state, domain) : [];
		const routing = records.find((record) => record.type !== "TXT");
		const txt = records.find((record) => record.type === "TXT");
		return [
			{
				label: routing
					? domain?.proxied
						? t("Add {type} {name} to {value}, proxied", {
								type: routing.type,
								name: recordName(routing),
								value: routing.value,
							})
						: t("Add {type} {name} to {value}", {
								type: routing.type,
								name: recordName(routing),
								value: routing.value,
							})
					: t("Add the address record"),
				at: 0,
			},
			{
				label: txt
					? t("Add TXT {name} to prove it is yours", { name: recordName(txt) })
					: t("Wait for the record to resolve"),
				at: 1,
			},
			{ label: t("Issue HTTPS for {domain}", { domain: this.#addHost }), at: 2 },
		];
	}

	#cloudflareAt(): number {
		const domain = this.#pendingDomain();
		if (!domain) return 0;
		if (domain.status === "tls_active") return 3;
		if (domain.status === "dns_verified") return 2;
		const session = this.#cfSessionId ? this.#host.store.session(this.#cfSessionId) : undefined;
		return session && isRunningSession(session) ? 0 : 1;
	}

	#cloudflareRun(loaded: Loaded): HTMLElement {
		const at = this.#cloudflareAt();
		const session = this.#cfSessionId ? this.#host.store.session(this.#cfSessionId) : undefined;
		const failed = session?.state === "failed";
		const waits = session && at === 0 && isRunningSession(session) && waitsToRun(session);
		const doing = waits ? -1 : at;
		return h(
			"div",
			{ class: "surface-site-pending", role: "status" },
			h("b", null, t("Setting up {domain} on Cloudflare", { domain: this.#addHost })),
			...this.#cloudflareSteps(loaded).map((step) =>
				h(
					"div",
					{ class: `surface-site-step${at > step.at ? " is-done" : doing === step.at ? " is-doing" : ""}` },
					h(
						"span",
						{ class: "surface-site-step-mark", "aria-hidden": "true" },
						at > step.at
							? icon("check")
							: doing === step.at
								? h("span", { class: "surface-site-spinner" })
								: null,
					),
					h("span", null, step.label),
				),
			),
			waits ? h("span", { class: "surface-site-note" }, waitLine(session)) : null,
			failed
				? h(
						"span",
						{ class: "surface-site-problem", role: "alert" },
						t("The records could not be added on Cloudflare. Add them yourself instead."),
					)
				: null,
			h(
				"div",
				{ class: "surface-site-actions" },
				failed || waits || at >= 1
					? h(
							"button",
							{
								type: "button",
								class: "surface-site-btn",
								"data-key": "cf-show-records",
								onClick: () => {
									this.#add = "dns";
									this.#paint(true);
								},
							},
							t("Show the records"),
						)
					: null,
				h("span", { class: "surface-site-spacer" }),
				h(
					"button",
					{ type: "button", class: "surface-site-btn", "data-key": "cf-hide", onClick: () => this.#cancelAdd() },
					t("Close"),
				),
			),
		);
	}

	#dnsView(loaded: Loaded, cancel: HTMLElement, problem: HTMLElement | null): HTMLElement {
		const domain = this.#pendingDomain();
		const records = domain ? siteDomainRecords(loaded.state, domain) : [];
		const intro =
			this.#dnsAt === "cf"
				? domain?.proxied
					? t(
							"Add these in Cloudflare under DNS. Leave the orange cloud on for the CNAME. We check on our own and set up HTTPS.",
						)
					: t("Add this in Cloudflare under DNS with the cloud grey. We check on our own and set up HTTPS.")
				: t(
						"Add this record where you bought the domain. We check for it on our own and set up HTTPS once it shows up.",
					);
		return h(
			"div",
			{ class: "surface-site-pending" },
			h(
				"span",
				{ class: "surface-site-card-copy" },
				h("b", null, t("Point {domain} here", { domain: this.#addHost })),
				h("span", null, intro),
			),
			...records.map((record, index) =>
				h(
					"div",
					{ class: "surface-site-record" },
					h("span", null, t("Type")),
					h("b", null, record.type),
					h(
						"span",
						{ class: `surface-site-proxy${domain?.proxied ? " is-on" : ""}` },
						this.#dnsAt === "cf" && record.type !== "TXT" ? (domain?.proxied ? t("Proxied") : t("DNS only")) : "",
					),
					h("span", null, t("Name")),
					h("b", null, recordName(record)),
					this.#copyButton(`name:${index}`, recordName(record)),
					h("span", null, t("Value")),
					h("b", null, record.value),
					this.#copyButton(`value:${index}`, record.value),
				),
			),
			problem,
			h(
				"div",
				{ class: "surface-site-actions" },
				h(
					"span",
					{ class: "surface-site-wait" },
					h("span", { class: "surface-site-dot", "aria-hidden": "true" }),
					this.#checking ? t("Checking now…") : t("Not found yet. We keep checking."),
				),
				cancel,
				h(
					"button",
					{
						type: "button",
						class: "surface-site-btn is-primary",
						disabled: this.#checking || !domain,
						"data-key": "check-now",
						onClick: () => void this.#checkNow(),
					},
					t("Check now"),
				),
			),
		);
	}

	#cancelAdd(): void {
		this.#tokenInput.value = "";
		this.#agentConsent.checked = false;
		this.#cfSessionId = undefined;
		this.#add = "idle";
		this.#addHost = "";
		this.#addProblem = undefined;
		this.#checking = false;
		this.#paint(true);
	}

	#submitDomain(): void {
		const hostname = this.#domainInput.value
			.trim()
			.toLowerCase()
			.replace(/^https?:\/\//, "")
			.replace(/[/?#].*$/, "")
			.replace(/\.$/, "");
		const invalid = validateCustomDomainInput(hostname);
		if (invalid) {
			this.#addProblem = domainProblemText(invalid);
			this.#paint(true);
			return;
		}
		this.#addHost = hostname;
		this.#addProblem = undefined;
		this.#add = "where";
		this.#paint(true);
	}

	async #addDomain(surface: SurfaceSummary, proxied: boolean, next: AddStep): Promise<boolean> {
		const target = this.#target;
		const loaded = this.#loaded;
		this.#tokenInput.value = "";
		this.#agentConsent.checked = false;
		if (!target || !loaded || this.#addBusy || !this.#canManage()) return false;
		const existing = this.#pendingDomain();
		if (existing) {
			if (existing.proxied !== proxied || !domainWaiting(existing.status)) {
				this.#addProblem = t("This domain is already listed. Check its current settings above.");
				this.#paint(true);
				return false;
			}
			this.#add = next;
			this.#paint(true);
			return true;
		}
		this.#addBusy = true;
		this.#addProblem = undefined;
		this.#paint(true);
		try {
			const added = await target.client.addDomain(
				target.siteId,
				this.#addHost,
				isApexHostname(this.#addHost),
				this.#host.signal,
				{ proxied },
			);
			if (target !== this.#target || surface.id !== this.#surface?.id) return false;
			const domain: SiteCustomDomain = {
				id: added.id,
				hostname: added.hostname,
				isApex: added.isApex,
				isPrimary: added.isPrimary,
				proxied: added.proxied,
				status: added.status,
				verificationToken: added.verificationToken,
				lastCheckedAt: null,
				verifiedAt: null,
				tlsActiveAt: null,
				lastError: null,
			};
			const entry = { ...loaded.entry, domains: [...loaded.entry.domains, domain] };
			this.#loaded = {
				state: { ...loaded.state, sites: new Map(loaded.state.sites).set(target.siteId, entry) },
				entry,
			};
			this.#add = next;
			this.#schedule();
			return true;
		} catch (error) {
			if (target === this.#target)
				this.#addProblem = addressRefusal(error, phrase("The domain could not be added. Try again."));
			return false;
		} finally {
			this.#addBusy = false;
			this.#paint(true);
		}
	}

	async #autoCloudflare(surface: SurfaceSummary): Promise<void> {
		const access = this.#host.cloudflare?.();
		if (!access || this.#addBusy || !this.#canManage()) return;
		if (!this.#cfConnected && !this.#agentConsent.checked) return;
		const token = this.#tokenInput.value.trim();
		this.#tokenInput.value = "";
		this.#agentConsent.checked = false;
		if (this.#cfConnected !== true) {
			if (!token) return;
			this.#addBusy = true;
			this.#addProblem = undefined;
			this.#paint(true);
			try {
				await access.connect(token, this.#host.signal);
				if (this.#surface?.id !== surface.id || this.#host.signal.aborted) return;
				this.#cfConnected = true;
			} catch {
				this.#addProblem = t(
					"Could not connect Cloudflare. Check Company connections and the token’s DNS edit permission.",
				);
				return;
			} finally {
				this.#addBusy = false;
				this.#paint(true);
			}
		}
		if (!(await this.#addDomain(surface, this.#proxied, "cfrun"))) return;
		const loaded = this.#loaded;
		const domain = this.#pendingDomain();
		if (!loaded || !domain) return;
		const records = siteDomainRecords(loaded.state, domain)
			.map(
				(record) =>
					`${record.type} ${record.host ? `${record.host}.` : ""}${registrableDomain(domain.hostname)} -> ${record.value}${record.type !== "TXT" && domain.proxied ? " (proxied)" : record.type !== "TXT" ? " (DNS only)" : ""}`,
			)
			.join("\n");
		const title = t("Cloudflare DNS for {domain}", { domain: domain.hostname });
		const session = await this.#host.store.startSession(
			surface.id,
			`Use the Cloudflare connector to add these DNS records for ${domain.hostname}, then confirm they exist. If a conflicting record exists, stop and ask before replacing it. Do not change any other records or any site files.\n${records}`,
			{ originKind: "member", originLabel: title, title },
		);
		if (this.#surface?.id !== surface.id || this.#add !== "cfrun" || this.#addHost !== domain.hostname) return;
		this.#cfSessionId = session?.id;
		if (!session) {
			this.#add = "dns";
			this.#addProblem =
				this.#host.store.state.error === claudeCannotStart()
					? claudeCannotStart()
					: t("The records could not be added on Cloudflare. Add them yourself instead.");
		}
		this.#paint(true);
	}

	async #checkNow(): Promise<void> {
		const target = this.#target;
		const domain = this.#pendingDomain();
		if (!target || !domain || this.#checking) return;
		this.#checking = true;
		this.#addProblem = undefined;
		this.#paint(true);
		try {
			await target.client.recheckDomain(domain.id, this.#host.signal);
		} catch (error) {
			if (target === this.#target)
				this.#addProblem = addressRefusal(error, phrase("The check did not run. Try again."));
		}
		this.#checking = false;
		if (target === this.#target) await this.#read();
	}

	#settleAddFlow(): void {
		if (this.#add !== "dns" && this.#add !== "cfrun") return;
		const domain = this.#pendingDomain();
		if (domain?.status === "tls_active") {
			this.#add = "idle";
			this.#addHost = "";
			this.#cfSessionId = undefined;
		}
	}
}
