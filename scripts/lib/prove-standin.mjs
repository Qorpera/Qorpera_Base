import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export const sqlLiteral = (value) =>
	value === null || value === undefined
		? "null"
		: typeof value === "number" || typeof value === "boolean"
			? String(value)
			: `'${(typeof value === "object" ? JSON.stringify(value) : String(value)).replaceAll("'", "''")}'${typeof value === "object" ? "::jsonb" : ""}`;

export function sqlText(text) {
	const tag = `t${randomBytes(6).toString("hex")}`;
	assert(!text.includes(`$${tag}$`));
	return `$${tag}$${text}$${tag}$`;
}

export function postgrestStatus(code) {
	if (code === "42501") return 403;
	if (code === "23503" || code === "23505") return 409;
	if (code === "P0001") return 400;
	if (code === "42883" || code === "42P01") return 404;
	const group = code.slice(0, 2);
	if (group === "08" || group === "53") return 503;
	if (["0L", "0P", "28"].includes(group)) return 403;
	if (["09", "25", "2D", "38", "39", "3B", "40", "54", "55", "57", "58", "F0", "HV", "P0", "XX"].includes(group)) return 500;
	return 400;
}

export function postgrestFailure(text) {
	const failed = /ERROR:\s+([0-9A-Z]{5}):\s*(.*)/.exec(text);
	if (!failed) return null;
	const detail = /^DETAIL:\s+(.*)$/m.exec(text);
	return {
		status: postgrestStatus(failed[1]),
		value: { code: failed[1], details: detail ? detail[1] : null, hint: null, message: failed[2] },
	};
}

export class Database {
	#run;
	#signatures = new Map();
	calls = [];
	refusals = [];
	before;

	constructor(run) {
		this.#run = run;
	}

	query(sql) {
		return this.#run(sql).trim();
	}

	json(sql) {
		const out = this.query(sql);
		return out ? JSON.parse(out.split("\n").at(-1)) : null;
	}

	#signature(method, keys) {
		assert(/^qorpera_[a-z0-9_]+$/.test(method), `function name ${method}`);
		if (!this.#signatures.has(method))
			this.#signatures.set(
				method,
				JSON.parse(
					this.query(`select coalesce(json_agg(json_build_object('names', p.proargnames, 'nargs', p.pronargs,
						'defaults', p.pronargdefaults, 'set', p.proretset, 'void', p.prorettype = 'void'::regtype,
						'types', (select json_agg(format_type(t, null) order by o) from unnest(p.proargtypes) with ordinality u(t, o)))), '[]')
						from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = '${method}'`),
				),
			);
		const [signature] = this.#signatures
			.get(method)
			.filter((candidate) => {
				const names = (candidate.names ?? []).slice(0, candidate.nargs);
				return (
					keys.every((key) => names.includes(key)) &&
					names.slice(0, candidate.nargs - candidate.defaults).every((name) => keys.includes(name))
				);
			})
			.sort((a, b) => a.nargs - b.nargs);
		if (!signature) return null;
		return { ...signature, typeOf: (key) => signature.types[signature.names.indexOf(key)] };
	}

	rpc(method, args) {
		this.before?.(method, args);
		this.calls.push(method);
		const keys = Object.keys(args);
		const signature = this.#signature(method, keys);
		if (!signature) return { status: 404, value: { code: "PGRST202", details: null, hint: null, message: `No ${method}` } };
		const tag = `q${randomBytes(6).toString("hex")}`;
		const body = `$${tag}$${JSON.stringify(args)}$${tag}$::jsonb`;
		const parameters = keys.map((key) => {
			assert(/^p_[a-z][a-z0-9_]*$/.test(key), `argument name ${key}`);
			const type = signature.typeOf(key);
			// WHY: JSON null must map to SQL NULL to match PostgREST jsonb_populate_record behavior.
			const value = `nullif(${body} -> '${key}', 'null'::jsonb)`;
			if (type === "jsonb") return `${key} => ${value}`;
			if (type === "json") return `${key} => ${value}::json`;
			if (type.endsWith("[]"))
				return `${key} => case when jsonb_typeof(${value}) = 'array' then array(select e from jsonb_array_elements_text(${value}) e) end::${type}`;
			return `${key} => (${body} ->> '${key}')::${type}`;
		});
		const call = `public.${method}(${parameters.join(", ")})`;
		const select = signature.set
			? `select coalesce(jsonb_agg(to_jsonb(r)), '[]') from ${call} r;`
			: signature.void
				? `select ${call}; select 'null';`
				: `select to_jsonb(${call});`;
		try {
			const out = this.query(`\\set VERBOSITY verbose
				begin;
				select set_config('request.jwt.claims', '{"role":"service_role"}', true) \\g /dev/null
				${select}
				commit;`);
			return { status: 200, value: out ? JSON.parse(out.split("\n").at(-1)) : null };
		} catch (error) {
			const failed = postgrestFailure(error?.message ?? "");
			if (!failed) throw error;
			this.refusals.push(`${method}: ${failed.value.code} ${failed.value.message}`);
			return failed;
		}
	}

	direct(method, args) {
		const { status, value } = this.rpc(method, args);
		if (status === 200) return value;
		throw Object.assign(new Error(value.message), { code: value.code, status });
	}
}

export function postgrestFetch(db) {
	return async (input, init = {}) => {
		const url = new URL(String(input));
		const rpc = /^\/rest\/v1\/rpc\/(qorpera_[a-z0-9_]+)$/.exec(url.pathname);
		const { status, value } =
			init.method === "POST" && rpc
				? db.rpc(rpc[1], JSON.parse(init.body ?? "{}"))
				: { status: 404, value: { code: "PGRST202", details: null, hint: null, message: `No ${url.pathname}` } };
		return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
	};
}

export function postgrestEndpoints(db, { rpcReturnsStatus = false, requireSelect = true, queryClocks, onError } = {}) {
	const readClocks =
		queryClocks ??
		((ids) =>
			db.json(`select coalesce(jsonb_agg(jsonb_build_object('environment_id', environment_id,
				'last_seq', last_seq)), '[]') from public.qorpera_folder_clocks
				where environment_id = any(${sqlLiteral(`{${ids.join(",")}}`)}::uuid[])`));
	const answer = async (method, url, body) => {
		const rpc = /^\/rest\/v1\/rpc\/(qorpera_[a-z0-9_]+)$/.exec(url.pathname);
		try {
			if (method === "POST" && rpc) {
				const result = await db.rpc(rpc[1], JSON.parse(body || "{}"));
				return rpcReturnsStatus ? result : { status: 200, value: result };
			}
			if (method === "GET" && url.pathname === "/rest/v1/qorpera_folder_clocks") {
				if (requireSelect) assert.equal(url.searchParams.get("select"), "environment_id,last_seq");
				const matched = /^in\.\(([0-9a-f,-]+)\)$/.exec(url.searchParams.get("environment_id") ?? "");
				assert(matched, "the clocks are read by environment");
				const ids = matched[1].split(",");
				assert(ids.every((id) => /^[0-9a-f-]{36}$/.test(id)));
				return { status: 200, value: await readClocks(ids) };
			}
			return { status: 404, value: { code: "PGRST202", details: null, hint: null, message: `No ${method} ${url.pathname}` } };
		} catch (error) {
			const failed = postgrestFailure(error?.message ?? "");
			if (!failed) throw error;
			onError?.(failed, error, rpc?.[1] ?? url.pathname);
			return failed;
		}
	};
	return {
		answer,
		transport: async (url, request) => {
			const { status, value } = await answer(request.method, url, request.body);
			return { status, body: Buffer.from(JSON.stringify(value)) };
		},
		fetch: async (input, init = {}) => {
			const { status, value } = await answer(init.method ?? "GET", new URL(String(input)), init.body);
			return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
		},
	};
}

export function gatewayFetch(db, objects, lane = null) {
	return async (input, init = {}) => {
		const url = new URL(String(input));
		const route = /^\/v1\/folder-objects\/([0-9a-f-]{36})\/([0-9a-f]{64})$/.exec(url.pathname);
		if (!route) return new Response("{}", { status: 404 });
		const [, environmentId, hash] = route;
		if (init.method === "PUT") {
			const bytes = Buffer.from(init.body);
			if (sha256(bytes) !== hash) return new Response("{}", { status: 400 });
			const binding = JSON.parse(Buffer.from(init.headers["x-qorpera-native-binding"], "base64url").toString("utf8"));
			const actor = {
				kind: "run",
				runId: binding.runId,
				jobId: binding.jobId,
				runnerId: binding.runnerId,
				assignmentId: binding.assignmentId,
			};
			const existed = objects.has(hash);
			const { status } = db.rpc("qorpera_folder_confirm_object", {
				p_environment_id: environmentId,
				p_actor: actor,
				p_intent: init.headers["x-qorpera-upload-intent"],
				p_sha256: hash,
				p_bytes: bytes.length,
			});
			if (status !== 200) return new Response("{}", { status: 403 });
			objects.set(hash, bytes);
			return new Response(
				JSON.stringify({ status: existed ? "exists" : "stored", sha256: hash, bytes: bytes.length, replication: "pending" }),
				{ status: existed ? 200 : 201 },
			);
		}
		if (!lane) {
			const bytes = objects.get(hash);
			return bytes ? new Response(bytes, { status: 200 }) : new Response("{}", { status: 404 });
		}
		lane.gets++;
		if (lane.inFlight >= 2 || lane.objects.has(hash)) {
			lane.busy++;
			return new Response("{}", { status: 503 });
		}
		lane.most = Math.max(lane.most, ++lane.inFlight);
		lane.objects.add(hash);
		try {
			await new Promise((done) => setTimeout(done, lane.ms));
			const bytes = objects.get(hash);
			return bytes ? new Response(bytes, { status: 200 }) : new Response("{}", { status: 404 });
		} finally {
			lane.inFlight--;
			lane.objects.delete(hash);
		}
	};
}

export function controlPlane(db) {
	return {
		describeToolAuthority: async (binding) => db.direct("qorpera_describe_native_tool_authority", { p_binding: binding }),
		beginToolOperation: async (binding, input) =>
			db.direct("qorpera_begin_native_tool_operation", {
				p_binding: binding,
				p_receipt_id: input.receiptId,
				p_logical_operation_key: input.logicalOperationKey,
				p_input_sha256: input.inputSha256,
				p_downstream_idempotency_sha256: sha256(input.downstreamIdempotencyKey),
				p_requires_company_revision: input.requiresCompanyRevision,
			}),
		completeToolOperation: async (binding, input) =>
			db.direct("qorpera_complete_native_tool_operation", {
				p_binding: binding,
				p_receipt_id: input.receiptId,
				p_input_sha256: input.inputSha256,
				p_result: input.result,
			}),
		completeFolderToolOperation: async (binding, input) =>
			db.direct("qorpera_folder_complete_run_receipt", {
				p_binding: binding,
				p_receipt_id: input.receiptId,
				p_input_sha256: input.inputSha256,
				p_result: input.result,
				p_folder_commit_id: input.folderCommitId,
			}),
	};
}

export function textObjects(texts) {
	const objects = new Map();
	for (const text of texts) {
		const bytes = Buffer.from(text, "utf8");
		assert(bytes.length > 0, "a staged text is not empty");
		const manifest = Buffer.from(
			`{"schema":"qorpera.cloud-file-manifest/v2","fileSha256":"${sha256(bytes)}","bytes":${bytes.length},"mediaType":"text/markdown","executable":false,"chunks":[{"sha256":"${sha256(bytes)}","bytes":${bytes.length}}]}`,
		);
		objects.set(sha256(bytes), bytes);
		objects.set(sha256(manifest), manifest);
	}
	return objects;
}

const COMPACTOR_PATTERN = /Compress this step into one line|Merge these two adjacent lines|That line is \d+ bytes/;

export function isCompactorInput(input) {
	return COMPACTOR_PATTERN.test(input);
}

export function assistantMessageItem(text) {
	return {
		type: "message",
		id: `msg_${randomBytes(6).toString("hex")}`,
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
}

export function streamResponsesSse(response, model, item) {
	const event = (value) => response.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`);
	const base = { id: `resp_${randomBytes(8).toString("hex")}`, object: "response", model, created_at: 1 };
	response.writeHead(200, { "content-type": "text/event-stream" });
	event({ type: "response.created", response: { ...base, status: "in_progress", output: [] } });
	const text = item.type === "message" ? item.content[0].text : undefined;
	const started = { ...item, status: "in_progress", ...(text === undefined ? {} : { content: [] }) };
	event({ type: "response.output_item.added", output_index: 0, item: started });
	if (text) event({ type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta: text });
	event({ type: "response.output_item.done", output_index: 0, item });
	const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, total_tokens: 11 };
	event({ type: "response.completed", response: { ...base, status: "completed", output: [item], usage } });
	response.end();
}

export function createScriptedProvider({ onHttpRequest, onResponses, onFailure }) {
	return createServer((request, response) => {
		response.on("error", () => undefined);
		void (async () => {
			// WHY: Decode after concatenating chunks so multi-byte UTF-8 characters split across chunks stay intact.
			const chunks = [];
			for await (const chunk of request) chunks.push(chunk);
			const raw = Buffer.concat(chunks).toString("utf8");
			await onHttpRequest?.(request, raw);
			if (request.method !== "POST" || request.url !== "/v1/responses") {
				response.writeHead(404);
				response.end();
				return;
			}
			const body = JSON.parse(raw);
			const input = JSON.stringify(body.input);
			await onResponses({
				request,
				response,
				raw,
				body,
				input,
				isCompactor: isCompactorInput(input),
				stream: (model, item) => streamResponsesSse(response, model, item),
				message: assistantMessageItem,
			});
		})().catch((error) => {
			onFailure?.(error);
			if (!response.headersSent) response.writeHead(500);
			response.end();
		});
	});
}

export function requireCodexFenceBinary({
	allowSkip = process.argv.includes("--allow-skip") || process.env.QORPERA_ALLOW_SKIP_PROVERS === "1",
} = {}) {
	const binary = process.env.QORPERA_CODEX_FENCE_BINARY;
	if (binary) return binary;
	if (allowSkip) {
		process.stdout.write("NOT RUN: set QORPERA_CODEX_FENCE_BINARY to the patched Codex this tree pins\n");
		return null;
	}
	throw new Error("set QORPERA_CODEX_FENCE_BINARY to the patched Codex this tree pins (or pass --allow-skip)");
}

const LIBPQ_ENV_MAP = new Map([
	["host", "PGHOST"],
	["hostaddr", "PGHOSTADDR"],
	["port", "PGPORT"],
	["dbname", "PGDATABASE"],
	["user", "PGUSER"],
	["password", "PGPASSWORD"],
	["passfile", "PGPASSFILE"],
	["service", "PGSERVICE"],
	["servicefile", "PGSERVICEFILE"],
	["options", "PGOPTIONS"],
	["application_name", "PGAPPNAME"],
	["sslmode", "PGSSLMODE"],
	["sslcert", "PGSSLCERT"],
	["sslkey", "PGSSLKEY"],
	["sslrootcert", "PGSSLROOTCERT"],
	["sslcrl", "PGSSLCRL"],
	["channel_binding", "PGCHANNELBINDING"],
	["connect_timeout", "PGCONNECT_TIMEOUT"],
	["target_session_attrs", "PGTARGETSESSIONATTRS"],
]);

function parseLibpqKeyValues(conninfo) {
	const pairs = [];
	let i = 0;
	while (i < conninfo.length) {
		while (i < conninfo.length && /\s/.test(conninfo[i])) i++;
		if (i >= conninfo.length) break;
		const eq = conninfo.indexOf("=", i);
		if (eq < 0) throw new Error("Invalid libpq connection string");
		const key = conninfo.slice(i, eq).trim();
		i = eq + 1;
		while (i < conninfo.length && /\s/.test(conninfo[i])) i++;
		let value = "";
		if (conninfo[i] === "'") {
			i++;
			while (i < conninfo.length) {
				if (conninfo[i] === "\\" && i + 1 < conninfo.length) {
					value += conninfo[i + 1];
					i += 2;
					continue;
				}
				if (conninfo[i] === "'") {
					i++;
					break;
				}
				value += conninfo[i++];
			}
		} else {
			const start = i;
			while (i < conninfo.length && !/\s/.test(conninfo[i])) i++;
			value = conninfo.slice(start, i);
		}
		pairs.push([key, value]);
	}
	return pairs;
}

export function psqlConnectionEnv(connectionString, { baseEnv = process.env, serviceFile } = {}) {
	const env = { ...baseEnv };
	for (const envVar of LIBPQ_ENV_MAP.values()) delete env[envVar];
	const params = [];
	const push = (key, value) => {
		if (value !== "") params.push([key.toLowerCase(), value]);
	};
	if (/^postgres(?:ql)?:\/\//i.test(connectionString)) {
		const parsed = new URL(connectionString);
		if (parsed.hostname) push("host", decodeURIComponent(parsed.hostname.replace(/^\[|\]$/g, "")));
		if (parsed.port) push("port", parsed.port);
		if (parsed.username) push("user", decodeURIComponent(parsed.username));
		if (parsed.password) push("password", decodeURIComponent(parsed.password));
		const dbname = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
		if (dbname) push("dbname", dbname);
		for (const [key, value] of parsed.searchParams) push(key, value);
	} else {
		for (const [key, value] of parseLibpqKeyValues(connectionString)) push(key, value);
	}
	const unmapped = params.filter(([key]) => !LIBPQ_ENV_MAP.has(key));
	if (unmapped.length > 0 && serviceFile) {
		const lines = ["[qorpera]"];
		for (const [key, value] of params) {
			if (!/^[a-z_][a-z0-9_]*$/.test(key) || /[\r\n]/.test(value))
				throw new Error(`Invalid psql connection parameter: ${key}`);
			lines.push(`${key}=${value}`);
		}
		writeFileSync(serviceFile, `${lines.join("\n")}\n`, { mode: 0o600 });
		env.PGSERVICEFILE = serviceFile;
		env.PGSERVICE = "qorpera";
		return env;
	}
	for (const [key, value] of params) {
		const mapped = LIBPQ_ENV_MAP.get(key);
		if (!mapped) throw new Error(`Unsupported psql connection parameter: ${key}`);
		env[mapped] = value;
	}
	return env;
}
