import { parseFlagMap } from "./package-service.mjs";
import { HostedDbCluster, migrationNames } from "./test-hosted-db-cluster.mjs";

const USAGE = `Usage: node scripts/try-migration-order.mjs --first <migrations> --then <migrations>
Two comma-separated lists of migrations by name or number. A database gets every other migration, then the first list, then the second.
What comes out is compared with a database that got them all in the order of their numbers.`;
const SHAPE = `select string_agg(kind || ' ' || name || ' ' || md5(what), E'\\n' order by kind, name, md5(what)) from (
	select 'function' as kind, oid::regprocedure::text as name, pg_get_functiondef(oid) || coalesce((select string_agg(acl::text, ',' order by acl::text) from unnest(proacl) as acl), '') as what
		from pg_proc where pronamespace = 'public'::regnamespace and prokind in ('f', 'p')
	union all select 'trigger', tgrelid::regclass || '.' || tgname, pg_get_triggerdef(oid) || tgenabled::text from pg_trigger where not tgisinternal
	union all select 'constraint', conrelid::regclass || '.' || conname, pg_get_constraintdef(oid) from pg_constraint where connamespace = 'public'::regnamespace
	union all select 'index', indexrelid::regclass::text, pg_get_indexdef(indexrelid) from pg_index
		where (select relnamespace from pg_class where oid = indexrelid) = 'public'::regnamespace
	union all select 'column', attrelid::regclass || '.' || attname, format_type(atttypid, atttypmod) || attnotnull::text
			|| coalesce((select pg_get_expr(adbin, adrelid) from pg_attrdef where adrelid = attrelid and adnum = attnum), '')
		from pg_attribute join pg_class on pg_class.oid = attrelid where relnamespace = 'public'::regnamespace and relkind in ('r', 'p', 'v') and attnum > 0 and not attisdropped
	union all select 'table', oid::regclass::text, relrowsecurity::text || coalesce((select string_agg(acl::text, ',' order by acl::text) from unnest(relacl) as acl), '')
		from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p', 'v')
	union all select 'policy', polrelid::regclass || '.' || polname, polcmd::text || coalesce(pg_get_expr(polqual, polrelid), '') || coalesce(pg_get_expr(polwithcheck, polrelid), '') from pg_policy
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
	const stopped = attempt([...first, ...then]);
	if (!stopped) {
		console.log(`All of them go through: ${first.length} first, then ${then.length}.`);
		const live = shape(database);
		cluster.create("numbered_order");
		const numbered = shape("numbered_order");
		const differ = [...new Set([...live.keys(), ...numbered.keys()])].filter((key) => live.get(key) !== numbered.get(key));
		if (differ.length) {
			process.exitCode = 1;
			console.log(`But these are not what they are in the order of the numbers:\n${differ.sort().join("\n")}`);
		} else console.log(`And all ${live.size} functions, tables and rules are what they are in the order of the numbers.`);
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
