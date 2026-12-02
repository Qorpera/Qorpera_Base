-- WHY: a session's turn read hands its waiting changes over inside one 256 KiB answer, so only about 32 KB of their
-- files fit, the rest arrive as titles, and past 32 changes not at all. The session then read saved files where its
-- own waiting ones should be. This call hands one waiting change over whole, in pieces, and names the next one.
set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)') is null
		or to_regprocedure('public.qorpera_surface_session_open_changes_json(public.qorpera_surfaces,uuid)') is null
		or to_regprocedure('public.qorpera_surface_utf8_left(text,integer)') is null
		or to_regclass('public.qorpera_native_host_calls') is null then
		raise exception '20260930952000 requires 20260930844000, 20260930857000 and 20260930901000 first';
	end if;
	if to_regprocedure('public.qorpera_native_surface_read_session_change(uuid,uuid,uuid,uuid,integer,integer)') is not null then
		raise exception '20260930952000_surface_session_change_read is already applied';
	end if;
end $$;

create function public.qorpera_native_surface_read_session_change(
	p_profile_id uuid,
	p_session_id uuid,
	p_lease_token uuid,
	p_change_id uuid,
	p_offset integer default 0,
	p_limit integer default 48000
)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
	v_session public.qorpera_surface_sessions%rowtype;
	v_change public.qorpera_surface_changes%rowtype;
	v_next uuid;
	v_text text;
begin
	if p_lease_token is null then
		raise exception 'Surface session change read requires lease token' using errcode = '42501';
	end if;
	if p_change_id is null or p_offset is null or p_offset not between 0 and 1073741823
		or p_limit is null or p_limit not between 1 and 48000 then
		raise exception 'Surface session change read requires changeId, offset 0..1073741823 and limit 1..48000'
			using errcode = '22023';
	end if;
	select * into v_session
	from public.qorpera_surface_sessions s
	where s.id = p_session_id and s.profile_id = p_profile_id;
	if v_session.id is null then
		raise exception 'Surface session does not belong to profile' using errcode = '42501';
	end if;
	if v_session.state not in ('running', 'reconciling_running') or v_session.lease_token is distinct from p_lease_token then
		raise exception 'Surface session lease is not active' using errcode = '42501';
	end if;

	select ch.* into v_change
	from public.qorpera_surface_changes ch
	where ch.id = p_change_id
		and ch.session_id = v_session.id
		and ch.surface_id = v_session.surface_id
		and ch.profile_id = p_profile_id
		and ch.kind = 'folder_patch'
		and ch.status in ('staged', 'conflicted')
		and jsonb_typeof(ch.patch_manifest) = 'array'
		and not v_session.is_internal;
	if not found then
		return jsonb_build_object(
			'schema', 'qorpera.native-surface-session-change/v1',
			'changeId', p_change_id,
			'found', false
		);
	end if;

	select n.id into v_next
	from public.qorpera_surface_changes n
	where n.session_id = v_session.id
		and n.surface_id = v_session.surface_id
		and n.profile_id = p_profile_id
		and n.kind = 'folder_patch'
		and n.status in ('staged', 'conflicted')
		and jsonb_typeof(n.patch_manifest) = 'array'
		and (n.seq, n.id) > (v_change.seq, v_change.id)
	order by n.seq asc, n.id asc
	limit 1;

	v_text := jsonb_build_object('patchManifest', v_change.patch_manifest, 'baseFiles', v_change.base_files)::text;
	return jsonb_build_object(
		'schema', 'qorpera.native-surface-session-change/v1',
		'changeId', p_change_id,
		'found', true,
		'seq', v_change.seq,
		'title', v_change.title,
		'summary', public.qorpera_surface_utf8_left(coalesce(v_change.summary, ''), 320),
		'status', v_change.status,
		'optionGroupKey', v_change.option_group_key,
		'optionGroupTitle', v_change.option_group_title,
		'previewBaseChangeIds', to_jsonb(coalesce(v_change.preview_base_change_ids, '{}'::uuid[])),
		'nextChangeId', v_next,
		'totalChars', char_length(v_text),
		'sha256', encode(sha256(convert_to(v_text, 'UTF8')), 'hex'),
		'offset', p_offset,
		'text', substr(v_text, p_offset + 1, p_limit)
	);
end $$;

revoke all on function public.qorpera_native_surface_read_session_change(uuid, uuid, uuid, uuid, integer, integer)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_surface_read_session_change(uuid, uuid, uuid, uuid, integer, integer)
	to service_role;

insert into public.qorpera_native_host_calls(name, scope) values ('qorpera_native_surface_read_session_change', 'profile')
on conflict (name) do nothing;
