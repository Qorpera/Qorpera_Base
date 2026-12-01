set local lock_timeout = '3s';

do $$
begin
	if not exists (select 1 from pg_roles where rolname = 'qorpera_phone_bridge') then
		create role qorpera_phone_bridge nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
	end if;
	if exists (
		select 1 from pg_roles
		where rolname = 'qorpera_phone_bridge'
			and (rolinherit or rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls)
	) then
		raise exception 'qorpera_phone_bridge role has unsafe attributes';
	end if;
end $$;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
	'qorpera-phone-recordings',
	'qorpera-phone-recordings',
	false,
	104857600,
	array['audio/wav', 'audio/mpeg', 'audio/ogg', 'audio/webm']
)
on conflict (id) do update
set public = false,
	file_size_limit = excluded.file_size_limit,
	allowed_mime_types = excluded.allowed_mime_types;

create table public.qorpera_member_phone_settings (
	user_id uuid primary key references auth.users(id) on delete cascade,
	phone_number text check (phone_number is null or phone_number ~ '^\+[1-9][0-9]{6,14}$'),
	terms_accepted_at timestamptz,
	terms_version text check (terms_version is null or char_length(terms_version) between 1 and 64),
	updated_at timestamptz not null default clock_timestamp()
);
alter table public.qorpera_member_phone_settings enable row level security;
revoke all on table public.qorpera_member_phone_settings from public, anon, authenticated, service_role, qorpera_phone_bridge;

create table public.qorpera_phone_calls (
	call_id uuid primary key default extensions.gen_random_uuid(),
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	session_id uuid not null references public.qorpera_shared_sessions(id) on delete cascade,
	run_id uuid references public.qorpera_execution_runs(id) on delete set null,
	action_review_id uuid,
	call_idempotency_key text not null check (char_length(call_idempotency_key) between 1 and 200),
	staff_agent_id uuid,
	agent_name text not null check (char_length(btrim(agent_name)) between 1 and 160),
	requested_by_user_id uuid references auth.users(id) on delete set null,
	callee_kind text not null default 'business' check (callee_kind in ('business', 'person')),
	callee_name text check (callee_name is null or char_length(btrim(callee_name)) between 1 and 160),
	to_e164 text not null check (to_e164 ~ '^\+[1-9][0-9]{6,14}$'),
	to_display text not null check (char_length(btrim(to_display)) between 1 and 64),
	purpose text not null check (char_length(btrim(purpose)) between 1 and 400),
	instructions text not null check (char_length(btrim(instructions)) between 1 and 4000),
	voice_provider text not null default 'xai' check (voice_provider in ('xai', 'openai')),
	voice_name text check (voice_name is null or char_length(voice_name) between 1 and 64),
	language text check (language is null or char_length(language) between 1 and 32),
	provider_call_sid text check (provider_call_sid is null or char_length(provider_call_sid) <= 128),
	provider_conversation_id text check (provider_conversation_id is null or char_length(provider_conversation_id) <= 160),
	status text not null default 'queued' check (status in ('queued', 'dialing', 'in_progress', 'ended')),
	outcome text check (outcome is null or outcome in ('answered', 'no_answer', 'failed')),
	end_reason text check (end_reason is null or end_reason in ('completed', 'callee_hangup', 'agent_hangup', 'user_hangup', 'handed_off', 'timeout', 'failed')),
	live_transcript text not null default 'live' check (live_transcript in ('live', 'dropped')),
	transfer_available boolean not null default false,
	transfer_to_e164 text check (transfer_to_e164 is null or transfer_to_e164 ~ '^\+[1-9][0-9]{6,14}$'),
	transfer_to_display text check (transfer_to_display is null or char_length(transfer_to_display) <= 64),
	transfer_target_name text check (transfer_target_name is null or char_length(transfer_target_name) <= 160),
	transfer_state text check (transfer_state is null or transfer_state in ('ringing', 'answered', 'failed')),
	pending_control text check (pending_control is null or pending_control in ('hang_up', 'transfer', 'retry_recording')),
	pending_control_requested_at timestamptz,
	pending_control_not_before timestamptz,
	pending_control_attempts integer not null default 0 check (pending_control_attempts >= 0),
	pending_control_target_e164 text check (pending_control_target_e164 is null or pending_control_target_e164 ~ '^\+[1-9][0-9]{6,14}$'),
	pending_control_target_name text check (pending_control_target_name is null or char_length(pending_control_target_name) <= 160),
	recording_status text check (recording_status is null or recording_status in ('processing', 'ready', 'unavailable', 'failed')),
	recording_sid text check (recording_sid is null or char_length(recording_sid) <= 128),
	recording_storage_path text check (recording_storage_path is null or char_length(recording_storage_path) <= 256),
	recording_mime_type text check (recording_mime_type is null or char_length(recording_mime_type) <= 64),
	recording_peaks jsonb check (recording_peaks is null or jsonb_typeof(recording_peaks) = 'array'),
	recording_since_at timestamptz,
	recording_expires_at timestamptz,
	summary text check (summary is null or char_length(summary) <= 4000),
	failure_message text check (failure_message is null or char_length(failure_message) <= 1000),
	stream_token_hash text check (stream_token_hash is null or stream_token_hash ~ '^[0-9a-f]{64}$'),
	lease_id uuid,
	lease_expires_at timestamptz,
	attempt_count integer not null default 0 check (attempt_count >= 0),
	next_attempt_at timestamptz not null default clock_timestamp(),
	started_at timestamptz not null default clock_timestamp(),
	connected_at timestamptz,
	ended_at timestamptz,
	duration_ms integer check (duration_ms is null or duration_ms >= 0),
	created_at timestamptz not null default clock_timestamp(),
	updated_at timestamptz not null default clock_timestamp(),
	unique (profile_id, call_idempotency_key)
);
create index qorpera_phone_calls_session_idx on public.qorpera_phone_calls (session_id, created_at desc);
create index qorpera_phone_calls_queued_idx on public.qorpera_phone_calls (next_attempt_at) where status = 'queued';
create index qorpera_phone_calls_control_idx on public.qorpera_phone_calls (pending_control_requested_at) where pending_control is not null;
create index qorpera_phone_calls_provider_sid_idx on public.qorpera_phone_calls (provider_call_sid) where provider_call_sid is not null;
create unique index qorpera_phone_calls_action_review_uidx on public.qorpera_phone_calls (action_review_id) where action_review_id is not null;
alter table public.qorpera_phone_calls enable row level security;
revoke all on table public.qorpera_phone_calls from public, anon, authenticated, service_role, qorpera_phone_bridge;

create table public.qorpera_phone_call_events (
	event_id uuid primary key default extensions.gen_random_uuid(),
	call_id uuid not null references public.qorpera_phone_calls(call_id) on delete cascade,
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	session_id uuid not null references public.qorpera_shared_sessions(id) on delete cascade,
	seq integer not null check (seq > 0),
	kind text not null check (kind in ('speech', 'action')),
	speaker text check (speaker is null or speaker in ('agent', 'callee')),
	action text check (action is null or action in ('pressed', 'shared', 'asked', 'replied', 'transfer')),
	text text check (text is null or char_length(text) <= 4000),
	keys text check (keys is null or keys ~ '^[0-9A-D*#wW]{1,32}$'),
	result text check (result is null or result in ('answered', 'skipped', 'timed_out', 'ended', 'handed_off', 'failed')),
	question_id uuid,
	target_name text check (target_name is null or char_length(target_name) <= 160),
	at_ms bigint not null check (at_ms >= 0),
	created_at timestamptz not null default clock_timestamp(),
	unique (call_id, seq)
);
create index qorpera_phone_call_events_call_idx on public.qorpera_phone_call_events (call_id, seq);
alter table public.qorpera_phone_call_events enable row level security;
revoke all on table public.qorpera_phone_call_events from public, anon, authenticated, service_role, qorpera_phone_bridge;

create table public.qorpera_phone_call_questions (
	question_id uuid primary key default extensions.gen_random_uuid(),
	call_id uuid not null references public.qorpera_phone_calls(call_id) on delete cascade,
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	session_id uuid not null references public.qorpera_shared_sessions(id) on delete cascade,
	asked_by text not null check (char_length(btrim(asked_by)) between 1 and 160),
	prompt text not null check (char_length(btrim(prompt)) between 1 and 500),
	placeholder text check (placeholder is null or char_length(placeholder) <= 160),
	prefill text check (prefill is null or char_length(prefill) <= 500),
	deadline_at timestamptz not null,
	state text not null default 'open' check (state in ('open', 'sent', 'skipped', 'timed_out', 'ended')),
	answer text check (answer is null or char_length(answer) <= 500),
	answered_by_user_id uuid references auth.users(id) on delete set null,
	answered_at timestamptz,
	created_at timestamptz not null default clock_timestamp()
);
create index qorpera_phone_call_questions_call_idx on public.qorpera_phone_call_questions (call_id, created_at);
alter table public.qorpera_phone_call_questions enable row level security;
revoke all on table public.qorpera_phone_call_questions from public, anon, authenticated, service_role, qorpera_phone_bridge;

create table public.qorpera_phone_call_context_requests (
	request_id uuid primary key default extensions.gen_random_uuid(),
	call_id uuid not null references public.qorpera_phone_calls(call_id) on delete cascade,
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	session_id uuid not null references public.qorpera_shared_sessions(id) on delete cascade,
	destination text not null check (char_length(btrim(destination)) between 1 and 200),
	context text not null check (char_length(btrim(context)) between 1 and 500),
	approved_context text check (approved_context is null or char_length(btrim(approved_context)) between 1 and 500),
	status text not null default 'pending' check (status in ('pending', 'approved', 'denied', 'expired')),
	deadline_at timestamptz not null,
	resolved_by_user_id uuid references auth.users(id) on delete set null,
	resolved_at timestamptz,
	created_at timestamptz not null default clock_timestamp()
);
create index qorpera_phone_call_context_requests_call_idx on public.qorpera_phone_call_context_requests (call_id, created_at);
alter table public.qorpera_phone_call_context_requests enable row level security;
revoke all on table public.qorpera_phone_call_context_requests from public, anon, authenticated, service_role, qorpera_phone_bridge;

create function public.qorpera_phone_call_live_hint_internal()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_lock_timeout text := current_setting('lock_timeout');
	v_profile uuid;
	v_kind text;
	v_audience uuid;
	v_class text;
begin
	if current_setting('qorpera.live_hints_failed', true) = 'on' then
		return null;
	end if;
	begin
		perform set_config('lock_timeout', '20ms', true);
		select session.profile_id, session.audience_kind, session.audience_user_id
		into v_profile, v_kind, v_audience
		from public.qorpera_shared_sessions as session
		where session.id = new.session_id;
		if v_profile is not null then
			v_class := v_profile || ' phone-calls ' || v_kind || ' ' || coalesce(v_audience::text, '');
			if strpos(coalesce(current_setting('qorpera.live_hints_sent', true), ''), '|' || v_class || '|') = 0 then
				perform public.qorpera_live_hint_send(
					'phone-calls',
					public.qorpera_live_hint_session_topics(v_profile, v_kind, v_audience),
					v_class
				);
			end if;
		end if;
		perform set_config('lock_timeout', v_lock_timeout, true);
	exception
		when query_canceled then
			perform set_config('qorpera.live_hints_failed', 'on', true);
		when others then
			perform set_config('qorpera.live_hints_failed', 'on', true);
	end;
	return null;
end $$;
revoke all on function public.qorpera_phone_call_live_hint_internal() from public, anon, authenticated, service_role, qorpera_phone_bridge;

create constraint trigger qorpera_phone_call_live_hint after insert or update on public.qorpera_phone_calls
	deferrable initially deferred for each row execute function public.qorpera_phone_call_live_hint_internal();
create constraint trigger qorpera_phone_call_live_hint after insert or update on public.qorpera_phone_call_events
	deferrable initially deferred for each row execute function public.qorpera_phone_call_live_hint_internal();
create constraint trigger qorpera_phone_call_live_hint after insert or update on public.qorpera_phone_call_questions
	deferrable initially deferred for each row execute function public.qorpera_phone_call_live_hint_internal();
create constraint trigger qorpera_phone_call_live_hint after insert or update on public.qorpera_phone_call_context_requests
	deferrable initially deferred for each row execute function public.qorpera_phone_call_live_hint_internal();

create function public.qorpera_phone_call_dispatch_kick()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_lock_timeout text := current_setting('lock_timeout');
	v_url text;
	v_key text;
begin
	if current_setting('qorpera.phone_call_dispatch_kicked', true) = 'yes' then
		return null;
	end if;
	if to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null
		or to_regclass('vault.decrypted_secrets') is null then
		return null;
	end if;
	perform set_config('qorpera.phone_call_dispatch_kicked', 'yes', true);
	begin
		perform set_config('lock_timeout', '50ms', true);
		execute 'select (select decrypted_secret from vault.decrypted_secrets where name = ''qorpera_project_url'' limit 1),
			(select decrypted_secret from vault.decrypted_secrets where name = ''qorpera_phone_call_dispatch_key'' limit 1)'
		into v_url, v_key;
		if v_url is not null and v_key is not null and v_url like 'https://%' then
			execute 'select net.http_post(url := $1, body := ''{}''::jsonb, headers := $2, timeout_milliseconds := 60000)'
			using rtrim(v_url, '/') || '/functions/v1/phone-call-dispatch',
				jsonb_build_object('content-type', 'application/json', 'apikey', v_key);
		end if;
		perform set_config('lock_timeout', v_lock_timeout, true);
	exception when others then
		null;
	end;
	return null;
end $$;
revoke all on function public.qorpera_phone_call_dispatch_kick() from public, anon, authenticated, service_role, qorpera_phone_bridge;

create trigger qorpera_phone_call_dispatch_insert_kick
	after insert on public.qorpera_phone_calls
	for each row when (new.status = 'queued')
	execute function public.qorpera_phone_call_dispatch_kick();

create trigger qorpera_phone_call_dispatch_control_kick
	after update of pending_control on public.qorpera_phone_calls
	for each row when (
		new.pending_control is not null
		and new.pending_control_not_before is null
		and (new.status in ('queued', 'dialing') or new.pending_control = 'retry_recording')
	)
	execute function public.qorpera_phone_call_dispatch_kick();

create function public.qorpera_phone_format_display(p_e164 text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
	v_m text[];
begin
	if p_e164 is null then
		return null;
	end if;
	v_m := regexp_match(p_e164, '^\+1([0-9]{3})([0-9]{3})([0-9]{4})$');
	if v_m is not null then
		return '+1 (' || v_m[1] || ') ' || v_m[2] || '-' || v_m[3];
	end if;
	v_m := regexp_match(p_e164, '^\+45([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})$');
	if v_m is not null then
		return '+45 ' || v_m[1] || ' ' || v_m[2] || ' ' || v_m[3] || ' ' || v_m[4];
	end if;
	return p_e164;
end $$;
revoke all on function public.qorpera_phone_format_display(text) from public, anon, authenticated, service_role, qorpera_phone_bridge;

create function public.qorpera_phone_call_json(p_call public.qorpera_phone_calls)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
	select jsonb_strip_nulls(jsonb_build_object(
		'callId', p_call.call_id,
		'companyId', p_call.profile_id,
		'sessionId', p_call.session_id,
		'staffAgentId', p_call.staff_agent_id,
		'agentName', p_call.agent_name,
		'conversationId', coalesce(p_call.provider_conversation_id, p_call.provider_call_sid),
		'voiceProvider', p_call.voice_provider,
		'calleeKind', p_call.callee_kind,
		'name', p_call.callee_name,
		'toE164', p_call.to_e164,
		'toDisplay', p_call.to_display,
		'purpose', p_call.purpose,
		'status', p_call.status,
		'ending', case when p_call.pending_control = 'hang_up' and p_call.status <> 'ended' then true end,
		'outcome', p_call.outcome,
		'endReason', p_call.end_reason,
		'startedAtMs', floor(extract(epoch from p_call.started_at) * 1000)::bigint,
		'connectedAtMs', case when p_call.connected_at is not null then floor(extract(epoch from p_call.connected_at) * 1000)::bigint end,
		'endedAtMs', case when p_call.ended_at is not null then floor(extract(epoch from p_call.ended_at) * 1000)::bigint end,
		'durationMs', p_call.duration_ms,
		'liveTranscript', p_call.live_transcript,
		'transferAvailable', p_call.transfer_available,
		'transferToDisplay', p_call.transfer_to_display,
		'transferTargetName', p_call.transfer_target_name,
		'transfer', case when p_call.transfer_state is not null then jsonb_strip_nulls(jsonb_build_object(
			'state', p_call.transfer_state,
			'targetNumber', p_call.transfer_to_display,
			'targetName', p_call.transfer_target_name
		)) end,
		'recording', case when p_call.recording_status is not null then jsonb_strip_nulls(jsonb_build_object(
			'status', p_call.recording_status,
			'storagePath', p_call.recording_storage_path,
			'mimeType', p_call.recording_mime_type,
			'peaks', p_call.recording_peaks,
			'sinceMs', case when p_call.recording_since_at is not null then floor(extract(epoch from p_call.recording_since_at) * 1000)::bigint end,
			'expiresAtMs', case when p_call.recording_expires_at is not null then floor(extract(epoch from p_call.recording_expires_at) * 1000)::bigint end
		)) end,
		'summary', p_call.summary,
		'failureMessage', p_call.failure_message,
		'transcript', coalesce((
			select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
				'kind', ev.kind,
				'seq', ev.seq,
				'speaker', ev.speaker,
				'action', ev.action,
				'text', ev.text,
				'keys', ev.keys,
				'result', ev.result,
				'questionId', ev.question_id,
				'targetName', ev.target_name,
				'atMs', ev.at_ms
			)) order by ev.seq)
			from public.qorpera_phone_call_events as ev
			where ev.call_id = p_call.call_id
		), '[]'::jsonb),
		'questions', coalesce((
			select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
				'id', q.question_id,
				'callId', q.call_id,
				'askedBy', q.asked_by,
				'prompt', q.prompt,
				'placeholder', q.placeholder,
				'prefill', q.prefill,
				'createdAtMs', floor(extract(epoch from q.created_at) * 1000)::bigint,
				'deadlineAtMs', floor(extract(epoch from q.deadline_at) * 1000)::bigint,
				'state', case
					when q.state = 'open' and p_call.status = 'ended' then 'ended'
					when q.state = 'open' and clock_timestamp() >= q.deadline_at then 'timed_out'
					else q.state
				end,
				'answer', q.answer
			)) order by q.created_at)
			from public.qorpera_phone_call_questions as q
			where q.call_id = p_call.call_id
		), '[]'::jsonb),
		'contextRequests', coalesce((
			select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
				'id', req.request_id,
				'callId', req.call_id,
				'destination', req.destination,
				'context', req.context,
				'approvedContext', req.approved_context,
				'status', case
					when req.status = 'pending' and (p_call.status = 'ended' or clock_timestamp() >= req.deadline_at) then 'expired'
					else req.status
				end,
				'createdAtMs', floor(extract(epoch from req.created_at) * 1000)::bigint,
				'deadlineAtMs', floor(extract(epoch from req.deadline_at) * 1000)::bigint
			)) order by req.created_at)
			from public.qorpera_phone_call_context_requests as req
			where req.call_id = p_call.call_id
		), '[]'::jsonb)
	))
$$;
revoke all on function public.qorpera_phone_call_json(public.qorpera_phone_calls) from public, anon, authenticated, service_role, qorpera_phone_bridge;

create function public.qorpera_can_read_phone_recording(p_object_name text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
	v_match text[];
	v_profile_id uuid;
	v_call_id uuid;
	v_session_id uuid;
begin
	if auth.uid() is null or p_object_name is null then
		return false;
	end if;
	v_match := regexp_match(
		p_object_name,
		'^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:wav|mp3|ogg|webm)$'
	);
	if v_match is null then
		return false;
	end if;
	v_profile_id := v_match[1]::uuid;
	v_call_id := v_match[2]::uuid;
	select call.session_id into v_session_id
	from public.qorpera_phone_calls as call
	where call.call_id = v_call_id
		and call.profile_id = v_profile_id
		and call.recording_storage_path = p_object_name
		and (call.recording_expires_at is null or clock_timestamp() < call.recording_expires_at);
	if v_session_id is null then
		return false;
	end if;
	return public.qorpera_can_read_session(v_session_id);
end $$;
revoke all on function public.qorpera_can_read_phone_recording(text) from public, anon, service_role, qorpera_phone_bridge;
grant execute on function public.qorpera_can_read_phone_recording(text) to authenticated;

create policy qorpera_phone_recordings_member_read
	on storage.objects
	for select
	to authenticated
	using (
		bucket_id = 'qorpera-phone-recordings'
		and public.qorpera_can_read_phone_recording(name)
	);

create function public.qorpera_get_member_phone_settings()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
	v_user_id uuid := auth.uid();
	v_row public.qorpera_member_phone_settings%rowtype;
begin
	if v_user_id is null then
		raise exception 'authentication is required' using errcode = '42501';
	end if;
	select * into v_row from public.qorpera_member_phone_settings where user_id = v_user_id;
	return jsonb_build_object(
		'phoneNumber', v_row.phone_number,
		'termsAcceptedAt', v_row.terms_accepted_at,
		'termsVersion', v_row.terms_version,
		'termsCurrent', v_row.terms_accepted_at is not null and v_row.terms_version = '2026-12-01'
	);
end $$;
revoke all on function public.qorpera_get_member_phone_settings() from public, anon, service_role, qorpera_phone_bridge;
grant execute on function public.qorpera_get_member_phone_settings() to authenticated;

create function public.qorpera_set_member_phone_number(p_phone_number text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_user_id uuid := auth.uid();
	v_clean text := nullif(btrim(coalesce(p_phone_number, '')), '');
	v_row public.qorpera_member_phone_settings%rowtype;
begin
	if v_user_id is null then
		raise exception 'authentication is required' using errcode = '42501';
	end if;
	if v_clean is not null and v_clean !~ '^\+[1-9][0-9]{6,14}$' then
		raise exception 'phone number must be valid E.164 format' using errcode = '22023';
	end if;
	insert into public.qorpera_member_phone_settings (user_id, phone_number, updated_at)
	values (v_user_id, v_clean, clock_timestamp())
	on conflict (user_id) do update
	set phone_number = excluded.phone_number,
		updated_at = clock_timestamp()
	returning * into v_row;
	return jsonb_build_object(
		'phoneNumber', v_row.phone_number,
		'termsAcceptedAt', v_row.terms_accepted_at,
		'termsVersion', v_row.terms_version,
		'termsCurrent', v_row.terms_accepted_at is not null and v_row.terms_version = '2026-12-01'
	);
end $$;
revoke all on function public.qorpera_set_member_phone_number(text) from public, anon, service_role, qorpera_phone_bridge;
grant execute on function public.qorpera_set_member_phone_number(text) to authenticated;

create function public.qorpera_accept_phone_call_terms(p_version text default '2026-12-01')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_user_id uuid := auth.uid();
	v_version text := coalesce(nullif(btrim(coalesce(p_version, '')), ''), '2026-12-01');
	v_row public.qorpera_member_phone_settings%rowtype;
begin
	if v_user_id is null then
		raise exception 'authentication is required' using errcode = '42501';
	end if;
	if char_length(v_version) > 64 then
		raise exception 'invalid terms version' using errcode = '22023';
	end if;
	insert into public.qorpera_member_phone_settings (user_id, terms_accepted_at, terms_version, updated_at)
	values (v_user_id, clock_timestamp(), v_version, clock_timestamp())
	on conflict (user_id) do update
	set terms_accepted_at = clock_timestamp(),
		terms_version = excluded.terms_version,
		updated_at = clock_timestamp()
	returning * into v_row;
	return jsonb_build_object(
		'phoneNumber', v_row.phone_number,
		'termsAcceptedAt', v_row.terms_accepted_at,
		'termsVersion', v_row.terms_version,
		'termsCurrent', v_row.terms_accepted_at is not null and v_row.terms_version = '2026-12-01'
	);
end $$;
revoke all on function public.qorpera_accept_phone_call_terms(text) from public, anon, service_role, qorpera_phone_bridge;
grant execute on function public.qorpera_accept_phone_call_terms(text) to authenticated;

create function public.qorpera_list_session_phone_calls(p_session_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
	if auth.uid() is null or p_session_id is null or not public.qorpera_can_read_session(p_session_id) then
		raise exception 'session access denied' using errcode = '42501';
	end if;
	return coalesce((
		select jsonb_agg(public.qorpera_phone_call_json(call) order by call.created_at)
		from public.qorpera_phone_calls as call
		where call.session_id = p_session_id
	), '[]'::jsonb);
end $$;
revoke all on function public.qorpera_list_session_phone_calls(uuid) from public, anon, service_role, qorpera_phone_bridge;
grant execute on function public.qorpera_list_session_phone_calls(uuid) to authenticated;

create function public.qorpera_control_phone_call(
	p_call_id uuid,
	p_control text,
	p_transfer_phone_number text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_user_id uuid := auth.uid();
	v_call public.qorpera_phone_calls%rowtype;
	v_target_e164 text;
	v_target_name text;
begin
	if v_user_id is null or p_call_id is null then
		raise exception 'authentication is required' using errcode = '42501';
	end if;
	if p_control not in ('hang_up', 'transfer', 'retry_recording') then
		raise exception 'invalid phone call control' using errcode = '22023';
	end if;
	select * into v_call from public.qorpera_phone_calls where call_id = p_call_id for update;
	if not found or not public.qorpera_can_read_session(v_call.session_id) then
		raise exception 'phone call not found' using errcode = '42501';
	end if;
	if coalesce(public.qorpera_member_role(v_call.profile_id) in ('owner', 'admin', 'contributor'), false) is not true then
		raise exception 'write access is required to control a phone call' using errcode = '42501';
	end if;
	if p_control = 'hang_up' then
		if v_call.status = 'ended' then
			return jsonb_build_object('accepted', false, 'call', public.qorpera_phone_call_json(v_call));
		end if;
		update public.qorpera_phone_calls
		set pending_control = case when status = 'queued' then null else 'hang_up' end,
			pending_control_requested_at = case when status = 'queued' then null else clock_timestamp() end,
			pending_control_not_before = null,
			pending_control_attempts = 0,
			status = case when status = 'queued' then 'ended' else status end,
			outcome = case when status = 'queued' then 'failed' else outcome end,
			end_reason = case when status = 'queued' then 'user_hangup' else end_reason end,
			ended_at = case when status = 'queued' then clock_timestamp() else ended_at end,
			duration_ms = case when status = 'queued' then 0 else duration_ms end,
			updated_at = clock_timestamp()
		where call_id = v_call.call_id
		returning * into v_call;
		return jsonb_build_object('accepted', true, 'call', public.qorpera_phone_call_json(v_call));
	elsif p_control = 'transfer' then
		if v_call.status <> 'in_progress' or v_call.transfer_state in ('ringing', 'answered') then
			return jsonb_build_object('accepted', false, 'call', public.qorpera_phone_call_json(v_call));
		end if;
		v_target_e164 := nullif(btrim(coalesce(p_transfer_phone_number, '')), '');
		if v_target_e164 is null then
			select settings.phone_number into v_target_e164
			from public.qorpera_member_phone_settings as settings
			where settings.user_id = v_user_id;
		end if;
		if v_target_e164 is null or v_target_e164 !~ '^\+[1-9][0-9]{6,14}$' then
			raise exception 'PHONE_TRANSFER_NUMBER_REQUIRED: add your phone number in Account settings before taking over a call' using errcode = '22023';
		end if;
		select member.display_name into v_target_name
		from public.qorpera_profile_members as member
		where member.profile_id = v_call.profile_id and member.user_id = v_user_id;
		update public.qorpera_phone_calls
		set pending_control = 'transfer',
			pending_control_requested_at = clock_timestamp(),
			pending_control_not_before = null,
			pending_control_attempts = 0,
			pending_control_target_e164 = v_target_e164,
			pending_control_target_name = v_target_name,
			transfer_to_e164 = v_target_e164,
			transfer_to_display = public.qorpera_phone_format_display(v_target_e164),
			transfer_target_name = v_target_name,
			transfer_state = 'ringing',
			updated_at = clock_timestamp()
		where call_id = v_call.call_id
		returning * into v_call;
		return jsonb_build_object('accepted', true, 'call', public.qorpera_phone_call_json(v_call));
	else
		if v_call.status <> 'ended' or v_call.recording_sid is null then
			return jsonb_build_object('accepted', false, 'call', public.qorpera_phone_call_json(v_call));
		end if;
		update public.qorpera_phone_calls
		set pending_control = 'retry_recording',
			pending_control_requested_at = clock_timestamp(),
			pending_control_not_before = null,
			pending_control_attempts = 0,
			recording_status = 'processing',
			recording_since_at = clock_timestamp(),
			updated_at = clock_timestamp()
		where call_id = v_call.call_id
		returning * into v_call;
		return jsonb_build_object('accepted', true, 'call', public.qorpera_phone_call_json(v_call));
	end if;
end $$;
revoke all on function public.qorpera_control_phone_call(uuid, text, text) from public, anon, service_role, qorpera_phone_bridge;
grant execute on function public.qorpera_control_phone_call(uuid, text, text) to authenticated;

create function public.qorpera_answer_phone_call_question(
	p_question_id uuid,
	p_action text,
	p_answer text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_user_id uuid := auth.uid();
	v_call_id uuid;
	v_question public.qorpera_phone_call_questions%rowtype;
	v_call public.qorpera_phone_calls%rowtype;
	v_clean_answer text := nullif(btrim(coalesce(p_answer, '')), '');
	v_seq integer;
	v_at_ms bigint := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
begin
	if v_user_id is null or p_question_id is null then
		raise exception 'authentication is required' using errcode = '42501';
	end if;
	if p_action not in ('send', 'skip') then
		raise exception 'invalid question action' using errcode = '22023';
	end if;
	select call_id into v_call_id from public.qorpera_phone_call_questions where question_id = p_question_id;
	if not found then
		raise exception 'phone call question not found' using errcode = '42501';
	end if;
	select * into v_call from public.qorpera_phone_calls where call_id = v_call_id for update;
	if not found or not public.qorpera_can_read_session(v_call.session_id) then
		raise exception 'phone call question not found' using errcode = '42501';
	end if;
	if coalesce(public.qorpera_member_role(v_call.profile_id) in ('owner', 'admin', 'contributor'), false) is not true then
		raise exception 'write access is required' using errcode = '42501';
	end if;
	select * into v_question from public.qorpera_phone_call_questions where question_id = p_question_id and call_id = v_call.call_id for update;
	if not found then
		raise exception 'phone call question not found' using errcode = '42501';
	end if;
	if v_question.state <> 'open' then
		return jsonb_build_object('accepted', false, 'state', v_question.state, 'call', public.qorpera_phone_call_json(v_call));
	end if;
	if v_call.status = 'ended' then
		update public.qorpera_phone_call_questions set state = 'ended' where question_id = v_question.question_id;
		return jsonb_build_object('accepted', false, 'state', 'ended', 'call', public.qorpera_phone_call_json(v_call));
	end if;
	if clock_timestamp() >= v_question.deadline_at then
		update public.qorpera_phone_call_questions set state = 'timed_out' where question_id = v_question.question_id;
		return jsonb_build_object('accepted', false, 'state', 'timed_out', 'call', public.qorpera_phone_call_json(v_call));
	end if;
	if p_action = 'send' then
		if v_clean_answer is null or char_length(v_clean_answer) > 500 then
			raise exception 'answer must be between 1 and 500 characters' using errcode = '22023';
		end if;
		update public.qorpera_phone_call_questions
		set state = 'sent',
			answer = v_clean_answer,
			answered_by_user_id = v_user_id,
			answered_at = clock_timestamp()
		where question_id = v_question.question_id
		returning * into v_question;
		select coalesce(max(seq), 0) + 1 into v_seq from public.qorpera_phone_call_events where call_id = v_call.call_id;
		insert into public.qorpera_phone_call_events (call_id, profile_id, session_id, seq, kind, action, result, question_id, at_ms)
		values (v_call.call_id, v_call.profile_id, v_call.session_id, v_seq, 'action', 'replied', 'answered', v_question.question_id, v_at_ms);
	else
		update public.qorpera_phone_call_questions
		set state = 'skipped',
			answered_by_user_id = v_user_id,
			answered_at = clock_timestamp()
		where question_id = v_question.question_id
		returning * into v_question;
		select coalesce(max(seq), 0) + 1 into v_seq from public.qorpera_phone_call_events where call_id = v_call.call_id;
		insert into public.qorpera_phone_call_events (call_id, profile_id, session_id, seq, kind, action, result, question_id, at_ms)
		values (v_call.call_id, v_call.profile_id, v_call.session_id, v_seq, 'action', 'replied', 'skipped', v_question.question_id, v_at_ms);
	end if;
	return jsonb_build_object('accepted', true, 'state', v_question.state, 'call', public.qorpera_phone_call_json(v_call));
end $$;
revoke all on function public.qorpera_answer_phone_call_question(uuid, text, text) from public, anon, service_role, qorpera_phone_bridge;
grant execute on function public.qorpera_answer_phone_call_question(uuid, text, text) to authenticated;

create function public.qorpera_resolve_phone_call_context(
	p_request_id uuid,
	p_decision text,
	p_context text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_user_id uuid := auth.uid();
	v_call_id uuid;
	v_req public.qorpera_phone_call_context_requests%rowtype;
	v_call public.qorpera_phone_calls%rowtype;
	v_clean_context text := nullif(btrim(coalesce(p_context, '')), '');
	v_seq integer;
	v_at_ms bigint := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
begin
	if v_user_id is null or p_request_id is null then
		raise exception 'authentication is required' using errcode = '42501';
	end if;
	if p_decision not in ('approved', 'denied') then
		raise exception 'invalid context decision' using errcode = '22023';
	end if;
	select call_id into v_call_id from public.qorpera_phone_call_context_requests where request_id = p_request_id;
	if not found then
		raise exception 'phone call context request not found' using errcode = '42501';
	end if;
	select * into v_call from public.qorpera_phone_calls where call_id = v_call_id for update;
	if not found or not public.qorpera_can_read_session(v_call.session_id) then
		raise exception 'phone call context request not found' using errcode = '42501';
	end if;
	if coalesce(public.qorpera_member_role(v_call.profile_id) in ('owner', 'admin', 'contributor'), false) is not true then
		raise exception 'write access is required' using errcode = '42501';
	end if;
	select * into v_req from public.qorpera_phone_call_context_requests where request_id = p_request_id and call_id = v_call.call_id for update;
	if not found then
		raise exception 'phone call context request not found' using errcode = '42501';
	end if;
	if v_req.status <> 'pending' then
		return jsonb_build_object('accepted', false, 'status', v_req.status, 'call', public.qorpera_phone_call_json(v_call));
	end if;
	if v_call.status = 'ended' or clock_timestamp() >= v_req.deadline_at then
		update public.qorpera_phone_call_context_requests set status = 'expired' where request_id = v_req.request_id;
		return jsonb_build_object('accepted', false, 'status', 'expired', 'call', public.qorpera_phone_call_json(v_call));
	end if;
	if p_decision = 'approved' then
		v_clean_context := coalesce(v_clean_context, v_req.context);
		if char_length(v_clean_context) > 500 then
			raise exception 'context must be at most 500 characters' using errcode = '22023';
		end if;
		update public.qorpera_phone_call_context_requests
		set status = 'approved',
			approved_context = v_clean_context,
			resolved_by_user_id = v_user_id,
			resolved_at = clock_timestamp()
		where request_id = v_req.request_id
		returning * into v_req;
		select coalesce(max(seq), 0) + 1 into v_seq from public.qorpera_phone_call_events where call_id = v_call.call_id;
		insert into public.qorpera_phone_call_events (call_id, profile_id, session_id, seq, kind, action, text, at_ms)
		values (v_call.call_id, v_call.profile_id, v_call.session_id, v_seq, 'action', 'shared', v_clean_context, v_at_ms);
	else
		update public.qorpera_phone_call_context_requests
		set status = 'denied',
			resolved_by_user_id = v_user_id,
			resolved_at = clock_timestamp()
		where request_id = v_req.request_id
		returning * into v_req;
	end if;
	return jsonb_build_object('accepted', true, 'status', v_req.status, 'call', public.qorpera_phone_call_json(v_call));
end $$;
revoke all on function public.qorpera_resolve_phone_call_context(uuid, text, text) from public, anon, service_role, qorpera_phone_bridge;
grant execute on function public.qorpera_resolve_phone_call_context(uuid, text, text) to authenticated;

create function public.qorpera_check_phone_call_terms(
	p_binding jsonb,
	p_user_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_terms_row public.qorpera_member_phone_settings%rowtype;
	v_transfer_row public.qorpera_member_phone_settings%rowtype;
	v_terms_user_id uuid;
	v_accepter_user_id uuid;
	v_terms_accepted boolean := false;
begin
	v_run := public.qorpera_native_tool_locked_run(p_binding);
	if v_run.session_id is not null and exists (
		select 1
		from public.qorpera_action_reviews as review
		where review.profile_id = v_run.profile_id
			and review.staff_agent_id = v_run.staff_agent_id
			and review.card_session_id = v_run.session_id
			and review.tool_name = 'place_phone_call'
			and review.action #>> '{details,phoneCallStage}' = 'terms'
			and review.answer in ('allow_once', 'always_allow')
			and review.consumed_at is null
	) then
		v_terms_accepted := false;
	else
		if p_user_id is not null then
			if not exists (
				select 1 from public.qorpera_profile_members
				where profile_id = v_run.profile_id and user_id = p_user_id
			) then
				raise exception 'invalid member for phone call terms check' using errcode = '42501';
			end if;
			v_terms_user_id := p_user_id;
		else
			v_terms_user_id := v_run.requested_by_user_id;
		end if;
		select * into v_terms_row from public.qorpera_member_phone_settings where user_id = v_terms_user_id;
		v_terms_accepted := v_terms_row.terms_accepted_at is not null and v_terms_row.terms_version = '2026-12-01';
		if not v_terms_accepted and p_user_id is null and v_run.session_id is not null then
			select review.answered_by_user_id into v_accepter_user_id
			from public.qorpera_action_reviews as review
			where review.profile_id = v_run.profile_id
				and review.staff_agent_id = v_run.staff_agent_id
				and review.card_session_id = v_run.session_id
				and review.tool_name = 'place_phone_call'
				and review.action #>> '{details,phoneCallStage}' = 'terms'
				and review.answer in ('allow_once', 'always_allow')
				and review.consumed_at is not null
				and review.answered_by_user_id is not null
			order by review.consumed_at desc, review.id desc
			limit 1;
			if v_accepter_user_id is not null then
				select * into v_terms_row from public.qorpera_member_phone_settings where user_id = v_accepter_user_id;
				v_terms_accepted := v_terms_row.terms_accepted_at is not null and v_terms_row.terms_version = '2026-12-01';
			end if;
		end if;
	end if;
	select * into v_transfer_row from public.qorpera_member_phone_settings where user_id = v_run.requested_by_user_id;
	return jsonb_build_object(
		'termsAccepted', v_terms_accepted,
		'termsVersion', v_terms_row.terms_version,
		'hasTransferNumber', v_transfer_row.phone_number is not null,
		'transferToDisplay', public.qorpera_phone_format_display(v_transfer_row.phone_number)
	);
end $$;
revoke all on function public.qorpera_check_phone_call_terms(jsonb, uuid) from public, anon, authenticated, qorpera_phone_bridge;
grant execute on function public.qorpera_check_phone_call_terms(jsonb, uuid) to service_role;

create function public.qorpera_record_phone_call_terms_acceptance(
	p_binding jsonb,
	p_review_id uuid,
	p_version text default '2026-12-01'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_review public.qorpera_action_reviews%rowtype;
	v_version text := coalesce(nullif(btrim(coalesce(p_version, '')), ''), '2026-12-01');
begin
	v_run := public.qorpera_native_tool_locked_run(p_binding);
	select * into v_review
	from public.qorpera_action_reviews
	where id = p_review_id
		and profile_id = v_run.profile_id
		and staff_agent_id = v_run.staff_agent_id
		and tool_name = 'place_phone_call'
		and action #>> '{details,phoneCallStage}' = 'terms'
		and answer in ('allow_once', 'always_allow')
		and consumed_run_id = v_run.id
		and answered_by_user_id is not null;
	if not found then
		raise exception 'PHONE_TERMS_APPROVAL_REQUIRED: member acceptance on the phone call terms card is required' using errcode = '42501';
	end if;
	insert into public.qorpera_member_phone_settings (user_id, terms_accepted_at, terms_version, updated_at)
	values (v_review.answered_by_user_id, clock_timestamp(), v_version, clock_timestamp())
	on conflict (user_id) do update
	set terms_accepted_at = clock_timestamp(),
		terms_version = excluded.terms_version,
		updated_at = clock_timestamp();
	return jsonb_build_object(
		'accepted', true,
		'termsVersion', v_version,
		'acceptedByUserId', v_review.answered_by_user_id
	);
end $$;
revoke all on function public.qorpera_record_phone_call_terms_acceptance(jsonb, uuid, text) from public, anon, authenticated, qorpera_phone_bridge;
grant execute on function public.qorpera_record_phone_call_terms_acceptance(jsonb, uuid, text) to service_role;

create function public.qorpera_place_phone_call(
	p_binding jsonb,
	p_call_id text,
	p_review_id uuid,
	p_request jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_existing public.qorpera_phone_calls%rowtype;
	v_review public.qorpera_action_reviews%rowtype;
	v_call public.qorpera_phone_calls%rowtype;
	v_settings public.qorpera_member_phone_settings%rowtype;
	v_arg_sha256 text;
	v_to_e164 text;
	v_to_display text;
	v_callee_name text;
	v_callee_kind text;
	v_purpose text;
	v_instructions text;
	v_voice_provider text;
	v_voice_name text;
	v_language text;
	v_agent_name text;
	v_member_id uuid;
	v_transfer_user_id uuid;
	v_transfer_number text;
	v_transfer_name text;
	v_now timestamptz := clock_timestamp();
begin
	v_run := public.qorpera_native_tool_locked_run(p_binding);
	v_member_id := coalesce(v_run.requested_by_user_id, v_run.created_by_user_id);
	if v_run.session_id is null then
		raise exception 'PHONE_CALL_SESSION_REQUIRED: phone calls must run in a conversation session' using errcode = '42501';
	end if;
	if p_call_id is null or char_length(btrim(p_call_id)) not between 1 and 200 then
		raise exception 'call id is required' using errcode = '22023';
	end if;
	select * into v_existing
	from public.qorpera_phone_calls
	where profile_id = v_run.profile_id and call_idempotency_key = p_call_id;
	if found then
		return jsonb_build_object('status', 'ok', 'call', public.qorpera_phone_call_json(v_existing));
	end if;
	if jsonb_typeof(p_request) is distinct from 'object' then
		raise exception 'phone call request must be a JSON object' using errcode = '22023';
	end if;
	v_to_e164 := nullif(btrim(coalesce(p_request ->> 'toE164', '')), '');
	if v_to_e164 is null or v_to_e164 !~ '^\+[1-9][0-9]{6,14}$' then
		raise exception 'valid E.164 phone number is required' using errcode = '22023';
	end if;
	v_arg_sha256 := nullif(btrim(coalesce(p_request ->> 'argumentSha256', '')), '');
	if p_review_id is null or v_arg_sha256 is null then
		raise exception 'PHONE_CALL_APPROVAL_REQUIRED: each phone call requires explicit member confirmation on the call card' using errcode = '42501';
	end if;
	select * into v_review
	from public.qorpera_action_reviews as review
	where review.id = p_review_id
		and review.profile_id = v_run.profile_id
		and review.staff_agent_id = v_run.staff_agent_id
		and review.tool_name = 'place_phone_call'
		and review.action #>> '{details,phoneCallStage}' = 'call'
		and review.action #>> '{details,toE164}' = v_to_e164
		and review.argument_sha256 = v_arg_sha256
		and review.answer in ('allow_once', 'always_allow')
		and review.consumed_run_id = v_run.id
		and review.answered_by_user_id is not null
	for update;
	if not found or exists (select 1 from public.qorpera_phone_calls as used where used.action_review_id = p_review_id) then
		raise exception 'PHONE_CALL_APPROVAL_REQUIRED: each phone call requires explicit member confirmation on the call card' using errcode = '42501';
	end if;
	select * into v_settings
	from public.qorpera_member_phone_settings
	where user_id = v_review.answered_by_user_id;
	if v_settings.terms_accepted_at is null or v_settings.terms_version is distinct from '2026-12-01' then
		return jsonb_build_object(
			'status', 'terms_required',
			'termsVersion', '2026-12-01',
			'approverUserId', v_review.answered_by_user_id
		);
	end if;
	v_to_display := coalesce(nullif(btrim(coalesce(p_request ->> 'toDisplay', '')), ''), public.qorpera_phone_format_display(v_to_e164));
	v_callee_name := nullif(btrim(coalesce(p_request ->> 'calleeName', '')), '');
	v_callee_kind := coalesce(nullif(btrim(coalesce(p_request ->> 'calleeKind', '')), ''), 'business');
	if v_callee_kind not in ('business', 'person') then
		raise exception 'invalid calleeKind' using errcode = '22023';
	end if;
	v_purpose := nullif(btrim(coalesce(p_request ->> 'purpose', '')), '');
	v_instructions := nullif(btrim(coalesce(p_request ->> 'instructions', '')), '');
	if v_purpose is null or char_length(v_purpose) > 400 or v_instructions is null or char_length(v_instructions) > 4000 then
		raise exception 'purpose and instructions are required' using errcode = '22023';
	end if;
	v_voice_provider := coalesce(nullif(btrim(coalesce(p_request ->> 'voiceProvider', '')), ''), 'xai');
	if v_voice_provider not in ('xai', 'openai') then
		raise exception 'invalid voiceProvider' using errcode = '22023';
	end if;
	v_voice_name := nullif(btrim(coalesce(p_request ->> 'voice', '')), '');
	v_language := nullif(btrim(coalesce(p_request ->> 'language', '')), '');
	select staff.display_name into v_agent_name
	from public.qorpera_profile_staff as staff
	where staff.profile_id = v_run.profile_id and staff.staff_agent_id = v_run.staff_agent_id;
	v_agent_name := coalesce(nullif(btrim(coalesce(v_agent_name, '')), ''), 'Agent');
	v_transfer_user_id := v_run.requested_by_user_id;
	if v_transfer_user_id = v_review.answered_by_user_id then
		v_transfer_number := v_settings.phone_number;
	else
		select settings.phone_number into v_transfer_number
		from public.qorpera_member_phone_settings as settings
		where settings.user_id = v_transfer_user_id;
	end if;
	select member.display_name into v_transfer_name
	from public.qorpera_profile_members as member
	where member.profile_id = v_run.profile_id and member.user_id = v_transfer_user_id;
	insert into public.qorpera_phone_calls (
		profile_id, session_id, run_id, action_review_id, call_idempotency_key,
		staff_agent_id, agent_name, requested_by_user_id, callee_kind, callee_name,
		to_e164, to_display, purpose, instructions, voice_provider, voice_name, language,
		status, transfer_available, transfer_to_e164, transfer_to_display, transfer_target_name,
		started_at, created_at, updated_at
	) values (
		v_run.profile_id, v_run.session_id, v_run.id, p_review_id, p_call_id,
		v_run.staff_agent_id, v_agent_name, v_member_id, v_callee_kind, v_callee_name,
		v_to_e164, v_to_display, v_purpose, v_instructions, v_voice_provider, v_voice_name, v_language,
		'queued', true, v_transfer_number,
		public.qorpera_phone_format_display(v_transfer_number), v_transfer_name,
		v_now, v_now, v_now
	) returning * into v_call;
	if exists (select 1 from public.qorpera_shared_sessions where id = v_run.session_id and status = 'open') then
		perform public.qorpera_append_kernel_session_event(
			v_run.session_id,
			extensions.gen_random_uuid(),
			'session_info',
			v_run.created_by_user_id,
			jsonb_strip_nulls(jsonb_build_object(
				'schema', 'qorpera.phone-call/v1',
				'callId', v_call.call_id,
				'toE164', v_call.to_e164,
				'toDisplay', v_call.to_display,
				'calleeName', v_call.callee_name,
				'calleeKind', v_call.callee_kind,
				'purpose', v_call.purpose,
				'agentName', v_call.agent_name
			))
		);
	end if;
	return jsonb_build_object('status', 'ok', 'call', public.qorpera_phone_call_json(v_call));
end $$;
revoke all on function public.qorpera_place_phone_call(jsonb, text, uuid, jsonb) from public, anon, authenticated, qorpera_phone_bridge;
grant execute on function public.qorpera_place_phone_call(jsonb, text, uuid, jsonb) to service_role;

create function public.qorpera_get_phone_call(p_binding jsonb, p_phone_call_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_run public.qorpera_execution_runs%rowtype;
	v_call public.qorpera_phone_calls%rowtype;
begin
	v_run := public.qorpera_native_tool_locked_run(p_binding);
	if p_phone_call_id is null then
		raise exception 'phone call id is required' using errcode = '22023';
	end if;
	select * into v_call
	from public.qorpera_phone_calls
	where call_id = p_phone_call_id and profile_id = v_run.profile_id;
	if not found then
		raise exception 'PHONE_CALL_NOT_FOUND: phone call was not found in this company' using errcode = 'P0002';
	end if;
	return public.qorpera_phone_call_json(v_call);
end $$;
revoke all on function public.qorpera_get_phone_call(jsonb, uuid) from public, anon, authenticated, qorpera_phone_bridge;
grant execute on function public.qorpera_get_phone_call(jsonb, uuid) to service_role;

create function public.qorpera_claim_queued_phone_calls(p_limit integer, p_lease_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_limit integer := least(greatest(coalesce(p_limit, 10), 1), 50);
	v_now timestamptz := clock_timestamp();
	v_rows jsonb;
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	if p_lease_id is null then
		raise exception 'lease id is required' using errcode = '22023';
	end if;
	update public.qorpera_phone_calls
	set status = 'ended',
		outcome = 'failed',
		end_reason = 'failed',
		lease_id = null,
		lease_expires_at = null,
		failure_message = coalesce(failure_message, 'Exceeded maximum dial attempts'),
		ended_at = coalesce(ended_at, v_now),
		duration_ms = coalesce(duration_ms, 0),
		updated_at = v_now
	where status = 'queued'
		and attempt_count >= 3
		and (lease_expires_at is null or lease_expires_at <= v_now);
	with claimed as (
		select call_id
		from public.qorpera_phone_calls
		where status = 'queued'
			and attempt_count < 3
			and next_attempt_at <= v_now
			and (lease_expires_at is null or lease_expires_at <= v_now)
		order by next_attempt_at, created_at
		limit v_limit
		for update skip locked
	),
	updated as (
		update public.qorpera_phone_calls as call
		set lease_id = p_lease_id,
			lease_expires_at = v_now + interval '2 minutes',
			attempt_count = call.attempt_count + 1,
			updated_at = v_now
		from claimed
		where call.call_id = claimed.call_id
		returning call.*
	)
	select coalesce(jsonb_agg(jsonb_build_object(
		'callId', call.call_id,
		'companyId', call.profile_id,
		'sessionId', call.session_id,
		'leaseId', call.lease_id,
		'attemptCount', call.attempt_count,
		'toE164', call.to_e164,
		'toDisplay', call.to_display,
		'calleeName', call.callee_name,
		'calleeKind', call.callee_kind,
		'agentName', call.agent_name,
		'purpose', call.purpose,
		'instructions', call.instructions,
		'voiceProvider', call.voice_provider,
		'voiceName', call.voice_name,
		'language', call.language
	)), '[]'::jsonb)
	into v_rows
	from updated as call;
	return v_rows;
end $$;
revoke all on function public.qorpera_claim_queued_phone_calls(integer, uuid) from public, anon, authenticated;
grant execute on function public.qorpera_claim_queued_phone_calls(integer, uuid) to service_role, qorpera_phone_bridge;

create function public.qorpera_phone_call_mark_dialing(
	p_call_id uuid,
	p_lease_id uuid,
	p_provider_call_sid text,
	p_stream_token_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_call public.qorpera_phone_calls%rowtype;
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	update public.qorpera_phone_calls
	set status = 'dialing',
		provider_call_sid = p_provider_call_sid,
		stream_token_hash = p_stream_token_hash,
		lease_id = null,
		lease_expires_at = null,
		updated_at = clock_timestamp()
	where call_id = p_call_id
		and status = 'queued'
		and lease_id = p_lease_id
	returning * into v_call;
	if not found then
		return jsonb_build_object('updated', false);
	end if;
	return jsonb_build_object('updated', true, 'call', public.qorpera_phone_call_json(v_call));
end $$;
revoke all on function public.qorpera_phone_call_mark_dialing(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.qorpera_phone_call_mark_dialing(uuid, uuid, text, text) to service_role, qorpera_phone_bridge;

create function public.qorpera_phone_call_fail_dial(
	p_call_id uuid,
	p_lease_id uuid,
	p_message text,
	p_retryable boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_call public.qorpera_phone_calls%rowtype;
	v_now timestamptz := clock_timestamp();
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	select * into v_call from public.qorpera_phone_calls where call_id = p_call_id and lease_id = p_lease_id for update;
	if not found then
		return jsonb_build_object('updated', false);
	end if;
	if p_retryable and v_call.attempt_count < 3 then
		update public.qorpera_phone_calls
		set lease_id = null,
			lease_expires_at = null,
			failure_message = left(coalesce(p_message, ''), 1000),
			next_attempt_at = v_now + (interval '15 seconds' * v_call.attempt_count),
			updated_at = v_now
		where call_id = p_call_id
		returning * into v_call;
	else
		update public.qorpera_phone_calls
		set status = 'ended',
			outcome = 'failed',
			end_reason = 'failed',
			lease_id = null,
			lease_expires_at = null,
			failure_message = left(coalesce(p_message, ''), 1000),
			ended_at = v_now,
			duration_ms = 0,
			updated_at = v_now
		where call_id = p_call_id
		returning * into v_call;
	end if;
	return jsonb_build_object('updated', true, 'call', public.qorpera_phone_call_json(v_call));
end $$;
revoke all on function public.qorpera_phone_call_fail_dial(uuid, uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.qorpera_phone_call_fail_dial(uuid, uuid, text, boolean) to service_role, qorpera_phone_bridge;

create function public.qorpera_phone_call_verify_stream_token(
	p_call_id uuid,
	p_stream_token_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_call public.qorpera_phone_calls%rowtype;
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	select * into v_call
	from public.qorpera_phone_calls
	where call_id = p_call_id
		and stream_token_hash = p_stream_token_hash
		and status in ('dialing', 'in_progress');
	if not found then
		return null;
	end if;
	return jsonb_build_object(
		'callId', v_call.call_id,
		'companyId', v_call.profile_id,
		'sessionId', v_call.session_id,
		'providerCallSid', v_call.provider_call_sid,
		'agentName', v_call.agent_name,
		'calleeName', v_call.callee_name,
		'calleeKind', v_call.callee_kind,
		'toE164', v_call.to_e164,
		'toDisplay', v_call.to_display,
		'purpose', v_call.purpose,
		'instructions', v_call.instructions,
		'voiceProvider', v_call.voice_provider,
		'voiceName', v_call.voice_name,
		'language', v_call.language,
		'transferAvailable', v_call.transfer_available,
		'transferToE164', v_call.transfer_to_e164,
		'transferToDisplay', v_call.transfer_to_display,
		'transferTargetName', v_call.transfer_target_name
	);
end $$;
revoke all on function public.qorpera_phone_call_verify_stream_token(uuid, text) from public, anon, authenticated;
grant execute on function public.qorpera_phone_call_verify_stream_token(uuid, text) to service_role, qorpera_phone_bridge;

create function public.qorpera_phone_call_update_status(
	p_call_id uuid,
	p_status text,
	p_outcome text default null,
	p_end_reason text default null,
	p_conversation_id text default null,
	p_duration_ms integer default null,
	p_summary text default null,
	p_failure_message text default null,
	p_live_transcript text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_call public.qorpera_phone_calls%rowtype;
	v_now timestamptz := clock_timestamp();
	v_was_ended boolean;
	v_next_outcome text;
	v_next_end_reason text;
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	select * into v_call from public.qorpera_phone_calls where call_id = p_call_id for update;
	if not found then
		return null;
	end if;
	v_was_ended := v_call.status = 'ended';
	v_next_outcome := case
		when v_was_ended then coalesce(v_call.outcome, p_outcome)
		else coalesce(p_outcome, v_call.outcome)
	end;
	v_next_end_reason := case
		when v_was_ended or v_call.end_reason is not null then coalesce(v_call.end_reason, p_end_reason)
		else coalesce(p_end_reason, v_call.end_reason)
	end;
	update public.qorpera_phone_calls
	set status = case when v_was_ended then 'ended' else coalesce(p_status, v_call.status) end,
		outcome = v_next_outcome,
		end_reason = v_next_end_reason,
		provider_conversation_id = coalesce(p_conversation_id, v_call.provider_conversation_id),
		connected_at = case
			when v_call.connected_at is not null then v_call.connected_at
			when p_status = 'in_progress' then v_now
			else null
		end,
		ended_at = case
			when v_call.ended_at is not null then v_call.ended_at
			when p_status = 'ended' then v_now
			else null
		end,
		duration_ms = coalesce(
			p_duration_ms,
			v_call.duration_ms,
			case
				when p_status = 'ended' and v_call.connected_at is not null
				then greatest(0, floor(extract(epoch from (v_now - v_call.connected_at)) * 1000)::integer)
				when p_status = 'ended' then 0
				else null
			end
		),
		summary = coalesce(left(p_summary, 4000), v_call.summary),
		failure_message = coalesce(left(p_failure_message, 1000), v_call.failure_message),
		live_transcript = coalesce(p_live_transcript, v_call.live_transcript),
		recording_status = case
			when p_status = 'ended' and v_call.recording_status is null
				and (v_next_outcome = 'answered' or v_call.connected_at is not null)
			then 'processing'
			else v_call.recording_status
		end,
		recording_since_at = case
			when p_status = 'ended' and v_call.recording_since_at is null
				and (v_next_outcome = 'answered' or v_call.connected_at is not null)
			then v_now
			else v_call.recording_since_at
		end,
		updated_at = v_now
	where call_id = p_call_id
	returning * into v_call;
	if v_call.status = 'ended' then
		update public.qorpera_phone_call_questions
		set state = 'ended'
		where call_id = p_call_id and state = 'open';
		update public.qorpera_phone_call_context_requests
		set status = 'expired'
		where call_id = p_call_id and status = 'pending';
	end if;
	return public.qorpera_phone_call_json(v_call);
end $$;
revoke all on function public.qorpera_phone_call_update_status(uuid, text, text, text, text, integer, text, text, text) from public, anon, authenticated;
grant execute on function public.qorpera_phone_call_update_status(uuid, text, text, text, text, integer, text, text, text) to service_role, qorpera_phone_bridge;

create function public.qorpera_phone_call_append_event(
	p_call_id uuid,
	p_kind text,
	p_speaker text default null,
	p_action text default null,
	p_text text default null,
	p_keys text default null,
	p_result text default null,
	p_question_id uuid default null,
	p_target_name text default null,
	p_at_ms bigint default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_call public.qorpera_phone_calls%rowtype;
	v_seq integer;
	v_at_ms bigint := coalesce(p_at_ms, floor(extract(epoch from clock_timestamp()) * 1000)::bigint);
	v_ev public.qorpera_phone_call_events%rowtype;
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	select * into v_call from public.qorpera_phone_calls where call_id = p_call_id for update;
	if not found then
		return null;
	end if;
	select coalesce(max(seq), 0) + 1 into v_seq from public.qorpera_phone_call_events where call_id = p_call_id;
	insert into public.qorpera_phone_call_events (
		call_id, profile_id, session_id, seq, kind, speaker, action, text, keys, result, question_id, target_name, at_ms
	) values (
		v_call.call_id, v_call.profile_id, v_call.session_id, v_seq, p_kind, p_speaker, p_action,
		left(p_text, 4000), p_keys, p_result, p_question_id, left(p_target_name, 160), v_at_ms
	) returning * into v_ev;
	return jsonb_strip_nulls(jsonb_build_object(
		'eventId', v_ev.event_id,
		'seq', v_ev.seq,
		'kind', v_ev.kind,
		'speaker', v_ev.speaker,
		'action', v_ev.action,
		'text', v_ev.text,
		'keys', v_ev.keys,
		'result', v_ev.result,
		'questionId', v_ev.question_id,
		'targetName', v_ev.target_name,
		'atMs', v_ev.at_ms
	));
end $$;
revoke all on function public.qorpera_phone_call_append_event(uuid, text, text, text, text, text, text, uuid, text, bigint) from public, anon, authenticated;
grant execute on function public.qorpera_phone_call_append_event(uuid, text, text, text, text, text, text, uuid, text, bigint) to service_role, qorpera_phone_bridge;

create function public.qorpera_phone_call_ask_question(
	p_call_id uuid,
	p_asked_by text,
	p_prompt text,
	p_placeholder text default null,
	p_prefill text default null,
	p_timeout_seconds integer default 45
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_call public.qorpera_phone_calls%rowtype;
	v_question public.qorpera_phone_call_questions%rowtype;
	v_timeout integer := least(greatest(coalesce(p_timeout_seconds, 45), 10), 180);
	v_now timestamptz := clock_timestamp();
	v_seq integer;
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	select * into v_call from public.qorpera_phone_calls where call_id = p_call_id for update;
	if not found or v_call.status = 'ended' then
		return null;
	end if;
	insert into public.qorpera_phone_call_questions (
		call_id, profile_id, session_id, asked_by, prompt, placeholder, prefill, deadline_at, created_at
	) values (
		v_call.call_id, v_call.profile_id, v_call.session_id,
		left(coalesce(nullif(btrim(p_asked_by), ''), coalesce(v_call.callee_name, v_call.to_display)), 160),
		left(btrim(p_prompt), 500),
		nullif(left(btrim(coalesce(p_placeholder, '')), 160), ''),
		nullif(left(btrim(coalesce(p_prefill, '')), 500), ''),
		v_now + make_interval(secs => v_timeout),
		v_now
	) returning * into v_question;
	select coalesce(max(seq), 0) + 1 into v_seq from public.qorpera_phone_call_events where call_id = p_call_id;
	insert into public.qorpera_phone_call_events (call_id, profile_id, session_id, seq, kind, action, question_id, at_ms)
	values (v_call.call_id, v_call.profile_id, v_call.session_id, v_seq, 'action', 'asked', v_question.question_id, floor(extract(epoch from v_now) * 1000)::bigint);
	return jsonb_build_object(
		'questionId', v_question.question_id,
		'deadlineAtMs', floor(extract(epoch from v_question.deadline_at) * 1000)::bigint,
		'state', v_question.state
	);
end $$;
revoke all on function public.qorpera_phone_call_ask_question(uuid, text, text, text, text, integer) from public, anon, authenticated;
grant execute on function public.qorpera_phone_call_ask_question(uuid, text, text, text, text, integer) to service_role, qorpera_phone_bridge;

create function public.qorpera_phone_call_poll_question(p_question_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_q public.qorpera_phone_call_questions%rowtype;
	v_call_status text;
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	select * into v_q from public.qorpera_phone_call_questions where question_id = p_question_id for update;
	if not found then
		return null;
	end if;
	if v_q.state = 'open' then
		select status into v_call_status from public.qorpera_phone_calls where call_id = v_q.call_id;
		if v_call_status = 'ended' then
			update public.qorpera_phone_call_questions set state = 'ended' where question_id = p_question_id returning * into v_q;
		elsif clock_timestamp() >= v_q.deadline_at then
			update public.qorpera_phone_call_questions set state = 'timed_out' where question_id = p_question_id returning * into v_q;
		end if;
	end if;
	return jsonb_strip_nulls(jsonb_build_object(
		'questionId', v_q.question_id,
		'state', v_q.state,
		'answer', v_q.answer
	));
end $$;
revoke all on function public.qorpera_phone_call_poll_question(uuid) from public, anon, authenticated;
grant execute on function public.qorpera_phone_call_poll_question(uuid) to service_role, qorpera_phone_bridge;

create function public.qorpera_phone_call_request_context(
	p_call_id uuid,
	p_context text,
	p_timeout_seconds integer default 60
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_call public.qorpera_phone_calls%rowtype;
	v_req public.qorpera_phone_call_context_requests%rowtype;
	v_timeout integer := least(greatest(coalesce(p_timeout_seconds, 60), 10), 180);
	v_now timestamptz := clock_timestamp();
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	select * into v_call from public.qorpera_phone_calls where call_id = p_call_id for update;
	if not found or v_call.status = 'ended' then
		return null;
	end if;
	insert into public.qorpera_phone_call_context_requests (
		call_id, profile_id, session_id, destination, context, deadline_at, created_at
	) values (
		v_call.call_id, v_call.profile_id, v_call.session_id,
		coalesce(v_call.callee_name, v_call.to_display),
		left(btrim(p_context), 500),
		v_now + make_interval(secs => v_timeout),
		v_now
	) returning * into v_req;
	return jsonb_build_object(
		'requestId', v_req.request_id,
		'deadlineAtMs', floor(extract(epoch from v_req.deadline_at) * 1000)::bigint,
		'status', v_req.status
	);
end $$;
revoke all on function public.qorpera_phone_call_request_context(uuid, text, integer) from public, anon, authenticated;
grant execute on function public.qorpera_phone_call_request_context(uuid, text, integer) to service_role, qorpera_phone_bridge;

create function public.qorpera_phone_call_poll_context(p_request_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_req public.qorpera_phone_call_context_requests%rowtype;
	v_call_status text;
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	select * into v_req from public.qorpera_phone_call_context_requests where request_id = p_request_id for update;
	if not found then
		return null;
	end if;
	if v_req.status = 'pending' then
		select status into v_call_status from public.qorpera_phone_calls where call_id = v_req.call_id;
		if v_call_status = 'ended' or clock_timestamp() >= v_req.deadline_at then
			update public.qorpera_phone_call_context_requests set status = 'expired' where request_id = p_request_id returning * into v_req;
		end if;
	end if;
	return jsonb_strip_nulls(jsonb_build_object(
		'requestId', v_req.request_id,
		'status', v_req.status,
		'context', coalesce(v_req.approved_context, v_req.context)
	));
end $$;
revoke all on function public.qorpera_phone_call_poll_context(uuid) from public, anon, authenticated;
grant execute on function public.qorpera_phone_call_poll_context(uuid) to service_role, qorpera_phone_bridge;

create function public.qorpera_phone_call_poll_control(p_call_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_call public.qorpera_phone_calls%rowtype;
	v_control text;
	v_target_e164 text;
	v_target_name text;
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	select * into v_call from public.qorpera_phone_calls where call_id = p_call_id for update;
	if not found or v_call.pending_control is null or v_call.pending_control = 'retry_recording' then
		return null;
	end if;
	v_control := v_call.pending_control;
	v_target_e164 := v_call.pending_control_target_e164;
	v_target_name := v_call.pending_control_target_name;
	update public.qorpera_phone_calls
	set pending_control = null,
		pending_control_requested_at = null,
		pending_control_target_e164 = null,
		pending_control_target_name = null,
		updated_at = clock_timestamp()
	where call_id = p_call_id;
	return jsonb_strip_nulls(jsonb_build_object(
		'callId', v_call.call_id,
		'providerCallSid', v_call.provider_call_sid,
		'control', v_control,
		'targetE164', v_target_e164,
		'targetName', v_target_name
	));
end $$;
revoke all on function public.qorpera_phone_call_poll_control(uuid) from public, anon, authenticated;
grant execute on function public.qorpera_phone_call_poll_control(uuid) to service_role, qorpera_phone_bridge;

create function public.qorpera_claim_phone_call_controls(p_limit integer default 20)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 50);
	v_now timestamptz := clock_timestamp();
	v_rows jsonb;
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	with claimed as (
		select
			call_id,
			profile_id,
			provider_call_sid,
			recording_sid,
			pending_control,
			pending_control_target_e164,
			pending_control_target_name
		from public.qorpera_phone_calls
		where pending_control is not null
			and (pending_control_not_before is null or pending_control_not_before <= v_now)
			and (
				status in ('queued', 'dialing')
				or pending_control = 'retry_recording'
			)
		order by pending_control_requested_at
		limit v_limit
		for update skip locked
	),
	updated as (
		update public.qorpera_phone_calls as call
		set pending_control = null,
			pending_control_requested_at = null,
			pending_control_not_before = null,
			pending_control_attempts = call.pending_control_attempts + 1,
			pending_control_target_e164 = null,
			pending_control_target_name = null,
			updated_at = v_now
		from claimed
		where call.call_id = claimed.call_id
		returning
			claimed.call_id,
			claimed.profile_id,
			claimed.provider_call_sid,
			claimed.recording_sid,
			claimed.pending_control,
			claimed.pending_control_target_e164,
			claimed.pending_control_target_name
	)
	select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
		'callId', u.call_id,
		'companyId', u.profile_id,
		'providerCallSid', u.provider_call_sid,
		'recordingSid', u.recording_sid,
		'control', u.pending_control,
		'targetE164', u.pending_control_target_e164,
		'targetName', u.pending_control_target_name
	))), '[]'::jsonb)
	into v_rows
	from updated as u;
	return v_rows;
end $$;
revoke all on function public.qorpera_claim_phone_call_controls(integer) from public, anon, authenticated;
grant execute on function public.qorpera_claim_phone_call_controls(integer) to service_role, qorpera_phone_bridge;

create function public.qorpera_requeue_phone_call_control(
	p_call_id uuid,
	p_control text,
	p_target_e164 text default null,
	p_target_name text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_call public.qorpera_phone_calls%rowtype;
	v_now timestamptz := clock_timestamp();
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	if p_control not in ('hang_up', 'transfer', 'retry_recording') then
		raise exception 'invalid phone call control' using errcode = '22023';
	end if;
	select * into v_call from public.qorpera_phone_calls where call_id = p_call_id for update;
	if not found or v_call.pending_control is not null then
		return jsonb_build_object('requeued', false);
	end if;
	if p_control <> 'retry_recording' and v_call.status = 'ended' then
		return jsonb_build_object('requeued', false);
	end if;
	if v_call.pending_control_attempts >= 3 then
		if p_control = 'hang_up' and v_call.status <> 'ended' then
			update public.qorpera_phone_calls
			set status = 'ended',
				outcome = coalesce(outcome, 'failed'),
				end_reason = coalesce(end_reason, 'user_hangup'),
				ended_at = coalesce(ended_at, v_now),
				duration_ms = coalesce(duration_ms, 0),
				updated_at = v_now
			where call_id = p_call_id;
			return jsonb_build_object('requeued', false, 'ended', true);
		end if;
		return jsonb_build_object('requeued', false);
	end if;
	update public.qorpera_phone_calls
	set pending_control = p_control,
		pending_control_requested_at = v_now,
		pending_control_not_before = v_now + (interval '15 seconds' * greatest(1, v_call.pending_control_attempts)),
		pending_control_target_e164 = coalesce(p_target_e164, pending_control_target_e164),
		pending_control_target_name = coalesce(p_target_name, pending_control_target_name),
		updated_at = v_now
	where call_id = p_call_id;
	return jsonb_build_object('requeued', true);
end $$;
revoke all on function public.qorpera_requeue_phone_call_control(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.qorpera_requeue_phone_call_control(uuid, text, text, text) to service_role, qorpera_phone_bridge;

create function public.qorpera_phone_call_update_transfer(
	p_call_id uuid,
	p_state text,
	p_target_name text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_call public.qorpera_phone_calls%rowtype;
	v_prev_state text;
	v_seq integer;
	v_at_ms bigint := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	if p_state not in ('ringing', 'answered', 'failed') then
		raise exception 'invalid transfer state' using errcode = '22023';
	end if;
	select * into v_call from public.qorpera_phone_calls where call_id = p_call_id for update;
	if not found then
		return null;
	end if;
	v_prev_state := v_call.transfer_state;
	update public.qorpera_phone_calls
	set transfer_state = p_state,
		transfer_target_name = coalesce(p_target_name, transfer_target_name),
		end_reason = case when p_state = 'answered' then coalesce(end_reason, 'handed_off') else end_reason end,
		updated_at = clock_timestamp()
	where call_id = p_call_id
	returning * into v_call;
	if p_state in ('answered', 'failed') and v_prev_state is distinct from p_state then
		select coalesce(max(seq), 0) + 1 into v_seq from public.qorpera_phone_call_events where call_id = p_call_id;
		insert into public.qorpera_phone_call_events (
			call_id, profile_id, session_id, seq, kind, action, result, target_name, at_ms
		) values (
			v_call.call_id, v_call.profile_id, v_call.session_id, v_seq, 'action', 'transfer',
			case when p_state = 'answered' then 'handed_off' else 'failed' end,
			v_call.transfer_target_name, v_at_ms
		);
	end if;
	return public.qorpera_phone_call_json(v_call);
end $$;
revoke all on function public.qorpera_phone_call_update_transfer(uuid, text, text) from public, anon, authenticated;
grant execute on function public.qorpera_phone_call_update_transfer(uuid, text, text) to service_role, qorpera_phone_bridge;

create function public.qorpera_phone_call_update_recording(
	p_call_id uuid,
	p_status text,
	p_recording_sid text default null,
	p_storage_path text default null,
	p_mime_type text default null,
	p_peaks jsonb default null,
	p_expires_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_call public.qorpera_phone_calls%rowtype;
	v_now timestamptz := clock_timestamp();
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	if p_status not in ('processing', 'ready', 'unavailable', 'failed') then
		raise exception 'invalid recording status' using errcode = '22023';
	end if;
	update public.qorpera_phone_calls
	set recording_status = p_status,
		recording_sid = coalesce(p_recording_sid, recording_sid),
		recording_storage_path = coalesce(p_storage_path, recording_storage_path),
		recording_mime_type = coalesce(p_mime_type, recording_mime_type),
		recording_peaks = coalesce(p_peaks, recording_peaks),
		recording_since_at = case when p_status = 'processing' then v_now else recording_since_at end,
		recording_expires_at = coalesce(p_expires_at, case when p_status = 'ready' and recording_expires_at is null then v_now + interval '30 days' else recording_expires_at end),
		updated_at = v_now
	where call_id = p_call_id
	returning * into v_call;
	if not found then
		return null;
	end if;
	return public.qorpera_phone_call_json(v_call);
end $$;
revoke all on function public.qorpera_phone_call_update_recording(uuid, text, text, text, text, jsonb, timestamptz) from public, anon, authenticated;
grant execute on function public.qorpera_phone_call_update_recording(uuid, text, text, text, text, jsonb, timestamptz) to service_role, qorpera_phone_bridge;

create function public.qorpera_phone_call_bridge_get(p_call_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
	v_call public.qorpera_phone_calls%rowtype;
begin
	if session_user not in ('postgres', 'service_role', 'qorpera_phone_bridge')
		and auth.role() is distinct from 'service_role' then
		raise exception 'phone bridge authority is required' using errcode = '42501';
	end if;
	select * into v_call from public.qorpera_phone_calls where call_id = p_call_id;
	if not found then
		return null;
	end if;
	return jsonb_strip_nulls(jsonb_build_object(
		'callId', v_call.call_id,
		'companyId', v_call.profile_id,
		'sessionId', v_call.session_id,
		'providerCallSid', v_call.provider_call_sid,
		'status', v_call.status,
		'outcome', v_call.outcome,
		'recordingSid', v_call.recording_sid,
		'transferToE164', v_call.transfer_to_e164,
		'transferTargetName', v_call.transfer_target_name
	));
end $$;
revoke all on function public.qorpera_phone_call_bridge_get(uuid) from public, anon, authenticated;
grant execute on function public.qorpera_phone_call_bridge_get(uuid) to service_role, qorpera_phone_bridge;

grant usage on schema public to qorpera_phone_bridge;

insert into public.qorpera_native_host_calls(name, scope) values
	('qorpera_check_phone_call_terms', 'binding'),
	('qorpera_record_phone_call_terms_acceptance', 'binding'),
	('qorpera_place_phone_call', 'binding'),
	('qorpera_get_phone_call', 'binding');

create function pg_temp.phone_calls_patch(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare
	v_definition text := pg_get_functiondef(p_target);
	v_found integer;
begin
	v_found := (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old);
	if v_found <> 1 then
		raise exception '20260930947000 anchor found % time(s) in %, expected 1', v_found, p_target;
	end if;
	execute replace(v_definition, p_old, p_new);
end $$;

select pg_temp.phone_calls_patch(
	'public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure,
	$old$'coding_report_progress',$old$,
	$new$'coding_report_progress','place_phone_call','read_phone_call',$new$
);
