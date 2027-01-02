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

-- WHY: a round counts from when it has read its turn, because before that no word of anybody has reached it. One that is still at work has not said yet what it read, and may have written it down already.
create function public.qorpera_thread_rounds_unsaid(p_profile_id uuid)
returns setof public.qorpera_thread_rounds language sql stable security definer set search_path = '' as $$
	select round.* from public.qorpera_by_itself_companies as company join public.qorpera_threads as thread on thread.profile_id = company.profile_id join public.qorpera_thread_rounds as round on round.thread_id = thread.id
	where company.profile_id = p_profile_id and round.asked_at is not null and coalesce(round.ended_at, 'infinity') > company.named_at and (round.ended_at is null or public.qorpera_heard_outside_kinds(round.leaves -> 'heard') is null)
$$;
create function public.qorpera_threads_heard_unknown(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$ select exists (select 1 from public.qorpera_thread_rounds_unsaid(p_profile_id)) $$;

-- WHY: what another agent writes into the company's files keeps no trace of where it is from, so its being at work is what counts. Strangers who try a hand-in write nothing there.
create function public.qorpera_others_wakes(p_profile_id uuid)
returns setof public.qorpera_wake_occurrences language sql stable security definer set search_path = '' as $$
	select wake.* from public.qorpera_by_itself_companies as company join public.qorpera_wake_occurrences as wake on wake.profile_id = company.profile_id
	where company.profile_id = p_profile_id and wake.run_id is not null and coalesce(wake.finished_at, 'infinity') > company.named_at
		and not (wake.source_kind = 'worker-dispatch' and (exists (select 1 from public.qorpera_thread_rounds as round where round.worker_id = wake.source_id)
			or exists (select 1 from public.qorpera_surface_sessions as stranger where stranger.worker_id = wake.source_id and stranger.tries_session_id is not null)))
$$;
create function public.qorpera_others_at_work(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$ select exists (select 1 from public.qorpera_others_wakes(p_profile_id)) $$;
revoke all on function public.qorpera_heard_outside_kinds(jsonb), public.qorpera_thread_round_heard(), public.qorpera_thread_told_by_an_agent(), public.qorpera_outside_words_in_folder(uuid), public.qorpera_thread_rounds_unsaid(uuid), public.qorpera_threads_heard_unknown(uuid), public.qorpera_others_at_work(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;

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

alter table public.qorpera_by_itself_verdicts add column held_by jsonb not null default '{}' check (jsonb_typeof(held_by) = 'object');
comment on column public.qorpera_by_itself_verdicts.held_by is
	'20261001577000: who and what stands behind the reasons in held that come from outside words, and since when. Only for reading the silent run.';

create function public.qorpera_by_itself_held_by(p_profile_id uuid, p_hand_in_id uuid, p_held text[], p_at timestamptz)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_strip_nulls(jsonb_build_object(
		'heard_outside', case when 'heard_outside' = any (p_held) then (select jsonb_agg(jsonb_build_object('thread', mark.number, 'own', mark.own, 'what', mark.what, 'since', mark.since, 'daysAgo', floor(extract(epoch from p_at - mark.since::timestamptz) / 86400)) order by mark.since, mark.number, mark.what)
			from (select thread.number, thread.id = (select hand_in.thread_id from public.qorpera_thread_hand_ins as hand_in where hand_in.id = p_hand_in_id) as own, heard.key as what, heard.value as since
				from public.qorpera_threads as thread cross join lateral jsonb_each_text(thread.heard_outside) as heard where thread.profile_id = p_profile_id order by heard.value limit 20) as mark) end,
		'heard_unknown', case when 'heard_unknown' = any (p_held) then (select jsonb_build_object('ended', count(*) filter (where round.ended_at is not null), 'atWork', count(*) filter (where round.ended_at is null),
				'last', public.qorpera_thread_time(max(round.ended_at)), 'threads', jsonb_agg(distinct thread.number)) from public.qorpera_thread_rounds_unsaid(p_profile_id) as round join public.qorpera_threads as thread on thread.id = round.thread_id) end,
		'others_at_work', case when 'others_at_work' = any (p_held) then (select jsonb_agg(jsonb_build_object('agent', other.agent, 'for', other.source_kind, 'runs', other.runs, 'last', public.qorpera_thread_time(other.last)) order by other.last desc, other.agent)
			from (select coalesce(staff.display_name, 'Somebody') as agent, wake.source_kind, count(*) as runs, max(least(coalesce(wake.finished_at, p_at), p_at)) as last
				from public.qorpera_others_wakes(p_profile_id) as wake left join public.qorpera_profile_staff as staff on staff.profile_id = wake.profile_id and staff.staff_agent_id = wake.staff_agent_id group by 1, 2 order by 4 desc limit 20) as other) end,
		'outside_in_folder', case when 'outside_in_folder' = any (p_held) then (select jsonb_agg(jsonb_build_object('place', place.path, 'newest', public.qorpera_thread_time(found.newest)) order by place.path)
			from unnest(array['digital-post', 'bank', 'hooks']) as place(path) cross join lateral (select max(entry.updated_at) as newest from public.qorpera_company_cofounders as cofounder join public.qorpera_folder_entries as entry on entry.environment_id = cofounder.environment_id
				where cofounder.profile_id = p_profile_id and entry.parent_key_sha256 = extensions.digest(public.qorpera_folder_key(place.path), 'sha256')) as found where found.newest is not null) end))
$$;
revoke all on function public.qorpera_by_itself_held_by(uuid, uuid, text[], timestamptz), public.qorpera_others_wakes(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;

do $do$
declare
	v_decides constant text := pg_get_functiondef('public.qorpera_by_itself_decides(uuid)'::regprocedure);
	v_held constant text := 'held = public.qorpera_by_itself_holds(v_verdict, v_verdict.decided_at)';
	v_compared text := pg_get_functiondef('public.qorpera_by_itself_compared(uuid)'::regprocedure);
	v_note constant text := obj_description('public.qorpera_by_itself_compared(uuid)'::regprocedure, 'pg_proc');
	v_cuts constant text[][] := array[
		array['live_at timestamp with time zone, taken_back_at timestamp with time zone)', 'live_at timestamp with time zone, taken_back_at timestamp with time zone, only_held_by text, held_by jsonb)'],
		array[E'verdict.live_at, verdict.taken_back_at\n', E'verdict.live_at, verdict.taken_back_at,\n\t\tcase when verdict.goes and cardinality(held.real) = 1 then held.real[1] end, verdict.held_by\n'],
		array['from public.qorpera_by_itself_verdicts as verdict where', $patch$from public.qorpera_by_itself_verdicts as verdict cross join lateral (select array(select reason from unnest(verdict.held) as reason where reason <> all (array['only_watching', 'company_off', 'thing_off', 'network_open'])) as real) as held where$patch$]];
	v_i integer;
begin
	if (char_length(v_decides) - char_length(replace(v_decides, v_held, ''))) / char_length(v_held) <> 1 then raise exception '20261001577000 does not know qorpera_by_itself_decides any more'; end if;
	execute replace(v_decides, v_held, v_held || ', held_by = public.qorpera_by_itself_held_by(v_verdict.profile_id, v_verdict.hand_in_id, public.qorpera_by_itself_holds(v_verdict, v_verdict.decided_at), v_verdict.decided_at)');
	for v_i in 1 .. array_length(v_cuts, 1) loop
		if (char_length(v_compared) - char_length(replace(v_compared, v_cuts[v_i][1], ''))) / char_length(v_cuts[v_i][1]) <> 1 then raise exception '20261001577000 does not know qorpera_by_itself_compared any more (%)', v_i; end if;
		v_compared := replace(v_compared, v_cuts[v_i][1], v_cuts[v_i][2]);
	end loop;
	drop function public.qorpera_by_itself_compared(uuid);
	execute v_compared;
	execute format('comment on function public.qorpera_by_itself_compared(uuid) is %L', v_note || ' only_held_by is the one safeguard that would have held back what could go; what is merely not switched on yet does not count.');
end $do$;
revoke all on function public.qorpera_by_itself_compared(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;
