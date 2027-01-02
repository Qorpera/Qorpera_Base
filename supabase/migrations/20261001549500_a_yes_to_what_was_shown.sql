do $$
begin
	if to_regprocedure('public.qorpera_answer_shown_work(uuid,jsonb,boolean,text)') is null or to_regprocedure('public.qorpera_thread_cannot_open_says(uuid)') is null then
		raise exception '20261001549500 stands on 20261001523600 and 20261001539000' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_yes_was_shown(public.qorpera_surface_changes)') is not null then
		raise exception '20261001549500_a_yes_to_what_was_shown is already applied' using errcode = '55000'; end if;
end $$;

-- WHY: the calls that compare what was shown say so for their own transaction only. A call that compares nothing says nothing, and then nothing counts as shown.
create function public.qorpera_yes_was_shown(p_change public.qorpera_surface_changes)
returns boolean language sql stable security definer set search_path = '' as $$
	select coalesce(nullif(current_setting('qorpera.shown_to_yes', true), '')::jsonb ->> p_change.id::text = p_change.head_sha, false)
$$;

do $$
declare
	v_patches constant text[][] := array[
		array['public.qorpera_surface_guard_track_approval()', E'\treturn new;\n', E'\tif exists (select 1 from public.qorpera_surface_sessions as own where own.id = new.session_id and own.thread_id is not null) and not public.qorpera_yes_was_shown(new) then\n'
			|| E'\t\traise exception ''Say yes to it on its own page, where you see what it is.'' using errcode = ''55000'', detail = ''own_page'';\n\tend if;\n\treturn new;\n'],
		array['public.qorpera_answer_shown_work(uuid,jsonb,boolean,text)', E'\t\treturn public.qorpera_approve_session_all(p_session_id);\n',
			E'\t\tperform set_config(''qorpera.shown_to_yes'', p_shown::text, true);\n\t\tv_open := public.qorpera_approve_session_all(p_session_id);\n\t\tperform set_config(''qorpera.shown_to_yes'', '''', true);\n\t\treturn v_open;\n'],
		array['public.qorpera_review_surface_session(uuid,text,uuid,jsonb)', E'\t\tv_approved := public.qorpera_approve_session_all(p_session_id);\n',
			E'\t\tperform set_config(''qorpera.shown_to_yes'', (select jsonb_object_agg(shown.key, shown.value ->> 1) from jsonb_each(v_changes) as shown)::text, true);\n\t\tv_approved := public.qorpera_approve_session_all(p_session_id);\n\t\tperform set_config(''qorpera.shown_to_yes'', '''', true);\n'],
		-- WHY: here the thread stands because its member is to help it with a word. A word that only starts a round would be paid for, and what that round makes would be refused.
		array['public.qorpera_write_in_thread(uuid,uuid,text,uuid,uuid)', E'\t\tperform public.qorpera_thread_answers_with(p_thread_id, ''writes'', p_client_id::text, to_jsonb(v_seq));\n',
			E'\t\tperform public.qorpera_thread_answers_with(p_thread_id, ''writes'', p_client_id::text, to_jsonb(v_seq));\n\t\tif v_thread.state = ''back'' and public.qorpera_thread_why_code(v_thread.why) = ''back_not_starting'' then\n'
			|| E'\t\t\tupdate public.qorpera_threads set state = ''at_work'', why = null, changed_at = clock_timestamp(), rests_until = null, empty = 0, waited = 0 where id = p_thread_id;\n\t\tend if;\n'],
		array['public.qorpera_thread_why_code(text)', E'\t\twhen p_why like ''Three rounds moved nothing.%'' then ''back_empty''\n', E'\t\twhen p_why like ''Three rounds moved nothing.%'' then ''back_empty''\n\t\twhen p_why like ''Three versions in a row of "%'' then ''back_not_starting''\n'],
		array['public.qorpera_thread_preview_told()', E'\tif v_hand_in.does_not_start is not distinct from v_hand_in.head_sha then return null; end if;\n', E''],
		array['public.qorpera_thread_preview_told()', E'versions_not_started = (versions_not_started + 1) % 3 where', E'versions_not_started = case when does_not_start is distinct from head_sha then (versions_not_started + 1) % 3 else versions_not_started end where'],
		array['public.qorpera_thread_preview_told()', E'if v_hand_in.versions_not_started = 2 then', E'if v_hand_in.versions_not_started = 2 and v_hand_in.does_not_start is distinct from v_hand_in.head_sha then'],
		array['public.qorpera_thread_preview_told()', E'|| '' Mend it and hand it in again.''', E'|| '' This version is over. Mend it and hand in a new one: the same commit is not taken again.'''],
		-- WHY: a commit that does not start would only go round. What is mended has another one.
		array['public.qorpera_thread_hands_in(jsonb,jsonb)', E'\tif v_held.state = ''landing'' then\n', E'\tif exists (select 1 from public.qorpera_thread_hand_ins as over where over.thread_id = v_thread.id and over.repository = public.qorpera_thread_repository_name(v_surface) and over.does_not_start = v_head) then\n'
			|| E'\t\treturn public.qorpera_thread_refuses(''does_not_start'', ''This commit was built and does not start, so nobody could open it. Mend it and hand in the commit that holds the mend.''); end if;\n\tif v_held.state = ''landing'' then\n'],
		array['public.qorpera_thread_cannot_open(public.qorpera_thread_hand_ins)', E'and p_hand_in.state in (''trying'', ''waiting'') and preview.status', E'and (p_hand_in.state in (''trying'', ''waiting'') or p_hand_in.state = ''sent_back'' and preview.does_not_open = ''does_not_start'') and preview.status'],
		array['public.qorpera_surface_approval_block(public.qorpera_surface_sessions,uuid)', E'\tif p_session.thread_id is not null and public.qorpera_thread_cannot_open_says(p_session.id) is not null then return ''cannot_open''; end if;\n', E''],
		array['public.qorpera_surface_approval_block(public.qorpera_surface_sessions,uuid)', E'begin\n\tif p_session.thread_id is not null and not exists', E'begin\n\tif p_session.thread_id is not null and public.qorpera_thread_cannot_open_says(p_session.id) is not null then return ''cannot_open''; end if;\n\tif p_session.thread_id is not null and not exists'],
		array['public.qorpera_thread_cannot_open_says(uuid)', E'|| '' Its agent has been told.''', E'|| '' Its agent has been told and is at it again.'''],
		array['public.qorpera_thread_waits_for(uuid)', E'order by piece.since) || ''.''\n', E'order by piece.since) || ''.'' || coalesce((select '' Nobody has been able to open '' || string_agg(''"'' || left(shut.title, 120) || ''"'', '', '' order by shut.id) || '' yet, and nobody can say yes to it until then.'''
			|| E' from public.qorpera_thread_hand_ins as shut where shut.thread_id = p_thread_id and shut.state = ''waiting'' and public.qorpera_thread_cannot_open(shut) is not null), '''')\n']];
	v_definition text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		if v_i = 1 or v_patches[v_i - 1][1] <> v_patches[v_i][1] then v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure); end if;
		if (char_length(v_definition) - char_length(replace(v_definition, v_patches[v_i][2], ''))) / char_length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001549500 does not know % any more', v_patches[v_i][1]; end if;
		v_definition := replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
		if v_i = array_length(v_patches, 1) or v_patches[v_i + 1][1] <> v_patches[v_i][1] then execute v_definition; end if;
	end loop;
end $$;

revoke all on function public.qorpera_yes_was_shown(public.qorpera_surface_changes) from public, anon, authenticated, service_role, qorpera_secret_broker;
