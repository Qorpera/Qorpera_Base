set local lock_timeout = '3s';

do $$ begin
	if to_regclass('public.qorpera_thread_standing_words') is not null then
		raise exception '20261001524600_a_word_to_every_thread is already applied'; end if;
	if to_regclass('public.qorpera_thread_memory_keys') is null then
		raise exception '20261001524600 needs 20261001524000'; end if;
end $$;

create table public.qorpera_thread_standing_words (
	id uuid primary key default extensions.gen_random_uuid(),
	profile_id uuid not null references public.qorpera_profiles(id) on delete cascade,
	client_id uuid not null,
	says text not null check (char_length(btrim(says)) between 1 and 600),
	said_by uuid not null,
	said_by_name text not null check (char_length(said_by_name) between 1 and 160),
	said_at timestamptz not null default clock_timestamp(),
	taken_back_at timestamptz,
	taken_back_by uuid,
	taken_back_by_name text check (char_length(taken_back_by_name) between 1 and 160),
	unique (profile_id, client_id),
	check ((taken_back_at is null) = (taken_back_by_name is null) and (taken_back_by is null or taken_back_at is not null))
);
create index qorpera_thread_standing_words_stand on public.qorpera_thread_standing_words(profile_id, said_at) where taken_back_at is null;
alter table public.qorpera_thread_standing_words enable row level security;
revoke all on public.qorpera_thread_standing_words from public, anon, authenticated, service_role, qorpera_secret_broker;
create constraint trigger qorpera_live_hint after insert or update on public.qorpera_thread_standing_words deferrable initially deferred
	for each row execute function public.qorpera_live_hint_internal('threads');

alter table public.qorpera_thread_entries add column standing_word_id uuid references public.qorpera_thread_standing_words(id) on delete set null;
create index qorpera_thread_entries_standing on public.qorpera_thread_entries(standing_word_id, thread_id, seq) where standing_word_id is not null;

create function public.qorpera_thread_standing(p_profile_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_object('wordId', word.id, 'says', word.says, 'by', word.said_by_name, 'at', public.qorpera_thread_time(word.said_at)) order by word.said_at, word.id), '[]')
	from public.qorpera_thread_standing_words as word where word.profile_id = p_profile_id and word.taken_back_at is null
$$;

-- WHY: it is a fact about the company, so its owners and admins may say it beside the one who pays now; who paid for an old thread has no say over the threads of the next.
create function public.qorpera_thread_standing_may(p_profile_id uuid, p_user_id uuid, p_said_by uuid default null)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_profile_members as member where member.profile_id = p_profile_id and member.user_id = p_user_id and member.role <> 'viewer'
		and (member.role in ('owner', 'admin') or member.user_id = p_said_by or member.user_id = public.qorpera_threads_payer(p_profile_id)))
$$;

-- WHY: a thread started after the word was said has it from the picture of its rounds and not as a line of its own, so it has heard it once a round of it was told.
create function public.qorpera_thread_standing_heard(p_word public.qorpera_thread_standing_words)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('heard', count(*) filter (where reached.heard), 'of', count(*))
	from (select case when line.seq is not null then line.seq <= thread.heard_to else exists (select 1 from public.qorpera_thread_rounds as round
				where round.thread_id = thread.id and round.began and round.asked_at >= p_word.said_at) end as heard
		from public.qorpera_threads as thread left join lateral (select case when p_word.taken_back_at is null then min(entry.seq) else max(entry.seq) end as seq
			from public.qorpera_thread_entries as entry where entry.standing_word_id = p_word.id and entry.thread_id = thread.id) as line on true
		where thread.profile_id = p_word.profile_id and thread.state <> 'ended') as reached
$$;

create function public.qorpera_thread_standing_row(p_word public.qorpera_thread_standing_words, p_user_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('wordId', p_word.id, 'says', p_word.says, 'by', p_word.said_by_name, 'at', public.qorpera_thread_time(p_word.said_at),
		'takenBack', case when p_word.taken_back_at is not null then jsonb_build_object('by', p_word.taken_back_by_name, 'at', public.qorpera_thread_time(p_word.taken_back_at), 'left', p_word.taken_back_by is null) end,
		'mayTakeBack', p_word.taken_back_at is null and public.qorpera_thread_standing_may(p_word.profile_id, p_user_id, p_word.said_by))
		|| public.qorpera_thread_standing_heard(p_word)
$$;

-- WHY: the word waits to be heard and wakes nobody, or thirty threads that rest would all begin a round for one sentence.
create function public.qorpera_thread_standing_told(p_word public.qorpera_thread_standing_words, p_user_id uuid, p_name text, p_says text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_thread uuid; v_seq bigint;
begin
	for v_thread in select thread.id from public.qorpera_threads as thread where thread.profile_id = p_word.profile_id and thread.state <> 'ended' order by thread.id loop
		v_seq := public.qorpera_thread_adds(v_thread, jsonb_build_object('kind', 'said', 'from_kind', case when p_user_id is null then 'platform' else 'member' end, 'from_user_id', p_user_id, 'from_name', p_name,
			'says', p_says, 'word', true, 'wakes', false));
		update public.qorpera_thread_entries set standing_word_id = p_word.id where thread_id = v_thread and seq = v_seq;
	end loop;
end $$;

create function public.qorpera_say_to_threads(p_profile_id uuid, p_client_id uuid, p_says text)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare
	v_user constant uuid := public.qorpera_assert_surface_member(p_profile_id, true);
	v_word public.qorpera_thread_standing_words%rowtype;
	v_says text;
begin
	if p_client_id is null then raise exception 'A word needs a client id' using errcode = '22023'; end if;
	if not public.qorpera_threads_on(p_profile_id) then raise exception 'Threads are off in this company' using errcode = '55000'; end if;
	perform public.qorpera_threads_held(p_profile_id, null);
	-- WHY: asked once the threads are held, or what somebody says while they are being removed would stand for good.
	if not public.qorpera_thread_standing_may(p_profile_id, v_user) then
		raise exception 'Only the member whose Claude plan pays for the threads, and the owners and admins of the company, speak to all of them' using errcode = '42501'; end if;
	select word.* into v_word from public.qorpera_thread_standing_words as word where word.profile_id = p_profile_id and word.client_id = p_client_id;
	if found then return public.qorpera_thread_standing_row(v_word, v_user); end if;
	v_says := public.qorpera_thread_text(jsonb_build_object('says', p_says), 'says', 600);
	if exists (select 1 from public.qorpera_thread_standing_words as word where word.profile_id = p_profile_id and word.taken_back_at is null and public.qorpera_same_words(word.says, v_says)) then
		raise exception 'That has been said to all of them already, and still stands' using errcode = '23505'; end if;
	if (select count(*) >= 12 from public.qorpera_thread_standing_words as word where word.profile_id = p_profile_id and word.taken_back_at is null) then
		raise exception 'At most twelve words stand at a time. Take one back first' using errcode = '54000'; end if;
	insert into public.qorpera_thread_standing_words(profile_id, client_id, says, said_by, said_by_name)
	values (p_profile_id, p_client_id, v_says, v_user, public.qorpera_threads_member_name(p_profile_id, v_user)) returning * into v_word;
	perform public.qorpera_thread_standing_told(v_word, v_user, v_word.said_by_name, v_says);
	return public.qorpera_thread_standing_row(v_word, v_user);
end $$;

create function public.qorpera_take_back_standing_word(p_word_id uuid)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_word public.qorpera_thread_standing_words%rowtype; v_user uuid; v_name text;
begin
	select word.* into v_word from public.qorpera_thread_standing_words as word where word.id = p_word_id;
	if not found then raise exception 'There is no such word' using errcode = 'P0002'; end if;
	v_user := public.qorpera_assert_surface_member(v_word.profile_id, true);
	if not public.qorpera_thread_standing_may(v_word.profile_id, v_user, v_word.said_by) then
		raise exception 'Only the one who said it, the member whose Claude plan pays for the threads, and the owners and admins of the company take it back' using errcode = '42501'; end if;
	perform public.qorpera_threads_held(v_word.profile_id, null);
	v_name := public.qorpera_threads_member_name(v_word.profile_id, v_user);
	update public.qorpera_thread_standing_words set taken_back_at = clock_timestamp(), taken_back_by = v_user, taken_back_by_name = v_name
	where id = p_word_id and taken_back_at is null returning * into v_word;
	if found then
		perform public.qorpera_thread_standing_told(v_word, v_user, v_name, format('What %s said to all of you on %s UTC does not hold any more: "%s"', case when v_word.said_by = v_user then 'I' else v_word.said_by_name end,
			to_char(v_word.said_at at time zone 'UTC', 'FMDD Mon HH24:MI'), v_word.says));
	else select word.* into v_word from public.qorpera_thread_standing_words as word where word.id = p_word_id; end if;
	return public.qorpera_thread_standing_row(v_word, v_user);
end $$;

create function public.qorpera_read_standing_words(p_profile_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_user constant uuid := public.qorpera_assert_surface_member(p_profile_id, false);
begin
	return jsonb_build_object('schema', 'qorpera.standing-words/v1',
		'words', (select coalesce(jsonb_agg(public.qorpera_thread_standing_row(word, v_user) order by word.said_at, word.id), '[]')
			from public.qorpera_thread_standing_words as word where word.profile_id = p_profile_id and word.taken_back_at is null),
		'takenBack', (select coalesce(jsonb_agg(public.qorpera_thread_standing_row(late, v_user) order by late.taken_back_at desc, late.id), '[]')
			from (select word.* from public.qorpera_thread_standing_words as word where word.profile_id = p_profile_id and word.taken_back_at is not null order by word.taken_back_at desc, word.id limit 10) as late),
		'maySay', public.qorpera_threads_on(p_profile_id) and public.qorpera_thread_standing_may(p_profile_id, v_user));
end $$;

-- WHY: nobody who left may go on steering the company, and no thread may be left believing them.
create function public.qorpera_thread_standing_member_left()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_word public.qorpera_thread_standing_words%rowtype;
begin
	if exists (select 1 from public.qorpera_profiles as company where company.id = old.profile_id)
		and not exists (select 1 from public.qorpera_profile_members as member where member.profile_id = old.profile_id and member.user_id = old.user_id)
		and (public.qorpera_threads_on(old.profile_id) or exists (select 1 from public.qorpera_thread_standing_words as word
			where word.profile_id = old.profile_id and word.said_by = old.user_id and word.taken_back_at is null)) then
		perform public.qorpera_threads_held(old.profile_id, null);
		for v_word in update public.qorpera_thread_standing_words set taken_back_at = clock_timestamp(), taken_back_by_name = said_by_name
			where profile_id = old.profile_id and said_by = old.user_id and taken_back_at is null returning * loop
			perform public.qorpera_thread_standing_told(v_word, null, 'Qorpera', format('%s has left the company, and what they said to all of you on %s UTC does not hold any more: "%s"', v_word.said_by_name,
				to_char(v_word.said_at at time zone 'UTC', 'FMDD Mon HH24:MI'), v_word.says));
		end loop;
	end if;
	return null;
end $$;
-- WHY: at the commit, for an account that is deleted has its name taken out of sessions and things first, and those are held before the threads.
create constraint trigger qorpera_thread_standing_member_left after delete on public.qorpera_profile_members deferrable initially deferred
	for each row execute function public.qorpera_thread_standing_member_left();

do $$
declare v_name regprocedure;
begin
	for v_name in select procedure.oid::regprocedure from pg_catalog.pg_proc as procedure where procedure.pronamespace = 'public'::regnamespace
		and procedure.proname ~ '^qorpera_(thread_standing|say_to_threads$|take_back_standing_word$|read_standing_words$)' loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker', v_name);
		if v_name::text !~ '^qorpera_thread_standing' then execute format('grant execute on function %s to authenticated', v_name); end if;
	end loop;
end $$;

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_thread_entry(public.qorpera_thread_entries)', E'''about'', p_entry.about,\n', E'''about'', p_entry.about,\n'
			|| E'\t\t''standing'', (select jsonb_build_object(''wordId'', word.id, ''over'', p_entry.says <> word.says) from public.qorpera_thread_standing_words as word where word.id = p_entry.standing_word_id),\n'],
		array['public.qorpera_thread_turn(jsonb)',
			E'''company'', public.qorpera_threads_company_text(v_thread.profile_id));', E'''company'', public.qorpera_threads_company_text(v_thread.profile_id),\n\t\t''standing'', public.qorpera_thread_standing(v_thread.profile_id));'],
		-- WHY: a word to everybody is about no piece of work, so it begins no new count of what a thread may build ahead, and answers no finding.
		array['public.qorpera_thread_ahead(public.qorpera_thread_hand_ins)', E'(word.word and word.from_kind = ''member''\n', E'(word.word and word.from_kind = ''member'' and word.standing_word_id is null\n'],
		array['public.qorpera_thread_only_found(uuid)', E'word.word and word.from_kind in (''member'', ''agent'')), ', E'word.word and word.standing_word_id is null and word.from_kind in (''member'', ''agent'')), '],
		-- WHY: what stands is told on its own in every round, and what does not hold any more must not be told again as somebody's last word; that it was taken back is.
		array['public.qorpera_thread_lately(public.qorpera_threads,bigint,integer)', E'where entry.thread_id = p_thread.id and entry.seq <= p_heard\n',
			E'where entry.thread_id = p_thread.id and entry.seq <= p_heard\n\t\t\tand not exists (select 1 from public.qorpera_thread_standing_words as word where word.id = entry.standing_word_id and (word.taken_back_at is null or entry.says = word.says))\n']];
	v_target regprocedure;
	v_definition text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_target := to_regprocedure(v_patches[v_i][1]);
		if v_target is null then raise exception '20261001524600 has no %', v_patches[v_i][1]; end if;
		v_definition := pg_get_functiondef(v_target);
		if (char_length(v_definition) - char_length(replace(v_definition, v_patches[v_i][2], ''))) / char_length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001524600 does not know % any more', v_patches[v_i][1]; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $$;
