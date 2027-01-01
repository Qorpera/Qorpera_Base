import type { Cloud } from "./client.ts";
import { type CompanyWork, known, maybe, maybeUuid, parseWork, text, time, words, yes } from "./company-sessions.ts";
import { array, CloudShapeError, cloudRecord, cloudUuid, timestamp } from "./parse.ts";

export const SESSION_PAGE_SCHEMA = "qorpera.session-page/v1";

const STATUSES = ["staged", "merging", "merged", "conflicted", "reverted"] as const;
const GOES_LIVE = ["by_itself", "after_yes", "after_publish"] as const;

export interface SessionMade {
	readonly changeId: string;
	readonly title: string;
	readonly says: string | null;
	readonly status: (typeof STATUSES)[number];
	readonly at: string;
	readonly liveAt: string | null;
	readonly yes: boolean;
	readonly yesBy: string | null;
	readonly picture: { readonly path: string; readonly at: string } | null;
}

export interface SessionTried {
	readonly says: string | null;
	readonly saw: string | null;
	readonly passed: boolean;
	readonly at: string;
	readonly current: boolean;
}

export interface SessionPageFacts {
	readonly at: string;
	readonly sessionId: string;
	readonly surfaceId: string;
	readonly surfaceSlug: string;
	readonly surfaceTitle: string;
	readonly startedAt: string;
	readonly askedBy: string | null;
	readonly work: (CompanyWork & { readonly alive: boolean }) | null;
	readonly seen: boolean;
	readonly goesLive: (typeof GOES_LIVE)[number] | null;
	readonly made: readonly SessionMade[];
	readonly tried: readonly SessionTried[];
}

export function parseSessionPage(value: unknown): SessionPageFacts {
	const input = cloudRecord(value, "session page");
	if (input.schema !== SESSION_PAGE_SCHEMA) throw new CloudShapeError("session page");
	const work = maybe(input.work, (item) => cloudRecord(item, "session page work"));
	const [line] = work ? parseWork(work) : [];
	return {
		at: timestamp(input.at, "session page"),
		sessionId: cloudUuid(input.sessionId, "session page"),
		surfaceId: cloudUuid(input.surfaceId, "session page interface"),
		surfaceSlug: words(input.surfaceSlug, "session page interface"),
		surfaceTitle: words(input.surfaceTitle, "session page interface"),
		startedAt: timestamp(input.startedAt, "session page start"),
		askedBy: maybeUuid(input.askedBy, "session page member"),
		work: work && line ? { ...line, alive: yes(work.alive, "session page work") } : null,
		seen: yes(input.seen, "session page"),
		goesLive: known(input.goesLive, GOES_LIVE) ?? null,
		made: array(input.made, "session page made").flatMap((item) => {
			const made = cloudRecord(item, "session page made");
			const status = known(made.status, STATUSES);
			const picture = maybe(made.picture, (shot) => cloudRecord(shot, "session page picture"));
			return status
				? [
						{
							changeId: cloudUuid(made.changeId, "session page made"),
							title: words(made.title, "session page made"),
							says: text(made.says, "session page made"),
							status,
							at: timestamp(made.at, "session page made"),
							liveAt: time(made.liveAt, "session page made"),
							yes: yes(made.yes, "session page made"),
							yesBy: maybeUuid(made.yesBy, "session page made"),
							picture: picture
								? {
										path: words(picture.path, "session page picture"),
										at: timestamp(picture.at, "session page picture"),
									}
								: null,
						},
					]
				: [];
		}),
		tried: array(input.tried, "session page tried").map((item) => {
			const tried = cloudRecord(item, "session page tried");
			return {
				says: text(tried.says, "session page tried"),
				saw: text(tried.saw, "session page tried"),
				passed: yes(tried.passed, "session page tried"),
				at: timestamp(tried.at, "session page tried"),
				current: yes(tried.current, "session page tried"),
			};
		}),
	};
}

export function readSessionPage(cloud: Cloud, sessionId: string, signal?: AbortSignal): Promise<SessionPageFacts> {
	return cloud
		.rpc("qorpera_read_session_page", { p_session_id: sessionId }, signal)
		.then((value) => parseSessionPage(value));
}
