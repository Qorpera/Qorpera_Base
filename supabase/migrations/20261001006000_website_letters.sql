set local lock_timeout = '3s';

create function pg_temp.website_letter_patch(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target);
begin
	if p_old = '' or (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old) <> 1 then
		raise exception 'Website letter integration differs: % near %', p_target, left(p_old, 80); end if;
	execute replace(v_definition, p_old, p_new);
end
$$;

alter table public.qorpera_event_deliveries add column website_letter boolean not null default false;
alter table public.qorpera_mail_received add column sender_unchecked boolean not null default false;
create index qorpera_mail_received_unchecked on public.qorpera_mail_received (profile_id, lower(from_address))
	where sender_unchecked;

create table public.qorpera_website_letter_counts (
	scope text not null check (scope in ('network-minute', 'network-day', 'network-miss-day', 'visitor-minute', 'visitor-day',
		'mailbox-minute', 'mailbox-hour', 'mailbox-day', 'company-hour', 'wake-hour')),
	key text not null check (char_length(key) between 1 and 200),
	starts_at timestamptz not null,
	letters integer not null default 0 check (letters >= 0),
	bytes bigint not null default 0 check (bytes >= 0),
	primary key (scope, key, starts_at)
);
create index qorpera_website_letter_counts_starts on public.qorpera_website_letter_counts (starts_at);
alter table public.qorpera_website_letter_counts enable row level security;
revoke all on table public.qorpera_website_letter_counts from public, anon, authenticated, service_role;

create function public.qorpera_count_website_letter(p_scope text, p_key text, p_starts_at timestamptz, p_most integer,
	p_bytes bigint default 0, p_most_bytes bigint default null)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
	if p_most < 1 or p_bytes > p_most_bytes then return false; end if;
	insert into public.qorpera_website_letter_counts as counted (scope, key, starts_at, letters, bytes)
	values (p_scope, p_key, p_starts_at, 1, p_bytes)
	on conflict (scope, key, starts_at) do update
	set letters = counted.letters + 1, bytes = counted.bytes + excluded.bytes
	where counted.letters < p_most and (p_most_bytes is null or counted.bytes + excluded.bytes <= p_most_bytes);
	return found;
end
$$;
revoke all on function public.qorpera_count_website_letter(text, text, timestamptz, integer, bigint, bigint)
	from public, anon, authenticated, service_role;

create function public.qorpera_website_letter_door()
returns timestamptz language sql stable set search_path = '' as $$
	select nullif(current_setting('qorpera.website_letter_door', true), '')::timestamptz
$$;
revoke all on function public.qorpera_website_letter_door() from public, anon, authenticated, service_role;

create function public.qorpera_receive_website_letter(p_letter_id text, p_mailbox text, p_network text, p_message text,
	p_trial boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2s'
as $$
declare
	c_network_minute constant integer := 20;
	c_network_day constant integer := 200;
	c_network_misses constant integer := 20;
	c_visitor_minute constant integer := 4;
	c_visitor_day constant integer := 20;
	c_mailbox_minute constant integer := 12;
	c_mailbox_day constant integer := 200;
	c_budget_share constant integer := 20;
	c_wakes_hour constant integer := 3;
	c_wake_batch constant integer := 20;
	v_now timestamptz := clock_timestamp();
	v_minute timestamptz := date_trunc('minute', v_now);
	v_hour timestamptz := date_trunc('hour', v_now, 'UTC');
	v_day timestamptz := date_trunc('day', v_now, 'UTC');
	v_settings public.qorpera_mail_settings%rowtype;
	v_intake public.qorpera_event_intake_settings%rowtype;
	v_mailbox public.qorpera_company_mailboxes%rowtype;
	v_hook public.qorpera_event_hooks%rowtype;
	v_network text;
	v_visitor text;
	v_shown_at timestamptz := v_now;
	v_result jsonb;
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Website letters come through their own door' using errcode = '42501'; end if;
	if p_letter_id is null or p_letter_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
		or p_mailbox is null or char_length(p_mailbox) not between 3 and 320 or p_mailbox !~ '^[a-z0-9._-]+@[a-z0-9.-]+$'
		or p_network is null or char_length(p_network) > 64 or p_trial is null
		or (p_message is null) <> p_trial or octet_length(p_message) > 262144 then
		raise exception 'The letter is malformed' using errcode = '22023'; end if;
	v_network := encode(extensions.digest(v_day::text || '|' || p_network, 'sha256'), 'hex');
	if exists (select 1 from public.qorpera_website_letter_counts where scope = 'network-miss-day' and key = v_network
			and starts_at = v_day and letters >= c_network_misses)
		or not public.qorpera_count_website_letter('network-minute', v_network, v_minute, c_network_minute)
		or not public.qorpera_count_website_letter('network-day', v_network, v_day, c_network_day) then
		return jsonb_build_object('outcome', 'limited'); end if;
	select settings.* into v_settings from public.qorpera_mail_settings as settings;
	if not coalesce(v_settings.enabled, false) or v_settings.domain is null then
		return jsonb_build_object('outcome', 'unavailable'); end if;
	select mailbox.* into v_mailbox from public.qorpera_company_mailboxes as mailbox
	where mailbox.local_part || '@' || v_settings.domain = p_mailbox and mailbox.local_part = split_part(p_mailbox, '@', 1)
		and mailbox.removed_at is null
		and not exists (select 1 from public.qorpera_google_mailboxes as google where google.mailbox_id = mailbox.id);
	select hook.* into v_hook from public.qorpera_event_hooks as hook where hook.id = v_mailbox.hook_id;
	if v_hook.id is null or v_hook.status <> 'active' or v_hook.proof <> 'mail'
		or public.qorpera_company_deleting(v_hook.profile_id) then
		perform public.qorpera_count_website_letter('network-miss-day', v_network, v_day, c_network_misses);
		return jsonb_build_object('outcome', 'unknown');
	end if;
	if p_trial then return jsonb_build_object('outcome', 'open'); end if;
	if exists (select 1 from public.qorpera_event_deliveries as earlier where earlier.hook_id = v_hook.id
		and earlier.status = 'verified' and earlier.delivery_key = 'mail:' || p_letter_id) then
		return jsonb_build_object('outcome', 'duplicate'); end if;
	select settings.* into v_intake from public.qorpera_event_intake_settings as settings;
	v_visitor := v_network || '|' || v_hook.id::text;
	if not public.qorpera_count_website_letter('visitor-minute', v_visitor, v_minute, c_visitor_minute)
		or not public.qorpera_count_website_letter('visitor-day', v_visitor, v_day, c_visitor_day)
		or not public.qorpera_count_website_letter('mailbox-minute', v_hook.id::text, v_minute, c_mailbox_minute)
		or not public.qorpera_count_website_letter('company-hour', v_hook.profile_id::text, v_hour,
			greatest(v_intake.company_hourly_deliveries / c_budget_share, 1), octet_length(p_message),
			v_intake.company_hourly_bytes / c_budget_share)
		or not public.qorpera_count_website_letter('mailbox-day', v_hook.id::text, v_day, c_mailbox_day) then
		return jsonb_build_object('outcome', 'limited'); end if;
	if not public.qorpera_count_website_letter('mailbox-hour', v_hook.id::text, v_hour, c_wakes_hour) then
		v_shown_at := v_hour + interval '1 hour';
		while not public.qorpera_count_website_letter('wake-hour', v_hook.id::text, v_shown_at, c_wake_batch) loop
			v_shown_at := v_shown_at + interval '1 hour';
		end loop;
	end if;
	perform set_config('qorpera.website_letter_door', v_shown_at::text, true);
	v_result := public.qorpera_receive_mail(p_letter_id, array[p_mailbox], p_message);
	perform set_config('qorpera.website_letter_door', '', true);
	return jsonb_build_object('outcome', coalesce(v_result #>> '{results,0,outcome}', v_result ->> 'outcome', 'unavailable'));
end
$$;
revoke all on function public.qorpera_receive_website_letter(text, text, text, text, boolean)
	from public, anon, authenticated, service_role;
grant execute on function public.qorpera_receive_website_letter(text, text, text, text, boolean) to service_role;

select pg_temp.website_letter_patch('public.qorpera_receive_mail(text,text[],text)'::regprocedure,
	$old$	v_headers jsonb;
	v_google jsonb$old$,
	$new$	v_headers jsonb;
	v_website timestamptz := public.qorpera_website_letter_door();
	v_google jsonb$new$);
select pg_temp.website_letter_patch('public.qorpera_receive_mail(text,text[],text)'::regprocedure,
	$old$		if not v_imported and (select count(*) from public.qorpera_event_deliveries as recent
			where recent.hook_id = v_hook.id and$old$,
	$new$		if not v_imported and v_website is null and (select count(*) from public.qorpera_event_deliveries as recent
			where recent.hook_id = v_hook.id and not recent.website_letter and$new$);
select pg_temp.website_letter_patch('public.qorpera_receive_mail(text,text[],text)'::regprocedure,
	$old$		if not v_imported and (v_used_deliveries$old$,
	$new$		if not v_imported and v_website is null and (v_used_deliveries$new$);
select pg_temp.website_letter_patch('public.qorpera_receive_mail(text,text[],text)'::regprocedure,
	$old$			body, body_bytes, body_sha256, verified_at
		) values ($old$,
	$new$			body, body_bytes, body_sha256, verified_at, website_letter
		) values ($new$);
select pg_temp.website_letter_patch('public.qorpera_receive_mail(text,text[],text)'::regprocedure,
	$old$v_body, octet_length(v_body), v_sha256, clock_timestamp()
$old$,
	$new$v_body, octet_length(v_body), v_sha256, coalesce(v_website, clock_timestamp()),
			v_website is not null
$new$);
select pg_temp.website_letter_patch('public.qorpera_receive_mail(text,text[],text)'::regprocedure,
	$old$		if not v_imported then
			insert into public.qorpera_event_intake_usage$old$,
	$new$		if not v_imported and v_website is null then
			insert into public.qorpera_event_intake_usage$new$);
select pg_temp.website_letter_patch('public.qorpera_receive_mail(text,text[],text)'::regprocedure,
	$old$			v_headers ->> 'delivered-to', v_headers ->> 'from', v_headers ->> 'subject');$old$,
	$new$			v_headers ->> 'delivered-to', v_headers ->> 'from', v_headers ->> 'subject');
		if v_website is not null then
			update public.qorpera_mail_received set sender_unchecked = true where delivery_id = v_delivery_id;
		end if;$new$);

select pg_temp.website_letter_patch(
	'public.qorpera_event_listener_waiting(public.qorpera_event_listener_cursors,jsonb,integer)'::regprocedure,
	$old$			and delivery.verified_at >= $2
$old$,
	$new$			and delivery.verified_at >= $2
			and delivery.verified_at <= clock_timestamp()
$new$);

select pg_temp.website_letter_patch('public.qorpera_purge_event_deliveries(integer)'::regprocedure,
	$old$	return jsonb_build_object('expired', v_expired,$old$,
	$new$	delete from public.qorpera_website_letter_counts as counted
	where counted.starts_at < date_trunc('day', v_now, 'UTC') - interval '1 day';

	return jsonb_build_object('expired', v_expired,$new$);

create function public.qorpera_mail_unchecked_recipients(p_profile_id uuid, p_addresses text[])
returns text[]
language sql
stable
security definer
set search_path = ''
as $$
	select coalesce(array_agg(asked.address order by asked.address), '{}')
	from (select distinct lower(btrim(item)) as address from unnest(p_addresses) as item) as asked
	where exists (select 1 from public.qorpera_mail_received as letter
			where letter.profile_id = p_profile_id and letter.sender_unchecked and lower(letter.from_address) = asked.address)
		and not exists (select 1 from public.qorpera_company_mail_outbox as mail
			where mail.profile_id = p_profile_id and mail.status <> 'cancelled'
				and asked.address = any (mail.recipients_to || mail.recipients_cc))
$$;
revoke all on function public.qorpera_mail_unchecked_recipients(uuid, text[])
	from public, anon, authenticated, service_role;

create function public.qorpera_mail_call_recipients(p_arguments text)
returns text[]
language plpgsql
immutable
set search_path = ''
as $$
declare v_call jsonb; v_addresses text[];
begin
	v_call := p_arguments::jsonb;
	select array_agg(lower(btrim(item.value #>> '{}'))) into v_addresses
	from (select v_call -> 'to' as listed union all select v_call -> 'cc') as field,
		jsonb_array_elements(case when jsonb_typeof(field.listed) = 'array' then field.listed else '[]' end) as item(value)
	where jsonb_typeof(item.value) = 'string';
	return coalesce(v_addresses, '{}');
exception when invalid_text_representation then
	return '{}';
end
$$;
revoke all on function public.qorpera_mail_call_recipients(text) from public, anon, authenticated, service_role;

select pg_temp.website_letter_patch('public.qorpera_record_action_review(jsonb,jsonb)'::regprocedure,
	$old$	v_retry boolean; v_company_before boolean;$old$,
	$new$	v_retry boolean; v_company_before boolean; v_unchecked text[] := '{}';$new$);
select pg_temp.website_letter_patch('public.qorpera_record_action_review(jsonb,jsonb)'::regprocedure,
	$old$	if v_retry then v_decision := 'ask'; end if;$old$,
	$new$	if v_retry then v_decision := 'ask'; end if;
	if p_review ->> 'tool' = 'send_mail' and v_decision <> 'deny' then
		v_unchecked := public.qorpera_mail_unchecked_recipients(v_run.profile_id,
			public.qorpera_mail_call_recipients(p_review #>> '{action,arguments}'));
	end if;
	if cardinality(v_unchecked) > 0 then
		v_decision := 'ask';
		p_review := jsonb_set(p_review, '{reason}', to_jsonb(left(
			'Somebody typed this address into a form on a website, and nobody has checked it. The company has never written to it, so a member decides. '
			|| btrim(p_review ->> 'reason'), 500)));
		p_review := jsonb_set(p_review, '{action,details}', case when jsonb_typeof(p_review #> '{action,details}') = 'object'
			then p_review #> '{action,details}' else '{}'::jsonb end
			|| jsonb_build_object('uncheckedAddress', array_to_string(v_unchecked, ', ')));
		p_review := jsonb_set(p_review, '{proposedRule}', 'null'::jsonb);
	end if;$new$);

select pg_temp.website_letter_patch('public.qorpera_send_agent_mail(jsonb,text,jsonb)'::regprocedure,
	$old$	perform pg_advisory_xact_lock(hashtextextended('qorpera-company-mail:' || v_run.profile_id::text, 0));$old$,
	$new$	perform pg_advisory_xact_lock(hashtextextended('qorpera-company-mail:' || v_run.profile_id::text, 0));
	if cardinality(public.qorpera_mail_unchecked_recipients(v_run.profile_id, v_to || v_cc)) > 0
		and not exists (select 1 from public.qorpera_action_reviews as review
			where review.profile_id = v_run.profile_id and review.staff_agent_id = v_run.staff_agent_id
				and review.tool_name = 'send_mail' and review.answer in ('allow_once', 'always_allow')
				and review.consumed_run_id = v_run.id
				and public.qorpera_mail_call_recipients(review.action ->> 'arguments') @> (v_to || v_cc)) then
		raise exception 'That address was typed into a form on a website and nobody has checked it; the first email to it needs a member''s yes'
			using errcode = '42501'; end if;$new$);

select pg_temp.website_letter_patch('public.qorpera_manage_agent_mail(jsonb,text,jsonb)'::regprocedure,
	$old$			raise exception 'Block sender request is invalid' using errcode = '22023';
		end if;$old$,
	$new$			raise exception 'Block sender request is invalid' using errcode = '22023';
		end if;
		if exists (select 1 from public.qorpera_mail_received as letter,
				public.qorpera_normalize_mail_block_sender(p_request ->> 'sender') as asked
			where letter.profile_id = v_run.profile_id and letter.sender_unchecked
				and case asked.match_kind when 'address' then lower(letter.from_address) = asked.sender
					else '@' || split_part(lower(letter.from_address), '@', 2) = asked.sender end) then
			raise exception 'Somebody typed that address into a form on a website, so it may belong to somebody else; only a member can block it, in Inbox'
				using errcode = '42501';
		end if;$new$);
