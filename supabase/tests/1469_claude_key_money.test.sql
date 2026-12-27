-- @fixture 1468_claude_own_key.test.sql until "savepoint key_first;"

create function pg_temp.kmo_broker(p_sql text) returns jsonb language sql as $$ select pg_temp.cis_broker(p_sql) $$;
create function pg_temp.kmo_binding(p_run jsonb) returns jsonb language sql as $$
	select jsonb_object_agg(item.key, item.value) from jsonb_each(p_run) as item
	where item.key in ('assignmentId', 'computeIdentityId', 'credentialCapsuleId', 'jobId', 'leaseId', 'runId', 'runnerId')
$$;
create function pg_temp.kmo_open(p_run jsonb, p_known bigint default null) returns jsonb language sql as $$
	select pg_temp.kmo_broker(format('select public.qorpera_open_claude_login_for_run(''12680000-0000-4000-8000-000000000040'',
		repeat(''c'', 64), %L::jsonb, %L::bigint)', pg_temp.kmo_binding(p_run), p_known))
$$;
create function pg_temp.kmo_used(p_model text, p_extra jsonb) returns jsonb language sql as $$
	select jsonb_build_array('{"input":0,"cacheRead":0,"write5m":0,"write1h":0,"output":0,"searches":0,"longInput":0,"longCacheRead":0,
		"longWrite5m":0,"longWrite1h":0,"longOutput":0}'::jsonb || jsonb_build_object('model', p_model) || p_extra)
$$;
create function pg_temp.kmo_body(p_login uuid, p_process uuid, p_models jsonb default '[]', p_extra jsonb default '{}') returns jsonb
language sql as $$
	select jsonb_build_object('schema', 'qorpera.claude-key-use-report/v1', 'claudeLoginId', p_login, 'processId', p_process, 'part', 'turn',
		'costMicrousd', null, 'models', p_models, 'problem', null, 'worked', jsonb_array_length(p_models) > 0) || p_extra
$$;
create function pg_temp.kmo_report(p_run jsonb, p_login uuid, p_process uuid, p_models jsonb default '[]', p_extra jsonb default '{}')
returns jsonb language plpgsql as $$
declare v jsonb := pg_temp.cis_service(format('select public.qorpera_report_claude_key_use(%L, %L)', p_run,
	pg_temp.kmo_body(p_login, p_process, p_models, p_extra)));
begin
	perform pg_temp.base_assert((select array_agg(key order by key) from jsonb_object_keys(v) as key)
		= array['holdUntil', 'reason', 'remainingMicrousd', 'schema', 'stop'] and v ->> 'schema' = 'qorpera.claude-key-use/v1'
		and (v ->> 'stop')::boolean = (v ->> 'reason' is not null), 'the answer has its shape: ' || v::text);
	return v;
end $$;
create function pg_temp.kmo_refused(p_run jsonb, p_body jsonb) returns text language sql as $$
	select left(pg_temp.cis_service_error(format('select public.qorpera_report_claude_key_use(%L, %L)', pg_temp.kmo_binding(p_run), p_body)), 5)
$$;
create function pg_temp.kmo_trouble(p_run jsonb, p_login uuid, p_kind text, p_until timestamptz default null) returns jsonb language sql as $$
	select pg_temp.kmo_report(p_run, p_login, extensions.gen_random_uuid(), '[]', jsonb_build_object('problem',
		jsonb_build_object('kind', p_kind, 'until', to_char(p_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))))
$$;
create function pg_temp.kmo_spend(p_login uuid) returns bigint language sql as $$
	select public.qorpera_claude_key_month_spend(key) from public.qorpera_claude_keys as key where key.login_id = p_login
$$;
create function pg_temp.kmo_cap(p_user uuid, p_login uuid, p_cents bigint) returns jsonb language sql as $$
	select pg_temp.cis_member(p_user, format('select public.qorpera_set_claude_key_cap(%L, %L, %L)', p_login, p_cents, p_cents is null))
$$;
create function pg_temp.kmo_notice(p_login uuid, p_open boolean default true) returns jsonb language sql as $$
	select coalesce(jsonb_agg(subject order by created_at), '[]'::jsonb) from public.qorpera_member_notifications
	where kind = 'claude_key_held' and dedupe_key = 'claude-key:' || p_login and (acknowledged_at is null or not p_open)
$$;
create function pg_temp.kmo_sweep() returns void language plpgsql as $$
begin
	perform pg_temp.base_claims('service_role');
	perform public.qorpera_reconcile_runner_orchestrator('92400000-0000-4000-8000-000000000092');
end $$;
create function pg_temp.kmo_past(p_login uuid) returns void language sql as $$
	update public.qorpera_claude_keys set hold_until = clock_timestamp() - interval '1 second',
		notice_until = least(notice_until, clock_timestamp() - interval '1 second')
	where login_id = p_login and hold_until is not null
$$;
create function pg_temp.kmo_month_end() returns text language sql as $$
	select to_char(date_trunc('month', timezone('UTC', now())) + interval '1 month', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
$$;
create function pg_temp.kmo_state(p_run jsonb) returns text language sql as $$
	select public.qorpera_claude_binding_state(pg_temp.clp_company(), (pg_temp.cwf_run(p_run)).sponsor_binding_id) ->> 'state'
$$;
create function pg_temp.kmo_begin(p_binding jsonb) returns void language plpgsql as $$
begin
	perform pg_temp.base_claims('service_role');
	perform public.qorpera_begin_native_company_execution_v2(p_binding,
		(select bundle.manifest ->> 'nativeBinarySha256' from public.qorpera_active_runtime_bundle active
			join public.qorpera_runtime_bundles bundle on bundle.id = active.runtime_bundle_id),
		authority.identity ->> 'runtimeBundleSha256', authority.identity ->> 'reasoningPolicySha256',
		'{"type":"namespace","name":"qorpera","description":"Synthetic native fixture","tools":[{"type":"function","name":"read_document","description":"Read synthetic data","inputSchema":{"type":"object","additionalProperties":false,"properties":{}}}]}',
		repeat('c', 64), 10)
	from (select public.qorpera_describe_native_tool_authority(p_binding) -> 'identity' as identity) as authority;
end $$;
create function pg_temp.kmo_pause(p_run jsonb, p_until timestamptz) returns void language plpgsql as $$
declare v_job public.qorpera_runner_jobs;
begin
	p_run := p_run || (select jsonb_build_object('provider', run.model_provider, 'model', run.model_id) from pg_temp.cwf_run(p_run) as run);
	perform pg_temp.kmo_begin(p_run);
	perform public.qorpera_record_provider_usage_signal(p_run, 'usage_limit', p_until);
	perform public.qorpera_fail_runner_job((p_run ->> 'runnerId')::uuid, repeat('2', 64), (p_run ->> 'jobId')::uuid,
		repeat('3', 64), 'Native provider bridge request failed (422) [code=NATIVE_CLAUDE_ENGINE:PROVIDER_FAILED]', false);
	select * into v_job from public.qorpera_runner_jobs where id = (p_run ->> 'jobId')::uuid;
	perform pg_temp.base_assert(v_job.status = 'queued' and public.qorpera_run_usage_pause(v_job.run_id) is not null,
		'a run at its limit waits: ' || to_jsonb(v_job)::text);
end $$;
create function pg_temp.kmo_waits(p_run jsonb) returns boolean language sql as $$
	select status = 'queued' and dispatch_deferred_until > clock_timestamp() from public.qorpera_runner_jobs where id = (p_run ->> 'jobId')::uuid
$$;

do $$
declare v_role text; v_case record;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_claude_key_spend', 'select')
			and not has_table_privilege(v_role, 'public.qorpera_claude_key_opens', 'insert')
			and has_function_privilege(v_role, 'public.qorpera_report_claude_key_use(jsonb,jsonb)', 'execute') = (v_role = 'service_role')
			and has_function_privilege(v_role, 'public.qorpera_requeue_claude_key_work(jsonb)', 'execute') = (v_role = 'service_role')
			and has_function_privilege(v_role, 'public.qorpera_set_claude_key_cap(uuid,bigint,boolean)', 'execute') = (v_role = 'authenticated')
			and has_function_privilege(v_role, 'public.qorpera_retry_claude_key(uuid)', 'execute') = (v_role = 'authenticated')
			and has_function_privilege(v_role, 'public.qorpera_take_claude_key_check(uuid,text)', 'execute') = (v_role = 'qorpera_secret_broker')
			and has_function_privilege(v_role, 'public.qorpera_finish_claude_key_check(uuid,text,uuid,uuid,text)', 'execute')
				= (v_role = 'qorpera_secret_broker'), '9: who may do what: ' || v_role);
	end loop;
	for v_case in select * from (values
		('claude-opus-5-5', '{"input":1000000}', 4000000), ('claude-opus-5-6', '{"write5m":1000000}', 5000000),
		('claude-opus-5-5[1m]', '{"write1h":1000000}', 8000000), ('claude-opus-5-5-20261001', '{"output":1000000}', 20000000),
		('claude-opus-5-5', '{"cacheRead":1000000}', 200000), ('claude-fable-5-2', '{"input":1000000,"output":1000000}', 48000000),
		('claude-sonnet-5-6', '{"input":1000000,"write5m":1000000,"cacheRead":1000000}', 4600000), ('claude-sonnet-5-5', '{"output":1000000}', 10000000),
		('claude-haiku-5-5', '{"input":1000000,"output":1000000}', 600000), ('claude-haiku-5-5', '{"longInput":1000000,"longOutput":1000000}', 3000000),
		('claude-opus-5-5', '{"longInput":1000000}', 4000000), ('claude-opus-5-5', '{"searches":3}', 30000),
		('claude-opus-5-55', '{"input":1000000}', 8000000), ('something-new', '{"output":1000000,"write1h":1000000}', 56000000),
		('claude-haiku-5-5', '{"input":1}', 1)) as listed(model, used, cost) loop
		perform pg_temp.base_assert(public.qorpera_claude_key_cost(public.qorpera_claude_key_totals('{}',
			pg_temp.kmo_used(v_case.model, v_case.used::jsonb))) = v_case.cost, '9: the price of ' || v_case.model || ' ' || v_case.used);
	end loop;
end $$;

select pg_temp.key_switch(true, true) \g /dev/null
select pg_temp.cis_keep('key', pg_temp.key_save(pg_temp.key_kim(), 5000, true)::text) \g /dev/null
select pg_temp.cis_default(pg_temp.key_kim(), 'claude-opus-5-5') \g /dev/null
select pg_temp.cis_keep('one', pg_temp.cis_post(pg_temp.key_kim(), pg_temp.cwf_alice(), 'Work on my key')::text) \g /dev/null
savepoint kmo_run;

do $$
declare v_kim constant uuid := pg_temp.key_kim(); v_key uuid := pg_temp.cis('key')::uuid; v_run jsonb := pg_temp.cis('one')::jsonb;
	v_one uuid := extensions.gen_random_uuid(); v_two uuid := extensions.gen_random_uuid(); v jsonb; v_text text; v_other uuid; v_case record;
begin
	perform pg_temp.base_assert(pg_temp.kmo_refused(v_run, pg_temp.kmo_body(v_key, v_one)) = '42501', '9: nothing is booked before the key is opened');
	v := pg_temp.kmo_open(v_run);
	perform pg_temp.base_assert(v ->> 'kind' = 'api_key' and v ->> 'claudeLoginId' = v_key::text and (v ->> 'remainingMicrousd')::bigint = 50000000,
		'15: opened: ' || (v - 'encryptedEnvelopeBase64')::text);
	perform pg_temp.base_assert(pg_temp.kmo_open(v_run, 1) ->> 'state' = 'current', '15: and asked again');
	v := pg_temp.kmo_report(v_run, v_key, v_one, pg_temp.kmo_used('claude-opus-5-5', '{"input":100000,"output":10000}'));
	perform pg_temp.base_assert(v = '{"schema":"qorpera.claude-key-use/v1","stop":false,"reason":null,"holdUntil":null,"remainingMicrousd":49400000}',
		'9: priced and booked: ' || v::text);
	perform pg_temp.kmo_report(v_run, v_key, v_one, pg_temp.kmo_used('claude-opus-5-5', '{"input":100000,"output":10000}'));
	perform pg_temp.kmo_report(v_run, v_key, v_one, pg_temp.kmo_used('claude-opus-5-5', '{"input":50000,"output":1}'));
	perform pg_temp.base_assert(pg_temp.kmo_spend(v_key) = 600000, '9: twice, late or out of order counts once: ' || pg_temp.kmo_spend(v_key));
	perform pg_temp.kmo_report(v_run, v_key, v_one, pg_temp.kmo_used('claude-haiku-5-5', '{"input":1000000}'));
	perform pg_temp.base_assert(pg_temp.kmo_spend(v_key) = 700000, '9: a model it no longer names stays counted');
	perform pg_temp.kmo_report(v_run, v_key, v_two, pg_temp.kmo_used('claude-opus-5-5', '{"input":60000}'));
	perform pg_temp.base_assert(pg_temp.kmo_spend(v_key) = 940000, '9: a second process under the same lease is added');
	perform pg_temp.kmo_report(v_run, v_key, v_two, pg_temp.kmo_used('claude-opus-5-5', '{"input":60000}'), '{"costMicrousd":500000}');
	perform pg_temp.base_assert(pg_temp.kmo_spend(v_key) = 1200000, '9: the higher of the tokens and the process''s own cost');
	perform pg_temp.kmo_report(v_run, v_key, v_two, pg_temp.kmo_used('claude-opus-5-5', '{"input":60000}'), '{"costMicrousd":1}');
	perform pg_temp.kmo_report(v_run, v_key, v_two, pg_temp.kmo_used('claude-opus-5-5', '{"input":100000}'));
	perform pg_temp.base_assert(pg_temp.kmo_spend(v_key) = 1200000, '9: never both, and never down');
	perform pg_temp.kmo_report(v_run, v_key, v_two, '[]', '{"part":"review","costMicrousd":100000}');
	perform pg_temp.base_assert(pg_temp.kmo_spend(v_key) = 1300000, '9: a review is counted for itself');

	insert into public.qorpera_claude_sign_in_members(user_id) values (v_kim) on conflict do nothing;
	v_other := pg_temp.key_save(pg_temp.clp_owner(), null, false);
	for v_case in select * from (values
		('another member''s key', pg_temp.kmo_body(v_other, v_one), '42501'), ('a plan login', pg_temp.kmo_body(pg_temp.cwf_one(), v_one), '42501'),
		('no such login', pg_temp.kmo_body(extensions.gen_random_uuid(), v_one), '42501'),
		('one field more', pg_temp.kmo_body(v_key, v_one, '[]', '{"month":"2026-01"}'), '22023'),
		('one field less', pg_temp.kmo_body(v_key, v_one) - 'worked', '22023'),
		('another part', pg_temp.kmo_body(v_key, v_one, '[]', '{"part":"other"}'), '22023'),
		('less than nothing', pg_temp.kmo_body(v_key, v_one, pg_temp.kmo_used('claude-opus-5-5', '{"input":-1}')), '22023'),
		('a fraction', pg_temp.kmo_body(v_key, v_one, pg_temp.kmo_used('claude-opus-5-5', '{"input":1.5}')), '22023'),
		('a cost as text', pg_temp.kmo_body(v_key, v_one, '[]', '{"costMicrousd":"5"}'), '22023'),
		('a model twice', pg_temp.kmo_body(v_key, v_one, pg_temp.kmo_used('claude-opus-5-5', '{}') || pg_temp.kmo_used('claude-opus-5-5', '{}')), '22023'),
		('an unknown problem', pg_temp.kmo_body(v_key, v_one, '[]', '{"problem":{"kind":"cap","until":null}}'), '22023'),
		('a time that is none', pg_temp.kmo_body(v_key, v_one, '[]', '{"problem":{"kind":"own_limit","until":"soon"}}'), '22023')) as listed(name, body, code) loop
		v_text := pg_temp.kmo_refused(v_run, v_case.body);
		perform pg_temp.base_assert(v_text = v_case.code, '9: refused: ' || v_case.name || ': ' || v_text);
	end loop;
	perform pg_temp.base_assert(pg_temp.kmo_refused(v_run || jsonb_build_object('leaseId', extensions.gen_random_uuid()), pg_temp.kmo_body(v_key, v_one)) = '42501'
		and pg_temp.kmo_refused(v_run || jsonb_build_object('runnerId', extensions.gen_random_uuid()), pg_temp.kmo_body(v_key, v_one)) = '42501'
		and pg_temp.kmo_spend(v_key) = 1300000 and pg_temp.kmo_spend(v_other) = 0, '9: and nothing of it is booked');

	perform pg_temp.cwf_end(v_run);
	perform pg_temp.kmo_report(v_run, v_key, v_two, pg_temp.kmo_used('claude-opus-5-5', '{"input":200000}'));
	perform pg_temp.base_assert(pg_temp.kmo_spend(v_key) = 1600000, '9: the last words of a run that has just ended count');
	update public.qorpera_native_provider_connection_leases set released_at = clock_timestamp() - interval '25 hours'
	where id = (v_run ->> 'leaseId')::uuid;
	perform pg_temp.base_assert(pg_temp.kmo_refused(v_run, pg_temp.kmo_body(v_key, v_two)) = '42501', '9: a day later they do not');
	perform pg_temp.base_assert((pg_temp.key_card(v_kim, v_key) ->> 'monthSpendMicrousd')::bigint = 1600000, '9: its owner reads the sum');
	delete from public.qorpera_profile_members where user_id = v_kim;
	perform pg_temp.base_assert((select count(*) from public.qorpera_claude_key_spend where login_id = v_key) = 3, '9: the ledger names the login');
end $$;
rollback to savepoint kmo_run;
do $$
declare v_kim constant uuid := pg_temp.key_kim(); v_key uuid := pg_temp.cis('key')::uuid; v_runs jsonb[]; v_run jsonb; v jsonb; v_count bigint;
begin
	v_runs := array[pg_temp.cis('one')::jsonb, pg_temp.cis_post(v_kim, pg_temp.cwf_carol(), 'You too'), pg_temp.cis_post(v_kim, pg_temp.clp_bob(), 'And you')];
	foreach v_run in array v_runs loop
		perform pg_temp.kmo_open(v_run);
		perform pg_temp.base_assert(not (pg_temp.kmo_report(v_run, v_key, extensions.gen_random_uuid(),
			pg_temp.kmo_used('claude-opus-5-5', '{"input":200000}')) ->> 'stop')::boolean, '10: three runs work');
	end loop;
	v := pg_temp.kmo_cap(v_kim, v_key, 240);
	perform pg_temp.base_assert(v ->> 'loginId' = v_key::text and (v ->> 'monthlyCapCents')::bigint = 240
		and v #>> '{hold,reason}' = 'cap' and v #>> '{hold,until}' = pg_temp.kmo_month_end(), '11: the limit set at what is spent holds the key: ' || v::text);
	foreach v_run in array v_runs loop
		v := pg_temp.kmo_report(v_run, v_key, extensions.gen_random_uuid());
		perform pg_temp.base_assert(v ->> 'reason' = 'cap' and v ->> 'holdUntil' = pg_temp.kmo_month_end() and v ->> 'remainingMicrousd' = '0',
			'10: every run is stopped at its next report: ' || v::text);
	end loop;
	perform pg_temp.base_assert(pg_temp.kmo_state(v_runs[1]) = 'used_up' and (pg_temp.kmo_open(v_runs[1]) ->> 'remainingMicrousd') = '0',
		'15: at the door there is nothing left');
	v := pg_temp.kmo_notice(v_key);
	perform pg_temp.base_assert(v = jsonb_build_array(jsonb_build_object('loginId', v_key, 'keyHint', '…abcd', 'reason', 'cap', 'until',
		pg_temp.kmo_month_end())), '14: its owner is told once: ' || v::text);
	perform pg_temp.kmo_pause(v_runs[1], pg_temp.kmo_month_end()::timestamptz);
	perform pg_temp.kmo_pause(v_runs[2], pg_temp.kmo_month_end()::timestamptz);
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_member_notifications where user_id = v_kim and kind = 'provider_usage_limit'),
		'14: and not of a plan''s limit too');
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.cwf_carol(), 'More', v_kim) = 'ok', '10: new work is taken');
	v_count := (select count(*) from public.qorpera_execution_runs);
	perform pg_temp.base_materialize();
	perform pg_temp.base_assert((select count(*) from public.qorpera_execution_runs) = v_count, '10: and waits');

	v := pg_temp.kmo_cap(v_kim, v_key, 241);
	perform pg_temp.base_assert(v -> 'hold' = 'null'::jsonb and not pg_temp.kmo_waits(v_runs[1]) and not pg_temp.kmo_waits(v_runs[2])
		and pg_temp.kmo_notice(v_key) = '[]'::jsonb and pg_temp.kmo_state(v_runs[1]) = 'ok', '11: a cent more lets everything go on: ' || v::text);
	v := pg_temp.kmo_report(v_runs[3], v_key, extensions.gen_random_uuid());
	perform pg_temp.base_assert(v ->> 'remainingMicrousd' = '10000' and not (v ->> 'stop')::boolean, '11: ' || v::text);
	v := pg_temp.kmo_report(v_runs[3], v_key, extensions.gen_random_uuid(), pg_temp.kmo_used('claude-opus-5-5', '{"output":1000}'));
	perform pg_temp.base_assert(v ->> 'reason' = 'cap' and jsonb_array_length(pg_temp.kmo_notice(v_key)) = 1, '10: until it is spent: ' || v::text);
	v := pg_temp.kmo_cap(v_kim, v_key, null);
	perform pg_temp.base_assert(v -> 'monthlyCapCents' = 'null'::jsonb and v -> 'hold' = 'null'::jsonb, '11: no limit: ' || v::text);
	v := pg_temp.kmo_report(v_runs[3], v_key, extensions.gen_random_uuid());
	perform pg_temp.base_assert(v -> 'remainingMicrousd' = 'null'::jsonb and not (v ->> 'stop')::boolean, '11: ' || v::text);

	perform pg_temp.kmo_cap(v_kim, v_key, 200);
	perform pg_temp.base_assert(pg_temp.kmo_notice(v_key) #>> '{0,reason}' = 'cap', '10: lowered below what is spent it holds at once');
	update public.qorpera_member_notifications set acknowledged_at = clock_timestamp() where kind = 'claude_key_held' and acknowledged_at is null;
	perform pg_temp.kmo_sweep();
	perform pg_temp.kmo_report(v_runs[3], v_key, extensions.gen_random_uuid());
	perform pg_temp.base_assert(pg_temp.kmo_notice(v_key) = '[]'::jsonb, '14: put away by its owner, it does not come back for the same reason');
	v_count := pg_temp.kmo_spend(v_key);
	perform pg_temp.key_spent(v_key, v_count, to_char(timezone('UTC', now()) - interval '1 month', 'YYYY-MM'));
	perform pg_temp.base_assert(pg_temp.kmo_state(v_runs[3]) = 'ok' and pg_temp.kmo_spend(v_key) = 0, '10: a new month starts at nothing');
	update public.qorpera_claude_keys set notice_until = clock_timestamp() - interval '1 second' where login_id = v_key;
	perform pg_temp.kmo_sweep();
	perform pg_temp.base_assert((pg_temp.key_row(v_key)).notice_reason is null, '14: and the reason goes by its date');
	v := pg_temp.kmo_report(v_runs[3], v_key, '14690000-0000-4000-8000-0000000000a1', pg_temp.kmo_used('claude-opus-5-5', '{"input":100000}'));
	perform pg_temp.key_spent(v_key, 400000, to_char(timezone('UTC', now()) - interval '1 month', 'YYYY-MM'));
	v := pg_temp.kmo_report(v_runs[3], v_key, '14690000-0000-4000-8000-0000000000a1', pg_temp.kmo_used('claude-opus-5-5', '{"input":110000}'));
	perform pg_temp.base_assert(pg_temp.kmo_spend(v_key) = 40000 and v ->> 'remainingMicrousd' = '1960000',
		'9: a run that works across the month''s end adds only what is new: ' || v::text);
	perform pg_temp.base_assert(pg_temp.cis_member_error(pg_temp.clp_owner(), format('select public.qorpera_set_claude_key_cap(%L, 500, false)', v_key)) like '42501%'
		and pg_temp.cis_member_error(v_kim, format('select public.qorpera_set_claude_key_cap(%L, null, false)', v_key)) like '22023%'
		and pg_temp.cis_member_error(v_kim, format('select public.qorpera_set_claude_key_cap(%L, 500, true)', v_key)) like '22023%'
		and pg_temp.cis_member_error(v_kim, format('select public.qorpera_set_claude_key_cap(%L, 99, false)', v_key)) like '22023%'
		and pg_temp.cis_member_error(pg_temp.clp_owner(), format('select public.qorpera_retry_claude_key(%L)', v_key)) like '42501%'
		and pg_temp.cis_member_error(pg_temp.clp_owner(), format('select public.qorpera_set_claude_key_cap(%L, 500, false)', pg_temp.cwf_one())) like '42501%',
		'11: only its owner, and only an amount or no limit');
end $$;
rollback to savepoint kmo_run;

do $$
declare v_kim constant uuid := pg_temp.key_kim(); v_key uuid := pg_temp.cis('key')::uuid; v_run jsonb := pg_temp.cis('one')::jsonb;
	v jsonb; v_at timestamptz; v_step integer; v_case record;
begin
	perform pg_temp.kmo_open(v_run);
	v := pg_temp.kmo_trouble(v_run, v_key, 'credit');
	v_at := (v ->> 'holdUntil')::timestamptz;
	perform pg_temp.base_assert(v ->> 'reason' = 'credit' and v_at between now() + interval '5 hours 59 minutes' and now() + interval '6 hours 1 minute'
		and v ->> 'remainingMicrousd' = '0' and pg_temp.kmo_state(v_run) = 'used_up', '10: without credit it waits 6 hours: ' || v::text);
	for v_step in 1..3 loop
		perform pg_temp.kmo_past(v_key);
		perform pg_temp.kmo_sweep();
		v := pg_temp.key_card(v_kim, v_key);
		perform pg_temp.base_assert(pg_temp.kmo_state(v_run) = 'ok' and v -> 'hold' = 'null'::jsonb and v ->> 'trouble' = 'credit'
			and pg_temp.kmo_notice(v_key) = jsonb_build_array(jsonb_build_object('loginId', v_key, 'keyHint', '…abcd', 'reason', 'credit', 'until', null)),
			'14: with nobody there it tries again, and its owner stays told: ' || v::text || pg_temp.kmo_notice(v_key)::text);
		perform pg_temp.kmo_trouble(v_run, v_key, 'credit');
		perform pg_temp.base_assert(jsonb_array_length(pg_temp.kmo_notice(v_key, false)) = 1 and pg_temp.kmo_notice(v_key) #>> '{0,until}' is not null,
			'14: in one notice');
	end loop;
	perform pg_temp.kmo_report(v_run, v_key, extensions.gen_random_uuid(), pg_temp.kmo_used('claude-opus-5-5', '{"input":10}'));
	perform pg_temp.base_assert((pg_temp.key_row(v_key)).trouble = 'credit' and pg_temp.kmo_state(v_run) = 'used_up',
		'14: a response from before does not end a hold');
	perform pg_temp.kmo_past(v_key);
	v := pg_temp.kmo_report(v_run, v_key, extensions.gen_random_uuid(), pg_temp.kmo_used('claude-opus-5-5', '{"input":10}'));
	perform pg_temp.base_assert((pg_temp.key_row(v_key)).trouble is null and pg_temp.kmo_notice(v_key) = '[]'::jsonb and not (v ->> 'stop')::boolean,
		'14: one after it does, and the notice goes');
	perform pg_temp.kmo_trouble(v_run, v_key, 'credit');
	perform pg_temp.base_assert(jsonb_array_length(pg_temp.kmo_notice(v_key)) = 1, '14: out of credit again, told again');
	update public.qorpera_member_notifications set acknowledged_at = clock_timestamp() where kind = 'claude_key_held' and acknowledged_at is null;
	perform pg_temp.kmo_past(v_key);
	v := pg_temp.kmo_trouble(v_run, v_key, 'credit');
	perform pg_temp.base_assert(pg_temp.kmo_notice(v_key) = '[]'::jsonb and pg_temp.key_card(v_kim, v_key) ->> 'trouble' = 'credit',
		'14: once put away it stays away, and the card still says it');
	perform pg_temp.kmo_pause(v_run, (v ->> 'holdUntil')::timestamptz);
	perform pg_temp.base_assert(pg_temp.kmo_waits(v_run), '10: its run waits');
	perform pg_temp.kmo_report(v_run, v_key, extensions.gen_random_uuid(), pg_temp.kmo_used('claude-opus-5-5', '{"input":1000}'));
	begin
		perform pg_temp.base_assert(pg_temp.kmo_spend(v_key) = 4080, '9: the last words of an attempt that paused count: ' || pg_temp.kmo_spend(v_key));
		update public.qorpera_native_provider_connection_lease_history set released_at = clock_timestamp() - interval '25 hours'
		where lease_id = (v_run ->> 'leaseId')::uuid;
		perform pg_temp.base_assert(pg_temp.kmo_refused(v_run, pg_temp.kmo_body(v_key, extensions.gen_random_uuid())) = '42501', '9: for a day');
		raise exception 'kmo-undo';
	exception when raise_exception then if sqlerrm <> 'kmo-undo' then raise; end if;
	end;
	v := pg_temp.cis_member(v_kim, format('select public.qorpera_retry_claude_key(%L)', v_key));
	perform pg_temp.base_assert(v -> 'hold' = 'null'::jsonb and v -> 'trouble' = 'null'::jsonb and not pg_temp.kmo_waits(v_run)
		and pg_temp.kmo_state(v_run) = 'ok', '11: Try again lets it go on: ' || v::text);
	perform pg_temp.kmo_cap(v_kim, v_key, 100);
	perform pg_temp.key_spent(v_key, 1000000);
	v := pg_temp.cis_member(v_kim, format('select public.qorpera_retry_claude_key(%L)', v_key));
	perform pg_temp.base_assert(v #>> '{hold,reason}' = 'cap', '11: but never past the member''s own limit');
	perform pg_temp.key_spent(v_key, 0);

	for v_case in select * from (values
		('own_limit', now() + interval '3 days', now() + interval '3 days'), ('own_limit', null, now() + interval '6 hours'),
		('own_limit', now() - interval '1 day', now() + interval '6 hours'), ('own_limit', now() + interval '400 days', now() + interval '6 hours'),
		('busy', now() + interval '9 days', now() + interval '1 hour'), ('anthropic_cap', null, pg_temp.kmo_month_end()::timestamptz)) as listed(kind, said, ends) loop
		perform pg_temp.cis_member(v_kim, format('select public.qorpera_retry_claude_key(%L)', v_key));
		v := pg_temp.kmo_trouble(v_run, v_key, v_case.kind, v_case.said);
		perform pg_temp.base_assert(v ->> 'reason' = v_case.kind and abs(extract(epoch from (v ->> 'holdUntil')::timestamptz - v_case.ends)) < 60
			and pg_temp.kmo_notice(v_key) #>> '{0,reason}' = v_case.kind, '10: ' || v_case.kind || ' until ' || v_case.ends || ': ' || v::text);
	end loop;
	v := pg_temp.kmo_trouble(v_run, v_key, 'busy');
	perform pg_temp.base_assert(v ->> 'reason' = 'anthropic_cap', '10: a weaker hold never replaces a stronger one: ' || v::text);
	perform pg_temp.cis_member(v_kim, format('select public.qorpera_retry_claude_key(%L)', v_key));
	perform pg_temp.kmo_trouble(v_run, v_key, 'credit');
	update public.qorpera_claude_keys set hold_until = clock_timestamp() + interval '10 minutes' where login_id = v_key;
	v := pg_temp.kmo_trouble(v_run, v_key, 'busy');
	perform pg_temp.base_assert(v ->> 'reason' = 'credit', '10: nor its reason: ' || v::text);
	v := pg_temp.kmo_trouble(v_run, v_key, 'own_limit', now() + interval '2 days');
	perform pg_temp.base_assert(v ->> 'reason' = 'own_limit', '10: the longer one stands: ' || v::text);
	v := pg_temp.kmo_trouble(v_run, v_key, 'credit');
	perform pg_temp.base_assert(v ->> 'reason' = 'own_limit' and (v ->> 'holdUntil')::timestamptz > now() + interval '1 day', '10: and is not cut short: ' || v::text);
	perform pg_temp.kmo_cap(v_kim, v_key, 100);
	perform pg_temp.key_spent(v_key, 1000000);
	update public.qorpera_claude_keys set hold_until = clock_timestamp() + interval '1 minute' where login_id = v_key;
	perform pg_temp.base_assert(public.qorpera_claude_key_hold(v_key) ->> 'reason' = 'cap', '10: the later of the limit and the hold');
	perform pg_temp.kmo_past(v_key);
	perform pg_temp.base_assert(public.qorpera_claude_key_hold(v_key) ->> 'reason' = 'cap', '10: and the limit stays when the hold ends');
end $$;
rollback to savepoint kmo_run;
create function pg_temp.kmo_take() returns jsonb language sql as $$
	select pg_temp.kmo_broker('select public.qorpera_take_claude_key_check(''12680000-0000-4000-8000-000000000050'', repeat(''a'', 64))')
$$;
create function pg_temp.kmo_finish(p_check jsonb, p_outcome text) returns text language sql as $$
	select coalesce(done ->> 'state', done ->> 'error') from pg_temp.kmo_broker(format('select public.qorpera_finish_claude_key_check(
		''12680000-0000-4000-8000-000000000050'', repeat(''a'', 64), %L, %L, %L)', p_check #>> '{check,claudeLoginId}', p_check #>> '{check,token}',
		p_outcome)) as done
$$;
create function pg_temp.kmo_drain() returns integer language plpgsql as $$
begin
	perform pg_temp.base_claims('service_role');
	return coalesce((pg_temp.c4_drain() ->> 'started')::integer, 0);
end $$;
create function pg_temp.kmo_host(p_run jsonb, p_name text, p_args jsonb, p_token text default 'kmo-host-lease-token') returns text
language plpgsql as $$
begin
	perform pg_temp.base_claims('service_role');
	return public.qorpera_native_host_call((p_run ->> 'jobId')::uuid, p_token, p_name, p_args)::text;
exception when others then return sqlstate;
end $$;
savepoint kmo_many;
do $$
declare v_users uuid[] := array(select extensions.gen_random_uuid() from generate_series(1, 9)); v_user uuid; v_keys uuid[]; v_key uuid; v_lowest uuid[];
	v_rest uuid[]; v_count integer; v_step integer; v_run jsonb; v_check jsonb; v jsonb;
begin
	perform pg_temp.cwf_end(pg_temp.cis('one')::jsonb);
	insert into auth.users(id, email, raw_user_meta_data) select id, id || '@example.test', '{"display_name":"Many"}' from unnest(v_users) as id;
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role)
	select pg_temp.clp_company(), id, id || '@example.test', 'Many', 'contributor' from unnest(v_users) as id;
	foreach v_user in array v_users loop
		v_key := pg_temp.key_save(v_user, 100, true);
		perform pg_temp.cis_default(v_user, 'claude-opus-5-5');
		perform pg_temp.crt_payer(v_user);
	end loop;
	v_keys := array(select key.login_id from public.qorpera_claude_keys as key join public.qorpera_claude_logins as login on login.id = key.login_id
		where login.owner_user_id = any(v_users) order by key.login_id);
	v_lowest := v_keys[1:3]; v_rest := v_keys[4:9];
	foreach v_key in array v_lowest loop
		v_user := (pg_temp.key_login(v_key)).owner_user_id;
		v_run := pg_temp.cis_post(v_user, pg_temp.cwf_alice(), 'Go');
		perform pg_temp.kmo_open(v_run);
		if v_key = v_lowest[1] then
			perform pg_temp.kmo_trouble(v_run, v_key, 'refused');
			perform pg_temp.kmo_finish(pg_temp.kmo_take(), 'refused');
		else
			perform pg_temp.kmo_trouble(v_run, v_key, 'credit');
			update public.qorpera_claude_keys set hold_until = clock_timestamp() - interval '1 second', notice_until = clock_timestamp() - interval '1 second'
			where login_id = v_key;
		end if;
		perform pg_temp.c4_end_job((v_run ->> 'runId')::uuid, 'cancelled')
		from public.qorpera_runner_jobs where id = (v_run ->> 'jobId')::uuid and status = 'leased';
	end loop;
	perform pg_temp.base_claims('service_role');
	foreach v_key in array v_rest loop
		perform pg_temp.key_spent(v_key, 1000000);
	end loop;
	v_count := public.qorpera_claude_key_pass(100);
	perform pg_temp.base_assert(v_count = 8 and public.qorpera_claude_key_pass(100) = 0, '26: each is told once, and then left alone: ' || v_count);
	foreach v_key in array v_rest loop
		perform pg_temp.base_assert(pg_temp.kmo_notice(v_key) #>> '{0,reason}' = 'cap', '26: at their limit');
		perform pg_temp.key_spent(v_key, 1000000, to_char(timezone('UTC', now()) - interval '1 month', 'YYYY-MM'));
		update public.qorpera_claude_keys set notice_until = clock_timestamp() - interval '1 second' where login_id = v_key;
	end loop;
	for v_step in 1..3 loop
		v_count := public.qorpera_claude_key_pass(2);
		perform pg_temp.base_assert(v_count = 2, '26: two at a time: ' || v_count);
	end loop;
	perform pg_temp.base_assert(public.qorpera_claude_key_pass(2) = 0 and not exists (select 1 from unnest(v_rest) as id
		where pg_temp.kmo_notice(id) <> '[]'::jsonb or (pg_temp.key_row(id)).notice_reason is not null),
		'26: a new month reaches every key, whatever dead or troubled keys come first');
	perform pg_temp.base_assert(pg_temp.kmo_notice(v_lowest[1]) #>> '{0,reason}' = 'refused' and pg_temp.kmo_notice(v_lowest[2]) #>> '{0,reason}' = 'credit',
		'26: and those stay told');
	delete from public.qorpera_member_notifications where kind = 'claude_key_held' and user_id = (pg_temp.key_login(v_lowest[2])).owner_user_id;
	perform pg_temp.base_assert(public.qorpera_claude_key_pass(2) = 1 and public.qorpera_claude_key_pass(2) = 0, '26: a company that was not told yet is');
	perform pg_temp.key_save((pg_temp.key_login(v_lowest[3])).owner_user_id, 100, true, true);
	perform pg_temp.base_assert(public.qorpera_claude_key_pass(2) = 1 and pg_temp.kmo_notice(v_lowest[3]) = '[]'::jsonb, '26: a replaced key''s notice goes');
end $$;
rollback to savepoint kmo_many;
savepoint kmo_dead;
do $$
declare v_key uuid := pg_temp.cis('key')::uuid; v_run jsonb := pg_temp.cis('one')::jsonb; v jsonb; v_text text; v_process uuid := extensions.gen_random_uuid();
	v_mission jsonb := jsonb_build_object('p_profile_id', pg_temp.clp_company(), 'p_title', 'Shop', 'p_goal', 'Build it');
	v_sha text := encode(extensions.digest(convert_to('kmo-host-lease-token', 'utf8'), 'sha256'), 'hex');
begin
	set local session_replication_role = replica;
	update public.qorpera_runner_jobs set lease_token_sha256 = v_sha where id = (v_run ->> 'jobId')::uuid;
	set local session_replication_role = origin;
	perform pg_temp.kmo_open(v_run);
	v := jsonb_build_object('p_binding', v_run, 'p_report', pg_temp.kmo_body(v_key, v_process, pg_temp.kmo_used('claude-opus-5-5', '{"input":1000}')));
	v_text := pg_temp.kmo_host(v_run, 'qorpera_report_claude_key_use', v);
	perform pg_temp.base_assert(v_text::jsonb ->> 'schema' = 'qorpera.claude-key-use/v1' and pg_temp.kmo_spend(v_key) = 4000, '9: a run host reports: ' || v_text);
	v_text := pg_temp.kmo_host(v_run, 'qorpera_requeue_claude_key_work', jsonb_build_object('p_binding', v_run));
	perform pg_temp.base_assert(v_text::jsonb ->> 'state' = 'kept', '10: and asks for the queue; a run the key pays for keeps its place: ' || v_text);
	perform pg_temp.base_assert(pg_temp.kmo_host(v_run, 'qorpera_report_claude_key_use', v, 'another-lease-token') = '42501'
		and pg_temp.kmo_host(v_run, 'qorpera_report_claude_key_use', jsonb_set(v, '{p_binding,runId}', to_jsonb(extensions.gen_random_uuid()))) = '42501',
		'9: only for its own run');
	perform pg_temp.base_assert(pg_temp.kmo_host(v_run, 'qorpera_native_mission_create', v_mission) like '{%', '9: at work it may do more');
	perform pg_temp.cis_member(pg_temp.key_kim(), format('select public.qorpera_sign_out_claude_login(%L, p_none => true)', v_key));
	perform pg_temp.base_assert((select status from public.qorpera_runner_jobs where id = (v_run ->> 'jobId')::uuid) = 'failed', '9: a removed key ends its run');
	v := jsonb_set(v, '{p_report}', pg_temp.kmo_body(v_key, v_process, pg_temp.kmo_used('claude-opus-5-5', '{"input":3000}')));
	v_text := pg_temp.kmo_host(v_run, 'qorpera_report_claude_key_use', v);
	perform pg_temp.base_assert(v_text::jsonb ->> 'reason' = 'removed' and pg_temp.kmo_spend(v_key) = 12000, '9: whose last words still count: ' || v_text);
	perform pg_temp.base_assert(pg_temp.kmo_host(v_run, 'qorpera_report_claude_key_use', v, 'another-lease-token') = '42501'
		and pg_temp.kmo_host(v_run, 'qorpera_requeue_claude_key_work', jsonb_build_object('p_binding', v_run)) = '42501'
		and pg_temp.kmo_host(v_run, 'qorpera_native_mission_create', v_mission) = '42501', '9: but nothing else does');
end $$;
rollback to savepoint kmo_dead;
do $$
declare v_kim constant uuid := pg_temp.key_kim(); v_key uuid := pg_temp.cis('key')::uuid; v_run jsonb := pg_temp.cis('one')::jsonb; v jsonb; v_check jsonb;
	v_text text; v_id uuid; v_wake public.qorpera_wake_occurrences; v_login public.qorpera_claude_logins;
begin
	perform pg_temp.crt_payer(v_kim);
	v_id := pg_temp.crt_new(pg_temp.crt_member(v_kim), 'keyed', '{"trigger":{"when":"every","minutes":5,"starts":null}}');
	perform pg_temp.base_assert(pg_temp.crt_login(v_id) = v_key, '13: a routine on the key');
	perform pg_temp.kmo_open(v_run);
	perform pg_temp.base_assert(pg_temp.kmo_take() -> 'check' = 'null'::jsonb, '13: nothing to check');
	v := pg_temp.kmo_trouble(v_run, v_key, 'refused');
	perform pg_temp.base_assert(v = '{"schema":"qorpera.claude-key-use/v1","stop":true,"reason":"refused","holdUntil":null,"remainingMicrousd":0}'
		and pg_temp.kmo_state(v_run) = 'sign_in' and (pg_temp.key_login(v_key)).status = 'active' and pg_temp.kmo_notice(v_key) = '[]'::jsonb,
		'13: refused once, new work waits and nobody is told yet: ' || v::text);
	perform pg_temp.base_assert(pg_temp.kmo_broker('select public.qorpera_take_idle_claude_login_renewal(''12680000-0000-4000-8000-000000000050'',
		repeat(''a'', 64))') ->> 'claudeLoginId' is distinct from v_key::text, '13: it is not renewed');
	v_check := pg_temp.kmo_take();
	perform pg_temp.base_assert(v_check ->> 'schema' = 'qorpera.claude-key-check/v1' and (select array_agg(key order by key collate "C") from jsonb_object_keys(v_check -> 'check') as key)
		= array['claudeLoginId', 'encryptedEnvelopeBase64', 'envelopeSha256', 'keyId', 'ownerUserId', 'token', 'version']
		and v_check #>> '{check,claudeLoginId}' = v_key::text and v_check #>> '{check,ownerUserId}' = v_kim::text, '13: the vault looks: ' || (v_check #- '{check,encryptedEnvelopeBase64}')::text);
	perform pg_temp.base_assert(pg_temp.kmo_take() -> 'check' = 'null'::jsonb, '13: one check at a time');
	perform pg_temp.base_assert(pg_temp.kmo_finish(jsonb_set(v_check, '{check,token}', to_jsonb(extensions.gen_random_uuid())), 'refused') = 'stale'
		and pg_temp.kmo_finish(v_check, 'maybe') = '22023', '13: only its own answer counts');
	v_text := pg_temp.kmo_finish(v_check, 'unknown');
	perform pg_temp.base_assert(v_text = 'released' and pg_temp.kmo_state(v_run) = 'sign_in'
		and pg_temp.kmo_take() -> 'check' = 'null'::jsonb and pg_temp.kmo_finish(v_check, 'refused') = 'stale', '13: no answer changes nothing, and it rests');
	update public.qorpera_claude_keys set check_rest_until = clock_timestamp() - interval '1 second' where login_id = v_key;
	v_check := pg_temp.kmo_take();
	v_text := pg_temp.kmo_finish(v_check, 'ok');
	perform pg_temp.base_assert(v_text = 'released' and pg_temp.kmo_state(v_run) = 'ok'
		and (pg_temp.key_row(v_key)).checked_at is not null and pg_temp.kmo_take() -> 'check' = 'null'::jsonb, '13: a good key goes on at once');
	foreach v_text in array array['credit', 'own_limit', 'anthropic_cap', 'busy'] loop
		perform pg_temp.kmo_trouble(v_run, v_key, v_text);
		perform pg_temp.base_assert((pg_temp.key_login(v_key)).refused_at is null, '13: ' || v_text || ' is not a dead key');
	end loop;
	perform pg_temp.cis_member(v_kim, format('select public.qorpera_retry_claude_key(%L)', v_key));

	perform pg_temp.kmo_trouble(v_run, v_key, 'refused');
	v_check := pg_temp.kmo_take();
	begin
		update public.qorpera_cloud_routines set status = 'paused', pause_reason = 'member' where id = v_id;
		perform pg_temp.base_assert(pg_temp.kmo_finish(v_check, 'refused') = 'signed_out', '13: once confirmed is enough');
		v_login := pg_temp.key_login(v_key);
		perform pg_temp.base_assert(v_login.status = 'needs_sign_in' and v_login.encrypted_envelope is null and v_login.key_id is null
			and pg_temp.kmo_open(v_run) ->> 'state' is distinct from 'open' and pg_temp.kmo_state(v_run) = 'sign_in', '13: it is erased and opens nothing');
		perform pg_temp.base_assert(pg_temp.kmo_notice(v_key) = jsonb_build_array(jsonb_build_object('loginId', v_key, 'keyHint', '…abcd',
			'reason', 'refused', 'until', null)), '14: its owner is told: ' || pg_temp.kmo_notice(v_key)::text);
		v := pg_temp.kmo_report(v_run, v_key, extensions.gen_random_uuid());
		perform pg_temp.base_assert(v ->> 'reason' = 'refused', '13: every other box stops: ' || v::text);
		perform pg_temp.key_save(v_kim, 5000, true, true);
		perform pg_temp.base_assert(pg_temp.kmo_state(v_run) = 'ok', '13: a new key brings the work back');
		perform pg_temp.kmo_sweep();
		perform pg_temp.base_assert(pg_temp.kmo_notice(v_key) = '[]'::jsonb, '14: and closes the notice');
		raise exception 'kmo-undo';
	exception when raise_exception then if sqlerrm <> 'kmo-undo' then raise; end if;
	end;
	perform pg_temp.kmo_finish(v_check, 'refused');
	perform public.qorpera_folder_restore_dynamic_routine_run(v_id, 1);
	perform pg_temp.kmo_sweep();
	select subject into v from public.qorpera_member_notifications where dedupe_key = 'routine:' || v_id and acknowledged_at is null;
	perform pg_temp.base_assert(v ->> 'claude' = 'sign_in' and v ->> 'kind' = 'api_key' and pg_temp.kmo_notice(v_key) = '[]'::jsonb,
		'14: where a routine says it, with its kind, the key does not: ' || coalesce(v::text, 'none') || pg_temp.kmo_notice(v_key)::text);

	perform public.qorpera_enqueue_routine_wake(v_id, 1, extensions.gen_random_uuid(), 'slot-1', cursor.trigger_id, clock_timestamp() - interval '1 hour',
		null, clock_timestamp() + interval '5 minutes', '{}') from public.qorpera_cloud_routine_schedule_cursors as cursor where cursor.routine_id = v_id;
	update public.qorpera_cloud_routines set status = 'expired' where id = v_id;
	update public.qorpera_claude_logins set needs_sign_in_at = clock_timestamp() - interval '8 days' where id = v_key;
	perform pg_temp.kmo_sweep();
	select * into v_wake from public.qorpera_wake_occurrences where routine_id = v_id;
	select subject into v from public.qorpera_member_notifications where dedupe_key = 'routine:' || v_id and acknowledged_at is null;
	perform pg_temp.base_assert(v_wake.status = 'cancelled' and v_wake.blocked_reason like 'This Claude API key stopped working%'
		and (pg_temp.key_login(v_key)).status = 'revoked' and v ->> 'claude' = 'ended' and v ->> 'over' = 'true' and v ->> 'kind' = 'api_key',
		'13: after seven days the work ends in a key''s words: ' || to_jsonb(v_wake)::text || coalesce(v::text, 'none'));
end $$;
rollback to savepoint kmo_dead;

do $$
declare v_kim constant uuid := pg_temp.key_kim(); v_key uuid := pg_temp.cis('key')::uuid; v_run jsonb := pg_temp.cis('one')::jsonb; v_new uuid; v jsonb;
	v_process uuid := extensions.gen_random_uuid(); v_kind text;
begin
	perform pg_temp.kmo_open(v_run);
	perform pg_temp.kmo_report(v_run, v_key, v_process, pg_temp.kmo_used('claude-opus-5-5', '{"input":100000}'));
	begin
		v_new := pg_temp.key_save(v_kim, 5000, true, true);
		perform pg_temp.base_assert(pg_temp.kmo_refused(v_run, pg_temp.kmo_body(v_new, v_process)) = '42501', '9: a run names only the key it opened');
		foreach v_kind in array array['refused', 'credit', 'own_limit', 'anthropic_cap', 'busy'] loop
			v := pg_temp.kmo_trouble(v_run, v_key, v_kind);
			perform pg_temp.base_assert((pg_temp.key_row(v_new)).hold_until is null and (pg_temp.key_row(v_new)).trouble is null
				and (pg_temp.key_login(v_new)).refused_at is null and pg_temp.kmo_state(v_run) = 'ok' and not (v ->> 'stop')::boolean,
				'10: what the old key meets never touches the new one: ' || v_kind || v::text);
		end loop;
		v := pg_temp.kmo_report(v_run, v_key, v_process, pg_temp.kmo_used('claude-opus-5-5', '{"input":200000}'));
		perform pg_temp.base_assert(pg_temp.kmo_spend(v_new) = 800000 and pg_temp.kmo_spend(v_key) = 400000 and v ->> 'remainingMicrousd' = '49200000',
			'9: but what it still spends counts on the new one: ' || v::text);
		perform pg_temp.kmo_cap(v_kim, v_new, 100);
		v := pg_temp.kmo_report(v_run, v_key, v_process, pg_temp.kmo_used('claude-opus-5-5', '{"input":300000}'));
		perform pg_temp.base_assert(v ->> 'reason' = 'cap', '10: and stops at its limit: ' || v::text);
		perform pg_temp.base_assert(pg_temp.kmo_open(v_run) ->> 'claudeLoginId' = v_new::text, '9: a next attempt opens the new one');
		perform pg_temp.kmo_report(v_run, v_new, extensions.gen_random_uuid());
		raise exception 'kmo-undo';
	exception when raise_exception then if sqlerrm <> 'kmo-undo' then raise; end if;
	end;
	perform pg_temp.cis_member(v_kim, format('select public.qorpera_sign_out_claude_login(%L)', v_key));
	v := pg_temp.kmo_report(v_run, v_key, v_process, pg_temp.kmo_used('claude-opus-5-5', '{"input":200000}'));
	perform pg_temp.base_assert(v = '{"schema":"qorpera.claude-key-use/v1","stop":true,"reason":"removed","holdUntil":null,"remainingMicrousd":0}'
		and pg_temp.kmo_spend(v_key) = 800000, '9: a removed key stops its boxes, and what they spent is counted: ' || v::text);
	v_new := pg_temp.key_save(v_kim, 5000, true);
	perform pg_temp.base_assert(pg_temp.kmo_spend(v_new) = 800000, '9: also when the key is added again');
end $$;
rollback to savepoint kmo_dead;

do $$
declare v_owner uuid := pg_temp.clp_owner(); v_key uuid; v_gpt jsonb; v_worker uuid; v_turn jsonb; v jsonb; v_home uuid; v_connection uuid; v_plan jsonb;
	v_step integer; v_wake public.qorpera_wake_occurrences; v_count integer; v_kept text; v_signals integer;
begin
	perform pg_temp.cwf_end(pg_temp.cis('one')::jsonb);
	v_plan := pg_temp.cis_post(v_owner, pg_temp.cwf_carol(), 'On my plan');
	perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.cwf_run(v_plan)).sponsor_binding_id) is null, '12: a ChatGPT conversation beside it');
	perform pg_temp.cis_default(v_owner, 'gpt-6.2-sol', 'claude-opus-5-5', 'high');
	v_key := pg_temp.key_save(v_owner, 1000, true);
	v_gpt := pg_temp.cis_post(v_owner, pg_temp.cwf_alice(), 'Build it');
	v_connection := public.qorpera_sponsor_binding_connection((pg_temp.cwf_run(v_gpt)).sponsor_binding_id);
	v_worker := extensions.gen_random_uuid(); v_home := extensions.gen_random_uuid();
	perform pg_temp.cwf_saved(pg_temp.cwf_dispatch(v_gpt, 'coding-on-key', pg_temp.cwf_brief(v_worker, 'coding', 'claude-code')), '10: coding on the key');
	perform pg_temp.cwf_saved(pg_temp.cwf_dispatch(v_gpt, 'helper-on-key', pg_temp.cwf_brief(v_home, 'in-house', 'claude-code')), '10: and a helper');
	perform pg_temp.base_assert((pg_temp.c4_worker(v_worker)).claude_login_id = v_key and (pg_temp.c4_worker(v_home)).claude_login_id = v_key,
		'10: both open the key');
	for v_step in 1..2 loop
		v_turn := pg_temp.cwf_coding_turn(v_worker);
		perform pg_temp.base_assert(v_turn ->> 'provider' = 'openai' and pg_temp.kmo_open(v_turn) ->> 'claudeLoginId' = v_key::text,
			'10: a turn ChatGPT pays for opens the key');
		v_kept := pg_temp.cis_service(format('select public.qorpera_requeue_claude_key_work(%L)', v_turn)) ->> 'state';
		perform pg_temp.base_assert(v_kept = 'kept', '10: a key that works gives nothing back');
		v := pg_temp.kmo_report(v_turn, v_key, extensions.gen_random_uuid(), pg_temp.kmo_used('claude-opus-5-5', '{"output":500000}'), '{"part":"work"}');
		perform pg_temp.base_assert(v ->> 'reason' = 'cap', '10: at the limit it stops: ' || v::text);
		v := pg_temp.cis_service(format('select public.qorpera_requeue_claude_key_work(%L)', v_turn));
		perform pg_temp.base_assert(v = '{"schema":"qorpera.claude-key-requeue/v1","state":"waits"}', '10: back in its queue: ' || v::text);
		perform pg_temp.c4_end_job((v_turn ->> 'runId')::uuid, 'completed');
		perform pg_temp.base_claims('service_role');
		perform pg_temp.base_assert(public.qorpera_claim_coding_session('exec-1461', 60) is null and (pg_temp.c4_worker(v_worker)).state = 'active',
			'10: where it waits');
		perform pg_temp.base_assert(public.qorpera_native_account_usage_limit_reset(v_connection) is null
			and not exists (select 1 from public.qorpera_provider_connection_usage_signals where provider_connection_id = v_connection
				and signal_kind = 'usage_limit' and run_id = (v_turn ->> 'runId')::uuid), '10: and the login that pays is not held');
		if v_step = 1 then
			v_count := pg_temp.kmo_drain();
			perform pg_temp.base_assert(v_count = 0 and (pg_temp.c4_worker(v_home)).occurrence_id is null, '10: nor does a helper start on it');
		end if;
		perform pg_temp.kmo_cap(v_owner, v_key, 1000 * (v_step + 1));
		if v_step = 2 then
			v_turn := pg_temp.cwf_coding_turn(v_worker);
			perform pg_temp.base_assert((select occurrence_key like '%:1:held:2' from public.qorpera_wake_occurrences
				where run_id = (v_turn ->> 'runId')::uuid), '10: a third start has a name of its own');
			perform pg_temp.base_assert((select count(*) from public.qorpera_coding_turn_runs(v_worker, clock_timestamp())) = 3,
				'10: and the turn still knows all its runs');
		end if;
	end loop;

	perform pg_temp.base_assert(pg_temp.kmo_drain() = 1, '10: the helper starts');
	v_turn := pg_temp.cwf_go(pg_temp.cwf_worker_wake(v_home));
	perform pg_temp.kmo_open(v_turn);
	perform pg_temp.base_assert(pg_temp.kmo_trouble(v_turn, v_key, 'refused') ->> 'reason' = 'refused', '13: a dead key in a helper');
	v := pg_temp.cis_service(format('select public.qorpera_requeue_claude_key_work(%L)', v_turn));
	perform pg_temp.base_assert(v ->> 'state' = 'waits', '13: it waits for the check: ' || v::text);
	perform pg_temp.c4_end_job((v_turn ->> 'runId')::uuid, 'completed');
	perform pg_temp.base_assert(pg_temp.kmo_drain() = 0 and (pg_temp.c4_worker(v_home)).state = 'active', '13: and does not end with its run');
	begin
		perform pg_temp.kmo_finish(pg_temp.kmo_take(), 'refused');
		perform pg_temp.base_assert(pg_temp.kmo_drain() = 0 and (pg_temp.c4_worker(v_home)).state = 'active'
			and (pg_temp.c4_worker(v_home)).harness = 'claude-code', '13: dead, it waits for another key and goes nowhere else');
		perform pg_temp.key_save(v_owner, 10000, true, true);
		perform pg_temp.base_assert(pg_temp.kmo_drain() = 1, '13: with which it goes on');
		raise exception 'kmo-undo';
	exception when raise_exception then if sqlerrm <> 'kmo-undo' then raise; end if;
	end;
	perform pg_temp.kmo_finish(pg_temp.kmo_take(), 'ok');
	perform pg_temp.base_assert(pg_temp.kmo_drain() = 1 and (pg_temp.cwf_worker_wake(v_home)).occurrence_key like '%:1:held:1',
		'13: checked, it goes on');
	v_turn := pg_temp.cwf_go(pg_temp.cwf_worker_wake(v_home));
	perform pg_temp.kmo_open(v_turn);
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_sign_out_claude_login(%L, p_none => true)', v_key));
	perform pg_temp.base_assert(pg_temp.kmo_report(v_turn, v_key, extensions.gen_random_uuid()) ->> 'reason' = 'removed'
		and pg_temp.kmo_open(v_turn) ->> 'reason' = 'SIGNED_OUT', '9: a removed key stops also where ChatGPT pays');
	v := pg_temp.cis_service(format('select public.qorpera_requeue_claude_key_work(%L)', v_turn));
	perform pg_temp.base_assert(v ->> 'state' = 'kept', '9: and its work waits for nothing: ' || v::text);
end $$;
rollback to savepoint kmo_dead;

do $$
declare v_owner uuid := pg_temp.clp_owner(); v_key uuid; v_plan jsonb; v_keyed jsonb; v_before integer; v_connection uuid;
begin
	perform pg_temp.cwf_end(pg_temp.cis('one')::jsonb);
	perform pg_temp.cis_default(v_owner, 'claude-opus-5-5');
	perform pg_temp.cwf_use(pg_temp.cwf_one());
	v_plan := pg_temp.cis_post(v_owner, pg_temp.cwf_carol(), 'On my plan');
	v_before := public.qorpera_claude_worker_active_count(v_owner);
	v_key := pg_temp.key_save(v_owner, 1000, true);
	v_keyed := pg_temp.cis_post(v_owner, pg_temp.cwf_alice(), 'On my key');
	perform pg_temp.base_assert(pg_temp.clp_login_of((pg_temp.cwf_run(v_plan)).sponsor_binding_id) = pg_temp.cwf_one()
		and pg_temp.clp_login_of((pg_temp.cwf_run(v_keyed)).sponsor_binding_id) = v_key
		and public.qorpera_claude_worker_active_count(v_owner) = v_before + 1, '12: one count for both');
	perform pg_temp.kmo_open(v_keyed);
	perform pg_temp.kmo_trouble(v_keyed, v_key, 'credit');
	perform pg_temp.base_assert(public.qorpera_claude_worker_active_count(v_owner) = v_before + 1, '12: a run at work holds its place');
	perform pg_temp.kmo_pause(v_keyed, clock_timestamp() + interval '6 hours');
	perform pg_temp.base_assert(public.qorpera_claude_worker_active_count(v_owner) = v_before, '12: one that waits on a held key holds none');
	v_connection := public.qorpera_sponsor_binding_connection((pg_temp.cwf_run(v_plan)).sponsor_binding_id);
	perform pg_temp.base_assert(public.qorpera_native_account_usage_limit_reset(v_connection) is null and pg_temp.kmo_state(v_plan) = 'ok'
		and pg_temp.kmo_state(v_keyed) = 'used_up', '12: and the plan works on');
	perform pg_temp.cwf_end(v_plan);
	perform pg_temp.cwf_use(pg_temp.cwf_one());
	perform pg_temp.base_assert(pg_temp.cis_post(v_owner, pg_temp.cwf_carol(), 'And again') ? 'leaseId', '12: also for new work');
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_retry_claude_key(%L)', v_key));
	perform pg_temp.base_assert(public.qorpera_claude_worker_active_count(v_owner) = v_before + 1, '12: let go, it counts again');
end $$;
rollback to savepoint kmo_dead;

do $$
declare v_key uuid := pg_temp.cis('key')::uuid; v_run jsonb := pg_temp.cis('one')::jsonb;
begin
	perform pg_temp.kmo_open(v_run);
	perform pg_temp.kmo_trouble(v_run, v_key, 'busy');
	perform pg_temp.kmo_past(v_key);
	create or replace function public.qorpera_tell_claude_key_owner(p_login_id uuid) returns void language plpgsql as $f$
	begin raise exception 'broken'; end $f$;
	update public.qorpera_runner_orchestrators set last_heartbeat_at = clock_timestamp() - interval '1 hour';
	perform pg_temp.kmo_sweep();
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_runner_orchestrators where last_heartbeat_at > clock_timestamp() - interval '1 minute'),
		'14: a fault in a key''s notice does not stop the pass');
end $$;
rollback to savepoint kmo_dead;
create function pg_temp.kmo_stop(p_run jsonb, p_signal text, p_until timestamptz default null) returns numeric language plpgsql as $$
declare v_job public.qorpera_runner_jobs;
begin
	p_run := p_run || (select jsonb_build_object('provider', run.model_provider, 'model', run.model_id) from pg_temp.cwf_run(p_run) as run);
	perform pg_temp.kmo_begin(p_run);
	perform public.qorpera_record_provider_usage_signal(p_run, p_signal, p_until);
	perform public.qorpera_fail_runner_job((p_run ->> 'runnerId')::uuid, repeat('2', 64), (p_run ->> 'jobId')::uuid,
		repeat('3', 64), 'Native provider bridge request failed (422) [code=NATIVE_CLAUDE_ENGINE:PROVIDER_FAILED]', false);
	select * into v_job from public.qorpera_runner_jobs where id = (p_run ->> 'jobId')::uuid;
	return case when v_job.status = 'queued' then round(extract(epoch from v_job.dispatch_deferred_until - now()) / 60) end;
end $$;
create function pg_temp.kmo_again(p_run jsonb) returns jsonb language plpgsql as $$
begin
	update public.qorpera_runner_jobs set dispatch_deferred_until = null, queued_at = clock_timestamp() - interval '1 second'
	where id = (p_run ->> 'jobId')::uuid;
	return pg_temp.base_start((p_run ->> 'runId')::uuid) || jsonb_build_object('nativeHarness', p_run ->> 'nativeHarness');
end $$;
create function pg_temp.kmo_kind(p_run jsonb) returns text language sql as $$
	select coalesce(payload ->> 'pausedFor', 'usage_limit') from public.qorpera_execution_run_events
	where run_id = (p_run ->> 'runId')::uuid and event_type = 'run_paused' order by id desc limit 1
$$;
create function pg_temp.kmo_effect(p_run jsonb) returns void language plpgsql as $$
begin
	perform pg_temp.base_claims('service_role');
	perform public.qorpera_folder_send_coworker_message(p_run, pg_temp.clp_bob(), 'kmo-effect', 'One effect.', true);
	perform pg_temp.base_assert(public.qorpera_run_had_effect((p_run ->> 'runId')::uuid), 'the run has done something');
end $$;
savepoint kmo_pauses;
do $$
declare v_kim constant uuid := pg_temp.key_kim(); v_key uuid := pg_temp.cis('key')::uuid; v_first jsonb := pg_temp.cis('one')::jsonb; v_run jsonb; v jsonb;
	v_new uuid; v_wait numeric; v_way text; v_month timestamptz := pg_temp.kmo_month_end()::timestamptz; v_step integer; v_case record;
begin
	perform pg_temp.kmo_open(v_first);
	foreach v_way in array array['raised', 'tried again', 'still held', 'held for longer'] loop
		begin
			if v_way = 'tried again' then
				v := pg_temp.kmo_trouble(v_first, v_key, 'credit');
				perform pg_temp.cis_member(v_kim, format('select public.qorpera_retry_claude_key(%L)', v_key));
			else
				perform pg_temp.key_spent(v_key, 50000000);
				v := pg_temp.kmo_report(v_first, v_key, extensions.gen_random_uuid());
				if v_way = 'raised' then perform pg_temp.kmo_cap(v_kim, v_key, 10000); end if;
			end if;
			v_wait := pg_temp.kmo_stop(v_first, 'usage_limit', case v_way when 'held for longer' then now() + interval '2 hours' else (v ->> 'holdUntil')::timestamptz end);
			perform pg_temp.base_assert(case when v_way in ('raised', 'tried again') then v_wait <= 2
				else abs(v_wait - extract(epoch from v_month - now()) / 60) < 2 end, '21: ' || v_way || ' while a tool ran, it waits ' || v_wait || ' minutes');
			raise exception 'kmo-undo';
		exception when raise_exception then if sqlerrm <> 'kmo-undo' then raise; end if;
		end;
	end loop;

	begin
		v_run := v_first;
		for v_case in select * from (values (1, 1), (2, 10), (3, 60), (4, 360), (5, 360)) as listed(step, minutes) loop
			v_wait := pg_temp.kmo_stop(v_run, 'usage_limit', v_month);
			perform pg_temp.base_assert(v_wait = v_case.minutes, '21: a limit nobody recorded does not come back every minute: ' || v_case.step || ' waits ' || v_wait);
			v_run := pg_temp.kmo_again(v_run);
			perform pg_temp.kmo_open(v_run);
		end loop;
		raise exception 'kmo-undo';
	exception when raise_exception then if sqlerrm <> 'kmo-undo' then raise; end if;
	end;
	begin
		v_wait := pg_temp.kmo_stop(v_first, 'usage_limit');
		perform pg_temp.base_assert(v_wait = 360, '21: nor one that names no time: ' || v_wait);
		raise exception 'kmo-undo';
	exception when raise_exception then if sqlerrm <> 'kmo-undo' then raise; end if;
	end;

	foreach v_way in array array['credit', 'own_limit', 'refused', 'held'] loop
		begin
			perform pg_temp.kmo_effect(v_first);
			v_new := pg_temp.key_save(v_kim, 5000, true, true);
			perform pg_temp.kmo_trouble(v_first, v_key, case v_way when 'held' then 'credit' else v_way end, case when v_way = 'own_limit' then now() + interval '20 days' end);
			if v_way = 'held' then perform pg_temp.key_spent(v_new, 50000000); end if;
			v_wait := pg_temp.kmo_stop(v_first, case v_way when 'refused' then 'sign_in_refused' else 'usage_limit' end,
				case when v_way = 'own_limit' then now() + interval '20 days' end);
			if v_way = 'held' then
				perform pg_temp.base_assert(abs(v_wait - extract(epoch from v_month - now()) / 60) < 2, '22: the new key''s own hold counts: ' || v_wait);
			else
				perform pg_temp.base_assert(v_wait <= 2 and pg_temp.kmo_kind(v_first) = case v_way when 'refused' then 'sign_in_refused' else 'usage_limit' end,
					'22: what a replaced key met holds its run a minute, ' || v_way || ': ' || coalesce(v_wait::text, 'ended'));
				v_run := pg_temp.kmo_again(v_first);
				perform pg_temp.base_assert(pg_temp.kmo_open(v_run) ->> 'claudeLoginId' = v_new::text, '22: and it goes on with the new one');
				if v_way = 'refused' then
					perform pg_temp.kmo_trouble(v_run, v_new, 'refused');
					perform pg_temp.base_assert(pg_temp.kmo_stop(v_run, 'sign_in_refused') is null, '22: which ends it when it is refused itself, as before');
				end if;
			end if;
			raise exception 'kmo-undo';
		exception when raise_exception then if sqlerrm <> 'kmo-undo' then raise; end if;
		end;
	end loop;
	perform pg_temp.kmo_effect(v_first);
	perform pg_temp.base_assert(pg_temp.kmo_stop(v_first, 'sign_in_refused') is null, '22: so does one that was not replaced');
end $$;
rollback to savepoint kmo_pauses;
do $$
declare v_owner uuid := pg_temp.clp_owner(); v_run jsonb; v_way text; v_wait numeric;
begin
	perform pg_temp.cwf_end(pg_temp.cis('one')::jsonb);
	perform pg_temp.cwf_use(pg_temp.cwf_one());
	foreach v_way in array array['gpt-6.2-sol', 'claude-opus-5-5'] loop
		begin
			perform pg_temp.cis_default(v_owner, v_way);
			v_run := pg_temp.cis_post(v_owner, pg_temp.cwf_carol(), 'Go');
			perform pg_temp.base_assert(((pg_temp.cwf_run(v_run)).model_provider = 'anthropic') = (v_way like 'claude%'), '23: on ' || v_way);
			begin
				v_wait := pg_temp.kmo_stop(v_run, 'usage_limit', now() + interval '3 days');
				perform pg_temp.base_assert(v_wait = 4320, '23: a limit''s own time holds as ever: ' || v_wait);
				raise exception 'kmo-again';
			exception when raise_exception then if sqlerrm <> 'kmo-again' then raise; end if;
			end;
			v_wait := pg_temp.kmo_stop(v_run, 'usage_limit');
			perform pg_temp.base_assert(v_wait = 360, '23: and without one, six hours: ' || v_wait);
			raise exception 'kmo-undo';
		exception when raise_exception then if sqlerrm <> 'kmo-undo' then raise; end if;
		end;
	end loop;
end $$;
rollback to savepoint kmo_pauses;
do $$
declare v_owner uuid := pg_temp.clp_owner(); v_key uuid; v_talk jsonb; v_home uuid; v_run jsonb;
	v_before integer; v_at timestamptz;
begin
	perform pg_temp.cwf_end(pg_temp.cis('one')::jsonb);
	perform pg_temp.cis_default(v_owner, 'claude-opus-5-5');
	v_key := pg_temp.key_save(v_owner, 5000, true);
	v_talk := pg_temp.cis_post(v_owner, pg_temp.cwf_alice(), 'Go');
	v_home := (pg_temp.key_helper(v_talk, 'helper-on-key', 'in-house', 'claude-code') ->> 'id')::uuid;
	perform pg_temp.cwf_end(v_talk);
	v_before := public.qorpera_claude_worker_active_count(v_owner);
	perform pg_temp.base_assert(pg_temp.kmo_drain() = 1, '24: a helper the key pays for');
	v_run := pg_temp.cwf_go(pg_temp.cwf_worker_wake(v_home));
	perform pg_temp.kmo_open(v_run);
	v_at := (pg_temp.kmo_trouble(v_run, v_key, 'credit') ->> 'holdUntil')::timestamptz;
	perform pg_temp.base_assert(public.qorpera_claude_worker_active_count(v_owner) = v_before + 1, '24: at work it holds a place');
	perform pg_temp.kmo_pause(v_run, v_at);
	perform pg_temp.base_assert(public.qorpera_claude_worker_active_count(v_owner) = v_before, '24: held, it holds none: '
		|| public.qorpera_claude_worker_active_count(v_owner));
	perform pg_temp.cis_member(v_owner, format('select public.qorpera_retry_claude_key(%L)', v_key));
	perform pg_temp.base_assert(public.qorpera_claude_worker_active_count(v_owner) = v_before + 1, '24: let go, it holds it again');
end $$;
rollback to savepoint kmo_pauses;
create function pg_temp.kmo_held(p_run jsonb, p_login uuid, p_cents bigint) returns void language plpgsql as $$
declare v jsonb;
begin
	perform pg_temp.key_spent(p_login, p_cents * 10000);
	v := pg_temp.kmo_report(p_run - array['worker', 'surfaceLease'], p_login, extensions.gen_random_uuid(), '[]', '{"part":"work"}');
	perform pg_temp.base_assert(v ->> 'reason' = 'cap', 'the key is held: ' || v::text);
end $$;
create function pg_temp.kmo_later(p_hours integer) returns void language plpgsql as $$
declare v_at timestamptz := clock_timestamp();
begin
	perform pg_temp.base_claims('service_role');
	while v_at < clock_timestamp() + make_interval(hours => p_hours) loop
		v_at := v_at + interval '25 minutes';
		perform public.qorpera_surface_expire_coding_sessions(v_at, 16);
		perform public.qorpera_surface_expire_coding_sessions(v_at, 16);
	end loop;
end $$;
create function pg_temp.kmo_requeue(p_run jsonb) returns text language sql as $$
	select pg_temp.cis_service(format('select public.qorpera_requeue_claude_key_work(%L)', p_run - array['worker', 'surfaceLease'])) ->> 'state'
$$;
create function pg_temp.kmo_claims() returns uuid language plpgsql as $$
begin
	perform pg_temp.base_claims('service_role');
	return (public.qorpera_claim_coding_session('exec-1461', 60) ->> 'workerId')::uuid;
end $$;
select pg_temp.cwf_end(pg_temp.cis('one')::jsonb) \g /dev/null
select pg_temp.cis_default(pg_temp.clp_owner(), 'gpt-6.2-sol', 'claude-opus-5-5', 'high') \g /dev/null
select pg_temp.cis_keep('okey', pg_temp.key_save(pg_temp.clp_owner(), 1000, true)::text) \g /dev/null
select pg_temp.cis_keep('gpt', pg_temp.cis_post(pg_temp.clp_owner(), pg_temp.cwf_alice(), 'Build it')::text) \g /dev/null
savepoint kmo_beside;

do $$
declare v_owner uuid := pg_temp.clp_owner(); v_key uuid := pg_temp.cis('okey')::uuid; v_gpt jsonb := pg_temp.cis('gpt')::jsonb; v jsonb; v_turn jsonb;
	v_worker uuid; v_session uuid; v_way text; v_text text; v_ss public.qorpera_surface_sessions;
begin
	foreach v_way in array array['held during the turn', 'held before it'] loop
		begin
			if v_way = 'held before it' then perform pg_temp.key_spent(v_key, 10000000); end if;
			v := pg_temp.key_agent_session(v_gpt, 'Cart');
			v_worker := (v ->> 'worker')::uuid; v_session := (v ->> 'session')::uuid;
			perform pg_temp.base_assert(v ->> 'login' = v_key::text and pg_temp.cis_binding(v_session) is null and (pg_temp.c4_worker(v_worker)).todo_id is null,
				'16: Interface work ChatGPT pays for, on the key: ' || v::text);
			if v_way = 'held during the turn' then
				v_turn := pg_temp.cwf_coding_turn(v_worker);
				perform pg_temp.base_assert(v_turn ->> 'provider' = 'openai' and pg_temp.kmo_open(v_turn) ->> 'claudeLoginId' = v_key::text, '16: at work');
				perform pg_temp.kmo_held(v_turn, v_key, 1000);
				v_text := pg_temp.kmo_requeue(v_turn);
				perform pg_temp.base_assert(v_text = 'waits', '16: back in its queue: ' || v_text);
				perform pg_temp.c4_end_job((v_turn ->> 'runId')::uuid, 'completed');
			end if;
			perform pg_temp.base_assert(pg_temp.kmo_claims() is null, '16: where it waits');
			perform pg_temp.kmo_later(3);
			v_ss := pg_temp.cis_session(v_session);
			perform pg_temp.base_assert(v_ss.state = 'running' and v_ss.retry_count = 0 and v_ss.worker_id = v_worker and (pg_temp.c4_worker(v_worker)).state = 'active'
				and not exists (select 1 from public.qorpera_surface_session_messages where session_id = v_session and body like '%lease expired%'),
				'16: for hours, ' || v_way || ': ' || to_jsonb(v_ss)::text);
			perform pg_temp.kmo_cap(v_owner, v_key, 5000);
			v_turn := pg_temp.cwf_coding_turn(v_worker);
			perform pg_temp.base_assert(pg_temp.kmo_open(v_turn) ->> 'claudeLoginId' = v_key::text and (pg_temp.cis_session(v_session)).wake_id
				= (pg_temp.cwf_run(v_turn)).source_id, '16: let go, it works on');
			perform pg_temp.cis_done(v_turn || jsonb_build_object('worker', v_worker), 'a');
			perform pg_temp.base_assert((pg_temp.c4_worker(v_worker)).state = 'succeeded' and (pg_temp.cis_session(v_session)).state not in ('failed', 'running'),
				'16: and finishes, ' || v_way || ': ' || (pg_temp.cis_session(v_session)).state);
			raise exception 'kmo-undo';
		exception when raise_exception then if sqlerrm <> 'kmo-undo' then raise; end if;
		end;
	end loop;
	v := pg_temp.key_agent_session(v_gpt, 'Cart');
	perform pg_temp.kmo_later(3);
	perform pg_temp.base_assert((pg_temp.cis_session((v ->> 'session')::uuid)).retry_count > 0, '16: one no key holds still times out, as before');
end $$;
rollback to savepoint kmo_beside;

do $$
declare v_owner uuid := pg_temp.clp_owner(); v_key uuid := pg_temp.cis('okey')::uuid; v_gpt jsonb := pg_temp.cis('gpt')::jsonb; v_new uuid; v_turn jsonb;
	v_coding uuid; v_home uuid; v_text text; v_kind text; v_worker uuid; v_run uuid; v_way text;
begin
	v_coding := (pg_temp.key_helper(v_gpt, 'coding-on-key', 'coding', 'claude-code') ->> 'id')::uuid;
	v_home := (pg_temp.key_helper(v_gpt, 'helper-on-key', 'in-house', 'claude-code') ->> 'id')::uuid;
	v_turn := pg_temp.cwf_coding_turn(v_coding);
	perform pg_temp.kmo_open(v_turn);
	perform pg_temp.cis_keep('turn', v_turn::text);
	begin
		perform pg_temp.kmo_held(v_turn, v_key, 1000);
		perform pg_temp.cis_member(v_owner, format('select public.qorpera_sign_out_claude_login(%L, p_none => true)', v_key));
		perform pg_temp.base_assert(pg_temp.kmo_report(v_turn, v_key, extensions.gen_random_uuid()) ->> 'reason' = 'removed', '17: a key removed while held');
		v_text := pg_temp.kmo_requeue(v_turn);
		perform pg_temp.base_assert(v_text = 'kept', '17: its box waits for nothing: ' || v_text);
		raise exception 'kmo-undo';
	exception when raise_exception then if sqlerrm <> 'kmo-undo' then raise; end if;
	end;
	begin
		perform pg_temp.kmo_held(v_turn, v_key, 1000);
		perform pg_temp.kmo_requeue(v_turn);
		perform pg_temp.c4_end_job((v_turn ->> 'runId')::uuid, 'completed');
		perform pg_temp.kmo_later(3);
		perform pg_temp.base_assert(pg_temp.kmo_claims() is null and pg_temp.kmo_drain() = 0 and (pg_temp.c4_worker(v_coding)).state = 'active'
			and (pg_temp.c4_worker(v_home)).state = 'active', '17: a coding turn and a helper wait too');
		perform pg_temp.cis_member(v_owner, format('select public.qorpera_sign_out_claude_login(%L, p_none => true)', v_key));
		v_worker := pg_temp.kmo_claims();
		perform pg_temp.base_assert(v_worker = v_coding, '17: until the key is removed, not until its limit ends');
		perform pg_temp.base_assert(pg_temp.kmo_drain() = 1 and pg_temp.kmo_open(pg_temp.cwf_go(pg_temp.cwf_worker_wake(v_home))) ->> 'reason' = 'SIGNED_OUT',
			'17: and they hear that it is signed out');
		raise exception 'kmo-undo';
	exception when raise_exception then if sqlerrm <> 'kmo-undo' then raise; end if;
	end;

	foreach v_kind in array array['refused', 'credit'] loop
		foreach v_way in array array['coding', 'in-house'] loop
			begin
				v_worker := case v_way when 'coding' then v_coding else v_home end;
				if v_way = 'in-house' then
					perform pg_temp.kmo_drain();
					v_turn := pg_temp.cwf_go(pg_temp.cwf_worker_wake(v_home));
					perform pg_temp.kmo_open(v_turn);
				end if;
				v_new := pg_temp.key_save(v_owner, 1000, true, true);
				perform pg_temp.kmo_trouble(v_turn, v_key, v_kind);
				begin
					perform pg_temp.kmo_open(v_turn);
					v_text := pg_temp.kmo_requeue(v_turn);
					perform pg_temp.base_assert(v_text = 'kept', '18: one that has opened the new key stays on it: ' || v_text);
					raise exception 'kmo-again';
				exception when raise_exception then if sqlerrm <> 'kmo-again' then raise; end if;
				end;
				v_text := pg_temp.kmo_requeue(v_turn);
				perform pg_temp.base_assert(v_text = 'waits', '18: work on a replaced key goes back: ' || v_way || ' ' || v_kind || ' ' || v_text);
				perform pg_temp.c4_end_job((v_turn ->> 'runId')::uuid, 'completed');
				if v_way = 'coding' then v_turn := pg_temp.cwf_coding_turn(v_coding);
				else
					perform pg_temp.base_assert(pg_temp.kmo_drain() = 1, '18: and starts at once');
					v_turn := pg_temp.cwf_go(pg_temp.cwf_worker_wake(v_home));
				end if;
				perform pg_temp.base_assert(pg_temp.kmo_open(v_turn) ->> 'claudeLoginId' = v_new::text, '18: on the new key');
				v_text := pg_temp.kmo_requeue(v_turn);
				perform pg_temp.base_assert(v_text = 'kept', '18: where it stays: ' || v_text);
				raise exception 'kmo-undo';
			exception when raise_exception then if sqlerrm <> 'kmo-undo' then raise; end if;
			end;
			v_turn := pg_temp.cis('turn')::jsonb;
		end loop;
	end loop;
end $$;
rollback to savepoint kmo_beside;

do $$
declare v_owner uuid := pg_temp.clp_owner(); v_key uuid := pg_temp.cis('okey')::uuid; v_worker uuid; v_turn jsonb; v_run uuid; v_step text; v_env constant uuid := pg_temp.cwf_environment();
begin
	v_worker := (pg_temp.key_helper(pg_temp.cis('gpt')::jsonb, 'coding-on-key', 'coding', 'claude-code') ->> 'id')::uuid;
	v_turn := pg_temp.cwf_coding_turn(v_worker);
	v_run := (v_turn ->> 'runId')::uuid;
	perform pg_temp.kmo_open(v_turn);
	perform pg_temp.kmo_held(v_turn, v_key, 1000);
	perform pg_temp.kmo_requeue(v_turn);
	perform pg_temp.c4_end_job(v_run, 'completed');
	foreach v_step in array array['waiting', 'cancelled'] loop
		if v_step = 'cancelled' then
			perform pg_temp.base_claims('service_role');
			perform public.qorpera_cancel_worker(pg_temp.c4_worker(v_worker), null, 'todo_cancelled');
			set local session_replication_role = replica;
			update public.qorpera_coding_session_turns set settled_at = settled_at - interval '61 minutes' where worker_id = v_worker;
			update public.qorpera_coding_sessions set attached_machine_id = '14690000-0000-4000-8000-0000000000d1', attachment_token = extensions.gen_random_uuid(),
				attachment_until = clock_timestamp() + interval '10 minutes', attachment_turn = 1, attached_at = clock_timestamp(),
				observed_at = clock_timestamp(), busy_at = clock_timestamp() - interval '10 seconds' where worker_id = v_worker;
			set local session_replication_role = origin;
			perform pg_temp.base_assert(public.qorpera_ask_busy_coding_sessions(v_env, 8) = 1, '19: the company''s check-in still asks');
		end if;
		perform pg_temp.base_assert(not public.qorpera_coding_session_narrow(v_worker) and not public.qorpera_memory_run_machine_narrow(v_env, v_run)
			and (select count(*) from public.qorpera_coding_turn_runs(v_worker, clock_timestamp())) = 1, '19: the folder''s privacy is read once, ' || v_step);
	end loop;
end $$;
rollback to savepoint kmo_beside;

do $$
declare v_text text := pg_get_functiondef('public.qorpera_report_claude_key_use(jsonb,jsonb)'::regprocedure);
begin
	perform pg_temp.base_assert(position('where id = v_opened for key share' in v_text) between 1 and position('from public.qorpera_claude_keys where login_id = v_login for update' in v_text),
		'20: a report takes the login before the key, as saving and checking a key do');
end $$;
rollback;
