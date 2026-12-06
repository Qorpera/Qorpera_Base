import { describe, expect, it } from "vitest";
import {
	parseCodeGitTokenSummary,
	parseCreatedCodeGitToken,
	parseRevokedCodeGitToken,
	WireValueError,
} from "../src/index.ts";

const tokenId = "0f5d6a1e-7c1b-4a6e-9f10-2b3c4d5e6f70";
const userId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const createdAt = "2026-11-21T03:00:00Z";
const expiresAt = "2027-02-19T03:00:00Z";

describe("code-git-tokens parsers", () => {
	it("parses valid summary, created, and revoked payloads and normalizes UUID casing", () => {
		const summary = parseCodeGitTokenSummary({
			id: tokenId.toUpperCase(),
			userId: userId.toUpperCase(),
			label: "CI deploy key",
			tokenPrefix: "qgp_abcd1234",
			scope: "write",
			owner: "acme",
			name: "web",
			createdAt,
			expiresAt,
			lastUsedAt: "2026-11-22T01:00:00+00:00",
			revokedAt: null,
		});
		expect(summary).toEqual({
			id: tokenId,
			userId,
			label: "CI deploy key",
			tokenPrefix: "qgp_abcd1234",
			scope: "write",
			owner: "acme",
			name: "web",
			createdAt,
			expiresAt,
			lastUsedAt: "2026-11-22T01:00:00+00:00",
			revokedAt: null,
		});

		const created = parseCreatedCodeGitToken({
			id: tokenId,
			token: "qgp_secret_token_value",
			tokenPrefix: "qgp_secret",
			label: "Local git",
			scope: "read",
			owner: null,
			name: undefined,
			createdAt,
			expiresAt,
		});
		expect(created.owner).toBeNull();
		expect(created.name).toBeNull();
		expect(created.token).toBe("qgp_secret_token_value");

		expect(parseRevokedCodeGitToken({ id: tokenId, revokedAt: createdAt })).toEqual({
			id: tokenId,
			revokedAt: createdAt,
		});
	});

	it("rejects malformed UUIDs, timestamps, empty optional strings, control bytes, and overlong values with WireValueError", () => {
		const validSummary = {
			id: tokenId,
			userId,
			label: "CI",
			tokenPrefix: "qgp_1234",
			scope: "read",
			owner: null,
			name: null,
			createdAt,
			expiresAt,
			lastUsedAt: null,
			revokedAt: null,
		};

		const badSummaries: unknown[] = [
			{ ...validSummary, id: "not-a-uuid" },
			{ ...validSummary, userId: "not-a-uuid" },
			{ ...validSummary, label: "" },
			{ ...validSummary, label: "x".repeat(81) },
			{ ...validSummary, label: "bad\0nul" },
			{ ...validSummary, tokenPrefix: "x".repeat(33) },
			{ ...validSummary, scope: "admin" },
			{ ...validSummary, owner: "" },
			{ ...validSummary, name: "" },
			{ ...validSummary, createdAt: "2026-11-21" },
			{ ...validSummary, expiresAt: "invalid" },
			{ ...validSummary, lastUsedAt: "2026-02-30T00:00:00Z" },
			{ ...validSummary, revokedAt: "" },
		];
		for (const candidate of badSummaries) {
			expect(() => parseCodeGitTokenSummary(candidate)).toThrow(WireValueError);
		}

		expect(() => parseRevokedCodeGitToken({ id: "bad", revokedAt: createdAt })).toThrow(WireValueError);
		expect(() => parseRevokedCodeGitToken({ id: tokenId, revokedAt: "bad" })).toThrow(WireValueError);

		const secret = `qgp_${"s".repeat(300)}`;
		try {
			parseCreatedCodeGitToken({
				id: tokenId,
				token: secret,
				tokenPrefix: "qgp_1234",
				label: "CI",
				scope: "read",
				owner: null,
				name: null,
				createdAt,
				expiresAt,
			});
			expect.unreachable("should reject overlong token");
		} catch (error) {
			expect(error).toBeInstanceOf(WireValueError);
			expect((error as Error).message).not.toContain(secret);
		}
	});
});
