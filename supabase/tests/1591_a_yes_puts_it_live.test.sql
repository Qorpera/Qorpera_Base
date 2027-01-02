-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.yl_is(p_what text, p_got text, p_wanted text) returns void language sql as $$
	select pg_temp.base_assert(p_got is not distinct from p_wanted, format('%s: %s instead of %s', p_what, coalesce(p_got, 'nothing'), coalesce(p_wanted, 'nothing')))
$$;
create function pg_temp.yl_shown(p_thing text) returns jsonb language sql as $$
	select jsonb_object_agg(change.id, change.head_sha) from public.qorpera_surface_changes as change where change.session_id = (pg_temp.tr_hand_in(p_thing)).session_id and change.status in ('staged', 'merging', 'conflicted')
$$;
create function pg_temp.yl_says(p_thing text, p_shown jsonb default null, p_user uuid default pg_temp.cis_dana()) returns text language plpgsql as $$
declare v_detail text;
begin
	perform pg_temp.cis_member(p_user, format('select public.qorpera_yes_puts_it_live(%L, %L)', (pg_temp.tr_hand_in(p_thing)).session_id, coalesce(p_shown, pg_temp.yl_shown(p_thing))));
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
	perform pg_temp.yl_is('5: a viewer can not', pg_temp.yl_says('shop', null, '92400000-0000-4000-8000-000000000003'), '42501');
	perform pg_temp.yl_is('5: nor somebody from outside', pg_temp.yl_says('shop', null, '92400000-0000-4000-8000-000000000005'), '42501');
	perform pg_temp.base_assert(has_function_privilege('authenticated', 'public.qorpera_yes_puts_it_live(uuid,jsonb)', 'execute') and not has_function_privilege('anon', 'public.qorpera_yes_puts_it_live(uuid,jsonb)', 'execute')
		and not has_function_privilege('authenticated', 'public.qorpera_surface_is_ours_to_publish(public.qorpera_surfaces)', 'execute'), '5: only members call it');
end $$;
rollback;
