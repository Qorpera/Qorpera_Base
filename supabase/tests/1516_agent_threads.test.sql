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
	update public.qorpera_code_repositories set care_enabled = false where care_enabled;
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
	update public.qorpera_threads set rests_until = clock_timestamp() + interval '1 day', due = null, due_at = null, due_binding = null where number <> p_number;
	perform pg_temp.tr_pass();
	update public.qorpera_threads set rests_until = null where number <> p_number;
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
	v := pg_temp.tr_calls(p_binding, 'qorpera_thread_leaves', jsonb_build_object('p_heard_to', (pg_temp.tr_thread(p_number)).last_seq,
		'p_leaves', jsonb_build_object('conversationId', 'conversation-1', 'resumed', false, 'left', p_left, 'sign', null, 'called', null, 'calledWhy', null, 'stopped', false) || p_more));
	perform pg_temp.base_assert(v = '{"recorded":true}', 'it leaves: ' || v::text);
	v_checked := pg_temp.tr_checks(p_number);
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L, p_outcome => ''succeeded'', p_summary => ''Done.''))',
		(pg_temp.tr_thread(p_number)).worker_id, pg_temp.tr_token(p_number)));
	perform pg_temp.c4_end_job((p_binding ->> 'runId')::uuid, 'completed');
	perform pg_temp.tr_committed();
	return v_checked;
end $$;

create function pg_temp.tr_tries(p_session uuid, p_status text, p_saw text) returns void language plpgsql as $$
begin
	update public.qorpera_threads set rests_until = clock_timestamp() + interval '1 day', due = null, due_at = null, due_binding = null;
	perform pg_temp.st_tries(p_session, p_status, p_saw);
	update public.qorpera_threads set rests_until = null;
end $$;
create function pg_temp.tr_words(p_number integer, p_after bigint) returns text language sql as $$
	select coalesce(string_agg(kind || case when wakes then '!' else '' end, ' ' order by seq), '') from public.qorpera_thread_entries
	where thread_id = (pg_temp.tr_thread(p_number)).id and seq > p_after and from_kind = 'platform' and kind <> 'round_ended'
$$;
create function pg_temp.tr_last(p_number integer default 1) returns bigint language sql as $$
	select last_seq from public.qorpera_threads where id = (pg_temp.tr_thread(p_number)).id
$$;
create function pg_temp.tr_dana(p_sql text) returns jsonb language plpgsql as $$
declare v jsonb := pg_temp.cis_member(pg_temp.cis_dana(), p_sql);
begin
	perform pg_temp.tr_committed();
	return v;
end $$;
create function pg_temp.tr_job(p_kind text) returns jsonb language plpgsql as $$
declare v jsonb := pg_temp.cis_claim('code_repo') -> p_kind;
begin
	perform pg_temp.base_assert(jsonb_array_length(v) = 1, 'one job in ' || p_kind || ': ' || v::text);
	return v -> 0;
end $$;
create function pg_temp.tr_merged(p_status text, p_before text, p_after text, p_paths text[] default null) returns void language plpgsql as $$
declare v_job jsonb := pg_temp.tr_job('merges');
begin
	perform public.qorpera_surface_complete_merge(p_job_id => (v_job ->> 'jobId')::uuid, p_status => p_status, p_main_before => repeat(p_before, 40),
		p_main_after => case when p_status = 'landed' then repeat(p_after, 40) end, p_conflict_paths => p_paths, p_lease_token => (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.tr_committed();
end $$;
create function pg_temp.tr_published(p_head text) returns void language plpgsql as $$
declare v_job jsonb := pg_temp.tr_job('publishes');
begin
	perform public.qorpera_surface_complete_publish((v_job ->> 'jobId')::uuid, 'published', repeat(p_head, 40), null, (v_job ->> 'leaseToken')::uuid);
	perform pg_temp.tr_committed();
end $$;
create function pg_temp.tr_yes(p_hand_in public.qorpera_thread_hand_ins) returns void language sql as $$
	select pg_temp.tr_dana(format('select public.qorpera_approve_session_all(%L)', p_hand_in.session_id))::text::void
$$;
create function pg_temp.tr_quiet() returns boolean language sql as $$
	select not exists (select 1 from public.qorpera_surface_sessions where state in ('queued', 'reconciling') and tries_session_id is null)
		and not exists (select 1 from public.qorpera_surface_reconciliations) and not exists (select 1 from public.qorpera_surface_escalations)
$$;
create function pg_temp.tr_two_wait(p_number integer default 1, p_heads text default '23') returns void language plpgsql as $$
declare v_binding jsonb := pg_temp.tr_starts(p_number);
begin
	perform pg_temp.tr_hands(v_binding, 'shop', substr(p_heads, 1, 1), format('Thread %s shows one thing on the website (%s).', p_number, p_heads));
	perform pg_temp.tr_hands(v_binding, 'portal', substr(p_heads, 2, 1), format('Thread %s shows one thing in the app (%s).', p_number, p_heads));
	perform pg_temp.base_assert(pg_temp.tr_over(v_binding, 'Two things.', '{}', p_number) = 'trying trying', 'two are tried');
	perform pg_temp.tr_tries((pg_temp.tr_hand_in('shop', p_number)).session_id, 'passed', 'I saw it.');
	perform pg_temp.tr_tries((pg_temp.tr_hand_in('portal', p_number)).session_id, 'passed', 'I saw that too.');
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop', p_number)).state = 'waiting' and (pg_temp.tr_hand_in('portal', p_number)).state = 'waiting', 'both wait: ' || pg_temp.tr_talk(p_number));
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
create function pg_temp.tr_shown(p_hand_in public.qorpera_thread_hand_ins) returns jsonb language sql as $$
	select jsonb_build_object(p_hand_in.change_id, p_hand_in.head_sha)
$$;
create function pg_temp.tr_breaks(p_binding jsonb) returns void language plpgsql as $$
begin
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L, p_outcome => ''failed'', p_summary => ''It broke.''))', (pg_temp.tr_thread()).worker_id, pg_temp.tr_token()));
	perform pg_temp.c4_end_job((p_binding ->> 'runId')::uuid, 'failed');
end $$;
create function pg_temp.tr_adds(p_head text, p_says text) returns void language plpgsql as $$
declare v_binding jsonb;
begin
	update public.qorpera_threads set rests_until = null where rests_until is not null;
	v_binding := pg_temp.tr_starts();
	if p_head is not null then perform pg_temp.tr_hands(v_binding, 'shop', p_head, p_says); end if;
	perform pg_temp.tr_over(v_binding);
	if p_head is not null then perform pg_temp.tr_tries((pg_temp.tr_hand_in('shop')).session_id, 'passed', 'I saw it.'); end if;
	perform pg_temp.tr_pass();
end $$;
create function pg_temp.tr_letters_on() returns void language plpgsql as $$
begin
	execute 'create or replace function public.qorpera_agreement_mails_on() returns boolean language sql stable security definer set search_path = '''' as ''select true''';
	update public.qorpera_fill_places_companies set letters_from = clock_timestamp() where profile_id = pg_temp.clp_company();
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
	perform pg_temp.tr_tries(v_site, 'passed', 'I booked Wednesday at ten.');
	perform pg_temp.tr_tries(v_app, 'failed', 'The button lies under the keyboard.');
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting' and (pg_temp.tr_hand_in('portal')).state = 'sent_back', '3: one waits for a yes, one comes back: ' || pg_temp.tr_talk());

	v_binding := pg_temp.tr_starts();
	v_turn := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v_turn #>> '{round,reason}' = 'sent_back' and v_turn ->> 'resumes' = 'conversation-1' and v_turn::text like '%The button lies under the keyboard.%',
		'4: the next round knows why, in the same conversation: ' || v_turn::text);
	perform pg_temp.base_assert(pg_temp.tr_hands(v_binding, 'portal', '4', 'One can pick a time on a phone.') ->> 'revises' = 'true', '4: handed in again');
	perform pg_temp.base_assert(pg_temp.tr_over(v_binding) = 'trying' and (pg_temp.tr_hand_in('portal')).session_id = v_app, '4: in the same envelope');
	perform pg_temp.tr_tries(v_app, 'passed', 'Now it works.');
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('portal')).state = 'waiting', '5: both wait: ' || pg_temp.tr_talk());
	v := pg_temp.tr_dana(format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id));
	perform pg_temp.base_assert((select jsonb_object_agg(entry.value ->> 'kind' || (entry.value #>> '{about,title}'), entry.value #>> '{about,saw}') from jsonb_array_elements(v -> 'entries') as entry(value)
		where entry.value ->> 'kind' in ('sent_back', 'passed')) = '{"passedWork 2":"I booked Wednesday at ten.","passedWork 4":"Now it works.","sent_backWork 3":"The button lies under the keyboard."}',
		'5: each line keeps the title of its moment and what was seen: ' || v::text);
	perform pg_temp.base_assert(v #>> '{thread,needsYou}' = '2' and (select bool_and(hand_in.value -> 'mayDecide' = 'true' and hand_in.value #> '{tried,worked}' = 'true') from jsonb_array_elements(v -> 'handIns') as hand_in(value))
		and v ->> 'heardTo' = (pg_temp.tr_thread()).heard_to::text, '5: two things need whoever may decide: ' || v::text);
end $$;
rollback to savepoint tr_ready;

do $$
declare v_last bigint; v jsonb;
begin
	perform pg_temp.tr_two_wait();
	v_last := pg_temp.tr_last();
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'landing', '6: a yes, and it is on its way: ' || pg_temp.tr_talk());
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'landed' and pg_temp.tr_words(1, v_last) = 'landed', '6: landed, as a word that wakes nobody: ' || pg_temp.tr_talk());
	perform pg_temp.tr_dana(format('select public.qorpera_publish_surface(%L)', pg_temp.cis('shop')));
	perform pg_temp.tr_published('a');
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'live' and pg_temp.tr_words(1, v_last) = 'landed live', '6: live: ' || pg_temp.tr_talk());
	perform pg_temp.base_assert(pg_temp.tr_quiet(), '6: and nothing else was started, and the Co-Founder not woken');
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((select ended_as = 'moved' and moved = '{live,stranger}' from public.qorpera_thread_rounds where number = 1), '6: so the round moved the goal: ' || to_jsonb(pg_temp.tr_round())::text);
	v := pg_temp.tr_claims();
	perform pg_temp.base_assert((select thing.value -> 'settled' = jsonb_build_array(jsonb_build_object('state', 'landed', 'headSha', repeat('2', 40))) and thing.value -> 'recorded' = 'false'
		from jsonb_array_elements(v #> '{thread,things}') as thing(value) where thing.value ->> 'slug' = 'shop') and (select thing.value -> 'settled' = '[]' and thing.value -> 'recorded' = 'true'
		from jsonb_array_elements(v #> '{thread,things}') as thing(value) where thing.value ->> 'slug' = 'portal'), '6: the next claim says what is settled and what is recorded: ' || v::text);
end $$;
rollback to savepoint tr_ready;

do $$
declare v_last bigint; v jsonb;
begin
	perform pg_temp.tr_two_wait();
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.tr_merged('landed', '1', 'a');
	v_last := pg_temp.tr_last();
	perform pg_temp.tr_dana(format('select public.qorpera_undo_surface_change(%L)', (pg_temp.tr_hand_in('shop')).change_id));
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'landed', '7: it is not taken back before it is: ' || pg_temp.tr_talk());
	perform pg_temp.tr_merged('landed', 'a', 'b');
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'undone' and pg_temp.tr_words(1, v_last) like '%undone!%', '7: taken back, and that starts a round: ' || pg_temp.tr_talk());
	perform pg_temp.base_assert((pg_temp.cis_session((pg_temp.tr_hand_in('shop')).session_id)).state = 'discarded' and public.qorpera_thread_settled((pg_temp.tr_thread()).id, (pg_temp.tr_hand_in('shop')).repository)
		= jsonb_build_array(jsonb_build_object('state', 'undone', 'headSha', repeat('2', 40))) and pg_temp.tr_quiet(), '7: nothing of it waits for a yes again');
	v := pg_temp.tr_calls(pg_temp.tr_starts(), 'qorpera_thread_turn');
	perform pg_temp.base_assert(v #>> '{round,reason}' = 'sent_back' and v -> 'resumes' = 'null', '7: the piece is settled, so the next round begins with a fresh head: ' || v::text);
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb; v_worker uuid; v_no public.qorpera_thread_hand_ins; v jsonb; v_last bigint;
begin
	perform pg_temp.tr_two_wait();
	v_no := pg_temp.tr_hand_in('shop');
	v_binding := pg_temp.tr_starts();
	v_worker := (pg_temp.tr_thread()).worker_id;
	v_last := pg_temp.tr_last();
	perform pg_temp.tr_dana(format('select public.qorpera_discard_surface_session(%L, ''Too loud.'')', v_no.session_id));
	perform pg_temp.base_assert((select state = 'active' from public.qorpera_runtime_workers where id = v_worker) and (select phase = 'running' and archived_at is null from public.qorpera_coding_sessions where worker_id = v_worker),
		'8: a no to one thing stops nothing of the thread');
	perform pg_temp.base_assert((pg_temp.tr_hand_in('portal')).state = 'waiting' and (select state = 'dropped' from public.qorpera_thread_hand_ins where id = v_no.id)
		and not exists (select 1 from public.qorpera_surface_jobs where kind = 'cleanup_session' and payload ->> 'workerId' = v_worker::text), '8: and leaves its other hand-in and its checkout');
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_words', jsonb_build_object('p_heard_to', v_last));
	perform pg_temp.base_assert(v #>> '{words,0,says}' like 'A member said no to "Work 2": Too loud.%' and v #>> '{words,0,handInId}' = v_no.id::text and v -> 'stop' = 'null', '8: the round that runs hears it: ' || v::text);
	v := pg_temp.tr_hands(v_binding, 'shop', '5', 'The website shows it quietly.');
	perform pg_temp.base_assert(v ->> 'revises' = 'false', '8: what is handed in after a no is something new');
	v := pg_temp.tr_executor(1, 'qorpera_thread_hand_ins_to_check');
	perform pg_temp.base_assert(v #> '{handIns,0,settled}' = jsonb_build_array(jsonb_build_object('state', 'dropped', 'headSha', repeat('2', 40))), '8: and the executor is told which work was refused, as it stands now: ' || v::text);
	perform pg_temp.tr_executor(1, 'qorpera_thread_hand_in_checked', format(', %L, %L', v #>> '{handIns,0,handInId}', '{"outcome":"refused","says":"It still holds what a member said no to."}'));
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'refused' and pg_temp.tr_words(1, v_last) = 'dropped! refused!', '8: so a no sticks: ' || pg_temp.tr_talk());
end $$;
rollback to savepoint tr_ready;

do $$
declare v_last bigint;
begin
	perform pg_temp.tr_two_wait();
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	v_last := pg_temp.tr_last();
	perform pg_temp.tr_merged('conflicted', '1', null, array['index.html']);
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'sent_back' and pg_temp.tr_words(1, v_last) = 'sent_back!' and (pg_temp.tr_hand_in('shop')).last_word like '%index.html%', '9: a clash at the landing comes back to the thread: '
		|| pg_temp.tr_talk());
	perform pg_temp.base_assert(pg_temp.tr_quiet(), '9: and nobody else is set to work on it: ' || (select coalesce(jsonb_agg(to_jsonb(e)), '[]')::text from public.qorpera_surface_escalations as e));
end $$;
rollback to savepoint tr_ready;

do $$
declare v_last bigint;
begin
	perform pg_temp.tr_two_wait();
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	v_last := pg_temp.tr_last();
	perform pg_temp.tr_merged('failed', '1', null);
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting' and pg_temp.tr_words(1, v_last) = 'not_landed' and pg_temp.tr_quiet(), '9: one that could not land just now waits for another yes: ' || pg_temp.tr_talk());
end $$;
rollback to savepoint tr_ready;

do $$
declare v_last bigint; v_build uuid := extensions.gen_random_uuid(); v_hand_in public.qorpera_thread_hand_ins;
begin
	perform pg_temp.tr_two_wait();
	v_hand_in := pg_temp.tr_hand_in('shop');
	v_last := pg_temp.tr_last();
	perform public.qorpera_thread_build_fails(pg_temp.cis_session(v_hand_in.session_id), 'preview', v_hand_in.title, 'PREVIEW_BUILD_FAILED: cannot find module');
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'sent_back' and pg_temp.tr_words(1, v_last) = 'sent_back!' and (pg_temp.tr_hand_in('shop')).last_word like '%cannot find module%' and pg_temp.tr_quiet(),
		'10: what cannot be built comes back: ' || pg_temp.tr_talk());
	perform pg_temp.base_assert(pg_get_functiondef('public.qorpera_surface_build_hand_back(uuid)'::regprocedure) like '%perform public.qorpera_thread_build_fails(v_session, v_kind, v_change.title, v_build.error_detail);%',
		'10: and the function that hears of a failed build says it there');
end $$;
rollback to savepoint tr_ready;

do $$
declare v_last bigint; v_entry public.qorpera_thread_entries;
begin
	perform pg_temp.tr_two_wait();
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.tr_merged('landed', '1', 'a');
	v_last := pg_temp.tr_last();
	perform public.qorpera_thread_build_fails(pg_temp.cis_session((pg_temp.tr_hand_in('shop')).session_id), 'publish', 'Work 2', E'PREVIEW_BUILD_FAILED\ncannot find module');
	perform pg_temp.base_assert(pg_temp.tr_words(1, v_last) = '', '10: a publish that failed is told at the commit');
	perform pg_temp.tr_committed();
	select * into v_entry from public.qorpera_thread_entries where thread_id = (pg_temp.tr_thread()).id and seq > v_last;
	perform pg_temp.base_assert(pg_temp.tr_words(1, v_last) = 'sent_back!' and v_entry.says like 'The live site could not be built with "Work 2", which is on main%cannot find module' and v_entry.about = '{"title":"Work 2","saw":"PREVIEW_BUILD_FAILED\ncannot find module"}'
		and (pg_temp.tr_hand_in('shop')).state = 'landed', '10: and what has landed has landed: ' || to_jsonb(v_entry)::text);
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb; v jsonb; v_worker uuid;
begin
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'The website shows one thing.');
	v_worker := (pg_temp.tr_thread()).worker_id;
	set local session_replication_role = replica;
	update public.qorpera_coding_sessions set lease_until = clock_timestamp() - interval '1 second' where worker_id = v_worker;
	set local session_replication_role = origin;
	v := pg_temp.cis_service('select public.qorpera_claim_coding_session(''exec-1461'', 60)');
	perform pg_temp.base_assert(v is null and (select state = 'failed' from public.qorpera_runtime_workers where id = v_worker), '11: the executor is gone, and the turn with it');
	perform pg_temp.c4_end_job((v_binding ->> 'runId')::uuid, 'failed');
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_round()).ended_as = 'failed' and (pg_temp.tr_hand_in('shop')).state = 'asked' and (pg_temp.tr_thread()).rests_until > clock_timestamp()
		and (public.qorpera_thread_now(pg_temp.tr_thread())).now = 'stopped' and (pg_temp.tr_thread()).trouble like 'The coding executor stopped responding%', '11: the thread says what stopped it: ' || to_jsonb(pg_temp.tr_thread())::text);
	update public.qorpera_threads set rests_until = clock_timestamp() - interval '1 second';
	v := pg_temp.tr_claims();
	perform pg_temp.base_assert((pg_temp.tr_round()).reason = 'cut_off' and (pg_temp.tr_round()).number = 2, '11: then it goes on');
	perform pg_temp.tr_checks_out(v);
	perform pg_temp.base_assert(pg_temp.tr_checks() = 'trying', '11: and what was handed in is offered again, before anything new');
	perform pg_temp.base_assert(pg_temp.tr_checks() = '', '11: once');
	v := pg_temp.tr_executor(1, 'qorpera_thread_hand_in_checked', format(', %L, %L', (pg_temp.tr_hand_in('shop')).id, '{"outcome":"refused","says":"No."}'));
	perform pg_temp.base_assert(v = '{"state":"trying"}' and (pg_temp.tr_hand_in('shop')).state = 'trying', '11: an answer that comes again changes nothing');
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb; v_first uuid; v_last bigint; v_envelope uuid;
begin
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'The website shows one thing.');
	perform pg_temp.tr_over(v_binding);
	v_envelope := (pg_temp.tr_hand_in('shop')).session_id;
	v_first := (pg_temp.st_stranger(v_envelope)).id;
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_round()).ended_at is null and (pg_temp.tr_thread()).due is null and (public.qorpera_thread_now(pg_temp.tr_thread())).now = 'being_tried', '12: while it is tried the thread gives the stranger its place');
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Make it bigger.'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
	v_last := pg_temp.tr_last();
	v_binding := pg_temp.tr_starts();
	perform pg_temp.base_assert((pg_temp.tr_round()).reason = 'words' and (pg_temp.tr_round()).resumes = 'conversation-1' and not (select counted from public.qorpera_thread_rounds where number = 1), '12: but a person''s words wait for nobody');
	perform pg_temp.base_assert(pg_temp.tr_hands(v_binding, 'shop', '3', 'The website shows one thing.') ->> 'revises' = 'true', '12: it may be handed in again meanwhile');
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.cis_session(v_first)).state = 'discarded' and (pg_temp.tr_hand_in('shop')).state = 'asked' and pg_temp.tr_words(1, v_last) = '', '12: the stranger is sent home and says nothing: ' || pg_temp.tr_talk());
	perform pg_temp.base_assert(pg_temp.tr_over(v_binding) = 'trying' and (pg_temp.st_stranger(v_envelope)).id <> v_first, '12: and another tries what is there now');
	perform pg_temp.tr_tries(v_envelope, null, null);
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'sent_back' and pg_temp.tr_quiet(), '12: a stranger who cannot try it sends it back too: ' || pg_temp.tr_talk());
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb; v jsonb; v_last bigint; v_envelope uuid;
begin
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_found_false', '{"p_found":{"key":"f1","says":"People know their wheel size.","part":"know","saw":"5 of 20 knew.","repeat":"Ask somebody."}}');
	perform pg_temp.base_assert(v = '{"recorded":true}', '13: false is said without a hand-in: ' || v::text);
	perform pg_temp.base_assert(pg_temp.tr_calls(v_binding, 'qorpera_thread_found_false', '{"p_found":{"key":"f1","says":"People know their wheel size.","part":"know","saw":"5 of 20 knew.","repeat":"Ask somebody."}}') = v
		and (select count(*) = 1 from public.qorpera_to_prove_findings), '13: once');
	select id into v_envelope from public.qorpera_surface_sessions where thread_id is not null;
	perform pg_temp.tr_over(v_binding);
	v_last := pg_temp.tr_last();
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_round()).ended_at is null, '13: the round waits for who looks');
	perform pg_temp.tr_tries(v_envelope, 'passed', 'I asked six, one knew.');
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.cis_session(v_envelope)).state = 'completed' and pg_temp.tr_words(1, v_last) = 'passed' and (select ended_as = 'false' from public.qorpera_to_prove where says like 'People know%'),
		'13: a stranger saw the same: ' || pg_temp.tr_talk());
	v := pg_temp.tr_dana(format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id));
	perform pg_temp.base_assert(exists (select 1 from jsonb_array_elements(v -> 'entries') as entry(value) where entry.value ->> 'kind' = 'found_false' and entry.value -> 'found'
		= '{"says":"People know their wheel size.","part":"know","saw":"5 of 20 knew.","looked":{"same":true,"saw":"I asked six, one knew."}}'), '13: and the page shows what was looked at: ' || v::text);
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((select moved = '{false}' and ended_as = 'moved' from public.qorpera_thread_rounds where number = 1) and (pg_temp.tr_thread()).due = 'place' and pg_temp.tr_quiet(), '13: so the round moved the goal, and the next begins at once');
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb; v jsonb; v_envelope uuid; v_looks uuid;
begin
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'The price stands there, and everybody finds it.');
	perform pg_temp.tr_over(v_binding);
	v_envelope := (pg_temp.tr_hand_in('shop')).session_id;
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Does everybody?'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_found_false', '{"p_found":{"key":"f1","says":"The price stands there, and everybody finds it","part":"everybody","saw":"2 of 8 did not.","repeat":"Ask somebody."}}');
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert(v = '{"recorded":true}' and (pg_temp.tr_hand_in('shop')).state = 'sent_back' and (pg_temp.cis_session(v_envelope)).to_prove_id is null
		and not exists (select 1 from public.qorpera_surface_sessions where tries_session_id = v_envelope and state in ('queued', 'running')), '14: whose maker calls it false is tried no more: ' || v::text || pg_temp.tr_talk());
	v := pg_temp.tr_hands(v_binding, 'shop', '3', 'The price stands there.');
	perform pg_temp.base_assert(v ->> 'revises' = 'true' and pg_temp.tr_over(v_binding) = 'trying', '14: what does hold is handed in with its own sentence');
	select id into v_looks from public.qorpera_surface_sessions where thread_id is not null and id <> v_envelope;
	perform pg_temp.tr_tries(v_looks, 'failed', 'All eight found it.');
	perform pg_temp.tr_tries(v_envelope, 'passed', 'It stands there.');
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting' and (select place = 'drawer' and ended_as is null from public.qorpera_to_prove where says like '%everybody finds it%')
		and (select ended_as = 'proven' from public.qorpera_to_prove where says = 'The price stands there.'), '14: only that is proven: ' || pg_temp.tr_talk());
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb; v jsonb; v_site uuid; v_stranger uuid;
begin
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'The website shows one thing.');
	v := pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"paused"}'')', (pg_temp.tr_thread()).id));
	perform pg_temp.base_assert(v ->> 'state' = 'paused' and v ->> 'now' = 'stopping', '15: paused in the middle of a round it is stopping: ' || v::text);
	perform pg_temp.base_assert(pg_temp.tr_calls(v_binding, 'qorpera_thread_words', '{"p_heard_to":0}') ->> 'stop' = 'paused' and pg_temp.tr_hands(v_binding, 'portal', '3', 'The app shows one thing.') ->> 'refused' = 'ended',
		'15: the round hears it, and hands nothing more in');
	perform pg_temp.base_assert(pg_temp.tr_over(v_binding, 'Half of it.', '{"stopped":true}') = 'trying', '15: what was handed in is checked');
	perform pg_temp.tr_pass();
	v_site := (pg_temp.tr_hand_in('shop')).session_id;
	v_stranger := (pg_temp.st_stranger(v_site)).id;
	perform pg_temp.base_assert((pg_temp.tr_round()).ended_as = 'stopped' and (public.qorpera_thread_now(pg_temp.tr_thread())).now = 'paused' and (pg_temp.tr_thread()).due is null and (pg_temp.tr_thread()).empty = 0
		and (pg_temp.cis_session(v_stranger)).state = 'queued', '15: the round was stopped, nobody works, and the stranger waits: ' || to_jsonb(pg_temp.tr_round())::text || (pg_temp.cis_session(v_stranger)).state);
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"at_work"}'')', (pg_temp.tr_thread()).id));
	perform pg_temp.tr_tries(v_site, 'passed', 'I saw it.');
	perform pg_temp.tr_committed();
	perform pg_temp.tr_claims();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting' and (pg_temp.tr_round()).reason = 'cut_off' and (pg_temp.tr_round()).resumes = 'conversation-1', '15: at work again both go on where they were: ' || to_jsonb(pg_temp.tr_round())::text);
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb; v jsonb; v_open uuid;
begin
	perform pg_temp.tr_two_wait();
	perform pg_temp.tr_dana(format('select public.qorpera_discard_surface_session(%L)', (pg_temp.tr_hand_in('portal')).session_id));
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_hands(v_binding, 'portal', '4', 'The app shows another thing.');
	perform pg_temp.tr_over(v_binding);
	v_open := (pg_temp.tr_hand_in('portal')).session_id;
	v := pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"ended"}'')', (pg_temp.tr_thread()).id));
	perform pg_temp.base_assert(v ->> 'now' = 'ended' and v ->> 'nowWhy' like '% ended it.' and (pg_temp.tr_hand_in('portal')).state = 'dropped' and (pg_temp.cis_session(v_open)).state = 'discarded'
		and not exists (select 1 from public.qorpera_surface_sessions where tries_session_id = v_open and state in ('queued', 'running')), '16: ended, what was open is dropped with a word: ' || v::text || pg_temp.tr_talk());
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting', '16: what waits still can get its yes');
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'landed', '16: and land');
	perform pg_temp.tr_pass();
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).due is null and (pg_temp.tr_round()).ended_at is not null, '16: and no round begins any more');
	begin
		perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Hello?'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
		raise exception 'heard';
	exception when sqlstate '55000' then null; end;
end $$;
rollback to savepoint tr_ready;

do $$
declare v_last bigint; v_binding jsonb;
begin
	perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'People nearby find us by themselves.', 'Being found', null);
	perform pg_temp.tr_two_wait(1, '23');
	v_binding := pg_temp.tr_starts(2);
	perform pg_temp.tr_hands(v_binding, 'shop', '4', 'The website says where we are.');
	perform pg_temp.base_assert(pg_temp.tr_hands(v_binding, 'shop', '5', 'Thread 1 shows one thing in the app (23).', 'again') ->> 'refused' = 'shown_before', '17: what one thread has shown the other does not show again');
	perform pg_temp.tr_over(v_binding, 'Found.', '{}', 2);
	perform pg_temp.tr_tries((pg_temp.tr_hand_in('shop', 2)).session_id, 'passed', 'I found it.');
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop', 1)).state = 'waiting' and (pg_temp.tr_hand_in('shop', 2)).state = 'waiting', '17: both wait on one website');
	v_last := pg_temp.tr_last(2);
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop', 1));
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop', 2)).state = 'waiting' and pg_temp.tr_words(2, v_last) = 'moved' and pg_temp.tr_quiet(), '17: one lands, and the other hears that the ground moved: ' || pg_temp.tr_talk(2));
	perform public.qorpera_surface_note_clash((pg_temp.tr_hand_in('shop', 2)).change_id, null, repeat('a', 40), array['index.html']);
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop', 2)).state = 'sent_back' and pg_temp.tr_words(2, v_last) = 'moved sent_back!', '17: and when the two do not go together, it comes back: ' || pg_temp.tr_talk(2));
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb; v jsonb; v_ask uuid;
begin
	set local session_replication_role = replica;
	update public.qorpera_surfaces set repository_key = (select repository_key from public.qorpera_surfaces where id = pg_temp.cis('shop')::uuid) where id = pg_temp.cis('portal')::uuid;
	set local session_replication_role = origin;
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'The website shows one thing.');
	v := pg_temp.tr_hands(v_binding, 'portal', '3', 'The app shows one thing.');
	perform pg_temp.base_assert(v ->> 'refused' = 'shares_a_repository' and v ->> 'says' like 'portal lies in the same repository as shop, and "Work 2"%', '18: two things in one repository share one branch: ' || v::text);
	v := pg_temp.tr_hands(v_binding, 'strategy', '3', 'Something.');
	perform pg_temp.base_assert(v ->> 'refused' = 'no_such_thing' and v ->> 'says' = 'thing is one of: shop, portal.', '18: and what has no repository is no thing: ' || v::text);

	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_asks', '{"p_key":"a1","p_question":{"text":"May one book on a Sunday?","options":["Yes","No"]}}');
	v_ask := (v ->> 'askId')::uuid;
	perform pg_temp.base_assert(v_ask is not null and pg_temp.tr_calls(v_binding, 'qorpera_thread_asks', '{"p_key":"a2","p_question":{"text":"And on a Monday?","options":[]}}') ->> 'refused' = 'one_question', '19: one question at a time: ' || v::text);
	perform pg_temp.base_assert(public.qorpera_thread_needs_you(pg_temp.tr_thread(), pg_temp.cis_dana()) = 1 and public.qorpera_thread_needs_you(pg_temp.tr_thread(), v_ask) = 0, '19: a question is for who pays');
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_says', '{"p_lines":[{"key":"1","kind":"said","says":"I go on with the rest."},{"key":"2","kind":"doing","says":"Looking at the calendar"}]}');
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_says', '{"p_lines":[{"key":"1","kind":"said","says":"I go on with the rest."}]}');
	perform pg_temp.base_assert((pg_temp.tr_thread()).doing = 'Looking at the calendar' and (select count(*) = 1 from public.qorpera_thread_entries where kind = 'said'), '19: what it says stands there once');
	perform pg_temp.tr_over(v_binding);
	v := pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''On Sundays too.'', %L)', (pg_temp.tr_thread()).id, '19000000-0000-4000-8000-000000000001', v_ask));
	perform pg_temp.base_assert(pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''On Sundays too.'', %L)', (pg_temp.tr_thread()).id, '19000000-0000-4000-8000-000000000001', v_ask)) = v, '19: sent twice, written once');
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v #>> '{round,reason}' = 'answer' and v #>> '{words,0,says}' = 'On Sundays too.' and v #>> '{words,0,answers}' = v_ask::text and jsonb_array_length(v -> 'words') = 1
		and (select bool_and((late.value ->> 'seq')::bigint <= (v ->> 'heardTo')::bigint) from jsonb_array_elements(v -> 'lately') as late(value)), '19: the answer begins a round at once, and is heard: ' || v::text);
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_words', jsonb_build_object('p_heard_to', (v #>> '{words,0,seq}')::bigint));
	perform pg_temp.base_assert(pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') -> 'words' = '[]', '19: once');
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb; v jsonb; v_hook uuid := extensions.gen_random_uuid(); v_box uuid := extensions.gen_random_uuid(); v_environment uuid;
begin
	select environment_id into v_environment from public.qorpera_company_cofounders where profile_id = pg_temp.clp_company();
	update public.qorpera_mail_settings set domain = 'mail.example.test', enabled = true, sending = true;
	set local session_replication_role = replica;
	insert into public.qorpera_event_hooks select (jsonb_populate_record(null::public.qorpera_event_hooks, jsonb_build_object('id', v_hook, 'profile_id', pg_temp.clp_company(), 'environment_id', v_environment,
		'name', 'hello', 'purpose', 'mail', 'proof', 'mail', 'address', repeat('h', 43), 'status', 'active', 'max_body_bytes', 262144, 'per_minute', 60, 'created_by_user_id', pg_temp.cis_dana(),
		'created_at', clock_timestamp(), 'updated_at', clock_timestamp()))).*;
	insert into public.qorpera_company_mailboxes(id, hook_id, profile_id, environment_id, local_part, created_by_user_id) values (v_box, v_hook, pg_temp.clp_company(), v_environment, 'hello', pg_temp.cis_dana());
	set local session_replication_role = origin;
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_letters_on();
	v := pg_temp.tr_calls(v_binding, 'qorpera_send_agent_mail', '{"p_call_id":"m1","p_request":{"from":"hello","to":["somebody@example.com"],"subject":"A time for your bike","text":"Hello."}}');
	perform pg_temp.base_assert(v ->> 'error' = 'The company has never written to that address; the first letter to it needs a member''s yes', '20: a thread''s first letter to somebody asks a member: ' || v::text);
	set local session_replication_role = replica;
	insert into public.qorpera_mail_received select (jsonb_populate_record(null::public.qorpera_mail_received, jsonb_build_object('delivery_id', extensions.gen_random_uuid(), 'thread_id', repeat('a', 43),
		'profile_id', pg_temp.clp_company(), 'environment_id', v_environment, 'mailbox_id', v_box, 'received_at', clock_timestamp(), 'from_address', 'somebody@example.com', 'subject', E'Flat\ntyre', 'delivered_to', '{}',
		'recipients_to', '[]'::jsonb, 'recipients_cc', '[]'::jsonb, 'authentication', '{}'::jsonb, 'automated', false, 'attachments', '[]'::jsonb, 'sender_unchecked', false))).*;
	set local session_replication_role = origin;
	v := pg_temp.tr_calls(v_binding, 'qorpera_send_agent_mail', '{"p_call_id":"m1b","p_request":{"from":"hello","to":["somebody@example.com"],"subject":"A time for your bike","text":"Hello."}}');
	perform pg_temp.base_assert(v ->> 'error' = 'The company has never written to that address; the first letter to it needs a member''s yes', '20: also when they have written to it: ' || v::text);
	set local session_replication_role = replica;
	insert into public.qorpera_company_mail_outbox(id, profile_id, environment_id, mailbox_id, run_id, call_id, staff_agent_id, from_name, recipients_to, subject, body, status, created_at, thread)
	select extensions.gen_random_uuid(), pg_temp.clp_company(), mailbox.environment_id, mailbox.id, extensions.gen_random_uuid(), 'call long ago ' || 'somebody@example.com', pg_temp.cis_agent(), 'Co-Founder at Bikes', array['somebody@example.com'], 'Long ago', 'Hello.', 'sent', clock_timestamp() - interval '200 days', repeat('o', 43)
	from public.qorpera_company_mailboxes as mailbox where mailbox.profile_id = pg_temp.clp_company() and mailbox.removed_at is null order by mailbox.created_at limit 1;
	set local session_replication_role = origin;
	v := pg_temp.tr_calls(v_binding, 'qorpera_send_agent_mail', '{"p_call_id":"m2","p_request":{"from":"hello","to":["somebody@example.com"],"subject":"A time for your bike","text":"Hello."}}');
	perform pg_temp.base_assert(v ->> 'error' is null and (select count(*) = 1 from public.qorpera_company_mail_outbox as mail where mail.run_id = (v_binding ->> 'runId')::uuid), '20: whom the company has written to gets a letter: ' || v::text);
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v #> '{letters,0}' @> '{"mailbox":"hello@mail.example.test","from":"somebody@example.com","subject":"Flat tyre"}' and v -> 'mailboxes' = '["hello@mail.example.test"]', '20: it sees who wrote and about what: ' || v::text);
	update public.qorpera_company_mail_outbox set recipients_cc = '{copy@example.com}';
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v #> '{sentLetters,0}' @> '{"to":["somebody@example.com","copy@example.com"],"subject":"A time for your bike"}' and jsonb_array_length(v -> 'sentLetters') = 1, '20: and what it has sent: ' || (v -> 'sentLetters')::text);
	set local session_replication_role = replica;
	insert into public.qorpera_action_reviews select (jsonb_populate_record(null::public.qorpera_action_reviews, jsonb_build_object('id', extensions.gen_random_uuid(), 'profile_id', pg_temp.clp_company(), 'run_id', v_binding ->> 'runId',
		'call_id', asked.call, 'staff_agent_id', pg_temp.cis_agent(), 'tool_name', 'send_mail', 'effect', 'external', 'argument_sha256', repeat('c', 64), 'decision', 'ask', 'rule_ids', '{}', 'built_in', 'none', 'reason', 'A first letter.',
		'reviewer_model', 'm', 'approver_scope', 'owners_admins', 'answer', asked.answer, 'answered_at', case when asked.answer is not null then clock_timestamp() end, 'created_at', clock_timestamp(),
		'action', jsonb_build_object('arguments', jsonb_build_object('to', jsonb_build_array(asked.receiver), 'subject', 'Hello', 'text', 'Hi.')::text)))).*
	from (values ('w1', 'waits@example.com', null), ('w2', 'no@example.com', 'deny')) as asked(call, receiver, answer);
	set local session_replication_role = origin;
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert((select string_agg(letter.value #>> '{to,0}', ' ') from jsonb_array_elements(v -> 'sentLetters') as letter(value)) = 'waits@example.com somebody@example.com',
		'20: one that waits for a yes may still go out, and one that was refused may not: ' || (v -> 'sentLetters')::text);
	perform pg_temp.base_assert(public.qorpera_thread_moved(pg_temp.tr_thread(), clock_timestamp() - interval '1 minute', clock_timestamp()) = '{}', '20: a letter nobody had asked for moves no thread');
	set local session_replication_role = replica;
	insert into public.qorpera_mail_received select (jsonb_populate_record(null::public.qorpera_mail_received, to_jsonb(letter) || jsonb_build_object('delivery_id', extensions.gen_random_uuid(), 'received_at', clock_timestamp()))).*
	from public.qorpera_mail_received as letter;
	set local session_replication_role = origin;
	perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'People nearby find us by themselves.', 'Being found', null);
	perform pg_temp.base_assert(public.qorpera_thread_moved(pg_temp.tr_thread(1), clock_timestamp() - interval '1 minute', clock_timestamp()) = '{letter}'
		and public.qorpera_thread_moved(pg_temp.tr_thread(2), clock_timestamp() - interval '1 minute', clock_timestamp()) = '{}', '20: an answer moves the thread that wrote, and no other');
	update public.qorpera_company_mail_outbox set status = 'failed', attempt_count = 8, settled_at = clock_timestamp();
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') -> 'sentLetters') = 2, '20: nor is one forgotten whose fate nobody knows');
	v := pg_temp.tr_calls(v_binding, 'qorpera_begin_native_coding_execution', jsonb_build_object('p_binary_sha256', repeat('a', 64), 'p_runtime_bundle_sha256', repeat('b', 64), 'p_reasoning_policy_sha256', repeat('c', 64),
		'p_tool_catalog_text', '{"tools":[{"name":"hand_in"},{"name":"coding_finish"}]}', 'p_context_sha256', repeat('d', 64), 'p_context_bytes', 100));
	perform pg_temp.base_assert(v ->> 'error' = 'The catalog of a thread holds only a thread''s tools', '20: no other tools than a thread''s: ' || v::text);
	v := pg_temp.tr_calls(v_binding, 'qorpera_begin_native_coding_execution', jsonb_build_object('p_binary_sha256', repeat('a', 64), 'p_runtime_bundle_sha256', repeat('b', 64), 'p_reasoning_policy_sha256', repeat('c', 64),
		'p_tool_catalog_text', '{"tools":[{"name":"hand_in"},{"name":"ask_member"},{"name":"tell_thread"},{"name":"send_mail"},{"name":"found_false"},{"name":"my_goal"},{"name":"company_search"}]}', 'p_context_sha256', repeat('d', 64), 'p_context_bytes', 100));
	perform pg_temp.base_assert(coalesce(v ->> 'error', '') not like '%catalog%', '20: and all of those: ' || v::text);
end $$;
rollback to savepoint tr_ready;

do $$
declare v jsonb; v_run jsonb; v_other constant uuid := '15160000-0000-4000-8000-000000000001'; v_reader constant uuid := '15160000-0000-4000-8000-000000000002'; v_thread uuid := (pg_temp.tr_thread()).id; v_role text; v_name text;
begin
	insert into auth.users(id, email) values (v_other, 'owner2@example.test'), (v_reader, 'reader@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role) values (pg_temp.clp_company(), v_other, 'owner2@example.test', 'Olga', 'owner'),
		(pg_temp.clp_company(), v_reader, 'reader@example.test', 'Rita', 'viewer');
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_threads(%L)', pg_temp.clp_company()));
	perform pg_temp.base_assert(v -> 'on' = 'true' and v -> 'mayStart' = 'true' and v #> '{places,places}' = '3' and v #>> '{threads,0,now}' = 'next' and v #>> '{threads,0,startedBy}' = 'Dana', '21: the list: ' || v::text);
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_start_thread(%L, %L, ''  People nearby   find us by themselves, without an advert and without anybody telling them. '')', pg_temp.clp_company(), v_other));
	perform pg_temp.base_assert(v ->> 'number' = '2' and v ->> 'name' = 'People nearby find us by themselves, without an advert and…' and v ->> 'goal' like 'People nearby find us%', '21: a new thread from one sentence: ' || v::text);
	perform pg_temp.base_assert(pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_start_thread(%L, %L, ''Something else.'')', pg_temp.clp_company(), v_other)) ->> 'threadId' = v ->> 'threadId', '21: sent twice, started once');
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', pg_temp.cis_dana(), format('select public.qorpera_start_thread(%L, %L, ''people nearby find us by themselves, without an advert and without anybody telling them'')',
		pg_temp.clp_company(), v_reader))) like '%has that goal already%', '21: not the same goal twice');
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', v_other, format('select public.qorpera_start_thread(%L, %L, ''Mine.'')', pg_temp.clp_company(), v_reader))) like '%whose Claude plan pays%', '21: only who pays starts one');
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', v_other, format('select public.qorpera_write_in_thread(%L, %L, ''Hello.'')', v_thread, v_reader))) like '%Only the member whose plan pays%', '21: or writes in it');
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', v_other, format('select public.qorpera_change_thread(%L, ''{"goal":"Mine."}'')', v_thread))) like '%an owner may pause or end it%', '21: or changes its goal');
	perform pg_temp.base_assert(pg_temp.cis_member(v_other, format('select public.qorpera_change_thread(%L, ''{"state":"paused"}'')', v_thread)) ->> 'state' = 'paused', '21: an owner may pause it');
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', v_other, format('select public.qorpera_change_thread(%L, ''{"state":"at_work"}'')', v_thread))) like '%an owner may pause or end it%', '21: and no more');
	v := pg_temp.cis_member(v_reader, format('select public.qorpera_read_thread(%L)', v_thread));
	perform pg_temp.base_assert(v #>> '{thread,needsYou}' = '0' and v ->> 'mayNotWrite' = 'reader' and v -> 'mayWrite' = 'false' and pg_temp.cis_member(v_other, format('select public.qorpera_read_thread(%L)', v_thread)) ->> 'mayNotWrite' = 'another_pays', '21: who only reads is told why: ' || v::text);
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_change_thread(%L, ''{"state":"at_work","goal":"Somebody with a broken bike gets a time within the hour.","name":"Time"}'')', v_thread));
	perform pg_temp.base_assert(v ->> 'name' = 'Time' and (pg_temp.tr_thread()).goal like '%within the hour.' and pg_temp.tr_talk() like '%! goal_changed: What you care about has changed. It is now: Somebody with a broken bike gets a time within the hour.%', '21: a new goal is a word in the thread: ' || pg_temp.tr_talk());

	v_run := pg_temp.tp_check_in();
	v := pg_temp.tr_calls(v_run, 'qorpera_company_threads', '{"p_request":{"action":"read"}}');
	perform pg_temp.base_assert(jsonb_array_length(v -> 'threads') = 2, '22: the Co-Founder sees them: ' || v::text);
	v := pg_temp.tr_calls(v_run, 'qorpera_company_threads', '{"p_request":{"action":"tell","key":"k1","number":2,"says":"A newspaper wrote about us."}}');
	perform pg_temp.tr_calls(v_run, 'qorpera_company_threads', '{"p_request":{"action":"tell","key":"k1","number":2,"says":"A newspaper wrote about us."}}');
	perform pg_temp.base_assert(v ? 'threads' and pg_temp.tr_talk(2) = '1! told: A newspaper wrote about us.', '22: and tells one something, once: ' || v::text || pg_temp.tr_talk(2));
	perform pg_temp.base_assert(pg_temp.tr_calls(v_run, 'qorpera_company_threads', '{"p_request":{"action":"tell","key":"k2","number":9,"says":"Hello."}}') ->> 'refused' = 'no_such_thread'
		and pg_temp.tr_calls(v_run, 'qorpera_company_threads', '{"p_request":{"action":"end","number":1,"why":"x"}}') ->> 'state' = '22023', '22: and starts, changes and ends none');
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		for v_name in select unnest(array['qorpera_threads', 'qorpera_thread_rounds', 'qorpera_thread_things', 'qorpera_thread_hand_ins', 'qorpera_thread_entries', 'qorpera_thread_answers', 'qorpera_thread_memory_keys']) loop
			perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.' || v_name, 'select'), '22: ' || v_role || ' reads ' || v_name);
		end loop;
	end loop;
end $$;
rollback to savepoint tr_ready;

do $$
declare v_run jsonb; v_binding jsonb; v jsonb; v_thread uuid := (pg_temp.tr_thread()).id;
begin
	perform pg_temp.tr_over(pg_temp.tr_starts(), 'Nothing came of it.');
	perform pg_temp.tr_pass();
	perform public.qorpera_thread_goes_back(v_thread, 'Three rounds moved nothing.', true, clock_timestamp());
	v_run := pg_temp.tp_check_in();
	perform pg_temp.tr_calls(v_run, 'qorpera_company_threads', '{"p_request":{"action":"tell","key":"k1","number":1,"says":"A newspaper wrote about us."}}');
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).due is null and (pg_temp.tr_thread()).state = 'back' and pg_temp.tr_talk() like '%! told: A newspaper%', '23: what the Co-Founder tells a thread that was taken back starts no round: ' || pg_temp.tr_talk());
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''What did you see?'')', v_thread, extensions.gen_random_uuid()));
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_hands(v_binding, 'shop', '2', 'The website shows one thing.');
	perform pg_temp.base_assert(v ->> 'refused' = 'ended' and v ->> 'says' like 'This thread was taken back%', '23: it answers a person, and hands nothing in: ' || v::text);
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_found_false', '{"p_found":{"key":"f1","says":"People know their size.","part":"know","saw":"5 of 20 knew.","repeat":"Ask somebody."}}');
	perform pg_temp.base_assert(v ->> 'refused' = 'ended' and not exists (select 1 from public.qorpera_surface_sessions where thread_id is not null), '23: nor sends anybody to look: ' || v::text);
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"at_work"}'')', v_thread));
	perform pg_temp.base_assert(pg_temp.tr_hands(v_binding, 'shop', '2', 'The website shows one thing.') ->> 'handInId' is not null, '23: until a person starts it again');
end $$;
rollback to savepoint tr_ready;

create function pg_temp.tr_busy() returns trigger language plpgsql as $$ begin raise exception 'Claude cannot run here now: busy' using errcode = '55000'; end $$;
create trigger tr_busy before insert on public.qorpera_thread_rounds for each row execute function pg_temp.tr_busy();
do $$
declare v jsonb; v_try integer;
begin
	for v_try in 1 .. 6 loop
		update public.qorpera_threads set rests_until = clock_timestamp() - interval '1 second' where rests_until is not null;
		perform pg_temp.tr_pass();
		perform pg_temp.base_assert((pg_temp.tr_thread()).due is not null, '24: it tries again: ' || to_jsonb(pg_temp.tr_thread())::text);
		v := pg_temp.cis_service('select public.qorpera_claim_coding_session(''exec-1461'', 60)');
	end loop;
	perform pg_temp.base_assert((pg_temp.tr_thread()).failed = 0 and (pg_temp.tr_thread()).not_begun = 6 and (pg_temp.tr_thread()).state = 'at_work' and (pg_temp.tr_thread()).rests_until between clock_timestamp() + interval '5 hours 55 minutes' and clock_timestamp() + interval '6 hours'
		and (public.qorpera_thread_now(pg_temp.tr_thread())).now = 'stopped' and (public.qorpera_thread_now(pg_temp.tr_thread())).why like '%busy%', '24: a round that never began is none that broke off: ' || to_jsonb(pg_temp.tr_thread())::text);
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''And now?'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).due = 'words', '24: a person need not wait for the next try');
	drop trigger tr_busy on public.qorpera_thread_rounds;
	v := pg_temp.cis_service('select public.qorpera_claim_coding_session(''exec-1461'', 60)');
	v := pg_temp.cis_service('select public.qorpera_claim_coding_session(''exec-1461'', 60)');
	perform pg_temp.tr_checks_out(v);
	perform pg_temp.base_assert((pg_temp.tr_round()).number = 1, '24: then it begins');
	v := pg_temp.tr_runs();
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L, p_outcome => ''failed'', p_summary => ''It broke.''))', (pg_temp.tr_thread()).worker_id, pg_temp.tr_token()));
	perform pg_temp.c4_end_job((v ->> 'runId')::uuid, 'failed');
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).failed = 1 and (pg_temp.tr_thread()).not_begun = 0 and (pg_temp.tr_thread()).state = 'at_work', '24: and one that did break off is the first of five');
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb; v jsonb; v_thread uuid := (pg_temp.tr_thread()).id;
begin
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"paused"}'')', v_thread));
	perform pg_temp.tr_over(v_binding, 'Half of it.', '{"stopped":true}');
	perform pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"at_work"}'')', v_thread));
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Go on with the same.'')', v_thread, extensions.gen_random_uuid()));
	v_binding := pg_temp.tr_starts();
	perform pg_temp.base_assert((pg_temp.tr_round()).reason = 'words' and (pg_temp.tr_round()).resumes = 'conversation-1', '25: after a stop it keeps its conversation, whatever wakes it: ' || to_jsonb(pg_temp.tr_round())::text);
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v #>> '{words,1,says}' = 'Dana stopped you in the middle. That was a stop, not a no to what you were doing. You left: Half of it.' and v #>> '{words,0,says}' = 'Go on with the same.', '25: and hears what the stop was: ' || (v -> 'words')::text);
	perform pg_temp.tr_over(v_binding, 'All of it.');
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_leaves', '{"p_heard_to":0,"p_leaves":{"left":"","called":"nonsense"}}');
	perform pg_temp.base_assert(coalesce(v ->> 'error', 'recorded') not like 'called is%' and coalesce(v ->> 'error', 'recorded') not like 'left is%', '25: leaving again is answered before anything is looked at: ' || v::text);
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb; v jsonb;
begin
	v_binding := pg_temp.tr_starts();
	v := '{"conversationId":"conversation-1","resumed":false,"left":"Done.","sign":null,"called":null,"calledWhy":null,"stopped":false}';
	perform pg_temp.base_assert(pg_temp.tr_calls(v_binding, 'qorpera_thread_leaves', jsonb_build_object('p_heard_to', 0, 'p_leaves', v)) = '{"recorded":true}'
		and pg_temp.tr_calls(v_binding, 'qorpera_thread_leaves', jsonb_build_object('p_heard_to', 0, 'p_leaves', v || '{"left":"Something else.","called":"nonsense"}')) = '{"recorded":true}'
		and (pg_temp.tr_round()).left_off = 'Done.', '25: and changes nothing');
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'The website shows one thing.');
	v := pg_temp.tr_executor(1, 'qorpera_thread_hand_in_checked', format(', %L, %L', (pg_temp.tr_hand_in('shop')).id, '{"outcome":"unchanged"}'));
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'unchanged' and pg_temp.tr_talk() like '%. unchanged: "Work 2" holds nothing%', '26: that there is nothing new is a word that waits: ' || pg_temp.tr_talk());
end $$;
rollback to savepoint tr_ready;

do $$
declare v_last bigint; v_change uuid;
begin
	perform pg_temp.tr_two_wait();
	v_change := (pg_temp.tr_hand_in('shop')).change_id;
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.tr_dana(format('select public.qorpera_undo_surface_change(%L)', v_change));
	perform pg_temp.tr_merged('landed', 'a', 'b');
	v_last := pg_temp.tr_last();
	perform pg_temp.tr_dana(format('select public.qorpera_undo_surface_change(%L)', v_change));
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting' and pg_temp.tr_talk() like '%. passed: A member brought "Work 2" back, and it waits for a yes again.', '27: who takes the taking back back has it waiting again: ' || pg_temp.tr_talk());
	perform pg_temp.base_assert(public.qorpera_thread_settled((pg_temp.tr_thread()).id, (pg_temp.tr_hand_in('shop')).repository) = '[]', '27: and it is not settled any more');
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.tr_merged('landed', 'b', 'c');
	perform pg_temp.tr_dana(format('select public.qorpera_publish_surface(%L)', pg_temp.cis('shop')));
	perform pg_temp.tr_published('c');
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'live' and pg_temp.tr_words(1, v_last) = 'passed landed live' and pg_temp.tr_quiet(), '27: and live it says so: ' || pg_temp.tr_talk());
end $$;
rollback to savepoint tr_ready;

do $$
declare v_no public.qorpera_thread_hand_ins; v_binding jsonb; v text;
begin
	perform pg_temp.tr_two_wait();
	v_no := pg_temp.tr_hand_in('shop');
	perform pg_temp.tr_dana(format('select public.qorpera_discard_surface_session(%L, ''Too loud.'')', v_no.session_id));
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_hands(v_binding, 'shop', '5', 'The website shows it quietly.');
	v := pg_temp.cis_error(format('select pg_temp.tr_dana(%L)', format('select public.qorpera_undo_surface_change(%L)', v_no.change_id)));
	perform pg_temp.base_assert(v like '%has newer work there that has not landed yet, so "Work 2" cannot come back now%', '27: a no is not taken back over newer work: ' || v);
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb; v_key text; v_table regclass; v_holds boolean; v_where text[] := '{}';
begin
	perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'People nearby find us by themselves.', 'Being found', null);
	perform pg_temp.tr_two_wait();
	v_binding := pg_temp.tr_starts();
	v_key := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') ->> 'memoryKey';
	perform pg_temp.base_assert(v_key ~ '^[0-9a-f]{64}$' and v_key = (select memory_key from public.qorpera_thread_memory_keys where thread_id = (pg_temp.tr_thread()).id), '28: the turn is told the key its thread was made with');
	perform pg_temp.tr_over(v_binding);
	v_binding := pg_temp.tr_starts(2);
	perform pg_temp.base_assert(pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') ->> 'memoryKey' <> v_key, '28: each thread has its own');
	v_binding := pg_temp.tr_starts(1);
	perform pg_temp.base_assert(pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') ->> 'memoryKey' = v_key, '28: and keeps it in every round');
	perform pg_temp.base_assert(position(v_key in pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id))::text
		|| pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_threads(%L)', pg_temp.clp_company()))::text) = 0, '28: no page is told it');
	for v_table in select class.oid::regclass from pg_catalog.pg_class as class where class.relkind = 'r' and class.relnamespace = 'public'::regnamespace loop
		execute format('select exists (select 1 from %s as held where position(%L in held::text) > 0)', v_table, v_key) into v_holds;
		if v_holds then v_where := v_where || v_table::text; end if;
	end loop;
	perform pg_temp.base_assert(v_where = '{qorpera_thread_memory_keys}', '28: and nothing else that is stored holds it: ' || v_where::text);
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_now record;
begin
	perform pg_temp.cis_service(format('select public.qorpera_record_provider_usage_signal(%L, ''usage_limit'', %L)', v_binding, clock_timestamp() + interval '6 hours'));
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L, p_outcome => ''failed'', p_summary => ''The login reached its limit.''))', (pg_temp.tr_thread()).worker_id, pg_temp.tr_token()));
	perform pg_temp.c4_end_job((v_binding ->> 'runId')::uuid, 'failed');
	perform pg_temp.tr_pass();
	select * into v_now from public.qorpera_thread_now(pg_temp.tr_thread());
	perform pg_temp.base_assert((pg_temp.tr_round()).ended_as = 'failed' and (pg_temp.tr_thread()).failed = 0 and (pg_temp.tr_thread()).rests_until is null, '29: a plan that runs out is no round of the thread that broke off: ' || to_jsonb(pg_temp.tr_thread())::text);
	perform pg_temp.base_assert(v_now.now = 'stopped' and v_now.why ~ '^The Claude plan that pays is used up until [0-9]+ [A-Z][a-z]+ [0-9:]+ UTC[.]$' and pg_temp.tr_talk() like '%round_ended: It broke off: The Claude plan that pays reached its limit%It goes on when there is room again.',
		'29: and the thread says so, and that it goes on: ' || v_now.now || ' ' || coalesce(v_now.why, '') || pg_temp.tr_talk());
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_now record;
begin
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'The website shows one thing.');
	perform pg_temp.cis_service(format('select public.qorpera_record_provider_usage_signal(%L, ''usage_limit'', %L)', v_binding, clock_timestamp() + interval '6 hours'));
	perform pg_temp.base_assert(pg_temp.tr_over(v_binding) = 'trying', '30: it is to be tried');
	perform pg_temp.tr_pass();
	select * into v_now from public.qorpera_thread_now(pg_temp.tr_thread());
	perform pg_temp.base_assert(v_now.now = 'being_tried' and v_now.why like 'The Claude plan that pays is used up until%', '30: while the stranger cannot work, that is said: ' || v_now.now || ' ' || coalesce(v_now.why, 'nothing'));
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_now record;
begin
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'The website shows one thing.');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).due is null and (pg_temp.tr_round()).ended_at is null, '31: the thread waits for who tries its work');
	set local session_replication_role = replica;
	update public.qorpera_surface_sessions set created_at = clock_timestamp() - interval '13 hours' where tries_session_id = (pg_temp.tr_hand_in('shop')).session_id;
	set local session_replication_role = origin;
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_round()).ended_at is not null, '31: but not for ever');
	update public.qorpera_threads set rests_until = null;
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).due = 'place', '31: and goes on: ' || to_jsonb(pg_temp.tr_thread())::text);
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_now record;
begin
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_asks', '{"p_key":"a1","p_question":{"text":"May one book on a Sunday?","options":[]}}');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_pass();
	update public.qorpera_threads set due = null, due_at = null, due_binding = null, rests_until = clock_timestamp() + interval '10 minutes', empty = 1;
	select * into v_now from public.qorpera_thread_now(pg_temp.tr_thread());
	perform pg_temp.base_assert(v_now.now = 'needs_you' and v_now.why = 'May one book on a Sunday?', '32: a thread that rests with a question open says what would set it to work at once: ' || v_now.now || ' ' || coalesce(v_now.why, ''));
	update public.qorpera_threads set rests_until = null;
	delete from public.qorpera_plan_rooms;
	select * into v_now from public.qorpera_thread_now(pg_temp.tr_thread());
	perform pg_temp.base_assert(v_now.now = 'stopped' and v_now.why is not null, '32: a company whose plan nobody has read says so: ' || v_now.now || ' ' || coalesce(v_now.why, 'nothing'));
	perform pg_temp.tr_places(0);
	update public.qorpera_plan_rooms set why = 'share_used';
	select * into v_now from public.qorpera_thread_now(pg_temp.tr_thread());
	perform pg_temp.base_assert(v_now.why = 'The company has used its share of the Claude plan for now.', '32: and one that has used its share: ' || coalesce(v_now.why, 'nothing'));
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb; v jsonb; v_no uuid;
begin
	perform pg_temp.tr_two_wait();
	v_no := (pg_temp.tr_hand_in('shop')).id;
	perform pg_temp.tr_dana(format('select public.qorpera_discard_surface_session(%L, ''Too loud.'')', (pg_temp.tr_hand_in('shop')).session_id));
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.tr_over(v_binding);
	insert into public.qorpera_thread_hand_ins(thread_id, surface_id, repository, round, state, head_sha, title, summary, says, shown_when, changed_at)
	select thread_id, surface_id, repository, 1, 'live', repeat('7', 40), 'Old ' || old, 'Done.', 'Old ' || old, 'Look.', clock_timestamp() - old * interval '1 day' from public.qorpera_thread_hand_ins, generate_series(1, 12) as old where id = v_no;
	perform pg_temp.tr_pass();
	update public.qorpera_threads set rests_until = null;
	v := pg_temp.tr_calls(pg_temp.tr_starts(), 'qorpera_thread_turn');
	perform pg_temp.base_assert(v -> 'handIns' @> jsonb_build_array(jsonb_build_object('handInId', v_no, 'state', 'dropped', 'lastWord', 'A member said no to "Work 2": Too loud.')) and v -> 'handIns' @> '[{"state":"waiting"}]'
		and jsonb_array_length(v -> 'handIns') = 11 and not v -> 'handIns' @> '[{"title":"Old 10"}]', '34: a no it has heard is told again, with what waits and the last ten that are settled: ' || (v -> 'handIns')::text);
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v jsonb; v_thread constant uuid := (pg_temp.tr_thread()).id;
begin
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'The website shows one thing.');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_tries((pg_temp.tr_hand_in('shop')).session_id, 'failed', 'It does nothing.');
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v ->> 'resumes' = 'conversation-1' and v -> 'resumesFrom' = '1', '33: it goes on in the conversation of round 1: ' || (v -> 'resumesFrom')::text);
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Are you there?'')', v_thread, extensions.gen_random_uuid()));
	perform pg_temp.tr_breaks(v_binding);
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_round()).ended_as = 'failed' and (pg_temp.tr_thread()).rests_until > clock_timestamp() and (pg_temp.tr_thread()).due = 'words', '33: what a person wrote before the round broke waits for no rest: ' || to_jsonb(pg_temp.tr_thread())::text);
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v ->> 'resumes' = 'conversation-1' and v -> 'resumesFrom' = '2' and (pg_temp.tr_round()).reason = 'words', '33: and the round that was cut off was the last in that conversation: ' || (v -> 'resumesFrom')::text);
	perform pg_temp.tr_breaks(v_binding);
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).failed = 2 and (pg_temp.tr_thread()).due is null, '33: but the same words start only one: ' || to_jsonb(pg_temp.tr_thread())::text);
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Still?'')', v_thread, extensions.gen_random_uuid()));
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_hands(v_binding, 'portal', '3', 'The app shows one thing.');
	perform pg_temp.tr_over(v_binding, 'Done.', '{"saved":false}');
	perform pg_temp.tr_tries((pg_temp.tr_hand_in('portal')).session_id, 'failed', 'It does nothing.');
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert((pg_temp.tr_round()).reason = 'sent_back' and v -> 'resumes' = 'null' and v -> 'resumesFrom' = 'null', '33: a memory whose last save did not hold is not gone back to: ' || (v -> 'resumes')::text);
	perform pg_temp.tr_over(v_binding, 'Done.', '{"conversationId":"conversation-2"}');
	perform pg_temp.tr_pass();
	update public.qorpera_thread_hand_ins set state = 'dropped';
	update public.qorpera_threads set rests_until = null;
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v -> 'resumes' = 'null' and v -> 'resumesFrom' = 'null', '33: a fresh head comes from no round: ' || (v -> 'resumes')::text || (v -> 'resumesFrom')::text);
	perform pg_temp.tr_breaks(v_binding);
	perform pg_temp.tr_pass();
	update public.qorpera_threads set rests_until = null;
	v_binding := pg_temp.tr_starts();
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(v ->> 'resumes' = 'conversation-2' and v -> 'resumesFrom' = to_jsonb((pg_temp.tr_round()).number - 1), '33: a conversation that missed the round before says so: ' || (v -> 'resumesFrom')::text);
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Keep this in mind.'')', v_thread, extensions.gen_random_uuid()));
	perform public.qorpera_thread_begins(pg_temp.clp_company(), pg_temp.cis_dana(), 'Dana', 'People nearby find us by themselves.', 'Being found', null);
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_tells', '{"p_key":"t1","p_number":2,"p_says":"The price is on the website now."}');
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_asks', '{"p_key":"q1","p_question":{"text":"May one book on a Sunday?","options":[]}}');
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_says', jsonb_build_object('p_lines', (select jsonb_agg(jsonb_build_object('key', 'l' || line, 'kind', 'said', 'says', 'Line ' || line)) from generate_series(1, 30) as line)));
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_words', jsonb_build_object('p_heard_to', (pg_temp.tr_thread()).last_seq));
	v := pg_temp.tr_calls(v_binding, 'qorpera_thread_turn');
	perform pg_temp.base_assert(jsonb_array_length(v -> 'lately') = 12 and v #>> '{lately,11,says}' = 'Line 30' and (select count(*) = 3 from jsonb_array_elements(v -> 'lately') as line(value) where line.value #>> '{from,kind}' = 'member')
		and v -> 'lately' @> '[{"says":"Keep this in mind."},{"says":"May one book on a Sunday?"},{"says":"To thread 2, Being found: The price is on the website now."}]'
		and not v -> 'lately' @> '[{"says":"Line 23"}]' and (select bool_and((line.value ->> 'seq')::bigint <= (v ->> 'heardTo')::bigint) from jsonb_array_elements(v -> 'lately') as line(value)), '33: what people said, what it still asks and what it told another are not pushed out by what it says itself: ' || (v -> 'lately')::text);
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb; v jsonb; v_try integer;
begin
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Are you there?'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_calls(v_binding, 'qorpera_thread_leaves', '{"p_heard_to":0,"p_leaves":{"conversationId":"conversation-1","resumed":false,"left":"Done.","sign":null,"called":null,"calledWhy":null,"stopped":false}}');
	perform pg_temp.cis_service(format('select to_jsonb(public.qorpera_complete_coding_turn(p_worker_id => %L, p_lease_token => %L, p_outcome => ''succeeded'', p_summary => ''Done.''))', (pg_temp.tr_thread()).worker_id, pg_temp.tr_token()));
	perform pg_temp.c4_end_job((v_binding ->> 'runId')::uuid, 'completed');
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_round()).by_person and (pg_temp.tr_round()).ended_at is not null and (pg_temp.tr_thread()).due = 'place' and not (pg_temp.tr_thread()).due_by_person,
		'35: a word a round has left unheard starts no second one for a person: ' || to_jsonb(pg_temp.tr_thread())::text);
	v := pg_temp.tr_calls(pg_temp.tr_starts(), 'qorpera_thread_turn');
	perform pg_temp.base_assert(v #>> '{words,0,says}' = 'Are you there?', '35: but it is told again in the round that comes anyway');
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v jsonb;
begin
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'The website shows one thing.');
	delete from public.qorpera_code_repositories where owner || '/' || name = (pg_temp.tr_hand_in('shop')).repository;
	v := pg_temp.tr_executor(1, 'qorpera_thread_hand_ins_to_check');
	perform pg_temp.base_assert(v #> '{handIns,0,checks}' = 'true', '36: a repository nobody has written down yet has its checks on: ' || v::text);
	insert into public.qorpera_code_repositories(profile_id, environment_id, owner, name, checks_enabled) select pg_temp.clp_company(), cofounder.environment_id, split_part((pg_temp.tr_hand_in('shop')).repository, '/', 1),
		split_part((pg_temp.tr_hand_in('shop')).repository, '/', 2), false from public.qorpera_company_cofounders as cofounder where cofounder.profile_id = pg_temp.clp_company();
	v := pg_temp.tr_executor(1, 'qorpera_thread_hand_ins_to_check');
	perform pg_temp.base_assert(v #> '{handIns,0,checks}' = 'false', '36: until somebody switches them off: ' || v::text);
end $$;
rollback to savepoint tr_ready;

update public.qorpera_fill_places_companies set threads_ahead = 2;
do $$
declare v_now record;
begin
	perform pg_temp.tr_adds('2', 'The website shows the price.');
	perform pg_temp.tr_adds('3', 'The website shows the hours.');
	perform pg_temp.base_assert((select bool_and(ended_as = 'moved') and count(*) = 2 from public.qorpera_thread_rounds), '37: two things may be built ahead of a yes');
	perform pg_temp.tr_adds('4', 'The website shows the way.');
	select * into v_now from public.qorpera_thread_now(pg_temp.tr_thread());
	perform pg_temp.base_assert((pg_temp.tr_round()).ended_as = 'nothing' and (pg_temp.tr_thread()).empty = 0 and (pg_temp.tr_thread()).waited = 1 and (pg_temp.tr_thread()).rests_until < clock_timestamp() + interval '11 minutes',
		'37: a third moves nothing, and is not held against the thread: ' || to_jsonb(pg_temp.tr_thread())::text);
	perform pg_temp.base_assert((select word and not wakes and says like 'This round moved nothing. Waits for a yes: "Work 4" and 2 before it since % New things in shop are at their limit:%Only that is at its limit. All other work toward your goal needs no yes and is welcome:%You left: Done.'
		from public.qorpera_thread_entries where kind = 'round_ended' order by seq desc limit 1) and (pg_temp.tr_thread()).due is null, '37: and is told that only new things there are at their limit: ' || (select says from public.qorpera_thread_entries where kind = 'round_ended' order by seq desc limit 1));
	perform pg_temp.base_assert(v_now.now = 'needs_you' and v_now.why ~ '^Waits for a yes: "Work 4" and 2 before it since [0-9]+ [A-Z][a-z]+ [0-9:]+ UTC[.]$', '37: it says what waits and since when: ' || v_now.now || ' ' || coalesce(v_now.why, ''));
	perform pg_temp.tr_adds(null, null);
	perform pg_temp.base_assert((pg_temp.tr_thread()).waited = 2, '37: nor is a round that left it alone: ' || to_jsonb(pg_temp.tr_thread())::text);
	perform pg_temp.tr_adds(null, null);
	select * into v_now from public.qorpera_thread_now(pg_temp.tr_thread());
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).state = 'at_work' and (pg_temp.tr_thread()).rests_until = 'infinity' and (pg_temp.tr_thread()).due is null and v_now.why like '%. It stands until somebody has answered.'
		and public.qorpera_thread_summary(pg_temp.tr_thread(), pg_temp.cis_dana()) -> 'restsUntil' = 'null', '37: after three it stands until somebody has answered, and is not taken back: ' || to_jsonb(pg_temp.tr_thread())::text || v_now.why);
	perform public.qorpera_thread_adds((pg_temp.tr_thread()).id, jsonb_build_object('kind', 'asked', 'from_kind', 'thread', 'from_name', 'Booking', 'says', 'Which hours are right?', 'ask_id', extensions.gen_random_uuid(), 'options', '[]'::jsonb));
	select * into v_now from public.qorpera_thread_now(pg_temp.tr_thread());
	perform pg_temp.base_assert(v_now.now = 'needs_you' and v_now.why like 'Which hours are right? Waits for a yes: "Work 4" and 2 before it since %. It stands until somebody has answered.', '37: a question does not hide what waits: ' || v_now.why);
end $$;
savepoint tr_stands;
do $$
begin
	perform pg_temp.tr_dana(format('select public.qorpera_discard_surface_session(%L, ''The price is wrong.'')', (pg_temp.tr_hand_in('shop')).session_id));
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).last_word = 'A member said no to "Work 4": The price is wrong. It held 3 things a stranger had seen come true. Refused, and not to be brought back: "Work 2", "Work 3", "Work 4".',
		'37: a no to several things names them: ' || (pg_temp.tr_hand_in('shop')).last_word);
	perform pg_temp.base_assert(public.qorpera_thread_settled((pg_temp.tr_thread()).id, (pg_temp.tr_hand_in('shop')).repository) = jsonb_build_array(jsonb_build_object('state', 'dropped', 'headSha', repeat('4', 40))), '37: and for the executor all of it is refused: ' || public.qorpera_thread_settled((pg_temp.tr_thread()).id, (pg_temp.tr_hand_in('shop')).repository)::text);
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).due = 'sent_back' and (pg_temp.tr_thread()).waited = 0, '37: a no sets it to work at once: ' || to_jsonb(pg_temp.tr_thread())::text);
	perform pg_temp.tr_adds('5', 'The website shows a phone number.');
	perform pg_temp.base_assert((pg_temp.tr_round()).ended_as = 'moved' and jsonb_array_length((pg_temp.tr_hand_in('shop')).held) = 1, '37: and something new moves it again: ' || to_jsonb(pg_temp.tr_round())::text);
end $$;
rollback to savepoint tr_stands;
do $$
declare v_hand_in constant public.qorpera_thread_hand_ins := pg_temp.tr_hand_in('shop'); v jsonb; v_binding jsonb; v_reader constant uuid := '15160000-0000-4000-8000-000000000003';
begin
	insert into auth.users(id, email) values (v_reader, 'reader3@example.test');
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role) values (pg_temp.clp_company(), v_reader, 'reader3@example.test', 'Rita', 'viewer');
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thread(%L)', v_hand_in.thread_id));
	perform pg_temp.base_assert((select jsonb_agg(jsonb_build_object('headSha', piece.value -> 'headSha', 'title', piece.value -> 'title') order by piece.place) from jsonb_array_elements(v #> '{handIns,0,holds}') with ordinality as piece(value, place)) = jsonb_build_array(jsonb_build_object('headSha', repeat('2', 40), 'title', 'Work 2'), jsonb_build_object('headSha', repeat('3', 40), 'title', 'Work 3'), jsonb_build_object('headSha', repeat('4', 40), 'title', 'Work 4')),
		'39: the page lists what a hand-in holds: ' || (v #> '{handIns,0,holds}')::text);
	perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', v_reader, format('select public.qorpera_refuse_hand_in(%L, %L)', v_hand_in.id, pg_temp.tr_shown(v_hand_in)))) like '42501%'
		and pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', pg_temp.cis_dana(), format('select public.qorpera_refuse_hand_in(%L, %L, %L)', v_hand_in.id, pg_temp.tr_shown(v_hand_in), array[repeat('2', 40), repeat('3', 40), repeat('4', 40)]))) like '22023%'
		and pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', pg_temp.cis_dana(), format('select public.qorpera_refuse_hand_in(%L, %L, %L)', v_hand_in.id, pg_temp.tr_shown(v_hand_in), array[repeat('9', 40)]))) like '22023%', '39: a reader refuses nothing, and nobody refuses nothing of it');
	foreach v in array array['null'::jsonb, '{}', jsonb_build_object(v_hand_in.change_id, repeat('3', 40)), pg_temp.tr_shown(v_hand_in) || jsonb_build_object(v_hand_in.id, repeat('4', 40))] loop
		perform pg_temp.base_assert(pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', pg_temp.cis_dana(), format('select public.qorpera_refuse_hand_in(%L, %L)', v_hand_in.id, v))) like '55000%has changed since it was shown%'
			and (pg_temp.tr_hand_in('shop')).state = 'waiting', '39: nobody refuses what was not shown: ' || v::text);
	end loop;
	v := pg_temp.tr_dana(format('select public.qorpera_refuse_hand_in(%L, %L, %L, ''The hours are wrong.'')', v_hand_in.id, pg_temp.tr_shown(v_hand_in), array[repeat('2', 40), repeat('4', 40)]));
	perform pg_temp.base_assert(v = jsonb_build_object('handInId', v_hand_in.id, 'state', 'dropped') and (pg_temp.tr_hand_in('shop')).last_word = 'A member said no to "Work 4": The hours are wrong. It held 3 things a stranger had seen come true. '
		|| 'Refused, and not to be brought back: "Work 3". These may come back: "Work 2" (git cherry-pick 111111111111..222222222222), "Work 4" (git cherry-pick 333333333333..444444444444).', '39: the word says what may come back, and where it lies: ' || (pg_temp.tr_hand_in('shop')).last_word);
	perform pg_temp.base_assert(public.qorpera_thread_settled(v_hand_in.thread_id, v_hand_in.repository) = jsonb_build_array(jsonb_build_object('state', 'dropped', 'headSha', repeat('4', 40), 'parts', jsonb_build_array(repeat('3', 40)),
		'back', jsonb_build_array(repeat('2', 40), repeat('4', 40)))), '39: and so does what the executor reads: ' || public.qorpera_thread_settled(v_hand_in.thread_id, v_hand_in.repository)::text);
	v_binding := pg_temp.tr_starts();
	perform pg_temp.base_assert(pg_temp.tr_hands(v_binding, 'shop', '7', 'The website shows the hours.', 'k7') ->> 'refused' = 'shown_before' and pg_temp.tr_hands(v_binding, 'shop', '8', 'The website shows the price.', 'k8') ->> 'handInId' is not null,
		'39: what was refused stays so, and what may come back can');
end $$;
rollback to savepoint tr_stands;
do $$
declare v_binding jsonb;
begin
	v_binding := null;
	update public.qorpera_threads set rests_until = null;
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_hands(v_binding, 'shop', '1', 'The website begins again.');
	perform pg_temp.tr_executor(1, 'qorpera_thread_hand_in_checked', format(', %L, %L', (pg_temp.tr_hand_in('shop')).id, '{"outcome":"unchanged"}'));
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'unchanged' and pg_temp.tr_talk() not like '%said no%', '40: it throws its work away and begins again');
	perform pg_temp.tr_adds('6', 'The website shows a map.');
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting' and jsonb_array_length((pg_temp.tr_hand_in('shop')).held) = 1 and (pg_temp.tr_round()).ended_as = 'nothing',
		'40: but not with a new count: ' || to_jsonb(pg_temp.tr_round())::text);
end $$;
rollback to savepoint tr_stands;
do $$
begin
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).due = 'place' and (pg_temp.tr_thread()).waited = 0, '37: so does a yes: ' || to_jsonb(pg_temp.tr_thread())::text);
end $$;
rollback to savepoint tr_stands;
do $$
begin
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Show the phone number, too.'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
	perform pg_temp.tr_adds('5', 'The website shows the phone number.');
	perform pg_temp.tr_adds('6', 'The website shows the map.');
	perform pg_temp.base_assert((pg_temp.tr_round()).ended_as = 'moved' and (pg_temp.tr_thread()).waited = 0, '37: a person''s word lets it build ahead again: ' || to_jsonb(pg_temp.tr_round())::text);
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts();
begin
	update public.qorpera_fill_places_companies set threads_from = null;
	perform pg_temp.tr_over(v_binding, 'Done.');
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_round()).ended_at is not null and (public.qorpera_thread_now(pg_temp.tr_thread())).now = 'rests', '38: switched off in the middle, the round that runs is closed at its end: ' || to_jsonb(pg_temp.tr_round())::text);
	update public.qorpera_threads set rests_until = null;
	perform pg_temp.tr_pass();
	perform pg_temp.base_assert((pg_temp.tr_thread()).due is null and (public.qorpera_thread_now(pg_temp.tr_thread())).why = 'Threads are switched off in this company.', '38: and no other begins');
	perform pg_temp.base_assert(pg_temp.tr_dana(format('select public.qorpera_change_thread(%L, ''{"state":"ended"}'')', (pg_temp.tr_thread()).id)) ->> 'state' = 'ended'
		and pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_threads(%L)', pg_temp.clp_company())) @> '{"on":false,"threads":[{"state":"ended"}]}', '38: and what is there can still be read and ended');
end $$;
rollback to savepoint tr_ready;

update public.qorpera_fill_places_companies set threads_ahead = 5;
do $$
declare v jsonb;
begin
	perform pg_temp.tr_two_wait();
	perform pg_temp.tr_over(pg_temp.tr_starts(), 'Looked around.');
	perform pg_temp.tr_pass();
	update public.qorpera_threads set rests_until = null;
	v := pg_temp.tr_calls(pg_temp.tr_starts(), 'qorpera_thread_turn');
	perform pg_temp.base_assert(v -> 'words' -> -1 ->> 'says' like 'This round moved nothing. Waits for a yes: "Work 2" since %; "Work 3" since %. You may still build new things ahead of that yes. All other work toward your goal needs no yes%You left: Looked around.',
		'41: below the limit the next round hears that it may build on: ' || (v -> 'words')::text);
end $$;
rollback to savepoint tr_ready;

do $$
declare v_binding jsonb := pg_temp.tr_starts(); v_hand_in public.qorpera_thread_hand_ins; v text;
begin
	perform pg_temp.tr_hands(v_binding, 'shop', '2', 'The website shows one thing.');
	perform pg_temp.tr_over(v_binding);
	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Is it done?'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_hands(v_binding, 'shop', '3', 'The website shows one thing.');
	perform pg_temp.tr_executor(1, 'qorpera_thread_hand_in_checked', format(', %L, %L', (pg_temp.tr_hand_in('shop')).id, '{"outcome":"unchanged"}'));
	perform pg_temp.tr_committed();
	perform pg_temp.tr_dana(format('select public.qorpera_undo_surface_change(%L)', (pg_temp.tr_hand_in('shop')).change_id));
	v_hand_in := pg_temp.tr_hand_in('shop');
	perform pg_temp.base_assert(v_hand_in.state = 'waiting' and v_hand_in.held = '[]' and v_hand_in.head_sha = repeat('2', 40) and v_hand_in.title = 'Work 2', '42: brought back before a stranger had seen it, it waits and holds nothing seen: ' || to_jsonb(v_hand_in)::text);
	v := pg_temp.cis_error(format('select pg_temp.cis_member(%L, %L)', pg_temp.cis_dana(), format('select public.qorpera_refuse_hand_in(%L, %L, %L)', v_hand_in.id, pg_temp.tr_shown(v_hand_in), array[v_hand_in.head_sha])));
	perform pg_temp.base_assert(v like '22023%', '42: nothing of it can be kept back: ' || v);
	perform pg_temp.base_assert(pg_temp.tr_dana(format('select public.qorpera_refuse_hand_in(%L, %L)', v_hand_in.id, pg_temp.tr_shown(v_hand_in))) ->> 'state' = 'dropped' and (pg_temp.tr_hand_in('shop')).state = 'dropped'
		and (pg_temp.tr_hand_in('shop')).last_word like 'A member said no to "Work %".', '42: and a no refuses all of it: ' || (pg_temp.tr_hand_in('shop')).last_word);
end $$;
rollback to savepoint tr_ready;

rollback;
