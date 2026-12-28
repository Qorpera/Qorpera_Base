import {
	COMPANY_STATE_FILE_MAX_BYTES,
	type CompanyStateEffort,
	canonicalCompanyStateInstant,
	osPath,
	parseCompanyStateFile,
	type RoutineCheckBeforeWake,
	type RoutineCodeChangeEvent,
	type RoutineDataChangeOperation,
	type RoutineDay,
	type RoutineFile,
	type RoutineTrigger,
	setCompanyStateSettings,
	writeRoutineFile,
} from "@qorpera/cloud-client/company-state-files";
import type { JsonValue } from "@qorpera/contracts";
import type {
	CloudCompanyFolderClient,
	CloudCompanyFolderFileEntry,
	CloudCompanyFolderRoutine,
	CloudCompanyFolderRoutineClaude,
	CloudCompanyFolderUnit,
} from "./cloud-company-folder-client.ts";
import { unavailable } from "./cloud-folder-file-tools.ts";
import { hashedId, invalidMessage } from "./cloud-folder-hiring.ts";
import {
	fitListCount,
	folderWriterRefusal,
	readFolderEntry,
	readStructuredFolderText,
} from "./cloud-folder-writer-shared.ts";
import type { CloudNativeToolIdentity } from "./cloud-native-tool-authority.ts";
import {
	CloudToolArgumentRefusal,
	type CloudToolContent,
	type CloudToolContext,
	CloudToolRefusal,
	cloudToolJsonText,
} from "./cloud-native-tool-boundary.ts";
import type { CloudNativeToolOperations } from "./cloud-native-tool-operations.ts";

const TOOL_VERSION = "folder-v2/1";
export const CLOUD_FOLDER_ROUTINE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const CLOUD_FOLDER_ROUTINE_NAME_BYTES = 64;
const PLACEHOLDER_ID = "00000000-0000-4000-8000-000000000000";
const PLATFORM_PAUSES = new Set([
	"member",
	"authorization_failed",
	"needs_model_account",
	"agent_archived",
	"provider_refused",
]);
const UNREADABLE = "That routine's file does not read as a routine; correct it with the file tools first";
const MISSING = "You have no routine with that routineKey: list your routines to see their keys";
const INVALID = "This routine cannot be saved as the company's files";
const CUT =
	"Some instructions are cut here: read the routine's file (company_read at its path) before restating them in an upsert.";
const PLACEHOLDER_FILE = writeRoutineFile({
	id: "00000000-0000-4000-8000-000000000000",
	title: "Routine",
	status: "active",
	trigger: { when: "every", minutes: 60, starts: null },
	timezone: null,
	ends: null,
	runs: null,
	quiet: null,
	effort: "medium",
	reply: "optional",
	conclusion: null,
	instructions: "Routine.",
});

const concludedFile = (text: string, summary: string) =>
	setCompanyStateSettings(text, { status: "concluded", conclusion: summary.replace(/\s+/g, " ").trim() });

type Reply = RoutineFile["reply"];

export type CloudFolderRoutineTrigger =
	| {
			readonly kind: "schedule";
			readonly intervalMinutes: number;
			readonly startAt?: string;
			readonly weekdays?: readonly string[];
			readonly localTime?: string;
			readonly timeZone?: string;
			readonly replyPolicy: Reply;
	  }
	| {
			readonly kind: "once";
			readonly at?: string;
			readonly after?: string;
			readonly timeZone: string;
			readonly replyPolicy: Reply;
	  }
	| {
			readonly kind: "listener";
			readonly source: "company-file";
			readonly path: string;
			readonly match: "exact" | "subtree";
			readonly timeZone: string;
			readonly replyPolicy: Reply;
	  }
	| {
			readonly kind: "listener";
			readonly source: "event";
			readonly hookId: string;
			readonly only?: readonly string[];
			readonly timeZone: string;
			readonly replyPolicy: Reply;
	  }
	| {
			readonly kind: "listener";
			readonly source: "code-change";
			readonly repo: string;
			readonly events: readonly RoutineCodeChangeEvent[];
			readonly paths?: readonly string[];
			readonly timeZone: string;
			readonly replyPolicy: Reply;
	  }
	| {
			readonly kind: "listener";
			readonly source: "app-unhealthy";
			readonly site: string;
			readonly timeZone: string;
			readonly replyPolicy: Reply;
	  }
	| {
			readonly kind: "listener";
			readonly source: "data-change";
			readonly database: string;
			readonly tables?: readonly string[];
			readonly operations?: readonly RoutineDataChangeOperation[];
			readonly timeZone: string;
			readonly replyPolicy: Reply;
	  };

export interface CloudFolderRoutineListing {
	readonly routineKey?: string;
	readonly cursor?: string;
}

export interface CloudFolderRoutineUpsert {
	readonly action: "upsert";
	readonly operationKey: string;
	readonly routineKey: string;
	readonly title: string;
	readonly intent: string;
	readonly trigger: CloudFolderRoutineTrigger;
	readonly checkBeforeWake?: RoutineCheckBeforeWake;
	readonly expiresAt?: string;
	readonly maxOccurrences?: number;
	readonly quietHours?: { readonly start: string; readonly end: string; readonly timeZone: string };
	readonly effort?: CompanyStateEffort;
}

export type CloudFolderRoutineChange =
	| CloudFolderRoutineUpsert
	| { readonly action: "pause" | "resume" | "remove"; readonly operationKey: string; readonly routineKey: string }
	| {
			readonly action: "conclude";
			readonly operationKey: string;
			readonly routineKey: string;
			readonly summary: string;
	  };

interface Current {
	readonly entry: CloudCompanyFolderFileEntry;
	readonly text: string;
	readonly routine: RoutineFile;
}

const instant = (value: string) => canonicalCompanyStateInstant(value) ?? value;

function upsertFile(request: CloudFolderRoutineUpsert, id: string, current: RoutineFile | null, now: number) {
	const given = request.trigger;
	let trigger: RoutineTrigger;
	let timezone: string | null;
	if (given.kind === "once") {
		const kept =
			current?.trigger.when === "once" && Date.parse(current.trigger.at) > now ? current.trigger.at : undefined;
		const at = instant(given.at ?? kept ?? new Date(now).toISOString());
		trigger = given.after === undefined ? { when: "once", at } : { when: "once", at, after: given.after };
		timezone = given.timeZone;
	} else if (given.kind === "listener") {
		if (given.source === "event") {
			trigger = { when: "event", hook: given.hookId, only: given.only ? [...given.only] : null };
		} else if (given.source === "code-change") {
			trigger = {
				when: "code-change",
				repo: given.repo,
				events: [...given.events],
				paths: given.paths ? [...given.paths] : null,
			};
		} else if (given.source === "app-unhealthy") {
			trigger = { when: "app-unhealthy", site: given.site };
		} else if (given.source === "data-change") {
			trigger = {
				when: "data-change",
				database: given.database,
				tables: given.tables ? [...given.tables] : null,
				operations: given.operations ? [...given.operations] : null,
			};
		} else {
			trigger = { when: "file-change", watch: given.path, match: given.match };
		}
		timezone = given.timeZone;
	} else if (given.weekdays) {
		trigger = {
			when: "weekly",
			days: given.weekdays.map((day) => day.slice(0, 3) as RoutineDay),
			time: given.localTime ?? "",
			starts: given.startAt === undefined ? null : instant(given.startAt),
		};
		timezone = given.timeZone ?? null;
	} else {
		trigger = {
			when: "every",
			minutes: given.intervalMinutes,
			starts: given.startAt === undefined ? null : instant(given.startAt),
		};
		timezone = null;
	}
	return writeRoutineFile({
		id,
		title: request.title,
		status: "active",
		trigger,
		...(request.checkBeforeWake === undefined ? {} : { checkBeforeWake: request.checkBeforeWake }),
		timezone,
		ends: request.expiresAt === undefined ? null : instant(request.expiresAt),
		runs: request.maxOccurrences ?? null,
		quiet: request.quietHours
			? { start: request.quietHours.start, end: request.quietHours.end, timezone: request.quietHours.timeZone }
			: null,
		effort: request.effort ?? current?.effort ?? "medium",
		reply: given.replyPolicy,
		conclusion: null,
		instructions: request.intent,
	});
}

function parsed(path: string, text: string): { routine: RoutineFile | null; problems: readonly { message: string }[] } {
	const result = parseCompanyStateFile(path, text);
	if (!result) return { routine: null, problems: [{ message: `${path} is not a company state file` }] };
	if (!result.ok) return { routine: null, problems: result.problems };
	return result.file.kind === "routine"
		? { routine: result.file, problems: [] }
		: { routine: null, problems: [{ message: `${path} is not a routine` }] };
}

function shown(routine: CloudCompanyFolderRoutine) {
	const { kind: _kind, id: _id, ...file } = routine.file ?? {};
	return {
		routineKey: routine.routineKey,
		path: routine.path,
		status: routine.status,
		...(routine.pauseReason ? { pauseReason: routine.pauseReason } : {}),
		...(routine.refusal ? { refusal: routine.refusal } : {}),
		...(routine.claude ? { claude: routine.claude } : {}),
		nextRunAt: routine.nextRunAt,
		runsUsed: routine.occurrences,
		file: routine.file ? file : null,
		...(routine.instructionsTruncated ? { instructionsTruncated: true } : {}),
	};
}

const RESUME_ON_CLAUDE =
	"This routine runs on a Claude login, and this run does not: switch it on in a conversation on Claude, or tell the member to do it in your Routines.";

function waitingOnClaude({ own, state }: CloudCompanyFolderRoutineClaude, paused: boolean): string | null {
	const login = own ? "the member's Claude login" : "its owner's Claude login";
	if (state === "off")
		return "It cannot run: Claude pays for no routines in this company right now. Tell the member, who can choose another login for it in your Routines.";
	if (state === "ended" || (paused && state === "sign_in"))
		return own
			? "It cannot run: the member's Claude login no longer pays for it. Tell them to sign in to Claude in Settings; then resume it."
			: "It cannot run: the Claude login that paid for it no longer does. Its owner can sign in to Claude in Settings and switch it on, or a member can choose their own login for it in your Routines.";
	if (paused)
		return own
			? "It is paused, and the member's Claude login pays for it: resume it if it should still run."
			: "It is paused: only its owner can switch it on, or a member can choose their own login for it in your Routines.";
	if (state === "sign_in")
		return `It waits until ${login} is signed in again in Settings, and then goes on by itself: tell the member.`;
	return state === "used_up" ? `It waits until the limit of ${login} resets, and then goes on by itself.` : null;
}

function refusedRuns(refusal: string | undefined): string {
	switch (refusal) {
		case undefined:
		case "chatgpt":
			return "It is paused because ChatGPT refused its last runs, so the subscription behind its login may have ended: tell the member, and resume it once the login works again.";
		case "model_not_allowed":
			return "It is paused because the Claude organisation of the account that pays does not allow its model: tell the member to ask the organisation's admin, and resume it once the model is allowed. Signing in again does not help.";
		case "key_no_access":
			return "It is paused because the Claude API key that pays can't use its model: tell the member to check at Anthropic what the key may use, and resume it once the key can use it.";
		case "organisation_settings":
			return "It is paused because the settings of the Claude organisation of the account that pays do not allow Claude to work here: tell the member to ask the organisation's admin, and resume it once they allow it.";
		default:
			return "It is paused because the account that pays refused its last runs: tell the member to check that account in Settings, and resume it once it works again.";
	}
}

function waiting(routine: CloudCompanyFolderRoutine): string | null {
	const loginPause = routine.pauseReason === "needs_model_account" || routine.pauseReason === "authorization_failed";
	if (routine.claude && (routine.status === "active" || (routine.status === "paused" && loginPause)))
		return waitingOnClaude(routine.claude, routine.status === "paused");
	if (routine.status !== "paused") return null;
	if (routine.pauseReason === "needs_model_account")
		return "It waits: no model account of the member you work for allows unattended runs yet. Tell the member it is a one-time account setting; the routine starts once it is on.";
	if (routine.pauseReason === "authorization_failed")
		return "It is paused because its model account stopped working: tell the member, and resume it once the account works again.";
	if (routine.pauseReason === "provider_refused")
		return `${refusedRuns(routine.refusal)} A member with another login can also choose that one for it in your Routines.`;
	if (routine.pauseReason === "member") return "A member stopped it: resume it only if they want it back.";
	if (routine.pauseReason === "agent_archived")
		return "It was paused when its agent was archived: once the agent is active again, resume it if it should still run.";
	return null;
}

export class CloudFolderRoutines {
	readonly #folder: CloudCompanyFolderClient;
	readonly #operations: CloudNativeToolOperations;
	readonly #identity: CloudNativeToolIdentity;
	readonly #routines: string;
	readonly #ownRoutineId: string | undefined;

	constructor(options: {
		folder: CloudCompanyFolderClient;
		operations: CloudNativeToolOperations;
		identity: CloudNativeToolIdentity;
		handle: string;
		ownRoutineId?: string;
	}) {
		this.#folder = options.folder;
		this.#operations = options.operations;
		this.#identity = options.identity;
		this.#routines = osPath(`agents/${options.handle}/routines`);
		this.#ownRoutineId = options.ownRoutineId;
	}

	path(routineKey: string): string {
		if (
			!CLOUD_FOLDER_ROUTINE_NAME.test(routineKey) ||
			Buffer.byteLength(routineKey) > CLOUD_FOLDER_ROUTINE_NAME_BYTES
		)
			throw new CloudToolArgumentRefusal(
				"In this company a routineKey is the routine's file name: lowercase letters, digits and single hyphens, at most 64 characters",
			);
		return `${this.#routines}/${routineKey}.md`;
	}

	check(request: CloudFolderRoutineChange): void {
		const path = this.path(request.routineKey);
		if (request.action === "conclude") {
			const { problems } = parsed(path, concludedFile(PLACEHOLDER_FILE, request.summary));
			if (problems.length) throw new CloudToolArgumentRefusal(invalidMessage(problems, INVALID));
			return;
		}
		if (request.action !== "upsert") return;
		if (request.expiresAt !== undefined && Date.parse(request.expiresAt) <= Date.now())
			throw new CloudToolArgumentRefusal("expiresAt has already passed: choose a later end, or leave it out");
		const { problems } = parsed(path, upsertFile(request, PLACEHOLDER_ID, null, Date.now()));
		if (problems.length) throw new CloudToolArgumentRefusal(invalidMessage(problems, INVALID));
	}

	async list(
		request: CloudFolderRoutineListing,
		context: CloudToolContext,
		fits: (text: string) => boolean,
	): Promise<CloudToolContent> {
		let page: Awaited<ReturnType<CloudCompanyFolderClient["agentRoutines"]>>;
		try {
			page = await this.#folder.agentRoutines(
				request.routineKey !== undefined
					? { routineKey: request.routineKey }
					: request.cursor !== undefined
						? { cursor: request.cursor }
						: {},
				context.signal,
			);
		} catch (error) {
			return unavailable(error, "read");
		}
		const routines = page.routines.map(shown);
		const render = (count: number) => {
			const left = page.moreRoutines + page.routines.length - count;
			const listed = routines.slice(0, count);
			return cloudToolJsonText({
				schema: "qorpera.agent-routines/v2",
				runId: this.#identity.runId,
				routines: listed,
				moreRoutines: left,
				nextCursor: left === 0 ? null : (page.routines[count - 1]?.cursor ?? null),
				...(listed.some((routine) => routine.instructionsTruncated) ? { next: CUT } : {}),
			});
		};
		const fitted = fitListCount(page.routines.length, render, fits);
		const count = fitted.count;
		const first = routines[0];
		const whole = typeof first?.file?.instructions === "string" ? Array.from(first.file.instructions) : null;
		if (first?.file && whole && !fits(fitted.text)) {
			const cut = (length: number) => {
				routines[0] = {
					...first,
					file: { ...first.file, instructions: whole.slice(0, length).join("") },
					instructionsTruncated: true,
				};
			};
			let low = 0;
			let high = whole.length;
			let bestText: string | null = null;
			while (low < high) {
				const middle = Math.ceil((low + high) / 2);
				cut(middle);
				const candidate = render(count);
				if (fits(candidate)) {
					low = middle;
					bestText = candidate;
				} else {
					high = middle - 1;
				}
			}
			if (bestText !== null) return { kind: "text", value: bestText };
			cut(low);
			return { kind: "text", value: render(count) };
		}
		return { kind: "text", value: fitted.text };
	}

	async change(
		request: CloudFolderRoutineChange,
		context: CloudToolContext,
	): Promise<{ content: CloudToolContent; concluded: boolean }> {
		const signal = context.signal;
		const { routineKey } = request;
		const path = this.path(routineKey);
		if (!this.#operations.completesFolderCommits) throw new Error("This run cannot complete folder writes");
		let found: Awaited<ReturnType<CloudCompanyFolderClient["readText"]>>;
		let routinesDirEntry: Awaited<ReturnType<typeof readFolderEntry>> | undefined;
		let indexResult: PromiseSettledResult<Awaited<ReturnType<CloudCompanyFolderClient["agentRoutines"]>>> | undefined;
		if (request.action === "upsert") {
			const [foundResult, dirResult] = await Promise.allSettled([
				readStructuredFolderText(this.#folder, path, COMPANY_STATE_FILE_MAX_BYTES, signal, UNREADABLE, "saved"),
				readFolderEntry(this.#folder, this.#routines, signal, "saved"),
			]);
			if (foundResult.status === "rejected") throw foundResult.reason;
			found = foundResult.value;
			if (!found) {
				if (dirResult.status === "rejected") throw dirResult.reason;
				routinesDirEntry = dirResult.value;
			}
		} else {
			const [foundResult, settledIndex] = await Promise.allSettled([
				readStructuredFolderText(this.#folder, path, COMPANY_STATE_FILE_MAX_BYTES, signal, UNREADABLE, "saved"),
				this.#folder.agentRoutines({ routineKey }, signal),
			]);
			if (foundResult.status === "rejected") throw foundResult.reason;
			found = foundResult.value;
			indexResult = settledIndex;
		}
		let current: Current | null = null;
		if (found) {
			const { routine } = parsed(path, found.text);
			if (!routine) throw new CloudToolRefusal(UNREADABLE);
			current = { entry: found.entry, text: found.text, routine };
		}
		let indexed: CloudCompanyFolderRoutine | null = null;
		if (current) {
			let indexPage: Awaited<ReturnType<CloudCompanyFolderClient["agentRoutines"]>>;
			if (indexResult) {
				if (indexResult.status === "rejected") unavailable(indexResult.reason, "saved");
				indexPage = indexResult.value;
			} else {
				try {
					indexPage = await this.#folder.agentRoutines({ routineKey }, signal);
				} catch (error) {
					return unavailable(error, "saved");
				}
			}
			indexed = indexPage.routines.find((routine) => routine.routineId === current.routine.id) ?? null;
		}
		const unchanged = (next: string, concluded = false) => ({
			content: {
				kind: "text" as const,
				value: cloudToolJsonText({
					schema: "qorpera.agent-routine-receipt/v2",
					runId: this.#identity.runId,
					action: request.action,
					outcome: "unchanged",
					routine: indexed ? shown(indexed) : { routineKey, path },
					next,
				}),
			},
			concluded,
		});
		const platformPause = indexed?.status === "paused" && PLATFORM_PAUSES.has(indexed.pauseReason ?? "");
		let text: string;
		if (request.action === "upsert") {
			text = upsertFile(
				request,
				current?.routine.id ?? hashedId("qorpera.folder-routine/v1", this.#identity.runId, request.operationKey),
				current?.routine ?? null,
				Date.now(),
			);
			const made = parsed(path, text);
			if (!made.routine) throw new CloudToolRefusal(invalidMessage(made.problems, INVALID));
			if (current && JSON.stringify(made.routine) === JSON.stringify(current.routine))
				return unchanged(
					platformPause
						? "Nothing to change: the routine already reads like this. To switch it back on, use resume."
						: indexed?.status === "expired"
							? "Nothing to change: the routine already reads like this, and it has ended. To restart it, save it with a later end or more runs."
							: "Nothing to change: the routine already reads like this.",
				);
		} else {
			if (!current) {
				if (request.action === "remove")
					return unchanged("Nothing to change: there is no routine with that routineKey.");
				throw new CloudToolRefusal(MISSING);
			}
			const own = current.routine.id === this.#ownRoutineId;
			const status = current.routine.status;
			if (request.action === "pause") {
				if (own)
					throw new CloudToolRefusal(
						"This is the routine you are running: pausing it would stop this run. Conclude it instead.",
					);
				if (status === "paused") return unchanged("Nothing to change: the routine is already paused.");
				if (status === "concluded")
					throw new CloudToolRefusal("That routine is concluded: save it again (upsert) to restart it");
				text = setCompanyStateSettings(current.text, { status: "paused" });
			} else if (request.action === "resume") {
				if (status === "concluded")
					throw new CloudToolRefusal("That routine is concluded: save it again (upsert) to restart it");
				if (indexed?.status === "expired")
					throw new CloudToolRefusal(
						"That routine has ended: save it again (upsert) with a later end or more runs to restart it",
					);
				if (status === "active" && !platformPause)
					return unchanged("Nothing to change: the routine is already on.");
				text = status === "paused" ? setCompanyStateSettings(current.text, { status: "active" }) : current.text;
			} else if (request.action === "conclude") {
				if (status === "concluded") return unchanged("Nothing to change: the routine is already concluded.", true);
				text = concludedFile(current.text, request.summary);
			} else {
				if (own)
					throw new CloudToolRefusal(
						"This is the routine you are running: removing it would stop this run. Conclude it instead.",
					);
				text = "";
			}
		}
		const actionReviewId = context.actionReviewId;
		const units: CloudCompanyFolderUnit[] = [];
		if (!current && !(routinesDirEntry ?? (await readFolderEntry(this.#folder, this.#routines, signal, "saved"))))
			units.push({ op: "mkdir", path: this.#routines });
		units.push(
			request.action === "remove" && current
				? { op: "delete", path, expectedVersion: current.entry.version }
				: {
						op: "write",
						path,
						content: { text, mediaType: "text/markdown" },
						...(current ? { expectedVersion: current.entry.version } : {}),
					},
		);
		if (request.action === "upsert" || request.action === "resume") {
			let prepared: Awaited<ReturnType<CloudCompanyFolderClient["prepareRoutineLogin"]>>;
			try {
				prepared = await this.#folder.prepareRoutineLogin(signal);
			} catch (error) {
				return unavailable(error, "saved");
			}
			if ("refused" in prepared)
				throw new CloudToolRefusal(
					prepared.refused === "acknowledgement"
						? "This conversation needs your first reply before any work: answer the member, then call again"
						: prepared.refused === "final"
							? "This run already sent its final reply, so it starts no more work"
							: "The company's work is paused, so nothing can be saved now",
				);
			if (request.action === "resume" && prepared.login === null)
				return unchanged(
					indexed?.claude
						? `Nothing was changed. ${indexed.claude.own && (indexed.claude.state === "ok" || indexed.claude.state === "used_up") ? RESUME_ON_CLAUDE : waitingOnClaude(indexed.claude, true)}`
						: "Nothing was changed: no model account of the member you work for allows unattended runs yet, so the routine stays as it is. Tell the member it is a one-time account setting, then resume it again.",
				);
		}
		const content = await this.#operations.execute({
			operation: {
				tool: "manage_routine",
				toolVersion: TOOL_VERSION,
				logicalOperationKey: `routine:${request.operationKey}`,
				arguments: JSON.parse(JSON.stringify(request)) as JsonValue,
				target: { path },
				requiresCompanyRevision: true,
			},
			authorize: async () => {},
			refused: folderWriterRefusal,
			perform: async (_operation, { receiptId, signal: performSignal }) => {
				let committed: Awaited<ReturnType<CloudCompanyFolderClient["commit"]>>;
				if (actionReviewId) {
					const staged = await this.#folder.stage(units, performSignal);
					const reviewId = await this.#folder.recordReview(
						{ actionReviewId, tool: "manage_routine", argumentSha256: context.argumentSha256 },
						staged,
						performSignal,
					);
					committed = await this.#folder.commitStaged(
						`routine-file:${request.operationKey}`,
						staged,
						{ reviewId, receiptId },
						performSignal,
					);
				} else {
					committed = await this.#folder.commit(
						`routine-file:${request.operationKey}`,
						units,
						{ receiptId },
						performSignal,
					);
				}
				const written = committed.units.at(-1);
				if (!written) throw new Error("Company folder commit answered no unit");
				const saved = written.outcome === "saved";
				const output = cloudToolJsonText({
					schema: "qorpera.agent-routine-receipt/v2",
					runId: this.#identity.runId,
					receiptId,
					action: request.action,
					outcome: written.outcome,
					...(written.reason ? { reason: written.reason } : {}),
					...(written.problems.length ? { problems: written.problems } : {}),
					routine: {
						routineKey,
						path,
						...(saved && request.action !== "remove" ? { version: written.version } : {}),
					},
					next: saved
						? request.action === "remove"
							? "The routine is removed, and its name is free again."
							: request.action === "upsert"
								? "Saved: tell the member what you set up or changed."
								: request.action === "conclude"
									? "Concluded: it stays listed as concluded, and saving it again restarts it."
									: request.action === "pause"
										? "Paused: it does not run until it is resumed."
										: "Switched back on."
						: written.outcome === "conflict"
							? "The routine's file changed since it was read: list it and call again with a new operationKey."
							: written.outcome === "waiting_for_review"
								? "The change waits for a member's approval: do not make it again; tell the member it is waiting for them."
								: "Nothing was saved: say why to the member, or correct the arguments and call again with a new operationKey.",
				});
				return { content: { kind: "text", value: output }, folderCommitId: committed.commitId };
			},
			signal,
			...(context.observation ? { observation: context.observation } : {}),
		});
		const value = JSON.parse(content.kind === "text" ? content.value : "{}") as Record<string, unknown>;
		const concluded = request.action === "conclude" && value.outcome === "saved";
		if (value.outcome !== "saved" || request.action === "remove") return { content, concluded };
		const now = await this.#folder
			.agentRoutines({ routineKey }, signal)
			.then((page) => page.routines[0] ?? null)
			.catch(() => undefined);
		return {
			content: {
				kind: "text",
				value: cloudToolJsonText({
					...value,
					...(now ? { routine: shown(now) } : {}),
					next:
						now === undefined
							? "Saved. List it (manage_routine list with this routineKey) to see how it runs now."
							: ((now && waiting(now)) ?? value.next),
				}),
			},
			concluded,
		};
	}
}
