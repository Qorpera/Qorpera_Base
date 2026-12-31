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
select pg_temp.sb_is('{results,nobodyInvolvedShare}', 'null', 'a company with no result has no share');
do $$
declare v jsonb := pg_temp.wb_posted('92400000-0000-4000-8000-000000000030', 'Write the price list.');
begin
	perform pg_temp.base_commit(pg_temp.wb_actor(v), 'sb-shop-folder', jsonb_build_array(jsonb_build_object('op', 'mkdir', 'path', 'Shop')));
	perform pg_temp.sb_file(v, 'Shop/prices.md');
	perform pg_temp.sb_file(v, 'QorperaOS/agents/alice/memory/notes.md');
	perform pg_temp.sb_done(v);
end $$;
select pg_temp.sb_is('{kinds}', '{"files":{"nobodyInvolved":0,"aPersonSaidYes":0,"outside":0,"answered":0,"asked":2}}', 'work on a message is asked');
select pg_temp.sb_is('{results,nobodyInvolvedShare}', '0.000', 'only asked work is no self-building');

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
select pg_temp.sb_is('{kinds,files}', '{"nobodyInvolved":2,"aPersonSaidYes":0,"outside":0,"answered":0,"asked":2}', 'a routine and what it hands on are the company''s own');
select pg_temp.sb_is('{results,aPersonSaidYes}', '0', 'nobody was asked for a yes');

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
select pg_temp.sb_is('{kinds,files}', '{"nobodyInvolved":2,"aPersonSaidYes":0,"outside":0,"answered":0,"asked":3}', 'work passed on from a message is asked');

do $$
declare v jsonb := current_setting('qorpera_test.sb_bob')::jsonb; v_ask jsonb; v_wake public.qorpera_wake_occurrences; v_run jsonb;
	v_request constant jsonb := '{"tool":"send_mail","effect":"external","action":{"title":"Send an email","target":"a@b.test"},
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
select pg_temp.sb_is('{results}', '{"nobodyInvolved":2,"nobodyInvolvedShare":0.333,"aPersonSaidYes":1,"outside":0,"asked":3,"answered":0}',
	'work a member allowed once is not work with nobody involved');
select pg_temp.sb_is('{stops,cards}', '{"asked":1,"unanswered":0,"medianHoursToAnswer":0.0}', 'the card was answered');
select pg_temp.sb_is('{stops,refused}', '[{"tool":"send_mail","rule":"not_requested","count":1}]',
	'what the review refused');
select pg_temp.sb_is('{people,answers}', '1', 'an approval is an answer');
select pg_temp.sb_is('{people,messages}', '4', 'the messages members wrote');

do $$
declare v_run constant uuid := (current_setting('qorpera_test.sb_bob')::jsonb ->> 'runId')::uuid;
begin
	perform pg_temp.base_assert(not (public.qorpera_run_set_off_by(v_run)).said_yes, 'nobody said yes to the routine');
	set local session_replication_role = replica;
	update public.qorpera_cloud_routine_versions as version
	set prompt = version.prompt || substring(pg_get_functiondef('public.qorpera_surface_approved_note(uuid,timestamptz)'::regprocedure)
		from 'Since the last check-in [a-z ]+')
	from public.qorpera_wake_occurrences as wake
	where wake.run_id = v_run and version.routine_id = wake.routine_id and version.version = wake.routine_version;
	set local session_replication_role = origin;
	perform pg_temp.base_assert((public.qorpera_run_set_off_by(v_run)).cause = 'answered',
		'a check-in told of a member''s approval was not the company''s own');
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
select pg_temp.sb_is('{kinds,hired}', '{"nobodyInvolved":1,"aPersonSaidYes":0,"outside":0,"answered":0,"asked":0}', 'a hire from a routine is the company''s own');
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
insert into public.qorpera_surface_sessions(id, profile_id, surface_id, title, prompt, origin_kind, origin_ref, state)
select ('14740000-0000-4000-8000-00000000005' || n)::uuid, '92400000-0000-4000-8000-000000000010', '14740000-0000-4000-8000-000000000040',
	'Session ' || n, 'Improve the shop.', kind, case kind when 'automation' then '{"automationId":"19740000-0000-4000-8000-0000000000c1"}'::jsonb end, 'completed'
from (values (1, 'member'), (2, 'automation'), (3, 'automation'), (4, 'cofounder')) as each(n, kind);
insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, author_user_id, body)
values ('92400000-0000-4000-8000-000000000010', '14740000-0000-4000-8000-000000000053', 'member',
	'92400000-0000-4000-8000-000000000001', 'Make it blue.');
insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, status, resolved_at)
select profile_id, surface_id, id, 1, title, 'merged', clock_timestamp() from public.qorpera_surface_sessions
where surface_id = '14740000-0000-4000-8000-000000000040';
select pg_temp.sb_is('{kinds,interface}', '{"nobodyInvolved":1,"aPersonSaidYes":0,"outside":0,"answered":0,"asked":3}', 'interface changes follow their session, the unknown to a person');

select pg_temp.base_assert((pg_temp.sb_read() #>> '{longestAlone,results}')::integer > 0, 'a spell with nobody writing is found');
select pg_temp.base_assert((pg_temp.sb_read() #>> '{runs,nobodyInvolved,completed}')::integer = 2
	and (pg_temp.sb_read() #>> '{runs,aPersonSaidYes,completed}')::integer = 1, 'the runs behind it: ' || (pg_temp.sb_read() -> 'runs')::text);

create function pg_temp.sb_trail(p_wake jsonb, p_triggers jsonb default null) returns text language plpgsql as $$
declare v_run constant uuid := (current_setting('qorpera_test.sb_bob')::jsonb ->> 'runId')::uuid; v public.qorpera_set_off;
begin
	set local session_replication_role = replica;
	update public.qorpera_wake_occurrences as wake set source_kind = coalesce(p_wake ->> 'source', wake.source_kind),
		wake_kind = coalesce(p_wake ->> 'kind', wake.wake_kind), source_id = (p_wake ->> 'id')::uuid,
		routine_id = case when p_wake ? 'kind' then null else wake.routine_id end,
		routine_version = case when p_wake ? 'kind' then null else wake.routine_version end,
		parent_run_id = (p_wake ->> 'parent')::uuid, payload = coalesce(p_wake -> 'payload', '{}')
	where wake.run_id = v_run;
	if p_triggers is not null then
		update public.qorpera_cloud_routine_versions as version set triggers = p_triggers from public.qorpera_wake_occurrences as wake
		where wake.run_id = v_run and version.routine_id = wake.routine_id and version.version = wake.routine_version; end if;
	set local session_replication_role = origin;
	v := public.qorpera_run_set_off_by(v_run);
	raise exception using errcode = 'TTRAI', message = coalesce(v.cause, 'follows') || case when v.said_yes then ' with a yes' else '' end;
exception when sqlstate 'TTRAI' then return sqlerrm;
end $$;
create function pg_temp.sb_trail_is(p_wake jsonb, p_wanted text, p_what text, p_triggers jsonb default null) returns void language plpgsql as $$
declare v text := pg_temp.sb_trail(p_wake, p_triggers);
begin
	perform pg_temp.base_assert(v = p_wanted, format('%s: %s, not %s', p_what, v, p_wanted));
end $$;

select pg_temp.base_commit(pg_temp.base_owner(), 'sb-member-save', jsonb_build_array(jsonb_build_object('op', 'write', 'path', 'Shop/mine.md',
	'file', pg_temp.base_stage('Mine')))) \g /dev/null
do $$
declare
	v_member constant uuid := (select id from public.qorpera_folder_commits where operation_key = 'sb-member-save');
	v_agent constant uuid := (select id from public.qorpera_folder_commits where operation_key = 'sb-file-' || md5('Shop/suppliers.md'));
	v_other constant uuid := (select run_id from public.qorpera_folder_commits where id = v_agent);
	v_worker constant uuid := '19740000-0000-4000-8000-0000000000a1';
	v_task constant uuid := '19740000-0000-4000-8000-0000000000b1';
	v_run constant uuid := (current_setting('qorpera_test.sb_bob')::jsonb ->> 'runId')::uuid;
	v_reason text; v_commit uuid; v_wanted text;
begin
	perform pg_temp.sb_trail_is('{}', 'self', 'a schedule');
	perform pg_temp.sb_trail_is('{}', 'asked', 'a single later time, whose asker nobody kept', '[{"id":"once","kind":"once","at":"2026-12-31T09:00:00Z","timeZone":"UTC"}]');
	perform pg_temp.sb_trail_is(jsonb_build_object('source', 'company-file', 'id', v_member), 'asked', 'a member''s own save');
	perform pg_temp.sb_trail_is(jsonb_build_object('source', 'company-file', 'id', v_agent, 'parent', v_other), 'follows', 'an agent''s save');
	perform pg_temp.sb_trail_is(jsonb_build_object('source', 'company-file', 'id', v_agent, 'parent', v_other, 'payload',
		jsonb_build_object('folded', jsonb_build_array(jsonb_build_object('commitId', v_member)))), 'asked', 'an agent''s save and a member''s in one wake');
	perform pg_temp.sb_trail_is('{"source":"code-change"}', 'asked', 'a code change nobody kept the origin of');
	perform pg_temp.sb_trail_is(jsonb_build_object('source', 'code-change', 'parent', v_other, 'payload', jsonb_build_object('workerId', v_worker)),
		'follows', 'an agent''s code change');
	set local session_replication_role = replica;
	insert into public.qorpera_coding_session_turns(worker_id, sequence, input_from, input_text, input_user_id)
	values (v_worker, 2, 'member', 'Make it blue.', '92400000-0000-4000-8000-000000000001');
	set local session_replication_role = origin;
	perform pg_temp.sb_trail_is(jsonb_build_object('source', 'code-change', 'parent', v_other, 'payload', jsonb_build_object('workerId', v_worker)),
		'asked', 'a code change a member had a word in');
	perform pg_temp.sb_trail_is('{"source":"data-change"}', 'asked', 'a data change nobody kept the origin of');
	perform pg_temp.sb_trail_is(jsonb_build_object('source', 'data-change', 'parent', v_other), 'follows', 'an agent''s data change');
	perform pg_temp.sb_trail_is('{"source":"code-change","payload":{"workerId":"not an id"}}', 'asked', 'a code change with a broken origin');
	perform pg_temp.sb_trail_is('{"source":"event"}', 'event', 'a letter or a hook');
	perform pg_temp.sb_trail_is('{"source":"app-unhealthy"}', 'event', 'a site that went down');
	perform pg_temp.sb_trail_is('{"source":"surface-escalation","kind":"agent"}', 'asked', 'an escalation with no run behind it');
	for v_reason, v_commit, v_wanted in values ('done', v_member, 'answered'), ('handoff', v_agent, 'follows'), ('overdue', null, 'event') loop
		set local session_replication_role = replica;
		delete from public.qorpera_folder_human_task_wakes where task_id = v_task;
		insert into public.qorpera_folder_human_task_wakes(environment_id, profile_id, task_id, reason, commit_id, due_at, occurrence_key, state, wake_id)
		select '92400000-0000-4000-8000-000000000020', '92400000-0000-4000-8000-000000000010', v_task, v_reason, v_commit,
			case when v_reason = 'overdue' then now() end, 'sb-' || v_reason, 'woken', id from public.qorpera_wake_occurrences where run_id = v_run;
		set local session_replication_role = origin;
		perform pg_temp.sb_trail_is(jsonb_build_object('source', 'human-task', 'kind', 'agent', 'id', v_task), v_wanted, 'a task that is ' || v_reason);
	end loop;
end $$;

savepoint sb_member_save;
select pg_temp.wb_end_runs('14740000-0000-4000-8000-000000000034') \g /dev/null
update public.qorpera_folder_file_wake_settings set settle_seconds = 0;
select pg_temp.base_commit(pg_temp.base_owner(), 'sb-watch', jsonb_build_array(pg_temp.wb_routine('QorperaOS/agents/bob/routines/watch.md',
	pg_temp.wb_rparse('19740000-0000-4000-8000-0000000000e2', 'Watch', '{"when":"file-change","watch":"Shop","match":"subtree"}')))) \g /dev/null
do $$
declare v_before jsonb := pg_temp.sb_read() #> '{kinds,files}'; v_run uuid; v jsonb;
begin
	perform pg_temp.base_commit(pg_temp.base_owner(), 'sb-member-save-2', jsonb_build_array(jsonb_build_object('op', 'write', 'path', 'Shop/order.md',
		'file', pg_temp.base_stage('Order this'))));
	perform pg_temp.base_claims('service_role');
	perform set_config('qorpera.folder_wake_admission', '', true);
	v := public.qorpera_folder_listen_company('92400000-0000-4000-8000-000000000020');
	perform pg_temp.base_materialize();
	select run_id into v_run from public.qorpera_wake_occurrences where routine_id = '19740000-0000-4000-8000-0000000000e2' and source_kind = 'company-file';
	perform pg_temp.base_assert(v_run is not null, 'the save wakes the routine: ' || v::text);
	v := pg_temp.base_start(v_run);
	perform pg_temp.sb_file(v, 'Shop/ordered.md');
	perform pg_temp.base_assert(pg_temp.sb_read() #> '{kinds,files}' = v_before || jsonb_build_object('asked', (v_before ->> 'asked')::integer + 1),
		'work a member''s own save set off is asked: ' || (pg_temp.sb_read() -> 'kinds')::text || ' after ' || v_before::text);
end $$;
rollback to savepoint sb_member_save;

create function pg_temp.sb_kind_of(p_kind text) returns jsonb language sql as $$ select pg_temp.sb_read() #> array['kinds', p_kind] $$;
savepoint sb_people;
do $$
declare
	v_run constant uuid := (current_setting('qorpera_test.sb_bob')::jsonb ->> 'runId')::uuid;
	v_change constant uuid := (select change.id from public.qorpera_surface_changes as change join public.qorpera_surface_sessions as session
		on session.id = change.session_id where session.origin_kind = 'automation' and session.id = '14740000-0000-4000-8000-000000000052');
	v_owner constant uuid := '92400000-0000-4000-8000-000000000001';
	v_review uuid;
begin
	perform pg_temp.base_assert(pg_temp.sb_kind_of('interface') @> '{"nobodyInvolved":1,"aPersonSaidYes":0}', 'a scheduled change nobody approved: ' || pg_temp.sb_kind_of('interface')::text);
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set approved_by_user_id = v_owner where id = v_change;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.sb_kind_of('interface') @> '{"nobodyInvolved":0,"aPersonSaidYes":1}', 'a scheduled change a member approved: ' || pg_temp.sb_kind_of('interface')::text);
	set local session_replication_role = replica;
	insert into public.qorpera_surface_jobs(profile_id, surface_id, session_id, kind, payload, requested_by_user_id)
	select profile_id, surface_id, session_id, 'land_change', jsonb_build_object('changeIds', jsonb_build_array(id), 'directApply', true), v_owner
	from public.qorpera_surface_changes where id = v_change;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.sb_kind_of('interface') @> '{"nobodyInvolved":1,"aPersonSaidYes":0}', 'a change that went live by itself: ' || pg_temp.sb_kind_of('interface')::text);

	perform pg_temp.base_assert(pg_temp.sb_kind_of('files') @> '{"nobodyInvolved":2,"aPersonSaidYes":1,"answered":0}', 'files before: ' || pg_temp.sb_kind_of('files')::text);
	set local session_replication_role = replica;
	update public.qorpera_action_reviews set consumed_run_id = v_run where run_id = v_run and answer = 'allow_once' returning id into v_review;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(v_review is not null and pg_temp.sb_kind_of('files') @> '{"nobodyInvolved":0,"aPersonSaidYes":3}',
		'a yes the run itself waited for, and what it handed on: ' || pg_temp.sb_kind_of('files')::text);
	set local session_replication_role = replica;
	update public.qorpera_action_reviews set answer = 'deny', consumed_run_id = null, consumed_at = null, answered_at = created_at where id = v_review;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.sb_kind_of('files') @> '{"nobodyInvolved":0,"aPersonSaidYes":0}', 'a member''s no counts as neither: ' || pg_temp.sb_kind_of('files')::text);
	set local session_replication_role = replica;
	update public.qorpera_action_reviews set decision = 'deny', answer = null, answered_at = null, approver_scope = null, approver_user_id = null where id = v_review;
	update public.qorpera_folder_commits set approver_user_id = v_owner where operation_key = 'sb-file-' || md5('Shop/plan.md');
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.sb_kind_of('files') @> '{"nobodyInvolved":1,"aPersonSaidYes":2}', 'a protected file a member approved: ' || pg_temp.sb_kind_of('files')::text);
	set local session_replication_role = replica;
	update public.qorpera_session_inputs set body = body || '{"surface":"question","outcome":"answered"}'
	where body ->> 'schema' = 'qorpera.interaction-answer/v1' and body ->> 'interactionId' = v_review::text;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.sb_kind_of('files') @> '{"nobodyInvolved":1,"aPersonSaidYes":1,"answered":1}', 'work an answered question set off: ' || pg_temp.sb_kind_of('files')::text);
end $$;
do $$
declare
	v_run constant uuid := (current_setting('qorpera_test.sb_bob')::jsonb ->> 'runId')::uuid;
	v_task constant uuid := '19740000-0000-4000-8000-0000000000b2';
begin
	set local session_replication_role = replica;
	insert into public.qorpera_folder_human_task_wakes(environment_id, profile_id, task_id, reason, commit_id, occurrence_key, state, wake_id)
	select '92400000-0000-4000-8000-000000000020', '92400000-0000-4000-8000-000000000010', v_task, 'done',
		(select id from public.qorpera_folder_commits where operation_key = 'sb-member-save'), 'sb-finished', 'woken', id from public.qorpera_wake_occurrences where run_id = v_run;
	update public.qorpera_wake_occurrences set source_kind = 'human-task', source_id = v_task, wake_kind = 'agent', routine_id = null, routine_version = null where run_id = v_run;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.sb_kind_of('files') @> '{"nobodyInvolved":0,"aPersonSaidYes":0}' and (pg_temp.sb_kind_of('files') ->> 'answered')::integer >= 2,
		'work a finished task set off counts as neither: ' || pg_temp.sb_kind_of('files')::text);
end $$;
rollback to savepoint sb_people;

savepoint sb_strangers;
do $$
declare
	v_run constant uuid := (current_setting('qorpera_test.sb_bob')::jsonb ->> 'runId')::uuid;
	v_tried constant uuid := '14740000-0000-4000-8000-000000000052';
	v_stranger constant uuid := '19740000-0000-4000-8000-0000000000d1';
	v_before jsonb := pg_temp.sb_read(); v jsonb;
begin
	set local session_replication_role = replica;
	insert into public.qorpera_surface_sessions(id, profile_id, surface_id, title, prompt, origin_kind, origin_ref, state, is_internal, tries_session_id)
	select v_stranger, profile_id, surface_id, 'A stranger tries it', 'Try it.', 'automation', '{}', 'completed', true, id from public.qorpera_surface_sessions where id = v_tried;
	insert into public.qorpera_surface_changes(profile_id, surface_id, session_id, seq, title, status, resolved_at)
	select profile_id, surface_id, v_stranger, 1, title, 'merged', clock_timestamp() from public.qorpera_surface_sessions where id = v_tried;
	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, author_user_id, body)
	values ('92400000-0000-4000-8000-000000000010', v_stranger, 'member', '92400000-0000-4000-8000-000000000001', 'It does not open.');
	set local session_replication_role = origin;
	v := pg_temp.sb_read();
	perform pg_temp.base_assert(v -> 'results' = v_before -> 'results' and v -> 'people' = v_before -> 'people',
		'what a stranger made or said counts: ' || (v -> 'results')::text || (v -> 'people')::text);
	set local session_replication_role = replica;
	update public.qorpera_wake_occurrences set source_kind = 'surface-session', source_id = v_stranger, wake_kind = 'agent', routine_id = null, routine_version = null
	where run_id = v_run;
	set local session_replication_role = origin;
	perform pg_temp.base_assert((public.qorpera_run_set_off_by(v_run)).cause = 'internal', 'a stranger''s run is not known as one');
	v := pg_temp.sb_read();
	perform pg_temp.base_assert((v #>> '{results,nobodyInvolved}')::integer = (v_before #>> '{results,nobodyInvolved}')::integer - 3
		and not (v -> 'runs') ? 'internal' and (v #> '{kinds,files}') ? 'nobodyInvolved'
		and (select sum(value::integer) from jsonb_each_text(v #> '{kinds,files}')) = (select sum(value::integer) from jsonb_each_text(v_before #> '{kinds,files}')) - 1,
		'what a stranger''s run saved or hired is a result, or what follows from one is the company''s own: ' || v::text);
	set local session_replication_role = replica;
	update public.qorpera_wake_occurrences set source_id = v_tried where run_id = v_run;
	set local session_replication_role = origin;
	perform pg_temp.base_assert((public.qorpera_run_set_off_by(v_run)).cause = 'self', 'the session it tried is no longer followed to its schedule');
end $$;
rollback to savepoint sb_strangers;

savepoint sb_letters;
do $$
declare
	v_run constant uuid := (current_setting('qorpera_test.sb_bob')::jsonb ->> 'runId')::uuid;
	v_before constant jsonb := pg_temp.sb_read() -> 'kinds' -> 'files'; v jsonb;
begin
	set local session_replication_role = replica;
	update public.qorpera_wake_occurrences set source_kind = 'event', payload = jsonb_build_object('hookId', extensions.gen_random_uuid(),
		'firstDeliveryId', extensions.gen_random_uuid()) where run_id = v_run;
	set local session_replication_role = origin;
	v := pg_temp.sb_read() -> 'kinds' -> 'files';
	perform pg_temp.base_assert((v_before ->> 'nobodyInvolved')::integer = 2 and v @> '{"nobodyInvolved":0,"aPersonSaidYes":0,"outside":3}'
		and v -> 'asked' = v_before -> 'asked', 'what follows from a visitor''s letter is the company''s own: ' || v::text);
end $$;
rollback to savepoint sb_letters;

savepoint sb_waits_for_a_yes;
do $$
declare
	v_tried constant uuid := '14740000-0000-4000-8000-000000000052'; v_exploration uuid;
	v_shop constant uuid := '14740000-0000-4000-8000-000000000040';
begin
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set approved_by_user_id = '92400000-0000-4000-8000-000000000001' where session_id = v_tried;
	update public.qorpera_surfaces set applies_directly = true where id = v_shop;
	update public.qorpera_surface_sessions set applies_directly = true where id = v_tried;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.sb_kind_of('interface') @> '{"nobodyInvolved":1,"aPersonSaidYes":0}', 'work that waits for nobody: ' || pg_temp.sb_kind_of('interface')::text);
	set local session_replication_role = replica;
	update public.qorpera_surfaces set applies_directly = false where id = v_shop;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.sb_kind_of('interface') @> '{"nobodyInvolved":0,"aPersonSaidYes":1}', 'an Interface that waits: ' || pg_temp.sb_kind_of('interface')::text);
	set local session_replication_role = replica;
	update public.qorpera_surfaces set applies_directly = true where id = v_shop;
	update public.qorpera_surface_sessions set applies_directly = false where id = v_tried;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.sb_kind_of('interface') @> '{"nobodyInvolved":0,"aPersonSaidYes":1}', 'a session that waits: ' || pg_temp.sb_kind_of('interface')::text);
	set local session_replication_role = replica;
	insert into public.qorpera_surface_explorations(profile_id, surface_id, title, owner_label, created_by_kind, status, chosen_session_id, resolved_at)
	select profile_id, surface_id, title, 'Co-Founder', 'cofounder', 'chosen', id, clock_timestamp() from public.qorpera_surface_sessions where id = v_tried returning id into v_exploration;
	update public.qorpera_surface_sessions set applies_directly = true, exploration_id = v_exploration where id = v_tried;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.sb_kind_of('interface') @> '{"nobodyInvolved":0,"aPersonSaidYes":1}', 'a direction a member chose: ' || pg_temp.sb_kind_of('interface')::text);
end $$;
rollback to savepoint sb_waits_for_a_yes;


savepoint sb_never_ran;
do $$
declare
	v_run constant uuid := (current_setting('qorpera_test.sb_bob')::jsonb ->> 'runId')::uuid;
	v_text text; v_word text; v_list text;
begin
	set local session_replication_role = replica;
	insert into public.qorpera_cloud_routine_versions select version.* from public.qorpera_wake_occurrences as wake
	join public.qorpera_cloud_routine_versions as own on own.routine_id = wake.routine_id and own.version = wake.routine_version,
		lateral jsonb_populate_record(own, '{"version":901,"client_version_id":"19740000-0000-4000-8000-0000000000f1",
			"triggers":[{"id":"once","kind":"once","at":"2026-12-31T09:00:00Z","timeZone":"UTC"}]}') as version where wake.run_id = v_run;
	insert into public.qorpera_wake_occurrences(id, profile_id, environment_id, routine_id, routine_version, wake_schema, wake_kind, source_kind,
		staff_agent_id, trigger_id, occurrence_key, scheduled_for, not_before, payload, status, finished_at, blocked_reason)
	select extensions.gen_random_uuid(), profile_id, environment_id, routine_id, coalesce(each.version, routine_version), wake_schema, wake_kind, each.source,
		staff_agent_id, trigger_id, 'sb-never-' || each.n, scheduled_for, not_before, '{}', 'cancelled', clock_timestamp(), each.reason
	from public.qorpera_wake_occurrences cross join (values
		(1, 901, 'schedule', 'Brought forward: open todos of the agent changed and are still open'),
		(2, null, 'company-file', 'A newer check of this routine came first'), (3, null, 'event', 'Company execution is paused'),
		(4, null, 'schedule', 'Execution sponsor authority or quota is unavailable')) as each(n, version, source, reason) where run_id = v_run;
	set local session_replication_role = origin;
	perform pg_temp.sb_is('{stops,neverRan}', '[{"count":1,"reason":"no_login_or_quota"}]', 'only what began by itself is among its stops');
	for v_list, v_text, v_word in values
		('error', 'Failed (422) [code=HARNESS_EXITED:MODEL]', 'HARNESS_EXITED'), ('error', '[code=CODEX_TURN_INCOMPLETE:PROVIDER_NETWORK]', 'CODEX_TURN_INCOMPLETE'),
		('error', '[code=NATIVE_HARNESS_EXECUTION:PROCESS_PIPE]', 'NATIVE_HARNESS_EXECUTION'), ('error', '[code=NATIVE_CODEX_HOME:TIMEOUT]', 'NATIVE_CODEX_HOME:TIMEOUT'),
		('error', '[code=PREVIEW_SCAN_EXIT_137]', 'PREVIEW_SCAN_EXIT'), ('error', '[code=PREVIEW_SCAN_EXIT_ANNA]', 'other'), ('error', '[code=CODING_LAND_NAMES_REFUSED]', 'CODING_LAND_NAMES_REFUSED'),
		('error', '[code=CODING_CHECKS_SITE_REFUSED:CODE_SITE_NONE]', 'CODING_CHECKS_SITE_REFUSED'), ('error', 'It ended.', 'other'),
		('not_started', 'The run could not start: Waiting for computer hours: the company has none left', 'no_computer_hours'),
		('not_started', 'The run could not start: something else', 'could_not_start'), ('not_started', 'Routine has expired', 'routine_ran_out'),
		('not_started', 'Nobody signed in to this Claude login again within 7 days, so the work waiting for it ended', 'login_not_renewed'),
		('not_started', 'The agent is no longer available', 'agent_gone'), ('not_started', 'Something else', 'other') loop
		perform pg_temp.base_assert(public.qorpera_self_building_word(v_list, v_text) = v_word,
			format('%s is told as %s', v_text, public.qorpera_self_building_word(v_list, v_text)));
	end loop;
end $$;
rollback to savepoint sb_never_ran;

savepoint sb_quiet;
do $$
declare v jsonb; v_result constant timestamptz := date_trunc('second', now());
begin
	set local session_replication_role = replica;
	update public.qorpera_session_inputs set created_at = v_result - interval '3 days' where kind = 'user_message';
	update public.qorpera_surface_session_messages set created_at = v_result - interval '3 days';
	set local session_replication_role = origin;
	v := pg_temp.sb_read() -> 'longestAlone';
	perform pg_temp.base_assert((v ->> 'hours')::numeric between 72 and 73 and v ->> 'atLeast' = 'false', 'a spell starts at the last word before the week: ' || v::text);
	set local session_replication_role = replica;
	update public.qorpera_session_inputs set created_at = v_result - interval '40 days' where kind = 'user_message';
	update public.qorpera_surface_session_messages set created_at = v_result - interval '40 days';
	set local session_replication_role = origin;
	v := pg_temp.sb_read() -> 'longestAlone';
	perform pg_temp.base_assert((v ->> 'hours')::numeric between 360 and 361 and v ->> 'atLeast' = 'true', 'no word in 14 days is said as at least: ' || v::text);
end $$;
rollback to savepoint sb_quiet;

savepoint sb_words;
do $$
declare v_table regclass; v_sets text; v text; v_marked integer := 0;
	v_company constant uuid := '92400000-0000-4000-8000-000000000010'; v_environment constant uuid := '92400000-0000-4000-8000-000000000020';
begin
	set local session_replication_role = replica;
	update public.qorpera_runner_jobs set status = 'failed', result = null, last_error =
		'Zebraquince wrote to anna@zebraquince.test [code=zebraquince] [code=ZEBRAQUINCE:CUSTOMER] [code=NATIVE_ZEBRAQUINCE:TIMEOUT]'
	where run_id = (current_setting('qorpera_test.sb_bob')::jsonb ->> 'runId')::uuid;
	insert into public.qorpera_wake_occurrences(id, profile_id, environment_id, routine_id, routine_version, wake_schema, wake_kind, source_kind,
		staff_agent_id, trigger_id, occurrence_key, scheduled_for, not_before, payload, status, finished_at, blocked_reason)
	select extensions.gen_random_uuid(), profile_id, environment_id, routine_id, routine_version, wake_schema, wake_kind, source_kind, staff_agent_id,
		trigger_id, 'sb-words-' || n, scheduled_for, not_before, '{}', 'cancelled', clock_timestamp(), reason
	from public.qorpera_wake_occurrences cross join (values (1, 'Zebraquince is not a member'), (2, 'Company execution is paused'),
		(3, 'The run could not start: Zebraquince')) as each(n, reason) where run_id = (current_setting('qorpera_test.sb_bob')::jsonb ->> 'runId')::uuid;
	update public.qorpera_action_reviews set tool_name = 'zebraquince_mail' where profile_id = v_company and decision = 'deny';
	for v_table, v_sets in values
		('public.qorpera_profiles'::regclass, 'name = %1$L where id = %2$L'),
		('public.qorpera_profile_staff', 'display_name = %1$L where profile_id = %2$L'),
		('public.qorpera_action_reviews', 'reason = %1$L, action = jsonb_build_object(''title'', %1$L::text, ''arguments'', %1$L::text) where profile_id = %2$L'),
		('public.qorpera_cloud_routine_versions', 'title = %1$L, prompt = %1$L where profile_id = %2$L'),
		('public.qorpera_session_inputs', 'body = body || jsonb_build_object(''text'', %1$L::text) where session_id in (select id from public.qorpera_shared_sessions where profile_id = %2$L)'),
		('public.qorpera_surfaces', 'title = %1$L where profile_id = %2$L'),
		('public.qorpera_surface_sessions', 'title = %1$L, prompt = %1$L where profile_id = %2$L'),
		('public.qorpera_surface_session_messages', 'body = %1$L where profile_id = %2$L'),
		('public.qorpera_surface_changes', 'title = %1$L where profile_id = %2$L'),
		('public.qorpera_folder_commits', 'units = replace(units::text, ''Shop/'', ''Zebraquince/'')::jsonb where environment_id = %3$L') loop
		execute format('update %s set %s', v_table, format(v_sets, 'Zebraquince asked for this', v_company, v_environment));
		get diagnostics v_marked = row_count;
		perform pg_temp.base_assert(v_marked > 0, v_table || ' has no words to look for');
	end loop;
	set local session_replication_role = origin;
	v := pg_temp.sb_read()::text;
	perform pg_temp.base_assert(v !~* 'zebraquince', 'the company''s own words are in the answer: ' || v);
	perform pg_temp.base_assert(v::jsonb #> '{stops,failed}' = '[{"count":1,"reason":"other"}]' and v::jsonb #> '{stops,refused}' =
		'[{"tool":"own tool","rule":"not_requested","count":1}]' and (select jsonb_object_agg(each ->> 'reason', each -> 'count')
			from jsonb_array_elements(v::jsonb #> '{stops,neverRan}') as each) = '{"other":1,"paused":1,"could_not_start":1}',
		'what stopped it is told in kinds: ' || (v::jsonb -> 'stops')::text);
	perform pg_temp.base_assert((select array_agg(key order by key) from jsonb_each(v::jsonb))
		= array['companyId', 'from', 'kinds', 'liveOrders', 'longestAlone', 'people', 'results', 'runs', 'schema', 'stops', 'to'], 'the answer has another part: ' || v);
	update public.qorpera_runner_jobs set last_error = 'The output in "Shop [code=ZEBRAQUINCE:CUSTOMER]" was refused (422) [code=NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED]'
	where run_id = (current_setting('qorpera_test.sb_bob')::jsonb ->> 'runId')::uuid;
	perform pg_temp.sb_is('{stops,failed}', '[{"count":1,"reason":"NATIVE_CODEX_TURN_COMPLETION:PROVIDER_FAILED"}]', 'a known code is told, a word before it is not');
	perform pg_temp.base_assert(public.qorpera_self_building_word('error', '[code=TIMEOUT] refused [code=RUN_COMPLETION_REFUSED] in Shop [code=ZEBRAQUINCE]')
		= 'RUN_COMPLETION_REFUSED', 'a word after a known code hides it');
	perform pg_temp.base_assert(not exists (select 1 from unnest(array['tool', 'rule', 'error', 'not_started']) as list(name),
		unnest(array['ZEBRAQUINCE', 'zebraquince', '[code=ZEBRAQUINCE]', 'NATIVE_ZEBRAQUINCE:TIMEOUT', 'send_mail zebraquince', 'Brought forward: zebraquince', '[code=HARNESS_EXITED_ZEBRAQUINCE]',
			'The run could not start: zebraquince', 'A member stopped zebraquince', '', null]) as given(word)
		where public.qorpera_self_building_word(list.name, given.word) ~* 'zebraquince' or public.qorpera_self_building_word(list.name, given.word) is null),
		'a word that stands in no list comes back');
end $$;
rollback to savepoint sb_words;

select pg_temp.base_error($$select public.qorpera_company_self_building('92400000-0000-4000-8000-000000000010', now(), now() - interval '1 day')$$, '22023');
select pg_temp.base_assert(public.qorpera_company_self_building(extensions.gen_random_uuid(), now() - interval '1 day', now()) is null,
	'no company, no answer');
select pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000001');
select pg_temp.base_error($$select pg_temp.sb_read()$$, '42501');
select pg_temp.base_assert(not has_function_privilege('authenticated', 'public.qorpera_company_self_building(uuid,timestamptz,timestamptz)', 'EXECUTE')
	and not has_function_privilege('service_role', 'public.qorpera_run_set_off_by(uuid)', 'EXECUTE'), 'the question is the control plane''s');
rollback;
