set local lock_timeout = '3s';

create function public.qorpera_platform_has_key(p_name text)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare v_there boolean;
begin
	if to_regclass('vault.decrypted_secrets') is null then return false; end if;
	execute 'select exists (select 1 from vault.decrypted_secrets where name = $1 and nullif(btrim(decrypted_secret), '''') is not null)'
	into v_there using p_name;
	return v_there;
end $$;
revoke all on function public.qorpera_platform_has_key(text) from public, anon, authenticated, service_role;

create function public.qorpera_phone_call_tools(p_binding jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_company uuid;
	v_place boolean := public.qorpera_platform_has_key('qorpera_phone_call_dispatch_key');
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Which phone tools a run has is the runtime''s to ask' using errcode = '42501'; end if;
	v_company := (public.qorpera_describe_native_tool_authority(p_binding) #>> '{identity,companyId}')::uuid;
	return jsonb_build_object('schema', 'qorpera.phone-call-tools/v1', 'place', v_place,
		'read', v_place or exists (select 1 from public.qorpera_phone_calls as placed where placed.profile_id = v_company));
end $$;
revoke all on function public.qorpera_phone_call_tools(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.qorpera_phone_call_tools(jsonb) to service_role;
insert into public.qorpera_native_host_calls(name, scope) values
	('qorpera_phone_call_tools', 'binding');

create function public.qorpera_end_untaken_phone_calls()
returns integer language plpgsql security definer set search_path = '' as $$
declare
	v_now constant timestamptz := clock_timestamp();
	v_ended integer;
begin
	update public.qorpera_phone_calls set status = 'ended', outcome = 'failed', end_reason = 'failed', lease_id = null, lease_expires_at = null,
		failure_message = coalesce(failure_message, 'The call could not be placed within ten minutes'
			|| case when attempt_count = 0 then ', so nobody was called' else '' end),
		ended_at = v_now, duration_ms = 0, updated_at = v_now
	where status = 'queued' and created_at < v_now - interval '10 minutes' and (lease_expires_at is null or lease_expires_at <= v_now);
	get diagnostics v_ended = row_count;
	return v_ended;
end $$;
revoke all on function public.qorpera_end_untaken_phone_calls() from public, anon, authenticated, service_role;

do $patch$
declare
	v_edit record;
	v_definition text;
begin
	for v_edit in select * from (values
		('public.qorpera_place_phone_call(jsonb,text,uuid,jsonb)'::regprocedure,
			$old$	if jsonb_typeof(p_request) is distinct from 'object' then$old$,
			$new$	if not public.qorpera_platform_has_key('qorpera_phone_call_dispatch_key') then
		raise exception 'Phone calls cannot be placed here yet' using errcode = '0A000'; end if;
	if jsonb_typeof(p_request) is distinct from 'object' then$new$),
		('public.qorpera_claim_queued_phone_calls(integer,uuid)'::regprocedure,
			$old$	update public.qorpera_phone_calls
	set status = 'ended',$old$,
			$new$	perform public.qorpera_end_untaken_phone_calls();
	update public.qorpera_phone_calls
	set status = 'ended',$new$),
		('public.qorpera_company_good_will(uuid)'::regprocedure,
			$old$		'canAddCard', v_role = 'owner',$old$,
			$new$		'canAddCard', v_role = 'owner',
		'cardsOpen', exists (select 1 from public.qorpera_computer_hour_billing_keys as billing_key where billing_key.revoked_at is null)
			and (public.qorpera_computer_billing_open(auth.uid(), true) or public.qorpera_computer_billing_open(auth.uid(), false)),$new$)) as edit(function, old, new) loop
		v_definition := pg_get_functiondef(v_edit.function);
		if (length(v_definition) - length(replace(v_definition, v_edit.old, ''))) / length(v_edit.old) <> 1 then
			raise exception '20261001511000 anchor differs in %', v_edit.function; end if;
		execute replace(v_definition, v_edit.old, v_edit.new);
	end loop;

	v_definition := pg_get_functiondef('public.qorpera_check_phone_call_terms(jsonb,uuid)'::regprocedure);
	if strpos(v_definition, 'p_user_id uuid DEFAULT NULL::uuid)') = 0
		or strpos(v_definition, E'\tv_run := public.qorpera_native_tool_locked_run(p_binding);\n') = 0 then
		raise exception '20261001511000 anchor differs in qorpera_check_phone_call_terms'; end if;
	drop function public.qorpera_check_phone_call_terms(jsonb, uuid);
	execute replace(replace(v_definition, 'p_user_id uuid DEFAULT NULL::uuid)', 'p_user_id uuid DEFAULT NULL::uuid, p_call_id text DEFAULT NULL::text)'),
		E'\tv_run := public.qorpera_native_tool_locked_run(p_binding);\n', $new$	v_run := public.qorpera_native_tool_locked_run(p_binding);
	if not public.qorpera_platform_has_key('qorpera_phone_call_dispatch_key') and not exists (select 1 from public.qorpera_phone_calls as placed
		where placed.profile_id = v_run.profile_id and placed.call_idempotency_key = p_call_id) then
		raise exception 'Phone calls cannot be placed here yet' using errcode = '0A000'; end if;
$new$);
	revoke all on function public.qorpera_check_phone_call_terms(jsonb, uuid, text) from public, anon, authenticated, service_role;
	grant execute on function public.qorpera_check_phone_call_terms(jsonb, uuid, text) to service_role;
end $patch$;

do $$
begin
	if to_regnamespace('cron') is null or to_regprocedure('cron.schedule(text,text,text)') is null then
		raise notice 'Untaken phone calls are not ended by a job: pg_cron is not installed here';
		return;
	end if;
	begin
		perform cron.schedule('qorpera-phone-calls-untaken', '* * * * *', 'select public.qorpera_end_untaken_phone_calls()');
	exception when others then
		raise warning 'Untaken phone calls are not ended by a job (%): % may not use pg_cron', sqlerrm, current_user;
	end;
end $$;
