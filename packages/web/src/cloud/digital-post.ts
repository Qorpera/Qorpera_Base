import { POSTGRES_UUID_PATTERN } from "@qorpera/contracts";
import type { Cloud } from "./client.ts";
import { createKeptReplacements, createSecretCapture, type SecretCaptureTarget } from "./connectors.ts";
import { array, boundedInteger, CloudShapeError, cloudRecord, cloudUuid, oneOf, timestamp } from "./parse.ts";

export const DIGITAL_POST_INDEX_PATH = "digital-post/letters.json";
export const DIGITAL_POST_CONNECTOR = "digital_post";
export const DIGITAL_POST_INDEX_MAX_BYTES = 256 * 1024;
export const DIGITAL_POST_LETTER_MAX_BYTES = 1024 * 1024;

export type DigitalPostStatus = "waiting" | "current" | "failed" | "refused" | "disconnected";
const STATUSES = ["waiting", "current", "failed", "refused", "disconnected"] as const;

export interface DigitalPostSupplier {
	readonly environment: "test" | "production";
	readonly cvr: string;
	readonly addresses: readonly string[];
}

export interface DigitalPostConnection {
	readonly connected: boolean;
	readonly status: DigitalPostStatus;
	readonly secretId?: string;
	readonly supplier?: DigitalPostSupplier;
	readonly systemId?: string;
	readonly fetchedAt?: string;
	readonly lastError?: string;
	readonly letters: number;
	readonly waitingForFolder: number;
	readonly held: number;
}

export interface DigitalPostLetter {
	readonly messageUuid: string;
	readonly folder: string;
	readonly title: string;
	readonly sender: string;
	readonly senderId: string;
	readonly created: string;
	readonly received: string;
	readonly mandatory: boolean;
	readonly legalNotification: boolean;
	readonly replyBy?: string;
	readonly caseId?: string;
	readonly files: number;
	readonly text: boolean;
	readonly snippet?: string;
}

function digitalPostId(value: unknown): value is string {
	return typeof value === "string" && POSTGRES_UUID_PATTERN.test(value);
}
const FOLDER = /^digital-post\/[0-9]{4}\/[^/]+$/;

function absent(value: unknown): boolean {
	return value === undefined || value === null;
}

function text(value: unknown, maximum: number): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= maximum ? value : undefined;
}

function parseSupplier(value: unknown): DigitalPostSupplier | undefined {
	if (absent(value)) return undefined;
	const input = cloudRecord(value, "Digital Post supplier");
	const cvr = text(input.cvr, 8);
	if (!cvr || !/^[0-9]{8}$/.test(cvr)) throw new CloudShapeError("Digital Post supplier");
	return {
		environment: oneOf(input.environment, ["test", "production"] as const, "Digital Post environment"),
		cvr,
		addresses: array(input.addresses, "Digital Post addresses").map((address) => {
			const shown = text(address, 64);
			if (!shown) throw new CloudShapeError("Digital Post address");
			return shown;
		}),
	};
}

function systemIdOf(value: unknown): string {
	if (!digitalPostId(value)) throw new CloudShapeError("Digital Post system");
	return value;
}

export async function readDigitalPost(
	cloud: Cloud,
	environmentId: string,
	signal?: AbortSignal,
): Promise<DigitalPostConnection> {
	const args = { p_environment_id: environmentId };
	const input = cloudRecord(
		await (signal
			? cloud.rpc("qorpera_member_digital_post", args, signal)
			: cloud.rpc("qorpera_member_digital_post", args)),
		"Digital Post",
	);
	if (input.schema !== "qorpera.member-digital-post/v1") throw new CloudShapeError("Digital Post");
	const supplier = parseSupplier(input.supplier);
	const lastError = text(input.lastError, 300);
	return {
		connected: input.connected === true,
		status: oneOf(input.status, STATUSES, "Digital Post status"),
		...(absent(input.secretId) ? {} : { secretId: cloudUuid(input.secretId, "Digital Post connection") }),
		...(supplier ? { supplier } : {}),
		...(absent(input.systemId) ? {} : { systemId: systemIdOf(input.systemId) }),
		...(absent(input.fetchedAt) ? {} : { fetchedAt: timestamp(input.fetchedAt, "Digital Post fetch time") }),
		...(lastError ? { lastError } : {}),
		letters: boundedInteger(input.letters, "Digital Post letters", 0, Number.MAX_SAFE_INTEGER),
		waitingForFolder: boundedInteger(input.waitingForFolder, "Digital Post letters", 0, Number.MAX_SAFE_INTEGER),
		held: boundedInteger(input.held, "Digital Post held letters", 0, Number.MAX_SAFE_INTEGER),
	};
}

function parseLetter(value: unknown): DigitalPostLetter | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const input = value as Record<string, unknown>;
	const messageUuid = typeof input.messageUuid === "string" ? input.messageUuid : "";
	const folder = typeof input.folder === "string" ? input.folder : "";
	const title = text(input.title, 2000);
	const sender = text(input.sender, 2000);
	const received = typeof input.received === "string" ? input.received : "";
	if (
		!digitalPostId(messageUuid) ||
		!FOLDER.test(folder) ||
		!title ||
		!sender ||
		Number.isNaN(Date.parse(received)) ||
		typeof input.mandatory !== "boolean" ||
		typeof input.legalNotification !== "boolean"
	)
		return null;
	const replyBy = text(input.replyBy, 2000);
	const caseId = text(input.caseId, 2000);
	const snippet = text(input.snippet, 1000);
	return {
		messageUuid,
		folder,
		title,
		sender,
		senderId: text(input.senderId, 2000) ?? "",
		created: text(input.created, 2000) ?? received,
		received,
		mandatory: input.mandatory,
		legalNotification: input.legalNotification,
		...(replyBy ? { replyBy } : {}),
		...(caseId ? { caseId } : {}),
		files: typeof input.files === "number" && Number.isSafeInteger(input.files) ? input.files : 0,
		text: input.text === true,
		...(snippet ? { snippet } : {}),
	};
}

export function parseDigitalPostLetters(textOfIndex: string): DigitalPostLetter[] {
	let input: unknown;
	try {
		input = JSON.parse(textOfIndex);
	} catch {
		return [];
	}
	const index = input as { schema?: unknown; letters?: unknown } | null;
	if (index?.schema !== "qorpera.digital-post-letters/v1" || !Array.isArray(index.letters)) return [];
	const seen = new Set<string>();
	return index.letters
		.map(parseLetter)
		.filter(
			(letter): letter is DigitalPostLetter =>
				letter !== null && !seen.has(letter.messageUuid) && !!seen.add(letter.messageUuid),
		)
		.sort((a, b) => Date.parse(b.received) - Date.parse(a.received));
}

export interface DigitalPostLetterText {
	readonly text: string;
	readonly documents: readonly string[];
}

export function parseDigitalPostLetterText(markdown: string): DigitalPostLetterText {
	const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
	const textAt = lines.indexOf("## Text");
	const head = textAt < 0 ? lines : lines.slice(0, textAt);
	const documentsAt = head.indexOf("## Documents");
	const documents: string[] = [];
	for (const line of documentsAt < 0 ? [] : head.slice(documentsAt + 1)) {
		if (line.startsWith("## ")) break;
		const link = /^- \[.*\]\(<([^>]*)>\)/.exec(line);
		if (!link) continue;
		let name: string;
		try {
			name = decodeURIComponent(link[1] ?? "");
		} catch {
			continue;
		}
		if (name && !name.includes("/") && name !== "." && name !== "..") documents.push(name);
	}
	return {
		text:
			textAt < 0
				? ""
				: lines
						.slice(textAt + 1)
						.join("\n")
						.trim(),
		documents,
	};
}

export function digitalPostKeyLooksValid(pasted: string): boolean {
	const compact = pasted.replace(/^\s*Basic\s+/i, "").replace(/\s+/g, "");
	if (
		compact.length < 8 ||
		compact.length > 1024 ||
		compact.length % 4 !== 0 ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)
	)
		return false;
	let decoded: string;
	try {
		decoded = atob(compact);
	} catch {
		return false;
	}
	const colon = decoded.indexOf(":");
	return (
		colon > 0 &&
		POSTGRES_UUID_PATTERN.test(decoded.slice(0, colon).toLowerCase()) &&
		/^[\x21-\x7e]{8,512}$/.test(decoded.slice(colon + 1))
	);
}

export function digitalPostAdminUrl(environment: DigitalPostSupplier["environment"]): string {
	return environment === "test" ? "https://admin.test.digitalpost.dk/login" : "https://admin.digitalpost.dk/login";
}

export interface DigitalPostKeys {
	save(apiKey: string, existingSecretId: string | undefined, signal?: AbortSignal): Promise<void>;
	disconnect(secretId: string, signal?: AbortSignal): Promise<void>;
}

export function createDigitalPostKeys(
	cloud: Cloud,
	profile: { profileId: string; environmentId: string },
	fetchImplementation: typeof fetch = fetch,
): DigitalPostKeys {
	const capture = createSecretCapture(cloud, profile, fetchImplementation);
	const replace = createKeptReplacements(capture);
	return {
		async save(apiKey, existingSecretId, signal) {
			signal?.throwIfAborted();
			const target: SecretCaptureTarget = {
				ownerKind: "company",
				ownerUserId: null,
				connectorId: DIGITAL_POST_CONNECTOR,
				secretName: "primary",
				purpose: "Digital Post",
				existingSecretId,
			};
			const fields = { api_key: apiKey.trim() };
			if (existingSecretId === undefined) await capture.send(await capture.ticket(target, signal), fields, signal);
			else await replace(existingSecretId, target, fields, signal);
		},
		async disconnect(secretId, signal) {
			signal?.throwIfAborted();
			const args = { p_profile_id: profile.profileId, p_secret_id: secretId };
			await (signal
				? cloud.rpc("qorpera_revoke_cloud_secret", args, signal)
				: cloud.rpc("qorpera_revoke_cloud_secret", args));
		},
	};
}
