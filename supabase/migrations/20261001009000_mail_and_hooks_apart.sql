set local lock_timeout = '3s';

create function pg_temp.mail_apart_patch(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target);
begin
	if p_old = '' or (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old) <> 1 then
		raise exception 'Mail and hooks integration differs: % near %', p_target, left(p_old, 80); end if;
	execute replace(v_definition, p_old, p_new);
end
$$;

alter table public.qorpera_event_intake_usage
	add column mail_deliveries integer not null default 0 check (mail_deliveries >= 0),
	add column mail_bytes bigint not null default 0 check (mail_bytes >= 0);

create table public.qorpera_mail_sender_usage (
	profile_id uuid not null,
	hour timestamptz not null check (hour = date_trunc('hour', hour, 'UTC')),
	sender_sha256 text not null check (sender_sha256 ~ '^[0-9a-f]{64}$'),
	deliveries integer not null default 0 check (deliveries >= 0),
	bytes bigint not null default 0 check (bytes >= 0),
	primary key (profile_id, sender_sha256, hour)
);
create index qorpera_mail_sender_usage_hour on public.qorpera_mail_sender_usage (hour);
alter table public.qorpera_mail_sender_usage enable row level security;
revoke all on table public.qorpera_mail_sender_usage from public, anon, authenticated, service_role;

create function public.qorpera_mail_sender_keys(p_from text)
returns table (sender_sha256 text, share integer)
language sql
immutable
set search_path = ''
as $$
	select encode(extensions.digest(keyed.key, 'sha256'), 'hex'), keyed.share
	from public.qorpera_mail_party(p_from) as party,
		lateral (values (coalesce(party.address, ''), 4), ('@' || split_part(coalesce(party.address, ''), '@', 2), 2)) as keyed(key, share)
$$;
revoke all on function public.qorpera_mail_sender_keys(text) from public, anon, authenticated, service_role;

create function public.qorpera_mail_sender_has_room(p_profile_id uuid, p_from text, p_bytes bigint,
	p_most_deliveries integer, p_most_bytes bigint)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
	select not exists (
		select 1 from public.qorpera_mail_sender_keys(p_from) as sender,
			lateral (select coalesce(sum(usage.deliveries), 0) as deliveries, coalesce(sum(usage.bytes), 0) as bytes
				from public.qorpera_mail_sender_usage as usage
				where usage.profile_id = p_profile_id and usage.sender_sha256 = sender.sender_sha256
					and usage.hour >= date_trunc('hour', clock_timestamp(), 'UTC') - interval '1 hour') as used
		where used.deliveries > 0 and (used.deliveries >= p_most_deliveries / sender.share
			or used.bytes + p_bytes > p_most_bytes / sender.share))
$$;
revoke all on function public.qorpera_mail_sender_has_room(uuid, text, bigint, integer, bigint)
	from public, anon, authenticated, service_role;

select pg_temp.mail_apart_patch('public.qorpera_receive_mail(text,text[],text)'::regprocedure,
	$old$coalesce(sum(usage.deliveries), 0), coalesce(sum(usage.bytes), 0) into v_used_deliveries, v_used_bytes$old$,
	$new$coalesce(sum(usage.mail_deliveries), 0), coalesce(sum(usage.mail_bytes), 0) into v_used_deliveries, v_used_bytes$new$);
select pg_temp.mail_apart_patch('public.qorpera_receive_mail(text,text[],text)'::regprocedure,
	$old$v_used_deliveries + 1 > v_intake.company_hourly_deliveries$old$,
	$new$v_used_deliveries + 1 > v_intake.company_hourly_deliveries
			or not public.qorpera_mail_sender_has_room(v_hook.profile_id, v_headers ->> 'from',
				octet_length(v_body) + octet_length(v_headers::text), v_intake.company_hourly_deliveries, v_intake.company_hourly_bytes)$new$);
select pg_temp.mail_apart_patch('public.qorpera_receive_mail(text,text[],text)'::regprocedure,
	$old$ as usage (profile_id, hour, deliveries, bytes)$old$,
	$new$ as usage (profile_id, hour, mail_deliveries, mail_bytes)$new$);
select pg_temp.mail_apart_patch('public.qorpera_receive_mail(text,text[],text)'::regprocedure,
	$old$set deliveries = usage.deliveries + 1, bytes = usage.bytes + excluded.bytes;$old$,
	$new$set mail_deliveries = usage.mail_deliveries + 1, mail_bytes = usage.mail_bytes + excluded.mail_bytes;
			insert into public.qorpera_mail_sender_usage as sent (profile_id, hour, sender_sha256, deliveries, bytes)
			select v_hook.profile_id, v_hour, sender.sender_sha256, 1, octet_length(v_body) + octet_length(v_headers::text)
			from public.qorpera_mail_sender_keys(v_headers ->> 'from') as sender order by sender.sender_sha256
			on conflict (profile_id, sender_sha256, hour) do update
			set deliveries = sent.deliveries + 1, bytes = sent.bytes + excluded.bytes;$new$);

select pg_temp.mail_apart_patch('public.qorpera_purge_event_deliveries(integer)'::regprocedure,
	$old$	delete from public.qorpera_event_intake_usage as usage
	where usage.hour < date_trunc('hour', v_now, 'UTC') - interval '1 day';$old$,
	$new$	delete from public.qorpera_event_intake_usage as usage
	where usage.hour < date_trunc('hour', v_now, 'UTC') - interval '1 day';
	delete from public.qorpera_mail_sender_usage as usage
	where usage.hour < date_trunc('hour', v_now, 'UTC') - interval '1 day';$new$);
