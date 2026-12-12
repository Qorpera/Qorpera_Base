import {
	appendWorkerFollowUp,
	COMPANY_STATE_FILE_MAX_BYTES,
	osPath,
	osRelative,
	parseCompanyStateFile,
	type TodoFile,
	type WorkerResultsFile,
	workerKeyProblem,
	workerStandingTexts,
	workerTextNormal,
	writeWorkerBriefFile,
	writeWorkerResultsFile,
} from "@qorpera/cloud-client/company-state-files";
import type { CloudCodingHarness, CloudCodingRepository, JsonValue } from "@qorpera/contracts";
import {
	type CloudCompanyFolderClient,
	type CloudCompanyFolderCommitResult,
	type CloudCompanyFolderUnit,
	type CloudCompanyFolderWorker,
	type CloudCompanyFolderWorkerPage,
	type CloudCompanyFolderWorkerRequest,
	CODING_ARCHIVE_REFUSALS,
	CODING_QUESTION_STALE,
} from "./cloud-company-folder-client.ts";
import { CloudCompanyPathNotText } from "./cloud-company-path-gateway.ts";
import { CloudCompanyFolderRpcError } from "./cloud-company-path-refusal.ts";
import { unavailable } from "./cloud-folder-file-tools.ts";
import { hashedId } from "./cloud-folder-hiring.ts";
import {
	fitCutText,
	fitListCount,
	folderWriterRefusal,
	readFolderEntry,
	readStructuredFolderText,
	releaseToolText,
} from "./cloud-folder-writer-shared.ts";
import type { CloudNativeToolIdentity } from "./cloud-native-tool-authority.ts";
import {
	CloudToolArgumentRefusal,
	type CloudToolContent,
	type CloudToolContext,
	CloudToolRefusal,
	cloudToolJsonText,
	redactCloudWebhookSecrets,
} from "./cloud-native-tool-boundary.ts";
import type { CloudNativeToolOperations } from "./cloud-native-tool-operations.ts";

const TOOL_VERSION = "folder-v2/1";
const RELEASE_NAMESPACE = "qorpera.worker-release/v1";
const TODO_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TODO_NAME_BYTES = 64;
const WORKER_FOLDER =
	/^agents\/([a-z0-9]+(?:-[a-z0-9]+)*)\/todos\/([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z0-9]+(?:-[a-z0-9]+)*)$/;

export interface CloudFolderWorkerChange {
	readonly action: "dispatch" | "followup" | "decide" | "cancel" | "archive";
	readonly operationKey: string;
	readonly todoKey: string;
	readonly workerKey: string;
	readonly title?: string;
	readonly goal?: string;
	readonly definitionOfDone?: string;
	readonly context?: string;
	readonly sources?: readonly string[];
	readonly access?: "read" | "write";
	readonly revival?: "batch" | "each";
	readonly allowSubworkers?: boolean;
	readonly species?: "in-house" | "coding";
	readonly harness?: CloudCodingHarness;
	readonly repository?: CloudCodingRepository;
	readonly owner?: string;
	readonly claimedPaths?: readonly string[];
	readonly text?: string;
	readonly decision?: "accept" | "reject";
	readonly note?: string;
}

export interface CloudFolderWorkerStatus {
	readonly todoKey?: string;
	readonly workerKey?: string;
	readonly state?: string;
	readonly search?: string;
	readonly cursor?: string;
}

export interface CloudFolderWorkerReport {
	readonly operationKey: string;
	readonly outcome: "succeeded" | "blocked" | "failed";
	readonly summary: string;
	readonly needs?: string;
	readonly outputs?: readonly string[];
}

function written<T>(write: () => T): T {
	try {
		return write();
	} catch (error) {
		if (error instanceof Error && !(error instanceof CloudToolRefusal)) throw new CloudToolRefusal(error.message);
		throw error;
	}
}

const NO_WORKER = "You have no worker with that workerKey in that todo";
const NO_TODO = "You have no todo with that todoKey: create it with manage_todo first";
const UNREADABLE_TODO = "That todo's file does not read as a todo; correct it with the file tools first";
const UNREADABLE_BRIEF = "That worker's brief file is not readable text; correct it with the file tools first";
const UNREADABLE_RESULTS = "That worker's results file is not readable text; correct it with the file tools first";

export class CloudFolderWorkers {
	readonly #folder: CloudCompanyFolderClient;
	readonly #operations: CloudNativeToolOperations;
	readonly #identity: CloudNativeToolIdentity;
	readonly #todos: string;
	readonly #outputFolder: string | undefined;

	constructor(options: {
		folder: CloudCompanyFolderClient;
		operations: CloudNativeToolOperations;
		identity: CloudNativeToolIdentity;
		handle: string;
		outputFolder?: string;
	}) {
		this.#folder = options.folder;
		this.#operations = options.operations;
		this.#identity = options.identity;
		this.#todos = osPath(`agents/${options.handle}/todos`);
		this.#outputFolder = options.outputFolder;
	}

	#where(todoKey: string, workerKey?: string): { todo: string; todoFolder: string; folder: string } {
		if (!TODO_NAME.test(todoKey) || Buffer.byteLength(todoKey) > TODO_NAME_BYTES)
			throw new CloudToolRefusal(
				"In this company a todoKey is the todo's file name: lowercase letters, digits and single hyphens, at most 64 characters",
			);
		const problem = workerKey === undefined ? null : workerKeyProblem(workerKey);
		if (problem) throw new CloudToolRefusal(`In this company a workerKey names the worker's folder: ${problem}`);
		const todoFolder = `${this.#todos}/${todoKey}`;
		return { todo: `${todoFolder}.md`, todoFolder, folder: `${todoFolder}/${workerKey ?? ""}` };
	}

	async change(request: CloudFolderWorkerChange, context: CloudToolContext): Promise<CloudToolContent> {
		const where = this.#where(request.todoKey, request.workerKey);
		if (request.action === "cancel") return this.#cancel(request, where.folder, context);
		if (request.action === "archive") return this.#archive(request, where.folder, context);
		if (!this.#operations.completesFolderCommits) throw new Error("This run cannot complete folder writes");
		const signal = context.signal;
		const now = new Date().toISOString();
		if (request.action === "dispatch") {
			const actionReviewId = this.#approval(context);
			const [todoResult, todoFolderResult] = await Promise.allSettled([
				readStructuredFolderText(
					this.#folder,
					where.todo,
					COMPANY_STATE_FILE_MAX_BYTES,
					signal,
					UNREADABLE_TODO,
					"saved",
				),
				readFolderEntry(this.#folder, where.todoFolder, signal, "saved"),
			]);
			if (todoResult.status === "rejected") throw todoResult.reason;
			const found = todoResult.value;
			const parsed = found ? parseCompanyStateFile(where.todo, found.text) : null;
			const todo: TodoFile | null = parsed?.ok && parsed.file.kind === "todo" ? parsed.file : null;
			if (!todo) throw new CloudToolRefusal(NO_TODO);
			if (todo.status !== "open" && todo.status !== "blocked")
				throw new CloudToolRefusal("That todo is closed: a worker belongs to an open or blocked todo");
			const species = request.species ?? "in-house";
			if (species === "coding" && (request.harness === undefined || request.repository === undefined))
				throw new CloudToolRefusal("A coding session needs a harness, a repository and read access");
			const coding =
				species === "coding" && request.harness !== undefined && request.repository !== undefined
					? { harness: request.harness, repository: request.repository }
					: undefined;
			const plainHarness = species === "in-house" ? request.harness : undefined;
			const id = hashedId("qorpera.folder-worker/v1", this.#identity.runId, request.operationKey);
			const access = request.access ?? "read";
			const revival = request.revival ?? "batch";
			const goal = workerTextNormal(request.goal ?? "");
			const doneWhen = workerTextNormal(request.definitionOfDone ?? "");
			const briefContext = request.context === undefined ? "" : workerTextNormal(request.context);
			const sources = [...(request.sources ?? [])];
			const brief = written(() =>
				writeWorkerBriefFile({
					id,
					title: request.title ?? "",
					species,
					...coding,
					...(plainHarness ? { harness: plainHarness } : {}),
					access,
					revival,
					dispatchedAt: now,
					followUps: 0,
					followedUpAt: null,
					goal,
					doneWhen,
					context: briefContext || null,
					sources,
					...workerStandingTexts({ species, access, revival }),
					followUp: null,
				}),
			);
			if (todoFolderResult.status === "rejected") throw todoFolderResult.reason;
			const units: CloudCompanyFolderUnit[] = [];
			if (!todoFolderResult.value) units.push({ op: "mkdir", path: where.todoFolder });
			units.push({
				op: "new_folder",
				path: where.folder,
				contents: [{ path: "brief.md", kind: "file", content: { text: brief, mediaType: "text/markdown" } }],
			});
			return this.#commit(
				request,
				context,
				units,
				{
					action: "dispatch",
					folder: where.folder,
					title: request.title ?? "",
					access,
					revival,
					goal,
					doneWhen,
					context: briefContext || null,
					sources,
					...(request.species === undefined ? {} : { species: request.species }),
					...(request.allowSubworkers ? { allowSubworkers: true } : {}),
					...(request.harness === undefined ? {} : { harness: request.harness }),
					...(request.repository === undefined ? {} : { repository: request.repository }),
					...(request.owner === undefined ? {} : { owner: request.owner }),
					...(request.claimedPaths && request.claimedPaths.length > 0
						? { claimedPaths: [...request.claimedPaths] }
						: {}),
				},
				{
					action: "dispatch",
					todoKey: request.todoKey,
					workerKey: request.workerKey,
					title: request.title ?? "",
					goal,
					definitionOfDone: doneWhen,
					context: briefContext,
					sources,
					access,
					revival,
					...(request.species === undefined ? {} : { species: request.species }),
					...(request.allowSubworkers ? { allowSubworkers: true } : {}),
					...(request.harness === undefined ? {} : { harness: request.harness }),
					...(request.repository === undefined ? {} : { repository: { ...request.repository } }),
					...(request.owner === undefined ? {} : { owner: request.owner }),
					...(request.claimedPaths && request.claimedPaths.length > 0
						? { claimedPaths: [...request.claimedPaths] }
						: {}),
				},
				`${where.folder}/brief.md`,
				actionReviewId,
				coding
					? {
							workerId: id,
							harness: coding.harness,
							branch: `qorpera/coding/${id}`,
							repository: coding.repository,
							...(request.claimedPaths && request.claimedPaths.length > 0
								? { claimedPaths: [...request.claimedPaths] }
								: {}),
						}
					: undefined,
			);
		}
		if (request.action === "followup") {
			const actionReviewId = this.#approval(context);
			const briefPath = `${where.folder}/brief.md`;
			const [briefResult, resultsResult] = await Promise.allSettled([
				readStructuredFolderText(
					this.#folder,
					briefPath,
					COMPANY_STATE_FILE_MAX_BYTES,
					signal,
					UNREADABLE_BRIEF,
					"saved",
				),
				readFolderEntry(this.#folder, `${where.folder}/results.md`, signal, "saved"),
			]);
			if (briefResult.status === "rejected") throw briefResult.reason;
			const brief = briefResult.value;
			if (!brief) throw new CloudToolRefusal(NO_WORKER);
			if (resultsResult.status === "rejected") throw resultsResult.reason;
			const results = resultsResult.value;
			const text = workerTextNormal(request.text ?? "");
			const next = written(() => appendWorkerFollowUp(briefPath, brief.text, text, now));
			const units: CloudCompanyFolderUnit[] = [
				{
					op: "write",
					path: briefPath,
					content: { text: next, mediaType: "text/markdown" },
					expectedVersion: brief.entry.version,
				},
			];
			if (results)
				units.push({ op: "delete", path: `${where.folder}/results.md`, expectedVersion: results.version });
			return this.#commit(
				request,
				context,
				units,
				{ action: "followup", folder: where.folder, text, resultsVersion: results?.version ?? null },
				{ action: "followup", todoKey: request.todoKey, workerKey: request.workerKey, text },
				briefPath,
				actionReviewId,
			);
		}
		const resultsPath = `${where.folder}/results.md`;
		const found = await readStructuredFolderText(
			this.#folder,
			resultsPath,
			COMPANY_STATE_FILE_MAX_BYTES,
			signal,
			UNREADABLE_RESULTS,
			"saved",
		);
		const parsed = found ? parseCompanyStateFile(resultsPath, found.text) : null;
		const results: WorkerResultsFile | null =
			parsed?.ok && parsed.file.kind === "worker-results" ? parsed.file : null;
		if (!found || !results)
			throw new CloudToolRefusal(
				"That worker has no report to decide on: a worker that failed or was cancelled without reporting is not decided",
			);
		const decision = request.decision === "accept" ? "accepted" : "rejected";
		if (decision === "accepted" && results.outcome !== "succeeded")
			throw new CloudToolRefusal("Only a succeeded worker's result is accepted: reject it, or follow it up");
		const note = request.note === undefined ? null : workerTextNormal(request.note) || null;
		const { kind: _kind, ...file } = results;
		const next = written(() => writeWorkerResultsFile({ ...file, decision, note }));
		return this.#commit(
			request,
			context,
			[
				{
					op: "write",
					path: resultsPath,
					content: { text: next, mediaType: "text/markdown" },
					expectedVersion: found.entry.version,
				},
			],
			{ action: "decide", folder: where.folder, decision, note },
			{ action: "decide", todoKey: request.todoKey, workerKey: request.workerKey, decision, note },
			resultsPath,
			undefined,
		);
	}

	async report(request: CloudFolderWorkerReport, context: CloudToolContext): Promise<CloudToolContent> {
		const folder = this.#outputFolder;
		const below = folder === undefined ? null : osRelative(folder);
		const match = below === null || folder !== osPath(below) ? null : WORKER_FOLDER.exec(below);
		if (!folder || !match || osPath(`agents/${match[1]}/todos`) !== this.#todos)
			throw new Error("This worker's folder is not known");
		if (!this.#operations.completesFolderCommits) throw new Error("This run cannot complete folder writes");
		const signal = context.signal;
		const resultsPath = `${folder}/results.md`;
		const text = written(() =>
			writeWorkerResultsFile({
				outcome: request.outcome,
				reportedAt: new Date().toISOString(),
				decision: null,
				note: null,
				summary: workerTextNormal(request.summary),
				needs: request.needs === undefined ? null : workerTextNormal(request.needs),
				files: [...(request.outputs ?? [])],
			}),
		);
		const current = await readFolderEntry(this.#folder, resultsPath, signal, "saved");
		const units: CloudCompanyFolderUnit[] = [
			{
				op: "write",
				path: resultsPath,
				content: { text, mediaType: "text/markdown" },
				...(current ? { expectedVersion: current.version } : {}),
			},
		];
		return this.#operations.execute({
			operation: {
				tool: "report_work",
				toolVersion: TOOL_VERSION,
				logicalOperationKey: `worker-report:${request.operationKey}`,
				arguments: {
					outcome: request.outcome,
					summary: workerTextNormal(request.summary),
					...(request.needs === undefined ? {} : { needs: workerTextNormal(request.needs) }),
					outputs: [...(request.outputs ?? [])],
				},
				target: { path: resultsPath },
				requiresCompanyRevision: true,
			},
			authorize: async () => {},
			refused: folderWriterRefusal,
			perform: async (_operation, { receiptId, signal: performSignal }) => {
				const staged = await this.#folder.stage(units, performSignal);
				const committed = await this.#folder.workerCommitStaged(
					`worker-report:${request.operationKey}`,
					staged,
					{ action: "report", folder },
					{ receiptId },
					performSignal,
				);
				const saved = this.#unit(committed, "first");
				const output = cloudToolJsonText({
					schema: "qorpera.worker-report-receipt/v1",
					runId: this.#identity.runId,
					receiptId,
					outcome: saved.outcome,
					...(saved.reason ? { reason: saved.reason } : {}),
					...(saved.problems.length ? { problems: saved.problems } : {}),
					report: { outcome: request.outcome, path: resultsPath },
					next:
						saved.outcome === "saved"
							? "Your report is saved and your parent has it: stop now."
							: "The report was not saved: correct what the problems name and report again with a new operationKey.",
				});
				return { content: { kind: "text", value: output }, folderCommitId: committed.commitId };
			},
			signal,
			...(context.observation ? { observation: context.observation } : {}),
		});
	}

	async status(
		request: CloudFolderWorkerStatus,
		context: CloudToolContext,
		fits: (text: string) => boolean,
	): Promise<CloudToolContent> {
		if (request.todoKey === undefined)
			throw new CloudToolArgumentRefusal(
				"In this company status lists the workers of one todo: name its todoKey (manage_todo list shows your todos)",
			);
		const signal = context.signal;
		const where = this.#where(request.todoKey, request.workerKey);
		let page: CloudCompanyFolderWorkerPage;
		try {
			page = await this.#folder.agentWorkers(
				{
					todoKey: request.todoKey,
					...(request.workerKey === undefined ? {} : { workerKey: request.workerKey }),
					...(request.state === undefined ? {} : { state: request.state }),
					...(request.search === undefined ? {} : { search: request.search }),
					...(request.cursor === undefined ? {} : { cursor: request.cursor }),
				},
				signal,
			);
		} catch (error) {
			if (error instanceof CloudCompanyFolderRpcError && error.code === "P0002")
				throw request.cursor === undefined
					? new CloudToolRefusal(NO_TODO)
					: new CloudToolArgumentRefusal(
							"cursor must be a nextCursor from an earlier page of this todo, unchanged; if it is refused, start again without it",
						);
			return unavailable(error, "read");
		}
		const shown = page.workers;
		const frame = { schema: "qorpera.agent-workers/v1", runId: this.#identity.runId, todoKey: request.todoKey };
		const view = ({ folder, cursor: _cursor, ...worker }: CloudCompanyFolderWorker & { cursor?: string }) => ({
			...worker,
			path: folder,
		});
		if (request.workerKey !== undefined) {
			const one = shown[0];
			const resultsPath = `${where.folder}/results.md`;
			let found: Awaited<ReturnType<CloudCompanyFolderClient["readText"]>> = null;
			if (one) {
				try {
					found = await this.#folder.readText(resultsPath, COMPANY_STATE_FILE_MAX_BYTES, signal);
				} catch (error) {
					if (!(error instanceof CloudCompanyPathNotText)) unavailable(error, "read");
				}
			}
			const parsed = found ? parseCompanyStateFile(resultsPath, found.text) : null;
			const results = parsed?.ok && parsed.file.kind === "worker-results" ? parsed.file : null;
			const renderWorker = (summary: string, needs: string | null, truncated: boolean) =>
				redactCloudWebhookSecrets(
					cloudToolJsonText({
						...frame,
						workers: one
							? [
									{
										...view(one),
										...(results
											? {
													summary,
													needs,
													outputs: results.files,
													results: resultsPath,
													...(truncated ? { resultsTruncated: true } : {}),
												}
											: {}),
									},
								]
							: [],
						moreWorkers: 0,
						nextCursor: null,
					}),
				);
			let output: string;
			if (one && results) {
				const full = renderWorker(results.summary, results.needs, false);
				if (fits(full)) {
					output = full;
				} else {
					const cutSummary = fitCutText(
						results.summary,
						(summary, truncated) => renderWorker(summary, results.needs, truncated),
						fits,
					);
					output =
						fits(cutSummary) || results.needs === null
							? cutSummary
							: fitCutText(results.needs, (needs) => renderWorker("", needs, true), fits);
				}
			} else {
				output = renderWorker("", null, false);
			}
			if (found && results) {
				const released = await releaseToolText({
					folder: this.#folder,
					runId: this.#identity.runId,
					callId: context.callId,
					namespace: RELEASE_NAMESPACE,
					rawOutput: output,
					alreadyRedacted: true,
					reads: [
						{
							path: found.entry.path,
							version: found.entry.version,
							authority: found.entry.authority,
							fileSha256: found.entry.file.fileSha256,
						},
					],
					signal,
				});
				return { kind: "text", value: released };
			}
			return { kind: "text", value: output };
		}
		const render = (count: number) => {
			const left = page.moreWorkers + shown.length - count;
			return cloudToolJsonText({
				...frame,
				workers: shown.slice(0, count).map(view),
				moreWorkers: left,
				nextCursor: left === 0 ? null : (shown[count - 1]?.cursor ?? null),
			});
		};
		const fitted = fitListCount(shown.length, render, fits);
		return { kind: "text", value: fitted.text };
	}

	#approval(context: CloudToolContext): string | undefined {
		return context.actionReviewId;
	}

	#unit(committed: CloudCompanyFolderCommitResult, decisive: "first" | "last") {
		const unit = decisive === "first" ? committed.units[0] : committed.units.at(-1);
		if (!unit) throw new Error("Company folder commit answered no unit");
		return unit;
	}

	async #commit(
		request: CloudFolderWorkerChange,
		context: CloudToolContext,
		units: readonly CloudCompanyFolderUnit[],
		workerRequest: CloudCompanyFolderWorkerRequest,
		args: JsonValue,
		path: string,
		actionReviewId: string | undefined,
		coding?: {
			readonly workerId: string;
			readonly harness: string;
			readonly branch: string;
			readonly repository: CloudCodingRepository;
			readonly claimedPaths?: readonly string[];
		},
	): Promise<CloudToolContent> {
		const folder = workerRequest.folder;
		return this.#operations.execute({
			operation: {
				tool: "manage_worker",
				toolVersion: TOOL_VERSION,
				logicalOperationKey: `worker-file:${request.operationKey}`,
				arguments: args,
				target: { path: folder },
				requiresCompanyRevision: true,
			},
			authorize: async () => {},
			refused: folderWriterRefusal,
			perform: async (_operation, { receiptId, signal: performSignal }) => {
				const staged = await this.#folder.stage(units, performSignal);
				const reviewId =
					actionReviewId === undefined
						? undefined
						: await this.#folder.recordReview(
								{ actionReviewId, tool: "manage_worker", argumentSha256: context.argumentSha256 },
								staged,
								performSignal,
							);
				const committed = await this.#folder.workerCommitStaged(
					`worker-file:${request.operationKey}`,
					staged,
					workerRequest,
					{ ...(reviewId === undefined ? {} : { reviewId }), receiptId },
					performSignal,
				);
				const saved = this.#unit(committed, request.action === "dispatch" ? "last" : "first");
				let overlappingSessions: readonly unknown[] = [];
				if (
					coding &&
					saved.outcome === "saved" &&
					coding.claimedPaths &&
					coding.claimedPaths.length > 0 &&
					typeof this.#folder.codeClaimOverlaps === "function"
				) {
					try {
						overlappingSessions = await this.#folder.codeClaimOverlaps(
							{
								repository: coding.repository,
								claimedPaths: coding.claimedPaths,
								excludeWorkerId: coding.workerId,
							},
							performSignal,
						);
					} catch {
						overlappingSessions = [];
					}
				}
				const output = cloudToolJsonText({
					schema: "qorpera.agent-worker-receipt/v1",
					runId: this.#identity.runId,
					receiptId,
					action: request.action,
					outcome: saved.outcome,
					...(saved.reason ? { reason: saved.reason } : {}),
					...(saved.problems.length ? { problems: saved.problems } : {}),
					todoKey: request.todoKey,
					worker: { workerKey: request.workerKey, path: folder, file: path },
					...(coding && saved.outcome === "saved"
						? {
								coding: {
									phase: "queued",
									harness: coding.harness,
									branch: coding.branch,
									...(coding.claimedPaths ? { claimedPaths: [...coding.claimedPaths] } : {}),
								},
							}
						: {}),
					...(overlappingSessions.length > 0
						? {
								claimOverlapWarning: `Advisory warning: claimedPaths overlap with ${overlappingSessions.length} active coding ${overlappingSessions.length === 1 ? "session" : "sessions"} on this repository; coordinate or narrow scope to avoid merge conflicts.`,
								overlappingSessions: overlappingSessions as unknown as JsonValue,
							}
						: {}),
					next:
						saved.outcome === "saved"
							? request.action === "decide"
								? "Your decision is recorded."
								: coding
									? "The coding session is queued for its machine and starts by itself; its result comes back to you by itself: tell the member in one sentence what is running and end your turn; do not wait or poll."
									: this.#outputFolder
										? "The original agent will receive this worker's report. Finish your own part and call report_work with what you delegated."
										: "The worker starts shortly and its result comes back to you by itself: tell the member in one sentence what is running and end your turn; do not wait or poll."
							: saved.outcome === "conflict"
								? "The worker's files changed since they were read: call again with a new operationKey."
								: "Nothing was changed: say why to the member, or correct the arguments and call again with a new operationKey.",
				});
				return { content: { kind: "text", value: output }, folderCommitId: committed.commitId };
			},
			signal: context.signal,
			...(context.observation ? { observation: context.observation } : {}),
		});
	}

	async #archive(
		request: CloudFolderWorkerChange,
		folder: string,
		context: CloudToolContext,
	): Promise<CloudToolContent> {
		let archived: Awaited<ReturnType<CloudCompanyFolderClient["archiveCodingWorker"]>>;
		try {
			archived = await this.#folder.archiveCodingWorker(
				{ folder, operationKey: request.operationKey },
				context.signal,
			);
		} catch (error) {
			if (error instanceof CloudCompanyFolderRpcError && error.code === "P0002")
				throw new CloudToolRefusal(NO_WORKER);
			if (error instanceof CloudCompanyFolderRpcError && CODING_ARCHIVE_REFUSALS.has(error.detail))
				throw new CloudToolRefusal(
					error.code === "22023"
						? "Only a coding session can be archived: cancel an in-house worker instead"
						: CODING_QUESTION_STALE,
				);
			throw error;
		}
		const { folder: path, ...worker } = archived.worker;
		return {
			kind: "text",
			value: cloudToolJsonText({
				schema: "qorpera.agent-worker-receipt/v1",
				runId: this.#identity.runId,
				receiptId: archived.receiptId,
				action: "archive",
				todoKey: request.todoKey,
				worker: { ...worker, path },
				coding: { phase: archived.phase, archived: archived.archived },
			}),
		};
	}

	async #cancel(
		request: CloudFolderWorkerChange,
		folder: string,
		context: CloudToolContext,
	): Promise<CloudToolContent> {
		let cancelled: Awaited<ReturnType<CloudCompanyFolderClient["cancelWorker"]>>;
		try {
			cancelled = await this.#folder.cancelWorker({ folder, operationKey: request.operationKey }, context.signal);
		} catch (error) {
			if (error instanceof CloudCompanyFolderRpcError && error.code === "P0002")
				throw new CloudToolRefusal(NO_WORKER);
			if (
				error instanceof CloudCompanyFolderRpcError &&
				error.code === "55000" &&
				error.detail === CODING_QUESTION_STALE
			)
				throw new CloudToolRefusal(CODING_QUESTION_STALE);
			throw error;
		}
		const { folder: path, ...worker } = cancelled.worker;
		return {
			kind: "text",
			value: cloudToolJsonText({
				schema: "qorpera.agent-worker-receipt/v1",
				runId: this.#identity.runId,
				receiptId: cancelled.receiptId,
				action: "cancel",
				todoKey: request.todoKey,
				worker: { ...worker, path },
			}),
		};
	}
}
