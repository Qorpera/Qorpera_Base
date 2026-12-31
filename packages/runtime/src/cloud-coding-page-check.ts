import { createHash } from "node:crypto";
import { brotliCompressSync } from "node:zlib";
import type { SurfaceReviewPolicy, SurfaceSessionChecksSummary } from "@qorpera/contracts";
import { PAGE_CHECK_OUTPUT_PREFIX, PAGE_CHECK_SCRIPT } from "./cloud-coding-page-check-script.ts";
import { FINISH_PREFLIGHT_FATAL_ERRORS } from "./cloud-coding-preflight-land.ts";
import { type CloudToolContext, cloudToolJsonText, redactCloudWebhookSecrets } from "./cloud-native-tool-boundary.ts";
import type { StudioChatGptVoiceMachine } from "./cloud-studio-voice-recorder.ts";
import { runStudioCodingCommand, shellQuote } from "./cloud-surface-shared.ts";

export const CODING_FINISH_PAGE_SCHEMA = "qorpera.coding-finish-page/v1";
export const PAGE_CHECK_NAME = "Open the page in a browser";

const PAGE_CHECK_BUDGET_MS = 50_000;
const PAGE_CHECK_TIMEOUT_MS = 80_000;
const PAGE_CHECK_OUTPUT_BYTES = 64 * 1024;
const MAX_RETURNS = 3;
const SHA40 = /^[0-9a-f]{40}$/;
const PLAIN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const FAULT_KINDS = ["empty", "busy", "file", "error", "form", "button", "link", "phone", "dummy"] as const;
const FAILS_THE_CHECK: ReadonlySet<PageFault["kind"]> = new Set(["empty", "file", "error", "form"]);

export interface PageFault {
	readonly kind: (typeof FAULT_KINDS)[number];
	readonly text: string;
	readonly pages: readonly string[];
	readonly more: number;
	readonly older?: boolean;
}

export interface OpenedPageReport {
	readonly state: "opened";
	readonly pages: readonly string[];
	readonly pressed: number;
	readonly forms: number;
	readonly short: boolean;
	readonly committed: boolean;
	readonly faults: readonly PageFault[];
}

export interface UnbuiltPageReport {
	readonly state: "not_built" | "stale";
	readonly folder: string;
	readonly run: string;
	readonly newer: string;
}

export interface UncommittedPageReport {
	readonly state: "not_committed";
	readonly folder: string;
}

export interface UnopenedPageReport {
	readonly state: "no_browser";
}

export type PageCheckReport = OpenedPageReport | UnbuiltPageReport | UncommittedPageReport | UnopenedPageReport;

const DIGITS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-:+=^!/*?&<>()[]{}@%$#";

let packed: { readonly text: string; readonly bytes: number } | null = null;

function packedScript(): { readonly text: string; readonly bytes: number } {
	if (packed) return packed;
	const small = brotliCompressSync(PAGE_CHECK_SCRIPT.replace(/^\t+/gm, ""));
	const whole = Buffer.concat([small, Buffer.alloc((4 - (small.length % 4)) % 4)]);
	let text = "";
	for (let at = 0; at < whole.length; at += 4) {
		const word = whole.readUInt32BE(at);
		for (const power of [85 ** 4, 85 ** 3, 85 ** 2, 85, 1]) text += DIGITS[Math.floor(word / power) % 85];
	}
	packed = { text, bytes: small.length };
	return packed;
}

export function buildPageCheckCommand(options: {
	readonly headSha: string;
	readonly baseSha: string;
	readonly subpath?: string | null;
	readonly repositoryName: string;
}): string {
	if (!SHA40.test(options.headSha) || !SHA40.test(options.baseSha)) throw new Error("Invalid page check arguments");
	const subpath = options.subpath?.trim().replace(/^\/+|\/+$/g, "") ?? "";
	const args = [options.headSha, options.baseSha, subpath, options.repositoryName, String(PAGE_CHECK_BUDGET_MS)];
	const { text, bytes } = packedScript();
	const unpack = `const d="${DIGITS}",s="${text}",o=[];for(let i=0;i<s.length;i+=5){let n=0;for(const c of s.slice(i,i+5))n=n*85+d.indexOf(c);o.push(n>>>24,n>>>16,n>>>8,n)}eval(require("node:zlib").brotliDecompressSync(Buffer.from(o).subarray(0,${bytes})).toString("utf8"))`;
	return `if [ -x /usr/bin/node ]; then NODE_BIN=/usr/bin/node; else NODE_BIN=node; fi; NODE_OPTIONS= "$NODE_BIN" -e '${unpack}' -- ${args.map(shellQuote).join(" ")} 2>/dev/null`;
}

function plain(value: unknown, most: number): string {
	return typeof value === "string" ? value.replace(PLAIN, " ").trim().slice(0, most) : "";
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function decodePageCheckOutput(output: string): PageCheckReport | null {
	const line = output.split(/\r?\n/).find((entry) => entry.startsWith(PAGE_CHECK_OUTPUT_PREFIX));
	if (!line) return null;
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(line.slice(PAGE_CHECK_OUTPUT_PREFIX.length)) as Record<string, unknown>;
	} catch {
		return null;
	}
	const folder = plain(raw.folder, 200);
	const run = plain(raw.run, 200);
	if ((raw.state === "not_built" || raw.state === "stale") && folder && run)
		return { state: raw.state, folder, run, newer: plain(raw.newer, 200) };
	if (raw.state === "no_browser") return { state: "no_browser" };
	if (raw.state === "not_committed" && folder) return { state: "not_committed", folder };
	if (raw.state !== "opened" || !Array.isArray(raw.pages) || !Array.isArray(raw.faults)) return null;
	const faults = raw.faults.flatMap((item: unknown): PageFault[] => {
		const fault = (item ?? {}) as Record<string, unknown>;
		const kind = FAULT_KINDS.find((known) => known === fault.kind);
		const text = plain(fault.text, 400);
		if (!kind || !text || !Array.isArray(fault.pages)) return [];
		return [{ kind, text, pages: fault.pages.map((page) => plain(page, 120)).slice(0, 4), more: count(fault.more) }];
	});
	return {
		state: "opened",
		pages: raw.pages.map((page) => plain(page, 120)),
		pressed: count(raw.pressed),
		forms: count(raw.forms),
		short: raw.short === true,
		committed: raw.committed === true,
		faults: faults.slice(0, 16),
	};
}

export async function runCodingPageCheck(options: {
	readonly machine: StudioChatGptVoiceMachine;
	readonly headSha: string;
	readonly baseSha: string;
	readonly subpath?: string | null;
	readonly repositoryName: string;
	readonly operationKey: string;
	readonly context: CloudToolContext;
	readonly pollMs?: number;
}): Promise<PageCheckReport | null> {
	const { machine, headSha, baseSha, context } = options;
	const look = async (commit: string): Promise<PageCheckReport | null> => {
		const key = createHash("sha256").update(`${options.operationKey}:${commit}`).digest("hex").slice(0, 32);
		const result = await runStudioCodingCommand({
			machine,
			key: `page-check:${key}`,
			command: buildPageCheckCommand({ ...options, headSha: commit }),
			timeoutMs: PAGE_CHECK_TIMEOUT_MS,
			maxOutputBytes: PAGE_CHECK_OUTPUT_BYTES,
			context,
			pollMs: options.pollMs ?? 250,
			timeoutRefusal: "PAGE_CHECK_TIMEOUT",
			tooLargeRefusal: "PAGE_CHECK_TOO_LARGE",
			incompleteOutputRefusal: "PAGE_CHECK_UNREADABLE",
			skipOutputWhenFailed: true,
		});
		return result.state === "succeeded" ? decodePageCheckOutput(result.output) : null;
	};
	try {
		const now = await look(headSha);
		if (now?.state !== "opened" || !now.committed || now.faults.length === 0 || baseSha === headSha) return now;
		const before = await look(baseSha);
		if (before?.state !== "opened") return now;
		const known = new Set(before.faults.map((fault) => `${fault.kind}:${fault.text}`));
		return {
			...now,
			faults: now.faults.map((fault) =>
				known.has(`${fault.kind}:${fault.text}`) ? { ...fault, older: true } : fault,
			),
		};
	} catch (error) {
		if (context.signal.aborted) throw error;
		if (error instanceof Error && FINISH_PREFLIGHT_FATAL_ERRORS.has(error.message)) throw error;
		// WHY: a look that could not be made says nothing about the page, so it never holds work back.
		return null;
	}
}

function listed(faults: readonly PageFault[]): string {
	return faults
		.map(
			(fault, index) =>
				`${index + 1}. ${fault.text} (${fault.pages.join(", ")}${fault.more ? ` and ${fault.more} more` : ""})`,
		)
		.join("\n");
}

export function pageCheckReturn(report: PageCheckReport, headSha: string): string | null {
	const again = "call coding_finish again with a new operationKey";
	let summary: string;
	if (report.state === "opened") {
		const fresh = report.faults.filter((fault) => !fault.older);
		const older = report.faults.filter((fault) => fault.older);
		if (fresh.length === 0) return null;
		summary = [
			`Not handed in yet. Qorpera opened ${headSha.slice(0, 12)} in a browser as a visitor gets it and found what does not work:`,
			listed(fresh),
			...(older.length > 0
				? [
						`These were there before your change. Fix what is quick and safe, and name the rest in your summary:\n${listed(older)}`,
					]
				: []),
			...(report.short ? ["The look stopped at its time limit, so there may be more."] : []),
			`Nothing left this machine: what a form would send was answered here. Fix the faults, look for the same fault elsewhere, commit, record the commit on the same change, and ${again} and the new headSha. When a finding is wrong or meant so, leave it, say so in your summary in plain words, and ${again} and this same headSha: then it is handed in, and the finding stays with the session's checks.`,
		].join("\n");
	} else if (report.state === "no_browser") {
		return null;
	} else if (report.state === "not_committed") {
		summary = `Not handed in yet: "site" in .qorpera/checks.json names the folder ${JSON.stringify(report.folder)}, and your commit has no index.html there, so a visitor gets nothing. Commit the page there, name the right folder, or add "preview" with the build command and its folder. Then commit and ${again} and the new headSha.`;
	} else {
		const why =
			report.state === "stale"
				? `${JSON.stringify(report.newer)} is newer than what is built in ${JSON.stringify(report.folder)}, so the page that can be opened here is not the one you hand in`
				: `${JSON.stringify(report.folder)}, the folder Preview shows, has no index.html here, so nobody has opened this page`;
		summary = `Not handed in yet: ${why}. Run ${JSON.stringify(report.run)}, open the page yourself, and ${again} and the same headSha.`;
	}
	return redactCloudWebhookSecrets(
		cloudToolJsonText({ schema: CODING_FINISH_PAGE_SCHEMA, state: "look_again", headSha, summary }),
	);
}

function sentence(faults: readonly PageFault[]): string {
	const text = faults.map((fault) => fault.text).join(" ");
	return text.length > 330 ? `${text.slice(0, 329)}…` : text;
}

export function pageCheckSummary(
	report: PageCheckReport,
	reported: SurfaceSessionChecksSummary | null,
	reviewPolicy: SurfaceReviewPolicy,
): SurfaceSessionChecksSummary | null {
	const joined = (status: "passed" | "failed" | "skipped", summary: string): SurfaceSessionChecksSummary => ({
		...reported,
		status: status === "failed" ? "failed" : (reported?.status ?? status),
		summary: status === "failed" ? summary : [reported?.summary, summary].filter(Boolean).join(" ").slice(0, 500),
		commands: [...(reported?.commands ?? []).slice(0, 15), { name: PAGE_CHECK_NAME, status }],
	});
	if (report.state === "not_committed")
		return joined(
			"failed",
			`The folder ${JSON.stringify(report.folder)} has no page in it, so a visitor gets nothing.`,
		);
	if (report.state === "no_browser")
		return !reported && reviewPolicy !== "none"
			? null
			: joined("skipped", "No browser started here, so Qorpera has not opened the page.");
	if (report.state !== "opened") return null;
	const older = report.faults.filter((fault) => fault.older);
	const fresh = report.faults.filter((fault) => !fault.older);
	if (fresh.some((fault) => FAILS_THE_CHECK.has(fault.kind)))
		return joined("failed", `Opened in a browser, and this does not work for a visitor: ${sentence(fresh)}`);
	if (!reported && reviewPolicy !== "none") return null;
	const opened = `Opened in a browser: ${report.pages.length} pages, ${report.pressed} buttons pressed, ${report.forms} forms tried.`;
	const kept = fresh.length > 0 ? ` Handed in as it is: ${sentence(fresh)}` : "";
	const before = older.length > 0 && !kept ? ` Broken before this change: ${sentence(older)}` : "";
	return joined("passed", `${opened}${kept}${before}`);
}

export function createFinishPageGate(options: {
	readonly look: (headSha: string, operationKey: string, context: CloudToolContext) => Promise<PageCheckReport | null>;
	readonly record: (report: PageCheckReport, context: CloudToolContext) => Promise<void>;
}): (headSha: string, operationKey: string, context: CloudToolContext) => Promise<string | null> {
	const shown = new Map<string, PageCheckReport>();
	const asked = new Set<string>();
	let returns = 0;
	return async (headSha, operationKey, context) => {
		const known = shown.get(headSha);
		const report = known ?? (await options.look(headSha, `${operationKey}:${returns}`, context));
		if (!report) return null;
		if (!known && returns < MAX_RETURNS) {
			const answer = pageCheckReturn(report, headSha);
			const question = `${headSha}:${report.state}`;
			if (answer !== null && !asked.has(question)) {
				asked.add(question);
				returns += 1;
				if (report.state === "opened" || report.state === "not_committed") shown.set(headSha, report);
				return answer;
			}
		}
		await options.record(report, context);
		return null;
	};
}
