import { appLinkName, appPath } from "@qorpera/cloud-client/interface-apps";
import { isInterfaceName } from "@qorpera/cloud-client/interfaces";
import { CloudRpcError } from "../cloud/client.ts";
import type { EmailDraftAction, EmailDraftContent, EmailDraftEditor, EmailDraftState } from "../cloud/email-drafts.ts";
import type { InteractionOutcome, InteractionRequest } from "../cloud/interactions.ts";
import { questionOptions } from "../cloud/interactions.ts";
import type { WebNativeSubscription } from "../cloud/native-subscription.ts";
import {
	asOpenCards,
	type OpenApproval,
	type OpenCard,
	type OpenDecision,
	type OpenDraft,
} from "../cloud/open-decisions.ts";
import type { OpenQuestion } from "../cloud/open-questions.ts";
import { claudeCanPay } from "../cloud/payer.ts";
import type { ActionReviewAnswer } from "../cloud/review-rules.ts";
import { selectSessionExecutionSponsor } from "../cloud/session-input.ts";
import type { JsonValue } from "../cloud/types.ts";
import type { MailAddressCalls } from "../ui/mail-address.ts";
import type { CompanyController, ConversationState } from "./company.ts";
import { deepEqual } from "./deep-equal.ts";
import { Store, throttle } from "./state.ts";
import { chooseThreadAccount } from "./tell-agent.ts";

export function questionApps(request: InteractionRequest): ReadonlySet<string> {
	const apps = new Set<string>();
	if (request.surface !== "question") return apps;
	for (const option of questionOptions(request)) {
		if (!option.preview) continue;
		const named = /^app:(.+)$/.exec(option.preview)?.[1];
		if (named !== undefined) {
			if (isInterfaceName(named)) apps.add(named);
			continue;
		}
		const inside = appPath(option.preview);
		if (inside) apps.add(inside.name);
	}
	for (const match of (request.body ?? "").matchAll(/\]\(\s*<?([^\s)>]+)>?\s*\)/g)) {
		const name = appLinkName(match[1] ?? "");
		if (name !== undefined) apps.add(name);
	}
	return apps;
}

export interface OpenQuestionsState {
	readonly questions: readonly OpenQuestion[];
	readonly decisions: readonly OpenDecision[];
	readonly read: boolean;
	readonly unavailable: boolean;
	readonly hasLogin?: boolean;
	readonly threadAnswers?: Readonly<Record<string, boolean>>;
	readonly canChooseMailAddress?: boolean;
}

function unsettled(editor: EmailDraftEditor): boolean {
	const status = editor.state?.status;
	return (
		(editor.busy !== undefined && editor.busy !== "load") ||
		editor.unconfirmedAction !== undefined ||
		status === "sending" ||
		status === "unconfirmed" ||
		((status === "sent" || status === "discarded") && editor.state?.notificationPending === true)
	);
}

export type QuestionAccounts = Pick<
	WebNativeSubscription,
	"listConnections" | "selectSessionAccount" | "sessionClaude"
>;

const HINT_MS = 4_000;
const HEARTBEAT_MS = 30_000;
const LOGIN_MISSING_AGAIN_MS = 10_000;
const LOGIN_AGAIN_MS = 300_000;
export const ANSWERED_HOLD_MS = 2_200;

export class OpenQuestions {
	readonly store: Store<OpenQuestionsState>;
	readonly #company: CompanyController;
	readonly #accounts: QuestionAccounts;
	readonly #answered = new Set<string>();
	#watchers = 0;
	#paused = false;
	#stopWatching: (() => void) | undefined;
	#reads = 0;
	#source: "company" | "member" | "questions" = "company";
	#applied = 0;
	#loginReading = false;
	#loginReadAt: number | undefined;
	#threadsReadAt: number | undefined;
	#claudeOffered = false;
	readonly #onTheirWay = new Set<string>();
	readonly #drafts = new Map<string, OpenDraft>();
	readonly #myVotes = new Map<
		string,
		{ choice?: string; note?: string; at: string; calls: number; sent: Promise<void>; settledAt?: number }
	>();
	#reading: Promise<void> | undefined;
	#again = false;
	readonly #readSoon = throttle(() => {
		if (this.#watchers > 0 && !this.#paused) void this.refresh();
	}, HINT_MS);

	constructor(company: CompanyController, accounts: QuestionAccounts) {
		this.#company = company;
		this.#accounts = accounts;
		this.store = new Store<OpenQuestionsState>({
			questions: [],
			decisions: [],
			read: false,
			unavailable: false,
			canChooseMailAddress: company.canChooseMailAddress(),
		});
	}

	pause(): void {
		if (this.#paused) return;
		this.#paused = true;
		this.#readSoon.reset();
		this.#stopWatching?.();
		this.#stopWatching = undefined;
	}

	resume(): void {
		if (!this.#paused) return;
		this.#paused = false;
		if (this.#watchers > 0 && !this.#stopWatching) this.#start();
	}

	watch(): () => void {
		this.#watchers++;
		if (this.#watchers === 1 && !this.#paused) this.#start();
		let stopped = false;
		return () => {
			if (stopped) return;
			stopped = true;
			if (--this.#watchers === 0) {
				this.#readSoon.cancel();
				this.#stopWatching?.();
				this.#stopWatching = undefined;
			}
		};
	}

	refresh(): Promise<void> {
		if (this.store.get().unavailable || this.#company.signal.aborted || this.#paused) return Promise.resolve();
		if (this.#reading) {
			this.#again = true;
			return this.#reading;
		}
		const version = ++this.#reads;
		this.#reading = this.#list()
			.then(
				(listed) => {
					if (version !== this.#reads) return;
					this.#applied++;
					const listedIds = new Set(listed.map((decision) => decision.interactionId));
					for (const id of this.#answered) {
						if (!listedIds.has(id)) this.#answered.delete(id);
					}
					for (const [id, mine] of this.#myVotes) {
						if (mine.settledAt !== undefined && (version > mine.settledAt || !listedIds.has(id))) {
							this.#myVotes.delete(id);
						}
					}
					const decisions = listed
						.filter((decision) => !this.#answered.has(decision.interactionId))
						.map((decision) => this.#withMyVote(decision));
					for (const decision of decisions)
						if (decision.kind === "draft" && !decision.othersAnswer)
							this.#drafts.set(decision.interactionId, decision);
					const current = this.store.get();
					if (!current.read || !deepEqual(current.decisions, decisions)) {
						this.store.set({
							decisions,
							questions: decisions.filter(
								(decision): decision is OpenCard => decision.kind === "question" && !decision.othersAnswer,
							),
							read: true,
						});
					}
					if (decisions.some((decision) => decision.kind === "question" && decision.votes !== undefined))
						void this.readLogin();
					this.#count();
				},
				(error: unknown) => {
					if (error instanceof CloudRpcError && error.missing) {
						this.store.set({ unavailable: true, questions: [], decisions: [], read: true });
						this.#count();
					} else if (!this.store.get().read) this.store.set({ read: true });
				},
			)
			.finally(() => {
				this.#reading = undefined;
				if (this.#again && this.#watchers > 0 && !this.#paused) {
					this.#again = false;
					void this.refresh();
				}
			});
		return this.#reading;
	}

	async answer(question: OpenQuestion, outcome: InteractionOutcome, value: Record<string, JsonValue>): Promise<void> {
		await chooseThreadAccount(this.#company, this.#accounts, question.sessionId);
		await this.#company.answerInteraction(question.sessionId, question.interactionId, outcome, value);
		this.#answered.add(question.interactionId);
	}

	async answerApproval(
		approval: OpenApproval,
		answer: ActionReviewAnswer,
		ruleText?: string,
		filesShown?: readonly string[],
	): Promise<void> {
		await chooseThreadAccount(this.#company, this.#accounts, approval.sessionId);
		await this.#company.answerActionReview(approval.sessionId, approval.interactionId, answer, ruleText, filesShown);
		this.#answered.add(approval.interactionId);
	}

	canChooseMailAddress(): boolean {
		return this.#company.canChooseMailAddress();
	}

	mailAddressCalls(question: OpenQuestion): MailAddressCalls {
		const calls = this.#company.mailAddressCalls(question.sessionId, question.interactionId);
		return {
			...calls,
			choose: async (handle) => {
				await chooseThreadAccount(this.#company, this.#accounts, question.sessionId);
				const address = await calls.choose(handle);
				this.#answered.add(question.interactionId);
				return address;
			},
		};
	}

	draftEditor(draft: OpenDraft): EmailDraftEditor {
		return this.#company.emailDraftEditor(draft.interactionId);
	}

	draftUnsettled(draft: OpenDraft): boolean {
		return unsettled(this.draftEditor(draft));
	}

	unsettledDrafts(): OpenDraft[] {
		const listed = new Set(this.store.get().decisions.map((decision) => decision.interactionId));
		const kept: OpenDraft[] = [];
		for (const [id, draft] of this.#drafts) {
			if (listed.has(id)) continue;
			if (this.draftUnsettled(draft)) kept.push(draft);
			else this.#drafts.delete(id);
		}
		return kept;
	}

	async loadDraft(draft: OpenDraft): Promise<EmailDraftState> {
		const state = await this.#company.loadEmailDraft(draft.sessionId, draft.interactionId);
		if (!state.notificationPending) return state;
		await chooseThreadAccount(this.#company, this.#accounts, draft.sessionId);
		return this.#company.loadEmailDraft(draft.sessionId, draft.interactionId);
	}

	async actDraft(draft: OpenDraft, action: EmailDraftAction, content: EmailDraftContent): Promise<EmailDraftState> {
		await chooseThreadAccount(this.#company, this.#accounts, draft.sessionId);
		return this.#company.actEmailDraft(draft.sessionId, draft.interactionId, action, content);
	}

	async refreshAfter(): Promise<boolean> {
		if (this.#reading) await this.#reading;
		const before = this.#applied;
		await this.refresh();
		return this.#applied > before;
	}

	async readLogin(): Promise<void> {
		const wait = this.store.get().hasLogin === true ? LOGIN_AGAIN_MS : LOGIN_MISSING_AGAIN_MS;
		if (this.#loginReading || !this.#accounts.listConnections) return;
		const due = this.#loginReadAt === undefined || Date.now() - this.#loginReadAt >= wait;
		const threadsDue = this.#claudeOffered && Date.now() - (this.#threadsReadAt ?? 0) >= LOGIN_MISSING_AGAIN_MS;
		if (!due && !threadsDue) return;
		this.#loginReading = true;
		try {
			const hasLogin = due ? await this.#readHasLogin() : this.store.get().hasLogin === true;
			const threadAnswers = await this.#readThreadAnswers(hasLogin);
			const now = this.store.get();
			if (now.hasLogin !== hasLogin || !deepEqual(now.threadAnswers, threadAnswers))
				this.store.set({ hasLogin, threadAnswers });
			if (due) this.#loginReadAt = Date.now();
		} catch {
			this.#loginReadAt = undefined;
		} finally {
			this.#loginReading = false;
		}
	}

	async #readHasLogin(): Promise<boolean> {
		const observed = await this.#accounts.listConnections(this.#company.signal);
		return observed.connections.some((connection) => {
			try {
				selectSessionExecutionSponsor(observed, connection.connectionId, this.#company.userId);
				return true;
			} catch {
				return false;
			}
		});
	}

	async #readThreadAnswers(hasLogin: boolean): Promise<Readonly<Record<string, boolean>>> {
		if (!this.#accounts.sessionClaude) return {};
		const threads = new Set(
			this.store
				.get()
				.decisions.filter((decision) => decision.kind === "question")
				.map((decision) => decision.sessionId),
		);
		const answers: Record<string, boolean> = {};
		for (const sessionId of threads) {
			try {
				const claude = await this.#accounts.sessionClaude(sessionId, this.#company.signal);
				this.#claudeOffered = claude !== undefined;
				if (!claude) break;
				answers[sessionId] = claudeCanPay(claude) || (hasLogin && !claude.runs);
			} catch {}
		}
		this.#threadsReadAt = Date.now();
		return answers;
	}

	canAnswer(sessionId: string): boolean | undefined {
		const { hasLogin, threadAnswers } = this.store.get();
		return hasLogin === undefined ? undefined : (threadAnswers?.[sessionId] ?? hasLogin);
	}

	get viewerId(): string {
		return this.#company.userId;
	}

	mayVote(): boolean {
		return this.#company.store.get().team?.capabilities.write === true;
	}

	async vote(decision: OpenDecision, choice: string | undefined, note: string | undefined): Promise<void> {
		const id = decision.interactionId;
		const before = this.#myVotes.get(id);
		const calls = (before?.calls ?? 0) + 1;
		const sent = (before?.sent ?? Promise.resolve()).then(() => this.#company.castDecisionVote(id, choice, note));
		this.#myVotes.set(id, {
			...(choice === undefined ? {} : { choice }),
			...(note === undefined ? {} : { note }),
			at: new Date().toISOString(),
			calls,
			sent: sent.then(
				() => {},
				() => {},
			),
		});
		this.store.set({ decisions: this.store.get().decisions.map((listed) => this.#withMyVote(listed)) });
		try {
			await sent;
		} catch (error) {
			if (this.#myVotes.get(id)?.calls === calls) this.#myVotes.delete(id);
			void this.refresh();
			throw error;
		}
		const mine = this.#myVotes.get(id);
		if (mine?.calls === calls) this.#myVotes.set(id, { ...mine, settledAt: this.#reads });
		void this.refresh();
	}

	#withMyVote(decision: OpenDecision): OpenDecision {
		const mine = this.#myVotes.get(decision.interactionId);
		if (!mine) return decision;
		const userId = this.#company.userId;
		return {
			...decision,
			votes: [
				...(decision.votes ?? []).filter((vote) => vote.userId !== userId),
				...(mine.choice === undefined && mine.note === undefined
					? []
					: [
							{
								userId,
								...(mine.choice === undefined ? {} : { choice: mine.choice }),
								...(mine.note === undefined ? {} : { note: mine.note }),
								updatedAt: mine.at,
							},
						]),
			],
		};
	}

	forget(interactionId: string): void {
		this.#answered.add(interactionId);
		const { questions, decisions } = this.store.get();
		if (this.#drafts.delete(interactionId)) this.#count();
		if (!decisions.some((decision) => decision.interactionId === interactionId)) return;
		const left = decisions.filter((decision) => decision.interactionId !== interactionId);
		this.store.set({
			questions: questions.filter((question) => question.interactionId !== interactionId),
			decisions: left,
		});
		this.#onTheirWay.delete(interactionId);
		this.#count();
	}

	hold(interactionId: string): void {
		this.#onTheirWay.add(interactionId);
		this.#count();
	}

	release(interactionId: string): void {
		this.#onTheirWay.delete(interactionId);
		this.#count();
	}

	#count(): void {
		this.#company.setOpenDecisions(
			this.store
				.get()
				.decisions.filter((decision) => !decision.othersAnswer && !this.#onTheirWay.has(decision.interactionId))
				.length + this.unsettledDrafts().length,
		);
	}

	async #list(): Promise<OpenDecision[]> {
		if (this.#source === "company") {
			try {
				return await this.#company.listCompanyOpenDecisions();
			} catch (error) {
				if (!(error instanceof CloudRpcError && error.missing)) throw error;
				this.#source = "member";
			}
		}
		if (this.#source === "member") {
			try {
				return await this.#company.listOpenDecisions();
			} catch (error) {
				if (!(error instanceof CloudRpcError && error.missing)) throw error;
				this.#source = "questions";
			}
		}
		return asOpenCards(await this.#company.listOpenQuestions());
	}

	dispose(): void {
		this.#readSoon.reset();
		this.#stopWatching?.();
		this.#stopWatching = undefined;
		this.#watchers = 0;
		this.#answered.clear();
		this.#drafts.clear();
		this.#myVotes.clear();
		this.#onTheirWay.clear();
		this.store.dispose();
	}

	#start(): void {
		void this.refresh();
		const stopHints = this.#company.onInvalidate((resource) => {
			if (resource === "sessions") this.#readSoon();
		});
		let connectedTick = 0;
		const clock = setInterval(() => {
			if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
			// WHY: Sessions Realtime hints drive live updates; back off connected fallback polls from 30s to 2m.
			if (this.#company.store.get().realtime === "connected") {
				if (++connectedTick % 4 !== 0) return;
			} else {
				connectedTick = 0;
			}
			void this.refresh();
		}, HEARTBEAT_MS);
		const mayWrite = () => {
			const capabilities = this.#company.store.get().team?.capabilities;
			return `${capabilities?.read === true} ${capabilities?.write === true}`;
		};
		let could = mayWrite();
		let canChooseMail = this.#company.canChooseMailAddress();
		if (this.store.get().canChooseMailAddress !== canChooseMail)
			this.store.set({ canChooseMailAddress: canChooseMail });
		const stopTeam = this.#company.store.subscribe(() => {
			const nextMail = this.#company.canChooseMailAddress();
			if (nextMail !== canChooseMail) {
				canChooseMail = nextMail;
				this.store.set({ canChooseMailAddress: nextMail });
			}
			const can = mayWrite();
			if (can === could) return;
			could = can;
			void this.refresh();
		});
		this.#stopWatching = () => {
			stopHints();
			stopTeam();
			clearInterval(clock);
		};
	}

	// WHY: Peeks an already-cached thread without creating or loading a new store so docks do not churn LRU.
	conversationState(sessionId: string): ConversationState | undefined {
		return this.#company.conversations.get(sessionId)?.get();
	}
}
