set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_take_back_change(uuid)') is null or to_regprocedure('public.qorpera_thread_why_code(text)') is null then
		raise exception '20261001525500 needs 20261001525000 and 20261001524200'; end if;
end $$;

create or replace function public.qorpera_thread_why_code(p_why text)
returns text language sql immutable set search_path = '' as $$
	select case when p_why is null then null
		when p_why = 'Threads are switched off in this company.' then 'switched_off'
		when p_why = 'The company is paused.' then 'company_paused'
		when p_why = 'The company has no computer hours left.' then 'no_hours'
		when p_why like '%Claude plan does not pay for the company''s own work now, so this thread only answers.' then 'not_payer'
		when p_why like 'The Claude plan that pays is used up%' then 'used_up'
		when p_why = 'The Claude plan that pays needs somebody to sign in again.' then 'sign_in'
		when p_why = 'No Claude plan can pay for this company''s own work right now.' then 'no_plan'
		when p_why = 'The company has used its share of the Claude plan for now.' then 'share_used'
		when p_why = 'Nobody knows yet how much of the Claude plan is left.' then 'room_unknown'
		when p_why = 'No machine has taken its turn yet.' then 'no_machine'
		when p_why like 'Could not start since %' then 'could_not_start'
		when p_why like 'Qorpera was restarted in the middle of its last %' then 'restarted'
		when p_why = 'The nightly copy of the company''s files comes first.' then 'nightly_copy'
		when p_why like 'Three rounds moved nothing.%' then 'back_empty'
		when p_why like 'Three rounds only found out what is not so, and nobody took any of it up.%' then 'back_unheard'
		when p_why like 'Five rounds in a row broke off.%' then 'back_broke'
		when p_why like 'It calls its goal reached.%' then 'back_reached'
		when p_why like 'It calls its goal wrong.%' then 'back_wrong'
		when p_why like 'It calls its goal stuck.%' then 'back_stuck'
		else 'other' end
$$;

create function public.qorpera_thread_why_own(p_why text)
returns text language sql immutable set search_path = '' as $$
	select case when public.qorpera_thread_why_code(p_why) like 'back\_%' then nullif(btrim(regexp_replace(p_why, '^[^.]*\.\s*', '')), '') end
$$;

create function public.qorpera_hand_in_answered(p_change_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
	select case when change.status in ('merging', 'merged', 'reverted') and public.qorpera_change_has_a_yes(change)
			then jsonb_build_object('yes', true, 'byUserId', change.approved_by_user_id, 'at', public.qorpera_thread_time(coalesce(change.resolved_at, change.created_at)))
		when change.status = 'discarded' then jsonb_build_object('yes', false, 'byUserId', null, 'at', public.qorpera_thread_time(coalesce(change.resolved_at, change.created_at))) end
	from public.qorpera_surface_changes as change where change.id = p_change_id
$$;

create function public.qorpera_letters_wait(p_profile_id uuid, p_user_id uuid)
returns integer language sql stable security definer set search_path = '' as $$
	select count(*)::integer from public.qorpera_action_reviews as review
	where review.profile_id = p_profile_id and review.tool_name = 'send_mail' and review.decision = 'ask' and review.answer is null and review.consumed_at is null
		and (review.approver_scope = 'member' and review.approver_user_id = p_user_id or review.approver_scope = 'owners_admins' and exists (
			select 1 from public.qorpera_profile_members as member where member.profile_id = p_profile_id and member.user_id = p_user_id and member.role in ('owner', 'admin')))
$$;

do $do$
declare v_i integer; v_definition text; v_count integer; v_patches constant text[][] := array[
	array['public.qorpera_thread_summary(public.qorpera_threads,uuid)', $patch$'whyCode', public.qorpera_thread_why_code(standing.why),$patch$,
		$patch$'whyCode', public.qorpera_thread_why_code(standing.why), 'whyOwn', public.qorpera_thread_why_own(standing.why),$patch$],
	array['public.qorpera_read_thread(uuid,bigint,integer)', $patch$'takeBack', public.qorpera_take_back_told(hand_in.change_id),$patch$,
		$patch$'takeBack', public.qorpera_take_back_told(hand_in.change_id), 'answered', public.qorpera_hand_in_answered(hand_in.change_id),$patch$],
	array['public.qorpera_company_day(uuid,uuid,timestamptz,timestamptz)', $patch$		'mailsSent', (select count(*)::integer$patch$, $patch$		'mailsWait', public.qorpera_letters_wait(p_profile_id, p_user_id),
		'mailsSent', (select count(*)::integer$patch$],
	array['public.qorpera_read_letters(uuid,uuid,integer)', $patch$in (select run.run_id from run) else review.created_at > v_since end$patch$, $patch$in (select run.run_id from run) else true end$patch$],
	array['public.qorpera_company_day(uuid,uuid,timestamptz,timestamptz)', $patch$public.qorpera_change_undone(change) as undone$patch$,
		$patch$public.qorpera_change_undone(change) as undone, change.resolved_at as yes_at$patch$],
	array['public.qorpera_company_day(uuid,uuid,timestamptz,timestamptz)', $patch$			'withoutYes', count(*) filter (where not out.said_yes)) as told$patch$,
		$patch$			'withoutYes', count(*) filter (where not out.said_yes), 'yours', count(*) filter (where out.said_yes and out.approved_by_user_id = p_user_id),
			'yoursAt', max(out.yes_at) filter (where out.said_yes and out.approved_by_user_id = p_user_id)) as told$patch$]];
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		v_definition := pg_catalog.pg_get_functiondef(v_patches[v_i][1]::regprocedure);
		v_count := (length(v_definition) - length(replace(v_definition, v_patches[v_i][2], ''))) / length(v_patches[v_i][2]);
		if v_count <> 1 then raise exception '20261001525500: % has changed (% places)', v_patches[v_i][1], v_count; end if;
		execute replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
	end loop;
end $do$;

revoke all on function public.qorpera_thread_why_code(text), public.qorpera_thread_why_own(text), public.qorpera_hand_in_answered(uuid), public.qorpera_letters_wait(uuid, uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;
