import { randomBytes, randomUUID } from "node:crypto";
import {
	type CloudRunnerAssignment,
	type CloudRunnerAssignmentDelivery,
	type CloudRunnerInstance,
	type CloudRunnerOrchestrationClaim,
	type CloudRunnerOrchestratorControlPlane,
	CloudRunnerOrchestratorRequestError,
	type CloudRunnerWork,
	cloudRunnerAssignmentCapabilitySha256,
	definitiveRejectionStatus,
	deliveryFailure,
	requiredSeconds,
	requiredUuid,
	safeDeliveryFailure,
	validateCloudRunnerWork,
} from "./orchestrator-control-plane.ts";
import {
	CloudFolderDrains,
	CloudFolderRunMaterializer,
	CloudOrchestratorPassDue,
	type CloudRunnerOccurrenceReconciler,
	type FolderDrainBackoff,
	folderDrainBackoff,
	ROUTINE_ADVANCE_RETRY_MS,
	RoutineWakeAdmissionErrors,
} from "./orchestrator-folder-reconcilers.ts";
import { CloudRoutineScheduleReconciler } from "./orchestrator-schedule.ts";
import { withOrchestratorSpan } from "./trace-context.ts";

export {
	type AdvanceCloudRoutineNextDueInput,
	type CheckCloudRoutineWakeInput,
	type CloudComputeIdentityOwnershipKind,
	type CloudExecutionSourceKind,
	type CloudExecutionSponsorKind,
	type CloudExecutionSponsorPin,
	type CloudFolderDrainPage,
	type CloudFolderDrainResult,
	type CloudFolderDrainSpec,
	type CloudFolderDynamicRoutine,
	type CloudFolderDynamicRoutinePage,
	type CloudFolderDynamicRoutineRun,
	type CloudFolderMaterialization,
	type CloudFolderMaterializationPage,
	type CloudProviderAuthenticationMode,
	type CloudRoutineCheckWakeDecision,
	type CloudRoutineCodeChecksResult,
	type CloudRoutineNextDue,
	type CloudRoutineScheduleCursor,
	type CloudRoutineScheduleHead,
	type CloudRoutineSchedulePage,
	type CloudRoutineWakeOccurrence,
	type CloudRunnerAssignment,
	type CloudRunnerAssignmentDelivery,
	type CloudRunnerCapability,
	type CloudRunnerInstance,
	type CloudRunnerModelPolicyPin,
	type CloudRunnerOrchestrationClaim,
	type CloudRunnerOrchestratorControlPlane,
	CloudRunnerOrchestratorRequestError,
	type CloudRunnerWork,
	cloudRunnerAssignmentCapabilitySha256,
	cloudRunnerOrchestratorWakeTopic,
	type EnqueueCloudRoutineWakeInput,
	SupabaseCloudRunnerOrchestratorControlPlane,
	validateCloudRunnerWork,
} from "./orchestrator-control-plane.ts";
export {
	CLOUD_FOLDER_DRAINS,
	CloudFolderDrains,
	type CloudFolderDrainsOptions,
	CloudFolderRunMaterializer,
	type CloudFolderRunMaterializerOptions,
	CloudOrchestratorPassDue,
	type CloudRunnerOccurrenceReconciler,
} from "./orchestrator-folder-reconcilers.ts";
export {
	CloudRoutineScheduleReconciler,
	type CloudRoutineScheduleReconcilerOptions,
} from "./orchestrator-schedule.ts";
export {
	type CompleteSurfaceMergeInput,
	type CompleteSurfaceMergeResult,
	type CompleteSurfacePreviewInput,
	type CompleteSurfacePreviewResult,
	type CompleteSurfacePublishInput,
	type CompleteSurfacePublishResult,
	type CompleteSurfaceSessionTurnInput,
	type CompleteSurfaceSessionTurnResult,
	type EnqueueSurfaceSessionRunInput,
	type EnqueueSurfaceSessionRunResult,
	type ExecuteSurfaceOpsActionInput,
	type ExecuteSurfaceOpsActionResult,
	parseClaimedSurfaceJobs,
	type ReleaseSurfaceSessionClaimInput,
	type ReleaseSurfaceSessionClaimResult,
	type RenewSurfaceLeaseInput,
	type RenewSurfaceLeaseResult,
	type TriggerSurfaceAutomationResult,
} from "./orchestrator-surface-wire.ts";

export interface CloudRunnerProviderAdapter {
	readonly adapterId: string;
	reconcile(signal?: AbortSignal): Promise<void>;
	acquire(work: CloudRunnerWork, signal: AbortSignal): Promise<CloudRunnerInstance>;
	deliver(runner: CloudRunnerInstance, delivery: CloudRunnerAssignmentDelivery, signal?: AbortSignal): Promise<void>;
	stop(
		runner: CloudRunnerInstance,
		reason: "delivery_failed" | "idle" | "revoked",
		signal?: AbortSignal,
	): Promise<void>;
}

export type CloudRunnerOrchestratorResult = (
	| { status: "idle" }
	| { status: "awaiting_assignment"; claim: CloudRunnerOrchestrationClaim }
	| {
			status: "assigned";
			claim: CloudRunnerOrchestrationClaim;
			runner: CloudRunnerInstance;
			assignment: CloudRunnerAssignment;
	  }
) & { reconciliationErrors?: readonly unknown[] };

export interface CloudRunnerOrchestratorOptions {
	orchestratorId: string;
	controlPlane: CloudRunnerOrchestratorControlPlane;
	providerAdapter: CloudRunnerProviderAdapter;
	occurrenceReconcilers?: readonly CloudRunnerOccurrenceReconciler[];
	claimLeaseSeconds?: number;
	claimRenewalIntervalMs?: number;
	assignmentSeconds?: number;
	dispatchConcurrency?: number;
	clientClaimId?: () => string;
	clientAssignmentId?: () => string;
	createCapability?: () => string;
}

export interface CloudRunnerWakeSource {
	readonly listening: boolean;
	subscribe(listener: () => void): () => void;
}

export class CloudRunnerWakeMissed extends Error {
	constructor() {
		super("Work was claimed that no wake-up announced; asking for work at the poll interval for ten minutes");
		this.name = "CloudRunnerWakeMissed";
	}
}

const WAKE_GRACE_MS = 2_000;
const WAKE_MISSED_MS = 10 * 60_000;

export interface CloudRunnerOrchestratorLoopOptions {
	pollIntervalMs?: number;
	reconcileIntervalMs?: number;
	shutdownGraceMs?: number;
	wake?: CloudRunnerWakeSource;
	wakeBackstopMs?: number;
	wakeActiveMs?: number;
	wakePassGapMs?: number;
	onError?: (error: unknown) => void;
}

class PollTimer {
	#wake?: () => void;
	#woken = false;

	wait(delayMs: number, signal: AbortSignal): Promise<void> {
		if (this.#woken || signal.aborted) {
			this.#woken = false;
			return Promise.resolve();
		}
		return new Promise((resolveWait) => {
			const done = (): void => {
				clearTimeout(timer);
				signal.removeEventListener("abort", done);
				this.#wake = undefined;
				resolveWait();
			};
			const timer = setTimeout(done, delayMs);
			signal.addEventListener("abort", done, { once: true });
			this.#wake = done;
		});
	}

	wake(): void {
		if (this.#wake) this.#wake();
		else this.#woken = true;
	}
}

function waitForPoll(delayMs: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolveWait) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", abort);
			resolveWait();
		}, delayMs);
		const abort = (): void => {
			clearTimeout(timer);
			resolveWait();
		};
		signal.addEventListener("abort", abort, { once: true });
	});
}

export class CloudRunnerOrchestrator {
	readonly #orchestratorId: string;
	readonly #controlPlane: CloudRunnerOrchestratorControlPlane;
	readonly #providerAdapter: CloudRunnerProviderAdapter;
	readonly #occurrenceReconcilers: readonly CloudRunnerOccurrenceReconciler[];
	readonly #claimLeaseSeconds: number;
	readonly #claimRenewalIntervalMs: number;
	readonly #assignmentSeconds: number;
	readonly #dispatchConcurrency: number;
	readonly #deferredDispatches = new WeakSet<object>();
	readonly #clientClaimId: () => string;
	readonly #clientAssignmentId: () => string;
	readonly #createCapability: () => string;
	#passDueBackoff?: FolderDrainBackoff;

	constructor(options: CloudRunnerOrchestratorOptions) {
		requiredUuid(options.orchestratorId, "Orchestrator id");
		if (!/^[a-z][a-z0-9_-]{0,63}$/.test(options.providerAdapter.adapterId)) {
			throw new Error("Runner provider adapter id is invalid");
		}
		this.#orchestratorId = options.orchestratorId;
		this.#controlPlane = options.controlPlane;
		this.#providerAdapter = options.providerAdapter;
		this.#occurrenceReconcilers = [
			new CloudFolderDrains(),
			new CloudFolderRunMaterializer(),
			new CloudRoutineScheduleReconciler(),
			...(options.occurrenceReconcilers ?? []),
		];
		this.#claimLeaseSeconds = requiredSeconds(options.claimLeaseSeconds ?? 120, "Orchestration lease", 900);
		this.#claimRenewalIntervalMs =
			options.claimRenewalIntervalMs ?? Math.max(10_000, Math.floor((this.#claimLeaseSeconds * 1000) / 3));
		if (
			!Number.isSafeInteger(this.#claimRenewalIntervalMs) ||
			this.#claimRenewalIntervalMs < 10 ||
			this.#claimRenewalIntervalMs >= this.#claimLeaseSeconds * 1000
		) {
			throw new Error("Orchestration claim renewal interval is outside the supported range");
		}
		this.#assignmentSeconds = requiredSeconds(options.assignmentSeconds ?? 120, "Assignment lifetime", 900);
		this.#dispatchConcurrency = options.dispatchConcurrency ?? 1;
		if (
			!Number.isSafeInteger(this.#dispatchConcurrency) ||
			this.#dispatchConcurrency < 1 ||
			this.#dispatchConcurrency > 64
		) {
			throw new Error("Orchestrator dispatch concurrency is outside the supported range");
		}
		this.#clientClaimId = options.clientClaimId ?? randomUUID;
		this.#clientAssignmentId = options.clientAssignmentId ?? randomUUID;
		this.#createCapability = options.createCapability ?? (() => randomBytes(32).toString("base64url"));
	}

	async #reconcileControlPlane(signal?: AbortSignal): Promise<readonly unknown[]> {
		const reconciliationErrors: unknown[] = [];
		if (this.#controlPlane.renewControl) {
			if (signal) await this.#controlPlane.renewControl(signal);
			else await this.#controlPlane.renewControl();
		}
		let due: CloudOrchestratorPassDue | undefined;
		if (this.#controlPlane.readPassDue && Date.now() >= (this.#passDueBackoff?.until ?? 0)) {
			try {
				due = new CloudOrchestratorPassDue(await this.#controlPlane.readPassDue(signal));
				this.#passDueBackoff = undefined;
			} catch (error) {
				if (signal?.aborted) throw error;
				this.#passDueBackoff = folderDrainBackoff(
					this.#passDueBackoff,
					Date.now(),
					error instanceof CloudRunnerOrchestratorRequestError && error.status === 400
						? ROUTINE_ADVANCE_RETRY_MS
						: undefined,
				);
				reconciliationErrors.push(error);
			}
		}
		for (const reconciler of this.#occurrenceReconcilers) {
			try {
				if (due) await reconciler.reconcile(this.#controlPlane, signal, due);
				else if (signal) await reconciler.reconcile(this.#controlPlane, signal);
				else await reconciler.reconcile(this.#controlPlane);
			} catch (error) {
				if (!(error instanceof RoutineWakeAdmissionErrors)) throw error;
				reconciliationErrors.push(...error.failures);
			}
		}
		if (signal) {
			await this.#controlPlane.reconcileExpired(this.#orchestratorId, signal);
			await this.#providerAdapter.reconcile(signal);
		} else {
			await this.#controlPlane.reconcileExpired(this.#orchestratorId);
			await this.#providerAdapter.reconcile();
		}
		return reconciliationErrors;
	}

	async #claimBatch(
		limit: number,
		signal?: AbortSignal,
		excludedClaimIds: ReadonlySet<string> = new Set(),
		includeRetained = true,
	): Promise<{ claims: readonly CloudRunnerOrchestrationClaim[]; fresh: number }> {
		const retained = !includeRetained
			? []
			: signal
				? await this.#controlPlane.retainedClaims(this.#orchestratorId, signal)
				: await this.#controlPlane.retainedClaims(this.#orchestratorId);
		const claims = retained.filter((claim) => !excludedClaimIds.has(claim.claimId)).slice(0, limit);
		let fresh = 0;
		while (claims.length < limit) {
			const clientClaimId = this.#clientClaimId();
			const claim = signal
				? await this.#controlPlane.claimNext(this.#orchestratorId, clientClaimId, this.#claimLeaseSeconds, signal)
				: await this.#controlPlane.claimNext(this.#orchestratorId, clientClaimId, this.#claimLeaseSeconds);
			if (!claim) break;
			claims.push(claim);
			fresh++;
		}
		return { claims, fresh };
	}

	async #dispatchClaim(
		initialClaim: CloudRunnerOrchestrationClaim,
		signal?: AbortSignal,
	): Promise<CloudRunnerOrchestratorResult> {
		return withOrchestratorSpan(
			{
				name: "dispatch_claim",
				stage: "validate",
				attributes: { runId: initialClaim.work.runId, jobId: initialClaim.work.jobId },
			},
			async (traceSpan) => {
				return this.#dispatchClaimInner(initialClaim, traceSpan, signal);
			},
		);
	}

	async #dispatchClaimInner(
		initialClaim: CloudRunnerOrchestrationClaim,
		traceSpan: { setStage(stage: string): void },
		signal?: AbortSignal,
	): Promise<CloudRunnerOrchestratorResult> {
		let claim = initialClaim;
		if (claim.orchestratorId !== this.#orchestratorId) {
			throw new Error("Control plane returned another orchestrator's claim");
		}
		validateCloudRunnerWork(claim.work);
		if (claim.status === "assigned") return { status: "awaiting_assignment", claim };
		const clientAssignmentId = this.#clientAssignmentId();
		requiredUuid(clientAssignmentId, "Client assignment id");
		const claimLeaseController = new AbortController();
		const onOuterAbort = () => claimLeaseController.abort(signal?.reason);
		if (signal?.aborted) claimLeaseController.abort(signal.reason);
		else signal?.addEventListener("abort", onOuterAbort, { once: true });
		let rejectRenewal: (error: unknown) => void = () => undefined;
		let hasRenewalError = false;
		let renewalError: unknown;
		const renewalFailure = new Promise<never>((_resolve, reject) => {
			rejectRenewal = reject;
		});
		void renewalFailure.catch(() => undefined);
		const renewalLoop = (async (): Promise<void> => {
			while (!claimLeaseController.signal.aborted) {
				await waitForPoll(this.#claimRenewalIntervalMs, claimLeaseController.signal);
				if (claimLeaseController.signal.aborted) return;
				for (let renewAttempt = 1; ; renewAttempt++) {
					try {
						// WHY: Pass claimLeaseController.signal so an in-flight renewClaim aborts immediately when assign() settles.
						claim = await this.#controlPlane.renewClaim(
							claim,
							this.#claimLeaseSeconds,
							claimLeaseController.signal,
						);
						break;
					} catch (error) {
						if (claimLeaseController.signal.aborted) return;
						if (renewAttempt >= 3) {
							hasRenewalError = true;
							renewalError = error;
							claimLeaseController.abort();
							rejectRenewal(error);
							return;
						}
						await waitForPoll(5_000, claimLeaseController.signal);
						if (claimLeaseController.signal.aborted) return;
					}
				}
			}
		})();
		const stopRenewal = async (): Promise<void> => {
			claimLeaseController.abort();
			await renewalLoop;
		};
		let runner: CloudRunnerInstance;
		let capability: string;
		let capabilitySha256: string;
		let assignment: CloudRunnerAssignment;
		try {
			traceSpan.setStage("acquire");
			const acquisition = this.#providerAdapter.acquire(claim.work, claimLeaseController.signal);
			try {
				runner = await Promise.race([acquisition, renewalFailure]);
			} catch (error) {
				await stopRenewal();
				void acquisition
					.then((lateRunner) => this.#providerAdapter.stop(lateRunner, "delivery_failed"))
					.catch(() => undefined);
				const released = await this.#controlPlane
					.releaseClaim(claim, clientAssignmentId, deliveryFailure(error))
					.catch(() => undefined);
				if (released?.deferred && typeof error === "object" && error !== null) this.#deferredDispatches.add(error);
				throw error;
			}
			if (
				!runner.capabilities.includes(claim.work.requiredCapability) ||
				runner.providerAdapter !== this.#providerAdapter.adapterId ||
				runner.workerClass !== claim.work.workerClass ||
				(claim.work.computeIdentityId !== undefined && runner.computeIdentityId !== claim.work.computeIdentityId) ||
				(claim.work.logicalComputerId !== undefined && runner.logicalComputerId !== claim.work.logicalComputerId) ||
				(claim.work.computeTemplateKey !== undefined && runner.templateKey !== claim.work.computeTemplateKey) ||
				(claim.work.computeTemplateVersion !== undefined &&
					runner.templateVersion !== claim.work.computeTemplateVersion) ||
				(claim.work.computePolicySha256 !== undefined && runner.policySha256 !== claim.work.computePolicySha256)
			) {
				await stopRenewal();
				await Promise.allSettled([
					this.#providerAdapter.stop(runner, "delivery_failed"),
					this.#controlPlane.releaseClaim(
						claim,
						clientAssignmentId,
						"Runner provider returned an incompatible computer",
					),
				]);
				throw new Error("Runner provider returned an incompatible computer");
			}
			capability = this.#createCapability();
			capabilitySha256 = cloudRunnerAssignmentCapabilitySha256(capability);
			traceSpan.setStage("assign");
			let renewalFailedBeforeAssign = false;
			let renewalFailedDuringAssign = false;
			try {
				for (let assignAttempt = 1; ; assignAttempt++) {
					if (hasRenewalError) {
						renewalFailedBeforeAssign = true;
						throw renewalError;
					}
					if (signal?.aborted) {
						throw signal.reason ?? new DOMException("The operation was aborted", "AbortError");
					}
					const assignPromise = signal
						? this.#controlPlane.assign(
								claim,
								runner,
								clientAssignmentId,
								capabilitySha256,
								this.#assignmentSeconds,
								signal,
							)
						: this.#controlPlane.assign(
								claim,
								runner,
								clientAssignmentId,
								capabilitySha256,
								this.#assignmentSeconds,
							);
					void assignPromise.catch(() => undefined);
					try {
						assignment = await Promise.race([assignPromise, renewalFailure]);
						break;
					} catch (error) {
						if (hasRenewalError && error === renewalError) {
							renewalFailedDuringAssign = true;
							throw error;
						}
						if (
							!(error instanceof CloudRunnerOrchestratorRequestError) ||
							error.status !== 423 ||
							assignAttempt >= 20 ||
							claimLeaseController.signal.aborted
						) {
							throw error;
						}
						await waitForPoll(Math.min(3_000, 50 * 2 ** (assignAttempt - 1)), claimLeaseController.signal);
						if (hasRenewalError) {
							renewalFailedBeforeAssign = true;
							throw renewalError;
						}
					}
				}
			} catch (error) {
				await stopRenewal();
				// WHY: Stop and release only on definitive refusal or pre-assign lease loss; unknown assign outcomes may already be recorded server-side.
				if (
					(!renewalFailedDuringAssign && definitiveRejectionStatus(error) !== undefined) ||
					renewalFailedBeforeAssign
				) {
					await Promise.allSettled([
						this.#providerAdapter.stop(runner, "delivery_failed"),
						this.#controlPlane.releaseClaim(claim, clientAssignmentId, safeDeliveryFailure(error)),
					]);
				}
				throw error;
			}
		} finally {
			await stopRenewal();
			signal?.removeEventListener("abort", onOuterAbort);
		}
		if (
			assignment.claimId !== claim.claimId ||
			assignment.runId !== claim.work.runId ||
			assignment.jobId !== claim.work.jobId ||
			assignment.runnerId !== runner.runnerId ||
			assignment.capabilitySha256 !== capabilitySha256
		) {
			await Promise.allSettled([
				this.#providerAdapter.stop(runner, "delivery_failed"),
				this.#controlPlane.releaseClaim(
					claim,
					clientAssignmentId,
					"Control plane returned an inconsistent runner assignment",
				),
			]);
			throw new Error("Control plane returned an inconsistent runner assignment");
		}
		try {
			traceSpan.setStage("deliver");
			const delivery = { assignment, capability, work: claim.work };
			if (signal) await this.#providerAdapter.deliver(runner, delivery, signal);
			else await this.#providerAdapter.deliver(runner, delivery);
		} catch (error) {
			// WHY: Only a definitive provider rejection proves the guest never received the assignment; unknown outcomes keep the worker alive.
			const failure = safeDeliveryFailure(error);
			if (definitiveRejectionStatus(error) !== undefined) {
				await Promise.allSettled([
					this.#controlPlane.releaseClaim(claim, clientAssignmentId, failure),
					this.#providerAdapter.stop(runner, "delivery_failed"),
				]);
			}
			throw new Error(failure, { cause: error });
		}
		return { status: "assigned", claim, runner, assignment };
	}

	async runOnce(signal?: AbortSignal): Promise<CloudRunnerOrchestratorResult> {
		const reconciliationErrors = await this.#reconcileControlPlane(signal);
		const {
			claims: [claim],
		} = await this.#claimBatch(1, signal);
		const result: CloudRunnerOrchestratorResult = claim
			? await this.#dispatchClaim(claim, signal)
			: { status: "idle" };
		return reconciliationErrors.length > 0 ? { ...result, reconciliationErrors } : result;
	}

	async run(signal: AbortSignal, options: CloudRunnerOrchestratorLoopOptions = {}): Promise<void> {
		const pollIntervalMs = options.pollIntervalMs ?? 250;
		if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 10 || pollIntervalMs > 60_000) {
			throw new Error("Orchestrator poll interval is outside the supported range");
		}
		const reconcileIntervalMs = options.reconcileIntervalMs ?? 2_000;
		if (!Number.isSafeInteger(reconcileIntervalMs) || reconcileIntervalMs < 10 || reconcileIntervalMs > 60_000) {
			throw new Error("Orchestrator reconcile interval is outside the supported range");
		}
		const shutdownGraceMs = options.shutdownGraceMs ?? 30_000;
		if (!Number.isSafeInteger(shutdownGraceMs) || shutdownGraceMs < 10 || shutdownGraceMs > 60_000) {
			throw new Error("Orchestrator shutdown grace is outside the supported range");
		}
		const wake = options.wake;
		const wakeBackstopMs = options.wakeBackstopMs ?? 5_000;
		const wakeActiveMs = options.wakeActiveMs ?? 30_000;
		if (wake && (!Number.isSafeInteger(wakeActiveMs) || wakeActiveMs < 0 || wakeActiveMs > 600_000)) {
			throw new Error("Orchestrator wake-up activity window is outside the supported range");
		}
		if (
			wake &&
			(!Number.isSafeInteger(wakeBackstopMs) ||
				wakeBackstopMs < 10 ||
				wakeBackstopMs > 60_000 ||
				wakeBackstopMs < pollIntervalMs)
		) {
			throw new Error("Orchestrator wake-up backstop is outside the supported range");
		}
		const wakePassGapMs = options.wakePassGapMs ?? 500;
		if (wake && (!Number.isSafeInteger(wakePassGapMs) || wakePassGapMs < 0 || wakePassGapMs > 60_000)) {
			throw new Error("Orchestrator wake-up pass gap is outside the supported range");
		}
		const inFlight = new Set<Promise<void>>();
		const inFlightClaimIds = new Set<string>();
		const reconcile = {
			started: 0,
			succeeded: 0,
			failed: false,
			required: 1,
			retainedRead: 0,
		};
		const reconcileTimer = new PollTimer();
		const claimTimer = new PollTimer();
		const wakes = {
			announced: false,
			sequence: 0,
			fastUntil: 0,
			slow: false,
			lastWokenClaimAt: Number.NEGATIVE_INFINITY,
			emptyWokenClaims: 0,
			lastEmptyWokenAt: Number.NEGATIVE_INFINITY,
			unannouncedSince: undefined as number | undefined,
		};
		const slowPolling = (): boolean => wake?.listening === true && performance.now() >= wakes.fastUntil;
		const passes = {
			running: false,
			lastEndedAt: Number.NEGATIVE_INFINITY,
			wanted: false,
			timer: undefined as NodeJS.Timeout | undefined,
		};
		const passGapMs = (): number =>
			this.#controlPlane.readPassDue && this.#passDueBackoff === undefined ? wakePassGapMs : reconcileIntervalMs;
		const bringPassForward = (): void => {
			if (signal.aborted) return;
			if (passes.running) {
				passes.wanted = true;
				return;
			}
			if (passes.timer) return;
			const rest = passGapMs() - (performance.now() - passes.lastEndedAt);
			if (rest <= 0) {
				reconcileTimer.wake();
				return;
			}
			passes.timer = setTimeout(() => {
				passes.timer = undefined;
				reconcileTimer.wake();
			}, rest);
		};
		const unsubscribe = wake?.subscribe(() => {
			wakes.announced = true;
			wakes.sequence++;
			wakes.unannouncedSince = undefined;
			claimTimer.wake();
			bringPassForward();
		});
		const reconcileLane = (async (): Promise<void> => {
			while (!signal.aborted) {
				const pass = ++reconcile.started;
				passes.running = true;
				passes.wanted = false;
				if (passes.timer) {
					clearTimeout(passes.timer);
					passes.timer = undefined;
				}
				let delayMs = reconcileIntervalMs;
				try {
					const claimsWereOpen = !reconcile.failed && reconcile.succeeded >= reconcile.required;
					const reconciliationErrors = await this.#reconcileControlPlane(signal);
					reconcile.succeeded = pass;
					reconcile.failed = false;
					if (!claimsWereOpen || !slowPolling()) claimTimer.wake();
					for (const error of reconciliationErrors) options.onError?.(error);
				} catch (error) {
					reconcile.failed = true;
					delayMs = pollIntervalMs;
					options.onError?.(error);
				}
				passes.running = false;
				passes.lastEndedAt = performance.now();
				if (passes.wanted) {
					passes.wanted = false;
					delayMs = Math.min(delayMs, passGapMs());
				}
				await reconcileTimer.wait(delayMs, signal);
			}
		})();
		while (!signal.aborted) {
			try {
				const available = this.#dispatchConcurrency - inFlight.size;
				if (available > 0 && !reconcile.failed && reconcile.succeeded >= reconcile.required) {
					const announced = wakes.announced;
					const sequence = wakes.sequence;
					wakes.announced = false;
					const reconciled = reconcile.succeeded;
					const includeRetained = reconciled > reconcile.retainedRead;
					const claimStartedAt = performance.now();
					const { claims, fresh } = await this.#claimBatch(available, signal, inFlightClaimIds, includeRetained);
					if (includeRetained) reconcile.retainedRead = Math.max(reconcile.retainedRead, reconciled);
					if (claims.length > 0) {
						wakes.emptyWokenClaims = 0;
						if (announced) wakes.lastWokenClaimAt = claimStartedAt;
						wakes.fastUntil = Math.max(wakes.fastUntil, performance.now() + wakeActiveMs);
					} else if (announced) {
						// WHY: Do not throttle Wake #2 (job insert) behind an empty Wake #1 (pre-materialization), while still bounding repeated empty wake bursts to one claim per poll interval.
						if (claimStartedAt - wakes.lastEmptyWokenAt >= pollIntervalMs) wakes.emptyWokenClaims = 0;
						wakes.emptyWokenClaims += 1;
						wakes.lastEmptyWokenAt = claimStartedAt;
						if (wakes.emptyWokenClaims >= 2) wakes.lastWokenClaimAt = claimStartedAt;
					} else {
						wakes.emptyWokenClaims = 0;
					}
					if (wake && fresh > 0 && wakes.slow && !announced && wakes.sequence === sequence) {
						wakes.unannouncedSince ??= performance.now();
					}
					for (const claim of claims) {
						if (inFlightClaimIds.has(claim.claimId)) continue;
						inFlightClaimIds.add(claim.claimId);
						let dispatch: Promise<void>;
						dispatch = this.#dispatchClaim(claim, signal)
							.then(() => undefined)
							.catch((error: unknown) => {
								// WHY: Deferred acquisitions leave no orphaned sandbox or retained claim, so they must not stall other claims waiting for a full reconcile pass.
								if (!this.#deferredDispatches.has(error as object)) reconcile.required = reconcile.started + 1;
								reconcileTimer.wake();
								wakes.fastUntil = Math.max(wakes.fastUntil, performance.now() + wakeActiveMs);
								options.onError?.(error);
							})
							.finally(() => {
								inFlight.delete(dispatch);
								inFlightClaimIds.delete(claim.claimId);
								if (wakes.announced) claimTimer.wake();
							});
						inFlight.add(dispatch);
					}
				}
			} catch (error) {
				options.onError?.(error);
			}
			if (signal.aborted) break;
			if (wakes.unannouncedSince !== undefined && performance.now() - wakes.unannouncedSince >= WAKE_GRACE_MS) {
				wakes.unannouncedSince = undefined;
				wakes.fastUntil = performance.now() + WAKE_MISSED_MS;
				options.onError?.(new CloudRunnerWakeMissed());
			}
			wakes.slow = slowPolling();
			await claimTimer.wait(wakes.slow ? wakeBackstopMs : pollIntervalMs, signal);
			if (wakes.announced) {
				const gap = pollIntervalMs - (performance.now() - wakes.lastWokenClaimAt);
				if (gap > 0) await waitForPoll(gap, signal);
			}
		}
		unsubscribe?.();
		if (passes.timer) clearTimeout(passes.timer);
		let timer: NodeJS.Timeout | undefined;
		await Promise.race([
			Promise.allSettled([...inFlight, reconcileLane]),
			new Promise<void>((resolveWait) => {
				timer = setTimeout(resolveWait, shutdownGraceMs);
			}),
		]);
		if (timer) clearTimeout(timer);
	}
}
