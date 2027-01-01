import { createHash } from "node:crypto";
import { CODING_GUEST } from "@qorpera/contracts";
import { CODING_SECRET_MASK_MINIMUM_BYTES, CodingSecretMask } from "./coding-secret-mask.ts";

const MAX_SESSION_COMMANDS = 1024;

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

export interface CodingCommandSecrets {
	resolve(
		request: CodingCommandSecretRequest,
		signal: AbortSignal,
	): Promise<{ environment: Readonly<Record<string, string>>; mask(): CodingCommandSecretMask }>;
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
	readonly of: string;
	readonly envHash: string;
	readonly environment: Environment;
	readonly history: readonly string[];
}

interface Session {
	readonly commands: Map<string, CommandRef>;
	readonly envByHash: Map<string, Environment>;
	readonly values: Set<string>;
	cached?: CachedEnvironment;
}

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
	constructor(source: CodingEnvironmentSource) {
		this.#source = source;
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
			resolve: (request, signal) => this.#resolve(machineId, asked, session, request, signal, repositories),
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

	async attached(machineId: string, scope: CodingEnvironmentScope, signal: AbortSignal): Promise<void> {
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
		repositories: CodingSecretRepositories | undefined,
		signal: AbortSignal,
	): Promise<CodingEnvironmentAnswer> {
		if (!repositories) return await this.#source.environment(scope, signal);
		const [home, ...things] = await Promise.all([
			repositories.home ? this.#source.environment(scope, signal) : undefined,
			...repositories.things.map((repository) => this.#source.environment({ ...scope, repository }, signal)),
		]);
		const values = new Map<string, Set<string>>();
		for (const thing of things)
			for (const [name, value] of Object.entries(thing?.environment ?? {}))
				values.set(name, (values.get(name) ?? new Set()).add(value));
		const environment: Record<string, string> = {};
		const mask = new Set([home, ...things].flatMap((answer) => answer?.mask ?? []));
		for (const [name, one] of Object.entries(home?.environment ?? {}))
			if (values.has(name)) mask.add(one);
			else environment[name] = one;
		// WHY: a name that means different things in two repositories is left out. A guess would run the tests of one
		// against the data of the other.
		for (const [name, all] of values) {
			const [only] = all;
			if (all.size === 1 && only !== undefined) environment[name] = only;
			else for (const one of all) mask.add(one);
		}
		if (Buffer.byteLength(JSON.stringify(environment)) > CODING_GUEST.maxInputBytes)
			throw new Error("CODING_ENVIRONMENT_TOO_LARGE");
		for (const one of Object.values(environment)) mask.delete(one);
		return { environment, mask: [...mask] };
	}

	async #resolve(
		machineId: string,
		scope: CodingEnvironmentScope,
		session: Session,
		request: CodingCommandSecretRequest,
		signal: AbortSignal,
		repositories: CodingSecretRepositories | undefined,
	): Promise<{ environment: Environment; mask(): CodingCommandSecretMask }> {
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
		const version = request.vaultEnvVersion ?? scope.vaultEnvVersion;
		const of = repositories ? JSON.stringify([repositories.home, ...repositories.things]) : "";
		let environment: Environment;
		let envHash: string;
		let history: readonly string[];
		let fromCache = false;
		if (version !== undefined && session.cached?.version === version && session.cached.of === of) {
			environment = session.cached.environment;
			envHash = session.cached.envHash;
			history = session.cached.history;
			fromCache = true;
		} else {
			if (version !== undefined) session.cached = undefined;
			const asked = await this.#environment(scope, repositories, signal);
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
				session.cached = { version, of, envHash, environment, history };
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
		return { environment, mask: () => mask.stream() };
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
