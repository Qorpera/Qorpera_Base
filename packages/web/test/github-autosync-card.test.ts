// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubAutosyncWatch } from "../src/app/github-autosync.ts";
import type { HostedConnectorReturn } from "../src/cloud/connectors.ts";
import {
	type GitHubAutosyncRepo,
	type GitHubAutosyncStatus,
	gitHubAutosyncCardState,
	parseGitHubAutosyncStatus,
	type WebGitHubAutosync,
} from "../src/cloud/github-autosync.ts";
import { fmtTime } from "../src/ui/dom.ts";
import {
	type GitHubAutosyncCardWatch,
	gitHubAccessPage,
	gitHubAutosyncPieceLine,
} from "../src/ui/github-autosync-card.ts";
import { renderInteractionCard } from "../src/ui/interaction-card.ts";

const WEB_APP = "11111111-1111-4111-8111-111111111111";
const WEBSITE = "22222222-2222-4222-8222-222222222222";

function repo(overrides: Partial<GitHubAutosyncRepo> = {}): GitHubAutosyncRepo {
	return {
		github: "Qorpera/Qorpera_Base",
		owner: "qorpera",
		name: "qorpera_base",
		state: "none",
		refusal: null,
		answeredAt: null,
		lastPushAt: null,
		lastPull: null,
		pullWaiting: false,
		pieces: [{ id: WEB_APP, title: "Web App", icon: "figure:monitor" }],
		...overrides,
	};
}

const website = (overrides: Partial<GitHubAutosyncRepo> = {}) =>
	repo({
		github: "Qorpera/Qorpera_Website",
		name: "qorpera_website",
		pieces: [{ id: WEBSITE, title: "Website", icon: "figure:browser" }],
		...overrides,
	});

function watch(status: GitHubAutosyncStatus | undefined, busy?: GitHubAutosyncCardWatch["busy"]) {
	return {
		status,
		busy,
		error: undefined,
		subscribe: vi.fn(() => () => undefined),
		turnOn: vi.fn(async () => undefined),
		turnOff: vi.fn(async () => undefined),
		connect: vi.fn(async () => undefined),
	} satisfies GitHubAutosyncCardWatch;
}

function card(source: GitHubAutosyncCardWatch, note?: string) {
	return renderInteractionCard(
		{
			id: "33333333-3333-4333-8333-333333333333",
			actorUserId: "44444444-4444-4444-8444-444444444444",
			createdAt: "2026-12-03T01:49:00Z",
			request: {
				surface: "github_autosync",
				title: "Sync from GitHub",
				payload: note ? { note } : {},
			},
		},
		{
			agentName: "Co-Founder",
			memberName: () => "Jonas",
			canAnswer: true,
			answer: vi.fn(async () => {}),
			githubAutosync: source,
		},
	);
}

const status = (repos: GitHubAutosyncRepo[], connected = true, canManage = true): GitHubAutosyncStatus => ({
	canManage,
	connected,
	repos,
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("GitHub auto-sync status", () => {
	it("reads the database's answer and leaves out what it does not know", () => {
		const parsed = parseGitHubAutosyncStatus({
			schema: "qorpera.github-autosync/v1",
			canManage: true,
			connected: true,
			repos: [
				{
					github: "Acme/Shop",
					owner: "company",
					name: "shop",
					branch: "main",
					state: "on",
					refusal: null,
					answeredAt: "2026-12-03T01:52:00Z",
					lastPushAt: "2026-12-03T02:00:00Z",
					lastPull: { state: "pulled", commits: 3, at: "2026-12-03T02:00:30Z" },
					pullWaiting: false,
					pieces: [{ id: WEB_APP, title: "Web App", icon: "figure:monitor" }, { id: "nope" }],
				},
			],
		});
		expect(parsed.repos[0]).toMatchObject({
			github: "Acme/Shop",
			state: "on",
			lastPull: { state: "pulled", commits: 3 },
			pieces: [{ id: WEB_APP, title: "Web App" }],
		});
		expect(() => parseGitHubAutosyncStatus({ schema: "other" })).toThrow();
	});

	it("shows one state for all the repositories, the one that asks most of the member first", () => {
		expect(gitHubAutosyncCardState(status([]))).toBe("none");
		expect(gitHubAutosyncCardState(status([repo(), website()]))).toBe("ask");
		expect(gitHubAutosyncCardState(status([repo()], false))).toBe("connect");
		expect(gitHubAutosyncCardState(status([repo({ state: "installing" }), website({ state: "on" })]))).toBe(
			"working",
		);
		expect(gitHubAutosyncCardState(status([repo({ state: "on" }), website({ state: "on" })]))).toBe("on");
		expect(
			gitHubAutosyncCardState(
				status([repo({ state: "refused", refusal: "org_restricted" }), website({ state: "on" })]),
			),
		).toBe("refused");
		expect(gitHubAutosyncCardState(status([repo({ state: "refused", refusal: "needs_github" })]))).toBe("connect");
		expect(gitHubAutosyncCardState(status([repo({ state: "off" }), website({ state: "removing" })]))).toBe("off");
	});
});

describe("the GitHub auto-sync card", () => {
	it("asks: the pieces it keeps up to date and one Turn on, which is the whole ask", () => {
		const source = watch(status([repo(), website()]));
		const shown = card(source, "Web App and Website");
		expect(shown.dataset.state).toBe("ask");
		expect(shown.textContent).toContain("Sync from GitHub by itself");
		expect([...shown.querySelectorAll(".gh-sync-piece strong")].map((piece) => piece.textContent)).toEqual([
			"Web App",
			"Website",
		]);
		expect(shown.querySelectorAll(".gh-sync-piece .surface-figure")).toHaveLength(2);
		expect(shown.querySelector(".interaction-actions")).toBeNull();
		shown.querySelector<HTMLButtonElement>(".gh-sync-button")?.click();
		expect(source.turnOn).toHaveBeenCalledOnce();
		expect(source.subscribe).toHaveBeenCalledOnce();
	});

	it("works with the figures and a moving dot while GitHub is set up, and no spinner", () => {
		const shown = card(watch(status([repo({ state: "installing" })])));
		expect(shown.dataset.state).toBe("working");
		expect(shown.textContent).toContain("Waiting for GitHub to say hello…");
		expect(shown.querySelector(".gh-sync-wire .surface-figure.is-working")).not.toBeNull();
		expect(shown.querySelector(".gh-sync-wire-spark")).not.toBeNull();
		expect(shown.querySelector(".spinner, button")).toBeNull();
	});

	it("is on once GitHub answered, says what the last push did, and turns off quietly", () => {
		const answeredAt = "2026-12-03T01:52:00Z";
		const waiting = card(watch(status([repo({ state: "on", answeredAt }), website({ state: "on", answeredAt })])));
		expect(waiting.dataset.state).toBe("on");
		expect(waiting.textContent).toContain(`On, GitHub answered at ${fmtTime(answeredAt)}`);
		expect(waiting.textContent).toContain("Qorpera_Base and Qorpera_Website");
		expect(waiting.textContent).toContain("Waiting for the next push");
		const source = watch(
			status([
				repo({
					state: "on",
					answeredAt,
					lastPushAt: new Date(Date.now() - 2 * 60_000).toISOString(),
					lastPull: { state: "pulled", commits: 3 },
				}),
			]),
		);
		const pushed = card(source);
		expect(pushed.textContent).toContain("Last push 2 min ago: 3 updates to Web App pulled in");
		pushed.querySelector<HTMLButtonElement>(".gh-sync-quiet-button")?.click();
		expect(source.turnOff).toHaveBeenCalledOnce();
	});

	it("connects GitHub first when the company has no connection", () => {
		const source = watch(status([repo()], false));
		const shown = card(source);
		expect(shown.dataset.state).toBe("connect");
		expect(shown.textContent).toContain("First Qorpera needs to sign in to GitHub.");
		shown.querySelector<HTMLButtonElement>(".gh-sync-button")?.click();
		expect(source.connect).toHaveBeenCalledOnce();
	});

	it("says plainly why GitHub said no and links GitHub's own page to ask", () => {
		const restricted = repo({ state: "refused", refusal: "org_restricted" });
		const shown = card(watch(status([restricted])));
		expect(shown.dataset.state).toBe("refused");
		expect(shown.textContent).toContain("The Qorpera organisation on GitHub only lets its owners allow Qorpera.");
		expect(shown.textContent).toContain("Needs an owner of Qorpera on GitHub");
		expect(shown.querySelector<HTMLAnchorElement>("a.gh-sync-button")?.href).toBe(
			"https://github.com/organizations/Qorpera/settings/oauth_application_policy",
		);
		expect(gitHubAccessPage(repo({ state: "refused", refusal: "not_repo_admin" }))).toBe(
			"https://github.com/Qorpera/Qorpera_Base/settings/access",
		);
	});

	it("is off after Turn off, and a member who may not manage it is told who can", () => {
		const off = card(watch(status([repo({ state: "off" })])));
		expect(off.dataset.state).toBe("off");
		expect(off.textContent).toContain("Sync from GitHub is off");
		const viewer = card(watch(status([repo()], true, false)));
		expect(viewer.querySelector("button")).toBeNull();
		expect(viewer.textContent).toContain("An owner or admin of the company can do this.");
	});
});

describe("a piece's line", () => {
	it("says whether the piece syncs from GitHub and turns it on or off for its repository alone", () => {
		const source = watch(status([repo({ state: "on" }), website()]));
		const on = gitHubAutosyncPieceLine(source, WEB_APP);
		expect(on?.textContent).toContain("Syncs from GitHub");
		expect(on?.textContent).toContain("On");
		on?.querySelector<HTMLButtonElement>("button")?.click();
		expect(source.turnOff).toHaveBeenCalledWith("Qorpera/Qorpera_Base");
		gitHubAutosyncPieceLine(source, WEBSITE)?.querySelector<HTMLButtonElement>("button")?.click();
		expect(source.turnOn).toHaveBeenCalledWith("Qorpera/Qorpera_Website");
		expect(gitHubAutosyncPieceLine(source, "55555555-5555-4555-8555-555555555555")).toBeNull();
	});
	it("shows GitHub's own logo, as the card's head and its working line do", () => {
		const logo = (root: Element | null | undefined) => root?.querySelector(".gh-sync-logo path")?.getAttribute("d");
		const octocat = /^M12 1\.5a10\.7 10\.7 0 0 0-3\.38 20\.85/;
		const source = watch(status([repo({ state: "on" })]));
		expect(logo(gitHubAutosyncPieceLine(source, WEB_APP))).toMatch(octocat);
		expect(gitHubAutosyncPieceLine(source, WEB_APP)?.querySelector(".icon")).toBeNull();
		expect(logo(card(source).querySelector(".gh-sync-head .gh-sync-mark"))).toMatch(octocat);
		const working = card(watch(status([repo({ state: "installing" })])));
		expect(logo(working.querySelector(".gh-sync-wire"))).toMatch(octocat);
	});
});

describe("the company's auto-sync watch", () => {
	const calls = (answers: GitHubAutosyncStatus[]) => {
		const next = () => Promise.resolve(answers.length > 1 ? (answers.shift() as GitHubAutosyncStatus) : answers[0]!);
		return {
			status: vi.fn(next),
			turnOn: vi.fn(next),
			turnOff: vi.fn(next),
		} satisfies WebGitHubAutosync;
	};
	const connectors = () => ({
		list: vi.fn(async () => []),
		beginGitHubAutosyncSignIn: vi.fn(async () => "https://github.com/login/oauth/authorize?client_id=x"),
		finishSignIn: vi.fn(async () => "octocat"),
	});

	it("reads again every two seconds while GitHub is set up, and stops once it is on", async () => {
		vi.useFakeTimers();
		const api = calls([status([repo({ state: "installing" })]), status([repo({ state: "on" })])]);
		const watching = new GitHubAutosyncWatch({ calls: api, connectors: connectors(), navigate: vi.fn() });
		const seen: string[] = [];
		watching.subscribe(() => seen.push(watching.status?.repos[0]?.state ?? "none"));
		await vi.advanceTimersByTimeAsync(0);
		expect(api.status).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(2000);
		expect(api.status).toHaveBeenCalledTimes(2);
		expect(watching.status?.repos[0]?.state).toBe("on");
		await vi.advanceTimersByTimeAsync(10_000);
		expect(api.status).toHaveBeenCalledTimes(2);
		expect(seen).toContain("on");
	});

	it("goes on to connect GitHub when Turn on finds no connection, and turns on by itself on the way back", async () => {
		const navigate = vi.fn();
		const links = connectors();
		const api = calls([status([repo()], false)]);
		const watching = new GitHubAutosyncWatch({ calls: api, connectors: links, navigate });
		await watching.turnOn();
		expect(links.beginGitHubAutosyncSignIn).toHaveBeenCalledWith(undefined);
		expect(navigate).toHaveBeenCalledWith("https://github.com/login/oauth/authorize?client_id=x");
		const back = {
			connector: "github",
			connection: "confirm",
			confirmation: "c".repeat(43),
		} as HostedConnectorReturn;
		await watching.finishConnect(back);
		expect(links.finishSignIn).toHaveBeenCalledWith(back);
		expect(api.turnOn).toHaveBeenCalledTimes(2);
		expect(links.beginGitHubAutosyncSignIn).toHaveBeenCalledOnce();
		expect(watching.error).toBe("GitHub is connected, but it does not reach these repositories. Connect it again.");
	});
});
