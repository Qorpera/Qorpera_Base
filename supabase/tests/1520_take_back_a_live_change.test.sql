-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.tb_shop() returns uuid language sql as $$ select pg_temp.cis('shop')::uuid $$;
create function pg_temp.tb_live() returns public.qorpera_surface_changes language plpgsql as $$
declare v public.qorpera_surface_changes%rowtype;
begin
	perform pg_temp.tr_two_wait();
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.tr_dana(format('select public.qorpera_publish_surface(%L)', pg_temp.tb_shop()));
	perform pg_temp.tr_published('a');
	select change.* into v from public.qorpera_surface_changes as change where change.id = (pg_temp.tr_hand_in('shop')).change_id;
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'live' and v.published_at is not null, 'it is live');
	return v;
end $$;
create function pg_temp.tb_asks(p_change uuid, p_user uuid default pg_temp.cis_dana()) returns text language plpgsql as $$
declare v jsonb;
begin
	v := pg_temp.cis_member(p_user, format('select public.qorpera_take_back_change(%L)', p_change));
	perform pg_temp.tr_committed();
	return v ->> 'state';
end $$;
create function pg_temp.tb_can(p_change uuid) returns text language sql as $$
	select concat_ws(' ', told ->> 'answer', told ->> 'why') from public.qorpera_one_press_takes_back(p_change) as told
$$;
create function pg_temp.tb_refused(p_change uuid, p_user uuid default pg_temp.cis_dana()) returns text language plpgsql as $$
declare v_detail text;
begin
	perform pg_temp.cis_member(p_user, format('select public.qorpera_take_back_change(%L)', p_change));
	return 'taken';
exception when others then
	get stacked diagnostics v_detail = pg_exception_detail;
	if sqlstate = '55000' then perform pg_temp.base_assert(pg_temp.tb_can(p_change) = 'no ' || v_detail, 'the press and the rule say the same: ' || v_detail || ', ' || pg_temp.tb_can(p_change)); end if;
	return sqlstate || ' ' || coalesce(v_detail, '');
end $$;
create function pg_temp.tb_told(p_change uuid) returns text language sql as $$ select public.qorpera_take_back_told(p_change) ->> 'state' $$;
create function pg_temp.tb_jobs(p_kind text) returns bigint language sql as $$
	select count(*) from public.qorpera_surface_jobs where surface_id = pg_temp.tb_shop() and kind = p_kind and status in ('queued', 'running')
$$;
create function pg_temp.tb_surface() returns public.qorpera_surfaces language sql as $$ select surface from public.qorpera_surfaces as surface where surface.id = pg_temp.tb_shop() $$;
create function pg_temp.tb_change(p_change uuid) returns public.qorpera_surface_changes language sql as $$ select change from public.qorpera_surface_changes as change where change.id = p_change $$;
create function pg_temp.tb_beside(p_change public.qorpera_surface_changes, p_title text, p_before text, p_after text, p_published timestamptz default null) returns uuid language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid();
begin
	set local session_replication_role = replica;
	insert into public.qorpera_surface_changes select (jsonb_populate_record(null::public.qorpera_surface_changes, to_jsonb(p_change) || jsonb_build_object('id', v_id, 'title', p_title, 'seq', (select max(beside.seq) + 1 from public.qorpera_surface_changes as beside where beside.session_id = p_change.session_id),
		'landed_main_before', repeat(p_before, 40), 'landed_main_after', repeat(p_after, 40), 'published_at', p_published))).*;
	set local session_replication_role = origin;
	return v_id;
end $$;

savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_last bigint := pg_temp.tr_last(); v_job jsonb; v_other uuid; v jsonb;
begin
	v_other := (select member.user_id from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.user_id <> pg_temp.cis_dana() and member.role <> 'viewer' limit 1);
	perform pg_temp.base_assert(pg_temp.tb_told(v_change.id) is null, '1: nobody has asked for it');
	perform pg_temp.base_assert(pg_temp.tb_asks(v_change.id) = 'asked' and pg_temp.tb_asks(v_change.id) = 'asked', '1: asked, and asked again');
	if v_other is not null then perform pg_temp.base_assert(pg_temp.tb_asks(v_change.id, v_other) = 'asked', '1: and by somebody else'); end if;
	perform pg_temp.base_assert(pg_temp.tb_jobs('undo_change') = 1 and public.qorpera_take_back_told(v_change.id) ->> 'byUserId' = pg_temp.cis_dana()::text, '1: is one undoing, of whoever was first');
	perform pg_temp.base_assert((pg_temp.tb_surface()).published_head_sha = repeat('a', 40) and (pg_temp.tr_hand_in('shop')).state = 'live', '1: and nothing outside has changed');
	v_job := pg_temp.tr_job('merges');
	perform pg_temp.base_assert(v_job ->> 'kind' = 'undo_change' and v_job ->> 'sessionId' is null and v_job -> 'payload' @> jsonb_build_object('changeId', v_change.id,
		'landedMainBefore', repeat('1', 40), 'landedMainAfter', repeat('a', 40)), '1: the worker gets exactly this change: ' || v_job::text);
	perform pg_temp.base_assert(pg_temp.tb_asks(v_change.id) = 'asked', '1: asked while it runs');
	perform public.qorpera_surface_complete_merge(p_job_id => (v_job ->> 'jobId')::uuid, p_status => 'landed', p_main_before => repeat('a', 40), p_main_after => repeat('b', 40), p_lease_token => (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tb_surface()).live_head_sha = repeat('b', 40) and pg_temp.tb_told(v_change.id) = 'publishing' and pg_temp.tb_asks(v_change.id) = 'publishing', '1: out of the code, on its way out of the page');
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'live' and (pg_temp.tb_change(v_change.id)).status = 'merged' and pg_temp.tr_words(1, v_last) = '', '1: it is not called taken back while the page outside has it: ' || (pg_temp.tr_hand_in('shop')).state || ' ' || (pg_temp.tb_change(v_change.id)).status || ' ' || pg_temp.tr_words(1, v_last) || ' ' || pg_temp.tr_talk());
	perform pg_temp.base_assert(public.qorpera_company_day(pg_temp.clp_company(), pg_temp.cis_dana(), now() - interval '1 day', clock_timestamp()) -> 'undone' = '[]', '1: nor in the day');
	perform pg_temp.tr_published('b');
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'undone' and (pg_temp.tb_change(v_change.id)).status = 'reverted' and pg_temp.tb_told(v_change.id) = 'done'
		and pg_temp.tr_words(1, v_last) like 'undone!%', '1: then it is, and the thread hears it: ' || pg_temp.tr_talk());
	perform pg_temp.base_assert((pg_temp.tb_surface()).published_head_sha = repeat('b', 40) and (pg_temp.tb_surface()).publish_status = 'idle' and pg_temp.tb_jobs('publish_surface') = 0, '1: the page outside is the one without it');
	perform pg_temp.base_assert(pg_temp.tb_asks(v_change.id) = 'done' and pg_temp.tb_jobs('undo_change') = 0, '1: a press too late does nothing');
	perform pg_temp.base_assert((pg_temp.tr_hand_in('portal')).state = 'waiting', '1: what waits for a yes still waits');
	v := pg_temp.tr_dana(format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id));
	perform pg_temp.base_assert(exists (select 1 from jsonb_array_elements(v -> 'handIns') as item(value) where item.value ->> 'state' = 'undone' and item.value #>> '{takeBack,state}' = 'done')
		and exists (select 1 from jsonb_array_elements(v -> 'handIns') as item(value) where item.value ->> 'state' = 'waiting' and item.value -> 'takeBack' = 'null'), '1: the page of the thread says both: ' || (v -> 'handIns')::text);
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_later uuid; v_job jsonb;
begin
	perform pg_temp.tb_asks(v_change.id);
	perform pg_temp.tr_merged('landed', 'a', 'b');
	v_later := pg_temp.tb_beside(v_change, 'Later', 'b', 'c');
	update public.qorpera_surfaces set live_head_sha = repeat('c', 40), unpublished_change_count = 1 where id = pg_temp.tb_shop();
	v_job := pg_temp.tr_job('publishes');
	perform pg_temp.base_assert(v_job ->> 'liveHeadSha' = repeat('b', 40), '2: what lands in between does not go live with it: ' || v_job::text);
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'published', repeat('b', 40), null, (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tb_change(v_change.id)).status = 'reverted' and (pg_temp.tb_change(v_later)).published_at is null and (pg_temp.tb_change(v_later)).status = 'merged'
		and (pg_temp.tb_surface()).unpublished_change_count = 1, '2: this one is out, and the later one still waits to go live');
	perform pg_temp.base_assert((pg_temp.tb_surface()).published_head_sha = repeat('b', 40), '2: so a refresh of the page does not bring it back');
	perform public.qorpera_surface_trigger_runtime_refresh(pg_temp.tb_shop(), pg_temp.cis_dana());
	perform pg_temp.base_assert(pg_temp.tr_job('publishes') ->> 'liveHeadSha' = repeat('b', 40), '2: it publishes the page without it');
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live();
begin
	perform pg_temp.tb_asks(v_change.id);
	perform pg_temp.tr_merged('landed', 'a', 'b');
	perform public.qorpera_surface_trigger_runtime_refresh(pg_temp.tb_shop(), pg_temp.cis_dana());
	perform pg_temp.base_assert(pg_temp.tb_jobs('publish_surface') = 1, '3: a refresh that comes before it waits for the same publish');
	perform pg_temp.tr_published('b');
	perform pg_temp.base_assert((pg_temp.tb_change(v_change.id)).status = 'reverted' and (pg_temp.tb_surface()).publish_status = 'idle' and pg_temp.tb_jobs('publish_surface') = 0, '3: which takes it out');
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_last bigint := pg_temp.tr_last(); v_before text; v_messages bigint;
begin
	select to_jsonb(surface)::text into v_before from public.qorpera_surfaces as surface where surface.id = pg_temp.tb_shop();
	select count(*) into v_messages from public.qorpera_surface_session_messages;
	perform pg_temp.tb_asks(v_change.id);
	perform pg_temp.tr_merged('conflicted', 'a', null, array['index.html']);
	perform pg_temp.base_assert((select to_jsonb(surface)::text = v_before from public.qorpera_surfaces as surface where surface.id = pg_temp.tb_shop()) and pg_temp.tb_change(v_change.id) = v_change
		and pg_temp.tb_jobs('publish_surface') = 0 and (pg_temp.tr_hand_in('shop')).state = 'live' and pg_temp.tr_words(1, v_last) = ''
		and v_messages = (select count(*) from public.qorpera_surface_session_messages), '4: later work is built on it: nothing has changed');
	perform pg_temp.base_assert(pg_temp.tb_told(v_change.id) = 'built_on', '4: and it says why');
	perform pg_temp.base_assert(pg_temp.tb_refused(v_change.id) = '55000 built_on' and pg_temp.tb_jobs('undo_change') = 0, '4: the same press again would end the same way: ' || pg_temp.tb_can(v_change.id));
	update public.qorpera_surfaces set live_head_sha = repeat('c', 40) where id = pg_temp.tb_shop();
	perform pg_temp.base_assert(pg_temp.tb_can(v_change.id) = 'tries later_work' and pg_temp.tb_asks(v_change.id) = 'asked' and pg_temp.tb_jobs('undo_change') = 1, '4: once the code has moved it may be asked again');
	perform pg_temp.tr_merged('failed', 'a', null);
	perform pg_temp.base_assert(pg_temp.tb_told(v_change.id) = 'failed' and pg_temp.tb_change(v_change.id) = v_change and v_messages = (select count(*) from public.qorpera_surface_session_messages), '4: one that failed changed nothing either');
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_job jsonb;
begin
	perform pg_temp.tb_asks(v_change.id);
	perform pg_temp.tr_merged('landed', 'a', 'b');
	v_job := pg_temp.tr_job('publishes');
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'failed', null, 'The build stopped.', (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.base_assert(pg_temp.tb_told(v_change.id) = 'not_published' and (pg_temp.tr_hand_in('shop')).state = 'live', '5: out of the code, and the page outside still has it');
	perform pg_temp.base_assert(pg_temp.tb_asks(v_change.id) = 'publishing' and pg_temp.tb_jobs('undo_change') = 0 and pg_temp.tb_jobs('publish_surface') = 1, '5: pressed again it is only published');
	perform pg_temp.tr_published('b');
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'undone', '5: and then it is out');
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_wait uuid;
begin
	perform pg_temp.tb_asks(v_change.id);
	v_wait := pg_temp.tb_beside(v_change, 'Landed just before', 'a', 'c');
	perform pg_temp.tr_merged('landed', 'c', 'd');
	perform pg_temp.base_assert(pg_temp.tb_told(v_change.id) = 'not_published' and pg_temp.tb_jobs('publish_surface') = 0 and (pg_temp.tr_hand_in('shop')).state = 'live',
		'5: something else landed between the press and the undoing: that is not put live with it, and it says that the page outside still has this one');
	perform pg_temp.base_assert(pg_temp.tb_refused(v_change.id) = '55000 others_wait', '5: nor at the next press');
	perform pg_temp.tr_dana(format('select public.qorpera_publish_surface(%L)', pg_temp.tb_shop()));
	perform pg_temp.tr_published('d');
	perform pg_temp.base_assert((pg_temp.tb_change(v_change.id)).status = 'reverted' and (pg_temp.tb_change(v_wait)).published_at is not null and (pg_temp.tr_hand_in('shop')).state = 'undone',
		'5: when a member puts the other live, this one is out');
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_wait uuid; v_viewer uuid := extensions.gen_random_uuid();
begin
	v_wait := pg_temp.tb_beside(v_change, 'Approved, not live', 'a', 'c');
	perform pg_temp.base_assert(pg_temp.tb_refused(v_change.id) = '55000 others_wait', '6: what else is approved is not put live with it: ' || pg_temp.tb_refused(v_change.id));
	perform pg_temp.base_assert(pg_temp.tb_refused(v_wait) = '55000 not_live', '6: what is not live is taken back the old way');
	delete from public.qorpera_surface_changes where id = v_wait;
	v_wait := pg_temp.tb_beside(v_change, 'Together', '1', 'a', v_change.published_at);
	perform pg_temp.base_assert(pg_temp.tb_refused(v_change.id) = '55000 went_together', '6: nor is half of what landed in one piece');
	delete from public.qorpera_surface_changes where id = v_wait;
	update public.qorpera_surfaces set publish_target = 'github_pr', external_host_url = 'https://shop.example' where id = pg_temp.tb_shop();
	perform pg_temp.base_assert(pg_temp.tb_refused(v_change.id) = '55000 own_host', '6: a host of its own is looked through first');
	update public.qorpera_surfaces set publish_target = 'qorpera_edge' where id = pg_temp.tb_shop();
	update public.qorpera_surface_changes set landed_main_after = null where id = v_change.id;
	perform pg_temp.base_assert(pg_temp.tb_refused(v_change.id) = '55000 not_by_itself', '6: nothing without the two ends of its landing');
	update public.qorpera_surface_changes set landed_main_after = v_change.landed_main_after where id = v_change.id;
	set local session_replication_role = replica;
	insert into public.qorpera_profile_members select (jsonb_populate_record(null::public.qorpera_profile_members, to_jsonb(member) || jsonb_build_object('user_id', v_viewer, 'role', 'viewer'))).*
	from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.user_id = pg_temp.cis_dana();
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.tb_refused(v_change.id, v_viewer) like '42501%', '6: nor for one who only looks: ' || pg_temp.tb_refused(v_change.id, v_viewer));
	perform pg_temp.base_assert(pg_temp.tb_refused(v_change.id, extensions.gen_random_uuid()) like '42501%', '6: nor for a stranger: ' || pg_temp.tb_refused(v_change.id, extensions.gen_random_uuid()));
	perform pg_temp.base_assert(pg_temp.tb_jobs('undo_change') = 0 and pg_temp.tb_jobs('publish_surface') = 0, '6: and none of it left anything behind');
	perform pg_temp.base_assert(pg_temp.tb_asks(v_change.id) = 'asked', '6: now it can');
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live();
begin
	update public.qorpera_surfaces set auto_publish = true where id = pg_temp.tb_shop();
	perform pg_temp.tb_asks(v_change.id);
	perform pg_temp.tr_merged('landed', 'a', 'b');
	perform pg_temp.base_assert((select not job.payload ? 'pinnedHeadSha' from public.qorpera_surface_jobs as job where job.surface_id = pg_temp.tb_shop() and job.kind = 'publish_surface' and job.status = 'queued'),
		'7: where everything goes live by itself, the page follows main as ever');
	perform pg_temp.tr_published('b');
	perform pg_temp.base_assert((pg_temp.tb_change(v_change.id)).status = 'reverted', '7: and it is out');
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_job jsonb;
begin
	perform pg_temp.tb_asks(v_change.id);
	perform pg_temp.tr_merged('landed', 'a', 'b');
	v_job := pg_temp.tr_job('publishes');
	perform public.qorpera_surface_trigger_runtime_refresh(pg_temp.tb_shop(), pg_temp.cis_dana());
	perform pg_temp.base_assert((select not job.payload ? 'pinnedHeadSha' from public.qorpera_surface_jobs as job where job.surface_id = pg_temp.tb_shop() and job.kind = 'publish_surface' and job.status = 'queued'),
		'8: a refresh that waits names no commit yet');
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'published', repeat('b', 40), null, (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert(pg_temp.tb_told(v_change.id) = 'done', '8: it is out');
	v_job := pg_temp.tr_job('publishes');
	perform pg_temp.base_assert(v_job ->> 'liveHeadSha' = repeat('b', 40) and v_job -> 'payload' ->> 'pinnedHeadSha' = repeat('b', 40),
		'8: and a refresh asked for while its publish ran does not bring it back: ' || v_job::text);
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'published', repeat('b', 40), null, (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.base_assert((pg_temp.tb_surface()).published_head_sha = repeat('b', 40) and (pg_temp.tb_surface()).publish_status = 'idle' and (pg_temp.tb_change(v_change.id)).status = 'reverted', '8: nor afterwards');
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_later uuid; v_more uuid; v_job jsonb;
begin
	v_later := pg_temp.tb_beside(v_change, 'Later', 'a', 'b');
	update public.qorpera_surfaces set live_head_sha = repeat('b', 40), unpublished_change_count = 1 where id = pg_temp.tb_shop();
	perform pg_temp.tr_dana(format('select public.qorpera_publish_surface(%L)', pg_temp.tb_shop()));
	v_job := pg_temp.tr_job('publishes');
	perform public.qorpera_surface_trigger_runtime_refresh(pg_temp.tb_shop(), pg_temp.cis_dana());
	v_more := pg_temp.tb_beside(v_change, 'Approved, not live', 'b', 'c');
	update public.qorpera_surfaces set live_head_sha = repeat('c', 40), unpublished_change_count = 2 where id = pg_temp.tb_shop();
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'published', repeat('b', 40), null, (v_job ->> 'leaseToken')::uuid);
	v_job := pg_temp.tr_job('publishes');
	perform pg_temp.base_assert(v_job ->> 'liveHeadSha' = repeat('b', 40) and v_job -> 'payload' -> 'includedChangeIds' = '[]',
		'9: after an ordinary publish a refresh shows what is live now, not what was before it, and not what nobody has put live: ' || v_job::text);
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'published', repeat('b', 40), null, (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.base_assert((pg_temp.tb_change(v_later)).published_at is not null and (pg_temp.tb_change(v_more)).published_at is null, '9: and says nothing else is live');
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_gone uuid := extensions.gen_random_uuid(); v_first uuid := extensions.gen_random_uuid(); v_last uuid := extensions.gen_random_uuid(); v_steps text := ''; v_way text; v_job jsonb;
begin
	update public.qorpera_surfaces set applies_directly = true, auto_publish = true, history_cursor_seq = 3 where id = pg_temp.tb_shop();
	insert into public.qorpera_surface_revisions(id, profile_id, surface_id, seq, title, source_kind, change_ids, main_before, main_after)
	select step.id, v_change.profile_id, v_change.surface_id, step.seq, step.title, 'code_repo', step.changes, repeat(step.was, 40), repeat(step.became, 40)
	from (values (v_first, 1, 'First', '{}'::uuid[], '0', '1'), (v_gone, 2, 'This one', array[v_change.id], '1', 'a'), (v_last, 3, 'Last', '{}', 'a', 'e')) as step(id, seq, title, changes, was, became);
	update public.qorpera_surfaces set live_head_sha = repeat('e', 40), published_head_sha = repeat('e', 40) where id = pg_temp.tb_shop();
	perform pg_temp.base_assert(pg_temp.tb_asks(v_change.id) = 'asked', '10: asked back on a page where work applies directly: ' || pg_temp.tb_can(v_change.id));
	perform pg_temp.tr_merged('landed', 'e', 'b');
	perform pg_temp.base_assert((pg_temp.tb_surface()).history_cursor_seq = 2 and (select string_agg(revision.title, ', ' order by revision.seq) = 'First, Last' and max(revision.seq) = 2
		from public.qorpera_surface_revisions as revision where revision.surface_id = pg_temp.tb_shop() and revision.superseded_at is null), '10: its revision has left the history');
	perform pg_temp.base_assert(not public.qorpera_change_undone(pg_temp.tb_change(v_change.id)) and pg_temp.tb_told(v_change.id) = 'publishing', '10: and it is not called undone before the page outside is without it');
	perform pg_temp.tr_published('b');
	foreach v_way in array array['back', 'back', 'forward', 'forward'] loop
		perform pg_temp.tr_dana(format('select public.qorpera_step_surface_history(%L, %L)', pg_temp.tb_shop(), v_way));
		v_job := pg_temp.tr_job('merges');
		v_steps := v_steps || v_way || ' ' || (select revision.title from public.qorpera_surface_revisions as revision where revision.id::text = v_job #>> '{payload,revisionId}') || '; ';
		perform public.qorpera_surface_complete_merge(p_job_id => (v_job ->> 'jobId')::uuid, p_status => 'landed', p_main_before => (pg_temp.tb_surface()).live_head_sha,
			p_main_after => encode(extensions.digest(v_steps, 'sha1'), 'hex'), p_lease_token => (v_job ->> 'leaseToken')::uuid);
		perform pg_temp.tr_committed();
	end loop;
	perform pg_temp.base_assert(v_steps = 'back Last; back First; forward First; forward Last; ', '10: no step goes over it, in either direction: ' || v_steps);
	perform pg_temp.base_assert((pg_temp.tb_change(v_change.id)).status = 'reverted' and public.qorpera_change_undone(pg_temp.tb_change(v_change.id)), '10: and it stays undone');
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_last bigint := pg_temp.tr_last(); v_job jsonb; v_heard bigint; v_mend uuid;
begin
	perform pg_temp.tb_asks(v_change.id);
	perform pg_temp.tr_merged('landed', 'a', 'b');
	v_job := pg_temp.tr_job('publishes');
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'failed', null, E'PREVIEW_BUILD_FAILED\nprices.ts is missing', (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert(pg_temp.tb_told(v_change.id) = 'not_built' and (pg_temp.tr_hand_in('shop')).state = 'live' and (pg_temp.tb_change(v_change.id)).status = 'merged',
		'11: the website cannot be built without it: it says so, and that the page outside still has it');
	perform pg_temp.base_assert(pg_temp.tb_can(v_change.id) = 'tries not_built', '11: and no press promises to help: ' || pg_temp.tb_can(v_change.id));
	select count(*) into v_heard from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.seq > v_last and entry.kind = 'sent_back' and entry.word and entry.wakes
		and entry.from_kind = 'platform' and entry.says like '%cannot be built without it%prices.ts is missing%' and entry.about ->> 'saw' = 'prices.ts is missing';
	perform pg_temp.base_assert(v_heard = 1, '11: the thread has it as its next piece of work: ' || pg_temp.tr_talk());
	perform pg_temp.base_assert(pg_temp.tb_asks(v_change.id) = 'publishing' and pg_temp.tb_jobs('undo_change') = 0, '11: but it may be tried again');
	v_job := pg_temp.tr_job('publishes');
	perform public.qorpera_surface_build_waiter_fail('publish', (v_job ->> 'jobId')::uuid, E'PREVIEW_BUILD_FAILED\nprices.ts is missing');
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert(pg_temp.tb_told(v_change.id) = 'not_built' and (select count(*) = 1 from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.seq > v_last and entry.kind = 'sent_back'),
		'11: the thread hears it once');
	v_mend := pg_temp.tb_beside(v_change, 'Builds without it', 'b', 'c');
	update public.qorpera_surfaces set live_head_sha = repeat('c', 40), unpublished_change_count = 1 where id = pg_temp.tb_shop();
	perform pg_temp.tr_dana(format('select public.qorpera_publish_surface(%L)', pg_temp.tb_shop()));
	perform pg_temp.tr_published('c');
	perform pg_temp.base_assert((pg_temp.tb_change(v_change.id)).status = 'reverted' and pg_temp.tb_told(v_change.id) = 'done' and (pg_temp.tr_hand_in('shop')).state = 'undone', '11: once it builds again, this one is out');
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_last bigint := pg_temp.tr_last(); v_job jsonb;
begin
	perform public.qorpera_surface_trigger_runtime_refresh(pg_temp.tb_shop(), pg_temp.cis_dana());
	perform pg_temp.tr_committed();
	v_job := pg_temp.tr_job('publishes');
	perform pg_temp.tb_asks(v_change.id);
	perform pg_temp.tr_merged('landed', 'a', 'b');
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'failed', null, E'PREVIEW_BUILD_FAILED\nit broke before', (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert(pg_temp.tb_told(v_change.id) = 'publishing' and not exists (select 1 from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.seq > v_last and entry.kind = 'sent_back'),
		'11: a build that was under way before it landed says nothing about it: ' || coalesce(pg_temp.tb_told(v_change.id), 'nothing'));
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_last bigint := pg_temp.tr_last(); v_job jsonb; v_build uuid := extensions.gen_random_uuid();
begin
	perform pg_temp.tb_asks(v_change.id);
	perform pg_temp.tr_merged('landed', 'a', 'b');
	v_job := pg_temp.tr_job('publishes');
	set local session_replication_role = replica;
	insert into public.qorpera_surface_preview_builds select (jsonb_populate_record(null::public.qorpera_surface_preview_builds, jsonb_build_object('id', v_build, 'profile_id', v_change.profile_id, 'surface_id', v_change.surface_id, 'builder_id', extensions.gen_random_uuid(),
		'repository_key', (pg_temp.tb_surface()).repository_key, 'commit_sha', repeat('b', 40), 'tree_sha', repeat('b', 40), 'recipe', '{"run":"node build.mjs","cwd":null,"folder":"dist","timeoutSeconds":120}'::jsonb, 'recipe_sha256', repeat('c', 64), 'state', 'dropped', 'attempts', 0,
		'defer_settle', false, 'has_credential_inputs', false, 'queued_at', now(), 'finished_at', now(), 'created_at', now(), 'updated_at', now()))).*;
	update public.qorpera_surface_jobs set build_id = v_build where id = (v_job ->> 'jobId')::uuid;
	set local session_replication_role = origin;
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'failed', null, E'PREVIEW_BUILD_FAILED\nThe build was dropped.', (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert(pg_temp.tb_told(v_change.id) = 'not_published' and not exists (select 1 from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.seq > v_last and entry.kind = 'sent_back'),
		'11: a build that was only dropped is nobody''s next piece of work: ' || pg_temp.tb_told(v_change.id));
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_beside uuid; v_over uuid; v_shop uuid := pg_temp.tb_shop();
begin
	update public.qorpera_surface_changes set affected_paths = array['index.html'] where id = v_change.id;
	perform pg_temp.base_assert(pg_temp.tb_can(v_change.id) = 'yes', '12: what has just gone live can be taken back with one press: ' || pg_temp.tb_can(v_change.id));
	v_beside := pg_temp.tb_beside(v_change, 'In another file', 'a', 'b', clock_timestamp());
	update public.qorpera_surface_changes set affected_paths = array['prices.html'] where id = v_beside;
	update public.qorpera_surfaces set live_head_sha = repeat('b', 40), published_head_sha = repeat('b', 40) where id = v_shop;
	perform pg_temp.base_assert(pg_temp.tb_can(v_change.id) = 'yes' and pg_temp.tb_can(v_beside) = 'yes', '12: later work in other files is not in its way: ' || pg_temp.tb_can(v_change.id));
	v_over := pg_temp.tb_beside(v_change, 'In the same file', 'b', 'c', clock_timestamp());
	update public.qorpera_surface_changes set affected_paths = array['about.html', 'index.html'] where id = v_over;
	update public.qorpera_surfaces set live_head_sha = repeat('c', 40), published_head_sha = repeat('c', 40) where id = v_shop;
	perform pg_temp.base_assert(pg_temp.tb_can(v_change.id) = 'tries later_work' and pg_temp.tb_can(v_beside) = 'yes' and pg_temp.tb_can(v_over) = 'yes',
		'12: later work in the same file may be, and only for this one: ' || concat_ws(', ', pg_temp.tb_can(v_change.id), pg_temp.tb_can(v_beside), pg_temp.tb_can(v_over)));
	update public.qorpera_surface_changes set affected_paths = '{}' where id = v_over;
	perform pg_temp.base_assert(pg_temp.tb_can(v_beside) = 'tries later_work', '12: nor is anything promised over work whose files are not known');
	update public.qorpera_surfaces set live_head_sha = repeat('d', 40) where id = v_shop;
	perform pg_temp.base_assert(pg_temp.tb_can(v_over) = 'tries later_work', '12: nor over commits that came another way');
	update public.qorpera_surfaces set live_head_sha = repeat('c', 40) where id = v_shop;
	perform pg_temp.tr_dana(format('select public.qorpera_publish_surface(%L)', v_shop));
	perform pg_temp.base_assert(pg_temp.tb_can(v_over) = 'tries busy', '12: while something else is on its way it has to wait: ' || pg_temp.tb_can(v_over));
	perform pg_temp.base_assert(pg_temp.tb_can(extensions.gen_random_uuid()) like 'no %', '12: and never a yes to what is not there');
	insert into public.qorpera_company_execution_pauses select (jsonb_populate_record(null::public.qorpera_company_execution_pauses, jsonb_build_object('profile_id', v_change.profile_id, 'paused_by_user_id', pg_temp.cis_dana(), 'paused_at', now(), 'created_at', now()))).*;
	perform pg_temp.base_assert(pg_temp.tb_can(v_over) = 'tries paused', '12: nor is it at once while the company is paused: ' || pg_temp.tb_can(v_over));
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v jsonb;
begin
	v := pg_temp.tr_dana(format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id));
	perform pg_temp.base_assert(exists (select 1 from jsonb_array_elements(v -> 'handIns') as item(value) where item.value ->> 'state' = 'live' and item.value -> 'takesBack' = public.qorpera_one_press_takes_back(v_change.id))
		and exists (select 1 from jsonb_array_elements(v -> 'handIns') as item(value) where item.value ->> 'state' = 'waiting' and item.value -> 'takesBack' = 'null'), '13: the page of the thread is told the same answer: ' || (v -> 'handIns')::text);
	v := pg_temp.tr_dana(format('select public.qorpera_read_session_page(%L)', v_change.session_id));
	perform pg_temp.base_assert(v #> '{made,0,takesBack}' = public.qorpera_one_press_takes_back(v_change.id), '13: and the page of the session: ' || (v -> 'made')::text);
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_shop constant uuid := pg_temp.tb_shop(); v_job uuid; v_at timestamptz; v_build uuid := extensions.gen_random_uuid();
begin
	select job.id, job.completed_at into v_job, v_at from public.qorpera_surface_jobs as job where job.surface_id = v_shop and job.kind = 'publish_surface' and job.status = 'completed' order by job.completed_at desc limit 1;
	perform pg_temp.base_assert(v_job is not null and pg_temp.tb_can(v_change.id) = 'yes' and (public.qorpera_one_press_takes_back(v_change.id) ->> 'seconds')::integer between 0 and 30, '14: a yes names its seconds: ' || public.qorpera_one_press_takes_back(v_change.id)::text);
	set local session_replication_role = replica;
	update public.qorpera_surface_jobs set created_at = v_at - interval '200 seconds' where id = v_job;
	perform pg_temp.base_assert(pg_temp.tb_can(v_change.id) = 'tries slow' and public.qorpera_one_press_takes_back(v_change.id) ->> 'seconds' = '200', '14: an image that took long is not at once: ' || public.qorpera_one_press_takes_back(v_change.id)::text);
	insert into public.qorpera_surface_jobs select (jsonb_populate_record(null::public.qorpera_surface_jobs, to_jsonb(job) || jsonb_build_object('id', extensions.gen_random_uuid(), 'created_at', v_at, 'completed_at', v_at + interval '2 seconds',
		'payload', job.payload || '{"reason":"runtime_config_changed"}'))).* from public.qorpera_surface_jobs as job where job.id = v_job;
	perform pg_temp.base_assert(pg_temp.tb_can(v_change.id) = 'tries slow', '14: and a quick refresh of the page says nothing about it');
	update public.qorpera_surface_jobs set created_at = v_at - interval '10 seconds' where id = v_job;
	insert into public.qorpera_surface_preview_builds select (jsonb_populate_record(null::public.qorpera_surface_preview_builds, jsonb_build_object('id', v_build, 'profile_id', v_change.profile_id, 'surface_id', v_shop, 'builder_id', extensions.gen_random_uuid(), 'repository_key', 'site/shop',
		'commit_sha', repeat('a', 40), 'tree_sha', repeat('a', 40), 'recipe', '{}'::jsonb, 'recipe_sha256', repeat('a', 64), 'state', 'built', 'built_tree_sha', repeat('b', 40), 'attempts', 1, 'queued_at', v_at - interval '300 seconds', 'finished_at', v_at - interval '260 seconds',
		'created_at', now(), 'updated_at', now(), 'has_credential_inputs', false, 'defer_settle', false))).*;
	perform pg_temp.base_assert(pg_temp.tb_can(v_change.id) = 'yes' and public.qorpera_one_press_takes_back(v_change.id) ->> 'seconds' = '50', '14: a build that was not part of the publishing is added to it: ' || public.qorpera_one_press_takes_back(v_change.id)::text);
	update public.qorpera_surface_preview_builds set queued_at = v_at - interval '310 seconds' where id = v_build;
	perform pg_temp.base_assert(pg_temp.tb_can(v_change.id) = 'tries slow' and public.qorpera_one_press_takes_back(v_change.id) ->> 'seconds' = '60', '14: a minute is no longer at once');
	update public.qorpera_surface_preview_builds set queued_at = v_at - interval '9 seconds', finished_at = v_at - interval '1 second' where id = v_build;
	perform pg_temp.base_assert(public.qorpera_one_press_takes_back(v_change.id) ->> 'seconds' = '10', '14: and one inside the publishing is counted once: ' || public.qorpera_one_press_takes_back(v_change.id)::text);
	update public.qorpera_surface_jobs set status = 'failed' where surface_id = v_shop and kind = 'publish_surface';
	perform pg_temp.base_assert(pg_temp.tb_can(v_change.id) = 'tries time_unknown' and public.qorpera_one_press_takes_back(v_change.id) -> 'seconds' = 'null', '14: without a number there is no yes');
	set local session_replication_role = origin;
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live();
begin
	create or replace function public.qorpera_company_coding_at_zero(p_profile_id uuid, p_at timestamptz) returns boolean language sql stable security definer set search_path = '' as $f$ select true $f$;
	perform pg_temp.base_assert(pg_temp.tb_can(v_change.id) = 'yes', '15: a website that is not built needs no computer hours: ' || pg_temp.tb_can(v_change.id));
	set local session_replication_role = replica;
	insert into public.qorpera_surface_preview_builds select (jsonb_populate_record(null::public.qorpera_surface_preview_builds, jsonb_build_object('id', extensions.gen_random_uuid(), 'profile_id', v_change.profile_id, 'surface_id', pg_temp.tb_shop(),
		'builder_id', extensions.gen_random_uuid(), 'repository_key', 'site/shop', 'commit_sha', repeat('a', 40), 'tree_sha', repeat('a', 40), 'recipe', '{}'::jsonb, 'recipe_sha256', repeat('a', 64), 'state', 'built', 'built_tree_sha', repeat('b', 40),
		'attempts', 1, 'queued_at', now(), 'finished_at', now(), 'created_at', now(), 'updated_at', now(), 'has_credential_inputs', false, 'defer_settle', false))).*;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.tb_can(v_change.id) = 'tries no_hours', '15: one that is built does: ' || pg_temp.tb_can(v_change.id));
end $$;
rollback to savepoint tb_ready;

create function pg_temp.tb_build(p_took interval, p_ended timestamptz) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	insert into public.qorpera_surface_preview_builds select (jsonb_populate_record(null::public.qorpera_surface_preview_builds, jsonb_build_object('id', extensions.gen_random_uuid(), 'profile_id', (pg_temp.tb_surface()).profile_id, 'surface_id', pg_temp.tb_shop(),
		'builder_id', extensions.gen_random_uuid(), 'repository_key', 'site/shop', 'commit_sha', repeat('a', 40), 'tree_sha', encode(extensions.gen_random_bytes(20), 'hex'), 'recipe', '{}'::jsonb, 'recipe_sha256', repeat('a', 64), 'state', 'built', 'built_tree_sha', repeat('b', 40),
		'attempts', 1, 'queued_at', p_ended - p_took, 'finished_at', p_ended, 'created_at', now(), 'updated_at', now(), 'has_credential_inputs', false, 'defer_settle', false))).*;
	set local session_replication_role = origin;
end $$;
create function pg_temp.tb_rule(p_change uuid) returns text language sql as $$
	select concat_ws(' ', told ->> 'answer', told ->> 'why', case when (told ->> 'clean')::boolean then 'clean' end, told ->> 'seconds') from public.qorpera_one_press_takes_back(p_change) as told
$$;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_shop constant uuid := pg_temp.tb_shop(); v_job public.qorpera_surface_jobs%rowtype; v_later uuid; v_at timestamptz;
begin
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set affected_paths = array['src/price.js'] where id = v_change.id;
	select job.* into v_job from public.qorpera_surface_jobs as job where job.surface_id = v_shop and job.kind = 'publish_surface' and job.status = 'completed' order by job.completed_at desc limit 1;
	v_at := v_job.completed_at;
	update public.qorpera_surface_jobs set created_at = v_at - interval '5 seconds' where id = v_job.id;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.tb_rule(v_change.id) = 'yes clean 5', '16: nothing has landed since: ' || pg_temp.tb_rule(v_change.id));
	v_later := pg_temp.tb_beside(v_change, 'Imports the price', 'a', 'b', clock_timestamp());
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set affected_paths = array['src/index.js'] where id = v_later;
	update public.qorpera_surfaces set live_head_sha = repeat('b', 40), published_head_sha = repeat('b', 40) where id = v_shop;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.tb_rule(v_change.id) = 'yes 5', '16: on a plain website another file does not stop it, but it is no longer clean: ' || pg_temp.tb_rule(v_change.id));
	perform pg_temp.tb_build(interval '4 seconds', v_at - interval '1 second');
	perform pg_temp.base_assert(pg_temp.tb_rule(v_change.id) = 'tries later_work 5', '16: on one that is built the other file may use it: ' || pg_temp.tb_rule(v_change.id));
	perform pg_temp.base_assert(pg_temp.tb_rule(v_later) = 'yes clean 5', '16: the newest may still go: ' || pg_temp.tb_rule(v_later));

	set local session_replication_role = replica;
	insert into public.qorpera_surface_jobs select (jsonb_populate_record(null::public.qorpera_surface_jobs, to_jsonb(v_job) || jsonb_build_object('id', extensions.gen_random_uuid(), 'created_at', v_at - interval '2 hours 40 seconds', 'completed_at', v_at - interval '2 hours'))).*;
	set local session_replication_role = origin;
	perform pg_temp.tb_build(interval '15 seconds', v_at - interval '3 hours');
	perform pg_temp.base_assert(pg_temp.tb_rule(v_later) = 'yes clean 55', '17: the longest of them counts, and one that had no build of its own gets the longest build: ' || pg_temp.tb_rule(v_later));
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set affected_paths = array['src/index.js', 'web/package.json'] where id = v_later;
	perform pg_temp.base_assert(pg_temp.tb_rule(v_later) = 'tries time_unknown', '17: a change of how it is built takes its time back with it: ' || pg_temp.tb_rule(v_later));
	update public.qorpera_surface_changes set affected_paths = array['src/index.js'] where id = v_later;
	update public.qorpera_surface_preview_builds set queued_at = queued_at - interval '2 days', finished_at = finished_at - interval '2 days' where surface_id = v_shop;
	perform pg_temp.base_assert(pg_temp.tb_rule(v_later) = 'tries time_unknown', '17: a build of the day before yesterday says nothing: ' || pg_temp.tb_rule(v_later));
	delete from public.qorpera_surface_preview_builds where surface_id = v_shop;
	perform pg_temp.base_assert(pg_temp.tb_rule(v_later) = 'yes clean 40', '17: a plain website needs no build: ' || pg_temp.tb_rule(v_later));
	update public.qorpera_surface_changes set affected_paths = array['package.json'], resolved_at = v_at + interval '1 minute' where id = v_change.id;
	perform pg_temp.base_assert(pg_temp.tb_rule(v_later) = 'tries time_unknown', '17: nor is a number worth anything once it has become one that is built: ' || pg_temp.tb_rule(v_later));
	update public.qorpera_surface_changes set affected_paths = array['src/price.js'] where id = v_change.id;
	update public.qorpera_surface_jobs set created_at = created_at - interval '2 days', completed_at = completed_at - interval '2 days' where surface_id = v_shop;
	perform pg_temp.base_assert(pg_temp.tb_rule(v_later) = 'tries time_unknown', '17: nor is an old publishing: ' || pg_temp.tb_rule(v_later));
	set local session_replication_role = origin;
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_last bigint := pg_temp.tr_last(); v_job jsonb;
begin
	perform pg_temp.tb_asks(v_change.id);
	perform pg_temp.tr_merged('landed', 'a', 'b');
	v_job := pg_temp.tr_job('publishes');
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'failed', null, E'EDGE_UNREACHABLE\nno answer', (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert(pg_temp.tb_told(v_change.id) = 'not_published', '18: it is out of the code, and the page outside still has it');
	perform pg_temp.tb_beside(v_change, 'Breaks the build', 'b', 'c');
	update public.qorpera_surfaces set live_head_sha = repeat('c', 40), unpublished_change_count = 1 where id = pg_temp.tb_shop();
	perform pg_temp.tr_dana(format('select public.qorpera_publish_surface(%L)', pg_temp.tb_shop()));
	perform pg_temp.tr_committed();
	v_job := pg_temp.tr_job('publishes');
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'failed', null, E'PREVIEW_BUILD_FAILED\nthe other one is broken', (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert(pg_temp.tb_told(v_change.id) = 'not_published' and not exists (select 1 from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.seq > v_last and entry.kind = 'sent_back'),
		'18: a build that something else broke is not blamed on it: ' || coalesce(pg_temp.tb_told(v_change.id), 'nothing'));
end $$;
rollback to savepoint tb_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_site uuid := (pg_temp.tb_surface()).site_id; v_deployment uuid := extensions.gen_random_uuid(); v jsonb;
begin
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set affected_paths = array['db/migrations/003_orders.sql'] where id = v_change.id;
	v := public.qorpera_one_press_takes_back(v_change.id);
	perform pg_temp.base_assert(v ->> 'answer' = 'yes' and v -> 'clean' = 'true' and v -> 'saved' = 'false', '19: a plain website saves nothing: ' || v::text);
	insert into public.qorpera_company_site_deployments select (jsonb_populate_record(null::public.qorpera_company_site_deployments, jsonb_build_object('id', v_deployment, 'site_id', v_site, 'profile_id', v_change.profile_id, 'version_number', 99, 'kind', 'server',
		'state', 'live', 'manifest_json', '{}'::jsonb, 'file_count', 0, 'total_bytes', 0, 'oci_image_ref', '127.0.0.1:5000/x@sha256:' || repeat('a', 64), 'app_port', 3000, 'health_path', '/', 'idle_timeout_sec', 900, 'memory_mb', 512, 'vcpu_limit', 1, 'env_spec', '{}'::jsonb, 'updated_at', now(), 'created_at', now(), 'live_at', now()))).*;
	update public.qorpera_company_sites set live_deployment_id = v_deployment where id = v_site;
	v := public.qorpera_one_press_takes_back(v_change.id);
	perform pg_temp.base_assert(v ->> 'answer' = 'yes' and v -> 'clean' = 'false' and v -> 'saved' = 'true', '19: with a server of its own no rule decides it alone, and the page says what does not come back: ' || v::text);
	update public.qorpera_surface_changes set affected_paths = array['server.js'] where id = v_change.id;
	v := public.qorpera_one_press_takes_back(v_change.id);
	perform pg_temp.base_assert(v ->> 'answer' = 'yes' and v -> 'clean' = 'false' and v -> 'saved' = 'false', '19: and not where nothing saved is touched: ' || v::text);
	set local session_replication_role = origin;
end $$;
rollback to savepoint tb_ready;

rollback;
