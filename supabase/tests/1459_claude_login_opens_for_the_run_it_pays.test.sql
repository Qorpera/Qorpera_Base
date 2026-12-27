-- @fixture 1458_claude_login_pays_for_conversations.test.sql until "insert into public.qorpera_claude_sign_in_members(user_id) values (pg_temp.clp_owner());"

insert into public.qorpera_claude_sign_in_members(user_id) values (pg_temp.clp_owner());
select pg_temp.c4_login('14580000-0000-4000-8000-0000000000c1', pg_temp.clp_owner(), 'canary-1458') \g /dev/null
insert into public.qorpera_claude_logins(id, owner_user_id, principal_id, client_connection_id, key_id, encrypted_envelope,
	envelope_sha256, provider_account_email)
values ('14580000-0000-4000-8000-0000000000c2', pg_temp.clp_owner(), '12680000-0000-4000-8000-000000000050',
	extensions.gen_random_uuid(), 'vault-root-1', convert_to('canary-1458-b', 'UTF8'),
	encode(extensions.digest(convert_to('canary-1458-b', 'UTF8'), 'sha256'), 'hex'), 'second@example.test');
select pg_temp.clp_activate(true) \g /dev/null

do $$
declare v_wake public.qorpera_wake_occurrences; v_run public.qorpera_execution_runs;
begin
	perform pg_temp.clp_clear();
	perform pg_temp.clp_pick(pg_temp.clp_bob(), 'claude-opus-5-5');
	perform pg_temp.base_assert(pg_temp.clp_post(pg_temp.clp_bob(), 'On Claude') = 'ok', 'the post on Claude');
	perform pg_temp.base_materialize();
	v_run := pg_temp.clp_run((pg_temp.clp_newest(pg_temp.clp_bob())).id);
	perform set_config('qorpera_test.clp_binding', (pg_temp.base_start(v_run.id) - array['provider', 'nativeHarness', 'model'])::text, false);
	perform pg_temp.base_assert(pg_temp.clp_post('92400000-0000-4000-8000-000000000032', 'On GPT') = 'ok', 'the post on GPT');
	perform pg_temp.base_materialize();
	v_run := pg_temp.clp_run((pg_temp.clp_newest('92400000-0000-4000-8000-000000000032')).id);
	perform set_config('qorpera_test.clp_plain', (pg_temp.base_start(v_run.id) - array['provider', 'nativeHarness', 'model'])::text, false);
end $$;

create function pg_temp.clv_binding(p_name text default 'clp_binding') returns jsonb language sql as $$
	select current_setting('qorpera_test.' || p_name)::jsonb
$$;
create function pg_temp.clv_open(p_binding jsonb, p_authority uuid default '12680000-0000-4000-8000-000000000040',
	p_capability text default repeat('c', 64)) returns text language plpgsql as $$
declare v jsonb;
begin
	v := public.qorpera_open_claude_login_for_run(p_authority, p_capability, p_binding);
	return coalesce(v ->> 'claudeLoginId', v ->> 'reason');
exception when others then return sqlstate;
end $$;
create function pg_temp.clv_seal(p_login uuid, p_old text, p_new text, p_version bigint) returns text language plpgsql as $$
declare v jsonb;
begin
	v := public.qorpera_seal_claude_login_back('12680000-0000-4000-8000-000000000040', repeat('c', 64), pg_temp.clv_binding(),
		p_login, p_version, encode(extensions.digest(convert_to(p_old, 'UTF8'), 'sha256'), 'hex'), 'vault-root-1',
		encode(convert_to(p_new, 'UTF8'), 'base64'), encode(extensions.digest(convert_to(p_new, 'UTF8'), 'sha256'), 'hex'));
	return v ->> 'state';
exception when others then return sqlstate;
end $$;
create function pg_temp.clv_renew(p_login uuid) returns boolean language sql as $$
	select jsonb_typeof(public.qorpera_take_claude_login_renewal('12680000-0000-4000-8000-000000000050', principal.capability_sha256,
		p_login, 'open') -> 'renewal') = 'object'
	from public.qorpera_cloud_secret_broker_principals principal where principal.id = '12680000-0000-4000-8000-000000000050'
$$;

create function pg_temp.clv_checks() returns void language plpgsql security definer set search_path = pg_catalog, public as $$
declare v_one constant text := '14580000-0000-4000-8000-0000000000c1'; v_two constant uuid := '14580000-0000-4000-8000-0000000000c2';
	v_other uuid := extensions.gen_random_uuid(); v_key text;
begin
	perform pg_temp.base_assert(pg_temp.clv_open(pg_temp.clv_binding()) = v_one, '1: the run opens the login that pays for it: '
		|| pg_temp.clv_open(pg_temp.clv_binding()));
	perform pg_temp.base_assert(pg_temp.clv_open(pg_temp.clv_binding('clp_plain')) = '42501', '1: a ChatGPT run opens none');
	perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_model_login_run_binding(%L)',
		pg_temp.clv_binding())) = '42501', '1: nor does the Claude run pass as a ChatGPT login''s');
	perform pg_temp.base_assert(pg_temp.clp_state(format('select public.qorpera_native_login_run_binding(%L, ''anthropic'', ''claude-code'')',
		pg_temp.clv_binding('clp_plain'))) = '42501', '1: nor the other way round');
	foreach v_key in array array['leaseId', 'runId', 'jobId', 'runnerId', 'assignmentId', 'credentialCapsuleId', 'computeIdentityId'] loop
		perform pg_temp.base_assert(pg_temp.clv_open(pg_temp.clv_binding()
			|| jsonb_build_object(v_key, extensions.gen_random_uuid())) = '42501', '2: another ' || v_key);
	end loop;
	perform pg_temp.base_assert(pg_temp.clv_open(pg_temp.clv_binding('clp_plain')
		|| jsonb_build_object('credentialCapsuleId', pg_temp.clv_binding() ->> 'credentialCapsuleId')) = '42501',
		'2: a ChatGPT run naming the Claude login''s capsule');
	insert into public.qorpera_profiles(id, name, created_by_user_id)
	values ('14590000-0000-4000-8000-000000000010', 'Another company', pg_temp.clp_owner());
	insert into public.qorpera_cloud_secret_broker_authorities(id, profile_id, service_origin, key_id, capability_sha256, principal_id)
	values (v_other, '14590000-0000-4000-8000-000000000010', 'https://vault.qorpera.test', 'vault-root-1', repeat('d', 64),
		'12680000-0000-4000-8000-000000000050');
	perform pg_temp.base_assert(pg_temp.clv_open(pg_temp.clv_binding(), v_other, repeat('d', 64)) = '42501', '3: another company''s vault');
	perform pg_temp.base_assert(pg_temp.clv_open(pg_temp.clv_binding(), p_capability => repeat('e', 64)) = '42501', '3: a wrong capability');

	update public.qorpera_claude_logins set in_use = false where id = v_one::uuid;
	update public.qorpera_claude_logins set in_use = true where id = v_two;
	perform pg_temp.base_assert(pg_temp.clv_open(pg_temp.clv_binding()) = v_one, '4: a run stays on its login after a switch');
	perform pg_temp.base_assert(pg_temp.clv_seal(v_two, 'canary-1458-b', 'canary-new', 1) = '42501', '4: it cannot write the other login');
	perform pg_temp.base_assert(pg_temp.clv_seal(v_one::uuid, 'canary-1458', 'canary-new', 1) = 'sealed'
		and pg_temp.clv_seal(v_one::uuid, 'canary-1458', 'canary-late', 1) = 'stale', '4: it writes its own back once');
	perform pg_temp.base_assert(pg_temp.clv_renew(v_one::uuid) and not pg_temp.clv_renew(v_two), '4: only a login a run holds is renewed for it');

	begin
		delete from public.qorpera_claude_sign_in_members where user_id = pg_temp.clp_owner();
		perform pg_temp.base_assert(pg_temp.clv_open(pg_temp.clv_binding()) = '42501', '5: a member off the Claude list');
		raise exception 'clv-undo';
	exception when raise_exception then if sqlerrm <> 'clv-undo' then raise; end if;
	end;
	begin
		update public.qorpera_execution_sponsor_reservations set status = 'settled', actual_microusd = 0, settled_at = clock_timestamp()
		where run_id = (pg_temp.clv_binding() ->> 'runId')::uuid;
		perform pg_temp.base_assert(pg_temp.clv_open(pg_temp.clv_binding()) = '42501', '5: a run without its hold');
		raise exception 'clv-undo';
	exception when raise_exception then if sqlerrm <> 'clv-undo' then raise; end if;
	end;
	begin
		perform pg_temp.c4_end_job((pg_temp.clv_binding() ->> 'runId')::uuid, 'failed');
		perform pg_temp.base_assert(pg_temp.clv_open(pg_temp.clv_binding()) = '42501', '5: a run that ended');
		perform pg_temp.base_assert(public.qorpera_claude_run_holds(pg_temp.clp_owner()) = 0, '5: gives its slot back');
		raise exception 'clv-undo';
	exception when raise_exception then if sqlerrm <> 'clv-undo' then raise; end if;
	end;
	update public.qorpera_claude_logins set status = 'revoked', revoked_at = statement_timestamp(), key_id = null,
		encrypted_envelope = null, envelope_sha256 = null, in_use = false where id = v_one::uuid;
	perform pg_temp.base_assert(pg_temp.clv_open(pg_temp.clv_binding()) = '42501', '6: a login signed out');
end $$;
grant execute on function pg_temp.clv_checks() to qorpera_secret_broker;
set local session authorization qorpera_secret_broker;
select pg_temp.clv_checks() \g /dev/null
reset session authorization;

rollback;
