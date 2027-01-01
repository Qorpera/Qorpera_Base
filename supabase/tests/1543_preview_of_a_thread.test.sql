-- @fixture 1523_thread_secrets.test.sql until "savepoint ts_ready;"
create function pg_temp.pv_vault(p_call text) returns text language plpgsql as $$
declare v_self constant text := session_user; v text;
begin
	perform set_config('session_authorization', 'qorpera_secret_broker', true);
	begin execute 'select (' || p_call || ')::text' into v; exception when others then v := sqlstate || ' ' || sqlerrm; end;
	perform set_config('session_authorization', v_self, true);
	return v;
end $$;
create function pg_temp.pv_site(p_thing text) returns uuid language sql as $$
	select site_id from public.qorpera_surfaces where profile_id = pg_temp.clp_company() and slug = p_thing
$$;
create function pg_temp.pv_app(p_thing text) returns void language plpgsql as $$
declare v_site uuid := coalesce(pg_temp.pv_site(p_thing), extensions.gen_random_uuid());
begin
	if not exists (select 1 from public.qorpera_cloud_secret_broker_authorities where profile_id = pg_temp.clp_company() and capability_sha256 = repeat('7', 64)) then
		perform pg_temp.st_secret();
		set local session_replication_role = replica;
		delete from public.qorpera_cloud_secret_versions where secret_id = '14810000-0000-4000-8000-000000000071';
		delete from public.qorpera_cloud_secrets where id = '14810000-0000-4000-8000-000000000071';
	end if;
	set local session_replication_role = replica;
	insert into public.qorpera_company_sites(id, profile_id, environment_id, slug, title, source_path, kind, code_owner, code_name, deployment_kind)
	values (v_site, pg_temp.clp_company(), pg_temp.cwf_environment(), 'bike-' || p_thing, 'Bikes', 'code/example/' || p_thing, 'files', 'example', p_thing, 'server') on conflict (id) do nothing;
	update public.qorpera_surfaces set site_id = v_site where profile_id = pg_temp.clp_company() and slug = p_thing;
	update public.qorpera_coding_executors set nas_machine_id_sha256 = repeat('d', 64) where environment_id = pg_temp.cwf_environment() and owner = 'exec-1461';
	set local session_replication_role = origin;
end $$;
create function pg_temp.pv_given(p_n text, p_thing text, p_env text, p_scope text default 'runtime') returns void language sql as $$
	insert into public.qorpera_app_secret_grants(profile_id, environment_id, secret_id, site_id, scope, target_env, issued_by_user_id, created_at)
	select pg_temp.clp_company(), pg_temp.cwf_environment(), ('15230000-0000-4000-8000-0000000000' || p_n)::uuid, pg_temp.pv_site(p_thing), p_scope, p_env, member.user_id, clock_timestamp()
	from public.qorpera_profile_members as member where member.profile_id = pg_temp.clp_company() and member.role = 'owner' order by member.user_id limit 1
$$;
create function pg_temp.pv_preview(p_thing text, p_n text, p_changes uuid[] default '{}', p_status text default 'building') returns uuid language sql as $$
	insert into public.qorpera_surface_previews(profile_id, surface_id, composition_key, short_host_id, base_sha, selected_change_ids, status, created_at, updated_at)
	select pg_temp.clp_company(), id, 'key ' || p_n, lpad(p_n, 8, 'a'), repeat('1', 40), p_changes, p_status, clock_timestamp(), clock_timestamp()
	from public.qorpera_surfaces where profile_id = pg_temp.clp_company() and slug = p_thing returning id
$$;
-- WHY: the title is the one the executor gives, so that the tie is the one it makes.
create function pg_temp.pv_deployed(p_thing text, p_n integer, p_preview uuid default null, p_title text default null, p_live boolean default false) returns uuid language sql as $$
	select (pg_temp.cis_service(format('select public.qorpera_surface_site_deployment_register(p_surface_id => %L, p_tree_sha => %L, p_manifest_sha256 => %L, p_manifest_json => ''{}'', p_file_count => 0, p_total_bytes => 0, p_title => %L, p_kind => ''server'',
		p_oci_image_ref => %L, p_app_port => 3000, p_check_public_promote => %L)', (select id from public.qorpera_surfaces where profile_id = pg_temp.clp_company() and slug = p_thing), lpad(p_n::text, 40, '0'), lpad(p_n::text, 64, '0'),
		coalesce(p_title, (select 'Preview ' || short_host_id from public.qorpera_surface_previews where id = p_preview)), '127.0.0.1:5000/apps/bikes@sha256:' || lpad(p_n::text, 64, '0'), p_live)) ->> 'deploymentId')::uuid
$$;
create function pg_temp.pv_stands(p_preview uuid, p_deployment uuid) returns void language sql as $$
	update public.qorpera_surface_previews set status = 'ready', site_version_id = (select version_id from public.qorpera_company_site_deployments where id = p_deployment), updated_at = clock_timestamp() where id = p_preview
$$;
create function pg_temp.pv_starts(p_deployment uuid, p_env text default 'dev', p_scope text default 'runtime') returns text language plpgsql as $$
declare v text;
begin
	v := pg_temp.pv_vault(format('public.qorpera_authorize_app_secrets(%L, %L, %L, %L, %L, ''exec-1461'', %L, %L)', (select id from public.qorpera_cloud_secret_broker_authorities where profile_id = pg_temp.clp_company()),
		repeat('7', 64), (select site_id from public.qorpera_company_site_deployments where id = p_deployment), p_scope, p_env, repeat('d', 64), p_deployment));
	if v like '{%' then select coalesce(string_agg(entry.value ->> 'name', ' ' order by entry.value ->> 'name'), 'none') into v from jsonb_array_elements(v::jsonb -> 'secrets') as entry(value); end if;
	return v || ' without ' || coalesce((select array_to_string(secrets_not_released, ' ') from public.qorpera_company_site_deployments where id = p_deployment), 'nothing missing');
end $$;
create function pg_temp.pv_card(p_key text) returns text language sql as $$
	select coalesce((pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id)) #> '{handIns,0}' -> p_key)::text, 'absent')
$$;
create function pg_temp.pv_says(p_session uuid, p_checks jsonb) returns text language sql as $$
	select pg_temp.cis_service_error(format('select public.qorpera_native_surface_report_progress(%L, %L, %L, null, null, %L)', pg_temp.clp_company(), p_session, (pg_temp.cis_session(p_session)).lease_token, p_checks))
$$;
create function pg_temp.pv_untried(p_part text, p_needs text, p_saw text default 'I chose a time and it was kept.') returns jsonb language sql as $$
	select jsonb_build_object('status', 'skipped', 'summary', p_saw, 'untried', jsonb_build_array(jsonb_build_object('part', p_part, 'needs', p_needs)))
$$;
create function pg_temp.pv_hands_in(p_head text, p_says text default 'One can pay for a repair.') returns public.qorpera_thread_hand_ins language plpgsql as $$
declare v_binding jsonb;
begin
	update public.qorpera_threads set rests_until = null where rests_until is not null;
	v_binding := pg_temp.tr_starts();
	perform pg_temp.tr_hands(v_binding, 'shop', p_head, p_says);
	perform pg_temp.base_assert(pg_temp.tr_over(v_binding) = 'trying', 'it is tried');
	return pg_temp.tr_hand_in('shop');
end $$;
create function pg_temp.pv_anew(p_n text) returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	insert into public.qorpera_cloud_secret_versions(secret_id, version, broker_authority_id, key_id, encrypted_envelope, envelope_sha256, created_by_user_id, created_at)
	select secret_id, 2, broker_authority_id, key_id, convert_to('anew', 'UTF8'), encode(extensions.digest(convert_to('anew', 'UTF8'), 'sha256'), 'hex'), created_by_user_id, clock_timestamp() from public.qorpera_cloud_secret_versions where right(secret_id::text, 2) = p_n;
	update public.qorpera_cloud_secrets set current_version = 2 where right(id::text, 2) = p_n;
	set local session_replication_role = origin;
end $$;
savepoint pv_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins; v_own uuid; v_first uuid; v_ordinary uuid; v_other uuid; v_change uuid; v_untied uuid; v jsonb;
begin
	perform pg_temp.pv_app('shop'); perform pg_temp.pv_app('portal');
	perform pg_temp.ts_secret('31', null, 'stripe_key'); perform pg_temp.ts_secret('32', null, 'mail_key'); perform pg_temp.ts_secret('33', null, 'live_key'); perform pg_temp.ts_secret('37', null, 'build_key');
	perform pg_temp.pv_given('31', 'shop', 'dev'); perform pg_temp.pv_given('32', 'shop', 'dev'); perform pg_temp.pv_given('33', 'shop', 'prod'); perform pg_temp.pv_given('32', 'portal', 'dev'); perform pg_temp.pv_given('37', 'shop', 'dev', 'build');
	perform pg_temp.ts_is('1: where no thread has handed anything in, a preview has what it had', pg_temp.pv_starts(pg_temp.pv_deployed('shop', 101, pg_temp.pv_preview('shop', '1', array[extensions.gen_random_uuid()]))), 'MAIL_KEY STRIPE_KEY without nothing missing');

	v_hand_in := pg_temp.pv_hands_in('2');
	v_own := pg_temp.pv_preview('shop', '2', array[v_hand_in.change_id]);
	v_first := pg_temp.pv_deployed('shop', 102, v_own);
	perform pg_temp.ts_is('2: the preview of a hand-in starts without what nobody has released', pg_temp.pv_starts(v_first), 'none without MAIL_KEY STRIPE_KEY');
	perform pg_temp.base_assert(not exists (select 1 from public.qorpera_cloud_secret_audit_events where event_type = 'app_secret_used' and created_at > (select created_at from public.qorpera_company_site_deployments where id = v_first)), '2: and that is not written down as used');
	perform pg_temp.ts_is('2: nor is anything built into it', pg_temp.pv_starts(v_first, 'dev', 'build'), 'none without MAIL_KEY STRIPE_KEY');
	perform pg_temp.pv_stands(v_own, v_first);
	perform pg_temp.ts_is('3: the card says so', pg_temp.pv_card('previewWithout'), '["MAIL_KEY", "STRIPE_KEY"]');
	perform public.qorpera_thread_secrets_looked_at();
	perform pg_temp.ts_is('4: what a preview would get is on the list that is read', array_to_string(public.qorpera_threads_secrets_not_released(pg_temp.clp_company()), ' '), 'BUILD_KEY MAIL_KEY STRIPE_KEY');
	perform public.qorpera_release_thread_secret(pg_temp.clp_company(), 'STRIPE_KEY', 'Olga'); perform public.qorpera_release_thread_secret(pg_temp.clp_company(), 'BUILD_KEY', 'Olga');
	perform pg_temp.ts_is('4: what is released is given', pg_temp.pv_starts(v_first, 'dev', 'build') || ' | ' || pg_temp.pv_starts(v_first) || ' | ' || pg_temp.pv_card('previewWithout'), 'BUILD_KEY without MAIL_KEY STRIPE_KEY | STRIPE_KEY without MAIL_KEY | ["MAIL_KEY"]');
	perform pg_temp.pv_anew('31');
	perform pg_temp.ts_is('4: but not another value behind it', pg_temp.pv_starts(v_first), 'none without MAIL_KEY STRIPE_KEY');
	perform public.qorpera_release_thread_secret(pg_temp.clp_company(), 'STRIPE_KEY', 'Olga'); perform public.qorpera_release_thread_secret(pg_temp.clp_company(), 'MAIL_KEY', 'Olga');
	perform pg_temp.ts_is('4: with everything released nothing is said', pg_temp.pv_starts(v_first) || ' | ' || pg_temp.pv_card('previewWithout'), 'MAIL_KEY STRIPE_KEY without nothing missing | absent');
	delete from public.qorpera_thread_secrets;

	v_change := extensions.gen_random_uuid();
	set local session_replication_role = replica;
	insert into public.qorpera_surface_changes select (jsonb_populate_record(change, jsonb_build_object('id', v_change, 'session_id', extensions.gen_random_uuid(), 'seq', 1, 'head_sha', repeat('9', 40)))).* from public.qorpera_surface_changes as change where change.id = v_hand_in.change_id;
	set local session_replication_role = origin;
	v_ordinary := pg_temp.pv_preview('shop', '3', array[v_change]);
	perform pg_temp.base_assert(exists (select 1 from public.qorpera_surface_previews where status = 'composing' and v_hand_in.change_id = any (selected_change_ids)), '5: one of the hand-in is on its way');
	v_other := pg_temp.pv_deployed('shop', 103, v_ordinary);
	perform pg_temp.ts_is('5: the preview of an ordinary session has what it had, whatever else is built', pg_temp.pv_starts(v_other) || ' | ' || pg_temp.pv_starts(v_other, 'dev', 'build'), 'MAIL_KEY STRIPE_KEY without nothing missing | BUILD_KEY without nothing missing');
	update public.qorpera_surface_previews set selected_change_ids = array[v_change, v_hand_in.change_id] where id = v_ordinary;
	perform pg_temp.ts_is('5: not when a hand-in is shown together with it', pg_temp.pv_starts(v_other), 'none without MAIL_KEY STRIPE_KEY');
	update public.qorpera_surface_previews set selected_change_ids = array[v_change, extensions.gen_random_uuid()] where id = v_ordinary;
	perform pg_temp.ts_is('5: nor with a change nobody knows any more', pg_temp.pv_starts(v_other), 'none without MAIL_KEY STRIPE_KEY');
	update public.qorpera_surface_previews set selected_change_ids = array[v_change] where id = v_ordinary;
	perform pg_temp.base_assert(pg_temp.pv_deployed('shop', 102, v_ordinary) = v_first, '5: the same work is the same deployment');
	perform pg_temp.base_assert((select preview_ids @> array[v_own, v_ordinary] and cardinality(preview_ids) = 2 from public.qorpera_company_site_deployments where id = v_first), '5: one deployment can run for two');
	perform pg_temp.ts_is('5: and then a hand-in among them decides', pg_temp.pv_starts(v_first), 'none without MAIL_KEY STRIPE_KEY');

	v_untied := pg_temp.pv_deployed('shop', 104, null, 'Nobody knows for what');
	perform pg_temp.ts_is('6: of what belongs to no preview nobody knows whose it is, while a thread has open work there', pg_temp.pv_starts(v_untied), 'none without MAIL_KEY STRIPE_KEY');
	perform pg_temp.pv_deployed('shop', 104, null, (select 'Preview ' || short_host_id from public.qorpera_surface_previews where id = v_ordinary), true);
	perform pg_temp.ts_is('6: and a title somebody wrote for what goes live ties it to none', pg_temp.pv_starts(v_untied), 'none without MAIL_KEY STRIPE_KEY');
	perform pg_temp.pv_deployed('shop', 103, null, 'Nobody knows for what');
	perform pg_temp.ts_is('6: what was tied once is not when it is registered for nobody knows what', pg_temp.pv_starts(v_other), 'none without MAIL_KEY STRIPE_KEY');
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set status = 'merged' where id = v_hand_in.change_id;
	set local session_replication_role = origin;
	perform pg_temp.ts_is('7: what has landed has had its yes', pg_temp.pv_starts(v_first) || ' | ' || pg_temp.pv_starts(v_untied), 'MAIL_KEY STRIPE_KEY without nothing missing | MAIL_KEY STRIPE_KEY without nothing missing');
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set status = 'reverted', resolved_at = '2020-01-01' where id = v_hand_in.change_id;
	set local session_replication_role = origin;
	perform pg_temp.ts_is('7: and what was taken back has none any more', pg_temp.pv_starts(v_first) || ' | ' || pg_temp.pv_starts(v_untied), 'none without MAIL_KEY STRIPE_KEY | none without MAIL_KEY STRIPE_KEY');
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set status = 'discarded', resolved_at = clock_timestamp() where id = v_hand_in.change_id;
	set local session_replication_role = origin;
	perform pg_temp.ts_is('7: nor what was dropped, also while it ran', pg_temp.pv_starts(v_first) || ' | ' || pg_temp.pv_starts(v_untied), 'none without MAIL_KEY STRIPE_KEY | none without MAIL_KEY STRIPE_KEY');
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set resolved_at = (select created_at from public.qorpera_company_site_deployments where id = v_untied) where id = v_hand_in.change_id;
	perform pg_temp.ts_is('7: dropped in the same moment it was made, nobody knows which came first', pg_temp.pv_starts(v_untied), 'none without MAIL_KEY STRIPE_KEY');
	update public.qorpera_surface_changes set resolved_at = null where id = v_hand_in.change_id;
	perform pg_temp.ts_is('7: nor when it was dropped at a time nobody wrote down', pg_temp.pv_starts(v_untied), 'none without MAIL_KEY STRIPE_KEY');
	update public.qorpera_surface_changes set resolved_at = (select created_at - interval '1 microsecond' from public.qorpera_company_site_deployments where id = v_untied) where id = v_hand_in.change_id;
	perform pg_temp.ts_is('7: the moment before is before', pg_temp.pv_starts(v_untied), 'MAIL_KEY STRIPE_KEY without nothing missing');
	set local session_replication_role = origin;
	perform pg_temp.ts_is('7: what is made after that runs something else', pg_temp.pv_starts(pg_temp.pv_deployed('shop', 106, null, 'Nobody knows for what')), 'MAIL_KEY STRIPE_KEY without nothing missing');
	perform pg_temp.base_assert(public.qorpera_runs_a_threads_work(pg_temp.pv_site('shop'), null) and not public.qorpera_runs_a_threads_work(pg_temp.pv_site('portal'), null), '7: and of a build without a deployment nobody knows even that');
	perform pg_temp.ts_is('7: what goes live gets its own, as before', pg_temp.pv_starts(v_first, 'prod'), 'LIVE_KEY without MAIL_KEY STRIPE_KEY');
	perform pg_temp.ts_is('7: and the app no thread has touched', pg_temp.pv_starts(pg_temp.pv_deployed('portal', 105)), 'MAIL_KEY without nothing missing');
end $$;
rollback to savepoint pv_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins; v_surface uuid; v jsonb; v_preview uuid; v_deployment uuid;
begin
	perform pg_temp.pv_app('shop');
	perform pg_temp.ts_secret('31', null, 'stripe_key'); perform pg_temp.pv_given('31', 'shop', 'dev');
	v_hand_in := pg_temp.pv_hands_in('2');
	v_surface := v_hand_in.surface_id;
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_preview_selection(%L, %L)', v_surface, array[v_hand_in.change_id]));
	perform pg_temp.ts_is('8: a preview that is not there yet says nothing of it', coalesce(v #>> '{primary,previewId}', 'none') || coalesce(v #>> '{primary,startedWithout}', ' nothing'), coalesce(v #>> '{primary,previewId}', 'some') || ' nothing');
	v_preview := (v #>> '{primary,previewId}')::uuid;
	update public.qorpera_surface_previews set status = 'building' where id = v_preview;
	v_deployment := pg_temp.pv_deployed('shop', 101, v_preview); perform pg_temp.pv_starts(v_deployment); perform pg_temp.pv_stands(v_preview, v_deployment);
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_get_surface_workspace(%L)', v_surface)) -> 'previewState';
	perform pg_temp.ts_is('8: whoever opens a preview reads what it started without', (v #>> '{primary,previewId}') || ' ' || (v #>> '{primary,startedWithout}'), v_preview || ' ["STRIPE_KEY"]');
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_set_preview_selection(%L, %L)', v_surface, array[v_hand_in.change_id]));
	perform pg_temp.ts_is('8: also when it is chosen', v #>> '{primary,startedWithout}', '["STRIPE_KEY"]');
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_select_surface_track_preview(%L, %L)', v_surface, v_hand_in.session_id));
	perform pg_temp.base_assert(v::text like '%"startedWithout": ["STRIPE\_KEY"]%' or v #>> '{primary,previewId}' <> v_preview::text, '8: and by its session: ' || v::text);
	update public.qorpera_surface_previews set requested_by_user_id = pg_temp.cis_dana() where id = v_preview;
	perform pg_temp.pv_preview('shop', '9', '{}', 'failed');
	v := public.qorpera_surface_preview_kept_frame((select failed from public.qorpera_surface_previews as failed where failed.status = 'failed' and failed.composition_key = 'key 9'), pg_temp.cis_dana(), (select site from public.qorpera_company_sites as site where site.id = pg_temp.pv_site('shop')));
	perform pg_temp.ts_is('8: nor does the last good one that is shown instead keep it back', coalesce(v ->> 'startedWithout', 'nothing'), case when v is null then 'a frame' else '["STRIPE_KEY"]' end);
	perform public.qorpera_thread_secrets_looked_at(); perform public.qorpera_release_thread_secret(pg_temp.clp_company(), 'STRIPE_KEY', 'Olga'); perform pg_temp.pv_starts(v_deployment);
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_get_surface_workspace(%L)', v_surface)) -> 'previewState';
	perform pg_temp.ts_is('8: and nothing once it has everything', coalesce(v #>> '{primary,startedWithout}', 'nothing'), 'nothing');
end $$;
rollback to savepoint pv_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins; v_stranger uuid; v_turn jsonb; v_last bigint; v_entry public.qorpera_to_prove; v jsonb;
begin
	perform pg_temp.pv_app('shop'); perform pg_temp.pv_app('portal');
	perform pg_temp.ts_secret('31', null, 'stripe_key'); perform pg_temp.pv_given('31', 'shop', 'prod');
	perform pg_temp.ts_secret('34', null, 'maps_key', array[(select public.qorpera_thread_repository_name(surface) from public.qorpera_surfaces as surface where surface.profile_id = pg_temp.clp_company() and surface.slug = 'shop')]);
	perform pg_temp.ts_secret('35', null, 'other_key'); perform pg_temp.pv_given('35', 'portal', 'prod'); perform pg_temp.ts_secret('36', pg_temp.cis_dana(), 'personal_key');
	v_hand_in := pg_temp.pv_hands_in('2');
	v_last := pg_temp.tr_last();
	v_stranger := (pg_temp.st_stranger(v_hand_in.session_id)).id;
	update public.qorpera_threads set rests_until = clock_timestamp() + interval '1 day', due = null, due_at = null, due_binding = null;
	v_turn := pg_temp.cis_turn(v_stranger);
	v := pg_temp.st_read(v_stranger) -> 'toProve';
	perform pg_temp.ts_is('9: the stranger hears which keys the thing has, and none of anybody else''s', v ->> 'kind' || ' ' || (v -> 'keys')::text, 'stranger ["MAPS_KEY", "STRIPE_KEY"]');
	perform pg_temp.base_assert(pg_temp.pv_says(v_stranger, pg_temp.pv_untried('the payment', 'OTHER_KEY')) like '22023%OTHER\_KEY is no secret of this app%', '9: another name hides nothing');
	perform pg_temp.base_assert(pg_temp.pv_says(v_stranger, pg_temp.pv_untried('the payment', 'PERSONAL_KEY')) like '22023%PERSONAL\_KEY is no secret of this app%', '9: nor does a member''s own');
	perform pg_temp.base_assert((select bool_and(pg_temp.pv_says(v_stranger, known.v) like '22023%What could not be tried%') from (values (pg_temp.pv_untried('the payment', 'STRIPE_KEY') || '{"status":"passed"}'), (pg_temp.pv_untried('the payment', 'STRIPE_KEY') || '{"status":"failed"}'),
			(pg_temp.pv_untried('the payment', 'STRIPE_KEY', ' ')), (pg_temp.pv_untried(repeat('a', 81), 'STRIPE_KEY')), (pg_temp.pv_untried(' ', 'STRIPE_KEY')), (pg_temp.pv_untried(E'the\npayment', 'STRIPE_KEY')), (pg_temp.pv_untried('the payment', 'STRIPE_KEY') || '{"untried":[]}'),
			(pg_temp.pv_untried('the payment', 'STRIPE_KEY') || '{"untried":"STRIPE_KEY"}'), (pg_temp.pv_untried('the payment', 'STRIPE_KEY') || '{"untried":["STRIPE_KEY"]}'), (pg_temp.pv_untried('the payment', 'STRIPE_KEY') || '{"untried":[{"part":"the payment"}]}'),
			(pg_temp.pv_untried('the payment', 'STRIPE_KEY') || '{"untried":[{"part":"the payment","needs":"STRIPE_KEY","more":1}]}'),
			(pg_temp.pv_untried('the payment', 'STRIPE_KEY') || jsonb_build_object('untried', (select jsonb_agg(jsonb_build_object('part', 'part ' || n, 'needs', 'STRIPE_KEY')) from generate_series(1, 5) as n)))) as known(v)), '9: and only the form is taken that says what and why');
	perform pg_temp.ts_is('9: this is taken', pg_temp.pv_says(v_stranger, jsonb_set(pg_temp.pv_untried('the payment', 'STRIPE_KEY'), '{untried,1}', '{"part":"the map","needs":"MAPS_KEY"}')), 'ok');
	perform pg_temp.cis_done(v_turn, '1'); perform pg_temp.tr_committed();
	update public.qorpera_threads set rests_until = null;

	v_hand_in := pg_temp.tr_hand_in('shop');
	perform pg_temp.ts_is('10: it goes on to a person', v_hand_in.state || ' ' || (pg_temp.cis_session(v_hand_in.session_id)).state || ' ' || pg_temp.tr_words(1, v_last), 'waiting ready untried');
	perform pg_temp.ts_is('10: with what could not be tried, and why, in its words', v_hand_in.last_word, '"Work 2" waits for a member''s yes. A stranger could not try the payment (needs STRIPE_KEY), the map (needs MAPS_KEY). Everything else works: I chose a time and it was kept.');
	perform pg_temp.ts_is('10: and on its card', pg_temp.pv_card('untried') || pg_temp.pv_card('tried') || pg_temp.pv_card('mayDecide'),
		'{"saw": "I chose a time and it was kept.", "parts": [{"part": "the payment", "needs": "STRIPE_KEY"}, {"part": "the map", "needs": "MAPS_KEY"}]}nulltrue');
	select entry.* into v_entry from public.qorpera_to_prove as entry where entry.id = (pg_temp.cis_session(v_hand_in.session_id)).to_prove_id;
	perform pg_temp.base_assert(v_entry.place = 'drawer' and v_entry.ended_as is null and v_entry.fails = 0 and v_entry.last_seen like 'Nobody could try the payment (needs STRIPE\_KEY), the map (needs MAPS\_KEY). I chose%', '11: its sentence has neither come true nor failed: ' || to_jsonb(v_entry)::text);
	perform pg_temp.base_assert(v_hand_in.held = '[]' and public.qorpera_to_prove_nobody_tried(v_hand_in.session_id) and not (pg_temp.cis_session(v_hand_in.session_id)).verification_passed, '11: and it holds nothing that was seen to work');
	perform pg_temp.base_assert(pg_temp.tr_quiet(), '11: nobody else is set to work by it');

	update public.qorpera_surfaces set applies_directly = true where id = v_hand_in.surface_id;
	update public.qorpera_surface_sessions set applies_directly = true where id = v_hand_in.session_id;
	perform public.qorpera_surface_finish_verified_session(pg_temp.cis_session(v_hand_in.session_id), 'Done.');
	perform pg_temp.tr_committed();
	perform pg_temp.base_assert((pg_temp.tr_hand_in('shop')).state = 'waiting' and not exists (select 1 from public.qorpera_surface_jobs where kind = 'land_change'), '12: without a person it does not go live, also where others do');
	update public.qorpera_surfaces set applies_directly = false where id = v_hand_in.surface_id;
	update public.qorpera_surface_sessions set applies_directly = false where id = v_hand_in.session_id;

	perform pg_temp.tr_dana(format('select public.qorpera_write_in_thread(%L, %L, ''Also on a phone, please.'')', (pg_temp.tr_thread()).id, extensions.gen_random_uuid()));
	perform pg_temp.pv_hands_in('3');
	perform pg_temp.ts_is('13: a newer version is tried anew and carries nothing of it', pg_temp.pv_card('untried') || ' ' || (select untried::text from public.qorpera_to_prove_hand_ins where session_id = v_hand_in.session_id), 'absent false');
	perform pg_temp.tr_tries(v_hand_in.session_id, 'passed', 'I paid.'); perform pg_temp.tr_committed();
	v_hand_in := pg_temp.tr_hand_in('shop');
	perform pg_temp.ts_is('13: and when it works, that is said', v_hand_in.last_word || ' ' || jsonb_array_length(v_hand_in.held), '"Work 3" waits for a member''s yes. A stranger tried it, and it works: I paid. 1');
end $$;
rollback to savepoint pv_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins; v_stranger uuid; v_turn jsonb;
begin
	perform pg_temp.pv_app('shop');
	perform pg_temp.ts_secret('31', null, 'stripe_key'); perform pg_temp.pv_given('31', 'shop', 'prod');
	v_hand_in := pg_temp.pv_hands_in('2');
	perform pg_temp.tr_tries(v_hand_in.session_id, 'failed', 'The button does nothing.'); perform pg_temp.tr_committed();
	perform pg_temp.ts_is('13: what does not work comes back as before', (pg_temp.tr_hand_in('shop')).state || pg_temp.pv_card('tried'), 'sent_back{"saw": "The button does nothing.", "worked": false}');
	v_hand_in := pg_temp.pv_hands_in('3');
	v_stranger := (pg_temp.st_stranger(v_hand_in.session_id)).id;
	update public.qorpera_threads set rests_until = clock_timestamp() + interval '1 day', due = null, due_at = null, due_binding = null;
	v_turn := pg_temp.cis_turn(v_stranger);
	perform pg_temp.ts_is('13: taken', pg_temp.pv_says(v_stranger, pg_temp.pv_untried('the payment', 'STRIPE_KEY')), 'ok');
	perform pg_temp.cis_done(v_turn, '1'); perform pg_temp.tr_committed();
	perform pg_temp.ts_is('13: an old no does not stand beside what could not be tried', (pg_temp.tr_hand_in('shop')).state || ' ' || pg_temp.pv_card('tried'), 'waiting null');
end $$;
rollback to savepoint pv_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins; v_stranger uuid; v_turn jsonb;
begin
	perform pg_temp.pv_app('shop');
	perform pg_temp.ts_secret('31', null, 'stripe_key'); perform pg_temp.pv_given('31', 'shop', 'prod');
	v_hand_in := pg_temp.pv_hands_in('2');
	v_stranger := (pg_temp.st_stranger(v_hand_in.session_id)).id;
	update public.qorpera_threads set rests_until = clock_timestamp() + interval '1 day', due = null, due_at = null, due_binding = null;
	v_turn := pg_temp.cis_turn(v_stranger);
	perform pg_temp.ts_is('14: taken', pg_temp.pv_says(v_stranger, pg_temp.pv_untried('the payment', 'STRIPE_KEY')), 'ok');
	set local session_replication_role = replica;
	update public.qorpera_app_secret_grants set status = 'revoked', revoked_at = clock_timestamp() where right(secret_id::text, 2) = '31';
	set local session_replication_role = origin;
	perform pg_temp.cis_done(v_turn, '1'); perform pg_temp.tr_committed();
	perform pg_temp.ts_is('14: a key the thing no longer has excuses nothing at the end either', (pg_temp.tr_hand_in('shop')).state || ' ' || pg_temp.pv_card('untried'), 'sent_back absent');
end $$;
rollback to savepoint pv_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins; v_session uuid; v_stranger uuid; v_turn jsonb;
begin
	perform pg_temp.pv_app('shop');
	perform pg_temp.ts_secret('31', null, 'stripe_key'); perform pg_temp.pv_given('31', 'shop', 'prod');
	v_hand_in := pg_temp.pv_hands_in('2');
	v_session := v_hand_in.session_id; v_stranger := (pg_temp.st_stranger(v_session)).id;
	update public.qorpera_threads set rests_until = clock_timestamp() + interval '1 day', due = null, due_at = null, due_binding = null;
	v_turn := pg_temp.cis_turn(v_stranger);
	set local session_replication_role = replica;
	update public.qorpera_thread_hand_ins set session_id = null where id = v_hand_in.id;
	set local session_replication_role = origin;
	perform pg_temp.ts_is('15: the stranger of an ordinary session hears of no keys', coalesce((pg_temp.st_read(v_stranger) -> 'toProve' -> 'keys')::text, 'absent'), 'absent');
	perform pg_temp.base_assert(pg_temp.pv_says(v_stranger, pg_temp.pv_untried('the payment', 'STRIPE_KEY')) like '22023%from a stranger who tries the work of a thread%', '15: and may not say it');
	perform pg_temp.ts_is('15: skipped alone stays what it was', pg_temp.pv_says(v_stranger, '{"status":"skipped","summary":"No."}'), 'ok');
end $$;
rollback to savepoint pv_ready;

do $$
declare v_hand_in public.qorpera_thread_hand_ins; v_surface public.qorpera_surfaces;
begin
	perform pg_temp.pv_app('shop');
	v_hand_in := pg_temp.pv_hands_in('2');
	perform pg_temp.tr_tries(v_hand_in.session_id, 'passed', 'I saw it.'); perform pg_temp.tr_committed();
	perform pg_temp.ts_is('16: of an app without secrets nothing is said', pg_temp.pv_card('liveGets'), 'absent');
	perform pg_temp.ts_secret('31', null, 'stripe_key'); perform pg_temp.ts_secret('32', null, 'mail_key'); perform pg_temp.ts_secret('33', null, 'dev_key');
	perform pg_temp.pv_given('31', 'shop', 'prod'); perform pg_temp.pv_given('33', 'shop', 'dev'); perform pg_temp.pv_given('33', 'shop', 'prod', 'build');
	set local session_replication_role = replica;
	update public.qorpera_cloud_secrets set created_by_user_id = (select issued_by_user_id from public.qorpera_app_secret_grants where right(secret_id::text, 2) = '31') where right(id::text, 2) = '32';
	set local session_replication_role = origin;
	perform pg_temp.cis_service(format('select public.qorpera_native_surface_configure_runtime(p_profile_id => %L, p_surface_id => %L, p_action => ''configure'', p_grant_secret_names => array[''mail_key''], p_redeploy => false)', pg_temp.clp_company(), v_hand_in.surface_id));
	perform pg_temp.ts_is('16: beside the yes stands what the live app gets, and who gave it', pg_temp.pv_card('liveGets'), format('{"secrets": [{"by": {"kind": "agent"}, "name": "MAIL_KEY"}, {"by": {"kind": "member", "name": %s}, "name": "STRIPE_KEY"}], "sameAsLastYes": false}',
		to_json(public.qorpera_threads_member_name(pg_temp.clp_company(), (select issued_by_user_id from public.qorpera_app_secret_grants where right(secret_id::text, 2) = '31')))));
	set local session_replication_role = replica;
	update public.qorpera_cloud_secret_audit_events set operation_id = 'surface_session_grant' where event_type = 'app_secret_agent_grant_issued';
	set local session_replication_role = origin;
	perform pg_temp.base_assert(pg_temp.pv_card('liveGets') like '%"by": {"kind": "session"}, "name": "MAIL\_KEY"%', '16: a coding session is told from an agent: ' || pg_temp.pv_card('liveGets'));
	select surface.* into v_surface from public.qorpera_surfaces as surface where surface.id = v_hand_in.surface_id;
	insert into public.qorpera_surface_jobs(profile_id, surface_id, session_id, kind, payload, status) values (pg_temp.clp_company(), v_surface.id, v_hand_in.session_id, 'land_change', '{"directApply":true}', 'completed');
	perform pg_temp.ts_is('17: what went live without a person is no yes', public.qorpera_surface_live_gets(v_surface) ->> 'sameAsLastYes', 'false');
	insert into public.qorpera_surface_jobs(profile_id, surface_id, session_id, kind, payload, status) values (pg_temp.clp_company(), v_surface.id, v_hand_in.session_id, 'land_change', '{}', 'completed');
	perform pg_temp.ts_is('17: after a yes it is the same', public.qorpera_surface_live_gets(v_surface) ->> 'sameAsLastYes', 'true');
	perform pg_temp.pv_anew('32');
	perform pg_temp.ts_is('17: until one has another value', public.qorpera_surface_live_gets(v_surface) ->> 'sameAsLastYes', 'false');
	insert into public.qorpera_surface_jobs(profile_id, surface_id, session_id, kind, payload, status) values (pg_temp.clp_company(), v_surface.id, v_hand_in.session_id, 'land_change', '{}', 'completed');
	perform pg_temp.ts_is('17: which the next yes has seen', public.qorpera_surface_live_gets(v_surface) ->> 'sameAsLastYes', 'true');
	update public.qorpera_app_secret_grants set status = 'revoked', revoked_at = clock_timestamp() where target_env = 'prod' and scope = 'runtime' and right(secret_id::text, 2) = '32';
	perform pg_temp.ts_is('17: until one is taken away', (public.qorpera_surface_live_gets(v_surface) #>> '{secrets,0,name}') || jsonb_array_length(public.qorpera_surface_live_gets(v_surface) -> 'secrets') || (public.qorpera_surface_live_gets(v_surface) ->> 'sameAsLastYes'), 'STRIPE_KEY1false');
	update public.qorpera_app_secret_grants set status = 'revoked', revoked_at = clock_timestamp() where target_env = 'prod' and scope = 'runtime' and right(secret_id::text, 2) = '31';
	perform pg_temp.ts_is('17: also when that was the last', public.qorpera_surface_live_gets(v_surface)::text, '{"secrets": [], "sameAsLastYes": false}');
	insert into public.qorpera_surface_jobs(profile_id, surface_id, session_id, kind, payload, status) values (pg_temp.clp_company(), v_surface.id, v_hand_in.session_id, 'land_change', '{}', 'completed');
	perform pg_temp.ts_is('17: and after the next yes there is nothing left to say', coalesce(public.qorpera_surface_live_gets(v_surface)::text, 'nothing'), 'nothing');
end $$;
rollback to savepoint pv_ready;

do $$
declare v_binding jsonb; v_hand_in public.qorpera_thread_hand_ins; v_first uuid; v_own uuid;
begin
	perform pg_temp.pv_app('shop');
	perform pg_temp.ts_secret('32', null, 'mail_key'); perform pg_temp.pv_given('32', 'shop', 'dev'); perform pg_temp.pv_given('32', 'shop', 'prod');
	v_hand_in := pg_temp.pv_hands_in('2');
	v_own := pg_temp.pv_preview('shop', '1', array[v_hand_in.change_id]); v_first := pg_temp.pv_deployed('shop', 101, v_own); perform pg_temp.pv_starts(v_first); perform pg_temp.pv_stands(v_own, v_first);
	perform pg_temp.tr_tries(v_hand_in.session_id, 'passed', 'I saw it.'); perform pg_temp.tr_committed();
	v_binding := pg_temp.tr_starts();
	perform pg_temp.ts_is('18: the thread reads what its preview goes without, and nothing of the card''s', (select string_agg(part.key || coalesce(' ' || case when part.key = 'previewWithout' then part.value::text end, ''), ', ' order by part.key) from jsonb_each(pg_temp.tr_calls(v_binding, 'qorpera_thread_turn') #> '{handIns,0}') as part),
		'handInId, lastWord, previewWithout ["MAIL_KEY"], says, state, thing, title');
end $$;
rollback to savepoint pv_ready;

create function pg_temp.pv_switch(p_names text[], p_databases text[] default null) returns text language sql as $$
	select pg_temp.cis_error(case when p_databases is null then format('select to_jsonb(public.qorpera_switch_threads_on(%L, %L, ''Dana''))', pg_temp.clp_company(), p_names)
		else format('select to_jsonb(public.qorpera_switch_threads_on(%L, %L, ''Dana'', %L))', pg_temp.clp_company(), p_names, p_databases) end)
$$;
do $$
begin
	perform pg_temp.pv_app('shop');
	update public.qorpera_fill_places_companies set threads_from = null where profile_id = pg_temp.clp_company();
	perform pg_temp.ts_secret('31', null, 'stripe_key'); perform pg_temp.ts_secret('32', null, 'mail_key'); perform pg_temp.ts_secret('33', null, 'live_key');
	perform pg_temp.pv_given('31', 'shop', 'dev'); perform pg_temp.pv_given('33', 'shop', 'prod'); perform pg_temp.pv_given('32', 'shop', 'dev', 'build');
	perform pg_temp.ts_is('19: the look shows what a preview gets and no more', array_to_string(array(select unnest(public.qorpera_threads_secret_names(pg_temp.clp_company())) intersect select unnest(array['STRIPE_KEY', 'MAIL_KEY', 'LIVE_KEY']) order by 1), ' '), 'MAIL_KEY STRIPE_KEY');
	update public.qorpera_company_sites set linked_database_name = 'shop_db' where id = pg_temp.pv_site('shop');
	perform pg_temp.ts_is('19: and the apps that read a database', (select string_agg(linked.app || ' ' || linked.database, ', ') from public.qorpera_threads_linked_databases(pg_temp.clp_company()) as linked), 'shop shop_db');
	perform pg_temp.base_assert(pg_temp.pv_switch(public.qorpera_threads_secret_names(pg_temp.clp_company())) like '55000%You have not read: shop reads shop\_db.%', '19: who has not read that switches nothing on: ' || coalesce(pg_temp.pv_switch(public.qorpera_threads_secret_names(pg_temp.clp_company())), 'on'));
	perform pg_temp.base_assert(pg_temp.pv_switch(public.qorpera_threads_secret_names(pg_temp.clp_company()), array['shop_db', 'old_db']) like '55000%Linked to no app, or not any more: old\_db.%', '19: nor who read an old list');
	perform pg_temp.base_assert(pg_temp.pv_switch('{}', array['shop_db']) like '55000%You have not read: %STRIPE\_KEY%', '19: nor who has read only that');
	perform pg_temp.base_assert((select threads_from is null from public.qorpera_fill_places_companies where profile_id = pg_temp.clp_company()), '19: they are still off');
	perform pg_temp.ts_is('19: with both they go on', pg_temp.pv_switch(public.qorpera_threads_secret_names(pg_temp.clp_company()), array['shop_db']), 'ok');
end $$;
rollback to savepoint pv_ready;

do $$
declare v_role text; v_call text;
begin
	foreach v_role in array array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker'] loop
		foreach v_call in array array['qorpera_secret_released_for_agents(uuid)', 'qorpera_runs_a_threads_work(uuid,uuid)', 'qorpera_surface_preview_without(uuid)', 'qorpera_threads_linked_databases(uuid)', 'qorpera_surface_secret_names(uuid)', 'qorpera_stranger_keys(public.qorpera_surface_sessions)',
			'qorpera_stranger_could_not_try(public.qorpera_surface_sessions,jsonb)', 'qorpera_untried_parts(jsonb)', 'qorpera_thread_preview_without(public.qorpera_thread_hand_ins)', 'qorpera_surface_live_gets(public.qorpera_surfaces)', 'qorpera_thread_hand_in_keys(uuid)', 'qorpera_switch_threads_on(uuid,text[],text,text[])'] loop
			perform pg_temp.base_assert(not has_function_privilege(v_role, 'public.' || v_call, 'execute'), '20: ' || v_role || ' may call ' || v_call); end loop;
	end loop;
	perform pg_temp.base_assert(to_regprocedure('public.qorpera_switch_threads_on(uuid,text[],text)') is null, '20: there is one way to switch them on');
end $$;
rollback;
