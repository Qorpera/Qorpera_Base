-- @fixture 1543_preview_of_a_thread.test.sql until "savepoint pv_ready;"
create function pg_temp.nd_links(p_thing text, p_database text) returns void language sql as $$
	update public.qorpera_company_sites set linked_database_name = p_database where id = pg_temp.pv_site(p_thing)
$$;
-- WHY: an older program leaves the last argument out; it does not say no.
create function pg_temp.nd_registers(p_thing text, p_n integer, p_preview uuid, p_live boolean default false, p_old boolean default false, p_kind text default 'server') returns jsonb language sql as $$
	select pg_temp.cis_service(format('select public.qorpera_surface_site_deployment_register(p_surface_id => %L, p_tree_sha => %L, p_manifest_sha256 => %L, p_manifest_json => ''{}'', p_file_count => 1, p_total_bytes => 0, p_title => %L, p_kind => %L, p_check_public_promote => %L%s%s)',
		(select id from public.qorpera_surfaces where profile_id = pg_temp.clp_company() and slug = p_thing), lpad(p_n::text, 40, '0'), lpad(p_n::text, 64, '0'), (select 'Preview ' || short_host_id from public.qorpera_surface_previews where id = p_preview), p_kind, p_live,
		case when p_kind <> 'static' then format(', p_oci_image_ref => %L, p_app_port => 3000', '127.0.0.1:5000/apps/bikes@sha256:' || lpad(p_n::text, 64, '0')) else '' end, case when not p_old then ', p_knows_thread_database => true' else '' end))
$$;
create function pg_temp.nd_old(p_thing text, p_n integer, p_preview uuid, p_live boolean default false, p_kind text default 'server') returns text language plpgsql as $$
declare v jsonb;
begin
	v := pg_temp.nd_registers(p_thing, p_n, p_preview, p_live, true, p_kind);
	return (select string_agg(part.key, ' ' order by part.key) from jsonb_each(v) as part) || ' ' || coalesce((select database_not_named from public.qorpera_company_site_deployments where id = (v ->> 'deploymentId')::uuid), 'none');
exception when sqlstate '55000' then return sqlstate || ' ' || sqlerrm;
end $$;
create function pg_temp.nd_reads(p_thing text, p_n integer, p_preview uuid, p_live boolean default false, p_kind text default 'server') returns text language plpgsql as $$
declare v jsonb := pg_temp.nd_registers(p_thing, p_n, p_preview, p_live, false, p_kind);
begin
	return coalesce((v -> 'threadDatabase')::text, 'absent') || ' ' || coalesce((select database_not_named from public.qorpera_company_site_deployments where id = (v ->> 'deploymentId')::uuid), 'none');
end $$;
create function pg_temp.nd_names(p_database text, p_by text default 'Olga') returns text language sql as $$
	select pg_temp.cis_error(format('select to_jsonb(public.qorpera_name_thread_database(%L, %L, %L))', pg_temp.clp_company(), p_database, p_by))
$$;
create function pg_temp.nd_kept() returns text language sql as $$
	select coalesce(string_agg(database || ' ' || coalesce(named_by, 'nobody'), ', ' order by database), 'none') from public.qorpera_thread_databases where profile_id = pg_temp.clp_company()
$$;
savepoint nd_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins; v_own uuid; v_ordinary uuid; v_surface uuid; v jsonb; v_binding jsonb;
begin
	perform pg_temp.pv_app('shop'); perform pg_temp.pv_app('portal');
	perform pg_temp.nd_links('shop', 'shop_db'); perform pg_temp.nd_links('portal', 'shop_db');
	v_ordinary := pg_temp.pv_preview('shop', '1');
	perform pg_temp.ts_is('1: where no thread has handed anything in, nothing is said', pg_temp.nd_reads('shop', 101, v_ordinary), 'absent none');
	v_hand_in := pg_temp.pv_hands_in('2'); v_surface := v_hand_in.surface_id;
	v_own := (pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_preview_selection(%L, %L)', v_surface, array[v_hand_in.change_id])) #>> '{primary,previewId}')::uuid;
	update public.qorpera_surface_previews set status = 'building' where id = v_own;
	perform pg_temp.ts_is('2: the preview of a hand-in does not read what nobody has named', pg_temp.nd_reads('shop', 102, v_own), '{"reads": null, "notNamed": "shop_db"} shop_db');
	perform pg_temp.pv_stands(v_own, (pg_temp.nd_registers('shop', 102, v_own) ->> 'deploymentId')::uuid);
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_get_surface_workspace(%L)', v_surface)) -> 'previewState';
	perform pg_temp.ts_is('2: whoever opens it reads that', (v #>> '{primary,previewId}') || ' ' || (v #>> '{primary,startedWithoutDatabase}'), v_own || ' shop_db');
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_preview_selection(%L, %L)', v_surface, array[v_hand_in.change_id]));
	perform pg_temp.ts_is('2: also when it is chosen', v #>> '{primary,startedWithoutDatabase}', 'shop_db');
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_select_surface_track_preview(%L, %L)', v_surface, v_hand_in.session_id));
	perform pg_temp.base_assert(v::text like '%"startedWithoutDatabase": "shop\_db"%', '2: and by its session: ' || v::text);
	update public.qorpera_surface_previews set requested_by_user_id = pg_temp.cis_dana() where id = v_own;
	perform pg_temp.pv_preview('shop', '9', '{}', 'failed');
	v := public.qorpera_surface_preview_kept_frame((select failed from public.qorpera_surface_previews as failed where failed.composition_key = 'key 9'), pg_temp.cis_dana(), (select site from public.qorpera_company_sites as site where site.id = pg_temp.pv_site('shop')));
	perform pg_temp.ts_is('2: and when it is shown instead of one that failed', v ->> 'startedWithoutDatabase', 'shop_db');
	perform pg_temp.ts_is('2: the card says so too', pg_temp.pv_card('previewWithoutDatabase'), '"shop_db"');
	perform pg_temp.ts_is('3: an ordinary preview has what it had, and nothing is said', pg_temp.nd_reads('shop', 101, v_ordinary), 'absent none');
	perform pg_temp.ts_is('3: and what goes live', pg_temp.nd_reads('shop', 102, v_own, true), 'absent none');

	perform public.qorpera_thread_databases_looked_at();
	perform pg_temp.ts_is('4: it waits for somebody', pg_temp.nd_kept() || ' ' || public.qorpera_threads_databases_not_named(pg_temp.clp_company())::text, 'shop_db nobody {shop_db}');
	perform pg_temp.ts_is('4: and is still not read', pg_temp.nd_reads('shop', 102, v_own), '{"reads": null, "notNamed": "shop_db"} shop_db');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_threads_previews_still_without(pg_temp.clp_company())), '4: and as long as nobody has named it, building anew would not help');
	perform pg_temp.base_assert(pg_temp.nd_names('other_db') like '55000%No app of this company is linked to a database called other\_db%' and pg_temp.nd_names(null) like '55000%called nothing%' and pg_temp.nd_names('shop_db', ' ') like '22023%Say who has looked at it%', '4: only one that is linked, and by somebody');
	perform pg_temp.ts_is('4: somebody names it', public.qorpera_name_thread_database(pg_temp.clp_company(), ' shop_db ', 'Olga')::text, '{}');
	perform pg_temp.base_assert(pg_temp.nd_names('shop_db') like '55000%shop\_db is named already%', '4: once');
	perform pg_temp.ts_is('5: what stands already goes on without it, and can be asked for', (select string_agg(still.app || ' ' || still.database, ', ') from public.qorpera_threads_previews_still_without(pg_temp.clp_company()) as still), 'shop shop_db');
	perform pg_temp.ts_is('5: then it is read', pg_temp.nd_reads('shop', 102, v_own) || ' ' || pg_temp.pv_card('previewWithoutDatabase'), '{"reads": "shop_db", "notNamed": null} none absent');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_threads_previews_still_without(pg_temp.clp_company())), '5: and once it is built anew it is on that list no more');
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_get_surface_workspace(%L)', v_surface)) -> 'previewState';
	perform pg_temp.ts_is('5: and nothing is missing any more', coalesce(v #>> '{primary,startedWithoutDatabase}', 'nothing'), 'nothing');

	perform pg_temp.nd_links('shop', 'till_db');
	perform pg_temp.ts_is('6: one that is linked later is another one', pg_temp.nd_reads('shop', 102, v_own), '{"reads": null, "notNamed": "till_db"} till_db');
	perform public.qorpera_thread_databases_looked_at(); perform public.qorpera_thread_databases_looked_at();
	perform pg_temp.ts_is('6: and waits beside the first, which an app still has', pg_temp.nd_kept(), 'shop_db Olga, till_db nobody');
	perform pg_temp.nd_links('portal', null);
	perform public.qorpera_thread_databases_looked_at();
	perform pg_temp.ts_is('7: one that no app has falls out', pg_temp.nd_kept(), 'till_db nobody');
	perform pg_temp.nd_links('shop', 'shop_db');
	perform pg_temp.ts_is('7: and is not read when it comes back', pg_temp.nd_reads('shop', 102, v_own), '{"reads": null, "notNamed": "shop_db"} shop_db');
	perform pg_temp.nd_links('shop', null);
	perform pg_temp.ts_is('7: an app without one reads none, and lacks none', pg_temp.nd_reads('shop', 102, v_own), '{"reads": null, "notNamed": null} none');

	perform pg_temp.nd_links('shop', 'shop_db'); perform pg_temp.nd_registers('shop', 102, v_own);
	perform pg_temp.tr_tries(v_hand_in.session_id, 'passed', 'I saw it.'); perform pg_temp.tr_committed();
	v_binding := pg_temp.tr_starts();
	perform pg_temp.ts_is('8: the thread reads it in its turn', pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') #>> '{handIns,0,previewWithoutDatabase}', 'shop_db');
end $$;
rollback to savepoint nd_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins; v_own uuid; v_ordinary uuid; v_before bigint; v_was constant text := 'deploymentId deploymentState kind siteId slug state versionId versionNumber none';
begin
	perform pg_temp.pv_app('shop'); perform pg_temp.nd_links('shop', 'shop_db');
	v_ordinary := pg_temp.pv_preview('shop', '1');
	perform pg_temp.ts_is('12: where no thread has handed anything in, an older program gets the answer it got', pg_temp.nd_old('shop', 101, v_ordinary), v_was);
	v_hand_in := pg_temp.pv_hands_in('2');
	v_own := pg_temp.pv_preview('shop', '2', array[v_hand_in.change_id]);
	v_before := (select count(*) from public.qorpera_company_site_deployments);
	perform pg_temp.ts_is('12: a hand-in whose database nobody has named is not built by a program that does not know the rule', pg_temp.nd_old('shop', 102, v_own),
		'55000 This preview cannot be built here yet. The program on this machine does not know which databases the preview of an agent''s work may read, and nobody has named shop_db for agents');
	perform pg_temp.base_assert((select count(*) from public.qorpera_company_site_deployments) = v_before, '12: and leaves nothing behind');
	perform pg_temp.ts_is('12: an ordinary preview of the same app is', pg_temp.nd_old('shop', 103, v_ordinary), v_was);
	perform pg_temp.ts_is('12: and what goes live', pg_temp.nd_old('shop', 102, v_own, true), v_was);
	perform pg_temp.ts_is('12: and a page without a program, which signs in nowhere', pg_temp.nd_old('shop', 104, v_own, false, 'static'), v_was);
	perform pg_temp.ts_is('12: of which nothing is said to one that knows the rule either', pg_temp.nd_reads('shop', 104, v_own, false, 'static'), 'absent none');
	perform pg_temp.ts_is('12: one that knows it is told', pg_temp.nd_reads('shop', 102, v_own), '{"reads": null, "notNamed": "shop_db"} shop_db');
	perform pg_temp.nd_links('shop', null);
	perform pg_temp.ts_is('12: a hand-in of an app without a database is built as it was, and nothing old is said of it', pg_temp.nd_old('shop', 102, v_own), v_was);
	perform pg_temp.nd_links('shop', 'shop_db'); perform pg_temp.nd_registers('shop', 102, v_own);
	perform public.qorpera_name_thread_database(pg_temp.clp_company(), 'shop_db', 'Olga');
	perform pg_temp.ts_is('12: and with one that somebody has named', pg_temp.nd_old('shop', 102, v_own), v_was);
	perform pg_temp.ts_is('12: the settings say that there is a rule', pg_temp.cis_service(format('select public.qorpera_surface_site_runtime_config(%L)', v_hand_in.surface_id)) ->> 'threadDatabaseRule', 'true');
end $$;
rollback to savepoint nd_ready;

do $$
begin
	perform pg_temp.pv_app('shop'); perform pg_temp.pv_app('portal');
	update public.qorpera_fill_places_companies set threads_from = null where profile_id = pg_temp.clp_company();
	perform pg_temp.nd_links('shop', 'shop_db'); perform pg_temp.nd_links('portal', 'shop_db');
	insert into public.qorpera_thread_databases(profile_id, database, named_at, named_by) values (pg_temp.clp_company(), 'old_db', clock_timestamp(), 'Somebody before');
	perform pg_temp.base_assert(pg_temp.nd_names('shop_db') like '55000%Threads are not on in this company%', '9: one at a time only once threads are on');
	perform public.qorpera_switch_threads_on(pg_temp.clp_company(), public.qorpera_threads_secret_names(pg_temp.clp_company()), 'Dana', array['shop_db', 'shop_db']);
	perform pg_temp.ts_is('9: who switches them on has named what they read, and nothing from before counts', pg_temp.nd_kept(), 'shop_db Dana');
	perform pg_temp.cis_claim('sessions');
	perform pg_temp.nd_links('portal', 'till_db');
	perform pg_temp.cis_claim('sessions');
	perform pg_temp.ts_is('10: the pass sees what is linked later', pg_temp.nd_kept(), 'shop_db Dana, till_db nobody');
end $$;
rollback to savepoint nd_ready;

do $$
declare v_role text; v_call text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		foreach v_call in array array['qorpera_threads_databases_not_named(uuid)', 'qorpera_name_thread_database(uuid,text,text)', 'qorpera_thread_databases_looked_at()', 'qorpera_surface_preview_without_database(uuid)', 'qorpera_threads_previews_still_without(uuid)', 'qorpera_thread_preview_without_database(public.qorpera_thread_hand_ins)'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.' || v_call, 'execute'), '11: ' || v_role || ' may call ' || v_call); end loop;
		perform pg_temp.base_assert(not has_table_privilege(v_role, 'public.qorpera_thread_databases', 'select, insert, update, delete'), '11: ' || v_role || ' reaches the list');
	end loop;
	perform pg_temp.base_assert((select count(*) = 1 from pg_proc where proname = 'qorpera_surface_site_deployment_register') and has_function_privilege('service_role', 'public.qorpera_surface_site_deployment_register(uuid,text,text,jsonb,integer,bigint,boolean,boolean,text,text,text,text,integer,text,integer,integer,numeric,text,jsonb,boolean,boolean)', 'execute')
		and not exists (select 1 from unnest(array['anon', 'authenticated', 'qorpera_secret_broker']) as other(role) where has_function_privilege(other.role, 'public.qorpera_surface_site_deployment_register(uuid,text,text,jsonb,integer,bigint,boolean,boolean,text,text,text,text,integer,text,integer,integer,numeric,text,jsonb,boolean,boolean)', 'execute')), '11: the registration is called by whom it was');
	perform pg_temp.base_assert((select relrowsecurity from pg_class where oid = 'public.qorpera_thread_databases'::regclass), '11: and it has its guard');
end $$;
rollback;
