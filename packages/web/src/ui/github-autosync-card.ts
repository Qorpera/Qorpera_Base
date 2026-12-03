import {
	type GitHubAutosyncCardState,
	type GitHubAutosyncPiece,
	type GitHubAutosyncRepo,
	type GitHubAutosyncStatus,
	gitHubAutosyncCardState,
} from "../cloud/github-autosync.ts";
import { fmtTime, h, icon, replace } from "./dom.ts";
import type { InteractionCardContext, InteractionCardItem } from "./interaction-card.ts";
import { t } from "./preferences.ts";
import { surfaceFigure, surfaceFigureFromIcon } from "./surface-figure.ts";

/** What the card and a piece's line need of the company's auto-sync (app/github-autosync.ts GitHubAutosyncWatch). */
export interface GitHubAutosyncCardWatch {
	readonly status: GitHubAutosyncStatus | undefined;
	readonly busy: "load" | "on" | "off" | "connect" | undefined;
	readonly error: string | undefined;
	subscribe(listener: () => void): () => void;
	turnOn(github?: string): Promise<void>;
	turnOff(github?: string): Promise<void>;
	connect(): Promise<void>;
}

const GITHUB_PATHS = [
	"M8.2 5a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 0 1 4.4 0Z",
	"M8.2 19a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 0 1 4.4 0Z",
	"M20.2 8a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 0 1 4.4 0Z",
	"M6 7.2v9.6M18 10.2c0 4-5 4-10 7.5",
];

/** GitHub's square: a branch drawn white on black, as the design has it. */
export function gitHubMark(): HTMLElement {
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("fill", "none");
	svg.setAttribute("stroke", "currentColor");
	svg.setAttribute("stroke-width", "2");
	svg.setAttribute("stroke-linecap", "round");
	svg.setAttribute("aria-hidden", "true");
	for (const d of GITHUB_PATHS) {
		const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
		path.setAttribute("d", d);
		svg.append(path);
	}
	return h("span", { class: "gh-sync-mark", "aria-hidden": "true" }, svg);
}

function pieceFigure(piece: GitHubAutosyncPiece | undefined, working = false): HTMLElement {
	return h(
		"span",
		{ class: "gh-sync-figure" },
		surfaceFigure(surfaceFigureFromIcon(piece?.icon) ?? "monitor", working ? "working" : "rest", "now"),
	);
}

function pieces(repos: readonly GitHubAutosyncRepo[]): HTMLElement {
	const shown = repos.flatMap((repo) =>
		repo.pieces.length > 0
			? repo.pieces.map((piece) => ({ piece, repo }))
			: [{ piece: undefined as GitHubAutosyncPiece | undefined, repo }],
	);
	return h(
		"div",
		{ class: "gh-sync-pieces" },
		...shown
			.slice(0, 4)
			.map(({ piece, repo }) =>
				h(
					"span",
					{ class: "gh-sync-piece" },
					pieceFigure(piece),
					h("strong", null, piece?.title ?? repoName(repo.github)),
					h("small", null, repoName(repo.github)),
				),
			),
	);
}

const repoName = (github: string) => github.slice(github.indexOf("/") + 1);
const owner = (github: string) => github.slice(0, github.indexOf("/"));

function names(repos: readonly GitHubAutosyncRepo[]): string {
	const all = repos.map((repo) => repoName(repo.github));
	return all.length <= 1
		? (all[0] ?? "")
		: t("{first} and {last}", { first: all.slice(0, -1).join(", "), last: all.at(-1) ?? "" });
}

function ago(iso: string, now: number): string {
	const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
	if (minutes < 1) return t("just now");
	if (minutes < 60) return t("{minutes} min ago", { minutes: String(minutes) });
	return fmtTime(iso);
}

/** The newest push's line: what came of it, in the words of the piece it updated. */
function pushLine(repos: readonly GitHubAutosyncRepo[], now: number): string {
	const pushed = repos
		.filter((repo) => repo.lastPushAt)
		.sort((a, b) => Date.parse(b.lastPushAt ?? "") - Date.parse(a.lastPushAt ?? ""))[0];
	if (!pushed?.lastPushAt) return t("Waiting for the next push");
	const when = ago(pushed.lastPushAt, now);
	const piece = pushed.pieces[0]?.title ?? repoName(pushed.github);
	const pull = pushed.lastPull;
	if (pushed.pullWaiting || pull?.state === "queued")
		return t("Last push {when}: pulling it into {piece}…", { when, piece });
	if (pull?.state === "pulled")
		return pull.commits === 1
			? t("Last push {when}: 1 update to {piece} pulled in", { when, piece })
			: t("Last push {when}: {count} updates to {piece} pulled in", {
					when,
					piece,
					count: String(pull.commits ?? 0),
				});
	if (pull?.state === "unchanged") return t("Last push {when}: {piece} already had it", { when, piece });
	if (pull?.state === "refused" || pull?.state === "failed")
		return t("Last push {when}: it could not be pulled into {piece}", { when, piece });
	return t("Last push {when}", { when });
}

/** GitHub's own page for the member to ask for what GitHub refused. */
export function gitHubAccessPage(repo: GitHubAutosyncRepo): string {
	return repo.refusal === "org_restricted"
		? `https://github.com/organizations/${encodeURIComponent(owner(repo.github))}/settings/oauth_application_policy`
		: `https://github.com/${repo.github.split("/").map(encodeURIComponent).join("/")}/settings/access`;
}

function head(title: string, line: string): HTMLElement {
	return h(
		"div",
		{ class: "gh-sync-head" },
		gitHubMark(),
		h("div", null, h("h3", { class: "gh-sync-title" }, title), h("p", { class: "gh-sync-line" }, line)),
	);
}

function wire(piece: GitHubAutosyncPiece | undefined): HTMLElement {
	return h(
		"div",
		{ class: "gh-sync-wire", "aria-hidden": "true" },
		h("span", { class: "gh-sync-wire-figure" }, pieceFigure(piece, true)),
		h("span", { class: "gh-sync-wire-track" }, h("span", { class: "gh-sync-wire-spark" })),
		gitHubMark(),
	);
}

function pill(label: string, act: () => void, busy: boolean, kind: "primary" | "quiet" = "primary"): HTMLElement {
	return h(
		"button",
		{
			type: "button",
			class: kind === "primary" ? "gh-sync-button" : "gh-sync-quiet-button",
			...(busy ? { "aria-disabled": "true" } : {}),
			onclick: () => {
				if (!busy) act();
			},
		},
		label,
	);
}

/** The card's parts for one state: the design's Ask, Working, On, Connect, GitHub said no, Turned off. */
export function gitHubAutosyncCardParts(
	watch: GitHubAutosyncCardWatch,
	options: { now?: number; note?: string } = {},
): { state: GitHubAutosyncCardState | "loading"; parts: HTMLElement[] } {
	const status = watch.status;
	const now = options.now ?? Date.now();
	if (!status)
		return {
			state: "loading",
			parts: [head(t("Sync from GitHub by itself"), watch.error ?? t("Reading how it stands…"))],
		};
	const repos = status.repos;
	const state = watch.busy === "connect" ? "working" : gitHubAutosyncCardState(status);
	const busy = watch.busy !== undefined && watch.busy !== "load";
	const manage = status.canManage;
	const act = (label: string, run: () => void): HTMLElement =>
		manage
			? pill(label, run, busy)
			: h("p", { class: "gh-sync-quiet" }, t("An owner or admin of the company can do this."));
	const error = watch.error ? h("p", { class: "gh-sync-warn", role: "alert" }, watch.error) : null;
	const note = options.note ? h("p", { class: "gh-sync-quiet" }, options.note) : null;
	const turnOn = () => void watch.turnOn();
	switch (state) {
		case "none":
			return {
				state,
				parts: [head(t("Sync from GitHub by itself"), t("No code piece is linked to GitHub yet."))],
			};
		case "ask":
			return {
				state,
				parts: [
					head(t("Sync from GitHub by itself"), t("Every push lands here within a minute.")),
					...(note ? [note] : []),
					pieces(repos),
					act(t("Turn on"), turnOn),
					...(error ? [error] : []),
				],
			};
		case "working":
			return {
				state,
				parts: [
					head(
						t("Setting it up on GitHub"),
						watch.busy === "connect" ? t("Signing in to GitHub…") : t("Waiting for GitHub to say hello…"),
					),
					wire(repos[0]?.pieces[0]),
					h("p", { class: "gh-sync-quiet" }, t("This takes a moment.")),
				],
			};
		case "on": {
			const answered = repos
				.map((repo) => repo.answeredAt)
				.filter((at): at is string => at !== null)
				.sort()
				.at(-1);
			return {
				state,
				parts: [
					head(t("Syncs from GitHub"), names(repos.filter((repo) => repo.state === "on"))),
					h(
						"p",
						{ class: "gh-sync-on" },
						h("span", { class: "gh-sync-dot" }),
						answered ? t("On, GitHub answered at {time}", { time: fmtTime(answered) }) : t("On"),
					),
					h(
						"div",
						{ class: "gh-sync-row" },
						h("span", { class: "gh-sync-quiet" }, pushLine(repos, now)),
						manage ? pill(t("Turn off"), () => void watch.turnOff(), busy, "quiet") : null,
					),
					...(error ? [error] : []),
				],
			};
		}
		case "connect":
			return {
				state,
				parts: [
					head(t("Sync from GitHub by itself"), t("First Qorpera needs to sign in to GitHub.")),
					pieces(repos),
					act(t("Connect GitHub"), () => void watch.connect()),
					...(error ? [error] : []),
				],
			};
		case "refused": {
			const refused = repos.find((repo) => repo.state === "refused") ?? repos[0];
			const reason = refused?.refusal;
			const org = refused ? owner(refused.github) : "";
			const name = refused ? repoName(refused.github) : "";
			const line =
				reason === "org_restricted"
					? t("The {org} organisation on GitHub only lets its owners allow Qorpera.", { org })
					: reason === "github_unreachable"
						? t("GitHub did not answer for a long while.")
						: t("GitHub only lets the people who run {name} add hooks to it.", { name });
			const needs =
				reason === "org_restricted"
					? t("Needs an owner of {org} on GitHub", { org })
					: reason === "github_unreachable"
						? t("Try again in a while")
						: t("Needs an admin of {name} on GitHub", { name });
			return {
				state,
				parts: [
					head(t("GitHub didn’t allow it"), line),
					h("p", { class: "gh-sync-warn" }, needs),
					h(
						"div",
						{ class: "gh-sync-row" },
						refused && reason !== "github_unreachable"
							? h(
									"a",
									{
										class: "gh-sync-button",
										href: gitHubAccessPage(refused),
										target: "_blank",
										rel: "noopener noreferrer",
									},
									t("Ask for access on GitHub"),
								)
							: null,
						manage
							? pill(t("Try again"), turnOn, busy, reason === "github_unreachable" ? "primary" : "quiet")
							: null,
					),
					...(error ? [error] : []),
				],
			};
		}
		case "off":
			return {
				state,
				parts: [
					head(t("Sync from GitHub is off"), t("Pushes on GitHub no longer land here.")),
					act(t("Turn on"), turnOn),
					...(error ? [error] : []),
				],
			};
	}
}

/** The card an agent raises with ask_member's github_autosync surface. It needs no answer: it reads the company's
 * auto-sync and the member's click does the rest. */
export function renderGitHubAutosyncCard(item: InteractionCardItem, context: InteractionCardContext): HTMLElement {
	const card = h("article", {
		class: "interaction-card surface-github_autosync gh-sync-card",
		dataset: { interactionId: item.id, surface: "github_autosync", sentAt: item.createdAt },
		"aria-label": t("{name} offers GitHub auto-sync", { name: context.agentName }),
	});
	const watch = context.githubAutosync;
	const note = typeof item.request.payload.note === "string" ? item.request.payload.note : undefined;
	if (!watch) {
		replace(card, head(t("Sync from GitHub by itself"), t("Open the company to turn it on.")));
		return card;
	}
	const draw = () => {
		const { state, parts } = gitHubAutosyncCardParts(watch, note ? { note } : {});
		card.dataset.state = state;
		replace(card, ...parts);
	};
	const stop = watch.subscribe(draw);
	context.signal?.addEventListener("abort", stop, { once: true });
	draw();
	return card;
}

/** A piece's one line under its GitHub repository: "Syncs from GitHub", how it stands, and Turn on or Turn off. */
export function gitHubAutosyncPieceLine(watch: GitHubAutosyncCardWatch, surfaceId: string): HTMLElement | null {
	const repo = watch.status?.repos.find((candidate) => candidate.pieces.some((piece) => piece.id === surfaceId));
	if (!repo || !watch.status) return null;
	const manage = watch.status.canManage;
	const busy = watch.busy !== undefined && watch.busy !== "load";
	const state =
		repo.refusal === "needs_github"
			? t("GitHub is not connected")
			: repo.state === "on"
				? t("On")
				: repo.state === "installing"
					? t("Setting up…")
					: repo.state === "refused"
						? t("GitHub didn’t allow it")
						: t("Off");
	const on = repo.state === "on" || repo.state === "installing";
	return h(
		"div",
		{ class: `gh-sync-piece-line is-${repo.state}`, dataset: { github: repo.github } },
		icon("reload"),
		h("span", { class: "gh-sync-piece-label" }, t("Syncs from GitHub")),
		h(
			"span",
			{ class: "gh-sync-piece-state" },
			repo.state === "on" ? h("span", { class: "gh-sync-dot" }) : null,
			state,
		),
		manage
			? pill(
					on ? t("Turn off") : t("Turn on"),
					() => void (on ? watch.turnOff(repo.github) : watch.turnOn(repo.github)),
					busy,
					"quiet",
				)
			: null,
	);
}
