import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeAccountRefreshBody } from "@qorpera/cloud-client/native-account-refresh";
import {
	CLAUDE_BOX_CONFIGURATION,
	claudeBoxInvocation,
	claudeBoxInvocationLogin,
	claudeBoxSecret,
} from "@qorpera/runtime/cloud-claude-box";
import { withoutClaudeKeys } from "@qorpera/runtime/cloud-claude-key-use";
import { ClaudeLoginReader } from "@qorpera/runtime/cloud-claude-login-reader";
import {
	type ClaudeLoginFiles,
	CloudClaudeLoginRenewer,
	checkClaudeLogin,
} from "@qorpera/runtime/cloud-claude-login-renewal";
import { CloudClaudeLoginVault } from "@qorpera/runtime/cloud-claude-login-vault";
import {
	CLAUDE_YEAR_KEY_FIELD,
	claudeYearKeyText,
	parseClaudeYearKeyText,
	readClaudeSetupScreen,
} from "@qorpera/runtime/cloud-claude-year-key";
import { ModelLoginHelperClient, ModelLoginHelperService } from "@qorpera/runtime/cloud-model-login-helper";
import { CodexSignIns, type ModelLoginSignInBinding } from "@qorpera/runtime/cloud-model-login-sign-in";
import {
	ClaudeCodeRefused,
	CloudModelLoginSignIns,
	type ModelLoginSignInAuthority,
} from "@qorpera/runtime/cloud-model-login-vault-sign-in";
import { CloudModelLoginUsage, type ModelLoginUsageAuthority } from "@qorpera/runtime/cloud-model-login-vault-usage";
import {
	NATIVE_CLAUDE_CODE_EGRESS_HOSTS,
	NATIVE_CLAUDE_SIGN_IN_EGRESS_HOSTS,
} from "@qorpera/runtime/cloud-native-egress";
import {
	launchIsolatedNativeProcess,
	nativeIsolationEgressHosts,
	nativeIsolationInvocation,
} from "@qorpera/runtime/cloud-native-isolation";
import { openClaudeCredentialForRun, openClaudeLoginForRun } from "@qorpera/runtime/cloud-secret-broker-http";
import { CloudSecretKeyring } from "@qorpera/runtime/cloud-secret-crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

const KEY = ["sk-ant", "oat01", `YEARCANARY${"x".repeat(85)}`].join("-");
const LINK = "https://claude.ai/oauth/authorize?Iabcdefghijklmnopqrstuvwxyz0123456789ABCDEF";
const CODE = "anthropic-code-1234#state-5678";
const RESETS_AT = 4_000_000_000;

const FAKE = `#!${process.execPath}
const fs = require("node:fs");
const log = (line) => fs.appendFileSync(process.env.FAKE_LOG, line + "\\n");
const args = process.argv.slice(2);
log("ARGS " + JSON.stringify(args));
log("ENVIRONMENT " + JSON.stringify(process.env));
if (args[0] === "setup-token") {
	if (!process.stdin.isTTY) process.exit(64);
	process.stdin.setRawMode(true);
	const at = (row, text) => process.stdout.write("\\x1b[" + row + ";1H\\x1b[2K" + text);
	at(2, " This will guide you through long-lived (1-year) auth token setup for your Claude account.");
	at(4, " ${LINK}");
	setTimeout(() => at(6, " Paste code here if prompted > "), 300);
	let typed = "";
	process.stdin.on("data", (data) => {
		for (const character of data.toString()) {
			if (character === "\\x03") process.exit(0);
			if (character !== "\\r") typed += character;
			else if (typed === process.env.FAKE_CODE) {
				at(6, " \\u2714 Long-lived authentication token created");
				at(8, " Your OAuth token (valid for 1 year):");
				at(10, " ${KEY.slice(0, 70)}");
				setTimeout(() => {
					process.stdout.write("\\x1b[10;72H${KEY.slice(70)}");
					at(12, " Use this token by setting: export CLAUDE_CODE_OAUTH_TOKEN=<token>\\r\\n");
					if (!process.env.FAKE_STAYS) process.exit(0);
				}, 700);
			} else at(8, " OAuth error: That code wasn't accepted.  Press Enter to retry");
		}
		at(6, " Paste code here if prompted > " + "*".repeat(Math.max(0, typed.length - 6)) + typed.slice(-6));
	});
	setTimeout(() => process.exit(0), 30000);
} else {
	const key = fs.readFileSync(Number(process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR), "utf8");
	log("KEY " + (key === ${JSON.stringify(KEY)}));
	log("SAID " + fs.readFileSync(0, "utf8"));
	log("FILES " + fs.readdirSync(process.env.CLAUDE_CONFIG_DIR).join());
	process.stdout.write(process.env.FAKE_ANSWER);
}
`;

const cleanups: (() => Promise<void>)[] = [];
const output: string[] = [];
for (const name of ["log", "error", "warn", "info"] as const) {
	const original = console[name];
	console[name] = (...args: unknown[]) => {
		output.push(args.map(String).join(" "));
		original(...args);
	};
}
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	expect(output.join("\n")).not.toContain("YEARCANARY");
});
const signal = () => AbortSignal.timeout(20_000);

async function temporary(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "year-key-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	return root;
}

async function reader(environment: Record<string, string> = {}) {
	const root = await temporary();
	const claudePath = join(root, "claude");
	const log = join(root, "log");
	const temporaryRoot = join(root, "tmp");
	await mkdir(temporaryRoot);
	await writeFile(claudePath, FAKE);
	await chmod(claudePath, 0o755);
	await writeFile(log, "");
	const made = new ClaudeLoginReader({
		claudePath,
		temporaryRoot,
		environment: { FAKE_LOG: log, FAKE_CODE: CODE, FAKE_ANSWER: "", ...environment },
		timings: { screenMs: 5_000, claimMs: 5_000, settleMs: 100 },
	});
	return { reader: made, temporaryRoot, log: async () => (await readFile(log, "utf8")).split("\n") };
}

function keyring() {
	const made = new CloudSecretKeyring({}, { "vault-root-1": randomBytes(32) });
	cleanups.push(async () => made.close());
	return made;
}

function signInVault(yearKey = true) {
	const companyId = randomUUID();
	const loginId = randomUUID();
	const memberId = randomUUID();
	const capability = randomBytes(32).toString("base64url");
	const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
	const description = {
		schema: "qorpera.model-login-sign-in/v2",
		loginId,
		loginKind: "claude",
		hostId: null,
		profileId: companyId,
		computeIdentityId: randomUUID(),
		computeIdentityOwnershipKind: "member",
		computeIdentityOwnerUserId: memberId,
		computeIdentityOwnerScopeKey: null,
		clientConnectionId: randomUUID(),
		status: "pending",
		expiresAt,
		keyId: "vault-root-1",
		modelLoginId: null,
		scope: "account",
		...(yearKey ? { yearKey } : {}),
	};
	const completions: Parameters<NonNullable<ModelLoginSignInAuthority["completeClaudeLoginSignIn"]>>[0][] = [];
	const authority: ModelLoginSignInAuthority = {
		describeModelLoginSignIn: vi.fn(async () => ({ ...description })),
		completeModelLoginSignIn: vi.fn(),
		completeClaudeLoginSignIn: vi.fn(async (completion) => {
			completions.push({ ...completion, encryptedEnvelope: Buffer.from(completion.encryptedEnvelope) });
			description.status = "completed";
			return {};
		}),
		modelLoginBrokerCompany: vi.fn(async () => companyId),
		completeChatGptPlanSignIn: vi.fn(),
	};
	return {
		memberId,
		completions,
		authority,
		keyring: keyring(),
		request: {
			companyId,
			capability,
			body: {
				schema: "qorpera.native-provider-login/v1",
				login_id: loginId,
				client_connection_id: description.clientConnectionId,
				compute_identity_id: description.computeIdentityId,
				compute_identity_ownership_kind: "member",
				compute_identity_owner_user_id: memberId,
				compute_identity_owner_scope_key: null,
				provider: "anthropic",
				native_harness: "claude-code",
				login_capability: capability,
				expires_at: expiresAt,
			},
		},
		code: (code: string) => ({
			companyId,
			capability,
			body: { schema: "qorpera.claude-sign-in-code/v1", login_id: loginId, code },
		}),
	};
}

describe.skipIf(process.platform !== "linux")("signing in with a key that lasts a year", () => {
	async function signIns() {
		const made = await reader();
		const service = new CodexSignIns({
			driver: { beginLogin: vi.fn(async () => Promise.reject(new Error("the ordinary sign-in"))) },
			temporaryRoot: made.temporaryRoot,
			claude: true,
			yearKeys: made.reader,
			promptWaitMs: 5_000,
		});
		cleanups.push(() => service.close());
		return { ...made, service };
	}

	it("runs Claude Code's own setup-token, and seals the key it prints under the member's key, nowhere else", async () => {
		const made = await signIns();
		const w = signInVault();
		const vault = new CloudModelLoginSignIns({ authority: w.authority, keyring: w.keyring, helper: made.service });
		const answers = [await vault.signIn(w.request, signal())];
		while (answers.at(-1)?.status === "preparing") answers.push(await vault.signIn(w.request, signal()));
		expect(answers.at(-1)).toMatchObject({ status: "awaiting_member", interaction_url: LINK });
		answers.push(await vault.submitClaudeCode(w.code(` ${CODE}\n`), signal()));
		expect(answers.at(-1)?.status).toBe("completed");
		expect(JSON.stringify(answers)).not.toContain("YEARCANARY");

		const saved = w.completions[0]!;
		expect(saved).toMatchObject({
			providerAccountEmail: null,
			providerAccountReference: null,
			keyId: "vault-root-1",
		});
		expect(Buffer.from(saved.encryptedEnvelope).toString("latin1")).not.toContain("YEARCANARY");
		expect(
			await w.keyring.useMember(
				saved.encryptedEnvelope,
				{ memberId: w.memberId, loginId: saved.claudeLoginId, version: 1, keyId: "vault-root-1" },
				async (fields) => ({ ...fields }),
			),
		).toEqual({ [CLAUDE_YEAR_KEY_FIELD]: KEY });
		await vi.waitFor(async () => expect(await readdir(made.temporaryRoot)).toEqual([]));
		expect((await made.log()).filter((line) => line.startsWith("ARGS "))).toEqual(['ARGS ["setup-token"]']);
	});

	it("takes the key whole also when Claude Code stays open after it", async () => {
		const made = await reader({ FAKE_STAYS: "1" });
		const begun = await made.reader.beginYearKey(await mkdtemp(join(made.temporaryRoot, "stays-")), signal());
		await begun.prompt;
		begun.submitCode(CODE);
		expect(await begun.completed).toEqual({ yearKey: KEY });
	});

	it("refuses a code Claude Code refused, keeps nothing of it, and lets the member start again", async () => {
		const made = await signIns();
		const w = signInVault();
		const vault = new CloudModelLoginSignIns({ authority: w.authority, keyring: w.keyring, helper: made.service });
		while ((await vault.signIn(w.request, signal())).status === "preparing");
		await expect(vault.submitClaudeCode(w.code("not-the-code#at-all"), signal())).rejects.toBeInstanceOf(
			ClaudeCodeRefused,
		);
		expect(w.completions).toEqual([]);
		await vi.waitFor(async () => expect(await readdir(made.temporaryRoot)).toEqual([]));
	});

	it("stops Claude Code when the member cancels or the sign-in runs out", async () => {
		const made = await signIns();
		const folder = await mkdtemp(join(made.temporaryRoot, "cancelled-"));
		const begun = await made.reader.beginYearKey(folder, signal());
		await begun.prompt;
		await begun.cancel();
		await expect(begun.completed).rejects.toThrow();
		const over = new AbortController();
		const late = await made.reader.beginYearKey(await mkdtemp(join(made.temporaryRoot, "late-")), over.signal);
		await late.prompt;
		over.abort();
		await expect(late.completed).rejects.toThrow();
	});
});

it("never mixes the two sign-ins: a helper without year keys fails one, and a login of the other kind is not sealed", async () => {
	const binding = (lasts?: "year"): ModelLoginSignInBinding => ({
		signInId: randomUUID(),
		companyId: randomUUID(),
		computeIdentityId: randomUUID(),
		capabilitySha256: "a".repeat(64),
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
		harness: "claude-code",
		...(lasts ? { lasts } : {}),
	});
	const beginLogin = vi.fn();
	const service = new CodexSignIns({ driver: { beginLogin }, temporaryRoot: await temporary(), claude: true });
	cleanups.push(() => service.close());
	expect(await service.beginSignIn(binding("year"), signal())).toEqual({
		status: "failed",
		reason: "claude_unavailable",
	});
	expect(beginLogin).not.toHaveBeenCalled();
	await expect(service.beginSignIn({ ...binding("year"), harness: undefined }, signal())).rejects.toThrow();

	for (const [yearKey, authJson] of [
		[true, JSON.stringify({ schema: "qorpera.claude-login-files/v1", files: { ".credentials.json": "e30=" } })],
		[false, claudeYearKeyText(KEY)],
	] as const) {
		const w = signInVault(yearKey);
		const helper = {
			beginSignIn: vi.fn(async () => ({ status: "completed" as const, authJson })),
			readSignIn: vi.fn(async () => ({ status: "completed" as const, authJson })),
			listCompletedSignIns: vi.fn(async () => []),
			finishSignIn: vi.fn(async () => undefined),
		};
		const vault = new CloudModelLoginSignIns({ authority: w.authority, keyring: w.keyring, helper });
		const failure = await vault.signIn(w.request, signal()).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(Error);
		expect(String((failure as Error).stack)).not.toContain("YEARCANARY");
		expect(w.completions).toEqual([]);
		expect(helper.finishSignIn).toHaveBeenCalled();
		expect((helper.beginSignIn.mock.calls as unknown as [ModelLoginSignInBinding][])[0]![0].lasts).toBe(
			yearKey ? "year" : undefined,
		);
	}
});

it("carries the kind of sign-in over the helper's socket, and reads a plan by key for the shared vault alone", async () => {
	const root = await temporary();
	const token = randomBytes(32).toString("base64url");
	const vaultToken = randomBytes(32).toString("base64url");
	const beginSignIn = vi.fn(async () => ({ status: "preparing" as const }));
	const usage = {
		observedAt: "2027-01-01T11:00:00.000Z",
		windows: [{ id: "seven_day" as const, label: "Weekly", usedPercent: 28 }],
	};
	const readClaudeYearKeyUsage = vi.fn(async (): Promise<typeof usage | "refused" | null> => usage);
	const service = new ModelLoginHelperService({
		socketPath: join(root, "helper.sock"),
		token,
		vaultToken,
		renewer: { renew: vi.fn() },
		signIns: { beginSignIn, readSignIn: vi.fn(), listCompletedSignIns: vi.fn(), finishSignIn: vi.fn() },
		claudeReads: { readClaudeLogin: vi.fn(), useClaudeReset: vi.fn(), readClaudeYearKeyUsage },
	});
	await service.start();
	cleanups.push(() => service.close());
	const vault = new ModelLoginHelperClient({ socketPath: join(root, "helper.sock"), token: vaultToken });
	const broker = new ModelLoginHelperClient({ socketPath: join(root, "helper.sock"), token });
	const binding = {
		signInId: randomUUID(),
		companyId: randomUUID(),
		computeIdentityId: randomUUID(),
		capabilitySha256: "b".repeat(64),
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
		harness: "claude-code" as const,
		lasts: "year" as const,
	};
	await vault.beginSignIn(binding, signal());
	expect(beginSignIn).toHaveBeenCalledWith(binding, expect.any(AbortSignal));
	await expect(vault.beginSignIn({ ...binding, lasts: "month" as never }, signal())).rejects.toThrow();

	expect(await vault.readClaudeYearKeyUsage(KEY, signal())).toEqual(usage);
	await expect(broker.readClaudeYearKeyUsage(KEY, signal())).rejects.toThrow();
	await expect(vault.readClaudeYearKeyUsage("sk-ant-api03-not-a-year-key", signal())).rejects.toThrow();
	expect(readClaudeYearKeyUsage).toHaveBeenCalledTimes(1);
	readClaudeYearKeyUsage.mockRejectedValueOnce(new Error(KEY));
	expect(await vault.readClaudeYearKeyUsage(KEY, signal())).toBeNull();
	readClaudeYearKeyUsage.mockResolvedValueOnce("refused");
	expect(await vault.readClaudeYearKeyUsage(KEY, signal())).toBe("refused");
});

describe.skipIf(process.platform !== "linux")("reading a plan by one small message", () => {
	const limit = (status: string, utilization: number) =>
		`${JSON.stringify({
			type: "rate_limit_event",
			rate_limit_info: {
				status,
				resetsAt: RESETS_AT,
				rateLimitType: "seven_day",
				unifiedWindows: { seven_day: { utilization, resetsAt: RESETS_AT } },
			},
		})}\n`;

	it("gives Claude Code the key on a descriptor alone, and keeps what it says of the week", async () => {
		const made = await reader({
			FAKE_ANSWER: `not json\n${limit("allowed", 0.41)}{"type":"result","is_error":false}\n`,
		});
		expect(await made.reader.readClaudeYearKeyUsage(KEY, signal())).toMatchObject({
			windows: [{ id: "seven_day", usedPercent: 41, resetAt: new Date(RESETS_AT * 1000).toISOString() }],
		});
		const lines = await made.log();
		const args = JSON.parse(lines.find((line) => line.startsWith("ARGS "))!.slice(5)) as string[];
		expect(args).toEqual(expect.arrayContaining(["-p", "--max-turns", "1", "--model", "haiku", "--tools", ""]));
		expect(lines).toEqual(expect.arrayContaining(["KEY true", "SAID ok", "FILES .claude.json"]));
		expect(lines.join("\n")).not.toContain("YEARCANARY");
		const environment = lines.find((line) => line.startsWith("ENVIRONMENT "))!;
		expect(environment).not.toContain("ANTHROPIC_API_KEY");
		expect(await readdir(made.temporaryRoot)).toEqual([]);
	});

	it("says when the week is used up, and tells a key Claude refuses from no reading", async () => {
		const full = await reader({ FAKE_ANSWER: limit("rejected", 1) });
		expect(await full.reader.readClaudeYearKeyUsage(KEY, signal())).toMatchObject({
			limitResetAt: new Date(RESETS_AT * 1000).toISOString(),
			windows: [{ usedPercent: 100 }],
		});
		const refused = await reader({ FAKE_ANSWER: '{"type":"result","is_error":true,"api_error_status":401}\n' });
		expect(await refused.reader.readClaudeYearKeyUsage(KEY, signal())).toBe("refused");
		for (const answer of [
			"",
			'{"type":"result","is_error":true,"api_error_status":529}\n',
			'{"type":"result","is_error":true,"api_error_status":403}\n',
		]) {
			const silent = await reader({ FAKE_ANSWER: answer });
			expect(await silent.reader.readClaudeYearKeyUsage(KEY, signal())).toBeNull();
		}
		await expect(refused.reader.readClaudeYearKeyUsage("sk-ant-api03-x", signal())).rejects.toThrow();
	});
});

describe("the vault and a year key", () => {
	function sealed() {
		const keys = keyring();
		const memberId = randomUUID();
		const claudeLoginId = randomUUID();
		const envelope = keys.sealMember(
			{ [CLAUDE_YEAR_KEY_FIELD]: KEY },
			{ memberId, loginId: claudeLoginId, version: 1, keyId: "vault-root-1" },
		);
		const head = {
			claudeLoginId,
			ownerUserId: memberId,
			keyId: "vault-root-1",
			version: 1,
			envelopeSha256: createHash("sha256").update(envelope).digest("hex"),
			encryptedEnvelopeBase64: Buffer.from(envelope).toString("base64"),
		};
		return { keys, memberId, claudeLoginId, head };
	}
	const binding = {
		leaseId: randomUUID(),
		runId: randomUUID(),
		jobId: randomUUID(),
		runnerId: randomUUID(),
		assignmentId: randomUUID(),
		credentialCapsuleId: randomUUID(),
		computeIdentityId: randomUUID(),
	};

	it("opens it for a run without a check, a poll or a lock, and the run host takes it as it is", async () => {
		const { keys, claudeLoginId, head } = sealed();
		const answer = { schema: "qorpera.claude-login-for-run/v1", state: "open", ...head };
		const authority = {
			openClaudeLoginForRun: vi.fn(async () => answer),
			openClaudeLoginForSealBack: vi.fn(async () => answer),
			sealClaudeLoginBack: vi.fn(),
		};
		const checkForRun = vi.fn(async () => "keep" as const);
		const vault = new CloudClaudeLoginVault({ authority, keyring: keys, renewer: { checkForRun } });
		const opened = await vault.open({ binding }, signal());
		expect(opened).toEqual({
			schema: "qorpera.claude-year-key-for-run/v1",
			state: "open",
			claudeLoginId,
			version: 1,
			yearKey: KEY,
		});
		expect(checkForRun).not.toHaveBeenCalled();
		await expect(
			vault.sealBack(
				{
					binding,
					claudeLoginId,
					baseVersion: 1,
					baseEnvelopeSha256: head.envelopeSha256,
					files: { ".credentials.json": "e30=" },
				},
				signal(),
			),
		).rejects.toThrow();
		expect(authority.sealClaudeLoginBack).not.toHaveBeenCalled();

		const client = {
			origin: "http://127.0.0.1:1",
			runtimeToken: randomBytes(32).toString("base64url"),
			companyId: randomUUID(),
			holder: () => "holder",
			allowLoopback: true,
			fetch: async () => new Response(JSON.stringify(opened)),
		};
		expect(await openClaudeCredentialForRun(client, binding, signal())).toEqual({
			claudeLoginId,
			version: 1,
			yearKey: KEY,
		});
		await expect(openClaudeLoginForRun(client, binding, signal())).rejects.toThrow("which this caller does not take");
		const wrong = { ...client, fetch: async () => new Response(JSON.stringify({ ...opened, yearKey: `${KEY} ` })) };
		const failure = await openClaudeCredentialForRun(wrong, binding, signal()).catch((error: unknown) => error);
		expect(String(failure)).toContain("is invalid");
		expect(String(failure)).not.toContain("YEARCANARY");
	});

	it("never reaches the renewal: not at a run, not in the idle pass, and not if the database named it by mistake", async () => {
		const { keys, head } = sealed();
		const renewClaudeLogin = vi.fn();
		const claudeLoginStatus = vi.fn();
		const temporaryRoot = await temporary();
		const checker = {
			checkClaudeLogin: vi.fn((files: ClaudeLoginFiles, checked: AbortSignal) =>
				checkClaudeLogin(
					{ driver: { claudeLoginStatus }, renewal: { renewClaudeLogin }, temporaryRoot },
					files,
					checked,
				),
			),
		};
		const named = vi.fn(async (): Promise<unknown> => ({ schema: "qorpera.claude-login-renewal/v1", renewal: null }));
		const commitClaudeLoginRenewal = vi.fn();
		const releaseClaudeLoginRenewal = vi.fn(async () => ({
			schema: "qorpera.claude-login-renewal-release/v1",
			state: "released",
		}));
		const renewer = new CloudClaudeLoginRenewer({
			authority: {
				takeClaudeLoginRenewal: named,
				takeIdleClaudeLoginRenewal: named,
				commitClaudeLoginRenewal,
				releaseClaudeLoginRenewal,
			},
			checker,
			keyring: keys,
		});
		const answer = { schema: "qorpera.claude-login-for-run/v1", state: "open", ...head };
		const vault = new CloudClaudeLoginVault({
			authority: {
				openClaudeLoginForRun: async () => answer,
				openClaudeLoginForSealBack: async () => answer,
				sealClaudeLoginBack: vi.fn(),
			},
			keyring: keys,
			renewer,
		});
		expect(await vault.open({ binding }, signal())).toMatchObject({ yearKey: KEY });
		expect(named).not.toHaveBeenCalled();
		expect(await renewer.idle()).toBe(0);

		const token = randomUUID();
		named.mockResolvedValueOnce({
			schema: "qorpera.claude-login-renewal/v1",
			...head,
			renewal: { token, baseVersion: 1 },
		});
		expect(await renewer.check(head.claudeLoginId, "poll")).toBe("failed");
		expect(releaseClaudeLoginRenewal).toHaveBeenCalledWith(
			{ claudeLoginId: head.claudeLoginId, token, outcome: "failed" },
			expect.any(AbortSignal),
		);
		expect(checker.checkClaudeLogin).not.toHaveBeenCalled();
		expect(renewClaudeLogin).not.toHaveBeenCalled();
		expect(claudeLoginStatus).not.toHaveBeenCalled();
		expect(commitClaudeLoginRenewal).not.toHaveBeenCalled();
		expect(output.join("\n")).not.toMatch(/access token|has ended|could not be renewed/);
	});

	it.skipIf(process.platform !== "linux")("is given to no other call of Claude Code than the message", async () => {
		const launch = (claudeRead: "renewal" | "usage" | "screen" | "setup" | "message", claudeYearKey?: string) =>
			launchIsolatedNativeProcess({
				configuration: { entryPoint: "/opt/qorpera/native-entry.mjs" },
				command: "/opt/qorpera/claude",
				args: [],
				scratchRoot: "/run/helper/scratch",
				codexHome: "/run/helper/sign-in/claude",
				harness: "claude-code",
				claudeRead,
				...(claudeYearKey === undefined ? {} : { claudeYearKey }),
				signal: signal(),
			});
		for (const read of ["renewal", "usage", "screen", "setup"] as const)
			await expect(launch(read, KEY)).rejects.toThrow("Only a Claude message takes a year key");
		await expect(launch("message")).rejects.toThrow("Only a Claude message takes a year key");
	});

	it("reads its plan by a message when the shares ask, never the saved resets, and presses none", async () => {
		const { keys, memberId, head } = sealed();
		const companyId = randomUUID();
		const requestId = randomUUID();
		const computeIdentityId = randomUUID();
		const expiresAt = new Date(Date.now() + 60_000).toISOString();
		const read = { usage: true, resets: true, reset: null as string | null, resetState: null as string | null };
		const recordClaudeLoginRead = vi.fn(async () => true);
		const authority = {
			describeModelLoginAccountRefresh: vi.fn(async () => ({
				schema: "qorpera.model-login-account-refresh/v1",
				requestId,
				profileId: companyId,
				computeIdentityId,
				requestedByUserId: memberId,
				status: "pending",
				expiresAt,
				logins: [],
			})),
			recordModelLoginAccountMetadata: vi.fn(async () => true),
			completeModelLoginAccountRefresh: vi.fn(async () => true),
			describeClaudeLoginRead: vi.fn(async () => ({
				schema: "qorpera.claude-login-read-description/v1",
				state: "open",
				...head,
				...read,
			})),
			claimClaudeLoginReset: vi.fn(async () => true),
			recordClaudeLoginRead,
			beginPlanReading: vi.fn(async () => ({
				schema: "qorpera.plan-reading/v1",
				request: {
					request_id: requestId,
					profile_id: companyId,
					compute_identity_id: computeIdentityId,
					requested_by_user_id: memberId,
					expires_at: expiresAt,
					status: "pending",
				},
			})),
		} satisfies ModelLoginUsageAuthority;
		const usage = { observedAt: "2027-01-01T11:00:00.000Z", windows: [] };
		const reads = {
			readClaudeLogin: vi.fn(),
			useClaudeReset: vi.fn(),
			readClaudeYearKeyUsage: vi.fn(async (): Promise<typeof usage | "refused" | null> => usage),
		};
		const renewClaude = vi.fn(async () => "keep" as const);
		const plan = new CloudModelLoginUsage({ authority, keyring: keys, claude: reads, renewClaude });
		expect(await plan.readPlan(signal(), companyId)).toBe("read");
		expect(renewClaude).not.toHaveBeenCalled();
		expect(reads.readClaudeYearKeyUsage).toHaveBeenCalledWith(KEY, expect.any(AbortSignal));
		expect(recordClaudeLoginRead).toHaveBeenCalledWith(
			expect.objectContaining({ usage, resets: null, reset: null }),
			expect.any(AbortSignal),
		);
		reads.readClaudeYearKeyUsage.mockResolvedValueOnce(null);
		await plan.readPlan(signal(), companyId);
		expect(recordClaudeLoginRead).toHaveBeenCalledTimes(1);
		reads.readClaudeYearKeyUsage.mockResolvedValueOnce("refused");
		await plan.readPlan(signal(), companyId);
		expect(recordClaudeLoginRead).toHaveBeenLastCalledWith(
			expect.objectContaining({ usage: null, resets: null, reset: { outcome: "refused" } }),
			expect.any(AbortSignal),
		);

		const capability = randomBytes(32).toString("base64url");
		const body = nativeAccountRefreshBody({
			requestId,
			computeIdentityId,
			requestedByUserId: memberId,
			expiresAt,
			capability,
		});
		expect(await plan.refresh({ companyId, capability, body }, signal())).toMatchObject({ status: "completed" });
		expect(recordClaudeLoginRead).toHaveBeenLastCalledWith(
			expect.objectContaining({ usage, resets: null, reset: null }),
			expect.any(AbortSignal),
		);

		Object.assign(read, { usage: false, resets: false, reset: "full", resetState: "asked" });
		await plan.readPlan(signal(), companyId);
		await plan.close();
		expect(recordClaudeLoginRead).toHaveBeenLastCalledWith(
			expect.objectContaining({ reset: { outcome: "failed" } }),
			expect.any(AbortSignal),
		);
		expect(reads.useClaudeReset).not.toHaveBeenCalled();
		expect(reads.readClaudeLogin).not.toHaveBeenCalled();
	});
});

it("gives a box the key on its closed descriptor with a folder of the run's own, and only the folder to the outside", () => {
	const login = { token: KEY, folder: "/run/login" };
	expect(claudeBoxSecret(login)).toBe(KEY);
	expect(claudeBoxInvocationLogin(login)).toEqual({ tokenFolder: "/run/login" });
	const { args } = claudeBoxInvocation({
		configuration: CLAUDE_BOX_CONFIGURATION,
		scratchRoot: "/run/box",
		relayPath: "/run/box/relay.sock",
		shellSocket: "/run/box/shell.sock",
		owner: { uid: 1000, gid: 1000 },
		login: claudeBoxInvocationLogin(login),
		nodeFolder: "/opt/qorpera/x",
		libraryPrograms: [],
	});
	expect(args.join(" ")).toContain("--bind /run/login /slot/config");
	expect(args.join(" ")).toContain("--setenv CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR 3");
	expect(args.join(" ")).not.toContain("CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR");
	expect(args.join(" ")).not.toContain("sk-ant");
});

it("reaches Anthropic's sign-in hosts for the sign-in alone, and only its API for the message", () => {
	expect(nativeIsolationEgressHosts(undefined, "claude-code", "setup")).toBe(NATIVE_CLAUDE_SIGN_IN_EGRESS_HOSTS);
	expect(nativeIsolationEgressHosts(undefined, "claude-code", "message")).toBe(NATIVE_CLAUDE_CODE_EGRESS_HOSTS);
	const environment = (claudeRead: "setup" | "message") => {
		const { args } = nativeIsolationInvocation({
			configuration: { entryPoint: "/opt/qorpera/native-entry.mjs" },
			command: "/opt/qorpera/claude",
			args: [],
			scratchRoot: "/run/helper/scratch",
			codexHome: "/run/helper/sign-in/claude",
			relayPath: "/run/helper/scratch/egress.sock",
			harness: "claude-code",
			claudeRead,
		});
		return Object.fromEntries(
			args.flatMap((word, index) => (word === "--setenv" ? [args.slice(index + 1, index + 3)] : [])),
		) as Record<string, string>;
	};
	expect(environment("message")).toMatchObject({
		CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3",
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
	});
	expect(environment("setup")).toMatchObject({
		TERM: "xterm-256color",
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
	});
	expect(environment("setup")).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR");
});

it("reads Claude Code's screen: the link once the code is asked for, a refusal, and the key whole or not at all", () => {
	const asks = ["Browser didn't open?", ` ${LINK}`, "", " Paste code here if prompted >"];
	expect(readClaudeSetupScreen(asks.slice(0, 3))).toBeUndefined();
	expect(readClaudeSetupScreen(asks)).toEqual({ kind: "sign_in", link: LINK, codeTyped: false });
	expect(readClaudeSetupScreen([...asks.slice(0, 3), " Paste code here if prompted > *****e#none"])).toMatchObject({
		codeTyped: true,
	});
	expect(
		readClaudeSetupScreen(asks.map((line) => line.replace("claude.ai", "claude.ai.example.test"))),
	).toBeUndefined();
	expect(readClaudeSetupScreen([...asks, " OAuth error: no"])).toEqual({ kind: "refused" });
	expect(readClaudeSetupScreen([" Your OAuth token (valid for 1 year):", ` ${KEY}`])).toEqual({
		kind: "key",
		yearKey: KEY,
	});
	expect(readClaudeSetupScreen([` ${KEY.slice(0, 40)}`])).toBeUndefined();
	const long = `https://claude.ai/oauth/authorize?code=true&client_id=${"c".repeat(300)}&state=${"s".repeat(43)}`;
	const rows = (text: string) => text.match(/.{1,199}/g)!.map((row) => ` ${row}`);
	expect(readClaudeSetupScreen(["Browser didn't open?", ...rows(long), "", " Paste code here if prompted >"])).toEqual(
		{
			kind: "sign_in",
			link: long,
			codeTyped: false,
		},
	);
	expect(readClaudeSetupScreen(["", ...rows(`${KEY}${"y".repeat(150)}`), "", " Store this token securely."])).toEqual({
		kind: "key",
		yearKey: `${KEY}${"y".repeat(150)}`,
	});
	expect(parseClaudeYearKeyText(claudeYearKeyText(KEY))).toBe(KEY);
	expect(() => claudeYearKeyText("sk-ant-api03-key")).toThrow("Claude year key is invalid");
	expect(withoutClaudeKeys(`Bearer ${KEY}.`)).toBe("Bearer sk-ant-[REDACTED].");
});
