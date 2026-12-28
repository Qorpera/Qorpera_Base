import {
	COMPANY_STATE_FILE_MAX_BYTES,
	newCompanyStateId,
	osPath,
	parseCompanyStateFile,
	setCompanyStateSettings,
	type TodoFile,
	writeTodoFile,
} from "@qorpera/cloud-client/company-state-files";
import type {
	CloudCompanyFolderClient,
	CloudCompanyFolderFileEntry,
	CloudCompanyFolderUnit,
} from "./cloud-company-folder-client.ts";
import { unavailable } from "./cloud-folder-file-tools.ts";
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
	type CloudToolContent,
	type CloudToolContext,
	CloudToolRefusal,
	cloudToolJsonText,
	redactCloudWebhookSecrets,
} from "./cloud-native-tool-boundary.ts";
import type { CloudNativeToolOperations } from "./cloud-native-tool-operations.ts";

const TODO_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TODO_NAME_BYTES = 64;
const TOOL_VERSION = "folder-v2/1";
const RELEASE_NAMESPACE = "qorpera.todo-release/v1";

export interface CloudFolderTodoListing {
	readonly includeClosed?: boolean;
	readonly todoKey?: string;
	readonly state?: TodoFile["status"];
	readonly search?: string;
	readonly cursor?: string;
}

export interface CloudFolderTodoChange {
	readonly action: "upsert" | "done" | "cancel";
	readonly operationKey: string;
	readonly todoKey: string;
	readonly title?: string;
	readonly detail?: string;
	readonly state?: "open" | "blocked";
}

interface CurrentTodo {
	readonly entry: CloudCompanyFolderFileEntry;
	readonly text: string;
	readonly todo: TodoFile;
}

const UNREADABLE_TODO = "That todo's file does not read as a todo; correct it with the file tools first";

const closed = (status: TodoFile["status"]) => status === "done" || status === "cancelled";

export class CloudFolderTodos {
	readonly #folder: CloudCompanyFolderClient;
	readonly #operations: CloudNativeToolOperations;
	readonly #identity: CloudNativeToolIdentity;
	readonly #todos: string;

	constructor(options: {
		folder: CloudCompanyFolderClient;
		operations: CloudNativeToolOperations;
		identity: CloudNativeToolIdentity;
		handle: string;
	}) {
		this.#folder = options.folder;
		this.#operations = options.operations;
		this.#identity = options.identity;
		this.#todos = osPath(`agents/${options.handle}/todos`);
	}

	path(todoKey: string): string {
		if (!TODO_NAME.test(todoKey) || Buffer.byteLength(todoKey) > TODO_NAME_BYTES)
			throw new CloudToolRefusal(
				"In this company a todoKey is the todo's file name: lowercase letters, digits and single hyphens, at most 64 characters",
			);
		return `${this.#todos}/${todoKey}.md`;
	}

	async list(
		request: CloudFolderTodoListing,
		context: CloudToolContext,
		fits: (text: string) => boolean,
	): Promise<CloudToolContent> {
		const signal = context.signal;
		const frame = { schema: "qorpera.agent-todos/v1", runId: this.#identity.runId };
		if (request.todoKey !== undefined) {
			const path = this.path(request.todoKey);
			const found = await readStructuredFolderText(
				this.#folder,
				path,
				COMPANY_STATE_FILE_MAX_BYTES,
				signal,
				UNREADABLE_TODO,
				"read",
			);
			const parsed = found ? parseCompanyStateFile(path, found.text) : null;
			const todo = parsed?.ok && parsed.file.kind === "todo" ? parsed.file : null;
			if (found && !todo) throw new CloudToolRefusal(UNREADABLE_TODO);
			if (!found || !todo) {
				return {
					kind: "text",
					value: cloudToolJsonText({
						...frame,
						todos: [],
						moreTodos: 0,
						nextCursor: null,
					}),
				};
			}
			const todoKey = request.todoKey;
			const output = fitCutText(
				todo.detail,
				(detail, detailTruncated) =>
					redactCloudWebhookSecrets(
						cloudToolJsonText({
							...frame,
							todos: [
								{
									todoKey,
									title: todo.title,
									state: todo.status,
									detail,
									...(detailTruncated ? { detailTruncated: true } : {}),
									path: found.entry.path,
									version: found.entry.version,
									updatedAt: found.entry.updatedAt,
								},
							],
							moreTodos: 0,
							nextCursor: null,
						}),
					),
				fits,
			);
			const releasedText = await releaseToolText({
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
			return { kind: "text", value: releasedText };
		}
		let page: Awaited<ReturnType<CloudCompanyFolderClient["agentTodos"]>>;
		try {
			page = await this.#folder.agentTodos(
				{
					...(request.includeClosed ? { includeClosed: true } : {}),
					...(request.state ? { state: request.state } : {}),
					...(request.search ? { search: request.search } : {}),
					...(request.cursor ? { cursor: request.cursor } : {}),
				},
				signal,
			);
		} catch (error) {
			return unavailable(error, "read");
		}
		const render = (count: number) => {
			const left = page.moreTodos + page.todos.length - count;
			return cloudToolJsonText({
				...frame,
				todos: page.todos.slice(0, count).map(({ cursor: _cursor, ...todo }) => todo),
				moreTodos: left,
				nextCursor: left === 0 ? null : (page.todos[count - 1]?.cursor ?? null),
			});
		};
		const fitted = fitListCount(page.todos.length, render, fits);
		return { kind: "text", value: fitted.text };
	}

	async change(request: CloudFolderTodoChange, context: CloudToolContext): Promise<CloudToolContent> {
		const signal = context.signal;
		const path = this.path(request.todoKey);
		if (!this.#operations.completesFolderCommits) throw new Error("This run cannot complete folder writes");
		const found = await readStructuredFolderText(
			this.#folder,
			path,
			COMPANY_STATE_FILE_MAX_BYTES,
			signal,
			UNREADABLE_TODO,
			"saved",
		);
		let current: CurrentTodo | null = null;
		if (found) {
			const parsed = parseCompanyStateFile(path, found.text);
			if (!parsed?.ok || parsed.file.kind !== "todo") throw new CloudToolRefusal(UNREADABLE_TODO);
			current = { entry: found.entry, text: found.text, todo: parsed.file };
		}
		let text: string;
		let todo: Omit<TodoFile, "kind" | "id" | "requestedBy">;
		if (request.action === "upsert") {
			if (current && closed(current.todo.status))
				throw new CloudToolRefusal(
					"That todo is closed, and a closed todo is not opened again: upsert it under a new todoKey",
				);
			todo = { title: request.title ?? "", status: request.state ?? "open", detail: request.detail ?? "" };
			text = writeTodoFile({
				id: current?.todo.id ?? newCompanyStateId(),
				requestedBy: current ? current.todo.requestedBy : this.#identity.requesterUserId,
				...todo,
			});
		} else {
			if (!current) throw new CloudToolRefusal("You have no todo with that todoKey");
			const status = request.action === "done" ? "done" : "cancelled";
			if (closed(current.todo.status) && current.todo.status !== status)
				throw new CloudToolRefusal("That todo is already closed the other way");
			todo = { title: current.todo.title, status, detail: current.todo.detail };
			text = setCompanyStateSettings(current.text, { status });
		}
		const units: CloudCompanyFolderUnit[] = [];
		if (!current && !(await readFolderEntry(this.#folder, this.#todos, signal, "saved")))
			units.push({ op: "mkdir", path: this.#todos });
		units.push({
			op: "write",
			path,
			content: { text, mediaType: "text/markdown" },
			...(current ? { expectedVersion: current.entry.version } : {}),
		});
		return this.#operations.execute({
			operation: {
				tool: "manage_todo",
				toolVersion: TOOL_VERSION,
				logicalOperationKey: `todo:${request.operationKey}`,
				arguments:
					request.action === "upsert"
						? {
								action: request.action,
								todoKey: request.todoKey,
								title: todo.title,
								detail: todo.detail,
								state: todo.status,
							}
						: { action: request.action, todoKey: request.todoKey },
				target: { path },
				requiresCompanyRevision: true,
			},
			authorize: async () => {},
			refused: folderWriterRefusal,
			perform: async (_operation, { receiptId, signal: performSignal }) => {
				const committed = await this.#folder.commit(
					`todo-file:${request.operationKey}`,
					units,
					{ receiptId },
					performSignal,
				);
				const written = committed.units.at(-1);
				if (!written) throw new Error("Company folder commit answered no unit");
				const rawOutput = cloudToolJsonText({
					schema: "qorpera.agent-todo-receipt/v1",
					runId: this.#identity.runId,
					receiptId,
					action: request.action,
					outcome: written.outcome,
					...(written.reason ? { reason: written.reason } : {}),
					...(written.problems.length ? { problems: written.problems } : {}),
					...(written.outcome === "conflict"
						? {
								next: "The todo changed since it was read: read it again and call once more with a new operationKey",
							}
						: {}),
					todo: {
						todoKey: request.todoKey,
						title: todo.title,
						detail: todo.detail,
						state: written.outcome === "saved" ? todo.status : (current?.todo.status ?? null),
						path,
						version: written.outcome === "saved" ? written.version : (current?.entry.version ?? null),
					},
				});
				const output =
					current && (request.action !== "upsert" || written.outcome !== "saved")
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
										version: current.entry.version,
										authority: current.entry.authority,
										fileSha256: current.entry.file.fileSha256,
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
	}
}
