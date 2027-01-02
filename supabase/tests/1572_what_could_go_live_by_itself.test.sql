-- @fixture 1555_a_preview_that_does_not_open.test.sql until "savepoint po_ready;"
create function pg_temp.bi_site() returns uuid language sql as $$ select site_id from public.qorpera_surfaces where profile_id = pg_temp.clp_company() and slug = 'shop' $$;
create function pg_temp.bi_verdict() returns public.qorpera_by_itself_verdicts language sql as $$
	select verdict.* from public.qorpera_by_itself_verdicts as verdict where verdict.hand_in_id = (pg_temp.tr_hand_in('shop')).id order by verdict.created_at desc, verdict.id limit 1
$$;
create function pg_temp.bi_opens() returns void language sql as $$ select pg_temp.po_ends(pg_temp.po_opens(array[(pg_temp.tr_hand_in('shop')).change_id]), 'ready') $$;
create function pg_temp.bi_waits(p_head text, p_says text default 'One can book a time.') returns public.qorpera_by_itself_verdicts language plpgsql as $$
begin
	perform pg_temp.po_waits(p_head, p_says); perform pg_temp.bi_opens(); perform pg_temp.tr_committed();
	return pg_temp.bi_verdict();
end $$;
create function pg_temp.bi_asks(p_part text) returns jsonb language sql as $$ select pg_temp.cis_service(format('select public.qorpera_by_itself_to_ask(%L)', p_part)) -> 'asks' $$;
create function pg_temp.bi_says(p_part text, p_why text[] default '{}', p_verdict public.qorpera_by_itself_verdicts default pg_temp.bi_verdict()) returns text language sql as $$
	select pg_temp.cis_service(format('select public.qorpera_by_itself_says(%L, %L, %L, %L)', p_verdict.id, p_part, p_verdict.head_sha,
		jsonb_build_object('says', case when p_why = '{}' then 'nothing_found' else 'waits' end, 'why', to_jsonb(p_why), 'by', 'test', 'saw', 'I saw it.'))) ->> 'taken'
$$;
create function pg_temp.bi_judged(p_why text[] default '{}') returns public.qorpera_by_itself_verdicts language plpgsql as $$
begin
	perform pg_temp.bi_says('facts'), pg_temp.bi_says('reader', p_why), pg_temp.bi_says('trial');
	return pg_temp.bi_verdict();
end $$;
create function pg_temp.bi_reading() returns text language sql as $$ select reading from public.qorpera_by_itself_compared(pg_temp.clp_company()) where head_sha = (pg_temp.bi_verdict()).head_sha $$;
create function pg_temp.bi_list(p_list text[]) returns text language sql as $$ select coalesce(nullif(array_to_string(p_list, ' '), ''), 'nothing') $$;
-- WHY: a company whose clock says noon wherever and whenever this test runs.
create function pg_temp.bi_noon() returns void language sql as $$
	update public.qorpera_profiles set time_zone = (select name from pg_timezone_names where extract(hour from clock_timestamp() at time zone name) = 12 and public.qorpera_runtime_time_zone_name_valid(name) order by name limit 1) where id = pg_temp.clp_company()
$$;
create function pg_temp.bi_set(p_user uuid, p_on boolean, p_thing boolean default false) returns text language sql as $$
	select pg_temp.cis_member_error(p_user, format('select public.qorpera_set_by_itself(%L, %L, %s)', pg_temp.clp_company(), p_on, case when p_thing then quote_literal(pg_temp.cis('shop')) else 'null' end))
$$;

do $$
begin
	perform pg_temp.tr_yes(pg_temp.po_waits('2', 'One sees what is open today.'));
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.tr_dana(format('select public.qorpera_publish_surface(%L)', pg_temp.cis('shop'))); perform pg_temp.tr_published('a');
	set local session_replication_role = replica;
	insert into public.qorpera_company_sites(id, profile_id, environment_id, slug, title, source_path, kind, code_owner, code_name, deployment_kind)
	select coalesce(pg_temp.bi_site(), '15720000-0000-4000-8000-000000000001'), pg_temp.clp_company(), pg_temp.cwf_environment(), 'bike-shop', 'Bikes', 'code/example/shop', 'files', 'example', 'shop', 'static' on conflict (id) do nothing;
	update public.qorpera_surfaces set site_id = coalesce(site_id, '15720000-0000-4000-8000-000000000001') where id = pg_temp.cis('shop')::uuid;
	insert into public.qorpera_company_site_deployments(id, site_id, profile_id, version_number, kind, state, manifest_sha256, live_at) values ('15720000-0000-4000-8000-000000000002', pg_temp.bi_site(), pg_temp.clp_company(), 901, 'static', 'live', repeat('a', 64), clock_timestamp());
	update public.qorpera_company_sites set live_deployment_id = '15720000-0000-4000-8000-000000000002' where id = pg_temp.bi_site();
	update public.qorpera_profile_members set role = 'owner' where profile_id = pg_temp.clp_company() and user_id = pg_temp.cis_dana();
	set local session_replication_role = origin;
	perform pg_temp.bi_noon();
end $$;
savepoint bi_unnamed;

do $$
begin
	perform pg_temp.bi_waits('3');
	perform pg_temp.po_is('1: of a company we have not named nothing is noted', (select count(*)::text from public.qorpera_by_itself_verdicts), '0');
	perform pg_temp.po_is('1: nor can it be switched on there', pg_temp.bi_set(pg_temp.cis_dana(), true), '55000 This is not offered to the company');
end $$;
rollback to savepoint bi_unnamed;

select public.qorpera_name_by_itself_company(pg_temp.clp_company(), 'Somebody of Qorpera');
savepoint bi_ready;

do $$
declare v public.qorpera_by_itself_verdicts; v_last bigint; v_asks jsonb; v_part text;
begin
	v := pg_temp.bi_waits('3'); v_last := pg_temp.tr_last();
	perform pg_temp.po_is('2: what waits for a yes is noted, with its commit, and as only watched', v.head_sha || ' ' || v.title || ' ' || v.real || ' ' || coalesce(v.goes::text, 'open'), repeat('3', 40) || ' Work 3 false open');
	v_asks := pg_temp.bi_asks('facts');
	perform pg_temp.base_assert(jsonb_array_length(v_asks) = 1 and v_asks #>> '{0,headSha}' = repeat('3', 40) and v_asks #>> '{0,verdictId}' = v.id::text and not v_asks -> 0 ?| array['claims', 'shownWhen', 'title', 'summary'], '2: the judge of the facts is given the commit and no word of its maker: ' || v_asks::text);
	perform pg_temp.po_is('2: it is asked once, and not again while it looks', jsonb_array_length(pg_temp.bi_asks('facts'))::text, '0');
	v_asks := pg_temp.bi_asks('reader');
	perform pg_temp.base_assert(v_asks #>> '{0,claims}' = 'One can book a time.' and not v_asks -> 0 ?| array['title', 'summary'], '2: the reader hears what is claimed, to hold it against the code: ' || v_asks::text);
	perform pg_temp.po_is('3: an answer about another commit is not taken', pg_temp.cis_service(format('select public.qorpera_by_itself_says(%L, ''facts'', %L, ''{"says":"nothing_found","why":[],"by":"test"}'')', v.id, repeat('2', 40))) ->> 'taken', 'false');
	foreach v_part in array array['{"says":"goes","why":[],"by":"test"}', '{"says":"waits","why":[],"by":"test"}', '{"says":"nothing_found","why":["a_price"],"by":"test"}', '{"says":"waits","why":["A price!"],"by":"test"}', '{"says":"nothing_found","why":[]}', 'null'] loop
		perform pg_temp.po_is('3: nor one that says nothing clear: ' || v_part, left(pg_temp.cis_service_error(format('select public.qorpera_by_itself_says(%L, ''facts'', %L, %L)', v.id, v.head_sha, v_part)), 5), '22023'); end loop;
	perform pg_temp.po_is('3: each part speaks once', pg_temp.bi_says('facts') || ' ' || pg_temp.bi_says('facts', array['a_price']), 'true false');
	perform pg_temp.po_is('3: and before all have spoken nothing is decided', coalesce((pg_temp.bi_verdict()).goes::text, 'open') || ' ' || pg_temp.bi_says('reader') || ' ' || coalesce((pg_temp.bi_verdict()).goes::text, 'open'), 'open true open');
	perform pg_temp.bi_says('trial'); v := pg_temp.bi_verdict();
	perform pg_temp.po_is('4: nobody has found anything: it would have gone', v.goes || ', against it ' || pg_temp.bi_list(v.known), 'true, against it nothing');
	perform pg_temp.po_is('4: what holds it is not the work', pg_temp.bi_list(v.held), 'only_watching company_off thing_off network_open');
	perform pg_temp.po_is('5: it did not go, and waits for a person as it did', (pg_temp.tr_hand_in('shop')).state || ' ' || (select status from public.qorpera_surface_changes where id = v.change_id) || ' ' || pg_temp.po_reads(v_last), 'waiting staged nothing');
	perform pg_temp.base_assert(pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id))::text !~* 'by.?itself|verdict' and pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_by_itself(%L)', pg_temp.clp_company()))::text !~* 'verdict|goes|Work 3',
		'5: and who is to answer is not told what it would have done');
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop')); v := pg_temp.bi_verdict();
	perform pg_temp.po_is('6: the person''s yes stands beside it', v.answer || ' ' || (v.answered_by = pg_temp.cis_dana()) || ' ' || pg_temp.bi_reading(), 'yes true same');
	perform pg_temp.tr_merged('landed', 'a', 'b'); perform pg_temp.tr_dana(format('select public.qorpera_publish_surface(%L)', pg_temp.cis('shop'))); perform pg_temp.tr_published('b');
	perform pg_temp.po_is('6: and when it was live', ((pg_temp.bi_verdict()).live_at is not null)::text, 'true');
	update public.qorpera_surface_changes set status = 'reverted' where id = v.change_id; perform pg_temp.tr_committed();
	perform pg_temp.po_is('6: what is taken back later was not right after all', (pg_temp.tr_hand_in('shop')).state || ' ' || ((pg_temp.bi_verdict()).taken_back_at is not null) || ' ' || pg_temp.bi_reading(), 'undone true too_open');
end $$;
rollback to savepoint bi_ready;

do $$
declare v public.qorpera_by_itself_verdicts;
begin
	perform pg_temp.bi_waits('3'); perform pg_temp.bi_judged();
	perform pg_temp.tr_dana(format('select public.qorpera_discard_surface_session(%L, ''The hours are wrong.'')', (pg_temp.tr_hand_in('shop')).session_id)); v := pg_temp.bi_verdict();
	perform pg_temp.po_is('7: a no to what would have gone is the one that counts, with who said it and the words', v.answer || ' ' || (v.answered_by = pg_temp.cis_dana()) || ', ' || v.answer_words || ' ' || pg_temp.bi_reading(), 'no true, The hours are wrong. too_open');
end $$;
rollback to savepoint bi_ready;

do $$
declare v public.qorpera_by_itself_verdicts; v_hand_in public.qorpera_thread_hand_ins;
begin
	perform pg_temp.bi_waits('3'); perform pg_temp.bi_judged(); v_hand_in := pg_temp.tr_hand_in('shop');
	perform pg_temp.tr_dana(format('select public.qorpera_refuse_hand_in(%L, %L, ''{}'', ''Not now.'')', v_hand_in.id, jsonb_build_object(v_hand_in.change_id, v_hand_in.head_sha))); v := pg_temp.bi_verdict();
	perform pg_temp.po_is('7: the same from the list of what waits', v.answer || ' ' || (v.answered_by = pg_temp.cis_dana()) || ', ' || v.answer_words || ' ' || pg_temp.bi_reading(), 'no true, Not now. too_open');
end $$;
rollback to savepoint bi_ready;

do $$
declare v public.qorpera_by_itself_verdicts;
begin
	perform pg_temp.bi_waits('3'); perform pg_temp.bi_judged();
	perform pg_temp.tr_dana(format('select public.qorpera_discard_surface_change(%L, ''Too loud.'')', (pg_temp.tr_hand_in('shop')).change_id)); v := pg_temp.bi_verdict();
	perform pg_temp.po_is('7: and where only the change is thrown away', v.answer || ' ' || (v.answered_by = pg_temp.cis_dana()) || ', ' || v.answer_words || ' ' || pg_temp.bi_reading(), 'no true, Too loud. too_open');
end $$;
rollback to savepoint bi_ready;

do $$
declare v public.qorpera_by_itself_verdicts;
begin
	perform pg_temp.bi_waits('3'); perform pg_temp.bi_judged();
	perform pg_temp.tr_dana(format('select public.qorpera_reply_surface_session(%L, ''Make the button bigger.'')', (pg_temp.tr_hand_in('shop')).session_id)); v := pg_temp.bi_verdict();
	perform pg_temp.po_is('7: sent back by a person, with who it was', (pg_temp.tr_hand_in('shop')).state || ' ' || v.answer || ' ' || (v.answered_by = pg_temp.cis_dana()) || ' ' || pg_temp.bi_reading(), 'sent_back sent_back true no_answer_to_this_version');
	perform set_config('qorpera.said_no', extensions.gen_random_uuid() || ' ' || pg_temp.cis_dana(), true);
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"ended"}'')', (pg_temp.tr_thread()).id)); v := pg_temp.bi_verdict();
	perform pg_temp.po_is('7: a piece that goes because its thread ended is nobody''s no, whatever else was refused in the same breath', (pg_temp.tr_hand_in('shop')).state || ' ' || v.answer || ' ' || v.goes || ' ' || pg_temp.bi_reading(), 'dropped ended true no_answer_to_this_version');
end $$;
rollback to savepoint bi_ready;

do $$
declare v public.qorpera_by_itself_verdicts;
begin
	perform pg_temp.bi_waits('3'); v := pg_temp.bi_judged(array['a_price']);
	perform pg_temp.po_is('7: one part is enough to make it wait, and the others are kept all the same', v.goes || ' ' || (v.parts #>> '{facts,says}') || ' ' || (v.parts #>> '{reader,why,0}') || ' ' || (v.parts #>> '{trial,says}'), 'false nothing_found a_price nothing_found');
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.po_is('7: a yes to what would have waited shows that the rule is strict', pg_temp.bi_reading(), 'too_strict');
end $$;
rollback to savepoint bi_ready;

do $$
declare v public.qorpera_by_itself_verdicts;
begin
	perform pg_temp.bi_waits('3');
	set local session_replication_role = replica; update public.qorpera_surface_changes set affected_paths = '{src/a.js,package.json}' where id = (pg_temp.tr_hand_in('shop')).change_id; set local session_replication_role = origin;
	v := pg_temp.bi_judged();
	perform pg_temp.po_is('7: what the platform knows itself is enough, whatever the three say', v.goes || ', ' || pg_temp.bi_list(v.known) || ', ' || (select against::text from public.qorpera_by_itself_compared(pg_temp.clp_company())), 'false, how_it_is_built, {"known": ["how_it_is_built"]}');
end $$;
rollback to savepoint bi_ready;

do $$
declare v_first public.qorpera_by_itself_verdicts;
begin
	v_first := pg_temp.bi_waits('3'); perform pg_temp.bi_judged(array['unsure']);
	perform pg_temp.bi_waits('4'); perform pg_temp.bi_judged(array['unsure']);
	perform pg_temp.po_is('8: an answer belongs to one version', (select string_agg(left(head_sha, 1) || ' ' || coalesce(answer, 'open'), ', ' order by created_at) from public.qorpera_by_itself_verdicts), '3 another_version, 4 open');
	perform pg_temp.bi_waits('5'); perform pg_temp.bi_judged();
	perform pg_temp.po_is('8: a piece that waited twice waits always', ((pg_temp.bi_verdict()).held @> array['waited_twice'])::text || ' ' || (pg_temp.bi_verdict()).goes, 'true true');
end $$;
rollback to savepoint bi_ready;

do $$
declare v public.qorpera_by_itself_verdicts; v_i integer;
begin
	v := pg_temp.bi_waits('3');
	for v_i in 1 .. 3 loop perform pg_temp.bi_asks('reader'); update public.qorpera_by_itself_verdicts set asked = jsonb_set(asked, '{reader,at}', to_jsonb(clock_timestamp() - interval '1 hour')); end loop;
	perform pg_temp.bi_asks('reader');
	perform pg_temp.po_is('9: who does not answer after three times has not agreed', (pg_temp.bi_verdict()).parts #>> '{reader,says}' || ' ' || ((pg_temp.bi_verdict()).parts #>> '{reader,why,0}'), 'waits no_answer');
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.po_is('9: a person who is faster is not waited for', jsonb_array_length(pg_temp.bi_asks('trial')) || ' ' || pg_temp.bi_reading(), '0 answered_before_judged');
end $$;
rollback to savepoint bi_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins; v_case record; v_got text;
begin
	perform pg_temp.bi_waits('3'); v_hand_in := pg_temp.tr_hand_in('shop');
	perform pg_temp.po_is('10: nothing speaks against it', pg_temp.bi_list(public.qorpera_by_itself_known(v_hand_in)), 'nothing');
	for v_case in select * from (values
		(1, 'not_plain_files', 'update public.qorpera_company_site_deployments set kind = ''server'', oci_image_ref = ''127.0.0.1:5000/bikes@sha256:1'' where version_number = 901'),
		(2, 'not_plain_files', 'update public.qorpera_company_sites set live_deployment_id = null'),
		(3, 'asks_for_a_password', 'update public.qorpera_company_site_deployments set has_credential_inputs = true where version_number = 901'),
		(4, 'first_publish', 'update public.qorpera_surface_changes set published_at = null, status = ''reverted'' where published_at is not null'),
		(5, 'first_publish', 'update public.qorpera_surface_changes set approved_by_user_id = null where published_at is not null'),
		(6, 'others_wait', 'insert into public.qorpera_surface_changes select (jsonb_populate_record(change, jsonb_build_object(''id'', extensions.gen_random_uuid(), ''published_at'', null, ''seq'', 99))).* from public.qorpera_surface_changes as change where change.published_at is not null'),
		(7, 'not_ours_to_publish', 'update public.qorpera_surfaces set publish_target = ''github_pr'''),
		(8, 'too_many_files', 'update public.qorpera_surface_changes set affected_paths = ''{}'' where status = ''staged'''),
		(9, 'secret_not_released', 'insert into public.qorpera_cloud_secrets(id, profile_id, environment_id, broker_authority_id, owner_kind, connector_id, secret_name, purpose, current_version, created_by_user_id, status) select ''15720000-0000-4000-8000-000000000003'', profile_id, environment_id, extensions.gen_random_uuid(), ''company'', ''environment'', ''pay_key'', ''Payments'', 1, '''
			|| pg_temp.cis_dana() || ''', ''active'' from public.qorpera_company_sites where id = ''' || pg_temp.bi_site() || '''; insert into public.qorpera_app_secret_grants(profile_id, environment_id, secret_id, site_id, scope, target_env, issued_by_user_id, created_at) select profile_id, environment_id, ''15720000-0000-4000-8000-000000000003'', id, ''runtime'', ''prod'', ''' || pg_temp.cis_dana() || ''', clock_timestamp() from public.qorpera_company_sites where id = ''' || pg_temp.bi_site() || ''''),
		(10, 'not_tried', 'update public.qorpera_thread_hand_ins set untried = ''{"parts":[],"saw":"x"}'''),
		(11, 'not_tried', 'update public.qorpera_surface_sessions set origin_ref = jsonb_set(origin_ref, ''{triesCommit}'', to_jsonb(repeat(''2'', 40))) where tries_session_id is not null'),
		(12, 'not_tried', 'update public.qorpera_surface_sessions set checks_summary = jsonb_set(checks_summary, ''{status}'', ''"failed"'') where tries_session_id is not null'),
		(13, 'cannot_be_opened', 'update public.qorpera_surface_previews set status = ''building'' where status = ''ready'''),
		(14, 'cannot_be_opened', 'update public.qorpera_surface_previews set selected_change_ids = selected_change_ids || extensions.gen_random_uuid() where status = ''ready'''),
		(15, 'not_waiting', 'update public.qorpera_surface_changes set head_sha = repeat(''9'', 40) where status = ''staged''')) as item(place, code, does) order by place loop
		begin
			set local session_replication_role = replica; execute v_case.does; set local session_replication_role = origin;
			v_got := pg_temp.bi_list(public.qorpera_by_itself_known(pg_temp.tr_hand_in('shop')));
			perform pg_temp.base_assert(v_got ~ ('\m' || v_case.code || '\M'), format('10: %s is found (%s): %s', v_case.code, v_case.place, v_got));
			raise exception 'undone' using errcode = 'BI000';
		exception when sqlstate 'BI000' then null; end;
	end loop;
	for v_case in select * from (values ('src/page.js', 'nothing'), ('assets/room.webp', 'nothing'), ('index.html', 'nothing'), ('README.md', 'nothing'), ('src/data/prices.json', 'what_is_saved'), ('package.json', 'how_it_is_built'), ('web/package-lock.json', 'how_it_is_built'), ('build.mjs', 'how_it_is_built'),
		('vite.config.ts', 'how_it_is_built'), ('scripts/make.js', 'how_it_is_built'), ('.qorpera/checks.json', 'how_it_is_built'), ('.env', 'how_it_is_built other_files'), ('_headers', 'how_it_is_built other_files'), ('public/sw.js', 'stays_in_the_browser'), ('src/service-worker.ts', 'stays_in_the_browser'),
		('db/one.sql', 'what_is_saved other_files'), ('server.py', 'other_files'), ('tool.wasm', 'other_files')) as item(path, says) loop
		set local session_replication_role = replica; update public.qorpera_surface_changes set affected_paths = array['src/a.js', v_case.path] where id = v_hand_in.change_id; set local session_replication_role = origin;
		perform pg_temp.po_is('11: ' || v_case.path, pg_temp.bi_list(public.qorpera_by_itself_known(v_hand_in)), v_case.says);
	end loop;
end $$;
rollback to savepoint bi_ready;

do $$
declare v public.qorpera_by_itself_verdicts; v_at timestamptz := date_trunc('day', clock_timestamp() at time zone 'UTC') at time zone 'UTC'; v_hour record;
begin
	perform pg_temp.bi_waits('3'); v := pg_temp.bi_judged();
	update public.qorpera_profiles set time_zone = 'UTC' where id = pg_temp.clp_company();
	for v_hour in select * from (values ('07:59', true), ('08:00', false), ('19:59', false), ('20:00', true), ('03:00', true)) as at(clock, night) loop
		perform pg_temp.po_is('12: at ' || v_hour.clock || ' somebody would notice', (not public.qorpera_by_itself_holds(v, v_at + v_hour.clock::interval) @> array['night'])::text, (not v_hour.night)::text); end loop;
	perform pg_temp.bi_noon();
	insert into public.qorpera_by_itself_verdicts select (jsonb_populate_record(v, jsonb_build_object('id', '15720000-0000-4000-8000-000000000011', 'head_sha', repeat('8', 40)))).*;
	perform pg_temp.po_is('13: while one is out that nobody has seen, the next one waits', (public.qorpera_by_itself_holds(v, clock_timestamp()) @> array['one_unseen'])::text, 'true');
	update public.qorpera_by_itself_verdicts set answer = 'yes', answered_at = clock_timestamp() where id = '15720000-0000-4000-8000-000000000011';
	perform pg_temp.po_is('13: once somebody has, it does not', (public.qorpera_by_itself_holds(v, clock_timestamp()) @> array['one_unseen'])::text, 'false');
	insert into public.qorpera_by_itself_verdicts select (jsonb_populate_record(v, jsonb_build_object('id', extensions.gen_random_uuid(), 'head_sha', repeat(n::text, 40), 'surface_id', pg_temp.cis('portal')))).* from generate_series(6, 7) as n;
	perform pg_temp.po_is('13: three a day for the company, whatever the app', (public.qorpera_by_itself_holds(v, clock_timestamp()) @> array['three_today'])::text || ' ' || (public.qorpera_by_itself_holds(v, clock_timestamp()) @> array['one_unseen'])::text, 'true false');
	update public.qorpera_by_itself_verdicts set decided_at = decided_at - interval '1 day' where surface_id = pg_temp.cis('portal')::uuid;
	perform pg_temp.po_is('13: and yesterday''s do not count', (public.qorpera_by_itself_holds(v, clock_timestamp()) @> array['three_today'])::text, 'false');
	update public.qorpera_by_itself_verdicts set decided_at = clock_timestamp(), held = array['night'] where surface_id = pg_temp.cis('portal')::uuid;
	perform pg_temp.po_is('13: nor those that a brake would have held', (public.qorpera_by_itself_holds(v, clock_timestamp()) @> array['three_today'])::text, 'false');
end $$;
rollback to savepoint bi_ready;

do $$
declare v_binding jsonb; v_call text;
begin
	v_binding := pg_temp.tr_starts(); perform pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.po_is('14: a thread that is given no word from outside is not marked', public.qorpera_threads_heard_outside(pg_temp.clp_company())::text, 'false');
	perform pg_temp.po_is('14: what its machine reads outside is noted by the platform', pg_temp.tr_calls(v_binding, 'qorpera_thread_heard', '{"p_what":"web"}')::text || ' ' || (pg_temp.tr_calls(v_binding, 'qorpera_thread_heard', '{"p_what":"nothing"}') ->> 'state'), '{"recorded": true} 22023');
	perform pg_temp.tr_over(v_binding); perform pg_temp.tr_pass();
	perform pg_temp.po_is('14: and stays', (select string_agg(key, ' ') from jsonb_object_keys((pg_temp.tr_thread()).heard_outside) as key), 'web');
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_native_host_calls where name = 'qorpera_thread_heard') and not exists (select 1 from public.qorpera_native_host_calls where name ~ 'by_itself'), '14: no agent''s call reaches the switches or the verdicts');
end $$;
rollback to savepoint bi_ready;

do $$
declare v_binding jsonb; v_mailbox uuid := extensions.gen_random_uuid();
	v_switch constant text := 'create or replace function public.qorpera_agreement_mails_on() returns boolean language sql stable security definer set search_path = '''' as ''select %s''';
begin
	set local session_replication_role = replica;
	insert into public.qorpera_mail_received select (jsonb_populate_record(null::public.qorpera_mail_received, jsonb_build_object('delivery_id', extensions.gen_random_uuid(), 'thread_id', repeat('a', 43), 'profile_id', pg_temp.clp_company(), 'environment_id', pg_temp.cwf_environment(),
		'mailbox_id', v_mailbox, 'received_at', clock_timestamp(), 'from_address', 'kim@example.test', 'subject', 'A bike', 'delivered_to', '{}', 'recipients_to', '[]'::jsonb, 'recipients_cc', '[]'::jsonb, 'authentication', '{}'::jsonb, 'automated', false, 'attachments', '[]'::jsonb, 'sender_unchecked', false))).*;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(jsonb_array_length(public.qorpera_threads_letters(pg_temp.clp_company(), 8)) = 1, 'a letter is there');
	if strpos(pg_get_functiondef('public.qorpera_threads_letters(uuid,integer)'::regprocedure), 'qorpera_agreement_mails_on') > 0 then
		begin
			execute format(v_switch, 'false');
			v_binding := pg_temp.tr_starts(); perform pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
			perform pg_temp.po_is('15: where letters are off a round is not given their words, and is not marked', (pg_temp.tr_thread()).heard_outside ? 'letters' || ' ' || public.qorpera_threads_heard_outside(pg_temp.clp_company()), 'false false');
			raise exception using errcode = 'BI001';
		exception when sqlstate 'BI001' then null; end;
		execute format(v_switch, 'true');
	end if;
	v_binding := pg_temp.tr_starts(); perform pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.po_is('15: a round that is given a letter''s words is marked, and so is every thread of the company', (pg_temp.tr_thread()).heard_outside ? 'letters' || ' ' || public.qorpera_threads_heard_outside(pg_temp.clp_company()), 'true true');
	perform pg_temp.tr_over(v_binding); perform pg_temp.bi_waits('3');
	perform pg_temp.po_is('15: what it makes then would be held, and its own worth is judged all the same', ((pg_temp.bi_judged()).held @> array['heard_outside'])::text || ' ' || (pg_temp.bi_verdict()).goes, 'true true');
end $$;
rollback to savepoint bi_ready;

do $$
declare v_kim constant uuid := '15720000-0000-4000-8000-000000000021'; v_rita constant uuid := '15720000-0000-4000-8000-000000000022'; v jsonb;
begin
	insert into auth.users(id, email) values (v_kim, 'kim2@example.test'), (v_rita, 'rita2@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role) values (pg_temp.clp_company(), v_kim, 'kim2@example.test', 'Kim', 'admin'), (pg_temp.clp_company(), v_rita, 'rita2@example.test', 'Rita', 'viewer');
	perform pg_temp.po_is('16: only an owner switches it on', pg_temp.bi_set(v_kim, true) || ', ' || left(pg_temp.bi_set(v_rita, true), 5) || ', ' || pg_temp.bi_set(pg_temp.cis_dana(), true) || ', ' || pg_temp.bi_set(pg_temp.cis_dana(), true, true), '42501 Only an owner can switch this on, 42501, ok, ok');
	v := pg_temp.cis_member(v_kim, format('select public.qorpera_read_by_itself(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(v @> '{"offered":true,"real":false,"mayTurnOn":false,"company":{"on":true}}' and v #> '{things,0,on}' = 'true', '16: everybody in the company reads how it stands: ' || v::text);
	perform pg_temp.po_is('16: whoever may edit switches it off, a reader does not', left(pg_temp.bi_set(v_rita, false), 5) || ', ' || pg_temp.bi_set(v_kim, false, true) || ', ' || pg_temp.bi_set(v_kim, false), '42501, ok, ok');
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_by_itself(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(v @> '{"company":{"on":false,"offWhy":"member"}}' and v #>> '{things,0,offWhy}' = 'member', '16: and then it is off: ' || v::text);
	perform pg_temp.po_is('16: nobody does it for somebody', left(pg_temp.cis_service_error(format('select public.qorpera_set_by_itself(%L, true)', pg_temp.clp_company())), 5), '42501');
end $$;
rollback to savepoint bi_ready;

create function pg_temp.bi_through(p_change uuid, p_verdict uuid, p_by uuid default null) returns text language plpgsql as $$
declare v_said text := 'goes in';
begin
	perform set_config('qorpera.by_itself', coalesce(p_verdict || ' ' || pg_current_xact_id(), ''), true);
	begin
		update public.qorpera_surface_changes set status = 'merging', approved_by_user_id = p_by where id = p_change;
		raise exception 'undone' using errcode = 'BI000';
	exception when sqlstate 'BI000' then null; when others then v_said := sqlerrm; end;
	perform set_config('qorpera.by_itself', '', true);
	return v_said;
end $$;
do $$
declare v public.qorpera_by_itself_verdicts; v_case record; c_refused constant text := 'Say yes to it on its own page, where you see what it is.';
begin
	perform pg_temp.bi_waits('3'); v := pg_temp.bi_judged();
	update public.qorpera_by_itself_verdicts set real = true, held = '{}' where id = v.id;
	perform pg_temp.bi_set(pg_temp.cis_dana(), true), pg_temp.bi_set(pg_temp.cis_dana(), true, true);
	perform pg_temp.po_is('17: the door is shut for everything as long as this only watches, whatever a verdict says', pg_temp.bi_through(v.change_id, v.id), c_refused);
	create or replace function public.qorpera_by_itself_is_real() returns boolean language sql immutable set search_path = '' as 'select true';
	perform pg_temp.po_is('17: and as long as nobody holds the network list', pg_temp.bi_through(v.change_id, v.id), c_refused);
	create or replace function public.qorpera_network_list_held(p_profile_id uuid) returns boolean language sql stable security definer set search_path = '' as 'select true';
	perform pg_temp.po_is('18: with everything in place exactly this commit goes through', pg_temp.bi_through(v.change_id, v.id), 'goes in');
	perform pg_temp.po_is('18: but not unless the verdict is named', pg_temp.bi_through(v.change_id, null) || ' ' || pg_temp.bi_through(v.change_id, extensions.gen_random_uuid()), c_refused || ' ' || c_refused);
	perform set_config('qorpera.by_itself', v.id::text, true);
	perform pg_temp.base_assert(not public.qorpera_by_itself_may((select change from public.qorpera_surface_changes as change where change.id = v.change_id)), '18: nor if it was named without holding the company');
	perform public.qorpera_by_itself_opens(v.id);
	perform pg_temp.base_assert(public.qorpera_by_itself_may((select change from public.qorpera_surface_changes as change where change.id = v.change_id)), '18: whoever holds the company may ask');
	perform set_config('qorpera.by_itself', '', true);
	perform pg_temp.po_is('18: nor in a person''s name', pg_temp.bi_through(v.change_id, v.id, pg_temp.cis_dana()), c_refused);
	for v_case in select * from (values
		(1, 'another commit', 'update public.qorpera_surface_changes set head_sha = repeat(''9'', 40) where id = '''|| v.change_id || ''''), (2, 'a verdict that only watched', 'update public.qorpera_by_itself_verdicts set real = false'),
		(3, 'one that says it waits', 'update public.qorpera_by_itself_verdicts set goes = false'), (4, 'an old one', 'update public.qorpera_by_itself_verdicts set decided_at = clock_timestamp() - interval ''16 minutes'''),
		(5, 'one that has been used', 'update public.qorpera_by_itself_verdicts set went_at = clock_timestamp()'), (6, 'one that a person has answered', 'update public.qorpera_by_itself_verdicts set answer = ''sent_back'', answered_at = clock_timestamp()'),
		(7, 'the company switched off', 'update public.qorpera_by_itself_companies set on_since = null'), (8, 'the app switched off', 'update public.qorpera_by_itself_things set on_since = null'),
		(9, 'a thread that has read words from outside', 'update public.qorpera_threads set heard_outside = ''{"web":"now"}'''), (10, 'the night', 'update public.qorpera_profiles set time_zone = (select name from pg_timezone_names where extract(hour from clock_timestamp() at time zone name) = 2 and public.qorpera_runtime_time_zone_name_valid(name) order by name limit 1) where id = ''' || pg_temp.clp_company() || ''''),
		(11, 'an app that has got a server meanwhile', 'update public.qorpera_company_site_deployments set kind = ''server'', oci_image_ref = ''127.0.0.1:5000/bikes@sha256:1'' where version_number = 901'),
		(12, 'a piece whose preview does not open any more', 'update public.qorpera_surface_previews set status = ''failed'' where status = ''ready'''),
		(13, 'a newer version of it, though that one was tried and opens', 'update public.qorpera_surface_changes set head_sha = repeat(''9'', 40) where id = ''' || v.change_id || '''; update public.qorpera_thread_hand_ins set head_sha = repeat(''9'', 40) where id = ''' || v.hand_in_id
			|| '''; update public.qorpera_surface_sessions set origin_ref = jsonb_set(origin_ref, ''{triesCommit}'', to_jsonb(repeat(''9'', 40))) where tries_session_id is not null; update public.qorpera_surface_previews as preview set composition_key = public.qorpera_surface_preview_composition_key(preview.surface_id, nullif(preview.base_sha, repeat(''0'', 40)), preview.selected_change_ids, preview.exploration_session_id) where preview.status = ''ready'' and preview.selected_change_ids = array[''' || v.change_id || '''::uuid]')) as item(place, what, does) order by place loop
		begin
			set local session_replication_role = replica; execute v_case.does; set local session_replication_role = origin;
			if v_case.place = 13 then perform pg_temp.po_is('19: nothing else speaks against the newer one', pg_temp.bi_list(public.qorpera_by_itself_known(pg_temp.tr_hand_in('shop'))), 'nothing'); end if;
			perform pg_temp.po_is('19: not with ' || v_case.what, pg_temp.bi_through(v.change_id, v.id), c_refused);
			raise exception 'undone' using errcode = 'BI000';
		exception when sqlstate 'BI000' then null; end;
	end loop;
	perform pg_temp.po_is('19: and then still with everything in place', pg_temp.bi_through(v.change_id, v.id), 'goes in');
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.po_is('20: a person''s yes goes its own way, as ever', (pg_temp.tr_hand_in('shop')).state, 'landing');
	update public.qorpera_by_itself_verdicts set went_at = clock_timestamp() where id = v.id;
	perform pg_temp.tr_merged('landed', 'a', 'b'); update public.qorpera_surface_changes set status = 'reverted' where id = v.change_id; perform pg_temp.tr_committed();
	perform pg_temp.po_is('20: one that went by itself and is taken back switches the app off', (select (on_since is null) || ' ' || off_why from public.qorpera_by_itself_things), 'true taken_back');
end $$;
rollback to savepoint bi_ready;

do $$
begin
	alter table public.qorpera_by_itself_verdicts add constraint bi_broken check (head_sha = 'never') not valid;
	perform pg_temp.bi_waits('3');
	perform pg_temp.po_is('21: when the watching fails, the work goes on', (pg_temp.tr_hand_in('shop')).state || ' ' || (select count(*) from public.qorpera_by_itself_verdicts), 'waiting 0');
end $$;
rollback to savepoint bi_ready;

do $$
declare v_role text; v_call text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		for v_call in select proc.oid::regprocedure::text from pg_proc as proc where proc.pronamespace = 'public'::regnamespace and (proc.proname ~ 'by_itself' or proc.proname in ('qorpera_network_list_held', 'qorpera_thread_marks', 'qorpera_thread_heard', 'qorpera_threads_heard_outside')) loop
			perform pg_temp.po_is('22: ' || v_role || ' calls ' || v_call, has_function_privilege(v_role, v_call, 'execute')::text,
				(v_role = 'service_role' and v_call ~ 'to_ask|itself_says|itself_upkeep|itself_to_read|itself_keeps|itself_built|itself_facts|thread_heard\(' or v_role = 'authenticated' and v_call ~ 'read_by_itself|set_by_itself')::text); end loop;
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_by_itself_verdicts', 'select, insert, update, delete'), '22: ' || v_role || ' touches the verdicts');
	end loop;
end $$;
rollback;
