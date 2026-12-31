set local lock_timeout = '3s';

create function public.qorpera_phone_calls_available()
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare v_there boolean;
begin
	if to_regclass('vault.decrypted_secrets') is null then return false; end if;
	execute 'select exists (select 1 from vault.decrypted_secrets where name = ''qorpera_phone_call_dispatch_key'' and nullif(btrim(decrypted_secret), '''') is not null)'
	into v_there;
	return v_there;
end $$;
revoke all on function public.qorpera_phone_calls_available() from public, anon, authenticated, service_role;
grant execute on function public.qorpera_phone_calls_available() to service_role;
insert into public.qorpera_native_host_calls(name, scope) values
	('qorpera_phone_calls_available', 'none');

create function public.qorpera_end_untaken_phone_calls()
returns integer language plpgsql security definer set search_path = '' as $$
declare
	v_now constant timestamptz := clock_timestamp();
	v_ended integer;
begin
	update public.qorpera_phone_calls set status = 'ended', outcome = 'failed', end_reason = 'failed', lease_id = null, lease_expires_at = null,
		failure_message = coalesce(failure_message, 'The call could not be placed within ten minutes, so nobody was called'),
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
		('public.qorpera_check_phone_call_terms(jsonb,uuid)'::regprocedure,
			$old$	v_run := public.qorpera_native_tool_locked_run(p_binding);
$old$,
			$new$	v_run := public.qorpera_native_tool_locked_run(p_binding);
	if not public.qorpera_phone_calls_available() then
		raise exception 'Phone calls cannot be placed here yet' using errcode = '0A000'; end if;
$new$),
		('public.qorpera_place_phone_call(jsonb,text,uuid,jsonb)'::regprocedure,
			$old$	if jsonb_typeof(p_request) is distinct from 'object' then$old$,
			$new$	if not public.qorpera_phone_calls_available() then
		raise exception 'Phone calls cannot be placed here yet' using errcode = '0A000'; end if;
	if jsonb_typeof(p_request) is distinct from 'object' then$new$),
		('public.qorpera_claim_queued_phone_calls(integer,uuid)'::regprocedure,
			$old$	update public.qorpera_phone_calls
	set status = 'ended',$old$,
			$new$	perform public.qorpera_end_untaken_phone_calls();
	update public.qorpera_phone_calls
	set status = 'ended',$new$)) as edit(function, old, new) loop
		v_definition := pg_get_functiondef(v_edit.function);
		if (length(v_definition) - length(replace(v_definition, v_edit.old, ''))) / length(v_edit.old) <> 1 then
			raise exception '20261001511000 anchor differs in %', v_edit.function; end if;
		execute replace(v_definition, v_edit.old, v_edit.new);
	end loop;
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
