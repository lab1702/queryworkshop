/** How the calls of a function are written, for the list of suggestions, the hint while its arguments are typed, and a hover. */
import type { CatalogMacro, FunctionHelp, FunctionSignature, MacroParameter, Vocabulary } from './protocol'

/** A table function with more parameters than this has options: all but the first are written by name, as header = true. */
const MOST_PARAMETERS = 8

/** A parameter that is one of more types than this is shown without them, and they are listed apart. */
const MOST_TYPES = 3

/** The functions by name, made once for each vocabulary the engine sends. */
const byName = new WeakMap<Vocabulary, Map<string, FunctionHelp>>()

/** What is known of one of DuckDB's functions, whose name counts in any letter case. */
export function helpOf(vocabulary: Vocabulary, name: string): FunctionHelp | undefined {
  let index = byName.get(vocabulary)
  if (!index) {
    index = new Map(vocabulary.help.map((help) => [help.name.toLowerCase(), help]))
    byName.set(vocabulary, index)
  }
  return index.get(name.toLowerCase())
}

/**
 * The order the ways to call a function are shown in, as DuckDB's own is not the same each time: the shortest first,
 * which is the simplest.
 */
export function shortestFirst(a: FunctionSignature, b: FunctionSignature): number {
  const written = ({ parameters }: FunctionSignature): string => parameters.map(({ name }) => name).join()
  return a.parameters.length - b.parameters.length || (written(a) < written(b) ? -1 : 1)
}

/** The overloads of a user's macro, of which DuckDB tells the types only where the macro says them. */
export function macroSignatures(macro: CatalogMacro): FunctionSignature[] {
  const signature = (parameters: MacroParameter[]): FunctionSignature => ({
    parameters: parameters.map(({ name, type }) => ({ name, types: type === null ? [] : [type] })),
    more: null,
    returns: [],
    table: macro.table
  })
  return macro.overloads.map(signature).sort(shortestFirst)
}

/** Those of the signatures that are called after FROM, or in an expression; all of them when there are none such. */
export function signaturesFor(signatures: FunctionSignature[], asTable: boolean): FunctionSignature[] {
  const fitting = signatures.filter(({ table }) => table === asTable)
  return fitting.length > 0 ? fitting : signatures
}

/** Whether all but the first of a signature's parameters are options, written by name. */
export function hasOptions({ table, parameters }: FunctionSignature): boolean {
  return table && parameters.length > MOST_PARAMETERS
}

/** Some parameters DuckDB has no name for, and calls col0, col1 and so on. */
const unnamed = (name: string): boolean => /^col\d+$/.test(name)

/** A signature as it is written in full, and where in it each parameter is. */
export interface WrittenSignature {
  label: string
  /** The parameters shown: where each is in the label, and the index it has in the signature; -1 for "any more". */
  parameters: { start: number; end: number; index: number }[]
}

/**
 * Writes a signature with its types: "round(x, precision INTEGER)". Of one with options only the first parameter is
 * shown, and `option`, the index of the one that is being typed, as read_csv has more than fifty.
 */
export function writeSignature(name: string, signature: FunctionSignature, option = -1): WrittenSignature {
  const written: WrittenSignature = { label: `${name}(`, parameters: [] }
  const add = (text: string, index: number): void => {
    if (written.parameters.length > 0) written.label += ', '
    const start = written.label.length
    written.label += text
    written.parameters.push({ start, end: written.label.length, index })
  }
  signature.parameters.forEach((parameter, index) => {
    if (hasOptions(signature) && index > 0 && index !== option) return
    const types = parameter.types.length > MOST_TYPES ? '' : parameter.types.join(' | ')
    add(unnamed(parameter.name) && types !== '' ? types : `${parameter.name}${types === '' ? '' : ` ${types}`}`, index)
  })
  if (signature.more !== null) add(`[${signature.more}, ...]`, -1)
  if (hasOptions(signature)) written.label += ', ...'
  written.label += signature.returns.length === 1 ? `) → ${signature.returns[0]}` : ')'
  return written
}

/** The parameters of a signature by their names alone: "(part, timestamp)". */
function names(signature: FunctionSignature): string {
  const shown = hasOptions(signature) ? signature.parameters.slice(0, 1) : signature.parameters
  const list = shown.map(({ name, types }) => (unnamed(name) && types.length > 0 ? types[0] : name))
  if (signature.more !== null || hasOptions(signature)) list.push('...')
  return `(${list.join(', ')})`
}

/**
 * The parameters of a function, short enough to stand beside its name: "(string) or (string, characters)", and how
 * many more ways there are to call it. Empty when nothing is known of them.
 */
export function parametersShort(signatures: FunctionSignature[]): string {
  const lists = [...new Set(signatures.map(names))]
  const more = lists.length > 2 ? ` or ${lists.length - 1} more` : ''
  return `${lists.slice(0, more ? 1 : 2).join(' or ')}${more}`
}

/** What a function does, and a call of it, as Markdown, which DuckDB's own descriptions are. */
export function describeFunction({ description, example }: FunctionHelp): string {
  return [description, example === null ? null : codeBlock(example)].filter((part) => part).join('\n\n')
}

/** SQL as a block of code in Markdown. A name in it may have a line break, or as many backticks as end the block. */
export function codeBlock(sql: string): string {
  const fence = '`'.repeat(Math.max(3, ...[...sql.matchAll(/`+/g)].map(([run]) => run.length + 1)))
  return `${fence}sql\n${sql.replace(/[\r\n]+/g, ' ')}\n${fence}`
}

/** Text that is not ours, such as a name, to stand in Markdown as it is. */
export function plainText(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/[\\`*_{}[\]()#+\-.!|<>~&:]/g, '\\$&')
}
