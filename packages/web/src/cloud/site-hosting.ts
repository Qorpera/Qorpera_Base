import { withCloudDeadline } from "@qorpera/cloud-client/cloud-request";
import { CODE_SITE_RESERVED_NAMES } from "@qorpera/contracts";
import type { Cloud } from "./client.ts";
import { UUID_PATTERN } from "./parse.ts";
import { parseCompanySitePassword } from "./sites.ts";

export const NATIVE_SITE_HOST = /^([a-z0-9]+(?:-[a-z0-9]+)*)(--next)?\.qorpera\.(?:com|site)$/;

export type SiteDeploymentKind = "static" | "server" | "hybrid";
export type SiteStorageMode = "db" | "blob";
export type CustomDomainStatus = "pending_dns" | "dns_verified" | "tls_active" | "moved" | "failed";

export interface SiteCustomDomain {
	readonly id: string;
	readonly hostname: string;
	readonly isApex: boolean;
	readonly isPrimary: boolean;
	readonly proxied: boolean;
	readonly status: CustomDomainStatus;
	readonly verificationToken: string;
	readonly lastCheckedAt: string | null;
	readonly verifiedAt: string | null;
	readonly tlsActiveAt: string | null;
	readonly lastError: string | null;
}

export interface SiteHostingEntry {
	readonly siteId: string;
	readonly slug: string;
	readonly isPublic: boolean;
	readonly offlineMessage: string | null;
	readonly deploymentKind: SiteDeploymentKind;
	readonly storageMode: SiteStorageMode;
	readonly liveDeploymentId: string | null;
	readonly domains: readonly SiteCustomDomain[];
}

export interface CompanySiteHostingState {
	readonly hostsDomain: string | null;
	readonly hostsEnabled: boolean;
	readonly publicEnabled: boolean;
	readonly domainsEnabled: boolean;
	readonly edgeIpv4: string | null;
	readonly edgeIpv6: string | null;
	readonly edgeCnameTarget: string | null;
	readonly sites: ReadonlyMap<string, SiteHostingEntry>;
}

export interface AddedSiteDomain {
	readonly id: string;
	readonly siteId: string;
	readonly hostname: string;
	readonly isApex: boolean;
	readonly isPrimary: boolean;
	readonly proxied: boolean;
	readonly status: CustomDomainStatus;
	readonly verificationToken: string;
	readonly dns: SiteDnsSetup;
}

export type SiteAccess = "live" | "password" | "offline";

export type SiteAccessChange =
	| { readonly access: "live" }
	| { readonly access: "password"; readonly password?: string }
	| { readonly access: "offline"; readonly message: string };

export interface SiteAccessResult {
	readonly siteId: string;
	readonly access: SiteAccess;
	readonly isPublic: boolean;
	readonly offlineMessage: string | null;
}

export const SITE_OFFLINE_MESSAGE_LIMIT = 280;
export const SITE_PASSWORD_MIN = 10;

export interface SiteDnsSetup {
	readonly recordType: "A" | "CNAME";
	readonly ipv4: string | null;
	readonly ipv6: string | null;
	readonly cnameTarget: string | null;
	readonly txtHost: string;
	readonly txtValue: string;
}

export interface SiteDnsRecord {
	readonly type: "A" | "AAAA" | "CNAME" | "TXT";
	readonly host: string;
	readonly value: string;
}

export type DomainCheckReason =
	| "dns_routing_and_txt_missing"
	| "apex_a_record_mismatch"
	| "cname_record_mismatch"
	| "txt_verification_missing"
	| "domain_not_found";

export interface DomainCheck {
	readonly reason: DomainCheckReason | null;
	readonly txtOnWrongName: boolean;
	readonly nameServers: readonly string[];
}

export type SiteSlugAvailabilityReason = "available" | "current" | "taken" | "reserved" | "invalid";
export type SiteSlugValidationProblem = "too_short" | "invalid" | "reserved";

export interface SiteSlugAvailability {
	readonly siteId: string;
	readonly slug: string;
	readonly available: boolean;
	readonly reason: SiteSlugAvailabilityReason;
}

export interface UpdatedSiteSlug {
	readonly siteId: string;
	readonly slug: string;
	readonly url: string;
}

export interface WebSiteHosting {
	read(signal?: AbortSignal): Promise<CompanySiteHostingState>;
	setPublic(siteId: string, isPublic: boolean, signal?: AbortSignal): Promise<boolean>;
	checkSlug(siteId: string, slug: string, signal?: AbortSignal): Promise<SiteSlugAvailability>;
	setSlug(siteId: string, slug: string, signal?: AbortSignal): Promise<UpdatedSiteSlug>;
	addDomain(
		siteId: string,
		hostname: string,
		isApex: boolean,
		signal?: AbortSignal,
		options?: { readonly proxied?: boolean },
	): Promise<AddedSiteDomain>;
	setAccess(siteId: string, change: SiteAccessChange, signal?: AbortSignal): Promise<SiteAccessResult>;
	password(siteId: string, signal?: AbortSignal): Promise<string>;
	removeDomain(domainId: string, signal?: AbortSignal): Promise<boolean>;
	setPrimaryDomain(domainId: string, signal?: AbortSignal): Promise<string>;
	recheckDomain(domainId: string, signal?: AbortSignal): Promise<CustomDomainStatus>;
}

const HOSTING_TIMEOUT_MS = 10_000;
const DOMAIN_STATUSES = new Set<CustomDomainStatus>(["pending_dns", "dns_verified", "tls_active", "moved", "failed"]);
const SLUG_AVAILABILITY_REASONS = new Set<SiteSlugAvailabilityReason>([
	"available",
	"current",
	"taken",
	"reserved",
	"invalid",
]);
const DOMAIN_CHECK_REASONS = new Set<DomainCheckReason>([
	"dns_routing_and_txt_missing",
	"apex_a_record_mismatch",
	"cname_record_mismatch",
	"txt_verification_missing",
	"domain_not_found",
]);
const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
	"ac.jp",
	"ac.nz",
	"ac.uk",
	"co.id",
	"co.il",
	"co.in",
	"co.jp",
	"co.ke",
	"co.kr",
	"co.nz",
	"co.th",
	"co.uk",
	"co.za",
	"com.ar",
	"com.au",
	"com.br",
	"com.cn",
	"com.eg",
	"com.hk",
	"com.mx",
	"com.my",
	"com.ng",
	"com.ph",
	"com.pl",
	"com.sa",
	"com.sg",
	"com.tr",
	"com.tw",
	"com.ua",
	"com.vn",
	"edu.au",
	"go.jp",
	"gov.au",
	"gov.br",
	"gov.uk",
	"govt.nz",
	"ltd.uk",
	"me.uk",
	"ne.jp",
	"net.au",
	"net.br",
	"net.cn",
	"net.in",
	"net.nz",
	"net.uk",
	"or.jp",
	"or.kr",
	"org.au",
	"org.br",
	"org.cn",
	"org.in",
	"org.nz",
	"org.uk",
	"org.za",
	"plc.uk",
	"sch.uk",
]);
const DNS_SHOPS: readonly (readonly [suffix: string, shop: string])[] = [
	["one.com", "one.com"],
	["simply.com", "Simply.com"],
	["unoeuro.com", "Simply.com"],
	["domaincontrol.com", "GoDaddy"],
	["cloudflare.com", "Cloudflare"],
	["registrar-servers.com", "Namecheap"],
	["gandi.net", "Gandi"],
	["dns-parking.com", "Hostinger"],
	["hostinger.com", "Hostinger"],
	["dandomain.dk", "DanDomain"],
	["dandomain.com", "DanDomain"],
	["ui-dns.com", "IONOS"],
	["ui-dns.de", "IONOS"],
	["ui-dns.org", "IONOS"],
	["ui-dns.biz", "IONOS"],
	["googledomains.com", "Squarespace"],
	["squarespacedns.com", "Squarespace"],
];
const DEPLOYMENT_KINDS = new Set<SiteDeploymentKind>(["static", "server", "hybrid"]);
const STORAGE_MODES = new Set<SiteStorageMode>(["db", "blob"]);
const FQDN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const SITE_SLUG_SHAPE = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;
const SITE_SLUG_RESERVED = new Set(CODE_SITE_RESERVED_NAMES.split(" "));

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function nullableString(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function parseCustomDomain(value: unknown): SiteCustomDomain | undefined {
	const item = asRecord(value);
	if (
		!item ||
		typeof item.id !== "string" ||
		!UUID_PATTERN.test(item.id) ||
		typeof item.hostname !== "string" ||
		typeof item.isApex !== "boolean" ||
		typeof item.isPrimary !== "boolean" ||
		typeof item.status !== "string" ||
		!DOMAIN_STATUSES.has(item.status as CustomDomainStatus) ||
		typeof item.verificationToken !== "string"
	) {
		return undefined;
	}
	return {
		id: item.id,
		hostname: item.hostname,
		isApex: item.isApex,
		isPrimary: item.isPrimary,
		proxied: item.proxied === true,
		status: item.status as CustomDomainStatus,
		verificationToken: item.verificationToken,
		lastCheckedAt: nullableString(item.lastCheckedAt),
		verifiedAt: nullableString(item.verifiedAt),
		tlsActiveAt: nullableString(item.tlsActiveAt),
		lastError: nullableString(item.lastError),
	};
}

export function registrableDomain(hostname: string): string {
	const labels = cleanHostname(hostname).split(".");
	const tld = labels.at(-1) ?? "";
	const second = labels.at(-2) ?? "";
	const size = labels.length > 2 && MULTI_LABEL_PUBLIC_SUFFIXES.has(`${second}.${tld}`) ? 3 : 2;
	return labels.slice(-size).join(".");
}

export function shopHostname(name: string, hostname: string): string {
	const base = registrableDomain(hostname);
	const cleaned = cleanHostname(name);
	if (cleaned === base) return "";
	return cleaned.endsWith(`.${base}`) ? cleaned.slice(0, -base.length - 1) : cleaned;
}

export function siteDnsRecords(hostname: string, dns: SiteDnsSetup): SiteDnsRecord[] {
	const records: SiteDnsRecord[] = [];
	const host = shopHostname(hostname, hostname);
	if (dns.recordType === "A") {
		if (dns.ipv4) records.push({ type: "A", host, value: dns.ipv4 });
		if (dns.ipv6) records.push({ type: "AAAA", host, value: dns.ipv6 });
	} else if (dns.recordType === "CNAME" && dns.cnameTarget) {
		records.push({ type: "CNAME", host, value: dns.cnameTarget });
	}
	records.push({ type: "TXT", host: shopHostname(dns.txtHost, hostname), value: dns.txtValue });
	return records;
}

export function parseDomainCheck(lastError: string | null): DomainCheck {
	const tokens = (lastError ?? "").trim().split(/\s+/).filter(Boolean);
	const first = tokens[0] ?? "";
	const reason = DOMAIN_CHECK_REASONS.has(first as DomainCheckReason) ? (first as DomainCheckReason) : null;
	let txtOnWrongName = false;
	const nameServers: string[] = [];
	for (const token of tokens.slice(1)) {
		if (token === "txt_on_wrong_name") txtOnWrongName = true;
		else if (token.startsWith("ns="))
			for (const part of token.slice(3).split(",")) {
				const host = cleanHostname(part);
				if (FQDN_PATTERN.test(host)) nameServers.push(host);
			}
	}
	return { reason, txtOnWrongName, nameServers };
}

export function dnsShop(nameServers: readonly string[]): string | null {
	for (const server of nameServers) {
		const host = cleanHostname(server);
		const shop = DNS_SHOPS.find(([suffix]) => host === suffix || host.endsWith(`.${suffix}`));
		if (shop) return shop[1];
	}
	return null;
}

export function dnsRecordFound(record: SiteDnsRecord, reason: DomainCheckReason | null): boolean {
	if (record.type === "TXT") return reason === "apex_a_record_mismatch";
	return reason === "txt_verification_missing";
}

export function domainDnsSetup(state: CompanySiteHostingState, domain: SiteCustomDomain): SiteDnsSetup {
	return {
		recordType: domain.isApex ? "A" : "CNAME",
		ipv4: state.edgeIpv4,
		ipv6: state.edgeIpv6,
		cnameTarget: state.edgeCnameTarget,
		txtHost: `_qorpera.${domain.hostname}`,
		txtValue: `qorpera-verify=${domain.verificationToken}`,
	};
}

function cleanHostname(hostname: string): string {
	return hostname.trim().toLowerCase().replace(/\.$/, "");
}

export function isApexHostname(hostname: string): boolean {
	const cleaned = cleanHostname(hostname);
	return cleaned === registrableDomain(cleaned);
}

export function cleanSiteSlugInput(slug: string): string {
	return slug.trim().toLowerCase();
}

export function validateSiteSlugInput(slug: string): SiteSlugValidationProblem | undefined {
	const cleaned = cleanSiteSlugInput(slug);
	if (/[^a-z0-9-]/.test(cleaned) || cleaned.includes("--") || cleaned.startsWith("-") || cleaned.endsWith("-")) {
		return "invalid";
	}
	if (cleaned.length < 3) return "too_short";
	if (cleaned.length > 48 || !SITE_SLUG_SHAPE.test(cleaned)) return "invalid";
	if (cleaned.endsWith("-preview") || cleaned.includes("qorpera") || SITE_SLUG_RESERVED.has(cleaned)) {
		return "reserved";
	}
	return undefined;
}

export function validateCustomDomainInput(hostname: string): string | undefined {
	const cleaned = hostname.trim().toLowerCase().replace(/\.$/, "");
	if (cleaned.length < 4 || cleaned.length > 253 || !FQDN_PATTERN.test(cleaned)) {
		return "Enter a valid domain name such as example.dk or www.example.dk.";
	}
	if (/^[0-9.]+$/.test(cleaned)) {
		return "IP addresses cannot be added as custom domains.";
	}
	if (/(?:^|\.)qorpera\.(?:com|site)$/.test(cleaned)) {
		return "Platform domains cannot be added as custom domains.";
	}
	return undefined;
}

export function parseCompanySiteHostingState(value: unknown): CompanySiteHostingState {
	const input = asRecord(value);
	if (input?.schema !== "qorpera.company-site-hosting/v1" || !Array.isArray(input.sites)) {
		throw new Error("Invalid site hosting state.");
	}
	const sites = new Map<string, SiteHostingEntry>();
	for (const rawEntry of input.sites) {
		const entry = asRecord(rawEntry);
		if (
			!entry ||
			typeof entry.siteId !== "string" ||
			!UUID_PATTERN.test(entry.siteId) ||
			typeof entry.slug !== "string" ||
			typeof entry.isPublic !== "boolean" ||
			typeof entry.deploymentKind !== "string" ||
			!DEPLOYMENT_KINDS.has(entry.deploymentKind as SiteDeploymentKind) ||
			typeof entry.storageMode !== "string" ||
			!STORAGE_MODES.has(entry.storageMode as SiteStorageMode)
		) {
			continue;
		}
		const domains: SiteCustomDomain[] = [];
		if (Array.isArray(entry.domains)) {
			for (const rawDomain of entry.domains) {
				const parsed = parseCustomDomain(rawDomain);
				if (parsed) domains.push(parsed);
			}
		}
		sites.set(entry.siteId, {
			siteId: entry.siteId,
			slug: entry.slug,
			isPublic: entry.isPublic,
			offlineMessage: typeof entry.offlineMessage === "string" && entry.offlineMessage ? entry.offlineMessage : null,
			deploymentKind: entry.deploymentKind as SiteDeploymentKind,
			storageMode: entry.storageMode as SiteStorageMode,
			liveDeploymentId:
				typeof entry.liveDeploymentId === "string" && UUID_PATTERN.test(entry.liveDeploymentId)
					? entry.liveDeploymentId
					: null,
			domains,
		});
	}
	return {
		hostsDomain: nullableString(input.hostsDomain),
		hostsEnabled: input.hostsEnabled === true,
		publicEnabled: input.publicEnabled === true,
		domainsEnabled: input.domainsEnabled === true,
		edgeIpv4: nullableString(input.edgeIpv4),
		edgeIpv6: nullableString(input.edgeIpv6),
		edgeCnameTarget: nullableString(input.edgeCnameTarget),
		sites,
	};
}

export function siteAccessOf(entry: Pick<SiteHostingEntry, "isPublic" | "offlineMessage">): SiteAccess {
	if (entry.offlineMessage) return "offline";
	return entry.isPublic ? "live" : "password";
}

export function validateSiteAccessChange(change: SiteAccessChange): string | undefined {
	if (change.access === "offline") {
		const message = change.message.trim();
		if (!message) return "Write a short message for visitors.";
		if (message.length > SITE_OFFLINE_MESSAGE_LIMIT || /\p{Cc}/u.test(message))
			return "Keep the message to one short paragraph.";
	}
	if (change.access === "password" && change.password !== undefined) {
		const password = change.password;
		if (password.trim().length < SITE_PASSWORD_MIN || password.length > 128 || /\p{Cc}/u.test(password))
			return "Use at least 10 characters for the password.";
	}
	return undefined;
}

export function parseSiteAccessResult(value: unknown, siteId: string): SiteAccessResult {
	const input = asRecord(value);
	if (
		input?.schema !== "qorpera.company-site-access/v1" ||
		input.siteId !== siteId ||
		(input.access !== "live" && input.access !== "password" && input.access !== "offline") ||
		typeof input.isPublic !== "boolean" ||
		(input.offlineMessage !== null && typeof input.offlineMessage !== "string")
	) {
		throw new Error("Invalid site access response.");
	}
	return {
		siteId,
		access: input.access,
		isPublic: input.isPublic,
		offlineMessage: typeof input.offlineMessage === "string" ? input.offlineMessage : null,
	};
}

export function parseAddedSiteDomain(value: unknown): AddedSiteDomain {
	const input = asRecord(value);
	const dns = asRecord(input?.dns);
	if (
		!input ||
		input.schema !== "qorpera.company-site-domain/v1" ||
		typeof input.id !== "string" ||
		!UUID_PATTERN.test(input.id) ||
		typeof input.siteId !== "string" ||
		!UUID_PATTERN.test(input.siteId) ||
		typeof input.hostname !== "string" ||
		typeof input.isApex !== "boolean" ||
		typeof input.isPrimary !== "boolean" ||
		typeof input.status !== "string" ||
		!DOMAIN_STATUSES.has(input.status as CustomDomainStatus) ||
		typeof input.verificationToken !== "string" ||
		!dns ||
		(dns.recordType !== "A" && dns.recordType !== "CNAME") ||
		typeof dns.txtHost !== "string" ||
		typeof dns.txtValue !== "string"
	) {
		throw new Error("Invalid site domain response.");
	}
	return {
		id: input.id,
		siteId: input.siteId,
		hostname: input.hostname,
		isApex: input.isApex,
		isPrimary: input.isPrimary,
		proxied: input.proxied === true,
		status: input.status as CustomDomainStatus,
		verificationToken: input.verificationToken,
		dns: {
			recordType: dns.recordType,
			ipv4: nullableString(dns.ipv4),
			ipv6: nullableString(dns.ipv6),
			cnameTarget: nullableString(dns.cnameTarget),
			txtHost: dns.txtHost,
			txtValue: dns.txtValue,
		},
	};
}

export function parseSiteSlugAvailability(value: unknown, siteId: string): SiteSlugAvailability {
	const input = asRecord(value);
	if (
		!input ||
		input.schema !== "qorpera.company-site-slug-check/v1" ||
		input.siteId !== siteId ||
		typeof input.slug !== "string" ||
		typeof input.available !== "boolean" ||
		typeof input.reason !== "string" ||
		!SLUG_AVAILABILITY_REASONS.has(input.reason as SiteSlugAvailabilityReason)
	) {
		throw new Error("Invalid site address check response.");
	}
	return {
		siteId: input.siteId,
		slug: input.slug,
		available: input.available,
		reason: input.reason as SiteSlugAvailabilityReason,
	};
}

export function parseUpdatedSiteSlug(value: unknown, siteId: string): UpdatedSiteSlug {
	const input = asRecord(value);
	if (
		!input ||
		input.schema !== "qorpera.company-site-slug/v1" ||
		input.siteId !== siteId ||
		typeof input.slug !== "string" ||
		validateSiteSlugInput(input.slug) !== undefined ||
		typeof input.url !== "string"
	) {
		throw new Error("Invalid site address response.");
	}
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(input.url);
	} catch {
		throw new Error("Invalid site address response.");
	}
	const native = NATIVE_SITE_HOST.exec(parsedUrl.hostname);
	if (
		parsedUrl.protocol !== "https:" ||
		parsedUrl.username ||
		parsedUrl.password ||
		parsedUrl.search ||
		parsedUrl.hash ||
		!native ||
		native[1] !== input.slug ||
		native[2] !== undefined ||
		input.url !== `https://${parsedUrl.hostname}/`
	) {
		throw new Error("Invalid site address response.");
	}
	return {
		siteId: input.siteId,
		slug: input.slug,
		url: input.url,
	};
}

export function createWebSiteHosting(cloud: Cloud, company: { profileId: string }): WebSiteHosting {
	if (!UUID_PATTERN.test(company.profileId)) throw new Error("Invalid company for site hosting.");
	return {
		async read(signal) {
			signal?.throwIfAborted();
			const raw = await withCloudDeadline(
				(deadline) => cloud.rpc("qorpera_company_site_hosting", { p_profile_id: company.profileId }, deadline),
				HOSTING_TIMEOUT_MS,
				signal,
			);
			return parseCompanySiteHostingState(raw);
		},
		async setPublic(siteId, isPublic, signal) {
			signal?.throwIfAborted();
			if (!UUID_PATTERN.test(siteId)) throw new Error("Invalid site.");
			const raw = asRecord(
				await withCloudDeadline(
					(deadline) =>
						cloud.rpc("qorpera_set_company_site_public", { p_site_id: siteId, p_public: isPublic }, deadline),
					HOSTING_TIMEOUT_MS,
					signal,
				),
			);
			if (
				raw?.schema !== "qorpera.company-site-visibility/v1" ||
				raw.siteId !== siteId ||
				typeof raw.isPublic !== "boolean"
			) {
				throw new Error("Invalid visibility response.");
			}
			return raw.isPublic;
		},
		async checkSlug(siteId, slug, signal) {
			signal?.throwIfAborted();
			if (!UUID_PATTERN.test(siteId)) throw new Error("Invalid site.");
			const cleaned = cleanSiteSlugInput(slug);
			const raw = await withCloudDeadline(
				(deadline) =>
					cloud.rpc("qorpera_check_company_site_slug", { p_site_id: siteId, p_slug: cleaned }, deadline),
				HOSTING_TIMEOUT_MS,
				signal,
			);
			return parseSiteSlugAvailability(raw, siteId);
		},
		async setSlug(siteId, slug, signal) {
			signal?.throwIfAborted();
			if (!UUID_PATTERN.test(siteId)) throw new Error("Invalid site.");
			const cleaned = cleanSiteSlugInput(slug);
			if (validateSiteSlugInput(cleaned) !== undefined) throw new Error("Invalid site address.");
			const raw = await withCloudDeadline(
				(deadline) => cloud.rpc("qorpera_set_company_site_slug", { p_site_id: siteId, p_slug: cleaned }, deadline),
				HOSTING_TIMEOUT_MS,
				signal,
			);
			return parseUpdatedSiteSlug(raw, siteId);
		},
		async addDomain(siteId, hostname, isApex, signal, options) {
			signal?.throwIfAborted();
			if (!UUID_PATTERN.test(siteId)) throw new Error("Invalid site.");
			const problem = validateCustomDomainInput(hostname);
			if (problem) throw new Error(problem);
			const args = {
				p_site_id: siteId,
				p_hostname: hostname.trim().toLowerCase().replace(/\.$/, ""),
				p_is_apex: isApex,
				...(options?.proxied ? { p_proxied: true } : {}),
			};
			const raw = await withCloudDeadline(
				(deadline) => cloud.rpc("qorpera_add_company_site_domain", args, deadline),
				HOSTING_TIMEOUT_MS,
				signal,
			);
			return parseAddedSiteDomain(raw);
		},
		async setAccess(siteId, change, signal) {
			signal?.throwIfAborted();
			if (!UUID_PATTERN.test(siteId)) throw new Error("Invalid site.");
			const problem = validateSiteAccessChange(change);
			if (problem) throw new Error(problem);
			const args = {
				p_site_id: siteId,
				p_access: change.access,
				...(change.access === "password" && change.password !== undefined ? { p_password: change.password } : {}),
				...(change.access === "offline" ? { p_offline_message: change.message.trim() } : {}),
			};
			const raw = await withCloudDeadline(
				(deadline) => cloud.rpc("qorpera_set_company_site_access", args, deadline),
				HOSTING_TIMEOUT_MS,
				signal,
			);
			return parseSiteAccessResult(raw, siteId);
		},
		async password(siteId, signal) {
			signal?.throwIfAborted();
			if (!UUID_PATTERN.test(siteId)) throw new Error("Invalid site.");
			const raw = await withCloudDeadline(
				(deadline) => cloud.rpc("qorpera_company_site_password", { p_site_id: siteId }, deadline),
				HOSTING_TIMEOUT_MS,
				signal,
			);
			return parseCompanySitePassword(raw, siteId).password;
		},
		async removeDomain(domainId, signal) {
			signal?.throwIfAborted();
			if (!UUID_PATTERN.test(domainId)) throw new Error("Invalid domain.");
			const raw = asRecord(
				await withCloudDeadline(
					(deadline) => cloud.rpc("qorpera_remove_company_site_domain", { p_domain_id: domainId }, deadline),
					HOSTING_TIMEOUT_MS,
					signal,
				),
			);
			if (raw?.schema !== "qorpera.company-site-domain-remove/v1" || typeof raw.removed !== "boolean") {
				throw new Error("Invalid domain removal response.");
			}
			return raw.removed;
		},
		async setPrimaryDomain(domainId, signal) {
			signal?.throwIfAborted();
			if (!UUID_PATTERN.test(domainId)) throw new Error("Invalid domain.");
			const raw = asRecord(
				await withCloudDeadline(
					(deadline) => cloud.rpc("qorpera_set_primary_site_domain", { p_domain_id: domainId }, deadline),
					HOSTING_TIMEOUT_MS,
					signal,
				),
			);
			if (raw?.schema !== "qorpera.company-site-domain-primary/v1" || typeof raw.hostname !== "string") {
				throw new Error("Invalid primary domain response.");
			}
			return raw.hostname;
		},
		async recheckDomain(domainId, signal) {
			signal?.throwIfAborted();
			if (!UUID_PATTERN.test(domainId)) throw new Error("Invalid domain.");
			const raw = asRecord(
				await withCloudDeadline(
					(deadline) => cloud.rpc("qorpera_recheck_company_site_domain", { p_domain_id: domainId }, deadline),
					HOSTING_TIMEOUT_MS,
					signal,
				),
			);
			if (
				raw?.schema !== "qorpera.company-site-domain-recheck/v1" ||
				typeof raw.status !== "string" ||
				!DOMAIN_STATUSES.has(raw.status as CustomDomainStatus)
			) {
				throw new Error("Invalid domain recheck response.");
			}
			return raw.status as CustomDomainStatus;
		},
	};
}
