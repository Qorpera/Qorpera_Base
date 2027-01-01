import { createHash } from "node:crypto";
import { CODING_GUEST } from "@qorpera/contracts";
import { withTimeoutScope } from "./abort-scope.ts";
import { CODING_SECRET_MASK_MINIMUM_BYTES, CodingSecretMask } from "./coding-secret-mask.ts";

const MAX_SESSION_COMMANDS = 1024;
export const THREAD_SECRETS_FRESH_MS = 30_000;
export const THREAD_SECRETS_KEPT_MS = 120_000;
const THREAD_SECRETS_ASK_MS = 3_000;
const THREAD_SECRETS_RETRY_MS = 5_000;
const THREAD_SECRETS_WAIT_MS = 20_000;

export type CodingCommandKind = "command" | "terminal" | "install";
export type CodingSecretScope = "all" | "build" | "test" | "runtime";
export type CodingSecretTargetEnv = "all" | "dev" | "test" | "prod";

export interface ScopedEnvironmentEntry {
	readonly name: string;
	readonly value: string;
	readonly scope: CodingSecretScope;
	readonly targetEnv: CodingSecretTargetEnv;
	readonly sensitive?: boolean;
}

export interface FilteredScopedEnvironment {
	readonly secrets: Readonly<Record<string, string>>;
	readonly config: Readonly<Record<string, string>>;
}

export interface CodingCommandSecretMask {
	push(chunk: Uint8Array): Uint8Array;
	end(): Uint8Array;
	pending(): number;
	masked(): number | null;
	resume(masked: number | null): void;
	maskText?(text: string): string;
	maskBytes?(bytes: Uint8Array): Uint8Array;
}

export interface CodingCommandSecretRequest {
	readonly companyId: string;
	readonly workerId: string;
	readonly machineId: string;
	readonly commandId: string;
	readonly kind: CodingCommandKind;
	readonly vaultEnvVersion?: string;
}

export interface CodingSecretsRefused {
	readonly repository: string;
	readonly why: CodingRepositoryRefused["why"];
	readonly hadSecrets: boolean;
}

export interface CodingResolvedSecrets {
	readonly environment: Readonly<Record<string, string>>;
	mask(): CodingCommandSecretMask;
	holds?(): boolean;
	readonly refused?: {
		readonly of: readonly CodingSecretsRefused[];
		tell(): readonly CodingSecretsRefused[];
	};
}

export interface CodingCommandSecrets {
	resolve(request: CodingCommandSecretRequest, signal: AbortSignal, again?: boolean): Promise<CodingResolvedSecrets>;
	mask?(): () => CodingCommandSecretMask;
	output(request: CodingCommandSecretRequest, signal: AbortSignal): Promise<(() => CodingCommandSecretMask) | null>;
	accepted(request: CodingCommandSecretRequest): void;
}

export const noCodingCommandSecrets: CodingCommandSecrets = Object.freeze({
	async resolve() {
		return { environment: Object.freeze({}), mask: () => new CodingSecretMask().stream() };
	},
	async output() {
		return () => new CodingSecretMask().stream();
	},
	accepted() {},
});

export interface CodingEnvironmentScope {
	readonly companyId: string;
	readonly workerId: string;
	readonly leaseToken: string;
	readonly vaultEnvVersion?: string;
	readonly repository?: string;
}

export interface CodingSecretRepositories {
	readonly things: readonly string[];
	readonly home: boolean;
}

export interface CodingEnvironmentAnswer {
	readonly environment: Readonly<Record<string, string>>;
	readonly mask: readonly string[];
	readonly secretIds?: Readonly<Record<string, string>>;
	readonly notReleased?: Readonly<Record<string, string>>;
}

export class CodingSessionRefused extends Error {
	constructor() {
		super("CODING_ENVIRONMENT_UNAVAILABLE");
	}
}

export class CodingRepositoryRefused extends Error {
	readonly repository: string;
	readonly why: "taken_off" | "not_granted";
	constructor(repository: string, why: "taken_off" | "not_granted") {
		super("CODING_ENVIRONMENT_UNAVAILABLE");
		this.repository = repository;
		this.why = why;
	}
}

export interface CodingEnvironmentSource {
	environment(scope: CodingEnvironmentScope, signal: AbortSignal): Promise<CodingEnvironmentAnswer>;
}

type Environment = Readonly<Record<string, string>>;

interface CommandRef {
	readonly envHash: string;
	accepted: boolean;
}

interface CachedEnvironment {
	readonly version: string;
	readonly envHash: string;
	readonly environment: Environment;
	readonly history: readonly string[];
}

interface Session {
	readonly commands: Map<string, CommandRef>;
	readonly envByHash: Map<string, Environment>;
	readonly values: Set<string>;
	cached?: CachedEnvironment;
	turn?: TurnSecrets;
}

interface TurnSecrets {
	readonly leaseToken: string;
	readonly had: Map<string, { readonly ids: Readonly<Record<string, string>>; readonly served: boolean }>;
	readonly told: Set<string>;
	memory: TurnMemory;
}

interface TurnMemory {
	readonly kept: Map<string, { readonly answer: VaultAnswer; readonly at: number; askedAt: number }>;
	readonly asking: Map<string, { readonly answered: Promise<void>; readonly since: number }>;
}

const turnMemory = (): TurnMemory => ({ kept: new Map(), asking: new Map() });

function keep({ kept }: TurnMemory, repository: string | undefined, answer: VaultAnswer, at: number): void {
	const stored = kept.get(repository ?? "");
	if (!stored || stored.at <= at) kept.set(repository ?? "", { answer, at, askedAt: at });
}

type VaultAnswer = CodingEnvironmentAnswer | CodingRepositoryRefused;

type TurnAnswer = CodingEnvironmentAnswer & {
	readonly refused?: readonly CodingSecretsRefused[];
	readonly holds?: () => boolean;
};

interface Machine {
	readonly sessions: Map<string, Session>;
	readonly released: Set<string>;
	readonly history: Set<string>;
	readonly mask: CodingSecretMask;
}

function environmentHash(environment: Environment): string {
	const entries = Object.entries(environment).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function touchSessionCommand(session: Session, commandId: string, ref: CommandRef): void {
	session.commands.delete(commandId);
	session.commands.set(commandId, ref);
}

function recordSessionCommand(session: Session, commandId: string, envHash: string): void {
	const existing = session.commands.get(commandId);
	if (existing) {
		touchSessionCommand(session, commandId, existing);
		return;
	}
	if (session.commands.size >= MAX_SESSION_COMMANDS) {
		const oldest = session.commands.keys().next().value;
		if (oldest !== undefined) session.commands.delete(oldest);
	}
	session.commands.set(commandId, { envHash, accepted: false });
}

export class CodingMachineCommandSecrets {
	readonly #source: CodingEnvironmentSource;
	readonly #machines = new Map<string, Machine>();
	readonly #answered = new Set<string>();
	readonly #now: () => number;
	constructor(source: CodingEnvironmentSource, options: { readonly now?: () => number } = {}) {
		this.#source = source;
		this.#now = options.now ?? (() => performance.now());
	}

	session(
		machineId: string,
		scope: CodingEnvironmentScope,
		repositories?: CodingSecretRepositories,
	): CodingCommandSecrets {
		const session = this.#session(machineId, scope.workerId);
		const asked = Object.freeze({
			companyId: scope.companyId,
			workerId: scope.workerId,
			leaseToken: scope.leaseToken,
			...(scope.vaultEnvVersion === undefined ? {} : { vaultEnvVersion: scope.vaultEnvVersion }),
		});
		return {
			resolve: (request, signal, again) => {
				if (again && !session.commands.get(request.commandId)?.accepted) session.commands.delete(request.commandId);
				return this.#resolve(machineId, asked, session, request, signal, repositories);
			},
			mask: () => {
				const { mask } = this.#activeMachine(machineId, asked, session);
				return () => mask.stream();
			},
			output: (request, signal) => this.#output(machineId, asked, session, request, signal),
			accepted: (request) => {
				this.#check(machineId, asked, request);
				const ref = session.commands.get(request.commandId);
				if (ref) {
					ref.accepted = true;
					touchSessionCommand(session, request.commandId, ref);
				}
			},
		};
	}

	async publication(machineId: string, scope: CodingEnvironmentScope, signal: AbortSignal): Promise<CodingSecretMask> {
		const session = this.#session(machineId, scope.workerId);
		const asked = Object.freeze({
			companyId: scope.companyId,
			workerId: scope.workerId,
			leaseToken: scope.leaseToken,
		});
		signal.throwIfAborted();
		const answer = await this.#source.environment(asked, signal);
		signal.throwIfAborted();
		const machine = this.#activeMachine(machineId, asked, session);
		const envValues = Object.values(answer.environment);
		checkMaskValues(envValues);
		checkMaskValues(answer.mask);
		// WHY: Publication's own environment values are not kept on the machine, so they are added only to a clone.
		for (const value of answer.mask) {
			machine.history.add(value);
			machine.mask.add(value);
		}
		const mask = machine.mask.clone();
		for (const value of envValues) mask.add(value);
		return mask;
	}

	release(machineId: string, workerId: string): void {
		const machine = this.#machines.get(machineId);
		const session = machine?.sessions.get(workerId);
		if (!machine || !session) return;
		session.cached = undefined;
		machine.sessions.delete(workerId);
		if (machine.sessions.size === 0) {
			this.#machines.delete(machineId);
			this.#answered.delete(machineId);
			return;
		}
		for (const value of session.values) machine.released.add(value);
	}

	// WHY: Every attachment on the machine already ended in SQL; like an executor restart, the next attach asks the vault again.
	releaseMachine(machineId: string): void {
		this.#machines.delete(machineId);
		this.#answered.delete(machineId);
	}

	async attached(
		machineId: string,
		scope: CodingEnvironmentScope,
		signal: AbortSignal,
		repositories?: CodingSecretRepositories,
	): Promise<void> {
		const session = this.#session(machineId, scope.workerId);
		const asked = Object.freeze({
			companyId: scope.companyId,
			workerId: scope.workerId,
			leaseToken: scope.leaseToken,
		});
		signal.throwIfAborted();
		const answer = await this.#environment(asked, session, repositories, signal);
		signal.throwIfAborted();
		const machine = this.#activeMachine(machineId, asked, session);
		const kept = [...Object.values(answer.environment), ...answer.mask];
		checkMaskValues(kept);
		for (const value of kept) {
			machine.history.add(value);
			machine.mask.add(value);
		}
		this.#answered.add(machineId);
	}

	values(machineId: string): string[] | undefined {
		const machine = this.#machines.get(machineId);
		if (!machine || !this.#answered.has(machineId)) return undefined;
		const combined = new Set<string>([...machine.released, ...machine.history]);
		for (const session of machine.sessions.values()) {
			for (const value of session.values) combined.add(value);
		}
		return [...combined];
	}

	async #environment(
		scope: CodingEnvironmentScope,
		session: Session,
		repositories: CodingSecretRepositories | undefined,
		signal: AbortSignal,
	): Promise<TurnAnswer> {
		if (!repositories) return await this.#source.environment(scope, signal);
		if (session.turn?.leaseToken !== scope.leaseToken)
			session.turn = { leaseToken: scope.leaseToken, had: new Map(), told: new Set(), memory: turnMemory() };
		const { turn } = session;
		const { had } = turn;
		const asked = repositories.home ? [undefined, ...repositories.things] : repositories.things;
		const answers = repositories.home
			? await this.#counting(scope, turn, asked, signal)
			: await Promise.all(asked.map((repository) => this.#ownAnswer(scope, turn, repository as string, signal)));
		const { memory } = turn;
		const holds = () =>
			turn.memory === memory && asked.every((one, place) => memory.kept.get(one ?? "")?.answer === answers[place]);
		const home = repositories.home ? (answers[0] as CodingEnvironmentAnswer) : undefined;
		const things = repositories.things.map((repository, place) => {
			const given = answers[repositories.home ? place + 1 : place] as VaultAnswer;
			return given instanceof CodingRepositoryRefused
				? { repository, refused: given }
				: { repository, answer: given };
		});
		const names = new Map<string, Map<string, string | undefined>>();
		const held = new Set(things.flatMap(({ answer }) => Object.values(answer?.notReleased ?? {})));
		const add = (name: string, secretId: string, value: string | undefined) => {
			const ids = names.get(name) ?? new Map<string, string | undefined>();
			names.set(name, ids.set(secretId, ids.get(secretId) ?? value));
		};
		const mask = new Set([home, ...things.map(({ answer }) => answer)].flatMap((answer) => answer?.mask ?? []));
		for (const { repository, answer } of things) {
			if (!answer) continue;
			const { environment, secretIds, notReleased = {} } = answer;
			if (!secretIds || Object.keys(environment).some((name) => !secretIds[name]))
				throw new Error("CODING_ENVIRONMENT_UNAVAILABLE");
			had.set(repository, { ids: { ...secretIds, ...notReleased }, served: Object.keys(environment).length > 0 });
			for (const [name, value] of Object.entries(environment)) add(name, secretIds[name] as string, value);
			for (const [name, id] of Object.entries(notReleased)) add(name, id, undefined);
		}
		// WHY: what a refused repository had in this turn still counts, without a value. A name that stood for it would
		// otherwise turn into another repository's secret in the middle of the work.
		for (const { repository, refused } of things)
			if (refused) for (const [name, id] of Object.entries(had.get(repository)?.ids ?? {})) add(name, id, undefined);
		const environment: Record<string, string> = {};
		for (const [name, one] of Object.entries(home?.environment ?? {}))
			if (names.has(name)) mask.add(one);
			else environment[name] = one;
		// WHY: a name that is another secret in two repositories is left out, as the database says it to the thread. A guess
		// would run the tests of one against the data of the other.
		for (const [name, ids] of names) {
			const [[secretId, only]] = [...ids] as [[string, string | undefined]];
			if (ids.size === 1 && only !== undefined && !held.has(secretId)) environment[name] = only;
			else for (const one of ids.values()) if (one !== undefined) mask.add(one);
		}
		if (Buffer.byteLength(JSON.stringify(environment)) > CODING_GUEST.maxInputBytes)
			throw new Error("CODING_ENVIRONMENT_TOO_LARGE");
		for (const one of Object.values(environment)) mask.delete(one);
		const refused = things.flatMap(({ repository, refused: by }) =>
			by ? [{ repository, why: by.why, hadSecrets: had.get(repository)?.served === true }] : [],
		);
		return {
			environment,
			mask: [...mask],
			...(refused.length ? { refused } : {}),
			...(repositories.home ? { holds } : {}),
		};
	}

	async #ownAnswer(
		scope: CodingEnvironmentScope,
		turn: TurnSecrets,
		repository: string,
		signal: AbortSignal,
	): Promise<CodingEnvironmentAnswer> {
		const at = this.#now();
		try {
			return await this.#source.environment({ ...scope, repository }, signal);
		} catch (error) {
			if (error instanceof CodingRepositoryRefused) keep(turn.memory, repository, error, at);
			if (error instanceof CodingSessionRefused) turn.memory = turnMemory();
			throw error;
		}
	}

	// WHY: the answers are read in one step once all are there. A refusal that one command hears while another waits counts
	// for both, and nothing a caller remembered from before its own wait is used.
	async #counting(
		scope: CodingEnvironmentScope,
		turn: TurnSecrets,
		asked: readonly (string | undefined)[],
		signal: AbortSignal,
	): Promise<readonly VaultAnswer[]> {
		const { memory } = turn;
		await Promise.all(asked.map((repository) => this.#awaits(scope, turn, repository, signal)));
		if (turn.memory !== memory) throw new CodingSessionRefused();
		const at = this.#now();
		return asked.map((repository) => {
			const kept = memory.kept.get(repository ?? "");
			if (!kept || at - kept.at >= THREAD_SECRETS_KEPT_MS) throw new Error("CODING_ENVIRONMENT_UNAVAILABLE");
			return kept.answer;
		});
	}

	async #awaits(
		scope: CodingEnvironmentScope,
		turn: TurnSecrets,
		repository: string | undefined,
		signal: AbortSignal,
	): Promise<void> {
		const { memory } = turn;
		const key = repository ?? "";
		const at = this.#now();
		const last = memory.kept.get(key);
		const counts = last !== undefined && at - last.at < THREAD_SECRETS_KEPT_MS;
		if (
			last &&
			!memory.asking.has(key) &&
			at - last.askedAt < (counts ? THREAD_SECRETS_FRESH_MS : THREAD_SECRETS_RETRY_MS)
		)
			return;
		const { answered, since } = memory.asking.get(key) ?? this.#asks(scope, turn, repository);
		try {
			await withTimeoutScope(
				signal,
				counts ? THREAD_SECRETS_ASK_MS - (at - since) : THREAD_SECRETS_WAIT_MS,
				(checked) =>
					Promise.race([
						answered,
						new Promise<never>((_resolve, reject) => {
							if (checked.aborted) reject(checked.reason);
							else checked.addEventListener("abort", () => reject(checked.reason), { once: true });
						}),
					]),
			);
		} catch (error) {
			if (signal.aborted || !counts || error instanceof CodingSessionRefused) throw error;
		}
	}

	#asks(
		scope: CodingEnvironmentScope,
		turn: TurnSecrets,
		repository: string | undefined,
	): { readonly answered: Promise<void>; readonly since: number } {
		const { memory } = turn;
		const key = repository ?? "";
		const since = this.#now();
		const ask = async (): Promise<void> => {
			try {
				const answer = await withTimeoutScope(new AbortController().signal, THREAD_SECRETS_WAIT_MS, (checked) =>
					this.#source.environment(repository === undefined ? scope : { ...scope, repository }, checked),
				);
				keep(memory, repository, answer, since);
			} catch (error) {
				if (error instanceof CodingRepositoryRefused) {
					keep(memory, repository, error, since);
					return;
				}
				if (error instanceof CodingSessionRefused && turn.memory === memory) turn.memory = turnMemory();
				const last = memory.kept.get(key);
				if (last) last.askedAt = this.#now() - last.at < THREAD_SECRETS_KEPT_MS ? since : this.#now();
				throw error;
			} finally {
				memory.asking.delete(key);
			}
		};
		const asking = { answered: Promise.resolve().then(ask), since };
		asking.answered.catch(() => undefined);
		memory.asking.set(key, asking);
		return asking;
	}

	async #resolve(
		machineId: string,
		scope: CodingEnvironmentScope,
		session: Session,
		request: CodingCommandSecretRequest,
		signal: AbortSignal,
		repositories: CodingSecretRepositories | undefined,
	): Promise<CodingResolvedSecrets> {
		this.#check(machineId, scope, request);
		signal.throwIfAborted();
		const existing = session.commands.get(request.commandId);
		if (existing) {
			const environment = session.envByHash.get(existing.envHash);
			if (environment) {
				touchSessionCommand(session, request.commandId, existing);
				const machine = this.#activeMachine(machineId, scope, session);
				this.#answered.add(machineId);
				const mask = machine.mask;
				return { environment, mask: () => mask.stream() };
			}
		}
		// WHY: the version is the one of the session's own repository. It says nothing of the secrets and grants of a thread's
		// other repositories, so an answer kept under it would outlive a grant that was taken back.
		const version = repositories ? undefined : (request.vaultEnvVersion ?? scope.vaultEnvVersion);
		let environment: Environment;
		let envHash: string;
		let history: readonly string[];
		let fromCache = false;
		let refused: readonly CodingSecretsRefused[] = [];
		let holds: (() => boolean) | undefined;
		if (version !== undefined && session.cached?.version === version) {
			environment = session.cached.environment;
			envHash = session.cached.envHash;
			history = session.cached.history;
			fromCache = true;
		} else {
			if (version !== undefined) session.cached = undefined;
			const asked = await this.#environment(scope, session, repositories, signal);
			refused = asked.refused ?? [];
			holds = asked.holds;
			const frozen = Object.freeze({ ...asked.environment });
			envHash = environmentHash(frozen);
			environment = session.envByHash.get(envHash) ?? frozen;
			history = Object.freeze([...asked.mask]);
		}
		signal.throwIfAborted();
		const machine = this.#activeMachine(machineId, scope, session);
		if (!fromCache) {
			const envValues = Object.values(environment);
			checkMaskValues(envValues);
			checkMaskValues(history);
			for (const value of history) {
				machine.history.add(value);
				machine.mask.add(value);
			}
			for (const value of envValues) {
				session.values.add(value);
				machine.mask.add(value);
			}
			session.envByHash.set(envHash, environment);
			if (version !== undefined) {
				session.cached = { version, envHash, environment, history };
			}
		}
		const raced = session.commands.get(request.commandId);
		if (raced) {
			const kept = session.envByHash.get(raced.envHash);
			if (kept) environment = kept;
		} else {
			recordSessionCommand(session, request.commandId, envHash);
		}
		this.#answered.add(machineId);
		const mask = machine.mask;
		const told = session.turn?.told;
		const of = refused.filter(({ repository }) => !told?.has(repository));
		return {
			environment,
			mask: () => mask.stream(),
			...(holds ? { holds } : {}),
			...(of.length
				? {
						refused: {
							of,
							tell: () => {
								const left = of.filter(({ repository }) => !told?.has(repository));
								for (const { repository } of left) told?.add(repository);
								return left;
							},
						},
					}
				: {}),
		};
	}

	async #output(
		machineId: string,
		scope: CodingEnvironmentScope,
		session: Session,
		request: CodingCommandSecretRequest,
		signal: AbortSignal,
	): Promise<(() => CodingCommandSecretMask) | null> {
		this.#check(machineId, scope, request);
		signal.throwIfAborted();
		const ref = session.commands.get(request.commandId);
		if (!ref || !ref.accepted) return null;
		touchSessionCommand(session, request.commandId, ref);
		const machine = this.#activeMachine(machineId, scope, session);
		const mask = machine.mask;
		return () => mask.stream();
	}

	#session(machineId: string, workerId: string): Session {
		const machine: Machine = this.#machines.get(machineId) ?? {
			sessions: new Map<string, Session>(),
			released: new Set<string>(),
			history: new Set<string>(),
			mask: new CodingSecretMask(),
		};
		this.#machines.set(machineId, machine);
		const session: Session = machine.sessions.get(workerId) ?? {
			commands: new Map<string, CommandRef>(),
			envByHash: new Map<string, Environment>(),
			values: new Set<string>(),
		};
		machine.sessions.set(workerId, session);
		return session;
	}

	#check(machineId: string, scope: CodingEnvironmentScope, request: CodingCommandSecretRequest): void {
		if (
			request.machineId !== machineId ||
			request.workerId !== scope.workerId ||
			request.companyId !== scope.companyId
		)
			throw new Error("CODING_COMMAND_SECRETS_SCOPE_DIFFERS");
	}

	#activeMachine(machineId: string, scope: CodingEnvironmentScope, session: Session): Machine {
		const machine = this.#machines.get(machineId);
		if (!machine || machine.sessions.get(scope.workerId) !== session)
			throw new Error("CODING_COMMAND_SECRETS_RELEASED");
		return machine;
	}
}

function checkMaskValues(candidates: Iterable<string>): void {
	for (const value of candidates) {
		if (Buffer.byteLength(value, "utf8") < CODING_SECRET_MASK_MINIMUM_BYTES) {
			throw new RangeError(`a coding secret shorter than ${CODING_SECRET_MASK_MINIMUM_BYTES} bytes can't be masked`);
		}
	}
}
function checkConfigValues(candidates: Iterable<string>): void {
	for (const value of candidates) {
		if (typeof value !== "string" || value.includes("\0") || Buffer.byteLength(value, "utf8") > 32 * 1024) {
			throw new RangeError("a coding config value is invalid");
		}
	}
}

const SCOPED_ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const SCOPED_ENV_REFUSED_PREFIX = /^(LC|GIT|LD|DYLD|QORPERA|SSH|XDG|DOCKER|CLAUDE|CODEX)_/;
const SCOPED_ENV_RESERVED = new Set([
	"HOME",
	"PATH",
	"TMPDIR",
	"TMP",
	"TEMP",
	"USER",
	"LOGNAME",
	"SHELL",
	"PWD",
	"OLDPWD",
	"TERM",
	"COLORTERM",
	"COLUMNS",
	"LINES",
	"LANG",
	"LANGUAGE",
	"TZ",
	"BASH_ENV",
	"ENV",
	"IFS",
	"PS1",
	"PS2",
	"PS4",
	"PROMPT_COMMAND",
	"SHELLOPTS",
	"BASHOPTS",
	"CDPATH",
	"GLOBIGNORE",
	"HOSTNAME",
	"SHLVL",
	"MAIL",
	"MAILPATH",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"ALL_PROXY",
	"FTP_PROXY",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"NODE_EXTRA_CA_CERTS",
]);

function checkEnvName(name: string): void {
	if (
		typeof name !== "string" ||
		!SCOPED_ENV_NAME.test(name) ||
		SCOPED_ENV_REFUSED_PREFIX.test(name) ||
		SCOPED_ENV_RESERVED.has(name)
	) {
		throw new RangeError(`environment variable name is not allowed: ${name}`);
	}
}

export function filterScopedSecrets(
	entries: readonly ScopedEnvironmentEntry[],
	scope: Exclude<CodingSecretScope, "all">,
	targetEnv: Exclude<CodingSecretTargetEnv, "all">,
): FilteredScopedEnvironment {
	const secrets: Record<string, string> = {};
	const config: Record<string, string> = {};
	for (const entry of entries) {
		if (entry.scope !== "all" && entry.scope !== scope) continue;
		if (entry.targetEnv !== "all" && entry.targetEnv !== targetEnv) continue;
		checkEnvName(entry.name);
		if (entry.sensitive === false) {
			checkConfigValues([entry.value]);
			config[entry.name] = entry.value;
		} else {
			checkMaskValues([entry.value]);
			secrets[entry.name] = entry.value;
		}
	}
	return Object.freeze({
		secrets: Object.freeze(secrets),
		config: Object.freeze(config),
	});
}

export function buildAppSecretMask(
	secrets: Readonly<Record<string, string>>,
	history: readonly string[] = [],
): CodingSecretMask {
	const secretValues = Object.values(secrets);
	checkMaskValues(secretValues);
	checkMaskValues(history);
	const mask = new CodingSecretMask();
	for (const value of secretValues) mask.add(value);
	for (const value of history) mask.add(value);
	return mask;
}
