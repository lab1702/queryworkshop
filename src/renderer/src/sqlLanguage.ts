/// <reference path="./monacoSql.d.ts" />
/**
 * How the editor tells the words of a script apart, to colour them. Monaco's own SQL is that of SQL Server: it
 * leaves words of DuckDB's plain, such as QUALIFY and ILIKE, and colours many as keywords that in DuckDB are
 * ordinary names, such as KEY, DAY and LOAD. Its rules for comments, strings, numbers and quoted names are used as they
 * are; which words are keywords is said here.
 *
 * The list is picked by hand and not taken from DuckDB's own keywords, of which most can be the name of a column.
 * A word that can is coloured only where it is a keyword for sure: at the start of a statement, after CREATE, or
 * beside the word it goes with. Where that cannot be told, it is left plain.
 */
import type { languages } from 'monaco-editor/editor/editor.api.js'
import { conf, language as base } from 'monaco-editor/languages/definitions/sql/sql.js'

const words = (list: string): string[] => list.split(' ')

/** Keywords wherever they are: those DuckDB takes as no name, and others that are hardly ever one. */
const KEYWORDS = words(
  'add alter analyse analyze array as asc asymmetric at attach authorization begin both by cascade case cast ' +
    'check collate collation column commit concurrently constraint create default deferrable delete desc describe ' +
    'detach distinct do drop else end escape exclude false fetch for foreign freeze from generated go group ' +
    'having if initially insert into lambda lateral leading limit materialized merge nulls offset on only order ' +
    'over partition placing pragma primary qualify recursive references rename replace restrict returning ' +
    'rollback select set show summarize symmetric table tablesample then to trailing true truncate try_cast ' +
    'unique update using values variadic verbose when where window with within without current_catalog ' +
    'current_date current_role current_schema current_time current_timestamp current_user localtime ' +
    'localtimestamp session_user'
)

/** Types. DATE, TIME and TIMESTAMP are also names of columns, and are coloured all the same, as SSMS does. */
const TYPES = words(
  'bigint bit boolean char character date decimal double float hugeint int integer interval numeric real smallint struct ' +
    'time timestamp timestamptz tinyint ubigint uhugeint uinteger usmallint utinyint varchar'
)

/** Words DuckDB joins and compares with, which are coloured as Monaco colours JOIN and LIKE. */
const OPERATORS = words('asof positional semi anti natural ilike glob similar overlaps isnull notnull pivot_wider pivot_longer')

/** What Monaco takes for an operator that is none in DuckDB, where some are functions or names. */
const NO_OPERATORS = words('apply contains freetext matched')

/** Functions besides those Monaco knows, which it takes for keywords. All are coloured only where they are called. */
const FUNCTIONS = words('contains extract overlay position trim try_cast')

/** What Monaco takes for a function that is a keyword or a type before a bracket. */
const NO_FUNCTIONS = words('update collate char nchar')

/** Words that are keywords, or types, before a bracket, and otherwise names. */
const BEFORE_BRACKET = words('columns enum filter map row')

/** Words that start a statement, and are names anywhere else. */
const STATEMENTS = words('call checkpoint copy deallocate execute export import install load prepare reset use vacuum')

/** Words that can come before those that start a statement. */
const PREFIXES = words('explain analyze force')

/** Words that start a statement about something, which the next word names. */
const DEFINING = words('create drop alter comment begin commit rollback abort')

/** What such a statement can be about, with the words before it. Most are names anywhere else. */
const DEFINED = words(
  'replace temp temporary persistent unique if on table view macro function type schema sequence index secret database ' +
    'column materialized recursive transaction work'
)

/** Words that are keywords beside each other, of which one is a name when it is alone. */
const PHRASES = [
  'on conflict',
  'do nothing',
  'primary key',
  'foreign key',
  'using key',
  'using sample',
  'nulls first',
  'nulls last',
  'ignore nulls',
  'respect nulls',
  'when matched',
  'not matched',
  'time zone',
  'with ordinality',
  'grouping sets',
  'double precision',
  'current row',
  'unbounded preceding',
  'unbounded following'
]

/** A character a word can have after its first, letters of any language among them as DuckDB takes them. */
const PART = '(?:[\\w@#$]|[^\\s\\x00-\\x7f])'
const WORD = new RegExp(`${PART}+`)
/** A name as it can come after a dot, where a digit would make it a number. */
const NAME = `(?:[A-Za-z_]|[^\\s\\x00-\\x7f])${PART}*`
/** Where a word ends. */
const END = `(?!${PART})`

const phraseRule = (phrase: string): languages.IMonarchLanguageRule => {
  const [first, second] = phrase.split(' ')
  return [new RegExp(`(${first})(\\s+)(${second})${END}`), ['keyword', 'white', 'keyword']]
}

/** Monaco's `list`, which is in capitals, without the words of `not`. */
const without = (list: string[], not: string[]): string[] => list.map((word) => word.toLowerCase()).filter((word) => !not.includes(word))

/**
 * What the editor closes by itself: Monaco's brackets and quotes, but not in a string, a comment or a name in quotes,
 * where they are characters like any other. A bracket closed there would push the closing quote typed next out of its
 * place, and leave characters nobody typed behind the statement.
 */
export const duckdbConfiguration: languages.LanguageConfiguration = {
  ...conf,
  autoClosingPairs: conf.autoClosingPairs!.map(({ open, close }) => ({ open, close, notIn: ['string', 'comment'] }))
}

/** The tag of a string between dollars: $$ or $tag$. */
const DOLLARS = '\\$(?:[A-Za-z_]\\w*)?\\$'

export const duckdbLanguage: languages.IMonarchLanguage = {
  ...base,
  keywords: [...KEYWORDS, ...TYPES],
  operators: [...without(base.operators, NO_OPERATORS), ...OPERATORS],
  builtinFunctions: [...without(base.builtinFunctions, NO_FUNCTIONS), ...FUNCTIONS],
  beforeBracket: BEFORE_BRACKET,
  statements: STATEMENTS,
  prefixes: PREFIXES,
  defining: DEFINING,
  defined: DEFINED,
  brackets: [...base.brackets, { open: '{', close: '}', token: 'delimiter.curly' }],
  start: 'statement',
  tokenizer: {
    ...base.tokenizer,
    /** Where a statement starts, as at the top of the script and after a semicolon. */
    statement: [
      { include: '@comments' },
      { include: '@whitespace' },
      [/;/, 'delimiter'],
      [
        WORD,
        {
          cases: {
            '@prefixes': 'keyword',
            '@defining': { token: 'keyword', switchTo: '@definition' },
            '@statements': { token: 'keyword', switchTo: '@root' },
            '@default': { token: '@rematch', switchTo: '@root' }
          }
        }
      ],
      [/./, { token: '@rematch', switchTo: '@root' }]
    ],
    /** After CREATE, DROP and the like, up to the name of what the statement is about. */
    definition: [
      { include: '@comments' },
      { include: '@whitespace' },
      [
        WORD,
        {
          cases: {
            '@operators': 'operator',
            '@defined': 'keyword',
            '@default': { token: '@rematch', switchTo: '@root' }
          }
        }
      ],
      [/./, { token: '@rematch', switchTo: '@root' }]
    ],
    root: [
      // GO alone on its line ends a statement as a semicolon does.
      [/^\s*go(?=\s*;?\s*(?:--.*)?$)/, { token: 'keyword', switchTo: '@statement' }],
      { include: '@comments' },
      { include: '@whitespace' },
      [/;/, { token: 'delimiter', switchTo: '@statement' }],
      // What comes after a dot is a name, whatever it reads, and what comes after :: a type.
      [new RegExp(`(\\.)(\\s*)(${NAME})`), ['delimiter', 'white', 'identifier']],
      [new RegExp(`(::)(\\s*)(${NAME})`), ['operator', 'white', 'keyword']],
      // In e'it\'s' a backslash has the quote after it be a part of the string, and in $$it's$$ any quote is. Before what
      // follows, which takes $tag for the name of a parameter.
      [/e'/, { token: 'string', next: '@escapeString' }],
      [new RegExp(`(${DOLLARS})`), { token: 'string', next: '@dollarString.$1' }],
      { include: '@pseudoColumns' },
      // The size of a window: 3 PRECEDING, and ROWS BETWEEN.
      [new RegExp(`(\\d+)(\\s+)(preceding|following)${END}`), ['number', 'white', 'keyword']],
      [/(?:rows|range|groups)(?=\s+(?:between|unbounded|current|\d))/, 'keyword'],
      { include: '@numbers' },
      { include: '@strings' },
      // Only quotes make a name: what SQL Server has in [ ] is a list in DuckDB.
      [/"/, { token: 'identifier.quote.string', next: '@quotedIdentifier' }],
      ...PHRASES.map(phraseRule),
      [
        new RegExp(`${NAME}(?=\\s*[({])`),
        {
          cases: {
            '@builtinFunctions': 'predefined',
            '@beforeBracket': 'keyword',
            '@operators': 'operator',
            '@keywords': 'keyword',
            '@default': 'identifier'
          }
        }
      ],
      [WORD, { cases: { '@operators': 'operator', '@keywords': 'keyword', '@default': 'identifier' } }],
      [/,|\./, 'delimiter'],
      [/[()[\]{}]/, '@brackets'],
      [/[<>=!%&+\-*/|~^]/, 'operator']
    ],
    // Coloured as a name, for its first word, and by the last one a string to Monaco, which then closes no brackets in it.
    quotedIdentifier: [
      [/[^"]+/, 'identifier.string'],
      [/""/, 'identifier.string'],
      [/"/, { token: 'identifier.quote.string', next: '@pop' }]
    ],
    escapeString: [
      [/[^'\\]+|\\.|\\$|''/, 'string'],
      [/'/, { token: 'string', next: '@pop' }]
    ],
    dollarString: [
      [/[^$]+/, 'string'],
      [new RegExp(DOLLARS), { cases: { '$0==$S2': { token: 'string', next: '@pop' }, '@default': { token: '@rematch', next: '@dollarText' } } }],
      [/\$/, 'string']
    ],
    /** One dollar that does not start the end of the string, though the next may: $a$$ in $$ ... $a$$. */
    dollarText: [[/\$/, { token: 'string', next: '@pop' }]]
  }
}
