import type {
	CompanyCheckIn,
	CompanyDay,
	CompanyNeed,
	CompanySessionsView,
	CompanyThing,
	CompanyUndone,
	CompanyWentLive,
	CompanyWork,
	MadeState,
} from "../cloud/company-sessions.ts";
import { fmtDuration } from "../ui/coding-session.ts";
import { fmtTime, formatPresentationDate } from "../ui/dom.ts";
import { presentationDay, presentationLocale, previousDay, t, timeZoneOption } from "../ui/preferences.ts";
import { strangerName } from "./stranger.ts";

const MINUTE = 60_000;
const QUIET_AFTER_MS = 3 * MINUTE;

export interface CompanyNames {
	agent(staffAgentId: string): string;
	member(userId: string): string;
	readonly me: string;
}

const shown = (iso: string, now: number) => Math.max(0, now - Date.parse(iso));

export function ago(iso: string, now: number): string {
	const minutes = Math.floor(shown(iso, now) / MINUTE);
	if (minutes < 1) return t("just now");
	if (minutes === 1) return t("1 minute ago");
	if (minutes < 60) return t("{count} minutes ago", { count: minutes });
	const hours = Math.floor(minutes / 60);
	if (hours === 1) return t("1 hour ago");
	if (hours < 24) return t("{count} hours ago", { count: hours });
	const days = Math.floor(hours / 24);
	if (days === 1) return t("1 day ago");
	if (days < 30) return t("{count} days ago", { count: days });
	return formatPresentationDate(new Date(iso), days < 300 ? "short-date" : "full-date");
}

function clock(date: Date): string {
	const time = formatPresentationDate(date, "time");
	return presentationLocale().startsWith("da") ? `kl.\u00a0${time}` : time;
}

export function plainClock(time: string): string {
	const words = new Intl.DateTimeFormat(presentationLocale(), {
		hour: "2-digit",
		minute: "2-digit",
		timeZone: "UTC",
	}).format(new Date(`1970-01-01T${time.slice(0, 5)}:00Z`));
	return presentationLocale().startsWith("da") ? `kl.\u00a0${words}` : words;
}

export function clockWords(iso: string, now: number): string {
	return whenWords(iso, now);
}

export function whenWords(iso: string, now: number): string {
	const date = new Date(iso);
	const day = presentationDay(date);
	const today = presentationDay(new Date(now));
	const time = clock(date);
	if (day === today) return time;
	if (day === previousDay(today)) return t("yesterday {time}", { time });
	const week = Math.abs(now - date.getTime()) < 6 * 24 * 60 * MINUTE;
	return week
		? `${new Intl.DateTimeFormat(presentationLocale(), { weekday: "long", ...timeZoneOption() }).format(date)} ${time}`
		: fmtTime(iso);
}

export function length(seconds: number): string {
	const hours = Math.floor(seconds / 3600);
	return hours >= 48
		? t("{count} days", { count: Math.floor(hours / 24) })
		: fmtDuration(Math.floor(seconds / 60) * MINUTE);
}

export function workName(work: CompanyWork, names: CompanyNames): string {
	if (work.kind === "stranger") return t("Tries it as a newcomer would");
	if (work.kind === "merge") return t("Puts finished work together");
	if (work.kind === "agent") return work.staffAgentId ? names.agent(work.staffAgentId) : t("An agent");
	return work.title ?? work.surfaceTitle ?? t("A session");
}

function reasonWords(work: CompanyWork, names: CompanyNames): string | undefined {
	if (work.about) return work.about;
	if (work.kind === "merge") return work.surfaceTitle ?? undefined;
	if (work.reason === "message" && work.askedBy)
		return work.askedBy === names.me ? t("Answers you") : t("Answers {name}", { name: names.member(work.askedBy) });
	if (work.reason === "colleague") return t("Answers a colleague");
	return undefined;
}

export function isQuiet(work: CompanyWork, now: number): boolean {
	return work.signAt !== null && shown(work.signAt, now) > QUIET_AFTER_MS;
}

export function workLine(work: CompanyWork, names: CompanyNames, now: number): string {
	const since = work.signAt ?? work.startedAt;
	if (work.waits) {
		if (work.waits.for === "sign")
			return since ? t("No sign since {time}", { time: whenWords(since, now) }) : t("Gives no sign");
		if (work.waits.for === "usage")
			return work.waits.until
				? t("Waits for a plan, free again {time}", { time: whenWords(work.waits.until, now) })
				: t("Waits for a plan that is used up");
		if (work.waits.for === "sign_in")
			return work.waits.userId === names.me
				? t("Waits until you sign in again")
				: t("Waits until a login is signed in again");
		return t("Waits to start");
	}
	if (work.signAt && isQuiet(work, now)) return t("Last sign {when}", { when: ago(work.signAt, now) });
	const does = work.doing ?? reasonWords(work, names);
	if (does) return does;
	return work.startedAt ? t("At work since {time}", { time: whenWords(work.startedAt, now) }) : t("At work");
}

export function needName(need: CompanyNeed, names: CompanyNames): string {
	if (need.kind === "letter") return t("A letter to {name}", { name: strangerName(need.what) });
	if (need.kind === "letter_failed") return t("Not sent: letter to {name}", { name: strangerName(need.what) });
	if (need.kind === "letter_unsure") return t("Maybe sent: letter to {name}", { name: strangerName(need.what) });
	if (need.kind === "agreement") return need.title ?? t("Something we have promised");
	if (need.kind === "letter_unanswered") return t("Letter from {name}", { name: strangerName(need.title) });
	if (need.staffAgentId) return names.agent(need.staffAgentId);
	return need.title ?? need.surfaceTitle ?? t("A session");
}

const DAY = 24 * 60 * MINUTE;

export function hasWaitedLong(need: CompanyNeed, now: number): boolean {
	return shown(need.since, now) > 7 * DAY;
}

export function needAge(need: CompanyNeed, now: number): string | undefined {
	return shown(need.since, now) > DAY ? formatPresentationDate(new Date(need.since), "short-date") : undefined;
}

export function needLine(need: CompanyNeed, now = Date.now()): string {
	const more = need.count > 1 ? ` +${need.count - 1}` : "";
	switch (need.kind) {
		case "card":
			return `${need.what ?? t("Has a question for you")}${more}`;
		case "approval":
			return `${need.what ?? t("Asks for your yes")}${more}`;
		case "question":
			return need.what ?? t("Has a question for you");
		case "changes":
			if (need.count === 1) return need.what ?? t("1 change waits for your yes");
			return t("{count} changes wait for your yes", { count: need.count });
		case "choice":
			return need.count === 1 ? t("1 version waits for your yes") : t("Pick one of {count}", { count: need.count });
		case "publish":
			return need.count === 1
				? t("1 change is ready to go live")
				: t("{count} changes are ready to go live", { count: need.count });
		case "publish_failed":
			return t("Could not go live");
		case "letter":
		case "letter_failed":
		case "letter_unsure":
			return need.title || t("No subject");
		case "agreement":
			return t("Somebody outside waits for us");
		case "failed":
			return need.what
				? `${t("Stopped, and this is not confirmed: {what}", { what: need.what })}${more}`
				: t("Stopped before it was done");
		case "letter_unanswered": {
			const time = whenWords(need.since, now);
			const open =
				need.count > 1
					? t("{count} letters without an answer since {time}.", { count: need.count, time })
					: t("Without an answer since {time}.", { time });
			return need.what ? `${open} ${t("“{words}”", { words: need.what })}` : open;
		}
	}
}

function loginOf(checkIn: CompanyCheckIn, names: CompanyNames): { whose: string; mine: boolean } {
	const provider = checkIn.login.provider === "claude" ? "Claude" : "ChatGPT";
	const mine = checkIn.ownerUserId === names.me;
	return {
		mine,
		whose:
			mine || !checkIn.ownerUserId
				? t("your {provider} login", { provider })
				: t("{name}'s {provider} login", { name: names.member(checkIn.ownerUserId), provider }),
	};
}

export interface StillWords {
	readonly title: string;
	readonly why: string;
	readonly next?: string;
	readonly act?: "logins" | "needs" | "check-in";
}

export function loginWords(
	checkIn: CompanyCheckIn,
	names: CompanyNames,
	now: number,
	until: string | null = checkIn.login.until,
): { why: string; next?: string; act?: StillWords["act"] } | undefined {
	const { whose, mine } = loginOf(checkIn, names);
	const Whose = whose.charAt(0).toLocaleUpperCase() + whose.slice(1);
	const act = mine ? { act: "logins" as const } : {};
	switch (checkIn.offBecause === "refused" ? "refused" : checkIn.login.state) {
		case "refused":
			return {
				why: checkIn.on
					? t("{login} is refused.", { login: Whose })
					: t("{login} was refused, so the check-in was switched off.", { login: Whose }),
				next: t("It goes on when that login works again, or with another one."),
				...act,
			};
		case "signed_out":
			return {
				why: t("{login} is signed out.", { login: Whose }),
				next: t("It goes on after a new sign-in."),
				...act,
			};
		case "used_up":
			return {
				why: until
					? t("{login} is used up until {time}.", { login: Whose, time: whenWords(until, now) })
					: t("{login} is used up.", { login: Whose }),
				next: t("It goes on by itself then."),
			};
		case "none":
			return { why: t("No login pays for its work."), next: t("It goes on once one is added."), act: "logins" };
		case "nobody":
			return { why: t("Nobody owns its check-in, so no login pays for it."), act: "check-in" };
		case "off":
			return { why: t("{login} cannot be used right now.", { login: Whose }), ...act };
	}
	return undefined;
}

function waitsForYou(view: CompanySessionsView, now: number): string | undefined {
	if (!view.needs.length) return undefined;
	const oldest = view.needs.reduce((found, need) => (Date.parse(need.since) < Date.parse(found.since) ? need : found));
	return view.needs.length === 1
		? t("1 thing has waited for you since {time}.", { time: whenWords(oldest.since, now) })
		: t("{count} things wait for you, the oldest since {time}.", {
				count: view.needs.length,
				time: whenWords(oldest.since, now),
			});
}

export function stillWords(view: CompanySessionsView, names: CompanyNames, now: number): StillWords | undefined {
	const { still, checkIn } = view;
	if (!still) return undefined;
	const long = length(shown(still.since, now) / 1000);
	const title = still.worked
		? t("Standing still since {time}, for {long}", { time: whenWords(still.since, now), long })
		: t("Nobody has worked here yet");
	const needs = waitsForYou(view, now);
	const nextLook = checkIn?.nextAt
		? Date.parse(checkIn.nextAt) > now
			? t("Next look for work: {time}.", { time: whenWords(checkIn.nextAt, now) })
			: t("A look for work was due {time} and has not begun.", { time: whenWords(checkIn.nextAt, now) })
		: undefined;
	const joined = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" ");
	const yours = needs ? { act: "needs" as const } : {};
	switch (still.why) {
		case "paused":
			return { title, why: t("The company is paused."), next: t("Only Qorpera can start it again. Write to us.") };
		case "no_hours":
			return { title, why: t("It has no computer hours left.") };
		case "refused":
		case "signed_out":
		case "none":
		case "nobody":
		case "off":
		case "used_up": {
			const login = checkIn ? loginWords(checkIn, names, now, still.until) : undefined;
			if (login) return { title, ...login };
			return {
				title,
				why: still.until
					? t("The plan that pays is used up until {time}.", { time: whenWords(still.until, now) })
					: t("The plan that pays is used up."),
				next: t("It goes on by itself then."),
			};
		}
		case "plans_used_up":
			return {
				title,
				why: t("No plan has room for this company's work right now."),
				...(still.until
					? {
							next: t("There is room again {time}, and then it goes on by itself.", {
								time: whenWords(still.until, now),
							}),
						}
					: {}),
				...(checkIn?.ownerUserId === names.me ? { act: "logins" as const } : {}),
			};
		case "needs_sign_in": {
			const held = view.waiting.filter((work) => work.waits?.for === "sign_in");
			const mine = held.some((work) => work.waits?.userId === names.me);
			const whose = held.find((work) => work.waits?.userId)?.waits?.userId;
			return {
				title,
				why: mine
					? t("Its work waits because your login has to be signed in again.")
					: whose
						? t("Its work waits because {name}'s login has to be signed in again.", { name: names.member(whose) })
						: t("Its work waits because a login has to be signed in again."),
				next: t("It goes on after a new sign-in, not by itself."),
				...(mine ? { act: "logins" as const } : {}),
			};
		}
		case "no_sign": {
			const count = view.waiting.filter((work) => work.waits?.for === "sign").length;
			return {
				title,
				why:
					count === 1
						? t("1 session says it is at work, but has given no sign since.")
						: t("{count} sessions say they are at work, but none has given a sign since.", { count }),
				next: joined(nextLook, needs),
				...yours,
			};
		}
		case "not_started": {
			const count = view.waiting.filter((work) => work.waits?.for === "start").length;
			return {
				title,
				why:
					count === 1
						? t("1 session waits to start, and nothing has started it.")
						: t("{count} sessions wait to start, and nothing has started them.", { count }),
			};
		}
		case "starting":
			return { title, why: t("Work is about to start.") };
		case "unattended":
			return {
				title,
				why: t("No member has been here for 14 days, so it rests."),
				next: t("It goes on by itself now that you are here."),
			};
		case "check_in_off":
			return {
				title,
				why: checkIn?.offBy
					? checkIn.offBy === names.me
						? t("You switched its check-in off, so it starts nothing by itself.")
						: t("{name} switched its check-in off, so it starts nothing by itself.", {
								name: names.member(checkIn.offBy),
							})
					: t("Its check-in is off, so it starts nothing by itself."),
				...(needs ? { next: needs } : {}),
				act: "check-in",
			};
		case "new":
			return {
				title,
				why: joined(t("Tell it what to do, and it starts."), nextLook),
				...(needs ? { next: needs } : {}),
				...yours,
			};
		case "look_failed":
			return {
				title,
				why: checkIn?.last
					? t("Its last look for work failed {when}.", { when: ago(checkIn.last.at, now) })
					: t("Its last look for work failed."),
				next: joined(nextLook, needs),
				...yours,
			};
		case "waits":
		case "nothing_found":
			return {
				title,
				why: checkIn?.last
					? t("It looked for work {when} and started nothing.", { when: ago(checkIn.last.at, now) })
					: t("It has started nothing since."),
				next: joined(needs, nextLook),
				...yours,
			};
		case "between":
			return { title, why: joined(nextLook, needs) || t("No new work has begun."), ...yours };
	}
}

export function elsewhereWords(count: number): string {
	return count === 1
		? t("1 in another member's private talk")
		: t("{count} in other members' private talks", { count });
}

export function atWorkWords(view: CompanySessionsView): string {
	const count = view.working.length + view.workingElsewhere;
	const all = count === 1 ? t("1 at work right now.") : t("{count} at work right now.", { count });
	return view.workingElsewhere ? `${all} ${elsewhereWords(view.workingElsewhere)}.` : all;
}

export interface DayFact {
	readonly label: string;
	readonly value: string;
	readonly note?: string;
	readonly letters?: true;
}

const FACTS_SHOWN = 3;

export function dayWords(
	day: CompanyDay,
	names: CompanyNames,
	now = Date.now(),
): {
	readonly title: string;
	readonly facts: readonly DayFact[];
	readonly more: readonly DayFact[];
	readonly nothing?: string;
} {
	const list = new Intl.ListFormat(presentationLocale(), { type: "conjunction" });
	const still = length(Math.max(0, day.seconds - day.atWorkSeconds));
	const facts: DayFact[] = [
		day.atWorkSeconds >= 60
			? {
					label: t("The company worked"),
					value: length(day.atWorkSeconds),
					note: t("stood still {still}", { still }),
				}
			: { label: t("The company worked"), value: t("Not at all"), note: t("stood still {still}", { still }) },
	];
	const live = day.live.filter((item) => !item.ownHost && !item.opened);
	const opened = day.live.filter((item) => item.opened);
	const sent = [...day.live, ...day.undone].filter((item) => item.ownHost);
	const titles = (items: readonly { readonly title: string }[]) =>
		list.format([...new Set(items.map((item) => item.title))]);
	if (live.length) {
		const changes = live.reduce((sum, item) => sum + item.changes, 0);
		const without = live.reduce((sum, item) => sum + item.withoutYes, 0);
		const yours = live.reduce((sum, item) => sum + (item.yours ?? (item.yesBy === names.me ? item.changes : 0)), 0);
		const at = live
			.flatMap((item) => (item.yoursAt ? [item.yoursAt] : []))
			.sort()
			.at(-1);
		const time = at ? clockWords(at, now) : "";
		facts.push({
			label: t("Went live"),
			value: titles(live),
			note: [
				changes === 1 ? t("1 change") : t("{count} changes", { count: changes }),
				without > 0
					? without === changes
						? t("without a yes")
						: t("{count} without a yes", { count: without })
					: "",
				yours === 0
					? ""
					: yours === changes
						? time
							? t("you said yes {time}", { time })
							: t("you said yes")
						: time
							? yours === 1
								? t("you said yes to 1 of them {time}", { time })
								: t("you said yes to {count} of them, last {time}", { count: yours, time })
							: t("you said yes to {count} of them", { count: yours }),
			]
				.filter(Boolean)
				.join(", "),
		});
	}
	for (const back of [true, false]) {
		const steps = day.undone.filter((item) => item.back === back && !item.ownHost);
		if (steps.length)
			facts.push({
				label: back ? t("Undone") : t("Brought back"),
				value: list.format([...new Set(steps.map((item) => item.title))]),
				note: undoneBy(steps, names),
			});
	}
	const [first, ...others] = day.strangerCan;
	if (first)
		facts.push({
			label: t("Tried by another agent, and it works"),
			value: first,
			...(others.length ? { note: t("and {count} more", { count: others.length }) } : {}),
		});
	if (opened.length) facts.push({ label: t("Opened to everybody"), value: titles(opened) });
	if (day.closed.length) facts.push({ label: t("Closed to the public"), value: titles(day.closed) });
	if (sent.length) facts.push({ label: t("Sent to the company's own host"), value: titles(sent) });
	if (day.callsMade > 0)
		facts.push({
			label: t("Phone calls"),
			value: day.callsMade === 1 ? t("1 was made") : t("{count} were made", { count: day.callsMade }),
		});
	if (day.serviceActs > 0)
		facts.push({
			label: t("In other services"),
			value: day.serviceActs === 1 ? t("1 thing done") : t("{count} things done", { count: day.serviceActs }),
		});
	if (day.browserRuns > 0)
		facts.push({
			label: t("On websites, with a browser"),
			value: day.browserRuns === 1 ? t("1 piece of work") : t("{count} pieces of work", { count: day.browserRuns }),
		});
	if (day.privateActs > 0)
		facts.push({
			label: t("In members' private talks"),
			value:
				day.privateActs === 1
					? t("1 thing done there")
					: t("{count} things done there", { count: day.privateActs }),
		});
	if (day.mailsSent > 0 || day.mailsWait > 0)
		facts.push({
			label: t("Letters"),
			value: [
				day.mailsSent === 0
					? ""
					: day.mailsSent === 1
						? t("1 went out")
						: t("{count} went out", { count: day.mailsSent }),
				day.mailsWait === 0
					? ""
					: day.mailsWait === 1
						? t("1 waits for your yes")
						: t("{count} wait for your yes", { count: day.mailsWait }),
			]
				.filter(Boolean)
				.join(" · "),
			letters: true,
		});
	return {
		title:
			day.seconds >= 86_000 ? t("Last 24 hours") : t("Since it began, {long} ago", { long: length(day.seconds) }),
		facts: facts.filter((fact, index) => index < FACTS_SHOWN || fact.letters),
		more: facts.slice(FACTS_SHOWN).filter((fact) => !fact.letters),
		...(facts.length === 1
			? { nothing: t("As far as Qorpera can see, nothing changed for anybody outside the company.") }
			: {}),
	};
}

function undoneBy(steps: readonly CompanyUndone[], names: CompanyNames): string {
	const [first] = steps;
	if (!first?.byUserId || steps.some((item) => item.byUserId !== first.byUserId)) return "";
	return first.byUserId === names.me ? t("by you") : t("by {name}", { name: names.member(first.byUserId) });
}

export function undoneLine(undone: CompanyUndone, names: CompanyNames, now: number): string {
	return [
		undone.back ? t("Undone") : t("Brought back"),
		undone.ownHost && t("sent to the company's own host"),
		undoneBy([undone], names),
		whenWords(undone.at, now),
	]
		.filter(Boolean)
		.join(", ");
}

export function wentLiveLine(live: CompanyWentLive, names: CompanyNames, now: number): string {
	const yes =
		live.withoutYes > 0
			? t("without a yes")
			: live.yesBy
				? live.yesBy === names.me
					? t("you said yes")
					: t("{name} said yes", { name: names.member(live.yesBy) })
				: undefined;
	const how = live.opened ? t("opened to everybody") : live.ownHost ? t("sent to the company's own host") : "";
	return [whenWords(live.at, now), how, yes].filter(Boolean).join(", ");
}

export function stateWords(state: MadeState, mayDecide: boolean): string {
	switch (state) {
		case "live":
			return t("Live");
		case "elsewhere":
			return t("On your own host");
		case "waits":
			return mayDecide ? t("Waits for your yes") : t("Waits for a member's yes");
		case "tried":
			return t("Being tried");
		case "inside":
			return t("Internal");
		case "closed":
			return t("Not public");
		case "draft":
			return t("Draft");
		case "sent":
			return t("Sent");
	}
}

export function thingLine(thing: CompanyThing, now: number, mayDecide: boolean, maker?: string): string {
	if (thing.kind === "mail") {
		const when = thing.at ? ago(thing.at, now) : "";
		return thing.lastTitle ? t("To {name}, {when}", { name: thing.lastTitle, when }) : when;
	}
	if (thing.waiting > 0 && thing.state !== "waits") {
		const { waiting: count } = thing;
		if (mayDecide)
			return count === 1 ? t("1 change waits for your yes") : t("{count} changes wait for your yes", { count });
		return count === 1
			? t("1 change waits for a member's yes")
			: t("{count} changes wait for a member's yes", { count });
	}
	if (thing.tried) return t("Another agent is trying it");
	if (!thing.at) return "";
	const when = ago(thing.at, now);
	return maker ? t("{name} changed it {when}", { name: maker, when }) : t("Changed {when}", { when });
}

export type ThingGroup = "pages" | "documents" | "mail";

export function thingGroup(thing: CompanyThing): ThingGroup {
	return thing.kind === "mail" ? "mail" : thing.state === "inside" ? "documents" : "pages";
}
