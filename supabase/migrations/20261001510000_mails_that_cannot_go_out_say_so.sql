set local lock_timeout = '3s';

create table public.qorpera_platform_mails (
	mail text primary key check (mail in ('invitation', 'login')),
	called_at timestamptz,
	trouble text check (trouble in ('no_address', 'address_outside', 'no_key', 'not_called', 'not_taken')),
	since timestamptz,
	check ((trouble is null) = (since is null))
);
insert into public.qorpera_platform_mails(mail) values ('invitation'), ('login');
alter table public.qorpera_platform_mails enable row level security;
revoke all on public.qorpera_platform_mails from public, anon, authenticated, service_role;
comment on table public.qorpera_platform_mails is
	'20261001510000: whether the platform''s own mails can be handed to their Edge Function. trouble is what stands in the way '
	'since then, until the function takes a mail again. called_at is the first call that the function has not answered.';

create function public.qorpera_function_address(p_project_url text, p_function text)
returns text language sql immutable set search_path = '' as $$
	-- WHY: a key goes with the call, so plain http is only for the stack's own gateway; INVITATION-EMAIL.md says what to look at first.
	select rtrim(p_project_url, '/') || '/functions/v1/' || p_function
	where p_project_url ~ '^(https://[^[:space:]]+|http://(api-gw|localhost|127\.0\.0\.1)(:[0-9]{1,5})?/*)$'
$$;

create function public.qorpera_mail_not_handed_over()
returns text language sql immutable set search_path = '' as $$ select 'Qorpera cannot send this email right now.' $$;

create function public.qorpera_call_mail_function(p_mail text)
returns text language plpgsql security definer set search_path = '' as $$
declare
	v_url text;
	v_key text;
	v_address text;
begin
	if to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null or to_regclass('vault.decrypted_secrets') is null then
		return 'no_sender'; end if;
	execute 'select (select decrypted_secret from vault.decrypted_secrets where name = ''qorpera_project_url'' limit 1),
		(select decrypted_secret from vault.decrypted_secrets where name = ''qorpera_invitation_worker_key'' limit 1)' into v_url, v_key;
	if nullif(btrim(v_url), '') is null then return 'no_address'; end if;
	v_address := public.qorpera_function_address(v_url, case p_mail when 'login' then 'login-mail' else 'profile-invitation-email' end);
	if v_address is null then return 'address_outside'; end if;
	if nullif(btrim(v_key), '') is null then return 'no_key'; end if;
	execute 'select net.http_post(url := $1, body := ''{}''::jsonb, headers := $2, timeout_milliseconds := 60000)'
	using v_address, jsonb_build_object('content-type', 'application/json', 'apikey', v_key);
	return null;
exception when others then
	return 'not_called';
end $$;

create function public.qorpera_note_mail_trouble(p_mail text, p_trouble text)
returns void language plpgsql security definer set search_path = '' as $$
begin
	update public.qorpera_platform_mails set trouble = p_trouble, since = clock_timestamp()
	where mail = p_mail and trouble is distinct from p_trouble;
	if found then raise warning 'Qorpera cannot send its % mails (%): see supabase/INVITATION-EMAIL.md', p_mail, p_trouble; end if;
end $$;

create function public.qorpera_mail_function_took(p_mail text)
returns void language sql security definer set search_path = '' as $$
	update public.qorpera_platform_mails set called_at = null, trouble = null, since = null
	where mail = p_mail and (called_at is not null or trouble is not null)
$$;

create function public.qorpera_hand_over_mails(p_mail text)
returns text language plpgsql security definer set search_path = '' as $$
declare
	v_trouble text := public.qorpera_call_mail_function(p_mail);
	v_called_at timestamptz;
begin
	if v_trouble = 'no_sender' then return null; end if;
	if v_trouble is null then
		update public.qorpera_platform_mails set called_at = coalesce(called_at, clock_timestamp()) where mail = p_mail returning called_at into v_called_at;
		if v_called_at > clock_timestamp() - interval '3 minutes' then return null; end if;
		v_trouble := 'not_taken';
	end if;
	perform public.qorpera_note_mail_trouble(p_mail, v_trouble);
	return v_trouble;
end $$;

create or replace function public.qorpera_profile_invitation_email_kick()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_lock_timeout text := current_setting('lock_timeout');
	v_said text := coalesce(current_setting('qorpera.invitation_email_kicked', true), '');
begin
	if v_said = 'yes' then return null; end if;
	begin
		perform set_config('lock_timeout', '50ms', true);
		if v_said = '' then
			v_said := coalesce(nullif(public.qorpera_call_mail_function('invitation'), 'no_sender'), 'yes');
			perform set_config('qorpera.invitation_email_kicked', v_said, true);
			if v_said <> 'yes' then perform public.qorpera_note_mail_trouble('invitation', v_said); end if;
		end if;
		if v_said <> 'yes' then
			update public.qorpera_profile_invitation_deliveries set status = 'failed', last_error = public.qorpera_mail_not_handed_over(),
				updated_at = clock_timestamp() where invitation_id = new.invitation_id and status = 'pending';
		end if;
		perform set_config('lock_timeout', v_lock_timeout, true);
	exception when others then
		null;
	end;
	return null;
end $$;

create function public.qorpera_invitation_mail_tick()
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_trouble text;
begin
	if not exists (select 1 from public.qorpera_profile_invitation_deliveries as delivery
		join public.qorpera_profile_invitations as invitation on invitation.id = delivery.invitation_id
		where invitation.expires_at > clock_timestamp() and (
			delivery.status in ('pending', 'retrying') and delivery.next_attempt_at <= clock_timestamp()
			or delivery.status = 'delivering' and delivery.lease_expires_at <= clock_timestamp()
			or delivery.status = 'failed' and delivery.last_error = public.qorpera_mail_not_handed_over()
				and invitation.created_at > clock_timestamp() - interval '7 days')) then return false; end if;
	v_trouble := public.qorpera_hand_over_mails('invitation');
	if v_trouble is not null then
		update public.qorpera_profile_invitation_deliveries as delivery set status = 'failed', last_error = public.qorpera_mail_not_handed_over(),
			updated_at = clock_timestamp()
		from public.qorpera_profile_invitations as invitation where invitation.id = delivery.invitation_id and invitation.expires_at > clock_timestamp()
			and delivery.status in ('pending', 'retrying') and delivery.next_attempt_at <= clock_timestamp()
			and (v_trouble <> 'not_taken' or delivery.updated_at < clock_timestamp() - interval '3 minutes');
	end if;
	return true;
end $$;

create function public.qorpera_requeue_held_invitation_mails()
returns void language plpgsql security definer set search_path = '' as $$
begin
	perform set_config('qorpera.invitation_email_kicked', 'yes', true);
	update public.qorpera_profile_invitation_deliveries as delivery
	set status = 'pending', next_attempt_at = statement_timestamp(), last_error = null, updated_at = clock_timestamp()
	from public.qorpera_profile_invitations as invitation
	where invitation.id = delivery.invitation_id and delivery.status = 'failed' and delivery.last_error = public.qorpera_mail_not_handed_over()
		and invitation.created_at > clock_timestamp() - interval '7 days' and invitation.expires_at > clock_timestamp();
end $$;

-- WHY: a mail nobody could send may be months old by the time one can, so from here on only what is younger than a week goes out by itself.
update public.qorpera_profile_invitation_deliveries set status = 'failed', last_error = public.qorpera_mail_not_handed_over()
where status in ('pending', 'retrying');

do $patch$
declare
	v_edit record;
	v_definition text;
begin
	for v_edit in select * from (values
		('public.qorpera_claim_profile_invitation_deliveries(integer,uuid)'::regprocedure,
			$old$	with doomed as materialized ($old$,
			$new$	perform public.qorpera_mail_function_took('invitation');
	perform public.qorpera_requeue_held_invitation_mails();
	with doomed as materialized ($new$),
		('public.qorpera_claim_login_mails(integer,uuid,interval)'::regprocedure,
			$old$	if not public.qorpera_login_mails_enabled()$old$,
			$new$	perform public.qorpera_mail_function_took('login');
	if not public.qorpera_login_mails_enabled()$new$)) as edit(function, old, new) loop
		v_definition := pg_get_functiondef(v_edit.function);
		if (length(v_definition) - length(replace(v_definition, v_edit.old, ''))) / length(v_edit.old) <> 1 then
			raise exception '20261001510000 anchor differs in %', v_edit.function; end if;
		execute replace(v_definition, v_edit.old, v_edit.new);
	end loop;
	for v_edit in select * from (values ('public.qorpera_mail_outbox_kick()'::regprocedure, 'mail-outbox'),
		('public.qorpera_phone_call_dispatch_kick()'::regprocedure, 'phone-call-dispatch')) as edit(function, name) loop
		v_definition := pg_get_functiondef(v_edit.function);
		if strpos(v_definition, 'v_url like ''https://%'' then') = 0 or strpos(v_definition, 'rtrim(v_url, ''/'') || ''/functions/v1/' || v_edit.name || '''') = 0 then
			raise exception '20261001510000 anchor differs in %', v_edit.function; end if;
		execute replace(replace(v_definition, 'v_url like ''https://%'' then', format('public.qorpera_function_address(v_url, %L) is not null then', v_edit.name)),
			'rtrim(v_url, ''/'') || ''/functions/v1/' || v_edit.name || '''', format('public.qorpera_function_address(v_url, %L)', v_edit.name));
	end loop;
	v_definition := pg_get_functiondef('public.qorpera_login_mail_tick()'::regprocedure);
	if v_definition !~ '\n\tif to_regprocedure\(''net\.http_post.*\n\treturn true;\nend ' then
		raise exception '20261001510000 qorpera_login_mail_tick changed'; end if;
	v_definition := regexp_replace(v_definition, '\n\tif to_regprocedure\(''net\.http_post.*\n\treturn true;\nend ',
		E'\n\tperform public.qorpera_hand_over_mails(''login'');\n\treturn true;\nend ');
	execute replace(v_definition, E'\tv_url text;\n\tv_key text;\n', '');
end $patch$;

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array['public.qorpera_function_address(text,text)', 'public.qorpera_mail_not_handed_over()',
		'public.qorpera_call_mail_function(text)', 'public.qorpera_note_mail_trouble(text,text)', 'public.qorpera_mail_function_took(text)',
		'public.qorpera_hand_over_mails(text)', 'public.qorpera_invitation_mail_tick()', 'public.qorpera_requeue_held_invitation_mails()']::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role', v_function);
	end loop;
	if to_regnamespace('cron') is null or to_regprocedure('cron.schedule(text,text,text)') is null then
		raise notice 'Invitation mails are not scheduled: pg_cron is not installed here';
		return;
	end if;
	begin
		perform cron.unschedule(job.jobid) from cron.job as job where job.jobname = 'qorpera-profile-invitation-email';
		perform cron.schedule('qorpera-invitation-mails', '*/5 * * * *', 'select public.qorpera_invitation_mail_tick()');
	exception when others then
		raise warning 'Invitation mails are not scheduled (%): % may not use pg_cron', sqlerrm, current_user;
	end;
end $$;
