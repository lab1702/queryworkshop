/**
 * In what order completion offers what fits a place in a script: which of DuckDB's hundreds of keywords
 * and functions are the ones people write, and which of them can stand where the cursor is.
 *
 * Where the cursor is, is a guess from the words before it, so this only sorts: a wrong guess puts a
 * suggestion further down, and never leaves it out.
 */

/** Lower comes first. */
export const RANK = {
  /** A keyword that fits the very place, where a name does not: FROM after "select *". */
  expected: 0,
  column: 1,
  alias: 2,
  object: 3,
  /** The functions people use most, their own macros, and the keywords an expression can start with. */
  common: 4,
  /** The other keywords of a query, and columns and aliases of queries the cursor is not in. */
  clause: 5,
  function: 6,
  keyword: 7,
  database: 8,
  /** Functions DuckDB has for itself or for other programs. */
  internal: 9
} as const

const words = (list: string): ReadonlySet<string> => new Set(list.split(' '))

/** Words that start a statement. */
const STATEMENT_WORDS = words(
  'select with from insert update delete create drop alter attach detach use copy explain describe summarize show set ' +
    'reset begin commit rollback pivot unpivot merge truncate call install load pragma export import vacuum analyze ' +
    'checkpoint values'
)

/** Words that start a query inside a statement, or stand between UNION and the next one. */
const QUERY_WORDS = words('select with from values pivot unpivot describe summarize show table all distinct')

/** Words that can follow a finished expression, table or alias. */
const FOLLOWING_WORDS = words(
  'from where group order having limit offset join left right inner full cross natural asof on using and or not ' +
    'in is like ilike between as asc desc nulls union intersect except qualify window over select with values returning ' +
    'pivot unpivot into at'
)

/** Words an expression can start with. */
const EXPRESSION_WORDS = words('distinct case cast not null exists true false interval all')

/** The words of CASE, and of the WHEN MATCHED THEN of a MERGE. */
const CASE_WORDS = words('when then else end')

/** Other words of a query, which stand in one place each. */
const QUERY_PARTS = words('by partition rows filter semi anti lateral recursive materialized')

/** What CREATE, DROP and ALTER are about, and the words that can come before it. */
const DEFINITION_WORDS = words(
  'table view schema macro function type index sequence secret or replace temp temporary unique persistent if not exists'
)

/** What ALTER TABLE t does. */
const ALTERATION_WORDS = words('add drop alter rename column set to type')

/** Words that open the description of a window: OVER (PARTITION BY ... ORDER BY ... ROWS ...). */
const WINDOW_WORDS = words('partition order rows range groups')

/** The types that are keywords. The others, as the user's own, are no keywords and are not offered. */
const TYPE_WORDS = words(
  'integer int bigint smallint tinyint hugeint decimal dec numeric double float real boolean varchar char character text ' +
    'date time timestamp interval blob bit uuid json struct map union enum'
)

/** The statements TRANSACTION can follow. */
const TRANSACTION_WORDS = words('begin start commit rollback abort')

/** What can be said of a column of CREATE TABLE after its type. */
const COLUMN_WORDS = words('primary key unique not null default check references collate generated constraint')

/** Words that start something other than a column in the list of CREATE TABLE. */
export const CONSTRAINT_WORDS = words('primary foreign unique check constraint like')

/** Words that all but always come after a certain other one, which is not finished without them. */
const NEXT_WORDS = new Map<string, ReadonlySet<string>>([
  ['order', words('by')],
  ['group', words('by')],
  ['partition', words('by')],
  ['is', words('null not distinct')],
  ['not', words('null in exists like ilike between')],
  ['nulls', words('first last')],
  ['left', words('join outer')],
  ['right', words('join outer')],
  ['full', words('join outer')],
  ['outer', words('join')],
  ['inner', words('join')],
  ['cross', words('join')],
  ['natural', words('join left right inner full')],
  ['asof', words('join left')],
  ['semi', words('join')],
  ['anti', words('join')],
  ['insert', words('into or')],
  ['merge', words('into')],
  ['similar', words('to')],
  ['primary', words('key')],
  ['foreign', words('key')],
  ['delete', words('from')],
  ['case', words('when')],
  ['at', words('time')],
  // UNPIVOT t ON a, b INTO NAME n VALUE v; INSERT INTO and MERGE INTO are followed by a table, and suggest no keywords.
  ['into', words('name')]
])

/**
 * Words that come after the first word of a statement, where they fit best. Unlike those above, these first words are
 * names anywhere else, as the column "force" is.
 */
const OPENING_WORDS = new Map<string, ReadonlySet<string>>([
  ['show', words('tables all')],
  ['export', words('database')],
  ['import', words('database')],
  ['force', words('checkpoint install')]
])

/** What COMMENT ON is about. */
const COMMENTED_WORDS = words('table view column schema macro function type index sequence database')

/**
 * Words that can follow one that is finished without them: DOUBLE PRECISION and the ZONE of TIME ZONE. Unlike
 * those above, the first word may end what it is part of, as in CAST(x AS DOUBLE) or a column of type TIME.
 */
const COMPLETING_WORDS = new Map<string, ReadonlySet<string>>([
  ['double', words('precision')],
  ['time', words('zone')]
])

/** Words that end an expression, though they are keywords. */
const FINISHED_WORDS = words('null true false end asc desc')

/** Keywords after which something is still to come, besides those listed above. */
const UNFINISHED_WORDS = words(
  'by set lateral lambda column references collate default show describe summarize recursive update table view ' +
    'add drop alter rename to exclude for'
)

/** The functions people write most, of all the kinds. */
const COMMON_FUNCTIONS = words(
  'count sum avg min max median mode stddev quantile_cont first last any_value arg_min arg_max list array_agg string_agg ' +
    'row_number rank dense_rank lag lead first_value last_value ntile coalesce cast try_cast nullif ifnull greatest least if abs round ' +
    'floor ceil sqrt power random length lower upper trim ltrim rtrim lpad rpad left right substring replace concat ' +
    'concat_ws contains starts_with ends_with split_part string_split regexp_matches regexp_replace regexp_extract ' +
    'format printf now today date_trunc date_part date_diff date_add strftime strptime year month week day hour ' +
    'extract unnest len json_extract json_extract_string current_date ' +
    'current_time current_timestamp'
)

/** Of those, the ones written most of all, which come before the others: "su" is SUM more often than SUBSTRING. */
export const AGGREGATES = words('count sum avg min max')

/**
 * What SQL has for the time now, which is written without brackets. DuckDB lists only the first of them, as a function,
 * though it knows them all.
 */
export const NOW: ReadonlyMap<string, string> = new Map([
  ['current_date', 'the date now'],
  ['current_time', 'the time now, with its time zone'],
  ['current_timestamp', 'the date and time now, with its time zone'],
  ['localtime', 'the time now'],
  ['localtimestamp', 'the date and time now']
])

/** Functions that are DuckDB's own business, or there for programs that take it for PostgreSQL. */
const INTERNAL_FUNCTION =
  /^(__|pg_|collate_|icu_|inet_|has_\w+_privilege$|(col|obj|shobj)_description$|format_pg_type$|map_\w*pg_oid$|create_sort_key$|\w+_byte_comparable$|(array_|list_)?grade_up$|variant_(bytes_to|to_parquet)_variant$|variant_(comparator|normalize)$|remap_struct$|txid_current$|vector_type$|invoke$|in_search_path$|index_key$|is_histogram_other_bin$)/

/** Table functions that change or tell of DuckDB itself, which a query reads least of all. */
const ADMINISTRATION =
  /^(duckdb_|pragma_|(register|deregister|create|destroy)_external_|(add|remove)_grammar_|(enable|disable)_(logging|profiling)$|truncate_duckdb_logs$|(force_)?checkpoint$|json_execute_serialized_sql$|read_single_|test_|seq_scan$|arrow_scan|check_peg_|sql_auto_complete$|which_secret$|repeat_row$|icu_calendar_names$|pg_timezone_names$)/

/**
 * What the words before the cursor say can come next: a `statement`, a `query` inside one, a word of a
 * `definition` (CREATE OR REPLACE ...), the description of a `window`, a `type`, what is said of a `column` of
 * CREATE TABLE after its type, what `follows` something finished, or an `expression`.
 */
export type Place = 'statement' | 'query' | 'definition' | 'window' | 'type' | 'column' | 'follows' | 'expression'

export interface Position {
  place: Place
  /** The word before the cursor, in lower case; empty when it is no word. */
  previous: string
  /** The word the statement starts with, after its WITH list if it has one, in lower case. */
  first: string
  /** Whether the cursor is in a CASE that has not ended, or in a MERGE. */
  inCase: boolean
}

/** Whether a word can stand between CREATE, DROP or ALTER and the name that comes after it. */
export function definesNext(word: string): boolean {
  return DEFINITION_WORDS.has(word)
}

/** Whether a word starts a constraint, and no column, in the list of CREATE TABLE. */
export function constrains(word: string): boolean {
  return CONSTRAINT_WORDS.has(word)
}

/** Whether a word finishes what it is a part of, as a name does, so that a clause or an alias can come after it. */
export function finishes(word: string): boolean {
  if (FINISHED_WORDS.has(word)) return true
  return ![FOLLOWING_WORDS, EXPRESSION_WORDS, CASE_WORDS, NEXT_WORDS, UNFINISHED_WORDS].some((list) => list.has(word))
}

/** Where a keyword goes among the suggestions for a position. */
export function keywordRank(word: string, { place, previous, first, inCase }: Position): number {
  if (NEXT_WORDS.get(previous)?.has(word) || COMPLETING_WORDS.get(previous)?.has(word)) return RANK.expected
  if (word === 'transaction' && previous === first && TRANSACTION_WORDS.has(first)) return RANK.expected
  if (previous === first && OPENING_WORDS.get(first)?.has(word)) return RANK.expected
  // SHOW ALL TABLES.
  if (first === 'show' && previous === 'all' && word === 'tables') return RANK.expected
  if (first === 'comment' && (previous === 'comment' ? word === 'on' : previous === 'on' && COMMENTED_WORDS.has(word))) return RANK.expected
  if (place === 'statement' && STATEMENT_WORDS.has(word)) return RANK.expected
  if (place === 'query' && QUERY_WORDS.has(word)) return RANK.expected
  if (place === 'definition' && DEFINITION_WORDS.has(word)) return RANK.expected
  if (place === 'window' && WINDOW_WORDS.has(word)) return RANK.expected
  if (place === 'type') return TYPE_WORDS.has(word) ? RANK.expected : RANK.keyword
  if (place === 'column' && COLUMN_WORDS.has(word)) return RANK.expected
  // ALTER TABLE t RENAME TO u: typed out, TO is no unfinished name of a column, as "total" is.
  if (first === 'alter' && previous === 'rename' && word === 'to') return RANK.expected
  // ALTER TABLE t DROP COLUMN a, where COLUMN can be left out: among the columns.
  if (place === 'expression' && first === 'alter' && word === 'column' && ALTERATION_WORDS.has(previous)) return RANK.column
  if (place === 'follows') {
    if (inCase && CASE_WORDS.has(word)) return RANK.expected
    if (first === 'alter' && ALTERATION_WORDS.has(word)) return RANK.expected
    // UPDATE t SET: by its letters, the SELECT of INSERT INTO t SELECT would come before it.
    if (word === 'set' && (first === 'update' || first === 'merge')) return RANK.expected
    if (FOLLOWING_WORDS.has(word) && !(word === 'select' && first === 'update')) return RANK.expected
  }
  if (EXPRESSION_WORDS.has(word)) return RANK.common
  if ([FOLLOWING_WORDS, CASE_WORDS, QUERY_PARTS].some((list) => list.has(word))) return RANK.clause
  return RANK.keyword
}

/** Where one of DuckDB's functions goes among the suggestions in an expression. */
export function functionRank(name: string): number {
  if (COMMON_FUNCTIONS.has(name.toLowerCase())) return RANK.common
  return INTERNAL_FUNCTION.test(name) ? RANK.internal : RANK.function
}

/** Where one of DuckDB's table functions goes among the names of tables, of which `rank` is the last. */
export function tableFunctionRank(name: string, rank: number): number {
  return ADMINISTRATION.test(name) ? RANK.internal : rank
}
