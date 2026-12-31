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
