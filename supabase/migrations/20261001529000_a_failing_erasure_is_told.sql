set local lock_timeout = '3s';

alter table public.qorpera_folder_erasures
	add column failures integer not null default 0 check (failures >= 0),
	add column failing_since timestamptz,
	add column fault_told_at timestamptz,
	add check ((failures = 0) = (failing_since is null)),
	add check (fault_told_at is null or failures >= 3);

do $$
declare
	v_patches constant text[][] := array[
		array[E'\t\tupdate public.qorpera_folder_erasures set last_error = null where id = v_erasure.id and last_error is not null;\n',
			E'\t\tupdate public.qorpera_folder_erasures set last_error = null, failures = 0, failing_since = null, fault_told_at = null\n'
			|| E'\t\twhere id = v_erasure.id and last_error is not null;\n'],
		array[E'\t\t\t\tlast_error = left(v_state || '': '' || v_message, 1000)\n\t\t\twhere id = v_erasure.id;\n',
			E'\t\t\t\tlast_error = left(v_state || '': '' || v_message, 1000), failures = failures + 1,\n'
			|| E'\t\t\t\tfailing_since = coalesce(failing_since, clock_timestamp())\n'
			|| E'\t\t\twhere id = v_erasure.id returning * into v_erasure;\n'
			|| E'\t\t\tif v_erasure.failures >= 3 and (v_erasure.fault_told_at is null or v_erasure.fault_told_at <= clock_timestamp() - interval ''1 day'') then\n'
			|| E'\t\t\t\tupdate public.qorpera_folder_erasures set fault_told_at = clock_timestamp() where id = v_erasure.id;\n'
			|| E'\t\t\t\traise warning ''qorpera_folder_erasures: erasure % of company % failed % times in a row since %: %'',\n'
			|| E'\t\t\t\t\tv_erasure.id, v_erasure.profile_id, v_erasure.failures, v_erasure.failing_since, v_erasure.last_error;\n'
			|| E'\t\t\tend if;\n']];
	v_definition text := pg_get_functiondef('public.qorpera_folder_erasure_step(integer,integer,integer)'::regprocedure);
begin
	for v_i in 1 .. array_length(v_patches, 1) loop
		if array_length(string_to_array(v_definition, v_patches[v_i][1]), 1) is distinct from 2 then
			raise exception '20261001529000 anchor % is not there once', v_i; end if;
		v_definition := replace(v_definition, v_patches[v_i][1], v_patches[v_i][2]);
	end loop;
	execute v_definition;
end $$;
