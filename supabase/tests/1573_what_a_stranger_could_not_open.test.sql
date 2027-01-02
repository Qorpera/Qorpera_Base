-- @fixture 1514_found_false_ends_as_false.test.sql until "savepoint ff_ready;"
create function pg_temp.so_read() returns jsonb language sql as $$
	select pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company()))
$$;
create function pg_temp.so_said(p_session uuid) returns text language sql as $$
	select coalesce(string_agg(body, ' | ' order by created_at, id), '') from public.qorpera_surface_session_messages where session_id = p_session and author_kind = 'system'
$$;
insert into public.qorpera_site_settings(id, enabled, public_enabled, hosts_domain, hosts_enabled) values (true, true, true, 'qorpera.site', true)
on conflict (id) do update set enabled = true, public_enabled = true, hosts_domain = 'qorpera.site', hosts_enabled = true;
do $$
begin
	set local session_replication_role = replica;
	insert into public.qorpera_company_sites(id, profile_id, environment_id, slug, source_path, current_version_id, is_public, published_at, published_by_staff_agent_id, created_by_staff_agent_id)
	values ('15730000-0000-4000-8000-000000000001', pg_temp.clp_company(), pg_temp.cwf_environment(), 'so-shop', 'sites/so-shop', extensions.gen_random_uuid(), true, clock_timestamp(),
		pg_temp.cis_agent(), pg_temp.cis_agent());
	set local session_replication_role = origin;
end $$;

do $$
declare v uuid := pg_temp.cis('built')::uuid; v_read jsonb; v_case text; v_heard text; v_said text; v_entry public.qorpera_to_prove;
	v_saw constant text := 'Not opened from here: https://so-shop.qorpera.site/ The button leads there, on a phone too.';
begin
	foreach v_case in array array['untried', 'changed', 'nothing named', 'not theirs', 'a look-alike', 'failed', 'passed'] loop begin
		perform pg_temp.ff_direct();
		perform pg_temp.ff_builds(v, '2', '{"shown":true}');
		set local session_replication_role = replica;
		update public.qorpera_surface_sessions set turn_requested_by_user_id = pg_temp.cis_dana() where id = v;
		set local session_replication_role = origin;
		perform pg_temp.st_hears();
		if v_case = 'changed' then perform pg_temp.cis_change(v, 'More', '3', 'more.html'); end if;
		perform pg_temp.st_tries(v, case when v_case in ('failed', 'passed') then v_case else 'skipped' end, case v_case when 'nothing named' then 'I could not open it.'
			when 'not theirs' then 'Not opened from here: https://other.qorpera.site/' when 'a look-alike' then 'Not opened from here: https://so-shop.qorpera.site.evil.test/' else v_saw end);
		v_said := pg_temp.so_said(v); v_heard := pg_temp.st_hears(); v_entry := pg_temp.tp_entry(1);
		if v_case = 'untried' then
			perform pg_temp.base_assert((pg_temp.cis_session(v)).state = 'ready' and public.qorpera_to_prove_nobody_tried(v) and not (pg_temp.cis_session(v)).verification_passed,
				'1: it is ready and nobody has tried it: ' || to_jsonb(pg_temp.cis_session(v))::text);
			perform pg_temp.base_assert(not pg_temp.ff_lands(v), '1: it does not go live by itself, where tried work does');
			perform pg_temp.base_assert(v_entry.ended_as is null and v_entry.place = 'drawer' and v_entry.fails = 0 and v_entry.last_seen like 'Nobody could try what is behind https://so-shop.qorpera.site/. %on a phone too.',
				'2: its sentence is neither proven nor failed: ' || to_jsonb(v_entry)::text);
			perform pg_temp.base_assert(v_said like '%A stranger could not try what is behind https://so-shop.qorpera.site/%Nobody has tried that part. What they saw: %on a phone too.%Nobody has tried this change, so it waits for a member''s yes.%'
				and v_said not like '%it works%' and v_said not like '%does not work%', '3: its page says what was seen and what was not: ' || v_said);
			perform pg_temp.base_assert(v_heard like 'untried_ready: A stranger could not try %waits for a member''s yes.', '3: and the Co-Founder hears it under that name: ' || v_heard);
			perform pg_temp.base_assert(not exists (select 1 from public.qorpera_surface_build_handbacks where session_id = v), '4: nothing is sent back');
			v_read := pg_temp.so_read();
			perform pg_temp.base_assert(v_read -> 'needs' @> jsonb_build_array(jsonb_build_object('kind', 'changes', 'sessionId', v)) and coalesce(v_read #> '{day,strangerCan}', '[]') = '[]',
				'5: it waits for a yes, and is not among what a stranger can do: ' || (v_read -> 'needs')::text || coalesce(v_read -> 'day', 'null')::text);
			perform pg_temp.base_assert(public.qorpera_surface_approval_block(pg_temp.cis_session(v), null) is null, '5: a member can say yes');
			perform pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_approve_session_all(%L)', v));
			perform pg_temp.base_assert(pg_temp.ff_lands(v), '5: and then it goes live');
		elsif v_case in ('changed', 'nothing named', 'not theirs', 'a look-alike') then
			perform pg_temp.base_assert((pg_temp.cis_session(v)).state = 'failed' and not pg_temp.ff_lands(v) and not public.qorpera_to_prove_nobody_tried(v) and v_entry.place = 'list' and v_entry.ended_as is null
				and v_heard like 'verification_failed: ' || case v_case when 'changed' then 'The work changed while a stranger tried it%' else 'No stranger could try it.%' end, '6: no other answer is let through: ' || v_case || ' ' || v_heard);
		elsif v_case = 'failed' then
			perform pg_temp.base_assert(exists (select 1 from public.qorpera_surface_build_handbacks where session_id = v) and not public.qorpera_to_prove_nobody_tried(v), '7: what failed goes back as before');
		else
			perform pg_temp.base_assert(pg_temp.ff_lands(v) and v_entry.ended_as = 'proven', '7: and what passed goes live as before');
		end if;
		raise exception using errcode = 'SO001';
	exception when sqlstate 'SO001' then null; end; end loop;

	perform pg_temp.cis_turn(v);
	perform pg_temp.base_assert(pg_temp.st_read(v) @> '{"liveMayStayUntried":true,"liveAddresses":[{"address":"https://so-shop.qorpera.site/","open":true}]}', '8: a turn says that this answer is known');
	foreach v_case in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_function_privilege(v_case, 'public.qorpera_stranger_shut_out(public.qorpera_surface_sessions)', 'execute')
			and not has_function_privilege(v_case, 'public.qorpera_to_prove_shut_out(public.qorpera_surface_sessions,public.qorpera_surface_sessions,text)', 'execute'), '9: nobody calls it from outside: ' || v_case);
	end loop;
end $$;
rollback;
