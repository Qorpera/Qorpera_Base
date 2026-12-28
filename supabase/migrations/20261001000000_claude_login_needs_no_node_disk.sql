set local lock_timeout = '3s';

create or replace function public.qorpera_compute_identity_login_in_vault(p_compute_identity_id uuid)
returns boolean
language sql stable security definer set search_path to '' as $function$
	select p_compute_identity_id is not null
		and (exists (
			select 1 from public.qorpera_model_logins as login
			join public.qorpera_native_credential_capsules as capsule on capsule.id = login.credential_capsule_id
			where login.compute_identity_id = p_compute_identity_id and login.status = 'active'
				and capsule.status = 'active'
				and capsule.encrypted_capsule_reference = 'model-login/' || login.id::text
		) or exists (
			select 1 from public.qorpera_model_login_links as link
			join public.qorpera_model_logins as login on login.id = link.login_id
			join public.qorpera_native_credential_capsules as capsule on capsule.id = link.credential_capsule_id
			where link.compute_identity_id = p_compute_identity_id and login.status = 'active'
				and login.owner_user_id = link.owner_user_id
				and capsule.status = 'active' and capsule.compute_identity_id = p_compute_identity_id
				and capsule.encrypted_capsule_reference = 'model-login/' || login.id::text
		) or exists (
			select 1 from public.qorpera_claude_login_links as link
			join public.qorpera_claude_logins as login on login.id = link.login_id
			join public.qorpera_native_credential_capsules as capsule on capsule.id = link.credential_capsule_id
			where link.compute_identity_id = p_compute_identity_id and login.status = 'active'
				and login.owner_user_id = link.owner_user_id
				and capsule.status = 'active' and capsule.compute_identity_id = p_compute_identity_id
				and capsule.encrypted_capsule_reference = 'claude-login/' || login.id::text
		))
		-- WHY: A Claude login that cannot pay now is still kept in the vault, so it never sends the member's other
		-- runs to a node disk.
		and not exists (
			select 1 from public.qorpera_native_credential_capsules as capsule
			where capsule.compute_identity_id = p_compute_identity_id and capsule.status = 'active'
				and capsule.encrypted_capsule_reference !~ '^(model-login|claude-login)/[0-9a-f-]{36}$'
		)
$function$;

do $$
declare
	v_source text := pg_get_functiondef('public.qorpera_identity_recovery_runtime_state(uuid)'::regprocedure);
	v_old constant text := $old$encrypted_capsule_reference !~ '^model-login/[0-9a-f-]{36}$'$old$;
begin
	if length(v_source) - length(replace(v_source, v_old, '')) <> length(v_old) then
		raise exception 'Expected one capsule pattern in qorpera_identity_recovery_runtime_state';
	end if;
	execute replace(v_source, v_old, $new$encrypted_capsule_reference !~ '^(model-login|claude-login)/[0-9a-f-]{36}$'$new$);
end $$;
