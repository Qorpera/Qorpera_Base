import {
	type CompanyCodeRepositorySummary,
	isSurfaceDefaultBranch,
	isSurfaceRepositoryKey,
	isSurfaceRepositorySubpath,
	normalizeSurfaceRepositorySubpath,
} from "@qorpera/contracts";
import { h } from "../../ui/dom.ts";
import { t } from "../../ui/preferences.ts";

export const CUSTOM_REPO_VALUE = "__custom__";

export type RepoSourceValidation =
	| {
			readonly ok: true;
			readonly repositoryKey: string;
			readonly repositorySubpath: string | null;
			readonly defaultBranch: string;
	  }
	| { readonly ok: false; readonly message: string; readonly focusEl: HTMLElement };

export function populateRepoSelectOptions(
	select: HTMLSelectElement,
	repos: readonly CompanyCodeRepositorySummary[],
	currentRepo: string,
): { readonly custom: boolean; readonly defaultBranch?: string } {
	if (repos.length === 0) return { custom: true };
	const currentKey = currentRepo.trim().toLowerCase();
	const matched = repos.find((item) => item.repositoryKey.toLowerCase() === currentKey);
	select.replaceChildren(
		...repos.map((item) => {
			const label =
				item.sourceBranch && item.sourceBranch !== "main"
					? `${item.repositoryKey} (${item.sourceBranch})`
					: item.repositoryKey;
			return h("option", { value: item.repositoryKey }, label);
		}),
		h("option", { value: CUSTOM_REPO_VALUE }, t("Other repository…")),
	);
	if (matched) {
		select.value = matched.repositoryKey;
		return { custom: false };
	}
	if (currentKey) {
		select.value = CUSTOM_REPO_VALUE;
		return { custom: true };
	}
	const first = repos[0]!;
	select.value = first.repositoryKey;
	return { custom: false, defaultBranch: first.sourceBranch || undefined };
}

export function validateRepoSourceInput(input: {
	readonly repos: readonly CompanyCodeRepositorySummary[];
	readonly isCustom: boolean;
	readonly selectEl: HTMLSelectElement;
	readonly repoEl: HTMLInputElement;
	readonly subpathEl: HTMLInputElement;
	readonly branchEl: HTMLInputElement;
}): RepoSourceValidation {
	const rawRepo = input.repos.length > 0 && !input.isCustom ? input.selectEl.value : input.repoEl.value.trim();
	const repoKey = rawRepo.toLowerCase();
	if (!isSurfaceRepositoryKey(repoKey)) {
		return {
			ok: false,
			message: t("Enter a repository like owner/name."),
			focusEl: input.isCustom || input.repos.length === 0 ? input.repoEl : input.selectEl,
		};
	}
	const rawSubpath = input.subpathEl.value.trim();
	const normalizedSubpath = normalizeSurfaceRepositorySubpath(rawSubpath);
	if (rawSubpath && normalizedSubpath !== null && !isSurfaceRepositorySubpath(normalizedSubpath)) {
		return {
			ok: false,
			message: t("Use a relative subfolder like packages/web."),
			focusEl: input.subpathEl,
		};
	}
	const branch = input.branchEl.value.trim() || "main";
	if (!isSurfaceDefaultBranch(branch)) {
		return {
			ok: false,
			message: t("Enter a valid branch name."),
			focusEl: input.branchEl,
		};
	}
	return {
		ok: true,
		repositoryKey: repoKey,
		repositorySubpath: normalizedSubpath,
		defaultBranch: branch,
	};
}

export interface CodeSourceFields {
	readonly el: HTMLElement;
	readonly loadRepositories: () => void;
	readonly read: () => RepoSourceValidation;
}

export function createCodeSourceFields(
	listRepositories: (signal?: AbortSignal) => Promise<readonly CompanyCodeRepositorySummary[]>,
	initial?: {
		readonly repositoryKey?: string | null;
		readonly repositorySubpath?: string | null;
		readonly defaultBranch?: string | null;
	},
	signal?: AbortSignal,
): CodeSourceFields {
	const initialRepo = initial?.repositoryKey?.trim() ?? "";
	let repos: readonly CompanyCodeRepositorySummary[] = [];
	let loaded = false;
	let loading = false;
	let loadFailed = false;
	let branchEdited = Boolean(initial?.defaultBranch && initial.defaultBranch !== "main");
	const repoSelect = h("select", {
		class: "surface-sheet-select surface-source-select",
		"aria-label": t("Repository"),
	});
	const repoInput = h("input", {
		type: "text",
		class: "surface-create-input",
		value: initialRepo,
		placeholder: t("owner/repository"),
		"aria-label": t("Repository key"),
		autocomplete: "off",
		autocapitalize: "none",
		spellcheck: "false",
	});
	const subpathInput = h("input", {
		type: "text",
		class: "surface-create-input",
		value: initial?.repositorySubpath ?? "",
		placeholder: t("e.g. packages/web"),
		"aria-label": t("Subfolder (optional)"),
		autocomplete: "off",
		autocapitalize: "none",
		spellcheck: "false",
	});
	const branchInput = h("input", {
		type: "text",
		class: "surface-create-input",
		value: initial?.defaultBranch?.trim() || "main",
		placeholder: t("e.g. main"),
		"aria-label": t("Upstream branch"),
		autocomplete: "off",
		autocapitalize: "none",
		spellcheck: "false",
	});
	branchInput.addEventListener("input", () => {
		branchEdited = true;
	});
	const retryButton = h("button", { type: "button", class: "btn btn-small surface-source-retry" }, t("Retry"));
	const retryRow = h(
		"div",
		{ class: "surface-source-error", role: "status", hidden: true },
		h("span", null, t("That didn't work. Try again.")),
		retryButton,
	);
	const customRow = h(
		"label",
		{ class: "surface-create-field surface-source-custom" },
		h("span", null, t("Repository key")),
		repoInput,
	);
	const selectRow = h(
		"label",
		{ class: "surface-create-field", hidden: true },
		h("span", null, t("Repository")),
		repoSelect,
	);
	const syncSelectVisibility = () => {
		const hasRepos = repos.length > 0;
		selectRow.hidden = !hasRepos;
		customRow.hidden = hasRepos && repoSelect.value !== CUSTOM_REPO_VALUE;
		retryRow.hidden = !loadFailed || hasRepos;
		retryButton.disabled = loading;
	};
	const populateRepos = (list: readonly CompanyCodeRepositorySummary[]) => {
		repos = list;
		const { defaultBranch } = populateRepoSelectOptions(repoSelect, list, repoInput.value);
		if (!branchEdited && defaultBranch) branchInput.value = defaultBranch;
		syncSelectVisibility();
	};
	repoSelect.addEventListener("change", () => {
		syncSelectVisibility();
		if (repoSelect.value === CUSTOM_REPO_VALUE) {
			repoInput.focus();
			return;
		}
		const picked = repos.find((item) => item.repositoryKey === repoSelect.value);
		if (picked && !branchEdited && picked.sourceBranch) {
			branchInput.value = picked.sourceBranch;
		}
	});
	const loadRepositories = () => {
		if (loaded || loading || signal?.aborted) return;
		loading = true;
		loadFailed = false;
		syncSelectVisibility();
		void listRepositories(signal)
			.then((list) => {
				if (signal?.aborted) return;
				loaded = true;
				loadFailed = false;
				populateRepos(list);
			})
			.catch(() => {
				if (signal?.aborted) return;
				loadFailed = true;
				syncSelectVisibility();
			})
			.finally(() => {
				loading = false;
				syncSelectVisibility();
			});
	};
	retryButton.addEventListener("click", () => loadRepositories());
	syncSelectVisibility();
	const el = h(
		"div",
		{ class: "surface-source-fields" },
		selectRow,
		retryRow,
		customRow,
		h(
			"div",
			{ class: "surface-source-row" },
			h("label", { class: "surface-create-field" }, h("span", null, t("Subfolder (optional)")), subpathInput),
			h("label", { class: "surface-create-field" }, h("span", null, t("Upstream branch")), branchInput),
		),
	);
	return {
		el,
		loadRepositories,
		read: () =>
			validateRepoSourceInput({
				repos,
				isCustom: repos.length === 0 || repoSelect.value === CUSTOM_REPO_VALUE,
				selectEl: repoSelect,
				repoEl: repoInput,
				subpathEl: subpathInput,
				branchEl: branchInput,
			}),
	};
}
