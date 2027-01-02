-- @fixture 1507_company_as_sessions.test.sql until "savepoint the_checks;"

create function pg_temp.sp(p_session uuid, p_user integer default 1) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.cs_user(p_user), 'role', 'authenticated')::text, true);
	set local role authenticated;
	v := public.qorpera_read_session_page(p_session);
	reset role;
	perform set_config('request.jwt.claims', '', true);
	return v;
exception when others then
	reset role;
	return jsonb_build_object('refused', sqlstate);
end $$;

do $$
declare v_role text;
begin
	foreach v_role in array array['anon', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.qorpera_read_session_page(uuid)', 'execute'), v_role || ' reads no session page'); end loop;
	perform pg_temp.base_assert(has_function_privilege('authenticated', 'public.qorpera_read_session_page(uuid)', 'execute'), 'a member does');
	perform pg_temp.cs_is(pg_temp.sp(extensions.gen_random_uuid()), '{"refused":"P0002"}', 'an unknown session is refused');
end $$;

do $$
declare v_shop uuid := pg_temp.cs_surface('shop', 'live_build', 'code_repo'); v_site uuid := pg_temp.cs_site('wheelhouse', true, now() - interval '9 days');
	v_entry uuid; v_mine uuid; v_build uuid; v_stranger uuid; v_first uuid; v_second uuid; v_gone uuid; v_worker uuid := extensions.gen_random_uuid();
	v_one constant text := repeat('1', 40); v_two constant text := repeat('2', 40); v jsonb;
begin
	update public.qorpera_surfaces set repository_key = 'surfaces/shop', site_id = v_site, auto_publish = true where id = v_shop;
	v_build := pg_temp.cs_session(v_shop, 'The shop', 'running', jsonb_build_object('lease_expires_at', clock_timestamp() + interval '5 minutes',
		'current_activity', 'Draws the parts', 'worker_id', v_worker));
	v := pg_temp.sp(v_build);
	perform pg_temp.cs_has(v, jsonb_build_object('schema', 'qorpera.session-page/v1', 'sessionId', v_build, 'surfaceSlug', 'shop', 'askedBy', null,
		'made', '[]'::jsonb, 'tried', null, 'sentence', null, 'goesLive', 'after_yes', 'seen', true, 'ownHost', false), 'work the company began itself');
	perform pg_temp.cs_has(v -> 'work', '{"alive":false,"waits":{"for":"start"}}', 'sent off, not at work yet');
	perform pg_temp.cs_job(v_build, '{}');
	perform pg_temp.cs_has(pg_temp.sp(v_build) -> 'work', '{"alive":true,"doing":"Draws the parts"}', 'then it is at work, in its own words');
	perform pg_temp.cs_is(pg_temp.sp(v_build, 9), '{"refused":"P0002"}', 'nobody outside the company reads it');

	v_mine := pg_temp.cs_session(v_shop, 'Opening hours', 'queued', jsonb_build_object('origin_kind', 'member', 'created_by_user_id', pg_temp.cs_user(1)));
	v := pg_temp.sp(v_mine);
	perform pg_temp.cs_is(v -> 'askedBy', to_jsonb(pg_temp.cs_user(1)), 'a member asked for this one');
	perform pg_temp.cs_has(v -> 'work', '{"alive":false,"waits":{"for":"start"}}', 'and it waits to start');

	v_first := pg_temp.cs_change(v_build, 1, 'Parts with prices', 'merged', now() - interval '2 hours');
	v_second := pg_temp.cs_change(v_build, 2, 'A cart', 'staged');
	v_gone := pg_temp.cs_change(v_build, 3, 'A wheel that spins', 'discarded');
	update public.qorpera_surface_changes set head_sha = v_one, approved_by_user_id = pg_temp.cs_user(1) where id = v_first;
	update public.qorpera_surface_changes set head_sha = v_two where id = v_second;
	set local session_replication_role = replica;
	insert into public.qorpera_coding_session_turns select (jsonb_populate_record(null::public.qorpera_coding_session_turns, jsonb_build_object(
		'worker_id', v_worker, 'sequence', 1, 'input_from', 'dispatch', 'created_at', now(), 'submitted_at', now(),
		'submission_receipt_id', extensions.gen_random_uuid(), 'narrow', false, 'submission', jsonb_build_object('kind', 'finish', 'headSha', v_two,
			'notice', 'Nine parts fit in one cart.')))).*;
	set local session_replication_role = origin;
	v := pg_temp.sp(v_build) -> 'made';
	perform pg_temp.cs_is(to_jsonb(jsonb_array_length(v)), '2', 'what was thrown away is not what it made');
	perform pg_temp.cs_has(v -> 0, jsonb_build_object('changeId', v_second, 'says', 'Nine parts fit in one cart.', 'status', 'staged', 'liveAt', null,
		'yes', false, 'yesBy', null), 'the newest first, in plain words');
	perform pg_temp.cs_has(v -> 1, jsonb_build_object('changeId', v_first, 'yes', true, 'yesBy', pg_temp.cs_user(1)), 'the older one has its yes');
	perform pg_temp.base_assert((v #>> '{1,liveAt}')::timestamptz = now() - interval '2 hours', 'and says since when it is live: ' || v::text);

	v_stranger := pg_temp.cs_session(v_shop, 'A stranger tries it', 'running', jsonb_build_object('lease_expires_at', clock_timestamp() + interval '5 minutes',
		'is_internal', true, 'tries_session_id', v_build));
	perform pg_temp.cs_is(pg_temp.sp(v_stranger) -> 'sessionId', to_jsonb(v_build), 'a stranger''s try leads to what it tries');
	perform pg_temp.cs_is(pg_temp.sp(v_build) -> 'tried', 'null', 'a try that has not ended says nothing yet');
	v_entry := public.qorpera_to_prove_add(pg_temp.cs_company(), 'list', 'A stranger can fill a cart', 'Two parts lie in it', 'The parts go');
	set local session_replication_role = replica;
	update public.qorpera_surface_sessions set to_prove_id = v_entry where id = v_build;
	set local session_replication_role = origin;
	perform pg_temp.cs_is(pg_temp.sp(v_build) -> 'sentence', '{"says":"A stranger can fill a cart","ended":null,"note":null,"at":null,"current":false}', 'what it set out to show is not shown yet');
	set local session_replication_role = replica;
	update public.qorpera_surface_sessions set state = 'discarded', closed_at = now(), origin_ref = jsonb_build_object('triesCommit', v_two),
		checks_summary = '{"status":"failed","summary":"The cart stayed empty.\nFor the drawer: A stranger can empty it"}' where id = v_stranger;
	set local session_replication_role = origin;
	perform pg_temp.cs_has(pg_temp.sp(v_build) -> 'tried', '{"passed":false,"saw":"The cart stayed empty.","current":true}', 'then it says what the stranger saw');
	set local session_replication_role = replica;
	update public.qorpera_surface_sessions set origin_ref = jsonb_build_object('triesCommit', repeat('9', 40)) where id = v_stranger;
	set local session_replication_role = origin;
	perform pg_temp.cs_has(pg_temp.sp(v_build) -> 'tried', '{"current":false}', 'and whether that was this version');

	update public.qorpera_to_prove set place = 'ended', ended_as = 'proven', ended_note = public.qorpera_to_prove_untried('Two parts lay in it.'), ended_at = now(),
		ended_by_session_id = v_build where id = v_entry;
	perform pg_temp.cs_has(pg_temp.sp(v_build) -> 'sentence', '{"ended":"proven","note":"Two parts lay in it.","current":false}', 'shown, but in another version than the one that is there');
	update public.qorpera_to_prove set ended_as = 'false', ended_note = 'Nobody buys two parts at once.', ended_by_session_id = null, ended_at = clock_timestamp() where id = v_entry;
	perform pg_temp.cs_has(pg_temp.sp(v_build) -> 'sentence', '{"ended":"false","note":"Nobody buys two parts at once.","current":true}', 'what it found false is an answer too');
	update public.qorpera_to_prove set ended_at = now() - interval '9 days' where id = v_entry;
	perform pg_temp.cs_is(pg_temp.sp(v_build) -> 'sentence', 'null', 'an answer from before this session is not its own');

	update public.qorpera_surfaces set auto_publish = false where id = v_shop;
	perform pg_temp.cs_is(pg_temp.sp(v_build) -> 'goesLive', '"after_publish"', 'a yes alone does not publish here');
	update public.qorpera_surfaces set site_id = null where id = v_shop;
	perform pg_temp.cs_has(pg_temp.sp(v_build), '{"goesLive":"after_publish","seen":false}', 'a page that has no address yet goes live all the same, once somebody publishes it');
	update public.qorpera_surfaces set auto_publish = true, applies_directly = true where id = v_shop;
	set local session_replication_role = replica;
	update public.qorpera_surface_sessions set applies_directly = true where id = v_build;
	set local session_replication_role = origin;
	perform pg_temp.cs_is(pg_temp.sp(v_build) -> 'goesLive', '"by_itself"', 'what applies directly goes live by itself');
	update public.qorpera_surfaces set publish_target = 'github_pr', external_host_url = 'https://shop.example', auto_publish = false where id = v_shop;
	perform pg_temp.cs_has(pg_temp.sp(v_build), '{"goesLive":"after_publish","ownHost":true}', 'but never on a host of the company''s own');
	update public.qorpera_surfaces set archetype = 'studio' where id = v_shop;
	perform pg_temp.cs_is(pg_temp.sp(v_build) -> 'goesLive', 'null', 'and what is no page goes nowhere');
end $$;

rollback;
