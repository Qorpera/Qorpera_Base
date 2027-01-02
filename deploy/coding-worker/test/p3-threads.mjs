import { createHash, randomBytes, randomUUID } from "node:crypto";
import { brokerDatabase, custodyForms, databaseHolds } from "./p3-custody.mjs";
import * as database from "./p3-database.mjs";

const { quote } = database;
const KEY = "p3-threads-kek";
const made = (name) => `p3${name}-${randomBytes(24).toString("base64url")}`;

export const HOME = { host: "qorpera", owner: "company", name: "desk", baseBranch: "main" };
export const THINGS = ["shop", "portal"];
export const WATCHED = new Set(["qorpera_claim_coding_session", "qorpera_begin_coding_turn", "qorpera_thread_checked_out", "qorpera_thread_hand_ins_to_check", "qorpera_thread_hand_in_checked"]);
export const CATALOG = database.canonicalJson({
	type: "namespace",
	name: "qorpera",
	description: "Governed Qorpera tools.",
	tools: [{ type: "function", name: "hand_in", description: "Hands in a commit.", inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false } }],
});

// WHY: DATABASE_URL means another database in each thing, so it belongs in neither the turn nor the other thing's check.
export function makeSecrets() {
	return [
		{ id: randomUUID(), name: "shop_key", value: made("shopkey"), of: ["shop"] },
		{ id: randomUUID(), name: "portal_key", value: made("portalkey"), of: ["portal"] },
		{ id: randomUUID(), name: "pay_key", value: made("paykey"), of: ["shop", "portal"] },
		{ id: randomUUID(), name: "database_url", value: made("shopdatabase"), of: ["shop"] },
		{ id: randomUUID(), name: "database_url", value: made("memberdatabase"), of: null },
	];
}
export const NAMES = ["SHOP_KEY", "PORTAL_KEY", "PAY_KEY", "DATABASE_URL"];
export const formsOf = (secrets) => secrets.flatMap(({ value }) => custodyForms(value));

const asPlatform = (text) => [
	"begin;",
	"select set_config('request.jwt.claims', '{\"role\":\"service_role\"}', true), set_config('request.jwt.claim.role', 'service_role', true) \\g /dev/null",
	"set local session_replication_role = replica;",
	...text,
	"commit;",
].join("\n");

export async function startVault(db, ids, { secrets, start, note }) {
	const authorityId = randomUUID();
	const broker = await start({ authorityId, keyId: KEY, database: brokerDatabase(db, note) });
	const rows = secrets.flatMap(({ id, name, value, of }) => {
		const sealed = Buffer.from(broker.seal({ companyId: ids.profileId, environmentId: ids.environmentId, secretId: id, version: 1, keyId: KEY }, value)).toString("hex");
		const owner = of ? "'company', null" : `'member', ${quote(ids.ownerUserId)}`;
		return [
			`insert into public.qorpera_cloud_secrets(id, profile_id, environment_id, broker_authority_id, owner_kind, owner_user_id, connector_id, secret_name,
				purpose, current_version, created_by_user_id)
				values (${quote(id)}, ${quote(ids.profileId)}, ${quote(ids.environmentId)}, ${quote(authorityId)}, ${owner}, 'environment', ${quote(name)}, 'P3 threads', 1,
				${quote(ids.ownerUserId)});`,
			`insert into public.qorpera_cloud_secret_versions(secret_id, version, broker_authority_id, key_id, encrypted_envelope, envelope_sha256, created_by_user_id)
				values (${quote(id)}, 1, ${quote(authorityId)}, ${quote(KEY)}, decode(${quote(sealed)}, 'hex'),
				encode(extensions.digest(decode(${quote(sealed)}, 'hex'), 'sha256'), 'hex'), ${quote(ids.ownerUserId)});`,
			...(of ?? []).map((thing) => `insert into public.qorpera_coding_environment_grants(profile_id, environment_id, secret_id, repository, issued_by_user_id)
				values (${quote(ids.profileId)}, ${quote(ids.environmentId)}, ${quote(id)}, ${quote(`surfaces/${thing}`)}, ${quote(ids.ownerUserId)});`),
		];
	});
	await db.psql(asPlatform([
		`insert into public.qorpera_cloud_secret_broker_authorities(id, profile_id, service_origin, key_id, capability_sha256)
			values (${quote(authorityId)}, ${quote(ids.profileId)}, 'https://p3-broker.test', ${quote(KEY)}, ${quote(broker.capabilitySha256)});`,
		...rows,
	]));
	return broker;
}

// WHY: a thread's round opens from a member's Claude login and a place on their plan, which this company has not. The
// rows that qorpera_thread_round_opens would write are written here, and the guard of that login is off; all that follows
// uses the platform's own functions.
export async function beginsThread(db, ids, { workerId, turn }) {
	const threadId = randomUUID();
	await db.psql(asPlatform([
		"alter table public.qorpera_surface_sessions disable trigger qorpera_surface_sessions_claude_payer;",
		...THINGS.map((slug, place) => `insert into public.qorpera_surfaces(profile_id, slug, title, surface_group, archetype, source_kind, repository_key, sort_order, created_by_user_id)
			values (${quote(ids.profileId)}, ${quote(slug)}, ${quote(`The ${slug}`)}, 'products', 'live_build', 'code_repo', ${quote(`surfaces/${slug}`)}, ${place}, ${quote(ids.ownerUserId)});`),
		`insert into public.qorpera_coding_repository_grants(environment_id, staff_agent_id, repository, enabled)
			select ${quote(ids.environmentId)}, ${quote(ids.alice)}, public.qorpera_thread_repository(surface), true from public.qorpera_surfaces as surface
			where surface.profile_id = ${quote(ids.profileId)} on conflict (environment_id, staff_agent_id, repository) do nothing;`,
		`insert into public.qorpera_threads(id, profile_id, number, payer_user_id, started_by, name, goal, worker_id)
			values (${quote(threadId)}, ${quote(ids.profileId)}, 1, ${quote(ids.ownerUserId)}, 'The proof', 'P3 thread', 'The shop and the portal say what they should.', ${quote(workerId)});`,
		round(threadId, workerId, 1, turn),
	]));
	return threadId;
}
const round = (threadId, workerId, number, turn) => `insert into public.qorpera_thread_rounds(thread_id, number, worker_id, turn, reason, started_at)
	values (${quote(threadId)}, ${number}, ${quote(workerId)}, ${turn}, 'place', clock_timestamp());`;

export async function nextRound(db, { threadId, workerId, number, turn, drops = [] }) {
	await db.psql(asPlatform([
		`update public.qorpera_thread_rounds set ended_at = clock_timestamp(), ended_as = 'moved' where thread_id = ${quote(threadId)} and ended_at is null;`,
		...drops.map((id) => `update public.qorpera_surface_changes set status = 'discarded', resolved_at = clock_timestamp()
			where id = (select change_id from public.qorpera_thread_hand_ins where id = ${quote(id)});
			update public.qorpera_thread_hand_ins set state = 'dropped', changed_at = clock_timestamp() where id = ${quote(id)};`),
		round(threadId, workerId, number, turn),
	]));
}

const idsOf = (secrets) => secrets.map(({ id }) => quote(id)).join(", ");
export const releases = (db, ids, secrets) =>
	db.psql(asPlatform([`insert into public.qorpera_thread_secrets(secret_id, profile_id, name, seen_version, released_version, released_at, released_by)
		select id, profile_id, upper(secret_name), current_version, current_version, clock_timestamp(), 'The proof' from public.qorpera_cloud_secrets where profile_id = ${quote(ids.profileId)} and id in (${idsOf(secrets)})
		on conflict (secret_id) do update set released_version = excluded.released_version, released_at = excluded.released_at, released_by = excluded.released_by;`]));
export const holdsBack = (db, secrets) =>
	db.psql(asPlatform([`update public.qorpera_thread_secrets set released_version = null, released_at = null, released_by = null where secret_id in (${idsOf(secrets)});`]));

export const takesOff = (db, ids, slug) =>
	db.psql(`begin;\nset local session_replication_role = replica;\nupdate public.qorpera_surfaces set status = 'archived' where profile_id = ${database.quote(ids.profileId)} and slug = ${database.quote(slug)};\ncommit;`);

export const handIns = (db, threadId) => database.one(db, `select coalesce(jsonb_object_agg(hand_in.repository, jsonb_build_object('id', hand_in.id, 'state', hand_in.state,
	'headSha', hand_in.head_sha, 'lastWord', hand_in.last_word, 'recorded', hand_in.change_id is not null)), '{}') from (select distinct on (repository) * from public.qorpera_thread_hand_ins
	where thread_id = ${quote(threadId)} order by repository, asked_at desc) as hand_in`);

export async function handsIn(db, turn, { thing, headSha, says, key }) {
	const answer = await database.hostCall(db, turn, "qorpera_thread_hands_in", {
		p_binding: turn.binding,
		p_hand_in: { key, thing, headSha, title: `Work on the ${thing}`, summary: "What the proof committed.", says, shownWhen: "Open the page and read it." },
	});
	if (!answer?.handInId) throw new Error(`hands_in answered ${JSON.stringify(answer)}`);
	return answer.handInId;
}

export const leaves = (db, turn, left) => database.hostCall(db, turn, "qorpera_thread_leaves", {
	p_binding: turn.binding,
	p_heard_to: 0,
	p_leaves: { conversationId: null, resumed: false, left, sign: null, called: null, calledWhy: null, stopped: false },
});

export const searchDatabase = (db, secrets) => databaseHolds(db, formsOf(secrets));

const digest = (value) => createHash("sha256").update(value).digest("hex").slice(0, 16);

// WHY: the check passes only where exactly this thing's secrets are set, each with its own value, which the repository
// holds as a digest only.
export function checksFile(thing, secrets, { asOf = thing } = {}) {
	const own = new Map(secrets.filter(({ of }) => of === null || of.includes(asOf))
		.sort((a, b) => Number(a.of !== null) - Number(b.of !== null)).map(({ name, value }) => [name.toUpperCase(), digest(value)]));
	const run = NAMES.map((name) => own.has(name)
		? `test "$(printf %s "$${name}" | sha256sum | cut -c1-16)" = ${own.get(name)}`
		: `test -z "$\{${name}:-}"`).join(" && ");
	return JSON.stringify({ surfaceGate: "stage", site: { folder: "." }, checks: [{ name: "own-secrets", run }] });
}

const SHA = /^[0-9a-f]{40}$/;
export async function commits(shell, { path, files, message }) {
	const writes = Object.entries(files).map(([file, text]) => `mkdir -p "$(dirname ${file})" && printf %s ${Buffer.from(text).toString("base64")} | base64 -d > ${file} && git add ${file}`);
	const words = Buffer.from(message).toString("base64");
	const said = await shell([`cd ${path}`, ...writes, `printf %s ${words} | base64 -d | git commit -q -F -`, "git rev-parse HEAD"].join(" && "));
	const head = said.out.trim().split("\n").at(-1);
	if (said.code !== 0 || !SHA.test(head)) throw new Error(`the commit in ${path} failed: ${JSON.stringify(said)}`);
	return head;
}
