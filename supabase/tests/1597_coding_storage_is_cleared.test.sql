begin;

insert into auth.users(id, email) values ('15970000-0000-4000-8000-000000000001', 'owner-1597@example.test');
insert into public.qorpera_profiles(id, name, created_by_user_id) values
	('15970000-0000-4000-8000-000000000010', 'Storage 1597', '15970000-0000-4000-8000-000000000001');
insert into public.qorpera_company_environments(id, profile_id, name, contract_version, created_by_user_id) values
	('15970000-0000-4000-8000-000000000020', '15970000-0000-4000-8000-000000000010', 'Production', 1, '15970000-0000-4000-8000-000000000001');

create function pg_temp.ok(p_ok boolean, p_message text) returns void language plpgsql as $$
begin
	if p_ok is distinct from true then raise exception 'Test 1597 failed: %', p_message; end if;
end $$;
create function pg_temp.w(p_n integer) returns text language sql immutable as $$ select '15970000-0000-4000-8000-000000000' || (200 + p_n) $$;
create function pg_temp.session(p_n integer, p_archived interval, p_phase text default 'completed') returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	insert into public.qorpera_runtime_workers(id, profile_id, environment_id, staff_agent_id, todo_id, worker_key, species, title, access,
		revival, dispatch, requested_by_user_id, steering_run_id, owner_user_id, owner_sponsor_binding_id, owner_sponsor_version)
	values (pg_temp.w(p_n)::uuid, '15970000-0000-4000-8000-000000000010', '15970000-0000-4000-8000-000000000020', '15970000-0000-4000-8000-000000000030',
		extensions.gen_random_uuid(), 'w-' || p_n, 'coding', 'Code', 'read', 'each', '{}', '15970000-0000-4000-8000-000000000001',
		extensions.gen_random_uuid(), '15970000-0000-4000-8000-000000000001', extensions.gen_random_uuid(), 1);
	insert into public.qorpera_coding_sessions(worker_id, profile_id, environment_id, harness, repository, branch, phase, archived_at, archived_by, updated_at)
	values (pg_temp.w(p_n)::uuid, '15970000-0000-4000-8000-000000000010', '15970000-0000-4000-8000-000000000020', 'codex',
		'{"host":"qorpera","owner":"company","name":"desk","baseBranch":"main"}', 'qorpera/coding/' || p_n, p_phase, clock_timestamp() - p_archived, case when p_archived is not null then 'member' end, clock_timestamp());
	set local session_replication_role = origin;
end $$;
create function pg_temp.item(p_worker text, p_company text default '15970000-0000-4000-8000-000000000010',
	p_environment text default '15970000-0000-4000-8000-000000000020') returns jsonb language sql immutable as $$
	select jsonb_build_object('companyId', p_company, 'environmentId', p_environment, 'workerId', p_worker) $$;
create function pg_temp.settled(p_sessions jsonb, p_owner text default 'exec-1597', p_root text default '/nas/coding', p_machine text default repeat('a', 64))
returns text language sql as $$
	select coalesce(string_agg(right(item.value ->> 'workerId', 3) || ' ' || (item.value ->> 'settled'), ', ' order by item.place), 'none')
	from jsonb_array_elements(public.qorpera_coding_storage_settled(p_owner, p_machine, p_root, p_sessions)) with ordinality as item(value, place) $$;
create function pg_temp.mark(p_current integer, p_next integer, p_owner text default 'exec-1597', p_root text default '/nas/coding') returns text language sql as $$
	select public.qorpera_coding_storage_mark(p_owner, repeat('a', 64), p_root, ('15970000-0000-4000-8000-00000000a00' || p_current)::uuid, ('15970000-0000-4000-8000-00000000a00' || p_next)::uuid) $$;
create function pg_temp.an_hour_later() returns void language sql as $$
	update public.qorpera_coding_storage_marks set marked_at = marked_at - interval '1 hour' $$;
create function pg_temp.refused(p_call text) returns text language plpgsql as $$
begin
	execute p_call;
	return 'not refused';
exception when others then return sqlstate;
end $$;

do $$
declare v_all jsonb; v_gone constant text := '15970000-0000-4000-8000-00000000';
begin
	set local session_replication_role = replica;
	insert into public.qorpera_coding_executors(environment_id, owner, enabled, harnesses, nas_machine_id_sha256, nas_policy)
	values ('15970000-0000-4000-8000-000000000020', 'exec-1597', true, array['codex'], repeat('a', 64), '{"rootPath":"/nas/coding"}');
	set local session_replication_role = origin;
	perform pg_temp.session(1, interval '31 days'); perform pg_temp.session(2, interval '29 days'); perform pg_temp.session(3, null);
	perform pg_temp.session(4, interval '31 days', 'publishing'); perform pg_temp.session(5, interval '31 days'); perform pg_temp.session(6, interval '31 days');
	set local session_replication_role = replica;
	update public.qorpera_coding_sessions set lease_owner = 'exec-1597', lease_token = extensions.gen_random_uuid(), lease_until = clock_timestamp() + interval '1 minute' where worker_id = pg_temp.w(5)::uuid;
	update public.qorpera_coding_sessions set attached_machine_id = extensions.gen_random_uuid(), attachment_token = extensions.gen_random_uuid(), attachment_turn = 1,
		attached_at = clock_timestamp(), attachment_until = clock_timestamp() + interval '5 minutes' where worker_id = pg_temp.w(6)::uuid;
	set local session_replication_role = origin;

	perform pg_temp.ok(pg_temp.refused(format('select public.qorpera_coding_storage_settled(%L, %L, %L, %L)', 'exec-1597', repeat('a', 64), '/nas/coding',
		jsonb_build_array(pg_temp.item(pg_temp.w(1))))) = '42501', 'only the service asks');
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	perform pg_temp.ok(not has_function_privilege('authenticated', 'public.qorpera_coding_storage_settled(text,text,text,jsonb)', 'execute')
		and not has_function_privilege('anon', 'public.qorpera_coding_storage_settled(text,text,text,jsonb)', 'execute'), 'no person has the call');

	select jsonb_agg(pg_temp.item(pg_temp.w(n)) order by n) into v_all from generate_series(1, 6) as n;
	perform pg_temp.ok(pg_temp.settled(v_all) = '201 session', 'of a living company only what was archived 30 days ago and runs nothing: ' || pg_temp.settled(v_all));

	perform pg_temp.ok(pg_temp.settled(jsonb_build_array(pg_temp.item(v_gone || '0901', v_gone || '0902', v_gone || '0903'))) = '901 company', 'nothing of the company is left');
	perform pg_temp.ok(pg_temp.settled(jsonb_build_array(
		pg_temp.item(v_gone || '0901', p_environment => v_gone || '0903'),
		pg_temp.item(v_gone || '0901', p_company => v_gone || '0902'),
		pg_temp.item(pg_temp.w(1), v_gone || '0902', v_gone || '0903'),
		pg_temp.item(pg_temp.w(1), p_company => v_gone || '0902'))) = 'none', 'if one of its ids is still known, or they do not belong together, it stays');

	perform pg_temp.ok(pg_temp.refused(format('select pg_temp.settled(%L, p_root => %L)', v_all, '/nas/other')) = '42501'
		and pg_temp.refused(format('select pg_temp.settled(%L, p_owner => %L)', v_all, 'exec-other')) = '42501'
		and pg_temp.refused(format('select pg_temp.settled(%L, p_machine => %L)', v_all, repeat('b', 64))) = '42501',
		'a database whose executor does not work on this storage says nothing of it');
	perform pg_temp.ok(pg_temp.mark(null, null) = 'none' and not exists (select 1 from public.qorpera_coding_storage_marks), 'a count writes no mark');
	perform pg_temp.ok(pg_temp.mark(7, 8) = 'different' and not exists (select 1 from public.qorpera_coding_storage_marks), 'a storage that carries a mark is not taken by a database that knows none');
	perform pg_temp.ok(pg_temp.mark(null, 1) = 'first', 'the first pass gives both the mark');
	perform pg_temp.ok(pg_temp.mark(null, 2) = 'busy', 'while it may still be writing it, another waits');
	perform pg_temp.an_hour_later();
	perform pg_temp.ok(pg_temp.mark(null, 2) = 'first', 'a first pass that ended before it wrote it begins again');
	create temporary table copied as select * from public.qorpera_coding_storage_marks;
	perform pg_temp.ok(pg_temp.mark(2, null) = 'same' and pg_temp.mark(2, 3) = 'same' and pg_temp.mark(3, 4) = 'same', 'every pass takes it on, and a count does not');
	perform pg_temp.ok(pg_temp.mark(3, 5) = 'busy' and pg_temp.mark(2, 5) = 'different' and pg_temp.mark(4, null) = 'same', 'one step behind another may still be writing, two steps behind is not known, and neither changes it');
	perform pg_temp.an_hour_later();
	perform pg_temp.ok(pg_temp.mark(3, 5) = 'behind' and pg_temp.mark(5, null) = 'same', 'a pass that ended between the two is told, and the mark goes on');
	perform pg_temp.ok(pg_temp.mark(null, 6) = 'different', 'a storage that lost its mark is not taken again');
	perform pg_temp.ok(pg_temp.refused('select pg_temp.mark(5, 6, p_root => ''/nas/other'')') = '42501' and pg_temp.refused('select pg_temp.mark(5, 6, p_owner => ''exec-other'')') = '42501', 'only for the storage its executor works on');
	perform pg_temp.ok(not has_function_privilege('authenticated', 'public.qorpera_coding_storage_mark(text,text,text,uuid,uuid)', 'execute')
		and not has_table_privilege('service_role', 'public.qorpera_coding_storage_marks', 'select,insert,update,delete'), 'nobody reads or writes the marks beside it');
	delete from public.qorpera_coding_storage_marks;
	insert into public.qorpera_coding_storage_marks select * from copied;
	perform pg_temp.an_hour_later();
	perform pg_temp.ok(pg_temp.mark(5, null) = 'different' and pg_temp.mark(5, 6) = 'different' and pg_temp.mark(5, 6) = 'different'
		and (select mark from public.qorpera_coding_storage_marks) = (select mark from copied), 'a copy of this database, made before the last passes, does not know it and cannot take it');
	perform set_config('request.jwt.claims', '{}', true);
	perform pg_temp.ok(pg_temp.refused('select pg_temp.mark(5, 6)') = '42501', 'only the service asks for the mark');
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	perform pg_temp.ok(pg_temp.refused(format('select pg_temp.settled(%L)', '[]')) = '22023' and pg_temp.refused(format('select pg_temp.settled(%L)', '{}')) = '22023'
		and pg_temp.refused(format('select pg_temp.settled(%L)', jsonb_build_array(pg_temp.item('../control')))) = '22023'
		and pg_temp.refused(format('select pg_temp.settled(%L)', (select jsonb_agg(pg_temp.item(pg_temp.w(1))) from generate_series(1, 201)))) = '22023', 'what is asked has a form and a bound');
end $$;

rollback;
