-- @fixture 1463_claude_pays_for_interface_sessions.test.sql until "savepoint cis_walk;"

create function pg_temp.tp_pulse() returns public.qorpera_surface_automations language sql as $$
	select * from public.qorpera_surface_automations where profile_id = pg_temp.clp_company() and key = 'cofounder-pulse'
$$;
create function pg_temp.tp_check_in() returns jsonb language plpgsql as $$
declare v jsonb := pg_temp.cis_service(format('select public.qorpera_surface_trigger_automation(%L)', (pg_temp.tp_pulse()).id));
	v_wake public.qorpera_wake_occurrences;
begin
	perform pg_temp.base_assert(v ->> 'status' = 'started', 'the check-in starts: ' || v::text);
	select * into v_wake from public.qorpera_wake_occurrences where id = (v ->> 'wakeId')::uuid;
	return pg_temp.cwf_go(v_wake);
end $$;
create function pg_temp.tp_says(p_run jsonb, p_request jsonb) returns text language plpgsql as $$
begin
	perform pg_temp.base_claims('service_role');
	return public.qorpera_native_to_prove(p_run, p_request);
end $$;
create function pg_temp.tp_refuses(p_run jsonb, p_request jsonb, p_words text) returns void language plpgsql as $$
declare v text;
begin
	begin
		v := pg_temp.tp_says(p_run, p_request);
	exception when others then v := sqlerrm; end;
	perform pg_temp.base_assert(position(p_words in v) > 0, 'refused with "' || p_words || '": ' || p_request::text || ' said ' || v);
end $$;
create function pg_temp.tp_starts(p_run jsonb, p_title text, p_entry integer, p_more jsonb default '{}') returns uuid language sql as $$
	select (pg_temp.cis_host(p_run, 'qorpera_native_surface_start_session', jsonb_build_object('p_surface_id', pg_temp.cis('shop'),
		'p_prompt', p_title, 'p_title', p_title, 'p_parent_run_id', p_run ->> 'runId', 'p_to_prove', p_entry) || p_more)
		->> 'sessionId')::uuid
$$;
create function pg_temp.tp_start_refused(p_run jsonb, p_entry integer, p_words text, p_more jsonb default '{}') returns void
language plpgsql as $$
declare v text := pg_temp.cis_error(format('select pg_temp.tp_starts(%L, ''Refused'', %L, %L)', p_run, p_entry, p_more));
begin
	perform pg_temp.base_assert(position(p_words in v) > 0, 'refused with "' || p_words || '", said ' || coalesce(v, 'nothing'));
end $$;
create function pg_temp.tp_entry(p_number integer) returns public.qorpera_to_prove language sql as $$
	select * from public.qorpera_to_prove where profile_id = pg_temp.clp_company() and number = p_number
$$;

savepoint tp_tools;
do $$
declare v_role text; v_name text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		for v_name in select p.oid::regprocedure::text from pg_catalog.pg_proc as p where p.pronamespace = 'public'::regnamespace
			and (p.proname like 'qorpera\_to\_prove%' or p.proname in ('qorpera_sentences_by', 'qorpera_stranger_ended')) loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, v_name, 'execute'), v_role || ' calls ' || v_name);
		end loop;
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_to_prove', 'select'), v_role || ' reads the list');
	end loop;
	perform pg_temp.base_assert(not has_function_privilege('authenticated', 'public.qorpera_native_to_prove(jsonb,jsonb)', 'execute')
		and not has_function_privilege('authenticated', 'public.qorpera_native_to_prove_own(uuid,uuid,uuid,text,text)', 'execute'),
		'a member calls no door of the agents');
	perform pg_temp.cis_service(format('select public.qorpera_service_bootstrap_company_surfaces(%L, %L)', pg_temp.clp_company(), pg_temp.cis_dana()));
	perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_automation_login(%L, true)', (pg_temp.tp_pulse()).id));
end $$;

do $$
declare v_run jsonb := pg_temp.tp_check_in(); v_first uuid; v_second uuid; v jsonb; v_list text; v_talk jsonb;
	v_new constant jsonb := '{"action":"add","says":"A visitor sees what it costs.","shownWhen":"Open the front page: the price stands there.","ifFalse":"Nobody can buy."}';
begin
	perform pg_temp.base_assert(not (pg_temp.cis_host(v_run, 'qorpera_native_surface_describe_senses', '{}') ? 'toProve'), '1: off, nothing is said');
	perform pg_temp.tp_refuses(v_run, '{"action":"read"}', 'keeps no list');
	v_first := pg_temp.tp_starts(v_run, 'Off', null);
	perform pg_temp.base_assert(v_first is not null, '1: off, work starts as before');
	perform pg_temp.tp_start_refused(v_run, 1, 'keeps no list');
	insert into public.qorpera_fill_places_companies(profile_id) values (pg_temp.clp_company());
	perform pg_temp.tp_refuses(v_run, '{"action":"read"}', 'keeps no list');
	update public.qorpera_fill_places_companies set sentences_by = 'cofounder' where profile_id = pg_temp.clp_company();

	perform pg_temp.base_assert(pg_temp.tp_starts(v_run, 'Before the list', null) is not null, '2: before there is a list, work starts without it');
	perform pg_temp.tp_refuses(v_run, '{"action":"add","says":"No proof."}', 'needs says, shownWhen and ifFalse');
	perform pg_temp.tp_says(v_run, '{"action":"aim","says":"People buy without help."}');
	perform pg_temp.tp_says(v_run, v_new);
	v_list := pg_temp.tp_says(v_run, v_new || '{"says":"A visitor can pay.","rank":1}');
	perform pg_temp.base_assert(v_list = E'Aim: People buy without help.\n2. A visitor can pay. Shown when: Open the front page: the price stands there.'
		|| E' If false: Nobody can buy. Free.\n1. A visitor sees what it costs. Shown when: Open the front page: the price stands there.'
		|| E' If false: Nobody can buy. Free.\nIn the drawer: 0', '2: the list, weightiest first: ' || v_list);
	perform pg_temp.base_assert(pg_temp.cis_host(v_run, 'qorpera_native_surface_describe_senses', '{}') -> 'toProve'
		= jsonb_build_object('by', 'cofounder', 'list', v_list), '2: and in the senses');

	perform pg_temp.tp_start_refused(v_run, null, 'Nobody asked for this session');
	perform pg_temp.tp_start_refused(v_run, 9, 'not on the list');
	perform pg_temp.tp_start_refused(v_run, 1, 'taken by one session', '{"p_exploration_count":2}');
	v_first := pg_temp.tp_starts(v_run, 'Show the price', 1);
	perform pg_temp.tp_start_refused(v_run, 1, 'is taken by "Show the price"');
	perform pg_temp.base_assert((pg_temp.cis_session(v_first)).to_prove_id = (pg_temp.tp_entry(1)).id
		and (pg_temp.cis_session(v_first)).notify_on_ready, '3: one session holds it, and the Co-Founder hears of it');
	perform pg_temp.base_assert(pg_temp.tp_says(v_run, '{"action":"read"}') like '%Taken by "Show the price".%', '3: everybody sees who');
	perform pg_temp.tp_refuses(v_run, '{"action":"false","number":1,"note":"No."}', 'is taken');
	perform pg_temp.base_assert(pg_temp.cis_error(format('update public.qorpera_surface_sessions set to_prove_id = %L where id = %L',
		(pg_temp.tp_entry(1)).id, pg_temp.tp_starts(v_run, 'Second', 2))) like '%one_taker%', '3: the database holds it to one');
	update public.qorpera_surface_sessions set state = 'failed' where id = v_first;
	v_second := pg_temp.tp_starts(v_run, 'Again', 1);
	update public.qorpera_surface_sessions set state = 'queued' where id = v_first;
	perform pg_temp.base_assert((pg_temp.cis_session(v_first)).to_prove_id is null
		and (pg_temp.cis_session(v_second)).to_prove_id is not null, '3: one that comes back later has lost it to the next');
	update public.qorpera_surface_sessions set state = 'discarded' where id in (v_first, v_second);

	perform pg_temp.tp_refuses(v_run, '{"action":"proven","number":1,"note":"I saw it."}', 'Only a stranger or the owner');
	perform pg_temp.tp_refuses(v_run, '{"action":"false","number":1}', 'Say in note');
	v_list := pg_temp.tp_says(v_run, '{"action":"false","number":1,"note":"Nobody looks for a price."}');
	perform pg_temp.base_assert(v_list like E'%Ended lately:\n1. A visitor sees what it costs. FALSE: Nobody looks for a price.%', '4: ended: ' || v_list);
	perform pg_temp.tp_says(v_run, '{"action":"add","number":1}');
	perform pg_temp.base_assert((pg_temp.tp_entry(1)).place = 'list' and (pg_temp.tp_entry(1)).ended_as is null, '4: and opened again');
	perform pg_temp.tp_says(v_run, '{"action":"drawer","number":1}');
	perform pg_temp.tp_says(v_run, '{"action":"drawer","says":"The logo is blurred."}');
	perform pg_temp.base_assert(pg_temp.tp_says(v_run, '{"action":"read_drawer"}') = E'3. The logo is blurred.\n1. A visitor sees what it costs.',
		'4: the drawer');
	perform pg_temp.tp_refuses(v_run, '{"action":"add","number":3}', 'needs shownWhen');

	for v_i in 1 .. 7 loop perform pg_temp.tp_says(v_run, v_new || jsonb_build_object('says', 'Entry ' || v_i)); end loop;
	perform pg_temp.tp_refuses(v_run, v_new, 'holds eight');
	perform pg_temp.base_assert((select count(*) = 8 from public.qorpera_to_prove where place = 'list'), '5: eight, and the ninth is not kept');
	for v_i in 4 .. 8 loop perform pg_temp.tp_says(v_run, jsonb_build_object('action', 'owner', 'number', v_i, 'note', 'May we?')); end loop;
	perform pg_temp.tp_refuses(v_run, '{"action":"owner","number":9,"note":"May we?"}', 'Five already wait');
	perform pg_temp.cwf_end(v_run);

	v_talk := pg_temp.cis_post(pg_temp.cis_dana(), pg_temp.cwf_alice(), 'Yes, and build a thing');
	perform pg_temp.base_assert(pg_temp.tp_starts(v_talk, 'Asked for', null) is not null, '6: what a member asks for takes no entry');
	v_list := public.qorpera_to_prove_change(pg_temp.clp_company(), '{"action":"proven","number":4,"note":"They paid."}', true);
	perform pg_temp.base_assert((pg_temp.tp_entry(4)).ended_as = 'proven', '6: the owner''s word proves: ' || v_list);
	perform pg_temp.cwf_end(v_talk);

	update public.qorpera_fill_places_companies set sentences_by = null where profile_id = pg_temp.clp_company();
	perform pg_temp.base_assert(not (public.qorpera_native_surface_describe_senses(pg_temp.clp_company()) ? 'toProve'), '7: off again');
end $$;

do $$
declare v_other constant uuid := '14800000-0000-4000-8000-000000000011';
begin
	insert into public.qorpera_profiles(id, name, created_by_user_id) values (v_other, 'Other', pg_temp.clp_owner());
	insert into public.qorpera_fill_places_companies(profile_id, sentences_by) values (v_other, 'cofounder');
	perform public.qorpera_to_prove_add(v_other, 'list', 'Theirs', 'Seen', 'Lost');
	perform pg_temp.base_assert(public.qorpera_to_prove_text(v_other, true) = E'1. Theirs Shown when: Seen If false: Lost Free.\nIn the drawer: 0'
		and public.qorpera_to_prove_text(pg_temp.clp_company(), true) not like '%Theirs%', '8: each company its own list');
	delete from public.qorpera_to_prove where profile_id = v_other;
end $$;

rollback;
