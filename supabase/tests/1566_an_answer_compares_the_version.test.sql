-- @fixture 1560_a_yes_carries_what_it_saw.test.sql until "savepoint yc_ready;"
create function pg_temp.av_says(p_session uuid, p_shown jsonb, p_yes boolean default true) returns text language sql as $$
	select pg_temp.yc_says(format('select public.qorpera_answer_shown_work(p_session_id => %L, p_shown => %L, p_yes => %L)', p_session, p_shown, p_yes))
$$;
create function pg_temp.av_commits(p_session uuid) returns jsonb language sql as $$
	select jsonb_object_agg(change.id, change.head_sha) from public.qorpera_surface_changes as change where change.session_id = p_session and change.status in ('staged', 'merging', 'conflicted')
$$;
create function pg_temp.av_changed() returns text language sql immutable as $$ select '55000 This work has changed since it was shown changed' $$;
savepoint av_ready;

do $$
declare v_session uuid := pg_temp.yc_starts('papers', 'The offer'); v_offer uuid; v_saw jsonb; v_answer boolean;
begin
	v_offer := pg_temp.yc_writes(v_session, 'It costs 400.');
	v_saw := pg_temp.yc_sees(v_session);
	perform pg_temp.yc_is('1: the session says that an answer takes versions', (select public.qorpera_surface_session_json(session) ->> 'shownBy' from public.qorpera_surface_sessions as session where session.id = v_session), 'version');
	perform pg_temp.yc_writes(v_session, 'It costs 900.', v_offer);
	foreach v_answer in array array[true, false] loop
		perform pg_temp.yc_is('1: to a document that was written anew there is no answer from a page that shows the one before: ' || v_answer, pg_temp.av_says(v_session, v_saw, v_answer) || ', ' || pg_temp.yc_status(v_offer), pg_temp.av_changed() || ', staged, 0 on its way');
		perform pg_temp.yc_is('2: nor from one that names its commit, which has stayed the same: ' || v_answer, pg_temp.av_says(v_session, pg_temp.av_commits(v_session), v_answer) || ', ' || pg_temp.yc_status(v_offer), pg_temp.av_changed() || ', staged, 0 on its way');
		begin
			perform pg_temp.yc_is('3: looked at again, the answer counts: ' || v_answer, pg_temp.av_says(v_session, pg_temp.yc_sees(v_session), v_answer) || ', ' || pg_temp.yc_status(v_offer), case when v_answer then 'ok, merging, 1 on its way' else 'ok, discarded, 0 on its way' end);
			raise exception 'undone' using errcode = 'YC000';
		exception when sqlstate 'YC000' then null; end;
	end loop;
	perform pg_temp.yc_is('4: what was not shown has no answer', pg_temp.av_says(v_session, '{}') || ', ' || pg_temp.av_says(v_session, null), pg_temp.av_changed() || ', ' || pg_temp.av_changed());
	perform pg_temp.yc_is('4: nor one thing more', pg_temp.av_says(v_session, pg_temp.yc_sees(v_session) || jsonb_build_object(extensions.gen_random_uuid(), 'x')), pg_temp.av_changed());
end $$;
rollback to savepoint av_ready;

do $$
declare v_session uuid := pg_temp.yc_starts('shop', 'Booking'); v_one uuid; v_two uuid; v_saw jsonb;
begin
	v_one := pg_temp.yc_makes(v_session, '2'); v_two := pg_temp.yc_makes(v_session, '3', '2');
	perform pg_temp.yc_is('5: for work with commits both are the same', pg_temp.yc_sees(v_session)::text, pg_temp.av_commits(v_session)::text);
	v_saw := pg_temp.yc_sees(v_session);
	perform pg_temp.yc_makes(v_session, '4', '2', p_change => v_two);
	begin
		perform pg_temp.yc_is('5: so a page that names commits goes on', pg_temp.av_says(v_session, pg_temp.av_commits(v_session)) || ', ' || pg_temp.yc_status(v_one, v_two), 'ok, merging merging, 1 on its way');
		raise exception 'undone' using errcode = 'YC000';
	exception when sqlstate 'YC000' then null; end;
	perform pg_temp.yc_is('5: and an older one is refused as before', pg_temp.av_says(v_session, v_saw), pg_temp.av_changed());
	perform pg_temp.yc_is('5: and the one that is there goes', pg_temp.av_says(v_session, pg_temp.yc_sees(v_session)) || ', ' || pg_temp.yc_status(v_one, v_two), 'ok, merging merging, 1 on its way');
	perform pg_temp.yc_is('6: what is on its way in has had its answer', pg_temp.av_says(v_session, pg_temp.av_commits(v_session)) || ', ' || pg_temp.av_says(v_session, '{}') || ', ' || pg_temp.av_says(v_session, null), pg_temp.av_changed() || ', ' || pg_temp.av_changed() || ', ' || pg_temp.av_changed());
end $$;
rollback;
