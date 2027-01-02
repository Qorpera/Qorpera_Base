set local lock_timeout = '3s';

do $$
declare
	c_before constant text := 'member.created_at asc, member.user_id asc';
	c_after constant text := 'member.joined_at asc, member.user_id asc';
	v_definition text := pg_get_functiondef(
		'public.qorpera_native_surface_configure_runtime(uuid,uuid,text,uuid,uuid,text,text[],text[],jsonb,text,boolean,boolean)'::regprocedure);
begin
	if array_length(string_to_array(v_definition, c_before), 1) is distinct from 2 then
		raise exception '20261001535000 anchor is not there once'; end if;
	execute replace(v_definition, c_before, c_after);
end $$;
