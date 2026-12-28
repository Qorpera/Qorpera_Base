import { createHash } from "node:crypto";
import type {
	CloudCompanyFolderClient,
	CloudCompanyFolderFileEntry,
	CloudCompanyFolderRelease,
} from "./cloud-company-folder-client.ts";
import { CloudCompanyPathNotText } from "./cloud-company-path-gateway.ts";
import { cloudFolderRefusal, unavailable } from "./cloud-folder-file-tools.ts";
import { type CloudToolContent, CloudToolRefusal, redactCloudWebhookSecrets } from "./cloud-native-tool-boundary.ts";
import type { CloudRuntimeErrorCategory } from "./cloud-runtime-observability.ts";

const WRITER_STALE_REASONS = new Set(["exists", "missing", "version_changed", "unseen_change"]);
const WRITER_PARENT_REASONS = new Set(["parent_missing", "folder_missing"]);
const WRITER_DENIED_REASONS = new Set([
	"denied",
	"review_required",
	"review_denied",
	"not_a_writer",
	"owners_only",
	"rows_not_writable",
	"claim",
]);

export function deriveReleaseId(namespace: string, runId: string, callId: string, outputSha256: string): string {
	const hex = createHash("sha256").update(`${namespace}:${runId}:${callId}:${outputSha256}`).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((Number.parseInt(hex[16] ?? "0", 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function releaseToolText(options: {
	readonly folder: CloudCompanyFolderClient;
	readonly runId: string;
	readonly callId: string;
	readonly namespace: string;
	readonly releaseIdOverride?: string;
	readonly rawOutput: string;
	readonly reads: readonly CloudCompanyFolderRelease[];
	readonly signal: AbortSignal;
	readonly alreadyRedacted?: boolean;
	readonly mapError?: boolean;
}): Promise<string> {
	const text = options.alreadyRedacted ? options.rawOutput : redactCloudWebhookSecrets(options.rawOutput);
	const outputSha256 = createHash("sha256").update(text, "utf8").digest("hex");
	const id =
		options.releaseIdOverride ?? deriveReleaseId(options.namespace, options.runId, options.callId, outputSha256);
	try {
		await options.folder.release(id, options.reads, outputSha256, options.signal);
	} catch (error) {
		if (options.mapError !== false) unavailable(error, "shown");
		throw error;
	}
	return text;
}

export async function readStructuredFolderText(
	folder: CloudCompanyFolderClient,
	path: string,
	maxBytes: number,
	signal: AbortSignal,
	unreadableMessage: string,
	what = "read",
): Promise<{ entry: CloudCompanyFolderFileEntry; text: string } | null> {
	try {
		return await folder.readText(path, maxBytes, signal);
	} catch (error) {
		if (error instanceof CloudCompanyPathNotText) throw new CloudToolRefusal(unreadableMessage);
		return unavailable(error, what);
	}
}

export async function readFolderEntry(
	folder: CloudCompanyFolderClient,
	path: string,
	signal: AbortSignal,
	what = "read",
) {
	try {
		return (await folder.read(path, signal)).entry;
	} catch (error) {
		return unavailable(error, what);
	}
}

function classifyWriterReason(outcome: unknown, reason: unknown): CloudRuntimeErrorCategory {
	const text = typeof reason === "string" ? reason : "";
	if (
		outcome === "conflict" ||
		WRITER_STALE_REASONS.has(text) ||
		/changed since (?:it was|they were) read/i.test(text)
	)
		return "stale_version";
	if (WRITER_PARENT_REASONS.has(text)) return "parent_missing";
	if (
		outcome === "denied" ||
		WRITER_DENIED_REASONS.has(text) ||
		/declined this change|may not change|not saved \(denied\)/i.test(text)
	)
		return "authority_unavailable";
	return "invalid_arguments";
}

export function folderWriterRefusal(content: CloudToolContent): CloudRuntimeErrorCategory | undefined {
	const base = cloudFolderRefusal(content);
	if (base !== undefined) return base;
	type Receipt = {
		state?: unknown;
		outcome?: unknown;
		reason?: unknown;
		changed?: unknown;
		refused?: unknown;
		hires?: unknown;
	} | null;
	let whole: Receipt;
	try {
		whole = (content.kind === "text" ? JSON.parse(content.value) : content.value) as Receipt;
	} catch {
		return undefined;
	}
	if (!whole || typeof whole !== "object") return undefined;
	if (
		whole.outcome === "conflict" ||
		whole.outcome === "denied" ||
		whole.outcome === "refused" ||
		whole.outcome === "blocked"
	) {
		if (Array.isArray(whole.hires)) {
			for (const row of whole.hires as Receipt[]) {
				if (row && (row.outcome === "conflict" || row.outcome === "denied" || row.outcome === "refused"))
					return classifyWriterReason(row.outcome, row.reason);
			}
		}
		return classifyWriterReason(whole.outcome, whole.reason);
	}
	if (whole.state === "refused") return classifyWriterReason(whole.outcome, whole.reason);
	if (whole.changed === false && typeof whole.refused === "string" && whole.refused.length > 0)
		return classifyWriterReason(undefined, whole.refused);
	return undefined;
}

export function fitListCount(
	total: number,
	render: (count: number) => string,
	fits: (text: string) => boolean,
): { readonly count: number; readonly text: string } {
	const safeRender = (count: number): string | null => {
		try {
			return render(count);
		} catch {
			return null;
		}
	};
	if (total <= 1) return { count: total, text: render(total) };
	const whole = safeRender(total);
	if (whole !== null && fits(whole)) return { count: total, text: whole };
	let low = 1;
	let high = total - 1;
	let bestText: string | null = null;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		const candidate = safeRender(middle);
		if (candidate !== null && fits(candidate)) {
			low = middle;
			bestText = candidate;
		} else {
			high = middle - 1;
		}
	}
	return { count: low, text: bestText ?? render(low) };
}

export function fitCutText(
	whole: string,
	render: (shown: string, truncated: boolean) => string,
	fits: (text: string) => boolean,
): string {
	const full = render(whole, false);
	if (fits(full)) return full;
	const chars = Array.from(whole);
	let low = 0;
	let high = chars.length;
	let best: string | null = null;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		const candidate = render(chars.slice(0, middle).join(""), true);
		if (fits(candidate)) {
			low = middle;
			best = candidate;
		} else {
			high = middle - 1;
		}
	}
	return best ?? render(chars.slice(0, low).join(""), true);
}
