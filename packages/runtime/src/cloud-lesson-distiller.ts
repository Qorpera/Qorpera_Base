import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { CloudCompanyFolderClient } from "./cloud-company-folder-client.ts";
import type { CloudCompanyFolderUnit } from "./cloud-folder-client-schema.ts";
import type { CloudNativeToolOperations } from "./cloud-native-tool-operations.ts";

export const SURFACE_LESSONS_MAX_BYTES = 8 * 1024;
export const SURFACE_LESSONS_FILE_MAX_BYTES = 16 * 1024;
export const COMPANY_SKILLS_INDEX_MAX_BYTES = 4 * 1024;
export const COMPANY_SKILLS_MAX_ITEMS = 16;
export const MAX_LESSON_BULLETS = 60;

export type LessonSourceKind = "discard" | "verification_failure" | "mission_ship" | "escalation";

export interface DistillLessonInput {
	readonly sourceKind: LessonSourceKind;
	readonly category?: string | null;
	readonly summary: string;
	readonly detail?: string | null;
	readonly date?: string;
}

export interface CompanySkillIndexEntry {
	readonly name: string;
	readonly path: string;
	readonly summary: string;
}

export interface SurfaceInstitutionalMemory {
	readonly playbookMarkdown: string | null;
	readonly companySkills: readonly CompanySkillIndexEntry[];
}

export function surfaceLessonsPath(surfaceSlug: string): string {
	const slug = surfaceSlug.trim().toLowerCase();
	if (slug.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new Error("Invalid surface slug");
	return `QorperaOS/surfaces/${slug}/lessons.md`;
}

export function companySkillPath(topic: string): string {
	const safe = topic
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[.-]+|[.-]+$/g, "")
		.slice(0, 64);
	return `QorperaOS/skills/${safe || "general"}/SKILL.md`;
}

function normalizeWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function distillLessonBullet(input: DistillLessonInput): string | null {
	const core = normalizeWhitespace(input.summary);
	if (!core) return null;
	const detail = input.detail ? normalizeWhitespace(input.detail) : "";
	const combined = detail && !core.toLowerCase().includes(detail.toLowerCase()) ? `${core} — ${detail}` : core;
	const characters = Array.from(combined);
	const clipped = characters.length > 280 ? `${characters.slice(0, 277).join("").trimEnd()}...` : combined;
	const date =
		input.date && /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : new Date().toISOString().slice(0, 10);
	const category = input.category?.trim().toLowerCase();
	const tag = category && /^[a-z0-9_-]{1,64}$/.test(category) ? `${input.sourceKind}:${category}` : input.sourceKind;
	return `- (${date}) [${tag}] ${clipped}`;
}

function bulletFingerprint(line: string): string {
	return line
		.replace(/^-\s*\(\d{4}-\d{2}-\d{2}\)\s*(?:\[[^\]]+\]\s*)?/i, "")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

const RECORDED_HEADING = "## Recorded review feedback";
const RECORDED_BULLET =
	/^- \(\d{4}-\d{2}-\d{2}\) \[(?:verification_failure|discard|mission_ship|escalation)(?::[a-z0-9_-]+)?\] /;
const DEFAULT_HEADING = "# Surface Lessons Learned";

function splitPlaybook(text: string): { authored: string; recorded: string[] } {
	const lines = text.split(/(?<=\n)/);
	const recorded: string[] = [];
	const authored: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].trimEnd() === RECORDED_HEADING && RECORDED_BULLET.test(lines[i + 1] ?? "")) {
			while (RECORDED_BULLET.test(lines[i + 1] ?? "")) recorded.push(lines[++i].trimEnd());
		} else {
			authored.push(lines[i]);
		}
	}
	return { authored: authored.join(""), recorded };
}

export function mergeLessonMarkdown(
	existing: string | null,
	newBullet: string,
	heading = DEFAULT_HEADING,
): { readonly text: string; readonly added: boolean; readonly count: number } {
	const original = existing ?? "";
	const { authored, recorded } = splitPlaybook(original);
	const unchanged = { text: original, added: false, count: recorded.length };
	const clean = newBullet.trim();
	if (
		!RECORDED_BULLET.test(clean) ||
		/[\r\n]/.test(clean) ||
		recorded.some((item) => bulletFingerprint(item) === bulletFingerprint(clean))
	)
		return unchanged;
	const lines = [...recorded, clean].slice(-MAX_LESSON_BULLETS);
	const eol = authored.includes("\r\n") ? "\r\n" : "\n";
	const prefix = authored || heading;
	const separator = prefix.endsWith(eol + eol) ? "" : prefix.endsWith(eol) ? eol : eol + eol;
	while (lines.length > 0) {
		const text = [prefix, separator, RECORDED_HEADING, eol, lines.join(eol), eol].join("");
		if (Buffer.byteLength(text) <= SURFACE_LESSONS_FILE_MAX_BYTES) return { text, added: true, count: lines.length };
		lines.shift();
	}
	return unchanged;
}

function extractSkillSummary(markdown: string): string {
	const lines = markdown
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const nonFrontmatter: string[] = [];
	if (lines[0] === "---") {
		const end = lines.indexOf("---", 1);
		if (end > 0) {
			const description = lines.splice(0, end + 1).find((line) => /^description:/i.test(line));
			const summary = description
				?.slice("description:".length)
				.trim()
				.replace(/^["']|["']$/g, "");
			if (summary && !/^[|>][-+]?$/.test(summary)) return summary.slice(0, 160);
		}
	}
	for (const line of lines) {
		if (line.startsWith("#")) {
			nonFrontmatter.push(line.replace(/^#+\s*/, ""));
		} else {
			nonFrontmatter.push(line);
			break;
		}
	}
	return normalizeWhitespace(nonFrontmatter.join(" — ")).slice(0, 160);
}

async function readPlaybook(
	folder: Pick<CloudCompanyFolderClient, "readText">,
	surfaceSlug: string | null | undefined,
	signal: AbortSignal,
): Promise<string | null> {
	if (!surfaceSlug?.trim()) return null;
	try {
		const read = await folder.readText(surfaceLessonsPath(surfaceSlug), SURFACE_LESSONS_FILE_MAX_BYTES, signal);
		if (!read) return null;
		const { authored } = splitPlaybook(read.text);
		const manual = authored.trim();
		if (!manual || manual === DEFAULT_HEADING) return null;
		return new StringDecoder("utf8").write(Buffer.from(manual).subarray(0, SURFACE_LESSONS_MAX_BYTES));
	} catch {
		signal.throwIfAborted();
		return null;
	}
}

async function readCompanySkills(
	folder: Pick<CloudCompanyFolderClient, "readText" | "list">,
	signal: AbortSignal,
): Promise<CompanySkillIndexEntry[]> {
	const skills: CompanySkillIndexEntry[] = [];
	try {
		const page = await folder.list("QorperaOS/skills", { limit: COMPANY_SKILLS_MAX_ITEMS * 2 }, signal);
		let usedBytes = 0;
		const candidates = page.entries.flatMap((entry) => {
			const match = /^QorperaOS\/skills\/([^/\\\r\n\0]{1,120})$/.exec(entry.path);
			if (!match || match[1] === "." || match[1] === "..") return [];
			if (entry.kind === "folder") return [{ name: match[1], path: `${entry.path}/SKILL.md` }];
			return entry.kind === "file" && /\.md$/i.test(match[1]) ? [{ name: match[1], path: entry.path }] : [];
		});
		for (let i = 0; i < candidates.length; i += 4) {
			const batch = await Promise.all(
				candidates.slice(i, i + 4).map(async (skill) => {
					try {
						const file = await folder.readText(skill.path, 64 * 1024, signal);
						if (!file?.text.trim()) return null;
						return { ...skill, summary: extractSkillSummary(file.text) || skill.name };
					} catch {
						signal.throwIfAborted();
						return null;
					}
				}),
			);
			for (const item of batch) {
				if (!item) continue;
				const cost = Buffer.byteLength(JSON.stringify(item)) + 1;
				if (usedBytes + cost > COMPANY_SKILLS_INDEX_MAX_BYTES) continue;
				usedBytes += cost;
				skills.push(item);
				if (skills.length === COMPANY_SKILLS_MAX_ITEMS) return skills;
			}
		}
	} catch {
		signal.throwIfAborted();
	}
	return skills;
}

export async function loadSurfaceInstitutionalMemory(
	folder: Pick<CloudCompanyFolderClient, "readText" | "list"> | undefined,
	surfaceSlug: string | null | undefined,
	signal: AbortSignal,
): Promise<SurfaceInstitutionalMemory> {
	if (!folder) return { playbookMarkdown: null, companySkills: [] };
	signal.throwIfAborted();
	const [playbookMarkdown, companySkills] = await Promise.all([
		readPlaybook(folder, surfaceSlug, signal),
		readCompanySkills(folder, signal),
	]);
	return { playbookMarkdown, companySkills };
}

export async function persistSurfacePlaybookLesson(options: {
	readonly folder: Pick<CloudCompanyFolderClient, "readText" | "read" | "commit">;
	readonly surfaceSlug: string;
	readonly lesson: DistillLessonInput;
	readonly operationKey: string;
	readonly operations: Pick<CloudNativeToolOperations, "execute">;
	readonly authorize: (signal: AbortSignal) => Promise<void>;
	readonly signal: AbortSignal;
}): Promise<{ readonly written: boolean; readonly path: string; readonly count: number }> {
	const slug = options.surfaceSlug.trim().toLowerCase();
	const path = surfaceLessonsPath(slug);
	const bullet = distillLessonBullet(options.lesson);
	if (!bullet) return { written: false, path, count: 0 };
	await options.authorize(options.signal);
	const existing = await options.folder.readText(path, SURFACE_LESSONS_FILE_MAX_BYTES, options.signal);
	const merged = mergeLessonMarkdown(existing?.text ?? null, bullet);
	if (!merged.added) return { written: false, path, count: merged.count };
	const units: CloudCompanyFolderUnit[] = [];
	if (!existing) {
		const parents = ["QorperaOS", "QorperaOS/surfaces", `QorperaOS/surfaces/${slug}`];
		const entries = await Promise.all(parents.map((parent) => options.folder.read(parent, options.signal)));
		for (const [i, { entry }] of entries.entries()) {
			if (!entry) units.push({ op: "mkdir", path: parents[i] });
			else if (entry.kind !== "folder") throw new Error("Surface playbook parent is not a folder");
		}
	}
	units.push({
		op: "write",
		path,
		content: { text: merged.text, mediaType: "text/markdown" },
		...(existing ? { expectedVersion: existing.entry.version } : {}),
	});
	const result = await options.operations.execute({
		operation: {
			tool: "company_write",
			toolVersion: "1",
			logicalOperationKey: options.operationKey,
			arguments: {
				path,
				expectedVersion: existing?.entry.version ?? null,
				sha256: createHash("sha256").update(merged.text).digest("hex"),
			},
			target: { path },
			requiresCompanyRevision: true,
		},
		authorize: (_operation, _identity, signal) => options.authorize(signal),
		perform: async (_operation, { receiptId, signal }) => {
			const key = `company_write:${createHash("sha256").update(options.operationKey).digest("hex")}`;
			const committed = await options.folder.commit(key, units, { receiptId }, signal);
			const write = committed.units.at(-1);
			if (write?.op !== "write" || write.path !== path) throw new Error("Surface playbook write was not confirmed");
			return {
				content: { kind: "text", value: write.outcome },
				folderCommitId: committed.commitId,
				...(write.outcome === "waiting_for_review" ? { proposed: true as const } : {}),
			};
		},
		signal: options.signal,
	});
	const written = result.value === "saved";
	return { written, path, count: written ? merged.count : splitPlaybook(existing?.text ?? "").recorded.length };
}
