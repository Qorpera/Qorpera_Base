-- @fixture 1459_claude_login_opens_for_the_run_it_pays.test.sql until "create function pg_temp.clv_open("

create function pg_temp.cle_usage(p_binding jsonb, p_changes jsonb default '{}'::jsonb) returns text language plpgsql as $$
begin
	return public.qorpera_record_claude_run_usage(p_binding, jsonb_build_object('observedAt',
		to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
		'windows', jsonb_build_array(jsonb_build_object('id', 'seven_day', 'label', 'Weekly', 'usedPercent', 41))) || p_changes)
		->> 'recorded';
exception when others then return sqlstate;
end $$;

do $$
declare v_binding jsonb := pg_temp.clv_binding() || (select jsonb_build_object('provider', 'anthropic', 'nativeHarness', 'claude-code',
		'model', run.model_id) from public.qorpera_execution_runs as run where run.id = (pg_temp.clv_binding() ->> 'runId')::uuid);
	v_plain jsonb := pg_temp.clv_binding('clp_plain') || (select jsonb_build_object('provider', 'openai', 'nativeHarness', 'codex-cli',
		'model', run.model_id) from public.qorpera_execution_runs as run where run.id = (pg_temp.clv_binding('clp_plain') ->> 'runId')::uuid);
	v_run public.qorpera_execution_runs; v_child public.qorpera_execution_runs; v_context jsonb; v_signal jsonb; v_reset timestamptz;
	v_one constant uuid := '14580000-0000-4000-8000-0000000000c1'; v_two constant uuid := '14580000-0000-4000-8000-0000000000c2';
	v_carol constant uuid := '92400000-0000-4000-8000-000000000032';
begin
	perform pg_temp.base_claims('service_role');
	select * into v_run from public.qorpera_execution_runs where id = (v_binding ->> 'runId')::uuid;
	v_context := public.qorpera_describe_company_run_context(v_binding);
	perform pg_temp.base_assert(v_context -> 'claude' = '{"model": "claude-opus-5-5", "effort": "high"}'::jsonb
		and v_run.model_id = v_run.claude_model, '1: the run carries the pick it is paid for: ' || coalesce(v_context ->> 'claude', 'none'));
	perform pg_temp.base_assert(not v_context ? 'gemini'
		and not public.qorpera_describe_company_run_context(v_plain) ? 'claude', '1: a run ChatGPT pays for carries none');

	perform pg_temp.base_assert(pg_temp.cle_usage(v_binding) = 'true', '2: the run''s reading is kept');
	perform pg_temp.base_assert((select usage #>> '{windows,0,usedPercent}' from public.qorpera_claude_logins where id = v_one) = '41'
		and (select usage from public.qorpera_claude_logins where id = v_two) is null, '2: on the login that pays');
	perform pg_temp.base_assert(pg_temp.cle_usage(v_plain) = '42501', '2: never from a run ChatGPT pays for');
	perform pg_temp.base_assert(pg_temp.cle_usage(v_plain || jsonb_build_object('credentialCapsuleId',
		v_binding ->> 'credentialCapsuleId')) = '42501', '2: nor from one that names the Claude login');
	perform pg_temp.base_assert(pg_temp.cle_usage(v_binding, '{"windows": []}') = '22023'
		and pg_temp.cle_usage(v_binding, '{"observedAt": "2099-01-01T00:00:00Z"}') = '22023', '2: nor an invalid reading');
	perform pg_temp.base_claims('authenticated', pg_temp.clp_owner());
	perform pg_temp.base_assert(pg_temp.cle_usage(v_binding) = '42501', '2: nor from a member');
	perform pg_temp.base_claims('service_role');

	perform pg_temp.c4_end_job((v_plain ->> 'runId')::uuid, 'cancelled');
	perform public.qorpera_folder_send_coworker_message(v_binding, v_carol, 'cle-note', 'Please read the note.', true);
	perform pg_temp.base_materialize();
	v_child := pg_temp.clp_run((pg_temp.clp_newest(v_carol)).id);
	perform pg_temp.base_assert(v_child.claude_model = v_run.claude_model and v_child.claude_effort = 'high',
		'3: work that follows from it keeps model and effort: ' || coalesce(to_jsonb(v_child)::text, 'no run'));

	begin
		perform pg_temp.c4_end_job(v_child.id, 'cancelled');
		update public.qorpera_home_settings set enabled = false where singleton;
		perform pg_temp.base_assert(not public.qorpera_member_may_pick_claude(pg_temp.clp_company(), pg_temp.clp_owner()),
			'3: without agent machines the member may not pick a Claude Code worker');
		perform public.qorpera_folder_send_coworker_message(v_binding, v_carol, 'cle-homeless', 'Please read this one too.', true);
		perform pg_temp.base_materialize();
		v_child := pg_temp.clp_run((pg_temp.clp_newest(v_carol)).id);
		perform pg_temp.base_assert(v_child.claude_model = v_child.model_id and v_child.claude_effort = 'high',
			'3: a run a Claude login pays for has its choice all the same: ' || coalesce(to_jsonb(v_child)::text, 'no run'));
		raise exception 'cle-undo';
	exception when raise_exception then if sqlerrm <> 'cle-undo' then raise; end if;
	end;

	v_reset := date_trunc('second', clock_timestamp() + interval '3 hours');
	v_signal := public.qorpera_record_provider_usage_signal(v_binding, 'usage_limit', v_reset);
	perform pg_temp.base_assert((v_signal ->> 'resetsAt')::timestamptz = v_reset, '4: the limit names its reset');
	perform pg_temp.base_assert(public.qorpera_native_account_remaining((v_signal ->> 'providerConnectionId')::uuid,
		(v_signal ->> 'providerConnectionVersion')::bigint) = 0, '4: the login has no room until then');
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_member_notifications
		where kind = 'provider_usage_limit' and user_id = pg_temp.clp_owner()
			and subject ->> 'connectionId' = v_signal ->> 'providerConnectionId'), '4: its member is told');
end $$;

rollback;
