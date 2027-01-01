-- @fixture 1463_claude_pays_for_interface_sessions.test.sql until "savepoint cis_walk;"

create function pg_temp.old_start(p_user uuid, p_title text) returns uuid language sql as $$
	select (pg_temp.cis_member(p_user, format('select public.qorpera_start_surface_session(%L, %L, %L)', pg_temp.cis('shop'),
		'Please ' || p_title, p_title)) ->> 'id')::uuid
$$;
create function pg_temp.old_company_starts(p_title text) returns uuid language plpgsql as $$
declare v_talk jsonb := pg_temp.cis_post(pg_temp.cis_dana(), pg_temp.cwf_alice(), 'Make ' || p_title); v_id uuid;
begin
	v_id := (pg_temp.cis_host(v_talk, 'qorpera_native_surface_start_session', jsonb_build_object('p_surface_id', pg_temp.cis('shop'),
		'p_prompt', p_title, 'p_title', p_title, 'p_notify_on_ready', false, 'p_review_policy', 'checks_only')) ->> 'sessionId')::uuid;
	perform pg_temp.cwf_end(v_talk);
	return v_id;
end $$;
create function pg_temp.old_waits(p_user uuid, p_title text, p_head text, p_path text) returns uuid language plpgsql as $$
declare v_session uuid := pg_temp.old_start(p_user, p_title);
begin
	perform pg_temp.cis_change(v_session, p_title, p_head, p_path, true);
	return v_session;
end $$;
create function pg_temp.old_ids(variadic p_sessions uuid[]) returns uuid[] language sql as $$
	select array_agg(id order by created_at, seq, id) from public.qorpera_surface_changes where session_id = any(p_sessions)
		and status in ('staged', 'conflicted')
$$;
create function pg_temp.old_building() returns public.qorpera_surface_previews language plpgsql as $$
declare v_row public.qorpera_surface_previews;
begin
	perform pg_temp.cis_claim('code_repo');
	select * into strict v_row from public.qorpera_surface_previews where status = 'building';
	return v_row;
end $$;
create function pg_temp.old_ends(p_preview public.qorpera_surface_previews, p_status text, p_detail text default null, p_report jsonb default null)
returns public.qorpera_surface_previews language plpgsql as $$
declare v_row public.qorpera_surface_previews;
begin
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_preview(%L, %L, null, null, %L, %L, %L)',
		p_preview.id, p_status, p_report, p_detail, p_preview.lease_token));
	select * into v_row from public.qorpera_surface_previews where id = p_preview.id;
	return v_row;
end $$;
create function pg_temp.old_conflict(p_preview public.qorpera_surface_previews, p_tried uuid[], p_path text)
returns public.qorpera_surface_previews language sql as $$
	select pg_temp.old_ends(p_preview, 'conflicted', null, jsonb_build_object('paths', jsonb_build_array(p_path), 'changeIds', to_jsonb(p_tried)))
$$;
create function pg_temp.old_json(p_session uuid) returns jsonb language sql as $$
	select public.qorpera_surface_session_json(session) from public.qorpera_surface_sessions as session where id = p_session
$$;
create function pg_temp.old_with(p_session uuid) returns text language sql as $$
	select coalesce(string_agg(coalesce(clash ->> 'title', 'main'), ', ' order by place), '-')
	from jsonb_array_elements(pg_temp.old_json(p_session) -> 'clashes') with ordinality as item(clash, place)
$$;
create function pg_temp.old_frame(p_user uuid, p_changes uuid[] default null) returns jsonb language plpgsql as $$
begin
	if p_changes is not null then
		return pg_temp.cis_member(p_user, format('select public.qorpera_set_preview_selection(%L, %L::uuid[], null, ''{}''::uuid[], ''/'')',
			pg_temp.cis('shop'), p_changes)) -> 'primary';
	end if;
	return pg_temp.cis_member(p_user, format('select public.qorpera_get_surface_workspace(%L)', pg_temp.cis('shop'))) #> '{previewState,primary}';
end $$;
create function pg_temp.old_main(p_digit text) returns void language sql as $$
	update public.qorpera_surfaces set live_head_sha = repeat(p_digit, 40) where id = pg_temp.cis('shop')::uuid
$$;
create function pg_temp.old_reply(p_user uuid, p_session uuid, p_text text) returns void language sql as $$
	select pg_temp.cis_member(p_user, format('select public.qorpera_reply_surface_session(%L, %L)', p_session, p_text))::text::void
$$;
create function pg_temp.old_says(p_ok boolean, p_step text, p_seen anyelement) returns void language sql as $$
	select pg_temp.base_assert(p_ok, p_step || ': ' || coalesce(to_jsonb(p_seen)::text, 'nothing'))
$$;

insert into public.qorpera_member_default_models(user_id, coding_model, coding_effort) values (pg_temp.clp_owner(), 'gpt-6.2-sol', 'high');

savepoint old_story;
do $$
declare v_owner constant uuid := pg_temp.clp_owner(); v_one uuid; v_two uuid; v_three uuid; v_new uuid; v_turn jsonb; v_all uuid[];
	v_first public.qorpera_surface_previews; v_row public.qorpera_surface_previews; v_frame jsonb; v_next uuid; v_text text;
begin
	v_one := pg_temp.old_waits(v_owner, 'Old one', '2', 'src/gone.ts');
	v_two := pg_temp.old_waits(v_owner, 'Old two', '3', 'src/gone-too.ts');
	v_three := pg_temp.old_waits(v_owner, 'Old three', '4', 'src/still-here.ts');
	delete from public.qorpera_surface_previews;
	perform pg_temp.old_main('b');
	v_new := pg_temp.old_company_starts('Prices');
	v_turn := pg_temp.cis_turn(v_new);
	perform pg_temp.cis_change(v_new, 'Prices', '9', 'src/prices.ts');
	perform pg_temp.cis_checks(v_new, v_turn, 'passed');
	v_all := pg_temp.old_ids(v_one, v_two, v_three, v_new);

	v_first := pg_temp.old_building();
	perform pg_temp.old_says(v_first.selected_change_ids = v_all and v_first.focus_session_id = v_new, '1: one preview of all that waits', v_first);
	v_first := pg_temp.old_conflict(v_first, pg_temp.old_ids(v_one), 'src/gone.ts');
	perform pg_temp.old_says(v_first.status = 'failed' and v_first.stand_in_id is not null, '1: it cannot be made, and one with less in it is', v_first);
	perform pg_temp.cis_done(v_turn, '9');
	perform pg_temp.old_says((pg_temp.cis_session(v_new)).state = 'ready', '1: finished work is not sent back for what others left waiting',
		pg_temp.cis_line(v_new));
	perform pg_temp.old_says(not exists (select 1 from public.qorpera_surface_build_handbacks)
		and not exists (select 1 from public.qorpera_surface_session_messages where session_id = v_new and body like '%overlap%'),
		'1: nor is it told of a fault', pg_temp.cis_line(v_new));

	v_frame := pg_temp.old_frame(v_owner, v_all);
	v_first := pg_temp.old_building();
	perform pg_temp.old_says(v_first.selected_change_ids = v_all, '2: a member who looks asks for all of it', v_first);
	v_first := pg_temp.old_conflict(v_first, pg_temp.old_ids(v_one), 'src/gone.ts');
	perform pg_temp.old_says((pg_temp.old_frame(v_owner)) ->> 'status' = 'composing', '2: sees that one is being made', pg_temp.old_frame(v_owner));
	v_row := pg_temp.old_building();
	perform pg_temp.old_says(v_row.id = v_first.stand_in_id and v_row.selected_change_ids = pg_temp.old_ids(v_two, v_three, v_new),
		'2: the next leaves out only what does not fit', v_row);
	perform pg_temp.old_says(public.qorpera_surface_preview_selected(v_row.id), '2: and counts as looked at', v_row);
	v_row := pg_temp.old_conflict(v_row, pg_temp.old_ids(v_two), 'src/gone-too.ts');
	v_row := pg_temp.old_building();
	perform pg_temp.old_says(v_row.selected_change_ids = pg_temp.old_ids(v_three, v_new) and v_row.focus_session_id = v_new, '2: and the one after', v_row);
	perform pg_temp.old_says(pg_temp.old_frame(v_owner) ->> 'status' = 'building', '2: which is being built', pg_temp.old_frame(v_owner));
	v_row := pg_temp.old_ends(v_row, 'ready');
	v_frame := pg_temp.old_frame(v_owner);
	perform pg_temp.old_says(v_frame ->> 'status' = 'failed' and v_frame #>> '{kept,previewId}' = v_row.id::text
		and v_frame #> '{kept,leftOut}' = jsonb_build_array(jsonb_build_object('sessionId', v_one, 'title', 'Old one'),
			jsonb_build_object('sessionId', v_two, 'title', 'Old two')), '2: the member sees the work, and what is left out of it', v_frame);
	perform pg_temp.old_says(not exists (select 1 from public.qorpera_surface_sessions where is_internal), '2: nobody paid for combining', null::text);

	perform pg_temp.old_says(pg_temp.old_with(v_one) = 'main' and pg_temp.old_with(v_two) = 'main' and pg_temp.old_with(v_three) = '-'
		and pg_temp.old_with(v_new) = '-', '3: the old ones that no longer fit say so, and only they',
		array[pg_temp.old_with(v_one), pg_temp.old_with(v_two), pg_temp.old_with(v_three), pg_temp.old_with(v_new)]);
	perform pg_temp.old_says(pg_temp.old_json(v_one) #> '{clashes,0,paths}' = '["src/gone.ts"]', '3: with the files', pg_temp.old_json(v_one) -> 'clashes');
	perform pg_temp.old_says(public.qorpera_native_surface_inspect_session(pg_temp.clp_company(), v_one) -> 'clashes' = pg_temp.old_json(v_one) -> 'clashes',
		'3: to the agents too', public.qorpera_native_surface_inspect_session(pg_temp.clp_company(), v_one));

	v_next := pg_temp.old_company_starts('Opening hours');
	v_turn := pg_temp.cis_turn(v_next);
	perform pg_temp.cis_change(v_next, 'Opening hours', '8', 'src/hours.ts');
	select * into v_row from public.qorpera_surface_previews where focus_session_id = v_next;
	perform pg_temp.old_says(v_row.selected_change_ids = pg_temp.old_ids(v_three, v_new, v_next), '4: what is known not to fit is not tried again', v_row);
	perform pg_temp.old_main('c');
	perform pg_temp.old_says(pg_temp.old_with(v_one) = '-', '4: until main moves, when nobody knows', pg_temp.old_with(v_one));
	perform pg_temp.cis_change(v_next, 'Closed days', '7', 'src/hours.ts');
	select * into v_row from public.qorpera_surface_previews where base_sha = repeat('c', 40);
	perform pg_temp.old_says(cardinality(v_row.selected_change_ids) = 6, '4: and all are tried once more', v_row);
	perform pg_temp.cis_service(format('select public.qorpera_surface_update_rebased_changes(%L, %L, null, ''[]'', %L, array[''src/gone.ts''])',
		pg_temp.cis('shop'), v_one, (pg_temp.old_ids(v_one))[1]));
	select string_agg(clash ->> 'base', ',') into v_text from public.qorpera_surface_changes cross join jsonb_array_elements(clashes) as clash
	where session_id = v_one;
	perform pg_temp.old_says(v_text = repeat('c', 40), '4: a landing that finds it says so as well', v_text);
end $$;
rollback to savepoint old_story;

do $$
declare v_owner constant uuid := pg_temp.clp_owner(); v_dana constant uuid := pg_temp.cis_dana(); v_old uuid; v_new uuid; v_turn jsonb; v_both uuid[];
	v_row public.qorpera_surface_previews; v_frame jsonb; v_repair public.qorpera_surface_sessions; v jsonb;
	v_note constant text := 'These changes overlap and are paid for by different accounts, so nothing combines them by itself. Combine them yourself to go on.';
begin
	v_old := pg_temp.old_waits(v_owner, 'Blue header', '2', 'src/a.ts');
	delete from public.qorpera_surface_previews;
	v_new := pg_temp.old_company_starts('Green header');
	v_turn := pg_temp.cis_turn(v_new);
	perform pg_temp.cis_change(v_new, 'Green header', '9', 'src/a.ts');
	perform pg_temp.cis_checks(v_new, v_turn, 'passed');
	v_both := pg_temp.old_ids(v_old, v_new);
	v_row := pg_temp.old_conflict(pg_temp.old_building(), v_both, 'src/a.ts');
	perform pg_temp.cis_done(v_turn, '9');
	perform pg_temp.old_says((pg_temp.cis_session(v_new)).state = 'ready', '5: two that exclude each other: the newest is still finished', pg_temp.cis_line(v_new));
	perform pg_temp.old_says(pg_temp.old_with(v_old) = 'Green header' and pg_temp.old_with(v_new) = 'Blue header', '5: each of the two names the other',
		array[pg_temp.old_with(v_old), pg_temp.old_with(v_new)]);
	perform pg_temp.old_says((select count(*) = 2 from public.qorpera_surface_session_messages where body = v_note and session_id in (v_old, v_new)),
		'5: and says how to go on', pg_temp.cis_line(v_old));
	v_row := pg_temp.old_building();
	perform pg_temp.old_says(v_row.selected_change_ids = pg_temp.old_ids(v_new), '5: the preview holds the newest work', v_row);
	perform pg_temp.old_ends(v_row, 'ready');
	perform pg_temp.old_frame(v_dana, v_both);
	v_row := pg_temp.old_conflict(pg_temp.old_building(), v_both, 'src/a.ts');
	v_frame := pg_temp.old_frame(v_dana);
	perform pg_temp.old_says(v_frame #> '{kept,leftOut}' = jsonb_build_array(jsonb_build_object('sessionId', v_old, 'title', 'Blue header')),
		'5: at once, since it is built already', v_frame);

	perform pg_temp.cis_member(v_dana, format('select public.qorpera_select_surface_track_preview(%L, null, %L::uuid[], ''/'')', pg_temp.cis('shop'),
		array[v_old, v_new]));
	v_row := pg_temp.old_conflict(pg_temp.old_building(), v_both, 'src/a.ts');
	v_frame := pg_temp.old_frame(v_dana);
	perform pg_temp.old_says(v_frame ->> 'status' = 'failed' and not coalesce(v_frame -> 'kept', '{}') ? 'leftOut',
		'6: who asks for the two of them is told that it failed', v_frame);
	v := pg_temp.cis_member(v_dana, format('select public.qorpera_ensure_surface_reconciliation(%L, %L::uuid[], array[''src/a.ts''], true)',
		pg_temp.cis('shop'), v_both));
	select * into strict v_repair from public.qorpera_surface_sessions where is_internal;
	perform pg_temp.old_says(v ->> 'status' = 'queued' and pg_temp.cis_paid(v_repair.claude_binding_id)
		and (select status = 'reconciling' from public.qorpera_surface_previews where id = v_row.id), '6: and combines them by asking, as before', v);
	perform pg_temp.old_says(pg_temp.old_with(v_old) = '-' and pg_temp.old_with(v_new) = '-', '6: while that runs they do not exclude each other',
		array[pg_temp.old_with(v_old), pg_temp.old_with(v_new)]);
	perform public.qorpera_surface_fail_reconciliation((v ->> 'id')::uuid, 'Failed');
	perform pg_temp.old_says(pg_temp.old_with(v_old) = 'Green header', '6: once it failed they do again', pg_temp.old_with(v_old));
	update public.qorpera_surface_changes set status = 'discarded' where session_id = v_old;
	perform pg_temp.old_says(pg_temp.old_with(v_new) = '-', '6: and not when one of them is gone', pg_temp.old_with(v_new));
end $$;
rollback to savepoint old_story;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_old uuid; v_new uuid; v_turn jsonb; v_both uuid[]; v_row public.qorpera_surface_previews;
	v_repair public.qorpera_surface_sessions; v_change uuid;
begin
	v_old := pg_temp.old_waits(v_dana, 'Menu', '2', 'src/a.ts');
	delete from public.qorpera_surface_previews;
	v_new := pg_temp.old_company_starts('Footer');
	v_turn := pg_temp.cis_turn(v_new);
	v_change := pg_temp.cis_change(v_new, 'Footer', '9', 'src/a.ts');
	perform pg_temp.cis_checks(v_new, v_turn, 'passed');
	v_both := pg_temp.old_ids(v_old, v_new);
	v_row := pg_temp.old_conflict(pg_temp.old_building(), v_both, 'src/a.ts');
	select * into strict v_repair from public.qorpera_surface_sessions where is_internal;
	perform pg_temp.old_says(v_row.status = 'reconciling' and v_row.stand_in_id is null and pg_temp.cis_paid(v_repair.claude_binding_id)
		and pg_temp.old_with(v_old) = '-', '7: one payer: the platform combines them, as before', v_row);
	perform public.qorpera_surface_fail_reconciliation((v_repair.origin_ref ->> 'reconciliationId')::uuid, 'It could not be done');
	select * into v_row from public.qorpera_surface_previews where id = v_row.id;
	perform pg_temp.old_says(v_row.status = 'failed' and v_row.stand_in_id is not null and pg_temp.old_with(v_old) = 'Footer',
		'7: when that fails, the newest work is shown alone', v_row);
	perform pg_temp.cis_done(v_turn, '9');
	perform pg_temp.old_says((pg_temp.cis_session(v_new)).state = 'ready', '7: and is not sent back either', pg_temp.cis_line(v_new));
	v_row := pg_temp.old_building();
	perform pg_temp.old_says(v_row.selected_change_ids = pg_temp.old_ids(v_new), '7: alone', v_row);

	perform pg_temp.old_ends(v_row, 'failed', E'PREVIEW_BUILD_FAILED\nThe build broke.');
	perform pg_temp.old_reply(v_dana, v_new, 'Once more');
	v_turn := pg_temp.cis_turn(v_new);
	perform pg_temp.cis_checks(v_new, v_turn, 'passed');
	perform pg_temp.old_frame(v_dana, v_both);
	v_row := pg_temp.old_ends(pg_temp.old_building(), 'failed', E'PREVIEW_BUILD_FAILED\nTogether they break.');
	perform pg_temp.old_says(public.qorpera_surface_checks_failure(pg_temp.cis_session(v_new)) is null, '8: a build of both that breaks is not its fault',
		public.qorpera_surface_checks_failure(pg_temp.cis_session(v_new)));
	v_row := pg_temp.old_building();
	perform pg_temp.old_says(v_row.selected_change_ids = pg_temp.old_ids(v_new), '8: so its own is built', v_row);
	perform pg_temp.old_ends(v_row, 'failed', E'PREVIEW_BUILD_FAILED\nThe build broke.');
	perform pg_temp.cis_done(v_turn, '9');
	perform pg_temp.old_says((pg_temp.cis_session(v_new)).state = 'queued' and pg_temp.cis_line(v_new)
		= E'Automated verify review (attempt 1 of 3): Fix the preview before finishing. PREVIEW_BUILD_FAILED\nThe build broke.',
		'8: and its own fault does send it back', pg_temp.cis_line(v_new));

	v_turn := pg_temp.cis_turn(v_new);
	perform pg_temp.cis_checks(v_new, v_turn, 'passed');
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_select_surface_track_preview(%L, %L, null, ''/'')', pg_temp.cis('shop'), v_new));
	v_row := pg_temp.old_ends(pg_temp.old_building(), 'failed', E'PREVIEW_BUILD_NO_HOURS\nNo hours left.');
	perform pg_temp.old_says(v_row.status = 'failed' and public.qorpera_surface_checks_failure(pg_temp.cis_session(v_new)) is null,
		'9: no computer hours is nothing it can mend', v_row);
	perform pg_temp.old_frame(v_dana, v_both);
	v_row := pg_temp.old_ends(pg_temp.old_building(), 'failed', E'PREVIEW_BUILD_NO_HOURS\nNo hours left.');
	perform pg_temp.old_says(v_row.stand_in_id is null and not exists (select 1 from public.qorpera_surface_previews where status = 'composing'),
		'9: and then nothing else is built either', v_row);
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_select_surface_track_preview(%L, %L, null, ''/'')', pg_temp.cis('shop'), v_new));
	perform pg_temp.old_ends(pg_temp.old_building(), 'failed', 'Surface preview build failed');
	perform pg_temp.old_says(public.qorpera_surface_checks_failure(pg_temp.cis_session(v_new)) is null, '9: nor is a fault of the platform', null::text);
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_select_surface_track_preview(%L, %L, null, ''/'')', pg_temp.cis('shop'), v_new));
	perform pg_temp.old_ends(pg_temp.old_building(), 'failed', E'APP_HOST_NOT_AVAILABLE\nQorpera''s own machines could not start the app.');
	perform pg_temp.old_says(public.qorpera_surface_checks_failure(pg_temp.cis_session(v_new)) is null, '9: nor is an app that no machine of ours could start', null::text);
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_select_surface_track_preview(%L, %L, null, ''/'')', pg_temp.cis('shop'), v_new));
	perform pg_temp.old_ends(pg_temp.old_building(), 'failed', E'APP_HOST_DEPLOY_FAILED_422 APP_START_FAILED\nNothing answered on the app''s address within the time.');
	perform pg_temp.old_says(public.qorpera_surface_checks_failure(pg_temp.cis_session(v_new)) = E'Fix the preview before finishing. APP_HOST_DEPLOY_FAILED_422 APP_START_FAILED\nNothing answered on the app''s address within the time.',
		'9: but one from which nothing answers is its own', public.qorpera_surface_checks_failure(pg_temp.cis_session(v_new)));

	perform pg_temp.cis_member(v_dana, format('select public.qorpera_select_surface_track_preview(%L, %L, null, ''/'')', pg_temp.cis('shop'), v_new));
	v_row := pg_temp.old_conflict(pg_temp.old_building(), array[v_change], 'src/a.ts');
	perform pg_temp.old_says(v_row.status = 'reconciling' and public.qorpera_surface_checks_failure(pg_temp.cis_session(v_new)) is null,
		'10: work that no longer fits main is brought up to date by the platform first', v_row);
	select * into strict v_repair from public.qorpera_surface_sessions where is_internal and state = 'reconciling' order by created_at desc limit 1;
	perform public.qorpera_surface_fail_reconciliation((v_repair.origin_ref ->> 'reconciliationId')::uuid, 'It could not be done');
	perform pg_temp.cis_done(v_turn, '9');
	perform pg_temp.old_says((pg_temp.cis_session(v_new)).state = 'queued' and pg_temp.cis_line(v_new)
		= 'Automated verify review (attempt 2 of 3): Your changes no longer fit main as it is now: src/a.ts. Bring your branch up to the current '
		|| 'main, update your change with coding_record_change and finish again.', '10: and if that fails the session is told what to do',
		pg_temp.cis_line(v_new));
end $$;
rollback to savepoint old_story;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_old uuid; v_new uuid; v_turn jsonb; v_row public.qorpera_surface_previews; v_before text;
	v_told constant text := 'Fix the preview before finishing. Preview reconciliation failed: These changes are paid for by different accounts. '
		|| 'Combine them yourself to go on.'; v_case text; v_wake uuid;
begin
	v_old := pg_temp.old_waits(pg_temp.clp_owner(), 'Old one', '2', 'src/gone.ts');
	v_new := pg_temp.old_company_starts('Prices');
	for v_round in 1 .. 2 loop
		v_turn := pg_temp.cis_turn(v_new);
		if v_round = 1 then perform pg_temp.cis_change(v_new, 'Prices', '9', 'src/prices.ts'); end if;
		perform pg_temp.cis_checks(v_new, v_turn, 'passed');
		perform pg_temp.cis_done(v_turn, '9');
		perform public.qorpera_native_surface_request_verification_handback(pg_temp.clp_company(), v_new, 'verify', v_told);
	end loop;
	v_turn := pg_temp.cis_turn(v_new);
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L,
		p_outcome => ''blocked'', p_summary => ''Others wait.'', p_needs => ''Who combines them?'', p_options => ''[]''))', v_turn ->> 'worker',
		(select lease_token from public.qorpera_coding_sessions where worker_id = (v_turn ->> 'worker')::uuid)));
	perform pg_temp.c4_end_job((v_turn ->> 'runId')::uuid, 'completed');
	perform pg_temp.old_says((pg_temp.cis_session(v_new)).state = 'needs_input', '11: a session that gave up because of others', pg_temp.cis_session(v_new));
	v_wake := (pg_temp.cis_escalation(v_new)).id;
	delete from public.qorpera_surface_previews;

	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
	values (pg_temp.clp_company(), v_new, 'agent', 'Try once more.');
	foreach v_case in array array['member', 'own', 'asks', 'long ago', 'discarded', 'checks'] loop
		begin
			if v_case = 'member' then
				insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, body)
				values (pg_temp.clp_company(), v_new, 'member', 'Wait.');
			elsif v_case = 'own' then
				update public.qorpera_surface_build_handbacks set followup = E'Fix the preview before finishing. PREVIEW_BUILD_FAILED\nBroke.';
			elsif v_case = 'asks' then
				delete from public.qorpera_surface_build_handbacks;
			elsif v_case = 'long ago' then
				update public.qorpera_surface_build_handbacks set created_at = created_at - interval '15 days';
			elsif v_case = 'discarded' then
				update public.qorpera_surface_changes set status = 'discarded' where session_id = v_new;
			else
				update public.qorpera_surface_sessions set checks_summary = '{"status":"failed"}' where id = v_new;
			end if;
			perform pg_temp.old_says(public.qorpera_surface_finish_again() = 0 and (pg_temp.cis_session(v_new)).state = 'needs_input',
				'11: left alone: ' || v_case, pg_temp.cis_session(v_new));
			raise exception 'old-undo';
		exception when raise_exception then if sqlerrm <> 'old-undo' then raise; end if;
		end;
	end loop;

	perform pg_temp.old_says(public.qorpera_surface_finish_again() = 1 and public.qorpera_surface_finish_again() = 0, '12: it goes on, once', null::text);
	perform pg_temp.old_says((pg_temp.cis_session(v_new)).state = 'queued' and (pg_temp.cis_session(v_new)).question is null
		and (select status = 'cancelled' from public.qorpera_wake_occurrences where id = v_wake), '12: and nobody is asked any more', pg_temp.cis_session(v_new));
	perform pg_temp.old_says(not exists (select 1 from public.qorpera_surface_build_handbacks where state = 'queued'),
		'12: with words that do not go stale while the plan that pays is used up', null::text);
	perform pg_temp.old_says((select selected_change_ids = pg_temp.old_ids(v_old, v_new) and status = 'composing' from public.qorpera_surface_previews),
		'12: its preview is made', (select to_jsonb(p) from public.qorpera_surface_previews as p));
	v_turn := pg_temp.cis_turn(v_new);
	select input_text into v_before from public.qorpera_coding_session_turns where worker_id = (v_turn ->> 'worker')::uuid order by sequence desc limit 1;
	perform pg_temp.old_says(v_before like 'The preview failed because of other waiting work, not because of yours.%', '12: its turn says why', v_before);
	perform pg_temp.cis_checks(v_new, v_turn, 'passed');
	v_row := pg_temp.old_conflict(pg_temp.old_building(), pg_temp.old_ids(v_old), 'src/gone.ts');
	perform pg_temp.cis_done(v_turn, '9');
	perform pg_temp.old_says((pg_temp.cis_session(v_new)).state = 'ready', '12: and is finished', pg_temp.cis_line(v_new));

	perform pg_temp.old_reply(v_dana, v_new, 'Go on');
	for v_round in 1 .. 4 loop
		v_turn := pg_temp.cis_turn(v_new);
		perform pg_temp.cis_checks(v_new, v_turn, 'passed');
		perform pg_temp.cis_done(v_turn, '9');
		perform public.qorpera_native_surface_request_verification_handback(pg_temp.clp_company(), v_new, 'verify', v_told);
	end loop;
	perform pg_temp.old_says((pg_temp.cis_session(v_new)).state = 'failed' and public.qorpera_surface_finish_again() = 1
		and (pg_temp.cis_session(v_new)).state = 'queued', '12: one that was sent back three times goes on too', pg_temp.cis_session(v_new));
end $$;
rollback to savepoint old_story;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_old uuid; v_ways uuid[]; v_way uuid; v_row public.qorpera_surface_previews; v_role text; v_name text;
begin
	v_old := pg_temp.old_waits(pg_temp.clp_owner(), 'Old one', '2', 'src/a.ts');
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_start_surface_session(%L, ''Two ways'', ''Two ways'', p_exploration_count => 2)',
		pg_temp.cis('shop')));
	select array_agg(id order by created_at, id) into v_ways from public.qorpera_surface_sessions where exploration_id is not null;
	v_way := v_ways[1];
	delete from public.qorpera_surface_previews;
	perform pg_temp.cis_change(v_way, 'Way one', '9', 'src/a.ts');
	update public.qorpera_surface_sessions set base_sha = repeat('1', 40) where id = v_way;
	v_row := pg_temp.old_building();
	perform pg_temp.old_says(v_row.exploration_session_id = v_way and v_row.selected_change_ids = pg_temp.old_ids(v_old), '13: a version on top of what waits', v_row);
	perform pg_temp.old_conflict(v_row, pg_temp.old_ids(v_old), 'src/a.ts');
	perform public.qorpera_surface_fail_reconciliation((select id from public.qorpera_surface_reconciliations), 'It could not be done');
	v_row := pg_temp.old_building();
	perform pg_temp.old_says(v_row.exploration_session_id = v_way and v_row.selected_change_ids = '{}', '13: is shown by itself when that fails', v_row);

	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		for v_name in select p.oid::regprocedure::text from pg_catalog.pg_proc as p where p.pronamespace = 'public'::regnamespace and p.proname in (
			'qorpera_surface_main_now', 'qorpera_surface_preview_authors', 'qorpera_surface_preview_focus', 'qorpera_surface_preview_stand_in',
			'qorpera_surface_preview_as_shown', 'qorpera_surface_preview_left_out', 'qorpera_surface_preview_leave_out', 'qorpera_surface_note_clash',
			'qorpera_surface_change_misfits', 'qorpera_surface_session_clashes', 'qorpera_surface_preview_part', 'qorpera_surface_preview_needs_stand_in',
			'qorpera_surface_own_preview_failure', 'qorpera_surface_finish_again', 'qorpera_surface_preview_selected', 'qorpera_surface_preview_kept_frame',
			'qorpera_surface_note_unpaid_repair', 'qorpera_surface_hold_unpaid_repair') loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, v_name, 'execute'), v_role || ' calls ' || v_name);
		end loop;
	end loop;
end $$;
rollback;
