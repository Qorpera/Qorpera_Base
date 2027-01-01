set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_thread_wishes(public.qorpera_threads)') is not null then
		raise exception '20261001524800_wishes_are_looked_at is already applied'; end if;
	if to_regprocedure('public.qorpera_refuse_hand_in(uuid,jsonb,text[],text)') is null then
		raise exception '20261001524800 needs 20261001524000'; end if;
end $$;

alter table public.qorpera_thread_hand_ins add column wishes jsonb not null default '[]' check (jsonb_typeof(wishes) = 'array');
alter table public.qorpera_thread_entries add column withdraws bigint;
create unique index qorpera_thread_entries_withdraws on public.qorpera_thread_entries(thread_id, withdraws) where withdraws is not null;

-- WHY: a yes or a no answers what the version it was said to held. What was written after that version, or waited behind it, nobody had looked at, and it stays open.
create function public.qorpera_thread_wish_decided(p_thread_id uuid, p_surface_id uuid, p_wish bigint)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_thread_hand_ins as hand_in cross join lateral jsonb_array_elements(hand_in.wishes) as held(value)
		where hand_in.thread_id = p_thread_id and hand_in.surface_id = p_surface_id and hand_in.state in ('landed', 'live', 'undone', 'dropped')
			and (held.value ->> 'wish')::bigint = p_wish and held.value ->> 'stands' in ('in', 'answered'))
$$;

create function public.qorpera_thread_wish_withdrawn(p_thread_id uuid, p_wish bigint)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_thread_entries as entry where entry.thread_id = p_thread_id and entry.withdraws = p_wish)
$$;

create function public.qorpera_thread_wish_before(p_thread_id uuid, p_surface_id uuid, p_wish bigint)
returns jsonb language sql stable security definer set search_path = '' as $$
	select said.value from public.qorpera_thread_hand_ins as hand_in cross join lateral jsonb_array_elements(hand_in.wishes) as said(value)
	where hand_in.thread_id = p_thread_id and hand_in.surface_id = p_surface_id and (said.value ->> 'wish')::bigint = p_wish order by hand_in.changed_at desc, hand_in.id limit 1
$$;

-- WHY: a stranger looks at eight at most, so those without an answer go first, the oldest before the newer, and an answered one makes room. None ever drops out: the rest is counted.
create function public.qorpera_thread_open_wishes(p_thread_id uuid, p_surface_id uuid)
returns table (wish bigint, by_name text, says text, at timestamptz, before jsonb, settled boolean, place bigint) language sql stable security definer set search_path = '' as $$
	select entry.seq, entry.from_name, left(entry.says, 1000), entry.at, known.before, known.settled, row_number() over (order by known.settled, entry.seq)
	from public.qorpera_thread_entries as entry join public.qorpera_thread_hand_ins as asked on asked.id = entry.hand_in_id and asked.thread_id = p_thread_id and asked.surface_id = p_surface_id
	cross join lateral (select public.qorpera_thread_wish_before(p_thread_id, p_surface_id, entry.seq) as value) as last
	cross join lateral (select last.value as before, coalesce(last.value ->> 'met' in ('met', 'unseen'), false) or coalesce(last.value -> 'done' = 'false', false) as settled) as known
	where entry.thread_id = p_thread_id and entry.kind = 'said' and entry.from_kind = 'member' and entry.answers is null and entry.withdraws is null
		and not public.qorpera_thread_wish_withdrawn(p_thread_id, entry.seq) and not public.qorpera_thread_wish_decided(p_thread_id, p_surface_id, entry.seq)
$$;

create function public.qorpera_thread_wishes_named(p_thread_id uuid, p_surface_id uuid, p_named jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_wish record; v_named jsonb; v_before jsonb; v_wishes jsonb := '[]'; v_missing text; v_done jsonb; v_stands text;
begin
	if coalesce(jsonb_typeof(p_named), 'null') not in ('null', 'array') or exists (select 1 from jsonb_array_elements(case when jsonb_typeof(p_named) = 'array' then p_named else '[]' end) as named(value)
		where jsonb_typeof(named.value -> 'wish') is distinct from 'number' or jsonb_typeof(named.value -> 'done') is distinct from 'boolean' or jsonb_typeof(named.value -> 'did') is distinct from 'string'
			or char_length(btrim(named.value ->> 'did')) not between 1 and 300) then
		raise exception 'wishes names each wish by its number, with done true or false and did, one sentence of 1 to 300 characters' using errcode = '22023'; end if;
	for v_wish in select wish.* from public.qorpera_thread_open_wishes(p_thread_id, p_surface_id) as wish order by wish.place loop
		select named.value into v_named from jsonb_array_elements(case when jsonb_typeof(p_named) = 'array' then p_named else '[]' end) as named(value) where (named.value ->> 'wish')::numeric = v_wish.wish limit 1;
		v_before := case when v_wish.before ->> 'met' is distinct from 'not_met' then v_wish.before end;
		v_done := coalesce(v_named -> 'done', v_before -> 'done', 'null');
		if v_wish.place <= 8 and v_named is null and v_before ->> 'did' is null and jsonb_typeof(p_named) = 'array' then
			v_missing := concat_ws('; ', v_missing, format('%s, %s: "%s"', v_wish.wish, v_wish.by_name, left(v_wish.says, 200)));
		end if;
		v_stands := case when v_done = 'false' or v_wish.place > 8 and v_wish.settled then 'answered' when v_wish.place > 8 then 'behind' else 'in' end;
		v_wishes := v_wishes || jsonb_build_object('wish', v_wish.wish, 'by', v_wish.by_name, 'says', v_wish.says, 'at', public.qorpera_thread_time(v_wish.at), 'stands', v_stands, 'done', v_done,
			'did', coalesce(btrim(v_named ->> 'did'), v_before ->> 'did'), 'met', case when v_stands <> 'in' and v_done <> 'false' then v_wish.before -> 'met' end, 'saw', case when v_stands <> 'in' and v_done <> 'false' then v_wish.before -> 'saw' end);
	end loop;
	if v_missing is not null then
		return public.qorpera_thread_refuses('wishes_open', 'Somebody asked for this on its card, and you do not say what you did about it: ' || v_missing
			|| '. Name each in wishes by its number: done true and, in one sentence, what you changed because of it, or done false and why not.'); end if;
	return jsonb_build_object('wishes', (select coalesce(jsonb_agg(wish.value order by (wish.value ->> 'wish')::bigint), '[]') from jsonb_array_elements(v_wishes) as wish(value)));
end $$;

-- WHY: the stranger hears what a person asked for and not what the maker says of it, or it would look for the answer it was given.
create function public.qorpera_thread_wishes_asked(p_envelope_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce((select jsonb_build_object('wishes', jsonb_agg(jsonb_build_object('wish', wish.value -> 'wish', 'by', wish.value -> 'by', 'says', wish.value -> 'says') order by wish.place))
		from public.qorpera_thread_hand_ins as hand_in cross join lateral jsonb_array_elements(hand_in.wishes) with ordinality as wish(value, place)
		where hand_in.session_id = p_envelope_id and wish.value ->> 'stands' = 'in' and not public.qorpera_thread_wish_withdrawn(hand_in.thread_id, (wish.value ->> 'wish')::bigint) having count(*) > 0), '{}')
$$;

-- WHY: who reads a session counts a summary in UTF-16 units and refuses one over 500, and a picture character counts as two there.
create function public.qorpera_thread_cut(p_text text, p_units integer)
returns text language sql immutable set search_path = '' as $$
	select left(p_text, p_units - (select count(*) from regexp_split_to_table(left(p_text, p_units), '') as letter(value) where octet_length(letter.value) = 4)::integer)
$$;

create function public.qorpera_thread_wishes_not_met(p_wishes jsonb, p_answers jsonb, p_chars integer)
returns text language sql immutable set search_path = '' as $$
	select string_agg(format('%s asked for: "%s" It is not so: %s', wish.value ->> 'by', left(wish.value ->> 'says', p_chars), btrim(answer.value ->> 'saw')), ' ' order by wish.place)
	from jsonb_array_elements(p_wishes) with ordinality as wish(value, place) join jsonb_array_elements(p_answers) as answer(value) on answer.value -> 'wish' = wish.value -> 'wish' and answer.value ->> 'met' = 'not_met'
$$;

create function public.qorpera_thread_stranger_says(p_stranger public.qorpera_surface_sessions, p_checks jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_asked jsonb; v_answers jsonb; v_open text; v_not text;
begin
	if p_checks is null then return null; end if;
	v_asked := case when p_stranger.tries_session_id is not null and not p_stranger.origin_ref ? 'looksAt' then public.qorpera_thread_wishes_asked(p_stranger.tries_session_id) -> 'wishes' end;
	if not p_checks ? 'wishes' and (v_asked is null or coalesce(p_checks ->> 'status', '') not in ('passed', 'failed')) then return p_checks; end if;
	v_answers := coalesce(p_checks -> 'wishes', '[]');
	if jsonb_typeof(v_answers) is distinct from 'array' or exists (select 1 from jsonb_array_elements(case when jsonb_typeof(v_answers) = 'array' then v_answers else '[]' end) as answer(value)
		where jsonb_typeof(answer.value) is distinct from 'object' or answer.value - array['wish', 'met', 'saw'] <> '{}' or jsonb_typeof(answer.value -> 'wish') is distinct from 'number'
			or coalesce(answer.value ->> 'met', '') not in ('met', 'not_met', 'unseen') or jsonb_typeof(answer.value -> 'saw') is distinct from 'string' or char_length(btrim(answer.value ->> 'saw')) not between 1 and 300) then
		raise exception 'checksSummary.wishes holds for each wish its number, met, not_met or unseen, and in saw what you saw, in 1 to 300 characters' using errcode = '22023'; end if;
	select string_agg(asked.value ->> 'wish', ', ') into v_open from jsonb_array_elements(coalesce(v_asked, '[]')) as asked(value)
	where (select count(*) from jsonb_array_elements(v_answers) as answer(value) where answer.value -> 'wish' = asked.value -> 'wish') <> 1;
	if v_open is not null then raise exception 'Say once for each wish what you saw of it. Still open: %', v_open using errcode = '22023'; end if;
	p_checks := p_checks || jsonb_build_object('wishes', (select coalesce(jsonb_agg(answer.value order by answer.place), '[]') from jsonb_array_elements(v_answers) with ordinality as answer(value, place)
		where exists (select 1 from jsonb_array_elements(v_asked) as asked(value) where asked.value -> 'wish' = answer.value -> 'wish')));
	v_not := public.qorpera_thread_wishes_not_met(coalesce(v_asked, '[]'), v_answers, 80);
	-- WHY: a wish that is not met sends the work back like a sentence that did not come true, so the version goes to no person as if it were.
	if v_not is not null and p_checks ->> 'status' in ('passed', 'failed') then
		p_checks := p_checks || jsonb_build_object('status', 'failed', 'summary', public.qorpera_thread_cut(concat_ws(' ', v_not, nullif(btrim(p_checks ->> 'summary'), '')), 500)); end if;
	return p_checks;
end $$;

create function public.qorpera_thread_wishes_answered(p_wishes jsonb, p_answers jsonb)
returns jsonb language sql immutable set search_path = '' as $$
	select coalesce(jsonb_agg(wish.value || coalesce((select jsonb_build_object('met', answer.value -> 'met', 'saw', answer.value -> 'saw') from jsonb_array_elements(p_answers) as answer(value)
		where answer.value -> 'wish' = wish.value -> 'wish' limit 1), '{}') order by wish.place), '[]') from jsonb_array_elements(p_wishes) with ordinality as wish(value, place)
$$;

create function public.qorpera_thread_wishes(p_thread public.qorpera_threads)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_object('wish', wish.wish, 'thing', surface.slug, 'by', wish.by_name, 'at', public.qorpera_thread_time(wish.at), 'says', wish.says,
		'done', coalesce(wish.before -> 'done', 'null'), 'did', wish.before -> 'did', 'met', wish.before -> 'met', 'saw', wish.before -> 'saw') order by wish.wish), '[]')
	from (select distinct hand_in.surface_id from public.qorpera_thread_hand_ins as hand_in where hand_in.thread_id = p_thread.id) as known
	join public.qorpera_surfaces as surface on surface.id = known.surface_id
	cross join lateral public.qorpera_thread_open_wishes(p_thread.id, known.surface_id) as wish where wish.place <= 8
$$;

create function public.qorpera_thread_wishes_behind(p_thread public.qorpera_threads)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_object('thing', behind.slug, 'more', behind.more) order by behind.slug), '[]')
	from (select surface.slug, count(*) as more from (select distinct hand_in.surface_id from public.qorpera_thread_hand_ins as hand_in where hand_in.thread_id = p_thread.id) as known
		join public.qorpera_surfaces as surface on surface.id = known.surface_id
		cross join lateral public.qorpera_thread_open_wishes(p_thread.id, known.surface_id) as wish where wish.place > 8 and not wish.settled group by surface.slug) as behind
$$;

-- WHY: whoever says yes has to see what this version does not answer, so what was written after it stands on its card too.
create function public.qorpera_thread_wishes_on(p_hand_in public.qorpera_thread_hand_ins, p_user_id uuid, p_editor boolean)
returns jsonb language sql stable security definer set search_path = '' as $$
	with shown as (
		select held.value as wish from jsonb_array_elements(p_hand_in.wishes) as held(value) where not public.qorpera_thread_wish_withdrawn(p_hand_in.thread_id, (held.value ->> 'wish')::bigint)
		union all
		select jsonb_build_object('wish', later.wish, 'by', later.by_name, 'says', later.says, 'at', public.qorpera_thread_time(later.at), 'stands', 'after', 'done', null, 'did', null, 'met', null, 'saw', null)
		from public.qorpera_thread_open_wishes(p_hand_in.thread_id, p_hand_in.surface_id) as later where p_hand_in.state not in ('landed', 'live', 'undone', 'dropped', 'unchanged')
			and not exists (select 1 from jsonb_array_elements(p_hand_in.wishes) as held(value) where (held.value ->> 'wish')::bigint = later.wish))
	select coalesce(jsonb_agg(shown.wish || jsonb_build_object('mayWithdraw', p_editor and entry.from_user_id = p_user_id and not public.qorpera_thread_wish_decided(p_hand_in.thread_id, p_hand_in.surface_id, entry.seq)) order by entry.seq), '[]')
	from shown join public.qorpera_thread_entries as entry on entry.thread_id = p_hand_in.thread_id and entry.seq = (shown.wish ->> 'wish')::bigint
$$;

create function public.qorpera_withdraw_wish(p_thread_id uuid, p_wish bigint)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare v_thread public.qorpera_threads%rowtype; v_user uuid; v_wish public.qorpera_thread_entries%rowtype; v_entry public.qorpera_thread_entries%rowtype; v_seq bigint;
begin
	select thread.* into v_thread from public.qorpera_threads as thread where thread.id = p_thread_id;
	if not found then raise exception 'There is no such thread' using errcode = 'P0002'; end if;
	v_user := public.qorpera_assert_surface_member(v_thread.profile_id, true);
	v_thread := public.qorpera_thread_held(p_thread_id);
	select entry.* into v_wish from public.qorpera_thread_entries as entry where entry.thread_id = p_thread_id and entry.seq = p_wish and entry.kind = 'said' and entry.from_kind = 'member'
		and entry.hand_in_id is not null and entry.answers is null and entry.withdraws is null;
	if not found then raise exception 'That is not something a person asked for on a card of this thread' using errcode = '22023'; end if;
	if v_wish.from_user_id is distinct from v_user then raise exception 'Only the one who asked for it takes it back' using errcode = '42501'; end if;
	select entry.* into v_entry from public.qorpera_thread_entries as entry where entry.thread_id = p_thread_id and entry.withdraws = p_wish;
	if not found then
		if public.qorpera_thread_wish_decided(p_thread_id, (select hand_in.surface_id from public.qorpera_thread_hand_ins as hand_in where hand_in.id = v_wish.hand_in_id), p_wish) then
			raise exception 'Somebody has said yes or no to the version that answered this' using errcode = '55000'; end if;
		v_seq := public.qorpera_thread_adds(p_thread_id, jsonb_build_object('kind', 'said', 'from_kind', 'member', 'from_user_id', v_user, 'from_name', public.qorpera_threads_member_name(v_thread.profile_id, v_user),
			'says', 'I take back what I asked for here: "' || left(v_wish.says, 1000) || '"', 'word', true, 'wakes', false, 'hand_in_id', v_wish.hand_in_id));
		update public.qorpera_thread_entries set withdraws = p_wish where thread_id = p_thread_id and seq = v_seq returning * into v_entry;
	end if;
	return public.qorpera_thread_entry(v_entry);
end $$;

do $$
declare v_name regprocedure;
begin
	for v_name in select procedure.oid::regprocedure from pg_catalog.pg_proc as procedure where procedure.pronamespace = 'public'::regnamespace
		and procedure.proname ~ '^qorpera_(withdraw_wish|thread_(open_wishes|wish_before|wish_decided|wish_withdrawn|wishes|wishes_on|wishes_named|wishes_asked|wishes_answered|wishes_behind|wishes_not_met|cut|stranger_says))$' loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker', v_name);
	end loop;
	grant execute on function public.qorpera_withdraw_wish(uuid,bigint) to authenticated;
end $$;

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_thread_hands_in(jsonb,jsonb)', E'\tv_id uuid;\n', E'\tv_id uuid;\n\tv_wishes jsonb;\n'],
		array['public.qorpera_thread_hands_in(jsonb,jsonb)', E'\tif v_revises then\n',
			E'\tv_wishes := public.qorpera_thread_wishes_named(v_thread.id, v_surface.id, p_hand_in -> ''wishes'');\n\tif v_wishes ? ''refused'' then return v_wishes; end if;\n\tif v_revises then\n'],
		array['public.qorpera_thread_hands_in(jsonb,jsonb)', E'\tperform public.qorpera_thread_speaks(v_thread, jsonb_build_object(''kind'', ''handed_in''',
			E'\tupdate public.qorpera_thread_hand_ins set wishes = v_wishes -> ''wishes'' where id = v_id;\n\tperform public.qorpera_thread_speaks(v_thread, jsonb_build_object(''kind'', ''handed_in'''],
		array['public.qorpera_to_prove_turn(public.qorpera_surface_sessions)', E'''shownWhen'', entry.shown_when, ''commitSha'', p_session.origin_ref ->> ''triesCommit'')\n',
			E'''shownWhen'', entry.shown_when, ''commitSha'', p_session.origin_ref ->> ''triesCommit'') || public.qorpera_thread_wishes_asked(p_session.tries_session_id)\n'],
		array['public.qorpera_native_surface_report_progress(uuid,uuid,uuid,text,jsonb,jsonb)', E'array[''status'', ''summary'', ''commands'', ''updatedAt'']', E'array[''status'', ''summary'', ''commands'', ''updatedAt'', ''wishes'']'],
		array['public.qorpera_native_surface_report_progress(uuid,uuid,uuid,text,jsonb,jsonb)', E'\tupdate public.qorpera_surface_sessions\n\tset\n\t\tcurrent_activity',
			E'\tp_checks_summary := public.qorpera_thread_stranger_says(v_session, p_checks_summary);\n\tupdate public.qorpera_surface_sessions\n\tset\n\t\tcurrent_activity'],
		array['public.qorpera_thread_hand_in_syncs(uuid)', E'\tif v_state = v_hand_in.state and (v_state <> ''sent_back'' or v_news is null) then return v_state; end if;\n',
			E'\tif v_state = v_hand_in.state and (v_state <> ''sent_back'' or v_news is null) then return v_state; end if;\n'
			|| E'\tif v_hand_in.state = ''trying'' and v_hand_in.wishes <> ''[]'' then\n'
			|| E'\t\tupdate public.qorpera_thread_hand_ins set wishes = public.qorpera_thread_wishes_answered(wishes, coalesce((select stranger.checks_summary -> ''wishes'' from public.qorpera_surface_sessions as stranger\n'
			|| E'\t\t\twhere stranger.tries_session_id = v_session.id and stranger.origin_ref ->> ''triesCommit'' = v_hand_in.head_sha and stranger.checks_summary ? ''wishes'' order by stranger.created_at desc limit 1), ''[]''))\n'
			|| E'\t\twhere id = v_hand_in.id;\n\tend if;\n'],
		array['public.qorpera_thread_hand_in_syncs(uuid)', E'v_tried.id is not null then v_tried.checks_summary ->> ''summary''\n',
			E'v_tried.id is not null then coalesce(public.qorpera_thread_wishes_not_met(v_hand_in.wishes, coalesce(v_tried.checks_summary -> ''wishes'', ''[]''), 1000), v_tried.checks_summary ->> ''summary'')\n'],
		array['public.qorpera_thread_turn(jsonb)', E'''company'', public.qorpera_threads_company_text(v_thread.profile_id)', E'''wishes'', public.qorpera_thread_wishes(v_thread), ''wishesBehind'', public.qorpera_thread_wishes_behind(v_thread),\n\t\t''company'', public.qorpera_threads_company_text(v_thread.profile_id)'],
		array['public.qorpera_read_thread(uuid,bigint,integer)', E'''mayDecide'', ', E'''wishes'', public.qorpera_thread_wishes_on(hand_in, v_user, v_editor), ''mayDecide'', '],
		array['public.qorpera_thread_entry(public.qorpera_thread_entries)', E'''handInId'', p_entry.hand_in_id, ', E'''handInId'', p_entry.hand_in_id, ''withdraws'', p_entry.withdraws, ']];
	v_target regprocedure;
	v_definition text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_target := to_regprocedure(v_patches[v_i][1]);
		if v_target is null then raise exception '20261001524800 has no %', v_patches[v_i][1]; end if;
		v_definition := pg_get_functiondef(v_target);
		if (char_length(v_definition) - char_length(replace(v_definition, v_patches[v_i][2], ''))) / char_length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001524800 does not know % any more (%)', v_patches[v_i][1], v_i; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $$;
