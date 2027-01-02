-- @fixture 1516_agent_threads.test.sql until "savepoint tr_ready;"
create function pg_temp.po_waits(p_head text, p_says text default 'One can book a time.', p_tried boolean default true) returns public.qorpera_thread_hand_ins language plpgsql as $$
declare v_binding jsonb; v_state text;
begin
	if exists (select 1 from public.qorpera_thread_rounds) then perform pg_temp.tr_pass(); end if;
	update public.qorpera_threads set rests_until = null where rests_until is not null;
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_hands(v_binding, 'shop', p_head, p_says, extensions.gen_random_uuid()::text);
	v_state := pg_temp.tr_over(v_binding);
	perform pg_temp.base_assert(v_state = 'trying', 'it is tried: ' || v_state || ' ' || to_jsonb(pg_temp.tr_hand_in('shop'))::text);
	if p_tried then
		perform pg_temp.tr_tries((pg_temp.tr_hand_in('shop')).session_id, 'passed', 'I booked one.'); perform pg_temp.tr_committed();
		perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting', 'it waits for a yes'); end if;
	return pg_temp.tr_hand_in('shop');
end $$;
-- WHY: the preview comes about as when a member opens it, and ends as the executor says. Only that an executor took it is written here.
create function pg_temp.po_opens(p_changes uuid[], p_base text default null) returns uuid language plpgsql as $$
declare v_preview public.qorpera_surface_previews;
begin
	v_preview := public.qorpera_surface_upsert_preview((select surface from public.qorpera_surfaces as surface where surface.profile_id = pg_temp.clp_company() and surface.slug = 'shop'), coalesce(p_base, repeat('1', 40)), p_changes, null);
	update public.qorpera_surface_previews set status = 'building' where id = v_preview.id;
	return v_preview.id;
end $$;
create function pg_temp.po_ends(p_preview uuid, p_status text, p_error text default null) returns void language plpgsql as $$
begin
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_preview(p_preview_id => %L, p_status => %L, p_error_detail => %L)', p_preview, p_status, p_error));
	perform pg_temp.tr_committed();
end $$;
create function pg_temp.po_starts_not() returns text language sql immutable as $$ select E'APP_HOST_DEPLOY_FAILED_422 APP_START_FAILED\nNothing answered on the app''s address within the time.' $$;
create function pg_temp.po_card() returns text language sql as $$
	select coalesce(((pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id)) #> '{handIns,0,cannotOpen}') - 'since'::text)::text, 'opens')
$$;
-- WHY: a yes can be said in several ways, and each has to ask the same question.
create function pg_temp.po_yes() returns text language plpgsql as $$
declare v_hand_in constant public.qorpera_thread_hand_ins := pg_temp.tr_hand_in('shop'); v_way text; v text; v_said text[] := '{}';
begin
	foreach v_way in array array[format('select public.qorpera_answer_shown_work(%L, %L, true)', v_hand_in.session_id, jsonb_build_object(v_hand_in.change_id, v_hand_in.head_sha)), format('select public.qorpera_ship_surface_track(%L)', v_hand_in.session_id), format('select public.qorpera_approve_surface_change(%L)', v_hand_in.change_id), format('select public.qorpera_approve_session_all(%L)', v_hand_in.session_id)] loop
		v := pg_temp.cis_member_error(pg_temp.cis_dana(), v_way);
		if v = 'ok' then return v; end if;
		if not v = any (v_said) then v_said := v_said || v; end if;
	end loop;
	return array_to_string(v_said, ' | ');
end $$;
create function pg_temp.po_no(p_why text) returns text language sql immutable as $$ select '55000 Nobody can say yes to this yet, because nobody has been able to open it. ' || p_why $$;
-- WHY: a build ends here as the platform ends it. Only its row is written, because no machine builds anything in this test.
create function pg_temp.po_builds(p_changes uuid[], p_error text, p_back boolean default true) returns uuid language plpgsql as $$
declare v_preview uuid := pg_temp.po_opens(p_changes); v_build uuid := extensions.gen_random_uuid();
begin
	set local session_replication_role = replica;
	insert into public.qorpera_surface_preview_builds(id, profile_id, surface_id, builder_id, repository_key, commit_sha, tree_sha, recipe, recipe_sha256, state, error_detail, finished_at)
	select v_build, preview.profile_id, preview.surface_id, extensions.gen_random_uuid(), 'surfaces/shop', repeat('c', 40), substr(encode(extensions.digest(v_build::text, 'sha256'), 'hex'), 1, 40),
		'{"run":"npm ci && npm run build","cwd":".","folder":"dist","timeoutSeconds":180}', repeat('0', 64), 'failed', p_error, clock_timestamp() from public.qorpera_surface_previews as preview where preview.id = v_preview;
	update public.qorpera_surface_previews set build_id = v_build where id = v_preview;
	set local session_replication_role = origin;
	perform public.qorpera_surface_preview_build_settle(v_build);
	if p_back then perform public.qorpera_surface_build_hand_back(v_build); end if;
	perform pg_temp.tr_committed();
	return v_preview;
end $$;
create function pg_temp.po_reads(p_after bigint) returns text language sql as $$
	select coalesce(string_agg(entry.says, ' // ' order by entry.seq), 'nothing') from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.seq > p_after
$$;
create function pg_temp.po_is(p_says text, p_is text, p_should text) returns void language sql as $$ select pg_temp.base_assert(p_is is not distinct from p_should, p_says || ': ' || coalesce(p_is, 'nothing') || ' instead of ' || coalesce(p_should, 'nothing')) $$;
savepoint po_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.po_waits('2'); v_preview uuid; v_last bigint; v_binding jsonb; v jsonb;
begin
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.po_is('1: while it is made nothing is said of it', pg_temp.po_card(), 'opens');
	v_last := pg_temp.tr_last();
	perform pg_temp.po_ends(v_preview, 'failed', pg_temp.po_starts_not());
	perform pg_temp.po_is('1: what does not start comes back', (pg_temp.tr_hand_in('shop')).state, 'sent_back');
	perform pg_temp.po_is('1: the card says that it does not start', pg_temp.po_card(), '{"saw": "Nothing answered on the app''s address within the time.", "kind": "does_not_start"}');
	perform pg_temp.po_is('1: and so does the refusal of a yes', pg_temp.po_yes(), pg_temp.po_no('Nothing answered on the app''s address within the time. Its agent has been told and is at it again.'));
	perform pg_temp.po_is('1: and its thread reads why', pg_temp.po_reads(v_last), '"Work 2" comes back: Its preview was built and does not open, so nobody can see it. Nothing answered on the app''s address within the time. This version is over. Mend it and hand in a new one: the same commit is not taken again.');
	update public.qorpera_threads set rests_until = null where rests_until is not null;
	perform pg_temp.tr_pass();
	perform pg_temp.po_is('1: and is woken for it', (pg_temp.tr_thread()).due, 'sent_back');

	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_hands(v_binding, 'shop', '2', 'One can book a time.', extensions.gen_random_uuid()::text);
	perform pg_temp.base_assert(v ->> 'refused' = 'does_not_start' and v ->> 'says' = 'This commit was built and does not start, so nobody could open it. Mend it and hand in the commit that holds the mend.', '2: the same commit is not taken again: ' || v::text);
	perform pg_temp.tr_over(v_binding);
	-- WHY: what a member brought back waits again without having been handed in again.
	set local session_replication_role = replica;
	update public.qorpera_thread_hand_ins set state = 'waiting' where id = v_hand_in.id; update public.qorpera_surface_sessions set state = 'ready' where id = v_hand_in.session_id;
	set local session_replication_role = origin;
	v_last := pg_temp.tr_last();
	perform pg_temp.po_ends(pg_temp.po_opens(array[v_hand_in.change_id]), 'failed', pg_temp.po_starts_not());
	perform pg_temp.po_is('2: if the same version waits once more, it goes back once more, and counts as one', (pg_temp.tr_hand_in('shop')).state || ' ' || (pg_temp.tr_hand_in('shop')).versions_not_started || ' ' || (pg_temp.po_reads(v_last) like '"Work 2" comes back: Its preview was built and does not open%')::text, 'sent_back 1 true');

	v_hand_in := pg_temp.po_waits('3');
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.po_ends(v_preview, 'failed', pg_temp.po_starts_not());
	perform pg_temp.po_is('3: another version that does not start comes back again', (pg_temp.tr_hand_in('shop')).state, 'sent_back');

	v_hand_in := pg_temp.po_waits('4', p_tried => false);
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.po_ends(v_preview, 'failed', E'APP_HOST_DEPLOY_FAILED_422 APP_START_FAILED\nThe app answers its health check with the status 500, and not with success.');
	perform pg_temp.po_is('3: also while it is still being tried', (pg_temp.tr_hand_in('shop')).state, 'sent_back');
end $$;
rollback to savepoint po_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.po_waits('2'); v_preview uuid; v_last bigint := pg_temp.tr_last(); v_said record;
begin
	for v_said in select * from (values
		(1, E'APP_HOST_NOT_AVAILABLE\nThe server for previews could not start the app.', 'our_server', 'Our own server could not start it. That is not the work''s fault. Open it again in a while.'),
		(2, 'APP_SECRETS_BROKER_UNAVAILABLE', 'our_server', null), (3, 'COMPANY_DATA_DIRECT_LOGIN_MISSING', 'our_server', null), (4, 'APP_IMAGE_DIGEST_MISSING', 'our_server', null), (5, 'APP_IMAGE_REF_INVALID', 'our_server', null),
		(6, 'APP_HOST_DEPLOY_FAILED_422', 'unknown', 'Nobody knows why yet. Open it again to try.'), (7, E'APP_HOST_DEPLOY_FAILED_409 APP_START_FAILED\nNo.', 'unknown', null), (8, 'npm ERR! missing script: build', 'unknown', null), (9, null, 'unknown', null),
		(10, 'Preview worker lease expired repeatedly', 'no_machine', 'No machine could be had for it, and putting it live needs one as well. Open it again in a while.')) as said(place, error, kind, says) order by place loop
		v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
		perform pg_temp.po_is('4: opened again it is made again, before ' || coalesce(v_said.error, 'no word'), pg_temp.po_card(), 'opens');
		perform pg_temp.po_ends(v_preview, 'failed', v_said.error);
		perform pg_temp.po_is('4: what is not the work''s own fault stays, and the card says whose it is: ' || coalesce(v_said.error, 'no word'), pg_temp.po_card() || ' ' || (pg_temp.tr_hand_in('shop')).state, jsonb_build_object('kind', v_said.kind)::text || ' waiting');
		if v_said.says is not null then perform pg_temp.po_is('5: nobody says yes meanwhile: ' || v_said.kind, pg_temp.po_yes(), pg_temp.po_no(v_said.says)); end if;
	end loop;
	for v_said in select * from (values
		(1, E'PREVIEW_BUILD_NO_HOURS\nThe company has no computer hours left, so the build did not run.', 'no_hours', 'The company has no computer hours left, and putting it live needs them as well. Once there are hours again, open it again.'),
		(2, E'PREVIEW_BUILD_NO_MACHINE\nNo coding machine could be had for the build within ten minutes.', 'no_machine', null),
		(3, E'PREVIEW_BUILD_FAILED\nThe built preview could not be uploaded to the edge router. [code=PREVIEW_EDGE_UPLOAD_FAILED]', 'our_upload', 'Our own server could not take it, and putting it live goes the same way. That is not the work''s fault. Open it again in a while.'),
		(4, E'PREVIEW_BUILD_FAILED\nThe build output in "dist" could not be scanned (exit 2). [code=PREVIEW_SCAN_EXIT_2]', 'our_upload', null),
		(5, E'PREVIEW_BUILD_FAILED\nThe build output in "dist" could not be read for upload (exit 1). [code=PREVIEW_BLOB_STREAM_EXIT_1]', 'our_upload', null),
		(6, E'PREVIEW_BUILD_FAILED\nThe built preview could not be registered: SITE_TAKEN_DOWN', 'unknown', null)) as said(place, error, kind, says) order by place loop
		-- WHY: of a built site that cannot be registered the platform hands back only what the work is to blame for.
		perform pg_temp.po_builds(array[v_hand_in.change_id], v_said.error, v_said.kind <> 'unknown');
		perform pg_temp.po_is('5: nor what stopped it before it was there to be opened: ' || v_said.error, pg_temp.po_card() || ' ' || (pg_temp.tr_hand_in('shop')).state, jsonb_build_object('kind', v_said.kind)::text || ' waiting');
		if v_said.says is not null then perform pg_temp.po_is('5: and a yes waits for that too: ' || v_said.kind, pg_temp.po_yes(), pg_temp.po_no(v_said.says)); end if;
	end loop;
	perform pg_temp.base_assert(public.qorpera_thread_waits_for((pg_temp.tr_thread()).id) like 'Waits for a yes: "Work 2" since % UTC. Nobody has been able to open "Work 2" yet, and nobody can say yes to it until then.', '4: what it waits for says so: ' || public.qorpera_thread_waits_for((pg_temp.tr_thread()).id));
	perform pg_temp.po_is('4: its thread is not told that it should mend it', pg_temp.po_reads(v_last), 'nothing');
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.po_is('5: opened again it is made again', pg_temp.po_card(), 'opens');
	perform pg_temp.po_ends(v_preview, 'ready');
	perform pg_temp.po_is('5: and once it opens the yes counts', pg_temp.po_card() || ' ' || pg_temp.po_yes(), 'opens ok');
end $$;
rollback to savepoint po_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.po_waits('2'); v_preview uuid;
begin
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.po_ends(v_preview, 'failed', 'APP_HOST_NOT_AVAILABLE');
	perform pg_temp.po_is('6: a no is possible all the time', pg_temp.cis_member_error(pg_temp.cis_dana(), format('select public.qorpera_refuse_hand_in(%L, %L)', v_hand_in.id, pg_temp.tr_shown(v_hand_in))), 'ok');
end $$;
rollback to savepoint po_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.po_waits('2'); v_preview uuid; v_session uuid := extensions.gen_random_uuid(); v_change uuid := extensions.gen_random_uuid();
begin
	set local session_replication_role = replica;
	insert into public.qorpera_surface_sessions select (jsonb_populate_record(session, jsonb_build_object('id', v_session, 'thread_id', null, 'worker_id', null, 'verification_request_id', null))).* from public.qorpera_surface_sessions as session where session.id = v_hand_in.session_id;
	insert into public.qorpera_surface_changes select (jsonb_populate_record(change, jsonb_build_object('id', v_change, 'session_id', v_session, 'head_sha', repeat('9', 40)))).* from public.qorpera_surface_changes as change where change.id = v_hand_in.change_id;
	set local session_replication_role = origin;
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id, v_change]);
	perform pg_temp.po_ends(v_preview, 'failed', pg_temp.po_starts_not());
	perform pg_temp.po_is('7: a preview with the work of two in it says nothing about one of them', pg_temp.po_card() || ' ' || (pg_temp.tr_hand_in('shop')).state, 'opens waiting');
	v_preview := pg_temp.po_opens(array[v_change]);
	perform pg_temp.po_ends(v_preview, 'failed', pg_temp.po_starts_not());
	perform pg_temp.base_assert((select preview.does_not_open is null from public.qorpera_surface_previews as preview where preview.id = v_preview) and not exists (select 1 from public.qorpera_surface_session_messages as message where message.session_id = v_session), '7: and of work that is no thread''s nothing is said');
	perform pg_temp.base_assert(public.qorpera_surface_approval_block((select session from public.qorpera_surface_sessions as session where session.id = v_session), v_change) is distinct from 'cannot_open', '7: a yes to that is as ever');

	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.po_ends(v_preview, 'ready');
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id], repeat('7', 40));
	perform pg_temp.po_ends(v_preview, 'failed', 'APP_HOST_NOT_AVAILABLE');
	perform pg_temp.po_is('8: what somebody could open once may be said yes to', pg_temp.po_card() || ' ' || pg_temp.po_yes(), 'opens ok');
end $$;
rollback to savepoint po_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.po_waits('2'); v_old uuid; v_preview uuid; v_last bigint;
begin
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.po_ends(v_preview, 'failed', 'APP_HOST_NOT_AVAILABLE');
	v_last := pg_temp.tr_last();
	v_preview := pg_temp.po_builds(array[v_hand_in.change_id], E'PREVIEW_BUILD_FAILED\nThe built preview could not be registered: SITE_CONTAINS_CREDENTIAL_INPUTS');
	perform pg_temp.po_is('9: what is not built, or whose files are refused, goes back the way it does today', (pg_temp.tr_hand_in('shop')).state || ' ' || pg_temp.po_card() || ' ' || (select coalesce(preview.does_not_open, 'unmarked') from public.qorpera_surface_previews as preview where preview.id = v_preview), 'sent_back opens unmarked');
	perform pg_temp.base_assert(pg_temp.po_reads(v_last) like '"Work 2" comes back: Its preview could not be built, so nobody can see it. What the build said:%SITE_CONTAINS_CREDENTIAL_INPUTS', '9: with its own words: ' || pg_temp.po_reads(v_last));
	v_hand_in := pg_temp.po_waits('2');
	v_old := pg_temp.po_opens(array[v_hand_in.change_id]);
	v_hand_in := pg_temp.po_waits('3');
	perform pg_temp.po_ends(v_old, 'failed', pg_temp.po_starts_not());
	perform pg_temp.po_is('10: the preview of a version that is no more says nothing about the next', pg_temp.po_card() || ' ' || (pg_temp.tr_hand_in('shop')).state, 'opens waiting');
end $$;
rollback to savepoint po_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.po_waits('2'); v_preview uuid;
begin
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.po_ends(v_preview, 'failed', 'APP_HOST_NOT_AVAILABLE');
	v_hand_in := pg_temp.po_waits('3');
	perform pg_temp.po_is('12: what could not be opened of the version before is not said of this one', pg_temp.po_card(), 'opens');
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.po_ends(v_preview, 'ready');
	v_hand_in := pg_temp.po_waits('4');
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.po_ends(v_preview, 'failed', 'APP_HOST_NOT_AVAILABLE');
	perform pg_temp.po_is('12: nor does it help that somebody could open that one', pg_temp.po_card() || ' ' || (pg_temp.po_yes() like '55000 Nobody can say yes%'), '{"kind": "our_server"} true');
end $$;
rollback to savepoint po_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.po_waits('2'); v_preview uuid; v_last bigint;
begin
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.po_is('13: a yes while it is still being made counts as ever', pg_temp.po_yes(), 'ok'); perform pg_temp.tr_committed();
	v_last := pg_temp.tr_last();
	perform pg_temp.po_ends(v_preview, 'failed', pg_temp.po_starts_not());
	perform pg_temp.po_is('13: and what is on its way in does not come back for its preview', (pg_temp.tr_hand_in('shop')).state || ' ' || pg_temp.po_reads(v_last) || ' ' || coalesce((pg_temp.tr_hand_in('shop')).does_not_start, 'unnoted'), 'landing nothing unnoted');
end $$;
rollback to savepoint po_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.po_waits('2'); v_preview uuid;
begin
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_preview(p_preview_id => %L, p_status => ''conflicted'', p_conflict_report => ''{"paths":["a.ts"]}'')', v_preview));
	set local session_replication_role = replica;
	update public.qorpera_surface_reconciliations set status = 'failed', error_detail = 'No.';
	set local session_replication_role = origin;
	update public.qorpera_surface_previews set status = 'building' where id = v_preview;
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_preview(p_preview_id => %L, p_status => ''conflicted'', p_conflict_report => ''{"paths":["a.ts"]}'')', v_preview));
	perform pg_temp.po_is('14: work that does not go together with main is no matter of opening it', (select preview.status || ' ' || coalesce(preview.does_not_open, 'unmarked') from public.qorpera_surface_previews as preview where preview.id = v_preview) || ' ' || pg_temp.po_card(), 'failed unmarked opens');
end $$;
rollback to savepoint po_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins; v_preview uuid; v_head text; v_last bigint;
begin
	foreach v_head in array array['2', '3'] loop
		v_hand_in := pg_temp.po_waits(v_head);
		perform pg_temp.po_ends(pg_temp.po_opens(array[v_hand_in.change_id]), 'failed', pg_temp.po_starts_not());
	end loop;
	v_hand_in := pg_temp.po_waits('4');
	perform pg_temp.po_ends(pg_temp.po_opens(array[v_hand_in.change_id]), 'ready');
	foreach v_head in array array['5', '6'] loop
		v_hand_in := pg_temp.po_waits(v_head);
		perform pg_temp.po_ends(pg_temp.po_opens(array[v_hand_in.change_id]), 'failed', pg_temp.po_starts_not());
		perform pg_temp.po_is('15: one that opens in between begins the count anew: ' || v_head, (pg_temp.tr_thread()).state, 'at_work');
	end loop;
	v_hand_in := pg_temp.po_waits('7');
	perform pg_temp.po_ends(pg_temp.po_opens(array[v_hand_in.change_id]), 'failed', pg_temp.po_starts_not());
	perform pg_temp.po_is('15: after three in a row the thread stands, and says why', (pg_temp.tr_hand_in('shop')).state || ' ' || (pg_temp.tr_thread()).state || ' ' || (pg_temp.tr_thread()).why,
		'sent_back back Three versions in a row of "Work 7" were built and do not start. The last time: Nothing answered on the app''s address within the time.');
	perform pg_temp.po_is('15: with a code for the page', pg_temp.tr_dana(format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id)) #>> '{thread,whyCode}', 'back_not_starting');
	perform pg_temp.tr_pass(); update public.qorpera_threads set rests_until = null where rests_until is not null; perform pg_temp.tr_pass();
	perform pg_temp.po_is('15: nothing begins by itself', coalesce((pg_temp.tr_thread()).due, 'nothing'), 'nothing');
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Leave the sign-in out for now.'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
	perform pg_temp.tr_pass();
	perform pg_temp.po_is('15: until its member has spoken', (pg_temp.tr_thread()).due || ' ' || (pg_temp.tr_thread()).state || ' ' || coalesce((pg_temp.tr_thread()).why, 'no reason'), 'words at_work no reason');
	perform pg_temp.po_is('15: and what that round makes can be handed in', (pg_temp.po_waits('8')).state, 'waiting');
	perform public.qorpera_thread_goes_back((pg_temp.tr_thread()).id, 'Three rounds moved nothing.', false, clock_timestamp());
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Why?'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
	perform pg_temp.po_is('15: for any other reason a word alone does not start it again', (pg_temp.tr_thread()).state, 'back');
end $$;
rollback to savepoint po_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.po_waits('2'); v_session uuid := extensions.gen_random_uuid(); v_change uuid := extensions.gen_random_uuid();
begin
	set local session_replication_role = replica;
	insert into public.qorpera_surface_sessions select (jsonb_populate_record(session, jsonb_build_object('id', v_session, 'thread_id', null, 'worker_id', null, 'verification_request_id', null))).* from public.qorpera_surface_sessions as session where session.id = v_hand_in.session_id;
	insert into public.qorpera_surface_changes select (jsonb_populate_record(change, jsonb_build_object('id', v_change, 'session_id', v_session, 'head_sha', repeat('9', 40)))).* from public.qorpera_surface_changes as change where change.id = v_hand_in.change_id;
	set local session_replication_role = origin;
	perform pg_temp.po_ends(pg_temp.po_opens(array[v_hand_in.change_id]), 'failed', 'APP_HOST_NOT_AVAILABLE');
	perform pg_temp.po_is('16: nor is it put in together with other work', pg_temp.cis_member_error(pg_temp.cis_dana(), format('select public.qorpera_combine_surface_tracks(%L, %L, true)', v_hand_in.surface_id, array[v_hand_in.session_id, v_session])), pg_temp.po_no('Our own server could not start it. That is not the work''s fault. Open it again in a while.'));
	perform pg_temp.po_is('16: the page reads the same reason', (select public.qorpera_surface_session_json(session) ->> 'approvalBlock' from public.qorpera_surface_sessions as session where session.id = v_hand_in.session_id), 'cannot_open');
end $$;
rollback to savepoint po_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.po_waits('2', p_tried => false);
begin
	perform pg_temp.po_ends(pg_temp.po_opens(array[v_hand_in.change_id]), 'failed', 'APP_HOST_NOT_AVAILABLE');
	perform pg_temp.tr_tries(v_hand_in.session_id, 'failed', 'The button does nothing.'); perform pg_temp.tr_committed();
	perform pg_temp.po_is('17: what went back for another reason says only that', (pg_temp.tr_hand_in('shop')).state || ' ' || pg_temp.po_card(), 'sent_back opens');
end $$;
rollback to savepoint po_ready;

do $$
declare v_role text; v_call text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		foreach v_call in array array['qorpera_surface_preview_does_not_open(text)', 'qorpera_surface_preview_shows_now(public.qorpera_surface_previews)', 'qorpera_thread_cannot_open(public.qorpera_thread_hand_ins)', 'qorpera_thread_cannot_open_says(uuid)', 'qorpera_thread_preview_marked()', 'qorpera_thread_preview_told()'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.' || v_call, 'execute'), '11: ' || v_role || ' may call ' || v_call); end loop;
	end loop;
end $$;
rollback;
