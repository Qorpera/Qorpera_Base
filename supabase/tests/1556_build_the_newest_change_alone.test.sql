-- @fixture 1513_old_waiting_work.test.sql until "savepoint old_story;"
create function pg_temp.nc_repair() returns public.qorpera_surface_reconciliations language sql as $$ select * from public.qorpera_surface_reconciliations $$;
create function pg_temp.nc_meets(p_user uuid, p_both uuid[]) returns public.qorpera_surface_previews language plpgsql as $$
begin
	perform pg_temp.old_frame(p_user, p_both);
	return pg_temp.old_conflict(pg_temp.old_building(), p_both, 'src/a.ts');
end $$;
create function pg_temp.nc_press(p_user uuid, p_both uuid[]) returns text language sql as $$
	select pg_temp.cis_member_error(p_user, format('select public.qorpera_ensure_surface_reconciliation(%L, %L::uuid[], array[''src/a.ts''], true)', pg_temp.cis('shop'), p_both))
$$;
create function pg_temp.nc_on(p_user uuid, p_title text, p_head text, p_path text, p_bases uuid[]) returns uuid language plpgsql as $$
declare v_session uuid := (pg_temp.cis_member(p_user, format('select public.qorpera_start_surface_session(%L, %L, %L, ''member'', null, %L)', pg_temp.cis('shop'),
	'Please ' || p_title, p_title, jsonb_build_object('previewBaseChangeIds', p_bases))) ->> 'id')::uuid;
begin
	perform pg_temp.cis_change(v_session, p_title, p_head, p_path, true);
	return v_session;
end $$;
create function pg_temp.nc_works() returns bigint language sql as $$ select count(*) from public.qorpera_surface_sessions where is_internal $$;
create function pg_temp.nc_ahead() returns uuid[] language sql as $$
	select selected_change_ids from public.qorpera_surface_previews where status = 'composing' order by updated_at desc, created_at desc limit 1
$$;
savepoint nc_ready;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_old uuid; v_new uuid; v_both uuid[]; v_row public.qorpera_surface_previews; v_first uuid;
begin
	v_old := pg_temp.old_waits(v_dana, 'Menu', '2', 'src/a.ts');
	v_new := pg_temp.old_waits(v_dana, 'Footer', '3', 'src/a.ts');
	v_both := pg_temp.old_ids(v_old, v_new);
	perform pg_temp.old_says((select array_agg(selected_change_ids order by created_at) from public.qorpera_surface_previews where expires_at > clock_timestamp()) = array[pg_temp.old_ids(v_new)],
		'1: what is built ahead of time is the newest work alone', (select jsonb_agg(to_jsonb(p)) from public.qorpera_surface_previews as p));
	delete from public.qorpera_surface_previews;

	v_row := pg_temp.nc_meets(v_dana, v_both);
	perform pg_temp.old_says(v_row.status = 'failed' and (pg_temp.nc_repair()).status = 'failed' and (pg_temp.nc_repair()).session_id is null
		and (pg_temp.nc_repair()).error_detail = 'These changes overlap. Combine them to go on.', '2: looking at two that overlap starts nothing and says what can be done', pg_temp.nc_repair());
	perform pg_temp.old_says(pg_temp.nc_works() = 0, '2: and nobody works on it', null::text);

	perform pg_temp.old_says(pg_temp.nc_press(v_dana, v_both) = 'ok' and (pg_temp.nc_repair()).status = 'queued', '3: asking starts it', pg_temp.nc_repair());
	v_first := (pg_temp.nc_repair()).session_id;
	perform public.qorpera_surface_fail_reconciliation((pg_temp.nc_repair()).id, 'Both change the same line.');
	update public.qorpera_surface_previews set expires_at = clock_timestamp() - interval '1 minute';
	v_row := pg_temp.nc_meets(v_dana, v_both);
	perform pg_temp.old_says((pg_temp.nc_repair()).status = 'failed' and (pg_temp.nc_repair()).error_detail = 'Both change the same line.'
		and (select count(*) = 1 from public.qorpera_surface_sessions where is_internal), '4: one that failed is not tried again by looking, and keeps its reason', pg_temp.nc_repair());
	perform pg_temp.old_says(pg_temp.nc_press(v_dana, v_both) = 'ok' and (pg_temp.nc_repair()).status = 'queued' and (pg_temp.nc_repair()).session_id <> v_first, '5: but by asking', pg_temp.nc_repair());
end $$;
rollback to savepoint nc_ready;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_a uuid; v_b uuid; v_c uuid; v_apart uuid; v_three uuid[]; v_row public.qorpera_surface_previews;
begin
	v_a := pg_temp.old_waits(v_dana, 'Menu', '2', 'src/a.ts');
	v_b := pg_temp.nc_on(v_dana, 'Prices in the menu', '3', 'src/a.ts', pg_temp.old_ids(v_a));
	perform pg_temp.old_says(pg_temp.nc_ahead() = pg_temp.old_ids(v_a, v_b), '6: work that shares a file with the one it was built on is built with it', pg_temp.nc_ahead());
	v_c := pg_temp.nc_on(v_dana, 'Hours in the menu', '4', 'src/a.ts', pg_temp.old_ids(v_a));
	perform pg_temp.old_says(pg_temp.nc_works() = 0 and not exists (select 1 from public.qorpera_surface_reconciliations), '7: three in a row, from three sessions: recording the third starts nothing', pg_temp.nc_works());
	perform pg_temp.old_says(pg_temp.nc_ahead() = pg_temp.old_ids(v_a, v_c), '7: and it is built with what it stands on, not with the other one', pg_temp.nc_ahead());
	v_apart := pg_temp.nc_on(v_dana, 'Footer', '5', 'src/b.ts', pg_temp.old_ids(v_a));
	perform pg_temp.old_says(pg_temp.nc_ahead() = pg_temp.old_ids(v_apart), '8: work that shares no file with it is built alone', pg_temp.nc_ahead());
	delete from public.qorpera_surface_previews;

	v_three := pg_temp.old_ids(v_a, v_b, v_c);
	v_row := pg_temp.nc_meets(v_dana, v_three);
	perform pg_temp.old_says(v_row.status = 'failed' and pg_temp.nc_works() = 0 and (pg_temp.nc_repair()).error_detail = 'These changes overlap. Combine them to go on.',
		'9: nor does switching the three on', pg_temp.nc_repair());
	perform pg_temp.old_says(pg_temp.nc_press(v_dana, v_three) = 'ok' and pg_temp.nc_works() = 1 and (pg_temp.nc_repair()).status = 'queued', '9: pressing does', pg_temp.nc_repair());
end $$;
rollback to savepoint nc_ready;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_a uuid; v_b uuid; v_c uuid; v_row public.qorpera_surface_previews;
begin
	v_a := pg_temp.old_waits(v_dana, 'Menu', '2', 'src/a.ts');
	v_b := pg_temp.old_waits(v_dana, 'Prices', '3', 'src/a.ts');
	v_c := pg_temp.nc_on(v_dana, 'Prices in the menu', '4', 'src/a.ts', pg_temp.old_ids(v_a, v_b));
	delete from public.qorpera_surface_previews;
	v_row := pg_temp.nc_meets(v_dana, pg_temp.old_ids(v_c));
	perform pg_temp.old_says(v_row.status = 'failed' and pg_temp.nc_works() = 0, '10: looking at it without what it stands on starts nothing either', v_row);
	perform pg_temp.old_says(pg_temp.old_with(v_c) = '-', '10: and nobody says that it no longer fits the app', pg_temp.old_json(v_c) -> 'clashes');
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_discard_surface_session(%L)', v_a));
	perform pg_temp.old_says(pg_temp.nc_works() = 0, '11: throwing one of two it stands on away starts nothing, for the other one still waits', pg_temp.nc_works());
	perform pg_temp.cis_member(v_dana, format('select public.qorpera_discard_surface_session(%L)', v_b));
	perform pg_temp.old_says(pg_temp.nc_works() = 1, '11: with both gone it is work of one session, and is fitted as before', pg_temp.nc_works());
end $$;
rollback to savepoint nc_ready;

do $$
declare v_ids constant uuid[] := pg_temp.old_ids(pg_temp.old_waits(pg_temp.cis_dana(), 'Menu', '2', 'src/a.ts')); v_change public.qorpera_surface_changes%rowtype;
begin
	select change.* into strict v_change from public.qorpera_surface_changes as change where change.id = v_ids[1];
	v_change.clashes := jsonb_build_array(jsonb_build_object('change', null, 'base', 'main', 'head', v_change.head_sha));
	perform pg_temp.old_says(public.qorpera_surface_change_misfits(v_change, 'main'), '12: whoever asks whether a change still fits main, as the agent threads do, gets an answer', v_change.clashes);
	v_change.clashes := jsonb_build_array(jsonb_build_object('change', v_change.id, 'base', 'main', 'head', v_change.head_sha));
	perform pg_temp.old_says(not public.qorpera_surface_change_misfits(v_change, 'main'), '12: and a clash with other waiting work is none with main', v_change.clashes);
end $$;
rollback to savepoint nc_ready;
rollback;
