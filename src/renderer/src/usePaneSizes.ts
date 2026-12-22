import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { loadPaneSizes, savePaneSizes, startingResultsHeight } from './paneSizes'
import type { PaneSizes } from './paneSizes'
import { MIN_DOCUMENT_WIDTH, maxExplorerWidth, maxResultsHeight } from './splitter'

/**
 * The sizes of the two panes the splitters size, and the largest they can be. `documentRef` is for the
 * column the results pane is in, whose height limits it.
 *
 * The sizes the user has chosen are kept for the next launch as they were chosen. In a window without room for one
 * the pane is as large as it can be there, which is not a choice of the user's and does not take its place.
 */
export function usePaneSizes() {
  const documentRef = useRef<HTMLDivElement>(null)
  const [chosen, setChosen] = useState(loadPaneSizes)
  const choose = (size: Partial<PaneSizes>): void => {
    const next = { ...chosen, ...size }
    setChosen(next)
    savePaneSizes(next)
  }
  // The largest the two panes can be, measured when the window or the document column changes
  // size rather than each time the page is drawn, which is as often as rows arrive.
  const [explorerMax, setExplorerMax] = useState(() => maxExplorerWidth(window.innerWidth))
  const [documentHeight, setDocumentHeight] = useState(800)
  useEffect(() => {
    // The stylesheet works out the column's narrowest from the font, which draws figures wider on some systems
    // than on others, so it is read from there rather than assumed: a splitter that said Object Explorer is wider
    // than it is drawn would tell a screen reader the wrong width, and have a stretch at its end that moves nothing.
    // The room is the window's less what stands beside the two panes, as the splitter between them does.
    const measure = (): void => {
      const column = documentRef.current
      const narrowest = column ? Number.parseFloat(getComputedStyle(column).minWidth) : Number.NaN
      const beside = column?.parentElement
        ? [...column.parentElement.children]
            .filter((part) => part !== column && !part.classList.contains('explorer-wrap'))
            .reduce((width, part) => width + part.getBoundingClientRect().width, 0)
        : 0
      setExplorerMax(maxExplorerWidth(window.innerWidth - beside, Number.isFinite(narrowest) ? narrowest : MIN_DOCUMENT_WIDTH))
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])
  // Before the page is first shown, or the results would be seen to change size.
  useLayoutEffect(() => {
    const column = documentRef.current
    if (!column) return
    const measure = (): void => setDocumentHeight(column.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(column)
    return () => observer.disconnect()
  }, [])
  const resultsMax = maxResultsHeight(documentHeight)
  return {
    documentRef,
    explorerWidth: Math.min(chosen.explorerWidth, explorerMax),
    setExplorerWidth: (explorerWidth: number) => choose({ explorerWidth }),
    explorerMax,
    resultsHeight: Math.min(chosen.resultsHeight ?? startingResultsHeight(documentHeight), resultsMax),
    setResultsHeight: (resultsHeight: number) => choose({ resultsHeight }),
    resultsMax
  }
}
