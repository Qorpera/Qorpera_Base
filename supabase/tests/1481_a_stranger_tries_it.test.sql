-- @fixture 1480_what_must_be_true.test.sql until "savepoint tp_tools;"

create function pg_temp.st_stranger(p_session uuid) returns public.qorpera_surface_sessions language sql as $$
	select * from public.qorpera_surface_sessions where tries_session_id = p_session order by created_at desc, id desc limit 1
$$;
create function pg_temp.st_read(p_session uuid) returns jsonb language sql as $$
	select pg_temp.cis_service(format('select public.qorpera_native_surface_read_session_turn(%L, %L, %L)', pg_temp.clp_company(), p_session,
		(pg_temp.cis_session(p_session)).lease_token))
$$;
create function pg_temp.st_builds(p_session uuid, p_head text) returns void language plpgsql as $$
declare v_turn jsonb := pg_temp.cis_turn(p_session);
begin
	if not exists (select 1 from public.qorpera_surface_changes where session_id = p_session) then
		perform pg_temp.cis_change(p_session, 'Price', p_head, 'index.html');
	end if;
	perform pg_temp.cis_done(v_turn, p_head);
end $$;
create function pg_temp.st_tries(p_session uuid, p_status text, p_saw text, p_head text default '1') returns uuid language plpgsql as $$
declare v_stranger uuid := (pg_temp.st_stranger(p_session)).id; v_turn jsonb := pg_temp.cis_turn(v_stranger);
begin
	if p_status is not null then
		perform pg_temp.cis_service(format('select public.qorpera_native_surface_report_progress(%L, %L, %L, null, null, %L)',
			pg_temp.clp_company(), v_stranger, v_turn ->> 'surfaceLease', jsonb_build_object('status', p_status, 'summary', p_saw)));
	end if;
	perform pg_temp.cis_done(v_turn, p_head);
	return v_stranger;
end $$;
create function pg_temp.st_reply(p_session uuid, p_text text) returns text language sql as $$
	select pg_temp.cis_member_error(pg_temp.cis_dana(), format('select public.qorpera_reply_surface_session(%L, %L)', p_session, p_text))
$$;
create function pg_temp.st_breaks(p_turn jsonb) returns void language plpgsql as $$
begin
	perform pg_temp.c4_end_job((p_turn ->> 'runId')::uuid, 'failed');
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L,
		p_outcome => ''failed'', p_summary => ''The coding turn did not finish.''))', p_turn ->> 'worker',
		(select lease_token from public.qorpera_coding_sessions where worker_id = (p_turn ->> 'worker')::uuid)));
end $$;
create function pg_temp.st_hears() returns text language plpgsql as $$
declare v text := (select string_agg(escalation.reason || ': ' || escalation.summary, ' | ' order by escalation.created_at)
	from public.qorpera_surface_escalations as escalation where escalation.resolved_at is null);
	v_wake public.qorpera_wake_occurrences;
begin
	for v_wake in select wake.* from public.qorpera_wake_occurrences as wake where wake.status = 'queued'
		and wake.source_kind = 'surface-escalation' loop
		perform pg_temp.cwf_end(pg_temp.cwf_go(v_wake));
	end loop;
	update public.qorpera_surface_escalations set resolved_at = clock_timestamp() where resolved_at is null;
	return coalesce(v, '');
end $$;

create function pg_temp.st_steer(p_run jsonb, p_session uuid) returns text language plpgsql as $$
begin
	perform pg_temp.cis_host(p_run, 'qorpera_native_surface_steer_session', jsonb_build_object('p_session_id', p_session, 'p_message', 'Go on',
		'p_run_id', p_run ->> 'runId'));
	return 'ok';
exception when others then return sqlerrm;
end $$;
create function pg_temp.st_own(p_session uuid, p_says text) returns text language plpgsql as $$
begin
	perform public.qorpera_native_to_prove_own(pg_temp.clp_company(), p_session, (pg_temp.cis_session(p_session)).lease_token, p_says, 'Put two in: both are there.');
	return 'ok';
exception when others then return sqlerrm;
end $$;
create function pg_temp.st_secret() returns void language plpgsql as $$
declare v_authority uuid; v_secret constant uuid := '14810000-0000-4000-8000-000000000071'; v_envelope constant bytea := 'sealed';
begin
	set local session_replication_role = replica;
	insert into public.qorpera_cloud_secret_broker_authorities(profile_id, service_origin, key_id, capability_sha256)
	values (pg_temp.clp_company(), 'https://broker.example.test', 'kek-1481', repeat('7', 64))
	on conflict (profile_id) do update set capability_sha256 = excluded.capability_sha256, key_id = excluded.key_id returning id into v_authority;
	insert into public.qorpera_cloud_secrets(id, profile_id, environment_id, broker_authority_id, owner_kind, owner_user_id, connector_id,
		secret_name, purpose, current_version, created_by_user_id)
	values (v_secret, pg_temp.clp_company(), pg_temp.cwf_environment(), v_authority, 'member', pg_temp.cis_dana(), 'environment', 'pay_key', 'Pays', 1,
		pg_temp.cis_dana());
	insert into public.qorpera_cloud_secret_versions(secret_id, version, broker_authority_id, key_id, encrypted_envelope, envelope_sha256,
		created_by_user_id)
	values (v_secret, 1, v_authority, 'kek-1481', v_envelope, encode(extensions.digest(v_envelope, 'sha256'), 'hex'), pg_temp.cis_dana());
	set local session_replication_role = origin;
end $$;
create function pg_temp.st_secrets(p_turn jsonb) returns text language plpgsql as $$
declare v_names jsonb := public.qorpera_read_coding_turn_context(p_turn - array['worker', 'surfaceLease']) -> 'secretNames'; v_self text := session_user;
	v_authority uuid := (select id from public.qorpera_cloud_secret_broker_authorities where profile_id = pg_temp.clp_company());
	v_lease uuid := (select lease_token from public.qorpera_coding_sessions where worker_id = (p_turn ->> 'worker')::uuid); v_served jsonb;
begin
	perform set_config('session_authorization', 'qorpera_secret_broker', true);
	v_served := public.qorpera_authorize_coding_environment(v_authority, repeat('7', 64), (p_turn ->> 'worker')::uuid, v_lease, 'exec-1461');
	perform set_config('session_authorization', v_self, true);
	return v_names::text || ' ' || jsonb_array_length(v_served -> 'secrets');
end $$;

select pg_temp.cis_service(format('select public.qorpera_service_bootstrap_company_surfaces(%L, %L)', pg_temp.clp_company(), pg_temp.cis_dana())) \g /dev/null
select pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_automation_login(%L, true)', (pg_temp.tp_pulse()).id)) \g /dev/null
insert into public.qorpera_fill_places_companies(profile_id, sentences_by) values (pg_temp.clp_company(), 'cofounder');
do $$
declare v_run jsonb := pg_temp.tp_check_in();
begin
	perform pg_temp.tp_says(v_run, '{"action":"aim","says":"People buy without help."}');
	perform pg_temp.tp_says(v_run, '{"action":"add","says":"A visitor sees what it costs.","shownWhen":"Open the front page: the price stands there.","ifFalse":"Nobody can buy."}');
	perform pg_temp.cis_keep('built', pg_temp.tp_starts(v_run, 'Show the price', 1)::text);
	perform pg_temp.cwf_end(v_run);
end $$;
savepoint st_ready;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_stranger public.qorpera_surface_sessions; v_turn jsonb; v_read jsonb; v jsonb; v_first uuid;
begin
	v_turn := pg_temp.cis_turn(v_session);
	v_read := pg_temp.st_read(v_session) -> 'toProve';
	perform pg_temp.base_assert(v_read = jsonb_build_object('kind', 'take', 'number', 1, 'list', E'Aim: People buy without help.\n1. A visitor sees'
		|| ' what it costs. Shown when: Open the front page: the price stands there. (yours)'), '1: its turn says what is its own: ' || v_read::text);
	perform pg_temp.cis_change(v_session, 'Price', '2', 'index.html');
	perform pg_temp.cis_done(v_turn, '2');
	v_stranger := pg_temp.st_stranger(v_session);
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'needs_input'
		and (pg_temp.cis_session(v_session)).current_activity = 'A stranger is trying it'
		and (pg_temp.cis_session(v_session)).verification_request_id = v_stranger.id, '1: it waits for a stranger');
	perform pg_temp.base_assert(v_stranger.state = 'queued' and v_stranger.is_internal
		and v_stranger.claude_binding_id = (pg_temp.cis_session(v_session)).claude_binding_id
		and v_stranger.claude_model = (pg_temp.cis_session(v_session)).claude_model
		and v_stranger.origin_ref ->> 'triesCommit' = repeat('2', 40), '1: the same login pays for the stranger: ' || to_jsonb(v_stranger)::text);
	perform pg_temp.base_assert(pg_temp.st_hears() = '', '1: and nobody is woken before they have tried');
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_get_surface_workspace(%L)', pg_temp.cis('shop')));
	perform pg_temp.base_assert(position(v_stranger.id::text in v::text) = 0, '1: the owner''s list of sessions does not show the stranger');

	v_turn := pg_temp.cis_turn(v_stranger.id);
	perform pg_temp.base_assert((pg_temp.cwf_run(v_turn)).sponsor_binding_id = v_stranger.claude_binding_id
		and (pg_temp.c4_worker((v_turn ->> 'worker')::uuid)).claude_login_id = pg_temp.cis('login')::uuid, '2: an ordinary turn on that login');
	v := (select dispatch from public.qorpera_runtime_workers where id = (v_turn ->> 'worker')::uuid);
	perform pg_temp.base_assert(v ->> 'context' = '' and v ->> 'definitionOfDone' like 'You have tried it%' and v ->> 'authority' like '%commit nothing.'
		and v ->> 'goal' = E'A visitor sees what it costs.\nOpen the front page: the price stands there.', '2: and is told to try, not to build: ' || v::text);
	v_read := pg_temp.st_read(v_stranger.id);
	perform pg_temp.base_assert(v_read -> 'toProve' = jsonb_build_object('kind', 'stranger', 'says', 'A visitor sees what it costs.',
		'shownWhen', 'Open the front page: the price stands there.', 'commitSha', repeat('2', 40)), '2: its sentence and the commit: ' || v_read::text);
	perform pg_temp.cis_service(format('select public.qorpera_native_surface_report_progress(%L, %L, %L, null, null, %L)', pg_temp.clp_company(),
		v_stranger.id, v_turn ->> 'surfaceLease', '{"status":"failed","summary":"The price is not there on a phone.\nFor the drawer: The logo is blurred."}'));
	perform pg_temp.cis_done(v_turn, '7');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_surface_changes where session_id = v_stranger.id),
		'2: whatever a stranger commits is staged nowhere');
	v_first := v_stranger.id;
	perform pg_temp.base_assert((pg_temp.cis_session(v_first)).state = 'discarded'
		and exists (select 1 from public.qorpera_surface_jobs where session_id = v_first and kind = 'cleanup_session'), '2: its place is cleared');
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'queued'
		and (select followup like '%does not work yet. The price is not there on a phone.' from public.qorpera_surface_build_handbacks
			where session_id = v_session), '2: the work goes back with the one thing that stopped them');
	perform pg_temp.base_assert((pg_temp.tp_entry(2)).says = 'The logo is blurred.' and (pg_temp.tp_entry(2)).place = 'drawer'
		and (pg_temp.tp_entry(1)).last_seen = 'The price is not there on a phone.' and (pg_temp.tp_entry(1)).fails = 0, '2: the rest to the drawer');

	perform pg_temp.st_builds(v_session, '3');
	perform pg_temp.base_assert((pg_temp.st_stranger(v_session)).id <> v_first
		and (pg_temp.st_stranger(v_session)).origin_ref ->> 'triesCommit' = repeat('3', 40), '3: another stranger tries what is there now: '
		|| to_jsonb(pg_temp.st_stranger(v_session))::text);
	perform pg_temp.st_tries(v_session, 'passed', 'The price stands there, also on a phone.');
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'ready' and (pg_temp.tp_entry(1)).ended_as = 'proven'
		and (pg_temp.tp_entry(1)).ended_by_session_id = v_session, '3: proven, and it waits for the owner''s yes');
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_surface_session_messages where session_id = v_session
		and body = 'A stranger tried it, and it works. The price stands there, also on a phone.'), '3: the owner reads what they saw');
	v := to_jsonb(pg_temp.st_hears());
	perform pg_temp.base_assert(v #>> '{}' = 'verified_ready: A stranger tried it, and it works. The price stands there, also on a phone.',
		'3: the Co-Founder hears once: ' || v::text);
	perform pg_temp.base_assert((select to_jsonb(week) - 'what' = jsonb_build_object('nr', 1, 'place', 'Shop', 'title', 'Show the price',
		'entry', 1, 'ended_as', 'proven', 'fails', 0, 'strangers', 2) from public.qorpera_to_prove_week(pg_temp.clp_company()) as week),
		'3: the week''s list for the judges');

	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_discard_surface_session(%L, ''Too loud'')', v_session));
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).place = 'list' and (pg_temp.tp_entry(1)).last_seen = 'It worked, but the owner said no: Too loud',
		'4: the owner''s no opens the entry again');
	perform pg_temp.cis_all_paid('4');
end $$;
rollback to savepoint st_ready;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_run jsonb; v_stranger uuid; v text;
begin
	perform pg_temp.st_builds(v_session, '2');
	perform pg_temp.st_tries(v_session, 'failed', 'No price.');
	perform pg_temp.st_builds(v_session, '3');
	perform pg_temp.st_tries(v_session, 'failed', 'Still no price.');
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'failed' and (pg_temp.tp_entry(1)).fails = 1
		and (pg_temp.tp_entry(1)).place = 'list', '5: after a second no the entry is free again');
	v := pg_temp.st_hears();
	perform pg_temp.base_assert(v = 'verification_failed: Two strangers tried it, and it does not work yet. Still no price.', '5: the Co-Founder hears: ' || v);
	v_run := pg_temp.tp_check_in();
	v_session := pg_temp.tp_starts(v_run, 'Try again', 1);
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.st_builds(v_session, '4');
	perform pg_temp.st_tries(v_session, 'failed', 'No.');
	perform pg_temp.st_builds(v_session, '5');
	perform pg_temp.st_tries(v_session, 'failed', 'No.');
	perform pg_temp.st_hears();
	v_run := pg_temp.tp_check_in();
	perform pg_temp.tp_start_refused(v_run, 1, 'failed twice');
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.base_assert(public.qorpera_to_prove_text(pg_temp.clp_company(), true) like '%LOCKED%', '5: locked after two sessions');
	perform public.qorpera_to_prove_change(pg_temp.clp_company(), '{"action":"reword","number":1,"says":"A visitor sees one price."}');
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).fails = 0, '5: said smaller, it is open');
end $$;
rollback to savepoint st_ready;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_stranger uuid; v_turn jsonb; v text;
begin
	perform pg_temp.st_builds(v_session, '2');
	perform pg_temp.st_tries(v_session, null, null);
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'failed' and (pg_temp.tp_entry(1)).fails = 0
		and pg_temp.st_hears() = 'verification_failed: No stranger could try it. Retry the turn before shipping.', '6: silence proves nothing and costs nothing');
end $$;
rollback to savepoint st_ready;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_stranger uuid; v_turn jsonb;
begin
	perform pg_temp.st_builds(v_session, '2');
	v_stranger := (pg_temp.st_stranger(v_session)).id;
	v_turn := pg_temp.cis_turn(v_stranger);
	perform pg_temp.st_breaks(v_turn);
	perform pg_temp.base_assert((pg_temp.cis_session(v_stranger)).state = 'queued' and (pg_temp.cis_session(v_session)).state = 'needs_input',
		'7: a stranger whose turn breaks tries once more');
end $$;
rollback to savepoint st_ready;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_turn jsonb;
begin
	v_turn := pg_temp.cis_turn(v_session);
	perform pg_temp.cis_done(v_turn, '1');
	perform pg_temp.base_assert((pg_temp.st_stranger(v_session)).id is null and (pg_temp.cis_session(v_session)).state = 'ready'
		and public.qorpera_to_prove_text(pg_temp.clp_company(), true) like '%Free.%', '8: with nothing made there is nothing to try, and the entry is free');
end $$;
rollback to savepoint st_ready;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_done uuid; v_next uuid; v_stranger uuid;
begin
	insert into public.qorpera_plan_room_companies(profile_id) values (pg_temp.clp_company());
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_plan_share(%L, %L, 100)', pg_temp.clp_company(), pg_temp.cis('login')));
	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, resets_at, reckoned_at)
	select id, date_trunc('hour', clock_timestamp()), 1, 1, 'ready', clock_timestamp() + interval '3 days', clock_timestamp()
	from public.qorpera_plan_shares where login_id = pg_temp.cis('login')::uuid
	on conflict do nothing;
	update public.qorpera_plan_rooms set places = 1;
	update public.qorpera_fill_places_companies set finished_limit = 1;
	perform pg_temp.st_builds(v_session, '2');
	v_stranger := (pg_temp.st_stranger(v_session)).id;
	select (public.qorpera_service_start_surface_session(pg_temp.clp_company(), pg_temp.cis('shop')::uuid, 'Done', 'Done',
		p_claude_binding_id => (pg_temp.tp_pulse()).claude_binding_id, p_claude_model => 'claude-opus-5-6', p_claude_effort => 'high')
		->> 'sessionId')::uuid into v_done;
	insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, kind, status, head_sha)
	values (pg_temp.clp_company(), pg_temp.cis('shop')::uuid, v_done, 1, 'Done', 'git_range', 'staged', repeat('9', 40));
	update public.qorpera_surface_sessions set state = 'ready' where id = v_done;
	select (public.qorpera_service_start_surface_session(pg_temp.clp_company(), pg_temp.cis('portal')::uuid, 'Next', 'Next',
		p_claude_binding_id => (pg_temp.tp_pulse()).claude_binding_id, p_claude_model => 'claude-opus-5-6', p_claude_effort => 'high')
		->> 'sessionId')::uuid into v_next;
	update public.qorpera_surface_sessions set created_at = created_at - interval '1 hour' where id = v_next;
	perform pg_temp.cis_claim('sessions');
	perform pg_temp.base_assert((pg_temp.cis_session(v_stranger)).state = 'running' and (pg_temp.cis_session(v_next)).state = 'queued',
		'10: the one place goes to the stranger, though its interface is full and other work came first: '
		|| (pg_temp.cis_session(v_stranger)).state || ', ' || (pg_temp.cis_session(v_next)).state);
end $$;
rollback to savepoint st_ready;

update public.qorpera_fill_places_companies set sentences_by = 'session';
do $$
declare v_run jsonb := pg_temp.tp_check_in(); v_session uuid; v_asked uuid; v_turn jsonb; v_read jsonb; v_talk jsonb; v text;
begin
	perform pg_temp.tp_start_refused(v_run, 1, 'keeps no list to take from');
	v_session := pg_temp.tp_starts(v_run, 'Add a basket', null);
	perform pg_temp.cwf_end(v_run);
	v_turn := pg_temp.cis_turn(v_session);
	v_read := pg_temp.st_read(v_session) -> 'toProve';
	perform pg_temp.base_assert(v_read = jsonb_build_object('kind', 'write', 'list', E'Aim: People buy without help.\n1. A visitor sees what it costs.'
		|| ' Taken by "Show the price".'), '9: the session is asked for its own sentence and sees the others'': ' || v_read::text);
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_native_to_prove_own(%L, %L, %L, %L, %L)::text)', pg_temp.clp_company(), v_session,
		v_turn ->> 'surfaceLease', 'A visitor can keep two things.', 'Put two in the basket: both are there.'));
	v_read := pg_temp.st_read(v_session) -> 'toProve';
	perform pg_temp.base_assert(v_read ->> 'kind' = 'take' and v_read ->> 'number' = '2', '9: then it has its own: ' || v_read::text);
	perform pg_temp.cis_change(v_session, 'Basket', '4', 'basket.html');
	perform pg_temp.cis_done(v_turn, '4');
	perform pg_temp.base_assert((pg_temp.st_stranger(v_session)).prompt = E'A visitor can keep two things.\nPut two in the basket: both are there.',
		'9: and a stranger tries that');
	perform pg_temp.st_tries(v_session, 'passed', 'Both are there.');
	perform pg_temp.base_assert((pg_temp.tp_entry(2)).ended_as = 'proven', '9: proven');
	perform pg_temp.st_hears();
	v_talk := pg_temp.cis_post(pg_temp.cis_dana(), pg_temp.cwf_alice(), 'Build a thing');
	v_asked := pg_temp.tp_starts(v_talk, 'Asked for', null);
	perform pg_temp.cwf_end(v_talk);
	v_turn := pg_temp.cis_turn(v_asked);
	perform pg_temp.base_assert(pg_temp.st_read(v_asked) -> 'toProve' = 'null', '9: what a member asked for owes no sentence');
	perform pg_temp.cis_change(v_asked, 'Thing', '5', 'thing.html');
	perform pg_temp.cis_done(v_turn, '5');
	perform pg_temp.base_assert((pg_temp.cis_session(v_asked)).state = 'ready' and (pg_temp.st_stranger(v_asked)).id is null, '9: and meets no stranger');
end $$;
rollback to savepoint st_ready;

do $$
declare v_talk jsonb := pg_temp.cis_post(pg_temp.cis_dana(), (select staff_agent_id from public.qorpera_company_cofounders
	where profile_id = pg_temp.clp_company()), 'Thanks');
begin
	update public.qorpera_surface_sessions set state = 'discarded' where id = pg_temp.cis('built')::uuid;
	perform pg_temp.tp_refuses(v_talk, '{"action":"proven","number":1,"note":"The owner confirmed"}', 'Unknown action');
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).place = 'list', '11: a member''s thanks proves nothing');
end $$;
rollback to savepoint st_ready;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_run jsonb;
begin
	perform pg_temp.st_builds(v_session, '2');
	perform pg_temp.st_tries(v_session, 'passed', 'Fine.');
	perform pg_temp.st_hears();
	v_run := pg_temp.tp_check_in();
	perform pg_temp.base_assert(pg_temp.st_steer(v_run, v_session) = 'ok', '12: the Co-Founder may go on with proven work');
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).place = 'list' and (pg_temp.tp_entry(1)).ended_by_session_id is null
		and (pg_temp.cis_session(v_session)).to_prove_id is not null, '12: and what it proved is open again');
	perform pg_temp.st_builds(v_session, '3');
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'needs_input'
		and (pg_temp.st_stranger(v_session)).origin_ref ->> 'triesCommit' = repeat('3', 40), '12: so a stranger tries the new version');
end $$;
rollback to savepoint st_ready;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_run jsonb; v text;
begin
	for v_round in 1 .. 2 loop
		perform pg_temp.st_builds(v_session, (v_round * 2)::text);
		perform pg_temp.st_tries(v_session, 'failed', 'No.');
		perform pg_temp.st_builds(v_session, (v_round * 2 + 1)::text);
		perform pg_temp.st_tries(v_session, 'failed', 'No.');
		perform pg_temp.st_hears();
		v_run := pg_temp.tp_check_in();
		v := pg_temp.st_steer(v_run, v_session);
		perform pg_temp.cwf_end(v_run);
		perform pg_temp.base_assert((pg_temp.tp_entry(1)).fails = v_round and (v = 'ok') = (v_round = 1), '13: the lock holds for the session that has the entry: '
			|| v_round || ' ' || v);
	end loop;
	perform pg_temp.base_assert(v like '%entry%' and (pg_temp.cis_session(v_session)).state = 'failed', '13: and says why: ' || v);
	perform pg_temp.base_assert(pg_temp.st_reply(v_session, 'Go on anyway') = 'ok' and (pg_temp.cis_session(v_session)).state = 'queued',
		'13: a member may always go on');
end $$;
rollback to savepoint st_ready;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_run jsonb; v text;
begin
	perform pg_temp.st_builds(v_session, '2');
	perform pg_temp.st_tries(v_session, null, null);
	perform pg_temp.st_hears();
	v_run := pg_temp.tp_check_in();
	perform pg_temp.tp_says(v_run, '{"action":"drawer","number":1}');
	v := pg_temp.st_steer(v_run, v_session);
	perform pg_temp.base_assert(v like '%entry%' and (pg_temp.cis_session(v_session)).state = 'failed', '14: work whose entry is gone goes no further: ' || v);
end $$;
rollback to savepoint st_ready;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_turn jsonb;
begin
	v_turn := pg_temp.cis_turn(v_session);
	perform pg_temp.cis_change(v_session, 'Price', '2', 'index.html');
	perform pg_temp.c4_end_job((v_turn ->> 'runId')::uuid, 'completed');
	perform pg_temp.cis_service(format('select public.qorpera_native_surface_cancel_session_turn(%L, %L)', pg_temp.clp_company(), v_session));
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'failed', '15: stopping a turn halfway brings no untried work to the owner, it is '
		|| (pg_temp.cis_session(v_session)).state);
end $$;
rollback to savepoint st_ready;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_stranger uuid; v_turn jsonb; v_worker uuid;
begin
	perform pg_temp.st_builds(v_session, '2');
	v_stranger := (pg_temp.st_stranger(v_session)).id;
	v_turn := pg_temp.cis_turn(v_stranger);
	v_worker := (v_turn ->> 'worker')::uuid;
	perform pg_temp.base_assert(pg_temp.st_reply(v_session, 'Make it larger') = 'ok', '16: the owner replies');
	perform pg_temp.base_assert((pg_temp.cis_session(v_stranger)).state = 'discarded'
		and (select state = 'cancelled' from public.qorpera_runtime_workers where id = v_worker)
		and (select phase = 'cancelled' and archived_at is not null from public.qorpera_coding_sessions where worker_id = v_worker)
		and (pg_temp.tp_entry(1)).place = 'list' and (pg_temp.cis_session(v_session)).state = 'queued', '16: a stranger nobody waits for is stopped');
end $$;
rollback to savepoint st_ready;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid;
begin
	perform pg_temp.st_builds(v_session, '2');
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_discard_surface_session(%L)', v_session));
	perform pg_temp.base_assert((pg_temp.st_stranger(v_session)).state = 'discarded', '17: also when the work is discarded');
end $$;
rollback to savepoint st_ready;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_stranger uuid;
begin
	perform pg_temp.st_builds(v_session, '2');
	v_stranger := pg_temp.st_tries(v_session, 'passed', 'Fine.');
	perform pg_temp.base_assert((select worker.state <> 'active' and coding.archived_at is not null
		from public.qorpera_runtime_workers as worker join public.qorpera_coding_sessions as coding on coding.worker_id = worker.id
		where worker.surface_session_id = v_stranger), '18: a stranger who is done leaves the machine');
end $$;
rollback to savepoint st_ready;

do $$
declare v_session uuid := pg_temp.cis('built')::uuid; v_turn jsonb;
begin
	perform pg_temp.st_secret();
	v_turn := pg_temp.cis_turn(v_session);
	perform pg_temp.base_assert(pg_temp.st_secrets(v_turn) = '["PAY_KEY"] 1', '19: who builds has the secret: ' || pg_temp.st_secrets(v_turn));
	perform pg_temp.cis_change(v_session, 'Price', '2', 'index.html');
	perform pg_temp.cis_done(v_turn, '2');
	v_turn := pg_temp.cis_turn((pg_temp.st_stranger(v_session)).id);
	perform pg_temp.base_assert(pg_temp.st_secrets(v_turn) = '[] 0', '19: who tries has none: ' || pg_temp.st_secrets(v_turn));
end $$;
rollback to savepoint st_ready;

do $$
declare v_run jsonb := pg_temp.tp_check_in();
begin
	update public.qorpera_surface_sessions set state = 'discarded' where id = pg_temp.cis('built')::uuid;
	update public.qorpera_to_prove set fails = 2 where id = (pg_temp.tp_entry(1)).id;
	perform pg_temp.tp_refuses(v_run, '{"action":"reword","number":1}', 'say it smaller');
	perform pg_temp.tp_refuses(v_run, '{"action":"reword","number":1,"says":"a visitor sees what it costs"}', 'say it smaller');
	perform pg_temp.tp_says(v_run, '{"action":"false","number":1,"note":"No."}');
	perform pg_temp.tp_refuses(v_run, '{"action":"add","number":1}', 'say it smaller');
	perform pg_temp.tp_refuses(v_run, '{"action":"add","says":"A visitor sees what it costs","shownWhen":"Look.","ifFalse":"Lost."}', 'says that already');
	perform pg_temp.tp_says(v_run, '{"action":"add","number":1,"says":"A visitor sees one price."}');
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).fails = 0 and (pg_temp.tp_entry(1)).place = 'list', '20: only new words open the lock');
end $$;
rollback to savepoint st_ready;

update public.qorpera_fill_places_companies set sentences_by = 'session';
do $$
declare v_run jsonb := pg_temp.tp_check_in(); v_session uuid; v_turn jsonb; v_first text; v_again text;
begin
	perform pg_temp.tp_refuses(v_run, '{"action":"add","says":"B","shownWhen":"C","ifFalse":"D"}', 'Each session writes its own');
	v_session := pg_temp.tp_starts(v_run, 'Add a basket', null);
	perform pg_temp.cwf_end(v_run);
	v_turn := pg_temp.cis_turn(v_session);
	v_first := pg_temp.st_own(v_session, 'A visitor can keep two things.');
	v_again := pg_temp.st_own(v_session, 'A visitor sees a basket.');
	perform pg_temp.base_assert(v_first = 'ok' and v_again <> 'ok' and (pg_temp.tp_entry(2)).says = 'A visitor can keep two things.',
		'21: a sentence is written once: ' || v_again);
	perform pg_temp.cis_done(v_turn, '1');
	update public.qorpera_fill_places_companies set sentences_by = 'cofounder';
	perform pg_temp.base_assert((pg_temp.tp_entry(2)).place = 'drawer' and (pg_temp.tp_entry(1)).place = 'list',
		'21: what sessions wrote and nobody showed does not land on the common list');
end $$;
rollback to savepoint st_ready;

update public.qorpera_fill_places_companies set sentences_by = 'session';
do $$
declare v_run jsonb := pg_temp.tp_check_in(); v_session uuid; v_turn jsonb;
begin
	v_session := pg_temp.tp_starts(v_run, 'Add a basket', null);
	perform pg_temp.cwf_end(v_run);
	v_turn := pg_temp.cis_turn(v_session);
	perform pg_temp.cis_change(v_session, 'Basket', '4', 'basket.html');
	perform pg_temp.base_assert(pg_temp.st_own(v_session, 'A visitor sees a basket.') <> 'ok', '22: no sentence is fitted to what is made already');
	perform pg_temp.cis_done(v_turn, '4');
	perform pg_temp.base_assert((pg_temp.cis_session(v_session)).state = 'failed' and (pg_temp.st_stranger(v_session)).id is null,
		'22: work without one ends there');
end $$;
rollback;
