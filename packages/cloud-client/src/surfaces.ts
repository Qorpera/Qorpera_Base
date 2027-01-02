import {
	type CompanyCodeRepositorySummary,
	type CrossSurfaceHandoffRequest,
	type GoesLive,
	OPEN_SURFACE_CHANGE_STATUSES,
	type OwnInstructions,
	type PointToChangeTarget,
	parseCompanyCodeRepositorySummary,
	parseGoesLive,
	parseOwnInstructions,
	parsePointToChangeTarget,
	parseStepSurfaceHistoryResult,
	parseSurfaceAppRuntimeConfig,
	parseSurfaceAutomationSummary,
	parseSurfaceCombineTracksResult,
	parseSurfaceMigrationChecklist,
	parseSurfacePreviewCompositionState,
	parseSurfaceReconciliation,
	parseSurfaceSession,
	parseSurfaceSessionArtifact,
	parseSurfaceSessionImages,
	parseSurfaceSummary,
	parseSurfaceUnseenNotes,
	parseSurfaceWorkspace,
	type StepSurfaceHistoryResult,
	type SurfaceAppRuntimeConfig,
	type SurfaceAppSecretScope,
	type SurfaceAppTargetEnv,
	type SurfaceArchetype,
	type SurfaceAutomationSummary,
	type SurfaceChangeUnit,
	type SurfaceCombineTracksResult,
	type SurfaceDiscardCategory,
	type SurfaceExternalHostProvider,
	type SurfaceHistoryDirection,
	type SurfaceHistoryState,
	type SurfaceImageRef,
	type SurfaceKind,
	type SurfaceMigrationChecklist,
	type SurfacePreviewCompositionState,
	type SurfacePublishTarget,
	type SurfaceReconciliation,
	type SurfaceSession,
	type SurfaceSessionArtifact,
	type SurfaceSessionExternalPr,
	type SurfaceSessionImages,
	type SurfaceSessionMessage,
	type SurfaceSteerMode,
	type SurfaceSummary,
	type SurfaceUnseenNote,
	type SurfaceWorkspace,
} from "@qorpera/contracts";
import type { SupabaseClient } from "@supabase/supabase-js";
import { withCloudDeadline } from "./cloud-request.ts";

const DEFAULT_SURFACE_RPC_TIMEOUT_MS = 30_000;

export interface CloudSurfacesClientOptions {
	readonly timeoutMs?: number;
}

export interface StartSurfaceSessionOptions {
	readonly title?: string;
	readonly target?: PointToChangeTarget;
	readonly explorationCount?: 2 | 3;
	readonly explorationTitle?: string;
	readonly variantLabels?: readonly string[];
	readonly originKind?: "member" | "cofounder" | "automation" | "point_to_change" | "cross_surface";
	readonly originLabel?: string;
	readonly clientInputId?: string;
	readonly images?: readonly SurfaceImageRef[];
	readonly previewBaseChangeIds?: readonly string[];
}

export interface CreateSurfaceRpcInput {
	readonly title: string;
	readonly slug?: string;
	readonly archetype: SurfaceArchetype;
	readonly kind?: SurfaceKind;
	readonly icon?: string;
	readonly accentHex?: string | null;
	readonly folderRoot?: string | null;
	readonly briefSummary?: string | null;
	readonly isGlobal?: boolean;
	readonly repositoryKey?: string | null;
	readonly repositorySubpath?: string | null;
	readonly defaultBranch?: string | null;
}

export interface BindSurfaceRepositoryInput {
	readonly repositoryKey: string;
	readonly repositorySubpath?: string | null;
	readonly defaultBranch?: string | null;
}

export interface SetSurfaceExternalHostInput {
	readonly externalHostUrl: string | null;
	readonly externalHostProvider: SurfaceExternalHostProvider | null;
	readonly publishTarget: SurfacePublishTarget;
}

export interface ConnectSurfaceWebsiteInput extends SetSurfaceExternalHostInput {
	readonly previous: SurfaceSummary;
	readonly source: {
		readonly repositoryKey: string;
		readonly repositorySubpath: string | null;
		readonly githubRepository: string;
		readonly defaultBranch: string;
	} | null;
}

export interface SetSurfaceAppRuntimeConfigInput {
	readonly runtimeEnvConfig: Readonly<Record<string, string>>;
	readonly linkedDatabaseName: string | null;
}

export interface GrantSurfaceAppSecretInput {
	readonly secretId: string;
	readonly siteId: string;
	readonly scope: SurfaceAppSecretScope;
	readonly targetEnv: SurfaceAppTargetEnv;
}

export interface CreateSurfaceAutomationInput {
	readonly title: string;
	readonly prompt: string;
	readonly scheduleSummary?: string;
	readonly targetSurfaceSlug?: string | null;
}

export interface UpdateSurfaceAutomationInput {
	readonly title?: string;
	readonly prompt?: string;
	readonly scheduleSummary?: string;
	readonly targetSurfaceSlug?: string | null;
}

export interface SetSurfacePreviewSelectionInput {
	readonly toggledChangeIds: readonly string[];
	readonly explorationSessionId?: string | null;
	readonly compareSessionIds?: readonly string[];
	readonly activeRoute?: string;
}

export interface ApplySurfaceMigrationInput {
	readonly activateSurfaceSlugs: readonly string[];
	readonly agentDecisions: readonly {
		readonly agentId: string;
		readonly action: "fold_to_automation" | "fold_to_surface_brief" | "archive_readonly" | "keep";
		readonly targetSurfaceSlug?: string | null;
	}[];
	readonly archiveBoardNames: readonly string[];
}

export class CloudSurfacesError extends Error {
	readonly code: string | null;
	constructor(message: string, code: string | null = null) {
		super(message);
		this.name = "CloudSurfacesError";
		this.code = code;
	}
}

// WHY: Lets packages/web degrade gracefully to synthesized local surfaces when talking to an unmigrated database.
export function isMissingSurfaceRpcError(error: unknown): boolean {
	if (error instanceof CloudSurfacesError) return error.code === "PGRST202" || error.code === "42883";
	if (error && typeof error === "object" && "code" in error) {
		const code = (error as { code?: unknown }).code;
		return code === "PGRST202" || code === "42883";
	}
	return false;
}

export function isSurfacesDisabledError(error: unknown): boolean {
	if (error instanceof CloudSurfacesError) return error.code === "0A000";
	if (error && typeof error === "object" && "code" in error) {
		return (error as { code?: unknown }).code === "0A000";
	}
	return false;
}

export interface SurfacePreviewPassGrant {
	readonly previewId: string;
	readonly doorActionUrl: string;
	readonly memberPass: string;
}

export const SURFACE_CLAUDE_STATES = ["ok", "used_up", "sign_in", "slots", "ended", "off"] as const;

export const CLAUDE_HOLD_REASONS = ["cap", "credit", "own_limit", "anthropic_cap", "busy"] as const;
export type ClaudeHoldReason = (typeof CLAUDE_HOLD_REASONS)[number] | "other";

export interface ClaudeKeyPayer {
	readonly kind?: "api_key";
	readonly keyHint?: string;
	readonly holdReason?: ClaudeHoldReason;
}

export function claudeHoldReason(value: unknown): ClaudeHoldReason | undefined {
	if (typeof value !== "string") return undefined;
	return CLAUDE_HOLD_REASONS.find((reason) => reason === value) ?? "other";
}

export function claudeKeyPayer(value: unknown): ClaudeKeyPayer {
	const raw = (value ?? {}) as Record<string, unknown>;
	if (raw.kind !== "api_key") return {};
	const holdReason = claudeHoldReason(raw.holdReason);
	return {
		kind: "api_key",
		...(typeof raw.keyHint === "string" && raw.keyHint && raw.keyHint.length <= 32 ? { keyHint: raw.keyHint } : {}),
		...(holdReason ? { holdReason } : {}),
	};
}

export interface SurfaceClaude extends ClaudeKeyPayer {
	readonly own: boolean;
	readonly state: (typeof SURFACE_CLAUDE_STATES)[number];
	readonly resetsAt: string | null;
	readonly ownerName: string | null;
	readonly chosen?: AutomationChosen | null;
}

export interface AutomationChosen {
	readonly model: string;
	readonly effort: string | null;
}

function chosenOf(value: unknown): Pick<SurfaceClaude, "chosen"> {
	if (value === null) return { chosen: null };
	const { model, effort } = (value ?? {}) as Record<string, unknown>;
	if (typeof model !== "string" || !model || model.length > 80) return {};
	return { chosen: { model, effort: typeof effort === "string" && effort.length <= 16 ? effort : null } };
}

function parseSurfaceClaude(value: unknown, label: string): SurfaceClaude | undefined {
	if (value === undefined || value === null) return undefined;
	const raw = value as Record<string, unknown>;
	const state = SURFACE_CLAUDE_STATES.find((item) => item === raw.state);
	const { own } = raw;
	const resetsAt = raw.resetsAt ?? null;
	const ownerName = raw.ownerName ?? null;
	if (
		typeof value !== "object" ||
		typeof own !== "boolean" ||
		!state ||
		(resetsAt !== null && (typeof resetsAt !== "string" || !Number.isFinite(Date.parse(resetsAt)))) ||
		(ownerName !== null && (typeof ownerName !== "string" || ownerName.length > 256))
	)
		throw new CloudSurfacesError(`Invalid ${label}.claude`);
	return {
		own,
		state,
		resetsAt,
		ownerName: ownerName?.trim() || null,
		...(own ? { ...claudeKeyPayer(raw), ...chosenOf(raw.chosen) } : {}),
	};
}

const claudePayers = (item: object): { claude?: unknown } => item as { claude?: unknown };

export function surfaceClaude(item: SurfaceSession | SurfaceAutomationSummary): SurfaceClaude | undefined {
	return claudePayers(item).claude as SurfaceClaude | undefined;
}

export type AutomationOff =
	| { readonly by: "you" }
	| { readonly by: "refusal"; readonly refusal: string; readonly times: number };

function parseAutomationOff(value: unknown): AutomationOff | undefined {
	const raw = (value ?? {}) as Record<string, unknown>;
	if (raw.by === "you") return { by: "you" };
	if (raw.by !== "refusal" || typeof raw.refusal !== "string" || !Number.isSafeInteger(raw.times)) return undefined;
	return { by: "refusal", refusal: raw.refusal, times: raw.times as number };
}

export function automationOff(item: SurfaceAutomationSummary): AutomationOff | undefined {
	return (item as { off?: AutomationOff }).off;
}

function withClaude<T extends object>(parsed: T, raw: unknown, label: string): T {
	const claude = parseSurfaceClaude(claudePayers(raw as object).claude, label);
	return claude ? { ...parsed, claude } : parsed;
}

function sessionOf(data: unknown): SurfaceSession {
	return withClaude(parseSurfaceSession(data, "session"), data, "session");
}

function summaryOf(data: unknown, label = "automation"): SurfaceAutomationSummary {
	const parsed = withClaude(parseSurfaceAutomationSummary(data, label), data, label);
	const off = parseAutomationOff((data as { off?: unknown }).off);
	return off ? Object.assign({ off }, parsed) : parsed;
}

function workspaceOf(data: unknown): SurfaceWorkspace {
	const workspace = parseSurfaceWorkspace(data, "workspace");
	const raw = data as { activeSessions: unknown[]; recentHistory: unknown[] };
	const paid = (sessions: readonly SurfaceSession[], rows: readonly unknown[], label: string) =>
		sessions.map((session, index) => withClaude(session, rows[index], `workspace.${label}[${index}]`));
	return {
		...workspace,
		activeSessions: paid(workspace.activeSessions, raw.activeSessions, "activeSessions"),
		recentHistory: paid(workspace.recentHistory, raw.recentHistory, "recentHistory"),
	};
}

function surfaceImageRows(
	images: readonly SurfaceImageRef[],
): { objectSha256: string; bytes: number; mediaType: string }[] {
	return images.map((image) => ({ objectSha256: image.sha256, bytes: image.bytes, mediaType: image.mediaType }));
}

function automationOf(data: unknown, name: string): SurfaceAutomationSummary {
	if (!data || typeof data !== "object" || Array.isArray(data))
		throw new CloudSurfacesError(`Invalid ${name} payload`);
	return summaryOf((data as Record<string, unknown>).automation);
}

function publishingSnapshot(review: SurfaceSummary) {
	return {
		liveHeadSha: review.liveHeadSha ?? null,
		repositoryKey: review.repositoryKey,
		repositorySubpath: review.repositorySubpath ?? null,
		defaultBranch: review.defaultBranch ?? null,
		publishTarget: review.publishTarget ?? "qorpera_edge",
		externalHostUrl: review.externalHostUrl ?? null,
	};
}

interface SessionApproval extends SurfaceSession {
	readonly websiteBaseSha?: string;
	readonly websiteFollowing?: readonly string[];
}

export class CloudSurfacesClient {
	readonly #supabase: SupabaseClient;
	readonly #timeoutMs: number;

	constructor(supabase: SupabaseClient, options: CloudSurfacesClientOptions = {}) {
		const timeoutMs = options.timeoutMs ?? DEFAULT_SURFACE_RPC_TIMEOUT_MS;
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
			throw new CloudSurfacesError("Surface RPC timeout is invalid");
		}
		this.#supabase = supabase;
		this.#timeoutMs = timeoutMs;
	}

	async #rpc(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
		return withCloudDeadline(
			async (deadline) => {
				const call = this.#supabase.rpc(name, args);
				const target =
					call && typeof (call as { abortSignal?: unknown }).abortSignal === "function"
						? call.abortSignal(deadline)
						: call;
				const { data, error } = await Promise.resolve(target);
				if (error) {
					throw new CloudSurfacesError(error.message || `${name} failed`, error.code ?? null);
				}
				return data;
			},
			this.#timeoutMs,
			signal,
		);
	}

	async isSurfacesEnabled(signal?: AbortSignal): Promise<boolean> {
		const data = await this.#rpc("qorpera_surfaces_enabled", {}, signal);
		return data === true;
	}

	async mintPreviewPass(previewId: string, signal?: AbortSignal): Promise<SurfacePreviewPassGrant> {
		const data = await this.#rpc("qorpera_mint_surface_preview_pass", { p_preview_id: previewId }, signal);
		if (!data || typeof data !== "object" || Array.isArray(data)) {
			throw new CloudSurfacesError("Invalid qorpera_mint_surface_preview_pass payload");
		}
		const record = data as Record<string, unknown>;
		if (
			typeof record.previewId !== "string" ||
			typeof record.doorActionUrl !== "string" ||
			typeof record.memberPass !== "string" ||
			!record.previewId ||
			!record.doorActionUrl ||
			!record.memberPass
		) {
			throw new CloudSurfacesError("Invalid qorpera_mint_surface_preview_pass fields");
		}
		return {
			previewId: record.previewId,
			doorActionUrl: record.doorActionUrl,
			memberPass: record.memberPass,
		};
	}

	async listSurfaces(companyId: string, signal?: AbortSignal): Promise<SurfaceSummary[]> {
		const data = await this.#rpc("qorpera_list_surfaces", { p_company_id: companyId }, signal);
		if (!Array.isArray(data)) throw new CloudSurfacesError("Invalid qorpera_list_surfaces payload");
		return data.map((item, index) => parseSurfaceSummary(item, `surfaces[${index}]`));
	}

	async createSurface(companyId: string, input: CreateSurfaceRpcInput, signal?: AbortSignal): Promise<SurfaceSummary> {
		const data = await this.#rpc(
			"qorpera_create_surface",
			{
				p_company_id: companyId,
				p_title: input.title,
				p_slug: input.slug ?? null,
				p_archetype: input.archetype,
				p_kind: input.kind ?? "custom",
				p_icon: input.icon ?? "globe",
				p_accent_hex: input.accentHex ?? null,
				p_folder_root: input.folderRoot ?? null,
				p_brief_summary: input.briefSummary ?? null,
				p_is_global: input.isGlobal ?? input.kind === "identity",
				...(input.repositoryKey !== undefined ? { p_repository_key: input.repositoryKey } : {}),
				...(input.repositorySubpath !== undefined ? { p_repository_subpath: input.repositorySubpath } : {}),
				...(input.defaultBranch !== undefined ? { p_default_branch: input.defaultBranch } : {}),
			},
			signal,
		);
		return parseSurfaceSummary(data, "surface");
	}

	async listCompanyCodeRepositories(companyId: string, signal?: AbortSignal): Promise<CompanyCodeRepositorySummary[]> {
		const data = await this.#rpc("qorpera_list_company_code_repositories", { p_company_id: companyId }, signal);
		if (!Array.isArray(data)) throw new CloudSurfacesError("Invalid qorpera_list_company_code_repositories payload");
		return data.map((item, index) => parseCompanyCodeRepositorySummary(item, `codeRepositories[${index}]`));
	}

	async bindSurfaceRepository(
		surfaceId: string,
		input: BindSurfaceRepositoryInput,
		signal?: AbortSignal,
	): Promise<SurfaceSummary> {
		const data = await this.#rpc(
			"qorpera_bind_surface_repository",
			{
				p_surface_id: surfaceId,
				p_repository_key: input.repositoryKey,
				p_repository_subpath: input.repositorySubpath ?? null,
				p_default_branch: input.defaultBranch ?? "main",
			},
			signal,
		);
		return parseSurfaceSummary(data, "surface");
	}

	async bootstrapCompanySurfaces(companyId: string, signal?: AbortSignal): Promise<SurfaceSummary[]> {
		const data = await this.#rpc("qorpera_bootstrap_company_surfaces", { p_company_id: companyId }, signal);
		if (!Array.isArray(data)) throw new CloudSurfacesError("Invalid qorpera_bootstrap_company_surfaces payload");
		return data.map((item, index) => parseSurfaceSummary(item, `surfaces[${index}]`));
	}

	async getSurfaceWorkspace(surfaceId: string, signal?: AbortSignal): Promise<SurfaceWorkspace> {
		const data = await this.#rpc("qorpera_get_surface_workspace", { p_surface_id: surfaceId }, signal);
		return workspaceOf(data);
	}

	async archiveSurface(surfaceId: string, signal?: AbortSignal): Promise<SurfaceSummary> {
		const data = await this.#rpc("qorpera_archive_surface", { p_surface_id: surfaceId }, signal);
		return parseSurfaceSummary(data, "surface");
	}

	async readOwnInstructions(surfaceId: string, signal?: AbortSignal): Promise<OwnInstructions> {
		return parseOwnInstructions(
			await this.#rpc("qorpera_read_own_instructions", { p_surface_id: surfaceId }, signal),
		);
	}

	async followOwnInstructions(surfaceId: string, follows: boolean, signal?: AbortSignal): Promise<OwnInstructions> {
		return parseOwnInstructions(
			await this.#rpc("qorpera_follow_own_instructions", { p_surface_id: surfaceId, p_follows: follows }, signal),
		);
	}

	async setSurfaceAutoPublish(surfaceId: string, enabled: boolean, signal?: AbortSignal): Promise<SurfaceSummary> {
		const data = await this.#rpc(
			"qorpera_set_surface_auto_publish",
			{
				p_surface_id: surfaceId,
				p_auto_publish: enabled,
			},
			signal,
		);
		return parseSurfaceSummary(data, "surface");
	}

	async setSurfaceFigure(surfaceId: string, figure: string, signal?: AbortSignal): Promise<SurfaceSummary> {
		const data = await this.#rpc("qorpera_set_surface_figure", { p_surface_id: surfaceId, p_figure: figure }, signal);
		return parseSurfaceSummary(data, "surface");
	}

	async startSurfaceSession(
		surfaceId: string,
		prompt: string,
		options: StartSurfaceSessionOptions = {},
		signal?: AbortSignal,
	): Promise<SurfaceSession> {
		const target = options.target ? parsePointToChangeTarget(options.target) : null;
		const images = options.images ?? [];
		if (images.length > 0 && !options.clientInputId)
			throw new CloudSurfacesError("Surface session images need a client input id");
		const previewBaseChangeIds = [
			...new Set((options.previewBaseChangeIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0)),
		].slice(0, 64);
		const originRef =
			previewBaseChangeIds.length > 0
				? target
					? { ...target, previewBaseChangeIds }
					: { previewBaseChangeIds }
				: target;
		const args = {
			p_surface_id: surfaceId,
			p_prompt: prompt,
			p_title: options.title ?? null,
			p_origin_kind: options.originKind ?? (target ? "point_to_change" : "member"),
			p_origin_label: options.originLabel ?? null,
			p_origin_ref: originRef,
			p_exploration_count: options.explorationCount ?? null,
			p_exploration_title: options.explorationTitle ?? null,
			...(options.variantLabels ? { p_variant_labels: [...options.variantLabels] } : {}),
		};
		const data =
			images.length > 0
				? await this.#rpc(
						"qorpera_start_surface_session_with_images",
						{
							...args,
							p_client_input_id: options.clientInputId,
							p_images: surfaceImageRows(images),
						},
						signal,
					)
				: await this.#rpc("qorpera_start_surface_session", args, signal);
		return sessionOf(data);
	}

	async replySurfaceSession(
		sessionId: string,
		message: string,
		keepOpen = true,
		attach?: { clientInputId: string; images: readonly SurfaceImageRef[] },
		changeId?: string | null,
		signal?: AbortSignal,
		mode?: SurfaceSteerMode,
	): Promise<SurfaceSession> {
		const normalizedChangeId = changeId?.trim() || null;
		const baseArgs = {
			p_session_id: sessionId,
			p_message: message,
			p_keep_open: keepOpen,
			...(normalizedChangeId ? { p_change_id: normalizedChangeId } : {}),
			...(mode ? { p_mode: mode } : {}),
		};
		const rpcName = attach?.images.length
			? "qorpera_reply_surface_session_with_images"
			: "qorpera_reply_surface_session";
		const args = attach?.images.length
			? { ...baseArgs, p_client_input_id: attach.clientInputId, p_images: surfaceImageRows(attach.images) }
			: baseArgs;
		const data = await this.#rpc(rpcName, args, signal);
		return sessionOf(data);
	}

	async continueSurfaceSession(sessionId: string): Promise<SurfaceSession> {
		return sessionOf(await this.#rpc("qorpera_surface_session_continue", { p_session_id: sessionId }));
	}

	async noteSurfaceSession(
		sessionId: string,
		message: string,
		to: readonly string[],
		signal?: AbortSignal,
	): Promise<SurfaceSession> {
		const data = await this.#rpc(
			"qorpera_surface_session_note",
			{
				p_session_id: sessionId,
				p_message: message,
				p_to: [...to],
			},
			signal,
		);
		return sessionOf(data);
	}

	async unseenSurfaceNotes(companyId: string, signal?: AbortSignal): Promise<SurfaceUnseenNote[]> {
		const data = await this.#rpc("qorpera_surface_unseen_notes", { p_profile_id: companyId }, signal);
		return parseSurfaceUnseenNotes(data);
	}

	async markSurfaceNotesSeen(sessionId: string, signal?: AbortSignal): Promise<void> {
		await this.#rpc("qorpera_surface_notes_seen", { p_session_id: sessionId }, signal);
	}

	async surfaceSessionImages(sessionId: string, signal?: AbortSignal): Promise<SurfaceSessionImages> {
		const data = await this.#rpc("qorpera_surface_session_images", { p_session_id: sessionId }, signal);
		return parseSurfaceSessionImages(data);
	}

	async setSessionChatOpen(sessionId: string, open: boolean, signal?: AbortSignal): Promise<SurfaceSession> {
		const data = await this.#rpc(
			"qorpera_set_session_chat_open",
			{
				p_session_id: sessionId,
				p_open: open,
			},
			signal,
		);
		return sessionOf(data);
	}

	async approveSurfaceChange(
		changeId: string,
		includeDependencies = true,
		signal?: AbortSignal,
	): Promise<SurfaceSession> {
		const data = await this.#rpc(
			"qorpera_approve_surface_change",
			{
				p_change_id: changeId,
				p_include_dependencies: includeDependencies,
			},
			signal,
		);
		return sessionOf(data);
	}

	async #applyReview(
		session: SessionApproval,
		action: "approve_all" | "choose_option" | "choose_exploration",
		choiceId: string | null,
		signal?: AbortSignal,
	): Promise<SurfaceSession> {
		const changes = Object.fromEntries(
			session.changes
				.filter((change) => OPEN_SURFACE_CHANGE_STATUSES.has(change.status))
				.map(({ id, parentSha, headSha, status, optionGroupKey }) => [
					id,
					[parentSha, headSha, status, optionGroupKey ?? null],
				]),
		);
		const data = await this.#rpc(
			"qorpera_review_surface_session",
			{
				p_session_id: session.id,
				p_action: action,
				p_choice_id: choiceId,
				p_review: {
					branchHeadSha: session.branchHeadSha ?? null,
					changes,
					...(action === "approve_all" &&
						session.websiteBaseSha && {
							websiteBaseSha: session.websiteBaseSha,
							...(session.websiteFollowing?.length && { websiteFollowing: session.websiteFollowing }),
						}),
				},
			},
			signal,
		);
		return sessionOf(data);
	}

	async approveSessionAll(sessionId: string, signal?: AbortSignal, review?: SessionApproval): Promise<SurfaceSession> {
		if (review) {
			if (review.id !== sessionId) throw new Error("Review does not match the session");
			return this.#applyReview(review, "approve_all", null, signal);
		}
		const data = await this.#rpc("qorpera_approve_session_all", { p_session_id: sessionId }, signal);
		return sessionOf(data);
	}

	async takeBackChange(changeId: string, signal?: AbortSignal): Promise<void> {
		await this.#rpc("qorpera_take_back_change", { p_change_id: changeId }, signal);
	}

	async yesPutsItLive(
		sessionId: string,
		shown: Readonly<Record<string, string | null>>,
		along: Readonly<Record<string, string | null>>,
		signal?: AbortSignal,
	): Promise<SurfaceSession> {
		return sessionOf(
			await this.#rpc(
				"qorpera_yes_puts_it_live",
				{ p_session_id: sessionId, p_shown: shown, p_along: along },
				signal,
			),
		);
	}

	async readGoesLive(surfaceId: string, signal?: AbortSignal): Promise<GoesLive> {
		return parseGoesLive(await this.#rpc("qorpera_read_goes_live", { p_surface_id: surfaceId }, signal));
	}

	async putLiveWhatWasShown(
		surfaceId: string,
		shown: Readonly<Record<string, string | null>>,
		signal?: AbortSignal,
	): Promise<void> {
		await this.#rpc("qorpera_put_live_what_was_shown", { p_surface_id: surfaceId, p_shown: shown }, signal);
	}

	async answerShownWork(
		sessionId: string,
		shown: Readonly<Record<string, string | null>>,
		yes: boolean,
		why?: string,
		signal?: AbortSignal,
	): Promise<SurfaceSession> {
		const data = await this.#rpc(
			"qorpera_answer_shown_work",
			{ p_session_id: sessionId, p_shown: shown, p_yes: yes, ...(why ? { p_why: why } : {}) },
			signal,
		);
		return sessionOf(data);
	}

	async discardSurfaceChange(
		changeId: string,
		signal?: AbortSignal,
		options?: { readonly reason?: string | null; readonly category?: SurfaceDiscardCategory | null },
	): Promise<SurfaceSession> {
		const data = await this.#rpc(
			"qorpera_discard_surface_change",
			{
				p_change_id: changeId,
				...(options?.reason ? { p_reason: options.reason } : {}),
				...(options?.category ? { p_category: options.category } : {}),
			},
			signal,
		);
		return sessionOf(data);
	}

	async chooseSurfaceChangeOption(
		changeId: string,
		signal?: AbortSignal,
		review?: SurfaceSession,
	): Promise<SurfaceSession> {
		if (review) return this.#applyReview(review, "choose_option", changeId, signal);
		const data = await this.#rpc("qorpera_choose_surface_change_option", { p_change_id: changeId }, signal);
		return sessionOf(data);
	}

	async discardSurfaceOptionGroup(
		sessionId: string,
		optionGroupKey: string,
		signal?: AbortSignal,
		options?: { readonly reason?: string | null; readonly category?: SurfaceDiscardCategory | null },
	): Promise<SurfaceSession> {
		const data = await this.#rpc(
			"qorpera_discard_surface_option_group",
			{
				p_session_id: sessionId,
				p_option_group_key: optionGroupKey,
				...(options?.reason ? { p_reason: options.reason } : {}),
				...(options?.category ? { p_category: options.category } : {}),
			},
			signal,
		);
		return sessionOf(data);
	}

	async discardSurfaceSession(
		sessionId: string,
		signal?: AbortSignal,
		options?: { readonly reason?: string | null; readonly category?: SurfaceDiscardCategory | null },
	): Promise<SurfaceSession> {
		const data = await this.#rpc(
			"qorpera_discard_surface_session",
			{
				p_session_id: sessionId,
				...(options?.reason ? { p_reason: options.reason } : {}),
				...(options?.category ? { p_category: options.category } : {}),
			},
			signal,
		);
		return sessionOf(data);
	}

	async undoSurfaceChange(changeId: string, signal?: AbortSignal): Promise<SurfaceSession> {
		const data = await this.#rpc("qorpera_undo_surface_change", { p_change_id: changeId }, signal);
		return sessionOf(data);
	}

	async chooseExploration(
		explorationId: string,
		sessionId: string,
		signal?: AbortSignal,
		review?: SurfaceSession,
	): Promise<SurfaceSession> {
		if (review) {
			if (review.id !== sessionId) throw new Error("Review does not match the session");
			return this.#applyReview(review, "choose_exploration", explorationId, signal);
		}
		const data = await this.#rpc(
			"qorpera_choose_exploration",
			{
				p_exploration_id: explorationId,
				p_session_id: sessionId,
			},
			signal,
		);
		return sessionOf(data);
	}

	async discardExploration(
		explorationId: string,
		signal?: AbortSignal,
		options?: { readonly reason?: string | null; readonly category?: SurfaceDiscardCategory | null },
	): Promise<void> {
		await this.#rpc(
			"qorpera_discard_exploration",
			{
				p_exploration_id: explorationId,
				...(options?.reason ? { p_reason: options.reason } : {}),
				...(options?.category ? { p_category: options.category } : {}),
			},
			signal,
		);
	}

	async reconcileChanges(
		surfaceId: string,
		changeIds: readonly string[],
		signal?: AbortSignal,
	): Promise<SurfaceSession> {
		const data = await this.#rpc(
			"qorpera_reconcile_surface_changes",
			{
				p_surface_id: surfaceId,
				p_change_ids: [...changeIds],
			},
			signal,
		);
		return sessionOf(data);
	}

	async ensureSurfaceReconciliation(
		surfaceId: string,
		changeIds: readonly string[],
		conflictPaths: readonly string[] = [],
		retry = false,
		signal?: AbortSignal,
	): Promise<SurfaceReconciliation> {
		const data = await this.#rpc(
			"qorpera_ensure_surface_reconciliation",
			{
				p_surface_id: surfaceId,
				p_change_ids: [...changeIds],
				p_conflict_paths: [...conflictPaths],
				p_retry: retry,
			},
			signal,
		);
		return parseSurfaceReconciliation(data, "reconciliation");
	}

	async spawnCrossSurfaceSession(request: CrossSurfaceHandoffRequest, signal?: AbortSignal): Promise<SurfaceSession> {
		const data = await this.#rpc(
			"qorpera_spawn_cross_surface_session",
			{
				p_source_surface_id: request.sourceSurfaceId,
				p_target_surface_slug: request.targetSurfaceSlug,
				p_prompt: request.prompt,
				p_title: request.title ?? null,
				p_source_ref: request.sourceRef ?? null,
			},
			signal,
		);
		return sessionOf(data);
	}

	async setPreviewSelection(
		surfaceId: string,
		selection: SetSurfacePreviewSelectionInput,
		signal?: AbortSignal,
	): Promise<SurfacePreviewCompositionState> {
		const data = await this.#rpc(
			"qorpera_set_preview_selection",
			{
				p_surface_id: surfaceId,
				p_toggled_change_ids: [...selection.toggledChangeIds],
				p_exploration_session_id: selection.explorationSessionId ?? null,
				p_compare_session_ids: selection.compareSessionIds ? [...selection.compareSessionIds] : [],
				p_active_route: selection.activeRoute ?? "/",
			},
			signal,
		);
		return parseSurfacePreviewCompositionState(data, "previewState");
	}

	async selectSurfaceTrackPreview(
		surfaceId: string,
		options: {
			readonly sessionId?: string | null;
			readonly combineSessionIds?: readonly string[] | null;
			readonly activeRoute?: string;
		} = {},
		signal?: AbortSignal,
	): Promise<SurfacePreviewCompositionState> {
		const data = await this.#rpc(
			"qorpera_select_surface_track_preview",
			{
				p_surface_id: surfaceId,
				p_session_id: options.sessionId ?? null,
				p_combine_session_ids: options.combineSessionIds ? [...options.combineSessionIds] : null,
				p_active_route: options.activeRoute ?? "/",
			},
			signal,
		);
		return parseSurfacePreviewCompositionState(data, "previewState");
	}

	async shipSurfaceTrack(sessionId: string, publish = false, signal?: AbortSignal): Promise<SurfaceSession> {
		const data = await this.#rpc(
			"qorpera_ship_surface_track",
			{
				p_session_id: sessionId,
				p_publish: publish,
			},
			signal,
		);
		return sessionOf(data);
	}

	async combineSurfaceTracks(
		surfaceId: string,
		sessionIds: readonly string[],
		land = false,
		signal?: AbortSignal,
	): Promise<SurfaceCombineTracksResult> {
		const data = await this.#rpc(
			"qorpera_combine_surface_tracks",
			{
				p_surface_id: surfaceId,
				p_session_ids: [...sessionIds],
				p_land: land,
			},
			signal,
		);
		return parseSurfaceCombineTracksResult(data, "combineTracks");
	}

	async cancelSurfaceSessionTurn(sessionId: string, signal?: AbortSignal): Promise<SurfaceSession> {
		const data = await this.#rpc(
			"qorpera_cancel_surface_session_turn",
			{
				p_session_id: sessionId,
			},
			signal,
		);
		return sessionOf(data);
	}

	async getSurfaceSessionArtifact(artifactId: string, signal?: AbortSignal): Promise<SurfaceSessionArtifact> {
		const data = await this.#rpc("qorpera_get_surface_session_artifact", { p_artifact_id: artifactId }, signal);
		return parseSurfaceSessionArtifact(data, "artifact");
	}

	async linkSurfaceTrackPr(
		sessionId: string,
		externalPr: SurfaceSessionExternalPr | null,
		trackBranch?: string | null,
		signal?: AbortSignal,
	): Promise<SurfaceSession> {
		const data = await this.#rpc(
			"qorpera_link_surface_track_pr",
			{
				p_session_id: sessionId,
				p_external_pr: externalPr,
				...(trackBranch !== undefined ? { p_track_branch: trackBranch } : {}),
			},
			signal,
		);
		return sessionOf(data);
	}

	async publishSurface(surfaceId: string, signal?: AbortSignal, review?: SurfaceSummary): Promise<SurfaceSummary> {
		if (review) {
			if (review.id !== surfaceId) throw new Error("Review does not match the surface");
			const data = await this.#rpc(
				"qorpera_publish_reviewed_surface",
				{
					p_surface_id: surfaceId,
					p_review: publishingSnapshot(review),
				},
				signal,
			);
			return parseSurfaceSummary(data, "surface");
		}
		const data = await this.#rpc("qorpera_publish_surface", { p_surface_id: surfaceId }, signal);
		return parseSurfaceSummary(data, "surface");
	}

	async stepSurfaceHistory(
		surfaceId: string,
		direction: SurfaceHistoryDirection,
		signal?: AbortSignal,
	): Promise<StepSurfaceHistoryResult> {
		const data = await this.#rpc(
			"qorpera_step_surface_history",
			{ p_surface_id: surfaceId, p_direction: direction },
			signal,
		);
		return parseStepSurfaceHistoryResult(data, "stepHistory");
	}

	async askSurfacePublish(surfaceId: string, userId: string, signal?: AbortSignal): Promise<SurfaceSummary> {
		const data = await this.#rpc(
			"qorpera_ask_surface_publish",
			{ p_surface_id: surfaceId, p_user_id: userId },
			signal,
		);
		return parseSurfaceSummary(data, "surface");
	}

	async declineSurfacePublishAsk(surfaceId: string, signal?: AbortSignal): Promise<SurfaceSummary> {
		const data = await this.#rpc("qorpera_decline_surface_publish_ask", { p_surface_id: surfaceId }, signal);
		return parseSurfaceSummary(data, "surface");
	}

	async withdrawSurfacePublishAsk(surfaceId: string, signal?: AbortSignal): Promise<SurfaceSummary> {
		const data = await this.#rpc("qorpera_withdraw_surface_publish_ask", { p_surface_id: surfaceId }, signal);
		return parseSurfaceSummary(data, "surface");
	}

	async getSurfaceAppRuntimeConfig(surfaceId: string, signal?: AbortSignal): Promise<SurfaceAppRuntimeConfig> {
		const data = await this.#rpc("qorpera_get_surface_app_runtime_config", { p_surface_id: surfaceId }, signal);
		return parseSurfaceAppRuntimeConfig(data, "runtimeConfig");
	}

	async connectSurfaceWebsite(input: ConnectSurfaceWebsiteInput, signal?: AbortSignal): Promise<SurfaceSummary> {
		const { previous, source } = input;
		const data = await this.#rpc(
			"qorpera_connect_surface_website",
			{
				p_surface_id: previous.id,
				p_previous: {
					...publishingSnapshot(previous),
					externalHostProvider: previous.externalHostProvider ?? null,
					autoPublish: previous.autoPublish,
				},
				p_repository_key: source?.repositoryKey ?? null,
				p_repository_subpath: source?.repositorySubpath ?? null,
				p_github_repository: source?.githubRepository ?? null,
				p_default_branch: source?.defaultBranch ?? null,
				p_external_host_url: input.externalHostUrl,
				p_external_host_provider: input.externalHostProvider,
				p_publish_target: input.publishTarget,
			},
			signal,
		);
		return parseSurfaceSummary(data, "surface");
	}

	async setSurfaceExternalHost(
		surfaceId: string,
		input: SetSurfaceExternalHostInput,
		signal?: AbortSignal,
	): Promise<SurfaceSummary> {
		const data = await this.#rpc(
			"qorpera_set_surface_external_host",
			{
				p_surface_id: surfaceId,
				p_external_host_url: input.externalHostUrl,
				p_external_host_provider: input.externalHostProvider,
				p_publish_target: input.publishTarget,
			},
			signal,
		);
		return parseSurfaceSummary(data, "surface");
	}

	async setSurfaceAppRuntimeConfig(
		surfaceId: string,
		input: SetSurfaceAppRuntimeConfigInput,
		signal?: AbortSignal,
	): Promise<SurfaceAppRuntimeConfig> {
		const data = await this.#rpc(
			"qorpera_set_surface_app_runtime_config",
			{
				p_surface_id: surfaceId,
				p_runtime_env_config: input.runtimeEnvConfig,
				p_linked_database_name: input.linkedDatabaseName,
			},
			signal,
		);
		return parseSurfaceAppRuntimeConfig(data, "runtimeConfig");
	}

	async grantAppSecret(companyId: string, input: GrantSurfaceAppSecretInput, signal?: AbortSignal): Promise<void> {
		await this.#rpc(
			"qorpera_grant_app_secret",
			{
				p_profile_id: companyId,
				p_secret_id: input.secretId,
				p_site_id: input.siteId,
				p_scope: input.scope,
				p_target_env: input.targetEnv,
			},
			signal,
		);
	}

	async revokeAppSecretGrant(companyId: string, grantId: string, signal?: AbortSignal): Promise<void> {
		await this.#rpc(
			"qorpera_revoke_app_secret_grant",
			{
				p_profile_id: companyId,
				p_grant_id: grantId,
			},
			signal,
		);
	}

	async listAutomations(companyId: string, signal?: AbortSignal): Promise<SurfaceAutomationSummary[]> {
		const data = await this.#rpc("qorpera_list_automations", { p_company_id: companyId }, signal);
		if (!Array.isArray(data)) throw new CloudSurfacesError("Invalid qorpera_list_automations payload");
		return data.map((item, index) => summaryOf(item, `automations[${index}]`));
	}

	async toggleAutomation(
		automationId: string,
		enabled: boolean,
		signal?: AbortSignal,
	): Promise<SurfaceAutomationSummary> {
		const data = await this.#rpc(
			"qorpera_toggle_automation",
			{
				p_automation_id: automationId,
				p_enabled: enabled,
			},
			signal,
		);
		return summaryOf(data);
	}

	async createAutomation(
		companyId: string,
		input: CreateSurfaceAutomationInput,
		signal?: AbortSignal,
	): Promise<SurfaceAutomationSummary> {
		const data = await this.#rpc(
			"qorpera_create_surface_automation",
			{
				p_company_id: companyId,
				p_title: input.title,
				p_prompt: input.prompt,
				p_schedule_summary: input.scheduleSummary ?? "Every day · 09:00",
				p_target_surface_slug: input.targetSurfaceSlug ?? null,
			},
			signal,
		);
		return summaryOf(data);
	}

	async updateAutomation(
		automationId: string,
		input: UpdateSurfaceAutomationInput,
		signal?: AbortSignal,
	): Promise<SurfaceAutomationSummary> {
		const data = await this.#rpc(
			"qorpera_update_surface_automation",
			{
				p_automation_id: automationId,
				p_title: input.title ?? null,
				p_prompt: input.prompt ?? null,
				p_schedule_summary: input.scheduleSummary ?? null,
				p_target_surface_slug: input.targetSurfaceSlug ?? null,
				p_clear_target: input.targetSurfaceSlug === null,
			},
			signal,
		);
		return summaryOf(data);
	}

	async offerAutomation(
		automationId: string,
		toUserId: string,
		signal?: AbortSignal,
	): Promise<SurfaceAutomationSummary> {
		const data = await this.#rpc(
			"qorpera_offer_surface_automation",
			{
				p_automation_id: automationId,
				p_to_user_id: toUserId,
			},
			signal,
		);
		return automationOf(data, "qorpera_offer_surface_automation");
	}

	async answerAutomationOffer(offerId: string, yes: boolean, signal?: AbortSignal): Promise<SurfaceAutomationSummary> {
		const data = await this.#rpc(
			"qorpera_answer_surface_automation_offer",
			{ p_offer_id: offerId, p_yes: yes },
			signal,
		);
		return automationOf(data, "qorpera_answer_surface_automation_offer");
	}

	async setAutomationLogin(
		automationId: string,
		claude: boolean,
		signal?: AbortSignal,
	): Promise<SurfaceAutomationSummary> {
		const data = await this.#rpc(
			"qorpera_set_automation_login",
			{ p_automation_id: automationId, p_claude: claude },
			signal,
		);
		return summaryOf(data);
	}

	async followAutomationDefaults(automationId: string, signal?: AbortSignal): Promise<SurfaceAutomationSummary> {
		return summaryOf(
			await this.#rpc("qorpera_follow_automation_defaults", { p_automation_id: automationId }, signal),
		);
	}

	async deleteAutomation(automationId: string, signal?: AbortSignal): Promise<boolean> {
		const data = await this.#rpc("qorpera_delete_surface_automation", { p_automation_id: automationId }, signal);
		return data === true;
	}

	async getMigrationChecklist(companyId: string, signal?: AbortSignal): Promise<SurfaceMigrationChecklist> {
		const data = await this.#rpc("qorpera_surface_migration_checklist", { p_company_id: companyId }, signal);
		return parseSurfaceMigrationChecklist(data, "migrationChecklist");
	}

	async applyMigrationChecklist(
		companyId: string,
		input: ApplySurfaceMigrationInput,
		signal?: AbortSignal,
	): Promise<SurfaceSummary[]> {
		const data = await this.#rpc(
			"qorpera_apply_surface_migration",
			{
				p_company_id: companyId,
				p_activate_surface_slugs: [...input.activateSurfaceSlugs],
				p_agent_decisions: input.agentDecisions,
				p_archive_board_names: [...input.archiveBoardNames],
			},
			signal,
		);
		if (!Array.isArray(data)) throw new CloudSurfacesError("Invalid qorpera_apply_surface_migration payload");
		return data.map((item, index) => parseSurfaceSummary(item, `surfaces[${index}]`));
	}
}

export type {
	CompanyCodeRepositorySummary,
	PointToChangeTarget,
	StepSurfaceHistoryResult,
	SurfaceAppRuntimeConfig,
	SurfaceAppSecretScope,
	SurfaceAppTargetEnv,
	SurfaceAutomationSummary,
	SurfaceChangeUnit,
	SurfaceCombineTracksResult,
	SurfaceHistoryDirection,
	SurfaceHistoryState,
	SurfaceMigrationChecklist,
	SurfacePreviewCompositionState,
	SurfaceReconciliation,
	SurfaceSession,
	SurfaceSessionArtifact,
	SurfaceSessionExternalPr,
	SurfaceSessionMessage,
	SurfaceSummary,
	SurfaceWorkspace,
};
