do $$
begin
	if to_regprocedure('public.qorpera_yes_was_shown(public.qorpera_surface_changes)') is null or to_regprocedure('public.qorpera_thread_shut(public.qorpera_threads)') is null
		or to_regprocedure('public.qorpera_take_back_change(uuid)') is null then
		raise exception '20261001559000 stands on 20261001525000, 20261001549500 and 20261001549600' using errcode = '55000'; end if;
	if to_regclass('public.qorpera_by_itself_verdicts') is not null then
		raise exception '20261001559000_what_could_go_live_by_itself is already applied' using errcode = '55000'; end if;
end $$;

-- WHY: nothing goes live by itself before the page can be put back at once and is looked at afterwards. Only the migration that brings both makes this true.
create function public.qorpera_by_itself_is_real()
returns boolean language sql immutable set search_path = '' as $$ select false $$;

-- WHY: a list nobody holds keeps nobody in, so it counts only where the hosts themselves report that they hold it. None does yet.
create function public.qorpera_network_list_held(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$ select false $$;

create table public.qorpera_by_itself_companies (
	profile_id uuid primary key references public.qorpera_profiles(id) on delete cascade,
	named_by text not null check (char_length(btrim(named_by)) between 1 and 160),
	named_at timestamptz not null default clock_timestamp(),
	on_since timestamptz,
	on_by uuid references auth.users(id) on delete set null,
	off_since timestamptz,
	off_by uuid references auth.users(id) on delete set null,
	off_why text check (off_why in ('member', 'taken_back', 'failed_look'))
);
create table public.qorpera_by_itself_things (
	surface_id uuid primary key references public.qorpera_surfaces(id) on delete cascade,
	profile_id uuid not null references public.qorpera_by_itself_companies(profile_id) on delete cascade,
	on_since timestamptz,
	on_by uuid references auth.users(id) on delete set null,
	off_since timestamptz,
	off_by uuid references auth.users(id) on delete set null,
	off_why text check (off_why in ('member', 'taken_back', 'failed_look'))
);
create table public.qorpera_by_itself_verdicts (
	id uuid primary key default extensions.gen_random_uuid(),
	profile_id uuid not null references public.qorpera_by_itself_companies(profile_id) on delete cascade,
	surface_id uuid not null references public.qorpera_surfaces(id) on delete cascade,
	hand_in_id uuid not null references public.qorpera_thread_hand_ins(id) on delete cascade,
	change_id uuid not null references public.qorpera_surface_changes(id) on delete cascade,
	head_sha text not null check (head_sha ~ '^[0-9a-f]{40}$'),
	parent_sha text check (parent_sha ~ '^[0-9a-f]{40}$'),
	title text not null check (char_length(title) between 1 and 160),
	rule text not null default '20261001559000',
	real boolean not null,
	created_at timestamptz not null default clock_timestamp(),
	known text[] not null default '{}',
	asked jsonb not null default '{}' check (jsonb_typeof(asked) = 'object'),
	parts jsonb not null default '{}' check (jsonb_typeof(parts) = 'object'),
	decided_at timestamptz,
	goes boolean,
	held text[] not null default '{}',
	went_at timestamptz,
	seen_at timestamptz,
	answer text check (answer in ('yes', 'no', 'sent_back', 'another_version', 'ended')),
	answered_at timestamptz,
	answered_by uuid references auth.users(id) on delete set null,
	answer_kind text,
	answer_words text check (char_length(answer_words) <= 2000),
	live_at timestamptz,
	taken_back_at timestamptz,
	unique (change_id, head_sha),
	check ((decided_at is null) = (goes is null)),
	check ((answer is null) = (answered_at is null)),
	check (went_at is null or real and goes)
);
create index qorpera_by_itself_verdicts_piece on public.qorpera_by_itself_verdicts(hand_in_id, created_at);
create index qorpera_by_itself_verdicts_company on public.qorpera_by_itself_verdicts(profile_id, decided_at);
create index qorpera_by_itself_verdicts_open on public.qorpera_by_itself_verdicts(created_at) where decided_at is null and answer is null;
comment on table public.qorpera_by_itself_verdicts is
	'20261001559000: for one commit of what a thread handed in, whether it could have gone live without a person''s yes, by each of its judges, and what the person then said. Nobody in the company is shown it before they answer.';
alter table public.qorpera_by_itself_companies enable row level security;
alter table public.qorpera_by_itself_things enable row level security;
alter table public.qorpera_by_itself_verdicts enable row level security;
revoke all on public.qorpera_by_itself_companies, public.qorpera_by_itself_things, public.qorpera_by_itself_verdicts from public, anon, authenticated, service_role, qorpera_secret_broker;

alter table public.qorpera_threads add column heard_outside jsonb not null default '{}' check (jsonb_typeof(heard_outside) = 'object');
comment on column public.qorpera_threads.heard_outside is
	'20261001559000: which words from outside the company this thread has read, each with the first time. They stay in its conversation and its notes, so this is never taken away again.';

create function public.qorpera_thread_marks(p_thread_id uuid, p_what text)
returns void language sql security definer set search_path = '' as $$
	update public.qorpera_threads set heard_outside = heard_outside || jsonb_build_object(p_what, public.qorpera_thread_time(clock_timestamp()))
	where id = p_thread_id and not heard_outside ? p_what
$$;

create function public.qorpera_thread_heard(p_binding jsonb, p_what text)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare v_thread constant public.qorpera_threads := public.qorpera_thread_of_turn(p_binding);
begin
	if p_what is null or p_what not in ('letters', 'web', 'entries', 'network') then raise exception 'A thread hears letters, web, entries or network from outside' using errcode = '22023'; end if;
	perform public.qorpera_thread_marks(v_thread.id, p_what);
	return '{"recorded":true}';
end $$;
insert into public.qorpera_native_host_calls(name, scope) values ('qorpera_thread_heard', 'binding');

-- WHY: each thread is given the others' last words in every round, and all of them read the company's files, so what one has read counts for all.
create function public.qorpera_threads_heard_outside(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_threads as thread where thread.profile_id = p_profile_id and thread.heard_outside <> '{}')
$$;

create function public.qorpera_by_itself_known(p_hand_in public.qorpera_thread_hand_ins)
returns text[] language sql stable security definer set search_path = '' as $$
	select coalesce((select array_remove(array[
			case when p_hand_in.state <> 'waiting' or change.status <> 'staged' or change.kind <> 'git_range' or change.head_sha is distinct from p_hand_in.head_sha then 'not_waiting' end,
			case when surface.status <> 'active' or surface.source_kind <> 'code_repo' or surface.repository_key is null or surface.publish_target is distinct from 'qorpera_edge'
				or site.id is null or site.taken_down_at is not null then 'not_ours_to_publish' end,
			case when live.kind is distinct from 'static' then 'not_plain_files' end,
			case when live.has_credential_inputs then 'asks_for_a_password' end,
			case when not exists (select 1 from public.qorpera_surface_changes as before where before.surface_id = surface.id and before.published_at is not null and public.qorpera_change_has_a_yes(before)) then 'first_publish' end,
			case when exists (select 1 from public.qorpera_surface_changes as other where other.surface_id = surface.id and other.status in ('merging', 'merged') and other.published_at is null) then 'others_wait' end,
			case when coalesce(cardinality(change.affected_paths), 0) not between 1 and 499 then 'too_many_files' end,
			case when public.qorpera_changes_how_it_is_built(change) or exists (select 1 from unnest(change.affected_paths) as path
				where path ~* '(^|/)(package(-lock)?\.json|[^/]*\.lockb?|[^/]*-lock\.ya?ml|[^/]*\.config\.[a-z]+|build\.[a-z]+|makefile|_headers|_redirects|\.[^/]+)$' or path ~* '(^|/)(scripts?|\.[^/]+)/') then 'how_it_is_built' end,
			case when public.qorpera_changes_what_is_saved(change) then 'what_is_saved' end,
			case when exists (select 1 from unnest(change.affected_paths) as path where path ~* '(^|/)(sw|service-?worker)[^/]*\.[mc]?[jt]s$') then 'stays_in_the_browser' end,
			case when exists (select 1 from unnest(change.affected_paths) as path where path !~* '\.(html?|css|m?jsx?|m?tsx?|svelte|vue|json|svg|png|jpe?g|webp|avif|gif|ico|woff2?|txt|md)$') then 'other_files' end,
			case when exists (select 1 from public.qorpera_app_secret_grants as given join public.qorpera_cloud_secrets as secret on secret.id = given.secret_id
				where given.site_id = site.id and given.status = 'active' and secret.status = 'active' and not public.qorpera_secret_released_for_agents(secret.id)) then 'secret_not_released' end,
			case when p_hand_in.untried is not null or not exists (select 1 from public.qorpera_surface_sessions as stranger where stranger.tries_session_id = p_hand_in.session_id
				and stranger.checks_summary ->> 'status' = 'passed' and stranger.origin_ref ->> 'triesCommit' = p_hand_in.head_sha and not stranger.origin_ref ? 'looksAt') then 'not_tried' end,
			case when public.qorpera_thread_cannot_open(p_hand_in) is not null or not exists (select 1 from public.qorpera_surface_previews as preview where preview.surface_id = surface.id
				and preview.selected_change_ids = array[change.id] and preview.status = 'ready' and public.qorpera_surface_preview_shows_now(preview)) then 'cannot_be_opened' end
		], null)
		from public.qorpera_surface_changes as change join public.qorpera_surfaces as surface on surface.id = change.surface_id
		left join public.qorpera_company_sites as site on site.id = surface.site_id
		left join public.qorpera_company_site_deployments as live on live.id = site.live_deployment_id
		where change.id = p_hand_in.change_id), array['not_waiting'])
$$;
comment on function public.qorpera_by_itself_known(public.qorpera_thread_hand_ins) is
	'20261001559000: what speaks against this commit going live by itself, by the platform''s own records. Nothing the thread says about it is asked.';

create function public.qorpera_by_itself_out(p_verdict public.qorpera_by_itself_verdicts)
returns boolean language sql immutable set search_path = '' as $$
	select case when p_verdict.real then p_verdict.went_at is not null
		else coalesce(p_verdict.goes, false) and not p_verdict.held && array['paused', 'one_unseen', 'three_today', 'night', 'waited_twice'] end
$$;
comment on function public.qorpera_by_itself_out(public.qorpera_by_itself_verdicts) is
	'20261001559000: whether it is out. While it only watches, whether it would be: the brakes count, the switches do not, and a person''s answer stands for having seen it.';

create function public.qorpera_by_itself_holds(p_verdict public.qorpera_by_itself_verdicts, p_at timestamptz)
returns text[] language sql stable security definer set search_path = '' as $$
	with clock as (select p_at at time zone public.qorpera_bank_days_time_zone(p_verdict.profile_id) as here)
	select array_remove(array[
		case when not public.qorpera_by_itself_is_real() then 'only_watching' end,
		case when not exists (select 1 from public.qorpera_by_itself_companies as company where company.profile_id = p_verdict.profile_id and company.on_since is not null) then 'company_off' end,
		case when not exists (select 1 from public.qorpera_by_itself_things as thing where thing.surface_id = p_verdict.surface_id and thing.on_since is not null) then 'thing_off' end,
		case when public.qorpera_surface_company_paused(p_verdict.profile_id) then 'paused' end,
		case when public.qorpera_threads_heard_outside(p_verdict.profile_id) then 'heard_outside' end,
		case when not public.qorpera_network_list_held(p_verdict.profile_id) then 'network_open' end,
		case when exists (select 1 from public.qorpera_by_itself_verdicts as other where other.surface_id = p_verdict.surface_id and other.id <> p_verdict.id
			and public.qorpera_by_itself_out(other) and other.seen_at is null and (other.real or other.answer is null)) then 'one_unseen' end,
		case when (select count(*) from public.qorpera_by_itself_verdicts as other, clock where other.profile_id = p_verdict.profile_id and other.id <> p_verdict.id and public.qorpera_by_itself_out(other)
			and (coalesce(other.went_at, other.decided_at) at time zone public.qorpera_bank_days_time_zone(p_verdict.profile_id))::date = clock.here::date) >= 3 then 'three_today' end,
		case when (select extract(hour from clock.here) not between 8 and 19 from clock) then 'night' end,
		case when (select count(*) from public.qorpera_by_itself_verdicts as earlier where earlier.hand_in_id = p_verdict.hand_in_id and earlier.id <> p_verdict.id
			and earlier.created_at < p_verdict.created_at and not earlier.goes) >= 2 then 'waited_twice' end
	], null)
$$;

create function public.qorpera_by_itself_decides(p_verdict_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_verdict public.qorpera_by_itself_verdicts%rowtype;
	v_hand_in public.qorpera_thread_hand_ins%rowtype;
begin
	select verdict.* into v_verdict from public.qorpera_by_itself_verdicts as verdict where verdict.id = p_verdict_id and verdict.decided_at is null for update;
	if not found or not v_verdict.parts ?& array['facts', 'reader', 'trial'] then return; end if;
	select hand_in.* into v_hand_in from public.qorpera_thread_hand_ins as hand_in where hand_in.id = v_verdict.hand_in_id;
	v_verdict.known := public.qorpera_by_itself_known(v_hand_in);
	v_verdict.decided_at := clock_timestamp();
	update public.qorpera_by_itself_verdicts set known = v_verdict.known, decided_at = v_verdict.decided_at, held = public.qorpera_by_itself_holds(v_verdict, v_verdict.decided_at),
		goes = v_verdict.known = '{}' and not exists (select 1 from jsonb_each(v_verdict.parts) as part where part.value ->> 'says' is distinct from 'nothing_found')
	where id = p_verdict_id;
end $$;

create function public.qorpera_by_itself_to_ask(p_part text, p_limit integer default 5)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare v_verdict public.qorpera_by_itself_verdicts%rowtype; v_list jsonb := '[]'; v_times integer;
begin
	if auth.role() is distinct from 'service_role' then raise exception 'Only the platform asks here' using errcode = '42501'; end if;
	if p_part is null or p_part not in ('facts', 'reader', 'trial') then raise exception 'The parts are facts, reader and trial' using errcode = '22023'; end if;
	for v_verdict in select verdict.* from public.qorpera_by_itself_verdicts as verdict where verdict.decided_at is null and verdict.answer is null and not verdict.parts ? p_part
		and coalesce((verdict.asked -> p_part ->> 'at')::timestamptz, '-infinity') < clock_timestamp() - interval '20 minutes'
		order by verdict.created_at, verdict.id limit greatest(1, least(20, coalesce(p_limit, 5))) for update skip locked loop
		v_times := coalesce((v_verdict.asked -> p_part ->> 'times')::integer, 0);
		if v_times >= 3 then
			update public.qorpera_by_itself_verdicts set parts = parts || jsonb_build_object(p_part, jsonb_build_object('says', 'waits', 'why', jsonb_build_array('no_answer'), 'at', public.qorpera_thread_time(clock_timestamp()))) where id = v_verdict.id;
			perform public.qorpera_by_itself_decides(v_verdict.id);
			continue;
		end if;
		update public.qorpera_by_itself_verdicts set asked = asked || jsonb_build_object(p_part, jsonb_build_object('at', clock_timestamp(), 'times', v_times + 1)) where id = v_verdict.id;
		v_list := v_list || (select jsonb_build_object('verdictId', v_verdict.id, 'profileId', v_verdict.profile_id, 'surfaceId', v_verdict.surface_id, 'repositoryKey', surface.repository_key, 'repositorySubpath', surface.repository_subpath,
				'changeId', v_verdict.change_id, 'headSha', v_verdict.head_sha, 'parentSha', v_verdict.parent_sha)
			|| case p_part when 'facts' then '{}'::jsonb else jsonb_build_object('claims', hand_in.says, 'shownWhen', hand_in.shown_when) end
			from public.qorpera_thread_hand_ins as hand_in join public.qorpera_surfaces as surface on surface.id = hand_in.surface_id where hand_in.id = v_verdict.hand_in_id);
	end loop;
	return jsonb_build_object('asks', v_list);
end $$;

create function public.qorpera_by_itself_says(p_verdict_id uuid, p_part text, p_head_sha text, p_answer jsonb)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare v_verdict public.qorpera_by_itself_verdicts%rowtype;
begin
	if auth.role() is distinct from 'service_role' then raise exception 'Only the platform answers here' using errcode = '42501'; end if;
	if p_part is null or p_part not in ('facts', 'reader', 'trial') then raise exception 'The parts are facts, reader and trial' using errcode = '22023'; end if;
	if jsonb_typeof(p_answer) is distinct from 'object' or coalesce(p_answer ->> 'says', '') not in ('nothing_found', 'waits') or jsonb_typeof(p_answer -> 'why') is distinct from 'array'
		or (p_answer ->> 'says' = 'waits') is distinct from (jsonb_array_length(p_answer -> 'why') between 1 and 20)
		or exists (select 1 from jsonb_array_elements(p_answer -> 'why') as why(value) where jsonb_typeof(why.value) <> 'string' or why.value #>> '{}' !~ '^[a-z][a-z_]{1,39}$')
		or coalesce(char_length(btrim(p_answer ->> 'by')), 0) not between 1 and 160 or char_length(coalesce(p_answer ->> 'saw', '')) > 4000 then
		raise exception 'An answer says nothing_found, or waits with its reasons, and by whom' using errcode = '22023'; end if;
	select verdict.* into v_verdict from public.qorpera_by_itself_verdicts as verdict where verdict.id = p_verdict_id for update;
	if not found then raise exception 'There is no such verdict' using errcode = 'P0002'; end if;
	if v_verdict.head_sha is distinct from p_head_sha or v_verdict.decided_at is not null or v_verdict.parts ? p_part then return '{"taken":false}'; end if;
	update public.qorpera_by_itself_verdicts set parts = parts || jsonb_build_object(p_part, jsonb_strip_nulls(jsonb_build_object('says', p_answer ->> 'says', 'why', p_answer -> 'why', 'saw', nullif(btrim(p_answer ->> 'saw'), ''),
		'by', btrim(p_answer ->> 'by'), 'at', public.qorpera_thread_time(clock_timestamp())))) where id = p_verdict_id;
	perform public.qorpera_by_itself_decides(p_verdict_id);
	return '{"taken":true}';
end $$;

create function public.qorpera_by_itself_follows()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_hand_in public.qorpera_thread_hand_ins%rowtype;
	v_change public.qorpera_surface_changes%rowtype;
	v_verdict public.qorpera_by_itself_verdicts%rowtype;
	v_refused_by uuid;
begin
	select hand_in.* into v_hand_in from public.qorpera_thread_hand_ins as hand_in where hand_in.id = new.id;
	if not found or v_hand_in.change_id is null or not exists (select 1 from public.qorpera_by_itself_companies as company join public.qorpera_surfaces as surface on surface.profile_id = company.profile_id where surface.id = v_hand_in.surface_id) then return null; end if;
	select change.* into v_change from public.qorpera_surface_changes as change where change.id = v_hand_in.change_id;
	update public.qorpera_by_itself_verdicts set answer = 'another_version', answered_at = clock_timestamp() where hand_in_id = v_hand_in.id and head_sha <> v_hand_in.head_sha and (answer is null or answer = 'sent_back');
	select verdict.* into v_verdict from public.qorpera_by_itself_verdicts as verdict where verdict.change_id = v_change.id and verdict.head_sha = v_hand_in.head_sha for update;
	if not found then
		if v_hand_in.state = 'waiting' then
			insert into public.qorpera_by_itself_verdicts(profile_id, surface_id, hand_in_id, change_id, head_sha, parent_sha, title, real, known)
			values (v_change.profile_id, v_hand_in.surface_id, v_hand_in.id, v_change.id, v_hand_in.head_sha, v_change.parent_sha, v_hand_in.title, public.qorpera_by_itself_is_real(), public.qorpera_by_itself_known(v_hand_in));
		end if;
		return null;
	end if;
	if split_part(current_setting('qorpera.said_no', true), ' ', 1) = v_hand_in.session_id::text then v_refused_by := split_part(current_setting('qorpera.said_no', true), ' ', 2)::uuid; end if;
	if v_hand_in.state in ('landing', 'landed', 'live') and v_change.approved_by_user_id is not null and v_verdict.answer is distinct from 'yes' then
		update public.qorpera_by_itself_verdicts set answer = 'yes', answered_at = coalesce(v_hand_in.yes_at, clock_timestamp()), answered_by = v_change.approved_by_user_id, answer_kind = null, answer_words = null where id = v_verdict.id;
	elsif v_hand_in.state = 'dropped' and v_refused_by is not null and v_verdict.answer is distinct from 'no' then
		update public.qorpera_by_itself_verdicts set answer = 'no', answered_at = clock_timestamp(), answered_by = v_refused_by, answer_kind = v_change.discard_category, answer_words = left(nullif(btrim(v_change.discard_reason), ''), 2000) where id = v_verdict.id;
	elsif v_hand_in.state = 'dropped' and v_refused_by is null and (v_verdict.answer is null or v_verdict.answer = 'sent_back') then
		update public.qorpera_by_itself_verdicts set answer = 'ended', answered_at = clock_timestamp() where id = v_verdict.id;
	elsif v_hand_in.state = 'sent_back' and v_verdict.answer is null then
		update public.qorpera_by_itself_verdicts set answer = 'sent_back', answered_at = clock_timestamp(), answer_words = left(v_hand_in.last_word, 2000),
			answered_by = (select message.author_user_id from public.qorpera_surface_session_messages as message where message.session_id = v_hand_in.session_id and message.author_kind = 'member' and message.created_at > v_verdict.created_at order by message.created_at desc limit 1) where id = v_verdict.id;
	elsif v_hand_in.state = 'waiting' and v_verdict.answer in ('sent_back', 'ended') then
		update public.qorpera_by_itself_verdicts set answer = null, answered_at = null, answered_by = null, answer_words = null where id = v_verdict.id;
	end if;
	update public.qorpera_by_itself_verdicts set live_at = coalesce(live_at, v_change.published_at), taken_back_at = case when v_hand_in.state = 'undone' then coalesce(taken_back_at, clock_timestamp()) end
	where id = v_verdict.id and (live_at is null and v_change.published_at is not null or (taken_back_at is null) = (v_hand_in.state = 'undone'));
	if v_hand_in.state = 'undone' and v_verdict.went_at is not null and v_verdict.taken_back_at is null then
		update public.qorpera_by_itself_things set on_since = null, on_by = null, off_since = clock_timestamp(), off_by = null, off_why = 'taken_back' where surface_id = v_hand_in.surface_id and on_since is not null;
	end if;
	return null;
exception when others then
	-- WHY: this only watches, and what watches may not stop the work it watches.
	raise warning 'What could go live by itself was not noted for hand-in %: % (%)', new.id, sqlerrm, sqlstate;
	return null;
end $$;
create constraint trigger qorpera_by_itself_follows after insert or update of state, head_sha on public.qorpera_thread_hand_ins deferrable initially deferred
	for each row execute function public.qorpera_by_itself_follows();

create function public.qorpera_by_itself_may(p_change public.qorpera_surface_changes)
returns boolean language sql stable security definer set search_path = '' as $$
	select public.qorpera_by_itself_is_real() and p_change.approved_by_user_id is null and exists (select 1 from public.qorpera_by_itself_verdicts as verdict
		join public.qorpera_thread_hand_ins as hand_in on hand_in.id = verdict.hand_in_id
		where verdict.id || ' ' || pg_catalog.pg_current_xact_id() = current_setting('qorpera.by_itself', true) and verdict.change_id = p_change.id and verdict.head_sha = p_change.head_sha
			and verdict.real and verdict.goes and verdict.went_at is null and verdict.answer is null and verdict.decided_at > clock_timestamp() - interval '15 minutes'
			and public.qorpera_by_itself_known(hand_in) = '{}' and public.qorpera_by_itself_holds(verdict, clock_timestamp()) = '{}')
$$;
comment on function public.qorpera_by_itself_may(public.qorpera_surface_changes) is
	'20261001559000: the one exception to a person''s yes for what a thread handed in: a fresh verdict for exactly this commit, asked for by name in this transaction, with everything looked at again at this moment.';

create function public.qorpera_by_itself_opens(p_verdict_id uuid)
returns void language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
begin
	perform 1 from public.qorpera_by_itself_companies as company
	where company.profile_id = (select verdict.profile_id from public.qorpera_by_itself_verdicts as verdict where verdict.id = p_verdict_id) for no key update;
	if not found then raise exception 'There is no such verdict' using errcode = 'P0002'; end if;
	perform set_config('qorpera.by_itself', p_verdict_id || ' ' || pg_catalog.pg_current_xact_id(), true);
end $$;
comment on function public.qorpera_by_itself_opens(uuid) is
	'20261001559000: the only way to ask at the door. It holds the company until the transaction ends, so that two pieces, or a piece and somebody switching off, never pass at the same moment without seeing each other. The change itself is then landed in a statement of its own.';

create function public.qorpera_name_by_itself_company(p_profile_id uuid, p_named_by text)
returns void language plpgsql security definer set search_path = '' as $$
begin
	if p_named_by is null then delete from public.qorpera_by_itself_companies where profile_id = p_profile_id; return; end if;
	if not public.qorpera_threads_on(p_profile_id) then raise exception 'This company has no threads' using errcode = '55000'; end if;
	insert into public.qorpera_by_itself_companies(profile_id, named_by) values (p_profile_id, btrim(p_named_by)) on conflict (profile_id) do nothing;
end $$;

create function public.qorpera_read_by_itself(p_profile_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
	perform public.qorpera_assert_surface_member(p_profile_id, false);
	return jsonb_build_object('schema', 'qorpera.by-itself/v1', 'offered', exists (select 1 from public.qorpera_by_itself_companies as company where company.profile_id = p_profile_id), 'real', public.qorpera_by_itself_is_real(),
		'mayTurnOn', public.qorpera_member_role(p_profile_id) = 'owner',
		'company', (select jsonb_build_object('on', company.on_since is not null, 'offWhy', company.off_why, 'since', public.qorpera_thread_time(coalesce(company.on_since, company.off_since))) from public.qorpera_by_itself_companies as company where company.profile_id = p_profile_id),
		'things', (select coalesce(jsonb_agg(jsonb_build_object('surfaceId', thing.surface_id, 'on', thing.on_since is not null, 'offWhy', thing.off_why, 'since', public.qorpera_thread_time(coalesce(thing.on_since, thing.off_since))) order by thing.surface_id), '[]')
			from public.qorpera_by_itself_things as thing where thing.profile_id = p_profile_id));
end $$;

create function public.qorpera_set_by_itself(p_profile_id uuid, p_on boolean, p_surface_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_user uuid;
begin
	if auth.role() is distinct from 'authenticated' or auth.uid() is null then raise exception 'Membership required' using errcode = '42501'; end if;
	v_user := public.qorpera_assert_surface_member(p_profile_id, true);
	if p_on is null then raise exception 'It is on or off' using errcode = '22023'; end if;
	if p_on and public.qorpera_member_role(p_profile_id) is distinct from 'owner' then raise exception 'Only an owner can switch this on' using errcode = '42501'; end if;
	perform 1 from public.qorpera_by_itself_companies as company where company.profile_id = p_profile_id for update;
	if not found then raise exception 'This is not offered to the company' using errcode = '55000'; end if;
	if p_surface_id is null then
		update public.qorpera_by_itself_companies set on_since = case when p_on then coalesce(on_since, clock_timestamp()) end, on_by = case when p_on then v_user end,
			off_since = case when not p_on then clock_timestamp() end, off_by = case when not p_on then v_user end, off_why = case when not p_on then 'member' end where profile_id = p_profile_id;
	else
		if not exists (select 1 from public.qorpera_surfaces as surface where surface.id = p_surface_id and surface.profile_id = p_profile_id) then raise exception 'There is no such app in the company' using errcode = 'P0002'; end if;
		insert into public.qorpera_by_itself_things(surface_id, profile_id) values (p_surface_id, p_profile_id) on conflict (surface_id) do nothing;
		update public.qorpera_by_itself_things set on_since = case when p_on then coalesce(on_since, clock_timestamp()) end, on_by = case when p_on then v_user end,
			off_since = case when not p_on then clock_timestamp() end, off_by = case when not p_on then v_user end, off_why = case when not p_on then 'member' end where surface_id = p_surface_id;
	end if;
	return public.qorpera_read_by_itself(p_profile_id);
end $$;

create function public.qorpera_by_itself_compared(p_profile_id uuid)
returns table (reading text, title text, head_sha text, judged_at timestamptz, goes boolean, against jsonb, held text[], answer text, answer_kind text, answer_words text, minutes_to_answer integer, live_at timestamptz, taken_back_at timestamptz)
language sql stable security definer set search_path = '' as $$
	select case when verdict.answer = 'ended' then 'no_answer_to_this_version' when verdict.goes is null then case when verdict.answer is null then 'open' else 'answered_before_judged' end
			when verdict.answer is null or verdict.answer in ('sent_back', 'another_version') then 'no_answer_to_this_version'
			when verdict.goes and (verdict.answer = 'no' or verdict.taken_back_at is not null) then 'too_open'
			when verdict.goes then 'same' when verdict.answer = 'yes' and verdict.taken_back_at is null then 'too_strict' else 'right_to_wait' end,
		verdict.title, verdict.head_sha, verdict.decided_at, verdict.goes,
		jsonb_strip_nulls(jsonb_build_object('known', case when verdict.known <> '{}' then to_jsonb(verdict.known) end)) || coalesce((select jsonb_object_agg(part.key, part.value -> 'why') from jsonb_each(verdict.parts) as part where part.value ->> 'says' = 'waits'), '{}'),
		verdict.held, verdict.answer, verdict.answer_kind, verdict.answer_words, (extract(epoch from verdict.answered_at - verdict.created_at) / 60)::integer, verdict.live_at, verdict.taken_back_at
	from public.qorpera_by_itself_verdicts as verdict where verdict.profile_id = p_profile_id order by verdict.created_at, verdict.id
$$;
comment on function public.qorpera_by_itself_compared(uuid) is
	'20261001559000: what would have gone live by itself beside what the person said. too_open is the one that counts: it would have gone, and a person refused it or took it back. A piece that ended without anybody refusing it counts for nothing.';

do $do$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_surface_guard_track_approval()', 'not public.qorpera_yes_was_shown(new) then', 'not public.qorpera_yes_was_shown(new) and not public.qorpera_by_itself_may(new) then'],
		array['public.qorpera_thread_turn(jsonb)', E'\tv_words := public.qorpera_thread_words_after(v_thread.id, v_heard);\n', E'\tv_words := public.qorpera_thread_words_after(v_thread.id, v_heard);\n'
			|| E'\tif exists (select 1 from jsonb_array_elements(public.qorpera_threads_letters(v_thread.profile_id, 8)) as letter(value) where letter.value ->> ''from'' is not null or letter.value ->> ''subject'' is not null) then\n'
			|| E'\t\tperform public.qorpera_thread_marks(v_thread.id, ''letters'');\n\tend if;\n'],
		array['public.qorpera_discard_surface_session(uuid,text,text)', E' into v_discarded_ids from discarded;\n', E' into v_discarded_ids from discarded;\n\tperform set_config(''qorpera.said_no'', p_session_id || '' '' || auth.uid(), true);\n'],
		array['public.qorpera_discard_surface_change(uuid,text,text)', E'\tget diagnostics v_discarded_count = row_count;\n', E'\tget diagnostics v_discarded_count = row_count;\n\tperform set_config(''qorpera.said_no'', v_lookup.session_id || '' '' || v_user_id, true);\n']];
	v_definition text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		if (char_length(v_definition) - char_length(replace(v_definition, v_patches[v_i][2], ''))) / char_length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001559000 does not know % any more', v_patches[v_i][1]; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $do$;

revoke all on function public.qorpera_by_itself_is_real(), public.qorpera_network_list_held(uuid), public.qorpera_thread_marks(uuid, text), public.qorpera_thread_heard(jsonb, text), public.qorpera_threads_heard_outside(uuid),
	public.qorpera_by_itself_known(public.qorpera_thread_hand_ins), public.qorpera_by_itself_out(public.qorpera_by_itself_verdicts), public.qorpera_by_itself_holds(public.qorpera_by_itself_verdicts, timestamptz), public.qorpera_by_itself_decides(uuid),
	public.qorpera_by_itself_to_ask(text, integer), public.qorpera_by_itself_says(uuid, text, text, jsonb), public.qorpera_by_itself_follows(), public.qorpera_by_itself_opens(uuid), public.qorpera_by_itself_may(public.qorpera_surface_changes),
	public.qorpera_name_by_itself_company(uuid, text), public.qorpera_read_by_itself(uuid), public.qorpera_set_by_itself(uuid, boolean, uuid), public.qorpera_by_itself_compared(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;
grant execute on function public.qorpera_thread_heard(jsonb, text), public.qorpera_by_itself_to_ask(text, integer), public.qorpera_by_itself_says(uuid, text, text, jsonb) to service_role;
grant execute on function public.qorpera_read_by_itself(uuid), public.qorpera_set_by_itself(uuid, boolean, uuid) to authenticated;
