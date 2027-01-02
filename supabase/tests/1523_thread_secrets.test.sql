-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"

create function pg_temp.ts_secret(p_n text, p_owner uuid, p_name text, p_repositories text[] default '{}') returns void language plpgsql as $$
declare v_secret constant uuid := ('15230000-0000-4000-8000-0000000000' || p_n)::uuid; v_repository text;
	v_authority constant uuid := (select id from public.qorpera_cloud_secret_broker_authorities where profile_id = pg_temp.clp_company());
begin
	set local session_replication_role = replica;
	insert into public.qorpera_cloud_secrets(id, profile_id, environment_id, broker_authority_id, owner_kind, owner_user_id, connector_id, secret_name, purpose,
		current_version, created_by_user_id)
	values (v_secret, pg_temp.clp_company(), pg_temp.cwf_environment(), v_authority, case when p_owner is null then 'company' else 'member' end, p_owner, 'environment',
		p_name, 'Secret ' || p_n, 1, coalesce(p_owner, pg_temp.cis_dana()));
	insert into public.qorpera_cloud_secret_versions(secret_id, version, broker_authority_id, key_id, encrypted_envelope, envelope_sha256, created_by_user_id)
	values (v_secret, 1, v_authority, 'kek-1481', convert_to('sealed ' || p_n, 'UTF8'), encode(extensions.digest(convert_to('sealed ' || p_n, 'UTF8'), 'sha256'), 'hex'),
		coalesce(p_owner, pg_temp.cis_dana()));
	foreach v_repository in array p_repositories loop
		insert into public.qorpera_coding_environment_grants(profile_id, environment_id, secret_id, repository, issued_by_user_id)
		select pg_temp.clp_company(), pg_temp.cwf_environment(), v_secret, v_repository, member.user_id from public.qorpera_profile_members as member
		where member.profile_id = pg_temp.clp_company() and member.role = 'owner';
	end loop;
	set local session_replication_role = origin;
end $$;
create function pg_temp.ts_gets(p_worker uuid, p_repository text default null, p_capability text default repeat('7', 64), p_authority uuid default null)
returns text language plpgsql as $$
declare v_self constant text := session_user; v_answer jsonb; v_said text;
	v_authority constant uuid := coalesce(p_authority, (select id from public.qorpera_cloud_secret_broker_authorities where profile_id = pg_temp.clp_company()));
	v_lease constant uuid := (select lease_token from public.qorpera_coding_sessions where worker_id = p_worker);
begin
	perform set_config('session_authorization', 'qorpera_secret_broker', true);
	begin
		v_answer := public.qorpera_authorize_coding_environment(v_authority, p_capability, p_worker, v_lease, 'exec-1461', p_repository);
		v_said := lower((v_answer #>> '{repository,owner}') || '/' || (v_answer #>> '{repository,name}')) || ': ' || coalesce((select string_agg((entry.value ->> 'name')
			|| '=' || right(entry.value ->> 'secretId', 2), ' ' order by entry.value ->> 'name') from jsonb_array_elements(v_answer -> 'secrets') as entry(value)), '');
	exception when others then v_said := sqlstate || ' ' || sqlerrm;
	end;
	perform set_config('session_authorization', v_self, true);
	return v_said;
end $$;
create function pg_temp.ts_is(p_what text, p_got text, p_wanted text) returns void language sql as $$
	select pg_temp.base_assert(p_got is not distinct from p_wanted, format('%s: %s instead of %s', p_what, coalesce(p_got, 'nothing'), p_wanted))
$$;
create function pg_temp.ts_used() returns bigint language sql as $$
	select count(*) from public.qorpera_cloud_secret_audit_events where event_type = 'environment_secret_used'
$$;
create function pg_temp.ts_refused() returns text language sql immutable as $$ select '42501 coding repository is unavailable to this session' $$;

savepoint ts_ready;

do $$
declare v_claim jsonb; v_binding jsonb; v jsonb; v_worker uuid; v_shop text; v_portal text; v_name text; v_used bigint; v_other uuid; v_stranger jsonb; v_company uuid; v_authority uuid;
begin
	perform pg_temp.st_secret();
	set local session_replication_role = replica;
	delete from public.qorpera_cloud_secret_versions where secret_id = '14810000-0000-4000-8000-000000000071';
	delete from public.qorpera_cloud_secrets where id = '14810000-0000-4000-8000-000000000071';
	set local session_replication_role = origin;
	v_claim := pg_temp.tr_claims();
	v_worker := (v_claim ->> 'workerId')::uuid;
	select max(repository) filter (where slug = 'shop'), max(repository) filter (where slug = 'portal') into v_shop, v_portal
	from (select thing.value ->> 'slug' as slug, (thing.value #>> '{repository,owner}') || '/' || (thing.value #>> '{repository,name}') as repository
		from jsonb_array_elements(v_claim #> '{thread,things}') as thing(value)) as things;
	select member.user_id into v_other from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.user_id <> pg_temp.cis_dana()
		and member.role in ('owner', 'admin', 'contributor') limit 1;
	perform pg_temp.base_assert(v_shop <> v_portal and v_other is not null, format('two repositories and a second member: %s %s %s', v_shop, v_portal, v_other));
	perform pg_temp.ts_secret('01', null, 'database_url', array[v_shop]);
	perform pg_temp.ts_secret('02', pg_temp.cis_dana(), 'database_url');
	perform pg_temp.ts_secret('03', null, 'pay_key', array[v_shop, v_portal]);
	perform pg_temp.ts_secret('04', pg_temp.cis_dana(), 'personal_key');
	perform pg_temp.ts_secret('05', v_other, 'other_key');
	perform pg_temp.ts_secret('06', null, 'notes_key', array['company/desk']);
	perform pg_temp.ts_secret('07', null, 'elsewhere_key', array['surfaces/elsewhere']);
	perform pg_temp.ts_secret('08', null, 'ungranted_key');
	insert into public.qorpera_thread_secrets(secret_id, profile_id, name, seen_version, released_version, released_at, released_by) select secret.id, secret.profile_id, upper(secret.secret_name), secret.current_version, secret.current_version, clock_timestamp(), 'Dana'
	from public.qorpera_cloud_secrets as secret where secret.profile_id = pg_temp.clp_company() on conflict (secret_id) do nothing;
	perform pg_temp.tr_checks_out(v_claim);

	perform pg_temp.ts_is('1: the home, as before', pg_temp.ts_gets(v_worker), 'company/desk: DATABASE_URL=02 NOTES_KEY=06 PERSONAL_KEY=04');
	perform pg_temp.ts_is('1: the home by its name', pg_temp.ts_gets(v_worker, 'company/desk'), 'company/desk: DATABASE_URL=02 NOTES_KEY=06 PERSONAL_KEY=04');
	perform pg_temp.ts_is('1: the website', pg_temp.ts_gets(v_worker, v_shop), v_shop || ': DATABASE_URL=01 PAY_KEY=03 PERSONAL_KEY=04');
	perform pg_temp.ts_is('1: the app', pg_temp.ts_gets(v_worker, v_portal), v_portal || ': DATABASE_URL=02 PAY_KEY=03 PERSONAL_KEY=04');

	v_used := pg_temp.ts_used();
	foreach v_name in array array['', 'shop', upper(v_shop), initcap(v_shop), v_shop || '/', '/' || v_shop, v_shop || ' ', ' ' || v_shop, v_shop || '.git', './' || v_shop, v_shop || '//',
		replace(v_shop, '/', '\'), replace(v_shop, '/', '%2f'), v_shop || E'\n', v_shop || '/../' || split_part(v_portal, '/', 2), 'surfaces/elsewhere', 'surfaces/%', '%'] loop
		perform pg_temp.ts_is(format('2: %L', v_name), pg_temp.ts_gets(v_worker, v_name), pg_temp.ts_refused());
	end loop;
	perform pg_temp.base_assert(pg_temp.ts_used() = v_used, '2: what is refused is not written down as used');

	v_binding := pg_temp.tr_runs();
	v := public.qorpera_read_coding_turn_context(v_binding);
	perform pg_temp.ts_is('3: the names in the turn', (v -> 'secretNames')::text, '["NOTES_KEY", "PAY_KEY", "PERSONAL_KEY"]');
	perform pg_temp.ts_is('3: what is left out', (v #> '{threadSecrets,leftOut}')::text, '["DATABASE_URL"]');
	perform pg_temp.ts_is('3: the names of each thing', (select string_agg(surface.slug || ' ' || (thing.value -> 'names')::text, ', ' order by thing.place)
		from jsonb_array_elements(v #> '{threadSecrets,things}') with ordinality as thing(value, place) join public.qorpera_surfaces as surface on surface.id = (thing.value ->> 'surfaceId')::uuid),
		'shop ["DATABASE_URL", "PAY_KEY", "PERSONAL_KEY"], portal ["DATABASE_URL", "PAY_KEY", "PERSONAL_KEY"]');

	begin
		update public.qorpera_surfaces set status = 'archived' where profile_id = pg_temp.clp_company() and slug = 'portal';
		perform pg_temp.ts_is('4: a thing that was taken off the company', pg_temp.ts_gets(v_worker, v_portal), pg_temp.ts_refused());
		perform pg_temp.ts_is('4: and the one that stays', pg_temp.ts_gets(v_worker, v_shop), v_shop || ': DATABASE_URL=01 PAY_KEY=03 PERSONAL_KEY=04');
		v := public.qorpera_read_coding_turn_context(v_binding);
		perform pg_temp.ts_is('4: now no name differs', (v #> '{threadSecrets,leftOut}')::text || (v -> 'secretNames')::text, '[]["DATABASE_URL", "NOTES_KEY", "PAY_KEY", "PERSONAL_KEY"]');
		raise exception using errcode = 'QE523';
	exception when sqlstate 'QE523' then null;
	end;
	begin
		set local session_replication_role = replica;
		insert into public.qorpera_surfaces(profile_id, slug, title, surface_group, archetype, source_kind, repository_key, created_by_user_id, sort_order)
		select pg_temp.clp_company(), 'more-' || n, 'More ' || n, 'products', 'live_build', 'code_repo', 'surfaces/more-' || n, pg_temp.cis_dana(), -n from generate_series(1, 8) as n;
		set local session_replication_role = origin;
		perform pg_temp.base_assert((select count(*) = 8 and not bool_or(surface.slug in ('shop', 'portal')) from public.qorpera_threads as thread
			cross join lateral public.qorpera_thread_surfaces(thread) as surface where thread.worker_id = v_worker), '4: eight other things stand before them');
		perform pg_temp.ts_is('4: a thing that left the eight while the round runs', pg_temp.ts_gets(v_worker, v_shop), v_shop || ': DATABASE_URL=01 PAY_KEY=03 PERSONAL_KEY=04');
		raise exception using errcode = 'QE523';
	exception when sqlstate 'QE523' then null;
	end;
	begin
		update public.qorpera_coding_repository_grants set enabled = false where repository ->> 'name' = split_part(v_portal, '/', 2);
		perform pg_temp.ts_is('4: a repository the agent may no longer use', pg_temp.ts_gets(v_worker, v_portal), '42501 coding repository grant is unavailable');
		v := public.qorpera_read_coding_turn_context(v_binding);
		perform pg_temp.ts_is('4: the next turn hears no name of it, and what the others have is theirs', (v #> '{threadSecrets,leftOut}')::text || (v -> 'secretNames')::text
			|| (select string_agg(surface.slug || (thing.value -> 'names')::text, '' order by thing.place) from jsonb_array_elements(v #> '{threadSecrets,things}') with ordinality as thing(value, place)
				join public.qorpera_surfaces as surface on surface.id = (thing.value ->> 'surfaceId')::uuid),
			'[]["DATABASE_URL", "NOTES_KEY", "PAY_KEY", "PERSONAL_KEY"]shop["DATABASE_URL", "PAY_KEY", "PERSONAL_KEY"]portal[]');
		raise exception using errcode = 'QE523';
	exception when sqlstate 'QE523' then null;
	end;

	begin
		set local session_replication_role = replica;
		update public.qorpera_runtime_workers set owner_user_id = v_other where id = v_worker;
		set local session_replication_role = origin;
		perform pg_temp.ts_is('5: another member''s thread', pg_temp.ts_gets(v_worker, v_shop), v_shop || ': DATABASE_URL=01 OTHER_KEY=05 PAY_KEY=03');
		perform pg_temp.ts_is('5: its own only', pg_temp.ts_gets(v_worker, v_portal), v_portal || ': OTHER_KEY=05 PAY_KEY=03');
		raise exception using errcode = 'QE523';
	exception when sqlstate 'QE523' then null;
	end;
	begin
		v_company := extensions.gen_random_uuid();
		v_authority := extensions.gen_random_uuid();
		set local session_replication_role = replica;
		insert into public.qorpera_profiles(id, name, created_by_user_id) values (v_company, 'Another company', v_other);
		insert into public.qorpera_cloud_secret_broker_authorities(id, profile_id, service_origin, key_id, capability_sha256)
		values (v_authority, v_company, 'https://broker.example.test', 'kek-other', repeat('6', 64));
		update public.qorpera_surfaces set profile_id = v_company where profile_id = pg_temp.clp_company() and slug = 'portal';
		set local session_replication_role = origin;
		perform pg_temp.ts_is('6: a thing of another company', pg_temp.ts_gets(v_worker, v_portal), pg_temp.ts_refused());
		perform pg_temp.ts_is('6: another company''s service', pg_temp.ts_gets(v_worker, v_shop, repeat('6', 64), v_authority), '42501 coding session is unavailable to this broker');
		raise exception using errcode = 'QE523';
	exception when sqlstate 'QE523' then null;
	end;
	begin
		set local session_replication_role = replica;
		update public.qorpera_threads set worker_id = null where worker_id = v_worker;
		set local session_replication_role = origin;
		perform pg_temp.ts_is('7: a worker of no thread', pg_temp.ts_gets(v_worker, v_shop), pg_temp.ts_refused());
		perform pg_temp.ts_is('7: and adds nothing to a turn', (select public.qorpera_thread_secret_names(coding, pg_temp.cis_dana())::text from public.qorpera_coding_sessions as coding
			where coding.worker_id = v_worker), '{}');
		perform pg_temp.ts_is('7: its own repository still', pg_temp.ts_gets(v_worker), 'company/desk: DATABASE_URL=02 NOTES_KEY=06 PERSONAL_KEY=04');
		raise exception using errcode = 'QE523';
	exception when sqlstate 'QE523' then null;
	end;

	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'One gets from the front page to a booked time.');
	perform pg_temp.ts_is('8: it is tried', pg_temp.tr_over(v_binding), 'trying');
	update public.qorpera_threads set rests_until = clock_timestamp() + interval '1 day', due = null, due_at = null, due_binding = null;
	v_stranger := pg_temp.cis_turn((pg_temp.st_stranger((pg_temp.tr_hand_in('shop')).session_id)).id);
	perform pg_temp.ts_is('8: a stranger gets none', pg_temp.ts_gets((v_stranger ->> 'worker')::uuid), v_shop || ': ');
	perform pg_temp.ts_is('8: nor by the name', pg_temp.ts_gets((v_stranger ->> 'worker')::uuid, v_shop), v_shop || ': ');
	perform pg_temp.ts_is('8: nor of another', pg_temp.ts_gets((v_stranger ->> 'worker')::uuid, v_portal), pg_temp.ts_refused());
	v := public.qorpera_read_coding_turn_context(v_stranger - array['worker', 'surfaceLease']);
	perform pg_temp.ts_is('8: and reads no name', (v -> 'secretNames')::text || (v ? 'threadSecrets')::text, '[]false');

	foreach v_name in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(has_function_privilege(v_name, 'public.qorpera_authorize_coding_environment(uuid,text,uuid,uuid,text,text)', 'execute') = (v_name = 'qorpera_secret_broker')
			and not has_function_privilege(v_name, 'public.qorpera_coding_repository_served(public.qorpera_coding_sessions,text)', 'execute')
			and not has_function_privilege(v_name, 'public.qorpera_coding_secrets_of(public.qorpera_coding_sessions,uuid,text)', 'execute')
			and not has_function_privilege(v_name, 'public.qorpera_thread_secret_names(public.qorpera_coding_sessions,uuid)', 'execute'), '9: who may call: ' || v_name);
	end loop;
	perform pg_temp.ts_is('9: what a thread reaches is what it checks out, without the eight', (select prosrc from pg_proc where oid = 'public.qorpera_thread_reaches(public.qorpera_threads)'::regprocedure),
		(select replace(prosrc, ' limit 8', '') from pg_proc where oid = 'public.qorpera_thread_surfaces(public.qorpera_threads)'::regprocedure));
	perform pg_temp.base_assert(to_regprocedure('public.qorpera_authorize_coding_environment(uuid,text,uuid,uuid,text)') is null, '9: one function, so a call with five arguments lands on it');
end $$;
rollback;
