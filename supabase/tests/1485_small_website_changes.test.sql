-- @fixture 924_folder_runtime_base.test.sql until "-- The checks start here"

create function pg_temp.sc_company() returns uuid language sql as $$ select '92400000-0000-4000-8000-000000000010'::uuid $$;
create function pg_temp.sc_ok(p_ok boolean, p_message text) returns void language plpgsql as $$
begin if p_ok is distinct from true then raise exception 'small changes: %', p_message; end if; end $$;
create function pg_temp.sc_sha(p_text text) returns text language sql as $$
	select encode(extensions.digest(p_text, 'sha1'), 'hex')
$$;
create function pg_temp.sc_service() returns void language sql as $$
	select set_config('request.jwt.claims', '{"role":"service_role"}', true)::text::void
$$;
create function pg_temp.sc_site() returns public.qorpera_surfaces language sql as $$
	select * from public.qorpera_surfaces where profile_id = pg_temp.sc_company() and slug = 'site'
$$;
create function pg_temp.sc_row(p_session uuid) returns public.qorpera_small_changes language sql as $$
	select * from public.qorpera_small_changes where session_id = p_session order by created_at desc limit 1
$$;
create function pg_temp.sc_live(p_head text) returns void language plpgsql as $$
begin
	perform pg_temp.sc_service();
	perform public.qorpera_surface_site_deployment_register((pg_temp.sc_site()).id, pg_temp.sc_sha('tree' || p_head),
		encode(extensions.digest('manifest' || p_head, 'sha256'), 'hex'), '{"files":{}}'::jsonb, 1, 100, false, true, p_head, null);
end $$;
create function pg_temp.sc_session(p_title text, p_origin text default 'cofounder', p_files integer default 1) returns uuid
language plpgsql as $$
declare v_session uuid; v_lease uuid := extensions.gen_random_uuid();
begin
	perform pg_temp.sc_service();
	v_session := (public.qorpera_service_start_surface_session(pg_temp.sc_company(), (pg_temp.sc_site()).id, p_title, p_title,
		p_origin, 'Co-Founder') ->> 'sessionId')::uuid;
	update public.qorpera_surface_sessions set state = 'running', lease_token = v_lease, origin_ref = '{"inPerson":false}'::jsonb,
		lease_expires_at = clock_timestamp() + interval '5 minutes' where id = v_session;
	for v_i in 1 .. p_files loop
		perform public.qorpera_record_surface_change(v_session, p_title, p_title, 'git_range', (pg_temp.sc_site()).live_head_sha,
			pg_temp.sc_sha(p_title || v_i), '{}'::uuid[], array['index.html'], null, null, false);
	end loop;
	return v_session;
end $$;
create function pg_temp.sc_ends(p_session uuid) returns text language plpgsql as $$
begin
	perform public.qorpera_surface_complete_session_turn(p_session, 'ready', 'Done.', null, null, null,
		(select lease_token from public.qorpera_surface_sessions where id = p_session));
	return (pg_temp.sc_row(p_session)).state;
end $$;
create function pg_temp.sc_claim(p_kind text) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.sc_service();
	v := public.qorpera_surface_claim_pending_jobs_for_lane(16, 'code_repo') -> p_kind;
	perform pg_temp.sc_ok(jsonb_array_length(v) = 1, 'one job is claimed from ' || p_kind || ': ' || v::text);
	return v -> 0;
end $$;
create function pg_temp.sc_judges(p_judgement jsonb) returns text language plpgsql as $$
declare v_job jsonb := pg_temp.sc_claim('merges');
begin
	perform pg_temp.sc_ok(v_job #>> '{payload,smallChange,baseSha}' = (pg_temp.sc_site()).live_head_sha
		and v_job -> 'approvedChanges' = '[]'::jsonb and v_job -> 'payload' -> 'changeIds' = '[]'::jsonb,
		'the job only asks for a judgement and lands nothing in a worker that does not know it: ' || v_job::text);
	return public.qorpera_surface_small_change_judged((v_job ->> 'jobId')::uuid, (v_job ->> 'leaseToken')::uuid, p_judgement) ->> 'state';
end $$;
create function pg_temp.sc_small() returns jsonb language sql as $$
	select jsonb_build_object('small', true, 'manifestSha256', repeat('a', 64),
		'passages', '[{"path":"index.html","before":"Se din stue","after":"Se din egen stue"}]'::jsonb,
		'pages', '[{"path":"index.html","before":"Se din stue","after":"Se din egen stue"}]'::jsonb)
$$;
create function pg_temp.sc_look(p_session uuid) returns jsonb language plpgsql as $$
declare v_run uuid;
begin
	perform pg_temp.base_materialize();
	select wake.run_id into strict v_run from public.qorpera_surface_escalations as escalation
	join public.qorpera_wake_occurrences as wake on wake.id = escalation.wake_id
	where escalation.id = (pg_temp.sc_row(p_session)).escalation_id;
	return pg_temp.base_start(v_run);
end $$;
create function pg_temp.sc_lands(p_head text) returns void language plpgsql as $$
declare v_job jsonb := pg_temp.sc_claim('merges');
begin
	perform pg_temp.sc_ok(v_job ->> 'expectMainSha' = (pg_temp.sc_site()).live_head_sha
		and jsonb_array_length(v_job -> 'approvedChanges') > 0, 'the change lands on what was judged: ' || v_job::text);
	perform public.qorpera_surface_complete_merge((v_job ->> 'jobId')::uuid, 'landed', v_job ->> 'expectMainSha', p_head,
		p_lease_token => (v_job ->> 'leaseToken')::uuid);
end $$;
create function pg_temp.sc_publishes() returns jsonb language plpgsql as $$
declare v_job jsonb := pg_temp.sc_claim('publishes');
begin
	perform pg_temp.sc_live(v_job ->> 'liveHeadSha');
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'published', v_job ->> 'liveHeadSha',
		p_lease_token => (v_job ->> 'leaseToken')::uuid);
	return v_job;
end $$;
create function pg_temp.sc_end(p_binding jsonb) returns void language sql as $$
	update public.qorpera_runner_jobs set status = 'completed', lease_token_sha256 = null, lease_expires_at = null,
		finished_at = clock_timestamp(), result = '{}'::jsonb
	where run_id = (p_binding ->> 'runId')::uuid and status in ('queued', 'leased')
$$;
create function pg_temp.sc_answers(p_session uuid, p_verdict text) returns void language plpgsql as $$
declare v_binding jsonb := pg_temp.sc_look(p_session);
begin
	perform public.qorpera_native_surface_review_turn(v_binding, p_session, p_verdict, 'A promise was taken away.');
	perform pg_temp.sc_end(v_binding);
end $$;
create function pg_temp.sc_whole(p_title text) returns uuid language plpgsql as $$
declare v_session uuid := pg_temp.sc_session(p_title);
begin
	perform pg_temp.sc_ok(pg_temp.sc_ends(v_session) = 'judging', p_title || ' is judged');
	perform pg_temp.sc_ok(pg_temp.sc_judges(pg_temp.sc_small()) = 'looking', p_title || ' is looked at');
	perform pg_temp.sc_answers(v_session, 'approve');
	perform pg_temp.sc_lands(pg_temp.sc_sha('main' || p_title));
	perform pg_temp.sc_publishes();
	perform pg_temp.sc_ok((pg_temp.sc_row(v_session)).state = 'published', p_title || ' is live');
	return v_session;
end $$;
update public.qorpera_surface_settings set enabled = true where singleton;
with active as (
	select bundle.* from public.qorpera_active_runtime_bundle as active
	join public.qorpera_runtime_bundles as bundle on bundle.id = active.runtime_bundle_id where active.singleton
), made as (
	insert into public.qorpera_runtime_bundles(bundle_key, version, manifest, sha256)
	select active.bundle_key, active.version + 100000, next.manifest, encode(extensions.digest(convert_to(next.manifest::text, 'utf8'), 'sha256'), 'hex')
	from active cross join lateral (select jsonb_set(active.manifest,
		'{implementation,packages/runtime/src/cloud-surface-completion-wake.ts}', to_jsonb(repeat('e', 64))) as manifest) as next
	returning id, sha256
) update public.qorpera_active_runtime_bundle set runtime_bundle_id = made.id, runtime_bundle_sha256 = made.sha256 from made where singleton;
select pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000001');
select public.qorpera_create_surface(pg_temp.sc_company(), 'Site', 'site', 'live_build', 'website', 'globe', '#0a84ff', null, null, false) \g /dev/null
update public.qorpera_surfaces set repository_key = coalesce(repository_key, 'surfaces/site'), status = 'active',
	live_head_sha = repeat('1', 40), published_head_sha = repeat('1', 40) where id = (pg_temp.sc_site()).id;
select pg_temp.sc_service();
select public.qorpera_surface_ensure_site((pg_temp.sc_site()).id) \g /dev/null

select pg_temp.sc_live(repeat('1', 40));
do $$
declare
	v_session uuid; v_binding jsonb; v jsonb; v_job jsonb; v_lease uuid;
begin
	perform pg_temp.sc_ok(pg_temp.sc_ends(pg_temp.sc_session('Before anyone names the company')) is null
		and public.qorpera_surface_summary_json(pg_temp.sc_site()) -> 'smallChanges' = 'null'::jsonb,
		'nothing happens for a company no operator has named');
	insert into public.qorpera_small_change_companies(profile_id) values (pg_temp.sc_company());

	v_session := pg_temp.sc_session('Greeting');
	perform pg_temp.sc_ok(pg_temp.sc_ends(v_session) = 'judging', 'work the company started on a live website is judged');
	perform pg_temp.sc_ok((select state = 'ready' from public.qorpera_surface_sessions where id = v_session)
		and (select bool_and(status = 'staged') from public.qorpera_surface_changes where session_id = v_session),
		'and waits as before meanwhile');
	perform pg_temp.sc_ok(pg_temp.sc_ends(pg_temp.sc_session('A second one')) is null, 'one at a time for each site');
	perform pg_temp.sc_ok(pg_temp.sc_judges(pg_temp.sc_small()) = 'looking', 'a small change goes to the reviewer');

	v_binding := pg_temp.sc_look(v_session);
	set local role service_role;
	v := public.qorpera_native_surface_inspect_session(pg_temp.sc_company(), v_session);
	perform pg_temp.sc_ok(v #>> '{smallChange,pages,0,after}' = 'Se din egen stue', 'the reviewer sees the page: ' || v::text);
	v := public.qorpera_native_surface_review_turn(v_binding, v_session, 'approve', 'Nothing that must wait.');
	reset role;
	perform pg_temp.sc_end(v_binding);
	perform pg_temp.sc_ok(v ->> 'state' = 'ready' and (pg_temp.sc_row(v_session)).state = 'landing', 'it lands: ' || v::text);
	perform pg_temp.sc_lands(repeat('2', 40));
	perform pg_temp.sc_ok((pg_temp.sc_row(v_session)).state = 'landed'
		and public.qorpera_small_change_json(v_session) ->> 'state' = 'publishing', 'it is on its way out');
	v_job := pg_temp.sc_publishes();
	perform pg_temp.sc_ok(v_job #>> '{payload,manifestSha256}' = repeat('a', 64), 'only what was judged may go out: ' || v_job::text);
	v := public.qorpera_surface_session_json((select session from public.qorpera_surface_sessions as session where id = v_session));
	perform pg_temp.sc_ok(v ->> 'state' = 'completed' and v #>> '{smallChange,state}' = 'published'
		and (v #>> '{smallChange,canUndo}')::boolean and v #> '{changes,0,approvedByUserId}' = 'null'::jsonb,
		'the member sees it as published without a yes, with undo: ' || (v -> 'smallChange')::text);
	perform pg_temp.sc_ok((pg_temp.sc_site()).published_head_sha = repeat('2', 40)
		and (pg_temp.sc_site()).unpublished_change_count = 0, 'and the site is up to date');

	v_session := pg_temp.sc_session('Price');
	perform pg_temp.sc_ends(v_session);
	perform pg_temp.sc_ok(pg_temp.sc_judges('{"small":false,"reason":"numbers","detail":"A number changed"}') = 'waits'
		and (pg_temp.sc_row(v_session)).reason = 'numbers' and not exists (select 1 from public.qorpera_surface_escalations
			where session_id = v_session), 'a change that is not small waits, and nobody is asked');

	v_session := pg_temp.sc_session('Doubt');
	perform pg_temp.sc_ends(v_session);
	perform pg_temp.sc_judges(pg_temp.sc_small());
	perform pg_temp.sc_answers(v_session, 'revise');
	perform pg_temp.sc_ok((pg_temp.sc_row(v_session)).state = 'waits' and (pg_temp.sc_row(v_session)).detail = 'A promise was taken away.'
		and (select state = 'ready' from public.qorpera_surface_sessions where id = v_session), 'the reviewer can stop it');

	v_session := pg_temp.sc_session('Silence');
	perform pg_temp.sc_ends(v_session);
	perform pg_temp.sc_judges(pg_temp.sc_small());
	update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp(), blocked_reason = 'Stopped'
	where id = (select wake_id from public.qorpera_surface_escalations where id = (pg_temp.sc_row(v_session)).escalation_id);
	perform pg_temp.sc_ok((pg_temp.sc_row(v_session)).reason = 'no_answer', 'a reviewer who never answers lets nothing out');

	v_session := pg_temp.sc_session('Moved');
	perform pg_temp.sc_ends(v_session);
	perform pg_temp.sc_judges(pg_temp.sc_small());
	update public.qorpera_surface_changes set head_sha = pg_temp.sc_sha('other') where session_id = v_session;
	perform pg_temp.sc_answers(v_session, 'approve');
	perform pg_temp.sc_ok((pg_temp.sc_row(v_session)).reason = 'moved' and not exists (select 1 from public.qorpera_surface_jobs
		where session_id = v_session), 'a change that is not the one that was judged waits');

	v_session := pg_temp.sc_session('Not the same main');
	perform pg_temp.sc_ends(v_session);
	perform pg_temp.sc_judges(pg_temp.sc_small());
	perform pg_temp.sc_answers(v_session, 'approve');
	v_job := pg_temp.sc_claim('merges');
	perform public.qorpera_surface_complete_merge((v_job ->> 'jobId')::uuid, 'failed', p_error_detail => 'CODE_HOST_LAND_STALE',
		p_lease_token => (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.sc_ok((pg_temp.sc_row(v_session)).reason = 'not_landed' and (select bool_and(status = 'staged')
		from public.qorpera_surface_changes where session_id = v_session), 'a change that cannot land goes back to waiting');

	v_session := pg_temp.sc_session('A worker that does not know it');
	perform pg_temp.sc_ends(v_session);
	v_job := pg_temp.sc_claim('merges');
	perform public.qorpera_surface_complete_merge((v_job ->> 'jobId')::uuid, 'failed', p_error_detail => 'No approved git changes',
		p_lease_token => (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.sc_ok((pg_temp.sc_row(v_session)).reason = 'not_judged', 'an older worker lands nothing');

	perform pg_temp.base_error(format('select public.qorpera_surface_small_change_judged(%L, %L, %L)', v_job ->> 'jobId',
		v_job ->> 'leaseToken', pg_temp.sc_small()), '55000');
end $$;

create function pg_temp.sc_stop(p_title text, p_site jsonb default '{}', p_session jsonb default '{}') returns text language plpgsql as $$
declare v_session uuid := pg_temp.sc_session(p_title);
begin
	return coalesce(public.qorpera_small_change_stop(jsonb_populate_record(pg_temp.sc_site(), p_site), jsonb_populate_record(
		(select session from public.qorpera_surface_sessions as session where id = v_session), '{"state":"ready"}'::jsonb || p_session)), 'none');
end $$;

do $$
declare v_session uuid; v_title text;
begin
	perform pg_temp.sc_ok(pg_temp.sc_stop('Plain') = 'none', 'plain work may be judged');
	perform pg_temp.sc_ok(pg_temp.sc_stop('Asked', '{}', '{"turn_member_initiated":true}') = 'session', 'work a member asked for waits');
	perform pg_temp.sc_ok(pg_temp.sc_stop('In a chat', '{}', jsonb_build_object('origin_ref', '{}'::jsonb,
		'turn_requested_by_user_id', '92400000-0000-4000-8000-000000000001')) = 'session', 'also when it was asked for in a chat');
	perform pg_temp.sc_ok(pg_temp.sc_stop('Mission', '{}', jsonb_build_object('mission_id', extensions.gen_random_uuid())) = 'session',
		'a part of a mission waits for its mission');
	perform pg_temp.sc_ok(pg_temp.sc_stop('By itself', '{}', '{"applies_directly":true}') = 'session',
		'work that never waited for a yes is not this');
	perform pg_temp.sc_ok(pg_temp.sc_stop('App', '{"surface_kind":"web_app"}') = 'site', 'an app waits');
	perform pg_temp.sc_ok(pg_temp.sc_stop('No kind', '{"surface_kind":null}') = 'site', 'a site nobody has called a website waits');
	perform pg_temp.sc_ok(pg_temp.sc_stop('Elsewhere', '{"publish_target":"github_push"}') = 'site', 'a site hosted elsewhere waits');
	perform pg_temp.sc_ok(pg_temp.sc_stop('Not live', jsonb_build_object('site_id', null)) = 'not_live', 'a site that is not live waits');
	perform pg_temp.sc_ok(pg_temp.sc_stop('Never published', '{"published_head_sha":null}') = 'unpublished_work',
		'a first publish waits');
	perform pg_temp.sc_ok(pg_temp.sc_stop('Approved work', '{"unpublished_change_count":1}') = 'unpublished_work',
		'nothing approved but unpublished goes out with it');
	perform pg_temp.sc_ok(pg_temp.sc_stop('Undone before', '{"small_changes_held_at":"2026-12-31T00:00:00Z"}') = 'held', 'one undo stops the site');

	v_session := pg_temp.sc_session('Written to');
	insert into public.qorpera_surface_session_messages(profile_id, session_id, author_kind, author_user_id, body)
	values (pg_temp.sc_company(), v_session, 'member', '92400000-0000-4000-8000-000000000001', 'Make it blue');
	perform pg_temp.sc_ok(pg_temp.sc_ends(v_session) is null, 'work a member has written to waits');
	v_session := pg_temp.sc_session('On top of other work');
	update public.qorpera_surface_changes set depends_on_change_ids = array[extensions.gen_random_uuid()] where session_id = v_session;
	perform pg_temp.sc_ok(pg_temp.sc_ends(v_session) is null, 'work that stands on work without a yes waits');

	foreach v_title in array array['Second today', 'Third today'] loop perform pg_temp.sc_whole(v_title); end loop;
	perform pg_temp.sc_ok(pg_temp.sc_ends(pg_temp.sc_session('Fourth today')) is null
		and pg_temp.sc_stop('Fifth today') = 'enough_today', 'three a day for each site');
	update public.qorpera_small_changes set landed_at = landed_at - interval '25 hours' where landed_at is not null;
	perform pg_temp.sc_ok(pg_temp.sc_stop('Next day') = 'none', 'and again the next day');
end $$;

set constraints all immediate;
rollback;
