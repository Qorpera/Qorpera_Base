-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.ys_waits(p_head text, p_thing text default 'shop') returns public.qorpera_thread_hand_ins language plpgsql as $$
declare v_binding jsonb;
begin
	if exists (select 1 from public.qorpera_thread_rounds) then perform pg_temp.tr_pass(); end if;
	update public.qorpera_threads set rests_until = null where rests_until is not null;
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_hands(v_binding, p_thing, p_head, 'One can book a time (' || p_head || ').', extensions.gen_random_uuid()::text);
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_tries((pg_temp.tr_hand_in(p_thing)).session_id, 'passed', 'I booked one.'); perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tr_hand_in(p_thing)).state = 'waiting', 'it waits for a yes');
	return pg_temp.tr_hand_in(p_thing);
end $$;
create function pg_temp.ys_says(p_call text) returns text language plpgsql as $$
declare v_detail text; v_state text; v_says text;
begin
	perform pg_temp.cis_member(pg_temp.cis_dana(), p_call);
	return 'ok';
exception when others then
	get stacked diagnostics v_detail = pg_exception_detail, v_state = returned_sqlstate, v_says = message_text;
	return v_state || ' ' || v_says || ' ' || coalesce(v_detail, '');
end $$;
create function pg_temp.ys_shown(p_hand_in public.qorpera_thread_hand_ins, p_head text) returns text language sql as $$
	select pg_temp.ys_says(format('select public.qorpera_answer_shown_work(%L, %L, true)', p_hand_in.session_id, jsonb_build_object(p_hand_in.change_id, repeat(p_head, 40))))
$$;
create function pg_temp.ys_review(p_hand_in public.qorpera_thread_hand_ins, p_head text) returns text language sql as $$
	select pg_temp.ys_says(format('select public.qorpera_review_surface_session(%L, ''approve_all'', null, %L)', session.id, jsonb_build_object('branchHeadSha', session.branch_head_sha, 'changes', (select jsonb_object_agg(change.id, jsonb_build_array(change.parent_sha, repeat(p_head, 40), change.status, change.option_group_key))
		from public.qorpera_surface_changes as change where change.session_id = session.id and change.status in ('staged', 'merging', 'conflicted'))))) from public.qorpera_surface_sessions as session where session.id = p_hand_in.session_id
$$;
create function pg_temp.ys_is(p_says text, p_is text, p_should text) returns void language sql as $$ select pg_temp.base_assert(p_is is not distinct from p_should, p_says || ': ' || coalesce(p_is, 'nothing') || ' instead of ' || coalesce(p_should, 'nothing')) $$;
savepoint ys_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.ys_waits('2'); v_other uuid := extensions.gen_random_uuid(); v_change uuid := extensions.gen_random_uuid(); v_way record;
	c_refused constant text := '55000 Say yes to it on its own page, where you see what it is. own_page';
begin
	set local session_replication_role = replica;
	insert into public.qorpera_surface_sessions select (jsonb_populate_record(session, jsonb_build_object('id', v_other, 'thread_id', null, 'worker_id', null, 'verification_request_id', null))).* from public.qorpera_surface_sessions as session where session.id = v_hand_in.session_id;
	insert into public.qorpera_surface_changes select (jsonb_populate_record(change, jsonb_build_object('id', v_change, 'session_id', v_other, 'head_sha', repeat('9', 40)))).* from public.qorpera_surface_changes as change where change.id = v_hand_in.change_id;
	set local session_replication_role = origin;
	for v_way in select * from (values (1, 'all of a session', format('select public.qorpera_approve_session_all(%L)', v_hand_in.session_id)), (2, 'one change', format('select public.qorpera_approve_surface_change(%L)', v_hand_in.change_id)),
		(3, 'a track', format('select public.qorpera_ship_surface_track(%L)', v_hand_in.session_id)), (4, 'tracks together', format('select public.qorpera_combine_surface_tracks(%L, %L, true)', v_hand_in.surface_id, array[v_hand_in.session_id, v_other]))) as way(place, name, call) order by place loop
		perform pg_temp.ys_is('1: a yes that does not say what it was given to counts for nothing: ' || v_way.name, pg_temp.ys_says(v_way.call), c_refused);
	end loop;
	perform pg_temp.ys_is('1: and it still waits', (pg_temp.tr_hand_in('shop')).state, 'waiting');
	perform pg_temp.ys_is('2: work that is no thread''s is approved as ever', pg_temp.ys_says(format('select public.qorpera_approve_session_all(%L)', v_other)), 'ok');
	update public.qorpera_surface_changes set status = 'discarded', resolved_at = clock_timestamp() where id = v_change; delete from public.qorpera_surface_jobs where session_id = v_other;

	v_hand_in := pg_temp.ys_waits('3');
	perform pg_temp.ys_is('3: a page that shows the version before cannot say yes to this one', pg_temp.ys_shown(v_hand_in, '2'), '55000 This work has changed since it was shown changed');
	perform pg_temp.ys_is('3: that the work has changed says only who has compared', pg_temp.ys_says(format('select public.qorpera_approve_session_all(%L)', v_hand_in.session_id)), c_refused);
	perform pg_temp.ys_is('3: nor can the review', (pg_temp.ys_review(v_hand_in, '2') like '55000 The versions changed.%')::text, 'true');
	perform pg_temp.ys_is('3: nor one that shows nothing', pg_temp.ys_says(format('select public.qorpera_answer_shown_work(%L, null, true)', v_hand_in.session_id)), '55000 This work has changed since it was shown changed');
	perform set_config('qorpera.shown_to_yes', jsonb_build_object(v_hand_in.change_id, repeat('2', 40))::text, true);
	perform pg_temp.ys_is('3: the guard compares the commit itself, whatever a call says was shown', pg_temp.ys_says(format('select public.qorpera_approve_session_all(%L)', v_hand_in.session_id)), c_refused);
	perform set_config('qorpera.shown_to_yes', '', true);
	perform pg_temp.ys_is('4: to what waits now it can', pg_temp.ys_shown(v_hand_in, '3'), 'ok'); perform pg_temp.tr_committed();
	perform pg_temp.ys_is('4: and it goes in', (pg_temp.tr_hand_in('shop')).state, 'landing');
	perform pg_temp.ys_is('4: nothing counts as shown after that', coalesce(nullif(current_setting('qorpera.shown_to_yes', true), ''), 'nothing'), 'nothing');
end $$;
rollback to savepoint ys_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.ys_waits('2');
begin
	update public.qorpera_surfaces set auto_publish = false where id = v_hand_in.surface_id;
	perform pg_temp.ys_is('5: the review compares as well, so its yes counts', pg_temp.ys_review(v_hand_in, '2'), 'ok'); perform pg_temp.tr_committed();
	perform pg_temp.ys_is('5: and it goes in', (pg_temp.tr_hand_in('shop')).state || ' ' || coalesce(nullif(current_setting('qorpera.shown_to_yes', true), ''), 'nothing'), 'landing nothing');
end $$;
rollback to savepoint ys_ready;

do $$
declare v_role text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.qorpera_yes_was_shown(public.qorpera_surface_changes)', 'execute'), '6: ' || v_role || ' may call it'); end loop;
end $$;
rollback;
