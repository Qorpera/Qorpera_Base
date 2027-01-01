import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ClaudeLoginReader } from "../../../packages/runtime/src/cloud-claude-login-reader.ts";

const [mode, claude, root, proxy, ca] = process.argv.slice(2);
const key = readFileSync(0, "utf8");
const reader = new ClaudeLoginReader({
	claudePath: claude!,
	temporaryRoot: root!,
	...(process.env.YEAR_KEY_ENTRY
		? { isolation: { entryPoint: process.env.YEAR_KEY_ENTRY } }
		: { environment: { HTTPS_PROXY: proxy!, https_proxy: proxy!, NODE_EXTRA_CA_CERTS: ca! } }),
	timings: { screenMs: 20_000, claimMs: 45_000, settleMs: 500 },
});
const signal = AbortSignal.timeout(60_000);
const started = Date.now();
async function signIn(): Promise<Record<string, unknown>> {
	const folder = join(root!, "sign-in");
	mkdirSync(folder, { mode: 0o700 });
	const begun = await reader.beginYearKey(folder, signal);
	const { interactionUrl } = await begun.prompt;
	const linkMs = Date.now() - started;
	begun.submitCode("made-up-code#made-up-state");
	return begun.completed.then(
		({ yearKey }) => ({ linkMs, host: new URL(interactionUrl).host, keyIsTheOneGiven: yearKey === key }),
		(error: Error) => ({ linkMs, refused: error.message }),
	);
}
const result = mode === "sign-in" ? await signIn() : await reader.readClaudeYearKeyUsage(key, signal);
console.log(`READER-RESULT ${JSON.stringify({ ms: Date.now() - started, result })}`);
