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
create function pg_temp.po_yes() returns text language plpgsql as $$
declare v_hand_in constant public.qorpera_thread_hand_ins := pg_temp.tr_hand_in('shop'); v text;
begin
	v := pg_temp.cis_member_error(pg_temp.cis_dana(), format('select public.qorpera_approve_surface_change(%L)', v_hand_in.change_id));
	if v <> 'ok' then return v || ' | ' || pg_temp.cis_member_error(pg_temp.cis_dana(), format('select public.qorpera_approve_session_all(%L)', v_hand_in.session_id)); end if;
	return v;
end $$;
create function pg_temp.po_refused() returns text language sql immutable as $$
	select '55000 Nobody has been able to open this yet, so nobody can say yes to it. Open it again to try. | 55000 Nobody has been able to open this yet, so nobody can say yes to it. Open it again to try.'
$$;
create function pg_temp.po_reads(p_after bigint) returns text language sql as $$
	select coalesce(string_agg(entry.says, ' // ' order by entry.seq), 'nothing') from public.qorpera_thread_entries as entry where entry.thread_id = (pg_temp.tr_thread()).id and entry.seq > p_after
$$;
create function pg_temp.po_is(p_says text, p_is text, p_should text) returns void language sql as $$ select pg_temp.base_assert(p_is is not distinct from p_should, p_says || ': ' || coalesce(p_is, 'nothing') || ' instead of ' || coalesce(p_should, 'nothing')) $$;
savepoint po_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.po_waits('2'); v_preview uuid; v_last bigint;
begin
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.po_is('1: while it is made nothing is said of it', pg_temp.po_card(), 'opens');
	v_last := pg_temp.tr_last();
	perform pg_temp.po_ends(v_preview, 'failed', pg_temp.po_starts_not());
	perform pg_temp.po_is('1: what does not start comes back', (pg_temp.tr_hand_in('shop')).state, 'sent_back');
	perform pg_temp.po_is('1: the card then speaks of that and no longer of the preview', pg_temp.po_card(), 'opens');
	perform pg_temp.po_is('1: and its thread reads why', pg_temp.po_reads(v_last), '"Work 2" comes back: Its preview was built and does not open, so nobody can see it. Nothing answered on the app''s address within the time. Mend it and hand it in again.');
	update public.qorpera_threads set rests_until = null where rests_until is not null;
	perform pg_temp.tr_pass();
	perform pg_temp.po_is('1: and is woken for it', (pg_temp.tr_thread()).due, 'sent_back');

	v_hand_in := pg_temp.po_waits('2');
	perform pg_temp.po_is('2: the same version again is made and opened again', pg_temp.po_card() || ' ' || (select string_agg(preview.status, ' ') from public.qorpera_surface_previews as preview where preview.id = v_preview), 'opens composing');
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	v_last := pg_temp.tr_last();
	perform pg_temp.po_ends(v_preview, 'failed', pg_temp.po_starts_not());
	perform pg_temp.po_is('2: but does not come back for the same thing a second time', (pg_temp.tr_hand_in('shop')).state || ' ' || pg_temp.po_reads(v_last), 'waiting nothing');
	perform pg_temp.po_is('2: the card says so, and what was seen', pg_temp.po_card(), '{"saw": "Nothing answered on the app''s address within the time.", "kind": "does_not_start"}');
	perform pg_temp.po_is('2: and nobody says yes to what nobody has seen', pg_temp.po_yes(), pg_temp.po_refused());
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting', '2: so it still waits');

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
		(1, E'APP_HOST_NOT_AVAILABLE\nThe server for previews could not start the app.', '{"kind": "our_server"}'),
		(2, 'APP_SECRETS_BROKER_UNAVAILABLE', '{"kind": "our_server"}'), (3, 'COMPANY_DATA_DIRECT_LOGIN_MISSING', '{"kind": "our_server"}'), (4, 'APP_IMAGE_DIGEST_MISSING', '{"kind": "our_server"}'), (5, 'APP_IMAGE_REF_INVALID', '{"kind": "our_server"}'),
		(6, 'APP_HOST_DEPLOY_FAILED_422', '{"kind": "unknown"}'), (7, E'APP_HOST_DEPLOY_FAILED_409 APP_START_FAILED\nNo.', '{"kind": "unknown"}'), (8, 'npm ERR! missing script: build', '{"kind": "unknown"}'), (9, null, '{"kind": "unknown"}')) as said(place, error, card) order by place loop
		v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
		perform pg_temp.po_is('4: what is not the work''s own fault stays, and the card says whose it is: ' || coalesce(v_said.error, 'no word'), pg_temp.po_card(), 'opens');
		perform pg_temp.po_ends(v_preview, 'failed', v_said.error);
		perform pg_temp.po_is('4: ' || coalesce(v_said.error, 'no word'), pg_temp.po_card() || ' ' || (pg_temp.tr_hand_in('shop')).state, v_said.card || ' waiting');
	end loop;
	perform pg_temp.po_is('4: its thread is not told that it should mend it', pg_temp.po_reads(v_last), 'nothing');
	perform pg_temp.po_is('5: nobody says yes meanwhile', pg_temp.po_yes(), pg_temp.po_refused());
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
	perform pg_temp.base_assert(pg_temp.cis_member_error(pg_temp.cis_dana(), format('select public.qorpera_approve_surface_change(%L)', v_change)) not like '%able to open%', '7: a yes to that is as ever');

	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.po_ends(v_preview, 'ready');
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id], repeat('7', 40));
	perform pg_temp.po_ends(v_preview, 'failed', 'APP_HOST_NOT_AVAILABLE');
	perform pg_temp.po_is('8: what somebody could open once may be said yes to', pg_temp.po_card() || ' ' || pg_temp.po_yes(), 'opens ok');
end $$;
rollback to savepoint po_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.po_waits('2'); v_old uuid; v_preview uuid;
begin
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.po_ends(v_preview, 'failed', 'APP_HOST_NOT_AVAILABLE');
	v_preview := pg_temp.po_opens(array[v_hand_in.change_id]);
	perform pg_temp.po_ends(v_preview, 'failed', E'PREVIEW_BUILD_FAILED\nNo such file.');
	perform pg_temp.base_assert((select preview.does_not_open is null from public.qorpera_surface_previews as preview where preview.id = v_preview), '9: what is not built goes back the way it does today');
	perform pg_temp.po_is('9: nor does the card keep what it said before', pg_temp.po_card(), 'opens');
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
	perform pg_temp.po_is('12: nor does it help that somebody could open that one', pg_temp.po_card() || ' ' || (pg_temp.po_yes() = pg_temp.po_refused()), '{"kind": "our_server"} true');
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
declare v_role text; v_call text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		foreach v_call in array array['qorpera_surface_preview_does_not_open(text)', 'qorpera_surface_preview_shows_now(public.qorpera_surface_previews)', 'qorpera_thread_cannot_open(public.qorpera_thread_hand_ins)', 'qorpera_thread_preview_failed(public.qorpera_surface_previews)', 'qorpera_thread_yes_needs_a_look(uuid)'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.' || v_call, 'execute'), '11: ' || v_role || ' may call ' || v_call); end loop;
	end loop;
end $$;
rollback;
