import type { CompanyController } from "../company.ts";
import { everybodyOf } from "../everybody.ts";
import { isOwnName } from "../own-name.ts";
import { EverybodyDialog } from "./everybody-dialog.ts";

export function openEverybody(company: CompanyController): void {
	const everybody = everybodyOf(company);
	if (everybody) new EverybodyDialog({ everybody, mine: (name) => isOwnName(company, name) }).open();
}
