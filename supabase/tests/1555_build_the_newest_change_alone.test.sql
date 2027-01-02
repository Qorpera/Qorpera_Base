-- @fixture 1513_old_waiting_work.test.sql until "savepoint old_story;"
savepoint nc_ready;
create function pg_temp.nc_repair() returns public.qorpera_surface_reconciliations language sql as $$ select * from public.qorpera_surface_reconciliations $$;
create function pg_temp.nc_meets(p_user uuid, p_both uuid[]) returns public.qorpera_surface_previews language plpgsql as $$
begin
	perform pg_temp.old_frame(p_user, p_both);
	return pg_temp.old_conflict(pg_temp.old_building(), p_both, 'src/a.ts');
end $$;
create function pg_temp.nc_press(p_user uuid, p_both uuid[]) returns text language sql as $$
	select pg_temp.cis_member_error(p_user, format('select public.qorpera_ensure_surface_reconciliation(%L, %L::uuid[], array[''src/a.ts''], true)', pg_temp.cis('shop'), p_both))
$$;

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
	perform pg_temp.old_says(not exists (select 1 from public.qorpera_surface_sessions where is_internal), '2: and nobody works on it', null::text);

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
rollback;
