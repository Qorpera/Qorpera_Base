import { describe, expect, it } from "vitest";
import { isKnownRpc, RPC_CATALOG, RPC_CATALOG_META, validateRpcArgs } from "../src/rpc-catalog.ts";
import { type InferSchema, SchemaValidationError, s } from "../src/schema.ts";

describe("schema DSL", () => {
	it("parses and narrows primitive and composite schemas", () => {
		const userSchema = s.closedObject({
			id: s.uuid(),
			digest: s.sha256(),
			name: s.string({ minLength: 1, maxLength: 40, trim: true }),
			role: s.enum(["owner", "member"] as const),
			age: s.int({ min: 0, max: 150 }),
			active: s.boolean(),
			tags: s.array(s.string({ minLength: 1 }), { maxLength: 5 }),
			note: s.optional(s.nullable(s.string())),
			meta: s.optional(s.record(s.number({ min: 0 }), { maxEntries: 4 })),
		});

		type User = InferSchema<typeof userSchema>;
		const parsed: User = userSchema.parse({
			id: "123e4567-e89b-42d3-a456-426614174000",
			digest: "a".repeat(64),
			name: "  Jonas  ",
			role: "owner",
			age: 34,
			active: true,
			tags: ["founder"],
			note: null,
			meta: { score: 9.5 },
		});

		expect(parsed).toEqual({
			id: "123e4567-e89b-42d3-a456-426614174000",
			digest: "a".repeat(64),
			name: "Jonas",
			role: "owner",
			age: 34,
			active: true,
			tags: ["founder"],
			note: null,
			meta: { score: 9.5 },
		});

		const omittedOptional = userSchema.parse({
			id: "123e4567-e89b-42d3-a456-426614174000",
			digest: "b".repeat(64),
			name: "Ada",
			role: "member",
			age: 29,
			active: false,
			tags: [],
		});
		expect("note" in omittedOptional).toBe(false);
		expect("meta" in omittedOptional).toBe(false);
	});

	it("reports exact nested paths and rejects unknown properties in closedObject", () => {
		const payload = s.closedObject({
			items: s.array(
				s.closedObject({
					kind: s.literal("job"),
					retries: s.int({ min: 0 }),
				}),
			),
		});

		const badItem = payload.safeParse({
			items: [
				{ kind: "job", retries: 0 },
				{ kind: "job", retries: 1.5 },
			],
		});
		expect(badItem.ok).toBe(false);
		if (!badItem.ok) {
			expect(badItem.path).toBe("items[1].retries");
			expect(badItem.message).toContain("safe integer");
		}

		expect(() => payload.parse({ items: [], extra: true })).toThrow(SchemaValidationError);
		const extra = payload.safeParse({ items: [], extra: true });
		expect(extra.ok).toBe(false);
		if (!extra.ok) {
			expect(extra.path).toBe("extra");
			expect(extra.message).toContain("unexpected property");
		}
	});

	it("rejects prototype-polluting keys in record schemas and supports unions", () => {
		const rec = s.record(s.string());
		const malicious = JSON.parse('{"__proto__":"evil"}') as unknown;
		const res = rec.safeParse(malicious);
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.path).toBe("__proto__");
		}

		const response = s.union([
			s.closedObject({ ok: s.literal(true), value: s.string() }),
			s.closedObject({ ok: s.literal(false), error: s.string() }),
		]);
		expect(response.parse({ ok: true, value: "ready" })).toEqual({ ok: true, value: "ready" });
		expect(response.parse({ ok: false, error: "denied" })).toEqual({ ok: false, error: "denied" });
		expect(response.safeParse({ ok: "maybe" }).ok).toBe(false);
	});
});

describe("generated RPC catalog", () => {
	it("exposes live metadata and validates known and unknown RPC calls", () => {
		expect(RPC_CATALOG_META.rpcCount).toBeGreaterThan(2500);
		expect(RPC_CATALOG_META.migrationCount).toBeGreaterThan(1000);
		expect(RPC_CATALOG_META.migrationsSha256).toMatch(/^[0-9a-f]{64}$/);
		expect(Object.keys(RPC_CATALOG).length).toBe(RPC_CATALOG_META.rpcCount);

		expect(isKnownRpc("qorpera_accept_profile_invitation")).toBe(true);
		expect(isKnownRpc("qorpera_definitely_not_real_rpc")).toBe(false);

		const unknownRes = validateRpcArgs("qorpera_definitely_not_real_rpc", {});
		expect(unknownRes.ok).toBe(false);

		const validAccept = validateRpcArgs("qorpera_accept_profile_invitation", {
			p_invitation_id: "123e4567-e89b-42d3-a456-426614174000",
		});
		expect(validAccept).toEqual({ ok: true });

		const wrongArg = validateRpcArgs("qorpera_accept_profile_invitation", {
			p_wrong_param: "123e4567-e89b-42d3-a456-426614174000",
		});
		expect(wrongArg.ok).toBe(false);
	});
});
