/**
 * Completion typed word by word through statements DuckDB runs, of every shape its grammar has. At each word the
 * cursor is put where the word starts and the word is typed a letter at a time, with the rest of the statement after
 * it as when it is edited, and with nothing after it as when it is written for the first time.
 *
 * Two things must hold. Where the word is an alias or a name the user makes up, Down then Enter in the list that opened
 * by itself starts a new line and does not put a suggestion in place of the name. Anywhere else the list that opens by
 * itself still has the word: the keyword, function, table or column the statement goes on with. Where the word is one
 * of the user's tables, Tab writes it, as the first suggestion, whatever keyword starts with the same letters. Where
 * the word is a keyword, Tab writes no other table function, whose call would stand where the statement has the keyword.
 *
 * Besides, the aliases of the SELECT list that are offered in its later clauses are names DuckDB gives its columns.
 *
 * In the statements below `@` marks an alias or a name being made up, and `~` a name no list can know, such as the
 * parameter of a lambda after its arrow. `DIR` is a folder of the test's own.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { complete, enterTakes, offeredUnasked } from '../src/shared/completion'
import type { CompletionContext, CompletionItem } from '../src/shared/completion'
import { errors } from './helpers/engineSession'
import { runIn } from './helpers/runEvents'

const STATEMENTS: string[] = [
  // SELECT and its clauses.
  'select id, total @t from orders',
  'select id as @ident, total * 2 @twice from orders @o where total > 10 order by total desc limit 5',
  'select distinct city from customers',
  'select distinct on (city) city, name from customers order by city, name',
  'select distinct on (city) name @n from customers',
  'select distinct on (city, name) total from orders, customers',
  'select all id from orders',
  'select * exclude (ts) from orders',
  'select * replace (total * 2 as @total) from orders',
  'select * rename (total as @amount) from orders',
  "select columns('t.*') from orders",
  'select count(*) filter (where total > 1) @c from orders',
  'select customer_id, sum(total) @s from orders group by customer_id having sum(total) > 1',
  'select customer_id, sum(total) from orders group by all order by all',
  'select customer_id, sum(total) from orders group by rollup (customer_id)',
  'select customer_id, sum(total) from orders group by cube (customer_id, id)',
  'select customer_id, sum(total) from orders group by grouping sets ((customer_id), ())',
  'select * from orders limit 10 offset 5',
  'select * from orders order by total desc nulls last, id asc nulls first',
  'select * from orders using sample 10 percent (~bernoulli)',
  'select * from orders using sample ~reservoir (5 rows) repeatable (42)',
  'select * from orders tablesample 10 percent',
  'from orders select id',
  'from orders',
  'from orders @o select o.id where o.total > 1',
  'select #1 from orders',
  // Windows and QUALIFY.
  'select id, row_number() over (partition by customer_id order by ts rows between unbounded preceding and current row) @rn from orders',
  'select id, sum(total) over ~w from orders window @w as (partition by customer_id order by ts)',
  'select id, avg(total) over (order by ts range between interval 1 day preceding and current row) from orders',
  'select id, sum(total) over (order by id rows between 1 preceding and 1 following exclude current row) from orders',
  'select id, last_value(total ignore nulls) over (order by id groups between 1 preceding and current row) from orders',
  'select id, customer_id from orders qualify row_number() over (partition by customer_id order by total desc) = 1',
  "select string_agg(name, ',' order by name desc) from customers",
  'select list(name order by name) filter (where id > 1) from customers',
  // Sets of rows.
  'select id from orders union all select id from customers',
  'select id from orders union by name select id from customers',
  'select id from orders except select id from customers',
  'select id from orders intersect all select id from customers',
  "values (1, 'a'), (2, 'b')",
  "select * from (values (1, 'a')) @v(@x, @y)",
  "select x from (values (1, 'a')) as @v(@x, @y)",
  // Tables, joins and table functions.
  'select * from range(10) @r',
  'select * from generate_series(1, 3) @g(@n)',
  'select x from unnest([1, 2]) @u(@x)',
  'select * from range(3) with ordinality @t',
  'select * from range(3) with ordinality as @t(@x, @k)',
  'select * from duckdb_tables()',
  'select * from orders @o, lateral (select o.total * 2 as @d) @l',
  'select * from orders @o join customers @c on o.customer_id = c.id',
  'select * from orders @o left join customers @c on o.customer_id = c.id',
  'select * from orders @o left outer join customers @c on o.customer_id = c.id',
  'select * from orders @o full outer join customers @c on o.customer_id = c.id',
  'select * from orders @o inner join customers @c on o.customer_id = c.id',
  'select * from orders cross join customers',
  'select * from orders natural join customers',
  'select * from orders semi join customers on orders.customer_id = customers.id',
  'select * from orders anti join customers on orders.customer_id = customers.id',
  'select * from orders join customers using (id)',
  'select * from orders @o asof join prices @p on o.ts >= p.ts',
  'select * from orders asof left join prices using (ts)',
  'select * from orders positional join customers',
  'select * from orders @o join lateral (select o.id) @l on true',
  'select * from (orders @o join customers @c on o.customer_id = c.id)',
  // PIVOT and UNPIVOT.
  'pivot sales on year using sum(amount) group by region',
  'pivot sales on year using sum(amount) as @total, max(amount) as @most group by region',
  'select * from sales pivot (sum(amount) for year in (2023, 2024)) @p',
  'unpivot monthly on jan, feb into name @month value @amount',
  'unpivot monthly on columns(* exclude (region)) into name @month value @amount',
  'select * from monthly unpivot (@amount for @month in (jan, feb)) @u',
  'with @p as (pivot sales on year using sum(amount)) select * from p',
  // WITH.
  'with @q as (select 1 as @x) select x from q',
  'with @q as materialized (select 1 as @x) select * from q',
  'with @q as not materialized (select 1 as @x) select * from q',
  'with @q(@a, @b) as (select 1, 2), @r as (select a from q) select b from q, r',
  'with recursive @r(@n) as (select 1 union all select n + 1 from r where n < 3) select n from r',
  'with recursive @r(@n) using key (n) as (select 1 union select n + 1 from r where n < 3) select n from r',
  // CREATE.
  "create table @t1 (@id integer primary key, @label varchar not null default 'x', @amount decimal(10, 2) check (amount > 0))",
  'create table @t1 (@tags varchar[], @meta struct(@k varchar, @v integer), @m map(varchar, integer), @u union(@num integer, @str varchar))',
  'create table @t1 (@id integer, @twice integer generated always as (id * 2) virtual, constraint @c1 unique (id))',
  'create table @t1 (@id integer, @item integer references items (id), primary key (id))',
  'create table @t1 (@a integer, @b integer, constraint @ab check (a < b), foreign key (a) references items (id))',
  'create or replace table @t2 as select * from orders',
  'create temp table @t3 as from orders',
  'create table if not exists @t4 (@a integer)',
  'create table @t5 as select 1 as @a',
  'create table main.@t6 (@a double precision, @b timestamp with time zone)',
  'create view @v1 as select id from orders',
  'create or replace view @v2 (@a, @b) as select id, total from orders',
  'create macro @add_one(@x) as ~x + 1',
  'create macro @tm(@n) as table select * from range(~n)',
  'create function @f(@a, @b := 2) as ~a + ~b',
  'create or replace temp macro @g(@x) as (select ~x)',
  "create type @mood as enum ('happy', 'sad')",
  'create type @pt as struct(@x integer, @y integer)',
  'create type @num as union(@i integer, @s varchar)',
  'create sequence @s1 start with 1 increment by 2 maxvalue 100 cycle',
  'create sequence if not exists @s2 start 5',
  'create unique index @idx on customers (name)',
  'create index @idx2 on orders using ~art (customer_id)',
  'create schema @s3',
  'create schema if not exists @s4',
  // INSERT.
  "insert into customers values (3, 'c', 'x')",
  "insert into customers (id, name) values (4, 'd')",
  "insert into customers by name select 5 as @id, 'e' as @name",
  "insert into customers by position values (6, 'f', 'y')",
  'insert or replace into items values (1, 2)',
  'insert or ignore into items values (1, 2)',
  'insert into items values (1, 2) on conflict (id) do update set qty = excluded.qty',
  'insert into items values (1, 2) on conflict do nothing',
  'insert into items (id, qty) values (1, 1) on conflict (id) do update set qty = items.qty + excluded.qty where items.qty < 10',
  'insert into customers select * from customers returning id',
  'insert into items as @i values (1, 2)',
  // UPDATE, DELETE and MERGE.
  'update orders set total = total + 1 where id = 1',
  'update orders @o set total = c.id from customers @c where o.customer_id = c.id',
  'update orders set total = 0, ts = now() returning id, total @t',
  'delete from orders where id = 1',
  'delete from orders using customers @c where orders.customer_id = c.id',
  'delete from orders returning *',
  'merge into items @i using (select 1 as @id, 2 as @qty) @s on i.id = s.id when matched then update set qty = s.qty when not matched then insert values (s.id, s.qty)',
  'merge into items using customers on items.id = customers.id when matched then delete',
  // COPY.
  "copy orders to 'DIR/o.csv' (format csv, header true, delimiter ',')",
  "copy (select * from orders) to 'DIR/o.parquet' (format ~parquet, compression ~zstd)",
  "copy customers from 'DIR/c.csv' (header)",
  "copy orders to 'DIR/w.csv' with (format csv)",
  "copy customers (id, name) from 'DIR/n.csv'",
  // Casts and types.
  'select 1::bigint, cast(~x as integer) from (select 1 as @x)',
  "select try_cast('x' as double) @d, '2024-01-01'::date @dt",
  'select now()::timestamp with time zone @t',
  'select now()::timestamptz @t',
  'select 1::decimal(10, 2) @d, [1]::integer[] @l',
  "select {'a': 1}::struct(@a integer) @s",
  "select 'a'::varchar(10) @v, 1::double precision @p",
  'select interval 1 day @i',
  "select interval '1 day' @i",
  "select interval '1' day @i",
  'select interval (1 + 1) days @i',
  "select ~date '2024-01-01' @d, timestamp '2024-01-01' @t",
  'select ts + interval 1 day from orders',
  "select now() at time zone 'UTC' @z",
  "select map {'a': 1} @m",
  'select union_value(@k := 1) @u',
  // Lambdas, lists and structs.
  'select list_transform([1, 2], lambda @x: ~x + 1) @l',
  'select list_filter([1, 2], lambda @x: ~x > 1)',
  'select list_reduce([1, 2, 3], lambda @a, @b: ~a + ~b)',
  'select [~x * 2 for @x in [1, 2]]',
  "select {'a': 1, 'b': [1, 2]} @s",
  'select [1, 2, 3][2] @e',
  'select [1, 2, 3][1:2] @e',
  'select struct_pack(@a := 1) @s',
  'select row(1, 2) @r',
  'select o.info.~a from orders @o',
  'select info.~a from orders',
  // CASE and expressions.
  "select case when total > 1 then 'big' else 'small' end @size from orders",
  "select case customer_id when 1 then 'a' end from orders",
  "select * from orders where ts between '2024-01-01' and '2024-12-31'",
  "select * from customers where name like 'a%' or name ilike 'B%' or name similar to 'c.*' or name glob 'd*'",
  'select * from orders where total is null or ts is not null',
  'select * from orders where id is distinct from 1 and id is not distinct from 2',
  'select * from orders where id in (1, 2) and id not in (3)',
  'select coalesce(total, 0) @t from orders',
  'select extract(year from ts) from orders',
  "select trim(both ' ' from name) from customers",
  "select position('a' in name) from customers",
  'select substring(name, 1, 2) from customers',
  'select not true, -1, 7 // 2, 2 ** 3',
  // Subqueries.
  'select (select max(total) from orders) @m',
  'select * from customers where id in (select customer_id from orders)',
  'select * from customers where exists (select 1 from orders @o where o.customer_id = customers.id)',
  'select * from (select id from orders) @sub where sub.id > 1',
  'select * from orders where total > any (select total from orders)',
  'select array(select 1)',
  // Other statements.
  'describe orders',
  'summarize orders',
  'show tables',
  'show all tables',
  "pragma ~table_info('orders')",
  'explain select 1',
  'explain analyze select 1',
  'set variable @v = 1',
  "select getvariable('v')",
  'prepare @p as select 1',
  'drop table if exists orders cascade',
  'drop view if exists ~v9',
  'alter table orders add column @c integer default 0',
  'alter table orders add column if not exists @c integer',
  'alter table orders rename column total to @amount',
  'alter table orders rename to @orders2',
  'alter table orders alter column total type double',
  'alter table orders alter column total set data type double using total * 2',
  'alter table orders drop column ts',
  "alter table customers alter column name set default 'x'",
  'alter table customers alter column name drop not null',
  'truncate orders',
  'use memory',
  "select current_setting('threads')",
  'call pragma_version()',
  // More of every kind, as each round of looking found more.
  'select x.* from (select 1 as @a) @x',
  'select * from orders order by 1',
  'select a.id from orders @a, customers @b where a.customer_id = b.id',
  'select * from orders join customers on true join prices on true',
  "select * from read_csv('DIR/c.csv') @r(@a, @b, @c)",
  "select * from 'DIR/c.csv' @f",
  'select count(distinct id) from orders',
  'select sum(total) over () from orders',
  'select * from generate_series(1, 10) @s(@i) where i % 2 = 0',
  'select ts::date @d, cast(ts as date) @e from orders',
  'select * from orders where ts > now() - interval 7 days',
  "select if(total > 1, 'a', 'b') from orders",
  "insert into customers (id, name, city) select id, 'x', 'y' from orders",
  'with @a as (select 1 as @x), @b as (select x from a) select * from a, b',
  'create table @t7 as with @q as (select 1 as @x) select x from q',
  'create view @v3 as with @q as (select 1 as @x) select * from q',
  'create or replace macro @m3(@a, @b) as table select ~a as @x, ~b as @y',
  'select * from orders natural left join customers',
  'select c.name, count(*) from orders @o join customers @c on o.customer_id = c.id where c.name is not null group by all having count(*) > 1 order by 1 limit 1',
  'pivot sales on year in (2023, 2024) using sum(amount)',
  'pivot sales on region using sum(amount) as @s',
  'pivot_wider sales on year using sum(amount)',
  'select * from (unpivot monthly on jan, feb) @u',
  'select * exclude (id) replace (total * 2 as @total) from orders',
  'select first_value(total) over (partition by customer_id order by ts desc rows unbounded preceding) from orders',
  'select ntile(4) over (order by total) @quartile from orders',
  'select lag(total, 1, 0) over ~w @prev from orders window @w as (order by ts)',
  "select regexp_matches(name, '^a') from customers",
  'select name collate ~nocase from customers',
  'select * from customers order by name collate ~nocase',
  "select struct_extract(info, 'a') @a, info['a'] @b, tags[1] @c, len(tags) @d from orders",
  'select unnest(tags) @tag from orders',
  "select * from orders where list_contains(tags, 'x')",
  "select [1, 2] || [3] @l, 'a' || 'b' @ab",
  'select x from (select 1 as @x) where x between 0 and 2',
  'select * from orders limit 10 percent',
  'select distinct on (customer_id) * from orders order by customer_id, ts desc',
  'select distinct on (customer_id) customer_id, total from orders',
  'select coalesce(total, 0)::integer @t from orders',
  'select exists (select 1) @e, not exists (select 1) @n',
  'select 1 where false',
  'select * from orders where not (total > 1)',
  'select * from orders, customers where orders.customer_id = customers.id',
  'select o.* exclude (ts) from orders @o',
  "select columns(lambda @c: ~c like 't%') from orders",
  'select * from range(5) @r(@i) where i in (select 1)',
  'select * from orders full join customers using (id)',
  'create temporary table @t9 (@a integer)',
  'create or replace sequence @s5',
  'create view if not exists @v4 as select 1',
  'drop macro if exists ~m9',
  'drop schema if exists ~s9 cascade',
  'drop sequence if exists ~s9',
  'drop type if exists ~ty',
  "comment on table orders is 'x'",
  "comment on column orders.total is 'x'",
  'set ~threads to 4',
  'reset ~threads',
  'select current_date, ~current_timestamp',
  'select * from orders where ts::date = current_date',
  "select date_trunc('month', ts) @m, count(*) from orders group by 1 order by 1",
  'select * from orders @o where o.total > (select avg(total) from orders where customer_id = o.customer_id)',
  'with @t as (select * from orders) update orders set total = 1 from t where orders.id = t.id',
  'with @t as (select 1 as @id) delete from orders where id in (select id from t)',
  'insert into items select * from items on conflict do nothing',
  'insert into items values (1, 2) on conflict (id) do update set qty = excluded.qty returning *',
  'merge into items using (select 1 as @id) @src on items.id = src.id when not matched by source then delete',
  'select * from orders @o semi join customers @c on o.customer_id = c.id',
  'select * from orders @o asof join prices @p on o.ts >= p.ts and o.total = p.price',
  'select * from range(3) @a positional join range(4) @b',
  'select * from orders cross join lateral (select total) @l',
  'select * from orders, unnest(tags) @t(@tag)',
  'select * from range(0, 10, 2)',
  "select * from duckdb_settings() where name like 'thr%'",
  'select row_number() over (), * from orders',
  'select * from (select * from orders) @s join customers @c on s.customer_id = c.id',
  'select ~percentile_cont(0.5) within group (order by total) from orders',
  "select string_agg(distinct name, ',') from customers",
  'select max(total) @m, min(total) @n from orders group by customer_id',
  'table orders',
  'select * from (table orders) @t',
  'create table @t10 as table orders',
  'summarize select * from orders',
  'describe select * from orders',
  'show ~databases',
  "select 1::ubigint @u, 1::hugeint @h, 'x'::blob @b, gen_random_uuid()::uuid @g",
  'select [1, 2]::int[2] @a',
  'create table @t11 (@a int[], @b varchar[3], @c map(int, varchar), @d struct(@x int)[])',
  'select cast(1 as decimal(18, 3)) @a, 1::numeric(10, 2) @b',
  'select try_cast(ts as date) @a, ts::timestamp_s @b, ts::timestamptz @c from orders',
  'select list_transform(tags, lambda @t: upper(~t)) from orders',
  'select list_sort(tags) from orders',
  "select {'k': id, 'v': total} @kv from orders",
  "select struct_insert({'a': 1}, @b := 2) @s",
  'select case when total is null then 0 else total end @t from orders',
  'select * from orders where customer_id = (select id from customers limit 1)',
  'select id from orders union (select id from customers)',
  '(select 1) union (select 2)',
  'select 1 union select 2 order by 1',
  'select 1 except all select 2',
  'select * from orders where id in (select customer_id from orders) and total not between 1 and 2',
  'select count(*) over (partition by customer_id) @n from orders qualify n > 1',
  "select * from orders where ts at time zone 'UTC' > now()",
  "select now()::timestamp with time zone at time zone 'UTC' @t",
  // Tables whose names start as a keyword that can stand in their place does.
  'select * from lineitem',
  'select * from orders join lineitem on true',
  'select * from orders, lineitem where orders.id = lineitem.id',
  'drop table items',
  'alter table items add column @note varchar',
  'describe sales',
  'summarize flights',
  'delete from orders using sales where orders.id = sales.year',
  'merge into items using sales on items.id = sales.year when matched then delete',
  // Words of a select list that are no alias, though they end what they are in.
  'select interval 3 days, total::double precision from orders where total > 1 order by total',
  'select interval (2) day, now()::timestamp with time zone, 1::decimal(10, 2) @d from orders where d > 0',
  "select ts at time zone 'UTC', count(*) @n from orders group by all having n > 0",
  "select case when total > 1 then 'big' end, 1::int @i from orders order by i",
  // A parameter called type, which makes no CREATE TYPE of the macro.
  'create macro @m4(@type) as concat(~type, 1)',
  // The queries DESCRIBE and SUMMARIZE take, where DuckDB takes no call of a table function.
  'describe with @q as (select 1 @one) select * from q',
  'summarize with @q as (select 1 @one) select * from q',
  'describe from orders',
  'summarize from orders select id',
  'describe values (1)',
  'summarize table orders',
  // USING SAMPLE after the joins that take no condition, of as many words as DuckDB takes.
  'select * from orders natural left outer join customers using sample 1',
  'select * from orders natural right outer join customers using sample 1',
  'select * from orders natural full outer join customers using sample 1',
  'select * from orders natural full join customers using sample 1',
  'select * from orders natural inner join customers using sample 1',
  'select * from orders natural semi join customers using sample 1',
  'select * from orders natural anti join customers using sample 1',
  'select * from orders cross join customers using sample 1',
  'select * from orders positional join customers using sample 1'
]

/** The tables and views the statements read, of which Tab is to write the one being named. */
const TABLES = new Set(['orders', 'customers', 'prices', 'sales', 'monthly', 'items', 'lineitem', 'flights'])

let session: EngineSession
let context: CompletionContext
let dir: string

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'qw-every-word-')).replaceAll('\\', '/')
  session = await EngineSession.open(':memory:')
  const setup = `
    create table orders(id integer, customer_id integer, total decimal(9,2), ts timestamp, tags varchar[], info struct(a integer, b varchar));
    create table customers(id integer, name varchar, city varchar);
    create table prices(ts timestamp, price double);
    create table sales(region varchar, year integer, amount integer);
    create table monthly(region varchar, jan integer, feb integer);
    create table items(id integer primary key, qty integer);
    create table lineitem(id integer, qty integer);
    create table flights(id integer, origin varchar);
    copy customers to '${dir}/c.csv' (header);
    copy (select id, name from customers) to '${dir}/n.csv'
  `
  expect(errors(await runIn(session, setup, 'setup'))).toEqual([])
  context = { catalog: await session.catalog(), database: 'memory', vocabulary: await session.vocabulary() }
})

afterAll(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true })
})

interface Word {
  text: string
  start: number
  /** An alias or a name the user makes up; a name no list can know; or one the list should have. */
  kind: 'made' | 'unknown' | 'wanted'
  /**
   * Whether it names one of the user's tables, and not as a part of a longer name such as orders.id, nor right after
   * an open bracket, where a query can start as well, and an expression's list is offered.
   */
  table: boolean
}

/** The statement without its marks, and its words with what each is. Words in strings and numbers are none. */
function wordsOf(statement: string): { sql: string; words: Word[] } {
  const marked = statement.replaceAll('DIR', dir)
  let sql = ''
  const words: Word[] = []
  let i = 0
  while (i < marked.length) {
    const ch = marked[i]
    if (ch === "'" || ch === '"') {
      const close = marked.indexOf(ch, i + 1)
      sql += marked.slice(i, close + 1)
      i = close + 1
    } else if (/\d/.test(ch)) {
      const number = /^[\d.]+/.exec(marked.slice(i))![0]
      sql += number
      i += number.length
    } else if (/[@~A-Za-z_]/.test(ch)) {
      const kind = ch === '@' ? 'made' : ch === '~' ? 'unknown' : 'wanted'
      if (kind !== 'wanted') i++
      const text = /^\w+/.exec(marked.slice(i))![0]
      const table = kind === 'wanted' && TABLES.has(text) && !/[.(]\s*$/.test(sql) && marked[i + text.length] !== '.'
      words.push({ text, start: sql.length, kind, table })
      sql += text
      i += text.length
    } else {
      sql += ch
      i++
    }
  }
  return { sql, words }
}

/**
 * Whether Monaco keeps `item` in the list when `typed` has been typed, near enough: the first letter starts the label
 * or a part of it after `_` or `.`, and the others come after it in order.
 */
function kept(item: CompletionItem, typed: string): boolean {
  const label = item.label.toLowerCase()
  const [first, ...rest] = typed.toLowerCase()
  return [...label].some((letter, start) => {
    if (letter !== first || (start > 0 && !'_.'.includes(label[start - 1]))) return false
    let at = start + 1
    for (const next of rest) {
      at = label.indexOf(next, at) + 1
      if (at === 0) return false
    }
    return true
  })
}

/**
 * What Tab writes from the list `shown` when `typed` has been typed: the first suggestion, as Monaco sorts what it keeps.
 * Those that start with what is typed match it best and come first, then the order completion asks for: by the rank and
 * label it gives Monaco to sort by. Null when the list keeps nothing.
 */
function tabWrites(shown: CompletionItem[], typed: string): string | null {
  return tabTakes(shown, typed)?.insertText ?? null
}

/** The suggestion whose text Tab writes, as tabWrites says; undefined when the list keeps nothing. */
function tabTakes(shown: CompletionItem[], typed: string): CompletionItem | undefined {
  const start = typed.toLowerCase()
  const order = (item: CompletionItem): string =>
    `${item.label.toLowerCase().startsWith(start) ? 0 : 1}${item.rank}${item.label.toLowerCase()}`
  const sorted = shown.filter((item) => kept(item, typed)).sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0))
  return sorted[0]
}


/**
 * Types `word` a letter at a time into `before` + `after`, as the editor would ask for suggestions: when no list is
 * open, or the one that is has nothing left for what is typed. Gives what goes wrong, if anything.
 */
function typeWord(before: string, after: string, word: Word): string | null {
  let shown: CompletionItem[] | null = null
  for (let k = 1; k <= word.text.length; k++) {
    const typedSoFar = word.text.slice(0, k)
    const text = before + typedSoFar + after
    const offset = before.length + k
    const result = complete(text, offset, context)
    const typed = text.slice(result.from, offset)
    const unasked = offeredUnasked(result, typed)
    if (shown === null || !shown.some((item) => kept(item, typed))) {
      shown = unasked.some((item) => kept(item, typed)) ? unasked : null
    }
    if (word.kind === 'made' && shown !== null && enterTakes({ ...result, items: shown }, typed)) {
      return `Enter takes a suggestion at the new name ${typedSoFar}|`
    }
    const tab = shown === null ? null : tabWrites(shown, typed)
    if (word.table && shown !== null && tab?.toLowerCase() !== word.text) {
      return `Tab writes ${tab} for the table ${word.text} at ${typedSoFar}|`
    }
    const keyword = word.kind === 'wanted' && context.vocabulary.keywords.some(({ name }) => name === word.text.toLowerCase())
    const taken = shown === null ? undefined : tabTakes(shown, typed)
    if (keyword && taken?.detail?.endsWith('table function') && taken.label.toLowerCase() !== word.text.toLowerCase()) {
      return `Tab writes the table function ${tab} for the keyword ${word.text} at ${typedSoFar}|`
    }
  }
  if (word.kind !== 'wanted') return null
  const lower = word.text.toLowerCase()
  if (shown === null) return `no list for ${word.text}`
  if (!shown.some((item) => item.label.toLowerCase() === lower || item.insertText.toLowerCase() === lower)) {
    return `the list lacks ${word.text}`
  }
  return null
}

describe.each(STATEMENTS)('%s', (marked) => {
  it('is one DuckDB runs', async () => {
    const { sql } = wordsOf(marked)
    const events = await runIn(session, `begin; ${sql}`, 'check')
    await runIn(session, 'rollback', 'check')
    expect(errors(events)).toEqual([])
  })

  it('takes nothing at a name being made, and offers every other word as it is typed', () => {
    const { sql, words } = wordsOf(marked)
    const problems: string[] = []
    for (const word of words) {
      if (word.kind === 'unknown') continue
      const end = word.start + word.text.length
      const before = sql.slice(0, word.start)
      // Edited, with the rest of the statement after it, and written for the first time, with nothing after it.
      const edited = typeWord(before, sql.slice(end), word)
      if (edited) problems.push(`${edited}, in ${before}|${sql.slice(end)}`)
      // Before the rest is written, its tables, their columns and the names it defines are not known yet: only
      // keywords are looked for then.
      const keyword = !before.endsWith('.') && context.vocabulary.keywords.some(({ name }) => name === word.text.toLowerCase())
      const written = word.kind === 'made' || word.table || keyword ? typeWord(before, '', word) : null
      if (written) problems.push(`${written}, in ${before}|`)
    }
    expect(problems).toEqual([])
  })

  it('offers as aliases of its SELECT list only the names DuckDB gives the columns', async () => {
    const { sql, words } = wordsOf(marked)
    if (!/^(select|from|with)\b/.test(sql)) return
    const events = await runIn(session, `begin; ${sql}`, 'check')
    await runIn(session, 'rollback', 'check')
    const names = events.flatMap((event) => (event.type === 'resultStart' ? event.columns.map(({ name }) => name.toLowerCase()) : []))
    // At each word of the statement outside brackets, where the query's own select list is the one in scope, and in an
    // ORDER BY after its end.
    const places = words.filter(({ start }) => depthAt(sql, start) === 0).map(({ start }) => [sql, start] as const)
    places.push([`${sql} order by `, sql.length + 10])
    const offered = places.flatMap(([text, offset]) =>
      complete(text, offset, context).items.filter(({ detail }) => detail === 'alias in SELECT').map(({ label }) => label)
    )
    expect([...new Set(offered)].filter((alias) => !names.includes(alias.toLowerCase()))).toEqual([])
  })
})

/** How many brackets are open at `offset` in `sql`, those in strings not counted. */
function depthAt(sql: string, offset: number): number {
  let depth = 0
  let quote: string | null = null
  for (const ch of sql.slice(0, offset)) {
    if (quote !== null) {
      if (ch === quote) quote = null
    } else if (ch === "'" || ch === '"') quote = ch
    else if (ch === '(') depth++
    else if (ch === ')') depth--
  }
  return depth
}

describe('where a table is named', () => {
  /** What the editor shows when the word before `|` is typed a letter at a time: the list that opened by itself. */
  const shownAt = (marked: string): { shown: CompletionItem[] | null; typed: string } => {
    const at = marked.indexOf('|')
    const before = marked.slice(0, at).replace(/\w+$/, '')
    const typed = marked.slice(before.length, at)
    let shown: CompletionItem[] | null = null
    for (let k = 1; k <= typed.length; k++) {
      const text = before + typed.slice(0, k)
      const unasked = offeredUnasked(complete(text, text.length, context), typed.slice(0, k))
      if (shown === null || !shown.some((item) => kept(item, typed.slice(0, k)))) {
        shown = unasked.some((item) => kept(item, typed.slice(0, k))) ? unasked : null
      }
    }
    return { shown, typed }
  }

  // The user's table whose name starts with the letters, and a keyword only where no name does.
  it.each([
    ['select * from l|', 'lineitem'],
    ['select * from la|', 'lateral'],
    ['select * from orders join l|', 'lineitem'],
    ['select * from orders o, l|', 'lineitem'],
    ['drop table i|', 'items'],
    ['drop table if|', 'if'],
    ['alter table i|', 'items'],
    ['drop view i|', 'items'],
    ['describe s|', 'sales'],
    ['describe sel|', 'select'],
    ['summarize f|', 'flights'],
    ['summarize fr|', 'from'],
    // DuckDB takes no table function after DESCRIBE and SUMMARIZE: describe range(3) is an error.
    ['describe se|', 'select'],
    ['summarize se|', 'select'],
    ['describe w|', 'with'],
    ['summarize w|', 'with'],
    ['delete from orders using s|', 'sales'],
    ['merge into orders using s|', 'sales'],
    // DuckDB takes SAMPLE after the USING of a query's FROM, and nothing else there.
    ['select * from orders using s|', 'sample'],
    ['select * from orders o join customers c on true using s|', 'sample'],
    ['select * from orders natural left outer join items using s|', 'sample'],
    ['select * from orders natural full outer join items using s|', 'sample'],
    ['select * from orders natural right outer join items using s|', 'sample'],
    // The name CREATE makes is a new one, which a table that is there already cannot be given.
    ['create table i|', 'if']
  ])('Tab after %s writes %s', (marked, writes) => {
    const { shown, typed } = shownAt(marked)
    expect(shown && tabWrites(shown, typed)).toBe(writes)
  })

  // DuckDB takes no SAMPLE after the USING of DELETE and MERGE, which names a table, nor after the USING a JOIN is
  // waiting for its columns after; and no IF NOT EXISTS after CREATE OR REPLACE.
  it.each([
    ['delete from orders using s|', 'sample'],
    ['merge into orders using s|', 'sample'],
    ['select * from orders join customers using s|', 'sample'],
    ['select * from orders left outer join customers using s|', 'sample'],
    ['select * from orders full outer join customers using s|', 'sample'],
    ['create or replace table i|', 'if']
  ])('%s offers no %s', (marked, word) => {
    const { shown } = shownAt(marked)
    expect((shown ?? []).map(({ label }) => label.toLowerCase())).not.toContain(word)
  })

  // DuckDB takes a table or a query after DESCRIBE and SUMMARIZE, and no call: describe range(3) is an error.
  it.each(['describe |', 'summarize |', 'describe s|', 'summarize r|'])('%s offers no table function', (marked) => {
    const at = marked.indexOf('|')
    const text = marked.slice(0, at)
    const offered = complete(text, at, context).items.filter(({ detail }) => detail?.endsWith('table function'))
    expect(offered.map(({ label }) => label)).toEqual([])
  })

  // The words of a join are read back to its start once, however many there are: time that grows with the length.
  it.each([
    ['many joins', (n: number) => `select * from orders${' natural left outer join items'.repeat(n)} using s`],
    ['many words of one join', (n: number) => `select * from orders natural${' left'.repeat(n)} join items using s`],
    ['many words of a query after DESCRIBE', (n: number) => `describe select * from orders${' natural join items'.repeat(n)} using s`]
  ])('reads %s in time that grows with the length of the statement', (_, statement) => {
    const time = (n: number): number => {
      const sql = statement(n)
      let best = Infinity
      for (let run = 0; run < 3; run++) {
        const started = performance.now()
        const { items } = complete(sql, sql.length, context)
        best = Math.min(best, performance.now() - started)
        expect(items.map(({ label }) => label)).toContain('sample')
      }
      return best
    }
    time(1000)
    const small = time(20_000)
    const large = time(160_000)
    // Eight times the words: about eight times the time, where reading back from each word would take sixty-four.
    expect(large / Math.max(small, 1)).toBeLessThan(24)
    expect(large).toBeLessThan(3000)
  })

  // A table or a parameter named type makes no CREATE TYPE, after whose AS only types would come.
  it('Tab after the AS of CREATE TABLE type writes the query it starts with', () => {
    const { shown, typed } = shownAt('create table type as s|')
    expect(shown && tabWrites(shown, typed)).toBe('select')
  })
})
