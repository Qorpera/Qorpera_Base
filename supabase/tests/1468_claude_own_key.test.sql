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
	perform pg_temp.base_assert(pg_temp.key_complete(v, 'sealed-1') = v_done and pg_temp.key_complete(v, 'sealed-2') ->> 'error' = '55000'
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
		and (pg_temp.key_login(v_key)).replaced_by = v_next and (pg_temp.key_login(v_next)).in_use
		and (pg_temp.key_row(v_next)).monthly_cap_cents = 9000 and (pg_temp.key_row(v_next)).month_spend_microusd = 7000000
		and (pg_temp.key_row(v_next)).hold_until is null, '4: replaced, with the month and without the hold');
	perform pg_temp.base_assert(pg_temp.key_complete(v, 'sealed-4') ->> 'error' = '55000', '4: another tab''s ticket replaces nothing it did not name');
	perform pg_temp.base_assert(public.qorpera_claude_key_remaining(v_next) = 83000000, '15: what is left');
	v_key := pg_temp.key_save(v_kim, null, false, true);
	perform pg_temp.base_assert((pg_temp.key_login(v_key)).in_use and public.qorpera_claude_key_remaining(v_key) is null
		and pg_temp.key_card(v_kim, v_key) -> 'monthlyCapCents' = 'null'::jsonb, '4: a key in use stays in use when it is replaced, without a limit');
	perform pg_temp.cis_member(v_kim, format('select public.qorpera_sign_out_claude_login(%L)', v_key));
	v_next := pg_temp.key_save(v_kim, 5000, true);
	perform pg_temp.base_assert((pg_temp.key_row(v_next)).month_spend_microusd = 7000000 and (pg_temp.key_login(v_key)).replaced_by is null,
		'4: removing and adding a key does not start the month again');
	perform pg_temp.key_spent(v_next, 7000000, '2026-01');
	perform pg_temp.base_assert((pg_temp.key_card(v_kim, v_next) ->> 'monthSpendMicrousd')::bigint = 0, '4: another month''s spend is not this one''s');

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
	perform pg_temp.cis_default(v_kim, 'claude-opus-5-5');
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
rollback;
