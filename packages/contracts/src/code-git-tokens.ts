import { parseBoundedText, parseRecord, parseTimestamp, parseUuid, WireValueError } from "./wire-values.ts";

export const CODE_GIT_TOKEN_SCOPES = ["read", "write"] as const;
export type CodeGitTokenScope = (typeof CODE_GIT_TOKEN_SCOPES)[number];

export interface CodeGitTokenSummary {
	readonly id: string;
	readonly userId: string;
	readonly label: string;
	readonly tokenPrefix: string;
	readonly scope: CodeGitTokenScope;
	readonly owner: string | null;
	readonly name: string | null;
	readonly createdAt: string;
	readonly expiresAt: string;
	readonly lastUsedAt: string | null;
	readonly revokedAt: string | null;
}

export interface CreatedCodeGitToken {
	readonly id: string;
	readonly token: string;
	readonly tokenPrefix: string;
	readonly label: string;
	readonly scope: CodeGitTokenScope;
	readonly owner: string | null;
	readonly name: string | null;
	readonly createdAt: string;
	readonly expiresAt: string;
}

export interface RevokedCodeGitToken {
	readonly id: string;
	readonly revokedAt: string;
}

const MAX_LABEL_CHARS = 80;
const MAX_TOKEN_PREFIX_CHARS = 32;
const MAX_TOKEN_CHARS = 256;
const MAX_OWNER_CHARS = 64;
const MAX_REPO_NAME_CHARS = 128;

function parseOptionalBoundedText(value: unknown, label: string, maxLength: number): string | null {
	if (value === undefined || value === null) return null;
	return parseBoundedText(value, label, maxLength);
}

function parseOptionalTimestamp(value: unknown, label: string): string | null {
	if (value === undefined || value === null) return null;
	return parseTimestamp(value, label).text;
}

function parseScope(value: unknown, label: string): CodeGitTokenScope {
	if (value === "read" || value === "write") return value;
	throw new WireValueError(label);
}

export function parseCodeGitTokenSummary(value: unknown): CodeGitTokenSummary {
	const label = "CodeGitTokenSummary";
	const record = parseRecord(value, label);
	return {
		id: parseUuid(record.id, `${label}.id`),
		userId: parseUuid(record.userId, `${label}.userId`),
		label: parseBoundedText(record.label, `${label}.label`, MAX_LABEL_CHARS),
		tokenPrefix: parseBoundedText(record.tokenPrefix, `${label}.tokenPrefix`, MAX_TOKEN_PREFIX_CHARS),
		scope: parseScope(record.scope, `${label}.scope`),
		owner: parseOptionalBoundedText(record.owner, `${label}.owner`, MAX_OWNER_CHARS),
		name: parseOptionalBoundedText(record.name, `${label}.name`, MAX_REPO_NAME_CHARS),
		createdAt: parseTimestamp(record.createdAt, `${label}.createdAt`).text,
		expiresAt: parseTimestamp(record.expiresAt, `${label}.expiresAt`).text,
		lastUsedAt: parseOptionalTimestamp(record.lastUsedAt, `${label}.lastUsedAt`),
		revokedAt: parseOptionalTimestamp(record.revokedAt, `${label}.revokedAt`),
	};
}

export function parseCreatedCodeGitToken(value: unknown): CreatedCodeGitToken {
	const label = "CreatedCodeGitToken";
	const record = parseRecord(value, label);
	return {
		id: parseUuid(record.id, `${label}.id`),
		token: parseBoundedText(record.token, `${label}.token`, MAX_TOKEN_CHARS),
		tokenPrefix: parseBoundedText(record.tokenPrefix, `${label}.tokenPrefix`, MAX_TOKEN_PREFIX_CHARS),
		label: parseBoundedText(record.label, `${label}.label`, MAX_LABEL_CHARS),
		scope: parseScope(record.scope, `${label}.scope`),
		owner: parseOptionalBoundedText(record.owner, `${label}.owner`, MAX_OWNER_CHARS),
		name: parseOptionalBoundedText(record.name, `${label}.name`, MAX_REPO_NAME_CHARS),
		createdAt: parseTimestamp(record.createdAt, `${label}.createdAt`).text,
		expiresAt: parseTimestamp(record.expiresAt, `${label}.expiresAt`).text,
	};
}

export function parseRevokedCodeGitToken(value: unknown): RevokedCodeGitToken {
	const label = "RevokedCodeGitToken";
	const record = parseRecord(value, label);
	return {
		id: parseUuid(record.id, `${label}.id`),
		revokedAt: parseTimestamp(record.revokedAt, `${label}.revokedAt`).text,
	};
}
