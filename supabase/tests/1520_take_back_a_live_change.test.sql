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
create function pg_temp.tb_refused(p_change uuid, p_user uuid default pg_temp.cis_dana()) returns text language plpgsql as $$
declare v_detail text;
begin
	perform pg_temp.cis_member(p_user, format('select public.qorpera_take_back_change(%L)', p_change));
	return 'taken';
exception when others then
	get stacked diagnostics v_detail = pg_exception_detail;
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
	insert into public.qorpera_surface_changes select (jsonb_populate_record(null::public.qorpera_surface_changes, to_jsonb(p_change) || jsonb_build_object('id', v_id, 'title', p_title, 'seq', p_change.seq + 10,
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
	perform pg_temp.tr_published('a');
	perform pg_temp.base_assert((pg_temp.tb_change(v_change.id)).status = 'merged' and pg_temp.tb_told(v_change.id) = 'publishing' and pg_temp.tb_jobs('publish_surface') = 1,
		'3: a refresh that came before it put the old page out once more; it is not called taken back, and its own publish follows: ' || coalesce(pg_temp.tb_told(v_change.id), '-'));
	perform pg_temp.tr_published('b');
	perform pg_temp.base_assert((pg_temp.tb_change(v_change.id)).status = 'reverted' and (pg_temp.tb_surface()).publish_status = 'idle', '3: and takes it out');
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
	perform pg_temp.base_assert(pg_temp.tb_asks(v_change.id) = 'asked' and pg_temp.tb_jobs('undo_change') = 1, '4: it may be asked again');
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

rollback;
