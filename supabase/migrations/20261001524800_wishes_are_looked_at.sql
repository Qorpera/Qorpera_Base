set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_thread_wishes(public.qorpera_threads)') is not null then
		raise exception '20261001524800_wishes_are_looked_at is already applied'; end if;
	if to_regprocedure('public.qorpera_refuse_hand_in(uuid,jsonb,text[],text)') is null then
		raise exception '20261001524800 needs 20261001524000'; end if;
end $$;

alter table public.qorpera_thread_hand_ins add column wishes jsonb not null default '[]' check (jsonb_typeof(wishes) = 'array' and jsonb_array_length(wishes) <= 8);

-- WHY: a yes is said before the work lands, so what somebody asks for while it lands is asked after the yes and stays open.
create function public.qorpera_thread_decided_at(p_thread_id uuid, p_surface_id uuid)
returns timestamptz language sql stable security definer set search_path = '' as $$
	select coalesce(max(case when word.kind = 'landed' then coalesce((select max(job.created_at) from public.qorpera_surface_jobs as job where job.surface_id = p_surface_id and job.kind = 'land_change'
			and (job.payload ->> 'changeId' = hand_in.change_id::text or job.payload -> 'changeIds' ? hand_in.change_id::text)), word.at) else word.at end), '-infinity')
	from public.qorpera_thread_entries as word join public.qorpera_thread_hand_ins as hand_in on hand_in.id = word.hand_in_id and hand_in.surface_id = p_surface_id
	where word.thread_id = p_thread_id and word.kind in ('landed', 'undone', 'dropped')
$$;

create function public.qorpera_thread_open_wishes(p_thread_id uuid, p_surface_id uuid)
returns setof public.qorpera_thread_entries language sql stable security definer set search_path = '' as $$
	select entry.* from public.qorpera_thread_entries as entry join public.qorpera_thread_hand_ins as asked on asked.id = entry.hand_in_id and asked.thread_id = p_thread_id and asked.surface_id = p_surface_id
	where entry.thread_id = p_thread_id and entry.kind = 'said' and entry.from_kind = 'member' and entry.answers is null and entry.at > public.qorpera_thread_decided_at(p_thread_id, p_surface_id)
	order by entry.seq desc limit 8
$$;

create function public.qorpera_thread_wish_before(p_thread_id uuid, p_surface_id uuid, p_wish bigint)
returns jsonb language sql stable security definer set search_path = '' as $$
	select said.value from public.qorpera_thread_hand_ins as hand_in cross join lateral jsonb_array_elements(hand_in.wishes) as said(value)
	where hand_in.thread_id = p_thread_id and hand_in.surface_id = p_surface_id and (said.value ->> 'wish')::bigint = p_wish order by hand_in.changed_at desc, hand_in.id limit 1
$$;

create function public.qorpera_thread_wishes_named(p_thread_id uuid, p_surface_id uuid, p_named jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_entry public.qorpera_thread_entries%rowtype; v_named jsonb; v_before jsonb; v_wishes jsonb := '[]'; v_missing text;
begin
	if coalesce(jsonb_typeof(p_named), 'null') not in ('null', 'array') or exists (select 1 from jsonb_array_elements(case when jsonb_typeof(p_named) = 'array' then p_named else '[]' end) as named(value)
		where jsonb_typeof(named.value -> 'wish') is distinct from 'number' or jsonb_typeof(named.value -> 'done') is distinct from 'boolean' or jsonb_typeof(named.value -> 'did') is distinct from 'string'
			or char_length(btrim(named.value ->> 'did')) not between 1 and 300) then
		raise exception 'wishes names each wish by its number, with done true or false and did, one sentence of 1 to 300 characters' using errcode = '22023'; end if;
	for v_entry in select wish.* from public.qorpera_thread_open_wishes(p_thread_id, p_surface_id) as wish order by wish.seq loop
		select named.value into v_named from jsonb_array_elements(case when jsonb_typeof(p_named) = 'array' then p_named else '[]' end) as named(value) where (named.value ->> 'wish')::numeric = v_entry.seq limit 1;
		v_before := public.qorpera_thread_wish_before(p_thread_id, p_surface_id, v_entry.seq);
		if v_before ->> 'met' = 'not_met' then v_before := null; end if;
		if v_named is null and v_before ->> 'did' is null and jsonb_typeof(p_named) = 'array' then
			v_missing := concat_ws('; ', v_missing, format('%s, %s: "%s"', v_entry.seq, v_entry.from_name, left(v_entry.says, 200)));
		end if;
		v_wishes := v_wishes || jsonb_build_object('wish', v_entry.seq, 'by', v_entry.from_name, 'says', left(v_entry.says, 1000), 'at', public.qorpera_thread_time(v_entry.at),
			'done', coalesce(v_named -> 'done', v_before -> 'done', 'null'), 'did', coalesce(btrim(v_named ->> 'did'), v_before ->> 'did'), 'met', null, 'saw', null);
	end loop;
	if v_missing is not null then
		return public.qorpera_thread_refuses('wishes_open', 'Somebody asked for this on its card, and you do not say what you did about it: ' || v_missing
			|| '. Name each in wishes by its number: done true and, in one sentence, what you changed because of it, or done false and why not.'); end if;
	return jsonb_build_object('wishes', v_wishes);
end $$;

-- WHY: the stranger hears what a person asked for and not what the maker says of it, or it would look for the answer it was given.
create function public.qorpera_thread_wishes_asked(p_envelope_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce((select jsonb_build_object('wishes', jsonb_agg(jsonb_build_object('wish', wish.value -> 'wish', 'by', wish.value -> 'by', 'says', wish.value -> 'says') order by wish.place))
		from public.qorpera_thread_hand_ins as hand_in cross join lateral jsonb_array_elements(hand_in.wishes) with ordinality as wish(value, place)
		where hand_in.session_id = p_envelope_id and wish.value -> 'done' is distinct from 'false' having count(*) > 0), '{}')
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
declare v_asked jsonb; v_answers constant jsonb := p_checks -> 'wishes'; v_open text; v_not text;
begin
	if p_checks is null or not p_checks ? 'wishes' then return p_checks; end if;
	v_asked := case when p_stranger.tries_session_id is not null and not p_stranger.origin_ref ? 'looksAt' then public.qorpera_thread_wishes_asked(p_stranger.tries_session_id) -> 'wishes' end;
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
	select coalesce(jsonb_agg(jsonb_build_object('wish', wish.seq, 'thing', surface.slug, 'by', wish.from_name, 'at', public.qorpera_thread_time(wish.at), 'says', left(wish.says, 1000),
		'done', coalesce(before.value -> 'done', 'null'), 'did', before.value -> 'did', 'met', before.value -> 'met', 'saw', before.value -> 'saw') order by wish.seq), '[]')
	from (select distinct hand_in.surface_id from public.qorpera_thread_hand_ins as hand_in where hand_in.thread_id = p_thread.id) as known
	join public.qorpera_surfaces as surface on surface.id = known.surface_id
	cross join lateral public.qorpera_thread_open_wishes(p_thread.id, known.surface_id) as wish
	cross join lateral (select public.qorpera_thread_wish_before(p_thread.id, known.surface_id, wish.seq) as value) as before
$$;

do $$
declare v_name regprocedure;
begin
	for v_name in select procedure.oid::regprocedure from pg_catalog.pg_proc as procedure where procedure.pronamespace = 'public'::regnamespace
		and procedure.proname ~ '^qorpera_thread_(decided_at|open_wishes|wish_before|wishes|wishes_named|wishes_asked|wishes_answered|wishes_not_met|cut|stranger_says)$' loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker', v_name);
	end loop;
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
		array['public.qorpera_thread_turn(jsonb)', E'''company'', public.qorpera_threads_company_text(v_thread.profile_id)', E'''wishes'', public.qorpera_thread_wishes(v_thread),\n\t\t''company'', public.qorpera_threads_company_text(v_thread.profile_id)'],
		array['public.qorpera_read_thread(uuid,bigint,integer)', E'''mayDecide'', ', E'''wishes'', hand_in.wishes, ''mayDecide'', ']];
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
