import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { expandTestFixture } from "./test-hosted-db.mjs";
import { hostedDatabase } from "./test-hosted-db-cluster.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const databaseName = "qorpera_thread_round";
export const READY = "savepoint tr_ready;";
export const STEPS = `create function pg_temp.tr_goes() returns jsonb language plpgsql as $$
begin
	perform pg_temp.tr_checks_out(pg_temp.tr_claims());
	perform pg_temp.tr_executor(1, 'qorpera_record_coding_progress', format(', p_base_sha => %L', repeat('1', 40)));
	return pg_temp.tr_runs();
end $$;
create function pg_temp.tr_ends(p_binding jsonb) returns text language plpgsql as $$
declare v_checked text := pg_temp.tr_checks();
begin
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L, p_outcome => ''succeeded'', p_summary => ''Done.''))',
		(pg_temp.tr_thread()).worker_id, pg_temp.tr_token()));
	perform pg_temp.c4_end_job((p_binding ->> 'runId')::uuid, 'completed');
	perform pg_temp.tr_committed();
	return v_checked;
end $$;`;

const LEASE_TOKEN = "a-job-of-the-played-round-and-of-no-other-0";
// WHY: the fixture knows only the hash of a job's lease token, so the job gets one that is known here. The call itself is the host's: as anon, through the one function that looks whether it is listed.
const HOST_STEPS = `create function pg_temp.tr_host(p_entry text, p_body jsonb) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	update public.qorpera_runner_jobs set lease_token_sha256 = encode(extensions.digest(convert_to(p_body ->> 'p_job_lease_token', 'utf8'), 'sha256'), 'hex') where id = (p_body ->> 'p_job_id')::uuid and status = 'leased';
	perform pg_temp.base_claims('anon');
	perform set_config('request.path', '/rpc/' || p_entry, true);
	set local role anon;
	execute format('select public.%I($1, $2, $3, $4)', p_entry) into v using (p_body ->> 'p_job_id')::uuid, p_body ->> 'p_job_lease_token', p_body ->> 'p_name', p_body -> 'p_args';
	reset role;
	return v;
end $$;`;

const PLAN_USE = {
	status: "allowed",
	unifiedWindows: { seven_day: { utilization: 0.41, resetsAt: Math.floor(Date.now() / 1000) + 3 * 86_400, status: "allowed" } },
};

export const translated = (hashes, value, from, to) =>
	value === null ? null : JSON.parse(hashes.reduce((text, pair) => text.replaceAll(pair[from], pair[to]), JSON.stringify(value)));

export async function hostCalls(session, { NATIVE_HOST_CALLS, NativeHostDispatch }, hashes) {
	await session.run(HOST_STEPS);
	// WHY: a round does not make every call the host may make, such as the two of a tool's operation, so the whole list is held against the database's once.
	const listed = new Set(await session.json("select jsonb_agg(name || ' ' || budget)::text from public.qorpera_native_host_calls;"));
	const missing = [...NATIVE_HOST_CALLS].map((each) => each.join(" ")).filter((each) => !listed.has(each));
	assert.deepEqual(missing, [], "The host would be refused these calls: they are not in qorpera_native_host_calls");
	const publishableKey = "sb_publishable_played_round";
	const dispatch = new NativeHostDispatch({
		supabaseUrl: "http://database.invalid",
		identity: { computeIdentityId: randomUUID(), credential: LEASE_TOKEN, publishableKey },
		fetch: async (url, { body }) =>
			Response.json(
				await session.json(`select pg_temp.tr_host(${quoted(new URL(url).pathname.split("/").at(-1))}, ${quoted(body)})::text;`),
			),
	});
	let job;
	return async (method, args, binding = args.p_binding) => {
		job = binding?.jobId ?? args.p_job_id ?? job;
		const ends = dispatch.begin(job, { leaseToken: LEASE_TOKEN, publishableKey });
		let asked;
		try {
			asked = dispatch.fetch(`http://database.invalid/rest/v1/rpc/${method}`, {
				method: "POST",
				body: JSON.stringify(translated(hashes, args, 1, 0)),
			});
		} finally {
			ends();
		}
		return translated(hashes, await (await asked).json(), 0, 1);
	};
}

export const quoted = (value) => `'${String(value).replaceAll("'", "''")}'`;
export const literal = (value) =>
	value === null || value === undefined ? "null" : quoted(typeof value === "object" ? JSON.stringify(value) : value);

export class Session {
	#child;
	#text = "";
	#errors = "";
	#more = () => undefined;
	#turn = Promise.resolve();

	constructor(cluster, name) {
		this.#child = spawn("docker", [...cluster.psqlArgs(name, ["-qAt"]), "-v", "ON_ERROR_STOP=0"]);
		this.#child.stdout.setEncoding("utf8").on("data", (chunk) => {
			this.#text += chunk;
			this.#more();
		});
		this.#child.stderr.setEncoding("utf8").on("data", (chunk) => {
			this.#errors += chunk;
		});
		this.#child.on("close", () => {
			this.#text += "\0";
			this.#more();
		});
	}

	run(sql) {
		const answer = this.#turn.then(() => this.#run(sql));
		this.#turn = answer.catch(() => undefined);
		return answer;
	}

	async #run(sql) {
		const mark = `mark_${randomBytes(8).toString("hex")}`;
		this.#text = "";
		this.#errors = "";
		this.#child.stdin.write(
			`savepoint held;\n${sql}\n\\set failed :ERROR\n\\set why :LAST_ERROR_MESSAGE\n\\if :failed\nrollback to savepoint held;\n\\endif\nrelease savepoint held;\n\\echo ${mark} :failed :why ${mark}\n`,
		);
		const end = new RegExp(`${mark} (true|false) ([\\s\\S]*?) ?${mark}\\n`);
		for (let found = end.exec(this.#text); ; found = end.exec(this.#text)) {
			if (found) {
				if (found[1] === "true" || /ERROR:/.test(this.#errors)) throw new Error(`${found[2]}\n${this.#errors}`.trim());
				return this.#text.slice(0, found.index).trim();
			}
			if (this.#text.includes("\0")) throw new Error(`The database session ended: ${this.#errors}`);
			await new Promise((done) => {
				this.#more = done;
			});
		}
	}

	open(sql) {
		this.#child.stdin.write(sql);
	}

	async json(sql) {
		const text = await this.run(sql);
		return text ? JSON.parse(text) : null;
	}

	close() {
		this.#child.stdin.end();
		this.#child.kill();
	}
}

async function loaded(scratch) {
	const outfile = join(scratch, "thread-round.mjs");
	const source = (path) => JSON.stringify(`./packages/runtime/${path}`);
	await build({
		absWorkingDir: repositoryRoot,
		stdin: {
			resolveDir: repositoryRoot,
			contents: [
				`export { StandInClaude, standInHost, until } from ${source("test/fixtures/thread-stand-ins.ts")};`,
				`export { CloudThreadRuntime } from ${source("src/cloud-thread-runtime.ts")};`,
				`export { NATIVE_HOST_CALLS, NativeHostDispatch } from ${source("src/cloud-native-host-dispatch.ts")};`,
				`export { parseCloudWakeEnvelope } from ${source("src/cloud-wake-bus.ts")};`,
				`export { parseToProveTurn, strangerBrief } from ${source("src/cloud-to-prove.ts")};`,
				`export { createCodingReportProgressTool } from ${source("src/cloud-surface-tools.ts")};`,
				`export * from ${source("src/cloud-runtime-bundle.generated.ts")};`,
			].join("\n"),
		},
		outfile,
		bundle: true,
		platform: "node",
		format: "esm",
		logLevel: "error",
		alias: { "@qorpera/contracts": join(repositoryRoot, "packages/contracts/src/index.ts") },
		define: { "import.meta.url": JSON.stringify(pathToFileURL(join(repositoryRoot, "packages/runtime/src/index.ts")).href) },
		banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(process.cwd() + "/");' },
	});
	return await import(pathToFileURL(outfile).href);
}

async function playRounds(session, runtime, scratch) {
	const { CloudThreadRuntime, StandInClaude, parseCloudWakeEnvelope, standInHost, until } = runtime;
	const row = (sql) => session.json(`select to_jsonb(whole_row)::text from (${sql}) as whole_row;`);
	const dana = (sql) => session.json(`select pg_temp.cis_member(pg_temp.cis_dana(), ${quoted(sql)})::text;`);
	const thread = () => row("select * from pg_temp.tr_thread()");
	const handIn = (thing) => row(`select * from pg_temp.tr_hand_in(${quoted(thing)})`);
	const { id } = await thread();
	const writes = (says) =>
		dana(`select public.qorpera_write_in_thread('${id}', ${quoted(randomUUID())}, ${quoted(says)})`);
	const changes = (change) => dana(`select public.qorpera_change_thread('${id}', ${literal(change)})`);
	const tried = async (thing, status, saw) => {
		await session.run(`select pg_temp.st_tries((pg_temp.tr_hand_in(${quoted(thing)})).session_id, ${quoted(status)}, ${quoted(saw)});
			select pg_temp.tr_committed();`);
		return (await handIn(thing)).state;
	};
	// WHY: the test database runs a bundle of its own, so its two hashes stand for the ones this runtime was built with.
	const hashes = [];
	const call = await hostCalls(session, runtime, hashes);
	let starts;
	const plays = async (...turns) => {
		const binding = await session.json("select pg_temp.tr_goes()::text;");
		const described = await call("qorpera_describe_native_tool_authority", { p_binding: binding });
		if (hashes.length === 0) {
			hashes.push([described.identity.runtimeBundleSha256, runtime.CLOUD_RUNTIME_BUNDLE_SHA256]);
			hashes.push([described.identity.reasoningPolicySha256, runtime.CLOUD_RUNTIME_MODEL_POLICY_SHA256]);
		}
		const identity = translated(hashes, described, 0, 1).identity;
		const claudes = [];
		let broke;
		const control = {
			call,
			describeToolAuthority: (held) => call("qorpera_describe_native_tool_authority", { p_binding: held }),
			beginToolOperation: (held, input) =>
				call("qorpera_begin_native_tool_operation", {
					p_binding: held,
					p_receipt_id: input.receiptId,
					p_logical_operation_key: input.logicalOperationKey,
					p_input_sha256: input.inputSha256,
					p_downstream_idempotency_sha256: createHash("sha256").update(input.downstreamIdempotencyKey).digest("hex"),
					p_requires_company_revision: input.requiresCompanyRevision,
				}),
			completeToolOperation: (held, input) =>
				call("qorpera_complete_native_tool_operation", {
					p_binding: held,
					p_receipt_id: input.receiptId,
					p_input_sha256: input.inputSha256,
					p_result: input.result,
				}),
		};
		await new CloudThreadRuntime({
			control,
			threads: { call },
			gateway: () => ({ authorize: async () => undefined }),
			binarySha256: runtime.CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
			host: {
				...standInHost({
					claudes,
					turns,
					wordsEveryMs: 50,
					starts,
					onBroke: (error) => {
						broke = error;
					},
				}),
				recordUsage: async (held, usage) => {
					await call("qorpera_record_claude_run_usage", { p_binding: held, p_usage: usage });
				},
			},
		}).execute(scratch, new AbortController().signal, {
			binding,
			identity,
			wake: parseCloudWakeEnvelope(await call("qorpera_read_native_wake", { p_binding: binding }), identity),
		}).catch((error) => {
			throw broke ?? error;
		});
		if (broke) throw broke;
		const left = await row(`select leaves, left_off, stopped, reason, number from pg_temp.tr_round()`);
		const checked = await session.run(`select pg_temp.tr_ends(${literal(binding)});`);
		assert(starts ? claudes.length === 0 : claudes[0] instanceof StandInClaude);
		return { claude: claudes[0], left, checked };
	};
	const handsIn = (claude, thing, digit, trueNow, wishes) =>
		claude.uses("hand_in", {
			thing,
			commit: digit.repeat(40),
			title: `Work ${digit}`,
			summary: "What was done.",
			trueNow,
			tryIt: "Open it and look.",
			...(wishes ? { wishes } : {}),
		});
	const booked = "One gets from the front page to a booked time.";
	const picked = "One can pick a time on a phone.";

	const first = await plays(async (claude) => {
		claude.says("I look at the front page first.");
		claude.line({ type: "rate_limit_event", rate_limit_info: PLAN_USE });
		await writes("Make the button green.");
		await until(() => claude.untaken === 1);
		await claude.runs("Trying the booking on a phone", 50);
		assert.match(await handsIn(claude, "shop", "2", booked), /Handed in/);
		assert.match(await handsIn(claude, "portal", "3", picked), /Handed in/);
		await claude.uses("ask_member", { question: "May one book on a Sunday?", answers: ["Yes", "No"] });
		assert.match(await claude.uses("tell_thread", { number: 7, says: "Hello." }), /there is none/);
		await claude.uses("my_goal", { movedWhen: "A stranger books without help." });
		return "One can book from the front page.";
	});
	const kept = await session.json("select jsonb_agg(usage #> '{windows,0,usedPercent}')::text from public.qorpera_claude_logins where usage ->> 'observedAt' is not null;");
	assert.deepEqual(kept, [41], "What Claude says of the plan stands on its login");
	assert.match(first.claude.heard[0], /Somebody with a broken bike gets a time today/);
	assert.match(first.claude.heard[1], /^Dana, .*: Make the button green\.$/);
	assert.equal(first.checked, "trying trying", "Both hand-ins are recorded and each has a stranger of its own");
	assert.equal(first.left.left_off, "One can book from the front page.");
	const after = await thread();
	assert.equal(after.sign, "A stranger books without help.");
	assert.equal(after.conversation_id, first.claude.conversation);
	const said = await session.json(
		"select jsonb_agg(jsonb_build_array(kind, says) order by seq)::text from public.qorpera_thread_entries where thread_id = (pg_temp.tr_thread()).id and from_kind = 'thread';",
	);
	assert.deepEqual(
		said.filter(([kind]) => kind === "said" || kind === "asked"),
		[
			["said", "I look at the front page first."],
			["asked", "May one book on a Sunday?"],
			["said", "One can book from the front page."],
		],
	);
	assert.equal(await tried("shop", "passed", "I booked Wednesday at ten."), "waiting");
	assert.equal(await tried("portal", "failed", "The button lies under the keyboard."), "sent_back");

	const second = await plays(async (claude) => {
		await changes({ goal: "Somebody with a broken bike gets a time today, and knows the price." });
		await until(() => claude.untaken === 1);
		await claude.runs("Moving the button", 50);
		assert.match(await handsIn(claude, "portal", "4", picked), /Handed in/);
		return "The button is above the keyboard now.";
	});
	assert.equal(second.left.reason, "sent_back");
	assert.equal(second.claude.options.thread.resumes, first.claude.conversation, "The same conversation goes on");
	assert.match(second.claude.heard[0], /The button lies under the keyboard\./);
	assert.doesNotMatch(second.claude.heard[0], /What you care about now/);
	assert.match(second.claude.heard[1], /knows the price/);
	assert.equal(second.checked, "trying");
	assert.equal(await tried("portal", "passed", "Now it works."), "waiting");

	const company = await session.run("select pg_temp.clp_company();");
	const toAll = (says) =>
		dana(`select public.qorpera_say_to_threads('${company}', ${quoted(randomUUID())}, ${quoted(says)})`);
	const stands = "Said to you and to all the others";
	const bikes = await toAll("We repair no children's bikes any more.");
	await writes("Can people also write what is wrong with the bike?");
	const third = await plays(async (claude) => {
		claude.says("I add a field for it.");
		await changes({ state: "paused" });
		await claude.runs("A step that takes an hour", 3_600_000);
		return "Never said.";
	});
	assert.match(third.claude.heard[0], /Can people also write what is wrong/);
	assert(third.claude.heard[0].includes(stands) && third.claude.heard[0].includes("We repair no children's bikes any more."));
	assert.equal(third.left.stopped, true);
	assert.equal(third.left.left_off, "I add a field for it.");
	assert.equal((await thread()).state, "paused");
	assert.equal((await handIn("shop")).state, "waiting", "What waits for a yes still waits");

	await changes({ state: "at_work" });
	const fourth = await plays(async () => "The field is there.");
	assert.equal(fourth.left.reason, "cut_off");
	assert.equal(fourth.claude.options.thread.resumes, third.claude.conversation);
	assert.match(fourth.claude.heard[0], /You were stopped in the middle/);
	assert.equal(fourth.claude.heard[0].split("We repair no children's bikes any more.").length, 2, "What stands is said once in a round");
	assert(fourth.claude.heard[0].includes(stands));
	await dana(`select public.qorpera_take_back_standing_word('${bikes.wordId}')`);

	await writes("Make the field optional.");
	const fifth = await plays(async (claude) => {
		await changes({ state: "paused" });
		await claude.runs("A step that takes an hour", 3_600_000);
		return "Never said.";
	});
	assert.equal(fifth.left.stopped, true);
	await changes({ state: "at_work" });
	starts = async () => {
		await changes({ state: "paused" });
		await new Promise(() => undefined);
	};
	const none = await plays();
	starts = undefined;
	assert.deepEqual([none.left.leaves.began, none.left.leaves.saved], [false, false]);
	await writes("And keep it short.");
	await changes({ state: "at_work" });
	const sixth = await plays(async () => "The field is optional and short.");
	assert.equal(sixth.claude.options.thread.resumes, fifth.claude.conversation, "Neither a word during a pause nor a round that never began makes it forget");
	assert.match(sixth.claude.heard[0], /And keep it short\./);
	assert(!sixth.claude.heard[0].includes(stands), "What was taken back stands no more");
	assert.match(sixth.claude.heard[0], /stop/i);
	assert.match(sixth.claude.options.thread.memoryKey, /^[0-9a-f]{64}$/);
	assert.equal(sixth.claude.options.thread.memoryKey, first.claude.options.thread.memoryKey, "One key for the thread");
	assert.match(second.claude.heard[1], /What you care about has changed/);

	await dana(
		`select public.qorpera_write_in_thread('${id}', '${randomUUID()}', 'The button must be green.', null, '${(await handIn("shop")).id}')`,
	);
	const wish = Number((await thread()).last_seq);
	const seventh = await plays(async (claude) => {
		assert.match(
			await handsIn(claude, "shop", "5", booked),
			new RegExp(`you do not say what you did about it: ${wish}, Dana: `),
		);
		const answers = [{ wish, done: true, did: "The button for booking is green now." }];
		assert.match(await handsIn(claude, "shop", "5", booked, answers), /Handed in/);
		return "It is green.";
	});
	assert(seventh.claude.heard[0].includes(`Wish ${wish}, `) && seventh.claude.heard[0].includes("You have not answered it."));
	const stranger = await row("select * from pg_temp.st_stranger((pg_temp.tr_hand_in('shop')).session_id)");
	const tries = runtime.parseToProveTurn(
		await session.json(`select public.qorpera_to_prove_turn(whole_row)::text from public.qorpera_surface_sessions as whole_row where id = '${stranger.id}';`),
	);
	const brief = runtime.strangerBrief(tries, "Shop");
	assert(brief.includes(`- Wish ${wish}. Dana asked for: "The button must be green." Is it so now? What do you see?`));
	assert(!brief.includes("green now"), "The stranger does not hear what the thread says it did");
	await session.run("update public.qorpera_threads set rests_until = clock_timestamp() + interval '1 day', due = null, due_at = null, due_binding = null;");
	const turn = await session.json(`select pg_temp.cis_turn('${stranger.id}')::text;`);
	const report = runtime.createCodingReportProgressTool(
		stranger.id,
		{
			reportProgress: async (sessionId, { checksSummary }) => {
				await call("qorpera_native_surface_report_progress", {
					p_profile_id: company, p_session_id: sessionId, p_lease_token: turn.surfaceLease,
					p_current_activity: null, p_progress_steps: null, p_checks_summary: checksSummary,
				}, turn);
				return { sessionId, currentActivity: null, progressSteps: [], checksSummary: null };
			},
		},
		tries.wishes,
	);
	const sees = { status: "passed", summary: "There is a button." };
	assert.throws(() => report.parseArguments({ checksSummary: sees }), new RegExp(`Still open: ${wish}`));
	const wishes = [{ wish, met: "not_met", saw: "I see one button, and it is blue." }];
	await report.execute(report.parseArguments({ checksSummary: { ...sees, wishes } }), {});
	await session.run(`select pg_temp.cis_done(${literal(turn)}, '1'); update public.qorpera_threads set rests_until = null; select pg_temp.tr_committed();`);
	assert.equal((await handIn("shop")).state, "sent_back", "What is not met sends it back, whatever the sentence");
	const eighth = await plays(async () => "I look at it again.");
	assert.match(eighth.claude.heard[0], /It was looked at and is not so: "I see one button, and it is blue\."/);

	const day = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
	const visit = {
		what: "Look at a bike that nobody can move.",
		where: "Mill Street 2",
		day,
		time: "10:00",
		with: { name: "Kim", reach: "kim@example.invalid" },
		said: [{ by: "outside", says: "Can somebody come at ten?" }],
	};
	const danasAddress = (await session.run("select email from auth.users where id = pg_temp.cis_dana();")).trim();
	const agreements = async () => (await dana(`select public.qorpera_read_agreements('${company}')`)).standing;
	const answers = ({ agreementId, version }, answer, says) =>
		dana(`select public.qorpera_answer_agreement('${agreementId}', ${version}, ${quoted(answer)}, ${literal(says)})`);
	await writes("Somebody with a broken bike asks whether we come to them.");
	const ninth = await plays(async (claude) => {
		const yes = [{ by: "outside", says: "Yes, I come." }];
		for (const [outside, why] of [
			[{ name: "Dana" }, /Somebody here is called Dana/],
			[{ name: "Dana", reach: danasAddress }, /with is somebody outside the company/],
		])
			assert.match(await claude.uses("agreement", { ...visit, with: outside, said: yes }), why, "Nobody here agrees through the mouth of a thread");
		assert.match(await claude.uses("agreement", visit), /Agreement 1\. Promise nothing yet/);
		assert.match(await claude.uses("agreement", visit), /Agreement 1\. Promise nothing yet/, "Said twice, it is one");
		return "I have asked here whether somebody can come.";
	});
	assert.match(ninth.claude.heard[0], /You cannot write to anybody outside the company now/);
	assert.match(ninth.claude.options.systemNote, /never promise for them/);
	let [asked, ...more] = await agreements();
	assert.deepEqual([asked.state, asked.version, more.length], ["waits", 1, 0]);
	await answers(asked, "cannot", "My van is broken.");
	const tenth = await plays(async (claude) => {
		await claude.uses("agreement", { ...visit, agreement: 1, time: "14:30", said: [{ by: "outside", says: "Half past two is fine." }] });
		return "I have asked for half past two.";
	});
	assert.match(tenth.claude.heard[0], /My van is broken\./);
	assert.match(tenth.claude.heard[0], /- Agreement 1, .* Nobody does it now, so it is an offer again/);
	[asked] = await agreements();
	assert.deepEqual([asked.version, asked.time], [2, "14:30"]);
	await answers(asked, "seen", null);
	const due = async () => {
		await session.run("select pg_temp.tr_pass();");
		return (await thread()).due;
	};
	assert.notEqual(await due(), "words", "Without the mail it stays an offer, so there is nothing to tell outside");
	await session.run("update auth.users set email_confirmed_at = clock_timestamp() where id = pg_temp.cis_dana();");
	await session.run(
		"create or replace function public.qorpera_agreement_mails_on() returns boolean language sql stable security definer set search_path = '' as 'select true';",
	);
	await writes("Have you told Kim?");
	const eleventh = await plays(async () => "Now I can tell Kim.");
	assert.match(eleventh.claude.heard[0], /- Agreement 1, .* Dana has seen it and does it\. You may promise it\./);
	await answers(asked, "cannot", "I have to go to the dentist.");
	assert.equal(await due(), "words", "Who falls away starts a round at once");
	const twelfth = await plays(async () => "I tell Kim.");
	assert.match(twelfth.claude.heard[0], /I have to go to the dentist\./);
	assert.match(twelfth.claude.heard[0], /- Agreement 1, .* so it is an offer again: .* Promise nothing of it yet\./);
}

async function main() {
	const tests = join(repositoryRoot, "supabase", "tests");
	const whole = expandTestFixture("1516_agent_threads.test.sql", (file) => readFileSync(join(tests, file), "utf8"));
	assert(whole.includes(READY), "Test 1516 has the part this check takes from it");
	const database = await hostedDatabase(databaseName);
	const scratch = await mkdtemp(join(tmpdir(), "qtr-"));
	const session = new Session(database.cluster, databaseName);
	try {
		const runtime = await loaded(scratch);
		session.open(whole.slice(0, whole.indexOf(READY)));
		await session.run(STEPS);
		await playRounds(session, runtime, scratch);
		process.stdout.write("Thread rounds passed (the runtime as built on the real functions, Claude and the machine stood in for)\n");
	} finally {
		session.close();
		await rm(scratch, { recursive: true, force: true });
		database.close();
	}
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	await main();
}
