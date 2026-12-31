-- @fixture 1468_claude_own_key.test.sql until "savepoint key_first;"

create function pg_temp.two_say() returns jsonb language sql as $$
	select pg_temp.cis_member(pg_temp.clp_owner(), 'select public.qorpera_list_login_troubles()') -> 'logins'
$$;
create function pg_temp.two_go(p_ids uuid[], p_login uuid, p_paid boolean default false) returns text language sql as $$
	select pg_temp.cis_member_error(pg_temp.clp_owner(), format('select public.qorpera_continue_check_ins(%L::uuid[], %L, %L)', p_ids, p_login, p_paid))
$$;
create function pg_temp.two_auto(p_company uuid, p_title text, p_login uuid) returns uuid language plpgsql as $$
declare v_id uuid := extensions.gen_random_uuid();
begin
	perform public.qorpera_link_member_claude_login(p_company, pg_temp.clp_owner(), p_login);
	insert into public.qorpera_surface_automations(id, profile_id, key, title, prompt, schedule_summary, output_mode, enabled, status, next_run_at,
		owner_user_id, claude_binding_id)
	select v_id, p_company, 'two-' || v_id, p_title, 'Look.', 'Every day · 09:00', (select output_mode from public.qorpera_surface_automations limit 1), true, 'idle',
		clock_timestamp() + interval '1 hour', pg_temp.clp_owner(), (select sponsor.binding_id from public.qorpera_claude_login_links as link
			join public.qorpera_execution_sponsor_versions as sponsor on sponsor.provider_connection_id = link.connection_id
			where link.profile_id = p_company and link.login_id = p_login limit 1);
	perform pg_temp.base_assert((select claude_binding_id is not null from public.qorpera_surface_automations where id = v_id), p_title || ' runs on the login');
	return v_id;
end $$;

do $$
declare
	v_other constant uuid := '14920000-0000-4000-8000-000000000010';
	v_hidden constant uuid := '14920000-0000-4000-8000-000000000011';
	v_owner uuid := pg_temp.clp_owner(); v_one uuid; v_two uuid; v_three uuid; v_key uuid; v jsonb; v_text text;
begin
	perform pg_temp.key_switch(true, true);
	perform pg_temp.cwf_use(pg_temp.cwf_one());
	perform pg_temp.cis_service(format('select public.qorpera_service_bootstrap_company_surfaces(%L, %L)', pg_temp.clp_company(), v_owner));
	update public.qorpera_surface_automations set enabled = false, next_run_at = null;
	set local session_replication_role = replica;
	insert into public.qorpera_profiles(id, name, created_by_user_id) values (v_other, 'The other company', v_owner), (v_hidden, 'Not mine', v_owner);
	insert into public.qorpera_profile_members(profile_id, user_id, email, display_name, role) values (v_other, v_owner, 'owner@example.test', 'Owner', 'owner'),
		(v_hidden, v_owner, 'owner@example.test', 'Owner', 'owner');
	insert into public.qorpera_cloud_secret_broker_authorities
	select (jsonb_populate_record(authority, jsonb_build_object('id', extensions.gen_random_uuid(), 'profile_id', company, 'capability_sha256',
		encode(sha256(convert_to(company::text, 'UTF8')), 'hex')))).*
	from public.qorpera_cloud_secret_broker_authorities as authority, unnest(array[v_other, v_hidden]) as company
	where authority.profile_id = pg_temp.clp_company() and authority.status = 'active';
	insert into public.qorpera_model_login_sign_in_companies
	select (jsonb_populate_record(company, jsonb_build_object('profile_id', other))).*
	from public.qorpera_model_login_sign_in_companies as company, unnest(array[v_other, v_hidden]) as other
	where company.profile_id = pg_temp.clp_company();
	set local session_replication_role = origin;
	v_one := pg_temp.two_auto(pg_temp.clp_company(), 'Morning', pg_temp.cwf_one());
	v_two := pg_temp.two_auto(v_other, 'Evening', pg_temp.cwf_one());
	v_three := pg_temp.two_auto(v_hidden, 'Night', pg_temp.cwf_one());
	set local session_replication_role = replica;
	delete from public.qorpera_profile_members where profile_id = v_hidden;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.two_say() = '[]', 'nothing is wrong: ' || pg_temp.two_say()::text);
	perform pg_temp.cis_refuse(pg_temp.cwf_one());
	v := pg_temp.two_say();
	perform pg_temp.base_assert(jsonb_array_length(v) = 1 and v #>> '{0,login}' = pg_temp.cwf_one()::text and jsonb_array_length(v #> '{0,checkIns}') = 2
		and v #> '{0,checkIns}' @> '[{"company":"The other company","title":"Evening"},{"title":"Morning"}]' and position('Not mine' in v::text) = 0,
		'one line for the login, with the check-ins of every company its owner is in: ' || v::text);

	v_key := pg_temp.key_save(v_owner, 5000, false);
	update public.qorpera_claude_keys set checked_at = clock_timestamp() where login_id = v_key;
	v := pg_temp.two_say();
	perform pg_temp.base_assert(v #> '{0,checkIns,0,offers}' @> jsonb_build_array(jsonb_build_object('login', v_key, 'provider', 'claude', 'kind', 'api_key')),
		'the key is offered as a key: ' || v::text);
	perform pg_temp.base_assert((select jsonb_object_agg(item ->> 'title', item -> 'offers' @> '[{"provider":"chatgpt"}]')
		from jsonb_array_elements(v #> '{0,checkIns}') as item) = '{"Morning":true,"Evening":false}', 'and a login only where it can pay: ' || v::text);
	v_text := pg_temp.two_go(array[v_one, v_two], v_key);
	perform pg_temp.base_assert(v_text like '22023 An API key costs money%' and (select bool_and(claude_binding_id is not null
		and public.qorpera_binding_claude_login(claude_binding_id) = pg_temp.cwf_one()) from public.qorpera_surface_automations where id in (v_one, v_two)),
		'nothing goes onto a key unless the press says so: ' || v_text);
	perform pg_temp.base_assert(pg_temp.two_go(array[v_one, v_two, v_three], v_key, true) = 'ok' and pg_temp.two_say() = '[]', 'one press takes them all: '
		|| pg_temp.two_say()::text);
	perform pg_temp.base_assert((select count(*) from public.qorpera_surface_automations where id in (v_one, v_two)
		and public.qorpera_binding_claude_login(claude_binding_id) = v_key) = 2 and (select public.qorpera_binding_claude_login(claude_binding_id)
		from public.qorpera_surface_automations where id = v_three) = pg_temp.cwf_one(), 'in both companies, and in no other');
	perform pg_temp.base_assert((select count(*) from public.qorpera_execution_sponsor_bindings as binding join public.qorpera_surface_automations as automation
		on automation.claude_binding_id = binding.id and automation.profile_id = binding.profile_id where automation.id in (v_one, v_two)) = 2,
		'each on its own company''s link');
end $$;
rollback;
