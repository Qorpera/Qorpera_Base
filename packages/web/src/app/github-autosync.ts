import type { HostedConnectorReturn, WebConnectors } from "../cloud/connectors.ts";
import type { GitHubAutosyncStatus, WebGitHubAutosync } from "../cloud/github-autosync.ts";
import { t } from "../ui/preferences.ts";

const POLL_MS = 2000;
const POLL_FOR_MS = 3 * 60_000;

export type GitHubAutosyncBusy = "load" | "on" | "off" | "connect";

/** The company's GitHub auto-sync as the card and the pieces read it: one read shared by all of them, read again every
 * two seconds while GitHub is being set up (for at most three minutes), and never while nothing shows it. */
export class GitHubAutosyncWatch {
	readonly #calls: WebGitHubAutosync;
	readonly #connectors: Pick<WebConnectors, "list" | "beginGitHubAutosyncSignIn" | "finishSignIn">;
	readonly #navigate: (url: string) => void;
	readonly #listeners = new Set<() => void>();
	#status: GitHubAutosyncStatus | undefined;
	#busy: GitHubAutosyncBusy | undefined;
	#error: string | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#pollUntil = 0;
	#stopped = false;

	constructor(options: {
		calls: WebGitHubAutosync;
		connectors: Pick<WebConnectors, "list" | "beginGitHubAutosyncSignIn" | "finishSignIn">;
		navigate?: (url: string) => void;
	}) {
		this.#calls = options.calls;
		this.#connectors = options.connectors;
		this.#navigate = options.navigate ?? ((url) => location.assign(url));
	}

	get status(): GitHubAutosyncStatus | undefined {
		return this.#status;
	}

	get busy(): GitHubAutosyncBusy | undefined {
		return this.#busy;
	}

	get error(): string | undefined {
		return this.#error;
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		if (!this.#status && !this.#busy) {
			this.#pollUntil = Date.now() + POLL_FOR_MS;
			void this.refresh();
		} else if (this.#settling()) this.#poll();
		return () => {
			this.#listeners.delete(listener);
			if (this.#listeners.size === 0) this.#clearTimer();
		};
	}

	async refresh(): Promise<void> {
		await this.#run("load", () => this.#calls.status(), t("GitHub auto-sync could not be read. Try again."));
	}

	/** The member's Turn on; without a GitHub connection it goes straight on to connect GitHub. */
	async turnOn(github?: string): Promise<void> {
		this.#pollUntil = Date.now() + POLL_FOR_MS;
		const status = await this.#run(
			"on",
			() => this.#calls.turnOn(github),
			t("It could not be turned on. Try again."),
		);
		if (status && !status.connected) await this.connect();
	}

	async turnOff(github?: string): Promise<void> {
		this.#pollUntil = Date.now() + POLL_FOR_MS;
		await this.#run("off", () => this.#calls.turnOff(github), t("It could not be turned off. Try again."));
	}

	/** Signs the company in to GitHub and comes back to this page, where the sign-in finishes and auto-sync turns on. */
	async connect(): Promise<void> {
		if (this.#busy === "connect") return;
		this.#busy = "connect";
		this.#error = undefined;
		this.#notify();
		try {
			const existing = (await this.#connectors.list()).find(
				(connection) =>
					connection.connectorId === "github" &&
					connection.ownerKind === "company" &&
					connection.secretName === "primary" &&
					connection.status === "active",
			);
			this.#navigate(await this.#connectors.beginGitHubAutosyncSignIn(existing?.secretId));
		} catch {
			this.#busy = undefined;
			this.#error = t("GitHub could not be opened. Try again.");
			this.#notify();
		}
	}

	/** Back from GitHub's sign-in that the card began: the click was the ask, so it turns on now. */
	async finishConnect(outcome: HostedConnectorReturn): Promise<void> {
		this.#busy = "connect";
		this.#notify();
		try {
			if (outcome.connection !== "confirm") throw new Error("GitHub sign-in failed");
			await this.#connectors.finishSignIn(outcome);
		} catch {
			this.#busy = undefined;
			this.#error = t("GitHub did not finish the sign-in. Try again.");
			this.#notify();
			return;
		}
		this.#busy = undefined;
		await this.turnOn();
	}

	stop(): void {
		this.#stopped = true;
		this.#clearTimer();
		this.#listeners.clear();
	}

	async #run(
		busy: GitHubAutosyncBusy,
		call: () => Promise<GitHubAutosyncStatus>,
		failed: string,
	): Promise<GitHubAutosyncStatus | undefined> {
		if (this.#stopped) return undefined;
		this.#busy = busy;
		this.#error = undefined;
		this.#notify();
		try {
			this.#status = await call();
			return this.#status;
		} catch {
			this.#error = failed;
			return undefined;
		} finally {
			if (this.#busy === busy) this.#busy = undefined;
			if (!this.#stopped) {
				this.#notify();
				if (this.#settling()) this.#poll();
			}
		}
	}

	#settling(): boolean {
		return (
			Date.now() < this.#pollUntil &&
			(this.#status?.repos.some((repo) => repo.state === "installing" || repo.state === "removing") ?? false)
		);
	}

	#poll(): void {
		if (this.#timer || this.#listeners.size === 0 || this.#stopped) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			if (this.#listeners.size > 0 && !this.#busy) void this.refresh();
		}, POLL_MS);
	}

	#clearTimer(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}

	#notify(): void {
		for (const listener of [...this.#listeners]) listener();
	}
}
