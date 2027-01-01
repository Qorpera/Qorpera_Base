-- @fixture 1502_work_over_all_plans_played.test.sql until "savepoint ap_tools;"

do $$
declare v_finishes text[]; v_wakes text[];
begin
	select array_agg(proc.proname) into v_finishes from pg_catalog.pg_proc as proc
	where proc.pronamespace = 'public'::regnamespace and proc.prosrc ~ '(update|insert into) public\.qorpera_runner_assignments[^;]*finished_at';
	perform pg_temp.base_assert(v_finishes = array['qorpera_runner_execution_status_event'],
		'an attempt ends in one place, together with its wake: ' || v_finishes::text);
	perform pg_temp.base_assert((select (regexp_match(proc.prosrc, 'update public\.qorpera_wake_occurrences[^;]*finished_at = ([a-z_.]+\(\))\s+where run_id = new\.run_id'))[1]
			= (regexp_match(proc.prosrc, 'update public\.qorpera_runner_assignments[^;]*finished_at = ([a-z_.]+\(\))'))[1]
		from pg_catalog.pg_proc as proc where proc.proname = 'qorpera_runner_execution_status_event'), 'and at the same time');
	select array_agg(distinct proc.proname::text order by proc.proname::text) into v_wakes from pg_catalog.pg_proc as proc
	cross join lateral regexp_matches(proc.prosrc, 'update public\.qorpera_wake_occurrences[^;]*;', 'g') as change(said)
	where proc.pronamespace = 'public'::regnamespace and change.said[1] ~ 'finished_at = (?!null)' and change.said[1] !~ 'status = ''queued''';
	perform pg_temp.base_assert(v_wakes = array['qorpera_folder_materialize_company', 'qorpera_runner_execution_status_event',
		'qorpera_runner_proposal_wake_status', 'qorpera_terminalize_runner_attempt', 'qorpera_terminalize_runner_attempt_before_native_start'],
		'a wake with a run ends with its attempt, and only a proposal or an open outcome moves that later: ' || v_wakes::text);
	perform pg_temp.base_assert((select proc.prosrc ~ 'v_locked_wakes := array\(select wake\.id [^;]* and wake\.status = ''queued'' '
			and proc.prosrc ~ 'for v_wake in select \* from public\.qorpera_wake_occurrences where id = any\(v_locked_wakes\)'
		from pg_catalog.pg_proc as proc where proc.proname = 'qorpera_folder_materialize_company'), 'the first of them ends only wakes that have no run yet');
end $$;

create function pg_temp.pw_before(p_login_id uuid, p_from timestamptz, p_to timestamptz)
returns table (profile_id uuid, model text, started_at timestamptz, ended_at timestamptz) language sql stable as $$
	with recursive logins as (
		select p_login_id as id
		union
		select earlier.id from logins join public.qorpera_claude_logins as earlier on earlier.replaced_by = logins.id
	), connections as (
		select link.connection_id from public.qorpera_claude_login_links as link join logins on logins.id = link.login_id
		union
		select version.connection_id from public.qorpera_model_login_links as link
		join public.qorpera_provider_connection_versions as version on version.credential_capsule_id = link.credential_capsule_id
		where link.login_id = p_login_id
	), runs as (
		select run.id, run.profile_id, public.qorpera_claude_model_now(coalesce(run.claude_model, run.model_id)) as model
		from connections
		join public.qorpera_execution_sponsor_reservations as reservation
			on reservation.provider_connection_id = connections.connection_id
		join public.qorpera_execution_runs as run on run.id = reservation.run_id
		where reservation.created_at < p_to and (reservation.status = 'reserved' or reservation.settled_at > p_from)
			and not exists (select 1 from public.qorpera_wake_occurrences as wake
				join public.qorpera_runtime_workers as worker on worker.id = wake.source_id
				where wake.run_id = run.id and wake.source_kind = 'worker-dispatch' and worker.harness = 'claude-code'
					and worker.claude_login_id is not null)
		union all
		select wake.run_id, worker.profile_id, public.qorpera_claude_model_now(worker.claude_model)
		from logins join public.qorpera_runtime_workers as worker on worker.claude_login_id = logins.id
		join public.qorpera_wake_occurrences as wake on wake.source_id = worker.id and wake.source_kind = 'worker-dispatch'
		where worker.harness = 'claude-code' and wake.run_id is not null
	)
	select runs.profile_id, runs.model, greatest(attempt.accepted_at, p_from), least(coalesce(attempt.finished_at, p_to), p_to)
	from runs join public.qorpera_runner_assignments as attempt on attempt.run_id = runs.id
	where attempt.accepted_at < p_to and coalesce(attempt.finished_at, p_to) > p_from
$$;
create function pg_temp.pw_id(p_kind text, p_n integer) returns uuid language sql immutable as $$
	select md5('1535 ' || p_kind || ' ' || p_n)::uuid
$$;
create function pg_temp.pw_any(p_n integer) returns integer language sql volatile as $$ select 1 + floor(random() * p_n)::integer $$;
create function pg_temp.pw_start() returns timestamptz language sql stable as $$ select pg_temp.cis('from')::timestamptz - interval '200 days' $$;

create temporary table pw_runs(n integer primary key, company integer, connection integer, worker integer, woken boolean, made_at timestamptz,
	ended_at timestamptz, settled boolean, model text);
create temporary table pw_attempts(run integer, n integer, accepted_at timestamptz, finished_at timestamptz);
create function pg_temp.pw_add(p_first integer, p_last integer, p_at timestamptz, p_over interval, p_all_ended boolean) returns void language plpgsql as $$
begin
	insert into pw_runs select n, pg_temp.pw_any(4), pg_temp.pw_any(9), case when random() < 0.5 then pg_temp.pw_any(40) end, random() < 0.8,
		p_at + random() * p_over, null, p_all_ended or random() < 0.9, (array['claude-opus-5-5', 'claude-opus-5-6', 'claude-fable-5-2', null])[pg_temp.pw_any(4)]
	from generate_series(p_first, p_last) as n;
	insert into pw_attempts select run.n, k, case when random() < 0.9 then run.made_at + (k - random()) * interval '5 hours' end, null
	from pw_runs as run cross join lateral generate_series(1, run.n % 4) as k where run.n between p_first and p_last;
	update pw_attempts set finished_at = accepted_at + random() * interval '5 hours' where run between p_first and p_last and accepted_at is not null
		and (p_all_ended or random() < 0.9 or n < (select max(last.n) from pw_attempts as last where last.run = pw_attempts.run));
	update pw_runs as run set ended_at = (select coalesce(max(attempt.finished_at), run.made_at) + case when random() < 0.3 then random() * interval '3 days' else '0' end
		from pw_attempts as attempt where attempt.run = run.n) where run.n between p_first and p_last
		and not exists (select 1 from pw_attempts as attempt where attempt.run = run.n and attempt.accepted_at is not null and attempt.finished_at is null);
	update pw_runs set company = 1 + worker % 4 where worker is not null and n between p_first and p_last;
	insert into public.qorpera_execution_runs select (jsonb_populate_record(one, jsonb_build_object('id', pg_temp.pw_id('run', run.n), 'source_id', pg_temp.pw_id('run', run.n),
		'job_id', pg_temp.pw_id('job', run.n), 'profile_id', pg_temp.pw_id('company', run.company), 'claude_model', run.model, 'claude_effort', case when run.model is not null then 'high' end,
		'created_at', run.made_at))).* from pw_runs as run, public.qorpera_execution_runs as one where one.id = pg_temp.cis('pattern')::uuid and run.n between p_first and p_last;
	insert into public.qorpera_execution_sponsor_reservations select (jsonb_populate_record(one, jsonb_build_object('run_id', pg_temp.pw_id('run', run.n),
		'job_id', pg_temp.pw_id('job', run.n), 'provider_connection_id', pg_temp.pw_id('connection', run.connection), 'created_at', run.made_at,
		'status', case when run.settled then 'settled' else 'reserved' end, 'actual_microusd', case when run.settled then 0 end,
		'settled_at', case when run.settled then run.made_at + random() * interval '2 days' end))).*
	from pw_runs as run, public.qorpera_execution_sponsor_reservations as one where one.run_id = pg_temp.cis('pattern')::uuid and run.n between p_first and p_last;
	insert into public.qorpera_runner_assignments select (jsonb_populate_record(one, jsonb_build_object('id', pg_temp.pw_id('attempt ' || attempt.n, attempt.run),
		'claim_id', pg_temp.pw_id('attempt ' || attempt.n, attempt.run), 'job_id', pg_temp.pw_id('job', attempt.run), 'run_id', pg_temp.pw_id('run', attempt.run),
		'accepted_at', attempt.accepted_at, 'finished_at', attempt.finished_at,
		'status', case when attempt.accepted_at is null then 'expired' when attempt.finished_at is null then 'accepted' else 'completed' end))).*
	from pw_attempts as attempt, public.qorpera_runner_assignments as one where one.run_id = pg_temp.cis('pattern')::uuid and attempt.run between p_first and p_last;
	insert into public.qorpera_wake_occurrences select (jsonb_populate_record(one, jsonb_build_object('id', pg_temp.pw_id('wake', run.n), 'run_id', pg_temp.pw_id('run', run.n),
		'profile_id', pg_temp.pw_id('company', run.company), 'routine_id', null, 'occurrence_key', 'pw-' || run.n, 'created_at', run.made_at,
		'source_kind', case when run.worker is null then 'schedule' else 'worker-dispatch' end, 'source_id', pg_temp.pw_id('worker', coalesce(run.worker, pg_temp.pw_any(40))),
		'status', case when run.ended_at is null then 'materialized' else 'completed' end, 'finished_at', run.ended_at))).*
	from pw_runs as run, public.qorpera_wake_occurrences as one where one.id = (select id from public.qorpera_wake_occurrences where run_id is not null limit 1)
		and run.n between p_first and p_last and run.woken;
end $$;

set local session_replication_role = replica;
select setseed(0.1535) \g /dev/null
insert into public.qorpera_claude_logins select (jsonb_populate_record(one, jsonb_build_object('id', pg_temp.pw_id('login', n), 'in_use', false,
	'sign_in_session_id', pg_temp.pw_id('session', n), 'replaced_by', case when n < 6 and n <> 3 then pg_temp.pw_id('login', n + pg_temp.pw_any(6 - n)) end))).*
from public.qorpera_claude_logins as one, generate_series(1, 6) as n where one.id = pg_temp.cis('two')::uuid;
insert into public.qorpera_claude_login_links select (jsonb_populate_record(one, jsonb_build_object('credential_capsule_id', pg_temp.pw_id('capsule', n),
	'connection_id', pg_temp.pw_id('connection', n), 'login_id', pg_temp.pw_id('login', n), 'profile_id', pg_temp.pw_id('company', 1 + n % 4)))).*
from public.qorpera_claude_login_links as one, generate_series(1, 6) as n where one.login_id = pg_temp.cis('login')::uuid and one.profile_id = pg_temp.clp_company();
insert into public.qorpera_model_login_links(profile_id, login_id, credential_capsule_id, compute_identity_id, owner_user_id)
select pg_temp.pw_id('company', n), pg_temp.pw_id('chatgpt', 1), pg_temp.pw_id('capsule', 6 + n), pg_temp.pw_id('identity', n), pg_temp.cis_dana() from generate_series(1, 2) as n;
insert into public.qorpera_provider_connection_versions select (jsonb_populate_record(one, jsonb_build_object('connection_id', pg_temp.pw_id('connection', 6 + n),
	'version', v, 'credential_capsule_id', pg_temp.pw_id('capsule', 6 + n)))).*
from generate_series(1, 2) as n, generate_series(1, 2) as v, public.qorpera_provider_connection_versions as one
where (one.connection_id, one.version) = (select link.connection_id, 1 from public.qorpera_claude_login_links as link
	where link.login_id = pg_temp.cis('login')::uuid and link.profile_id = pg_temp.clp_company());
insert into public.qorpera_runtime_workers(id, profile_id, environment_id, staff_agent_id, worker_key, title, access, revival, dispatch, state, result,
	requested_by_user_id, todo_id, steering_run_id, harness, claude_login_id, claude_model, claude_effort)
select pg_temp.pw_id('worker', n), pg_temp.pw_id('company', 1 + n % 4), pg_temp.pw_id('company', 1 + n % 4), pg_temp.pw_id('agent', n), 'pw' || n, 'Work', 'write', 'each',
	'{}', 'succeeded', '{}', pg_temp.cis_dana(), pg_temp.pw_id('todo', n), pg_temp.pw_id('run', n), case when n % 5 > 0 then 'claude-code' end,
	case when n % 5 > 1 then pg_temp.pw_id('login', pg_temp.pw_any(6)) end, case when n % 5 > 0 and n % 3 > 0 then 'claude-opus-5-5' end, case when n % 5 > 0 and n % 3 > 0 then 'high' end
from generate_series(1, 40) as n;
select pg_temp.base_assert((select count(*) from public.qorpera_claude_login_links where login_id in (select pg_temp.pw_id('login', n) from generate_series(1, 6) as n)) = 6
	and (select count(*) from public.qorpera_provider_connection_versions where connection_id in (pg_temp.pw_id('connection', 7), pg_temp.pw_id('connection', 8))) = 4
	and (select count(*) from public.qorpera_claude_logins where replaced_by in (select pg_temp.pw_id('login', n) from generate_series(1, 6) as n)) = 4, 'the logins are there');
select pg_temp.pw_add(1, 1200, pg_temp.pw_start(), '40 days', false) \g /dev/null
set local session_replication_role = origin;

do $$
declare v_login uuid; v_from timestamptz; v_to timestamptz; v_differ integer; v_rows integer; v_all integer := 0; v_empty integer := 0; v_known integer;
begin
	for v_login in select pg_temp.pw_id('login', n) from generate_series(1, 7) as n union all select pg_temp.pw_id('chatgpt', 1) loop
		v_known := v_all;
		for i in 1 .. 25 loop
			v_from := pg_temp.pw_start() + (random() * 50 - 5) * interval '1 day';
			v_to := v_from + (random() * 20 - 1) * interval '1 day';
			with before as materialized (select * from pg_temp.pw_before(v_login, v_from, v_to)),
				now as materialized (select * from public.qorpera_plan_work(v_login, v_from, v_to))
			select (select count(*) from before), (select count(*) from ((table now except all table before) union all (table before except all table now)) as other)
			into v_rows, v_differ;
			perform pg_temp.base_assert(v_differ = 0, format('login %s from %s to %s: %s of %s rows differ', v_login, v_from, v_to, v_differ, v_rows));
			v_all := v_all + v_rows;
			v_empty := v_empty + (v_rows = 0)::integer;
		end loop;
		perform pg_temp.base_assert((v_all > v_known) = (v_login <> pg_temp.pw_id('login', 7)), 'work to compare on each login but the unknown one');
	end loop;
	perform pg_temp.base_assert(v_all > 5000 and v_empty > 20, format('%s rows compared, %s windows without work', v_all, v_empty));
end $$;

create function pg_temp.pw_read() returns bigint language sql volatile as $$
	select sum(coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::bigint from pg_catalog.pg_stat_xact_all_tables where schemaname = 'public'
$$;
create function pg_temp.pw_reads(out statistics text, out answers integer, out rows_read bigint) returns setof record language plpgsql as $$
declare v_tables constant text[] := array['qorpera_execution_runs', 'qorpera_runner_assignments', 'qorpera_execution_sponsor_reservations',
		'qorpera_wake_occurrences', 'qorpera_runtime_workers']; v_before bigint;
begin
	foreach statistics in array array['right', 'none', 'of an empty table'] loop
		analyze public.qorpera_execution_runs, public.qorpera_runner_assignments, public.qorpera_execution_sponsor_reservations,
			public.qorpera_wake_occurrences, public.qorpera_runtime_workers;
		if statistics <> 'right' then
			delete from pg_catalog.pg_statistic where starelid in (select oid from pg_catalog.pg_class
				where relnamespace = 'public'::regnamespace and relname = any (v_tables));
			update pg_catalog.pg_class set relpages = case statistics when 'none' then 0 else 30 end, reltuples = case statistics when 'none' then -1 else 0 end
			where relnamespace = 'public'::regnamespace and relname = any (v_tables);
		end if;
		v_before := pg_temp.pw_read();
		select count(*) into answers from public.qorpera_plan_work(pg_temp.pw_id('login', 6), pg_temp.pw_start() + interval '20 days', pg_temp.pw_start() + interval '34 days');
		rows_read := pg_temp.pw_read() - v_before;
		return next;
	end loop;
end $$;
set local statement_timeout = '60s';
create temporary table pw_few as select * from pg_temp.pw_reads();
set local session_replication_role = replica;
select pg_temp.pw_add(1201, 6200, pg_temp.pw_start() - interval '400 days', '300 days', true) \g /dev/null
set local session_replication_role = origin;
create temporary table pw_many as select * from pg_temp.pw_reads();
select pg_temp.base_assert((select count(*) = 3 and bool_and(few.answers > 100 and many.answers = few.answers and few.rows_read between few.answers and 12 * few.answers
		and many.rows_read <= 1.05 * few.rows_read) from pw_few as few join pw_many as many using (statistics)),
	'5000 older runs cost nothing: ' || (select string_agg(format('statistics %s: %s rows read for %s of work, and %s after them', few.statistics, few.rows_read, few.answers, many.rows_read), '; ')
		from pw_few as few join pw_many as many using (statistics)));

rollback;
