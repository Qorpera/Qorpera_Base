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
	update public.qorpera_plan_readings set last_read_at = last_read_at - interval '56 minutes',
		read_at = read_at - interval '56 minutes' where login_id = pg_temp.lim('year')::uuid;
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
declare v_login uuid := pg_temp.lim('year')::uuid; v_request uuid; v jsonb; v_session uuid; v_other uuid;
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
	perform pg_temp.yk_looked('3 hours');
	v_other := pg_temp.lim_sign_in('second@example.test');
	perform public.qorpera_link_member_claude_login(pg_temp.clp_company(), pg_temp.clp_owner(), v_other);
	update public.qorpera_surface_automations set claude_binding_id = public.qorpera_claude_plan_binding(pg_temp.clp_company(), pg_temp.clp_owner(), v_other)
	where profile_id = pg_temp.clp_company() and key = 'cofounder-pulse';
	perform pg_temp.base_assert(public.qorpera_binding_plan((select claude_binding_id from public.qorpera_surface_automations
		where profile_id = pg_temp.clp_company() and key = 'cofounder-pulse')) = v_other, 'the check-in is on another plan');
	perform pg_temp.yk_asks(false, 'the company''s own work goes on another plan, so this one is only shown');
	update public.qorpera_fill_places_companies set all_plans = true;
	perform pg_temp.yk_asks(true, 'with all_plans its work can take this one too');
	perform pg_temp.yk_looked('2 minutes');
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
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'needs_sign_in' and (pg_temp.lim_login(v_login)).encrypted_envelope is not null,
		'a message refused after half an hour asks for a new sign-in, though no work runs, and erases nothing');
	v_request := pg_temp.yk_asks(true, 'the key is asked again while it lies sealed');
	perform pg_temp.yk_told(v_request, null, '{"outcome":"refused"}');
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'needs_sign_in', 'refused once more, nothing changes');
	v_request := pg_temp.yk_asks(true, 'and again');
	perform pg_temp.yk_told(v_request, pg_temp.yk_week(41, v_reset));
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'active' and (pg_temp.lim_login(v_login)).refused_at is null,
		'until Claude answers it, which puts it back');

	perform public.qorpera_note_claude_year_key_refused(v_login, clock_timestamp());
	update public.qorpera_claude_logins set refused_at = clock_timestamp() - interval '73 hours' where id = v_login;
	perform pg_temp.yk_asks(false, 'one refusal that nothing settled in three days is asked about no more, as the card says nothing of it');
	update public.qorpera_claude_logins set refused_at = clock_timestamp() - interval '1 hour' where id = v_login;
	perform public.qorpera_note_claude_year_key_refused(v_login, clock_timestamp());
	update public.qorpera_claude_logins set needs_sign_in_at = clock_timestamp() - interval '6 days 23 hours' where id = v_login;
	perform pg_temp.lim_sweep();
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'needs_sign_in' and (pg_temp.lim_login(v_login)).encrypted_envelope is not null,
		'a refused key lies sealed for seven days');
	update public.qorpera_claude_logins set needs_sign_in_at = clock_timestamp() - interval '7 days 1 minute' where id = v_login;
	perform pg_temp.lim_sweep();
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'revoked' and (pg_temp.lim_login(v_login)).encrypted_envelope is null
		and (pg_temp.lim_login(v_login)).key_id is null and (pg_temp.lim_login(v_login)).envelope_sha256 is null, 'and is erased with the work that waited');
end $$;
rollback to savepoint yk_read;

create function pg_temp.yk_look(p_capability text) returns uuid language sql as $$
	select (pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_begin_claude_login_read(%L, %L, %L, %L, true, null)',
		pg_temp.clp_company(), pg_temp.lim('year'), extensions.gen_random_uuid(), p_capability)) ->> 'request_id')::uuid
$$;
do $$
declare v_login uuid := pg_temp.lim('year')::uuid; v_request uuid; v jsonb; v_reset timestamptz := clock_timestamp() + interval '3 days';
begin
	delete from public.qorpera_plan_shares where login_id = v_login;
	perform public.qorpera_note_claude_year_key_refused(v_login, clock_timestamp());
	update public.qorpera_claude_logins set refused_at = clock_timestamp() - interval '31 minutes' where id = v_login;
	perform public.qorpera_note_claude_year_key_refused(v_login, clock_timestamp());
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'needs_sign_in', 'a refused key of a plan nobody has a share of');
	perform pg_temp.yk_asks(false, 'is asked by no hourly message');
	v := pg_temp.lim_as(pg_temp.clp_owner(), format('select public.qorpera_list_claude_logins(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(v -> 'readable' = 'true', 'but by its owner''s look at Settings: ' || v::text);
	v_request := pg_temp.yk_look(pg_temp.lim('capability'));
	v := pg_temp.yk_call('qorpera_describe_claude_login_read', format('%L, %L', v_request, pg_temp.lim('capability')));
	perform pg_temp.base_assert(v ->> 'state' = 'open' and v -> 'usage' = 'true' and v -> 'resets' = 'false', 'which has the vault send the word: '
		|| (v - 'encryptedEnvelopeBase64')::text);
	perform pg_temp.yk_told(v_request, null, '{"outcome":"refused"}');
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'needs_sign_in', 'Claude still refuses it');
	perform pg_temp.yk_look(repeat('a', 64));
	perform pg_temp.base_assert((select not claude_usage and status = 'completed' from public.qorpera_native_account_refresh_requests
		where capability_sha256 = repeat('a', 64)), 'pressing Refresh again sends no second message within ten minutes');
	set local session_replication_role = replica;
	update public.qorpera_native_account_refresh_requests set created_at = created_at - interval '11 minutes',
		expires_at = expires_at - interval '11 minutes', completed_at = completed_at - interval '11 minutes' where claude_login_id = v_login;
	set local session_replication_role = origin;
	perform pg_temp.lim_keep('capability', repeat('b', 64));
	v_request := pg_temp.yk_look(repeat('b', 64));
	perform pg_temp.yk_told(v_request, pg_temp.yk_week(42, v_reset));
	perform pg_temp.base_assert((pg_temp.lim_login(v_login)).status = 'active' and pg_temp.yk_listed(v_login) #>> '{usage,windows,0,usedPercent}' = '42',
		'Claude answers, and the card shows a working login: ' || pg_temp.yk_listed(v_login)::text);
	perform pg_temp.yk_look(repeat('e', 64));
	perform pg_temp.base_assert((select not claude_usage and status = 'completed' from public.qorpera_native_account_refresh_requests
		where capability_sha256 = repeat('e', 64)), 'from then on a look sends nothing');
end $$;
rollback to savepoint yk_read;

create function pg_temp.yk_room() returns public.qorpera_plan_rooms language sql as $$
	select room.* from public.qorpera_plan_rooms as room join public.qorpera_plan_shares as share on share.id = room.share_id
	where share.login_id = pg_temp.lim('year')::uuid and room.hour = date_trunc('hour', clock_timestamp())
$$;
do $$
declare v_login uuid := pg_temp.lim('year')::uuid; v_request uuid; v_binding jsonb := pg_temp.lim('bob')::jsonb; v_room public.qorpera_plan_rooms;
	v_reset timestamptz := ((pg_temp.lim_login(v_login)).usage #>> '{windows,0,resetAt}')::timestamptz;
begin
	insert into public.qorpera_fill_places_companies(profile_id) values (pg_temp.clp_company());
	update public.qorpera_plan_readings set last_read_at = last_read_at - interval '9 hours', read_at = read_at - interval '9 hours'
	where login_id = v_login;
	update public.qorpera_claude_logins set usage = pg_temp.yk_week(40, v_reset, clock_timestamp() - interval '9 hours') where id = v_login;
	delete from public.qorpera_plan_rooms;
	perform public.qorpera_step_plan_rooms(v_login, clock_timestamp());
	perform pg_temp.base_assert((pg_temp.yk_room()).plan_used_percent = 40 and (pg_temp.yk_room()).places > 0,
		'after a night at rest this hour''s room comes from last night''s reading: ' || to_jsonb(pg_temp.yk_room())::text);
	begin
		v_request := pg_temp.yk_asks(true, 'the Co-Founder is due to look');
		perform pg_temp.yk_told(v_request, pg_temp.yk_week(93, v_reset));
		perform pg_temp.base_assert((pg_temp.yk_room()).plan_used_percent = 93 and (pg_temp.yk_room()).places = 0 and (pg_temp.yk_room()).why = 'plan_used',
			'the message''s reading gives this hour''s room anew, and the owner''s tenth stays free: ' || to_jsonb(pg_temp.yk_room())::text);
		raise exception 'undo' using errcode = 'YK001';
	exception when sqlstate 'YK001' then null;
	end;
	perform pg_temp.yk_on_key(v_binding);
	perform public.qorpera_record_claude_run_usage(v_binding, pg_temp.yk_week(93, v_reset));
	v_room := pg_temp.yk_room();
	perform pg_temp.base_assert(v_room.plan_used_percent = 93 and v_room.places = 0 and v_room.why = 'plan_used',
		'so does the first reading of a run, when the check-in began before any message: ' || to_jsonb(v_room)::text);
	perform public.qorpera_record_claude_run_usage(v_binding, pg_temp.yk_week(94, v_reset));
	perform pg_temp.base_assert((pg_temp.yk_room()).reckoned_at = v_room.reckoned_at, 'and the next ones wait for the next hour, as for any login');
end $$;
rollback to savepoint yk_end;

create function pg_temp.yk_room() returns public.qorpera_plan_rooms language sql as $$
	select room.* from public.qorpera_plan_rooms as room join public.qorpera_plan_shares as share on share.id = room.share_id
	where share.login_id = pg_temp.lim('year')::uuid and room.hour = date_trunc('hour', clock_timestamp())
$$;
create or replace function public.qorpera_plan_reckon(p_login_id uuid, p_at timestamptz)
returns table (share_id uuid, profile_id uuid, target numeric, why text, speed_percent numeric, left_percent numeric,
	company_used_percent numeric, plan_used_percent numeric, resets_at timestamptz) language sql stable as $$
	select share.id, share.profile_id, pg_temp.lim('target')::numeric, pg_temp.lim('why'), 0.2, 50, 1, 40,
		date_trunc('hour', p_at) + pg_temp.lim('resets')::interval
	from public.qorpera_plan_shares as share where share.login_id = p_login_id
$$;
do $$
declare v_login uuid := pg_temp.lim('year')::uuid; v_hour timestamptz := date_trunc('hour', clock_timestamp()); v_case record;
begin
	for v_case in select * from (values
		('much more room gives one place more than the hour before', 3, 3, 14, 'ready', '3 days', '-1 day', 4),
		('much less takes one away', 14, 14, 2, 'ready', '3 days', '-1 day', 13),
		('this hour''s own step is not added to', 3, 4, 14, 'ready', '3 days', '-1 day', 4),
		('a used-up share gives none at once', 14, 14, 0, 'share_used', '3 days', '-1 day', 0),
		('so does a used-up plan', 14, 14, 0, 'plan_used', '3 days', '-1 day', 0),
		('and a used-up model', 14, 14, 0, 'model_used', '3 days', '-1 day', 0),
		('a new week may take places away at once', 14, 14, 2, 'ready', '10 days', '-1 day', 2),
		('but gives one more at most', 3, 3, 14, 'ready', '10 days', '-1 day', 4),
		('a share its owner set in this hour keeps the places it gave', 3, 14, 14, 'ready', '3 days', '0', 14)
		) as cases(name, before, now, target, why, resets, owner_set, places)
	loop
		delete from public.qorpera_plan_rooms;
		update public.qorpera_plan_shares set updated_at = clock_timestamp() + v_case.owner_set::interval where login_id = v_login;
		insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, resets_at, reckoned_at)
		select share.id, v_hour - age.hours * interval '1 hour', case age.hours when 0 then v_case.now else v_case.before end, v_case.before, 'ready',
			v_hour + interval '3 days', v_hour from public.qorpera_plan_shares as share cross join generate_series(0, 1) as age(hours)
		where share.login_id = v_login;
		perform pg_temp.lim_keep('target', v_case.target::text);
		perform pg_temp.lim_keep('why', v_case.why);
		perform pg_temp.lim_keep('resets', v_case.resets);
		for v_round in 1 .. 2 loop
			perform public.qorpera_reckon_plan_rooms_again(v_login);
			perform pg_temp.base_assert((pg_temp.yk_room()).places = v_case.places, v_case.name || ', reading ' || v_round || ': '
				|| coalesce(to_jsonb(pg_temp.yk_room()), 'null')::text);
		end loop;
	end loop;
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
