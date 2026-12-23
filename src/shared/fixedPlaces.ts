/**
 * The places of a statement where the grammar has a few words of its own, as after ON CONFLICT, in the frame of a
 * window, or in the brackets of COPY's options: which words those are, for completion to put first.
 */
import type { Token } from './completion'
import { cursorBracket, isName, isPunct, openingBracket } from './tokenTests'

/** Words that fit a place. */
export interface FixedWords {
  words: ReadonlySet<string>
  /** Whether hardly anything else can stand there, so that no other keyword is to come first beside them. They come before those in any case. */
  only: boolean
}

const only = (list: string): FixedWords => ({ words: new Set(list.split(' ')), only: true })
const also = (list: string): FixedWords => ({ words: new Set(list.split(' ')), only: false })

/** The units of an INTERVAL, and the parts of a date for extract(). */
const UNITS =
  'year years month months week weeks day days hour hours minute minutes second seconds millisecond milliseconds ' +
  'microsecond microseconds quarter quarters decade decades century centuries millennium millennia'

/** The words before the kind of thing that CREATE makes. */
const BEFORE_KIND = new Set(['or', 'replace', 'temp', 'temporary', 'persistent', 'unique', 'unlogged'])

const FRAMES = new Set(['rows', 'range', 'groups'])

/**
 * The words that fit after token `before` of the statement that starts at `start`; null where any may. `first` is the
 * word the statement starts with after its WITH list, `follows` whether what is before is finished, `inCase` whether a
 * CASE in the same brackets has not ended, and `unit` whether the unit of an INTERVAL is still to come.
 */
export function fixedWords(
  tokens: Token[],
  inside: Int32Array,
  start: number,
  before: number,
  { first, follows, inCase, unit }: { first: string; follows: boolean; inCase: boolean; unit: boolean }
): FixedWords | null {
  if (before < start) return null
  if (unit) return only(UNITS)
  const open = cursorBracket(tokens, inside, start, before)
  const { word } = tokens[before]
  if (open > start) {
    const caller = tokens[open - 1].word
    if (isWindow(tokens, inside, start, open)) return frameWords(tokens, inside, open, before, follows)
    if ((caller === 'cast' || caller === 'try_cast') && follows && !between(tokens, inside, open, before, 'as')) {
      // What is cast may go on, and has to in CASE a WHEN 1 and in a BETWEEN 1.
      return inCase || awaitsAnd(tokens, inside, open, before) ? null : also('as')
    }
    if (caller === 'extract' && before === open) return also(UNITS)
    // count(*) FILTER (WHERE ...), which can do without the word, and not the function filter(list, ...).
    if (caller === 'filter' && before === open && isPunct(tokens[open - 2], ')')) return also('where')
    if (caller === 'extract' && before === open + 1) return only('from')
  }
  // FROM a JOIN b ON, before the OFFSET and ORDER that can follow a table elsewhere.
  if (follows && awaitsCondition(tokens, inside, start, before, open)) return also('on using')
  // GROUP BY GROUPING SETS (...).
  if (word === 'grouping') return also('sets')
  if (first === 'insert') return insertWords(tokens, inside, start, before)
  if (first === 'merge') return mergeWords(tokens, inside, start, before, follows)
  if (first === 'create') return createWords(tokens, inside, start, before)
  if (first === 'attach' && before > start && tokens[before].kind === 'string') return only('as')
  if (first === 'prepare' && before === start + 1) return only('as')
  if (first === 'comment' && follows && before > start + 2 && !between(tokens, inside, start, before, 'is')) return only('is')
  if (first === 'set' && open === -1) {
    // SET threads TO 4, and SET GLOBAL threads TO 4.
    const name = ['global', 'local', 'session'].includes(tokens[start + 1]?.word) ? start + 2 : start + 1
    if (before === name && isName(tokens[name]) && word !== 'variable') return only('to')
  }
  return null
}

/** Whether `word` stands between the tokens `from` and `to`, or is the last, at the level of the brackets of the latter. */
function between(tokens: Token[], inside: Int32Array, from: number, to: number, word: string): boolean {
  for (let k = to; k > from; k--) if (inside[k] === inside[to] && tokens[k].word === word) return true
  return false
}

/** Whether the AND of a BETWEEN in the brackets at `open` is still to come after token `before`. */
function awaitsAnd(tokens: Token[], inside: Int32Array, open: number, before: number): boolean {
  let k = before
  while (k > open && !(inside[k] === open && (tokens[k].word === 'and' || tokens[k].word === 'between'))) k--
  return k > open && tokens[k].word === 'between'
}

/** Whether the bracket at `open` describes a window: OVER (...), WINDOW w AS (...) or WINDOW v AS (...), w AS (...). */
function isWindow(tokens: Token[], inside: Int32Array, start: number, open: number): boolean {
  const { word } = tokens[open - 1]
  if (word === 'over') return true
  if (word !== 'as' || !isName(tokens[open - 2])) return false
  // Back over the windows before it: a comma of a WITH list, or of a select list, leads to another word.
  let k = open - 3
  while (k > start && isPunct(tokens[k], ',') && isPunct(tokens[k - 1], ')')) {
    k = openingBracket(tokens, inside, k - 1) - 1
    if (tokens[k]?.word !== 'as') return false
    k -= 2
  }
  return tokens[k]?.word === 'window'
}

/** The words of the frame of a window: ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW EXCLUDE TIES. */
function frameWords(tokens: Token[], inside: Int32Array, open: number, before: number, follows: boolean): FixedWords | null {
  let frame = before
  // ORDER BY range is a column of that name.
  while (frame > open && !(inside[frame] === open && FRAMES.has(tokens[frame].word) && tokens[frame - 1].word !== 'by' && !isPunct(tokens[frame - 1], ','))) {
    frame--
  }
  if (frame === open) return follows ? also('rows range groups') : null
  const { word } = tokens[before]
  if (before === frame) return only('between unbounded current')
  if (word === 'between' || word === 'and') return only('unbounded current')
  if (word === 'unbounded') return only('preceding following')
  if (word === 'current') return only('row')
  if (word === 'exclude') return only('current group ties no')
  if (word === 'no') return only('others')
  if (between(tokens, inside, frame, before, 'exclude')) return null
  if (['preceding', 'following', 'row'].includes(word)) {
    const more = between(tokens, inside, frame, before, 'between') && !between(tokens, inside, frame, before, 'and')
    return only(more ? 'and' : 'exclude')
  }
  return follows ? only('preceding following') : null
}

/** The words of INSERT OR REPLACE and of ON CONFLICT (a) DO UPDATE SET. */
function insertWords(tokens: Token[], inside: Int32Array, start: number, before: number): FixedWords | null {
  const { word } = tokens[before]
  const previous = tokens[before - 1]?.word
  if (word === 'or' && previous === 'insert') return only('replace ignore')
  if (word === 'on') return awaitsCondition(tokens, inside, start, before - 1, inside[before]) ? null : only('conflict')
  if (word === 'conflict') return only('do')
  // INSERT INTO t BY NAME, and VALUES (1) ON CONFLICT before the ORDER BY and OFFSET that VALUES can have as well.
  if (inside[before] === -1 && isName(tokens[before]) && nameStart(tokens, before) - 1 === intoOf(tokens, start)) return also('by')
  if (isPunct(tokens[before], ')') && valuesBefore(tokens, inside, before)) return also('on returning')
  if (word === 'do') return only('update nothing')
  if (word === 'update' && previous === 'do') return only('set')
  if (word === 'default' && inside[before] === -1) return only('values')
  if (word === 'by' && previous !== 'order' && previous !== 'group' && previous !== 'partition') return only('name position')
  if (isPunct(tokens[before], ')') && tokens[openingBracket(tokens, inside, before) - 1]?.word === 'conflict') return only('do where')
  // ON CONFLICT (a) WHERE a > 0 DO UPDATE.
  if (between(tokens, inside, start, before, 'conflict') && !between(tokens, inside, start, before, 'do')) return also('do')
  return null
}

/** The first token of the name, with the schema in front of it, that ends at token `at`. */
function nameStart(tokens: Token[], at: number): number {
  let k = at
  while (isPunct(tokens[k - 1], '.') && isName(tokens[k - 2])) k -= 2
  return k
}

/** The INTO of the INSERT that starts at or after token `start`; -1 before it is written. */
function intoOf(tokens: Token[], start: number): number {
  return tokens.findIndex(({ word }, k) => k > start && word === 'into')
}

/** Whether the bracket closed at token `close` is a row of VALUES: VALUES (1), (2). */
function valuesBefore(tokens: Token[], inside: Int32Array, close: number): boolean {
  let k = openingBracket(tokens, inside, close) - 1
  while (isPunct(tokens[k], ',') && isPunct(tokens[k - 1], ')')) k = openingBracket(tokens, inside, k - 1) - 1
  return tokens[k]?.word === 'values'
}

/** Whether a join up to token `before`, directly in the bracket `open`, is still to be given its condition. */
function awaitsCondition(tokens: Token[], inside: Int32Array, start: number, before: number, open: number): boolean {
  for (let k = before; k >= start && k > open; k--) {
    if (inside[k] !== open || isPunct(tokens[k - 1], '.')) continue
    const { word } = tokens[k]
    if (['on', 'using', 'from', 'where', 'select'].includes(word)) return false
    if (word !== 'join') continue
    let kind = k - 1
    while (['inner', 'left', 'right', 'full', 'outer', 'semi', 'anti', 'asof'].includes(tokens[kind]?.word ?? '')) kind--
    return !['cross', 'natural', 'positional'].includes(tokens[kind]?.word ?? '')
  }
  return false
}

/** The words of MERGE's WHEN [NOT] MATCHED [BY SOURCE] THEN and of what comes after it. Not those of a CASE. */
function mergeWords(tokens: Token[], inside: Int32Array, start: number, before: number, follows: boolean): FixedWords | null {
  if (inside[before] !== -1) return null
  const { word } = tokens[before]
  const previous = tokens[before - 1]?.word
  // The WHEN it belongs to, unless a CASE comes first.
  let when = before
  let ended = 0
  for (; when >= 0 && !isPunct(tokens[when], ';'); when--) {
    if (inside[when] !== -1) continue
    if (tokens[when].word === 'end') ended++
    else if (tokens[when].word === 'case' && ended-- === 0) return null
    else if (tokens[when].word === 'when' && ended === 0) break
  }
  if (tokens[when]?.word !== 'when') {
    if (!follows) return null
    if (!between(tokens, inside, start, before, 'using')) return also('using')
    return between(tokens, inside, start, before, 'on') ? also('when') : also('on using')
  }
  if (word === 'when') {
    // CASE a WHEN: a CASE further back is open.
    for (let k = when; k >= 0 && !isPunct(tokens[k], ';'); k--) {
      if (tokens[k].word === 'end') ended++
      else if (tokens[k].word === 'case' && ended-- === 0) return null
    }
    return only('matched not')
  }
  if (word === 'not' && before === when + 1) return only('matched')
  if (word === 'matched') return only(previous === 'not' ? 'then and by' : 'then and')
  if (word === 'by') return only(previous === 'insert' || previous === 'update' ? 'name position' : 'source target')
  if ((word === 'source' || word === 'target') && previous === 'by') return only('then and')
  if (word === 'then' && ['matched', 'not'].includes(tokens[when + 1]?.word)) return only('update delete insert do')
  if (word === 'do') return only('nothing')
  if (word === 'update') return only('set by')
  if (word === 'insert') return only('values by default')
  return null
}

/** The words after the name of what CREATE makes, and after the brackets that come next. */
function createWords(tokens: Token[], inside: Int32Array, start: number, before: number): FixedWords | null {
  let k = start + 1
  while (BEFORE_KIND.has(tokens[k]?.word ?? '')) k++
  const kind = tokens[k]?.word ?? ''
  if (tokens[k + 1]?.word === 'if') {
    // CREATE TABLE IF: NOT EXISTS comes next, and then the name.
    if (before <= k + 2) return null
    if (tokens[k + 3]?.word === 'exists') k += 3
  }
  k++
  // The name, which may have its schema in front.
  if (k > before || !isName(tokens[k])) return null
  while (isPunct(tokens[k + 1], '.') && isName(tokens[k + 2])) k += 2
  if (before === k) {
    if (kind === 'index') return only('on')
    if (kind === 'view' || kind === 'table' || kind === 'type') return only('as')
    return kind === 'sequence' ? only('start increment minvalue maxvalue cycle no') : null
  }
  const closes = isPunct(tokens[before], ')') && openingBracket(tokens, inside, before) === k + 1
  return closes && ['view', 'table', 'macro', 'function'].includes(kind) ? only('as') : null
}

/** Options of COPY ... TO, each of at least one of the formats DuckDB writes itself. */
export const COPY_TO_OPTIONS = (
  'format header delimiter quote escape force_quote nullstr null dateformat timestampformat prefix suffix new_line ' +
  'compression compression_level row_group_size row_group_size_bytes row_groups_per_file parquet_version field_ids ' +
  'kv_metadata array partition_by write_partition_columns overwrite overwrite_or_ignore append filename_pattern ' +
  'file_extension file_size_bytes per_thread_output use_tmp_file return_files preserve_order'
).split(' ')

/** Of those, the ones that are on or off. */
export const COPY_SWITCHES = new Set(
  (
    'header array write_partition_columns overwrite overwrite_or_ignore append per_thread_output use_tmp_file return_files preserve_order'
  ).split(' ')
)

/** The options of COPY and of the readers of files that are written most, which come before the others. */
export const COMMON_OPTIONS = new Set(
  (
    'format header delim delimiter sep quote nullstr columns types skip all_varchar union_by_name filename ' +
    'hive_partitioning ignore_errors compression partition_by overwrite_or_ignore'
  ).split(' ')
)

const COMPRESSIONS = 'uncompressed snappy gzip zstd brotli lz4'.split(' ')

/** What an option of a COPY can be set to, where those are a few words; null for any other. */
export function copyValues(option: string): string[] | null {
  if (option === 'format') return ['csv', 'parquet', 'json']
  return option === 'compression' ? COMPRESSIONS : null
}

/**
 * Whether the cursor after token `before` is in the brackets of the options of COPY t TO 'f.csv' (...): which way it
 * copies, and the option whose value comes next, or null for where the name of one does.
 */
export function copyOptionAt(
  tokens: Token[],
  inside: Int32Array,
  start: number,
  before: number
): { way: 'to' | 'from'; open: number; option: string | null } | null {
  if (tokens[start]?.word !== 'copy') return null
  const open = cursorBracket(tokens, inside, start, before)
  if (open === -1 || inside[open] !== -1) return null
  let way = open - 1
  while (way > start && !(inside[way] === -1 && (tokens[way].word === 'to' || tokens[way].word === 'from'))) way--
  // COPY t (a, b), whose brackets hold columns, and COPY (SELECT ...).
  if (way === start || way === open - 1) return null
  const found = { way: tokens[way].word as 'to' | 'from', open }
  if (before === open || isPunct(tokens[before], ',')) return { ...found, option: null }
  const names = before - 1 === open || (isPunct(tokens[before - 1], ',') && inside[before - 1] === open)
  return names && tokens[before].kind === 'word' ? { ...found, option: tokens[before].word } : null
}

/**
 * Where only the name of a column of one table can stand: the columns that INSERT INTO t (a, b), COPY t (a, b),
 * ON CONFLICT (a) and SET a = 1, b = 2 name. `clause` is the word that starts the clause the cursor is in, or -1.
 */
export function columnListAt(
  tokens: Token[],
  inside: Int32Array,
  start: number,
  before: number,
  first: string,
  clause: number
): { of: 'into' | 'update' | 'copy'; from: number; mayBeQuery: boolean } | null {
  if (before <= start) return null
  const open = cursorBracket(tokens, inside, start, before)
  const next = before === open || isPunct(tokens[before], ',')
  if (open > start && next) {
    const opener = tokens[open - 1].word
    if (opener === 'conflict') return { of: 'into', from: open, mayBeQuery: false }
    if (first === 'merge' && opener === 'insert') return { of: 'into', from: open, mayBeQuery: false }
    if (tokens[clause]?.word !== 'set' && opener === 'set') return setList(tokens, open - 1, first, open)
    // Back over the name in front of the bracket, and its alias: INSERT INTO s.t AS x (a).
    let k = open - 1
    if (tokens[k - 1]?.word === 'as' && isName(tokens[k])) k -= 2
    while (isName(tokens[k]) && isPunct(tokens[k - 1], '.')) k -= 2
    if (isName(tokens[k]) && tokens[k - 1]?.word === 'into') return { of: 'into', from: open, mayBeQuery: before === open }
    if (isName(tokens[k]) && k === start + 1 && tokens[start].word === 'copy') return { of: 'copy', from: open, mayBeQuery: false }
  }
  if (clause !== -1 && tokens[clause].word === 'set' && (before === clause || isPunct(tokens[before], ','))) return setList(tokens, clause, first, clause)
  return null
}

/** The same for the columns after the SET at token `set`, which is not that of a setting. */
function setList(tokens: Token[], set: number, first: string, from: number): ReturnType<typeof columnListAt> {
  if (!['update', 'insert', 'merge'].includes(first)) return null
  // ON CONFLICT DO UPDATE SET and WHEN MATCHED THEN UPDATE SET change the table named after INTO.
  let update = set
  while (update > 0 && tokens[update].word !== 'update') update--
  return { of: ['do', 'then'].includes(tokens[update - 1]?.word ?? '') ? 'into' : 'update', from, mayBeQuery: false }
}
