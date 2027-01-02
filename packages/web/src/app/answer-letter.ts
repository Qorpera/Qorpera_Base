import { type Cloud, CloudRpcError, connectionLost, describeError } from "../cloud/client.ts";
import {
	answerFailedLetter,
	type Letter,
	type LetterRetry,
	sawLettersOfOthers,
	sendLetterCorrected,
} from "../cloud/letters.ts";
import { t } from "../ui/preferences.ts";
import { type CompanyController, needsModelAccount } from "./company.ts";
import { CompanyMail } from "./company-mail.ts";

export async function answerLetter(
	cloud: Cloud,
	company: CompanyController,
	{ letterId, answerIn, others }: Letter,
	yes: boolean,
	words?: string,
): Promise<string | undefined> {
	const mail = CompanyMail.of(company);
	if (!mail || !answerIn) return t("It can not be answered here just now. Open its card instead.");
	const [newest] = others;
	// WHY: whoever says yes has these in front of them, and if this note is lost the yes is only asked for once more.
	if (yes && newest) await sawLettersOfOthers(cloud, letterId, newest.at).catch(() => undefined);
	const answer = await mail.answer(undefined, answerIn, letterId, yes ? "allow_once" : "deny", words);
	return answer?.answered ? undefined : (answer?.error ?? t("The answer did not go through. Try again shortly."));
}

export async function correctLetter(
	cloud: Cloud,
	{ letterId }: Letter,
	sendId: string,
	subject: string,
	text: string,
): Promise<string | undefined> {
	try {
		await sendLetterCorrected(cloud, letterId, sendId, subject, text);
		return undefined;
	} catch (error) {
		if (connectionLost(error) || needsModelAccount(error)) return describeError(error);
		if (error instanceof CloudRpcError && error.code === "55000")
			return t("Somebody has answered it meanwhile. Your words still stand here.");
		if (error instanceof CloudRpcError && error.code === "54000")
			return t("The company has sent as many letters as it may for now. Your words still stand here.");
		return t("It was not sent. Your words still stand here. Try again shortly.");
	}
}

export async function retryLetter(
	cloud: Cloud,
	{ letterId }: Letter,
	sendId: string,
	retry: LetterRetry,
): Promise<string | undefined> {
	try {
		await answerFailedLetter(cloud, letterId, sendId, retry);
		return undefined;
	} catch (error) {
		if (connectionLost(error)) return describeError(error);
		if (error instanceof CloudRpcError && error.code === "55000" && error.details === "ask")
			return t("It may have reached them. Look at it once more before you send it.");
		if (error instanceof CloudRpcError && error.code === "0A000")
			return t("The mailbox is paused or removed, so nothing goes out from it.");
		if (error instanceof CloudRpcError && error.code === "55000") return t("It no longer waits.");
		if (error instanceof CloudRpcError && error.code === "54000")
			return t("The company has sent as many letters as it may for now.");
		return t("It did not work. Try again shortly.");
	}
}
