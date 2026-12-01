begin;

insert into auth.users (id, email, email_confirmed_at, last_sign_in_at, raw_user_meta_data)
values
	('14320000-0000-4000-8000-00000000000a', 'phone-ann@example.test', statement_timestamp(), null, '{"display_name":"Ann"}'),
	('14320000-0000-4000-8000-00000000000b', 'phone-bo@example.test', statement_timestamp(), null, '{"display_name":"Bo"}'),
	('14320000-0000-4000-8000-00000000000c', 'phone-cy@example.test', statement_timestamp(), null, '{"display_name":"Cy"}'),
	('14320000-0000-4000-8000-00000000000d', 'phone-dan@example.test', statement_timestamp(), null, '{"display_name":"Dan"}');

insert into public.qorpera_profiles (id, name, created_by_user_id)
values
	('14320000-0000-4000-8000-000000000101', 'Phone Co', '14320000-0000-4000-8000-00000000000a'),
	('14320000-0000-4000-8000-000000000102', 'Other Co', '14320000-0000-4000-8000-00000000000d');

insert into public.qorpera_profile_members (profile_id, user_id, email, display_name, role, joined_at)
values
	('14320000-0000-4000-8000-000000000101', '14320000-0000-4000-8000-00000000000a', 'phone-ann@example.test', 'Ann', 'owner', statement_timestamp() - interval '3 days'),
	('14320000-0000-4000-8000-000000000101', '14320000-0000-4000-8000-00000000000b', 'phone-bo@example.test', 'Bo', 'contributor', statement_timestamp() - interval '2 days'),
	('14320000-0000-4000-8000-000000000101', '14320000-0000-4000-8000-00000000000c', 'phone-cy@example.test', 'Cy', 'viewer', statement_timestamp() - interval '1 day'),
	('14320000-0000-4000-8000-000000000102', '14320000-0000-4000-8000-00000000000d', 'phone-dan@example.test', 'Dan', 'owner', statement_timestamp() - interval '3 days');

insert into public.qorpera_company_environments (id, profile_id, name, contract_version, created_by_user_id)
values
	('14320000-0000-4000-8000-000000000201', '14320000-0000-4000-8000-000000000101', 'Main', 1, '14320000-0000-4000-8000-00000000000a');

insert into public.qorpera_shared_sessions (id, profile_id, environment_id, title, status, created_by_user_id, audience_kind, audience_user_id)
values
	('14320000-0000-4000-8000-000000000301', '14320000-0000-4000-8000-000000000101', '14320000-0000-4000-8000-000000000201', 'Ops thread', 'open', '14320000-0000-4000-8000-00000000000a', 'company', null),
	('14320000-0000-4000-8000-000000000302', '14320000-0000-4000-8000-000000000101', '14320000-0000-4000-8000-000000000201', 'Private thread', 'open', '14320000-0000-4000-8000-00000000000a', 'member_private', '14320000-0000-4000-8000-00000000000a');

create function pg_temp.pc_assert(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
	if p_ok is not true then
		raise exception 'outbound phone calls: %', p_what;
	end if;
end $$;

create function pg_temp.pc_user(p_who text) returns uuid language sql immutable as $$
	select ('14320000-0000-4000-8000-00000000000' || p_who)::uuid
$$;

create function pg_temp.pc_sign_in(p_who text) returns void language plpgsql as $$
begin
	if p_who is null then
		perform set_config('request.jwt.claims', '{"role":"anon"}', true);
		set local role anon;
	elsif p_who = 'bridge' then
		perform set_config('request.jwt.claims', '{"role":"qorpera_phone_bridge"}', true);
		set local role qorpera_phone_bridge;
	else
		perform set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', pg_temp.pc_user(p_who))::text, true);
		set local role authenticated;
	end if;
end $$;

create function pg_temp.pc_call(p_who text, p_sql text) returns jsonb language plpgsql as $$
declare
	v_out jsonb;
begin
	perform pg_temp.pc_sign_in(p_who);
	execute 'select to_jsonb(' || p_sql || ')' into v_out;
	reset role;
	perform set_config('request.jwt.claims', '', true);
	return v_out;
end $$;

create function pg_temp.pc_refused(p_who text, p_sql text, p_state text, p_what text) returns void language plpgsql as $$
declare
	v_state text;
	v_msg text;
begin
	begin
		perform pg_temp.pc_sign_in(p_who);
		execute p_sql;
	exception when others then
		get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
		reset role;
		perform set_config('request.jwt.claims', '', true);
		if p_state is null or v_state = p_state then
			return;
		end if;
		raise exception 'outbound phone calls: % refused with % %, expected %', p_what, v_state, v_msg, p_state;
	end;
	reset role;
	perform set_config('request.jwt.claims', '', true);
	raise exception 'outbound phone calls: not refused: %', p_what;
end $$;

do $$
declare
	v_settings jsonb;
	v_call_id uuid := '14320000-0000-4000-8000-000000000401';
	v_private_call_id uuid := '14320000-0000-4000-8000-000000000402';
	v_lease_id uuid := '14320000-0000-4000-8000-000000000501';
	v_claimed jsonb;
	v_verified jsonb;
	v_question jsonb;
	v_question_id uuid;
	v_context jsonb;
	v_context_id uuid;
	v_res jsonb;
	v_list jsonb;
	v_controls jsonb;
	v_token_hash text := repeat('a', 64);
begin
	perform pg_temp.pc_assert(
		(select count(*) from public.qorpera_native_host_calls where name in (
			'qorpera_check_phone_call_terms',
			'qorpera_record_phone_call_terms_acceptance',
			'qorpera_place_phone_call',
			'qorpera_get_phone_call'
		)) = 4,
		'all 4 runtime phone RPCs registered in qorpera_native_host_calls'
	);

	perform pg_temp.pc_assert(
		strpos(pg_get_functiondef('public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure), '''place_phone_call''') > 0
			and strpos(pg_get_functiondef('public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure), '''read_phone_call''') > 0,
		'observation vocabulary includes place_phone_call and read_phone_call'
	);

	perform pg_temp.pc_assert(
		exists (select 1 from storage.buckets where id = 'qorpera-phone-recordings' and public = false),
		'private qorpera-phone-recordings bucket exists'
	);

	v_settings := pg_temp.pc_call('a', 'public.qorpera_get_member_phone_settings()');
	perform pg_temp.pc_assert(v_settings ->> 'phoneNumber' is null, 'initial phoneNumber is null');
	perform pg_temp.pc_assert((v_settings ->> 'termsCurrent')::boolean = false, 'initial termsCurrent is false');

	perform pg_temp.pc_refused('a', 'select public.qorpera_set_member_phone_number(''4512345678'')', '22023', 'non-E.164 phone rejected');

	v_settings := pg_temp.pc_call('a', 'public.qorpera_set_member_phone_number(''+4512345678'')');
	perform pg_temp.pc_assert(v_settings ->> 'phoneNumber' = '+4512345678', 'E.164 phone saved');

	v_settings := pg_temp.pc_call('a', 'public.qorpera_accept_phone_call_terms(''2026-12-01'')');
	perform pg_temp.pc_assert((v_settings ->> 'termsCurrent')::boolean = true, 'terms acceptance recorded');

	insert into public.qorpera_phone_calls (
		call_id, profile_id, session_id, call_idempotency_key, agent_name, requested_by_user_id,
		callee_kind, callee_name, to_e164, to_display, purpose, instructions,
		voice_provider, status, transfer_available, transfer_to_e164, transfer_to_display, transfer_target_name
	) values
		(
			v_call_id, '14320000-0000-4000-8000-000000000101', '14320000-0000-4000-8000-000000000301',
			'call-key-1', 'Co-Founder', pg_temp.pc_user('a'),
			'business', 'Acme Bakery', '+14155550199', '+1 (415) 555-0199', 'Confirm catering order', 'Ask for pickup time',
			'xai', 'queued', true, '+4512345678', '+45 12 34 56 78', 'Ann'
		),
		(
			v_private_call_id, '14320000-0000-4000-8000-000000000101', '14320000-0000-4000-8000-000000000302',
			'call-key-2', 'Co-Founder', pg_temp.pc_user('a'),
			'person', 'Private Contact', '+4511223344', '+45 11 22 33 44', 'Private check-in', 'Say hello',
			'openai', 'queued', true, '+4512345678', '+45 12 34 56 78', 'Ann'
		);

	v_claimed := pg_temp.pc_call('bridge', format('public.qorpera_claim_queued_phone_calls(10, %L::uuid)', v_lease_id));
	perform pg_temp.pc_assert(jsonb_array_length(v_claimed) = 2, 'bridge claimed 2 queued calls');

	v_res := pg_temp.pc_call('bridge', format('public.qorpera_phone_call_mark_dialing(%L::uuid, %L::uuid, ''CA1234567890'', %L)', v_call_id, v_lease_id, v_token_hash));
	perform pg_temp.pc_assert((v_res ->> 'updated')::boolean = true, 'bridge marked call dialing');

	v_verified := pg_temp.pc_call('bridge', format('public.qorpera_phone_call_verify_stream_token(%L::uuid, %L)', v_call_id, v_token_hash));
	perform pg_temp.pc_assert(v_verified ->> 'providerCallSid' = 'CA1234567890', 'stream token verified');
	perform pg_temp.pc_assert(
		pg_temp.pc_call('bridge', format('public.qorpera_phone_call_verify_stream_token(%L::uuid, %L)', v_call_id, repeat('b', 64))) is null,
		'wrong stream token rejected'
	);

	perform pg_temp.pc_call('bridge', format('public.qorpera_phone_call_update_status(%L::uuid, ''in_progress'', null, null, ''conv_abc123'', null, null, null, null)', v_call_id));
	perform pg_temp.pc_call('bridge', format('public.qorpera_phone_call_append_event(%L::uuid, ''speech'', ''callee'', null, ''Acme Bakery, how can I help?'', null, null, null, null, 1700000003000)', v_call_id));
	perform pg_temp.pc_call('bridge', format('public.qorpera_phone_call_append_event(%L::uuid, ''action'', null, ''pressed'', null, ''2'', null, null, null, 1700000004000)', v_call_id));

	v_question := pg_temp.pc_call('bridge', format('public.qorpera_phone_call_ask_question(%L::uuid, ''Acme Bakery'', ''What is the order number?'', null, null, 45)', v_call_id));
	v_question_id := (v_question ->> 'questionId')::uuid;
	perform pg_temp.pc_assert(v_question_id is not null, 'bridge created live question');

	perform pg_temp.pc_refused('c', format('select public.qorpera_answer_phone_call_question(%L::uuid, ''send'', ''4281'')', v_question_id), '42501', 'viewer cannot answer live question');
	perform pg_temp.pc_refused('d', format('select public.qorpera_answer_phone_call_question(%L::uuid, ''send'', ''4281'')', v_question_id), '42501', 'outsider cannot answer live question');

	v_res := pg_temp.pc_call('b', format('public.qorpera_answer_phone_call_question(%L::uuid, ''send'', ''Order 4281'')', v_question_id));
	perform pg_temp.pc_assert((v_res ->> 'accepted')::boolean = true and v_res ->> 'state' = 'sent', 'contributor answered live question');
	v_res := pg_temp.pc_call('bridge', format('public.qorpera_phone_call_poll_question(%L::uuid)', v_question_id));
	perform pg_temp.pc_assert(v_res ->> 'state' = 'sent' and v_res ->> 'answer' = 'Order 4281', 'bridge polled answered live question');

	v_context := pg_temp.pc_call('bridge', format('public.qorpera_phone_call_request_context(%L::uuid, ''Billing zip is 2100'', 60)', v_call_id));
	v_context_id := (v_context ->> 'requestId')::uuid;
	v_res := pg_temp.pc_call('a', format('public.qorpera_resolve_phone_call_context(%L::uuid, ''approved'', ''Billing zip is 2100 Copenhagen'')', v_context_id));
	perform pg_temp.pc_assert((v_res ->> 'accepted')::boolean = true and v_res ->> 'status' = 'approved', 'owner approved edited context');
	v_res := pg_temp.pc_call('bridge', format('public.qorpera_phone_call_poll_context(%L::uuid)', v_context_id));
	perform pg_temp.pc_assert(v_res ->> 'context' = 'Billing zip is 2100 Copenhagen', 'bridge received edited context');

	perform pg_temp.pc_refused('b', format('select public.qorpera_control_phone_call(%L::uuid, ''transfer'', null)', v_call_id), '22023', 'transfer without phone number requires number or falls back to call transfer number');
	v_res := pg_temp.pc_call('a', format('public.qorpera_control_phone_call(%L::uuid, ''transfer'', null)', v_call_id));
	perform pg_temp.pc_assert((v_res ->> 'accepted')::boolean = true and v_res #>> '{call,transfer,state}' = 'ringing', 'owner triggered transfer');

	v_controls := pg_temp.pc_call('bridge', 'public.qorpera_claim_phone_call_controls(10)');
	perform pg_temp.pc_assert(jsonb_array_length(v_controls) = 0, 'dispatch does not claim controls on in_progress calls');

	v_res := pg_temp.pc_call('bridge', format('public.qorpera_phone_call_poll_control(%L::uuid)', v_call_id));
	perform pg_temp.pc_assert(v_res ->> 'control' = 'transfer', 'bridge polled in_progress transfer control');

	perform pg_temp.pc_call('bridge', format('public.qorpera_phone_call_update_transfer(%L::uuid, ''answered'', ''Ann'')', v_call_id));
	perform pg_temp.pc_call('bridge', format('public.qorpera_phone_call_update_transfer(%L::uuid, ''answered'', ''Ann'')', v_call_id));
	perform pg_temp.pc_call('bridge', format('public.qorpera_phone_call_update_status(%L::uuid, ''ended'', ''answered'', ''handed_off'', null, 42000, ''Transferred to Ann'', null, null)', v_call_id));
	v_res := pg_temp.pc_call('bridge', format('public.qorpera_phone_call_update_status(%L::uuid, ''ended'', ''answered'', ''completed'', null, 43000, null, null, null)', v_call_id));
	perform pg_temp.pc_assert(v_res ->> 'endReason' = 'handed_off', 'completed replay after handed_off preserves handed_off');
	perform pg_temp.pc_call('bridge', format(
		'public.qorpera_phone_call_update_recording(%L::uuid, ''ready'', ''RE123'', ''14320000-0000-4000-8000-000000000101/%s.wav'', ''audio/wav'', ''[0.2,0.8,0.5]''::jsonb, null)',
		v_call_id, v_call_id
	));

	v_list := pg_temp.pc_call('c', 'public.qorpera_list_session_phone_calls(''14320000-0000-4000-8000-000000000301''::uuid)');
	perform pg_temp.pc_assert(jsonb_array_length(v_list) = 1, 'viewer reads company session phone calls');
	perform pg_temp.pc_assert(v_list #>> '{0,recording,status}' = 'ready', 'recording status exposed');
	perform pg_temp.pc_assert(jsonb_array_length(v_list #> '{0,transcript}') = 6, 'all 6 transcript/action events ordered without duplicate transfer row');

	perform pg_temp.pc_refused('b', 'select public.qorpera_list_session_phone_calls(''14320000-0000-4000-8000-000000000302''::uuid)', '42501', 'private session calls isolated from other members');
	perform pg_temp.pc_refused('d', 'select public.qorpera_list_session_phone_calls(''14320000-0000-4000-8000-000000000301''::uuid)', '42501', 'company session calls isolated from other companies');

	perform pg_temp.pc_assert(
		(pg_temp.pc_call('c', format('public.qorpera_can_read_phone_recording(''14320000-0000-4000-8000-000000000101/%s.wav'')', v_call_id)))::text = 'true',
		'company member can read phone recording'
	);
	perform pg_temp.pc_assert(
		(pg_temp.pc_call('d', format('public.qorpera_can_read_phone_recording(''14320000-0000-4000-8000-000000000101/%s.wav'')', v_call_id)))::text = 'false',
		'outsider cannot read phone recording'
	);

	v_res := pg_temp.pc_call('a', format('public.qorpera_control_phone_call(%L::uuid, ''retry_recording'', null)', v_call_id));
	perform pg_temp.pc_assert((v_res ->> 'accepted')::boolean = true and v_res #>> '{call,recording,status}' = 'processing', 'retry_recording resets status to processing');
	v_controls := pg_temp.pc_call('bridge', 'public.qorpera_claim_phone_call_controls(10)');
	perform pg_temp.pc_assert(jsonb_array_length(v_controls) = 1 and v_controls #>> '{0,control}' = 'retry_recording', 'dispatch claims retry_recording control');

	perform pg_temp.pc_call('bridge', format('public.qorpera_phone_call_mark_dialing(%L::uuid, %L::uuid, ''CA_PRIV'', %L)', v_private_call_id, v_lease_id, v_token_hash));
	v_res := pg_temp.pc_call('a', format('public.qorpera_control_phone_call(%L::uuid, ''hang_up'', null)', v_private_call_id));
	v_controls := pg_temp.pc_call('bridge', 'public.qorpera_claim_phone_call_controls(10)');
	perform pg_temp.pc_assert(jsonb_array_length(v_controls) = 1 and v_controls #>> '{0,control}' = 'hang_up', 'dispatch claims dialing hang_up control');
	v_res := pg_temp.pc_call('bridge', format('public.qorpera_requeue_phone_call_control(%L::uuid, ''hang_up'', null, null)', v_private_call_id));
	perform pg_temp.pc_assert((v_res ->> 'requeued')::boolean = true, 'failed dialing hang_up requeued');
	perform pg_temp.pc_assert(
		(select pending_control_not_before > clock_timestamp() from public.qorpera_phone_calls where call_id = v_private_call_id),
		'requeued hang_up sets backoff not_before'
	);
	v_controls := pg_temp.pc_call('bridge', 'public.qorpera_claim_phone_call_controls(10)');
	perform pg_temp.pc_assert(jsonb_array_length(v_controls) = 0, 'claim respects requeued control backoff');
	update public.qorpera_phone_calls set pending_control_not_before = clock_timestamp() - interval '1 second' where call_id = v_private_call_id;
	v_controls := pg_temp.pc_call('bridge', 'public.qorpera_claim_phone_call_controls(10)');
	perform pg_temp.pc_assert(jsonb_array_length(v_controls) = 1 and v_controls #>> '{0,control}' = 'hang_up', 'requeued hang_up claimed after backoff (attempt 2)');
	v_res := pg_temp.pc_call('bridge', format('public.qorpera_requeue_phone_call_control(%L::uuid, ''hang_up'', null, null)', v_private_call_id));
	perform pg_temp.pc_assert((v_res ->> 'requeued')::boolean = true, 'attempt 2 hang_up requeued');
	update public.qorpera_phone_calls set pending_control_not_before = clock_timestamp() - interval '1 second' where call_id = v_private_call_id;
	v_controls := pg_temp.pc_call('bridge', 'public.qorpera_claim_phone_call_controls(10)');
	perform pg_temp.pc_assert(jsonb_array_length(v_controls) = 1 and v_controls #>> '{0,control}' = 'hang_up', 'requeued hang_up claimed after backoff (attempt 3)');
	v_res := pg_temp.pc_call('bridge', format('public.qorpera_requeue_phone_call_control(%L::uuid, ''hang_up'', null, null)', v_private_call_id));
	perform pg_temp.pc_assert(
		(v_res ->> 'requeued')::boolean = false and (v_res ->> 'ended')::boolean = true,
		'hang_up requeue caps at 3 attempts and ends call'
	);
	perform pg_temp.pc_assert(
		(select status = 'ended' and end_reason = 'user_hangup' from public.qorpera_phone_calls where call_id = v_private_call_id),
		'capped hang_up finalized call locally'
	);

	insert into public.qorpera_phone_calls (
		call_id, profile_id, session_id, call_idempotency_key, agent_name, requested_by_user_id,
		callee_kind, callee_name, to_e164, to_display, purpose, instructions,
		voice_provider, status, attempt_count, lease_expires_at
	) values (
		'14320000-0000-4000-8000-000000000403', '14320000-0000-4000-8000-000000000101', '14320000-0000-4000-8000-000000000301',
		'call-key-exhausted', 'Co-Founder', pg_temp.pc_user('a'),
		'business', 'Exhausted Co', '+14155550198', '+1 (415) 555-0198', 'Retry cap test', 'Test',
		'xai', 'queued', 3, clock_timestamp() - interval '1 minute'
	);
	v_claimed := pg_temp.pc_call('bridge', format('public.qorpera_claim_queued_phone_calls(10, %L::uuid)', v_lease_id));
	perform pg_temp.pc_assert(jsonb_array_length(v_claimed) = 0, 'claim refuses queued rows at attempt_count >= 3');
	perform pg_temp.pc_assert(
		(select status = 'ended' and end_reason = 'failed' from public.qorpera_phone_calls where call_id = '14320000-0000-4000-8000-000000000403'),
		'exhausted expired queued row finalized as ended/failed'
	);
end $$;

rollback;
