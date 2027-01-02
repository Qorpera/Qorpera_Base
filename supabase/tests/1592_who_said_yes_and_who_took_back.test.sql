-- @fixture 1541_letters_and_who_decided.test.sql until "savepoint lw_ready;"
create function pg_temp.wt_kim() returns uuid language sql as $$ select '15920000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.wt_member() returns void language plpgsql as $$
begin
	set local session_replication_role = replica;
	insert into auth.users(id, email) values (pg_temp.wt_kim(), 'kim@example.test');
	insert into public.qorpera_profile_members select (jsonb_populate_record(member, jsonb_build_object('user_id', pg_temp.wt_kim(), 'role', 'admin'))).* from public.qorpera_profile_members as member
	where member.profile_id = pg_temp.clp_company() and member.user_id = pg_temp.cis_dana();
	set local session_replication_role = origin;
end $$;
create function pg_temp.wt_who(p_told jsonb) returns text language sql as $$
	select concat_ws(' ', case p_told ->> 'byUserId' when pg_temp.cis_dana()::text then 'Dana' when pg_temp.wt_kim()::text then 'Kim' else coalesce(p_told ->> 'byUserId', 'nobody known') end, case when p_told ->> 'at' is null then 'at no known time' end)
$$;
create function pg_temp.wt_decided(p_change uuid) returns text language sql as $$
	select coalesce(nullif(concat_ws(', ', (told.it ->> 'how') || ' by ' || pg_temp.wt_who(told.it), case when told.it ? 'takenBack' then 'taken back by ' || pg_temp.wt_who(told.it -> 'takenBack') end), ''), 'open')
	from (select public.qorpera_change_decided(pg_temp.tb_change(p_change)) as it) as told
$$;
create function pg_temp.wt_is(p_what text, p_is text, p_ought text) returns void language sql as $$ select pg_temp.base_assert(p_is is not distinct from p_ought, p_what || ': ' || coalesce(p_is, 'null') || ' and not ' || coalesce(p_ought, 'null')) $$;
create function pg_temp.wt_kims(p_sql text) returns void language plpgsql as $$ begin perform pg_temp.cis_member(pg_temp.wt_kim(), p_sql); perform pg_temp.tr_committed(); end $$;
-- WHY: once a yes names what was shown (20261001549500), a thread's piece takes no other.
create function pg_temp.wt_kim_says_yes(p_hand_in public.qorpera_thread_hand_ins) returns void language plpgsql as $$
begin
	perform pg_temp.wt_kims(case when to_regprocedure('public.qorpera_yes_was_shown(public.qorpera_surface_changes)') is null then format('select public.qorpera_approve_session_all(%L)', p_hand_in.session_id)
		else format('select public.qorpera_answer_shown_work(%L, %L, true)', p_hand_in.session_id, jsonb_build_object(p_hand_in.change_id, p_hand_in.head_sha)) end);
end $$;
create function pg_temp.wt_answered(p_change uuid) returns jsonb language sql as $$
	select piece.value -> 'answered' from jsonb_array_elements(pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thread(%L)', (pg_temp.tr_thread()).id)) -> 'handIns') as piece(value) where piece.value ->> 'changeId' = p_change::text
$$;
create function pg_temp.wt_lands() returns uuid language plpgsql as $$
begin
	perform pg_temp.tr_two_wait(); perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop')); perform pg_temp.tr_merged('landed', '1', 'a'); perform pg_sleep(0.02);
	return (pg_temp.tr_hand_in('shop')).change_id;
end $$;
select pg_temp.wt_member();
savepoint wt_ready;

do $$
declare v_id uuid := pg_temp.wt_lands(); v_yes timestamptz; v_before timestamptz; v jsonb;
begin
	select yes_at into v_yes from public.qorpera_surface_changes where id = v_id;
	perform pg_temp.wt_is('1: landed', pg_temp.wt_decided(v_id), 'yes by Dana');
	v_before := clock_timestamp();
	perform pg_temp.wt_kims(format('select public.qorpera_undo_surface_change(%L)', v_id));
	perform pg_temp.wt_is('1: between the press and the undoing nothing is decided', pg_temp.wt_decided(v_id), 'open');
	perform pg_temp.tr_merged('landed', 'a', '1');
	perform pg_temp.wt_is('1: undone before it was live, the piece', (pg_temp.tr_hand_in('shop')).state, 'undone');
	perform pg_temp.wt_is('1: and both are named', pg_temp.wt_decided(v_id), 'yes by Dana, taken back by Kim');
	v := pg_temp.wt_answered(v_id);
	perform pg_temp.base_assert((v ->> 'yes')::boolean and (v ->> 'at')::timestamptz = date_trunc('milliseconds', v_yes) and v_yes < v_before and (v #>> '{takenBack,at}')::timestamptz between date_trunc('milliseconds', v_before) and clock_timestamp()
		and v #>> '{takenBack,byUserId}' = pg_temp.wt_kim()::text, '1: each with its own minute, also for the page of the agent: ' || v::text);
	perform pg_temp.wt_kims(format('select public.qorpera_undo_surface_change(%L)', v_id));
	perform pg_temp.wt_is('1: brought back it waits again', pg_temp.wt_decided(v_id) || ' ' || (pg_temp.tr_hand_in('shop')).state, 'open waiting');
	perform pg_temp.wt_kim_says_yes(pg_temp.tr_hand_in('shop'));
	perform pg_temp.wt_is('1: a new yes stands at once, while it lands', (pg_temp.tb_change(v_id)).status || ' ' || pg_temp.wt_decided(v_id), 'merging yes by Kim');
	perform pg_temp.tr_merged('landed', '1', 'b');
	perform pg_temp.wt_is('1: and the newest yes counts, with no taking back left over', pg_temp.wt_decided(v_id), 'yes by Kim');
end $$;
rollback to savepoint wt_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v jsonb; v_yes timestamptz := v_change.yes_at; v_pressed timestamptz;
begin
	perform pg_sleep(0.02); v_pressed := clock_timestamp();
	perform pg_temp.wt_is('2: asked', pg_temp.tb_asks(v_change.id, pg_temp.wt_kim()), 'asked'); perform pg_sleep(0.02);
	perform pg_temp.tr_merged('landed', 'a', 'c'); perform pg_temp.tr_published('c');
	perform pg_temp.wt_is('2: what was live and is taken back names both', pg_temp.wt_decided(v_change.id), 'yes by Dana, taken back by Kim');
	v := public.qorpera_change_decided(pg_temp.tb_change(v_change.id));
	perform pg_temp.base_assert((v ->> 'at')::timestamptz = date_trunc('milliseconds', v_yes) and (v #>> '{takenBack,at}')::timestamptz < (pg_temp.tb_change(v_change.id)).resolved_at and (v #>> '{takenBack,at}')::timestamptz >= date_trunc('milliseconds', v_pressed),
		'2: the minute of the press, not the minute it was gone: ' || v::text);
	v := pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_thing_history(%L)', pg_temp.tb_shop()));
	perform pg_temp.wt_is('2: the history of the app says the same', pg_temp.wt_who(v #> '{pieces,0,decided}') || ' ' || pg_temp.wt_who(v #> '{pieces,0,gone}'), 'Dana Kim');
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set yes_by_user_id = null, yes_at = null, taken_back_by_user_id = null, taken_back_at = null where id = v_change.id;
	set local session_replication_role = origin;
	perform pg_temp.wt_is('3: of what was taken back before this was kept, the same is read from what was asked for', pg_temp.wt_decided(v_change.id), 'yes by Dana, taken back by Kim');
	delete from public.qorpera_surface_jobs where surface_id = pg_temp.tb_shop() and kind = 'undo_change';
	perform pg_temp.wt_is('3: and what nobody knows is not known', pg_temp.wt_decided(v_change.id), 'yes by Dana, taken back by nobody known at no known time');
	create or replace function public.qorpera_change_has_a_yes(p_change public.qorpera_surface_changes) returns boolean language sql stable security definer set search_path = '' as 'select true';
	delete from public.qorpera_surface_jobs where surface_id = pg_temp.tb_shop() and kind = 'land_change';
	perform pg_temp.wt_is('3: the minute it was gone is never given as the minute of the yes', pg_temp.wt_decided(v_change.id), 'yes by Dana at no known time, taken back by nobody known at no known time');
end $$;
rollback to savepoint wt_ready;

do $$
declare v_id uuid := pg_temp.wt_lands();
begin
	perform pg_temp.wt_kims(format('select public.qorpera_undo_surface_change(%L)', v_id));
	perform pg_temp.tr_merged('failed', 'a', null);
	perform pg_temp.wt_is('4: an undoing that fails leaves the work and its yes', (pg_temp.tb_change(v_id)).status || ' ' || pg_temp.wt_decided(v_id) || ' ' || ((pg_temp.tb_change(v_id)).approved_by_user_id = pg_temp.cis_dana()), 'merged yes by Dana true');
	perform pg_temp.wt_is('4: and its piece, which the page calls landed again', (pg_temp.tr_hand_in('shop')).state, 'landed');
end $$;
rollback to savepoint wt_ready;

do $$
declare v_id uuid; v_part text; v_change public.qorpera_surface_changes%rowtype;
begin
	foreach v_part in array array['head_sha', 'parent_sha'] loop
		begin
			v_id := pg_temp.wt_lands();
			perform pg_temp.wt_kims(format('select public.qorpera_undo_surface_change(%L)', v_id));
			execute format('update public.qorpera_surface_changes set %I = repeat(''e'', 40) where id = %L', v_part, v_id); perform pg_temp.tr_committed();
			perform pg_temp.tr_merged('failed', 'a', null);
			v_change := pg_temp.tb_change(v_id);
			perform pg_temp.wt_is('4: a version made while the undoing ran does not come back with the old yes: ' || v_part, v_change.status || ' ' || pg_temp.wt_decided(v_id) || ' ' || coalesce(v_change.approved_by_user_id::text, 'nobody'), 'staged open nobody');
			perform pg_temp.wt_is('4: and the undoing has ended', (select string_agg(job.status, ',') from public.qorpera_surface_jobs as job where job.surface_id = pg_temp.tb_shop() and job.kind = 'undo_change'), 'failed');
			raise exception 'undone' using errcode = 'WT000';
		exception when sqlstate 'WT000' then null; end;
	end loop;
end $$;
rollback to savepoint wt_ready;

do $$
declare v_id uuid := pg_temp.wt_lands(); v_said text := 'goes in';
begin
	perform pg_temp.wt_kims(format('select public.qorpera_undo_surface_change(%L)', v_id)); perform pg_temp.tr_merged('landed', 'a', '1');
	perform pg_temp.wt_kims(format('select public.qorpera_undo_surface_change(%L)', v_id));
	create or replace function public.qorpera_surface_guard_track_approval() returns trigger language plpgsql set search_path = '' as 'begin raise exception ''asked''; end';
	begin update public.qorpera_surface_changes set status = 'merged', approved_by_user_id = pg_temp.wt_kim() where id = v_id; exception when others then v_said := sqlerrm; end;
	perform pg_temp.wt_is('4: what was taken back and goes in anew is asked about like everything else', v_said, 'asked');
	begin v_said := 'goes in'; update public.qorpera_surface_changes set status = 'merging' where id = v_id; exception when others then v_said := sqlerrm; end;
	perform pg_temp.wt_is('4: also without a name', v_said, 'asked');
end $$;
rollback to savepoint wt_ready;

do $$
declare v_id uuid; v_first timestamptz;
begin
	perform pg_temp.tr_two_wait(); v_id := (pg_temp.tr_hand_in('shop')).change_id;
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop')); v_first := (pg_temp.tb_change(v_id)).yes_at; perform pg_temp.tr_merged('failed', '1', null); perform pg_sleep(0.02);
	perform pg_temp.wt_is('4: a yes that could not land waits again', (pg_temp.tb_change(v_id)).status || ' ' || pg_temp.wt_decided(v_id), 'staged open');
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop')); perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.base_assert((pg_temp.tb_change(v_id)).yes_at > v_first and pg_temp.wt_decided(v_id) = 'yes by Dana', '4: and the yes that landed it is the one that is told');
end $$;
rollback to savepoint wt_ready;

do $$
declare v_id uuid;
begin
	perform pg_temp.tr_two_wait(); v_id := (pg_temp.tr_hand_in('shop')).change_id;
	perform pg_temp.wt_kims(format('select public.qorpera_discard_surface_session(%L, ''Not now.'')', (pg_temp.tr_hand_in('shop')).session_id));
	perform pg_temp.wt_is('5: a no is a no', pg_temp.wt_decided(v_id), 'no by Kim');
	perform pg_temp.tr_dana(format('select public.qorpera_undo_surface_change(%L)', v_id)); perform pg_temp.tr_committed();
	perform pg_temp.tr_yes(pg_temp.tr_hand_in('shop')); perform pg_temp.tr_merged('landed', '1', 'a');
	perform pg_temp.tr_dana(format('select public.qorpera_undo_surface_change(%L)', v_id)); perform pg_temp.tr_merged('landed', 'a', '1');
	perform pg_temp.wt_is('5: an old no is not read as the answer to a later yes', pg_temp.wt_decided(v_id), 'yes by Dana, taken back by Dana');
end $$;
rollback to savepoint wt_ready;

do $$
declare v_change public.qorpera_surface_changes%rowtype := pg_temp.tb_live();
begin
	update public.qorpera_surface_jobs set payload = payload || '{"directApply":"true"}' where surface_id = pg_temp.tb_shop() and kind = 'land_change';
	perform pg_temp.wt_is('6: where no person was asked, nobody is named', pg_temp.wt_decided(v_change.id), 'nobody by nobody known at no known time');
	perform pg_temp.tb_asks(v_change.id, pg_temp.wt_kim()); perform pg_temp.tr_merged('landed', 'a', 'c'); perform pg_temp.tr_published('c');
	perform pg_temp.wt_is('6: also after somebody took it back', pg_temp.wt_decided(v_change.id), 'nobody by nobody known at no known time, taken back by Kim');
end $$;
rollback to savepoint wt_ready;

create function pg_temp.wt_front() returns jsonb language sql as $$ select pg_temp.cis_member(pg_temp.cis_dana(), format('select public.qorpera_read_company_sessions(%L)', pg_temp.clp_company())) $$;
create function pg_temp.wt_made() returns text language sql as $$
	select concat_ws(', ', (made.value #>> '{decided,how}') || ' by ' || pg_temp.wt_who(made.value -> 'decided'), 'since ' || pg_temp.wt_who(nullif(made.value -> 'gone', 'null')) || ' took back ' || (made.value #>> '{gone,title}')) from jsonb_array_elements(pg_temp.wt_front() -> 'made') as made(value) where made.value ->> 'id' = pg_temp.tb_shop()::text
$$;
do $$
declare v_change public.qorpera_surface_changes%rowtype; v_first public.qorpera_surface_changes%rowtype := pg_temp.tb_live(); v_day jsonb; v_back timestamptz;
begin
	set local session_replication_role = replica;
	insert into public.qorpera_company_sites(id, profile_id, environment_id, slug, title, source_path, kind, code_owner, code_name, deployment_kind)
	select coalesce((pg_temp.tb_surface()).site_id, '15920000-0000-4000-8000-000000000002'), pg_temp.clp_company(), pg_temp.cwf_environment(), 'bike-shop', 'Bikes', 'code/example/shop', 'files', 'example', 'shop', 'static' on conflict (id) do nothing;
	update public.qorpera_surfaces set site_id = coalesce(site_id, '15920000-0000-4000-8000-000000000002') where id = pg_temp.tb_shop();
	insert into public.qorpera_company_site_deployments(id, site_id, profile_id, version_number, kind, state, manifest_sha256, live_at) values ('15920000-0000-4000-8000-000000000003', (pg_temp.tb_surface()).site_id, pg_temp.clp_company(), 901, 'static', 'live', repeat('a', 64), now() - interval '2 days');
	update public.qorpera_company_sites set live_deployment_id = '15920000-0000-4000-8000-000000000003' where id = (pg_temp.tb_surface()).site_id;
	set local session_replication_role = origin;
	create or replace function public.qorpera_site_seen_outside(p_site_id uuid) returns boolean language sql stable security definer set search_path = '' as 'select true';
	perform pg_temp.wt_is('7: the front page names who said yes to what is live', pg_temp.wt_made(), 'yes by Dana');
	v_day := public.qorpera_company_day(pg_temp.clp_company(), pg_temp.cis_dana(), now() - interval '1 day', clock_timestamp()) #> '{live,0}';
	perform pg_temp.base_assert((v_day ->> 'yoursAt')::timestamptz = date_trunc('milliseconds', v_first.yes_at) and v_first.yes_at < v_first.resolved_at, '7: and when it was said, not when it landed: ' || v_day::text);
	perform pg_temp.tb_asks(v_first.id, pg_temp.wt_kim()); v_back := (select created_at from public.qorpera_surface_jobs where surface_id = pg_temp.tb_shop() and kind = 'undo_change'); perform pg_sleep(0.02);
	perform pg_temp.tr_merged('landed', 'a', 'c');
	perform pg_temp.wt_is('7: as long as it is still outside, its yes is what counts', pg_temp.wt_made(), 'yes by Dana');
	perform pg_temp.tr_published('c');
	perform pg_temp.wt_is('7: what is live because somebody took something back says so', pg_temp.wt_made(), 'since Kim took back Work 2');
	perform pg_temp.base_assert((select (made.value #>> '{gone,at}')::timestamptz = date_trunc('milliseconds', v_back) from jsonb_array_elements(pg_temp.wt_front() -> 'made') as made(value) where made.value ->> 'id' = pg_temp.tb_shop()::text), '7: with the minute of the press');
	v_day := public.qorpera_company_day(pg_temp.clp_company(), pg_temp.cis_dana(), now() - interval '1 day', clock_timestamp()) #> '{live,0}';
	perform pg_temp.base_assert((v_day ->> 'yoursAt')::timestamptz = date_trunc('milliseconds', v_first.yes_at) and (v_day ->> 'yours')::integer = 1 and v_day #>> '{pieces,0,decided,takenBack,byUserId}' = pg_temp.wt_kim()::text, '7: and her yes keeps its minute: ' || v_day::text);
	perform pg_temp.tb_beside(v_first, 'An older piece', '1', 'a', now() - interval '1 hour');
	perform pg_temp.wt_is('7: an older piece that is still there keeps its yes, and what was taken back stands beside it', pg_temp.wt_made(), 'yes by Dana, since Kim took back Work 2');
	perform pg_temp.tb_beside(v_first, 'The next piece', 'c', 'd', clock_timestamp());
	set local session_replication_role = replica;
	update public.qorpera_surface_changes set yes_by_user_id = pg_temp.wt_kim(), approved_by_user_id = pg_temp.wt_kim() where title = 'The next piece';
	update public.qorpera_surface_jobs set payload = payload || jsonb_build_object('changeIds', (select jsonb_agg(id) from public.qorpera_surface_changes where surface_id = pg_temp.tb_shop())) where surface_id = pg_temp.tb_shop() and kind = 'land_change';
	set local session_replication_role = origin;
	perform pg_temp.wt_is('7: until the next piece is live', pg_temp.wt_made(), 'yes by Kim');
end $$;
rollback;
