import { createHash, randomUUID } from "node:crypto";
import { cloudAgentFolder } from "@qorpera/cloud-client/cloud-agent-folder";
import type { JsonValue, StudioPatchOp, SurfaceSessionQuestion, SurfaceSourceKind } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import {
	CLOUD_ACTION_REVIEW_HOLD_MS,
	CloudActionReviewChannel,
	CloudActionReviewGate,
	cloudActionEffect,
	cloudActionReviewMandate,
	cloudActionReviewRequest,
	cloudConnectorEffects,
} from "./cloud-action-review.ts";
import {
	CLOUD_AGENT_VISION_PATH,
	cloudVisionAgreed,
	composeCloudAgentHead,
	readCloudAgentHeadReading,
	readCloudAgentHeadVision,
} from "./cloud-agent-head.ts";
import { CLOUD_AGENT_SEND_INSTRUCTIONS, CloudAgentMouth, parseCloudAgentSendInput } from "./cloud-agent-mouth.ts";
import { cloudNarrateAppTool } from "./cloud-app-narrate-tool.ts";
import { hasChatGptPlanDirectory, hasChatGptPlanToken } from "./cloud-chatgpt-plan-image.ts";
import {
	CLAUDE_ACTION_REVIEW_MODEL,
	CLAUDE_CODE_PIN,
	type ClaudeBoxConfiguration,
	type ClaudeCodeBoxOptions,
	launchClaudeCodeBox,
} from "./cloud-claude-box.ts";
import type { LaunchClaudeConversationBox } from "./cloud-claude-conversation-box.ts";
import type { CloudClaudeHomeChannel } from "./cloud-claude-home-shell.ts";
import { type ClaudeKeyReporter, claudeKeyWorkWaits } from "./cloud-claude-key-use.ts";
import type { ClaudeLoginUsage } from "./cloud-claude-login-usage.ts";
import type { CloudClaudePictures } from "./cloud-claude-picture-command.ts";
import {
	type CloudClaudePictureLane,
	claudeWorkerPictures,
	cloudClaudePictureLaneFor,
	cloudClaudePictureSessionStart,
} from "./cloud-claude-picture-lane.ts";
import { claudeRunToolsOnDemand } from "./cloud-claude-run-offer.ts";
import {
	CLAUDE_WORKER_CATALOG,
	CLAUDE_WORKER_SYSTEM_NOTE,
	type ClaudeWorkerClaudeSide,
	type ClaudeWorkerOutcome,
	type ClaudeWorkerTelemetry,
	claudeKeyPauses,
	claudeWorkerBlocked,
	claudeWorkerBrief,
	claudeWorkerLogins,
	claudeWorkerPrompt,
	claudeWorkerReportedOutputs,
	claudeWorkerSessionId,
	claudeWorkerSettledOutputs,
	runClaudeWorker,
} from "./cloud-claude-worker.ts";
import { cloudCodeTools } from "./cloud-code-tools.ts";
import {
	CLOUD_HOME_CLOSE_MS,
	CloudCodexHome,
	type CloudCodexHomeChannel,
	type CloudCodexHomeReview,
	CloudCodexHomeSteps,
	type CloudCompanyHome,
	cloudHomeActionReview,
	cloudHomeRefusalWords,
	parseCloudCompanyHome,
} from "./cloud-codex-home.ts";
import {
	type CloudChatGptPlanAuth,
	type CloudCodexContextComposer,
	type CloudCodexOpening,
	type CloudCodexSubagentChannel,
	disposeCloudCodexSpares,
	prefetchCloudCodexArtifact,
	prepareCloudCodexSpare,
} from "./cloud-codex-tool-session.ts";
import { type CloudCompanyAccountClient, cloudCompanyAccountTool } from "./cloud-company-account-tools.ts";
import {
	type CloudCompanyFolderBytes,
	CloudCompanyFolderClient,
	type CloudCompanyFolderSignedHooks,
	cloudCompanyFolderRelease,
} from "./cloud-company-folder-client.ts";
import { type CloudCompanyPathControl, CloudCompanyPathGateway } from "./cloud-company-path-gateway.ts";
import {
	type CloudCompanyPathPresence,
	type CloudCompanyPathPresenceFactory,
	observeCloudCompanyPathPresence,
} from "./cloud-company-path-presence.ts";
import {
	CloudControlRpcEnded,
	cloudControlPause,
	cloudControlRetryable,
	cloudControlTransientCode,
} from "./cloud-control-errors.ts";
import { type CloudCompanyDataDoor, cloudDataTools } from "./cloud-data-tools.ts";
import { cloudEventTools } from "./cloud-event-tools.ts";
import { cloudAppGroupsTool } from "./cloud-folder-app-groups.ts";
import { cloudAppTools } from "./cloud-folder-app-tools.ts";
import { cloudFolderFileTools, type SurfaceFilePolicy } from "./cloud-folder-file-tools.ts";
import { CloudFolderGroupChats } from "./cloud-folder-group-chats.ts";
import { CloudFolderHiring } from "./cloud-folder-hiring.ts";
import { cloudInterfaceTools } from "./cloud-folder-interface-tools.ts";
import { cloudInterfaceWriteTools } from "./cloud-folder-interface-writes.ts";
import { CloudFolderNotebooks } from "./cloud-folder-notebooks.ts";
import { cloudPictureForeignOwner, cloudPictureTool } from "./cloud-folder-picture-tool.ts";
import { CloudFolderProposals } from "./cloud-folder-proposals.ts";
import {
	CloudFolderReading,
	cloudCompanyMembers,
	cloudReadingTool,
	describeCloudCompanySenses,
} from "./cloud-folder-reading.ts";
import { CloudFolderRoutineDecision } from "./cloud-folder-routine-decision.ts";
import { CloudFolderRoutines } from "./cloud-folder-routines.ts";
import { CloudFolderSearch, cloudFolderSearchTool } from "./cloud-folder-search-tool.ts";
import { CloudFolderSidebar } from "./cloud-folder-sidebar.ts";
import { CloudFolderTodos } from "./cloud-folder-todos.ts";
import { CloudFolderWorkers } from "./cloud-folder-workers.ts";
import { releaseToolText } from "./cloud-folder-writer-shared.ts";
import type { SentenceVerdict } from "./cloud-found-false.ts";
import {
	GEMINI_ACTION_REVIEW_MODEL,
	GeminiCapReachedError,
	GeminiKeyRevokedError,
	GeminiProviderError,
	type GeminiProviderErrorCode,
	GeminiRunMeter,
	type GeminiUsageReceipt,
	geminiProviderErrorCode,
} from "./cloud-gemini-tool-session.ts";
import { synthesizeGeminiSpeech } from "./cloud-gemini-tts.ts";
import { cloudGoodWillTools } from "./cloud-good-will-tools.ts";
import { cloudHiringTools } from "./cloud-hiring-tools.ts";
import { loadSurfaceInstitutionalMemory, persistSurfacePlaybookLesson } from "./cloud-lesson-distiller.ts";
import { composeCloudLightAsk } from "./cloud-light-ask.ts";
import { parseLiveAddresses } from "./cloud-live-addresses.ts";
import type { CloudMachineCommandGateway } from "./cloud-machine-command-http.ts";
import { type CloudMachineCodingValues, cloudMachineTools } from "./cloud-machine-tools.ts";
import { cloudMemberOfferTools } from "./cloud-member-offer-tools.ts";
import { cloudMemoryTools, composeCloudAgentMemory, unavailableCloudAgentMemory } from "./cloud-memory-tools.ts";
import { cloudMissionBoardTools, cloudMissionTools } from "./cloud-mission-tools.ts";
import type { ModelLoginRunBinding } from "./cloud-model-login-vault.ts";
import type { CloudNativeCodingDriver } from "./cloud-native-coding-runtime.ts";
import {
	type CloudCompanyContextSource,
	type CloudNativeCompanyContext,
	cloudAgentFolderPlace,
	cloudCompanyContextTool,
	cloudNativeTurnCorrection,
	compileCloudNativeCompanyInstructions,
	composeCloudContinuation,
	composeCloudNativeCompanyPrompt,
	composeCloudRoomRequest,
	parseCloudNativeCompanyContext,
} from "./cloud-native-company-context.ts";
import {
	cloudNativeContextIdentity,
	cloudNativeContextWithPromptCacheKey,
	cloudNativePromptCacheKey,
} from "./cloud-native-context-composition.ts";
import {
	assertNativeEngine,
	CLAUDE_MODEL_NOT_ALLOWED_CODE,
	type NativeRuntimeFailureStage,
	nameNativeRuntimeFailure,
	tagNativeRuntimeFailure,
} from "./cloud-native-failure.ts";
import type { NativeIsolationConfiguration } from "./cloud-native-isolation.ts";
import {
	type NativeCloudExecutionDriver,
	type NativeCompanyExecutionRequest,
	type NativeProviderControlPlane,
	type NativeProviderUsageSignal,
	nativeProviderUsageSignal,
} from "./cloud-native-provider-host.ts";
import { runCloudNativeRunToolSession } from "./cloud-native-run-tool-session.ts";
import {
	CLOUD_PAIRED_REQUEST_TIMEOUT_MS,
	CLOUD_RUN_ROW_READ_MS,
	type CloudNativeToolAuthorityReader,
	type CloudNativeToolBinding,
	type CloudNativeToolIdentity,
	CloudNativeToolRun,
	cloudRunRowWrite,
	cloudToolRequest,
	parseCloudNativeToolBinding,
} from "./cloud-native-tool-authority.ts";
import {
	CLOUD_NATIVE_TOOL_CATALOG_BYTES,
	CloudControlRefusalRelay,
	type CloudNativeTool,
	CloudToolArgumentRefusal,
	cloudToolJsonText,
	isCloudParallelReadCall,
	redactCloudWebhookSecrets,
} from "./cloud-native-tool-boundary.ts";
import {
	type CloudNativeToolOperationControlPlane,
	CloudNativeToolOperations,
} from "./cloud-native-tool-operations.ts";
import { cloudToolsOnDemand } from "./cloud-native-tools-on-demand.ts";
import { cloudPhoneTools } from "./cloud-phone-tools.ts";
import { cloudRecordReflectionTool, readCloudPlatformUpdates } from "./cloud-platform-updates.ts";
import { cloudReviewRuleTools } from "./cloud-review-rule-tools.ts";
import { cloudRoutineDecisionTool, cloudRoutineTools } from "./cloud-routine-tools.ts";
import { type CloudRunLog, CloudRunLogGone } from "./cloud-run-log.ts";
import { CloudRunLogCompanyFolder } from "./cloud-run-log-folder.ts";
import { openCloudRunLog } from "./cloud-run-log-open.ts";
import { CloudRunLogRpcProtection } from "./cloud-run-log-protection.ts";
import {
	createChatGptPlanImageLane,
	createGeminiImageLane,
	type ResolvedRunPictureLane,
	resolveRunPictureLane,
} from "./cloud-run-picture-lane.ts";
import { CloudRunResumeRpc } from "./cloud-run-resume.ts";
import { recordCloudRunTelemetrySummary } from "./cloud-run-telemetry.ts";
import { NATIVE_AUTHORITY_LEASE_SECONDS } from "./cloud-runner-broker.ts";
import { assertCloudRuntimeBundle, assertRunOfCloudRuntimeBundle } from "./cloud-runtime-bundle.ts";
import {
	assertCloudRuntimeObservationBatchReceipt,
	CloudRuntimeObservability,
	type CloudRuntimeToolOperation,
	cloudRuntimeErrorCategory,
} from "./cloud-runtime-observability.ts";
import {
	type CloudRuntimeImageModel,
	type CloudRuntimeReasoningEffort,
	type CloudRuntimeServiceTier,
	isCloudRuntimeImageModel,
	isCloudRuntimeServiceTier,
} from "./cloud-runtime-policy.ts";
import { type ClaudeLoginRunClient, type GeminiKeyRunClient, openGeminiKeyForRun } from "./cloud-secret-broker-http.ts";
import { type CloudSecretOperationClient, cloudSecretTools, describeCloudSecretTools } from "./cloud-secret-tools.ts";
import { cloudSidebarTools } from "./cloud-sidebar-tools.ts";
import { cloudSiteTools } from "./cloud-site-tools.ts";
import {
	cloudReadOnlySkillTools,
	cloudSkillTools,
	composeCloudAgentSkills,
	unavailableCloudAgentSkills,
} from "./cloud-skill-tools.ts";
import { CloudSubagentManager, createCloudSubagentExecutor } from "./cloud-subagent-runner.ts";
import { createCloudSubagentTools } from "./cloud-subagent-tools.ts";
import { buildInboxOpsMailTools, type SurfaceInboxMailToolsPort } from "./cloud-surface-coding-tools.ts";
import {
	parseNativeSurfaceSessionImages,
	readSurfaceMemberImage,
	type SurfaceMemberImage,
	surfaceMemberImagesSection,
} from "./cloud-surface-images.ts";
import {
	parseSurfaceOmittedBaseChanges,
	parseSurfacePreviewContext,
	parseSurfaceSessionOpenChanges,
} from "./cloud-surface-preview-overlay.ts";
import {
	cloudStudioFileReader,
	createControlPlaneSessionCompletionPort,
	createControlPlaneSessionLeaseRenewalPort,
	extractPointToChangeTarget,
	loadSurfaceSharedAssets,
	openSurfaceLayoutOps,
	runSurfaceSessionTurn,
	type SurfaceSessionTurnExecutionOutcome,
	type SurfaceSessionTurnInput,
	surfaceArchetypeOf,
} from "./cloud-surface-session-runner.ts";
import {
	type CloudSurfaceToolsPort,
	type ControlPlaneSurfaceToolsPortOptions,
	companyIsPastFirstDay,
	createArchiveSurfaceTool,
	createCancelSurfaceSessionTurnTool,
	createConfigureSurfaceRuntimeTool,
	createControlPlaneSurfaceToolsPort,
	createCreateSurfaceTool,
	createInspectSurfaceSessionTool,
	createManageSurfaceAutomationTool,
	createStartSurfaceSessionTool,
	createSteerSurfaceSessionTool,
	parseSurfaceAskOptions,
	SURFACE_ASK_OPTIONS_SCHEMA,
	type SurfaceCompanySenses,
	type SurfaceToolsRpcClient,
	surfaceAskButtonRules,
} from "./cloud-surface-tools.ts";
import {
	type CompanyInterfacesContext,
	loadCompanyInterfacesContext,
	parseCompanyMailboxes,
	parseSurfaceConflictDetails,
	parseSurfaceSiblingSessions,
	parseSurfaceTurnOpenChanges,
	parseSurfaceTurnResolvedChanges,
	parseSurfaceWholeTurnInput,
	type SurfaceCodingTurnBinding,
} from "./cloud-surface-turn-context.ts";
import { cloudSurfaceReviewTools } from "./cloud-surface-verifier.ts";
import type { ThreadVision } from "./cloud-thread-calls.ts";
import {
	CLOUD_ASK_MEMBER_INPUT_SCHEMA,
	cloudAskMemberFinalKey,
	cloudAskMemberInstructions,
	cloudInteractionEventId,
	parseCloudAskMemberInput,
} from "./cloud-thread-interactions.ts";
import type { CloudThreadDriver } from "./cloud-thread-runtime.ts";
import { threadVision, visionForReviewer } from "./cloud-thread-words.ts";
import { type CompanyToProve, createToProveTool, parseToProveTurn } from "./cloud-to-prove.ts";
import { CloudVoiceChannel } from "./cloud-voice-channel.ts";
import {
	type CloudWakeControl,
	type CloudWakeEnvelope,
	cloudCoworkerMessageTool,
	cloudWakeIsOwnThread,
	parseCloudWakeEnvelope,
} from "./cloud-wake-bus.ts";
import { cloudWorkerToolFilter, cloudWorkerTools, describeCloudAgentOpenWork } from "./cloud-worker-tools.ts";
import { MemoryCompactChannel, MemoryCompactLane, MemoryCompactStop } from "./memory-tree/compact.ts";

const VISION_READ_BYTES = 262_144;
const CLOUD_CLAUDE_USAGE_MS = 10_000;
const CLOUD_CLAUDE_USAGE_EVERY_MS = 60_000;

const CLAUDE_SURFACE_TURN_CLOSED =
	"This session runs on a Claude login, and Qorpera cannot run it on Claude here right now. Nothing was changed. Reply here to try again later.";
export const CLAUDE_WORKER_NOT_CARRIED =
	"Claude Code workers run in their own composition, which this node does not carry; nothing ran on Codex";

const CLAUDE_WORKER_FALLBACK_ATTEMPTS = 3;

export interface CloudClaudeWorkerHost {
	readonly logins: ClaudeLoginRunClient;
	readonly configuration?: ClaudeBoxConfiguration;
	readonly proof?: ClaudeCodeBoxOptions["proof"];
	readonly pictures?: (identityRoot: string) => NonNullable<CloudClaudePictures["make"]>;
	readonly launchConversation?: LaunchClaudeConversationBox;
}

function claudeLoginBinding(binding: CloudNativeToolBinding): ModelLoginRunBinding {
	return {
		leaseId: binding.leaseId,
		runId: binding.runId,
		jobId: binding.jobId,
		runnerId: binding.runnerId,
		assignmentId: binding.assignmentId,
		credentialCapsuleId: binding.credentialCapsuleId,
		computeIdentityId: binding.computeIdentityId,
	};
}

type NativeCompanyControl = CloudNativeToolAuthorityReader &
	CloudNativeToolOperationControlPlane &
	Required<Pick<CloudNativeToolOperationControlPlane, "completeFolderToolOperation">> &
	Pick<NativeProviderControlPlane, "sendMessage" | "appendInteractionRequest">;

type NativeExecutionAdmission = {
	readonly runId: string;
	readonly jobId: string;
	readonly leaseId: string;
	readonly binarySha256: string;
	readonly runtimeBundleSha256: string;
	readonly reasoningEffort: CloudRuntimeReasoningEffort;
	readonly reasoningPolicySha256: string;
	readonly toolCatalogSha256: string;
};

type GeminiSessionOptions = {
	readonly model: NonNullable<CloudNativeCompanyContext["gemini"]>["model"];
	readonly effort: NonNullable<CloudNativeCompanyContext["gemini"]>["effort"];
	readonly apiKey: string;
	readonly apiBaseUrl?: string;
	readonly allowLoopback?: boolean;
	readonly fetch?: typeof fetch;
	readonly meter: GeminiRunMeter;
	readonly initialSpendMicrodollars: number;
	readonly monthlyCapCents: number | null;
	readonly onUsage: (
		usage: {
			readonly inputTokens: number;
			readonly cachedTokens: number;
			readonly outputTokens: number;
		},
		requestSignal: AbortSignal,
	) => Promise<GeminiUsageReceipt | undefined>;
};

function parseSurfaceSessionTurnPayload(sessionTurnRaw: Record<string, unknown>, surfaceSlug: string) {
	const surfaceTitle =
		typeof sessionTurnRaw.surfaceTitle === "string" && sessionTurnRaw.surfaceTitle.trim()
			? sessionTurnRaw.surfaceTitle.trim()
			: surfaceSlug;
	const conflictPaths = Array.isArray(sessionTurnRaw.conflictPaths)
		? sessionTurnRaw.conflictPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
		: [];
	const productFolderRoots = Array.isArray(sessionTurnRaw.productFolderRoots)
		? sessionTurnRaw.productFolderRoots.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
		: [];
	const conflictDetails = parseSurfaceConflictDetails(sessionTurnRaw.conflictDetails);
	const openChanges = parseSurfaceTurnOpenChanges(sessionTurnRaw.openChanges);
	const resolvedChanges = parseSurfaceTurnResolvedChanges(sessionTurnRaw.resolvedChanges);
	const claimedPaths = Array.isArray(sessionTurnRaw.claimedPaths)
		? sessionTurnRaw.claimedPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
		: [];
	const siblingSessions = parseSurfaceSiblingSessions(sessionTurnRaw.siblingSessions);
	const missionId =
		typeof sessionTurnRaw.missionId === "string" && sessionTurnRaw.missionId.trim()
			? sessionTurnRaw.missionId.trim()
			: null;
	const surfaceLessons = Array.isArray(sessionTurnRaw.surfaceLessons)
		? sessionTurnRaw.surfaceLessons
				.map((item) => {
					if (typeof item === "string") return item.trim();
					if (item && typeof item === "object" && typeof (item as { lesson?: unknown }).lesson === "string") {
						return String((item as { lesson: string }).lesson).trim();
					}
					return "";
				})
				.filter((text) => text.length > 0)
		: [];
	const previewContext = parseSurfacePreviewContext(sessionTurnRaw.previewContext);
	const sessionOpenChanges = parseSurfaceSessionOpenChanges(sessionTurnRaw.sessionOpenChanges);
	const replyChangeId =
		typeof sessionTurnRaw.replyChangeId === "string" && sessionTurnRaw.replyChangeId.trim()
			? sessionTurnRaw.replyChangeId.trim()
			: null;
	const originRefRec =
		sessionTurnRaw.originRef &&
		typeof sessionTurnRaw.originRef === "object" &&
		!Array.isArray(sessionTurnRaw.originRef)
			? (sessionTurnRaw.originRef as Record<string, unknown>)
			: null;
	const chainMode = originRefRec?.chainMode === true;
	const omittedBaseChanges = parseSurfaceOmittedBaseChanges(originRefRec?.omittedBaseChanges);
	const surfaceArchetype = surfaceArchetypeOf(sessionTurnRaw.surfaceArchetype);
	const openLayoutOps = openSurfaceLayoutOps(sessionTurnRaw.openLayoutOps);
	const mainSha = typeof sessionTurnRaw.mainSha === "string" ? sessionTurnRaw.mainSha : null;
	const branchHeadSha = typeof sessionTurnRaw.branchHeadSha === "string" ? sessionTurnRaw.branchHeadSha : null;
	const voiceModel =
		typeof sessionTurnRaw.voiceModel === "string" && sessionTurnRaw.voiceModel.trim()
			? sessionTurnRaw.voiceModel.trim()
			: null;
	const voiceName =
		typeof sessionTurnRaw.voiceName === "string" && sessionTurnRaw.voiceName.trim()
			? sessionTurnRaw.voiceName.trim()
			: null;
	const imageModel =
		typeof sessionTurnRaw.imageModel === "string" && sessionTurnRaw.imageModel.trim()
			? sessionTurnRaw.imageModel.trim()
			: null;
	const openScenesOps: StudioPatchOp[] = [];
	if (Array.isArray(sessionTurnRaw.openScenesOps)) {
		for (const entry of sessionTurnRaw.openScenesOps) {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
			const rec = entry as Record<string, unknown>;
			if (rec.op === "write_text" && typeof rec.path === "string" && typeof rec.content === "string") {
				openScenesOps.push({ op: "write_text", path: rec.path, content: rec.content });
			} else if (rec.op === "delete" && typeof rec.path === "string") {
				openScenesOps.push({ op: "delete", path: rec.path });
			}
		}
	}
	return {
		surfaceTitle,
		conflictPaths,
		productFolderRoots,
		conflictDetails,
		openChanges,
		resolvedChanges,
		claimedPaths,
		siblingSessions,
		missionId,
		surfaceLessons,
		previewContext,
		sessionOpenChanges,
		replyChangeId,
		chainMode,
		omittedBaseChanges,
		surfaceArchetype,
		openLayoutOps,
		mainSha,
		branchHeadSha,
		voiceModel,
		voiceName,
		imageModel,
		openScenesOps,
	};
}

function confirmNativeAdmission(answer: unknown, expected: Readonly<Record<string, unknown>>): void {
	if (
		!answer ||
		typeof answer !== "object" ||
		Array.isArray(answer) ||
		Object.keys(answer).length !== Object.keys(expected).length ||
		Object.entries(expected).some(([key, value]) => (answer as Record<string, unknown>)[key] !== value)
	)
		throw new Error("Native execution admission was not confirmed");
}

export { type ControlPlaneSurfaceToolsPortOptions, createControlPlaneSurfaceToolsPort, type SurfaceToolsRpcClient };

type CloudRuntimeSurfaceToolsPort = Pick<CloudSurfaceToolsPort, "createSurface" | "startSurfaceSession"> &
	Partial<
		Pick<
			CloudSurfaceToolsPort,
			| "archiveSurface"
			| "listSurfaceSenses"
			| "manageAutomation"
			| "steerSurfaceSession"
			| "inspectSurfaceSession"
			| "cancelSurfaceSessionTurn"
			| "configureSurfaceRuntime"
		>
	>;

const EXPLICIT_MEMBER_DOC_PATTERN =
	/\b(?:write|create|draft|save|export|generate|make|put|prepare)\s+(?:a|an|me|us|the)?\s*(?:markdown|md|doc|document|memo|report|plan|brief|pdf|csv|spreadsheet|file)\b|\b(?:as\s+a\s+(?:markdown|md|doc|document|file|pdf|csv|memo|report))\b|\.(?:md|pdf|csv|docx|xlsx)\b/i;

function memberExplicitlyRequestedDocument(context: CloudNativeCompanyContext, wake: CloudWakeEnvelope): boolean {
	const texts: string[] = [];
	for (const source of context.currentInputs) {
		if (source.kind === "current_human_request") texts.push(source.content.text);
	}
	if (wake.kind === "room" && Array.isArray(wake.payload.inputIds)) {
		const ids = new Set(wake.payload.inputIds.filter((id): id is string => typeof id === "string"));
		for (const source of context.history) {
			if (source.kind === "historical_human_message" && ids.has(source.id)) {
				texts.push(source.content.text);
			}
		}
	}
	return texts.some((text) => EXPLICIT_MEMBER_DOC_PATTERN.test(text));
}

function mergeSurfaceSenses(
	baseSenses: JsonValue | null | undefined,
	surfaceSenses: SurfaceCompanySenses | undefined,
): JsonValue | null | undefined {
	if (!surfaceSenses) return baseSenses;
	const surfaceFields = {
		surfaces: surfaceSenses.surfaces,
		automations: surfaceSenses.automations,
		...(surfaceSenses.toProve ? { toProve: surfaceSenses.toProve } : {}),
	} as unknown as Record<string, JsonValue>;
	if (baseSenses && typeof baseSenses === "object" && !Array.isArray(baseSenses)) {
		return { ...baseSenses, ...surfaceFields };
	}
	return surfaceFields;
}

export interface CloudNativeCompanyRuntimeOptions {
	presence?: CloudCompanyPathPresenceFactory;
	controlPlane: NativeCompanyControl;
	pathControl: CloudCompanyPathControl;
	command: readonly [string, ...string[]];
	binarySha256: string;
	timeoutMs?: number;
	isolation?: NativeIsolationConfiguration;
	chatGptPlanAuth?: CloudChatGptPlanAuth;
	secretBroker?: CloudSecretOperationClient;
	companyAccounts?: CloudCompanyAccountClient;
	eventHooks?: CloudCompanyFolderSignedHooks;
	coding?: CloudNativeCodingDriver;
	threads?: CloudThreadDriver | { readonly missing: string };
	machines?: (binding: CloudNativeToolBinding) => CloudMachineCommandGateway;
	homeChannel?: (binding: CloudNativeToolBinding) => CloudCodexHomeChannel;
	claudeWorker?: CloudClaudeWorkerHost;
	geminiKeys?: GeminiKeyRunClient;
	geminiApiBaseUrl?: string;
	geminiAllowLoopback?: boolean;
	geminiFetch?: typeof fetch;
	chatGptPlanApiBaseUrl?: string;
	chatGptPlanAllowLoopback?: boolean;
	chatGptPlanFetch?: typeof fetch;
	codingValues?: CloudMachineCodingValues;
	folderBytes: (binding: CloudNativeToolBinding, identity: CloudNativeToolIdentity) => CloudCompanyFolderBytes;
	folderSearch?: { readonly socketPath: string };
	companyData?: CloudCompanyDataDoor;
	surfaceTools?: CloudRuntimeSurfaceToolsPort;
	surfaceFirst?: boolean;
}

export class CloudNativeCompanyRuntime implements NativeCloudExecutionDriver {
	readonly #presenceFactory: CloudCompanyPathPresenceFactory | undefined;
	readonly #control: NativeCompanyControl;
	readonly #paths: CloudCompanyPathControl;
	readonly #command: readonly [string, ...string[]];
	readonly #sha256: string;
	readonly #timeoutMs: number | undefined;
	readonly #isolation: NativeIsolationConfiguration | undefined;
	readonly #chatGptPlanAuth: CloudChatGptPlanAuth | undefined;
	readonly #secretBroker: CloudSecretOperationClient | undefined;
	readonly #companyAccounts: CloudCompanyAccountClient | undefined;
	readonly #eventHooks: CloudCompanyFolderSignedHooks | undefined;
	readonly #coding: CloudNativeCodingDriver | undefined;
	readonly #threads: CloudThreadDriver | { readonly missing: string } | undefined;
	#threadsAtWork = 0;
	readonly #machines: ((binding: CloudNativeToolBinding) => CloudMachineCommandGateway) | undefined;
	readonly #homeChannel: ((binding: CloudNativeToolBinding) => CloudCodexHomeChannel) | undefined;
	readonly #claudeWorker: CloudClaudeWorkerHost | undefined;
	readonly #geminiKeys: GeminiKeyRunClient | undefined;
	readonly #geminiApiBaseUrl: string | undefined;
	readonly #geminiAllowLoopback: boolean | undefined;
	readonly #geminiFetch: typeof fetch | undefined;
	readonly #chatGptPlanApiBaseUrl: string | undefined;
	readonly #chatGptPlanAllowLoopback: boolean | undefined;
	readonly #chatGptPlanFetch: typeof fetch | undefined;
	readonly #codingValues: CloudMachineCodingValues | undefined;
	readonly #folderSearch: { readonly socketPath: string } | undefined;
	readonly #companyData: CloudCompanyDataDoor | undefined;
	readonly #surfaceTools: CloudRuntimeSurfaceToolsPort | undefined;
	readonly #surfaceFirst: boolean;
	readonly #folderBytes: (
		binding: CloudNativeToolBinding,
		identity: CloudNativeToolIdentity,
	) => CloudCompanyFolderBytes;

	constructor(options: CloudNativeCompanyRuntimeOptions) {
		this.#control = options.controlPlane;
		this.#presenceFactory = options.presence;
		this.#paths = options.pathControl;
		this.#command = Object.freeze([...options.command]) as readonly [string, ...string[]];
		this.#sha256 = options.binarySha256;
		void prefetchCloudCodexArtifact(this.#command[0]);
		this.#timeoutMs = options.timeoutMs;
		this.#isolation = options.isolation ? Object.freeze({ ...options.isolation }) : undefined;
		this.#chatGptPlanAuth = options.chatGptPlanAuth;
		this.#secretBroker = options.secretBroker;
		this.#companyAccounts = options.companyAccounts;
		this.#eventHooks = options.eventHooks;
		this.#homeChannel = options.homeChannel;
		this.#claudeWorker = options.claudeWorker;
		this.#geminiKeys = options.geminiKeys;
		this.#geminiApiBaseUrl = options.geminiApiBaseUrl;
		this.#geminiAllowLoopback = options.geminiAllowLoopback;
		this.#geminiFetch = options.geminiFetch;
		this.#chatGptPlanApiBaseUrl = options.chatGptPlanApiBaseUrl;
		this.#chatGptPlanAllowLoopback = options.chatGptPlanAllowLoopback;
		this.#chatGptPlanFetch = options.chatGptPlanFetch;
		this.#coding = options.coding;
		this.#threads = options.threads;
		this.#machines = options.machines;
		this.#codingValues = options.codingValues;
		this.#folderBytes = options.folderBytes;
		this.#folderSearch = options.folderSearch ? Object.freeze({ ...options.folderSearch }) : undefined;
		this.#companyData = options.companyData;
		this.#surfaceFirst = options.surfaceFirst ?? Boolean(options.surfaceTools);
		this.#surfaceTools =
			options.surfaceTools ?? (this.#surfaceFirst ? createControlPlaneSurfaceToolsPort(this.#paths) : undefined);
	}

	readonly #spareEfforts = new Map<
		string,
		{ reasoningEffort: CloudRuntimeReasoningEffort; serviceTier: CloudRuntimeServiceTier; home: boolean }
	>();

	#rememberSpareEffort(
		identityRoot: string,
		settings: { reasoningEffort: CloudRuntimeReasoningEffort; serviceTier: CloudRuntimeServiceTier; home: boolean },
	): void {
		this.#spareEfforts.delete(identityRoot);
		this.#spareEfforts.set(identityRoot, settings);
		if (this.#spareEfforts.size > 64) {
			const oldest = this.#spareEfforts.keys().next().value;
			if (oldest !== undefined) this.#spareEfforts.delete(oldest);
		}
	}

	prepareSpare(identityRoot: string, idleMs: number): void {
		const settings = this.#spareEfforts.get(identityRoot);
		if (!settings) return;
		prepareCloudCodexSpare(
			{
				command: this.#command,
				binarySha256: this.#sha256,
				reasoningEffort: settings.reasoningEffort,
				serviceTier: settings.serviceTier,
				identityRoot,
				...(settings.home ? { home: true } : {}),
				...(this.#isolation ? { isolation: this.#isolation } : {}),
				...(this.#chatGptPlanAuth ? { chatGptPlanAuth: this.#chatGptPlanAuth } : {}),
			},
			idleMs,
		);
	}

	async disposeSpares(identityRoot: string): Promise<void> {
		this.#spareEfforts.delete(identityRoot);
		await disposeCloudCodexSpares(identityRoot);
	}

	#queryMachinesAvailable(signal: AbortSignal): Promise<boolean> {
		if (!this.#machines) return Promise.resolve(false);
		return cloudToolRequest(
			(requestSignal) => this.#paths.call("qorpera_company_machines_available", {}, requestSignal),
			signal,
		).then(
			(value) => value === true,
			() => false,
		);
	}

	async #queryPhoneTools(
		binding: CloudNativeToolBinding,
		signal: AbortSignal,
	): Promise<{ readonly place: boolean; readonly read: boolean }> {
		const ask = async () => {
			const answer = await cloudToolRequest(
				(requestSignal) => this.#paths.call("qorpera_phone_call_tools", { p_binding: binding }, requestSignal),
				signal,
			);
			const { schema, place, read } = (answer ?? {}) as Record<string, unknown>;
			if (schema !== "qorpera.phone-call-tools/v1") throw new Error("Phone tools answer differs");
			return { place: place === true, read: read === true };
		};
		try {
			return await ask().catch((error: unknown) => {
				if (signal.aborted || !cloudControlRetryable(error)) throw error;
				return ask();
			});
		} catch {
			return { place: false, read: true };
		}
	}

	#queryCompanyHome(binding: CloudNativeToolBinding, signal: AbortSignal): Promise<CloudCompanyHome | undefined> {
		if (!this.#homeChannel) return Promise.resolve(undefined);
		const request = cloudToolRequest(
			(requestSignal) => this.#paths.call("qorpera_company_home_available", { p_binding: binding }, requestSignal),
			signal,
		).then(parseCloudCompanyHome, (error: unknown) => {
			const lost =
				error instanceof CloudControlRpcEnded
					? error.sqlstate !== undefined && cloudControlTransientCode(error.sqlstate)
					: cloudControlRetryable(error);
			if (signal.aborted || !lost) throw error;
			console.error(`The agent's home was not asked (${cloudRuntimeErrorCategory(error, signal)})`);
			return undefined;
		});
		request.catch(() => undefined);
		return request;
	}

	#startGeminiKeyRequest(
		binding: CloudNativeToolBinding,
		gemini: CloudNativeCompanyContext["gemini"],
		signal: AbortSignal,
	): ReturnType<typeof openGeminiKeyForRun> | undefined {
		if (!gemini || !this.#geminiKeys) return undefined;
		const request = openGeminiKeyForRun(
			this.#geminiKeys,
			{
				leaseId: binding.leaseId,
				runId: binding.runId,
				jobId: binding.jobId,
				runnerId: binding.runnerId,
				assignmentId: binding.assignmentId,
				credentialCapsuleId: binding.credentialCapsuleId,
				computeIdentityId: binding.computeIdentityId,
			},
			signal,
		);
		request.catch(() => undefined);
		return request;
	}

	async #createGeminiSessionOptions(
		binding: CloudNativeToolBinding,
		gemini: CloudNativeCompanyContext["gemini"],
		geminiKeyRequest: ReturnType<typeof openGeminiKeyForRun> | undefined,
	): Promise<GeminiSessionOptions | undefined> {
		if (!gemini) return undefined;
		if (!geminiKeyRequest) {
			throw new Error(
				"Gemini 4 Neon conversations require the company vault, which this host does not carry; nothing ran on Codex",
			);
		}
		const openedKey = await geminiKeyRequest;
		if (openedKey.state === "refused") {
			if (openedKey.reason === "CAP_REACHED") {
				throw tagNativeRuntimeFailure(
					new GeminiCapReachedError(openedKey.monthlyCapCents, openedKey.monthSpendMicrodollars),
					"native-tools",
					"budget_exhausted",
				);
			}
			throw tagNativeRuntimeFailure(new GeminiKeyRevokedError(), "native-tools", "authority_unavailable");
		}
		return {
			model: gemini.model,
			effort: gemini.effort,
			apiKey: openedKey.apiKey,
			...(this.#geminiApiBaseUrl ? { apiBaseUrl: this.#geminiApiBaseUrl } : {}),
			...(this.#geminiAllowLoopback ? { allowLoopback: true } : {}),
			...(this.#geminiFetch ? { fetch: this.#geminiFetch } : {}),
			meter: new GeminiRunMeter(openedKey.monthSpendMicrodollars, openedKey.monthlyCapCents),
			initialSpendMicrodollars: openedKey.monthSpendMicrodollars,
			monthlyCapCents: openedKey.monthlyCapCents,
			onUsage: async (usage, requestSignal) => {
				const recorded = (await this.#paths.call(
					"qorpera_record_gemini_run_usage",
					{ p_binding: binding, p_usage: usage },
					requestSignal,
				)) as {
					monthSpendMicrodollars?: unknown;
					monthlyCapCents?: unknown;
					capReached?: unknown;
				} | null;
				if (
					!recorded ||
					typeof recorded.monthSpendMicrodollars !== "number" ||
					(recorded.monthlyCapCents !== null && typeof recorded.monthlyCapCents !== "number") ||
					typeof recorded.capReached !== "boolean"
				) {
					return undefined;
				}
				return {
					monthSpendMicrodollars: recorded.monthSpendMicrodollars,
					monthlyCapCents: recorded.monthlyCapCents,
					capReached: recorded.capReached,
				};
			},
		};
	}

	async #admitExecution(
		binding: CloudNativeToolBinding,
		identity: CloudNativeToolIdentity,
		specification: JsonValue,
		requestSignal: AbortSignal,
	): Promise<NativeExecutionAdmission> {
		const toolCatalogText = cloudToolJsonText(specification, CLOUD_NATIVE_TOOL_CATALOG_BYTES);
		const answer = await this.#paths.call(
			"qorpera_begin_native_company_execution_v3",
			{
				p_binding: binding,
				p_binary_sha256: this.#sha256,
				p_runtime_bundle_sha256: identity.runtimeBundleSha256,
				p_reasoning_policy_sha256: identity.reasoningPolicySha256,
				p_tool_catalog_text: toolCatalogText,
			},
			requestSignal,
			CLOUD_RUN_ROW_READ_MS,
		);
		const admission: NativeExecutionAdmission = {
			runId: binding.runId,
			jobId: binding.jobId,
			leaseId: binding.leaseId,
			binarySha256: this.#sha256,
			runtimeBundleSha256: identity.runtimeBundleSha256,
			reasoningEffort: identity.reasoningEffort,
			reasoningPolicySha256: identity.reasoningPolicySha256,
			toolCatalogSha256: createHash("sha256").update(toolCatalogText).digest("hex"),
		};
		confirmNativeAdmission(answer, {
			schema: "qorpera.native-company-execution-admission/v1",
			...admission,
		});
		return admission;
	}

	async #bindExecutionContext(
		binding: CloudNativeToolBinding,
		admission: NativeExecutionAdmission | undefined,
		contextSha256: string,
		contextBytes: number,
		requestSignal: AbortSignal,
	): Promise<void> {
		if (!admission) throw new Error("Native execution admission was not confirmed");
		const started = await cloudToolRequest(
			(callSignal) =>
				this.#paths.call(
					"qorpera_bind_native_company_context",
					{ p_binding: binding, p_context_sha256: contextSha256, p_context_bytes: contextBytes },
					callSignal,
					CLOUD_RUN_ROW_READ_MS,
				),
			requestSignal,
			CLOUD_RUN_ROW_READ_MS,
		);
		confirmNativeAdmission(started, {
			...admission,
			schema: "qorpera.native-company-execution-start/v1",
			contextSha256,
			contextBytes,
		});
	}

	async execute(request: NativeCompanyExecutionRequest, identityRoot: string, signal: AbortSignal) {
		const binding = parseCloudNativeToolBinding({
			leaseId: request.authority.leaseId,
			runId: request.authority.runId,
			jobId: request.job.jobId,
			runnerId: request.authority.runnerId,
			assignmentId: request.authority.assignmentId,
			credentialCapsuleId: request.authority.credentialCapsuleId,
			computeIdentityId: request.authority.computeIdentityId,
			provider: request.authority.provider,
			nativeHarness: request.authority.nativeHarness,
			model: request.authority.model,
		});
		const isClaudeRun = binding.nativeHarness === "claude-code";
		const claudeHost = this.#claudeWorker;
		if (!claudeHost && isClaudeRun) await this.#refuseThread(binding, signal);
		if (!claudeHost) assertNativeEngine(binding.nativeHarness);
		let limitResetsAt: string | undefined;
		let claudePaidByKey = false;
		const observability = new CloudRuntimeObservability({
			assignmentId: binding.assignmentId,
			publish: async (observations, requestSignal) =>
				assertCloudRuntimeObservationBatchReceipt(
					await this.#paths.call(
						"qorpera_record_runtime_observation_batch",
						{ p_run_id: binding.runId, p_observations: observations },
						requestSignal,
					),
					binding.runId,
					observations,
				),
		});
		const composition = observability.start("company_context");
		let stage: NativeRuntimeFailureStage = "company-context";
		let presence: CloudCompanyPathPresence | undefined;
		let isGeminiRun = false;
		let telemetryReady = false;
		let prefetchAbort: AbortController | undefined;
		let prefetchedRunHandle: CloudNativeToolRun | undefined;
		let prefetchedRunAdopted = false;
		try {
			const contextRequest = cloudToolRequest(
				(requestSignal) =>
					this.#paths.call(
						"qorpera_describe_company_run_context",
						{ p_binding: binding },
						requestSignal,
						CLOUD_PAIRED_REQUEST_TIMEOUT_MS,
					),
				signal,
				CLOUD_PAIRED_REQUEST_TIMEOUT_MS,
			);
			const wakeRequest = cloudToolRequest(
				(requestSignal) =>
					this.#paths.call(
						"qorpera_read_native_wake",
						{ p_binding: binding },
						requestSignal,
						CLOUD_PAIRED_REQUEST_TIMEOUT_MS,
					),
				signal,
				CLOUD_PAIRED_REQUEST_TIMEOUT_MS,
			);
			wakeRequest.catch(() => undefined);
			const described = await contextRequest;
			stage = "bundle-compatibility";
			assertRunOfCloudRuntimeBundle(described);
			stage = "company-context";
			const context = parseCloudNativeCompanyContext(described, binding);
			isGeminiRun = context.gemini !== undefined;
			const agentFolders = cloudAgentFolderPlace(context);
			stage = "bundle-compatibility";
			assertCloudRuntimeBundle(context.identity, this.#sha256);
			const serviceTier = context.serviceTier;
			if (!isCloudRuntimeServiceTier(serviceTier))
				throw new Error("Admitted runtime bundle is not supported by this host");
			stage = "wake-envelope";
			const wake = parseCloudWakeEnvelope(await wakeRequest, context.identity);
			telemetryReady = true;
			observability.telemetry.update({
				harness: isGeminiRun ? "gemini" : isClaudeRun ? "claude-code" : "codex",
				model: context.gemini?.model ?? binding.model,
			});
			if (isClaudeRun && (isGeminiRun || context.claude?.model !== binding.model))
				throw new Error("The run's Claude choice is not the model its login pays for");
			if (wake.kind === "agent" && wake.source.kind === "worker-dispatch" && wake.payload.thread !== undefined) {
				const threads = this.#threads ?? { missing: "THREAD_NOT_CARRIED_HERE" };
				if ("missing" in threads) throw new Error(threads.missing);
				stage = "coding-session";
				composition.finish("succeeded", { outputBytes: 0 });
				return await this.#threadTurn(threads, identityRoot, signal, {
					binding,
					context,
					wake,
					observability,
					onClaudeLimit: (resetsAt) => {
						limitResetsAt = resetsAt;
					},
				});
			}
			if (wake.kind === "agent" && wake.source.kind === "worker-dispatch" && wake.payload.species === "coding") {
				const codingScope = wake.payload.coding as { readonly harness?: unknown } | undefined;
				if (codingScope?.harness !== "claude-code") assertNativeEngine(binding.nativeHarness);
				if (!this.#coding)
					throw new Error("Coding sessions run in the coding composition, which this node does not carry");
				stage = "coding-session";
				observability.telemetry.update({
					runKind: "coding",
					...(wake.payload.harness === "claude-code" ? { harness: "claude-code", model: null } : {}),
				});
				let folder: CloudCompanyFolderClient | undefined;
				const getFolder = (): CloudCompanyFolderClient => {
					folder ??= new CloudCompanyFolderClient({
						binding,
						identity: context.identity,
						control: this.#paths,
						bytes: this.#folderBytes(binding, context.identity),
						...(this.#eventHooks ? { signedHooks: this.#eventHooks } : {}),
					});
					return folder;
				};
				const usesPrimaryCodexCoding = !isGeminiRun && !isClaudeRun && wake.payload.harness !== "claude-code";
				const codingStudioVoice =
					usesPrimaryCodexCoding && !(await hasChatGptPlanDirectory(identityRoot))
						? new CloudVoiceChannel()
						: undefined;
				const codingGeminiKeyRequest = this.#startGeminiKeyRequest(binding, context.gemini, signal);
				const [companyInterfaces, rawSurfaceSession, codingGeminiSession] = await Promise.all([
					this.#loadCompanyInterfacesContext(binding, getFolder, signal),
					this.#loadSurfaceCodingBinding(binding, context, wake.payload, getFolder, signal, codingStudioVoice),
					this.#createGeminiSessionOptions(binding, context.gemini, codingGeminiKeyRequest),
				]);
				if (rawSurfaceSession) observability.telemetry.update({ surfaceSessionId: rawSurfaceSession.sessionId });
				const surfaceSession = rawSurfaceSession
					? {
							...rawSurfaceSession,
							...(companyInterfaces ? { companyInterfaces } : {}),
						}
					: undefined;
				let inboxMail: SurfaceInboxMailToolsPort | undefined;
				if (surfaceSession?.surfaceSlug === "inbox") {
					const gmailDescriptors = this.#secretBroker
						? await describeCloudSecretTools(this.#paths, binding, signal)
								.then((list) => list.filter((descriptor) => descriptor.connectorId === "gmail"))
								.catch(() => [])
						: [];
					inboxMail = {
						binding,
						control: this.#paths,
						...(this.#secretBroker ? { secretBroker: this.#secretBroker, gmailDescriptors } : {}),
					};
				}
				if (this.#coding.supportsFolderWrites) getFolder();
				let codingFolderSearch: CloudFolderSearch | undefined;
				let codingPictureLane: ResolvedRunPictureLane | undefined;
				try {
					codingFolderSearch = this.#folderSearch
						? new CloudFolderSearch({
								socketPath: this.#folderSearch.socketPath,
								folder: getFolder(),
								environmentId: context.identity.environmentId,
							})
						: undefined;
					const wantsCodingPictures =
						(this.#coding.supportsFolderWrites || surfaceSession?.sourceKind === "folder") &&
						!surfaceSession?.isInternalReconciliation &&
						surfaceSession?.sourceKind !== "native_ops";
					const preferredCodingImageModel: CloudRuntimeImageModel | undefined = isCloudRuntimeImageModel(
						surfaceSession?.imageModel,
					)
						? surfaceSession.imageModel
						: context.imageModel;
					codingPictureLane = wantsCodingPictures
						? await this.#pictureLane({
								binding,
								identity: context.identity,
								identityRoot,
								preferredModel: preferredCodingImageModel,
								usesPrimaryCodexSession: usesPrimaryCodexCoding,
								signal,
							})
						: undefined;
					const attachCodingVoice =
						codingStudioVoice &&
						surfaceSession?.sourceKind === "folder" &&
						!surfaceSession.isInternalReconciliation
							? codingStudioVoice
							: undefined;
					composition.finish("succeeded", { outputBytes: 0 });
					return await this.#coding.execute(request, identityRoot, signal, {
						binding,
						identity: context.identity,
						wake,
						observability,
						...(folder ? { folder } : {}),
						...(companyInterfaces ? { companyInterfaces } : {}),
						...(codingFolderSearch ? { folderSearch: codingFolderSearch } : {}),
						...(this.#companyData ? { companyData: this.#companyData } : {}),
						...(inboxMail ? { inboxMail } : {}),
						...(surfaceSession ? { surfaceSession } : {}),
						pathControl: this.#paths,
						...(codingGeminiSession ? { gemini: codingGeminiSession } : {}),
						...(isClaudeRun
							? {
									claude: context.claude,
									onClaudeLimit: (resetsAt: string) => {
										limitResetsAt = resetsAt;
									},
								}
							: {}),
						...(attachCodingVoice ? { voice: attachCodingVoice } : {}),
						...(codingPictureLane?.channel
							? {
									pictures: codingPictureLane.channel,
									attachPicturesToCodex: codingPictureLane.attachToCodex,
								}
							: {}),
					});
				} finally {
					codingFolderSearch?.close();
					await codingPictureLane?.close();
				}
			}
			if (
				wake.kind === "agent" &&
				wake.source.kind === "worker-dispatch" &&
				wake.payload.species === "in-house" &&
				wake.payload.harness === "claude-code"
			) {
				stage = "claude-worker";
				observability.telemetry.update({ runKind: "claude-worker", harness: "claude-code", model: null });
				if (!this.#claudeWorker || !this.#homeChannel) {
					observability.telemetry.update({ outcome: "blocked", errorCode: "could_not_start" });
					if (!(await this.#claudeWorkerFellBack(binding, "could_not_start", [], signal)))
						throw new Error(CLAUDE_WORKER_NOT_CARRIED);
					composition.finish("succeeded", { outputBytes: 0 });
					return {
						providerSessionId: claudeWorkerSessionId({ boxFailure: "not-carried" }),
						delivery: { messageCount: 0, finalMessageId: null },
					};
				}
				const outputFolder = wake.payload.outputFolder;
				if (typeof outputFolder !== "string") throw new Error("Invalid worker dispatch wake");
				const homeRequest = this.#queryCompanyHome(binding, signal);
				return await this.#claudeCodeWorker(identityRoot, signal, {
					binding,
					context,
					identity: context.identity,
					handle: context.folder.agent,
					wake,
					outputFolder,
					home: homeRequest,
					composition,
					observability,
					onClaudeLimit: (resetsAt) => {
						limitResetsAt = resetsAt;
					},
				});
			}
			if (wake.kind === "agent" && wake.source.kind === "light-ask") {
				assertNativeEngine(binding.nativeHarness);
				stage = "native-tools";
				composition.finish("succeeded", { outputBytes: 0 });
				observability.telemetry.update({ runKind: "light-ask", harness: "codex", model: binding.model });
				return await this.#lightAsk(identityRoot, signal, {
					binding,
					identity: context.identity,
					wake,
					observability,
					serviceTier,
				});
			}
			if (wake.kind === "agent" && wake.source.kind === "surface-session") {
				if (isClaudeRun)
					await createControlPlaneSessionCompletionPort(this.#paths, context.identity.companyId)
						.completeSessionTurn(
							{
								sessionId: String(wake.payload.surfaceSessionId),
								leaseToken: String(wake.payload.leaseToken),
								state: "failed",
								replyText: CLAUDE_SURFACE_TURN_CLOSED,
								question: null,
								notePaths: null,
								branchHeadSha: null,
							},
							signal,
						)
						.catch((error: unknown) =>
							console.error(
								`The session was not told it cannot run on Claude (${cloudRuntimeErrorCategory(error, signal)})`,
							),
						);
				assertNativeEngine(binding.nativeHarness);
				stage = "native-tools";
				composition.finish("succeeded", { outputBytes: 0 });
				observability.telemetry.update({
					runKind: "surface",
					surfaceSessionId: String(wake.payload.surfaceSessionId),
				});
				return await this.#surfaceSessionTurn(identityRoot, signal, {
					binding,
					context,
					wake,
					observability,
					serviceTier,
				});
			}
			const reviewing =
				wake.source.kind === "surface-escalation" && wake.payload.reason === "verification_requested";
			let reviewSettled = false;
			const machinesRequest = reviewing ? Promise.resolve(false) : this.#queryMachinesAvailable(signal);
			const phoneToolsRequest =
				reviewing || cloudWorkerToolFilter(wake).isWorker
					? Promise.resolve({ place: false, read: false })
					: this.#queryPhoneTools(binding, signal);
			const homeRequest =
				isGeminiRun || isClaudeRun || reviewing
					? Promise.resolve(undefined)
					: this.#queryCompanyHome(binding, signal);
			const roomRequest = composeCloudRoomRequest(context, wake, this.#paths, binding, signal);
			roomRequest.catch(() => undefined);
			const continuationShown = composeCloudContinuation(context, this.#paths, binding, signal);
			continuationShown.catch(() => undefined);
			let requestSources: readonly CloudCompanyContextSource[] = [];
			const wakeControl: CloudWakeControl = {
				call: (method, argumentsValue, requestSignal) => this.#paths.call(method, argumentsValue, requestSignal),
			};
			const connectorRequest =
				this.#secretBroker && !reviewing
					? describeCloudSecretTools(this.#paths, binding, signal)
					: Promise.resolve([]);
			connectorRequest.catch(() => undefined);
			const connectorTools = async () => {
				stage = "connector-tools";
				const descriptors = await connectorRequest;
				stage = "prompt-composition";
				return descriptors;
			};
			const folder = {
				client: new CloudCompanyFolderClient({
					binding,
					identity: context.identity,
					control: this.#paths,
					bytes: this.#folderBytes(binding, context.identity),
					...(this.#eventHooks ? { signedHooks: this.#eventHooks } : {}),
				}),
				handle: context.folder.agent,
			};
			const notebooks = new CloudFolderNotebooks({
				folder: folder.client,
				runId: binding.runId,
				agentFolder: cloudAgentFolder(context.identity.companyId, context.identity.staffAgentId, agentFolders),
			});
			const compactor = new MemoryCompactChannel();
			const lane = new MemoryCompactLane();
			let connectorEffects: ReturnType<typeof cloudConnectorEffects> = new Map();
			const offlineShells = new Set<string>();
			// WHY: Overlap vault key fetch with Wave 2 folder/context reads.
			const geminiKeyRequest = this.#startGeminiKeyRequest(binding, context.gemini, signal);
			const composeContext = async () => {
				presence = this.#presenceFactory?.(binding, context.identity, signal);
				const changes =
					wake.kind === "routine" && wake.source.kind === "company-file" ? wake.payload.changes : undefined;
				const firstChange = Array.isArray(changes)
					? (changes[0] as Record<string, unknown> | undefined)
					: undefined;
				// WHY: Presence observation does not gate Wave 2 reads; run it concurrently and collect with the rest.
				const initialPresenceRequest =
					typeof firstChange?.path === "string"
						? observeCloudCompanyPathPresence(presence, firstChange.path, "object", "reading", signal)
						: Promise.resolve(undefined);
				initialPresenceRequest.catch(() => undefined);
				const gateway = new CloudCompanyPathGateway({
					binding,
					identity: context.identity,
					control: this.#paths,
				});
				const openWorkRequest =
					context.identity.audienceKind === "company" && !cloudWorkerToolFilter(wake).isWorker
						? describeCloudAgentOpenWork(binding, this.#paths, signal).catch(() => undefined)
						: Promise.resolve(undefined);
				const sensesRequest =
					context.identity.audienceKind === "company" &&
					context.agentKind === "cofounder" &&
					!cloudWorkerToolFilter(wake).isWorker
						? describeCloudCompanySenses(binding, this.#paths, signal).catch((error) => {
								if (!signal.aborted)
									console.error(
										`The company's senses were not read (${cloudRuntimeErrorCategory(error, signal)})`,
									);
								return null;
							})
						: Promise.resolve(undefined);
				const surfaceSensesRequest =
					this.#surfaceFirst &&
					this.#surfaceTools?.listSurfaceSenses &&
					context.identity.audienceKind === "company" &&
					!cloudWorkerToolFilter(wake).isWorker
						? this.#surfaceTools.listSurfaceSenses(context.identity.companyId, signal).catch((error) => {
								if (!signal.aborted)
									console.error(
										`The company's surface senses were not read (${cloudRuntimeErrorCategory(error, signal)})`,
									);
								return undefined;
							})
						: Promise.resolve(undefined);
				const proposalsRequest =
					context.identity.audienceKind === "company" &&
					context.identity.sessionId !== null &&
					!cloudWorkerToolFilter(wake).isWorker &&
					(wake.kind !== "room" || cloudWakeIsOwnThread(wake))
						? CloudFolderProposals.list(folder.client, signal)
						: Promise.resolve(undefined);
				const updatesRequest =
					context.identity.audienceKind === "company" &&
					context.agentKind === "cofounder" &&
					wake.kind === "routine" &&
					!cloudWorkerToolFilter(wake).isWorker
						? readCloudPlatformUpdates(folder.client, new Date(), signal).catch((error: unknown) => {
								if (!signal.aborted)
									console.error(
										`Platform updates were not read (${cloudRuntimeErrorCategory(error, signal)})`,
									);
								return undefined;
							})
						: Promise.resolve(undefined);
				const [memory, skills, vision, reading] = await Promise.all([
					Promise.resolve()
						.then(() =>
							composeCloudAgentMemory(
								notebooks.composition,
								cloudAgentFolder(context.identity.companyId, context.identity.staffAgentId, agentFolders),
								new Date(),
								signal,
							),
						)
						.catch((error) => {
							signal.throwIfAborted();
							return unavailableCloudAgentMemory(cloudRuntimeErrorCategory(error, signal));
						}),
					composeCloudAgentSkills(notebooks.composition, context.identity, signal, agentFolders).catch((error) => {
						signal.throwIfAborted();
						return unavailableCloudAgentSkills(cloudRuntimeErrorCategory(error, signal));
					}),
					readCloudAgentHeadVision(notebooks.composition, signal),
					readCloudAgentHeadReading(notebooks.composition, signal),
				]);
				return {
					initialPresence: await initialPresenceRequest,
					gateway,
					memory,
					skills,
					vision,
					reading,
					openWork: await openWorkRequest,
					senses: mergeSurfaceSenses(await sensesRequest, await surfaceSensesRequest),
					proposals: await proposalsRequest,
					platformUpdates: await updatesRequest,
				};
			};
			const contextPromise = composeContext();
			contextPromise.catch(() => undefined);
			// WHY: Overlap tool-authority open and run-log open with Wave 2 folder/context reads.
			prefetchAbort = new AbortController();
			const runSignal = AbortSignal.any([signal, prefetchAbort.signal]);
			const prefetchedRun = CloudNativeToolRun.open(
				binding,
				this.#control,
				runSignal,
				NATIVE_AUTHORITY_LEASE_SECONDS * 1000,
			);
			prefetchedRun.then(
				(openedRun) => {
					if (prefetchAbort?.signal.aborted) openedRun.close();
					else prefetchedRunHandle = openedRun;
				},
				() => undefined,
			);
			const prefetchedLog = prefetchedRun.then((openedRun) => {
				if (
					Object.entries(context.identity).some(
						([key, value]) => openedRun.identity[key as keyof typeof openedRun.identity] !== value,
					)
				)
					throw new Error("Cloud context identity changed before execution");
				return openCloudRunLog({
					resume: new CloudRunResumeRpc({ run: openedRun, control: this.#paths }),
					folder: new CloudRunLogCompanyFolder({
						environmentId: openedRun.identity.environmentId,
						runId: binding.runId,
						folder: folder.client,
						control: this.#paths,
					}),
					log: {
						runId: binding.runId,
						protection: new CloudRunLogRpcProtection({
							environmentId: openedRun.identity.environmentId,
							jobId: binding.jobId,
							runId: binding.runId,
							call: (method, argumentsValue, requestSignal) =>
								this.#paths.call(method, argumentsValue, requestSignal),
						}),
						signal: openedRun.signal,
						// WHY: Strictly read-only parallelRead actions never mutate state and skip run-log precommit barriers.
						effectful: (tool, parsed) =>
							!isCloudParallelReadCall(tool, parsed) &&
							cloudActionEffect(tool, parsed, connectorEffects, offlineShells) !== "read",
					},
					lines: { call: compactor.call, lane },
				});
			});
			prefetchedLog.catch(() => undefined);
			const machinesAvailable = await machinesRequest;
			const phoneTools = await phoneToolsRequest;
			let home: CloudCompanyHome | undefined;
			if (!isGeminiRun && !isClaudeRun) {
				stage = "codex-home";
				home = await homeRequest;
			}
			stage = "prompt-composition";
			const {
				initialPresence,
				gateway,
				memory,
				skills,
				vision,
				reading,
				openWork,
				senses,
				proposals,
				platformUpdates,
			} = await contextPromise.catch(async (error) => {
				await connectorTools();
				throw error;
			});
			const toProve = (senses as { readonly toProve?: CompanyToProve } | null | undefined)?.toProve;
			const connectorDescriptors = await connectorTools();
			signal.throwIfAborted();
			const promptCacheRole = cloudWorkerToolFilter(wake).isWorker ? "worker" : context.agentKind;
			const promptCacheKeyFor = (model: string): string =>
				cloudNativePromptCacheKey(
					"company",
					context.identity.companyId,
					context.identity.staffAgentId,
					context.identity.audienceKind,
					context.identity.audienceUserId ?? "",
					promptCacheRole,
					model,
				);
			let runWork: CloudCodexContextComposer | undefined;
			const composeRun: CloudCodexContextComposer = async (request, composeSignal) => {
				const composed = runWork ? await runWork(request, composeSignal) : cloudNativeContextIdentity(request);
				return composed.promptCacheKey === undefined
					? { ...composed, promptCacheKey: promptCacheKeyFor(request.model) }
					: composed;
			};
			connectorEffects = cloudConnectorEffects(connectorDescriptors);
			let admitted: NativeExecutionAdmission | undefined;
			let offeredTools: ReadonlySet<string> | undefined;
			const opening = async (openingSignal: AbortSignal): Promise<CloudCodexOpening> => {
				stage = "prompt-composition";
				let composed: CloudCodexOpening & { contextSha256: string; contextBytes: number };
				try {
					openingSignal.throwIfAborted();
					const composedHead = composeCloudAgentHead(context, vision, memory, reading);
					const head = { ...composedHead, text: redactCloudWebhookSecrets(composedHead.text) };
					const request = await roomRequest;
					requestSources = request.flatMap((entry) => [entry.input, ...(entry.question ? [entry.question] : [])]);
					const continuation = await continuationShown;
					const views = "";
					if (!offeredTools) throw new Error("The run's tools were not made before its opening");
					const parts = {
						head: head.text,
						views,
						tools: offeredTools,
						visionAgreed: cloudVisionAgreed(vision),
						...(isClaudeRun ? { claudeRuns: true } : {}),
						...(claudePaidByKey ? { claudePaidByKey: true } : {}),
						...(this.#surfaceFirst ? { surfaceFirst: true } : {}),
						...(wake.kind === "routine" || (wake.kind !== "first-run" && companyIsPastFirstDay(senses))
							? { pastFirstDay: true }
							: {}),
					};
					const updates = offeredTools.has("record_reflection") ? platformUpdates?.context : undefined;
					const prompt = composeCloudNativeCompanyPrompt(
						{ ...context, continuation },
						wake,
						initialPresence,
						memory,
						openWork,
						skills,
						proposals?.context,
						head,
						undefined,
						request,
						updates,
						senses,
					);
					const text = `${head.text}\n${views}\n${prompt}`;
					const contextBytes = Buffer.byteLength(text);
					composition.finish("succeeded", { outputBytes: contextBytes });
					const contextSha256 = createHash("sha256").update(text).digest("hex");
					await notebooks.releaseComposition(contextSha256, openingSignal, [
						...(proposals?.reads ?? []),
						...(updates ? (platformUpdates?.reads ?? []) : []),
					]);
					composed = {
						prompt,
						runtimeInstructions: compileCloudNativeCompanyInstructions(context, wake, parts),
						resultRulesInside: true,
						composeContext: composeRun,
						contextSha256,
						contextBytes,
					};
				} catch (error) {
					throw tagNativeRuntimeFailure(error, stage, cloudRuntimeErrorCategory(error, openingSignal));
				}
				stage = "native-tools";
				const { contextSha256, contextBytes, ...input } = composed;
				await this.#bindExecutionContext(binding, admitted, contextSha256, contextBytes, openingSignal);
				return input;
			};
			let toolRun: CloudNativeToolRun | undefined;
			const publicWrite = <T>(
				write: (requestSignal: AbortSignal) => Promise<T>,
				toolSignal: AbortSignal | undefined,
			): Promise<T> =>
				toolSignal
					? withAbortScopes([signal, toolSignal], (combined) => cloudRunRowWrite(toolRun, write, combined))
					: cloudRunRowWrite(toolRun, write, signal);
			const mouth = new CloudAgentMouth(
				binding.runId,
				async (input, toolSignal) => {
					if (context.identity.sessionId === null) throw new Error("This run has no conversation recipient");
					const receipt = await publicWrite(
						(requestSignal) => this.#control.sendMessage(request, input, requestSignal),
						toolSignal,
					);
					if (receipt.sessionId !== context.identity.sessionId) throw new Error("Cloud send audience changed");
					return receipt;
				},
				signal,
			);
			const deliveredMessageIds = new Set<string>();
			const dynamicRoutine = wake.kind === "routine" && wake.routine?.dynamic === true;
			let routineDecisionOwed = dynamicRoutine;
			const assertRoutineDecided = (): void => {
				if (routineDecisionOwed)
					throw new CloudToolArgumentRefusal(
						"decide this dynamic routine first: call decide_routine with next or conclude (it answers settled if the routine already changed elsewhere), then send your final message",
					);
			};
			const send: CloudNativeTool = {
				name: "send_message" satisfies CloudRuntimeToolOperation,
				source: "runtime",
				description: CLOUD_AGENT_SEND_INSTRUCTIONS,
				inputSchema: {
					type: "object",
					properties: {
						idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$" },
						text: { type: "string", minLength: 1, maxLength: 65536 },
						phase: { type: "string", enum: ["progress", "final"] },
					},
					required: ["idempotencyKey", "text", "phase"],
					additionalProperties: false,
				},
				parseArguments(value) {
					const input = parseCloudAgentSendInput(value);
					if (input.phase === "final") assertRoutineDecided();
					return { idempotencyKey: input.idempotencyKey, text: input.text, phase: input.phase };
				},
				async execute(value, context) {
					const input = parseCloudAgentSendInput(value);
					const receipt = await mouth.send(input, context.signal);
					const replayed = deliveredMessageIds.has(receipt.messageId);
					deliveredMessageIds.add(receipt.messageId);
					const text = JSON.stringify(receipt);
					context.observation?.finish(replayed ? "replayed" : "succeeded", {
						outputBytes: Buffer.byteLength(text),
					});
					return { kind: "text", value: text, completesTurn: input.phase === "final" };
				},
			};
			const control = this.#control;
			const askAgainRefusals = new CloudControlRefusalRelay();
			const ask: CloudNativeTool = {
				name: "ask_member" satisfies CloudRuntimeToolOperation,
				source: "runtime",
				description: cloudAskMemberInstructions(
					connectorDescriptors.some((descriptor) => descriptor.toolName === "gmail_get_profile"),
				),
				inputSchema: CLOUD_ASK_MEMBER_INPUT_SCHEMA,
				parseArguments(value) {
					const input = parseCloudAskMemberInput(value);
					assertRoutineDecided();
					return { idempotencyKey: input.idempotencyKey, text: input.text, ...input.data } as JsonValue;
				},
				async execute(value, toolContext) {
					const input = parseCloudAskMemberInput(value);
					const eventId = cloudInteractionEventId(binding.runId, input.idempotencyKey);
					const sentence = parseCloudAgentSendInput({
						idempotencyKey: cloudAskMemberFinalKey(input.idempotencyKey),
						text: input.text,
						phase: "final",
					});
					const append = control.appendInteractionRequest;
					if (!append) throw new Error("Cloud cards are unavailable on this control plane");
					const write = () =>
						publicWrite(
							(requestSignal) => append.call(control, request, { eventId, data: input.data }, requestSignal),
							toolContext.signal,
						);
					// WHY: the kernel refuses an asksAgain it cannot link, in words the agent must read to raise the card
					// without it; the append is the tool's first effect, so its refusal proves no card was written.
					const card =
						"asksAgain" in input.data.payload
							? await askAgainRefusals.call(input.idempotencyKey, write)
							: await write();
					if (card.sessionId !== context.identity.sessionId) throw new Error("Cloud card audience changed");
					const receipt = await mouth.send(sentence, toolContext.signal);
					const replayed = deliveredMessageIds.has(receipt.messageId);
					deliveredMessageIds.add(receipt.messageId);
					const text = JSON.stringify({
						schema: "qorpera.interaction-receipt/v1",
						interactionId: card.interactionId,
						surface: input.data.surface,
						sequence: card.sequence,
						messageId: receipt.messageId,
					});
					toolContext.observation?.finish(replayed ? "replayed" : "succeeded", {
						outputBytes: Buffer.byteLength(text),
					});
					return { kind: "text", value: text, completesTurn: true };
				},
			};
			let pictureLane: ResolvedRunPictureLane | undefined;
			let runSubagentManager: CloudSubagentManager | undefined;
			let endClaudeUsage: (() => Promise<void>) | undefined;
			try {
				stage = "native-tools";
				let workerReported = false;
				const geminiSession = await this.#createGeminiSessionOptions(binding, context.gemini, geminiKeyRequest);
				const codex: CloudCodexSubagentChannel = {};
				pictureLane = isClaudeRun
					? undefined
					: await this.#pictureLane({
							binding,
							identity: context.identity,
							identityRoot,
							preferredModel: context.imageModel,
							usesPrimaryCodexSession: !isGeminiRun,
							...(geminiSession ? { existingGeminiApiKey: geminiSession.apiKey } : {}),
							geminiFallbackAllowed: isGeminiRun,
							signal,
						});
				const pictures = pictureLane?.channel;
				const voice =
					!isGeminiRun && !isClaudeRun && !(await hasChatGptPlanDirectory(identityRoot))
						? new CloudVoiceChannel()
						: undefined;
				const claudeUsage = isClaudeRun ? this.#claudeUsageRecorder(binding) : undefined;
				const claudeSession =
					isClaudeRun && claudeHost && context.claude
						? {
								host: {
									logins: claudeWorkerLogins(claudeHost.logins, claudeLoginBinding(binding)),
									reportKeyUse: this.#claudeKeyReporter(binding),
									...(claudeHost.configuration ? { configuration: claudeHost.configuration } : {}),
									...(claudeHost.proof ? { proof: claudeHost.proof } : {}),
									...(claudeHost.launchConversation ? { launch: claudeHost.launchConversation } : {}),
								},
								model: context.claude.model,
								effort: context.claude.effort,
								root: identityRoot,
								onPaidByKey: () => {
									claudePaidByKey = true;
								},
								onUsage: (usage: ClaudeLoginUsage) => claudeUsage?.record(usage),
								onLimit: (resetsAt: string) => {
									limitResetsAt = resetsAt;
								},
							}
						: undefined;
				endClaudeUsage = claudeUsage?.finish;
				prefetchedRunAdopted = true;
				const result = await runCloudNativeRunToolSession({
					observability,
					binding,
					serviceTier,
					controlPlane: this.#control,
					prefetchedRun,
					...(claudeSession
						? { claude: claudeSession }
						: geminiSession
							? { gemini: geminiSession }
							: { subagents: codex }),
					beginExecution: async (specification, requestSignal) => {
						admitted = await this.#admitExecution(binding, context.identity, specification, requestSignal);
					},
					opening,
					compactor,
					...(pictures && pictureLane?.attachToCodex ? { pictures } : {}),
					...(voice ? { voice } : {}),
					turnCorrection: async () => {
						if (reviewing)
							return reviewSettled
								? undefined
								: "Inspect the assigned turn with verify_surface_session, then submit an approve or revise verdict using that tool.";
						const sent = await mouth.settled();
						const worker = cloudWorkerToolFilter(wake).isWorker;
						const canSend = context.identity.sessionId !== null && wake.policy.final !== "forbidden";
						return cloudNativeTurnCorrection({
							worker,
							reported: workerReported,
							canSend,
							finalRequired: wake.policy.final === "required",
							sent: sent.messageCount,
							final: sent.final,
							askOffered: canSend && !worker && (wake.kind !== "room" || cloudWakeIsOwnThread(wake)),
							routineDecisionOwed,
						});
					},
					command: this.#command,
					binarySha256: this.#sha256,
					identityRoot,
					...(this.#spareEfforts.has(identityRoot) ? { reusedIdentityRoot: true } : {}),
					isolation: this.#isolation,
					...(home && this.#homeChannel && !isGeminiRun
						? {
								home: (input: {
									review: CloudCodexHomeReview;
									log: CloudRunLog | undefined;
									signal: AbortSignal;
								}) =>
									new CloudCodexHome({
										channel: this.#homeChannel!(binding),
										sessionId: randomUUID(),
										machine: { id: home.machineId, name: home.machine },
										review: input.review,
										...(input.log ? { steps: new CloudCodexHomeSteps(input.log) } : {}),
										observability,
										endSession: async (sessionId, reason) => {
											await withAbortScopes(
												[],
												async (closing) => {
													try {
														await this.#paths.call(
															"qorpera_close_home_session",
															{ p_binding: binding, p_session_id: sessionId, p_reason: reason },
															closing,
														);
													} catch (error) {
														console.error(
															`The agent's home session was not closed (${cloudRuntimeErrorCategory(error, closing)})`,
														);
														throw error;
													}
												},
												CLOUD_HOME_CLOSE_MS,
											);
										},
										signal: input.signal,
									}),
							}
						: {}),
					...(this.#chatGptPlanAuth ? { chatGptPlanAuth: this.#chatGptPlanAuth } : {}),
					signal,
					timeoutMs: this.#timeoutMs,
					actionReview: (reviewer) =>
						new CloudActionReviewGate({
							binding,
							control: {
								call: (method, argumentsValue, requestSignal) =>
									this.#paths.call(method, argumentsValue, requestSignal),
							},
							reviewer,
							...(isGeminiRun ? { reviewerModel: GEMINI_ACTION_REVIEW_MODEL } : {}),
							...(isClaudeRun ? { reviewerModel: CLAUDE_ACTION_REVIEW_MODEL } : {}),
							request: cloudActionReviewRequest(context, wake),
							mandate: cloudActionReviewMandate(context, wake, vision && "text" in vision ? vision.text : null, {
								surfaceFirst: this.#surfaceFirst,
							}),
							holdMs: ["human", "room", "first-run"].includes(wake.kind) ? CLOUD_ACTION_REVIEW_HOLD_MS : 0,
							connectorEffects,
							offlineShells,
							facts: {
								coworkers: new Map(context.coworkers.map((coworker) => [coworker.id, coworker.name])),
								timeZone: wake.time.timeZone,
							},
							observability,
						}),
					tools: async (identity, operations, run) => {
						if (
							Object.entries(context.identity).some(
								([key, value]) => identity[key as keyof typeof identity] !== value,
							)
						)
							throw new Error("Cloud context identity changed before execution");
						const opened = await prefetchedLog.catch((error: unknown) => {
							throw error instanceof CloudRunLogGone
								? tagNativeRuntimeFailure(error, "native-tools", "authority_unavailable")
								: error;
						});
						runWork = opened?.composeContext;
						const folderSearch = this.#folderSearch
							? new CloudFolderSearch({
									socketPath: this.#folderSearch.socketPath,
									folder: folder.client,
									environmentId: identity.environmentId,
								})
							: undefined;
						try {
							const work = cloudWorkerToolFilter(wake);
							toolRun = run;
							const machineGateway =
								this.#machines && machinesAvailable && identity.audienceKind === "company"
									? this.#machines(binding)
									: undefined;
							const surfaceFilePolicy: SurfaceFilePolicy | undefined =
								this.#surfaceFirst && identity.audienceKind === "company"
									? work.isWorker
										? { mode: "worker" }
										: {
												mode: "cofounder",
												allowExplicitMemberDoc: memberExplicitlyRequestedDocument(context, wake),
											}
									: undefined;
							const runTools: CloudNativeTool[] = [
								...[
									...cloudFolderFileTools({
										folder: folder.client,
										operations,
										identity,
										...(surfaceFilePolicy ? { surfaceFilePolicy } : {}),
									}),
									...cloudInterfaceTools({
										folder: folder.client,
										identity,
										timeZone: wake.time.timeZone,
									}),
									...cloudInterfaceWriteTools({ folder: folder.client, operations, identity }),
									...(this.#surfaceFirst
										? []
										: cloudAppTools({ folder: folder.client, operations, identity })),
									...(pictures
										? [cloudPictureTool({ folder: folder.client, operations, identity, pictures })]
										: []),
									...(voice && machineGateway
										? [
												cloudNarrateAppTool({
													binding,
													identity,
													control: this.#paths,
													folder: folder.client,
													operations,
													machines: { gateway: machineGateway, operations },
													voice,
												}),
											]
										: []),
								].filter(work.companyFile),
								...(folderSearch
									? [
											cloudFolderSearchTool({
												search: folderSearch,
												folder: folder.client,
												runId: identity.runId,
											}),
										]
									: []),
								...(this.#companyData
									? cloudDataTools({
											folder: folder.client,
											door: this.#companyData,
											apply: !work.isWorker,
											onDataChanged: async (event, requestSignal) => {
												await this.#paths.call(
													"qorpera_folder_emit_data_change_wakes",
													{
														p_binding: binding,
														p_database: event.database,
														p_event: event.payload,
													},
													requestSignal,
												);
											},
										})
									: []),
								cloudCompanyContextTool(context, binding, this.#paths, () => requestSources),
								...(this.#secretBroker && !work.isWorker
									? cloudSecretTools({
											descriptors: connectorDescriptors,
											binding,
											control: this.#paths,
											operations,
											broker: this.#secretBroker,
										})
									: []),
								...(this.#companyAccounts && !work.isWorker
									? [
											cloudCompanyAccountTool({
												binding,
												identity,
												control: this.#paths,
												operations,
												accounts: this.#companyAccounts,
											}),
										]
									: []),
								...(work.isWorker
									? []
									: [
											cloudCoworkerMessageTool(binding, identity, wakeControl),
											...cloudRoutineTools(
												binding,
												identity,
												dynamicRoutine && wake.routine?.routineKey
													? {
															routineKey: wake.routine.routineKey,
															decisionOwed: () => routineDecisionOwed,
															settled: () => {
																routineDecisionOwed = false;
															},
														}
													: undefined,
												new CloudFolderRoutines({
													folder: folder.client,
													operations,
													identity,
													handle: folder.handle,
													...(wake.kind === "routine" && wake.routine
														? { ownRoutineId: wake.routine.id }
														: {}),
												}),
											),
											...(dynamicRoutine && wake.routine?.routineKey
												? [
														cloudRoutineDecisionTool(binding, identity, {
															decisionOwed: () => routineDecisionOwed,
															decided: () => {
																routineDecisionOwed = false;
															},
															folderDecision: new CloudFolderRoutineDecision({
																folder: folder.client,
																operations,
																identity,
																handle: folder.handle,
																routineKey: wake.routine.routineKey,
																routineId: wake.routine.id,
															}),
														}),
													]
												: []),
											...(this.#surfaceFirst
												? []
												: cloudSidebarTools(binding, identity, {
														folderSidebar: new CloudFolderSidebar({
															folder: folder.client,
															operations,
															identity,
															people: new Map(
																[
																	...(context.agentKind === "cofounder" ? [] : [context.agent]),
																	...context.coworkers,
																].map((agent) => [agent.id, agent.name]),
															),
															peopleComplete: !context.coworkersTruncated,
														}),
													})),
											...(this.#surfaceFirst
												? []
												: [cloudAppGroupsTool({ folder: folder.client, operations, identity })]),
											...cloudReviewRuleTools(binding, identity, this.#paths),
											...cloudGoodWillTools(binding, identity, this.#paths),
											...(context.agentKind === "cofounder" && !this.#surfaceFirst
												? cloudMemberOfferTools(binding, identity, this.#paths)
												: []),
											...(context.agentKind === "cofounder" && identity.audienceKind === "company"
												? [cloudRecordReflectionTool({ folder: folder.client, operations, identity })]
												: []),
											...(context.agentKind === "cofounder" &&
											identity.audienceKind === "company" &&
											!this.#surfaceFirst
												? [
														cloudReadingTool(
															identity,
															new CloudFolderReading({
																folder: folder.client,
																operations,
																identity,
																members: cloudCompanyMembers(binding, this.#paths),
															}),
														),
													]
												: []),
											...cloudEventTools(binding, identity, this.#paths, folder.client),
											...cloudPhoneTools(binding, identity, this.#paths).filter((tool) =>
												tool.name === "place_phone_call" ? phoneTools.place : phoneTools.read,
											),
											...cloudSiteTools({
												binding,
												identity,
												control: this.#paths,
												folder: folder.client,
												...(machineGateway ? { machines: { gateway: machineGateway, operations } } : {}),
											}),
										]),
								...(machineGateway
									? cloudMachineTools({
											binding,
											identity,
											control: this.#paths,
											operations,
											gateway: machineGateway,
											worker: work.isWorker,
											...(this.#codingValues ? { codingValues: this.#codingValues } : {}),
											...(this.#companyAccounts ? { accountFills: true } : {}),
										})
									: []),
								...notebooks
									.tools((files) => cloudMemoryTools(files, identity, agentFolders), operations)
									.filter(
										(tool) =>
											tool.name === "recall_memory" || work.companyFile({ ...tool, name: "company_write" }),
									),
								...notebooks
									.tools((files) => cloudSkillTools(files, identity, agentFolders), operations)
									.filter(
										(tool) =>
											tool.name !== "update_skill" ||
											(identity.audienceKind === "company" &&
												work.companyFile({ ...tool, name: "company_write" })),
									),
								...(identity.audienceKind === "company"
									? [
											...(work.isWorker || this.#surfaceFirst
												? []
												: cloudHiringTools(identity, {
														folderHiring: new CloudFolderHiring({
															folder: folder.client,
															operations,
															identity,
														}),
														folderGroupChats: new CloudFolderGroupChats({
															folder: folder.client,
															operations,
															identity,
														}),
													})),
											...cloudWorkerTools(binding, identity, wake, {
												machines: Boolean(this.#machines) && machinesAvailable,
												claudeRuns: isClaudeRun,
												folderTodos: new CloudFolderTodos({
													folder: folder.client,
													operations,
													identity,
													handle: folder.handle,
												}),
												folderWorkers: new CloudFolderWorkers({
													folder: folder.client,
													operations,
													identity,
													handle: folder.handle,
													...(work.isWorker && typeof wake.payload.outputFolder === "string"
														? { outputFolder: wake.payload.outputFolder }
														: {}),
												}),
											}).map(
												(tool): CloudNativeTool =>
													tool.source === "worker" && tool.name === "report_work"
														? {
																...tool,
																execute: async (value, toolContext) => {
																	const content = await tool.execute(value, toolContext);
																	if (content.completesTurn === true) workerReported = true;
																	return content;
																},
															}
														: tool,
											),
											...(work.isWorker ? [] : cloudCodeTools({ folder: folder.client, identity })),
											...(work.isWorker || !this.#surfaceTools
												? []
												: [
														createCreateSurfaceTool(this.#surfaceTools),
														...(context.agentKind === "cofounder" && this.#surfaceTools.archiveSurface
															? [
																	createArchiveSurfaceTool(binding, {
																		archiveSurface: this.#surfaceTools.archiveSurface,
																	}),
																]
															: []),
														createStartSurfaceSessionTool(
															{
																startSurfaceSession: (sessionRequest, toolContext) =>
																	this.#surfaceTools!.startSurfaceSession(
																		{
																			...sessionRequest,
																			ownerLabel:
																				sessionRequest.ownerLabel ??
																				(context.agentKind === "cofounder"
																					? "Co-Founder"
																					: context.agent.name),
																			...(context.agentKind !== "cofounder"
																				? { callbackAgentId: identity.staffAgentId }
																				: {}),
																			parentRunId: binding.runId,
																		},
																		toolContext,
																	),
															},
															{ takesEntries: toProve?.by === "cofounder" },
														),
														...(toProve && context.agentKind === "cofounder"
															? [createToProveTool({ binding, control: this.#paths })]
															: []),
														...(this.#surfaceTools.steerSurfaceSession
															? [
																	createSteerSurfaceSessionTool({
																		steerSurfaceSession: (steerRequest, toolContext) =>
																			this.#surfaceTools!.steerSurfaceSession!(
																				{
																					...steerRequest,
																					originLabel:
																						steerRequest.originLabel ??
																						(context.agentKind === "cofounder"
																							? "Co-Founder"
																							: context.agent.name),
																				},
																				toolContext,
																			),
																	}),
																]
															: []),
														...(this.#surfaceTools.inspectSurfaceSession
															? [
																	createInspectSurfaceSessionTool({
																		inspectSurfaceSession: (sessionId, toolContext) =>
																			this.#surfaceTools!.inspectSurfaceSession!(
																				sessionId,
																				toolContext,
																			),
																	}),
																]
															: []),
														...(this.#surfaceTools.cancelSurfaceSessionTurn
															? [
																	createCancelSurfaceSessionTurnTool({
																		cancelSurfaceSessionTurn: (cancelRequest, toolContext) =>
																			this.#surfaceTools!.cancelSurfaceSessionTurn!(
																				cancelRequest,
																				toolContext,
																			),
																	}),
																]
															: []),
														...(this.#surfaceTools.configureSurfaceRuntime
															? [
																	createConfigureSurfaceRuntimeTool({
																		port: {
																			configureSurfaceRuntime: (runtimeRequest, toolContext) =>
																				this.#surfaceTools!.configureSurfaceRuntime!(
																					runtimeRequest,
																					toolContext,
																				),
																		},
																	}),
																]
															: []),
														...(this.#surfaceTools.manageAutomation
															? [
																	createManageSurfaceAutomationTool(identity.companyId, {
																		manageAutomation: (companyId, automationRequest, toolContext) =>
																			this.#surfaceTools!.manageAutomation!(
																				companyId,
																				automationRequest,
																				toolContext,
																			),
																	}),
																]
															: []),
														...cloudMissionTools({
															binding,
															companyId: identity.companyId,
															control: this.#paths,
															agentId: identity.staffAgentId,
															agentLabel:
																context.agentKind === "cofounder" ? "Co-Founder" : context.agent.name,
														}),
													]),
										]
									: []),
								...(identity.sessionId && wake.policy.final !== "forbidden" ? [send] : []),
								...(identity.sessionId &&
								wake.policy.final !== "forbidden" &&
								(wake.kind !== "room" || cloudWakeIsOwnThread(wake)) &&
								!work.isWorker
									? [ask]
									: []),
								...(proposals ? proposals.tools(operations) : []),
							];
							if (reviewing) {
								const readOnly = new Set([
									"company_read",
									"company_list",
									"company_search",
									"read_skill",
									"read_context",
									"swarm_read_board",
								]);
								const evidence = runTools.filter((tool) => readOnly.has(tool.name));
								runTools.splice(
									0,
									runTools.length,
									...evidence,
									...cloudSurfaceReviewTools({
										wake,
										binding,
										control: this.#paths,
										onVerdict: () => {
											reviewSettled = true;
										},
										onHandback: async ({
											sessionId,
											surfaceSlug,
											feedback,
											fixNumber,
											signal: reviewSignal,
										}) => {
											await persistSurfacePlaybookLesson({
												folder: folder.client,
												operations,
												authorize: (requestSignal) => gateway.assertReadableContext(requestSignal),
												surfaceSlug,
												lesson: {
													sourceKind: "verification_failure",
													category: "critic",
													summary: feedback,
												},
												operationKey: `surface-lesson:${sessionId}:${binding.runId}:${fixNumber}`,
												signal: reviewSignal,
											});
										},
									}),
								);
							}
							if (!reviewing && !work.isWorker && !isClaudeRun) {
								const readOnlyNames = new Set([
									"company_read",
									"company_list",
									"company_search",
									"data_describe",
									"data_query",
									"recall_memory",
									"read_skill",
								]);
								const readOnlyTools = runTools.filter((t) => readOnlyNames.has(t.name));
								runSubagentManager = new CloudSubagentManager({
									executor: createCloudSubagentExecutor({
										companyId: identity.companyId,
										runId: binding.runId,
										identity,
										assertActive: (checkSignal) => gateway.assertReadableContext(checkSignal),
										recordContextView: (frame, outputs, requestSignal) =>
											gateway.recordContextView(frame, outputs, requestSignal),
										toolsForSubagent: (subInput) => [
											...readOnlyTools,
											...(subInput.manager
												? createCloudSubagentTools(subInput.manager, {
														depth: subInput.depth,
														allowEditor: false,
													})
												: []),
										],
										...(geminiSession ?? { codex }),
										observability,
									}),
									signal: run.signal,
									observability,
								});
								runTools.push(...createCloudSubagentTools(runSubagentManager, { allowEditor: false }));
							}
							const offered = (isClaudeRun ? claudeRunToolsOnDemand : cloudToolsOnDemand)(
								runTools,
								work.isWorker ? "worker" : context.agentKind === "cofounder" ? "cofounder" : "employee",
							);
							offeredTools = new Set(offered.tools.map((tool) => tool.name));
							return {
								tools: offered.tools,
								deferred: offered.deferred,
								assertContext: (requestSignal, timeoutMs) =>
									gateway.assertReadableContext(requestSignal, timeoutMs),
								checkRun: (requestSignal, timeoutMs) => gateway.checkRun(requestSignal, timeoutMs),
								recordContextView: (frame, outputs, requestSignal) =>
									gateway.recordContextView(frame, outputs, requestSignal),
								fenceContextView: (frame, outputs, requestSignal) =>
									gateway.fenceContextView(frame, outputs, requestSignal),
								...(folderSearch
									? {
											close: async () => {
												folderSearch.close();
											},
										}
									: {}),
								...(opened?.log ? { runLog: { log: opened.log, lines: opened.lines } } : {}),
							};
						} catch (error) {
							folderSearch?.close();
							throw error;
						}
					},
				});
				observability.telemetry.update({ toolCalls: result.toolCalls, ttftMs: result.ttftMs ?? null });
				if (reviewing && !reviewSettled) throw new Error("Independent review ended without a verdict");
				if (result.usageSignal && !isGeminiRun)
					await this.#recordUsageSignalKind(binding, result.usageSignal, limitResetsAt);
				stage = "public-completion";
				const delivery = await mouth.finish(wake.policy.final === "required");
				if (!isGeminiRun && !isClaudeRun)
					this.#rememberSpareEffort(identityRoot, {
						reasoningEffort: context.identity.reasoningEffort,
						serviceTier,
						home: Boolean(home && this.#homeChannel),
					});
				return { providerSessionId: result.providerSessionId, delivery };
			} finally {
				if (runSubagentManager) observability.telemetry.update(runSubagentManager.telemetry);
				runSubagentManager?.dispose();
				await endClaudeUsage?.();
				await pictureLane?.close();
				await mouth.close();
			}
		} catch (error) {
			observability.telemetry.update({
				outcome: signal.aborted ? "cancelled" : "failed",
				errorCode: cloudRuntimeErrorCategory(error, signal),
			});
			composition.finish("failed", { errorCategory: cloudRuntimeErrorCategory(error, signal) });
			if (isGeminiRun) {
				if (error instanceof GeminiCapReachedError) {
					await this.#recordGeminiCapReached(binding);
				} else {
					const geminiError = geminiProviderErrorCode(error);
					if (geminiError) await this.#recordGeminiKeyError(binding, geminiError);
				}
			} else {
				await this.#recordUsageSignal(binding, error, limitResetsAt);
			}
			throw tagNativeRuntimeFailure(error, stage, cloudRuntimeErrorCategory(error, signal));
		} finally {
			if (!prefetchedRunAdopted) {
				prefetchAbort?.abort();
				prefetchedRunHandle?.close();
			}
			await presence?.close().catch(() => undefined);
			await Promise.all([
				observability.close(),
				telemetryReady
					? recordCloudRunTelemetrySummary({
							call: (method, args, reqSignal) => this.#paths.call(method, args, reqSignal),
							binding,
							summary: observability.telemetry.summary(),
						})
					: undefined,
			]);
		}
	}

	async #lightAsk(
		identityRoot: string,
		signal: AbortSignal,
		run: {
			binding: CloudNativeToolBinding;
			identity: CloudNativeToolIdentity;
			wake: CloudWakeEnvelope;
			observability: CloudRuntimeObservability;
			serviceTier: CloudRuntimeServiceTier;
		},
	): Promise<{ providerSessionId: string; delivery: { messageCount: number; finalMessageId: string | null } }> {
		const { binding, identity, wake, observability, serviceTier } = run;
		const gateway = new CloudCompanyPathGateway({ binding, identity, control: this.#paths });
		const call = composeCloudLightAsk(wake.payload.kind, wake.payload.input);
		const expiresAt = typeof wake.payload.expiresAt === "string" ? Date.parse(wake.payload.expiresAt) : Number.NaN;
		const question = call ? `${call.instructions}\n${call.text}` : "A light ask this runtime does not answer.";
		const contextSha256 = createHash("sha256").update(question).digest("hex");
		const contextBytes = Buffer.byteLength(question);
		let admitted: NativeExecutionAdmission | undefined;
		let usageSignal: NativeProviderUsageSignal | undefined;
		let toolRun: CloudNativeToolRun | undefined;
		const result = await runCloudNativeRunToolSession({
			observability,
			binding,
			serviceTier,
			controlPlane: this.#control,
			beginExecution: async (specification, requestSignal) => {
				admitted = await this.#admitExecution(binding, identity, specification, requestSignal);
			},
			tools: (_identity, _operations, opened) => {
				toolRun = opened;
				return {
					tools: [],
					assertContext: (requestSignal, timeoutMs) => gateway.assertReadableContext(requestSignal, timeoutMs),
					checkRun: (requestSignal, timeoutMs) => gateway.checkRun(requestSignal, timeoutMs),
					recordContextView: (frame, outputs, requestSignal) =>
						gateway.recordContextView(frame, outputs, requestSignal),
					fenceContextView: (frame, outputs, requestSignal) =>
						gateway.fenceContextView(frame, outputs, requestSignal),
				};
			},
			light: async (ask, lightSignal) => {
				await this.#bindExecutionContext(binding, admitted, contextSha256, contextBytes, lightSignal);
				let answer: string | null = null;
				if (call && Number.isFinite(expiresAt) && expiresAt > Date.now()) {
					try {
						answer = call.answer(await ask(call.instructions, call.text, lightSignal));
					} catch (error) {
						if (lightSignal.aborted) throw error;
						if (error instanceof MemoryCompactStop) {
							if (error.reason === "usage-limit") usageSignal = "usage_limit";
							else if (error.reason === "rate-limit") usageSignal = "rate_limited";
						}
					}
				}
				await cloudRunRowWrite(
					toolRun,
					(requestSignal) =>
						this.#paths.call(
							"qorpera_native_light_ask_answer",
							{ p_binding: binding, p_answer: answer },
							requestSignal,
						),
					lightSignal,
				);
			},
			command: this.#command,
			binarySha256: this.#sha256,
			identityRoot,
			...(this.#spareEfforts.has(identityRoot) ? { reusedIdentityRoot: true } : {}),
			isolation: this.#isolation,
			...(this.#chatGptPlanAuth ? { chatGptPlanAuth: this.#chatGptPlanAuth } : {}),
			signal,
			timeoutMs: this.#timeoutMs,
		});
		if (usageSignal) await this.#recordUsageSignalKind(binding, usageSignal);
		this.#rememberSpareEffort(identityRoot, {
			reasoningEffort: identity.reasoningEffort,
			serviceTier,
			home: false,
		});
		return { providerSessionId: result.providerSessionId, delivery: { messageCount: 0, finalMessageId: null } };
	}

	#studioNarratePort(
		binding: CloudNativeToolBinding,
		folderClient: CloudCompanyFolderClient,
		signal: AbortSignal,
		existingGeminiApiKey?: string,
		studioVoice?: CloudVoiceChannel,
	) {
		let cachedVoiceKey: Promise<string> | null = null;
		let voiceCapReached: { readonly monthlyCapCents: number | null; readonly monthSpendMicrodollars: number } | null =
			null;
		const openVoiceApiKey = async (): Promise<string> => {
			if (voiceCapReached) {
				throw new GeminiCapReachedError(
					voiceCapReached.monthlyCapCents ?? 0,
					voiceCapReached.monthSpendMicrodollars,
				);
			}
			if (existingGeminiApiKey) return existingGeminiApiKey;
			if (!cachedVoiceKey) {
				const geminiKeys = this.#geminiKeys;
				if (!geminiKeys) throw new GeminiKeyRevokedError();
				cachedVoiceKey = openGeminiKeyForRun(
					geminiKeys,
					{
						leaseId: binding.leaseId,
						runId: binding.runId,
						jobId: binding.jobId,
						runnerId: binding.runnerId,
						assignmentId: binding.assignmentId,
						credentialCapsuleId: binding.credentialCapsuleId,
						computeIdentityId: binding.computeIdentityId,
					},
					signal,
				).then(
					(opened) => {
						if (opened.state === "refused") {
							cachedVoiceKey = null;
							if (opened.reason === "CAP_REACHED") {
								voiceCapReached = {
									monthlyCapCents: opened.monthlyCapCents,
									monthSpendMicrodollars: opened.monthSpendMicrodollars,
								};
								throw new GeminiCapReachedError(opened.monthlyCapCents, opened.monthSpendMicrodollars);
							}
							throw new GeminiKeyRevokedError();
						}
						return opened.apiKey;
					},
					(error) => {
						cachedVoiceKey = null;
						if (signal.aborted) throw error;
						if (error instanceof Error && /refused the Gemini key/i.test(error.message)) {
							throw new GeminiKeyRevokedError();
						}
						throw error;
					},
				);
			}
			return cachedVoiceKey;
		};
		return {
			stageBytes: async (bytes: Uint8Array, mediaType: string, reqSignal: AbortSignal) => {
				const ref = await folderClient.stageBytes(bytes, mediaType, reqSignal);
				return {
					manifestSha256: ref.manifestSha256,
					fileSha256: ref.fileSha256,
					bytes: ref.bytes,
					mediaType: ref.mediaType,
				};
			},
			synthesizeGemini: async ({
				model,
				voiceName: ttsVoice,
				text,
				signal: reqSignal,
			}: {
				readonly model: Parameters<typeof synthesizeGeminiSpeech>[0]["model"];
				readonly voiceName: Parameters<typeof synthesizeGeminiSpeech>[0]["voiceName"];
				readonly text: string;
				readonly signal: AbortSignal;
			}) => {
				if (voiceCapReached) {
					throw new GeminiCapReachedError(
						voiceCapReached.monthlyCapCents ?? 0,
						voiceCapReached.monthSpendMicrodollars,
					);
				}
				const apiKey = await openVoiceApiKey();
				reqSignal.throwIfAborted();
				let speech: Awaited<ReturnType<typeof synthesizeGeminiSpeech>>;
				try {
					speech = await synthesizeGeminiSpeech({
						apiKey,
						model,
						voiceName: ttsVoice,
						text,
						...(this.#geminiApiBaseUrl ? { apiBaseUrl: this.#geminiApiBaseUrl } : {}),
						...(this.#geminiAllowLoopback ? { allowLoopback: true } : {}),
						...(this.#geminiFetch ? { fetcher: this.#geminiFetch } : {}),
						signal: reqSignal,
					});
				} catch (error) {
					if (error instanceof GeminiProviderError && error.code === "key_rejected") {
						throw new GeminiKeyRevokedError();
					}
					throw error;
				}
				const recorded = (await this.#paths.call(
					"qorpera_record_gemini_voice_usage",
					{ p_binding: binding, p_model: model, p_usage: speech.usage },
					signal,
				)) as {
					monthSpendMicrodollars?: unknown;
					monthlyCapCents?: unknown;
					capReached?: unknown;
				} | null;
				if (recorded?.capReached === true) {
					voiceCapReached = {
						monthlyCapCents: typeof recorded.monthlyCapCents === "number" ? recorded.monthlyCapCents : null,
						monthSpendMicrodollars:
							typeof recorded.monthSpendMicrodollars === "number" ? recorded.monthSpendMicrodollars : 0,
					};
				}
				return speech;
			},
			...(studioVoice ? { voiceChannel: studioVoice } : {}),
		};
	}

	async #loadCompanyInterfacesContext(
		binding: CloudNativeToolBinding,
		getFolder: () => CloudCompanyFolderClient,
		signal: AbortSignal,
	): Promise<CompanyInterfacesContext | null> {
		const read = async (method: "qorpera_native_list_company_interfaces" | "qorpera_list_agent_event_hooks") => {
			try {
				return await this.#paths.call(method, { p_binding: binding }, signal);
			} catch (error) {
				if (signal.aborted) throw error;
				return null;
			}
		};
		const [context, hooks] = await Promise.all([
			read("qorpera_native_list_company_interfaces").then((raw) =>
				loadCompanyInterfacesContext(raw, getFolder, signal),
			),
			read("qorpera_list_agent_event_hooks"),
		]);
		return context && { ...context, mailboxes: parseCompanyMailboxes(hooks) };
	}

	async #loadSurfaceCodingBinding(
		binding: CloudNativeToolBinding,
		context: CloudNativeCompanyContext,
		payload: Record<string, unknown>,
		getFolder: () => CloudCompanyFolderClient,
		signal: AbortSignal,
		studioVoice?: CloudVoiceChannel,
	): Promise<SurfaceCodingTurnBinding | undefined> {
		const identity = context.identity;
		const rawSurface = payload.surfaceSession;
		if (!rawSurface || typeof rawSurface !== "object" || Array.isArray(rawSurface)) return undefined;
		const surfaceRef = rawSurface as Record<string, unknown>;
		const sessionId = String(surfaceRef.sessionId);
		const surfaceSlug = String(surfaceRef.surfaceSlug);
		const leaseToken = String(surfaceRef.leaseToken);
		const sessionTurnRaw = (await this.#paths.call(
			"qorpera_native_surface_read_session_turn",
			{
				p_profile_id: identity.companyId,
				p_session_id: sessionId,
				p_lease_token: leaseToken,
			},
			signal,
		)) as Record<string, unknown> | null;
		if (!sessionTurnRaw || typeof sessionTurnRaw !== "object" || typeof sessionTurnRaw.prompt !== "string") {
			throw new Error("Surface coding turn payload could not be loaded");
		}
		const parsedTurn = parseSurfaceSessionTurnPayload(sessionTurnRaw, surfaceSlug);
		const toProveTurn = parseToProveTurn(sessionTurnRaw.toProve);
		const liveAddresses = parseLiveAddresses(sessionTurnRaw.liveAddresses);
		const {
			surfaceTitle,
			conflictPaths,
			productFolderRoots,
			conflictDetails,
			openChanges,
			resolvedChanges,
			claimedPaths,
			siblingSessions,
			missionId,
			surfaceLessons,
			previewContext,
			sessionOpenChanges,
			replyChangeId,
			chainMode,
			omittedBaseChanges,
			surfaceArchetype,
			openLayoutOps,
			mainSha,
			branchHeadSha,
			voiceModel,
			voiceName,
			imageModel,
			openScenesOps,
		} = parsedTurn;
		const rawSourceKind = sessionTurnRaw.sourceKind ?? surfaceRef.sourceKind;
		const sourceKind: SurfaceSourceKind =
			rawSourceKind === "folder" || rawSourceKind === "native_ops" || rawSourceKind === "code_repo"
				? rawSourceKind
				: typeof sessionTurnRaw.repositoryKey === "string" && sessionTurnRaw.repositoryKey.trim()
					? "code_repo"
					: sessionTurnRaw.surfaceArchetype === "ops"
						? "native_ops"
						: "folder";
		const folderClient = getFolder();
		const readOptionalText = async (path: string): Promise<string | null> => {
			try {
				const found = await folderClient.readText(path, 16_384, signal);
				const text = found?.text.trim();
				return text ? text : null;
			} catch (error) {
				if (signal.aborted) throw error;
				return null;
			}
		};
		// WHY: loadSurfaceSharedAssets already reads brief.md, voice.md, and tokens.json; derive identityContext instead of reading them twice.
		const [briefMarkdown, sharedSnapshot, memberImages, institutionalMemory] = await Promise.all([
			readOptionalText(`QorperaOS/surfaces/${surfaceSlug}/brief.md`),
			loadSurfaceSharedAssets(folderClient, signal, productFolderRoots).catch((error) => {
				if (signal.aborted) throw error;
				return null;
			}),
			this.#surfaceMemberImages(identity.companyId, sessionId, leaseToken, signal),
			loadSurfaceInstitutionalMemory(folderClient, surfaceSlug, signal),
		]);
		const identityContext =
			surfaceSlug !== "identity" &&
			sharedSnapshot &&
			(sharedSnapshot.briefMarkdown || sharedSnapshot.voiceSummary || sharedSnapshot.tokensJson)
				? {
						briefMarkdown: sharedSnapshot.briefMarkdown,
						voiceSummary: sharedSnapshot.voiceSummary,
						tokensJson: sharedSnapshot.tokensJson,
					}
				: null;
		const stagedNotePaths = new Set<string>();
		const surfaceTools = createControlPlaneSurfaceToolsPort(this.#paths, {
			leaseToken,
			deferSessionCompletion: true,
			onNotePaths: (paths) => {
				for (const path of paths) stagedNotePaths.add(path);
			},
		});
		const pointToChangeTarget = extractPointToChangeTarget(sessionTurnRaw.originRef ?? null);
		const agentFolders = cloudAgentFolderPlace(context);
		const notebooks = new CloudFolderNotebooks({
			folder: folderClient,
			runId: binding.runId,
			agentFolder: cloudAgentFolder(identity.companyId, identity.staffAgentId, agentFolders),
		});
		const narratePort =
			sourceKind === "folder"
				? this.#studioNarratePort(binding, folderClient, signal, undefined, studioVoice)
				: undefined;
		return {
			sessionId,
			...(typeof sessionTurnRaw.surfaceId === "string" ? { surfaceId: sessionTurnRaw.surfaceId } : {}),
			surfaceSlug,
			surfaceTitle,
			sourceKind,
			...(typeof sessionTurnRaw.surfaceKind === "string" ? { surfaceKind: sessionTurnRaw.surfaceKind } : {}),
			...(typeof sessionTurnRaw.surfaceIcon === "string" ? { surfaceIcon: sessionTurnRaw.surfaceIcon } : {}),
			...(typeof sessionTurnRaw.surfaceIsGlobal === "boolean"
				? { surfaceIsGlobal: sessionTurnRaw.surfaceIsGlobal }
				: {}),
			...(surfaceArchetype ? { surfaceArchetype } : {}),
			...(openLayoutOps ? { openLayoutOps } : {}),
			...(openScenesOps.length > 0 ? { openScenesOps } : {}),
			...(previewContext.previewReconciliations.length > 0
				? { previewReconciliations: previewContext.previewReconciliations }
				: {}),
			isInternalReconciliation: sessionTurnRaw.isInternal === true && sessionTurnRaw.state === "reconciling",
			briefMarkdown:
				briefMarkdown ?? (typeof sessionTurnRaw.briefSummary === "string" ? sessionTurnRaw.briefSummary : null),
			fullPrompt: sessionTurnRaw.prompt,
			...(sessionTurnRaw.reviewPolicy === "checks_only" || sessionTurnRaw.reviewPolicy === "critic"
				? { reviewPolicy: sessionTurnRaw.reviewPolicy }
				: {}),
			wholeTurnInput: parseSurfaceWholeTurnInput(sessionTurnRaw.turnInput),
			repositoryKey: typeof sessionTurnRaw.repositoryKey === "string" ? sessionTurnRaw.repositoryKey : null,
			...(typeof sessionTurnRaw.repositorySubpath === "string"
				? { repositorySubpath: sessionTurnRaw.repositorySubpath }
				: {}),
			...(typeof sessionTurnRaw.defaultBranch === "string" ? { defaultBranch: sessionTurnRaw.defaultBranch } : {}),
			folderRoot: typeof sessionTurnRaw.folderRoot === "string" ? sessionTurnRaw.folderRoot : null,
			explorationVariantLabel:
				typeof sessionTurnRaw.explorationVariantLabel === "string" ? sessionTurnRaw.explorationVariantLabel : null,
			identityContext,
			sharedAssets: sharedSnapshot,
			pointToChangeTarget,
			conflictPaths,
			conflictDetails,
			previewBaseChanges: previewContext.previewBaseChanges,
			...(sessionOpenChanges.length > 0 ? { sessionOpenChanges } : {}),
			...(replyChangeId ? { replyChangeId } : {}),
			chainMode,
			omittedBaseChanges,
			mainSha,
			branchHeadSha,
			openChanges,
			resolvedChanges,
			...(claimedPaths.length > 0 ? { claimedPaths } : {}),
			...(siblingSessions.length > 0 ? { siblingSessions } : {}),
			...(missionId ? { missionId } : {}),
			...(toProveTurn ? { toProve: toProveTurn } : {}),
			...(liveAddresses.length ? { liveAddresses } : {}),
			...(sessionTurnRaw.liveMayStayUntried === true ? { liveMayStayUntried: true } : {}),
			...(toProveTurn && "verdict" in toProveTurn && toProveTurn.verdict
				? {
						writeVerdict: async (verdict: SentenceVerdict, writeSignal: AbortSignal) => {
							await this.#paths.call(
								"qorpera_native_to_prove_verdict",
								{
									p_profile_id: identity.companyId,
									p_session_id: sessionId,
									p_lease_token: leaseToken,
									p_verdict: verdict as unknown as JsonValue,
								},
								writeSignal,
							);
						},
					}
				: {}),
			...(toProveTurn?.kind === "write"
				? {
						writeOwnSentence: async (says: string, shownWhen: string, writeSignal: AbortSignal) => {
							await this.#paths.call(
								"qorpera_native_to_prove_own",
								{
									p_profile_id: identity.companyId,
									p_session_id: sessionId,
									p_lease_token: leaseToken,
									p_says: says,
									p_shown_when: shownWhen,
								},
								writeSignal,
							);
						},
					}
				: {}),
			...(typeof sessionTurnRaw.appliesDirectly === "boolean"
				? { appliesDirectly: sessionTurnRaw.appliesDirectly }
				: {}),
			...(surfaceLessons.length > 0 ? { surfaceLessons } : {}),
			...(institutionalMemory.playbookMarkdown
				? { surfacePlaybookMarkdown: institutionalMemory.playbookMarkdown }
				: {}),
			...(institutionalMemory.companySkills.length > 0 ? { companySkills: institutionalMemory.companySkills } : {}),
			...(voiceModel ? { voiceModel } : {}),
			...(voiceName ? { voiceName } : {}),
			...(imageModel ? { imageModel } : {}),
			recordChange: surfaceTools.recordChange,
			publishArtifact: surfaceTools.publishArtifact,
			reportProgress: surfaceTools.reportProgress,
			...(sourceKind === "code_repo" ? { configureSurfaceRuntime: surfaceTools.configureSurfaceRuntime } : {}),
			stageSurfacePatch: surfaceTools.stageSurfacePatch,
			stageSurfaceOpsAction: surfaceTools.stageSurfaceOpsAction,
			...(narratePort ? { narrateExplainer: narratePort, stageBytes: narratePort.stageBytes } : {}),
			...(sourceKind === "folder"
				? {
						readSkillTools: (operations: CloudNativeToolOperations, runIdentity: CloudNativeToolIdentity) =>
							notebooks.tools((files) => cloudReadOnlySkillTools(files, runIdentity, agentFolders), operations),
						getStagedNotePaths: () => [...stagedNotePaths],
					}
				: {}),
			memberImages,
			viewAttachment: (image, readSignal) => readSurfaceMemberImage(folderClient, image, readSignal),
		};
	}

	async #surfaceMemberImages(
		companyId: string,
		sessionId: string,
		leaseToken: string,
		signal: AbortSignal,
	): Promise<SurfaceMemberImage[]> {
		return parseNativeSurfaceSessionImages(
			await this.#paths.call(
				"qorpera_native_surface_session_images",
				{ p_profile_id: companyId, p_session_id: sessionId, p_lease_token: leaseToken },
				signal,
			),
			sessionId,
		);
	}

	async #surfaceSessionTurn(
		identityRoot: string,
		signal: AbortSignal,
		input: {
			binding: CloudNativeToolBinding;
			context: CloudNativeCompanyContext;
			wake: CloudWakeEnvelope;
			observability: CloudRuntimeObservability;
			serviceTier: CloudRuntimeServiceTier;
		},
	): Promise<{ providerSessionId: string; delivery: { messageCount: number; finalMessageId: string | null } }> {
		const { binding, context, wake, observability, serviceTier } = input;
		const identity = context.identity;
		const payload = wake.payload as Record<string, unknown>;
		const sessionId = String(payload.surfaceSessionId);
		const surfaceId = String(payload.surfaceId);
		const surfaceSlug = String(payload.surfaceSlug);
		const sourceKind = payload.sourceKind as SurfaceSourceKind;
		const leaseToken = String(payload.leaseToken);
		// WHY: Read the full prompt, briefSummary, originRef, and conflictPaths via native host call so wake payloads remain well under Postgres's 8192-byte check.
		// WHY: Start member-images and vault Gemini key fetches concurrently since both depend only on wake/binding fields.
		const memberImagesRequest = this.#surfaceMemberImages(identity.companyId, sessionId, leaseToken, signal);
		memberImagesRequest.catch(() => undefined);
		const geminiKeyRequest = this.#startGeminiKeyRequest(binding, context.gemini, signal);
		const sessionTurnRaw = (await this.#paths.call(
			"qorpera_native_surface_read_session_turn",
			{
				p_profile_id: identity.companyId,
				p_session_id: sessionId,
				p_lease_token: leaseToken,
			},
			signal,
		)) as Record<string, unknown> | null;
		if (!sessionTurnRaw || typeof sessionTurnRaw !== "object" || typeof sessionTurnRaw.prompt !== "string") {
			throw new Error("Surface session turn payload could not be loaded");
		}
		const {
			surfaceTitle,
			conflictPaths,
			productFolderRoots,
			conflictDetails,
			openChanges,
			resolvedChanges,
			claimedPaths,
			siblingSessions,
			missionId,
			surfaceLessons,
			previewContext,
			sessionOpenChanges,
			replyChangeId,
			chainMode,
			omittedBaseChanges,
			surfaceArchetype,
			openLayoutOps,
			mainSha,
			branchHeadSha,
			voiceModel,
			voiceName,
			openScenesOps,
		} = parseSurfaceSessionTurnPayload(sessionTurnRaw, surfaceSlug);
		const imageModel: CloudRuntimeImageModel | undefined = isCloudRuntimeImageModel(sessionTurnRaw.imageModel)
			? sessionTurnRaw.imageModel
			: context.imageModel;
		const folderClient = new CloudCompanyFolderClient({
			binding,
			identity,
			control: this.#paths,
			bytes: this.#folderBytes(binding, identity),
			...(this.#eventHooks ? { signedHooks: this.#eventHooks } : {}),
		});
		const [memberImagesResolved, institutionalMemory] = await Promise.all([
			memberImagesRequest,
			loadSurfaceInstitutionalMemory(folderClient, surfaceSlug, signal),
		]);
		const memberImagesSection = surfaceMemberImagesSection(memberImagesResolved, "company_read");
		const turnInput: SurfaceSessionTurnInput = {
			sessionId,
			surfaceId,
			companyId: identity.companyId,
			surfaceSlug,
			surfaceTitle,
			...(typeof sessionTurnRaw.surfaceKind === "string" ? { surfaceKind: sessionTurnRaw.surfaceKind } : {}),
			...(typeof sessionTurnRaw.surfaceIcon === "string" ? { surfaceIcon: sessionTurnRaw.surfaceIcon } : {}),
			...(typeof sessionTurnRaw.surfaceIsGlobal === "boolean"
				? { surfaceIsGlobal: sessionTurnRaw.surfaceIsGlobal }
				: {}),
			...(surfaceArchetype ? { surfaceArchetype } : {}),
			...(openLayoutOps ? { openLayoutOps } : {}),
			sourceKind,
			prompt: sessionTurnRaw.prompt,
			state: sessionTurnRaw.state === "reconciling" ? "reconciling" : "queued",
			...(sessionTurnRaw.isInternal === true ? { isInternal: true } : {}),
			repositoryKey: typeof sessionTurnRaw.repositoryKey === "string" ? sessionTurnRaw.repositoryKey : null,
			...(typeof sessionTurnRaw.repositorySubpath === "string"
				? { repositorySubpath: sessionTurnRaw.repositorySubpath }
				: {}),
			...(typeof sessionTurnRaw.defaultBranch === "string" ? { defaultBranch: sessionTurnRaw.defaultBranch } : {}),
			folderRoot: typeof sessionTurnRaw.folderRoot === "string" ? sessionTurnRaw.folderRoot : null,
			...(productFolderRoots.length > 0 ? { productFolderRoots } : {}),
			briefSummary: typeof sessionTurnRaw.briefSummary === "string" ? sessionTurnRaw.briefSummary : null,
			explorationVariantLabel:
				typeof sessionTurnRaw.explorationVariantLabel === "string" ? sessionTurnRaw.explorationVariantLabel : null,
			originKind:
				typeof sessionTurnRaw.originKind === "string" ? sessionTurnRaw.originKind : String(payload.originKind),
			...(typeof sessionTurnRaw.memberInitiated === "boolean"
				? { memberInitiated: sessionTurnRaw.memberInitiated }
				: {}),
			originRef: sessionTurnRaw.originRef ?? null,
			...(conflictPaths.length > 0 ? { conflictPaths } : {}),
			...(conflictDetails.length > 0 ? { conflictDetails } : {}),
			...(previewContext.previewBaseChanges.length > 0
				? { previewBaseChanges: previewContext.previewBaseChanges }
				: {}),
			...(previewContext.previewReconciliations.length > 0
				? { previewReconciliations: previewContext.previewReconciliations }
				: {}),
			...(sessionOpenChanges.length > 0 ? { sessionOpenChanges } : {}),
			...(replyChangeId ? { replyChangeId } : {}),
			...(chainMode ? { chainMode: true } : {}),
			...(omittedBaseChanges.length > 0 ? { omittedBaseChanges } : {}),
			...(mainSha ? { mainSha } : {}),
			...(branchHeadSha ? { branchHeadSha } : {}),
			...(openChanges.length > 0 ? { openChanges } : {}),
			...(resolvedChanges.length > 0 ? { resolvedChanges } : {}),
			...(claimedPaths.length > 0 ? { claimedPaths } : {}),
			...(siblingSessions.length > 0 ? { siblingSessions } : {}),
			...(missionId ? { missionId } : {}),
			...(typeof sessionTurnRaw.appliesDirectly === "boolean"
				? { appliesDirectly: sessionTurnRaw.appliesDirectly }
				: {}),
			...(surfaceLessons.length > 0 ? { surfaceLessons } : {}),
			...(institutionalMemory.playbookMarkdown
				? { surfacePlaybookMarkdown: institutionalMemory.playbookMarkdown }
				: {}),
			...(institutionalMemory.companySkills.length > 0 ? { companySkills: institutionalMemory.companySkills } : {}),
			...(voiceModel ? { voiceModel } : {}),
			...(voiceName ? { voiceName } : {}),
			...(imageModel ? { imageModel } : {}),
			...(openScenesOps.length > 0 ? { openScenesOps } : {}),
			leaseToken,
		};
		const companyInterfacesRequest = this.#loadCompanyInterfacesContext(binding, () => folderClient, signal);
		companyInterfacesRequest.catch(() => undefined);
		const stagedNotePaths = new Set<string>();
		const surfaceTools = createControlPlaneSurfaceToolsPort(this.#paths, {
			leaseToken,
			deferSessionCompletion: true,
			onNotePaths: (paths) => {
				for (const path of paths) stagedNotePaths.add(path);
			},
		});
		const completionPort = createControlPlaneSessionCompletionPort(this.#paths, identity.companyId);
		const leaseRenewalPort = createControlPlaneSessionLeaseRenewalPort(this.#paths, identity.companyId);
		const gateway = new CloudCompanyPathGateway({ binding, identity, control: this.#paths });
		const agentFolders = cloudAgentFolderPlace(context);
		const notebooks = new CloudFolderNotebooks({
			folder: folderClient,
			runId: binding.runId,
			agentFolder: cloudAgentFolder(identity.companyId, identity.staffAgentId, agentFolders),
		});
		const isGeminiRun = context.gemini !== undefined;
		const geminiSession = await this.#createGeminiSessionOptions(binding, context.gemini, geminiKeyRequest);
		const codex: CloudCodexSubagentChannel = {};

		const studioVoice =
			!isGeminiRun && !(await hasChatGptPlanDirectory(identityRoot)) ? new CloudVoiceChannel() : undefined;
		let studioPictureLane: ResolvedRunPictureLane | undefined;
		let surfaceFolderSearch: CloudFolderSearch | undefined;
		let surfaceSubagentManager: CloudSubagentManager | undefined;
		let lastProviderSessionId = `surface-session:${sessionId}`;
		let lastToolCalls = 0;
		let lastTtftMs: number | undefined;
		const turnStartedAt = performance.now();
		let turnResult: Awaited<ReturnType<typeof runSurfaceSessionTurn>>;
		try {
			studioPictureLane =
				sourceKind === "folder" && !(turnInput.isInternal === true && turnInput.state === "reconciling")
					? await this.#pictureLane({
							binding,
							identity,
							identityRoot,
							preferredModel: imageModel,
							usesPrimaryCodexSession: !isGeminiRun,
							...(geminiSession ? { existingGeminiApiKey: geminiSession.apiKey } : {}),
							geminiFallbackAllowed: isGeminiRun,
							signal,
						})
					: undefined;
			const runModelTurn = async (spec: {
				instructions: string;
				turnBrief: string;
				prompt: string;
				isInternal?: boolean;
				memberInitiated?: boolean;
				buildTools: (
					runIdentity: CloudNativeToolIdentity,
					operations: CloudNativeToolOperations,
				) => CloudNativeTool[];
				turnSignal: AbortSignal;
			}): Promise<SurfaceSessionTurnExecutionOutcome> => {
				let captured: SurfaceSessionTurnExecutionOutcome | null = null;
				const surfaceReplyTool: CloudNativeTool = {
					name: "surface_reply",
					source: "runtime",
					description:
						"Complete this Surface session turn and deliver a concise founder-facing reply summarizing what you staged or verified.",
					inputSchema: {
						type: "object",
						additionalProperties: false,
						required: ["replyText"],
						properties: {
							replyText: { type: "string", minLength: 1, maxLength: 4000 },
							notePaths: { type: "array", items: { type: "string" }, maxItems: 12 },
							branchHeadSha: { type: "string", pattern: "^[0-9a-f]{40}$" },
						},
					},
					parseArguments(value) {
						if (!value || typeof value !== "object" || Array.isArray(value)) {
							throw new CloudToolArgumentRefusal("surface_reply arguments must be an object");
						}
						const rec = value as Record<string, unknown>;
						const replyText = typeof rec.replyText === "string" ? rec.replyText.trim() : "";
						if (!replyText || replyText.length > 4000) {
							throw new CloudToolArgumentRefusal("replyText must be 1..4000 characters");
						}
						const notePaths =
							rec.notePaths === undefined
								? undefined
								: Array.isArray(rec.notePaths) &&
										rec.notePaths.every((p) => typeof p === "string" && p.trim().length > 0)
									? rec.notePaths.map((p) => (p as string).trim())
									: null;
						if (notePaths === null) {
							throw new CloudToolArgumentRefusal("notePaths must be an array of non-empty paths");
						}
						const branchHeadSha =
							rec.branchHeadSha === undefined
								? undefined
								: typeof rec.branchHeadSha === "string" && /^[0-9a-f]{40}$/.test(rec.branchHeadSha)
									? rec.branchHeadSha
									: null;
						if (branchHeadSha === null) {
							throw new CloudToolArgumentRefusal("branchHeadSha must be a 40-hex commit SHA");
						}
						return {
							replyText,
							...(notePaths ? { notePaths } : {}),
							...(branchHeadSha ? { branchHeadSha } : {}),
						};
					},
					async execute(value) {
						const args = surfaceReplyTool.parseArguments(value) as {
							replyText: string;
							notePaths?: string[];
							branchHeadSha?: string;
						};
						captured = {
							state: "ready",
							replyText: args.replyText,
							notePaths: args.notePaths ?? null,
							branchHeadSha: args.branchHeadSha ?? null,
						};
						return { kind: "text", value: JSON.stringify({ ok: true }), completesTurn: true };
					},
				};
				const surfaceAskTool: CloudNativeTool = {
					name: "surface_ask",
					source: "runtime",
					description: `Pause this Surface session turn ONLY on a genuine hard blocker you cannot resolve or stage as a visual Preview variant. Escalates to the Co-Founder (members are not badged directly on the Surface rail). ${surfaceAskButtonRules("text")}`,
					inputSchema: {
						type: "object",
						additionalProperties: false,
						required: ["text"],
						properties: {
							text: { type: "string", minLength: 1, maxLength: 1000 },
							replyText: { type: "string", minLength: 1, maxLength: 2000 },
							options: SURFACE_ASK_OPTIONS_SCHEMA,
						},
					},
					parseArguments(value) {
						if (!value || typeof value !== "object" || Array.isArray(value)) {
							throw new CloudToolArgumentRefusal("surface_ask arguments must be an object");
						}
						const rec = value as Record<string, unknown>;
						const questionText = typeof rec.text === "string" ? rec.text.trim() : "";
						if (!questionText || questionText.length > 1000) {
							throw new CloudToolArgumentRefusal("text must be 1..1000 characters");
						}
						const replyText =
							rec.replyText === undefined
								? undefined
								: typeof rec.replyText === "string" &&
										rec.replyText.trim().length > 0 &&
										rec.replyText.trim().length <= 2000
									? rec.replyText.trim()
									: null;
						if (replyText === null) {
							throw new CloudToolArgumentRefusal("replyText must be 1..2000 characters when supplied");
						}
						return {
							text: questionText,
							options: parseSurfaceAskOptions(rec.options, "text"),
							...(replyText ? { replyText } : {}),
						};
					},
					async execute(value) {
						const args = surfaceAskTool.parseArguments(value) as unknown as {
							text: string;
							replyText?: string;
							options: string[];
						};
						const question: SurfaceSessionQuestion = {
							text: args.text,
							options: args.options,
						};
						captured = {
							state: "needs_input",
							replyText: args.replyText ?? args.text,
							question,
						};
						return { kind: "text", value: JSON.stringify({ ok: true }), completesTurn: true };
					},
				};

				const isInternalTurn = spec.isInternal === true;
				const runtimeInstructions = isInternalTurn
					? `${spec.instructions}\n\nWhen finished staging the combined resolution via stage_surface_patch, call surface_reply with a concise summary. Do not ask questions.`
					: `${spec.instructions}\n\nWhen finished staging changes or inspecting the surface, call surface_reply with a concise founder-facing summary. Never pause for taste or layout preferences — stage a clean Preview instead. Call surface_ask strictly on a genuine hard blocker (it escalates to the Co-Founder).`;
				const promptHeading = isInternalTurn
					? "Task"
					: spec.memberInitiated === false
						? "Agent direction"
						: "Founder request";
				const fullPrompt = `${spec.turnBrief}${memberImagesSection ? `\n\n${memberImagesSection}` : ""}\n\n${promptHeading}:\n${spec.prompt}`;
				const contextText = `${runtimeInstructions}\n${fullPrompt}`;
				const contextSha256 = createHash("sha256").update(contextText).digest("hex");
				const contextBytes = Buffer.byteLength(contextText);
				let admitted: NativeExecutionAdmission | undefined;

				const sessionResult = await runCloudNativeRunToolSession({
					observability,
					binding,
					serviceTier,
					controlPlane: this.#control,
					...(geminiSession ? { gemini: geminiSession } : { subagents: codex }),
					...(studioVoice ? { voice: studioVoice } : {}),
					...(studioPictureLane?.channel && studioPictureLane.attachToCodex
						? { pictures: studioPictureLane.channel }
						: {}),
					beginExecution: async (specification, requestSignal) => {
						admitted = await this.#admitExecution(binding, identity, specification, requestSignal);
					},
					opening: async (openingSignal) => {
						await this.#bindExecutionContext(binding, admitted, contextSha256, contextBytes, openingSignal);
						return {
							prompt: fullPrompt,
							runtimeInstructions,
							composeContext: (request) =>
								cloudNativeContextWithPromptCacheKey(
									cloudNativeContextIdentity(request),
									cloudNativePromptCacheKey(
										"surface",
										identity.companyId,
										identity.staffAgentId,
										surfaceSlug,
										sourceKind,
										isInternalTurn ? "internal" : "turn",
										request.model,
									),
								),
						};
					},
					turnCorrection: async () =>
						captured
							? undefined
							: isInternalTurn
								? "Your turn ended without calling surface_reply. Make sure you called stage_surface_patch with the combined resolution, then call surface_reply now."
								: "Your turn ended without calling surface_reply or surface_ask. Call surface_reply now with a brief summary of what you staged, or call surface_ask strictly if hard-blocked (it escalates to the Co-Founder).",
					tools: async (runIdentity, operations, openedRun) => {
						const openedLog = await openCloudRunLog({
							resume: new CloudRunResumeRpc({ run: openedRun, control: this.#paths }),
							folder: new CloudRunLogCompanyFolder({
								environmentId: runIdentity.environmentId,
								runId: binding.runId,
								folder: folderClient,
								control: this.#paths,
							}),
							log: {
								runId: binding.runId,
								protection: new CloudRunLogRpcProtection({
									environmentId: runIdentity.environmentId,
									jobId: binding.jobId,
									runId: binding.runId,
									call: (method, argumentsValue, requestSignal) =>
										this.#paths.call(method, argumentsValue, requestSignal),
								}),
								signal: openedRun.signal,
								effectful: (tool, parsed) => !isCloudParallelReadCall(tool, parsed),
							},
							lines: { call: new MemoryCompactChannel().call, lane: new MemoryCompactLane() },
						}).catch(() => undefined);
						return {
							tools: isInternalTurn
								? [...spec.buildTools(runIdentity, operations), surfaceReplyTool]
								: [...spec.buildTools(runIdentity, operations), surfaceReplyTool, surfaceAskTool],
							assertContext: (requestSignal, timeoutMs) =>
								gateway.assertReadableContext(requestSignal, timeoutMs),
							checkRun: (requestSignal, timeoutMs) => gateway.checkRun(requestSignal, timeoutMs),
							recordContextView: (frame, outputs, requestSignal) =>
								gateway.recordContextView(frame, outputs, requestSignal),
							fenceContextView: (frame, outputs, requestSignal) =>
								gateway.fenceContextView(frame, outputs, requestSignal),
							...(openedLog?.log ? { runLog: { log: openedLog.log, lines: openedLog.lines } } : {}),
						};
					},
					command: this.#command,
					binarySha256: this.#sha256,
					identityRoot,
					...(this.#spareEfforts.has(identityRoot) ? { reusedIdentityRoot: true } : {}),
					isolation: this.#isolation,
					...(this.#chatGptPlanAuth ? { chatGptPlanAuth: this.#chatGptPlanAuth } : {}),
					signal: spec.turnSignal,
					timeoutMs: this.#timeoutMs,
				});

				lastProviderSessionId = sessionResult.providerSessionId;
				lastToolCalls += sessionResult.toolCalls;
				if (lastTtftMs === undefined && sessionResult.ttftMs !== undefined) lastTtftMs = sessionResult.ttftMs;
				if (sessionResult.usageSignal && !isGeminiRun) {
					await this.#recordUsageSignalKind(binding, sessionResult.usageSignal);
				}
				if (!isGeminiRun) {
					this.#rememberSpareEffort(identityRoot, {
						reasoningEffort: identity.reasoningEffort,
						serviceTier,
						home: false,
					});
				}
				const outcome = captured as SurfaceSessionTurnExecutionOutcome | null;
				const mergedNotes = [...new Set([...stagedNotePaths, ...(outcome?.notePaths ?? [])])];
				const finalOutcome: SurfaceSessionTurnExecutionOutcome = outcome
					? {
							...outcome,
							...(mergedNotes.length > 0 ? { notePaths: mergedNotes } : {}),
						}
					: {
							state: "failed",
							replyText: "The turn ended without a completion report.",
							...(mergedNotes.length > 0 ? { notePaths: mergedNotes } : {}),
						};
				return finalOutcome;
			};

			const readOnlyNames = new Set(["company_read", "company_list"]);
			const readOnlyDataNames = new Set(["data_describe", "data_query"]);
			surfaceFolderSearch = this.#folderSearch
				? new CloudFolderSearch({
						socketPath: this.#folderSearch.socketPath,
						folder: folderClient,
						environmentId: identity.environmentId,
					})
				: undefined;
			const narratePort = this.#studioNarratePort(binding, folderClient, signal, geminiSession?.apiKey, studioVoice);
			const companyInterfaces = await companyInterfacesRequest;
			let surfaceInboxMail: SurfaceInboxMailToolsPort | undefined;
			if (surfaceSlug === "inbox") {
				const gmailDescriptors = this.#secretBroker
					? await describeCloudSecretTools(this.#paths, binding, signal)
							.then((list) => list.filter((descriptor) => descriptor.connectorId === "gmail"))
							.catch(() => [])
					: [];
				surfaceInboxMail = {
					binding,
					control: this.#paths,
					...(this.#secretBroker ? { secretBroker: this.#secretBroker, gmailDescriptors } : {}),
				};
			}

			turnResult = await runSurfaceSessionTurn(
				{
					...turnInput,
					...(companyInterfaces ? { companyInterfaces } : {}),
				},
				{
					folder: folderClient,
					readStudioFiles: cloudStudioFileReader(folderClient),
					surfaceTools,
					narrateExplainer: narratePort,
					...(studioPictureLane?.channel
						? {
								makePicture: {
									stageBytes: async (bytes, mediaType, reqSignal) => {
										const ref = await folderClient.stageBytes(bytes, mediaType, reqSignal);
										return {
											manifestSha256: ref.manifestSha256,
											fileSha256: ref.fileSha256,
											bytes: ref.bytes,
											mediaType: ref.mediaType,
										};
									},
									pictures: studioPictureLane.channel,
								},
							}
						: {}),
					executeTurn: async (turnReq) =>
						runModelTurn({
							instructions: turnReq.instructions,
							turnBrief: turnReq.turnBrief,
							prompt: turnReq.input.prompt,
							isInternal: turnReq.input.isInternal === true,
							...(typeof turnReq.input.memberInitiated === "boolean"
								? { memberInitiated: turnReq.input.memberInitiated }
								: {}),
							turnSignal: turnReq.signal,
							buildTools: (runIdentity, operations) => {
								const previewOverlayOption = turnReq.previewOverlay
									? { previewOverlay: turnReq.previewOverlay }
									: {};
								const folderTools =
									turnReq.mode === "folder"
										? [
												...cloudFolderFileTools({
													folder: folderClient,
													operations,
													identity: runIdentity,
													surfaceFilePolicy: {
														mode: "surface_worker",
														writableRoots: turnReq.writableRoots,
														stagedRoots: turnReq.stagedRoots,
														savesQuestions: turnReq.savesQuestions === true,
													},
													...previewOverlayOption,
												}),
												...notebooks.tools(
													(files) => cloudReadOnlySkillTools(files, runIdentity, agentFolders),
													operations,
												),
											]
										: cloudFolderFileTools({
												folder: folderClient,
												operations,
												identity: runIdentity,
												...previewOverlayOption,
											}).filter((tool) => readOnlyNames.has(tool.name));
								const searchTools = surfaceFolderSearch
									? [
											cloudFolderSearchTool({
												search: surfaceFolderSearch,
												folder: folderClient,
												runId: runIdentity.runId,
											}),
										]
									: [];
								const dataTools = cloudDataTools({
									folder: folderClient,
									door: this.#companyData,
									apply: false,
								}).filter((tool) => readOnlyDataNames.has(tool.name));
								const inboxTools = surfaceInboxMail
									? buildInboxOpsMailTools({ inboxMail: surfaceInboxMail, identity: runIdentity, operations })
									: [];
								const missionBoardTools = turnReq.input.missionId
									? cloudMissionBoardTools({
											binding,
											companyId: runIdentity.companyId,
											control: this.#paths,
											agentId: runIdentity.staffAgentId,
											agentLabel: turnReq.input.surfaceTitle,
											defaultMissionId: turnReq.input.missionId,
											defaultSurfaceSlug: turnReq.input.surfaceSlug,
										})
									: [];
								const baseTools = [
									...turnReq.tools,
									...inboxTools,
									...folderTools,
									...searchTools,
									...dataTools,
									...missionBoardTools,
								];
								if (!turnReq.input.isInternal) {
									const subReadOnly = baseTools.filter(
										(t) =>
											t.name === "company_read" ||
											t.name === "company_list" ||
											t.name === "company_search" ||
											t.name === "data_describe" ||
											t.name === "data_query" ||
											t.name === "read_skill",
									);
									surfaceSubagentManager?.dispose();
									surfaceSubagentManager = new CloudSubagentManager({
										executor: createCloudSubagentExecutor({
											companyId: runIdentity.companyId,
											runId: binding.runId,
											identity: runIdentity,
											assertActive: (checkSignal) => gateway.assertReadableContext(checkSignal),
											recordContextView: (frame, outputs, requestSignal) =>
												gateway.recordContextView(frame, outputs, requestSignal),
											toolsForSubagent: (subInput) => [
												...subReadOnly,
												...(subInput.manager
													? createCloudSubagentTools(subInput.manager, {
															depth: subInput.depth,
															allowEditor: false,
														})
													: []),
											],
											...(geminiSession ?? { codex }),
											observability,
										}),
										signal: turnReq.signal,
										observability,
									});
									return [
										...baseTools,
										...createCloudSubagentTools(surfaceSubagentManager, { allowEditor: false }),
									];
								}
								return baseTools;
							},
						}),
					executeCodeRepoTurn: async () => {
						throw new Error(
							"Code repository surface sessions run through the coding executor; retry this session.",
						);
					},
					completeSessionTurn: completionPort.completeSessionTurn,
					renewSessionLease: leaseRenewalPort.renewSessionLease,
					signal,
				},
			);
		} finally {
			surfaceSubagentManager?.dispose();
			surfaceFolderSearch?.close();
			await studioPictureLane?.close();
		}

		const subagentStats = surfaceSubagentManager?.telemetry;
		observability.telemetry.update({
			harness: isGeminiRun ? "gemini" : "codex",
			model: isGeminiRun ? (context.gemini?.model ?? null) : binding.model,
			runKind: "surface",
			surfaceSessionId: sessionId,
			durationMs: Math.max(0, Math.round(performance.now() - turnStartedAt)),
			ttftMs: lastTtftMs ?? null,
			turns: 1,
			toolCalls: lastToolCalls,
			subagentCalls: subagentStats?.subagentCalls ?? 0,
			maxSubagentDepth: subagentStats?.maxSubagentDepth ?? 0,
			outcome:
				turnResult.cause !== undefined
					? signal.aborted
						? "cancelled"
						: "failed"
					: turnResult.state === "needs_input"
						? "needs_input"
						: turnResult.state === "failed"
							? "failed"
							: "succeeded",
		});
		if (turnResult.cause !== undefined) {
			throw turnResult.cause;
		}
		return { providerSessionId: lastProviderSessionId, delivery: { messageCount: 0, finalMessageId: null } };
	}

	#claudeKeyReporter(binding: CloudNativeToolBinding): ClaudeKeyReporter {
		return (report, signal) =>
			this.#paths.call("qorpera_report_claude_key_use", { p_binding: binding, p_report: report }, signal);
	}

	async #claudeKeyWorkWaits(binding: CloudNativeToolBinding, signal: AbortSignal): Promise<boolean> {
		try {
			return claudeKeyWorkWaits(
				await this.#paths.call("qorpera_requeue_claude_key_work", { p_binding: binding }, signal),
			);
		} catch {
			signal.throwIfAborted();
			console.error("The Claude Code worker was not put back in its queue");
			return false;
		}
	}

	#claudeUsageRecorder(binding: CloudNativeToolBinding) {
		let at = 0;
		let owed: ClaudeLoginUsage | undefined;
		let recording: Promise<unknown> = Promise.resolve();
		const send = (usage: ClaudeLoginUsage): void => {
			at = Date.now();
			owed = undefined;
			recording = recording.then(() =>
				withAbortScopes(
					[],
					(usageSignal) =>
						this.#paths.call(
							"qorpera_record_claude_run_usage",
							{ p_binding: binding, p_usage: usage },
							usageSignal,
						),
					CLOUD_CLAUDE_USAGE_MS,
				).catch(() => undefined),
			);
		};
		return {
			record: (usage: ClaudeLoginUsage): void => {
				owed = usage;
				if (Date.now() - at >= CLOUD_CLAUDE_USAGE_EVERY_MS) send(usage);
			},
			finish: async (): Promise<void> => {
				if (owed) send(owed);
				await recording;
			},
		};
	}

	async #threadTurn(
		threads: CloudThreadDriver,
		identityRoot: string,
		signal: AbortSignal,
		input: {
			binding: CloudNativeToolBinding;
			context: CloudNativeCompanyContext;
			wake: CloudWakeEnvelope;
			observability: CloudRuntimeObservability;
			onClaudeLimit: (resetsAt: string) => void;
		},
	) {
		const { binding, context, wake } = input;
		const { identity } = context;
		const folder = new CloudCompanyFolderClient({
			binding,
			identity,
			control: this.#paths,
			bytes: this.#folderBytes(binding, identity),
		});
		const search = this.#folderSearch
			? new CloudFolderSearch({
					socketPath: this.#folderSearch.socketPath,
					folder,
					environmentId: identity.environmentId,
				})
			: undefined;
		this.#threadsAtWork += 1;
		try {
			const vision = await folder
				.readText(CLOUD_AGENT_VISION_PATH, VISION_READ_BYTES, signal)
				.then(async (found): Promise<ThreadVision> => {
					const whole = found?.text.trim();
					if (!found || !whole) return "none";
					const text = await releaseToolText({
						folder,
						runId: identity.runId,
						callId: "vision",
						namespace: "qorpera.thread-vision-release/v1",
						rawOutput: whole,
						reads: [cloudCompanyFolderRelease(found.entry)],
						signal,
						mapError: false,
					});
					return threadVision(text);
				})
				.catch((): ThreadVision => {
					signal.throwIfAborted();
					return "unread";
				});
			const mailTool = cloudEventTools(binding, identity, this.#paths, folder).find(
				(tool) => tool.name === "send_mail",
			);
			return await threads.execute(identityRoot, signal, {
				binding,
				identity,
				wake,
				observability: input.observability,
				onClaudeLimit: input.onClaudeLimit,
				...(context.claude ? { claude: context.claude } : {}),
				...(search ? { searchTool: cloudFolderSearchTool({ search, folder, runId: identity.runId }) } : {}),
				...(mailTool ? { mailTool } : {}),
				vision,
				review: {
					control: {
						call: (method, argumentsValue, requestSignal) =>
							this.#paths.call(method, argumentsValue, requestSignal),
					},
					vision: visionForReviewer(vision),
					coworkers: new Map(context.coworkers.map((coworker) => [coworker.id, coworker.name])),
					timeZone: wake.time.timeZone,
				},
			});
		} catch (error) {
			if (signal.aborted) throw new Error("THREAD_CUT_OFF", { cause: error });
			throw error;
		} finally {
			this.#threadsAtWork -= 1;
			search?.close();
		}
	}

	async #refuseThread(binding: CloudNativeToolBinding, signal: AbortSignal): Promise<void> {
		const threads = this.#threads;
		if (!threads || !("missing" in threads)) return;
		const wake = await cloudToolRequest(
			(checked) => this.#paths.call("qorpera_read_native_wake", { p_binding: binding }, checked),
			signal,
		).catch(() => undefined);
		const { payload } = (wake ?? {}) as { payload?: { thread?: unknown } };
		if (payload?.thread !== undefined) throw new Error(threads.missing);
	}

	holdsAtStop(): boolean {
		return this.#threadsAtWork > 0;
	}

	async #claudeCodeWorker(
		identityRoot: string,
		signal: AbortSignal,
		input: {
			binding: CloudNativeToolBinding;
			context: CloudNativeCompanyContext;
			identity: CloudNativeToolIdentity;
			handle: string;
			wake: CloudWakeEnvelope;
			outputFolder: string;
			home: Promise<CloudCompanyHome | undefined>;
			composition: ReturnType<CloudRuntimeObservability["start"]>;
			observability: CloudRuntimeObservability;
			onClaudeLimit: (resetsAt: string) => void;
		},
	): Promise<{ providerSessionId: string; delivery: { messageCount: number; finalMessageId: string | null } }> {
		const { binding, identity, wake } = input;
		const host = this.#claudeWorker;
		const channelOf = this.#homeChannel;
		if (!host || !channelOf) throw new Error(CLAUDE_WORKER_NOT_CARRIED);
		const brief = claudeWorkerBrief(wake.payload as Record<string, unknown>);
		const run = await CloudNativeToolRun.open(binding, this.#control, signal, NATIVE_AUTHORITY_LEASE_SECONDS * 1000);
		let pictureLane: CloudClaudePictureLane | undefined;
		try {
			return await withAbortScopes([signal, run.signal], async (runSignal) => {
				const operations = new CloudNativeToolOperations(run, this.#control);
				const folder = new CloudCompanyFolderClient({
					binding,
					identity,
					control: this.#paths,
					bytes: this.#folderBytes(binding, identity),
				});
				const admission = await this.#admitExecution(binding, identity, CLAUDE_WORKER_CATALOG, runSignal);
				const prompt = claudeWorkerPrompt(brief);
				const contextText = `${CLAUDE_WORKER_SYSTEM_NOTE}\n${prompt}`;
				const contextSha256 = createHash("sha256").update(contextText).digest("hex");
				const contextBytes = Buffer.byteLength(contextText);
				await this.#bindExecutionContext(binding, admission, contextSha256, contextBytes, runSignal);
				input.composition.finish("succeeded", { outputBytes: contextBytes });
				const home = await input.home;
				const reviewer = new CloudActionReviewChannel();
				const notebooks = new CloudFolderNotebooks({
					folder,
					runId: binding.runId,
					agentFolder: cloudAgentFolder(
						identity.companyId,
						identity.staffAgentId,
						cloudAgentFolderPlace(input.context),
					),
				});
				const [opened, facts, vision] = await Promise.all([
					openCloudRunLog({
						resume: new CloudRunResumeRpc({ run, control: this.#paths }),
						folder: new CloudRunLogCompanyFolder({
							environmentId: identity.environmentId,
							runId: binding.runId,
							folder,
							control: this.#paths,
						}),
						log: {
							runId: binding.runId,
							protection: new CloudRunLogRpcProtection({
								environmentId: identity.environmentId,
								jobId: binding.jobId,
								runId: binding.runId,
								call: (method, argumentsValue, requestSignal) =>
									this.#paths.call(method, argumentsValue, requestSignal),
							}),
							signal: run.signal,
							effectful: (tool) =>
								!["claude_code", "claude_code_read", "claude_code_grep", "claude_code_glob"].includes(
									tool.name,
								),
						},
						lines: { call: new MemoryCompactChannel().call, lane: new MemoryCompactLane() },
					}),
					this.#paths.call("qorpera_claude_worker_run_facts", { p_binding: binding }, runSignal).catch(() => {
						runSignal.throwIfAborted();
						return null;
					}) as Promise<{ member?: unknown; earlier?: unknown; ownCodexLogin?: unknown } | null>,
					home
						? readCloudAgentHeadVision(notebooks.composition, runSignal).catch(() => {
								runSignal.throwIfAborted();
								return null;
							})
						: Promise.resolve(null),
				]);
				const log = opened?.log ?? undefined;
				const member = typeof facts?.member === "string" && facts.member ? facts.member : "the member who asked";
				const earlier = typeof facts?.earlier === "string" && facts.earlier ? facts.earlier : null;
				const review = new CloudActionReviewGate({
					binding,
					control: {
						call: (method, argumentsValue, requestSignal) =>
							this.#paths.call(method, argumentsValue, requestSignal),
					},
					reviewer,
					reviewerModel: CLAUDE_ACTION_REVIEW_MODEL,
					request: cloudActionReviewRequest(input.context, wake),
					mandate: cloudActionReviewMandate(input.context, wake, vision && "text" in vision ? vision.text : null, {
						surfaceFirst: this.#surfaceFirst,
					}),
					holdMs: ["human", "room", "first-run"].includes(wake.kind) ? CLOUD_ACTION_REVIEW_HOLD_MS : 0,
					facts: {
						coworkers: new Map(input.context.coworkers.map((coworker) => [coworker.id, coworker.name])),
						timeZone: wake.time.timeZone,
					},
				});
				const geminiWorkerLane = createGeminiImageLane({
					binding,
					paths: this.#paths,
					...(this.#geminiKeys ? { geminiKeys: this.#geminiKeys } : {}),
					...(this.#geminiApiBaseUrl ? { apiBaseUrl: this.#geminiApiBaseUrl } : {}),
					...(this.#geminiAllowLoopback ? { allowLoopback: true } : {}),
					...(this.#geminiFetch ? { fetcher: this.#geminiFetch } : {}),
					signal: runSignal,
				});
				const chatGptPlanWorkerLane =
					home !== undefined && (await hasChatGptPlanToken(identityRoot))
						? createChatGptPlanImageLane({
								identityRoot,
								model: binding.model,
								...(this.#chatGptPlanApiBaseUrl ? { apiBaseUrl: this.#chatGptPlanApiBaseUrl } : {}),
								...(this.#chatGptPlanAllowLoopback ? { allowLoopback: true } : {}),
								...(this.#chatGptPlanFetch ? { fetcher: this.#chatGptPlanFetch } : {}),
							})
						: undefined;
				const chosen = await claudeWorkerPictures({
					facts,
					home: home !== undefined,
					...(input.context.imageModel ? { preferredModel: input.context.imageModel } : {}),
					...(host.pictures ? { given: host.pictures(identityRoot) } : {}),
					...(geminiWorkerLane ? { gemini: geminiWorkerLane } : {}),
					...(chatGptPlanWorkerLane ? { chatGptPlan: chatGptPlanWorkerLane } : {}),
					lane: async () =>
						binding.nativeHarness === "codex-cli"
							? await this.#claudePictureLane(identityRoot, binding, identity, runSignal)
							: undefined,
					foreignOwner: (path, ownerSignal) =>
						cloudPictureForeignOwner(folder, path, identity.staffAgentId, ownerSignal),
				});
				pictureLane = chosen.lane;
				const pictures = chosen.pictures;
				const claudeUsage = this.#claudeUsageRecorder(binding);
				let outcome: ClaudeWorkerOutcome;
				let workerTelemetry: ClaudeWorkerTelemetry | undefined;
				const workerStartedAt = performance.now();
				if (!home) outcome = claudeWorkerBlocked(cloudHomeRefusalWords(undefined));
				else
					outcome = await runClaudeWorker({
						brief: { ...brief, earlier },
						member,
						observability: input.observability,
						onTelemetry: (telemetry) => {
							workerTelemetry = telemetry;
						},
						logins: claudeWorkerLogins(host.logins, claudeLoginBinding(binding)),
						launch: (box) =>
							launchClaudeCodeBox({
								...box,
								...(host.configuration ? { configuration: host.configuration } : {}),
								...(host.proof ? { proof: host.proof } : {}),
								channel: channelOf(binding) as CloudClaudeHomeChannel,
								sessionId: randomUUID(),
								machineId: home.machineId,
								review: {
									gate: cloudHomeActionReview(review),
									machine: { id: home.machineId, name: home.machine },
									attach: (made) => reviewer.attach(made),
								},
								pictures,
								endSession: async (id, reason) => {
									await withAbortScopes(
										[],
										(closeSignal) =>
											this.#paths.call(
												"qorpera_close_home_session",
												{ p_binding: binding, p_session_id: id, p_reason: reason },
												closeSignal,
											),
										CLOUD_HOME_CLOSE_MS,
									);
								},
							}),
						root: identityRoot,
						usage: claudeUsage.record,
						reportKeyUse: this.#claudeKeyReporter(binding),
						keyPaysRun: binding.nativeHarness === "claude-code",
						step: (step) => {
							if (!log) return;
							try {
								const call = "start" in step ? `claude-code-start-${binding.runId}` : step.id;
								const argumentsText =
									"start" in step
										? JSON.stringify({
												claudeCode: CLAUDE_CODE_PIN.version,
												model: step.start.model,
												session: step.start.sessionId,
											})
										: JSON.stringify({ what: step.what });
								const j = log.step({
									call,
									tool:
										"start" in step
											? "claude_code"
											: `claude_code_${step.tool
													.toLowerCase()
													.replace(/[^a-z0-9_]/g, "_")
													.slice(0, 40)}`,
									argumentsText,
									argumentSha256: createHash("sha256").update(argumentsText).digest("hex"),
								});
								log.finish(
									j,
									JSON.stringify("start" in step ? { ok: true } : { ok: step.ok, ms: step.ms }),
									[],
								);
							} catch {
								void 0;
							}
						},
						signal: runSignal,
					});
				await claudeUsage.finish();
				input.observability.telemetry.update({
					harness: "claude-code",
					model: workerTelemetry?.model ?? outcome.model ?? null,
					runKind: "claude-worker",
					inputTokens: workerTelemetry?.tokens.inputTokens ?? 0,
					outputTokens: workerTelemetry?.tokens.outputTokens ?? 0,
					cachedInputTokens: workerTelemetry?.tokens.cachedInputTokens ?? 0,
					cacheWriteInputTokens: workerTelemetry?.tokens.cacheWriteInputTokens ?? 0,
					totalTokens: workerTelemetry?.tokens.totalTokens ?? 0,
					totalCostUsd: workerTelemetry?.totalCostUsd ?? null,
					durationMs: workerTelemetry?.durationMs ?? Math.max(0, Math.round(performance.now() - workerStartedAt)),
					apiDurationMs: workerTelemetry?.durationApiMs ?? null,
					turns: workerTelemetry?.turns ?? 0,
					toolCalls: workerTelemetry?.toolCalls ?? outcome.steps,
					subagentCalls: workerTelemetry?.subagentCalls ?? 0,
					maxSubagentDepth: workerTelemetry?.maxSubagentDepth ?? 0,
					permissionDenials: workerTelemetry?.permissionDenials ?? 0,
					outcome: outcome.outcome === "succeeded" ? "succeeded" : "blocked",
					errorCode: outcome.boxFailure ?? outcome.claudeSide ?? null,
					stepHighlights: workerTelemetry?.stepHighlights ?? [],
				});
				runSignal.throwIfAborted();
				const keySignal = binding.nativeHarness === "claude-code" ? claudeKeyPauses(outcome) : null;
				if (outcome.key && keySignal) {
					if (keySignal === "usage_limit" && outcome.key.holdUntil) input.onClaudeLimit(outcome.key.holdUntil);
					throw tagNativeRuntimeFailure(
						new Error(outcome.key.words),
						"claude-worker",
						"provider_failed",
						keySignal,
					);
				}
				if (
					outcome.key?.held &&
					binding.nativeHarness !== "claude-code" &&
					(await this.#claudeKeyWorkWaits(binding, runSignal))
				)
					return {
						providerSessionId: claudeWorkerSessionId(outcome),
						delivery: { messageCount: 0, finalMessageId: null },
					};
				if (log) await withAbortScopes([], (closeSignal) => log.close(closeSignal), 10_000).catch(() => undefined);
				const outputs = home
					? (
							await claudeWorkerSettledOutputs(async (readSignal) => {
								const after = (await this.#paths.call(
									"qorpera_claude_worker_run_facts",
									{ p_binding: binding },
									readSignal,
								)) as { outputs?: unknown };
								return claudeWorkerReportedOutputs(after?.outputs, `${input.outputFolder}/results.md`);
							}, runSignal)
						).slice(0, 4)
					: [];
				if (
					outcome.claudeSide &&
					outcome.claudeSide !== "key" &&
					outcome.claudeSide !== "model_not_allowed" &&
					(await this.#claudeWorkerFellBack(binding, outcome.claudeSide, outputs, runSignal))
				)
					return {
						providerSessionId: claudeWorkerSessionId(outcome),
						delivery: { messageCount: 0, finalMessageId: null },
					};
				const workers = new CloudFolderWorkers({
					folder,
					operations,
					identity,
					handle: input.handle,
					outputFolder: input.outputFolder,
				});
				const report = {
					operationKey: "claude-code-report",
					outcome: outcome.outcome,
					summary: outcome.summary,
					...(outcome.needs === undefined ? {} : { needs: outcome.needs }),
					...(outputs.length ? { outputs } : {}),
				};
				const reportText = JSON.stringify(report);
				const refused =
					outcome.claudeSide === "model_not_allowed"
						? nameNativeRuntimeFailure(
								tagNativeRuntimeFailure(new Error(outcome.summary), "claude-worker", "provider_failed"),
								CLAUDE_MODEL_NOT_ALLOWED_CODE,
							)
						: undefined;
				const saved = await workers
					.report(report, {
						companyId: identity.companyId,
						runId: binding.runId,
						callId: `claude-code-report-${binding.runId}`,
						argumentSha256: createHash("sha256").update(reportText).digest("hex"),
						signal: runSignal,
					})
					.catch((error: unknown) => {
						runSignal.throwIfAborted();
						throw refused ?? error;
					});
				const answer =
					saved.kind === "text"
						? (JSON.parse(saved.value) as { outcome?: unknown; reason?: unknown; problems?: unknown })
						: {};
				if (answer.outcome !== "saved")
					throw new Error(
						`The Claude Code worker's report was not saved (${String(answer.outcome)}: ${String(answer.reason)} ${JSON.stringify(answer.problems ?? []).slice(0, 600)})`,
						{ cause: refused },
					);
				if (refused) throw refused;
				return {
					providerSessionId: claudeWorkerSessionId(outcome),
					delivery: { messageCount: 0, finalMessageId: null },
				};
			});
		} finally {
			try {
				if (pictureLane) {
					let timer: ReturnType<typeof setTimeout> | undefined;
					try {
						await Promise.race([
							pictureLane.close().catch(() => undefined),
							new Promise<void>((resolve) => {
								timer = setTimeout(resolve, 30_000);
								timer.unref?.();
							}),
						]);
					} finally {
						clearTimeout(timer);
					}
				}
			} finally {
				run.close();
			}
		}
	}

	#pictureLane(options: {
		readonly binding: CloudNativeToolBinding;
		readonly identity: CloudNativeToolIdentity;
		readonly identityRoot: string;
		readonly preferredModel?: CloudRuntimeImageModel;
		readonly usesPrimaryCodexSession: boolean;
		readonly allowChatGptSubscription?: boolean;
		readonly existingGeminiApiKey?: string;
		readonly geminiFallbackAllowed?: boolean;
		readonly signal: AbortSignal;
	}): Promise<ResolvedRunPictureLane> {
		const geminiLane = createGeminiImageLane({
			binding: options.binding,
			paths: this.#paths,
			...(this.#geminiKeys ? { geminiKeys: this.#geminiKeys } : {}),
			...(options.existingGeminiApiKey ? { existingApiKey: options.existingGeminiApiKey } : {}),
			...(this.#geminiApiBaseUrl ? { apiBaseUrl: this.#geminiApiBaseUrl } : {}),
			...(this.#geminiAllowLoopback ? { allowLoopback: true } : {}),
			...(this.#geminiFetch ? { fetcher: this.#geminiFetch } : {}),
			signal: options.signal,
		});
		return resolveRunPictureLane({
			...(options.preferredModel ? { preferredModel: options.preferredModel } : {}),
			identityRoot: options.identityRoot,
			usesPrimaryCodexSession: options.usesPrimaryCodexSession,
			...(options.allowChatGptSubscription === undefined
				? {}
				: { allowChatGptSubscription: options.allowChatGptSubscription }),
			...(geminiLane ? { geminiLane } : {}),
			...(options.geminiFallbackAllowed ? { geminiFallbackAllowed: true } : {}),
			startCodexSideLane: () =>
				this.#claudePictureLane(options.identityRoot, options.binding, options.identity, options.signal),
			chatGptPlanModel: options.binding.model,
			...(this.#chatGptPlanApiBaseUrl ? { chatGptPlanApiBaseUrl: this.#chatGptPlanApiBaseUrl } : {}),
			...(this.#chatGptPlanAllowLoopback ? { chatGptPlanAllowLoopback: true } : {}),
			...(this.#chatGptPlanFetch ? { chatGptPlanFetch: this.#chatGptPlanFetch } : {}),
		});
	}

	#claudePictureLane(
		identityRoot: string,
		binding: CloudNativeToolBinding,
		identity: CloudNativeToolIdentity,
		signal: AbortSignal,
	): Promise<CloudClaudePictureLane | undefined> {
		const gateway = new CloudCompanyPathGateway({ binding, identity, control: this.#paths });
		return cloudClaudePictureLaneFor({
			identityRoot,
			signal,
			start: cloudClaudePictureSessionStart({
				binding,
				controlPlane: this.#control,
				adapters: () => ({
					tools: [],
					assertContext: (requestSignal, timeoutMs) => gateway.assertReadableContext(requestSignal, timeoutMs),
					checkRun: (requestSignal, timeoutMs) => gateway.checkRun(requestSignal, timeoutMs),
					recordContextView: (frame, outputs, requestSignal) =>
						gateway.recordContextView(frame, outputs, requestSignal),
					fenceContextView: (frame, outputs, requestSignal) =>
						gateway.fenceContextView(frame, outputs, requestSignal),
				}),
				command: this.#command,
				binarySha256: this.#sha256,
				identityRoot,
				...(this.#isolation ? { isolation: this.#isolation } : {}),
				...(this.#timeoutMs === undefined ? {} : { timeoutMs: this.#timeoutMs }),
			}),
		});
	}

	async #claudeWorkerFellBack(
		binding: CloudNativeToolBinding,
		reason: Exclude<ClaudeWorkerClaudeSide, "key" | "model_not_allowed">,
		changed: readonly string[],
		signal: AbortSignal,
	): Promise<boolean> {
		for (let attempt = 1; ; attempt++) {
			try {
				const answer = (await this.#paths.call(
					"qorpera_claude_worker_fall_back",
					{ p_binding: binding, p_reason: reason, p_changed: [...changed] },
					signal,
				)) as { state?: unknown } | null;
				return answer?.state === "fell_back";
			} catch {
				signal.throwIfAborted();
				if (attempt >= CLAUDE_WORKER_FALLBACK_ATTEMPTS) {
					console.error("The Claude Code worker's fallback to Codex was not saved");
					return false;
				}
				await cloudControlPause(1000 * attempt, signal);
			}
		}
	}

	async #recordGeminiCapReached(binding: CloudNativeToolBinding): Promise<void> {
		try {
			await withAbortScopes(
				[],
				(recordSignal) =>
					this.#paths.call("qorpera_record_gemini_cap_reached", { p_binding: binding }, recordSignal, 10_000),
				10_000,
			);
		} catch {
			console.error("Gemini spend cap notice was not recorded");
		}
	}

	async #recordGeminiKeyError(binding: CloudNativeToolBinding, errorCode: GeminiProviderErrorCode): Promise<void> {
		try {
			await withAbortScopes(
				[],
				(recordSignal) =>
					this.#paths.call(
						"qorpera_record_gemini_key_error",
						{ p_binding: binding, p_error_code: errorCode },
						recordSignal,
						10_000,
					),
				10_000,
			);
		} catch {
			console.error(`Gemini key error notice was not recorded (${errorCode})`);
		}
	}

	async #recordUsageSignal(binding: CloudNativeToolBinding, error: unknown, resetsAt?: string): Promise<void> {
		const kind = nativeProviderUsageSignal(error);
		if (kind) await this.#recordUsageSignalKind(binding, kind, resetsAt);
	}

	async #recordUsageSignalKind(
		binding: CloudNativeToolBinding,
		kind: NativeProviderUsageSignal,
		resetsAt?: string,
	): Promise<void> {
		try {
			await withAbortScopes(
				[],
				(recordSignal) =>
					this.#paths.call(
						"qorpera_record_provider_usage_signal",
						{
							p_binding: binding,
							p_signal_kind: kind,
							...(kind === "usage_limit" && resetsAt ? { p_resets_at: resetsAt } : {}),
						},
						recordSignal,
						10_000,
					),
				10_000,
			);
		} catch {
			console.error(`Provider usage signal was not recorded (${kind})`);
		}
	}
}
