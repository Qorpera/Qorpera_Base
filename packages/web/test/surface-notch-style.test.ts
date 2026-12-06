import { describe, expect, it } from "vitest";
import surfacesCss from "../src/styles/surfaces.css?raw";

function declarations(selector: string, source = surfacesCss): string {
	return (
		new RegExp(`^\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`, "m").exec(source)?.[1] ?? ""
	);
}

function containerBlock(query: string): string {
	const marker = `@container (${query}) {`;
	const start = surfacesCss.indexOf(marker);
	if (start === -1) return "";
	let depth = 1;
	let at = start + marker.length;
	while (at < surfacesCss.length && depth > 0) {
		if (surfacesCss[at] === "{") depth++;
		else if (surfacesCss[at] === "}") depth--;
		at++;
	}
	return surfacesCss.slice(start + marker.length, at - 1);
}

describe("surface notch track spacing", () => {
	it("uses symmetric 4px end padding on the open pill track", () => {
		expect(declarations(".surface-pill")).toContain("padding: 0 4px");
		expect(surfacesCss).not.toMatch(/\.surface-pill:has\(> \.surface-hide-panels:last-child\)/);
	});

	it("keeps Publish controls free of negative horizontal margins so Publish never clips when first or overlaps dividers", () => {
		for (const selector of [
			".surface-publish-main",
			".surface-publish-menu",
			".surface-publish > .surface-publish-no",
		]) {
			expect(declarations(selector)).not.toMatch(/margin-(left|right):\s*-/);
		}
		expect(declarations(".surface-pill > .surface-pill-divider:has(+ .surface-publish)")).toContain(
			"margin-right: 4px",
		);
		expect(
			declarations(".surface-pill > :is(.surface-pill-address, .surface-publish) + .surface-pill-divider"),
		).toContain("margin-left: 6px");
	});

	it("compacts pill address, toggles, and dividers at medium container widths before the 40em breakpoint", () => {
		const medium = containerBlock("max-width: 56em");
		expect(declarations(".surface-pill > .surface-pill-address", medium)).toContain("max-width: 150px");
		expect(declarations(".surface-pill-divider", medium)).toContain("margin: 0 8px");
		expect(declarations(".surface-toggle > button", medium)).toContain("padding: 0 11px");
		expect(declarations(".surface-pill:where(:has(> .surface-publish)) > .surface-pill-address", medium)).toContain(
			"max-width: 112px",
		);
		expect(
			declarations(":where(.surface-pill:has(> .surface-publish)) > .surface-toggle > button", medium),
		).toContain("padding: 0 9px");
		expect(declarations(".surface-pill:where(:has(> .surface-publish)) .surface-publish-main", medium)).toContain(
			"padding: 0 7px",
		);
		const narrow = containerBlock("max-width: 40em");
		expect(declarations(".surface-pill:where(:has(> .surface-publish)) > .surface-pill-address", narrow)).toContain(
			"max-width: 112px",
		);
		expect(
			declarations(":where(.surface-pill:has(> .surface-publish)) > .surface-toggle > button", narrow),
		).toContain("padding: 0 9px");
		expect(surfacesCss.indexOf("@container (max-width: 56em)")).toBeLessThan(
			surfacesCss.indexOf("@container (max-width: 40em)"),
		);
	});

	it("tightens Publish and Hide-panels divider margins at narrow container widths without overlap", () => {
		const narrow = containerBlock("max-width: 40em");
		expect(
			declarations(".surface-pill > :is(.surface-pill-address, .surface-publish) + .surface-pill-divider", narrow),
		).toContain("margin-left: 2px");
		expect(
			declarations(
				".surface-pill > .surface-pill-divider:has(+ :is(.surface-publish, .surface-hide-panels))",
				narrow,
			),
		).toContain("margin-right: 2px");
	});

	it("hides the trailing divider when the device switch is first and hidden on narrow viewports", () => {
		const compact = containerBlock("max-width: 33em");
		expect(compact).toContain(
			'.surface-pill > .surface-toggle[data-toggle="device"]:first-child + .surface-pill-divider',
		);
	});

	it("takes the hidden stage out of the page, so the framed workbench is the page's only child that grows", () => {
		expect(declarations(".surface-stage")).toContain("display: flex");
		expect(declarations(".surface-stage[hidden]")).toContain("display: none");
		expect(declarations(".surface-page.is-workbench > .workbench")).toContain("flex: 1 1 0");
	});

	it("nests no :has() inside :has() in surfaces.css", () => {
		const nested = [...surfacesCss.matchAll(/:has\(/g)].filter(({ index }) => {
			let depth = 1;
			for (let at = index + 5; at < surfacesCss.length && depth > 0; at++) {
				if (surfacesCss.startsWith(":has(", at)) return true;
				if (surfacesCss[at] === "(") depth++;
				else if (surfacesCss[at] === ")") depth--;
			}
			return false;
		});
		expect(nested.map(({ index }) => surfacesCss.slice(index, index + 80))).toEqual([]);
	});

	it("scales desktop websites via iframe transform and mobile phones via the outer sizer and phone shell", () => {
		const desktopZoom = declarations(
			'.surface-viewport[data-device="desktop"][data-site-zoomed] :is(iframe.surface-frame, iframe.site-frame)',
		);
		expect(desktopZoom).toContain("width: calc(100% / var(--site-zoom, 1))");
		expect(desktopZoom).toContain("height: calc(100% / var(--site-zoom, 1))");
		expect(desktopZoom).toContain("transform: scale(var(--site-zoom, 1))");
		expect(desktopZoom).toContain("transform-origin: 0 0");

		const mobileBody = declarations(
			'.surface-viewport[data-device="mobile"]:not(.is-compare-mobile) > .surface-viewport-body',
		);
		expect(mobileBody).toContain("overflow: auto");

		const phoneSizer = declarations(
			'.surface-viewport[data-device="mobile"]:not(.is-compare-mobile) .surface-phone-sizer',
		);
		expect(phoneSizer).toContain("width: calc(var(--phone-w) * var(--phone-scale, 1))");
		expect(phoneSizer).toContain("height: calc(var(--phone-h) * var(--phone-scale, 1))");

		const phoneShell = declarations(
			'.surface-viewport[data-device="mobile"]:not(.is-compare-mobile) :is(.surface-mount, .surface-frames, .surface-loading)',
		);
		expect(phoneShell).toContain("transform: scale(var(--phone-scale, 1))");
		expect(phoneShell).toContain("transform-origin: 0 0");
	});

	it("clears the top-right panel toggle button when showing the preview status pill with drawer collapsed", () => {
		const clearance = declarations(
			".surface-page:not(.has-drawer):not(.is-panels-hidden):has(> .surface-panel-toggle:not([hidden])) .surface-frames:not(.is-compare) .surface-preview-pill",
		);
		expect(clearance).toContain("right: 66px");
		expect(clearance).toContain("max-width: calc(100% - 80px)");
	});

	it("keeps phone corner controls spaced and stackable when the center notch is hidden", () => {
		expect(declarations(".surface-bar:has(> .surface-notch[hidden])")).toContain(
			"grid-template-columns: auto minmax(0, 1fr) auto",
		);
		expect(declarations(".surface-bar:is(.is-phone-stacked, .is-phone-tight) > .surface-phone-corner")).toContain(
			"grid-column: 1 / -1",
		);
		expect(declarations(".surface-bar.is-phone-tight > .surface-phone-corner.is-end")).toContain("grid-row: 2");
		expect(declarations(".surface-bar.is-phone-stacked.is-phone-tight > .surface-phone-corner.is-end")).toContain(
			"grid-row: 3",
		);
	});

	it("wraps long hostnames and change text inside the publish confirmation sheet without horizontal overflow", () => {
		const headingSub = declarations(".surface-publish-heading p");
		expect(headingSub).toContain("overflow-wrap: anywhere");
		expect(headingSub).not.toContain("white-space: nowrap");
		expect(declarations(".surface-publish-body")).toContain("grid-template-columns: minmax(0, 1fr)");
		const list = declarations(".surface-publish-changes");
		expect(list).toContain("grid-template-columns: minmax(0, 1fr)");
		expect(list).toContain("overflow-x: hidden");
		expect(declarations(".surface-publish-change")).toContain("grid-template-columns: minmax(0, 1fr)");
		expect(declarations(".surface-publish-change-top strong")).toContain("overflow-wrap: anywhere");
		expect(declarations(".surface-publish-change p")).toContain("overflow-wrap: anywhere");
	});

	it("hides default zoom and step buttons below 23em while keeping the zoomed menu and Hide panels", () => {
		const tight = containerBlock("max-width: 23em");
		expect(declarations(".surface-pill", tight)).toContain("padding: 0 2px");
		expect(tight).toContain(".surface-pill > .surface-zoom:not(.is-zoomed)");
		expect(tight).toContain(".surface-pill > .surface-pill-divider:has(+ .surface-zoom:not(.is-zoomed))");
		expect(tight).toContain(".surface-pill > .surface-zoom:not(.is-zoomed):first-child + .surface-pill-divider");
		expect(tight).toContain(".surface-pill > .surface-zoom .surface-zoom-step");
		expect(declarations(".surface-pill > .surface-zoom .surface-zoom-value", tight)).toContain("min-width: 0");
		expect(tight).not.toContain(".surface-zoom:only-child");
		expect(declarations(".surface-pill > .surface-hide-panels", tight)).toContain("width: 26px");
		expect(declarations(".surface-toggle > button", tight)).toContain("padding: 0 4px");
		expect(declarations(".surface-page.has-drawer .surface-composer")).toContain("calc(100% - 24px)");
	});
});
