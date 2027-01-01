-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.lk_switch(p_names text[]) returns text language sql as $$
	select pg_temp.cis_error(format('select to_jsonb(public.qorpera_switch_threads_on(%L, %L))', pg_temp.clp_company(), p_names))
$$;
create function pg_temp.lk_secret(p_name text, p_owner_kind text, p_owner uuid, p_status text default 'active', p_connector text default 'environment') returns uuid language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid();
begin
	insert into public.qorpera_cloud_secrets select (jsonb_populate_record(null::public.qorpera_cloud_secrets, jsonb_build_object('id', v_id, 'profile_id', pg_temp.clp_company(),
		'environment_id', (select known.environment_id from public.qorpera_company_cofounders as known where known.profile_id = pg_temp.clp_company()), 'connector_id', p_connector, 'secret_name', p_name, 'owner_kind', p_owner_kind,
		'owner_user_id', p_owner, 'broker_authority_id', extensions.gen_random_uuid(), 'purpose', 'A key', 'created_by_user_id', pg_temp.cis_dana(), 'available_to_all_agents', false, 'revoked_at', case when p_status = 'revoked' then clock_timestamp() end, 'status', p_status, 'current_version', 1, 'created_at', clock_timestamp(), 'updated_at', clock_timestamp()))).*;
	return v_id;
end $$;
create function pg_temp.lk_grant(p_secret uuid, p_status text default 'active') returns void language sql as $$
	insert into public.qorpera_coding_environment_grants(profile_id, environment_id, secret_id, repository, issued_by_user_id, status, revoked_at)
	select secret.profile_id, secret.environment_id, secret.id, 'example/website', pg_temp.cis_dana(), p_status, case when p_status = 'revoked' then clock_timestamp() end from public.qorpera_cloud_secrets as secret where secret.id = p_secret
$$;
savepoint lk_ready;

do $$
declare v text; v_other constant uuid := '15420000-0000-4000-8000-000000000001'; v_company uuid;
begin
	perform pg_temp.base_assert(public.qorpera_threads_on(pg_temp.clp_company()) and pg_temp.lk_switch('{}') like '55000%on in this company already%', '1: it is on once');
	update public.qorpera_fill_places_companies set threads_from = null, threads_secrets_read = null where profile_id = pg_temp.clp_company();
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
	perform pg_temp.base_assert(pg_temp.lk_switch(null) like '22023%', '3: no list is no look');
	v := pg_temp.lk_switch('{ danas_own ,MAIL_KEY,mail_key}');
	perform pg_temp.base_assert(v = 'ok' and public.qorpera_threads_on(pg_temp.clp_company()) and (select company.threads_secrets_read = '{DANAS_OWN,MAIL_KEY}' from public.qorpera_fill_places_companies as company where company.profile_id = pg_temp.clp_company()), '4: whoever has read all of them switches it on: ' || v);

	update public.qorpera_fill_places_companies set threads_from = null where profile_id = pg_temp.clp_company();
	v := pg_temp.cis_error(format('update public.qorpera_fill_places_companies set threads_from = now() where profile_id = %L', pg_temp.clp_company()));
	perform pg_temp.base_assert(v like '55000%', '4: off again, it is looked at again: ' || v);
	v := pg_temp.cis_error(format('insert into public.qorpera_fill_places_companies(profile_id, sentences_by, threads_from) values (%L, ''session'', now())', extensions.gen_random_uuid()));
	perform pg_temp.base_assert(v like '55000%qorpera_switch_threads_on%', '4: nor is a company set up with them on: ' || v);
	update public.qorpera_fill_places_companies set sentences_by = null where profile_id = pg_temp.clp_company();
	perform pg_temp.base_assert(pg_temp.lk_switch('{danas_own,mail_key}') like '55000%not prepared%', '4: nor one that is not prepared');
end $$;
rollback to savepoint lk_ready;

do $$
declare v_role text; v_call text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		foreach v_call in array array['qorpera_threads_secret_names(uuid)', 'qorpera_switch_threads_on(uuid,text[])'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.' || v_call, 'execute'), '5: ' || v_role || ' may call ' || v_call); end loop;
	end loop;
end $$;
rollback;
