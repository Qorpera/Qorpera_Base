import type { CompanyController } from "./company.ts";

export function isOwnName(company: CompanyController, name: string): boolean {
	const own = company.store.get().team?.members.find((member) => member.userId === company.userId);
	return own !== undefined && name === (own.displayName?.trim() || own.email?.split("@")[0]);
}
