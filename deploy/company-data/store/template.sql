revoke all on schema public from public;
revoke all on database qorpera_company_template from public;

create schema qorpera_data;
grant usage on schema qorpera_data to public;

create schema qorpera_ext;
revoke all on schema qorpera_ext from public;
grant usage on schema qorpera_ext to public;

create extension pgcrypto schema qorpera_ext;
create extension pg_trgm schema qorpera_ext;
create extension citext schema qorpera_ext;
create extension btree_gin schema qorpera_ext;
create extension btree_gist schema qorpera_ext;
create extension unaccent schema qorpera_ext;
create extension fuzzystrmatch schema qorpera_ext;
create extension ltree schema qorpera_ext;
create extension "uuid-ossp" schema qorpera_ext;
create extension tablefunc schema qorpera_ext;

do $$
begin
	if exists (select 1 from pg_catalog.pg_available_extensions where name = 'vector') then
		create extension if not exists vector schema qorpera_ext;
	end if;
end $$;

create table qorpera_data.databases (
	name text primary key check (name ~ '^[a-z][a-z0-9_]{0,39}$'),
	n integer generated always as identity unique,
	made_at timestamptz not null default now()
);

create table qorpera_data.steps (
	database text not null references qorpera_data.databases(name) on delete cascade,
	name text not null check (name ~ '^[0-9]{3}-[a-z0-9]+(-[a-z0-9]+)*$'),
	sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
	applied_at timestamptz not null default now(),
	primary key (database, name)
);

create table qorpera_data.texts (
	sha256 text primary key check (sha256 ~ '^[0-9a-f]{64}$'),
	text text not null check (octet_length(text) <= 262144),
	kept_at timestamptz not null default now()
);

create table qorpera_data.step_effects (
	txid bigint not null default txid_current(),
	kind text not null,
	object text not null,
	rows bigint
);
create index on qorpera_data.step_effects (txid);

create table qorpera_data.sealed (
	txid bigint primary key default txid_current(),
	sealed_at timestamptz not null default now()
);

grant select on qorpera_data.databases, qorpera_data.steps to qorpera_data_keeper;
grant select, insert, update, delete on qorpera_data.databases, qorpera_data.steps to qorpera_data_admin;
grant select, insert on qorpera_data.texts to qorpera_data_keeper;

create function qorpera_data.changed() returns trigger language plpgsql security definer set search_path = '' as $$
begin
	perform pg_notify('qorpera_data', tg_table_schema || '.' || tg_table_name);
	return null;
end $$;

-- WHY: Delete row counts are only recorded for folder owner sessions (_o<n>) during apply steps; writer DML deletes are committed and unread.
create function qorpera_data.rows_gone() returns trigger language plpgsql security definer set search_path = '' as $$
declare v_rows bigint;
begin
	if tg_op = 'TRUNCATE' then
		if exists (select 1 from qorpera_data.sealed s where s.txid = txid_current()) then
			raise exception 'A step may not destroy data after it was checked: % was emptied', tg_table_schema || '.' || tg_table_name;
		end if;
		insert into qorpera_data.step_effects (kind, object) values ('emptied table', tg_table_schema || '.' || tg_table_name);
	elsif session_user::text ~ '^c_[0-9a-f]{32}_o[0-9]+$' then
		select count(*) into v_rows from gone;
		if v_rows > 0 and exists (select 1 from qorpera_data.sealed s where s.txid = txid_current()) then
			raise exception 'A step may not destroy data after it was checked: rows of % were deleted', tg_table_schema || '.' || tg_table_name;
		end if;
		if v_rows > 0 then
			insert into qorpera_data.step_effects (kind, object, rows)
			values ('deleted rows', tg_table_schema || '.' || tg_table_name, v_rows);
		end if;
	end if;
	return null;
end $$;

create table qorpera_data.row_changes (
	txid bigint not null default txid_current(),
	seq bigint generated always as identity primary key,
	schema text not null,
	relation text not null,
	op text not null check (op in ('add', 'change', 'remove')),
	key jsonb,
	before jsonb,
	after jsonb,
	rows bigint not null check (rows > 0),
	bytes bigint not null check (bytes >= 0)
);
create index row_changes_txid_seq_idx on qorpera_data.row_changes (txid, seq);
create index row_changes_schema_seq_idx on qorpera_data.row_changes (schema, seq);

create table qorpera_data.change_log (
	txid bigint primary key,
	at timestamptz not null default now(),
	by_kind text not null check (by_kind in ('member', 'agent', 'machine', 'step', 'public', 'hook')),
	by_id text,
	via text
);
create index change_log_at_idx on qorpera_data.change_log (at);

create table qorpera_data.record_limit (
	only_row boolean primary key default true check (only_row),
	bytes bigint not null check (bytes > 0)
);
insert into qorpera_data.record_limit (bytes) values (104857600);

create table qorpera_data.record_bytes (
	pid integer primary key,
	bytes bigint not null
);

create table qorpera_data.table_meta (
	relid oid primary key,
	key_cols text[],
	other_cols text[] not null
);

revoke all on qorpera_data.row_changes, qorpera_data.change_log, qorpera_data.record_limit, qorpera_data.record_bytes, qorpera_data.table_meta from public;
grant select on qorpera_data.row_changes to qorpera_data_keeper;
grant select, insert, delete on qorpera_data.change_log to qorpera_data_keeper;
grant select, insert, update, delete on qorpera_data.row_changes, qorpera_data.record_bytes to qorpera_data_recorder;
grant select on qorpera_data.record_limit, qorpera_data.change_log, qorpera_data.table_meta to qorpera_data_recorder;

create function qorpera_data.refresh_table_meta(p_relid oid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_rel record;
begin
	for v_rel in
		with recursive tree(relid) as (
			select p_relid
			union
			select inh.inhrelid
			from pg_catalog.pg_inherits inh
			join tree t on t.relid = inh.inhparent
		)
		select c.oid as relid
		from tree t
		join pg_catalog.pg_class c on c.oid = t.relid
		where c.relkind in ('r', 'p') and c.relpersistence = 'p'
			and c.relnamespace <> 'qorpera_data'::regnamespace
	loop
		insert into qorpera_data.table_meta (relid, key_cols, other_cols)
		select v_rel.relid,
			array_agg(a.attname::text order by k.n) filter (where k.n is not null),
			coalesce(array_agg(a.attname::text) filter (where k.n is null), '{}')
		from pg_catalog.pg_attribute a
		left join pg_catalog.pg_index i on i.indrelid = a.attrelid and i.indisprimary
		left join lateral unnest(i.indkey::int2[]) with ordinality k(attnum, n) on k.attnum = a.attnum
		where a.attrelid = v_rel.relid and a.attnum > 0 and not a.attisdropped
		on conflict (relid) do update
			set key_cols = excluded.key_cols, other_cols = excluded.other_cols;
	end loop;
end $$;
revoke all on function qorpera_data.refresh_table_meta(oid) from public;

create function qorpera_data.keep_record(p_bytes bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
	v_own bigint; v_cap bigint; v_step bigint; v_total bigint; v_holders int; v_newest bigint;
	v_freed bigint := 0; v_batch_rows bigint; v_batch_freed bigint; v_moved bigint;
begin
	insert into qorpera_data.record_bytes as b (pid, bytes) values (pg_catalog.pg_backend_pid(), p_bytes)
		on conflict (pid) do update set bytes = b.bytes + excluded.bytes
		returning b.bytes, (select l.bytes from qorpera_data.record_limit l) into v_own, v_cap;
	v_step := v_cap / 1024 + 1;
	if p_bytes < v_step and (v_own - p_bytes) / v_step = v_own / v_step then
		return;
	end if;
	select coalesce(sum(b.bytes), 0), count(*) into v_total, v_holders from qorpera_data.record_bytes b;
	if v_total > v_cap and pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('qorpera_data.record_trim')) then
		select max(c.seq) into v_newest from qorpera_data.row_changes c;
		-- WHY: Trim row_changes in set-based 5,000-row batches until under cap instead of O(K^2) PL/pgSQL array appends.
		loop
			exit when v_total - v_freed <= v_cap;
			with locked as materialized (
				select c.seq, c.bytes
				from qorpera_data.row_changes c
				where c.seq < v_newest
				order by c.seq
				limit 5000
				for update skip locked
			),
			doomed as materialized (
				select l.seq, sum(l.bytes) over (order by l.seq) - l.bytes as prior_bytes
				from locked l
			),
			deleted as (
				delete from qorpera_data.row_changes c
				using doomed d
				where c.seq = d.seq and d.prior_bytes < (v_total - v_freed - v_cap)
				returning c.bytes
			)
			select count(*), coalesce(sum(bytes), 0) into v_batch_rows, v_batch_freed from deleted;
			v_freed := v_freed + v_batch_freed;
			exit when v_batch_rows = 0;
		end loop;
	end if;
	if v_freed > 0 or v_holders > 64 then
		with ended as (
			delete from qorpera_data.record_bytes b where b.pid in (
				select h.pid from qorpera_data.record_bytes h
				where h.pid <> pg_catalog.pg_backend_pid() and not exists (select 1 from pg_catalog.pg_stat_activity a where a.pid = h.pid)
				for update skip locked)
			returning b.bytes)
		select coalesce(sum(e.bytes), 0) into v_moved from ended e;
		update qorpera_data.record_bytes b set bytes = b.bytes - v_freed + v_moved where b.pid = pg_catalog.pg_backend_pid();
	end if;
end $$;
revoke all on function qorpera_data.keep_record(bigint) from public;
alter function qorpera_data.keep_record(bigint) owner to qorpera_data_recorder;

create function qorpera_data.forget_record(p_before timestamptz) returns bigint
language plpgsql security definer set search_path = '' as $$
declare v_through bigint; v_lines bigint; v_freed bigint;
begin
	-- WHY: Probe each expired change_log entry's max seq via row_changes_txid_seq_idx instead of joining all rows per tx.
	select max(r.seq) into v_through
	from qorpera_data.change_log c
	join lateral (
		select rc.seq
		from qorpera_data.row_changes rc
		where rc.txid = c.txid
		order by rc.seq desc
		limit 1
	) r on true
	where c.at < p_before;
	if v_through is null then
		return 0;
	end if;
	with doomed as materialized (
		select x.seq from qorpera_data.row_changes x where x.seq <= v_through order by x.seq limit 50000 for update skip locked
	), gone as (
		delete from qorpera_data.row_changes r using doomed d where r.seq = d.seq returning r.bytes)
	select count(*), coalesce(sum(gone.bytes), 0) into v_lines, v_freed from gone;
	if v_freed > 0 then
		insert into qorpera_data.record_bytes as b (pid, bytes) values (pg_catalog.pg_backend_pid(), -v_freed)
			on conflict (pid) do update set bytes = b.bytes + excluded.bytes;
	end if;
	return v_lines;
end $$;
revoke all on function qorpera_data.forget_record(timestamptz) from public;
alter function qorpera_data.forget_record(timestamptz) owner to qorpera_data_recorder;
grant execute on function qorpera_data.forget_record(timestamptz) to qorpera_data_keeper;

create function qorpera_data.recorded() returns trigger language plpgsql security definer set search_path = '' as $$
declare
	v_key text[]; v_rows bigint; v_bytes bigint; v_old jsonb[]; v_new jsonb[];
	v_names bigint := octet_length(tg_table_schema) + octet_length(tg_table_name);
begin
	if tg_table_schema ~ '^qorpera_test_[0-9a-f]{16}$' then
		return null;
	end if;
	if tg_op = 'INSERT' then
		select array_agg(pg_catalog.to_jsonb(t.*)) into v_new from (select * from added limit 1001) t;
		v_rows := coalesce(array_length(v_new, 1), 0);
		if v_rows = 0 then
			return null;
		end if;
		if v_rows > 1000 then
			select count(*) into v_rows from added;
			insert into qorpera_data.row_changes (schema, relation, op, rows, bytes)
			values (tg_table_schema, tg_table_name, 'add', v_rows, v_names);
			perform qorpera_data.keep_record(v_names);
			return null;
		end if;
	elsif tg_op = 'UPDATE' then
		select array_agg(pg_catalog.to_jsonb(t.*)) into v_new from (select * from after_rows limit 1001) t;
		v_rows := coalesce(array_length(v_new, 1), 0);
		if v_rows = 0 then
			return null;
		end if;
		if v_rows > 1000 then
			select count(*) into v_rows from after_rows;
			insert into qorpera_data.row_changes (schema, relation, op, rows, bytes)
			values (tg_table_schema, tg_table_name, 'change', v_rows, v_names);
			perform qorpera_data.keep_record(v_names);
			return null;
		end if;
		select array_agg(pg_catalog.to_jsonb(t.*)) into v_old from before_rows t;
	else
		select array_agg(pg_catalog.to_jsonb(t.*)) into v_old from (select * from removed limit 1001) t;
		v_rows := coalesce(array_length(v_old, 1), 0);
		if v_rows = 0 then
			return null;
		end if;
		if v_rows > 1000 then
			select count(*) into v_rows from removed;
			insert into qorpera_data.row_changes (schema, relation, op, rows, bytes)
			values (tg_table_schema, tg_table_name, 'remove', v_rows, v_names);
			perform qorpera_data.keep_record(v_names);
			return null;
		end if;
	end if;
	select m.key_cols into v_key
	from qorpera_data.table_meta m where m.relid = tg_relid;
	if not found then
		select array_agg(a.attname::text order by k.n)
		into v_key
		from pg_catalog.pg_index i
		join lateral unnest(i.indkey::int2[]) with ordinality k(attnum, n) on true
		join pg_catalog.pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum and not a.attisdropped
		where i.indrelid = tg_relid and i.indisprimary;
	end if;
	if tg_op = 'INSERT' then
		with lines as (
			insert into qorpera_data.row_changes (schema, relation, op, key, after, rows, bytes)
			select tg_table_schema, tg_table_name, 'add', l.key, l.doc, 1,
				v_names + coalesce(octet_length(l.key::text), 0) + octet_length(l.doc::text)
			from (
				select r.doc,
					case
						when v_key is null then null
						when array_length(v_key, 1) = 1 then pg_catalog.jsonb_build_object(v_key[1], r.doc -> v_key[1])
						else (select pg_catalog.jsonb_object_agg(k, r.doc -> k) from unnest(v_key) k)
					end as key
				from unnest(v_new) r(doc)) l
			returning bytes)
		select coalesce(sum(lines.bytes), 0) into v_bytes from lines;
	elsif tg_op = 'UPDATE' then
		if v_key is null then
			with lines as (
				insert into qorpera_data.row_changes (schema, relation, op, key, before, after, rows, bytes)
				select tg_table_schema, tg_table_name, 'change', null, z.old, z.new, 1,
					v_names + octet_length(z.old::text) + octet_length(z.new::text)
				from unnest(v_old, v_new) z(old, new)
				where z.old is distinct from z.new
				returning bytes)
			select coalesce(sum(lines.bytes), 0) into v_bytes from lines;
		else
			with lines as (
				insert into qorpera_data.row_changes (schema, relation, op, key, before, after, rows, bytes)
				select tg_table_schema, tg_table_name, 'change', l.key, l.before, l.after, 1,
					v_names + coalesce(octet_length(l.key::text), 0) + octet_length(l.before::text) + octet_length(l.after::text)
				from (
					select
						case
							when array_length(v_key, 1) = 1 then pg_catalog.jsonb_build_object(v_key[1], z.new -> v_key[1])
							else (select pg_catalog.jsonb_object_agg(k, z.new -> k) from unnest(v_key) k)
						end as key,
						x.before, x.after
					from unnest(v_old, v_new) z(old, new)
					cross join lateral (
						select pg_catalog.jsonb_object_agg(e.key, e.value) as before, pg_catalog.jsonb_object_agg(e.key, z.new -> e.key) as after
						from pg_catalog.jsonb_each(z.old) e
						where e.value is distinct from z.new -> e.key) x
					where z.old is distinct from z.new) l
				returning bytes)
			select coalesce(sum(lines.bytes), 0) into v_bytes from lines;
		end if;
	else
		with lines as (
			insert into qorpera_data.row_changes (schema, relation, op, key, before, rows, bytes)
			select tg_table_schema, tg_table_name, 'remove', l.key, l.doc, 1,
				v_names + coalesce(octet_length(l.key::text), 0) + octet_length(l.doc::text)
			from (
				select r.doc,
					case
						when v_key is null then null
						when array_length(v_key, 1) = 1 then pg_catalog.jsonb_build_object(v_key[1], r.doc -> v_key[1])
						else (select pg_catalog.jsonb_object_agg(k, r.doc -> k) from unnest(v_key) k)
					end as key
				from unnest(v_old) r(doc)) l
			returning bytes)
		select coalesce(sum(lines.bytes), 0) into v_bytes from lines;
	end if;
	if v_bytes > 0 then
		perform qorpera_data.keep_record(v_bytes);
	end if;
	return null;
end $$;
revoke all on function qorpera_data.recorded() from public;
alter function qorpera_data.recorded() owner to qorpera_data_recorder;

create function qorpera_data.no_json_cast() returns event_trigger language plpgsql security definer set search_path = '' as $$
begin
	if exists (
		select 1 from pg_catalog.pg_cast c
		where c.casttarget in ('pg_catalog.json'::pg_catalog.regtype, 'pg_catalog.jsonb'::pg_catalog.regtype) and c.oid >= 16384
	) then
		raise exception 'Qorpera refuses a cast to json or jsonb: the record of row changes turns rows into JSON';
	end if;
end $$;
create event trigger qorpera_no_json_cast on ddl_command_end when tag in ('CREATE CAST')
	execute function qorpera_data.no_json_cast();

create table qorpera_data.model ();
create trigger qorpera_changed after insert or update or delete or truncate on qorpera_data.model
	for each statement execute function qorpera_data.changed();
create trigger qorpera_rows_gone after delete on qorpera_data.model referencing old table as gone
	for each statement execute function qorpera_data.rows_gone();
create trigger qorpera_emptied before truncate on qorpera_data.model
	for each statement execute function qorpera_data.rows_gone();
create trigger qorpera_record_add after insert on qorpera_data.model referencing new table as added
	for each statement execute function qorpera_data.recorded();
create trigger qorpera_record_change after update on qorpera_data.model referencing old table as before_rows new table as after_rows
	for each statement execute function qorpera_data.recorded();
create trigger qorpera_record_remove after delete on qorpera_data.model referencing old table as removed
	for each statement execute function qorpera_data.recorded();

create function qorpera_data.dropped() returns event_trigger language plpgsql security definer set search_path = '' as $$
declare gone record;
begin
	for gone in select * from pg_event_trigger_dropped_objects() where not is_temporary loop
		if gone.object_type = 'trigger' and gone.original and gone.object_identity like 'qorpera\_% on %' then
			raise exception 'Qorpera''s trigger % cannot be dropped', gone.object_identity;
		end if;
		if gone.object_type in ('table', 'table column') and gone.schema_name is distinct from 'qorpera_data' then
			delete from qorpera_data.table_meta where relid = gone.objid;
		end if;
		if gone.object_type in ('table', 'table column', 'schema') and gone.schema_name is distinct from 'qorpera_data'
			and (gone.original or gone.object_type in ('table', 'table column')) then
			if exists (select 1 from qorpera_data.sealed s where s.txid = txid_current()) then
				raise exception 'A step may not destroy data after it was checked: % was dropped', gone.object_identity;
			end if;
			insert into qorpera_data.step_effects (kind, object) values ('dropped ' || gone.object_type, gone.object_identity);
		end if;
	end loop;
end $$;
create event trigger qorpera_dropped on sql_drop execute function qorpera_data.dropped();

create function qorpera_data.guard() returns event_trigger language plpgsql security definer set search_path = '' as $$
declare touched record; wrong record; kept int;
begin
	for touched in
		select distinct c.oid as relid, c.oid::regclass as tab, c.relpersistence, d.command_tag
		from pg_event_trigger_ddl_commands() d
		join pg_catalog.pg_class c on c.oid = case when d.classid = 'pg_catalog.pg_trigger'::regclass
			then (select t.tgrelid from pg_catalog.pg_trigger t where t.oid = d.objid) else d.objid end
		where d.classid in ('pg_catalog.pg_class'::regclass, 'pg_catalog.pg_trigger'::regclass)
			and c.relkind in ('r', 'p') and c.relpersistence <> 't' and c.relnamespace <> 'qorpera_data'::regnamespace
	loop
		if touched.relpersistence <> 'p' then
			raise exception 'Qorpera keeps every table logged: % is not', touched.tab;
		end if;
		for wrong in
			select t.tgname from pg_catalog.pg_trigger t
			left join pg_catalog.pg_trigger m on m.tgrelid = 'qorpera_data.model'::regclass and m.tgname = t.tgname
			where t.tgrelid = touched.tab and not t.tgisinternal and t.tgname like 'qorpera\_%'
				and (m.oid is null or t.tgenabled not in ('O', 'A')
					or (t.tgfoid, t.tgtype, t.tgoldtable, t.tgnewtable, t.tgqual is null, t.tgattr::text, t.tgargs, t.tgconstraint)
						is distinct from (m.tgfoid, m.tgtype, m.tgoldtable, m.tgnewtable, true, m.tgattr::text, m.tgargs, m.tgconstraint))
		loop
			raise exception 'Qorpera''s trigger % on % must stay as Qorpera made it', wrong.tgname, touched.tab;
		end loop;
		-- WHY: While a new table receives its triggers one by one, skip the total trigger count check during CREATE TRIGGER.
		if touched.command_tag <> 'CREATE TRIGGER' then
			select count(*) into kept from pg_catalog.pg_trigger t
				join pg_catalog.pg_trigger m on m.tgrelid = 'qorpera_data.model'::regclass and m.tgname = t.tgname
				where t.tgrelid = touched.tab;
			if kept < (select count(*) from pg_catalog.pg_trigger m where m.tgrelid = 'qorpera_data.model'::regclass) then
				raise exception 'Qorpera''s triggers on % are missing', touched.tab;
			end if;
		end if;
		if touched.command_tag = 'ALTER TABLE' then
			perform qorpera_data.refresh_table_meta(touched.relid);
		end if;
	end loop;
end $$;
create event trigger qorpera_guard on ddl_command_end when tag in ('ALTER TABLE', 'CREATE TRIGGER', 'ALTER TRIGGER')
	execute function qorpera_data.guard();

create function qorpera_data.give_triggers(p_table regclass) returns void
language plpgsql security definer set search_path = '' as $$
declare v_model record;
begin
	for v_model in
		select m.oid from pg_catalog.pg_trigger m
		where m.tgrelid = 'qorpera_data.model'::regclass and not m.tgisinternal
			and not exists (select 1 from pg_catalog.pg_trigger t where t.tgrelid = p_table and t.tgname = m.tgname)
		order by m.tgname
	loop
		execute replace(pg_catalog.pg_get_triggerdef(v_model.oid), ' ON qorpera_data.model ', ' ON ' || p_table::text || ' ');
	end loop;
end $$;
revoke all on function qorpera_data.give_triggers(regclass) from public;

create function qorpera_data.new_table() returns event_trigger language plpgsql security definer set search_path = '' as $$
declare made record;
begin
	for made in
		select distinct c.oid as relid, c.oid::regclass as tab, c.relpersistence from pg_event_trigger_ddl_commands() d
		join pg_catalog.pg_class c on c.oid = d.objid
		where d.classid = 'pg_catalog.pg_class'::regclass and c.relkind in ('r', 'p') and c.relpersistence <> 't'
			and c.relnamespace <> 'qorpera_data'::regnamespace
	loop
		if made.relpersistence <> 'p' then
			raise exception 'Qorpera keeps every table logged: % is not', made.tab;
		end if;
		perform qorpera_data.give_triggers(made.tab);
		perform qorpera_data.refresh_table_meta(made.relid);
	end loop;
end $$;
create event trigger qorpera_new_table on ddl_command_end when tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
	execute function qorpera_data.new_table();

create function qorpera_data.seal() returns table (kind text, object text, rows bigint)
language plpgsql security definer set search_path = '' as $$
begin
	insert into qorpera_data.sealed (txid) values (txid_current()) on conflict (txid) do nothing;
	return query select e.kind, e.object, e.rows from qorpera_data.step_effects e where e.txid = txid_current() order by 1, 2;
end $$;

create function qorpera_data.effects() returns table (kind text, object text, rows bigint)
language sql stable security definer set search_path = '' as $$
	select e.kind, e.object, e.rows from qorpera_data.step_effects e where e.txid = txid_current() order by 1, 2
$$;

create function qorpera_data.unwatched(p_schema text) returns table (table_name text, problem text)
language sql stable security definer set search_path = '' as $$
	select c.relname::text, case when t.oid is null then 'is missing ' else 'has a changed ' end || m.tgname
	from pg_catalog.pg_class c
	join pg_catalog.pg_namespace n on n.oid = c.relnamespace and n.nspname = p_schema
	join pg_catalog.pg_trigger m on m.tgrelid = 'qorpera_data.model'::regclass
	left join pg_catalog.pg_trigger t on t.tgrelid = c.oid and t.tgname = m.tgname
	where c.relkind in ('r', 'p') and c.relpersistence <> 't'
		and (t.oid is null or t.tgenabled not in ('O', 'A')
			or (t.tgfoid, t.tgtype, t.tgoldtable, t.tgnewtable, t.tgqual is null, t.tgattr::text, t.tgargs, t.tgconstraint)
				is distinct from (m.tgfoid, m.tgtype, m.tgoldtable, m.tgnewtable, true, m.tgattr::text, m.tgargs, m.tgconstraint))
	order by 1, 2
$$;

-- WHY: Steps execute inside a function so DDL cannot end the gateway transaction before step_effects are inspected.
create function qorpera_data.apply_step(step text) returns void language plpgsql as $$
begin
	execute step;
end $$;

create function qorpera_data.record_step(p_database text, p_name text, p_sha256 text) returns void
language plpgsql security definer set search_path = '' as $$
begin
	if session_user::text is distinct from (select current_database() || '_o' || d.n from qorpera_data.databases d where d.name = p_database) then
		raise exception 'Only the database folder''s own owner records its steps' using errcode = '42501';
	end if;
	insert into qorpera_data.steps (database, name, sha256) values (p_database, p_name, p_sha256);
end $$;

create function qorpera_data.viewer() returns uuid
language sql stable set search_path = '' as $$
	select nullif(pg_catalog.current_setting('qorpera.viewer', true), '')::uuid
$$;

grant execute on function qorpera_data.effects(), qorpera_data.seal(), qorpera_data.unwatched(text), qorpera_data.apply_step(text),
	qorpera_data.record_step(text, text, text), qorpera_data.viewer() to public;

alter database qorpera_company_template is_template true;
