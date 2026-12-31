-- @fixture 924_folder_runtime_base.test.sql until "-- 5. Wake policies"

create function pg_temp.sb_done(p_binding jsonb) returns void language sql as $$
	select pg_temp.base_public_send(p_binding, 'final', 'sb-final');
	update public.qorpera_runner_jobs set status = 'completed', result = '{}', finished_at = clock_timestamp(),
		terminal_lease_token_sha256 = lease_token_sha256, lease_token_sha256 = null, lease_expires_at = null
	where id = (p_binding ->> 'jobId')::uuid
$$;
create function pg_temp.sb_file(p_binding jsonb, p_path text) returns void language sql as $$
	select pg_temp.base_commit(pg_temp.wb_actor(p_binding), 'sb-file-' || md5(p_path), jsonb_build_array(
		jsonb_build_object('op', 'write', 'path', p_path, 'file', pg_temp.base_stage('Text of ' || p_path))));
$$;
create function pg_temp.sb_read() returns jsonb language sql as $$
	select public.qorpera_company_self_building('92400000-0000-4000-8000-000000000010', now() - interval '1 day',
		clock_timestamp() + interval '1 minute')
$$;
create function pg_temp.sb_is(p_path text[], p_wanted jsonb, p_what text) returns void language plpgsql as $$
declare v jsonb := pg_temp.sb_read();
begin
	perform pg_temp.base_assert(v #> p_path = p_wanted, format('%s: %s is %s, not %s in %s', p_what, p_path, v #> p_path, p_wanted, v));
end $$;
create function pg_temp.sb_routine_run(p_key text) returns jsonb language plpgsql as $$
declare v_wake uuid := pg_temp.wb_slot('14740000-0000-4000-8000-0000000000e1', p_key);
begin
	perform pg_temp.base_materialize();
	return pg_temp.base_start(pg_temp.wb_wake_run(v_wake));
end $$;

select pg_temp.wb_end_runs(staff) from unnest(array['92400000-0000-4000-8000-000000000030', '92400000-0000-4000-8000-000000000031',
	'92400000-0000-4000-8000-000000000032']::uuid[]) as staff \g /dev/null
select pg_temp.sb_is('{results,selfShare}', 'null', 'a company with no result has no share');
do $$
declare v jsonb := pg_temp.wb_posted('92400000-0000-4000-8000-000000000030', 'Write the price list.');
begin
	perform pg_temp.base_commit(pg_temp.wb_actor(v), 'sb-shop-folder', jsonb_build_array(jsonb_build_object('op', 'mkdir', 'path', 'Shop')));
	perform pg_temp.sb_file(v, 'Shop/prices.md');
	perform pg_temp.sb_file(v, 'QorperaOS/agents/alice/memory/notes.md');
	perform pg_temp.sb_done(v);
end $$;
select pg_temp.sb_is('{kinds}', '{"files":{"self":0,"answered":0,"asked":2}}', 'work on a message is asked');
select pg_temp.sb_is('{results,selfShare}', '0.000', 'only asked work is no self-building');

select pg_temp.base_commit(pg_temp.base_owner(), 'sb-routine-plan', jsonb_build_array(pg_temp.wb_routine('QorperaOS/agents/bob/routines/plan.md',
	pg_temp.wb_rparse('14740000-0000-4000-8000-0000000000e1', 'Plan', pg_temp.wb_every())))) \g /dev/null
do $$
declare v jsonb := pg_temp.sb_routine_run('one'); v_message jsonb; v_carol jsonb;
begin
	perform pg_temp.sb_file(v, 'Shop/plan.md');
	perform pg_temp.base_public_send(v, 'progress', 'sb-ack');
	v_message := public.qorpera_send_coworker_message(v, '92400000-0000-4000-8000-000000000032', 'sb-carol', 'Compare three suppliers.');
	perform pg_temp.base_materialize();
	v_carol := pg_temp.base_start(pg_temp.wb_wake_run((v_message ->> 'occurrenceId')::uuid));
	perform pg_temp.sb_file(v_carol, 'Shop/suppliers.md');
	perform pg_temp.sb_done(v_carol);
	perform set_config('qorpera_test.sb_bob', v::text, true);
end $$;
select pg_temp.sb_is('{kinds,files}', '{"self":2,"answered":0,"asked":2}', 'a routine and what it hands on are the company''s own');
select pg_temp.sb_is('{results,selfUnhelped}', '2', 'nobody helped');

do $$
declare v jsonb; v_message jsonb; v_carol jsonb;
begin
	v := pg_temp.wb_posted('92400000-0000-4000-8000-000000000030', 'Ask Carol for a logo brief.');
	perform pg_temp.base_public_send(v, 'progress', 'sb-ack-2');
	v_message := public.qorpera_send_coworker_message(v, '92400000-0000-4000-8000-000000000032', 'sb-logo', 'Write a logo brief.');
	perform pg_temp.sb_done(v);
	perform pg_temp.base_materialize();
	v_carol := pg_temp.base_start(pg_temp.wb_wake_run((v_message ->> 'occurrenceId')::uuid));
	perform pg_temp.sb_file(v_carol, 'Shop/logo.md');
	perform pg_temp.sb_done(v_carol);
end $$;
select pg_temp.sb_is('{kinds,files}', '{"self":2,"answered":0,"asked":3}', 'work passed on from a message is asked');

do $$
declare v jsonb := current_setting('qorpera_test.sb_bob')::jsonb; v_ask jsonb; v_wake public.qorpera_wake_occurrences; v_run jsonb;
	v_request constant jsonb := '{"tool":"send_email","effect":"external","action":{"title":"Send an email","target":"a@b.test"},
		"ruleIds":[],"proposedRule":null,"reviewerModel":"gpt-6-luna"}';
begin
	perform public.qorpera_record_action_review(v, v_request || jsonb_build_object('callId', 'sb-no', 'argumentSha256', repeat('1a', 32),
		'decision', 'deny', 'builtIn', 'not_requested', 'reason', 'The routine did not ask for this.'));
	v_ask := public.qorpera_record_action_review(v, v_request || jsonb_build_object('callId', 'sb-ask', 'argumentSha256', repeat('1b', 32),
		'decision', 'ask', 'builtIn', 'none', 'reason', 'Unsure a member wants this.'));
	perform pg_temp.base_assert((v_ask ->> 'card')::boolean, 'the ask is a card: ' || v_ask::text);
	perform pg_temp.sb_done(v);
	perform pg_temp.sb_is('{stops,cards}', '{"asked":1,"unanswered":1,"medianHoursToAnswer":null}', 'a card waits');
	perform pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000001');
	perform public.qorpera_answer_action_review((v_ask ->> 'reviewId')::uuid, extensions.gen_random_uuid(), 'allow_once', null,
		(current_setting('qorpera_test.base_sponsor')::jsonb ->> 'binding_id')::uuid, 1);
	perform pg_temp.base_materialize();
	select wake.* into strict v_wake from public.qorpera_wake_occurrences wake where wake.origin_run_id = (v ->> 'runId')::uuid
		and wake.wake_kind = 'room';
	v_run := pg_temp.base_start(v_wake.run_id);
	perform pg_temp.sb_file(v_run, 'Shop/sent.md');
	perform pg_temp.sb_done(v_run);
end $$;
select pg_temp.sb_is('{results}', '{"self":3,"asked":3,"answered":0,"selfShare":0.500,"selfUnhelped":2}', 'an approval helps, it does not begin');
select pg_temp.sb_is('{stops,cards}', '{"asked":1,"unanswered":0,"medianHoursToAnswer":0.0}', 'the card was answered');
select pg_temp.sb_is('{stops,refused}', '[{"tool":"send_email","rule":"not_requested","count":1,"example":"The routine did not ask for this."}]',
	'what the review refused');
select pg_temp.sb_is('{people,answers}', '1', 'an approval is an answer');
select pg_temp.sb_is('{people,messages}', '4', 'the messages members wrote');

do $$
declare v_run constant uuid := (current_setting('qorpera_test.sb_bob')::jsonb ->> 'runId')::uuid;
begin
	perform pg_temp.base_assert(not (public.qorpera_run_set_off_by(v_run)).helped, 'nobody helped the routine');
	set local session_replication_role = replica;
	update public.qorpera_cloud_routine_versions as version
	set prompt = version.prompt || substring(pg_get_functiondef('public.qorpera_surface_approved_note(uuid,timestamptz)'::regprocedure)
		from 'Since the last check-in [a-z ]+')
	from public.qorpera_wake_occurrences as wake
	where wake.run_id = v_run and version.routine_id = wake.routine_id and version.version = wake.routine_version;
	set local session_replication_role = origin;
	perform pg_temp.base_assert((public.qorpera_run_set_off_by(v_run)).cause = 'self' and (public.qorpera_run_set_off_by(v_run)).helped,
		'a check-in told of a member''s approval was helped');
	raise exception using errcode = 'TUNDO';
exception when sqlstate 'TUNDO' then null;
end $$;

select pg_temp.base_commit(pg_temp.base_owner(), 'sb-hire-dana', jsonb_build_array(
	pg_temp.base_hire('dana', '14740000-0000-4000-8000-000000000034', 'Dana'))) \g /dev/null
select pg_temp.base_assert(not (pg_temp.sb_read() -> 'kinds') ? 'hired', 'a founder''s hire is not the company''s result');
set local session_replication_role = replica;
update public.qorpera_folder_commits set actor_kind = 'staff_agent', actor_id = '92400000-0000-4000-8000-000000000031',
	run_id = (current_setting('qorpera_test.sb_bob')::jsonb ->> 'runId')::uuid, session_kind = 'in_house'
where operation_key = 'sb-hire-dana';
set local session_replication_role = origin;
select pg_temp.sb_is('{kinds,hired}', '{"self":1,"answered":0,"asked":0}', 'a hire from a routine is the company''s own');
do $$
declare v_run uuid; v_pass jsonb := pg_temp.base_materialize();
begin
	select run.id into v_run from public.qorpera_execution_runs run where run.staff_agent_id = '14740000-0000-4000-8000-000000000034';
	perform pg_temp.base_assert(v_run is not null, 'the new agent has a first run: ' || v_pass::text);
	perform pg_temp.base_assert((public.qorpera_run_set_off_by(v_run)).parent_run_id
		= (current_setting('qorpera_test.sb_bob')::jsonb ->> 'runId')::uuid, 'a new agent''s first run was set off by who hired it');
end $$;

insert into public.qorpera_surfaces(id, profile_id, slug, title, surface_group, archetype, source_kind) values
	('14740000-0000-4000-8000-000000000040', '92400000-0000-4000-8000-000000000010', 'sb-shop', 'Shop', 'products', 'live_build', 'folder');
insert into public.qorpera_surface_sessions(id, profile_id, surface_id, title, prompt, origin_kind, state)
select ('14740000-0000-4000-8000-00000000005' || n)::uuid, '92400000-0000-4000-8000-000000000010', '14740000-0000-4000-8000-000000000040',
	'Session ' || n, 'Improve the shop.', kind, 'completed'
from (values (1, 'member'), (2, 'automation'), (3, 'automation'), (4, 'cofounder')) as each(n, kind);
insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, author_user_id, body)
values ('92400000-0000-4000-8000-000000000010', '14740000-0000-4000-8000-000000000053', 'member',
	'92400000-0000-4000-8000-000000000001', 'Make it blue.');
insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, status, resolved_at)
select profile_id, surface_id, id, 1, title, 'merged', clock_timestamp() from public.qorpera_surface_sessions
where surface_id = '14740000-0000-4000-8000-000000000040';
select pg_temp.sb_is('{kinds,interface}', '{"self":1,"answered":0,"asked":3}', 'interface changes follow their session, the unknown to a person');

select pg_temp.base_assert((pg_temp.sb_read() #>> '{longestAlone,results}')::integer > 0, 'a spell with nobody writing is found');
select pg_temp.base_assert((pg_temp.sb_read() #>> '{runs,self,completed}')::integer = 3, 'the runs behind it: ' || (pg_temp.sb_read() -> 'runs')::text);
select pg_temp.base_error($$select public.qorpera_company_self_building('92400000-0000-4000-8000-000000000010', now(), now() - interval '1 day')$$, '22023');
select pg_temp.base_assert(public.qorpera_company_self_building(extensions.gen_random_uuid(), now() - interval '1 day', now()) is null,
	'no company, no answer');
select pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000001');
select pg_temp.base_error($$select pg_temp.sb_read()$$, '42501');
select pg_temp.base_assert(not has_function_privilege('authenticated', 'public.qorpera_company_self_building(uuid,timestamptz,timestamptz)', 'EXECUTE')
	and not has_function_privilege('service_role', 'public.qorpera_run_set_off_by(uuid)', 'EXECUTE'), 'the question is the control plane''s');
rollback;
