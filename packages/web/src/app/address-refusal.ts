import { CloudRpcError } from "../cloud/client.ts";
import { phrase, t } from "../ui/preferences.ts";

export const REFUSALS: Readonly<Record<string, string>> = {
	PUBLIC_SITES_DISABLED: phrase("Sites cannot go live for everyone yet."),
	SITE_CONTAINS_CREDENTIAL_INPUTS: phrase(
		"Static sites on Qorpera's default address cannot include sign-in or password fields. Connect a verified custom domain or deploy as a server app first.",
	),
	CUSTOM_DOMAINS_DISABLED: phrase("Your own domain cannot be added yet."),
	SITE_DOMAIN_LIMIT_REACHED: phrase("A site can have five domains at most."),
	DOMAIN_INVALID: phrase("That does not look like a domain."),
	DOMAIN_NOT_VERIFIED: phrase("The domain does not point here yet."),
	SITE_TAKEN_DOWN: phrase("Qorpera took this site down, so this cannot change now."),
	SITE_SLUG_INVALID: phrase("Use 3–48 lowercase letters, numbers, and single hyphens."),
	SITE_SLUG_TAKEN: phrase("That address is already taken."),
	SITE_KIND_UNSUPPORTED: phrase("This address cannot be changed here."),
	SITE_OFFLINE_MESSAGE_INVALID: phrase("Write a short message for visitors."),
};
export const MANAGERS_ONLY = phrase("Only founders and admins can change this.");

export function addressRefusal(error: unknown, fallback: string): string {
	if (!(error instanceof CloudRpcError)) return t(fallback);
	const known = REFUSALS[error.message.trim()];
	if (known) return t(known);
	if (error.code === "23505") return t("That domain is already used by another site.");
	if (error.code === "42501") return t(MANAGERS_ONLY);
	return t(fallback);
}
