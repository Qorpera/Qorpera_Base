set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_threads') is not null then
		raise exception '20261001524000_agent_threads is already applied'; end if;
	if to_regprocedure('public.qorpera_to_prove_verdict_first(public.qorpera_surface_sessions,text)') is null
		or to_regprocedure('public.qorpera_filled_plans(uuid,timestamptz,uuid)') is null or to_regprocedure('public.qorpera_company_work_now(uuid,uuid,timestamptz)') is null then
		raise exception '20261001524000 needs 20261001515000, 20261001523000 and 20261001523500'; end if;
end $$;

create table public.qorpera_threads (
	id uuid primary key default extensions.gen_random_uuid(),
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	number integer not null check (number >= 1),
	client_id uuid,
	payer_user_id uuid not null,
	started_by text not null check (char_length(started_by) between 1 and 160),
	name text not null check (char_length(btrim(name)) between 1 and 60),
	goal text not null check (char_length(btrim(goal)) between 1 and 300),
	sign text check (char_length(btrim(sign)) between 1 and 200),
	state text not null default 'at_work' check (state in ('at_work', 'paused', 'back', 'ended')),
	why text check (char_length(why) between 1 and 400),
	carries text not null default 'piece' check (carries in ('piece', 'always')),
	worker_id uuid unique references public.qorpera_runtime_workers(id) on delete set null,
	conversation_id text check (char_length(conversation_id) between 1 and 200),
	conversation_login uuid,
	last_seq bigint not null default 0,
	heard_to bigint not null default 0,
	doing text check (char_length(doing) between 1 and 240),
	due text check (due in ('place', 'words', 'answer', 'sent_back', 'cut_off')),
	due_at timestamptz,
	due_binding uuid,
	due_by_person boolean not null default false,
	empty smallint not null default 0 check (empty >= 0),
	waited smallint not null default 0 check (waited >= 0),
	failed smallint not null default 0 check (failed >= 0),
	not_begun smallint not null default 0 check (not_begun >= 0),
	not_begun_since timestamptz,
	not_begun_login text,
	fault_told_at timestamptz,
	stopped_by text check (char_length(stopped_by) between 1 and 160),
	stood_still boolean not null default false,
	trouble text check (char_length(trouble) between 1 and 300),
	trouble_at timestamptz,
	rests_until timestamptz,
	created_at timestamptz not null default clock_timestamp(),
	changed_at timestamptz not null default clock_timestamp(),
	unique (profile_id, number),
	unique (profile_id, client_id),
	check (state in ('at_work', 'paused') or why is not null),
	check (num_nulls(due, due_at, due_binding) in (0, 3))
);
create index qorpera_threads_due on public.qorpera_threads(due_at) where due is not null;

alter table public.qorpera_surface_sessions add column thread_id uuid,
	add constraint qorpera_surface_sessions_thread_id_fkey foreign key (thread_id) references public.qorpera_threads(id) on delete set null not valid,
	add constraint qorpera_surface_sessions_thread_check check (thread_id is null or worker_id is null and not is_internal) not valid,
	drop constraint qorpera_surface_sessions_origin_kind_check,
	add constraint qorpera_surface_sessions_origin_kind_check check (origin_kind in ('member', 'cofounder', 'automation', 'point_to_change', 'cross_surface', 'thread')) not valid;

create table public.qorpera_thread_rounds (
	id bigint generated always as identity primary key,
	thread_id uuid not null references public.qorpera_threads(id) on delete cascade,
	number integer not null check (number >= 1),
	worker_id uuid not null,
	turn integer not null,
	reason text not null check (reason in ('place', 'words', 'answer', 'sent_back', 'cut_off')),
	by_person boolean not null default false,
	resumes text,
	resumes_from integer,
	asked_at timestamptz,
	started_at timestamptz not null,
	leaves jsonb,
	ended_at timestamptz,
	showed text[] not null default '{}',
	seen text check (char_length(seen) <= 240),
	left_off text check (char_length(left_off) between 1 and 600),
	called text check (called in ('wrong', 'reached', 'stuck')),
	called_why text check (char_length(called_why) between 1 and 400),
	stopped boolean not null default false,
	began boolean not null default true,
	ended_as text check (ended_as in ('moved', 'nothing', 'found', 'passed_on', 'stopped', 'failed')),
	counted boolean not null default true,
	moved text[] not null default '{}',
	unique (thread_id, number),
	foreign key (worker_id, turn) references public.qorpera_coding_session_turns(worker_id, sequence) on delete cascade,
	check ((ended_at is null) = (ended_as is null)),
	check (resumes is not null or resumes_from is null)
);
create unique index qorpera_thread_rounds_one_open on public.qorpera_thread_rounds(thread_id) where ended_at is null;
create index qorpera_thread_rounds_turn on public.qorpera_thread_rounds(worker_id, turn);

create table public.qorpera_thread_things (
	thread_id uuid not null references public.qorpera_threads(id) on delete cascade,
	surface_id uuid not null references public.qorpera_surfaces(id) on delete cascade,
	path text check (char_length(path) between 1 and 600),
	unavailable text check (char_length(unavailable) between 1 and 600),
	still_holds text check (char_length(still_holds) between 1 and 600),
	main_sha text check (main_sha ~ '^[0-9a-f]{40}$'),
	head_sha text check (head_sha ~ '^[0-9a-f]{40}$'),
	behind_main integer not null default 0 check (behind_main >= 0),
	checked_at timestamptz not null default clock_timestamp(),
	primary key (thread_id, surface_id),
	check ((path is null) <> (unavailable is null))
);
create index qorpera_thread_things_surface on public.qorpera_thread_things(surface_id);

create table public.qorpera_thread_hand_ins (
	id uuid primary key default extensions.gen_random_uuid(),
	thread_id uuid not null references public.qorpera_threads(id) on delete cascade,
	surface_id uuid not null references public.qorpera_surfaces(id) on delete cascade,
	repository text not null,
	round integer not null,
	state text not null default 'asked' check (state in ('asked', 'refused', 'unchanged', 'trying', 'sent_back', 'waiting', 'landing',
		'landed', 'live', 'undone', 'dropped')),
	head_sha text not null check (head_sha ~ '^[0-9a-f]{40}$'),
	title text not null check (char_length(btrim(title)) between 1 and 160),
	summary text not null check (char_length(btrim(summary)) between 1 and 2000),
	says text not null check (char_length(btrim(says)) between 1 and 160),
	shown_when text not null check (char_length(btrim(shown_when)) between 1 and 200),
	session_id uuid unique references public.qorpera_surface_sessions(id) on delete set null,
	change_id uuid references public.qorpera_surface_changes(id) on delete set null,
	held jsonb not null default '[]' check (jsonb_typeof(held) = 'array' and jsonb_array_length(held) <= 20),
	back text[] not null default '{}',
	last_word text check (char_length(last_word) between 1 and 2000),
	told_at timestamptz not null default clock_timestamp(),
	asked_at timestamptz not null default clock_timestamp(),
	changed_at timestamptz not null default clock_timestamp()
);
create unique index qorpera_thread_hand_ins_one_unlanded on public.qorpera_thread_hand_ins(thread_id, repository)
	where state in ('asked', 'refused', 'trying', 'sent_back', 'waiting', 'landing');
create index qorpera_thread_hand_ins_thread on public.qorpera_thread_hand_ins(thread_id, asked_at);
create index qorpera_thread_hand_ins_surface on public.qorpera_thread_hand_ins(surface_id);
create index qorpera_thread_hand_ins_change on public.qorpera_thread_hand_ins(change_id) where change_id is not null;

create table public.qorpera_thread_entries (
	thread_id uuid not null references public.qorpera_threads(id) on delete cascade,
	seq bigint not null check (seq >= 1),
	at timestamptz not null default clock_timestamp(),
	round integer,
	kind text not null check (kind in ('said', 'asked', 'told', 'found_false', 'handed_in', 'refused', 'unchanged', 'sent_back', 'passed', 'moved', 'not_landed', 'landed', 'live',
		'undone', 'dropped', 'round_ended', 'goal_changed')),
	from_kind text not null check (from_kind in ('member', 'thread', 'agent', 'platform')),
	from_user_id uuid,
	from_thread_id uuid references public.qorpera_threads(id) on delete set null,
	from_name text not null check (char_length(from_name) between 1 and 160),
	says text not null check (char_length(says) between 1 and 16000),
	word boolean not null default false,
	wakes boolean not null default false,
	hand_in_id uuid references public.qorpera_thread_hand_ins(id) on delete set null,
	finding_id uuid references public.qorpera_to_prove_findings(id) on delete set null,
	ask_id uuid unique,
	options jsonb check (options is null or jsonb_typeof(options) = 'array'),
	answers uuid,
	about jsonb check (about is null or jsonb_typeof(about) = 'object'),
	primary key (thread_id, seq),
	check ((kind = 'asked') = (ask_id is not null)),
	check (not wakes or word)
);
create index qorpera_thread_entries_answers on public.qorpera_thread_entries(answers) where answers is not null;
create index qorpera_thread_entries_hand_in on public.qorpera_thread_entries(hand_in_id) where hand_in_id is not null;
create index qorpera_thread_entries_finding on public.qorpera_thread_entries(finding_id) where finding_id is not null;
create index qorpera_thread_entries_from on public.qorpera_thread_entries(from_thread_id) where from_thread_id is not null;

create table public.qorpera_thread_answers (
	thread_id uuid not null references public.qorpera_threads(id) on delete cascade,
	asked text not null check (char_length(asked) between 1 and 260),
	answer jsonb not null,
	at timestamptz not null default clock_timestamp(),
	primary key (thread_id, asked)
);

-- WHY: a table of its own, so that no row of a thread carries the key into an answer, a message or a log; only the turn itself is told it.
create table public.qorpera_thread_memory_keys (
	thread_id uuid primary key references public.qorpera_threads(id) on delete cascade,
	memory_key text not null default encode(extensions.gen_random_bytes(32), 'hex') check (memory_key ~ '^[0-9a-f]{64}$')
);

alter table public.qorpera_threads enable row level security;
alter table public.qorpera_thread_memory_keys enable row level security;
alter table public.qorpera_thread_rounds enable row level security;
alter table public.qorpera_thread_things enable row level security;
alter table public.qorpera_thread_hand_ins enable row level security;
alter table public.qorpera_thread_entries enable row level security;
alter table public.qorpera_thread_answers enable row level security;
revoke all on public.qorpera_threads, public.qorpera_thread_rounds, public.qorpera_thread_things, public.qorpera_thread_hand_ins,
	public.qorpera_thread_entries, public.qorpera_thread_answers, public.qorpera_thread_memory_keys from public, anon, authenticated, service_role, qorpera_secret_broker;

create index qorpera_surface_sessions_thread on public.qorpera_surface_sessions(thread_id) where thread_id is not null;
alter table public.qorpera_fill_places_companies add column threads_from timestamptz,
	add column threads_ahead smallint not null default 5 check (threads_ahead between 1 and 19),
	add constraint qorpera_fill_places_companies_threads_check check (threads_from is null or sentences_by is not distinct from 'session');

create function public.qorpera_threads_on(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_fill_places_companies as company
		where company.profile_id = p_profile_id and company.threads_from is not null)
$$;

-- WHY: every step takes its locks in one order, or two of them wait for each other: the session of a hand-in, the company's row, its surface, threads by id, and under its
-- thread whatever belongs to it (hand-ins, rounds, words, answers). Who holds a thread waits for nothing else any more.
create function public.qorpera_thread_held(p_thread_id uuid)
returns public.qorpera_threads language sql security definer set search_path = '' as $$
	select thread from public.qorpera_threads as thread where thread.id = p_thread_id for no key update
$$;

-- WHY: one key for the company first, so that two steps that need different sets of its threads follow each other and can never hold half a set each.
create function public.qorpera_threads_held(p_profile_id uuid, p_also uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
	perform pg_advisory_xact_lock(hashtextextended('qorpera.threads:' || p_profile_id::text, 0));
	perform 1 from public.qorpera_threads as thread where thread.profile_id = p_profile_id and (thread.state <> 'ended' or thread.id = p_also
		or exists (select 1 from public.qorpera_thread_hand_ins as hand_in where hand_in.thread_id = thread.id and hand_in.state in ('waiting', 'landing')))
	order by thread.id for no key update;
end $$;

create function public.qorpera_thread_held_with_work(p_thread_id uuid, p_surface_id uuid default null, p_writes boolean default false)
returns public.qorpera_threads language plpgsql security definer set search_path = '' as $$
declare
	v_open constant text[] := array['asked', 'refused', 'trying', 'sent_back', 'waiting', 'landing'];
	v_thread public.qorpera_threads%rowtype;
	v_sessions uuid[];
begin
	loop
		begin
			v_sessions := array(select hand_in.session_id from public.qorpera_thread_hand_ins as hand_in
				where hand_in.thread_id = p_thread_id and hand_in.state = any (v_open) and hand_in.session_id is not null order by hand_in.session_id);
			perform 1 from public.qorpera_surface_sessions as session where session.id = any (v_sessions) order by session.id for update;
			if p_writes then
				perform 1 from public.qorpera_fill_places_companies as company where company.profile_id = (select thread.profile_id from public.qorpera_threads as thread where thread.id = p_thread_id) for no key update;
				perform 1 from public.qorpera_surfaces as surface where surface.id = p_surface_id or surface.id in (select session.surface_id from public.qorpera_surface_sessions as session
					where session.id = any (v_sessions)) order by surface.id for update;
			else
				perform 1 from public.qorpera_surfaces as surface where surface.id = p_surface_id or surface.id in (select session.surface_id from public.qorpera_surface_sessions as session
					where session.id = any (v_sessions)) order by surface.id for key share;
			end if;
			-- WHY: what moves an envelope speaks to other threads at its commit, so all of them are taken here, in order, and not one now and the rest then.
			perform public.qorpera_threads_held((select thread.profile_id from public.qorpera_threads as thread where thread.id = p_thread_id), p_thread_id);
			select thread.* into v_thread from public.qorpera_threads as thread where thread.id = p_thread_id;
			if v_sessions = array(select hand_in.session_id from public.qorpera_thread_hand_ins as hand_in
				where hand_in.thread_id = p_thread_id and hand_in.state = any (v_open) and hand_in.session_id is not null order by hand_in.session_id) then return v_thread; end if;
			-- WHY: another hand-in came in meanwhile; what was locked is let go by leaving this block, and taken again in order.
			raise exception 'Once more' using errcode = 'QT001';
		exception when sqlstate 'QT001' then null;
		end;
	end loop;
end $$;

create function public.qorpera_thread_adds(p_thread_id uuid, p_entry jsonb)
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_entry public.qorpera_thread_entries%rowtype := jsonb_populate_record(null::public.qorpera_thread_entries, p_entry);
begin
	update public.qorpera_threads set last_seq = last_seq + 1 where id = p_thread_id returning last_seq into v_entry.seq;
	if not found then return null; end if;
	insert into public.qorpera_thread_entries(thread_id, seq, at, round, kind, from_kind, from_user_id, from_thread_id, from_name, says, word, wakes,
		hand_in_id, finding_id, ask_id, options, answers, about)
	values (p_thread_id, v_entry.seq, clock_timestamp(), case when v_entry.from_kind <> 'member' then (select round.number
			from public.qorpera_thread_rounds as round where round.thread_id = p_thread_id and round.ended_at is null) end,
		v_entry.kind, v_entry.from_kind, v_entry.from_user_id, v_entry.from_thread_id, v_entry.from_name, left(v_entry.says, 16000), coalesce(v_entry.word, false),
		coalesce(v_entry.wakes, false), v_entry.hand_in_id, v_entry.finding_id, v_entry.ask_id, v_entry.options, v_entry.answers, v_entry.about);
	return v_entry.seq;
end $$;

create function public.qorpera_thread_platform_notes(p_thread_id uuid, p_kind text, p_says text, p_hand_in_id uuid, p_word boolean, p_wakes boolean, p_title text default null, p_saw text default null)
returns bigint language sql security definer set search_path = '' as $$
	select public.qorpera_thread_adds(p_thread_id, jsonb_build_object('kind', p_kind, 'from_kind', 'platform', 'from_name', 'Qorpera',
		'says', p_says, 'hand_in_id', p_hand_in_id, 'word', p_word, 'wakes', p_wakes,
		'about', case when p_title is not null then jsonb_build_object('title', p_title, 'saw', left(coalesce(btrim(p_saw), ''), 2000)) end))
$$;

create function public.qorpera_thread_platform_says(p_thread_id uuid, p_kind text, p_says text, p_hand_in_id uuid, p_word boolean, p_wakes boolean, p_title text default null, p_saw text default null)
returns bigint language plpgsql security definer set search_path = '' as $$
begin
	perform public.qorpera_threads_held((select thread.profile_id from public.qorpera_threads as thread where thread.id = p_thread_id), p_thread_id);
	return public.qorpera_thread_platform_notes(p_thread_id, p_kind, p_says, p_hand_in_id, p_word, p_wakes, p_title, p_saw);
end $$;

create function public.qorpera_thread_speaks(p_thread public.qorpera_threads, p_entry jsonb)
returns bigint language sql security definer set search_path = '' as $$
	select public.qorpera_thread_adds(p_thread.id, jsonb_build_object('from_kind', 'thread', 'from_thread_id', p_thread.id, 'from_name', p_thread.name) || p_entry)
$$;

create function public.qorpera_thread_time(p_at timestamptz)
returns text language sql immutable set search_path = '' as $$
	select to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

create function public.qorpera_thread_speaker(p_entry public.qorpera_thread_entries)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('kind', p_entry.from_kind, 'name', p_entry.from_name,
		'number', (select thread.number from public.qorpera_threads as thread where thread.id = p_entry.from_thread_id))
$$;

create function public.qorpera_thread_word(p_entry public.qorpera_thread_entries)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('seq', p_entry.seq, 'at', public.qorpera_thread_time(p_entry.at), 'from', public.qorpera_thread_speaker(p_entry),
		'says', p_entry.says, 'answers', p_entry.answers, 'handInId', p_entry.hand_in_id)
$$;

create function public.qorpera_thread_words_after(p_thread_id uuid, p_seq bigint)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(public.qorpera_thread_word(entry) order by entry.seq), '[]')
	from public.qorpera_thread_entries as entry where entry.thread_id = p_thread_id and entry.seq > p_seq and entry.word
$$;

create function public.qorpera_thread_refuses(p_refused text, p_says text)
returns jsonb language sql immutable set search_path = '' as $$
	select jsonb_build_object('refused', p_refused, 'says', p_says)
$$;

create function public.qorpera_thread_text(p_value jsonb, p_key text, p_chars integer, p_needed boolean default true)
returns text language plpgsql immutable set search_path = '' as $$
declare v_text constant text := case when jsonb_typeof(p_value -> p_key) = 'string' then nullif(btrim(p_value ->> p_key), '') end;
begin
	if v_text is null and (p_needed or coalesce(jsonb_typeof(p_value -> p_key), 'null') not in ('null', 'string')) or char_length(v_text) > p_chars then
		raise exception '% is text of 1 to % characters', p_key, p_chars using errcode = '22023'; end if;
	return v_text;
end $$;

create function public.qorpera_thread_of_turn(p_binding jsonb)
returns public.qorpera_threads language plpgsql security definer set search_path = '' as $$
declare v_thread public.qorpera_threads%rowtype;
begin
	select thread.* into v_thread from public.qorpera_threads as thread
	where thread.worker_id = (public.qorpera_authorize_coding_turn(p_binding) #>> '{coding,workerId}')::uuid;
	if not found then raise exception 'This turn is no round of a thread' using errcode = '42501'; end if;
	return v_thread;
end $$;

create function public.qorpera_thread_answered(p_thread_id uuid, p_call text, p_key text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
	if char_length(coalesce(p_key, '')) not between 1 and 200 then raise exception 'A key is text of 1 to 200 characters' using errcode = '22023'; end if;
	return (select known.answer from public.qorpera_thread_answers as known where known.thread_id = p_thread_id and known.asked = p_call || ':' || p_key);
end $$;

create function public.qorpera_thread_answers_with(p_thread_id uuid, p_call text, p_key text, p_answer jsonb)
returns jsonb language sql security definer set search_path = '' as $$
	insert into public.qorpera_thread_answers(thread_id, asked, answer) values (p_thread_id, p_call || ':' || p_key, p_answer)
	on conflict (thread_id, asked) do nothing;
	select p_answer
$$;

create function public.qorpera_thread_words(p_binding jsonb, p_heard_to bigint)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare v_id constant uuid := (public.qorpera_thread_of_turn(p_binding)).id; v_thread public.qorpera_threads%rowtype;
begin
	update public.qorpera_threads set heard_to = least(p_heard_to, last_seq) where id = v_id and heard_to < least(p_heard_to, last_seq);
	select thread.* into v_thread from public.qorpera_threads as thread where thread.id = v_id;
	return jsonb_build_object('words', public.qorpera_thread_words_after(v_id, greatest(v_thread.heard_to, coalesce(p_heard_to, 0))),
		'stop', case when v_thread.state in ('paused', 'ended') then v_thread.state end);
end $$;

create function public.qorpera_thread_says(p_binding jsonb, p_lines jsonb)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_thread constant public.qorpera_threads := public.qorpera_thread_held((public.qorpera_thread_of_turn(p_binding)).id);
	v_line jsonb;
	v_doing text;
begin
	if jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) not between 1 and 100 then
		raise exception 'lines holds 1 to 100 lines' using errcode = '22023'; end if;
	for v_line in select line.value from jsonb_array_elements(p_lines) as line(value) loop
		if v_line ->> 'kind' = 'doing' then
			v_doing := left(public.qorpera_thread_text(v_line, 'says', 16000), 240);
		elsif v_line ->> 'kind' is distinct from 'said' then raise exception 'A line is said or doing' using errcode = '22023';
		elsif public.qorpera_thread_answered(v_thread.id, 'says', v_line ->> 'key') is null then
			perform public.qorpera_thread_speaks(v_thread, jsonb_build_object('kind', 'said', 'says', public.qorpera_thread_text(v_line, 'says', 16000)));
			perform public.qorpera_thread_answers_with(v_thread.id, 'says', v_line ->> 'key', 'true');
		end if;
	end loop;
	update public.qorpera_threads set doing = v_doing where id = v_thread.id and v_doing is not null and doing is distinct from v_doing;
	return jsonb_build_object('recorded', jsonb_array_length(p_lines));
end $$;

create function public.qorpera_thread_open_question(p_thread_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select question.ask_id from public.qorpera_thread_entries as question where question.thread_id = p_thread_id and question.ask_id is not null
		and not exists (select 1 from public.qorpera_thread_entries as answer where answer.answers = question.ask_id) order by question.seq desc limit 1
$$;

create function public.qorpera_thread_asks(p_binding jsonb, p_key text, p_question jsonb)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_thread constant public.qorpera_threads := public.qorpera_thread_held((public.qorpera_thread_of_turn(p_binding)).id);
	v_answer constant jsonb := public.qorpera_thread_answered(v_thread.id, 'asks', p_key);
	v_text constant text := public.qorpera_thread_text(p_question, 'text', 1000);
	v_options constant jsonb := case when coalesce(jsonb_typeof(p_question -> 'options'), 'null') = 'null' then '[]'::jsonb else p_question -> 'options' end;
	v_ask constant uuid := extensions.gen_random_uuid();
begin
	if v_answer is not null then return v_answer; end if;
	if jsonb_typeof(v_options) <> 'array' or jsonb_array_length(v_options) > 4 or exists (select 1 from jsonb_array_elements(v_options) as option(value)
		where jsonb_typeof(option.value) <> 'string' or char_length(btrim(option.value #>> '{}')) not between 1 and 40) then
		raise exception 'options holds at most four answers of 1 to 40 characters' using errcode = '22023'; end if;
	if public.qorpera_thread_open_question(v_thread.id) is not null then
		return public.qorpera_thread_refuses('one_question', 'Your last question has no answer yet. Go on with what does not depend on it, and ask the next one when it is answered.'); end if;
	perform public.qorpera_thread_speaks(v_thread, jsonb_build_object('kind', 'asked', 'says', v_text, 'ask_id', v_ask, 'options', v_options));
	return public.qorpera_thread_answers_with(v_thread.id, 'asks', p_key, jsonb_build_object('askId', v_ask));
end $$;

create function public.qorpera_thread_tells(p_binding jsonb, p_key text, p_number integer, p_says text)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_thread public.qorpera_threads%rowtype := public.qorpera_thread_of_turn(p_binding);
	v_answer jsonb;
	v_to public.qorpera_threads%rowtype;
	v_says constant text := public.qorpera_thread_text(jsonb_build_object('says', p_says), 'says', 2000);
begin
	perform 1 from public.qorpera_threads as thread where thread.id = v_thread.id or thread.profile_id = v_thread.profile_id and thread.number = p_number order by thread.id for no key update;
	v_answer := public.qorpera_thread_answered(v_thread.id, 'tells', p_key);
	if v_answer is not null then return v_answer; end if;
	select thread.* into v_to from public.qorpera_threads as thread where thread.profile_id = v_thread.profile_id and thread.number = p_number;
	if not found or v_to.id = v_thread.id then
		return public.qorpera_thread_refuses('no_such_thread', 'Give the number of another thread: ' || coalesce((select string_agg(format('%s (%s)', other.number, other.name),
			', ' order by other.number) from public.qorpera_threads as other where other.profile_id = v_thread.profile_id and other.id <> v_thread.id
			and other.state <> 'ended'), 'there is none') || '.'); end if;
	if v_to.state = 'ended' then return public.qorpera_thread_refuses('ended', format('%s has ended and hears nothing any more.', v_to.name)); end if;
	if (select count(*) >= 10 from public.qorpera_thread_entries as told join public.qorpera_thread_rounds as round on round.thread_id = v_thread.id
			and round.ended_at is null where told.from_thread_id = v_thread.id and told.thread_id <> v_thread.id and told.at >= round.started_at) then
		return public.qorpera_thread_refuses('too_much', 'You have told others ten things in this round. That is enough: do your own work.'); end if;
	perform public.qorpera_thread_adds(v_to.id, jsonb_build_object('kind', 'told', 'from_kind', 'thread', 'from_thread_id', v_thread.id, 'from_name', v_thread.name,
		'says', v_says, 'word', true, 'wakes', v_to.payer_user_id = v_thread.payer_user_id));
	return public.qorpera_thread_answers_with(v_thread.id, 'tells', p_key, jsonb_build_object('told', v_to.name));
end $$;

create function public.qorpera_thread_repository(p_surface public.qorpera_surfaces)
returns jsonb language sql immutable set search_path = '' as $$
	select jsonb_build_object('host', 'qorpera',
		'owner', case when position('/' in coalesce(p_surface.repository_key, '')) > 0 then lower(btrim(split_part(p_surface.repository_key, '/', 1))) else 'surfaces' end,
		'name', case when position('/' in coalesce(p_surface.repository_key, '')) > 0 then lower(btrim(split_part(p_surface.repository_key, '/', 2)))
			else lower(p_surface.slug) end, 'baseBranch', 'main')
$$;

create function public.qorpera_thread_repository_name(p_surface public.qorpera_surfaces)
returns text language sql immutable set search_path = '' as $$
	select (repository.value ->> 'owner') || '/' || (repository.value ->> 'name') from public.qorpera_thread_repository(p_surface) as repository(value)
$$;

create function public.qorpera_thread_surfaces(p_thread public.qorpera_threads)
returns setof public.qorpera_surfaces language sql stable security definer set search_path = '' as $$
	select surface.* from public.qorpera_surfaces as surface
	where surface.profile_id = p_thread.profile_id and surface.status = 'active' and surface.source_kind = 'code_repo'
		and public.qorpera_coding_repository_valid(public.qorpera_thread_repository(surface))
		and not exists (select 1 from public.qorpera_coding_repository_grants as elsewhere join public.qorpera_company_cofounders as cofounder
			on cofounder.environment_id = elsewhere.environment_id where cofounder.profile_id = p_thread.profile_id
			and elsewhere.repository ->> 'host' = 'github.com'
			and lower(elsewhere.repository ->> 'owner') || '/' || lower(elsewhere.repository ->> 'name') = public.qorpera_thread_repository_name(surface))
	order by exists (select 1 from public.qorpera_thread_hand_ins as held where held.thread_id = p_thread.id and held.surface_id = surface.id
		and held.state in ('asked', 'refused', 'trying', 'sent_back', 'waiting', 'landing')) desc, surface.sort_order, surface.created_at, surface.id limit 8
$$;

create function public.qorpera_thread_settled(p_thread_id uuid, p_repository text)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_object('state', case settled.state when 'live' then 'landed' else settled.state end, 'headSha', settled.head_sha)
			|| case when settled.state in ('undone', 'dropped') and cardinality(settled.back) > 0 then (select jsonb_build_object(
				'parts', coalesce(jsonb_agg(part.value -> 'headSha' order by part.place) filter (where part.value ->> 'headSha' <> all (settled.back)), '[]'),
				'back', coalesce(jsonb_agg(part.value -> 'headSha' order by part.place) filter (where part.value ->> 'headSha' = any (settled.back)), '[]'))
				from jsonb_array_elements(settled.held) with ordinality as part(value, place)) else '{}' end
		order by settled.changed_at desc, settled.id), '[]')
	from (select hand_in.* from public.qorpera_thread_hand_ins as hand_in where hand_in.thread_id = p_thread_id and hand_in.repository = p_repository
		and hand_in.state in ('landed', 'live', 'undone', 'dropped') order by hand_in.changed_at desc, hand_in.id limit 20) as settled
$$;

create function public.qorpera_thread_repository_started(p_profile_id uuid, p_repository text)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_surfaces as surface where surface.profile_id = p_profile_id and surface.source_kind = 'code_repo'
			and public.qorpera_thread_repository_name(surface) = p_repository and (surface.live_head_sha is not null
				or exists (select 1 from public.qorpera_thread_things as thing where thing.surface_id = surface.id and thing.main_sha is not null)))
		or exists (select 1 from public.qorpera_coding_sessions as session where session.profile_id = p_profile_id and session.base_sha is not null
			and session.repository ->> 'host' = 'qorpera' and (session.repository ->> 'owner') || '/' || (session.repository ->> 'name') = p_repository)
$$;

create function public.qorpera_thread_claim(p_worker_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce((select jsonb_build_object('thread', jsonb_build_object('threadId', thread.id, 'number', thread.number, 'round', round.number,
			'things', (select coalesce(jsonb_agg(jsonb_build_object('surfaceId', surface.id, 'slug', surface.slug, 'title', left(surface.title, 160),
					'repository', public.qorpera_thread_repository(surface), 'subpath', nullif(btrim(surface.repository_subpath, '/ '), ''),
					'started', public.qorpera_thread_repository_started(thread.profile_id, public.qorpera_thread_repository_name(surface)),
					'recorded', exists (select 1 from public.qorpera_thread_hand_ins as held join public.qorpera_surface_changes as change on change.id = held.change_id
							and change.status in ('staged', 'conflicted', 'merging')
						where held.thread_id = thread.id and held.repository = public.qorpera_thread_repository_name(surface)),
					'settled', public.qorpera_thread_settled(thread.id, public.qorpera_thread_repository_name(surface)))
				order by surface.sort_order, surface.created_at, surface.id), '[]') from public.qorpera_thread_surfaces(thread) as surface)))
		from public.qorpera_threads as thread join public.qorpera_thread_rounds as round on round.thread_id = thread.id and round.ended_at is null
		where thread.worker_id = p_worker_id), '{}')
$$;

create function public.qorpera_thread_worker(p_worker_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_threads as thread where thread.worker_id = p_worker_id)
$$;

create function public.qorpera_thread_wake_by_person(p_wake_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce((select round.by_person from public.qorpera_coding_session_turns as turn join public.qorpera_thread_rounds as round
		on round.worker_id = turn.worker_id and round.turn = turn.sequence where turn.occurrence_id = p_wake_id), false)
$$;

create function public.qorpera_thread_wake(p_worker_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce((select jsonb_build_object('thread', jsonb_build_object('threadId', thread.id, 'number', thread.number, 'round', round.number))
		from public.qorpera_threads as thread join public.qorpera_thread_rounds as round on round.thread_id = thread.id and round.ended_at is null
		where thread.worker_id = p_worker_id), '{}')
$$;

create function public.qorpera_thread_checked_out(p_worker_id uuid, p_lease_token uuid, p_checkouts jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_session public.qorpera_coding_sessions%rowtype := public.qorpera_coding_leased_session(p_worker_id, p_lease_token);
	v_thread public.qorpera_threads%rowtype;
	v_item jsonb;
	v_failed boolean;
	v_recorded integer := 0;
begin
	select thread.* into v_thread from public.qorpera_threads as thread where thread.worker_id = v_session.worker_id;
	if not found then raise exception 'This worker belongs to no thread' using errcode = '42501'; end if;
	if jsonb_typeof(p_checkouts) is distinct from 'array' or jsonb_array_length(p_checkouts) > 20 then
		raise exception 'checkouts is a list' using errcode = '22023'; end if;
	for v_item in select item.value from jsonb_array_elements(p_checkouts) as item(value) order by item.value ->> 'surfaceId' loop
		if not exists (select 1 from public.qorpera_surfaces as surface where surface.id = (v_item ->> 'surfaceId')::uuid and surface.profile_id = v_thread.profile_id) then
			raise exception 'There is no such thing in this company' using errcode = '22023'; end if;
		v_failed := not v_item ? 'path';
		insert into public.qorpera_thread_things as thing(thread_id, surface_id, path, unavailable, still_holds, main_sha, head_sha, behind_main)
		values (v_thread.id, (v_item ->> 'surfaceId')::uuid, case when not v_failed then public.qorpera_thread_text(v_item, 'path', 600) end,
			case when v_failed then left(public.qorpera_thread_text(v_item, 'says', 16000), 600) end, left(nullif(btrim(v_item ->> 'stillHolds'), ''), 600),
			v_item ->> 'mainSha', v_item ->> 'headSha', coalesce((v_item ->> 'behindMain')::integer, 0))
		on conflict (thread_id, surface_id) do update set path = excluded.path, unavailable = excluded.unavailable, still_holds = excluded.still_holds,
			main_sha = coalesce(excluded.main_sha, thing.main_sha), head_sha = coalesce(excluded.head_sha, thing.head_sha), behind_main = excluded.behind_main,
			checked_at = clock_timestamp();
		insert into public.qorpera_thread_checkouts(thread_id, repository) select v_thread.id, public.qorpera_thread_repository_name(surface) from public.qorpera_surfaces as surface
		where surface.id = (v_item ->> 'surfaceId')::uuid and not v_failed on conflict do nothing;
		update public.qorpera_surfaces set live_head_sha = v_item ->> 'mainSha', updated_at = clock_timestamp()
		where id = (v_item ->> 'surfaceId')::uuid and live_head_sha is null and not v_failed;
		v_recorded := v_recorded + 1;
	end loop;
	return jsonb_build_object('recorded', v_recorded);
end $$;

create function public.qorpera_threads_insider(p_profile_id uuid, p_address text)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_profile_members as member join auth.users as account on account.id = member.user_id
		where member.profile_id = p_profile_id and lower(account.email) = lower(btrim(p_address)))
$$;

create function public.qorpera_threads_mailbox(p_mailbox public.qorpera_company_mailboxes)
returns text language sql stable security definer set search_path = '' as $$
	select public.qorpera_mailbox_address(p_mailbox.id, p_mailbox.local_part, (select settings.domain from public.qorpera_mail_settings as settings limit 1))
$$;

create function public.qorpera_threads_letters(p_profile_id uuid, p_newest integer)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_object('at', public.qorpera_thread_time(late.received_at), 'mailbox', late.mailbox, 'from', late.sender,
		'subject', late.subject) order by late.received_at desc), '[]')
	from (select letter.received_at, (select public.qorpera_threads_mailbox(mailbox) from public.qorpera_company_mailboxes as mailbox where mailbox.id = letter.mailbox_id) as mailbox, left(letter.from_address, 254) as sender,
			left(coalesce(nullif(btrim(regexp_replace(letter.subject, '[[:cntrl:][:space:]]+', ' ', 'g')), ''), 'No subject'), 200) as subject
		from public.qorpera_mail_received as letter where letter.profile_id = p_profile_id and letter.automated is not true
			and letter.received_at > clock_timestamp() - interval '14 days' and not public.qorpera_threads_insider(p_profile_id, letter.from_address)
		order by letter.received_at desc limit p_newest) as late
$$;

create function public.qorpera_thread_runs(p_thread public.qorpera_threads)
returns setof uuid language sql stable security definer set search_path = '' as $$
	select wake.run_id from public.qorpera_wake_occurrences as wake where wake.source_id = p_thread.worker_id and wake.source_kind = 'worker-dispatch' and wake.run_id is not null
$$;

create function public.qorpera_thread_letter_subject(p_arguments text)
returns text language plpgsql immutable set search_path = '' as $$
declare v_call constant jsonb := p_arguments::jsonb;
begin
	return coalesce(v_call #>> '{input,subject}', v_call ->> 'subject');
exception when invalid_text_representation then return null;
end $$;

-- WHY: a letter whose fate nobody knows is listed like one that went out, because that is the one that would be sent twice.
create function public.qorpera_thread_sent_letters(p_thread public.qorpera_threads, p_newest integer)
returns jsonb language sql stable security definer set search_path = '' as $$
	with run as (
		select ran.run_id from public.qorpera_thread_runs(p_thread) as ran(run_id)
	), letter as (
		select mail.created_at as at, mail.recipients_to || mail.recipients_cc as receivers, mail.subject from run join public.qorpera_company_mail_outbox as mail on mail.run_id = run.run_id
		where mail.status <> 'cancelled' or mail.attempt_count > 0
		union all
		select review.created_at, public.qorpera_mail_call_recipients(review.action ->> 'arguments'), public.qorpera_thread_letter_subject(review.action ->> 'arguments')
		from run join public.qorpera_action_reviews as review on review.run_id = run.run_id
		where review.tool_name = 'send_mail' and review.decision = 'ask' and review.answer is distinct from 'deny' and review.consumed_at is null
	)
	select coalesce(jsonb_agg(jsonb_build_object('at', public.qorpera_thread_time(late.at), 'to', to_jsonb(late.receivers),
		'subject', left(coalesce(nullif(btrim(regexp_replace(late.subject, '[[:cntrl:][:space:]]+', ' ', 'g')), ''), 'No subject'), 200)) order by late.at desc), '[]')
	from (select * from letter order by letter.at desc limit p_newest) as late
$$;

create function public.qorpera_thread_rounds_text(p_thread_id uuid, p_newest integer)
returns text language sql stable security definer set search_path = '' as $$
	select string_agg(format('- Round %s, %s%s%s%s', late.number,
			case when late.ended_at is null then 'at work now' when late.ended_as = 'stopped' then 'was stopped' when late.ended_as = 'moved' then 'moved: ' || array_to_string(late.moved, ', ')
				when late.ended_as = 'failed' then 'broke off' when late.ended_as = 'passed_on' then 'passed it on' else 'moved nothing' end,
			coalesce('. Showed: ' || nullif(array_to_string(late.showed, ' / '), ''), ''),
			coalesce('. A stranger: ' || nullif(btrim(late.seen), ''), ''),
			coalesce('. Left: ' || late.left_off, '')), E'\n' order by late.number desc)
	from (select round.* from public.qorpera_thread_rounds as round where round.thread_id = p_thread_id order by round.number desc limit p_newest) as late
$$;

create function public.qorpera_threads_company_text(p_profile_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select format('Letters from outside in the last 7 days: %s. Orders paid in the last 7 days: %s.',
		(select count(*) from public.qorpera_mail_received as letter where letter.profile_id = p_profile_id and letter.automated is not true
			and letter.received_at > clock_timestamp() - interval '7 days' and not public.qorpera_threads_insider(p_profile_id, letter.from_address)),
		(select count(*) from public.qorpera_orders as sale where sale.profile_id = p_profile_id and sale.live and sale.amount_minor > 0
			and sale.made_at > clock_timestamp() - interval '7 days'))
$$;

create function public.qorpera_thread_hears(p_thread_id uuid)
returns bigint language sql security definer set search_path = '' as $$
	update public.qorpera_threads as thread set heard_to = greatest(thread.heard_to, coalesce((select min(entry.seq) - 1 from public.qorpera_thread_entries as entry
		where entry.thread_id = thread.id and entry.word and entry.seq > thread.heard_to), thread.last_seq))
	where thread.id = p_thread_id returning thread.heard_to
$$;

-- WHY: a memory may be older than what was said, so what people said, what is still asked and what it told others stay in, however much it has said itself since.
create function public.qorpera_thread_lately(p_thread public.qorpera_threads, p_heard bigint, p_newest integer)
returns jsonb language sql stable security definer set search_path = '' as $$
	with own as (
		select entry.at, entry.seq, public.qorpera_thread_word(entry) as word, entry.ask_id = public.qorpera_thread_open_question(p_thread.id)
			or entry.from_kind = 'member' and row_number() over (partition by entry.from_kind = 'member' order by entry.seq desc) <= 5 as kept
		from public.qorpera_thread_entries as entry where entry.thread_id = p_thread.id and entry.seq <= p_heard
			and (entry.kind in ('said', 'asked', 'told') or entry.word and entry.from_kind = 'member')
	), told as (
		select entry.at, least(p_heard, coalesce((select max(before.seq) from public.qorpera_thread_entries as before where before.thread_id = p_thread.id and before.at <= entry.at), 0)) as seq,
			public.qorpera_thread_word(entry) || jsonb_build_object('says', format('To thread %s, %s: %s', receiver.number, receiver.name, entry.says), 'handInId', null) as word, true as kept
		from public.qorpera_thread_entries as entry join public.qorpera_threads as receiver on receiver.id = entry.thread_id
		where entry.from_thread_id = p_thread.id and entry.thread_id <> p_thread.id order by entry.at desc limit 5
	)
	select coalesce(jsonb_agg(late.word || jsonb_build_object('seq', late.seq) order by late.at, late.seq), '[]')
	from (select * from (select * from own union all select * from told) as known order by known.kept is true desc, known.at desc, known.seq desc limit p_newest) as late
$$;

create function public.qorpera_thread_turn(p_binding jsonb)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_thread public.qorpera_threads%rowtype := public.qorpera_thread_of_turn(p_binding);
	v_round public.qorpera_thread_rounds%rowtype;
	v_heard bigint;
	v_words jsonb;
begin
	select round.* into v_round from public.qorpera_thread_rounds as round where round.thread_id = v_thread.id and round.ended_at is null;
	if not found then raise exception 'This thread is in no round' using errcode = '55000'; end if;
	update public.qorpera_thread_rounds set asked_at = clock_timestamp() where id = v_round.id and asked_at is null;
	v_heard := public.qorpera_thread_hears(v_thread.id);
	v_words := public.qorpera_thread_words_after(v_thread.id, v_heard);
	return jsonb_build_object('schema', 'qorpera.thread-turn/v1',
		'thread', jsonb_build_object('threadId', v_thread.id, 'number', v_thread.number, 'name', v_thread.name, 'goal', v_thread.goal, 'sign', v_thread.sign),
		'round', jsonb_build_object('number', v_round.number, 'reason', v_round.reason), 'resumes', v_round.resumes, 'resumesFrom', v_round.resumes_from,
		'memoryKey', (select kept.memory_key from public.qorpera_thread_memory_keys as kept where kept.thread_id = v_thread.id),
		'notesPath', format('/company/code/company/desk/worktrees/%s/NOTES.md', v_thread.worker_id),
		'things', (select coalesce(jsonb_agg(jsonb_build_object('surfaceId', surface.id, 'slug', surface.slug, 'title', left(surface.title, 160), 'path', thing.path,
				'unavailable', case when thing.path is null then coalesce(thing.unavailable, 'It was not checked out for this round.') end,
				'behindMain', coalesce(thing.behind_main, 0), 'stillHolds', thing.still_holds,
				'liveUrl', (select public.qorpera_site_url(site.slug) from public.qorpera_company_sites as site
					where site.id = surface.site_id and site.current_version_id is not null and site.taken_down_at is null))
			order by surface.sort_order, surface.created_at, surface.id), '[]')
			from public.qorpera_thread_surfaces(v_thread) as surface left join public.qorpera_thread_things as thing on thing.thread_id = v_thread.id and thing.surface_id = surface.id),
		'handIns', (select coalesce(jsonb_agg(jsonb_build_object('handInId', hand_in.id, 'thing', surface.slug, 'state', hand_in.state, 'title', hand_in.title,
				'says', hand_in.says, 'lastWord', hand_in.last_word) order by hand_in.asked_at), '[]')
			from (select known.*, row_number() over (partition by known.state in ('landed', 'live', 'undone', 'dropped') order by known.changed_at desc, known.id) as place
				from public.qorpera_thread_hand_ins as known where known.thread_id = v_thread.id and known.state <> 'unchanged') as hand_in
			join public.qorpera_surfaces as surface on surface.id = hand_in.surface_id
			where hand_in.state not in ('landed', 'live', 'undone', 'dropped') or hand_in.place <= 10),
		'heardTo', v_heard, 'words', v_words,
		'lately', public.qorpera_thread_lately(v_thread, v_heard, 12),
		'own', public.qorpera_thread_rounds_text(v_thread.id, 12), 'left', v_round.leaves,
		'others', (select coalesce(jsonb_agg(jsonb_build_object('number', other.number, 'name', other.name, 'goal', other.goal, 'doing', other.doing,
				'showing', (select coalesce(jsonb_agg(held.says order by held.asked_at), '[]') from public.qorpera_thread_hand_ins as held where held.thread_id = other.id
					and held.state in ('asked', 'refused', 'trying', 'sent_back', 'waiting', 'landing')),
				'left', (select round.left_off from public.qorpera_thread_rounds as round where round.thread_id = other.id and round.left_off is not null
					order by round.number desc limit 1)) order by other.number), '[]')
			from public.qorpera_threads as other where other.profile_id = v_thread.profile_id and other.id <> v_thread.id and other.state <> 'ended'),
		'toProve', nullif(public.qorpera_to_prove_text(v_thread.profile_id, false), ''),
		'letters', public.qorpera_threads_letters(v_thread.profile_id, 8), 'sentLetters', public.qorpera_thread_sent_letters(v_thread, 8),
		'mailboxes', (select coalesce(jsonb_agg(public.qorpera_threads_mailbox(mailbox) order by mailbox.created_at), '[]')
			from public.qorpera_company_mailboxes as mailbox where mailbox.profile_id = v_thread.profile_id and mailbox.removed_at is null),
		'company', public.qorpera_threads_company_text(v_thread.profile_id));
end $$;

create function public.qorpera_thread_hands_in(p_binding jsonb, p_hand_in jsonb)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_thread public.qorpera_threads%rowtype := public.qorpera_thread_of_turn(p_binding);
	v_answer jsonb;
	v_thing constant text := lower(public.qorpera_thread_text(p_hand_in, 'thing', 160));
	v_title constant text := public.qorpera_thread_text(p_hand_in, 'title', 160);
	v_summary constant text := public.qorpera_thread_text(p_hand_in, 'summary', 2000);
	v_says constant text := public.qorpera_thread_text(p_hand_in, 'says', 160);
	v_shown_when constant text := public.qorpera_thread_text(p_hand_in, 'shownWhen', 200);
	v_head constant text := p_hand_in ->> 'headSha';
	v_surface public.qorpera_surfaces%rowtype;
	v_held public.qorpera_thread_hand_ins%rowtype;
	v_revises boolean;
	v_taker text;
	v_id uuid;
	v_now constant timestamptz := clock_timestamp();
begin
	select surface.* into v_surface from public.qorpera_thread_surfaces(v_thread) as surface where surface.slug = v_thing;
	v_thread := public.qorpera_thread_held_with_work(v_thread.id, v_surface.id);
	v_answer := public.qorpera_thread_answered(v_thread.id, 'hands_in', p_hand_in ->> 'key');
	if v_answer is not null then return v_answer; end if;
	if coalesce(v_head, '') !~ '^[0-9a-f]{40}$' then raise exception 'headSha is a whole commit' using errcode = '22023'; end if;
	if v_thread.state in ('paused', 'ended') then return public.qorpera_thread_refuses('ended', 'This thread was stopped, so it hands nothing in any more.'); end if;
	if v_thread.state = 'back' then return public.qorpera_thread_refuses('ended',
		'This thread was taken back, so it hands nothing in until a person changes its goal or starts it again. Say that to whoever wrote to you.'); end if;
	if v_surface.id is null then
		return public.qorpera_thread_refuses('no_such_thing', 'thing is one of: ' || coalesce((select string_agg(surface.slug, ', ' order by surface.sort_order, surface.slug)
			from public.qorpera_thread_surfaces(v_thread) as surface), 'nothing yet') || '.'); end if;
	select hand_in.* into v_held from public.qorpera_thread_hand_ins as hand_in where hand_in.thread_id = v_thread.id
		and hand_in.repository = public.qorpera_thread_repository_name(v_surface) and hand_in.state in ('asked', 'refused', 'trying', 'sent_back', 'waiting', 'landing');
	v_revises := found;
	if v_revises and v_held.surface_id <> v_surface.id then
		return public.qorpera_thread_refuses('shares_a_repository', format('%s lies in the same repository as %s, and "%s" there has not landed yet. Hand both in as one, '
			|| 'as a new version of that one, or wait until it has landed.', v_surface.slug, (select other.slug from public.qorpera_surfaces as other where other.id = v_held.surface_id), v_held.title)); end if;
	if v_held.state = 'landing' then
		return public.qorpera_thread_refuses('landing_now', format('"%s" is on its way in right now. Hand in what comes next when it has landed.', v_held.title)); end if;
	select coalesce((select format('thread %s, %s', other.number, other.name) from public.qorpera_threads as other where other.id = holder.thread_id), 'other work in the company')
	into v_taker from public.qorpera_to_prove as entry cross join lateral public.qorpera_to_prove_taker(entry.id) as holder
	where entry.profile_id = v_thread.profile_id and entry.place = 'list' and public.qorpera_same_words(entry.says, v_says)
		and holder.id is not null and holder.id is distinct from v_held.session_id limit 1;
	if v_taker is not null then
		return public.qorpera_thread_refuses('taken', format('Another is showing that already: %s. Show something else, or tell them what you found.', v_taker)); end if;
	if exists (select 1 from public.qorpera_thread_rounds as round join public.qorpera_threads as other on other.id = round.thread_id
		cross join lateral unnest(round.showed) as shown(says) where other.profile_id = v_thread.profile_id and public.qorpera_same_words(shown.says, v_says))
		and not (v_revises and public.qorpera_same_words(v_held.says, v_says)) and not exists (select 1 from public.qorpera_thread_hand_ins as refused
			cross join lateral jsonb_array_elements(refused.held) as part(value) where refused.thread_id = v_thread.id and refused.state in ('undone', 'dropped')
				and part.value ->> 'headSha' = any (refused.back) and public.qorpera_same_words(part.value ->> 'says', v_says)) then
		return public.qorpera_thread_refuses('shown_before', 'A stranger has seen that come true already. Say what is new in this one.'); end if;
	if v_revises then
		-- WHY: whoever still tries the version before this one is sent home, or their answer would speak of work that is not there any more.
		update public.qorpera_surface_sessions set state = 'needs_input', verification_request_id = null, current_activity = null, updated_at = v_now
		where id = v_held.session_id and state not in ('discarded', 'completed');
		update public.qorpera_thread_hand_ins set state = 'asked', head_sha = v_head, title = v_title, summary = v_summary, says = v_says, shown_when = v_shown_when,
			changed_at = v_now where id = v_held.id;
		v_id := v_held.id;
	else
		insert into public.qorpera_thread_hand_ins(thread_id, surface_id, repository, round, head_sha, title, summary, says, shown_when)
		values (v_thread.id, v_surface.id, public.qorpera_thread_repository_name(v_surface), (select round.number from public.qorpera_thread_rounds as round
			where round.thread_id = v_thread.id and round.ended_at is null), v_head, v_title, v_summary, v_says, v_shown_when) returning id into v_id;
	end if;
	perform public.qorpera_thread_speaks(v_thread, jsonb_build_object('kind', 'handed_in', 'says', v_title, 'hand_in_id', v_id));
	return public.qorpera_thread_answers_with(v_thread.id, 'hands_in', p_hand_in ->> 'key', jsonb_build_object('handInId', v_id, 'revises', v_revises));
end $$;

create function public.qorpera_thread_hand_ins_to_check(p_worker_id uuid, p_lease_token uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_session public.qorpera_coding_sessions%rowtype := public.qorpera_coding_leased_session(p_worker_id, p_lease_token);
begin
	return jsonb_build_object('handIns', (select coalesce(jsonb_agg(jsonb_build_object('handInId', hand_in.id, 'surfaceId', hand_in.surface_id,
			'repository', public.qorpera_thread_repository(surface), 'headSha', hand_in.head_sha,
			'checks', coalesce((select repository.checks_enabled from public.qorpera_code_repositories as repository
				where repository.environment_id = v_session.environment_id and repository.owner || '/' || repository.name = hand_in.repository), true),
			'settled', public.qorpera_thread_settled(thread.id, hand_in.repository)) order by hand_in.asked_at, hand_in.id), '[]')
		from public.qorpera_threads as thread join public.qorpera_thread_hand_ins as hand_in on hand_in.thread_id = thread.id and hand_in.state = 'asked'
		join public.qorpera_surfaces as surface on surface.id = hand_in.surface_id where thread.worker_id = v_session.worker_id));
end $$;

-- WHY: the executor reads at most twenty ends. What comes after them joins the newest and keeps the titles it takes in, so that the ends cover every commit and nobody lets
-- something come back unnamed.
create function public.qorpera_thread_holds(p_held jsonb, p_part jsonb)
returns jsonb language sql immutable set search_path = '' as $$
	select case when last.again or last.full then p_held - -1 else p_held end || (p_part || jsonb_build_object('alone', p_part -> 'title', 'with', joined.titles)
		|| case when jsonb_array_length(joined.titles) > 0 then jsonb_build_object('title', left(left(p_part ->> 'title', 70) || ' and ' || jsonb_array_length(joined.titles) || ' more: '
			|| (select string_agg('"' || left(title.value, 40) || '"', ', ' order by title.place) from jsonb_array_elements_text(joined.titles) with ordinality as title(value, place)), 160)) else '{}' end)
	from (select p_held -> -1 as part, coalesce(public.qorpera_same_words(p_held -> -1 ->> 'says', p_part ->> 'says'), false) as again, jsonb_array_length(p_held) >= 20 as full) as last
	cross join lateral (select case when last.again then last.part -> 'with' when last.full then (last.part -> 'with') || (last.part -> 'alone') else '[]' end as titles) as joined
$$;

create function public.qorpera_thread_held_count(p_held jsonb)
returns integer language sql immutable set search_path = '' as $$
	select coalesce(sum(1 + jsonb_array_length(part.value -> 'with')), 0)::integer from jsonb_array_elements(p_held) as part(value)
$$;

create function public.qorpera_thread_bundle(p_hand_in public.qorpera_thread_hand_ins, p_base text)
returns text language sql stable security definer set search_path = '' as $$
	select case when count(*) < 2 then '' else ' It held ' || public.qorpera_thread_held_count(p_hand_in.held) || ' things a stranger had seen come true. Refused, and not to be brought back: '
		|| coalesce(string_agg('"' || part.title || '"', ', ' order by part.place) filter (where not part.back), 'none') || '.'
		|| coalesce(' These may come back: ' || string_agg(format('"%s" (git cherry-pick %s..%s)', part.title, left(part.before, 12), left(part.sha, 12)), ', ' order by part.place) filter (where part.back) || '.', '') end
	from (select held.place, left(held.value ->> 'title', 160) as title, held.value ->> 'headSha' as sha, held.value ->> 'headSha' = any (p_hand_in.back) as back,
			coalesce(lag(held.value ->> 'headSha') over (order by held.place), p_base) as before
		from jsonb_array_elements(p_hand_in.held) with ordinality as held(value, place)) as part
$$;

create function public.qorpera_thread_hand_in_says(p_hand_in public.qorpera_thread_hand_ins, p_state text, p_kind text, p_says text, p_word boolean, p_wakes boolean, p_saw text default null)
returns void language sql security definer set search_path = '' as $$
	update public.qorpera_thread_hand_ins set state = p_state, last_word = case when p_word then left(p_says, 2000) else last_word end, changed_at = clock_timestamp(),
		told_at = clock_timestamp() where id = p_hand_in.id;
	select public.qorpera_thread_platform_says(p_hand_in.thread_id, p_kind, p_says, p_hand_in.id, p_word, p_wakes, p_hand_in.title, p_saw)
$$;

create function public.qorpera_thread_hand_in_syncs(p_hand_in_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
	v_hand_in public.qorpera_thread_hand_ins%rowtype;
	v_session public.qorpera_surface_sessions%rowtype;
	v_change public.qorpera_surface_changes%rowtype;
	v_tried public.qorpera_surface_sessions%rowtype;
	v_state text;
	v_news text;
	v_stranger boolean;
begin
	select hand_in.* into v_hand_in from public.qorpera_thread_hand_ins as hand_in where hand_in.id = p_hand_in_id for no key update;
	if not found or v_hand_in.session_id is null then return v_hand_in.state; end if;
	select session.* into v_session from public.qorpera_surface_sessions as session where session.id = v_hand_in.session_id;
	select change.* into v_change from public.qorpera_surface_changes as change where change.id = v_hand_in.change_id;
	if v_hand_in.state in ('undone', 'dropped', 'unchanged') then
		if v_change.status is distinct from 'merged' and (v_change.status is distinct from 'staged' or v_session.state is distinct from 'ready') then return v_hand_in.state; end if;
		if v_change.status = 'staged' and exists (select 1 from public.qorpera_thread_hand_ins as other where other.thread_id = v_hand_in.thread_id and other.repository = v_hand_in.repository
			and other.id <> v_hand_in.id and other.state in ('asked', 'refused', 'trying', 'sent_back', 'waiting', 'landing')) then
			raise exception 'The thread has newer work there that has not landed yet, so "%" cannot come back now', v_hand_in.title using errcode = '55000'; end if;
		v_state := case when v_change.status = 'staged' then 'waiting' when v_change.published_at is not null then 'live' else 'landed' end;
		-- WHY: a newer version may have been asked for since; what comes back is what was recorded.
		update public.qorpera_thread_hand_ins set back = '{}', head_sha = v_change.head_sha, title = left(v_change.title, 160), summary = left(coalesce(nullif(btrim(v_change.summary), ''), summary), 2000), says = left(coalesce(nullif(btrim(v_session.prompt), ''), says), 160)
		where id = v_hand_in.id returning * into v_hand_in;
		perform public.qorpera_thread_hand_in_says(v_hand_in, v_state, case v_state when 'waiting' then 'passed' else v_state end, 'A member brought "' || v_hand_in.title || '" back'
			|| case v_state when 'waiting' then ', and it waits for a yes again.' when 'live' then ', and it is live again.' else ', and it has landed again.' end, true, false);
		return v_state;
	end if;
	v_state := case when v_change.status = 'reverted' or v_hand_in.state in ('landed', 'live') and v_change.status = 'staged' and v_change.landed_main_after is null then 'undone'
		when v_hand_in.state in ('landed', 'live') and v_change.status <> 'merged' then v_hand_in.state
		when v_change.status = 'merged' then case when v_change.published_at is not null then 'live' else 'landed' end
		when v_change.status = 'discarded' or v_session.state in ('discarded', 'completed') then 'dropped'
		when v_hand_in.state in ('asked', 'refused', 'unchanged') then v_hand_in.state
		when v_change.status = 'merging' then 'landing'
		when v_session.state = 'needs_input' and v_session.verification_request_id is not null then 'trying'
		when v_session.state = 'ready' and v_change.status = 'staged' then 'waiting'
		when v_session.state = 'running' then v_hand_in.state
		else 'sent_back' end;
	if v_state = 'sent_back' then
		select stranger.* into v_tried from public.qorpera_surface_sessions as stranger where stranger.tries_session_id = v_session.id and stranger.checks_summary ->> 'status' = 'failed'
			and stranger.closed_at > v_hand_in.told_at and nullif(btrim(stranger.checks_summary ->> 'summary'), '') is not null order by stranger.created_at desc limit 1;
		select case when bool_or(message.body like '%stranger%') and v_tried.id is not null then v_tried.checks_summary ->> 'summary'
			else string_agg(message.body, E'\n' order by message.created_at, message.id) end, bool_or(message.body like '%stranger%') and v_tried.id is not null into v_news, v_stranger from public.qorpera_surface_session_messages as message
		where message.session_id = v_session.id and message.created_at > v_hand_in.told_at and message.author_kind <> 'session';
	end if;
	if v_state = v_hand_in.state and (v_state <> 'sent_back' or v_news is null) then return v_state; end if;
	if v_state = 'waiting' and v_hand_in.state <> 'landing' then
		select nullif(btrim(stranger.checks_summary ->> 'summary'), '') into v_news from public.qorpera_surface_sessions as stranger
		where stranger.tries_session_id = v_session.id and stranger.checks_summary ->> 'status' = 'passed' order by stranger.created_at desc limit 1;
	elsif v_state = 'dropped' then v_news := nullif(btrim(coalesce(v_change.discard_reason, v_session.discard_reason)), '');
	end if;
	if v_state = 'waiting' and v_hand_in.state <> 'landing' then
		update public.qorpera_thread_hand_ins set held = public.qorpera_thread_holds(held, jsonb_build_object('title', v_hand_in.title, 'says', v_hand_in.says, 'headSha', v_hand_in.head_sha, 'at', clock_timestamp()))
		where id = v_hand_in.id;
	end if;
	if v_state in ('trying', 'landing') then
		update public.qorpera_thread_hand_ins set state = v_state, changed_at = clock_timestamp(), told_at = clock_timestamp() where id = v_hand_in.id;
		update public.qorpera_threads set changed_at = clock_timestamp() where id = v_hand_in.thread_id;
		return v_state;
	end if;
	perform public.qorpera_thread_hand_in_says(v_hand_in, v_state, case v_state when 'waiting' then case when v_hand_in.state = 'landing' then 'not_landed' else 'passed' end else v_state end, case v_state
		when 'waiting' then case when v_hand_in.state = 'landing' then '"' || v_hand_in.title || '" could not land just now, and waits for a member to say yes again.' else '"' || v_hand_in.title || '" waits for a member''s yes.' end
			|| coalesce(' A stranger tried it, and it works: ' || v_news, '')
		when 'landed' then '"' || v_hand_in.title || '" has landed.'
		when 'live' then '"' || v_hand_in.title || '" is live.'
		when 'undone' then 'A member took "' || v_hand_in.title || '" back. Do not hand the same in again without asking why.' || public.qorpera_thread_bundle(v_hand_in, v_change.parent_sha)
		when 'dropped' then 'A member said no to "' || v_hand_in.title || '"' || coalesce(': ' || v_news, '.') || public.qorpera_thread_bundle(v_hand_in, v_change.parent_sha)
		else '"' || v_hand_in.title || '" comes back: ' || case when v_stranger then 'Somebody tried it, and it does not work yet. ' else '' end || coalesce(v_news, 'it could not go on as it is. Bring it up to date with main and hand it in again.') end,
		true, v_state in ('sent_back', 'undone', 'dropped'), v_news);
	if v_state = 'undone' and v_change.status = 'staged' then
		update public.qorpera_surface_changes set status = 'discarded', resolved_at = clock_timestamp() where id = v_change.id;
		update public.qorpera_surface_sessions set state = 'discarded', closed_at = clock_timestamp(), updated_at = clock_timestamp() where id = v_session.id;
	end if;
	return v_state;
end $$;

create function public.qorpera_thread_hand_in_checked(p_worker_id uuid, p_lease_token uuid, p_hand_in_id uuid, p_checked jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_coding public.qorpera_coding_sessions%rowtype := public.qorpera_coding_leased_session(p_worker_id, p_lease_token);
	v_worker public.qorpera_runtime_workers%rowtype;
	v_thread public.qorpera_threads%rowtype;
	v_hand_in public.qorpera_thread_hand_ins%rowtype;
	v_session public.qorpera_surface_sessions%rowtype;
	v_entry public.qorpera_to_prove%rowtype;
	v_lease constant uuid := extensions.gen_random_uuid();
	v_change uuid;
	v_outcome constant text := p_checked ->> 'outcome';
begin
	select hand_in.* into v_hand_in from public.qorpera_thread_hand_ins as hand_in where hand_in.id = p_hand_in_id;
	v_thread := public.qorpera_thread_held_with_work((select thread.id from public.qorpera_threads as thread where thread.worker_id = v_coding.worker_id), v_hand_in.surface_id, true);
	select hand_in.* into v_hand_in from public.qorpera_thread_hand_ins as hand_in where hand_in.id = p_hand_in_id and hand_in.thread_id = v_thread.id;
	if not found then raise exception 'There is no such hand-in' using errcode = 'P0002'; end if;
	if v_hand_in.state <> 'asked' then return jsonb_build_object('state', v_hand_in.state); end if;
	if v_outcome = 'refused' then
		perform public.qorpera_thread_hand_in_says(v_hand_in, 'refused', 'refused', '"' || v_hand_in.title || '" was not taken in: ' || public.qorpera_thread_text(p_checked, 'says', 4000), true, true, p_checked ->> 'says');
		return '{"state":"refused"}';
	elsif v_outcome = 'unchanged' then
		if v_hand_in.session_id is not null then
			update public.qorpera_surface_changes set status = 'discarded', resolved_at = clock_timestamp() where id = v_hand_in.change_id and status in ('staged', 'conflicted');
			update public.qorpera_surface_sessions set state = 'discarded', closed_at = clock_timestamp(), updated_at = clock_timestamp() where id = v_hand_in.session_id;
		end if;
		perform public.qorpera_thread_hand_in_says(v_hand_in, 'unchanged', 'unchanged', '"' || v_hand_in.title || '" holds nothing that main does not have already, so there is nothing to try.', true, false);
		return '{"state":"unchanged"}';
	elsif v_outcome is distinct from 'staged' or coalesce(p_checked ->> 'parentSha', '') !~ '^[0-9a-f]{40}$' or coalesce(p_checked ->> 'headSha', '') !~ '^[0-9a-f]{40}$'
		or jsonb_typeof(p_checked -> 'affectedPaths') is distinct from 'array' then raise exception 'The answer about a hand-in is staged, unchanged or refused' using errcode = '22023';
	end if;
	select worker.* into v_worker from public.qorpera_runtime_workers as worker where worker.id = v_coding.worker_id;
	select session.* into v_session from public.qorpera_surface_sessions as session where session.id = v_hand_in.session_id for update;
	select entry.* into v_entry from public.qorpera_to_prove as entry where entry.id = v_session.to_prove_id and entry.place = 'list' and public.qorpera_same_words(entry.says, v_hand_in.says);
	if v_entry.id is null then
		update public.qorpera_to_prove set place = 'drawer', last_seen = 'Another sentence took its place.', updated_at = clock_timestamp() where id = v_session.to_prove_id and place = 'list';
		v_entry.id := public.qorpera_to_prove_add(v_thread.profile_id, 'list', v_hand_in.says, v_hand_in.shown_when);
	else
		update public.qorpera_to_prove set says = v_hand_in.says, shown_when = v_hand_in.shown_when, updated_at = clock_timestamp() where id = v_entry.id;
	end if;
	if v_session.id is null then
		insert into public.qorpera_surface_sessions(profile_id, surface_id, thread_id, title, prompt, origin_kind, origin_label, state, base_sha, track_branch, lease_token,
			lease_expires_at, created_by_user_id, turn_member_initiated, review_policy, claude_binding_id, claude_model, claude_effort, to_prove_id)
		values (v_thread.profile_id, v_hand_in.surface_id, v_thread.id, v_hand_in.title, v_hand_in.says, 'thread', left(v_thread.name, 80), 'running', p_checked ->> 'parentSha',
			v_coding.branch, v_lease, clock_timestamp() + interval '10 minutes', v_thread.payer_user_id, false, 'none', v_worker.owner_sponsor_binding_id, v_worker.claude_model,
			v_worker.claude_effort, v_entry.id) returning * into v_session;
	else
		update public.qorpera_surface_sessions set state = 'running', title = v_hand_in.title, prompt = v_hand_in.says, base_sha = p_checked ->> 'parentSha', question = null, closed_at = null,
			verification_request_id = null, lease_token = v_lease, lease_expires_at = clock_timestamp() + interval '10 minutes', claude_binding_id = v_worker.owner_sponsor_binding_id,
			claude_model = v_worker.claude_model, claude_effort = v_worker.claude_effort, to_prove_id = v_entry.id, updated_at = clock_timestamp()
		where id = v_session.id returning * into v_session;
	end if;
	v_change := (public.qorpera_record_surface_change(v_session.id, v_hand_in.title, v_hand_in.summary, 'git_range', p_checked ->> 'parentSha', p_checked ->> 'headSha', '{}'::uuid[],
		array(select left(path.value, 512) from jsonb_array_elements_text(p_checked -> 'affectedPaths') as path(value) limit 500), p_checked -> 'diffStats',
		case when v_hand_in.change_id is not null then '{"rebase":true}'::jsonb end, false, null, null, v_hand_in.change_id) ->> 'changeId')::uuid;
	update public.qorpera_thread_hand_ins set session_id = v_session.id, change_id = coalesce(v_change, change_id), head_sha = p_checked ->> 'headSha', state = 'waiting',
		told_at = clock_timestamp(), changed_at = clock_timestamp() where id = v_hand_in.id returning * into v_hand_in;
	insert into public.qorpera_to_prove_hand_ins(session_id, shown_entry_id) values (v_session.id, v_entry.id)
	on conflict (session_id) do update set shown_entry_id = excluded.shown_entry_id, untried = false, said_at = clock_timestamp();
	perform public.qorpera_surface_complete_session_turn(v_session.id, 'ready', v_hand_in.summary, null, null, p_checked ->> 'headSha', v_lease);
	return jsonb_build_object('state', public.qorpera_thread_hand_in_syncs(v_hand_in.id));
end $$;

create function public.qorpera_thread_hand_in_stays()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	new.state := 'needs_input';
	new.question := null;
	new.verification_request_id := null;
	new.current_activity := null;
	new.lease_token := null;
	new.lease_expires_at := null;
	new.wake_id := null;
	return new;
end $$;
create trigger qorpera_hand_in_stays before update of state on public.qorpera_surface_sessions
	for each row when (new.thread_id is not null and new.state in ('queued', 'reconciling', 'failed')) execute function public.qorpera_thread_hand_in_stays();
create trigger qorpera_hand_in_stranger_unneeded after update on public.qorpera_surface_sessions
	for each row when (new.thread_id is not null and old.verification_request_id is not null and new.verification_request_id is null
		and old.state = 'needs_input' and new.state = 'needs_input') execute function public.qorpera_stranger_unneeded();

create function public.qorpera_thread_hand_in_moved()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	perform public.qorpera_thread_hand_in_syncs(hand_in.id) from public.qorpera_thread_hand_ins as hand_in
	where hand_in.session_id = case tg_table_name when 'qorpera_surface_sessions' then new.id else (to_jsonb(new) ->> 'session_id')::uuid end;
	return null;
end $$;
-- WHY: they run when everything else of the same step is written, because today's functions write why after they have moved the session.
create constraint trigger qorpera_hand_in_session_moved after update of state, verification_request_id on public.qorpera_surface_sessions
	deferrable initially deferred for each row when (new.thread_id is not null) execute function public.qorpera_thread_hand_in_moved();
create constraint trigger qorpera_hand_in_change_moved after update of status, published_at, landed_main_after on public.qorpera_surface_changes
	deferrable initially deferred for each row when (old.status is distinct from new.status or old.published_at is distinct from new.published_at
		or old.landed_main_after is distinct from new.landed_main_after)
	execute function public.qorpera_thread_hand_in_moved();
create constraint trigger qorpera_hand_in_said after insert on public.qorpera_surface_session_messages
	deferrable initially deferred for each row when (new.author_kind <> 'session') execute function public.qorpera_thread_hand_in_moved();

-- WHY: counted over the repository and not for each hand-in, or a thread that starts its work over begins a new count with it.
create function public.qorpera_thread_ahead(p_hand_in public.qorpera_thread_hand_ins)
returns integer language sql stable security definer set search_path = '' as $$
	select count(*)::integer from public.qorpera_thread_hand_ins as piece cross join lateral jsonb_array_elements(piece.held) as part(value)
	where piece.thread_id = p_hand_in.thread_id and piece.repository = p_hand_in.repository and (part.value ->> 'at')::timestamptz > coalesce((select max(word.at)
		from public.qorpera_thread_entries as word left join public.qorpera_thread_hand_ins as answered on answered.id = word.hand_in_id
		where word.thread_id = p_hand_in.thread_id and (word.word and word.from_kind = 'member'
			or word.kind in ('landed', 'undone', 'dropped') and answered.repository = p_hand_in.repository)), '-infinity')
$$;

create function public.qorpera_thread_moved(p_thread public.qorpera_threads, p_from timestamptz, p_to timestamptz)
returns text[] language sql stable security definer set search_path = '' as $$
	with own as (select session.id from public.qorpera_surface_sessions as session where session.thread_id = p_thread.id)
	select array_remove(array[
		case when exists (select 1 from own join public.qorpera_surface_changes as change on change.session_id = own.id
			where change.published_at > p_from and change.published_at <= p_to) then 'live' end,
		case when exists (select 1 from own join public.qorpera_to_prove as entry on entry.ended_by_session_id = own.id
			where entry.ended_as = 'proven' and entry.ended_at > p_from and entry.ended_at <= p_to
				-- WHY: a thread builds only so far ahead of a yes, or it uses up the plan on work nobody has looked at.
				and not exists (select 1 from public.qorpera_thread_hand_ins as piece join public.qorpera_fill_places_companies as company on company.profile_id = p_thread.profile_id
					where piece.session_id = own.id and public.qorpera_thread_ahead(piece) > company.threads_ahead)
				and not exists (select 1 from public.qorpera_thread_rounds as earlier cross join lateral unnest(earlier.showed) as shown(says)
					where earlier.thread_id = p_thread.id and public.qorpera_same_words(shown.says, entry.says))) then 'stranger' end,
		-- WHY: only a stranger who looked at the finding itself makes it one; a no to the work says nothing about the sentence.
		case when exists (select 1 from own join public.qorpera_to_prove_findings as finding on finding.session_id = own.id
			where finding.same and finding.looked_at > p_from and finding.looked_at <= p_to
				and not exists (select 1 from public.qorpera_to_prove_findings as earlier where earlier.profile_id = p_thread.profile_id
					and earlier.same and earlier.looked_at <= p_from and public.qorpera_same_words(earlier.says, finding.says))) then 'false' end,
		-- WHY: nobody can say yet whose work brought a letter nobody had asked for, or a payment, so they keep no thread going that has nothing left to do.
		case when exists (select 1 from public.qorpera_thread_runs(p_thread) as ran(run_id) join public.qorpera_company_mail_outbox as mail on mail.run_id = ran.run_id and mail.status <> 'cancelled'
			join public.qorpera_mail_received as letter on letter.profile_id = p_thread.profile_id and letter.received_at > p_from and letter.received_at <= p_to and letter.received_at > mail.created_at
				and letter.automated is not true and lower(letter.from_address) = any (mail.recipients_to || mail.recipients_cc)
			where not public.qorpera_threads_insider(p_thread.profile_id, letter.from_address)) then 'letter' end
	], null)
$$;

create function public.qorpera_thread_since(p_thread public.qorpera_threads)
returns timestamptz language sql stable security definer set search_path = '' as $$
	select greatest(coalesce((select max(round.ended_at) from public.qorpera_thread_rounds as round where round.thread_id = p_thread.id and round.began), p_thread.created_at),
		(select company.threads_from from public.qorpera_fill_places_companies as company where company.profile_id = p_thread.profile_id))
$$;

create function public.qorpera_thread_only_found(p_thread_id uuid)
returns integer language sql stable security definer set search_path = '' as $$
	select count(*)::integer from public.qorpera_thread_rounds as round where round.thread_id = p_thread_id and round.moved = '{false}'
		and round.ended_at > coalesce((select max(other.ended_at) from public.qorpera_thread_rounds as other
			where other.thread_id = p_thread_id and other.ended_as = 'moved' and other.moved <> '{false}'), '-infinity')
		and (select turn.settled_at from public.qorpera_coding_session_turns as turn where turn.worker_id = round.worker_id and turn.sequence = round.turn) > coalesce((select max(word.at) from public.qorpera_thread_entries as word
			where word.thread_id = p_thread_id and word.word and word.from_kind in ('member', 'agent')), '-infinity')
$$;

create function public.qorpera_thread_rest(p_times integer)
returns interval language sql immutable set search_path = '' as $$
	select (array[interval '10 minutes', interval '30 minutes', interval '1 hour', interval '2 hours', interval '4 hours'])[greatest(1, least(5, p_times))]
$$;

create function public.qorpera_thread_retry(p_times integer)
returns interval language sql immutable set search_path = '' as $$
	select (array[interval '10 minutes', interval '30 minutes', interval '2 hours', interval '6 hours'])[greatest(1, least(4, p_times))]
$$;

create function public.qorpera_thread_login_key(p_login_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select login.id || ':' || coalesce(login.sign_in_session_id::text, '') from public.qorpera_claude_logins as login where login.id = p_login_id
$$;

create function public.qorpera_thread_not_started(p_thread_id uuid, p_why text, p_login_id uuid, p_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare v_thread public.qorpera_threads%rowtype;
begin
	update public.qorpera_threads set due = null, due_at = null, due_binding = null, doing = null, not_begun = least(not_begun + 1, 30000), not_begun_since = case when not_begun > 0 then not_begun_since else p_at end,
		not_begun_login = public.qorpera_thread_login_key(p_login_id), rests_until = p_at + public.qorpera_thread_retry(not_begun + 1),
		trouble = left(coalesce(nullif(btrim(p_why), ''), 'Nobody knows why'), 200), trouble_at = p_at
	where id = p_thread_id returning * into v_thread;
	-- WHY: three in a row is a fault of the platform and not of the company, so it is told to who runs the platform, once a day and not at every try.
	if v_thread.not_begun >= 3 and (v_thread.fault_told_at is null or v_thread.fault_told_at <= p_at - interval '1 day') then
		update public.qorpera_threads set fault_told_at = p_at where id = p_thread_id;
		raise warning 'qorpera_threads: thread % of company % could not start % times in a row since %: %', p_thread_id, v_thread.profile_id, v_thread.not_begun, v_thread.not_begun_since, v_thread.trouble;
	end if;
end $$;

create function public.qorpera_thread_goes_back(p_thread_id uuid, p_why text, p_still boolean, p_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare v_thread public.qorpera_threads%rowtype;
begin
	update public.qorpera_threads set state = case when p_still and stood_still then 'ended' else 'back' end, changed_at = p_at, rests_until = null,
		why = left(btrim(p_why) || case when p_still and stood_still then ' It was for the second time.' else '' end, 400), stood_still = stood_still or p_still
	where id = p_thread_id and state = 'at_work' returning * into v_thread;
	if found then perform public.qorpera_thread_platform_notes(v_thread.id, 'goal_changed',
		case v_thread.state when 'ended' then 'Ended: ' else 'Taken back: ' end || v_thread.why, null, false, false); end if;
end $$;

create function public.qorpera_thread_person_waits(p_thread public.qorpera_threads)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_thread_entries as entry where entry.thread_id = p_thread.id and entry.seq > p_thread.heard_to
		and entry.wakes and entry.from_kind = 'member')
$$;

create function public.qorpera_thread_is_tried(p_thread_id uuid, p_at timestamptz)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_surface_sessions as own where own.thread_id = p_thread_id and own.state = 'needs_input' and own.verification_request_id is not null
		and exists (select 1 from public.qorpera_surface_sessions as stranger where stranger.tries_session_id = own.id and stranger.created_at > p_at - interval '12 hours'))
$$;

create function public.qorpera_thread_round_ends(p_round_id bigint, p_at timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
	v_round public.qorpera_thread_rounds%rowtype;
	v_last public.qorpera_thread_rounds%rowtype;
	v_thread public.qorpera_threads%rowtype;
	v_turn public.qorpera_coding_session_turns%rowtype;
	v_since timestamptz;
	v_moved text[];
	v_ended text;
	v_tried boolean;
	v_counted boolean;
	v_empty integer;
	v_why text;
	v_limit boolean;
	v_broke text;
	v_waits boolean;
	v_waited integer;
begin
	select round.* into v_round from public.qorpera_thread_rounds as round where round.id = p_round_id and round.ended_at is null for update skip locked;
	if not found then return false; end if;
	v_thread := public.qorpera_thread_held(v_round.thread_id);
	select turn.* into v_turn from public.qorpera_coding_session_turns as turn where turn.worker_id = v_round.worker_id and turn.sequence = v_round.turn;
	if v_turn.outcome is null then return false; end if;
	-- WHY: a round stopped before its agent had started is none: what moved meanwhile, the words and the memory are left to the next one, as if it had not been.
	if not v_round.began then
		perform public.qorpera_thread_platform_notes(v_thread.id, 'round_ended', case when v_round.stopped then coalesce(v_thread.stopped_by, 'Somebody') || ' stopped the round before it began.'
			else 'The round ended before it began.' end, null, false, false);
		update public.qorpera_thread_rounds set ended_at = p_at, ended_as = 'stopped', counted = false where id = v_round.id;
		if v_round.stopped then update public.qorpera_threads set doing = null where id = v_thread.id;
		else perform public.qorpera_thread_not_started(v_thread.id, v_round.leaves ->> 'left', (select public.qorpera_claude_login_now(worker.claude_login_id) from public.qorpera_runtime_workers as worker where worker.id = v_round.worker_id), p_at); end if;
		return true;
	end if;
	v_tried := public.qorpera_thread_is_tried(v_thread.id, p_at);
	if v_tried and v_thread.state not in ('paused', 'ended') and not public.qorpera_thread_person_waits(v_thread) then return false; end if;
	v_since := public.qorpera_thread_since(v_thread);
	v_moved := public.qorpera_thread_moved(v_thread, v_since, p_at);
	v_ended := case when cardinality(v_moved) > 0 then 'moved'
		when v_round.leaves -> 'began' = 'false' then 'failed'
		when v_round.stopped then 'stopped'
		when v_turn.outcome ->> 'state' in ('failed', 'cancelled') then case when v_thread.state in ('paused', 'ended') then 'stopped' else 'failed' end
		when exists (select 1 from public.qorpera_thread_entries as question where question.thread_id = v_thread.id
			and question.ask_id = public.qorpera_thread_open_question(v_thread.id) and question.round = v_round.number) then 'passed_on'
		else 'nothing' end;
	v_limit := v_ended = 'failed' and public.qorpera_coding_turn_usage_limit(v_turn.occurrence_id) ? 'usageLimit';
	v_broke := case when v_limit then 'The Claude plan that pays reached its limit in the middle of it. It goes on when there is room again.'
		when v_round.leaves -> 'began' = 'false' then 'It was given up after it had begun.' else nullif(btrim(v_turn.outcome ->> 'summary'), '') end;
	select round.* into v_last from public.qorpera_thread_rounds as round
	where round.thread_id = v_thread.id and round.number < v_round.number and round.ended_as not in ('failed', 'stopped') order by round.number desc limit 1;
	-- WHY: a round a person asked for, and one cut short for a person, say nothing about the goal; mending what came back is one piece with the round that made it.
	v_counted := v_ended <> 'stopped' and not v_round.by_person and not v_tried
		and not (v_round.reason = 'sent_back' and v_last.ended_as = 'nothing' and v_last.counted);
	-- WHY: what only waits for a yes is not the thread's failing, so it stands still until somebody has answered and is not taken back for it.
	v_waits := v_ended = 'nothing' and v_counted and exists (select 1 from public.qorpera_thread_hand_ins as piece where piece.thread_id = v_thread.id and piece.state = 'waiting');
	perform public.qorpera_thread_platform_notes(v_thread.id, 'round_ended', case when v_ended = 'stopped'
			then coalesce(v_thread.stopped_by, 'Somebody') || ' stopped you in the middle. That was a stop, not a no to what you were doing.' || coalesce(' You left: ' || v_round.left_off, '')
		when v_waits then public.qorpera_thread_waits_word(v_thread) || coalesce(' You left: ' || v_round.left_off, '')
		else coalesce(v_round.left_off, case v_ended when 'failed' then left('It broke off: ' || coalesce(v_broke, 'nobody knows why.'), 2000)
			else 'The round is over.' end) end, null, v_ended = 'stopped' or v_waits, false);
	update public.qorpera_thread_rounds set ended_at = p_at, ended_as = v_ended, moved = v_moved, counted = v_counted,
		showed = (select coalesce(array_agg(entry.says order by entry.ended_at), '{}') from public.qorpera_surface_sessions as own
			join public.qorpera_to_prove as entry on entry.ended_by_session_id = own.id
			where own.thread_id = v_thread.id and entry.ended_as = 'proven' and entry.ended_at > v_since and entry.ended_at <= p_at),
		seen = (select left(nullif(btrim(stranger.checks_summary ->> 'summary'), ''), 240) from public.qorpera_surface_sessions as own
			join public.qorpera_surface_sessions as stranger on stranger.tries_session_id = own.id
			where own.thread_id = v_thread.id and stranger.created_at >= v_round.started_at and stranger.checks_summary ? 'summary' order by stranger.created_at desc limit 1)
	where id = v_round.id;
	if v_ended = 'failed' then
		-- WHY: a plan that runs out says nothing about the thread, and five of its limits must not take the thread back.
		update public.qorpera_threads set not_begun = 0, failed = case when v_limit then failed else failed + 1 end, rests_until = case when not v_limit then p_at + public.qorpera_thread_rest(failed + 1) end, doing = null,
			trouble = left(coalesce(v_broke, 'The last round broke off.'), 300), trouble_at = p_at where id = v_thread.id;
		if not v_limit and v_thread.failed + 1 >= 5 then
			perform public.qorpera_thread_goes_back(v_thread.id, 'Five rounds in a row broke off.' || coalesce(' The last one: '
				|| v_broke, ''), false, p_at);
		end if;
		return true;
	end if;
	v_waited := case when v_waits then v_thread.waited + 1 when v_round.by_person or v_ended = 'moved' and v_moved <> '{false}' then 0 else v_thread.waited end;
	v_empty := case when v_ended = 'nothing' and v_counted and not v_waits then v_thread.empty + 1 when v_ended = 'moved' and v_moved <> '{false}' then 0 else v_thread.empty end;
	-- WHY: what an agent asks counts for nothing by itself and against nobody: the next round that does not break off decides.
	if v_last.ended_as = 'passed_on' and v_ended = 'nothing' and v_counted and not v_waits then
		update public.qorpera_thread_rounds set ended_as = 'nothing' where id = v_last.id;
		v_empty := v_empty + 1;
	end if;
	update public.qorpera_threads set empty = v_empty, waited = v_waited, not_begun = 0, failed = 0, trouble = null, trouble_at = null, doing = null,
		stood_still = stood_still and not (v_ended = 'moved' and v_moved <> '{false}'),
		rests_until = case when v_waits and v_waited >= 3 then 'infinity' when v_waits then p_at + public.qorpera_thread_rest(v_waited)
			when v_empty > v_thread.empty then p_at + public.qorpera_thread_rest(v_empty) end
	where id = v_thread.id;
	if v_thread.state <> 'at_work' then return true; end if;
	v_why := case when v_empty >= 3 then 'Three rounds moved nothing.'
		when public.qorpera_thread_only_found(v_thread.id) >= 3 then 'Three rounds only found out what is not so, and nobody took any of it up.' end;
	if v_why is not null or v_round.called is not null then
		perform public.qorpera_thread_goes_back(v_thread.id, coalesce(v_why, 'It calls its goal ' || v_round.called || '.')
			|| coalesce(' ' || coalesce(v_round.called_why, v_round.left_off), ''), v_why is not null, p_at);
	end if;
	return true;
end $$;

create function public.qorpera_thread_leaves(p_binding jsonb, p_heard_to bigint, p_leaves jsonb)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_thread constant public.qorpera_threads := public.qorpera_thread_held((public.qorpera_thread_of_turn(p_binding)).id);
	v_round public.qorpera_thread_rounds%rowtype;
	v_left text;
	v_sign text;
	v_called_why text;
	v_called constant text := nullif(p_leaves ->> 'called', '');
	v_conversation constant text := case when p_leaves -> 'saved' is distinct from 'false' then nullif(btrim(p_leaves ->> 'conversationId'), '') end;
begin
	select round.* into v_round from public.qorpera_thread_rounds as round where round.thread_id = v_thread.id order by round.number desc limit 1;
	if v_round.leaves is not null or v_round.ended_at is not null then return '{"recorded":true}'; end if;
	-- WHY: a round that has said, asked, told, handed in or sent something had begun, whatever it says of itself.
	if p_leaves -> 'began' = 'false' and (exists (select 1 from public.qorpera_thread_entries as entry where entry.from_thread_id = v_thread.id and entry.at >= v_round.started_at)
		or exists (select 1 from public.qorpera_company_mail_outbox as mail where mail.run_id = (p_binding ->> 'runId')::uuid)) then
		update public.qorpera_thread_rounds set leaves = p_leaves where id = v_round.id;
		return '{"recorded":true}';
	end if;
	if p_leaves -> 'began' = 'false' then
		update public.qorpera_thread_rounds set leaves = p_leaves, began = false, stopped = coalesce((p_leaves ->> 'stopped')::boolean, false) where id = v_round.id;
		return '{"recorded":true}';
	end if;
	v_left := public.qorpera_thread_text(p_leaves, 'left', 600);
	v_sign := public.qorpera_thread_text(p_leaves, 'sign', 200, false);
	v_called_why := public.qorpera_thread_text(p_leaves, 'calledWhy', 400, false);
	if v_called is not null and v_called not in ('wrong', 'reached', 'stuck') then raise exception 'called is wrong, reached or stuck' using errcode = '22023'; end if;
	update public.qorpera_threads as thread set sign = coalesce(v_sign, thread.sign), conversation_id = left(v_conversation, 200),
		conversation_login = case when v_conversation is not null then (select public.qorpera_claude_login_now(worker.claude_login_id)
			from public.qorpera_runtime_workers as worker where worker.id = thread.worker_id) end,
		heard_to = greatest(thread.heard_to, least(thread.last_seq, coalesce(p_heard_to, 0)))
	where thread.id = v_thread.id;
	update public.qorpera_thread_rounds set leaves = p_leaves, left_off = v_left, called = v_called, called_why = v_called_why, stopped = coalesce((p_leaves ->> 'stopped')::boolean, false)
	where id = v_round.id;
	perform public.qorpera_thread_hears(v_thread.id);
	return '{"recorded":true}';
end $$;

create function public.qorpera_thread_reason(p_thread public.qorpera_threads, p_at timestamptz, out reason text, out by_person boolean, out ahead boolean)
language plpgsql stable security definer set search_path = '' as $$
declare v_last public.qorpera_thread_rounds%rowtype; v_broken boolean; v_offered timestamptz;
begin
	if p_thread.state in ('paused', 'ended') or p_thread.due is not null
		or exists (select 1 from public.qorpera_thread_rounds as open where open.thread_id = p_thread.id and open.ended_at is null) then return; end if;
	select round.* into v_last from public.qorpera_thread_rounds as round where round.thread_id = p_thread.id and round.began order by round.number desc limit 1;
	v_broken := p_thread.failed + p_thread.not_begun > 0 and p_thread.rests_until > p_at;
	-- WHY: a word starts one round. Once a round has begun after it, it was offered there, and one left unheard is offered again by the rounds that come anyway.
	v_offered := coalesce(v_last.started_at, '-infinity');
	select case when bool_or(entry.answers is not null) then 'answer' when count(*) > 0 then 'words' end, coalesce(bool_or(p_thread.not_begun = 0 or entry.at > p_thread.trouble_at), false) into reason, ahead
	from public.qorpera_thread_entries as entry where entry.thread_id = p_thread.id and entry.seq > p_thread.heard_to and entry.wakes
		and entry.from_kind = 'member' and entry.at > v_offered
		-- WHY: words whose round could not begin start it again, but only after the rest, or they would try without end.
		and (p_thread.not_begun = 0 or coalesce(p_thread.rests_until, '-infinity') <= p_at or entry.at > p_thread.trouble_at);
	by_person := reason is not null;
	if by_person or v_broken or p_thread.state <> 'at_work' then return; end if;
	select case when bool_or(entry.from_kind = 'platform') then 'sent_back' when count(*) > 0 then 'words' end into reason
	from public.qorpera_thread_entries as entry where entry.thread_id = p_thread.id and entry.seq > p_thread.heard_to and entry.wakes and entry.at > v_offered;
	if reason is null and coalesce(p_thread.rests_until, '-infinity') <= p_at and not public.qorpera_thread_is_tried(p_thread.id, p_at) then
		reason := case when v_last.ended_as in ('failed', 'stopped') then 'cut_off' else 'place' end; end if;
end $$;

create function public.qorpera_threads_company_pass(p_profile_id uuid, p_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare
	v_company record;
	v_pulse public.qorpera_surface_automations%rowtype;
	v_round record;
	v_thread record;
	v_left integer;
	v_open integer[];
	v_plan integer;
	v_binding uuid;
	v_care constant boolean := public.qorpera_threads_on(p_profile_id) and public.qorpera_threads_care_waits(p_profile_id, p_at);
	v_held uuid[];
begin
	if v_care then perform public.qorpera_threads_care_together(p_profile_id, p_at); end if;
	-- WHY: a thread somebody else holds right now is left to the next pass, so that the pass waits for nobody.
	select coalesce(array_agg(free.id), '{}') into v_held from (select thread.id from public.qorpera_threads as thread where thread.profile_id = p_profile_id order by thread.id for no key update skip locked) as free;
	for v_round in select open.id, open.thread_id from public.qorpera_thread_rounds as open join public.qorpera_threads as thread on thread.id = open.thread_id
		where thread.id = any (v_held) and open.ended_at is null order by open.id loop
		begin
			perform public.qorpera_thread_round_ends(v_round.id, p_at);
		exception when others then
			raise warning 'Round % could not end: % (%)', v_round.id, sqlerrm, sqlstate;
			update public.qorpera_threads set trouble = left('Its last round could not be ended: ' || sqlerrm, 300), trouble_at = p_at where id = v_round.thread_id;
		end;
	end loop;
	if not public.qorpera_threads_on(p_profile_id) then return; end if;
	update public.qorpera_threads as thread set rests_until = null, empty = 0, stood_still = false
	where thread.id = any (v_held) and thread.state = 'at_work' and thread.rests_until > p_at and thread.empty > 0
		and cardinality(array_remove(public.qorpera_thread_moved(thread, public.qorpera_thread_since(thread), p_at), 'false')) > 0;
	update public.qorpera_threads as thread set rests_until = null, waited = 0
	where thread.id = any (v_held) and thread.waited > 0 and (not exists (select 1 from public.qorpera_thread_hand_ins as piece where piece.thread_id = thread.id and piece.state = 'waiting')
		or exists (select 1 from public.qorpera_thread_entries as word where word.thread_id = thread.id and word.kind in ('landed', 'undone', 'dropped') and word.at > public.qorpera_thread_since(thread))
		or cardinality(array_remove(public.qorpera_thread_moved(thread, public.qorpera_thread_since(thread), p_at), 'false')) > 0);
	if public.qorpera_surface_company_paused(p_profile_id) or public.qorpera_company_at_zero(p_profile_id, p_at) then return; end if;
	select pulse.* into v_pulse from public.qorpera_surface_automations as pulse
	where pulse.profile_id = p_profile_id and pulse.key = 'cofounder-pulse' and pulse.target_surface_slug is null;
	select company.* into v_company from public.qorpera_filled_company(p_profile_id, p_at) as company;
	update public.qorpera_threads as thread set not_begun = 0, rests_until = null, trouble = null, trouble_at = null
	where thread.id = any (v_held) and thread.not_begun > 0 and exists (select 1 from unnest(v_company.logins))
		and thread.not_begun_login not in (select public.qorpera_thread_login_key(login.id) from unnest(v_company.logins) as login(id));
	v_left := coalesce(v_company.free, 0);
	v_open := v_company.open;
	for v_thread in select thread.id, thread.payer_user_id, due.reason, due.by_person, due.ahead, public.qorpera_claude_login_now(worker.claude_login_id) as login
		from public.qorpera_threads as thread left join public.qorpera_runtime_workers as worker on worker.id = thread.worker_id
		cross join lateral public.qorpera_thread_reason(thread, p_at) as due
		where thread.id = any (v_held) and due.reason is not null and (due.ahead or not v_care)
		order by due.ahead desc, due.by_person desc, due.reason = 'sent_back' desc,
			(select max(round.ended_at) from public.qorpera_thread_rounds as round where round.thread_id = thread.id) nulls first, thread.number loop
		v_binding := null;
		v_plan := null;
		if v_company.owner_user_id = v_thread.payer_user_id then
			select plan.place into v_plan from unnest(v_company.logins, v_open) with ordinality as plan(login_id, open, place)
			where plan.open > 0 and v_left > 0 order by coalesce(plan.login_id = v_thread.login, false) desc, plan.place limit 1;
			if v_plan is null and v_thread.ahead then
				select plan.place into v_plan from unnest(v_company.logins) with ordinality as plan(login_id, place)
				order by coalesce(plan.login_id = v_thread.login, false) desc, plan.place limit 1; end if;
			if v_plan is not null then
				v_binding := v_company.bindings[v_plan];
				v_open[v_plan] := greatest(0, v_open[v_plan] - 1);
				v_left := v_left - 1;
			end if;
		elsif v_company.owner_user_id is null and v_thread.ahead and v_pulse.owner_user_id = v_thread.payer_user_id then v_binding := v_pulse.claude_binding_id;
		end if;
		continue when v_binding is null or public.qorpera_claude_binding_state(p_profile_id, v_binding) ->> 'state' <> 'ok';
		update public.qorpera_threads set due = v_thread.reason, due_at = clock_timestamp(), due_binding = v_binding, due_by_person = v_thread.by_person, not_begun = case when v_thread.ahead then 0 else not_begun end where id = v_thread.id;
	end loop;
end $$;

create function public.qorpera_threads_pass(p_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare v_profile uuid;
begin
	for v_profile in select company.profile_id from public.qorpera_fill_places_companies as company where company.threads_from is not null
		union select thread.profile_id from public.qorpera_thread_rounds as open join public.qorpera_threads as thread on thread.id = open.thread_id where open.ended_at is null order by 1 loop
		continue when not public.qorpera_fill_places_lock(v_profile);
		-- WHY: this runs in the pass that starts every company's work, so one company's fault must not stop the others.
		begin
			perform public.qorpera_threads_company_pass(v_profile, p_at);
		exception when others then
			raise warning 'The threads of company % were not looked at: % (%)', v_profile, sqlerrm, sqlstate;
		end;
	end loop;
end $$;

create function public.qorpera_thread_round_opens(p_thread_id uuid)
returns boolean language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare
	v_thread public.qorpera_threads%rowtype;
	v_cofounder public.qorpera_company_cofounders%rowtype;
	v_worker public.qorpera_runtime_workers%rowtype;
	v_paid jsonb;
	v_sponsor jsonb;
	v_login uuid;
	v_number integer;
	v_followup text;
	v_home constant jsonb := '{"host":"qorpera","owner":"company","name":"desk","baseBranch":"main"}';
	v_now constant timestamptz := clock_timestamp();
	v_binding uuid;
	v_last public.qorpera_thread_rounds%rowtype;
	v_resumes text;
begin
	select thread.* into v_thread from public.qorpera_threads as thread where thread.id = p_thread_id;
	select cofounder.* into v_cofounder from public.qorpera_company_cofounders as cofounder where cofounder.profile_id = v_thread.profile_id;
	perform public.qorpera_folder_company_enter(v_cofounder.environment_id, v_thread.profile_id, jsonb_build_array(
		jsonb_build_object('rank', 1, 'tbl', 'qorpera_profile_members', 'key', v_thread.profile_id || ':' || v_thread.payer_user_id, 'mode', 'keyshare', 'required', true),
		jsonb_build_object('rank', 2, 'tbl', 'qorpera_profile_staff', 'key', v_thread.profile_id || ':' || v_cofounder.staff_agent_id, 'mode', 'keyshare', 'required', false),
		jsonb_build_object('rank', 3, 'tbl', 'qorpera_staff_execution_authorities', 'key', v_thread.profile_id || ':' || v_cofounder.staff_agent_id, 'mode', 'keyshare', 'required', false))
		|| case when v_thread.worker_id is null then '[]'::jsonb else jsonb_build_array(
			jsonb_build_object('rank', 5, 'tbl', 'qorpera_runtime_workers', 'key', v_thread.worker_id, 'mode', 'nokeyupdate', 'required', true)) end, true);
	if v_thread.worker_id is not null then
		perform 1 from public.qorpera_coding_sessions as session where session.worker_id = v_thread.worker_id for update;
		select worker.* into v_worker from public.qorpera_runtime_workers as worker where worker.id = v_thread.worker_id;
	end if;
	v_paid := public.qorpera_claude_binding_state(v_thread.profile_id, v_thread.due_binding);
	if v_thread.due is null or v_thread.state in ('paused', 'ended') or v_worker.state = 'active' or not public.qorpera_threads_on(v_thread.profile_id)
		or v_paid ->> 'state' <> 'ok' or (v_paid ->> 'owner')::uuid is distinct from v_thread.payer_user_id then
		update public.qorpera_threads set due = null, due_at = null, due_binding = null where id = p_thread_id and due_binding is not distinct from v_thread.due_binding;
		return false;
	end if;
	v_sponsor := public.qorpera_surface_claude_coding(null::public.qorpera_surface_sessions, v_paid, v_worker);
	if v_sponsor ->> 'status' <> 'ok' then raise exception 'Claude cannot run here now: %', v_sponsor ->> 'status' using errcode = '55000'; end if;
	v_login := (v_sponsor ->> 'claudeLoginId')::uuid;
	insert into public.qorpera_coding_repository_grants(environment_id, staff_agent_id, repository, enabled)
	select v_cofounder.environment_id, v_cofounder.staff_agent_id, wanted.repository, true
	from (select v_home as repository union select public.qorpera_thread_repository(surface) from public.qorpera_thread_surfaces(v_thread) as surface) as wanted
	on conflict (environment_id, staff_agent_id, repository) do nothing;
	v_binding := v_thread.due_binding;
	v_thread := public.qorpera_thread_held(p_thread_id);
	if v_thread.due is null or v_thread.due_binding <> v_binding or v_thread.state in ('paused', 'ended') or v_thread.worker_id is distinct from v_worker.id then return false; end if;
	select round.* into v_last from public.qorpera_thread_rounds as round where round.thread_id = v_thread.id and round.began order by round.number desc limit 1;
	v_number := coalesce((select max(round.number) from public.qorpera_thread_rounds as round where round.thread_id = v_thread.id), 0) + 1;
	if v_worker.id is null then
		insert into public.qorpera_runtime_workers(profile_id, environment_id, staff_agent_id, worker_key, species, title, access, revival, dispatch, state, sequence,
			requested_by_user_id, owner_user_id, owner_sponsor_binding_id, owner_sponsor_version, harness, claude_login_id, claude_model, claude_effort, surface_backed)
		values (v_thread.profile_id, v_cofounder.environment_id, v_cofounder.staff_agent_id, 'thread-' || replace(v_thread.id::text, '-', ''), 'coding',
			public.qorpera_surface_utf8_left(regexp_replace(v_thread.name, E'[\\r\\n]+', ' ', 'g'), 180), 'read', 'each', jsonb_build_object('goal', v_thread.goal,
				'definitionOfDone', 'What this round changed is handed in, and a line says what it leaves.', 'context', '', 'sources', '[]'::jsonb, 'followUp', null,
				'authority', 'Work in the checkouts of this thread. What you hand in goes live only on a member''s yes.', 'output', 'Hand in each thing you changed, with what is true now.',
				'cancellation', 'Stop when a member pauses or ends the thread.', 'completion', 'The next round begins with what is new.'),
			'active', 1, v_thread.payer_user_id, v_thread.payer_user_id, (v_sponsor ->> 'bindingId')::uuid, (v_sponsor ->> 'version')::bigint, 'claude-code', v_login,
			v_sponsor ->> 'claudeModel', v_sponsor ->> 'claudeEffort', true) returning * into v_worker;
		insert into public.qorpera_runtime_worker_events(worker_id, sequence, kind, run_id, body) values (v_worker.id, 1, 'dispatched', null, jsonb_build_object('threadId', v_thread.id));
		insert into public.qorpera_coding_sessions(worker_id, profile_id, environment_id, harness, model, workspace_kind, repository, branch, phase)
		values (v_worker.id, v_thread.profile_id, v_cofounder.environment_id, 'claude-code', v_sponsor ->> 'model', 'git_repo', v_home, 'qorpera/coding/' || v_worker.id, 'queued');
		perform public.qorpera_coding_session_queue(v_worker, 'dispatch', null, null);
	else
		v_followup := format('Round %s. %s', v_number, case v_thread.due when 'answer' then 'Your question has an answer.' when 'words' then 'Somebody wrote to you.'
			when 'sent_back' then 'Something you handed in came back.' when 'cut_off' then 'The last round was cut off.' else 'Go on.' end);
		update public.qorpera_runtime_workers set state = 'active', sequence = sequence + 1, occurrence_id = null, result = null, reported_at = null, completion_state = 'none',
			completion_occurrence_id = null, requested_by_user_id = v_thread.payer_user_id, owner_user_id = v_thread.payer_user_id,
			owner_sponsor_binding_id = (v_sponsor ->> 'bindingId')::uuid, owner_sponsor_version = (v_sponsor ->> 'version')::bigint, harness = 'claude-code', claude_login_id = v_login,
			claude_model = v_sponsor ->> 'claudeModel', claude_effort = v_sponsor ->> 'claudeEffort',
			dispatch = dispatch || jsonb_build_object('goal', v_thread.goal, 'followUp', v_followup), updated_at = v_now
		where id = v_worker.id returning * into v_worker;
		insert into public.qorpera_runtime_worker_events(worker_id, sequence, kind, run_id, body)
		values (v_worker.id, v_worker.sequence, 'followup', null, jsonb_build_object('text', v_followup, 'threadId', v_thread.id));
		update public.qorpera_coding_sessions set model = v_sponsor ->> 'model' where worker_id = v_worker.id;
		perform public.qorpera_coding_session_queue(v_worker, 'followup', null, v_followup);
	end if;
	v_resumes := case when v_thread.conversation_login = public.qorpera_claude_login_now(v_login)
		and (v_thread.carries = 'always' or v_thread.due in ('answer', 'cut_off') or v_last.ended_as in ('stopped', 'failed') or exists (select 1 from public.qorpera_thread_hand_ins as piece
			where piece.thread_id = v_thread.id and piece.state in ('asked', 'refused', 'trying', 'sent_back'))) then v_thread.conversation_id end;
	insert into public.qorpera_thread_rounds(thread_id, number, worker_id, turn, reason, by_person, resumes, resumes_from, started_at)
	values (v_thread.id, v_number, v_worker.id, v_worker.sequence, v_thread.due, v_thread.due_by_person, v_resumes, case when v_resumes is not null then (select max(earlier.number)
		from public.qorpera_thread_rounds as earlier where earlier.thread_id = v_thread.id and earlier.began and (earlier.asked_at is not null or earlier.leaves is not null)) end, v_now);
	update public.qorpera_threads set worker_id = v_worker.id, due = null, due_at = null, due_binding = null, rests_until = null, doing = null, stopped_by = null where id = v_thread.id;
	return true;
end $$;

create function public.qorpera_threads_open(p_owner text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_thread record;
begin
	for v_thread in select thread.id, thread.due_binding from public.qorpera_threads as thread join public.qorpera_company_cofounders as cofounder on cofounder.profile_id = thread.profile_id
		join public.qorpera_coding_executors as executor on executor.environment_id = cofounder.environment_id and executor.enabled and executor.owner = p_owner
			and 'claude-code' = any (executor.harnesses)
		where thread.due is not null order by thread.due_by_person desc, thread.due_at, thread.id limit 4 loop
		begin
			perform public.qorpera_thread_round_opens(v_thread.id);
			return true;
		exception when lock_not_available or deadlock_detected then continue;
		when others then
			raise warning 'Thread % could not begin a round: % (%)', v_thread.id, sqlerrm, sqlstate;
			perform public.qorpera_thread_not_started(v_thread.id, sqlerrm, public.qorpera_binding_claude_login(v_thread.due_binding), clock_timestamp());
			return true;
		end;
	end loop;
	return false;
end $$;
create trigger qorpera_threads_due_wakes after update of due on public.qorpera_threads
	for each row when (new.due is not null and old.due is null) execute function public.qorpera_wake_coding_executors_internal();

create function public.qorpera_thread_same_goal(p_profile_id uuid, p_except uuid, p_goal text, p_at timestamptz)
returns public.qorpera_threads language sql stable security definer set search_path = '' as $$
	select thread from public.qorpera_threads as thread where thread.profile_id = p_profile_id and thread.id is distinct from p_except
		and public.qorpera_same_words(thread.goal, p_goal) and (thread.state <> 'ended' or thread.changed_at > p_at - interval '30 days')
	order by thread.number limit 1
$$;

create function public.qorpera_threads_payer(p_profile_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select pulse.owner_user_id from public.qorpera_surface_automations as pulse where pulse.profile_id = p_profile_id and pulse.key = 'cofounder-pulse'
		and pulse.target_surface_slug is null and pulse.claude_binding_id is not null and public.qorpera_binding_plan(pulse.claude_binding_id) is not null
$$;

create function public.qorpera_thread_line(p_text text, p_key text, p_chars integer, p_needed boolean default true)
returns text language sql immutable set search_path = '' as $$
	select public.qorpera_thread_text(jsonb_build_object(p_key, regexp_replace(p_text, '\s+', ' ', 'g')), p_key, p_chars, p_needed)
$$;

create function public.qorpera_thread_begins(p_profile_id uuid, p_payer uuid, p_started_by text, p_goal text, p_name text, p_client_id uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
	v_id uuid;
	v_same public.qorpera_threads%rowtype;
	v_goal constant text := public.qorpera_thread_line(p_goal, 'goal', 300);
	v_name text := public.qorpera_thread_line(p_name, 'name', 60, false);
begin
	perform 1 from public.qorpera_fill_places_companies as company where company.profile_id = p_profile_id and company.threads_from is not null for no key update;
	if not found then raise exception 'Threads are off in this company' using errcode = '55000'; end if;
	v_same := public.qorpera_thread_same_goal(p_profile_id, null, v_goal, clock_timestamp());
	if v_same.id is not null then raise exception 'Thread %, %, has that goal already', v_same.number, v_same.name using errcode = '23505'; end if;
	if (select count(*) >= 50 from public.qorpera_threads as thread where thread.profile_id = p_profile_id and thread.state <> 'ended') then
		raise exception 'A company has at most fifty threads that have not ended' using errcode = '54000'; end if;
	v_name := coalesce(v_name, case when char_length(v_goal) <= 60 then v_goal else left(regexp_replace(left(v_goal, 59), '\s+\S*$', ''), 59) || '…' end);
	insert into public.qorpera_threads(profile_id, number, client_id, payer_user_id, started_by, name, goal)
	select p_profile_id, coalesce(max(thread.number), 0) + 1, p_client_id, p_payer, left(p_started_by, 160), v_name, v_goal
	from public.qorpera_threads as thread where thread.profile_id = p_profile_id returning id into v_id;
	insert into public.qorpera_thread_memory_keys(thread_id) values (v_id);
	return v_id;
end $$;

create function public.qorpera_thread_is_open(p_thread public.qorpera_threads)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_thread_rounds as round join public.qorpera_coding_session_turns as turn on turn.worker_id = round.worker_id and turn.sequence = round.turn
		where round.thread_id = p_thread.id and round.ended_at is null and turn.outcome is null)
$$;

create function public.qorpera_thread_needs_you(p_thread public.qorpera_threads, p_user_id uuid)
returns integer language sql stable security definer set search_path = '' as $$
	select case when exists (select 1 from public.qorpera_profile_members as member where member.profile_id = p_thread.profile_id and member.user_id = p_user_id and member.role <> 'viewer')
			then (select count(*) from public.qorpera_thread_hand_ins as hand_in where hand_in.thread_id = p_thread.id and hand_in.state = 'waiting')::integer else 0 end
		+ case when p_thread.payer_user_id = p_user_id and p_thread.state <> 'ended' and public.qorpera_thread_open_question(p_thread.id) is not null then 1 else 0 end
$$;

create function public.qorpera_threads_wait_for_a_yes(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_thread_hand_ins as hand_in join public.qorpera_threads as thread on thread.id = hand_in.thread_id
		where thread.profile_id = p_profile_id and hand_in.state = 'waiting')
$$;

create function public.qorpera_thread_cannot_work(p_thread public.qorpera_threads, p_at timestamptz)
returns text language plpgsql stable security definer set search_path = '' as $$
declare v_company record; v_paid jsonb; v_ready boolean; v_resets timestamptz; v_room text;
begin
	if not public.qorpera_threads_on(p_thread.profile_id) then return 'Threads are switched off in this company.'; end if;
	if public.qorpera_surface_company_paused(p_thread.profile_id) then return 'The company is paused.'; end if;
	if public.qorpera_company_at_zero(p_thread.profile_id, p_at) then return 'The company has no computer hours left.'; end if;
	select company.* into v_company from public.qorpera_filled_company(p_thread.profile_id, p_at) as company;
	if v_company.owner_user_id is null then
		select jsonb_build_array(public.qorpera_claude_binding_state(p_thread.profile_id, pulse.claude_binding_id)) into v_paid from public.qorpera_surface_automations as pulse
		where pulse.profile_id = p_thread.profile_id and pulse.key = 'cofounder-pulse' and pulse.target_surface_slug is null and pulse.claude_binding_id is not null;
	elsif v_company.owner_user_id <> p_thread.payer_user_id then
		return p_thread.started_by || '''s Claude plan does not pay for the company''s own work now, so this thread only answers.';
	else
		select jsonb_agg(public.qorpera_claude_binding_state(p_thread.profile_id, plan.binding_id)) into v_paid from unnest(v_company.bindings) as plan(binding_id);
	end if;
	select bool_or(plan.value ->> 'state' = 'ok'), min((plan.value ->> 'resetsAt')::timestamptz) into v_ready, v_resets from jsonb_array_elements(coalesce(v_paid, '[]')) as plan(value);
	if v_ready is not true then
		return case when v_paid @> '[{"state":"used_up"}]' then 'The Claude plan that pays is used up' || coalesce(' until ' || to_char(v_resets at time zone 'UTC', 'FMDD Mon HH24:MI') || ' UTC', '') || '.'
			when v_paid @> '[{"state":"sign_in"}]' then 'The Claude plan that pays needs somebody to sign in again.' else 'No Claude plan can pay for this company''s own work right now.' end; end if;
	if coalesce(v_company.places, 0) = 0 then
		select room.why into v_room from public.qorpera_plan_rooms as room join public.qorpera_plan_shares as share on share.id = room.share_id
		where share.profile_id = p_thread.profile_id and room.hour <= p_at order by room.hour desc limit 1;
		return case v_room when 'share_used' then 'The company has used its share of the Claude plan for now.' when 'plan_used' then 'The Claude plan that pays is used up for now.'
			when 'model_used' then 'The Claude plan that pays is used up for now.' else 'Nobody knows yet how much of the Claude plan is left.' end;
	end if;
	return null;
end $$;

create function public.qorpera_thread_waits_for(p_thread_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select 'Waits for a yes: ' || string_agg(format('"%s"%s since %s UTC', left(piece.title, 120), case when piece.parts > 1 then ' and ' || piece.parts - 1 || ' before it' else '' end,
		to_char(piece.since at time zone 'UTC', 'FMDD Mon HH24:MI')), '; ' order by piece.since) || '.'
	from (select hand_in.title, public.qorpera_thread_held_count(hand_in.held) as parts, coalesce((hand_in.held -> 0 ->> 'at')::timestamptz, hand_in.told_at) as since
		from public.qorpera_thread_hand_ins as hand_in where hand_in.thread_id = p_thread_id and hand_in.state = 'waiting' order by since limit 8) as piece
$$;

create function public.qorpera_thread_waits_word(p_thread public.qorpera_threads)
returns text language sql stable security definer set search_path = '' as $$
	select 'This round moved nothing. ' || coalesce(public.qorpera_thread_waits_for(p_thread.id), '') || coalesce(' New things in ' || (select string_agg(distinct surface.slug, ' and ')
			from public.qorpera_thread_hand_ins as piece join public.qorpera_surfaces as surface on surface.id = piece.surface_id
			join public.qorpera_fill_places_companies as company on company.profile_id = p_thread.profile_id
			where piece.thread_id = p_thread.id and piece.state = 'waiting' and public.qorpera_thread_ahead(piece) >= company.threads_ahead)
			|| ' are at their limit: more of them there move nothing until somebody has answered. Only that is at its limit.', ' You may still build new things ahead of that yes.')
		|| ' All other work toward your goal needs no yes and is welcome: read, compare, answer letters, find out what is not so, try what others have made.'
		|| ' After three rounds in a row that moved nothing you stand until somebody has answered.'
$$;

create function public.qorpera_thread_clock(p_time timestamptz, p_now timestamptz)
returns text language sql immutable set search_path = '' as $$
	select to_char(p_time at time zone 'UTC', case when (p_time at time zone 'UTC')::date = (p_now at time zone 'UTC')::date then 'HH24:MI' else 'FMDD Mon HH24:MI' end) || ' UTC'
$$;

create function public.qorpera_thread_now(p_thread public.qorpera_threads, out now text, out why text)
language plpgsql stable security definer set search_path = '' as $$
declare
	v_at constant timestamptz := clock_timestamp();
	v_open constant boolean := public.qorpera_thread_is_open(p_thread);
	v_since timestamptz := p_thread.due_at;
begin
	why := case when p_thread.state in ('back', 'ended') then p_thread.why end;
	if p_thread.state in ('paused', 'ended') then
		now := case when v_open then 'stopping' else p_thread.state end;
		return;
	end if;
	if v_open then
		select round.started_at into v_since from public.qorpera_thread_rounds as round join public.qorpera_coding_sessions as session on session.worker_id = round.worker_id
		where round.thread_id = p_thread.id and round.ended_at is null and session.phase in ('queued', 'input_ready', 'preparing');
		if not found then
			now := 'working';
			why := null;
			return;
		end if;
	end if;
	if v_open or p_thread.due is not null then
		why := coalesce(public.qorpera_thread_cannot_work(p_thread, v_at), case when v_since < v_at - interval '15 minutes' then 'No machine has taken its turn yet.' end);
		now := case when why is null then 'next' else 'stopped' end;
	elsif p_thread.not_begun > 0 then
		now := 'stopped';
		why := coalesce(public.qorpera_thread_cannot_work(p_thread, v_at), format('Could not start since %s: %s. Tries again %s.', public.qorpera_thread_clock(p_thread.not_begun_since, v_at), rtrim(p_thread.trouble, '. '),
			case when p_thread.rests_until > v_at then 'at ' || public.qorpera_thread_clock(p_thread.rests_until, v_at) else 'as soon as there is a place' end));
	elsif public.qorpera_thread_is_tried(p_thread.id, v_at) then
		now := 'being_tried';
		why := case when not exists (select 1 from public.qorpera_surface_sessions as own join public.qorpera_surface_sessions as stranger on stranger.tries_session_id = own.id
			join public.qorpera_coding_sessions as coding on coding.worker_id = stranger.worker_id and coding.phase in ('preparing', 'running', 'publishing')
			where own.thread_id = p_thread.id) then public.qorpera_thread_cannot_work(p_thread, v_at) end;
	elsif p_thread.state = 'back' then now := 'back';
	elsif p_thread.trouble is not null then
		now := 'stopped';
		why := coalesce(public.qorpera_thread_cannot_work(p_thread, v_at), p_thread.trouble);
	elsif p_thread.rests_until > v_at then
		select question.says into why from public.qorpera_thread_entries as question where question.thread_id = p_thread.id and question.ask_id = public.qorpera_thread_open_question(p_thread.id);
		if found then now := 'needs_you'; end if;
		if p_thread.waited > 0 then
			now := 'needs_you';
			why := coalesce(why || ' ', '') || coalesce(public.qorpera_thread_waits_for(p_thread.id), '') || case when isfinite(p_thread.rests_until) then '' else ' It stands until somebody has answered.' end;
		end if;
		if now = 'needs_you' then return; end if;
		now := 'rests';
		why := case when p_thread.empty > 1 then p_thread.empty || ' rounds in a row moved nothing.' else 'The last round moved nothing.' end;
	else
		why := public.qorpera_thread_cannot_work(p_thread, v_at);
		if why is not null then now := 'stopped'; return; end if;
		select question.says into why from public.qorpera_thread_entries as question where question.thread_id = p_thread.id and question.ask_id = public.qorpera_thread_open_question(p_thread.id);
		if found then now := 'needs_you'; return; end if;
		if public.qorpera_threads_care_waits(p_thread.profile_id, v_at) then
			now := 'waits_for_place';
			why := 'The nightly copy of the company''s files comes first.';
			return;
		end if;
		now := case when (select company.free from public.qorpera_filled_company(p_thread.profile_id, v_at) as company) > 0 then 'next' else 'waits_for_place' end;
	end if;
end $$;

create function public.qorpera_thread_summary(p_thread public.qorpera_threads, p_user_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('threadId', p_thread.id, 'number', p_thread.number, 'name', p_thread.name, 'goal', p_thread.goal, 'sign', p_thread.sign, 'state', p_thread.state,
		'now', standing.now, 'nowWhy', standing.why, 'doing', case when standing.now in ('working', 'stopping') then p_thread.doing end,
		'round', coalesce((select max(round.number) from public.qorpera_thread_rounds as round where round.thread_id = p_thread.id), 0), 'carries', p_thread.carries,
		'restsUntil', case when p_thread.rests_until > clock_timestamp() and isfinite(p_thread.rests_until) then public.qorpera_thread_time(p_thread.rests_until) end,
		'needsYou', public.qorpera_thread_needs_you(p_thread, p_user_id), 'startedBy', p_thread.started_by, 'changedAt', public.qorpera_thread_time(p_thread.changed_at))
	from public.qorpera_thread_now(p_thread) as standing
$$;

create function public.qorpera_thread_entry(p_entry public.qorpera_thread_entries)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('seq', p_entry.seq, 'at', public.qorpera_thread_time(p_entry.at), 'round', p_entry.round, 'kind', p_entry.kind,
		'from', public.qorpera_thread_speaker(p_entry), 'says', p_entry.says, 'handInId', p_entry.hand_in_id, 'about', p_entry.about,
		'question', case when p_entry.ask_id is not null then jsonb_build_object('askId', p_entry.ask_id, 'options', coalesce(p_entry.options, '[]'),
			'answeredBy', (select min(answer.seq) from public.qorpera_thread_entries as answer where answer.answers = p_entry.ask_id)) end,
		'found', (select jsonb_build_object('says', finding.says, 'part', finding.part, 'saw', finding.saw, 'looked', case when finding.same is not null
			then jsonb_build_object('same', finding.same, 'saw', coalesce(finding.stranger_saw, '')) end) from public.qorpera_to_prove_findings as finding where finding.id = p_entry.finding_id))
$$;

create function public.qorpera_read_threads(p_profile_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_user constant uuid := public.qorpera_assert_surface_member(p_profile_id, false); v_on constant boolean := public.qorpera_threads_on(p_profile_id);
begin
	return jsonb_build_object('schema', 'qorpera.threads/v1', 'on', v_on, 'mayStart', v_on and coalesce(public.qorpera_threads_payer(p_profile_id) = v_user, false),
		'places', jsonb_build_object('places', (select company.places from public.qorpera_filled_company(p_profile_id, clock_timestamp()) as company),
			'atWork', (select count(*) from public.qorpera_threads as thread where thread.profile_id = p_profile_id and (thread.due is not null or public.qorpera_thread_is_open(thread)))
				+ (select count(*) from public.qorpera_surface_sessions as own join public.qorpera_surface_sessions as stranger on stranger.tries_session_id = own.id and stranger.state in ('queued', 'running')
					where own.profile_id = p_profile_id and own.thread_id is not null),
			'waiting', (select count(*) from public.qorpera_threads as thread cross join lateral public.qorpera_thread_now(thread) as standing
				where thread.profile_id = p_profile_id and standing.now = 'waits_for_place')),
		'threads', (select coalesce(jsonb_agg(public.qorpera_thread_summary(thread, v_user) order by thread.state = 'ended', thread.number), '[]') from public.qorpera_threads as thread
			where thread.profile_id = p_profile_id and (thread.state <> 'ended' or thread.changed_at > clock_timestamp() - interval '30 days')));
end $$;

create function public.qorpera_read_thread(p_thread_id uuid, p_before bigint default null, p_limit integer default 50)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
	v_thread public.qorpera_threads%rowtype;
	v_user uuid;
	v_may_not text;
	v_editor boolean;
	v_entries jsonb;
	v_first bigint;
begin
	select thread.* into v_thread from public.qorpera_threads as thread where thread.id = p_thread_id;
	if not found then raise exception 'There is no such thread' using errcode = 'P0002'; end if;
	v_user := public.qorpera_assert_surface_member(v_thread.profile_id, false);
	select member.role <> 'viewer' into v_editor from public.qorpera_profile_members as member where member.profile_id = v_thread.profile_id and member.user_id = v_user;
	v_may_not := case when v_thread.state = 'ended' then 'ended' when not v_editor then 'reader' when v_thread.payer_user_id <> v_user then 'another_pays' end;
	select jsonb_agg(public.qorpera_thread_entry(page) order by page.seq), min(page.seq) into v_entries, v_first from (select entry.* from public.qorpera_thread_entries as entry
		where entry.thread_id = p_thread_id and entry.seq < coalesce(p_before, 9223372036854775807) order by entry.seq desc limit greatest(1, least(100, coalesce(p_limit, 50)))) as page;
	return jsonb_build_object('schema', 'qorpera.thread/v1', 'thread', public.qorpera_thread_summary(v_thread, v_user), 'entries', coalesce(v_entries, '[]'),
		'before', (select v_first where exists (select 1 from public.qorpera_thread_entries as earlier where earlier.thread_id = p_thread_id and earlier.seq < v_first)),
		'heardTo', v_thread.heard_to,
		'handIns', (select coalesce(jsonb_agg(jsonb_build_object('handInId', hand_in.id, 'thing', jsonb_build_object('surfaceId', surface.id, 'slug', surface.slug, 'title', left(surface.title, 160)),
				'sessionId', hand_in.session_id, 'changeId', hand_in.change_id, 'round', hand_in.round, 'state', hand_in.state, 'title', hand_in.title, 'summary', hand_in.summary, 'says', hand_in.says,
				'holds', (select coalesce(jsonb_agg(jsonb_build_object('headSha', part.value ->> 'headSha', 'title', part.value ->> 'title') order by part.place), '[]') from jsonb_array_elements(hand_in.held) with ordinality as part(value, place)),
				'tried', (select jsonb_build_object('worked', stranger.checks_summary ->> 'status' = 'passed', 'saw', coalesce(stranger.checks_summary ->> 'summary', ''))
					from public.qorpera_surface_sessions as stranger where stranger.tries_session_id = hand_in.session_id and stranger.checks_summary ->> 'status' in ('passed', 'failed')
						and stranger.to_prove_id = (select own.to_prove_id from public.qorpera_surface_sessions as own where own.id = hand_in.session_id) and not stranger.origin_ref ? 'looksAt'
						and hand_in.state not in ('asked', 'trying') order by stranger.created_at desc limit 1),
				'mayDecide', hand_in.state = 'waiting' and v_editor, 'askedAt', public.qorpera_thread_time(hand_in.asked_at), 'changedAt', public.qorpera_thread_time(hand_in.changed_at))
			order by hand_in.asked_at desc, hand_in.id), '[]')
			from (select every.* from public.qorpera_thread_hand_ins as every where every.thread_id = p_thread_id order by every.asked_at desc, every.id limit 50) as hand_in
			join public.qorpera_surfaces as surface on surface.id = hand_in.surface_id),
		'mayWrite', v_may_not is null, 'mayNotWrite', v_may_not);
end $$;

create function public.qorpera_threads_member_name(p_profile_id uuid, p_user_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select left(coalesce((select coalesce(nullif(btrim(member.display_name), ''), nullif(split_part(member.email, '@', 1), '')) from public.qorpera_profile_members as member
		where member.profile_id = p_profile_id and member.user_id = p_user_id), 'A member'), 160)
$$;

create function public.qorpera_start_thread(p_profile_id uuid, p_client_id uuid, p_goal text, p_name text default null)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_user constant uuid := public.qorpera_assert_surface_member(p_profile_id, true); v_thread public.qorpera_threads%rowtype; v_id uuid;
begin
	perform 1 from public.qorpera_fill_places_companies as company where company.profile_id = p_profile_id for no key update;
	select thread.* into v_thread from public.qorpera_threads as thread where thread.profile_id = p_profile_id and thread.client_id = p_client_id;
	if not found then
		if p_client_id is null then raise exception 'A new thread needs a client id' using errcode = '22023'; end if;
		if public.qorpera_threads_payer(p_profile_id) is distinct from v_user then
			raise exception 'Only the member whose Claude plan pays for this company''s own work starts a thread' using errcode = '42501'; end if;
		v_id := public.qorpera_thread_begins(p_profile_id, v_user, public.qorpera_threads_member_name(p_profile_id, v_user), p_goal, p_name, p_client_id);
		select thread.* into v_thread from public.qorpera_threads as thread where thread.id = v_id;
	end if;
	return public.qorpera_thread_summary(v_thread, v_user);
end $$;

create function public.qorpera_write_in_thread(p_thread_id uuid, p_client_id uuid, p_says text, p_answers uuid default null, p_hand_in_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_thread public.qorpera_threads%rowtype; v_user uuid; v_entry public.qorpera_thread_entries%rowtype; v_seq bigint;
begin
	select thread.* into v_thread from public.qorpera_threads as thread where thread.id = p_thread_id;
	if not found then raise exception 'There is no such thread' using errcode = 'P0002'; end if;
	v_user := public.qorpera_assert_surface_member(v_thread.profile_id, true);
	if v_thread.payer_user_id <> v_user then raise exception 'Only the member whose plan pays for this thread writes in it' using errcode = '42501'; end if;
	v_thread := public.qorpera_thread_held(p_thread_id);
	v_seq := (public.qorpera_thread_answered(p_thread_id, 'writes', p_client_id::text) #>> '{}')::bigint;
	if v_seq is null then
		if v_thread.state = 'ended' then raise exception 'This thread has ended' using errcode = '55000'; end if;
		if p_hand_in_id is not null and not exists (select 1 from public.qorpera_thread_hand_ins as hand_in where hand_in.id = p_hand_in_id and hand_in.thread_id = p_thread_id)
			or p_answers is not null and not exists (select 1 from public.qorpera_thread_entries as question where question.ask_id = p_answers and question.thread_id = p_thread_id) then
			raise exception 'That does not belong to this thread' using errcode = '22023'; end if;
		v_seq := public.qorpera_thread_adds(p_thread_id, jsonb_build_object('kind', 'said', 'from_kind', 'member', 'from_user_id', v_user, 'from_name', public.qorpera_threads_member_name(v_thread.profile_id, v_user),
			'says', public.qorpera_thread_text(jsonb_build_object('says', p_says), 'says', 16000), 'word', true, 'wakes', true, 'answers', p_answers, 'hand_in_id', p_hand_in_id));
		perform public.qorpera_thread_answers_with(p_thread_id, 'writes', p_client_id::text, to_jsonb(v_seq));
	end if;
	select entry.* into v_entry from public.qorpera_thread_entries as entry where entry.thread_id = p_thread_id and entry.seq = v_seq;
	return public.qorpera_thread_entry(v_entry);
end $$;

create function public.qorpera_thread_drops(p_hand_in public.qorpera_thread_hand_ins, p_why text)
returns void language plpgsql security definer set search_path = '' as $$
begin
	-- WHY: the link to a stranger at work is cut first, so that one who is sent home says nothing about the hand-in.
	update public.qorpera_surface_sessions set state = 'needs_input', verification_request_id = null, updated_at = clock_timestamp()
	where id = p_hand_in.session_id and verification_request_id is not null;
	perform public.qorpera_thread_hand_in_says(p_hand_in, 'dropped', 'dropped', p_why, true, false);
	update public.qorpera_surface_changes set status = 'discarded', resolved_at = clock_timestamp() where id = p_hand_in.change_id and status in ('staged', 'conflicted');
	update public.qorpera_surface_sessions set state = 'discarded', question = null, closed_at = clock_timestamp(), updated_at = clock_timestamp()
	where id = p_hand_in.session_id and state not in ('completed', 'discarded');
end $$;

create function public.qorpera_change_thread(p_thread_id uuid, p_change jsonb)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare
	v_thread public.qorpera_threads%rowtype;
	v_same public.qorpera_threads%rowtype;
	v_user uuid;
	v_state constant text := p_change ->> 'state';
	v_name constant text := public.qorpera_thread_line(p_change ->> 'name', 'name', 60, false);
	v_goal constant text := public.qorpera_thread_line(p_change ->> 'goal', 'goal', 300, false);
	v_carries constant text := p_change ->> 'carries';
	v_now constant timestamptz := clock_timestamp();
begin
	select thread.* into v_thread from public.qorpera_threads as thread where thread.id = p_thread_id;
	if not found then raise exception 'There is no such thread' using errcode = 'P0002'; end if;
	v_user := public.qorpera_assert_surface_member(v_thread.profile_id, true);
	if jsonb_typeof(p_change) is distinct from 'object' or p_change = '{}' or p_change - array['name', 'goal', 'carries', 'state'] <> '{}'
		or v_state is not null and v_state not in ('at_work', 'paused', 'ended') or v_carries is not null and v_carries not in ('piece', 'always') then
		raise exception 'A change is name, goal, carries or state' using errcode = '22023'; end if;
	if v_thread.payer_user_id <> v_user and not (p_change - 'state' = '{}' and v_state in ('paused', 'ended') and exists (select 1 from public.qorpera_profile_members as member
		where member.profile_id = v_thread.profile_id and member.user_id = v_user and member.role = 'owner')) then
		raise exception 'Only the member whose plan pays for this thread changes it; an owner may pause or end it' using errcode = '42501'; end if;
	v_thread := case when v_state = 'ended' then public.qorpera_thread_held_with_work(p_thread_id) else public.qorpera_thread_held(p_thread_id) end;
	if v_thread.state = 'ended' then raise exception 'This thread has ended' using errcode = '55000'; end if;
	v_same := public.qorpera_thread_same_goal(v_thread.profile_id, v_thread.id, v_goal, v_now);
	if v_goal is not null and v_same.id is not null then raise exception 'Thread %, %, has that goal already', v_same.number, v_same.name using errcode = '23505'; end if;
	if v_state = 'ended' then
		perform public.qorpera_thread_drops(hand_in, '"' || hand_in.title || '" was dropped, because the thread ended before it was done.') from public.qorpera_thread_hand_ins as hand_in
		where hand_in.thread_id = p_thread_id and hand_in.state in ('asked', 'refused', 'trying', 'sent_back');
	end if;
	update public.qorpera_threads set name = coalesce(v_name, name), goal = coalesce(v_goal, goal), carries = coalesce(v_carries, carries), changed_at = v_now,
		sign = case when v_goal is null or public.qorpera_same_words(v_goal, goal) then sign end,
		state = coalesce(v_state, case when state = 'back' and v_goal is not null then 'at_work' end, state),
		stopped_by = case when v_state in ('paused', 'ended') then public.qorpera_threads_member_name(v_thread.profile_id, v_user) else stopped_by end,
		why = case when v_state = 'ended' then public.qorpera_threads_member_name(v_thread.profile_id, v_user) || ' ended it.' when v_state is null and v_goal is null then why end,
		due = case when v_state in ('paused', 'ended') then null else due end, due_at = case when v_state in ('paused', 'ended') then null else due_at end,
		due_binding = case when v_state in ('paused', 'ended') then null else due_binding end,
		empty = case when v_goal is not null or v_state = 'at_work' then 0 else empty end, waited = case when v_goal is not null or v_state = 'at_work' then 0 else waited end, failed = case when v_goal is not null or v_state = 'at_work' then 0 else failed end,
		not_begun = case when v_goal is not null or v_state = 'at_work' then 0 else not_begun end,
		stood_still = stood_still and v_goal is null and v_state is distinct from 'at_work', trouble = case when v_goal is null and v_state is distinct from 'at_work' then trouble end,
		rests_until = case when v_goal is null and v_state is distinct from 'at_work' then rests_until end
	where id = p_thread_id;
	if v_goal is not null then
		perform public.qorpera_thread_adds(p_thread_id, jsonb_build_object('kind', 'goal_changed', 'from_kind', 'member', 'from_user_id', v_user, 'from_name', public.qorpera_threads_member_name(v_thread.profile_id, v_user),
			'says', 'What you care about has changed. It is now: ' || v_goal, 'word', true, 'wakes', true)); end if;
	select thread.* into v_thread from public.qorpera_threads as thread where thread.id = p_thread_id;
	return public.qorpera_thread_summary(v_thread, v_user);
end $$;

create function public.qorpera_refuse_hand_in(p_hand_in_id uuid, p_shown jsonb, p_may_come_back text[] default '{}', p_reason text default null)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_hand_in public.qorpera_thread_hand_ins%rowtype; v_profile uuid; v_back constant text[] := coalesce(p_may_come_back, '{}');
begin
	select hand_in.* into v_hand_in from public.qorpera_thread_hand_ins as hand_in where hand_in.id = p_hand_in_id;
	select thread.profile_id into v_profile from public.qorpera_threads as thread where thread.id = v_hand_in.thread_id;
	if v_profile is null then raise exception 'There is no such hand-in' using errcode = 'P0002'; end if;
	perform public.qorpera_assert_surface_member(v_profile, true);
	perform public.qorpera_thread_held_with_work(v_hand_in.thread_id, v_hand_in.surface_id);
	select hand_in.* into v_hand_in from public.qorpera_thread_hand_ins as hand_in where hand_in.id = p_hand_in_id;
	if v_hand_in.state <> 'waiting' or p_shown is distinct from (select jsonb_object_agg(change.id, change.head_sha) from public.qorpera_surface_changes as change
		where change.session_id = v_hand_in.session_id and change.status in ('staged', 'merging', 'conflicted')) then
		raise exception 'This work has changed since it was shown' using errcode = '55000', detail = 'changed'; end if;
	if exists (select 1 from unnest(v_back) as asked(sha) where not v_hand_in.held @> jsonb_build_array(jsonb_build_object('headSha', asked.sha)))
		or jsonb_array_length(v_hand_in.held) > 0 and not exists (select 1 from jsonb_array_elements(v_hand_in.held) as part(value) where part.value ->> 'headSha' <> all (v_back)) then
		raise exception 'What may come back is some of what it holds, and not all of it' using errcode = '22023'; end if;
	update public.qorpera_thread_hand_ins set back = v_back where id = p_hand_in_id;
	perform public.qorpera_discard_surface_session(v_hand_in.session_id, p_reason);
	return jsonb_build_object('handInId', p_hand_in_id, 'state', 'dropped');
end $$;

create function public.qorpera_company_threads(p_binding jsonb, p_request jsonb)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_run constant public.qorpera_execution_runs := public.qorpera_native_tool_locked_run(p_binding);
	v_self public.qorpera_threads%rowtype;
	v_to public.qorpera_threads%rowtype;
begin
	select thread.* into v_self from public.qorpera_threads as thread where thread.worker_id = (public.qorpera_run_worker(v_run.id)).id;
	if v_self.id is null and (v_run.audience_kind is distinct from 'company' or (public.qorpera_run_worker(v_run.id)).id is not null or not exists (
		select 1 from public.qorpera_company_cofounders as cofounder where cofounder.profile_id = v_run.profile_id and cofounder.staff_agent_id = v_run.staff_agent_id)) then
		raise exception 'Only the Co-Founder''s company run and the threads themselves see the threads' using errcode = '42501'; end if;
	if not public.qorpera_threads_on(v_run.profile_id) then return public.qorpera_thread_refuses('not_allowed', 'This company has no threads.'); end if;
	if p_request ->> 'action' = 'tell' then
		if v_self.id is not null then return public.qorpera_thread_refuses('not_allowed', 'Use tell_thread for that.'); end if;
		select thread.* into v_to from public.qorpera_threads as thread where thread.profile_id = v_run.profile_id and thread.number = (p_request ->> 'number')::integer;
		if not found then return public.qorpera_thread_refuses('no_such_thread', 'There is no thread with that number.'); end if;
		v_to := public.qorpera_thread_held(v_to.id);
		if public.qorpera_thread_answered(v_to.id, 'company_tells', p_request ->> 'key') is null then
		if v_to.state = 'ended' then return public.qorpera_thread_refuses('ended', format('%s has ended and hears nothing any more.', v_to.name)); end if;
		perform public.qorpera_thread_answers_with(v_to.id, 'company_tells', p_request ->> 'key', 'true');
		perform public.qorpera_thread_adds(v_to.id, jsonb_build_object('kind', 'told', 'from_kind', 'agent', 'from_name', coalesce((select left(staff.display_name, 160)
			from public.qorpera_profile_staff as staff where staff.profile_id = v_run.profile_id and staff.staff_agent_id = v_run.staff_agent_id), 'The Co-Founder'),
			'says', public.qorpera_thread_text(p_request, 'says', 2000), 'word', true,
			'wakes', coalesce(v_to.payer_user_id = public.qorpera_claude_binding_owner(v_run.sponsor_binding_id), false)));
		end if;
	elsif p_request ->> 'action' is distinct from 'read' then raise exception 'action is read or tell' using errcode = '22023';
	end if;
	return jsonb_build_object('threads', (select coalesce(jsonb_agg(public.qorpera_thread_summary(thread, thread.payer_user_id) order by thread.number), '[]') from public.qorpera_threads as thread
		where thread.profile_id = v_run.profile_id and thread.state <> 'ended'));
end $$;

create function public.qorpera_thread_found_false(p_binding jsonb, p_found jsonb)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
	v_thread public.qorpera_threads%rowtype := public.qorpera_thread_of_turn(p_binding);
	v_answer jsonb;
	v_says constant text := public.qorpera_thread_text(p_found, 'says', 160);
	v_part constant text := public.qorpera_thread_text(p_found, 'part', 160);
	v_saw constant text := public.qorpera_thread_text(p_found, 'saw', 500);
	v_repeat constant text := public.qorpera_thread_text(p_found, 'repeat', 300);
	v_thing constant text := lower(public.qorpera_thread_text(p_found, 'thing', 160, false));
	v_held public.qorpera_thread_hand_ins%rowtype;
	v_surface public.qorpera_surfaces%rowtype;
	v_worker public.qorpera_runtime_workers%rowtype;
	v_session public.qorpera_surface_sessions%rowtype;
	v_entry public.qorpera_to_prove%rowtype;
	v_finding uuid;
begin
	select hand_in.* into v_held from public.qorpera_thread_hand_ins as hand_in where hand_in.thread_id = v_thread.id and public.qorpera_same_words(hand_in.says, v_says)
	order by hand_in.asked_at desc limit 1;
	select surface.* into v_surface from public.qorpera_thread_surfaces(v_thread) as surface where v_thing is null or surface.slug = v_thing
	order by coalesce(surface.id = v_held.surface_id, false) desc, (select max(late.asked_at) from public.qorpera_thread_hand_ins as late where late.thread_id = v_thread.id and late.surface_id = surface.id)
		desc nulls last, surface.sort_order limit 1;
	if not found then return public.qorpera_thread_refuses('no_such_thing', 'thing is one of: ' || coalesce((select string_agg(surface.slug, ', ' order by surface.sort_order, surface.slug)
		from public.qorpera_thread_surfaces(v_thread) as surface), 'nothing yet') || '.'); end if;
	v_thread := public.qorpera_thread_held_with_work(v_thread.id, v_surface.id, true);
	v_answer := public.qorpera_thread_answered(v_thread.id, 'found_false', p_found ->> 'key');
	if v_answer is not null then return v_answer; end if;
	if v_thread.state in ('back', 'ended') then return public.qorpera_thread_refuses('ended', 'This thread was taken back or has ended, so nobody is sent to look. Say what you found to whoever wrote to you.'); end if;
	select hand_in.* into v_held from public.qorpera_thread_hand_ins as hand_in where hand_in.id = v_held.id;
	select entry.* into v_entry from public.qorpera_to_prove as entry where entry.profile_id = v_thread.profile_id and entry.place in ('list', 'drawer')
		and public.qorpera_same_words(entry.says, v_says) order by entry.place = 'list' desc, entry.number desc limit 1;
	if v_entry.id is not null and ((public.qorpera_to_prove_taker(v_entry.id)).id is not null and (public.qorpera_to_prove_taker(v_entry.id)).thread_id is distinct from v_thread.id
		or exists (select 1 from public.qorpera_to_prove_findings as known where known.entry_id = v_entry.id and known.looked_at is null)) then
		return public.qorpera_thread_refuses('taken', 'Another is at work on that sentence right now, or a stranger is looking at it already. Tell them what you found.'); end if;
	if v_held.state in ('asked', 'refused', 'trying', 'sent_back', 'waiting') then
		-- WHY: a sentence its own maker calls false must not become proven by a stranger who was sent before that.
		update public.qorpera_surface_sessions set state = 'needs_input', verification_request_id = null, to_prove_id = null, updated_at = clock_timestamp() where id = v_held.session_id;
		perform public.qorpera_thread_hand_in_says(v_held, 'sent_back', 'sent_back', '"' || v_held.title || '" comes back, because you found its sentence false. Hand it in again with what does hold.', true, false);
	end if;
	select worker.* into v_worker from public.qorpera_runtime_workers as worker where worker.id = v_thread.worker_id;
	if v_entry.id is null then v_entry.id := public.qorpera_to_prove_add(v_thread.profile_id, 'list', v_says, 'Somebody sees it for themselves.');
	else update public.qorpera_to_prove set place = 'list', updated_at = clock_timestamp() where id = v_entry.id; end if;
	insert into public.qorpera_surface_sessions(profile_id, surface_id, thread_id, title, prompt, origin_kind, origin_label, state, base_sha, lease_token, lease_expires_at, created_by_user_id,
		turn_member_initiated, review_policy, claude_binding_id, claude_model, claude_effort)
	values (v_thread.profile_id, v_surface.id, v_thread.id, left('Found false: ' || v_says, 160), v_says, 'thread', left(v_thread.name, 80), 'running', v_surface.live_head_sha,
		extensions.gen_random_uuid(), clock_timestamp() + interval '10 minutes', v_thread.payer_user_id, false, 'none', v_worker.owner_sponsor_binding_id, v_worker.claude_model, v_worker.claude_effort)
	returning * into v_session;
	insert into public.qorpera_to_prove_findings(profile_id, entry_id, session_id, says, part, saw, repeat_it) values (v_thread.profile_id, v_entry.id, v_session.id, v_says, v_part, v_saw, v_repeat)
	returning id into v_finding;
	perform public.qorpera_thread_speaks(v_thread, jsonb_build_object('kind', 'found_false', 'says', v_says, 'finding_id', v_finding));
	perform public.qorpera_surface_complete_session_turn(v_session.id, 'ready', 'Found false: ' || v_says, null, null, null, v_session.lease_token);
	return public.qorpera_thread_answers_with(v_thread.id, 'found_false', p_found ->> 'key', '{"recorded":true}');
end $$;

create function public.qorpera_thread_finding_told(p_session_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_session public.qorpera_surface_sessions%rowtype; v_finding public.qorpera_to_prove_findings%rowtype;
begin
	select session.* into v_session from public.qorpera_surface_sessions as session where session.id = p_session_id and session.thread_id is not null
		and session.state not in ('running', 'completed', 'discarded') and session.verification_request_id is null for no key update;
	if not found then return; end if;
	select finding.* into v_finding from public.qorpera_to_prove_findings as finding where finding.session_id = p_session_id and finding.looked_at is not null order by finding.found_at desc limit 1;
	if not found then return; end if;
	perform public.qorpera_threads_held(v_session.profile_id, v_session.thread_id);
	update public.qorpera_surface_sessions set state = 'completed', question = null, closed_at = clock_timestamp(), updated_at = clock_timestamp() where id = p_session_id;
	perform public.qorpera_thread_platform_says(v_session.thread_id, case when v_finding.same then 'passed' else 'sent_back' end, case when v_finding.same
			then 'A stranger looked at what you found false ("' || v_finding.says || '") and saw the same' when v_finding.same is false
			then 'A stranger looked at what you found false ("' || v_finding.says || '") and did not see it' else 'No stranger could look at what you found false ("' || v_finding.says || '")' end
		|| coalesce(': ' || nullif(btrim(v_finding.stranger_saw), ''), '.'), null, true, v_finding.same is not true, v_finding.says, v_finding.stranger_saw);
end $$;

create or replace function public.qorpera_thread_hand_in_moved()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_session constant uuid := case tg_table_name when 'qorpera_surface_sessions' then new.id else (to_jsonb(new) ->> 'session_id')::uuid end; v_hand_in uuid;
begin
	select hand_in.id into v_hand_in from public.qorpera_thread_hand_ins as hand_in where hand_in.session_id = v_session;
	if found then
		perform public.qorpera_threads_held(new.profile_id, (select hand_in.thread_id from public.qorpera_thread_hand_ins as hand_in where hand_in.id = v_hand_in));
		if tg_table_name = 'qorpera_surface_session_messages' and to_jsonb(new) ->> 'body' like 'The live site could not be built with %' then
			perform public.qorpera_thread_platform_says(hand_in.thread_id, 'sent_back', to_jsonb(new) ->> 'body', hand_in.id, true, true, hand_in.title, substr(to_jsonb(new) ->> 'body', position(E'\n' in to_jsonb(new) ->> 'body') + 1))
			from public.qorpera_thread_hand_ins as hand_in where hand_in.id = v_hand_in and hand_in.state in ('landed', 'live');
		end if;
		perform public.qorpera_thread_hand_in_syncs(v_hand_in);
	else perform public.qorpera_thread_finding_told(v_session); end if;
	return null;
end $$;

create function public.qorpera_thread_escalates(p_session public.qorpera_surface_sessions, p_reason text, p_summary text)
returns void language plpgsql security definer set search_path = '' as $$
begin
	if p_reason <> 'conflict' then return; end if;
	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body) values (p_session.profile_id, p_session.id, 'system',
		left('It no longer goes together with main. ' || coalesce(p_summary, ''), 1500) || ' Bring your work up to date with main and hand it in again.');
	update public.qorpera_surface_sessions set state = 'queued', updated_at = clock_timestamp() where id = p_session.id and state in ('ready', 'needs_input');
end $$;

create function public.qorpera_thread_build_fails(p_session public.qorpera_surface_sessions, p_kind text, p_change text, p_error text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_hand_in public.qorpera_thread_hand_ins%rowtype;
begin
	select hand_in.* into v_hand_in from public.qorpera_thread_hand_ins as hand_in where hand_in.session_id = p_session.id;
	if not found then return; end if;
	if p_kind = 'publish' then
		-- WHY: written as a message of the session and told at the commit, so that whoever settles the build takes no thread before the next session.
		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body) values (p_session.profile_id, p_session.id, 'system',
			left('The live site could not be built with "' || p_change || '", which is on main, so it still shows the version before. What the build said:' || E'\n' || p_error, 4000));
	elsif v_hand_in.state in ('trying', 'waiting') then
		insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body) values (p_session.profile_id, p_session.id, 'system',
			left('Its preview could not be built, so nobody can see it. What the build said:' || E'\n' || p_error, 4000));
		update public.qorpera_surface_sessions set state = 'queued', updated_at = clock_timestamp() where id = p_session.id and state in ('ready', 'needs_input');
	end if;
end $$;

create function public.qorpera_thread_main_moved()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_hand_in record;
begin
	for v_hand_in in select hand_in.id, hand_in.thread_id, hand_in.title from public.qorpera_thread_hand_ins as hand_in
		join public.qorpera_threads as thread on thread.id = hand_in.thread_id and thread.profile_id = new.profile_id
		where hand_in.state = 'waiting' and hand_in.repository = public.qorpera_thread_repository_name(new) and thread.state <> 'ended'
			and not exists (select 1 from public.qorpera_thread_entries as told where told.hand_in_id = hand_in.id and told.kind = 'moved' and told.seq > thread.heard_to) loop
		perform public.qorpera_threads_held(new.profile_id, null);
		perform public.qorpera_thread_platform_says(v_hand_in.thread_id, 'moved', 'Something else has landed under "' || v_hand_in.title || '", which still waits for a yes.', v_hand_in.id, true, false, v_hand_in.title);
	end loop;
	return null;
end $$;
create constraint trigger qorpera_thread_main_moved after update of live_head_sha on public.qorpera_surfaces
	deferrable initially deferred for each row when (old.live_head_sha is distinct from new.live_head_sha and new.source_kind = 'code_repo') execute function public.qorpera_thread_main_moved();

create function public.qorpera_thread_clash_noted()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_session public.qorpera_surface_sessions%rowtype;
begin
	select session.* into v_session from public.qorpera_thread_hand_ins as hand_in join public.qorpera_surface_sessions as session on session.id = hand_in.session_id
	where hand_in.change_id = new.id and hand_in.state in ('waiting', 'trying');
	if found and public.qorpera_surface_change_misfits(new, (select public.qorpera_surface_main_now(surface) from public.qorpera_surfaces as surface where surface.id = new.surface_id)) then
		perform public.qorpera_thread_escalates(v_session, 'conflict', null);
	end if;
	return null;
end $$;
create trigger qorpera_thread_clash_noted after update of clashes on public.qorpera_surface_changes
	for each row when (old.clashes is distinct from new.clashes) execute function public.qorpera_thread_clash_noted();

create function public.qorpera_threads_held_strangers()
returns uuid[] language sql stable security definer set search_path = '' as $$
	select coalesce(array_agg(stranger.id), '{}') from public.qorpera_threads as thread join public.qorpera_surface_sessions as own on own.thread_id = thread.id and own.verification_request_id is not null
	join public.qorpera_surface_sessions as stranger on stranger.id = own.verification_request_id and stranger.state = 'queued' where thread.state = 'paused'
$$;

create constraint trigger qorpera_live_hint after insert or update on public.qorpera_threads deferrable initially deferred
	for each row execute function public.qorpera_live_hint_internal('threads');

create table public.qorpera_thread_checkouts (
	thread_id uuid not null references public.qorpera_threads(id) on delete cascade,
	repository text not null check (char_length(repository) between 3 and 200),
	primary key (thread_id, repository)
);
alter table public.qorpera_thread_checkouts enable row level security;
revoke all on public.qorpera_thread_checkouts from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_thread_keeps_checkouts(p_worker_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_threads as thread where thread.worker_id = p_worker_id and (thread.state <> 'ended'
		or exists (select 1 from public.qorpera_thread_hand_ins as hand_in where hand_in.thread_id = thread.id and hand_in.state in ('waiting', 'landing'))))
$$;

create function public.qorpera_thread_had_checkout(p_worker_id uuid, p_repository text)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_threads as thread join public.qorpera_thread_checkouts as checkout on checkout.thread_id = thread.id
		where thread.worker_id = p_worker_id and checkout.repository = p_repository)
$$;

-- WHY: the care of repositories waits for an hour in which no session of the company is in a turn, and a company that is always at work has none unless its threads make one.
create function public.qorpera_threads_care_waits(p_profile_id uuid, p_at timestamptz)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_code_repositories as repository
		cross join lateral (select (date_trunc('day', p_at at time zone 'UTC') + interval '1 hour') at time zone 'UTC' as night) as today
		where repository.profile_id = p_profile_id and repository.care_enabled and repository.next_care_at <= p_at
			and p_at >= today.night and p_at < today.night + interval '4 hours' and p_at < greatest(repository.next_care_at, today.night) + interval '1 hour'
			and exists (select 1 from public.qorpera_coding_executors as executor
				where executor.environment_id = repository.environment_id and executor.enabled and executor.nas_machine_id_sha256 is not null))
$$;

create function public.qorpera_threads_care_together(p_profile_id uuid, p_at timestamptz)
returns void language sql security definer set search_path = '' as $$
	update public.qorpera_code_repositories set next_care_at = p_at
	where profile_id = p_profile_id and care_enabled and next_care_at > p_at and next_care_at < p_at + interval '5 hours'
$$;

create function public.qorpera_threads_note(p_profile_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select case when public.qorpera_threads_on(p_profile_id) then E'\n\n# The threads of the company\n'
		|| 'This company works in threads: each is one agent with a goal of its own that is always at work, in everything the company has. Start no interface sessions and no missions here. '
		|| 'Look at how they stand. When you know something one of them does not, tell it. What needs a member goes to the member.' || E'\n'
		|| coalesce((select left(string_agg(format('%s. %s (%s%s): %s%s', thread.number, thread.name, standing.now, coalesce(', ' || standing.why, ''), thread.goal,
			coalesce(E'\n   Last: ' || (select left(round.left_off, 300) from public.qorpera_thread_rounds as round where round.thread_id = thread.id and round.left_off is not null order by round.number desc limit 1), '')),
			E'\n' order by thread.number), 9000) from public.qorpera_threads as thread cross join lateral public.qorpera_thread_now(thread) as standing
			where thread.profile_id = p_profile_id and thread.state <> 'ended'), 'There are none yet. A member starts them.') end
$$;

do $$
declare v_name regprocedure;
begin
	for v_name in select procedure.oid::regprocedure from pg_catalog.pg_proc as procedure where procedure.pronamespace = 'public'::regnamespace
		and procedure.proname ~ '^qorpera_(threads?_|company_threads$|read_threads?$|start_thread$|write_in_thread$|change_thread$|refuse_hand_in$)' loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker', v_name);
		if v_name::text ~ '^qorpera_(thread_(checked_out|hand_ins_to_check|hand_in_checked|turn|words|says|asks|tells|hands_in|found_false|leaves)|company_threads)\(' then
			execute format('grant execute on function %s to service_role', v_name);
		elsif v_name::text ~ '^qorpera_(read_threads?|start_thread|write_in_thread|change_thread|refuse_hand_in)\(' then
			execute format('grant execute on function %s to authenticated', v_name);
		end if;
	end loop;
end $$;
insert into public.qorpera_native_host_calls(name, scope) select 'qorpera_' || call.name, 'binding' from unnest(array['thread_turn', 'thread_words', 'thread_says', 'thread_asks',
	'thread_tells', 'thread_hands_in', 'thread_found_false', 'thread_leaves', 'company_threads']) as call(name);

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_surface_claim_due_automations(integer)',
			E'\tperform public.qorpera_fill_places(v_now);\n',
			E'\tperform public.qorpera_threads_pass(v_now);\n\tperform public.qorpera_fill_places(v_now);\n'],
		array['public.qorpera_claim_coding_session(text,integer)',
			E'\tfor v_session in select session.* from public.qorpera_coding_sessions session\n',
			-- WHY: opening a round takes the company''s fence, and one transaction may hold that of one company only, so the next claim takes the turn.
			E'\tif public.qorpera_threads_open(p_owner) then return null; end if;\n\tfor v_session in select session.* from public.qorpera_coding_sessions session\n'],
		array['public.qorpera_coding_session_claim_json(public.qorpera_coding_sessions,public.qorpera_runtime_workers)',
			E'select jsonb_build_object(''schema'',''qorpera.coding-session-claim/v1''', E'select public.qorpera_thread_claim(p_worker.id) || jsonb_build_object(''schema'',''qorpera.coding-session-claim/v1'''],
		array['public.qorpera_folder_worker_dispatch_payload(public.qorpera_runtime_workers,public.qorpera_runtime_agent_todos)',
			E'select jsonb_build_object(''schema'',''qorpera.worker-dispatch/v1''', E'select public.qorpera_thread_wake(p_worker.id) || jsonb_build_object(''schema'',''qorpera.worker-dispatch/v1'''],
		array['public.qorpera_pin_wake_occurrence()',
			E'\telsif new.wake_kind = ''agent'' and new.source_kind = ''worker-dispatch'' and new.parent_run_id is null then\n',
			E'\telsif new.wake_kind = ''agent'' and new.source_kind = ''worker-dispatch'' and new.parent_run_id is null and public.qorpera_thread_worker(new.source_id) then\n'
			|| E'\t\tselect * into v_surf_worker from public.qorpera_runtime_workers w\n'
			|| E'\t\twhere w.id = new.source_id and w.profile_id = new.profile_id and w.environment_id = new.environment_id\n'
			|| E'\t\t\tand w.staff_agent_id = new.staff_agent_id and w.species = ''coding'' and w.state = ''active'' and w.surface_session_id is null;\n'
			|| E'\t\tif v_surf_worker.id is null or not public.qorpera_company_is_folder_v2(new.profile_id) or new.file_event_id is not null or new.run_id is not null\n'
			|| E'\t\t\tor public.qorpera_claude_binding_owner(v_surf_worker.owner_sponsor_binding_id) is distinct from v_surf_worker.owner_user_id then\n'
			|| E'\t\t\traise exception ''Wake thread worker is unavailable'' using errcode = ''42501''; end if;\n'
			|| E'\t\tnew.requested_by_user_id := v_surf_worker.owner_user_id;\n'
			|| E'\t\tnew.sponsor_binding_id := v_surf_worker.owner_sponsor_binding_id;\n'
			|| E'\t\tnew.sponsor_version := public.qorpera_live_sponsor_version(v_surf_worker.owner_sponsor_binding_id, v_surf_worker.owner_sponsor_version);\n'
			|| E'\t\tif new.sponsor_binding_id is null or new.sponsor_version is null then\n'
			|| E'\t\t\traise exception ''No model account can pay for this work'' using errcode = ''42501''; end if;\n'
			|| E'\t\tnew.logical_computer_id := null;\n\t\tnew.session_id := null;\n\t\tv_actor := null;\n'
			|| E'\telsif new.wake_kind = ''agent'' and new.source_kind = ''worker-dispatch'' and new.parent_run_id is null then\n'],
		array['public.qorpera_worker_wake_ancestry(public.qorpera_wake_occurrences)',
			E'v_worker.species = ''coding'' and v_worker.surface_session_id is not null then',
			E'v_worker.species = ''coding'' and (v_worker.surface_session_id is not null or public.qorpera_thread_worker(v_worker.id)) then'],
		array['public.qorpera_folder_wake_authorized(public.qorpera_wake_occurrences)',
			E'\t\t\tif p_wake.parent_run_id is null and exists (\n\t\t\t\tselect 1 from public.qorpera_runtime_workers w\n\t\t\t\tjoin',
			E'\t\t\tif p_wake.parent_run_id is null and exists (\n\t\t\t\tselect 1 from public.qorpera_runtime_workers w where w.id = p_wake.source_id and w.species = ''coding''\n'
			|| E'\t\t\t\t\tand w.profile_id = p_wake.profile_id and w.environment_id = p_wake.environment_id and public.qorpera_thread_worker(w.id)\n'
			|| E'\t\t\t\tunion all\n\t\t\t\tselect 1 from public.qorpera_runtime_workers w\n\t\t\t\tjoin'],
		array['public.qorpera_claude_run_admitted(public.qorpera_execution_runs,uuid)',
			E'\t\t\t\tor exists (select 1 from public.qorpera_wake_occurrences as wake\n\t\t\t\t\tjoin public.qorpera_surface_escalations as escalation',
			E'\t\t\t\tor exists (select 1 from public.qorpera_wake_occurrences as wake join public.qorpera_runtime_workers as worker on worker.id = wake.source_id\n'
			|| E'\t\t\t\t\tand worker.species = ''coding'' and worker.harness = ''claude-code'' and worker.profile_id = p_run.profile_id\n'
			|| E'\t\t\t\t\tand worker.owner_sponsor_binding_id = p_run.sponsor_binding_id and public.qorpera_thread_worker(worker.id)\n'
			|| E'\t\t\t\t\twhere wake.id = p_run.source_id and wake.wake_kind = ''agent'' and wake.source_kind = ''worker-dispatch''\n'
			|| E'\t\t\t\t\t\tand wake.parent_run_id is null and wake.sponsor_binding_id = p_run.sponsor_binding_id)\n'
			|| E'\t\t\t\tor exists (select 1 from public.qorpera_wake_occurrences as wake\n\t\t\t\t\tjoin public.qorpera_surface_escalations as escalation'],
		array['public.qorpera_run_set_off_by(uuid)',
			E'\tv_session := public.qorpera_run_surface_session(p_run_id);\n\tif v_session.is_internal',
			E'\tif v_wake.source_kind = ''worker-dispatch'' and public.qorpera_thread_worker(v_wake.source_id) then\n'
			|| E'\t\treturn row(case when public.qorpera_thread_wake_by_person(v_wake.id) then ''asked'' else ''self'' end, null, v_yes)::public.qorpera_set_off; end if;\n'
			|| E'\tv_session := public.qorpera_run_surface_session(p_run_id);\n\tif v_session.is_internal'],
		array['public.qorpera_run_asked_by(uuid)',
			E'\t\tv_session := public.qorpera_run_surface_session(v_run);\n',
			E'\t\tif v_wake.source_kind = ''worker-dispatch'' and public.qorpera_thread_worker(v_wake.source_id) then\n'
			|| E'\t\t\treturn case when public.qorpera_thread_wake_by_person(v_wake.id) then v_user end; end if;\n'
			|| E'\t\tv_session := public.qorpera_run_surface_session(v_run);\n'],
		array['public.qorpera_surface_session_set_off_by(uuid)',
			E'when session.origin_kind = ''automation'' and session.origin_ref ? ''automationId''',
			E'when session.origin_kind = ''thread'' or session.origin_kind = ''automation'' and session.origin_ref ? ''automationId'''],
		array['public.qorpera_to_prove_week(uuid,timestamptz)',
			E'session.origin_kind in (''cofounder'', ''automation'')', E'session.origin_kind in (''cofounder'', ''automation'', ''thread'')'],
		array['public.qorpera_surface_session_decide_yes()',
			E'new.applies_directly := new.mission_id is null and', E'new.applies_directly := new.mission_id is null and new.thread_id is null and'],
		array['public.qorpera_surface_emit_cofounder_escalation(uuid,text,text,jsonb)',
			E'\tselect * into v_surface from public.qorpera_surfaces where id = v_session.surface_id and profile_id = v_session.profile_id;\n',
			E'\tif v_session.thread_id is not null then\n\t\tperform public.qorpera_thread_escalates(v_session, p_reason, v_text);\n\t\treturn null; end if;\n'
			|| E'\tselect * into v_surface from public.qorpera_surfaces where id = v_session.surface_id and profile_id = v_session.profile_id;\n'],
		array['public.qorpera_surface_enqueue_silent_reconciliation(uuid,uuid[],text[],uuid,boolean,boolean,boolean,uuid)',
			E'begin\n\t-- WHY: Lock the surface row',
			E'begin\n\tif exists (select 1 from public.qorpera_surface_changes as change join public.qorpera_surface_sessions as own on own.id = change.session_id\n'
			|| E'\t\twhere change.id = any (p_change_ids) and own.thread_id is not null) then return null; end if;\n\t-- WHY: Lock the surface row'],
		array['public.qorpera_reconcile_surface_changes(uuid,uuid[])',
			E'\tv_user_id := public.qorpera_assert_surface_member(v_surface.profile_id, true);\n',
			E'\tv_user_id := public.qorpera_assert_surface_member(v_surface.profile_id, true);\n'
			|| E'\tif exists (select 1 from public.qorpera_surface_changes as change join public.qorpera_surface_sessions as own on own.id = change.session_id\n'
			|| E'\t\twhere change.id = any (p_change_ids) and own.thread_id is not null) then\n'
			|| E'\t\traise exception ''A thread brings what it handed in up to date itself'' using errcode = ''55000''; end if;\n'],
		array['public.qorpera_ensure_surface_reconciliation(uuid,uuid[],text[],boolean)',
			E'\tv_user_id := public.qorpera_assert_surface_member(v_surface.profile_id, true);\n\tbegin\n',
			E'\tv_user_id := public.qorpera_assert_surface_member(v_surface.profile_id, true);\n'
			|| E'\tif exists (select 1 from public.qorpera_surface_changes as change join public.qorpera_surface_sessions as own on own.id = change.session_id\n'
			|| E'\t\twhere change.id = any (p_change_ids) and own.thread_id is not null) then\n'
			|| E'\t\traise exception ''A thread brings what it handed in up to date itself'' using errcode = ''55000''; end if;\n\tbegin\n'],
		array['public.qorpera_surface_build_hand_back(uuid)',
			E'\tif v_session.worker_id is null or v_session.state = ''discarded'' then\n',
			E'\tif v_session.thread_id is not null then\n\t\tperform public.qorpera_thread_build_fails(v_session, v_kind, v_change.title, v_build.error_detail);\n\t\treturn;\n\tend if;\n'
			|| E'\tif v_session.worker_id is null or v_session.state = ''discarded'' then\n'],
		array['public.qorpera_surface_claim_pending_jobs_for_lane(integer,text)',
			E'v_held := public.qorpera_sessions_without_place(v_now);', E'v_held := public.qorpera_sessions_without_place(v_now) || public.qorpera_threads_held_strangers();'],
		array['public.qorpera_native_surface_start_session(uuid,uuid,text,text,text,text,integer,text,text[],text,boolean,uuid,uuid,uuid,text,text[],integer)',
			E'begin\n\tperform public.qorpera_interface_mission_payer_matches(p_profile_id, p_mission_id, v_payer);\n',
			E'begin\n\tif public.qorpera_threads_on(p_profile_id) then\n'
			|| E'\t\traise exception ''This company works in threads, so nobody starts a session beside them. Tell the thread it belongs to, or ask the member to start a thread for it'' using errcode = ''55000''; end if;\n'
			|| E'\tperform public.qorpera_interface_mission_payer_matches(p_profile_id, p_mission_id, v_payer);\n'],
		array['public.qorpera_native_mission_create(uuid,text,text,uuid,jsonb,uuid)',
			E'begin\n\tif char_length(v_title) < 1',
			E'begin\n\tif public.qorpera_threads_on(p_profile_id) then\n'
			|| E'\t\traise exception ''This company works in threads, so nobody starts a mission beside them. Tell the thread it belongs to, or ask the member to start a thread for it'' using errcode = ''55000''; end if;\n'
			|| E'\tif char_length(v_title) < 1'],
		array['public.qorpera_surface_trigger_automation(uuid)',
			E'coalesce(public.qorpera_places_note(v_auto.profile_id), '''')', E'coalesce(public.qorpera_threads_note(v_auto.profile_id), public.qorpera_places_note(v_auto.profile_id), '''')'],
		array['public.qorpera_fill_places_pace(uuid)',
			E'steps.wait[1 + least(4, greatest(counted.empty_looks, counted.failures - 1))],\n',
			E'case when public.qorpera_threads_on(p_profile_id) then interval ''1000 years''\n\t\t\telse steps.wait[1 + least(4, greatest(counted.empty_looks, counted.failures - 1))] end,\n'],
		array['public.qorpera_code_care_step(text,text,uuid,text,text,uuid,text)',
			E'\t\t\twhere session.environment_id = p_environment_id and session.repository ->> ''host'' = ''qorpera''\n\t\t\t\tand session.repository ->> ''owner'' = p_repository_owner and session.repository ->> ''name'' = p_name\n',
			E'\t\t\twhere session.environment_id = p_environment_id and session.repository ->> ''host'' = ''qorpera''\n'
			|| E'\t\t\t\tand (session.repository ->> ''owner'' = p_repository_owner and session.repository ->> ''name'' = p_name\n'
			|| E'\t\t\t\t\tor public.qorpera_thread_had_checkout(session.worker_id, p_repository_owner || ''/'' || p_name))\n'],
		array['public.qorpera_archive_quiet_coding_sessions(text)',
			E'\t\twhere session.archived_at is null and worker.state <> ''active''\n', E'\t\twhere session.archived_at is null and worker.state <> ''active'' and not public.qorpera_thread_keeps_checkouts(worker.id)\n'],
		array['public.qorpera_archive_quiet_coding_sessions(text)',
			E'\t\t\tif v_worker.state <> ''active'' and exists (', E'\t\t\tif v_worker.state <> ''active'' and not public.qorpera_thread_keeps_checkouts(v_worker.id) and exists ('],
		array['public.qorpera_company_work_now(uuid,uuid,timestamptz)',
			E'where session.profile_id = p_profile_id and session.state in (''queued'', ''running'', ''reconciling'', ''reconciling_running'')\n',
			E'where session.profile_id = p_profile_id and session.thread_id is null and session.state in (''queued'', ''running'', ''reconciling'', ''reconciling_running'')\n'],
		array['public.qorpera_company_needs(uuid,uuid,timestamptz)',
			E'and not session.is_internal and session.state in (''needs_input'', ''ready'', ''failed'')\n',
			E'and not session.is_internal and session.thread_id is null and session.state in (''needs_input'', ''ready'', ''failed'')\n'],
		array['public.qorpera_read_company_sessions(uuid)',
			E'when jsonb_array_length(v_needs) > 0 then ''waits''\n', E'when jsonb_array_length(v_needs) > 0 or public.qorpera_threads_wait_for_a_yes(p_profile_id) then ''waits''\n'],
		array['public.qorpera_company_made(uuid,timestamptz)',
			E'where session.surface_id = item.id and not session.is_internal and session.state = ''ready'' and case\n',
			E'where session.surface_id = item.id and not session.is_internal and session.thread_id is null and session.state = ''ready'' and case\n'],
		array['public.qorpera_places_used(uuid,uuid,timestamptz)',
			E'\t) as work\n',
			E'\t\tunion all\n\t\tselect thread.id from public.qorpera_threads as thread left join public.qorpera_coding_sessions as body on body.worker_id = thread.worker_id\n'
			|| E'\t\tleft join public.qorpera_runtime_workers as worker on worker.id = thread.worker_id\n'
			|| E'\t\twhere thread.profile_id = p_profile_id and (thread.due is not null and public.qorpera_binding_plan(thread.due_binding) = p_login_id\n'
			|| E'\t\t\tor body.phase in (''queued'', ''input_ready'', ''preparing'') and public.qorpera_claude_login_now(worker.claude_login_id) = p_login_id)\n\t) as work\n'],
		array['public.qorpera_begin_native_coding_execution(jsonb,text,text,text,text,text,integer)',
			E'\telsif jsonb_array_length(v_catalog -> ''tools'') not between (case when v_is_claude then 1 else 4 end)',
			E'\telsif public.qorpera_thread_worker((v_authority #>> ''{coding,workerId}'')::uuid) then\n'
			|| E'\t\tif exists (select 1 from jsonb_array_elements(v_catalog -> ''tools'') tool where tool ->> ''name'' not in (''hand_in'', ''ask_member'', ''tell_thread'', ''send_mail'',\n'
			|| E'\t\t\t''found_false'', ''my_goal'', ''company_search'')) then\n'
			|| E'\t\t\traise exception ''The catalog of a thread holds only a thread''''s tools'' using errcode = ''42501''; end if;\n'
			|| E'\telsif jsonb_array_length(v_catalog -> ''tools'') not between (case when v_is_claude then 1 else 4 end)'],
		array['public.qorpera_send_agent_mail(jsonb,text,jsonb)',
			E'if v_run.staff_agent_id is null or (public.qorpera_run_worker(v_run.id)).id is not null then',
			E'if v_run.staff_agent_id is null or (public.qorpera_run_worker(v_run.id)).id is not null\n\t\tand not public.qorpera_thread_worker((public.qorpera_run_worker(v_run.id)).id) then'],
		array['public.qorpera_surface_approval_block(public.qorpera_surface_sessions,uuid)',
			E'begin\n', E'begin\n\tif p_session.thread_id is not null and not exists (select 1 from public.qorpera_thread_hand_ins as hand_in\n'
			|| E'\t\twhere hand_in.session_id = p_session.id and hand_in.state in (''waiting'', ''landing'', ''landed'', ''live'')) then return ''verification''; end if;\n'],
		array['public.qorpera_mail_unchecked_recipients(uuid,text[])',
			E'\twhere exists (select 1 from public.qorpera_mail_received as letter\n\t\t\twhere letter.profile_id = p_profile_id and letter.sender_unchecked and lower(letter.from_address) = asked.address)\n',
			E'\twhere (exists (select 1 from public.qorpera_mail_received as letter\n\t\t\twhere letter.profile_id = p_profile_id and letter.sender_unchecked and lower(letter.from_address) = asked.address)\n'
			|| E'\t\t\tor public.qorpera_threads_on(p_profile_id) and not public.qorpera_threads_insider(p_profile_id, asked.address)\n'
			|| E'\t\t\t\tand not exists (select 1 from public.qorpera_mail_received as letter\n'
			|| E'\t\t\t\t\twhere letter.profile_id = p_profile_id and lower(letter.from_address) = asked.address))\n'],
		array['public.qorpera_record_action_review(jsonb,jsonb)',
			E'''Somebody typed this address into a form on a website, and nobody has checked it. The company has never written to it, so a member decides. ''',
			E'case when exists (select 1 from public.qorpera_mail_received as letter where letter.profile_id = v_run.profile_id\n'
			|| E'\t\t\t\t\tand lower(letter.from_address) = any (v_unchecked))\n'
			|| E'\t\t\t\tthen ''Somebody typed this address into a form on a website, and nobody has checked it. The company has never written to it, so a member decides. ''\n'
			|| E'\t\t\t\telse ''Nobody at this address has written to the company, and it has never written to them, so a member decides. '' end'],
		array['public.qorpera_send_agent_mail(jsonb,text,jsonb)',
			E'raise exception ''That address was typed into a form on a website and nobody has checked it; the first email to it needs a member''''s yes''',
			E'raise exception ''%'', case when public.qorpera_threads_on(v_run.profile_id)\n'
			|| E'\t\t\tthen ''Nobody at that address has written to the company from their own mailbox; the first email to it needs a member''''s yes''\n'
			|| E'\t\t\telse ''That address was typed into a form on a website and nobody has checked it; the first email to it needs a member''''s yes'' end']];
	v_target regprocedure;
	v_definition text;
	v_count integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_target := to_regprocedure(v_patches[v_i][1]);
		if v_target is null then raise exception '20261001524000 has no %', v_patches[v_i][1]; end if;
		v_definition := pg_get_functiondef(v_target);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then
			raise exception '20261001524000 anchor found % time(s) in %: %', v_count, v_patches[v_i][1], left(v_patches[v_i][2], 80); end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $$;
