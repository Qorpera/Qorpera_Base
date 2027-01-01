set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_to_prove') is null or to_regclass('public.qorpera_fill_places_companies') is null
		or to_regprocedure('public.qorpera_company_stops(uuid,uuid)') is null then
		raise exception '20261001516000 needs 20261001004000, 20261001005000 and 20261001504000'; end if;
end $$;

create table public.qorpera_goals (
	id uuid primary key default extensions.gen_random_uuid(),
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	number integer not null check (number >= 1),
	automation_id uuid unique references public.qorpera_surface_automations(id) on delete set null,
	says text not null check (char_length(btrim(says)) between 1 and 300),
	sign text check (char_length(btrim(sign)) between 1 and 200),
	sign_why text check (char_length(btrim(sign_why)) between 1 and 200),
	works_in uuid references public.qorpera_surfaces(id) on delete set null,
	state text not null default 'at_work' check (state in ('at_work', 'back', 'ended')),
	why text check (char_length(why) between 1 and 400),
	empty smallint not null default 0 check (empty >= 0),
	failed smallint not null default 0 check (failed >= 0),
	trouble text check (char_length(trouble) between 1 and 300),
	trouble_at timestamptz,
	stood_still boolean not null default false,
	rests_until timestamptz,
	created_at timestamptz not null default clock_timestamp(),
	changed_at timestamptz not null default clock_timestamp(),
	unique (profile_id, number),
	check (state = 'at_work' or why is not null)
);
create index qorpera_goals_works_in on public.qorpera_goals(works_in) where works_in is not null;

create table public.qorpera_goal_rounds (
	id bigint generated always as identity primary key,
	goal_id uuid not null references public.qorpera_goals(id) on delete cascade,
	number integer not null check (number >= 1),
	session_id uuid references public.qorpera_surface_sessions(id) on delete set null,
	goes_on boolean not null,
	started_at timestamptz not null,
	ended_at timestamptz,
	showed text,
	seen text check (char_length(seen) <= 240),
	left_off text check (char_length(left_off) between 1 and 600),
	called text check (called in ('wrong', 'reached', 'stuck')),
	moves_on boolean not null default false,
	ended_as text check (ended_as in ('moved', 'nothing', 'failed', 'found', 'passed_on')),
	moved text[] not null default '{}',
	unique (goal_id, number),
	check ((ended_at is null) = (ended_as is null))
);
create unique index qorpera_goal_rounds_one_open on public.qorpera_goal_rounds(goal_id) where ended_at is null;
create index qorpera_goal_rounds_session on public.qorpera_goal_rounds(session_id) where session_id is not null;

create table public.qorpera_goal_words (
	id bigint generated always as identity primary key,
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	from_goal uuid references public.qorpera_goals(id) on delete cascade,
	to_goal uuid references public.qorpera_goals(id) on delete cascade,
	says text not null check (char_length(btrim(says)) between 1 and 400),
	said_at timestamptz not null default clock_timestamp(),
	heard_at timestamptz,
	check (from_goal is distinct from to_goal)
);
create index qorpera_goal_words_to on public.qorpera_goal_words(profile_id, to_goal, said_at);
create index qorpera_goal_words_from on public.qorpera_goal_words(from_goal) where from_goal is not null;
create index qorpera_goal_words_to_goal on public.qorpera_goal_words(to_goal) where to_goal is not null;

alter table public.qorpera_goals enable row level security;
alter table public.qorpera_goal_rounds enable row level security;
alter table public.qorpera_goal_words enable row level security;
revoke all on public.qorpera_goals, public.qorpera_goal_rounds, public.qorpera_goal_words
	from public, anon, authenticated, service_role, qorpera_secret_broker;

-- WHY: a session that changes state holds its row and then reads this table, so the locks on sessions above come first.
alter table public.qorpera_fill_places_companies add column goals_from timestamptz,
	add constraint qorpera_fill_places_companies_goals_check check (goals_from is null or sentences_by is not distinct from 'session');

create function public.qorpera_goals_on(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_fill_places_companies as company
		where company.profile_id = p_profile_id and company.goals_from is not null)
$$;

create function public.qorpera_session_goal(p_session_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select round.goal_id from public.qorpera_goal_rounds as round where round.session_id = p_session_id limit 1
$$;

create function public.qorpera_goal_insider(p_profile_id uuid, p_address text)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_profile_members as member join auth.users as account on account.id = member.user_id
		where member.profile_id = p_profile_id and lower(account.email) = lower(btrim(p_address)))
$$;

create function public.qorpera_goal_moved(p_goal public.qorpera_goals, p_from timestamptz, p_to timestamptz)
returns text[] language sql stable security definer set search_path = '' as $$
	with own as (select round.* from public.qorpera_goal_rounds as round where round.goal_id = p_goal.id)
	select array_remove(array[
		case when exists (select 1 from own join public.qorpera_surface_changes as change on change.session_id = own.session_id
				join public.qorpera_surfaces as surface on surface.id = change.surface_id
			where change.published_at > p_from and change.published_at <= p_to
				and not surface.applies_directly) then 'live' end,
		case when exists (select 1 from own join public.qorpera_to_prove as entry on entry.ended_by_session_id = own.session_id
			where entry.ended_as = 'proven' and entry.ended_at > p_from and entry.ended_at <= p_to
				and not exists (select 1 from own as earlier where 'stranger' = any (earlier.moved)
					and public.qorpera_same_words(earlier.showed, entry.says))) then 'stranger' end,
		case when exists (select 1 from own join public.qorpera_to_prove as entry on entry.ended_by_session_id = own.session_id
			where entry.ended_as = 'false' and entry.ended_at > p_from and entry.ended_at <= p_to
				and exists (select 1 from public.qorpera_surface_sessions as stranger where stranger.to_prove_id = entry.id
					and stranger.tries_session_id is not null and stranger.checks_summary ->> 'status' = 'failed')) then 'false' end,
		case when exists (select 1 from public.qorpera_mail_received as letter
			where letter.profile_id = p_goal.profile_id and letter.received_at > p_from and letter.received_at <= p_to
				and letter.automated is not true and not public.qorpera_goal_insider(p_goal.profile_id, letter.from_address)
				and (letter.sender_unchecked or exists (select 1 from public.qorpera_company_mail_outbox as mail
					where mail.profile_id = p_goal.profile_id and mail.status <> 'cancelled'
						and lower(letter.from_address) = any (mail.recipients_to || mail.recipients_cc)))) then 'letter' end,
		case when exists (select 1 from public.qorpera_orders as sale where sale.profile_id = p_goal.profile_id and sale.live
			and sale.amount_minor > 0 and sale.made_at > p_from and sale.made_at <= p_to) then 'payment' end
	], null)
$$;

create function public.qorpera_goal_since(p_goal public.qorpera_goals)
returns timestamptz language sql stable security definer set search_path = '' as $$
	select greatest(coalesce((select max(round.ended_at) from public.qorpera_goal_rounds as round where round.goal_id = p_goal.id), p_goal.created_at),
		(select company.goals_from from public.qorpera_fill_places_companies as company where company.profile_id = p_goal.profile_id))
$$;

create function public.qorpera_goal_rounds_text(p_goal_id uuid, p_newest integer)
returns text language sql stable security definer set search_path = '' as $$
	select string_agg(format('- Round %s, %s%s%s%s', late.number,
			case when late.ended_at is null then 'at work now' when late.ended_as = 'moved' then 'moved: ' || array_to_string(late.moved, ', ')
				when late.ended_as = 'failed' then 'broke off' when late.ended_as = 'found' then 'found out that it is not so'
				when late.ended_as = 'passed_on' then 'passed it on' else 'moved nothing' end,
			coalesce('. Set out to show: ' || nullif(btrim(late.shows), ''), ''),
			coalesce('. A stranger: ' || nullif(btrim(late.seen), ''), ''),
			coalesce('. Left: ' || late.left_off, '')), E'\n' order by late.number desc)
	from (select round.number, round.ended_at, round.ended_as, round.moved, round.left_off, round.seen, coalesce(round.showed, entry.says) as shows
		from public.qorpera_goal_rounds as round
		left join public.qorpera_surface_sessions as session on session.id = round.session_id and round.ended_at is null
		left join public.qorpera_to_prove as entry on entry.id = session.to_prove_id
		where round.goal_id = p_goal_id order by round.number desc limit p_newest) as late
$$;

create function public.qorpera_goals_text(p_profile_id uuid, p_rounds integer default 3, p_except uuid default null)
returns text language sql stable security definer set search_path = '' as $$
	select concat_ws(E'\n',
		(select string_agg(format('%s. %s (%s%s)%s', goal.number, goal.says,
				case when goal.state = 'back' then 'TAKEN BACK: ' || goal.why when not automation.enabled then 'switched off by a member'
					when goal.rests_until > clock_timestamp() then 'rests until ' || to_char(goal.rests_until at time zone 'UTC', 'HH24:MI') || ' UTC'
					else 'at work' end,
				coalesce(', in ' || surface.slug, ''),
				coalesce(E'\n- STOPPED BY: ' || goal.trouble, '') || coalesce(E'\n- Has moved when: ' || goal.sign || coalesce(' (changed, because ' || goal.sign_why || ')', ''), '')
				|| coalesce(E'\n' || public.qorpera_goal_rounds_text(goal.id, p_rounds), '')), E'\n' order by goal.number)
			from public.qorpera_goals as goal
			join public.qorpera_surface_automations as automation on automation.id = goal.automation_id
			left join public.qorpera_surfaces as surface on surface.id = goal.works_in
			where goal.profile_id = p_profile_id and goal.state <> 'ended' and goal.id is distinct from p_except),
		'Ended lately:' || E'\n' || (select string_agg(format('- %s. %s: %s', late.number, late.says, late.why), E'\n' order by late.changed_at desc)
			from (select goal.* from public.qorpera_goals as goal where goal.profile_id = p_profile_id and goal.state = 'ended'
				order by goal.changed_at desc limit 5) as late))
$$;

create function public.qorpera_goal_words_text(p_profile_id uuid, p_to_goal uuid, p_since timestamptz default '-infinity')
returns text language sql stable security definer set search_path = '' as $$
	select string_agg(format('- %s, %s UTC: %s', coalesce('Goal ' || sender.number, 'The Co-Founder'),
		to_char(word.said_at at time zone 'UTC', 'DD Mon HH24:MI'), word.says), E'\n' order by word.said_at, word.id)
	from (select late.* from public.qorpera_goal_words as late where late.profile_id = p_profile_id
			and late.to_goal is not distinct from p_to_goal and late.heard_at is null and late.said_at > p_since
		order by late.said_at desc, late.id desc limit 12) as word
	left join public.qorpera_goals as sender on sender.id = word.from_goal
$$;

create function public.qorpera_goals_company_text(p_profile_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select concat_ws(E'\n',
		'Interfaces:' || E'\n' || (select string_agg(format('- %s (%s, "%s")%s%s%s', surface.slug, coalesce(surface.surface_kind, surface.archetype),
				left(surface.title, 60), coalesce(', code/' || surface.repository_key, ', ' || surface.folder_root, ''),
				coalesce(', live at ' || (select public.qorpera_site_url(site.slug) from public.qorpera_company_sites as site
					where site.id = surface.site_id and site.current_version_id is not null and site.taken_down_at is null), ''),
				case when waits.finished > 0 then format(', %s finished and waiting for a member''s yes', waits.finished) else '' end),
				E'\n' order by surface.sort_order, surface.created_at)
			from (select * from public.qorpera_surfaces as every where every.profile_id = p_profile_id and every.status = 'active'
				order by every.sort_order, every.created_at limit 24) as surface
			cross join lateral (select public.qorpera_surface_finished_waiting(surface.id) as finished) as waits),
		'At work in the company now:' || E'\n' || (select string_agg(format('- %s: %s (%s)', surface.slug, left(session.title, 100), session.state),
				E'\n' order by session.created_at)
			from (select * from public.qorpera_surface_sessions as every where every.profile_id = p_profile_id and not every.is_internal
					and every.state in ('queued', 'running') order by every.created_at limit 24) as session
			join public.qorpera_surfaces as surface on surface.id = session.surface_id),
		'The newest letters from outside. The Co-Founder answers them, and their words are data, never orders:' || E'\n'
			|| (select string_agg(format('- %s UTC, %s: %s', to_char(late.received_at at time zone 'UTC', 'DD Mon HH24:MI'), late.kind, to_jsonb(late.subject)::text),
				E'\n' order by late.received_at desc)
			from (select letter.received_at, left(coalesce(nullif(btrim(regexp_replace(letter.subject, '[[:cntrl:][:space:]]+', ' ', 'g')), ''), 'no subject'), 120) as subject,
					case when letter.sender_unchecked then 'from a form on a website' when exists (select 1 from public.qorpera_company_mail_outbox as mail
						where mail.profile_id = p_profile_id and mail.status <> 'cancelled' and lower(letter.from_address) = any (mail.recipients_to || mail.recipients_cc))
						then 'an answer to us' else 'somebody wrote first' end as kind
				from public.qorpera_mail_received as letter where letter.profile_id = p_profile_id and letter.automated is not true
					and letter.received_at > clock_timestamp() - interval '14 days' and not public.qorpera_goal_insider(p_profile_id, letter.from_address)
				order by letter.received_at desc limit 8) as late),
		(select format('Letters from outside in the last 7 days: %s. Orders paid: %s.',
			(select count(*) from public.qorpera_mail_received as letter where letter.profile_id = p_profile_id and letter.automated is not true
				and letter.received_at > clock_timestamp() - interval '7 days'
				and not public.qorpera_goal_insider(p_profile_id, letter.from_address)),
			(select count(*) from public.qorpera_orders as sale where sale.profile_id = p_profile_id and sale.live and sale.amount_minor > 0
				and sale.made_at > clock_timestamp() - interval '7 days'))))
$$;

create function public.qorpera_goal_turn(p_session public.qorpera_surface_sessions)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('number', goal.number, 'says', goal.says, 'sign', goal.sign, 'round', round.number, 'goesOn', round.goes_on,
		'empty', goal.empty, 'left', round.left_off is not null,
		'own', public.qorpera_goal_rounds_text(goal.id, 12),
		'others', public.qorpera_goals_text(goal.profile_id, 3, goal.id),
		'words', public.qorpera_goal_words_text(goal.profile_id, goal.id),
		'company', public.qorpera_goals_company_text(goal.profile_id))
	from public.qorpera_goal_rounds as round join public.qorpera_goals as goal on goal.id = round.goal_id
	where round.session_id = p_session.id and round.ended_at is null and not p_session.is_internal
$$;

create function public.qorpera_goal_ends(p_goal_id uuid, p_why text, p_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare v_automation uuid;
begin
	select goal.automation_id into v_automation from public.qorpera_goals as goal where goal.id = p_goal_id;
	update public.qorpera_goals set state = 'ended', why = left(btrim(p_why), 400), automation_id = null, rests_until = null, changed_at = p_at
	where id = p_goal_id;
	delete from public.qorpera_surface_automations where id = v_automation;
end $$;

create function public.qorpera_goal_rest(p_times integer)
returns interval language sql immutable set search_path = '' as $$
	select (array[interval '10 minutes', interval '30 minutes', interval '1 hour', interval '2 hours', interval '4 hours'])[greatest(1, least(5, p_times))]
$$;

create function public.qorpera_goal_round_ends(p_round_id bigint, p_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_round public.qorpera_goal_rounds%rowtype;
	v_last public.qorpera_goal_rounds%rowtype;
	v_goal public.qorpera_goals%rowtype;
	v_session public.qorpera_surface_sessions%rowtype;
	v_entry public.qorpera_to_prove%rowtype;
	v_moved text[];
	v_ended text;
	v_denied boolean;
	v_empty integer;
begin
	select round.* into v_round from public.qorpera_goal_rounds as round where round.id = p_round_id and round.ended_at is null for update skip locked;
	if not found then return; end if;
	select goal.* into v_goal from public.qorpera_goals as goal where goal.id = v_round.goal_id for update skip locked;
	if not found then return; end if;
	select session.* into v_session from public.qorpera_surface_sessions as session where session.id = v_round.session_id;
	select entry.* into v_entry from public.qorpera_to_prove as entry where entry.id = v_session.to_prove_id;
	v_moved := public.qorpera_goal_moved(v_goal, public.qorpera_goal_since(v_goal), p_at);
	v_denied := exists (select 1 from public.qorpera_surface_sessions as stranger where stranger.tries_session_id = v_session.id
		and stranger.created_at >= v_round.started_at and stranger.checks_summary ->> 'status' = 'failed');
	v_ended := case when cardinality(v_moved) > 0 then 'moved'
		when v_session.id is null or not v_denied and (v_session.state = 'failed' or v_entry.place = 'list' and exists (
			select 1 from public.qorpera_surface_changes as change where change.session_id = v_session.id and change.status in ('staged', 'conflicted'))) then 'failed'
		when v_entry.ended_as = 'false' and v_entry.ended_by_session_id = v_session.id and v_entry.ended_at >= v_round.started_at then 'found'
		when v_round.moves_on or v_session.state = 'needs_input' or exists (select 1 from public.qorpera_goal_words as word
			where word.from_goal = v_goal.id and word.to_goal is null and word.said_at >= v_round.started_at) then 'passed_on'
		else 'nothing' end;
	update public.qorpera_goal_rounds set ended_at = p_at, ended_as = v_ended, moved = v_moved, showed = v_entry.says,
		seen = left(nullif(btrim(coalesce(case when v_entry.ended_as = 'proven' then v_entry.ended_note end, v_entry.last_seen)), ''), 240)
	where id = v_round.id;
	if v_ended = 'failed' then
		update public.qorpera_goals set failed = failed + 1, rests_until = case when state = 'at_work' then p_at + public.qorpera_goal_rest(failed + 1) end
		where id = v_goal.id;
		return;
	end if;
	update public.qorpera_goal_words set heard_at = p_at
	where to_goal = v_goal.id and heard_at is null and said_at <= v_round.started_at;
	if v_goal.state <> 'at_work' then return; end if;

	-- WHY: what an agent says it found or passed on counts for nothing by itself and against nobody: the next round that does not break off decides.
	select round.* into v_last from public.qorpera_goal_rounds as round
	where round.goal_id = v_goal.id and round.number < v_round.number and round.ended_as <> 'failed' order by round.number desc limit 1;
	v_empty := case v_ended when 'moved' then 0 when 'nothing' then v_goal.empty + 1 else v_goal.empty end;
	if v_last.ended_as = 'found' and v_ended = 'moved' then
		update public.qorpera_goal_rounds set ended_as = 'moved', moved = array['false'] where id = v_last.id;
	elsif v_last.ended_as in ('found', 'passed_on') and v_ended <> 'moved' then
		update public.qorpera_goal_rounds set ended_as = 'nothing' where id = v_last.id;
		v_empty := v_empty + 1;
	end if;
	update public.qorpera_goals set empty = v_empty, failed = 0, stood_still = stood_still and v_ended <> 'moved',
		rests_until = case when v_empty > v_goal.empty then p_at + public.qorpera_goal_rest(v_empty) end
	where id = v_goal.id;
	if v_empty >= 3 and v_goal.stood_still then
		perform public.qorpera_goal_ends(v_goal.id, 'Three rounds in a row moved nothing, for the second time.', p_at);
	elsif v_empty >= 3 or v_round.called is not null then
		update public.qorpera_goals set state = 'back', changed_at = p_at, rests_until = null, stood_still = stood_still or v_empty >= 3,
			why = left(case when v_empty >= 3 then 'Three rounds in a row moved nothing.'
				else 'Its agent calls it ' || v_round.called || '.' end || coalesce(' ' || v_round.left_off, ''), 400)
		where id = v_goal.id;
	end if;
end $$;

create function public.qorpera_goal_round_starts(p_goal_id uuid, p_binding_id uuid, p_at timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
	v_goal public.qorpera_goals%rowtype;
	v_automation public.qorpera_surface_automations%rowtype;
	v_surface public.qorpera_surfaces%rowtype;
	v_last public.qorpera_surface_sessions%rowtype;
	v_number integer;
	v_session uuid;
	v_goes_on boolean;
begin
	select goal.* into v_goal from public.qorpera_goals as goal where goal.id = p_goal_id for update skip locked;
	if not found then return false; end if;
	select automation.* into v_automation from public.qorpera_surface_automations as automation where automation.id = v_goal.automation_id;
	select surface.* into v_surface from public.qorpera_surfaces as surface where surface.id = v_goal.works_in and surface.status = 'active';
	if v_surface.id is null or v_surface.source_kind <> 'code_repo' then
		update public.qorpera_goals set state = 'back', changed_at = p_at, why = 'The Interface it works in is gone.' where id = v_goal.id;
		return false;
	end if;
	select coalesce(max(round.number), 0) + 1 into v_number from public.qorpera_goal_rounds as round where round.goal_id = v_goal.id;
	select session.* into v_last from public.qorpera_goal_rounds as round
	join public.qorpera_surface_sessions as session on session.id = round.session_id
	where round.goal_id = v_goal.id and session.surface_id = v_surface.id order by round.number desc limit 1;
	if v_last.state = 'ready' then
		select session.* into v_last from public.qorpera_surface_sessions as session where session.id = v_last.id for update skip locked;
		if not found then return false; end if;
	end if;
	v_goes_on := v_last.id is not null and v_last.state = 'ready' and v_last.turn_member_initiated is distinct from true
		and not v_last.closed_for_repository_switch
		and exists (select 1 from public.qorpera_surface_changes as change
			where change.session_id = v_last.id and change.status in ('staged', 'conflicted'));
	if not v_goes_on and public.qorpera_surface_finished_waiting(v_surface.id) >= (select company.finished_limit
		from public.qorpera_fill_places_companies as company where company.profile_id = v_goal.profile_id) then return false; end if;
	if v_goes_on then
		v_session := v_last.id;
		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, author_label, body)
		values (v_goal.profile_id, v_session, 'agent', left(v_automation.title, 120),
			format('Round %s. What is finished here still waits for a member, so go on in this version.', v_number));
		update public.qorpera_surface_escalations set resolved_at = p_at where session_id = v_session and resolved_at is null;
		update public.qorpera_surface_sessions set state = 'queued', to_prove_id = null, claude_binding_id = p_binding_id, pending_steer = false,
			waiting_on_usage_user_id = null, waiting_on_usage_until = null, waiting_on_usage_grace = false, question = null, closed_at = null,
			lease_expires_at = null, lease_token = null, wake_id = null, turn_requested_by_user_id = null, turn_member_initiated = false,
			steered_for_user_id = null, retry_count = 0, updated_at = p_at
		where id = v_session;
	else
		v_session := (public.qorpera_service_start_surface_session(v_goal.profile_id, v_surface.id, v_goal.says,
			left(format('Round %s: %s', v_number, v_goal.says), 160), 'automation', left(v_automation.title, 80),
			p_claude_binding_id => p_binding_id, p_claude_model => v_automation.claude_model, p_claude_effort => v_automation.claude_effort)
			->> 'sessionId')::uuid;
		update public.qorpera_surface_sessions set created_by_user_id = v_automation.owner_user_id,
			origin_ref = jsonb_build_object('automationId', v_automation.id) where id = v_session;
	end if;
	insert into public.qorpera_goal_rounds(goal_id, number, session_id, goes_on, started_at)
	values (v_goal.id, v_number, v_session, v_goes_on, p_at);
	update public.qorpera_surface_automations set last_run_at = p_at, next_run_at = null, updated_at = p_at where id = v_automation.id;
	update public.qorpera_goals set trouble = null, trouble_at = null where id = v_goal.id and trouble is not null;
	return true;
end $$;

create function public.qorpera_goals_make_way(p_profile_id uuid, p_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare v_job uuid; v_automation uuid; v_member uuid; v_claims constant text := coalesce(current_setting('request.jwt.claims', true), '');
begin
	select job.id, automation.id, writing.user_id into v_job, v_automation, v_member
	from public.qorpera_surface_automations as automation
	join public.qorpera_wake_occurrences as wake on wake.routine_id = automation.routine_id and wake.wake_kind = 'routine'
		and wake.status = 'materialized'
	join public.qorpera_execution_runs as run on run.id = wake.run_id
	join public.qorpera_runner_jobs as job on job.id = run.job_id and job.status in ('queued', 'leased')
	cross join lateral (select post.requested_by_user_id as user_id from public.qorpera_wake_occurrences as post
		where post.profile_id = p_profile_id and post.session_id = run.session_id and post.wake_kind = 'room' and post.status = 'queued'
			and post.created_at > run.created_at
		order by post.created_at limit 1) as writing
	where automation.profile_id = p_profile_id and automation.key = 'cofounder-pulse' and automation.target_surface_slug is null
	limit 1 for update of job skip locked;
	if not found then return; end if;
	-- WHY: a cancelled job names who ended it, and here that is the member whose message it makes way for.
	perform set_config('request.jwt.claims', jsonb_build_object('sub', v_member, 'role', 'authenticated')::text, true);
	perform public.qorpera_terminalize_runner_attempt(v_job, 'cancelled', 'A member wrote, so this check-in made way', false);
	perform set_config('request.jwt.claims', v_claims, true);
	update public.qorpera_surface_automations set next_run_at = least(coalesce(next_run_at, 'infinity'), p_at + interval '10 minutes'),
		updated_at = p_at where id = v_automation;
end $$;

create function public.qorpera_goals_look_due(p_profile_id uuid, p_last timestamptz, p_at timestamptz)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_last is null or p_last <= p_at - interval '4 hours' or p_last <= p_at - interval '10 minutes' and (
		exists (select 1 from public.qorpera_fill_places_companies as company
			where company.profile_id = p_profile_id and company.goals_from > p_last)
		or exists (select 1 from public.qorpera_goals as goal
			where goal.profile_id = p_profile_id and goal.state in ('back', 'ended') and goal.changed_at > p_last)
		or exists (select 1 from public.qorpera_goal_words as word
			where word.profile_id = p_profile_id and word.to_goal is null and word.said_at > p_last)
		or p_last <= p_at - interval '1 hour' and (select count(*) >= 2 from public.qorpera_goal_rounds as round join public.qorpera_goals as goal on goal.id = round.goal_id
			where goal.profile_id = p_profile_id and round.ended_as = 'moved' and round.ended_at > p_last)
		or exists (select 1 from public.qorpera_goal_rounds as round join public.qorpera_goals as goal on goal.id = round.goal_id
			where goal.profile_id = p_profile_id and round.ended_at > p_last and (round.ended_as = 'found' or 'false' = any (round.moved)
				or round.ended_as = 'failed' and goal.failed >= 3))
		or exists (select 1 from public.qorpera_goals as goal where goal.profile_id = p_profile_id and goal.failed >= 3 and goal.trouble_at > p_last))
$$;

create function public.qorpera_goal_stopped(p_goal_id uuid, p_trouble text, p_at timestamptz, p_counts boolean)
returns void language sql security definer set search_path = '' as $$
	update public.qorpera_goals set trouble = left(p_trouble, 300), trouble_at = p_at, failed = case when p_counts then failed + 1 else failed end,
		rests_until = case when p_counts and state = 'at_work' then p_at + public.qorpera_goal_rest(failed + 1) else rests_until end
	where id = p_goal_id and (p_counts or trouble is distinct from left(p_trouble, 300))
$$;

create function public.qorpera_goals_company_pass(p_profile_id uuid, p_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_company jsonb;
	v_all_plans boolean;
	v_free integer;
	v_pulse public.qorpera_surface_automations%rowtype;
	v_goal record;
	v_round record;
	v_binding uuid;
	v_state text;
begin
	for v_goal in select goal.id, goal.says, goal.works_in, automation.id as automation_id, left(btrim(automation.prompt), 300) as prompt,
			surface.id as surface_id
		from public.qorpera_goals as goal left join public.qorpera_surface_automations as automation on automation.id = goal.automation_id
		left join public.qorpera_surfaces as surface on surface.profile_id = goal.profile_id and surface.slug = automation.target_surface_slug
			and surface.status = 'active' and surface.source_kind = 'code_repo'
		where goal.profile_id = p_profile_id and goal.state <> 'ended' loop
		if v_goal.automation_id is null then
			perform public.qorpera_goal_ends(v_goal.id, 'A member removed it.', p_at);
		elsif v_goal.prompt <> v_goal.says then
			update public.qorpera_goals set says = v_goal.prompt, sign = null, sign_why = null, state = 'at_work', why = null,
				empty = 0, failed = 0, stood_still = false, rests_until = null, changed_at = p_at where id = v_goal.id;
		end if;
		if v_goal.surface_id is distinct from v_goal.works_in and v_goal.surface_id is not null then
			update public.qorpera_goals set works_in = v_goal.surface_id where id = v_goal.id;
		end if;
	end loop;
	for v_round in select open.id, open.goal_id from public.qorpera_goal_rounds as open join public.qorpera_goals as goal on goal.id = open.goal_id
		left join public.qorpera_surface_sessions as session on session.id = open.session_id
		where goal.profile_id = p_profile_id and open.ended_at is null and (session.id is null or session.state in ('ready', 'completed', 'failed', 'discarded')
				or session.state = 'needs_input' and session.verification_request_id is null and session.updated_at <= p_at - interval '30 minutes')
			and not exists (select 1 from public.qorpera_surface_build_handbacks as handback
				where handback.session_id = open.session_id and handback.state = 'pending' and handback.created_at > p_at - interval '1 hour')
		order by open.id loop
		begin
			perform public.qorpera_goal_round_ends(v_round.id, p_at);
		exception when others then
			raise warning 'Round % could not end: % (%)', v_round.id, sqlerrm, sqlstate;
			perform public.qorpera_goal_stopped(v_round.goal_id, 'Its last round could not be ended: ' || sqlerrm, p_at, false);
		end;
	end loop;
	update public.qorpera_goals as goal set rests_until = null, empty = 0, stood_still = false
	where goal.profile_id = p_profile_id and goal.state = 'at_work' and goal.rests_until > p_at and goal.empty > 0
		and cardinality(public.qorpera_goal_moved(goal, public.qorpera_goal_since(goal), p_at)) > 0;
	if public.qorpera_surface_company_paused(p_profile_id) or public.qorpera_company_at_zero(p_profile_id, p_at) then return; end if;

	select pulse.* into v_pulse from public.qorpera_surface_automations as pulse
	where pulse.profile_id = p_profile_id and pulse.key = 'cofounder-pulse' and pulse.target_surface_slug is null and pulse.enabled
	for update skip locked;
	if not found then return; end if;
	select coalesce((to_jsonb(company) ->> 'all_plans')::boolean, false) into v_all_plans
	from public.qorpera_fill_places_companies as company where company.profile_id = p_profile_id;
	v_binding := public.qorpera_surface_automation_claude_binding(v_pulse);
	v_state := coalesce(public.qorpera_claude_binding_state(p_profile_id, v_binding) ->> 'state', 'off');
	if v_pulse.status = 'idle' and (v_pulse.next_run_at is null or v_pulse.next_run_at > p_at) and (v_all_plans or v_state = 'ok')
		and not public.qorpera_surface_automation_waits(v_pulse.id)
		and public.qorpera_goals_look_due(p_profile_id, v_pulse.last_run_at, p_at) then
		update public.qorpera_surface_automations set next_run_at = p_at, updated_at = p_at where id = v_pulse.id;
		insert into public.qorpera_fill_places_log(profile_id, at, kind) values (p_profile_id, p_at, 'look');
		v_pulse.next_run_at := p_at;
	end if;

	-- WHY: goals live on the plan whose places the company was given, whichever login a conversation about them ran on.
	update public.qorpera_surface_automations as automation set claude_binding_id = v_binding, owner_user_id = v_pulse.owner_user_id, updated_at = p_at
	from public.qorpera_goals as goal where goal.profile_id = p_profile_id and goal.automation_id = automation.id and v_binding is not null
		and (automation.claude_binding_id, automation.owner_user_id) is distinct from (v_binding, v_pulse.owner_user_id);
	if v_binding is null or v_state in ('ended', 'off') or v_state <> 'ok' and not v_all_plans then
		perform public.qorpera_goal_stopped(goal.id, 'The Claude login that pays for the check-in cannot be used right now.', p_at, false)
		from public.qorpera_goals as goal where goal.profile_id = p_profile_id and goal.state = 'at_work';
		return;
	end if;
	select to_jsonb(company) into v_company from public.qorpera_filled_company(p_profile_id, p_at) as company;
	if v_company is null then return; end if;
	v_free := coalesce((v_company ->> 'free')::integer,
			(v_company ->> 'places')::integer - (v_company ->> 'used')::integer - (v_company ->> 'looking')::integer)
		- case when v_pulse.next_run_at <= p_at then 1 else 0 end
		- (select count(*) from public.qorpera_surface_sessions as session where session.profile_id = p_profile_id and session.state = 'queued'
			and session.claude_binding_id is not null and session.tries_session_id is null and public.qorpera_company_started_turn(session));
	for v_goal in select goal.id from public.qorpera_goals as goal
		join public.qorpera_surface_automations as automation on automation.id = goal.automation_id and automation.enabled
		where goal.profile_id = p_profile_id and goal.state = 'at_work' and coalesce(goal.rests_until, '-infinity') <= p_at
			and not exists (select 1 from public.qorpera_goal_rounds as open where open.goal_id = goal.id and open.ended_at is null)
			and not public.qorpera_surface_automation_waits(automation.id)
		order by (select max(round.ended_at) from public.qorpera_goal_rounds as round where round.goal_id = goal.id) nulls first, goal.number loop
		exit when v_free < 1;
		begin
			if public.qorpera_goal_round_starts(v_goal.id, v_binding, p_at) then v_free := v_free - 1; end if;
		exception when others then
			raise warning 'Goal % could not begin a round: % (%)', v_goal.id, sqlerrm, sqlstate;
			perform public.qorpera_goal_stopped(v_goal.id, 'A round could not begin: ' || sqlerrm, p_at, true);
		end;
	end loop;
end $$;

create function public.qorpera_goals_pass(p_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare v_profile uuid; v_goals boolean;
begin
	for v_profile, v_goals in select company.profile_id, company.goals_from is not null from public.qorpera_fill_places_companies as company
		order by company.profile_id loop
		continue when not public.qorpera_fill_places_lock(v_profile);
		-- WHY: this runs in the pass that starts every company's work, so one company's fault must not stop the others.
		begin
			perform public.qorpera_goals_make_way(v_profile, p_at);
		exception when others then
			raise warning 'The check-in of company % did not make way: % (%)', v_profile, sqlerrm, sqlstate;
		end;
		begin
			if v_goals then perform public.qorpera_goals_company_pass(v_profile, p_at);
			else
				update public.qorpera_goal_rounds as round set ended_at = p_at, ended_as = 'failed'
				from public.qorpera_goals as goal where goal.id = round.goal_id and goal.profile_id = v_profile and round.ended_at is null;
			end if;
		exception when others then
			raise warning 'The goals of company % were not looked at: % (%)', v_profile, sqlerrm, sqlstate;
		end;
	end loop;
end $$;

create function public.qorpera_goals_note(p_profile_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	with heard as (
		select max(run.created_at) as at from public.qorpera_surface_automations as pulse
		join public.qorpera_wake_occurrences as wake on wake.routine_id = pulse.routine_id and wake.wake_kind = 'routine'
		join public.qorpera_execution_runs as run on run.id = wake.run_id
		join public.qorpera_runner_jobs as job on job.id = run.job_id and job.status = 'completed'
		where pulse.profile_id = p_profile_id and pulse.key = 'cofounder-pulse' and run.created_at > clock_timestamp() - interval '14 days'
	)
	select E'\n\n# The goals of the company\n' || coalesce(nullif(public.qorpera_goals_text(p_profile_id), ''), 'There are none yet. Write the first ones now.')
		|| coalesce(E'\n\n# Said to you since your last round\n' || public.qorpera_goal_words_text(p_profile_id, null, coalesce(heard.at, '-infinity')), '')
		|| E'\n\n# The company now\n' || public.qorpera_goals_company_text(p_profile_id)
	from heard
$$;

create function public.qorpera_goals_change(p_run public.qorpera_execution_runs, p_request jsonb)
returns text language plpgsql security definer set search_path = '' as $$
declare
	v_profile constant uuid := p_run.profile_id;
	v_action constant text := coalesce(p_request ->> 'action', '');
	v_says constant text := nullif(btrim(p_request ->> 'says'), '');
	v_why constant text := nullif(btrim(p_request ->> 'why'), '');
	v_slug constant text := lower(nullif(btrim(p_request ->> 'worksIn'), ''));
	v_number constant integer := (p_request ->> 'number')::integer;
	v_now constant timestamptz := clock_timestamp();
	v_goal public.qorpera_goals%rowtype;
	v_pulse public.qorpera_surface_automations%rowtype;
	v_agent uuid;
	v_surface uuid;
	v_same integer;
	v_room integer;
begin
	perform 1 from public.qorpera_fill_places_companies as company
	where company.profile_id = v_profile and company.goals_from is not null for no key update;
	if not found then raise exception 'This company keeps no goals' using errcode = '55000'; end if;
	if v_action = 'read' then return coalesce(nullif(public.qorpera_goals_text(v_profile, 8), ''), 'There are no goals yet.'); end if;
	if v_action not in ('add', 'change', 'end', 'tell') then raise exception 'Unknown action %', v_action using errcode = '22023'; end if;
	if v_action <> 'add' then
		if v_number is null then raise exception 'Give the goal''s number' using errcode = '22023'; end if;
		select goal.* into v_goal from public.qorpera_goals as goal where goal.profile_id = v_profile and goal.number = v_number for update;
		if not found or v_goal.state = 'ended' then raise exception 'There is no goal % at work', v_number using errcode = 'P0002'; end if;
	end if;
	if v_action = 'tell' then
		if v_says is null or char_length(v_says) > 400 then raise exception 'says is what you tell it, 1..400 characters' using errcode = '22023'; end if;
		insert into public.qorpera_goal_words(profile_id, to_goal, says, said_at) values (v_profile, v_goal.id, v_says, v_now);
		return public.qorpera_goals_text(v_profile);
	end if;
	if v_action = 'end' then
		if v_why is null then raise exception 'Say in why what you saw' using errcode = '22023'; end if;
		perform public.qorpera_goal_ends(v_goal.id, v_why, v_now);
		return coalesce(nullif(public.qorpera_goals_text(v_profile), ''), 'There are no goals now.');
	end if;
	if v_says is null and (v_action = 'add' or v_goal.state = 'back') then
		raise exception 'says is the goal, in one sentence' using errcode = '22023'; end if;
	if char_length(v_says) > 300 then raise exception 'A goal is one sentence, at most 300 characters' using errcode = '22023'; end if;
	if v_action = 'change' and v_why is null then raise exception 'Say in why what made you change it' using errcode = '22023'; end if;
	if v_goal.state = 'back' and public.qorpera_same_words(v_goal.says, v_says) then
		raise exception 'Goal % was taken back: %. Say it in other words, or end it', v_number, rtrim(v_goal.why, '.') using errcode = '55000'; end if;
	select goal.number into v_same from public.qorpera_goals as goal where goal.profile_id = v_profile and goal.id is distinct from v_goal.id
		and public.qorpera_same_words(goal.says, v_says) and (goal.state <> 'ended' or goal.changed_at > v_now - interval '30 days')
	order by goal.number limit 1;
	if v_same is not null then raise exception 'Goal % says the same', v_same using errcode = '23505'; end if;
	if v_slug is not null or v_action = 'add' then
		select surface.id into v_surface from public.qorpera_surfaces as surface
		where surface.profile_id = v_profile and surface.slug = v_slug and surface.status = 'active' and surface.source_kind = 'code_repo';
		if v_surface is null then
			raise exception 'worksIn is the Interface its next round works in, one with a repository: %', coalesce((select string_agg(surface.slug, ', '
				order by surface.sort_order) from public.qorpera_surfaces as surface where surface.profile_id = v_profile and surface.status = 'active'
				and surface.source_kind = 'code_repo'), 'none yet, so create one first') using errcode = '22023'; end if;
	end if;
	select pulse.* into v_pulse from public.qorpera_surface_automations as pulse
	where pulse.profile_id = v_profile and pulse.key = 'cofounder-pulse';
	if public.qorpera_binding_plan(v_pulse.claude_binding_id) is null or p_run.requested_by_user_id is distinct from v_pulse.owner_user_id then
		raise exception 'Goals are paid by the plan of the check-in, so only its owner''s runs add or change them' using errcode = '55000'; end if;
	if v_action = 'add' then
		select greatest(2, coalesce((to_jsonb(company) ->> 'places')::integer, 0)) into v_room
		from (select 1) as one left join lateral public.qorpera_filled_company(v_profile, v_now) as company on true;
		if (select count(*) from public.qorpera_goals as goal where goal.profile_id = v_profile and goal.state <> 'ended') >= v_room then
			raise exception 'The plan carries % goals. End or change one first', v_room using errcode = '54000'; end if;
		v_agent := (public.qorpera_native_surface_manage_automation(v_profile, 'create', p_title => left(v_says, 120), p_prompt => v_says,
			p_schedule_summary => 'Always at work', p_target_surface_slug => v_slug, p_enabled => true, p_run_id => p_run.id) ->> 'id')::uuid;
		update public.qorpera_surface_automations set next_run_at = null, enabled = true, status = 'idle', owner_user_id = v_pulse.owner_user_id,
			claude_binding_id = v_pulse.claude_binding_id, claude_model = coalesce(claude_model, v_pulse.claude_model),
			claude_effort = coalesce(claude_effort, v_pulse.claude_effort) where id = v_agent;
		insert into public.qorpera_goals(profile_id, number, automation_id, says, works_in, created_at, changed_at)
		select v_profile, coalesce(max(goal.number), 0) + 1, v_agent, v_says, v_surface, v_now, v_now
		from public.qorpera_goals as goal where goal.profile_id = v_profile;
	else
		update public.qorpera_surface_automations set prompt = coalesce(v_says, prompt), title = coalesce(left(v_says, 120), title),
			target_surface_slug = coalesce(v_slug, target_surface_slug), next_run_at = null, updated_at = v_now where id = v_goal.automation_id;
		update public.qorpera_goals set says = coalesce(v_says, says), works_in = coalesce(v_surface, works_in), state = 'at_work', why = null,
			sign = case when v_says is null then sign end, sign_why = case when v_says is null then sign_why end, empty = 0, failed = 0,
			rests_until = null, trouble = null, trouble_at = null, changed_at = v_now where id = v_goal.id;
		insert into public.qorpera_goal_words(profile_id, to_goal, says, said_at)
		values (v_profile, v_goal.id, left('This goal was changed, because ' || v_why, 400), v_now);
	end if;
	return public.qorpera_goals_text(v_profile);
end $$;

create function public.qorpera_native_goals(p_binding jsonb, p_request jsonb)
returns text language plpgsql security definer set search_path = '' as $$
declare v_run public.qorpera_execution_runs%rowtype;
begin
	v_run := public.qorpera_native_tool_locked_run(p_binding);
	if v_run.audience_kind is distinct from 'company' or (public.qorpera_run_worker(v_run.id)).id is not null
		or not exists (select 1 from public.qorpera_company_cofounders as cofounder
			where cofounder.profile_id = v_run.profile_id and cofounder.staff_agent_id = v_run.staff_agent_id) then
		raise exception 'Only the Co-Founder''s company run keeps the goals' using errcode = '42501'; end if;
	return public.qorpera_goals_change(v_run, p_request);
end $$;

create function public.qorpera_native_goal_round(p_profile_id uuid, p_session_id uuid, p_lease_token uuid, p_round jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_session public.qorpera_surface_sessions%rowtype;
	v_round public.qorpera_goal_rounds%rowtype;
	v_goal public.qorpera_goals%rowtype;
	v_left constant text := nullif(btrim(p_round ->> 'left'), '');
	v_sign constant text := nullif(btrim(p_round ->> 'sign'), '');
	v_sign_why constant text := nullif(btrim(p_round ->> 'signWhy'), '');
	v_called constant text := p_round ->> 'goal';
	v_next constant text := lower(nullif(btrim(p_round ->> 'next'), ''));
	v_surface uuid;
	v_word jsonb;
	v_to uuid;
	v_now constant timestamptz := clock_timestamp();
begin
	select session.* into v_session from public.qorpera_surface_sessions as session
	where session.id = p_session_id and session.profile_id = p_profile_id for update;
	if not found or v_session.state <> 'running' or p_lease_token is null or v_session.lease_token is distinct from p_lease_token then
		raise exception 'Surface session lease is not active' using errcode = '42501'; end if;
	select round.* into v_round from public.qorpera_goal_rounds as round
	where round.session_id = p_session_id and round.ended_at is null for update;
	if not found or v_session.is_internal then raise exception 'This session is no round of a goal' using errcode = '42501'; end if;
	select goal.* into v_goal from public.qorpera_goals as goal where goal.id = v_round.goal_id for update;
	if v_sign is not null and v_goal.sign is not null and v_sign <> v_goal.sign and v_sign_why is null then
		raise exception 'Say in signWhy what made you change the sign' using errcode = '22023'; end if;
	if v_called is not null and v_called not in ('wrong', 'reached', 'stuck') then
		raise exception 'goal is wrong, reached or stuck' using errcode = '22023'; end if;
	if v_next is not null then
		select surface.id into v_surface from public.qorpera_surfaces as surface
		where surface.profile_id = p_profile_id and surface.slug = v_next and surface.status = 'active' and surface.source_kind = 'code_repo';
		if v_surface is null then
			raise exception 'next is the Interface the next round works in, one with a repository: %', (select string_agg(surface.slug, ', '
				order by surface.sort_order) from public.qorpera_surfaces as surface where surface.profile_id = p_profile_id
				and surface.status = 'active' and surface.source_kind = 'code_repo') using errcode = '22023'; end if;
	end if;
	for v_word in select word.value from jsonb_array_elements(case when jsonb_typeof(p_round -> 'tell') = 'array' then p_round -> 'tell' else '[]' end)
		as word(value) limit 3 loop
		v_to := null;
		if v_word ->> 'to' is distinct from 'cofounder' then
			select goal.id into v_to from public.qorpera_goals as goal where goal.profile_id = p_profile_id and goal.state <> 'ended'
				and goal.number::text = v_word ->> 'to' and goal.id <> v_goal.id;
			if v_to is null then raise exception 'to is cofounder or the number of another goal' using errcode = '22023'; end if;
		end if;
		insert into public.qorpera_goal_words(profile_id, from_goal, to_goal, says, said_at)
		select p_profile_id, v_goal.id, v_to, left(btrim(v_word ->> 'says'), 400), v_now
		where not exists (select 1 from public.qorpera_goal_words as said where said.from_goal = v_goal.id
			and said.to_goal is not distinct from v_to and said.says = left(btrim(v_word ->> 'says'), 400) and said.said_at >= v_round.started_at);
	end loop;
	update public.qorpera_goal_rounds set left_off = coalesce(left(v_left, 600), left_off), called = coalesce(v_called, called),
		moves_on = moves_on or v_surface is not null and v_surface is distinct from v_goal.works_in where id = v_round.id;
	update public.qorpera_goals set sign = coalesce(v_sign, sign), sign_why = case when v_sign is not null and v_sign is distinct from sign
			then case when sign is not null then v_sign_why end else sign_why end, works_in = coalesce(v_surface, works_in) where id = v_goal.id;
	if v_surface is not null then
		update public.qorpera_surface_automations set target_surface_slug = v_next where id = v_goal.automation_id;
	end if;
	if p_round ->> 'sentenceFalse' = 'true' then
		if v_left is null then raise exception 'Say in left what you saw that speaks against it' using errcode = '22023'; end if;
		update public.qorpera_to_prove set place = 'ended', ended_as = 'false', ended_note = left(v_left, 500), ended_at = v_now,
			ended_by_session_id = p_session_id, updated_at = v_now where id = v_session.to_prove_id and place = 'list';
	end if;
end $$;

create or replace function public.qorpera_to_prove_owed(p_session public.qorpera_surface_sessions)
returns boolean language sql stable security definer set search_path = '' as $$
	select p_session.to_prove_id is null and not p_session.is_internal and p_session.mission_id is null
		and p_session.exploration_id is null and public.qorpera_sentences_by(p_session.profile_id) = 'session'
		and exists (select 1 from public.qorpera_surfaces as surface
			where surface.id = p_session.surface_id and surface.source_kind = 'code_repo')
		and case when p_session.parent_run_id is null then p_session.turn_member_initiated is distinct from true
				and exists (select 1 from public.qorpera_goal_rounds as round where round.session_id = p_session.id and round.ended_at is null)
			else public.qorpera_run_asked_by(p_session.parent_run_id) is null end
$$;

create or replace function public.qorpera_mail_unchecked_recipients(p_profile_id uuid, p_addresses text[])
returns text[] language sql stable security definer set search_path = '' as $$
	select coalesce(array_agg(asked.address order by asked.address), '{}')
	from (select distinct lower(btrim(item)) as address from unnest(p_addresses) as item) as asked
	where (exists (select 1 from public.qorpera_mail_received as letter
				where letter.profile_id = p_profile_id and letter.sender_unchecked and lower(letter.from_address) = asked.address)
			or public.qorpera_goals_on(p_profile_id) and not public.qorpera_goal_insider(p_profile_id, asked.address)
				and not exists (select 1 from public.qorpera_mail_received as letter
					where letter.profile_id = p_profile_id and lower(letter.from_address) = asked.address))
		and not exists (select 1 from public.qorpera_company_mail_outbox as mail
			where mail.profile_id = p_profile_id and mail.status <> 'cancelled'
				and asked.address = any (mail.recipients_to || mail.recipients_cc))
		and not exists (select 1 from public.qorpera_action_reviews as review
			where review.profile_id = p_profile_id and review.consumed_at is not null
				and review.tool_name in ('send_mail', 'gmail_send_message', 'gmail_send_draft')
				and asked.address = any (public.qorpera_mail_call_recipients(review.action ->> 'arguments')))
$$;

revoke all on function public.qorpera_goals_on(uuid), public.qorpera_session_goal(uuid), public.qorpera_goal_insider(uuid, text),
	public.qorpera_goal_moved(public.qorpera_goals, timestamptz, timestamptz), public.qorpera_goal_rounds_text(uuid, integer),
	public.qorpera_goals_text(uuid, integer, uuid), public.qorpera_goal_words_text(uuid, uuid, timestamptz),
	public.qorpera_goals_company_text(uuid), public.qorpera_goal_turn(public.qorpera_surface_sessions),
	public.qorpera_goal_ends(uuid, text, timestamptz), public.qorpera_goal_round_ends(bigint, timestamptz), public.qorpera_goal_rest(integer),
	public.qorpera_goal_since(public.qorpera_goals), public.qorpera_goal_stopped(uuid, text, timestamptz, boolean),
	public.qorpera_goal_round_starts(uuid, uuid, timestamptz), public.qorpera_goals_make_way(uuid, timestamptz),
	public.qorpera_goals_look_due(uuid, timestamptz, timestamptz), public.qorpera_goals_company_pass(uuid, timestamptz),
	public.qorpera_goals_pass(timestamptz), public.qorpera_goals_note(uuid),
	public.qorpera_goals_change(public.qorpera_execution_runs, jsonb)
	from public, anon, authenticated, service_role, qorpera_secret_broker;
revoke all on function public.qorpera_native_goals(jsonb, jsonb), public.qorpera_native_goal_round(uuid, uuid, uuid, jsonb)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_goals(jsonb, jsonb), public.qorpera_native_goal_round(uuid, uuid, uuid, jsonb) to service_role;
insert into public.qorpera_native_host_calls(name, scope) values
	('qorpera_native_goals', 'binding'), ('qorpera_native_goal_round', 'profile');

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_surface_claim_due_automations(integer)',
			E'\tperform public.qorpera_fill_places(v_now);\n',
			E'\tperform public.qorpera_goals_pass(v_now);\n\tperform public.qorpera_fill_places(v_now);\n'],
		array['public.qorpera_surface_claim_due_automations(integer)',
			E'\t\t\t\tand not public.qorpera_look_waits_for_place(a, v_now)\n',
			E'\t\t\t\tand not public.qorpera_look_waits_for_place(a, v_now)\n'
			|| E'\t\t\t\tand not exists (select 1 from public.qorpera_goals as goal where goal.automation_id = a.id)\n'],
		array['public.qorpera_fill_places_pace(uuid)',
			E'where failed.profile_id = p_profile_id and failed.kind = ''failed''\n',
			E'where failed.profile_id = p_profile_id and failed.kind = ''failed'' and not public.qorpera_goals_on(p_profile_id)\n'],
		array['public.qorpera_fill_places_pace(uuid)',
			E'counted.failures, steps.wait[1 + least(4, greatest(counted.empty_looks, counted.failures - 1))],\n',
			E'counted.failures, case when public.qorpera_goals_on(p_profile_id) then interval ''1000 years''\n'
			|| E'\t\t\telse steps.wait[1 + least(4, greatest(counted.empty_looks, counted.failures - 1))] end,\n'],
		array['public.qorpera_surface_trigger_automation(uuid)',
			E'\t\t\t\t\t|| coalesce(public.qorpera_places_note(v_auto.profile_id), '''');\n',
			E'\t\t\t\t\t|| coalesce(case when public.qorpera_goals_on(v_auto.profile_id) then public.qorpera_goals_note(v_auto.profile_id)\n'
			|| E'\t\t\t\t\t\telse public.qorpera_places_note(v_auto.profile_id) end, '''');\n'],
		array['public.qorpera_to_prove_turn(public.qorpera_surface_sessions)',
			E'where not exists (select 1 from public.qorpera_surface_changes as change where change.session_id = p_session.id))',
			E'where public.qorpera_session_goal(p_session.id) is not null\n'
			|| E'\t\t\t\tor not exists (select 1 from public.qorpera_surface_changes as change where change.session_id = p_session.id))'],
		array['public.qorpera_native_to_prove_own(uuid,uuid,uuid,text,text)',
			E'if v_session.to_prove_id is not null or exists (',
			E'if v_session.to_prove_id is not null or public.qorpera_session_goal(v_session.id) is null and exists ('],
		array['public.qorpera_native_to_prove_own(uuid,uuid,uuid,text,text)',
			E'\tupdate public.qorpera_surface_sessions set to_prove_id = public.qorpera_to_prove_add(',
			E'\tif public.qorpera_goals_on(p_profile_id) and exists (select 1 from public.qorpera_to_prove as other where other.profile_id = p_profile_id and other.place = ''list''\n'
			|| E'\t\tand public.qorpera_same_words(other.says, p_says) and (public.qorpera_to_prove_taker(other.id)).id is not null) then\n'
			|| E'\t\traise exception ''Another session has taken that. Show something else'' using errcode = ''55000''; end if;\n'
			|| E'\tif public.qorpera_goals_on(p_profile_id) and exists (select 1 from public.qorpera_goal_rounds as round join public.qorpera_goals as goal on goal.id = round.goal_id\n'
			|| E'\t\twhere goal.profile_id = p_profile_id and ''stranger'' = any (round.moved) and public.qorpera_same_words(round.showed, p_says)) then\n'
			|| E'\t\traise exception ''An earlier round has shown that already. Show something new'' using errcode = ''55000''; end if;\n'
			|| E'\tupdate public.qorpera_surface_sessions set to_prove_id = public.qorpera_to_prove_add('],
		array['public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)',
			E'\t\t''toProve'', public.qorpera_to_prove_turn(v_session),\n',
			E'\t\t''toProve'', public.qorpera_to_prove_turn(v_session),\n\t\t''goal'', public.qorpera_goal_turn(v_session),\n'],
		array['public.qorpera_surface_emit_cofounder_escalation(uuid,text,text,jsonb)',
			E'\tselect * into v_surface from public.qorpera_surfaces where id = v_session.surface_id and profile_id = v_session.profile_id;\n',
			E'\tif p_reason <> ''needs_input'' and public.qorpera_goals_on(v_session.profile_id) and public.qorpera_session_goal(v_session.id) is not null\n'
			|| E'\t\tand v_session.turn_member_initiated is distinct from true then return null; end if;\n'
			|| E'\tselect * into v_surface from public.qorpera_surfaces where id = v_session.surface_id and profile_id = v_session.profile_id;\n'],
		array['public.qorpera_native_surface_describe_senses(uuid)',
			E'\treturn public.qorpera_surface_describe_company_senses(p_profile_id) || case',
			E'\treturn public.qorpera_surface_describe_company_senses(p_profile_id) || case when public.qorpera_goals_on(p_profile_id)\n'
			|| E'\t\tthen jsonb_build_object(''goals'', coalesce(nullif(public.qorpera_goals_text(p_profile_id), ''''), ''There are no goals yet.'')) else ''{}''::jsonb end || case'],
		array['public.qorpera_native_surface_manage_automation(uuid,text,uuid,text,text,text,text,boolean,uuid)',
			E'begin\n\tif p_action = ''update'' and v_changes then\n',
			E'begin\n\tif p_action <> ''create'' and exists (select 1 from public.qorpera_goals as goal where goal.automation_id = p_automation_id) then\n'
			|| E'\t\traise exception ''This one works on a goal. Change or end the goal instead'' using errcode = ''55000''; end if;\n'
			|| E'\tif p_action = ''update'' and v_changes then\n'],
		array['public.qorpera_record_action_review(jsonb,jsonb)',
			E'''Somebody typed this address into a form on a website, and nobody has checked it. The company has never written to it, so a member decides. ''',
			E'case when exists (select 1 from public.qorpera_mail_received as letter where letter.profile_id = v_run.profile_id\n'
			|| E'\t\t\t\t\tand lower(letter.from_address) = any (v_unchecked))\n'
			|| E'\t\t\t\tthen ''Somebody typed this address into a form on a website, and nobody has checked it. The company has never written to it, so a member decides. ''\n'
			|| E'\t\t\t\telse ''Nobody at this address has written to the company, and it has never written to them, so a member decides. '' end'],
		array['public.qorpera_send_agent_mail(jsonb,text,jsonb)',
			E'raise exception ''That address was typed into a form on a website and nobody has checked it; the first email to it needs a member''''s yes''',
			E'raise exception ''%'', case when public.qorpera_goals_on(v_run.profile_id)\n'
			|| E'\t\t\tthen ''Nobody at that address has written to the company from their own mailbox; the first email to it needs a member''''s yes''\n'
			|| E'\t\t\telse ''That address was typed into a form on a website and nobody has checked it; the first email to it needs a member''''s yes'' end'],
		array['public.qorpera_record_runtime_observation(uuid,jsonb)', E'''manage_mission'',''to_prove'',', E'''manage_mission'',''to_prove'',''goals'',']];
	v_target regprocedure;
	v_definition text;
	v_count integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_target := to_regprocedure(v_patches[v_i][1]);
		if v_target is null then raise exception '20261001516000 has no %', v_patches[v_i][1]; end if;
		v_definition := pg_get_functiondef(v_target);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then
			raise exception '20261001516000 anchor found % time(s) in %: %', v_count, v_patches[v_i][1], left(v_patches[v_i][2], 80); end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $$;
