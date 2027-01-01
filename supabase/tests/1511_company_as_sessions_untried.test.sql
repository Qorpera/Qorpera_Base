-- @fixture 1514_found_false_ends_as_false.test.sql until "savepoint ff_ready;"

create function pg_temp.ut_read() returns jsonb language sql as $$
	select pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company()))
$$;
create function pg_temp.ut_goes_live(p_session uuid) returns jsonb language plpgsql as $$
declare v_surface constant uuid := (pg_temp.cis_session(p_session)).surface_id;
begin
	set local session_replication_role = replica;
	update public.qorpera_profiles set created_at = now() - interval '2 days' where id = pg_temp.clp_company();
	update public.qorpera_surfaces set publish_target = 'github_push', external_host_url = 'https://shop.example' where id = v_surface;
	update public.qorpera_surface_changes set status = 'merged', resolved_at = now() - interval '1 minute', published_at = now() - interval '1 minute' where session_id = p_session;
	set local session_replication_role = origin;
	return (select item.value from jsonb_array_elements(pg_temp.ut_read() #> '{day,live}') as item(value)
		where item.value ->> 'title' = (select surface.title from public.qorpera_surfaces as surface where surface.id = v_surface));
end $$;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_turn jsonb; v_read jsonb; v_tried boolean;
begin
	foreach v_tried in array array[false, true] loop begin
		perform pg_temp.ff_direct();
		if v_tried then
			perform pg_temp.ff_builds(v, '2', '{"shown":true}');
			set local session_replication_role = replica;
			update public.qorpera_surface_sessions set turn_requested_by_user_id = pg_temp.cis_dana() where id = v;
			set local session_replication_role = origin;
			perform pg_temp.st_tries(v, 'passed', 'It is there.');
			perform pg_temp.base_assert((select change.approved_by_user_id from public.qorpera_surface_changes as change where change.session_id = v) = pg_temp.cis_dana(),
				'the platform notes who asked for it where a yes would stand');
			perform pg_temp.base_assert(pg_temp.ff_lands(v), 'what a stranger tried lands by itself: ' || to_jsonb(pg_temp.cis_session(v))::text);
			perform pg_temp.base_assert(not pg_temp.ut_read() -> 'needs' @> jsonb_build_array(jsonb_build_object('sessionId', v)), 'and waits for nobody');
			v_read := pg_temp.ut_goes_live(v);
			perform pg_temp.base_assert(v_read @> '{"changes":1,"withoutYes":1,"yesBy":null}', 'it went live without a yes: ' || coalesce(v_read::text, 'nothing'));
		else
			v_turn := pg_temp.cis_turn(v);
			perform pg_temp.cis_change(v, 'Range', '2', 'index.html');
			perform pg_temp.ff_says(v, '{"shown":true}');
			set local session_replication_role = replica;
			update public.qorpera_surface_sessions set checks_summary = '{"status":"passed","summary":"Built."}' where id = v;
			update public.qorpera_to_prove set place = 'drawer' where id = (pg_temp.tp_entry(1)).id;
			set local session_replication_role = origin;
			perform pg_temp.cis_done(v_turn, '2');
			perform pg_temp.base_assert((pg_temp.cis_session(v)).state = 'ready' and (pg_temp.cis_session(v)).applies_directly and not pg_temp.ff_lands(v), 'nobody tried it, and it does not land by itself');
			v_read := pg_temp.ut_read();
			perform pg_temp.base_assert(v_read -> 'needs' @> jsonb_build_array(jsonb_build_object('kind', 'changes', 'sessionId', v, 'what', 'Range', 'count', 1)),
				'the page says that it waits for a yes: ' || (v_read -> 'needs')::text);
			perform pg_temp.base_assert(v_read -> 'made' @> jsonb_build_array(jsonb_build_object('id', (pg_temp.cis_session(v)).surface_id, 'waiting', 1)), 'and so does the thing itself: ' || (v_read -> 'made')::text);
			perform pg_temp.base_assert(v_read #>> '{still,why}' is distinct from 'nothing_found', 'and the company did not find nothing: ' || (v_read -> 'still')::text);
			perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_approve_session_all(%L)', v));
			perform pg_temp.base_assert(pg_temp.ff_lands(v), 'a member says yes, and it lands');
			v_read := pg_temp.ut_goes_live(v);
			perform pg_temp.base_assert(v_read @> jsonb_build_object('changes', 1, 'withoutYes', 0, 'yesBy', pg_temp.cis_dana()), 'you said yes: ' || coalesce(v_read::text, 'nothing'));
		end if;
		raise exception using errcode = 'FF001';
	exception when sqlstate 'FF001' then null; end; end loop;
end $$;
rollback;
