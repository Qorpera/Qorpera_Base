import { withCloudDeadline } from "@qorpera/cloud-client/cloud-request";
import type { Cloud } from "./client.ts";
import { UUID_PATTERN } from "./parse.ts";
import { NATIVE_SITE_HOST } from "./site-hosting.ts";

export type CompanySiteState = "live" | "publishing" | "off";
export type CompanySiteKind = "files" | "app";

export interface CompanySite {
	id: string;
	slug: string;
	title: string | null;
	kind: CompanySiteKind;
	url: string;
	state: CompanySiteState;
	source: string;
	files: number;
	bytes: number;
	publishedAt: string | null;
	publishedBy: { agentId: string; name: string } | null;
	createdAt: string;
	passwordChangedAt: string;
	machine: string | null;
	port: number | null;
}

export interface CompanySitePassword {
	siteId: string;
	password: string;
	changedAt: string;
}

export interface CompanySiteTakedown {
	readonly at: string;
	readonly reason: string;
}

export interface CompanySiteNamed {
	readonly slug: string;
	readonly title: string | null;
	readonly kind: CompanySiteKind;
	readonly source: string;
}

export interface CompanySiteAccess {
	readonly takenDown: ReadonlyMap<string, CompanySiteTakedown>;
	readonly named: ReadonlyMap<string, CompanySiteNamed>;
}

const REASON_MAX = 300;
const SITE_RPC_TIMEOUT_MS = 10_000;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/;
// WHY: Keep this exact regex text in the bundle as the release gate marker for own-host rollout.
export const SITE_HOST = /^([a-z0-9]+(?:-[a-z0-9]+)*)(--next)?\.qorpera\.com$/;
export const OLD_SITES_HOST = "sites.qorpera.com";

export function siteOfLink(sites: readonly CompanySite[], href: string): CompanySite | undefined {
	let url: URL;
	try {
		url = new URL(href);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
	const own = NATIVE_SITE_HOST.exec(url.hostname);
	for (const site of sites) {
		let listed: URL;
		try {
			listed = new URL(site.url);
		} catch {
			continue;
		}
		if (site.kind === "app") {
			if (url.hostname === listed.hostname) return site;
			continue;
		}
		if (own?.[1] === site.slug && own[2] === undefined) return site;
		const path = `/${site.slug}/`;
		const under = url.pathname === `/${site.slug}` || url.pathname.startsWith(path);
		if (under && (url.hostname === OLD_SITES_HOST || (listed.pathname === path && url.hostname === listed.hostname)))
			return site;
	}
	return undefined;
}

const MACHINE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SITE_KEYS = [
	"schema",
	"id",
	"slug",
	"title",
	"kind",
	"machine",
	"port",
	"url",
	"state",
	"source",
	"files",
	"bytes",
	"publishedAt",
	"publishedBy",
	"createdAt",
	"passwordChangedAt",
].sort();

function closedRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const input = value as Record<string, unknown>;
	return Object.keys(input).sort().join() === [...keys].sort().join() ? input : undefined;
}

const count = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function siteUrl(value: unknown, slug: string, kind: CompanySiteKind): string | undefined {
	if (typeof value !== "string") return undefined;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return undefined;
	}
	return url.protocol === "https:" &&
		!url.username &&
		!url.password &&
		!url.search &&
		!url.hash &&
		(kind === "files"
			? url.pathname === `/${slug}/` || ownHost(url, value, slug)
			: url.pathname === "/" && url.hostname.startsWith(slug) && /^[-.]/.test(url.hostname.slice(slug.length))) &&
		url.href === value
		? value
		: undefined;
}

function ownHost(url: URL, value: string, slug: string): boolean {
	const host = NATIVE_SITE_HOST.exec(url.hostname);
	return host?.[1] === slug && host[2] === undefined && value === `https://${url.hostname}/`;
}

export function parseCompanySite(value: unknown): CompanySite {
	const input = closedRecord(value, SITE_KEYS);
	const by = input?.publishedBy === null ? null : closedRecord(input?.publishedBy, ["agentId", "name"]);
	const slug = input && typeof input.slug === "string" && SLUG.test(input.slug) ? input.slug : undefined;
	const kind = input?.kind === "files" || input?.kind === "app" ? (input.kind as CompanySiteKind) : undefined;
	const url = slug && kind ? siteUrl(input?.url, slug, kind) : undefined;
	if (
		!input ||
		input.schema !== "qorpera.company-site/v1" ||
		typeof input.id !== "string" ||
		!UUID_PATTERN.test(input.id) ||
		!slug ||
		!url ||
		(input.title !== null && (typeof input.title !== "string" || !input.title.trim())) ||
		(input.state !== "live" && input.state !== (kind === "app" ? "off" : "publishing")) ||
		typeof input.source !== "string" ||
		!count(input.files) ||
		!count(input.bytes) ||
		(input.publishedAt !== null && typeof input.publishedAt !== "string") ||
		by === undefined ||
		(by !== null &&
			(typeof by.agentId !== "string" || !UUID_PATTERN.test(by.agentId) || typeof by.name !== "string")) ||
		typeof input.createdAt !== "string" ||
		typeof input.passwordChangedAt !== "string" ||
		(kind === "files"
			? input.machine !== null || input.port !== null
			: (input.machine !== null && (typeof input.machine !== "string" || !MACHINE.test(input.machine))) ||
				typeof input.port !== "number" ||
				!Number.isSafeInteger(input.port) ||
				input.port < 1 ||
				input.port > 65535)
	)
		throw new Error("Invalid site.");
	return {
		id: input.id,
		slug,
		title: input.title as string | null,
		kind: kind as CompanySiteKind,
		url,
		state: input.state as CompanySiteState,
		source: input.source as string,
		files: input.files as number,
		bytes: input.bytes as number,
		publishedAt: input.publishedAt as string | null,
		publishedBy: by === null ? null : { agentId: by.agentId as string, name: by.name as string },
		createdAt: input.createdAt as string,
		passwordChangedAt: input.passwordChangedAt as string,
		machine: input.machine as string | null,
		port: input.port as number | null,
	};
}

export function parseCompanySitePassword(value: unknown, siteId: string): CompanySitePassword {
	const input = closedRecord(value, ["schema", "siteId", "password", "changedAt"]);
	if (
		!input ||
		input.schema !== "qorpera.company-site-password/v1" ||
		input.siteId !== siteId ||
		typeof input.password !== "string" ||
		!input.password ||
		typeof input.changedAt !== "string"
	)
		throw new Error("Invalid site password.");
	return { siteId, password: input.password as string, changedAt: input.changedAt as string };
}

export type SiteMemberPass =
	| {
			state: "open";
			host: string;
			pass: string;
			expiresAt: string;
			action: string;
	  }
	| { state: "off" | "gone" | "none" }
	| { state: "limited"; retryAfter: number };

export const MEMBER_PASS_PATH = "/__qorpera/member";
const PASS = /^[A-Za-z0-9_-]{43}$/;
const PASS_SCHEMA = "qorpera.site-member-pass/v1";

export function parseSiteMemberPass(value: unknown, slug: string): SiteMemberPass {
	const state = (value as { state?: unknown } | null)?.state;
	const keys =
		state === "open"
			? ["schema", "state", "host", "pass", "expiresAt", "action"]
			: state === "limited"
				? ["schema", "state", "retryAfter"]
				: ["schema", "state"];
	const input = closedRecord(value, keys);
	if (input?.schema === PASS_SCHEMA) {
		if (input.state === "off" || input.state === "gone" || input.state === "none") return { state: input.state };
		if (input.state === "limited" && count(input.retryAfter) && input.retryAfter <= 86_400)
			return { state: "limited", retryAfter: input.retryAfter };
		const host = input.state === "open" && typeof input.host === "string" ? NATIVE_SITE_HOST.exec(input.host) : null;
		if (
			host &&
			host[1] === slug &&
			host[2] === undefined &&
			typeof input.pass === "string" &&
			PASS.test(input.pass) &&
			typeof input.expiresAt === "string" &&
			Number.isFinite(Date.parse(input.expiresAt)) &&
			input.action === `https://${input.host}${MEMBER_PASS_PATH}`
		)
			return {
				state: "open",
				host: input.host as string,
				pass: input.pass,
				expiresAt: input.expiresAt,
				action: input.action,
			};
	}
	throw new Error("Invalid site pass.");
}

const object = (value: unknown): Record<string, unknown> | undefined =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

export function parseCompanySiteAccess(value: unknown): CompanySiteAccess {
	const input = object(value);
	if (input?.schema !== "qorpera.company-site-access/v1" || !Array.isArray(input.sites))
		throw new Error("Invalid site access.");
	const takenDown = new Map<string, CompanySiteTakedown>();
	const named = new Map<string, CompanySiteNamed>();
	for (const entry of input.sites) {
		const site = object(entry);
		const down = object(site?.takenDown);
		if (typeof site?.siteId !== "string" || !UUID_PATTERN.test(site.siteId) || !down) continue;
		const reason = typeof down.reason === "string" ? down.reason.trim() : "";
		if (typeof down.at !== "string" || !Number.isFinite(Date.parse(down.at)) || !reason) continue;
		takenDown.set(site.siteId, { at: down.at, reason: reason.slice(0, REASON_MAX) });
		const slug = typeof site.slug === "string" && SLUG.test(site.slug) ? site.slug : undefined;
		const kind = site.kind === "files" || site.kind === "app" ? (site.kind as CompanySiteKind) : undefined;
		const title =
			site.title === null ? null : typeof site.title === "string" && site.title.trim() ? site.title : undefined;
		if (slug && kind && title !== undefined && typeof site.source === "string")
			named.set(site.siteId, { slug, title, kind, source: site.source });
	}
	return { takenDown, named };
}

export interface WebSites {
	list(signal?: AbortSignal): Promise<CompanySite[]>;
	memberPass(site: Pick<CompanySite, "id" | "slug">, signal?: AbortSignal): Promise<SiteMemberPass>;
	password(siteId: string, signal?: AbortSignal): Promise<CompanySitePassword>;
	access(signal?: AbortSignal): Promise<CompanySiteAccess>;
}

export function createWebSites(cloud: Cloud, company: { profileId: string }): WebSites {
	if (!UUID_PATTERN.test(company.profileId)) throw new Error("Invalid company for sites.");
	const site = (siteId: string) => {
		if (!UUID_PATTERN.test(siteId)) throw new Error("Invalid site.");
		return siteId;
	};
	return {
		async list(signal) {
			signal?.throwIfAborted();
			const value = await withCloudDeadline(
				(deadline) => cloud.rpc("qorpera_list_company_sites", { p_profile_id: company.profileId }, deadline),
				SITE_RPC_TIMEOUT_MS,
				signal,
			);
			if (!Array.isArray(value)) throw new Error("Invalid sites.");
			return value.map(parseCompanySite);
		},
		async memberPass(target, signal) {
			signal?.throwIfAborted();
			const id = site(target.id);
			const value = await withCloudDeadline(
				(deadline) => cloud.rpc("qorpera_site_member_pass", { p_site: id }, deadline),
				SITE_RPC_TIMEOUT_MS,
				signal,
			);
			signal?.throwIfAborted();
			return parseSiteMemberPass(value, target.slug);
		},
		async password(siteId, signal) {
			signal?.throwIfAborted();
			const id = site(siteId);
			return parseCompanySitePassword(
				await withCloudDeadline(
					(deadline) => cloud.rpc("qorpera_company_site_password", { p_site_id: id }, deadline),
					SITE_RPC_TIMEOUT_MS,
					signal,
				),
				id,
			);
		},
		async access(signal) {
			signal?.throwIfAborted();
			return parseCompanySiteAccess(
				await withCloudDeadline(
					(deadline) => cloud.rpc("qorpera_company_site_access", { p_profile_id: company.profileId }, deadline),
					SITE_RPC_TIMEOUT_MS,
					signal,
				),
			);
		},
	};
}
