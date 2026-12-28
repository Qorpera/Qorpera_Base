begin;

insert into auth.users (id, email, email_confirmed_at, last_sign_in_at, raw_user_meta_data)
values
	('14250000-0000-4000-8000-00000000000a', 'img-ann@example.test', statement_timestamp(), null, '{"display_name":"Ann"}'),
	('14250000-0000-4000-8000-00000000000b', 'img-bo@example.test', statement_timestamp(), null, '{"display_name":"Bo"}'),
	('14250000-0000-4000-8000-00000000000c', 'img-cy@example.test', statement_timestamp(), null, '{"display_name":"Cy"}'),
	('14250000-0000-4000-8000-00000000000d', 'img-dan@example.test', statement_timestamp(), null, '{"display_name":"Dan"}'),
	('14250000-0000-4000-8000-00000000000e', 'img-eve@example.test', statement_timestamp(), null, '{"display_name":"Eve"}');

insert into public.qorpera_profiles (id, name, created_by_user_id)
values
	('14250000-0000-4000-8000-000000000101', 'Img shop', '14250000-0000-4000-8000-00000000000a'),
	('14250000-0000-4000-8000-000000000102', 'Img cafe', '14250000-0000-4000-8000-00000000000a');

insert into public.qorpera_profile_members (profile_id, user_id, email, display_name, role, joined_at)
values
	('14250000-0000-4000-8000-000000000101', '14250000-0000-4000-8000-00000000000a', 'img-ann@example.test', 'Ann', 'owner', statement_timestamp() - interval '3 days'),
	('14250000-0000-4000-8000-000000000101', '14250000-0000-4000-8000-00000000000b', 'img-bo@example.test', 'Bo', 'contributor', statement_timestamp() - interval '2 days'),
	('14250000-0000-4000-8000-000000000101', '14250000-0000-4000-8000-00000000000c', 'img-cy@example.test', 'Cy', 'viewer', statement_timestamp() - interval '1 day'),
	('14250000-0000-4000-8000-000000000102', '14250000-0000-4000-8000-00000000000a', 'img-ann@example.test', 'Ann', 'owner', statement_timestamp() - interval '3 days'),
	('14250000-0000-4000-8000-000000000102', '14250000-0000-4000-8000-00000000000d', 'img-dan@example.test', 'Dan', 'admin', statement_timestamp() - interval '2 days');

create function pg_temp.mci_assert(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
	if p_ok is not true then raise exception 'member chat images: %', p_what; end if;
end $$;

create function pg_temp.mci_user(p_who text) returns uuid language sql immutable as $$
	select ('14250000-0000-4000-8000-00000000000' || p_who)::uuid
$$;

create function pg_temp.mci_sign_in(p_who text) returns void language plpgsql as $$
begin
	if p_who is null then
		perform set_config('request.jwt.claims', '{"role":"anon"}', true);
		set local role anon;
	else
		perform set_config('request.jwt.claims',
			jsonb_build_object('role', 'authenticated', 'sub', pg_temp.mci_user(p_who))::text, true);
		set local role authenticated;
	end if;
end $$;

create function pg_temp.mci_sql(p_sql text) returns text language sql immutable as $$
	select replace(replace(replace(replace(replace(replace(replace(p_sql,
		'$shop', quote_literal('14250000-0000-4000-8000-000000000101')),
		'$cafe', quote_literal('14250000-0000-4000-8000-000000000102')),
		'$a', quote_literal(pg_temp.mci_user('a'))), '$b', quote_literal(pg_temp.mci_user('b'))),
		'$c', quote_literal(pg_temp.mci_user('c'))), '$d', quote_literal(pg_temp.mci_user('d'))),
		'$e', quote_literal(pg_temp.mci_user('e')))
$$;

create function pg_temp.mci_call(p_who text, p_sql text) returns jsonb language plpgsql as $$
declare v jsonb; v_sql text := 'select (' || pg_temp.mci_sql(p_sql) || ')::jsonb';
begin
	perform pg_temp.mci_sign_in(p_who);
	execute v_sql into v;
	reset role;
	perform set_config('request.jwt.claims', '', true);
	return v;
end $$;

create function pg_temp.mci_exec(p_who text, p_sql text) returns void language plpgsql as $$
begin
	perform pg_temp.mci_sign_in(p_who);
	execute pg_temp.mci_sql(p_sql);
	reset role;
	perform set_config('request.jwt.claims', '', true);
end $$;

create function pg_temp.mci_refused(p_who text, p_sql text, p_state text, p_what text) returns void language plpgsql as $$
declare v_state text; v_message text; v_sql text := pg_temp.mci_sql(p_sql);
begin
	begin
		perform pg_temp.mci_sign_in(p_who);
		execute v_sql;
	exception when others then
		get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
		reset role;
		perform set_config('request.jwt.claims', '', true);
		if p_state is null or v_state = p_state then return; end if;
		raise exception 'member chat images: % refused with % %, expected %', p_what, v_state, v_message, p_state;
	end;
	reset role;
	perform set_config('request.jwt.claims', '', true);
	raise exception 'member chat images: not refused: %', p_what;
end $$;

create function pg_temp.mci_can_see(p_who text, p_object text) returns boolean language plpgsql as $$
declare v_count integer;
begin
	perform pg_temp.mci_sign_in(p_who);
	begin
		select count(*) into v_count
		from storage.objects
		where bucket_id = 'qorpera-member-chat-images' and name = p_object;
	exception when insufficient_privilege then
		v_count := 0;
	end;
	reset role;
	perform set_config('request.jwt.claims', '', true);
	return v_count = 1;
end $$;

select pg_temp.mci_assert(
	exists (
		select 1
		from storage.buckets
		where id = 'qorpera-member-chat-images'
			and not public
			and file_size_limit = 8388608
			and allowed_mime_types = array['image/png', 'image/jpeg', 'image/gif', 'image/webp']
	),
	'bucket configured'
);

select pg_temp.mci_assert(
	has_function_privilege('authenticated', signature, 'EXECUTE')
		and not has_function_privilege('anon', signature, 'EXECUTE')
		and not has_function_privilege('service_role', signature, 'EXECUTE'),
	'authenticated alone may call ' || signature
)
from unnest(array[
	'public.qorpera_can_upload_member_chat_image(text)',
	'public.qorpera_can_read_member_chat_image(text)',
	'public.qorpera_can_delete_member_chat_image(text)',
	'public.qorpera_send_member_message(uuid,uuid,uuid,text,jsonb)'
]) as signature;

select pg_temp.mci_assert(
	not has_function_privilege(role_name, signature, 'EXECUTE'),
	role_name || ' may not call ' || signature
)
from unnest(array[
	'public.qorpera_member_chat_image_ext(text)',
	'public.qorpera_member_chat_image_name(uuid,uuid,uuid,text,text)',
	'public.qorpera_member_chat_images_normalized(uuid,uuid,uuid,jsonb)',
	'public.qorpera_member_message_json(uuid,bigint,uuid,timestamptz,timestamptz,text,uuid,jsonb)',
	'public.qorpera_guard_member_chat_image_insert()',
	'public.qorpera_cleanup_member_chat_image_staging()',
	'public.qorpera_capture_purged_member_chat_images()'
]) as signature,
	unnest(array['anon', 'authenticated', 'service_role']) as role_name;

select pg_temp.mci_assert(
	has_function_privilege('service_role', signature, 'EXECUTE')
		and not has_function_privilege('anon', signature, 'EXECUTE')
		and not has_function_privilege('authenticated', signature, 'EXECUTE')
		and not has_function_privilege('qorpera_secret_broker', signature, 'EXECUTE'),
	'service_role alone may call ' || signature
)
from unnest(array[
	'public.qorpera_claim_member_chat_image_gc(integer)',
	'public.qorpera_complete_member_chat_image_gc(text[])'
]) as signature;

select pg_temp.mci_assert(
	not has_table_privilege(role_name, table_name, priv),
	role_name || ' may not ' || priv || ' ' || table_name
)
from unnest(array[
	'public.qorpera_member_chat_image_deletions',
	'public.qorpera_member_chat_image_staging'
]) as table_name,
	unnest(array['anon', 'authenticated', 'service_role', 'qorpera_secret_broker']) as role_name,
	unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) as priv;

select pg_temp.mci_assert(
	to_regprocedure('public.qorpera_send_member_message(uuid,uuid,uuid,text)') is null
		and to_regprocedure('public.qorpera_member_message_json(uuid,bigint,uuid,timestamptz,timestamptz,text,uuid)') is null,
	'old member message signatures dropped'
);

do $$
declare
	v_shop text := '14250000-0000-4000-8000-000000000101';
	v_cafe text := '14250000-0000-4000-8000-000000000102';
	v_a text := pg_temp.mci_user('a')::text;
	v_b text := pg_temp.mci_user('b')::text;
	v_c text := pg_temp.mci_user('c')::text;
	v_msg1 text := '14250000-0000-4000-8000-0000000000f1';
	v_msg2 text := '14250000-0000-4000-8000-0000000000f2';
	v_msg3 text := '14250000-0000-4000-8000-0000000000f3';
	v_msg7 text := '14250000-0000-4000-8000-0000000000f7';
	v_msg_c text := '14250000-0000-4000-8000-0000000000c1';
	v_obj1 text := v_shop || '/' || v_a || '/' || v_msg1 || '/' || repeat('1', 64) || '.png';
	v_unused text := v_shop || '/' || v_a || '/' || v_msg1 || '/' || repeat('9', 64) || '.png';
	v_res jsonb;
	v_again jsonb;
	v_page jsonb;
	v_list jsonb;
	v_id1 uuid;
	v_msg3_imgs jsonb := '[]'::jsonb;
	v_blocked boolean;
begin
	perform pg_temp.mci_refused('b',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')', v_obj1),
		'42501', 'uploading into another member''s folder');
	perform pg_temp.mci_refused('d',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')',
			v_shop || '/' || pg_temp.mci_user('d')::text || '/' || v_msg1 || '/' || repeat('1', 64) || '.png'),
		'42501', 'non-member uploading to shop');
	perform pg_temp.mci_refused('e',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')',
			v_cafe || '/' || pg_temp.mci_user('e')::text || '/' || v_msg1 || '/' || repeat('1', 64) || '.png'),
		'42501', 'outsider uploading');
	perform pg_temp.mci_refused(null,
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')', v_obj1),
		'42501', 'anon uploading');
	perform pg_temp.mci_refused('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')',
			v_shop || '/' || v_a || '/' || v_msg1 || '/' || repeat('1', 64) || '.svg'),
		'42501', 'uploading svg');
	perform pg_temp.mci_refused('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')',
			v_shop || '/' || v_a || '/bad.png'),
		'42501', 'uploading malformed path');

	perform pg_temp.mci_refused('a',
		format('select public.qorpera_send_member_message($shop, $b, %L, '''', %L::jsonb)',
			v_msg1, jsonb_build_array(jsonb_build_object('sha256', repeat('1', 64), 'bytes', 100, 'mediaType', 'image/png'))::text),
		'P0002', 'sending before upload');

	perform pg_temp.mci_exec('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')', v_obj1));
	perform pg_temp.mci_exec('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":50}'')', v_unused));

	perform pg_temp.mci_assert(pg_temp.mci_can_see('a', v_obj1), 'author reads own staged upload');
	perform pg_temp.mci_assert(not pg_temp.mci_can_see('b', v_obj1), 'recipient cannot read staged uncommitted upload');
	perform pg_temp.mci_assert(not pg_temp.mci_can_see('c', v_obj1), 'third member cannot read staged upload');

	perform pg_temp.mci_exec('a',
		format('delete from storage.objects where bucket_id = ''qorpera-member-chat-images'' and name = %L', v_unused));
	perform pg_temp.mci_assert(not pg_temp.mci_can_see('a', v_unused), 'author deleted staged upload');

	v_res := pg_temp.mci_call('a',
		format('public.qorpera_send_member_message($shop, $b, %L, ''   '', %L::jsonb)',
			v_msg1, jsonb_build_array(jsonb_build_object('sha256', repeat('1', 64), 'bytes', 100, 'mediaType', 'image/png'))::text));
	perform pg_temp.mci_assert(
		not (v_res -> 'message' ? 'text')
			and jsonb_array_length(v_res -> 'message' -> 'images') = 1
			and v_res -> 'message' -> 'images' -> 0 ->> 'objectName' = v_obj1
			and (v_res -> 'message' -> 'images' -> 0 ->> 'bytes')::int = 100
			and v_res -> 'message' -> 'images' -> 0 ->> 'mediaType' = 'image/png',
		'image-only message: ' || v_res::text
	);
	v_id1 := (v_res -> 'message' ->> 'id')::uuid;

	v_again := pg_temp.mci_call('a',
		format('public.qorpera_send_member_message($shop, $b, %L, '''', %L::jsonb)',
			v_msg1, jsonb_build_array(jsonb_build_object('sha256', repeat('1', 64), 'bytes', 100, 'mediaType', 'image/png'))::text));
	perform pg_temp.mci_assert(v_again = v_res, 'idempotent retry with image');

	perform pg_temp.mci_refused('a',
		format('select public.qorpera_send_member_message($shop, $b, %L, ''different text'', %L::jsonb)',
			v_msg1, jsonb_build_array(jsonb_build_object('sha256', repeat('1', 64), 'bytes', 100, 'mediaType', 'image/png'))::text),
		'23505', 'same client id with different text');
	perform pg_temp.mci_refused('a',
		format('select public.qorpera_send_member_message($shop, $b, %L, '''', ''[]''::jsonb)', v_msg1),
		'22023', 'blank message without images');

	perform pg_temp.mci_refused('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')',
			v_shop || '/' || v_a || '/' || v_msg1 || '/' || repeat('a', 64) || '.png'),
		'42501', 'cannot upload under committed message id');

	v_blocked := false;
	begin
		insert into storage.objects (bucket_id, name, metadata)
		values ('qorpera-member-chat-images',
			v_shop || '/' || v_a || '/' || v_msg1 || '/' || repeat('b', 64) || '.png', '{"size":100}');
	exception when sqlstate '42501' then
		v_blocked := true;
	end;
	perform pg_temp.mci_assert(v_blocked, 'trigger blocked insert under committed message id');

	perform pg_temp.mci_assert(pg_temp.mci_can_see('a', v_obj1), 'author sees committed image');
	perform pg_temp.mci_assert(pg_temp.mci_can_see('b', v_obj1), 'recipient sees committed image');
	perform pg_temp.mci_assert(not pg_temp.mci_can_see('c', v_obj1), 'other company member cannot see image');
	perform pg_temp.mci_assert(not pg_temp.mci_can_see('d', v_obj1), 'other company admin cannot see image');
	perform pg_temp.mci_assert(not pg_temp.mci_can_see('e', v_obj1), 'outsider cannot see image');
	perform pg_temp.mci_assert(not pg_temp.mci_can_see(null, v_obj1), 'anon cannot see image');

	v_page := pg_temp.mci_call('b', 'public.qorpera_read_member_chat($shop, $a)');
	perform pg_temp.mci_assert(
		jsonb_array_length(v_page -> 'messages') = 1
			and v_page -> 'messages' -> 0 -> 'images' -> 0 ->> 'objectName' = v_obj1,
		'recipient reads image message: ' || v_page::text
	);
	v_list := pg_temp.mci_call('b', 'public.qorpera_list_member_chats($shop)');
	perform pg_temp.mci_assert(
		(select chat -> 'last' -> 'images' -> 0 ->> 'objectName'
		from jsonb_array_elements(v_list -> 'chats') as chat
		where chat ->> 'userId' = v_a) = v_obj1,
		'list last includes images: ' || v_list::text
	);

	perform pg_temp.mci_exec('a',
		format('delete from storage.objects where bucket_id = ''qorpera-member-chat-images'' and name = %L', v_obj1));
	perform pg_temp.mci_assert(pg_temp.mci_can_see('a', v_obj1), 'live image cannot be deleted from storage');

	for i in 1..5 loop
		perform pg_temp.mci_exec('a',
			format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')',
				v_shop || '/' || v_a || '/' || v_msg3 || '/' || repeat(i::text, 64) || '.png'));
		v_msg3_imgs := v_msg3_imgs || jsonb_build_array(jsonb_build_object(
			'sha256', repeat(i::text, 64), 'bytes', 100, 'mediaType', 'image/png'));
	end loop;
	perform pg_temp.mci_refused('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')',
			v_shop || '/' || v_a || '/' || v_msg3 || '/' || repeat('6', 64) || '.png'),
		'42501', '6th image upload refused');

	v_blocked := false;
	begin
		insert into storage.objects (bucket_id, name, metadata)
		values ('qorpera-member-chat-images',
			v_shop || '/' || v_a || '/' || v_msg3 || '/' || repeat('7', 64) || '.png', '{"size":100}');
	exception when sqlstate '42501' then
		v_blocked := true;
	end;
	perform pg_temp.mci_assert(v_blocked, 'trigger blocked 6th object');

	for msg_idx in 4..6 loop
		for img_idx in 1..5 loop
			perform pg_temp.mci_exec('a',
				format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')',
					v_shop || '/' || v_a || '/14250000-0000-4000-8000-0000000000f' || msg_idx::text || '/' || repeat(img_idx::text, 64) || '.png'));
		end loop;
	end loop;

	perform pg_temp.mci_refused('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')',
			v_shop || '/' || v_a || '/' || v_msg7 || '/' || repeat('1', 64) || '.png'),
		'42501', '21st staged image refused by policy');

	v_blocked := false;
	begin
		insert into storage.objects (bucket_id, name, metadata)
		values ('qorpera-member-chat-images',
			v_shop || '/' || v_a || '/' || v_msg7 || '/' || repeat('2', 64) || '.png', '{"size":100}');
	exception when sqlstate '42501' then
		v_blocked := true;
	end;
	perform pg_temp.mci_assert(v_blocked, 'trigger blocked 21st staged image');

	perform pg_temp.mci_call('a',
		format('public.qorpera_send_member_message($shop, $b, %L, '''', %L::jsonb)', v_msg3, v_msg3_imgs::text));
	perform pg_temp.mci_exec('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')',
			v_shop || '/' || v_a || '/' || v_msg7 || '/' || repeat('1', 64) || '.png'));
	for msg_idx in 4..7 loop
		perform pg_temp.mci_exec('a',
			format('delete from storage.objects where bucket_id = ''qorpera-member-chat-images'' and name like %L',
				v_shop || '/' || v_a || '/14250000-0000-4000-8000-0000000000f' || msg_idx::text || '/%'));
	end loop;
end $$;

do $$
declare
	v_shop text := '14250000-0000-4000-8000-000000000101';
	v_a text := pg_temp.mci_user('a')::text;
	v_b text := pg_temp.mci_user('b')::text;
	v_c text := pg_temp.mci_user('c')::text;
	v_msg1 text := '14250000-0000-4000-8000-0000000000f1';
	v_msg2 text := '14250000-0000-4000-8000-0000000000f2';
	v_msg8 text := '14250000-0000-4000-8000-0000000000f8';
	v_msg_b text := '14250000-0000-4000-8000-0000000000b1';
	v_msg_c text := '14250000-0000-4000-8000-0000000000c1';
	v_msg_fresh text := '14250000-0000-4000-8000-0000000000a1';
	v_msg_old text := '14250000-0000-4000-8000-0000000000a2';
	v_purged text := '14250000-0000-4000-8000-000000000999';
	v_obj1 text := v_shop || '/' || v_a || '/' || v_msg1 || '/' || repeat('1', 64) || '.png';
	v_obj2 text := v_shop || '/' || v_a || '/' || v_msg2 || '/' || repeat('2', 64) || '.jpg';
	v_obj3 text := v_shop || '/' || v_a || '/' || v_msg2 || '/' || repeat('3', 64) || '.webp';
	v_obj8 text := v_shop || '/' || v_a || '/' || v_msg8 || '/' || repeat('8', 64) || '.png';
	v_obj_b text := v_shop || '/' || v_b || '/' || v_msg_b || '/' || repeat('5', 64) || '.png';
	v_obj_c text := v_shop || '/' || v_c || '/' || v_msg_c || '/' || repeat('4', 64) || '.gif';
	v_obj_fresh text := v_shop || '/' || v_a || '/' || v_msg_fresh || '/' || repeat('d', 64) || '.png';
	v_obj_old text := v_shop || '/' || v_a || '/' || v_msg_old || '/' || repeat('e', 64) || '.png';
	v_obj_purged text := v_purged || '/' || v_a || '/' || v_msg_old || '/' || repeat('f', 64) || '.png';
	v_res jsonb;
	v_del jsonb;
	v_claimed jsonb;
	v_id2 uuid;
	v_id8 uuid;
	v_lease_blocked boolean;
begin
	perform pg_temp.mci_exec('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":5000000}'')', v_obj2));
	perform pg_temp.mci_exec('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":4000000}'')', v_obj3));

	perform pg_temp.mci_refused('a',
		format('select public.qorpera_send_member_message($shop, $b, %L, ''too big'', %L::jsonb)',
			v_msg2,
			jsonb_build_array(
				jsonb_build_object('sha256', repeat('2', 64), 'bytes', 5000000, 'mediaType', 'image/jpeg'),
				jsonb_build_object('sha256', repeat('3', 64), 'bytes', 4000000, 'mediaType', 'image/webp')
			)::text),
		'22023', 'total > 8 MiB');

	perform pg_temp.mci_refused('a',
		format('select public.qorpera_send_member_message($shop, $b, %L, ''dup'', %L::jsonb)',
			v_msg2,
			jsonb_build_array(
				jsonb_build_object('sha256', repeat('2', 64), 'bytes', 5000000, 'mediaType', 'image/jpeg'),
				jsonb_build_object('sha256', repeat('2', 64), 'bytes', 5000000, 'mediaType', 'image/jpeg')
			)::text),
		'22023', 'duplicate sha256');

	v_res := pg_temp.mci_call('a',
		format('public.qorpera_send_member_message($shop, $b, %L, ''Look at this'', %L::jsonb)',
			v_msg2,
			jsonb_build_array(jsonb_build_object('sha256', repeat('2', 64), 'bytes', 5000000, 'mediaType', 'image/jpeg'))::text));
	v_id2 := (v_res -> 'message' ->> 'id')::uuid;
	perform pg_temp.mci_assert(
		v_res -> 'message' ->> 'text' = 'Look at this'
			and jsonb_array_length(v_res -> 'message' -> 'images') = 1,
		'text + image message: ' || v_res::text
	);
	perform pg_temp.mci_assert(not pg_temp.mci_can_see('b', v_obj3), 'recipient cannot read unattached file');
	perform pg_temp.mci_exec('a',
		format('delete from storage.objects where bucket_id = ''qorpera-member-chat-images'' and name = %L', v_obj3));
	perform pg_temp.mci_assert(
		not exists (select 1 from storage.objects where bucket_id = 'qorpera-member-chat-images' and name = v_obj3),
		'author can delete unattached file'
	);
	perform pg_temp.mci_assert(pg_temp.mci_can_see('a', v_obj2), 'attached file remains readable');

	perform pg_temp.mci_exec('c',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":250}'')', v_obj_c));
	v_res := pg_temp.mci_call('c',
		format('public.qorpera_send_member_message($shop, $a, %L, '''', %L::jsonb)',
			v_msg_c,
			jsonb_build_array(jsonb_build_object('sha256', repeat('4', 64), 'bytes', 250, 'mediaType', 'image/gif'))::text));
	perform pg_temp.mci_assert(pg_temp.mci_can_see('a', v_obj_c), 'viewer image readable by recipient');

	v_del := pg_temp.mci_call('a', format('public.qorpera_delete_member_message($shop, %L)', v_id2));
	perform pg_temp.mci_assert(
		(v_del -> 'message' ->> 'deleted')::boolean
			and not (v_del -> 'message' ? 'images')
			and not (v_del -> 'message' ? 'text'),
		'deleted image message clears images: ' || v_del::text
	);
	perform pg_temp.mci_assert(
		exists (select 1 from public.qorpera_member_chat_image_deletions where object_name = v_obj2),
		'delete records image for cleanup'
	);
	perform pg_temp.mci_assert(not pg_temp.mci_can_see('b', v_obj2), 'recipient cannot read deleted image');
	perform pg_temp.mci_exec('a',
		format('delete from storage.objects where bucket_id = ''qorpera-member-chat-images'' and name = %L', v_obj2));
	perform pg_temp.mci_assert(
		not exists (select 1 from storage.objects where bucket_id = 'qorpera-member-chat-images' and name = v_obj2),
		'author can delete object after message deletion'
	);

	perform pg_temp.mci_exec('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":300}'')', v_obj8));
	v_res := pg_temp.mci_call('a',
		format('public.qorpera_send_member_message($shop, $b, %L, '''', %L::jsonb)',
			v_msg8,
			jsonb_build_array(jsonb_build_object('sha256', repeat('8', 64), 'bytes', 300, 'mediaType', 'image/png'))::text));
	v_id8 := (v_res -> 'message' ->> 'id')::uuid;
	perform pg_temp.mci_call('a', format('public.qorpera_delete_member_message($shop, %L)', v_id8));

	perform pg_temp.mci_exec('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')', v_obj_fresh));
	perform pg_temp.mci_exec('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')', v_obj_old));
	update storage.objects
	set created_at = clock_timestamp() - interval '2 hours',
		updated_at = clock_timestamp() - interval '2 hours'
	where bucket_id = 'qorpera-member-chat-images'
		and name in (v_obj1, v_obj_old);
	update public.qorpera_member_chat_image_staging
	set staged_at = clock_timestamp() - interval '2 hours'
	where object_name = v_obj_old;

	insert into public.qorpera_profiles (id, name, created_by_user_id)
	values (v_purged::uuid, 'Purged Img Shop', pg_temp.mci_user('a'));
	insert into public.qorpera_profile_members (profile_id, user_id, email, display_name, role, joined_at)
	values
		(v_purged::uuid, pg_temp.mci_user('a'), 'img-ann@example.test', 'Ann', 'owner', statement_timestamp()),
		(v_purged::uuid, pg_temp.mci_user('b'), 'img-bo@example.test', 'Bo', 'contributor', statement_timestamp());
	perform pg_temp.mci_exec('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')', v_obj_purged));
	perform pg_temp.mci_call('a',
		format('public.qorpera_send_member_message(%L, $b, %L, '''', %L::jsonb)',
			v_purged,
			v_msg_old,
			jsonb_build_array(jsonb_build_object('sha256', repeat('f', 64), 'bytes', 100, 'mediaType', 'image/png'))::text));
	delete from public.qorpera_profiles where id = v_purged::uuid;

	perform pg_temp.mci_refused('a', 'select public.qorpera_claim_member_chat_image_gc(100)', '42501', 'member claiming chat image gc');
	perform pg_temp.mci_refused(null, 'select public.qorpera_claim_member_chat_image_gc(100)', '42501', 'anon claiming chat image gc');
	perform pg_temp.mci_refused('a', format('select public.qorpera_complete_member_chat_image_gc(array[%L])', v_obj8), '42501', 'member completing chat image gc');

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	v_claimed := public.qorpera_claim_member_chat_image_gc(100);
	perform pg_temp.mci_assert(
		public.qorpera_claim_member_chat_image_gc(100) = '[]'::jsonb,
		'second claim within lease does not re-offer claimed objects'
	);
	reset role;
	perform set_config('request.jwt.claims', '', true);

	perform pg_temp.mci_assert(
		not exists (select 1 from public.qorpera_member_chat_image_deletions where object_name = v_obj2),
		'gc prunes already-deleted ledger row'
	);
	perform pg_temp.mci_assert(
		v_claimed @> jsonb_build_array(v_obj8, v_obj_old, v_obj_purged)
			and not (v_claimed @> jsonb_build_array(v_obj1))
			and not (v_claimed @> jsonb_build_array(v_obj_fresh)),
		'gc claims deleted, abandoned, and purged images only: ' || v_claimed::text
	);

	perform pg_temp.mci_refused('a',
		format('select public.qorpera_send_member_message($shop, $b, %L, '''', %L::jsonb)',
			v_msg_old,
			jsonb_build_array(jsonb_build_object('sha256', repeat('e', 64), 'bytes', 100, 'mediaType', 'image/png'))::text),
		'P0002', 'send refuses claimed staged object');

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	perform pg_temp.mci_assert(
		public.qorpera_complete_member_chat_image_gc(array[v_obj8]) = 0,
		'complete keeps ledger row while storage object remains'
	);
	reset role;
	perform set_config('request.jwt.claims', '', true);

	delete from storage.objects where bucket_id = 'qorpera-member-chat-images' and name in (v_obj8, v_obj_old, v_obj_purged);
	perform pg_temp.mci_refused('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')', v_obj_old),
		'42501', 'policy refuses re-upload while gc lease is active');
	v_lease_blocked := false;
	begin
		insert into storage.objects (bucket_id, name, metadata)
		values ('qorpera-member-chat-images', v_obj_old, '{"size":100}');
	exception when sqlstate '42501' then
		v_lease_blocked := true;
	end;
	perform pg_temp.mci_assert(v_lease_blocked, 'trigger refuses re-upload while gc lease is active');

	update public.qorpera_member_chat_image_deletions
	set claimed_until = clock_timestamp() - interval '1 second'
	where object_name = v_obj_old;

	perform pg_temp.mci_exec('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')', v_obj_old));
	perform pg_temp.mci_assert(
		not exists (select 1 from public.qorpera_member_chat_image_deletions where object_name = v_obj_old),
		're-upload after lease expiry clears deletion ledger row'
	);
	perform pg_temp.mci_call('a',
		format('public.qorpera_send_member_message($shop, $b, %L, '''', %L::jsonb)',
			v_msg_old,
			jsonb_build_array(jsonb_build_object('sha256', repeat('e', 64), 'bytes', 100, 'mediaType', 'image/png'))::text));

	perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
	set local role service_role;
	perform pg_temp.mci_assert(
		public.qorpera_complete_member_chat_image_gc(array[v_obj8, v_obj_old, v_obj_purged]) = 2,
		'complete removes ledger rows once storage objects are gone'
	);
	reset role;
	perform set_config('request.jwt.claims', '', true);
	perform pg_temp.mci_assert(
		not exists (select 1 from public.qorpera_member_chat_image_deletions where object_name in (v_obj8, v_obj_purged)),
		'completed deletion ledger rows removed'
	);

	perform pg_temp.mci_exec('b',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":180}'')', v_obj_b));
	perform pg_temp.mci_call('b',
		format('public.qorpera_send_member_message($shop, $a, %L, '''', %L::jsonb)',
			v_msg_b,
			jsonb_build_array(jsonb_build_object('sha256', repeat('5', 64), 'bytes', 180, 'mediaType', 'image/png'))::text));
	perform pg_temp.mci_assert(pg_temp.mci_can_see('a', v_obj_b), 'recipient sees Bo''s image before departure');
	perform pg_temp.mci_assert(pg_temp.mci_can_see('b', v_obj1), 'Bo reads Ann''s committed image before departure');

	delete from public.qorpera_profile_members
	where profile_id = '14250000-0000-4000-8000-000000000101'
		and user_id = pg_temp.mci_user('b');
	perform pg_temp.mci_assert(not pg_temp.mci_can_see('b', v_obj1),
		'departed member cannot read image');
	perform pg_temp.mci_assert(not pg_temp.mci_can_see('a', v_obj_b),
		'recipient cannot read departed member''s image');

	insert into public.qorpera_company_deletions (profile_id) values ('14250000-0000-4000-8000-000000000101');
	perform pg_temp.mci_assert(not pg_temp.mci_can_see('a', v_obj_c), 'image unreadable while company is deleting');
	perform pg_temp.mci_refused('a',
		format('insert into storage.objects (bucket_id, name, metadata) values (''qorpera-member-chat-images'', %L, ''{"size":100}'')',
			v_shop || '/' || v_a || '/14250000-0000-4000-8000-0000000000f9/' || repeat('8', 64) || '.png'),
		'42501', 'upload refused while company is deleting');
end $$;

rollback;
