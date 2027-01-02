import { t } from "../ui/preferences.ts";
import type { CompanyController } from "./company.ts";

export function isOwnName(company: CompanyController, name: string): boolean {
	const own = company.store.get().team?.members.find((member) => member.userId === company.userId);
	return own !== undefined && name === (own.displayName?.trim() || own.email?.split("@")[0]);
}

// WHY: "You" alone is a label, which Danish says as "Dig". The one who does something is "Du", so it needs words of its own.
export function youWhoDid(): string {
	return t("You{did}", { did: "" });
}
