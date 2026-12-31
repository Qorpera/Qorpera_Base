set local lock_timeout = '3s';

create function pg_temp.mail_apart_patch(p_old text, p_new text)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef('public.qorpera_receive_mail(text,text[],text)'::regprocedure);
begin
	if (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old) <> 1 then
		raise exception 'Mail and hooks integration differs near %', left(p_old, 80); end if;
	execute replace(v_definition, p_old, p_new);
end
$$;

alter table public.qorpera_event_intake_usage
	add column mail_deliveries integer not null default 0 check (mail_deliveries >= 0),
	add column mail_bytes bigint not null default 0 check (mail_bytes >= 0);

select pg_temp.mail_apart_patch(
	'coalesce(sum(usage.deliveries), 0), coalesce(sum(usage.bytes), 0) into v_used_deliveries, v_used_bytes',
	'coalesce(sum(usage.mail_deliveries), 0), coalesce(sum(usage.mail_bytes), 0) into v_used_deliveries, v_used_bytes');
select pg_temp.mail_apart_patch(
	' as usage (profile_id, hour, deliveries, bytes)',
	' as usage (profile_id, hour, mail_deliveries, mail_bytes)');
select pg_temp.mail_apart_patch(
	'set deliveries = usage.deliveries + 1, bytes = usage.bytes + excluded.bytes;',
	'set mail_deliveries = usage.mail_deliveries + 1, mail_bytes = usage.mail_bytes + excluded.mail_bytes;');
