set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_fill_places_companies') is null then
		raise exception '20261001005000 needs 20261001004000_fill_places'; end if;
end $$;

alter table public.qorpera_fill_places_companies
	add column sentences_by text check (sentences_by in ('cofounder', 'session'));

create table public.qorpera_to_prove (
	id uuid primary key default extensions.gen_random_uuid(),
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	number integer not null check (number >= 0),
	place text not null check (place in ('aim', 'list', 'drawer', 'ended')),
	says text not null check (char_length(btrim(says)) between 1 and 160),
	shown_when text check (char_length(btrim(shown_when)) between 1 and 200),
	if_false text check (char_length(btrim(if_false)) between 1 and 120),
	rank integer not null default 100,
	fails smallint not null default 0 check (fails >= 0),
	last_seen text check (char_length(last_seen) <= 500),
	ended_as text check (ended_as in ('proven', 'false', 'owner')),
	ended_note text check (char_length(ended_note) between 1 and 500),
	ended_at timestamptz,
	ended_by_session_id uuid references public.qorpera_surface_sessions(id) on delete set null,
	created_at timestamptz not null default clock_timestamp(),
	updated_at timestamptz not null default clock_timestamp(),
	unique (profile_id, number),
	check (place <> 'list' or shown_when is not null),
	check ((place = 'ended') = (ended_as is not null and ended_at is not null and ended_note is not null))
);
create unique index qorpera_to_prove_one_aim on public.qorpera_to_prove(profile_id) where place = 'aim';
create index qorpera_to_prove_place on public.qorpera_to_prove(profile_id, place, rank, number);
create index qorpera_to_prove_ended_by on public.qorpera_to_prove(ended_by_session_id) where ended_by_session_id is not null;
alter table public.qorpera_to_prove enable row level security;
revoke all on public.qorpera_to_prove from public, anon, authenticated, service_role, qorpera_secret_broker;

alter table public.qorpera_surface_sessions
	add column to_prove_id uuid references public.qorpera_to_prove(id) on delete set null,
	add column tries_session_id uuid references public.qorpera_surface_sessions(id) on delete cascade,
	add constraint qorpera_surface_sessions_stranger_internal check (tries_session_id is null or is_internal);
create unique index qorpera_surface_sessions_one_taker on public.qorpera_surface_sessions(to_prove_id)
	where to_prove_id is not null and tries_session_id is null
		and state in ('queued', 'running', 'needs_input', 'reconciling', 'reconciling_running');
create index qorpera_surface_sessions_to_prove on public.qorpera_surface_sessions(to_prove_id) where to_prove_id is not null;
create index qorpera_surface_sessions_tries on public.qorpera_surface_sessions(tries_session_id) where tries_session_id is not null;

create function public.qorpera_sentences_by(p_profile_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select company.sentences_by from public.qorpera_fill_places_companies as company where company.profile_id = p_profile_id
$$;

create function public.qorpera_to_prove_taker(p_entry_id uuid)
returns public.qorpera_surface_sessions language sql stable security definer set search_path = '' as $$
	select session from public.qorpera_surface_sessions as session
	where session.to_prove_id = p_entry_id and session.tries_session_id is null
		and session.state in ('queued', 'running', 'needs_input', 'reconciling', 'reconciling_running')
	limit 1
$$;

create function public.qorpera_to_prove_text(p_profile_id uuid, p_whole boolean, p_mine uuid default null)
returns text language sql stable security definer set search_path = '' as $$
	with entry as (
		select item.*, (public.qorpera_to_prove_taker(item.id)).title as taker
		from public.qorpera_to_prove as item where item.profile_id = p_profile_id
	), line as (
		select entry.place, entry.rank, entry.number, entry.ended_at, case entry.place
			when 'aim' then 'Aim: ' || entry.says
			when 'list' then entry.number || '. ' || entry.says
				|| case when p_whole or entry.id = p_mine then ' Shown when: ' || entry.shown_when else '' end
				|| case when p_whole then coalesce(' If false: ' || entry.if_false, '') else '' end
				|| case when entry.id = p_mine then ' (yours)' else coalesce(' Taken by "' || left(entry.taker, 60) || '".', ' Free.') end
				|| case when p_whole or entry.id = p_mine then coalesce(' Not yet, somebody saw: ' || left(entry.last_seen, 140), '') else '' end
				|| case when p_whole and entry.fails >= 2 then ' LOCKED: say it smaller, or end it as false.' else '' end
			when 'ended' then entry.number || '. ' || entry.says
				|| case when entry.id = p_mine then ' Shown when: ' || entry.shown_when || ' (yours)' else '' end
				|| case entry.ended_as when 'proven' then ' PROVEN' when 'false' then ' FALSE' else ' WITH THE OWNER' end
				|| case when p_whole then ': ' || left(replace(entry.ended_note, ' (moved onto newer work, untried)', ''), 80)
					|| case when entry.ended_note like '% (moved onto newer work, untried)' then ' (moved onto newer work, untried)' else '' end
					else '' end
			end as says
		from entry
		where entry.place <> 'drawer' and (entry.place <> 'list' or entry.taker is not null or entry.id = p_mine
			or public.qorpera_sentences_by(p_profile_id) is distinct from 'session')
	)
	select concat_ws(E'\n',
		(select line.says from line where line.place = 'aim'),
		(select string_agg(line.says, E'\n' order by line.rank, line.number) from line where line.place = 'list'),
		'Ended lately:' || E'\n' || (select string_agg(late.says, E'\n' order by late.ended_at desc) from (
			select * from line where line.place = 'ended' order by line.ended_at desc limit 5) as late),
		case when p_whole then 'With the owner: ' || (select string_agg(entry.number::text, ', ' order by entry.number) from entry
			where entry.ended_as = 'owner') end,
		case when p_whole then 'In the drawer: ' || (select count(*) from entry where entry.place = 'drawer') end,
		case when p_whole then 'Back in the drawer lately: ' || (select string_agg(entry.number::text, ', ' order by entry.number) from entry
			where entry.place = 'drawer' and entry.last_seen like '% The list was full, so it went to the drawer.'
				and entry.updated_at > clock_timestamp() - interval '7 days') end)
$$;

create function public.qorpera_to_prove_add(p_profile_id uuid, p_place text, p_says text, p_shown_when text default null,
	p_if_false text default null, p_rank integer default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
	perform 1 from public.qorpera_fill_places_companies as company where company.profile_id = p_profile_id for no key update;
	insert into public.qorpera_to_prove(profile_id, number, place, says, shown_when, if_false, rank)
	select p_profile_id, coalesce(max(item.number), 0) + 1, p_place, btrim(p_says), btrim(p_shown_when), btrim(p_if_false),
		coalesce(p_rank, 100)
	from public.qorpera_to_prove as item where item.profile_id = p_profile_id
	returning id into v_id;
	return v_id;
end $$;

create function public.qorpera_to_prove_file(p_profile_id uuid, p_text text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_says text;
begin
	for v_says in
		select distinct btrim(left(btrim(found.line[1]), 160))
		from regexp_matches(coalesce(p_text, ''), 'For the drawer:[ \t]*([^\n]+)', 'g') as found(line) limit 3
	loop
		continue when v_says = '' or exists (select 1 from public.qorpera_to_prove as item
			where item.profile_id = p_profile_id and lower(item.says) = lower(v_says));
		perform public.qorpera_to_prove_add(p_profile_id, 'drawer', v_says);
	end loop;
end $$;

create function public.qorpera_same_words(p_one text, p_other text)
returns boolean language sql immutable set search_path = '' as $$
	select regexp_replace(lower(p_one), '[^[:alnum:]]+', '', 'g') = regexp_replace(lower(p_other), '[^[:alnum:]]+', '', 'g')
$$;

create function public.qorpera_to_prove_change(p_profile_id uuid, p_request jsonb)
returns text language plpgsql security definer set search_path = '' as $$
declare
	v_action constant text := coalesce(p_request ->> 'action', '');
	v_says constant text := nullif(btrim(p_request ->> 'says'), '');
	v_shown_when constant text := nullif(btrim(p_request ->> 'shownWhen'), '');
	v_if_false constant text := nullif(btrim(p_request ->> 'ifFalse'), '');
	v_note constant text := nullif(btrim(p_request ->> 'note'), '');
	v_number constant integer := (p_request ->> 'number')::integer;
	v_rank constant integer := (p_request ->> 'rank')::integer;
	v_now constant timestamptz := clock_timestamp();
	v_entry public.qorpera_to_prove%rowtype;
	v_same integer;
begin
	perform 1 from public.qorpera_fill_places_companies as company
	where company.profile_id = p_profile_id and company.sentences_by is not null for no key update;
	if not found then raise exception 'This company keeps no list' using errcode = '55000'; end if;
	if v_action = 'read' then return public.qorpera_to_prove_text(p_profile_id, true); end if;
	if v_action = 'read_drawer' then
		return coalesce((select string_agg(late.number || '. ' || late.says, E'\n' order by late.number desc)
			from (select item.* from public.qorpera_to_prove as item where item.profile_id = p_profile_id and item.place = 'drawer'
				order by item.number desc limit 60) as late), 'The drawer is empty.');
	end if;
	if v_action not in ('aim', 'add', 'reword', 'rank', 'drawer', 'false', 'owner') then
		raise exception 'Unknown action %', v_action using errcode = '22023'; end if;
	if v_action = 'aim' then
		if v_says is null then raise exception 'The aim is one sentence, in says' using errcode = '22023'; end if;
		insert into public.qorpera_to_prove(profile_id, number, place, says) values (p_profile_id, 0, 'aim', v_says)
		on conflict (profile_id, number) do update set says = excluded.says, updated_at = v_now;
		return public.qorpera_to_prove_text(p_profile_id, true);
	end if;
	if v_action <> 'drawer' and public.qorpera_sentences_by(p_profile_id) = 'session' then
		raise exception 'Each session writes its own sentence here. Keep the aim and the drawer' using errcode = '55000'; end if;
	if v_action = 'drawer' and v_number is null then
		if v_says is null then raise exception 'Give the entry''s number, or says for something new' using errcode = '22023'; end if;
		perform public.qorpera_to_prove_add(p_profile_id, 'drawer', v_says);
		return public.qorpera_to_prove_text(p_profile_id, true);
	end if;
	if v_number is not null then
		select item.* into v_entry from public.qorpera_to_prove as item
		where item.profile_id = p_profile_id and item.number = v_number and item.place <> 'aim' for update;
		if not found then raise exception 'There is no entry %', v_number using errcode = 'P0002'; end if;
		if v_action <> 'rank' and (public.qorpera_to_prove_taker(v_entry.id)).id is not null then
			raise exception 'Entry % is taken. Steer or cancel its session first', v_number using errcode = '55000'; end if;
	elsif v_action <> 'add' then
		raise exception 'Give the entry''s number' using errcode = '22023';
	end if;
	if v_action in ('add', 'reword') and v_says is not null then
		select item.number into v_same from public.qorpera_to_prove as item
		where item.profile_id = p_profile_id and item.place <> 'aim' and item.id is distinct from v_entry.id
			and public.qorpera_same_words(item.says, v_says) limit 1;
		if found then raise exception 'Entry % says that already', v_same using errcode = '55000'; end if;
	end if;
	if v_action in ('add', 'reword') and v_entry.fails >= 2 and (v_says is null or public.qorpera_same_words(v_entry.says, v_says)) then
		raise exception 'Entry % failed twice: say it smaller, in new words', v_number using errcode = '55000'; end if;
	if v_action = 'add' and v_number is null then
		if v_says is null or v_shown_when is null or v_if_false is null then
			raise exception 'A new entry needs says, shownWhen and ifFalse' using errcode = '22023'; end if;
		perform public.qorpera_to_prove_add(p_profile_id, 'list', v_says, v_shown_when, v_if_false, v_rank);
	elsif v_action in ('add', 'reword') then
		if coalesce(v_shown_when, v_entry.shown_when) is null then
			raise exception 'An entry on the list needs shownWhen' using errcode = '22023'; end if;
		update public.qorpera_to_prove set place = 'list', says = coalesce(v_says, says),
			shown_when = coalesce(v_shown_when, shown_when), if_false = coalesce(v_if_false, if_false), rank = coalesce(v_rank, rank),
			fails = 0, last_seen = null, ended_as = null, ended_note = null, ended_at = null, ended_by_session_id = null, updated_at = v_now
		where id = v_entry.id;
	elsif v_action = 'rank' then
		if v_rank is null then raise exception 'Give rank, the lowest first' using errcode = '22023'; end if;
		update public.qorpera_to_prove set rank = v_rank, updated_at = v_now where id = v_entry.id;
	elsif v_action = 'drawer' then
		update public.qorpera_to_prove set place = 'drawer', last_seen = null, ended_as = null, ended_note = null, ended_at = null,
			ended_by_session_id = null, updated_at = v_now
		where id = v_entry.id;
	else
		if v_note is null then
			raise exception 'Say in note what was seen, or what the owner is asked' using errcode = '22023'; end if;
		update public.qorpera_to_prove set place = 'ended', last_seen = null, ended_as = v_action, ended_note = v_note, ended_at = v_now,
			ended_by_session_id = null, updated_at = v_now
		where id = v_entry.id;
	end if;
	if v_action in ('add', 'reword') and (select count(*) from public.qorpera_to_prove as item
		where item.profile_id = p_profile_id and item.place = 'list') > 8 then
		raise exception 'The list holds eight. End one, join two, or put one in the drawer' using errcode = '55000'; end if;
	if v_action = 'owner' and (select count(*) from public.qorpera_to_prove as item
		where item.profile_id = p_profile_id and item.ended_as = 'owner') > 5 then
		raise exception 'Five already wait for the owner. Find a way that does not need them' using errcode = '55000'; end if;
	return public.qorpera_to_prove_text(p_profile_id, true);
end $$;

create function public.qorpera_native_to_prove(p_binding jsonb, p_request jsonb)
returns text language plpgsql security definer set search_path = '' as $$
declare v_run public.qorpera_execution_runs%rowtype;
begin
	v_run := public.qorpera_native_tool_locked_run(p_binding);
	if v_run.audience_kind is distinct from 'company' or (public.qorpera_run_worker(v_run.id)).id is not null
		or not exists (select 1 from public.qorpera_company_cofounders as cofounder
			where cofounder.profile_id = v_run.profile_id and cofounder.staff_agent_id = v_run.staff_agent_id) then
		raise exception 'Only the Co-Founder''s company run keeps the list' using errcode = '42501'; end if;
	return public.qorpera_to_prove_change(v_run.profile_id, p_request);
end $$;

create function public.qorpera_to_prove_take(p_profile_id uuid, p_number integer, p_session_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_entry public.qorpera_to_prove%rowtype;
	v_taker public.qorpera_surface_sessions;
begin
	if public.qorpera_sentences_by(p_profile_id) is distinct from 'cofounder' then
		raise exception 'This company keeps no list to take from' using errcode = '55000'; end if;
	select item.* into v_entry from public.qorpera_to_prove as item
	where item.profile_id = p_profile_id and item.number = p_number and item.place = 'list' for update;
	if not found then raise exception 'Entry % is not on the list', p_number using errcode = 'P0002'; end if;
	v_taker := public.qorpera_to_prove_taker(v_entry.id);
	if v_taker.id is not null then
		raise exception 'Entry % is taken by "%"', p_number, left(v_taker.title, 60) using errcode = '55000'; end if;
	if v_entry.fails >= 2 then
		raise exception 'Entry % failed twice. Say it smaller, or end it as false', p_number using errcode = '55000'; end if;
	update public.qorpera_surface_sessions set to_prove_id = v_entry.id, notify_on_ready = true where id = p_session_id;
end $$;

create function public.qorpera_to_prove_owed(p_session public.qorpera_surface_sessions)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_session.to_prove_id is null and not p_session.is_internal and p_session.mission_id is null
		and p_session.exploration_id is null and p_session.parent_run_id is not null
		and public.qorpera_sentences_by(p_session.profile_id) = 'session'
		and exists (select 1 from public.qorpera_surfaces as surface
			where surface.id = p_session.surface_id and surface.source_kind = 'code_repo')
		and public.qorpera_run_asked_by(p_session.parent_run_id) is null
$$;

create function public.qorpera_native_to_prove_own(p_profile_id uuid, p_session_id uuid, p_lease_token uuid, p_says text, p_shown_when text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_session public.qorpera_surface_sessions%rowtype;
begin
	select session.* into v_session from public.qorpera_surface_sessions as session
	where session.id = p_session_id and session.profile_id = p_profile_id for update;
	if not found or v_session.state <> 'running' or p_lease_token is null or v_session.lease_token is distinct from p_lease_token then
		raise exception 'Surface session lease is not active' using errcode = '42501'; end if;
	if v_session.is_internal or public.qorpera_sentences_by(p_profile_id) is distinct from 'session' then
		raise exception 'This session writes no sentence of its own' using errcode = '42501'; end if;
	if v_session.to_prove_id is not null or exists (select 1 from public.qorpera_surface_changes as change where change.session_id = v_session.id) then
		raise exception 'A sentence is written once, before the work' using errcode = '55000'; end if;
	update public.qorpera_surface_sessions set to_prove_id = public.qorpera_to_prove_add(p_profile_id, 'list', p_says, p_shown_when),
		notify_on_ready = true
	where id = v_session.id;
end $$;

create function public.qorpera_to_prove_turn(p_session public.qorpera_surface_sessions)
returns jsonb language sql stable security definer set search_path = '' as $$
	select case
		when p_session.tries_session_id is not null then (select jsonb_build_object('kind', 'stranger', 'says', entry.says,
			'shownWhen', entry.shown_when, 'commitSha', p_session.origin_ref ->> 'triesCommit')
			from public.qorpera_to_prove as entry where entry.id = p_session.to_prove_id)
		when public.qorpera_sentences_by(p_session.profile_id) is null then null
		when public.qorpera_to_prove_owed(p_session) then (select jsonb_build_object('kind', 'write',
				'list', public.qorpera_to_prove_text(p_session.profile_id, false))
			where not exists (select 1 from public.qorpera_surface_changes as change where change.session_id = p_session.id))
		else (select jsonb_build_object('kind', 'take', 'number', entry.number,
				'list', public.qorpera_to_prove_text(p_session.profile_id, false, entry.id))
			from public.qorpera_to_prove as entry where entry.id = p_session.to_prove_id
				and (entry.place = 'list' or entry.ended_by_session_id = p_session.id))
	end
$$;

create function public.qorpera_to_prove_stop(p_session public.qorpera_surface_sessions, p_why text)
returns void language plpgsql security definer set search_path = '' as $$
begin
	update public.qorpera_surface_sessions set state = 'failed', updated_at = clock_timestamp() where id = p_session.id;
	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
	values (p_session.profile_id, p_session.id, 'system', p_why);
	perform public.qorpera_surface_emit_cofounder_escalation(p_session.id, 'verification_failed', p_why, null);
end $$;

create function public.qorpera_to_prove_untried(p_note text)
returns text language sql immutable set search_path = '' as $$
	select left(replace(p_note, ' (moved onto newer work, untried)', ''), 460) || ' (moved onto newer work, untried)'
$$;

create function public.qorpera_to_prove_mended(p_change public.qorpera_surface_changes)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_change.status = 'merged' and exists (select 1 from public.qorpera_surface_reconciliations as mending
		where mending.surface_id = p_change.surface_id and p_change.id = any(mending.selected_change_ids)
			and mending.reconciled_commit_sha is not null)
$$;

create function public.qorpera_to_prove_work(p_session_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_array(change.id, public.qorpera_to_prove_mended(change)) order by change.seq), '[]')
	from public.qorpera_surface_changes as change
	where change.session_id = p_session_id and change.status in ('staged', 'conflicted', 'merging', 'merged')
$$;

create function public.qorpera_to_prove_work_moves()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_live constant text[] := array['staged', 'conflicted', 'merging', 'merged'];
	v_entry public.qorpera_to_prove%rowtype;
	v_full boolean;
begin
	if tg_op = 'UPDATE' and (new.status = any(v_live)) = (old.status = any(v_live))
		and not (old.status <> 'merged' and public.qorpera_to_prove_mended(new)) then
		if new.head_sha is not distinct from old.head_sha then return null; end if;
		if current_setting('qorpera.clean_rebase', true) = 'on' then
			update public.qorpera_to_prove set ended_note = public.qorpera_to_prove_untried(ended_note), updated_at = clock_timestamp()
			where ended_by_session_id = new.session_id and ended_as = 'proven';
			return null;
		end if;
	end if;
	select entry.* into v_entry from public.qorpera_to_prove as entry
	where entry.ended_by_session_id = new.session_id and entry.ended_as = 'proven' for update;
	if not found then return null; end if;
	-- WHY: an entry whose session is still at work stays on a full list, or no stranger would try what that session hands in.
	v_full := (public.qorpera_to_prove_taker(v_entry.id)).id is null and (select count(*) from public.qorpera_to_prove as item
		where item.profile_id = v_entry.profile_id and item.place = 'list') >= 8;
	update public.qorpera_to_prove set place = case when v_full then 'drawer' else 'list' end, ended_as = null, ended_note = null, ended_at = null,
		ended_by_session_id = null, updated_at = clock_timestamp(),
		last_seen = left(case when new.status = 'discarded' and new.discard_reason is not null
			then 'It worked, but the owner said no: ' || new.discard_reason
			else 'It worked, but what the owner gets is no longer what was tried.' end, 440)
			|| case when v_full then ' The list was full, so it went to the drawer.' else '' end
	where id = v_entry.id;
	return null;
end $$;
create trigger qorpera_to_prove_work_moves after insert or update of status, head_sha on public.qorpera_surface_changes
	for each row execute function public.qorpera_to_prove_work_moves();

create function public.qorpera_to_prove_finish(p_session public.qorpera_surface_sessions, p_summary text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
	v_entry public.qorpera_to_prove%rowtype;
	v_change public.qorpera_surface_changes%rowtype;
	v_stranger uuid;
begin
	if public.qorpera_sentences_by(p_session.profile_id) is null then return false; end if;
	perform public.qorpera_to_prove_file(p_session.profile_id, p_summary);
	if not exists (select 1 from public.qorpera_surfaces as surface
		where surface.id = p_session.surface_id and surface.source_kind = 'code_repo') then return false; end if;
	if not exists (select 1 from public.qorpera_surface_changes as change where change.session_id = p_session.id
		and change.status = 'staged' and change.head_sha is not null) then return false; end if;
	if public.qorpera_to_prove_owed(p_session) then
		perform public.qorpera_to_prove_stop(p_session, 'It did not say what it would show before it built this, so nobody can try it. Start a new session.');
		return true;
	end if;
	select entry.* into v_entry from public.qorpera_to_prove as entry where entry.id = p_session.to_prove_id and entry.place = 'list';
	if not found then return false; end if;
	if exists (select 1 from public.qorpera_surface_changes as change where change.session_id = p_session.id
		and change.status in ('staged', 'conflicted') and change.option_group_key is not null
		group by change.option_group_key having count(*) > 1) then
		perform public.qorpera_to_prove_stop(p_session, 'It hands in several versions to choose from, and a stranger tries one. Start a new session that makes one version.');
		return true;
	end if;
	select change.* into v_change from public.qorpera_surface_changes as change
	where change.session_id = p_session.id and change.status in ('staged', 'conflicted', 'merging', 'merged') and change.head_sha is not null
	order by change.seq desc limit 1;
	if v_change.status <> 'staged' then
		perform public.qorpera_to_prove_stop(p_session, 'Its newest change is approved already or in conflict, so a stranger cannot try what the owner gets. Start a new session.');
		return true;
	end if;
	insert into public.qorpera_surface_sessions(profile_id, surface_id, machine_id, title, prompt, origin_kind, origin_label,
		origin_ref, created_by_user_id, turn_member_initiated, steered_for_user_id, parent_run_id, state, base_sha, is_internal,
		claude_binding_id, claude_model, claude_effort, to_prove_id, tries_session_id)
	select p_session.profile_id, p_session.surface_id, p_session.machine_id, 'A stranger tries it',
		v_entry.says || E'\n' || v_entry.shown_when, 'automation', 'A stranger', jsonb_build_object('triesCommit', v_change.head_sha,
			'triesWork', public.qorpera_to_prove_work(p_session.id)),
		p_session.created_by_user_id, false, public.qorpera_surface_turn_asked_by(p_session), p_session.parent_run_id, 'queued',
		surface.live_head_sha, true, p_session.claude_binding_id, p_session.claude_model, p_session.claude_effort,
		v_entry.id, p_session.id
	from public.qorpera_surfaces as surface where surface.id = p_session.surface_id
	returning id into v_stranger;
	update public.qorpera_surface_sessions set state = 'needs_input', verification_request_id = v_stranger, closed_at = null,
		current_activity = 'A stranger is trying it', updated_at = clock_timestamp()
	where id = p_session.id;
	return true;
end $$;

create function public.qorpera_stranger_ended()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_session public.qorpera_surface_sessions%rowtype;
	v_answer constant text := case when new.checks_summary ->> 'status' in ('passed', 'failed') and new.state in ('ready', 'completed')
		then new.checks_summary ->> 'status' end;
	v_saw text := left(coalesce(btrim(new.checks_summary ->> 'summary'), ''), 500);
	v_tries integer;
begin
	if new.state <> 'discarded' then
		update public.qorpera_surface_sessions set state = 'discarded', question = null, closed_at = clock_timestamp(),
			updated_at = clock_timestamp() where id = new.id;
	end if;
	if new.worker_id is not null then
		perform public.qorpera_surface_archive_locked_coding_workers(array[new.worker_id], 'surface_discarded');
		perform public.qorpera_surface_enqueue_session_cleanup(new.id, null);
		update public.qorpera_coding_machines as machine set retire_requested_at = clock_timestamp()
		from public.qorpera_coding_sessions as coding
		where coding.worker_id = new.worker_id and machine.id = coding.vm_allocation_id and machine.retire_requested_at is null;
	end if;
	select session.* into v_session from public.qorpera_surface_sessions as session
	where session.id = new.tries_session_id and session.verification_request_id = new.id for update;
	if not found then return null; end if;
	perform public.qorpera_to_prove_file(v_session.profile_id, v_saw);
	v_saw := coalesce(nullif(btrim(split_part(v_saw, 'For the drawer:', 1), E' \n'), ''), 'They did not say what they saw.');
	select count(*) into v_tries from public.qorpera_surface_sessions as stranger
	where stranger.tries_session_id = v_session.id and stranger.checks_summary ->> 'status' = 'failed'
		and stranger.created_at > (select coalesce(max(message.created_at), '-infinity') from public.qorpera_surface_session_messages as message
			where message.session_id = v_session.id and message.author_kind in ('member', 'agent'));

	if v_answer = 'passed' and new.origin_ref -> 'triesWork' <> public.qorpera_to_prove_work(v_session.id) then
		perform public.qorpera_to_prove_stop(v_session, 'The work changed while a stranger tried it, so nobody has tried what is there now. Retry the turn before shipping.');
	elsif v_answer = 'passed' then
		update public.qorpera_to_prove set place = 'ended', ended_as = 'proven', ended_note = case when exists (
				select 1 from public.qorpera_surface_changes as change where change.session_id = v_session.id
					and change.head_sha = new.origin_ref ->> 'triesCommit') then v_saw else public.qorpera_to_prove_untried(v_saw) end, ended_at = clock_timestamp(),
			ended_by_session_id = v_session.id, updated_at = clock_timestamp()
		where id = new.to_prove_id and place = 'list';
		update public.qorpera_surface_sessions set state = 'ready', updated_at = clock_timestamp()
		where id = v_session.id returning * into v_session;
		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
		values (v_session.profile_id, v_session.id, 'system', 'A stranger tried it, and it works. ' || v_saw);
		perform public.qorpera_surface_finish_verified_session(v_session, 'A stranger tried it, and it works. ' || v_saw);
	elsif v_answer = 'failed' and v_tries < 2 then
		update public.qorpera_to_prove set last_seen = v_saw, updated_at = clock_timestamp() where id = new.to_prove_id;
		perform public.qorpera_native_surface_request_verification_handback(v_session.profile_id, v_session.id, 'critic',
			'A stranger tried it, and it does not work yet. ' || v_saw, null);
	else
		if v_answer = 'failed' then
			update public.qorpera_to_prove set fails = fails + 1, last_seen = v_saw, updated_at = clock_timestamp(),
				place = case when public.qorpera_sentences_by(new.profile_id) = 'session' then 'drawer' else place end
			where id = new.to_prove_id and place = 'list';
			v_saw := 'Two strangers tried it, and it does not work yet. ' || v_saw;
		else
			v_saw := 'No stranger could try it. Retry the turn before shipping.';
		end if;
		perform public.qorpera_to_prove_stop(v_session, v_saw);
	end if;
	return null;
end $$;
create trigger qorpera_stranger_ended after update of state on public.qorpera_surface_sessions
	for each row when (new.tries_session_id is not null and old.state in ('queued', 'running')
		and new.state in ('ready', 'completed', 'failed', 'needs_input', 'discarded'))
	execute function public.qorpera_stranger_ended();

create function public.qorpera_stranger_unneeded()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_worker uuid;
begin
	-- WHY: a stranger who ends locks its worker and itself before this session, so waiting here could deadlock; one that is ending ends by itself.
	select stranger.worker_id into v_worker from public.qorpera_surface_sessions as stranger
	where stranger.id = old.verification_request_id and stranger.tries_session_id = new.id and stranger.state in ('queued', 'running')
	for update skip locked;
	if not found then return null; end if;
	if v_worker is not null then
		perform 1 from public.qorpera_coding_sessions as coding join public.qorpera_runtime_workers as worker on worker.id = coding.worker_id
		where coding.worker_id = v_worker for update skip locked;
		if not found then return null; end if;
	end if;
	update public.qorpera_surface_sessions set state = 'discarded', closed_at = clock_timestamp(), lease_token = null, lease_expires_at = null,
		wake_id = null, updated_at = clock_timestamp()
	where id = old.verification_request_id;
	return null;
end $$;
create trigger qorpera_stranger_unneeded after update of state on public.qorpera_surface_sessions
	for each row when (old.verification_request_id is not null and old.state = 'needs_input' and new.state <> 'needs_input')
	execute function public.qorpera_stranger_unneeded();

create function public.qorpera_to_prove_session_moves()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	perform 1 from public.qorpera_to_prove as entry where entry.id = new.to_prove_id for update;
	if coalesce((public.qorpera_to_prove_taker(new.to_prove_id)).id, new.id) <> new.id then new.to_prove_id := null; end if;
	return new;
end $$;
create trigger qorpera_to_prove_session_moves before update of state on public.qorpera_surface_sessions
	for each row when (new.to_prove_id is not null and new.tries_session_id is null and new.state = 'queued'
		and old.state in ('ready', 'completed', 'failed'))
	execute function public.qorpera_to_prove_session_moves();

create function public.qorpera_to_prove_may_steer(p_session public.qorpera_surface_sessions)
returns void language plpgsql security definer set search_path = '' as $$
declare v_entry public.qorpera_to_prove%rowtype;
begin
	if p_session.to_prove_id is null or p_session.state not in ('ready', 'completed', 'failed')
		or public.qorpera_sentences_by(p_session.profile_id) is null then return; end if;
	select entry.* into v_entry from public.qorpera_to_prove as entry where entry.id = p_session.to_prove_id for update;
	if v_entry.ended_by_session_id = p_session.id
		or v_entry.place = 'list' and v_entry.fails < 2 and (public.qorpera_to_prove_taker(v_entry.id)).id is null then return; end if;
	raise exception 'Its entry % is locked, taken or off the list. Start a new session: on an entry, or for what a member asked', v_entry.number
		using errcode = '55000';
end $$;

create function public.qorpera_sentences_change_hands()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	update public.qorpera_to_prove as entry set place = 'drawer', updated_at = clock_timestamp()
	where entry.profile_id = new.profile_id and entry.place = 'list' and entry.if_false is null
		and (public.qorpera_to_prove_taker(entry.id)).id is null;
	return null;
end $$;
create trigger qorpera_sentences_change_hands after update of sentences_by on public.qorpera_fill_places_companies
	for each row when (old.sentences_by = 'session' and new.sentences_by is distinct from 'session')
	execute function public.qorpera_sentences_change_hands();

create function public.qorpera_coding_stranger(p_session_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_surface_sessions as session where session.id = p_session_id and session.tries_session_id is not null)
$$;

create or replace function public.qorpera_native_surface_describe_senses(p_profile_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_by constant text := public.qorpera_sentences_by(p_profile_id);
begin
	return public.qorpera_surface_describe_company_senses(p_profile_id) || case when v_by is null then '{}'::jsonb
		else jsonb_build_object('toProve', jsonb_build_object('by', v_by, 'list', public.qorpera_to_prove_text(p_profile_id, true))) end;
end $$;

drop function public.qorpera_native_surface_start_session(uuid, uuid, text, text, text, text, integer, text, text[], text, boolean,
	uuid, uuid, uuid, text, text[]);
create function public.qorpera_native_surface_start_session(
	p_profile_id uuid,
	p_surface_id uuid,
	p_prompt text,
	p_title text default null,
	p_origin_kind text default 'cofounder',
	p_origin_label text default 'Co-Founder',
	p_exploration_count integer default null,
	p_exploration_title text default null,
	p_variant_labels text[] default null,
	p_supersede_key text default null,
	p_notify_on_ready boolean default false,
	p_callback_agent_id uuid default null,
	p_mission_id uuid default null,
	p_parent_run_id uuid default null,
	p_review_policy text default 'none',
	p_claimed_paths text[] default '{}',
	p_to_prove integer default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_origin_kind text := coalesce(nullif(lower(btrim(p_origin_kind)), ''), 'cofounder');
	v_payer jsonb := public.qorpera_interface_run_payer(p_profile_id, p_parent_run_id);
	v_started jsonb;
begin
	perform public.qorpera_interface_mission_payer_matches(p_profile_id, p_mission_id, v_payer);
	perform public.qorpera_interface_mission_takes_payer(p_profile_id, p_mission_id, v_payer);
	if v_origin_kind not in ('cofounder', 'automation') then
		raise exception 'Native surface session start only accepts cofounder or automation origin' using errcode = '42501';
	end if;
	if p_to_prove is not null and (p_exploration_count is not null or p_mission_id is not null) then
		raise exception 'An entry on the list is taken by one session, not by variants or a mission' using errcode = '22023';
	end if;
	if p_to_prove is null and p_mission_id is null and p_parent_run_id is not null
		and public.qorpera_sentences_by(p_profile_id) = 'cofounder'
		and exists (select 1 from public.qorpera_to_prove as entry where entry.profile_id = p_profile_id and entry.place <> 'drawer')
		and public.qorpera_run_asked_by(p_parent_run_id) is null then
		raise exception 'Nobody asked for this session, so it takes an entry from senses.toProve: give toProve its number' using errcode = '22023';
	end if;
	v_started := public.qorpera_service_start_surface_session(
		p_profile_id, p_surface_id, p_prompt, p_title, v_origin_kind, p_origin_label,
		p_exploration_count, p_exploration_title, p_variant_labels, p_supersede_key,
		p_notify_on_ready, p_callback_agent_id, p_mission_id, p_parent_run_id, p_review_policy, p_claimed_paths,
		(v_payer ->> 'binding')::uuid, v_payer ->> 'model', v_payer ->> 'effort'
	);
	if p_to_prove is not null then
		perform public.qorpera_to_prove_take(p_profile_id, p_to_prove, (v_started ->> 'sessionId')::uuid);
	end if;
	return v_started;
end $$;

create function public.qorpera_to_prove_week(p_profile_id uuid, p_from timestamptz default clock_timestamp() - interval '7 days')
returns table (nr bigint, place text, title text, what text, entry integer, ended_as text, fails smallint, strangers bigint)
language sql stable security definer set search_path = '' as $$
	with made as (
		select session.id, surface.title as place, session.title, session.to_prove_id,
			string_agg(change.title || coalesce(': ' || nullif(btrim(change.summary), ''), ''), ' / ' order by change.seq) as what
		from public.qorpera_surface_sessions as session
		join public.qorpera_surfaces as surface on surface.id = session.surface_id
		join public.qorpera_surface_changes as change on change.session_id = session.id and change.status in ('staged', 'merged')
		where session.profile_id = p_profile_id and session.origin_kind in ('cofounder', 'automation')
			and not session.is_internal and session.state in ('ready', 'completed')
		group by session.id, surface.title
		having min(change.created_at) >= p_from and min(change.created_at) < p_from + interval '7 days'
	)
	select row_number() over (order by md5(made.id::text)), made.place, made.title, left(made.what, 600), item.number, item.ended_as,
		item.fails, (select count(*) from public.qorpera_surface_sessions as stranger where stranger.tries_session_id = made.id)
	from made left join public.qorpera_to_prove as item on item.id = made.to_prove_id
$$;

revoke all on function public.qorpera_sentences_by(uuid), public.qorpera_to_prove_taker(uuid),
	public.qorpera_to_prove_text(uuid, boolean, uuid), public.qorpera_to_prove_add(uuid, text, text, text, text, integer),
	public.qorpera_to_prove_file(uuid, text), public.qorpera_same_words(text, text), public.qorpera_to_prove_change(uuid, jsonb),
	public.qorpera_to_prove_take(uuid, integer, uuid), public.qorpera_to_prove_owed(public.qorpera_surface_sessions),
	public.qorpera_to_prove_turn(public.qorpera_surface_sessions),
	public.qorpera_to_prove_stop(public.qorpera_surface_sessions, text),
	public.qorpera_to_prove_untried(text), public.qorpera_to_prove_mended(public.qorpera_surface_changes), public.qorpera_to_prove_work(uuid),
	public.qorpera_to_prove_work_moves(),
	public.qorpera_to_prove_finish(public.qorpera_surface_sessions, text), public.qorpera_stranger_ended(),
	public.qorpera_stranger_unneeded(), public.qorpera_to_prove_may_steer(public.qorpera_surface_sessions),
	public.qorpera_sentences_change_hands(), public.qorpera_coding_stranger(uuid),
	public.qorpera_to_prove_session_moves(), public.qorpera_to_prove_week(uuid, timestamptz)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
revoke all on function public.qorpera_native_to_prove(jsonb, jsonb),
	public.qorpera_native_to_prove_own(uuid, uuid, uuid, text, text),
	public.qorpera_native_surface_start_session(uuid, uuid, text, text, text, text, integer, text, text[], text, boolean,
		uuid, uuid, uuid, text, text[], integer)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_to_prove(jsonb, jsonb),
	public.qorpera_native_to_prove_own(uuid, uuid, uuid, text, text),
	public.qorpera_native_surface_start_session(uuid, uuid, text, text, text, text, integer, text, text[], text, boolean,
		uuid, uuid, uuid, text, text[], integer)
	to service_role;
insert into public.qorpera_native_host_calls(name, scope) values
	('qorpera_native_to_prove', 'binding'), ('qorpera_native_to_prove_own', 'profile');

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_surface_complete_session_turn(uuid,text,text,jsonb,text[],text,uuid)',
			E'\t\tif v_session.review_policy = ''critic'' then\n',
			E'\t\tif public.qorpera_to_prove_finish(v_session, p_reply_text) then\n'
			|| E'\t\t\tselect * into strict v_session from public.qorpera_surface_sessions where id = p_session_id;\n'
			|| E'\t\t\treturn public.qorpera_surface_session_json(v_session);\n\t\tend if;\n\n'
			|| E'\t\tif v_session.review_policy = ''critic'' then\n'],
		array['public.qorpera_surface_sync_coding_completion(public.qorpera_coding_sessions,public.qorpera_runtime_workers,text,text,text,jsonb,jsonb,text[])',
			E'\t\tif coalesce(p_session.workspace_kind, ''git_repo'') = ''git_repo'' and v_head_sha ~',
			E'\t\tif v_surf_session.tries_session_id is null and coalesce(p_session.workspace_kind, ''git_repo'') = ''git_repo'' and v_head_sha ~'],
		array['public.qorpera_surface_enqueue_session_run(uuid,uuid)',
			E'\t\t\tinsert into public.qorpera_runtime_workers(\n',
			E'\t\t\tif v_session.tries_session_id is not null then\n'
			|| E'\t\t\t\tv_dispatch := v_dispatch || jsonb_build_object(''context'', '''', ''definitionOfDone'',\n'
			|| E'\t\t\t\t\t''You have tried it and reported once with coding_report_progress, and the repository is as you found it.'',\n'
			|| E'\t\t\t\t\t''authority'', ''Use the thing as an ordinary person would. Change, stage and commit nothing.'',\n'
			|| E'\t\t\t\t\t''output'', ''One report with coding_report_progress, then coding_finish with the commit you were given.'');\n'
			|| E'\t\t\tend if;\n\n\t\t\tinsert into public.qorpera_runtime_workers(\n'],
		array['public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)',
			E'\t\t''missionId'', v_session.mission_id,\n',
			E'\t\t''missionId'', v_session.mission_id,\n\t\t''toProve'', public.qorpera_to_prove_turn(v_session),\n'],
		array['public.qorpera_native_surface_steer_session(uuid,uuid,text,text,uuid,text,uuid)',
			E'\tif p_change_id is not null and not exists (\n',
			E'\tperform public.qorpera_to_prove_may_steer(v_session);\n\tif p_change_id is not null and not exists (\n'],
		array['public.qorpera_native_surface_cancel_session_turn(uuid,uuid,text)',
			E'\t\tstate = ''ready'',\n',
			E'\t\tstate = case when public.qorpera_sentences_by(p_profile_id) is not null\n'
			|| E'\t\t\tand exists (select 1 from public.qorpera_to_prove as entry where entry.id = to_prove_id and entry.place = ''list'')\n'
			|| E'\t\t\tand exists (select 1 from public.qorpera_surface_changes as change where change.session_id = p_session_id and change.status = ''staged'')\n'
			|| E'\t\t\tthen ''failed'' else ''ready'' end,\n'],
		array['public.qorpera_read_coding_turn_context(jsonb)',
			E'\t\t\tand secret.connector_id = ''environment'' and secret.status = ''active''\n',
			E'\t\t\tand secret.connector_id = ''environment'' and secret.status = ''active''\n'
			|| E'\t\t\tand not public.qorpera_coding_stranger(v_session.surface_session_id)\n'],
		array['public.qorpera_authorize_coding_environment(uuid,text,uuid,uuid,text)',
			E'\t\t\tand (secret.id in (select granted.id from granted)\n',
			E'\t\t\tand not public.qorpera_coding_stranger(v_session.surface_session_id)\n'
			|| E'\t\t\tand (secret.id in (select granted.id from granted)\n'],
		array['public.qorpera_authorize_coding_mcp_sign_in(uuid,text,uuid,uuid,text,text)',
			E'\t\t\tand secret.connector_id = ''mcp'' and secret.status = ''active''\n',
			E'\t\t\tand secret.connector_id = ''mcp'' and secret.status = ''active''\n'
			|| E'\t\t\tand not public.qorpera_coding_stranger(v_session.surface_session_id)\n'],
		array['public.qorpera_machine_data_pass(uuid,jsonb,text)',
			E'\t\t\t\tand cs.workspace_kind = ''git_repo''\n',
			E'\t\t\t\tand cs.workspace_kind = ''git_repo'' and not public.qorpera_coding_stranger(cs.surface_session_id)\n'],
		array['public.qorpera_data_pass_redeem(text)',
			E'\t\t\t\t\t\tand cs.workspace_kind = ''git_repo''\n',
			E'\t\t\t\t\t\tand cs.workspace_kind = ''git_repo'' and not public.qorpera_coding_stranger(cs.surface_session_id)\n'],
		array['public.qorpera_folder_commit(uuid,jsonb,text,jsonb,uuid,uuid)',
			E'where cs.worker_id = v_view.worker_id and cs.workspace_kind <> ''git_repo''\n',
			E'where cs.worker_id = v_view.worker_id and (cs.workspace_kind <> ''git_repo''\n'
			-- WHY: git itself writes in the code area on a plain checkout, and a save refused there would end every stranger's turn.
			|| E'\t\t\t\t\tor public.qorpera_coding_stranger(cs.surface_session_id)\n'
			|| E'\t\t\t\t\t\tand (split_part(v_key, ''/'', 1) <> ''code'' or split_part(coalesce(v_to_key, v_key), ''/'', 1) <> ''code''))\n'],
		array['public.qorpera_plan_coding_machine(uuid,uuid,text,text)',
			E'\t\tv_snapshot_build_needed := true;\n\tend if;\n',
			E'\t\tv_snapshot_build_needed := true;\n\tend if;\n'
			|| E'\tif public.qorpera_coding_stranger(v_session.surface_session_id) then\n'
			|| E'\t\tv_setup_digest := encode(extensions.digest(''stranger:'' || v_session.surface_session_id || '':'' || v_setup_digest, ''sha256''), ''hex'');\n'
			|| E'\tend if;\n'],
		array['public.qorpera_surface_update_rebased_changes(uuid,uuid,text,jsonb,uuid,text[])',
			E'\tfor v_item in\n', E'\tperform set_config(''qorpera.clean_rebase'', ''on'', true);\n\tfor v_item in\n'],
		array['public.qorpera_surface_update_rebased_changes(uuid,uuid,text,jsonb,uuid,text[])',
			E'\tend loop;\n', E'\tend loop;\n\tperform set_config(''qorpera.clean_rebase'', ''off'', true);\n'],
		array['public.qorpera_places_used(uuid,uuid,timestamptz)',
			E'session.state in (''running'', ''reconciling_running'')\n',
			E'(session.state in (''running'', ''reconciling_running'')\n'
			|| E'\t\t\t\tor session.state = ''queued'' and session.tries_session_id is not null)\n']];
	v_definition text;
	v_count integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then
			raise exception '20261001005000 anchor found % time(s) in %', v_count, v_patches[v_i][1]; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $$;

create function pg_temp.wmt_patch(p_function regprocedure, p_pair text[]) returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_function);
begin
	if (length(v_definition) - length(replace(v_definition, p_pair[1], ''))) / length(p_pair[1]) <> 1 then
		raise exception '20261001005000 anchor differs in %', p_function; end if;
	execute replace(v_definition, p_pair[1], p_pair[2]);
end $$;

select pg_temp.wmt_patch(
	'public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure,
	array[$old$'manage_mission',$old$, $new$'manage_mission','to_prove',$new$]
);
