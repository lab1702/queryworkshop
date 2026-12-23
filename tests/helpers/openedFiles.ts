/** Data files opened as the page opens them, with the real engine to run their previews and to answer what is asked of them. */
import type { EngineSession } from '../../src/engine/session'
import { fileOpening } from '../../src/renderer/src/fileOpening'
import type { Page } from '../../src/renderer/src/page'
import type { ShownResult } from '../../src/renderer/src/runs'
import type { Notice } from '../../src/renderer/src/state/model'
import { end, errors, inSession } from './engineSession'

export interface Opened {
  /** The text of the query window with the preview, as it is in the end. */
  text: string
  /** What the preview of the first file showed, or undefined where it failed. */
  preview?: ShownResult
  /** What the status bar says, with all that is behind it, and the query it offers. */
  notice: string
  offered?: string
}

/** Opens these files with one drop, in a query window of this name, and waits until all there is to say of them is said. */
export async function opened(session: EngineSession, paths: string[], tabId = 'preview'): Promise<Opened> {
  const { run } = inSession(() => session)
  let text = ''
  let notice: Notice | undefined
  let shown: ShownResult[] = []
  let failed = false
  let asked = 0
  let over = (): void => undefined
  const done = new Promise<void>((resolve) => (over = resolve))
  /** Over once nothing is asked for that is not answered, and what came of the answers is done. */
  const settle = (): void => void setImmediate(() => (asked === 0 ? over() : undefined))
  const page = {
    state: () => ({ vocabulary: { keywords: [] }, tabs: [{ id: 'preview', database: 'memory' }], activeId: 'preview', catalog: [], engine: { database: 'memory' } }),
    dispatch: (action: { type: string; notice?: Notice }) => {
      if (action.type === 'notice') notice = action.notice
    },
    engine: {
      request: async (request: { type: 'skippedRows' | 'fileReading' | 'fileKeeping' | 'filePreview' | 'isBlank'; path: string; padded: boolean }) => {
        asked++
        try {
          return await (request.type === 'fileReading' ? session.fileReading(request) : session[request.type](request.path))
        } finally {
          asked--
          settle()
        }
      }
    },
    switches: { pending: () => false },
    editor: () => ({ snapshot: () => ({ text }), replaceText: (_id: string, sql: string) => (text = sql) })
  }
  const openQueryWindow = (sql: string, _database: unknown, _run: unknown, ended: (status: string, id: string, results: ShownResult[], why?: string) => void): boolean => {
    text = sql
    void run(sql, tabId).then((events) => {
      shown = events.flatMap((event) => (event.type === 'resultStart' ? [{ columns: event.columns.map(({ name }) => name), rows: [] }] : []))
      for (const event of events) if (event.type === 'rows') shown[event.resultId].rows.push(...event.rows)
      failed = end(events).status !== 'ok'
      ended(end(events).status, 'preview', shown, errors(events)[0])
      settle()
    })
    return true
  }
  const files = fileOpening(page as unknown as Page, {} as never, { openQueryWindow } as never, {} as never)
  await files.openFiles(paths, 'preview')
  await done
  return { text, ...(failed && paths.length === 1 ? {} : { preview: shown[0] }), notice: notice ? `${notice.text}\n${notice.detail ?? ''}` : '', ...(notice?.query === undefined ? {} : { offered: notice.query }) }
}
