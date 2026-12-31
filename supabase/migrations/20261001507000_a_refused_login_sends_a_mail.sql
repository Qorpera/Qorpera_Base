set local lock_timeout = '3s';

create table public.qorpera_login_mail_settings (
	singleton boolean primary key default true check (singleton),
	enabled boolean not null default false,
	updated_at timestamptz not null default clock_timestamp()
);
insert into public.qorpera_login_mail_settings default values;
comment on table public.qorpera_login_mail_settings is
	'20261001507000: whether the owner of a login gets a mail when it holds check-ins up. Off until an operator turns it on.';

create table public.qorpera_member_app_languages (
	user_id uuid primary key references auth.users(id) on delete cascade,
	language text not null check (language in ('en', 'da')),
	updated_at timestamptz not null default clock_timestamp()
);

create table public.qorpera_login_mails (
	id uuid primary key default extensions.gen_random_uuid(),
	user_id uuid not null references auth.users(id) on delete cascade,
	login uuid not null,
	standstill text not null check (char_length(standstill) between 1 and 200),
	status text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed', 'dropped')),
	attempts smallint not null default 0 check (attempts between 0 and 3),
	next_attempt_at timestamptz not null default clock_timestamp(),
	lease_id uuid,
	lease_expires_at timestamptz,
	provider_message_id text check (char_length(provider_message_id) between 1 and 256),
	last_error text check (char_length(last_error) between 1 and 500),
	created_at timestamptz not null default clock_timestamp(),
	sent_at timestamptz,
	check ((status = 'sending') = (lease_id is not null) and (lease_id is null) = (lease_expires_at is null)),
	check ((status = 'sent') = (sent_at is not null))
);
create index qorpera_login_mails_login on public.qorpera_login_mails(user_id, login, created_at desc);
create index qorpera_login_mails_open on public.qorpera_login_mails(next_attempt_at, id) where status in ('pending', 'sending');
comment on table public.qorpera_login_mails is
	'20261001507000: the mails about a login that holds check-ins up: one for each login a day at most, two for one standstill. '
	'A mail that failed is counted as one and never made again. It keeps no address and no words.';

alter table public.qorpera_login_mail_settings enable row level security;
alter table public.qorpera_member_app_languages enable row level security;
alter table public.qorpera_login_mails enable row level security;
revoke all on public.qorpera_login_mail_settings, public.qorpera_member_app_languages, public.qorpera_login_mails
	from public, anon, authenticated, service_role;

create function public.qorpera_login_mails_enabled()
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select settings.enabled from public.qorpera_login_mail_settings as settings), false)
$$;

create function public.qorpera_tell_app_language(p_language text)
returns void language plpgsql security definer set search_path = '' as $$
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null then
		raise exception 'Sign in to choose a language' using errcode = '42501'; end if;
	if p_language is null or p_language not in ('en', 'da') then
		raise exception 'The language is not one the app has' using errcode = '22023'; end if;
	insert into public.qorpera_member_app_languages as told (user_id, language) values (auth.uid(), p_language)
	on conflict (user_id) do update set language = excluded.language, updated_at = clock_timestamp()
	where told.language <> excluded.language;
end $$;

create function public.qorpera_login_mail_news(p_user_id uuid)
returns table (login uuid, standstill text, news jsonb) language sql stable security definer set search_path = '' as $$
	with rows as materialized (select * from public.qorpera_login_troubles(p_user_id)), logins as (
		select rows.login, (array_agg(rows.connection_id order by rows.stopped desc, rows.automation_id))[1] as connection_id,
			rows.trouble, rows.model,
			(array_agg(rows.refusal order by rows.times desc nulls last))[1] as refusal, max(rows.times) as times, max(rows.until) as until,
			bool_or(rows.stopped) as stopped, min(rows.mark) as mark, min(rows.mark) filter (where not rows.stopped) as next_mark,
			(array_agg(distinct rows.company) filter (where rows.stopped)) as stopped_names,
			(array_agg(distinct rows.company) filter (where not rows.stopped)) as next_names,
			(select company.time_zone from public.qorpera_profiles as company where company.id = (array_agg(rows.profile_id
				order by rows.stopped desc, rows.automation_id))[1]) as time_zone
		from rows where rows.trouble in ('refused', 'signed_out', 'used_up') group by rows.login, rows.trouble, rows.model
	)
	select logins.login, case when logins.trouble = 'used_up' then 'used_up:' || logins.until::date else logins.mark end,
		public.qorpera_login_json(logins.login, logins.connection_id) - 'login' || jsonb_build_object('trouble', logins.trouble,
			'refusal', logins.refusal, 'model', logins.model, 'times', coalesce(logins.times, 0), 'until', logins.until, 'time_zone', logins.time_zone,
			'stopped', coalesce(to_jsonb(logins.stopped_names), '[]'::jsonb), 'next', coalesce(to_jsonb(logins.next_names), '[]'::jsonb))
	from logins
	where (logins.trouble = 'signed_out' or (logins.trouble = 'refused' and logins.times >= 2)
			or (logins.trouble = 'used_up' and logins.until > clock_timestamp() + interval '1 day'))
		and (logins.stopped or not exists (select 1 from public.qorpera_login_troubles_left as answered
			where answered.user_id = p_user_id and answered.login = logins.login and answered.mark = logins.next_mark))
$$;

create function public.qorpera_queue_login_mails()
returns integer language plpgsql security definer set search_path = '' as $$
declare
	v_user uuid;
	v_queued integer := 0;
	v_count integer;
begin
	if not public.qorpera_login_mails_enabled()
		or not pg_try_advisory_xact_lock(hashtextextended('qorpera.login_mails', 0)) then return 0; end if;
	for v_user in select distinct automation.owner_user_id from public.qorpera_surface_automations as automation
		left join public.qorpera_cloud_routines as routine on routine.id = automation.routine_id
		where automation.owner_user_id is not null
			and (automation.enabled or (routine.status = 'paused' and routine.pause_reason = 'provider_refused'))
	loop
		begin
			insert into public.qorpera_login_mails(user_id, login, standstill)
			select distinct on (due.login) v_user, due.login, due.standstill from public.qorpera_login_mail_news(v_user) as due
			where not exists (select 1 from public.qorpera_login_mails as mail where mail.user_id = v_user and mail.login = due.login
					and (mail.status in ('pending', 'sending')
						or (mail.status <> 'dropped' and mail.created_at > clock_timestamp() - interval '1 day')))
				and not exists (select 1 from public.qorpera_login_mails as mail where mail.user_id = v_user and mail.login = due.login
					and mail.standstill = due.standstill and mail.status <> 'dropped'
					having count(*) >= 2 or max(mail.created_at) > clock_timestamp() - interval '3 days')
			order by due.login, jsonb_array_length(due.news -> 'stopped') desc, due.standstill;
			get diagnostics v_count = row_count;
			v_queued := v_queued + v_count;
		exception when others then
			raise warning '20261001507000: the logins of member % were not looked at: % (%)', v_user, sqlerrm, sqlstate;
		end;
	end loop;
	return v_queued;
end $$;

create function public.qorpera_claim_login_mails(p_limit integer, p_lease_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_mail public.qorpera_login_mails%rowtype;
	v_news jsonb;
	v_email text;
	v_jobs jsonb := '[]'::jsonb;
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Login mails are the platform''s own' using errcode = '42501'; end if;
	if p_limit is null or p_limit not between 1 and 50 or p_lease_id is null then
		raise exception 'login mail claim is invalid' using errcode = '22023'; end if;
	if not public.qorpera_login_mails_enabled() then return v_jobs; end if;
	for v_mail in select mail.* from public.qorpera_login_mails as mail
		where mail.status in ('pending', 'sending') and mail.next_attempt_at <= clock_timestamp()
			and (mail.lease_expires_at is null or mail.lease_expires_at <= clock_timestamp())
		order by mail.next_attempt_at, mail.id limit p_limit for update skip locked
	loop
		if v_mail.attempts >= 3 then
			update public.qorpera_login_mails set status = 'failed', lease_id = null, lease_expires_at = null,
				last_error = coalesce(last_error, 'No answer from the sender') where id = v_mail.id;
			continue;
		end if;
		-- WHY: what was true when the mail was queued may be settled by now, so its words are made when it is sent.
		select due.news into v_news from public.qorpera_login_mail_news(v_mail.user_id) as due
		where due.login = v_mail.login and due.standstill = v_mail.standstill;
		select account.email into v_email from auth.users as account where account.id = v_mail.user_id
			and account.email_confirmed_at is not null;
		if v_news is null or v_email is null then
			update public.qorpera_login_mails set status = 'dropped', lease_id = null, lease_expires_at = null where id = v_mail.id;
			continue;
		end if;
		update public.qorpera_login_mails set status = 'sending', attempts = attempts + 1, lease_id = p_lease_id,
			lease_expires_at = clock_timestamp() + interval '5 minutes' where id = v_mail.id;
		v_jobs := v_jobs || jsonb_build_array(v_news || jsonb_build_object('mail_id', v_mail.id, 'lease_id', p_lease_id, 'recipient_email', v_email,
			'language', coalesce((select told.language from public.qorpera_member_app_languages as told where told.user_id = v_mail.user_id), 'en')));
	end loop;
	return v_jobs;
end $$;

create function public.qorpera_finish_login_mail(p_mail_id uuid, p_lease_id uuid, p_provider_message_id text, p_error text default null,
	p_retryable boolean default false)
returns text language plpgsql security definer set search_path = '' as $$
declare v_status text;
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Login mails are the platform''s own' using errcode = '42501'; end if;
	if (p_provider_message_id is null) = (p_error is null) then
		raise exception 'a login mail is sent or it is not' using errcode = '22023'; end if;
	update public.qorpera_login_mails set
		status = case when p_error is null then 'sent' when p_retryable is true and attempts < 3 then 'pending' else 'failed' end,
		sent_at = case when p_error is null then clock_timestamp() end, provider_message_id = left(btrim(p_provider_message_id), 256),
		last_error = left(coalesce(nullif(btrim(p_error), ''), case when p_error is not null then 'The mail failed' end), 500),
		next_attempt_at = clock_timestamp() + attempts * interval '10 minutes', lease_id = null, lease_expires_at = null
	where id = p_mail_id and status = 'sending' and lease_id = p_lease_id returning status into v_status;
	if v_status is null then raise exception 'the login mail is not held by this sender' using errcode = '55000'; end if;
	return v_status;
end $$;

create function public.qorpera_login_mail_tick()
returns integer language plpgsql security definer set search_path = '' as $$
declare
	v_queued integer;
	v_url text;
	v_key text;
begin
	if not public.qorpera_login_mails_enabled() then return 0; end if;
	v_queued := public.qorpera_queue_login_mails();
	if not exists (select 1 from public.qorpera_login_mails as mail where mail.status in ('pending', 'sending')
		and mail.next_attempt_at <= clock_timestamp() and (mail.lease_expires_at is null or mail.lease_expires_at <= clock_timestamp()))
		or to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null or to_regclass('vault.decrypted_secrets') is null then
		return v_queued; end if;
	begin
		execute 'select (select decrypted_secret from vault.decrypted_secrets where name = ''qorpera_project_url'' limit 1),
			(select decrypted_secret from vault.decrypted_secrets where name = ''qorpera_invitation_worker_key'' limit 1)' into v_url, v_key;
		if v_key is not null and v_url like 'https://%' then
			execute 'select net.http_post(url := $1, body := ''{}''::jsonb, headers := $2, timeout_milliseconds := 60000)'
			using rtrim(v_url, '/') || '/functions/v1/login-mail', jsonb_build_object('content-type', 'application/json', 'apikey', v_key);
		end if;
	exception when others then
		raise warning '20261001507000: the login mails were not sent for: %', sqlstate;
	end;
	return v_queued;
end $$;

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array['public.qorpera_login_mails_enabled()', 'public.qorpera_tell_app_language(text)',
		'public.qorpera_login_mail_news(uuid)', 'public.qorpera_queue_login_mails()', 'public.qorpera_claim_login_mails(integer,uuid)',
		'public.qorpera_finish_login_mail(uuid,uuid,text,text,boolean)', 'public.qorpera_login_mail_tick()']::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role', v_function);
	end loop;
	grant execute on function public.qorpera_tell_app_language(text) to authenticated;
	grant execute on function public.qorpera_claim_login_mails(integer, uuid),
		public.qorpera_finish_login_mail(uuid, uuid, text, text, boolean) to service_role;
	if to_regnamespace('cron') is null or to_regprocedure('cron.schedule(text,text,text)') is null then
		raise notice 'Login mails are not scheduled: pg_cron is not installed here';
		return;
	end if;
	begin
		perform cron.schedule('qorpera-login-mails', '*/10 * * * *', 'select public.qorpera_login_mail_tick()');
		perform cron.schedule('qorpera-login-mails-log', '37 3 * * *',
			$q$delete from cron.job_run_details where jobid = (select jobid from cron.job where jobname = 'qorpera-login-mails')
				and end_time < now() - interval '1 day'$q$);
	exception when others then
		raise warning 'Login mails are not scheduled (%): % may not use pg_cron', sqlerrm, current_user;
	end;
end $$;
