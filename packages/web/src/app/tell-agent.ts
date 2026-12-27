import type { WebMemberConnection, WebNativeSubscription } from "../cloud/native-subscription.ts";
import { claudeCanPay } from "../cloud/payer.ts";
import type { HostedStaffAgent } from "../cloud/types.ts";
import { appNoteLead, splitAppNote } from "../cloud/wall-reply.ts";
import { t } from "../ui/preferences.ts";
import type { CompanyController } from "./company.ts";
import type { QuotedText } from "./quotes.ts";

export type TellAccounts = Pick<WebNativeSubscription, "listConnections" | "selectSessionAccount" | "sessionClaude">;

export interface TellNote extends QuotedText {
	readonly header?: string;
}

export interface TellResult {
	readonly sent: boolean;
	readonly href: string;
	readonly held?: true;
}

export async function tellAgent(
	company: CompanyController,
	accounts: TellAccounts,
	agentId: string,
	note: TellNote,
	closed: () => boolean = () => company.signal.aborted,
): Promise<TellResult> {
	const profileId = company.profile.profileId;
	const cofounder = agentId === company.cofounderId();
	const href = cofounder ? `#/c/${profileId}` : `#/c/${profileId}/staff/${agentId}`;
	let sessionId: string;
	if (cofounder) {
		const opened = await company.openCofounderConversation();
		if (!opened.sessionId) throw new Error(opened.reason ?? t("The Co-Founder's thread can't be opened here."));
		sessionId = opened.sessionId;
	} else {
		const agent = company.staffById(agentId);
		if (agent?.employmentStatus !== "active") throw new Error(t("That agent is no longer at work."));
		sessionId = await company.openStaffConversation(agent);
	}
	const room = company.roomDrafts.room(sessionId);
	if (room) await room.refresh();
	if (closed()) return { sent: false, href };
	company.roomDrafts.follow(sessionId);
	const conversation = () => company.conversation(sessionId, false).get();
	const shared = () => room?.draft(company.userId)?.body ?? "";
	const before = conversation();
	const header = note.header;
	if (
		header !== undefined &&
		(before.answering !== undefined || splitAppNote(shared()) || before.sending || before.retrySend)
	)
		return { sent: false, href, held: true };
	const empty =
		(!room || room.usable()) &&
		!shared().trim() &&
		!(before.draft ?? "").trim() &&
		!before.attachments?.length &&
		before.answering === undefined &&
		!before.sending &&
		!before.retrySend;
	if (header !== undefined) company.conversation(sessionId, false).set({ answering: header });
	try {
		company.addToDraft(sessionId, note);
	} catch (error) {
		if (header !== undefined) company.setAnswering(sessionId, undefined);
		throw error;
	}
	const intended = conversation().draft ?? "";
	const shareable = (header === undefined ? "" : appNoteLead(header)) + intended;
	if (!empty || closed()) return { sent: false, href };
	await chooseThreadAccount(company, accounts, sessionId);
	const now = conversation();
	if (
		closed() ||
		now.draft !== intended ||
		now.attachments?.length ||
		now.answering !== header ||
		now.sending ||
		now.retrySend ||
		![shareable, ""].includes(shared())
	)
		return { sent: false, href };
	const sent = await company.sendNote(sessionId, intended);
	return { sent, href };
}

export async function chooseThreadAccount(
	company: CompanyController,
	accounts: TellAccounts,
	sessionId: string,
): Promise<void> {
	const conversation = company.conversation(sessionId, false).get();
	if (conversation.sending || conversation.retrySend) return;
	const signal = company.signal;
	let claudeReady = false;
	if (accounts.sessionClaude) {
		try {
			const claude = await accounts.sessionClaude(sessionId, signal);
			const now = company.conversation(sessionId, false).get();
			if (now.sending || now.retrySend) return;
			company.setSessionClaude(sessionId, claude);
			if (claude?.runs) return;
			claudeReady = claude !== undefined && claudeCanPay(claude);
		} catch {
			/* WHY: The database picks Claude by itself; without this read a ChatGPT login is chosen as before. */
		}
	}
	if (!accounts.selectSessionAccount) return;
	try {
		const connectionId = await accounts.selectSessionAccount(sessionId, signal);
		if (!connectionId && !claudeReady) return;
		const observed = await accounts.listConnections(signal);
		const now = company.conversation(sessionId, false).get();
		if (now.sending || now.retrySend) return;
		const signedOut = observed.connections.some(
			(connection) =>
				connection.connectionId === connectionId &&
				(connection as WebMemberConnection).loginStatus === "needs_sign_in",
		);
		company.setExecutionSponsor(sessionId, observed, claudeReady && signedOut ? undefined : connectionId);
	} catch {
		/* WHY: Sending or answering later surfaces any missing account error directly. */
	}
}

export function noteReceiver(
	company: CompanyController,
	owner: string | null,
): { readonly agent: HostedStaffAgent } | { readonly refused: string } {
	const state = company.store.get();
	if (state.accessLost || !state.team?.capabilities.write)
		return { refused: "The member may not send messages in this company" };
	const owning = owner === null ? undefined : company.staffById(owner);
	if (owning?.employmentStatus === "active") return { agent: owning };
	const cofounder = company.staffById(company.cofounderId());
	if (cofounder?.employmentStatus === "active") return { agent: cofounder };
	return {
		refused: "Nobody can take a note from this app: its owner is not at work, and the company has no Co-Founder",
	};
}
