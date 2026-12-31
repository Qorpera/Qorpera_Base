-- @fixture 1464_claude_pays_for_routines.test.sql until "savepoint crt_first;"

create function pg_temp.crr_automation(p_id uuid) returns public.qorpera_surface_automations language sql as $$
	select * from public.qorpera_surface_automations where id = p_id
$$;
create function pg_temp.crr_owner_binding(p_user uuid) returns uuid language sql as $$
	select binding.id from public.qorpera_claude_logins as login
	join public.qorpera_claude_login_links as link on link.login_id = login.id and link.profile_id = pg_temp.clp_company()
	join public.qorpera_execution_sponsor_versions as sponsor on sponsor.provider_connection_id = link.connection_id
	join public.qorpera_execution_sponsor_bindings as binding on binding.id = sponsor.binding_id
	where login.owner_user_id = p_user and login.in_use limit 1
$$;
create function pg_temp.crr_wakes(p_automation uuid) returns setof public.qorpera_wake_occurrences language sql as $$
	select wake.* from public.qorpera_wake_occurrences as wake
	join public.qorpera_cloud_routines as routine on routine.id = wake.routine_id and routine.client_routine_id = p_automation
	order by wake.created_at desc, wake.id
$$;
create function pg_temp.crr_waiting(p_automation uuid) returns public.qorpera_wake_occurrences language sql as $$
	select * from pg_temp.crr_wakes(p_automation) where status = 'queued' limit 1
$$;
create function pg_temp.crr_due(p_automation uuid) returns text language plpgsql as $$
declare v jsonb;
begin
	update public.qorpera_surface_automations set next_run_at = null where id <> p_automation;
	update public.qorpera_surface_automations set next_run_at = clock_timestamp() - interval '1 minute' where id = p_automation;
	v := pg_temp.cis_service('select public.qorpera_surface_claim_due_automations(16)');
	if v = '[]'::jsonb then return 'held'; end if;
	v := pg_temp.cis_service(format('select public.qorpera_surface_trigger_automation(%L)', p_automation));
	return coalesce(v ->> 'reason', v ->> 'status');
end $$;
create function pg_temp.crr_expect(p_automation uuid, p_answer text) returns void language plpgsql as $$
declare v text := pg_temp.crr_due(p_automation);
begin
	perform pg_temp.base_assert(v = p_answer, 'due: ' || p_answer || ', not ' || v || ' ' || to_jsonb(pg_temp.crr_automation(p_automation))::text);
end $$;
create function pg_temp.crr_notices(p_key text, p_open boolean default true) returns jsonb language sql as $$
	select coalesce(jsonb_agg(subject || jsonb_build_object('user', user_id) order by created_at), '[]'::jsonb)
	from public.qorpera_member_notifications where dedupe_key = p_key and kind = 'routine_needs_model_account'
		and (acknowledged_at is null or not p_open)
$$;
create function pg_temp.crr_set(p_automation uuid, p_claude boolean, p_user uuid default pg_temp.clp_owner()) returns text language sql as $$
	select pg_temp.cis_member_error(p_user, format('select public.qorpera_set_automation_login(%L, %L)', p_automation, p_claude))
$$;
create function pg_temp.crr_stop(p_automation uuid) returns void language plpgsql as $$
declare v_run uuid;
begin
	for v_run in select run_id from pg_temp.crr_wakes(p_automation) where status = 'materialized' loop
		perform pg_temp.c4_end_job(v_run, 'cancelled');
	end loop;
end $$;
create function pg_temp.crr_full(p_user uuid) returns void language plpgsql as $$
declare v_binding uuid := pg_temp.crr_owner_binding(p_user); v_connection uuid := public.qorpera_sponsor_binding_connection(v_binding);
	v_run public.qorpera_execution_runs;
begin
	select * into v_run from public.qorpera_execution_runs order by sponsor_binding_id = v_binding desc, created_at desc limit 1;
	set local session_replication_role = replica;
	insert into public.qorpera_provider_connection_usage_signals(profile_id, run_id, job_id, sponsor_binding_id, sponsor_version,
		provider_connection_id, provider_connection_version, provider, signal_kind, source, resets_at, assignment_id)
	values (pg_temp.clp_company(), v_run.id, v_run.job_id, v_binding, 1, v_connection, 1, 'anthropic', 'usage_limit', 'native_adapter',
		clock_timestamp() + interval '5 hours', extensions.gen_random_uuid());
	set local session_replication_role = origin;
end $$;
create function pg_temp.crr_room() returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	delete from public.qorpera_provider_connection_usage_signals where signal_kind = 'usage_limit';
	set local session_replication_role = origin;
end $$;
create function pg_temp.crr_sweep() returns void language sql as $$
	select pg_temp.base_claims('service_role');
	select public.qorpera_reconcile_runner_orchestrator('92400000-0000-4000-8000-000000000092')::text::void
$$;

do $$
declare v_owner uuid := pg_temp.clp_owner(); v_dana constant uuid := pg_temp.cis_dana(); v_pulse uuid; v_wake public.qorpera_wake_occurrences;
	v_text text; v_role text;
begin
	foreach v_role in array array['anon', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.qorpera_set_automation_login(uuid,boolean)', 'execute'),
			v_role || ' chooses no login');
	end loop;
	perform pg_temp.cwf_use(pg_temp.cwf_one());
	perform pg_temp.clp_clear();
	perform pg_temp.cis_service(format('select public.qorpera_service_bootstrap_company_surfaces(%L, %L)', pg_temp.clp_company(), v_owner));
	select id into strict v_pulse from public.qorpera_surface_automations where key = 'cofounder-pulse';
	perform pg_temp.cis_keep('pulse', v_pulse::text);
	perform pg_temp.cis_default(v_owner, 'claude-fable-5-2');
	v_text := pg_temp.crr_due(v_pulse);
	v_wake := pg_temp.crr_waiting(v_pulse);
	perform pg_temp.base_assert(v_text = 'started' and (pg_temp.crr_automation(v_pulse)).owner_user_id = v_owner
		and (pg_temp.crr_automation(v_pulse)).claude_binding_id is null and pg_temp.clp_login_of(v_wake.sponsor_binding_id) is null,
		'1: the seeded Pulse stays on ChatGPT, whatever its owner''s default: ' || v_text || to_jsonb(v_wake)::text);
	perform pg_temp.base_assert(pg_temp.crr_due(v_pulse) = 'already_running', '1: and one run at a time, as before');
	perform pg_temp.base_assert(pg_temp.crr_set(v_pulse, true, v_dana) = '42501 Only its owner can choose the login that pays',
		'1: only its owner puts it on Claude');
	v_text := pg_temp.crr_set(v_pulse, true);
	perform pg_temp.base_assert(v_text = 'ok' and pg_temp.clp_login_of((pg_temp.crr_automation(v_pulse)).claude_binding_id)
		= pg_temp.cwf_one(), '1: and does: ' || v_text);
	perform pg_temp.crr_expect(v_pulse, 'started');
	perform pg_temp.base_assert((select status = 'cancelled' and blocked_reason
		= 'Superseded by a newer version' from public.qorpera_wake_occurrences where id = v_wake.id), '1: the queued run gives way');
end $$;
savepoint crr_pulse;
do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_owner uuid := pg_temp.clp_owner(); v jsonb; v_state text; v_seen text[] := '{}';
	v_call text := format('select public.qorpera_set_automation_login(%L, true)', pg_temp.cis('pulse'));
begin
	foreach v_state in array array['ok', 'used_up', 'sign_in', 'off'] loop
		if v_state = 'used_up' then perform pg_temp.crr_full(v_owner);
		elsif v_state = 'sign_in' then perform pg_temp.cis_refuse(pg_temp.cwf_one());
		elsif v_state = 'off' then perform pg_temp.cis_flags(false); end if;
		if v_state in ('ok', 'used_up') then v := pg_temp.cis_member(v_owner, v_call);
		else
			perform pg_temp.base_claims('authenticated', v_owner);
			v := public.qorpera_surface_automation_json(pg_temp.crr_automation(v_pulse));
			perform pg_temp.base_claims('service_role');
		end if;
		perform pg_temp.base_assert(v ->> 'id' = v_pulse::text and v ->> 'title' = 'Co-Founder Pulse' and v ->> 'ownerUserId' = v_owner::text
			and not v ? 'automation' and v #>> '{claude,state}' = v_state and v #>> '{claude,own}' = 'true',
			'1: the app reads the automation itself, ' || v_state || ': ' || v::text);
	end loop;
	perform pg_temp.cis_flags(true);
	v := pg_temp.cis_member(v_owner, replace(v_call, 'true)', 'false)'));
	perform pg_temp.base_assert(v ->> 'id' = v_pulse::text and not v ? 'claude', '1: and no login of Claude''s when it is on ChatGPT: ' || v::text);
end $$;
rollback to savepoint crr_pulse;
do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_wake public.qorpera_wake_occurrences := pg_temp.crr_waiting(v_pulse); v_binding jsonb;
	v_before timestamptz;
begin
	v_binding := pg_temp.cwf_go(v_wake);
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_binding, 'claude-fable-5-2', 'medium'), '2: it runs on its owner''s Claude login: '
		|| to_jsonb(pg_temp.cwf_run(v_binding))::text);
	perform pg_temp.base_assert(pg_temp.crr_due(v_pulse) = 'held', '2: a run at work holds the next');
	v_before := (pg_temp.crr_automation(v_pulse)).last_run_at;
	perform pg_temp.crr_expect(v_pulse, 'held');
	perform pg_temp.base_assert((pg_temp.crr_automation(v_pulse)).last_run_at = v_before
		and (pg_temp.crr_automation(v_pulse)).status = 'idle', '2: a run left out is no run');
	perform pg_temp.cwf_end(v_binding);
	perform pg_temp.base_assert(pg_temp.crr_due(v_pulse) = 'started', '2: the next starts after it');

	perform pg_temp.crr_full(pg_temp.clp_owner());
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert((pg_temp.crr_waiting(v_pulse)).id is not null, '3: it waits');
	perform pg_temp.crr_expect(v_pulse, 'held');
	perform pg_temp.crr_expect(v_pulse, 'held');
	perform pg_temp.base_assert((select count(*) from pg_temp.crr_wakes(v_pulse) where status = 'queued') = 1,
		'3: a used-up plan keeps one run waiting');
	perform pg_temp.base_assert(pg_temp.crr_notices('automation:' || v_pulse) = '[]'::jsonb, '3: and is no news');
	v_wake := pg_temp.crr_waiting(v_pulse);
	perform pg_temp.base_assert(pg_temp.crr_set(v_pulse, false) = 'ok', 'the login is chosen');
	perform pg_temp.base_assert((pg_temp.crr_automation(v_pulse)).claude_binding_id is null,
		'3: its owner takes it back to ChatGPT');
	perform pg_temp.crr_expect(v_pulse, 'started');
	perform pg_temp.base_assert((select status from public.qorpera_wake_occurrences
		where id = v_wake.id) = 'cancelled' and pg_temp.clp_login_of((pg_temp.crr_waiting(v_pulse)).sponsor_binding_id) is null,
		'3: and it runs there at once, not after the reset');
end $$;
rollback to savepoint crr_pulse;
do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_dana constant uuid := pg_temp.cis_dana(); v_wake public.qorpera_wake_occurrences;
begin
	perform pg_temp.cis_member(pg_temp.clp_owner(), format('select public.qorpera_offer_surface_automation(%L, %L)', v_pulse, v_dana));
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_answer_surface_automation_offer(%L, true)',
		(select id from public.qorpera_surface_automation_offers where automation_id = v_pulse and status = 'open')));
	perform pg_temp.base_assert((pg_temp.crr_automation(v_pulse)).owner_user_id = v_dana
		and pg_temp.cis_paid((pg_temp.crr_automation(v_pulse)).claude_binding_id) and (pg_temp.crr_automation(v_pulse)).status = 'idle',
		'4: handed over on Claude it goes to the new owner''s login');
	perform pg_temp.base_assert(pg_temp.crr_due(v_pulse) = 'started', '4: the old owner''s waiting run gives way');
	v_wake := pg_temp.crr_waiting(v_pulse);
	perform pg_temp.base_assert(v_wake.requested_by_user_id = v_dana and pg_temp.cwf_on_claude(pg_temp.cwf_go(v_wake), 'claude-fable-5-2',
		'medium', pg_temp.cis('login')::uuid), '4: and it runs on hers');
	perform pg_temp.base_assert(pg_temp.crr_set(v_pulse, false, v_dana) like '22023%', '4: a member without ChatGPT keeps it there');
end $$;
rollback to savepoint crr_pulse;
do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_wake public.qorpera_wake_occurrences := pg_temp.crr_waiting(v_pulse);
begin
	update public.qorpera_profile_members set role = 'owner' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	update public.qorpera_profile_members set role = 'viewer' where profile_id = pg_temp.clp_company() and user_id = pg_temp.clp_owner();
	perform pg_temp.base_assert((pg_temp.crr_automation(v_pulse)).owner_user_id is null
		and (pg_temp.crr_automation(v_pulse)).claude_binding_id is null, '5: an owner who may no longer take part leaves it');
	perform pg_temp.base_materialize();
	select * into v_wake from public.qorpera_wake_occurrences where id = v_wake.id;
	perform pg_temp.base_assert(v_wake.status = 'cancelled' and v_wake.run_id is null, '5: and the run that waited does not start: '
		|| to_jsonb(v_wake)::text);
end $$;
rollback to savepoint crr_pulse;
do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_wake public.qorpera_wake_occurrences := pg_temp.crr_waiting(v_pulse); v_paid jsonb;
begin
	begin
		set local session_replication_role = replica;
		delete from public.qorpera_surface_automations where id = v_pulse;
		set local session_replication_role = origin;
		perform pg_temp.base_materialize();
		perform pg_temp.base_assert((select status = 'cancelled' and blocked_reason like '%Claude is not available for this work'
			from public.qorpera_wake_occurrences where id = v_wake.id), '6: no run without its automation');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	perform pg_temp.crr_full(pg_temp.clp_owner());
	v_paid := pg_temp.cis_post(pg_temp.cis_dana(), pg_temp.cwf_alice(), 'Delete the Pulse');
	perform pg_temp.cis_host(v_paid, 'qorpera_native_surface_manage_automation', jsonb_build_object('p_action', 'delete', 'p_automation_id', v_pulse));
	perform pg_temp.base_assert((select status = 'cancelled' and blocked_reason = 'Scheduled agent was deleted'
		from public.qorpera_wake_occurrences where id = v_wake.id), '6: an agent''s delete ends the run that waits');
end $$;
rollback to savepoint crr_pulse;

do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_key text := 'automation:' || pg_temp.cis('pulse'); v_owner uuid := pg_temp.clp_owner(); v jsonb;
	v_login uuid;
begin
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_sign_out_claude_login(%L)', pg_temp.cwf_two()));
	perform pg_temp.cis_refuse(pg_temp.cwf_one());
	perform pg_temp.base_assert(pg_temp.crr_due(v_pulse) = 'held', '7: it waits for a new sign-in');
	v := pg_temp.crr_notices(v_key);
	perform pg_temp.base_assert(not v -> 0 ? 'schema' and not v -> 0 ? 'routineId', '7: the notice names only the automation');
	perform pg_temp.base_assert(v = jsonb_build_array(jsonb_build_object('automationId', v_pulse, 'title', 'Co-Founder Pulse', 'claude', 'sign_in',
		'user', v_owner)), '7: and its owner is told: ' || v::text);
	perform pg_temp.crr_due(v_pulse);
	update public.qorpera_member_notifications set acknowledged_at = clock_timestamp() where dedupe_key = v_key;
	perform pg_temp.crr_expect(v_pulse, 'held');
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.crr_notices(v_key, false)) = 1, '7: once');
	update public.qorpera_member_notifications set acknowledged_at = null where dedupe_key = v_key;
	update public.qorpera_claude_logins set needs_sign_in_at = clock_timestamp() - interval '8 days' where id = pg_temp.cwf_one();
	perform pg_temp.crr_sweep();
	perform pg_temp.base_assert((pg_temp.crr_waiting(v_pulse)).id is null, '7: seven days end the wait');
	perform pg_temp.crr_expect(v_pulse, 'held');
	v := pg_temp.crr_notices(v_key);
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v #>> '{0,claude}' = 'ended'
		and (pg_temp.crr_automation(v_pulse)).status = 'needs_attention', '7: and the open notice says so: ' || v::text);
	update public.qorpera_member_notifications set acknowledged_at = clock_timestamp() where dedupe_key = v_key;
	perform pg_temp.crr_due(v_pulse);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.crr_notices(v_key, false)) = 1, '7: not again after it is put away');
	update public.qorpera_member_notifications set acknowledged_at = null where dedupe_key = v_key;
	v_login := pg_temp.cis_sign_in(v_owner, 'another@example.test');
	perform pg_temp.crr_expect(v_pulse, 'started');
	perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.crr_waiting(v_pulse)).sponsor_binding_id) = v_login
		and pg_temp.crr_notices(v_key) = '[]'::jsonb, '7: after a sign-in it goes on with the login In use');
end $$;
rollback to savepoint crr_pulse;
do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_key text := 'automation:' || pg_temp.cis('pulse'); v_owner uuid := pg_temp.clp_owner();
	v jsonb; v_auto public.qorpera_surface_automations;
begin
	perform pg_temp.cis_flags(false);
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert((pg_temp.crr_waiting(v_pulse)).id is null and pg_temp.cwf_machines() is not null, '8: with the switch off nothing starts');
	perform pg_temp.crr_expect(v_pulse, 'held');
	v_auto := pg_temp.crr_automation(v_pulse);
	perform pg_temp.base_assert(v_auto.status = 'needs_attention' and v_auto.claude_binding_id is not null
		and pg_temp.crr_notices(v_key) #>> '{0,claude}' = 'off', '8: it stops, stays on Claude, and its owner is told: ' || to_jsonb(v_auto)::text);
	perform pg_temp.cis_flags(true);
	perform pg_temp.crr_expect(v_pulse, 'started');
	perform pg_temp.base_assert(pg_temp.crr_notices(v_key) = '[]'::jsonb and (pg_temp.crr_automation(v_pulse)).status = 'idle',
		'8: switched on again it runs, and the notice goes');
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.clp_run((select id from pg_temp.crr_wakes(v_pulse) limit 1))).sponsor_binding_id)
		= pg_temp.cwf_one(), '8: on the same login');
end $$;
rollback to savepoint crr_pulse;

create function pg_temp.crr_pair() returns text language plpgsql as $$
declare v_item jsonb; v text := '';
begin
	perform pg_temp.base_claims('service_role');
	for v_item in select item from jsonb_array_elements(public.qorpera_folder_dynamic_routines_due() -> 'items') as item loop
		v := v || ' ' || (public.qorpera_folder_restore_dynamic_routine_run((v_item ->> 'routine_id')::uuid,
			(v_item ->> 'version')::bigint) ->> 'status');
	end loop;
	return btrim(v);
end $$;
create function pg_temp.crr_refuse_once(p_login uuid) returns text language plpgsql as $$
declare v jsonb;
begin
	update public.qorpera_claude_logins set checked_at = case when id = p_login then clock_timestamp() - interval '1 day'
			else clock_timestamp() end,
		refused_at = case when id = p_login and refused_at is not null then clock_timestamp() - interval '3 minutes' else refused_at end
	where status = 'active';
	v := pg_temp.cis_broker('select public.qorpera_take_idle_claude_login_renewal(''12680000-0000-4000-8000-000000000050'',
		repeat(''a'', 64))');
	perform pg_temp.base_assert(v ->> 'claudeLoginId' = p_login::text, 'the vault looks at the login: ' || v::text);
	v := pg_temp.cis_broker(format('select public.qorpera_release_claude_login_renewal(''12680000-0000-4000-8000-000000000050'',
		repeat(''a'', 64), %L, %L, ''refused'')', p_login, v #>> '{renewal,token}'));
	return v ->> 'state';
end $$;
create function pg_temp.crr_slot(p_routine uuid, p_payload jsonb default '{}') returns text language plpgsql as $$
declare v_cursor public.qorpera_cloud_routine_schedule_cursors; v_at timestamptz; v jsonb;
begin
	perform pg_temp.base_claims('service_role');
	select due.* into strict v_cursor from public.qorpera_cloud_routine_schedule_cursors as due
	where due.routine_id = p_routine and due.routine_version = (pg_temp.crt_row(p_routine)).current_version;
	v_at := coalesce(v_cursor.last_scheduled_for + interval '5 minutes', clock_timestamp() - interval '2 days');
	v := public.qorpera_enqueue_routine_wake(p_routine, v_cursor.routine_version, extensions.gen_random_uuid(),
		'slot-' || extract(epoch from v_at), v_cursor.trigger_id, v_at, v_cursor.last_scheduled_for, v_at + interval '5 minutes', p_payload);
	perform pg_temp.base_assert((v ->> 'scheduled_for')::timestamptz = v_at and ((v ->> 'status') = 'deferred') = (v -> 'occurrence_id' = 'null'),
		'the scheduler reads every answer: ' || v::text);
	return v ->> 'status' || case when (select last_scheduled_for = v_at from public.qorpera_cloud_routine_schedule_cursors
		where routine_id = p_routine and routine_version = v_cursor.routine_version) then '' else ' stays' end;
end $$;
create function pg_temp.crr_slots(p_routine uuid, p_answers text[], p_step text) returns void language plpgsql as $$
declare v_answer text; v text;
begin
	foreach v_answer in array p_answers loop
		v := pg_temp.crr_slot(p_routine);
		perform pg_temp.base_assert(v = v_answer, p_step || ': ' || v_answer || ', not ' || v);
	end loop;
end $$;
create function pg_temp.crr_of(p_routine uuid) returns public.qorpera_wake_occurrences language sql as $$
	select * from public.qorpera_wake_occurrences where routine_id = p_routine order by scheduled_for desc, id desc limit 1
$$;
create function pg_temp.crr_queue(p_routine uuid) returns integer language sql as $$
	select count(*)::integer from public.qorpera_wake_occurrences where routine_id = p_routine and status = 'queued'
$$;
create function pg_temp.crr_restore(p_routine uuid) returns text language sql as $$
	select public.qorpera_folder_restore_dynamic_routine_run(p_routine, (pg_temp.crt_row(p_routine)).current_version) ->> 'status'
$$;
create function pg_temp.crr_state(p_routine uuid) returns text language sql as $$
	select status || coalesce(' ' || pause_reason, '') from public.qorpera_cloud_routines where id = p_routine
$$;
select pg_temp.crt_payer(pg_temp.cis_dana()) \g /dev/null
select pg_temp.cis_member(pg_temp.clp_owner(), format('select to_jsonb(public.qorpera_delete_surface_automation(%L))', pg_temp.cis('pulse'))) \g /dev/null
select pg_temp.clp_clear() \g /dev/null
select pg_temp.cis_keep(v.name, pg_temp.crt_new(pg_temp.crt_member(pg_temp.cis_dana()), v.name, v.extra)::text)
from (values ('minutes', '{"trigger":{"when":"every","minutes":5,"starts":null},"effort":"high"}'::jsonb),
	('daily', '{"trigger":{"when":"weekly","days":["mon","tue","wed","thu","fri","sat","sun"],"time":"09:00","starts":null},"timezone":"Europe/Copenhagen"}')) as v(name, extra) \g /dev/null
create function pg_temp.crr_begin(p_binding jsonb) returns jsonb language plpgsql as $$
declare v_identity jsonb;
begin
	perform pg_temp.base_claims('service_role');
	v_identity := public.qorpera_describe_native_tool_authority(p_binding) -> 'identity';
	return public.qorpera_begin_native_company_execution_v2(p_binding,
		(select bundle.manifest ->> 'nativeBinarySha256' from public.qorpera_active_runtime_bundle active
			join public.qorpera_runtime_bundles bundle on bundle.id = active.runtime_bundle_id),
		v_identity ->> 'runtimeBundleSha256', v_identity ->> 'reasoningPolicySha256',
		'{"type":"namespace","name":"qorpera","description":"Synthetic native fixture","tools":[{"type":"function","name":"read_document","description":"Read synthetic data","inputSchema":{"type":"object","additionalProperties":false}}]}',
		repeat('c', 64), 10);
end $$;
create function pg_temp.crr_pause(p_run jsonb) returns uuid language plpgsql as $$
declare v_job public.qorpera_runner_jobs;
begin
	perform pg_temp.base_claims('service_role');
	p_run := p_run || (select jsonb_build_object('provider', run.model_provider, 'model', run.model_id) from pg_temp.cwf_run(p_run) as run);
	perform pg_temp.crr_begin(p_run);
	perform public.qorpera_record_provider_usage_signal(p_run, 'usage_limit', clock_timestamp() + interval '3 days');
	perform public.qorpera_fail_runner_job((p_run ->> 'runnerId')::uuid, repeat('2', 64), (p_run ->> 'jobId')::uuid,
		repeat('3', 64), 'Native provider bridge request failed (422) [code=NATIVE_CLAUDE_ENGINE:PROVIDER_FAILED]', false);
	select * into v_job from public.qorpera_runner_jobs where id = (p_run ->> 'jobId')::uuid;
	perform pg_temp.base_assert(v_job.status = 'queued' and public.qorpera_run_usage_pause(v_job.run_id) > clock_timestamp() + interval '2 days',
		'a run at its limit waits for the reset: ' || to_jsonb(v_job)::text);
	return v_job.run_id;
end $$;
create function pg_temp.crr_left(p_run uuid) returns boolean language sql as $$
	select status = 'failed' and position('[code=ROUTINE_LOGIN_CHANGED]' in last_error) > 0 from public.qorpera_runner_jobs where run_id = p_run
$$;
create function pg_temp.crr_now(p_id uuid) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_wake_occurrences set not_before = clock_timestamp() - interval '1 minute' where routine_id = p_id and status = 'queued';
	set local session_replication_role = origin;
end $$;
create function pg_temp.crr_decide(p_run jsonb, p_id uuid, p_ahead interval, p_note text) returns void language plpgsql as $$
declare v_text text := pg_temp.crt_save(pg_temp.c4_actor(p_run), 'next', pg_temp.crt_parse(p_id, 'Next', jsonb_build_object('instructions', p_note,
	'trigger', jsonb_build_object('when', 'once', 'at', to_char((clock_timestamp() + p_ahead) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
	'timezone', 'UTC')));
begin
	perform pg_temp.base_assert(v_text = 'saved', '17: the run decides on its next one: ' || v_text);
end $$;
savepoint crr_clock;
do $$
declare v_id uuid := pg_temp.cis('minutes')::uuid; v_daily uuid := pg_temp.cis('daily')::uuid; v_run jsonb;
begin
	perform pg_temp.base_assert(pg_temp.crr_pair() = '', '9: a routine that can run is not looked at');
	perform pg_temp.crr_slots(v_id, '{queued,deferred,deferred}', '9: one run waits');
	perform pg_temp.base_assert(pg_temp.crr_queue(v_id) = 1, '9: never more');
	v_run := pg_temp.cwf_go(pg_temp.crr_of(v_id));
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_run, 'claude-fable-5-2', 'high', pg_temp.cis('login')::uuid)
		and (pg_temp.cwf_run(v_run)).requested_by_user_id = pg_temp.cis_dana(),
		'9: it runs on its owner''s login, their model and its own effort: ' || to_jsonb(pg_temp.cwf_run(v_run))::text);
	perform pg_temp.crr_slots(v_id, '{queued,deferred}', '9: a run at work has one successor');
	perform pg_temp.cwf_end(v_run);
	v_run := pg_temp.cwf_go(pg_temp.crr_of(v_id));
	perform pg_temp.c4_end_job((v_run ->> 'runId')::uuid, 'completed');
	perform pg_temp.crr_slots(v_daily, '{queued}', '9: a daily one');
	v_run := pg_temp.cwf_go(pg_temp.crr_of(v_daily));
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_run, 'claude-fable-5-2', 'medium', pg_temp.cis('login')::uuid), '9: runs too');
end $$;
rollback to savepoint crr_clock;
do $$
declare v_id uuid := pg_temp.cis('minutes')::uuid; v_run jsonb; v_wake public.qorpera_wake_occurrences;
begin
	perform pg_temp.crr_slots(v_id, '{queued}', '10: a run');
	v_run := pg_temp.cwf_go(pg_temp.crr_of(v_id));
	perform pg_temp.cis_keep('ran', v_run::text);
	perform pg_temp.crr_full(pg_temp.cis_dana());
	perform pg_temp.crr_slots(v_id, '{queued,deferred,deferred}', '10: at the plan''s limit one waits');
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(pg_temp.crr_queue(v_id) = 1 and pg_temp.crr_pair() = '' and pg_temp.crr_state(v_id) = 'active'
		and pg_temp.crr_notices('routine:' || v_id) = '[]'::jsonb, '10: quietly');
	v_wake := pg_temp.crr_of(v_id);
	perform pg_temp.crr_room();
	v_run := pg_temp.cwf_go(v_wake);
	perform pg_temp.crr_slots(v_id, '{queued}', '10: at the reset it runs');
	perform pg_temp.base_materialize();
	update public.qorpera_runner_jobs set status = 'queued', runner_id = null, client_lease_id = null, lease_token_sha256 = null,
		lease_expires_at = null where id = (v_run ->> 'jobId')::uuid;
	perform pg_temp.crr_slots(v_id, '{deferred,deferred}', '10: a run that paused midway keeps the one behind it, and no more come');
	perform pg_temp.base_assert(pg_temp.crr_queue(v_id) = 1, '10: so one new run is queued');
	v_wake := pg_temp.crr_of(v_id);
	perform pg_temp.base_assert(pg_temp.crr_slot(v_id, '{"checkBeforeWake":{"healthy":true,"stateChanged":true}}') = 'queued',
		'10: news of a check takes its place');
	perform pg_temp.base_assert(pg_temp.crr_queue(v_id) = 1 and (select status = 'cancelled' from public.qorpera_wake_occurrences where id = v_wake.id)
		and exists (select 1 from public.qorpera_wake_occurrences where routine_id = v_id and status = 'queued'
			and payload #>> '{checkBeforeWake,healthy}' = 'true'), '10: and no run starts on the old check');
	update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp() where routine_id = v_id and status = 'queued';
	perform pg_temp.crr_slots(v_id, '{deferred}', '10: the paused run alone is the one that waits');
	perform pg_temp.base_assert(pg_temp.crr_slot(v_id, '{"checkBeforeWake":{"healthy":false,"stateChanged":true}}') = 'queued',
		'10: but news of a check waits behind it');
end $$;
rollback to savepoint crr_clock;
do $$
declare v_id uuid := pg_temp.cis('minutes')::uuid; v_old uuid; v jsonb; v_reads jsonb := '{"checkBeforeWake":{"healthy":false,"stateChanged":false}}';
begin
	perform pg_temp.crr_full(pg_temp.cis_dana());
	perform pg_temp.base_assert(pg_temp.crr_slot(v_id, v_reads) = 'queued', '11: a check that failed');
	v_old := (pg_temp.crr_of(v_id)).id;
	perform pg_temp.base_assert(pg_temp.crr_slot(v_id, v_reads) = 'deferred', '11: failed again');
	perform pg_temp.base_assert(pg_temp.crr_slot(v_id, '{"checkBeforeWake":{"healthy":true,"stateChanged":true}}') = 'queued', '11: is well again');
	perform pg_temp.base_assert(pg_temp.crr_queue(v_id) = 1 and (pg_temp.crr_of(v_id)).id <> v_old
		and (pg_temp.crr_of(v_id)).payload #>> '{checkBeforeWake,healthy}' = 'true', '11: and only the news waits');
	perform pg_temp.crr_room();
	perform pg_temp.base_assert(pg_temp.cwf_go(pg_temp.crr_of(v_id)) ? 'leaseId', '11: and runs');
	perform pg_temp.base_assert(pg_temp.crr_slot(v_id, '{"checkBeforeWake":{"healthy":false,"stateChanged":true}}') = 'queued',
		'11: a run at work is never taken back');
end $$;
rollback to savepoint crr_clock;
do $$
declare v_id uuid := pg_temp.cis('minutes')::uuid; v_daily uuid := pg_temp.cis('daily')::uuid; v_key text := 'routine:' || pg_temp.cis('minutes');
	v_dana constant uuid := pg_temp.cis_dana(); v jsonb; v_wake public.qorpera_wake_occurrences; v_login uuid;
begin
	perform pg_temp.crr_slots(v_id, '{queued}', '12: one waits already');
	perform pg_temp.crr_refuse_once(pg_temp.cis('login')::uuid);
	perform pg_temp.crr_slots(v_id, '{deferred}', '12: one refused renewal');
	perform pg_temp.base_assert(pg_temp.crr_pair() = '', '12: is not looked at');
	perform pg_temp.base_assert(pg_temp.crr_restore(v_id) = 'changed', '12: nor paused');
	perform pg_temp.base_assert(pg_temp.crr_notices(v_key) = '[]'::jsonb, '12: and is no news');
	perform pg_temp.crr_refuse_once(pg_temp.cis('login')::uuid);
	perform pg_temp.base_assert(pg_temp.crr_pair() = 'changed changed', '12: both routines are looked at');
	v := pg_temp.crr_notices(v_key);
	perform pg_temp.base_assert(not v -> 0 ? 'schema' and not v -> 0 ? 'over' and not v -> 0 ? 'automationId', '12: the notice names only the routine');
	perform pg_temp.base_assert(v = jsonb_build_array(jsonb_build_object('routineId', v_id, 'staffAgentId', pg_temp.clp_bob(),
		'title', 'minutes', 'claude', 'sign_in', 'user', v_dana)), '12: their owner is told: ' || v::text);
	perform pg_temp.base_assert(pg_temp.crr_pair() = '' and pg_temp.crr_state(v_id) = 'active', '12: once, and nothing pauses');
	update public.qorpera_member_notifications set acknowledged_at = clock_timestamp() where dedupe_key = v_key;
	perform pg_temp.base_assert(pg_temp.crr_pair() = '', '12: nor again when it is put away');
	update public.qorpera_member_notifications set acknowledged_at = null where dedupe_key = v_key;
	perform pg_temp.crr_sweep();
	perform pg_temp.base_materialize();
	perform pg_temp.crr_slots(v_id, '{deferred}', '12: the run still waits');
	v_wake := pg_temp.crr_of(v_id);
	begin
		v_login := pg_temp.cis_sign_in(v_dana, 'dana@example.test');
		perform pg_temp.base_assert(pg_temp.cwf_on_claude(pg_temp.cwf_go(v_wake), 'claude-fable-5-2', 'high', v_login), '12: signed in again it runs');
		perform pg_temp.base_assert(pg_temp.crr_notices(v_key) = '[]'::jsonb and pg_temp.crr_notices('routine:' || v_daily) <> '[]'::jsonb,
			'12: and its notice goes');
		perform pg_temp.crr_sweep();
		perform pg_temp.base_assert(pg_temp.crr_notices('routine:' || v_daily) = '[]'::jsonb, '12: and that of one that has nothing to run');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	begin
		v_login := pg_temp.cis_sign_in(v_dana, 'dana@example.test');
		perform pg_temp.cis_refuse(v_login);
		perform pg_temp.base_assert(pg_temp.crr_pair() = 'changed changed', '12: lost again before a run or a look, it is told again');
		perform pg_temp.base_assert(pg_temp.crr_pair() = '' and jsonb_array_length(pg_temp.crr_notices(v_key)) = 1, '12: once');
		update public.qorpera_member_notifications set acknowledged_at = clock_timestamp() where dedupe_key = v_key;
		perform pg_temp.base_assert(pg_temp.crr_pair() = '' and pg_temp.crr_notices(v_key) = '[]'::jsonb, '12: and not again when it is put away');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	perform pg_temp.crr_sweep();
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.crr_notices(v_key)) = 1, '12: a sign-in still missing keeps its notice');
	update public.qorpera_claude_logins set needs_sign_in_at = clock_timestamp() - interval '8 days' where id = pg_temp.cis('login')::uuid;
	perform pg_temp.crr_sweep();
	perform pg_temp.base_assert(pg_temp.crr_queue(v_id) = 0 and pg_temp.crr_state(v_id) = 'active', '12: after seven days the run ends');
	perform pg_temp.crr_slots(v_id, '{"deferred stays"}', '12: and no new one starts');
	perform pg_temp.base_assert(pg_temp.crr_pair() = 'suspended suspended', '12: the routines pause');
	v := pg_temp.crr_notices(v_key);
	perform pg_temp.base_assert(pg_temp.crr_state(v_id) = 'paused needs_model_account' and pg_temp.crr_pair() = ''
		and jsonb_array_length(v) = 1 and v #>> '{0,claude}' = 'ended', '12: and the open notice says so: ' || v::text);
	v_login := pg_temp.cis_sign_in(v_dana, 'dana@example.test');
	perform pg_temp.base_assert(pg_temp.crr_state(v_id) = 'paused needs_model_account', '12: a new login alone resumes nothing');
	perform pg_temp.crt_payer(v_dana);
	perform pg_temp.base_assert(pg_temp.crt_save(pg_temp.crt_member(v_dana), 'minutes', pg_temp.crt_file(v_id)
		|| '{"instructions":"Look again."}') = 'saved', '12: its owner does');
	perform pg_temp.base_assert(pg_temp.crr_state(v_id) = 'active' and pg_temp.crt_login(v_id) = v_login
		and pg_temp.crr_notices(v_key) = '[]'::jsonb, '12: on the login In use: ' || pg_temp.crr_state(v_id));
end $$;
rollback to savepoint crr_clock;
do $$
declare v_id uuid := pg_temp.cis('minutes')::uuid; v_key text := 'routine:' || pg_temp.cis('minutes'); v_dana constant uuid := pg_temp.cis_dana();
	v_run jsonb;
begin
	perform pg_temp.crr_slots(v_id, '{queued}', '13: a run');
	v_run := pg_temp.cwf_go(pg_temp.crr_of(v_id));
	perform pg_temp.crr_slots(v_id, '{queued}', '13: and its successor');
	begin
		perform pg_temp.cis_member(v_dana, format('select public.qorpera_sign_out_claude_login(%L)', pg_temp.cis('login')));
		perform pg_temp.base_assert(pg_temp.crr_state(v_id) = 'active', '13: a sign-out touches no routine');
		perform pg_temp.base_assert(pg_temp.crr_pair() = 'suspended suspended' and pg_temp.crr_notices(v_key) #>> '{0,claude}' = 'ended',
			'13: half a minute later they pause, and their owner is told');
		perform pg_temp.base_materialize();
		perform pg_temp.base_assert(pg_temp.crr_queue(v_id) = 0 and pg_temp.crr_state(v_id) = 'paused needs_model_account'
			and not exists (select 1 from public.qorpera_execution_runs where source_id = (pg_temp.crr_of(v_id)).id), '13: nothing starts elsewhere');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	perform pg_temp.cis_flags(false);
	perform pg_temp.crr_slots(v_id, '{"deferred stays"}', '14: the switch is off');
	perform pg_temp.base_assert(pg_temp.crr_restore(v_id) = 'changed', '14: a run that started after the list was read keeps its routine');
	perform pg_temp.base_assert(pg_temp.crr_pair() = 'suspended' and pg_temp.crr_state(v_id) = 'active'
		and pg_temp.clp_state(format('select public.qorpera_describe_native_tool_authority(%L)', v_run)) = 'ok',
		'14: a run at work is left to finish: ' || pg_temp.crr_state(v_id));
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert(pg_temp.crr_queue(v_id) = 0 and pg_temp.crr_pair() = 'suspended', '14: then its routine pauses');
	perform pg_temp.base_assert(pg_temp.crr_state(v_id) = 'paused needs_model_account' and pg_temp.crr_notices(v_key) #>> '{0,claude}' = 'off',
		'14: and its owner is told');
	perform pg_temp.cis_flags(true);
	perform pg_temp.base_assert(pg_temp.crr_pair() = '' and pg_temp.crr_state(v_id) = 'paused needs_model_account', '14: on again, it is theirs to resume');
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_id uuid; v_key text; v_way text;
begin
	begin
		v_id := pg_temp.crt_new(pg_temp.crt_member(v_dana), 'last', '{"trigger":{"when":"every","minutes":5,"starts":null},"runs":1}');
		perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
		perform pg_temp.crr_pair();
		perform pg_temp.crr_slots(v_id, '{queued}', '15: the last run waits for a sign-in');
		perform pg_temp.base_assert(pg_temp.crr_state(v_id) = 'expired' and jsonb_array_length(pg_temp.crr_notices('routine:' || v_id)) = 1,
			'15: and its owner is still told');
		perform pg_temp.cis_sign_in(v_dana, 'dana@example.test');
		perform pg_temp.crr_sweep();
		perform pg_temp.base_assert(pg_temp.crr_notices('routine:' || v_id) = '[]'::jsonb, '15: until they sign in');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	foreach v_way in array array['sign-out', 'seven days', 'off'] loop
		begin
			v_id := pg_temp.crt_new(pg_temp.crt_member(v_dana), 'last', '{"trigger":{"when":"every","minutes":5,"starts":null},"runs":1}');
			v_key := 'routine:' || v_id;
			perform pg_temp.crr_full(v_dana);
			perform pg_temp.crr_slots(v_id, '{queued}', '15: the last run waits');
			perform pg_temp.base_assert(pg_temp.crr_state(v_id) = 'expired', '15: and its routine is over: ' || pg_temp.crr_state(v_id));
			if v_way = 'seven days' then
				perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
				update public.qorpera_claude_logins set needs_sign_in_at = clock_timestamp() - interval '8 days' where id = pg_temp.cis('login')::uuid;
				perform pg_temp.crr_sweep();
			elsif v_way = 'off' then
				perform pg_temp.cis_flags(false);
			else
				perform pg_temp.cis_member(v_dana, format('select public.qorpera_sign_out_claude_login(%L)', pg_temp.cis('login')));
			end if;
			perform pg_temp.crr_room();
			perform pg_temp.base_materialize();
			perform pg_temp.base_assert(pg_temp.crr_queue(v_id) = 0 and pg_temp.crr_notices(v_key) #>> '{0,claude}'
				= case v_way when 'off' then 'off' else 'ended' end and pg_temp.crr_notices(v_key) #> '{0,over}' = 'true', '15: its owner hears that it never ran, ' || v_way || ': '
				|| pg_temp.crr_notices(v_key)::text || to_jsonb(pg_temp.crr_of(v_id))::text);
			raise exception 'crr-undo';
		exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
		end;
	end loop;
end $$;
rollback to savepoint crr_clock;
do $$
declare v_id uuid;
begin
	perform pg_temp.crt_conversation(pg_temp.clp_owner(), 'gpt-6.2-sol');
	v_id := pg_temp.crt_new(pg_temp.crt_member(pg_temp.clp_owner()), 'gpt', '{"trigger":{"when":"every","minutes":5,"starts":null}}');
	perform pg_temp.crr_slots(v_id, '{queued,queued}', '16: a routine on ChatGPT queues as before');
	perform pg_temp.cis_flags(false);
	perform pg_temp.crr_slots(v_id, '{queued}', '16: whatever the switch');
	perform pg_temp.crr_pair();
	perform pg_temp.base_assert(pg_temp.crr_state(v_id) = 'active' and pg_temp.crr_notices('routine:' || v_id) = '[]'::jsonb, '16: and is not looked at');
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_id uuid; v_run public.qorpera_execution_runs;
	v_wake public.qorpera_wake_occurrences; v_kind text;
begin
	perform pg_temp.crr_slots(pg_temp.cis('minutes')::uuid, '{queued}', '16: one on Claude');
	v_wake := pg_temp.crr_of(pg_temp.cis('minutes')::uuid);
	v_run := pg_temp.cwf_run(pg_temp.cwf_go(v_wake));
	perform pg_temp.base_assert(public.qorpera_claude_run_admitted(v_run, public.qorpera_sponsor_binding_connection(v_run.sponsor_binding_id)),
		'16: is admitted');
	perform pg_temp.base_assert(not public.qorpera_claude_run_admitted(jsonb_populate_record(v_run, jsonb_build_object('requested_by_user_id', v_owner)),
		public.qorpera_sponsor_binding_connection(v_run.sponsor_binding_id)), '16: never for another member');
	foreach v_kind in array array['company-file', 'event', 'code-change', 'data-change', 'app-unhealthy'] loop
		set local session_replication_role = replica;
		update public.qorpera_wake_occurrences set source_kind = v_kind where id = v_wake.id;
		set local session_replication_role = origin;
		perform pg_temp.base_assert(not public.qorpera_claude_run_admitted(v_run, public.qorpera_sponsor_binding_connection(v_run.sponsor_binding_id))
			and not public.qorpera_folder_wake_authorized((select wake from public.qorpera_wake_occurrences as wake where wake.id = v_wake.id)),
			'16: nor when ' || v_kind || ' set it off');
	end loop;
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_id uuid := extensions.gen_random_uuid(); v_run jsonb; v_round integer; v text;
begin
	v_run := pg_temp.cis_post(v_dana, pg_temp.clp_bob(), 'Keep an eye on it');
	perform pg_temp.crr_decide(v_run, v_id, interval '2 hours', 'Look 0.');
	perform pg_temp.cwf_end(v_run);
	for v_round in 1..3 loop
		v := pg_temp.crr_pair();
		perform pg_temp.base_assert(v = 'inserted' and pg_temp.crr_queue(v_id) = 1 and (select not_before from public.qorpera_wake_occurrences
			where routine_id = v_id and status = 'queued') > clock_timestamp() + interval '1 hour', '17: its next run is queued at its time, round ' || v_round || ': ' || v);
		perform pg_temp.base_assert(pg_temp.crr_pair() = '', '17: once');
		perform pg_temp.crr_now(v_id);
		v_run := pg_temp.cwf_go((select wake from public.qorpera_wake_occurrences as wake where wake.routine_id = v_id and wake.status = 'queued'));
		perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_run, 'claude-fable-5-2', 'medium', pg_temp.cis('login')::uuid), '17: and is on Claude');
		perform pg_temp.crr_decide(v_run, v_id, interval '2 hours', 'Look ' || v_round || '.');
		perform pg_temp.base_assert((pg_temp.crt_row(v_id)).origin = 'agent' and pg_temp.crt_owner(v_id) = v_dana
			and pg_temp.crr_state(v_id) = 'active', '17: and so is what it decides');
		perform pg_temp.cwf_end(v_run);
	end loop;
	perform pg_temp.base_assert(pg_temp.crr_pair() = 'inserted', '18: one waits for its time');
	perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
	perform pg_temp.crr_pair();
	perform pg_temp.base_assert(pg_temp.crr_notices('routine:' || v_id) #>> '{0,claude}' = 'sign_in' and pg_temp.crr_queue(v_id) = 1
		and pg_temp.crr_state(v_id) = 'active', '18: its owner hears before that time that it needs a sign-in');
	perform pg_temp.base_assert(pg_temp.crr_pair() = '', '18: once');
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_sign_out_claude_login(%L)', pg_temp.cis('login')));
	perform pg_temp.crr_pair();
	perform pg_temp.base_assert(pg_temp.crr_notices('routine:' || v_id) #>> '{0,claude}' = 'ended'
		and pg_temp.crr_state(v_id) = 'paused needs_model_account', '18: and at once that it paused: ' || pg_temp.crr_state(v_id));
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_run jsonb; v_id uuid; v_row public.qorpera_surface_automations;
	v_text text; v_create text := 'select public.qorpera_create_surface_automation(%L, ''Wide'', ''Check it'', ''Every day · 09:00'', %L)';
begin
	v_run := pg_temp.cis_post(v_dana, pg_temp.cwf_alice(), 'Automate it');
	set local session_replication_role = replica;
	update public.qorpera_execution_runs set model_id = 'claude-opus-5-6', claude_model = 'claude-opus-5-6', claude_effort = 'max'
	where id = (v_run ->> 'runId')::uuid;
	insert into public.qorpera_session_models(session_id, model_id, reasoning_effort, version, updated_by_user_id, updated_at)
	values ((pg_temp.cwf_run(v_run)).session_id, 'claude-opus-5-6', 'max', 1, v_dana, now() - interval '1 minute')
	on conflict (session_id) do update set model_id = excluded.model_id, reasoning_effort = excluded.reasoning_effort, updated_at = excluded.updated_at;
	set local session_replication_role = origin;
	v_id := (pg_temp.cis_host(v_run, 'qorpera_native_surface_manage_automation', jsonb_build_object('p_action', 'create', 'p_title', 'Wide',
		'p_prompt', 'Check it', 'p_schedule_summary', 'Every day · 09:00')) ->> 'id')::uuid;
	perform pg_temp.cwf_end(v_run);
	v_row := pg_temp.crr_automation(v_id);
	perform pg_temp.base_assert(v_row.owner_user_id = v_dana and pg_temp.cis_paid(v_row.claude_binding_id) and v_row.target_surface_slug is null,
		'19: a run on Claude saves one on its own login');
	perform pg_temp.crr_expect(v_id, 'started');
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(pg_temp.cwf_go(pg_temp.crr_waiting(v_id)), 'claude-opus-5-6', 'max', pg_temp.cis('login')::uuid),
		'19: which runs on the model and effort chosen in that conversation');
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_id uuid; v_plain uuid; v_text text;
	v_create text := format('select public.qorpera_create_surface_automation(%L, ''Wide'', ''Check it'', ''Every day · 09:00'', %%L)', pg_temp.clp_company());
	v_update text := 'select public.qorpera_update_surface_automation(%L, %s)'; v_login uuid;
begin
	v_id := (pg_temp.cis_member(v_dana, format(v_create, null)) ->> 'id')::uuid;
	perform pg_temp.base_assert(pg_temp.cis_paid((pg_temp.crr_automation(v_id)).claude_binding_id), '20: saved in person on the only login they have');
	perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
	v_plain := (pg_temp.cis_member(v_owner, format(v_create, null)) ->> 'id')::uuid;
	perform pg_temp.base_assert((pg_temp.crr_automation(v_plain)).claude_binding_id is null, '20: ChatGPT for one who talks on it');
	perform pg_temp.cis_member(v_dana, format(v_update, v_id, 'p_target_surface_slug => ''shop'''));
	perform pg_temp.base_assert((pg_temp.crr_automation(v_id)).target_surface_slug = 'shop'
		and pg_temp.cis_paid((pg_temp.crr_automation(v_id)).claude_binding_id), '20: an Interface keeps it on Claude');
	perform pg_temp.base_assert(pg_temp.crr_set(v_id, false, v_dana) like '22023%', '20: where the coding model decides');
	perform pg_temp.cis_member(v_dana, format(v_update, v_id, 'p_clear_target => true'));
	perform pg_temp.base_assert((pg_temp.crr_automation(v_id)).target_surface_slug is null
		and pg_temp.cis_paid((pg_temp.crr_automation(v_id)).claude_binding_id), '20: and so does taking it away');
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_offer_surface_automation(%L, %L)', v_plain, v_dana));
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_answer_surface_automation_offer(%L, true)',
		(select id from public.qorpera_surface_automation_offers where automation_id = v_plain and status = 'open')));
	perform pg_temp.base_assert((pg_temp.crr_automation(v_plain)).claude_binding_id is null, '20: one on ChatGPT is not put on Claude by a hand-over');
	perform pg_temp.base_assert(pg_temp.crr_set(v_plain, true, v_dana) = 'ok', '20: its new owner does that');
	begin
		perform pg_temp.cis_member(v_dana, format('select public.qorpera_sign_out_claude_login(%L)', pg_temp.cis('login')));
		v_text := pg_temp.crr_set(v_id, true, v_dana);
		perform pg_temp.base_assert(v_text = 'QRC04', '20: without a login it cannot be chosen: ' || v_text);
		perform pg_temp.crr_expect(v_id, 'held');
		perform pg_temp.base_assert((pg_temp.crr_automation(v_id)).status = 'needs_attention'
			and pg_temp.crr_notices('automation:' || v_id) #>> '{0,claude}' = 'ended', '20: it stops and its owner is told');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	perform pg_temp.crr_expect(v_id, 'started');
	v_login := pg_temp.cis_sign_in(v_dana, 'second@example.test');
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_sign_out_claude_login(%L, %L)', pg_temp.cis('login'), v_login));
	perform pg_temp.base_materialize();
	perform pg_temp.crr_pair();
	perform pg_temp.base_assert(pg_temp.crr_state(pg_temp.cis('minutes')::uuid) = 'paused needs_model_account',
		'21: signed out with another login In use, a routine pauses');
	perform pg_temp.crr_expect(v_id, 'started');
	perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.crr_waiting(v_id)).sponsor_binding_id) = v_login, '21: an automation moves to it');
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v jsonb; v_read text; v_id uuid;
begin
	v_read := format('select public.qorpera_read_company_standing(%L)', pg_temp.clp_company());
	perform pg_temp.base_assert(public.qorpera_works_for_login_state(pg_temp.clp_company(), v_dana) ->> 'state' = 'ready', '22: a Claude login counts');
	perform pg_temp.crr_full(v_dana);
	perform pg_temp.crr_slots(pg_temp.cis('minutes')::uuid, '{queued}', '22: a run waits');
	v := public.qorpera_works_for_login_state(pg_temp.clp_company(), v_dana);
	perform pg_temp.base_assert(v ->> 'state' = 'full' and v -> 'resets_at' <> 'null'::jsonb, '22: and so does its limit: ' || v::text);
	v := pg_temp.cis_member(v_owner, v_read);
	perform pg_temp.base_assert(v ->> 'why' = 'login_full' and v ->> 'member' = v_dana::text and v -> 'resetsAt' <> 'null'::jsonb
		and (v ->> 'waiting')::integer = 1 and v::text not like '%example.test%', '22: the company reads why: ' || v::text);
	begin
		update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp() where status = 'queued';
		perform pg_temp.crt_conversation(v_owner, 'claude-opus-5-6');
		v_id := pg_temp.crt_new(pg_temp.crt_member(v_owner), 'both');
		perform pg_temp.crr_full(v_owner);
		perform pg_temp.crr_slots(v_id, '{queued}', '22: one of a member with both');
		v := pg_temp.cis_member(v_owner, v_read);
		perform pg_temp.base_assert(public.qorpera_works_for_login_state(pg_temp.clp_company(), v_owner) ->> 'state' = 'ready'
			and v ->> 'why' = 'login_full' and v ->> 'member' = v_owner::text, '22: the login that pays is read, not the other: ' || v::text);
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
	v := pg_temp.cis_member(v_owner, v_read);
	perform pg_temp.base_assert(v ->> 'why' = 'sign_in' and v -> 'resetsAt' = 'null'::jsonb, '22: ' || v::text);
	perform pg_temp.cis_flags(false);
	perform pg_temp.base_assert(public.qorpera_works_for_login_state(pg_temp.clp_company(), v_dana) ->> 'state' = 'none', '22: off, it does not count');
	perform pg_temp.cis_flags(true);
	perform pg_temp.base_assert(public.qorpera_works_for_login_state(pg_temp.clp_company(), v_owner) -> 'used_percent' is not null
		and public.qorpera_works_for_login_state(pg_temp.clp_company(), v_owner) ->> 'state' = 'ready', '22: ChatGPT is read as before');
end $$;
rollback to savepoint crr_clock;
do $$
declare v_id uuid; v_healthy boolean; v_round integer := 0;
begin
	v_id := pg_temp.crt_new(pg_temp.crt_member(pg_temp.cis_dana()), 'three', '{"trigger":{"when":"every","minutes":5,"starts":null},"runs":3}');
	perform pg_temp.crr_full(pg_temp.cis_dana());
	foreach v_healthy in array '{f,t,f,t}'::boolean[] loop
		v_round := v_round + 1;
		perform pg_temp.base_assert(pg_temp.crr_slot(v_id, jsonb_build_object('checkBeforeWake', jsonb_build_object('healthy', v_healthy,
			'stateChanged', true))) = 'queued', '11: change ' || v_round || ' waits');
		perform pg_temp.base_assert(pg_temp.crr_queue(v_id) = 1 and pg_temp.crr_state(v_id) = 'active' and public.qorpera_routine_occurrence_count(v_id) = 1,
			'11: and a run it replaced is none of the three: ' || pg_temp.crr_state(v_id));
	end loop;
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_id uuid; v_key text; v_way text; v_text text; v_login uuid;
begin
	foreach v_way in array array['delete', 'conclude', 'delete active', 'pick while paused', 'switched on', 'expires'] loop
		begin
			v_id := pg_temp.crt_new(pg_temp.crt_member(v_dana), 'closes');
			v_key := 'routine:' || v_id;
			if v_way in ('delete active', 'pick while paused') then
				perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
			else
				perform pg_temp.cis_member(v_dana, format('select public.qorpera_sign_out_claude_login(%L)', pg_temp.cis('login')));
			end if;
			perform pg_temp.crr_pair();
			perform pg_temp.base_assert(jsonb_array_length(pg_temp.crr_notices(v_key)) = 1, '23: ' || v_way || ': its owner is told');
			if v_way like 'delete%' then
				v_text := pg_temp.crt_commit(pg_temp.crt_member(v_dana), jsonb_build_object('op', 'delete', 'path', pg_temp.crt_path('closes')));
				perform pg_temp.base_assert(v_text = 'saved' and pg_temp.crr_state(v_id) like 'retired%', '23: deleted: ' || v_text);
			elsif v_way = 'conclude' then
				v_text := pg_temp.crt_save(pg_temp.crt_member(v_dana), 'closes', pg_temp.crt_file(v_id)
					|| '{"status":"concluded","conclusion":"Done."}');
				perform pg_temp.base_assert(v_text = 'saved' and pg_temp.crr_state(v_id) like 'concluded%', '23: concluded: ' || v_text || pg_temp.crr_state(v_id));
			elsif v_way = 'expires' then
				update public.qorpera_cloud_routines set expires_at = clock_timestamp() - interval '1 minute' where id = v_id;
				perform pg_temp.crr_pair();
				perform pg_temp.base_assert(pg_temp.crr_state(v_id) = 'expired', '23: its end came');
			elsif v_way = 'pick while paused' then
				v_text := pg_temp.crt_save(pg_temp.crt_member(v_dana), 'closes', pg_temp.crt_file(v_id) || '{"status":"paused"}');
				perform pg_temp.base_assert(v_text = 'saved' and pg_temp.crr_state(v_id) = 'paused member'
					and jsonb_array_length(pg_temp.crr_notices(v_key)) = 1, '23: paused: ' || v_text || pg_temp.crr_state(v_id));
				v_text := pg_temp.crt_pick(pg_temp.clp_owner(), v_id, null, public.qorpera_sponsor_binding_connection(pg_temp.cwf_gpt()));
				perform pg_temp.base_assert(v_text = 'ok' and pg_temp.crr_state(v_id) like 'paused%' and pg_temp.crt_login(v_id) is null, '23: moved: ' || v_text);
			else
				v_login := pg_temp.cis_sign_in(v_dana, 'dana@example.test');
				perform pg_temp.crt_payer(v_dana);
				v_text := pg_temp.crt_save(pg_temp.crt_member(v_dana), 'closes', pg_temp.crt_file(v_id) || '{"status":"active"}');
				perform pg_temp.base_assert(v_text = 'saved' and pg_temp.crr_state(v_id) = 'active', '23: on: ' || v_text || pg_temp.crr_state(v_id));
			end if;
			perform pg_temp.base_assert(pg_temp.crr_notices(v_key) = '[]'::jsonb, '23: ' || v_way || ': the notice goes');
			raise exception 'crr-undo';
		exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
		end;
	end loop;
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_id uuid; v_way text; v_login uuid; v_key text; v_offer uuid;
	v_auto public.qorpera_surface_automations;
begin
	v_id := (pg_temp.cis_member(v_dana, format('select public.qorpera_create_surface_automation(%L, ''Wide'', ''Check it'', ''Every day · 09:00'')',
		pg_temp.clp_company())) ->> 'id')::uuid;
	v_key := 'automation:' || v_id;
	perform pg_temp.crr_full(v_dana);
	perform pg_temp.crr_expect(v_id, 'started');
	perform pg_temp.crr_expect(v_id, 'held');
	foreach v_way in array array['moves', 'signed out', 'off'] loop
		begin
			if v_way = 'moves' then
				v_login := pg_temp.cis_sign_in(v_dana, 'second@example.test');
				perform pg_temp.cis_member(v_dana, format('select public.qorpera_sign_out_claude_login(%L, %L)', pg_temp.cis('login'), v_login));
				perform pg_temp.crr_expect(v_id, 'started');
				perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.crr_waiting(v_id)).sponsor_binding_id) = v_login,
					'24: signed out at the limit, it goes on with the login In use');
			else
				if v_way = 'off' then perform pg_temp.cis_flags(false);
				else perform pg_temp.cis_member(v_dana, format('select public.qorpera_sign_out_claude_login(%L)', pg_temp.cis('login'))); end if;
				perform pg_temp.crr_expect(v_id, 'held');
				v_auto := pg_temp.crr_automation(v_id);
				perform pg_temp.base_assert(v_auto.status = 'needs_attention' and pg_temp.crr_notices(v_key) #>> '{0,claude}'
					= case v_way when 'off' then 'off' else 'ended' end, '24: ' || v_way || ' at the limit, it stops and its owner is told: '
					|| to_jsonb(v_auto)::text || pg_temp.crr_notices(v_key)::text);
			end if;
			raise exception 'crr-undo';
		exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
		end;
	end loop;
	perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
	perform pg_temp.crr_expect(v_id, 'held');
	perform pg_temp.base_assert(pg_temp.crr_notices(v_key) #>> '{0,claude}' = 'sign_in', '24: it waits for a sign-in');
	perform pg_temp.cis_sign_in(v_dana, 'dana@example.test');
	perform pg_temp.crr_sweep();
	perform pg_temp.base_assert(pg_temp.crr_notices(v_key) = '[]'::jsonb, '24: signed in, the notice goes before the next time');

	perform pg_temp.cis_member(v_owner, format('select public.qorpera_sign_out_claude_login(%L)', pg_temp.cwf_two()));
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_sign_out_claude_login(%L)', pg_temp.cwf_one()));
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_offer_surface_automation(%L, %L)', v_id, v_owner));
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_answer_surface_automation_offer(%L, true)',
		(select id from public.qorpera_surface_automation_offers where automation_id = v_id and status = 'open')));
	v_auto := pg_temp.crr_automation(v_id);
	perform pg_temp.base_assert(v_auto.owner_user_id = v_owner and v_auto.claude_binding_id is null and v_auto.status = 'idle',
		'25: a new owner without Claude runs it on the login they have');
	perform pg_temp.crr_expect(v_id, 'started');
	perform pg_temp.base_assert((pg_temp.crr_waiting(v_id)).requested_by_user_id = v_owner
		and pg_temp.clp_login_of((pg_temp.crr_waiting(v_id)).sponsor_binding_id) is null, '25: at once');
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_id uuid; v_auto public.qorpera_surface_automations;
begin
	perform pg_temp.crt_conversation(v_owner, 'claude-opus-5-6');
	v_id := (pg_temp.cis_member(v_dana, format('select public.qorpera_create_surface_automation(%L, ''Wide'', ''Check it'', ''Every day · 09:00'')',
		pg_temp.clp_company())) ->> 'id')::uuid;
	update public.qorpera_profile_members set role = 'viewer' where profile_id = pg_temp.clp_company() and user_id = v_dana;
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_offer_surface_automation(%L, %L)', v_id, v_owner));
	v_auto := pg_temp.crr_automation(v_id);
	perform pg_temp.base_assert(v_auto.owner_user_id = v_owner and v_auto.claude_binding_id is null and v_auto.status = 'idle',
		'26: one nobody owned is taken by today''s rule');
	perform pg_temp.base_assert(pg_temp.crr_set(v_id, true) = 'ok', '26: and its new owner may put it on Claude');
	perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.crr_automation(v_id)).claude_binding_id) = pg_temp.cwf_one(), '26: on their own login');
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_id uuid := pg_temp.cis('minutes')::uuid; v_key text := 'routine:' || pg_temp.cis('minutes');
	v jsonb; v_way text; v_text text;
begin
	perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
	perform pg_temp.crr_pair();
	foreach v_way in array array['save', 'pause', 'edit', 'resume', 'resave'] loop
		v_text := pg_temp.crt_save(pg_temp.crt_member(v_dana), 'minutes', pg_temp.crt_file(v_id) || case v_way when 'save' then '{"title":"Renamed"}'
			when 'pause' then '{"status":"paused"}' when 'edit' then '{"title":"Again"}' when 'resume' then '{"status":"active"}'
			else '{"instructions":"More."}' end::jsonb);
		perform pg_temp.crr_sweep();
		perform pg_temp.crr_pair();
		v := pg_temp.crr_notices(v_key, false);
		perform pg_temp.base_assert(v_text = 'saved' and jsonb_array_length(v) = 1 and v = pg_temp.crr_notices(v_key)
			and v #>> '{0,claude}' = 'sign_in' and v #>> '{0,title}' = (pg_temp.crt_version(v_id)).title,
			'27: ' || v_way || ': it still waits for the sign-in, and its one notice says so: ' || v_text || v::text);
	end loop;
	begin
		perform pg_temp.cis_sign_in(v_dana, 'dana@example.test');
		perform pg_temp.crr_sweep();
		perform pg_temp.base_assert(pg_temp.crr_notices(v_key) = '[]'::jsonb, '27: signed in, it goes');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	begin
		v_text := pg_temp.crt_pick(pg_temp.clp_owner(), v_id, null, public.qorpera_sponsor_binding_connection(pg_temp.cwf_gpt()));
		perform pg_temp.base_assert(v_text = 'ok' and pg_temp.crr_notices(v_key) = '[]'::jsonb, '27: on a login that needs none, it goes: ' || v_text);
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	perform pg_temp.crt_save(pg_temp.crt_member(v_dana), 'minutes', pg_temp.crt_file(v_id) || '{"status":"paused"}');
	perform pg_temp.crr_sweep();
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.crr_notices(v_key)) = 1, '28: paused by hand, it still needs the sign-in');
	update public.qorpera_claude_logins set needs_sign_in_at = clock_timestamp() - interval '8 days' where id = pg_temp.cis('login')::uuid;
	perform pg_temp.crr_sweep();
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.crr_notices('routine:' || pg_temp.cis('daily'))) = 1,
		'28: an active one is told that its login ended, not left without a word');
	perform pg_temp.crr_pair();
	perform pg_temp.base_assert(pg_temp.crr_notices('routine:' || pg_temp.cis('daily')) #>> '{0,claude}' = 'ended', '28: by the next look');
	perform pg_temp.base_assert(pg_temp.crr_notices(v_key) = '[]'::jsonb and pg_temp.crr_state(v_id) = 'paused member',
		'28: one paused by hand waits for no sign-in when its login is gone');
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_id uuid; v_key text; v_on boolean;
begin
	v_id := (pg_temp.cis_member(v_dana, format('select public.qorpera_create_surface_automation(%L, ''Wide'', ''Check it'', ''Every day · 09:00'')',
		pg_temp.clp_company())) ->> 'id')::uuid;
	v_key := 'automation:' || v_id;
	begin
		perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
		perform pg_temp.crr_expect(v_id, 'started');
		foreach v_on in array array[false, true, false] loop
			perform pg_temp.cis_member(v_dana, format('select public.qorpera_toggle_automation(%L, %L)', v_id, v_on));
			perform pg_temp.crr_sweep();
			perform pg_temp.base_assert(jsonb_array_length(pg_temp.crr_notices(v_key)) = 1, '29: switched ' || v_on || ', it still needs the sign-in');
		end loop;
		perform pg_temp.cis_member(v_dana, format('select public.qorpera_sign_out_claude_login(%L)', pg_temp.cis('login')));
		perform pg_temp.crr_sweep();
		perform pg_temp.base_assert(pg_temp.crr_notices(v_key) = '[]'::jsonb, '29: off, with its login gone, it needs none');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	perform pg_temp.cis_flags(false);
	perform pg_temp.crr_expect(v_id, 'held');
	perform pg_temp.crr_pair();
	perform pg_temp.crr_sweep();
	perform pg_temp.base_assert(pg_temp.crr_notices(v_key) #>> '{0,claude}' = 'off', '30: while the switch is off its owner is told');
	perform pg_temp.cis_flags(true);
	perform pg_temp.crr_sweep();
	perform pg_temp.base_assert(pg_temp.crr_notices(v_key) = '[]'::jsonb, '30: on again, it goes on by itself and the notice goes');
	perform pg_temp.base_assert(pg_temp.crr_notices('routine:' || pg_temp.cis('daily')) #>> '{0,claude}' = 'off',
		'30: a routine is theirs to resume, and stays told');
	perform pg_temp.cis_flags(false);
	perform pg_temp.crr_expect(v_id, 'held');
	perform pg_temp.base_assert(pg_temp.crr_notices(v_key) #>> '{0,claude}' = 'off', '30: off once more, they are told once more');
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_id uuid; v_run jsonb; v_old uuid; v_text text; v jsonb;
	v_gpt uuid := public.qorpera_sponsor_binding_connection(pg_temp.cwf_gpt()); v_to_claude boolean; v_wake public.qorpera_wake_occurrences;
begin
	foreach v_to_claude in array array[true, false] loop
		begin
			perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
			v_id := pg_temp.crt_new(pg_temp.crt_member(case when v_to_claude then v_owner else v_dana end), 'moves',
				'{"trigger":{"when":"every","minutes":5,"starts":null},"runs":2}');
			perform pg_temp.crr_slots(v_id, '{queued}', '31: a first run');
			perform pg_temp.cwf_end(pg_temp.cwf_go(pg_temp.crr_of(v_id)));
			perform pg_temp.crr_slots(v_id, '{queued}', '31: the last of two');
			v_run := pg_temp.cwf_go(pg_temp.crr_of(v_id));
			perform pg_temp.base_assert(pg_temp.crr_state(v_id) = 'expired', '31: is under way');
			begin
				if not v_to_claude then perform pg_temp.crr_full(v_dana); end if;
				v_text := pg_temp.crt_pick(v_owner, v_id, v_to_claude, case when not v_to_claude then v_gpt end);
				perform pg_temp.base_assert(v_text = 'ok' and pg_temp.crr_state(v_id) = 'expired' and (select status = 'leased'
					from public.qorpera_runner_jobs where id = (v_run ->> 'jobId')::uuid), '31: a run at work goes on where it is: ' || v_text);
				raise exception 'crr-undo';
			exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
			end;
			v_old := pg_temp.crr_pause(v_run);
			v_text := pg_temp.crt_pick(v_owner, v_id, v_to_claude, case when not v_to_claude then v_gpt end);
			perform pg_temp.base_assert(v_text = 'ok' and pg_temp.crr_left(v_old), '31: one that paused midway ends when another login is picked: ' || v_text);
			v := pg_temp.cis_member(v_owner, format('select public.qorpera_get_execution_run_recovery(%L)', v_old));
			perform pg_temp.base_assert(not (v ->> 'usage_limit')::boolean and not (v ->> 'sign_in_refused')::boolean
				and v #>> '{job,last_error}' like 'Another login pays for this work now%', '31: and says why: ' || (v - 'operations' - 'inputs')::text);
			perform pg_temp.base_assert(pg_temp.crr_state(v_id) = 'active' and public.qorpera_routine_occurrence_count(v_id) = 1,
				'31: it is not one of the two: ' || pg_temp.crr_state(v_id));
			perform pg_temp.crr_slots(v_id, '{queued}', '31: the next slot runs');
			perform pg_temp.crr_now(v_id);
			v_run := pg_temp.cwf_go(pg_temp.crr_of(v_id));
			perform pg_temp.base_assert((pg_temp.clp_login_of((pg_temp.cwf_run(v_run)).sponsor_binding_id) is not distinct from
				case when v_to_claude then pg_temp.cwf_one() end) and pg_temp.crr_state(v_id) = 'expired', '31: on the login picked, and is the last');
			raise exception 'crr-undo';
		exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
		end;
	end loop;
	begin
		v_id := extensions.gen_random_uuid();
		v_run := pg_temp.cis_post(v_dana, pg_temp.clp_bob(), 'Keep an eye on it');
		perform pg_temp.crr_decide(v_run, v_id, interval '2 hours', 'Look.');
		perform pg_temp.cwf_end(v_run);
		perform pg_temp.crr_pair();
		perform pg_temp.crr_now(v_id);
		v_old := pg_temp.crr_pause(pg_temp.cwf_go(pg_temp.crr_of(v_id)));
		perform pg_temp.base_assert(pg_temp.crr_pair() = '', '31: one that chooses its own times waits too');
		v_text := pg_temp.crt_pick(v_owner, v_id, null, v_gpt);
		perform pg_temp.base_assert(v_text = 'ok' and pg_temp.crr_left(v_old), '31: and ends: ' || v_text);
		perform pg_temp.base_assert(pg_temp.crr_pair() = 'inserted' and pg_temp.crr_state(v_id) = 'active', '31: and runs on the login picked');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	begin
		v_id := pg_temp.cis('minutes')::uuid;
		perform pg_temp.crr_slots(v_id, '{queued}', '31: a run');
		v_old := pg_temp.crr_pause(pg_temp.cwf_go(pg_temp.crr_of(v_id)));
		perform pg_temp.crt_save(pg_temp.crt_member(v_dana), 'minutes', pg_temp.crt_file(v_id) || '{"title":"Renamed"}');
		perform pg_temp.crr_slots(v_id, '{deferred}', '31: a save that keeps the login keeps the run that waits');
		perform pg_temp.base_assert(not public.qorpera_end_left_routine_runs(v_id, public.qorpera_sponsor_binding_connection(
			(pg_temp.crt_version(v_id)).sponsor_binding_id)) and not pg_temp.crr_left(v_old), '31: it goes on at the reset');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	begin
		perform pg_temp.crr_slots(v_id, '{queued}', '31: a run');
		perform pg_temp.base_materialize();
		v_text := pg_temp.crt_pick(v_owner, v_id, null, v_gpt);
		perform pg_temp.base_assert(v_text = 'ok' and (select job.status = 'queued' from public.qorpera_runner_jobs as job
			where job.run_id = (pg_temp.crr_of(v_id)).run_id), '31: one about to start is not cut off: ' || v_text);
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	begin
		perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
		v_id := pg_temp.crt_new(pg_temp.crt_member(v_owner), 'gpt', '{"trigger":{"when":"every","minutes":5,"starts":null}}');
		perform pg_temp.crr_slots(v_id, '{queued}', '31: a run on ChatGPT');
		v_old := pg_temp.crr_pause(pg_temp.cwf_go(pg_temp.crr_of(v_id)));
		perform pg_temp.base_assert(not public.qorpera_end_left_routine_runs(v_id, null) and not public.qorpera_end_left_routine_runs(v_id, extensions.gen_random_uuid())
			and not pg_temp.crr_left(v_old), '31: a pick between ChatGPT logins leaves it, as before');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_id uuid; v_old uuid; v_way text; v_run jsonb;
begin
	perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
	v_id := (pg_temp.cis_member(v_owner, format('select public.qorpera_create_surface_automation(%L, ''Wide'', ''Check it'', ''Every day · 09:00'')',
		pg_temp.clp_company())) ->> 'id')::uuid;
	foreach v_way in array array['to Claude', 'to ChatGPT', 'handed over'] loop
		begin
			if v_way <> 'to Claude' then perform pg_temp.base_assert(pg_temp.crr_set(v_id, true) = 'ok', '32: on Claude'); end if;
			perform pg_temp.crr_expect(v_id, 'started');
			v_run := pg_temp.cwf_go(pg_temp.crr_waiting(v_id));
			begin
				perform pg_temp.base_assert(pg_temp.crr_set(v_id, v_way = 'to Claude') = 'ok', '32: chosen while it runs');
				perform pg_temp.crr_expect(v_id, case v_way when 'to Claude' then 'held' else 'already_running' end);
				perform pg_temp.base_assert((select status = 'leased' from public.qorpera_runner_jobs where id = (v_run ->> 'jobId')::uuid),
					'32: a run at work goes on');
				raise exception 'crr-undo';
			exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
			end;
			v_old := pg_temp.crr_pause(v_run);
			if v_way = 'handed over' then
				perform pg_temp.cis_member(v_owner, format('select public.qorpera_offer_surface_automation(%L, %L)', v_id, v_dana));
				perform pg_temp.cis_member(v_dana, format('select public.qorpera_answer_surface_automation_offer(%L, true)',
					(select id from public.qorpera_surface_automation_offers where automation_id = v_id and status = 'open')));
			else
				perform pg_temp.base_assert(pg_temp.crr_set(v_id, v_way = 'to Claude') = 'ok', '32: chosen');
			end if;
			perform pg_temp.base_assert(pg_temp.crr_left(v_old), '32: ' || v_way || ': the run that paused midway ends');
			perform pg_temp.crr_expect(v_id, 'started');
			v_run := pg_temp.cwf_go(pg_temp.crr_waiting(v_id));
			perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.cwf_run(v_run)).sponsor_binding_id) is not distinct from case v_way
				when 'to Claude' then pg_temp.cwf_one() when 'handed over' then pg_temp.cis('login')::uuid end, '32: and the next runs on the new login');
			raise exception 'crr-undo';
		exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
		end;
	end loop;
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_id uuid; v_run jsonb; v_old uuid; v_text text;
	v_gpt uuid := public.qorpera_sponsor_binding_connection(pg_temp.cwf_gpt()); v_way text; v_other uuid; v_beside uuid; v_fails uuid; v_second jsonb;
begin
	perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
	foreach v_way in array array['to Claude', 'to ChatGPT', 'last run'] loop
		begin
			v_id := pg_temp.crt_new(pg_temp.crt_member(case when v_way = 'to ChatGPT' then v_dana else v_owner end), 'moves',
				'{"trigger":{"when":"every","minutes":5,"starts":null}}'::jsonb || case when v_way = 'last run' then '{"runs":1}' else '{}' end::jsonb);
			perform pg_temp.crr_slots(v_id, '{queued}', '33: a run');
			v_run := pg_temp.cwf_go(pg_temp.crr_of(v_id));
			v_text := pg_temp.crt_pick(v_owner, v_id, v_way <> 'to ChatGPT', case when v_way = 'to ChatGPT' then v_gpt end);
			perform pg_temp.crr_sweep();
			perform pg_temp.base_assert(v_text = 'ok' and (select status = 'leased' from public.qorpera_runner_jobs
				where id = (v_run ->> 'jobId')::uuid), '33: ' || v_way || ': at work when the login is picked, it goes on: ' || v_text);
			v_old := pg_temp.crr_pause(v_run);
			perform pg_temp.crr_sweep();
			if v_way = 'last run' then
				perform pg_temp.base_assert(pg_temp.crr_state(v_id) = 'expired' and not pg_temp.crr_left(v_old),
					'33: the last run of a routine that is over is not thrown away');
			else
				perform pg_temp.base_assert(pg_temp.crr_left(v_old), '33: ' || v_way || ': at the old login''s limit it ends');
				perform pg_temp.crr_slots(v_id, '{queued}', '33: and the next slot runs');
				perform pg_temp.crr_now(v_id);
				v_run := pg_temp.cwf_go(pg_temp.crr_of(v_id));
				perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.cwf_run(v_run)).sponsor_binding_id) is not distinct from
					case when v_way = 'to Claude' then pg_temp.cwf_one() end, '33: on the login picked');
			end if;
			raise exception 'crr-undo';
		exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
		end;
	end loop;
	begin
		v_id := pg_temp.cis('minutes')::uuid;
		perform pg_temp.crr_slots(v_id, '{queued}', '33: a run');
		v_old := pg_temp.crr_pause(pg_temp.cwf_go(pg_temp.crr_of(v_id)));
		perform pg_temp.crr_sweep();
		perform pg_temp.base_assert(not pg_temp.crr_left(v_old), '33: one on the login that still pays waits for the reset');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	begin
		v_id := extensions.gen_random_uuid();
		v_run := pg_temp.cis_post(v_dana, pg_temp.clp_bob(), 'Keep an eye on it');
		perform pg_temp.crr_decide(v_run, v_id, interval '2 hours', 'Look.');
		perform pg_temp.cwf_end(v_run);
		perform pg_temp.crr_pair();
		perform pg_temp.crr_now(v_id);
		v_run := pg_temp.cwf_go(pg_temp.crr_of(v_id));
		perform pg_temp.base_assert(pg_temp.crt_pick(v_owner, v_id, null, v_gpt) = 'ok', '33: one that chooses its own times moves too');
		v_old := pg_temp.crr_pause(v_run);
		perform pg_temp.base_assert(pg_temp.crr_pair() = '', '33: it waits');
		perform pg_temp.crr_sweep();
		perform pg_temp.base_assert(pg_temp.crr_left(v_old), '33: until its run is ended');
		perform pg_temp.base_assert(pg_temp.crr_pair() = 'inserted', '33: and then runs');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	v_id := (pg_temp.cis_member(v_owner, format('select public.qorpera_create_surface_automation(%L, ''Wide'', ''Check it'', ''Every day · 09:00'')',
		pg_temp.clp_company())) ->> 'id')::uuid;
	begin
		perform pg_temp.crr_set(v_id, true);
		perform pg_temp.crr_expect(v_id, 'started');
		v_run := pg_temp.cwf_go(pg_temp.crr_waiting(v_id));
		perform pg_temp.base_assert(pg_temp.crr_set(v_id, false) = 'ok', '33: chosen while it runs, then switched off');
		v_old := pg_temp.crr_pause(v_run);
		perform pg_temp.cis_member(v_owner, format('select public.qorpera_toggle_automation(%L, false)', v_id));
		perform pg_temp.crr_sweep();
		perform pg_temp.base_assert(pg_temp.crr_left(v_old), '33: a run of one switched off does not wait for the old login either');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	begin
		perform pg_temp.crr_expect(v_id, 'started');
		v_run := pg_temp.cwf_go(pg_temp.crr_waiting(v_id));
		perform pg_temp.base_assert(pg_temp.crr_set(v_id, true) = 'ok', '33: two are left at once');
		v_other := pg_temp.crt_new(pg_temp.crt_member(v_dana), 'beside', '{"trigger":{"when":"every","minutes":5,"starts":null}}');
		perform pg_temp.crr_slots(v_other, '{queued}', '33: a second');
		v_second := pg_temp.cwf_go(pg_temp.crr_of(v_other));
		v_text := pg_temp.crt_pick(v_owner, v_other, null, v_gpt);
		perform pg_temp.base_assert(v_text = 'ok', '33: and its login is picked: ' || v_text);
		v_old := pg_temp.crr_pause(v_run);
		v_beside := pg_temp.crr_pause(v_second);
		foreach v_fails in array array[v_other, (select routine_id from public.qorpera_surface_automations where id = v_id)] loop
			begin
				alter function public.qorpera_end_left_routine_runs(uuid, uuid) rename to crr_end_left_routine_runs;
				execute format('create function public.qorpera_end_left_routine_runs(p_routine_id uuid, p_connection_id uuid) returns boolean '
					|| 'language plpgsql as $f$ begin if p_routine_id = %L then raise exception ''broken''; end if; '
					|| 'return public.crr_end_left_routine_runs(p_routine_id, p_connection_id); end $f$', v_fails);
				perform pg_temp.crr_sweep();
				perform pg_temp.base_assert(pg_temp.crr_left(v_old) = (v_fails = v_other) and pg_temp.crr_left(v_beside) = (v_fails <> v_other),
					'33: one that fails leaves the other alone');
				raise exception 'crr-undo';
			exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
			end;
		end loop;
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	foreach v_way in array array['to Claude', 'to ChatGPT', 'stays'] loop
		begin
			if v_way <> 'to Claude' then perform pg_temp.crr_set(v_id, true); end if;
			perform pg_temp.crr_expect(v_id, 'started');
			v_run := pg_temp.cwf_go(pg_temp.crr_waiting(v_id));
			if v_way <> 'stays' then
				perform pg_temp.base_assert(pg_temp.crr_set(v_id, v_way = 'to Claude') = 'ok', '33: chosen while it runs'); end if;
			v_old := pg_temp.crr_pause(v_run);
			perform pg_temp.crr_sweep();
			perform pg_temp.base_assert(pg_temp.crr_left(v_old) = (v_way <> 'stays'), '33: an automation''s run, ' || v_way);
			perform pg_temp.crr_expect(v_id, case v_way when 'stays' then 'held' else 'started' end);
			perform pg_temp.base_assert(v_way = 'stays' or pg_temp.clp_login_of((pg_temp.crr_waiting(v_id)).sponsor_binding_id)
				is not distinct from case v_way when 'to Claude' then pg_temp.cwf_one() end, '33: and the next one is on the login chosen');
			raise exception 'crr-undo';
		exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
		end;
	end loop;
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_id uuid := pg_temp.cis('daily')::uuid; v_key text := 'routine:' || pg_temp.cis('daily');
	v_file jsonb := pg_temp.crt_file(pg_temp.cis('daily')::uuid); v_way text; v_text text; v jsonb;
begin
	perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
	perform pg_temp.crr_pair();
	foreach v_way in array array['deleted', 'concluded', 'expired'] loop
		begin
			if v_way = 'deleted' then
				v_text := pg_temp.crt_commit(pg_temp.crt_member(v_dana), jsonb_build_object('op', 'delete', 'path', pg_temp.crt_path('daily')));
			elsif v_way = 'concluded' then
				v_text := pg_temp.crt_save(pg_temp.crt_member(v_dana), 'daily', v_file || '{"status":"concluded","conclusion":"Done."}');
			else
				update public.qorpera_cloud_routines set expires_at = clock_timestamp() - interval '1 minute' where id = v_id;
				perform pg_temp.crr_pair();
				v_text := 'saved';
			end if;
			perform pg_temp.base_assert(v_text = 'saved' and pg_temp.crr_state(v_id) like case v_way when 'deleted' then 'retired' else v_way end || '%'
				and pg_temp.crr_notices(v_key) = '[]'::jsonb, '34: ' || v_way || ', it waits for nothing: ' || v_text || pg_temp.crr_state(v_id));
			perform pg_temp.base_assert(pg_temp.crr_pair() = '', '34: nor is it looked at');
			v_text := pg_temp.crt_save(pg_temp.crt_member(v_dana), 'daily', v_file || jsonb_build_object('title', 'Back', 'ends',
				case when v_way = 'expired' then to_char(clock_timestamp() + interval '30 days', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') end));
			perform pg_temp.base_assert(v_text = 'saved' and pg_temp.crr_state(v_id) = 'active', '34: brought back: ' || v_text || pg_temp.crr_state(v_id));
			perform pg_temp.crr_pair();
			v := pg_temp.crr_notices(v_key);
			perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v #>> '{0,claude}' = 'sign_in' and v #>> '{0,title}' = 'Back',
				'34: ' || v_way || ' and back, it says again that it needs the sign-in: ' || v::text);
			perform pg_temp.base_assert(pg_temp.crr_pair() = '', '34: once');
			update public.qorpera_member_notifications set acknowledged_at = clock_timestamp() where dedupe_key = v_key and acknowledged_at is null;
			perform pg_temp.base_assert(pg_temp.crr_pair() = '' and pg_temp.crr_notices(v_key) = '[]'::jsonb, '34: put away by its owner, not again');
			raise exception 'crr-undo';
		exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
		end;
	end loop;
end $$;
rollback to savepoint crr_clock;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_id uuid; v_key text; v_login uuid;
begin
	v_id := (pg_temp.cis_member(v_dana, format('select public.qorpera_create_surface_automation(%L, ''Wide'', ''Check it'', ''Every day · 09:00'')',
		pg_temp.clp_company())) ->> 'id')::uuid;
	v_key := 'automation:' || v_id;
	perform pg_temp.cis_refuse(pg_temp.cis('login')::uuid);
	perform pg_temp.crr_expect(v_id, 'started');
	perform pg_temp.crr_expect(v_id, 'held');
	begin
		perform pg_temp.cis_sign_in(v_dana, 'other@example.test');
		perform pg_temp.crr_sweep();
		perform pg_temp.base_assert(jsonb_array_length(pg_temp.crr_notices(v_key)) = 1, '35: its own login still needs the sign-in, whatever else is In use');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_sign_out_claude_login(%L)', pg_temp.cis('login')));
	perform pg_temp.crr_sweep();
	perform pg_temp.base_assert(pg_temp.crr_notices(v_key) #>> '{0,claude}' = 'sign_in', '35: its login ended, and it has no other yet');
	v_login := pg_temp.cis_sign_in(v_dana, 'dana@example.test');
	begin
		perform pg_temp.cis_refuse(v_login);
		perform pg_temp.crr_sweep();
		perform pg_temp.base_assert(jsonb_array_length(pg_temp.crr_notices(v_key)) = 1, '35: nor one that can pay');
		raise exception 'crr-undo';
	exception when raise_exception then if sqlerrm <> 'crr-undo' then raise; end if;
	end;
	perform pg_temp.crr_sweep();
	perform pg_temp.base_assert(pg_temp.crr_notices(v_key) = '[]'::jsonb, '35: signed in anew, it needs none');
	perform pg_temp.crr_expect(v_id, 'started');
	perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.crr_waiting(v_id)).sponsor_binding_id) = v_login, '35: and goes on there');
end $$;
rollback to savepoint crr_clock;

create or replace function public.qorpera_close_claude_notices() returns void language plpgsql security definer
set search_path = '' as $$ begin raise exception 'broken notices'; end $$;
create or replace function public.qorpera_end_left_runs() returns void language plpgsql security definer
set search_path = '' as $$ begin raise exception 'broken runs'; end $$;
do $$
begin
	perform pg_temp.crr_sweep();
	perform pg_temp.base_assert(public.qorpera_reconcile_runner_orchestrator('92400000-0000-4000-8000-000000000092') is not null,
		'36: a fault in the Claude steps does not stop the regular pass');
end $$;
rollback to savepoint crr_clock;
rollback;
