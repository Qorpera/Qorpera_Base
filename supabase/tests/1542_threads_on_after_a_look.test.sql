-- @fixture 1523_thread_secrets.test.sql until "savepoint ts_ready;"
create function pg_temp.lk_switch(p_names text[], p_by text default 'Dana') returns text language sql as $$
	select pg_temp.cis_error(format('select to_jsonb(public.qorpera_switch_threads_on(%L, %L, %L))', pg_temp.clp_company(), p_names, p_by))
$$;
create function pg_temp.lk_release(p_name text, p_by text default 'Dana') returns text language sql as $$
	select pg_temp.cis_error(format('select to_jsonb(public.qorpera_release_thread_secret(%L, %L, %L))', pg_temp.clp_company(), p_name, p_by))
$$;
create function pg_temp.lk_secret(p_name text, p_owner_kind text, p_owner uuid, p_status text default 'active', p_connector text default 'environment') returns uuid language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid();
begin
	insert into public.qorpera_cloud_secrets select (jsonb_populate_record(null::public.qorpera_cloud_secrets, jsonb_build_object('id', v_id, 'profile_id', pg_temp.clp_company(),
		'environment_id', (select known.environment_id from public.qorpera_company_cofounders as known where known.profile_id = pg_temp.clp_company()), 'connector_id', p_connector, 'secret_name', p_name, 'owner_kind', p_owner_kind,
		'owner_user_id', p_owner, 'broker_authority_id', extensions.gen_random_uuid(), 'purpose', 'A key', 'created_by_user_id', pg_temp.cis_dana(), 'available_to_all_agents', false,
		'revoked_at', case when p_status = 'revoked' then clock_timestamp() end, 'status', p_status, 'current_version', 1, 'created_at', clock_timestamp(), 'updated_at', clock_timestamp()))).*;
	return v_id;
end $$;
create function pg_temp.lk_grant(p_secret uuid, p_status text default 'active') returns void language sql as $$
	insert into public.qorpera_coding_environment_grants(profile_id, environment_id, secret_id, repository, issued_by_user_id, status, revoked_at)
	select secret.profile_id, secret.environment_id, secret.id, 'example/website', pg_temp.cis_dana(), p_status, case when p_status = 'revoked' then clock_timestamp() end from public.qorpera_cloud_secrets as secret where secret.id = p_secret
$$;
create function pg_temp.lk_kept(p_worker uuid, p_repository text default null) returns text language plpgsql as $$
declare v_self constant text := session_user; v_answer jsonb; v_authority constant uuid := (select id from public.qorpera_cloud_secret_broker_authorities where profile_id = pg_temp.clp_company());
	v_lease constant uuid := (select lease_token from public.qorpera_coding_sessions where worker_id = p_worker);
begin
	perform set_config('session_authorization', 'qorpera_secret_broker', true);
	v_answer := public.qorpera_authorize_coding_environment(v_authority, repeat('7', 64), p_worker, v_lease, 'exec-1461', p_repository);
	perform set_config('session_authorization', v_self, true);
	return case when v_answer ? 'notReleased' then (select coalesce(string_agg((entry.value ->> 'name') || '=' || right(entry.value ->> 'secretId', 2) || case when entry.value - array['name', 'secretId'] <> '{}' then ' AND MORE' else '' end, ' ' order by entry.place), 'empty')
		from jsonb_array_elements(v_answer -> 'notReleased') with ordinality as entry(value, place)) else 'none' end;
end $$;
create function pg_temp.lk_page(p_user uuid) returns text language sql as $$
	select coalesce(string_agg((late.value ->> 'name') || case when late.value -> 'changed' = 'true' then ' changed' else '' end, ', ' order by late.place), 'nothing')
	from jsonb_array_elements(pg_temp.cis_member(p_user, format('select public.qorpera_read_threads(%L)', pg_temp.clp_company())) -> 'secretsNotReleased') with ordinality as late(value, place)
$$;
create function pg_temp.lk_vault(p_call text) returns text language plpgsql as $$
declare v_self constant text := session_user; v text;
begin
	perform set_config('session_authorization', 'qorpera_secret_broker', true);
	begin execute 'select (' || p_call || ')::text' into v; exception when others then v := sqlstate || ' ' || sqlerrm; end;
	perform set_config('session_authorization', v_self, true);
	return v;
end $$;
create function pg_temp.lk_connector(p_binding jsonb) returns text language sql as $$
	select pg_temp.lk_vault(format('public.qorpera_authorize_cloud_secret_operation(%L, %L, %L, %L, %L, %L, %L, ''mail'', ''send'', 1, %L, ''https://mail.example.com'')', (select id from public.qorpera_cloud_secret_broker_authorities where profile_id = pg_temp.clp_company()),
		repeat('7', 64), p_binding, extensions.gen_random_uuid(), repeat('a', 64), repeat('b', 64), extensions.gen_random_uuid(), repeat('c', 64)))
$$;
create function pg_temp.lk_account(p_binding jsonb) returns text language sql as $$
	select pg_temp.lk_vault(format('public.qorpera_use_company_account(%L, %L, %L, %L, %L, %L, %L)', (select id from public.qorpera_cloud_secret_broker_authorities where profile_id = pg_temp.clp_company()), repeat('7', 64), p_binding, extensions.gen_random_uuid(), repeat('a', 64), repeat('b', 64), extensions.gen_random_uuid()))
$$;
create function pg_temp.lk_signs(p_worker uuid) returns text language sql as $$
	select coalesce(right(said.v::jsonb #>> '{signIn,secretId}', 2), 'none') from (select pg_temp.lk_vault(format('public.qorpera_authorize_coding_mcp_sign_in(%L, %L, %L, %L, ''exec-1461'', ''https://mcp.example.com'')', (select id from public.qorpera_cloud_secret_broker_authorities where profile_id = pg_temp.clp_company()),
		repeat('7', 64), p_worker, (select lease_token from public.qorpera_coding_sessions where worker_id = p_worker))) as v) as said
$$;
create function pg_temp.lk_connects(p_n text, p_owner uuid, p_origin text) returns void language plpgsql as $$
begin
	perform pg_temp.ts_secret(p_n, p_owner, public.qorpera_coding_mcp_secret_name(p_origin));
	set local session_replication_role = replica;
	update public.qorpera_cloud_secrets set connector_id = 'mcp' where right(id::text, 2) = p_n;
	insert into public.qorpera_coding_mcp_sign_ins(secret_id, capture_ticket_id, profile_id, environment_id, origin) select id, extensions.gen_random_uuid(), profile_id, environment_id, p_origin from public.qorpera_cloud_secrets where right(id::text, 2) = p_n;
	set local session_replication_role = origin;
end $$;
create function pg_temp.lk_changes(p_n text) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	insert into public.qorpera_cloud_secret_versions(secret_id, version, broker_authority_id, key_id, encrypted_envelope, envelope_sha256, created_by_user_id)
	select secret_id, version + 1, broker_authority_id, key_id, encrypted_envelope || convert_to(' anew', 'UTF8'), encode(extensions.digest(encrypted_envelope || convert_to(' anew', 'UTF8'), 'sha256'), 'hex'), created_by_user_id from public.qorpera_cloud_secret_versions where right(secret_id::text, 2) = p_n order by version desc limit 1;
	update public.qorpera_cloud_secrets set current_version = current_version + 1 where right(id::text, 2) = p_n;
	set local session_replication_role = origin;
end $$;
create function pg_temp.lk_turn(p_binding jsonb) returns text language sql as $$
	select (said.v -> 'secretNames')::text || ' left ' || (said.v #> '{threadSecrets,leftOut}')::text || ' kept ' || coalesce((select string_agg((kept.value ->> 'name') || '(' || coalesce((select string_agg(surface.slug, '+' order by thing.place) from jsonb_array_elements_text(kept.value -> 'things') with ordinality as thing(id, place)
		join public.qorpera_surfaces as surface on surface.id = thing.id::uuid), '') || ')' || case when kept.value - array['name', 'things'] <> '{}' then ' AND MORE' else '' end, ' ' order by kept.place) from jsonb_array_elements(said.v #> '{threadSecrets,notReleased}') with ordinality as kept(value, place)), 'none') from (select public.qorpera_read_coding_turn_context(p_binding) as v) as said
$$;
create function pg_temp.lk_app() returns void language plpgsql as $$
begin
	perform pg_temp.ts_secret('16', null, 'build_key');
	set local session_replication_role = replica;
	update public.qorpera_coding_executors set nas_machine_id_sha256 = repeat('d', 64) where environment_id = pg_temp.cwf_environment() and owner = 'exec-1461';
	insert into public.qorpera_company_sites(id, profile_id, environment_id, slug, title, source_path, kind, code_owner, code_name, deployment_kind)
	values ('15420000-0000-4000-8000-000000000016', pg_temp.clp_company(), pg_temp.cwf_environment(), 'bike-shop-app', 'Bike shop', 'code/example/app', 'files', 'example', 'app', 'server');
	insert into public.qorpera_app_secret_grants(profile_id, environment_id, secret_id, site_id, scope, target_env, issued_by_user_id)
	select pg_temp.clp_company(), pg_temp.cwf_environment(), '15230000-0000-4000-8000-000000000016', '15420000-0000-4000-8000-000000000016', known.scope, 'dev', member.user_id
	from (values ('build'), ('test')) as known(scope) cross join public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.role = 'owner';
	set local session_replication_role = origin;
end $$;
create function pg_temp.lk_builds(p_scope text) returns text language sql as $$
	select case when said.v like '{%' then (select coalesce(string_agg(entry.value ->> 'name', ' '), 'none') from jsonb_array_elements(said.v::jsonb -> 'secrets') as entry(value)) else said.v end
	from (select pg_temp.lk_vault(format('public.qorpera_authorize_app_secrets(%L, %L, ''15420000-0000-4000-8000-000000000016'', %L, ''dev'', ''exec-1461'', %L)', (select id from public.qorpera_cloud_secret_broker_authorities where profile_id = pg_temp.clp_company()),
		repeat('7', 64), p_scope, repeat('d', 64))) as v) as said
$$;
savepoint lk_ready;

do $$
declare v text; v_other constant uuid := '15420000-0000-4000-8000-000000000001';
begin
	perform pg_temp.base_assert(public.qorpera_threads_on(pg_temp.clp_company()) and pg_temp.lk_switch('{}') like '55000%on in this company already%', '1: it is on once');
	update public.qorpera_fill_places_companies set threads_from = null where profile_id = pg_temp.clp_company();
	v := pg_temp.cis_error(format('update public.qorpera_fill_places_companies set threads_from = now() where profile_id = %L', pg_temp.clp_company()));
	perform pg_temp.base_assert(v like '55000%qorpera_switch_threads_on%' and not public.qorpera_threads_on(pg_temp.clp_company()), '1: nobody switches it on past the look: ' || v);

	insert into auth.users(id, email) values (v_other, 'other42@example.test');
	set local session_replication_role = replica;
	perform pg_temp.lk_grant(pg_temp.lk_secret('mail_key', 'company', null));
	perform pg_temp.lk_secret('not_given', 'company', null);
	perform pg_temp.lk_grant(pg_temp.lk_secret('taken_away', 'company', null), 'revoked');
	perform pg_temp.lk_grant(pg_temp.lk_secret('old_key', 'company', null, 'revoked'));
	perform pg_temp.lk_grant(pg_temp.lk_secret('elsewhere', 'company', null, 'active', 'stripe'));
	perform pg_temp.lk_secret('danas_own', 'member', pg_temp.cis_dana());
	perform pg_temp.lk_secret('somebody_elses', 'member', v_other);
	set local session_replication_role = origin;
	perform pg_temp.base_assert(public.qorpera_threads_secret_names(pg_temp.clp_company()) = '{DANAS_OWN,MAIL_KEY}', '2: what threads can see, by name: ' || public.qorpera_threads_secret_names(pg_temp.clp_company())::text);
	update public.qorpera_threads set payer_user_id = v_other where number = 1;
	perform pg_temp.base_assert(public.qorpera_threads_secret_names(pg_temp.clp_company()) = '{DANAS_OWN,MAIL_KEY,SOMEBODY_ELSES}', '2: also those of who pays for one thread only: ' || public.qorpera_threads_secret_names(pg_temp.clp_company())::text);
	update public.qorpera_threads set state = 'ended', why = 'Dana ended it.' where number = 1;

	v := pg_temp.lk_switch('{}');
	perform pg_temp.base_assert(v like '55000%Threads stay off. You have not read: DANAS_OWN, MAIL_KEY.%' and not public.qorpera_threads_on(pg_temp.clp_company()), '3: what was not read is named: ' || v);
	v := pg_temp.lk_switch('{mail_key,danas_own,Old_Key}');
	perform pg_temp.base_assert(v like '55000%Threads stay off. Not there, or not any more: OLD\_KEY.%' and v not like '%not read%', '3: and so is what is not there any more: ' || v);
	perform pg_temp.base_assert(pg_temp.lk_switch(null) like '22023%' and pg_temp.lk_switch('{danas_own,mail_key}', ' ') like '22023%who has read%', '3: no list is no look, and nor is one by nobody');
	v := pg_temp.lk_switch('{ danas_own ,MAIL_KEY,mail_key}', 'Olga');
	perform pg_temp.base_assert(v = 'ok' and public.qorpera_threads_on(pg_temp.clp_company()) and public.qorpera_threads_secrets_not_released(pg_temp.clp_company()) = '{}'
		and (select string_agg(known.name || ' ' || known.released_by || ' ' || (known.released_at > clock_timestamp() - interval '1 minute')::text, ', ' order by known.name) from public.qorpera_thread_secrets as known) = 'DANAS_OWN Olga true, MAIL_KEY Olga true', '4: whoever has read all of them switches it on, and it is kept who and when: ' || v);

	update public.qorpera_fill_places_companies set threads_from = null where profile_id = pg_temp.clp_company();
	perform set_config('qorpera_test.lk_reads', '0', true);
	alter function public.qorpera_threads_secrets_seen(uuid) rename to qorpera_threads_secrets_seen_once;
	create function public.qorpera_threads_secrets_seen(p_profile_id uuid) returns table (secret_id uuid, name text, owner_user_id uuid, version bigint) language plpgsql volatile as $f$
	begin
		perform set_config('qorpera_test.lk_reads', (current_setting('qorpera_test.lk_reads')::integer + 1)::text, true);
		return query select * from public.qorpera_threads_secrets_seen_once(p_profile_id);
		if current_setting('qorpera_test.lk_reads')::integer > 1 then return query select secret.id, 'MAIL_KEY'::text, secret.owner_user_id, secret.current_version from public.qorpera_cloud_secrets as secret where secret.secret_name = 'not_given'; end if;
	end $f$;
	v := pg_temp.lk_switch('{danas_own,mail_key}', 'Ida');
	perform pg_temp.base_assert(v = 'ok' and (select count(*) = 2 from public.qorpera_thread_secrets where released_at is not null), '16: what comes in the moment of switching on is released by nobody: ' || v || (select count(*) from public.qorpera_thread_secrets));
	drop function public.qorpera_threads_secrets_seen(uuid);
	alter function public.qorpera_threads_secrets_seen_once(uuid) rename to qorpera_threads_secrets_seen;
	update public.qorpera_fill_places_companies set threads_from = null where profile_id = pg_temp.clp_company();
	perform pg_temp.base_assert(pg_temp.lk_release('mail_key') like '55000%not on in this company%', '4: off, there is nothing to release');
	v := pg_temp.cis_error(format('insert into public.qorpera_fill_places_companies(profile_id, sentences_by, threads_from) values (%L, ''session'', now())', extensions.gen_random_uuid()));
	perform pg_temp.base_assert(v like '55000%qorpera_switch_threads_on%', '4: nor is a company set up with them on: ' || v);
	v := pg_temp.lk_switch('{danas_own,mail_key}', 'Ida');
	perform pg_temp.base_assert(v = 'ok' and (select bool_and(known.released_by = 'Ida') and count(*) = 2 from public.qorpera_thread_secrets as known), '4: on again is another look, by whoever took it: ' || v);
	update public.qorpera_fill_places_companies set threads_from = null where profile_id = pg_temp.clp_company();
	update public.qorpera_fill_places_companies set sentences_by = null where profile_id = pg_temp.clp_company();
	perform pg_temp.base_assert(pg_temp.lk_switch('{danas_own,mail_key}') like '55000%not prepared%', '4: nor one that is not prepared');
end $$;
rollback to savepoint lk_ready;

do $$
declare v_claim jsonb; v_binding jsonb; v_worker uuid; v_shop text; v_portal text; v_other uuid; v_used bigint; v jsonb; v_owner uuid;
begin
	perform pg_temp.st_secret();
	set local session_replication_role = replica;
	delete from public.qorpera_cloud_secret_versions where secret_id = '14810000-0000-4000-8000-000000000071';
	delete from public.qorpera_cloud_secrets where id = '14810000-0000-4000-8000-000000000071';
	set local session_replication_role = origin;
	v_claim := pg_temp.tr_claims();
	v_worker := (v_claim ->> 'workerId')::uuid;
	select max(repository) filter (where slug = 'shop'), max(repository) filter (where slug = 'portal') into v_shop, v_portal
	from (select thing.value ->> 'slug' as slug, (thing.value #>> '{repository,owner}') || '/' || (thing.value #>> '{repository,name}') as repository from jsonb_array_elements(v_claim #> '{thread,things}') as thing(value)) as things;
	select member.user_id into v_other from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.user_id <> pg_temp.cis_dana() and member.role in ('owner', 'admin', 'contributor') limit 1;
	select member.user_id into v_owner from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.role = 'owner' limit 1;
	perform pg_temp.ts_secret('01', null, 'database_url', array[v_shop]);
	perform pg_temp.ts_secret('03', null, 'pay_key', array[v_shop, v_portal]);
	perform pg_temp.ts_secret('04', pg_temp.cis_dana(), 'personal_key');
	perform pg_temp.ts_secret('06', null, 'notes_key', array['company/desk']);
	perform pg_temp.tr_checks_out(v_claim);
	v_binding := pg_temp.tr_runs();

	v_used := pg_temp.ts_used();
	perform pg_temp.ts_is('6: what came after the look is given to no check', pg_temp.ts_gets(v_worker, v_shop) || ' | ' || pg_temp.lk_kept(v_worker, v_shop), v_shop || ':  | DATABASE_URL=01 PAY_KEY=03 PERSONAL_KEY=04');
	perform pg_temp.ts_is('6: nor to the home', pg_temp.ts_gets(v_worker) || ' | ' || pg_temp.lk_kept(v_worker), 'company/desk:  | NOTES_KEY=06 PERSONAL_KEY=04');
	perform pg_temp.base_assert(pg_temp.ts_used() = v_used, '6: and is not written down as used');
	perform pg_temp.ts_is('6: the turn says which they are', pg_temp.lk_turn(v_binding), '[] left [] kept DATABASE_URL(shop) NOTES_KEY() PAY_KEY(shop+portal) PERSONAL_KEY(shop+portal)');
	v := public.qorpera_read_coding_turn_context(v_binding);
	perform pg_temp.base_assert((select bool_and(thing.value -> 'names' = '[]') from jsonb_array_elements(v #> '{threadSecrets,things}') as thing(value)), '6: and no check is said to have one');

	perform public.qorpera_thread_secrets_looked_at(); perform public.qorpera_thread_secrets_looked_at();
	perform pg_temp.ts_is('7: they stand there unreleased', (select string_agg(known.name || coalesce(' ' || known.released_by, ''), ', ' order by known.name) from public.qorpera_thread_secrets as known), 'DATABASE_URL, NOTES_KEY, PAY_KEY, PERSONAL_KEY');
	perform pg_temp.ts_is('7: who pays sees their own', pg_temp.lk_page(pg_temp.cis_dana()), 'PERSONAL_KEY');
	perform pg_temp.ts_is('7: an owner those of the company, and nobody else''s', pg_temp.lk_page(v_owner), 'DATABASE_URL, NOTES_KEY, PAY_KEY');
	perform pg_temp.base_assert(pg_temp.lk_release('no_such') like '55000%see no secret called NO\_SUCH%' and pg_temp.lk_release('pay_key', '') like '22023%who has read%', '7: only what is there is released, and by somebody');
	perform pg_temp.ts_is('7: one is released, and it says what is left', public.qorpera_release_thread_secret(pg_temp.clp_company(), ' pay_key ', 'Olga')::text, '{DATABASE_URL,NOTES_KEY,PERSONAL_KEY}');
	perform pg_temp.base_assert(pg_temp.lk_release('PAY_KEY') like '55000%released already%', '7: once');
	perform pg_temp.ts_is('7: from then on it is given', pg_temp.ts_gets(v_worker, v_shop) || ' | ' || pg_temp.lk_kept(v_worker, v_shop) || ' | ' || pg_temp.ts_gets(v_worker, v_portal), v_shop || ': PAY_KEY=03 | DATABASE_URL=01 PERSONAL_KEY=04 | ' || v_portal || ': PAY_KEY=03');

	perform public.qorpera_release_thread_secret(pg_temp.clp_company(), 'DATABASE_URL', 'Olga');
	perform pg_temp.ts_is('8: a released name is set', pg_temp.lk_turn(v_binding), '["DATABASE_URL", "PAY_KEY"] left [] kept NOTES_KEY() PERSONAL_KEY(shop+portal)');
	perform pg_temp.ts_secret('02', pg_temp.cis_dana(), 'database_url');
	perform pg_temp.ts_is('8: another secret of that name is released by nobody, and then the name is set for no work', pg_temp.lk_turn(v_binding), '["PAY_KEY"] left [] kept DATABASE_URL(portal) NOTES_KEY() PERSONAL_KEY(shop+portal)');
	perform pg_temp.ts_is('8: each check has its own or none', pg_temp.ts_gets(v_worker, v_shop) || ' | ' || pg_temp.ts_gets(v_worker, v_portal) || ' | ' || pg_temp.lk_kept(v_worker, v_portal), v_shop || ': DATABASE_URL=01 PAY_KEY=03 | ' || v_portal || ': PAY_KEY=03 | DATABASE_URL=02 PERSONAL_KEY=04');
	perform public.qorpera_release_thread_secret(pg_temp.clp_company(), 'DATABASE_URL', 'Ida');
	perform pg_temp.ts_is('8: each keeps who read it', (select string_agg(right(known.secret_id::text, 2) || ' ' || known.released_by, ', ' order by known.secret_id) from public.qorpera_thread_secrets as known where known.name = 'DATABASE_URL'), '01 Olga, 02 Ida');
	perform pg_temp.ts_is('8: both released, it is left out for the old reason', pg_temp.lk_turn(v_binding), '["PAY_KEY"] left ["DATABASE_URL"] kept NOTES_KEY() PERSONAL_KEY(shop+portal)');
	perform public.qorpera_release_thread_secret(pg_temp.clp_company(), 'NOTES_KEY', 'Olga'); perform public.qorpera_release_thread_secret(pg_temp.clp_company(), 'PERSONAL_KEY', 'Olga');
	perform pg_temp.ts_is('8: with nothing kept back it is as before', pg_temp.lk_turn(v_binding) || ' ' || pg_temp.lk_kept(v_worker, v_shop), '["NOTES_KEY", "PAY_KEY", "PERSONAL_KEY"] left ["DATABASE_URL"] kept none none');

	perform pg_temp.lk_changes('03');
	perform pg_temp.ts_is('13: another value behind a released name was read by nobody', pg_temp.ts_gets(v_worker, v_shop) || ' | ' || pg_temp.lk_kept(v_worker, v_shop) || ' | ' || pg_temp.lk_turn(v_binding), v_shop || ': DATABASE_URL=01 PERSONAL_KEY=04 | PAY_KEY=03 | ["NOTES_KEY", "PERSONAL_KEY"] left ["DATABASE_URL"] kept PAY_KEY(shop+portal)');
	perform pg_temp.ts_is('13: and the page says that it was changed, to who may change it', pg_temp.lk_page(v_owner) || ' | ' || pg_temp.lk_page(pg_temp.cis_dana()), 'PAY_KEY changed | nothing');
	perform public.qorpera_thread_secrets_looked_at();
	perform pg_temp.ts_is('13: who read the old one still stands there', (select known.released_by || ' ' || known.released_version || ' of ' || known.seen_version from public.qorpera_thread_secrets as known where known.name = 'PAY_KEY'), 'Olga 1 of 2');
	perform public.qorpera_release_thread_secret(pg_temp.clp_company(), 'PAY_KEY', 'Ida');
	perform pg_temp.ts_is('13: read anew, it is given', pg_temp.lk_turn(v_binding) || ' ' || (select known.released_by || ' ' || known.released_version from public.qorpera_thread_secrets as known where known.name = 'PAY_KEY'), '["NOTES_KEY", "PAY_KEY", "PERSONAL_KEY"] left ["DATABASE_URL"] kept none Ida 2');

	perform pg_temp.base_assert(not public.qorpera_read_coding_turn_context(v_binding) -> 'threadSecrets' ? 'connectionsNotReleased', '14: where nobody is signed in to anything nothing is said');
	perform pg_temp.lk_connects('21', null, 'https://mcp.example.com'); perform pg_temp.lk_connects('22', pg_temp.cis_dana(), 'https://crm.example.com'); perform pg_temp.lk_connects('23', v_other, 'https://elsewhere.example.com');
	perform pg_temp.ts_is('14: a thread is signed in nowhere, and reads where others are', pg_temp.lk_signs(v_worker) || ' ' || (public.qorpera_read_coding_turn_context(v_binding) #> '{threadSecrets,connectionsNotReleased}')::text, 'none ["https://crm.example.com", "https://mcp.example.com"]');

	update public.qorpera_company_account_settings set enabled = true;
	perform pg_temp.ts_is('15: no connector serves a thread', pg_temp.lk_connector(v_binding), '42501 The company''s connections are not released for agents yet');
	perform pg_temp.ts_is('15: nor an account of the company', pg_temp.lk_account(v_binding), '42501 The company''s accounts are not released for agents yet');
	perform pg_temp.base_assert((select bool_and(known.prosrc ~ 'qorpera_native_tool_locked_run\(p_binding\);\s+if public\.qorpera_thread_run\(v_run\.id\) then raise') from pg_proc as known where known.proname in ('qorpera_fill_company_account', 'qorpera_company_account_call', 'qorpera_native_connector_locked_grant'))
		and (select known.prosrc ~ 'and not public\.qorpera_thread_run\(v_run\.id\)\s+order by' from pg_proc as known where known.proname = 'qorpera_list_native_connector_tools')
		and (select known.prosrc ~ 'species = ''coding'' and not public\.qorpera_thread_worker\(v_worker\.id\) then' from pg_proc as known where known.proname = 'qorpera_run_image_gemini_key'), '15: each of the other doors asks first whose run it is');
	perform pg_temp.base_assert(public.qorpera_thread_run((v_binding ->> 'runId')::uuid) and not public.qorpera_thread_run(extensions.gen_random_uuid()), '15: and knows a thread''s run from another');

	perform pg_temp.lk_app();
	perform pg_temp.ts_is('16: a thread at work is no proof for the secrets an app is built or tested with', pg_temp.lk_builds('build') || ' | ' || pg_temp.lk_builds('test'),
		'42501 hosted app build proof is unavailable | 42501 hosted app build proof is unavailable');

	set local session_replication_role = replica;
	update public.qorpera_cloud_secrets set status = 'revoked', revoked_at = clock_timestamp() where right(id::text, 2) = '03';
	update public.qorpera_coding_environment_grants set status = 'revoked', revoked_at = clock_timestamp() where right(secret_id::text, 2) = '06';
	set local session_replication_role = origin;
	perform public.qorpera_thread_secrets_looked_at();
	perform pg_temp.ts_is('9: what is taken away falls out by itself', (select string_agg(known.name, ', ' order by known.name, known.secret_id) from public.qorpera_thread_secrets as known), 'DATABASE_URL, DATABASE_URL, PERSONAL_KEY');
	set local session_replication_role = replica;
	update public.qorpera_coding_environment_grants set status = 'active', revoked_at = null where right(secret_id::text, 2) = '06';
	set local session_replication_role = origin;
	perform pg_temp.ts_secret('13', null, 'pay_key', array[v_shop]);
	perform pg_temp.ts_is('9: and is read anew when it comes back', pg_temp.ts_gets(v_worker, v_shop) || ' | ' || pg_temp.lk_kept(v_worker, v_shop) || ' | ' || pg_temp.lk_kept(v_worker), v_shop || ': DATABASE_URL=01 PERSONAL_KEY=04 | PAY_KEY=13 | NOTES_KEY=06');

	perform pg_temp.ts_secret('05', v_other, 'other_key');
	set local session_replication_role = replica;
	update public.qorpera_runtime_workers set owner_user_id = v_other where id = v_worker;
	update public.qorpera_threads set payer_user_id = v_other where worker_id = v_worker;
	set local session_replication_role = origin;
	perform pg_temp.ts_is('10: another member pays: their own secret waits to be read, too', pg_temp.ts_gets(v_worker, v_shop) || ' | ' || pg_temp.lk_kept(v_worker, v_shop), v_shop || ': DATABASE_URL=01 | OTHER_KEY=05 PAY_KEY=13');
	set local session_replication_role = replica;
	update public.qorpera_threads set worker_id = null where worker_id = v_worker;
	set local session_replication_role = origin;
	perform pg_temp.ts_is('11: an ordinary coding session has what it had', pg_temp.ts_gets(v_worker) || ' | ' || pg_temp.lk_kept(v_worker), 'company/desk: NOTES_KEY=06 OTHER_KEY=05 | none');
	perform pg_temp.ts_is('14: and is signed in where it was', pg_temp.lk_signs(v_worker), '21');
	perform pg_temp.ts_is('16: and proves what it proved', pg_temp.lk_builds('build') || ' | ' || pg_temp.lk_builds('test'), 'BUILD_KEY | BUILD_KEY');
	perform pg_temp.base_assert(pg_temp.lk_connector(v_binding) not like '%not released for agents%' and pg_temp.lk_account(v_binding) not like '%not released for agents%', '15: and comes as far as before: ' || pg_temp.lk_connector(v_binding) || ' | ' || pg_temp.lk_account(v_binding));
end $$;
rollback to savepoint lk_ready;

do $$
declare v_role text; v_call text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		foreach v_call in array array['qorpera_threads_secret_names(uuid)', 'qorpera_threads_secrets_seen(uuid)', 'qorpera_threads_secrets_not_released(uuid)', 'qorpera_switch_threads_on(uuid,text[],text,text[])', 'qorpera_release_thread_secret(uuid,text,text)', 'qorpera_thread_secrets_looked_at()',
			'qorpera_coding_secret_released(public.qorpera_coding_sessions,uuid)', 'qorpera_thread_secret_names(public.qorpera_coding_sessions,uuid)'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.' || v_call, 'execute'), '12: ' || v_role || ' may call ' || v_call); end loop;
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_thread_secrets', 'select'), '12: ' || v_role || ' reads the list');
	end loop;
end $$;
rollback;
