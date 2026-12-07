import { withCloudDeadline } from "@qorpera/cloud-client/cloud-request";
import type { Cloud } from "./client.ts";
import {
	array,
	boundedInteger,
	CloudShapeError,
	cloudRecord,
	cloudUuid,
	nonEmptyString,
	oneOf,
	SHA256_PATTERN,
	timestamp,
} from "./parse.ts";
import { NATIVE_SITE_HOST } from "./site-hosting.ts";
import { SITE_HOST } from "./sites.ts";

export interface CodeReleaseChange {
	readonly key: number;
	readonly notice: string;
	readonly picture: string | null;
	readonly at: string;
	readonly wasLive: boolean;
}

export interface CodeReleaseReady {
	readonly change: number;
	readonly token: string;
	readonly agent: string | null;
	readonly changes: readonly CodeReleaseChange[];
	readonly quiet: number;
}

export interface CodeReleaseLive {
	readonly version: number;
	/** WHY: `release` puts a ready version live and `back` restores the prior one, either by a member or an authorized executor (`auto: true`). */
	readonly kind: "release" | "back";
	readonly since: string;
	/** WHY: the acting member, or the owner/admin who enabled automatic redeploy when `auto` is true (null when absent). */
	readonly by: string | null;
	readonly auto: boolean;
	readonly byExecutor: string | null;
}

export interface CodeReleaseSite {
	readonly owner: string;
	readonly name: string;
	readonly site: { readonly slug: string; readonly url: string; readonly title: string | null } | null;
	readonly live: CodeReleaseLive | null;
	readonly back: { readonly version: number } | null;
	readonly ready: CodeReleaseReady | null;
	readonly waiting: number;
	readonly problem: string | null;
	readonly givenUp: boolean;
}

export interface CodeReleases {
	readonly canRelease: boolean;
	readonly preview: boolean;
	readonly sites: readonly CodeReleaseSite[];
}

export type CodeReleaseAnswer =
	| { readonly state: "live"; readonly version: number }
	| { readonly state: "moved" }
	| { readonly state: "refused"; readonly code: string };

export type SitePreviewAnswer =
	| { readonly state: "open"; readonly url: string }
	| { readonly state: "moved" | "gone" | "off" };

export interface CodeReleaseShown {
	readonly live: number | null;
	readonly change: number;
	readonly token: string;
}

export interface CodeReleaseBackShown {
	readonly live: number;
	readonly to: number;
}

export interface CodeReleaseCalls {
	list(signal: AbortSignal): Promise<CodeReleases>;
	putLive(owner: string, name: string, shown: CodeReleaseShown, signal: AbortSignal): Promise<CodeReleaseAnswer>;
	goBack(owner: string, name: string, shown: CodeReleaseBackShown, signal: AbortSignal): Promise<CodeReleaseAnswer>;
	openPreview(owner: string, name: string, shown: SitePreviewShown, signal: AbortSignal): Promise<SitePreviewAnswer>;
}

export interface SitePreviewShown {
	readonly change: number;
	readonly slug: string;
}

const CALL_MS = 15_000;
const MAX = Number.MAX_SAFE_INTEGER;
const EXECUTOR_OWNER_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/;

function parseLiveAuto(item: Record<string, unknown>): { readonly auto: boolean; readonly byExecutor: string | null } {
	if (item.auto === undefined || item.auto === false) {
		if (item.byExecutor !== undefined && item.byExecutor !== null) throw new CloudShapeError("live executor");
		return { auto: false, byExecutor: null };
	}
	if (item.auto !== true) throw new CloudShapeError("live auto");
	if (typeof item.byExecutor !== "string" || !EXECUTOR_OWNER_PATTERN.test(item.byExecutor))
		throw new CloudShapeError("live executor");
	return { auto: true, byExecutor: item.byExecutor };
}

function nullable<T>(value: unknown, parse: (value: unknown) => T): T | null {
	return value === null ? null : parse(value);
}

function siteUrl(value: unknown): string {
	const text = nonEmptyString(value, "site link", 2048);
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw new CloudShapeError("site link");
	}
	if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
		throw new CloudShapeError("site link");
	return text;
}

function folderPath(value: unknown): string {
	const path = nonEmptyString(value, "change picture", 1024);
	if (path.split("/").some((part) => !part || part === "." || part === ".."))
		throw new CloudShapeError("change picture");
	return path;
}

function parseChange(value: unknown): CodeReleaseChange {
	const input = cloudRecord(value, "ready change");
	if (typeof input.wasLive !== "boolean") throw new CloudShapeError("ready change");
	return {
		key: boundedInteger(input.key, "ready change", 1, MAX),
		notice: nonEmptyString(input.notice, "change notice", 1000),
		picture: nullable(input.picture, folderPath),
		at: timestamp(input.at, "change time"),
		wasLive: input.wasLive,
	};
}

function parseSite(value: unknown): CodeReleaseSite {
	const input = cloudRecord(value, "release site");
	return {
		owner: nonEmptyString(input.owner, "release owner", 256),
		name: nonEmptyString(input.name, "release name", 256),
		site: nullable(input.site, (site) => {
			const item = cloudRecord(site, "release site link");
			return {
				slug: nonEmptyString(item.slug, "site name", 64),
				url: siteUrl(item.url),
				title: nullable(item.title, (title) => nonEmptyString(title, "site title", 256)),
			};
		}),
		live: nullable(input.live, (live) => {
			const item = cloudRecord(live, "live version");
			return {
				version: boundedInteger(item.version, "live version", 1, MAX),
				kind: oneOf(item.kind, ["release", "back"], "live version kind"),
				since: timestamp(item.since, "live since"),
				by: nullable(item.by, (by) => cloudUuid(by, "live by")),
				...parseLiveAuto(item),
			};
		}),
		back: nullable(input.back, (back) => ({
			version: boundedInteger(cloudRecord(back, "back version").version, "back version", 1, MAX),
		})),
		ready: nullable(input.ready, (ready) => {
			const item = cloudRecord(ready, "ready version");
			if (typeof item.token !== "string" || !SHA256_PATTERN.test(item.token))
				throw new CloudShapeError("ready token");
			return {
				change: boundedInteger(item.change, "ready change", 1, MAX),
				token: item.token,
				agent: nullable(item.agent, (agent) => cloudUuid(agent, "ready agent")),
				changes: array(item.changes, "ready changes").map(parseChange),
				quiet: boundedInteger(item.quiet, "ready quiet", 0, MAX),
			};
		}),
		waiting: boundedInteger(input.waiting, "waiting changes", 0, MAX),
		problem: nullable(input.problem, (problem) => nonEmptyString(problem, "site problem", 120)),
		givenUp: input.givenUp === true,
	};
}

export function parseCodeReleases(value: unknown): CodeReleases {
	const input = cloudRecord(value, "releases");
	if (input.schema !== "qorpera.code-releases/v1" || typeof input.canRelease !== "boolean")
		throw new CloudShapeError("releases");
	return {
		canRelease: input.canRelease,
		preview: input.preview === true,
		sites: array(input.sites, "releases").map(parseSite),
	};
}

export function parseCodeReleaseAnswer(value: unknown): CodeReleaseAnswer {
	const input = cloudRecord(value, "release answer");
	if (input.schema !== "qorpera.code-release/v1") throw new CloudShapeError("release answer");
	const state = oneOf(input.state, ["live", "moved", "refused"], "release answer");
	if (state === "refused") return { state, code: nonEmptyString(input.code, "release refusal", 64) };
	return state === "moved" ? { state } : { state, version: boundedInteger(input.version, "release version", 1, MAX) };
}

const TICKET = /^\?t=[A-Za-z0-9_-]{43}$/;

export function parseSitePreviewAnswer(value: unknown, slug: string): SitePreviewAnswer {
	const input = cloudRecord(value, "look first answer");
	if (input.schema !== "qorpera.site-preview/v1") throw new CloudShapeError("look first answer");
	const state = oneOf(input.state, ["open", "moved", "gone", "off"], "look first answer");
	if (state !== "open") return { state };
	const link = typeof input.url === "string" ? input.url : "";
	let url: URL;
	try {
		url = new URL(link);
	} catch {
		throw new CloudShapeError("look first link");
	}
	const host = SITE_HOST.exec(url.hostname) ?? NATIVE_SITE_HOST.exec(url.hostname);
	if (
		host?.[1] !== slug ||
		host[2] !== "--next" ||
		!TICKET.test(url.search) ||
		link !== `https://${url.hostname}/.qorpera/enter${url.search}`
	)
		throw new CloudShapeError("look first link");
	return { state, url: link };
}

export function codeReleaseCalls(cloud: Cloud, profileId: string): CodeReleaseCalls {
	const call = (name: string, args: Record<string, unknown>, signal: AbortSignal) =>
		withCloudDeadline((deadline) => cloud.rpc(name, { p_profile_id: profileId, ...args }, deadline), CALL_MS, signal);
	return {
		list: async (signal) => parseCodeReleases(await call("qorpera_list_code_releases", {}, signal)),
		putLive: async (owner, name, shown, signal) =>
			parseCodeReleaseAnswer(
				await call(
					"qorpera_put_code_release_live",
					{
						p_owner: owner,
						p_name: name,
						p_shown: { live: shown.live, change: shown.change, token: shown.token },
					},
					signal,
				),
			),
		goBack: async (owner, name, shown, signal) =>
			parseCodeReleaseAnswer(
				await call(
					"qorpera_code_release_back",
					{ p_owner: owner, p_name: name, p_shown: { live: shown.live, to: shown.to } },
					signal,
				),
			),
		openPreview: async (owner, name, shown, signal) =>
			parseSitePreviewAnswer(
				await call("qorpera_open_site_preview", { p_owner: owner, p_name: name, p_change: shown.change }, signal),
				shown.slug,
			),
	};
}
