/** Monaco's own definition of SQL, which it comes with as a plain module without types. */
declare module 'monaco-editor/languages/definitions/sql/sql.js' {
  import type { languages } from 'monaco-editor/editor/editor.api.js'
  export const conf: languages.LanguageConfiguration
  export const language: languages.IMonarchLanguage & {
    operators: string[]
    builtinFunctions: string[]
    brackets: languages.IMonarchLanguageBracket[]
    tokenizer: Record<string, languages.IMonarchLanguageRule[]>
  }
}
