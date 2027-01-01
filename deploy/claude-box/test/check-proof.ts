import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ModelLoginHelperClient } from "../../../packages/runtime/src/cloud-model-login-helper.ts";

const [socketPath, tokenPath, stub, recordPath, version, sha256] = process.argv.slice(2) as [
	string,
	string,
	string,
	string,
	string,
	string,
];
const ROUNDS = 5;
const plan = process.env.CHECK_PROOF_PLAN ?? "claude_max";
const client = new ModelLoginHelperClient({ socketPath, token: readFileSync(tokenPath, "utf8").trim() });

type Files = Partial<Record<".credentials.json" | ".claude.json", string>>;
interface Held {
	claudeAiOauth: {
		accessToken: string;
		refreshToken: string;
		expiresAt: number;
		subscriptionType: string | null;
		rateLimitTier: string | null;
	};
}
interface Seen {
	kind: string;
	path: string;
	sent?: string;
}

const decoded = (file: string): Held => JSON.parse(Buffer.from(file, "base64").toString("utf8")) as Held;
const tag = (token: string): string | undefined => /C2CANARY-([A-Z0-9]+)-/.exec(token)?.[1];

function stubIs(state: Record<string, unknown>): void {
	const path = join(stub, "state.json");
	writeFileSync(`${path}.proof`, JSON.stringify({ n: 0, exp: {}, profile: plan, ...state }), { mode: 0o666 });
	renameSync(`${path}.proof`, path);
}

function stubSaw(): Seen[] {
	try {
		return readFileSync(join(stub, "log.jsonl"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Seen);
	} catch {
		return [];
	}
}

async function signIn(): Promise<Files> {
	stubIs({});
	const binding = {
		signInId: randomUUID(),
		companyId: randomUUID(),
		computeIdentityId: randomUUID(),
		capabilitySha256: randomBytes(32).toString("hex"),
		expiresAt: new Date(Date.now() + 600_000).toISOString(),
		harness: "claude-code" as const,
	};
	let state = await client.beginSignIn(binding, AbortSignal.timeout(30_000));
	for (let i = 0; i < 5 && state.status === "preparing"; i += 1)
		state = await client.beginSignIn(binding, AbortSignal.timeout(30_000));
	if (state.status !== "awaiting_member" || !state.interactionUrl) throw new Error(`The sign-in is ${state.status}`);
	const code = `made-up-${randomBytes(12).toString("hex")}#${new URL(state.interactionUrl).searchParams.get("state")}`;
	const after = await client.submitCode(
		{ signInId: binding.signInId, companyId: binding.companyId, code },
		AbortSignal.timeout(40_000),
	);
	if (after.status !== "completed")
		throw new Error(`The sign-in is ${after.status} after its code; the stub saw ${JSON.stringify(stubSaw())}`);
	await client.finishSignIn({ signInId: binding.signInId, companyId: binding.companyId }, AbortSignal.timeout(10_000));
	return (JSON.parse(after.authJson) as { files: Files }).files;
}

const MINUTE = 60_000;
const answer = (status: number, body: unknown) => ({ fail: [status, JSON.stringify(body)] });
const CASES: readonly {
	readonly name: string;
	readonly left: number;
	readonly stub?: Record<string, unknown>;
	readonly outcome: "renewed" | "unchanged" | "failed" | "refused";
	readonly renewals: number;
}[] = [
	{ name: "ended 15 hours ago", left: -900 * MINUTE, outcome: "renewed", renewals: 1 },
	{ name: "ended a minute ago", left: -MINUTE, outcome: "renewed", renewals: 1 },
	{ name: "4 minutes left", left: 4 * MINUTE, outcome: "renewed", renewals: 1 },
	{ name: "6 minutes left", left: 6 * MINUTE, outcome: "unchanged", renewals: 0 },
	{ name: "3 hours left", left: 180 * MINUTE, outcome: "unchanged", renewals: 0 },
	{ name: "ended, the sign-in server answers 500", left: -MINUTE, stub: answer(500, {}), outcome: "failed", renewals: 1 },
	{
		name: "ended, the sign-in server answers 429",
		left: -MINUTE,
		stub: answer(429, { error: { type: "rate_limit_error", message: "x" } }),
		outcome: "failed",
		renewals: 1,
	},
	{ name: "ended, the sign-in server answers 403", left: -MINUTE, stub: answer(403, {}), outcome: "failed", renewals: 1 },
	{ name: "ended, the sign-in server takes 3 seconds", left: -MINUTE, stub: { delay: 3 }, outcome: "renewed", renewals: 1 },
	{ name: "ended, the sign-in server takes 6 seconds", left: -MINUTE, stub: { delay: 6 }, outcome: "renewed", renewals: 1 },
	{ name: "ended, the sign-in server takes 10 seconds", left: -MINUTE, stub: { delay: 10 }, outcome: "renewed", renewals: 1 },
	{ name: "ended, the sign-in was revoked", left: -MINUTE, stub: { refuse: true }, outcome: "refused", renewals: 1 },
];

const signedIn = await signIn();
const first = signedIn[".credentials.json"] as string;
console.log(`signed in, plan ${decoded(first).claudeAiOauth.subscriptionType}`);
const cases: { name: string; outcome: string; rounds: number; slowestMs: number }[] = [];
let wrong = 0;
for (const each of CASES) {
	const outcomes: string[] = [];
	let slowestMs = 0;
	for (let round = 0; round < ROUNDS; round += 1) {
		const held = decoded(first);
		held.claudeAiOauth.expiresAt = Date.now() + each.left;
		stubIs({ valid: tag(held.claudeAiOauth.refreshToken), ...each.stub });
		const before = stubSaw().length;
		const started = Date.now();
		const check = await client.checkClaudeLogin(
			{ ...signedIn, ".credentials.json": Buffer.from(JSON.stringify(held)).toString("base64") },
			AbortSignal.timeout(40_000),
		);
		slowestMs = Math.max(slowestMs, Date.now() - started);
		const seen = stubSaw().slice(before);
		const sent = seen.filter((request) => request.kind === "refresh");
		const problems: string[] = [];
		if (check.outcome !== each.outcome) problems.push(`outcome ${check.outcome}`);
		if (each.renewals === 0 ? sent.length > 0 : sent.length < each.renewals) problems.push(`${sent.length} renewals`);
		if (each.outcome === "renewed" && sent.length !== 1) problems.push(`${sent.length} renewals`);
		if (seen.some((request) => request.path.includes("/messages"))) problems.push("a model call");
		if (check.outcome === "renewed") {
			const next = decoded(check.credentials).claudeAiOauth;
			if (tag(next.accessToken) !== "R1" || tag(next.refreshToken) !== "R1") problems.push("not the new tokens");
			if (!(next.expiresAt > Date.now() + 60 * MINUTE)) problems.push("the new token ends too soon");
			if (next.subscriptionType !== held.claudeAiOauth.subscriptionType) problems.push("the plan's name changed");
			if (next.rateLimitTier !== held.claudeAiOauth.rateLimitTier) problems.push("the plan's tier changed");
		}
		if (problems.length > 0) wrong += 1;
		outcomes.push(problems.length > 0 ? `WRONG (${problems.join(", ")})` : check.outcome);
	}
	console.log(`${each.name}: ${outcomes.join(" ")}, slowest ${slowestMs} ms`);
	cases.push({ name: each.name, outcome: each.outcome, rounds: ROUNDS, slowestMs });
}
console.log(wrong === 0 ? `Claude Code ${version}: every check as expected` : `Claude Code ${version}: ${wrong} WRONG`);
if (wrong === 0)
	writeFileSync(
		recordPath,
		`${JSON.stringify(
			{
				schema: "qorpera.claude-login-renewal-proof/v1",
				version,
				sha256,
				provenOn: new Date().toISOString().slice(0, 10),
				cases: cases.map(({ name, outcome, rounds }) => ({ name, outcome, rounds })),
			},
			null,
			"\t",
		)}\n`,
	);
process.exit(wrong === 0 ? 0 : 1);
