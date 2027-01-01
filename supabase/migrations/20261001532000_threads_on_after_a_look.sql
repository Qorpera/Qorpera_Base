set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_switch_threads_on(uuid,text[])') is not null then
		raise exception '20261001532000_threads_on_after_a_look is already applied'; end if;
	if to_regprocedure('public.qorpera_threads_on(uuid)') is null then
		raise exception '20261001532000 needs 20261001524000'; end if;
end $$;

alter table public.qorpera_fill_places_companies add column threads_secrets_read text[];
comment on column public.qorpera_fill_places_companies.threads_secrets_read is
	'20261001532000: the names of the secrets that whoever switched threads on had read. One that is saved or granted later is not in it.';

-- WHY: a thread runs commands of its own, and with a mail provider's key it writes to people outside past every check. The list may be longer than what one shell gets, and never shorter.
create function public.qorpera_threads_secret_names(p_profile_id uuid)
returns text[] language sql stable security definer set search_path = '' as $$
	with company as (
		select known.profile_id, known.environment_id from public.qorpera_company_cofounders as known where known.profile_id = p_profile_id
	), payer as (
		select pulse.owner_user_id as user_id from public.qorpera_surface_automations as pulse where pulse.profile_id = p_profile_id and pulse.key = 'cofounder-pulse'
		union select thread.payer_user_id from public.qorpera_threads as thread where thread.profile_id = p_profile_id and thread.state <> 'ended'
	)
	select coalesce(array_agg(distinct upper(secret.secret_name) order by upper(secret.secret_name)), '{}') from company join public.qorpera_cloud_secrets as secret on secret.profile_id = company.profile_id and secret.environment_id = company.environment_id
	where secret.connector_id = 'environment' and secret.status = 'active' and (secret.owner_kind = 'member' and secret.owner_user_id in (select payer.user_id from payer)
		or secret.owner_kind = 'company' and exists (select 1 from public.qorpera_coding_environment_grants as given where given.secret_id = secret.id and given.status = 'active'))
$$;

create function public.qorpera_switch_threads_on(p_profile_id uuid, p_names_read text[])
returns timestamptz language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare
	v_company public.qorpera_fill_places_companies%rowtype;
	v_read constant text[] := (select coalesce(array_agg(distinct upper(btrim(given.name)) order by upper(btrim(given.name))), '{}') from unnest(p_names_read) as given(name) where btrim(given.name) <> '');
	v_seen text[];
	v_not_read text;
	v_not_there text;
begin
	if p_names_read is null then raise exception 'Hand in the names of the secrets you have read, or an empty list when there are none' using errcode = '22023'; end if;
	select company.* into v_company from public.qorpera_fill_places_companies as company where company.profile_id = p_profile_id for no key update;
	if not found or v_company.sentences_by is distinct from 'session' then raise exception 'This company is not prepared for threads' using errcode = '55000'; end if;
	if v_company.threads_from is not null then raise exception 'Threads are on in this company already, since %', v_company.threads_from using errcode = '55000'; end if;
	v_seen := public.qorpera_threads_secret_names(p_profile_id);
	select string_agg(name, ', ' order by name) into v_not_read from (select unnest(v_seen) except select unnest(v_read)) as more(name);
	select string_agg(name, ', ' order by name) into v_not_there from (select unnest(v_read) except select unnest(v_seen)) as gone(name);
	if v_not_read is not null or v_not_there is not null then
		raise exception 'Threads stay off. % Look again at what this company''s threads can see.', concat_ws(' ', 'You have not read: ' || v_not_read || '.', 'Not there, or not any more: ' || v_not_there || '.') using errcode = '55000'; end if;
	perform set_config('qorpera.threads_looked_at', p_profile_id::text, true);
	update public.qorpera_fill_places_companies set threads_from = clock_timestamp(), threads_secrets_read = v_seen where profile_id = p_profile_id returning * into v_company;
	perform set_config('qorpera.threads_looked_at', '', true);
	return v_company.threads_from;
end $$;

-- WHY: a step that is only written down is left out on the evening it matters.
create function public.qorpera_threads_on_after_a_look()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if current_setting('qorpera.threads_looked_at', true) is distinct from new.profile_id::text then
		raise exception 'Threads are switched on with qorpera_switch_threads_on, and the names of the secrets they will see' using errcode = '55000'; end if;
	return new;
end $$;
create trigger qorpera_threads_on_after_a_look_new before insert on public.qorpera_fill_places_companies
	for each row when (new.threads_from is not null) execute function public.qorpera_threads_on_after_a_look();
create trigger qorpera_threads_on_after_a_look before update of threads_from on public.qorpera_fill_places_companies
	for each row when (new.threads_from is not null and old.threads_from is null) execute function public.qorpera_threads_on_after_a_look();

revoke all on function public.qorpera_threads_secret_names(uuid), public.qorpera_switch_threads_on(uuid,text[]), public.qorpera_threads_on_after_a_look()
	from public, anon, authenticated, service_role, qorpera_secret_broker;
