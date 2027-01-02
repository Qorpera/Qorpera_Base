-- @fixture 856_folder_company_creation.test.sql until "-- 4. No usable login"
create function pg_temp.yc_owner() returns uuid language sql immutable as $$ select '85600000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.yc_company() returns uuid language sql as $$ select (current_setting('qorpera_test.claim')::jsonb ->> 'profileId')::uuid $$;
create function pg_temp.yc_is(p_says text, p_is text, p_should text) returns void language plpgsql as $$
begin
	if p_is is distinct from p_should then raise exception 'a_yes_carries_what_it_saw: %: % instead of %', p_says, coalesce(p_is, 'nothing'), coalesce(p_should, 'nothing'); end if;
end $$;
create function pg_temp.yc_as(p_user uuid default null) returns void language sql as $$
	select set_config('request.jwt.claims', case when p_user is null then '{"role":"service_role"}' else jsonb_build_object('role', 'authenticated', 'sub', p_user)::text end, true)::text::void
$$;
create function pg_temp.yc_starts(p_surface text, p_title text, p_bases uuid[] default '{}') returns uuid language plpgsql as $$
declare v_session uuid;
begin
	perform pg_temp.yc_as(pg_temp.yc_owner());
	v_session := (public.qorpera_start_surface_session((select id from public.qorpera_surfaces where profile_id = pg_temp.yc_company() and slug = p_surface), p_title, null, 'member', null,
		case when p_bases <> '{}' then jsonb_build_object('previewBaseChangeIds', to_jsonb(p_bases)) end) ->> 'id')::uuid;
	perform pg_temp.yc_as();
	return v_session;
end $$;
create function pg_temp.yc_ready(p_session uuid) returns void language sql as $$
	update public.qorpera_surface_sessions set state = 'ready', lease_token = null, lease_expires_at = null where id = p_session
$$;
create function pg_temp.yc_makes(p_session uuid, p_head text, p_parent text default '1', p_needs uuid[] default '{}', p_change uuid default null) returns uuid language plpgsql as $$
declare v_change uuid;
begin
	perform pg_temp.yc_as();
	v_change := (public.qorpera_record_surface_change(p_session_id => p_session, p_title => 'Work ' || p_head, p_summary => 'What was done.', p_kind => 'git_range', p_parent_sha => repeat(p_parent, 40), p_head_sha => repeat(p_head, 40),
		p_depends_on_change_ids => p_needs, p_affected_paths => array[p_head || '.html'], p_change_id => p_change) ->> 'changeId')::uuid;
	perform pg_temp.yc_ready(p_session);
	return v_change;
end $$;
create function pg_temp.yc_writes(p_session uuid, p_text text, p_change uuid default null) returns uuid language plpgsql as $$
declare v_change uuid;
begin
	perform pg_temp.yc_as();
	v_change := (public.qorpera_record_surface_change(p_session_id => p_session, p_title => 'The offer', p_summary => 'What was written.', p_kind => 'folder_patch', p_affected_paths => array['offer.md'],
		p_patch_manifest => jsonb_build_object('ops', jsonb_build_array(jsonb_build_object('op', 'write_text', 'path', 'offer.md', 'content', p_text || E'\n')), 'replaceAll', p_change is not null), p_change_id => p_change) ->> 'changeId')::uuid;
	perform pg_temp.yc_ready(p_session);
	return v_change;
end $$;
-- WHY: what the page holds when it is opened, from the same answer it reads, and nothing the test knows better.
create function pg_temp.yc_sees(variadic p_sessions uuid[]) returns jsonb language sql as $$
	select coalesce(jsonb_object_agg(change.value ->> 'id', change.value -> 'version'), '{}') from public.qorpera_surface_sessions as session
	cross join lateral jsonb_array_elements(public.qorpera_surface_session_json(session) -> 'changes') as change(value)
	where session.id = any (p_sessions) and change.value ->> 'status' in ('staged', 'conflicted')
$$;
create function pg_temp.yc_says(p_call text, p_user uuid default pg_temp.yc_owner()) returns text language plpgsql as $$
declare v_detail text; v_state text; v_says text;
begin
	perform pg_temp.yc_as(p_user);
	set local role authenticated;
	execute p_call;
	reset role;
	perform pg_temp.yc_as();
	return 'ok';
exception when others then
	get stacked diagnostics v_detail = pg_exception_detail, v_state = returned_sqlstate, v_says = message_text;
	return btrim(v_state || ' ' || v_says || ' ' || coalesce(v_detail, ''));
end $$;
create function pg_temp.yc_session(p_session uuid, p_shown jsonb) returns text language sql immutable as $$ select format('select public.qorpera_approve_session_all(p_session_id => %L, p_shown => %L)', p_session, p_shown) $$;
create function pg_temp.yc_change(p_change uuid, p_shown jsonb, p_with boolean default true) returns text language sql immutable as $$
	select format('select public.qorpera_approve_surface_change(p_change_id => %L, p_include_dependencies => %L, p_shown => %L)', p_change, p_with, p_shown)
$$;
create function pg_temp.yc_ship(p_session uuid, p_shown jsonb, p_publish boolean default false) returns text language sql immutable as $$
	select format('select public.qorpera_ship_surface_track(p_session_id => %L, p_publish => %L, p_shown => %L)', p_session, p_publish, p_shown)
$$;
create function pg_temp.yc_combine(p_sessions uuid[], p_shown jsonb, p_land boolean default true) returns text language sql as $$
	select format('select public.qorpera_combine_surface_tracks(p_surface_id => %L, p_session_ids => %L, p_land => %L, p_shown => %L)', (select surface_id from public.qorpera_surface_sessions where id = p_sessions[1]), p_sessions, p_land, p_shown)
$$;
create function pg_temp.yc_review(p_session uuid, p_shown jsonb, p_sent boolean default true) returns text language sql as $$
	select format('select public.qorpera_review_surface_session(%L, ''approve_all'', null, %L)', session.id, jsonb_build_object('branchHeadSha', session.branch_head_sha,
		'changes', (select jsonb_object_agg(change.id, jsonb_build_array(change.parent_sha, change.head_sha, change.status, change.option_group_key)) from public.qorpera_surface_changes as change
			where change.session_id = session.id and change.status in ('staged', 'merging', 'conflicted'))) || case when p_sent then jsonb_build_object('shown', p_shown) else '{}' end)
	from public.qorpera_surface_sessions as session where session.id = p_session
$$;
create function pg_temp.yc_status(variadic p_changes uuid[]) returns text language sql as $$
	select string_agg(change.status, ' ' order by asked.place) || ', ' || (select count(*) from public.qorpera_surface_jobs as job where job.kind = 'land_change' and job.status = 'queued' and job.profile_id = pg_temp.yc_company()) || ' on its way'
	from unnest(p_changes) with ordinality as asked(id, place) join public.qorpera_surface_changes as change on change.id = asked.id
$$;
create function pg_temp.yc_changed() returns text language sql immutable as $$ select '55000 This has changed since you saw it. Look at it again. changed' $$;

do $$
begin
	update public.qorpera_surface_settings set enabled = true where singleton;
	insert into auth.users(id, email) values ('15600000-0000-4000-8000-000000000001', 'reader@example.test'), ('15600000-0000-4000-8000-000000000002', 'stranger@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role) values (pg_temp.yc_company(), '15600000-0000-4000-8000-000000000001', 'reader@example.test', 'Rita', 'viewer');
	perform pg_temp.yc_as(pg_temp.yc_owner());
	perform public.qorpera_create_surface(pg_temp.yc_company(), 'Shop', 'shop', 'live_build', 'web_app', 'globe', '#0a84ff', null, null, false);
	update public.qorpera_surfaces set repository_key = 'surfaces/shop', live_head_sha = repeat('1', 40), status = 'active' where profile_id = pg_temp.yc_company() and slug = 'shop';
	insert into public.qorpera_surfaces(profile_id, slug, title, surface_group, archetype, source_kind, folder_root, status) values (pg_temp.yc_company(), 'papers', 'Papers', 'products', 'studio', 'folder', 'papers', 'active');
end $$;
savepoint yc_ready;

do $$
declare v_session uuid := pg_temp.yc_starts('shop', 'Booking'); v_one uuid; v_two uuid; v_three uuid; v_saw jsonb; v_way record;
begin
	v_one := pg_temp.yc_makes(v_session, '2'); v_two := pg_temp.yc_makes(v_session, '3', '2');
	v_saw := pg_temp.yc_sees(v_session);
	perform pg_temp.yc_is('1: of work with commits the version is the commit', v_saw::text, jsonb_build_object(v_one, repeat('2', 40), v_two, repeat('3', 40))::text);
	perform pg_temp.yc_makes(v_session, '4', '2', p_change => v_two);
	for v_way in select * from (values (1, 'a session', pg_temp.yc_session(v_session, v_saw)), (2, 'one change', pg_temp.yc_change(v_two, jsonb_build_object(v_two, repeat('3', 40)))), (3, 'a track', pg_temp.yc_ship(v_session, v_saw)), (4, 'the press on the page of the app', pg_temp.yc_review(v_session, v_saw))) as way(place, name, call) order by place loop
		perform pg_temp.yc_is('1: a page that shows the version before says no yes to this one: ' || v_way.name, pg_temp.yc_says(v_way.call), pg_temp.yc_changed());
	end loop;
	perform pg_temp.yc_is('1: and nothing has moved', pg_temp.yc_status(v_one, v_two), 'staged staged, 0 on its way');
	v_saw := pg_temp.yc_sees(v_session);
	v_three := pg_temp.yc_makes(v_session, '5', '4');
	perform pg_temp.yc_is('2: one more since then, and it is not what was shown', pg_temp.yc_says(pg_temp.yc_session(v_session, v_saw)), pg_temp.yc_changed());
	v_saw := pg_temp.yc_sees(v_session);
	perform pg_temp.yc_as(pg_temp.yc_owner()); perform public.qorpera_discard_surface_change(v_three); perform pg_temp.yc_ready(v_session);
	perform pg_temp.yc_is('2: nor with one less', pg_temp.yc_says(pg_temp.yc_session(v_session, v_saw)), pg_temp.yc_changed());
	perform pg_temp.yc_is('2: nor when it says that nothing was shown', pg_temp.yc_says(pg_temp.yc_session(v_session, '{}')), pg_temp.yc_changed());
	perform pg_temp.yc_is('2: nor when what it says is no list', pg_temp.yc_says(pg_temp.yc_session(v_session, '[]')), pg_temp.yc_changed());
	perform pg_temp.yc_is('3: looked at again, the yes counts', pg_temp.yc_says(pg_temp.yc_session(v_session, pg_temp.yc_sees(v_session))) || ', ' || pg_temp.yc_status(v_one, v_two), 'ok, merging merging, 1 on its way');
	perform pg_temp.yc_is('3: and a second one from a page that still shows it does not', pg_temp.yc_says(pg_temp.yc_session(v_session, v_saw - v_three::text)), pg_temp.yc_changed());
end $$;
rollback to savepoint yc_ready;

do $$
declare v_session uuid := pg_temp.yc_starts('shop', 'Booking'); v_one uuid; v_two uuid; v_way record; v_null text;
begin
	v_one := pg_temp.yc_makes(v_session, '2'); v_two := pg_temp.yc_makes(v_session, '3', '2');
	for v_way in select * from (values (1, 'a session', format('select public.qorpera_approve_session_all(%L)', v_session), pg_temp.yc_session(v_session, null), pg_temp.yc_session(v_session, 'null')),
		(2, 'one change', format('select public.qorpera_approve_surface_change(%L)', v_two), pg_temp.yc_change(v_two, null), pg_temp.yc_change(v_two, 'null')),
		(3, 'a track', format('select public.qorpera_ship_surface_track(%L)', v_session), pg_temp.yc_ship(v_session, null), pg_temp.yc_ship(v_session, 'null')),
		(4, 'the page of the app', pg_temp.yc_review(v_session, null, false), pg_temp.yc_review(v_session, null), pg_temp.yc_review(v_session, 'null'))) as way(place, name, one, two, three) order by place loop
		foreach v_null in array array[v_way.one, v_way.two, v_way.three] loop
			begin
				perform pg_temp.yc_is('4: a page that sends nothing says yes as it always has: ' || v_null, pg_temp.yc_says(v_null) || ', ' || (pg_temp.yc_status(v_two) like 'merging, 1%')::text, 'ok, true');
				raise exception 'undone' using errcode = 'YC000';
			exception when sqlstate 'YC000' then null; end;
		end loop;
	end loop;
end $$;
rollback to savepoint yc_ready;

do $$
declare v_session uuid := pg_temp.yc_starts('shop', 'Booking'); v_one uuid; v_two uuid; v_three uuid; v_four uuid; v_two_saw jsonb; v_went uuid[];
begin
	v_one := pg_temp.yc_makes(v_session, '2'); v_two := pg_temp.yc_makes(v_session, '3', '2', array[v_one]); v_three := pg_temp.yc_makes(v_session, '4', '3', array[v_two]); v_four := pg_temp.yc_makes(v_session, '5', '4');
	v_two_saw := jsonb_build_object(v_one, repeat('2', 40), v_two, repeat('3', 40));
	perform pg_temp.yc_is('5: what goes along has to be shown too', pg_temp.yc_says(pg_temp.yc_change(v_three, jsonb_build_object(v_three, repeat('4', 40)))), pg_temp.yc_changed());
	perform pg_temp.yc_is('5: through all steps', pg_temp.yc_says(pg_temp.yc_change(v_three, jsonb_build_object(v_three, repeat('4', 40), v_two, repeat('3', 40)))), pg_temp.yc_changed());
	perform pg_temp.yc_is('5: and nothing beyond it', pg_temp.yc_says(pg_temp.yc_change(v_two, v_two_saw || jsonb_build_object(v_four, repeat('5', 40)))), pg_temp.yc_changed());
	begin
		perform pg_temp.yc_is('5: asked for alone it goes alone', pg_temp.yc_says(pg_temp.yc_change(v_three, jsonb_build_object(v_three, repeat('4', 40)), false)) || ', ' || pg_temp.yc_status(v_one, v_two, v_three, v_four), 'ok, staged staged merging staged, 1 on its way');
		raise exception 'undone' using errcode = 'YC000';
	exception when sqlstate 'YC000' then null; end;
	perform pg_temp.yc_makes(v_session, '6', '4', p_change => v_four);
	perform pg_temp.yc_is('6: that something else has changed meanwhile does not matter', pg_temp.yc_says(pg_temp.yc_change(v_two, v_two_saw)) || ', ' || pg_temp.yc_status(v_one, v_two, v_three, v_four), 'ok, merging merging staged staged, 1 on its way');
	select array(select id.value::uuid from jsonb_array_elements_text(job.payload -> 'changeIds') as id(value) order by 1) into v_went from public.qorpera_surface_jobs as job where job.session_id = v_session and job.kind = 'land_change';
	perform pg_temp.yc_is('6: and exactly what was shown goes', v_went::text, (select array(select id::uuid from jsonb_object_keys(v_two_saw) as id order by 1))::text);
	perform pg_temp.yc_is('6: what has gone is no longer asked for', pg_temp.yc_says(pg_temp.yc_change(v_three, jsonb_build_object(v_three, repeat('4', 40)))) || ', ' || pg_temp.yc_status(v_three), 'ok, merging, 2 on its way');
end $$;
rollback to savepoint yc_ready;

do $$
declare v_session uuid; v_one uuid; v_two uuid; v_three uuid; v_how text; v_went text;
begin
	foreach v_how in array array['merged', 'discarded', 'round in a circle'] loop
		begin
			v_session := pg_temp.yc_starts('shop', 'Booking');
			v_one := pg_temp.yc_makes(v_session, '2'); v_two := pg_temp.yc_makes(v_session, '3', '2', array[v_one]); v_three := pg_temp.yc_makes(v_session, '4', '3', array[v_two]);
			if v_how = 'round in a circle' then update public.qorpera_surface_changes set depends_on_change_ids = array[v_three] where id = v_one;
			else set local session_replication_role = replica; update public.qorpera_surface_changes set status = v_how, resolved_at = clock_timestamp() where id = v_two; set local session_replication_role = origin; end if;
			perform pg_temp.yc_is('6: what lies behind one that is ' || v_how || ' still goes along, and has to be shown', pg_temp.yc_says(pg_temp.yc_change(v_three, jsonb_build_object(v_three, repeat('4', 40)))), pg_temp.yc_changed());
			perform pg_temp.yc_is('6: and shown, it is not refused: ' || v_how, pg_temp.yc_says(pg_temp.yc_change(v_three, pg_temp.yc_sees(v_session))), 'ok');
			select string_agg(change.head_sha, ' ' order by change.seq) into v_went from public.qorpera_surface_jobs as job cross join lateral jsonb_array_elements_text(job.payload -> 'changeIds') as id(value)
				join public.qorpera_surface_changes as change on change.id = id.value::uuid where job.session_id = v_session and job.kind = 'land_change';
			perform pg_temp.yc_is('6: and the yes takes the same: ' || v_how, v_went, case when v_how = 'round in a circle' then repeat('2', 40) || ' ' || repeat('3', 40) || ' ' || repeat('4', 40) else repeat('2', 40) || ' ' || repeat('4', 40) end);
			raise exception 'undone' using errcode = 'YC000';
		exception when sqlstate 'YC000' then null; end;
	end loop;
end $$;
rollback to savepoint yc_ready;

do $$
declare v_first uuid := pg_temp.yc_starts('shop', 'Booking'); v_second uuid := pg_temp.yc_starts('shop', 'Prices'); v_one uuid; v_two uuid; v_saw jsonb;
begin
	v_one := pg_temp.yc_makes(v_first, '2'); v_two := pg_temp.yc_makes(v_second, '3');
	v_saw := pg_temp.yc_sees(v_first, v_second);
	perform pg_temp.yc_makes(v_second, '4', p_change => v_two);
	perform pg_temp.yc_is('7: of several together each has to be as it was shown', pg_temp.yc_says(pg_temp.yc_combine(array[v_first, v_second], v_saw)) || ', ' || pg_temp.yc_status(v_one, v_two), pg_temp.yc_changed() || ', staged staged, 0 on its way');
	perform pg_temp.yc_is('7: to look at them together is no yes', pg_temp.yc_says(pg_temp.yc_combine(array[v_first, v_second], v_saw, false)) || ', ' || pg_temp.yc_status(v_one, v_two), 'ok, staged staged, 0 on its way');
	perform pg_temp.yc_is('7: one of them alone is not both', pg_temp.yc_says(pg_temp.yc_combine(array[v_first, v_second], pg_temp.yc_sees(v_first))), pg_temp.yc_changed());
	begin
		perform pg_temp.yc_is('7: without a word of what was shown as ever', pg_temp.yc_says(pg_temp.yc_combine(array[v_first, v_second], null)) || ', ' || pg_temp.yc_status(v_one, v_two), 'ok, merging merging, 1 on its way');
		raise exception 'undone' using errcode = 'YC000';
	exception when sqlstate 'YC000' then null; end;
	perform pg_temp.yc_is('7: looked at again, both go', pg_temp.yc_says(pg_temp.yc_combine(array[v_first, v_second], pg_temp.yc_sees(v_first, v_second))) || ', ' || pg_temp.yc_status(v_one, v_two), 'ok, merging merging, 1 on its way');
end $$;
rollback to savepoint yc_ready;

do $$
declare v_session uuid := pg_temp.yc_starts('papers', 'The offer'); v_offer uuid; v_saw jsonb; v_heads text; v_way record;
begin
	v_offer := pg_temp.yc_writes(v_session, 'It costs 400.');
	v_saw := pg_temp.yc_sees(v_session);
	select coalesce(head_sha, 'none') into v_heads from public.qorpera_surface_changes where id = v_offer;
	perform pg_temp.yc_writes(v_session, 'It costs 900.', v_offer);
	perform pg_temp.yc_is('8: a document is written anew in its place, and no commit tells', (select coalesce(head_sha, 'none') from public.qorpera_surface_changes where id = v_offer) || ' ' || (pg_temp.yc_sees(v_session) is distinct from v_saw)::text, v_heads || ' true');
	for v_way in select * from (values (1, 'a session', pg_temp.yc_session(v_session, v_saw)), (2, 'one change', pg_temp.yc_change(v_offer, v_saw)), (3, 'a track', pg_temp.yc_ship(v_session, v_saw)), (4, 'the press on the page of the app', pg_temp.yc_review(v_session, v_saw))) as way(place, name, call) order by place loop
		perform pg_temp.yc_is('8: its version does: ' || v_way.name, pg_temp.yc_says(v_way.call), pg_temp.yc_changed());
	end loop;
	v_saw := pg_temp.yc_sees(v_session);
	perform pg_temp.yc_writes(v_session, 'It costs 900.', v_offer);
	perform pg_temp.yc_is('8: written again with the same words it is the same', pg_temp.yc_sees(v_session)::text, v_saw::text);
	perform pg_temp.yc_is('8: and the yes counts', pg_temp.yc_says(pg_temp.yc_review(v_session, v_saw)) || ', ' || pg_temp.yc_status(v_offer), 'ok, merging, 1 on its way');
end $$;
rollback to savepoint yc_ready;

do $$
declare v_base uuid := pg_temp.yc_starts('papers', 'The prices'); v_under uuid; v_session uuid; v_offer uuid; v_waits text;
begin
	v_under := pg_temp.yc_writes(v_base, 'Prices.');
	v_session := pg_temp.yc_starts('papers', 'The offer', array[v_under]); v_offer := pg_temp.yc_writes(v_session, 'It costs 400.');
	perform pg_temp.yc_is('9: a yes to what was built on something else waits until it is fitted', pg_temp.yc_says(pg_temp.yc_session(v_session, pg_temp.yc_sees(v_session))) || ', ' || pg_temp.yc_status(v_offer), 'ok, staged, 0 on its way');
	select string_agg(waiting.auto_approve_after::text, ' ') into v_waits from public.qorpera_surface_reconciliations as waiting where v_offer = any (waiting.selected_change_ids) and waiting.status = 'queued';
	perform pg_temp.yc_is('9: and is kept meanwhile', v_waits, 'true');
	perform pg_temp.yc_writes(v_session, 'It costs 900.', v_offer);
	perform pg_temp.yc_is('9: written anew before that, it waits for a new yes', coalesce((select bool_or(waiting.auto_approve_after)::text from public.qorpera_surface_reconciliations as waiting where v_offer = any (waiting.selected_change_ids)), 'false') || ', ' || pg_temp.yc_status(v_offer), 'false, staged, 0 on its way');
end $$;
rollback to savepoint yc_ready;

do $$
declare v_session uuid := pg_temp.yc_starts('shop', 'Booking'); v_one uuid; v_saw jsonb; v_call text; v_who uuid; v_nobody constant uuid := extensions.gen_random_uuid();
begin
	v_one := pg_temp.yc_makes(v_session, '2'); v_saw := jsonb_build_object(v_one, repeat('9', 40));
	foreach v_call in array array[pg_temp.yc_session(v_session, v_saw), pg_temp.yc_change(v_one, v_saw), pg_temp.yc_ship(v_session, v_saw), pg_temp.yc_combine(array[v_session, v_nobody], v_saw), pg_temp.yc_review(v_session, v_saw)] loop
		foreach v_who in array array['15600000-0000-4000-8000-000000000001', '15600000-0000-4000-8000-000000000002']::uuid[] loop
			perform pg_temp.yc_is('10: who may not say yes does not learn whether it has changed: ' || v_call, left(pg_temp.yc_says(v_call, v_who), 5), '42501'); end loop; end loop;
	perform pg_temp.yc_is('10: and what is not there is not there', pg_temp.yc_says(pg_temp.yc_session(v_nobody, v_saw)) || ', ' || pg_temp.yc_says(pg_temp.yc_change(v_nobody, v_saw)) || ', ' || pg_temp.yc_says(pg_temp.yc_ship(v_nobody, v_saw)),
		'P0002 Surface session not found, P0002 Change not found, P0002 Surface session not found');
	update public.qorpera_surfaces set unpublished_change_count = 0 where slug = 'shop';
	perform pg_temp.yc_is('11: with nothing open, to ship is to publish, and nothing was shown', pg_temp.yc_says(pg_temp.yc_session(v_session, pg_temp.yc_sees(v_session))) || ' ' || pg_temp.yc_says(pg_temp.yc_ship(v_session, '{}', true)), 'ok ok');
end $$;
rollback to savepoint yc_ready;

do $$
declare v_role text; v_call text;
begin
	-- WHY: a yes that waits for a new version to be recorded has to compare with that one. Two connections showed it; what made the difference is this.
	perform pg_temp.yc_is('12: it compares with what is there once it holds the changes', (select string_agg(distinct provolatile::text, '') from pg_proc where pronamespace = 'public'::regnamespace and proname in ('qorpera_surface_assert_shown', 'qorpera_surface_hold_for_yes')), 'v');
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		foreach v_call in array array['public.qorpera_surface_change_version(public.qorpera_surface_changes)', 'public.qorpera_surface_change_takes(public.qorpera_surface_changes,boolean)', 'public.qorpera_surface_assert_shown(jsonb,uuid[])', 'public.qorpera_surface_hold_for_yes(uuid,uuid[])'] loop
			perform pg_temp.yc_is('12: ' || v_role || ' calls ' || v_call, has_function_privilege(v_role, v_call, 'execute')::text, 'false'); end loop;
		foreach v_call in array array['public.qorpera_approve_session_all(uuid,jsonb)', 'public.qorpera_approve_surface_change(uuid,boolean,jsonb)', 'public.qorpera_ship_surface_track(uuid,boolean,jsonb)', 'public.qorpera_combine_surface_tracks(uuid,uuid[],boolean,jsonb)'] loop
			perform pg_temp.yc_is('12: ' || v_role || ' calls ' || v_call, has_function_privilege(v_role, v_call, 'execute')::text, (v_role = 'authenticated')::text); end loop; end loop;
end $$;
rollback;
