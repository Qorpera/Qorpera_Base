import type { SurfaceSummary } from "@qorpera/contracts";
import { h, icon } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";
import { gaveUpLine } from "../surface-clashes.ts";
import { closedByClaude } from "../surface-claude.ts";
import {
	isLayerUpdating,
	isOpenChange,
	isVerifyingSession,
	type LayerProposal,
	type LayerVersion,
	layerProposals,
	type SurfacesStore,
} from "../surfaces-store.ts";

type Action = "choose" | "send" | "stop" | "close";

interface ProposalHost {
	readonly store: SurfacesStore;
	readonly previewReady: (surfaceId: string) => boolean;
	readonly canWrite?: () => boolean;
	readonly changed: () => void;
}

function reviewStatus(proposal: LayerProposal, version: LayerVersion): string | undefined {
	const { session } = version;
	if (isVerifyingSession(session)) return t("Verifying");
	if (session.question || session.state === "needs_input") return session.question?.text || t("Needs your input");
	if (session.state === "failed") return t("Build failed");
	if (isLayerUpdating(session)) return session.currentActivity?.trim() || t("Building");
	const changes = session.changes.filter((change) => {
		if (!isOpenChange(change)) return false;
		if (proposal.source.kind === "exploration") return true;
		return change.id === version.id || !change.optionGroupKey;
	});
	if (changes.some((change) => change.status === "conflicted")) return t("Needs a fix");
	if (session.state === "discarded" || !changes.length || changes.some((change) => change.status !== "staged"))
		return t("No changes ready");
	return undefined;
}

function proposalRevision(proposal: LayerProposal): string {
	const sessions = new Map(proposal.versions.map(({ session }) => [session.id, session]));
	return JSON.stringify(
		[...sessions.values()].map(({ id, state, branchHeadSha, changes }) => [
			id,
			state,
			branchHeadSha,
			changes
				.filter(isOpenChange)
				.map(({ id, parentSha, headSha, status, optionGroupKey }) => [
					id,
					parentSha,
					headSha,
					status,
					optionGroupKey,
				]),
		]),
	);
}

function action(key: string, label: string, onClick: () => void, disabled = false, primary = false): HTMLButtonElement {
	return h(
		"button",
		{
			type: "button",
			class: primary ? "surface-site-publish" : "surface-proposal-action",
			"data-key": key,
			disabled,
			onClick,
		},
		label,
	);
}

export class LayerProposalPicker {
	readonly #host: ProposalHost;
	readonly #brief = h("textarea", {
		class: "surface-site-input",
		"aria-label": t("New brief"),
		"data-key": "brief",
		placeholder: t("What would you like to change?"),
		rows: 2,
	});
	readonly #drafts = new Map<string, string>();
	readonly #sent = new Set<string>();
	#editing = false;
	#confirmStop = false;
	#pending?: Action;
	#problem?: string;
	#active?: string;
	#reviewing?: LayerProposal;
	#notice?: { message: string; draft: string };

	constructor(host: ProposalHost) {
		this.#host = host;
	}

	get editing(): boolean {
		return this.#editing;
	}

	reset(): void {
		this.#editing = false;
		this.#confirmStop = false;
		this.#problem = undefined;
		this.#active = undefined;
		this.#reviewing = undefined;
		this.#notice = undefined;
		this.#brief.value = "";
		this.#sent.clear();
		this.#drafts.clear();
	}

	sync(surfaceId: string): void {
		const trial = this.#host.store.state.layerTrial;
		const active = trial?.surfaceId === surfaceId ? JSON.stringify([trial.proposalId, trial.versionId]) : undefined;
		if (this.#active === active) return;
		const last = this.#reviewing;
		const workspace = this.#host.store.workspace(surfaceId);
		if (active) this.#notice = undefined;
		else if (last && workspace && !layerProposals(workspace).some((item) => item.id === last.id)) {
			const kept = last.versions.find((item) => {
				const session = workspace.activeSessions.find((candidate) => candidate.id === item.session.id);
				if (!session || session.state === "discarded") return false;
				return last.source.kind === "exploration"
					? session.changes.some(isOpenChange)
					: session.changes.some(
							(change) => change.id === item.id && isOpenChange(change) && !change.optionGroupKey,
						);
			});
			this.#notice = {
				message: kept
					? t("“{version}” was selected for {title}.", { version: kept.title, title: last.title })
					: t("The versions of {title} were closed.", { title: last.title }),
				draft: this.#brief.value.trim(),
			};
		}
		this.#reviewing = undefined;
		this.#active = active;
		this.#editing = false;
		this.#confirmStop = false;
		this.#problem = undefined;
		this.#brief.value = active ? (this.#drafts.get(active) ?? "") : "";
	}

	notice(): HTMLElement | null {
		if (!this.#notice) return null;
		const { message, draft } = this.#notice;
		return h(
			"div",
			{ class: "surface-proposal-notice", role: "status" },
			h("div", null, message, draft ? h("p", null, t("Unsent draft"), h("q", null, draft)) : null),
			action("dismiss-notice", t("Dismiss"), () => {
				this.#notice = undefined;
				this.#host.changed();
			}),
		);
	}

	escape(surfaceId: string): boolean {
		const store = this.#host.store;
		if (store.state.layerTrial?.surfaceId !== surfaceId) return false;
		if (this.#pending) return true;
		if (this.#editing) this.#cancel();
		else this.#toggle(surfaceId);
		return true;
	}

	#cancel(): void {
		this.#confirmStop = false;
		this.#editing = false;
		this.#problem = undefined;
		this.#host.changed();
	}

	#doubts({ versions }: LayerProposal): readonly string[] {
		const sessions = new Set(versions.map(({ session }) => session.id));
		if (sessions.size < 2) return [gaveUpLine(versions[0]!.session) ?? ""].filter(Boolean);
		return versions.flatMap((version) => {
			const line = gaveUpLine(version.session);
			return line ? [`“${version.title}”: ${line}`] : [];
		});
	}

	#toggle(surfaceId: string, proposalId?: string, versionId?: string): void {
		if (this.#pending) return;
		this.#host.store.tryLayerVersion(surfaceId, proposalId, versionId);
		this.#host.changed();
	}

	row(surface: SurfaceSummary, proposal: LayerProposal, busy: boolean): HTMLElement {
		const store = this.#host.store;
		const trial = store.state.layerTrial;
		const reading = store.state.drawer?.surfaceId === surface.id;
		const open = !reading && trial?.surfaceId === surface.id && trial.proposalId === proposal.id;
		const version = open ? proposal.versions.find((item) => item.id === trial.versionId) : undefined;
		const count = proposal.versions.length;
		const disabled = busy || Boolean(this.#pending);
		const header = h(
			"button",
			{
				class: "surface-proposal-head",
				type: "button",
				"data-key": proposal.id,
				"aria-expanded": String(open),
				disabled,
				onClick: () => {
					if (reading) store.openLayerProposal(surface.id, proposal.id);
					else this.#toggle(surface.id, open ? undefined : proposal.id);
				},
			},
			open
				? null
				: h(
						"span",
						{ class: "surface-proposal-stack", "aria-hidden": "true" },
						...proposal.versions.slice(0, 3).map((item) => h("span", null, item.letter)),
					),
			h(
				"span",
				{ class: "surface-site-layer-copy" },
				h("b", null, proposal.title),
				h("span", null, open ? t("{count} versions", { count }) : t("Pick one of {count} versions", { count })),
			),
			icon("chevron-down"),
		);
		const root = h("div", { class: `surface-proposal${open ? " is-open" : ""}` }, header);
		if (!open) return root;
		this.#reviewing = proposal;
		const versions = h(
			"div",
			{ class: "surface-proposal-options", role: "group", "aria-label": proposal.title },
			...proposal.versions.map((item) => {
				const status = reviewStatus(proposal, item);
				const selected = version?.id === item.id;
				return h(
					"button",
					{
						type: "button",
						class: "surface-proposal-version",
						"data-key": `try:${item.id}`,
						"aria-pressed": String(selected),
						title: [item.title, status ?? item.summary].filter(Boolean).join(" · "),
						disabled: disabled || this.#editing || this.#sent.has(proposal.id),
						onClick: () => this.#toggle(surface.id, proposal.id, selected ? undefined : item.id),
					},
					h("span", { class: "surface-proposal-letter" }, item.letter),
					h("span", { class: "surface-proposal-title" }, item.title),
					status ? h("span", { class: "surface-proposal-status" }, status) : null,
				);
			}),
		);
		const writable = this.#host.canWrite?.() !== false && store.canStartSessions(surface);
		const content = h(
			"div",
			{ class: "surface-proposal-content" },
			versions,
			...this.#doubts(proposal).map((line) => h("span", { class: "surface-site-doubt", role: "status" }, line)),
		);
		if (this.#sent.has(proposal.id)) {
			content.append(
				h(
					"span",
					{ class: "surface-site-note", role: "status" },
					t("Brief sent. The old versions are still open."),
				),
				action(
					"retry-close",
					t("Retry closing"),
					() => void this.#run(surface, proposal, "close"),
					disabled || !writable,
					true,
				),
			);
		} else if (this.#editing && writable) {
			content.append(this.#form(surface, proposal, version, disabled));
		} else {
			content.append(...this.#review(surface, proposal, version, disabled, writable));
		}
		if (this.#problem) content.append(h("span", { class: "surface-site-problem", role: "alert" }, this.#problem));
		root.append(content);
		return root;
	}

	#review(
		surface: SurfaceSummary,
		proposal: LayerProposal,
		version: LayerVersion | undefined,
		disabled: boolean,
		writable: boolean,
	): HTMLElement[] {
		const store = this.#host.store;
		const status = version && reviewStatus(proposal, version);
		const issue = store.layerPreviewIssue(surface.id);
		const waiting = !this.#host.previewReady(surface.id);
		const buildsOn = version && !status ? store.buildsOnLine(surface.id) : "";
		const retry = version && !status && !buildsOn && issue === "failed";
		const other =
			version &&
			layerProposals(store.workspace(surface.id)).find(
				(item) =>
					item.id !== proposal.id &&
					item.source.kind === "options" &&
					item.source.sessionId === version.session.id,
			);
		const remaining = Boolean(proposal.parentId || other);
		const detail = h(
			"div",
			{ class: "surface-proposal-detail", "aria-live": "polite" },
			h("b", null, version?.title || t("No version selected")),
			h("span", null, version ? version.summary : t("Your other layers stay as they are.")),
		);
		const items: HTMLElement[] = [detail];
		if (other?.parentId === proposal.id) {
			items.push(
				action(
					"review-options",
					t("Review {title}", { title: other.title }),
					() => this.#toggle(surface.id, other.id),
					disabled,
					true,
				),
				h("span", { class: "surface-site-note" }, t("This version has a choice of its own. Pick that first.")),
			);
			return items;
		}
		if (!writable) {
			items.push(h("span", { class: "surface-site-note" }, t("You can preview these versions.")));
			return items;
		}
		const openThread = version && status && !isLayerUpdating(version.session);
		const label = !version
			? t("Use as a layer")
			: remaining
				? t("Keep {letter}", { letter: version.letter })
				: t("Use {letter} as a layer", { letter: version.letter });
		const primary = retry
			? action("retry-version", t("Retry preview"), () => void store.retryPreview(surface.id), disabled, true)
			: openThread
				? action(
						"review-version",
						t("Open conversation"),
						() => store.openDrawer(surface.id, version.session.id, version.change?.id),
						disabled,
						true,
					)
				: action(
						"use-version",
						this.#pending === "choose" ? t("Choosing…") : label,
						() => void this.#run(surface, proposal, "choose", version),
						disabled || !version || Boolean(status) || waiting,
						true,
					);
		const note = !version
			? t("Tap once to preview, again to switch off.")
			: status
				? status
				: buildsOn
					? buildsOn
					: retry
						? t("Preview unavailable. Try again.")
						: waiting
							? issue === "conflicted"
								? t("These changes clash. Switch off a layer or ask for a fix.")
								: t("Updating preview…")
							: remaining
								? t(
										"This closes the other versions in this set. Finish the remaining choices to get one layer.",
									)
								: t("Choosing closes the other versions. Nothing goes live.");
		items.push(
			h(
				"div",
				{ class: "surface-proposal-actions" },
				action(
					"modify",
					t("Modify"),
					() => {
						this.#editing = true;
						this.#problem = undefined;
						this.#host.changed();
						this.#brief.focus({ preventScroll: true });
						this.#brief.closest(".surface-proposal-form")?.scrollIntoView?.({ block: "nearest" });
					},
					disabled || Boolean(version && isLayerUpdating(version.session)),
				),
				primary,
			),
			h("span", { class: "surface-site-note", role: "status" }, note),
		);
		if (version && !openThread && (store.teammates().length > 0 || version.session.messages.length > 1)) {
			items.push(
				action(
					"review-version",
					t("Open conversation"),
					() => store.openDrawer(surface.id, version.session.id, version.change?.id),
					disabled,
				),
			);
		}
		return items;
	}

	#form(
		surface: SurfaceSummary,
		proposal: LayerProposal,
		version: LayerVersion | undefined,
		disabled: boolean,
	): HTMLElement {
		const title = version ? `${version.letter} · ${version.title}` : proposal.title;
		const cancel = action("cancel-brief", t("Cancel"), () => this.#cancel(), disabled);
		if (this.#confirmStop) {
			return h(
				"div",
				{ class: "surface-proposal-form" },
				h("b", null, t("Close all versions of {title}?", { title: proposal.title })),
				h(
					"div",
					{ class: "surface-proposal-actions" },
					cancel,
					action(
						"confirm-stop",
						t("Close all versions"),
						() => void this.#run(surface, proposal, "stop"),
						disabled,
					),
				),
				h("span", { class: "surface-site-note" }, t("This discards these versions without requesting more work.")),
			);
		}
		const closed = closedByClaude(version?.session);
		const locked = disabled || closed !== undefined;
		const submit = action(
			"send-brief",
			this.#pending === "send" ? t("Sending…") : version ? t("Send changes") : t("Send new brief"),
			() => void this.#run(surface, proposal, "send", version),
			locked || !this.#brief.value.trim(),
			true,
		);
		this.#brief.disabled = locked;
		this.#brief.oninput = () => {
			if (this.#active) this.#drafts.set(this.#active, this.#brief.value);
			submit.disabled = locked || !this.#brief.value.trim();
		};
		this.#brief.onkeydown = (event) => {
			if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.isComposing) {
				event.preventDefault();
				submit.click();
			}
		};
		return h(
			"div",
			{ class: "surface-proposal-form" },
			h("div", { class: "surface-proposal-prompt" }, h("b", null, t("Modify {title}", { title })), cancel),
			this.#brief,
			h(
				"div",
				{ class: "surface-proposal-actions" },
				action(
					"stop",
					t("Stop here"),
					() => {
						this.#confirmStop = true;
						this.#host.changed();
					},
					disabled,
				),
				submit,
			),
			h(
				"span",
				{ class: "surface-site-note" },
				closed ??
					(version
						? t("Only {letter} changes. The other versions stay open.", { letter: version.letter })
						: t("A new brief replaces these versions.")),
			),
		);
	}

	async #run(surface: SurfaceSummary, proposal: LayerProposal, action: Action, version?: LayerVersion): Promise<void> {
		const store = this.#host.store;
		const trial = store.state.layerTrial;
		if (
			this.#pending ||
			!this.#active ||
			!store.canStartSessions(surface) ||
			this.#host.canWrite?.() === false ||
			trial?.surfaceId !== surface.id ||
			trial.proposalId !== proposal.id
		)
			return;
		const key = this.#active;
		const source = proposal.source;
		const text = this.#brief.value.trim();
		if (action === "send" && (!text || this.#sent.has(proposal.id))) return;
		if (action === "choose" && (!version || reviewStatus(proposal, version) || !this.#host.previewReady(surface.id)))
			return;
		if (version && (trial.versionId !== version.id || isLayerUpdating(version.session))) return;
		this.#pending = action;
		this.#problem = undefined;
		this.#host.changed();
		let success = false;
		try {
			const workspace = await store.refreshWorkspace(surface.id);
			if (!workspace) return;
			const current = layerProposals(workspace).find((item) => item.id === proposal.id);
			const active = store.state.layerTrial;
			if (
				!current ||
				active?.surfaceId !== surface.id ||
				active.proposalId !== proposal.id ||
				active.versionId !== trial.versionId ||
				store.state.drawer ||
				this.#host.canWrite?.() === false ||
				proposalRevision(current) !== proposalRevision(proposal) ||
				(action === "choose" && !this.#host.previewReady(surface.id))
			) {
				this.#problem = t("The versions changed. Check the preview and try again.");
				return;
			}
			if (action === "choose" && version) {
				success =
					source.kind === "exploration"
						? await store.chooseVariant(source.exploration, version.session.id, version.session)
						: await store.chooseOption(version.session.id, version.id, version.session);
				if (success) await store.setLayerOn(surface.id, version.session.id, true);
			} else if (action === "send" && version) {
				const body = version.change ? `Re: [${version.title}]\n${text}` : text;
				success = await store.reply(version.session.id, body, [], version.change?.id, false);
			} else {
				if (action === "send") {
					const started = await store.startSession(surface.id, `Re: [${proposal.title}]\n${text}`);
					if (!started) return;
					store.askedFor(surface.id, started.id);
					this.#sent.add(proposal.id);
				}
				success =
					source.kind === "exploration"
						? await store.discardExploration(source.exploration)
						: await store.discardOptionGroup(source.sessionId, source.key);
				if (success) this.#sent.delete(proposal.id);
			}
		} finally {
			this.#pending = undefined;
			if (success) {
				this.#drafts.delete(key);
				if (this.#active === key || !this.#active) {
					this.#notice = undefined;
					this.#reviewing = undefined;
					this.#editing = false;
					this.#confirmStop = false;
					this.#brief.value = "";
					if (action !== "send" || !version) {
						store.tryLayerVersion(surface.id, action === "choose" ? proposal.parentId : undefined);
					}
				}
			} else if (this.#active === key) {
				this.#problem ??= store.state.error || t("The change did not go through. Try again.");
				if (action === "choose" && store.state.error) void store.refreshWorkspace(surface.id);
			}
			this.#host.changed();
		}
	}
}
