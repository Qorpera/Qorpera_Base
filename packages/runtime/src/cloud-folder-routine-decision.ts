import {
	COMPANY_STATE_FILE_MAX_BYTES,
	type CompanyStateSetting,
	canonicalCompanyStateInstant,
	osPath,
	parseCompanyStateFile,
	type RoutineFile,
	setCompanyStateSettings,
	writeRoutineFile,
} from "@qorpera/cloud-client/company-state-files";
import type { CloudCompanyFolderClient, CloudCompanyFolderFileEntry } from "./cloud-company-folder-client.ts";
import { CloudCompanyPathNotText } from "./cloud-company-path-gateway.ts";
import { unavailable } from "./cloud-folder-file-tools.ts";
import { invalidMessage } from "./cloud-folder-hiring.ts";
import { folderWriterRefusal, releaseToolText } from "./cloud-folder-writer-shared.ts";
import type { CloudNativeToolIdentity } from "./cloud-native-tool-authority.ts";
import {
	CloudToolArgumentRefusal,
	type CloudToolContent,
	type CloudToolContext,
	CloudToolRefusal,
	cloudToolJsonText,
} from "./cloud-native-tool-boundary.ts";
import type { CloudNativeToolOperations } from "./cloud-native-tool-operations.ts";
import { cloudRoutineAgentOffsetMinutes, cloudRoutineSpreadInstant } from "./cloud-routine-pace.ts";

const TOOL_VERSION = "folder-v2/1";
const RELEASE_NAMESPACE = "qorpera.routine-release/v1";
const RENAME_SCAN_CONCURRENCY = 6;

export interface CloudFolderRoutineDecisionRequest {
	readonly action: "next" | "conclude";
	readonly operationKey: string;
	readonly at?: string;
	readonly intent?: string;
	readonly title?: string;
	readonly effort?: string;
	readonly report?: "optional" | "required" | "silent";
	readonly summary?: string;
	readonly after?: string;
}

const AGAIN = "decide again with a new operationKey";
const UNREADABLE = "This run's routine file does not read as a routine; a member must correct it";

interface Located {
	readonly path: string;
	readonly routineKey: string;
	readonly found: { entry: CloudCompanyFolderFileEntry; text: string };
	readonly routine: RoutineFile;
}

const INVALID = "This decision cannot be saved as the routine's file";
const PLACEHOLDER: Omit<RoutineFile, "kind"> = {
	id: "00000000-0000-4000-8000-000000000000",
	title: "Routine",
	status: "active",
	trigger: { when: "once", at: "2030-01-01T00:00:00Z" },
	timezone: "Europe/Copenhagen",
	ends: null,
	runs: null,
	quiet: null,
	effort: "medium",
	reply: "optional",
	conclusion: null,
	instructions: "Routine.",
};

function problemsOf(path: string, text: string): readonly { message: string }[] {
	const parsed = parseCompanyStateFile(path, text);
	if (!parsed) return [{ message: `${path} is not a company state file` }];
	return parsed.ok ? [] : parsed.problems;
}

export class CloudFolderRoutineDecision {
	readonly #folder: CloudCompanyFolderClient;
	readonly #operations: CloudNativeToolOperations;
	readonly #identity: CloudNativeToolIdentity;
	readonly #routines: string;
	readonly #routineKey: string;
	readonly #routineId: string;

	constructor(options: {
		folder: CloudCompanyFolderClient;
		operations: CloudNativeToolOperations;
		identity: CloudNativeToolIdentity;
		handle: string;
		routineKey: string;
		routineId: string;
	}) {
		this.#folder = options.folder;
		this.#operations = options.operations;
		this.#identity = options.identity;
		this.#routineKey = options.routineKey;
		this.#routineId = options.routineId;
		this.#routines = osPath(`agents/${options.handle}/routines`);
	}

	check(request: CloudFolderRoutineDecisionRequest): void {
		if (request.action !== "next" || (request.title === undefined && request.intent === undefined)) return;
		const problems = problemsOf(
			`${this.#routines}/routine.md`,
			writeRoutineFile({
				...PLACEHOLDER,
				title: request.title ?? PLACEHOLDER.title,
				instructions: request.intent?.trim() ?? PLACEHOLDER.instructions,
			}),
		);
		if (problems.length) throw new CloudToolArgumentRefusal(invalidMessage(problems, INVALID));
	}

	async #locate(signal: AbortSignal): Promise<Located | null> {
		const at = async (routineKey: string, own: boolean): Promise<Located | null> => {
			const path = `${this.#routines}/${routineKey}.md`;
			let found: Awaited<ReturnType<CloudCompanyFolderClient["readText"]>>;
			try {
				found = await this.#folder.readText(path, COMPANY_STATE_FILE_MAX_BYTES, signal);
			} catch (error) {
				if (error instanceof CloudCompanyPathNotText) {
					if (own) throw new CloudToolRefusal(UNREADABLE);
					return null;
				}
				return unavailable(error, "saved");
			}
			if (!found) return null;
			const parsed = parseCompanyStateFile(path, found.text);
			if (!parsed?.ok || parsed.file.kind !== "routine") {
				if (own) throw new CloudToolRefusal(UNREADABLE);
				return null;
			}
			return { path, routineKey, found, routine: parsed.file as RoutineFile };
		};
		const first = await at(this.#routineKey, true);
		if (first?.routine.id === this.#routineId) return first;
		let after: string | undefined;
		for (;;) {
			let page: Awaited<ReturnType<CloudCompanyFolderClient["list"]>>;
			try {
				page = await this.#folder.list(this.#routines, after === undefined ? {} : { after }, signal);
			} catch (error) {
				return unavailable(error, "saved");
			}
			const keys: string[] = [];
			for (const entry of page.entries) {
				const name = entry.path.slice(this.#routines.length + 1);
				if (entry.kind !== "file" || !name.endsWith(".md") || name === `${this.#routineKey}.md`) continue;
				keys.push(name.slice(0, -3));
			}
			for (let start = 0; start < keys.length; start += RENAME_SCAN_CONCURRENCY) {
				const batch = await Promise.all(
					keys.slice(start, start + RENAME_SCAN_CONCURRENCY).map((key) => at(key, false)),
				);
				const match = batch.find((moved) => moved?.routine.id === this.#routineId);
				if (match) return match;
			}
			if (page.next === null) return null;
			after = page.next;
		}
	}

	async decide(
		request: CloudFolderRoutineDecisionRequest,
		context: CloudToolContext,
	): Promise<{ content: CloudToolContent; decided: boolean }> {
		const signal = context.signal;
		if (!this.#operations.completesFolderCommits) throw new Error("This run cannot complete folder writes");
		const located = await this.#locate(signal);
		if (!located) return this.#settled(null);
		const { found, routine, path, routineKey } = located;
		if (
			routine.status !== "active" ||
			routine.trigger.when !== "once" ||
			(routine.ends !== null && Date.parse(routine.ends) <= Date.now())
		) {
			const settled = this.#settled(located);
			const released = await releaseToolText({
				folder: this.#folder,
				runId: this.#identity.runId,
				callId: context.callId,
				namespace: RELEASE_NAMESPACE,
				rawOutput: String(settled.content.value),
				reads: [
					{
						path,
						version: found.entry.version,
						authority: found.entry.authority,
						fileSha256: found.entry.file.fileSha256,
					},
				],
				signal,
			});
			return { content: { kind: "text", value: released }, decided: true };
		}
		const title = request.title !== undefined && request.title !== routine.title ? request.title : undefined;
		const instructions =
			request.intent !== undefined && request.intent.trim() !== routine.instructions
				? request.intent.trim()
				: undefined;
		const rewrite = title !== undefined || instructions !== undefined;
		if (rewrite && request.action === "conclude")
			throw new CloudToolRefusal("A conclusion keeps the routine's title and instructions: conclude without them");
		const actionReviewId = context.actionReviewId;
		let text: string;
		const spread = cloudRoutineSpreadInstant(
			request.at ?? "",
			cloudRoutineAgentOffsetMinutes(this.#identity.staffAgentId),
			routine.ends,
		);
		const at = canonicalCompanyStateInstant(spread) ?? spread;
		if (request.action === "conclude") {
			const conclusion = (request.summary ?? "").replace(/\s+/g, " ").trim();
			text = setCompanyStateSettings(found.text, { status: "concluded", conclusion });
		} else {
			if (routine.ends && Date.parse(at) >= Date.parse(routine.ends))
				throw new CloudToolRefusal(`The routine ends at ${routine.ends}. Choose an earlier time or conclude it.`);
			if (rewrite) {
				const { kind: _kind, ...kept } = routine;
				text = writeRoutineFile({
					...kept,
					title: title ?? routine.title,
					instructions: instructions ?? routine.instructions,
					trigger: request.after === undefined ? { when: "once", at } : { when: "once", at, after: request.after },
					effort: (request.effort as RoutineFile["effort"] | undefined) ?? routine.effort,
					reply: request.report ?? routine.reply,
				});
				const problems = problemsOf(path, text);
				if (problems.length) throw new CloudToolRefusal(invalidMessage(problems, INVALID));
			} else {
				const changes: Record<string, CompanyStateSetting> = { at, after: request.after ?? null };
				if (request.effort !== undefined) changes.effort = request.effort;
				if (request.report !== undefined) changes.reply = request.report;
				text = setCompanyStateSettings(found.text, changes);
			}
		}
		const units = [
			{
				op: "write" as const,
				path,
				content: { text, mediaType: "text/markdown" },
				expectedVersion: found.entry.version,
			},
		];
		const content = await this.#operations.execute({
			operation: {
				tool: "decide_routine",
				toolVersion: TOOL_VERSION,
				logicalOperationKey: `decide:${request.operationKey}`,
				arguments: { ...request },
				target: { path: `${this.#routines}/${this.#routineKey}.md` },
				requiresCompanyRevision: true,
			},
			authorize: async () => {},
			refused: folderWriterRefusal,
			perform: async (_operation, { receiptId, signal: performSignal }) => {
				let committed: Awaited<ReturnType<CloudCompanyFolderClient["commit"]>>;
				if (rewrite && actionReviewId) {
					const staged = await this.#folder.stage(units, performSignal);
					const reviewId = await this.#folder.recordReview(
						{ actionReviewId, tool: "decide_routine", argumentSha256: context.argumentSha256 },
						staged,
						performSignal,
					);
					committed = await this.#folder.commitStaged(
						`decide-file:${request.operationKey}`,
						staged,
						{ reviewId, receiptId },
						performSignal,
					);
				} else
					committed = await this.#folder.commit(
						`decide-file:${request.operationKey}`,
						units,
						{ receiptId },
						performSignal,
					);
				const written = committed.units[0];
				if (!written) throw new Error("Company folder commit answered no unit");
				const value =
					written.outcome === "saved"
						? {
								schema: "qorpera.agent-routine-receipt/v1",
								runId: this.#identity.runId,
								receiptId,
								action: request.action === "next" ? "upsert" : "conclude",
								routine: {
									routineKey,
									path,
									version: written.version,
									status: request.action === "next" ? "active" : "concluded",
									...(request.action === "next"
										? { at }
										: { conclusion: (request.summary ?? "").replace(/\s+/g, " ").trim() }),
									...(title !== undefined ? { title } : {}),
									...(instructions !== undefined ? { instructionsChanged: true } : {}),
								},
							}
						: !rewrite && written.outcome === "denied" && written.reason === "review_required"
							? this.#settledValue(located)
							: {
									schema: "qorpera.agent-routine-decision/v1",
									runId: this.#identity.runId,
									state: "refused",
									reason:
										written.outcome === "conflict"
											? `The routine's file changed since it was read: ${AGAIN}`
											: written.problems.length
												? `${written.problems.map((problem) => problem.message).join("; ")}: ${AGAIN}`
												: written.outcome === "waiting_for_review"
													? `The change waits for a member's review and is not the decision: ${AGAIN}`
													: rewrite && written.reason === "review_required"
														? "The new title or instructions were not saved, and neither was the decision: decide again with a new operationKey, without intent or title"
														: written.reason === "review_denied"
															? `A member declined this change: ${AGAIN}`
															: written.outcome === "denied"
																? "This run may not change its routine's file; tell the member"
																: `Not saved (${written.reason ?? written.outcome}): ${AGAIN}`,
								};
				const rawOutput = cloudToolJsonText(value);
				const output =
					value.state === "settled" || routineKey !== this.#routineKey
						? await releaseToolText({
								folder: this.#folder,
								runId: this.#identity.runId,
								callId: context.callId,
								namespace: RELEASE_NAMESPACE,
								releaseIdOverride: receiptId,
								rawOutput,
								reads: [
									{
										path,
										version: found.entry.version,
										authority: found.entry.authority,
										fileSha256: found.entry.file.fileSha256,
									},
								],
								signal: performSignal,
								mapError: false,
							})
						: rawOutput;
				return { content: { kind: "text", value: output }, folderCommitId: committed.commitId };
			},
			signal,
			...(context.observation ? { observation: context.observation } : {}),
		});
		const value = JSON.parse(content.kind === "text" ? content.value : "{}") as { schema?: unknown; state?: unknown };
		return {
			content,
			decided: value.schema === "qorpera.agent-routine-receipt/v1" || value.state === "settled",
		};
	}

	#settledValue(located: Located | null) {
		return {
			schema: "qorpera.agent-routine-decision/v1",
			runId: this.#identity.runId,
			state: "settled",
			routine:
				located === null
					? { routineKey: this.#routineKey, status: "retired" }
					: {
							routineKey: located.routineKey,
							path: located.path,
							title: located.routine.title,
							status: located.routine.status,
						},
		};
	}

	#settled(located: Located | null): { content: CloudToolContent; decided: boolean } {
		return { content: { kind: "text", value: cloudToolJsonText(this.#settledValue(located)) }, decided: true };
	}
}
