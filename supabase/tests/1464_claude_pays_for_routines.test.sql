-- @fixture 1463_claude_pays_for_interface_sessions.test.sql until "savepoint cis_walk;"

create function pg_temp.crt_error(p_sql text) returns text language plpgsql as $$
declare v jsonb;
begin
	execute p_sql into v;
	return 'ok';
exception when others then
	perform set_config('role', 'none', true);
	perform pg_temp.base_claims('service_role');
	return case when sqlstate = 'PGRST' then sqlerrm::jsonb ->> 'code' else sqlstate || ' ' || sqlerrm end;
end $$;
create function pg_temp.crt_path(p_name text, p_agent text default 'bob') returns text language sql as $$
	select 'QorperaOS/agents/' || p_agent || '/routines/' || p_name || '.md'
$$;
create function pg_temp.crt_every(p_minutes integer default 60) returns jsonb language sql as $$
	select jsonb_build_object('when', 'every', 'minutes', p_minutes, 'starts', null)
$$;
create function pg_temp.crt_parse(p_id uuid, p_title text, p_extra jsonb default '{}') returns jsonb language sql as $$
	select jsonb_build_object('kind', 'routine', 'id', p_id, 'title', p_title, 'status', 'active', 'trigger', pg_temp.crt_every(),
		'timezone', null, 'ends', null, 'runs', null, 'quiet', null, 'effort', 'medium', 'reply', 'optional', 'conclusion', null,
		'instructions', 'Look at the inbox.') || p_extra
$$;
create function pg_temp.crt_member(p_user uuid) returns jsonb language sql as $$
	select jsonb_build_object('kind', 'member', 'userId', p_user)
$$;
create function pg_temp.crt_unit(p_path text, p_parse jsonb) returns jsonb language sql as $$
	select pg_temp.base_write(p_path, 'routine', E'---\n' || p_parse::text || E'\n---\n', p_parse, pg_temp.base_version(p_path))
$$;
create function pg_temp.crt_commit(p_actor jsonb, p_unit jsonb) returns text language plpgsql as $$
declare v jsonb; v_manifest text := p_unit #>> '{file,manifestSha256}';
begin
	perform pg_temp.base_claims('service_role');
	if p_unit ->> 'op' in ('move', 'delete') then
		p_unit := p_unit || jsonb_build_object('expectedVersion', pg_temp.base_version(coalesce(p_unit ->> 'from', p_unit ->> 'path')));
	end if;
	if v_manifest is not null then
		perform pg_temp.base_seal(p_actor, (select manifest_text from public.qorpera_folder_upload_intents
			where environment_id = pg_temp.cwf_environment() and manifest_sha256 = v_manifest limit 1));
	end if;
	v := public.qorpera_folder_commit(pg_temp.cwf_environment(), p_actor, 'crt-' || extensions.gen_random_uuid(), jsonb_build_array(p_unit));
	perform pg_temp.base_follow_ups();
	return case when v #>> '{units,0,outcome}' = 'saved' then 'saved'
		else coalesce(v #>> '{units,0,problems,0,message}', v::text) end;
end $$;
create function pg_temp.crt_save(p_actor jsonb, p_name text, p_parse jsonb) returns text language sql as $$
	select pg_temp.crt_commit(p_actor, pg_temp.crt_unit(pg_temp.crt_path(p_name), p_parse))
$$;
create function pg_temp.crt_row(p_id uuid) returns public.qorpera_cloud_routines language sql as $$
	select * from public.qorpera_cloud_routines where id = p_id
$$;
create function pg_temp.crt_version(p_id uuid) returns public.qorpera_cloud_routine_versions language sql as $$
	select version.* from public.qorpera_cloud_routine_versions as version
	join public.qorpera_cloud_routines as routine on routine.id = version.routine_id and routine.current_version = version.version
	where routine.id = p_id
$$;
create function pg_temp.crt_owner(p_id uuid) returns uuid language sql as $$
	select public.qorpera_claude_binding_owner((pg_temp.crt_version(p_id)).sponsor_binding_id)
$$;
create function pg_temp.crt_payer(p_user uuid) returns jsonb language sql as $$
	select pg_temp.cis_member(p_user, format('select public.qorpera_member_routine_payer(%L)', pg_temp.clp_company())) -> 'claude'
$$;
create function pg_temp.crt_choose(p_user uuid, p_routine uuid, p_claude boolean) returns text language sql as $$
	select pg_temp.crt_error(format('select pg_temp.cis_member(%L, %L)', p_user, format('select public.qorpera_choose_routine_payer(%L, %L, %L)',
		pg_temp.clp_company(), p_routine, p_claude)))
$$;
create function pg_temp.crt_conversation(p_user uuid, p_model text) returns void language sql as $$
	insert into public.qorpera_member_default_models(user_id, conversation_model) values (p_user, p_model)
	on conflict (user_id) do update set conversation_model = excluded.conversation_model
$$;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_id uuid; v_text text; v jsonb;
begin
	perform pg_temp.base_assert(public.qorpera_member_first_run_sponsor(pg_temp.clp_company(), v_dana) is null
		and public.qorpera_member_first_run_sponsor(pg_temp.clp_company(), v_owner) is not null, '0: one member has only Claude, one has both');
	begin
		delete from public.qorpera_member_default_models where user_id = v_dana;
		v_id := extensions.gen_random_uuid();
		perform pg_temp.base_assert(not exists (select 1 from public.qorpera_claude_login_links where owner_user_id = v_dana),
			'1: a login never used in the company');
		v_text := pg_temp.crt_save(pg_temp.crt_member(v_dana), 'first', pg_temp.crt_parse(v_id, 'First'));
		perform pg_temp.base_assert(v_text like 'this routine would run on your Claude login, which has not been used in this company yet%',
			'1: a file saved before it is linked says what to do: ' || v_text);
		v := pg_temp.crt_payer(v_dana);
		perform pg_temp.base_assert(v = jsonb_build_object('available', true, 'first', true, 'state', 'ok', 'email', 'dana@example.test',
			'resetsAt', null), '1: the member is offered it: ' || coalesce(v::text, 'null'));
		v_text := pg_temp.crt_save(pg_temp.crt_member(v_dana), 'first', pg_temp.crt_parse(v_id, 'First'));
		perform pg_temp.base_assert(v_text = 'saved' and pg_temp.crt_owner(v_id) = v_dana and (pg_temp.crt_version(v_id)).created_by_user_id = v_dana
			and (pg_temp.crt_row(v_id)).status = 'active', '1: then it pays: ' || v_text);
		raise exception 'crt-undo';
	exception when raise_exception then if sqlerrm <> 'crt-undo' then raise; end if;
	end;
end $$;

create function pg_temp.crt_post_gpt(p_user uuid, p_staff uuid, p_text text) returns jsonb language plpgsql as $$
declare v_state text := pg_temp.clp_post(p_staff, p_text, p_user, pg_temp.cwf_gpt());
begin
	perform pg_temp.base_assert(v_state = 'ok', p_text || ': ' || v_state);
	return pg_temp.cwf_go(pg_temp.clp_newest(p_staff));
end $$;
create function pg_temp.crt_post_company(p_user uuid, p_staff uuid, p_text text) returns jsonb language plpgsql as $$
declare v jsonb := pg_temp.crt_post_gpt(pg_temp.clp_owner(), p_staff, p_text);
begin
	set local session_replication_role = replica;
	update public.qorpera_execution_runs set requested_by_user_id = p_user, created_by_user_id = p_user, sponsored_by_user_id = null,
		sponsor_binding_id = (current_setting('qorpera_test.cwf_company_sponsor')::jsonb ->> 'binding_id')::uuid
	where id = (v ->> 'runId')::uuid;
	set local session_replication_role = origin;
	return v;
end $$;
create function pg_temp.crt_login(p_id uuid) returns uuid language sql as $$
	select pg_temp.clp_login_of((pg_temp.crt_version(p_id)).sponsor_binding_id)
$$;
create function pg_temp.crt_new(p_actor jsonb, p_name text, p_extra jsonb default '{}') returns uuid language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid(); v_text text := pg_temp.crt_save(p_actor, p_name, pg_temp.crt_parse(v_id, p_name, p_extra));
begin
	perform pg_temp.base_assert(v_text = 'saved', 'the routine ' || p_name || ' is saved: ' || v_text);
	return v_id;
end $$;
create function pg_temp.crt_rule(p_actor jsonb, p_name text, p_parse jsonb) returns text language sql as $$
	select coalesce(public.qorpera_company_state_routine_rules(pg_temp.cwf_environment(), pg_temp.clp_company(), p_actor,
		public.qorpera_folder_key(pg_temp.crt_path(p_name)), p_parse, false) #>> '{problems,0,message}', 'ok')
$$;
create function pg_temp.crt_view(p_user uuid, p_run uuid) returns jsonb language sql as $$
	select jsonb_build_object('kind', 'staff_agent', 'staffAgentId', pg_temp.clp_bob(), 'requesterUserId', p_user,
		'audience', jsonb_build_object('kind', 'company'), 'sessionKind', 'in_house', 'runId', p_run)
$$;
create function pg_temp.crt_file(p_id uuid) returns jsonb language sql as $$
	select version.structured -> 'parse' from public.qorpera_folder_path_versions as version
	where version.version = (pg_temp.crt_row(p_id)).folder_path_version
$$;
create function pg_temp.crt_pick(p_user uuid, p_id uuid, p_claude boolean, p_connection uuid default null) returns text language sql as $$
	select pg_temp.crt_error(format('select pg_temp.cis_member(%L, %L)', p_user,
		format('select public.qorpera_set_routine_login(%L, %L, %L)', p_id, p_connection, p_claude)))
$$;
create function pg_temp.crt_read(p_user uuid, p_id uuid) returns jsonb language sql as $$
	select pg_temp.cis_member(p_user, format('select public.qorpera_get_routine_payer(%L)', p_id))
$$;
create function pg_temp.crt_file_change() returns jsonb language sql as $$
	select '{"trigger":{"when":"file-change","watch":"docs","match":"subtree"},"timezone":"Europe/Copenhagen"}'::jsonb
$$;

savepoint crt_first;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_id uuid; v_text text; v_talk jsonb; v_gpt jsonb;
	v_case record;
begin
	perform pg_temp.crt_payer(v_dana);
	delete from public.qorpera_member_default_models where user_id = v_owner;
	perform pg_temp.base_assert(not (pg_temp.crt_payer(v_owner) ->> 'first')::boolean, '2: with both logins and no choice, ChatGPT is first');
	perform pg_temp.base_assert(pg_temp.crt_login(pg_temp.crt_new(pg_temp.crt_member(v_owner), 'plain')) is null, '2: and pays');
	perform pg_temp.crt_conversation(v_owner, 'claude-opus-5-5');
	perform pg_temp.base_assert((pg_temp.crt_payer(v_owner) ->> 'first')::boolean
		and pg_temp.crt_login(pg_temp.crt_new(pg_temp.crt_member(v_owner), 'talks')) = pg_temp.cwf_one(),
		'2: a member who talks on Claude has it pay');
	perform pg_temp.base_assert(pg_temp.crt_commit(pg_temp.crt_member(v_owner), '{"op":"mkdir","path":"docs"}') = 'saved', '2: a folder to watch');
	perform pg_temp.base_assert(pg_temp.crt_login(pg_temp.crt_new(pg_temp.crt_member(v_owner), 'listens', pg_temp.crt_file_change())) is null,
		'2: but never for a listener');
	perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
	for v_case in select * from (values (true, 'gpt-6.2-sol'), (false, 'claude-fable-5-2')) as listed(claude, model) loop
		perform pg_temp.crt_conversation(v_owner, v_case.model);
		v_id := extensions.gen_random_uuid();
		v_text := pg_temp.crt_choose(v_owner, v_id, v_case.claude);
		perform pg_temp.base_assert(v_text = 'ok', '2: the choice is recorded: ' || v_text);
		perform pg_temp.base_assert(pg_temp.crt_save(pg_temp.crt_member(v_dana), 'other-' || v_case.claude, pg_temp.crt_parse(
			extensions.gen_random_uuid(), 'Other')) = 'saved', '2: another member''s save is not touched by it');
		v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'chosen-' || v_case.claude, pg_temp.crt_parse(v_id, 'Chosen'));
		perform pg_temp.base_assert(v_text = 'saved' and pg_temp.crt_file(v_id) ->> 'id' = v_id::text
			and (pg_temp.crt_login(v_id) is not null) = v_case.claude
			and not exists (select 1 from public.qorpera_routine_payer_choices), '2: a recorded choice decides and is used once: ' || v_text);
		perform pg_temp.base_assert(pg_temp.crt_choose(v_owner, v_id, true) like '22023%', '2: not for one that exists');
	end loop;
	perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
	v_id := extensions.gen_random_uuid();
	perform pg_temp.crt_choose(v_owner, v_id, true);
	update public.qorpera_routine_payer_choices set chosen_at = clock_timestamp() - interval '25 hours';
	perform pg_temp.base_assert(pg_temp.crt_save(pg_temp.crt_member(v_owner), 'old-choice', pg_temp.crt_parse(v_id, 'Old')) = 'saved'
		and pg_temp.crt_login(v_id) is null, '2: a choice a day old is forgotten');

	v_talk := pg_temp.cis_post(v_dana, pg_temp.cwf_alice(), 'Make a routine');
	v_gpt := pg_temp.cis_post(v_owner, pg_temp.cwf_carol(), 'Make one too');
	v_id := pg_temp.crt_new(pg_temp.c4_actor(v_talk), 'from-claude');
	perform pg_temp.base_assert((pg_temp.crt_version(v_id)).sponsor_binding_id = (pg_temp.cwf_run(v_talk)).sponsor_binding_id
		and (pg_temp.crt_version(v_id)).created_by_user_id = v_dana and (pg_temp.crt_row(v_id)).status = 'active',
		'4: a run on Claude saves on its own login');
	v_text := (public.qorpera_prepare_routine_login(v_talk) -> 'login')::text;
	perform pg_temp.base_assert(v_text::jsonb ->> 'bindingId' = (pg_temp.cwf_run(v_talk)).sponsor_binding_id::text,
		'4: which is prepared for it: ' || v_text);
	v_text := pg_temp.crt_save(pg_temp.c4_actor(v_talk), 'listens-claude', pg_temp.crt_parse(extensions.gen_random_uuid(), 'Listens',
		pg_temp.crt_file_change()));
	perform pg_temp.base_assert(v_text = 'a Claude login pays only for work its member starts; a file-change routine needs another AI login',
		'6: not a listener: ' || v_text);
	insert into public.qorpera_event_hooks(id, profile_id, environment_id, name, purpose, proof, address, created_by_user_id)
	values ('14640000-0000-4000-8000-0000000000e1', pg_temp.clp_company(), pg_temp.cwf_environment(), 'orders', 'Orders', 'address',
		repeat('k', 43), v_owner);
	insert into public.qorpera_company_sites(profile_id, environment_id, slug, source_path, created_by_staff_agent_id)
	values (pg_temp.clp_company(), pg_temp.cwf_environment(), 'crt-shop', 'site', pg_temp.cwf_alice());
	for v_case in select * from (values ('{"when":"data-change","database":"sales"}'::jsonb, 'a listener'),
		('{"when":"code-change","repo":"Qorpera/Qorpera_Base"}', 'a listener'), ('{"when":"app-unhealthy","site":"crt-shop"}', 'a listener'),
		('{"when":"event","hook":"14640000-0000-4000-8000-0000000000e1"}', 'an event')) as listed(trigger, words) loop
		foreach v_text in array array[v_talk ->> 'runId', v_gpt ->> 'runId'] loop
			v_text := coalesce(public.qorpera_company_state_routine_rules(pg_temp.cwf_environment(), pg_temp.clp_company(),
				pg_temp.crt_view(case v_text when v_talk ->> 'runId' then v_dana else v_owner end, v_text::uuid),
				'qorperaos/agents/alice/routines/x.md', pg_temp.crt_parse(extensions.gen_random_uuid(), 'X', jsonb_build_object('trigger',
					v_case.trigger)), false) #>> '{problems,0,message}', 'ok') || case v_text when v_talk ->> 'runId' then '' else '!' end;
			perform pg_temp.base_assert(case when v_text like '%!' then v_text not like '%Claude%' else v_text
				like 'a Claude login pays only for work its member starts; ' || v_case.words || '%' end, '6: ' || v_case.trigger::text || ': ' || v_text);
		end loop;
	end loop;
	perform pg_temp.crt_conversation(v_owner, 'claude-opus-5-5');
	perform pg_temp.base_assert(pg_temp.crt_login(pg_temp.crt_new(pg_temp.c4_actor(v_gpt), 'from-gpt')) is null,
		'4: a run on ChatGPT saves on ChatGPT, whatever its member''s default');
end $$;
rollback to savepoint crt_first;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_id uuid; v_parse jsonb; v_text text; v_gpt jsonb;
	v_company jsonb; v_claude jsonb; v_who text; v_actor jsonb; v_what text; v_change jsonb; v_before public.qorpera_cloud_routine_versions;
	v_move jsonb := '{"op":"move","from":"QorperaOS/agents/bob/routines/mine.md","to":"QorperaOS/agents/carol/routines/mine.md"}';
	v_actors jsonb; v_views jsonb; v_commit public.qorpera_folder_commits; v_words text; v_state text; v_gpt_routine uuid;
begin
	perform pg_temp.crt_conversation(v_owner, 'claude-opus-5-5');
	perform pg_temp.crt_payer(v_owner);
	v_id := pg_temp.crt_new(pg_temp.crt_member(v_owner), 'mine');
	v_before := pg_temp.crt_version(v_id);
	perform pg_temp.base_assert(pg_temp.crt_login(v_id) = pg_temp.cwf_one(), '5: a routine on the owner''s Claude login');
	perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
	v_gpt := pg_temp.crt_post_gpt(v_owner, pg_temp.cwf_carol(), 'On ChatGPT');
	v_company := pg_temp.crt_post_company(pg_temp.cwf_member(), pg_temp.clp_bob(), 'On the company account');
	perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.cwf_run(v_gpt)).sponsor_binding_id) is null
		and (pg_temp.cwf_run(v_company)).sponsor_binding_id = (current_setting('qorpera_test.cwf_company_sponsor')::jsonb ->> 'binding_id')::uuid,
		'5: the owner''s run on ChatGPT, and a teammate''s on the company account');
	v_actors := jsonb_build_object('teammate', pg_temp.crt_member(v_dana), 'owner on ChatGPT', pg_temp.c4_actor(v_gpt));
	v_views := jsonb_build_object('company account', pg_temp.crt_view(pg_temp.cwf_member(), (v_company ->> 'runId')::uuid),
		'view with no run', pg_temp.crt_view(v_owner, null));
	foreach v_state in array array['active', 'paused'] loop
		if v_state = 'paused' then
			v_text := pg_temp.crt_save(pg_temp.crt_member(v_dana), 'mine', pg_temp.crt_file(v_id) || '{"status":"paused"}');
			perform pg_temp.base_assert(v_text = 'saved' and (pg_temp.crt_row(v_id)).status = 'paused'
				and pg_temp.crt_version(v_id) = v_before, '5: anyone may pause it: ' || v_text);
		end if;
		for v_who, v_actor in select key, value from jsonb_each(v_actors) loop
			v_words := case v_who when 'owner on ChatGPT' then 'this routine runs on a Claude login: change it in a conversation on Claude%'
				else 'this routine runs on %''s Claude login. Only they can change it or switch it on%' end;
			for v_what, v_change in select key, value from jsonb_each('{"title":{"title":"Other"},"effort":{"effort":"high"},"runs":{"runs":5},
				"ends":{"ends":"2099-01-01T00:00:00Z"},"instructions":{"instructions":"Spend it all."},"trigger":{"trigger":{"when":"every","minutes":5,"starts":null}},
				"quiet":{"quiet":{"start":"22:00","end":"06:00","timezone":"Europe/Copenhagen"}},"on":{"status":"active"}}'::jsonb) loop
				continue when v_what = 'on' and v_state = 'active';
				v_text := pg_temp.crt_save(v_actor, 'mine', pg_temp.crt_file(v_id) || v_change);
				perform pg_temp.base_assert(v_text like v_words and pg_temp.crt_version(v_id) = v_before
					and (pg_temp.crt_row(v_id)).status = v_state, '5: ' || v_who || ' changes ' || v_what || ' while ' || v_state || ': ' || v_text);
			end loop;
			v_text := pg_temp.crt_commit(v_actor, v_move);
			perform pg_temp.base_assert(v_text like v_words and pg_temp.crt_version(v_id) = v_before, '5: ' || v_who || ' moves it: ' || v_text);
		end loop;
		for v_who, v_actor in select key, value from jsonb_each(v_views) loop
			v_words := case v_who when 'company account' then 'this routine runs on %''s Claude login. Only they can change it%'
				else 'this routine runs on a Claude login: change it in a conversation on Claude%' end;
			foreach v_change in array array['{"title":"Other"}'::jsonb, '{"quiet":{"start":"22:00","end":"06:00","timezone":"Europe/Copenhagen"}}',
				'{"runs":5}', case v_state when 'paused' then '{"status":"active"}' else '{"effort":"high"}' end::jsonb] loop
				v_text := pg_temp.crt_rule(v_actor, 'mine', pg_temp.crt_file(v_id) || v_change);
				perform pg_temp.base_assert(v_text like v_words, '5: ' || v_who || ' while ' || v_state || ': ' || v_text);
			end loop;
			v_text := public.qorpera_folder_structured_decide(pg_temp.cwf_environment(), v_actor, extensions.gen_random_uuid(), 1, v_move,
				v_move ->> 'from', v_move ->> 'to') #>> '{problems,0,message}';
			perform pg_temp.base_assert(v_text like v_words, '5: ' || v_who || ' moves it: ' || coalesce(v_text, 'moved'));
			perform pg_temp.base_assert(pg_temp.crt_rule(v_actor, 'mine', pg_temp.crt_file(v_id) || '{"status":"paused"}') = 'ok',
				'5: ' || v_who || ' may pause it');
			v_commit.actor_kind := 'staff_agent';
			v_commit.requester_id := (v_actor ->> 'requesterUserId')::uuid;
			v_commit.run_id := (v_actor ->> 'runId')::uuid;
			v_commit.sponsor_binding_id := (select sponsor_binding_id from public.qorpera_execution_runs where id = v_commit.run_id);
			v_commit.sponsor_version := 1;
			perform pg_temp.base_assert((select pays.binding_id = v_before.sponsor_binding_id and pays.user_id = v_owner and not pays.paid
				from public.qorpera_company_state_routine_saver_pays(v_commit, pg_temp.clp_company(), v_before) as pays),
				'5: and were it let through, it would stay on its login, unpaid: ' || v_who);
		end loop;
	end loop;

	begin
		v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'mine', pg_temp.crt_file(v_id) || '{"status":"active"}');
		set local session_replication_role = replica;
		update public.qorpera_cloud_routines set status = 'paused', pause_reason = 'needs_model_account' where id = v_id;
		set local session_replication_role = origin;
		foreach v_actor in array array[pg_temp.crt_member(v_dana), pg_temp.c4_actor(v_gpt)] loop
			v_text := pg_temp.crt_save(v_actor, 'mine', pg_temp.crt_file(v_id));
			perform pg_temp.base_assert(v_text like 'this routine runs on%' and (pg_temp.crt_row(v_id)).status = 'paused',
				'5: nobody else resumes it by saving it as it is: ' || v_text);
		end loop;
		v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'mine', pg_temp.crt_file(v_id));
		perform pg_temp.base_assert(v_text = 'saved' and (pg_temp.crt_row(v_id)).status = 'active', '5: its owner does: ' || v_text);
		raise exception 'crt-undo';
	exception when raise_exception then if sqlerrm <> 'crt-undo' then raise; end if;
	end;
	begin
		v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'mine', pg_temp.crt_file(v_id) || '{"status":"active","title":"Mine again"}');
		perform pg_temp.base_assert(v_text = 'saved' and (pg_temp.crt_row(v_id)).status = 'active' and pg_temp.crt_login(v_id) = pg_temp.cwf_one()
			and (pg_temp.crt_version(v_id)).title = 'Mine again', '5: its owner changes it and switches it on: ' || v_text);
		v_text := pg_temp.crt_commit(pg_temp.crt_member(v_owner), v_move);
		perform pg_temp.base_assert(v_text = 'saved' and pg_temp.crt_login(v_id) = pg_temp.cwf_one()
			and (pg_temp.crt_version(v_id)).staff_agent_id = pg_temp.cwf_carol(), '5: and hands it to another agent: ' || v_text);
		raise exception 'crt-undo';
	exception when raise_exception then if sqlerrm <> 'crt-undo' then raise; end if;
	end;
	begin
		v_text := pg_temp.crt_commit(pg_temp.crt_member(v_dana), jsonb_build_object('op', 'delete', 'path', pg_temp.crt_path('mine')));
		perform pg_temp.base_assert(v_text = 'saved' and (pg_temp.crt_row(v_id)).folder_retired_at is not null, '5: anyone may remove it: ' || v_text);
		v_parse := pg_temp.crt_file(v_id);
		v_text := pg_temp.crt_save(pg_temp.crt_member(v_dana), 'mine', v_parse || '{"title":"Hers"}');
		perform pg_temp.base_assert(v_text like 'this routine runs on %''s Claude login%', '5: brought back changed by another: ' || v_text);
		v_text := pg_temp.crt_save(pg_temp.crt_member(v_dana), 'mine', v_parse || '{"status":"active"}');
		perform pg_temp.base_assert(case when v_parse ->> 'status' = 'active' then v_text = 'saved' else v_text like 'this routine runs on%' end,
			'5: or switched on: ' || v_text);
		v_text := pg_temp.crt_save(pg_temp.crt_member(v_dana), 'mine', v_parse);
		perform pg_temp.base_assert(v_text = 'saved' and (pg_temp.crt_row(v_id)).status = 'paused' and pg_temp.crt_version(v_id) = v_before,
			'5: brought back as it was, it is paused on its login: ' || v_text || to_jsonb(pg_temp.crt_row(v_id))::text);
		raise exception 'crt-undo';
	exception when raise_exception then if sqlerrm <> 'crt-undo' then raise; end if;
	end;

	perform pg_temp.c4_end_job((v_company ->> 'runId')::uuid, 'failed');
	perform pg_temp.clp_pick(pg_temp.clp_bob(), 'claude-opus-5-5');
	v_claude := pg_temp.cis_post(v_owner, pg_temp.clp_bob(), 'On Claude');
	v_text := pg_temp.crt_save(pg_temp.c4_actor(v_claude), 'mine', pg_temp.crt_file(v_id) || '{"status":"active","effort":"high"}');
	perform pg_temp.base_assert(v_text = 'saved' and pg_temp.crt_login(v_id) = pg_temp.cwf_one() and (pg_temp.crt_row(v_id)).status = 'active',
		'5: a run on the owner''s Claude login changes it: ' || v_text);
	perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
	v_gpt_routine := pg_temp.crt_new(pg_temp.crt_member(v_owner), 'theirs');
	v_before := pg_temp.crt_version(v_gpt_routine);
	v_text := pg_temp.crt_save(pg_temp.c4_actor(v_claude), 'theirs', pg_temp.crt_file(v_gpt_routine) || '{"title":"Other"}');
	perform pg_temp.base_assert(v_text like 'this routine is not paid by the Claude login this conversation runs on%' and pg_temp.crt_login(v_gpt_routine) is null
		and pg_temp.crt_version(v_gpt_routine) = v_before, '5: but not what ChatGPT pays for: ' || v_text);
	v_text := pg_temp.crt_save(pg_temp.crt_member(v_dana), 'theirs', pg_temp.crt_file(v_gpt_routine) || '{"title":"Other"}');
	perform pg_temp.base_assert(v_text like 'this routine runs on another member''s AI login; choose your Claude login for it%'
		and pg_temp.crt_version(v_gpt_routine) = v_before, '2: a member with only Claude is told to pick it: ' || v_text);
	v_text := pg_temp.crt_commit(pg_temp.c4_actor(v_claude), replace(v_move::text, 'mine.md', 'theirs.md')::jsonb);
	perform pg_temp.base_assert(v_text like 'this routine is not paid by the Claude login%', '5: nor moves it: ' || v_text);
	v_text := pg_temp.crt_save(pg_temp.c4_actor(v_claude), 'theirs', pg_temp.crt_file(v_gpt_routine) || '{"status":"paused"}');
	perform pg_temp.base_assert(v_text = 'saved' and (pg_temp.crt_row(v_gpt_routine)).status = 'paused' and pg_temp.crt_login(v_gpt_routine) is null,
		'5: which it may pause: ' || v_text);
end $$;
rollback to savepoint crt_first;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_id uuid; v_listener uuid; v_text text; v jsonb;
	v_gpt uuid := public.qorpera_sponsor_binding_connection(pg_temp.cwf_gpt()); v_binding uuid; v_chosen uuid; v_kind text; v_trigger jsonb;
	c_off constant text := 'Claude can''t pay for routines here right now; choose another login for it in the agent''s Routines, or pause it';
begin
	perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
	v_id := pg_temp.crt_new(pg_temp.crt_member(v_owner), 'picked');
	perform pg_temp.base_assert(pg_temp.crt_pick(v_owner, v_id, true, v_gpt) like '42501%' and pg_temp.crt_pick(v_owner, v_id, false) like '42501%',
		'7: one login at a time');
	v_text := pg_temp.crt_pick(v_owner, v_id, true);
	perform pg_temp.base_assert(v_text = 'ok' and pg_temp.crt_login(v_id) = pg_temp.cwf_one(), '7: picked onto Claude: ' || v_text);
	v := pg_temp.cis_member(v_owner, format('select public.qorpera_set_routine_login(p_routine_id => %L, p_claude => true)', v_id));
	perform pg_temp.base_assert(v #>> '{claude,state}' = 'ok', '7: the pick needs only the routine and the word: ' || v::text);
	v := pg_temp.crt_read(v_owner, v_id);
	perform pg_temp.base_assert((v ->> 'canPay')::boolean and v -> 'waitsFor' = 'null'::jsonb and v ->> 'changeReason' = 'pick' and v -> 'claude'
		= (v -> 'claude') || '{"own":true,"state":"ok","resetsAt":null,"email":"owner@example.test"}'::jsonb, '21: and read as such: ' || v::text);
	v := pg_temp.crt_read(v_dana, v_id);
	perform pg_temp.base_assert(not (v #>> '{claude,own}')::boolean and v #> '{claude,ownerName}' is not null and not v -> 'claude' ? 'email'
		and v::text not like '%owner@example.test%', '21: with no address for others: ' || v::text);
	v_text := pg_temp.crt_new(pg_temp.crt_member(v_owner), 'on-chatgpt')::text;
	perform pg_temp.base_assert(public.qorpera_agent_routine_view(pg_temp.crt_row(v_id), v_owner) -> 'claude' = '{"own":true,"state":"ok"}'::jsonb
		and public.qorpera_agent_routine_view(pg_temp.crt_row(v_id), v_dana) -> 'claude' = '{"own":false,"state":"ok"}'::jsonb
		and public.qorpera_agent_routine_view(pg_temp.crt_row(v_id)) -> 'claude' = '{"own":false,"state":"ok"}'::jsonb
		and not public.qorpera_agent_routine_view(pg_temp.crt_row(v_text::uuid), v_owner) ? 'claude'
		and not pg_temp.crt_read(v_owner, v_text::uuid) ? 'claude', '21: an agent''s list says whose and how, and nothing for another login');
	v := pg_temp.cis_member(v_owner, format('select public.qorpera_list_cloud_routines(%L)', pg_temp.cwf_environment()));
	perform pg_temp.base_assert((select item -> 'claude' ->> 'email' = 'owner@example.test' from jsonb_array_elements(v) as item
			where item ->> 'routine_id' = v_id::text)
		and not (select item ? 'claude' from jsonb_array_elements(v) as item where item ->> 'routine_id' = v_text), '21: so does the member''s');
	perform pg_temp.base_assert(pg_temp.crt_pick(v_dana, v_id, false, public.qorpera_sponsor_binding_connection(
		(pg_temp.crt_version(v_id)).sponsor_binding_id)) like '42501%', '7: nobody picks another''s login');
	perform pg_temp.base_assert(pg_temp.crt_pick(v_owner, v_id, false, public.qorpera_sponsor_binding_connection(
		(pg_temp.crt_version(v_id)).sponsor_binding_id)) like '22023%', '7: and Claude is picked by name only');
	begin
		v_text := pg_temp.crt_pick(v_dana, v_id, true);
		perform pg_temp.base_assert(v_text = 'ok' and pg_temp.crt_owner(v_id) = v_dana and (pg_temp.crt_version(v_id)).created_by_user_id = v_dana
			and exists (select 1 from public.qorpera_member_notifications where user_id = v_owner and kind = 'routine_payer_changed'
				and subject ->> 'routineId' = v_id::text), '7: a teammate picks their own, and the owner is told: ' || v_text);
		raise exception 'crt-undo';
	exception when raise_exception then if sqlerrm <> 'crt-undo' then raise; end if;
	end;
	begin
		v_text := pg_temp.crt_pick(v_owner, v_id, false, v_gpt);
		perform pg_temp.base_assert(v_text = 'ok' and pg_temp.crt_login(v_id) is null, '7: and the owner takes it off Claude: ' || v_text);
		raise exception 'crt-undo';
	exception when raise_exception then if sqlerrm <> 'crt-undo' then raise; end if;
	end;
	begin
		perform pg_temp.clp_pick(pg_temp.clp_bob(), 'claude-opus-5-5');
		v := pg_temp.cis_post(v_owner, pg_temp.clp_bob(), 'Until the limit');
		perform public.qorpera_record_provider_usage_signal(v, 'usage_limit', clock_timestamp() + interval '5 hours');
		perform pg_temp.cwf_end(v);
		v := pg_temp.crt_read(v_owner, v_id);
		perform pg_temp.base_assert(v #>> '{claude,state}' = 'used_up' and v ->> 'waitsFor' = 'usage_limit' and v #>> '{claude,resetsAt}' is not null
			and pg_temp.crt_payer(v_owner) ->> 'state' = 'used_up' and not (pg_temp.crt_payer(v_owner) ->> 'available')::boolean,
			'21: at the limit it waits: ' || v::text);
		v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'picked', pg_temp.crt_file(v_id) || '{"title":"Later"}');
		perform pg_temp.base_assert(v_text = 'saved' and (pg_temp.crt_row(v_id)).status = 'active' and pg_temp.crt_login(v_id) = pg_temp.cwf_one(),
			'2: and may still be changed: ' || v_text);
		perform pg_temp.base_assert(pg_temp.crt_pick(v_owner, v_id, true) = '22023 This login has reached its usage limit', '7: but not picked');
		v_chosen := extensions.gen_random_uuid();
		perform pg_temp.base_assert(pg_temp.crt_choose(v_owner, v_chosen, true) = 'ok', '3: a choice at the limit is taken');
		v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'at-the-limit', pg_temp.crt_parse(v_chosen, 'At the limit'));
		perform pg_temp.base_assert(v_text = 'saved' and pg_temp.crt_login(v_chosen) = pg_temp.cwf_one()
			and (pg_temp.crt_row(v_chosen)).status = 'active', '3: and so is the first save, which waits: ' || v_text);
		raise exception 'crt-undo';
	exception when raise_exception then if sqlerrm <> 'crt-undo' then raise; end if;
	end;
	begin
		perform pg_temp.cis_refuse(pg_temp.cwf_one());
		v := pg_temp.crt_read(v_owner, v_id);
		perform pg_temp.base_assert(v #>> '{claude,state}' = 'sign_in' and v ->> 'waitsFor' = 'sign_in' and not (v ->> 'canPay')::boolean
			and pg_temp.crt_payer(v_owner) ->> 'state' = 'sign_in' and pg_temp.crt_pick(v_owner, v_id, true) = 'QRC04',
			'21: without a sign-in too: ' || v::text);
		v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'picked', pg_temp.crt_file(v_id) || '{"title":"Later"}');
		perform pg_temp.base_assert(v_text = 'saved' and (pg_temp.crt_row(v_id)).status = 'active' and pg_temp.crt_login(v_id) = pg_temp.cwf_one(),
			'2: it is kept, and waits: ' || v_text);
		perform pg_temp.crt_conversation(v_owner, 'claude-opus-5-5');
		v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'fresh', pg_temp.crt_parse(extensions.gen_random_uuid(), 'Fresh'));
		perform pg_temp.base_assert(v_text like 'this routine would run on your Claude login, which needs a new sign-in%', '3: a new one is refused: '
			|| v_text);
		raise exception 'crt-undo';
	exception when raise_exception then if sqlerrm <> 'crt-undo' then raise; end if;
	end;
	perform pg_temp.base_assert(pg_temp.crt_commit(pg_temp.crt_member(v_owner), '{"op":"mkdir","path":"docs"}') = 'saved', '6: a folder');
	v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'picked', pg_temp.crt_file(v_id) || pg_temp.crt_file_change());
	perform pg_temp.base_assert(v_text like 'a Claude login pays only for work its member starts%', '6: it does not become a listener: ' || v_text);
	v_listener := pg_temp.crt_new(pg_temp.crt_member(v_owner), 'listener', pg_temp.crt_file_change());
	perform pg_temp.base_assert(pg_temp.crt_pick(v_owner, v_listener, true) = '42501 A Claude login cannot pay for a listener',
		'6: nor is a listener picked onto Claude');
	for v_kind in select unnest(array['event', 'code-change', 'app-unhealthy', 'data-change']) loop
		set local session_replication_role = replica;
		update public.qorpera_cloud_routine_versions set triggers = jsonb_build_array(jsonb_build_object('id', 'file', 'kind', v_kind))
		where routine_id = v_listener;
		set local session_replication_role = origin;
		perform pg_temp.base_assert(pg_temp.crt_pick(v_owner, v_listener, true) = '42501 A Claude login cannot pay for a listener', '6: nor ' || v_kind);
	end loop;

	v_binding := (pg_temp.crt_version(v_id)).sponsor_binding_id;
	v_text := pg_temp.clp_state(format('insert into public.qorpera_cloud_routine_versions select (jsonb_populate_record(
		null::public.qorpera_cloud_routine_versions, to_jsonb(pinned) || %L)).* from public.qorpera_cloud_routine_versions as pinned
		where routine_id = %L and pinned.version = %s', jsonb_build_object('version', 99, 'client_version_id', extensions.gen_random_uuid(),
			'sponsor_binding_id', pg_temp.cwf_gpt()), v_id, (pg_temp.crt_row(v_id)).current_version));
	perform pg_temp.base_assert(v_text = '42501', '9: no path moves it to ChatGPT: ' || v_text || coalesce(current_setting('qorpera.routine_login_pick', true), '-'));
	foreach v_trigger in array array[jsonb_build_object('created_by_user_id', v_dana), jsonb_build_object('triggers',
		'[{"id":"file","kind":"file-change"}]'::jsonb)] loop
		perform pg_temp.base_assert(pg_temp.clp_state(format('insert into public.qorpera_cloud_routine_versions select (jsonb_populate_record(
			null::public.qorpera_cloud_routine_versions, to_jsonb(pinned) || %L)).* from public.qorpera_cloud_routine_versions as pinned
			where routine_id = %L and pinned.version = %s', v_trigger || jsonb_build_object('version', 99, 'client_version_id', extensions.gen_random_uuid()),
				v_id, (pg_temp.crt_row(v_id)).current_version)) = '42501', '9: nor pins it for another member or a listener');
	end loop;

	perform pg_temp.cis_member(v_owner, format('select to_jsonb(public.qorpera_sign_out_claude_login(%L))', pg_temp.cwf_two()));
	perform pg_temp.cis_member(v_owner, format('select to_jsonb(public.qorpera_sign_out_claude_login(%L))', pg_temp.cwf_one()));
	v := pg_temp.crt_read(v_owner, v_id);
	perform pg_temp.base_assert(not (v ->> 'canPay')::boolean and v ->> 'waitsFor' = 'login' and v #>> '{claude,state}' = 'ended',
		'2: signed out: ' || v::text);
	v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'picked', pg_temp.crt_file(v_id) || '{"title":"No login"}');
	perform pg_temp.base_assert(v_text = 'your Claude login cannot pay for this routine right now; sign in to Claude in Settings, then save again'
		and (pg_temp.crt_version(v_id)).sponsor_binding_id = v_binding, '5: an edit is refused, not moved: ' || v_text);
	perform pg_temp.base_assert(pg_temp.crt_pick(v_owner, v_id, true) = 'QRC04', '7: a pick says so too');
	v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'picked', pg_temp.crt_file(v_id) || '{"status":"paused"}');
	perform pg_temp.base_assert(v_text = 'saved', '5: a pause is always open: ' || v_text);
	perform pg_temp.cis_sign_in(v_owner, 'new@example.test');
	v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'picked', pg_temp.crt_file(v_id) || '{"status":"active"}');
	perform pg_temp.base_assert(v_text like 'your Claude login cannot pay for this routine right now%', '3: a new login is linked first: ' || v_text);
	perform pg_temp.base_assert((pg_temp.crt_payer(v_owner) ->> 'available')::boolean, '3: which the app does');
	v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'picked', pg_temp.crt_file(v_id) || '{"status":"active"}');
	perform pg_temp.base_assert(v_text = 'saved' and (pg_temp.crt_row(v_id)).status = 'active' and pg_temp.crt_owner(v_id) = v_owner
		and (pg_temp.crt_version(v_id)).sponsor_binding_id <> v_binding, '2: then a resume takes the login in use: ' || v_text);

	v_chosen := extensions.gen_random_uuid();
	perform pg_temp.base_assert(pg_temp.crt_choose(v_owner, v_chosen, true) = 'ok', '18: chosen before the switch goes off');
	perform pg_temp.cis_flags(false);
	v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'chosen-off', pg_temp.crt_parse(v_chosen, 'Chosen'));
	perform pg_temp.base_assert(v_text = 'saved' and pg_temp.crt_login(v_chosen) is null, '18: a choice does not outlive the switch: ' || v_text);
	v := pg_temp.crt_read(v_owner, v_id);
	perform pg_temp.base_assert(v #>> '{claude,state}' = 'off' and v ->> 'waitsFor' = 'login', '18: switched off');
	v_binding := (pg_temp.crt_version(v_id)).sponsor_binding_id;
	v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'picked', pg_temp.crt_file(v_id) || '{"title":"Off"}');
	perform pg_temp.base_assert(v_text = c_off and (pg_temp.crt_version(v_id)).sponsor_binding_id = v_binding,
		'18: it stays where it is: ' || v_text);
	v_text := pg_temp.crt_commit(pg_temp.crt_member(v_owner), jsonb_build_object('op', 'move', 'from', pg_temp.crt_path('picked'),
		'to', pg_temp.crt_path('picked', 'alice')));
	perform pg_temp.base_assert(v_text = c_off, '18: nor is it moved: ' || v_text);
	perform pg_temp.crt_conversation(v_owner, 'claude-opus-5-5');
	perform pg_temp.base_assert(pg_temp.crt_payer(v_owner) is null or pg_temp.crt_payer(v_owner) = 'null'::jsonb, '18: Claude is not offered');
	perform pg_temp.base_assert(pg_temp.crt_login(pg_temp.crt_new(pg_temp.crt_member(v_owner), 'off')) is null,
		'18: a stored Claude default does not stop a save on ChatGPT');
	perform pg_temp.base_assert(pg_temp.crt_choose(v_owner, extensions.gen_random_uuid(), true) = 'QRC04', '18: nor is it chosen');
	perform pg_temp.base_assert(pg_temp.crt_pick(v_owner, v_id, true) = 'QRC04', '18: nor picked');
	perform pg_temp.base_assert(pg_temp.crt_commit(pg_temp.crt_member(v_owner), jsonb_build_object('op', 'delete', 'path',
		pg_temp.crt_path('picked'))) = 'saved', '18: removed');
	perform pg_temp.base_assert(pg_temp.crt_pick(v_owner, v_id, true) = '42501 Routine is unavailable',
		'18: the pick enters the company and holds the routine before it links a login');
end $$;
rollback to savepoint crt_first;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_talk jsonb; v_gpt jsonb; v_run uuid; v_text text;
	v_id constant uuid := '14640000-0000-4000-8000-0000000000a1'; v_units jsonb; v_review uuid; v jsonb; v_request public.qorpera_session_turn_requests; v_routine uuid;
begin
	perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
	v_talk := pg_temp.cis_post(v_dana, pg_temp.cwf_alice(), 'Hire someone');
	v_gpt := pg_temp.crt_post_gpt(v_owner, pg_temp.cwf_carol(), 'On ChatGPT');
	v_run := (v_talk ->> 'runId')::uuid;
	v_units := pg_temp.base_hire('erik', v_id, 'Erik');
	v_units := jsonb_build_array(jsonb_set(v_units, '{contents,0,file}', pg_temp.c4_stage(v_talk, pg_temp.base_agent_text(v_id, 'Erik'))));
	v_review := (public.qorpera_record_action_review(v_talk, jsonb_build_object('callId', 'hire-erik', 'tool', 'hire_agent',
		'effect', 'delegation', 'argumentSha256', repeat('a', 64), 'action', jsonb_build_object('title', 'Hire', 'target', 'erik',
		'details', '{}'::jsonb), 'decision', 'allow', 'ruleIds', '[]'::jsonb, 'builtIn', 'none', 'reason', 'Fixture verdict.',
		'proposedRule', null, 'reviewerModel', 'gpt-6-luna')) ->> 'reviewId')::uuid;
	v_review := (public.qorpera_folder_record_review(v_talk, jsonb_build_object('actionReviewId', v_review, 'tool', 'hire_agent',
		'argumentSha256', repeat('a', 64), 'units', v_units)) ->> 'reviewId')::uuid;
	v := public.qorpera_folder_commit(pg_temp.cwf_environment(), pg_temp.c4_actor(v_talk), 'hire-erik', v_units, v_review);
	perform pg_temp.base_assert(v #>> '{units,0,outcome}' = 'saved', '19: the hire: ' || v::text);
	perform pg_temp.base_assert(public.qorpera_claude_worker_member_problem(pg_temp.clp_company(), v_run) is null, '18: a conversation''s worker');

	perform pg_temp.crt_payer(v_dana);
	v_routine := pg_temp.crt_new(pg_temp.crt_member(v_dana), 'source');
	set local session_replication_role = replica;
	update public.qorpera_wake_occurrences set wake_kind = 'routine', source_kind = 'schedule', causal_root_id = id, routine_id = v_routine,
		routine_version = 1
	where run_id in (v_run, (v_gpt ->> 'runId')::uuid);
	set local session_replication_role = origin;
	perform pg_temp.base_assert(public.qorpera_claude_worker_member_problem(pg_temp.clp_company(), v_run) is null,
		'18: a routine''s run on Claude may send work to Claude Code');
	v_text := public.qorpera_claude_worker_member_problem(pg_temp.clp_company(), (v_gpt ->> 'runId')::uuid);
	perform pg_temp.base_assert(v_text like 'Claude Code works on a member''s word%', '18: one on ChatGPT still may not: ' || coalesce(v_text, 'open'));
	begin
		set local session_replication_role = replica;
		update public.qorpera_wake_occurrences set source_kind = 'company-file' where run_id = v_run;
		set local session_replication_role = origin;
		perform pg_temp.base_assert(public.qorpera_claude_worker_member_problem(pg_temp.clp_company(), v_run) is not null, '18: nor a listener''s');
		raise exception 'crt-undo';
	exception when raise_exception then if sqlerrm <> 'crt-undo' then raise; end if;
	end;
	perform pg_temp.base_follow_ups();
	select request.* into v_request from public.qorpera_session_turn_requests as request
	join public.qorpera_agent_first_runs as first on first.session_id = request.session_id where first.staff_agent_id = v_id;
	perform pg_temp.base_assert(v_request.sponsor_binding_id = (pg_temp.cwf_run(v_talk)).sponsor_binding_id,
		'19: whom it hires starts on the same login: ' || coalesce(to_jsonb(v_request)::text, 'no request'));
end $$;
rollback to savepoint crt_first;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_id uuid; v_text text; v_sql text; v_routine uuid;
	v_todo text; v_follow jsonb; v_row public.qorpera_cloud_routines;
begin
	perform pg_temp.crt_conversation(v_owner, 'claude-opus-5-5');
	perform pg_temp.crt_payer(v_owner);
	v_id := pg_temp.crt_new(pg_temp.crt_member(v_owner), 'legacy');
	set local session_replication_role = replica;
	update public.qorpera_cloud_routines set folder_path = null, folder_environment_id = null, folder_path_version = null,
		folder_commit_id = null, origin = 'member', owner_staff_agent_id = null, routine_key = null where id = v_id;
	set local session_replication_role = origin;
	v_sql := 'select public.qorpera_upsert_cloud_routine(%L, %L, extensions.gen_random_uuid(), %L, ''Old'', ''Do it'',
		''[{"id":"a","kind":"schedule","schedule":{"kind":"interval","everyMinutes":60}}]'', ''medium'', %L, 1, null, ''agent_turn'', ''agent_turn'', true, ''automatic'', null, ''{}'')';
	v_text := pg_temp.cis_member_error(v_owner, format(v_sql, pg_temp.cwf_environment(), v_id, pg_temp.clp_bob(),
		(pg_temp.crt_version(v_id)).sponsor_binding_id));
	perform pg_temp.base_assert(v_text like '42501 cloud routine execution authority%', '9: the older way in takes no Claude login: ' || v_text);
	perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_create_surface_automation(%L, ''Wide'', ''Check it'')', pg_temp.clp_company()));
	set local session_replication_role = replica;
	update public.qorpera_cloud_routines set client_routine_id = (select id from public.qorpera_surface_automations where title = 'Wide')
	where id = v_id;
	set local session_replication_role = origin;
	v_text := pg_temp.cis_member_error(v_owner, format(v_sql, pg_temp.cwf_environment(), (pg_temp.crt_row(v_id)).client_routine_id,
		pg_temp.clp_bob(), pg_temp.cwf_gpt()));
	perform pg_temp.base_assert(v_text like '42501 cloud routine execution authority%', '9: nor an automation''s hidden routine: ' || v_text);
	perform pg_temp.base_assert(pg_temp.clp_state(format('insert into public.qorpera_cloud_routine_versions select (jsonb_populate_record(
		null::public.qorpera_cloud_routine_versions, to_jsonb(pinned) || %L)).* from public.qorpera_cloud_routine_versions as pinned
		where routine_id = %L', jsonb_build_object('version', 99, 'client_version_id', extensions.gen_random_uuid()), v_id)) = '42501',
		'9: which is on Claude only when the automation is');
end $$;
rollback to savepoint crt_first;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_talk jsonb; v_id uuid; v jsonb; v_saver uuid;
	v_todo uuid; v_commit uuid; v_row public.qorpera_cloud_routines;
begin
	v_talk := pg_temp.cis_post(v_dana, pg_temp.cwf_carol(), 'Look again later');
	v_id := extensions.gen_random_uuid();
	perform pg_temp.base_assert(pg_temp.crt_commit(pg_temp.c4_actor(v_talk), pg_temp.crt_unit(pg_temp.crt_path('later', 'carol'),
		pg_temp.crt_parse(v_id, 'Later', jsonb_build_object('timezone', 'UTC', 'trigger', jsonb_build_object('when', 'once', 'at',
			to_char((clock_timestamp() + interval '2 days') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))))) = 'saved'
		and pg_temp.crt_owner(v_id) = v_dana, '6: a dynamic routine on Claude');
	perform pg_temp.cwf_end(v_talk);
	v := public.qorpera_folder_restore_dynamic_routine_run(v_id, 1);
	set local session_replication_role = replica;
	update public.qorpera_cloud_routines set created_at = clock_timestamp() - interval '1 day' where id = v_id;
	set local session_replication_role = origin;
	v_row := pg_temp.crt_row(v_id);
	foreach v_saver in array array[v_owner, v_dana] loop
		v_todo := extensions.gen_random_uuid();
		v_commit := extensions.gen_random_uuid();
		set local session_replication_role = replica;
		insert into public.qorpera_folder_commits(id, environment_id, operation_key, actor_kind, actor_id, requester_kind, requester_id, units)
		values (v_commit, pg_temp.cwf_environment(), 'crt-todo-' || v_commit, 'member', v_saver, 'member', v_saver, '[]');
		insert into public.qorpera_runtime_agent_todos(id, profile_id, environment_id, staff_agent_id, todo_key, title, state,
			folder_environment_id, folder_path, folder_path_version, folder_commit_id, created_at, updated_at)
		values (v_todo, pg_temp.clp_company(), pg_temp.cwf_environment(), pg_temp.cwf_carol(), 'todo-' || v_saver, 'Open', 'open',
			pg_temp.cwf_environment(), 'QorperaOS/agents/carol/todos/todo-' || v_saver || '.md', extensions.gen_random_uuid(), v_commit,
			clock_timestamp() - interval '3 hours', clock_timestamp() - interval '3 hours');
		set local session_replication_role = origin;
		v := public.qorpera_routine_follow_up(v_row, (pg_temp.crt_version(v_id)).triggers -> 0);
		perform pg_temp.base_assert((v is not null) = (v_saver = v_dana), '6: only its owner''s own work brings a run on Claude forward: '
			|| coalesce(v::text, 'no'));
	end loop;
	perform pg_temp.base_assert(jsonb_array_length(v -> 'todos') = 1, '6: and only that is named: ' || v::text);
end $$;
rollback to savepoint crt_first;

create function pg_temp.crt_uncredited() returns trigger language plpgsql as $$
begin
	new.sponsor_binding_id := null;
	new.sponsor_version := null;
	return new;
end $$;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_who uuid; v_talk jsonb; v_id uuid; v_text text;
	v_theirs uuid;
begin
	perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
	v_theirs := pg_temp.crt_new(pg_temp.crt_member(v_owner), 'machine-theirs');
	perform pg_temp.clp_pick(pg_temp.clp_bob(), 'claude-opus-5-5');
	create trigger crt_uncredited before insert on public.qorpera_folder_commits for each row execute function pg_temp.crt_uncredited();
	foreach v_who in array array[v_owner, v_dana] loop
		v_talk := pg_temp.cis_post(v_who, case v_who when v_owner then pg_temp.clp_bob() else pg_temp.cwf_alice() end, 'Write a routine on a machine');
		v_id := extensions.gen_random_uuid();
		v_text := pg_temp.crt_save(pg_temp.c4_actor(v_talk), 'machine-' || v_who, pg_temp.crt_parse(v_id, 'By machine'));
		perform pg_temp.base_assert(v_text = 'saved' and exists (select 1 from public.qorpera_folder_commits where sponsor_binding_id is null
				and run_id = (v_talk ->> 'runId')::uuid)
			and (pg_temp.crt_version(v_id)).sponsor_binding_id = (pg_temp.cwf_run(v_talk)).sponsor_binding_id
			and (pg_temp.crt_row(v_id)).status = 'active', '22: a run on Claude that saves through a machine someone else started pays itself: '
			|| v_text || coalesce(to_jsonb(pg_temp.crt_version(v_id))::text, ''));
		if v_who = v_owner then
			v_text := pg_temp.crt_save(pg_temp.c4_actor(v_talk), 'machine-theirs', pg_temp.crt_file(v_theirs) || '{"title":"Other"}');
			perform pg_temp.base_assert(v_text like 'this routine is not paid by the Claude login%', '22: and changes no other payer''s: ' || v_text);
		end if;
	end loop;
end $$;
rollback to savepoint crt_first;

create function pg_temp.crt_once(p_id uuid, p_ahead interval, p_extra jsonb default '{}') returns jsonb language sql as $$
	select pg_temp.crt_parse(p_id, 'Next', jsonb_build_object('timezone', 'UTC', 'trigger', jsonb_build_object('when', 'once', 'at',
		to_char((clock_timestamp() + p_ahead) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))) || p_extra)
$$;
create function pg_temp.crt_working(p_id uuid) returns jsonb language plpgsql as $$
declare v jsonb := public.qorpera_folder_restore_dynamic_routine_run(p_id, (pg_temp.crt_row(p_id)).current_version);
begin
	perform pg_temp.base_assert(v ->> 'status' = 'inserted', '23: its run is queued: ' || v::text);
	set local session_replication_role = replica;
	update public.qorpera_wake_occurrences set not_before = clock_timestamp() - interval '1 minute' where routine_id = p_id and status = 'queued';
	set local session_replication_role = origin;
	return pg_temp.cwf_go((select wake from public.qorpera_wake_occurrences as wake where wake.routine_id = p_id and wake.status = 'queued'));
end $$;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_id uuid; v_run jsonb; v_text text; v_kind text;
	v_picked public.qorpera_cloud_routine_versions; v_now public.qorpera_cloud_routine_versions; v_notices jsonb;
begin
	perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
	begin
		v_id := extensions.gen_random_uuid();
		v_run := pg_temp.cis_post(v_dana, pg_temp.cwf_carol(), 'Keep an eye on it');
		perform pg_temp.base_assert(pg_temp.crt_save(pg_temp.c4_actor(v_run), 'next', pg_temp.crt_once(v_id, interval '2 hours')) = 'saved',
			'23: a dynamic routine on Claude');
		perform pg_temp.cwf_end(v_run);
		v_run := pg_temp.crt_working(v_id);
		perform pg_temp.cis_flags(false);
		v_text := pg_temp.crt_save(pg_temp.c4_actor(v_run), 'next', pg_temp.crt_once(v_id, interval '3 hours'));
		select jsonb_agg(subject) into v_notices from public.qorpera_member_notifications where user_id = v_dana
			and kind = 'routine_needs_model_account' and dedupe_key = 'routine:' || v_id;
		perform pg_temp.base_assert(v_text = 'saved' and (pg_temp.crt_row(v_id)).pause_reason = 'needs_model_account'
			and pg_temp.crt_owner(v_id) = v_dana and jsonb_array_length(v_notices) = 1 and v_notices #>> '{0,claude}' = 'off'
			and v_notices #>> '{0,title}' = 'Next' and v_notices #>> '{0,routineId}' = v_id::text,
			'23: its run decides after the switch went off, and the owner is told that it paused: ' || v_text || coalesce(v_notices::text, ' none'));
		raise exception 'crt-undo';
	exception when raise_exception then if sqlerrm <> 'crt-undo' then raise; end if;
	end;
	foreach v_kind in array array['off Claude', 'onto Claude', 'to a teammate'] loop
		begin
			v_id := extensions.gen_random_uuid();
			if v_kind <> 'onto Claude' then perform pg_temp.clp_pick(pg_temp.clp_bob(), 'claude-opus-5-5'); end if;
			v_run := pg_temp.cis_post(v_owner, pg_temp.clp_bob(), 'Keep an eye on it');
			perform pg_temp.base_assert(pg_temp.crt_save(pg_temp.c4_actor(v_run), 'next', pg_temp.crt_once(v_id, interval '2 hours')) = 'saved'
				and (pg_temp.crt_login(v_id) is null) = (v_kind = 'onto Claude'), '24: a dynamic routine, ' || v_kind);
			perform pg_temp.cwf_end(v_run);
			v_run := pg_temp.crt_working(v_id);
			v_text := case v_kind when 'off Claude' then pg_temp.crt_pick(v_owner, v_id, false,
					public.qorpera_sponsor_binding_connection(pg_temp.cwf_gpt()))
				when 'onto Claude' then pg_temp.crt_pick(v_owner, v_id, true) else pg_temp.crt_pick(v_dana, v_id, true) end;
			perform pg_temp.base_assert(v_text = 'ok', '24: picked ' || v_kind || ' while its run works: ' || v_text);
			v_picked := pg_temp.crt_version(v_id);
			v_text := pg_temp.crt_save(pg_temp.c4_actor(v_run), 'next', pg_temp.crt_file(v_id)
				|| jsonb_build_object('trigger', pg_temp.crt_once(v_id, interval '3 hours') -> 'trigger', 'title', 'Something else'));
			perform pg_temp.base_assert(v_text like 'a member chose another login for this routine while this run worked%'
				and pg_temp.crt_version(v_id) = v_picked, '24: the run changes nothing else: ' || v_text);
			v_text := pg_temp.crt_save(pg_temp.c4_actor(v_run), 'next', pg_temp.crt_file(v_id)
				|| jsonb_build_object('trigger', pg_temp.crt_once(v_id, interval '3 hours') -> 'trigger'));
			v_now := pg_temp.crt_version(v_id);
			perform pg_temp.base_assert(v_text = 'saved' and v_now.version = v_picked.version + 1
				and v_now.sponsor_binding_id = v_picked.sponsor_binding_id and v_now.created_by_user_id = v_picked.created_by_user_id
				and v_now.triggers <> v_picked.triggers and (pg_temp.crt_row(v_id)).status = 'active',
				'24: it sets the next time, on the login picked, ' || v_kind || ': ' || v_text || to_jsonb(v_now)::text);
			raise exception 'crt-undo';
		exception when raise_exception then if sqlerrm <> 'crt-undo' then raise; end if;
		end;
	end loop;
end $$;
rollback to savepoint crt_first;

create function pg_temp.crt_once(p_id uuid, p_ahead interval) returns jsonb language sql as $$
	select pg_temp.crt_parse(p_id, 'Next', jsonb_build_object('timezone', 'UTC', 'trigger', jsonb_build_object('when', 'once', 'at',
		to_char((clock_timestamp() + p_ahead) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))))
$$;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_wide uuid; v_id uuid; v_text text; v_claude boolean;
	v_run jsonb; v_actor jsonb; v jsonb; v_row public.qorpera_execution_runs; v_binding uuid;
begin
	perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
	perform pg_temp.crt_payer(v_dana);
	v_run := pg_temp.cis_post(v_dana, pg_temp.cwf_alice(), 'Write it');
	v_wide := (pg_temp.cis_member(v_owner, format('select public.qorpera_create_surface_automation(%L, ''Wide'', ''Check it'')',
		pg_temp.clp_company())) ->> 'id')::uuid;
	perform pg_temp.base_assert((select claude_binding_id is null from public.qorpera_surface_automations where id = v_wide), '25: on ChatGPT');
	foreach v_claude in array array[false, true] loop
		if v_claude then
			perform pg_temp.cis_member(v_owner, format('select public.qorpera_set_automation_login(%L, true)', v_wide));
		end if;
		foreach v_actor in array array[pg_temp.crt_member(v_owner), pg_temp.crt_member(v_dana), pg_temp.c4_actor(v_run)] loop
			foreach v in array array[pg_temp.crt_parse(v_wide, 'Taken'), pg_temp.crt_once(v_wide, interval '9 days')] loop
				continue when v #>> '{trigger,when}' = 'once' and v_actor ->> 'kind' = 'member';
				v_text := pg_temp.crt_save(v_actor, 'taken', v);
				perform pg_temp.base_assert(v_text = 'this id belongs to another routine; give this routine a new id',
					'25: no file takes an automation''s id: ' || v_text);
			end loop;
		end loop;
	end loop;
	perform pg_temp.cwf_end(v_run);

	v_binding := (select claude_binding_id from public.qorpera_surface_automations where id = v_wide);
	perform pg_temp.crt_conversation(v_owner, 'claude-opus-5-5');
	v_id := extensions.gen_random_uuid();
	perform pg_temp.clp_pick(pg_temp.clp_bob(), 'claude-opus-5-5');
	v_run := pg_temp.cis_post(v_owner, pg_temp.clp_bob(), 'Keep an eye on it');
	perform pg_temp.base_assert(pg_temp.crt_save(pg_temp.c4_actor(v_run), 'next', pg_temp.crt_once(v_id, interval '2 hours')) = 'saved', '25: a routine');
	perform pg_temp.cwf_end(v_run);
	v := public.qorpera_folder_restore_dynamic_routine_run(v_id, 1);
	set local session_replication_role = replica;
	update public.qorpera_wake_occurrences set not_before = clock_timestamp() - interval '1 minute' where routine_id = v_id and status = 'queued';
	set local session_replication_role = origin;
	v_run := pg_temp.cwf_go((select wake from public.qorpera_wake_occurrences as wake where wake.routine_id = v_id and wake.status = 'queued'));
	v_row := pg_temp.cwf_run(v_run);
	perform pg_temp.base_assert(public.qorpera_claude_run_admitted(v_row, public.qorpera_sponsor_binding_connection(v_row.sponsor_binding_id))
		and v_binding = (pg_temp.crt_version(v_id)).sponsor_binding_id, '25: its run is admitted');
	set local session_replication_role = replica;
	update public.qorpera_cloud_routines set client_routine_id = v_wide where id = v_id;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(not public.qorpera_claude_run_admitted(v_row, public.qorpera_sponsor_binding_connection(v_row.sponsor_binding_id)),
		'25: but not once the file stands in an automation''s place');
	perform pg_temp.base_assert(pg_temp.clp_state(format('insert into public.qorpera_cloud_routine_versions select (jsonb_populate_record(
		null::public.qorpera_cloud_routine_versions, to_jsonb(pinned) || %L)).* from public.qorpera_cloud_routine_versions as pinned
		where routine_id = %L', jsonb_build_object('version', 99, 'client_version_id', extensions.gen_random_uuid()), v_id)) = '42501',
		'25: nor is one written there, on the very login the automation stores');
end $$;
rollback to savepoint crt_first;

create function pg_temp.crt_worked(p_machine uuid, p_placement uuid, p_user uuid) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	insert into public.qorpera_company_machine_commands(id, machine_id, run_id, staff_agent_id, placement_id, command_head, notify, started_at,
		sent_at, requested_by_user_id, ended_at, state, exit_code)
	values (extensions.gen_random_uuid(), p_machine, extensions.gen_random_uuid(), pg_temp.clp_bob(), p_placement, 'npm test', false,
		clock_timestamp(), clock_timestamp(), p_user, clock_timestamp(), 'succeeded', 0);
	set local session_replication_role = origin;
end $$;
do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_id uuid := extensions.gen_random_uuid();
	v_machine uuid := extensions.gen_random_uuid(); v_now uuid := extensions.gen_random_uuid(); v_run jsonb; v_actor jsonb; v_text text;
	v_change jsonb := '{"instructions":"Something else."}';
begin
	perform pg_temp.crt_conversation(v_owner, 'claude-opus-5-5');
	perform pg_temp.clp_pick(pg_temp.clp_bob(), 'claude-opus-5-5');
	v_run := pg_temp.cis_post(v_owner, pg_temp.clp_bob(), 'Keep an eye on it');
	perform pg_temp.base_assert(pg_temp.crt_save(pg_temp.c4_actor(v_run), 'mine', pg_temp.crt_parse(v_id, 'Mine')) = 'saved'
		and pg_temp.crt_owner(v_id) = v_owner, '26: a routine on Claude');
	v_actor := pg_temp.crt_view(v_owner, (v_run ->> 'runId')::uuid) || jsonb_build_object('machineId', v_machine, 'placementId', v_now);
	perform pg_temp.crt_worked(v_machine, v_now, v_owner);
	perform pg_temp.crt_worked(v_machine, extensions.gen_random_uuid(), v_dana);
	v_text := pg_temp.crt_rule(v_actor, 'mine', pg_temp.crt_file(v_id) || v_change);
	perform pg_temp.base_assert(v_text = 'ok', '26: alone on the disk its owner''s run changes it: ' || v_text);
	perform pg_temp.crt_worked(v_machine, v_now, v_dana);
	v_text := pg_temp.crt_rule(v_actor, 'mine', pg_temp.crt_file(v_id) || v_change);
	perform pg_temp.base_assert(v_text like 'others have worked on this machine,%', '26: but not after another member worked there: ' || v_text);
	v_text := pg_temp.crt_rule(v_actor, 'mine', pg_temp.crt_file(v_id) || '{"status":"paused"}');
	perform pg_temp.base_assert(v_text = 'ok', '26: where it may still be paused: ' || v_text);
end $$;
rollback;
