import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import {
	controlPlane,
	createScriptedProvider,
	Database,
	gatewayFetch,
	postgrestFetch,
	requireCodexFenceBinary,
	sha256,
	sqlText,
	textObjects,
} from "./lib/prove-standin.mjs";
import { runtimeAssetsPlugin } from "./runtime-assets-plugin.mjs";
import { HostedDbCluster, hostedDatabase } from "./test-hosted-db-cluster.mjs";

export { controlPlane, Database, gatewayFetch, postgrestFetch, sha256, sqlText, textObjects };

export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const ENVIRONMENT = "92400000-0000-4000-8000-000000000020";
export const OWNER = '{"kind":"member","userId":"92400000-0000-4000-8000-000000000001"}';

export const pass = (what) => process.stdout.write(`PASS ${what}\n`);

async function bundle(scratch) {
	const modulePath = join(scratch, "prove.mjs");
	await build({
		absWorkingDir: repositoryRoot,
		stdin: {
			resolveDir: repositoryRoot,
			contents: [
				'export {runCloudNativeRunToolSession} from "./packages/runtime/src/cloud-native-run-tool-session.ts";',
				'export {HttpCloudCompanyPathControl} from "./packages/runtime/src/cloud-company-path-control.ts";',
				'export {CloudCompanyPathGateway} from "./packages/runtime/src/cloud-company-path-gateway.ts";',
				'export {CloudCompanyFolderClient} from "./packages/runtime/src/cloud-company-folder-client.ts";',
				'export {HttpCloudCompanyFolderBytes} from "./packages/runtime/src/cloud-company-folder-bytes.ts";',
				'export {cloudFolderFileTools} from "./packages/runtime/src/cloud-folder-file-tools.ts";',
				'export {cloudInterfaceTools} from "./packages/runtime/src/cloud-folder-interface-tools.ts";',
				'export {cloudAppTools} from "./packages/runtime/src/cloud-folder-app-tools.ts";',
				'export {appGuide} from "./packages/runtime/src/cloud-app-guides.ts";',
				'export {cloudMachineTools} from "./packages/runtime/src/cloud-machine-tools.ts";',
				'export {CloudRunLogCompanyFolder} from "./packages/runtime/src/cloud-run-log-folder.ts";',
				'export {openCloudRunLog} from "./packages/runtime/src/cloud-run-log-open.ts";',
				'export {CloudRunResumeRpc} from "./packages/runtime/src/cloud-run-resume.ts";',
				'export {CloudRunLogRpcProtection} from "./packages/runtime/src/cloud-run-log-protection.ts";',
				'export {MemoryCompactChannel, MemoryCompactLane} from "./packages/runtime/src/memory-tree/compact.ts";',
				'export {cloudNativeContextIdentity} from "./packages/runtime/src/cloud-native-context-composition.ts";',
				'export {CLOUD_AFTER_ANSWER_TOOLS, CLOUD_NATIVE_TOOL_CATALOG_BYTES, MAX_CLOUD_TOOL_RESULT_BYTES, cloudToolJsonText, redactCloudWebhookSecrets} from "./packages/runtime/src/cloud-native-tool-boundary.ts";',
				'export {CLOUD_AGENT_SEND_INSTRUCTIONS, CloudAgentMouth, parseCloudAgentSendInput, parseCloudAgentSendReceipt} from "./packages/runtime/src/cloud-agent-mouth.ts";',
				'export {cloudWorkerTools} from "./packages/runtime/src/cloud-worker-tools.ts";',
				'export {CloudFolderTodos} from "./packages/runtime/src/cloud-folder-todos.ts";',
				'export {CloudFolderWorkers} from "./packages/runtime/src/cloud-folder-workers.ts";',
				'export {COMPANY_STATE_PARSER_VERSION, companyStatePath, parseCompanyStateFile} from "./packages/cloud-client/src/company-state-files.ts";',
				'export {MEMORY_RUN_STEP_FIELD_BYTES, MEMORY_RUN_STEP_READS_BYTES, MEMORY_RUN_STEP_RESULT_BYTES, parseMemoryRunFile} from "./packages/cloud-client/src/memory-run-files.ts";',
				'export {nativeCodexFixtureCommand} from "./packages/runtime/test/fixtures/native-codex-fixture-command.ts";',
				'export {cloudToolsOnDemand} from "./packages/runtime/src/cloud-native-tools-on-demand.ts";',
				'export {cloudHiringTools} from "./packages/runtime/src/cloud-hiring-tools.ts";',
				'export {CloudFolderHiring} from "./packages/runtime/src/cloud-folder-hiring.ts";',
				'export {CloudFolderGroupChats} from "./packages/runtime/src/cloud-folder-group-chats.ts";',
				'export {CloudActionReviewGate} from "./packages/runtime/src/cloud-action-review.ts";',
			].join("\n"),
		},
		platform: "node",
		format: "esm",
		target: "node22",
		bundle: true,
		plugins: [runtimeAssetsPlugin(repositoryRoot)],
		outfile: modulePath,
		logLevel: "silent",
	});
	return import(pathToFileURL(modulePath).href);
}

export async function createProveCompanyRunContext() {
	const binary = requireCodexFenceBinary();
	if (!binary) return null;
	const attached = HostedDbCluster.attach();
	const cluster = attached ?? (await HostedDbCluster.startBuilt({ progress: false })).cluster;
	const bundleScratch = await mkdtemp(join(tmpdir(), "prove-company-run-bundle-"));
	try {
		const code = await bundle(bundleScratch);
		return {
			cluster,
			bundle: code,
			close: async () => {
				await rm(bundleScratch, { recursive: true, force: true });
				if (!attached) cluster.stop();
			},
		};
	} catch (error) {
		await rm(bundleScratch, { recursive: true, force: true });
		if (!attached) cluster.stop();
		throw error;
	}
}

function provider(state, calls, roundMs = 0) {
	return createScriptedProvider({
		onFailure: (error) => {
			state.failure ??= error;
		},
		onResponses: async ({ request, response, body, input, isCompactor, stream, message }) => {
			if (isCompactor) {
				state.compactor.push(input);
				stream(body.model, message("Listed and read company files."));
				return;
			}
			const turn = state.agent.length;
			state.agent.push({ input, body, at: Date.now() });
			state.trace(`provider: agent request ${turn + 1}`);
			if (roundMs > 0) {
				await new Promise((done) => setTimeout(done, roundMs));
				if (response.destroyed || request.socket.destroyed) {
					state.trace(`provider: agent request ${turn + 1} was given up`);
					state.abandoned.push(turn);
					return;
				}
			}
			const outputs = body.input
				.filter((item) => item.type === "function_call_output")
				.map((item) => ({ callId: item.call_id, output: String(item.output) }));
			const call = turn < calls.length ? calls[turn](outputs, state.db) : null;
			if (!call) {
				stream(body.model, message("DONE"));
				return;
			}
			if (call.fail) {
				state.trace(`provider: agent request ${turn + 1} answered ${call.fail}`);
				response.writeHead(call.fail, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { message: "The scripted provider refused this request.", type: "invalid_request_error" } }));
				return;
			}
			const callId = call.id ?? `call_${String(turn).padStart(2, "0")}_${call.name}`;
			state.calls.push({ callId, ...call });
			stream(body.model, {
				type: "function_call",
				id: `fc_${turn}`,
				call_id: callId,
				namespace: "qorpera",
				name: call.name,
				arguments: JSON.stringify(call.arguments),
				status: "completed",
			});
		},
	});
}

async function attempt(code, context) {
	const {
		db,
		binding,
		objects,
		binary,
		port,
		root,
		nativeBinarySha256,
		prompt,
		runtimeInstructions,
		resultRulesInside,
		interfaceTools,
		moreTools,
		tools,
		onDemand,
		review,
	} = context;
	const paths = new code.HttpCloudCompanyPathControl({
		supabaseUrl: "https://postgrest.stand-in.invalid/",
		serviceRoleKey: "stand-in",
		fetch: postgrestFetch(db),
	});
	const compactor = new code.MemoryCompactChannel();
	const lane = new code.MemoryCompactLane();
	let runWork;
	let opened = null;
	let folder;
	let admitted;
	const command = await code.nativeCodexFixtureCommand(root, [binary], port);
	const composeContext = async (request, signal) =>
		runWork ? await runWork(request, signal) : code.cloudNativeContextIdentity(request);
	const result = await code.runCloudNativeRunToolSession({
		binding,
		controlPlane: controlPlane(db),
		beginExecution: async (specification, signal) => {
			const identity = db.direct("qorpera_describe_native_tool_authority", { p_binding: binding }).identity;
			signal.throwIfAborted();
			await paths.call(
				"qorpera_begin_native_company_execution_v3",
				{
					p_binding: binding,
					p_binary_sha256: nativeBinarySha256,
					p_runtime_bundle_sha256: identity.runtimeBundleSha256,
					p_reasoning_policy_sha256: identity.reasoningPolicySha256,
					p_tool_catalog_text: code.cloudToolJsonText(specification, code.CLOUD_NATIVE_TOOL_CATALOG_BYTES),
				},
				signal,
			);
			await paths.call(
				"qorpera_bind_native_company_context",
				{ p_binding: binding, p_context_sha256: sha256(prompt), p_context_bytes: Buffer.byteLength(prompt) },
				signal,
			);
		},
		tools: async (identity, operations, run) => {
			admitted = identity;
			const bytes = new code.HttpCloudCompanyFolderBytes({
				baseUrl: "http://127.0.0.1:9/",
				token: "t".repeat(43),
				binding,
				holder: () => "stand-in-holder",
				identity,
				control: paths,
				fetch: gatewayFetch(db, objects, context.lane),
			});
			folder = new code.CloudCompanyFolderClient({ binding, identity, control: paths, bytes });
			const gateway = new code.CloudCompanyPathGateway({ binding, identity, control: paths });
			opened = await code.openCloudRunLog({
				resume: new code.CloudRunResumeRpc({ run, control: paths }),
				folder: new code.CloudRunLogCompanyFolder({
					environmentId: identity.environmentId,
					runId: binding.runId,
					folder,
					control: paths,
				}),
				log: {
					runId: binding.runId,
					protection: new code.CloudRunLogRpcProtection({
						environmentId: identity.environmentId,
						jobId: binding.jobId,
						runId: binding.runId,
						call: (method, args, signal) => paths.call(method, args, signal),
					}),
					signal: run.signal,
				},
				lines: { call: (system, signal) => compactor.call(system, signal), lane },
			});
			assert(opened?.log, "the run keeps a log (Shared context: its recorded memory mode is tree)");
			runWork = opened.composeContext;
			const made = [
				...code.cloudFolderFileTools({ folder, operations, identity }),
				...(interfaceTools ? code.cloudInterfaceTools({ folder, identity, timeZone: "UTC" }) : []),
				...(moreTools ? moreTools(code, { db, binding, identity, operations, paths }) : []),
				...(tools ? tools(code, { db, binding, folder, operations, identity }) : []),
			];
			const offered = onDemand ? code.cloudToolsOnDemand(made, onDemand) : { tools: made };
			return {
				tools: offered.tools,
				...(offered.deferred ? { deferred: offered.deferred } : {}),
				assertContext: (signal, timeoutMs) => gateway.assertReadableContext(signal, timeoutMs),
				checkRun: (signal, timeoutMs) => gateway.checkRun(signal, timeoutMs),
				recordContextView: (frame, outputs, signal) => gateway.recordContextView(frame, outputs, signal),
				fenceContextView: (frame, outputs, signal) => gateway.fenceContextView(frame, outputs, signal),
				runLog: { log: opened.log, lines: opened.lines },
			};
		},
		...(resultRulesInside
			? { opening: async () => ({ prompt, runtimeInstructions, composeContext, resultRulesInside: true }) }
			: { composeContext, prompt, ...(runtimeInstructions === undefined ? {} : { runtimeInstructions }) }),
		compactor,
		command: command.command,
		binarySha256: command.binarySha256,
		...(review ? { actionReview: () => (typeof review === "function" ? review(code, { db, binding, paths }) : review) } : {}),
		signal: AbortSignal.timeout(240_000),
		timeoutMs: 200_000,
	});
	return { result, opened, folder, paths, identity: admitted };
}

export function answerOf(output) {
	const envelope = JSON.parse(output);
	return { envelope, bytes: Buffer.byteLength(output), text: envelope.content.text };
}

export async function proveCompanyRun({
	name,
	prompt,
	runtimeInstructions,
	resultRulesInside = false,
	setup,
	objects,
	calls,
	check,
	interfaceTools = false,
	moreTools,
	beforeRpc,
	tools,
	onDemand,
	review,
	roundMs = 0,
	requests = (count) => count === calls.length + 1,
	shared = null,
}) {
	const binary = requireCodexFenceBinary();
	if (!binary) return;
	process.stdout.write(`Codex ${binary}: sha256 ${sha256(readFileSync(binary))}\n`);
	let database = null;
	let cluster = null;
	if (shared?.cluster) {
		cluster = shared.cluster;
		cluster.create(name);
	} else {
		database = await hostedDatabase(name);
		cluster = database.cluster;
	}
	const scratch = await mkdtemp(join(tmpdir(), `${name}-`));
	const started = Date.now();
	const traced = [];
	const trace = (what) => traced.push(`${String(Date.now() - started).padStart(6)} ms ${what}`);
	const state = {
		agent: [],
		calls: [],
		compactor: [],
		abandoned: [],
		failure: null,
		trace,
		lane: { ms: 15, gets: 0, inFlight: 0, most: 0, busy: 0, objects: new Set() },
	};
	const server = provider(state, calls, roundMs);
	const db = new Database((sql) => cluster.psql(name, sql, ["-qAt"]));
	state.db = db;
	try {
		const code = shared?.bundle ?? (await bundle(scratch));
		assert.equal(code.MAX_CLOUD_TOOL_RESULT_BYTES, 32 * 1024);
		assert.equal(code.MEMORY_RUN_STEP_RESULT_BYTES, code.MAX_CLOUD_TOOL_RESULT_BYTES);
		pass("one tool result is 32 KiB, and the run log's parser keeps that bound (one shared constant)");
		const fixture = readFileSync(join(repositoryRoot, "supabase/tests/924_folder_runtime_base.test.sql"), "utf8");
		const marker = "-- The checks start here: a test that runs after this file's fixture part stops at this line.";
		const end = fixture.indexOf(marker);
		assert(end > 0, "SQL test 924's fixture marker moved: update this script");
		const madeAt = Date.now();
		const made = db.json(`${fixture.slice(0, end)}
			set local session_replication_role = replica;
			update public.qorpera_execution_runs set memory_mode = 'tree'
			where id = (current_setting('qorpera_test.base_binding')::jsonb ->> 'runId')::uuid;
			set local session_replication_role = origin;
			select pg_temp.base_claims('service_role') \\g /dev/null
			${typeof setup === "function" ? setup(code) : setup}
			select jsonb_build_object('binding', current_setting('qorpera_test.base_binding')::jsonb,
				'nativeBinarySha256', (select bundle.manifest ->> 'nativeBinarySha256' from public.qorpera_active_runtime_bundle active
					join public.qorpera_runtime_bundles bundle on bundle.id = active.runtime_bundle_id))::text;
			commit;`);
		const binding = made.binding;
		process.stdout.write(`The company was made in ${Date.now() - madeAt} ms; Alice's run ${binding.runId.slice(0, 8)} is leased\n`);
		await new Promise((done, failed) => {
			server.once("error", failed);
			server.listen(0, "127.0.0.1", done);
		});
		const startedAt = Date.now();
		if (beforeRpc) db.before = (method, args) => beforeRpc(method, args, db);
		const run = await attempt(code, {
			db,
			binding,
			objects,
			binary,
			port: server.address().port,
			root: scratch,
			nativeBinarySha256: made.nativeBinarySha256,
			prompt,
			runtimeInstructions,
			resultRulesInside,
			lane: state.lane,
			interfaceTools,
			moreTools,
			tools,
			onDemand,
			review,
		});
		Object.assign(run, { startedAt, endedAt: Date.now() });
		db.before = undefined;
		if (state.failure) throw state.failure;
		assert(requests(state.agent.length), `the model's requests: ${state.agent.length} of ${calls.length} calls`);
		const outputs = state.calls
			.filter((_, turn) => state.agent[turn + 1])
			.map((call, turn) => {
				const found = state.agent[turn + 1].body.input.find(
					(item) => item.type === "function_call_output" && item.call_id === call.callId,
				);
				assert(found, `the model got an output for ${call.callId} in the request after it`);
				return { ...call, output: String(found.output), ...answerOf(String(found.output)) };
			});
		await check({ code, db, binding, run, outputs, state, log: await runLog(code, db, run, binding.runId) });
		process.stdout.write(
			`Database calls: ${db.calls.length}; provider requests: ${state.agent.length} agent, ${state.compactor.length} compactor\n`,
		);
	} catch (error) {
		for (const refusal of db.refusals) process.stdout.write(`refused ${refusal.slice(0, 400)}\n`);
		for (const line of traced) process.stdout.write(`trace ${line}\n`);
		process.stdout.write(`provider requests: ${state.agent.length} agent, ${state.compactor.length} compactor\n`);
		const diagnostics = await readFile(join(scratch, "native-diagnostics.log"), "utf8").catch(() => "");
		if (diagnostics) process.stdout.write(`native diagnostics (last 4000 characters):\n${diagnostics.slice(-4000)}\n`);
		if (error?.cause) process.stdout.write(`cause: ${error.cause?.stack ?? error.cause}\n`);
		throw error;
	} finally {
		server.closeAllConnections?.();
		await new Promise((done) => server.close(() => done()));
		await rm(scratch, { recursive: true, force: true });
		if (database) database.close();
		else cluster.drop(name);
	}
}

export async function runLog(code, db, run, runId) {
	const index = db.json(`select coalesce(jsonb_agg(jsonb_build_object('j', s.j, 'tool', s.tool, 'call', s.call_id,
			'finished', s.finished, 'narrow', s.narrow, 'releases', s.releases) order by s.j), '[]')::text
		from public.qorpera_memory_run_steps s where s.run_id = '${runId}'`);
	const place = new code.CloudRunLogCompanyFolder({
		environmentId: run.identity.environmentId,
		runId,
		folder: run.folder,
		control: run.paths,
	});
	const located = await place.locate(runId, AbortSignal.timeout(30_000));
	assert(located.exists, "the run's log exists");
	const blocks = [];
	let first = 0;
	while (first < index.length) {
		const path = `${located.path}/log/${String(first).padStart(8, "0")}.jsonl`;
		const block = await place.read(path, AbortSignal.timeout(30_000));
		assert(block, `the log's block ${path}`);
		const parsed = code.parseMemoryRunFile("memory-steps", path, block.text);
		assert(parsed.ok, `${path} parses: ${JSON.stringify(parsed)}`);
		const lines = block.text
			.split("\n")
			.filter(Boolean)
			.map((line) => ({ line, value: JSON.parse(line) }));
		assert(lines.length > 0 && lines[0].value.j === first, `${path} starts at step ${first}`);
		blocks.push({ path, text: block.text, lines });
		first += lines.length;
	}
	const steps = blocks.flatMap((block) => block.lines.map((line) => ({ ...line, block: block.path })));
	return { index, blocks, steps, path: located.path };
}

export function finish(proof) {
	return proof.then(
		() => process.exit(0),
		(error) => {
			process.stdout.write(`FAIL ${error?.stack ?? error}\n`);
			process.exit(1);
		},
	);
}

export function platformCommit(key, units) {
	assert(/^[a-z0-9-]{8,64}$/.test(key) && units.length >= 1 && units.length <= 1000);
	return `select pg_temp.base_commit('{"kind":"platform"}', '${key}', (select jsonb_agg(case when u ->> 'op' = 'mkdir' then u
		when u ->> 'op' = 'move' then jsonb_build_object('op', 'move', 'from', u ->> 'from', 'to', u ->> 'to',
			'expectedVersion', pg_temp.base_version(u ->> 'from'))
		else jsonb_build_object('op', 'write', 'path', u ->> 'path', 'file', pg_temp.base_stage(u ->> 'text')) end order by n)
		from jsonb_array_elements(${sqlText(JSON.stringify(units))}::jsonb) with ordinality t(u, n))) \\g /dev/null`;
}

export function platformChange(db, key, units) {
	const fixture = readFileSync(join(repositoryRoot, "supabase/tests/924_folder_runtime_base.test.sql"), "utf8");
	const start = fixture.indexOf("create function pg_temp.base_claims");
	const end = fixture.indexOf("-- END BASE HELPERS");
	assert(start > 0 && end > start, "SQL test 924's helpers moved: update this script");
	const out = db.query(`begin;
		${fixture.slice(start, end)}
		select pg_temp.base_claims('service_role') \\g /dev/null
		${platformCommit(key, units)}
		select last_seq::text from public.qorpera_folder_clocks where environment_id = '${ENVIRONMENT}';
		commit;`);
	return Number(out.split("\n").at(-1));
}
