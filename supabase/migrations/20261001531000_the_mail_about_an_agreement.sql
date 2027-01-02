set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_claim_agreement_mails(integer,uuid)') is not null then
		raise exception '20261001531000_the_mail_about_an_agreement is already applied'; end if;
	if to_regclass('public.qorpera_agreement_news') is null or to_regprocedure('public.qorpera_hand_over_mails(text)') is null then
		raise exception '20261001531000 needs 20261001510000 and 20261001530000'; end if;
end $$;

alter table public.qorpera_login_mail_settings add column agreements boolean not null default false;
comment on column public.qorpera_login_mail_settings.agreements is
	'20261001531000: whether people are told by mail what they have to do for somebody outside. Off until an operator turns it on; until then no agent may promise any of it.';
alter table public.qorpera_login_mail_settings add column agreements_off_at timestamptz;
create function public.qorpera_agreement_mails_switched()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	new.agreements_off_at := case when not new.agreements then clock_timestamp() end;
	return new;
end $$;
create trigger qorpera_agreement_mails_switched before update of agreements on public.qorpera_login_mail_settings
	for each row when (new.agreements is distinct from old.agreements) execute function public.qorpera_agreement_mails_switched();
-- WHY: what the thread last heard of it. Somebody outside may have been told the same, so a change is said to the thread, and nothing is said twice.
alter table public.qorpera_agreements add column reach_told text check (reach_told in ('offer', 'promise'));

alter table public.qorpera_agreement_news
	add column mail_id uuid not null default extensions.gen_random_uuid(),
	add column tries smallint not null default 0 check (tries >= 0),
	add column tried_at timestamptz,
	add column next_try_at timestamptz,
	add column lease_id uuid,
	add column sent_at timestamptz,
	add column provider_message_id text check (char_length(provider_message_id) between 1 and 256),
	add column last_error text check (char_length(last_error) between 1 and 500),
	add column over boolean not null default false,
	add column refused_at timestamptz,
	add column refused_to text,
	add check ((refused_at is null) = (refused_to is null)),
	add constraint qorpera_agreement_news_mail unique (mail_id);
do $$
declare v_rule record; v_new constant jsonb := '{"qorpera_agreement_news": "''unreached''", "qorpera_agreement_events": "''unreached''::text, ''reached''"}';
begin
	for v_rule in select known.conname as name, known.conrelid::regclass as of_table, class.relname, pg_get_constraintdef(known.oid) as says from pg_constraint as known join pg_class as class on class.oid = known.conrelid
		where known.contype = 'c' and (class.oid = 'public.qorpera_agreement_news'::regclass and pg_get_constraintdef(known.oid) like '%untaken%' or class.oid = 'public.qorpera_agreement_events'::regclass and pg_get_constraintdef(known.oid) like '%fell_through%') loop
		if v_rule.says not like '%ARRAY[%' then raise exception '20261001531000: % keeps its kinds another way', v_rule.of_table; end if;
		execute format('alter table %s drop constraint %I', v_rule.of_table, v_rule.name);
		execute format('alter table %s add constraint %I %s', v_rule.of_table, v_rule.name, replace(v_rule.says, 'ARRAY[', 'ARRAY[' || (v_new ->> v_rule.relname) || '::text, '));
	end loop;
end $$;
create index qorpera_agreement_events_reach on public.qorpera_agreement_events(at) where kind in ('unreached', 'reached');
create index qorpera_agreement_news_open on public.qorpera_agreement_news(at) where not over;

-- WHY: a mail that nobody can hand over reaches nobody, so the yes of an operator alone lets no agent promise anything.
create or replace function public.qorpera_agreement_mails_on()
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select settings.agreements from public.qorpera_login_mail_settings as settings), false)
		and not exists (select 1 from public.qorpera_platform_mails as sender where sender.mail = 'login' and sender.trouble is not null)
$$;

-- WHY: an address the sender has refused for good stays refused until another one stands there, or a later mail has gone to it after all.
create function public.qorpera_agreement_reaches(p_user_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from auth.users as account where account.id = p_user_id and account.email_confirmed_at is not null and btrim(account.email) <> ''
		and not exists (select 1 from public.qorpera_agreement_news as refused where refused.user_id = p_user_id and refused.refused_to = md5(lower(btrim(account.email)))
			and not exists (select 1 from public.qorpera_agreement_news as later where later.user_id = p_user_id and later.sent_at > refused.refused_at)))
$$;

-- WHY: a reminder that can not arrive is none, and then a customer waits at a door all the same.
create or replace function public.qorpera_agreement_may_promise(p_agreement public.qorpera_agreements)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_agreement.ended_at is null and p_agreement.cancelled_at is null and public.qorpera_agreement_is_taken(p_agreement) and public.qorpera_agreement_writer(p_agreement.profile_id, p_agreement.taken_by)
		and public.qorpera_agreement_mails_on() and public.qorpera_agreement_reaches(p_agreement.taken_by)
$$;

-- WHY: a fault of some minutes wakes nobody, and one that stands wakes ten in a pass and not every company at once.
create function public.qorpera_agreement_reach_looked_at(p_agreement public.qorpera_agreements, p_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare v_kind constant text := case when public.qorpera_agreement_may_promise(p_agreement) then 'reached' else 'unreached' end; v_settings public.qorpera_login_mail_settings%rowtype; v_why text; v_seq bigint;
begin
	if p_agreement.reach_told is not distinct from (case v_kind when 'reached' then 'promise' else 'offer' end) then return; end if;
	if v_kind = 'unreached' then
		select settings.* into v_settings from public.qorpera_login_mail_settings as settings;
		v_why := case when v_settings.agreements is not true then case when p_agreement.reach_told = 'promise' and v_settings.agreements_off_at <= p_at - interval '30 minutes' then 'off' end
			when not public.qorpera_agreement_mails_on() then (select 'trouble' from public.qorpera_platform_mails as sender where sender.mail = 'login' and sender.since <= p_at - interval '30 minutes') else 'address' end;
		if v_why is null then return; end if;
	end if;
	if (select count(*) >= 10 from public.qorpera_agreement_events as said where said.kind in ('unreached', 'reached') and said.at >= p_at) then return; end if;
	update public.qorpera_agreements set reach_told = case v_kind when 'reached' then 'promise' else 'offer' end, changed_at = p_at where id = p_agreement.id;
	if v_kind = 'reached' then
		delete from public.qorpera_agreement_news where agreement_id = p_agreement.id and user_id = p_agreement.taken_by and opened = p_agreement.opened and occasion = 'unreached';
		perform public.qorpera_agreement_told(p_agreement.id, p_agreement.taken_by);
	else
		perform public.qorpera_agreement_tells(p_agreement, p_agreement.taken_by, 'unreached', p_at);
		update public.qorpera_member_notifications set subject = subject || jsonb_build_object('why', v_why) where kind = 'agreement' and dedupe_key = p_agreement.id::text and user_id = p_agreement.taken_by and acknowledged_at is null;
	end if;
	v_seq := public.qorpera_thread_platform_notes(p_agreement.thread_id, 'said', format(case coalesce(v_why, v_kind) when 'reached' then '%s has taken agreement %s and is reminded by mail now, so it may be promised.'
		when 'off' then 'The platform''s mail about agreements has been switched off, so nobody reminds %s of agreement %s, and it is only an offer.'
		when 'trouble' then 'The platform''s mail is not going out, so nobody reminds %s of agreement %s, and it is only an offer until it does.'
		else 'No mail reaches %s, who has taken agreement %s, so nobody reminds them and it is only an offer. They have to confirm their address in Qorpera, or somebody else here takes it.' end, p_agreement.taken_by_name, p_agreement.number), null, true, true);
	update public.qorpera_thread_entries set agreement_id = p_agreement.id where thread_id = p_agreement.thread_id and seq = v_seq;
	perform public.qorpera_agreement_happens(p_agreement, v_kind, null, p_agreement.taken_by_name, null, v_seq);
	perform public.qorpera_agreement_asks_agent(p_agreement, p_at, false);
end $$;

-- WHY: looked at again when it is handed over, so that nobody reads in a mail what somebody has answered since. What the agent wrote stays on the card; the mail has who, where and when.
create function public.qorpera_agreement_mail(p_news public.qorpera_agreement_news, p_at timestamptz)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('mail_id', p_news.mail_id, 'recipient_email', account.email, 'language', coalesce((select told.language from public.qorpera_member_app_languages as told where told.user_id = p_news.user_id), 'en'),
		'kind', told.kind, 'company', company.name, 'profile_id', agreement.profile_id, 'agreement_id', agreement.id, 'with', agreement.outside_name, 'where', agreement.place,
		'day', to_char(agreement.day, 'YYYY-MM-DD'), 'time', to_char(agreement.at_time, 'HH24:MI'),
		'before', case when told.kind = 'moved' then jsonb_build_object('where', agreement.taken_as -> 'where', 'day', agreement.taken_as -> 'day', 'time', agreement.taken_as -> 'time') end)
	from public.qorpera_agreements as agreement join public.qorpera_profiles as company on company.id = agreement.profile_id
	join auth.users as account on account.id = p_news.user_id and account.email_confirmed_at is not null and btrim(account.email) <> ''
	cross join lateral (select case when p_news.occasion in ('untaken', 'untaken_soon', 'nobody_answers') then 'untaken' when p_news.occasion in ('day_before', 'hours_before') then 'reminder' else p_news.occasion end as kind) as told
	where agreement.id = p_news.agreement_id and agreement.opened = p_news.opened and agreement.ended_at is null and public.qorpera_agreement_writer(agreement.profile_id, p_news.user_id)
		and case told.kind
			when 'untaken' then agreement.cancelled_at is null and not public.qorpera_agreement_is_taken(agreement) and not public.qorpera_agreement_cannot(agreement, p_news.user_id)
				and coalesce(public.qorpera_agreement_over_at(agreement) > p_at, true)
				and (p_news.occasion <> 'nobody_answers' or not exists (select 1 from public.qorpera_agreement_news as other where other.agreement_id = p_news.agreement_id and other.user_id = p_news.user_id and other.opened = p_news.opened
					and other.occasion in ('untaken', 'untaken_soon')))
			when 'reminder' then agreement.taken_by = p_news.user_id and public.qorpera_agreement_is_taken(agreement) and public.qorpera_agreement_over_at(agreement) > p_at
			when 'moved' then agreement.taken_by = p_news.user_id and agreement.cancelled_at is null and not public.qorpera_agreement_is_taken(agreement)
			when 'cancelled' then agreement.taken_by = p_news.user_id and agreement.cancelled_at is not null end
$$;

create function public.qorpera_agreement_mails_open(p_at timestamptz)
returns setof public.qorpera_agreement_news language sql stable security definer set search_path = '' as $$
	select news.* from public.qorpera_agreement_news as news where (select settings.agreements from public.qorpera_login_mail_settings as settings)
		and not news.over and news.sent_at is null and news.at > p_at - interval '12 hours' and coalesce(news.next_try_at, news.at) <= p_at order by news.at, news.mail_id
$$;

create function public.qorpera_claim_agreement_mails(p_limit integer, p_lease_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_now constant timestamptz := clock_timestamp(); v_news public.qorpera_agreement_news%rowtype; v_job jsonb; v_jobs jsonb := '[]';
begin
	if auth.role() is distinct from 'service_role' then raise exception 'Agreement mails are the platform''s own' using errcode = '42501'; end if;
	if p_limit is null or p_limit not between 1 and 50 or p_lease_id is null then raise exception 'agreement mail claim is invalid' using errcode = '22023'; end if;
	if not pg_try_advisory_xact_lock(hashtextextended('qorpera.agreement_mails', 0)) then return v_jobs; end if;
	for v_news in select open.* from public.qorpera_agreement_mails_open(v_now) as open loop
		exit when jsonb_array_length(v_jobs) >= p_limit;
		v_job := public.qorpera_agreement_mail(v_news, v_now);
		update public.qorpera_agreement_news set over = v_job is null, tries = tries + (v_job is not null)::integer, tried_at = case when v_job is not null then v_now else tried_at end,
			lease_id = p_lease_id, next_try_at = case when v_job is not null then v_now + interval '5 minutes' end where mail_id = v_news.mail_id;
		if v_job is not null then v_jobs := v_jobs || jsonb_build_array(v_job || jsonb_build_object('lease_id', p_lease_id)); end if;
	end loop;
	return v_jobs;
end $$;

create function public.qorpera_finish_agreement_mail(p_mail_id uuid, p_lease_id uuid, p_provider_message_id text, p_error text default null, p_retryable boolean default false)
returns text language plpgsql security definer set search_path = '' as $$
declare v_news public.qorpera_agreement_news%rowtype;
begin
	if auth.role() is distinct from 'service_role' then raise exception 'Agreement mails are the platform''s own' using errcode = '42501'; end if;
	if (nullif(btrim(p_provider_message_id), '') is null) = (p_error is null) then raise exception 'an agreement mail is sent or it is not' using errcode = '22023'; end if;
	update public.qorpera_agreement_news set refused_at = case when p_error is not null and p_retryable is not true then clock_timestamp() end,
		refused_to = case when p_error is not null and p_retryable is not true then (select md5(lower(btrim(coalesce(account.email, '')))) from auth.users as account where account.id = user_id) end,
		sent_at = case when p_error is null then clock_timestamp() end, provider_message_id = left(btrim(p_provider_message_id), 256),
		last_error = left(coalesce(nullif(btrim(p_error), ''), case when p_error is not null then 'The mail failed' end), 500), over = p_error is null or p_retryable is not true,
		next_try_at = case when p_error is not null and p_retryable is true then clock_timestamp() + interval '10 minutes' end, lease_id = null
	where mail_id = p_mail_id and lease_id = p_lease_id and not over returning * into v_news;
	if v_news.mail_id is null then raise exception 'the agreement mail is not held by this sender' using errcode = '55000'; end if;
	return case when v_news.sent_at is not null then 'sent' when v_news.over then 'failed' else 'again' end;
end $$;

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_agreement_looked_after(uuid,timestamptz)', E'\tif public.qorpera_agreement_is_taken(v_held) then\n', E'\tif public.qorpera_agreement_is_taken(v_held) then\n\t\tperform public.qorpera_agreement_reach_looked_at(v_held, p_at);\n'],
		array['public.qorpera_answer_agreement(uuid,integer,text,text)', E'\t\tv_wakes := public.qorpera_agreement_may_promise(v_new);\n', E'\t\tv_wakes := public.qorpera_agreement_may_promise(v_new);\n\t\tupdate public.qorpera_agreements set reach_told = case when v_wakes then ''promise'' end where id = v_new.id;\n'],
		array['public.qorpera_agreement_answer(public.qorpera_agreements)', E'and means to do it, but nobody here is reminded by mail yet. Promise nothing.', E'and means to do it, but no mail reminds them. Promise nothing.'],
		-- WHY: with a member's name for the one outside, a line of theirs would read as that member's word. A customer may share a name, and then there is a way to reach them that is nobody's here.
		array['public.qorpera_thread_agrees(jsonb,jsonb)', E'\tif public.qorpera_threads_insider(v_thread.profile_id, v_new.outside_reach) then\n\t\treturn public.qorpera_thread_refuses(''not_outside'', ''with is somebody outside the company. Who does it here goes into for.''); end if;\n',
			E'\tif public.qorpera_threads_insider(v_thread.profile_id, v_new.outside_reach) or v_new.outside_reach is null and exists (select 1 from public.qorpera_profile_members as member\n'
			|| E'\t\twhere member.profile_id = v_thread.profile_id and lower(public.qorpera_threads_member_name(member.profile_id, member.user_id)) = lower(v_new.outside_name)) then\n'
			|| E'\t\treturn public.qorpera_thread_refuses(''not_outside'', ''with is somebody outside the company. Who does it here goes into for. When somebody outside has the same name as one here, say in reach how to get hold of them.''); end if;\n'],
		-- WHY: who took it has the last word about it; that a mail does not reach them is the platform's.
		array['public.qorpera_thread_agreements(public.qorpera_threads,timestamptz)', E'answer.kind not in (''made'', ''moved'', ''cancelled'')', E'answer.kind not in (''made'', ''moved'', ''cancelled'', ''unreached'', ''reached'')'],
		array['public.qorpera_agreements_note(uuid)', E'when ''left'' then '' had taken it and is not here any more''', E'when ''left'' then '' had taken it and is not here any more'' when ''unreached'' then '' has taken it, but no mail reminds them, so do not promise it'''],
		array['public.qorpera_agreements_note(uuid)', E'(''seen'', ''cannot'', ''fell_through'', ''left'')', E'(''seen'', ''cannot'', ''fell_through'', ''left'', ''unreached'', ''reached'')']];
	v_definition text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		if (char_length(v_definition) - char_length(replace(v_definition, v_patches[v_i][2], ''))) / char_length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001531000 does not know % any more (%)', v_patches[v_i][1], v_i; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $$;

do $$
declare v_function regprocedure; v_definition text; v_old constant text := E'\tif not public.qorpera_login_mails_enabled() then return false; end if;\n';
begin
	foreach v_function in array array['public.qorpera_agreement_mails_on()', 'public.qorpera_agreement_mail(public.qorpera_agreement_news,timestamptz)', 'public.qorpera_agreement_mails_open(timestamptz)',
		'public.qorpera_agreement_reaches(uuid)', 'public.qorpera_agreement_mails_switched()', 'public.qorpera_agreement_may_promise(public.qorpera_agreements)', 'public.qorpera_agreement_reach_looked_at(public.qorpera_agreements,timestamptz)',
		'public.qorpera_claim_agreement_mails(integer,uuid)', 'public.qorpera_finish_agreement_mail(uuid,uuid,text,text,boolean)']::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker', v_function);
	end loop;
	grant execute on function public.qorpera_claim_agreement_mails(integer,uuid), public.qorpera_finish_agreement_mail(uuid,uuid,text,text,boolean) to service_role;
	v_definition := pg_get_functiondef('public.qorpera_login_mail_tick()'::regprocedure);
	if (char_length(v_definition) - char_length(replace(v_definition, v_old, ''))) / char_length(v_old) <> 1 then raise exception '20261001531000 does not know the tick of the login mails any more'; end if;
	-- WHY: one call of the function sends both kinds, so a tick that has one of them to hand over need not look for the other.
	execute replace(v_definition, v_old, E'\tif exists (select 1 from public.qorpera_agreement_mails_open(clock_timestamp())) then\n\t\tperform public.qorpera_hand_over_mails(''login'');\n\t\treturn true;\n\tend if;\n' || v_old);
end $$;
