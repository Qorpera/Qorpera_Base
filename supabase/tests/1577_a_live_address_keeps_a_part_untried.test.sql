-- @fixture 1543_preview_of_a_thread.test.sql until "savepoint pv_ready;"
insert into public.qorpera_site_settings(id, enabled, public_enabled, hosts_domain, hosts_enabled) values (true, true, true, 'qorpera.site', true)
on conflict (id) do update set enabled = true, public_enabled = true, hosts_domain = 'qorpera.site', hosts_enabled = true;
do $$
begin
	set local session_replication_role = replica;
	insert into public.qorpera_company_sites(id, profile_id, environment_id, slug, source_path, current_version_id, is_public, published_at, published_by_staff_agent_id, created_by_staff_agent_id)
	values ('15770000-0000-4000-8000-000000000001', pg_temp.clp_company(), pg_temp.cwf_environment(), 'lu-shop', 'sites/lu-shop', extensions.gen_random_uuid(), true, clock_timestamp(),
		pg_temp.cis_agent(), pg_temp.cis_agent());
	set local session_replication_role = origin;
end $$;
create function pg_temp.lu_tried(p_head text) returns jsonb language plpgsql as $$
declare v_hand_in public.qorpera_thread_hand_ins := pg_temp.pv_hands_in(p_head); v_stranger uuid := (pg_temp.st_stranger(v_hand_in.session_id)).id;
begin
	update public.qorpera_threads set rests_until = clock_timestamp() + interval '1 day', due = null, due_at = null, due_binding = null;
	return jsonb_build_object('session', v_hand_in.session_id, 'handIn', v_hand_in.id, 'stranger', v_stranger, 'turn', pg_temp.cis_turn(v_stranger), 'hears', pg_temp.st_read(v_stranger));
end $$;
savepoint lu_ready;

do $$
declare v jsonb; v_last bigint; v_hand_in public.qorpera_thread_hand_ins; v_entry public.qorpera_to_prove; v_case text;
	v_saw constant text := 'The button leads there, and the rest works.';
begin
	perform pg_temp.pv_app('shop');
	v := pg_temp.lu_tried('2');
	perform pg_temp.ts_is('1: a stranger of a thing without keys hears what lies behind a door that is shut to it', (v #> '{hears,toProve,shut}')::text || coalesce((v #> '{hears,toProve,keys}')::text, ' no keys'), '["https://lu-shop.qorpera.site/"] no keys');
	perform pg_temp.base_assert(v -> 'hears' @> '{"liveMayStayUntried":false}', '1: and has one way to say so, not two');
	foreach v_case in array array['https://other.qorpera.site/', 'https://lu-shop.qorpera.site.evil.test/', 'https://lu-shop.qorpera.site', 'STRIPE_KEY'] loop
		perform pg_temp.base_assert(pg_temp.pv_says((v ->> 'stranger')::uuid, pg_temp.pv_untried('the shop', v_case, v_saw)) like '22023%is no secret of this app and no other address the company has live%', '2: nothing else hides a part: ' || v_case);
	end loop;
	perform pg_temp.base_assert(pg_temp.pv_says((v ->> 'stranger')::uuid, pg_temp.pv_untried('the shop', 'https://lu-shop.qorpera.site/', v_saw) || '{"status":"passed"}') like '22023%or the other live address it is behind%', '2: nor is it ever passed');
	v_last := pg_temp.tr_last();
	perform pg_temp.ts_is('3: this is taken', pg_temp.pv_says((v ->> 'stranger')::uuid, pg_temp.pv_untried('the shop', 'https://lu-shop.qorpera.site/', v_saw)), 'ok');
	perform pg_temp.cis_done(v -> 'turn', '1'); perform pg_temp.tr_committed();
	update public.qorpera_threads set rests_until = null;
	v_hand_in := pg_temp.tr_hand_in('shop');
	perform pg_temp.ts_is('3: and goes on to a person', v_hand_in.state || ' ' || (pg_temp.cis_session(v_hand_in.session_id)).state || ' ' || pg_temp.tr_words(1, v_last), 'waiting ready untried');
	perform pg_temp.ts_is('4: in words that name the address, and no key', v_hand_in.last_word, '"Work 2" waits for a member''s yes. A stranger could not try the shop (behind https://lu-shop.qorpera.site/). Everything else works: ' || v_saw);
	perform pg_temp.ts_is('4: and on its card', pg_temp.pv_card('untried') || pg_temp.pv_card('tried'), '{"saw": "' || v_saw || '", "parts": [{"part": "the shop", "needs": "https://lu-shop.qorpera.site/"}]}null');
	select entry.* into v_entry from public.qorpera_to_prove as entry where entry.id = (pg_temp.cis_session(v_hand_in.session_id)).to_prove_id;
	perform pg_temp.base_assert(v_entry.place = 'drawer' and v_entry.ended_as is null and v_entry.fails = 0 and v_hand_in.held = '[]' and public.qorpera_to_prove_nobody_tried(v_hand_in.session_id)
		and not (pg_temp.cis_session(v_hand_in.session_id)).verification_passed, '5: its sentence has neither come true nor failed: ' || to_jsonb(v_entry)::text);
end $$;
rollback to savepoint lu_ready;

do $$
declare v jsonb;
begin
	perform pg_temp.pv_app('shop'); perform pg_temp.ts_secret('31', null, 'stripe_key'); perform pg_temp.pv_given('31', 'shop', 'prod');
	v := pg_temp.lu_tried('2');
	perform pg_temp.ts_is('6: keys and addresses are heard side by side', (v #> '{hears,toProve,keys}')::text || (v #> '{hears,toProve,shut}')::text, '["STRIPE_KEY"]["https://lu-shop.qorpera.site/"]');
	perform pg_temp.ts_is('6: and answered in one report', pg_temp.pv_says((v ->> 'stranger')::uuid, jsonb_set(pg_temp.pv_untried('the payment', 'STRIPE_KEY'), '{untried,1}', '{"part":"the shop","needs":"https://lu-shop.qorpera.site/"}')), 'ok');
	perform pg_temp.cis_done(v -> 'turn', '1'); perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).last_word like '%could not try the payment (needs STRIPE\_KEY), the shop (behind https://lu-shop.qorpera.site/). Everything else works%', '6: each with its own word: ' || (pg_temp.tr_hand_in('shop')).last_word);
end $$;
rollback to savepoint lu_ready;

do $$
declare v jsonb;
begin
	perform pg_temp.pv_app('shop');
	v := pg_temp.lu_tried('2');
	update public.qorpera_surfaces set site_id = '15770000-0000-4000-8000-000000000001' where profile_id = pg_temp.clp_company() and slug = 'shop';
	perform pg_temp.base_assert(not (pg_temp.st_read((v ->> 'stranger')::uuid) -> 'toProve') ? 'shut' and pg_temp.pv_says((v ->> 'stranger')::uuid, pg_temp.pv_untried('the shop', 'https://lu-shop.qorpera.site/')) like '22023%',
		'7: the thing itself is opened on the version that was started, and its address excuses nothing');
	update public.qorpera_surfaces set site_id = pg_temp.pv_site('portal') where profile_id = pg_temp.clp_company() and slug = 'shop';
	perform pg_temp.ts_is('7: taken', pg_temp.pv_says((v ->> 'stranger')::uuid, pg_temp.pv_untried('the shop', 'https://lu-shop.qorpera.site/')), 'ok');
	set local session_replication_role = replica;
	update public.qorpera_company_sites set taken_down_at = clock_timestamp(), taken_down_reason = 'Closed' where id = '15770000-0000-4000-8000-000000000001';
	set local session_replication_role = origin;
	perform pg_temp.cis_done(v -> 'turn', '1'); perform pg_temp.tr_committed();
	perform pg_temp.ts_is('7: what is no longer live excuses nothing at the end either', (pg_temp.tr_hand_in('shop')).state || ' ' || pg_temp.pv_card('untried'), 'sent_back absent');
end $$;
rollback to savepoint lu_ready;

do $$
declare v jsonb; v_role text;
begin
	perform pg_temp.pv_app('shop');
	v := pg_temp.lu_tried('2');
	set local session_replication_role = replica;
	update public.qorpera_thread_hand_ins set session_id = null where id = (v ->> 'handIn')::uuid;
	set local session_replication_role = origin;
	perform pg_temp.base_assert(not (pg_temp.st_read((v ->> 'stranger')::uuid) -> 'toProve') ? 'shut', '8: the stranger of an ordinary session hears of none there');
	perform pg_temp.base_assert(pg_temp.pv_says((v ->> 'stranger')::uuid, pg_temp.pv_untried('the shop', 'https://lu-shop.qorpera.site/')) like '22023%from a stranger who tries the work of a thread%', '8: and may not say it this way');
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.qorpera_stranger_shut(public.qorpera_surface_sessions)', 'execute'), '9: nobody calls it from outside: ' || v_role);
	end loop;
end $$;
rollback;
