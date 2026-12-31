-- @fixture 1432_outbound_phone_calls.test.sql until "savepoint calls_begin;"

create function pg_temp.pc_key(p_value text) returns void language plpgsql as $$
begin
	delete from vault.decrypted_secrets where name = 'qorpera_phone_call_dispatch_key';
	if p_value is not null then insert into vault.decrypted_secrets values ('qorpera_phone_call_dispatch_key', p_value); end if;
end $$;
create function pg_temp.pc_queued(p_key text, p_age interval, p_attempts integer default 0, p_lease interval default null, p_said text default null) returns uuid language sql as $$
	insert into public.qorpera_phone_calls(profile_id, session_id, call_idempotency_key, agent_name, requested_by_user_id, to_e164, to_display, purpose, instructions,
		created_at, attempt_count, lease_id, lease_expires_at, failure_message)
	values ('14320000-0000-4000-8000-000000000101', '14320000-0000-4000-8000-000000000301', p_key, 'Co-Founder', pg_temp.pc_user('a'), '+14155550199', '+1 (415) 555-0199',
		'Order', 'Ask', clock_timestamp() - p_age, p_attempts, case when p_lease is not null then extensions.gen_random_uuid() end, clock_timestamp() + p_lease, p_said)
	returning call_id
$$;
create function pg_temp.pc_state(p_id uuid) returns text language sql as $$
	select concat_ws(' ', status, outcome, end_reason, failure_message) from public.qorpera_phone_calls where call_id = p_id
$$;

do $$
declare
	v_binding jsonb := current_setting('qorpera_test.base_binding')::jsonb;
	v_sql text;
	v_state text;
	v_message text;
	v_role text;
begin
	foreach v_role in array array['anon', 'authenticated', 'qorpera_phone_bridge', 'qorpera_secret_broker'] loop
		perform pg_temp.pc_assert(not has_function_privilege(v_role, 'public.qorpera_phone_call_tools(jsonb)', 'execute')
			and not has_function_privilege(v_role, 'public.qorpera_platform_has_key(text)', 'execute')
			and not has_function_privilege(v_role, 'public.qorpera_check_phone_call_terms(jsonb,uuid,text)', 'execute')
			and not has_function_privilege(v_role, 'public.qorpera_end_untaken_phone_calls()', 'execute'), v_role || ' runs none of them');
	end loop;
	perform pg_temp.base_claims('service_role');
	perform pg_temp.pc_key(null);
	perform pg_temp.pc_assert(public.qorpera_phone_call_tools(v_binding) @> '{"place":false,"read":false}', 'without what places a call, neither tool is offered');
	perform pg_temp.pc_key('  ');
	perform pg_temp.pc_assert(public.qorpera_phone_call_tools(v_binding) @> '{"place":false,"read":false}', 'nor with an empty one');
	foreach v_sql in array array[format('select public.qorpera_check_phone_call_terms(%L)', v_binding),
		format('select public.qorpera_place_phone_call(%L, ''untaken-1'', null, ''{}'')', v_binding)] loop
		begin
			execute v_sql;
			raise exception 'outbound phone calls: not refused: %', v_sql;
		exception when feature_not_supported then
			get stacked diagnostics v_message = message_text;
			perform pg_temp.pc_assert(v_message = 'Phone calls cannot be placed here yet', 'it says so: ' || v_message);
		end;
	end loop;
	perform pg_temp.pc_assert(not exists (select 1 from public.qorpera_phone_calls), 'and no call is left behind');
	perform pg_temp.pc_key('made-up');
	perform pg_temp.pc_assert(public.qorpera_phone_call_tools(v_binding) @> '{"place":true,"read":true}', 'with it, both are');
	perform pg_temp.pc_assert(public.qorpera_check_phone_call_terms(v_binding) ? 'termsAccepted', 'and the terms are asked for as before');

	insert into public.qorpera_phone_calls(call_id, profile_id, session_id, call_idempotency_key, agent_name, to_e164, to_display, purpose, instructions, status)
	select '14320000-0000-4000-8000-000000000701', run.profile_id, run.session_id, 'placed-1', 'Co-Founder', '+14155550199', '+1 (415) 555-0199', 'Order', 'Ask', 'dialing'
	from public.qorpera_execution_runs as run where run.id = (v_binding ->> 'runId')::uuid;
	perform pg_temp.pc_key(null);
	perform pg_temp.pc_assert(public.qorpera_phone_call_tools(v_binding) @> '{"place":false,"read":true}', 'a company that has a call can read it, whatever is there now');
	perform pg_temp.pc_assert(public.qorpera_check_phone_call_terms(v_binding, null, 'placed-1') ? 'termsAccepted'
		and public.qorpera_place_phone_call(v_binding, 'placed-1', null, '{}') #>> '{call,callId}' = '14320000-0000-4000-8000-000000000701',
		'and asking again for a call that was placed gives that call');
	begin
		perform public.qorpera_check_phone_call_terms(v_binding, null, 'placed-2');
		raise exception 'outbound phone calls: not refused: another key';
	exception when feature_not_supported then null; end;
	delete from public.qorpera_phone_calls;
end $$;

do $$
declare
	v_old uuid := pg_temp.pc_queued('old', '11 minutes');
	v_tried uuid := pg_temp.pc_queued('tried', '11 minutes', 1, null, 'The provider said no');
	v_held uuid := pg_temp.pc_queued('held', '11 minutes', 1, '1 minute');
	v_new uuid := pg_temp.pc_queued('new', '9 minutes');
	v_claimed jsonb;
begin
	v_claimed := pg_temp.pc_call('bridge', format('public.qorpera_claim_queued_phone_calls(10, %L::uuid)', extensions.gen_random_uuid()));
	perform pg_temp.pc_assert(jsonb_array_length(v_claimed) = 1 and v_claimed #>> '{0,callId}' = v_new::text, 'an old call is never dialled: ' || v_claimed::text);
	perform pg_temp.pc_assert(pg_temp.pc_state(v_old) = 'ended failed failed The call could not be placed within ten minutes, so nobody was called', pg_temp.pc_state(v_old));
	perform pg_temp.pc_assert(pg_temp.pc_state(v_tried) = 'ended failed failed The provider said no', 'a reason that is there is kept');
	perform pg_temp.pc_assert(pg_temp.pc_state(v_held) = 'queued', 'one that is being placed is left alone');
	update public.qorpera_phone_calls set lease_expires_at = clock_timestamp() - interval '1 second' where call_id = v_held;
	perform pg_temp.pc_assert(public.qorpera_end_untaken_phone_calls() = 1 and pg_temp.pc_state(v_held) = 'ended failed failed The call could not be placed within ten minutes',
		'and ended once it is not, without saying that nobody was called: ' || pg_temp.pc_state(v_held));
	perform pg_temp.pc_assert(public.qorpera_end_untaken_phone_calls() = 0, 'once');
end $$;
do $$
declare v_read constant text := 'public.qorpera_company_good_will(''14320000-0000-4000-8000-000000000101'')'; v_open boolean;
begin
	delete from vault.decrypted_secrets;
	foreach v_open in array array[false, true] loop
		if v_open then insert into vault.decrypted_secrets values ('qorpera_computer_billing_key', 'made-up'); end if;
		perform pg_temp.pc_assert(pg_temp.pc_call('a', v_read) @> jsonb_build_object('canAddCard', true, 'cardsOpen', v_open), 'a founder is told whether cards can be added');
		perform pg_temp.pc_assert(pg_temp.pc_call('b', v_read) @> jsonb_build_object('canAddCard', false, 'cardsOpen', v_open), 'who may add one is a question of its own');
	end loop;
end $$;
rollback;
