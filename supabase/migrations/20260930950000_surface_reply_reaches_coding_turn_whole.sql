-- WHY: a member's follow-up to a coding track was cut to its first 2,000 bytes before it became the turn's input, with
-- no sign of the cut. The turn's record keeps a marked start; the whole message goes with the session's turn read.
set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_surface_enqueue_session_run(uuid,uuid)') is null
		or to_regprocedure('public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)') is null
		or to_regprocedure('public.qorpera_reply_surface_session(uuid,text,boolean,uuid)') is null
		or to_regprocedure('public.qorpera_surface_utf8_left(text,integer)') is null
		or to_regclass('public.qorpera_coding_session_turns') is null then
		raise exception '20260930950000 requires the surface coding session migrations first';
	end if;
	if to_regprocedure('public.qorpera_surface_turn_input_head(text)') is not null then
		raise exception '20260930950000_surface_reply_reaches_coding_turn_whole is already applied';
	end if;
end $$;

create function public.qorpera_surface_turn_input_head(p_text text)
returns text language sql immutable set search_path = '' as $$
	select case when octet_length(p_text) <= 2000 then p_text
		else public.qorpera_surface_utf8_left(p_text, 1900)
			|| E'\n[Cut here: this is the start of a message of ' || char_length(p_text) || ' characters.]' end
$$;

create function public.qorpera_surface_turn_whole_input(p_session public.qorpera_surface_sessions)
returns jsonb language sql stable security definer set search_path = '' as $$
	select jsonb_build_object('recorded', turn.input_text, 'whole', said.body)
	from public.qorpera_runtime_workers worker
	join public.qorpera_coding_session_turns turn on turn.worker_id = worker.id and turn.sequence = worker.sequence
	cross join lateral (
		select btrim(m.body) as body
		from public.qorpera_surface_session_messages m
		where m.session_id = p_session.id and m.author_kind in ('member', 'agent')
		order by m.created_at desc, m.id desc
		limit 1
	) said
	where worker.id = p_session.worker_id
		and turn.input_from in ('member', 'agent')
		and octet_length(said.body) > 2000
		and turn.input_text = public.qorpera_surface_turn_input_head(said.body)
$$;

revoke all on function public.qorpera_surface_turn_input_head(text),
	public.qorpera_surface_turn_whole_input(public.qorpera_surface_sessions)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

create function pg_temp.srct_patch(p_target regprocedure, p_pairs text[])
returns void language plpgsql as $$
declare
	v_def text := pg_get_functiondef(p_target);
	v_found integer;
begin
	for i in 1..cardinality(p_pairs) / 2 loop
		v_found := (length(v_def) - length(replace(v_def, p_pairs[2 * i - 1], ''))) / length(p_pairs[2 * i - 1]);
		if v_found <> 1 then
			raise exception '20260930950000 anchor found % time(s) in %, expected 1: %',
				v_found, p_target::text, left(p_pairs[2 * i - 1], 120);
		end if;
		v_def := replace(v_def, p_pairs[2 * i - 1], p_pairs[2 * i]);
	end loop;
	execute v_def;
end $$;

select pg_temp.srct_patch('public.qorpera_surface_enqueue_session_run(uuid,uuid)'::regprocedure, array[
$old$			if v_followup is not null then
				v_followup := public.qorpera_surface_utf8_left(v_followup, 2000);
			end if;$old$,
$new$			if v_followup is not null then
				v_followup := public.qorpera_surface_turn_input_head(v_followup);
			end if;$new$,
$old$			v_followup := public.qorpera_surface_utf8_left(v_followup, 2000);
			if v_workspace_kind = 'git_repo' then$old$,
$new$			v_followup := public.qorpera_surface_turn_input_head(v_followup);
			if v_workspace_kind = 'git_repo' then$new$
]);

select pg_temp.srct_patch('public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)'::regprocedure, array[
$old$		'mainSha', v_surface.live_head_sha,$old$,
$new$		'turnInput', public.qorpera_surface_turn_whole_input(v_session),
		'mainSha', v_surface.live_head_sha,$new$
]);

select pg_temp.srct_patch('public.qorpera_reply_surface_session(uuid,text,boolean,uuid)'::regprocedure, array[
$old$	if char_length(v_body) < 1 then
		raise exception 'Message cannot be empty' using errcode = '22023';
	end if;$old$,
$new$	if char_length(v_body) < 1 then
		raise exception 'Message cannot be empty' using errcode = '22023';
	end if;
	if char_length(v_body) > 16000 then
		raise exception 'This message is too long. A message can be up to 16,000 characters.' using errcode = '22023';
	end if;$new$
]);

drop function pg_temp.srct_patch(regprocedure, text[]);
