do $$
begin
	if to_regprocedure('public.qorpera_yes_was_shown(public.qorpera_surface_changes)') is null then
		raise exception '20261001549600 stands on 20261001549500' using errcode = '55000'; end if;
	if to_regprocedure('public.qorpera_thread_shut(public.qorpera_threads)') is not null then
		raise exception '20261001549600_what_cannot_be_opened_and_what_is_on_its_way is already applied' using errcode = '55000'; end if;
end $$;

alter table public.qorpera_thread_hand_ins add column yes_at timestamptz;
comment on column public.qorpera_thread_hand_ins.yes_at is '20261001549600: when somebody last said yes to it. changed_at is set anew when it lands.';

create function public.qorpera_thread_shut(p_thread public.qorpera_threads)
returns jsonb language sql stable security definer set search_path = '' as $$
	select coalesce(jsonb_agg(jsonb_build_object('handInId', hand_in.id, 'title', hand_in.title) || cannot.open order by cannot.open ->> 'since', hand_in.id), '[]')
	from public.qorpera_thread_hand_ins as hand_in cross join lateral (select public.qorpera_thread_cannot_open(hand_in) as open offset 0) as cannot
	where hand_in.thread_id = p_thread.id and cannot.open is not null
$$;
comment on function public.qorpera_thread_shut(public.qorpera_threads) is
	'20261001549600: what a thread handed in and nobody can open now, each with the kind its card has. It waits for no yes, because nobody can say one to it.';

create function public.qorpera_thread_lands(p_thread_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
	select exists (select 1 from public.qorpera_thread_hand_ins as piece where piece.thread_id = p_thread_id and piece.state = 'landing')
$$;

create function public.qorpera_thread_held_up(p_thread_id uuid)
returns text language sql stable security definer set search_path = '' as $$
	select nullif(concat_ws(' ', public.qorpera_thread_waits_for(p_thread_id),
		'Nobody has been able to open ' || string_agg('"' || left(piece.title, 120) || '"', ', ' order by piece.id) filter (where piece.state = 'waiting' and public.qorpera_thread_cannot_open(piece) is not null) || ' yet, and nobody can say yes to it until then.',
		'Approved and on its way in: ' || string_agg('"' || left(piece.title, 120) || '"', ', ' order by piece.id) filter (where piece.state = 'landing') || '.'), '')
	from public.qorpera_thread_hand_ins as piece where piece.thread_id = p_thread_id
$$;

do $do$
declare
	v_company constant text := case when to_regprocedure('public.qorpera_threads_wait_for_a_yes(uuid)') is null then 'public.qorpera_threads_wait_for_somebody(uuid)' else 'public.qorpera_threads_wait_for_a_yes(uuid)' end;
	v_patches constant text[][] := array[
		array['public.qorpera_thread_needs_you(public.qorpera_threads,uuid)', $p$hand_in.thread_id = p_thread.id and hand_in.state = 'waiting')$p$, $p$hand_in.thread_id = p_thread.id and hand_in.state = 'waiting' and public.qorpera_thread_cannot_open(hand_in) is null)$p$],
		array['public.qorpera_thread_waits(public.qorpera_threads)', $p$hand_in.thread_id = p_thread.id and hand_in.state = 'waiting')$p$, $p$hand_in.thread_id = p_thread.id and hand_in.state = 'waiting' and public.qorpera_thread_cannot_open(hand_in) is null)$p$],
		array[v_company, $p$thread.profile_id = p_profile_id and hand_in.state = 'waiting')$p$, $p$thread.profile_id = p_profile_id and hand_in.state = 'waiting' and public.qorpera_thread_cannot_open(hand_in) is null)$p$],
		array['public.qorpera_thread_summary(public.qorpera_threads,uuid)', $p$'startedBy', p_thread.started_by,$p$, $p$'cannotOpen', public.qorpera_thread_shut(p_thread), 'startedBy', p_thread.started_by,$p$],
		array['public.qorpera_thread_waits_for(uuid)', $p$where hand_in.thread_id = p_thread_id and hand_in.state = 'waiting'$p$, $p$where hand_in.thread_id = p_thread_id and public.qorpera_thread_cannot_open(hand_in) is null and hand_in.state = 'waiting'$p$],
		array['public.qorpera_thread_waits_for(uuid)', $p$ || coalesce((select ' Nobody has been able to open ' || string_agg('"' || left(shut.title, 120) || '"', ', ' order by shut.id) || ' yet, and nobody can say yes to it until then.' from public.qorpera_thread_hand_ins as shut where shut.thread_id = p_thread_id and shut.state = 'waiting' and public.qorpera_thread_cannot_open(shut) is not null), '')$p$, ''],
		array['public.qorpera_thread_waits_word(public.qorpera_threads)', $p$coalesce(public.qorpera_thread_waits_for(p_thread.id), '')$p$, $p$coalesce(public.qorpera_thread_held_up(p_thread.id), '')$p$],
		array['public.qorpera_thread_waits_word(public.qorpera_threads)', $p$' After three rounds in a row that moved nothing you stand until somebody has answered.'$p$,
			$p$' After three rounds in a row that moved nothing you stand until ' || case when public.qorpera_thread_waits_for(p_thread.id) is null then 'that has changed.' else 'somebody has answered.' end$p$],
		array['public.qorpera_thread_now(public.qorpera_threads)', E'\t\tif p_thread.waited > 0 then\n\t\t\tnow := ''needs_you'';\n\t\t\twhy := coalesce(why || '' '', '''') || coalesce(public.qorpera_thread_waits_for(p_thread.id), '''') || case when isfinite(p_thread.rests_until) then '''' else '' It stands until somebody has answered.'' end;\n\t\tend if;\n\t\tif now = ''needs_you'' then return; end if;\n',
			E'\t\tif p_thread.waited > 0 and public.qorpera_thread_held_up(p_thread.id) is not null then\n\t\t\tnow := case when now = ''needs_you'' or public.qorpera_thread_waits_for(p_thread.id) is not null then ''needs_you'' else ''rests'' end;\n'
			|| E'\t\t\twhy := coalesce(why || '' '', '''') || public.qorpera_thread_held_up(p_thread.id) || case when isfinite(p_thread.rests_until) then '''' when now = ''needs_you'' then '' It stands until somebody has answered.'' else '' It stands until then.'' end;\n\t\tend if;\n\t\tif now is not null then return; end if;\n'],
		array['public.qorpera_thread_why_code(text)', E'\t\telse ''other'' end\n', E'\t\twhen p_why like ''Nobody has been able to open %'' then ''cannot_open''\n\t\twhen p_why like ''Approved and on its way in: %'' then ''on_its_way''\n\t\telse ''other'' end\n'],
		-- WHY: the title of a piece of work may have a full stop in it, and what the thread says itself begins only after the whole sentence.
		array['public.qorpera_thread_why_own(text)', $p$'^[^.]*\.\s*'$p$, $p$'^(Three versions in a row of ".*" were built and do not start|[^.]*)\.\s*'$p$],
		-- WHY: whoever comes first, the yes or the count: the work that got it has moved the goal once. Until it is in, it holds the thread up like one that waits, or a landing that hangs would let it run without a rest.
		array['public.qorpera_thread_moved(public.qorpera_threads,timestamptz,timestamptz)', $p$then 'letter' end$p$, $p$then 'letter' end,
		case when exists (select 1 from public.qorpera_thread_hand_ins as piece where piece.thread_id = p_thread.id and piece.state in ('landing', 'landed')
			and piece.yes_at > p_from and piece.yes_at <= p_to) then 'approved' end$p$],
		array['public.qorpera_thread_hand_in_syncs(uuid)', 'update public.qorpera_thread_hand_ins set state = v_state, changed_at = clock_timestamp(), told_at = clock_timestamp() where',
			'update public.qorpera_thread_hand_ins set state = v_state, changed_at = clock_timestamp(), told_at = clock_timestamp(), yes_at = case v_state when ''landing'' then clock_timestamp() else yes_at end where'],
		array['public.qorpera_thread_round_ends(bigint,timestamptz)', E'\tperform public.qorpera_thread_platform_notes(v_thread.id, ''round_ended'', case when v_ended = ''stopped''\n',
			E'\tv_waits := v_waits or v_ended = ''nothing'' and v_counted and public.qorpera_thread_lands(v_thread.id);\n\tperform public.qorpera_thread_platform_notes(v_thread.id, ''round_ended'', case when v_ended = ''stopped''\n'],
		array['public.qorpera_threads_company_pass(uuid,timestamptz)', E'\t\tor exists (select 1 from public.qorpera_thread_entries as word where word.thread_id = thread.id and word.kind in (''landed'', ''undone'', ''dropped'')',
			E'\t\t\tand not public.qorpera_thread_lands(thread.id)\n\t\tor exists (select 1 from public.qorpera_thread_entries as word where word.thread_id = thread.id and word.kind in (''landed'', ''undone'', ''dropped'')']];
	v_definition text;
	v_i integer;
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		if v_i = 1 or v_patches[v_i - 1][1] <> v_patches[v_i][1] then v_definition := pg_get_functiondef(v_patches[v_i][1]::regprocedure); end if;
		-- WHY: 20261001542000 writes the company's question anew, before this or after it, and may ask it of qorpera_thread_waits, which knows the rule already.
		if v_patches[v_i][1] = v_company and position('public.qorpera_thread_waits(' in v_definition) > 0 then continue; end if;
		if (char_length(v_definition) - char_length(replace(v_definition, v_patches[v_i][2], ''))) / char_length(v_patches[v_i][2]) <> 1 then
			raise exception '20261001549600 does not know % any more (%)', v_patches[v_i][1], v_i; end if;
		v_definition := replace(v_definition, v_patches[v_i][2], v_patches[v_i][3]);
		if v_i = array_length(v_patches, 1) or v_patches[v_i + 1][1] <> v_patches[v_i][1] then execute v_definition; end if;
	end loop;
end $do$;

revoke all on function public.qorpera_thread_shut(public.qorpera_threads), public.qorpera_thread_lands(uuid), public.qorpera_thread_held_up(uuid) from public, anon, authenticated, service_role, qorpera_secret_broker;
