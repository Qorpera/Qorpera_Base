set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_waiting_mails') is not null then
		raise exception '20261001548000_a_mail_about_what_waits is already applied' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_thread_asks_now(public.qorpera_threads)') is null or to_regprocedure('public.qorpera_agreement_mails_open(timestamptz)') is null then
		raise exception '20261001548000 stands on 20261001531000 and 20261001542000' using errcode = '55000'; end if;
end $$;

alter table public.qorpera_login_mail_settings add column waiting_from timestamptz;
comment on column public.qorpera_login_mail_settings.waiting_from is
	'20261001548000: since when people are told by mail what waits for them. Empty is off. What began to wait before it causes no mail of its own.';

create table public.qorpera_waiting_mail_people (
	user_id uuid primary key references auth.users(id) on delete cascade,
	wants boolean not null default true,
	time_zone text check (char_length(time_zone) between 1 and 64),
	looked_at timestamptz,
	due_since timestamptz
);
comment on table public.qorpera_waiting_mail_people is
	'20261001548000: whether a member wants the mail about what waits, their own time zone as their browser told it, and when the platform last looked what waits for them.';
create table public.qorpera_waiting_mails (
	id uuid primary key default extensions.gen_random_uuid(),
	user_id uuid not null references auth.users(id) on delete cascade,
	day date not null,
	told text[] not null,
	made_at timestamptz not null default clock_timestamp(),
	tries smallint not null default 1 check (tries >= 1),
	next_try_at timestamptz,
	lease_id uuid,
	sent_at timestamptz,
	provider_message_id text check (char_length(provider_message_id) between 1 and 256),
	last_error text check (char_length(last_error) between 1 and 500),
	over boolean not null default false,
	unique (user_id, day)
);
comment on table public.qorpera_waiting_mails is
	'20261001548000: the mails about what waits, one a day at most for each person by their own clock. told is which things it named, so that no thing causes two mails.';
create index qorpera_waiting_mails_open on public.qorpera_waiting_mails(next_try_at) where not over;
create index qorpera_waiting_mail_people_due on public.qorpera_waiting_mail_people(due_since) where due_since is not null;
alter table public.qorpera_waiting_mail_people enable row level security;
alter table public.qorpera_waiting_mails enable row level security;
revoke all on table public.qorpera_waiting_mail_people, public.qorpera_waiting_mails from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_read_mail_choices()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null then raise exception 'Sign in to choose your mails' using errcode = '42501'; end if;
	return jsonb_build_object('schema', 'qorpera.mail-choices/v1', 'waiting', coalesce((select person.wants from public.qorpera_waiting_mail_people as person where person.user_id = auth.uid()), true),
		'sends', exists (select 1 from public.qorpera_login_mail_settings as settings where settings.waiting_from is not null));
end $$;
create function public.qorpera_set_mail_choice(p_mail text, p_on boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null then raise exception 'Sign in to choose your mails' using errcode = '42501'; end if;
	if p_mail is distinct from 'waiting' or p_on is null then raise exception 'There is no such mail to choose' using errcode = '22023'; end if;
	insert into public.qorpera_waiting_mail_people as person (user_id, wants) values (auth.uid(), p_on) on conflict (user_id) do update set wants = excluded.wants, due_since = null where person.wants <> excluded.wants;
	return public.qorpera_read_mail_choices();
end $$;
create function public.qorpera_tell_app_time_zone(p_time_zone text)
returns void language plpgsql security definer set search_path = '' as $$
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null then raise exception 'Sign in to tell your time zone' using errcode = '42501'; end if;
	if p_time_zone is null or char_length(p_time_zone) not between 1 and 64 or not public.qorpera_runtime_time_zone_name_valid(p_time_zone) then raise exception 'Time zone is unknown' using errcode = '22023'; end if;
	insert into public.qorpera_waiting_mail_people as person (user_id, time_zone) values (auth.uid(), p_time_zone) on conflict (user_id) do update set time_zone = excluded.time_zone where person.time_zone is distinct from excluded.time_zone;
end $$;

create function public.qorpera_waiting_mail_zone(p_user_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select coalesce((select person.time_zone from public.qorpera_waiting_mail_people as person where person.user_id = p_user_id),
		(select company.time_zone from public.qorpera_profile_members as member join public.qorpera_profiles as company on company.id = member.profile_id
			where member.user_id = p_user_id and company.time_zone is not null order by company.created_at, company.id limit 1), 'Etc/UTC')
$$;

-- WHY: what stands still is said only where the platform knows it. An agent that asked may be at work elsewhere, and then the page says nothing of it either.
-- Read as JSON, a name an agent gave itself is known as one where threads have name_from, and where they have not every name is a member's.
create function public.qorpera_waiting_in_threads(p_profile_id uuid, p_user_id uuid)
returns table (key text, kind text, name text, named_by text, says text, number integer, since timestamptz, stands text, link text) language sql stable security definer set search_path = '' as $$
	with own as (
		select thread as itself, case when standing.now = 'needs_you' then 'still' when standing.now in ('working', 'next', 'being_tried', 'waits_for_place') then 'goes_on' end as stands,
			case when to_jsonb(thread) ->> 'name_from' = 'agent' then 'company' else 'member' end as named_by
		from public.qorpera_threads as thread cross join lateral public.qorpera_thread_now(thread) as standing where thread.profile_id = p_profile_id and thread.state <> 'ended'
	)
	select 'ask:' || (asks.told ->> 'askId'), 'question', (own.itself).name, own.named_by, asks.told ->> 'says', 1, (asks.told ->> 'at')::timestamptz, own.stands, format('thread/%s/%s', (own.itself).id, asks.told ->> 'askId')
	from own cross join lateral (select public.qorpera_thread_asks_now(own.itself) as told offset 0) as asks where (own.itself).payer_user_id = p_user_id and asks.told is not null
	union all
	select format('hand_in:%s:%s', waits.told ->> 'handInId', waits.told ->> 'since'), 'changes', (own.itself).name, own.named_by, waits.told ->> 'title', 1, (waits.told ->> 'since')::timestamptz, own.stands, format('thread/%s/%s', (own.itself).id, waits.told ->> 'handInId')
	from own cross join lateral jsonb_array_elements(public.qorpera_thread_waits(own.itself)) as waits(told)
$$;

-- WHY: only the kinds the mail has words for, so that a new one in Needs you stops nobody's mail. named_by says whose name leads: a member gave a thread its name, an agent's name is the company's, and a title may have come from a stranger through an agent.
create function public.qorpera_waiting_in_needs(p_profile_id uuid, p_needs jsonb)
returns table (key text, kind text, name text, named_by text, says text, number integer, since timestamptz, stands text, link text) language sql stable security definer set search_path = '' as $$
	select concat_ws(':', need.told ->> 'kind', coalesce(need.told ->> 'sessionId', need.told ->> 'mailThread', need.told ->> 'conversationId', need.told ->> 'surfaceSlug'), need.told ->> 'count', md5(coalesce(need.told ->> 'what', ''))), need.told ->> 'kind',
		coalesce(agent.display_name, need.told ->> 'title', need.told ->> 'surfaceTitle'), case when agent.display_name is not null then 'company' end,
		need.told ->> 'what', (need.told ->> 'count')::integer, (need.told ->> 'since')::timestamptz, case when need.told ->> 'kind' = 'question' then 'still' end,
		case when need.told ->> 'kind' like 'letter%' and need.told ->> 'sessionId' is not null then 'letters/' || (need.told ->> 'sessionId')
			when need.told ->> 'mailThread' is not null then 's/inbox/' || (need.told ->> 'mailThread')
			when need.told ->> 'surfaceSlug' is not null and not public.qorpera_threads_on(p_profile_id) then 's/' || (need.told ->> 'surfaceSlug')
			when need.told ->> 'surfaceSlug' is not null and need.told ->> 'sessionId' is not null then 'session/' || (need.told ->> 'sessionId')
			when need.told ->> 'surfaceSlug' is not null then 'thing/' || (need.told ->> 'surfaceSlug')
			when need.told ->> 'conversationId' is not null then 'chat/' || (need.told ->> 'conversationId') end
	from jsonb_array_elements(p_needs) as need(told) left join public.qorpera_profile_staff as agent on agent.profile_id = p_profile_id and agent.staff_agent_id = (need.told ->> 'staffAgentId')::uuid
	where need.told ->> 'kind' in ('question', 'card', 'approval', 'letter', 'letter_failed', 'letter_unsure', 'letter_unanswered', 'changes', 'choice', 'publish', 'publish_failed', 'failed')
$$;

-- WHY: Needs you is asked as the member themself would ask it, and answers what their own page shows. One company that can not be read hides no other.
create function public.qorpera_waiting_for(p_user_id uuid, p_at timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_claims constant text := current_setting('request.jwt.claims', true); v_company record; v_things jsonb := '[]'; v_found jsonb;
begin
	for v_company in select company.id, company.name from public.qorpera_profile_members as member join public.qorpera_profiles as company on company.id = member.profile_id
		where member.user_id = p_user_id and member.role <> 'viewer' and not public.qorpera_company_deleting(company.id) order by company.created_at, company.id loop
		begin
			perform set_config('request.jwt.claims', jsonb_build_object('sub', p_user_id, 'role', 'authenticated')::text, true);
			select coalesce(jsonb_agg(to_jsonb(thing) || jsonb_build_object('key', v_company.id || ':' || thing.key, 'company', v_company.name, 'profile_id', v_company.id)), '[]') into v_found
			from (select * from public.qorpera_waiting_in_needs(v_company.id, public.qorpera_company_needs(v_company.id, p_user_id, p_at))
				union all select * from public.qorpera_waiting_in_threads(v_company.id, p_user_id)) as thing where thing.since > p_at - interval '14 days';
			v_things := v_things || v_found;
		exception when others then raise warning '20261001548000: what waits in company % for member % could not be read: % (%)', v_company.id, p_user_id, sqlerrm, sqlstate;
		end;
		perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);
	end loop;
	return v_things;
end $$;

-- WHY: a thing that somebody has been told of by mail causes no second one. It is named again only beside something new.
create function public.qorpera_waiting_mail_things(p_user_id uuid, p_at timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_from constant timestamptz := (select settings.waiting_from from public.qorpera_login_mail_settings as settings); v_hour constant integer := extract(hour from p_at at time zone public.qorpera_waiting_mail_zone(p_user_id)); v_things jsonb;
begin
	if v_from is null or v_hour < 7 or v_hour >= 22 or not coalesce((select person.wants from public.qorpera_waiting_mail_people as person where person.user_id = p_user_id), true)
		or not exists (select 1 from auth.users as account where account.id = p_user_id and account.email_confirmed_at is not null and btrim(account.email) <> '') then return null; end if;
	v_things := public.qorpera_waiting_for(p_user_id, p_at);
	if not exists (select 1 from jsonb_array_elements(v_things) as thing(told) where (thing.told ->> 'since')::timestamptz between v_from and p_at - interval '1 hour'
		and not exists (select 1 from public.qorpera_waiting_mails as mail where mail.user_id = p_user_id and mail.sent_at is not null and thing.told ->> 'key' = any (mail.told))) then return null; end if;
	return v_things;
end $$;

create function public.qorpera_waiting_mail_job(p_mail public.qorpera_waiting_mails, p_things jsonb)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('mail_id', p_mail.id, 'lease_id', p_mail.lease_id, 'recipient_email', account.email, 'time_zone', public.qorpera_waiting_mail_zone(p_mail.user_id),
		'language', coalesce((select told.language from public.qorpera_member_app_languages as told where told.user_id = p_mail.user_id), 'en'), 'count', jsonb_array_length(p_things),
		'still', (select count(*) from jsonb_array_elements(p_things) as thing(told) where thing.told ->> 'stands' = 'still'),
		'things', (select jsonb_agg(listed.told - 'key' || jsonb_build_object('says', left(listed.told ->> 'says', 600)) order by listed.place) from (select thing.told, row_number() over (order by (thing.told ->> 'stands' = 'still') is true desc, (thing.told ->> 'since')::timestamptz, thing.told ->> 'key') as place
			from jsonb_array_elements(p_things) as thing(told)) as listed where listed.place <= 10))
	from auth.users as account where account.id = p_mail.user_id
$$;

-- WHY: everybody is looked at in turn, so that no tick reads the whole platform, and a thing is told of some minutes after its hour.
create function public.qorpera_waiting_mails_look(p_at timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_user uuid; v_due boolean;
begin
	if (select settings.waiting_from from public.qorpera_login_mail_settings as settings) is null then return false; end if;
	if exists (select 1 from public.qorpera_waiting_mail_people as person where person.due_since is not null) or exists (select 1 from public.qorpera_waiting_mails as mail where not mail.over and mail.next_try_at <= p_at) then return true; end if;
	for v_user in select member.user_id from (select distinct held.user_id from public.qorpera_profile_members as held where held.role <> 'viewer') as member left join public.qorpera_waiting_mail_people as person on person.user_id = member.user_id
		where person.user_id is null or person.wants and (person.looked_at is null or person.looked_at <= p_at - interval '10 minutes') order by person.looked_at nulls first, member.user_id limit 25 loop
		begin
			v_due := not exists (select 1 from public.qorpera_waiting_mails as mail where mail.user_id = v_user and mail.day = (p_at at time zone public.qorpera_waiting_mail_zone(v_user))::date)
				and public.qorpera_waiting_mail_things(v_user, p_at) is not null;
		exception when others then
			raise warning '20261001548000: what waits for member % was not looked at: % (%)', v_user, sqlerrm, sqlstate;
			v_due := false;
		end;
		insert into public.qorpera_waiting_mail_people as person (user_id, looked_at, due_since) values (v_user, p_at, case when v_due then p_at end)
		on conflict (user_id) do update set looked_at = excluded.looked_at, due_since = excluded.due_since;
	end loop;
	return exists (select 1 from public.qorpera_waiting_mail_people as person where person.due_since is not null);
end $$;

create function public.qorpera_claim_waiting_mails(p_limit integer, p_lease_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_now constant timestamptz := clock_timestamp(); v_user uuid; v_mail public.qorpera_waiting_mails%rowtype; v_things jsonb; v_jobs jsonb := '[]';
begin
	if auth.role() is distinct from 'service_role' then raise exception 'Mails about what waits are the platform''s own' using errcode = '42501'; end if;
	if p_limit is null or p_limit not between 1 and 50 or p_lease_id is null then raise exception 'waiting mail claim is invalid' using errcode = '22023'; end if;
	if not pg_try_advisory_xact_lock(hashtextextended('qorpera.waiting_mails', 0)) then return v_jobs; end if;
	for v_mail in select mail.* from public.qorpera_waiting_mails as mail where not mail.over and mail.next_try_at <= v_now order by mail.next_try_at, mail.id limit p_limit loop
		v_things := case when v_mail.made_at > v_now - interval '12 hours' then public.qorpera_waiting_mail_things(v_mail.user_id, v_now) end;
		update public.qorpera_waiting_mails set over = v_things is null, next_try_at = case when v_things is not null then v_now + interval '5 minutes' end, lease_id = p_lease_id, tries = tries + 1,
			told = case when v_things is null then told else array(select thing.told ->> 'key' from jsonb_array_elements(v_things) as thing(told)) end where id = v_mail.id returning * into v_mail;
		if v_things is not null then v_jobs := v_jobs || jsonb_build_array(public.qorpera_waiting_mail_job(v_mail, v_things)); end if;
	end loop;
	for v_user in select person.user_id from public.qorpera_waiting_mail_people as person where person.due_since is not null order by person.due_since, person.user_id limit p_limit - jsonb_array_length(v_jobs) loop
		update public.qorpera_waiting_mail_people set due_since = null where user_id = v_user;
		v_things := public.qorpera_waiting_mail_things(v_user, v_now);
		continue when v_things is null;
		insert into public.qorpera_waiting_mails (user_id, day, told, lease_id, next_try_at)
		values (v_user, (v_now at time zone public.qorpera_waiting_mail_zone(v_user))::date, array(select thing.told ->> 'key' from jsonb_array_elements(v_things) as thing(told)), p_lease_id, v_now + interval '5 minutes')
		on conflict (user_id, day) do nothing returning * into v_mail;
		if found then v_jobs := v_jobs || jsonb_build_array(public.qorpera_waiting_mail_job(v_mail, v_things)); end if;
	end loop;
	return v_jobs;
end $$;

create function public.qorpera_finish_waiting_mail(p_mail_id uuid, p_lease_id uuid, p_provider_message_id text, p_error text default null, p_retryable boolean default false)
returns text language plpgsql security definer set search_path = '' as $$
declare v_mail public.qorpera_waiting_mails%rowtype;
begin
	if auth.role() is distinct from 'service_role' then raise exception 'Mails about what waits are the platform''s own' using errcode = '42501'; end if;
	if (nullif(btrim(p_provider_message_id), '') is null) = (p_error is null) then raise exception 'a mail is sent or it is not' using errcode = '22023'; end if;
	-- WHY: an older sender may not know what a newer database names. Then there was no mail, and the day is not used up.
	if p_error = 'NOTHING_TO_SAY' then
		delete from public.qorpera_waiting_mails where id = p_mail_id and lease_id = p_lease_id and not over returning * into v_mail;
		if v_mail.id is null then raise exception 'the mail is not held by this sender' using errcode = '55000'; end if;
		return 'nothing';
	end if;
	update public.qorpera_waiting_mails set sent_at = case when p_error is null then clock_timestamp() end, provider_message_id = left(btrim(p_provider_message_id), 256),
		last_error = left(coalesce(nullif(btrim(p_error), ''), case when p_error is not null then 'The mail failed' end), 500), over = p_error is null or p_retryable is not true,
		next_try_at = case when p_error is not null and p_retryable is true then clock_timestamp() + interval '10 minutes' end, lease_id = null
	where id = p_mail_id and lease_id = p_lease_id and not over returning * into v_mail;
	if v_mail.id is null then raise exception 'the mail is not held by this sender' using errcode = '55000'; end if;
	return case when v_mail.sent_at is not null then 'sent' when v_mail.over then 'failed' else 'again' end;
end $$;

do $$
declare v_function regprocedure; v_definition text := pg_get_functiondef('public.qorpera_login_mail_tick()'::regprocedure); v_old constant text := E'\tif exists (select 1 from public.qorpera_agreement_mails_open(clock_timestamp())) then\n';
begin
	foreach v_function in array array['public.qorpera_read_mail_choices()', 'public.qorpera_set_mail_choice(text,boolean)', 'public.qorpera_tell_app_time_zone(text)', 'public.qorpera_waiting_mail_zone(uuid)', 'public.qorpera_waiting_in_threads(uuid,uuid)',
		'public.qorpera_waiting_in_needs(uuid,jsonb)', 'public.qorpera_waiting_for(uuid,timestamptz)', 'public.qorpera_waiting_mail_things(uuid,timestamptz)', 'public.qorpera_waiting_mail_job(public.qorpera_waiting_mails,jsonb)',
		'public.qorpera_waiting_mails_look(timestamptz)', 'public.qorpera_claim_waiting_mails(integer,uuid)', 'public.qorpera_finish_waiting_mail(uuid,uuid,text,text,boolean)']::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker', v_function);
	end loop;
	grant execute on function public.qorpera_read_mail_choices(), public.qorpera_set_mail_choice(text,boolean), public.qorpera_tell_app_time_zone(text) to authenticated;
	grant execute on function public.qorpera_claim_waiting_mails(integer,uuid), public.qorpera_finish_waiting_mail(uuid,uuid,text,text,boolean) to service_role;
	if (char_length(v_definition) - char_length(replace(v_definition, v_old, ''))) / char_length(v_old) <> 1 then raise exception '20261001548000 does not know the tick of the login mails any more'; end if;
	execute replace(v_definition, v_old, E'\tif public.qorpera_waiting_mails_look(clock_timestamp()) then\n\t\tperform public.qorpera_hand_over_mails(''login'');\n\t\treturn true;\n\tend if;\n' || v_old);
end $$;
