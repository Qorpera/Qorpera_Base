set local lock_timeout = '3s';

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
	'qorpera-member-chat-images',
	'qorpera-member-chat-images',
	false,
	8388608,
	array['image/png', 'image/jpeg', 'image/gif', 'image/webp']
)
on conflict (id) do update
set public = false,
	file_size_limit = excluded.file_size_limit,
	allowed_mime_types = excluded.allowed_mime_types;

alter table public.qorpera_member_messages
	add column images jsonb not null default '[]'::jsonb;

alter table public.qorpera_member_messages
	drop constraint qorpera_member_messages_body;

alter table public.qorpera_member_messages
	add constraint qorpera_member_messages_body check (
		(
			deleted_at is null
			and octet_length(body) <= 16384
			and jsonb_typeof(images) = 'array'
			and jsonb_array_length(images) <= 5
			and (body ~ '[^[:space:]]' or jsonb_array_length(images) > 0)
		)
		or (deleted_at is not null and body = '' and images = '[]'::jsonb)
	);

create function public.qorpera_member_chat_image_ext(p_media_type text)
returns text
language sql
immutable
set search_path = ''
as $$
	select case p_media_type
		when 'image/png' then 'png'
		when 'image/jpeg' then 'jpg'
		when 'image/gif' then 'gif'
		when 'image/webp' then 'webp'
		else null
	end
$$;

create function public.qorpera_member_chat_image_name(
	p_profile_id uuid,
	p_author_user_id uuid,
	p_client_message_id uuid,
	p_sha256 text,
	p_media_type text
)
returns text
language sql
immutable
set search_path = ''
as $$
	select case
		when p_profile_id is not null
			and p_author_user_id is not null
			and p_client_message_id is not null
			and p_sha256 ~ '^[0-9a-f]{64}$'
			and public.qorpera_member_chat_image_ext(p_media_type) is not null
		then p_profile_id::text || '/' || p_author_user_id::text || '/' || p_client_message_id::text
			|| '/' || p_sha256 || '.' || public.qorpera_member_chat_image_ext(p_media_type)
		else null
	end
$$;

create function public.qorpera_member_chat_images_normalized(
	p_profile_id uuid,
	p_author_user_id uuid,
	p_client_message_id uuid,
	p_images jsonb
)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
	c_keys constant text[] := array['sha256', 'bytes', 'mediaType'];
	v_total bigint;
	v_distinct integer;
begin
	if p_images is null or p_images = '[]'::jsonb then
		return '[]'::jsonb;
	end if;
	if p_profile_id is null
		or p_author_user_id is null
		or p_client_message_id is null
		or jsonb_typeof(p_images) is distinct from 'array'
		or jsonb_array_length(p_images) not between 1 and 5
	then
		return null;
	end if;
	if exists (
		select 1
		from jsonb_array_elements(p_images) as entry(item)
		where jsonb_typeof(item) is distinct from 'object'
			or not (item ?& c_keys)
			or item - c_keys <> '{}'::jsonb
			or jsonb_typeof(item -> 'sha256') is distinct from 'string'
			or item ->> 'sha256' !~ '^[0-9a-f]{64}$'
			or jsonb_typeof(item -> 'bytes') is distinct from 'number'
			or item ->> 'bytes' !~ '^[1-9][0-9]{0,6}$'
			or jsonb_typeof(item -> 'mediaType') is distinct from 'string'
			or public.qorpera_member_chat_image_ext(item ->> 'mediaType') is null
	) then
		return null;
	end if;
	if exists (
		select 1
		from jsonb_array_elements(p_images) as entry(item)
		where (item ->> 'bytes')::bigint not between 1 and 8388608
	) then
		return null;
	end if;
	select sum((item ->> 'bytes')::bigint), count(distinct item ->> 'sha256')::integer
	into v_total, v_distinct
	from jsonb_array_elements(p_images) as entry(item);
	if v_total is null or v_total > 8388608 or v_distinct <> jsonb_array_length(p_images) then
		return null;
	end if;
	return (
		select jsonb_agg(jsonb_build_object(
				'objectName', public.qorpera_member_chat_image_name(
					p_profile_id,
					p_author_user_id,
					p_client_message_id,
					i.value ->> 'sha256',
					i.value ->> 'mediaType'
				),
				'sha256', i.value ->> 'sha256',
				'bytes', (i.value ->> 'bytes')::bigint,
				'mediaType', i.value ->> 'mediaType'
			) order by i.n)
		from jsonb_array_elements(p_images) with ordinality as i(value, n)
	);
end $$;

drop function public.qorpera_send_member_message(uuid, uuid, uuid, text);
drop function public.qorpera_member_message_json(uuid, bigint, uuid, timestamptz, timestamptz, text, uuid);

create table public.qorpera_member_chat_image_deletions (
	object_name text primary key check (
		object_name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}\.(png|jpg|gif|webp)$'
	),
	profile_id uuid not null,
	requested_at timestamptz not null default clock_timestamp(),
	claimed_until timestamptz
);

create index qorpera_member_chat_image_deletions_requested
	on public.qorpera_member_chat_image_deletions (requested_at, object_name);

alter table public.qorpera_member_chat_image_deletions enable row level security;
revoke all on public.qorpera_member_chat_image_deletions from public, anon, authenticated, service_role, qorpera_secret_broker;

create table public.qorpera_member_chat_image_staging (
	object_name text primary key check (
		object_name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}\.(png|jpg|gif|webp)$'
	),
	profile_id uuid not null,
	author_user_id uuid not null,
	client_message_id uuid not null,
	staged_at timestamptz not null default clock_timestamp()
);

create index qorpera_member_chat_image_staging_author
	on public.qorpera_member_chat_image_staging (profile_id, author_user_id);

create index qorpera_member_chat_image_staging_message
	on public.qorpera_member_chat_image_staging (profile_id, author_user_id, client_message_id);

create index qorpera_member_chat_image_staging_age
	on public.qorpera_member_chat_image_staging (staged_at, object_name);

alter table public.qorpera_member_chat_image_staging enable row level security;
revoke all on public.qorpera_member_chat_image_staging from public, anon, authenticated, service_role, qorpera_secret_broker;

create function public.qorpera_member_message_json(
	p_id uuid,
	p_seq bigint,
	p_author_user_id uuid,
	p_created_at timestamptz,
	p_deleted_at timestamptz,
	p_body text,
	p_client_message_id uuid,
	p_images jsonb default '[]'::jsonb
)
returns jsonb
language sql
immutable
set search_path = ''
as $$
	select jsonb_build_object(
			'id', p_id,
			'seq', p_seq,
			'authorUserId', p_author_user_id,
			'createdAt', p_created_at
		)
		|| case
			when p_deleted_at is not null then jsonb_build_object('deleted', true)
			else (case when p_body <> '' then jsonb_build_object('text', p_body) else '{}'::jsonb end)
				|| (case
					when jsonb_typeof(p_images) = 'array' and jsonb_array_length(p_images) > 0
					then jsonb_build_object('images', p_images)
					else '{}'::jsonb
				end)
		end
		|| case
			when p_client_message_id is null then '{}'::jsonb
			else jsonb_build_object('clientMessageId', p_client_message_id)
		end
$$;

create function public.qorpera_can_upload_member_chat_image(p_object_name text)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
	v_profile_id uuid;
	v_author uuid;
	v_client_id uuid;
	v_author_prefix text;
	v_prefix text;
	v_count integer;
	v_staged integer;
begin
	if auth.role() is distinct from 'authenticated'
		or auth.uid() is null
		or p_object_name is null
		or p_object_name !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}\.(png|jpg|gif|webp)$'
	then
		return false;
	end if;
	v_profile_id := split_part(p_object_name, '/', 1)::uuid;
	v_author := split_part(p_object_name, '/', 2)::uuid;
	v_client_id := split_part(p_object_name, '/', 3)::uuid;
	if v_author <> auth.uid() or public.qorpera_member_role(v_profile_id) is null then
		return false;
	end if;
	v_author_prefix := v_profile_id::text || '/' || v_author::text;
	v_prefix := v_author_prefix || '/' || v_client_id::text;
	perform pg_advisory_xact_lock(hashtextextended('qorpera-member-chat-images-author:' || v_author_prefix, 0));
	perform pg_advisory_xact_lock(hashtextextended('qorpera-member-chat-images:' || v_prefix, 0));
	if exists (
		select 1
		from public.qorpera_member_messages as m
		where m.profile_id = v_profile_id
			and m.author_user_id = v_author
			and m.client_message_id = v_client_id
	) then
		return false;
	end if;
	if exists (
		select 1
		from public.qorpera_member_chat_image_deletions as d
		where d.object_name = p_object_name
			and d.claimed_until > clock_timestamp()
	) then
		return false;
	end if;
	select count(*)::integer into v_count
	from storage.objects as o
	where o.bucket_id = 'qorpera-member-chat-images'
		and o.name like v_prefix || '/%'
		and o.name <> p_object_name;
	if v_count >= 5 then
		return false;
	end if;
	select count(*)::integer into v_staged
	from (
		select 1
		from public.qorpera_member_chat_image_staging as s
		where s.profile_id = v_profile_id
			and s.author_user_id = v_author
			and s.object_name <> p_object_name
		limit 20
	) as staged;
	return v_staged < 20;
end $$;

create function public.qorpera_can_read_member_chat_image(p_object_name text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
	v_profile_id uuid;
	v_author uuid;
	v_client_id uuid;
	v_message public.qorpera_member_messages%rowtype;
begin
	if auth.role() is distinct from 'authenticated'
		or auth.uid() is null
		or p_object_name is null
		or p_object_name !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}\.(png|jpg|gif|webp)$'
	then
		return false;
	end if;
	v_profile_id := split_part(p_object_name, '/', 1)::uuid;
	v_author := split_part(p_object_name, '/', 2)::uuid;
	v_client_id := split_part(p_object_name, '/', 3)::uuid;
	if public.qorpera_member_role(v_profile_id) is null then
		return false;
	end if;
	if v_author = auth.uid() then
		return true;
	end if;
	select * into v_message
	from public.qorpera_member_messages as m
	where m.profile_id = v_profile_id
		and m.author_user_id = v_author
		and m.client_message_id = v_client_id;
	if not found then
		return false;
	end if;
	return v_message.deleted_at is null
		and auth.uid() in (v_message.user_low, v_message.user_high)
		and exists (
			select 1
			from public.qorpera_profile_members as pm
			where pm.profile_id = v_profile_id
				and pm.user_id = case when v_message.user_low = auth.uid() then v_message.user_high else v_message.user_low end
		)
		and exists (
			select 1
			from jsonb_array_elements(v_message.images) as i
			where i.value ->> 'objectName' = p_object_name
		);
end $$;

create function public.qorpera_can_delete_member_chat_image(p_object_name text)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
	v_profile_id uuid;
	v_author uuid;
	v_client_id uuid;
begin
	if auth.role() is distinct from 'authenticated'
		or auth.uid() is null
		or p_object_name is null
		or p_object_name !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}\.(png|jpg|gif|webp)$'
	then
		return false;
	end if;
	v_profile_id := split_part(p_object_name, '/', 1)::uuid;
	v_author := split_part(p_object_name, '/', 2)::uuid;
	v_client_id := split_part(p_object_name, '/', 3)::uuid;
	if v_author <> auth.uid() or public.qorpera_member_role(v_profile_id) is null then
		return false;
	end if;
	perform pg_advisory_xact_lock(hashtextextended('qorpera-member-chat-images:' || left(p_object_name, 110), 0));
	return not exists (
		select 1
		from public.qorpera_member_messages as m
		where m.profile_id = v_profile_id
			and m.author_user_id = v_author
			and m.client_message_id = v_client_id
			and m.deleted_at is null
			and exists (
				select 1
				from jsonb_array_elements(m.images) as i
				where i.value ->> 'objectName' = p_object_name
			)
	);
end $$;

create function public.qorpera_guard_member_chat_image_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_profile_id uuid;
	v_author uuid;
	v_client_id uuid;
	v_author_prefix text;
	v_prefix text;
	v_count integer;
	v_staged integer;
begin
	if tg_op = 'UPDATE'
		and old.bucket_id = 'qorpera-member-chat-images'
		and (new.bucket_id <> 'qorpera-member-chat-images' or old.name <> new.name)
	then
		delete from public.qorpera_member_chat_image_staging
		where object_name = old.name;
	end if;
	if new.bucket_id <> 'qorpera-member-chat-images'
		or new.name !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}\.(png|jpg|gif|webp)$'
	then
		return new;
	end if;
	v_profile_id := split_part(new.name, '/', 1)::uuid;
	v_author := split_part(new.name, '/', 2)::uuid;
	v_client_id := split_part(new.name, '/', 3)::uuid;
	v_author_prefix := v_profile_id::text || '/' || v_author::text;
	v_prefix := v_author_prefix || '/' || v_client_id::text;
	perform pg_advisory_xact_lock(hashtextextended('qorpera-member-chat-images-author:' || v_author_prefix, 0));
	perform pg_advisory_xact_lock(hashtextextended('qorpera-member-chat-images:' || v_prefix, 0));
	if exists (
		select 1
		from public.qorpera_member_messages as m
		where m.profile_id = v_profile_id
			and m.author_user_id = v_author
			and m.client_message_id = v_client_id
	) then
		raise exception 'member chat message attachments cannot change' using errcode = '42501';
	end if;
	select count(*)::integer into v_count
	from storage.objects as o
	where o.bucket_id = 'qorpera-member-chat-images'
		and o.name like v_prefix || '/%'
		and o.name <> new.name
		and not (tg_op = 'UPDATE' and old.bucket_id = 'qorpera-member-chat-images' and o.name = old.name);
	if v_count >= 5 then
		raise exception 'a member chat message holds five images at most' using errcode = '42501';
	end if;
	select count(*)::integer into v_staged
	from (
		select 1
		from public.qorpera_member_chat_image_staging as s
		where s.profile_id = v_profile_id
			and s.author_user_id = v_author
			and s.object_name <> new.name
			and not (tg_op = 'UPDATE' and old.bucket_id = 'qorpera-member-chat-images' and s.object_name = old.name)
		limit 20
	) as staged;
	if v_staged >= 20 then
		raise exception 'too many staged member chat images' using errcode = '42501';
	end if;
	if exists (
		select 1
		from public.qorpera_member_chat_image_deletions as d
		where d.object_name = new.name
			and d.claimed_until > clock_timestamp()
	) then
		raise exception 'member chat image removal in progress' using errcode = '42501';
	end if;
	delete from public.qorpera_member_chat_image_deletions
	where object_name = new.name;
	insert into public.qorpera_member_chat_image_staging
		(object_name, profile_id, author_user_id, client_message_id, staged_at)
	values (new.name, v_profile_id, v_author, v_client_id, clock_timestamp())
	on conflict (object_name) do update
	set staged_at = excluded.staged_at;
	return new;
end $$;

create trigger qorpera_guard_member_chat_image_insert
before insert or update of bucket_id, name on storage.objects
for each row execute function public.qorpera_guard_member_chat_image_insert();

create function public.qorpera_cleanup_member_chat_image_staging()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
	if old.bucket_id = 'qorpera-member-chat-images' then
		delete from public.qorpera_member_chat_image_staging
		where object_name = old.name;
	end if;
	return old;
end $$;

create trigger qorpera_cleanup_member_chat_image_staging
after delete on storage.objects
for each row execute function public.qorpera_cleanup_member_chat_image_staging();

create function public.qorpera_capture_purged_member_chat_images()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
	delete from public.qorpera_member_chat_image_staging
	where profile_id = old.id;
	insert into public.qorpera_member_chat_image_deletions (object_name, profile_id)
	select o.name, old.id
	from storage.objects as o
	where o.bucket_id = 'qorpera-member-chat-images'
		and o.name like old.id::text || '/%'
		and o.name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}\.(png|jpg|gif|webp)$'
	on conflict do nothing;
	return old;
end $$;

create trigger qorpera_capture_purged_member_chat_images
before delete on public.qorpera_profiles
for each row execute function public.qorpera_capture_purged_member_chat_images();

create policy qorpera_member_chat_images_insert
	on storage.objects
	for insert
	to authenticated
	with check (
		bucket_id = 'qorpera-member-chat-images'
		and case
			when name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}\.(png|jpg|gif|webp)$'
				then public.qorpera_can_upload_member_chat_image(name)
			else false
		end
	);

create policy qorpera_member_chat_images_read
	on storage.objects
	for select
	to authenticated
	using (
		bucket_id = 'qorpera-member-chat-images'
		and case
			when name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}\.(png|jpg|gif|webp)$'
				then public.qorpera_can_read_member_chat_image(name)
			else false
		end
	);

create policy qorpera_member_chat_images_delete
	on storage.objects
	for delete
	to authenticated
	using (
		bucket_id = 'qorpera-member-chat-images'
		and case
			when name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}\.(png|jpg|gif|webp)$'
				then public.qorpera_can_delete_member_chat_image(name)
			else false
		end
	);

create or replace function public.qorpera_list_member_chats(p_profile_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
	v_user uuid := auth.uid();
begin
	if auth.role() is distinct from 'authenticated' or v_user is null
		or public.qorpera_member_role(p_profile_id) is null then
		raise exception 'Member chats unavailable' using errcode = '42501';
	end if;
	return jsonb_build_object('schema', 'qorpera.member-chats/v1', 'placing', true, 'chats', coalesce((
		select jsonb_agg(jsonb_build_object(
					'userId', other.user_id,
					'lastSeenAt', coalesce(presence.last_seen_at, account.last_sign_in_at),
					'unread', waiting.count,
					'readSeq', coalesce(mine.read_seq, 0),
					'theirReadSeq', coalesce(theirs.read_seq, 0),
					'last', latest.message,
					'hidden', coalesce(placed.hidden, false))
				|| case when placed.user_id is null then '{}'::jsonb
					else jsonb_build_object('place', jsonb_strip_nulls(jsonb_build_object(
						'zone', placed.zone, 'sectionId', placed.section_id, 'after', placed.after_item_id,
						'rank', placed.rank))) end
			order by other.joined_at, other.user_id)
		from public.qorpera_profile_members as other
		left join auth.users as account on account.id = other.user_id
		left join public.qorpera_account_presence as presence on presence.user_id = other.user_id
		left join public.qorpera_member_message_reads as mine
			on mine.profile_id = p_profile_id and mine.user_id = v_user and mine.other_user_id = other.user_id
		left join public.qorpera_member_message_reads as theirs
			on theirs.profile_id = p_profile_id and theirs.user_id = other.user_id and theirs.other_user_id = v_user
		left join public.qorpera_member_sidebar_contacts as placed
			on placed.profile_id = p_profile_id and placed.user_id = v_user and placed.other_user_id = other.user_id
		cross join lateral (
			select count(*)::integer as count
			from (
				select 1
				from public.qorpera_member_messages as message
				where message.profile_id = p_profile_id
					and message.user_low = least(v_user, other.user_id)
					and message.user_high = greatest(v_user, other.user_id)
					and message.seq > coalesce(mine.read_seq, 0)
					and message.author_user_id = other.user_id
					and message.deleted_at is null
				limit 100
			) as unread
		) as waiting
		left join lateral (
			select public.qorpera_member_message_json(message.id, message.seq, message.author_user_id,
				message.created_at, message.deleted_at, left(message.body, 280), null, message.images) as message
			from public.qorpera_member_messages as message
			where message.profile_id = p_profile_id
				and message.user_low = least(v_user, other.user_id)
				and message.user_high = greatest(v_user, other.user_id)
			order by message.seq desc
			limit 1
		) as latest on true
		where other.profile_id = p_profile_id and other.user_id <> v_user), '[]'::jsonb));
end $$;

create or replace function public.qorpera_read_member_chat(
	p_profile_id uuid,
	p_user_id uuid,
	p_before_seq bigint default null,
	p_limit integer default 50
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
	v_user uuid := auth.uid();
	v_low uuid;
	v_high uuid;
	v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 200);
	v_messages jsonb;
	v_more boolean;
begin
	select pair.user_low, pair.user_high into v_low, v_high
	from public.qorpera_member_chat_pair(p_profile_id, p_user_id) as pair;
	select coalesce(jsonb_agg(public.qorpera_member_message_json(page.id, page.seq, page.author_user_id,
				page.created_at, page.deleted_at, page.body,
				case when page.author_user_id = v_user then page.client_message_id end,
				page.images) order by page.seq)
			filter (where page.position <= v_limit), '[]'::jsonb),
		coalesce(bool_or(page.position > v_limit), false)
	into v_messages, v_more
	from (
		select message.id, message.seq, message.author_user_id, message.created_at, message.deleted_at, message.body,
			message.client_message_id, message.images, row_number() over (order by message.seq desc) as position
		from public.qorpera_member_messages as message
		where message.profile_id = p_profile_id and message.user_low = v_low and message.user_high = v_high
			and (p_before_seq is null or message.seq < p_before_seq)
		order by message.seq desc
		limit v_limit + 1
	) as page;
	return jsonb_build_object('schema', 'qorpera.member-chat/v1', 'userId', p_user_id, 'messages', v_messages,
		'hasMore', v_more,
		'readSeq', coalesce((select reads.read_seq from public.qorpera_member_message_reads as reads
			where reads.profile_id = p_profile_id and reads.user_id = v_user and reads.other_user_id = p_user_id), 0),
		'theirReadSeq', coalesce((select reads.read_seq from public.qorpera_member_message_reads as reads
			where reads.profile_id = p_profile_id and reads.user_id = p_user_id and reads.other_user_id = v_user), 0));
end $$;

create function public.qorpera_send_member_message(
	p_profile_id uuid,
	p_user_id uuid,
	p_client_message_id uuid,
	p_text text,
	p_images jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_user uuid := auth.uid();
	v_low uuid;
	v_high uuid;
	v_body text;
	v_images jsonb;
	v_message public.qorpera_member_messages%rowtype;
begin
	select pair.user_low, pair.user_high into v_low, v_high
	from public.qorpera_member_chat_pair(p_profile_id, p_user_id) as pair;
	v_body := case when p_text is not null and p_text ~ '[^[:space:]]' then p_text else '' end;
	v_images := public.qorpera_member_chat_images_normalized(p_profile_id, v_user, p_client_message_id, p_images);
	if p_client_message_id is null
		or octet_length(v_body) > 16384
		or v_images is null
		or (v_body = '' and jsonb_array_length(v_images) = 0)
	then
		raise exception 'Message is invalid' using errcode = '22023';
	end if;
	perform pg_advisory_xact_lock(hashtextextended(
		'qorpera.member-chat:' || p_profile_id::text || ':' || v_low::text || ':' || v_high::text, 0));
	if jsonb_array_length(v_images) > 0 then
		perform pg_advisory_xact_lock(hashtextextended(
			'qorpera-member-chat-images:' || p_profile_id::text || '/' || v_user::text || '/' || p_client_message_id::text, 0));
	end if;
	select * into v_message
	from public.qorpera_member_messages as message
	where message.profile_id = p_profile_id
		and message.author_user_id = v_user
		and message.client_message_id = p_client_message_id;
	if found then
		if v_message.user_low <> v_low
			or v_message.user_high <> v_high
			or (v_message.deleted_at is null and (v_message.body <> v_body or v_message.images <> v_images))
		then
			raise exception 'Message id is bound to different content' using errcode = '23505';
		end if;
	else
		if jsonb_array_length(v_images) > 0 and exists (
			select 1
			from jsonb_array_elements(v_images) as i(value)
			where not exists (
				select 1
				from storage.objects as object
				where object.bucket_id = 'qorpera-member-chat-images'
					and object.name = i.value ->> 'objectName'
					and not exists (
						select 1
						from public.qorpera_member_chat_image_deletions as d
						where d.object_name = object.name
					)
					and (
						object.metadata ->> 'size' is null
						or (
							object.metadata ->> 'size' ~ '^[0-9]+$'
							and (object.metadata ->> 'size')::bigint = (i.value ->> 'bytes')::bigint
						)
					)
			)
		) then
			raise exception 'Upload images before sending' using errcode = 'P0002';
		end if;
		insert into public.qorpera_member_messages
			(profile_id, user_low, user_high, author_user_id, client_message_id, body, images)
		values (p_profile_id, v_low, v_high, v_user, p_client_message_id, v_body, v_images)
		returning * into v_message;
		if jsonb_array_length(v_images) > 0 then
			delete from public.qorpera_member_chat_image_staging as s
			where s.profile_id = p_profile_id
				and s.author_user_id = v_user
				and s.client_message_id = p_client_message_id
				and exists (
					select 1
					from jsonb_array_elements(v_images) as i(value)
					where i.value ->> 'objectName' = s.object_name
				);
		end if;
	end if;
	return jsonb_build_object(
		'schema', 'qorpera.member-message/v1',
		'userId', p_user_id,
		'message', public.qorpera_member_message_json(
			v_message.id,
			v_message.seq,
			v_message.author_user_id,
			v_message.created_at,
			v_message.deleted_at,
			v_message.body,
			v_message.client_message_id,
			v_message.images
		)
	);
end $$;

create or replace function public.qorpera_delete_member_message(p_profile_id uuid, p_message_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_user uuid := auth.uid();
	v_message public.qorpera_member_messages%rowtype;
begin
	if auth.role() is distinct from 'authenticated' or v_user is null
		or public.qorpera_member_role(p_profile_id) is null then
		raise exception 'Member chat unavailable' using errcode = '42501';
	end if;
	select * into v_message
	from public.qorpera_member_messages as message
	where message.id = p_message_id and message.profile_id = p_profile_id and message.author_user_id = v_user
	for update;
	if not found then
		raise exception 'Member chat unavailable' using errcode = '42501';
	end if;
	if v_message.deleted_at is null then
		if jsonb_typeof(v_message.images) = 'array' and jsonb_array_length(v_message.images) > 0 then
			insert into public.qorpera_member_chat_image_deletions (object_name, profile_id)
			select i.value ->> 'objectName', p_profile_id
			from jsonb_array_elements(v_message.images) as i
			where i.value ->> 'objectName' is not null
			on conflict do nothing;
		end if;
		update public.qorpera_member_messages as message
		set deleted_at = clock_timestamp(), body = '', images = '[]'::jsonb
		where message.id = v_message.id
		returning * into v_message;
	end if;
	return jsonb_build_object(
		'schema', 'qorpera.member-message/v1',
		'userId', case when v_message.user_low = v_user then v_message.user_high else v_message.user_low end,
		'message', public.qorpera_member_message_json(
			v_message.id,
			v_message.seq,
			v_message.author_user_id,
			v_message.created_at,
			v_message.deleted_at,
			v_message.body,
			v_message.client_message_id,
			v_message.images
		)
	);
end $$;

create function public.qorpera_claim_member_chat_image_gc(p_limit integer default 100)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_staged record;
	v_still_staged boolean;
	v_attached boolean;
	v_exists boolean;
	v_objects jsonb;
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Member chat image cleanup requires the service role' using errcode = '42501';
	end if;
	if p_limit is null or p_limit not between 1 and 100 then
		raise exception 'Invalid member chat image cleanup limit' using errcode = '22023';
	end if;
	delete from public.qorpera_member_chat_image_deletions as d
	where d.object_name in (
		select d2.object_name
		from public.qorpera_member_chat_image_deletions as d2
		where (d2.claimed_until is null or d2.claimed_until <= clock_timestamp())
			and not exists (
				select 1
				from storage.objects as o
				where o.bucket_id = 'qorpera-member-chat-images'
					and o.name = d2.object_name
			)
		order by d2.requested_at, d2.object_name
		limit p_limit
	);
	for v_staged in
		select s.object_name, s.profile_id, s.author_user_id, s.client_message_id
		from public.qorpera_member_chat_image_staging as s
		where s.staged_at < clock_timestamp() - interval '1 hour'
		order by s.staged_at, s.object_name
		limit p_limit
	loop
		if not pg_try_advisory_xact_lock(hashtextextended(
			'qorpera-member-chat-images:' || v_staged.profile_id::text || '/' || v_staged.author_user_id::text || '/' || v_staged.client_message_id::text, 0))
		then
			continue;
		end if;
		select exists (
			select 1
			from public.qorpera_member_chat_image_staging as s
			where s.object_name = v_staged.object_name
				and s.staged_at < clock_timestamp() - interval '1 hour'
		) into v_still_staged;
		if not v_still_staged then
			continue;
		end if;
		select exists (
			select 1
			from public.qorpera_member_messages as m
			where m.profile_id = v_staged.profile_id
				and m.author_user_id = v_staged.author_user_id
				and m.client_message_id = v_staged.client_message_id
				and m.deleted_at is null
				and exists (
					select 1
					from jsonb_array_elements(m.images) as i
					where i.value ->> 'objectName' = v_staged.object_name
				)
		) into v_attached;
		if not v_attached then
			select exists (
				select 1
				from storage.objects as o
				where o.bucket_id = 'qorpera-member-chat-images'
					and o.name = v_staged.object_name
			) into v_exists;
			if v_exists then
				insert into public.qorpera_member_chat_image_deletions (object_name, profile_id)
				values (v_staged.object_name, v_staged.profile_id)
				on conflict do nothing;
			end if;
		end if;
		delete from public.qorpera_member_chat_image_staging
		where object_name = v_staged.object_name;
	end loop;
	with picked as (
		update public.qorpera_member_chat_image_deletions as d
		set claimed_until = clock_timestamp() + interval '5 minutes'
		where d.object_name in (
			select d2.object_name
			from public.qorpera_member_chat_image_deletions as d2
			where (d2.claimed_until is null or d2.claimed_until <= clock_timestamp())
				and exists (
					select 1
					from storage.objects as o
					where o.bucket_id = 'qorpera-member-chat-images'
						and o.name = d2.object_name
				)
			order by d2.requested_at, d2.object_name
			limit p_limit
			for update of d2 skip locked
		)
		returning d.object_name
	)
	select coalesce(jsonb_agg(picked.object_name order by picked.object_name), '[]'::jsonb)
	into v_objects
	from picked;
	return v_objects;
end $$;

create function public.qorpera_complete_member_chat_image_gc(p_object_names text[])
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
	v_count integer;
begin
	if auth.role() is distinct from 'service_role' then
		raise exception 'Member chat image cleanup requires the service role' using errcode = '42501';
	end if;
	if p_object_names is null or coalesce(array_length(p_object_names, 1), 0) > 100 then
		raise exception 'Invalid member chat image cleanup list' using errcode = '22023';
	end if;
	delete from public.qorpera_member_chat_image_deletions as d
	where d.object_name = any(p_object_names)
		and not exists (
			select 1
			from storage.objects as o
			where o.bucket_id = 'qorpera-member-chat-images'
				and o.name = d.object_name
		);
	get diagnostics v_count = row_count;
	return v_count;
end $$;

revoke all on function public.qorpera_member_chat_image_ext(text),
	public.qorpera_member_chat_image_name(uuid, uuid, uuid, text, text),
	public.qorpera_member_chat_images_normalized(uuid, uuid, uuid, jsonb),
	public.qorpera_member_message_json(uuid, bigint, uuid, timestamptz, timestamptz, text, uuid, jsonb),
	public.qorpera_guard_member_chat_image_insert(),
	public.qorpera_cleanup_member_chat_image_staging(),
	public.qorpera_capture_purged_member_chat_images()
	from public, anon, authenticated, service_role, qorpera_secret_broker;

revoke all on function public.qorpera_claim_member_chat_image_gc(integer),
	public.qorpera_complete_member_chat_image_gc(text[])
	from public, anon, authenticated, qorpera_secret_broker;

grant execute on function public.qorpera_claim_member_chat_image_gc(integer),
	public.qorpera_complete_member_chat_image_gc(text[])
	to service_role;

revoke all on function public.qorpera_can_upload_member_chat_image(text),
	public.qorpera_can_read_member_chat_image(text),
	public.qorpera_can_delete_member_chat_image(text),
	public.qorpera_send_member_message(uuid, uuid, uuid, text, jsonb)
	from public, anon, authenticated, service_role, qorpera_secret_broker;

grant execute on function public.qorpera_can_upload_member_chat_image(text),
	public.qorpera_can_read_member_chat_image(text),
	public.qorpera_can_delete_member_chat_image(text),
	public.qorpera_send_member_message(uuid, uuid, uuid, text, jsonb)
	to authenticated;
