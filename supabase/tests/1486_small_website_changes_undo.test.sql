-- @fixture 1485_small_website_changes.test.sql until "select pg_temp.sc_live(repeat('1', 40));"

create function pg_temp.su_as(p_member integer) returns void language sql as $$
	select pg_temp.base_claims('authenticated', ('92400000-0000-4000-8000-00000000000' || p_member)::uuid)
$$;
create function pg_temp.su_undo(p_session uuid) returns jsonb language plpgsql as $$
declare v jsonb; v_id uuid := (pg_temp.sc_row(p_session)).id;
begin
	perform pg_temp.su_as(2);
	set local role authenticated;
	v := public.qorpera_undo_small_change(v_id);
	reset role;
	perform pg_temp.sc_service();
	return v -> 'smallChange';
end $$;
create function pg_temp.su_reverts(p_main text) returns jsonb language plpgsql as $$
declare v_job jsonb := pg_temp.sc_claim('merges');
begin
	perform pg_temp.sc_ok(v_job ->> 'kind' = 'restore_history', 'the undo reaches the code: ' || v_job::text);
	perform public.qorpera_surface_complete_merge((v_job ->> 'jobId')::uuid, 'landed', (pg_temp.sc_site()).live_head_sha, p_main,
		p_lease_token => (v_job ->> 'leaseToken')::uuid);
	return v_job;
end $$;
create function pg_temp.su_approved(p_title text, p_main text) returns void language plpgsql as $$
declare v_session uuid := pg_temp.sc_session(p_title);
begin
	perform pg_temp.sc_ends(v_session);
	perform pg_temp.su_as(1);
	perform public.qorpera_approve_session_all(v_session);
	perform pg_temp.sc_ok(pg_temp.sc_judges(pg_temp.sc_small()) = 'waits', 'a yes that comes first settles it');
	perform pg_temp.sc_lands(p_main);
end $$;

select pg_temp.sc_live(repeat('1', 40));
insert into public.qorpera_small_change_companies(profile_id, per_day) values (pg_temp.sc_company(), 5);

do $$
declare
	v_first uuid; v_second uuid; v jsonb; v_job jsonb; v_base text; v_main text;
begin
	v_first := pg_temp.sc_whole('First');
	v_base := (pg_temp.sc_row(v_first)).base_sha;
	v_main := (pg_temp.sc_row(v_first)).main_after;

	perform pg_temp.su_as(3);
	perform pg_temp.base_error(format('select public.qorpera_undo_small_change(%L)', (pg_temp.sc_row(v_first)).id), '42501');
	perform pg_temp.su_as(5);
	perform pg_temp.base_error(format('select public.qorpera_undo_small_change(%L)', (pg_temp.sc_row(v_first)).id), '42501');
	perform pg_temp.sc_service();

	v_second := pg_temp.sc_session('While it is undone');
	perform pg_temp.sc_ends(v_second);
	v := pg_temp.su_undo(v_first);
	perform pg_temp.sc_ok(v ->> 'state' = 'undoing' and not (v ->> 'canUndo')::boolean, 'one click begins the undo: ' || v::text);
	perform pg_temp.sc_ok((pg_temp.sc_row(v_second)).reason = 'held', 'what was on its way stops');
	perform pg_temp.sc_ok(pg_temp.su_undo(v_first) ->> 'state' = 'undoing' and (select count(*) = 1 from public.qorpera_surface_jobs
		where kind = 'restore_history'), 'a second click does nothing more');
	update public.qorpera_surface_jobs set status = 'failed', completed_at = clock_timestamp()
	where kind = 'land_change' and status = 'queued' and payload ? 'smallChange';

	v_job := pg_temp.su_reverts(repeat('9', 40));
	perform pg_temp.sc_ok(v_job #>> '{payload,fromSha}' = v_main and v_job #>> '{payload,targetSha}' = v_base,
		'the change is taken out of the code: ' || v_job::text);
	perform pg_temp.sc_ok(public.qorpera_small_change_json(v_first) ->> 'state' = 'undoing', 'it is not called undone while it is still live');
	v_job := pg_temp.sc_publishes();
	perform pg_temp.sc_ok(v_job ->> 'liveHeadSha' = repeat('9', 40)
		and public.qorpera_small_change_json(v_first) ->> 'state' = 'undone'
		and (pg_temp.sc_site()).published_head_sha = repeat('9', 40), 'and the live page is put back: ' || v_job::text);

	perform pg_temp.sc_ok(pg_temp.sc_ends(pg_temp.sc_session('After the undo')) is null
		and public.qorpera_surface_summary_json(pg_temp.sc_site()) -> 'smallChanges' = '{"on":false,"held":true}'::jsonb,
		'the site asks again after one undo');
	perform pg_temp.su_as(2);
	v := public.qorpera_set_small_changes((pg_temp.sc_site()).id, true);
	perform pg_temp.sc_ok(v -> 'smallChanges' = '{"on":true,"held":false}'::jsonb, 'until a member says otherwise');

	v_first := pg_temp.sc_whole('Second');
	v_base := (pg_temp.sc_row(v_first)).base_sha;
	perform pg_temp.su_approved('Approved, not published', repeat('7', 40));
	perform pg_temp.sc_ok((pg_temp.sc_site()).unpublished_change_count = 1
		and (public.qorpera_small_change_json(v_first) ->> 'canUndo')::boolean, 'approved work that is not live does not stand in the way');
	perform pg_temp.su_undo(v_first);
	perform pg_temp.su_reverts(repeat('8', 40));
	v_job := pg_temp.sc_publishes();
	perform pg_temp.sc_ok(v_job ->> 'liveHeadSha' = v_base and (pg_temp.sc_site()).unpublished_change_count = 1
		and public.qorpera_small_change_json(v_first) ->> 'state' = 'undone',
		'the page goes back to before, and the approved work is not published with it: ' || v_job::text);
	update public.qorpera_surfaces set published_head_sha = live_head_sha, unpublished_change_count = 0 where id = (pg_temp.sc_site()).id;
	perform pg_temp.su_as(2);
	perform public.qorpera_set_small_changes((pg_temp.sc_site()).id, true);

	v_first := pg_temp.sc_whole('Third');
	perform pg_temp.su_undo(v_first);
	v_job := pg_temp.sc_claim('merges');
	perform public.qorpera_surface_complete_merge((v_job ->> 'jobId')::uuid, 'conflicted', p_conflict_paths => array['index.html'],
		p_error_detail => 'Conflicts on index.html', p_lease_token => (v_job ->> 'leaseToken')::uuid);
	v := public.qorpera_small_change_json(v_first);
	perform pg_temp.sc_ok(v ->> 'state' = 'published' and (v ->> 'canUndo')::boolean and v ->> 'problem' = 'Conflicts on index.html'
		and (pg_temp.sc_site()).small_changes_held_at is not null, 'an undo that fails says so, and the site still asks: ' || v::text);
end $$;

do $$
declare v_session uuid; v jsonb;
begin
	perform pg_temp.su_as(3);
	perform pg_temp.base_error(format('select public.qorpera_set_small_changes(%L, false)', (pg_temp.sc_site()).id), '42501');
	perform pg_temp.su_as(1);
	perform public.qorpera_set_small_changes((pg_temp.sc_site()).id, true);
	perform pg_temp.sc_service();
	v_session := pg_temp.sc_session('Under way');
	perform pg_temp.sc_ok(pg_temp.sc_ends(v_session) = 'judging', 'it is on');
	perform pg_temp.sc_judges(pg_temp.sc_small());
	perform pg_temp.su_as(1);
	v := public.qorpera_set_small_changes((pg_temp.sc_site()).id, false);
	perform pg_temp.sc_ok(v -> 'smallChanges' = '{"on":false,"held":false}'::jsonb, 'an owner switches it off with one click');
	perform pg_temp.sc_answers(v_session, 'approve');
	perform pg_temp.sc_ok((pg_temp.sc_row(v_session)).reason = 'off', 'also for what was under way');
	perform pg_temp.su_as(2);
	perform pg_temp.base_error(format('select public.qorpera_set_small_changes(%L, true)', (pg_temp.sc_site()).id), '42501',
		'Only an owner can turn this on again');
	delete from public.qorpera_small_change_companies;
	perform pg_temp.su_as(1);
	perform pg_temp.base_error(format('select public.qorpera_set_small_changes(%L, true)', (pg_temp.sc_site()).id), '55000');
	perform pg_temp.sc_ok(
		not has_table_privilege('authenticated', 'public.qorpera_small_changes', 'SELECT')
		and not has_table_privilege('service_role', 'public.qorpera_small_change_companies', 'SELECT')
		and not has_function_privilege('authenticated', 'public.qorpera_surface_small_change_judged(uuid,uuid,jsonb)', 'EXECUTE')
		and not has_function_privilege('service_role', 'public.qorpera_undo_small_change(uuid)', 'EXECUTE')
		and not has_function_privilege('service_role', 'public.qorpera_set_small_changes(uuid,boolean)', 'EXECUTE')
		and not has_function_privilege('service_role',
			'public.qorpera_small_change_look(public.qorpera_execution_runs,uuid,text,text)', 'EXECUTE'), 'no agent can switch it on or undo');
end $$;

set constraints all immediate;
rollback;
