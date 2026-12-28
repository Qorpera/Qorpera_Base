import { type CompanySite, type CompanySiteTakedown, siteOfLink, type WebSites } from "../../cloud/sites.ts";
import { h, icon, replace } from "../../ui/dom.ts";
import { phrase, t } from "../../ui/preferences.ts";
import type { SiteAnswer } from "../company.ts";
import { changeError, hasPassword, shownLink, siteEmblem, stateOf, toClipboard } from "./site-shared.ts";

export type ThreadSitesClient = Pick<WebSites, "list" | "password"> & Partial<Pick<WebSites, "access">>;

const SAID_MS = 2000;

export class ThreadSites {
	readonly #client: ThreadSitesClient;
	readonly #canManage: () => boolean;
	readonly #changed: () => void;
	readonly #answer: (siteId: string) => SiteAnswer;
	readonly #lifetime = new AbortController();
	#sites: readonly CompanySite[] = [];
	#takenDown: ReadonlyMap<string, CompanySiteTakedown> = new Map();
	#key = "";
	#manage: boolean;
	#answers = "";
	#copying: string | undefined;
	readonly #said = new Map<string, { text: string; error: boolean }>();
	readonly #cards = new Map<HTMLElement, string>();
	#reading: Promise<void> | undefined;

	constructor(
		client: ThreadSitesClient,
		canManage: () => boolean,
		signal: AbortSignal,
		changed: () => void,
		answer: (siteId: string) => SiteAnswer = () => "unknown",
	) {
		this.#client = client;
		this.#canManage = canManage;
		this.#changed = changed;
		this.#answer = answer;
		this.#manage = canManage();
		if (signal.aborted) this.#lifetime.abort();
		else signal.addEventListener("abort", () => this.dispose(), { once: true, signal: this.#lifetime.signal });
		window.addEventListener("focus", () => void this.#read(), { signal: this.#lifetime.signal });
		void this.#read();
	}

	dispose(): void {
		this.#lifetime.abort();
		this.#cards.clear();
		this.#said.clear();
	}

	get key(): string {
		return this.#key;
	}

	match(href: string): CompanySite | undefined {
		return siteOfLink(this.#sites, href);
	}

	card(site: CompanySite): HTMLElement {
		const card = h("div", { class: "app-card site-card", dataset: { siteId: site.id } });
		this.#cards.set(card, site.id);
		this.#draw(card, site.id);
		return card;
	}

	update(): void {
		if (this.#lifetime.signal.aborted) return;
		const manage = this.#canManage();
		const answers = this.#answersKey();
		if (manage === this.#manage && answers === this.#answers) return;
		this.#manage = manage;
		this.#drawAll();
	}

	#read(): Promise<void> {
		this.#reading ??= (async () => {
			try {
				const access = this.#client.access?.(this.#lifetime.signal).catch(() => undefined);
				const sites = await this.#client.list(this.#lifetime.signal);
				const read = await access;
				if (this.#lifetime.signal.aborted) return;
				if (read) this.#takenDown = read.takenDown;
				this.#sites = sites;
				const key = JSON.stringify(sites.map((site) => [site.id, site.slug, site.kind, site.url]));
				if (key !== this.#key) {
					this.#key = key;
					this.#changed();
				}
				this.#drawAll();
			} catch {
			} finally {
				this.#reading = undefined;
			}
		})();
		return this.#reading;
	}

	#answersKey(): string {
		return this.#sites.map((site) => (hasPassword(site) ? "" : this.#answer(site.id))).join(",");
	}

	#state(site: CompanySite, down: boolean): HTMLElement | null {
		if (down || hasPassword(site) || site.state !== "live") return stateOf(site, down);
		const answer = this.#answer(site.id);
		if (answer === "live") return stateOf(site, false);
		return answer === "private" ? h("span", { class: "site-state is-not-live" }, t("Not live yet")) : null;
	}

	#drawAll(): void {
		this.#answers = this.#answersKey();
		for (const [card, id] of [...this.#cards]) {
			if (!card.isConnected) this.#cards.delete(card);
			else this.#draw(card, id);
		}
	}

	get drawn(): number {
		return this.#cards.size;
	}

	#draw(card: HTMLElement, id: string): void {
		if (this.#lifetime.signal.aborted) return;
		const site = this.#sites.find((item) => item.id === id);
		if (!site) return;
		const keyed = card.contains(document.activeElement) && document.activeElement?.matches(".site-card-key");
		const down = this.#takenDown.get(id);
		const name = site.title ?? site.slug;
		const said = down ? undefined : this.#said.get(id);
		const reason = down?.reason.replace(/[\s.]+$/, "") || down?.reason;
		card.classList.toggle("is-down", Boolean(down));
		const open = h(
			down ? "div" : "a",
			down
				? { class: "site-card-open" }
				: {
						class: "site-card-open",
						href: site.url,
						target: "_blank",
						rel: "noopener noreferrer",
						"aria-label": t("Open {name}", { name }),
					},
			h("span", { class: "app-card-emblem", "aria-hidden": "true" }, siteEmblem()),
			h(
				"span",
				{ class: "app-card-copy" },
				h(
					"span",
					{ class: "site-card-head" },
					h("strong", { class: "app-card-title", title: name }, name),
					this.#state(site, Boolean(down)),
				),
				h(
					"small",
					{
						class: `app-card-note${said ? (said.error ? " is-error" : " is-said") : ""}`,
						title: down ? reason : site.url,
						...(said ? { role: "status" } : {}),
					},
					said?.text ?? (down ? reason : shownLink(site.url)),
				),
			),
		);
		let key: HTMLButtonElement | null = null;
		if (!down && this.#canManage() && hasPassword(site)) {
			key = h(
				"button",
				{
					type: "button",
					class: "site-pill-icon site-card-key",
					title: t("Copy the password"),
					"aria-label": t("Copy the password"),
					disabled: this.#copying === id,
					onclick: () => void this.#copyPassword(site),
				},
				icon("key"),
			);
		}
		replace(
			card,
			open,
			key,
			down ? null : h("span", { class: "app-card-go", "aria-hidden": "true" }, icon("external")),
		);
		if (keyed && key && !key.disabled) key.focus({ preventScroll: true });
	}

	#say(id: string, text: string, error: boolean): void {
		const said = { text, error };
		this.#said.set(id, said);
		this.#drawAll();
		setTimeout(() => {
			if (this.#said.get(id) !== said || this.#lifetime.signal.aborted) return;
			this.#said.delete(id);
			this.#drawAll();
		}, SAID_MS);
	}

	async #copyPassword(site: CompanySite): Promise<void> {
		if (this.#copying || this.#lifetime.signal.aborted || !this.#canManage() || !hasPassword(site)) return;
		this.#copying = site.id;
		this.#said.delete(site.id);
		this.#drawAll();
		const read = this.#client.password(site.id, this.#lifetime.signal);
		const copied = await toClipboard(read.then((answer) => answer.password));
		let failure: unknown;
		let answered = false;
		try {
			await read;
			answered = true;
		} catch (error) {
			failure = error;
		}
		this.#copying = undefined;
		if (this.#lifetime.signal.aborted) return;
		if (!answered)
			this.#say(site.id, changeError(failure, phrase("The password could not be read. Try again.")), true);
		else if (!copied) this.#say(site.id, t("The browser would not copy the password."), true);
		else this.#say(site.id, t("The password is copied."), false);
	}
}
