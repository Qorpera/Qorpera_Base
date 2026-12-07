// @vitest-environment jsdom

import type { CloudMemberDataDescription, CloudMemberDataPage } from "@qorpera/cloud-client/cloud-member-data";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanyController } from "../src/app/company.ts";
import { CompanyDatabases, type CompanyDataCalls } from "../src/app/company-data.ts";
import { wantDataList } from "../src/app/data-page.ts";
import { disposeData, renderData } from "../src/app/views/data.ts";
import { squarify } from "../src/app/views/data-home.ts";
import { type DataLink, DataLinked } from "../src/app/views/data-links.ts";
import { DataParams } from "../src/app/views/data-params.ts";
import { fixture, id, profileA, session, settle, staff, stubFigureMotion, team, timestamp, userA } from "./fixtures.ts";

const asOf = "2026-11-15T10:00:00.000Z";
const etag = "0123456789abcdef0123456789abcdef";

const described: CloudMemberDataDescription = {
	databases: [
		{
			database: "shop",
			name: "Shop",
			about: null,
			write: true,
			list: true,
			applied: [],
			tables: [
				{
					name: "orders",
					kind: "table",
					key: ["id"],
					rows: 2,
					columns: [
						{ name: "id", type: "bigint", settable: true },
						{ name: "customer_id", type: "bigint", settable: true },
						{ name: "title", type: "text", settable: true },
					],
					references: [{ columns: ["customer_id"], table: "customers", to: ["id"] }],
				},
				{
					name: "customers",
					kind: "table",
					key: ["id"],
					rows: 1,
					columns: [
						{ name: "id", type: "bigint", settable: false },
						{ name: "name", type: "text", settable: true },
					],
				},
			],
			questions: [],
			changes: [],
		},
	],
	companyBytes: 1,
	limitBytes: 2,
};

const cleanup: (() => void)[] = [];
beforeEach(() => {
	stubFigureMotion();
	vi.stubGlobal("innerWidth", 1280);
	vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
	for (const dispose of cleanup.splice(0).reverse()) dispose();
	document.body.replaceChildren();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("DataLinked scalar coercion and bounded retries (SLICE22-04)", () => {
	it("resolves bigint string vs number FK values without infinite retries when page.more is true", async () => {
		const link: DataLink = { column: "customer_id", table: "customers", to: "id" };
		const rows = vi.fn(
			async (): Promise<CloudMemberDataPage> => ({
				columns: ["id", "name"],
				key: ["id"],
				rows: [{ values: ["42", "Acme"], seen: "s1" }],
				more: true,
				etag,
				asOf,
			}),
		);
		const arrived = vi.fn();
		const linked = new DataLinked(
			() => ({ rows }) as unknown as CompanyDataCalls,
			new AbortController().signal,
			arrived,
		);

		linked.want("shop", link, [42]);
		await settle();
		expect(linked.row("shop", link, 42)?.values).toEqual(["42", "Acme"]);
		linked.want("shop", link, [42]);
		await settle();
		expect(rows).toHaveBeenCalledTimes(1);
		expect(arrived).toHaveBeenCalledTimes(1);
	});

	it("bounds retries for persistently missing keys under page.more", async () => {
		const link: DataLink = { column: "customer_id", table: "customers", to: "id" };
		const rows = vi.fn(
			async (): Promise<CloudMemberDataPage> => ({
				columns: ["id", "name"],
				key: ["id"],
				rows: [{ values: ["other", "Other"], seen: "s1" }],
				more: true,
				etag,
				asOf,
			}),
		);
		const linked = new DataLinked(
			() => ({ rows }) as unknown as CompanyDataCalls,
			new AbortController().signal,
			() => {},
		);

		for (let i = 0; i < 6; i++) {
			linked.want("shop", link, ["missing"]);
			await settle();
		}
		expect(rows).toHaveBeenCalledTimes(3);
	});
});

describe("DataListView deep links, permissions, and cell patching (SLICE22-04, SLICE22-05)", () => {
	it("applies wantDataList deep link even when DataListView is already mounted", async () => {
		const controller = new CompanyController(fixture().api, profileA, userA.id);
		cleanup.push(() => controller.stop());
		controller.store.set({
			loading: false,
			staff: [{ ...staff, id: id(40), displayName: "Kaya", templateId: "co-founder" }],
			sessions: [session],
			team: {
				...team,
				capabilities: { read: true, write: true, authorize: true, manageMembers: true },
				members: [{ userId: userA.id, email: "a@b.c", displayName: "Ann", role: "owner", joinedAt: timestamp }],
			},
			companyData: described,
		});
		const rows = vi.fn(
			async (asked: { table: string }): Promise<CloudMemberDataPage> =>
				asked.table === "customers"
					? {
							columns: ["id", "name"],
							key: ["id"],
							rows: [{ values: [1, "Acme"], seen: "s1" }],
							more: false,
							etag,
							asOf,
						}
					: {
							columns: ["id", "customer_id", "title"],
							key: ["id"],
							rows: [{ values: [10, 1, "Order A"], seen: "s2" }],
							more: false,
							etag,
							asOf,
						},
		);
		const calls: CompanyDataCalls = {
			describe: vi.fn(async () => described),
			changes: vi.fn(async () => ({ writes: [], more: false, asOf })),
			rows,
			query: vi.fn(async () => ({ columns: [], rows: [], more: false, etag, asOf })),
			edit: vi.fn(async () => ({ columns: [], key: [], row: null, asOf })),
			watchTables: vi.fn(
				(_watches, signal) =>
					new Promise<never>((_r, reject) =>
						signal.addEventListener("abort", () => reject(new Error("stop")), { once: true }),
					),
			),
		};
		const databases = new CompanyDatabases(
			() => calls,
			(next) => controller.store.set({ companyData: next }),
			controller.signal,
		);
		const container = document.createElement("main");
		document.body.append(container);
		renderData(container, controller, databases);
		await settle();
		expect(container.querySelector(".data-home")).not.toBeNull();

		wantDataList(profileA.profileId, "shop.customers");
		renderData(container, controller, databases);
		await settle();
		expect(container.querySelector(".data-home")).toBeNull();
		expect(container.textContent).toContain("Acme");
		disposeData(container);
	});
});

describe("DataHome squarify and DataParams sync (SLICE22-09)", () => {
	it("handles zero/non-positive weights in squarify without NaN", () => {
		const boxes = squarify([10, 0, 5, -2], { x: 0, y: 0, w: 100, h: 100 });
		expect(boxes).toHaveLength(4);
		for (const box of boxes) {
			expect(Number.isFinite(box.x)).toBe(true);
			expect(Number.isFinite(box.y)).toBe(true);
			expect(Number.isFinite(box.w)).toBe(true);
			expect(Number.isFinite(box.h)).toBe(true);
		}
	});

	it("syncs external values and labels in DataParams when place/names stay the same", () => {
		const params = new DataParams();
		document.body.append(params.el);
		params.show(
			"shop/q",
			["city"],
			{ city: "Aarhus" },
			(n) => `Label ${n}`,
			() => {},
		);
		const input = params.el.querySelector<HTMLInputElement>("input")!;
		const label = params.el.querySelector<HTMLElement>(".data-param-label")!;
		expect(input.value).toBe("Aarhus");
		expect(label.textContent).toBe("Label city");

		params.show(
			"shop/q",
			["city"],
			{ city: "Odense" },
			(n) => `By ${n}`,
			() => {},
		);
		expect(input.value).toBe("Odense");
		expect(label.textContent).toBe("By city");
	});
});
