-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.yl_is(p_what text, p_got text, p_wanted text) returns void language sql as $$
	select pg_temp.base_assert(p_got is not distinct from p_wanted, format('%s: %s instead of %s', p_what, coalesce(p_got, 'nothing'), coalesce(p_wanted, 'nothing')))
$$;
create function pg_temp.yl_shown(p_thing text, p_number integer default 1) returns jsonb language sql as $$
	select jsonb_object_agg(change.id, change.head_sha) from public.qorpera_surface_changes as change where change.session_id = (pg_temp.tr_hand_in(p_thing, p_number)).session_id and change.status in ('staged', 'merging', 'conflicted')
$$;
create function pg_temp.yl_goes(p_thing text default 'shop') returns jsonb language sql as $$
	select coalesce(jsonb_object_agg(piece.value ->> 'changeId', piece.value ->> 'headSha'), '{}') from jsonb_array_elements(pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_goes_live(%L)', pg_temp.cis(p_thing))) -> 'goes') as piece
$$;
create function pg_temp.yl_named(p_thing text default 'shop') returns text language sql as $$
	select coalesce(string_agg((piece.value ->> 'title') || case when (piece.value ->> 'takenBack')::boolean then ' taken back' when (piece.value ->> 'landed')::boolean then '' else ' on its way' end, ', ' order by piece.value ->> 'title'), 'nothing') || case when (told ->> 'public')::boolean then ', for all' else '' end
	from pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_goes_live(%L)', pg_temp.cis(p_thing))) as told left join lateral jsonb_array_elements(told -> 'goes') as piece on true group by told
$$;
create function pg_temp.yl_lives(p_shown jsonb, p_thing text default 'shop') returns text language plpgsql as $$
declare v_detail text;
begin
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_put_live_what_was_shown(%L, %L)', pg_temp.cis(p_thing), p_shown));
	return 'ok';
exception when others then
	get stacked diagnostics v_detail = pg_exception_detail;
	perform pg_temp.base_claims('service_role');
	return btrim(sqlstate || ' ' || coalesce(v_detail, ''));
end $$;
create function pg_temp.yl_says(p_thing text, p_shown jsonb default null, p_user uuid default pg_temp.cis_dana(), p_along jsonb default null, p_number integer default 1) returns text language plpgsql as $$
declare v_detail text; v_along constant jsonb := coalesce(p_along, pg_temp.yl_goes(p_thing));
begin
	perform pg_temp.cis_member(p_user, format('select public.qorpera_yes_puts_it_live(%L, %L, %L)', (pg_temp.tr_hand_in(p_thing, p_number)).session_id, coalesce(p_shown, pg_temp.yl_shown(p_thing, p_number)), v_along));
	return 'ok';
exception when others then
	get stacked diagnostics v_detail = pg_exception_detail;
	perform pg_temp.base_claims('service_role');
	return btrim(sqlstate || ' ' || coalesce(v_detail, ''));
end $$;
create function pg_temp.yl_jobs() returns text language sql as $$
	select coalesce(string_agg(format('%s %s%s', surface.slug, job.kind, case when job.payload ? 'autoPublish' then ' ' || (job.payload ->> 'autoPublish') else '' end), ', ' order by surface.slug, job.kind), 'none')
	from public.qorpera_surface_jobs as job join public.qorpera_surfaces as surface on surface.id = job.surface_id where job.status in ('queued', 'running') and job.kind in ('land_change', 'publish_surface')
$$;
create function pg_temp.yl_summary(p_thing text) returns text language sql as $$
	select public.qorpera_surface_summary_json(surface) ->> 'yesPutsLive' from public.qorpera_surfaces as surface where surface.id = pg_temp.cis(p_thing)::uuid
$$;
do $$ begin perform pg_temp.tr_two_wait(); end $$;
savepoint yl_ready;

do $$
declare v_user constant uuid := pg_temp.cis_dana();
begin
	perform pg_temp.yl_is('1: a page served here says that a yes can put it live', pg_temp.yl_summary('shop') || ', ' || pg_temp.yl_summary('portal'), 'true, true');
	perform pg_temp.yl_is('1: what has changed since is refused as ever', pg_temp.yl_says('shop', jsonb_build_object((pg_temp.tr_hand_in('shop')).change_id, repeat('9', 40))), '55000 changed');
	perform pg_temp.yl_is('1: and nothing is on its way', pg_temp.yl_jobs(), 'none');
	perform pg_temp.yl_is('2: the yes is given', pg_temp.yl_says('shop'), 'ok');
	perform pg_temp.yl_is('2: and carries that it goes live', pg_temp.yl_jobs(), 'shop land_change true');
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.yl_is('2: once it is in it is published, without a second press', pg_temp.yl_jobs(), 'shop publish_surface');
	perform pg_temp.tr_published('a');
	perform pg_temp.yl_is('2: and live, by whoever said yes', (pg_temp.tr_hand_in('shop')).state || ' ' || (select (change.approved_by_user_id = v_user and change.published_by_user_id = v_user)::text from public.qorpera_surface_changes as change where change.id = (pg_temp.tr_hand_in('shop')).change_id), 'live true');
	perform pg_temp.yl_is('3: the page itself is as it was, and puts nothing live by itself', (select surface.auto_publish::text from public.qorpera_surfaces as surface where surface.id = pg_temp.cis('shop')::uuid), 'false');
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('portal'));
	perform pg_temp.yl_is('3: so an ordinary yes right after it does not go live', pg_temp.yl_jobs(), 'portal land_change false');
	perform pg_temp.tr_merged('landed', 'a', 'b');
	perform pg_temp.yl_is('3: and waits to be put live, as before', pg_temp.yl_jobs() || ' ' || (pg_temp.tr_hand_in('portal')).state, 'none landed');
end $$;
rollback to savepoint yl_ready;

do $$
declare v_site uuid := (select surface.site_id from public.qorpera_surfaces as surface where surface.id = pg_temp.cis('shop')::uuid);
begin
	update public.qorpera_surfaces set publish_target = 'github_push' where id = pg_temp.cis('portal')::uuid;
	perform pg_temp.yl_is('4: a page on a host of the company''s own says no', pg_temp.yl_summary('portal'), 'false');
	perform pg_temp.yl_is('4: and refuses a yes that promises it', pg_temp.yl_says('portal'), '55000 not_ours_to_publish');
	update public.qorpera_company_sites set taken_down_at = clock_timestamp(), taken_down_reason = 'Test' where id = v_site;
	perform pg_temp.yl_is('4: so does one that was taken down', pg_temp.yl_summary('shop') || ' ' || pg_temp.yl_says('shop'), 'false 55000 not_ours_to_publish');
	perform pg_temp.yl_is('4: and no yes has been given by that', pg_temp.yl_jobs() || ' ' || (pg_temp.tr_hand_in('shop')).state || ' ' || (pg_temp.tr_hand_in('portal')).state, 'none waiting waiting');
end $$;
rollback to savepoint yl_ready;

do $$
begin
	perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'People find us.', 'Found', null);
	perform pg_temp.tr_two_wait(2, '56');
end $$;
savepoint yl_two;

do $$
declare v_b public.qorpera_thread_hand_ins := pg_temp.tr_hand_in('shop', 2);
begin
	perform pg_temp.yl_is('6: nothing has a yes yet', pg_temp.yl_named(), 'nothing');
	perform pg_temp.tr_yes(v_b);
	perform pg_temp.yl_is('6: what is on its way in is named, for it lands first', pg_temp.yl_named(), 'Work 5 on its way');
	perform pg_temp.yl_is('6: a yes that did not name it is refused', pg_temp.yl_says('shop', null, pg_temp.cis_dana(), '{}'), '55000 more_goes_live');
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.yl_is('6: so is one once it has landed', pg_temp.yl_named() || ' ' || pg_temp.yl_says('shop', null, pg_temp.cis_dana(), '{}'), 'Work 5 55000 more_goes_live');
	perform pg_temp.yl_is('6: and one that names another head', pg_temp.yl_says('shop', null, pg_temp.cis_dana(), jsonb_build_object(v_b.change_id, repeat('9', 40))), '55000 more_goes_live');
	perform pg_temp.yl_is('6: and one that names more than there is', pg_temp.yl_says('shop', null, pg_temp.cis_dana(), pg_temp.yl_goes() || jsonb_build_object(extensions.gen_random_uuid(), repeat('9', 40))), '55000 more_goes_live');
	perform pg_temp.yl_is('6: none of them was given', (pg_temp.tr_hand_in('shop')).state || ' ' || pg_temp.yl_jobs(), 'waiting none');
	perform pg_temp.yl_is('7: named, it goes along', pg_temp.yl_says('shop'), 'ok');
	perform pg_temp.tr_merged('landed', 'a', 'b');
	perform pg_temp.tr_published('b');
	perform pg_temp.yl_is('7: and both are live', (pg_temp.tr_hand_in('shop')).state || ' ' || (pg_temp.tr_hand_in('shop', 2)).state || ', left: ' || pg_temp.yl_named(), 'live live, left: nothing');
end $$;
rollback to savepoint yl_two;

do $$
declare v_b public.qorpera_thread_hand_ins := pg_temp.tr_hand_in('shop', 2); v_land uuid; v_shown jsonb;
begin
	perform pg_temp.yl_is('8: a yes that saw nothing else', pg_temp.yl_says('shop'), 'ok');
	select job.id into v_land from public.qorpera_surface_jobs as job where job.kind = 'land_change' and job.status = 'queued';
	update public.qorpera_surface_jobs set status = 'failed', completed_at = clock_timestamp() where id = v_land;
	perform pg_temp.tr_yes(v_b);
	perform pg_temp.tr_merged('landed', '1', 'a');
	update public.qorpera_surface_jobs set status = 'queued', completed_at = null where id = v_land;
	perform pg_temp.tr_merged('landed', 'a', 'b');
	perform pg_temp.yl_is('8: what landed before it since holds it back: it is in, and nothing goes live', (pg_temp.tr_hand_in('shop')).state || ' ' || (pg_temp.tr_hand_in('shop', 2)).state || ' ' || pg_temp.yl_jobs(), 'landed landed none');
	perform pg_temp.yl_is('8: both are named then', pg_temp.yl_named(), 'Work 2, Work 5');
	v_shown := pg_temp.yl_goes();
	perform pg_temp.yl_is('8: and a press that saw only one of them is refused', pg_temp.yl_lives(v_shown - v_b.change_id::text) || ', ' || pg_temp.yl_lives('{}'), '55000 more_goes_live, 55000 more_goes_live');
	perform pg_temp.yl_is('8: one that saw both puts them live', pg_temp.yl_lives(v_shown), 'ok');
	perform pg_temp.tr_published('b');
	perform pg_temp.yl_is('8: both', (pg_temp.tr_hand_in('shop')).state || ' ' || (pg_temp.tr_hand_in('shop', 2)).state, 'live live');
end $$;
rollback to savepoint yl_two;

do $$
declare v_b public.qorpera_thread_hand_ins := pg_temp.tr_hand_in('shop', 2); v_job jsonb;
begin
	perform pg_temp.yl_is('9: the yes', pg_temp.yl_says('shop'), 'ok');
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.tr_yes(v_b);
	perform pg_temp.tr_merged('landed', 'a', 'b');
	perform pg_temp.yl_is('9: main has moved on before the publish was taken', (select surface.live_head_sha from public.qorpera_surfaces as surface where surface.id = pg_temp.cis('shop')::uuid), repeat('b', 40));
	v_job := pg_temp.tr_job('publishes');
	perform pg_temp.yl_is('9: it publishes exactly the commit of this yes', v_job ->> 'liveHeadSha', repeat('a', 40));
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'published', repeat('a', 40), null, (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.tr_committed();
	perform pg_temp.yl_is('9: what came after it is in and waits for a yes of its own', (pg_temp.tr_hand_in('shop')).state || ' ' || (pg_temp.tr_hand_in('shop', 2)).state || ', left: ' || pg_temp.yl_named(), 'live landed, left: Work 5');
	perform pg_temp.yl_is('9: and the page knows what stands outside', (select surface.published_head_sha || ' ' || surface.unpublished_change_count || ' ' || surface.publish_status from public.qorpera_surfaces as surface where surface.id = pg_temp.cis('shop')::uuid), repeat('a', 40) || ' 1 idle');
	update public.qorpera_company_sites set is_public = true where id = (select surface.site_id from public.qorpera_surfaces as surface where surface.id = pg_temp.cis('shop')::uuid);
	perform pg_temp.yl_is('9: and who can see it', pg_temp.yl_named(), 'Work 5, for all');
end $$;
rollback to savepoint yl_two;

do $$
declare v_a public.qorpera_thread_hand_ins := pg_temp.tr_hand_in('shop'); v_b public.qorpera_thread_hand_ins := pg_temp.tr_hand_in('shop', 2);
	v_c uuid; v_told text := 'select public.qorpera_take_back_told(%L) ->> ''state''';
begin
	perform pg_temp.yl_is('10: one is live', pg_temp.yl_says('shop'), 'ok');
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.tr_published('a');
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_take_back_change(%L)', v_a.change_id));
	perform pg_temp.tr_committed();
	perform pg_temp.tr_yes(v_b);
	update public.qorpera_surface_jobs set created_at = created_at - interval '1 minute' where kind = 'land_change' and status = 'queued';
	perform pg_temp.tr_merged('landed', 'a', 'b');
	perform pg_temp.tr_merged('landed', 'b', 'c');
	perform pg_temp.yl_is('10: taken back while another waited, it is in and not out, and named', pg_temp.yl_named() || ' ' || pg_temp.yl_jobs(), 'Work 2 taken back, Work 5 none');
	perform pg_temp.yl_is('10: a press that did not see the take-back is refused', pg_temp.yl_lives(pg_temp.yl_goes() - v_a.change_id::text), '55000 more_goes_live');
	perform pg_temp.yl_is('10: one that saw both', pg_temp.yl_lives(pg_temp.yl_goes()), 'ok');
	perform pg_temp.tr_published('c');
	perform pg_temp.yl_is('10: puts the one live and the other out', (pg_temp.tr_hand_in('shop')).state || ' ' || (pg_temp.tr_hand_in('shop', 2)).state || ', left: ' || pg_temp.yl_named() || ' ' || pg_temp.yl_jobs(), 'undone live, left: nothing none');
end $$;
rollback to savepoint yl_two;

do $$
declare v_a public.qorpera_thread_hand_ins := pg_temp.tr_hand_in('shop'); v_b public.qorpera_thread_hand_ins := pg_temp.tr_hand_in('shop', 2); v_job jsonb;
begin
	perform pg_temp.yl_is('11: one is live', pg_temp.yl_says('shop'), 'ok');
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.tr_published('a');
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_take_back_change(%L)', v_a.change_id));
	perform pg_temp.tr_committed();
	perform pg_temp.yl_is('11: a second yes', pg_temp.yl_says('shop', null, pg_temp.cis_dana(), null, 2), 'ok');
	update public.qorpera_surface_jobs set created_at = created_at - interval '1 minute' where kind = 'land_change' and status = 'queued';
	perform pg_temp.tr_merged('landed', 'a', 'b');
	perform pg_temp.tr_merged('landed', 'b', 'c');
	v_job := pg_temp.tr_job('publishes');
	perform pg_temp.yl_is('11: the first is taken back after the second was pinned, and that one goes out as it was', v_job ->> 'liveHeadSha', repeat('b', 40));
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'published', repeat('b', 40), null, (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.tr_committed();
	perform pg_temp.yl_is('11: the take-back follows by itself', (pg_temp.tr_hand_in('shop', 2)).state || ' ' || pg_temp.yl_named() || ' ' || pg_temp.yl_jobs(), 'live Work 2 taken back shop publish_surface');
	perform pg_temp.tr_published('c');
	perform pg_temp.yl_is('11: and is out', (pg_temp.tr_hand_in('shop')).state || ' ' || (pg_temp.tr_hand_in('shop', 2)).state || ', left: ' || pg_temp.yl_named() || ' ' || pg_temp.yl_jobs(), 'undone live, left: nothing none');
end $$;
rollback to savepoint yl_two;

do $$
declare v_a public.qorpera_thread_hand_ins := pg_temp.tr_hand_in('shop');
begin
	perform pg_temp.yl_is('13: one is live', pg_temp.yl_says('shop'), 'ok');
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.tr_published('a');
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_take_back_change(%L)', v_a.change_id));
	perform pg_temp.tr_committed();
	perform pg_temp.yl_is('13: a second yes while the first is being taken back', pg_temp.yl_says('shop', null, pg_temp.cis_dana(), null, 2), 'ok');
	perform pg_temp.tr_merged('landed', 'a', 'b');
	perform pg_temp.tr_merged('landed', 'b', 'c');
	perform pg_temp.tr_published('c');
	perform pg_temp.yl_is('13: goes out with it, and the first is gone outside too', (pg_temp.tr_hand_in('shop')).state || ' ' || (pg_temp.tr_hand_in('shop', 2)).state || ', left: ' || pg_temp.yl_named() || ' ' || pg_temp.yl_jobs(), 'undone live, left: nothing none');
end $$;
rollback to savepoint yl_two;

do $$
declare v_job jsonb;
begin
	perform pg_temp.yl_is('12: two yeses', pg_temp.yl_says('shop'), 'ok');
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.yl_is('12: the second before the first was published names it', pg_temp.yl_named() || ' ' || pg_temp.yl_says('shop', null, pg_temp.cis_dana(), null, 2), 'Work 2 ok');
	perform pg_temp.tr_merged('landed', 'a', 'b');
	v_job := pg_temp.tr_job('publishes');
	perform pg_temp.yl_is('12: they go out as one, with the newer commit', (v_job ->> 'liveHeadSha') || ' ' || jsonb_array_length(v_job #> '{payload,includedChangeIds}'), repeat('b', 40) || ' 2');
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'published', repeat('b', 40), null, (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.tr_committed();
	perform pg_temp.yl_is('12: and are both live', (pg_temp.tr_hand_in('shop')).state || ' ' || (pg_temp.tr_hand_in('shop', 2)).state, 'live live');
end $$;
rollback to savepoint yl_ready;

do $$
begin
	perform pg_temp.yl_is('5: a viewer can not', pg_temp.yl_says('shop', null, '92400000-0000-4000-8000-000000000003'), '42501');
	perform pg_temp.yl_is('5: nor somebody from outside', pg_temp.yl_says('shop', null, '92400000-0000-4000-8000-000000000005'), '42501');
	perform pg_temp.yl_is('5: who reads what would go live, and who does not', pg_temp.cis_member_error('92400000-0000-4000-8000-000000000003', format('select public.qorpera_read_goes_live(%L)', pg_temp.cis('shop'))) || ', ' || left(pg_temp.cis_member_error('92400000-0000-4000-8000-000000000005', format('select public.qorpera_read_goes_live(%L)', pg_temp.cis('shop'))), 5), 'ok, 42501');
	perform pg_temp.base_assert(has_function_privilege('authenticated', 'public.qorpera_yes_puts_it_live(uuid,jsonb,jsonb)', 'execute') and not has_function_privilege('anon', 'public.qorpera_yes_puts_it_live(uuid,jsonb,jsonb)', 'execute')
		and not has_function_privilege('authenticated', 'public.qorpera_surface_is_ours_to_publish(public.qorpera_surfaces)', 'execute'), '5: only members call it');
end $$;
rollback;
