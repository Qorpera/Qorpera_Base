import type { CloudCompanyFolderClient } from "./cloud-company-folder-client.ts";
import type { CloudCompanyFolderUnit } from "./cloud-folder-client-schema.ts";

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
	return `QorperaOS/surfaces/${surfaceSlug.trim().toLowerCase()}/lessons.md`;
}

export function companySkillPath(topic: string): string {
	const safe = topic
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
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
	const clipped = combined.length > 280 ? `${combined.slice(0, 277).trimEnd()}...` : combined;
	const date =
		input.date && /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : new Date().toISOString().slice(0, 10);
	const tag = input.category?.trim() ? `${input.sourceKind}:${input.category.trim().toLowerCase()}` : input.sourceKind;
	return `- (${date}) [${tag}] ${clipped}`;
}

function bulletFingerprint(line: string): string {
	return line
		.replace(/^-\s*\(\d{4}-\d{2}-\d{2}\)\s*(?:\[[^\]]+\]\s*)?/i, "")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

export function mergeLessonMarkdown(
	existing: string | null,
	newBullet: string,
	heading = "# Surface Lessons Learned",
): { readonly text: string; readonly added: boolean; readonly count: number } {
	const cleanBullet = newBullet.trim();
	const targetFingerprint = bulletFingerprint(cleanBullet);
	const lines = (existing ?? "")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	const header = lines.find((line) => line.startsWith("#")) ?? heading;
	const existingBullets = lines.filter((line) => line.startsWith("- "));

	const seen = new Set<string>();
	const deduped: string[] = [];
	for (const bullet of existingBullets) {
		const fp = bulletFingerprint(bullet);
		if (!fp || seen.has(fp)) continue;
		seen.add(fp);
		deduped.push(bullet);
	}

	let added = false;
	if (targetFingerprint && !seen.has(targetFingerprint)) {
		deduped.push(cleanBullet);
		added = true;
	}

	while (deduped.length > MAX_LESSON_BULLETS) {
		deduped.shift();
	}

	let text = `${header}\n\n${deduped.join("\n")}\n`;
	while (Buffer.byteLength(text, "utf8") > SURFACE_LESSONS_FILE_MAX_BYTES && deduped.length > 1) {
		deduped.shift();
		text = `${header}\n\n${deduped.join("\n")}\n`;
	}

	return { text, added, count: deduped.length };
}

function extractSkillSummary(markdown: string): string {
	const lines = markdown
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && line !== "---");
	const nonFrontmatter: string[] = [];
	let inFrontmatter = markdown.trimStart().startsWith("---");
	for (const line of lines) {
		if (inFrontmatter) {
			if (line.startsWith("description:")) {
				const desc = line
					.slice("description:".length)
					.trim()
					.replace(/^["']|["']$/g, "");
				if (desc) return desc.slice(0, 160);
			}
			if (line.startsWith("#")) {
				inFrontmatter = false;
			} else {
				continue;
			}
		}
		if (line.startsWith("#")) {
			nonFrontmatter.push(line.replace(/^#+\s*/, ""));
		} else {
			nonFrontmatter.push(line);
			break;
		}
	}
	return normalizeWhitespace(nonFrontmatter.join(" — ")).slice(0, 160);
}

export async function loadSurfaceInstitutionalMemory(
	folder: Pick<CloudCompanyFolderClient, "readText" | "list"> | undefined,
	surfaceSlug: string | null | undefined,
	signal: AbortSignal,
): Promise<SurfaceInstitutionalMemory> {
	if (!folder) return { playbookMarkdown: null, companySkills: [] };

	let playbookMarkdown: string | null = null;
	if (surfaceSlug?.trim()) {
		try {
			const read = await folder.readText(surfaceLessonsPath(surfaceSlug), SURFACE_LESSONS_MAX_BYTES, signal);
			if (read?.text.trim()) {
				playbookMarkdown = read.text.trim();
			}
		} catch {
			signal.throwIfAborted();
		}
	}

	const companySkills: CompanySkillIndexEntry[] = [];
	try {
		const page = await folder.list("QorperaOS/skills", { limit: COMPANY_SKILLS_MAX_ITEMS * 2 }, signal);
		let usedBytes = 0;
		for (const entry of page.entries) {
			if (companySkills.length >= COMPANY_SKILLS_MAX_ITEMS) break;
			if (entry.kind !== "folder" && entry.kind !== "file") continue;
			const name = entry.path.split("/").pop() ?? "";
			if (!name) continue;
			const skillFilePath = entry.kind === "folder" ? `${entry.path}/SKILL.md` : entry.path;
			if (entry.kind === "file" && !name.toLowerCase().endsWith(".md")) continue;
			try {
				const file = await folder.readText(skillFilePath, 4096, signal);
				if (!file?.text.trim()) continue;
				const summary = extractSkillSummary(file.text) || name;
				const cost = Buffer.byteLength(`${name}: ${summary} (${skillFilePath})`, "utf8");
				if (usedBytes + cost > COMPANY_SKILLS_INDEX_MAX_BYTES) break;
				usedBytes += cost;
				companySkills.push({ name, path: skillFilePath, summary });
			} catch {
				signal.throwIfAborted();
			}
		}
	} catch {
		signal.throwIfAborted();
	}

	return { playbookMarkdown, companySkills };
}

export async function persistSurfacePlaybookLesson(options: {
	readonly folder: Pick<CloudCompanyFolderClient, "readText" | "commit">;
	readonly surfaceSlug: string;
	readonly lesson: DistillLessonInput;
	readonly operationKey: string;
	readonly receiptId: string;
	readonly signal: AbortSignal;
}): Promise<{ readonly written: boolean; readonly path: string; readonly count: number }> {
	const slug = options.surfaceSlug.trim().toLowerCase();
	const path = surfaceLessonsPath(slug);
	const bullet = distillLessonBullet(options.lesson);
	if (!slug || !bullet) return { written: false, path, count: 0 };

	let existingText: string | null = null;
	let existingVersion: string | undefined;
	try {
		const read = await options.folder.readText(path, SURFACE_LESSONS_FILE_MAX_BYTES, options.signal);
		if (read) {
			existingText = read.text;
			existingVersion = read.entry.version;
		}
	} catch {
		options.signal.throwIfAborted();
	}

	const merged = mergeLessonMarkdown(existingText, bullet);
	if (!merged.added) return { written: false, path, count: merged.count };

	const units: CloudCompanyFolderUnit[] = [];
	if (existingText === null) {
		units.push(
			{ op: "mkdir", path: "QorperaOS" },
			{ op: "mkdir", path: "QorperaOS/surfaces" },
			{ op: "mkdir", path: `QorperaOS/surfaces/${slug}` },
		);
	}
	units.push({
		op: "write",
		path,
		content: { text: merged.text, mediaType: "text/markdown" },
		...(existingVersion ? { expectedVersion: existingVersion } : {}),
	});

	await options.folder.commit(options.operationKey, units, { receiptId: options.receiptId }, options.signal);
	return { written: true, path, count: merged.count };
}
