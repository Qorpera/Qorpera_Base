-- @fixture 685_account_model_login.test.sql until "-- Company B: the owner's older company vault login there, recorded as ChatGPT account X, and a binding paying with it."

create function pg_temp.pc_company() returns uuid language sql immutable as $$ select '92400000-0000-4000-8000-000000000010'::uuid $$;
create function pg_temp.pc_login() returns uuid language sql immutable as $$ select '68500000-0000-4000-8000-000000000100'::uuid $$;
create function pg_temp.pc_expect(p_got text, p_want text, p_message text) returns void language plpgsql as $$
begin
	if p_got is distinct from p_want then
		raise exception 'plan_room_chatgpt: % (got %, want %)', p_message, p_got, p_want; end if;
end $$;
create function pg_temp.pc_read(p_week numeric, p_five numeric, p_ago interval) returns void language sql as $$
	insert into public.qorpera_native_provider_account_metadata(connection_id, connection_version, provider_account_usage)
	select version.connection_id, version.version, jsonb_build_object('observedAt', statement_timestamp() - p_ago, 'windows',
		jsonb_build_array(jsonb_build_object('id', 'primary', 'label', '5 hours', 'usedPercent', p_five, 'windowSeconds', 18000,
			'resetAt', statement_timestamp() + interval '2 hours'),
			jsonb_build_object('id', 'secondary', 'label', 'Weekly', 'usedPercent', p_week, 'windowSeconds', 604800,
			'resetAt', statement_timestamp() + interval '3 days')))
	from public.qorpera_provider_connection_versions as version
	where version.credential_capsule_id = (current_setting('qorpera_test.al_binding')::jsonb ->> 'credentialCapsuleId')::uuid
	on conflict (connection_id, connection_version) do update set provider_account_usage = excluded.provider_account_usage
$$;
create function pg_temp.pc_begin(p_capability text) returns jsonb language plpgsql as $$
declare v jsonb; v_self text := session_user;
begin
	perform set_config('session_authorization', 'qorpera_secret_broker', true);
	v := public.qorpera_begin_plan_reading('68500000-0000-4000-8000-000000000040', repeat('c', 64), p_capability);
	perform set_config('session_authorization', v_self, true);
	return v;
end $$;

do $$
declare v jsonb; v_request public.qorpera_native_account_refresh_requests; v_owner constant uuid := '92400000-0000-4000-8000-000000000001';
begin
	update public.qorpera_account_model_login_settings set enabled = true;
	perform pg_temp.pc_read(10, 40, interval '9 minutes');
	perform pg_temp.pc_expect((select count(*)::text from public.qorpera_plan_readings), '0', 'off keeps no reading');
	insert into public.qorpera_plan_room_companies(profile_id) values (pg_temp.pc_company());
	perform pg_temp.pc_read(12, 41, interval '8 minutes');
	perform pg_temp.pc_read(13, 42, interval '7 minutes');
	perform pg_temp.pc_expect((select string_agg(window_kind || ' ' || trim_scale(used_percent), ', ' order by window_kind, used_percent)
		from public.qorpera_plan_readings where model_login_id = pg_temp.pc_login()), 'five_hour 41, five_hour 42, week 12, week 13',
		'both windows of a ChatGPT login are kept');
	perform pg_temp.pc_expect((select count(*)::text from public.qorpera_plan_work(pg_temp.pc_login(), clock_timestamp() - interval '1 day',
		clock_timestamp() + interval '1 second') as work where work.profile_id = pg_temp.pc_company()), '1', 'its own run is its work');

	perform set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_owner)::text, true);
	v := public.qorpera_set_plan_share(pg_temp.pc_company(), pg_temp.pc_login(), 40, false, true);
	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	perform pg_temp.pc_expect(v #>> '{plans,0,room,why}', 'learning', 'its owner sets its share: ' || v::text);
	perform pg_temp.pc_expect(pg_temp.pc_begin(repeat('1', 64)) ->> 'request', null, 'read eight minutes ago, it is not due');
	update public.qorpera_plan_readings set read_at = read_at - interval '1 hour', last_read_at = last_read_at - interval '1 hour';
	v := pg_temp.pc_begin(repeat('2', 64));
	select * into v_request from public.qorpera_native_account_refresh_requests where capability_sha256 = repeat('2', 64);
	perform pg_temp.pc_expect(v_request.status || ' ' || (v_request.claude_login_id is null), 'pending true',
		'an hour later the vault reads it, as Settings does: ' || v::text);
	perform pg_temp.pc_expect(pg_temp.pc_begin(repeat('3', 64)) ->> 'request', null, 'once an hour');
end $$;

rollback;
