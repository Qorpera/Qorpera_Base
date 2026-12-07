import { INTERFACE_LIBRARY } from "@qorpera/cloud-client/interface-library";
import {
	type InterfaceBlock,
	type InterfaceFile,
	type InterfaceQuery,
	interfaceOutsideColumns,
	parseInterfaceFile,
} from "@qorpera/cloud-client/interfaces";
import { INTERFACE_PAGES } from "../cloud/interface-pages.ts";
import { BANK_INTERFACE } from "./bank-page.ts";
import type { CompanyController } from "./company.ts";
import { DATA_INTERFACE, DATA_PAGE } from "./data-page.ts";
import type { FolderProblem, FolderTable } from "./interface-folder.ts";
import { mailSource } from "./interface-mail.ts";
import type { InterfacePagesState } from "./interface-pages.ts";
import { fileSourceText } from "./interface-sources.ts";

export interface CompanyInterface {
	readonly name: string;
	readonly file: InterfaceFile;
}

const DRAWN_BLOCKS: ReadonlySet<InterfaceBlock["kind"]> = new Set(["list", "table", "detail", "text"]);
const OPENED_KINDS: ReadonlySet<InterfaceBlock["kind"]> = new Set(["detail"]);
const LIVE_SOURCES: Readonly<Record<string, { readonly columns: readonly string[]; readonly time: string | null }>> = {
	waiting: { columns: ["id", "kind", "title", "from", "due"], time: "due" },
};

export interface InterfaceSource {
	readonly columns: readonly string[];
	readonly time: string | null;
	readonly readable: boolean;
	readonly problems: readonly FolderProblem[];
}

let shipped: readonly CompanyInterface[] | undefined;

function shippedInterfaces(): readonly CompanyInterface[] {
	shipped ??= [
		...INTERFACE_LIBRARY,
		{ name: "bank", interface: BANK_INTERFACE },
		{ name: DATA_PAGE, interface: DATA_INTERFACE },
	].flatMap((entry) => {
		// WHY: The cloud still lists the retired Members page; Settings → Team and the rail's People carry what it gave.
		if (entry.name === "members" || !(INTERFACE_PAGES as readonly string[]).includes(entry.name)) return [];
		const parsed = parseInterfaceFile(entry.interface);
		return parsed.ok ? [{ name: entry.name, file: parsed.file }] : [];
	});
	return shipped;
}

function pageShown(pages: InterfacePagesState, entry: InterfacePagesState["pages"][number]): boolean {
	return pages.personal ? entry.hidden !== true : entry.on;
}

function pagesShown(pages: InterfacePagesState | undefined): CompanyInterface[] {
	if (!pages) return [];
	return pages.pages.flatMap((each) => {
		const entry = pageShown(pages, each)
			? shippedInterfaces().find((candidate) => candidate.name === each.page)
			: undefined;
		return entry ? [entry] : [];
	});
}

export function pagesOn(pages: InterfacePagesState | undefined): InterfaceFile[] {
	return pagesShown(pages).map((entry) => entry.file);
}

function folderTable(company: CompanyController, source: string): FolderTable | undefined {
	if (!source.startsWith("table:")) return undefined;
	return company.store.get().interfaceFolder?.tables.get(source.slice("table:".length));
}

function folderText(company: CompanyController, source: string): string | undefined {
	if (!source.startsWith("file:") || interfaceOutsideColumns(source).length > 0) return undefined;
	const path = source.slice("file:".length);
	const text = company.store.get().interfaceFolder?.files.get(path);
	return text === undefined ? undefined : fileSourceText(path, text);
}

export function interfaceSource(company: CompanyController, source: string): InterfaceSource | undefined {
	const live = Object.hasOwn(LIVE_SOURCES, source) ? LIVE_SOURCES[source] : undefined;
	if (live) return { ...live, readable: true, problems: [] };
	const mail = mailSource(company, source);
	if (mail) return { ...mail, readable: true, problems: [] };
	const table = folderTable(company, source);
	if (table)
		return {
			columns: table.table?.columns.map((column) => column.name) ?? [],
			time: table.table?.time ?? null,
			readable: table.readable,
			problems: table.problems,
		};
	if (folderText(company, source) !== undefined)
		return { columns: ["text"], time: null, readable: true, problems: [] };
	return undefined;
}

export function drawableBlock(block: InterfaceBlock, company: CompanyController): boolean {
	if (!DRAWN_BLOCKS.has(block.kind)) return false;
	if (block.kind === "text" && block.text !== null) return true;
	if (block.kind === "text" && block.from.includes("mail")) return false;
	const has = (source: string) => interfaceSource(company, source) !== undefined;
	return block.from.length === 1 && has(block.from[0] ?? "");
}

function blockOpens(block: InterfaceBlock): string[] {
	return (block.kind === "list" || block.kind === "table") && block.opens !== null ? [block.opens] : [];
}

export function folderSources(file: InterfaceFile): {
	readonly tables: string[];
	readonly files: string[];
} {
	const tables = new Set<string>();
	const files = new Set<string>();
	for (const need of file.needs) if (need.startsWith("table:")) tables.add(need.slice("table:".length));
	for (const view of file.views) {
		const opened = new Set(view.blocks.flatMap((block) => blockOpens(block)));
		for (const block of view.blocks) {
			if (!DRAWN_BLOCKS.has(block.kind) || (block.kind === "detail" && !opened.has(block.id ?? ""))) continue;
			const named = [
				...block.from,
				...(block.kind === "table" ? Object.values(block.lookups).map((lookup) => lookup.from) : []),
			];
			for (const source of named) {
				if (source.startsWith("table:")) tables.add(source.slice("table:".length));
				else if (source.startsWith("file:") && interfaceOutsideColumns(source).length === 0)
					files.add(source.slice("file:".length));
			}
		}
	}
	return { tables: [...tables], files: [...files] };
}

export const QUOTE_RECORD_COLUMNS: Readonly<Record<string, string>> = {
	mail: "thread",
};

interface ViewBlock {
	readonly block: InterfaceBlock;
	readonly narrow: readonly NonNullable<InterfaceQuery["where"]>[];
}

export interface InterfaceViewShape {
	readonly name: string;
	readonly blocks: readonly ViewBlock[];
}

export function interfaceViews(file: InterfaceFile): InterfaceViewShape[] {
	const resolved: InterfaceViewShape[] = [];
	for (const view of file.views) {
		const base = view.fromView === null ? undefined : resolved.find((above) => above.name === view.fromView);
		const where = view.where;
		const blocks: ViewBlock[] =
			base === undefined
				? view.blocks.map((block) => ({ block, narrow: [] }))
				: base.blocks.map((shown) => ({
						block: shown.block,
						narrow: where ? [...shown.narrow, where] : shown.narrow,
					}));
		resolved.push({ name: view.name, blocks });
	}
	return resolved;
}

export function viewBlocks(view: InterfaceViewShape, company: CompanyController): ViewBlock[] {
	const fits = ({ block, narrow }: ViewBlock) => {
		if (!drawableBlock(block, company)) return false;
		if (block.kind === "text" && block.text !== null) return true;
		const has = (source: string) => {
			const columns = interfaceSource(company, source)?.columns;
			return (
				columns !== undefined &&
				narrow.every((where) => Object.keys(where).every((column) => columns.includes(column)))
			);
		};
		return has(block.from[0] ?? "");
	};
	const drawn = view.blocks.filter((shown) => !OPENED_KINDS.has(shown.block.kind) && fits(shown));
	const opened = new Set(drawn.flatMap(({ block }) => blockOpens(block)));
	return view.blocks.filter(
		(shown) =>
			drawn.includes(shown) ||
			(OPENED_KINDS.has(shown.block.kind) && shown.block.id !== null && fits(shown) && opened.has(shown.block.id)),
	);
}

function needsMet(file: InterfaceFile, company: CompanyController): boolean {
	return file.needs.every((need) => {
		if (need === "team") return (company.store.get().team?.members.length ?? 0) >= 2;
		if (need.startsWith("table:"))
			return company.store.get().interfaceFolder?.tables.has(need.slice("table:".length)) === true;
		if (need === "mail") return true;
		return false;
	});
}

function ownerOrAdmin(company: CompanyController): boolean {
	const role = company.store.get().team?.role;
	return role === "owner" || role === "admin";
}

function memberMaySee(file: InterfaceFile, company: CompanyController): boolean {
	const access = file.access.members;
	if (access === "all") return true;
	if (access === "owners") return ownerOrAdmin(company);
	return access.includes(company.userId);
}

function listed(file: InterfaceFile, company: CompanyController): boolean {
	return (
		memberMaySee(file, company) &&
		needsMet(file, company) &&
		interfaceViews(file).some((view) => viewBlocks(view, company).length > 0)
	);
}

export function companyHasData(company: CompanyController): boolean {
	return (company.store.get().companyData?.databases.length ?? 0) > 0;
}

const pageHere = (company: CompanyController, name: string) => name !== DATA_PAGE || companyHasData(company);

export function companyInterfaces(company: CompanyController): CompanyInterface[] {
	return pagesShown(company.store.get().interfacePages).filter(
		({ name, file }) => listed(file, company) && pageHere(company, name),
	);
}

export function hiddenInterfaces(company: CompanyController): CompanyInterface[] {
	const pages = company.store.get().interfacePages;
	if (!pages?.personal) return [];
	return pages.pages.flatMap(({ page, hidden }) => {
		const entry = hidden ? shippedInterfaces().find((candidate) => candidate.name === page) : undefined;
		return entry && memberMaySee(entry.file, company) && needsMet(entry.file, company) && pageHere(company, page)
			? [entry]
			: [];
	});
}

export function companyInterface(company: CompanyController, name: string): CompanyInterface | undefined {
	return companyInterfaces(company).find((entry) => entry.name === name);
}
