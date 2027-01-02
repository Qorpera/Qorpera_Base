-- Generated source-only activation; run the rollout gates before applying.
-- After this migration is shipped, use a NEW activation migration for a new bundle.
-- Historical v315 runs/inputs are not silently relabelled as v316.
-- This manifest's runtime needs 20260930539000, 20260930540000, 20260930545000, 20260930546000 and 20260930547000 (live with v191), 20260930550000 (company sites: publish_site and unpublish_site call its functions through the native host; live with v193), 20260930551000 (a coding session's failed turn names why its login cannot pay; its owner moves it to another login), 20260930554000 (the account logins list says enabled only where sign-ins go to the vault), 20260930556000 (github create_repository, which this runtime's connector catalog names), 20260930559000 (a first login choice ranks logins by comparable room; all four live with v194), 20260930560000 (a failed coding turn reads as its own, in plain words), 20260930562000 (private app links: share_app calls its functions through the native host; both live with v195), 20260930563000 (a claim release waits while another provider holds the attempt's machine reservation, instead of counting a dispatch failure; its marker in qorpera_release_runner_job_claim's body; live with v197), 20260930564000 (Claude sign-in in the shared vault, coding only; its table qorpera_claude_logins; live with v198), 20260930565000 (listener routines: a dynamic routine's run may wait for a todo or human task with after, which this runtime's routine tools write; qorpera_routine_listener_state; live with v198), 20260930566000 (good will: a company's monthly share of customer sales; the finance agent's good_will_list/good_will_mark call qorpera_good_will_agent_list and qorpera_good_will_agent_mark; live with v199), 20260930567000 (those two tools join the observed tool operations; its marker in qorpera_record_runtime_observation's body; live with v199), 20260930568000 (a worker's approval card waits in its agent's thread; qorpera_list_member_waiting_approvals; live with v200), 20260930569000 (a coworker message to an agent hired a moment ago waits while it starts; its marker in qorpera_folder_send_coworker_message's body; live with v200), 20260930570000 (routine follow-ups: an open todo brings its agent's dynamic routine run forward; qorpera_routine_follow_up; live with v200), 20260930571000 (good will follow-ups: a card Stripe could not charge is told; qorpera_good_will_card_notice; live with v200), 20260930572000 (save_app and post_app join the observed tool operations; its marker in qorpera_record_runtime_observation's body; live with v200), 20260930573000 (update_wall joins the observed tool operations; its marker in qorpera_record_runtime_observation's body; live with v201), 20260930575000 (work at a usage limit waits on its own login and goes on by itself; the vault's daily usage check qorpera_begin_model_login_usage_recheck, its marker in that body; live with v202), 20260930577000 (a usage-limit wall with no reset holds to the reset its login's reading names; its marker in qorpera_native_account_usage_limit_reset_company's body; live with v203) and 20260930578000 (a question card's option may carry a picture, its preview, which the kernel's validator lets in; its marker in qorpera_interaction_request_valid's body; live with v204); refuse to activate without them on a database past 20260930534000 (a fresh chain in file order reaches them only after this file). v210 carries no migration of its own. 20260930606000, 20260930611000, 20260930615000, 20260930616000 and 20260930617000 (the perf sprint's, recorded on production by hand on 7 Nov) are no need of this runtime, so they are not named here.
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and (to_regprocedure('public.qorpera_memory_run_resume_receipts(jsonb)') is null or not exists (select 1 from pg_proc where oid = to_regprocedure('public.qorpera_folder_assert_run_reads(uuid,jsonb,text[])') and 'lock_timeout=3s' = any(proconfig)) or not exists (select 1 from pg_proc where oid = to_regprocedure('public.qorpera_fence_native_context(uuid,jsonb,text[],jsonb)') and 'lock_timeout=3s' = any(proconfig)) or not exists (select 1 from pg_proc where oid in (to_regprocedure('public.qorpera_folder_send_agent_message(jsonb,text,text,text)'), to_regprocedure('public.qorpera_folder_append_interaction_request(jsonb,uuid,jsonb)'), to_regprocedure('public.qorpera_folder_add_agent_review_rule(jsonb,jsonb)')) and strpos(prosrc, '20260930545000') > 0) or not exists (select 1 from pg_proc where oid in (to_regprocedure('public.qorpera_begin_action_review(jsonb,jsonb)'), to_regprocedure('public.qorpera_record_action_review(jsonb,jsonb)'), to_regprocedure('public.qorpera_send_agent_mail(jsonb,text,jsonb)')) and strpos(prosrc, '20260930546000') > 0) or not exists (select 1 from pg_proc where oid = to_regprocedure('public.qorpera_run_resumes_from_receipts(uuid)') and strpos(prosrc, '20260930547000') > 0) or to_regprocedure('public.qorpera_site_publish_begin(jsonb,text,jsonb,uuid)') is null or to_regprocedure('public.qorpera_choose_coding_session_login(uuid,uuid)') is null or not exists (select 1 from pg_proc where oid = to_regprocedure('public.qorpera_list_account_model_logins(uuid)') and strpos(prosrc, '20260930554000') > 0) or not exists (select 1 from public.qorpera_cloud_connector_operations where connector_id = 'github' and operation_id = 'create_repository' and version = 1 and status = 'active') or to_regprocedure('public.qorpera_native_account_rank(uuid,bigint)') is null or not exists (select 1 from pg_proc where oid = to_regprocedure('public.qorpera_coding_turn_failure(public.qorpera_runtime_workers,text)') and strpos(prosrc, '20260930560000') > 0) or to_regprocedure('public.qorpera_site_share_check(jsonb,text,text,integer)') is null or to_regprocedure('public.qorpera_site_share_app(jsonb,text,jsonb,uuid)') is null or not exists (select 1 from pg_proc where oid = to_regprocedure('public.qorpera_release_runner_job_claim(uuid,uuid,uuid,text)') and strpos(prosrc, '20260930563000') > 0) or to_regclass('public.qorpera_claude_logins') is null or to_regprocedure('public.qorpera_routine_listener_state(uuid,text)') is null or to_regprocedure('public.qorpera_good_will_agent_list(jsonb,text)') is null or to_regprocedure('public.qorpera_good_will_agent_mark(jsonb,jsonb)') is null or not exists (select 1 from pg_proc where oid = to_regprocedure('public.qorpera_record_runtime_observation(uuid,jsonb)') and strpos(prosrc, '20260930567000') > 0) or to_regprocedure('public.qorpera_list_member_waiting_approvals(uuid)') is null or not exists (select 1 from pg_proc where oid = to_regprocedure('public.qorpera_folder_send_coworker_message(jsonb,uuid,text,text,boolean)') and strpos(prosrc, '20260930569000') > 0) or to_regprocedure('public.qorpera_routine_follow_up(public.qorpera_cloud_routines,jsonb)') is null or to_regprocedure('public.qorpera_good_will_card_notice(public.qorpera_good_will_months)') is null or not exists (select 1 from pg_proc where oid = to_regprocedure('public.qorpera_record_runtime_observation(uuid,jsonb)') and strpos(prosrc, '20260930572000') > 0) or not exists (select 1 from pg_proc where oid = to_regprocedure('public.qorpera_record_runtime_observation(uuid,jsonb)') and strpos(prosrc, '20260930573000') > 0) or not exists (select 1 from pg_proc where oid = to_regprocedure('public.qorpera_begin_model_login_usage_recheck(uuid,text,text)') and strpos(prosrc, '20260930575000') > 0) or not exists (select 1 from pg_proc where oid = to_regprocedure('public.qorpera_native_account_usage_limit_reset_company(uuid)') and strpos(prosrc, '20260930577000') > 0) or not exists (select 1 from pg_proc where oid = to_regprocedure('public.qorpera_interaction_request_valid(jsonb)') and strpos(prosrc, '20260930578000') > 0)) then
	raise exception 'Activation requires migrations 20260930539000_memory_run_resume_receipts, 20260930540000_runtime_run_row_read_lock_bound, 20260930545000_memory_run_resume_send_fence, 20260930546000_resume_review_mail_fences, 20260930547000_memory_run_resume_not_after_final, 20260930550000_company_sites, 20260930551000_coding_session_login, 20260930554000_account_login_list_sign_in_url, 20260930556000_github_create_repository, 20260930559000_login_choice_comparable_room, 20260930560000_coding_turn_failure_plain_words, 20260930562000_company_app_sites, 20260930563000_runtime_attempt_reserved_elsewhere_waits, 20260930564000_claude_account_sign_in, 20260930565000_routine_listeners, 20260930566000_good_will, 20260930567000_good_will_tools, 20260930568000_worker_approval_cards_in_agent_thread, 20260930569000_coworker_send_new_hire_waits, 20260930570000_routine_follow_ups, 20260930571000_good_will_follow_ups, 20260930572000_interface_app_tools, 20260930573000_agent_wall_tool, 20260930575000_usage_limit_waits_and_resumes, 20260930577000_usage_wall_holds_to_reading_reset and 20260930578000_question_option_previews'; end if; end $$;
-- The model policy in this manifest needs the thread-effort kernel (20260924120000); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_set_session_model(uuid,text,bigint,text)') is null then
	raise exception 'Activation requires migration 20260924120000_thread_model_effort'; end if; end $$;
-- The coding executor in this manifest plans one machine per member, agent, repository and setup (20260930394000); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_plan_coding_machine(uuid,uuid,text,text)') is null then
	raise exception 'Activation requires migration 20260928549390_coding_machine_identity'; end if; end $$;
-- The Codex build in this manifest sends any number of tool outputs per model request (20260924230000); refuse to activate without it.
do $$ declare v_definition text := coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_record_native_context_view(uuid,jsonb,jsonb)')),'');
begin if v_definition not like '%pg_column_size(p_view) > 16777216%'
	or v_definition like '%jsonb_array_length(p_view -> ''outputs'') > 128%'
	or coalesce((select pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.qorpera_native_context_views'::regclass
		and conname = 'qorpera_native_context_views_view_check'),'') not like '%16777216%' then
	raise exception 'Activation requires migration 20260924230000_runtime_native_view_no_output_count'; end if; end $$;
-- The runtime in this manifest counts open work (20260925112000); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_describe_agent_open_work(jsonb)') is null then
	raise exception 'Activation requires migration 20260925112000_runtime_todo_worker_pages'; end if; end $$;
-- The coding runtime in this manifest reads each turn's own history (20260925113000); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_read_coding_turn_context(jsonb)') is null then
	raise exception 'Activation requires migration 20260925113000_runtime_coding_turn_continuity'; end if; end $$;
-- Email draft cards require the member action kernel and the Gmail draft catalog.
do $$ begin if to_regprocedure('public.qorpera_get_email_draft(uuid,uuid)') is null
	or not exists (select 1 from public.qorpera_cloud_connector_operations where connector_id = 'gmail' and operation_id = 'create_draft' and status = 'active') then
	raise exception 'Activation requires Gmail draft catalog and member email draft migrations'; end if; end $$;
-- Fleet command routing and office selection must be installed before this bundle.
do $$ begin if to_regprocedure('public.qorpera_route_coding_command(jsonb,jsonb,text,uuid,text)') is null
	or to_regprocedure('public.qorpera_place_runtime_office_fleet(jsonb,bigint)') is null then
	raise exception 'Activation requires coding and office fleet migrations'; end if; end $$;
-- The auto-review step in this manifest reads rules and records verdicts through the rules kernel (20260926130000); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_begin_action_review(jsonb,jsonb)') is null
	or to_regprocedure('public.qorpera_await_action_review(jsonb,uuid,boolean,boolean)') is null
	or to_regprocedure('public.qorpera_add_agent_review_rule(jsonb,jsonb)') is null then
	raise exception 'Activation requires migration 20260926130000_runtime_auto_review_rules'; end if; end $$;
-- The kernel in this manifest locks a coding session's rows in one order (20260925117000): every patched function must carry it; refuse to activate without it.
do $$ declare v_missing text; begin
	select string_agg(expected.target, ', ') into v_missing from (values
		('public.qorpera_coding_session_owner_row(uuid)', 'and species = ''coding'';'),
		('public.qorpera_answer_coding_session(uuid,text,uuid)', 'v_worker := public.qorpera_lock_coding_worker(v_worker.id);'),
		('public.qorpera_complete_coding_turn(uuid,uuid,text,text,text,jsonb,jsonb,jsonb,text,integer,jsonb)', 'v_worker := public.qorpera_lock_coding_worker(p_worker_id);'),
		('public.qorpera_begin_coding_turn(uuid,uuid,jsonb)', 'v_worker := public.qorpera_lock_coding_worker(p_worker_id);'),
		('public.qorpera_authorize_coding_machine_run(uuid,uuid,text,jsonb,text)', 'where id = p_worker_id for update;'),
		('public.qorpera_authorize_coding_machine_custody(uuid,text,text,text,text,uuid,uuid)', 'where worker_id = p_worker_id for update; end if;')) expected(target, marker)
	where position(expected.marker in coalesce(pg_get_functiondef(to_regprocedure(expected.target)), '')) = 0;
	if v_missing is not null then
		raise exception 'Activation requires migration 20260925117000_runtime_coding_lock_order (%)', v_missing; end if; end $$;
-- A member's save keeps the routine's schedule position (20260926132000); refuse to activate without it.
do $$ begin if position('and public.qorpera_routine_occurrence_count(new.routine_id) >= v_routine.max_occurrences then' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_routine_occurrence_lifecycle()')),'')) = 0 then
	raise exception 'Activation requires migration 20260926132000_runtime_member_routine_cursor'; end if; end $$;
-- The coding runtime in this manifest reads fitted turn context (20260926162500); refuse to activate without it.
do $$ begin if position('(count(*) filter (where not (sized.running <= 49152 or sized.sequence = v_sequence - 1)))::integer' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_read_coding_turn_context(jsonb)')),'')) = 0 then
	raise exception 'Activation requires migration 20260926162500_runtime_coding_turn_review_fixes'; end if; end $$;
-- A member's Stop reaches room and wake runs in the conversation (20260926183100); refuse to activate without it.
do $$ begin if position('run.source_kind in (''session_turn'',''room_delivery'',''wake'')' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_cancel_session_run_profile_scope(uuid,uuid)')),'')) = 0 then
	raise exception 'Activation requires migration 20260926183100_member_stop_thread_wake_runs'; end if; end $$;
-- A run a member stopped is no failure in the activity list (20260926192436); refuse to activate without it.
do $$ begin if position('when job.cancelled_by_user_id is not null then 0' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_list_staff_execution_activity(uuid)')),'')) = 0 then
	raise exception 'Activation requires migration 20260926192436_member_stop_settled_activity'; end if; end $$;
-- The runtime in this manifest reports a missing parent folder as parent_missing (20260926203300); refuse to activate without it.
do $$ begin if position('''parent_missing''' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_record_runtime_observation(uuid,jsonb)')),'')) = 0 then
	raise exception 'Activation requires migration 20260926203300_company_file_missing_parent'; end if; end $$;
-- Approval cards carry the call as an object (20260926210000); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_action_review_call(text)') is null then
	raise exception 'Activation requires migration 20260926210000_runtime_auto_review_fixes'; end if; end $$;
-- Every coding machine call takes the company fence first (20260925123000): the company folder's since the legacy sweep's F2c (20260930292000), which dropped the gc fence; refuse to activate without each patch.
do $$ begin if position('qorpera_folder_machine_fence(worker.profile_id) from public.qorpera_runtime_workers worker where worker.id = p_worker_id' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_authorize_coding_machine_run(uuid,uuid,text,jsonb,text)')),'')) = 0
	or position('qorpera_folder_machine_fence(worker.profile_id) from public.qorpera_runtime_workers worker where worker.id = p_worker_id' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_plan_coding_machine(uuid,uuid,text,text)')),'')) = 0
	or position('qorpera_folder_machine_fence(machine.profile_id) from public.qorpera_coding_machines machine where machine.id = p_machine_id' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_suspend_coding_machine(uuid,text,text,text)')),'')) = 0
	or position('qorpera_folder_machine_fence(machine.profile_id) from public.qorpera_coding_machines machine where machine.id = p_machine_id' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_release_coding_machine(uuid,text,text,text)')),'')) = 0
	or position('where authority.id = p_broker_authority_id) for key share;' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_authorize_coding_repository_credential(uuid,text,uuid,uuid,text,jsonb)')),'')) = 0 then
	raise exception 'Activation requires migration 20260925123000_runtime_coding_machine_lock_order'; end if; end $$;
-- The orchestrator shipped with this cut raises a routine's first slot (20260927020000); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_advance_routine_next_due(uuid,bigint,text,timestamptz,timestamptz)') is null
	or position('and (cursor.last_scheduled_for is null' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_routine_next_run_at(uuid)')),'')) = 0 then
	raise exception 'Activation requires migration 20260927020000_runtime_routine_first_slot'; end if; end $$;
-- NAS replica copies take the company fence first in the storage quota trigger, and the legacy run enqueue
-- does not (20260927150000); refuse otherwise.
do $$ declare v_wrong text; begin
	select string_agg(target, ', ') into v_wrong from (values
		('public.qorpera_enforce_company_storage_quota()', true),
		('public.qorpera_enqueue_execution_run(uuid,uuid,uuid,text,uuid,uuid,uuid,bigint,uuid,bigint,text,text,jsonb,text,text,uuid[],uuid)', false)) expected(target, fenced)
	where (position('qorpera_lock_profile_gc_fence' in coalesce(pg_get_functiondef(to_regprocedure(target)), '')) > 0) <> fenced
		or (target = 'public.qorpera_enforce_company_storage_quota()'
			and position('if new.user_metadata -> ''qorpera_nas_replica'' = ''true''::jsonb and auth.role() = ''service_role'' then' in pg_get_functiondef(to_regprocedure(target))) = 0);
	if v_wrong is not null then
		raise exception 'Activation requires migration 20260927150000_company_file_writer_fence (%)', v_wrong; end if; end $$;
-- A closed computer panel takes its wake back (20260927110000); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_withdraw_runtime_office_wake(jsonb,bigint,uuid)') is null
	or position('qorpera_runtime_office_wake_withdrawn(c)' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_reconcile_runtime_office_idle(jsonb,bigint,uuid,text,integer)')),'')) = 0 then
	raise exception 'Activation requires migration 20260927110000_runtime_office_wake_withdrawal'; end if; end $$;
-- The model policy in this manifest declares thread fast mode (20260927161500); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_set_session_service_tier(uuid,text,bigint)') is null then
	raise exception 'Activation requires migration 20260927161500_thread_fast_mode'; end if; end $$;
-- The node observer and login gateway in this release attach and report a shared execution host's identity devices (20260927190000); refuse to activate without it.
do $$ begin if coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_runtime_node_inventory_context(uuid)')),'') not like '%acceptedIdentities%'
	or coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_observe_runtime_node_inventory(jsonb,text,jsonb)')),'') not like '%Node inventory reports identity devices its policy does not declare%'
	or coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_enroll_runtime_node_inventory(jsonb)')),'') not like '%identityVolumes%' then
	raise exception 'Activation requires migration 20260927190000_runtime_exec_host_identity_devices'; end if; end $$;
-- The runtime in this manifest observes read_skill, search_skills and update_skill (20260928032000); refuse to activate without it.
do $$ begin if position('''read_skill'',''search_skills'',''update_skill''' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_record_runtime_observation(uuid,jsonb)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928032000_runtime_agent_skills'; end if; end $$;
-- The node observer in this release reads a declared build space (20260928180500); refuse to activate without it.
do $$ begin if position('BUILD_SPACE_EXCEEDED' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_observe_runtime_node_inventory(jsonb,text,jsonb)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928180500_runtime_node_build_space'; end if; end $$;
-- Orchestrators of a switched-off node claim nothing new (20260928180700); refuse to activate without it.
do $$ begin if position('qorpera_runtime_orchestrator_nodes(v_adapter)' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_claim_runner_job_for_orchestrator(uuid,uuid,integer)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928180700_runtime_node_serving_switch'; end if; end $$;
-- A run is claimed only by an orchestrator that declared its bundle (20260928182000); refuse to activate without it.
do $$ begin if position('declared.runtime_bundle_sha256' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_claim_runner_job_for_orchestrator(uuid,uuid,integer)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928182000_runtime_orchestrator_runtime_bundle'; end if; end $$;
-- Runs follow the placement: fast hosts claim first, overflow after (20260928183000); refuse to activate without it.
do $$ begin if position('qorpera_runtime_claim_turn(p_orchestrator_id, job, run)' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_claim_runner_job_for_orchestrator(uuid,uuid,integer)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928183000_runtime_runs_follow_placement'; end if; end $$;
-- The node observer lists the fast host by its role and pins its image to a node release (20260928186000); refuse to activate without it.
do $$ begin if position('''INSTANCE_IMAGE_NOT_RELEASED''' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_observe_runtime_node_inventory(jsonb,text,jsonb)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928186000_runtime_node_exec_host_role'; end if; end $$;
-- Coding sessions keep their attachments between turns (20260928187000); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_keep_coding_attachments(uuid,text,text,text,jsonb)') is null then
	raise exception 'Activation requires migration 20260928187000_runtime_coding_session_standby'; end if; end $$;
-- A run's payer must serve its requester (the member who started the work pays) (20260928230000); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_sponsor_serves_requester(uuid,uuid,bigint,uuid)') is null then
	raise exception 'Activation requires migration 20260928230000_runtime_member_who_started_pays'; end if; end $$;
-- Wakes pin the starter's own sponsor (20260928230000); refuse to activate without it.
do $$ begin if position('qorpera_starter_sponsor(new.profile_id, new.requested_by_user_id' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_pin_wake_occurrence()')),'')) = 0 then
	raise exception 'Activation requires migration 20260928230000_runtime_member_who_started_pays'; end if; end $$;
-- Runs refuse a payer that does not serve the requester (20260928230000); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_trigger where tgname = 'qorpera_execution_run_payer_serves_requester' and tgrelid = 'public.qorpera_execution_runs'::regclass) then
	raise exception 'Activation requires migration 20260928230000_runtime_member_who_started_pays'; end if; end $$;
-- A member's pinned logins follow their live login (20260928231000); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_move_member_login_pins(uuid,uuid,uuid,uuid)') is null then
	raise exception 'Activation requires migration 20260928231000_runtime_member_login_pins_follow'; end if; end $$;
-- A pending runner without a machine can be rebound to another provider (20260928235000); refuse to activate without it.
do $$ begin if position('A pending runner no machine was ever reserved for' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_provision_execution_runner(uuid,uuid,text,text)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928235000_runtime_runner_rebind_pending'; end if; end $$;
-- The vault renews idle logins (20260928236000); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_take_idle_model_login_renewal(uuid,text)') is null then
	raise exception 'Activation requires migration 20260928236000_runtime_model_login_upkeep'; end if; end $$;
-- The folder feed answers machines polling for changes (20260928237000); refuse to activate without it.
do $$ begin if position('''schema'',''qorpera.folder-feed/v1''' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_folder_feed(uuid,jsonb,bigint,integer,jsonb)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928237000_folder_core_feed'; end if; end $$;
-- Several company machines per company, computers as seats; scale-out ships switched off (20260928237200); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_runtime_office_scale_out') is null then
	raise exception 'Activation requires migration 20260928237200_runtime_company_computer_seats'; end if; end $$;
-- Node inventory takes allocation rows in one order, key share first (20260928242000); refuse to activate without it.
do $$ begin if position('for key share' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_observe_runtime_node_inventory(jsonb,text,jsonb)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928242000_runtime_inventory_allocation_lock_order'; end if; end $$;
-- The vault switches a replaced node login off by itself (20260928243500); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_switch_off_replaced_node_logins(uuid,text)') is null then
	raise exception 'Activation requires migration 20260928243500_runtime_model_login_switch_off'; end if; end $$;
-- An agent never waits for a full company machine; its start picks the machine at call time (20260928244200); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_runtime_office_start_decision(public.qorpera_runtime_offices)') is null then
	raise exception 'Activation requires migration 20260928244200_runtime_company_computer_no_wait'; end if; end $$;
-- Computer hours are metered per company (20260928248000); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_computer_hour_log') is null then
	raise exception 'Activation requires migration 20260928248000_runtime_computer_hours_meter'; end if; end $$;
-- Several founders per company (20260928248100); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_company_founders(uuid)') is null then
	raise exception 'Activation requires migration 20260928248100_company_founders'; end if; end $$;
-- The founding table for a new company (20260928248200); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_start_company_founding(uuid,bigint,uuid)') is null then
	raise exception 'Activation requires migration 20260928248200_company_founding_lobby'; end if; end $$;
-- Metered computer hours are charged as a dry run (20260928248300); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_computer_hour_draws') is null then
	raise exception 'Activation requires migration 20260928248300_runtime_computer_hours_ledger'; end if; end $$;
-- Computer hours payments in Stripe test mode (20260928248910); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_computer_hour_stripe_events') is null then
	raise exception 'Activation requires migration 20260928248910_runtime_computer_hours_payments'; end if; end $$;
-- A company that has used its agents can be deleted (20260928248920); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_purge_company(uuid)') is null then
	raise exception 'Activation requires migration 20260928248920_company_delete_after_runs'; end if; end $$;
-- The shared vault's broker principal registers new companies (20260928248930); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_cloud_secret_broker_principals') is null then
	raise exception 'Activation requires migration 20260928248930_runtime_vault_by_default'; end if; end $$;
-- Node health receipts are deleted by the hourly receipt retention, not by each health observation (20260930485000): an early migration, applied in production before this activation; on the release branch it sorts after it, so cut181-roll.sh prodcheck proves it, not a guard.
-- Hours are not credited to a company that is gone or being deleted (20260928248970); refuse to activate without it.
do $$ begin if not exists(select 1 from pg_trigger where tgname = 'qorpera_computer_hour_credit_company_guard' and not tgisinternal) then
	raise exception 'Activation requires migration 20260928248970_computer_hour_credits_deleted_company'; end if; end $$;
-- A machine's folder authority names each parent resource (20260928249000); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_folder_parent_resource(uuid,text)') is null then
	raise exception 'Activation requires migration 20260928249000_folder_core_authority'; end if; end $$;
-- The company state files index vision and agents (20260928249020); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_company_state_path_problems(text,boolean)') is null then
	raise exception 'Activation requires migration 20260928249020_folder_state_vision_agents'; end if; end $$;
-- The company state files index groups and sections (20260928249100); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_company_state_index_group(uuid,uuid,uuid,uuid,text,uuid,jsonb)') is null then
	raise exception 'Activation requires migration 20260928249100_folder_state_groups_sections'; end if; end $$;
-- The company state files index connections (20260928249140); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_folder_connection_index') is null then
	raise exception 'Activation requires migration 20260928249140_folder_state_connections'; end if; end $$;
-- A founder can ask to delete a company (20260928249150); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_request_company_deletion(uuid,uuid)') is null then
	raise exception 'Activation requires migration 20260928249150_company_delete_request'; end if; end $$;
-- Founders get hour notices by email (20260928249160); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_computer_hour_notices') is null then
	raise exception 'Activation requires migration 20260928249160_runtime_computer_hour_notices'; end if; end $$;
-- Deleting an account keeps its companies; the last member cannot leave (20260928249180); refuse to activate without it.
do $$ begin if position('The last member cannot leave; delete the company instead' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_guard_founder_departure()')),'')) = 0 then
	raise exception 'Activation requires migration 20260928249180_account_deletion_keeps_companies'; end if; end $$;
-- The company state files index rules (20260928249190); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_company_state_index_rule(uuid,uuid,uuid,uuid,text,uuid,jsonb)') is null then
	raise exception 'Activation requires migration 20260928249190_folder_state_rules'; end if; end $$;
-- A company with no hours left does not wait (20260928249200); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_company_at_zero(uuid,timestamptz)') is null then
	raise exception 'Activation requires migration 20260928249200_runtime_computer_hours_zero_wait'; end if; end $$;
-- A failed start moves the run to its next attempt on another node (20260928249240); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_runtime_run_start_failures') is null then
	raise exception 'Activation requires migration 20260928249240_runtime_failed_start_next_attempt'; end if; end $$;
-- A company at zero hours keeps its own state (20260928249250); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_computer_hour_zero_state') is null then
	raise exception 'Activation requires migration 20260928249250_runtime_computer_hours_zero_state'; end if; end $$;
-- Agents start company machines (20260928259050); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_admit_company_machine(uuid,text)') is null then
	raise exception 'Activation requires migration 20260928259050_runtime_company_machines'; end if; end $$;
-- Workers use machines too (20260928259055); refuse to activate without it.
do $$ begin if position('(public.qorpera_run_worker(v_receipt.run_id)).id is null' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_native_machine_start(jsonb,text,text,uuid,text)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928259055_runtime_machine_workers'; end if; end $$;
-- The company state files index todos (20260928259210); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_company_state_todo_key(text)') is null then
	raise exception 'Activation requires migration 20260928259210_folder_state_todos'; end if; end $$;
-- Runner guests still waiting after their job ended are retired (20260928259220); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_runtime_ended_runners(uuid[])') is null then
	raise exception 'Activation requires migration 20260928259220_runtime_ended_runners'; end if; end $$;
-- The folder hook targets take the company row at rank 0 (20260928259230); refuse to activate without it.
do $$ begin if position('rank := 0; tbl := ''qorpera_profiles''' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_folder_structured_targets(uuid,jsonb,jsonb)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928259230_folder_core_views'; end if; end $$;
-- Events reach the company through hooks (20260928259260); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_event_hooks') is null then
	raise exception 'Activation requires migration 20260928259260_runtime_event_intake'; end if; end $$;
-- Runs get an hour to finish after hours run out (20260928259270); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_computer_hour_finish_window_over(uuid,timestamptz)') is null then
	raise exception 'Activation requires migration 20260928259270_runtime_computer_hours_finish_window'; end if; end $$;
-- Members can ask whether the company waits for hours (20260928259280); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_company_waiting_for_hours(uuid)') is null then
	raise exception 'Activation requires migration 20260928259280_company_waiting_for_hours'; end if; end $$;
-- The zero checks are bounded (20260928259300); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_computer_hour_left_many(uuid[])') is null then
	raise exception 'Activation requires migration 20260928259300_runtime_computer_hours_bounded_checks'; end if; end $$;
-- The company state files index routines (20260928259310); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_company_state_index_routine') is null then
	raise exception 'Activation requires migration 20260928259310_folder_state_routines'; end if; end $$;
-- A deleted company's Company Computer is retired (20260928259320); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_retire_runtime_office(jsonb,jsonb)') is null then
	raise exception 'Activation requires migration 20260928259320_runtime_office_retirement'; end if; end $$;
-- Members see the hours left (20260928259330); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_computer_hour_member_hours_left(uuid,uuid)') is null then
	raise exception 'Activation requires migration 20260928259330_company_hours_left_read'; end if; end $$;
-- Machine tools are offered only once a node can serve them (20260928259350); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_company_machines_available()') is null then
	raise exception 'Activation requires migration 20260928259350_runtime_company_machines_gate'; end if; end $$;
-- Legacy paths refuse folder-v2 companies (20260928259430); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_company_is_folder_v2(uuid)') is null then
	raise exception 'Activation requires migration 20260928259430_folder_core_refusals'; end if; end $$;
-- Agents wake on events through today's routines (20260928269290); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_read_agent_event(jsonb,jsonb)') is null then
	raise exception 'Activation requires migration 20260928269290_runtime_event_wakes'; end if; end $$;
-- A deleted company's agent machines are deleted with it (20260928269360); refuse to activate without it.
do $$ begin if position('agentMachinesDeleted' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_stop_company_work(uuid)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928269360_runtime_company_delete_machines'; end if; end $$;
-- Agent folders by storage core and the routine login setup (20260928269440); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_prepare_routine_login(jsonb)') is null then
	raise exception 'Activation requires migration 20260928269440_folder_state_run_facts'; end if; end $$;
-- A deleted company's sign-in identities are retired (20260928269450); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_company_identities_retirable(uuid)') is null then
	raise exception 'Activation requires migration 20260928269450_runtime_identity_retirement'; end if; end $$;
-- A deleted company's storage is removed (20260928269480); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_company_storage_deletions') is null then
	raise exception 'Activation requires migration 20260928269480_company_storage_deletion'; end if; end $$;
-- A deleted company's connector tokens are revoked (20260928269500); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_company_token_revocations_open(uuid)') is null then
	raise exception 'Activation requires migration 20260928269500_connector_token_revocation'; end if; end $$;
-- Threads open at their newest messages (20260928279410); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_catalog.pg_proc where proname = 'qorpera_read_session_events_tail' and pronamespace = 'public'::regnamespace) then
	raise exception 'Activation requires migration 20260928279410_transcript_tail_read'; end if; end $$;
-- The folder core's run fence (20260928279470); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_catalog.pg_proc where proname = 'qorpera_folder_tool_run' and pronamespace = 'public'::regnamespace) then
	raise exception 'Activation requires migration 20260928279470_folder_core_run_fence'; end if; end $$;
-- The folder core's byte path (20260928279520); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_folder_upload_intents') is null then
	raise exception 'Activation requires migration 20260928279520_folder_core_bytes'; end if; end $$;
-- The folder core's run receipts (20260928279540); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_catalog.pg_proc where proname = 'qorpera_folder_begin_run_receipt' and pronamespace = 'public'::regnamespace) then
	raise exception 'Activation requires migration 20260928279540_folder_core_run_receipts'; end if; end $$;
-- The folder core's run effects (20260928279560); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_catalog.pg_proc where proname = 'qorpera_folder_send_agent_message' and pronamespace = 'public'::regnamespace) then
	raise exception 'Activation requires migration 20260928279560_folder_core_run_effects'; end if; end $$;
-- Internal functions are closed to the API roles (20260928279570); refuse to activate without it.
do $$ begin if has_function_privilege('anon', 'public.qorpera_reserve_execution_sponsor_authority(uuid)', 'execute') then
	raise exception 'Activation requires migration 20260928279570_revoke_api_role_function_grants'; end if; end $$;
-- The folder core's run wakes (20260928279580); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_catalog.pg_proc where proname = 'qorpera_folder_admit_wakes' and pronamespace = 'public'::regnamespace) then
	raise exception 'Activation requires migration 20260928279580_folder_core_run_wakes'; end if; end $$;
-- The folder core's run completion (20260928279600); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_catalog.pg_proc where proname = 'qorpera_folder_complete_run_job' and pronamespace = 'public'::regnamespace) then
	raise exception 'Activation requires migration 20260928279600_folder_core_run_completion'; end if; end $$;
-- The API roles lose the staff activity list; validators stay with service_role (20260928289610); refuse to activate without it.
do $$ begin if has_function_privilege('anon', 'public.qorpera_list_staff_execution_activity(uuid)', 'execute') then
	raise exception 'Activation requires migration 20260928289610_api_role_grant_guard'; end if; end $$;
-- The folder core's member actions (20260928289620); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_catalog.pg_proc where proname = 'qorpera_folder_company_enter' and pronamespace = 'public'::regnamespace) then
	raise exception 'Activation requires migration 20260928289620_folder_core_member_actions'; end if; end $$;
-- Company mailboxes receive email as event deliveries (20260928299650); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_receive_mail(text,text[],text)') is null then
	raise exception 'Activation requires migration 20260928299650_runtime_company_mailboxes'; end if; end $$;
-- A node refuses new machines while a company has no computer hours (20260928309700); refuse to activate without it.
do $$ begin if position('COMPUTER_HOURS_EXHAUSTED' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_reserve_runtime_node_machine(uuid,text,text,text,text,text,bigint,bigint)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928309700_runtime_computer_hours_node_refusal'; end if; end $$;
-- The folder quota is checked before the write (20260928309710); refuse to activate without it.
do $$ begin if position('qorpera_folder_storage_quota_check' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_folder_authorize_object_upload(uuid,jsonb,uuid,text,bigint)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928309710_folder_core_quota_before_write'; end if; end $$;
-- Company Computers wait and power off at zero hours (20260928309720); refuse to activate without it.
do $$ begin if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'qorpera_runtime_office_idle_cycles' and column_name = 'wake_reported_at') then
	raise exception 'Activation requires migration 20260928309720_runtime_computer_hours_zero_offices'; end if; end $$;
-- Agents send mail from company mailboxes (20260928309740); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_send_agent_mail(jsonb,text,jsonb)') is null then
	raise exception 'Activation requires migration 20260928309740_runtime_company_mail_sending'; end if; end $$;
-- Batched observation writes and their retention (20260928319370); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_record_runtime_observation_batch') is null then
	raise exception 'Activation requires migration 20260928319370_runtime_observation_batches_retention'; end if; end $$;
-- Orchestrator wake-ups over Realtime, switched off (20260928319550); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_orchestrator_wake_settings') is null then
	raise exception 'Activation requires migration 20260928319550_runtime_orchestrator_wake'; end if; end $$;
-- The folder core's member answers (20260928319670); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_folder_enter_agent_thread') is null then
	raise exception 'Activation requires migration 20260928319670_folder_core_member_answers'; end if; end $$;
-- Agents' machines wait at zero computer hours (20260928319730); refuse to activate without it.
do $$ begin if position('COMPUTER_HOURS_EXHAUSTED' in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_admit_company_machine(uuid,text)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928319730_runtime_computer_hours_zero_agent_machines'; end if; end $$;
-- Coding machines at zero behind their own switch (20260928319760); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_company_coding_at_zero') is null then
	raise exception 'Activation requires migration 20260928319760_runtime_computer_hours_zero_coding'; end if; end $$;
-- Agents list todos from the folder index (20260928319770); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_folder_agent_todos') is null then
	raise exception 'Activation requires migration 20260928319770_folder_state_agent_todo_list'; end if; end $$;
-- Mail sender names cannot read as Qorpera (20260928319810); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_mail_name_reads_as_qorpera') is null then
	raise exception 'Activation requires migration 20260928319810_runtime_company_mail_sender_names'; end if; end $$;
-- Members' functions check membership before the company fence (20260928329660); refuse to activate without it.
do $$ begin if position($m$if not exists(select 1 from public.qorpera_profile_members where profile_id=v_company and user_id=auth.uid()) then$m$ in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_member_office_catalog(uuid,uuid)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928329660_member_auth_before_company_fence'; end if; end $$;
-- ChatGPT plan logins, switched off (20260928329830); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_begin_chatgpt_plan_sign_in') is null then
	raise exception 'Activation requires migration 20260928329830_runtime_chatgpt_plan_login'; end if; end $$;
-- Readers share the company fence (20260928339380); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_company_fence_shared') is null then
	raise exception 'Activation requires migration 20260928339380_company_fence_shared_readers'; end if; end $$;
-- One call fences the native context (20260928339400); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_fence_native_context') is null then
	raise exception 'Activation requires migration 20260928339400_runtime_one_call_context_fence'; end if; end $$;
-- Object RPCs keep a lock budget (20260928339630); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_object_rpc_lock_budget') is null then
	raise exception 'Activation requires migration 20260928339630_object_rpc_lock_budget'; end if; end $$;
-- Folder byte functions have a 2 s lock budget (20260928339780); refuse to activate without it.
do $$ begin if not coalesce((select proconfig @> array['lock_timeout=2s'] from pg_proc where oid = to_regprocedure('public.qorpera_folder_open_upload(uuid,jsonb,text)')), false) then
	raise exception 'Activation requires migration 20260928339780_folder_core_byte_lock_budget'; end if; end $$;
-- Only a connection's owner may revoke it (20260928339790); refuse to activate without it.
do $$ begin if position($m$coalesce(v_connection.owner_user_id = auth.uid() and p_status = 'revoked', false)$m$ in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_set_provider_connection_status(uuid,uuid,text)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928339790_provider_connection_revoke_owner_only'; end if; end $$;
-- Quiet coding check-ins (20260928349850; asked by the folder drain since 20260928519100, and the legacy ask went in the legacy sweep's F3a, 20260930294000); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_coding_quiet_mark(timestamptz)') is null then
	raise exception 'Activation requires migration 20260928349850_runtime_coding_quiet_checkins'; end if; end $$;
-- Folder object garbage collection, switched off (20260928349860); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_folder_object_gc') is null then
	raise exception 'Activation requires migration 20260928349860_folder_core_object_gc'; end if; end $$;
-- Archiving a coding session cancels its queued quiet question (20260928349870); refuse to activate without it.
do $$ begin if position($m$occurrence_key like 'coding-quiet:%'$m$ in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_archive_coding_worker(public.qorpera_runtime_workers,text,uuid,uuid,uuid)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928349870_runtime_coding_quiet_checkins_zero'; end if; end $$;
-- A usage limit stops the run (20260928349910); refuse to activate without it.
do $$ begin if position($m$v_handoff := null;$m$ in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_fail_runner_job(uuid,text,uuid,text,text,boolean)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928349910_runtime_usage_limit_stops_work'; end if; end $$;
-- A run starts in one round trip (20260928359930); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_start_runner_assignment') is null then
	raise exception 'Activation requires migration 20260928359930_runtime_runner_start'; end if; end $$;
-- The rules a ChatGPT plan login keeps, switched off (20260928359950); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_connection_plan_awaits_consent') is null then
	raise exception 'Activation requires migration 20260928359950_runtime_chatgpt_plan_rules'; end if; end $$;
-- Deleting a company ends its ChatGPT plan logins, switched off (20260928359960); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_revoke_company_chatgpt_plan_logins') is null then
	raise exception 'Activation requires migration 20260928359960_runtime_chatgpt_plan_company_delete'; end if; end $$;
-- What the web reads for ChatGPT plan logins, switched off (20260928369970); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_record_chatgpt_plan_routine_offer') is null then
	raise exception 'Activation requires migration 20260928369970_runtime_chatgpt_plan_member_reads'; end if; end $$;
-- A plan's consent only through its member's own switch (20260928369980); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_set_chatgpt_plan_work_while_away') is null then
	raise exception 'Activation requires migration 20260928369980_runtime_chatgpt_plan_consent_guard'; end if; end $$;
-- A routine version's resume fields (20260928369985; turning a plan on resumes no routine since the legacy sweep's F3a, 20260930294000); refuse to activate without them.
do $$ begin if not exists(select 1 from information_schema.columns where table_schema='public' and table_name='qorpera_cloud_routine_versions' and column_name='resume_reason') then
	raise exception 'Activation requires migration 20260928369985_runtime_chatgpt_plan_turn_on_resumes'; end if; end $$;
-- Coding takes a login that may work while away (20260928379920); refuse to activate without it.
do $$ begin if position($m$20260929992000$m$ in coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_coding_owner_sponsor(uuid,uuid,text)')),'')) = 0 then
	raise exception 'Activation requires migration 20260928379920_runtime_coding_payer_consented_first'; end if; end $$;
-- The usage-limit signal reaches the member (20260928379930); refuse to activate without it.
do $$ begin if to_regproc('public.qorpera_coding_turn_usage_limit') is null then
	raise exception 'Activation requires migration 20260928379930_runtime_usage_limit_payer'; end if; end $$;
-- Folder member management: the member-change prelude (20260928399690); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_folder_member_change_enter(uuid,uuid,text)') is null then
	raise exception 'Activation requires migration 20260928399690_folder_core_member_management'; end if; end $$;
-- The folder review recorder (20260928399890); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_folder_record_review(jsonb,jsonb)') is null then
	raise exception 'Activation requires migration 20260928399890_folder_core_review_recorder'; end if; end $$;
-- Restricted hire and the hire writer's review (20260928399940); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_folder_agent_delegates_default(uuid,uuid)') is null then
	raise exception 'Activation requires migration 20260928399940_folder_state_restricted_hire'; end if; end $$;
-- Routine resume rule and the routine read (20260928399960); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_folder_agent_routines(uuid,jsonb,jsonb)') is null then
	raise exception 'Activation requires migration 20260928399960_folder_state_routine_resume_and_read'; end if; end $$;
-- A refresh request's expiry from its own creation time (20260928409940); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_account_refresh_expiry_from_created()') is null then
	raise exception 'Activation requires migration 20260928409940_runtime_account_refresh_expiry_from_created'; end if; end $$;
-- The runs switch and placement by bundle (20260928409960); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_set_runtime_node_runs(uuid,boolean,bigint,text)') is null then
	raise exception 'Activation requires migration 20260928409960_runtime_node_runs_switch'; end if; end $$;
-- Signed webhooks checked by the vault (20260928409980); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_claim_event_verifications(uuid,text,integer)') is null then
	raise exception 'Activation requires migration 20260928409980_runtime_event_signed_hooks'; end if; end $$;
-- Native host entry points without the service key (20260928409985); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_native_host_call(uuid,text,text,jsonb)') is null then
	raise exception 'Activation requires migration 20260928409985_runtime_native_host_call'; end if; end $$;
-- A job's end ends its presence device and screen leases (20260928419960); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_native_presence_end()') is null then
	raise exception 'Activation requires migration 20260928419960_runtime_native_host_end_cleanup'; end if; end $$;
-- The vault's records for company website accounts (20260928419970); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_company_accounts') is null then
	raise exception 'Activation requires migration 20260928419970_runtime_company_accounts'; end if; end $$;
-- Vault changes take the company row before the secret (20260928419980); refuse to activate without it.
do $$ begin if position('20260929999900' in pg_get_functiondef('public.qorpera_revoke_cloud_secret(uuid,uuid)'::regprocedure)) = 0 then
	raise exception 'Activation requires migration 20260928419980_runtime_cloud_secret_lock_order'; end if; end $$;
-- Human-task and contact files in the folder core (20260928429900); refuse to activate without it.
do $$ begin if position('20260929999000' in pg_get_functiondef('public.qorpera_company_state_parse_problems(text,jsonb)'::regprocedure)) = 0 then
	raise exception 'Activation requires migration 20260928429900_folder_state_human_tasks_contacts'; end if; end $$;
-- Company account fill, database side (20260928429975); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_company_computer_fill_key_valid(text)') is null then
	raise exception 'Activation requires migration 20260928429975_runtime_company_account_fill'; end if; end $$;
-- find_mail and plus addresses (20260928429982); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_find_agent_mail(jsonb,jsonb)') is null then
	raise exception 'Activation requires migration 20260928429982_runtime_company_mail_find_and_tags'; end if; end $$;
-- The human-task index (20260928429986); refuse to activate without it.
do $$ begin if position('20260929999980' in pg_get_functiondef('public.qorpera_folder_structured_targets(uuid,jsonb,jsonb)'::regprocedure)) = 0 then
	raise exception 'Activation requires migration 20260928429986_folder_state_human_task_index'; end if; end $$;
-- Vault checks refuse a missing proof (20260928429988); refuse to activate without it.
do $$ begin if position('20260929999990' in pg_get_functiondef('public.qorpera_describe_cloud_secret_capture(uuid,text,uuid,text)'::regprocedure)) = 0 then
	raise exception 'Activation requires migration 20260928429988_runtime_cloud_secret_null_safe_checks'; end if; end $$;
-- The folder core checks a website account's connection file (20260928439950); refuse to activate without it.
do $$ begin if position('20260929999950' in pg_get_functiondef('public.qorpera_company_state_parse_problems(text,jsonb)'::regprocedure)) = 0 then
	raise exception 'Activation requires migration 20260928439950_folder_state_website_accounts'; end if; end $$;
-- The account mail mark (20260928439960); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_company_account_mail(uuid,uuid,text[])') is null then
	raise exception 'Activation requires migration 20260928439960_runtime_company_account_mail'; end if; end $$;
-- The account tool's database side (20260928439965); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_find_company_accounts(jsonb,jsonb)') is null then
	raise exception 'Activation requires migration 20260928439965_runtime_company_account_tool'; end if; end $$;
-- The run's own folder view for search (20260928439970); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_folder_run_view_open(uuid,jsonb)') is null then
	raise exception 'Activation requires migration 20260928439970_folder_run_view_open'; end if; end $$;
-- Overflow waits for every fast host (20260928439975); refuse to activate without it.
do $$ begin if position('20260929999997' in pg_get_functiondef('public.qorpera_runtime_claim_turn(uuid,public.qorpera_runner_jobs,public.qorpera_execution_runs)'::regprocedure)) = 0 then
	raise exception 'Activation requires migration 20260928439975_runtime_overflow_waits_for_fast_hosts'; end if; end $$;
-- Members read company mail (20260928439980); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_company_mail_message_ids_due(integer)') is null then
	raise exception 'Activation requires migration 20260928439980_runtime_company_mail_member_read'; end if; end $$;
-- Machine commands record the member their run works for (20260928449950); refuse to activate without it.
do $$ begin if exists(select 1 from information_schema.columns where table_schema = 'public' and table_name = 'qorpera_company_machine_commands' and column_name = 'requested_by_user_id') is not true then
	raise exception 'Activation requires migration 20260928449950_runtime_machine_command_requester'; end if; end $$;
-- The folder search tool's observation name (20260928449960); refuse to activate without it.
do $$ begin if position('''company_search''' in pg_get_functiondef('public.qorpera_record_runtime_observation(uuid,jsonb)'::regprocedure)) = 0 then
	raise exception 'Activation requires migration 20260928449960_folder_company_search'; end if; end $$;
-- _member_message_quotes (20260928459100); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930000100' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928459100_member_message_quotes'; end if; end $$;
-- _folder_read_actor_deleting (20260928459110); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930001000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928459110_folder_read_actor_deleting'; end if; end $$;
-- _folder_core_company_machines (20260928459120); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930002000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928459120_folder_core_company_machines'; end if; end $$;
-- _folder_core_renewal_no_key_update (20260928459130); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930002200' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928459130_folder_core_renewal_no_key_update'; end if; end $$;
-- _folder_core_runner_broker (20260928459140); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930002210' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928459140_folder_core_runner_broker'; end if; end $$;
-- _runtime_run_no_progress_notice (20260928459150); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930002600' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928459150_runtime_run_no_progress_notice'; end if; end $$;
-- _folder_core_member_joins_and_lobby (20260928459160); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930002650' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928459160_folder_core_member_joins_and_lobby'; end if; end $$;
-- _runtime_company_mail_waiting_session (20260928459170); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930002660' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928459170_runtime_company_mail_waiting_session'; end if; end $$;
-- _runtime_member_stops_worker_run (20260928459180); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930002800' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928459180_runtime_member_stops_worker_run'; end if; end $$;
-- _folder_core_vault_lock_order (20260928459190); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930003500' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928459190_folder_core_vault_lock_order'; end if; end $$;
-- _runtime_node_receipt_retention (20260928459200); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_purge_runtime_node_receipts(integer)') is null then
	raise exception 'Activation requires migration 20260928459200_runtime_node_receipt_retention'; end if; end $$;
-- _folder_verify_path_file_refuses_v2 (20260928469100); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930001100' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469100_folder_verify_path_file_refuses_v2'; end if; end $$;
-- _folder_review_skill_delete (20260928469110); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930001200' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469110_folder_review_skill_delete'; end if; end $$;
-- _folder_core_coding_machines (20260928469120); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930002300' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469120_folder_core_coding_machines'; end if; end $$;
-- _folder_state_worker_files (20260928469130); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930003000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469130_folder_state_worker_files'; end if; end $$;
-- _runtime_native_identity_call (20260928469140); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930005000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469140_runtime_native_identity_call'; end if; end $$;
-- _folder_connection_file_marks (20260928469150); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930006000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469150_folder_connection_file_marks'; end if; end $$;
-- _member_draft_quotes (20260928469160); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930008000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469160_member_draft_quotes'; end if; end $$;
-- _folder_core_gc_switch (20260928469170); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_folder_gc_enabled()') is null or to_regclass('public.qorpera_folder_gc_settings') is null then
	raise exception 'Activation requires migration 20260928469170_folder_core_gc_switch'; end if; end $$;
-- _folder_core_gc_uncatalogued (20260928469180); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_folder_gc_catalog_state(uuid,text)') is null then
	raise exception 'Activation requires migration 20260928469180_folder_core_gc_uncatalogued'; end if; end $$;
-- _folder_core_erasure (20260928469190); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_folder_erasures') is null or to_regclass('public.qorpera_folder_erasure_needles') is null then
	raise exception 'Activation requires migration 20260928469190_folder_core_erasure'; end if; end $$;
-- _folder_core_erasure_agents (20260928469200); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930009300' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469200_folder_core_erasure_agents'; end if; end $$;
-- _folder_core_dynamic_routine_tick (20260928469210); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930009500' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469210_folder_core_dynamic_routine_tick'; end if; end $$;
-- _folder_company_creation (20260928469220); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930010000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469220_folder_company_creation'; end if; end $$;
-- _runtime_execution_host_call (20260928469230); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930011000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469230_runtime_execution_host_call'; end if; end $$;
-- _folder_core_office_start (20260928469240); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930012000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469240_folder_core_office_start'; end if; end $$;
-- _folder_core_member_reads (20260928469250); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930013000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469250_folder_core_member_reads'; end if; end $$;
-- _folder_core_member_hint (20260928469260); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930013100' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469260_folder_core_member_hint'; end if; end $$;
-- _folder_core_member_file_page (20260928469270); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930013200' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469270_folder_core_member_file_page'; end if; end $$;
-- _folder_core_deletion_drain (20260928469280); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930015000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469280_folder_core_deletion_drain'; end if; end $$;
-- _folder_state_interfaces_tables (20260928469290); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930016000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469290_folder_state_interfaces_tables'; end if; end $$;
-- _realtime_topic_equality (20260928469300); refuse to activate without it.
do $$ begin if (select count(*) from pg_policies where schemaname = 'realtime' and tablename = 'messages' and ((policyname in ('qorpera_presence_member_receive', 'qorpera_room_drafts_member_receive') and qual like '%topic = ( SELECT realtime.topic()%') or (policyname = 'qorpera_presence_member_publish' and with_check like '%topic = ( SELECT realtime.topic()%'))) <> 3 then
	raise exception 'Activation requires migration 20260928469300_realtime_topic_equality'; end if; end $$;
-- _folder_core_runs_materializer (20260928469310); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930018000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469310_folder_core_runs_materializer'; end if; end $$;
-- _folder_core_office_screens (20260928469320); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930019000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469320_folder_core_office_screens'; end if; end $$;
-- _folder_core_read_set_set_based (20260928469330); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930019500' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928469330_folder_core_read_set_set_based'; end if; end $$;
-- _folder_state_worker_drain (20260928479100); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930003100' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479100_folder_state_worker_drain'; end if; end $$;
-- _folder_core_office_access (20260928479110); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930019100' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479110_folder_core_office_access'; end if; end $$;
-- _folder_core_listener (20260928479120); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930020000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479120_folder_core_listener'; end if; end $$;
-- _folder_core_member_writes (20260928479130); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930021000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479130_folder_core_member_writes'; end if; end $$;
-- _folder_state_follow_up_queue (20260928479140); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930022000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479140_folder_state_follow_up_queue'; end if; end $$;
-- _folder_core_coding_turns (20260928479150); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930026000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479150_folder_core_coding_turns'; end if; end $$;
-- _folder_core_routine_expiry (20260928479160); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930027000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479160_folder_core_routine_expiry'; end if; end $$;
-- _folder_core_erasure_tables (20260928479170); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930028000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479170_folder_core_erasure_tables'; end if; end $$;
-- _folder_core_office_agent_start (20260928479180); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930030000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479180_folder_core_office_agent_start'; end if; end $$;
-- _folder_core_office_screenshot (20260928479190); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930030200' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479190_folder_core_office_screenshot'; end if; end $$;
-- _folder_founding_on (20260928479200); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930031000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479200_folder_founding_on'; end if; end $$;
-- _folder_core_observability (20260928479210); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930032000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479210_folder_core_observability'; end if; end $$;
-- _folder_core_sign_in_machines (20260928479220); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930035000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479220_folder_core_sign_in_machines'; end if; end $$;
-- _folder_core_member_routine_files (20260928479230); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930038000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479230_folder_core_member_routine_files'; end if; end $$;
-- _founding_lobby_hardening (20260928479240); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930039000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479240_founding_lobby_hardening'; end if; end $$;
-- _folder_core_upload_readable (20260928479250); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930039500' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479250_folder_core_upload_readable'; end if; end $$;
-- _runtime_office_runs_in_use (20260928479260); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930040000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479260_runtime_office_runs_in_use'; end if; end $$;
-- _folder_core_run_machines_node_drains (20260928479280); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930046000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479280_folder_core_run_machines_node_drains'; end if; end $$;
-- _folder_core_bytes_check_per_object (20260928479290); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930047000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479290_folder_core_bytes_check_per_object'; end if; end $$;
-- _folder_core_identity_recovery (20260928479300); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930049000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479300_folder_core_identity_recovery'; end if; end $$;
-- _runtime_run_stall_tool_calls (20260928479310); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930051000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479310_runtime_run_stall_tool_calls'; end if; end $$;
-- _folder_state_routine_expired_save (20260928479320); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930056000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928479320_folder_state_routine_expired_save'; end if; end $$;
-- _runtime_office_shell (20260928489100); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930029000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489100_runtime_office_shell'; end if; end $$;
-- _folder_conflict_copies (20260928489110); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930042000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489110_folder_conflict_copies'; end if; end $$;
-- _folder_bytes_possession_first (20260928489120); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930043000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489120_folder_bytes_possession_first'; end if; end $$;
-- _folder_core_erasure_copies (20260928489130); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930045000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489130_folder_core_erasure_copies'; end if; end $$;
-- _runtime_machine_idle_rule (20260928489140); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930055000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489140_runtime_machine_idle_rule'; end if; end $$;
-- _folder_core_office_screenshots (20260928489150); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930057000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489150_folder_core_office_screenshots'; end if; end $$;
-- _folder_core_machine_events (20260928489160); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930058000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489160_folder_core_machine_events'; end if; end $$;
-- _runtime_payer_never_swaps (20260928489170); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930059000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489170_runtime_payer_never_swaps'; end if; end $$;
-- _folder_core_hooks_mailboxes (20260928489180); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930060000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489180_folder_core_hooks_mailboxes'; end if; end $$;
-- _folder_upload_quota_no_oracle (20260928489190); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930062000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489190_folder_upload_quota_no_oracle'; end if; end $$;
-- _folder_state_human_task_wakes (20260928489200); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930065000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489200_folder_state_human_task_wakes'; end if; end $$;
-- _folder_first_run_before_converge (20260928489210); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930067000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489210_folder_first_run_before_converge'; end if; end $$;
-- _folder_account_downgrade_usage (20260928489220); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930068000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489220_folder_account_downgrade_usage'; end if; end $$;
-- _folder_company_accounts (20260928489230); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930072000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489230_folder_company_accounts'; end if; end $$;
-- _folder_proposals (20260928489240); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930074000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489240_folder_proposals'; end if; end $$;
-- _folder_state_worker_followup_status (20260928489250); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930075000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489250_folder_state_worker_followup_status'; end if; end $$;
-- _folder_coding_dispatch (20260928489260); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930077000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489260_folder_coding_dispatch'; end if; end $$;
-- _company_pause_outlives_its_member (20260928489270): no function body carries its marker; its foreign key is gone and the column comment names it. Refuse to activate without it.
do $$ begin if exists (select 1 from pg_constraint where conrelid = to_regclass('public.qorpera_company_execution_pauses') and conname = 'qorpera_company_execution_pauses_paused_by_user_id_fkey')
	or position('20260930079000' in coalesce(col_description(to_regclass('public.qorpera_company_execution_pauses'), (select attnum from pg_attribute where attrelid = to_regclass('public.qorpera_company_execution_pauses') and attname = 'paused_by_user_id')), '')) = 0 then
	raise exception 'Activation requires migration 20260928489270_company_pause_outlives_its_member'; end if; end $$;
-- _folder_state_agent_model (20260928489280); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930081000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489280_folder_state_agent_model'; end if; end $$;
-- _folder_upload_own_puts (20260928489290); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930083000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489290_folder_upload_own_puts'; end if; end $$;
-- _member_quote_words_hold_no_marks (20260928489300); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930087000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928489300_member_quote_words_hold_no_marks'; end if; end $$;
-- _runtime_node_agent_exit_health (20260928489310): no function body carries its marker; its table and three functions exist. Refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_runtime_node_agent_exit') is null
	or to_regprocedure('public.qorpera_assert_runtime_node_agent_exit(jsonb)') is null
	or to_regprocedure('public.qorpera_observe_runtime_node_agent_exit(jsonb)') is null
	or to_regprocedure('public.qorpera_runtime_node_agent_exit_ready(uuid)') is null then
	raise exception 'Activation requires migration 20260928489310_runtime_node_agent_exit_health'; end if; end $$;
-- _folder_core_office_wake (20260928499100); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930030100' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928499100_folder_core_office_wake'; end if; end $$;
-- _folder_core_event_wakes (20260928499110); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930061000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928499110_folder_core_event_wakes'; end if; end $$;
-- _folder_proposals_runtime (20260928499120); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930093000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928499120_folder_proposals_runtime'; end if; end $$;
-- _runtime_routine_payer_never_swaps (20260928499130); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930095000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928499130_runtime_routine_payer_never_swaps'; end if; end $$;
-- _folder_coding_archive (20260928499140); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930097000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928499140_folder_coding_archive'; end if; end $$;
-- _runtime_shell_checkins (20260928499150); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930098000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928499150_runtime_shell_checkins'; end if; end $$;
-- _folder_conflict_copies_of (20260928499160); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_folder_conflict_copies_of(uuid,uuid)') is null then
	raise exception 'Activation requires migration 20260928499160_folder_conflict_copies_of'; end if; end $$;
-- _folder_proposals_member (20260928499170); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930102000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928499170_folder_proposals_member'; end if; end $$;
-- _native_holder_storage_realtime (20260928499180); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930103000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928499180_native_holder_storage_realtime'; end if; end $$;
-- _folder_view_renew_machine (20260928509100); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930104000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928509100_folder_view_renew_machine'; end if; end $$;
-- _interface_offers (20260928509110); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930105000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928509110_interface_offers'; end if; end $$;
-- _runtime_coding_busy_checkins (20260928509120); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930109000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928509120_runtime_coding_busy_checkins'; end if; end $$;
-- _runtime_fence_long_budget (20260928509130); refuse to activate without it.
do $$ begin if not exists (select 1 from public.qorpera_native_host_calls where name = 'qorpera_fence_native_context' and budget = 'long') or not exists (select 1 from pg_proc where oid = to_regprocedure('public.qorpera_fence_native_context(uuid,jsonb,text[],jsonb)') and 'statement_timeout=25s' = any(proconfig)) then
	raise exception 'Activation requires migration 20260928509130_runtime_fence_long_budget'; end if; end $$;
-- _memory_generation (20260928509140); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930110000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928509140_memory_generation'; end if; end $$;
-- _memory_tree_files (20260928509150); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930111000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928509150_memory_tree_files'; end if; end $$;
-- _folder_erasure_block_history (20260928509160); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930120000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928509160_folder_erasure_block_history'; end if; end $$;
-- _native_binding_proven (20260928509170); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_native_binding_proven(jsonb,text)') is null then
	raise exception 'Activation requires migration 20260928509170_native_binding_proven'; end if; end $$;
-- _folder_coding_checkins (20260928519100); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930107500' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928519100_folder_coding_checkins'; end if; end $$;
-- _folder_coding_results (20260928519110); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930108000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928519110_folder_coding_results'; end if; end $$;
-- _runtime_run_resume_from_log (20260928519120); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930170000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928519120_runtime_run_resume_from_log'; end if; end $$;
-- _memory_worker_view_reference (20260928519130); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930171000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928519130_memory_worker_view_reference'; end if; end $$;
-- _runtime_machine_busy_checkins (20260928519140); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930181000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928519140_runtime_machine_busy_checkins'; end if; end $$;
-- _drop_native_company_objects (20260928519150); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930190000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928519150_drop_native_company_objects'; end if; end $$;
-- _interface_agent_tools (20260928529100); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930200000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928529100_interface_agent_tools'; end if; end $$;
-- _folder_agent_manage_hook (20260928539100); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930106000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928539100_folder_agent_manage_hook'; end if; end $$;
-- _folder_signed_hooks (20260928539110); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930160000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928539110_folder_signed_hooks'; end if; end $$;
-- _folder_view_shell_commands (20260928539120); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930183000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928539120_folder_view_shell_commands'; end if; end $$;
-- _runtime_always_on_checkins (20260928539130); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930201000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928539130_runtime_always_on_checkins'; end if; end $$;
-- _memory_zoom (20260928539140); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930202000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928539140_memory_zoom'; end if; end $$;
-- _memory_release (20260928539150); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930203000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928539150_memory_release'; end if; end $$;
-- _memory_view (20260928539160); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_memory_view(jsonb)') is null then
	raise exception 'Activation requires migration 20260928539160_memory_view'; end if; end $$;
-- _memory_branches (20260928539170); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_memory_branches(jsonb,jsonb)') is null then
	raise exception 'Activation requires migration 20260928539170_memory_branches'; end if; end $$;
-- _agent_exit_network_rules (20260928539180); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930230000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928539180_agent_exit_network_rules'; end if; end $$;
-- _drop_company_execution_pause (20260928539190); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_set_company_execution_pause(uuid,boolean,text)') is not null then
	raise exception 'Activation requires migration 20260928539190_drop_company_execution_pause'; end if; end $$;
-- _office_dispose_replay_under_the_office_lock (20260928539200); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930241000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928539200_office_dispose_replay_under_the_office_lock'; end if; end $$;
-- _founder_guard_read_committed (20260928539210); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930242000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928539210_founder_guard_read_committed'; end if; end $$;
-- _legacy_routines_folder_only (20260928539220); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930244000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928539220_legacy_routines_folder_only'; end if; end $$;
-- _legacy_wakes_folder_only (20260928539230); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930245000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928539230_legacy_wakes_folder_only'; end if; end $$;
-- _folder_member_signed_hooks_refused (20260928539240); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930280000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928539240_folder_member_signed_hooks_refused'; end if; end $$;
-- _memory_run_logs (20260928549100); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930231000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549100_memory_run_logs'; end if; end $$;
-- _legacy_receipts_folder_only (20260928549110); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930246000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549110_legacy_receipts_folder_only'; end if; end $$;
-- _legacy_runner_jobs_folder_only (20260928549120); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930247000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549120_legacy_runner_jobs_folder_only'; end if; end $$;
-- _legacy_messages_folder_only (20260928549130); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930248000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549130_legacy_messages_folder_only'; end if; end $$;
-- _chat_images (20260928549140); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930260000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549140_chat_images'; end if; end $$;
-- _runtime_run_resume_gate (20260928549150); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930270000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549150_runtime_run_resume_gate'; end if; end $$;
-- _memory_worker_parent_step (20260928549160); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930271000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549160_memory_worker_parent_step'; end if; end $$;
-- _legacy_office_starts_folder_only (20260928549170); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930290000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549170_legacy_office_starts_folder_only'; end if; end $$;
-- _legacy_office_use_folder_only (20260928549180); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930291000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549180_legacy_office_use_folder_only'; end if; end $$;
-- _legacy_machines_folder_only (20260928549190); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930292000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549190_legacy_machines_folder_only'; end if; end $$;
-- _legacy_sign_in_folder_only (20260928549200); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930293000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549200_legacy_sign_in_folder_only'; end if; end $$;
-- _legacy_quiet_checkins_folder_only (20260928549210); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930294000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549210_legacy_quiet_checkins_folder_only'; end if; end $$;
-- _legacy_wake_drains_dropped (20260928549220); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_drain_worker_wakes(integer)') is not null then
	raise exception 'Activation requires migration 20260928549220_legacy_wake_drains_dropped'; end if; end $$;
-- _memory_group_chat_view (20260928549230); refuse to activate without it.
do $$ begin if coalesce(obj_description(to_regclass('public.qorpera_memory_tree_companies'), 'pg_class'), '') not like '%group chat%' then
	raise exception 'Activation requires migration 20260928549230_memory_group_chat_view'; end if; end $$;
-- _legacy_company_creation_folder_only (20260928549240); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930330000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549240_legacy_company_creation_folder_only'; end if; end $$;
-- _legacy_proposals_substrates_dropped (20260928549250); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_get_company_proposal(uuid)') is not null then
	raise exception 'Activation requires migration 20260928549250_legacy_proposals_substrates_dropped'; end if; end $$;
-- _legacy_office_transfers_dropped (20260928549260); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_runtime_office_file_imports') is not null then
	raise exception 'Activation requires migration 20260928549260_legacy_office_transfers_dropped'; end if; end $$;
-- _legacy_mail_attachment_save_dropped (20260928549270); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_native_mail_attachment(jsonb,jsonb)') is not null then
	raise exception 'Activation requires migration 20260928549270_legacy_mail_attachment_save_dropped'; end if; end $$;
-- _legacy_runner_broker_whole_tree_dropped (20260928549280); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_runner_model_gateway_authority(uuid)') is not null then
	raise exception 'Activation requires migration 20260928549280_legacy_runner_broker_whole_tree_dropped'; end if; end $$;
-- _legacy_kernel_row_writers_dropped (20260928549290); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_company_path_live_sha256(uuid,text)') is not null then
	raise exception 'Activation requires migration 20260928549290_legacy_kernel_row_writers_dropped'; end if; end $$;
-- _legacy_mail_attachment_fetches_dropped (20260928549300); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_claim_mail_attachment_fetches(integer,uuid)') is not null then
	raise exception 'Activation requires migration 20260928549300_legacy_mail_attachment_fetches_dropped'; end if; end $$;
-- _folder_view_networked_commands (20260928549310); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930342000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549310_folder_view_networked_commands'; end if; end $$;
-- _folder_stripe_hook_capture (20260928549320); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930344000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549320_folder_stripe_hook_capture'; end if; end $$;
-- _folder_stripe_hook_hold (20260928549330); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930345000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549330_folder_stripe_hook_hold'; end if; end $$;
-- _chat_images_runtime (20260928549340); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930360000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549340_chat_images_runtime'; end if; end $$;
-- _interface_change_notes (20260928549350); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_folder_note_interface_changes(jsonb,jsonb)') is null then
	raise exception 'Activation requires migration 20260928549350_interface_change_notes'; end if; end $$;
-- _interface_supervision (20260928549360); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930371000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549360_interface_supervision'; end if; end $$;
-- _interface_supervision_agents (20260928549370); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930372000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549370_interface_supervision_agents'; end if; end $$;
-- _folder_links (20260928549380); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930380000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549380_folder_links'; end if; end $$;
-- _coding_machine_identity (20260928549390); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930394000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549390_coding_machine_identity'; end if; end $$;
-- _folder_test_machine_views (20260928549400); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930420000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549400_folder_test_machine_views'; end if; end $$;
-- _folder_test_machine_credits (20260928549410); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930421000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549410_folder_test_machine_credits'; end if; end $$;
-- _runtime_coding_machine_stopped (20260928549420); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930431000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549420_runtime_coding_machine_stopped'; end if; end $$;
-- _coding_snapshots (20260928549430); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930435000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549430_coding_snapshots'; end if; end $$;
-- _coding_environment_secrets (20260928549440); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930438000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549440_coding_environment_secrets'; end if; end $$;
-- _memory_message_erase (20260928549450); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930441000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549450_memory_message_erase'; end if; end $$;
-- _memory_tree_prune (20260928549460); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930442000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549460_memory_tree_prune'; end if; end $$;
-- _coding_machine_read_set (20260928549470); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930445000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928549470_coding_machine_read_set'; end if; end $$;
-- _coding_turn_runs (20260928559100); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930250000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928559100_coding_turn_runs'; end if; end $$;
-- _memory_tree_writer (20260928559110); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930300000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928559110_memory_tree_writer'; end if; end $$;
-- _native_admission_split (20260928559120); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930300100' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928559120_native_admission_split'; end if; end $$;
-- _memory_run_resume (20260928559130); refuse to activate without it.
do $$ begin if to_regclass('public.qorpera_memory_run_resumes') is null or to_regprocedure('public.qorpera_memory_run_resume_record(jsonb,jsonb)') is null then
	raise exception 'Activation requires migration 20260928559130_memory_run_resume'; end if; end $$;
-- _memory_worker_binding (20260928559140); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_folder_worker_parent_run(jsonb)') is null or to_regprocedure('public.qorpera_memory_view_reference_check_run(jsonb,jsonb)') is null then
	raise exception 'Activation requires migration 20260928559140_memory_worker_binding'; end if; end $$;
-- _runtime_node_code_hosts (20260928559150); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930397000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928559150_runtime_node_code_hosts'; end if; end $$;
-- _legacy_workspaces_snapshots_dropped (20260928559160); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930410000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928559160_legacy_workspaces_snapshots_dropped'; end if; end $$;
-- _legacy_session_turn_wake_executor_dropped (20260928559170); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_complete_wake(uuid,text,uuid)') is not null then
	raise exception 'Activation requires migration 20260928559170_legacy_session_turn_wake_executor_dropped'; end if; end $$;
-- _legacy_plain_sessions_receipts_dropped (20260928559180); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_list_shared_sessions(uuid)') is not null then
	raise exception 'Activation requires migration 20260928559180_legacy_plain_sessions_receipts_dropped'; end if; end $$;
-- _legacy_company_computer_bindings_dropped (20260928559190); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930415000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928559190_legacy_company_computer_bindings_dropped'; end if; end $$;
-- _folder_test_machine_retire (20260928559200); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930424000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928559200_folder_test_machine_retire'; end if; end $$;
-- _coding_mcp_sign_ins (20260928559210); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930440000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928559210_coding_mcp_sign_ins'; end if; end $$;
-- _memory_message_erase_turns (20260928559220); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_memory_message_erase_due(integer,uuid[])') is null then
	raise exception 'Activation requires migration 20260928559220_memory_message_erase_turns'; end if; end $$;
-- _folder_view_served_by_code_host (20260928559230); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930446000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928559230_folder_view_served_by_code_host'; end if; end $$;
-- _memory_message_erase_copies (20260928559240); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930470000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928559240_memory_message_erase_copies'; end if; end $$;
-- _folder_test_machine_reads (20260928559250); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930480000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928559250_folder_test_machine_reads'; end if; end $$;
-- _code_hosts_deleting (20260928569100); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_code_hosts_deleting(text,text,uuid[])') is null then
	raise exception 'Activation requires migration 20260928569100_code_hosts_deleting'; end if; end $$;
-- _folder_code_names (20260928569110); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930446100' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928569110_folder_code_names'; end if; end $$;
-- _folder_git_rules (20260928569120); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930446200' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928569120_folder_git_rules'; end if; end $$;
-- _folder_git_leases (20260928569130); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930446300' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928569130_folder_git_leases'; end if; end $$;
-- _folder_git_expiry (20260928569140); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930446400' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928569140_folder_git_expiry'; end if; end $$;
-- _folder_office_inherit_command_reads (20260928569150); refuse to activate without it.
do $$ begin if to_regprocedure('public.qorpera_folder_office_inherit_command_reads(uuid,uuid,uuid)') is null then
	raise exception 'Activation requires migration 20260928569150_folder_office_inherit_command_reads'; end if; end $$;
-- _folder_test_machine_served_by (20260928569160); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930496000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928569160_folder_test_machine_served_by'; end if; end $$;
-- _memory_run_log_gate (20260928579100); refuse to activate without it.
do $$ begin if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and position('20260930352000' in p.prosrc) > 0) then
	raise exception 'Activation requires migration 20260928579100_memory_run_log_gate'; end if; end $$;
-- This release's 20260930926000_company_mail_bare_handle (#2467 (bare-handle company email addresses): bundle 316 pairs with the bare-handle branch of qorpera_mail_admit_local_part); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_mail_admit_local_part(uuid,text,uuid)')), ''), 'v_box := null;') > 0) then
	raise exception 'Activation requires migration 20260930926000_company_mail_bare_handle'; end if; end $$;
-- This release's 20260930927000_google_mailboxes (#2472 (Google mail in the Mailbox): bundle 316 pairs with qorpera_google_mailboxes); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_google_mailboxes') is not null) then
	raise exception 'Activation requires migration 20260930927000_google_mailboxes'; end if; end $$;
-- This release's 20260930931000_mailbox_email_actions (#2483 (mailbox and Gmail email actions): bundle 316 pairs with qorpera_manage_agent_mail); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_manage_agent_mail(jsonb,text,jsonb)') is not null) then
	raise exception 'Activation requires migration 20260930931000_mailbox_email_actions'; end if; end $$;
-- This release's 20260930933000_surface_worker_guard_and_reconcile_hygiene (#2488 (surface worker guard and supersedeKey): bundle 316 pairs with supersede_key on qorpera_surface_changes); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'qorpera_surface_changes' and column_name = 'supersede_key')) then
	raise exception 'Activation requires migration 20260930933000_surface_worker_guard_and_reconcile_hygiene'; end if; end $$;
-- This release's 20260930934000_surface_repo_subpath_and_branch (#2490 (surface repository subpath and branch): bundle 316 pairs with qorpera_surface_repository_subpath_valid); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_surface_repository_subpath_valid(text)') is not null) then
	raise exception 'Activation requires migration 20260930934000_surface_repo_subpath_and_branch'; end if; end $$;
-- This release's 20260930935000_surface_app_host_server_hosting (#2492 (surface server and hybrid hosting): bundle 316 pairs with qorpera_surface_site_deployment_set_upstream); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_surface_site_deployment_set_upstream(uuid,text)') is not null) then
	raise exception 'Activation requires migration 20260930935000_surface_app_host_server_hosting'; end if; end $$;
-- This release's 20260930936000_surface_app_secrets_and_auth_unblock (#2493 (app secrets, linked database, and auth unblock): bundle 316 pairs with qorpera_get_surface_app_runtime_config); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_get_surface_app_runtime_config(uuid)') is not null) then
	raise exception 'Activation requires migration 20260930936000_surface_app_secrets_and_auth_unblock'; end if; end $$;
-- This release's 20260930937000_app_workbench_tracks_backend (#2494 (app workbench tracks, artifacts, and live progress): bundle 316 pairs with qorpera_surface_session_artifacts); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_surface_session_artifacts') is not null) then
	raise exception 'Activation requires migration 20260930937000_app_workbench_tracks_backend'; end if; end $$;
-- This release's 20260930938000_github_track_pr_sync_and_webhooks (#2497 (GitHub track PR sync and webhooks): bundle 316 pairs with qorpera_surface_github_webhook_receipts); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_surface_github_webhook_receipts') is not null) then
	raise exception 'Activation requires migration 20260930938000_github_track_pr_sync_and_webhooks'; end if; end $$;
-- This release's 20260930939000_surface_inspect_receipt_and_activity_hygiene (#2500 (studio-inspect receipt hygiene): bundle 316 pairs with 20260930939000 exemption in qorpera_folder_complete_run_job); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_folder_complete_run_job(uuid,text,uuid,text,uuid,uuid,uuid,jsonb)')), ''), '20260930939000') > 0) then
	raise exception 'Activation requires migration 20260930939000_surface_inspect_receipt_and_activity_hygiene'; end if; end $$;
-- This release's 20260930940000_git_http_remote_and_ops_telemetry (#2503 (scoped Git HTTPS remote, ops executor, and app telemetry): bundle 316 pairs with qorpera_code_git_tokens and qorpera_app_telemetry_hourly); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_code_git_tokens') is not null and to_regclass('public.qorpera_app_telemetry_hourly') is not null) then
	raise exception 'Activation requires migration 20260930940000_git_http_remote_and_ops_telemetry'; end if; end $$;
-- This release's 20260930941000_runtime_node_inventory_web_apps (#2521 (runtime node inventory webApps space): bundle 316 pairs with WEB_APP_SPACE_EXCEEDED in qorpera_observe_runtime_node_inventory); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_observe_runtime_node_inventory(jsonb,text,jsonb)')), ''), 'WEB_APP_SPACE_EXCEEDED') > 0) then
	raise exception 'Activation requires migration 20260930941000_runtime_node_inventory_web_apps'; end if; end $$;
-- This release's 20260930942000_coding_lease_and_reconciliation_reliability (#2527 (coding lease grace, reconciliation TTL, and preview handoff): bundle 316 pairs with qorpera_runner_jobs lease guard in qorpera_surface_expire_coding_sessions); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_surface_expire_coding_sessions(timestamptz,integer)')), ''), 'qorpera_runner_jobs') > 0) then
	raise exception 'Activation requires migration 20260930942000_coding_lease_and_reconciliation_reliability'; end if; end $$;
-- This release's 20260930943000_member_chat_images (#2541 (member chat images): bundle 316 pairs with images column on qorpera_member_messages); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'qorpera_member_messages' and column_name = 'images')) then
	raise exception 'Activation requires migration 20260930943000_member_chat_images'; end if; end $$;
-- This release's 20260930945000_server_capacity_10x (#2538 (10x server capacity density): bundle 316 pairs with qorpera_configure_machine_disk_overcommit); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_configure_machine_disk_overcommit(text,smallint)') is not null) then
	raise exception 'Activation requires migration 20260930945000_server_capacity_10x'; end if; end $$;
-- This release's 20260930946000_server_capacity_machine_speed_round2 (#2549 (Round 2 10x server capacity and machine speed): bundle 316 pairs with qorpera_machine_standby_placements); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_machine_standby_placements') is not null) then
	raise exception 'Activation requires migration 20260930946000_server_capacity_machine_speed_round2'; end if; end $$;
-- This release's 20260930947000_outbound_phone_calls (#2552 (outbound phone calls): bundle 316 pairs with qorpera_phone_calls); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_phone_calls') is not null) then
	raise exception 'Activation requires migration 20260930947000_outbound_phone_calls'; end if; end $$;
-- This release's 20260930948000_proven_coding_efficiency_defaults (#2553 (proven coding efficiency defaults): bundle 316 pairs with 250m/512MiB/16 coding defaults); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'qorpera_coding_executors' and column_name = 'max_attached_sessions' and column_default = '16')) then
	raise exception 'Activation requires migration 20260930948000_proven_coding_efficiency_defaults'; end if; end $$;
-- This release's 20260930949000_coding_turn_file_list_bound (#2561 (coding turn file list bound): bundle 316 pairs with CODING_COMPLETION_REFUSED in qorpera_coding_turn_failure); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_coding_turn_failure(public.qorpera_runtime_workers,text)')), ''), 'CODING_COMPLETION_REFUSED') > 0) then
	raise exception 'Activation requires migration 20260930949000_coding_turn_file_list_bound'; end if; end $$;
-- This release's 20260930950000_surface_reply_reaches_coding_turn_whole (#2560 (surface reply reaches coding turn whole): bundle 316 pairs with qorpera_surface_turn_whole_input); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_surface_turn_whole_input(public.qorpera_surface_sessions)') is not null) then
	raise exception 'Activation requires migration 20260930950000_surface_reply_reaches_coding_turn_whole'; end if; end $$;
-- This release's 20260930956000_github_autosync (#2574 (GitHub auto-sync in one click): bundle 316 pairs with qorpera_github_autosyncs); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_github_autosyncs') is not null) then
	raise exception 'Activation requires migration 20260930956000_github_autosync'; end if; end $$;
-- This release's 20260930958000_surface_direct_create_and_archive (#2578 (direct interface creation and Co-Founder archive): bundle 316 pairs with qorpera_native_surface_archive); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_native_surface_archive(jsonb,uuid,text)') is not null) then
	raise exception 'Activation requires migration 20260930958000_surface_direct_create_and_archive'; end if; end $$;
-- This release's 20260930959000_agent_app_secret_grants (#2579 (direct agent app-secret wiring and multi-executor secret auth): bundle 316 pairs with qorpera_native_surface_configure_runtime); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_native_surface_configure_runtime(uuid,uuid,text,uuid,uuid,text,text[],text[],jsonb,text,boolean,boolean)') is not null) then
	raise exception 'Activation requires migration 20260930959000_agent_app_secret_grants'; end if; end $$;
-- This release's 20260930960000_surface_direct_apply_and_history (#2581 (direct-apply simple interfaces and version history): bundle 316 pairs with qorpera_surface_revisions); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_surface_revisions') is not null) then
	raise exception 'Activation requires migration 20260930960000_surface_direct_apply_and_history'; end if; end $$;
-- This release's 20260930963000_folder_core_multixact_and_hot_path_perf (#2596 (folder-core MultiXact elimination and hot-path SQL perf): bundle 316 pairs with qorpera_folder_roots); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_folder_roots') is not null) then
	raise exception 'Activation requires migration 20260930963000_folder_core_multixact_and_hot_path_perf'; end if; end $$;
-- This release's 20260930965000_external_host_cloudflare_proxy_and_site_access (#2601 website layers, reviewed publishing and Cloudflare require the website access and publishing RPCs, hosting fields and connector catalog in bundle 310); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_set_company_site_access(uuid,text,text,text)') is not null and to_regprocedure('public.qorpera_set_surface_external_host(uuid,text,text,text)') is not null and to_regprocedure('public.qorpera_review_surface_session(uuid,text,uuid,jsonb)') is not null and to_regprocedure('public.qorpera_publish_reviewed_surface(uuid,jsonb)') is not null and exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'qorpera_company_site_domains' and column_name = 'proxied') and exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'qorpera_company_sites' and column_name = 'offline_message') and exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'qorpera_surfaces' and column_name = 'publish_target') and (select count(*) from public.qorpera_cloud_connector_operations where connector_id = 'cloudflare' and version = 1 and status = 'active') >= 5) then
	raise exception 'Activation requires migration 20260930965000_external_host_cloudflare_proxy_and_site_access'; end if; end $$;
-- This release's 20260930970000_gpt_6_3_astra (#2603 (Astra 6.3 default and explicit Sol 6.2): bundle 316 pairs with the updated session and member model policy); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_get_session_model(uuid)')), ''), 'coalesce(v_model, ''gpt-6.3-astra'')') > 0 and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_get_member_default_models(uuid)')), ''), 'gpt-6.3-astra') > 0) then
	raise exception 'Activation requires migration 20260930970000_gpt_6_3_astra'; end if; end $$;
-- This release's 20260930972000_website_connection (#2607 and #2602 website connections require the current reply signature and repository switch protections); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_connect_surface_website(uuid,jsonb,text,text,text,text,text,text,text)') is not null and exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'qorpera_surface_sessions' and column_name = 'closed_for_repository_switch') and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_bind_surface_repository(uuid,text,text,text)')), ''), 'closed_for_repository_switch') > 0 and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_reply_surface_session(uuid,text,boolean,uuid,text)')), ''), 'closed_for_repository_switch') > 0) then
	raise exception 'Activation requires migration 20260930972000_website_connection'; end if; end $$;
-- This release's 20260930980000_swarm_phase0_observability_and_parallel_cap (#2602 per-member parallel limits and tool observations); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_get_my_claude_parallel_cap()') is not null and to_regprocedure('public.qorpera_set_my_claude_parallel_cap(smallint)') is not null and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_record_runtime_observation(uuid,jsonb)')), ''), 'more_tools') > 0) then
	raise exception 'Activation requires migration 20260930980000_swarm_phase0_observability_and_parallel_cap'; end if; end $$;
-- This release's 20260930981000_swarm_phase1_closed_loop_and_telemetry (#2602 leased verification, steering and run telemetry); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_run_telemetry_summary') is not null and to_regprocedure('public.qorpera_native_surface_review_turn(jsonb,uuid,text,text)') is not null and exists (select 1 from public.qorpera_native_host_calls where name='qorpera_native_surface_review_turn' and scope='binding') and to_regprocedure('public.qorpera_reply_surface_session_with_images(uuid,text,boolean,uuid,jsonb,uuid,text)') is not null and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_native_surface_steer_session(uuid,uuid,text,text,uuid,text,uuid)')), ''), 'v_session.closed_for_repository_switch') > 0) then
	raise exception 'Activation requires migration 20260930981000_swarm_phase1_closed_loop_and_telemetry'; end if; end $$;
-- This release's 20260930982000_swarm_phase2_subagents_and_claimed_paths (#2602 claimed paths, coding subagents and executor harnesses); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (exists (select 1 from pg_constraint where conrelid=to_regclass('public.qorpera_surface_sessions') and conname='qorpera_surface_sessions_claimed_paths_check' and convalidated) and (select count(*)=2 from pg_constraint where conname in ('qorpera_coding_executors_harnesses_check','qorpera_coding_sessions_harness_check') and pg_get_constraintdef(oid) like '%gemini%' and convalidated) and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_begin_native_coding_execution(jsonb,text,text,text,text,text,integer)')), ''), 'subagent_spawn') > 0) then
	raise exception 'Activation requires migration 20260930982000_swarm_phase2_subagents_and_claimed_paths'; end if; end $$;
-- This release's 20260930983000_swarm_phase3_missions_dag_and_subworkers (#2602 reviewed mission shipping and delegated workers); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_missions') is not null and to_regclass('public.qorpera_swarm_tasks') is not null and to_regprocedure('public.qorpera_ship_mission(uuid,text)') is not null and to_regprocedure('public.qorpera_mission_review_token(uuid)') is not null and (select count(*)=3 from pg_trigger where tgname in ('qorpera_mission_on_land','qorpera_mission_on_reconcile','qorpera_surface_guard_track_approval') and tgenabled='O') and (select count(*)=3 from pg_attribute where attrelid=to_regclass('public.qorpera_runtime_workers') and attname in ('allow_subworkers','depth','delegated_by_run_id') and not attisdropped) and (select count(*)=2 from pg_trigger where tgname in ('qorpera_mission_check_claim','qorpera_mission_review_resolution') and tgenabled='O')) then
	raise exception 'Activation requires migration 20260930983000_swarm_phase3_missions_dag_and_subworkers'; end if; end $$;
-- This release's 20260930984000_swarm_phase4_memory_and_diagnostics (#2602 scoped lessons and diagnostics); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_swarm_lessons') is not null and to_regprocedure('public.qorpera_read_swarm_diagnostics(uuid,integer)') is not null and to_regprocedure('public.qorpera_dismiss_swarm_lesson(uuid)') is not null) then
	raise exception 'Activation requires migration 20260930984000_swarm_phase4_memory_and_diagnostics'; end if; end $$;
-- This release's 20260930985000_swarm_gemini_coding_admission (#2602 explicit Gemini coding selection and admission); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_gemini_coding_available(uuid,uuid)') is not null and to_regprocedure('public.qorpera_run_is_gemini_coding(public.qorpera_execution_runs)') is not null and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_gemini_coding_selected(uuid,uuid)')), ''), 'qorpera_gemini_coding_available') > 0 and exists (select 1 from pg_constraint where conrelid=to_regclass('public.qorpera_member_default_models') and conname='qorpera_member_default_models_coding_model_check' and pg_get_constraintdef(oid) like '%gemini-4-neon%' and convalidated)) then
	raise exception 'Activation requires migration 20260930985000_swarm_gemini_coding_admission'; end if; end $$;
-- This release's 20260930986000_website_repository_previews (#2611 verified deployments, repository previews and review of the selected website revision); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (exists (select 1 from pg_class where oid=to_regclass('public.qorpera_website_deployments') and relrowsecurity) and exists (select 1 from pg_trigger where tgrelid=to_regclass('public.qorpera_event_deliveries') and tgname='qorpera_website_record_deployment' and tgenabled='O') and exists (select 1 from pg_trigger where tgrelid=to_regclass('public.qorpera_surfaces') and tgname='qorpera_website_forget_deployment' and tgenabled='O') and to_regprocedure('public.qorpera_queue_website_previews(public.qorpera_surfaces,text,boolean)') is not null and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_begin_surface_preview_build(uuid,uuid)')), ''), 'isolatedCheckout') > 0 and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_review_surface_session(uuid,text,uuid,jsonb)')), ''), 'websiteBaseSha') > 0 and to_regprocedure('public.qorpera_website_session_title(public.qorpera_surface_sessions,jsonb)') is not null) then
	raise exception 'Activation requires migration 20260930986000_website_repository_previews'; end if; end $$;
-- This release's 20260930987000_routine_pauses_on_refused_runs (#2628 a routine pauses when the provider keeps refusing its runs); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'qorpera_cloud_routines' and column_name = 'provider_refusals')) then
	raise exception 'Activation requires migration 20260930987000_routine_pauses_on_refused_runs'; end if; end $$;
-- This release's 20260930988000_claude_login_pays_for_conversations (#2629 a Claude login pays for conversations); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_claude_login_links') is not null) then
	raise exception 'Activation requires migration 20260930988000_claude_login_pays_for_conversations'; end if; end $$;
-- This release's 20260930989000_claude_engine_runs_conversations (#2630 Claude Code runs conversations and records their usage); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_record_claude_run_usage(jsonb,jsonb)')), ''), 'No Claude login does the run') > 0) then
	raise exception 'Activation requires migration 20260930989000_claude_engine_runs_conversations'; end if; end $$;
-- This release's 20260930990000_claude_pays_for_what_follows (#2631 a conversation's Claude login pays for the work it starts); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'qorpera_agent_first_runs' and column_name = 'hired_by_member')) then
	raise exception 'Activation requires migration 20260930990000_claude_pays_for_what_follows'; end if; end $$;
-- This release's 20260930991000_claude_limits_and_sign_in (#2631 Claude limits and sign-in); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_run_waits_for_sign_in(public.qorpera_execution_runs)') is not null) then
	raise exception 'Activation requires migration 20260930991000_claude_limits_and_sign_in'; end if; end $$;
-- This release's 20260930992000_claude_pays_for_interface_sessions (#2632 Claude pays for Interface sessions); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'qorpera_surface_sessions' and column_name = 'claude_binding_id')) then
	raise exception 'Activation requires migration 20260930992000_claude_pays_for_interface_sessions'; end if; end $$;
-- This release's 20260930993000_claude_pays_for_routines (#2634 Claude pays for routines); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_routine_payer_choices') is not null) then
	raise exception 'Activation requires migration 20260930993000_claude_pays_for_routines'; end if; end $$;
-- This release's 20260930994000_coding_company_payer_kind (#2633 coding on a company's shared account creates its payer); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_surface_resolve_coding_provider_binding(uuid,uuid,boolean,text)')), ''), 'v_company_kind') > 0) then
	raise exception 'Activation requires migration 20260930994000_coding_company_payer_kind'; end if; end $$;
-- This release's 20260930995000_claude_routines_run (#2634 routines run on a Claude login); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_close_claude_notices()') is not null) then
	raise exception 'Activation requires migration 20260930995000_claude_routines_run'; end if; end $$;
-- This release's 20260930996000_claude_own_key (#2635 a member's own Anthropic API key); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_claude_keys') is not null) then
	raise exception 'Activation requires migration 20260930996000_claude_own_key'; end if; end $$;
-- This release's 20260930997000_claude_key_money (#2635 the money of a member's key); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_claude_key_spend') is not null) then
	raise exception 'Activation requires migration 20260930997000_claude_key_money'; end if; end $$;
-- This release's 20260930998000_claude_opus_5_6 (#2637 Opus 5.6 replaces Opus 5.5); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_bundle_knows_opus_5_6(uuid)') is not null) then
	raise exception 'Activation requires migration 20260930998000_claude_opus_5_6'; end if; end $$;
-- This release's 20261001000000_claude_login_needs_no_node_disk (#2645 a Claude login is kept in the vault, never on a node disk); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_compute_identity_login_in_vault(uuid)')), ''), 'qorpera_claude_login_links') > 0) then
	raise exception 'Activation requires migration 20261001000000_claude_login_needs_no_node_disk'; end if; end $$;
-- This release's 20261001001000_approval_wakes_cofounder (#2650 a member's approval moves the company on); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_surface_trigger_automation(uuid)')), ''), 'qorpera_surface_approved_note') > 0 and exists (select 1 from pg_trigger where tgname = 'qorpera_surface_approval_wakes_cofounder' and tgrelid = to_regclass('public.qorpera_surface_sessions') and tgenabled = 'O')) then
	raise exception 'Activation requires migration 20261001001000_approval_wakes_cofounder'; end if; end $$;
-- This release's 20261001002000_silent_company_rests (#2651 a company nobody looks after rests); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_surface_company_paused(uuid)')), ''), 'qorpera_company_unattended') > 0) then
	raise exception 'Activation requires migration 20261001002000_silent_company_rests'; end if; end $$;
-- This release's 20261001003000_plan_room (#2652 the room a plan has for agents: the vault of this release reads plans through qorpera_begin_plan_reading); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (coalesce(has_function_privilege('qorpera_secret_broker', to_regprocedure('public.qorpera_begin_plan_reading(uuid,text,text)'), 'execute'), false)) then
	raise exception 'Activation requires migration 20261001003000_plan_room'; end if; end $$;
-- This release's 20261001004000_fill_places (#2661 the free places on a plan are filled, off for every company); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_fill_places_companies') is not null and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_surface_claim_due_automations(integer)')), ''), 'qorpera_look_waits_for_place') > 0) then
	raise exception 'Activation requires migration 20261001004000_fill_places'; end if; end $$;
-- This release's 20261001005000_what_must_be_true (#2662 what must be true for the company to win, and a stranger who tries it: bundle 316 calls qorpera_native_to_prove and qorpera_native_to_prove_own, off for every company); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_to_prove') is not null and coalesce(has_function_privilege('service_role', to_regprocedure('public.qorpera_native_to_prove(jsonb,jsonb)'), 'execute'), false) and coalesce(has_function_privilege('service_role', to_regprocedure('public.qorpera_native_to_prove_own(uuid,uuid,uuid,text,text)'), 'execute'), false)) then
	raise exception 'Activation requires migration 20261001005000_what_must_be_true'; end if; end $$;
-- This release's 20261001006000_website_letters (#2660 forms on a company's website reach its inbox); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (coalesce(has_function_privilege('service_role', to_regprocedure('public.qorpera_receive_website_letter(text,text,text,text,text,boolean)'), 'execute'), false) and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_receive_mail(text,text[],text)')), ''), 'qorpera_website_letter_door') > 0) then
	raise exception 'Activation requires migration 20261001006000_website_letters'; end if; end $$;
-- This release's 20261001007000_yes_is_decided_once (whether a session's work waits for a member's yes is decided once: bundle 316 reads appliesDirectly from the session's turn); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)')), ''), 'appliesDirectly') > 0 and (select count(*) = 2 from pg_trigger where tgname in ('qorpera_surface_decide_yes','qorpera_surface_session_decide_yes') and tgenabled = 'O')) then
	raise exception 'Activation requires migration 20261001007000_yes_is_decided_once'; end if; end $$;
-- This release's 20261001009000_mail_and_hooks_apart (a company's mail and its hooks are counted apart); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_receive_mail(text,text[],text)')), ''), 'usage.mail_deliveries') > 0) then
	raise exception 'Activation requires migration 20261001009000_mail_and_hooks_apart'; end if; end $$;
-- This release's 20261001501000_dispatcher_key_outlives_a_long_stop (#2654 a dispatcher that was dark for over a week lets itself back in); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_runner_orchestrator_keys') is not null and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_rotate_runner_orchestrator_control(uuid,text,text,integer)')), ''), 'qorpera_runner_orchestrator_keys') > 0) then
	raise exception 'Activation requires migration 20261001501000_dispatcher_key_outlives_a_long_stop'; end if; end $$;
-- This release's 20261001010000_shared_repository_waits (#2674 an Interface that shares a repository with one that waits, waits too: bundle 316 tells agents so); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not ((select count(*) = 2 from pg_trigger where tgname in ('qorpera_surface_decide_yes','qorpera_surface_share_yes') and tgenabled = 'O') and to_regprocedure('public.qorpera_surface_lock_siblings(uuid,uuid,text)') is not null) then
	raise exception 'Activation requires migration 20261001010000_shared_repository_waits'; end if; end $$;
-- This release's 20261001011000_check_ins_follow_the_effort (#2676 a check-in runs at its owner's conversational effort); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_run_chosen_claude(uuid,jsonb)') is not null and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_claude_run_choice(public.qorpera_execution_runs)')), ''), 'v_defaults.conversation_effort, version.effort') > 0) then
	raise exception 'Activation requires migration 20261001011000_check_ins_follow_the_effort'; end if; end $$;
-- This release's 20261001502000_company_self_building (#2673 how much of a company's work began with the company itself); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (coalesce(has_function_privilege('service_role', to_regprocedure('public.qorpera_company_self_building(uuid,timestamptz,timestamptz)'), 'execute'), false)) then
	raise exception 'Activation requires migration 20261001502000_company_self_building'; end if; end $$;
-- This release's 20261001504000_company_senses_stops (#2678 the Co-Founder sees what stops the company: bundle 316 explains senses.stops); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_company_stops(uuid,uuid)') is not null and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_describe_company_senses(jsonb)')), ''), 'qorpera_company_stops') > 0) then
	raise exception 'Activation requires migration 20261001504000_company_senses_stops'; end if; end $$;
-- This release's 20261001506000_a_refused_login_says_so (#2680 the owner of a login is told when it stops check-ins); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (coalesce(has_function_privilege('authenticated', to_regprocedure('public.qorpera_list_login_troubles()'), 'execute'), false) and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_routine_provider_refusal()')), ''), 'qorpera_note_login_outcome') > 0) then
	raise exception 'Activation requires migration 20261001506000_a_refused_login_says_so'; end if; end $$;
-- This release's 20261001507000_a_refused_login_sends_a_mail (#2681 the mail about such a login, off until an operator turns it on); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_login_mail_settings') is not null and to_regprocedure('public.qorpera_login_mail_tick()') is not null) then
	raise exception 'Activation requires migration 20261001507000_a_refused_login_sends_a_mail'; end if; end $$;
-- This release's 20261001510000_mails_that_cannot_go_out_say_so (#2685 the platform's own mails say when they cannot go out); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_platform_mails') is not null and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_login_mail_tick()')), ''), 'qorpera_hand_over_mails') > 0) then
	raise exception 'Activation requires migration 20261001510000_mails_that_cannot_go_out_say_so'; end if; end $$;
-- This release's 20261001511000_nobody_is_offered_what_cannot_work (#2688 nobody is offered what cannot work: bundle 316 asks qorpera_phone_call_tools which phone tools a run has); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (coalesce(has_function_privilege('service_role', to_regprocedure('public.qorpera_phone_call_tools(jsonb)'), 'execute'), false) and coalesce(has_function_privilege('service_role', to_regprocedure('public.qorpera_check_phone_call_terms(jsonb,uuid,text)'), 'execute'), false)) then
	raise exception 'Activation requires migration 20261001511000_nobody_is_offered_what_cannot_work'; end if; end $$;
-- This release's 20261001514000_a_claude_login_for_a_year (#2696 a Claude login can be a key that lasts a year: bundle 316 can work on one, off until an operator turns it on); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_claude_year_key_settings') is not null and coalesce(has_function_privilege('authenticated', to_regprocedure('public.qorpera_ask_claude_year_key(uuid,uuid,uuid)'), 'execute'), false)) then
	raise exception 'Activation requires migration 20261001514000_a_claude_login_for_a_year'; end if; end $$;
-- This release's 20261001515000_work_over_all_plans (#2697 work a company starts itself spreads over all its owner's plans, off for every company); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_filled_plans(uuid,timestamptz,uuid)') is not null and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_surface_claim_due_automations(integer)')), ''), 'qorpera_check_in_takes_plan') > 0) then
	raise exception 'Activation requires migration 20261001515000_work_over_all_plans'; end if; end $$;
-- This release's 20261001522000_old_waiting_work_does_not_block_new (#2702 finished work is not held up by older waiting work); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regprocedure('public.qorpera_surface_session_clashes(public.qorpera_surface_sessions)') is not null and strpos(coalesce(pg_get_functiondef(to_regprocedure('public.qorpera_surface_checks_failure(public.qorpera_surface_sessions)')), ''), 'qorpera_surface_own_preview_failure') > 0) then
	raise exception 'Activation requires migration 20261001522000_old_waiting_work_does_not_block_new'; end if; end $$;
-- This release's 20261001523000_found_false_ends_as_false (#2703 a sentence found false ends as false: bundle 316 calls qorpera_native_to_prove_verdict); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (to_regclass('public.qorpera_to_prove_findings') is not null and coalesce(has_function_privilege('service_role', to_regprocedure('public.qorpera_native_to_prove_verdict(uuid,uuid,uuid,jsonb)'), 'execute'), false)) then
	raise exception 'Activation requires migration 20261001523000_found_false_ends_as_false'; end if; end $$;
-- This release's 20261001523500_company_as_sessions (#2700 a company opens on its sessions); refuse to activate without it on a database past 20260930534000 (a fresh chain in file order reaches it only after this file).
do $$ begin if to_regprocedure('public.qorpera_os_relative(text)') is not null and not (coalesce(has_function_privilege('authenticated', to_regprocedure('public.qorpera_read_company_sessions(uuid)'), 'execute'), false)) then
	raise exception 'Activation requires migration 20261001523500_company_as_sessions'; end if; end $$;
-- Keep the predecessor check, insertion and pointer update in one atomic statement.
-- A stale deployment must never replace a newer active runtime.
do $$ begin
	perform 1 from public.qorpera_active_runtime_bundle where singleton for update;
	if not found or not exists (
		select 1 from public.qorpera_active_runtime_bundle a
		join public.qorpera_runtime_bundles b on b.id=a.runtime_bundle_id and b.sha256=a.runtime_bundle_sha256
		where a.singleton and b.bundle_key='qorpera.cloud-runtime' and b.version=315
		and b.sha256='fff7ccd179f1086e07b177fe24bec358fa92ac033452b9aa53503a009f70cf22'
	) then raise exception 'Activation requires exact active runtime v315' using errcode='55000'; end if;
insert into public.qorpera_runtime_bundles(bundle_key,version,manifest,sha256)
values ('qorpera.cloud-runtime',316,'{"schema": "qorpera.runtime-bundle/v2", "components": {"kernel": "2e249bb3af8ad9a3b48a0c3a9e34bab5905031d648f672593c0d169b44d0e9c7", "toolCatalog": "0bd27a1b331af466e51a4f61719ee98c2f4a3ccc0a72657fa9acaf70b5139dd9", "constitution": "ae3349d0b5b453b679a70cb09ab7a96a9fac81696ced4f05b685d68cdc9c0718", "authorization": "1ac4202cd195d70eef78d8b029499a39283219289541ccbfc1f4ad4d961aecb4", "inboundSafety": "a335e4932a86567647ffbfb5b6e08f59de6ff89a873095cccc187f1bc39d605e", "outboundSafety": "ad734caa80dec1d81e5e57ecdd45745e7728121ff95a9f4b07c77b93c868b1b9", "wakeAndSilence": "755ce9d99f8327ae72a4cc4d2f429604800a31625dcdaadc1427462c55d48ed5", "contextComposer": "47ea08a289931a26f0c8444bb0b9a5c3fdcb0dcd195a3a9d267cb8ff5cf90bec", "memoryAndSkills": "2434075a045fed725f4a93fde94821f712a8311b07960d7b8f3097bfa52f764a", "workerLifecycle": "058f93d59fd82ebbb403d0e52222c6e5a841dfd94c06e95021852d236fce6dd7", "providerBootstrap": "5d6ae8d770c28c0b6478c136c95e1b2bb808cfe3b5d3681a452c363401f1c1d1", "interactionSurfaces": "d29d76c1fc992dbf7b1e4c2e6b90f346c781a8077d2aedf7ee82c27a3b4fd02f"}, "modelPolicy": {"effort": "low", "schema": "qorpera.model-reasoning/v1", "allowed": ["low", "medium", "high"], "fastMode": "thread", "overrides": "routine-and-thread", "claudeOpus": "claude-opus-5-6", "unattended": "high", "claudeChoice": "thread", "claudeEngine": "conversation", "geminiChoice": "thread", "threadEfforts": ["xhigh"]}, "implementation": {"package-lock.json": "b73823e7209d96894329f0f8d2f0538fb309e1c354270147ec9f0a00648fdb4a", "supabase/migrations": "1ac4202cd195d70eef78d8b029499a39283219289541ccbfc1f4ad4d961aecb4", "scripts/package-service.mjs": "7918b02ddbabd49b47775518703f0520382572117b27659e399730deeefbe8f8", "packages/runtime/package.json": "d3494035d7e5c5a846526449e43d62c62eae98afef8191d7c5700769897f06c0", "deploy/coding-worker/control.ts": "7370f6e37fe2f393860b33ed0d61b5d10c479eeef4a35d6946132c5460ca8fc9", "packages/contracts/package.json": "58a6e1e17d145acece39d10389afa524420aa2e9501bd62dd175ede76b2743f9", "packages/contracts/src/index.ts": "c1822b898c0922e205f8f5d9845f8a88fba302f25bfd81e796d98e53e9a34b66", "packages/contracts/src/trace.ts": "3e18d7bbfe77cb3cb983bc7b506c39f4aadf74653b94c0d7cdc82913238f342b", "deploy/coding-worker/executor.ts": "64acf17bf6c18f0ae00e9dfd0a0391c492b881c42dbbca42df685ce8a22afaa2", "packages/contracts/src/schema.ts": "e1dd6106e9995485c76a0c9e64ae09a6d1ff8a9704b8cac932c841921b7797fe", "packages/runtime/kits/map/KIT.md": "e1baa28feb17be03fb6b950775e2d634acdefcb4f71b561167d48697bcbbd0f1", "scripts/package-coding-guest.mjs": "b9b211a172fc437e73fccea9c14b74c01742695e37ea5db8d2bbe7c80ecb452b", "packages/contracts/src/threads.ts": "e7af767600e4d641eaeeb4999f560d62b09daf736c2936a161966d15d3a0be98", "packages/runtime/kits/flow/KIT.md": "f751ed33311fdceab1c03fa3aa4386004c4a7c03c927c1c7fa801d683d48d615", "packages/runtime/kits/path/KIT.md": "2fdaf23140738b82ded32ac18d109e4571e85ce9ca58416cb10f1ead59229f63", "packages/runtime/kits/ring/KIT.md": "28572b3d3d9a03b4bf54d4c17bbc4a3c0bfd850c0ee73d4dbab7f9e18aec673a", "scripts/runtime-assets-plugin.mjs": "a96ee312ac8a0527dfabef8de39f8b4ab99d20a26f1a9c1beaf519e2fe0ca710", "packages/cloud-client/package.json": "66026be2cb89a382d537e25a5d9c0c65acb91de3e40ffde8effb772abf1c42d6", "packages/contracts/src/missions.ts": "2095358d237c2971fd1d68c436fbd7c4aa30c26e4bb052afdb9cdcfd2f1641a0", "packages/contracts/src/surfaces.ts": "77c83ee0a096148969843d8286416ca4c3feb589689ef2e32ffb499399d0ed8e", "packages/runtime/kits/board/KIT.md": "f7cec71338a5af89a34093eaa90607c3dcdbf4eb3c0ee73680521af65c344d25", "packages/runtime/kits/curve/KIT.md": "859b1b7ada355be9d4a27cffb17dea06f624a929e94b19211f5d2c4f1fdc4cda", "packages/runtime/kits/model/KIT.md": "47f3bb9e9e15624faa989ca1ab25f66fcf058563a580b237062c50a308fd2a1f", "packages/runtime/kits/shelf/KIT.md": "cd28068add5f25c4c3dc52005cf90f29e4b834410479f59b803392bc4b59e702", "packages/runtime/kits/stack/KIT.md": "2e6dfd21cd345d901b647b2b1411dc4275eea6fcb2541d828165a5c8d91910d4", "deploy/coding-worker/credentials.ts": "f0bcb5ae706562457469a91e8ded201b19bb010be6316374c946f394a4bc6fe8", "packages/contracts/src/idle-rule.ts": "b5f4647f6ec1e96ccf38184db45025691118b035733bb095c4a4339af2386f57", "packages/runtime/kits/map/engine.js": "f82f6d217115a06be197850a1dd56d37fa2f56605e7aae766d520b43d288fc31", "packages/runtime/kits/object/KIT.md": "3bf6481619ade95940a1ceec0fd0bff3947a8a56aa3de75ac2aa1576ae4ee016", "packages/runtime/src/abort-scope.ts": "d6fa1f4988e13978bac4d3cbc943a565e2cc22dbf832e5e0b24e088ac630ea35", "packages/runtime/src/database-ca.ts": "de970a38ea2a8082f85b3b1b8b864d4c1959a5c4bf7a01f7629cce61826576a7", "scripts/native-company-artifact.mjs": "e394bc799104f188769de07cd3be14e6c732a1a672113ea45d349a29d8e0ca63", "scripts/package-coding-executor.mjs": "30e89beb2952a28f975c395e34f6306163145dffaceca88161599867d4ed4765", "packages/contracts/src/folder-key.ts": "b1678966e3f8506a7786d4c5dc01afc820d7aef968551bf96d86d8abfa0f22c2", "packages/runtime/kits/flow/engine.js": "62cf0444eeab34ba3e4c62596dc604b5a8257f5b128bd994b8f78a71cea84082", "packages/runtime/kits/path/engine.js": "cddc5d6c56a1490f91296088778afa91daec95c4bd641c7043c4d0115433156e", "packages/runtime/kits/ring/engine.js": "3620c74c7928e410ffc9d2873a208fe7b0aab2c50b818a060b5b5e3407504563", "scripts/package-ephemeral-runner.mjs": "b38e2467bbd2bb107585deb2a9ce965d151df03b9fef8c2b7f9748c9b77f46a4", "scripts/package-lxd-runner-guest.mjs": "01d0d2caac97931560437b47291f01ac8423f6edc9a1863075c239c2c702483e", "deploy/coding-worker/host-watchdog.ts": "4fceb80cc82963b0e7b5fc1650437975c8fe5e22a3c33439b6dc25c3ce594a58", "deploy/ephemeral-runner/image/run-job": "8cf020104cf575e956a34710d50967d334be6f5988a5a6e3c6c17d8a99703fa4", "packages/contracts/src/abort-scope.ts": "1b3524396f594073470a3a10b27c0f33bb0ce83c34d042e9ace4c8aeb2d823ca", "packages/contracts/src/phone-calls.ts": "eb28a81163c4c984b310d2d4f22fabfa685693a5080d7e5d1ab1794064e45878", "packages/contracts/src/surface-why.ts": "804a9a85c3630f5d976431423651945081e2ff810767c4af7515ef5781eb5296", "packages/contracts/src/wire-values.ts": "2f747357ec034f8ae9e436acacd4b4dbc930e1ce129b7e12dabed425c7add9eb", "packages/runtime/kits/board/engine.js": "5db3e52d577e15918741d2a329fbef6cc2abb6f4a1e8db2b2e3cf2bb3e7fec1b", "packages/runtime/kits/curve/engine.js": "999508c2ff07d8f3b069373d869605f0aab513dd0c44b8ba2f2d5a3d886e5c40", "packages/runtime/kits/model/engine.js": "413184cd58eb27659fd4e96b38b38d296acb554a350b8f5b7dc886df80beedfb", "packages/runtime/kits/shelf/engine.js": "14cd1b55122b00b183854616d0d7508ec88d754ec92a02106c28219aaf9dd7d9", "packages/runtime/kits/stack/engine.js": "3782867a6b636529e523933afd11451d42c0bc39dbf20cfe2083316fb5173b8a", "packages/runtime/src/cloud-run-log.ts": "49599784487df93caef7d208f286b2cd31a785ff1a97032d73e1a5830ebb0645", "scripts/package-coding-guest.test.mjs": "5d041660812b5dce8cee0a43f382f7f3e4c948239ab99d93b13d9e9c101d3d64", "deploy/coding-worker/member-control.ts": "f44c7cbf4395946eec9752fb02e7024f8c60e1e79d721a71ecfe8afd9c2f5606", "deploy/coding-worker/timeout-signal.ts": "64034f2499497537cde7b460da0b4935947075d2c0430c12697ab2145f6e3bce", "packages/cloud-client/src/app-icons.ts": "157c407ec8816c93f4595fd1fc4327acb85c62161bb13821dbc547de4cf6a7d9", "packages/contracts/src/cloud-coding.ts": "d37e2379969cd77f72449b8e06e26da709bf4743f9c6890c2036db8edf939222", "packages/contracts/src/surface-talk.ts": "4b54cf175fdb6d7920fdb937b4d25f06da5fb4ec4a8599d58c64d92a23398840", "packages/contracts/src/surface-tour.ts": "ebfe3643cc82e17f255001be86d3a2a16fa0f5773ba8c4b7b6e283543d768345", "packages/runtime/kits/object/engine.js": "34c36cbf73eb831ea30bc6dd4dd53a6a41326d181f72e0a48123dae3dea94291", "packages/runtime/skills/talks/SKILL.md": "a8488d2902e684935646d8b4829cb590f7fc4704628f8cad08951f072405f847", "packages/runtime/src/cloud-app-kits.ts": "869f06ac03e78b3338b1d4ce11a80708fade9bf9c2e77ec6638110505e49e26f", "packages/runtime/src/cloud-to-prove.ts": "ef674618f3b677a072e5c555a01a50b313d10526c721a4d0ef96f14d774bbc31", "packages/runtime/src/cloud-wake-bus.ts": "84b84bb4e4396a1eed7381b369584ddd071f226e6d0cbe7ebf119ad7be42ca9b", "scripts/package-coding-guest-agent.mjs": "246b70a83818d90818e4b8be7410453da67c66093196d455393ed06a8536a19f", "deploy/coding-worker/command-routing.ts": "d400b174c394d2319ff7844f8fc513f313f029b00de421f91270707619ae3f86", "packages/cloud-client/src/agent-wall.ts": "fab7b9949183fb010f939fcdeb49e9d45b8a5cb2a1b93597abff6847224c9584", "packages/cloud-client/src/app-groups.ts": "e98ee0b183ff9164d1a2655b46231370032df05de3b8408821294edc05f0462a", "packages/cloud-client/src/interfaces.ts": "98944689120a0df500855f959d97bfe1390f0cf7c440c23f32cd2a4d2d6831a9", "packages/contracts/src/cloud-machine.ts": "6daa21cd7d435d3ef8905aeb9da2d5835da5181b831ee4024b4506e9b783bf56", "packages/contracts/src/env-allowlist.ts": "0f07ec191a687760c4b2d585b191fe5e240d764d3f6bf6059f76d6e0948117f8", "packages/contracts/src/surface-chart.ts": "baa2265690a4d5ac4f3b65f6b3b978d7a023d073ce0234baeb88dc81d7cd1b87", "packages/contracts/src/surface-merge.ts": "51ab2eb1bc7f92af83fe2eac17838dabe8db07c53e9580524d88a7a297ccdcae", "packages/runtime/kits/figures/bolt.webp": "5679e2be9cdcf08926b2b1b300c57c05bdfc630a698ba07fa72e1eb0793acc44", "packages/runtime/kits/figures/moon.webp": "4e1aad0ad63b237291a26b2078e5599a2594b1336e077becd5577bbd6e691b61", "packages/runtime/kits/figures/star.webp": "836f70caecc720a67985827f23189ff635450239ffbe7914f06b37a2fe07dfa9", "packages/runtime/src/cloud-bank-sync.ts": "7efea4d8dfe733076af73667d6df6e56eab0401a94b8e22cf7e1a945d009d040", "packages/runtime/src/cloud-light-ask.ts": "f295dff5a0444ef3da514380f64e9def9cb2db739a4148db08562be0eb0ae2a9", "packages/runtime/src/cloud-tool-json.ts": "adf0f9983a4492db3a221867ce69f1a36be1961bf81840a38f209ee7cab75de3", "deploy/coding-worker/repository-fetch.ts": "c8dc0ad8ec19e4f99faba2ebcaeff269ed32e43a4a51137021fe7c90314a17ba", "packages/cloud-client/src/app-program.ts": "f45baff0fcb7eb297ee27adc28569bcd7e950c30f6580e9111c7afa5c1721b1b", "packages/cloud-client/src/app-retired.ts": "b1c3fce977155e602c9151f6f24450b8bcfe6c9d62210a67aa875b690b013312", "packages/cloud-client/src/toml-subset.ts": "988b2584ae13f5943919402aca108485a6963ed96320bfbf3c3d3603029e8078", "packages/contracts/src/surface-colors.ts": "c37717b77a34d3b55986acc35ea791762ee21ea7ace7f9659804e183a92707cd", "packages/contracts/src/surface-layout.ts": "b02ef9d498268f66826437633ad0241bdd2cd11d5d9ca3b8c3e496876a73f940", "packages/contracts/src/surface-report.ts": "ded9a529b2fbd02f00119c3795dad0db825785d3ca7bcc36ee0a0dac5e375a72", "packages/runtime/kits/figures/acorn.webp": "5261c3db0e89c692fb3d2d3cbdca350f8470e40e7daa0b0f8f759fa634ed7372", "packages/runtime/kits/figures/cloud.webp": "64ed3c6561ee7b179a33e26e4630ff02a590bb0049dc799751c58ac069563a18", "packages/runtime/kits/figures/crown.webp": "e2cd7e528abfd696b26fe3d6743f6e0055f1cb0c984f1ebf84977e5e8f6e3fed", "packages/runtime/kits/figures/flame.webp": "1cbdf30836762b5969310e2c2158de6124a89c07d7c109daa53e162afc3ae88d", "packages/runtime/kits/figures/heart.webp": "943934e77721745d2372b88baf95091e9f3907d8c95b92fc95cb1da597584513", "packages/runtime/src/cloud-agent-head.ts": "6e9a0b097712b3874cc388fa03db94ca717d3219c33379f5167df19b92b1360b", "packages/runtime/src/cloud-app-guides.ts": "ab5c74b5d2e8a891e5163603bc7191c4014636dc76ab316de7d076c9e1735420", "packages/runtime/src/cloud-claude-box.ts": "8999ff7841436189bb41c7e2181b0187d98684961c73c1611d97f58fbad980d6", "packages/runtime/src/cloud-code-tools.ts": "bb1912cbd50347ff001530bcb50c55ef47c6c44bf566b9ce00bfe3021b5e8a1c", "packages/runtime/src/cloud-codex-home.ts": "dd7aa0a1aa30ff8924b22d6b4b88403f65c77c22a5b2d00ba0c3de39faa88e5e", "packages/runtime/src/cloud-data-tools.ts": "fd30b45cfdeaab26e13a09111d2268a33daf60d71b1a5af5429e8e97f1653622", "packages/runtime/src/cloud-gemini-tts.ts": "fb2e08fb7446ff66172847757819b3159bf08b802a99d2eaf272d1dd29e196ba", "packages/runtime/src/cloud-run-resume.ts": "43a886b497fe1bd4b9fdbeb32718fab683857bf85f25a1fc11bc1d4ed693de9f", "packages/runtime/src/cloud-site-tools.ts": "8b7980e6d2a6fac5dde38e6451a3f77d9bc11bd8748a4c56ad026beb37b4fe0b", "packages/runtime/src/cloud-x25519-box.ts": "a1115e24b00da96e2d77529606c36a9c11bf47bad1eecf93dd013d1aa1854fc3", "packages/runtime/src/mail-unsubscribe.ts": "3553eac20887899b01efc1cc084f2997288bfcf28eab9eb2e11fb713588de6cf", "packages/runtime/src/memory-tree/fold.ts": "ce2fa0b9b6c235c8675496d30a473500105e33d4448e909663861f1a9e09b3c4", "packages/runtime/src/memory-tree/tree.ts": "91613170b4c9cfbd87f239c6d6fe54ca1010710521d4d8f84f008b9883b34c74", "deploy/coding-worker/command-authority.ts": "081148617aa074917237fb077b158805172c90e4e1c8faeaf1f5de319c4dc6d6", "deploy/coding-worker/qorpera-coding.slice": "9855f3a09159ac77618df382e9c30f6e4263e7b82739e126763a8407ce5501ad", "packages/contracts/src/claude-box-host.ts": "1e9407d04ee9ae6449f1af76d57e80bb4924624f8a7e340e99e75a5ad5fea7f6", "packages/contracts/src/code-git-tokens.ts": "3bc7e420948ebe89b2fc392410fc75432ca11e602288f1b77679f67660106b6b", "packages/contracts/src/surface-library.ts": "935c7a762fa5e472752301e5b4961aae0a81915d82c14377b5a950b37056ffa4", "packages/runtime/kits/explainer/engine.js": "c9e16cd4ce13b5cf3eb6425a94a2f6156bbfc7545acccfc6cc6b07c37a0b8230", "packages/runtime/kits/figures/planet.webp": "32300513535732096564f03ffe98ff632283cbeab04aa0310b14a4b847df49b7", "packages/runtime/kits/figures/puzzle.webp": "020190462105e5ac2666291f8d0335912b3e2946d2f99862456dd6f663601e73", "packages/runtime/kits/figures/rocket.webp": "98444d6eb691c4e39e38eb582b9d7c1db186b1a66171214271879f43416835ef", "packages/runtime/src/cloud-agent-mouth.ts": "080a33645709b57d4012dd0e046c9010079c8d780f0bf448ba9e5c4797c8f62b", "packages/runtime/src/cloud-code-checks.ts": "c5ab5743c1fcecede745f31cf934850aa3b1a2de0aeb9faf1ea20166150945c4", "packages/runtime/src/cloud-event-tools.ts": "ddd16cbfc0c35156e080cb6702d66f8a453a42413347441d1d29e588c03ddeff", "packages/runtime/src/cloud-found-false.ts": "322349acd4b6292eb32a0d1c629e8df6dcfb9a272ae3c32888bb69b5ed5f9640", "packages/runtime/src/cloud-phone-tools.ts": "2e7decb5b2a1c898d5ec16d74c3ee8aaf080dc901db01eec52f3fe7ddb36a8d8", "packages/runtime/src/cloud-skill-tools.ts": "7a40f4073d46e32ca822293b0a406c2f42bd8e38afe32d0a20076bb1b5a10f75", "packages/runtime/src/digital-post-memo.ts": "8453ee3d98e114776973a7d241b69485ba4d9813f57d0908cf7d9315e3f75c9d", "scripts/generate-cloud-runtime-bundle.mjs": "e690c895abb7a5fedfbe9ce73763dcb05c4c2d962375a0b086eb7f09f05bac1f", "deploy/coding-worker/coding-environment.ts": "19d6beedfcb2151904e43b4d5492f0ac4e131bc6b408b1623e4c46a1e5da6f90", "deploy/first-node/native-codex/source.json": "a989ad31bfac9bffe5b3dad7d4d60dff1063f6e38a140e178395e407de34c28e", "packages/cloud-client/src/cloud-request.ts": "e30d43d1f3561b2910f6e53509f19cab8bb8575849e9b5c30ba1b7831a223035", "packages/cloud-client/src/network-rules.ts": "43dcfe76e9e1e6ebc2cd3a83d580310475ea703e4b87d1b155acc91cd49f484f", "packages/contracts/src/surface-strategy.ts": "fb5d14d0f9561d8aeab999f7dec99bd5ac1d7e5359158aaf824e4051b9bd13c0", "packages/runtime/src/cloud-chatgpt-plan.ts": "3044246e8a02a5cd32ee5dc0b19b8f73d18790b227e97a415e0633ee80669ee4", "packages/runtime/src/cloud-folder-todos.ts": "026f50a7bd1d1deb7dc9d6b29b52e0ed163160e7eb615a88a65663f013d3edce", "packages/runtime/src/cloud-gemini-image.ts": "a5bc839bc23332e796f0ce0a4b9e02f949431c12fa616b06a7794baef67a09e0", "packages/runtime/src/cloud-hiring-tools.ts": "c44d438f7bf47f19211a2af8bc9c21c02cf543c72973c2c735a8b8e12d32eaba", "packages/runtime/src/cloud-home-channel.ts": "a2a5d3bfc87c275e583a97eabce0aaf946f6fcaf9018b3a6804feaa5462c8de7", "packages/runtime/src/cloud-memory-tools.ts": "baaeb1ef3ca6b31634b2ebe7c7d5155453c7ef5cb7469368c3d10260379c3a83", "packages/runtime/src/cloud-routine-pace.ts": "63b34a20c4506c603db58739737a1e2a0983c5987f00862e0ec8d0add772c7dd", "packages/runtime/src/cloud-run-log-open.ts": "a5ed0f4e7da9cac76f77e2241314aa5fd055716b87b58a72f7f33d21174666c7", "packages/runtime/src/cloud-secret-tools.ts": "0a481709ea450169e6804f946ef7b9a3f8fa8f083c38853d3c7d00e5b8e59418", "packages/runtime/src/cloud-worker-tools.ts": "986dceabfbd508565adc62825435bc561846b3a6013fc0c131a8ca3597efca54", "packages/runtime/src/memory-tree/render.ts": "77875bfa05035faae69f82767b71e3b4ea2489de77ecca4fd404767624496aa0", "packages/runtime/src/systemd-credential.ts": "1d3eb8038a369c58418cbd8248aecf457662cbb3430cc84847235c2222a82478", "packages/cloud-client/src/interface-apps.ts": "beec4631301267c07b39f6757308d2f8eb2956020416e75d75111495c7a0ce42", "packages/contracts/src/cloud-code-checks.ts": "cf9d5ba3ca461a049c1664fba1a1f07b6e954c2b95a34fe57374743e5f53318e", "packages/contracts/src/surface-economics.ts": "dfbf845ebf910fe951f149c884898a84ee1cf0b40ed6f4ff5104658f3f236f28", "packages/contracts/src/swarm-diagnostics.ts": "2589399bf174e19429c5df17a93fec03cab33a5446be62a567bd29e0a6690854", "packages/runtime/kits/figures/mushroom.webp": "47b6a2646ec2f90b559cf66cfeaa86dbc2c665472db3db7fd96c36ee4fad29c0", "packages/runtime/src/bank-summary-reduce.ts": "b4c435a90e2cfd0729fc7dbab0dcaa22b193e342234905811fa905cc120d099c", "packages/runtime/src/cloud-action-review.ts": "353c2109dc75beed12d21db9a7888e9da4855532212c41f10a4a1ca4757b23b0", "packages/runtime/src/cloud-claude-worker.ts": "9de8a429fb1046417c1cf3e38e0d350adde355eef47e5531b7a5ab323bb1b58d", "packages/runtime/src/cloud-command-pages.ts": "773566cbf9e384cc7dcfdc46f8fae2f6cba0062b79b3c1ce81b5bda6c0b69f63", "packages/runtime/src/cloud-folder-hiring.ts": "133f40076d872aae8238a5374f0725b9db7fc1217a68f98adcc475dfed30f3c6", "packages/runtime/src/cloud-folder-images.ts": "0a5c963c70216de44bb40fc210422c24e69b910ccf55d61c138e7a123c99e86a", "packages/runtime/src/cloud-gmail-mailbox.ts": "72759ff119644a741722d61e32b5a0feb83aee60c51db7b2cef7d8435443b216", "packages/runtime/src/cloud-machine-tools.ts": "7c8d89b15b7c32b5a89e715ff0ef7b28ebe6b51819ab84a83c947d22cc3de7e3", "packages/runtime/src/cloud-mission-tools.ts": "f0c440a5afc4db543b7ad73777fa35650c91b08c00a38e40ca049096aef415c8", "packages/runtime/src/cloud-native-egress.ts": "67e739c28f60c2353c8dad00de3748536ce96b42a6889260e7070c96769f0e66", "packages/runtime/src/cloud-routine-tools.ts": "a4913d81273ef49a462df70ae39302349661d0261ad0d524d099814cc4595fa4", "packages/runtime/src/cloud-run-telemetry.ts": "e1bc0f9ea9cffca1c6c032cf58448f0bd75169b3d44c260d5f7a53ac92c32f7e", "packages/runtime/src/cloud-runner-broker.ts": "e6ffdb689110d53a3f578bde753befce90f77ac5a3dbf242972aabf6c25ac2f4", "packages/runtime/src/cloud-runner-worker.ts": "a92b99cb45ee29b8b210d7d97940bc0d310dfcf5fb4604bab1d44901327151d9", "packages/runtime/src/cloud-secret-broker.ts": "3fd26273d9bc6ad461ed4bad3231acd9fb84749bdcd77ea2effb106f84adacca", "packages/runtime/src/cloud-secret-crypto.ts": "8c8af8a919160fe5b71c74f138ea59456758301709922b4e812fdf697804c456", "packages/runtime/src/cloud-sidebar-tools.ts": "efd47447cea4cf99053d6fa3781ecb1fb80521b69db9222edc34ae9dd01c9160", "packages/runtime/src/cloud-surface-tools.ts": "c1115a9334436f4275dc45d9f6e64b420836589975356de3bd66fc2800673fa6", "packages/runtime/src/cloud-vault-capture.ts": "a9b87c056b2c43da223413e7d4c90a0f078d6419c0eeb72bbc2055306987aeb3", "packages/runtime/src/cloud-voice-channel.ts": "c905a82dec25f014f604ebc76cec85cc94edcea79dc3ed36b89f71b8529dda71", "packages/runtime/src/memory-tree/compact.ts": "9d8feea9d1cb0125f398603b0f20eada08111a54a60d2e2b96125757ff069dfa", "scripts/package-coding-guest-agent.test.mjs": "b4205b5cfeda6e08ec16c4d9df450080255ae3d7463fa0fbc7af0d782a500602", "deploy/lxd-runner-guest/harness/package.json": "12224f8d58bd2a950ea6e6c3e24a2f1887bc54b22307fe01532dda4da257bd2c", "packages/cloud-client/src/interface-query.ts": "a6bfeef07bdcebe4d6d75206048a063fc1a3cff1e4790fd754b19cf9d51066b6", "packages/contracts/src/cloud-coding-guest.ts": "b942553b117b49cadea773f37e3a9cee79d28ded604bcf9cecd3fcd990ec5f1d", "packages/runtime/kits/object/vendor/three.js": "3a05237cd01bd3725d6155c5c4b584d37fdd737d5a867cd203ab35c6bd6b0c63", "packages/runtime/skills/talk-listen/SKILL.md": "8231ad6d0a4cf5cdc790e91907e1373a81f09c7b782c7c835509d6d739e246ec", "packages/runtime/src/cloud-claude-key-use.ts": "638ac20bcdcda1b36b035361d2af85e74e4a78f49346d43baca4da0e15113165", "packages/runtime/src/cloud-coding-control.ts": "0b7f09d4d7af40cb601844c2af84b9c07d8f9920b8131f749095f3bd6075426c", "packages/runtime/src/cloud-connector-http.ts": "6eaa861ccde364dbedd86a3ab17359133ec7c379c470b18e027d16e6d4bbe064", "packages/runtime/src/cloud-control-errors.ts": "b39ebed5fd98653e068ded8a0d52dce54bb83a4bb673b8c1dd2f26d1f28855e0", "packages/runtime/src/cloud-folder-reading.ts": "565a2e8c6fa126bc6e5c66c678a24cb784ae531f3244361627cdb3d9b9a18a14", "packages/runtime/src/cloud-folder-sidebar.ts": "2057bffa8b563453b722c8d1ed695a155db86b926dff16043af924603d311ba9", "packages/runtime/src/cloud-folder-workers.ts": "a496e5a1b05825353aa3c797e37a4d6e81746c61c98e2d37713b2024cb9086b6", "packages/runtime/src/cloud-machine-screen.ts": "5eb30be0c4be94b3886a0cac48879ce63b1df971e86acfc3d68706c8f760a92c", "packages/runtime/src/cloud-narration-peer.ts": "1eae64df2b5413256da0502ce3d888e41bd42d99a966b8fd4d86f9d38acdc8e8", "packages/runtime/src/cloud-native-failure.ts": "dcc98c520931de547fcbfb7755083a022eec05293372b3520d7a50d5b23ed95c", "packages/runtime/src/cloud-run-log-folder.ts": "9fd2ba9082ce38a35e473c6076b1d273287bdeab175de5ed177979d4474dc130", "packages/runtime/src/cloud-runner-control.ts": "e75fbf16fbc8d394354adb89005e23fb6843a492e4b17ec8d4068f7bc6c3a354", "packages/runtime/src/cloud-runner-sandbox.ts": "62a184202c73fd54215f10641b625c49b26e3a607796bd6a589e7e0b62a128ec", "packages/runtime/src/cloud-runner-service.ts": "1cabdfd421536d6baf00b78a7e6e804a627bc7f366031c6e0b083646a0a6f519", "packages/runtime/src/cloud-runtime-bundle.ts": "f611ed82726cb6ea89ebdd7ebeca7416a39326ad2c0ffb51a1a2fe15aff5a994", "packages/runtime/src/cloud-runtime-policy.ts": "825f05a16e786ab13d3eab180734b40e7270624dffce72fd7c06a6a9a2a64a27", "packages/runtime/src/cloud-subagent-tools.ts": "ed5d61b25985c98e5795e280aaccc6ed0c9f70570498fdd2d9d8c3e8b5c754e5", "packages/runtime/src/cloud-surface-images.ts": "2a1f655c644c5735e90ffb4eab855e4687148ab243989da942d2adafe459adb9", "packages/runtime/src/cloud-surface-shared.ts": "180c0f3bb79ff8202838e1d5f6a69f58b3ea477c659d4e7559fddd19f1e77350", "packages/runtime/src/lxd-runner-bootstrap.ts": "ac2b8e1a2fe3fd6759de0d9ce0f404bd4f54bbdb0f7d3836a475fe8a9c1b525a", "packages/runtime/src/memory-tree/run-work.ts": "93f977a7b13c855418ab0fc4ae496473fd3ee624011173a5ac60ce95efc0d784", "deploy/claude-box/qorpera-claude-box-stage.sh": "d163f06252faf27f8d90b1722d459e0d5c3834c4caa609fb1fbec788e3233c03", "packages/cloud-client/src/cloud-file-bytes.ts": "25d6e9f509d7f02d54119fc60d2dc11f077f456a37c0d8bf726d900e6295a7fb", "packages/cloud-client/src/cloud-skill-file.ts": "e406eec54b0f89955d0a75998b5bbef3d27ef48ffa2e8bcfdc40391126b859c8", "packages/cloud-client/src/memory-run-files.ts": "2b04ea04a9c8153ba5e4957032b0d54a9f82aaeb2a78ae25203b00e56c5b8eba", "packages/cloud-client/src/staff-characters.ts": "2378c657a62f6a06f1c7bc30160517cb36d0330e338fa77b0460b049f65aa7c6", "packages/runner-orchestrator/src/code-host.ts": "bcf83a39a9c16bfe640785cd85af15f4da2b89d38da2f75f0c741ddcc6080156", "packages/runner-orchestrator/src/code-site.ts": "d44c95e113170a3ea6916f622ebdd17978a67e608a00aec0d744e4e5f4a21566", "packages/runner-orchestrator/src/coding-vm.ts": "df72b6b4cabeaf06fc3caae2ed70fcd34c4590f48376f258c4b3c82f3d3d0d20", "packages/runtime/src/cloud-app-kit-program.ts": "2ceb9c0d25b6180e4b39f06d53714c0ecced32a888724b2468cae854e7fba5fe", "packages/runtime/src/cloud-claude-year-key.ts": "8d79a9313de930c3de6cd8fe7b4add518567fc41cc7ba81984fd9ca8d0f8998b", "packages/runtime/src/cloud-coding-watchdog.ts": "a472ef690c7d273d96255b6c18a90f6113d6d243e31f7b7d7c924e283c8d1027", "packages/runtime/src/cloud-connector-oauth.ts": "32dc04cf2558a6b572dbe5f7645bf49761050be7e104ab94e21ba2b10dc3bd23", "packages/runtime/src/cloud-embedded-assets.ts": "b789addc56217fd91590edcaf56423879e48b46fc51207ab78cc3b59d3b5e4f8", "packages/runtime/src/cloud-folder-routines.ts": "61a77ef24a69116f10f7213c2e31a71e7cf15b6223a1d260dd5c6d5fb9ffe72b", "packages/runtime/src/cloud-github-autosync.ts": "fff5afebcd380faefef5e18c3b35d846e0f2083d095f9e1aa8c669adb1b39dce", "packages/runtime/src/cloud-good-will-tools.ts": "59e552e55a263e485f36b706d8f32097612b584391b4662d30d1f06adc3276b6", "packages/runtime/src/cloud-http-server-kit.ts": "085d209d935efc1e6483deac5183470aed96345b48719fe348c54f901c0ea9db", "packages/runtime/src/cloud-native-provider.ts": "98174899d76dcfe3ffd751eb9d0f65269746952e550de0792ea395e7c29dcaef", "packages/runtime/src/cloud-picture-channel.ts": "28f987a9da75c799bb1fa09d8cfa826ac4ad782bbe2dea82c2178a76ce3704b5", "packages/runtime/src/cloud-platform-skills.ts": "5fc6a14722e4bb4c0453ad10f2bb44320a890c5e44616f1cea5b8acdb10f121e", "packages/runtime/src/cloud-subagent-runner.ts": "3c261cf4d5aff8ac3ca20c32c903ec868a1a02e2e1440682d7a4cb558c827d39", "packages/runtime/src/digital-post-pdf-text.ts": "637de3fe79b3d2dc11771534da843d56fd3922a6503f5f6626edeabf2d364cde", "packages/runtime/src/native-provider-usage.ts": "25a89a2499aa9a0886534f22c1c4316ac47070e1088e51c2ccdcf57eecc8ceec", "deploy/coding-worker/home-session-authority.ts": "0267255b9164f7b94e189f4db92ccb28a72eda6eb8b7fa98f9db17b37dd934dd", "deploy/coding-worker/repository-credentials.ts": "618c4188ee507130fdaebe37d12081784e589004465745c86a6b0148aeaf8d05", "packages/cloud-client/src/cloud-member-data.ts": "8f73157b8362a1ad4c3dead7b33ed48d28ebfee54b7f2f3c2ad94b034e803117", "packages/cloud-client/src/cloud-tool-result.ts": "4efd622f934871114268d9ac8932fb133d68045b464c2161c52a7dec7556bd5c", "packages/cloud-client/src/interface-library.ts": "771b1e4e78e738b159a109f6ec45c7da227c3d98f37411b8f11c6cfb0c6ad1b7", "packages/contracts/src/cloud-coding-command.ts": "fcb043ad5a449bdbee6db5a92117044d31c415d18e2789fe931a7119ec499c8a", "packages/contracts/src/cloud-coding-session.ts": "5952f441833f4e1072a63dcdd38ee14713b26b7017c9ed18ac77699d0d845b2e", "packages/contracts/src/cloud-coding-storage.ts": "84b0d0e08548ed63043882187fad0f95d52c71e6650977fb8b87f358c566279a", "packages/runner-orchestrator/src/agent-plug.ts": "637c0d3498f20aa41d9e41a6eb8e97175ca1ccbac8e78feee684ad372432e32d", "packages/runner-orchestrator/src/code-words.ts": "7ab78f2c00a603f63d4fea90dd49c86952d98bbe8fdf4834fa14157bdf250bff", "packages/runner-orchestrator/src/coding-git.ts": "ba2888a60e2d5ac4fed0d6f9a08492bbf3c2de61d01d7d8cfb0cbda83130f71d", "packages/runner-orchestrator/src/lxd-client.ts": "c5b5e5e2248ae89ef7a76221bb3b1b13c6fa4a473c7049751c83d23da10feb52", "packages/runtime/kits/explainer/voice-peer.cjs": "1aa7d98bd4a8d61c692dbe8183b212a52791805045ac12dcbcca011f0aa622bf", "packages/runtime/src/cloud-app-narrate-tool.ts": "ad77bd396c214a13c9772158888ef629b1f1a10df5b031046218038b83bcee58", "packages/runtime/src/cloud-claude-key-vault.ts": "d30b72e0862d1c4578395c319419f6df64fba1807ad0d87d394673b2bf47f2ca", "packages/runtime/src/cloud-claude-run-offer.ts": "d0641cdb4b4aa8058e76ac0f78e6102a7f30d6e9e3072aff705412ffd5a613ed", "packages/runtime/src/cloud-coding-git-guest.ts": "b81f17c7a2ade58b645f3dccda080df0a9d96bf65b220226989316da838dff6e", "packages/runtime/src/cloud-command-page-fit.ts": "371893972087926f27bb30e2367fb28fd17cd6e97c8f9e0c24b5522246b8972a", "packages/runtime/src/cloud-company-accounts.ts": "ccb6e1d209c54bbb15bee21ace0f5ad1ffae496c3a2cd90bfd012b91c52d560a", "packages/runtime/src/cloud-connector-github.ts": "df3295badbc52481cb9861e6a8bb8551e02d8f3b3375c26ee35183f1209e5752", "packages/runtime/src/cloud-connector-google.ts": "09447b173daa5216c4e27ca11d1cbe80cc879c6cb8b0e9db2fdb6284b3a927a6", "packages/runtime/src/cloud-event-hook-vault.ts": "1a18831cf5d601a249bed01bb1f2a8503193b200a38b77436fd1a48720e4f33e", "packages/runtime/src/cloud-folder-app-tools.ts": "6ef4fe397cb9a9832c4841de0e29cc24bdc14623b0482fa71b93845ec9ba855d", "packages/runtime/src/cloud-folder-cache-dir.ts": "e5dd8146254c4df7416ef5f8557c3b3dc3f55e8457ea092f62fc636d03c2df5c", "packages/runtime/src/cloud-folder-notebooks.ts": "195f977104e1b15f372d0cb87ca7f66aa7827f838e6425df54b4bb10e566075b", "packages/runtime/src/cloud-folder-proposals.ts": "5e9ad6f522d5d70e51348a4ee756fd1fb2cc11b0db30dd2929364fa1a5f43637", "packages/runtime/src/cloud-gemini-key-vault.ts": "0ac2b602dc98f7455d942b0d4c5a73c96987eccbbdf42f905314ad6ed22d1fce", "packages/runtime/src/cloud-lesson-distiller.ts": "f31c7068f456f0cf4362ec9cd6aecac669ee0548795fa30ba83343aaf761d7e0", "packages/runtime/src/cloud-native-isolation.ts": "107c86bf17b671de1e99caf69738f4f7d25c4131c163f99def99e9ee0880c2a5", "packages/runtime/src/cloud-platform-updates.ts": "01e83cf4442f2d38dc61a99c28f443b8ad352cafd8a74184803003b3b1011e62", "packages/runtime/src/cloud-run-picture-lane.ts": "ba547bb1c78963523d6ae672763648ccd87bcc9f908a4f14fe931d3871336878", "packages/runtime/src/cloud-runner-container.ts": "00ea916f189c1d892153a5afaaaf38145e232d425b202b5e5470f6593cd25da6", "packages/runtime/src/cloud-surface-verifier.ts": "c8a5b9d43e95bed8a0e2c75665d10be561f73c62de56464e1db4052fbd50ebee", "packages/runtime/src/memory-tree/step-lines.ts": "4fd0201f12a3819fb09f026714facb06d75a47a76cdb7d835ac46e873ceda496", "deploy/coding-worker/machine-command-routing.ts": "11b4b7a0b93ffa03239b3838c68cb0e2a7627e55b7f703fe8ba2a2b08540692b", "packages/cloud-client/src/cloud-agent-folder.ts": "934e98cb47f8a49b4d7b7a93744f74eaee2947c0e30679ea8e0e90bebb9fb88d", "packages/cloud-client/src/cloud-runner-model.ts": "042dae5bfdad0f9b251253983c11fccee3d357f4232f162e3fda1dd6f8277aed", "packages/cloud-client/src/cloud-runner-usage.ts": "3d54acf56c1c5dc8db2ad42d71967c98236f07c154b9f73cee7f9af874facef6", "packages/cloud-client/src/node/trace-context.ts": "f1eda3f33620e9687e7d46c3b6d11a9c9b62dee31f777f439971e2561956e51a", "packages/cloud-client/src/staff-template-ids.ts": "d20c8238a569ba49f0ae22a28140ef9319bfa196e41474c39e8f73aec02bdc05", "packages/contracts/src/rpc-catalog.generated.ts": "d3dfbdf404a0cb7e4622f607d5ea414433b3241844d98d43634f006c7a9ae3ce", "packages/contracts/src/surface-shared-assets.ts": "42c701e97e8749922f718c23a1854fa4818b28a77f02f8be455393f52f9118b1", "packages/runner-orchestrator/src/abort-scope.ts": "24c0f38252a0b2d7b113499601c6224a38321edcb82127707044d39587599bf9", "packages/runner-orchestrator/src/code-checks.ts": "40493b82b91e20f8ef75957d6793ba07ebbb0d786da8332c834810897e9b5b20", "packages/runner-orchestrator/src/code-import.ts": "6cc1755cfbd98db6c4edecc33e7e998efa040d3095e24da42dc7aaf8688573e8", "packages/runtime/skills/custom-surface/SKILL.md": "3228a72417fdb3cdd40bc3c6b003b9e596f5f1199329b8a7a315bccc1ad333c4", "packages/runtime/skills/product-studio/SKILL.md": "9ce891df2ed33e5d57c26a54a13505ae3d7269e0625c72845a8d9733f2983ed0", "packages/runtime/skills/research-check/SKILL.md": "7545072b89d1fdbc139cb6a0a6c8625cad0dc1b687729ef93e2f158846e0f91b", "packages/runtime/skills/research-posts/SKILL.md": "2cc40890644e89930335ca9130073cc8fe4f15d79b45c41ca64e991df3e266dd", "packages/runtime/src/cloud-app-kit-explainer.ts": "5e36052292dbd4bde681020fe3191c32d505fe19e17a989d135c630908f3ba62", "packages/runtime/src/cloud-claude-home-shell.ts": "a576949d20be5ba3005c9b2d21aea431536a168b11845b951687c661827605a0", "packages/runtime/src/cloud-claude-mcp-bridge.ts": "2d21bfeac6030cec73e6be26a6b1ac698627a9ff2b078ab47db7c149d48df40a", "packages/runtime/src/cloud-coding-error-code.ts": "000163fc98771b058c6b5b0d478085dd0b8822b183da1e83c5857a89628201b4", "packages/runtime/src/cloud-coding-page-check.ts": "54ab44fcd74abba9e34c4e1f32443842d64628dde03ee6e375419e2e49b9bd78", "packages/runtime/src/cloud-connector-adapter.ts": "cee17932663cde809533d313ccda374ec6af2b5d47685591a52cdede6354612c", "packages/runtime/src/cloud-connector-catalog.ts": "4f559e44ebe1c45c4ff2890d9dfa26f04525cd8eb5e7c0207221c9c54aa214d9", "packages/runtime/src/cloud-connector-service.ts": "b36026f916d5a48450fd0330203dfca9fa31896c4876be5540745a0ed3163510", "packages/runtime/src/cloud-digital-post-sync.ts": "d283fdc61f694940e7af6cf0ce1ce84e46684bfdbf05fce9b70eaca73ab49397", "packages/runtime/src/cloud-folder-app-groups.ts": "821e98a8fd1398df325a21f5e476db20609ea504b7af34460f0a27b1d75e1b23", "packages/runtime/src/cloud-folder-file-tools.ts": "378171c4577d53a55de9d6ef6f484552c7900dfc825e80eab4a54dd919968dd5", "packages/runtime/src/cloud-identity-recovery.ts": "1badfc2f38cb32af9ccde8ff9e2271cca0168cf9d1608961e917202608760c88", "packages/runtime/src/cloud-model-login-vault.ts": "138509a19d25b9628b6f6c7edbb30964a2ec99aa46256f7660d2432b4913e465", "packages/runtime/src/cloud-review-rule-tools.ts": "fac9ce624cfa50a809d7d2129f894597606bb85c2465f360ae1bf83f0320f7dd", "packages/runtime/src/lxd-guest-image-updates.ts": "e26ea2cf52158b08e28154fea0e75df1807113f7cdd42b17b951cdd62efe4947", "packages/runtime/src/native-provider-account.ts": "1bab05c1f06759927ed4696d4310eb17319570d567446043582cd150e94f60d2", "deploy/claude-box/qorpera-claude-box-ns.apparmor": "600638f776a8d2687b2ceab43ec228bf98c245ade07a691314f6890a2416bddf", "deploy/coding-worker/coding-channel-authority.ts": "c4ed6b67d2fb063cf73bf2a24901a9d6a075b797579405db7b800893ec3ffde1", "packages/cloud-client/src/cloud-member-folder.ts": "64432e2f19e9571ed0586a1dfc364e26f3ddf08a6efd91f1e0142a76147530fb", "packages/cloud-client/src/company-path-schema.ts": "fcb79875252f302b30f7ba12c9bcdb1a497823b5f44b1bcccfd9c02dded10953", "packages/cloud-client/src/company-state-files.ts": "0af05cce1ad4322139c6bb28d205f1a7395f4aa498504baa7c1fa48484f4d82f", "packages/cloud-client/src/presence-signatures.ts": "b3fd5e975f1188f567fadc3ce4fd02a7030eb2bb1350ba44668ae6a2743d118a", "packages/runner-orchestrator/src/coding-setup.ts": "8c23b70e97d2c9d06276321338021253f8d695db3ecd2e6ce32a0d226c807ac4", "packages/runner-orchestrator/src/lxd-provider.ts": "c3e3cd00a4d4c7622e5320bd3a677ca8f3f0bad3e85803234c55fa6c50778b6d", "packages/runner-orchestrator/src/orchestrator.ts": "3ac6bc039793b9e0975025d01b19f9d23f7a9e9df064b59e9071dc8ccc3c50d9", "packages/runtime/kits/explainer/voice-encode.cjs": "d3be0240e501289ad60ffe8a3f13823c9bcfac2cfc87043a420e6e4672ebea4e", "packages/runtime/skills/identity-studio/SKILL.md": "0db305cdff3f55208b13958d599e7ea5d67e7f2afb3229b2ca7ccd5f9b258ac6", "packages/runtime/skills/research-upkeep/SKILL.md": "2a988e4a8fd564f9b9e33e02d418812308b6aef9142ed273a02a60c7595984ce", "packages/runtime/skills/strategy-studio/SKILL.md": "0b0fa0164beed835a5911e51ef72f83eddd4f25bf2d02d9da7852b941ed97cf7", "packages/runtime/src/cloud-chatgpt-plan-image.ts": "4996cd25efd5e702dac43f1ea873410a16c73f11a9b08a0d38e10d463a7b8421", "packages/runtime/src/cloud-claude-home-review.ts": "536b4906dc0542a51ff3cb3ec43d8fea99d43c2faca8dd901a994572ace6717d", "packages/runtime/src/cloud-claude-login-usage.ts": "e5214167f263aeb80eddb7ec4e44693651bfb97ec9cfc074749e457a83bb7cf9", "packages/runtime/src/cloud-claude-login-vault.ts": "d7fca482774fe4b159b463cca6482e1f19cd1aad7635c26ff822faf6921a9197", "packages/runtime/src/cloud-codex-tool-session.ts": "de6e1906292361e6e5721c68a4537fb9c321593c46ce3b11eafcca7c12fa3fd5", "packages/runtime/src/cloud-coding-command-log.ts": "eb475c9efc3e0fbffea93d5eb3999efdb9d8e1f86e1bf82628a7b22739beb127", "packages/runtime/src/cloud-coding-guest-agent.ts": "5f92a85540f4ce8efc8e9bdb0124b36fa4eb65bb3439c50fd468111638d6cd99", "packages/runtime/src/cloud-coding-value-names.ts": "0af677bad467e91c6ff9b7f31b003128be232b760f8ae3c9a26c6edde7184ec4", "packages/runtime/src/cloud-coding-value-vault.ts": "1c7eceb30f918f82c2d53b3dd686eaa45ebb579e3ddd472b52c630c83c1d9272", "packages/runtime/src/cloud-event-verification.ts": "959d1c3c6287874e63bc1fc44bffd759ab49c3c1a1cf51d086acd3c53f245b0c", "packages/runtime/src/cloud-exec-process-order.ts": "f13c364c6c930a651e2b71163dd02a858eaa4586a66b6207d4243e361641acf2", "packages/runtime/src/cloud-folder-app-retired.ts": "b2458b901abb32b9f05cb37f706c13f5aeb961bff3d944a0ca3ebaf7dedaf581", "packages/runtime/src/cloud-folder-group-chats.ts": "61b80835d8b8dd550145623e5514058b1a3694fb12455dcf5fb79a1bc126f870", "packages/runtime/src/cloud-folder-search-tool.ts": "4b68a94f5564149e735795081bb7ab2cbd58c883d5c52b6b841bb3b2d92c00e6", "packages/runtime/src/cloud-member-offer-tools.ts": "bbac5875c24187874775daf72bfae1a0f19b74da89a439e8e5e81f6e798eacc9", "packages/runtime/src/cloud-model-login-budget.ts": "20651a72f57aad394810aac81f70accb2d5fee91c6143c33c8e1cff307ecee34", "packages/runtime/src/cloud-model-login-helper.ts": "738fee36fa199bab76ea5099faadd8123a39e3a1d8687b112b98f90aba2ceb65", "packages/runtime/src/cloud-model-login-upkeep.ts": "f4f85be9eada03d56f730e495ec88f94ec0467dc025d76d77f94cfecf0d11694", "packages/runtime/src/cloud-run-log-protection.ts": "36c4c8466383678e22b5a2fec963a246b1224ed41dc3c92b039fec3173dfcf9a", "packages/runtime/src/cloud-secret-broker-http.ts": "6e6c72688bd3e45398c431f21e9506a86922428b5833be4ea4f497bf5f0a53df", "deploy/coding-worker/machine-command-authority.ts": "38dcbd475bcb411c763466ff727852097df9c3b25a39a89c8869678bfc1d20a7", "deploy/lxd-runner-guest/harness/package-lock.json": "a21bc332bb85402ef0bed2819030572438e28489f0fb28bda77d6e3bc86c6b03", "deploy/lxd-runner-guest/install-image-contract.sh": "c2967d6596ad44a4118eeca926db56000074c038cb31cf835622e6b3504d0f8b", "packages/cloud-client/src/company-state-shared.ts": "5730067744a5ea9c94eb0cd10bb24eb1f72ff701189e17c3806a6bfb9c9d731f", "packages/cloud-client/src/surface-folder-files.ts": "c846f9231a3d76b297d4b9a77d7484b5799f7db65b65bd7d9b23e8e717870c31", "packages/runner-orchestrator/src/code-git-http.ts": "de4ea6a19978775c2a19a414653538cefbba62088567473e4db05ce8b9383c57", "packages/runner-orchestrator/src/provider-http.ts": "a6cc557ea8e25805cfdfeac0e86e33ba4e1e704605eb9d7b99911edcbd1b4eb5", "packages/runner-orchestrator/src/trace-context.ts": "892f6878cbd345e4c6df0bea4f2f77ef0ae614971c7451164439a2e5f61ffa75", "packages/runtime/skills/analytics-studio/SKILL.md": "b0b991e2fff110eec3279903be72c3307b3b48aa1a732c43db2677032f987349", "packages/runtime/src/cloud-claude-home-command.ts": "237068df0c6e8c8b5a6a09e9bdb34f30a24843a2c08073913f50cdf9d7240249", "packages/runtime/src/cloud-claude-login-reader.ts": "3791e003edce6487ac54cb2afa4c668ff524c40baf1529e90bac9deeef1b882a", "packages/runtime/src/cloud-claude-picture-lane.ts": "625208b699e5d2e5cc991f7339dfff0b1dddfa27760b3755765f4edae4745028", "packages/runtime/src/cloud-claude-tool-session.ts": "e1f40756ea2987d572ffe1af0bf1599eb3136fcf65e8a5d25d53810e103da956", "packages/runtime/src/cloud-coding-command-http.ts": "29172ed0d42df7bf510ad44c7366028aee77d23df4fd562110584e77e52a9f9b", "packages/runtime/src/cloud-coding-picture-tool.ts": "16124b91622c85607c01f25891b043414fa0eb0d79792d39fe566544538ea3b2", "packages/runtime/src/cloud-folder-picture-tool.ts": "fc112477bf4fa38d83162774e9faf28b3341c74ebcd1c56ebcad526d8744928f", "packages/runtime/src/cloud-gemini-tool-session.ts": "a822d978190e41e311f6bd5f32fc26e15c97a8e0f87863d6034450bd2e50ba13", "packages/runtime/src/cloud-home-channel-client.ts": "f8af3a73b5a7f941685eff008a4c86549f96ce55ff78b1846b45260e61a2e1fa", "packages/runtime/src/cloud-model-login-sign-in.ts": "566c741bb5240a7fcd19b1dcea96a7f3b4b2306cdb323706af50fe436707dfcd", "packages/runtime/src/cloud-native-result-fence.ts": "5d06b8f045b668e37e42ad9de30bdf78ec95b460935ef2c01a7333744792c15a", "packages/runtime/src/cloud-runner-model-socket.ts": "efe87179c6ac79e1f57757f12efe81a650ada29e5c4e1577ac1de5e735ec2cf2", "packages/runtime/src/cloud-runner-service-main.ts": "b8c8a8d4cd2bb0bba08c684fa88fa4fcd044dba03b0381c59c42dbbf8cf2eeb6", "packages/runtime/src/cloud-runner-worker-state.ts": "4aa098c0c8a213f462d673a2174c1848217dec2132145c0e3eeb4be3041378cb", "packages/runtime/src/cloud-secret-broker-relay.ts": "028e4bff9fc7f00ae60c6f6188b817f37bace65ae85c8f58127e44834ad3d5e2", "packages/runtime/src/cloud-surface-layout-tool.ts": "c6fe240750bff39a3aa218c3bee85ede406f01db3ce8ec7b69f01a4db90cfbbb", "packages/runtime/src/cloud-thread-interactions.ts": "4ddfb5c93f0d0e7753186bc3c100a7791c831604c57972cce6c168e77ae640a5", "packages/runtime/src/digital-post-letter-files.ts": "1741bd24845852b95015acf6733e1d085839d7d8a1f9e1c3f2e58867534049ee", "packages/runtime/src/lxd-runner-bootstrap-main.ts": "94fb6c6d97ef2deae6284f88a3e33f46705a5dd0da426328364a98f9ad63fc6c", "deploy/coding-worker/qorpera-coding-watchdog.timer": "8af66d8d59c55f9b3e5f5f251010f66de1da844b4c2259e53e82859f2977d6ff", "deploy/coding-worker/qorpera_desktop_streams.slice": "df976df86a5ad2a79fd67e964eb2bbceb24562977972bc277c92cbcdbddae452", "deploy/lxd-runner-guest/runner-image-contract.json": "fb0bc315f357ba16220f729ca2810a2ae8ba9299bf9765daed02a52a9f3c8f38", "packages/cloud-client/src/company-path-presence.ts": "fbe10f6afb119038e8c8aa00f3838b07fceda2e47b8fab21784e5a7722f4fc1b", "packages/cloud-client/src/native-provider-login.ts": "d0763b4218f2930907722c3de74cf02ccfeda4f4b3f7482dfcce1db09e584cd8", "packages/runner-orchestrator/src/code-host-care.ts": "efe8d6b1b29f94695f04ec905595f3c6173a6f5d3e906ca3d1eab137ca0334eb", "packages/runner-orchestrator/src/code-host-jobs.ts": "23b44abc6482ae00809dedee18d1620486e74a05b9b67eb47b3b7eab7f3918b5", "packages/runner-orchestrator/src/code-host-seed.ts": "a94a5fa30ef8b2ffea341774203b82f973881d4963572a8b6858a22f2e1c0469", "packages/runner-orchestrator/src/coding-machine.ts": "0aa52cbbfb5098c75bbc6d93eba32cafd4832edd84e60f9cfaa87c8b12167bed", "packages/runner-orchestrator/src/coding-storage.ts": "58cb71b829ba67bfc2ce641ba8ad3821ab55efd4938cb6c0cb5adf17a8925369", "packages/runner-orchestrator/src/folder-control.ts": "611bcba0043701ac888251097f85535c528efb3201b691fd543096b7f237f994", "packages/runner-orchestrator/src/http-transport.ts": "42e1799012203362e77d32df944ab01063e0033dfc50ca2606ae76edec2b54dd", "packages/runner-orchestrator/src/node-websocket.ts": "ee87868d5b83d91c7661fef5abcf176ad8205544ee8a7b018139e26829176df1", "packages/runtime/kits/explainer/voice-captions.cjs": "1203f4cbbf00878240032a5a31f6b922a235a4cbea3f043c8946c002f598760a", "packages/runtime/src/cloud-chatgpt-plan-sign-in.ts": "e0362c3bc6fe19e98f6aa1aafe6d2f4c0460ffa7833b8e78b0a24e2fe5c0e2da", "packages/runtime/src/cloud-claude-home-snapshot.ts": "6b956560f98f6978f79282864a1bd2f6ea34c5620e88e2ebfcab505ef1c9c030", "packages/runtime/src/cloud-claude-login-renewal.ts": "83b2cda46d4e26e98d37607e54a321dc20dcbc4cc215887998cfbf914c3b2949", "packages/runtime/src/cloud-coding-command-guest.ts": "3397314ea3f0b3a472f524225091e4baea8567ac17eb61319d2bb4e547f63af8", "packages/runtime/src/cloud-coding-command-tools.ts": "eb901f4246447f9d5b3cded31a2cabbceeb5ed0740c607821eedab31233a9d53", "packages/runtime/src/cloud-coding-image-inspect.ts": "930b3d2629f03c68bb68e8a9e085a7f248b36412460e158cd8fe1afd5ebabee1", "packages/runtime/src/cloud-coding-session-guest.ts": "99611400a500a009fa952d87c8718cd73969a74ae76da244a95d31775478f096", "packages/runtime/src/cloud-coding-storage-guest.ts": "289ca199d1cc40f046053366b2dc36e9b0ea513b56334832cb06df770e219fd0", "packages/runtime/src/cloud-coding-watchdog-main.ts": "133a4bae02618eb44c7ae9b5f68214daf54b75b7c4a9192e8a88fa27782c2ebe", "packages/runtime/src/cloud-company-folder-bytes.ts": "9fd07a3f121ead083f67484b06bf5d36fa7840a2ec511eb0e59f8245bf448267", "packages/runtime/src/cloud-company-path-control.ts": "889040213b1148db928df783769f8c60e11255e09b912fca40b732ade5887a53", "packages/runtime/src/cloud-company-path-gateway.ts": "c80b3c118620a024576f5f85e5fd99eae55563c40e390194e1ed324d36956492", "packages/runtime/src/cloud-company-path-refusal.ts": "510c0e7838769ec9eeec8f11789eced42675ed5b3f1aae3135256ce3f858b5fe", "packages/runtime/src/cloud-connector-cloudflare.ts": "880b19a4ec069e7bddf042099553a164cadb2e103b1463f595ab49b4270029ae", "packages/runtime/src/cloud-folder-client-schema.ts": "d9d58d9deae86de8ef66562b360551ab87787d1204737c2bd8dbc686e1c47326", "packages/runtime/src/cloud-folder-writer-shared.ts": "f8f8c3f28a048c0fbc27befbea05f0959042b7b556945b72fb1a1f5ddaf9fe9e", "packages/runtime/src/cloud-machine-account-fill.ts": "c16aa46ffd779634637ff85709cdb1ffe5d051406aa07044d6424b7648bc472e", "packages/runtime/src/cloud-machine-coding-value.ts": "7b503cd3a06bdb94c01926be6827d8d35fd364f749a11efbde4b6c3c498c6d4c", "packages/runtime/src/cloud-machine-command-http.ts": "e97c15dfe750e99e4641827fb9f51c7ca839df4a3b0ceca0161e87efa3375d5f", "packages/runtime/src/cloud-native-host-dispatch.ts": "dc17e6f38da27027774f478991e9f8e3f9c3ae2b021b4475373f70ec881855d4", "packages/runtime/src/cloud-native-provider-host.ts": "27907eeb5dc3fcc167be862905cd0cab470e519e026fb89a42119bafdf3badbd", "packages/runtime/src/cloud-native-tool-boundary.ts": "faafa05d8c99fe90efd5aef4e0e3ec5e49a25122a4e5e2b27a35c8866bbfc370", "packages/runtime/src/cloud-runtime-constitution.ts": "52489b8fd6c6fdadc2ada411776701629ca6ea1917d6cae6520aec552c5c22c7", "packages/runtime/src/cloud-secret-broker-shared.ts": "0ee4c9845b46c0339e283ccee180f96c40dcbbcd9c72aee575d59e63dbfe5b8e", "packages/runtime/src/cloud-surface-coding-tools.ts": "1e7cd0ad48e72a30ccc070d61622c4be3012e9a708ce9f24436cc6c831de7c80", "packages/runtime/src/cloud-surface-inspect-tool.ts": "f48d13ea7f306e17557f5f2790c7844d8ac682fd03eaef131a2ab09545e7f2a1", "packages/runtime/src/cloud-surface-narrate-tool.ts": "c51aa9532aa29fac8d43226b0f0b9f70fbefb2c3dd72cf61a21bb9b9a8abf2be", "packages/runtime/src/cloud-surface-picture-tool.ts": "6e39c569b1259a73361d76aedc400788395a230e6453521d6f7859a399c0e978", "packages/runtime/src/cloud-surface-turn-context.ts": "686496a0a059f40f8fa47b9664992dcab70fde89a5452282e530f00187e6c0b6", "deploy/coding-worker/machine-account-fill-broker.ts": "5344ade194d5da755c56ba795893b95601819573b4625eb598d7b48bfb496607", "deploy/coding-worker/qorpera-coding-forward.service": "72835658895861af33592c9d35ffea53466788cf70fc03f837f36890a0942144", "packages/cloud-client/src/native-account-refresh.ts": "a84095c1907e2dc17c717f1d30fb5c48ae47b7c317a57721245620dd82be0bc5", "packages/cloud-client/src/surface-studio-patches.ts": "22590f370570f5bffb6bfaddf4df49514689a4c6988da306141bf02caaed13a0", "packages/runner-orchestrator/src/code-host-sites.ts": "c630714009721ed414763400fbf70e18085fe21f0d045bb146a02a8c64a12769", "packages/runner-orchestrator/src/code-host-views.ts": "117e0de6dcef50c35d1daf90471170b8f69cd27a320d6103430554a29ded9262", "packages/runner-orchestrator/src/code-import-run.ts": "53e3cf70bf752bd904e78e720f52280956e3d293ff09bd94da1ca1dce76fd45c", "packages/runner-orchestrator/src/coding-executor.ts": "409bf3a6ef0c4c53e56d58455e1daf3dfd4c472d4aeb70e16cd1729f71172cd8", "packages/runner-orchestrator/src/coding-git-seed.ts": "1289aff1514c43263b609dfe8e934d20e556454f320fb1a3248ce9fd7a4686cc", "packages/runner-orchestrator/src/company-machine.ts": "94d268824be439401b05fe499e3e77f9797fed7f691b2a758620e033f5f90b23", "packages/runner-orchestrator/src/lxd-proc-uptime.ts": "1a99aea9cfb148307ffdfa542f5a96d4f01828839b86bf242629ba7eaaa2457f", "packages/runner-orchestrator/src/provider-shared.ts": "145a6ea3238ac6fa86657a0b15f9d61de2154a93091548eb47576f558954a5d8", "packages/runtime/src/cloud-coding-preflight-land.ts": "e1cd11ae60f26c2723838f5bb1c5993ff986241fb912491ce00a6bd54ccf6345", "packages/runtime/src/cloud-coding-subagent-tools.ts": "86c6b3daa4f247619c6a81e80f43bab6ea62c0ae6a7c2449bb9421b3dba94d2b", "packages/runtime/src/cloud-company-account-tools.ts": "582c5d430639d27a59ee7883db0587ad77c048c3f967d3d2b13e7d94d3c6f6a4", "packages/runtime/src/cloud-company-account-vault.ts": "a235b6d320b23ffc629b768156d5c1efb4523ddece9873cbfc9d33c521aab234", "packages/runtime/src/cloud-company-folder-client.ts": "d933499a686d25793d79fe9df669d15041d7e6aab5d3ce6ec5098cf1f79fe26a", "packages/runtime/src/cloud-company-path-presence.ts": "37aef3e162815f044c6b2ca34c1d70adfde9068b29c638cf3546eaf4801ffed1", "packages/runtime/src/cloud-folder-client-indexes.ts": "6ecfd2038ded719e692549b9340a2d86a383ebff19137d25916dd95299ee56b5", "packages/runtime/src/cloud-machine-script-review.ts": "813f2917a9c4eafc5eab7e3f1baf817325ad1b8759f40b600b558ea5207716f2", "packages/runtime/src/cloud-native-capture-images.ts": "063fa3a75d4ac35298075795462abdbb0c3820e3ca3506749a278b8fb03cea21", "packages/runtime/src/cloud-native-coding-runtime.ts": "4deef60febbbc4d18dfd599e8e28af7e352214f527c66171b27c095644692009", "packages/runtime/src/cloud-native-company-runner.ts": "3679bde77697c5055f9e38b43ee4c3d70a9d423567f806985d357296a7bbcafc", "packages/runtime/src/cloud-native-tool-authority.ts": "2c0b18c1f80dcdb91522c577131cc5eb106fde31e9e117be527cfd29c35d65b0", "packages/runtime/src/cloud-runner-container-main.ts": "dbd53c4c604ed03162b603236a646b984cb1d338eb00467d46fdd3bcfd7cb36b", "packages/runtime/src/cloud-runtime-hire-overlays.ts": "d0ed738246eade0ef4005e3ef58b60ee6cf76067cb5cc616326f77d18896eb66", "packages/runtime/src/cloud-runtime-observability.ts": "d06f8a2a9dd55abc066576b40cb5bec0a1210665190a2b78f2e6628930c22e6c", "packages/runtime/src/cloud-studio-voice-recorder.ts": "61c9bd3b06294510f8ec413f07eb976309c3ad35df9302a85a0be7d72dffde92", "packages/runtime/src/cloud-surface-artifact-tool.ts": "b73fe5d42c96e014de61e367e4b74863bab601222193f5e8ded94d25f4e5e6a6", "deploy/coding-worker/command-guest-installation.json": "58f63d281790fa1e61897ebd892e0a69816d260722356b978391a42950220a45", "deploy/coding-worker/qorpera-coding-executor.service": "0dd2fe5c3cb33bd6c34e3e05da8bc8c4c3c2ebe5cf76c22a7c78079a71e9dd46", "deploy/coding-worker/qorpera-coding-watchdog.service": "b5974cdfa37f7d4373a79646792d9858da362aa3013bd34f3163f7207dd0b052", "deploy/coding-worker/qorpera-desktop-stream@.service": "cd68601059657f5446f96cc8f83cbbca871501c432f5db8cdbdeefe13e64be77", "packages/cloud-client/src/company-state-templates.ts": "7fcfdb669e8b4ab061f298cdaebcd029d198b158021a2cf245e0fa32b654dc63", "packages/cloud-client/src/node/cloud-object-store.ts": "bbabf1b744e2039a13aeaba7fb064cf30f54f293f5342f1304abd9860800f20f", "packages/runner-orchestrator/src/code-github-sync.ts": "4eaef1113092080ba1a49e0181e181218a1c78c1c74f1dd5cf2ab04b3331da8a", "packages/runner-orchestrator/src/code-host-import.ts": "66ace840571a068ee2e74aa32a079496f7c1aec024b9466e8391b24f1a4d13e0", "packages/runner-orchestrator/src/coding-snapshots.ts": "d8b563867ca7526bff1dc3d03a35ee49b2693f7ea9629915a76a8b910e46107c", "packages/runner-orchestrator/src/coding-workspace.ts": "a52d7d4b2ca9dcf700ed5fef516ddeaa7218d6bb4cdbb86f27420fc6d1d79880", "packages/runner-orchestrator/src/provider-service.ts": "be4fc57ae806ad652ea032df99929741eea993e8f5b6747f574eb722edf8ce60", "packages/runner-orchestrator/src/site-blob-upload.ts": "c36b96db57b7533f08d009e9cc7197dc300eba1512c8ac375eb286a531268e97", "packages/runtime/src/cloud-claude-picture-command.ts": "1a4bc6ca64b76952e1ce4c17561604a5231e418af911376f46534a19aee6d626", "packages/runtime/src/cloud-connector-digital-post.ts": "f0eb17978dd23950a4191118cabecbbae024543f956194e7a7b2aa3a0167e03b", "packages/runtime/src/cloud-event-hook-capture-box.ts": "53df14ac167c9ab51923e4d04e9c40e5b44c06474eed07b3ceae438a285b57cd", "packages/runtime/src/cloud-folder-client-code-ops.ts": "d7bb8e874a9a880d865d4cf5d4ddcb823ddb430df67d6311fd66c271d3651042", "packages/runtime/src/cloud-folder-interface-tools.ts": "6eeddad78cd523df329d4bf352354be219fe563dace58ab8dd0fffe675799fb4", "packages/runtime/src/cloud-native-company-context.ts": "6b74380dc7ab356b46181675486695aa4b92fb1aa5c93843c5f73ab82520176e", "packages/runtime/src/cloud-native-company-runtime.ts": "5e3d736b819fcf351570ad2bdfd3ddd61d6e05e0f332c8d92c9606cef5dc9504", "packages/runtime/src/cloud-native-isolation-child.ts": "d7968c44a6da301d0e90a5005af16844f6ec59a2535191617655651f16dc3faa", "packages/runtime/src/cloud-native-tool-operations.ts": "6f60e856d3d2556bf1d9aca34292dec58c619cf2bc0152778179fa79e60499bd", "packages/runtime/src/cloud-native-tools-on-demand.ts": "614980293d2910fca425c03938ba60a4c59a8956b5324e844d697778dfdea695", "packages/runtime/src/cloud-surface-session-runner.ts": "27d85a1033ce0501f27112bdb8a8c1a11a4c7127d2214599e304de7fc8670226", "packages/runtime/src/cloud-vault-database-failure.ts": "58abc3e1d497ecd7938e2613fd0dc1e5468214aa3f65b74262730c2c52f5b52a", "packages/runner-orchestrator/src/app-auto-redeploy.ts": "5663d475bccb9172add50850091d85e683a37e10881966c2274a8a7944d119da", "packages/runner-orchestrator/src/code-bundle-store.ts": "875a5989c982207381eea237c455af65b964b02587e06eeb4dc9056082173fcb", "packages/runner-orchestrator/src/code-folder-names.ts": "13d6831beffc44abedec08c3d0ffd37c91afe3626d309d9bc0852bf26b502a16", "packages/runner-orchestrator/src/code-host-restore.ts": "7d2d1dee7109a2a60cdb3e42404d6e448f25f828c61e761938171149bf01fb77", "packages/runner-orchestrator/src/code-import-fetch.ts": "953e1aa95d51b2daffa1e4ab635efbf86beafdaf3b477e6e3a9c602bfa6d259c", "packages/runner-orchestrator/src/code-site-uploads.ts": "8fb9cef3fc2e7497f62b364c4d1a0253f173f463cc8d857dbf25873493ffbadf", "packages/runner-orchestrator/src/coding-host-lease.ts": "0f4c8346ea35cb34d13a33de15b0727867b0b23c66e1c027b1441e8a554469d6", "packages/runner-orchestrator/src/coding-host-utils.ts": "66755e3d6d037a59723c452080dc98efb05c76dd9182e9332a5183574ce14186", "packages/runner-orchestrator/src/lxd-guest-network.ts": "21bacff10ad32d0af12dd2535a364aba49449e17b9c5e3a436c6b5437e3023c8", "packages/runner-orchestrator/src/orchestrator-wake.ts": "7e1a0353e7fb73037be677a0c433993c74b73735b5362bc15022d996bd44e06b", "packages/runner-orchestrator/src/runtime-node-host.ts": "8a2f7148b5567fad98738148d02d1e8b86ed24b3c11894187dea59ad56475f06", "packages/runtime/kits/object/vendor/three.LICENSE.txt": "8b378ebe60e2fe500158cb0ac71cb5e8b7d92953c2abcc63a0eb90499653b5bc", "packages/runtime/src/cloud-claude-conversation-box.ts": "abb858b84f27f6e37262b03e86ca26c157626311359069baa3df41787db2b348", "packages/runtime/src/cloud-folder-interface-writes.ts": "621c9e795969adee8a63a57de287a2da423018eeafdd69522876f45971a2f890", "packages/runtime/src/cloud-folder-routine-decision.ts": "8bbef6eafd32c437c0f92f1129272cd68535f430422336309daacc7591fbf574", "packages/runtime/src/cloud-identity-recovery-guest.ts": "fefaad029108c3d80d1b57c1e5626ebbe68c22209c3a0dfce73777c2182ea335", "packages/runtime/src/cloud-identity-recovery-store.ts": "5503ef03f137387e27fd25ca781c959ec75cae4a8b5826314d25be49224493a1", "packages/runtime/src/cloud-model-login-vault-usage.ts": "fc7aa344edfa84d2b1b89d6e809f51ae7a947e3bb0a6e6706ebe93278a2f1f69", "packages/runtime/src/cloud-native-provider-service.ts": "c581e76f98738ca8c2c944dbe29bbb32aad032e9b87cff7c17520f6bd5c4af09", "packages/runtime/src/cloud-native-run-tool-session.ts": "298f72d34c9ff049e85de123f05dd15bbe7afef9940bccdcd6950226b6bf84bd", "packages/runtime/src/cloud-runner-assignment-inbox.ts": "dbc5067d8b7943608a4150eaf8682f3dc2e30eeb86fb2018936e775c7d3f59c3", "packages/runtime/src/cloud-surface-completion-wake.ts": "8b9c32b842937a40ac7da58a58bd0b2490a43bd4ed7720e2af718267eb79db50", "packages/runtime/src/cloud-surface-escalation-wake.ts": "f5c82dfb9ca5186b641ba38ef5f2b41a38217a5256602b8d6517a7633648a5f0", "packages/runtime/src/cloud-surface-preview-overlay.ts": "e9a4af290b76e6c9317b00c27e6a2d03e129e681c964e933a084ddb37926846e", "deploy/first-node/native-codex/linux-x64-artifact.json": "25add5588ffcad715b37b93da60d825f0cb0804d05642f992b6078cb1ae5872f", "deploy/lxd-runner-guest/qorpera-company-runner.service": "fad32c3dea9d211b9822535b93cd93f88e3028992f73006f7efd633d21da1fb8", "packages/cloud-client/src/company-state-frontmatter.ts": "f37fafbb3c756e37681c51c371946d98cfd884470cb290cbb62126606bac6906", "packages/cloud-client/src/realtime-channel-teardown.ts": "98c378837456bb17b8109635cf5160fddb61dbeebd537052cff49880f393a3de", "packages/runner-orchestrator/src/code-host-requests.ts": "2726e849d108b0852c942e07fd7272b73a51fb45a6d0b8590d216feb4a621da5", "packages/runner-orchestrator/src/code-host-surfaces.ts": "4bf3700c37634ad14e0a7332594d62c82375d64f39f5bb8ef2e342379b568dd7", "packages/runner-orchestrator/src/coding-git-sandbox.ts": "0d2dfcbe3cd8723a3c56f954bc9dbe233328e1f20964013c86c7fd23ca594d26", "packages/runner-orchestrator/src/coding-secret-mask.ts": "7a5d1fcf1051af214f9c6001941fa038998b65e0e3946cd30fecb13253cd910a", "packages/runner-orchestrator/src/lxd-company-office.ts": "f19f7ed73cde712849939ed30a882af9651267a092be501313ef4bf761b9aa07", "packages/runner-orchestrator/src/node-observability.ts": "9001fb9cb8895967b23578c2bf6acee07fa229b5dd7483739fae383370124881", "packages/runner-orchestrator/src/routine-check-gate.ts": "e3c9bbde76cb18d491c9bd1b90930e69b328420c2765504a0d801f45647f8ec1", "packages/runtime/src/cloud-claude-home-shell-client.ts": "fedad7d7e0051224e5b4ccb0a9c8fa0c864847aa7d02a713590e2783b4956d56", "packages/runtime/src/cloud-coding-guest-observation.ts": "df9ccb59c47efd826541a16d969c30c35139c8456806ce4194b46582b09a1f64", "packages/runtime/src/cloud-coding-page-check-script.ts": "50f3526cca44991317725ca1663102f8861c1fa9f4f203f7bb2921be076a735a", "packages/runtime/src/cloud-coding-subworktree-tools.ts": "a0c0436f2f2c092659f0ffaedffc96714568d141175454380695a02ce3c65c8d", "packages/runtime/src/cloud-coding-value-capture-box.ts": "c04d7977f65fd03a1bbd480af93e842a3242138e9137a9874c78e73171272117", "packages/runtime/src/cloud-company-account-fill-box.ts": "bc5f66a3c3dc7d426cf78570bed09a64f582b285fba866be0c73bbca7fbcaebf", "packages/runtime/src/cloud-connector-enable-banking.ts": "efae1b2e381bfba46542b47669c4d31b7cc6b3d40dc593fcf307ff1f948283db", "packages/runtime/src/cloud-folder-client-hooks-data.ts": "91f5f752b30d66b3e9be7f17eada11bbc0b74a05f0680e8c765396bb1ea42a11", "packages/runtime/src/cloud-identity-recovery-config.ts": "9062b21e8d90bec1edb658595f43384f641fe67bb08167d0fb88bc3e82c442de", "packages/runtime/src/cloud-identity-recovery-crypto.ts": "736b33275300369f3bbf5386e3ba971ec5db9ffed13154762dd7a2c9ef73b185", "deploy/coding-worker/qorpera-coding-host-watchdog.timer": "53ee0a3bea99a2ca0a41274aa8c0f2fbbad33abea56b1ce12f87ef40139e02d5", "deploy/first-node/native-claude/linux-x64-artifact.json": "2cb52f1214410f45affcfd75834dc542c9b1a3ba5b11304c0da12a8b2b6fa992", "packages/cloud-client/src/node/cloud-runner-protocol.ts": "2f463b84facceb34269727c811a41e829f763848372101180582255dd311fa72", "packages/runner-orchestrator/src/code-change-records.ts": "2963ecb49f9853efc83a373fb85dfdd8b1c06ae81ea7a46af292d329cc7e1042", "packages/runner-orchestrator/src/coding-error-detail.ts": "009660f176130066c66653be5c705c9e4d8d3a45434158d665f82606485be30e", "packages/runner-orchestrator/src/coding-folder-views.ts": "4f838b3b0fa5a648488b695e31cfdf45e36e764b6af3f5cc03cee6245e4c4c40", "packages/runner-orchestrator/src/coding-git-transfer.ts": "2fe13936b7271a0b0752b5c868d329f390d26d387e65860322cf1c324f0779c0", "packages/runner-orchestrator/src/coding-guest-client.ts": "29454ae7f0f4d7c8bf76874fd6493b1cf2a4891bec9685744fe94956dec92f47", "packages/runner-orchestrator/src/coding-standby-pool.ts": "7232cd762d97acc2abf69ef6b553020f379e54ad5051dc86dff023992bcb0ac8", "packages/runner-orchestrator/src/lxd-company-runtime.ts": "5f2a65ac73c745ac93d79ec5693d3428f590a916857bcc0b6c44fb4e6e070e6d", "packages/runner-orchestrator/src/machine-exec-server.ts": "222e3f6e7e37c0643bf1a4a9c645e526453b25b16ed92335e5c267ffa448bc91", "packages/runner-orchestrator/src/machine-home-folder.ts": "5b24ed368599951e4a382fa8d2b3e83d075f364daabaa696de67102c7dcc7126", "packages/runner-orchestrator/src/surface-worker-loop.ts": "51e84a9f51b5be7674411c1f72be03a07ce2e646dc8d918c254cca9cb7dccc1f", "packages/runtime/src/cloud-coding-storage-guest-main.ts": "4d90bf4dff64c9cd16cb02df7a07f2d1064be98b3d73ecced1e27ee3ae1a0696", "packages/runtime/src/cloud-company-path-rpc-manifest.ts": "420fba1e98798c9b3d0519653662527b714b5b5eed647b2c746fdc0e78cca1b3", "packages/runtime/src/cloud-model-login-vault-sign-in.ts": "851dfad04bb7a9ec6aa0a097ab0ce64d28162c145a08b85111e6b0df31bf8f3f", "packages/runtime/src/lxd-native-login-bootstrap-main.ts": "2c818882521dc18e0bfa3a9618d92d7b90a09d25fed8053557ff8dca311a52e8", "deploy/lxd-runner-guest/qorpera-ephemeral-runner.service": "4ca462ab1c83b62e316e02e79f6cff97c2831b5a50749f884042813742a9d934", "packages/runner-orchestrator/src/coding-channel-proxy.ts": "1cbb3d55cc21f2c01ec9946197447909415ffb843933eadd62f8de0210dd8c07", "packages/runner-orchestrator/src/coding-checks-runner.ts": "9ef1f2bc6d9f1b25e1893e0056e82839b55c9437c777b7af99850eb0287b0ebc", "packages/runner-orchestrator/src/coding-executor-host.ts": "5f7a892c761bcebb8c0796eae5583cf948591a138026beccc30ca658169bda52", "packages/runner-orchestrator/src/company-machine-disk.ts": "5d175ce967478786da76a07f8944b11b6b05704f8367639c1fa133c8d442198c", "packages/runner-orchestrator/src/company-machine-host.ts": "2a4f5306e589e5cb14a666eec6172714b05b031067eb0547b3f0365619c16e08", "packages/runner-orchestrator/src/machine-guest-daemon.ts": "adfbb2e6f779d55698ce30ab58bc232cd689be2269fc65c0c90fd37582f10f8b", "packages/runner-orchestrator/src/native-webapp-deploy.ts": "f24752ce53fb9984847f0f0b3d7abb77aed70d558240ab4c10c0b4a4065ddec6", "packages/runtime/src/cloud-coding-guest-configuration.ts": "0c6c57b4f6f5dc89c91bd132fda62cd3cb1e0dcfa764f203e121f15d90542604", "packages/runtime/src/cloud-connector-token-revocation.ts": "6830ea468d18eec015af6bcdf259818956b1b867eb5ec5206a255ec1c34b60c3", "packages/runtime/src/cloud-member-machine-screen-http.ts": "113b144f3330d025b136ec6a0b71d4ff0829d1592202c211e1e692830053dfc0", "packages/runtime/src/cloud-member-machine-stream-http.ts": "553c8399e3b9341a6e8e5c94ae628b767b583f3b11eac8b9493e2282d3b4a6fe", "packages/runtime/src/cloud-native-context-composition.ts": "63f3364c1abd5bf097ec3699a2874970d9377ec0135a806036d21d05c58cfc1e", "packages/runtime/src/cloud-native-identity-credential.ts": "bc8584ee52b5593a7f6486ddb7f87d525e5fc29a00e581f7403925c15071b39b", "packages/runtime/src/cloud-secret-broker-service-main.ts": "57805d1e72ea51efedb36a460cbeb37f5038c69279d0dd8fe2013707d509654c", "deploy/coding-worker/qorpera-coding-host-watchdog.service": "172a269a7e99d1f54368b83602e1929f334e64cd76c17b618a78e922ad296dde", "packages/runner-orchestrator/src/coding-folder-control.ts": "9e6162059c990611b0ff5f6ecf64951a7909d687ed545d349bcab4ddc2b47c74", "packages/runner-orchestrator/src/coding-folder-secrets.ts": "e23b08e4bb6f284af0058493a24f7e01435cce464cfe5ef51ef88308da23428e", "packages/runner-orchestrator/src/coding-site-collector.ts": "9c3b9b7b173625cfafb0473ec9e48162e6929e66d5232036d5791b513e2cd284", "packages/runner-orchestrator/src/orchestrator-schedule.ts": "5d199c8ef650c6b07fa77aac5ee1e1e3a1da9be221d2b0b7a6962966e1a56c9c", "packages/runtime/src/cloud-company-computer-site-stops.ts": "89a73ac8d05d6a548ef6606baf749fc4d93b300f5fc62c7af4cf792f8c5f3ed7", "packages/contracts/src/company-computer-native-endpoint.ts": "f8b4243762c9aafe10b7daa2e5ede846ff983f1d039795f88831dae2e575bd24", "packages/runner-orchestrator/src/code-host-repositories.ts": "7984daa99d4ebac80f57ba170ea9175bcd88d6bafe117bc9d7dd01d102d7df4e", "packages/runner-orchestrator/src/coding-command-secrets.ts": "76218fa596265d5c74661eb85fdb70eb413e437617b312f17021f61b3a6fff66", "packages/runner-orchestrator/src/coding-lease-transport.ts": "c3df468cf753cfa81e59b7503da58182f2519c83a8f79394c3e6f9612c4f6e15", "packages/runner-orchestrator/src/coding-setup-lifecycle.ts": "6eba90046a98d82321be2f9254b5c0408b93972ed0efc889e5a09d91167dde69", "packages/runner-orchestrator/src/company-machine-figure.ts": "3546f663e3ea99bc0dc15f3a9778835b60c5b4a24c24bc93b276d09f96de45e2", "packages/runner-orchestrator/src/company-machine-stream.ts": "a1fba72048652aa19bc76c3d43fc5183626085a14cdea3ae3eab4196e4f480f0", "packages/runner-orchestrator/src/lxd-native-node-policy.ts": "05338e9dc4f206ef7564f16d2a72c15b117c08c6e47784fc44bfd81bfe1bba42", "packages/runner-orchestrator/src/runtime-node-admission.ts": "d6fec3c544cb5f34f337fce1e883e43f4574060f763518f975d0ce6920267f5f", "packages/runner-orchestrator/src/runtime-node-inventory.ts": "c415c7c469624ab0f7ea340f0d8fd7dcae332f16108ce83fc2b934ee596d5eee", "packages/runner-orchestrator/src/surface-preview-runner.ts": "d11656f570bc9613736d20878ecf4535e01d654bb15edcf5d0ea45b715995316", "packages/runtime/src/cloud-coding-configuration-install.ts": "bb2ca55db2b0c198b4df9a5535899bf686688ec379e4dc9457ee41df7dbbc26d", "packages/runtime/src/cloud-company-computer-screenshots.ts": "8096f5c1ed0ab21f2abe9282f226106878379070b4770729646b5d6bba2b8798", "packages/runtime/src/cloud-native-provider-service-main.ts": "0d0b50b23997e97587383cd96e736d5ded7f4dbc1679af4ab2b1c6e5f55977ce", "deploy/lxd-runner-guest/qorpera-native-company-host.service": "79116c3b818d3732cb40b43209266455313ca3c6ff9c8496a6e6970dc7d8337a", "packages/runner-orchestrator/src/company-machine-secrets.ts": "2b964207c525ac16aa923e0acd84d945ee63520e062d20d77303d7404e785a54", "packages/runner-orchestrator/src/execution-host-identity.ts": "b7808d2341b24b05330bf5a6b6789a9cfb02fa9fa26a0eec7e7e2064280583e6", "packages/runtime/src/cloud-company-computer-account-fill.ts": "d60080d3363eb9d725aab978c018f6baebc882d4af72053acd24f76194505765", "deploy/first-node/native-codex/0001-cloud-result-fence.patch": "be380a47cb6f7c0396cf8dbe531f36bb169ae0e03ac18aff0089a98d05dcaaa9", "deploy/lxd-runner-guest/qorpera-lxd-runner-bootstrap.service": "9ea14ba35dec5dc8b315890ac3e5e0a5b5e87633bcb92ebe74444ec8b431f603", "deploy/lxd-runner-guest/qorpera-native-provider-host.service": "5375306dd32e54e18efcdad1c9373a255e314c65fdbbe0c759c198de20093ff0", "packages/runner-orchestrator/src/coding-command-transport.ts": "eb6d5a80ec9bdeeeca5b32483279f35f34d13c5eec80b82c1d49ade94514885a", "packages/runner-orchestrator/src/lxd-office-journal-files.ts": "6ba53f4da9a70ec61ef392f6eb75b7c09e3f29065d0c180f457364a52e7129ce", "packages/runner-orchestrator/src/lxd-office-physical-host.ts": "80124d925c4d9a6e8024f392d19af16311cd7c11632000fb80cb145718449ef6", "packages/runner-orchestrator/src/surface-code-host-worker.ts": "4f21581d8964ad8476c3f51b589daf7acbc7e2822db72261ca03f61ff3578900", "packages/runner-orchestrator/src/surface-execution-bridge.ts": "8c57b8790f2f9c597e9d3899bd605a64e465e398ab79ef66f57f8ffa537dcd9d", "packages/runtime/src/cloud-identity-recovery-restore-main.ts": "4045d36563419775bf32d3f6fa3a7a1af7eecfc82d0977bc6eaa93f178f224ff", "packages/runner-orchestrator/src/company-machine-time-zone.ts": "960c58864932889034308e129e2385d7ad70f0910c503cadc77908f7ab3e6c89", "packages/runner-orchestrator/src/lxd-office-host-namespace.ts": "4b4b20cf4ee452bc2d710be88786c3e828a008deecb447358c2a38e51b308d6d", "packages/runner-orchestrator/src/orchestrator-surface-wire.ts": "dceb7a4ed7c3ae47c8fec1f185848da413b9ed59cc4a339950d1c2d495e42228", "packages/runner-orchestrator/src/surface-change-dispatcher.ts": "a252c05b4276cbfcf8e55039424b5ae1df0a80e4d7cc677853c8695f2b887c06", "packages/runner-orchestrator/src/surface-preview-workspace.ts": "5a7d01d7c50fb32fa1ff783706af636c7d8ba9036a3dbbd10f02ccb3ae9fedc8", "packages/runtime/src/cloud-company-computer-private-fields.ts": "5cbf9e1e903b3b75eb7d090c708000e03470365b8c49d72364630e653d30583f", "packages/cloud-client/src/cloud-native-subscription-control.ts": "fad395c198209a598ce55f2bf43b226addfc57700422035221a0aa71386d6c9a", "packages/runner-orchestrator/src/coding-folder-repositories.ts": "3001b007357fd2b98bf1dd70d7fc94dac5b5452300758dd8ed02272e90adc5de", "packages/runner-orchestrator/src/coding-thread-repositories.ts": "d49dd7d6ea4d9e4ab5771a1ba4607183fec0f13ff61843a217ce7cd82f971cd4", "packages/runner-orchestrator/src/lxd-office-physical-policy.ts": "921fdfbb1f6eb1a574e49e15e34ca0bd75281de6fa8627492e6a8223871226ec", "packages/runner-orchestrator/src/orchestrator-control-plane.ts": "7bae63fd3317c5b7fc3fc5b39e905658b7dc67e19fb232fba20aaa98fd2a7e5d", "packages/runner-orchestrator/src/lxd-office-image-provenance.ts": "a0a72ee6888e60bef27a5510175d654acdc050fcdbda08bc2a0655e3e9939f99", "packages/runner-orchestrator/src/company-machine-standby-pool.ts": "1f14c4080ae3ebafcb235658ce3f05603e52b14b71bbd39d23ac01130774412d", "packages/runner-orchestrator/src/surface-preview-build-upload.ts": "777646492508730b081036ee7721583ab0fbd482a6a445dd2c320e5009dd6e15", "deploy/lxd-runner-guest/qorpera-lxd-native-login-bootstrap.service": "653ef229d8254824cbfa1ff2e91046396818d43e91edc33d221d9e97fecaa66d", "deploy/lxd-runner-guest/qorpera-native-login-provider-host.service": "4b943dfd0501dbb01c576dd3d3d29cc2e6c9e4b94ccfaa4e3847ea2045b75db9", "packages/runner-orchestrator/src/company-machine-app-supervisor.ts": "14082e43d6805398d93c4bf5d34938f2cffd4ec39e2478a99714f7c572e73191", "packages/runner-orchestrator/src/company-machine-stream-process.ts": "21119412e47fa12da6620ad203703503c4b2e40ecbaea2f674d6944f146f0f21", "packages/runner-orchestrator/src/coding-folder-command-transport.ts": "6087a94fad3d3eb68c9402b93477a14b3d80b8ced22a8adb0a7a823f77d811a8", "packages/runner-orchestrator/src/orchestrator-folder-reconcilers.ts": "0454a144d720b6e6c9dd25050e88808db335badcc15c33dde0dd7aa0a2406a79", "packages/runner-orchestrator/src/company-machine-placement-registry.ts": "8c65fb78090cb80fc0efb9a94f55c1b6e00da2ac98c6966f149b50df7f284087"}, "nativeBinarySha256": "1ecbc9377a0421604f2bb354ec92cda8d028527fd3997e26204c8fe1f1036e42"}'::jsonb,'b3a65c39a5a2158fb17403bed2cc0b05da9db345eb713c8695f57be1fd4683a9');
update public.qorpera_active_runtime_bundle set runtime_bundle_id = bundle.id,
	runtime_bundle_sha256 = bundle.sha256,activated_at = statement_timestamp()
from public.qorpera_runtime_bundles bundle
where singleton and bundle.bundle_key = 'qorpera.cloud-runtime' and bundle.version = 316;
end $$;
