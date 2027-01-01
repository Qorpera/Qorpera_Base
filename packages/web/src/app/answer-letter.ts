import type { Letter } from "../cloud/letters.ts";
import { t } from "../ui/preferences.ts";
import type { CompanyController } from "./company.ts";
import { CompanyMail } from "./company-mail.ts";

export async function answerLetter(
	company: CompanyController,
	{ letterId, answerIn }: Letter,
	yes: boolean,
): Promise<string | undefined> {
	const mail = CompanyMail.of(company);
	if (!mail || !answerIn) return t("It can not be answered here just now. Open its card instead.");
	const answer = await mail.answer(undefined, answerIn, letterId, yes ? "allow_once" : "deny");
	return answer?.answered ? undefined : (answer?.error ?? t("The answer did not go through. Try again shortly."));
}
