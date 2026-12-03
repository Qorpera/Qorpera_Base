-- @fixture 1210_code_change_record.test.sql until "-- The checks start here"

update public.qorpera_coding_executors set nas_machine_id_sha256 = repeat('5', 64) where owner = 'exec-1170';

create function pg_temp.ch_holds(p_owner text, p_machine text) returns boolean language sql as $$
	select public.qorpera_code_care_holder(pg_temp.rec_here(), p_owner, p_machine)
$$;

create function pg_temp.ch_request(p_kind text, p_input jsonb) returns uuid language sql as $$
	insert into public.qorpera_code_requests(environment_id, owner, name, profile_id, kind, input, by_kind, by_user_id)
	values (pg_temp.rec_here(), 'company', 'shop', '92400000-0000-4000-8000-000000000010', p_kind, p_input, 'member',
		'92400000-0000-4000-8000-000000000001')
	returning id
$$;

create function pg_temp.ch_claim(p_owner text, p_machine text) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.base_claims('service_role');
	set local role service_role;
	v := public.qorpera_code_requests_claim(p_owner, p_machine, 20, array['query', 'github_sync']);
	reset role;
	return v -> 'requests';
end $$;

do $$
declare v_role text; v_function text;
begin
	foreach v_role in array array['public', 'anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		foreach v_function in array array['public.qorpera_code_care_holder_owner(uuid)',
			'public.qorpera_code_care_holder(uuid,text,text)'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, v_function, 'EXECUTE'),
				v_function || ' is closed to ' || v_role);
			perform pg_temp.base_assert((select prosecdef and proconfig = array['search_path=""'] from pg_proc
				where oid = v_function::regprocedure), v_function || ' is a definer with an empty search path');
		end loop;
	end loop;
	perform pg_temp.base_assert((select attnotnull from pg_attribute
		where attrelid = 'public.qorpera_coding_executors'::regclass and attname = 'enrolled_at'), 'enrolled_at is required');
	perform pg_temp.base_assert(not exists (select 1 from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
		where ns.nspname = 'public' and p.prokind = 'f'
			and p.prosrc ~ 'qorpera_coding_executors executor\s+where executor\.environment_id = [a-z_.]+ and executor\.enabled\s*\) <> 1'),
		'no function asks for exactly one enabled executor');
end $$;

do $$ begin
	perform pg_temp.base_assert(public.qorpera_code_care_holder_owner(pg_temp.rec_here()) = 'exec-1170'
		and pg_temp.ch_holds('exec-1170', repeat('5', 64)) and not pg_temp.ch_holds('exec-1170', repeat('6', 64))
		and not pg_temp.ch_holds('exec-none', repeat('5', 64)), 'one executor holds as before');
	update public.qorpera_coding_executors set nas_machine_id_sha256 = null where owner = 'exec-1170';
	perform pg_temp.base_assert(public.qorpera_code_care_holder_owner(pg_temp.rec_here()) = 'exec-1170'
		and not pg_temp.ch_holds('exec-1170', repeat('5', 64)), 'one executor with no machine holds nothing, as before');
	update public.qorpera_coding_executors set nas_machine_id_sha256 = repeat('5', 64) where owner = 'exec-1170';
	update public.qorpera_coding_executors set enabled = false where owner = 'exec-1170';
	perform pg_temp.base_assert(public.qorpera_code_care_holder_owner(pg_temp.rec_here()) is null
		and not pg_temp.ch_holds('exec-1170', repeat('5', 64)), 'one executor switched off holds nothing');
	update public.qorpera_coding_executors set enabled = true where owner = 'exec-1170';
end $$;

do $$ begin
	insert into public.qorpera_coding_executors(environment_id, owner, enabled, harnesses, nas_machine_id_sha256)
	values (pg_temp.rec_here(), 'exec-two', true, array['codex'], repeat('6', 64));
	perform pg_temp.base_assert((select enrolled_at from public.qorpera_coding_executors where owner = 'exec-two')
		> (select enrolled_at from public.qorpera_coding_executors where owner = 'exec-1170'
			and environment_id = pg_temp.rec_here()), 'a new executor is enrolled now');
	perform pg_temp.base_assert(pg_temp.ch_holds('exec-1170', repeat('5', 64)) and not pg_temp.ch_holds('exec-two', repeat('6', 64))
		and public.qorpera_code_care_holder_owner(pg_temp.rec_here()) = 'exec-1170',
		'two enabled executors: the first enrolled holds, the second does not');
	perform pg_temp.base_assert(pg_temp.ch_holds('exec-1170', repeat('5', 64)) and not pg_temp.ch_holds('exec-two', repeat('6', 64))
		and (select count(*) from (values ('exec-1170', repeat('5', 64)), ('exec-two', repeat('6', 64))) e(o, m)
			where pg_temp.ch_holds(e.o, e.m)) = 1, 'exactly one holds, asked again');
	insert into public.qorpera_coding_executors(environment_id, owner, enabled, harnesses, nas_machine_id_sha256, enrolled_at)
	values (pg_temp.rec_here(), 'exec-early', true, array['codex'], null, '2000-01-01');
	perform pg_temp.base_assert(public.qorpera_code_care_holder_owner(pg_temp.rec_here()) = 'exec-1170',
		'an earlier executor with no machine does not take it');
	delete from public.qorpera_coding_executors where owner = 'exec-early';
	update public.qorpera_coding_executors set enabled = false where owner = 'exec-1170';
	perform pg_temp.base_assert(pg_temp.ch_holds('exec-two', repeat('6', 64)) and not pg_temp.ch_holds('exec-1170', repeat('5', 64)),
		'the holder switched off: care moves to the other');
	update public.qorpera_coding_executors set enabled = true where owner = 'exec-1170';
	perform pg_temp.base_assert(pg_temp.ch_holds('exec-1170', repeat('5', 64)) and not pg_temp.ch_holds('exec-two', repeat('6', 64)),
		'switched on again: care is back with the first');
	update public.qorpera_coding_executors set enabled = true, harnesses = array['codex', 'claude-code'],
		updated_at = clock_timestamp() where owner = 'exec-two';
	perform pg_temp.base_assert(pg_temp.ch_holds('exec-1170', repeat('5', 64)), 'a change to the second moves nothing');
end $$;

do $$
declare v_sync uuid; v_query uuid; v jsonb;
begin
	v_sync := pg_temp.ch_request('github_sync', '{"op":"pull","githubRepo":"Acme/Shop","remoteBranch":"main"}');
	v_query := pg_temp.ch_request('query', '{"op":"log","owner":"company","name":"shop"}');
	v := pg_temp.ch_claim('exec-two', repeat('6', 64));
	perform pg_temp.base_assert(v = '[]'::jsonb and (select count(*) from public.qorpera_code_requests
		where id in (v_sync, v_query) and state = 'queued' and lease_owner is null) = 2,
		'the second executor claims nothing: ' || v::text);
	v := pg_temp.ch_claim('exec-1170', repeat('5', 64));
	perform pg_temp.base_assert(jsonb_array_length(v) = 2
		and (select array_agg(item ->> 'requestId' order by item ->> 'kind') from jsonb_array_elements(v) item)
			= array[v_sync::text, v_query::text]
		and (select count(*) from public.qorpera_code_requests
			where id in (v_sync, v_query) and state = 'running' and lease_owner = 'exec-1170') = 2,
		'the holder claims the queued pull and query: ' || v::text);
end $$;
