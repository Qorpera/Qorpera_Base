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

do $$
declare v_login uuid := pg_temp.lim('year')::uuid; v_capability text := repeat('7', 64); v_request uuid; v jsonb; v_before timestamptz;
	v_reset timestamptz := ((pg_temp.lim_login(v_login)).usage #>> '{windows,0,resetAt}')::timestamptz;
begin
	v := pg_temp.lim_broker(format('select public.qorpera_begin_plan_reading(''12680000-0000-4000-8000-000000000040'', repeat(''c'', 64), %L)', v_capability));
	perform pg_temp.base_assert(v -> 'request' = 'null', 'a run told the plan''s use within the hour, so no message is sent: ' || v::text);
	update public.qorpera_plan_readings set last_read_at = clock_timestamp() - interval '56 minutes',
		read_at = clock_timestamp() - interval '56 minutes' where login_id = v_login;
	update public.qorpera_plan_shares set share_percent = 0 where login_id = v_login;
	v := pg_temp.lim_broker(format('select public.qorpera_begin_plan_reading(''12680000-0000-4000-8000-000000000040'', repeat(''c'', 64), %L)', v_capability));
	perform pg_temp.base_assert(v -> 'request' = 'null', 'nor for a plan no company has a share of: ' || v::text);
	update public.qorpera_plan_shares set share_percent = 60 where login_id = v_login;
	v := pg_temp.lim_broker(format('select public.qorpera_begin_plan_reading(''12680000-0000-4000-8000-000000000040'', repeat(''c'', 64), %L)', v_capability));
	v_request := (v #>> '{request,request_id}')::uuid;
	perform pg_temp.base_assert(v_request is not null, 'an hour without a word, and the vault is given a reading: ' || v::text);
	v := pg_temp.lim_broker(format('select public.qorpera_describe_claude_login_read(''12680000-0000-4000-8000-000000000040'', repeat(''c'', 64), %L, %L)',
		v_request, v_capability));
	perform pg_temp.base_assert(v ->> 'claudeLoginId' = v_login::text and v -> 'usage' = 'true' and v -> 'resets' = 'false',
		'of the key, its use alone: ' || (v - 'encryptedEnvelopeBase64')::text);
	v := pg_temp.lim_broker(format('select public.qorpera_record_claude_login_read(''12680000-0000-4000-8000-000000000040'', repeat(''c'', 64), %L, %L, %L, null, null)',
		v_request, v_capability, pg_temp.yk_week(47, v_reset)));
	perform pg_temp.base_assert(v ->> 'requestId' = v_request::text and (select max(used_percent) = 47 from public.qorpera_plan_readings
		where login_id = v_login and window_kind = 'week'), 'what the message said is kept: ' || v::text);
	perform pg_temp.lim_broker(format('select to_jsonb(public.qorpera_complete_model_login_account_refresh(
		''12680000-0000-4000-8000-000000000040'', repeat(''c'', 64), %L, %L))', v_request, v_capability));
	delete from public.qorpera_plan_rooms;
	perform pg_temp.lim_broker(format('select public.qorpera_begin_plan_reading(''12680000-0000-4000-8000-000000000040'', repeat(''c'', 64), %L)', repeat('8', 64)));
	perform pg_temp.base_assert((select room.plan_used_percent = 47 and room.places is not null from public.qorpera_plan_rooms as room
		join public.qorpera_plan_shares as share on share.id = room.share_id where share.login_id = v_login), 'and the company''s room is reckoned from it: '
		|| coalesce((select jsonb_agg(to_jsonb(room)) from public.qorpera_plan_rooms as room), '[]')::text);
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
