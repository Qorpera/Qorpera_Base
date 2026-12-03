import { parseRecord, UUID_PATTERN as UUID } from "@qorpera/contracts";
import { withAbortScope, withAbortScopes } from "./abort-scope.ts";
import { CloudBankSyncs, logBankSyncPass } from "./cloud-bank-sync.ts";
import type { ChatGptPlanOAuth } from "./cloud-chatgpt-plan.ts";
import { ChatGptPlanSignIns } from "./cloud-chatgpt-plan-sign-in.ts";
import type { ClaudeLoginReads } from "./cloud-claude-login-reader.ts";
import {
	type ClaudeLoginChecker,
	type ClaudeLoginRenewalAuthority,
	CloudClaudeLoginRenewer,
} from "./cloud-claude-login-renewal.ts";
import { CloudClaudeLoginVault } from "./cloud-claude-login-vault.ts";
import type { DigitalPostClient } from "./cloud-connector-digital-post.ts";
import type { EnableBankingClient } from "./cloud-connector-enable-banking.ts";
import {
	CloudConnectorTokenRevocations,
	CloudConnectorTokenRevoker,
	logConnectorTokenRevocationPass,
} from "./cloud-connector-token-revocation.ts";
import { CloudDigitalPostSyncs, logDigitalPostSyncPass } from "./cloud-digital-post-sync.ts";
import { CloudEventVerifications, logEventVerificationPass } from "./cloud-event-verification.ts";
import { CloudGeminiKeyVault } from "./cloud-gemini-key-vault.ts";
import { CloudGitHubAutosyncs, logGitHubAutosyncPass } from "./cloud-github-autosync.ts";
import { CloudGmailMailboxes, type GmailMailboxClient, logGmailMailboxPass } from "./cloud-gmail-mailbox.ts";
import type { ModelLoginSignInHelper } from "./cloud-model-login-sign-in.ts";
import { CloudModelLoginUpkeep } from "./cloud-model-login-upkeep.ts";
import {
	type AccountModelLoginAuthority,
	CloudModelLoginVault,
	type ModelLoginRenewer,
} from "./cloud-model-login-vault.ts";
import { CloudModelLoginSignIns } from "./cloud-model-login-vault-sign-in.ts";
import { CloudModelLoginUsage } from "./cloud-model-login-vault-usage.ts";
import {
	CloudSecretBroker,
	type CloudSecretConnectorAdapter,
	type PostgresCloudSecretBrokerPrincipal,
} from "./cloud-secret-broker.ts";
import type { CloudSecretKeyring } from "./cloud-secret-crypto.ts";
import { cloudVaultDatabaseBusy, cloudVaultFailureClass } from "./cloud-vault-database-failure.ts";
import type { DigitalPostPdfTextReader } from "./digital-post-pdf-text.ts";

/**
 * The shared vault (Vault By Default, founder decisions 2026-09-28): one broker process serves every
 * company created after its start time. It registers each new company itself (its authority row, with the
 * capability derived for it, and its switch to vault sign-in), and gives every company it serves its own
 * broker, login vault, sign-ins and usage, each on that company's own authority. Every database call
 * still names the company's authority and capability, so a request routed to the wrong company is refused
 * there. The background work of the single-company broker runs here for every company: finished sign-ins
 * are collected (often for a company whose member is signing in, now and then for all), each company's
 * upkeep pass runs in turn, and so does each company's connector token revocation queue (company delete
 * D6), once a minute, and each company's deliveries to signed hooks (W1b), every five seconds. With an
 * Enable Banking application, the companies whose bank sync is due are asked for once a minute and synced
 * in turn; with Qorpera's Digital Post certificate, so are the companies whose Digital Post sync is due
 * (RUNTIME-DIGITAL-POST.md).
 *
 * It also keeps its members' account model logins (20260930548000): one login per member, used in every company of
 * the member that it serves. A company's run gets it through that company's vault, which saves or gives back its
 * renewal with the principal's own calls; one account pass per upkeep cycle renews idle account logins, records their
 * accounts and switches off the older logins they replaced, whatever the number of companies.
 */

const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** A company the list does not know yet is looked up again at most this often. */
const MISSING_LOOKUP_MS = 2000;
/** After a member's sign-in poll, the company's finished sign-ins are collected often for this long. */
const SIGNING_IN_MS = 20 * 60_000;
const DEADLINE_MS = 15_000;

/** One company's services on its own authority. */
export interface CloudSecretBrokerCompanyScope {
	readonly companyId: string;
	readonly broker: CloudSecretBroker;
	readonly modelLogins: CloudModelLoginVault;
	readonly modelLoginSignIns: CloudModelLoginSignIns | undefined;
	readonly modelLoginUsage: CloudModelLoginUsage;
	/** A Claude Code worker's run's Claude login (20260930771000): the shared vault keeps members' Claude logins. */
	readonly claudeLogins?: CloudClaudeLoginVault;
	readonly geminiKeys?: CloudGeminiKeyVault;
}

/** How a broker service finds the company a request is for. */
export interface CloudSecretBrokerCompanies {
	/** The company's services, or undefined when this vault does not serve it. */
	resolve(companyId: string, signal: AbortSignal): Promise<CloudSecretBrokerCompanyScope | undefined>;
	/** A member of the company is signing in: collect its finished sign-ins often for a while. */
	signingIn(companyId: string): void;
}

interface Served {
	readonly authorityId: string;
	readonly keyId: string;
	readonly scope: CloudSecretBrokerCompanyScope;
	readonly upkeep: CloudModelLoginUpkeep;
	readonly revocations: CloudConnectorTokenRevocations;
	readonly verifications: CloudEventVerifications;
	readonly githubAutosyncs: CloudGitHubAutosyncs;
	readonly bankSyncs: CloudBankSyncs | undefined;
	readonly digitalPostSyncs: CloudDigitalPostSyncs | undefined;
	readonly gmailMailboxes: CloudGmailMailboxes | undefined;
}

function company(value: unknown): string {
	if (typeof value !== "string" || !UUID.test(value.toLowerCase())) throw new Error("Shared vault company is invalid");
	return value.toLowerCase();
}

function servedEntry(value: unknown): { companyId: string; authorityId: string; keyId: string } {
	const input = parseRecord(value, "Shared vault company");
	if (typeof input.keyId !== "string" || !KEY_ID.test(input.keyId)) throw new Error("Shared vault company is invalid");
	return { companyId: company(input.companyId), authorityId: company(input.authorityId), keyId: input.keyId };
}

async function waitForWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	signal.throwIfAborted();
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		return await Promise.race([promise, aborted]);
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

type SharedVaultPrincipal = Pick<
	PostgresCloudSecretBrokerPrincipal,
	"companies" | "register" | "authority" | "eventVerificationsDue" | "bankSyncsDue" | "digitalPostSyncsDue"
> &
	Partial<Pick<PostgresCloudSecretBrokerPrincipal, "githubAutosyncDue">> &
	Partial<Pick<PostgresCloudSecretBrokerPrincipal, "googleMailboxesDue">> &
	Partial<AccountModelLoginAuthority> &
	Partial<ClaudeLoginRenewalAuthority>;

function claudeRenewalAuthority(principal: SharedVaultPrincipal): ClaudeLoginRenewalAuthority | undefined {
	const { takeClaudeLoginRenewal, takeIdleClaudeLoginRenewal, commitClaudeLoginRenewal, releaseClaudeLoginRenewal } =
		principal;
	if (
		!takeClaudeLoginRenewal ||
		!takeIdleClaudeLoginRenewal ||
		!commitClaudeLoginRenewal ||
		!releaseClaudeLoginRenewal
	)
		return undefined;
	return {
		takeClaudeLoginRenewal: (request, signal) => takeClaudeLoginRenewal.call(principal, request, signal),
		takeIdleClaudeLoginRenewal: (signal) => takeIdleClaudeLoginRenewal.call(principal, signal),
		commitClaudeLoginRenewal: (commit, signal) => commitClaudeLoginRenewal.call(principal, commit, signal),
		releaseClaudeLoginRenewal: (release, signal) => releaseClaudeLoginRenewal.call(principal, release, signal),
	};
}

/** The principal's account login calls, when it has them all. */
function accountAuthority(principal: SharedVaultPrincipal): AccountModelLoginAuthority | undefined {
	const {
		commitAccountModelLoginRenewal,
		releaseAccountModelLoginRenewal,
		takeIdleAccountModelLoginRenewal,
		listAccountModelLoginsWithoutAccount,
		recordAccountModelLoginAccount,
		switchOffReplacedByAccountLogins,
	} = principal;
	if (
		!commitAccountModelLoginRenewal ||
		!releaseAccountModelLoginRenewal ||
		!takeIdleAccountModelLoginRenewal ||
		!listAccountModelLoginsWithoutAccount ||
		!recordAccountModelLoginAccount ||
		!switchOffReplacedByAccountLogins
	)
		return undefined;
	return {
		commitAccountModelLoginRenewal: (renewal, signal) =>
			commitAccountModelLoginRenewal.call(principal, renewal, signal),
		releaseAccountModelLoginRenewal: (release, signal) =>
			releaseAccountModelLoginRenewal.call(principal, release, signal),
		takeIdleAccountModelLoginRenewal: (signal) => takeIdleAccountModelLoginRenewal.call(principal, signal),
		listAccountModelLoginsWithoutAccount: (signal) => listAccountModelLoginsWithoutAccount.call(principal, signal),
		recordAccountModelLoginAccount: (account, signal) =>
			recordAccountModelLoginAccount.call(principal, account, signal),
		switchOffReplacedByAccountLogins: (signal) => switchOffReplacedByAccountLogins.call(principal, signal),
	};
}

export class SharedCloudSecretBrokerCompanies implements CloudSecretBrokerCompanies {
	readonly #principal: SharedVaultPrincipal;
	/** The principal's account login calls; absent, no account login is served or kept here. */
	readonly #account: AccountModelLoginAuthority | undefined;
	/** The one account pass per upkeep cycle (its timer never runs: the shared upkeep loop runs it). */
	readonly #accountUpkeep: CloudModelLoginUpkeep | undefined;
	readonly #keyring: CloudSecretKeyring;
	readonly #adapters: readonly CloudSecretConnectorAdapter[];
	readonly #helper:
		| (ModelLoginSignInHelper & ModelLoginRenewer & Partial<ClaudeLoginChecker> & Partial<ClaudeLoginReads>)
		| undefined;
	readonly #claudeRenewer: CloudClaudeLoginRenewer | undefined;
	readonly #chatGptPlan: ChatGptPlanOAuth | undefined;
	readonly #revoker: Pick<CloudConnectorTokenRevoker, "revoke">;
	readonly #bank: Pick<EnableBankingClient, "balances" | "transactions"> | undefined;
	readonly #digitalPost: Pick<DigitalPostClient, "available" | "letter" | "receipt"> | undefined;
	readonly #digitalPostPdfText: DigitalPostPdfTextReader | undefined;
	readonly #gmailMailbox: Pick<GmailMailboxClient, "api"> | undefined;
	readonly #refreshEveryMs: number;
	readonly #collectEveryMs: number;
	readonly #sweepEveryMs: number;
	readonly #upkeepEveryMs: number;
	readonly #revokeEveryMs: number;
	readonly #verifyEveryMs: number;
	readonly #githubEveryMs: number;
	readonly #bankEveryMs: number;
	readonly #digitalPostEveryMs: number;
	readonly #gmailEveryMs: number;
	readonly #now: () => number;
	readonly #served = new Map<string, Served>();
	readonly #signingIn = new Map<string, number>();
	#lastLookup = Number.NEGATIVE_INFINITY;
	#lastSweep = Number.NEGATIVE_INFINITY;
	#refreshing:
		| {
				promise: Promise<void>;
				readonly controller: AbortController;
				waiters: number;
		  }
		| undefined;
	#refreshGeneration = 0;
	/** The last refresh's failure, until one succeeds. */
	#refreshFailure: unknown;
	readonly #timers = new Set<ReturnType<typeof setTimeout>>();
	#running = new Set<Promise<void>>();
	readonly #closing = new AbortController();
	readonly #wake: { subscribe(listener: () => void): () => void } | undefined;
	#unsubscribeWake: (() => void) | undefined;
	#wokenRefresh = false;
	#wakeAgain = false;
	#started = false;
	#closed = false;

	constructor(options: {
		principal: SharedVaultPrincipal;
		keyring: CloudSecretKeyring;
		adapters: readonly CloudSecretConnectorAdapter[];
		/** The login helper on this host: renewals and members' sign-ins. Absent, nothing renews or signs in. */
		helper?: ModelLoginSignInHelper & ModelLoginRenewer & Partial<ClaudeLoginChecker> & Partial<ClaudeLoginReads>;
		/** OpenAI's side of ChatGPT plan logins (built switched off). Absent, no plan sign-in starts and no
		 * plan login is renewed or ended. */
		chatGptPlan?: ChatGptPlanOAuth;
		/** Cancels queued connector tokens at Google and GitHub; by default without a GitHub client. */
		revoker?: Pick<CloudConnectorTokenRevoker, "revoke">;
		/** Enable Banking: absent, no company's bank is synced. */
		bank?: Pick<EnableBankingClient, "balances" | "transactions">;
		/** Digital Post with Qorpera's certificate: absent, no company's Digital Post is fetched. */
		digitalPost?: Pick<DigitalPostClient, "available" | "letter" | "receipt">;
		/** Reads PDF-only letters' text; absent, they are kept without it. */
		digitalPostPdfText?: DigitalPostPdfTextReader;
		gmailMailbox?: Pick<GmailMailboxClient, "api">;
		refreshEveryMs?: number;
		collectEveryMs?: number;
		sweepEveryMs?: number;
		upkeepEveryMs?: number;
		revokeEveryMs?: number;
		verifyEveryMs?: number;
		githubEveryMs?: number;
		bankEveryMs?: number;
		digitalPostEveryMs?: number;
		gmailEveryMs?: number;
		wake?: { subscribe(listener: () => void): () => void };
		now?: () => number;
	}) {
		this.#principal = options.principal;
		this.#account = accountAuthority(options.principal);
		this.#keyring = options.keyring;
		this.#adapters = options.adapters;
		this.#helper = options.helper;
		this.#chatGptPlan = options.chatGptPlan;
		this.#revoker = options.revoker ?? new CloudConnectorTokenRevoker();
		this.#bank = options.bank;
		this.#digitalPost = options.digitalPost;
		this.#digitalPostPdfText = options.digitalPostPdfText;
		this.#gmailMailbox = options.gmailMailbox;
		this.#refreshEveryMs = options.refreshEveryMs ?? 10_000;
		this.#collectEveryMs = options.collectEveryMs ?? 2000;
		this.#sweepEveryMs = options.sweepEveryMs ?? 30_000;
		this.#upkeepEveryMs = options.upkeepEveryMs ?? 5 * 60_000;
		this.#revokeEveryMs = options.revokeEveryMs ?? 60_000;
		this.#verifyEveryMs = options.verifyEveryMs ?? 5000;
		this.#githubEveryMs = options.githubEveryMs ?? 5000;
		this.#bankEveryMs = options.bankEveryMs ?? 60_000;
		this.#digitalPostEveryMs = options.digitalPostEveryMs ?? 60_000;
		this.#gmailEveryMs = options.gmailEveryMs ?? 60_000;
		this.#wake = options.wake;
		this.#now = options.now ?? Date.now;
		const account = this.#account;
		const helper = this.#helper;
		const claude = claudeRenewalAuthority(options.principal);
		const check = helper?.checkClaudeLogin?.bind(helper);
		this.#claudeRenewer =
			claude && check
				? new CloudClaudeLoginRenewer({
						authority: claude,
						checker: { checkClaudeLogin: check },
						keyring: this.#keyring,
					})
				: undefined;
		if (account && helper) {
			const vault = new CloudModelLoginVault({ accountAuthority: account, keyring: this.#keyring, renewer: helper });
			this.#accountUpkeep = new CloudModelLoginUpkeep({
				vault: {
					renewIdle: (signal) => vault.renewIdleAccount(signal),
					recordAccounts: (signal) => vault.recordAccountLogins(signal),
					switchOffReplacedNodeLogins: (signal) => vault.switchOffReplacedByAccountLogins(signal),
					// Account logins are Codex logins: nothing is ended at OpenAI.
					revokeUnused: async () => "none",
				},
			});
		}
	}

	async resolve(companyId: string, signal: AbortSignal): Promise<CloudSecretBrokerCompanyScope | undefined> {
		const id = company(companyId);
		const known = this.#served.get(id);
		if (known) return known.scope;
		signal.throwIfAborted();
		// A refresh already running (the first one after a start included) may serve it: wait for that one.
		if (this.#refreshing && !this.#refreshing.controller.signal.aborted) {
			try {
				await this.refresh(signal);
			} catch (error) {
				if (signal.aborted) throw error;
			}
			return this.#unknown(id);
		}
		// A company created a moment ago may not be on the list yet: look again, but not on every request.
		if (this.#now() - this.#lastLookup < MISSING_LOOKUP_MS) return this.#unknown(id);
		const previousLookup = this.#lastLookup;
		const lookupStartedAt = this.#now();
		this.#lastLookup = lookupStartedAt;
		try {
			await this.refresh(signal);
		} catch (error) {
			if (signal.aborted && this.#lastLookup === lookupStartedAt) this.#lastLookup = previousLookup;
			throw error;
		}
		return this.#served.get(id)?.scope;
	}

	/** A company not served after a refresh: not here, unless that refresh found the database unavailable, which is
	 * thrown again so the request is answered busy, not as a company this vault does not serve (3 November 2026). */
	#unknown(id: string): CloudSecretBrokerCompanyScope | undefined {
		const scope = this.#served.get(id)?.scope;
		if (!scope && cloudVaultDatabaseBusy(this.#refreshFailure)) throw this.#refreshFailure;
		return scope;
	}

	signingIn(companyId: string): void {
		this.#signingIn.set(company(companyId), this.#now() + SIGNING_IN_MS);
	}

	/** One refresh: registers the new companies, serves every registered one, drops the rest. */
	refresh(signal: AbortSignal): Promise<void> {
		if (signal.aborted) return Promise.reject(signal.reason);
		if (this.#closing.signal.aborted) return Promise.reject(this.#closing.signal.reason);
		let state = this.#refreshing;
		if (!state || state.controller.signal.aborted) {
			// WHY: Decouple the shared refresh signal from any single caller and drop aborted refreshes so arriving callers start fresh.
			if (state && this.#refreshing === state) this.#refreshing = undefined;
			const controller = new AbortController();
			const onClose = (): void => controller.abort(this.#closing.signal.reason);
			this.#closing.signal.addEventListener("abort", onClose, { once: true });
			const created: {
				promise: Promise<void>;
				readonly controller: AbortController;
				waiters: number;
			} = {
				promise: Promise.resolve(),
				controller,
				waiters: 0,
			};
			this.#refreshGeneration += 1;
			const generation = this.#refreshGeneration;
			const promise = this.#refresh(controller.signal, generation)
				.then(
					() => {
						if (generation === this.#refreshGeneration) this.#refreshFailure = undefined;
					},
					(error: unknown) => {
						if (!controller.signal.aborted && generation === this.#refreshGeneration)
							this.#refreshFailure = error;
						throw error;
					},
				)
				.finally(() => {
					this.#closing.signal.removeEventListener("abort", onClose);
					if (this.#refreshing === created) this.#refreshing = undefined;
				});
			void promise.catch(() => undefined);
			created.promise = promise;
			this.#refreshing = created;
			state = created;
		}
		state.waiters += 1;
		let released = false;
		const release = (aborted: boolean): void => {
			if (released) return;
			released = true;
			state.waiters -= 1;
			if (aborted && state.waiters === 0) {
				if (this.#refreshing === state) this.#refreshing = undefined;
				state.controller.abort(signal.reason);
			}
		};
		const onAbort = (): void => release(true);
		signal.addEventListener("abort", onAbort, { once: true });
		return waitForWithAbort(state.promise, signal).finally(() => {
			signal.removeEventListener("abort", onAbort);
			release(false);
		});
	}

	async #refresh(signal: AbortSignal, generation: number): Promise<void> {
		const answer = parseRecord(await this.#principal.companies(signal), "Shared vault companies");
		if (
			answer.schema !== "qorpera.broker-principal-companies/v1" ||
			!Array.isArray(answer.registered) ||
			!Array.isArray(answer.unregistered)
		)
			throw new Error("Shared vault companies are invalid");
		if (typeof answer.keyId !== "string" || !KEY_ID.test(answer.keyId))
			throw new Error("Shared vault companies are invalid");
		const registered = answer.registered.map(servedEntry);
		// Registering switches the company to vault sign-in: only a vault that holds the principal's key
		// (and so can serve it) registers anyone.
		if (answer.unregistered.length > 0 && !this.#keyring.has(answer.keyId)) {
			console.error("Shared vault: this vault does not hold the principal's key; it registers no company.");
		} else {
			for (const waiting of answer.unregistered) {
				// Out of time: the next refresh registers the rest.
				if (signal.aborted || generation !== this.#refreshGeneration) break;
				try {
					const done = parseRecord(
						await this.#principal.register(company(waiting), signal),
						"Shared vault registration",
					);
					if (done.schema !== "qorpera.broker-principal-registration/v1")
						throw new Error("Shared vault registration is invalid");
					registered.push(servedEntry(done));
				} catch {
					// Another copy of the vault registered it first, or it gained a vault of its own: the next
					// refresh lists it as it is. Only the fact is logged.
					console.error("Shared vault: a company's registration was refused; the next refresh looks again.");
				}
			}
		}
		// WHY: Skip applying a stale snapshot when a newer refresh has already started so an overlapping old run cannot drop newly served companies.
		if (generation !== this.#refreshGeneration) return;
		const listed = new Set<string>();
		for (const entry of registered) {
			listed.add(entry.companyId);
			const known = this.#served.get(entry.companyId);
			if (known && known.authorityId === entry.authorityId && known.keyId === entry.keyId) continue;
			if (known) this.#drop(entry.companyId, known);
			// A key this vault cannot derive would strand every login the company seals: serve it only
			// once the vault holds that master key.
			if (!this.#keyring.has(entry.keyId)) continue;
			this.#served.set(entry.companyId, this.#serve(entry));
		}
		for (const [companyId, served] of [...this.#served]) if (!listed.has(companyId)) this.#drop(companyId, served);
	}

	/** Stops serving a company; its upkeep pass, if one runs, ends after the renewal in hand. */
	#drop(companyId: string, served: Served): void {
		this.#served.delete(companyId);
		this.#signingIn.delete(companyId);
		const closing: Promise<void> = served.upkeep.close().finally(() => {
			this.#running.delete(closing);
		});
		this.#running.add(closing);
	}

	#serve(entry: { companyId: string; authorityId: string; keyId: string }): Served {
		const authority = this.#principal.authority(entry.companyId, entry.authorityId);
		const helper = this.#helper;
		const plan = this.#chatGptPlan;
		const modelLogins = new CloudModelLoginVault({
			authority,
			...(this.#account ? { accountAuthority: this.#account } : {}),
			keyring: this.#keyring,
			...(helper ? { renewer: helper } : {}),
			...(plan ? { chatGptPlan: plan } : {}),
		});
		const renewer = this.#claudeRenewer;
		const usage = new CloudModelLoginUsage({
			authority,
			keyring: this.#keyring,
			...(helper?.readClaudeLogin && helper.useClaudeReset
				? {
						claude: {
							readClaudeLogin: helper.readClaudeLogin.bind(helper),
							useClaudeReset: helper.useClaudeReset.bind(helper),
						},
					}
				: {}),
			...(renewer ? { renewClaude: (claudeLoginId: string) => renewer.checkForRun(claudeLoginId, "read") } : {}),
		});
		return {
			authorityId: entry.authorityId,
			keyId: entry.keyId,
			scope: {
				companyId: entry.companyId,
				broker: new CloudSecretBroker({ authority, keyring: this.#keyring, adapters: this.#adapters }),
				modelLogins,
				modelLoginSignIns:
					helper || plan
						? new CloudModelLoginSignIns({
								authority,
								keyring: this.#keyring,
								...(helper ? { helper } : {}),
								...(plan
									? { plan: new ChatGptPlanSignIns({ oauth: plan, authority, keyring: this.#keyring }) }
									: {}),
							})
						: undefined,
				modelLoginUsage: usage,
				claudeLogins: new CloudClaudeLoginVault({
					authority,
					keyring: this.#keyring,
					...(this.#claudeRenewer ? { renewer: this.#claudeRenewer } : {}),
				}),
				geminiKeys: new CloudGeminiKeyVault({ authority, keyring: this.#keyring }),
			},
			// Its timer never runs: the shared upkeep loop runs each company's pass in turn. It also reads the usage of the
			// company's logins at their usage limit that are due a reading (20260930575000).
			upkeep: new CloudModelLoginUpkeep({
				vault: modelLogins,
				usage: { recheck: (signal) => usage.recheck(signal, entry.companyId) },
			}),
			revocations: new CloudConnectorTokenRevocations({ authority, keyring: this.#keyring, revoker: this.#revoker }),
			verifications: new CloudEventVerifications({ authority, keyring: this.#keyring }),
			githubAutosyncs: new CloudGitHubAutosyncs({ authority, keyring: this.#keyring }),
			bankSyncs: this.#bank
				? new CloudBankSyncs({ authority, keyring: this.#keyring, bank: this.#bank })
				: undefined,
			digitalPostSyncs: this.#digitalPost
				? new CloudDigitalPostSyncs({
						authority,
						keyring: this.#keyring,
						post: this.#digitalPost,
						...(this.#digitalPostPdfText ? { pdfText: this.#digitalPostPdfText } : {}),
					})
				: undefined,
			gmailMailboxes: this.#gmailMailbox
				? new CloudGmailMailboxes({ authority, keyring: this.#keyring, gmail: this.#gmailMailbox })
				: undefined,
		};
	}

	async #forEachBounded<T>(items: readonly T[], run: (item: T) => Promise<void>, limit = 4): Promise<void> {
		if (items.length === 0 || this.#closed) return;
		let index = 0;
		const workers = Math.min(limit, items.length);
		await Promise.all(
			Array.from({ length: workers }, async () => {
				while (!this.#closed && index < items.length) {
					const item = items[index++]!;
					await run(item);
				}
			}),
		);
	}

	/** Finished sign-ins: every pass for a company whose member is signing in, every sweep for all. */
	async collect(): Promise<void> {
		const now = this.#now();
		const sweep = now - this.#lastSweep >= this.#sweepEveryMs;
		if (sweep) this.#lastSweep = now;
		for (const [companyId, until] of this.#signingIn) if (until <= now) this.#signingIn.delete(companyId);
		const due = [...this.#served.values()].filter(
			(served) => served.scope.modelLoginSignIns && (sweep || this.#signingIn.has(served.scope.companyId)),
		);
		await this.#forEachBounded(due, async (served) => {
			if (this.#served.get(served.scope.companyId) === served) await served.scope.modelLoginSignIns?.collect();
		});
	}

	/** The account pass, then each company's upkeep pass in turn (accounts, switch-off, idle renewals). */
	async upkeep(): Promise<void> {
		if (this.#accountUpkeep && !this.#closed) await this.#accountUpkeep.pass();
		if (this.#claudeRenewer && !this.#closed)
			await this.#claudeRenewer.idle().catch((error: unknown) => {
				console.error(
					`Claude login upkeep: the idle pass stopped on an error (class: ${cloudVaultFailureClass(error)}); the next pass tries again.`,
				);
			});
		await this.#forEachBounded([...this.#served.values()], async (served) => {
			// A company dropped since the pass began is not worked on.
			if (this.#served.get(served.scope.companyId) === served) await served.upkeep.pass();
		});
	}

	/** Each company's queued connector tokens in turn. */
	revokeTokens(): Promise<void> {
		// Under a scope of its own: the vault's closing signal lasts as long as the process (abort-scope.ts).
		return withAbortScope(this.#closing.signal, async (signal) => {
			for (const served of [...this.#served.values()]) {
				if (this.#closed) return;
				if (this.#served.get(served.scope.companyId) === served)
					await logConnectorTokenRevocationPass(served.revocations, signal);
			}
		});
	}

	/** The deliveries to signed hooks of each company that has some due, in turn: one call asks which. */
	verifyEvents(): Promise<void> {
		// Under a scope of its own: the vault's closing signal lasts as long as the process (abort-scope.ts).
		return withAbortScope(this.#closing.signal, async (signal) => {
			if (this.#closed) return;
			const answer = parseRecord(
				await withAbortScopes(
					[signal],
					(dueSignal) => this.#principal.eventVerificationsDue(dueSignal),
					DEADLINE_MS,
				),
				"Shared vault event verifications",
			);
			if (
				answer.schema !== "qorpera.broker-principal-event-verifications/v1" ||
				!Array.isArray(answer.companyIds) ||
				answer.companyIds.length > 1000
			)
				throw new Error("Shared vault event verifications are invalid");
			await this.#forEachBounded([...new Set(answer.companyIds.map(company))], async (companyId) => {
				const served = this.#served.get(companyId);
				if (served) await logEventVerificationPass(served.verifications, signal);
			});
		});
	}

	/** The GitHub auto-sync installs and removals of each company that has one due, in turn: one call asks which. */
	syncGitHubHooks(): Promise<void> {
		return withAbortScope(this.#closing.signal, async (signal) => {
			const due = this.#principal.githubAutosyncDue;
			if (this.#closed || !due) return;
			const answer = parseRecord(
				await withAbortScopes([signal], (dueSignal) => due.call(this.#principal, dueSignal), DEADLINE_MS),
				"Shared vault GitHub auto-sync",
			);
			if (
				answer.schema !== "qorpera.broker-principal-github-autosync/v1" ||
				!Array.isArray(answer.companyIds) ||
				answer.companyIds.length > 1000
			)
				throw new Error("Shared vault GitHub auto-sync is invalid");
			await this.#forEachBounded([...new Set(answer.companyIds.map(company))], async (companyId) => {
				const served = this.#served.get(companyId);
				if (served) await logGitHubAutosyncPass(served.githubAutosyncs, signal);
			});
		});
	}

	/** The bank syncs of each company that has one due, in turn: one call asks which. */
	syncBanks(): Promise<void> {
		// Under a scope of its own: the vault's closing signal lasts as long as the process (abort-scope.ts).
		return withAbortScope(this.#closing.signal, async (signal) => {
			if (this.#closed || !this.#bank) return;
			const answer = parseRecord(
				await withAbortScopes([signal], (dueSignal) => this.#principal.bankSyncsDue(dueSignal), DEADLINE_MS),
				"Shared vault bank syncs",
			);
			if (
				answer.schema !== "qorpera.broker-principal-bank-syncs/v1" ||
				!Array.isArray(answer.companyIds) ||
				answer.companyIds.length > 1000
			)
				throw new Error("Shared vault bank syncs are invalid");
			await this.#forEachBounded([...new Set(answer.companyIds.map(company))], async (companyId) => {
				const syncs = this.#served.get(companyId)?.bankSyncs;
				if (syncs) await logBankSyncPass(syncs, signal);
			});
		});
	}

	/** The Digital Post syncs of each served company that has one due, in turn: one call asks which. */
	syncDigitalPost(): Promise<void> {
		// Under a scope of its own: the vault's closing signal lasts as long as the process (abort-scope.ts).
		return withAbortScope(this.#closing.signal, async (signal) => {
			if (this.#closed || !this.#digitalPost) return;
			const answer = parseRecord(
				await withAbortScopes([signal], (dueSignal) => this.#principal.digitalPostSyncsDue(dueSignal), DEADLINE_MS),
				"Shared vault Digital Post syncs",
			);
			if (
				answer.schema !== "qorpera.broker-principal-digital-post-syncs/v1" ||
				!Array.isArray(answer.companyIds) ||
				answer.companyIds.length > 1000
			)
				throw new Error("Shared vault Digital Post syncs are invalid");
			await this.#forEachBounded([...new Set(answer.companyIds.map(company))], async (companyId) => {
				const syncs = this.#served.get(companyId)?.digitalPostSyncs;
				if (syncs) await logDigitalPostSyncPass(syncs, signal);
			});
		});
	}

	syncGoogleMail(): Promise<void> {
		return withAbortScope(this.#closing.signal, async (signal) => {
			const due = this.#principal.googleMailboxesDue;
			if (this.#closed || !this.#gmailMailbox || !due) return;
			const answer = parseRecord(
				await withAbortScopes([signal], (dueSignal) => due.call(this.#principal, dueSignal), DEADLINE_MS),
				"Shared vault Google mailboxes",
			);
			if (
				answer.schema !== "qorpera.broker-principal-google-mailboxes/v1" ||
				!Array.isArray(answer.companyIds) ||
				answer.companyIds.length > 1000
			)
				throw new Error("Shared vault Google mailboxes are invalid");
			await this.#forEachBounded([...new Set(answer.companyIds.map(company))], async (companyId) => {
				const mailboxes = this.#served.get(companyId)?.gmailMailboxes;
				if (mailboxes) await logGmailMailboxPass(mailboxes, signal);
			});
		});
	}

	// WHY: Trigger an immediate company-registration refresh when notified of a new company so account-login linking beats the founding page's grace timer.
	wake(): void {
		if (this.#closed || !this.#started) return;
		if (this.#wokenRefresh) {
			this.#wakeAgain = true;
			return;
		}
		this.#wokenRefresh = true;
		const run = (async (): Promise<void> => {
			try {
				do {
					this.#wakeAgain = false;
					if (this.#closed) return;
					try {
						await withAbortScopes([this.#closing.signal], (signal) => this.refresh(signal), DEADLINE_MS);
					} catch (error: unknown) {
						if (!this.#closed) {
							console.error(
								`Shared vault: a woken refresh failed (class: ${cloudVaultFailureClass(error)}); the next one tries again.`,
							);
						}
					}
				} while (this.#wakeAgain && !this.#closed);
			} finally {
				this.#wokenRefresh = false;
			}
		})().finally(() => {
			this.#running.delete(run);
		});
		this.#running.add(run);
	}

	start(): void {
		if (this.#started || this.#closed) return;
		this.#started = true;
		this.#unsubscribeWake = this.#wake?.subscribe(() => this.wake());
		this.#loop(
			() => withAbortScopes([this.#closing.signal], (signal) => this.refresh(signal), DEADLINE_MS),
			this.#refreshEveryMs,
			0,
		);
		this.#loop(() => this.collect(), this.#collectEveryMs, this.#collectEveryMs);
		// A random start, so both copies of the vault and a restart spread their renewals.
		this.#loop(() => this.upkeep(), this.#upkeepEveryMs, 30_000 + Math.floor(Math.random() * this.#upkeepEveryMs));
		this.#loop(
			() => this.revokeTokens(),
			this.#revokeEveryMs,
			15_000 + Math.floor(Math.random() * this.#revokeEveryMs),
		);
		this.#loop(
			() => this.verifyEvents(),
			this.#verifyEveryMs,
			2000 + Math.floor(Math.random() * this.#verifyEveryMs),
		);
		if (this.#principal.githubAutosyncDue)
			this.#loop(
				() => this.syncGitHubHooks(),
				this.#githubEveryMs,
				3000 + Math.floor(Math.random() * this.#githubEveryMs),
			);
		if (this.#bank)
			this.#loop(() => this.syncBanks(), this.#bankEveryMs, 20_000 + Math.floor(Math.random() * this.#bankEveryMs));
		if (this.#digitalPost)
			this.#loop(
				() => this.syncDigitalPost(),
				this.#digitalPostEveryMs,
				20_000 + Math.floor(Math.random() * this.#digitalPostEveryMs),
			);
		if (this.#gmailMailbox)
			this.#loop(
				() => this.syncGoogleMail(),
				this.#gmailEveryMs,
				15_000 + Math.floor(Math.random() * this.#gmailEveryMs),
			);
	}

	#loop(work: () => Promise<void>, everyMs: number, firstMs: number): void {
		const schedule = (delayMs: number): void => {
			const timer = setTimeout(() => {
				this.#timers.delete(timer);
				if (this.#closed) return;
				const running = work()
					.catch((error: unknown) => {
						// Only the failure's class (a SQLSTATE, a system error code or a named timeout), never its text.
						console.error(
							`Shared vault: a background pass failed (class: ${cloudVaultFailureClass(error)}); the next one tries again.`,
						);
					})
					.finally(() => {
						this.#running.delete(running);
						if (!this.#closed) schedule(everyMs);
					});
				this.#running.add(running);
			}, delayMs);
			this.#timers.add(timer);
		};
		schedule(firstMs);
	}

	/** Stops every loop; a company's upkeep pass in hand ends after its current renewal (and its save),
	 * which the unit's stop timeout waits for. */
	async close(): Promise<void> {
		this.#closed = true;
		this.#unsubscribeWake?.();
		this.#unsubscribeWake = undefined;
		this.#closing.abort();
		for (const timer of this.#timers) clearTimeout(timer);
		this.#timers.clear();
		await Promise.all([
			...[...this.#served.values()].map((served) => served.upkeep.close()),
			...(this.#accountUpkeep ? [this.#accountUpkeep.close()] : []),
			...this.#running,
		]);
	}
}
