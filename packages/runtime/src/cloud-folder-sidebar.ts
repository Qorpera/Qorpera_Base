import {
	COMPANY_STATE_FILE_MAX_BYTES,
	osPath,
	parseCompanyStateFile,
	type SectionsFile,
} from "@qorpera/cloud-client/company-state-files";
import type { CloudCompanyFolderClient, CloudCompanyFolderFileEntry } from "./cloud-company-folder-client.ts";
import { folderWriterRefusal, readStructuredFolderText, releaseToolText } from "./cloud-folder-writer-shared.ts";
import type { CloudNativeToolIdentity } from "./cloud-native-tool-authority.ts";
import {
	type CloudToolContent,
	type CloudToolContext,
	CloudToolRefusal,
	cloudToolJsonText,
} from "./cloud-native-tool-boundary.ts";
import type { CloudNativeToolOperations } from "./cloud-native-tool-operations.ts";

const PATH = osPath("agents/sections.md");
const TOOL_VERSION = "folder-v2/1";
const RELEASE_NAMESPACE = "qorpera.sidebar-release/v1";
const UNREADABLE_SECTIONS = "The sections file does not read as sections; correct it with the file tools first";

export interface CloudFolderSidebarRequest {
	readonly action: "list" | "create_section" | "rename_section" | "delete_section" | "move_agent";
	readonly name?: string;
	readonly section?: string | null;
	readonly agentId?: string;
}

interface Section {
	name: string;
	members: { id: string; words: string }[];
}

const same = (a: string, b: string) => a.replace(/\s+/g, " ").toLowerCase() === b.replace(/\s+/g, " ").toLowerCase();
const shape = (
	sections: readonly { name: string; members: readonly { id: string }[] }[],
	unassigned: readonly { id: string }[] = [],
) =>
	JSON.stringify([
		sections.map((section) => [section.name, section.members.map((member) => member.id)]),
		unassigned.map((member) => member.id),
	]);
const COFOUNDER = /^the Co-Founder stands above the sections/;

export class CloudFolderSidebar {
	readonly #folder: CloudCompanyFolderClient;
	readonly #operations: CloudNativeToolOperations;
	readonly #identity: CloudNativeToolIdentity;
	readonly #people: ReadonlyMap<string, string>;
	readonly #peopleComplete: boolean;

	constructor(options: {
		folder: CloudCompanyFolderClient;
		operations: CloudNativeToolOperations;
		identity: CloudNativeToolIdentity;
		people: ReadonlyMap<string, string>;
		peopleComplete: boolean;
	}) {
		this.#folder = options.folder;
		this.#operations = options.operations;
		this.#identity = options.identity;
		this.#people = options.people;
		this.#peopleComplete = options.peopleComplete;
	}

	async run(request: CloudFolderSidebarRequest, context: CloudToolContext): Promise<CloudToolContent> {
		const signal = context.signal;
		if (request.action !== "list" && !this.#operations.completesFolderCommits)
			throw new Error("This run cannot complete folder writes");
		const found = await readStructuredFolderText(
			this.#folder,
			PATH,
			COMPANY_STATE_FILE_MAX_BYTES,
			signal,
			UNREADABLE_SECTIONS,
			request.action === "list" ? "read" : "saved",
		);
		if (!found) throw new CloudToolRefusal("This company has no sections file");
		const parsed = parseCompanyStateFile(PATH, found.text);
		if (!parsed?.ok || parsed.file.kind !== "sections") throw new CloudToolRefusal(UNREADABLE_SECTIONS);
		const lines = found.text.split("\n");
		const file = parsed.file as SectionsFile;
		const ordered = new Set((file.unassigned ?? []).map((member) => member.line));
		const preamble = lines
			.slice(0, file.sections.length ? (file.sections[0]?.line ?? 1) - 1 : lines.length)
			.filter((_line, index) => !ordered.has(index + 1));
		const words = (line: number) =>
			/^[ \t]*[-*][ \t]+\S+[ \t]*(.*)$/.exec((lines[line - 1] ?? "").replace(/\r$/, ""))?.[1] ?? "";
		const read: readonly Section[] = file.sections.map((section) => ({
			name: section.name,
			members: section.members.map((member) => ({ id: member.id, words: words(member.line) })),
		}));
		const readUnassigned = (file.unassigned ?? []).map((member) => ({ id: member.id, words: words(member.line) }));
		const unassignedRank = new Map<string, number>();
		for (let i = 0; i < readUnassigned.length; i++) {
			const id = readUnassigned[i]!.id;
			if (!unassignedRank.has(id)) unassignedRank.set(id, i);
		}
		const sections: Section[] = structuredClone(read) as Section[];
		const refusal =
			request.action === "list"
				? null
				: apply(
						sections,
						request,
						this.#people,
						new Map(readUnassigned.map((member) => [member.id, member.words])),
					);
		const assignedAfter = new Set<string>();
		for (const section of sections) for (const listed of section.members) assignedAfter.add(listed.id);
		const unassigned = readUnassigned.filter((member) => !assignedAfter.has(member.id));
		const rank = (id: string, index: number) => unassignedRank.get(id) ?? readUnassigned.length + index;
		const output = (
			shown: readonly Section[],
			changed: boolean,
			refused: string | null,
			extra: Record<string, unknown> = {},
		) => {
			const assigned = new Set<string>();
			for (const section of shown) for (const member of section.members) assigned.add(member.id);
			return cloudToolJsonText({
				schema: "qorpera.agent-sidebar/v1",
				runId: this.#identity.runId,
				action: request.action,
				changed,
				...(refused ? { refused } : {}),
				...extra,
				sections: shown.map((section) => ({
					name: section.name,
					agents: section.members.map((member) => ({ id: member.id, name: this.#name(member) })),
				})),
				unassigned: [...this.#people]
					.filter(([id]) => !assigned.has(id))
					.map(([id, name], index) => ({ id, name, index }))
					.sort((a, b) => rank(a.id, a.index) - rank(b.id, b.index))
					.map(({ id, name }) => ({ id, name })),
				...(this.#peopleComplete ? {} : { unassignedTruncated: true }),
			});
		};
		const entry: CloudCompanyFolderFileEntry = found.entry;
		const reads = [
			{ path: PATH, version: entry.version, authority: entry.authority, fileSha256: entry.file.fileSha256 },
		];
		if (
			request.action === "list" ||
			refusal !== null ||
			shape(sections, unassigned) === shape(read, readUnassigned)
		) {
			const shown =
				request.action === "list" || refusal !== null
					? output(read, false, refusal)
					: output(read, false, null, { note: "Already so: nothing changed" });
			const released = await releaseToolText({
				folder: this.#folder,
				runId: this.#identity.runId,
				callId: context.callId,
				namespace: RELEASE_NAMESPACE,
				rawOutput: shown,
				reads,
				signal,
			});
			return { kind: "text", value: released };
		}
		const text = render(preamble, unassigned, sections);
		const check = parseCompanyStateFile(PATH, text);
		if (
			!check?.ok ||
			check.file.kind !== "sections" ||
			shape(check.file.sections, check.file.unassigned) !== shape(sections, unassigned)
		)
			throw new CloudToolRefusal(
				"The sections file cannot take this change (it would not read back as intended); tell the member",
			);
		return this.#operations.execute({
			operation: {
				tool: "organize_sidebar",
				toolVersion: TOOL_VERSION,
				logicalOperationKey: `sidebar:${context.callId}`,
				arguments: { ...request },
				target: { path: PATH },
				requiresCompanyRevision: true,
			},
			authorize: async () => {},
			refused: folderWriterRefusal,
			perform: async (_operation, { receiptId, signal: performSignal }) => {
				const committed = await this.#folder.commit(
					`sidebar-file:${receiptId}`,
					[
						{
							op: "write",
							path: PATH,
							content: { text, mediaType: "text/markdown" },
							expectedVersion: found.entry.version,
						},
					],
					{ receiptId },
					performSignal,
				);
				const written = committed.units[0];
				if (!written) throw new Error("Company folder commit answered no unit");
				const shown =
					written.outcome === "saved"
						? output(sections, true, null)
						: output(
								read,
								false,
								written.outcome === "conflict"
									? "The sections changed since they were read; nothing changed: call again"
									: written.problems.some((problem) => COFOUNDER.test(problem.message))
										? "The Co-Founder stays on top, above the sections"
										: written.problems.length
											? written.problems.map((problem) => problem.message).join("; ")
											: `Not saved (${written.reason ?? written.outcome})`,
							);
				const released = await releaseToolText({
					folder: this.#folder,
					runId: this.#identity.runId,
					callId: context.callId,
					namespace: RELEASE_NAMESPACE,
					releaseIdOverride: receiptId,
					rawOutput: shown,
					reads,
					signal: performSignal,
					mapError: false,
				});
				return { content: { kind: "text", value: released }, folderCommitId: committed.commitId };
			},
			signal,
			...(context.observation ? { observation: context.observation } : {}),
		});
	}

	#name(member: { id: string; words: string }): string | null {
		return this.#people.get(member.id) ?? (member.words || null);
	}
}

function apply(
	sections: Section[],
	request: CloudFolderSidebarRequest,
	people: ReadonlyMap<string, string>,
	ordered: ReadonlyMap<string, string>,
): string | null {
	const find = (name: string) => sections.find((section) => same(section.name, name));
	if (request.action === "create_section") {
		const name = request.name ?? "";
		if (!find(name)) sections.push({ name, members: [] });
		return null;
	}
	if (request.action === "rename_section") {
		const from = find(request.section ?? "");
		const to = find(request.name ?? "");
		if (!from) return to ? null : "No such section";
		if (to && to !== from) return "That name is taken by another section";
		from.name = request.name ?? from.name;
		return null;
	}
	if (request.action === "delete_section") {
		const index = sections.findIndex((section) => same(section.name, request.section ?? ""));
		if (index >= 0) sections.splice(index, 1);
		return null;
	}
	if (request.action === "move_agent") {
		const id = request.agentId ?? "";
		const target = request.section == null ? null : find(request.section);
		if (request.section != null && !target) return "No such section";
		if (target?.members.some((member) => member.id === id)) return null;
		let words = ordered.get(id) || people.get(id) || "";
		for (const section of sections) {
			const index = section.members.findIndex((member) => member.id === id);
			if (index >= 0) {
				words = section.members[index]?.words || words;
				section.members.splice(index, 1);
			}
		}
		target?.members.push({ id, words });
		return null;
	}
	return null;
}

function render(preamble: readonly string[], unassigned: Section["members"], sections: readonly Section[]): string {
	const head = [...preamble];
	while (head.length > 0 && !(head.at(-1) ?? "").trim()) head.pop();
	const out = head;
	if (unassigned.length && out.length) out.push("");
	for (const member of unassigned) out.push(`- ${member.id}${member.words ? ` ${member.words}` : ""}`);
	for (const section of sections) {
		out.push("", `## ${section.name.endsWith("#") ? `${section.name} #` : section.name}`);
		for (const member of section.members) out.push(`- ${member.id}${member.words ? ` ${member.words}` : ""}`);
	}
	return `${out.join("\n")}\n`;
}
