import { withCloudDeadline } from "@qorpera/cloud-client/cloud-request";
import type { Cloud } from "./client.ts";
import { array, CloudShapeError, cloudRecord, oneOf } from "./parse.ts";

export const INTERFACE_PAGES = ["mailbox", "members", "bank", "data"] as const;
export type InterfacePageName = (typeof INTERFACE_PAGES)[number];

const PAGES_TIMEOUT_MS = 10_000;

export interface MemberInterfacePages {
	readonly pages: readonly { readonly page: InterfacePageName; readonly on: boolean; readonly hidden?: boolean }[];
	readonly mayChange: boolean;
	readonly personal?: true;
}

export interface InterfacePageCalls {
	list(signal?: AbortSignal): Promise<MemberInterfacePages>;
	hide(page: InterfacePageName, hidden: boolean, signal?: AbortSignal): Promise<MemberInterfacePages>;
}

export function parseInterfacePages(value: unknown): MemberInterfacePages {
	const input = cloudRecord(value, "pages");
	if (input.schema !== "qorpera.member-interface-pages/v1" || typeof input.mayChange !== "boolean")
		throw new CloudShapeError("pages");
	const pages = array(input.pages, "pages").map((entry) => {
		const item = cloudRecord(entry, "page");
		if (typeof item.on !== "boolean" || (item.hidden !== undefined && typeof item.hidden !== "boolean"))
			throw new CloudShapeError("page");
		const page = oneOf(item.page, INTERFACE_PAGES, "page name");
		return typeof item.hidden === "boolean" ? { page, on: item.on, hidden: item.hidden } : { page, on: item.on };
	});
	if (new Set(pages.map((entry) => entry.page)).size !== pages.length) throw new CloudShapeError("pages");
	const personal = pages.length > 0 && pages.every((entry) => entry.hidden !== undefined);
	return personal ? { pages, mayChange: input.mayChange, personal } : { pages, mayChange: input.mayChange };
}

export function interfacePageCalls(cloud: Cloud, environmentId: string): InterfacePageCalls {
	return {
		list: async (signal) =>
			parseInterfacePages(
				await withCloudDeadline(
					(deadline) => cloud.rpc("qorpera_member_interface_pages", { p_environment_id: environmentId }, deadline),
					PAGES_TIMEOUT_MS,
					signal,
				),
			),
		hide: async (page, hidden, signal) =>
			parseInterfacePages(
				await withCloudDeadline(
					(deadline) =>
						cloud.rpc(
							"qorpera_set_interface_page_hidden",
							{
								p_environment_id: environmentId,
								p_page: page,
								p_hidden: hidden,
							},
							deadline,
						),
					PAGES_TIMEOUT_MS,
					signal,
				),
			),
	};
}
