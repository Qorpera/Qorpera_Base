import { createHash } from "node:crypto";
import {
	type AgentFigure,
	type AgentFile,
	COMPANY_STATE_FILE_MAX_BYTES,
	COMPANY_STATE_RESERVED_AGENT_NAMES,
	freeCompanyStateName,
	isCompanyStateName,
	osPath,
	parseCompanyStateFile,
	setCompanyStateSettings,
	writeAgentFile,
	writeTodoFile,
} from "@qorpera/cloud-client/company-state-files";
import {
	type CloudCompanyFolderClient,
	type CloudCompanyFolderFileEntry,
	type CloudCompanyFolderUnit,
	sha256Hex,
} from "./cloud-company-folder-client.ts";
import { CloudCompanyPathNotText } from "./cloud-company-path-gateway.ts";
import { unavailable } from "./cloud-folder-file-tools.ts";
import { folderWriterRefusal } from "./cloud-folder-writer-shared.ts";
import type { CloudNativeToolIdentity } from "./cloud-native-tool-authority.ts";
import {
	CloudToolArgumentRefusal,
	type CloudToolContent,
	type CloudToolContext,
	CloudToolRefusal,
	cloudToolJsonText,
} from "./cloud-native-tool-boundary.ts";
import type { CloudNativeToolOperations } from "./cloud-native-tool-operations.ts";

const TOOL_VERSION = "folder-v2/1";
const TITLE_BYTES = 200;
const AGENT_FOLDERS = ["memory", "skills", "routines", "todos"] as const;
const FIRST_TODO = "todos/first-assignment.md";
const MAX_AGENTS = 10_000;

export interface CloudFolderHire {
	readonly operationKey: string;
	readonly name: string;
	readonly role: string;
	readonly jobDescription: string;
	readonly firstAssignment: string;
	readonly figure: AgentFigure;
}

export type CloudFolderTeamMember = Omit<CloudFolderHire, "operationKey">;

export interface CloudFolderTeamHire {
	readonly operationKey: string;
	readonly hires: readonly CloudFolderTeamMember[];
}

export const TEAM_HIRES_MIN = 2;
export const TEAM_HIRES_MAX = 12;

const teamKey = (operationKey: string, index: number) => `${operationKey}:${index}`;

function agentUnit(root: string, files: { agent: string; todo: string }): CloudCompanyFolderUnit {
	return {
		op: "new_folder",
		path: root,
		contents: [
			{ path: "agent.md", kind: "file", content: { text: files.agent, mediaType: "text/markdown" } },
			...AGENT_FOLDERS.map((path) => ({ path, kind: "folder" as const })),
			{ path: FIRST_TODO, kind: "file", content: { text: files.todo, mediaType: "text/markdown" } },
		],
	};
}

function sameName(name: string): string {
	return name.trim().normalize("NFC").toLocaleLowerCase("en");
}

function plainMessage(message: string): string {
	return message.replace(/[^\u0020-\u007e\u00c0-\u00ff]/g, "-");
}

export function hashedId(namespace: string, runId: string, operationKey: string): string {
	const hex = createHash("sha256").update(`${namespace}:${runId}:${operationKey}`).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((Number.parseInt(hex[16] ?? "0", 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function titleOf(assignment: string): string {
	const line = (assignment.split(/\r?\n/).find((item) => item.trim()) ?? "")
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	let title = "";
	for (const character of line) {
		if (Buffer.byteLength(title + character) > TITLE_BYTES) break;
		title += character;
	}
	return title.trim() || "First assignment";
}

export function invalidMessage(
	problems: readonly { message: string }[],
	opening = "This hire cannot be saved as the company's files",
): string {
	let message = opening;
	for (const problem of problems) {
		const next = `${message}${message.includes(":") ? ";" : ":"} ${problem.message}`;
		if (Buffer.byteLength(next) > 900) break;
		message = next;
	}
	return message;
}

function hireFiles(request: CloudFolderTeamMember, agentId: string, todoId: string, requesterUserId: string) {
	return {
		agent: writeAgentFile({
			id: agentId,
			name: request.name,
			role: request.role,
			agentKind: "agent",
			status: "active",
			colour: null,
			figure: request.figure,
			model: null,
			effort: null,
			instructions: request.jobDescription,
		}),
		todo: writeTodoFile({
			id: todoId,
			title: titleOf(request.firstAssignment),
			status: "open",
			requestedBy: requesterUserId,
			detail: request.firstAssignment,
		}),
	};
}

function problemsOf(root: string, files: { agent: string; todo: string }): { message: string }[] {
	const problems: { message: string }[] = [];
	for (const [path, text] of [
		[`${root}/agent.md`, files.agent],
		[`${root}/${FIRST_TODO}`, files.todo],
	] as const) {
		const parsed = parseCompanyStateFile(path, text);
		if (!parsed) problems.push({ message: `${path} is not a company state file` });
		else if (!parsed.ok) problems.push(...parsed.problems);
	}
	return problems;
}

const PLACEHOLDER_ID = "00000000-0000-4000-8000-000000000000";

export interface CloudFolderRoleEnd {
	readonly operationKey: string;
	readonly agent: string;
	readonly reason: string;
}

const endRoleKey = (request: CloudFolderRoleEnd) => `end-role:${request.operationKey}`;

async function roleOf(
	folder: CloudCompanyFolderClient,
	identity: CloudNativeToolIdentity,
	handle: string,
	signal: AbortSignal,
): Promise<{ entry: CloudCompanyFolderFileEntry; text: string; agent: AgentFile; path: string }> {
	const path = osPath(`agents/${handle}/agent.md`);
	const none = () =>
		new CloudToolRefusal(`No agent has the folder ${osPath(`agents/${handle}`)}: agent is its folder name there`);
	if (!isCompanyStateName(handle) || (COMPANY_STATE_RESERVED_AGENT_NAMES as readonly string[]).includes(handle))
		throw none();
	let found: Awaited<ReturnType<CloudCompanyFolderClient["readText"]>>;
	try {
		found = await folder.readText(path, COMPANY_STATE_FILE_MAX_BYTES, signal);
	} catch (error) {
		if (error instanceof CloudCompanyPathNotText) throw none();
		return unavailable(error, "saved");
	}
	const parsed = found ? parseCompanyStateFile(path, found.text) : null;
	if (!found || !parsed?.ok || parsed.file.kind !== "agent") throw none();
	const agent = parsed.file;
	if (agent.agentKind === "co-founder") throw new CloudToolRefusal("The Co-Founder's role does not end");
	if (agent.id === identity.staffAgentId) throw new CloudToolRefusal("An agent does not end its own role");
	return { entry: found.entry, text: found.text, agent, path };
}

export class CloudFolderHiring {
	readonly #folder: CloudCompanyFolderClient;
	readonly #operations: CloudNativeToolOperations;
	readonly #identity: CloudNativeToolIdentity;

	constructor(options: {
		folder: CloudCompanyFolderClient;
		operations: CloudNativeToolOperations;
		identity: CloudNativeToolIdentity;
	}) {
		this.#folder = options.folder;
		this.#operations = options.operations;
		this.#identity = options.identity;
	}

	check(request: CloudFolderHire): void {
		const problems = problemsOf(
			osPath("agents/agent"),
			hireFiles(request, PLACEHOLDER_ID, PLACEHOLDER_ID, this.#identity.requesterUserId),
		);
		if (problems.length) throw new CloudToolArgumentRefusal(invalidMessage(problems));
	}

	async #refuseEnded(request: CloudFolderRoleEnd, agent: AgentFile, signal: AbortSignal): Promise<void> {
		if (agent.status !== "archived") return;
		let exists: boolean;
		try {
			exists = await this.#folder.runReceiptExists(`end_role:${endRoleKey(request)}`, signal);
		} catch (error) {
			return unavailable(error, "saved");
		}
		if (!exists) throw new CloudToolRefusal(`${agent.name}'s role has already ended`);
	}

	async prepareEndRole(
		request: CloudFolderRoleEnd,
		signal: AbortSignal,
	): Promise<CloudFolderRoleEnd & { readonly name: string; readonly ended?: true }> {
		const role = await roleOf(this.#folder, this.#identity, request.agent, signal);
		await this.#refuseEnded(request, role.agent, signal);
		return {
			...request,
			name: role.agent.name,
			...(role.agent.status === "archived" ? { ended: true as const } : {}),
		};
	}

	async endRole(request: CloudFolderRoleEnd, context: CloudToolContext): Promise<CloudToolContent> {
		const signal = context.signal;
		if (!this.#operations.completesFolderCommits) throw new Error("This run cannot complete folder writes");
		const actionReviewId = context.actionReviewId;
		if (!actionReviewId)
			throw new CloudToolRefusal(
				"Ending a role needs the automatic review's approval of this call, and it has none: call again, and if this repeats tell the member",
			);
		const role = await roleOf(this.#folder, this.#identity, request.agent, signal);
		await this.#refuseEnded(request, role.agent, signal);
		const name = role.agent.name;
		const folder = osPath(`agents/${request.agent}`);
		const units: CloudCompanyFolderUnit[] = [
			{
				op: "write",
				path: role.path,
				content: { text: setCompanyStateSettings(role.text, { status: "archived" }), mediaType: "text/markdown" },
				expectedVersion: role.entry.version,
			},
		];
		return this.#operations.execute({
			operation: {
				tool: "end_role",
				toolVersion: TOOL_VERSION,
				logicalOperationKey: endRoleKey(request),
				arguments: { agent: request.agent, reason: request.reason },
				target: { agentId: role.agent.id },
				requiresCompanyRevision: true,
			},
			authorize: async () => {},
			refused: folderWriterRefusal,
			perform: async (_operation, { receiptId, signal: performSignal }) => {
				const staged = await this.#folder.stage(units, performSignal);
				const reviewId = await this.#folder.recordReview(
					{ actionReviewId, tool: "end_role", argumentSha256: context.argumentSha256 },
					staged,
					performSignal,
				);
				const committed = await this.#folder.commitStaged(
					`end-role:${request.operationKey}`,
					staged,
					{ reviewId, receiptId },
					performSignal,
				);
				const saved = committed.units[0];
				if (!saved) throw new Error("Company folder commit answered no unit");
				const output = cloudToolJsonText({
					schema: "qorpera.agent-role-end-receipt/v1",
					runId: this.#identity.runId,
					receiptId,
					outcome: saved.outcome,
					...(saved.reason ? { reason: saved.reason } : {}),
					...(saved.problems.length ? { problems: saved.problems } : {}),
					agent: { id: role.agent.id, name, folder },
					next:
						saved.outcome === "saved"
							? `${name}'s role has ended. The platform now pauses its routines and closes its threads by itself; its files stay, and a member can bring it back. Tell the founders who and why.`
							: saved.outcome === "conflict"
								? `${folder}/agent.md changed since it was read: read it again and call once more with a new operationKey.`
								: saved.outcome === "waiting_for_review"
									? "Ending the role waits for a member's approval: do not call again; tell the member it is waiting for them."
									: "Nothing changed: say why to the member, or correct the call and repeat it with a new operationKey.",
				});
				return { content: { kind: "text", value: output }, folderCommitId: committed.commitId };
			},
			signal,
			...(context.observation ? { observation: context.observation } : {}),
		});
	}

	async hire(request: CloudFolderHire, context: CloudToolContext): Promise<CloudToolContent> {
		const signal = context.signal;
		if (!this.#operations.completesFolderCommits) throw new Error("This run cannot complete folder writes");
		const actionReviewId = context.actionReviewId;
		if (!actionReviewId)
			throw new CloudToolRefusal(
				"A hire needs the automatic review's approval of this call, and it has none: call again, and if this repeats tell the member",
			);
		const runId = this.#identity.runId;
		const agentId = hashedId("qorpera.folder-hire/v1", runId, request.operationKey);
		const files = hireFiles(
			request,
			agentId,
			hashedId("qorpera.folder-hire-todo/v1", runId, request.operationKey),
			this.#identity.requesterUserId,
		);
		let listing: Awaited<ReturnType<CloudCompanyFolderClient["listAll"]>>;
		try {
			listing = await this.#folder.listAll(osPath("agents"), { maxEntries: MAX_AGENTS }, signal);
		} catch (error) {
			return unavailable(error, "saved");
		}
		const taken = new Set<string>(COMPANY_STATE_RESERVED_AGENT_NAMES);
		for (const entry of listing.entries) taken.add((entry.path.split("/").at(-1) ?? "").toLowerCase());
		const handle = freeCompanyStateName(request.name, "agent", taken);
		const root = osPath(`agents/${handle}`);
		const problems = problemsOf(root, files);
		if (problems.length) throw new CloudToolRefusal(invalidMessage(problems));
		const units: CloudCompanyFolderUnit[] = [agentUnit(root, files)];
		return this.#operations.execute({
			operation: {
				tool: "hire_agent",
				toolVersion: TOOL_VERSION,
				logicalOperationKey: `hire:${request.operationKey}`,
				arguments: {
					name: request.name,
					role: request.role,
					jobDescription: request.jobDescription,
					firstAssignment: request.firstAssignment,
					figure: request.figure,
				},
				target: { agentId },
				requiresCompanyRevision: true,
			},
			authorize: async () => {},
			refused: folderWriterRefusal,
			perform: async (_operation, { receiptId, signal: performSignal }) => {
				const staged = await this.#folder.stage(units, performSignal);
				const reviewId = await this.#folder.recordReview(
					{ actionReviewId, tool: "hire_agent", argumentSha256: context.argumentSha256 },
					staged,
					performSignal,
				);
				const committed = await this.#folder.commitStaged(
					`hire-folder:${request.operationKey}`,
					staged,
					{ reviewId, receiptId },
					performSignal,
				);
				const saved = committed.units[0];
				if (!saved) throw new Error("Company folder commit answered no unit");
				const output = cloudToolJsonText({
					schema: "qorpera.agent-hire-receipt/v2",
					runId,
					receiptId,
					outcome: saved.outcome,
					...(saved.reason ? { reason: saved.reason } : {}),
					...(saved.problems.length ? { problems: saved.problems } : {}),
					agent: { id: agentId, name: request.name, role: request.role, folder: root },
					next:
						saved.outcome === "saved"
							? `${request.name} is hired. The first assignment is an open todo in ${root}/todos, and the platform starts ${request.name} on it by itself, usually within a minute: no start message is needed. Tell the member who you hired and why. To give ${request.name} more than the assignment says, or if ${request.name} has not begun after a few minutes, use send_coworker_message with priority true (recipientStaffId ${agentId}); a message sent while ${request.name} is still starting waits for it.`
							: saved.outcome === "conflict"
								? `${root} is taken: call again with a new operationKey, and if this repeats, choose a slightly different name.`
								: saved.outcome === "waiting_for_review"
									? "The hire waits for a member's approval: do not hire again; tell the member it is waiting for them."
									: "Nothing was hired: say why to the member, or correct the arguments and call again with a new operationKey.",
				});
				return { content: { kind: "text", value: output }, folderCommitId: committed.commitId };
			},
			signal,
			...(context.observation ? { observation: context.observation } : {}),
		});
	}

	checkTeam(request: CloudFolderTeamHire): void {
		const seen = new Map<string, number>();
		for (const [index, hire] of request.hires.entries()) {
			const earlier = seen.get(sameName(hire.name));
			if (earlier !== undefined)
				throw new CloudToolArgumentRefusal(
					`hire ${index + 1}: name is the same as hire ${earlier + 1}'s: name each by its own work, and never a name a coworker already has`,
				);
			seen.set(sameName(hire.name), index);
		}
		const problems = request.hires.flatMap((hire, index) =>
			problemsOf(
				osPath("agents/agent"),
				hireFiles(hire, PLACEHOLDER_ID, PLACEHOLDER_ID, this.#identity.requesterUserId),
			).map((problem) => ({ message: `hire ${index + 1}: ${problem.message}` })),
		);
		if (problems.length)
			throw new CloudToolArgumentRefusal(
				plainMessage(invalidMessage(problems, "This team cannot be saved as the company's files")),
			);
	}

	async hireTeam(request: CloudFolderTeamHire, context: CloudToolContext): Promise<CloudToolContent> {
		const signal = context.signal;
		if (!this.#operations.completesFolderCommits) throw new Error("This run cannot complete folder writes");
		const actionReviewId = context.actionReviewId;
		if (!actionReviewId)
			throw new CloudToolRefusal(
				"A hire needs the automatic review's approval of this call, and it has none: call again, and if this repeats tell the member",
			);
		if (request.hires.length < TEAM_HIRES_MIN || request.hires.length > TEAM_HIRES_MAX)
			throw new Error("Invalid team hire");
		const runId = this.#identity.runId;
		let listing: Awaited<ReturnType<CloudCompanyFolderClient["listAll"]>>;
		try {
			listing = await this.#folder.listAll(osPath("agents"), { maxEntries: MAX_AGENTS }, signal);
		} catch (error) {
			return unavailable(error, "saved");
		}
		const taken = new Set<string>(COMPANY_STATE_RESERVED_AGENT_NAMES);
		for (const entry of listing.entries) taken.add((entry.path.split("/").at(-1) ?? "").toLowerCase());
		const team = request.hires.map((hire, index) => {
			const agentId = hashedId("qorpera.folder-hire-team/v1", runId, teamKey(request.operationKey, index));
			const handle = freeCompanyStateName(hire.name, "agent", taken);
			taken.add(handle.toLowerCase());
			const root = osPath(`agents/${handle}`);
			const files = hireFiles(
				hire,
				agentId,
				hashedId("qorpera.folder-hire-team-todo/v1", runId, teamKey(request.operationKey, index)),
				this.#identity.requesterUserId,
			);
			return { hire, agentId, root, files };
		});
		const problems = team.flatMap(({ hire, root, files }) =>
			problemsOf(root, files).map((problem) => ({ message: `${hire.name}: ${problem.message}` })),
		);
		if (problems.length)
			throw new CloudToolRefusal(invalidMessage(problems, "This team cannot be saved as the company's files"));
		const units = team.map(({ root, files }) => agentUnit(root, files));
		return this.#operations.execute({
			operation: {
				tool: "hire_team",
				toolVersion: TOOL_VERSION,
				logicalOperationKey: `hire-team:${request.operationKey}`,
				arguments: {
					hires: request.hires.map((hire) => ({
						name: hire.name,
						role: hire.role,
						figure: hire.figure,
						jobDescriptionSha256: sha256Hex(Buffer.from(hire.jobDescription)),
						firstAssignmentSha256: sha256Hex(Buffer.from(hire.firstAssignment)),
					})),
				},
				target: { agentIds: team.map(({ agentId }) => agentId) },
				requiresCompanyRevision: true,
			},
			authorize: async () => {},
			refused: folderWriterRefusal,
			perform: async (_operation, { receiptId, signal: performSignal }) => {
				const staged = await this.#folder.stage(units, performSignal);
				const reviewId = await this.#folder.recordReview(
					{ actionReviewId, tool: "hire_team", argumentSha256: context.argumentSha256 },
					staged,
					performSignal,
				);
				const committed = await this.#folder.commitStaged(
					`hire-team-folder:${request.operationKey}`,
					staged,
					{ reviewId, receiptId },
					performSignal,
				);
				if (committed.units.length !== team.length) throw new Error("Company folder commit answered other units");
				const hires = team.map(({ hire, agentId, root }, index) => {
					const saved = committed.units[index]!;
					return {
						id: agentId,
						name: hire.name,
						role: hire.role,
						folder: root,
						outcome: saved.outcome,
						...(saved.reason ? { reason: saved.reason } : {}),
						...(saved.problems.length ? { problems: saved.problems.slice(0, 5) } : {}),
					};
				});
				const hired = hires.filter((hire) => hire.outcome === "saved");
				const missed = hires.filter((hire) => hire.outcome !== "saved");
				const outcome = !missed.length ? "saved" : hired.length ? "partly_saved" : hires[0]!.outcome;
				const output = cloudToolJsonText({
					schema: "qorpera.agent-team-hire-receipt/v1",
					runId,
					receiptId,
					outcome,
					hires,
					next: teamNext(outcome, hired, missed),
				});
				return { content: { kind: "text", value: output }, folderCommitId: committed.commitId };
			},
			signal,
			...(context.observation ? { observation: context.observation } : {}),
		});
	}
}

function names(items: readonly { name: string }[]): string {
	const all = items.map((item) => item.name);
	return all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all.at(-1)}` : (all[0] ?? "");
}

function teamNext(
	outcome: string,
	hired: readonly { name: string }[],
	missed: readonly { name: string; folder: string; reason?: string }[],
): string {
	const starts =
		"the platform starts each on its first assignment (an open todo in its own todos folder) by itself, usually within a minute";
	const after =
		"No start message or introduction is needed. Tell the member who you hired and why. Use send_coworker_message, with priority true, only for one that has not begun after a few minutes or needs more than its assignment says.";
	if (outcome === "saved")
		return `${names(hired)} are hired, together: ${starts}, and each one's first run already lists the whole team as coworkers. ${after}`;
	if (outcome === "partly_saved")
		return `${names(hired)} are hired: ${starts}. ${names(missed)} ${missed.length === 1 ? "was" : "were"} not (${missed.map((hire) => `${hire.name}: ${hire.reason === "exists" ? `${hire.folder} is taken` : (hire.reason ?? "not saved")}`).join("; ")}): hire ${missed.length === 1 ? "it" : "them"} again with a new operationKey (hire_agent for one, hire_team for several), and choose a slightly different name where a folder was taken. ${after}`;
	if (outcome === "conflict") {
		const taken = missed.filter((hire) => hire.reason === "exists").map((hire) => hire.folder);
		return `Nothing was hired: ${taken.length ? `${taken.join(", ")} ${taken.length === 1 ? "was" : "were"} taken meanwhile` : "the team's folders changed meanwhile"}. Call again with a new operationKey, and if this repeats, choose slightly different names.`;
	}
	if (outcome === "waiting_for_review")
		return "The team waits for a member's approval: do not hire again; tell the member it is waiting for them.";
	return "Nothing was hired: say why to the member, or correct the arguments and call again with a new operationKey.";
}
