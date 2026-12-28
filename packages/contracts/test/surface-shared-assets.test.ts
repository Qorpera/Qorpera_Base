import { describe, expect, it } from "vitest";
import {
	compileIdentityTokens,
	compileIdentityTokensCss,
	IDENTITY_TOKENS_CSS_PATH,
	IDENTITY_TOKENS_JSON_PATH,
	PRODUCT_CATALOG_PATH,
	PRODUCT_SPECS_PATH,
	sharedAssetsConsumedBy,
	sharedAssetsProducedBy,
	sharedProductAssetCandidates,
} from "../src/surface-shared-assets.ts";

describe("surface shared assets & live Identity CSS compiler", () => {
	it("compiles identity/tokens.json colors, fonts, radius, and spacing into CSS custom properties", () => {
		const compiled = compileIdentityTokens(
			JSON.stringify({
				brand: "Thetaband",
				colors: {
					primary: "#1c1917",
					accent: "#c65d3b",
					surface: "#f8f5f0",
					muted: "#ede7de",
				},
				typography: {
					heading: "Fraunces",
					body: "Plus Jakarta Sans",
					mono: "JetBrains Mono",
				},
				radius: {
					card: "14px",
					pill: "999px",
				},
				spacing: {
					section: "72px",
				},
			}),
		);
		expect(compiled.vars["--q-color-accent"]).toBe("#c65d3b");
		expect(compiled.vars["--brand-accent"]).toBe("#c65d3b");
		expect(compiled.vars["--q-color-surface"]).toBe("#f8f5f0");
		expect(compiled.vars["--brand-surface"]).toBe("#f8f5f0");
		expect(compiled.vars["--q-font-heading"]).toContain("Fraunces");
		expect(compiled.vars["--font-body"]).toContain('"Plus Jakarta Sans"');
		expect(compiled.vars["--q-radius-card"]).toBe("14px");
		expect(compiled.vars["--q-space-section"]).toBe("72px");
		expect(compiled.css).toMatch(/^:root \{[\s\S]+\}\n$/);
	});

	it("rejects CSS injection payloads while keeping safe sibling tokens", () => {
		const css = compileIdentityTokensCss(
			JSON.stringify({
				colors: {
					accent: "#2563eb",
					evil: "#fff; } body { background: url(https://evil.example/x); }",
					nestedEvil: "url(javascript:alert(1))",
				},
				typography: {
					heading: "Inter; } script { display: block",
					body: "Inter",
				},
			}),
		);
		expect(css).toContain("--q-color-accent: #2563eb;");
		expect(css).toContain("--q-font-body: Inter,");
		expect(css).not.toContain("evil.example");
		expect(css).not.toContain("javascript:");
		expect(css).not.toContain("script");
	});

	it("rejects malformed quotes, empty font tokens, and newline or tab characters in colors and fonts", () => {
		const compiled = compileIdentityTokens(
			JSON.stringify({
				colors: {
					valid: "rgb(10, 20, 30)",
					withNewline: "rgb(10,\n20, 30)",
					withTab: "rgb(10,\t20, 30)",
					withCr: "rgb(10,\r20, 30)",
				},
				typography: {
					heading: '"Inter", -apple-system, sans-serif',
					body: '"Inter, sans-serif',
					mono: "Fraunces\nInjected",
					display: "\"Inter'",
					caption: "Inter, , sans-serif",
				},
			}),
		);
		expect(compiled.vars["--q-color-valid"]).toBe("rgb(10, 20, 30)");
		expect(compiled.vars["--q-color-with-newline"]).toBeUndefined();
		expect(compiled.vars["--q-color-with-tab"]).toBeUndefined();
		expect(compiled.vars["--q-color-with-cr"]).toBeUndefined();
		expect(compiled.vars["--q-font-heading"]).toBe('"Inter", -apple-system, sans-serif');
		expect(compiled.vars["--q-font-body"]).toBeUndefined();
		expect(compiled.vars["--q-font-mono"]).toBeUndefined();
		expect(compiled.vars["--q-font-display"]).toBeUndefined();
		expect(compiled.vars["--q-font-caption"]).toBeUndefined();
	});

	it("declares bidirectional cross-surface shared company file links", () => {
		expect(
			sharedAssetsProducedBy("identity").some((link) => link.sourcePaths.includes(IDENTITY_TOKENS_CSS_PATH)),
		).toBe(true);
		expect(
			sharedAssetsConsumedBy("website").some((link) => link.sourcePaths.includes(IDENTITY_TOKENS_JSON_PATH)),
		).toBe(true);
		expect(sharedAssetsConsumedBy("website").some((link) => link.sourcePaths.includes(PRODUCT_CATALOG_PATH))).toBe(
			true,
		);
		expect(sharedAssetsProducedBy("product").some((link) => link.sourcePaths.includes(PRODUCT_CATALOG_PATH))).toBe(
			true,
		);
	});

	it("resolves shared product assets from the primary product root with fallback to product/", () => {
		expect(sharedProductAssetCandidates()).toEqual({
			specsPaths: [PRODUCT_SPECS_PATH],
			catalogPaths: [PRODUCT_CATALOG_PATH],
		});
		expect(
			sharedProductAssetCandidates(["/surfaces/thetabands/", "surfaces/travel-case", "surfaces/thetabands"]),
		).toEqual({
			specsPaths: ["surfaces/thetabands/specs.json"],
			catalogPaths: ["surfaces/thetabands/catalog.json"],
		});
	});
});
