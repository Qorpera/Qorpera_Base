-- @fixture 1210_code_change_record.test.sql until "-- The checks start here"

update public.qorpera_coding_executors set nas_machine_id_sha256 = repeat('5', 64) where owner = 'exec-1170';
update public.qorpera_event_intake_settings set public_url = 'https://api.qorpera.test', enabled = true;

create function pg_temp.gh_status() returns jsonb language plpgsql as $$
declare v_res jsonb;
begin
	perform pg_temp.base_claims('authenticated', '92400000-0000-4000-8000-000000000001'::uuid);
	set local role authenticated;
	v_res := public.qorpera_github_autosync_status('92400000-0000-4000-8000-000000000010');
	reset role;
	return v_res;
end $$;

create function pg_temp.gh_turn(p_on boolean, p_user uuid default '92400000-0000-4000-8000-000000000001')
returns jsonb language plpgsql as $$
declare v_res jsonb;
begin
	perform pg_temp.base_claims('authenticated', p_user);
	set local role authenticated;
	if p_on then
		v_res := public.qorpera_github_autosync_turn_on('92400000-0000-4000-8000-000000000010');
	else
		v_res := public.qorpera_github_autosync_turn_off('92400000-0000-4000-8000-000000000010');
	end if;
	reset role;
	return v_res;
end $$;

create function pg_temp.gh_sync() returns public.qorpera_github_autosyncs language sql as $$
	select * from public.qorpera_github_autosyncs
	where environment_id = '92400000-0000-4000-8000-000000000020' and owner = 'company' and name = 'shop'
$$;

create function pg_temp.gh_claim() returns jsonb language plpgsql as $$
declare v_res jsonb;
begin
	set local session authorization qorpera_secret_broker;
	v_res := public.qorpera_claim_github_autosync_jobs('93800000-0000-4000-8000-000000000041', repeat('d', 64), 4);
	reset session authorization;
	return v_res;
end $$;

create function pg_temp.gh_open(p_job jsonb) returns jsonb language plpgsql as $$
declare
	v_res jsonb;
	v_envelope constant bytea := decode(repeat('cd', 48), 'hex');
	v_secret uuid := extensions.gen_random_uuid();
	v_sha text := encode(extensions.digest(v_envelope, 'sha256'), 'hex');
begin
	set local session authorization qorpera_secret_broker;
	v_res := public.qorpera_github_autosync_open_hook('93800000-0000-4000-8000-000000000041', repeat('d', 64),
		(p_job ->> 'syncId')::uuid, (p_job ->> 'claim')::uuid, v_secret, 'company-kek-1', v_envelope, v_sha);
	reset session authorization;
	return v_res;
end $$;

create function pg_temp.gh_finish(p_job jsonb, p_outcome text, p_hook bigint default null, p_refusal text default null)
returns jsonb language plpgsql as $$
declare v_res jsonb;
begin
	set local session authorization qorpera_secret_broker;
	v_res := public.qorpera_finish_github_autosync_job('93800000-0000-4000-8000-000000000041', repeat('d', 64),
		(p_job ->> 'syncId')::uuid, (p_job ->> 'claim')::uuid, p_outcome, p_hook, p_refusal);
	reset session authorization;
	return v_res;
end $$;

create function pg_temp.gh_deliver(p_hook uuid, p_event text, p_body jsonb) returns uuid language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid();
begin
	insert into public.qorpera_event_deliveries(id, hook_id, profile_id, status, event_type, content_type, body, body_bytes,
		body_sha256)
	values (v_id, p_hook, '92400000-0000-4000-8000-000000000010', 'received', p_event, 'application/json',
		convert_to(p_body::text, 'utf8'), 100, repeat('e', 64));
	update public.qorpera_event_deliveries
	set status = 'verified', verified_at = clock_timestamp(), delivery_key = 'sig:' || v_id::text
	where id = v_id;
	return v_id;
end $$;

create function pg_temp.gh_pulls() returns integer language sql as $$
	select count(*)::integer from public.qorpera_code_requests
	where environment_id = '92400000-0000-4000-8000-000000000020' and owner = 'company' and name = 'shop'
		and kind = 'github_sync' and input ->> 'op' = 'pull'
$$;

do $$
declare
	v_profile constant uuid := '92400000-0000-4000-8000-000000000010';
	v_env constant uuid := '92400000-0000-4000-8000-000000000020';
	v_owner constant uuid := '92400000-0000-4000-8000-000000000001';
	v_viewer constant uuid := '94100000-0000-4000-8000-000000000003';
	v_broker constant uuid := '93800000-0000-4000-8000-000000000041';
	v_secret constant uuid := '94100000-0000-4000-8000-000000000050';
	v_envelope constant bytea := decode(repeat('ab', 64), 'hex');
	v_res jsonb;
	v_claim jsonb;
	v_job jsonb;
	v_opened jsonb;
	v_sync public.qorpera_github_autosyncs%rowtype;
	v_before public.qorpera_github_autosyncs%rowtype;
	v_hook uuid;
	v_req_id uuid;
	v_token uuid;
	v_code_claim jsonb;
	v_auth jsonb;
	v_main text;
	v_errcode text;
begin
	perform pg_temp.base_assert(
		has_function_privilege('authenticated', 'public.qorpera_github_autosync_status(uuid)', 'EXECUTE')
		and has_function_privilege('authenticated', 'public.qorpera_github_autosync_turn_on(uuid,text)', 'EXECUTE')
		and has_function_privilege('authenticated', 'public.qorpera_github_autosync_turn_off(uuid,text)', 'EXECUTE')
		and not has_function_privilege('anon', 'public.qorpera_github_autosync_turn_on(uuid,text)', 'EXECUTE')
		and not has_function_privilege('service_role', 'public.qorpera_github_autosync_turn_on(uuid,text)', 'EXECUTE')
		and has_function_privilege('qorpera_secret_broker', 'public.qorpera_claim_github_autosync_jobs(uuid,text,integer)', 'EXECUTE')
		and has_function_privilege('qorpera_secret_broker',
			'public.qorpera_github_autosync_open_hook(uuid,text,uuid,uuid,uuid,text,bytea,text)', 'EXECUTE')
		and has_function_privilege('qorpera_secret_broker',
			'public.qorpera_finish_github_autosync_job(uuid,text,uuid,uuid,text,bigint,text)', 'EXECUTE')
		and has_function_privilege('qorpera_secret_broker', 'public.qorpera_broker_principal_github_autosync_due(uuid,text)', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_claim_github_autosync_jobs(uuid,text,integer)', 'EXECUTE')
		and not has_function_privilege('service_role', 'public.qorpera_claim_github_autosync_jobs(uuid,text,integer)', 'EXECUTE')
		and not has_function_privilege('qorpera_secret_broker', 'public.qorpera_github_autosync_turn_on(uuid,text)', 'EXECUTE')
		and not has_function_privilege('service_role', 'public.qorpera_github_autosync_queue_pull(uuid,text)', 'EXECUTE')
		and not has_function_privilege('authenticated', 'public.qorpera_github_autosync_queue_pull(uuid,text)', 'EXECUTE')
		and not has_function_privilege('qorpera_secret_broker', 'public.qorpera_github_autosync_queue_pull(uuid,text)', 'EXECUTE'),
		'members call status and turn on/off, the broker its four calls, nobody the rest'
	);
	perform pg_temp.base_assert(
		(select relrowsecurity from pg_class where oid = 'public.qorpera_github_autosyncs'::regclass)
		and not has_table_privilege('authenticated', 'public.qorpera_github_autosyncs', 'SELECT')
		and not has_table_privilege('service_role', 'public.qorpera_github_autosyncs', 'SELECT')
		and not has_table_privilege('qorpera_secret_broker', 'public.qorpera_github_autosyncs', 'SELECT'),
		'no role reads the table'
	);
	perform pg_temp.base_assert(
		public.qorpera_interaction_request_valid('{"schema":"qorpera.interaction/v1","surface":"github_autosync","title":"Sync","payload":{}}')
		and public.qorpera_interaction_request_valid('{"schema":"qorpera.interaction/v1","surface":"github_autosync","title":"Sync","payload":{"note":"Every push lands here"}}')
		and not public.qorpera_interaction_request_valid('{"schema":"qorpera.interaction/v1","surface":"github_autosync","title":"Sync","payload":{"url":"x"}}')
		and not public.qorpera_interaction_request_valid('{"schema":"qorpera.interaction/v1","surface":"github_autosync","title":"Sync","payload":{"note":""}}'),
		'the card carries nothing but an optional note'
	);

	insert into auth.users(id, email) values (v_viewer, 'viewer-1441@example.test') on conflict (id) do nothing;
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
	values (v_profile, v_viewer, 'viewer-1441@example.test', 'Viewer 1441', 'viewer')
	on conflict (profile_id, user_id) do update set role = excluded.role;

	v_res := pg_temp.gh_status();
	perform pg_temp.base_assert(v_res -> 'repos' = '[]'::jsonb and (v_res ->> 'canManage')::boolean,
		'no repository brought in from GitHub, nothing to sync: ' || v_res::text);

	update public.qorpera_code_repositories
	set imported_from = jsonb_build_object('kind', 'github', 'repository', 'Acme/Shop', 'branch', 'main')
	where environment_id = v_env and owner = 'company' and name = 'shop';

	begin
		perform pg_temp.gh_turn(true, v_viewer);
		perform pg_temp.base_assert(false, 'a viewer must not turn auto-sync on');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate;
		perform pg_temp.base_assert(v_errcode = '42501', 'a viewer is refused 42501, got ' || v_errcode);
	end;
	reset role;
	perform pg_temp.base_claims('authenticated', v_viewer);
	set local role authenticated;
	v_res := public.qorpera_github_autosync_status(v_profile);
	reset role;
	perform pg_temp.base_assert(not (v_res ->> 'canManage')::boolean and jsonb_array_length(v_res -> 'repos') = 1,
		'a viewer reads the status and may not manage it: ' || v_res::text);

	v_res := pg_temp.gh_turn(true);
	perform pg_temp.base_assert(
		not (v_res ->> 'connected')::boolean and v_res #>> '{repos,0,state}' = 'none' and (pg_temp.gh_sync()).id is null,
		'without a GitHub connection Turn on changes nothing and says so: ' || v_res::text
	);

	insert into public.qorpera_cloud_secret_broker_authorities(id, profile_id, service_origin, key_id, capability_sha256)
	values (v_broker, v_profile, 'https://secrets.qorpera.test', 'company-kek-1', repeat('d', 64));
	insert into public.qorpera_cloud_secrets(id, profile_id, environment_id, broker_authority_id, owner_kind,
		owner_user_id, connector_id, secret_name, purpose, current_version, created_by_user_id)
	values (v_secret, v_profile, v_env, v_broker, 'company', null, 'github', 'primary', 'Company GitHub', 1, v_owner);
	insert into public.qorpera_cloud_secret_versions(secret_id, version, broker_authority_id, key_id, encrypted_envelope,
		envelope_sha256, created_by_user_id)
	values (v_secret, 1, v_broker, 'company-kek-1', v_envelope, encode(extensions.digest(v_envelope, 'sha256'), 'hex'),
		v_owner);

	v_res := pg_temp.gh_turn(true);
	v_before := pg_temp.gh_sync();
	perform pg_temp.base_assert(
		(v_res ->> 'connected')::boolean and v_res #>> '{repos,0,state}' = 'installing'
		and v_res #>> '{repos,0,github}' = 'Acme/Shop' and v_before.branch = 'main' and v_before.turned_on_by = v_owner
		and v_res::text !~ 'event-intake',
		'Turn on marks the repository installing, without any address: ' || v_res::text
	);
	perform pg_temp.gh_turn(true);
	perform pg_temp.base_assert(
		(select count(*) from public.qorpera_github_autosyncs where profile_id = v_profile) = 1
		and (pg_temp.gh_sync()).updated_at = v_before.updated_at,
		'pressed twice, Turn on does nothing new'
	);

	begin
		perform public.qorpera_claim_github_autosync_jobs(v_broker, repeat('d', 64), 4);
		perform pg_temp.base_assert(false, 'only the broker claims');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate;
		perform pg_temp.base_assert(v_errcode = '42501', 'a claim outside the broker is 42501, got ' || v_errcode);
	end;
	begin
		set local session authorization qorpera_secret_broker;
		perform public.qorpera_claim_github_autosync_jobs(v_broker, repeat('e', 64), 4);
		perform pg_temp.base_assert(false, 'a wrong capability claims nothing');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate;
		perform pg_temp.base_assert(v_errcode = '42501', 'a wrong capability is 42501, got ' || v_errcode);
	end;
	reset session authorization;

	v_claim := pg_temp.gh_claim();
	v_job := v_claim -> 'jobs' -> 0;
	perform pg_temp.base_assert(
		jsonb_array_length(v_claim -> 'jobs') = 1 and v_job ->> 'action' = 'install' and v_job -> 'hook' = 'null'::jsonb
		and v_job ->> 'githubRepo' = 'Acme/Shop' and v_job #>> '{credential,secretId}' = v_secret::text
		and v_job #>> '{credential,envelopeSha256}' = encode(extensions.digest(v_envelope, 'sha256'), 'hex')
		and v_job ->> 'keyId' = 'company-kek-1',
		'the broker claims the install with the company credential and no hook yet: ' || v_claim::text
	);
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.gh_claim() -> 'jobs') = 0, 'a held job is not claimed twice');
	perform pg_temp.base_assert(
		exists (select 1 from public.qorpera_cloud_secret_audit_events
			where secret_id = v_secret and event_type = 'github_hook_credential_used'),
		'handing the GitHub credential out is audited'
	);

	v_opened := pg_temp.gh_open(v_job);
	v_hook := (v_opened ->> 'hookId')::uuid;
	perform pg_temp.base_assert(
		v_opened ->> 'url' like 'https://api.qorpera.test/functions/v1/event-intake/%'
		and (select proof = 'github' and status = 'active' from public.qorpera_event_hooks where id = v_hook)
		and (public.qorpera_event_hook_secret((select hook from public.qorpera_event_hooks as hook where hook.id = v_hook))).id is not null
		and (pg_temp.gh_sync()).hook_id = v_hook,
		'the broker opens a signed GitHub hook with its sealed secret: ' || v_opened::text
	);
	begin
		perform pg_temp.gh_open(v_job);
		perform pg_temp.base_assert(false, 'a second hook is refused');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate;
		perform pg_temp.base_assert(v_errcode = '55000', 'a second hook is 55000, got ' || v_errcode);
	end;
	reset session authorization;

	v_res := pg_temp.gh_finish(v_job, 'installed', 9001);
	v_sync := pg_temp.gh_sync();
	perform pg_temp.base_assert(v_res ->> 'outcome' = 'installed' and v_sync.state = 'installing'
		and v_sync.github_hook_id = 9001 and v_sync.job_claim is null and v_sync.job_not_before > clock_timestamp()
		and jsonb_array_length(pg_temp.gh_claim() -> 'jobs') = 0,
		'installed on GitHub, it waits for the signed hello and is not claimed again meanwhile: ' || v_res::text);
	perform pg_temp.base_assert(pg_temp.gh_finish(v_job, 'installed', 9001) ->> 'outcome' = 'stale',
		'a finished job answers stale');
	update public.qorpera_event_intake_settings set enabled = false;
	update public.qorpera_github_autosyncs set job_not_before = null where id = v_sync.id;
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.gh_claim() -> 'jobs') = 0
		and (pg_temp.gh_sync()).job_not_before > clock_timestamp(), 'no install while the intake is off');
	update public.qorpera_event_intake_settings set enabled = true;
	update public.qorpera_github_autosyncs set job_not_before = null where id = v_sync.id;
	v_job := pg_temp.gh_claim() -> 'jobs' -> 0;
	perform pg_temp.base_assert(v_job #>> '{hook,hookId}' = v_hook::text and (v_job ->> 'githubHookId')::bigint = 9001,
		'unanswered, GitHub is asked again later with the same hook: ' || coalesce(v_job::text, 'none'));
	perform pg_temp.gh_finish(v_job, 'installed', 9001);
	perform pg_temp.base_assert((pg_temp.gh_sync()).pings_unanswered = 2 and (pg_temp.gh_sync()).job_attempts = 0
		and (pg_temp.gh_sync()).job_not_before > clock_timestamp() + interval '90 seconds',
		'each unanswered hello counts and waits longer');
	begin
		update public.qorpera_github_autosyncs set job_attempts = 8, pings_unanswered = 0, job_not_before = null
		where id = v_sync.id;
		perform pg_temp.gh_finish(pg_temp.gh_claim() -> 'jobs' -> 0, 'installed', 9001);
		v_sync := pg_temp.gh_sync();
		perform pg_temp.base_assert(v_sync.state = 'installing' and v_sync.pings_unanswered = 1 and v_sync.hook_id = v_hook,
			'tries GitHub did not answer before do not count against its hello');
		raise exception 'probe' using errcode = 'QA001';
	exception when sqlstate 'QA001' then
		null;
	end;
	begin
		update public.qorpera_github_autosyncs set pings_unanswered = 5, job_not_before = null where id = v_sync.id;
		v_claim := pg_temp.gh_claim();
		v_sync := pg_temp.gh_sync();
		perform pg_temp.base_assert(jsonb_array_length(v_claim -> 'jobs') = 0 and (v_claim ->> 'settled')::integer = 1
			and v_sync.state = 'refused' and v_sync.refusal = 'github_unreachable'
			and v_sync.hook_id is null and v_sync.github_hook_id = 9001,
			'five unanswered hellos end as github_unreachable without another call, its hook kept for the next Turn on');
		raise exception 'probe' using errcode = 'QA001';
	exception when sqlstate 'QA001' then
		null;
	end;
	reset session authorization;

	perform pg_temp.gh_deliver(v_hook, 'ping', jsonb_build_object('zen', 'Keep it simple.', 'hook_id', 9001,
		'repository', jsonb_build_object('full_name', 'Acme/Shop', 'default_branch', 'main')));
	v_sync := pg_temp.gh_sync();
	v_res := pg_temp.gh_status();
	perform pg_temp.base_assert(v_sync.state = 'on' and v_sync.answered_at is not null
		and v_res #>> '{repos,0,state}' = 'on' and v_res #>> '{repos,0,answeredAt}' is not null,
		'GitHub''s signed ping turns it on: ' || v_res::text);

	perform pg_temp.gh_deliver(v_hook, 'push', jsonb_build_object('ref', 'refs/heads/feat/x', 'after', repeat('7', 40),
		'repository', jsonb_build_object('full_name', 'Acme/Shop', 'default_branch', 'main')));
	perform pg_temp.base_assert(pg_temp.gh_pulls() = 0 and (pg_temp.gh_sync()).last_push_at is null,
		'a push to another branch does nothing');

	perform pg_temp.gh_deliver(v_hook, 'push', jsonb_build_object('ref', 'refs/heads/main', 'after', repeat('8', 40),
		'repository', jsonb_build_object('full_name', 'Acme/Shop', 'default_branch', 'main')));
	v_sync := pg_temp.gh_sync();
	select id into v_req_id from public.qorpera_code_requests
	where environment_id = v_env and owner = 'company' and name = 'shop' and kind = 'github_sync';
	perform pg_temp.base_assert(
		pg_temp.gh_pulls() = 1 and v_sync.last_pull_request_id = v_req_id and v_sync.last_pull_state = 'queued'
		and v_sync.last_push_sha = repeat('8', 40)
		and (select by_kind = 'member' and by_user_id = v_owner and by_agent_id is null and run_id is null
			and input = jsonb_build_object('op', 'pull', 'githubRepo', 'Acme/Shop', 'remoteBranch', 'main')
			from public.qorpera_code_requests where id = v_req_id),
		'a push to the followed branch queues exactly one pull, by the member, with no agent'
	);

	perform pg_temp.gh_deliver(v_hook, 'push', jsonb_build_object('ref', 'refs/heads/main', 'after', repeat('9', 40),
		'repository', jsonb_build_object('full_name', 'Acme/Shop', 'default_branch', 'main')));
	perform pg_temp.base_assert(pg_temp.gh_pulls() = 1 and (pg_temp.gh_sync()).pull_wanted_at is not null,
		'a push while a pull is queued is kept, not queued twice');

	perform pg_temp.base_claims('service_role');
	set local role service_role;
	v_code_claim := public.qorpera_code_requests_claim('exec-1170', repeat('5', 64), 5, array['github_sync']);
	reset role;
	v_token := (v_code_claim -> 'requests' -> 0 ->> 'token')::uuid;
	perform pg_temp.base_assert(v_code_claim -> 'requests' -> 0 ->> 'requestId' = v_req_id::text,
		'the coding worker claims the pull: ' || v_code_claim::text);
	set local session authorization qorpera_secret_broker;
	v_auth := public.qorpera_authorize_coding_repository_credential(v_broker, repeat('d', 64), v_req_id, v_token,
		'exec-1170', jsonb_build_object('host', 'github.com', 'owner', 'acme', 'name', 'shop', 'baseBranch', 'main'));
	reset session authorization;
	perform pg_temp.base_assert((v_auth ->> 'workerId')::uuid = v_req_id and v_auth ->> 'connectorId' = 'github',
		'the broker hands the worker the GitHub credential for the member''s pull: ' || v_auth::text);

	select main_sha into v_main from public.qorpera_code_repositories
	where environment_id = v_env and owner = 'company' and name = 'shop';
	perform pg_temp.base_claims('service_role');
	set local role service_role;
	perform public.qorpera_code_request_finish('exec-1170', repeat('5', 64), v_req_id, v_token,
		jsonb_build_object('schema', 'qorpera.code-request-outcome/v1', 'state', 'done', 'result', 'pulled',
			'githubRepo', 'Acme/Shop', 'remoteBranch', 'main', 'mainBefore', coalesce(v_main, repeat('1', 40)), 'mainAfter', repeat('8', 40),
			'remoteSha', repeat('8', 40), 'mode', 'fast-forward', 'commitsPulled', 3));
	reset role;
	v_sync := pg_temp.gh_sync();
	perform pg_temp.base_assert(
		pg_temp.gh_pulls() = 2 and v_sync.pull_wanted_at is null and v_sync.last_pull_state = 'queued'
		and v_sync.last_pull_request_id <> v_req_id
		and (select state = 'done' from public.qorpera_code_requests where id = v_req_id),
		'when the pull ends, the push kept meanwhile is pulled'
	);
	perform pg_temp.base_assert(
		exists (select 1 from public.qorpera_code_changes where environment_id = v_env and owner = 'company'
			and name = 'shop' and kind = 'pull' and main_after = repeat('8', 40)),
		'the pull is a change of the repository'
	);
	v_req_id := v_sync.last_pull_request_id;
	perform pg_temp.base_claims('service_role');
	set local role service_role;
	v_code_claim := public.qorpera_code_requests_claim('exec-1170', repeat('5', 64), 5, array['github_sync']);
	v_token := (v_code_claim -> 'requests' -> 0 ->> 'token')::uuid;
	perform public.qorpera_code_request_finish('exec-1170', repeat('5', 64), v_req_id, v_token,
		jsonb_build_object('schema', 'qorpera.code-request-outcome/v1', 'state', 'done', 'result', 'pulled',
			'githubRepo', 'Acme/Shop', 'remoteBranch', 'main', 'mainBefore', repeat('8', 40), 'mainAfter', repeat('9', 40),
			'remoteSha', repeat('9', 40), 'mode', 'fast-forward', 'commitsPulled', 1));
	reset role;
	v_res := pg_temp.gh_status();
	perform pg_temp.base_assert(pg_temp.gh_pulls() = 2 and v_res #>> '{repos,0,lastPull,state}' = 'pulled'
		and (v_res #>> '{repos,0,lastPull,commits}')::integer = 1 and v_res #>> '{repos,0,lastPushAt}' is not null,
		'the card reads the last pull: ' || v_res::text);

	v_res := pg_temp.gh_turn(false);
	v_sync := pg_temp.gh_sync();
	perform pg_temp.base_assert(v_sync.state = 'removing' and v_sync.hook_id is null
		and (select status = 'removed' from public.qorpera_event_hooks where id = v_hook)
		and (select status = 'revoked' from public.qorpera_cloud_secrets where secret_name = public.qorpera_event_hook_secret_name(v_hook)),
		'Turn off removes the event hook at once and queues the removal on GitHub');
	perform pg_temp.gh_deliver(v_hook, 'push', jsonb_build_object('ref', 'refs/heads/main', 'after', repeat('a', 40),
		'repository', jsonb_build_object('full_name', 'Acme/Shop', 'default_branch', 'main')));
	perform pg_temp.base_assert(pg_temp.gh_pulls() = 2, 'nothing pulls once it is turned off');
	v_before := pg_temp.gh_sync();
	perform pg_temp.gh_turn(false);
	perform pg_temp.base_assert((pg_temp.gh_sync()).updated_at = v_before.updated_at, 'pressed twice, Turn off does nothing new');

	v_job := pg_temp.gh_claim() -> 'jobs' -> 0;
	perform pg_temp.base_assert(v_job ->> 'action' = 'remove' and (v_job ->> 'githubHookId')::bigint = 9001,
		'the broker claims the removal of GitHub''s hook: ' || coalesce(v_job::text, 'none'));
	perform pg_temp.gh_finish(v_job, 'removed');
	v_sync := pg_temp.gh_sync();
	perform pg_temp.base_assert(v_sync.state = 'off' and v_sync.github_hook_id is null, 'removed on GitHub, it is off');

	perform pg_temp.gh_turn(true);
	v_job := pg_temp.gh_claim() -> 'jobs' -> 0;
	v_hook := (pg_temp.gh_open(v_job) ->> 'hookId')::uuid;
	perform pg_temp.gh_finish(v_job, 'refused', null, 'org_restricted');
	v_sync := pg_temp.gh_sync();
	v_res := pg_temp.gh_status();
	perform pg_temp.base_assert(v_sync.state = 'refused' and v_sync.refusal = 'org_restricted' and v_sync.hook_id is null
		and (select status = 'removed' from public.qorpera_event_hooks where id = v_hook)
		and v_res #>> '{repos,0,refusal}' = 'org_restricted',
		'GitHub''s no is kept with its reason and the event hook goes: ' || v_res::text);

	perform pg_temp.gh_turn(true);
	v_job := pg_temp.gh_claim() -> 'jobs' -> 0;
	perform pg_temp.gh_finish(v_job, 'retry');
	v_sync := pg_temp.gh_sync();
	perform pg_temp.base_assert(v_sync.state = 'installing' and v_sync.job_not_before > clock_timestamp()
		and jsonb_array_length(pg_temp.gh_claim() -> 'jobs') = 0,
		'GitHub out of reach: tried again later, not refused');

	update public.qorpera_github_autosyncs set job_not_before = null where id = v_sync.id;
	update public.qorpera_cloud_secrets set status = 'revoked', revoked_at = clock_timestamp() where id = v_secret;
	v_claim := pg_temp.gh_claim();
	v_sync := pg_temp.gh_sync();
	perform pg_temp.base_assert((v_claim ->> 'settled')::integer = 1 and jsonb_array_length(v_claim -> 'jobs') = 0
		and v_sync.state = 'refused' and v_sync.refusal = 'needs_github',
		'with the GitHub connection gone, the install asks for GitHub again: ' || v_claim::text);
	v_res := pg_temp.gh_turn(true);
	perform pg_temp.base_assert(not (v_res ->> 'connected')::boolean and v_res #>> '{repos,0,refusal}' = 'needs_github',
		'Turn on without a connection leaves it asking for GitHub: ' || v_res::text);

	begin
		perform pg_temp.gh_finish(jsonb_build_object('syncId', v_sync.id, 'claim', v_sync.id), 'refused', null,
			'something_else');
		perform pg_temp.base_assert(false, 'an unknown refusal is invalid');
	exception when others then
		get stacked diagnostics v_errcode = returned_sqlstate;
		perform pg_temp.base_assert(v_errcode = '22023', 'an unknown refusal is 22023, got ' || v_errcode);
	end;
	reset session authorization;
end $$;
