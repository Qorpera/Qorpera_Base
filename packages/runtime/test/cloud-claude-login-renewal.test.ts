import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ClaudeLoginReader } from "@qorpera/runtime/cloud-claude-login-reader";
import {
	CLAUDE_RENEWALS_CLOSE_MS,
	type ClaudeLoginCheck,
	type ClaudeLoginRenewalAuthority,
	CloudClaudeLoginRenewer,
	checkClaudeLogin,
	claudeLoginCheckFiles,
	claudeStatusLoggedIn,
	parseClaudeLoginCheck,
} from "@qorpera/runtime/cloud-claude-login-renewal";
import { type ClaudeLoginRunAuthority, CloudClaudeLoginVault } from "@qorpera/runtime/cloud-claude-login-vault";
import {
	CLAUDE_CHECK_ENDS_MS,
	ModelLoginHelperClient,
	ModelLoginHelperService,
} from "@qorpera/runtime/cloud-model-login-helper";
import { CLAUDE_LOGIN_FILES_SCHEMA } from "@qorpera/runtime/cloud-model-login-sign-in";
import type { ModelLoginRunBinding } from "@qorpera/runtime/cloud-model-login-vault";
import { CLAUDE_LOGIN_FIELD } from "@qorpera/runtime/cloud-model-login-vault-sign-in";
import { OfficialCliNativeHarnessDriver } from "@qorpera/runtime/cloud-native-provider-host";
import {
	CloudSecretBroker,
	PostgresCloudSecretBrokerAuthority,
	PostgresCloudSecretBrokerPrincipal,
} from "@qorpera/runtime/cloud-secret-broker";
import { HttpCloudSecretBrokerService, openClaudeLoginForRun } from "@qorpera/runtime/cloud-secret-broker-http";
import {
	type CloudSecretBrokerCompanies,
	SharedCloudSecretBrokerCompanies,
} from "@qorpera/runtime/cloud-secret-broker-shared";
import { CloudSecretKeyring } from "@qorpera/runtime/cloud-secret-crypto";
import { CloudSecretBrokerBusyError, cloudVaultDatabaseBusy } from "@qorpera/runtime/cloud-vault-database-failure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CANARY = `CANARY-PARALLEL-${randomUUID()}`;
const credentials = (tag: string) =>
	`{"claudeAiOauth":{"accessToken":"${CANARY}-${tag}","refreshToken":"${CANARY}-r-${tag}"}}`;
const SETTINGS = '{"hasCompletedOnboarding":true}';
const b64 = (text: string) => Buffer.from(text).toString("base64");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const output: string[] = [];
for (const name of ["log", "error", "warn", "info"] as const) {
	const original = console[name];
	console[name] = (...args: unknown[]) => {
		output.push(args.map(String).join(" "));
		original(...args);
	};
}
afterEach(() => {
	expect(output.join("\n")).not.toContain(CANARY);
});

function database() {
	const keyring = new CloudSecretKeyring({}, { "vault-root-1": randomBytes(32) });
	const login = {
		id: randomUUID(),
		owner: randomUUID(),
		keyId: "vault-root-1",
		version: 1,
		status: "active" as "active" | "revoked",
		token: null as string | null,
		checkedAt: Number.NEGATIVE_INFINITY,
		refusedVersion: null as number | null,
		live: true,
	};
	const seal = (credentialsText: string, version: number) =>
		Buffer.from(
			keyring.sealMember(
				{
					[CLAUDE_LOGIN_FIELD]: JSON.stringify({
						schema: CLAUDE_LOGIN_FILES_SCHEMA,
						files: { ".credentials.json": b64(credentialsText), ".claude.json": b64(SETTINGS) },
					}),
				},
				{ memberId: login.owner, loginId: login.id, version, keyId: login.keyId },
			),
		);
	let envelope = seal(credentials("v1"), 1);
	const calls: string[] = [];
	const taken = () => {
		login.token = randomUUID();
		return {
			schema: "qorpera.claude-login-renewal/v1",
			claudeLoginId: login.id,
			ownerUserId: login.owner,
			keyId: login.keyId,
			version: login.version,
			envelopeSha256: sha(envelope),
			encryptedEnvelopeBase64: envelope.toString("base64"),
			renewal: { token: login.token, baseVersion: login.version },
		};
	};
	const none = { schema: "qorpera.claude-login-renewal/v1", renewal: null };
	const authority: ClaudeLoginRenewalAuthority = {
		takeClaudeLoginRenewal: async (request) => {
			calls.push(`take:${request.purpose}`);
			return login.status === "active" && login.live && login.token === null && request.claudeLoginId === login.id
				? taken()
				: none;
		},
		takeIdleClaudeLoginRenewal: async () => {
			calls.push("idle");
			return login.status === "active" && login.token === null && login.checkedAt < 0 ? taken() : none;
		},
		commitClaudeLoginRenewal: async (commit) => {
			calls.push("commit");
			if (commit.token !== login.token) return { schema: "qorpera.claude-login-renewal-commit/v1", state: "stale" };
			if (commit.baseVersion !== login.version || commit.baseEnvelopeSha256 !== sha(envelope)) {
				login.token = null;
				return { schema: "qorpera.claude-login-renewal-commit/v1", state: "stale" };
			}
			envelope = Buffer.from(commit.encryptedEnvelope);
			login.version += 1;
			login.token = null;
			login.checkedAt = Date.now();
			return {
				schema: "qorpera.claude-login-renewal-commit/v1",
				state: "sealed",
				claudeLoginId: login.id,
				version: login.version,
				envelopeSha256: sha(envelope),
			};
		},
		releaseClaudeLoginRenewal: async (release) => {
			calls.push(`release:${release.outcome}`);
			if (release.token !== login.token)
				return { schema: "qorpera.claude-login-renewal-release/v1", state: "stale" };
			login.token = null;
			login.checkedAt = Date.now();
			if (release.outcome === "refused") {
				if (login.refusedVersion === login.version) {
					login.status = "revoked";
					return { schema: "qorpera.claude-login-renewal-release/v1", state: "signed_out" };
				}
				login.refusedVersion = login.version;
			}
			return { schema: "qorpera.claude-login-renewal-release/v1", state: "released" };
		},
	};
	const opened = async (): Promise<Record<string, string>> =>
		keyring.useMember(
			envelope,
			{ memberId: login.owner, loginId: login.id, version: login.version, keyId: login.keyId },
			async (fields) => {
				const files = (JSON.parse(fields[CLAUDE_LOGIN_FIELD] as string) as { files: Record<string, string> }).files;
				return Object.fromEntries(
					Object.entries(files).map(([name, text]) => [name, Buffer.from(text, "base64").toString()]),
				);
			},
		);
	const runAuthority: ClaudeLoginRunAuthority = {
		openClaudeLoginForRun: async (_binding, _signal, knownVersion) => {
			calls.push(`open:${knownVersion ?? "-"}`);
			if (login.status !== "active")
				return { schema: "qorpera.claude-login-for-run/v1", state: "refused", reason: "SIGNED_OUT" };
			if (knownVersion === login.version)
				return {
					schema: "qorpera.claude-login-for-run/v1",
					state: "current",
					claudeLoginId: login.id,
					version: login.version,
				};
			return {
				schema: "qorpera.claude-login-for-run/v1",
				state: "open",
				claudeLoginId: login.id,
				ownerUserId: login.owner,
				keyId: login.keyId,
				version: login.version,
				envelopeSha256: sha(envelope),
				encryptedEnvelopeBase64: envelope.toString("base64"),
			};
		},
		openClaudeLoginForSealBack: async () => {
			throw new Error("not in these tests");
		},
		sealClaudeLoginBack: async () => {
			throw new Error("not in these tests");
		},
	};
	return { keyring, login, authority, runAuthority, calls, opened };
}

function checker(answers: ClaudeLoginCheck[]) {
	const sent: Record<string, string>[] = [];
	return {
		sent,
		checkClaudeLogin: async (files: Readonly<Record<string, string | undefined>>) => {
			sent.push(
				Object.fromEntries(
					Object.entries(files).map(([name, text]) => [name, Buffer.from(text as string, "base64").toString()]),
				),
			);
			return answers.shift() ?? { outcome: "unchanged" };
		},
	};
}

const binding = (): ModelLoginRunBinding => ({
	leaseId: randomUUID(),
	runId: randomUUID(),
	jobId: randomUUID(),
	runnerId: randomUUID(),
	assignmentId: randomUUID(),
	credentialCapsuleId: randomUUID(),
	computeIdentityId: randomUUID(),
});

describe("the vault's Claude renewer", () => {
	it("seals what Claude Code renewed as the next version, under the member's key, with the files it did not touch", async () => {
		const db = database();
		const check = checker([{ outcome: "renewed", credentials: b64(credentials("v2")) }]);
		const renewer = new CloudClaudeLoginRenewer({ authority: db.authority, checker: check, keyring: db.keyring });
		expect(await renewer.check(db.login.id, "open")).toBe("renewed");
		expect(check.sent).toEqual([{ ".credentials.json": credentials("v1"), ".claude.json": SETTINGS }]);
		expect(db.login.version).toBe(2);
		expect(await db.opened()).toEqual({ ".credentials.json": credentials("v2"), ".claude.json": SETTINGS });
		expect(db.calls).toEqual(["take:open", "commit"]);
	});

	it("releases a check that renewed nothing, and one Claude Code refused; a second refusal signs out", async () => {
		const db = database();
		const check = checker([
			{ outcome: "unchanged" },
			{ outcome: "failed" },
			{ outcome: "refused" },
			{ outcome: "refused" },
		]);
		const renewer = new CloudClaudeLoginRenewer({ authority: db.authority, checker: check, keyring: db.keyring });
		expect(await renewer.check(db.login.id, "poll")).toBe("unchanged");
		expect(await renewer.check(db.login.id, "poll")).toBe("failed");
		expect(await renewer.check(db.login.id, "poll")).toBe("refused");
		expect(db.login.status).toBe("active");
		expect(await renewer.check(db.login.id, "poll")).toBe("signed_out");
		expect(db.login.status).toBe("revoked");
		expect(await renewer.check(db.login.id, "poll")).toBe("none");
		expect(db.login.version).toBe(1);
		expect(db.calls).toEqual([
			"take:poll",
			"release:unchanged",
			"take:poll",
			"release:failed",
			"take:poll",
			"release:refused",
			"take:poll",
			"release:refused",
			"take:poll",
		]);
	});

	it("checks one login once at a time on this vault host, and a check that throws releases as failed", async () => {
		const db = database();
		let finish: (check: ClaudeLoginCheck) => void = () => undefined;
		let checks = 0;
		const renewer = new CloudClaudeLoginRenewer({
			authority: db.authority,
			checker: {
				checkClaudeLogin: () => {
					checks += 1;
					return new Promise((resolve) => {
						finish = resolve;
					});
				},
			},
			keyring: db.keyring,
		});
		const first = renewer.check(db.login.id, "poll");
		const second = renewer.check(db.login.id, "open");
		for (let i = 0; i < 50 && checks === 0; i++) await new Promise((r) => setTimeout(r, 2));
		finish({ outcome: "renewed", credentials: b64(credentials("v2")) });
		expect(await first).toBe("renewed");
		expect(await second).toBe("renewed");
		expect(checks).toBe(1);
		const failing = new CloudClaudeLoginRenewer({
			authority: db.authority,
			checker: {
				checkClaudeLogin: async () => {
					throw new Error("helper away");
				},
			},
			keyring: db.keyring,
		});
		expect(await failing.check(db.login.id, "poll")).toBe("failed");
		expect(db.calls.slice(-2)).toEqual(["take:poll", "release:failed"]);
	});

	it("leaves a commit that lost its lock or its base as no renewal, and tries a commit the database did not answer again", async () => {
		const db = database();
		const commit = db.authority.commitClaudeLoginRenewal;
		let failures = 1;
		db.authority.commitClaudeLoginRenewal = async (request, signal) => {
			if (failures-- > 0) throw new Error("database away");
			return commit(request, signal);
		};
		const renewer = new CloudClaudeLoginRenewer({
			authority: db.authority,
			checker: checker([
				{ outcome: "renewed", credentials: b64(credentials("v2")) },
				{ outcome: "renewed", credentials: b64(credentials("v3")) },
			]),
			keyring: db.keyring,
		});
		expect(await renewer.check(db.login.id, "poll")).toBe("renewed");
		expect(db.login.version).toBe(2);
		db.authority.commitClaudeLoginRenewal = async (request, signal) => {
			db.login.version += 1;
			return commit(request, signal);
		};
		expect(await renewer.check(db.login.id, "poll")).toBe("none");
		expect(db.login.version).toBe(3);
	});

	it("gives a poll exactly its wait and a first open exactly its longer one, and goes on renewing after either", async () => {
		const db = database();
		let finish: (check: ClaudeLoginCheck) => void = () => undefined;
		let checks = 0;
		const renewer = new CloudClaudeLoginRenewer({
			authority: db.authority,
			checker: {
				checkClaudeLogin: () => {
					checks += 1;
					return new Promise((resolve) => {
						finish = resolve;
					});
				},
			},
			keyring: db.keyring,
			openWaitMs: 20,
			firstOpenWaitMs: 60,
		});
		vi.useFakeTimers();
		try {
			for (const [purpose, waitMs] of [
				["poll", 20],
				["open", 60],
			] as const) {
				const answer = renewer.checkForRun(db.login.id, purpose);
				await vi.advanceTimersByTimeAsync(waitMs - 1);
				expect(await Promise.race([answer, "waiting"])).toBe("waiting");
				await vi.advanceTimersByTimeAsync(1);
				expect(await Promise.race([answer, "waiting"])).toBe("pending");
			}
			expect(checks).toBe(1);
			const later = renewer.check(db.login.id, "open");
			finish({ outcome: "renewed", credentials: b64(credentials("v2")) });
			expect(await later).toBe("renewed");
			expect(db.login.version).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("lets an open wait for another vault host's renewal of the same login, then open again", async () => {
		const db = database();
		let busy = 2;
		db.authority.takeClaudeLoginRenewal = async () => {
			db.calls.push("take");
			if (busy-- > 0) return { schema: "qorpera.claude-login-renewal/v1", renewal: null, busy: true };
			return { schema: "qorpera.claude-login-renewal/v1", renewal: null, busy: false };
		};
		const renewer = new CloudClaudeLoginRenewer({
			authority: db.authority,
			checker: checker([]),
			keyring: db.keyring,
			openWaitMs: 5000,
			firstOpenWaitMs: 5000,
		});
		expect(await renewer.checkForRun(db.login.id, "open")).toBe("reopen");
		expect(db.calls).toEqual(["take", "take", "take"]);
		db.calls.length = 0;
		busy = 100;
		const short = new CloudClaudeLoginRenewer({
			authority: db.authority,
			checker: checker([]),
			keyring: db.keyring,
			openWaitMs: 600,
			firstOpenWaitMs: 600,
		});
		const started = Date.now();
		expect(await short.checkForRun(db.login.id, "open")).toBe("pending");
		expect(Date.now() - started).toBeLessThan(2000);
		db.authority.takeClaudeLoginRenewal = async () => ({
			schema: "qorpera.claude-login-renewal/v1",
			renewal: null,
			busy: false,
		});
		expect(await short.checkForRun(db.login.id, "poll")).toBe("keep");
	});

	it("keeps a renewal it could not save and saves it before anything else, so the rotated token is never lost", async () => {
		const db = database();
		const commit = db.authority.commitClaudeLoginRenewal;
		let away = true;
		db.authority.commitClaudeLoginRenewal = async (request, signal) => {
			if (away) throw new Error("database away");
			return commit(request, signal);
		};
		const check = checker([{ outcome: "renewed", credentials: b64(credentials("v2")) }]);
		const renewer = new CloudClaudeLoginRenewer({
			authority: db.authority,
			checker: check,
			keyring: db.keyring,
			commitRetryMs: 30,
		});
		expect(await renewer.check(db.login.id, "poll")).toBe("failed");
		expect(db.login.version).toBe(1);
		expect(output.join("\n")).toContain("a renewed login is not saved yet");
		away = false;
		expect(await renewer.check(db.login.id, "poll")).toBe("renewed");
		expect(check.sent).toHaveLength(1);
		expect(db.login.version).toBe(2);
		expect(await db.opened()).toEqual({ ".credentials.json": credentials("v2"), ".claude.json": SETTINGS });
		const idle = new CloudClaudeLoginRenewer({
			authority: db.authority,
			checker: checker([{ outcome: "renewed", credentials: b64(credentials("v3")) }]),
			keyring: db.keyring,
			commitRetryMs: 30,
		});
		db.login.checkedAt = Number.NEGATIVE_INFINITY;
		away = true;
		expect(await idle.idle()).toBe(1);
		away = false;
		db.login.checkedAt = Date.now();
		await idle.idle();
		expect(db.login.version).toBe(3);
	});

	it("has the open read again when a kept renewal finds a newer version saved meanwhile", async () => {
		const db = database();
		const commit = db.authority.commitClaudeLoginRenewal;
		let away = true;
		db.authority.commitClaudeLoginRenewal = async (request, signal) => {
			if (away) throw new Error("database away");
			return commit(request, signal);
		};
		const renewer = new CloudClaudeLoginRenewer({
			authority: db.authority,
			checker: checker([{ outcome: "renewed", credentials: b64(credentials("v2")) }]),
			keyring: db.keyring,
			commitRetryMs: 20,
		});
		expect(await renewer.check(db.login.id, "poll")).toBe("failed");
		away = false;
		db.login.version = 2;
		db.login.token = null;
		expect(await renewer.checkForRun(db.login.id, "poll")).toBe("reopen");
	});

	it("checks idle logins in the upkeep pass, a few at a time", async () => {
		const db = database();
		const renewer = new CloudClaudeLoginRenewer({
			authority: db.authority,
			checker: checker([{ outcome: "unchanged" }]),
			keyring: db.keyring,
		});
		expect(await renewer.idle()).toBe(1);
		expect(await renewer.idle()).toBe(0);
		expect(db.calls).toEqual(["idle", "release:unchanged", "idle", "idle"]);
	});

	it("coalesces idle pending commits and idle renewals with concurrent check calls", async () => {
		const db = database();
		const origCommit = db.authority.commitClaudeLoginRenewal;
		let failCommit = true;
		let commitCalls = 0;
		let releaseCommit: (() => void) | undefined;
		const seenNonZero: boolean[] = [];
		db.authority.commitClaudeLoginRenewal = async (request, signal) => {
			if (failCommit) throw new Error("database away");
			commitCalls += 1;
			seenNonZero.push(request.encryptedEnvelope.some((byte) => byte !== 0));
			await new Promise<void>((resolve) => {
				releaseCommit = resolve;
			});
			seenNonZero.push(request.encryptedEnvelope.some((byte) => byte !== 0));
			return origCommit(request, signal);
		};
		const renewer = new CloudClaudeLoginRenewer({
			authority: db.authority,
			checker: checker([{ outcome: "renewed", credentials: b64(credentials("v2")) }]),
			keyring: db.keyring,
			commitRetryMs: 20,
		});
		expect(await renewer.check(db.login.id, "poll")).toBe("failed");

		failCommit = false;
		db.login.checkedAt = Date.now();
		const idleCommit = renewer.idle();
		await vi.waitFor(() => expect(releaseCommit).toBeDefined());
		const concurrentCheck = renewer.check(db.login.id, "poll");
		expect(commitCalls).toBe(1);
		releaseCommit!();
		expect(await concurrentCheck).toBe("renewed");
		await idleCommit;
		expect(commitCalls).toBe(1);
		expect(seenNonZero).toEqual([true, true]);
		expect(db.login.version).toBe(2);

		const db2 = database();
		let finishCheck: ((result: ClaudeLoginCheck) => void) | undefined;
		let takeCalls = 0;
		const origTake = db2.authority.takeClaudeLoginRenewal;
		db2.authority.takeClaudeLoginRenewal = async (request, signal) => {
			takeCalls += 1;
			return origTake(request, signal);
		};
		const renewer2 = new CloudClaudeLoginRenewer({
			authority: db2.authority,
			checker: {
				checkClaudeLogin: () =>
					new Promise<ClaudeLoginCheck>((resolve) => {
						finishCheck = resolve;
					}),
			},
			keyring: db2.keyring,
		});
		const idleRenewal = renewer2.idle();
		await vi.waitFor(() => expect(finishCheck).toBeDefined());
		const coalesced = renewer2.check(db2.login.id, "open");
		finishCheck!({ outcome: "renewed", credentials: b64(credentials("v3")) });
		expect(await coalesced).toBe("renewed");
		expect(await idleRenewal).toBe(1);
		expect(takeCalls).toBe(0);
		expect(db2.login.version).toBe(2);
	});

	it("refuses a taken renewal out of shape", async () => {
		const db = database();
		db.authority.takeClaudeLoginRenewal = async () => ({
			schema: "qorpera.claude-login-renewal/v1",
			renewal: null,
			x: 1,
		});
		const renewer = new CloudClaudeLoginRenewer({
			authority: db.authority,
			checker: checker([]),
			keyring: db.keyring,
		});
		await expect(renewer.check(db.login.id, "open")).rejects.toThrow("Claude login renewal is invalid");
	});
});

describe("a vault that stops", () => {
	const slow = (db: ReturnType<typeof database>, options: { commitRetryMs?: number } = {}) => {
		const answers: ((check: ClaudeLoginCheck) => void)[] = [];
		const renewer = new CloudClaudeLoginRenewer({
			authority: db.authority,
			checker: {
				checkClaudeLogin: () => new Promise((resolve) => answers.push(resolve)),
			},
			keyring: db.keyring,
			...options,
		});
		return { renewer, answers };
	};
	const settled = async (work: Promise<unknown>) =>
		(await Promise.race([work.then(() => "done"), Promise.resolve().then(() => "waiting")])) === "done";
	beforeEach(() => {
		vi.useFakeTimers();
		output.length = 0;
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("waits for a renewal of 24 s that no run waits for any more, until the new login is saved", async () => {
		const db = database();
		const { renewer, answers } = slow(db);
		const open = renewer.checkForRun(db.login.id, "open");
		await vi.advanceTimersByTimeAsync(15_000);
		expect(await open).toBe("pending");
		const closing = renewer.close();
		await vi.advanceTimersByTimeAsync(8999);
		expect(await settled(closing)).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		answers[0]?.({ outcome: "renewed", credentials: b64(credentials("v2")) });
		await vi.advanceTimersByTimeAsync(0);
		expect(await settled(closing)).toBe(true);
		expect(db.login.version).toBe(2);
		expect(await db.opened()).toEqual({ ".credentials.json": credentials("v2"), ".claude.json": SETTINGS });
		expect(output).toEqual([]);
	});

	it("lets a check run as long as the helper lets it, and not for ever", async () => {
		for (const [afterMs, version] of [
			[CLAUDE_CHECK_ENDS_MS + 5000, 2],
			[CLAUDE_CHECK_ENDS_MS + 15_000, 1],
		] as const) {
			const db = database();
			const renewer = new CloudClaudeLoginRenewer({
				authority: db.authority,
				checker: {
					checkClaudeLogin: (_files, signal) =>
						new Promise((resolve, reject) => {
							signal.addEventListener("abort", () => reject(new Error("over")));
							setTimeout(() => resolve({ outcome: "renewed", credentials: b64(credentials("v2")) }), afterMs);
						}),
				},
				keyring: db.keyring,
			});
			void renewer.check(db.login.id, "poll");
			await vi.advanceTimersByTimeAsync(0);
			const closing = renewer.close();
			await vi.advanceTimersByTimeAsync(afterMs);
			expect(await settled(closing)).toBe(true);
			expect(db.login.version).toBe(version);
		}
	});

	it("gives up a renewal that never ends after 80 s, and says whose login that is", async () => {
		const db = database();
		const { renewer } = slow(db);
		void renewer.check(db.login.id, "poll");
		await vi.advanceTimersByTimeAsync(0);
		const closing = renewer.close();
		await vi.advanceTimersByTimeAsync(CLAUDE_RENEWALS_CLOSE_MS - 1);
		expect(await settled(closing)).toBe(false);
		expect(output).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(await settled(closing)).toBe(true);
		expect(output).toHaveLength(1);
		expect(output[0]).toContain(`Claude Code has not answered for the login ${db.login.id}`);
		expect(output[0]).toContain("has to sign in again");
		expect(output[0]).not.toContain(db.login.owner);
	});

	it("ends by itself before systemd kills it, and both units keep nothing of a crash on the disk", async () => {
		const unit = (name: string) =>
			readFile(new URL(`../../../deploy/cloud-secret-broker/${name}.service`, import.meta.url), "utf8");
		const vault = await unit("qorpera-shared-vault");
		const helper = await unit("qorpera-model-login-helper");
		const killedAfterMs = (text: string) => Number(/^TimeoutStopSec=(\d+)$/m.exec(text)?.[1]) * 1000;
		expect(CLAUDE_RENEWALS_CLOSE_MS).toBeGreaterThanOrEqual(CLAUDE_CHECK_ENDS_MS + 10_000 + 15_000);
		expect(CLAUDE_RENEWALS_CLOSE_MS).toBeLessThanOrEqual(killedAfterMs(vault) - 10_000);
		expect(CLAUDE_CHECK_ENDS_MS).toBeLessThanOrEqual(killedAfterMs(helper) - 30_000);
		for (const text of [vault, helper])
			expect(text.match(/^(LimitCORE|CoredumpFilter)=.*$/gm)).toEqual(["LimitCORE=1", "CoredumpFilter=0"]);
	});

	it("takes no new renewal, and gives back one the database handed out just then", async () => {
		const db = database();
		const take = db.authority.takeClaudeLoginRenewal;
		let handOut: () => void = () => undefined;
		db.authority.takeClaudeLoginRenewal = async (request, signal) => {
			await new Promise<void>((resolve) => {
				handOut = resolve;
			});
			return take(request, signal);
		};
		const { renewer, answers } = slow(db);
		const late = renewer.check(db.login.id, "poll");
		await vi.advanceTimersByTimeAsync(0);
		const closing = renewer.close();
		expect(await renewer.check(randomUUID(), "poll")).toBe("none");
		expect(await renewer.idle()).toBe(0);
		handOut();
		expect(await late).toBe("failed");
		await closing;
		expect(answers).toEqual([]);
		expect(db.calls).toEqual(["take:poll", "release:failed"]);
		expect(db.login).toMatchObject({ token: null, version: 1, status: "active" });
	});

	it("ends an idle pass after the login in hand", async () => {
		const db = database();
		const { renewer, answers } = slow(db);
		const pass = renewer.idle();
		await vi.advanceTimersByTimeAsync(0);
		const closing = renewer.close();
		answers[0]?.({ outcome: "unchanged" });
		db.login.checkedAt = Number.NEGATIVE_INFINITY;
		await pass;
		await closing;
		expect(db.calls.filter((call) => call === "idle")).toHaveLength(1);
	});

	it("saves a renewal the database would not take before, every second, and hurries one that pauses", async () => {
		const db = database();
		const commit = db.authority.commitClaudeLoginRenewal;
		let away = true;
		let tries = 0;
		db.authority.commitClaudeLoginRenewal = async (request, signal) => {
			tries += 1;
			if (away) throw new Error("database away");
			return commit(request, signal);
		};
		const { renewer, answers } = slow(db);
		void renewer.check(db.login.id, "poll");
		await vi.advanceTimersByTimeAsync(0);
		answers[0]?.({ outcome: "renewed", credentials: b64(credentials("v2")) });
		await vi.advanceTimersByTimeAsync(8000);
		expect(tries).toBe(4);
		const closing = renewer.close();
		await vi.advanceTimersByTimeAsync(0);
		expect(tries).toBe(5);
		away = false;
		await vi.advanceTimersByTimeAsync(1000);
		expect(await settled(closing)).toBe(true);
		expect(tries).toBe(6);
		expect(db.login.version).toBe(2);
	});

	it("goes on saving until its own end, however long the renewal had been tried before", async () => {
		const db = database();
		const commit = db.authority.commitClaudeLoginRenewal;
		let away = true;
		db.authority.commitClaudeLoginRenewal = async (request, signal) => {
			if (away) throw new Error("database away");
			return commit(request, signal);
		};
		const { renewer, answers } = slow(db);
		void renewer.check(db.login.id, "poll");
		await vi.advanceTimersByTimeAsync(0);
		answers[0]?.({ outcome: "renewed", credentials: b64(credentials("v2")) });
		await vi.advanceTimersByTimeAsync(95_000);
		const closing = renewer.close();
		await vi.advanceTimersByTimeAsync(CLAUDE_RENEWALS_CLOSE_MS - 2000);
		expect(await settled(closing)).toBe(false);
		away = false;
		await vi.advanceTimersByTimeAsync(1000);
		expect(await settled(closing)).toBe(true);
		expect(db.login.version).toBe(2);
		expect(output).toEqual([]);
	});

	it("tries once more to save what it kept, and names it when the database stays away", async () => {
		for (const back of [true, false]) {
			output.length = 0;
			const db = database();
			const commit = db.authority.commitClaudeLoginRenewal;
			let away = true;
			db.authority.commitClaudeLoginRenewal = async (request, signal) => {
				if (away) throw new Error("database away");
				return commit(request, signal);
			};
			const { renewer, answers } = slow(db, { commitRetryMs: 10 });
			const checked = renewer.check(db.login.id, "poll");
			await vi.advanceTimersByTimeAsync(0);
			answers[0]?.({ outcome: "renewed", credentials: b64(credentials("v2")) });
			await vi.advanceTimersByTimeAsync(20);
			expect(await checked).toBe("failed");
			output.length = 0;
			away = !back;
			const closing = renewer.close();
			await vi.advanceTimersByTimeAsync(back ? 0 : CLAUDE_RENEWALS_CLOSE_MS);
			expect(await settled(closing)).toBe(true);
			expect(db.login.version).toBe(back ? 2 : 1);
			expect(output.join("\n").includes(`the database has not taken the renewed login ${db.login.id}`)).toBe(!back);
		}
	});

	it("is closed by the shared vault's own close", async () => {
		const db = database();
		const answers: ((check: ClaudeLoginCheck) => void)[] = [];
		const unused = async () => {
			throw new Error("not in this test");
		};
		const companies = new SharedCloudSecretBrokerCompanies({
			principal: {
				...db.authority,
				companies: async () => ({ schema: "qorpera.broker-principal-companies/v1", companies: [], register: [] }),
				register: unused,
				authority: () => ({}),
				eventVerificationsDue: async () => ({ companies: [] }),
				bankSyncsDue: async () => ({ companies: [] }),
				digitalPostSyncsDue: async () => ({ companies: [] }),
			} as never,
			keyring: db.keyring,
			adapters: [],
			helper: {
				renew: unused,
				beginSignIn: unused,
				readSignIn: unused,
				listCompletedSignIns: async () => [],
				finishSignIn: async () => undefined,
				checkClaudeLogin: () => new Promise((resolve) => answers.push(resolve)),
			},
		});
		const pass = companies.upkeep();
		await vi.advanceTimersByTimeAsync(0);
		const closing = companies.close();
		await vi.advanceTimersByTimeAsync(24_000);
		expect(await settled(closing)).toBe(false);
		answers[0]?.({ outcome: "renewed", credentials: b64(credentials("v2")) });
		await vi.advanceTimersByTimeAsync(0);
		await pass;
		await closing;
		expect(db.login.version).toBe(2);
	});
});

describe("a helper whose vault is gone", () => {
	const old = { ".credentials.json": b64(credentials("v1")), ".claude.json": b64(SETTINGS) };
	const fresh = { ...old, ".credentials.json": b64(credentials("v2")) };
	const renewed = { outcome: "renewed", credentials: b64(credentials("v2")) } as const;
	const unused = { renew: async () => ({ outcome: "transient", reason: "unused" }) as const };
	const closers: (() => Promise<void>)[] = [];
	afterEach(async () => {
		for (const close of closers.splice(0)) await close();
	});
	async function helper(
		check?: (files: unknown, signal: AbortSignal) => Promise<ClaudeLoginCheck>,
		kept: { claudeChecksKept?: number; claudeChecksKeptMs?: number } = {},
	) {
		const root = await mkdtemp(join(tmpdir(), "claude-kept-"));
		const socketPath = join(root, "helper.sock");
		const [token, vaultToken] = [0, 1].map(() => randomBytes(32).toString("base64url")) as [string, string];
		const answers: ((check: ClaudeLoginCheck) => void)[] = [];
		const checkClaudeLogin = vi.fn(
			check ?? (() => new Promise<ClaudeLoginCheck>((resolve) => answers.push(resolve))),
		);
		const service = new ModelLoginHelperService({
			socketPath,
			token,
			vaultToken,
			renewer: unused,
			claude: { checkClaudeLogin },
			...kept,
		});
		await service.start();
		closers.push(async () => {
			await service.close(0);
			await rm(root, { recursive: true, force: true });
		});
		output.length = 0;
		return {
			service,
			answers,
			checkClaudeLogin,
			vault: new ModelLoginHelperClient({ socketPath, token: vaultToken }),
			brokers: new ModelLoginHelperClient({ socketPath, token }),
		};
	}
	const soon = () => AbortSignal.timeout(5000);
	const pause = () => new Promise((resolve) => setTimeout(resolve, 50));
	const open = async (work: Promise<unknown>) =>
		(await Promise.race([work.then(() => "closed"), Promise.resolve("open")])) === "open";
	async function leftBehind(vault: ModelLoginHelperClient, answers: unknown[], files = old) {
		const before = answers.length;
		const killed = new AbortController();
		const asked = vault.checkClaudeLogin(files, killed.signal);
		await vi.waitFor(() => expect(answers).toHaveLength(before + 1));
		killed.abort(new Error("killed"));
		await expect(asked).rejects.toThrow();
		await pause();
	}

	it("ends the renewal all the same, and gives the new login to the vault that asks again", async () => {
		const { answers, checkClaudeLogin, vault } = await helper();
		const killed = new AbortController();
		const asked = vault.checkClaudeLogin(old, killed.signal);
		await vi.waitFor(() => expect(answers).toHaveLength(1));
		killed.abort(new Error("killed"));
		await expect(asked).rejects.toThrow();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(checkClaudeLogin.mock.calls[0]?.[1].aborted).toBe(false);
		const again = vault.checkClaudeLogin(old, soon());
		await new Promise((resolve) => setTimeout(resolve, 50));
		answers[0]?.(renewed);
		expect(await again).toEqual(renewed);
		expect(await vault.checkClaudeLogin(old, soon())).toEqual(renewed);
		expect(checkClaudeLogin).toHaveBeenCalledTimes(1);
	});

	it("keeps it until the vault comes with the new one, and never for the other client", async () => {
		const { checkClaudeLogin, vault, brokers } = await helper(async () => renewed);
		await vault.checkClaudeLogin(old, soon());
		await vault.checkClaudeLogin(old, soon());
		expect(checkClaudeLogin).toHaveBeenCalledTimes(1);
		await brokers.checkClaudeLogin(old, soon());
		expect(checkClaudeLogin).toHaveBeenCalledTimes(2);
		await brokers.checkClaudeLogin(fresh, soon());
		await vault.checkClaudeLogin(old, soon());
		expect(checkClaudeLogin).toHaveBeenCalledTimes(3);
		checkClaudeLogin.mockResolvedValueOnce({ outcome: "unchanged" });
		await vault.checkClaudeLogin(fresh, soon());
		await vault.checkClaudeLogin(old, soon());
		expect(checkClaudeLogin).toHaveBeenCalledTimes(5);
	});

	it("keeps no other answer, so a login that failed once is asked for again", async () => {
		for (const outcome of ["unchanged", "refused", "failed"] as const) {
			const { checkClaudeLogin, vault } = await helper(async () => ({ outcome }));
			expect(await vault.checkClaudeLogin(old, soon())).toEqual({ outcome });
			expect(await vault.checkClaudeLogin(old, soon())).toEqual({ outcome });
			expect(checkClaudeLogin).toHaveBeenCalledTimes(2);
		}
		const { checkClaudeLogin, vault } = await helper(async () => {
			throw new Error("no answer");
		});
		expect(await vault.checkClaudeLogin(old, soon())).toEqual({ outcome: "failed" });
		expect(await vault.checkClaudeLogin(old, soon())).toEqual({ outcome: "failed" });
		expect(checkClaudeLogin).toHaveBeenCalledTimes(2);
	});

	it("gives the waiting vault its answer whenever the renewal ends, and not before", async () => {
		const { answers, vault } = await helper();
		const turns = async () => {
			for (let turn = 0; turn < 200; turn += 1) await new Promise((resolve) => setImmediate(resolve));
		};
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const waits = vi.spyOn(AbortSignal, "timeout");
		try {
			const asked = vault.checkClaudeLogin(old, new AbortController().signal);
			while (answers.length === 0) await turns();
			await vi.advanceTimersByTimeAsync(CLAUDE_CHECK_ENDS_MS - 1);
			await turns();
			expect(await open(asked)).toBe(true);
			answers[0]?.(renewed);
			expect(await asked).toEqual(renewed);
			expect(waits.mock.calls).toEqual([[CLAUDE_CHECK_ENDS_MS + 5000]]);
		} finally {
			waits.mockRestore();
			vi.useRealTimers();
		}
	});

	it("still gives a kept login while it stops, waits for that, and begins nothing new", async () => {
		const { service, answers, checkClaudeLogin, vault, brokers } = await helper();
		await leftBehind(vault, answers);
		answers[0]?.(renewed);
		await pause();
		const closing = service.close();
		await pause();
		expect(await open(closing)).toBe(true);
		const other = { ...old, ".credentials.json": b64(credentials("other")) };
		await expect(vault.checkClaudeLogin(other, soon())).rejects.toThrow();
		await expect(brokers.checkClaudeLogin(old, soon())).rejects.toThrow();
		await expect(vault.renew(JSON.stringify({ tokens: {} }), soon())).rejects.toThrow();
		expect(await open(closing)).toBe(true);
		expect(await vault.checkClaudeLogin(old, soon())).toEqual(renewed);
		await closing;
		expect(checkClaudeLogin).toHaveBeenCalledTimes(1);
		expect(output).toEqual([]);
	});

	it("gives a renewal that is still under way while it stops to the vault that asks again", async () => {
		const { service, answers, checkClaudeLogin, vault } = await helper();
		await leftBehind(vault, answers);
		const closing = service.close();
		const again = vault.checkClaudeLogin(old, soon());
		await pause();
		expect(await open(closing)).toBe(true);
		answers[0]?.(renewed);
		expect(await again).toEqual(renewed);
		await closing;
		expect(checkClaudeLogin).toHaveBeenCalledTimes(1);
		expect(output).toEqual([]);
	});

	it("waits no longer than its own time for a login nobody fetches, and says so", async () => {
		const { service, answers, vault } = await helper();
		await leftBehind(vault, answers);
		const closing = service.close(400);
		await pause();
		answers[0]?.(renewed);
		await pause();
		expect(await open(closing)).toBe(true);
		expect(output).toEqual([]);
		await closing;
		expect(output).toHaveLength(1);
		expect(output[0]).toContain("no vault has fetched is dropped (the helper stops)");
	});

	it("counts a login as fetched only when the answer went out", async () => {
		const { service, answers, vault } = await helper();
		const asked = vault.checkClaudeLogin(old, soon());
		await vi.waitFor(() => expect(answers).toHaveLength(1));
		const end = vi.spyOn(ServerResponse.prototype, "end").mockImplementationOnce(function (this: ServerResponse) {
			this.destroy();
			return this;
		});
		answers[0]?.(renewed);
		await expect(asked).rejects.toThrow();
		end.mockRestore();
		await service.close(100);
		expect(output.join("\n")).toContain("no vault has fetched");
	});

	it("drops the fetched ones first when it keeps too many, and says when it drops another", async () => {
		const login = (name: string) => ({ ...old, ".credentials.json": b64(credentials(name)) });
		const given = (name: string) => ({ outcome: "renewed", credentials: b64(credentials(`${name}-new`)) }) as const;
		const { answers, checkClaudeLogin, vault } = await helper(undefined, { claudeChecksKept: 2 });
		const fetches = async (name: string) => {
			const before = answers.length;
			const asked = vault.checkClaudeLogin(login(name), soon());
			await vi.waitFor(() => expect(answers).toHaveLength(before + 1));
			answers.at(-1)?.(given(name));
			await asked;
			await pause();
		};
		await leftBehind(vault, answers, login("a"));
		answers[0]?.(given("a"));
		await fetches("b");
		await fetches("c");
		expect(output).toEqual([]);
		expect(await vault.checkClaudeLogin(login("c"), soon())).toEqual(given("c"));
		expect(checkClaudeLogin).toHaveBeenCalledTimes(3);
		for (const name of ["d", "e"]) {
			await leftBehind(vault, answers, login(name));
			answers.at(-1)?.(given(name));
			await pause();
		}
		expect(output).toHaveLength(1);
		expect(output[0]).toContain("no vault has fetched is dropped (too many are kept)");
		expect(await vault.checkClaudeLogin(login("d"), soon())).toEqual(given("d"));
		expect(await vault.checkClaudeLogin(login("e"), soon())).toEqual(given("e"));
		expect(checkClaudeLogin).toHaveBeenCalledTimes(5);
	});

	it("keeps a login a day at most, and says when nobody has fetched it by then", async () => {
		const { answers, vault } = await helper(undefined, { claudeChecksKeptMs: 80 });
		await leftBehind(vault, answers);
		answers[0]?.(renewed);
		await vi.waitFor(() => expect(output.join("\n")).toContain("is dropped (it was kept for a day)"));
	});

	it("ends Claude Code when its own time to stop is over", async () => {
		const { service, answers, checkClaudeLogin, vault } = await helper();
		const asked = vault.checkClaudeLogin(old, soon());
		await vi.waitFor(() => expect(answers).toHaveLength(1));
		await Promise.all([service.close(0), expect(asked).rejects.toThrow()]);
		expect(checkClaudeLogin.mock.calls[0]?.[1].aborted).toBe(true);
	});

	it("says nothing at its stop of a login the vault has fetched", async () => {
		const { service, vault } = await helper(async () => renewed);
		await vault.checkClaudeLogin(old, soon());
		await service.close();
		expect(output).toEqual([]);
	});

	it("loses nothing with a vault that is killed before it has saved", async () => {
		const db = database();
		const { checkClaudeLogin, vault } = await helper(async () => renewed);
		const killed = new CloudClaudeLoginRenewer({
			authority: { ...db.authority, commitClaudeLoginRenewal: () => new Promise(() => undefined) },
			checker: vault,
			keyring: db.keyring,
		});
		void killed.check(db.login.id, "poll");
		await vi.waitFor(() => expect(checkClaudeLogin).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(db.login.version).toBe(1);
		db.login.token = null;
		const next = new CloudClaudeLoginRenewer({ authority: db.authority, checker: vault, keyring: db.keyring });
		expect(await next.check(db.login.id, "poll")).toBe("renewed");
		expect(checkClaudeLogin).toHaveBeenCalledTimes(1);
		expect(db.login.version).toBe(2);
		expect(await db.opened()).toEqual({ ".credentials.json": credentials("v2"), ".claude.json": SETTINGS });
	});
});

describe("the open for a run", () => {
	it("checks at the open and at each poll, answers current to a run that holds the newest, and the newer files else", async () => {
		const db = database();
		const renewer = new CloudClaudeLoginRenewer({
			authority: db.authority,
			checker: checker([{ outcome: "unchanged" }, { outcome: "renewed", credentials: b64(credentials("v2")) }]),
			keyring: db.keyring,
		});
		const vault = new CloudClaudeLoginVault({ authority: db.runAuthority, keyring: db.keyring, renewer });
		const run = binding();
		const first = await vault.open({ binding: run }, AbortSignal.timeout(5000));
		expect(first).toMatchObject({ state: "open", version: 1 });
		const polled = await vault.open({ binding: run, knownVersion: 1 }, AbortSignal.timeout(5000));
		expect(polled.state).toBe("open");
		if (polled.state !== "open" || !("files" in polled)) throw new Error("open expected");
		expect(polled.version).toBe(2);
		expect(Buffer.from(polled.files[".credentials.json"] as string, "base64").toString()).toBe(credentials("v2"));
		expect(await vault.open({ binding: run, knownVersion: 2 }, AbortSignal.timeout(5000))).toEqual({
			schema: "qorpera.claude-login-files-for-run/v1",
			state: "current",
			claudeLoginId: db.login.id,
			version: 2,
		});
		expect(db.calls).toEqual([
			"open:-",
			"take:open",
			"release:unchanged",
			"open:1",
			"take:poll",
			"commit",
			"open:1",
			"open:2",
			"take:poll",
			"release:unchanged",
		]);
	});

	it("answers SIGNED_OUT at once when the open's own check signs the login out", async () => {
		const db = database();
		db.login.refusedVersion = 1;
		const vault = new CloudClaudeLoginVault({
			authority: db.runAuthority,
			keyring: db.keyring,
			renewer: new CloudClaudeLoginRenewer({
				authority: db.authority,
				checker: checker([{ outcome: "refused" }]),
				keyring: db.keyring,
			}),
		});
		expect(await vault.open({ binding: binding() }, AbortSignal.timeout(5000))).toEqual({
			schema: "qorpera.claude-login-files-for-run/v1",
			state: "refused",
			reason: "SIGNED_OUT",
		});
		expect(db.calls).toEqual(["open:-", "take:open", "release:refused", "open:-"]);
	});

	it("answers a first open busy while its renewal still runs, and a poll with what it has", async () => {
		const db = database();
		let finish: (check: ClaudeLoginCheck) => void = () => undefined;
		let checks = 0;
		const renewer = new CloudClaudeLoginRenewer({
			authority: db.authority,
			checker: {
				checkClaudeLogin: () =>
					checks++ === 0
						? new Promise((resolve) => {
								finish = resolve;
							})
						: Promise.resolve({ outcome: "unchanged" }),
			},
			keyring: db.keyring,
			openWaitMs: 20,
			firstOpenWaitMs: 40,
		});
		const vault = new CloudClaudeLoginVault({ authority: db.runAuthority, keyring: db.keyring, renewer });
		const error = await vault
			.open({ binding: binding() }, AbortSignal.timeout(5000))
			.catch((caught: unknown) => caught);
		expect(cloudVaultDatabaseBusy(error)).toBe(true);
		expect(await vault.open({ binding: binding(), knownVersion: 1 }, AbortSignal.timeout(5000))).toMatchObject({
			state: "current",
			version: 1,
		});
		finish({ outcome: "renewed", credentials: b64(credentials("v2")) });
		for (let i = 0; i < 100 && db.login.version === 1; i++) await new Promise((r) => setTimeout(r, 5));
		expect(await vault.open({ binding: binding() }, AbortSignal.timeout(5000))).toMatchObject({
			state: "open",
			version: 2,
		});
	});

	it("answers a signed-out login's refusal and checks nothing", async () => {
		const db = database();
		db.login.status = "revoked";
		const vault = new CloudClaudeLoginVault({
			authority: db.runAuthority,
			keyring: db.keyring,
			renewer: new CloudClaudeLoginRenewer({ authority: db.authority, checker: checker([]), keyring: db.keyring }),
		});
		expect(await vault.open({ binding: binding(), knownVersion: 3 }, AbortSignal.timeout(5000))).toEqual({
			schema: "qorpera.claude-login-files-for-run/v1",
			state: "refused",
			reason: "SIGNED_OUT",
		});
		expect(db.calls).toEqual(["open:3"]);
	});
});

describe("the helper's check, with Claude Code's own status", () => {
	const roots: string[] = [];
	afterEach(async () => {
		for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
	});

	async function fakeClaude(script: string): Promise<{ path: string; temporaryRoot: string }> {
		const root = await mkdtemp(join(tmpdir(), "claude-check-"));
		roots.push(root);
		const path = join(root, "claude");
		await writeFile(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
		await chmod(path, 0o755);
		const temporaryRoot = join(root, "tmp");
		await mkdir(temporaryRoot, { mode: 0o700 });
		return { path, temporaryRoot };
	}

	const files = { ".credentials.json": b64(credentials("v1")), ".claude.json": b64(SETTINGS) };
	const ending = (tag: string, minutes: number) =>
		JSON.stringify({
			claudeAiOauth: {
				accessToken: `${CANARY}-${tag}`,
				refreshToken: `${CANARY}-r-${tag}`,
				expiresAt: Date.now() + minutes * 60_000,
			},
		});
	const save = (text: string) =>
		`printf '%s' '${text}' > "$CLAUDE_CONFIG_DIR/new" && mv "$CLAUDE_CONFIG_DIR/new" "$CLAUDE_CONFIG_DIR/.credentials.json"`;
	const LOGGED_IN = `echo '{"loggedIn": true, "authMethod": "claude.ai"}'`;
	const LOGGED_OUT = `echo '{"loggedIn": false, "authMethod": "none"}'; exit 1`;

	async function check(login: string, commands: { renewal?: string; status: string }) {
		const fake = await fakeClaude(`echo "$1" >> "$(dirname "$0")/calls"
case "$*" in
"auth status --json") ${commands.status} ;;
"-p x "*) ${commands.renewal ?? "exit 9"}; echo ended >> "$(dirname "$0")/calls"; exit 1 ;;
*) exit 9 ;;
esac`);
		const outcome = await checkClaudeLogin(
			{
				driver: new OfficialCliNativeHarnessDriver("/nonexistent/codex", fake.path, undefined),
				renewal: new ClaudeLoginReader({ claudePath: fake.path, temporaryRoot: fake.temporaryRoot }),
				temporaryRoot: fake.temporaryRoot,
			},
			{ ...files, ".credentials.json": b64(login) },
			AbortSignal.timeout(20_000),
		);
		expect(await readdir(fake.temporaryRoot)).toEqual([]);
		const calls = (await readFile(join(dirname(fake.path), "calls"), "utf8")).trim().split("\n");
		return { outcome, calls };
	}

	it("asks only for Claude Code's status while the token has more than five minutes left", async () => {
		for (const [status, outcome] of [
			[LOGGED_IN, "unchanged"],
			[LOGGED_OUT, "refused"],
			["echo 'not json'", "failed"],
			[`${LOGGED_IN}; exit 3`, "failed"],
			[`rm "$CLAUDE_CONFIG_DIR/.credentials.json"; ${LOGGED_IN}`, "failed"],
		] as const)
			expect(await check(ending("v1", 6), { status })).toEqual({ outcome: { outcome }, calls: ["auth"] });
	});

	it("keeps a file Claude Code changed even when its status ends badly", async () => {
		const next = ending("v2", 480);
		expect(await check(ending("v1", 6), { status: `${save(next)}; echo 'cut short'; exit 3` })).toEqual({
			outcome: { outcome: "renewed", credentials: b64(next) },
			calls: ["auth"],
		});
	});

	it("renews a token at its end with a command that needs it, and waits until the new one is saved", async () => {
		for (const minutes of [4.9, 0, -900]) {
			const next = ending("v2", 480);
			const renewal = `${save(ending("v1b", minutes))}; sleep 0.5; ${save(next)}; sleep 30`;
			const started = Date.now();
			expect(await check(ending("v1", minutes), { renewal, status: LOGGED_IN })).toEqual({
				outcome: { outcome: "renewed", credentials: b64(next) },
				calls: ["-p", "auth"],
			});
			expect(Date.now() - started).toBeLessThan(15_000);
		}
	});

	it("counts a token at its end that was not renewed as failed, and says so", async () => {
		const said = output.length;
		expect((await check(ending("v1", -900), { renewal: ":", status: LOGGED_IN })).outcome).toEqual({
			outcome: "failed",
		});
		expect((await check(ending("v1", 4), { renewal: "exit 1", status: LOGGED_IN })).outcome).toEqual({
			outcome: "failed",
		});
		expect((await check(credentials("v1"), { renewal: ":", status: LOGGED_IN })).outcome).toEqual({
			outcome: "failed",
		});
		expect(output.slice(said)).toEqual([
			"Model login helper: a Claude login's access token has ended and could not be renewed just now; it is tried again.",
			"Model login helper: a Claude login's access token is about to end and could not be renewed just now; it is tried again.",
			"Model login helper: a Claude login does not say when its access token ends; its check counts as failed.",
		]);
	});

	it("answers refused when Claude Code signed the login out, and says so in other words than a failed renewal", async () => {
		for (const status of [LOGGED_OUT, LOGGED_IN, "exit 3"]) {
			const said = output.length;
			const renewal = save('{"claudeAiOauth":{"accessToken":"","refreshToken":"","expiresAt":0}}');
			expect((await check(ending("v1", -1), { renewal, status })).outcome).toEqual({ outcome: "refused" });
			expect(output.slice(said)).toEqual([
				"Model login helper: a Claude login was refused, not just its access token; a second refusal means that the login itself has ended and its owner has to sign in again.",
			]);
		}
	});

	it("serves the check over the helper's socket, for an authenticated client only", async () => {
		const root = await mkdtemp(join(tmpdir(), "claude-check-socket-"));
		roots.push(root);
		const socketPath = join(root, "helper.sock");
		const token = randomBytes(32).toString("base64url").slice(0, 43);
		const seen: Record<string, string | undefined>[] = [];
		const service = new ModelLoginHelperService({
			socketPath,
			token,
			renewer: { renew: async () => ({ outcome: "transient", reason: "unused" }) },
			claude: {
				checkClaudeLogin: async (sent) => {
					seen.push({ ...sent });
					return { outcome: "renewed", credentials: b64(credentials("v2")) };
				},
			},
		});
		await service.start();
		try {
			const client = new ModelLoginHelperClient({ socketPath, token });
			expect(await client.checkClaudeLogin(files, AbortSignal.timeout(5000))).toEqual({
				outcome: "renewed",
				credentials: b64(credentials("v2")),
			});
			expect(seen).toEqual([files]);
			const stranger = new ModelLoginHelperClient({
				socketPath,
				token: randomBytes(32).toString("base64url").slice(0, 43),
			});
			await expect(stranger.checkClaudeLogin(files, AbortSignal.timeout(5000))).rejects.toThrow();
			await expect(
				client.checkClaudeLogin({ ".claude.json": b64(SETTINGS) }, AbortSignal.timeout(5000)),
			).rejects.toThrow();
			expect(seen).toHaveLength(1);
		} finally {
			await service.close();
		}
	});

	it("reads loggedIn from Claude Code's output and nothing else", () => {
		expect(claudeStatusLoggedIn('warn\n{\n  "loggedIn": true,\n  "email": "a@b.c"\n}\n')).toBe(true);
		expect(claudeStatusLoggedIn('{"loggedIn": false}')).toBe(false);
		expect(claudeStatusLoggedIn('{"loggedIn": "yes"}')).toBeUndefined();
		expect(claudeStatusLoggedIn("")).toBeUndefined();
		expect(parseClaudeLoginCheck({ schema: "qorpera.claude-login-check/v1", outcome: "unchanged" })).toEqual({
			outcome: "unchanged",
		});
		expect(() => parseClaudeLoginCheck({ schema: "qorpera.claude-login-check/v1", outcome: "renewed" })).toThrow();
		expect(() => claudeLoginCheckFiles({ ".credentials.json": b64("x"), "notes.txt": b64("y") })).toThrow();
	});
});

describe("the vault's database calls, its route and its upkeep", () => {
	function recording() {
		const queries: { text: string; values: readonly unknown[] }[] = [];
		return {
			queries,
			database: {
				async query<Row extends Record<string, unknown>>(text: string, values: readonly unknown[]) {
					queries.push({ text, values });
					return { rowCount: 1, rows: [{ result: { ok: true } } as unknown as Row] };
				},
			},
		};
	}

	it("calls migration 810000's functions with their arguments in order", async () => {
		const { queries, database } = recording();
		const principalId = randomUUID();
		const principal = new PostgresCloudSecretBrokerPrincipal({
			database,
			principalId,
			principalSecret: randomBytes(32).toString("base64url"),
		});
		const loginId = randomUUID();
		const token = randomUUID();
		const signal = AbortSignal.timeout(5000);
		await principal.takeClaudeLoginRenewal({ claudeLoginId: loginId, purpose: "poll" }, signal);
		await principal.takeIdleClaudeLoginRenewal(signal);
		await principal.commitClaudeLoginRenewal(
			{
				claudeLoginId: loginId,
				token,
				baseVersion: 3,
				baseEnvelopeSha256: "a".repeat(64),
				keyId: "vault-root-1",
				encryptedEnvelope: Buffer.from("sealed"),
				envelopeSha256: "b".repeat(64),
			},
			signal,
		);
		await principal.releaseClaudeLoginRenewal({ claudeLoginId: loginId, token, outcome: "refused" }, signal);
		const capability = queries[0]?.values[1];
		expect(queries.map((query) => query.text)).toEqual([
			"select public.qorpera_take_claude_login_renewal($1::uuid,$2::text,$3::uuid,$4::text) as result",
			"select public.qorpera_take_idle_claude_login_renewal($1::uuid,$2::text) as result",
			"select public.qorpera_commit_claude_login_renewal($1::uuid,$2::text,$3::uuid,$4::uuid,$5::bigint,$6::text,$7::text,$8::text,$9::text) as result",
			"select public.qorpera_release_claude_login_renewal($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text) as result",
		]);
		expect(queries.map((query) => query.values)).toEqual([
			[principalId, capability, loginId, "poll"],
			[principalId, capability],
			[
				principalId,
				capability,
				loginId,
				token,
				3,
				"a".repeat(64),
				"vault-root-1",
				Buffer.from("sealed").toString("base64"),
				"b".repeat(64),
			],
			[principalId, capability, loginId, token, "refused"],
		]);
		expect(capability).toMatch(/^[0-9a-f]{64}$/);
		const run = recording();
		const authorityId = randomUUID();
		const authority = new PostgresCloudSecretBrokerAuthority({
			database: run.database,
			brokerAuthorityId: authorityId,
			brokerCapability: randomBytes(32).toString("base64url"),
		});
		const bound = binding();
		await authority.openClaudeLoginForRun(bound, signal);
		await authority.openClaudeLoginForRun(bound, signal, 4);
		expect(run.queries.map((query) => query.text)).toEqual([
			"select public.qorpera_open_claude_login_for_run($1::uuid,$2::text,$3::jsonb) as result",
			"select public.qorpera_open_claude_login_for_run($1::uuid,$2::text,$3::jsonb,$4::bigint) as result",
		]);
		expect(run.queries[1]?.values).toEqual([authorityId, run.queries[0]?.values[1], JSON.stringify(bound), 4]);
	});

	it("serves a poll its current version and a first open busy over the route, and the client reads both", async () => {
		const db = database();
		let first = true;
		const vault = new CloudClaudeLoginVault({
			authority: db.runAuthority,
			keyring: db.keyring,
			renewer: {
				checkForRun: async (_id, purpose) => {
					if (purpose === "open" && first) {
						first = false;
						return "pending";
					}
					return "keep";
				},
			},
		});
		const refuse = async () => {
			throw new Error("not in this test");
		};
		const companyId = randomUUID();
		const companies: CloudSecretBrokerCompanies = {
			resolve: async (id) =>
				id === companyId
					? {
							companyId,
							broker: new CloudSecretBroker({
								authority: {
									describeCapture: refuse,
									completeCapture: refuse,
									authorizeOperation: refuse,
									authorizeRepositoryCredential: refuse,
								},
								keyring: db.keyring,
								adapters: [],
							}),
							modelLogins: {} as never,
							modelLoginSignIns: undefined,
							modelLoginUsage: {} as never,
							claudeLogins: vault,
						}
					: undefined,
			signingIn: () => undefined,
		};
		const runtimeToken = randomBytes(32).toString("base64url");
		const service = new HttpCloudSecretBrokerService(companies, runtimeToken, {
			proveBinding: async () => undefined,
		});
		const port = await service.start();
		try {
			const run = binding();
			const holder = `job.${run.jobId}.${randomBytes(32).toString("base64url")}`;
			const client = {
				origin: `http://127.0.0.1:${port}`,
				runtimeToken,
				companyId,
				holder: () => holder,
				allowLoopback: true,
			};
			await expect(openClaudeLoginForRun(client, run, AbortSignal.timeout(5000))).rejects.toBeInstanceOf(
				CloudSecretBrokerBusyError,
			);
			const opened = await openClaudeLoginForRun(client, run, AbortSignal.timeout(5000));
			if ("refused" in opened) throw new Error("refused");
			expect(opened.version).toBe(1);
			expect(await openClaudeLoginForRun(client, run, AbortSignal.timeout(5000), 1)).toEqual({
				current: true,
				claudeLoginId: db.login.id,
				version: 1,
			});
			const newer = await openClaudeLoginForRun(client, run, AbortSignal.timeout(5000), 7);
			expect("files" in newer && newer.version === 1).toBe(true);
			expect(db.calls.filter((call) => call.startsWith("open:"))).toEqual(["open:-", "open:-", "open:1", "open:7"]);
			const raw = await fetch(`http://127.0.0.1:${port}/v1/claude-logins/open?company=${companyId}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${runtimeToken}`,
					"x-qorpera-identity": holder,
				},
				body: JSON.stringify({ schema: "qorpera.claude-login-open-request/v1", binding: run, knownVersion: 0 }),
			});
			expect(raw.status).toBe(403);
		} finally {
			await service.close();
		}
	});

	it("runs the Claude idle pass in the shared vault's upkeep only with a helper that checks Claude logins", async () => {
		const takes: string[] = [];
		const principal = {
			companies: async () => ({ schema: "qorpera.broker-principal-companies/v1", companies: [], register: [] }),
			register: async () => undefined,
			authority: () => ({}) as never,
			eventVerificationsDue: async () => ({ companies: [] }),
			bankSyncsDue: async () => ({ companies: [] }),
			digitalPostSyncsDue: async () => ({ companies: [] }),
			takeClaudeLoginRenewal: async () => ({ schema: "qorpera.claude-login-renewal/v1", renewal: null }),
			takeIdleClaudeLoginRenewal: async () => {
				takes.push("idle");
				return { schema: "qorpera.claude-login-renewal/v1", renewal: null };
			},
			commitClaudeLoginRenewal: async () => ({}),
			releaseClaudeLoginRenewal: async () => ({}),
		};
		const keyring = new CloudSecretKeyring({}, { "vault-root-1": randomBytes(32) });
		const helper = {
			renew: async () => ({ outcome: "transient" as const, reason: "unused" }),
			beginSignIn: async () => ({ status: "preparing" as const }),
			readSignIn: async () => ({ status: "unknown" as const }),
			listCompletedSignIns: async () => [],
			finishSignIn: async () => undefined,
		};
		await new SharedCloudSecretBrokerCompanies({
			principal: principal as never,
			keyring,
			adapters: [],
			helper,
		}).upkeep();
		expect(takes).toEqual([]);
		await new SharedCloudSecretBrokerCompanies({
			principal: principal as never,
			keyring,
			adapters: [],
			helper: { ...helper, checkClaudeLogin: async () => ({ outcome: "unchanged" as const }) },
		}).upkeep();
		expect(takes).toEqual(["idle"]);
	});
});
