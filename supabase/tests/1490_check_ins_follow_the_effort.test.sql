-- @fixture 1467_claude_routines_run.test.sql until "savepoint crr_pulse;"

create function pg_temp.fe_effort(p_effort text, p_user uuid default pg_temp.clp_owner()) returns void language sql as $$
	insert into public.qorpera_member_default_models(user_id, conversation_model, conversation_effort) values (p_user, 'claude-opus-5-6', p_effort)
	on conflict (user_id) do update set conversation_model = excluded.conversation_model, conversation_effort = excluded.conversation_effort
$$;
create function pg_temp.fe_run(p_automation uuid) returns jsonb language plpgsql as $$
declare v_text text;
begin
	if (pg_temp.crr_waiting(p_automation)).id is null then
		v_text := pg_temp.crr_due(p_automation);
		perform pg_temp.base_assert(v_text = 'started', 'it is started: ' || v_text);
	end if;
	return pg_temp.cwf_go(pg_temp.crr_waiting(p_automation));
end $$;
create function pg_temp.fe_edits(p_run jsonb, p_automation uuid, p_prompt text) returns void language sql as $$
	select pg_temp.cis_host(p_run, 'qorpera_native_surface_manage_automation', jsonb_build_object('p_action', 'update', 'p_automation_id', p_automation,
		'p_prompt', p_prompt))::text::void
$$;
create function pg_temp.fe_makes(p_run jsonb, p_title text) returns public.qorpera_surface_automations language sql as $$
	select pg_temp.crr_automation((pg_temp.cis_host(p_run, 'qorpera_native_surface_manage_automation', jsonb_build_object('p_action', 'create',
		'p_title', p_title, 'p_prompt', 'Check it', 'p_schedule_summary', 'Every day · 09:00')) ->> 'id')::uuid)
$$;
create function pg_temp.fe_talk(p_model text, p_effort text) returns jsonb language plpgsql as $$
declare v_run jsonb; v_session uuid;
begin
	v_run := pg_temp.cis_post(pg_temp.clp_owner(), pg_temp.cwf_alice(), 'Hello');
	v_session := (pg_temp.cwf_run(v_run)).session_id;
	if p_model is null then return v_run; end if;
	perform pg_temp.cwf_end(v_run);
	set local session_replication_role = replica;
	insert into public.qorpera_session_models(session_id, model_id, reasoning_effort, version, updated_by_user_id, claude_engine, updated_at)
	values (v_session, p_model, p_effort, 1, pg_temp.clp_owner(), true, now() - interval '1 minute')
	on conflict (session_id) do update set model_id = excluded.model_id, reasoning_effort = excluded.reasoning_effort, updated_at = excluded.updated_at;
	set local session_replication_role = origin;
	return pg_temp.cis_post(pg_temp.clp_owner(), pg_temp.cwf_alice(), 'And now');
end $$;
savepoint fe_ready;

do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_effort text; v_wake public.qorpera_wake_occurrences; v_run jsonb;
begin
	foreach v_effort in array array['low', 'medium', 'high', 'xhigh'] loop
		perform pg_temp.fe_effort(v_effort);
		v_run := pg_temp.fe_run(v_pulse);
		perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_run, 'claude-opus-5-6', v_effort), '1: on Claude it runs at its owner''s '
			|| v_effort || ': ' || to_jsonb(pg_temp.cwf_run(v_run))::text);
		perform pg_temp.cwf_end(v_run);
	end loop;
	perform pg_temp.fe_effort('low');
	perform pg_temp.crr_expect(v_pulse, 'started');
	v_wake := pg_temp.crr_waiting(v_pulse);
	perform pg_temp.fe_effort('high');
	v_run := pg_temp.cwf_go(v_wake);
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_run, 'claude-opus-5-6', 'high'), '1: as it is when the run starts, not when it was queued');
	perform pg_temp.fe_effort('low');
	perform pg_temp.base_assert((pg_temp.cwf_run(v_run)).claude_effort = 'high', '1: and a run at work keeps it');
	perform pg_temp.base_assert(public.qorpera_interface_run_payer(pg_temp.clp_company(), (v_run ->> 'runId')::uuid, false) ->> 'effort' = 'high',
		'1: and so does what it starts');
end $$;
rollback to savepoint fe_ready;

do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_run jsonb;
begin
	perform pg_temp.fe_effort('high');
	update public.qorpera_surface_automations set claude_model = 'claude-fable-5-2', claude_effort = 'low' where id = v_pulse;
	v_run := pg_temp.fe_run(v_pulse);
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_run, 'claude-fable-5-2', 'low'), '2: one with a choice of its own keeps it');
end $$;
rollback to savepoint fe_ready;

do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_pair text[]; v_run jsonb;
begin
	perform pg_temp.base_assert(pg_temp.crr_set(v_pulse, false) = 'ok', '3: on ChatGPT');
	perform pg_temp.crr_expect(v_pulse, 'started');
	foreach v_pair slice 1 in array array[['high', 'high'], ['medium', 'medium'], ['low', 'low'], ['xhigh', 'high']] loop
		perform pg_temp.fe_effort(v_pair[1]);
		v_run := pg_temp.fe_run(v_pulse);
		perform pg_temp.base_assert((pg_temp.cwf_run(v_run)).claude_effort is null and (pg_temp.cwf_run(v_run)).reasoning_effort = v_pair[2],
			'3: on ChatGPT ' || v_pair[1] || ' runs at ' || v_pair[2] || ', not ' || (pg_temp.cwf_run(v_run)).reasoning_effort);
		perform pg_temp.cwf_end(v_run);
	end loop;
	delete from public.qorpera_member_default_models where user_id = pg_temp.clp_owner();
	v_run := pg_temp.fe_run(v_pulse);
	perform pg_temp.base_assert((pg_temp.cwf_run(v_run)).reasoning_effort = 'medium', '3: medium for an owner who chose nothing');
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.fe_effort(null);
	v_run := pg_temp.fe_run(v_pulse);
	perform pg_temp.base_assert((pg_temp.cwf_run(v_run)).reasoning_effort = 'medium', '3: also for one who chose only a model');
end $$;
rollback to savepoint fe_ready;

do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_chose boolean; v_run jsonb;
begin
	foreach v_chose in array array[true, false] loop
		if v_chose then perform pg_temp.fe_effort(null);
		else delete from public.qorpera_member_default_models where user_id = pg_temp.clp_owner(); end if;
		v_run := pg_temp.fe_run(v_pulse);
		perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_run, 'claude-opus-5-6', 'medium')
			and public.qorpera_interface_run_payer(pg_temp.clp_company(), (v_run ->> 'runId')::uuid, false) ->> 'effort' = 'medium',
			'6: medium on Claude too, and for what it starts, when its owner chose no effort: ' || to_jsonb(pg_temp.cwf_run(v_run))::text);
		perform pg_temp.cwf_end(v_run);
	end loop;
end $$;
rollback to savepoint fe_ready;

do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_dana constant uuid := pg_temp.cis_dana(); v_run jsonb;
begin
	perform pg_temp.fe_effort('low');
	perform pg_temp.fe_effort('xhigh', v_dana);
	perform pg_temp.cis_member(pg_temp.clp_owner(), format('select public.qorpera_offer_surface_automation(%L, %L)', v_pulse, v_dana));
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_answer_surface_automation_offer(%L, true)',
		(select id from public.qorpera_surface_automation_offers where automation_id = v_pulse and status = 'open')));
	perform pg_temp.crr_expect(v_pulse, 'started');
	v_run := pg_temp.fe_run(v_pulse);
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_run, 'claude-opus-5-6', 'xhigh', pg_temp.cis('login')::uuid),
		'4: handed over it follows the new owner: ' || to_jsonb(pg_temp.cwf_run(v_run))::text);
end $$;
rollback to savepoint fe_ready;

do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_run jsonb; v_made public.qorpera_surface_automations;
begin
	perform pg_temp.fe_effort('high');
	v_run := pg_temp.fe_run(v_pulse);
	perform pg_temp.fe_edits(v_run, v_pulse, 'Look at the shop first.');
	v_made := pg_temp.fe_makes(v_run, 'From a check-in');
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.base_assert((pg_temp.crr_automation(v_pulse)).prompt = 'Look at the shop first.'
		and v_made.claude_binding_id is not null and v_made.claude_model is null and v_made.claude_effort is null, '7: a check-in makes and edits, and chooses nothing');
	perform pg_temp.fe_effort('low');
	v_run := pg_temp.fe_run(v_pulse);
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_run, 'claude-opus-5-6', 'low'), '7: so one that edited itself still follows its owner: '
		|| to_jsonb(pg_temp.crr_automation(v_pulse))::text);
	perform pg_temp.cwf_end(v_run);
end $$;
rollback to savepoint fe_ready;

do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_run jsonb; v_made public.qorpera_surface_automations;
begin
	perform pg_temp.cwf_end(pg_temp.fe_run(v_pulse));
	perform pg_temp.fe_effort('high');
	v_run := pg_temp.fe_talk(null, null);
	v_made := pg_temp.fe_makes(v_run, 'Without a choice');
	perform pg_temp.base_assert(v_made.claude_binding_id is not null and v_made.claude_model is null and v_made.claude_effort is null,
		'8: a conversation on the default chooses nothing: ' || to_jsonb(v_made)::text);
	perform pg_temp.cwf_end(v_run);
	v_run := pg_temp.fe_talk('claude-fable-5-2', null);
	v_made := pg_temp.fe_makes(v_run, 'Only a model');
	perform pg_temp.base_assert(v_made.claude_model = 'claude-fable-5-2' and v_made.claude_effort is null, '8: one with only a model chooses that: '
		|| to_jsonb(v_made)::text);
	perform pg_temp.cwf_end(v_run);
	v_run := pg_temp.fe_talk('claude-fable-5-2', 'xhigh');
	perform pg_temp.fe_edits(v_run, v_pulse, 'Look at the shop first.');
	perform pg_temp.cwf_end(v_run);
	perform pg_temp.base_assert((pg_temp.crr_automation(v_pulse)).claude_model = 'claude-fable-5-2' and (pg_temp.crr_automation(v_pulse)).claude_effort = 'xhigh',
		'8: a member''s choice in a chat is kept with the check-in: ' || to_jsonb(pg_temp.crr_automation(v_pulse))::text);
	v_run := pg_temp.fe_talk('claude-opus-5-6', 'low');
	perform pg_temp.fe_edits(v_run, v_pulse, 'And at the mail.');
	perform pg_temp.cwf_end(v_run);
	v_run := pg_temp.fe_run(v_pulse);
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_run, 'claude-fable-5-2', 'xhigh') and (pg_temp.cwf_run(v_run)).reasoning_effort = 'high',
		'8: and no edit replaces it: ' || to_jsonb(pg_temp.cwf_run(v_run))::text);
	perform pg_temp.fe_edits(v_run, v_pulse, 'And at the bank.');
	perform pg_temp.base_assert((pg_temp.crr_automation(v_pulse)).claude_effort = 'xhigh', '8: not its own either');
	perform pg_temp.cwf_end(v_run);
end $$;
rollback to savepoint fe_ready;

do $$
declare v_run jsonb; v_made public.qorpera_surface_automations;
begin
	perform pg_temp.cwf_end(pg_temp.fe_run(pg_temp.cis('pulse')::uuid));
	perform pg_temp.fe_effort('high');
	v_run := pg_temp.fe_talk('claude-opus-5-6', 'high');
	update public.qorpera_session_models set reasoning_effort = 'low', updated_at = clock_timestamp() where session_id = (pg_temp.cwf_run(v_run)).session_id;
	v_made := pg_temp.fe_makes(v_run, 'Changed under way');
	perform pg_temp.base_assert(v_made.claude_binding_id is not null and v_made.claude_model is null and v_made.claude_effort is null,
		'10: what is chosen while the turn runs is not what it ran on: ' || to_jsonb(v_made)::text);
end $$;
rollback to savepoint fe_ready;

do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_owner uuid := pg_temp.clp_owner(); v jsonb; v_before public.qorpera_surface_automations; v_run jsonb;
	v_set text := format('select public.qorpera_set_automation_login(%L, true)', pg_temp.cis('pulse'));
begin
	perform pg_temp.fe_effort('low');
	perform pg_temp.cwf_end(pg_temp.fe_run(v_pulse));
	update public.qorpera_surface_automations set claude_model = 'claude-fable-5-2', claude_effort = 'xhigh' where id = v_pulse;
	v_before := pg_temp.crr_automation(v_pulse);
	perform pg_temp.base_claims('authenticated', v_owner);
	v := public.qorpera_surface_automation_json(v_before);
	perform pg_temp.base_assert(v #> '{claude,chosen}' = '{"model":"claude-fable-5-2","effort":"xhigh"}', '11: its owner sees what it runs on: ' || v::text);
	perform pg_temp.base_claims('authenticated', pg_temp.cis_dana());
	v := public.qorpera_surface_automation_json(v_before);
	perform pg_temp.base_assert(v ? 'claude' and not (v -> 'claude') ? 'chosen', '11: nobody else does: ' || v::text);
	perform pg_temp.base_claims('service_role');
	v_before.target_surface_slug := 'shop';
	perform pg_temp.base_claims('authenticated', v_owner);
	perform pg_temp.base_assert(not (public.qorpera_surface_automation_json(v_before) -> 'claude') ? 'chosen', '11: one aimed at an Interface follows coding');
	perform pg_temp.base_claims('service_role');

	v := pg_temp.cis_member(v_owner, v_set);
	perform pg_temp.base_assert(v -> 'claude' ? 'chosen' and v #> '{claude,chosen}' = 'null', '12: its owner drops the choice, also without a ChatGPT login: ' || v::text);
	perform pg_temp.base_assert((pg_temp.crr_automation(v_pulse)).claude_binding_id = v_before.claude_binding_id
		and (pg_temp.crr_automation(v_pulse)).claude_model is null and (pg_temp.crr_automation(v_pulse)).claude_effort is null, '12: and the same login pays');
	v_run := pg_temp.fe_run(v_pulse);
	perform pg_temp.base_assert(pg_temp.cwf_on_claude(v_run, 'claude-opus-5-6', 'low'), '12: it follows Default models from the next run');
	perform pg_temp.cwf_end(v_run);

	update public.qorpera_surface_automations set claude_model = 'claude-fable-5-2', claude_effort = 'xhigh' where id = v_pulse;
	perform pg_temp.cwf_use(pg_temp.cwf_two());
	perform pg_temp.cis_member(v_owner, v_set);
	perform pg_temp.base_assert((pg_temp.crr_automation(v_pulse)).claude_binding_id = v_before.claude_binding_id
		and (pg_temp.crr_automation(v_pulse)).claude_effort is null, '12: also when another login is In use by now');
end $$;
rollback to savepoint fe_ready;

-- WHY: the migration clears once, on the rows of its day, so its statement stands here again.
do $$
declare v_pulse uuid := pg_temp.cis('pulse')::uuid; v_talked boolean; v_effort text;
begin
	perform pg_temp.fe_effort('medium');
	perform pg_temp.cwf_end(pg_temp.fe_run(v_pulse));
	foreach v_talked in array array[false, true] loop
		update public.qorpera_surface_automations set claude_model = 'claude-opus-5-6', claude_effort = 'medium' where id = v_pulse;
		if v_talked then perform pg_temp.cwf_end(pg_temp.fe_talk('claude-opus-5-6', 'medium')); end if;
		update public.qorpera_surface_automations as automation set claude_model = null, claude_effort = null
		where (automation.claude_model is not null or automation.claude_effort is not null)
			and exists (select 1 from public.qorpera_execution_runs as run where run.profile_id = automation.profile_id
				and run.requested_by_user_id = automation.owner_user_id and run.source_kind = 'wake'
				and public.qorpera_claude_model_now(run.model_id) = automation.claude_model
				and run.claude_effort is not distinct from automation.claude_effort)
			and not exists (select 1 from public.qorpera_execution_runs as run where run.profile_id = automation.profile_id
				and run.requested_by_user_id = automation.owner_user_id and run.source_kind in ('session_turn', 'room_delivery')
				and public.qorpera_claude_model_now(run.model_id) = automation.claude_model
				and run.claude_effort is not distinct from automation.claude_effort);
		v_effort := (pg_temp.crr_automation(v_pulse)).claude_effort;
		perform pg_temp.base_assert((v_effort is not null) = v_talked, '9: what only a check-in can have written goes, what a chat may have written stays');
	end loop;
end $$;
rollback to savepoint fe_ready;

do $$
declare v_claude boolean; v_id uuid; v_run jsonb; v jsonb;
begin
	perform pg_temp.cwf_end(pg_temp.fe_run(pg_temp.cis('pulse')::uuid));
	foreach v_claude in array array[true, false] loop
		perform pg_temp.fe_effort('high');
		if not v_claude then perform pg_temp.crt_conversation(pg_temp.clp_owner(), 'gpt-6.2-sol'); end if;
		v_id := pg_temp.crt_new(pg_temp.crt_member(pg_temp.clp_owner()), 'effort-' || v_claude, '{"effort":"low"}');
		perform pg_temp.base_assert((pg_temp.crt_login(v_id) is not null) = v_claude, '5: a routine file of its owner''s');
		perform pg_temp.base_claims('service_role');
		v := public.qorpera_enqueue_routine_wake(v_id, (pg_temp.crt_row(v_id)).current_version, extensions.gen_random_uuid(), 'fe',
			(select due.trigger_id from public.qorpera_cloud_routine_schedule_cursors as due where due.routine_id = v_id limit 1),
			clock_timestamp() - interval '1 minute', null, clock_timestamp() + interval '1 hour', '{}');
		v_run := pg_temp.cwf_go((select wake from public.qorpera_wake_occurrences as wake where wake.routine_id = v_id limit 1));
		perform pg_temp.base_assert(coalesce((pg_temp.cwf_run(v_run)).claude_effort, (pg_temp.cwf_run(v_run)).reasoning_effort) = 'low',
			'5: runs at the effort in its file: ' || to_jsonb(pg_temp.cwf_run(v_run))::text);
		perform pg_temp.cwf_end(v_run);
	end loop;
end $$;
rollback;
