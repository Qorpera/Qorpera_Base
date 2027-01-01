-- @fixture 1499_a_claude_login_for_a_year.test.sql until "savepoint yk_year;"

create function pg_temp.yk_notices() returns jsonb language sql as $$
	select coalesce(jsonb_agg(jsonb_build_object('company', notice.profile_id, 'until', notice.subject -> 'until', 'account', notice.subject -> 'account',
		'open', notice.acknowledged_at is null) order by notice.created_at, notice.id), '[]')
	from public.qorpera_member_notifications as notice where notice.kind = 'claude_login_ends' and notice.user_id = pg_temp.clp_owner()
$$;
create function pg_temp.yk_ends_in(p_left interval) returns jsonb language plpgsql as $$
begin
	update public.qorpera_claude_logins set valid_until = clock_timestamp() + p_left where id = pg_temp.lim('year')::uuid;
	perform pg_temp.lim_sweep();
	return pg_temp.yk_notices();
end $$;

savepoint yk_end;
do $$
declare v jsonb; v_login uuid := pg_temp.lim('year')::uuid;
begin
	perform pg_temp.base_assert(pg_temp.yk_ends_in(interval '31 days') = '[]', 'nothing is said 31 days before');
	v := pg_temp.yk_ends_in(interval '29 days 23 hours');
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v #>> '{0,account}' = 'first@example.test' and v #> '{0,open}' = 'true'
		and v #>> '{0,company}' = pg_temp.clp_company()::text, '30 days before, its member is told: ' || v::text);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.yk_ends_in(interval '20 days')) = 1, 'once');
	update public.qorpera_member_notifications set acknowledged_at = clock_timestamp() where kind = 'claude_login_ends';
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.yk_ends_in(interval '8 days')) = 1, 'and not again until');
	v := pg_temp.yk_ends_in(interval '6 days 23 hours');
	perform pg_temp.base_assert(jsonb_array_length(v) = 2 and v #> '{1,open}' = 'true', '7 days before: ' || v::text);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.yk_ends_in(interval '1 day')) = 2, 'once too');
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'active', 'it works to its last day');
	v := pg_temp.yk_ends_in(interval '-1 second');
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'needs_sign_in' and (pg_temp.lim_login(v_login)).encrypted_envelope is null
		and not v @> '[{"open":true}]', 'then it asks for a new sign-in and the notice is gone: ' || v::text);
	perform pg_temp.lim_sweep();
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'needs_sign_in', 'and its work waits as for any login');
end $$;
rollback to savepoint yk_end;

do $$
declare v jsonb; v_login uuid := pg_temp.lim('year')::uuid; v_new uuid;
begin
	v := pg_temp.yk_ends_in(interval '3 days');
	perform pg_temp.base_assert(jsonb_array_length(v) = 1, 'a key first seen in its last week is told once: ' || v::text);
	v_new := pg_temp.yk_sign_in(v_login);
	perform pg_temp.base_assert(not pg_temp.yk_notices() @> '[{"open":true}]' and (pg_temp.lim_login(v_new)).end_told_days is null
		and (pg_temp.lim_login(v_new)).valid_until > clock_timestamp() + interval '364 days', 'a new sign-in ends the notice and starts a new year');
end $$;
rollback to savepoint yk_end;

create function pg_temp.yk_cannot_tell() returns trigger language plpgsql as $$
begin
	if new.subject ->> 'loginId' = pg_temp.lim('year') then raise exception 'the notice cannot be kept'; end if;
	return new;
end $$;
create trigger yk_cannot_tell before insert on public.qorpera_member_notifications for each row execute function pg_temp.yk_cannot_tell();
do $$
declare v_other uuid := pg_temp.yk_sign_in(null);
begin
	update public.qorpera_claude_logins set valid_until = clock_timestamp() + interval '21 days' where id = v_other;
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.yk_ends_in(interval '20 days')) = 1 and (pg_temp.lim_login(v_other)).end_told_days = 30
		and (pg_temp.lim_login(pg_temp.lim('year')::uuid)).end_told_days is null, 'a notice that cannot be kept stops neither the sweep nor the next login''s');
	drop trigger yk_cannot_tell on public.qorpera_member_notifications;
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.yk_ends_in(interval '20 days')) = 2, 'and is told at the next look');
end $$;
rollback to savepoint yk_end;

create function pg_temp.yk_call(p_name text, p_rest text) returns jsonb language sql as $$
	select pg_temp.lim_broker(format('select to_jsonb(public.%I(''12680000-0000-4000-8000-000000000040'', repeat(''c'', 64), %s))', p_name, p_rest))
$$;
create function pg_temp.yk_asks(p_expected boolean, p_step text) returns uuid language plpgsql as $$
declare v jsonb; v_capability text := encode(extensions.gen_random_bytes(32), 'hex');
begin
	delete from public.qorpera_native_account_refresh_requests where plan_reading;
	update public.qorpera_plan_readings set last_read_at = clock_timestamp() - interval '56 minutes',
		read_at = clock_timestamp() - interval '56 minutes' where login_id = pg_temp.lim('year')::uuid;
	v := pg_temp.yk_call('qorpera_begin_plan_reading', quote_literal(v_capability));
	perform pg_temp.base_assert((v -> 'request' <> 'null') = p_expected, p_step || ': ' || v::text);
	perform pg_temp.lim_keep('capability', v_capability);
	return (v #>> '{request,request_id}')::uuid;
end $$;
create function pg_temp.yk_told(p_request uuid, p_usage jsonb, p_reset jsonb default null) returns void language plpgsql as $$
declare v jsonb := pg_temp.yk_call('qorpera_record_claude_login_read', format('%L, %L, %L, null, %L', p_request, pg_temp.lim('capability'), p_usage, p_reset));
begin
	perform pg_temp.base_assert(v ->> 'requestId' = p_request::text, 'what the message said is taken: ' || v::text);
	perform pg_temp.yk_call('qorpera_complete_model_login_account_refresh', format('%L, %L', p_request, pg_temp.lim('capability')));
end $$;
create function pg_temp.yk_looked(p_ago interval) returns void language sql as $$
	update public.qorpera_surface_automations set last_run_at = clock_timestamp() - p_ago, next_run_at = clock_timestamp() + interval '20 hours',
		status = 'idle', enabled = true where profile_id = pg_temp.clp_company() and key = 'cofounder-pulse'
$$;

do $$
declare v_binding uuid := (select sponsor_binding_id from public.qorpera_execution_runs where id = pg_temp.lim_run(pg_temp.lim('bob')::jsonb));
begin
	perform pg_temp.lim_ready(pg_temp.lim_run(pg_temp.lim('bob')::jsonb));
	perform pg_temp.base_claims('service_role');
	perform public.qorpera_service_bootstrap_company_surfaces(pg_temp.clp_company(), pg_temp.clp_owner());
	update public.qorpera_surface_automations set owner_user_id = pg_temp.clp_owner(), claude_binding_id = v_binding
	where profile_id = pg_temp.clp_company() and key = 'cofounder-pulse';
	perform pg_temp.base_assert(public.qorpera_binding_plan(v_binding) = pg_temp.lim('year')::uuid, 'the Co-Founder''s check-in is on the key');
	perform pg_temp.yk_looked('3 hours');
end $$;
savepoint yk_read;

do $$
declare v_login uuid := pg_temp.lim('year')::uuid; v_request uuid; v jsonb; v_session uuid;
	v_reset timestamptz := ((pg_temp.lim_login(v_login)).usage #>> '{windows,0,resetAt}')::timestamptz;
begin
	perform pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_begin_claude_login_read(%L, %L, %L, %L, true, null)',
		pg_temp.clp_company(), v_login, extensions.gen_random_uuid(), repeat('9', 64)));
	perform pg_temp.yk_asks(false, 'a company that only shows its room sends no message, also when its owner looks');
	insert into public.qorpera_fill_places_companies(profile_id) values (pg_temp.clp_company());
	update public.qorpera_plan_readings set last_read_at = clock_timestamp() where login_id = v_login;
	v := pg_temp.yk_call('qorpera_begin_plan_reading', quote_literal(repeat('7', 64)));
	perform pg_temp.base_assert(v -> 'request' = 'null', 'a run told the plan''s use within the hour, so none is sent: ' || v::text);
	update public.qorpera_plan_shares set share_percent = 0 where login_id = v_login;
	perform pg_temp.yk_asks(false, 'nor for a plan the company has no share of');
	update public.qorpera_plan_shares set share_percent = 60 where login_id = v_login;

	v_request := pg_temp.yk_asks(true, 'it fills places and is about to look for new work: the vault is given a reading');
	v := pg_temp.yk_call('qorpera_describe_claude_login_read', format('%L, %L', v_request, pg_temp.lim('capability')));
	perform pg_temp.base_assert(v ->> 'claudeLoginId' = v_login::text and v -> 'usage' = 'true' and v -> 'resets' = 'false',
		'of the key, its use alone: ' || (v - 'encryptedEnvelopeBase64')::text);
	perform pg_temp.yk_told(v_request, pg_temp.yk_week(47, v_reset));
	perform pg_temp.base_assert((select max(used_percent) = 47 from public.qorpera_plan_readings where login_id = v_login and window_kind = 'week'),
		'what the message said is kept');
	delete from public.qorpera_plan_rooms;
	perform pg_temp.yk_call('qorpera_begin_plan_reading', quote_literal(repeat('6', 64)));
	perform pg_temp.base_assert((select room.plan_used_percent = 47 and room.places is not null from public.qorpera_plan_rooms as room
		join public.qorpera_plan_shares as share on share.id = room.share_id where share.login_id = v_login), 'and the company''s room is reckoned from it: '
		|| coalesce((select jsonb_agg(to_jsonb(room)) from public.qorpera_plan_rooms as room), '[]')::text);

	perform pg_temp.yk_looked('2 minutes');
	perform pg_temp.yk_asks(false, 'at rest: it looked just now and nothing waits');
	delete from public.qorpera_plan_rooms;
	perform pg_temp.yk_call('qorpera_begin_plan_reading', quote_literal(repeat('5', 64)));
	perform pg_temp.base_assert((select room.plan_used_percent = 47 and room.places is not null from public.qorpera_plan_rooms as room),
		'its room is reckoned all the same, from the last reading');
	v_session := (public.qorpera_service_start_surface_session(pg_temp.clp_company(), (select id from public.qorpera_surfaces
		where profile_id = pg_temp.clp_company() and status = 'active' order by slug limit 1), 'Work', 'Work',
		p_claude_binding_id => (select claude_binding_id from public.qorpera_surface_automations where profile_id = pg_temp.clp_company()
			and key = 'cofounder-pulse'), p_claude_model => 'claude-opus-5-6', p_claude_effort => 'high') ->> 'sessionId')::uuid;
	perform pg_temp.yk_asks(true, 'work waits for a place');
	insert into public.qorpera_company_execution_pauses(profile_id, paused_by_user_id) values (pg_temp.clp_company(), pg_temp.clp_owner());
	perform pg_temp.yk_asks(false, 'a paused company starts none');
	delete from public.qorpera_company_execution_pauses;
	update public.qorpera_surface_sessions set turn_member_initiated = true where id = v_session;
	perform pg_temp.yk_asks(false, 'what a member starts waits for no place');
	update public.qorpera_surface_sessions set turn_member_initiated = false where id = v_session;
	update public.qorpera_surface_automations set enabled = false where profile_id = pg_temp.clp_company() and key = 'cofounder-pulse';
	perform pg_temp.yk_asks(false, 'nor does a company without its check-in fill places');
end $$;
rollback to savepoint yk_read;

do $$
declare v_login uuid := pg_temp.lim('year')::uuid; v_request uuid; v_since timestamptz;
	v_reset timestamptz := ((pg_temp.lim_login(v_login)).usage #>> '{windows,0,resetAt}')::timestamptz;
begin
	perform public.qorpera_note_claude_year_key_refused(v_login, clock_timestamp());
	v_since := (pg_temp.lim_login(v_login)).refused_at;
	v_request := pg_temp.yk_asks(true, 'Claude refused the key and nothing waits: the next answer is asked for');
	perform pg_temp.yk_told(v_request, null, '{"outcome":"refused"}');
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'active' and (pg_temp.lim_login(v_login)).refused_at = v_since,
		'a message refused within half an hour is the same refusal');
	v_request := pg_temp.yk_asks(true, 'an hour later');
	perform pg_temp.yk_told(v_request, pg_temp.yk_week(41, v_reset, v_since - interval '1 second'));
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).refused_at = v_since, 'an answer from before the refusal says nothing of it');
	v_request := pg_temp.yk_asks(true, 'another hour later');
	perform pg_temp.yk_told(v_request, pg_temp.yk_week(41, v_reset));
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).refused_at is null and (pg_temp.lim_login(v_login)).refused_version is null
		and pg_temp.yk_listed(v_login) ->> 'status' = 'active', 'a message Claude answers takes the refusal back');
	perform pg_temp.yk_asks(false, 'and a key that works, with nothing to start, is asked no more');

	perform public.qorpera_note_claude_year_key_refused(v_login, clock_timestamp());
	update public.qorpera_claude_logins set refused_at = clock_timestamp() - interval '31 minutes' where id = v_login;
	v_request := pg_temp.yk_asks(true, 'a key that is dead');
	perform pg_temp.yk_told(v_request, null, '{"outcome":"refused"}');
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'needs_sign_in' and (pg_temp.lim_login(v_login)).encrypted_envelope is null,
		'a message refused after half an hour asks for a new sign-in, though no work runs');
	perform pg_temp.yk_asks(false, 'and no more messages are sent');
end $$;
rollback to savepoint yk_end;

do $$
declare v_login uuid := pg_temp.lim('year')::uuid;
begin
	update public.qorpera_claude_year_key_settings set enabled = false;
	perform pg_temp.base_assert(pg_temp.lim_open(pg_temp.lim('bob')::jsonb) ->> 'claudeLoginId' = v_login::text
		and pg_temp.yk_listed(v_login) ->> 'status' = 'active', 'switched off again, a key already made goes on working');
	perform pg_temp.base_assert(pg_temp.yk_ask(pg_temp.yk_session(repeat('4', 64)), v_login) ->> 'error' = '42501', 'and no new one is made');
end $$;
rollback;
