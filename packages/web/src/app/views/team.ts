import type { CloudApi } from "../../cloud/api.ts";
import { describeError } from "../../cloud/client.ts";
import type { HostedFriend, HostedProfileRole } from "../../cloud/types.ts";
import { companyDisplayName, companyInSentence } from "../../ui/company-name.ts";
import { button, confirmDialog, h, notice, personAvatar, replace } from "../../ui/dom.ts";
import { preserveFormDrafts } from "../../ui/forms.ts";
import { t } from "../../ui/preferences.ts";
import { listSkeleton } from "../../ui/skeleton.ts";
import type { CompanyController } from "../company.ts";
import { copyInviteLink, mailFailed } from "./invite-sheet.ts";
import { renderWorksFor, worksForCount } from "./works-for.ts";

const ROLES: HostedProfileRole[] = ["viewer", "contributor", "admin", "owner"];

const confirming = new WeakSet<CompanyController>();

const worksForHosts = new WeakMap<HTMLElement, HTMLElement>();

interface InvitePickerParts {
	readonly details: HTMLDetailsElement;
	readonly search: HTMLInputElement;
	readonly invitee: HTMLInputElement;
	readonly role: HTMLSelectElement;
	readonly submit: HTMLButtonElement;
	readonly results: HTMLElement;
	roleKey: string;
	choices: HostedFriend[] | undefined;
	onSubmit: () => void;
	onAddFriend: () => void;
	drawFriends: () => void;
}

interface TeamParts {
	readonly owner: string;
	readonly section: HTMLElement;
	readonly headingSlot: HTMLElement;
	readonly noticesSlot: HTMLElement;
	readonly bodySlot: HTMLElement;
	readonly peopleSlot: HTMLElement;
	readonly inviteSlot: HTMLElement;
	readonly worksForSection: HTMLElement;
	readonly inlineExitSlot: HTMLElement;
	picker: InvitePickerParts | undefined;
}

const teamHosts = new WeakMap<HTMLElement, TeamParts>();

async function agentsWorkingFor(company: CompanyController): Promise<number> {
	const read = company
		.worksFor()
		.read()
		.then((works) => works.agents.filter((agent) => agent.userId === company.userId).length)
		.catch(() => worksForCount(company) ?? 0);
	const slow = new Promise<number>((resolve) => setTimeout(() => resolve(worksForCount(company) ?? 0), 2000));
	return Promise.race([read, slow]);
}

export type TeamFeedback = { message?: string; error?: string; exitError?: string };

export function roleLabel(role: HostedProfileRole): string {
	switch (role) {
		case "owner":
			return t("founder");
		case "admin":
			return t("admin");
		case "contributor":
			return t("contributor");
		case "viewer":
			return t("spectator");
		default:
			return role;
	}
}

function createInvitePicker(): InvitePickerParts {
	const invitee = h("input", {
		type: "email",
		placeholder: t("Friend’s email"),
		"aria-label": t("Friend’s email"),
		required: true,
		"data-draft": "invite-email",
	});
	const search = h("input", {
		type: "search",
		placeholder: t("Search friends"),
		"aria-label": t("Search friends to invite"),
		"data-draft": "invite-search",
	});
	const results = h("div", { class: "invite-results", "aria-label": t("Friends to invite") });
	const role = h("select", { "aria-label": t("Invitation role"), "data-draft": "invite-role" });
	const submit = h("button", { type: "submit", class: "btn" }, t("Invite"));
	const parts: InvitePickerParts = {
		details: h(
			"details",
			{ class: "company-invite" },
			h(
				"summary",
				null,
				h("span", { class: "person-avatar invite-plus", "aria-hidden": "true" }, "+"),
				h(
					"span",
					{ class: "settings-copy" },
					h("strong", null, t("Invite a friend")),
					h("small", null, t("Pick from your friends or add someone first")),
				),
			),
		),
		search,
		invitee,
		role,
		submit,
		results,
		roleKey: "",
		choices: undefined,
		onSubmit: () => {},
		onAddFriend: () => {},
		drawFriends: () => {},
	};
	parts.drawFriends = () => {
		const query = search.value.trim().toLowerCase();
		const matching = parts.choices?.filter((friend) =>
			`${friend.displayName} ${friend.email}`.toLowerCase().includes(query),
		);
		replace(
			results,
			...(matching ?? []).map((friend) =>
				h(
					"button",
					{
						type: "button",
						class: "invite-friend",
						onclick: () => {
							invitee.value = friend.email;
							invitee.focus();
						},
					},
					personAvatar(friend.displayName, friend.userId),
					h(
						"span",
						{ class: "settings-copy" },
						h("strong", null, friend.displayName),
						h("small", null, friend.email),
					),
				),
			),
			!matching?.length
				? h(
						"p",
						{ class: "muted small" },
						parts.choices
							? t("No matching friends.")
							: t("Your friends could not be loaded. Enter an existing friend’s email below."),
					)
				: null,
		);
	};
	search.oninput = () => parts.drawFriends();
	parts.details.append(
		h(
			"div",
			{ class: "invite-picker" },
			search,
			results,
			h(
				"form",
				{
					class: "row",
					onsubmit: (event: Event) => {
						event.preventDefault();
						parts.onSubmit();
					},
				},
				invitee,
				role,
				submit,
			),
			h("button", { type: "button", class: "link-button", onclick: () => parts.onAddFriend() }, t("Add a friend")),
		),
	);
	return parts;
}

export function renderTeam(
	api: CloudApi,
	company: CompanyController,
	container: HTMLElement,
	feedback: TeamFeedback,
	setFeedback: (next: TeamFeedback) => void,
	options: {
		friends?: HostedFriend[];
		signal?: AbortSignal;
		embedded?: boolean;
		onCompanyRemoved: (profileId: string) => void;
		addFriend: () => void;
		exit?: HTMLElement;
		openSubscriptions?: () => void;
	},
): void {
	const state = company.store.get();
	const team = state.team;
	const profile = company.profile;
	const owner = `team:${profile.profileId}:${company.userId}`;
	const existing = teamHosts.get(container);
	const reuse = existing !== undefined && existing.owner === owner && existing.section.parentElement === container;
	const restore = reuse ? undefined : preserveFormDrafts(container, owner);
	const openDetails = reuse
		? undefined
		: [...container.querySelectorAll("details[open]")].map(
				(details) => details.querySelector("summary")?.textContent,
			);
	let worksFor = worksForHosts.get(container);
	if (!worksFor) {
		worksFor = h("div");
		worksForHosts.set(container, worksFor);
	}
	let parts: TeamParts;
	if (reuse) {
		parts = existing;
	} else {
		const headingSlot = h("div");
		const noticesSlot = h("div");
		const bodySlot = h("div");
		const peopleSlot = h("div");
		const inviteSlot = h("div");
		const worksForSection = h(
			"section",
			{ class: "settings-group team-works-for" },
			h("h2", null, t("Who agents work for")),
			worksFor,
		);
		const inlineExitSlot = h("div");
		const section = h(
			"section",
			{ class: "page team", "data-form-owner": owner },
			headingSlot,
			noticesSlot,
			bodySlot,
			inlineExitSlot,
		);
		parts = {
			owner,
			section,
			headingSlot,
			noticesSlot,
			bodySlot,
			peopleSlot,
			inviteSlot,
			worksForSection,
			inlineExitSlot,
			picker: undefined,
		};
		teamHosts.set(container, parts);
	}
	const route = location.hash;
	const current = () => !company.signal.aborted && !options.signal?.aborted && location.hash === route;
	const confirm = async (message: string, label: string, danger?: boolean, typeName?: string): Promise<boolean> => {
		const dialog = new AbortController();
		const stop = () => dialog.abort();
		if (company.signal.aborted || options.signal?.aborted) dialog.abort();
		else {
			company.signal.addEventListener("abort", stop, { once: true });
			options.signal?.addEventListener("abort", stop, { once: true });
		}
		try {
			return await confirmDialog(message, label, danger, typeName, dialog.signal);
		} finally {
			company.signal.removeEventListener("abort", stop);
			options.signal?.removeEventListener("abort", stop);
		}
	};
	const run = async (action: () => Promise<unknown>, message?: string | (() => string)) => {
		if (!current()) return;
		try {
			await action();
			if (!current()) return;
			await company.refreshTeam();
			if (current()) setFeedback({ message: typeof message === "function" ? message() : message });
		} catch (error) {
			if (current()) setFeedback({ error: describeError(error) });
		}
	};
	replace(parts.headingSlot, options.embedded ? null : h("h1", null, t("Team")));
	replace(
		parts.noticesSlot,
		feedback.error ? notice("danger", feedback.error) : null,
		feedback.message ? notice("ok", feedback.message) : null,
		state.error && !state.accessLost
			? notice(
					"danger",
					state.error,
					button(
						t("Retry company"),
						() => {
							if (current() && !company.store.get().loading) void company.refreshAll();
						},
						{ disabled: state.loading },
					),
				)
			: null,
	);
	let exit: HTMLButtonElement | null = null;
	let exitHint: string | null = null;
	if (!team) {
		replace(
			parts.bodySlot,
			state.accessLost
				? notice("danger", t("Your access to this company was revoked."))
				: !state.error
					? listSkeleton(t("Loading team"))
					: null,
		);
	} else {
		const people = h("div", { class: "company-people", "aria-label": t("Company members") });
		const founder = team.role === "owner";
		const assignable = ROLES.filter((role) =>
			role === "owner" ? team.capabilities.manageFounders === true : role !== "admin" || founder,
		);
		for (const member of team.members) {
			const editable =
				team.capabilities.manageMembers &&
				member.role !== "owner" &&
				(team.role === "owner" || member.role !== "admin") &&
				member.userId !== company.userId;
			const select = h(
				"select",
				{ "aria-label": t("Role for {name}", { name: member.displayName }), disabled: !editable },
				...assignable.map((role) => h("option", { value: role, selected: role === member.role }, roleLabel(role))),
			);
			select.onchange = () =>
				void (async () => {
					const role = select.value as HostedProfileRole;
					if (
						role === "owner" &&
						!(await confirm(
							t("Make {name} a founder? Founders can only step down or leave on their own.", {
								name: member.displayName,
							}),
							t("Make founder"),
							false,
							undefined,
						))
					) {
						select.value = member.role;
						return;
					}
					select.disabled = true;
					await run(
						() => api.updateMemberRole(profile.profileId, member.userId, role),
						t("{name} is now {role}.", { name: member.displayName, role: roleLabel(role) }),
					);
				})();
			people.append(
				h(
					"div",
					{ class: "company-person", title: `${member.email} · ${roleLabel(member.role)}` },
					personAvatar(member.displayName, member.userId),
					h(
						"div",
						{ class: "settings-copy" },
						h("strong", null, member.displayName),
						h(
							"small",
							null,
							member.role === "owner" ? t("Founder") : member.role === "viewer" ? t("Spectator") : t("Building"),
						),
					),
					member.userId === company.userId && member.role === "owner" && team.capabilities.leave === true
						? h(
								"div",
								{ class: "person-actions" },
								button(
									t("Step down"),
									() =>
										void (async () => {
											if (
												await confirm(
													t("Step down as founder of {company}? You stay as an admin.", {
														company: companyInSentence(profile.profileName),
													}),
													t("Step down"),
													true,
													undefined,
												)
											)
												await run(
													() => api.updateMemberRole(profile.profileId, member.userId, "admin"),
													t("You stepped down as founder."),
												);
										})(),
									{ small: true },
								),
							)
						: null,
					editable
						? h(
								"div",
								{ class: "person-actions" },
								select,
								button(
									t("Remove"),
									() =>
										void (async () => {
											if (
												await confirm(
													t("Remove {name} from {company}?", {
														name: member.displayName,
														company: companyInSentence(profile.profileName),
													}),
													t("Remove"),
													true,
													undefined,
												)
											)
												await run(
													() => api.removeMember(profile.profileId, member.userId),
													t("{name} was removed.", { name: member.displayName }),
												);
										})(),
									{ small: true, danger: true },
								),
							)
						: null,
				),
			);
		}
		for (const invitation of team.invitations) {
			people.append(
				h(
					"div",
					{ class: "company-person", title: invitation.delivery?.lastError ?? roleLabel(invitation.role) },
					personAvatar(invitation.email, invitation.email),
					h(
						"div",
						{ class: "settings-copy" },
						h("strong", null, invitation.email),
						h("small", null, mailFailed(invitation) ? t("Invited · email failed") : t("Invited")),
					),
					team.capabilities.manageMembers
						? h(
								"div",
								{ class: "person-actions" },
								mailFailed(invitation)
									? button(
											t("Copy link"),
											() =>
												void copyInviteLink(invitation.email).then((said) => {
													if (current()) setFeedback({ message: said });
												}),
											{ small: true },
										)
									: null,
								mailFailed(invitation)
									? button(
											t("Retry email"),
											() => {
												let queued = true;
												void run(
													async () => {
														queued = await api.retryInvitationDelivery(profile.profileId, invitation.id);
													},
													() => (queued ? t("Delivery retry queued.") : t("The email did not go out.")),
												);
											},
											{ small: true },
										)
									: null,
								button(
									t("Cancel"),
									() =>
										void run(
											() => api.cancelInvitation(profile.profileId, invitation.id),
											t("Invitation cancelled."),
										),
									{ small: true },
								),
							)
						: null,
				),
			);
		}
		replace(parts.peopleSlot, people);
		if (team.capabilities.manageMembers) {
			const picker = parts.picker ?? createInvitePicker();
			parts.picker = picker;
			picker.choices = options.friends?.filter(
				(friend) =>
					friend.status === "accepted" &&
					!team.members.some((member) => member.userId === friend.userId) &&
					!team.invitations.some((invitation) => invitation.email.toLowerCase() === friend.email.toLowerCase()),
			);
			const inviteRoles = ROLES.filter((value) => value !== "owner" && (value !== "admin" || team.role === "owner"));
			const roleKey = inviteRoles.join(",");
			if (picker.roleKey !== roleKey) {
				const previousRole = picker.role.value;
				replace(
					picker.role,
					...inviteRoles.map((value) =>
						h("option", { value, selected: value === "contributor" }, roleLabel(value)),
					),
				);
				if (previousRole && inviteRoles.includes(previousRole as HostedProfileRole))
					picker.role.value = previousRole;
				else picker.role.value = "contributor";
				picker.roleKey = roleKey;
			}
			picker.submit.disabled = false;
			picker.onAddFriend = options.addFriend;
			picker.onSubmit = () => {
				if (!picker.invitee.value || picker.submit.disabled) return;
				picker.submit.disabled = true;
				void run(
					() =>
						api.inviteMember(
							profile.profileId,
							picker.invitee.value,
							picker.role.value as Exclude<HostedProfileRole, "owner">,
						),
					t("Invitation created."),
				);
			};
			if (picker.details.parentElement !== parts.inviteSlot) replace(parts.inviteSlot, picker.details);
		} else {
			parts.picker = undefined;
			replace(parts.inviteSlot);
		}
		renderWorksFor(
			worksFor,
			company,
			options.openSubscriptions ? { openSubscriptions: options.openSubscriptions } : {},
		);
		if (parts.worksForSection.firstElementChild)
			parts.worksForSection.firstElementChild.textContent = t("Who agents work for");
		if (parts.peopleSlot.parentElement !== parts.bodySlot)
			replace(parts.bodySlot, parts.peopleSlot, parts.inviteSlot, parts.worksForSection);
		const deleting = team.capabilities.deleteCompany ?? team.role === "owner";
		const canLeave = deleting || (team.capabilities.leave ?? team.role !== "owner");
		if (!canLeave)
			exitHint = team.members.some((member) => member.role === "owner" && member.userId !== company.userId)
				? t("Company setup must finish before you can leave.")
				: t("Make someone else a founder before you leave.");
		exit = button(
			deleting ? t("Delete company") : t("Leave company"),
			() =>
				void (async () => {
					if (confirming.has(company)) return;
					confirming.add(company);
					let carried = 0;
					try {
						carried = deleting ? 0 : await agentsWorkingFor(company);
					} finally {
						confirming.delete(company);
					}
					if (!current()) return;
					const confirmed = await confirm(
						deleting
							? t("Delete {company}? Type the company name to confirm.", {
									company: companyInSentence(profile.profileName),
								})
							: carried
								? t(
										"Leave {company}? You lose access until someone invites you again. {n} agents work for you: they go to the open pile, where another member can take them. To hand them over first, move them under Who agents work for.",
										{ company: companyInSentence(profile.profileName), n: String(carried) },
									)
								: t("Leave {company}? You lose access until someone invites you again.", {
										company: companyInSentence(profile.profileName),
									}),
						deleting ? t("Delete company") : t("Leave"),
						true,
						deleting ? companyDisplayName(profile.profileName) : undefined,
					);
					if (!confirmed || !current()) return;
					try {
						if (deleting) await api.deleteProfile(profile.profileId);
						else await api.leaveProfile(profile.profileId);
						options.onCompanyRemoved(profile.profileId);
					} catch (error) {
						if (current()) setFeedback({ exitError: describeError(error) });
					}
				})(),
			{
				danger: true,
				disabled: !canLeave,
				...(exitHint ? { title: exitHint } : {}),
			},
		);
		exit.classList.add("company-exit");
	}
	const previousExit = (options.exit ?? container).querySelector(".company-exit");
	const exitFocused = previousExit !== null && previousExit === document.activeElement;
	const exitError = feedback.exitError
		? notice("danger", feedback.exitError)
		: exitHint
			? notice("neutral", exitHint)
			: null;
	if (options.exit) {
		replace(options.exit, exit, exitError);
		replace(parts.inlineExitSlot);
	} else {
		replace(parts.inlineExitSlot, exit, exitError);
	}
	if (!reuse) {
		replace(container, parts.section);
		if (openDetails) {
			for (const details of container.querySelectorAll("details"))
				details.open = openDetails.includes(details.querySelector("summary")?.textContent);
		}
		restore?.();
	}
	parts.picker?.drawFriends();
	if (exitFocused) exit?.focus({ preventScroll: true });
}
