-- @fixture 1572_what_could_go_live_by_itself.test.sql until "savepoint bi_ready;"
create function pg_temp.bf_files(p_files jsonb, p_over jsonb default '{}') returns jsonb language sql as $$
	select jsonb_build_object('files', (select jsonb_object_agg(file.key, jsonb_build_object('sha256', repeat(file.value #>> '{}', 64), 'bytes', 1)) from jsonb_each(p_files) as file),
		'redirects', '[]'::jsonb, 'headers', '[]'::jsonb, 'spa_fallback', null, 'not_found_page', null) || p_over
$$;
create function pg_temp.bf_live(p_files jsonb, p_over jsonb default '{}') returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_company_site_deployments set manifest_json = pg_temp.bf_files(p_files, p_over) where version_number = 901;
	set local session_replication_role = origin;
end $$;
create function pg_temp.bf_builds(p_sha text, p_files jsonb, p_over jsonb default '{}') returns uuid language plpgsql as $$
declare v_preview uuid; v_build uuid := extensions.gen_random_uuid();
begin
	v_preview := pg_temp.po_opens(array[(pg_temp.tr_hand_in('shop')).change_id]);
	set local session_replication_role = replica;
	insert into public.qorpera_surface_preview_builds(id, profile_id, surface_id, builder_id, repository_key, commit_sha, tree_sha, recipe, recipe_sha256, state, manifest_sha256, manifest_json, file_count, total_bytes, finished_at)
	select v_build, preview.profile_id, preview.surface_id, extensions.gen_random_uuid(), 'example/shop', repeat(p_sha, 40), repeat(p_sha, 40), '{"run":"npm run build","cwd":".","folder":"dist","timeoutSeconds":180}', repeat('0', 64), 'built',
		repeat(p_sha, 64), pg_temp.bf_files(p_files, p_over), 3, 3, clock_timestamp() - interval '2 minutes' from public.qorpera_surface_previews as preview where preview.id = v_preview;
	update public.qorpera_surface_previews set build_id = v_build, lease_token = null, lease_expires_at = null where id = v_preview;
	set local session_replication_role = origin;
	perform public.qorpera_surface_preview_build_settle(v_build); perform pg_temp.tr_committed();
	return v_build;
end $$;
create function pg_temp.bf_to_read(p_build uuid, p_files text, p_reader text default 'built-files/1') returns text language sql as $$
	select coalesce((select string_agg(left(read.value, 1), '' order by read.value) from jsonb_array_elements_text(pg_temp.cis_service(format('select public.qorpera_by_itself_to_read(%L, %L, %L)', p_build, p_reader,
		(select array_agg(repeat(letter, 64)) from regexp_split_to_table(p_files, '') as letter))) -> 'read') as read(value)), 'nothing')
$$;
create function pg_temp.bf_keeps(p_build uuid, p_file text, p_held jsonb, p_piece integer default 1, p_pieces integer default 1, p_reader text default 'built-files/1') returns text language sql as $$
	select pg_temp.cis_service(format('select public.qorpera_by_itself_keeps(%L, %L, %L, %s, %s, %L)', p_build, p_reader, repeat(p_file, 64), p_piece, p_pieces, p_held)) ->> 'kept'
$$;
create function pg_temp.bf_facts(p_file text, p_piece integer default 1, p_reader text default 'built-files/1') returns jsonb language sql as $$
	select pg_temp.cis_service(format('select public.qorpera_by_itself_facts(%L, %L, %L, %s)', (pg_temp.bi_verdict()).id, p_reader, repeat(p_file, 64), p_piece))
$$;
create function pg_temp.bf_built() returns jsonb language sql as $$ select pg_temp.cis_service(format('select public.qorpera_by_itself_built(%L, %L)', (pg_temp.bi_verdict()).id, 'built-files/1')) $$;
create function pg_temp.bf_short(p_list jsonb) returns text language sql as $$ select case when jsonb_typeof(p_list) = 'object' then coalesce((select string_agg(one.key || ' ' || left(one.value #>> '{}', 1), ', ' order by one.key) from jsonb_each(p_list) as one), 'none') else 'no record' end $$;
savepoint bf_ready;

do $$
declare v_build uuid; v jsonb; v_verdict public.qorpera_by_itself_verdicts;
begin
	perform pg_temp.bf_live('{"index.html":"a","assets/app.js":"b","assets/style.css":"c","terms.html":"d"}');
	perform pg_temp.po_waits('3', 'One can book a time.');
	v_build := pg_temp.bf_builds('3', '{"index.html":"1","assets/app.js":"b","assets/style.css":"c","terms.html":"d","assets/new.js":"2"}');
	perform pg_temp.po_is('1: what is built is read once, by its content', pg_temp.bf_to_read(v_build, '12bcd'), '12bcd');
	perform pg_temp.po_is('1: kept', pg_temp.bf_keeps(v_build, '1', '{"facts":{"+outside_address:x":[1,"https://a.example"]},"classes":{},"hiding":[]}') || ' ' || pg_temp.bf_keeps(v_build, '2', '{"facts":{}}', 1, 2), 'true true');
	perform pg_temp.po_is('2: a file that is kept whole is not read again, one that is kept in part is', pg_temp.bf_to_read(v_build, '12bcd'), '2bcd');
	perform pg_temp.po_is('2: a newer reader reads everything again', pg_temp.bf_to_read(v_build, '12bcd', 'built-files/2'), '12bcd');
	perform pg_temp.po_is('2: what is not a file''s mark is not answered', pg_temp.cis_service(format('select public.qorpera_by_itself_to_read(%L, ''built-files/1'', ''{index.html,NULL}'')', v_build))::text, '{"read": []}');
	perform pg_temp.po_is('3: nothing of a file that is kept in part is handed out', pg_temp.bf_facts('2')::text || ' ' || pg_temp.bf_facts('b')::text, '{} {}');
	perform pg_temp.bf_keeps(v_build, '2', '{"classes":{"card":2}}', 2, 2);
	perform pg_temp.po_is('3: and then piece by piece', (pg_temp.bf_facts('2') ->> 'pieces') || ' ' || (pg_temp.bf_facts('2', 2) #>> '{held,classes,card}') || ' ' || (pg_temp.bf_facts('1') #>> '{held,facts,+outside_address:x,1}') || ' ' || pg_temp.bf_facts('1', 1, 'built-files/2')::text,
		'2 2 https://a.example {}');
	perform pg_temp.bf_keeps(v_build, '1', '{"facts":{}}');
	perform pg_temp.po_is('3: what is kept is not written over', pg_temp.bf_facts('1') #>> '{held,facts,+outside_address:x,1}', 'https://a.example');
	v := pg_temp.bf_built(); v_verdict := pg_temp.bi_verdict();
	perform pg_temp.po_is('4: the judge is given only what differs, before and after', pg_temp.bf_short(v -> 'before') || ' | ' || pg_temp.bf_short(v -> 'after'), 'index.html a | assets/new.js 2, index.html 1');
	perform pg_temp.po_is('4: with everything that can hide something', pg_temp.bf_short(v -> 'styles') || ' ' || (v ->> 'served'), 'assets/style.css c, index.html 1, terms.html d []');
	perform pg_temp.po_is('4: what is the same and could load a script is named, and nothing else of it', pg_temp.bf_short(v -> 'same') || ' ' || (v ->> 'steered'), 'assets/app.js b, terms.html d false');
	perform pg_temp.po_is('4: where the code lies, and how long ago it was built', (v ->> 'environmentId' = (select environment_id::text from public.qorpera_company_cofounders where profile_id = pg_temp.clp_company())) || ' ' || ((v ->> 'builtSecondsAgo')::integer between 110 and 300), 'true true');
	perform pg_temp.po_is('5: the verdict holds which files it was given', left(v_verdict.built_before, 1) || left(v_verdict.built_after, 1), 'a3');
	perform pg_temp.po_is('5: and the answer is taken as before', pg_temp.bi_says('facts', array['outside_address']) || ' ' || ((pg_temp.bi_verdict()).parts #>> '{facts,why,0}'), 'true outside_address');
	perform pg_temp.base_assert(pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id))::text !~ 'outside_address|a\.example', '5: nobody who is to answer is shown any of it');
	perform pg_temp.bi_says('reader'), pg_temp.bi_says('trial');
	perform pg_temp.po_is('6: a verdict that is there is not asked about again', left(pg_temp.cis_service_error(format('select public.qorpera_by_itself_built(%L, %L)', v_verdict.id, 'built-files/1')), 5), 'P0002');
	update public.qorpera_by_itself_file_facts set read_at = clock_timestamp() - interval '13 days' where sha256 in (repeat('1', 64), repeat('2', 64));
	perform pg_temp.po_is('6: a file that is built again stays', pg_temp.bf_to_read(v_build, '12'), 'nothing');
	perform pg_temp.po_is('6: with all its pieces', (select count(*)::text from public.qorpera_by_itself_file_facts where read_at > clock_timestamp() - interval '1 minute'), '3');
	update public.qorpera_by_itself_file_facts set read_at = clock_timestamp() - interval '15 days' where sha256 = repeat('1', 64);
	perform pg_temp.bf_keeps(v_build, 'b', '{"unread":"too large"}');
	perform pg_temp.po_is('6: the platform looks after it every minute, and hears which companies are named', pg_temp.cis_service('select public.qorpera_by_itself_upkeep(''built-files/1'')') #>> '{companies}', jsonb_build_array(pg_temp.clp_company())::text);
	perform pg_temp.po_is('6: what was read long ago goes', (select string_agg(distinct left(sha256, 1), '' order by left(sha256, 1)) from public.qorpera_by_itself_file_facts), '2b');
	perform pg_temp.po_is('6: one nobody could read is not tried again the same day', pg_temp.bf_to_read(v_build, 'b'), 'nothing');
	update public.qorpera_by_itself_file_facts set read_at = clock_timestamp() - interval '25 hours' where sha256 = repeat('b', 64);
	perform pg_temp.po_is('6: but a day later', pg_temp.bf_to_read(v_build, 'b'), 'b');
	perform pg_temp.bf_keeps(v_build, 'b', '{"facts":{}}');
	perform pg_temp.po_is('6: and then it is read', pg_temp.bf_facts('b')::text || ' ' || (select count(*) from public.qorpera_by_itself_file_facts where sha256 = repeat('b', 64)), '{"held": {"facts": {}}, "pieces": 1} 1');
	insert into public.qorpera_by_itself_file_facts(profile_id, reader, sha256, piece, pieces, held, read_at) select pg_temp.clp_company(), 'built-files/2', repeat('e', 64), 1, 1, '{}', clock_timestamp() - make_interval(hours => one.hours) from unnest(array[23]) as one(hours);
	insert into public.qorpera_by_itself_file_facts(profile_id, reader, sha256, piece, pieces, held, read_at) select pg_temp.clp_company(), 'built-files/2', repeat('f', 64), 1, 1, '{}', clock_timestamp() - interval '25 hours';
	perform pg_temp.cis_service('select public.qorpera_by_itself_upkeep(''built-files/1'')');
	perform pg_temp.po_is('6: what another reader read goes after a day', (select string_agg(distinct left(sha256, 1), '' order by left(sha256, 1)) from public.qorpera_by_itself_file_facts), '2be');
	insert into public.qorpera_by_itself_file_facts(profile_id, reader, sha256, piece, pieces, held, read_at) select pg_temp.clp_company(), 'built-files/1', encode(extensions.digest(n::text, 'sha256'), 'hex'), 1, 1, '{}', clock_timestamp() - make_interval(secs => n) from generate_series(1, 9996) as n;
	perform pg_temp.po_is('6: a company has room for so much and no more', pg_temp.bf_keeps(v_build, 'c', '{}') || ' ' || (select count(*) from public.qorpera_by_itself_file_facts), 'false 10000');
	perform pg_temp.cis_service('select public.qorpera_by_itself_upkeep(''built-files/1'')');
	perform pg_temp.po_is('6: then the oldest go', (select count(*) || ' ' || exists (select 1 from public.qorpera_by_itself_file_facts where sha256 = encode(extensions.digest('1', 'sha256'), 'hex')) || ' ' || exists (select 1 from public.qorpera_by_itself_file_facts where sha256 = encode(extensions.digest('9996', 'sha256'), 'hex')) from public.qorpera_by_itself_file_facts) || ' ' || pg_temp.bf_keeps(v_build, 'c', '{}'), '8000 true false true');
	perform public.qorpera_name_by_itself_company(pg_temp.clp_company(), null);
	perform pg_temp.po_is('7: a company that is not named any more leaves nothing behind', (select count(*)::text from public.qorpera_by_itself_file_facts), '0');
	perform pg_temp.po_is('7: and nothing is read or kept there', pg_temp.bf_to_read(v_build, '12') || ' ' || pg_temp.bf_keeps(v_build, '1', '{}'), 'nothing false');
end $$;
rollback to savepoint bf_ready;

do $$
declare v_build uuid;
begin
	perform pg_temp.bf_live('{"index.html":"a"}', '{"redirects":[{"from":"/old","to":"/","status":301}]}');
	perform pg_temp.po_waits('3', 'One can book a time.');
	perform pg_temp.po_is('8: a commit nobody has built has no files', pg_temp.bf_short(pg_temp.bf_built() -> 'before') || ' | ' || pg_temp.bf_short(pg_temp.bf_built() -> 'after'), 'index.html a | no record');
	v_build := pg_temp.bf_builds('3', '{"index.html":"a"}', '{"spa_fallback":"index.html"}');
	perform pg_temp.po_is('8: the same files served another way', pg_temp.bf_short(pg_temp.bf_built() -> 'after') || ' ' || (pg_temp.bf_built() ->> 'served'), 'none ["redirects", "spa_fallback"]');
	set local session_replication_role = replica; update public.qorpera_surface_changes set head_sha = repeat('9', 40) where id = (pg_temp.tr_hand_in('shop')).change_id; set local session_replication_role = origin;
	perform pg_temp.po_is('8: a build of another version is not this one''s', pg_temp.bf_short(pg_temp.bf_built() -> 'after'), 'no record');
	set local session_replication_role = replica; update public.qorpera_surface_changes set head_sha = repeat('3', 40) where id = (pg_temp.tr_hand_in('shop')).change_id; set local session_replication_role = origin;
	set local session_replication_role = replica; update public.qorpera_company_site_deployments set kind = 'server', oci_image_ref = '127.0.0.1:5000/bikes@sha256:1' where version_number = 901; set local session_replication_role = origin;
	perform pg_temp.po_is('8: what runs on a server has no files to compare', pg_temp.bf_short(pg_temp.bf_built() -> 'before'), 'no record');
end $$;
rollback to savepoint bf_ready;

do $$
begin
	perform pg_temp.bf_live((select jsonb_object_agg('a' || n, '1') from generate_series(1, 700) as n));
	perform pg_temp.po_waits('3', 'One can book a time.');
	perform pg_temp.bf_builds('3', (select jsonb_object_agg('a' || n, '2') from generate_series(1, 700) as n));
	perform pg_temp.po_is('9: more than can be looked at is said as such', pg_temp.bf_built()::text, '{"tooMany": true}');
end $$;
rollback to savepoint bf_ready;

do $$
declare v_call text; v_role text;
begin
	foreach v_call in array array['qorpera_by_itself_upkeep(null)', 'qorpera_by_itself_to_read(null, null, null)', 'qorpera_by_itself_keeps(null, null, null, null, null, null)', 'qorpera_by_itself_built(null, null)', 'qorpera_by_itself_facts(null, null, null)'] loop
		perform pg_temp.po_is('10: only the platform calls ' || v_call, left(pg_temp.cis_member_error(pg_temp.cis_dana(), 'select public.' || v_call), 5), '42501');
	end loop;
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_native_host_calls where name ~ 'by_itself'), '10: and no agent');
	foreach v_role in array array['anon', 'authenticated', 'service_role'] loop
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_by_itself_file_facts', 'select'), '10: nobody reads the table itself: ' || v_role); end loop;
end $$;
rollback;
