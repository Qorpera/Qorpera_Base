-- @fixture 1462_claude_limits_and_sign_in.test.sql until "savepoint lim_limit;"

create function pg_temp.yk_try(p_user uuid, p_sql text) returns jsonb language plpgsql as $$
begin
	return pg_temp.lim_as(p_user, p_sql);
exception when others then
	perform pg_temp.base_claims('service_role');
	return jsonb_build_object('error', sqlstate);
end $$;
create function pg_temp.yk_session(p_capability text) returns uuid language sql as $$
	select (pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_begin_native_provider_login(%L, %L, %L, %L, ''anthropic'',
		''claude-code'', %L, 900)', pg_temp.clp_company(), extensions.gen_random_uuid(), extensions.gen_random_uuid(),
		(select id from public.qorpera_member_compute_identities where owner_user_id = pg_temp.clp_owner()
			and profile_id = pg_temp.clp_company()), p_capability)) ->> 'login_id')::uuid
$$;
create function pg_temp.yk_ask(p_session uuid, p_follows uuid, p_user uuid default pg_temp.clp_owner()) returns jsonb language sql as $$
	select pg_temp.yk_try(p_user, format('select public.qorpera_ask_claude_year_key(%L, %L, %L)', pg_temp.clp_company(), p_session, p_follows))
$$;
create function pg_temp.yk_described(p_session uuid, p_capability text) returns jsonb language sql as $$
	select pg_temp.lim_broker(format('select public.qorpera_describe_model_login_sign_in_v2(''12680000-0000-4000-8000-000000000040'',
		repeat(''c'', 64), %L, %L)', p_session, p_capability))
$$;
create function pg_temp.yk_complete(p_session uuid, p_capability text, p_email text default null) returns uuid language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid(); v jsonb;
begin
	v := pg_temp.lim_broker(format($q$select public.qorpera_complete_claude_login_sign_in('12680000-0000-4000-8000-000000000040',
		repeat('c', 64), %L, %L, %L, 'vault-root-1', encode(%L::bytea, 'base64'), encode(sha256(%L::bytea), 'hex'), null, %L)$q$,
		p_session, p_capability, v_id, 'key-' || v_id, 'key-' || v_id, p_email));
	perform pg_temp.base_assert(v ->> 'claudeLoginId' = v_id::text, 'the sign-in completes: ' || v::text);
	return v_id;
end $$;
create function pg_temp.yk_sign_in(p_follows uuid) returns uuid language plpgsql as $$
declare v_capability text := encode(extensions.gen_random_bytes(32), 'hex'); v_session uuid := pg_temp.yk_session(v_capability);
	v jsonb := pg_temp.yk_ask(v_session, p_follows);
begin
	perform pg_temp.base_assert(v ->> 'loginId' = v_session::text, 'a year-long key is asked for: ' || v::text);
	return pg_temp.yk_complete(v_session, v_capability);
end $$;
create function pg_temp.yk_listed(p_login uuid) returns jsonb language sql as $$
	select item from jsonb_array_elements(pg_temp.lim_as(pg_temp.clp_owner(),
		format('select public.qorpera_list_claude_logins(%L)', pg_temp.clp_company())) -> 'logins') as item where item ->> 'loginId' = p_login::text
$$;
create function pg_temp.yk_week(p_used numeric, p_reset timestamptz, p_at timestamptz default clock_timestamp()) returns jsonb language sql as $$
	select jsonb_build_object('observedAt', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), 'windows',
		jsonb_build_array(jsonb_build_object('id', 'seven_day', 'label', 'Weekly', 'usedPercent', p_used, 'resetAt',
			to_char(p_reset at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))))
$$;
create function pg_temp.yk_on_key(p_binding jsonb) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_native_provider_connection_leases set created_at = clock_timestamp() where id = (p_binding ->> 'leaseId')::uuid;
	set local session_replication_role = origin;
end $$;
create function pg_temp.yk_taken() returns jsonb language plpgsql as $$
declare v jsonb := '[]';
begin
	for v_round in 1..6 loop
		v := v || jsonb_build_array(pg_temp.lim_broker('select public.qorpera_take_idle_claude_login_renewal(
			''12680000-0000-4000-8000-000000000050'', repeat(''a'', 64))') -> 'claudeLoginId');
	end loop;
	return v;
end $$;

update public.qorpera_claude_logins set provider_account_email = 'first@example.test' where id = pg_temp.lim_one();

do $$
declare v_role text; v_name text; v_capability text := repeat('5', 64); v_session uuid := pg_temp.yk_session(v_capability); v jsonb;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		foreach v_name in array array['public.qorpera_claude_year_keys_enabled()', 'public.qorpera_note_claude_year_key_refused(uuid,timestamptz)',
			'public.qorpera_claude_week(jsonb)', 'public.qorpera_claude_year_key_heard()', 'public.qorpera_claude_year_key_over()',
			'public.qorpera_plan_reading_serves(public.qorpera_plan_shares,timestamptz)', 'public.qorpera_claude_year_key_room()',
			'public.qorpera_claude_year_key_doubted(public.qorpera_claude_logins,timestamptz)',
			'public.qorpera_claude_year_key_answered(uuid,jsonb,boolean,timestamptz)', 'public.qorpera_reckon_plan_rooms_again(uuid)',
			'public.qorpera_tell_claude_year_keys()'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, v_name, 'execute'), v_role || ' calls ' || v_name);
		end loop;
		perform pg_temp.base_assert(has_function_privilege(v_role, 'public.qorpera_ask_claude_year_key(uuid,uuid,uuid)', 'execute')
			= (v_role = 'authenticated'), 'only a signed-in member asks for a year-long key');
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_claude_year_key_settings', 'select'), v_role || ' reads the switch');
	end loop;
	perform pg_temp.base_assert(pg_temp.yk_ask(v_session, null) ->> 'error' = '42501', 'off: nobody asks for one');
	v := pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_list_claude_logins(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(not v ? 'yearKeys' and not (v #> '{logins,0}') ? 'validUntil', 'off: the page is told nothing of it: ' || v::text);
	perform pg_temp.base_assert(not pg_temp.yk_described(v_session, v_capability) ? 'yearKey', 'off: a sign-in is as it was');
end $$;

update public.qorpera_claude_year_key_settings set enabled = true;

do $$
declare v_capability text := repeat('6', 64); v_session uuid := pg_temp.yk_session(v_capability); v jsonb;
begin
	perform pg_temp.base_assert(not pg_temp.yk_described(v_session, v_capability) ? 'yearKey', 'on, and not asked for: a sign-in is as it was');
	perform pg_temp.base_assert(pg_temp.yk_ask(v_session, null, pg_temp.lim_other()) ->> 'error' = '42501', 'not for another member''s sign-in');
	perform pg_temp.base_assert(pg_temp.yk_ask(v_session, extensions.gen_random_uuid()) ->> 'error' = '42501', 'not in place of an unknown login');
	perform pg_temp.base_assert(pg_temp.yk_ask(extensions.gen_random_uuid(), null) ->> 'error' = '55000', 'not without a sign-in');
	perform pg_temp.base_assert(pg_temp.yk_ask(v_session, pg_temp.lim_one()) ->> 'loginId' = v_session::text
		and pg_temp.yk_ask(v_session, pg_temp.lim_one()) ->> 'loginId' = v_session::text, 'asking twice is asking once');
	perform pg_temp.base_assert(pg_temp.yk_ask(v_session, null) ->> 'error' = '55000', 'the login it takes the place of stays the same');
	perform pg_temp.base_assert(pg_temp.yk_described(v_session, v_capability) -> 'yearKey' = 'true', 'the vault is told');
	delete from public.qorpera_claude_sign_in_members where user_id = pg_temp.clp_owner();
	perform pg_temp.base_assert(pg_temp.yk_described(v_session, v_capability) ->> 'error' = '42501', 'the list of members still decides');
	insert into public.qorpera_claude_sign_in_members(user_id) values (pg_temp.clp_owner());
	update public.qorpera_native_provider_login_sessions set status = 'cancelled' where id = v_session;
end $$;

do $$
declare v_binding jsonb := pg_temp.lim('bob')::jsonb; v_old public.qorpera_claude_logins; v_new uuid; v_login public.qorpera_claude_logins;
	v_reset timestamptz := date_trunc('second', clock_timestamp()) + interval '3 days'; v jsonb; v_other integer; v_capability_purpose text;
begin
	insert into public.qorpera_plan_room_companies(profile_id) values (pg_temp.clp_company());
	perform public.qorpera_record_claude_run_usage(v_binding, pg_temp.yk_week(40, v_reset, clock_timestamp() - interval '5 minutes'));
	update public.qorpera_claude_logins set last_reset = '{"kind":"full"}' where id = pg_temp.lim_one();
	v := pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_set_plan_share(%L, %L, 60)', pg_temp.clp_company(), pg_temp.lim_one()));
	v_old := pg_temp.lim_login(pg_temp.lim_one());
	select count(*) into v_other from public.qorpera_claude_logins where status = 'active' and id <> v_old.id;

	v_new := pg_temp.yk_sign_in(v_old.id);
	v_login := pg_temp.lim_login(v_new);
	perform pg_temp.base_assert(v_login.kind = 'plan' and v_login.status = 'active' and v_login.in_use = v_old.in_use
		and v_login.provider_account_email = 'first@example.test' and v_login.usage = v_old.usage and v_login.resets is null
		and v_login.valid_until between clock_timestamp() + interval '364 days 23 hours' and clock_timestamp() + interval '365 days',
		'the key takes the login''s place, name and use, for a year: ' || (to_jsonb(v_login) - 'encrypted_envelope')::text);
	perform pg_temp.base_assert((pg_temp.lim_login(v_old.id)).status = 'revoked' and (pg_temp.lim_login(v_old.id)).encrypted_envelope is null,
		'the old login''s files are gone');
	perform pg_temp.base_assert((select count(*) from public.qorpera_claude_logins where status = 'active' and id <> v_new) = v_other,
		'no other login of the member is touched');
	perform pg_temp.base_assert(pg_temp.lim_pays(pg_temp.lim_run(v_binding)) = v_new, 'the chat stays on it');
	perform pg_temp.base_assert((select share_percent = 60 from public.qorpera_plan_shares where login_id = v_new)
		and (select used_percent = 40 from public.qorpera_plan_readings where login_id = v_new), 'so do the company''s share and the plan''s readings');
	v := pg_temp.yk_listed(v_new);
	perform pg_temp.base_assert((v ->> 'validUntil')::timestamptz = v_login.valid_until and v -> 'otherAccount' = 'false'
		and v ->> 'kind' = 'plan' and v ->> 'status' = 'active', 'the page shows until when: ' || v::text);

	v := pg_temp.lim_open(v_binding);
	perform pg_temp.base_assert(v ->> 'state' = 'open' and v ->> 'claudeLoginId' = v_new::text and not v ? 'kind', 'a run opens it: ' || v::text);
	update public.qorpera_claude_logins set checked_at = clock_timestamp() where valid_until is null and status = 'active';
	perform pg_temp.base_assert(pg_temp.yk_taken() = '[null,null,null,null,null,null]', 'the vault never takes it for a renewal: ' || pg_temp.yk_taken()::text);
	foreach v_capability_purpose in array array['open', 'poll', 'read'] loop
		v := pg_temp.lim_broker(format('select public.qorpera_take_claude_login_renewal(''12680000-0000-4000-8000-000000000050'',
			repeat(''a'', 64), %L, %L)', v_new, v_capability_purpose));
		perform pg_temp.base_assert(v -> 'renewal' = 'null' and v -> 'busy' = 'false', 'nor at a run''s ' || v_capability_purpose || ': ' || v::text);
	end loop;
	perform pg_temp.base_assert(pg_temp.clp_state(format('update public.qorpera_claude_logins set renewal_token = gen_random_uuid(),
		renewal_until = now() where id = %L', v_new)) = '23514', 'and nothing can lock it');
	perform pg_temp.lim_keep('year', v_new::text);
end $$;

savepoint yk_year;
do $$
declare v_binding jsonb := pg_temp.lim('bob')::jsonb; v_login uuid := pg_temp.lim('year')::uuid; v jsonb; v_capability text := repeat('8', 64);
begin
	v := pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_begin_claude_login_read(%L, %L, %L, %L, true, null)',
		pg_temp.clp_company(), v_login, extensions.gen_random_uuid(), v_capability));
	perform pg_temp.base_assert((select status = 'completed' and not claude_usage and not claude_resets
		from public.qorpera_native_account_refresh_requests where capability_sha256 = v_capability), 'a look at the page sends no message: ' || v::text);
	v := pg_temp.yk_try(pg_temp.clp_owner(), format('select public.qorpera_begin_claude_login_read(%L, %L, %L, %L, true, ''full'')',
		pg_temp.clp_company(), v_login, extensions.gen_random_uuid(), repeat('9', 64)));
	perform pg_temp.base_assert(v ->> 'error' = '55000', 'and it has no saved reset to use: ' || v::text);
	v := pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_sign_out_claude_login(%L)', v_login));
	perform pg_temp.base_assert(v ->> 'status' = 'revoked' and (pg_temp.lim_login(v_login)).encrypted_envelope is null, 'signing out erases it');
	perform pg_temp.base_assert(pg_temp.lim_open(v_binding) ->> 'error' = '42501' or pg_temp.lim_open(v_binding) ->> 'reason' = 'SIGNED_OUT',
		'and no run opens it: ' || pg_temp.lim_open(v_binding)::text);
end $$;
rollback to savepoint yk_year;

do $$
declare v_binding jsonb := pg_temp.lim('bob')::jsonb; v_login uuid := pg_temp.lim('year')::uuid;
	v_reset timestamptz := ((pg_temp.lim_login(v_login)).usage #>> '{windows,0,resetAt}')::timestamptz; v jsonb; v_case record;
	v_usage jsonb := (pg_temp.lim_login(v_login)).usage;
begin
	perform public.qorpera_note_claude_year_key_refused(v_login, clock_timestamp());
	v := public.qorpera_record_claude_run_usage(v_binding, pg_temp.yk_week(12, v_reset + interval '2 days'));
	perform pg_temp.base_assert(v -> 'recorded' = 'false' and (pg_temp.lim_login(v_login)).usage = v_usage
		and (pg_temp.lim_login(v_login)).refused_at is not null and not (pg_temp.yk_listed(v_login) ->> 'otherAccount')::boolean,
		'what a run still on the old login reads is neither the key''s first reading nor an answer to it: ' || v::text);
	perform pg_temp.yk_on_key(v_binding);
	for v_case in select * from (values
		('the same week, a little more used', 43, v_reset, false),
		('the week after', 2, v_reset + interval '7 days', false),
		('two weeks later, a few minutes off', 60, v_reset + interval '14 days 4 minutes', false),
		('less used in the same week', 12, v_reset, true),
		('a week that ends on another day', 41, v_reset + interval '2 days', true),
		('a week that ended earlier', 41, v_reset - interval '1 day', true)) as cases(name, used, reset, other)
	loop
		begin
			perform public.qorpera_record_claude_run_usage(v_binding, pg_temp.yk_week(v_case.used, v_case.reset));
			v := pg_temp.yk_listed(v_login);
			perform pg_temp.base_assert((v ->> 'otherAccount')::boolean = v_case.other and v ->> 'providerAccountEmail'
				is not distinct from case when not v_case.other then 'first@example.test' end,
				v_case.name || ', and the name stays only on a key that fits it: ' || v::text);
			if v_case.other then
				perform public.qorpera_record_claude_run_usage(v_binding, pg_temp.yk_week(v_case.used + 1, v_case.reset));
				perform pg_temp.base_assert((pg_temp.yk_listed(v_login) ->> 'otherAccount')::boolean, v_case.name || ' still shows after the next reading');
				update public.qorpera_claude_logins set other_account_at = other_account_at - interval '8 days' where id = v_login;
				v := pg_temp.yk_listed(v_login);
				perform pg_temp.base_assert(not (v ->> 'otherAccount')::boolean and v ->> 'providerAccountEmail' is null,
					'and is gone after a week, but the old name does not come back: ' || v::text);
			end if;
			raise exception 'undo' using errcode = 'YK001';
		exception when sqlstate 'YK001' then null;
		end;
	end loop;
	begin
		update public.qorpera_claude_logins set usage = pg_temp.yk_week(40, clock_timestamp() - interval '1 day', clock_timestamp() - interval '4 days')
		where id = v_login;
		perform public.qorpera_record_claude_run_usage(v_binding, pg_temp.yk_week(2, clock_timestamp() + interval '6 days 20 hours'));
		v := pg_temp.yk_listed(v_login);
		perform pg_temp.base_assert(not (v ->> 'otherAccount')::boolean and v ->> 'providerAccountEmail' = 'first@example.test'
			and v #>> '{usage,windows,0,usedPercent}' = '2', 'a week that was over is compared with nothing, and the name stays: ' || v::text);
		raise exception 'undo' using errcode = 'YK001';
	exception when sqlstate 'YK001' then null;
	end;
	perform public.qorpera_record_claude_run_usage(v_binding, pg_temp.yk_week(44, v_reset));
	perform public.qorpera_record_claude_run_usage(v_binding, pg_temp.yk_week(5, v_reset + interval '2 days'));
	perform pg_temp.base_assert(not (pg_temp.yk_listed(v_login) ->> 'otherAccount')::boolean, 'only the first reading on the key is compared');
end $$;
rollback to savepoint yk_year;

do $$
declare v_first jsonb := pg_temp.lim('bob')::jsonb; v_login uuid := pg_temp.lim('year')::uuid; v_connection uuid; v_next jsonb;
	v_usage jsonb; v_other uuid := pg_temp.lim_sign_in('second@example.test');
begin
	perform pg_temp.lim_fail(v_first, 'sign_in_refused');
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).refused_at is null, 'a run that began on the old login says nothing of the key');
	v_connection := (select connection_id from public.qorpera_claude_login_links where login_id = v_login and profile_id = pg_temp.clp_company());
	perform pg_temp.lim_ready(pg_temp.lim_run(v_first));
	v_next := pg_temp.lim_start(pg_temp.lim_run(v_first));
	perform pg_temp.base_assert(pg_temp.lim_pays(pg_temp.lim_run(v_next)) = v_login, 'it goes on with the key');
	perform public.qorpera_record_provider_usage_signal(v_next, 'sign_in_refused', null);
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'active' and (pg_temp.lim_login(v_login)).refused_at is not null
		and pg_temp.yk_listed(v_login) ->> 'status' = 'needs_sign_in', 'one refusal is told at once and erases nothing');
	perform pg_temp.base_assert(public.qorpera_connection_login_pass_refused(v_connection, (select max(version)
		from public.qorpera_provider_connection_versions where connection_id = v_connection)), 'new work on it waits');
	v_usage := pg_temp.yk_week(41, clock_timestamp() + interval '3 days');
	perform public.qorpera_record_claude_run_usage(v_next, v_usage);
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).refused_at is null and pg_temp.yk_listed(v_login) ->> 'status' = 'active',
		'an answer from Claude takes the refusal back');
	perform public.qorpera_note_claude_year_key_refused(v_login, clock_timestamp());
	perform public.qorpera_note_claude_year_key_refused(v_login, clock_timestamp() + interval '5 minutes');
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'active', 'a second refusal within half an hour is the same one');
	update public.qorpera_claude_logins set refused_at = clock_timestamp() - interval '73 hours' where id = v_login;
	perform pg_temp.base_assert(pg_temp.yk_listed(v_login) ->> 'status' = 'active', 'a refusal nobody has met again for three days is not shown');
	perform public.qorpera_note_claude_year_key_refused(v_login, clock_timestamp());
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'active'
		and (pg_temp.lim_login(v_login)).refused_at > clock_timestamp() - interval '1 minute', 'and the next one is a first one again');
	perform public.qorpera_note_claude_year_key_refused(v_login, clock_timestamp() + interval '31 minutes');
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'needs_sign_in' and (pg_temp.lim_login(v_login)).encrypted_envelope is not null
		and pg_temp.yk_listed(v_login) ->> 'status' = 'needs_sign_in', 'refused again after that, it asks for a new sign-in, and its key stays sealed');
	perform pg_temp.base_assert(pg_temp.lim_open(v_next) ->> 'state' is distinct from 'open', 'no run opens it: ' || pg_temp.lim_open(v_next)::text);
	perform pg_temp.base_assert(pg_temp.lim_fail(v_next) = 'queued', 'its work waits for a sign-in');
	perform public.qorpera_claude_year_key_answered(v_login, pg_temp.yk_week(41, clock_timestamp() + interval '3 days',
		(pg_temp.lim_login(v_login)).refused_at - interval '1 second'), false, null);
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'needs_sign_in', 'an answer from before the refusals changes nothing');
	perform public.qorpera_claude_year_key_answered(v_login, pg_temp.yk_week(41, clock_timestamp() + interval '3 days'), false, null);
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'active' and (pg_temp.lim_login(v_login)).needs_sign_in_at is null
		and (pg_temp.lim_login(v_login)).in_use and pg_temp.yk_listed(v_login) ->> 'status' = 'active'
		and (pg_temp.lim_job(pg_temp.lim_run(v_next))).dispatch_deferred_until <= clock_timestamp(),
		'a later answer from Claude puts it back, and its work goes on');
	perform pg_temp.base_assert(pg_temp.lim_open(pg_temp.lim_start(pg_temp.lim_run(v_next))) ->> 'claudeLoginId' = v_login::text, 'with the same key');
	perform pg_temp.base_assert((pg_temp.lim_login(v_other)).status = 'active', 'and only that login does');
	perform public.qorpera_note_claude_year_key_refused(v_other, clock_timestamp());
	perform pg_temp.base_assert((pg_temp.lim_login(v_other)).refused_at is null, 'a login that is renewed keeps its own rule');
end $$;
rollback to savepoint yk_year;

do $$
declare v_login uuid := pg_temp.lim('year')::uuid; v_one uuid := pg_temp.yk_session(repeat('d', 64)); v_two uuid; v_first uuid; v_last uuid;
begin
	perform pg_temp.base_assert(pg_temp.yk_ask(v_one, v_login) ->> 'loginId' = v_one::text, 'one tab asks for a key');
	v_two := pg_temp.yk_session(repeat('e', 64));
	perform pg_temp.base_assert(pg_temp.yk_ask(v_two, v_login) ->> 'loginId' = v_two::text, 'another tab too, on the same card');
	v_first := pg_temp.yk_complete(v_two, repeat('e', 64));
	-- WHY: a second sign-in in one company ends the first, but in two companies of one member both go on.
	update public.qorpera_native_provider_login_sessions set status = 'pending' where id = v_one;
	v_last := pg_temp.yk_complete(v_one, repeat('d', 64));
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).replaced_by = v_first and (pg_temp.lim_login(v_first)).replaced_by = v_last
		and (pg_temp.lim_login(v_first)).encrypted_envelope is null and (pg_temp.lim_login(v_last)).provider_account_email = 'first@example.test'
		and pg_temp.lim_pays(pg_temp.lim_run(pg_temp.lim('bob')::jsonb)) = v_last
		and (select share_percent = 60 from public.qorpera_plan_shares where login_id = v_last),
		'the later key takes the place of the earlier one, and no second login is left: ' || (to_jsonb(pg_temp.lim_login(v_last)) - 'encrypted_envelope')::text);
end $$;
rollback to savepoint yk_year;

do $$
declare v_login uuid := pg_temp.lim('year')::uuid; v_nameless uuid; v_second uuid; v_again uuid; v_renewed uuid;
begin
	v_nameless := pg_temp.yk_sign_in(null);
	v_second := pg_temp.yk_sign_in(null);
	perform pg_temp.base_assert((select bool_and(login.status = 'active') from public.qorpera_claude_logins as login
		where login.id in (v_login, v_nameless, v_second)) and (pg_temp.lim_login(v_nameless)).provider_account_email is null,
		'a key that takes no login''s place stands beside them all, without a name');
	perform public.qorpera_note_claude_year_key_refused(v_second, clock_timestamp());
	update public.qorpera_claude_logins set usage = pg_temp.yk_week(1, clock_timestamp() + interval '3 days') where id = v_second;
	perform pg_temp.base_assert((pg_temp.lim_login(v_second)).refused_at is null and (pg_temp.lim_login(v_second)).other_account_at is null,
		'its very first answer from Claude takes a refusal back too, and is compared with nothing');
	v_again := pg_temp.yk_sign_in(v_nameless);
	perform pg_temp.base_assert((pg_temp.lim_login(v_nameless)).replaced_by = v_again and (pg_temp.lim_login(v_second)).status = 'active',
		'a nameless key is renewed by its own card');
	v_renewed := pg_temp.lim_sign_in('first@example.test');
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).replaced_by = v_renewed and (pg_temp.lim_login(v_renewed)).valid_until is null
		and pg_temp.lim_pays(pg_temp.lim_run(pg_temp.lim('bob')::jsonb)) = v_renewed, 'the way back: an ordinary sign-in of that account takes the key''s place');
	perform pg_temp.lim_sign_in(null);
	perform pg_temp.base_assert((pg_temp.lim_login(v_second)).status = 'active' and (pg_temp.lim_login(v_again)).status = 'active',
		'an ordinary sign-in without a name ends no key');
end $$;
rollback;
