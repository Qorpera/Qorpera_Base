import { readFileSync } from "node:fs";
import { parseFlagMap } from "./package-service.mjs";
import { HostedDbCluster, migrationNames } from "./test-hosted-db-cluster.mjs";

const USAGE = `Usage: node scripts/try-migration-order.mjs --first <migrations> --then <migrations>
Two comma-separated lists of migrations by name or number. A database gets every other migration, then the first list, then the second.
What comes out is compared with a database that got them all in the order of their numbers.`;
const SHAPE = `with ours as (
	select oid, nspname from pg_namespace where nspname !~ '^pg_' and nspname not in ('information_schema', 'extensions')
), relation as (
	select class.* from pg_class as class join ours on ours.oid = class.relnamespace
), granted as (
	select holder, string_agg(acl, ',' order by acl) as rights from (
		select 'f' || oid as holder, unnest(proacl)::text as acl from pg_proc
		union all select 'r' || oid, unnest(relacl)::text from pg_class
		union all select 'c' || attrelid || '.' || attnum, unnest(attacl)::text from pg_attribute
	) as each_right group by holder
)
select string_agg(kind || ' ' || name || ' ' || md5(what), E'\\n' order by kind, name, md5(what)) from (
	select 'function' as kind, func.oid::regprocedure::text as name,
			concat_ws('|', pg_get_functiondef(func.oid), func.proowner::regrole, rights) as what
		from pg_proc as func join ours on ours.oid = func.pronamespace left join granted on holder = 'f' || func.oid where prokind in ('f', 'p')
	union all select 'relation', relation.oid::regclass::text,
			concat_ws('|', relkind, relowner::regrole, relrowsecurity, relforcerowsecurity, reloptions::text, rights,
				case when relkind in ('v', 'm') then pg_get_viewdef(relation.oid) end)
		from relation left join granted on holder = 'r' || relation.oid
	union all select 'column', attrelid::regclass || '.' || attname,
			concat_ws('|', format_type(atttypid, atttypmod), attnotnull, attgenerated, attidentity, pg_get_expr(adbin, adrelid), rights)
		from pg_attribute join relation on relation.oid = attrelid and relkind in ('r', 'p', 'v', 'm', 'c')
			left join pg_attrdef on adrelid = attrelid and adnum = attnum left join granted on holder = 'c' || attrelid || '.' || attnum
		where attnum > 0 and not attisdropped
	union all select 'index', indexrelid::regclass::text, pg_get_indexdef(indexrelid) from pg_index join relation on relation.oid = indexrelid
	union all select 'sequence', seqrelid::regclass::text, concat_ws('|', seqtypid::regtype, seqstart, seqincrement, seqmax, seqmin, seqcache, seqcycle)
		from pg_sequence join relation on relation.oid = seqrelid
	union all select 'constraint', concat_ws('.', nullif(conrelid, 0)::regclass, nullif(contypid, 0)::regtype, conname), concat_ws('|', pg_get_constraintdef(pg_constraint.oid), convalidated)
		from pg_constraint join ours on ours.oid = connamespace
	union all select 'trigger', tgrelid::regclass || '.' || tgname, concat_ws('|', pg_get_triggerdef(pg_trigger.oid), tgenabled)
		from pg_trigger join relation on relation.oid = tgrelid where not tgisinternal
	union all select 'policy', polrelid::regclass || '.' || polname,
			concat_ws('|', polcmd, polpermissive, polroles::regrole[]::text, 'using ' || pg_get_expr(polqual, polrelid), 'check ' || pg_get_expr(polwithcheck, polrelid))
		from pg_policy join relation on relation.oid = polrelid
	union all select 'type', type.oid::regtype::text, concat_ws('|', typtype, typnotnull, typdefault, format_type(nullif(typbasetype, 0), typtypmod),
			(select string_agg(enumlabel, ',' order by enumsortorder) from pg_enum where enumtypid = type.oid))
		from pg_type as type join ours on ours.oid = typnamespace where typtype in ('e', 'd')
	union all select 'published', pubname || ' ' || schemaname || '.' || tablename, concat_ws('|', attnames::text, rowfilter) from pg_publication_tables
) as shape`;

const options = parseFlagMap(process.argv.slice(2), { allowed: ["--first", "--then"], usage: USAGE });
const names = migrationNames();
function listed(flag) {
	const words = (options.get(flag) ?? "").split(",").filter(Boolean);
	if (!words.length) throw new Error(USAGE);
	return words.map((word) => {
		const found = names.filter((name) => name === word || name === `${word}.sql` || name.startsWith(`${word}_`));
		if (found.length !== 1) throw new Error(`${found.length ? "More than one migration" : "No migration"} is called ${word}`);
		return found[0];
	});
}
const first = listed("--first");
const then = listed("--then");
const both = first.filter((name) => then.includes(name));
if (both.length) throw new Error(`In both lists: ${both.join(", ")}`);
const skip = [...first, ...then];
const oldest = [...skip].sort()[0];
const before = names.filter((name) => name > oldest && !skip.includes(name));
if (before.length) console.log(`In the database before both lists, though newer than ${oldest}: ${before.join(", ")}`);
const database = "migration_order";
const errorOf = (error) => String(error.message).match(/(?:\d+_\w+\.sql:\d+: )?ERROR: {2}.*/)?.[0] ?? String(error.message);

const NOTHING_IS_GONE = readFileSync(new URL("../supabase/tests/1562_nothing_calls_what_is_gone.test.sql", import.meta.url), "utf8");

let cluster;
try {
	({ cluster } = await HostedDbCluster.startBuilt({ snapshotBefore: [oldest], progress: false }));
} catch (error) {
	console.error(`The order of the numbers itself does not go through: ${errorOf(error)}`);
	process.exit(1);
}

function shape(of) {
	const rows = cluster.psql(of, SHAPE, ["-qAt"]).split("\n").filter(Boolean);
	return new Map(rows.map((row) => [row.slice(0, row.lastIndexOf(" ")), row]));
}

function callsWhatIsGone(when) {
	try {
		cluster.psql(database, NOTHING_IS_GONE);
	} catch (error) {
		process.exitCode = 1;
		console.log(`${when}: ${errorOf(error)}`);
	}
}

function attempt(order) {
	cluster.create(database, { skip });
	for (const name of order) {
		try {
			cluster.migrate(database, [name]);
		} catch (error) {
			return { name, said: errorOf(error) };
		}
	}
	return null;
}

try {
	if (!attempt(first)) callsWhatIsGone("After the first list");
	const stopped = attempt([...first, ...then]);
	if (!stopped) {
		console.log(`All of them go through: ${first.length} first, then ${then.length}.`);
		callsWhatIsGone("After both lists");
		const live = shape(database);
		cluster.create("numbered_order");
		const numbered = shape("numbered_order");
		const differ = [...new Set([...live.keys(), ...numbered.keys()])].filter((key) => live.get(key) !== numbered.get(key));
		if (differ.length) {
			process.exitCode = 1;
			console.log(`But these are not what they are in the order of the numbers:\n${differ.sort().join("\n")}`);
		} else console.log(`And all ${live.size} things compared are what they are in the order of the numbers.`);
	} else {
		process.exitCode = 1;
		console.log(`${stopped.name} stops: ${stopped.said}`);
		if (then.includes(stopped.name)) {
			const upTo = then.slice(0, then.indexOf(stopped.name) + 1);
			if (attempt(upTo)) console.log("It stops without the first list, too.");
			else {
				const causes = first.filter((name) => attempt([name, ...upTo]));
				console.log(
					causes.length
						? `It stops after each of these alone: ${causes.join(", ")}`
						: "It stops only after several of the first list together.",
				);
			}
		}
	}
} finally {
	cluster.stop();
}
