import { randomUUID } from "node:crypto";
import type { SurfaceKind } from "@qorpera/contracts";
import { expect, it } from "vitest";
import {
	CLAUDE_CODING_SYSTEM_NOTE,
	CLAUDE_SURFACE_CODING_SYSTEM_NOTE,
	repositoryPricesSection,
} from "../src/cloud-native-coding-runtime.ts";
import { PLATFORM_SKILL_FILES } from "../src/cloud-platform-skills.ts";
import {
	buildSurfaceTurnBrief,
	type CompanyInterfacesContext,
	PROPOSE_PRICES,
	SURFACE_STAGED_CODING_INSTRUCTIONS,
	type SurfaceTurnBriefInput,
} from "../src/cloud-surface-turn-context.ts";

const times = (surfaceKind: SurfaceKind, extra: Partial<SurfaceTurnBriefInput> = {}) =>
	buildSurfaceTurnBrief({
		sessionId: randomUUID(),
		surfaceSlug: "page",
		surfaceTitle: "Page",
		sourceKind: "code_repo",
		surfaceArchetype: "live_build",
		surfaceKind,
		repositoryKey: "surfaces/page",
		briefMarkdown: null,
		appliesDirectly: false,
		...extra,
	}).split(PROPOSE_PRICES).length - 1;

it.each(["website", "web_app", "mobile_app", "desktop_app"] as const)(
	"a staged %s may show a proposed price",
	(kind) => {
		expect(times(kind)).toBe(1);
	},
);

it("an internal reconciliation may not, since nobody looks at it again", () => {
	expect(times("website", { isInternalReconciliation: true })).toBe(0);
	expect(times("web_app", { isInternalReconciliation: true })).toBe(0);
	for (const everyTurn of [
		SURFACE_STAGED_CODING_INSTRUCTIONS,
		CLAUDE_SURFACE_CODING_SYSTEM_NOTE,
		CLAUDE_CODING_SYSTEM_NOTE,
	])
		expect(everyTurn).not.toContain(PROPOSE_PRICES);
});

it("goes by what the database stored for the session, not by the kind", () => {
	expect(times("website", { appliesDirectly: true })).toBe(0);
	expect(times("website", { appliesDirectly: undefined })).toBe(0);
	expect(times("custom", { appliesDirectly: true })).toBe(0);
	expect(times("custom", { missionId: randomUUID() })).toBe(1);
});

it("a Product session may not, and is still told never to invent a price", () => {
	const product = {
		sourceKind: "folder",
		surfaceArchetype: "studio",
		repositoryKey: null,
		folderRoot: "product",
	} as const;
	expect(times("product", { ...product, appliesDirectly: true })).toBe(0);
	expect(times("product", { ...product, missionId: randomUUID() })).toBe(0);
	expect(PLATFORM_SKILL_FILES["product-studio"]).toContain("Never invent a price");
});

it("a repository website says it in the notice, unless an Interface uses a part of the repository", () => {
	const interfaces = (repositoryKey: string | null) =>
		({
			interfaces: [{ slug: "shop", repositoryKey, repositorySubpath: "apps/shop" }],
		}) as unknown as CompanyInterfacesContext;
	const site = { owner: "acme", name: "site" };
	expect(repositoryPricesSection(site, interfaces("acme/other"))).toContain(`${PROPOSE_PRICES} Say it in notice too`);
	expect(repositoryPricesSection(site, interfaces(null))).toContain(PROPOSE_PRICES);
	expect(repositoryPricesSection(site, interfaces("Acme/Site"))).toBeNull();
	expect(repositoryPricesSection(site, undefined)).toBeNull();
	expect(repositoryPricesSection(null, interfaces(null))).toBeNull();
});
