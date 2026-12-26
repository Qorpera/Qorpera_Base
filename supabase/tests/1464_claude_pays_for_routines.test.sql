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
		perform pg_temp.base_assert(v_text = 'saved' and (pg_temp.crt_login(v_id) is not null) = v_case.claude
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
	v_text := pg_temp.crt_commit(pg_temp.c4_actor(v_claude), replace(v_move::text, 'mine.md', 'theirs.md')::jsonb);
	perform pg_temp.base_assert(v_text like 'this routine is not paid by the Claude login%', '5: nor moves it: ' || v_text);
	v_text := pg_temp.crt_save(pg_temp.c4_actor(v_claude), 'theirs', pg_temp.crt_file(v_gpt_routine) || '{"status":"paused"}');
	perform pg_temp.base_assert(v_text = 'saved' and (pg_temp.crt_row(v_gpt_routine)).status = 'paused' and pg_temp.crt_login(v_gpt_routine) is null,
		'5: which it may pause: ' || v_text);
end $$;
rollback to savepoint crt_first;

do $$
declare v_dana constant uuid := pg_temp.cis_dana(); v_owner uuid := pg_temp.clp_owner(); v_id uuid; v_listener uuid; v_text text; v jsonb;
	v_gpt uuid := public.qorpera_sponsor_binding_connection(pg_temp.cwf_gpt()); v_binding uuid; v_kind text; v_trigger jsonb;
begin
	perform pg_temp.crt_conversation(v_owner, 'gpt-6.2-sol');
	v_id := pg_temp.crt_new(pg_temp.crt_member(v_owner), 'picked');
	perform pg_temp.base_assert(pg_temp.crt_pick(v_owner, v_id, true, v_gpt) like '42501%' and pg_temp.crt_pick(v_owner, v_id, false) like '42501%',
		'7: one login at a time');
	v_text := pg_temp.crt_pick(v_owner, v_id, true);
	perform pg_temp.base_assert(v_text = 'ok' and pg_temp.crt_login(v_id) = pg_temp.cwf_one(), '7: picked onto Claude: ' || v_text);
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

	perform pg_temp.cis_flags(false);
	v := pg_temp.crt_read(v_owner, v_id);
	perform pg_temp.base_assert(v #>> '{claude,state}' = 'off' and v ->> 'waitsFor' = 'login', '18: switched off');
	v_binding := (pg_temp.crt_version(v_id)).sponsor_binding_id;
	v_text := pg_temp.crt_save(pg_temp.crt_member(v_owner), 'picked', pg_temp.crt_file(v_id) || '{"title":"Off"}');
	perform pg_temp.base_assert(v_text like 'your Claude login cannot pay%' and (pg_temp.crt_version(v_id)).sponsor_binding_id = v_binding,
		'18: it stays where it is: ' || v_text);
	perform pg_temp.crt_conversation(v_owner, 'claude-opus-5-5');
	perform pg_temp.base_assert(pg_temp.crt_payer(v_owner) is null or pg_temp.crt_payer(v_owner) = 'null'::jsonb, '18: Claude is not offered');
	perform pg_temp.base_assert(pg_temp.crt_login(pg_temp.crt_new(pg_temp.crt_member(v_owner), 'off')) is null,
		'18: a stored Claude default does not stop a save on ChatGPT');
	perform pg_temp.base_assert(pg_temp.crt_choose(v_owner, extensions.gen_random_uuid(), true) = 'QRC04', '18: nor is it chosen');
end $$;
rollback to savepoint crt_first;
rollback;
