import { AGENTS } from "./agents.ts";
import { COMPANY } from "./company.ts";
import { COMPANY_HOME } from "./company-home.ts";
import { CONVERSATION } from "./conversation.ts";
import { FOUNDING } from "./founding.ts";
import { LETTERS } from "./letters.ts";
import { SETTINGS } from "./settings.ts";
import { SHARED } from "./shared.ts";
import { STORAGE } from "./storage.ts";
import { SURFACES } from "./surfaces.ts";
import { THREADS } from "./threads.ts";
import { WORKSPACE } from "./workspace.ts";

/** Every area's Danish text, by area, for the checks in test/translations.test.ts. */
export const DANISH_PARTS = {
	SHARED,
	SETTINGS,
	STORAGE,
	CONVERSATION,
	WORKSPACE,
	AGENTS,
	COMPANY,
	COMPANY_HOME,
	FOUNDING,
	SURFACES,
	LETTERS,
	THREADS,
} as const;

export const DANISH: Readonly<Record<string, string>> = Object.assign({}, ...Object.values(DANISH_PARTS));
