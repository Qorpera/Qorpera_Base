create function public.qorpera_heard_outside_kinds(p_heard jsonb)
returns text[] language sql immutable set search_path = '' as $$
	select case when jsonb_typeof(p_heard) = 'array' then (select case when coalesce(bool_and(coalesce(heard.value #>> '{}', '') in ('letters', 'web', 'entries', 'network')), true) then coalesce(array_agg(distinct heard.value #>> '{}'), '{}') end
		from jsonb_array_elements(case when jsonb_typeof(p_heard) = 'array' then p_heard else '[]' end) as heard(value)) end
$$;
comment on function public.qorpera_heard_outside_kinds(jsonb) is
	'20261001577000: the kinds of words from outside that a round says it read. Null when it does not say, or says a kind nobody knows here.';

create function public.qorpera_thread_round_heard()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_kind text;
begin
	for v_kind in select known.kind from unnest(array['letters', 'web', 'entries', 'network']) as known(kind) where jsonb_typeof(new.leaves -> 'heard') = 'array' and new.leaves -> 'heard' ? known.kind loop
		perform public.qorpera_thread_marks(new.thread_id, v_kind); end loop;
	return null;
end $$;
create trigger qorpera_thread_round_heard after update of leaves on public.qorpera_thread_rounds
	for each row when (old.leaves is null and new.leaves is not null) execute function public.qorpera_thread_round_heard();

-- WHY: an agent that is no thread reads the company's mail and pages, and nobody notes what it read. What it tells a thread therefore counts as heard outside.
create function public.qorpera_thread_told_by_an_agent()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	perform public.qorpera_thread_marks(new.thread_id, 'agents');
	return null;
end $$;
create trigger qorpera_thread_told_by_an_agent after insert on public.qorpera_thread_entries
	for each row when (new.from_kind = 'agent') execute function public.qorpera_thread_told_by_an_agent();
update public.qorpera_threads as thread set heard_outside = thread.heard_outside || jsonb_build_object('agents', public.qorpera_thread_time(told.at))
from (select entry.thread_id, min(entry.at) as at from public.qorpera_thread_entries as entry where entry.from_kind = 'agent' group by entry.thread_id) as told where told.thread_id = thread.id and not thread.heard_outside ? 'agents';

-- WHY: a search over the whole folder reads what lies in these places without naming them, so that it lies there is what counts.
create function public.qorpera_outside_words_in_folder(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_company_cofounders as cofounder join public.qorpera_folder_entries as entry on entry.environment_id = cofounder.environment_id
		where cofounder.profile_id = p_profile_id and entry.parent_key_sha256 in (select extensions.digest(public.qorpera_folder_key(place.path), 'sha256') from unnest(array['digital-post', 'bank', 'hooks']) as place(path)))
$$;

-- WHY: a round counts only once it has read its turn, because before that no word of anybody has reached it.
create function public.qorpera_threads_heard_unknown(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_by_itself_companies as company join public.qorpera_threads as thread on thread.profile_id = company.profile_id
			join public.qorpera_thread_rounds as round on round.thread_id = thread.id
		where company.profile_id = p_profile_id and round.asked_at is not null and round.ended_at > company.named_at and public.qorpera_heard_outside_kinds(round.leaves -> 'heard') is null)
$$;

-- WHY: what another agent writes into the company's files keeps no trace of where it is from, so its being at work is what counts. Strangers who try a hand-in write nothing there.
create function public.qorpera_others_at_work(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_by_itself_companies as company join public.qorpera_wake_occurrences as wake on wake.profile_id = company.profile_id
		where company.profile_id = p_profile_id and wake.run_id is not null and coalesce(wake.finished_at, 'infinity') > company.named_at
			and not (wake.source_kind = 'worker-dispatch' and (exists (select 1 from public.qorpera_thread_rounds as round where round.worker_id = wake.source_id)
				or exists (select 1 from public.qorpera_surface_sessions as stranger where stranger.worker_id = wake.source_id and stranger.tries_session_id is not null))))
$$;
revoke all on function public.qorpera_heard_outside_kinds(jsonb), public.qorpera_thread_round_heard(), public.qorpera_thread_told_by_an_agent(), public.qorpera_outside_words_in_folder(uuid), public.qorpera_threads_heard_unknown(uuid), public.qorpera_others_at_work(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;

do $do$
declare
	v_definition constant text := pg_get_functiondef('public.qorpera_by_itself_holds(public.qorpera_by_itself_verdicts,timestamptz)'::regprocedure);
	v_heard constant text := $patch$		case when public.qorpera_threads_heard_outside(p_verdict.profile_id) then 'heard_outside' end,
$patch$;
begin
	if (char_length(v_definition) - char_length(replace(v_definition, v_heard, ''))) / char_length(v_heard) <> 1 then raise exception '20261001577000 does not know qorpera_by_itself_holds any more'; end if;
	execute replace(v_definition, v_heard, v_heard || $patch$		case when public.qorpera_threads_heard_unknown(p_verdict.profile_id) then 'heard_unknown' end,
		case when public.qorpera_others_at_work(p_verdict.profile_id) then 'others_at_work' end,
		case when public.qorpera_outside_words_in_folder(p_verdict.profile_id) then 'outside_in_folder' end,
$patch$);
end $do$;
