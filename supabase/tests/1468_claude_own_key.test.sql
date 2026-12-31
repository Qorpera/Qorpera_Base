-- @fixture 1464_claude_pays_for_routines.test.sql until "savepoint crt_first;"

create function pg_temp.key_kim() returns uuid language sql immutable as $$
	select '14680000-0000-4000-8000-000000000001'::uuid
$$;
create function pg_temp.key_switch(p_engine boolean, p_keys boolean) returns void language plpgsql as $$
declare v_bundle public.qorpera_runtime_bundles; v_manifest jsonb;
begin
	perform pg_temp.cis_flags(p_engine);
	select bundle.* into strict v_bundle from public.qorpera_active_runtime_bundle as active
	join public.qorpera_runtime_bundles as bundle on bundle.id = active.runtime_bundle_id where active.singleton;
	v_manifest := v_bundle.manifest #- '{modelPolicy,claudeKeys}';
	if p_keys then v_manifest := jsonb_set(v_manifest, '{modelPolicy,claudeKeys}', '"member"'); end if;
	insert into public.qorpera_runtime_bundles(bundle_key, version, manifest, sha256)
	select v_bundle.bundle_key, max(version) + 1, v_manifest, encode(extensions.digest(convert_to(v_manifest::text, 'utf8'), 'sha256'), 'hex')
	from public.qorpera_runtime_bundles where bundle_key = v_bundle.bundle_key returning * into strict v_bundle;
	update public.qorpera_active_runtime_bundle set runtime_bundle_id = v_bundle.id, runtime_bundle_sha256 = v_bundle.sha256 where singleton;
end $$;
create function pg_temp.key_begin(p_user uuid, p_cap bigint, p_use boolean, p_replace boolean default false) returns jsonb language sql as $$
	select pg_temp.cis_member(p_user, format('select public.qorpera_begin_claude_key_save(%L, %L, %L, %L, %L)', pg_temp.clp_company(),
		p_cap, p_cap is null, p_use, p_replace))
$$;
create function pg_temp.key_describe(p_ticket jsonb) returns jsonb language sql as $$
	select pg_temp.cis_broker(format('select public.qorpera_describe_claude_key_ticket(''12680000-0000-4000-8000-000000000040'',
		repeat(''c'', 64), %L, %L)', p_ticket ->> 'ticketId', encode(sha256(convert_to(p_ticket ->> 'capability', 'UTF8')), 'hex')))
$$;
create function pg_temp.key_complete(p_ticket jsonb, p_text text, p_hint text default '…abcd', p_key_id text default 'vault-root-1')
returns jsonb language sql as $$
	select pg_temp.cis_broker(format('select public.qorpera_complete_claude_key_save(''12680000-0000-4000-8000-000000000040'',
		repeat(''c'', 64), %L, %L, %L, encode(%L::bytea, ''base64''), encode(sha256(%L::bytea), ''hex''), %L, true)',
		p_ticket ->> 'ticketId', encode(sha256(convert_to(p_ticket ->> 'capability', 'UTF8')), 'hex'), p_key_id, p_text, p_text, p_hint))
$$;
create function pg_temp.key_save(p_user uuid, p_cap bigint default 5000, p_use boolean default true, p_replace boolean default false)
returns uuid language plpgsql as $$
declare v jsonb := pg_temp.key_begin(p_user, p_cap, p_use, p_replace); v_done jsonb;
begin
	v_done := pg_temp.key_complete(v, 'sealed-' || (v ->> 'ticketId'));
	perform pg_temp.base_assert(v_done ->> 'schema' = 'qorpera.claude-key-saved/v1', 'the key is saved: ' || v_done::text);
	return (v_done ->> 'loginId')::uuid;
end $$;
create function pg_temp.key_login(p_id uuid) returns public.qorpera_claude_logins language sql as $$
	select * from public.qorpera_claude_logins where id = p_id
$$;
create function pg_temp.key_row(p_id uuid) returns public.qorpera_claude_keys language sql as $$
	select * from public.qorpera_claude_keys where login_id = p_id
$$;
create function pg_temp.key_list(p_user uuid) returns jsonb language sql as $$
	select pg_temp.cis_member(p_user, format('select public.qorpera_list_claude_logins(%L)', pg_temp.clp_company()))
$$;
create function pg_temp.key_card(p_user uuid, p_login uuid) returns jsonb language sql as $$
	select item from jsonb_array_elements(pg_temp.key_list(p_user) -> 'logins') as item where item ->> 'loginId' = p_login::text
$$;
create function pg_temp.key_spent(p_login uuid, p_microusd bigint, p_month text default null) returns void language sql as $$
	update public.qorpera_claude_keys set month_spend_microusd = p_microusd,
		spend_month = coalesce(p_month, to_char(timezone('UTC', clock_timestamp()), 'YYYY-MM')) where login_id = p_login
$$;

create function pg_temp.key_open(p_binding jsonb) returns jsonb language sql as $$
	select pg_temp.cis_broker(format('select public.qorpera_open_claude_login_for_run(''12680000-0000-4000-8000-000000000040'',
		repeat(''c'', 64), %L)', p_binding - array['provider', 'nativeHarness', 'model', 'worker', 'surfaceLease']))
$$;

create function pg_temp.cis_start(p_user uuid, p_title text) returns uuid language sql as $$
	select (pg_temp.cis_member(p_user, format('select public.qorpera_start_surface_session(%L, %L, %L)', pg_temp.cis('shop'),
		'Please ' || p_title, p_title)) ->> 'id')::uuid
$$;
create function pg_temp.cis_reply(p_user uuid, p_session uuid, p_text text) returns text language sql as $$
	select pg_temp.cis_member_error(p_user, format('select public.qorpera_reply_surface_session(%L, %L)', p_session, p_text))
$$;
create function pg_temp.cis_binding(p_session uuid) returns uuid language sql as $$
	select claude_binding_id from public.qorpera_surface_sessions where id = p_session
$$;
create function pg_temp.cis_automation(p_id uuid) returns public.qorpera_surface_automations language sql as $$
	select * from public.qorpera_surface_automations where id = p_id
$$;
create function pg_temp.key_coding(p_user uuid, p_model text) returns void language sql as $$
	insert into public.qorpera_member_default_models(user_id, coding_model) values (p_user, p_model)
	on conflict (user_id) do update set coding_model = excluded.coding_model
$$;
create function pg_temp.key_helper(p_binding jsonb, p_name text, p_species text default 'in-house', p_harness text default null)
returns jsonb language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid(); v jsonb;
begin
	v := pg_temp.cwf_dispatch(p_binding, p_name, pg_temp.cwf_brief(v_id, p_species, p_harness));
	return coalesce(to_jsonb(pg_temp.c4_worker(v_id)), '{}'::jsonb) || jsonb_build_object('problem', pg_temp.cwf_problem(v));
end $$;
create function pg_temp.key_agent_session(p_binding jsonb, p_title text) returns jsonb language plpgsql as $$
declare v uuid; v_queued jsonb; v_worker public.qorpera_runtime_workers;
begin
	v := (pg_temp.cis_host(p_binding, 'qorpera_native_surface_start_session', jsonb_build_object('p_surface_id', pg_temp.cis('shop'),
		'p_prompt', p_title, 'p_title', p_title)) ->> 'sessionId')::uuid;
	v_queued := pg_temp.cis_enqueue(v);
	v_worker := pg_temp.c4_worker((v_queued ->> 'workerId')::uuid);
	return jsonb_build_object('session', v, 'status', v_queued ->> 'status', 'reason', v_queued ->> 'reason', 'harness',
		(select harness from public.qorpera_coding_sessions where worker_id = v_worker.id), 'login', v_worker.claude_login_id,
		'worker', v_worker.id);
end $$;
create function pg_temp.key_listens(p_binding jsonb, p_kind text) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_wake_occurrences set source_kind = p_kind where run_id = (p_binding ->> 'runId')::uuid;
	set local session_replication_role = origin;
end $$;
create function pg_temp.key_automation(p_user uuid, p_title text) returns uuid language sql as $$
	select (pg_temp.cis_member(p_user, format('select public.qorpera_create_surface_automation(%L, %L, ''Check it'')',
		pg_temp.clp_company(), p_title)) ->> 'id')::uuid
$$;
create function pg_temp.key_use(p_user uuid, p_login uuid, p_costs boolean) returns text language sql as $$
	select pg_temp.cis_member_error(p_user, format('select public.qorpera_use_claude_login(%L, %L)', p_login, p_costs))
$$;

insert into auth.users(id, email, raw_user_meta_data) values (pg_temp.key_kim(), 'kim@example.test', '{"full_name":"Kim","name":"Kim","display_name":"Kim"}');
insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
values (pg_temp.clp_company(), pg_temp.key_kim(), 'kim@example.test', 'Kim', 'contributor');

savepoint key_first;
do $$
declare v_kim constant uuid := pg_temp.key_kim(); v jsonb; v_done jsonb; v_text text; v_key uuid; v_next uuid; v_case record; v_role text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_claude_keys', 'select')
			and not has_table_privilege(v_role, 'public.qorpera_claude_key_tickets', 'select'), '1: no client role reads a key: ' || v_role);
	end loop;
	perform pg_temp.base_assert(not has_function_privilege('authenticated', 'public.qorpera_complete_claude_key_save(uuid,text,uuid,text,text,text,text,text,boolean)', 'execute')
		and not has_function_privilege('service_role', 'public.qorpera_complete_claude_key_save(uuid,text,uuid,text,text,text,text,text,boolean)', 'execute'),
		'1: only the vault completes a save');
	foreach v_text in array array['provider_account_email = ''a@example.test''', 'renewal_token = extensions.gen_random_uuid(), renewal_until = now()',
		'usage_read_at = now()', 'last_reset = ''{}'''] loop
		perform pg_temp.base_assert(pg_temp.clp_state('update public.qorpera_claude_logins set kind = ''api_key'', sign_in_session_id = null,
			provider_account_email = null, usage = null, usage_read_at = null, resets = null, last_reset = null') = 'ok', '1: a key row is legal');
		perform pg_temp.base_assert(pg_temp.clp_state('update public.qorpera_claude_logins set kind = ''api_key'', ' || v_text) = '23514',
			'1: a key has no ' || v_text);
	end loop;

	foreach v_text in array array['engine', 'keys', 'logins', 'vault', 'viewer'] loop
		begin
			perform pg_temp.key_switch(v_text <> 'engine', v_text <> 'keys');
			if v_text = 'logins' then update public.qorpera_account_model_login_settings set enabled = false; end if;
			if v_text = 'vault' then update public.qorpera_cloud_secret_broker_principals set status = 'retired', retired_at = now(); end if;
			if v_text = 'viewer' then update public.qorpera_profile_members set role = 'viewer' where user_id = v_kim; end if;
			perform pg_temp.base_assert(not (pg_temp.key_list(v_kim) ->> 'keyOpen')::boolean, '2: not open without: ' || v_text);
			v_done := to_jsonb(pg_temp.cis_error(format('select pg_temp.key_begin(%L, 5000, true)', v_kim)));
			perform pg_temp.base_assert(v_done #>> '{}' like case v_text when 'viewer' then '42501%' else '55000%' end, '2: nor saved: ' || v_done::text);
			raise exception 'key-undo';
		exception when raise_exception then if sqlerrm <> 'key-undo' then raise; end if;
		end;
	end loop;
	perform pg_temp.key_switch(true, true);
	v := pg_temp.key_list(v_kim);
	perform pg_temp.base_assert((v ->> 'keyOpen')::boolean and not (v ->> 'signInOpen')::boolean and v -> 'logins' = '[]'::jsonb,
		'3: a member who may not sign in to a plan may save a key: ' || v::text);
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_sign_in(%L, ''kim@example.test'')', v_kim)) <> 'ok',
		'3: and the plan sign-in stays closed');

	for v_case in select * from (values ('null, false, true', 'neither'), ('5000, true, true', 'both'), ('99, false, true', 'too little'),
		('10000001, false, true', 'too much'), ('5000, false, null', 'no word on use')) as listed(args, name) loop
		v_text := pg_temp.cis_member_error(v_kim, format('select public.qorpera_begin_claude_key_save(%L, %s)', pg_temp.clp_company(), v_case.args));
		perform pg_temp.base_assert(v_text like '22023%', '4: ' || v_case.name || ': ' || v_text);
	end loop;

	v := pg_temp.key_begin(v_kim, 5000, false);
	perform pg_temp.base_assert((select array_agg(key order by key) from jsonb_object_keys(v) as key)
		= array['capability', 'expiresAt', 'profileId', 'schema', 'serviceOrigin', 'ticketId'] and v ->> 'schema' = 'qorpera.claude-key-ticket/v1',
		'4: a ticket: ' || (v - 'capability')::text);
	v_done := pg_temp.key_describe(v);
	perform pg_temp.base_assert((select array_agg(key order by key) from jsonb_object_keys(v_done) as key)
		= array['claudeLoginId', 'expiresAt', 'keyId', 'ownerUserId', 'profileId', 'schema', 'ticketId']
		and v_done ->> 'schema' = 'qorpera.claude-key-ticket-description/v1' and v_done ->> 'ownerUserId' = v_kim::text
		and v_done ->> 'keyId' = 'vault-root-1', '4: described: ' || v_done::text);
	v_key := (v_done ->> 'claudeLoginId')::uuid;
	foreach v_text in array array['left', 'viewer', 'switch', 'vault'] loop
		begin
			case v_text when 'left' then delete from public.qorpera_profile_members where user_id = v_kim;
				when 'viewer' then update public.qorpera_profile_members set role = 'viewer' where user_id = v_kim;
				when 'switch' then perform pg_temp.key_switch(true, false);
				else update public.qorpera_cloud_secret_broker_principals set key_id = 'vault-root-9'; end case;
			perform pg_temp.base_assert(pg_temp.key_describe(v) ->> 'error' = '42501' and pg_temp.key_complete(v, 'sealed') ->> 'error' = '42501',
				'4: checked again at the end: ' || v_text);
			raise exception 'key-undo';
		exception when raise_exception then if sqlerrm <> 'key-undo' then raise; end if;
		end;
	end loop;
	perform pg_temp.base_assert(pg_temp.key_describe(v || '{"capability":"00"}') ->> 'error' = '42501'
		and pg_temp.key_complete(v, 'sealed', 'sk-ant-api03-abcd') ->> 'error' = '22023'
		and pg_temp.key_complete(v, 'sealed', '…abcd', 'vault-root-2') ->> 'error' = '22023', '4: and what is sent is checked');
	v_done := pg_temp.key_complete(v, 'sealed-1');
	perform pg_temp.base_assert(v_done = jsonb_build_object('schema', 'qorpera.claude-key-saved/v1', 'loginId', v_key, 'keyHint', '…abcd'),
		'4: saved: ' || v_done::text);
	perform pg_temp.base_assert(pg_temp.key_complete(v, 'sealed-1') = v_done and pg_temp.key_complete(v, 'sealed-1') = v_done and pg_temp.key_complete(v, 'sealed-2') ->> 'error' = '55000'
		and pg_temp.key_describe(v) ->> 'error' = '42501', '4: repeatable with the same key only');
	v := pg_temp.key_card(v_kim, v_key);
	perform pg_temp.base_assert(v @> jsonb_build_object('kind', 'api_key', 'keyHint', '…abcd', 'monthlyCapCents', 5000, 'monthSpendMicrousd', 0,
		'hold', null, 'trouble', null, 'status', 'active', 'inUse', false, 'providerAccountEmail', null, 'usage', null, 'usedUpUntil', null),
		'8: its card, and nothing is In use: ' || v::text);
	set constraints public.qorpera_claude_logins_in_use_held immediate;
	set constraints public.qorpera_claude_logins_in_use_held deferred;

	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.key_begin(%L, null, true)', v_kim)) like '23505%', '4: one key per member');
	perform pg_temp.key_spent(v_key, 7000000);
	update public.qorpera_claude_keys set hold_until = clock_timestamp() + interval '6 hours', hold_reason = 'credit' where login_id = v_key;
	v := pg_temp.key_begin(v_kim, null, false, true);
	v_done := pg_temp.key_begin(v_kim, 9000, true, true);
	v_next := (pg_temp.key_complete(v_done, 'sealed-3') ->> 'loginId')::uuid;
	perform pg_temp.base_assert((pg_temp.key_login(v_key)).status = 'revoked' and (pg_temp.key_login(v_key)).encrypted_envelope is null
		and (pg_temp.key_login(v_key)).replaced_by = v_next and not (pg_temp.key_login(v_next)).in_use
		and (pg_temp.key_row(v_next)).monthly_cap_cents = 5000 and (pg_temp.key_row(v_next)).month_spend_microusd = 7000000
		and (pg_temp.key_row(v_next)).hold_until is null, '4: replaced, with the month and the limit and without the hold, and an old page neither raises the one nor takes it into use');
	perform pg_temp.base_assert(pg_temp.key_complete(v, 'sealed-4') ->> 'error' = '55000', '4: another tab''s ticket replaces nothing it did not name');
	perform pg_temp.base_assert(public.qorpera_claude_key_remaining(v_next) = 43000000, '15: what is left');
	perform pg_temp.cis_member(v_kim, format('select public.qorpera_use_claude_login(%L, true)', v_next));
	v := pg_temp.key_begin(v_kim, 5000, false, true);
	perform pg_temp.cis_member(v_kim, format('select public.qorpera_set_claude_key_cap(%L, null, true)', v_next));
	v_key := (pg_temp.key_complete(v, 'sealed-5') ->> 'loginId')::uuid;
	perform pg_temp.base_assert((pg_temp.key_login(v_key)).in_use and public.qorpera_claude_key_remaining(v_key) is null
		and pg_temp.key_card(v_kim, v_key) -> 'monthlyCapCents' = 'null'::jsonb, '4: a key in use stays in use when it is replaced, with the limit as it is then');
	perform pg_temp.cis_member(v_kim, format('select public.qorpera_sign_out_claude_login(%L)', v_key));
	v_text := pg_temp.cis_error(format('select pg_temp.key_begin(%L, null, false, true)', v_kim));
	perform pg_temp.base_assert(v_text like '55000 There is no Claude API key here to replace.%', 'L1: nothing to replace is no way to a key '
		|| 'without a limit: ' || v_text);
	v_next := pg_temp.key_save(v_kim, 5000, true);
	perform pg_temp.base_assert((pg_temp.key_row(v_next)).month_spend_microusd = 7000000 and (pg_temp.key_login(v_key)).replaced_by is null,
		'4: removing and adding a key does not start the month again');
	perform pg_temp.key_spent(v_next, 7000000, '2026-01');
	perform pg_temp.base_assert((pg_temp.key_card(v_kim, v_next) ->> 'monthSpendMicrousd')::bigint = 0, '4: another month''s spend is not this one''s');

	begin
		delete from auth.users where id = v_kim;
		perform pg_temp.base_assert(not exists (select 1 from public.qorpera_claude_keys) and not exists (select 1 from public.qorpera_claude_logins
			where id = v_next), '1: an account deleted while its key lives takes it along');
		raise exception 'key-undo';
	exception when raise_exception then if sqlerrm <> 'key-undo' then raise; end if;
	end;
	delete from public.qorpera_profile_members where user_id = v_kim;
	perform pg_temp.base_assert((pg_temp.key_login(v_next)).status = 'revoked' and (pg_temp.key_login(v_next)).encrypted_envelope is null,
		'1: who leaves their last company leaves no key behind');
	delete from auth.users where id = v_kim;
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_claude_keys) and not exists (select 1 from public.qorpera_claude_key_tickets),
		'1: and who is deleted takes everything along');
end $$;
rollback to savepoint key_first;

do $$
declare v_kim constant uuid := pg_temp.key_kim(); v_key uuid; v_next uuid; v_talk jsonb; v jsonb; v_binding uuid; v_worker uuid;
begin
	perform pg_temp.key_switch(true, true);
	v_key := pg_temp.key_save(v_kim, 5000, true);
	perform pg_temp.cis_default(v_kim, 'claude-opus-5-6');
	v_talk := pg_temp.cis_post(v_kim, pg_temp.cwf_alice(), 'Work on my key');
	v_binding := (pg_temp.cwf_run(v_talk)).sponsor_binding_id;
	perform pg_temp.base_assert(public.qorpera_binding_claude_key(v_binding) = v_key and (pg_temp.cwf_run(v_talk)).model_provider = 'anthropic'
		and (select version.billing_source = 'member_api_key' and version.authentication_mode = 'native_subscription'
			from public.qorpera_provider_connection_versions as version
			where version.connection_id = public.qorpera_sponsor_binding_connection(v_binding)),
		'3: a member''s conversation runs on their key: ' || to_jsonb(pg_temp.cwf_run(v_talk))::text);
	v := pg_temp.key_open(v_talk);
	perform pg_temp.base_assert(v ->> 'state' = 'open' and v ->> 'claudeLoginId' = v_key::text and v ->> 'kind' = 'api_key'
		and (v ->> 'remainingMicrousd')::bigint = 50000000, '15: opened as a key: ' || (v - 'encryptedEnvelopeBase64')::text);
	v_next := pg_temp.key_save(v_kim, 5000, true, true);
	perform pg_temp.base_assert(public.qorpera_binding_claude_key(v_binding) = v_next
		and (select status from public.qorpera_provider_connections where id = public.qorpera_sponsor_binding_connection(v_binding)) = 'active'
		and (select status from public.qorpera_runner_jobs where id = (v_talk ->> 'jobId')::uuid) = 'leased',
		'4: work goes on, on the key that replaced it');
	perform pg_temp.base_assert(pg_temp.key_open(v_talk) ->> 'claudeLoginId' = v_next::text, '4: which it opens');
	perform pg_temp.key_switch(true, false);
	v := pg_temp.key_open(v_talk);
	perform pg_temp.base_assert(v ->> 'error' = '42501' and public.qorpera_claude_binding_state(pg_temp.clp_company(), v_binding) ->> 'state' = 'off', '2: nor opened without the switch: ' || v::text);
end $$;
rollback to savepoint key_first;

do $$
declare v_owner constant uuid := pg_temp.clp_owner(); v_plan constant uuid := pg_temp.cwf_one(); v_key uuid; v_gpt jsonb; v jsonb; v_text text;
	v_wide uuid; v_offered uuid; v_routine uuid; v_left uuid; v_binding uuid; v_failed uuid; v_session uuid; v_state text; v_kind text;
begin
	perform pg_temp.key_switch(true, true);
	delete from public.qorpera_member_default_models where user_id = v_owner;
	v_gpt := pg_temp.crt_post_gpt(v_owner, pg_temp.cwf_alice(), 'On ChatGPT');
	v := pg_temp.key_helper(v_gpt, 'plan-helper');
	perform pg_temp.base_assert(v ->> 'claude_login_id' = v_plan::text, '6: a plan in use does the helper''s work, as before: ' || v::text);
	perform pg_temp.base_assert(public.qorpera_member_coding_default(pg_temp.clp_company(), v_owner) ->> 'harness' = 'claude-code',
		'6: and is the default for coding');
	v_wide := pg_temp.key_automation(v_owner, 'Wide');
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_set_automation_login(%L, true)', v_wide));
	v_routine := pg_temp.crt_new(pg_temp.crt_member(v_owner), 'mine');
	perform pg_temp.base_assert(pg_temp.crt_pick(v_owner, v_routine, true) = 'ok' and pg_temp.crt_login(v_routine) = v_plan, '5: a routine on the plan');
	v_left := pg_temp.crt_new(pg_temp.crt_member(v_owner), 'left');
	perform pg_temp.base_assert(pg_temp.crt_pick(v_owner, v_left, true) = 'ok', '5: and another');
	v_binding := (pg_temp.cis_automation(v_wide)).claude_binding_id;
	v_session := pg_temp.cis_start(v_owner, 'Mine');
	perform pg_temp.base_assert(pg_temp.cis_binding(v_session) = v_binding, '5: an Interface session on the plan');
	perform pg_temp.clp_pick(pg_temp.cwf_carol(), 'claude-opus-5-6');
	v := pg_temp.cis_member(v_owner, format('select public.qorpera_start_agent_first_run(%L, %L)', pg_temp.cwf_environment(), pg_temp.cwf_carol()));
	perform pg_temp.base_materialize();
	select run.id into strict v_failed from public.qorpera_execution_runs as run where run.source_id = (v ->> 'turnRequestId')::uuid;
	perform pg_temp.base_start(v_failed);
	perform pg_temp.c4_end_job(v_failed, 'failed');

	v_key := pg_temp.key_save(v_owner, 5000, false);
	perform pg_temp.base_assert(not (pg_temp.key_login(v_key)).in_use and (pg_temp.key_login(v_plan)).in_use, '4: saved without use');
	v_text := pg_temp.cis_member_error(v_owner, format('select public.qorpera_use_claude_login(p_login_id => %L)', v_key))
		|| pg_temp.cis_member_error(v_owner, format('select public.qorpera_sign_out_claude_login(p_login_id => %L, p_next_login_id => %L)', v_plan, v_key));
	perform pg_temp.base_assert(v_text = 'QRC05QRC05' and (pg_temp.key_login(v_plan)).in_use, '5: an old tab cannot move work to the key: ' || v_text);

	begin
		update public.qorpera_claude_logins set status = 'needs_sign_in', needs_sign_in_at = now() - interval '8 days', key_id = null,
			encrypted_envelope = null, envelope_sha256 = null where id = v_plan;
		perform pg_temp.cis_member(v_owner, format('select public.qorpera_sign_out_claude_login(%L)', login.id))
		from public.qorpera_claude_logins as login where login.owner_user_id = v_owner and login.kind = 'plan' and login.status = 'active';
		perform public.qorpera_end_unrenewed_claude_logins();
		set constraints public.qorpera_claude_logins_in_use_held immediate;
		perform pg_temp.base_assert((pg_temp.key_login(v_plan)).status = 'revoked' and not (pg_temp.key_login(v_key)).in_use,
			'5: a plan that ends leaves the key alone');
		perform pg_temp.base_assert(pg_temp.key_use(v_owner, v_key, false) = 'QRC05', '5: also from none, a key is taken only with the word');
		raise exception 'key-undo';
	exception when raise_exception then if sqlerrm <> 'key-undo' then raise; end if;
	end;
	set constraints public.qorpera_claude_logins_in_use_held deferred;
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_sign_out_claude_login(%L, p_none => true)', v_plan));
	perform pg_temp.base_assert(not (pg_temp.key_login(v_key)).in_use and (pg_temp.key_login(v_plan)).status = 'revoked', '5: signed out to none');
	perform pg_temp.base_assert(pg_temp.key_use(v_owner, v_key, true) = 'ok' and (pg_temp.key_login(v_key)).in_use, '5: the owner takes it, with the word');

	v := public.qorpera_member_coding_default(pg_temp.clp_company(), v_owner);
	perform pg_temp.base_assert(v ->> 'harness' = 'codex', '6: member_coding_default: ' || v::text);
	perform pg_temp.base_assert(public.qorpera_coding_claude_login(pg_temp.clp_company(), v_owner) is null, '6: coding_claude_login');
	v := public.qorpera_surface_resolve_coding_sponsor(pg_temp.clp_company(), pg_temp.cwf_environment(), v_owner, true, p_may_spend_key => true);
	perform pg_temp.base_assert(v ->> 'harness' = 'codex' and not v ? 'claudeLoginId', '6: surface_resolve_coding_sponsor: ' || v::text);
	v := pg_temp.key_helper(v_gpt, 'key-helper');
	perform pg_temp.base_assert(v ->> 'id' is not null and v ->> 'harness' is null and v ->> 'claude_login_id' is null,
		'6: claude_worker_default_login: a ChatGPT conversation''s helper stays there: ' || v::text);
	foreach v_kind in array array['in-house', 'coding'] loop
		v := pg_temp.key_helper(v_gpt, 'key-asked-' || v_kind, v_kind, 'claude-code');
		perform pg_temp.base_assert(v ->> 'id' is null and v ->> 'problem' like '%own Anthropic API key, which bills them.%Coding & working%',
			'6: claude_worker_member_problem, coding rules: an agent''s own wish is refused by the setting''s name: ' || v::text);
	end loop;
	v_text := pg_temp.clp_state(format('select public.qorpera_claude_worker_login(%L, %L)', pg_temp.clp_company(), v_owner));
	perform pg_temp.base_assert(v_text = '55000', '6: claude_worker_login: ' || v_text);
	perform pg_temp.base_assert(public.qorpera_coding_owner_problem(pg_temp.clp_company(), v_owner, 'claude-code',
		(pg_temp.cwf_run(v_gpt)).sponsor_binding_id) is not null, '6: coding_owner_problem');
	perform pg_temp.base_assert(public.qorpera_member_interface_payer(pg_temp.clp_company(), v_owner) is null, '6: member_interface_payer');
	begin
		update public.qorpera_claude_logins set status = 'needs_sign_in', needs_sign_in_at = now(), key_id = null, encrypted_envelope = null,
			envelope_sha256 = null where id = v_key;
		perform pg_temp.base_assert(public.qorpera_member_interface_payer(pg_temp.clp_company(), v_owner) is null,
			'6: member_interface_payer: a dead key stops nobody who codes on ChatGPT');
		raise exception 'key-undo';
	exception when raise_exception then if sqlerrm <> 'key-undo' then raise; end if;
	end;
	perform pg_temp.base_assert(not public.qorpera_member_routine_first_payer(pg_temp.clp_company(), v_owner, null)
		and public.qorpera_member_automation_payer(pg_temp.clp_company(), v_owner) is null, '6: member_routine_first_payer, with ChatGPT');
	begin
		set local session_replication_role = replica;
		update public.qorpera_provider_connections set status = 'disabled' where provider = 'openai';
		set local session_replication_role = origin;
		perform pg_temp.base_assert(not public.qorpera_member_routine_first_payer(pg_temp.clp_company(), v_owner, null)
			and public.qorpera_member_automation_payer(pg_temp.clp_company(), v_owner) is null
			and (pg_temp.crt_payer(v_owner) ->> 'available')::boolean and not (pg_temp.crt_payer(v_owner) ->> 'first')::boolean,
			'6: nor because nothing else can pay: it is only offered');
		raise exception 'key-undo';
	exception when raise_exception then if sqlerrm <> 'key-undo' then raise; end if;
	end;

	v_state := public.qorpera_claude_binding_state(pg_temp.clp_company(), v_binding) ->> 'state';
	perform pg_temp.base_assert(v_state = 'ended', '5: the plan''s work has ended: ' || v_state);
	perform pg_temp.base_assert(public.qorpera_surface_automation_claude_binding(pg_temp.cis_automation(v_wide)) is null
		and (pg_temp.cis_automation(v_wide)).claude_binding_id = v_binding, '5: surface_automation_claude_binding');
	update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute' where id = v_wide;
	perform pg_temp.cis_service('select public.qorpera_surface_claim_due_automations(16)');
	perform pg_temp.base_assert((pg_temp.cis_automation(v_wide)).claude_binding_id = v_binding, '5: a due automation does not move to the key');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_company_state_routine_payer(pg_temp.clp_company(), v_owner, v_binding)),
		'5: company_state_routine_payer');
	v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'mine', pg_temp.crt_file(v_routine) || '{"title":"Changed"}');
	perform pg_temp.base_assert(v_text <> 'saved' and pg_temp.crt_login(v_routine) = v_plan, '5: an edit does not move a routine to the key: ' || v_text);
	v_text := pg_temp.cis_member_error(v_owner, format('select to_jsonb(public.qorpera_toggle_automation(%L, true))', v_wide));
	perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_claude_binding_for_owner(%L, %L, %L)', pg_temp.clp_company(),
		v_owner, v_binding)) = 'QRC04' and pg_temp.cis_reply(v_owner, v_session, 'Go on') = 'QRC04'
		and pg_temp.cis_binding(v_session) = v_binding, '5: claude_binding_for_owner: a reply does not move the session: ' || v_text);
	v_text := pg_temp.cis_member_error(v_owner, format('select public.qorpera_resolve_failed_execution_run(%L, ''retry'')', v_failed));
	perform pg_temp.base_assert(v_text = 'QRC04', '5: resolve_failed_execution_run: ' || v_text);
	perform pg_temp.clp_pick(pg_temp.cwf_carol(), 'gpt-6.2-sol');
	v_offered := pg_temp.key_automation(pg_temp.cis_dana(), 'Offered');
	perform pg_temp.base_assert((pg_temp.cis_automation(v_offered)).claude_binding_id is not null, '5: Dana''s runs on her plan');
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_offer_surface_automation(%L, %L)', v_offered, v_owner));
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_answer_surface_automation_offer(%L, true)',
		(select id from public.qorpera_surface_automation_offers where automation_id = v_offered and status = 'open')));
	perform pg_temp.base_assert((pg_temp.cis_automation(v_offered)).owner_user_id = v_owner
		and (pg_temp.cis_automation(v_offered)).claude_binding_id is null, '5: answer_surface_automation_offer');
	v_text := pg_temp.crt_pick(v_owner, v_routine, true);
	perform pg_temp.base_assert(v_text = 'ok' and pg_temp.crt_login(v_routine) = v_key, '5: the owner''s own pick does move it: ' || v_text);
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_set_automation_login(%L, true)', v_wide));
	perform pg_temp.base_assert(public.qorpera_binding_claude_key((pg_temp.cis_automation(v_wide)).claude_binding_id) = v_key, '5: and an automation');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_company_state_routine_payer(pg_temp.clp_company(), v_owner, v_binding)),
		'5: company_state_routine_payer, also once the key works here');
	v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'left', pg_temp.crt_file(v_left) || '{"title":"Changed"}');
	perform pg_temp.base_assert(v_text like 'your Claude login cannot pay%' and pg_temp.crt_login(v_left) = v_plan,
		'5: which moves no routine left on the plan: ' || v_text);

	v := pg_temp.cis_member(v_owner, format('select public.qorpera_get_routine_payer(%L)', v_routine)) -> 'claude';
	perform pg_temp.base_assert(v @> '{"kind":"api_key","keyHint":"…abcd","holdReason":null}', '8: its owner is told: ' || v::text);
	v := pg_temp.crt_read(pg_temp.cis_dana(), v_routine) -> 'claude';
	perform pg_temp.base_assert(v ->> 'state' = 'ok' and not v ?| array['kind', 'keyHint', 'holdReason'], '8: a colleague is not: ' || v::text);
	perform pg_temp.base_assert(pg_temp.crt_payer(v_owner) @> '{"kind":"api_key","keyHint":"…abcd"}'
		and not pg_temp.crt_payer(pg_temp.cis_dana()) ? 'kind', '8: member_routine_payer, and a plan says nothing new');
	perform pg_temp.key_switch(true, false);
	perform pg_temp.base_assert(public.qorpera_claude_binding_state(pg_temp.clp_company(), (pg_temp.cis_automation(v_wide)).claude_binding_id) ->> 'state' = 'off'
		and public.qorpera_surface_automation_claude_binding(pg_temp.cis_automation(v_wide)) is null, '2: without the switch its work is off, not ended');
	v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'mine', pg_temp.crt_file(v_routine) || '{"title":"Changed"}');
	perform pg_temp.base_assert(v_text like 'Claude can''t pay for routines here right now%', '2: in those words: ' || v_text);
	perform pg_temp.base_assert(pg_temp.key_use(v_owner, v_key, true) like '42501%', '2: nor is it chosen');
end $$;
rollback to savepoint key_first;

do $$
declare v_owner constant uuid := pg_temp.clp_owner(); v_dana constant uuid := pg_temp.cis_dana(); v_key uuid; v_gpt jsonb; v_own jsonb; v_mate jsonb; v jsonb;
	v_text text; v_kind text; v_session uuid; v_id uuid; v_worker public.qorpera_runtime_workers; v_binding uuid; v_row public.qorpera_surface_sessions;
begin
	perform pg_temp.key_switch(true, true);
	delete from public.qorpera_member_default_models where user_id = v_owner;
	v_key := pg_temp.key_save(v_owner, 5000, true);
	perform pg_temp.key_coding(v_owner, 'claude-opus-5-6');
	v_gpt := pg_temp.crt_post_gpt(v_owner, pg_temp.cwf_alice(), 'On ChatGPT');
	v := pg_temp.key_helper(v_gpt, 'chosen-helper');
	perform pg_temp.base_assert(v ->> 'claude_login_id' = v_key::text and v ->> 'harness' = 'claude-code',
		'6: with Claude chosen for coding the key does the helper''s work: ' || v::text);
	v_id := (v ->> 'id')::uuid;
	v := pg_temp.key_helper(v_gpt, 'chosen-coding', 'coding', 'claude-code');
	perform pg_temp.base_assert(v ->> 'claude_login_id' = v_key::text, '6: and coding: ' || v::text);
	v := pg_temp.key_agent_session(v_gpt, 'Own agent');
	perform pg_temp.base_assert(v ->> 'login' = v_key::text and v ->> 'harness' = 'claude-code', '6: and what the owner''s own conversation '
		|| 'starts in an Interface: ' || v::text);
	v_row := pg_temp.cis_session((v ->> 'session')::uuid);
	v_own := v_gpt;

	foreach v_kind in array array['company-file', 'event', 'human-task', 'code-change', 'app-unhealthy', 'data-change'] loop
		begin
			perform pg_temp.key_listens(v_gpt, v_kind);
			perform pg_temp.base_assert(public.qorpera_run_asked_by((v_gpt ->> 'runId')::uuid) is null, '6: a listener: ' || v_kind);
			v_text := public.qorpera_claude_worker_member_problem(pg_temp.clp_company(), (v_gpt ->> 'runId')::uuid);
			perform pg_temp.base_assert(v_text like '%did not start with something%', '6: its helper is not the key''s: ' || v_text);
			perform pg_temp.base_assert(not public.qorpera_surface_may_spend_claude_key(v_row, v_owner),
				'6: nor is its Interface work: ' || v_kind);
			raise exception 'key-undo';
		exception when raise_exception then if sqlerrm <> 'key-undo' then raise; end if;
		end;
	end loop;
	begin
		perform pg_temp.cwf_end(v_gpt);
		v_mate := pg_temp.crt_post_gpt(v_owner, pg_temp.clp_bob(), 'A file changed');
		perform public.qorpera_folder_send_coworker_message(v_mate, pg_temp.cwf_carol(), 'key-note', 'Please look at the file.', true);
		v := pg_temp.cwf_go(pg_temp.clp_newest(pg_temp.cwf_carol()));
		perform public.qorpera_folder_send_coworker_message(v, pg_temp.cwf_alice(), 'key-note', 'Please have it done.', true);
		v_gpt := pg_temp.cwf_go(pg_temp.clp_newest(pg_temp.cwf_alice()));
		perform pg_temp.key_listens(v_mate, 'code-change');
		v := pg_temp.key_helper(v_gpt, 'listener-helper');
		perform pg_temp.base_assert(v ->> 'id' is not null and v ->> 'claude_login_id' is null, '6: a listener''s helper stays on ChatGPT: ' || v::text);
		v := pg_temp.key_helper(v_gpt, 'listener-coding', 'coding', 'claude-code');
		perform pg_temp.base_assert(v ->> 'id' is null and v ->> 'problem' like '%did not start with something%', '6: its coding: ' || v::text);
		v := pg_temp.key_helper(v_gpt, 'listener-codex', 'coding', 'codex');
		perform pg_temp.base_assert(v ->> 'id' is not null and v ->> 'claude_login_id' is null, '6: goes to Codex: ' || v::text);
		v := pg_temp.key_agent_session(v_gpt, 'By listener');
		perform pg_temp.base_assert(v ->> 'status' = 'enqueued' and v ->> 'login' is null and v ->> 'harness' = 'codex',
			'6: so does the Interface session it starts: ' || v::text);
		raise exception 'key-undo';
	exception when raise_exception then if sqlerrm <> 'key-undo' then raise; end if;
	end;

	v_gpt := v_own;
	v_mate := pg_temp.crt_post_company(pg_temp.cwf_member(), pg_temp.clp_bob(), 'A teammate asks');
	v := pg_temp.key_agent_session(v_mate, 'A teammate''s');
	perform pg_temp.base_assert(v ->> 'status' = 'enqueued' and v ->> 'login' is null and v ->> 'harness' = 'codex'
		and (pg_temp.c4_worker((v ->> 'worker')::uuid)).owner_user_id = v_owner,
		'6: an Interface session a teammate''s agent starts falls to the company''s owner, never to their key: ' || v::text);
	perform pg_temp.base_assert(public.qorpera_claude_worker_default_login(pg_temp.clp_company(), pg_temp.clp_bob(),
		(v_mate ->> 'runId')::uuid, pg_temp.cwf_member()) is null and public.qorpera_claude_worker_default_login(pg_temp.clp_company(),
		pg_temp.clp_bob(), (v_mate ->> 'runId')::uuid, v_owner) is null, '6: nor does a teammate''s helper');
	v_session := v_row.id;
	perform pg_temp.cis_service(format('select public.qorpera_native_surface_steer_session(%L, %L, ''Also this'', p_run_id => %L)',
		pg_temp.clp_company(), v_session, v_mate ->> 'runId'));
	v_row := pg_temp.cis_session(v_session);
	perform pg_temp.base_assert(v_row.steered_for_user_id is distinct from v_owner
		and not public.qorpera_surface_may_spend_claude_key(v_row, v_owner), '6: a turn a teammate''s agent asks for is not the owner''s');
	perform pg_temp.cis_service(format('select public.qorpera_native_surface_steer_session(%L, %L, ''And this'', p_run_id => %L)',
		pg_temp.clp_company(), v_session, v_gpt ->> 'runId'));
	perform pg_temp.base_assert(public.qorpera_surface_may_spend_claude_key(pg_temp.cis_session(v_session), v_owner), '6: one of their own is');
	v_text := pg_temp.cis_reply(v_owner, v_session, 'In person');
	perform pg_temp.base_assert(v_text = 'ok' and public.qorpera_surface_may_spend_claude_key(pg_temp.cis_session(v_session), v_owner)
		and not public.qorpera_surface_may_spend_claude_key(pg_temp.cis_session(v_session), v_dana), '6: a reply in person is: ' || v_text);
	v_id := pg_temp.cis_start(v_owner, 'In person');
	perform pg_temp.base_assert(public.qorpera_binding_claude_key(pg_temp.cis_binding(v_id)) = v_key,
		'6: and a session they start themselves');

	v := pg_temp.key_helper(v_gpt, 'dead-helper', 'in-house', 'claude-code');
	perform pg_temp.base_assert(v ->> 'claude_login_id' = v_key::text, '6: asked for by name: ' || v::text);
	update public.qorpera_claude_logins set status = 'needs_sign_in', needs_sign_in_at = now(), key_id = null, encrypted_envelope = null,
		envelope_sha256 = null where id = v_key;
	v := pg_temp.key_helper(v_gpt, 'dead-helper-2', 'in-house', 'claude-code');
	perform pg_temp.base_assert(v ->> 'problem' like '%own Anthropic API key no longer works%', '6: a dead key is named: ' || v::text);
	v_session := pg_temp.cis_sign_in(v_owner, 'fresh@example.test');
	perform pg_temp.base_assert(not (pg_temp.key_login(v_session)).in_use and (pg_temp.key_login(v_key)).in_use
		and (pg_temp.key_login(v_key)).status = 'needs_sign_in', '5: a new plan sign-in ends or replaces no key');
end $$;
rollback to savepoint key_first;

do $$
declare v_owner constant uuid := pg_temp.clp_owner(); v_key uuid; v_gpt jsonb; v jsonb; v_id uuid; v_run jsonb; v_other uuid; v_step text;
begin
	perform pg_temp.key_switch(true, true);
	v_key := pg_temp.key_save(v_owner, 5000, true);
	perform pg_temp.key_coding(v_owner, 'claude-opus-5-6');
	v_gpt := pg_temp.crt_post_gpt(v_owner, pg_temp.cwf_alice(), 'On ChatGPT');
	v := pg_temp.key_helper(v_gpt, 'held-helper');
	v_id := (v ->> 'id')::uuid;
	perform pg_temp.c4_drain();
	v_run := pg_temp.cwf_go(pg_temp.cwf_worker_wake(v_id));
	v := public.qorpera_claude_worker_fall_back(v_run, 'limit', '[]');
	perform pg_temp.base_assert(v ->> 'state' = 'kept' and (pg_temp.c4_worker(v_id)).claude_login_id = v_key,
		'6: a helper on a key never falls back to ChatGPT: ' || v::text);
	v := pg_temp.key_open(v_run);
	perform pg_temp.base_assert(v ->> 'claudeLoginId' = v_key::text and v ->> 'kind' = 'api_key', '3: it opens the key: '
		|| (v - 'encryptedEnvelopeBase64')::text);
	v := pg_temp.cis_broker(format('select public.qorpera_open_claude_login_for_seal_back(''12680000-0000-4000-8000-000000000040'',
		repeat(''c'', 64), %L)', v_run - array['provider', 'nativeHarness', 'model']));
	perform pg_temp.base_assert(v ->> 'error' = '42501', '7: nothing is sealed back: ' || v::text);
	v := pg_temp.cis_broker(format('select public.qorpera_seal_claude_login_back(''12680000-0000-4000-8000-000000000040'', repeat(''c'', 64),
		%L, %L, 1, %L, ''vault-root-1'', encode(''x''::bytea, ''base64''), encode(sha256(''x''::bytea), ''hex''))',
		v_run - array['provider', 'nativeHarness', 'model'], v_key, (pg_temp.key_login(v_key)).envelope_sha256));
	perform pg_temp.base_assert(v ->> 'error' = '42501' and (pg_temp.key_login(v_key)).version = 1, '7: in no way: ' || v::text);
	v := pg_temp.cis_broker(format('select public.qorpera_take_claude_login_renewal(''12680000-0000-4000-8000-000000000050'',
		repeat(''a'', 64), %L, ''open'')', v_key));
	perform pg_temp.base_assert(v -> 'renewal' = 'null'::jsonb and not (v ->> 'busy')::boolean, '7: a key is not renewed: ' || v::text);
	update public.qorpera_claude_logins set checked_at = clock_timestamp() where id <> v_key;
	v := pg_temp.cis_broker('select public.qorpera_take_idle_claude_login_renewal(''12680000-0000-4000-8000-000000000050'', repeat(''a'', 64))');
	perform pg_temp.base_assert(v -> 'renewal' = 'null'::jsonb, '7: nor looked at when idle: ' || v::text);
	perform pg_temp.base_assert(pg_temp.cis_member_error(v_owner, format('select public.qorpera_begin_claude_login_read(%L, %L, %L, %L, true, null)',
		pg_temp.clp_company(), v_key, extensions.gen_random_uuid(), repeat('0', 64))) like '55000%', '7: nor read');
	perform pg_temp.base_assert((pg_temp.key_list(v_owner) ->> 'readable')::boolean, '7: a plan beside it still is');
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_sign_out_claude_login(%L)', login.id))
	from public.qorpera_claude_logins as login where login.owner_user_id = v_owner and login.kind = 'plan' and login.status = 'active';
	perform pg_temp.base_assert(not (pg_temp.key_list(v_owner) ->> 'readable')::boolean, '7: a key alone is not');

	foreach v_step in array array['left', 'viewer'] loop
		begin
			if v_step = 'left' then
				set local session_replication_role = replica;
				delete from public.qorpera_profile_members where user_id = v_owner and profile_id = pg_temp.clp_company();
				set local session_replication_role = origin;
			else
				set local session_replication_role = replica;
				update public.qorpera_profile_members set role = 'viewer' where user_id = v_owner and profile_id = pg_temp.clp_company();
				set local session_replication_role = origin;
			end if;
			perform pg_temp.base_assert(public.qorpera_claude_login_run_refusal(pg_temp.key_login(v_key), pg_temp.clp_company()) = 'NOT_OPEN',
				'3: who has ' || v_step || ' opens no key, also for a run someone else pays');
			raise exception 'key-undo';
		exception when raise_exception then if sqlerrm <> 'key-undo' then raise; end if;
		end;
	end loop;
end $$;
rollback to savepoint key_first;

do $$
declare v_owner constant uuid := pg_temp.clp_owner(); v_dana constant uuid := pg_temp.cis_dana(); v_key uuid; v jsonb; v_talk jsonb; v_wide uuid;
	v_gpt jsonb; v_text text; v_plain jsonb;
begin
	perform pg_temp.key_switch(true, true);
	v_text := pg_temp.cis_member_error(v_dana, format('select public.qorpera_sign_out_claude_login(%L, p_none => true)', pg_temp.cis('login')));
	perform pg_temp.base_assert(v_text = 'ok', '5: a last plan is signed out as before: ' || v_text);
	perform pg_temp.cis_sign_in(v_dana, 'dana@example.test');
	v_plain := to_jsonb(pg_temp.cis_sign_in(v_dana, 'dana-2@example.test'));
	select to_jsonb(login.id) into v from public.qorpera_claude_logins as login where login.owner_user_id = v_dana and login.in_use;
	v_text := pg_temp.cis_member_error(v_dana, format('select public.qorpera_sign_out_claude_login(%L, p_none => true)', v #>> '{}'));
	perform pg_temp.base_assert(v_text like '55000 This Claude login is in use.%', '5: with plans only, the next is still chosen: ' || v_text);

	v_key := pg_temp.key_save(v_owner, 5000, true);
	perform pg_temp.cis_sign_in(v_owner, null);
	perform pg_temp.base_assert((pg_temp.key_login(v_key)).status = 'active' and (pg_temp.key_login(v_key)).in_use,
		'5: a plan sign-in with no email to read ends no key');
	perform pg_temp.cis_default(v_owner, 'claude-opus-5-6', 'claude-opus-5-6');
	v_talk := pg_temp.cis_post(v_owner, pg_temp.clp_bob(), 'On my key');
	perform pg_temp.base_assert(public.qorpera_binding_claude_key((pg_temp.cwf_run(v_talk)).sponsor_binding_id) = v_key, '6: a conversation on Claude is on the key');
	v := pg_temp.cwf_menu(pg_temp.clp_bob()) -> 'claude';
	perform pg_temp.base_assert(v @> '{"state":"ready","kind":"api_key","keyHint":"…abcd","holdReason":null}', '8: session model: ' || v::text);
	v := pg_temp.cwf_menu(pg_temp.clp_bob(), v_dana) -> 'claude';
	perform pg_temp.base_assert(not v ?| array['kind', 'keyHint', 'holdReason'], '8: not on a plan: ' || v::text);
	perform pg_temp.cwf_end(v_talk);
	v_gpt := pg_temp.crt_post_gpt(v_owner, pg_temp.cwf_alice(), 'On ChatGPT');
	v := pg_temp.key_helper(v_gpt, 'told-coding', 'coding', 'claude-code');
	perform pg_temp.base_claims('authenticated', v_owner);
	select public.qorpera_coding_session_view(session, worker) into v_talk from public.qorpera_coding_sessions as session
	join public.qorpera_runtime_workers as worker on worker.id = session.worker_id where worker.id = (v ->> 'id')::uuid;
	perform pg_temp.base_assert(v_talk @> '{"loginState":"ready","kind":"api_key","keyHint":"…abcd","holdReason":null,"holdUntil":null}',
		'8: coding session: ' || v_talk::text);
	perform pg_temp.base_claims('authenticated', v_dana);
	select public.qorpera_coding_session_view(session, worker) into v_talk from public.qorpera_coding_sessions as session
	join public.qorpera_runtime_workers as worker on worker.id = session.worker_id where worker.id = (v ->> 'id')::uuid;
	perform pg_temp.base_assert(not v_talk ?| array['kind', 'keyHint', 'holdReason', 'holdUntil'], '8: nothing of it for a colleague');
	perform pg_temp.base_claims('service_role');

	v_wide := pg_temp.key_automation(v_owner, 'Wide');
	perform pg_temp.base_assert(public.qorpera_binding_claude_key((pg_temp.cis_automation(v_wide)).claude_binding_id) = v_key,
		'6: with Claude chosen for conversations a new automation is on the key');
	perform pg_temp.key_switch(true, false);
	update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute' where id = v_wide;
	perform pg_temp.cis_service('select public.qorpera_surface_claim_due_automations(16)');
	perform public.qorpera_close_claude_notices();
	select to_jsonb(notice) into v from public.qorpera_member_notifications as notice where notice.user_id = v_owner
		and notice.subject ->> 'automationId' = v_wide::text order by notice.created_at desc limit 1;
	perform pg_temp.base_assert(v #>> '{subject,claude}' = 'off' and v -> 'acknowledged_at' = 'null'::jsonb,
		'2: its owner is told that it is off, and the notice stands while it is: ' || coalesce(v::text, 'none'));
	perform pg_temp.key_switch(true, true);
	perform public.qorpera_close_claude_notices();
	perform pg_temp.base_assert((select acknowledged_at is not null from public.qorpera_member_notifications where id = (v ->> 'id')::uuid),
		'2: until the switch is on again');
end $$;
rollback to savepoint key_first;

create function pg_temp.key_change(p_session uuid, p_title text, p_head text) returns uuid language sql as $$
	select pg_temp.cis_change(p_session, p_title, p_head, 'src/a.ts', true)
$$;
create function pg_temp.key_look(p_user uuid, p_changes uuid[], p_press boolean) returns jsonb language sql as $$
	select pg_temp.cis_member(p_user, format('select public.qorpera_ensure_surface_reconciliation(%L, %L::uuid[], array[''src/a.ts''], %L)',
		pg_temp.cis('shop'), p_changes, p_press))
$$;
create function pg_temp.key_escalation(p_session uuid) returns jsonb language plpgsql as $$
begin
	perform public.qorpera_surface_emit_cofounder_escalation(p_session, 'needs_input', 'Which colour?');
	return pg_temp.cwf_go(pg_temp.cis_escalation(p_session));
end $$;
do $$
declare v_owner constant uuid := pg_temp.clp_owner(); v_key uuid; v_mate jsonb; v_own jsonb; v jsonb; v_theirs uuid; v_mine uuid; v_changes uuid[];
	v_repair public.qorpera_surface_sessions; v_text text; v_worker public.qorpera_runtime_workers; v_wake jsonb;
begin
	perform pg_temp.key_switch(true, true);
	delete from public.qorpera_member_default_models where user_id = v_owner;
	v_key := pg_temp.key_save(v_owner, 5000, true);
	perform pg_temp.key_coding(v_owner, 'claude-opus-5-6');
	v_mate := pg_temp.crt_post_company(pg_temp.cwf_member(), pg_temp.clp_bob(), 'A teammate asks');
	v := pg_temp.key_agent_session(v_mate, 'Theirs');
	v_theirs := (v ->> 'session')::uuid;
	v_changes := array[pg_temp.key_change(v_theirs, 'One', '2'), pg_temp.key_change(v_theirs, 'Two', '3')];

	begin
		perform public.qorpera_surface_enqueue_silent_reconciliation(pg_temp.cis('shop')::uuid, v_changes, array['src/a.ts'], null, true, false, false);
		select * into strict v_repair from public.qorpera_surface_sessions where is_internal;
		perform pg_temp.base_assert(v_repair.created_by_user_id = v_owner and v_repair.turn_requested_by_user_id = v_owner
			and v_repair.claude_binding_id is null and public.qorpera_surface_turn_member_initiated(v_repair),
			'K4: a repair nobody asked for falls to the owner: ' || to_jsonb(v_repair)::text);
		v := pg_temp.cis_enqueue(v_repair.id);
		v_worker := pg_temp.c4_worker((v ->> 'workerId')::uuid);
		perform pg_temp.base_assert(v ->> 'status' = 'enqueued' and v_worker.owner_user_id = v_owner and v_worker.claude_login_id is null,
			'K4: and their key does not do it: ' || to_jsonb(v_worker)::text);
		raise exception 'key-undo';
	exception when raise_exception then if sqlerrm <> 'key-undo' then raise; end if;
	end;
	begin
		perform pg_temp.key_look(v_owner, v_changes, false);
		select * into strict v_repair from public.qorpera_surface_sessions where is_internal;
		v := pg_temp.cis_enqueue(v_repair.id);
		perform pg_temp.base_assert(v ->> 'status' = 'enqueued' and (pg_temp.c4_worker((v ->> 'workerId')::uuid)).claude_login_id is null,
			'K4: nor when they only open the preview: ' || v::text);
		raise exception 'key-undo';
	exception when raise_exception then if sqlerrm <> 'key-undo' then raise; end if;
	end;
	begin
		perform pg_temp.key_look(v_owner, v_changes, true);
		select * into strict v_repair from public.qorpera_surface_sessions where is_internal;
		perform pg_temp.base_assert(public.qorpera_binding_claude_key(v_repair.claude_binding_id) = v_key, 'K4: a press of theirs is theirs: '
			|| to_jsonb(v_repair)::text);
		raise exception 'key-undo';
	exception when raise_exception then if sqlerrm <> 'key-undo' then raise; end if;
	end;

	begin
		v_wake := pg_temp.key_escalation(v_theirs);
		perform pg_temp.base_assert((pg_temp.cwf_run(v_wake)).requested_by_user_id = v_owner
			and public.qorpera_run_asked_by((v_wake ->> 'runId')::uuid) is null, 'K4: the Co-Founder''s look at a teammate''s session falls to '
			|| 'the owner, who did not ask: ' || to_jsonb(pg_temp.cwf_run(v_wake))::text);
		v_text := public.qorpera_claude_worker_member_problem(pg_temp.clp_company(), (v_wake ->> 'runId')::uuid);
		perform pg_temp.base_assert(v_text like '%did not start with something%', 'K4: so its helpers are not the key''s: ' || coalesce(v_text, 'none'));
		v := pg_temp.key_agent_session(v_wake, 'From the look');
		perform pg_temp.base_assert(v ->> 'status' = 'enqueued' and v ->> 'login' is null, 'K4: nor a session it starts: ' || v::text);
		perform pg_temp.cis_service(format('select public.qorpera_native_surface_steer_session(%L, %L, ''Blue'', p_run_id => %L)',
			pg_temp.clp_company(), v_theirs, v_wake ->> 'runId'));
		perform pg_temp.base_assert(not public.qorpera_surface_may_spend_claude_key(pg_temp.cis_session(v_theirs), v_owner),
			'K4: nor the turn it asks that session for');
		raise exception 'key-undo';
	exception when raise_exception then if sqlerrm <> 'key-undo' then raise; end if;
	end;
	v_own := pg_temp.crt_post_gpt(v_owner, pg_temp.cwf_alice(), 'On ChatGPT');
	v_mine := (pg_temp.key_agent_session(v_own, 'Mine') ->> 'session')::uuid;
	v_wake := pg_temp.key_escalation(v_mine);
	perform pg_temp.base_assert(public.qorpera_run_asked_by((v_wake ->> 'runId')::uuid) = v_owner, 'K4: a look at the owner''s own is theirs');
	perform pg_temp.cis_service(format('select public.qorpera_native_surface_steer_session(%L, %L, ''Blue'', p_run_id => %L)',
		pg_temp.clp_company(), v_mine, v_wake ->> 'runId'));
	perform pg_temp.base_assert(public.qorpera_surface_may_spend_claude_key(pg_temp.cis_session(v_mine), v_owner)
		and public.qorpera_run_asked_by((v_wake ->> 'runId')::uuid) = v_owner, 'K4: and so is the turn it asks it for');
end $$;
rollback to savepoint key_first;

create function pg_temp.key_change(p_session uuid, p_title text, p_head text) returns uuid language sql as $$
	select pg_temp.cis_change(p_session, p_title, p_head, 'src/a.ts', true)
$$;
create function pg_temp.key_look(p_user uuid, p_changes uuid[], p_press boolean) returns jsonb language sql as $$
	select pg_temp.cis_member(p_user, format('select public.qorpera_ensure_surface_reconciliation(%L, %L::uuid[], array[''src/a.ts''], %L)',
		pg_temp.cis('shop'), p_changes, p_press))
$$;
create function pg_temp.key_due(p_auto uuid) returns uuid language plpgsql as $$
declare v_session uuid; v jsonb; v_login uuid;
begin
	update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute' where id = p_auto;
	perform pg_temp.cis_service('select public.qorpera_surface_claim_due_automations(16)');
	select id into v_session from public.qorpera_surface_sessions where origin_ref ->> 'automationId' = p_auto::text
	order by created_at desc limit 1;
	perform pg_temp.base_assert(v_session is not null, 'its session is made: ' || to_jsonb(pg_temp.cis_automation(p_auto))::text);
	v := pg_temp.cis_enqueue(v_session);
	perform pg_temp.base_assert(v ->> 'status' = 'enqueued', 'and queued: ' || v::text);
	v_login := (pg_temp.c4_worker((v ->> 'workerId')::uuid)).claude_login_id;
	update public.qorpera_surface_sessions set state = 'discarded' where id = v_session;
	return v_login;
end $$;
do $$
declare v_owner constant uuid := pg_temp.clp_owner(); v_dana constant uuid := pg_temp.cis_dana(); v_key uuid; v jsonb; v_changes uuid[];
	v_plan uuid[]; v_auto uuid; v_plain uuid; v_row public.qorpera_surface_automations; v_note text;
begin
	perform pg_temp.key_switch(true, true);
	delete from public.qorpera_member_default_models where user_id = v_owner;
	v_key := pg_temp.key_save(v_owner, 5000, true);

	v := pg_temp.cis_member(v_owner, format('select public.qorpera_get_member_default_models(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(v ->> 'codingModel' = 'gpt-6.3-astra' and v -> 'storedCodingModel' = 'null'::jsonb
		and v -> 'codingModels' ? 'claude-opus-5-6', 'K21: with a key and no choice, coding shows what it runs on, and Claude can be chosen: ' || v::text);
	v := pg_temp.cis_member(v_dana, format('select public.qorpera_get_member_default_models(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(v ->> 'codingModel' = 'claude-opus-5-6' and v -> 'storedCodingModel' = 'null'::jsonb, 'K21: a plan as before: ' || v::text);
	perform pg_temp.key_coding(v_owner, 'claude-fable-5-2');
	v := pg_temp.cis_member(v_owner, format('select public.qorpera_get_member_default_models(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(v ->> 'codingModel' = 'claude-fable-5-2', 'K21: a choice is shown');

	v_changes := array[pg_temp.key_change(pg_temp.cis_start(v_owner, 'One'), 'One', '2'), pg_temp.key_change(pg_temp.cis_start(v_owner, 'Two'), 'Two', '3')];
	perform pg_temp.base_assert((select count(*) = 2 and bool_and(public.qorpera_binding_claude_key(session.claude_binding_id) = v_key)
		from public.qorpera_surface_changes as change join public.qorpera_surface_sessions as session on session.id = change.session_id
		where change.id = any(v_changes)), 'K6: two changes on the key');
	v := pg_temp.key_look(v_dana, v_changes, false);
	perform pg_temp.base_assert(v ->> 'status' = 'failed' and v ->> 'errorDetail' = 'These changes were made on a member''s own Claude account. '
		|| 'Combine them yourself to go on.' and not exists (select 1 from public.qorpera_surface_sessions where is_internal),
		'K6: a colleague''s look starts no work on it: ' || v::text);
	select body into v_note from public.qorpera_surface_session_messages where author_kind = 'system' and session_id in
		(select session_id from public.qorpera_surface_changes where id = any(v_changes)) order by created_at desc, id desc limit 1;
	perform pg_temp.base_assert(v_note like 'These changes overlap and were made on a member''s own Claude account%', 'K6: and says so: ' || v_note);
	perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_surface_enqueue_silent_reconciliation(%L, %L::uuid[],
		array[''src/a.ts''], null, false, true, false)', pg_temp.cis('shop'), v_changes)) = 'QSR01', 'K6: nor does the platform by itself');
	begin
		perform pg_temp.key_look(v_owner, v_changes, true);
		perform pg_temp.base_assert((select public.qorpera_binding_claude_key(claude_binding_id) = v_key from public.qorpera_surface_sessions
			where is_internal), 'K6: the owner''s press does');
		raise exception 'key-undo';
	exception when raise_exception then if sqlerrm <> 'key-undo' then raise; end if;
	end;
	v_plan := array[pg_temp.key_change(pg_temp.cis_start(v_dana, 'Three'), 'Three', '4'), pg_temp.key_change(pg_temp.cis_start(v_dana, 'Four'), 'Four', '5')];
	perform pg_temp.key_look(v_owner, v_plan, false);
	perform pg_temp.base_assert((select pg_temp.cis_paid(claude_binding_id) from public.qorpera_surface_sessions where is_internal),
		'K6: changes on a plan are combined as before');

	v_auto := (pg_temp.cis_member(v_dana, format('select public.qorpera_create_surface_automation(%L, ''Aimed'', ''Check it'',
		p_target_surface_slug => ''shop'')', pg_temp.clp_company())) ->> 'id')::uuid;
	v_plain := pg_temp.key_automation(v_dana, 'Wide');
	foreach v_auto in array array[v_auto, v_plain] loop
		perform pg_temp.cis_member(v_dana, format('select public.qorpera_offer_surface_automation(%L, %L)', v_auto, v_owner));
		v := pg_temp.cis_member(v_owner, format('select public.qorpera_answer_surface_automation_offer(%L, true)',
			(select id from public.qorpera_surface_automation_offers where automation_id = v_auto and status = 'open')));
		perform pg_temp.base_assert((v #>> '{automation,enabled}')::boolean = (v_auto = v_plain), 'K5: the answer says so: ' || v::text);
		v_row := pg_temp.cis_automation(v_auto);
		perform pg_temp.base_assert(v_row.owner_user_id = v_owner and v_row.claude_binding_id is null and v_row.enabled = (v_auto = v_plain)
			and (v_row.next_run_at is null) = (v_auto <> v_plain) and (v_row.status = 'paused') = (v_auto <> v_plain),
			'K5: one aimed at an Interface arrives switched off for who codes on a key: ' || to_jsonb(v_row)::text);
	end loop;
	select id into strict v_auto from public.qorpera_surface_automations where title = 'Aimed';
	perform pg_temp.cis_service('select public.qorpera_surface_claim_due_automations(16)');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_surface_sessions where origin_ref ->> 'automationId' = v_auto::text),
		'K5: so no run of it starts');
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_toggle_automation(%L, true)', v_auto));
	v_row := pg_temp.cis_automation(v_auto);
	perform pg_temp.base_assert(v_row.enabled and v_row.claude_binding_id is null and pg_temp.key_due(v_auto) is null,
		'L6: a colleague''s switch puts it on nobody''s key: ' || to_jsonb(v_row)::text);
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_update_surface_automation(%L, p_prompt => ''Something else'')', v_auto));
	perform pg_temp.base_assert(pg_temp.key_due(v_auto) is null, 'L6: nor what they write in it');
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_toggle_automation(%L, false)', v_auto));
	v := pg_temp.cis_member(v_owner, format('select public.qorpera_toggle_automation(%L, true)', v_auto));
	perform pg_temp.base_assert((v ->> 'enabled')::boolean and v -> 'claude' @> '{"own":true,"state":"ok","kind":"api_key","keyHint":"…abcd"}',
		'L6: the owner''s switch answers with what pays: ' || v::text);
	v_row := pg_temp.cis_automation(v_auto);
	perform pg_temp.base_assert(v_row.enabled and v_row.next_run_at is not null and public.qorpera_binding_claude_key(v_row.claude_binding_id) = v_key,
		'L6: the owner''s own does: ' || to_jsonb(v_row)::text);
	v_note := pg_temp.cis_member_error(v_dana, format('select public.qorpera_toggle_automation(%L, true)', v_auto))
		|| pg_temp.cis_member_error(v_dana, format('select public.qorpera_update_surface_automation(%L, p_prompt => ''Mine'')', v_auto));
	perform pg_temp.base_assert(v_note like '55000 This automation runs on%55000 This automation runs on%', 'L6: from then on only they change it: ' || v_note);
	perform pg_temp.base_assert(pg_temp.key_due(v_auto) = v_key, 'L6: and it runs on the key');

	v_auto := pg_temp.key_automation(v_owner, 'Aim later');
	perform pg_temp.base_assert((pg_temp.cis_automation(v_auto)).claude_binding_id is null, 'L5: one for the company, on ChatGPT');
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_update_surface_automation(%L, p_target_surface_slug => ''shop'')', v_auto));
	perform pg_temp.base_assert((pg_temp.cis_automation(v_auto)).target_surface_slug = 'shop' and (pg_temp.cis_automation(v_auto)).claude_binding_id is null,
		'L5: aiming it at an Interface puts it on no key');
	v_auto := (pg_temp.cis_member(v_owner, format('select public.qorpera_create_surface_automation(%L, ''Own'', ''Check it'',
		p_target_surface_slug => ''shop'')', pg_temp.clp_company())) ->> 'id')::uuid;
	perform pg_temp.base_assert(public.qorpera_binding_claude_key((pg_temp.cis_automation(v_auto)).claude_binding_id) = v_key,
		'L5: one they make themselves, aimed at an Interface, is on it');

	v_auto := (pg_temp.cis_member(v_dana, format('select public.qorpera_create_surface_automation(%L, ''Orphan'', ''Check it'',
		p_target_surface_slug => ''shop'')', pg_temp.clp_company())) ->> 'id')::uuid;
	update public.qorpera_profile_members set role = 'viewer' where user_id = v_dana and profile_id = pg_temp.clp_company();
	v_row := pg_temp.cis_automation(v_auto);
	perform pg_temp.base_assert(v_row.owner_user_id is null and v_row.enabled, 'L7: nobody owns it');
	v := pg_temp.cis_member(v_owner, format('select public.qorpera_offer_surface_automation(%L, %L)', v_auto, v_owner));
	perform pg_temp.base_assert((v ->> 'moved')::boolean and v #> '{automation,enabled}' = 'false'::jsonb, 'L7: the answer says it is off: ' || v::text);
	v_row := pg_temp.cis_automation(v_auto);
	perform pg_temp.base_assert(v_row.owner_user_id = v_owner and v_row.claude_binding_id is null and not v_row.enabled and v_row.status = 'paused'
		and v_row.next_run_at is null, 'L7: who takes it gets it switched off: ' || to_jsonb(v_row)::text);
end $$;

do $$
declare v_owner constant uuid := pg_temp.clp_owner(); v_key uuid; v_mate jsonb; v_talk jsonb; v jsonb; v_auto uuid; v_row public.qorpera_surface_automations;
	v_run jsonb; v_text text;
begin
	select id into strict v_key from public.qorpera_claude_logins where owner_user_id = v_owner and kind = 'api_key';
	v_mate := pg_temp.crt_post_company(pg_temp.cwf_member(), pg_temp.clp_bob(), 'A teammate asks');
	v := pg_temp.cis_host(v_mate, 'qorpera_native_surface_manage_automation', '{"p_action":"create","p_title":"Hourly","p_prompt":"Check the shop",
		"p_schedule_summary":"Every hour","p_target_surface_slug":"shop"}');
	v_auto := (v ->> 'id')::uuid;
	v_row := pg_temp.cis_automation(v_auto);
	perform pg_temp.base_assert(v_row.owner_user_id = v_owner and v_row.enabled and v_row.claude_binding_id is null,
		'L5: what a teammate''s agent schedules falls to the owner: ' || to_jsonb(v_row)::text);
	perform pg_temp.base_assert(pg_temp.key_due(v_auto) is null, 'L5: and never runs on their key');
	v := pg_temp.cis_host(v_mate, 'qorpera_native_surface_manage_automation', '{"p_action":"create","p_title":"Company-wide","p_prompt":"Look around",
		"p_schedule_summary":"Every hour"}');
	v_auto := (v ->> 'id')::uuid;
	v := pg_temp.cis_service(format('select public.qorpera_surface_trigger_automation(%L)', v_auto));
	perform pg_temp.base_assert(v ->> 'status' = 'started', 'L5: one for the company starts: ' || v::text);
	v_run := pg_temp.cwf_go((select wake from public.qorpera_wake_occurrences as wake where wake.id = (v ->> 'wakeId')::uuid));
	perform pg_temp.base_assert((pg_temp.cwf_run(v_run)).requested_by_user_id = v_owner and public.qorpera_run_asked_by((v_run ->> 'runId')::uuid) is null
		and public.qorpera_coding_claude_key_problem(pg_temp.clp_company(), v_owner, (v_run ->> 'runId')::uuid) is not null,
		'L5: its run is nobody''s own ask, so its coding is not the key''s');
	v := pg_temp.key_agent_session(v_run, 'From the schedule');
	perform pg_temp.base_assert(v ->> 'status' = 'enqueued' and v ->> 'login' is null, 'L5: nor a session it starts: ' || v::text);

	perform pg_temp.crt_conversation(v_owner, 'claude-opus-5-6');
	perform pg_temp.clp_pick(pg_temp.cwf_carol(), 'claude-opus-5-6');
	v_talk := pg_temp.cis_post(v_owner, pg_temp.cwf_carol(), 'On my key');
	perform pg_temp.base_assert(public.qorpera_binding_claude_key((pg_temp.cwf_run(v_talk)).sponsor_binding_id) = v_key, 'L5: a conversation on the key');
	v := pg_temp.cis_host(v_talk, 'qorpera_native_surface_manage_automation', '{"p_action":"create","p_title":"By my agent","p_prompt":"Check the shop",
		"p_schedule_summary":"Every hour","p_target_surface_slug":"shop"}');
	v_row := pg_temp.cis_automation((v ->> 'id')::uuid);
	perform pg_temp.base_assert(v_row.owner_user_id = v_owner and v_row.claude_binding_id is null and not v_row.enabled and v_row.next_run_at is null
		and v @> '{"enabled":false,"status":"paused"}', 'L5: an agent there schedules nothing on it: the owner switches it on: ' || v::text);
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_toggle_automation(%L, true)', v_row.id));
	perform pg_temp.base_assert(public.qorpera_binding_claude_key((pg_temp.cis_automation(v_row.id)).claude_binding_id) = v_key, 'L5: which puts it there');
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_toggle_automation(%L, false)', v_row.id));
	v_text := pg_temp.cis_host_error(v_talk, 'qorpera_native_surface_manage_automation', jsonb_build_object('p_action', 'update',
		'p_automation_id', v_row.id, 'p_enabled', true));
	perform pg_temp.base_assert(v_text like '55000 This automation runs on its owner''s own API key.%' and not (pg_temp.cis_automation(v_row.id)).enabled,
		'L5: nor does an agent switch it on again: ' || v_text);
end $$;
rollback to savepoint key_first;

do $$
declare v_owner constant uuid := pg_temp.clp_owner(); v_plan constant uuid := pg_temp.cwf_one(); v_key uuid; v_talk jsonb; v_gpt jsonb; v_failed jsonb;
	v jsonb; v_aimed uuid; v_wide uuid; v_off uuid; v_mission uuid; v_session uuid; v_loose jsonb; v_routine uuid; v_binding uuid; v_text text;
	v_row public.qorpera_surface_automations; v_wake public.qorpera_wake_occurrences; v_work constant text := 'QorperaOS/agents/alice/todos/onboarding/';
begin
	perform pg_temp.key_switch(true, true);
	delete from public.qorpera_member_default_models where user_id = v_owner;
	perform pg_temp.key_coding(v_owner, 'claude-opus-5-6');
	perform pg_temp.clp_pick(pg_temp.cwf_carol(), 'claude-opus-5-6');
	v_failed := pg_temp.cis_post(v_owner, pg_temp.cwf_carol(), 'Will fail');
	perform pg_temp.c4_end_job((v_failed ->> 'runId')::uuid, 'failed');
	perform pg_temp.clp_pick(pg_temp.cwf_alice(), 'claude-opus-5-6');
	v_talk := pg_temp.cis_post(v_owner, pg_temp.cwf_alice(), 'On my plan');
	v_binding := (pg_temp.cwf_run(v_talk)).sponsor_binding_id;
	perform pg_temp.base_assert(pg_temp.clp_login_of(v_binding) = v_plan, 'M: a conversation on the plan');
	v_aimed := (pg_temp.cis_host(v_talk, 'qorpera_native_surface_manage_automation', '{"p_action":"create","p_title":"Aimed","p_prompt":"Check it",
		"p_schedule_summary":"Every hour","p_target_surface_slug":"shop"}') ->> 'id')::uuid;
	v_wide := (pg_temp.cis_host(v_talk, 'qorpera_native_surface_manage_automation', '{"p_action":"create","p_title":"Wide","p_prompt":"Look around",
		"p_schedule_summary":"Every hour"}') ->> 'id')::uuid;
	v_off := (pg_temp.cis_host(v_talk, 'qorpera_native_surface_manage_automation', '{"p_action":"create","p_title":"Off","p_prompt":"Look around",
		"p_schedule_summary":"Every hour","p_enabled":false}') ->> 'id')::uuid;
	v_mission := (pg_temp.cis_host(v_talk, 'qorpera_native_mission_create', jsonb_build_object('p_title', 'Launch', 'p_goal', 'Launch it',
		'p_tasks', jsonb_build_array(
			jsonb_build_object('taskKey', 'api', 'title', 'API', 'prompt', 'Build it', 'surfaceId', pg_temp.cis('portal')),
			jsonb_build_object('taskKey', 'docs', 'title', 'Docs', 'prompt', 'Write it', 'surfaceId', pg_temp.cis('portal'),
				'dependsOnTaskKeys', '["api"]'::jsonb)))) ->> 'id')::uuid;
	v_session := (pg_temp.cis_host(v_talk, 'qorpera_native_surface_start_session', jsonb_build_object('p_surface_id', pg_temp.cis('shop'),
		'p_prompt', 'Hero', 'p_title', 'Hero')) ->> 'sessionId')::uuid;
	perform pg_temp.cis_enqueue(v_session);
	update public.qorpera_surface_sessions set state = 'needs_input' where id = v_session;
	v := pg_temp.key_helper(v_talk, 'plan-coding', 'coding', 'claude-code');
	perform pg_temp.base_assert(v ->> 'claude_login_id' = v_plan::text, 'M: coding on the plan: ' || v::text);
	v_routine := pg_temp.crt_new(pg_temp.c4_actor(v_talk), 'on-plan', '{}');
	perform pg_temp.base_assert(pg_temp.crt_login(v_routine) = v_plan, 'M: a routine on the plan');
	perform pg_temp.cwf_end(v_talk);

	perform pg_temp.clp_pick(pg_temp.cwf_alice(), 'gpt-6.2-sol');
	v_gpt := pg_temp.crt_post_gpt(v_owner, pg_temp.cwf_alice(), 'On ChatGPT');
	perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.cwf_run(v_gpt)).sponsor_binding_id) is null, 'M: a conversation on ChatGPT');
	v := pg_temp.key_helper(v_gpt, 'loose-coding', 'coding', 'claude-code');
	perform pg_temp.base_assert(v ->> 'claude_login_id' = v_plan::text, 'M: coding the plan does for ChatGPT: ' || v::text);
	v := pg_temp.key_helper(v_gpt, 'loose-helper', 'in-house', 'claude-code');
	perform pg_temp.base_assert(v ->> 'claude_login_id' = v_plan::text, 'M: and a helper: ' || v::text);
	v_loose := pg_temp.key_agent_session(v_gpt, 'Loose');
	perform pg_temp.base_assert(v_loose ->> 'login' = v_plan::text, 'M: and an Interface session: ' || v_loose::text);

	v_key := pg_temp.key_save(v_owner, 5000, true);
	perform pg_temp.base_assert((pg_temp.key_login(v_key)).in_use and (pg_temp.key_login(v_plan)).status = 'active', 'M: then the key is taken into use');
	set local session_replication_role = replica;
	update public.qorpera_runtime_workers set state = 'succeeded', reported_at = clock_timestamp(), result = '{"summary":"Done."}'
	where worker_key in ('loose-coding', 'loose-helper', 'plan-coding');
	set local session_replication_role = origin;
	foreach v_text in array array['loose-coding', 'loose-helper'] loop
		v := pg_temp.c4_followup(v_gpt, 'more-' || v_text, v_work || v_text, 'One more thing.');
		perform pg_temp.base_assert(pg_temp.cwf_problem(v) like case v_text when 'loose-coding' then 'This coding session runs on a Claude login%'
			else 'This worker runs on another Claude account%' end, 'M: a follow-up of ' || v_text || ' does not move it to the key: ' || v::text);
	end loop;
	perform pg_temp.cis_service(format('select public.qorpera_native_surface_steer_session(%L, %L, ''More'', p_run_id => %L)',
		pg_temp.clp_company(), v_loose ->> 'session', v_gpt ->> 'runId'));
	v := pg_temp.cis_enqueue((v_loose ->> 'session')::uuid);
	perform pg_temp.base_assert(v ->> 'status' = 'enqueued' and (pg_temp.c4_worker((v_loose ->> 'worker')::uuid)).claude_login_id = v_plan,
		'M: the next turn of that session stays on the plan: ' || v::text);
	begin
		update public.qorpera_surface_sessions set state = 'needs_input', lease_token = null where id = (v_loose ->> 'session')::uuid;
		perform pg_temp.cis_member(v_owner, format('select public.qorpera_sign_out_claude_login(%L)', v_plan));
		perform pg_temp.cis_service(format('select public.qorpera_native_surface_steer_session(%L, %L, ''More'', p_run_id => %L)',
			pg_temp.clp_company(), v_loose ->> 'session', v_gpt ->> 'runId'));
		v := pg_temp.cis_enqueue((v_loose ->> 'session')::uuid);
		perform pg_temp.base_assert(v ->> 'reason' = 'no_sponsor', 'M: and stops when that has gone: ' || v::text);
		raise exception 'key-undo';
	exception when raise_exception then if sqlerrm <> 'key-undo' then raise; end if;
	end;
	perform pg_temp.cwf_end(v_gpt);

	perform pg_temp.clp_pick(pg_temp.cwf_alice(), 'claude-opus-5-6');
	v_talk := pg_temp.cis_post(v_owner, pg_temp.cwf_alice(), 'On my key');
	perform pg_temp.base_assert(public.qorpera_binding_claude_key((pg_temp.cwf_run(v_talk)).sponsor_binding_id) = v_key, 'M: the conversation is on the key now');
	perform pg_temp.cis_host(v_talk, 'qorpera_native_surface_manage_automation', jsonb_build_object('p_action', 'update', 'p_automation_id', v_aimed,
		'p_title', 'Renamed'));
	perform pg_temp.cis_host(v_talk, 'qorpera_native_surface_manage_automation', jsonb_build_object('p_action', 'update', 'p_automation_id', v_wide,
		'p_prompt', 'Look twice', 'p_schedule_summary', 'Every 2 hours'));
	perform pg_temp.cis_host(v_talk, 'qorpera_native_surface_manage_automation', jsonb_build_object('p_action', 'update', 'p_automation_id', v_off,
		'p_enabled', true));
	perform pg_temp.base_assert((select count(*) = 3 and bool_and(claude_binding_id = v_binding and enabled) and bool_or(title = 'Renamed')
		and bool_or(prompt = 'Look twice') from public.qorpera_surface_automations where id in (v_aimed, v_wide, v_off)),
		'M2: an agent''s change on the key is saved and leaves each on the plan');
	foreach v_text in array array['qorpera_native_mission_add_tasks', 'qorpera_native_surface_start_session',
		'qorpera_native_spawn_cross_surface_session'] loop
		v_text := pg_temp.cis_host_error(v_talk, v_text, jsonb_build_object('p_mission_id', v_mission) || case v_text
			when 'qorpera_native_mission_add_tasks' then jsonb_build_object('p_tasks', jsonb_build_array(jsonb_build_object('taskKey', 'more',
				'title', 'More', 'prompt', 'Go on', 'surfaceId', pg_temp.cis('portal'))))
			when 'qorpera_native_surface_start_session' then jsonb_build_object('p_surface_id', pg_temp.cis('portal'), 'p_prompt', 'Go on',
				'p_title', 'More')
			else jsonb_build_object('p_source_surface_id', pg_temp.cis('shop'), 'p_target_surface_slug', 'portal', 'p_prompt', 'Go on') end);
		perform pg_temp.base_assert(v_text like '55000 This mission is not paid by the account this conversation runs on.%'
			and (select claude_binding_id = v_binding from public.qorpera_missions where id = v_mission), 'M3: a mission stays on the plan: ' || v_text);
	end loop;
	v_text := pg_temp.cis_service_error(format('select public.qorpera_native_surface_steer_session(%L, %L, ''Blue'', p_run_id => %L)',
		pg_temp.clp_company(), v_session, v_talk ->> 'runId'));
	perform pg_temp.base_assert(v_text like '55000 This session is not paid by the Claude login this conversation runs on.%'
		and pg_temp.cis_binding(v_session) = v_binding, 'M: so does an Interface session: ' || v_text);
	v_text := pg_temp.cis_reply(v_owner, v_session, 'Blue');
	perform pg_temp.base_assert(v_text = 'ok' and pg_temp.cis_binding(v_session) = v_binding, 'M: also when its owner replies: ' || v_text);
	v := pg_temp.c4_followup(v_talk, 'more-coding', v_work || 'plan-coding', 'One more thing.');
	perform pg_temp.base_assert(pg_temp.cwf_problem(v) like 'This conversation is on Claude and this coding session is not paid by that login.%'
		and (pg_temp.c4_worker((select id from public.qorpera_runtime_workers where worker_key = 'plan-coding'))).claude_login_id = v_plan,
		'M: and a coding session: ' || v::text);
	v_text := pg_temp.crt_save(pg_temp.c4_actor(v_talk), 'on-plan', pg_temp.crt_file(v_routine) || '{"title":"Renamed"}');
	perform pg_temp.base_assert(v_text = 'saved' and pg_temp.crt_login(v_routine) = v_plan, 'M: and a routine: ' || v_text);

	perform pg_temp.cis_member(v_owner, format('select to_jsonb(public.qorpera_retry_room_delivery(%L, %L, 1))', v_failed ->> 'runId', pg_temp.cwf_gpt()));
	v_wake := pg_temp.clp_newest(pg_temp.cwf_carol());
	perform pg_temp.base_assert(v_wake.run_id is distinct from (v_failed ->> 'runId')::uuid and v_wake.sponsor_binding_id = v_binding,
		'M: a failed answer tried again stays on the plan: ' || to_jsonb(v_wake)::text);

	update public.qorpera_session_models set updated_at = now() - interval '1 minute' where session_id = (pg_temp.cwf_run(v_talk)).session_id;
	v := pg_temp.cis_host(v_talk, 'qorpera_native_surface_manage_automation', '{"p_action":"create","p_title":"Mondays","p_prompt":"Look at the numbers",
		"p_schedule_summary":"Every hour"}');
	v_row := pg_temp.cis_automation((v ->> 'id')::uuid);
	perform pg_temp.base_assert(not v_row.enabled and v_row.status = 'paused' and v_row.next_run_at is null and v_row.target_surface_slug is null
		and public.qorpera_binding_claude_key(v_row.claude_binding_id) = v_key and v_row.claude_model is not null
		and v @> '{"enabled":false,"status":"paused"}', 'M0: one for the company arrives off, on the key: ' || to_jsonb(v_row)::text);
	v_text := pg_temp.cis_member_error(pg_temp.cis_dana(), format('select public.qorpera_toggle_automation(%L, true)', v_row.id));
	perform pg_temp.base_assert(v_text like '55000 This automation runs on%', 'M0: no colleague switches it on: ' || v_text);
	v := pg_temp.cis_member(v_owner, format('select public.qorpera_toggle_automation(%L, true)', v_row.id));
	perform pg_temp.base_assert((v ->> 'enabled')::boolean and v #>> '{claude,kind}' = 'api_key', 'M0: its owner does, on the key: ' || v::text);
	v := pg_temp.cis_service(format('select public.qorpera_surface_trigger_automation(%L)', v_row.id));
	perform pg_temp.base_assert(v ->> 'status' = 'started' and (select public.qorpera_binding_claude_key(sponsor_binding_id) = v_key
		from public.qorpera_wake_occurrences where id = (v ->> 'wakeId')::uuid), 'M0: which pays for its run: ' || v::text);
end $$;
rollback;
