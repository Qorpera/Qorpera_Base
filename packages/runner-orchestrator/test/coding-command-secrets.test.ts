import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	buildAppSecretMask,
	type CodingCommandSecretRequest,
	type CodingCommandSecrets,
	type CodingEnvironmentAnswer,
	type CodingEnvironmentScope,
	type CodingEnvironmentSource,
	CodingMachineCommandSecrets,
	CodingRepositoryRefused,
	CodingSessionRefused,
	filterScopedSecrets,
	THREAD_SECRETS_FRESH_MS,
	THREAD_SECRETS_KEPT_MS,
} from "../src/coding-command-secrets.ts";

// 5j-4: each session attached to an executor's machine gets its vault environment from the broker, asked once for
// each command, and every mask on the machine covers the values of every session attached to it, and of one released
// while another stays.

const API_KEY = "env-value-api-key-CANARY";
const ROTATED = "env-value-api-key-ROTATED";
const OTHER_KEY = "env-value-other-session-CANARY";
const AWAY_KEY = "env-value-other-machine-CANARY";
const OLDER_KEY = "env-value-api-key-OLDER";

const signal = () => new AbortController().signal;

function masked(mask: { push(chunk: Uint8Array): Uint8Array; end(): Uint8Array }, text: string): string {
	return Buffer.concat([mask.push(new TextEncoder().encode(text)), mask.end()]).toString("utf8");
}

/** The mask a read of the command gets; the guest took the start the session resolved. */
async function readMask(secrets: CodingCommandSecrets, request: CodingCommandSecretRequest) {
	const masks = await secrets.output(request, signal());
	if (!masks) throw new Error("no mask");
	return masks();
}

/** The vault's answer: the environment, and the older values used on the machine. */
function answer(environment: Readonly<Record<string, string>>, mask: readonly string[] = []): CodingEnvironmentAnswer {
	return { environment, mask };
}

/** A broker that answers each session's environment from `answers`, by worker, with the older values in `history`. */
function fixture(
	answers: Record<string, Readonly<Record<string, string>>> = {},
	history: Record<string, readonly string[]> = {},
) {
	const environment = vi.fn<CodingEnvironmentSource["environment"]>(async (scope) => {
		const found = answers[scope.workerId];
		if (!found) throw new Error("CODING_ENVIRONMENT_UNAVAILABLE");
		return answer({ ...found }, history[scope.workerId]);
	});
	const secrets = new CodingMachineCommandSecrets({ environment });
	const companyId = randomUUID();
	const scope = (workerId = randomUUID()): CodingEnvironmentScope => ({
		companyId,
		workerId,
		leaseToken: randomUUID(),
	});
	const request = (
		machineId: string,
		at: CodingEnvironmentScope,
		commandId = randomUUID(),
	): CodingCommandSecretRequest => ({
		companyId: at.companyId,
		workerId: at.workerId,
		machineId,
		commandId,
		kind: "command",
	});
	return { environment, secrets, scope, request };
}

describe("a coding session's command secrets on its machine", () => {
	it("asks the broker once for each command, at its start, and masks its reads with that answer", async () => {
		const workerId = randomUUID();
		const f = fixture({ [workerId]: { API_KEY } });
		const machineId = randomUUID();
		const scope = f.scope(workerId);
		const request = f.request(machineId, scope);
		const started = await f.secrets.session(machineId, scope).resolve(request, signal());
		f.secrets.session(machineId, scope).accepted(request);
		expect(started.environment).toStrictEqual({ API_KEY });
		expect(Object.isFrozen(started.environment)).toBe(true);
		expect(f.environment).toHaveBeenCalledExactlyOnceWith(scope, expect.any(AbortSignal));
		expect(masked(started.mask(), `key=${API_KEY}\n`)).toBe("key=***\n");
		// Its reads, the second under a later turn's claim, are masked with the answer it started with, even once the
		// broker's answer has changed. A start again gets that answer too.
		f.environment.mockResolvedValue(answer({ API_KEY: ROTATED }));
		for (const at of [scope, f.scope(workerId)]) {
			const session = f.secrets.session(machineId, at);
			expect(masked(await readMask(session, request), `${API_KEY} ${ROTATED}`)).toBe(`*** ${ROTATED}`);
			expect((await session.resolve(request, signal())).environment).toBe(started.environment);
		}
		expect(f.environment).toHaveBeenCalledOnce();
		// A second command asks again, and gets the broker's answer now.
		const next = await f.secrets.session(machineId, scope).resolve(f.request(machineId, scope), signal());
		expect(next.environment).toStrictEqual({ API_KEY: ROTATED });
		expect(f.environment).toHaveBeenCalledTimes(2);
		// Each mask covers the values the session's commands were given.
		expect(masked(next.mask(), `${API_KEY} ${ROTATED}`)).toBe("*** ***");
		expect(masked(await readMask(f.secrets.session(machineId, scope), request), `${API_KEY} ${ROTATED}`)).toBe(
			"*** ***",
		);
	});

	it("masks the values of a session released while another stays, until the machine's last session goes", async () => {
		const mine = randomUUID();
		const other = randomUUID();
		const away = randomUUID();
		const f = fixture({ [mine]: { API_KEY }, [other]: { OTHER_KEY }, [away]: { AWAY_KEY } });
		const machineId = randomUUID();
		const theirs = f.scope(other);
		await f.secrets.session(machineId, theirs).resolve(f.request(machineId, theirs), signal());
		// A session on another machine is not covered.
		const elsewhere = randomUUID();
		const there = f.scope(away);
		await f.secrets.session(elsewhere, there).resolve(f.request(elsewhere, there), signal());
		const scope = f.scope(mine);
		const request = f.request(machineId, scope);
		const resolved = await f.secrets.session(machineId, scope).resolve(request, signal());
		f.secrets.session(machineId, scope).accepted(request);
		// Only its own values are in its environment, but root on the machine reaches the other session's.
		expect(resolved.environment).toStrictEqual({ API_KEY });
		const printed = `${API_KEY} ${OTHER_KEY} ${AWAY_KEY}`;
		expect(masked(resolved.mask(), printed)).toBe(`*** *** ${AWAY_KEY}`);
		// The other session goes. The command may have printed its value before then, in output not kept yet, so its
		// reads still mask it, and so does a command that starts later.
		f.secrets.release(machineId, other);
		expect(masked(await readMask(f.secrets.session(machineId, scope), request), printed)).toBe(`*** *** ${AWAY_KEY}`);
		const later = await f.secrets.session(machineId, scope).resolve(f.request(machineId, scope), signal());
		expect(masked(later.mask(), printed)).toBe(`*** *** ${AWAY_KEY}`);
		// The machine's last session goes: nothing of the machine is kept. Its commands' reads have no mask, and a new
		// session's masks cover only what it is given.
		f.secrets.release(machineId, mine);
		expect(await f.secrets.session(machineId, scope).output(request, signal())).toBeNull();
		const again = f.scope(mine);
		const next = await f.secrets.session(machineId, again).resolve(f.request(machineId, again), signal());
		expect(masked(next.mask(), printed)).toBe(`*** ${OTHER_KEY} ${AWAY_KEY}`);
		expect(f.environment).toHaveBeenCalledTimes(5);
	});

	it("masks the vault's older values for the machine in every session's masks, never in an environment", async () => {
		const mine = randomUUID();
		const other = randomUUID();
		const away = randomUUID();
		// The vault answers the values used on the machine before a rotation, as after an executor restart.
		const f = fixture(
			{ [mine]: { API_KEY: ROTATED }, [other]: { OTHER_KEY }, [away]: { AWAY_KEY } },
			{ [mine]: [API_KEY, OLDER_KEY] },
		);
		const machineId = randomUUID();
		const theirs = f.scope(other);
		const before = f.request(machineId, theirs);
		await f.secrets.session(machineId, theirs).resolve(before, signal());
		f.secrets.session(machineId, theirs).accepted(before);
		const elsewhere = randomUUID();
		const there = f.scope(away);
		const far = await f.secrets.session(elsewhere, there).resolve(f.request(elsewhere, there), signal());
		const scope = f.scope(mine);
		const request = f.request(machineId, scope);
		const resolved = await f.secrets.session(machineId, scope).resolve(request, signal());
		f.secrets.session(machineId, scope).accepted(request);
		expect(resolved.environment).toStrictEqual({ API_KEY: ROTATED });
		const printed = `${API_KEY} ${OLDER_KEY} ${ROTATED} ${OTHER_KEY}`;
		expect(masked(resolved.mask(), printed)).toBe("*** *** *** ***");
		// The other session's reads, and its later starts, mask them too; nothing of them goes into its environment, and
		// another machine's masks do not cover them.
		expect(masked(await readMask(f.secrets.session(machineId, theirs), before), printed)).toBe("*** *** *** ***");
		const later = await f.secrets.session(machineId, theirs).resolve(f.request(machineId, theirs), signal());
		expect(later.environment).toStrictEqual({ OTHER_KEY });
		expect(masked(later.mask(), printed)).toBe("*** *** *** ***");
		expect(masked(far.mask(), printed)).toBe(`${API_KEY} ${OLDER_KEY} ${ROTATED} ${OTHER_KEY}`);
		// A start again does not ask, and its mask still covers them; so do my reads once the other session goes.
		expect((await f.secrets.session(machineId, scope).resolve(request, signal())).environment).toBe(
			resolved.environment,
		);
		f.secrets.release(machineId, other);
		expect(masked(await readMask(f.secrets.session(machineId, scope), request), printed)).toBe("*** *** *** ***");
		expect(f.environment).toHaveBeenCalledTimes(4);
		// The machine's last session goes: its older values go with it, until an answer names them again.
		f.secrets.release(machineId, mine);
		const again = f.scope(other);
		const next = await f.secrets.session(machineId, again).resolve(f.request(machineId, again), signal());
		expect(masked(next.mask(), printed)).toBe(`${API_KEY} ${OLDER_KEY} ${ROTATED} ***`);
	});

	it("fails the ask when an older value cannot be masked, and keeps nothing of the answer", async () => {
		const workerId = randomUUID();
		const f = fixture({ [workerId]: { API_KEY } }, { [workerId]: [OLDER_KEY, "seven77"] });
		const machineId = randomUUID();
		const scope = f.scope(workerId);
		const failed = await f.secrets
			.session(machineId, scope)
			.resolve(f.request(machineId, scope), signal())
			.catch((error: unknown) => error as Error);
		expect(failed).toBeInstanceOf(RangeError);
		expect(String(failed)).not.toContain("seven77");
		// Neither the environment nor the older values of the refused answer are kept.
		f.environment.mockResolvedValueOnce(answer({ API_KEY: ROTATED }));
		const next = await f.secrets.session(machineId, scope).resolve(f.request(machineId, scope), signal());
		expect(next.environment).toStrictEqual({ API_KEY: ROTATED });
		expect(masked(next.mask(), `${API_KEY} ${OLDER_KEY} ${ROTATED}`)).toBe(`${API_KEY} ${OLDER_KEY} ***`);
	});

	it("has no mask for a command until the guest takes the start it resolved", async () => {
		const workerId = randomUUID();
		const f = fixture({ [workerId]: { API_KEY } });
		const machineId = randomUUID();
		const scope = f.scope(workerId);
		const session = f.secrets.session(machineId, scope);
		// An executor before this one started it: the values it runs with are not known here, and none is asked for.
		const before = f.request(machineId, scope);
		session.accepted(before);
		expect(await session.output(before, signal())).toBeNull();
		expect(f.environment).not.toHaveBeenCalled();
		// Resolved, but the guest's answer to the start was lost, or it refused it: the guest may run the command with an
		// earlier start's environment.
		const request = f.request(machineId, scope);
		const started = await session.resolve(request, signal());
		expect(await session.output(request, signal())).toBeNull();
		// Its answer still masks the machine's other commands.
		f.environment.mockResolvedValueOnce(answer({ API_KEY: ROTATED }));
		const next = await session.resolve(f.request(machineId, scope), signal());
		expect(masked(next.mask(), `${API_KEY} ${ROTATED}`)).toBe("*** ***");
		// A start again sends the same environment without asking. Once the guest takes it, the command's reads are masked.
		expect((await session.resolve(request, signal())).environment).toBe(started.environment);
		session.accepted(request);
		expect(masked(await readMask(session, request), `${API_KEY} ${ROTATED}`)).toBe("*** ***");
		expect(f.environment).toHaveBeenCalledTimes(2);
	});

	it("fails the call when the ask fails, and asks again next time", async () => {
		const workerId = randomUUID();
		const f = fixture({ [workerId]: { API_KEY } });
		const machineId = randomUUID();
		const scope = f.scope(workerId);
		const request = f.request(machineId, scope);
		f.environment.mockRejectedValueOnce(new Error("CODING_ENVIRONMENT_UNAVAILABLE"));
		await expect(f.secrets.session(machineId, scope).resolve(request, signal())).rejects.toThrow(
			"CODING_ENVIRONMENT_UNAVAILABLE",
		);
		const resolved = await f.secrets.session(machineId, scope).resolve(request, signal());
		expect(resolved.environment).toStrictEqual({ API_KEY });
		expect(f.environment).toHaveBeenCalledTimes(2);
		// A value too short to mask fails the ask without naming it and keeps nothing, so the next command's mask, which
		// covers every value kept on the machine, still builds.
		const short = randomUUID();
		const g = fixture({ [short]: { SHORT: "seven77" } });
		const at = g.scope(short);
		const failed = await g.secrets
			.session(machineId, at)
			.resolve(g.request(machineId, at), signal())
			.catch((error: unknown) => error as Error);
		expect(failed).toBeInstanceOf(RangeError);
		expect(String(failed)).not.toContain("seven77");
		g.environment.mockResolvedValueOnce(answer({ API_KEY }));
		const next = await g.secrets.session(machineId, at).resolve(g.request(machineId, at), signal());
		expect(next.environment).toStrictEqual({ API_KEY });
		expect(masked(next.mask(), "seven77 ok")).toBe("seven77 ok");
	});

	it("honours the abort signal, before it asks and while it asks", async () => {
		const workerId = randomUUID();
		const f = fixture({ [workerId]: { API_KEY } });
		const machineId = randomUUID();
		const scope = f.scope(workerId);
		const request = f.request(machineId, scope);
		const aborted = new AbortController();
		aborted.abort(new Error("stopped"));
		await expect(f.secrets.session(machineId, scope).resolve(request, aborted.signal)).rejects.toThrow("stopped");
		await expect(f.secrets.session(machineId, scope).output(request, aborted.signal)).rejects.toThrow("stopped");
		expect(f.environment).not.toHaveBeenCalled();
		// Aborted while the broker answers: the answer is not kept, so the next resolve asks again.
		const asking = new AbortController();
		f.environment.mockImplementationOnce(async (_scope, given) => {
			expect(given).toBe(asking.signal);
			asking.abort(new Error("stopped"));
			return answer({ API_KEY });
		});
		await expect(f.secrets.session(machineId, scope).resolve(request, asking.signal)).rejects.toThrow("stopped");
		await f.secrets.session(machineId, scope).resolve(request, signal());
		expect(f.environment).toHaveBeenCalledTimes(2);
	});

	it("checks a publication against every value kept for the machine and the session's environment asked again, with its older values", async () => {
		const mine = randomUUID();
		const other = randomUUID();
		const f = fixture({ [mine]: { API_KEY }, [other]: { OTHER_KEY } });
		const machineId = randomUUID();
		const theirs = f.scope(other);
		await f.secrets.session(machineId, theirs).resolve(f.request(machineId, theirs), signal());
		const scope = f.scope(mine);
		const request = f.request(machineId, scope);
		await f.secrets.session(machineId, scope).resolve(request, signal());
		f.secrets.session(machineId, scope).accepted(request);
		// The value changed since the command started: the publication is checked for both, under its own claim, and no
		// command keeps the new answer. The older value that answer names is checked too, and the machine's masks keep it.
		f.environment.mockResolvedValueOnce(answer({ API_KEY: ROTATED }, [OLDER_KEY]));
		const publishing = f.scope(mine);
		const mask = await f.secrets.publication(machineId, publishing, signal());
		expect(f.environment).toHaveBeenLastCalledWith(publishing, expect.any(AbortSignal));
		expect(f.environment).toHaveBeenCalledTimes(3);
		expect(masked(mask.stream(), `${API_KEY} ${ROTATED} ${OTHER_KEY} ${OLDER_KEY}`)).toBe("*** *** *** ***");
		expect(masked(await readMask(f.secrets.session(machineId, scope), request), `${ROTATED} ${OLDER_KEY}`)).toBe(
			`${ROTATED} ***`,
		);
		// A session that ran no command in this process (the executor restarted since) is checked against its
		// environment now.
		const restarted = fixture({ [mine]: { API_KEY } });
		const fresh = await restarted.secrets.publication(machineId, restarted.scope(mine), signal());
		expect(masked(fresh.stream(), `${API_KEY} ${OTHER_KEY}`)).toBe(`*** ${OTHER_KEY}`);
		// A failed ask fails it, and so does an abort or a release while it asks.
		f.environment.mockRejectedValueOnce(new Error("CODING_ENVIRONMENT_UNAVAILABLE"));
		await expect(f.secrets.publication(machineId, scope, signal())).rejects.toThrow("CODING_ENVIRONMENT_UNAVAILABLE");
		const aborted = new AbortController();
		aborted.abort(new Error("stopped"));
		await expect(f.secrets.publication(machineId, scope, aborted.signal)).rejects.toThrow("stopped");
		expect(f.environment).toHaveBeenCalledTimes(4);
		f.environment.mockImplementationOnce(async () => {
			f.secrets.release(machineId, mine);
			return answer({ API_KEY });
		});
		await expect(f.secrets.publication(machineId, scope, signal())).rejects.toThrow(
			"CODING_COMMAND_SECRETS_RELEASED",
		);
	});

	it("keeps nothing for a session released while it asked, and refuses another session's request", async () => {
		const workerId = randomUUID();
		const f = fixture({ [workerId]: { API_KEY } });
		const machineId = randomUUID();
		const scope = f.scope(workerId);
		const request = f.request(machineId, scope);
		const session = f.secrets.session(machineId, scope);
		f.environment.mockImplementationOnce(async () => {
			f.secrets.release(machineId, workerId);
			return answer({ API_KEY });
		});
		await expect(session.resolve(request, signal())).rejects.toThrow("CODING_COMMAND_SECRETS_RELEASED");
		const other = f.scope(workerId);
		const mask = (await f.secrets.session(machineId, other).resolve(f.request(machineId, other), signal())).mask();
		expect(masked(mask, API_KEY)).toBe("***");
		expect(f.environment).toHaveBeenCalledTimes(2);
		const mine = f.secrets.session(machineId, scope);
		for (const differs of [
			{ ...request, machineId: randomUUID() },
			{ ...request, workerId: randomUUID() },
			{ ...request, companyId: randomUUID() },
		]) {
			await expect(mine.resolve(differs, signal())).rejects.toThrow("CODING_COMMAND_SECRETS_SCOPE_DIFFERS");
			await expect(mine.output(differs, signal())).rejects.toThrow("CODING_COMMAND_SECRETS_SCOPE_DIFFERS");
			expect(() => mine.accepted(differs)).toThrow("CODING_COMMAND_SECRETS_SCOPE_DIFFERS");
		}
		expect(f.environment).toHaveBeenCalledTimes(2);
	});
});

describe("a coding machine's values for the folder service's save check (5j-5 (a))", () => {
	const sorted = (values: readonly string[] | undefined) => (values ? [...values].sort() : values);

	it("knows a machine's values once this process has a vault answer for it, until its last session goes", async () => {
		const mine = randomUUID();
		const other = randomUUID();
		const away = randomUUID();
		const f = fixture({ [mine]: { API_KEY }, [other]: { OTHER_KEY }, [away]: { AWAY_KEY } }, { [mine]: [OLDER_KEY] });
		const machineId = randomUUID();
		const scope = f.scope(mine);
		// Nothing asked here yet: what is known of the machine is not all.
		expect(f.secrets.values(machineId)).toBeUndefined();
		f.secrets.session(machineId, scope);
		expect(f.secrets.values(machineId)).toBeUndefined();
		// The attach asks the vault under the session's claim, so they are known before a command starts.
		await f.secrets.attached(machineId, scope, signal());
		expect(f.environment).toHaveBeenLastCalledWith(scope, expect.any(AbortSignal));
		expect(sorted(f.secrets.values(machineId))).toEqual([API_KEY, OLDER_KEY].sort());
		// Another session's command on the machine; one on another machine is not the machine's.
		const theirs = f.scope(other);
		await f.secrets.session(machineId, theirs).resolve(f.request(machineId, theirs), signal());
		const elsewhere = randomUUID();
		const there = f.scope(away);
		await f.secrets.session(elsewhere, there).resolve(f.request(elsewhere, there), signal());
		expect(sorted(f.secrets.values(machineId))).toEqual([API_KEY, OLDER_KEY, OTHER_KEY].sort());
		expect(f.secrets.values(elsewhere)).toEqual([AWAY_KEY]);
		// A session released while another stays: still masked, so still the machine's.
		f.secrets.release(machineId, other);
		expect(sorted(f.secrets.values(machineId))).toEqual([API_KEY, OLDER_KEY, OTHER_KEY].sort());
		f.secrets.release(machineId, mine);
		expect(f.secrets.values(machineId)).toBeUndefined();
		// A command's start makes them known too.
		const again = f.scope(mine);
		await f.secrets.session(machineId, again).resolve(f.request(machineId, again), signal());
		expect(sorted(f.secrets.values(machineId))).toEqual([API_KEY, OLDER_KEY].sort());
	});

	it("knows a member with no secrets as none, from the attach on", async () => {
		const workerId = randomUUID();
		const f = fixture({ [workerId]: {} });
		const machineId = randomUUID();
		await f.secrets.attached(machineId, f.scope(workerId), signal());
		expect(f.secrets.values(machineId)).toEqual([]);
	});

	it("masks the answer the attach asked for in the machine's commands, and never puts it in an environment", async () => {
		const workerId = randomUUID();
		const answers: Record<string, Readonly<Record<string, string>>> = { [workerId]: { API_KEY } };
		const f = fixture(answers);
		const machineId = randomUUID();
		const scope = f.scope(workerId);
		await f.secrets.attached(machineId, scope, signal());
		// Rotated before the first command starts: it gets the new value, and its output's mask covers both.
		answers[workerId] = { API_KEY: ROTATED };
		const resolved = await f.secrets.session(machineId, scope).resolve(f.request(machineId, scope), signal());
		expect(resolved.environment).toStrictEqual({ API_KEY: ROTATED });
		expect(masked(resolved.mask(), `${API_KEY} ${ROTATED}`)).toBe("*** ***");
		expect(sorted(f.secrets.values(machineId))).toEqual([API_KEY, ROTATED].sort());
	});

	it("keeps nothing of an attach whose ask fails, is refused by the mask, or outlives the session", async () => {
		const workerId = randomUUID();
		const f = fixture({ [workerId]: { API_KEY } });
		const machineId = randomUUID();
		const scope = f.scope(workerId);
		f.environment.mockRejectedValueOnce(new Error("CODING_ENVIRONMENT_UNAVAILABLE"));
		await expect(f.secrets.attached(machineId, scope, signal())).rejects.toThrow("CODING_ENVIRONMENT_UNAVAILABLE");
		expect(f.secrets.values(machineId)).toBeUndefined();
		f.environment.mockResolvedValueOnce(answer({ SHORT: "short" }));
		await expect(f.secrets.attached(machineId, scope, signal())).rejects.toThrow(RangeError);
		expect(f.secrets.values(machineId)).toBeUndefined();
		f.environment.mockImplementationOnce(async () => {
			f.secrets.release(machineId, workerId);
			return answer({ API_KEY });
		});
		await expect(f.secrets.attached(machineId, scope, signal())).rejects.toThrow("CODING_COMMAND_SECRETS_RELEASED");
		expect(f.secrets.values(machineId)).toBeUndefined();
		const controller = new AbortController();
		controller.abort(new Error("turn ended"));
		await expect(f.secrets.attached(machineId, scope, controller.signal)).rejects.toThrow("turn ended");
		expect(f.environment).toHaveBeenCalledTimes(3);
		expect(f.secrets.values(machineId)).toBeUndefined();
	});

	it("reuses one cached mask per machine across output reads without leaking failed or publication-only values", async () => {
		const workerId = randomUUID();
		const f = fixture({ [workerId]: { API_KEY } });
		const machineId = randomUUID();
		const scope = f.scope(workerId);
		const req = f.request(machineId, scope);
		const session = f.secrets.session(machineId, scope);
		await session.resolve(req, signal());
		session.accepted(req);
		const pubEnv = "publication-only-ephemeral-value";
		f.environment.mockResolvedValueOnce(answer({ SHORT: "short77", GOOD: pubEnv }, [OLDER_KEY]));
		await expect(f.secrets.publication(machineId, scope, signal())).rejects.toThrow(RangeError);
		expect(masked(await readMask(session, req), `${API_KEY} ${OLDER_KEY} ${pubEnv}`)).toBe(
			`*** ${OLDER_KEY} ${pubEnv}`,
		);
		f.environment.mockResolvedValueOnce(answer({ EPHEMERAL: pubEnv }, [OLDER_KEY]));
		const pubMask = await f.secrets.publication(machineId, scope, signal());
		expect(masked(pubMask.stream(), `${API_KEY} ${OLDER_KEY} ${pubEnv}`)).toBe("*** *** ***");
		for (let i = 0; i < 10; i++) {
			expect(masked(await readMask(session, req), `${API_KEY} ${OLDER_KEY} ${pubEnv}`)).toBe(`*** *** ${pubEnv}`);
		}
	});

	it("releaseMachine clears all sessions, history, and answered state for one machine without affecting others", async () => {
		const first = randomUUID();
		const second = randomUUID();
		const third = randomUUID();
		const f = fixture(
			{ [first]: { API_KEY }, [second]: { OTHER_KEY }, [third]: { AWAY_KEY } },
			{ [first]: [OLDER_KEY] },
		);
		const machineA = randomUUID();
		const machineB = randomUUID();
		await f.secrets.attached(machineA, f.scope(first), signal());
		await f.secrets.session(machineA, f.scope(second)).resolve(f.request(machineA, f.scope(second)), signal());
		await f.secrets.attached(machineB, f.scope(third), signal());
		expect(sorted(f.secrets.values(machineA))).toEqual([API_KEY, OLDER_KEY, OTHER_KEY].sort());
		expect(sorted(f.secrets.values(machineB))).toEqual([AWAY_KEY]);

		f.secrets.releaseMachine(machineA);
		expect(f.secrets.values(machineA)).toBeUndefined();
		expect(sorted(f.secrets.values(machineB))).toEqual([AWAY_KEY]);

		f.environment.mockImplementationOnce(async () => {
			f.secrets.releaseMachine(machineA);
			return answer({ API_KEY });
		});
		await expect(f.secrets.attached(machineA, f.scope(first), signal())).rejects.toThrow(
			"CODING_COMMAND_SECRETS_RELEASED",
		);
		expect(f.secrets.values(machineA)).toBeUndefined();
	});

	it("reuses version-stamped environments across commands and invalidates immediately on version change or release", async () => {
		const workerId = randomUUID();
		const machineId = randomUUID();
		const f = fixture({ [workerId]: { API_KEY } });
		const scope = f.scope(workerId);
		const versionA = "a".repeat(64);
		const versionB = "b".repeat(64);
		const req1 = { ...f.request(machineId, scope), vaultEnvVersion: versionA };
		const req2 = { ...f.request(machineId, scope), vaultEnvVersion: versionA };
		const req3 = { ...f.request(machineId, scope), vaultEnvVersion: versionB };

		const session = f.secrets.session(machineId, scope);
		const first = await session.resolve(req1, signal());
		session.accepted(req1);
		const second = await session.resolve(req2, signal());
		session.accepted(req2);
		expect(second.environment).toBe(first.environment);
		expect(f.environment).toHaveBeenCalledTimes(1);

		f.environment.mockResolvedValueOnce(answer({ API_KEY: ROTATED }));
		const third = await session.resolve(req3, signal());
		session.accepted(req3);
		expect(third.environment).toStrictEqual({ API_KEY: ROTATED });
		expect(f.environment).toHaveBeenCalledTimes(2);

		const pub = await f.secrets.publication(machineId, scope, signal());
		expect(f.environment).toHaveBeenCalledTimes(3);
		expect(masked(pub.stream(), `${API_KEY} ${ROTATED}`)).toBe("*** ***");

		f.secrets.release(machineId, workerId);
		f.environment.mockResolvedValueOnce(answer({ API_KEY }));
		const afterRelease = await f.secrets
			.session(machineId, scope)
			.resolve({ ...f.request(machineId, scope), vaultEnvVersion: versionB }, signal());
		expect(afterRelease.environment).toStrictEqual({ API_KEY });
		expect(f.environment).toHaveBeenCalledTimes(4);
	});

	it("bounds retained per-session command entries via LRU while keeping polled and concurrent in-flight starts", async () => {
		const workerId = randomUUID();
		const machineId = randomUUID();
		const f = fixture({ [workerId]: { API_KEY } });
		const scope = f.scope(workerId);
		const session = f.secrets.session(machineId, scope);
		const version = "c".repeat(64);
		const firstReq = { ...f.request(machineId, scope), vaultEnvVersion: version };
		await session.resolve(firstReq, signal());
		session.accepted(firstReq);
		const longRunningReq = { ...f.request(machineId, scope), vaultEnvVersion: version };
		await session.resolve(longRunningReq, signal());
		session.accepted(longRunningReq);
		let latestReq = firstReq;
		for (let i = 0; i < 1050; i++) {
			latestReq = { ...f.request(machineId, scope), vaultEnvVersion: version };
			await session.resolve(latestReq, signal());
			session.accepted(latestReq);
			if (i % 200 === 0) {
				expect(await session.output(longRunningReq, signal())).not.toBeNull();
			}
		}
		const inFlightA = { ...f.request(machineId, scope), vaultEnvVersion: version };
		const inFlightB = { ...f.request(machineId, scope), vaultEnvVersion: version };
		await session.resolve(inFlightA, signal());
		await session.resolve(inFlightB, signal());
		session.accepted(inFlightA);
		session.accepted(inFlightB);
		expect(f.environment).toHaveBeenCalledTimes(1);
		expect(await session.output(firstReq, signal())).toBeNull();
		expect(masked(await readMask(session, inFlightA), `a=${API_KEY}`)).toBe("a=***");
		expect(masked(await readMask(session, inFlightB), `b=${API_KEY}`)).toBe("b=***");
		expect(masked(await readMask(session, longRunningReq), `long=${API_KEY}`)).toBe("long=***");
		expect(masked(await readMask(session, latestReq), `x=${API_KEY}`)).toBe("x=***");
		expect(f.secrets.values(machineId)).toEqual([API_KEY]);
	});

	it("filters scoped secrets cleanly and allows short explicit non-sensitive config without weakening secret masking", async () => {
		const filtered = filterScopedSecrets(
			[
				{ name: "OPENAI_API_KEY", value: "sk-proj-scoped-12345678", scope: "runtime", targetEnv: "prod" },
				{ name: "BUILD_KEY", value: "build-secret-value-12345", scope: "build", targetEnv: "prod" },
				{ name: "DEV_KEY", value: "dev-secret-value-123456", scope: "runtime", targetEnv: "dev" },
				{ name: "NODE_ENV", value: "prod", scope: "all", targetEnv: "all", sensitive: false },
				{ name: "PORT", value: "3000", scope: "runtime", targetEnv: "prod", sensitive: false },
			],
			"runtime",
			"prod",
		);
		expect(filtered.secrets).toEqual({ OPENAI_API_KEY: "sk-proj-scoped-12345678" });
		expect(filtered.config).toEqual({ NODE_ENV: "prod", PORT: "3000" });

		expect(() =>
			filterScopedSecrets(
				[{ name: "SHORT_SECRET", value: "tiny", scope: "runtime", targetEnv: "prod" }],
				"runtime",
				"prod",
			),
		).toThrow(RangeError);
		expect(() =>
			filterScopedSecrets(
				[{ name: "LD_PRELOAD", value: "/tmp/x.so", scope: "runtime", targetEnv: "prod", sensitive: false }],
				"runtime",
				"prod",
			),
		).toThrow(RangeError);

		const appMask = buildAppSecretMask(filtered.secrets, [OLDER_KEY]);
		expect(masked(appMask.stream(), "sk-proj-scoped-12345678 prod 3000")).toBe("*** prod 3000");
	});
});

describe("the secrets of a thread, which works in several repositories", () => {
	const SHOP_DATABASE = "postgres-of-the-shop-CANARY";
	const PORTAL_DATABASE = "postgres-of-the-portal-CANARY";
	const PAY = "pay-key-of-both-CANARY";
	const HOME_PAY = "pay-key-of-the-member-CANARY";
	const NOTES = "notes-key-of-the-home-CANARY";
	const PORTAL_ONLY = "portal-key-of-its-own-CANARY";
	const HOME_PORTAL = "portal-key-of-the-member-CANARY";
	const allServed = (): Record<string, Readonly<Record<string, string>>> => ({
		home: { NOTES_KEY: NOTES, PAY_KEY: HOME_PAY },
		"surfaces/shop": { DATABASE_URL: SHOP_DATABASE, PAY_KEY: PAY },
		"surfaces/portal": { DATABASE_URL: PORTAL_DATABASE, PAY_KEY: PAY },
	});
	let served = allServed();
	beforeEach(() => {
		served = allServed();
	});
	const all = { things: ["surfaces/portal", "surfaces/shop"], home: true };
	const only = (repository: string) => ({ things: [repository], home: false });

	function thread() {
		const refused = new Map<string, "taken_off" | "not_granted">();
		const ids = new Map<string, string>();
		const away = new Set<string>();
		const over = new Set<string>();
		const unreleased = new Map<string, Readonly<Record<string, string>>>();
		let now = 1_000;
		const pass = (ms: number) => {
			now += ms;
		};
		const environment = vi.fn<CodingEnvironmentSource["environment"]>(async ({ repository }) => {
			if (over.has(repository ?? "home")) throw new CodingSessionRefused();
			if (away.has(repository ?? "home")) throw new Error("CODING_ENVIRONMENT_UNAVAILABLE");
			const found = served[repository ?? "home"];
			if (!found) throw new Error("CODING_ENVIRONMENT_UNAVAILABLE");
			const why = repository === undefined ? undefined : refused.get(repository);
			if (repository && why) throw new CodingRepositoryRefused(repository, why);
			const secretIds = Object.fromEntries(
				Object.entries(found).map(([name, value]) => [name, ids.get(`${repository} ${name}`) ?? `id of ${value}`]),
			);
			const given = answer({ ...found }, repository === "surfaces/shop" ? [OLDER_KEY] : []);
			const notReleased = unreleased.get(repository ?? "home");
			return repository === undefined ? given : { ...given, secretIds, ...(notReleased ? { notReleased } : {}) };
		});
		const secrets = new CodingMachineCommandSecrets({ environment }, { now: () => now });
		const scope = { companyId: randomUUID(), workerId: randomUUID(), leaseToken: randomUUID() };
		const request = (vaultEnvVersion?: string): CodingCommandSecretRequest => ({
			companyId: scope.companyId,
			workerId: scope.workerId,
			machineId: "machine-1",
			commandId: randomUUID(),
			kind: "command",
			...(vaultEnvVersion ? { vaultEnvVersion } : {}),
		});
		const asked = () => environment.mock.calls.map(([{ repository }]) => repository ?? "home").sort();
		return { environment, secrets, scope, request, asked, refused, ids, away, over, unreleased, pass };
	}

	it("gives a turn those of all its things, and leaves out a name that differs between two", async () => {
		const f = thread();
		const turn = f.secrets.session("machine-1", f.scope, all);
		const resolved = await turn.resolve(f.request(), signal());
		expect(resolved.environment).toEqual({ NOTES_KEY: NOTES, PAY_KEY: PAY });
		expect(f.asked()).toEqual(["home", "surfaces/portal", "surfaces/shop"]);
		for (const value of [SHOP_DATABASE, PORTAL_DATABASE, PAY, HOME_PAY, NOTES, OLDER_KEY]) {
			expect(masked(resolved.mask(), `it is ${value}.`)).not.toContain(value);
			expect(f.secrets.values("machine-1")).toContain(value);
		}
	});

	it("gives the check of a hand-in those of its own repository and nothing else, with the whole machine masked", async () => {
		const f = thread();
		await f.secrets.session("machine-1", f.scope, all).resolve(f.request(), signal());
		f.environment.mockClear();
		const check = await f.secrets.session("machine-1", f.scope, only("surfaces/shop")).resolve(f.request(), signal());
		expect(check.environment).toEqual(served["surfaces/shop"]);
		expect(f.asked()).toEqual(["surfaces/shop"]);
		for (const value of [PORTAL_DATABASE, NOTES, HOME_PAY])
			expect(masked(check.mask(), `it is ${value}.`)).not.toContain(value);
	});

	it("asks for every check, and for a turn's commands once in half a minute, whatever the vault's version says", async () => {
		const f = thread();
		const resolve = async (repositories: typeof all) =>
			(await f.secrets.session("machine-1", f.scope, repositories).resolve(f.request("v7"), signal())).environment;
		expect(await resolve(only("surfaces/shop"))).toEqual(served["surfaces/shop"]);
		expect(await resolve(only("surfaces/shop"))).toEqual(served["surfaces/shop"]);
		expect(await resolve(only("surfaces/portal"))).toEqual(served["surfaces/portal"]);
		expect(f.asked()).toEqual(["surfaces/portal", "surfaces/shop", "surfaces/shop"]);
		f.environment.mockClear();
		for (let command = 0; command < 100; command++)
			expect(await resolve(all)).toEqual({ NOTES_KEY: NOTES, PAY_KEY: PAY });
		expect(f.asked()).toEqual(["home", "surfaces/portal", "surfaces/shop"]);

		served["surfaces/shop"] = { ...served["surfaces/shop"], SHOP_KEY: PORTAL_ONLY };
		f.pass(THREAD_SECRETS_FRESH_MS - 1);
		expect(await resolve(all)).toEqual({ NOTES_KEY: NOTES, PAY_KEY: PAY });
		expect(f.environment).toHaveBeenCalledTimes(3);
		f.pass(1);
		expect(await resolve(all)).toEqual({ NOTES_KEY: NOTES, PAY_KEY: PAY, SHOP_KEY: PORTAL_ONLY });
		f.refused.set("surfaces/shop", "not_granted");
		f.pass(THREAD_SECRETS_FRESH_MS);
		expect(await resolve(all)).toEqual({ NOTES_KEY: NOTES, PAY_KEY: PAY });
		expect(f.environment).toHaveBeenCalledTimes(9);
	});

	it("goes on with the last answer for two minutes while the vault is away, then starts nothing until it is back", async () => {
		const f = thread();
		const turn = f.secrets.session("machine-1", f.scope, all);
		const resolve = async () => (await turn.resolve(f.request(), signal())).environment;
		const before = await resolve();
		for (const repository of ["home", "surfaces/shop", "surfaces/portal"]) f.away.add(repository);
		f.pass(THREAD_SECRETS_FRESH_MS);
		expect(await resolve()).toEqual(before);
		expect(await resolve()).toEqual(before);
		expect(f.environment).toHaveBeenCalledTimes(6);
		f.pass(THREAD_SECRETS_KEPT_MS - THREAD_SECRETS_FRESH_MS - 1);
		expect(await resolve()).toEqual(before);
		f.pass(1);
		await expect(resolve()).rejects.toThrow("CODING_ENVIRONMENT_UNAVAILABLE");
		f.pass(THREAD_SECRETS_FRESH_MS);
		await expect(resolve()).rejects.toThrow("CODING_ENVIRONMENT_UNAVAILABLE");
		const calls = f.environment.mock.calls.length;
		await expect(resolve()).rejects.toThrow("CODING_ENVIRONMENT_UNAVAILABLE");
		expect(f.environment).toHaveBeenCalledTimes(calls);
		f.away.clear();
		f.pass(5_000);
		expect(await resolve()).toEqual(before);
	});

	it("counts a refusal at once, though the vault does not answer for another repository", async () => {
		const f = thread();
		const turn = f.secrets.session("machine-1", f.scope, all);
		await turn.resolve(f.request(), signal());
		f.refused.set("surfaces/portal", "taken_off");
		f.away.add("surfaces/shop").add("home");
		f.pass(THREAD_SECRETS_FRESH_MS);
		const after = await turn.resolve(f.request(), signal());
		expect(after.environment).toEqual({ NOTES_KEY: NOTES, PAY_KEY: PAY });
		expect(after.refused?.of).toEqual([{ repository: "surfaces/portal", why: "taken_off", hadSecrets: true }]);
	});

	it("takes back a value that is not released any more, and starts nothing once the whole session is refused", async () => {
		const f = thread();
		served["surfaces/shop"] = { SHOP_KEY: PORTAL_ONLY };
		const turn = f.secrets.session("machine-1", f.scope, { things: ["surfaces/shop"], home: true });
		const resolve = async () => (await turn.resolve(f.request(), signal())).environment;
		expect(await resolve()).toEqual({ NOTES_KEY: NOTES, PAY_KEY: HOME_PAY, SHOP_KEY: PORTAL_ONLY });
		served["surfaces/shop"] = {};
		f.unreleased.set("surfaces/shop", { SHOP_KEY: `id of ${PORTAL_ONLY}` });
		f.pass(THREAD_SECRETS_FRESH_MS);
		expect(await resolve()).toEqual({ NOTES_KEY: NOTES, PAY_KEY: HOME_PAY });

		f.over.add("home");
		f.pass(THREAD_SECRETS_FRESH_MS);
		await expect(resolve()).rejects.toBeInstanceOf(CodingSessionRefused);
		f.over.clear();
		expect(await resolve()).toEqual({ NOTES_KEY: NOTES, PAY_KEY: HOME_PAY });
		f.over.add("surfaces/shop");
		f.away.add("home");
		f.pass(THREAD_SECRETS_FRESH_MS);
		await expect(resolve()).rejects.toBeInstanceOf(CodingSessionRefused);
		f.over.clear();
		f.away.add("surfaces/shop");
		await expect(resolve()).rejects.toThrow("CODING_ENVIRONMENT_UNAVAILABLE");
		f.away.clear();
		f.pass(THREAD_SECRETS_FRESH_MS);
		expect(await resolve()).toEqual({ NOTES_KEY: NOTES, PAY_KEY: HOME_PAY });
	});

	const later = () => {
		let open = () => {};
		const opened = new Promise<void>((resolve) => {
			open = resolve;
		});
		return { open, opened };
	};

	it("asks once for commands that start together, and each of them hears the refusal", async () => {
		const f = thread();
		const turn = f.secrets.session("machine-1", f.scope, all);
		await turn.resolve(f.request(), signal());
		f.environment.mockClear();
		f.refused.set("surfaces/portal", "taken_off");
		f.pass(THREAD_SECRETS_FRESH_MS);
		const together = await Promise.all([1, 2, 3].map(() => turn.resolve(f.request(), signal())));
		for (const one of together) expect(one.environment).toEqual({ NOTES_KEY: NOTES, PAY_KEY: PAY });
		expect(f.asked()).toEqual(["home", "surfaces/portal", "surfaces/shop"]);
		expect(together.map((one) => one.refused?.tell().length ?? 0)).toEqual([1, 0, 0]);
	});

	it("counts a refusal that a check hears while a command still waits for another answer", async () => {
		const f = thread();
		served["surfaces/portal"] = { ...served["surfaces/portal"], PORTAL_KEY: PORTAL_ONLY };
		const turn = f.secrets.session("machine-1", f.scope, all);
		const before = await turn.resolve(f.request(), signal());
		expect(before.environment).toHaveProperty("PORTAL_KEY");
		expect(before.holds?.()).toBe(true);
		const answers = f.environment.getMockImplementation() as CodingEnvironmentSource["environment"];
		const slow = later();
		f.environment.mockImplementation(async (scope, checked) => {
			if (scope.repository === undefined) await slow.opened;
			return await answers(scope, checked);
		});
		f.pass(THREAD_SECRETS_FRESH_MS);
		const waiting = turn.resolve(f.request(), signal());
		await vi.waitFor(() => expect(f.environment).toHaveBeenCalledTimes(6));
		f.refused.set("surfaces/portal", "taken_off");
		const check = f.secrets.session("machine-1", f.scope, only("surfaces/portal"));
		await expect(check.resolve(f.request(), signal())).rejects.toBeInstanceOf(CodingRepositoryRefused);
		expect(before.holds?.()).toBe(false);
		slow.open();
		expect((await waiting).environment).toEqual({ NOTES_KEY: NOTES, PAY_KEY: PAY });
	});

	it("does not let an answer that was asked for earlier replace the refusal a check has heard", async () => {
		const f = thread();
		const turn = f.secrets.session("machine-1", f.scope, all);
		await turn.resolve(f.request(), signal());
		const answers = f.environment.getMockImplementation() as CodingEnvironmentSource["environment"];
		const slow = later();
		f.environment.mockImplementation(async (scope, checked) => {
			const read = await answers(scope, checked);
			if (scope.repository === "surfaces/portal") await slow.opened;
			return read;
		});
		f.pass(THREAD_SECRETS_FRESH_MS);
		const waiting = turn.resolve(f.request(), signal());
		await vi.waitFor(() => expect(f.environment).toHaveBeenCalledTimes(6));
		f.pass(1);
		f.refused.set("surfaces/portal", "taken_off");
		const check = f.secrets.session("machine-1", f.scope, only("surfaces/portal"));
		await expect(check.resolve(f.request(), signal())).rejects.toBeInstanceOf(CodingRepositoryRefused);
		slow.open();
		for (const one of [await waiting, await turn.resolve(f.request(), signal())])
			expect(one.refused?.of).toEqual([{ repository: "surfaces/portal", why: "taken_off", hadSecrets: true }]);
	});

	it("resolves a command anew only when it is asked to, and never one that has started", async () => {
		const f = thread();
		const turn = f.secrets.session("machine-1", f.scope, { things: ["surfaces/portal"], home: true });
		const [waits, started] = [f.request(), f.request()];
		const before = (await turn.resolve(waits, signal())).environment;
		await turn.resolve(started, signal());
		turn.accepted(started);
		f.refused.set("surfaces/portal", "taken_off");
		f.pass(THREAD_SECRETS_FRESH_MS);
		await turn.resolve(f.request(), signal());
		expect((await turn.resolve(waits, signal())).environment).toEqual(before);
		expect((await turn.resolve(waits, signal(), true)).environment).toEqual({ NOTES_KEY: NOTES });
		expect((await turn.resolve(waits, signal())).environment).toEqual({ NOTES_KEY: NOTES });
		expect((await turn.resolve(started, signal(), true)).environment).toEqual(before);
	});

	it("refuses a command that still waits when a check hears that the session is over", async () => {
		const f = thread();
		const turn = f.secrets.session("machine-1", f.scope, all);
		await turn.resolve(f.request(), signal());
		const answers = f.environment.getMockImplementation() as CodingEnvironmentSource["environment"];
		const slow = later();
		f.environment.mockImplementation(async (scope, checked) => {
			if (scope.repository === undefined) await slow.opened;
			return await answers(scope, checked);
		});
		f.pass(THREAD_SECRETS_FRESH_MS);
		const waiting = turn.resolve(f.request(), signal());
		await vi.waitFor(() => expect(f.environment).toHaveBeenCalledTimes(6));
		f.over.add("surfaces/portal");
		const check = f.secrets.session("machine-1", f.scope, only("surfaces/portal"));
		await expect(check.resolve(f.request(), signal())).rejects.toBeInstanceOf(CodingSessionRefused);
		slow.open();
		await expect(waiting).rejects.toBeInstanceOf(CodingSessionRefused);
	});

	it("keeps no answer of a question that was asked before the session was refused", async () => {
		const f = thread();
		const turn = f.secrets.session("machine-1", f.scope, all);
		await turn.resolve(f.request(), signal());
		const answers = f.environment.getMockImplementation() as CodingEnvironmentSource["environment"];
		const slow = later();
		f.environment.mockImplementation(async (scope, checked) => {
			if (scope.repository === "surfaces/shop") await slow.opened;
			return await answers(scope, checked);
		});
		f.over.add("surfaces/portal");
		f.pass(THREAD_SECRETS_FRESH_MS);
		const both = [turn.resolve(f.request(), signal()), turn.resolve(f.request(), signal())];
		for (const one of both) await expect(one).rejects.toBeInstanceOf(CodingSessionRefused);
		f.over.clear();
		slow.open();
		await new Promise((resolve) => setImmediate(resolve));
		f.environment.mockClear();
		await turn.resolve(f.request(), signal());
		expect(f.asked()).toEqual(["home", "surfaces/portal", "surfaces/shop"]);
	});

	it("waits three seconds for a vault that hangs, and no longer, while the last answer counts", async () => {
		vi.useFakeTimers();
		try {
			const f = thread();
			const turn = f.secrets.session("machine-1", f.scope, all);
			const before = await turn.resolve(f.request(), signal());
			f.environment.mockImplementation(
				(_scope, checked) =>
					new Promise((_resolve, reject) =>
						checked.addEventListener("abort", () => reject(checked.reason), { once: true }),
					),
			);
			f.pass(THREAD_SECRETS_FRESH_MS);
			const settled = vi.fn();
			const hanging = turn.resolve(f.request(), signal()).finally(settled);
			await vi.advanceTimersByTimeAsync(2_900);
			expect(settled).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(200);
			expect(settled).toHaveBeenCalledOnce();
			expect((await hanging).environment).toEqual(before.environment);
			f.pass(3_100);
			const calls = f.environment.mock.calls.length;
			expect((await turn.resolve(f.request(), signal())).environment).toEqual(before.environment);
			expect(f.environment).toHaveBeenCalledTimes(calls);
		} finally {
			vi.useRealTimers();
		}
	});

	it("counts an answer that comes later than a command would wait for it", async () => {
		vi.useFakeTimers();
		try {
			const f = thread();
			const turn = f.secrets.session("machine-1", f.scope, { things: ["surfaces/portal"], home: true });
			const before = await turn.resolve(f.request(), signal());
			expect(before.environment).toHaveProperty("DATABASE_URL", PORTAL_DATABASE);
			const answers = f.environment.getMockImplementation() as CodingEnvironmentSource["environment"];
			f.environment.mockImplementation(async (scope, checked) => {
				await new Promise((resolve) => setTimeout(resolve, 5_000));
				return await answers(scope, checked);
			});
			f.refused.set("surfaces/portal", "taken_off");
			f.pass(THREAD_SECRETS_FRESH_MS);
			const early = turn.resolve(f.request(), signal());
			await vi.advanceTimersByTimeAsync(3_000);
			expect((await early).environment).toEqual(before.environment);
			await vi.advanceTimersByTimeAsync(2_000);
			expect((await turn.resolve(f.request(), signal())).environment).toEqual({ NOTES_KEY: NOTES });
			expect(f.environment).toHaveBeenCalledTimes(4);
		} finally {
			vi.useRealTimers();
		}
	});

	it("sets a name for neither of two repositories when one holds it as a secret that is not released", async () => {
		const f = thread();
		const portal = randomUUID();
		served["surfaces/portal"] = { PAY_KEY: PAY };
		f.unreleased.set("surfaces/portal", { DATABASE_URL: portal, NOTES_KEY: randomUUID() });
		const turn = f.secrets.session("machine-1", f.scope, all);
		const resolved = await turn.resolve(f.request(), signal());
		expect(resolved.environment).toEqual({ PAY_KEY: PAY });
		for (const value of [SHOP_DATABASE, NOTES])
			expect(masked(resolved.mask(), `it is ${value}.`)).not.toContain(value);
		const check = f.secrets.session("machine-1", f.scope, only("surfaces/portal"));
		expect((await check.resolve(f.request(), signal())).environment).toEqual({ PAY_KEY: PAY });

		f.ids.set("surfaces/shop DATABASE_URL", portal);
		f.pass(THREAD_SECRETS_FRESH_MS);
		expect((await turn.resolve(f.request(), signal())).environment).toEqual({ PAY_KEY: PAY });
		f.unreleased.clear();
		f.pass(THREAD_SECRETS_FRESH_MS);
		expect((await turn.resolve(f.request(), signal())).environment).toEqual({
			PAY_KEY: PAY,
			DATABASE_URL: SHOP_DATABASE,
			NOTES_KEY: NOTES,
		});
	});

	it("does not call secrets gone that were never released", async () => {
		const f = thread();
		served["surfaces/portal"] = {};
		f.unreleased.set("surfaces/portal", { DATABASE_URL: randomUUID() });
		const turn = f.secrets.session("machine-1", f.scope, all);
		await turn.resolve(f.request(), signal());
		f.refused.set("surfaces/portal", "taken_off");
		f.pass(THREAD_SECRETS_FRESH_MS);
		const after = await turn.resolve(f.request(), signal());
		expect(after.refused?.of).toEqual([{ repository: "surfaces/portal", why: "taken_off", hadSecrets: false }]);
		expect(after.environment).not.toHaveProperty("DATABASE_URL");
	});

	it("knows from the session's start what a repository had that is refused before the first command", async () => {
		const f = thread();
		await f.secrets.attached("machine-1", f.scope, signal(), all);
		expect(f.secrets.values("machine-1")).toEqual(
			expect.arrayContaining([SHOP_DATABASE, PORTAL_DATABASE, PAY, NOTES]),
		);
		f.refused.set("surfaces/portal", "taken_off");
		f.pass(THREAD_SECRETS_FRESH_MS);
		const first = await f.secrets.session("machine-1", f.scope, all).resolve(f.request(), signal());
		expect(first.environment).toEqual({ NOTES_KEY: NOTES, PAY_KEY: PAY });
		expect(first.refused?.of).toHaveLength(1);
	});

	it("leaves a name out as soon as it is two secrets, though both hold the same value", async () => {
		const f = thread();
		f.ids.set("surfaces/shop PAY_KEY", "another secret");
		const resolved = await f.secrets.session("machine-1", f.scope, all).resolve(f.request(), signal());
		expect(resolved.environment).toEqual({ NOTES_KEY: NOTES });
		expect(masked(resolved.mask(), `it is ${PAY}.`)).not.toContain(PAY);
	});

	it("takes the secrets of a repository that is refused out of the turn, goes on with the others, and says it once", async () => {
		const f = thread();
		served["surfaces/portal"] = { ...served["surfaces/portal"], PORTAL_KEY: PORTAL_ONLY };
		served.home = { ...served.home, PORTAL_KEY: HOME_PORTAL };
		const turn = f.secrets.session("machine-1", f.scope, all);
		const before = await turn.resolve(f.request(), signal());
		expect(before.environment).toEqual({ NOTES_KEY: NOTES, PAY_KEY: PAY, PORTAL_KEY: PORTAL_ONLY });
		expect(before.refused).toBeUndefined();

		f.refused.set("surfaces/portal", "taken_off");
		f.pass(THREAD_SECRETS_FRESH_MS);
		const after = await turn.resolve(f.request(), signal());
		expect(after.environment).toEqual({ NOTES_KEY: NOTES, PAY_KEY: PAY });
		for (const value of [PORTAL_ONLY, PORTAL_DATABASE, SHOP_DATABASE, HOME_PORTAL])
			expect(masked(after.mask(), `it is ${value}.`)).not.toContain(value);
		expect(after.refused?.of).toEqual([{ repository: "surfaces/portal", why: "taken_off", hadSecrets: true }]);
		const unheard = await turn.resolve(f.request(), signal());
		expect(unheard.refused?.of).toHaveLength(1);
		expect(unheard.refused?.tell()).toEqual(unheard.refused?.of);
		expect(after.refused?.tell()).toEqual([]);
		expect((await turn.resolve(f.request(), signal())).refused).toBeUndefined();

		const next = f.secrets.session(
			"machine-1",
			{ ...f.scope, leaseToken: randomUUID() },
			{ ...all, things: ["surfaces/shop"] },
		);
		expect((await next.resolve(f.request(), signal())).environment).toEqual({
			NOTES_KEY: NOTES,
			PAY_KEY: PAY,
			DATABASE_URL: SHOP_DATABASE,
			PORTAL_KEY: HOME_PORTAL,
		});
	});

	it("counts a repository that was refused before the turn began as one without secrets, and says that", async () => {
		const f = thread();
		f.refused.set("surfaces/portal", "not_granted");
		await f.secrets.attached("machine-1", f.scope, signal(), all);
		const first = await f.secrets.session("machine-1", f.scope, all).resolve(f.request(), signal());
		expect(first.environment).toEqual({ NOTES_KEY: NOTES, PAY_KEY: PAY, DATABASE_URL: SHOP_DATABASE });
		expect(first.refused?.of).toEqual([{ repository: "surfaces/portal", why: "not_granted", hadSecrets: false }]);
	});

	it("starts nothing when the vault does not answer for one, or refuses the one a check is for", async () => {
		const f = thread();
		const gone = f.secrets.session("machine-1", f.scope, { things: ["surfaces/shop", "surfaces/gone"], home: true });
		await expect(gone.resolve(f.request(), signal())).rejects.toThrow("CODING_ENVIRONMENT_UNAVAILABLE");
		f.refused.set("surfaces/shop", "not_granted");
		const check = f.secrets.session("machine-1", f.scope, only("surfaces/shop"));
		await expect(check.resolve(f.request(), signal())).rejects.toBeInstanceOf(CodingRepositoryRefused);
	});

	it("asks a session without a thread once, as before", async () => {
		const f = thread();
		f.environment.mockClear();
		const plain = await f.secrets.session("machine-1", f.scope).resolve(f.request(), signal());
		expect(plain.environment).toEqual(served.home);
		expect(f.environment).toHaveBeenCalledExactlyOnceWith(f.scope, expect.any(AbortSignal));
	});
});
