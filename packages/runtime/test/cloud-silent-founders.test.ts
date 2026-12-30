import type { JsonValue } from "@qorpera/contracts";
import { cloudCoFounderPlanningRun, cloudRuntimeHireBehavior } from "@qorpera/runtime/cloud-runtime-hire-overlays";
import { companyIsPastFirstDay } from "@qorpera/runtime/cloud-surface-tools";
import { describe, expect, it } from "vitest";

const LAUNCH = "# Starting on Day 0";
const HELLO = "Send a brief, warm hello";
const PAST = "# Past the first day";
const surface = (kind: string, archetype: string, activeSessions: JsonValue[] = []): JsonValue => ({
	kind,
	archetype,
	activeSessions,
});
const SEEDED = [surface("identity", "studio"), surface("strategy", "studio"), surface("inbox", "ops")];

describe("the first day", () => {
	const role = (pastFirstDay: boolean, visionAgreed = false) =>
		cloudRuntimeHireBehavior("cofounder", { has: () => true, visionAgreed, surfaceFirst: true, pastFirstDay });

	it("is over once the company has a surface of its own or an open session", () => {
		expect(companyIsPastFirstDay({ surfaces: SEEDED })).toBe(false);
		expect(companyIsPastFirstDay({ surfaces: [...SEEDED, surface("website", "live_build")] })).toBe(true);
		expect(companyIsPastFirstDay({ surfaces: [surface("identity", "studio", [{ state: "ready" }])] })).toBe(true);
	});

	it("is over a day after the Co-Founder was hired, even when nothing is open any more", () => {
		const hired = (hiredAt: string, cofounder = true): JsonValue => ({
			surfaces: SEEDED,
			at: "2026-12-29T09:00:00Z",
			agents: [{ cofounder, hiredAt }],
		});
		expect(companyIsPastFirstDay(hired("2026-12-28T15:00:00Z"))).toBe(false);
		expect(companyIsPastFirstDay(hired("2026-12-28T08:00:00Z"))).toBe(true);
		expect(companyIsPastFirstDay(hired("2026-12-01T08:00:00Z", false))).toBe(false);
	});

	it("is not told again when the company could not be read", () => {
		const unread: (JsonValue | undefined)[] = [null, undefined, {}, [], { questions: {} }, { surfaces: {} }];
		for (const senses of unread) expect(companyIsPastFirstDay(senses)).toBe(true);
	});

	it("is told as the first day only until it is over", () => {
		expect(role(false)).toContain(LAUNCH);
		expect(role(false)).toContain(HELLO);
		expect(role(false)).not.toContain(PAST);
		for (const text of [role(true), role(true, true)]) {
			expect(text).not.toContain(LAUNCH);
			expect(text).not.toContain(HELLO);
			expect(text).toContain(PAST);
			expect(text).toContain("their silence never stops the company");
		}
	});
});

describe("the planning run while the founders are silent", () => {
	const planning = (tools: readonly string[], surfaceFirst = true) =>
		cloudCoFounderPlanningRun({ has: (tool) => tools.includes(tool), visionAgreed: false, surfaceFirst });

	it("moves on after two working days without deciding for the founders", () => {
		const text = planning(["inspect_surface_session", "steer_surface_session", "manage_surface_automation"]);
		expect(text).toContain("For two working days it is theirs alone");
		expect(text).toContain(
			"askedAt in senses.questions.oldest for a card, and updatedAt from inspect_surface_session",
		);
		expect(text).toContain("with steer_surface_session so that every other direction stays as it was");
		expect(text).toContain("never approve, discard, or publish for them");
		expect(text).toContain(
			"leave spending and anything that reaches people outside the company until a member says yes",
		);
		expect(text).toContain("If nothing is worth doing, do nothing");
		expect(text).toContain("never pause or delete cofounder-pulse unless a member asks");
	});

	it("names only tools the run has, and leaves the older playbook alone", () => {
		expect(planning([])).toContain("no longer holds the company");
		expect(planning([])).not.toMatch(/inspect_surface_session|steer_surface_session|updatedAt/);
		expect(planning([], false)).not.toContain("For two working days it is theirs alone");
	});
});
