-- WHY: a session's turn read hands the other sessions' waiting changes it was started on top of (its Preview selection)
-- over inside one answer, 68 KiB of their files in all; the rest arrive as titles, or without their saved files. The
-- session then read saved files where Preview shows waiting ones. This call hands one such change over, in pieces.
set local lock_timeout = '3s';

do $$ begin
	if to_regprocedure('public.qorpera_native_surface_read_session_turn(uuid,uuid,uuid)') is null
		or to_regprocedure('public.qorpera_surface_preview_turn_context(public.qorpera_surfaces,uuid[])') is null
		or to_regprocedure('public.qorpera_surface_utf8_left(text,integer)') is null
		or to_regclass('public.qorpera_native_host_calls') is null then
		raise exception '20260930953000 requires 20260930844000, 20260930857000 and 20260930890000 first';
	end if;
	if to_regprocedure('public.qorpera_native_surface_read_preview_change(uuid,uuid,uuid,uuid,integer,integer)') is not null then
		raise exception '20260930953000_surface_preview_change_read is already applied';
	end if;
end $$;

create function public.qorpera_native_surface_read_preview_change(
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
	v_text text;
begin
	if p_lease_token is null then
		raise exception 'Surface preview change read requires lease token' using errcode = '42501';
	end if;
	if p_change_id is null or p_offset is null or p_offset not between 0 and 1073741823
		or p_limit is null or p_limit not between 1 and 48000 then
		raise exception 'Surface preview change read requires changeId, offset 0..1073741823 and limit 1..48000'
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
		and ch.id = any(v_session.preview_base_change_ids)
		and ch.surface_id = v_session.surface_id
		and ch.profile_id = p_profile_id
		and ch.kind = 'folder_patch'
		and ch.status in ('staged', 'conflicted')
		and jsonb_typeof(ch.patch_manifest) = 'array'
		and not v_session.is_internal;
	if not found then
		return jsonb_build_object(
			'schema', 'qorpera.native-surface-preview-change/v1',
			'changeId', p_change_id,
			'found', false
		);
	end if;

	v_text := jsonb_build_object('patchManifest', v_change.patch_manifest, 'baseFiles', v_change.base_files)::text;
	return jsonb_build_object(
		'schema', 'qorpera.native-surface-preview-change/v1',
		'changeId', p_change_id,
		'found', true,
		'title', v_change.title,
		'summary', public.qorpera_surface_utf8_left(coalesce(v_change.summary, ''), 320),
		'status', v_change.status,
		'previewBaseChangeIds', to_jsonb(coalesce(v_change.preview_base_change_ids, '{}'::uuid[])),
		'totalChars', char_length(v_text),
		'sha256', encode(sha256(convert_to(v_text, 'UTF8')), 'hex'),
		'offset', p_offset,
		'text', substr(v_text, p_offset + 1, p_limit)
	);
end $$;

revoke all on function public.qorpera_native_surface_read_preview_change(uuid, uuid, uuid, uuid, integer, integer)
	from public, anon, authenticated, qorpera_secret_broker;
grant execute on function public.qorpera_native_surface_read_preview_change(uuid, uuid, uuid, uuid, integer, integer)
	to service_role;

insert into public.qorpera_native_host_calls(name, scope) values ('qorpera_native_surface_read_preview_change', 'profile')
on conflict (name) do nothing;
