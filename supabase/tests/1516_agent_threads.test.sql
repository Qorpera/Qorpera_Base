-- @fixture 1481_a_stranger_tries_it.test.sql until "select pg_temp.cis_service(format('select public.qorpera_service_bootstrap_company_surfaces("

create function pg_temp.tr_runtime() returns void language plpgsql as $$
declare v_bundle public.qorpera_runtime_bundles; v_manifest jsonb;
begin
	select bundle.* into strict v_bundle from public.qorpera_active_runtime_bundle as active
	join public.qorpera_runtime_bundles as bundle on bundle.id = active.runtime_bundle_id where active.singleton;
	v_manifest := jsonb_set(v_bundle.manifest, '{implementation,packages/runtime/src/cloud-found-false.ts}', to_jsonb(repeat('e', 64)));
	insert into public.qorpera_runtime_bundles(bundle_key, version, manifest, sha256)
	select v_bundle.bundle_key, max(version) + 1, v_manifest, encode(extensions.digest(convert_to(v_manifest::text, 'utf8'), 'sha256'), 'hex')
	from public.qorpera_runtime_bundles where bundle_key = v_bundle.bundle_key returning * into strict v_bundle;
	update public.qorpera_active_runtime_bundle set runtime_bundle_id = v_bundle.id, runtime_bundle_sha256 = v_bundle.sha256 where singleton;
end $$;
create function pg_temp.tr_pulse() returns public.qorpera_surface_automations language sql as $$
	select * from public.qorpera_surface_automations where profile_id = pg_temp.clp_company() and key = 'cofounder-pulse'
$$;
create function pg_temp.tr_places(p_places integer) returns void language sql as $$
	delete from public.qorpera_plan_rooms;
	insert into public.qorpera_plan_rooms(share_id, hour, places, target, why, resets_at, reckoned_at)
	select id, date_trunc('hour', clock_timestamp()), p_places, p_places, 'ready', clock_timestamp() + interval '3 days', clock_timestamp()
	from public.qorpera_plan_shares where login_id = pg_temp.cis('login')::uuid
$$;
-- WHY: this file is one transaction, and what runs when a step is committed has to be run by hand.
create function pg_temp.tr_committed() returns void language plpgsql as $$
begin
	set constraints all immediate;
	set constraints all deferred;
end $$;
create function pg_temp.tr_thread(p_number integer default 1) returns public.qorpera_threads language sql as $$
	select * from public.qorpera_threads where profile_id = pg_temp.clp_company() and number = p_number
$$;
create function pg_temp.tr_round(p_number integer default 1) returns public.qorpera_thread_rounds language sql as $$
	select * from public.qorpera_thread_rounds where thread_id = (pg_temp.tr_thread(p_number)).id order by number desc limit 1
$$;
create function pg_temp.tr_hand_in(p_thing text, p_number integer default 1) returns public.qorpera_thread_hand_ins language sql as $$
	select hand_in.* from public.qorpera_thread_hand_ins as hand_in join public.qorpera_surfaces as surface on surface.id = hand_in.surface_id and surface.slug = p_thing
	where hand_in.thread_id = (pg_temp.tr_thread(p_number)).id order by hand_in.asked_at desc, hand_in.id limit 1
$$;
create function pg_temp.tr_talk(p_number integer default 1) returns text language sql as $$
	select string_agg(format('%s%s %s: %s', seq, case when wakes then '!' when word then '.' else '' end, kind, left(says, 160)), E'\n' order by seq)
	from public.qorpera_thread_entries where thread_id = (pg_temp.tr_thread(p_number)).id
$$;
create function pg_temp.tr_pass() returns void language plpgsql as $$
begin
	perform pg_temp.tr_committed();
	perform pg_temp.cis_claim('sessions');
end $$;
create function pg_temp.tr_token(p_number integer default 1) returns uuid language sql as $$
	select lease_token from public.qorpera_coding_sessions where worker_id = (pg_temp.tr_thread(p_number)).worker_id
$$;
create function pg_temp.tr_executor(p_number integer, p_call text, p_more text default '') returns jsonb language sql as $$
	select pg_temp.cis_service(format('select public.%I(%L, %L%s)', p_call, (pg_temp.tr_thread(p_number)).worker_id, pg_temp.tr_token(p_number), p_more))
$$;
create function pg_temp.tr_claims(p_number integer default 1) returns jsonb language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread(p_number)).due is not null, 'a round is due: ' || to_jsonb(pg_temp.tr_thread(p_number))::text || E'\n' || coalesce(pg_temp.tr_talk(p_number), ''));
	v := pg_temp.cis_service('select public.qorpera_claim_coding_session(''exec-1461'', 60)');
	perform pg_temp.base_assert(v is null and (pg_temp.tr_round(p_number)).ended_at is null and (pg_temp.tr_thread(p_number)).due is null, 'one claim opens the round: ' || to_jsonb(pg_temp.tr_thread(p_number))::text);
	v := pg_temp.cis_service('select public.qorpera_claim_coding_session(''exec-1461'', 60)');
	perform pg_temp.base_assert(v ->> 'workerId' = (pg_temp.tr_thread(p_number)).worker_id::text, 'and the next takes it: ' || coalesce(v::text, 'none'));
	return v;
end $$;
create function pg_temp.tr_checks_out(p_claim jsonb, p_number integer default 1) returns void language plpgsql as $$
declare v jsonb;
begin
	select jsonb_agg(jsonb_build_object('surfaceId', thing.value ->> 'surfaceId', 'path', format('/company/code/%s/%s/worktrees/%s', thing.value #>> '{repository,owner}',
		thing.value #>> '{repository,name}', p_claim ->> 'workerId'), 'mainSha', repeat('1', 40), 'headSha', repeat('1', 40), 'behindMain', 0, 'stillHolds', null))
	into v from jsonb_array_elements(p_claim #> '{thread,things}') as thing(value);
	perform pg_temp.base_assert(pg_temp.tr_executor(p_number, 'qorpera_thread_checked_out', format(', %L', v)) ->> 'recorded' = jsonb_array_length(v)::text, 'every thing is checked out');
end $$;
create function pg_temp.tr_runs(p_number integer default 1) returns jsonb language plpgsql as $$
declare v_begin jsonb; v_binding jsonb; v_worker constant uuid := (pg_temp.tr_thread(p_number)).worker_id;
begin
	v_begin := pg_temp.tr_executor(p_number, 'qorpera_begin_coding_turn', ', ''{}''');
	perform pg_temp.base_assert(v_begin ->> 'occurrenceId' is not null, 'its turn begins: ' || v_begin::text);
	v_binding := pg_temp.cwf_go(pg_temp.cwf_worker_wake(v_worker));
	update public.qorpera_coding_sessions set vm_allocation_id = extensions.gen_random_uuid() where worker_id = v_worker;
	return v_binding;
end $$;
create function pg_temp.tr_starts(p_number integer default 1) returns jsonb language plpgsql as $$
begin
	perform pg_temp.tr_checks_out(pg_temp.tr_claims(p_number), p_number);
	return pg_temp.tr_runs(p_number);
end $$;
create function pg_temp.tr_calls(p_binding jsonb, p_call text, p_args jsonb default '{}') returns jsonb language plpgsql as $$
declare v_args text;
begin
	select string_agg(format(', %s => %L', arg.key, case when jsonb_typeof(arg.value) = 'string' then arg.value #>> '{}' else arg.value::text end), '') into v_args from jsonb_each(p_args) as arg;
	return pg_temp.cis_service(format('select public.%I(p_binding => %L%s)', p_call, p_binding, coalesce(v_args, '')));
exception when others then return jsonb_build_object('error', sqlerrm, 'state', sqlstate);
end $$;
create function pg_temp.tr_hands(p_binding jsonb, p_thing text, p_head text, p_says text, p_key text default null) returns jsonb language sql as $$
	select pg_temp.tr_calls(p_binding, 'qorpera_thread_hands_in', jsonb_build_object('p_hand_in', jsonb_build_object('key', coalesce(p_key, p_thing || p_head), 'thing', p_thing, 'headSha', repeat(p_head, 40),
		'title', 'Work ' || p_head, 'summary', 'What was done.', 'says', p_says, 'shownWhen', 'Open it and look.')))
$$;
create function pg_temp.tr_checks(p_number integer default 1) returns text language plpgsql as $$
declare v_item jsonb; v_said text := ''; v jsonb;
begin
	for v_item in select item.value from jsonb_array_elements(pg_temp.tr_executor(p_number, 'qorpera_thread_hand_ins_to_check') -> 'handIns') as item(value) loop
		v := pg_temp.tr_executor(p_number, 'qorpera_thread_hand_in_checked', format(', %L, %L', v_item ->> 'handInId', jsonb_build_object('outcome', 'staged', 'parentSha', repeat('1', 40),
			'headSha', v_item ->> 'headSha', 'affectedPaths', jsonb_build_array(left(v_item ->> 'headSha', 1) || '.html'), 'diffStats', '{"filesChanged":1,"additions":9,"deletions":2}'::jsonb)));
		v_said := v_said || (v ->> 'state') || ' ';
	end loop;
	return btrim(v_said);
end $$;
create function pg_temp.tr_over(p_binding jsonb, p_left text default 'Done.', p_more jsonb default '{}', p_number integer default 1) returns text language plpgsql as $$
declare v jsonb; v_checked text;
begin
	v := pg_temp.tr_calls(p_binding, 'qorpera_thread_leaves', jsonb_build_object('p_heard_to', (select max(seq) from public.qorpera_thread_entries where thread_id = (pg_temp.tr_thread(p_number)).id),
		'p_leaves', jsonb_build_object('conversationId', 'conversation-1', 'resumed', false, 'left', p_left, 'sign', null, 'called', null, 'calledWhy', null, 'stopped', false) || p_more));
	perform pg_temp.base_assert(v = '{"recorded":true}', 'it leaves: ' || v::text);
	v_checked := pg_temp.tr_checks(p_number);
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L, p_outcome => ''succeeded'', p_summary => ''Done.''))',
		(pg_temp.tr_thread(p_number)).worker_id, pg_temp.tr_token(p_number)));
	perform pg_temp.c4_end_job((p_binding ->> 'runId')::uuid, 'completed');
	perform pg_temp.tr_committed();
	return v_checked;
end $$;

do $$
begin
	perform pg_temp.cis_service(format('select public.qorpera_service_bootstrap_company_surfaces(%L, %L)', pg_temp.clp_company(), pg_temp.cis_dana()));
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_automation_login(%L, true)', (pg_temp.tr_pulse()).id));
	insert into public.qorpera_plan_room_companies(profile_id) values (pg_temp.clp_company());
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_plan_share(%L, %L, 100)', pg_temp.clp_company(), pg_temp.cis('login')));
	perform pg_temp.clp_clear();
	update public.qorpera_wake_occurrences set status = 'cancelled', finished_at = clock_timestamp() where status = 'queued';
	perform pg_temp.tr_places(3);
	update public.qorpera_surface_automations set last_run_at = clock_timestamp() - interval '1 minute', next_run_at = clock_timestamp() + interval '20 hours', status = 'idle', enabled = true
	where id = (pg_temp.tr_pulse()).id;
	perform pg_temp.tr_runtime();
	perform pg_temp.base_claims('service_role');
	insert into public.qorpera_fill_places_companies(profile_id, sentences_by, threads_from) values (pg_temp.clp_company(), 'session', clock_timestamp());
	perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'Somebody with a broken bike gets a time today, alone, on a phone.', 'Booking', null);
end $$;
savepoint tr_ready;

do $$
declare v_claim jsonb; v jsonb; v_binding jsonb; v_turn jsonb; v_site uuid; v_app uuid;
begin
	v_claim := pg_temp.tr_claims();
	perform pg_temp.base_assert(v_claim #>> '{thread,number}' = '1' and v_claim #>> '{thread,round}' = '1' and v_claim #>> '{repository,name}' = 'desk'
		and (select string_agg(thing.value ->> 'slug', ',') from jsonb_array_elements(v_claim #> '{thread,things}') as thing(value)) = 'shop,portal', '1: the claim carries the thread and its things: ' || v_claim::text);
	perform pg_temp.tr_checks_out(v_claim);
	v_binding := pg_temp.tr_runs();
	v_turn := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v_turn ->> 'schema' = 'qorpera.thread-turn/v1' and v_turn #>> '{round,reason}' = 'place' and v_turn -> 'resumes' = 'null', '1: the turn: ' || v_turn::text);
	v := pg_temp.tr_hands(v_binding, 'shop', '2', 'One gets from the front page to a booked time.');
	perform pg_temp.base_assert(v ->> 'revises' = 'false' and v ->> 'handInId' is not null, '1: a hand-in: ' || v::text);
	perform pg_temp.base_assert(pg_temp.tr_hands(v_binding, 'shop', '2', 'One gets from the front page to a booked time.') = v, '1: the same key, the same answer');
	perform pg_temp.tr_hands(v_binding, 'portal', '3', 'One can pick a time on a phone.');
	perform pg_temp.base_assert(pg_temp.tr_over(v_binding, 'One can book.') = 'trying trying', '2: each is tried by a stranger of its own: ' || to_jsonb(pg_temp.tr_hand_in('shop'))::text);
	v_site := (pg_temp.tr_hand_in('shop')).session_id;
	v_app := (pg_temp.tr_hand_in('portal')).session_id;
	perform pg_temp.base_assert((pg_temp.cis_session(v_site)).worker_id is null and (pg_temp.cis_session(v_site)).thread_id = (pg_temp.tr_thread()).id, '2: no hand-in names the worker');
	perform pg_temp.st_tries(v_site, 'passed', 'I booked Wednesday at ten.');
	perform pg_temp.st_tries(v_app, 'failed', 'The button lies under the keyboard.');
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting' and (pg_temp.tr_hand_in('portal')).state = 'sent_back', '3: one waits for a yes, one comes back: ' || pg_temp.tr_talk());

	v_binding := pg_temp.tr_starts();
	v_turn := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v_turn #>> '{round,reason}' = 'sent_back' and v_turn ->> 'resumes' = 'conversation-1' and v_turn::text like '%The button lies under the keyboard.%',
		'4: the next round knows why, in the same conversation: ' || v_turn::text);
	perform pg_temp.base_assert(pg_temp.tr_hands(v_binding, 'portal', '4', 'One can pick a time on a phone.') ->> 'revises' = 'true', '4: handed in again');
	perform pg_temp.base_assert(pg_temp.tr_over(v_binding) = 'trying' and (pg_temp.tr_hand_in('portal')).session_id = v_app, '4: in the same envelope');
	perform pg_temp.st_tries(v_app, 'passed', 'Now it works.');
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('portal')).state = 'waiting', '5: both wait: ' || pg_temp.tr_talk());
end $$;

rollback;
