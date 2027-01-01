-- @fixture 1491_a_refused_login_says_so.test.sql until "savepoint the_story;"

create function pg_temp.st_read() returns jsonb language sql as $$
	select pg_temp.cis_member(pg_temp.clp_owner(), format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company()))
$$;
create function pg_temp.st_why(p_wanted text, p_what text) returns jsonb language plpgsql as $$
declare v jsonb := pg_temp.st_read();
begin
	if v #>> '{still,why}' is distinct from p_wanted then
		raise exception '%: the company stands still because %, not %. Check-in %, needs %, waiting %', p_what, v #>> '{still,why}', p_wanted,
			v -> 'checkIn', v -> 'needs', v -> 'waiting'; end if;
	return v;
end $$;
create function pg_temp.st_queue(p_age interval, p_more jsonb default '{}') returns void language plpgsql as $$
declare v_surface uuid;
begin
	insert into public.qorpera_surfaces(profile_id, slug, title, surface_group, archetype, source_kind)
	values (pg_temp.clp_company(), 'st-page', 'Page', 'products', 'live_build', 'folder') returning id into v_surface;
	set local session_replication_role = replica;
	insert into public.qorpera_surface_sessions(profile_id, surface_id, title, prompt, origin_kind, state, created_at, turn_member_initiated,
		waiting_on_usage_user_id, waiting_on_usage_until)
	values (pg_temp.clp_company(), v_surface, 'Prices', 'Prices.', 'cofounder', 'queued', clock_timestamp() - p_age, false,
		(p_more ->> 'user')::uuid, (p_more ->> 'until')::timestamptz);
	set local session_replication_role = origin;
end $$;
create function pg_temp.st_settle() returns void language sql as $$
	update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp() where status = 'queued';
	update public.qorpera_action_reviews set answer = 'deny', answered_at = clock_timestamp() where answer is null and decision = 'ask';
$$;

select pg_temp.st_settle() \g /dev/null
savepoint looks;
do $$
declare v jsonb; v_binding jsonb; v_needs boolean;
begin
	v_binding := pg_temp.say_run(false);
	v := pg_temp.st_read();
	v_needs := v -> 'needs' <> '[]';
	perform pg_temp.st_why(case when v_needs then 'waits' else 'nothing_found' end, 'it looked and started nothing');
	perform pg_temp.base_assert((v #>> '{still,since}')::timestamptz > clock_timestamp() - interval '1 minute' and v #> '{still,worked}' = 'true'
		and v #>> '{checkIn,last,ended}' = 'completed' and v #>> '{checkIn,title}' = 'Co-Founder Pulse' and v #> '{checkIn,on}' = 'true'
		and v #>> '{checkIn,login,state}' = 'ready', 'with when it ended and what it looked with: ' || v::text);
	v_binding := pg_temp.say_run(true, 'UNCLASSIFIED');
	v := pg_temp.st_why('look_failed', 'its last look failed');
	update public.qorpera_surface_automations set enabled = false, turned_off_by = pg_temp.clp_owner() where id = (pg_temp.say_pulse()).id;
	v := pg_temp.st_why('check_in_off', 'a member switched the check-in off');
	perform pg_temp.base_assert(v #>> '{checkIn,offBecause}' = 'member' and v #>> '{checkIn,offBy}' = pg_temp.clp_owner()::text
		and v #> '{checkIn,nextAt}' = 'null', 'and who did: ' || (v -> 'checkIn')::text);
	insert into public.qorpera_company_execution_pauses(profile_id, paused_by_user_id, reason) values (pg_temp.clp_company(), pg_temp.clp_owner(), 'A test');
	v := pg_temp.st_why('paused', 'a pause comes before all else');
	perform pg_temp.base_assert(position('A test' in v::text) = 0, 'its note is the operator''s');
end $$;
rollback to savepoint looks;

do $$
declare v jsonb;
begin
	perform pg_temp.say_run(true);
	perform pg_temp.st_settle();
	v := pg_temp.st_why('refused', 'the login that pays is refused');
	perform pg_temp.base_assert(v #> '{checkIn,on}' = 'true' and v #>> '{checkIn,login,provider}' = 'chatgpt', 'while the check-in still tries: ' || (v -> 'checkIn')::text);
	perform pg_temp.say_three();
	v := pg_temp.st_why('refused', 'and after it was switched off');
	perform pg_temp.base_assert(v #>> '{checkIn,offBecause}' = 'refused' and v #>> '{checkIn,ownerUserId}' = pg_temp.clp_owner()::text,
		'by the refusals: ' || (v -> 'checkIn')::text);
end $$;
rollback to savepoint looks;

do $$
declare v jsonb;
begin
	perform pg_temp.say_run(false);
	perform pg_temp.crr_set((pg_temp.say_pulse()).id, true);
	perform pg_temp.st_settle();
	perform pg_temp.crr_full(pg_temp.clp_owner());
	v := pg_temp.st_why('used_up', 'the plan is used up');
	perform pg_temp.base_assert((v #>> '{still,until}')::timestamptz > clock_timestamp() and v #>> '{checkIn,login,provider}' = 'claude',
		'until it starts afresh: ' || (v -> 'still')::text);
	perform pg_temp.crr_room();
	set local session_replication_role = replica;
	update public.qorpera_claude_logins set status = 'needs_sign_in', needs_sign_in_at = clock_timestamp(), encrypted_envelope = null,
		envelope_sha256 = null, key_id = null where owner_user_id = pg_temp.clp_owner();
	set local session_replication_role = origin;
	perform pg_temp.st_why('signed_out', 'the login needs a new sign-in');
end $$;
rollback to savepoint looks;

do $$
declare v jsonb;
begin
	perform pg_temp.say_run(false);
	perform pg_temp.st_settle();
	perform pg_temp.st_queue(interval '1 minute');
	perform pg_temp.st_why('starting', 'work that was just begun is no standstill of its own');
	update public.qorpera_surface_sessions set created_at = clock_timestamp() - interval '12 minutes' where title = 'Prices';
	perform pg_temp.st_why('not_started', 'work that never started');
	update public.qorpera_surface_sessions set waiting_on_usage_user_id = pg_temp.clp_owner(), waiting_on_usage_until = '2999-01-01T00:00:00Z' where title = 'Prices';
	v := pg_temp.st_why('used_up', 'all of it waits for a login');
	perform pg_temp.base_assert((v #>> '{still,until}')::timestamptz = '2999-01-01T00:00:00Z', 'until it is free again: ' || (v -> 'still')::text);
	update public.qorpera_surface_sessions set state = 'needs_input', question = '{"text":"Which price?","options":[]}' where title = 'Prices';
	v := pg_temp.st_why('waits', 'it looked, and a question waits');
	perform pg_temp.base_assert(v -> 'needs' @> '[{"kind":"question","what":"Which price?"}]', 'for the member: ' || (v -> 'needs')::text);
end $$;
rollback to savepoint looks;

do $$
declare v jsonb; v_share uuid;
begin
	perform pg_temp.base_assert(pg_temp.st_read() @> '{"places":null,"plans":0}', 'no share, no places');
	insert into public.qorpera_plan_room_companies(profile_id) values (pg_temp.clp_company()) on conflict do nothing;
	insert into public.qorpera_plan_shares(profile_id, owner_user_id, claude_login_id, share_percent)
	values (pg_temp.clp_company(), pg_temp.clp_owner(), pg_temp.cwf_one(), 50) returning id into v_share;
	insert into public.qorpera_plan_rooms(share_id, hour, places, why, reckoned_at) values (v_share, date_trunc('hour', clock_timestamp()) - interval '1 hour', 4, 'ready', clock_timestamp()),
		(v_share, date_trunc('hour', clock_timestamp()), 9, 'ready', clock_timestamp());
	v := pg_temp.st_read();
	perform pg_temp.base_assert(v @> '{"places":9,"plans":1}', 'the newest room: ' || v::text);
	delete from public.qorpera_plan_room_companies where profile_id = pg_temp.clp_company();
	perform pg_temp.base_assert(pg_temp.st_read() @> '{"places":null,"plans":0}', 'a company that is not named has none');
end $$;
rollback to savepoint looks;

do $$
declare v jsonb;
begin
	perform pg_temp.base_commit(pg_temp.base_owner(), 'st-reading', jsonb_build_array(pg_temp.base_write('QorperaOS/vision/reading.md', 'reading',
		E'# The company now\n', '{"kind":"reading","sentence":"Three customers so far.","line":"Too few people know us.","attention":"customers",
		"things":[{"key":"customers","name":"Customers","shape":"people","full":30,"state":"Three","agents":[],"waitsFor":[]},
		{"key":"page","name":"Page","shape":"screen","full":80,"state":"Live","agents":[],"waitsFor":[]},
		{"key":"money","name":"Money","shape":"coin","full":10,"state":"Little","agents":[],"waitsFor":[]}],"changes":[],"notes":[]}'::jsonb)));
	v := pg_temp.st_read() -> 'aim';
	perform pg_temp.base_assert(v @> '{"from":"reading","says":"Three customers so far.","line":"Too few people know us."}', 'the reading speaks: ' || v::text);
	insert into public.qorpera_to_prove(profile_id, number, place, says) values (pg_temp.clp_company(), 0, 'aim', 'Ten customers');
	perform pg_temp.base_assert(pg_temp.st_read() #>> '{aim,says}' = 'Ten customers', 'an aim comes first');
end $$;
rollback;
