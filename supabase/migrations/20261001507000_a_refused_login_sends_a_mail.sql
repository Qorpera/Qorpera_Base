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
	trouble text not null check (trouble in ('refused', 'signed_out', 'used_up')),
	model text check (char_length(model) between 1 and 200),
	handed_at timestamptz not null default clock_timestamp(),
	tried_at timestamptz not null default clock_timestamp(),
	tries smallint not null default 1 check (tries >= 1),
	noes smallint not null default 0 check (noes between 0 and tries),
	next_try_at timestamptz,
	lease_id uuid not null,
	provider_message_id text check (char_length(provider_message_id) between 1 and 256),
	last_error text check (char_length(last_error) between 1 and 500),
	sent_at timestamptz,
	check (sent_at is null or (next_try_at is null and noes < tries))
);
create index qorpera_login_mails_member on public.qorpera_login_mails(user_id, tried_at desc);
create index qorpera_login_mails_open on public.qorpera_login_mails(next_try_at) where next_try_at is not null;
comment on table public.qorpera_login_mails is
	'20261001507000: the mails about a login that holds check-ins up, each made at the moment it is handed to the sender. '
	'One that may have gone out (a try without a clear no) counts, whatever became of it: two for one trouble of a login '
	'since it last worked, three days apart, measured from its last try. Any row is that login''s mail of the day. It keeps no address and no words.';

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

create function public.qorpera_login_worked_since(p_user_id uuid, p_login uuid, p_model text, p_companies uuid[], p_since timestamptz)
returns boolean language sql stable security definer set search_path = '' as $$
	-- WHY: a run of any kind has a wake (20260928249000:836 lets none act without), and its end leaves the login's time
	-- (20261001506000), so the runs are read only for a login that has had a good one since.
	select case when public.qorpera_login_signed_in_at(p_login) > p_since then true
		when coalesce(public.qorpera_login_last(p_login, true) > p_since, false) then exists (
			select 1 from public.qorpera_provider_connections as connection
			join public.qorpera_execution_sponsor_versions as sponsor on sponsor.provider_connection_id = connection.id
			join public.qorpera_execution_runs as run on run.profile_id = connection.profile_id and run.sponsor_binding_id = sponsor.binding_id
				and run.sponsor_version = sponsor.version and (p_model is null or run.model_id = p_model)
			join public.qorpera_runner_jobs as job on job.id = run.job_id and job.status = 'completed' and job.finished_at > p_since
			where connection.owner_user_id = p_user_id and public.qorpera_connection_login(connection.id) = p_login
				and (p_companies is null or connection.profile_id = any(p_companies)))
		else false end
$$;

create function public.qorpera_login_mail_news(p_user_id uuid)
returns table (login uuid, trouble text, model text, refusal text, companies uuid[], news jsonb)
language sql stable security definer set search_path = '' as $$
	with rows as materialized (
		select told.*, streak.last_at, case when streak.last_at is null then false
				when told.model is not null then not public.qorpera_login_worked_since(p_user_id, told.login, told.model, null, streak.first_at)
				else streak.first_at > coalesce(public.qorpera_login_proved_at(told.login), '-infinity') end as adds, streak.first_at
		from public.qorpera_login_troubles(p_user_id) as told
		left join lateral (select ended.first_at, ended.finished_at as last_at from (
				select run.id, job.finished_at, routine.provider_refused_since as first_at from public.qorpera_surface_automations as automation
				join public.qorpera_cloud_routines as routine on routine.id = automation.routine_id
				join public.qorpera_wake_occurrences as wake on wake.routine_id = routine.id
				join public.qorpera_execution_runs as run on run.id = wake.run_id
				join public.qorpera_runner_jobs as job on job.id = run.job_id and job.status = 'failed'
				where automation.id = told.automation_id order by job.finished_at desc offset 0) as ended
			where public.qorpera_run_provider_refusal(ended.id) is not null limit 1) as streak on told.trouble = 'refused'
		where told.trouble in ('signed_out', 'used_up', 'refused')
			and (told.model is null or streak.last_at is null
				or not public.qorpera_login_worked_since(p_user_id, told.login, told.model, null, streak.last_at))
	), logins as (
		select rows.login, (array_agg(rows.connection_id order by rows.stopped desc, rows.automation_id))[1] as connection_id,
			rows.trouble, rows.model, array_agg(distinct rows.profile_id) as companies,
			(array_agg(rows.refusal order by rows.times desc nulls last))[1] as refusal, max(rows.until) as until,
			-- WHY: check-ins of one login start together, so what one short fault did to several of them is one refusal, not two.
			greatest(max(rows.times), case when max(rows.last_at) filter (where rows.adds) - min(rows.first_at) filter (where rows.adds)
				>= interval '30 minutes' then sum(rows.times) filter (where rows.adds) end) as times,
			bool_or(rows.stopped) as stopped, min(rows.mark) filter (where not rows.stopped) as next_mark,
			(select company.time_zone from public.qorpera_profiles as company where company.id = (array_agg(rows.profile_id
				order by rows.stopped desc, rows.automation_id))[1]) as time_zone
		from rows group by rows.login, rows.trouble, rows.model
	)
	select logins.login, logins.trouble, logins.model, logins.refusal, logins.companies,
		public.qorpera_login_json(logins.login, logins.connection_id) - 'login' || jsonb_build_object('trouble', logins.trouble,
			'refusal', logins.refusal, 'model', logins.model, 'times', coalesce(logins.times, 0), 'until', logins.until, 'time_zone', logins.time_zone)
			|| (select jsonb_build_object('stopped', coalesce(jsonb_agg(named.company order by named.company) filter (where named.stopped), '[]'::jsonb),
				'next', coalesce(jsonb_agg(named.company order by named.company) filter (where not named.stopped), '[]'::jsonb))
				from (select distinct rows.profile_id, rows.company, rows.stopped from rows where rows.login = logins.login
					and rows.trouble = logins.trouble and rows.model is not distinct from logins.model) as named)
	from logins
	where (logins.trouble = 'signed_out' or (logins.trouble = 'refused' and logins.times >= 2)
			or (logins.trouble = 'used_up' and logins.until > clock_timestamp() + interval '1 day'))
		and (logins.stopped or not exists (select 1 from public.qorpera_login_troubles_left as answered
			where answered.user_id = p_user_id and answered.login = logins.login and answered.mark = logins.next_mark))
$$;

create function public.qorpera_login_mail_owners()
returns setof uuid language sql stable security definer set search_path = '' as $$
	select account.id from auth.users as account
	where account.email_confirmed_at is not null and btrim(account.email) <> '' and account.id in (
		select automation.owner_user_id from public.qorpera_surface_automations as automation
		left join public.qorpera_cloud_routines as routine on routine.id = automation.routine_id
		where (automation.enabled or (routine.status = 'paused' and routine.pause_reason = 'provider_refused')) and (
			routine.provider_refusals > 0 or automation.status = 'needs_attention'
			or exists (select 1 from public.qorpera_wake_occurrences as wake where wake.routine_id = routine.id
				and wake.wake_kind = 'routine' and wake.status in ('queued', 'materialized'))
			or exists (select 1 from public.qorpera_claude_logins as own where own.owner_user_id = automation.owner_user_id
				and own.status = 'needs_sign_in')
			or exists (select 1 from public.qorpera_model_logins as own where own.owner_user_id = automation.owner_user_id
				and own.status = 'needs_sign_in')
			or exists (select 1 from public.qorpera_provider_connections as own where own.owner_user_id = automation.owner_user_id
				and public.qorpera_native_account_resets_at(own.id) > clock_timestamp() + interval '1 day')
			or (automation.claude_binding_id is not null and public.qorpera_claude_binding_state(automation.profile_id,
				automation.claude_binding_id) ->> 'state' = 'ended')))
	-- WHY: a look that ends early must not leave out the same owners each time.
	order by random()
$$;

create function public.qorpera_login_mails_due(p_user_id uuid)
returns table (login uuid, trouble text, model text, news jsonb) language sql stable security definer set search_path = '' as $$
	with mails as materialized (
		select coalesce(public.qorpera_claude_login_now(mail.login), mail.login) as login, mail.trouble, mail.model, mail.tried_at,
			mail.tries > mail.noes as counts
		from public.qorpera_login_mails as mail where mail.user_id = p_user_id
	)
	select distinct on (due.login) due.login, due.trouble, due.model, due.news
	from public.qorpera_login_mail_news(p_user_id) as due
	left join lateral (select mails.tried_at as at from mails where mails.counts and mails.login = due.login and mails.trouble = due.trouble
		and mails.model is not distinct from due.model order by mails.tried_at desc offset 1 limit 1) as second on true
	where not exists (select 1 from mails where mails.login = due.login and (mails.tried_at > clock_timestamp() - interval '1 day'
			or (mails.counts and mails.trouble = due.trouble and mails.model is not distinct from due.model
				and mails.tried_at > clock_timestamp() - interval '3 days')))
		-- WHY: a login can work in one company and be shut out of another, and with one model while another is refused, so
		-- only the work this trouble would have stopped shows that it was over.
		and case when second.at is null then true
			when due.trouble = 'signed_out' then public.qorpera_login_worked_since(p_user_id, due.login, null, due.companies, second.at)
			when due.model is not null then public.qorpera_login_worked_since(p_user_id, due.login, due.model, null, second.at)
			when due.refusal in ('model_not_allowed', 'key_no_access') then public.qorpera_login_signed_in_at(due.login) > second.at
			else public.qorpera_login_proved_at(due.login) > second.at end
	order by due.login, jsonb_array_length(due.news -> 'stopped') desc, due.trouble, due.model
$$;

create function public.qorpera_login_mail_job(p_mail_id uuid, p_news jsonb)
returns jsonb language sql stable security definer set search_path = '' as $$
	select p_news || jsonb_build_object('mail_id', mail.id, 'lease_id', mail.lease_id, 'recipient_email', account.email,
		'language', coalesce((select told.language from public.qorpera_member_app_languages as told where told.user_id = mail.user_id), 'en'))
	from public.qorpera_login_mails as mail join auth.users as account on account.id = mail.user_id where mail.id = p_mail_id
$$;

create function public.qorpera_claim_login_mails(p_limit integer, p_lease_id uuid, p_within interval default interval '8 seconds')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_until timestamptz := clock_timestamp() + p_within;
	v_mail record;
	v_owner uuid;
	v_id uuid;
	v_jobs jsonb := '[]'::jsonb;
	v_own jsonb;
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Login mails are the platform''s own' using errcode = '42501'; end if;
	if p_limit is null or p_limit not between 1 and 50 or p_lease_id is null or v_until is null then
		raise exception 'login mail claim is invalid' using errcode = '22023'; end if;
	if not public.qorpera_login_mails_enabled()
		or not pg_try_advisory_xact_lock(hashtextextended('qorpera.login_mails', 0)) then return v_jobs; end if;
	for v_mail in select mail.* from public.qorpera_login_mails as mail
		where mail.next_try_at <= clock_timestamp() and mail.handed_at > clock_timestamp() - interval '1 hour'
		order by mail.next_try_at, mail.id limit p_limit
	loop
		exit when clock_timestamp() >= v_until;
		begin
			select due.news into v_own from auth.users as account
			cross join lateral public.qorpera_login_mail_news(account.id) as due
			where account.id = v_mail.user_id and account.email_confirmed_at is not null and btrim(account.email) <> ''
				and due.trouble = v_mail.trouble and due.model is not distinct from v_mail.model
				and due.login = coalesce(public.qorpera_claude_login_now(v_mail.login), v_mail.login);
			update public.qorpera_login_mails set tries = tries + case when v_own is null then 0 else 1 end,
				tried_at = case when v_own is null then tried_at else clock_timestamp() end,
				lease_id = case when v_own is null then lease_id else p_lease_id end, next_try_at = case when v_own is not null then clock_timestamp() + interval '5 minutes' end
			where id = v_mail.id;
			if v_own is not null then v_jobs := v_jobs || jsonb_build_array(public.qorpera_login_mail_job(v_mail.id, v_own)); end if;
		exception when others then
			raise warning '20261001507000: the mail % was not looked at again: % (%)', v_mail.id, sqlerrm, sqlstate;
			update public.qorpera_login_mails set next_try_at = null where id = v_mail.id;
		end;
	end loop;
	for v_owner in select * from public.qorpera_login_mail_owners() loop
		exit when jsonb_array_length(v_jobs) >= p_limit or clock_timestamp() >= v_until;
		begin
			v_own := '[]'::jsonb;
			for v_mail in select due.* from public.qorpera_login_mails_due(v_owner) as due limit p_limit - jsonb_array_length(v_jobs) loop
				insert into public.qorpera_login_mails(user_id, login, trouble, model, lease_id, next_try_at)
				values (v_owner, v_mail.login, v_mail.trouble, v_mail.model, p_lease_id, clock_timestamp() + interval '5 minutes') returning id into v_id;
				v_own := v_own || jsonb_build_array(public.qorpera_login_mail_job(v_id, v_mail.news));
			end loop;
			v_jobs := v_jobs || v_own;
		exception when others then
			raise warning '20261001507000: the logins of member % were not looked at: % (%)', v_owner, sqlerrm, sqlstate;
		end;
	end loop;
	return v_jobs;
end $$;

create function public.qorpera_finish_login_mail(p_mail_id uuid, p_lease_id uuid, p_provider_message_id text, p_error text default null,
	p_retryable boolean default false, p_refused boolean default false)
returns text language plpgsql security definer set search_path = '' as $$
declare v_mail public.qorpera_login_mails%rowtype;
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Login mails are the platform''s own' using errcode = '42501'; end if;
	if (nullif(btrim(p_provider_message_id), '') is null) = (p_error is null) then
		raise exception 'a login mail is sent or it is not' using errcode = '22023'; end if;
	update public.qorpera_login_mails set
		sent_at = case when p_error is null then clock_timestamp() end, provider_message_id = left(btrim(p_provider_message_id), 256),
		last_error = left(coalesce(nullif(btrim(p_error), ''), case when p_error is not null then 'The mail failed' end), 500),
		noes = noes + case when p_error is not null and p_refused is true then 1 else 0 end,
		next_try_at = case when p_error is not null and p_retryable is true then clock_timestamp() + interval '10 minutes' end,
		lease_id = extensions.gen_random_uuid()
	where id = p_mail_id and lease_id = p_lease_id returning * into v_mail;
	if v_mail.id is null then raise exception 'the login mail is not held by this sender' using errcode = '55000'; end if;
	return case when v_mail.sent_at is not null then 'sent' when v_mail.next_try_at is not null then 'again' else 'failed' end;
end $$;

create function public.qorpera_login_mail_tick()
returns boolean language plpgsql security definer set search_path = '' as $$
declare
	v_owner uuid;
	v_due boolean;
	v_url text;
	v_key text;
begin
	if not public.qorpera_login_mails_enabled() then return false; end if;
	update public.qorpera_login_mails set next_try_at = null where next_try_at is not null and handed_at <= clock_timestamp() - interval '1 hour';
	v_due := exists (select 1 from public.qorpera_login_mails as mail where mail.next_try_at <= clock_timestamp());
	if not v_due then
		for v_owner in select * from public.qorpera_login_mail_owners() loop
			begin
				v_due := exists (select 1 from public.qorpera_login_mails_due(v_owner));
			exception when others then
				raise warning '20261001507000: the logins of member % were not looked at: % (%)', v_owner, sqlerrm, sqlstate;
			end;
			exit when v_due;
		end loop;
	end if;
	if not v_due then return false; end if;
	if to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null or to_regclass('vault.decrypted_secrets') is null then
		return true; end if;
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
	return true;
end $$;

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array['public.qorpera_login_mails_enabled()', 'public.qorpera_tell_app_language(text)',
		'public.qorpera_login_worked_since(uuid,uuid,text,uuid[],timestamptz)', 'public.qorpera_login_mail_news(uuid)', 'public.qorpera_login_mail_owners()',
		'public.qorpera_login_mails_due(uuid)', 'public.qorpera_login_mail_job(uuid,jsonb)', 'public.qorpera_claim_login_mails(integer,uuid,interval)',
		'public.qorpera_finish_login_mail(uuid,uuid,text,text,boolean,boolean)', 'public.qorpera_login_mail_tick()']::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role', v_function);
	end loop;
	grant execute on function public.qorpera_tell_app_language(text) to authenticated;
	grant execute on function public.qorpera_claim_login_mails(integer, uuid, interval),
		public.qorpera_finish_login_mail(uuid, uuid, text, text, boolean, boolean) to service_role;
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
