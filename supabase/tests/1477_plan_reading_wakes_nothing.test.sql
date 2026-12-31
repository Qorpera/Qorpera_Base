-- @fixture 1462_claude_limits_and_sign_in.test.sql until "savepoint lim_limit;"

create function pg_temp.pw_begin(p_capability text) returns jsonb language sql as $$
	select pg_temp.lim_broker(format('select public.qorpera_begin_plan_reading(''12680000-0000-4000-8000-000000000040'',
		repeat(''c'', 64), %L)', p_capability))
$$;
create function pg_temp.pw_state() returns jsonb language sql as $$
	select jsonb_build_object('login', (select to_jsonb(login) from public.qorpera_claude_logins as login where login.id = pg_temp.lim_one()),
		'jobs', (select jsonb_agg(to_jsonb(job) order by job.id) from public.qorpera_runner_jobs as job),
		'wakes', (select jsonb_agg(to_jsonb(wake) order by wake.id) from public.qorpera_wake_occurrences as wake))
$$;

do $$
declare v_run uuid := pg_temp.lim_run(pg_temp.lim('bob')::jsonb); v_reset timestamptz := date_trunc('second', clock_timestamp() + interval '3 hours');
	v_capability text := repeat('7', 64); v_request uuid; v_before jsonb; v jsonb;
begin
	perform pg_temp.base_assert(pg_temp.lim_fail(pg_temp.lim('bob')::jsonb, 'usage_limit', v_reset) = 'queued'
		and (pg_temp.lim_job(v_run)).dispatch_deferred_until = v_reset, 'a run waits at the plan''s limit');
	insert into public.qorpera_plan_room_companies(profile_id) values (pg_temp.clp_company());
	v := pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_set_plan_share(%L, %L, 100)', pg_temp.clp_company(), pg_temp.lim_one()));
	v_before := pg_temp.pw_state();

	v := pg_temp.pw_begin(v_capability);
	v_request := (v #>> '{request,request_id}')::uuid;
	perform pg_temp.base_assert(v_request is not null, 'the vault is given a plan reading: ' || v::text);
	v := pg_temp.lim_broker(format('select public.qorpera_take_claude_login_renewal(''12680000-0000-4000-8000-000000000050'',
		repeat(''a'', 64), %L, ''read'')', pg_temp.lim_one()));
	perform pg_temp.base_assert(v -> 'renewal' = 'null' and pg_temp.pw_state() = v_before, 'it lets nobody renew the login: ' || v::text);
	v := pg_temp.lim_broker(format('select public.qorpera_record_claude_login_read(''12680000-0000-4000-8000-000000000040'',
		repeat(''c'', 64), %L, %L, %L, null, null)', v_request, v_capability, pg_temp.lim_usage(12)));
	perform pg_temp.base_assert(v ->> 'requestId' = v_request::text, 'its reading is taken: ' || v::text);
	v := pg_temp.lim_broker(format('select to_jsonb(public.qorpera_complete_model_login_account_refresh(
		''12680000-0000-4000-8000-000000000040'', repeat(''c'', 64), %L, %L))', v_request, v_capability));
	perform pg_temp.base_assert(v = 'true', 'and it ends: ' || v::text);
	perform pg_temp.base_assert((select used_percent = 12 from public.qorpera_plan_readings where login_id = pg_temp.lim_one()),
		'the reading is kept');
	perform pg_temp.base_assert(pg_temp.pw_state() = v_before,
		'and nothing else changed: the login, every job and every wake are as before, also the run that waits');

	perform pg_temp.lim_read(pg_temp.lim_one(), pg_temp.lim_usage(12));
	perform pg_temp.base_assert((pg_temp.lim_job(v_run)).dispatch_deferred_until <= clock_timestamp(),
		'the owner''s own Refresh still brings the run back');
end $$;

rollback;
