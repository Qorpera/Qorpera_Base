set local lock_timeout = '3s';

alter table public.qorpera_member_default_models
	drop constraint qorpera_member_default_models_conversation_model_check,
	add constraint qorpera_member_default_models_conversation_model_check check (
		conversation_model in ('gpt-6.3-astra', 'gpt-6.2-sol', 'gemini-4-neon', 'claude-opus-5-5', 'claude-fable-5-2')
	);
alter table public.qorpera_session_models
	drop constraint qorpera_session_models_model_effort,
	add constraint qorpera_session_models_model_effort check (model_id is null
		or coalesce(reasoning_effort in ('low','medium','high','xhigh'), true)
		or model_id in ('claude-fable-5-2','claude-opus-5-5'));
alter table public.qorpera_folder_follow_ups add column hired_commit_id uuid;
alter table public.qorpera_session_turn_requests add column waits_for_slot boolean not null default false;
alter table public.qorpera_agent_first_runs add column hired_by_member boolean not null default false;
update public.qorpera_agent_first_runs as first_run set hired_by_member = true
where exists (select 1 from public.qorpera_company_cofounders as cofounder where cofounder.profile_id = first_run.profile_id
	and cofounder.staff_agent_id = first_run.staff_agent_id);

create function pg_temp.cwf_replace(p_target regprocedure, p_old text, p_new text)
returns void language plpgsql as $$
declare v_definition text := pg_get_functiondef(p_target); v_found integer;
begin
	v_found := (length(v_definition) - length(replace(v_definition, p_old, ''))) / length(p_old);
	if v_found <> 1 then raise exception '20260930990000 anchor found % time(s) in %', v_found, p_target; end if;
	execute replace(v_definition, p_old, p_new);
end $$;

create function public.qorpera_refuse_claude_interface_work(p_profile_id uuid, p_run_id uuid, p_continues boolean default false)
returns void language plpgsql stable security definer set search_path = '' as $$
declare v_binding uuid;
begin
	if p_run_id is null and not public.qorpera_active_bundle_claude_engine() then return; end if;
	select run.sponsor_binding_id into v_binding from public.qorpera_execution_runs as run
	where run.id = p_run_id and run.profile_id = p_profile_id;
	if not found then
		raise exception 'Interface work needs the run that asks for it' using errcode = '42501';
	end if;
	if public.qorpera_binding_claude_login(v_binding) is not null then
		if p_continues then
			raise exception 'Continuing an Interface session from a conversation on Claude is not open yet' using errcode = '55000';
		end if;
		raise exception 'Interface sessions from a conversation on Claude are not open yet' using errcode = '55000';
	end if;
end $$;

drop function public.qorpera_native_mission_create(uuid, text, text, uuid, jsonb);
create function public.qorpera_native_mission_create(p_profile_id uuid, p_title text, p_goal text,
	p_owner_agent_id uuid default null, p_tasks jsonb default '[]'::jsonb, p_run_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
	v_title text := btrim(coalesce(p_title, ''));
	v_goal text := btrim(coalesce(p_goal, ''));
	v_owner_agent_id uuid := p_owner_agent_id;
	v_mission_id uuid := gen_random_uuid();
	v_mission public.qorpera_missions%rowtype;
begin
	perform public.qorpera_refuse_claude_interface_work(p_profile_id, p_run_id);
	if char_length(v_title) < 1 or char_length(v_title) > 160 then
		raise exception 'Mission title must be 1..160 characters' using errcode = '22023';
	end if;
	if char_length(v_goal) < 1 or char_length(v_goal) > 8000 then
		raise exception 'Mission goal must be 1..8000 characters' using errcode = '22023';
	end if;
	if v_owner_agent_id is null then
		select staff_agent_id into v_owner_agent_id
		from public.qorpera_company_cofounders
		where profile_id = p_profile_id;
	end if;
	insert into public.qorpera_missions(
		id, profile_id, title, goal, status, owner_agent_id, contracts_path
	)
	values (
		v_mission_id, p_profile_id, v_title, v_goal,
		case when p_tasks is null or p_tasks = '[]'::jsonb then 'planning' else 'active' end,
		v_owner_agent_id,
		'QorperaOS/missions/' || v_mission_id::text || '/contracts'
	)
	returning * into v_mission;
	perform public.qorpera_mission_insert_tasks(p_profile_id, v_mission.id, p_tasks);
	perform public.qorpera_mission_dispatch_ready_tasks(v_mission.id);
	select * into strict v_mission from public.qorpera_missions where id = v_mission.id;
	return public.qorpera_mission_json(v_mission, 'agent');
end $$;

drop function public.qorpera_native_mission_add_tasks(uuid, uuid, jsonb);
create function public.qorpera_native_mission_add_tasks(p_profile_id uuid, p_mission_id uuid, p_tasks jsonb,
	p_run_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_mission public.qorpera_missions%rowtype;
begin
	perform public.qorpera_refuse_claude_interface_work(p_profile_id, p_run_id);
	select * into v_mission
	from public.qorpera_missions
	where id = p_mission_id and profile_id = p_profile_id
	for update;
	if v_mission.id is null then
		raise exception 'Mission not found' using errcode = 'P0002';
	end if;
	if v_mission.status in ('cancelled', 'completed', 'shipping') then
		raise exception 'Cannot add tasks to a % mission', v_mission.status using errcode = '22023';
	end if;
	perform public.qorpera_mission_insert_tasks(p_profile_id, v_mission.id, p_tasks);
	perform public.qorpera_mission_dispatch_ready_tasks(v_mission.id);
	select * into strict v_mission from public.qorpera_missions where id = v_mission.id;
	return public.qorpera_mission_json(v_mission, 'agent');
end $$;

drop function public.qorpera_native_surface_manage_automation(uuid, text, uuid, text, text, text, text, boolean);
create function public.qorpera_native_surface_manage_automation(p_profile_id uuid, p_action text,
	p_automation_id uuid default null, p_title text default null, p_prompt text default null,
	p_schedule_summary text default null, p_target_surface_slug text default null, p_enabled boolean default null,
	p_run_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
	if p_action = 'create' or (p_action = 'update' and p_enabled is distinct from false) then
		perform public.qorpera_refuse_claude_interface_work(p_profile_id, p_run_id);
	elsif (p_run_id is not null or public.qorpera_active_bundle_claude_engine())
		and not exists (select 1 from public.qorpera_execution_runs as run
			where run.id = p_run_id and run.profile_id = p_profile_id) then
		raise exception 'Interface work needs the run that asks for it' using errcode = '42501';
	end if;
	return public.qorpera_service_manage_surface_automation(
		p_profile_id, p_action, p_automation_id, p_title, p_prompt, p_schedule_summary, p_target_surface_slug, p_enabled
	);
end $$;

do $$
declare v_target record; v_definition text;
begin
	for v_target in select * from (values
		('public.qorpera_native_spawn_cross_surface_session(uuid,uuid,text,text,text,uuid,uuid,text[],text)'::regprocedure,
			$old$p_review_policy text DEFAULT 'checks_only'::text)$old$, E'begin\n\tselect * into v_source\n', 'false'),
		('public.qorpera_native_surface_steer_session(uuid,uuid,text,text,uuid,text)'::regprocedure,
			$old$p_mode text DEFAULT 'interrupt'::text)$old$, E'begin\n\tif p_profile_id is null', 'true'))
		as target(fn, last_argument, opening, continues) loop
		v_definition := pg_get_functiondef(v_target.fn);
		if (length(v_definition) - length(replace(v_definition, v_target.last_argument, ''))) / length(v_target.last_argument) <> 1
			or (length(v_definition) - length(replace(v_definition, v_target.opening, ''))) / length(v_target.opening) <> 1 then
			raise exception '20260930990000 anchor differs in %', v_target.fn;
		end if;
		execute format('drop function %s', v_target.fn);
		execute replace(replace(v_definition, v_target.last_argument,
			rtrim(v_target.last_argument, ')') || ', p_run_id uuid DEFAULT NULL::uuid)'), v_target.opening,
			replace(v_target.opening, E'begin\n', format(
				E'begin\n\tperform public.qorpera_refuse_claude_interface_work(p_profile_id, p_run_id, %s);\n', v_target.continues)));
	end loop;
end $$;

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array[
		'public.qorpera_native_mission_create(uuid,text,text,uuid,jsonb,uuid)',
		'public.qorpera_native_mission_add_tasks(uuid,uuid,jsonb,uuid)',
		'public.qorpera_native_surface_manage_automation(uuid,text,uuid,text,text,text,text,boolean,uuid)',
		'public.qorpera_native_spawn_cross_surface_session(uuid,uuid,text,text,text,uuid,uuid,text[],text,uuid)',
		'public.qorpera_native_surface_steer_session(uuid,uuid,text,text,uuid,text,uuid)'
	]::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, qorpera_secret_broker', v_function);
		execute format('grant execute on function %s to service_role', v_function);
	end loop;
end $$;

select pg_temp.cwf_replace('public.qorpera_native_host_dispatch(uuid,text,text,jsonb,text)'::regprocedure,
	$old$	-- The call: identifiers through %I$old$,
	$new$	if p_name in ('qorpera_native_mission_create', 'qorpera_native_mission_add_tasks',
			'qorpera_native_surface_manage_automation', 'qorpera_native_spawn_cross_surface_session',
			'qorpera_native_surface_steer_session')
		and not p_args ? 'p_run_id' and 'p_run_id' = any(v_function.proargnames) then
		p_args := p_args || jsonb_build_object('p_run_id', v_run.id);
	end if;

	-- The call: identifiers through %I$new$);

create function public.qorpera_claude_payer_full(p_run public.qorpera_execution_runs, p_connection_id uuid)
returns boolean language plpgsql volatile security definer set search_path = '' as $$
begin
	if public.qorpera_connection_claude_login(p_connection_id) is null then return false; end if;
	return not public.qorpera_claude_run_slot_free(p_run, p_connection_id)
		or (select count(*) from public.qorpera_execution_sponsor_reservations as reservation
			where reservation.provider_connection_id = p_connection_id and reservation.status = 'reserved')
			>= (select (version.quota_policy ->> 'max_concurrent_runs')::integer
				from public.qorpera_provider_connection_versions as version
				where version.connection_id = p_connection_id order by version.version desc limit 1);
end $$;
select pg_temp.cwf_replace('public.qorpera_folder_materialize_company(uuid,integer)'::regprocedure, sides.old, sides.new)
from (values ($old$				raise exception 'The selected sponsor quota or model authority is unavailable' using errcode = 'QFM01';$old$,
	$new$				raise exception 'The selected sponsor quota or model authority is unavailable' using errcode =
					case when public.qorpera_claude_payer_full(v_run, v_connection.id) then 'QFM02' else 'QFM01' end;$new$),
	($old$			-- A stop or zero hours that arrived meanwhile, or a busy row: the request stays queued.
$old$, $new$			when sqlstate 'QFM02' then
				update public.qorpera_session_turn_requests set waits_for_slot = true where id = v_request.id;
				v_skipped := v_skipped + 1;
			-- A stop or zero hours that arrived meanwhile, or a busy row: the request stays queued.
$new$)) as sides(old, new);
select pg_temp.cwf_replace('public.qorpera_folder_materialize_due(uuid,integer)'::regprocedure,
	$old$		where request.status = 'queued' and input.completed_at is null and input.failed_at is null
$old$,
	$new$		where request.status = 'queued' and input.completed_at is null and input.failed_at is null
			and (not request.waits_for_slot or request.admission_scan_at <= v_now - interval '30 seconds')
$new$);

select pg_temp.cwf_replace('public.qorpera_claude_worker_resolve(uuid,uuid,uuid)'::regprocedure,
	$old$	if v_worker.species = 'in-house' and v_worker.access = 'write'
$old$,
	$new$	if v_worker.species = 'in-house' and v_worker.access = 'write'
		and public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null
$new$);

create function public.qorpera_card_run(p_session_id uuid, p_interaction_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select coalesce((select review.run_id from public.qorpera_action_reviews as review
			where review.id = p_interaction_id and review.card_session_id = p_session_id),
		(select event.execution_id from public.qorpera_session_events as event
			where event.session_id = p_session_id and event.event_id = p_interaction_id
				and event.event_type in ('interaction_request', 'authorization_request') and event.execution_kind = 'run'))
$$;

create function public.qorpera_input_card_run(p_input_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
	select public.qorpera_card_run(input.session_id, public.qorpera_run_binding_id(input.body, 'interactionId'))
	from public.qorpera_session_inputs as input
	where input.id = p_input_id and input.kind = 'user_message'
		and input.body ->> 'schema' = 'qorpera.interaction-answer/v1'
$$;

create function public.qorpera_member_claude_run(p_run_id uuid, p_user_id uuid)
returns public.qorpera_execution_runs language sql stable security definer set search_path = '' as $$
	select run.* from public.qorpera_execution_runs as run
	join public.qorpera_claude_login_links as link
		on link.connection_id = public.qorpera_sponsor_binding_connection(run.sponsor_binding_id)
	where run.id = p_run_id and link.owner_user_id = p_user_id
$$;

drop function public.qorpera_session_wants_claude(uuid);
create function public.qorpera_input_follows_default(p_input_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select not exists (select 1 from public.qorpera_session_inputs as input where input.id = p_input_id and input.kind = 'kickoff')
		or exists (select 1 from public.qorpera_agent_first_runs as first_run
			where first_run.input_id = p_input_id and first_run.hired_by_member)
$$;

create function public.qorpera_session_wants_claude(p_session_id uuid, p_user_id uuid, p_origin_run_id uuid default null,
	p_follows_default boolean default true)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_session_models as choice where choice.session_id = p_session_id
			and choice.model_id in ('claude-fable-5-2', 'claude-opus-5-5')
			and (choice.claude_engine or public.qorpera_active_bundle_claude_engine()))
		or (public.qorpera_member_claude_run(p_origin_run_id, p_user_id)).id is not null
		or (p_follows_default and exists (select 1 from public.qorpera_member_default_models as defaults where defaults.user_id = p_user_id
				and defaults.conversation_model in ('claude-fable-5-2', 'claude-opus-5-5'))
			and not exists (select 1 from public.qorpera_session_models as choice where choice.session_id = p_session_id
				and choice.model_id is not null))
$$;

create function public.qorpera_member_claude_selection(p_profile_id uuid, p_user_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare v_binding uuid; v_version bigint;
begin
	select payer.binding_id, payer.version into v_binding, v_version
	from public.qorpera_member_claude_payer(p_profile_id, p_user_id) as payer;
	return (select jsonb_build_object('sponsorBindingId', v_binding, 'sponsorVersion', v_version,
			'computeIdentityId', link.compute_identity_id)
		from public.qorpera_claude_login_links as link
		where link.connection_id = public.qorpera_sponsor_binding_connection(v_binding));
end $$;

create function public.qorpera_refuse_claude_unavailable()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
	raise sqlstate 'PGRST' using message = jsonb_build_object('code', 'QRC04', 'message',
		'Claude is not available to you in this conversation right now. Choose another model, or sign in to Claude in Settings.',
		'details', null, 'hint', null)::text, detail = '{"status":409,"headers":{}}';
end $$;

drop function public.qorpera_conversation_payer(uuid, uuid, uuid, bigint);
create function public.qorpera_conversation_payer(p_session_id uuid, p_user_id uuid, p_binding_id uuid, p_version bigint,
	p_origin_run_id uuid default null)
returns table(binding_id uuid, version bigint) language plpgsql volatile security definer set search_path = '' as $$
declare v_profile uuid;
begin
	binding_id := p_binding_id;
	version := p_version;
	if p_user_id is null or not public.qorpera_can_write_session(p_session_id)
		or not public.qorpera_session_wants_claude(p_session_id, p_user_id, p_origin_run_id) then
		return next;
		return;
	end if;
	select session.profile_id into v_profile from public.qorpera_shared_sessions as session where session.id = p_session_id;
	select payer.binding_id, payer.version into binding_id, version
	from public.qorpera_member_claude_payer(v_profile, p_user_id) as payer;
	if binding_id is null then
		perform public.qorpera_refuse_claude_unavailable();
	end if;
	update public.qorpera_session_models set claude_engine = true where session_id = p_session_id and not claude_engine
		and model_id in ('claude-fable-5-2', 'claude-opus-5-5');
	return next;
end $$;

drop function public.qorpera_assert_conversation_payer(uuid, uuid);
create function public.qorpera_assert_conversation_payer(p_session_id uuid, p_user_id uuid, p_input_id uuid, p_binding_id uuid)
returns void language plpgsql stable security definer set search_path = '' as $$
begin
	if public.qorpera_session_wants_claude(p_session_id, p_user_id, public.qorpera_input_card_run(p_input_id),
			public.qorpera_input_follows_default(p_input_id))
		is distinct from (public.qorpera_binding_claude_login(p_binding_id) is not null) then
		raise exception 'The conversation''s model decides who pays for it' using errcode = '42501';
	end if;
end $$;

create or replace function public.qorpera_turn_request_payer_follows_model()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
	if tg_op = 'INSERT' then
		if new.sponsor_binding_id is not null and not exists (select 1 from public.qorpera_session_turn_requests as retried
			where retried.id = new.retry_of_request_id and retried.session_id = new.session_id
				and retried.requested_by_user_id = new.requested_by_user_id
				and (retried.sponsor_binding_id = new.sponsor_binding_id
					or (public.qorpera_binding_claude_login(retried.sponsor_binding_id) is not null
						and public.qorpera_binding_claude_login(new.sponsor_binding_id) is not null))) then
			perform public.qorpera_assert_conversation_payer(new.session_id, new.requested_by_user_id, new.input_id,
				new.sponsor_binding_id);
		end if;
		if public.qorpera_binding_claude_login(new.sponsor_binding_id) is not null then
			update public.qorpera_session_models set claude_engine = true
			where session_id = new.session_id and not claude_engine
				and model_id in ('claude-fable-5-2', 'claude-opus-5-5');
		end if;
	elsif new.sponsor_binding_id is distinct from old.sponsor_binding_id
		and (public.qorpera_binding_claude_login(new.sponsor_binding_id) is not null
			or public.qorpera_binding_claude_login(old.sponsor_binding_id) is not null) then
		raise exception 'Work on a Claude login stays on it' using errcode = '42501';
	end if;
	return new;
end $$;

select pg_temp.cwf_replace('public.qorpera_pin_wake_occurrence()'::regprocedure,
	$old$public.qorpera_assert_conversation_payer(new.session_id, new.sponsor_binding_id);$old$,
	$new$public.qorpera_assert_conversation_payer(new.session_id, new.requested_by_user_id, new.source_id,
			new.sponsor_binding_id);$new$);
select pg_temp.cwf_replace('public.qorpera_folder_post_room_message(uuid,uuid,jsonb,uuid,bigint)'::regprocedure, sides.old, sides.new)
from (values ($old$v_locked uuid[]; v_answering uuid[];
begin$old$, $new$v_locked uuid[]; v_answering uuid[];
	v_replayed boolean;
begin$new$),
	($old$	select payer.binding_id, payer.version into p_sponsor_binding_id, p_sponsor_version
	from public.qorpera_conversation_payer(v_room.session_id, v_user, p_sponsor_binding_id, p_sponsor_version) as payer;
	if p_sponsor_binding_id is null or p_sponsor_version is null or not exists (
			select 1 from public.qorpera_execution_sponsor_bindings binding
			join public.qorpera_execution_sponsor_versions version on version.binding_id = binding.id and version.version = p_sponsor_version
			where binding.id = p_sponsor_binding_id and binding.profile_id = v_room.profile_id and binding.status = 'active'
				and binding.created_by_user_id = v_user) then
		raise exception 'Room sponsor is unavailable' using errcode = '42501'; end if;
$old$,
	$new$	v_replayed := exists (select 1 from public.qorpera_session_inputs where session_id = v_room.session_id
		and client_input_id = p_client_input_id and author_user_id = v_user and body = p_body);
	if not v_replayed then
		select payer.binding_id, payer.version into p_sponsor_binding_id, p_sponsor_version
		from public.qorpera_conversation_payer(v_room.session_id, v_user, p_sponsor_binding_id, p_sponsor_version) as payer;
		if p_sponsor_binding_id is null or p_sponsor_version is null or not exists (
				select 1 from public.qorpera_execution_sponsor_bindings binding
				join public.qorpera_execution_sponsor_versions version on version.binding_id = binding.id and version.version = p_sponsor_version
				where binding.id = p_sponsor_binding_id and binding.profile_id = v_room.profile_id and binding.status = 'active'
					and binding.created_by_user_id = v_user) then
			raise exception 'Room sponsor is unavailable' using errcode = '42501'; end if;
	end if;
$new$),
	($old$		perform public.qorpera_append_admitted_input_events(v_room.session_id, array[v_input.id]);
	else
$old$,
	$new$		perform public.qorpera_append_admitted_input_events(v_room.session_id, array[v_input.id]);
	elsif v_replayed then
		raise exception 'Room message is unavailable' using errcode = '55000';
	else
$new$)) as sides(old, new);
select pg_temp.cwf_replace('public.qorpera_retry_room_delivery(uuid,uuid,bigint)'::regprocedure,
	$old$public.qorpera_conversation_payer(v_room.session_id, v_user, p_sponsor_binding_id, p_sponsor_version) as payer;$old$,
	$new$public.qorpera_conversation_payer(v_room.session_id, v_user, p_sponsor_binding_id, p_sponsor_version,
		public.qorpera_input_card_run(v_wake.source_id)) as payer;$new$);
select pg_temp.cwf_replace('public.qorpera_answer_action_review(uuid,uuid,text,text,uuid,bigint)'::regprocedure,
	$old$public.qorpera_conversation_payer(v_session.id, v_user, p_sponsor_binding_id, p_sponsor_version) as payer;$old$,
	$new$public.qorpera_conversation_payer(v_session.id, v_user, p_sponsor_binding_id, p_sponsor_version,
			public.qorpera_card_run(v_session.id, p_review_id)) as payer;$new$);
select pg_temp.cwf_replace('public.qorpera_answer_interaction(uuid,uuid,uuid,text,jsonb,uuid,bigint)'::regprocedure,
	$old$public.qorpera_conversation_payer(p_session_id, v_user_id, p_sponsor_binding_id, p_sponsor_version) as payer;$old$,
	$new$public.qorpera_conversation_payer(p_session_id, v_user_id, p_sponsor_binding_id, p_sponsor_version,
		public.qorpera_card_run(p_session_id, p_interaction_id)) as payer;$new$);
select pg_temp.cwf_replace('public.qorpera_queue_agent_first_run(uuid,uuid,jsonb)'::regprocedure,
	$old$	if found and public.qorpera_session_wants_claude(v_input.session_id) then
		select jsonb_build_object('sponsorBindingId', payer.binding_id, 'sponsorVersion', payer.version,
			'computeIdentityId', link.compute_identity_id) into p_sponsor
		from public.qorpera_member_claude_payer(p_profile_id, v_input.author_user_id) as payer
		join public.qorpera_claude_login_links as link
			on link.connection_id = public.qorpera_sponsor_binding_connection(payer.binding_id);
$old$,
	$new$	if found and public.qorpera_session_wants_claude(v_input.session_id, v_input.author_user_id, null,
		public.qorpera_input_follows_default(v_input.id)) then
		select request.id into v_request from public.qorpera_session_turn_requests as request
		where request.input_id = v_input.id and v_input.completed_at is null and v_input.failed_at is null
			and v_input.execution_run_id is null and v_input.turn_id is null
			and not exists (select 1 from public.qorpera_session_turn_requests as retry where retry.retry_of_request_id = request.id);
		if found then return v_request; end if;
		p_sponsor := public.qorpera_member_claude_selection(p_profile_id, v_input.author_user_id);
$new$);
select pg_temp.cwf_replace('public.qorpera_start_agent_first_run(uuid,uuid,uuid,bigint)'::regprocedure, sides.old, sides.new)
from (values ($old$v_sponsor is null and not public.qorpera_session_wants_claude(v_input.session_id)$old$,
		$new$v_sponsor is null and not public.qorpera_session_wants_claude(v_input.session_id, v_user, null,
			public.qorpera_input_follows_default(v_input.id))$new$),
	($old$v_request is null and public.qorpera_session_wants_claude(v_input.session_id)$old$,
		$new$v_request is null and public.qorpera_session_wants_claude(v_input.session_id, v_user, null,
			public.qorpera_input_follows_default(v_input.id))$new$)) as sides(old, new);

select pg_temp.cwf_replace('public.qorpera_resolve_failed_execution_run(uuid,text)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_retry uuid := extensions.gen_random_uuid();
begin
$old$, $new$	v_retry uuid := extensions.gen_random_uuid();
	v_payer jsonb;
begin
	if p_action = 'retry' then
		perform 1 from public.qorpera_claude_logins as login where login.owner_user_id = auth.uid() and login.in_use
			and (public.qorpera_member_claude_run(p_run_id, auth.uid())).id is not null for share;
	end if;
$new$),
	($old$			raise exception 'execution recovery action is unavailable' using errcode = '55000';
		end if;
		update public.qorpera_session_inputs
$old$, $new$			raise exception 'execution recovery action is unavailable' using errcode = '55000';
		end if;
		if public.qorpera_binding_claude_login(v_request.sponsor_binding_id) is not null
			and not exists (select 1 from public.qorpera_claude_coding_payer(v_request.profile_id, v_request.requested_by_user_id,
				v_request.sponsor_binding_id)) then
			v_payer := public.qorpera_member_claude_selection(v_request.profile_id, v_request.requested_by_user_id);
			if v_payer is null then perform public.qorpera_refuse_claude_unavailable(); end if;
			v_request.sponsor_binding_id := (v_payer ->> 'sponsorBindingId')::uuid;
			v_request.sponsor_version := (v_payer ->> 'sponsorVersion')::bigint;
			v_request.compute_identity_id := (v_payer ->> 'computeIdentityId')::uuid;
			v_request.logical_computer_id := null;
			v_request.initial_execution_selection := v_request.initial_execution_selection || jsonb_build_object(
				'sponsor_binding_id', v_payer -> 'sponsorBindingId', 'sponsor_version', v_payer -> 'sponsorVersion',
				'compute_identity_id', v_payer -> 'computeIdentityId', 'logical_computer_id', null);
		end if;
		update public.qorpera_session_inputs
$new$)) as sides(old, new);

create function public.qorpera_claude_run_choice(p_run public.qorpera_execution_runs)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
	v_user uuid := coalesce(p_run.requested_by_user_id, p_run.created_by_user_id);
	v_choice public.qorpera_session_models%rowtype;
	v_origin public.qorpera_execution_runs%rowtype;
	v_defaults public.qorpera_member_default_models%rowtype;
	v_model text;
	v_effort text;
begin
	select * into v_defaults from public.qorpera_member_default_models where user_id = v_user;
	if p_run.source_kind = 'wake' then
		select case when worker.id is not null then worker.claude_model else parent.model_id end,
			case when worker.id is not null then worker.claude_effort else parent.claude_effort end
		into v_model, v_effort
		from public.qorpera_wake_occurrences as wake
		join public.qorpera_execution_runs as parent on parent.id = wake.parent_run_id
			and parent.model_provider = 'anthropic' and parent.model_id in ('claude-fable-5-2', 'claude-opus-5-5')
		left join public.qorpera_runtime_workers as worker on wake.source_kind = 'worker-dispatch'
			and worker.id = wake.source_id and worker.harness = 'claude-code'
			and worker.claude_model in ('claude-fable-5-2', 'claude-opus-5-5')
		where wake.id = p_run.source_id;
	else
		select * into v_choice from public.qorpera_session_models where session_id = p_run.session_id;
		v_model := v_choice.model_id;
		v_effort := v_choice.reasoning_effort;
		if coalesce(v_model not in ('claude-fable-5-2', 'claude-opus-5-5'), true) then
			v_origin := public.qorpera_member_claude_run(public.qorpera_input_card_run(case p_run.source_kind
				when 'room_delivery' then (select wake.source_id from public.qorpera_wake_occurrences as wake
					where wake.id = p_run.source_id)
				when 'session_turn' then (select request.input_id from public.qorpera_session_turn_requests as request
					where request.id = p_run.source_id) end), v_user);
			v_model := coalesce(v_origin.model_id, v_defaults.conversation_model);
			v_effort := case when v_origin.id is not null then v_origin.claude_effort else v_choice.reasoning_effort end;
		end if;
	end if;
	return jsonb_build_object(
		'model', case when v_model in ('claude-fable-5-2', 'claude-opus-5-5') then v_model else 'claude-opus-5-5' end,
		'effort', coalesce(v_effort, v_defaults.conversation_effort));
end $$;

create or replace function public.qorpera_claude_run_model(p_run public.qorpera_execution_runs)
returns text language sql stable security definer set search_path = '' as $$
	select public.qorpera_claude_run_choice(p_run) ->> 'model'
$$;

select pg_temp.cwf_replace(
	'public.qorpera_resolve_run_claude_choice(public.qorpera_execution_runs,jsonb)'::regprocedure,
	$old$		if p_run.source_kind = 'wake' then
			select parent.claude_effort into v_effort from public.qorpera_wake_occurrences as wake
			join public.qorpera_execution_runs as parent on parent.id = wake.parent_run_id
			where wake.id = p_run.source_id and parent.model_provider = 'anthropic';
		else
			select choice.reasoning_effort into v_effort from public.qorpera_session_models as choice
			where choice.session_id = p_run.session_id and choice.model_id in ('claude-fable-5-2', 'claude-opus-5-5');
		end if;
		select * into v_defaults from public.qorpera_member_default_models where user_id = v_user;
		return jsonb_build_object('model', public.qorpera_claude_run_model(p_run),
			'effort', coalesce(v_effort, v_defaults.conversation_effort, p_manifest #>> '{modelPolicy,effort}', 'low'));$old$,
	$new$		v_effort := public.qorpera_claude_run_choice(p_run) ->> 'effort';
		return jsonb_build_object('model', public.qorpera_claude_run_model(p_run),
			'effort', coalesce(v_effort, p_manifest #>> '{modelPolicy,effort}', 'low'));$new$);
select pg_temp.cwf_replace(
	'public.qorpera_resolve_run_reasoning_effort(public.qorpera_execution_runs,jsonb)'::regprocedure,
	$old$			select choice.reasoning_effort into v_chosen
			from public.qorpera_session_models choice$old$,
	$new$			select case when choice.reasoning_effort = 'max' then 'xhigh' else choice.reasoning_effort end into v_chosen
			from public.qorpera_session_models choice$new$);

create function public.qorpera_member_may_talk_on_claude(p_profile_id uuid, p_user_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select public.qorpera_active_bundle_claude_engine()
		and public.qorpera_claude_sign_in_open(p_profile_id, p_user_id)
		and exists (select 1 from public.qorpera_profile_members as member where member.profile_id = p_profile_id
			and member.user_id = p_user_id and member.role in ('owner', 'admin', 'contributor'))
		and exists (select 1 from public.qorpera_claude_logins as login
			where login.owner_user_id = p_user_id and login.status = 'active' and login.in_use
				and login.principal_id = public.qorpera_company_account_vault(p_profile_id))
$$;

create function public.qorpera_member_claude_conversation_default_open(p_profile_id uuid, p_user_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select case when p_user_id is null then false
		when p_profile_id is not null then public.qorpera_member_may_talk_on_claude(p_profile_id, p_user_id)
		else public.qorpera_active_bundle_claude_engine() and public.qorpera_account_model_logins_enabled()
			and exists (select 1 from public.qorpera_claude_sign_in_members as member where member.user_id = p_user_id)
			and exists (select 1 from public.qorpera_claude_logins as login
				where login.owner_user_id = p_user_id and login.status = 'active' and login.in_use) end
$$;

create function public.qorpera_member_claude_state(p_profile_id uuid, p_user_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
	v_login public.qorpera_claude_logins%rowtype;
	v_connection uuid;
	v_version bigint;
	v_status text;
	v_state text := 'none';
	v_resets timestamptz;
begin
	select login.* into v_login from public.qorpera_claude_logins as login
	where login.owner_user_id = p_user_id and login.in_use and login.status <> 'revoked';
	if v_login.id is not null and public.qorpera_claude_sign_in_open(p_profile_id, p_user_id)
		and exists (select 1 from public.qorpera_profile_members as member where member.profile_id = p_profile_id
			and member.user_id = p_user_id and member.role in ('owner', 'admin', 'contributor')) then
		select connection.id, connection.status, (select max(latest.version)
			from public.qorpera_provider_connection_versions as latest where latest.connection_id = connection.id)
		into v_connection, v_status, v_version
		from public.qorpera_claude_login_links as link
		join public.qorpera_provider_connections as connection on connection.id = link.connection_id
		where link.profile_id = p_profile_id and link.login_id = v_login.id;
		v_state := case
			when not public.qorpera_member_may_talk_on_claude(p_profile_id, p_user_id) then 'sign_in'
			when v_status is distinct from 'active' and v_connection is not null then 'none'
			when v_connection is not null and public.qorpera_native_account_remaining(v_connection, v_version) = 0 then 'used_up'
			else 'ready' end;
		if v_state = 'used_up' then v_resets := public.qorpera_native_account_resets_at(v_connection); end if;
	end if;
	return jsonb_build_object('state', v_state, 'email', case when v_state <> 'none' then v_login.provider_account_email end,
		'resetsAt', v_resets);
end $$;

select pg_temp.cwf_replace('public.qorpera_get_session_model(uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_claude_open boolean;
$old$, $new$	v_claude_open boolean;
	v_claude_engine boolean;
$new$),
	($old$	v_claude_open := v_policy ->> 'claudeChoice' = 'thread'
		and public.qorpera_member_may_pick_claude(v_session.profile_id, auth.uid());$old$,
	$new$	v_claude_engine := public.qorpera_active_bundle_claude_engine();
	v_claude_open := case when v_claude_engine then public.qorpera_member_may_talk_on_claude(v_session.profile_id, auth.uid())
		else v_policy ->> 'claudeChoice' = 'thread'
			and public.qorpera_member_may_pick_claude(v_session.profile_id, auth.uid()) end;$new$),
	($old$		elsif v_defaults.conversation_model in ('gpt-6.2-sol', 'gpt-6.3-astra') then$old$,
	$new$		elsif v_defaults.conversation_model in ('gpt-6.2-sol', 'gpt-6.3-astra', 'claude-fable-5-2', 'claude-opus-5-5') then$new$),
	($old$	if v_choice.reasoning_effort is not null then
		v_effort := v_choice.reasoning_effort;
	else
		v_effort := coalesce(v_defaults.conversation_effort, $old$,
	$new$	if v_choice.reasoning_effort is not null and v_choice.model_id is not null then
		v_effort := v_choice.reasoning_effort;
	else
		v_effort := coalesce(v_choice.reasoning_effort, v_defaults.conversation_effort, $new$),
	($old$	return jsonb_build_object('session_id', p_session_id,$old$,
	$new$	return case when v_claude_engine then jsonb_build_object('claude', jsonb_build_object('runs',
			public.qorpera_session_wants_claude(p_session_id, auth.uid()))
			|| public.qorpera_member_claude_state(v_session.profile_id, auth.uid())) else '{}'::jsonb end
		|| jsonb_build_object('session_id', p_session_id,$new$)) as sides(old, new);

select pg_temp.cwf_replace('public.qorpera_set_session_model(uuid,text,bigint,text)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_effort text;
begin$old$, $new$	v_effort text;
	v_runs text;
begin$new$),
	($old$			if v_gemini.id is not null and v_gemini.default_for_chats then
				v_model := 'gemini-4-neon';
			end if;
		end if;
	end if;
	if v_model in ('claude-fable-5-2', 'claude-opus-5-5') and not (public.qorpera_active_bundle_claude_choice()
		and public.qorpera_member_may_pick_claude(v_profile_id, v_user)) then$old$,
	$new$			if v_gemini.id is not null and v_gemini.default_for_chats then
				v_model := 'gemini-4-neon';
			end if;
		end if;
	end if;
	v_runs := coalesce(v_model, case when v_defaults.conversation_model in ('claude-fable-5-2', 'claude-opus-5-5')
		then v_defaults.conversation_model end);
	if v_runs in ('claude-fable-5-2', 'claude-opus-5-5') and not (case when public.qorpera_active_bundle_claude_engine()
		then public.qorpera_member_may_talk_on_claude(v_profile_id, v_user)
		else public.qorpera_active_bundle_claude_choice()
			and public.qorpera_member_may_pick_claude(v_profile_id, v_user) end) then$new$),
	($old$	if v_effort in ('xhigh', 'max') and coalesce(v_model not in ('claude-fable-5-2', 'claude-opus-5-5'), true)$old$,
	$new$	if v_effort in ('xhigh', 'max') and coalesce(v_runs not in ('claude-fable-5-2', 'claude-opus-5-5'), true)$new$)
	) as sides(old, new);

select pg_temp.cwf_replace('public.qorpera_get_member_default_models(uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_claude boolean;
$old$, $new$	v_claude boolean;
	v_claude_talks boolean;
$new$),
	($old$	v_claude := public.qorpera_member_claude_default_available(p_profile_id, v_user);
$old$, $new$	v_claude := public.qorpera_member_claude_default_available(p_profile_id, v_user);
	v_claude_talks := public.qorpera_member_claude_conversation_default_open(p_profile_id, v_user);
$new$),
	($old$		when v_row.conversation_model in ('gpt-6.2-sol', 'gpt-6.3-astra') then v_row.conversation_model$old$,
	$new$		when v_row.conversation_model in ('gpt-6.2-sol', 'gpt-6.3-astra', 'claude-fable-5-2', 'claude-opus-5-5')
			then v_row.conversation_model$new$),
	($old$	v_conv_models := '["gpt-6.3-astra","gpt-6.2-sol"]'::jsonb
$old$, $new$	v_conv_models := '["gpt-6.3-astra","gpt-6.2-sol"]'::jsonb
		|| case when v_claude_talks then '["claude-opus-5-5","claude-fable-5-2"]'::jsonb else '[]'::jsonb end
$new$),
	($old$			when model.id = 'gemini-4-neon' then '["low","medium","high","xhigh"]'::jsonb
			else '["low","medium","high"]'::jsonb || public.qorpera_model_policy_thread_efforts(v_policy)$old$,
	$new$			when model.id in ('gemini-4-neon', 'claude-opus-5-5', 'claude-fable-5-2') then '["low","medium","high","xhigh"]'::jsonb
			else '["low","medium","high"]'::jsonb || public.qorpera_model_policy_thread_efforts(v_policy)$new$),
	($old$	from jsonb_array_elements_text('["gpt-6.3-astra","gpt-6.2-sol","gemini-4-neon"]'::jsonb) as model(id);$old$,
	$new$	from jsonb_array_elements_text('["gpt-6.3-astra","gpt-6.2-sol","gemini-4-neon"]'::jsonb
		|| case when v_claude_talks or v_row.conversation_model in ('claude-opus-5-5', 'claude-fable-5-2')
			then '["claude-opus-5-5","claude-fable-5-2"]'::jsonb else '[]'::jsonb end) as model(id);$new$)) as sides(old, new);

select pg_temp.cwf_replace(
	'public.qorpera_set_member_default_models(uuid,text,text,text,text,bigint,text,text,text)'::regprocedure, sides.old, sides.new)
from (values ($old$p_conversation_model not in (
			'gpt-6.2-sol', 'gpt-6.3-astra', 'gemini-4-neon'))$old$,
	$new$p_conversation_model not in (
			'gpt-6.2-sol', 'gpt-6.3-astra', 'gemini-4-neon', 'claude-opus-5-5', 'claude-fable-5-2'))$new$),
	($old$	if p_coding_model in ('claude-fable-5-2', 'claude-opus-5-5')
		and not public.qorpera_member_claude_default_available(p_profile_id, v_user) then$old$,
	$new$	if (p_coding_model in ('claude-fable-5-2', 'claude-opus-5-5')
			and not public.qorpera_member_claude_default_available(p_profile_id, v_user))
		or (p_conversation_model in ('claude-fable-5-2', 'claude-opus-5-5')
			and not public.qorpera_member_claude_conversation_default_open(p_profile_id, v_user)) then$new$)) as sides(old, new);

select pg_temp.cwf_replace('public.qorpera_folder_follow_up_take(uuid,text,uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$v_by uuid; v_taken bigint;$old$, $new$v_by uuid; v_hire uuid; v_taken bigint;$new$),
	($old$		(array_agg(taken.by_user_id order by c.seq nulls last, taken.id) filter (where taken.active))[1]
	into v_taken, v_committed, v_by from taken$old$,
	$new$		(array_agg(taken.by_user_id order by c.seq nulls last, taken.id) filter (where taken.active))[1],
		(array_agg(taken.commit_id order by c.seq nulls last, taken.id) filter (where taken.active))[1]
	into v_taken, v_committed, v_by, v_hire from taken$new$),
	($old$		hired_by_user_id = coalesce(hired_by_user_id, v_by), updated_at$old$,
	$new$		hired_commit_id = case when hired_by_user_id is null then v_hire else hired_commit_id end,
		hired_by_user_id = coalesce(hired_by_user_id, v_by), updated_at$new$)) as sides(old, new);

select pg_temp.cwf_replace('public.qorpera_folder_company_first_run(uuid,uuid,uuid,uuid)'::regprocedure, sides.old, sides.new)
from (values ($old$		source_path_version, startup_assignment)$old$, $new$		source_path_version, startup_assignment, hired_by_member)$new$),
	($old$v_session, v_input, p_path_version, v_body);$old$, $new$v_session, v_input, p_path_version, v_body, true);$new$))
	as sides(old, new);
select pg_temp.cwf_replace('public.qorpera_folder_converge_agent(uuid,uuid,uuid,boolean)'::regprocedure, sides.old, sides.new)
from (values ($old$v_author_member boolean := false;
begin$old$, $new$v_author_member boolean := false;
	v_hire public.qorpera_execution_runs%rowtype; v_claude boolean := false; v_by_member boolean := false;
	v_made public.qorpera_folder_commits%rowtype;
begin$new$),
	($old$	if v_live and ((v_kickoff and v_problem is null) or v_turn) and v_author_member then
		v_sponsor := $old$,
	$new$	if v_live and v_kickoff and v_problem is null and v_author_member then
		select made.* into v_made from public.qorpera_folder_follow_ups work
		join public.qorpera_folder_commits made on made.id = work.hired_commit_id and made.environment_id = work.environment_id
		where work.environment_id = p_environment_id and work.subject_kind = 'agent' and work.subject_id = p_staff_agent_id;
		v_by_member := coalesce(v_made.actor_kind = 'member' and v_made.actor_id = v_author, false)
			and v_made.run_id is null and v_made.turn_run_id is null;
		v_hire := public.qorpera_member_claude_run(coalesce(v_made.run_id, v_made.turn_run_id), v_author);
	end if;
	v_claude := v_live and ((v_kickoff and v_problem is null) or v_turn) and v_author_member and (v_hire.id is not null
		or public.qorpera_session_wants_claude(case when v_kickoff then v_room.session_id else v_input.session_id end, v_author,
			null, case when v_kickoff then v_by_member else v_first.hired_by_member end));
	if v_live and ((v_kickoff and v_problem is null) or v_turn) and v_author_member and not v_claude then
		v_sponsor := $new$),
	($old$	if v_sponsor is not null then
		perform 1 from public.qorpera_execution_sponsor_versions$old$,
	$new$	if v_claude then
		v_sponsor := public.qorpera_member_claude_selection(v_profile, v_author);
	end if;
	if v_sponsor is not null then
		perform 1 from public.qorpera_execution_sponsor_versions$new$),
	($old$				source_path_version, startup_assignment)
			values (v_profile, p_environment_id, p_staff_agent_id, v_room.session_id, v_input_id, v_locked.folder_path_version, v_body);$old$,
	$new$				source_path_version, startup_assignment, hired_by_member)
			values (v_profile, p_environment_id, p_staff_agent_id, v_room.session_id, v_input_id, v_locked.folder_path_version, v_body,
				v_by_member);$new$),
	($old$			v_turn := v_problem is null;
$old$, $new$			if v_hire.id is not null then
				insert into public.qorpera_session_models as choice (session_id, model_id, reasoning_effort, version,
					updated_by_user_id, claude_engine)
				values (v_room.session_id, v_hire.model_id, v_hire.claude_effort, 1, v_author, true)
				on conflict (session_id) do update set model_id = excluded.model_id,
					reasoning_effort = coalesce(choice.reasoning_effort, excluded.reasoning_effort), claude_engine = true,
					version = choice.version + 1, updated_by_user_id = excluded.updated_by_user_id, updated_at = clock_timestamp()
				where choice.model_id is null;
			end if;
			v_turn := v_problem is null;
$new$)) as sides(old, new);

create function public.qorpera_claude_coding_payer(p_profile_id uuid, p_owner_user_id uuid, p_run_binding_id uuid)
returns table(binding_id uuid, version bigint) language sql stable security definer set search_path = '' as $$
	select sponsor.binding_id, sponsor.version
	from public.qorpera_execution_sponsor_versions as sponsor
	join public.qorpera_execution_sponsor_bindings as binding on binding.id = sponsor.binding_id
		and binding.profile_id = p_profile_id and binding.status = 'active'
	join public.qorpera_provider_connections as connection on connection.id = sponsor.provider_connection_id
		and connection.status = 'active'
	where sponsor.binding_id = p_run_binding_id and sponsor.allow_autonomous
		and not exists (select 1 from public.qorpera_execution_sponsor_versions as newer
			where newer.binding_id = sponsor.binding_id and newer.version > sponsor.version)
		and public.qorpera_active_bundle_claude_engine()
		and public.qorpera_claude_payer_stands(sponsor.provider_connection_id, p_profile_id, p_owner_user_id)
$$;

select pg_temp.cwf_replace('public.qorpera_coding_owner_payer(uuid,uuid,text,uuid)'::regprocedure,
	$old$		raise exception 'Coding from a conversation on Claude is not open yet' using errcode = '55000';
	end if;$old$,
	$new$		if p_harness is distinct from 'claude-code' then
			raise exception 'This conversation is on Claude, so its coding runs on Claude Code. Dispatch with harness claude-code.'
				using errcode = '55000';
		end if;
		select payer.binding_id, payer.version into binding_id, version
		from public.qorpera_claude_coding_payer(p_profile_id, p_owner_user_id, p_run_binding_id) as payer;
		if binding_id is null then
			raise exception 'The Claude login this conversation runs on cannot pay for coding right now' using errcode = '42501';
		end if;
		return next;
		return;
	end if;$new$);
select pg_temp.cwf_replace('public.qorpera_coding_owner_problem(uuid,uuid,text,uuid)'::regprocedure,
	$old$		return 'The session owner is not a member of this company';
	end if;
$old$,
	$new$		return 'The session owner is not a member of this company';
	end if;
	if public.qorpera_binding_claude_login(p_run_binding_id) is not null then
		if p_harness is distinct from 'claude-code' then
			return 'This conversation is on Claude, so its coding runs on Claude Code. Dispatch with harness claude-code.';
		end if;
		if not exists (select 1 from public.qorpera_claude_coding_payer(p_profile_id, p_owner_user_id, p_run_binding_id)) then
			return 'The Claude login this conversation runs on cannot pay for coding right now';
		end if;
		return null;
	end if;
$new$);

select pg_temp.cwf_replace(
	'public.qorpera_company_state_worker_rules(uuid,uuid,jsonb,uuid,text,jsonb,jsonb)'::regprocedure, sides.old, sides.new)
from (values ($old$		elsif v_action in ('dispatch','followup')
			and (case when v_action = 'dispatch' then v_species else v_worker.species end) = 'coding'
			and public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is not null then
			v_problem := 'coding from a conversation on Claude is not open yet';
$old$,
	$new$		elsif v_action = 'dispatch' and v_species = 'coding' and v_request ->> 'harness' is distinct from 'claude-code'
			and public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is not null then
			v_problem := 'This conversation is on Claude, so its coding runs on Claude Code. Dispatch with harness claude-code.';
		elsif v_action = 'followup' and v_worker.species = 'coding'
			and (public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null)
				<> (public.qorpera_binding_claude_login(v_worker.owner_sponsor_binding_id) is null) then
			v_problem := case when public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null
				then 'This coding session runs on a Claude login and this conversation does not. Start a new coding session, or let the member answer on this session''s card.'
				else 'This conversation is on Claude and this coding session is not paid by that login. Start a new coding session with harness claude-code, or let the member answer on this session''s card.' end;
$new$),
	($old$			elsif v_species = 'coding' and v_request ->> 'harness' <> 'gemini'
$old$, $new$			elsif v_species = 'coding' and v_request ->> 'harness' <> 'gemini'
				and public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null
$new$),
	($old$			elsif v_worker.harness = 'claude-code' and v_worker.access is distinct from 'write' then
$old$, $new$			elsif v_worker.harness = 'claude-code' and v_worker.access is distinct from 'write'
				and (v_worker.species <> 'coding' or public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null) then
$new$),
	($old$			elsif v_worker.species = 'coding' and v_worker.harness = 'claude-code' and v_worker.claude_login_id is not null
$old$, $new$			elsif v_worker.species = 'coding' and public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is not null
				and public.qorpera_coding_owner_problem(p_profile_id, v_worker.owner_user_id, 'claude-code',
					v_run.sponsor_binding_id) is not null then
				v_problem := public.qorpera_coding_owner_problem(p_profile_id, v_worker.owner_user_id, 'claude-code',
					v_run.sponsor_binding_id);
			elsif v_worker.species = 'coding' and v_worker.harness = 'claude-code' and v_worker.claude_login_id is not null
				and public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is null
$new$)) as sides(old, new);

select pg_temp.cwf_replace('public.qorpera_company_state_index_worker(uuid,uuid,uuid,text,uuid,jsonb)'::regprocedure,
	sides.old, sides.new)
from (values ($old$v_coding_claude_login uuid; v_coding_claude_effort text;$old$,
		$new$v_coding_claude_login uuid; v_coding_claude_effort text;
	v_paid public.qorpera_execution_runs%rowtype;$new$),
	($old$	select * into v_commit from public.qorpera_folder_commits where id = p_commit_id;
$old$, $new$	select * into v_commit from public.qorpera_folder_commits where id = p_commit_id;
	select run.* into v_paid from public.qorpera_execution_runs run where run.id = v_commit.run_id
		and public.qorpera_binding_claude_login(run.sponsor_binding_id) is not null;
$new$),
	($old$				v_coding_claude_effort := coalesce(v_coding_default ->> 'effort', 'high');
$old$, $new$				v_coding_claude_effort := coalesce(v_coding_default ->> 'effort', 'high');
				if v_paid.id is not null then
					v_coding_claude_login := public.qorpera_binding_claude_login(v_paid.sponsor_binding_id);
					if not (v_coding_default ->> 'harness' = 'claude-code'
						and coalesce((v_coding_default ->> 'explicit')::boolean, false)) then
						v_coding_model := v_paid.model_id;
						v_coding_claude_effort := coalesce((select def.coding_effort from public.qorpera_member_default_models def
							where def.user_id = v_commit.requester_id and def.coding_model is null), v_paid.claude_effort, 'high');
					end if;
				end if;
$new$),
	($old$			update public.qorpera_runtime_workers
			set claude_login_id = public.qorpera_coding_claude_login(p_profile_id, coalesce(v_worker.owner_user_id, v_worker.requested_by_user_id))
$old$, $new$			if v_paid.id is not null then
				select payer.binding_id, payer.version into v_binding, v_version
				from public.qorpera_coding_owner_payer(p_profile_id, v_worker.owner_user_id, 'claude-code', v_paid.sponsor_binding_id) payer;
			end if;
			update public.qorpera_runtime_workers
			set claude_login_id = coalesce(public.qorpera_binding_claude_login(v_binding),
					public.qorpera_coding_claude_login(p_profile_id, coalesce(v_worker.owner_user_id, v_worker.requested_by_user_id))),
				owner_sponsor_binding_id = coalesce(v_binding, owner_sponsor_binding_id),
				owner_sponsor_version = coalesce(v_version, owner_sponsor_version)
$new$)) as sides(old, new);

select pg_temp.cwf_replace('public.qorpera_pin_wake_occurrence()'::regprocedure,
	$old$			if public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is not null then
				raise exception 'Coding from a conversation on Claude is not open yet' using errcode = '55000'; end if;
$old$,
	$new$			if public.qorpera_binding_claude_login(v_run.sponsor_binding_id) is distinct from (select
				public.qorpera_binding_claude_login(w.owner_sponsor_binding_id) from public.qorpera_runtime_workers w
				where w.id = new.source_id) then
				raise exception 'A coding session and the conversation that asks for it are paid by the same Claude login'
					using errcode = '55000'; end if;
$new$);
select pg_temp.cwf_replace(
	'public.qorpera_coding_session_login_candidates(public.qorpera_runtime_workers,text)'::regprocedure,
	$old$		and public.qorpera_connection_claude_login(connection.id) is null
$old$,
	$new$		and public.qorpera_connection_claude_login(connection.id) is null
		and public.qorpera_binding_claude_login(p_worker.owner_sponsor_binding_id) is null
$new$);
select pg_temp.cwf_replace('public.qorpera_claude_login_run(uuid,text,jsonb,boolean,boolean)'::regprocedure,
	$old$		or not public.qorpera_claude_worker_lease_live(v_claude) then$old$,
	$new$		or not public.qorpera_claude_worker_lease_live(v_claude)
		or (v_paid.login_id is not null and v_paid.login_id is distinct from v_login.id) then$new$);

select pg_temp.cwf_replace(
	'public.qorpera_coding_turn_failure(public.qorpera_runtime_workers,text)'::regprocedure, sides.old, sides.new)
from (values ($old$	v_rounds integer; v_round text;
$old$, $new$	v_rounds integer; v_round text;
	v_claude constant boolean := public.qorpera_binding_claude_login(p_worker.owner_sponsor_binding_id) is not null;
	v_claude_tail constant text := ' The session stays on Claude. The member can sign in to Claude again in Settings, AI '
		|| 'subscriptions, and then ask for the work again in the conversation.';
$new$),
	($old$		v_report := 'ChatGPT was overloaded or had a server error while Codex worked, so the coding turn stopped. This is '$old$,
	$new$		v_report := case when v_claude then 'Claude was overloaded or had a server error while Claude Code worked'
				else 'ChatGPT was overloaded or had a server error while Codex worked' end
			|| ', so the coding turn stopped. This is '$new$),
	($old$			-- The runtime's own codes that name what happened, not machinery (the web's run-failure.ts reads them so).
$old$, $new$			when v_claude and v_code ~ 'CODING_CLAUDE_(SIGNED_OUT|NOT_OPEN|LOGIN_UNAVAILABLE)$' then
				'Claude did not accept the login that pays for this session, so the coding turn stopped.' || v_claude_tail
			when v_claude and v_code ~ 'CODING_CLAUDE_RATE_LIMITED$' then
				'The Claude plan that pays for this session reached its limit, so the coding turn stopped.'
			when v_code ~ 'CODING_CLAUDE_BUSY$' then
				'Claude was too busy to take this coding session''s work, so the coding turn stopped. The login is fine.'
			-- The runtime's own codes that name what happened, not machinery (the web's run-failure.ts reads them so).
$new$),
	($old$			else 'This coding session''s login cannot pay for work right now, so its turn could not run.' end || v_tail;
$old$, $new$			else 'This coding session''s login cannot pay for work right now, so its turn could not run.' end || v_tail;
		if v_claude then
			v_login := case v_state
				when 'removed' then 'The Claude login that pays for this coding session was signed out, so its turn could not run.'
				when 'needs_sign_in' then 'The Claude login that pays for this coding session needs a new sign-in, so its turn could not run.'
				else 'The Claude login that pays for this coding session cannot pay for work right now, so its turn could not run.' end
				|| v_claude_tail;
		end if;
$new$),
	($old$	if v_usage is not null then
$old$, $new$	if v_usage is not null and v_claude then
		return jsonb_build_object('reason', 'usage_limit', 'summary', replace(replace(v_usage, 'The login paying for this work',
			'The Claude login paying for this work'),
			' The member can also continue it with another of their logins from the agent''s thread.', ''));
	end if;
	if v_usage is not null then
$new$),
	($old$			'This coding session''s login cannot pay for work right now, so its turn could not run.' || v_tail);
$old$, $new$			case when v_claude then 'The Claude login that pays for this coding session cannot pay for work right now, so its turn '
				|| 'could not run.' || v_claude_tail
			else 'This coding session''s login cannot pay for work right now, so its turn could not run.' || v_tail end);
$new$)) as sides(old, new);

drop function pg_temp.cwf_replace(regprocedure, text, text);

do $$
declare v_function regprocedure;
begin
	foreach v_function in array array[
		'public.qorpera_refuse_claude_interface_work(uuid,uuid,boolean)',
		'public.qorpera_claude_payer_full(public.qorpera_execution_runs,uuid)',
		'public.qorpera_card_run(uuid,uuid)',
		'public.qorpera_input_card_run(uuid)',
		'public.qorpera_member_claude_run(uuid,uuid)',
		'public.qorpera_session_wants_claude(uuid,uuid,uuid,boolean)',
		'public.qorpera_input_follows_default(uuid)',
		'public.qorpera_member_claude_selection(uuid,uuid)',
		'public.qorpera_refuse_claude_unavailable()',
		'public.qorpera_conversation_payer(uuid,uuid,uuid,bigint,uuid)',
		'public.qorpera_assert_conversation_payer(uuid,uuid,uuid,uuid)',
		'public.qorpera_claude_run_choice(public.qorpera_execution_runs)',
		'public.qorpera_member_may_talk_on_claude(uuid,uuid)',
		'public.qorpera_member_claude_conversation_default_open(uuid,uuid)',
		'public.qorpera_member_claude_state(uuid,uuid)',
		'public.qorpera_claude_coding_payer(uuid,uuid,uuid)'
	]::regprocedure[] loop
		execute format('revoke all on function %s from public, anon, authenticated, service_role, qorpera_secret_broker',
			v_function);
	end loop;
end $$;
