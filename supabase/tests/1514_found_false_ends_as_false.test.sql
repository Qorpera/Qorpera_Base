-- @fixture 1481_a_stranger_tries_it.test.sql until "savepoint st_ready;"

create function pg_temp.ff_runtime(p_knows boolean) returns void language plpgsql as $$
declare v_bundle public.qorpera_runtime_bundles; v_manifest jsonb;
begin
	select bundle.* into strict v_bundle from public.qorpera_active_runtime_bundle as active
	join public.qorpera_runtime_bundles as bundle on bundle.id = active.runtime_bundle_id where active.singleton;
	v_manifest := v_bundle.manifest #- '{implementation,packages/runtime/src/cloud-found-false.ts}';
	if p_knows then v_manifest := jsonb_set(v_manifest, '{implementation,packages/runtime/src/cloud-found-false.ts}', to_jsonb(repeat('e', 64))); end if;
	insert into public.qorpera_runtime_bundles(bundle_key, version, manifest, sha256)
	select v_bundle.bundle_key, max(version) + 1, v_manifest, encode(extensions.digest(convert_to(v_manifest::text, 'utf8'), 'sha256'), 'hex')
	from public.qorpera_runtime_bundles where bundle_key = v_bundle.bundle_key returning * into strict v_bundle;
	update public.qorpera_active_runtime_bundle set runtime_bundle_id = v_bundle.id, runtime_bundle_sha256 = v_bundle.sha256 where singleton;
end $$;
create function pg_temp.ff_says(p_session uuid, p_verdict jsonb) returns text language plpgsql as $$
begin
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_native_to_prove_verdict(%L, %L, %L, %L)::text)', pg_temp.clp_company(), p_session,
		(pg_temp.cis_session(p_session)).lease_token, p_verdict));
	return 'ok';
exception when others then return sqlerrm;
end $$;
create function pg_temp.ff_strangers(p_session uuid) returns text language sql as $$
	select coalesce(string_agg(case when origin_ref ? 'looksAt' then 'looks' else 'tries' end, ', ' order by created_at, id), 'nobody')
	from public.qorpera_surface_sessions where tries_session_id = p_session
$$;
create function pg_temp.ff_finding(p_session uuid) returns public.qorpera_to_prove_findings language sql as $$
	select * from public.qorpera_to_prove_findings where session_id = p_session order by found_at desc limit 1
$$;
create function pg_temp.ff_builds(p_session uuid, p_head text, p_verdict jsonb, p_change boolean default true) returns void language plpgsql as $$
declare v_turn jsonb := pg_temp.cis_turn(p_session); v text;
begin
	if p_change then perform pg_temp.cis_change(p_session, 'Work ' || p_head, p_head, p_head || '.html'); end if;
	if p_verdict is not null then
		v := pg_temp.ff_says(p_session, p_verdict);
		perform pg_temp.base_assert(v = 'ok', 'it says ' || p_verdict::text || ': ' || v);
	end if;
	if (pg_temp.cis_session(p_session)).review_policy <> 'none' then
		perform pg_temp.cis_service(format('select public.qorpera_native_surface_report_progress(%L, %L, %L, null, null, %L)', pg_temp.clp_company(), p_session,
			v_turn ->> 'surfaceLease', '{"status":"passed","summary":"Built."}'));
	end if;
	perform pg_temp.cis_done(v_turn, case when p_change then p_head else '1' end);
end $$;
create function pg_temp.ff_again(p_session uuid, p_member boolean default false) returns void language plpgsql as $$
begin
	perform pg_temp.st_hears();
	update public.qorpera_surface_sessions set state = 'queued', turn_member_initiated = p_member,
		turn_requested_by_user_id = case when p_member then pg_temp.cis_dana() end, pending_steer = false, closed_at = null where id = p_session;
end $$;
create function pg_temp.ff_runs(p_session uuid, p_member boolean) returns void language plpgsql as $$
begin
	perform pg_temp.ff_again(p_session, p_member);
	update public.qorpera_surface_sessions set state = 'running', lease_token = extensions.gen_random_uuid(), lease_expires_at = clock_timestamp() + interval '5 minutes'
	where id = p_session;
end $$;
create function pg_temp.ff_false(p_instead boolean default false) returns jsonb language sql as $$
	select '{"part":"the true price","saw":"The price is right in 5 of 20 cases.","repeat":"Run check/cases.mjs."}'::jsonb || case when p_instead then
		'{"instead":{"says":"The range shown holds the true price.","shownWhen":"Open the page: a range stands there."}}'::jsonb else '{}' end
$$;
create function pg_temp.ff_lands(p_session uuid) returns boolean language sql as $$
	select exists (select 1 from public.qorpera_surface_jobs where session_id = p_session and kind = 'land_change')
$$;
create function pg_temp.ff_waits(p_session uuid) returns boolean language sql as $$
	select (pg_temp.cis_session(p_session)).state = 'ready' and not (pg_temp.cis_session(p_session)).verification_passed and not pg_temp.ff_lands(p_session)
		and public.qorpera_surface_approval_block(pg_temp.cis_session(p_session), null) is null
		and exists (select 1 from public.qorpera_surface_changes where session_id = p_session and status = 'staged')
$$;
create function pg_temp.ff_direct() returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	update public.qorpera_surfaces set applies_directly = true where id = pg_temp.cis('shop')::uuid;
	update public.qorpera_surface_sessions set applies_directly = true, review_policy = 'checks_only' where id = pg_temp.cis('built')::uuid;
	set local session_replication_role = origin;
end $$;
create function pg_temp.ff_other(p_title text, p_number integer) returns uuid language plpgsql as $$
declare v_run jsonb := pg_temp.tp_check_in(); v uuid;
begin
	v := pg_temp.tp_starts(v_run, p_title, p_number);
	perform pg_temp.cwf_end(v_run);
	return v;
end $$;

do $$
declare v_role text; v_name text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		for v_name in select p.oid::regprocedure::text from pg_catalog.pg_proc as p where p.pronamespace = 'public'::regnamespace
			and p.proname = any (array['qorpera_to_prove_asks_verdict', 'qorpera_to_prove_asks', 'qorpera_to_prove_found_line', 'qorpera_to_prove_nobody_tried',
				'qorpera_to_prove_finding_settles', 'qorpera_to_prove_nobody_looks', 'qorpera_to_prove_session_turns',
				'qorpera_to_prove_ends', 'qorpera_to_prove_verdict_first', 'qorpera_to_prove_finding_looked']) loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, v_name, 'execute'), v_role || ' calls ' || v_name);
		end loop;
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_to_prove_findings', 'select')
			and not has_table_privilege(v_role, 'public.qorpera_to_prove_hand_ins', 'select'), v_role || ' reads the findings');
	end loop;
	perform pg_temp.base_assert(not has_function_privilege('authenticated', 'public.qorpera_native_to_prove_verdict(uuid,uuid,uuid,jsonb)', 'execute'), 'a member calls no door of the agents');
end $$;
savepoint ff_old;

do $$
declare v uuid := pg_temp.cis('built')::uuid;
begin
	perform pg_temp.st_builds(v, '2');
	perform pg_temp.base_assert(pg_temp.ff_strangers(v) = 'tries', '0: with a runtime that cannot ask, silence is as before');
	perform pg_temp.st_tries(v, 'failed', 'No price.');
	perform pg_temp.base_assert((select followup not like '%toProveFalse%' from public.qorpera_surface_build_handbacks where session_id = v), '0: and nobody is told of a word their runtime does not know');
	perform pg_temp.cis_turn(v);
	perform pg_temp.base_assert(not pg_temp.st_read(v) -> 'toProve' ? 'verdict', '0: nor asked for one');
end $$;
rollback to savepoint ff_old;

select pg_temp.ff_runtime(true) \g /dev/null
savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_turn jsonb := pg_temp.cis_turn(v); v_read jsonb := pg_temp.st_read(v) -> 'toProve';
begin
	perform pg_temp.base_assert(v_read ->> 'kind' = 'take' and v_read -> 'verdict' = 'true', '1: its turn asks for a verdict');
	perform pg_temp.base_assert(pg_temp.ff_says(v, '{}') like 'Say shown, or false%' and pg_temp.ff_says(v, '{"saw":"Nobody finds it."}') = 'False needs part, saw and repeat',
		'1: false says which part, what was seen, and how to see it');
	perform pg_temp.base_assert(pg_temp.ff_says(v, '{"instead":{"says":"A","shownWhen":"B"}}') like 'instead comes with%', '1: another sentence comes only with one');
	perform pg_temp.cis_change(v, 'Range', '2', 'index.html');
	perform pg_temp.base_assert(pg_temp.ff_says(v, pg_temp.ff_false() || '{"instead":{"says":"a visitor sees what it costs","shownWhen":"Look."}}') like 'That is the sentence you found false%',
		'1: and is not the same again');
	perform pg_temp.base_assert(pg_temp.ff_says(v, pg_temp.ff_false(true)) = 'ok', '1: false');
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).place = 'list' and (public.qorpera_to_prove_taker((pg_temp.tp_entry(1)).id)).id = v and (public.qorpera_to_prove_taker((pg_temp.tp_entry(2)).id)).id = v,
		'1: until a stranger has looked nobody else takes either');
	perform pg_temp.cis_done(v_turn, '2');
	perform pg_temp.base_assert((pg_temp.cis_session(v)).state = 'needs_input' and pg_temp.ff_strangers(v) = 'looks', '2: a stranger looks at the finding, not at the sentence');
	perform pg_temp.cis_turn((pg_temp.st_stranger(v)).id);
	v_read := pg_temp.st_read((pg_temp.st_stranger(v)).id) -> 'toProve';
	perform pg_temp.base_assert(v_read = jsonb_build_object('kind', 'finding', 'says', 'A visitor sees what it costs.', 'part', 'the true price',
		'saw', 'The price is right in 5 of 20 cases.', 'repeat', 'Run check/cases.mjs.', 'commitSha', repeat('2', 40), 'liveSha', repeat('1', 40), 'before', null),
		'2: it knows both the version with the maker''s change and the one that is live: ' || v_read::text);
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_heard text;
begin
	perform pg_temp.ff_builds(v, '2', pg_temp.ff_false(true));
	perform pg_temp.st_tries(v, 'passed', 'I ran it: 5 of 20.');
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).ended_as = 'false' and (pg_temp.tp_entry(1)).ended_by_session_id = v
		and (pg_temp.tp_entry(1)).ended_note = 'The price is right in 5 of 20 cases. A stranger saw the same: I ran it: 5 of 20.', '3: seen by a stranger too, it ends as false');
	perform pg_temp.base_assert(pg_temp.ff_strangers(v) = 'looks, tries' and (pg_temp.st_stranger(v)).prompt like 'The range shown holds the true price.%' and pg_temp.st_hears() = '',
		'3: what holds is tried by its own sentence, and nobody is woken in between');
	perform pg_temp.base_assert(public.qorpera_to_prove_turn(pg_temp.st_stranger(v)) ->> 'doubted' = 'the true price', '3: its stranger hears which part was doubted, lest it says the same in other words');
	perform pg_temp.st_tries(v, 'passed', 'The range is there.');
	perform pg_temp.base_assert((pg_temp.cis_session(v)).state = 'ready' and (pg_temp.tp_entry(2)).ended_as = 'proven', '3: and is proven');
	v_heard := pg_temp.st_hears();
	perform pg_temp.base_assert(v_heard = E'verified_ready: Found false, and a stranger saw the same: "A visitor sees what it costs." The price is right in 5 of 20 cases.'
		|| E'\nA stranger tried it, and it works. The range is there.', '3: the Co-Founder hears both, once: ' || v_heard);
	perform pg_temp.base_assert((select count(*) = 1 from public.qorpera_coding_session_turns as turn where turn.worker_id = (pg_temp.cis_session(v)).worker_id), '3: in one turn of work');
	perform pg_temp.cis_all_paid('3');
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid;
begin
	perform pg_temp.ff_builds(v, '2', '{"part":"in under a minute","saw":"Everybody books the right day, but 6 of 8 needed more than two minutes.",
		"repeat":"Let somebody book with a clock beside them.","instead":{"says":"A visitor books the day they chose.","shownWhen":"Choose a day and book it."}}');
	perform pg_temp.st_tries(v, 'passed', 'It took me two minutes.');
	perform pg_temp.st_tries(v, 'passed', 'It booked that day.');
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).ended_as = 'false' and (pg_temp.tp_entry(1)).ended_note like '%6 of 8 needed more%' and (pg_temp.tp_entry(2)).ended_as = 'proven',
		'4: false in part is false, and only what holds is proven');
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_heard text;
begin
	perform pg_temp.ff_builds(v, '2', null);
	v_heard := pg_temp.st_hears();
	perform pg_temp.base_assert(pg_temp.ff_strangers(v) = 'nobody' and (pg_temp.tp_entry(1)).place = 'list' and (pg_temp.tp_entry(1)).ended_as is null and pg_temp.ff_waits(v),
		'5: silence sends no stranger, so it proves nothing: ' || pg_temp.ff_strangers(v) || ' ' || to_jsonb(pg_temp.cis_session(v))::text);
	perform pg_temp.base_assert(v_heard like 'untried_ready: %did not say whether its sentence holds%waits for a member''s yes.', '5: and that is told, by a name that does not say it is ready: ' || v_heard);
	perform pg_temp.ff_again(v);
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_to_prove_hand_ins where session_id = v), '5: a new turn begins with nothing said');
	perform pg_temp.ff_builds(v, '3', '{"shown":true}');
	perform pg_temp.base_assert(pg_temp.ff_strangers(v) = 'tries', '5: who says shown gets a stranger');
	perform pg_temp.st_tries(v, 'failed', 'No price.');
	perform pg_temp.base_assert((select followup like '%If this shows that the sentence is false in any part%toProveFalse.' from public.qorpera_surface_build_handbacks
		where session_id = v order by created_at desc limit 1), '5: who is sent back is told the other way out');
	perform pg_temp.ff_builds(v, '4', null);
	perform pg_temp.base_assert(pg_temp.ff_strangers(v) = 'tries' and pg_temp.ff_waits(v), '5: and says it anew for what it hands in next');
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_read jsonb;
begin
	perform pg_temp.ff_builds(v, '2', '{"shown":true}');
	perform pg_temp.st_tries(v, 'failed', 'I could not start it.');
	perform pg_temp.ff_builds(v, '3', pg_temp.ff_false());
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).ended_as is null and pg_temp.ff_strangers(v) = 'tries, looks', '6: an earlier no ends nothing: a stranger looks at what was found');
	perform pg_temp.cis_turn((pg_temp.st_stranger(v)).id);
	v_read := pg_temp.st_read((pg_temp.st_stranger(v)).id) -> 'toProve';
	perform pg_temp.base_assert(v_read ->> 'before' = 'I could not start it.', '6: and hears of it: ' || v_read::text);
	set local session_replication_role = replica;
	update public.qorpera_surface_sessions set prompt = E'An older wording.\nLook.' where tries_session_id = v and not origin_ref ? 'looksAt';
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.st_read((pg_temp.st_stranger(v)).id) #> '{toProve,before}' = 'null', '6: but not of a no to another wording');
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_next uuid; v_read jsonb;
begin
	perform pg_temp.ff_builds(v, '2', pg_temp.ff_false(true));
	perform pg_temp.st_tries(v, 'failed', 'It prints 19 of 20.');
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).place = 'list' and (pg_temp.tp_entry(1)).ended_as is null and (pg_temp.tp_entry(1)).fails = 0
		and (pg_temp.tp_entry(1)).last_seen = 'Called false, but a stranger did not see it: It prints 19 of 20.'
		and (public.qorpera_to_prove_taker((pg_temp.tp_entry(1)).id)).id is null, '7: what a stranger cannot see is no finding, and the entry is free again');
	perform pg_temp.base_assert(pg_temp.ff_strangers(v) = 'looks, tries' and not exists (select 1 from public.qorpera_surface_build_handbacks where session_id = v), '7: it sends no work back');
	perform pg_temp.st_tries(v, 'failed', 'No range.');
	perform pg_temp.base_assert((pg_temp.cis_session(v)).state = 'queued', '7: a change that does not work goes back for its own sake');
	perform pg_temp.ff_builds(v, '3', '{"shown":true}');
	perform pg_temp.st_tries(v, 'passed', 'Now it is there.');
	perform pg_temp.base_assert((pg_temp.cis_session(v)).state = 'ready' and pg_temp.st_hears() like 'verified_ready: Called false, but a stranger did not see it: %Now it is there.', '7: and is told');
	v_next := pg_temp.ff_other('Once more', 1);
	perform pg_temp.ff_builds(v_next, '5', '{"shown":true}');
	perform pg_temp.cis_turn((pg_temp.st_stranger(v_next)).id);
	v_read := pg_temp.st_read((pg_temp.st_stranger(v_next)).id) -> 'toProve';
	perform pg_temp.base_assert(v_read ->> 'kind' = 'stranger' and v_read ->> 'doubted' = 'the true price' and v_read::text not like '%5 of 20%',
		'7: the next stranger hears which part was doubted, and not by whom or why: ' || v_read::text);
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_seen text;
begin
	perform pg_temp.ff_direct();
	foreach v_seen in array array['passed', 'failed', null] loop begin
		perform pg_temp.ff_builds(v, '2', pg_temp.ff_false());
		perform pg_temp.st_tries(v, v_seen, 'Looked.');
		perform pg_temp.base_assert(pg_temp.ff_strangers(v) = 'looks' and pg_temp.ff_waits(v), '8: a change nobody tried waits for a yes, also where work is applied directly: '
			|| coalesce(v_seen, 'nothing') || ' ' || to_jsonb(pg_temp.cis_session(v))::text);
		perform pg_temp.base_assert(pg_temp.st_hears() like 'untried_ready: % false%waits for a member''s yes.', '8: and the Co-Founder hears what was found');
		raise exception using errcode = 'FF001';
	exception when sqlstate 'FF001' then null; end; end loop;
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_kind boolean;
begin
	foreach v_kind in array array[true, false] loop begin
		perform pg_temp.ff_direct();
		set local session_replication_role = replica;
		update public.qorpera_surface_sessions set applies_directly = v_kind where id = v;
		set local session_replication_role = origin;
		update public.qorpera_fill_places_companies set sentences_by = null;
		perform pg_temp.ff_builds(v, '2', null);
		perform pg_temp.base_assert((pg_temp.cis_session(v)).to_prove_id is not null and (pg_temp.cis_session(v)).verification_passed and pg_temp.ff_lands(v) = v_kind
			and public.qorpera_surface_approval_block(pg_temp.cis_session(v), null) is null, '8: where the sentences are switched off, an old session that still holds one goes on as before: '
			|| to_jsonb(pg_temp.cis_session(v))::text);
		raise exception using errcode = 'FF001';
	exception when sqlstate 'FF001' then null; end; end loop;
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_turn jsonb; v_heard text; v_case text;
begin
	foreach v_case in array array['Its sentence is not open any more', 'Its change is in conflict'] loop begin
		perform pg_temp.ff_direct();
		v_turn := pg_temp.cis_turn(v);
		perform pg_temp.cis_change(v, 'Range', '2', 'index.html');
		perform pg_temp.ff_says(v, '{"shown":true}');
		set local session_replication_role = replica;
		update public.qorpera_surface_sessions set checks_summary = '{"status":"passed","summary":"Built."}' where id = v;
		if v_case like 'Its sentence%' then update public.qorpera_to_prove set place = 'drawer' where id = (pg_temp.tp_entry(1)).id;
		else
			update public.qorpera_surface_changes set status = 'conflicted' where session_id = v;
			update public.qorpera_surface_sessions set review_policy = 'none' where id = v;
		end if;
		set local session_replication_role = origin;
		perform pg_temp.cis_done(v_turn, '2');
		v_heard := pg_temp.st_hears();
		perform pg_temp.base_assert((pg_temp.cis_session(v)).state = 'ready' and not pg_temp.ff_lands(v) and pg_temp.ff_strangers(v) = 'nobody'
			and public.qorpera_surface_approval_block(pg_temp.cis_session(v), null) is null, '8: nobody tried it, so it waits, and a member can say yes: ' || v_case);
		perform pg_temp.base_assert(v_heard like 'untried_ready: %' || v_case || '%', '8: and why is told: ' || v_heard);
		raise exception using errcode = 'FF001';
	exception when sqlstate 'FF001' then null; end; end loop;
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid;
begin
	perform pg_temp.ff_direct();
	perform pg_temp.ff_builds(v, '2', null);
	perform pg_temp.base_assert(pg_temp.ff_waits(v), '9: nor when its maker said nothing');
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid;
begin
	perform pg_temp.ff_direct();
	perform pg_temp.ff_builds(v, '2', pg_temp.ff_false(true));
	perform pg_temp.st_tries(v, 'passed', 'So it is.');
	perform pg_temp.base_assert(not pg_temp.ff_lands(v), '9: not yet');
	perform pg_temp.st_tries(v, 'passed', 'The range is there.');
	perform pg_temp.base_assert(pg_temp.ff_lands(v) and (pg_temp.cis_session(v)).verification_passed, '9: what was tried by its own sentence lands as before');
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid;
begin
	set local session_replication_role = replica;
	update public.qorpera_surface_sessions set review_policy = 'critic' where id = v;
	set local session_replication_role = origin;
	perform pg_temp.ff_builds(v, '2', null);
	perform pg_temp.base_assert((pg_temp.cis_session(v)).state = 'needs_input' and not (pg_temp.cis_session(v)).verification_passed
		and public.qorpera_to_prove_nobody_tried(v), '10: where the Co-Founder reviews, they still do');
	perform pg_temp.cis_approve(v);
	perform pg_temp.base_assert((pg_temp.cis_session(v)).state = 'ready' and (pg_temp.cis_session(v)).verification_passed and not pg_temp.ff_lands(v)
		and public.qorpera_surface_approval_block(pg_temp.cis_session(v), null) is null, '10: and their review counts, as before');
	perform pg_temp.base_assert((select reason = 'verified_ready' from public.qorpera_surface_escalations where session_id = v order by created_at desc, id desc limit 1),
		'10: so it is not called untried after that');
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_turn jsonb := pg_temp.cis_turn(v); v_read jsonb;
begin
	perform pg_temp.cis_change(v, 'Range', '2', 'index.html');
	perform pg_temp.ff_says(v, pg_temp.ff_false());
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_session_turn(%L, ''needs_input'', ''Which?'', ''{"text":"Which?"}'', null, null, %L)', v, v_turn ->> 'surfaceLease'));
	perform pg_temp.base_assert((pg_temp.ff_finding(v)).looked_at is null, '11: a question leaves the finding open');
	perform pg_temp.ff_runs(v, true);
	v_read := pg_temp.st_read(v) -> 'toProve';
	perform pg_temp.base_assert(v_read ->> 'kind' = 'found' and v_read -> 'looked' = 'false' and v_read -> 'owes' = 'false' and v_read ->> 'says' = 'A visitor sees what it costs.',
		'11: and a later turn still knows of it: ' || v_read::text);
	perform pg_temp.base_assert(pg_temp.ff_says(v, pg_temp.ff_false(true) - 'part' - 'saw' - 'repeat') = 'ok' and (pg_temp.tp_entry(2)).place = 'list', '11: and can say what holds');
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_next uuid; v_way text;
begin
	foreach v_way in array array['discarded', 'failed', 'agent', 'member'] loop begin
		perform pg_temp.ff_runs(v, false);
		perform pg_temp.cis_change(v, 'Range', '2', 'index.html');
		perform pg_temp.base_assert(pg_temp.ff_says(v, pg_temp.ff_false()) = 'ok', '12: false');
		if v_way = 'agent' then
			perform pg_temp.cis_service(format('select public.qorpera_native_surface_cancel_session_turn(%L, %L, ''Enough'')', pg_temp.clp_company(), v));
		elsif v_way = 'member' then
			perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_cancel_surface_session_turn(%L)', v));
		else
			update public.qorpera_surface_sessions set state = v_way, lease_token = null, lease_expires_at = null where id = v;
		end if;
		perform pg_temp.base_assert((pg_temp.ff_finding(v)).looked_at is not null and (pg_temp.ff_finding(v)).same is null
			and (pg_temp.tp_entry(1)).last_seen like 'Called false, and nobody else could look: %' and (pg_temp.tp_entry(1)).ended_as is null,
			'12: a finding nobody will look at is settled when its session ends: ' || v_way || ' ' || to_jsonb(pg_temp.ff_finding(v))::text);
		perform pg_temp.base_assert(not pg_temp.ff_lands(v), '12: and nothing lands');
		v_next := pg_temp.ff_other('The next one', 1);
		perform pg_temp.ff_builds(v_next, '6', pg_temp.ff_false());
		perform pg_temp.base_assert(pg_temp.ff_strangers(v_next) = 'looks', '12: so the next who finds the same can say so: ' || v_way);
		raise exception using errcode = 'FF001';
	exception when sqlstate 'FF001' then null; end; end loop;
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_number integer;
begin
	perform pg_temp.cis_turn(v);
	perform public.qorpera_to_prove_add(pg_temp.clp_company(), 'drawer', 'The range shown holds the true price.');
	perform pg_temp.base_assert(pg_temp.ff_says(v, pg_temp.ff_false(true)) like 'Entry 2 says that already%', '13: what holds may not stand on the list already');
	for v_number in 1 .. 7 loop perform public.qorpera_to_prove_add(pg_temp.clp_company(), 'list', 'Something else ' || v_number, 'Look', 'All'); end loop;
	perform pg_temp.base_assert(pg_temp.ff_says(v, '{"part":"p","saw":"s","repeat":"r","instead":{"says":"The eighth beside it.","shownWhen":"Look."}}') = 'ok', '13: in the place of the false one it fits');
	perform pg_temp.base_assert((select count(*) = 9 from public.qorpera_to_prove where place = 'list'), '13: until the false one is off');
	perform public.qorpera_to_prove_nobody_looks(v);
	perform pg_temp.base_assert((select count(*) = 8 from public.qorpera_to_prove where place = 'list') and (pg_temp.tp_entry(1)).place = 'drawer', '13: or in the drawer, when nobody saw it');
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_number integer;
begin
	perform pg_temp.cis_turn(v);
	for v_number in 1 .. 8 loop perform public.qorpera_to_prove_add(pg_temp.clp_company(), 'list', 'Something else ' || v_number, 'Look', 'All'); end loop;
	perform pg_temp.base_assert(pg_temp.ff_says(v, pg_temp.ff_false(true)) like 'The list holds eight%', '13: and never as the ninth');
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_heard text;
begin
	perform pg_temp.ff_builds(v, '2', pg_temp.ff_false(), false);
	perform pg_temp.base_assert((pg_temp.st_stranger(v)).origin_ref ->> 'triesCommit' = repeat('1', 40), '14: with nothing changed the stranger looks at what is there');
	perform pg_temp.st_tries(v, 'passed', 'I saw it.');
	v_heard := pg_temp.st_hears();
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).ended_as = 'false' and (pg_temp.cis_session(v)).state not in ('failed', 'needs_input', 'queued')
		and v_heard = 'verified_ready: Found false, and a stranger saw the same: "A visitor sees what it costs." The price is right in 5 of 20 cases.', '14: a finding alone is a whole piece of work: ' || v_heard);
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_read jsonb;
begin
	perform pg_temp.ff_builds(v, '2', pg_temp.ff_false());
	perform pg_temp.st_tries(v, 'passed', 'I saw it.');
	perform pg_temp.base_assert(pg_temp.ff_waits(v), '15: a change without a sentence waits');
	perform pg_temp.ff_again(v);
	perform pg_temp.cis_turn(v);
	v_read := pg_temp.st_read(v) -> 'toProve';
	perform pg_temp.base_assert(v_read ->> 'kind' = 'found' and v_read -> 'looked' = 'true' and v_read -> 'same' = 'true' and v_read -> 'owes' = 'true', '15: sent on, it owes a sentence: ' || v_read::text);
	perform pg_temp.cis_change(v, 'More', '3', 'more.html');
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_session_turn(%L, ''ready'', ''Done.'', null, null, null, %L)', v, (pg_temp.cis_session(v)).lease_token));
	perform pg_temp.base_assert((pg_temp.cis_session(v)).state = 'failed' and pg_temp.ff_strangers(v) = 'looks', '15: new work without one ends nowhere: ' || (pg_temp.cis_session(v)).state);
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid;
begin
	perform pg_temp.ff_builds(v, '2', pg_temp.ff_false());
	perform pg_temp.st_tries(v, 'passed', 'I saw it.');
	perform pg_temp.ff_again(v);
	perform pg_temp.ff_builds(v, '3', pg_temp.ff_false(true) - 'part' - 'saw' - 'repeat');
	perform pg_temp.base_assert(pg_temp.ff_strangers(v) = 'looks, tries' and (pg_temp.st_stranger(v)).prompt like 'The range shown%', '15: with one it is tried by that');
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid := pg_temp.cis('built')::uuid;
begin
	perform pg_temp.ff_builds(v, '2', pg_temp.ff_false());
	perform pg_temp.st_tries(v, 'passed', 'I saw it.');
	perform pg_temp.ff_runs(v, true);
	perform pg_temp.base_assert(pg_temp.st_read(v) -> 'toProve' = 'null', '15: what a member asks for owes none');
	perform pg_temp.cis_change(v, 'Asked', '3', 'asked.html');
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_session_turn(%L, ''ready'', ''Done.'', null, null, null, %L)', v, (pg_temp.cis_session(v)).lease_token));
	perform pg_temp.base_assert(pg_temp.ff_waits(v), '15: and waits for their yes');
end $$;
rollback to savepoint ff_ready;

do $$
declare v uuid;
begin
	update public.qorpera_surface_sessions set state = 'discarded' where id = pg_temp.cis('built')::uuid;
	update public.qorpera_fill_places_companies set sentences_by = 'session';
	v := pg_temp.ff_other('On its own', null);
	perform pg_temp.cis_turn(v);
	perform pg_temp.base_assert(pg_temp.st_own(v, 'A visitor can pay.') = 'ok', '16: a session with its own sentence');
	perform pg_temp.cis_change(v, 'Pay', '2', 'index.html');
	perform pg_temp.base_assert(pg_temp.ff_says(v, '{"part":"pay","saw":"No bank answers.","repeat":"Press Pay."}') = 'ok', '16: finds it false');
	perform pg_temp.base_assert(pg_temp.ff_says(v, '{"instead":{"says":"A visitor sees why he cannot pay yet.","shownWhen":"Press Pay: it says so."}}') = 'ok', '16: and may say afterwards what holds');
	perform pg_temp.cis_service(format('select public.qorpera_surface_complete_session_turn(%L, ''ready'', ''Done.'', null, null, null, %L)', v, (pg_temp.cis_session(v)).lease_token));
	perform pg_temp.st_tries(v, 'failed', 'It did pay.');
	perform pg_temp.base_assert((select place = 'drawer' and last_seen like 'Called false, but%' from public.qorpera_to_prove where says = 'A visitor can pay.'),
		'16: what was no finding goes to the drawer, where sessions write their own');
	perform pg_temp.st_tries(v, 'passed', 'It says so.');
	perform pg_temp.base_assert((pg_temp.cis_session(v)).state = 'ready', '16: and what holds is done');
end $$;

rollback;
