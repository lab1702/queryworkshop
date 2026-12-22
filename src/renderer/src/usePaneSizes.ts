import { useEffect, useRef, useState } from 'react'
import { maxExplorerWidth, maxResultsHeight } from './splitter'

/**
 * The sizes of the two panes the splitters size, and the largest they can be. `documentRef` is for the
 * column the results pane is in, whose height limits it.
 */
export function usePaneSizes() {
  const documentRef = useRef<HTMLDivElement>(null)
  const [explorerWidth, setExplorerWidth] = useState(260)
  const [resultsHeight, setResultsHeight] = useState(300)
  // The largest the two panes can be, measured when the window or the document column changes
  // size rather than each time the page is drawn, which is as often as rows arrive.
  const [explorerMax, setExplorerMax] = useState(() => maxExplorerWidth(window.innerWidth))
  const [resultsMax, setResultsMax] = useState(() => maxResultsHeight(800))
  useEffect(() => {
    const measure = (): void => setExplorerMax(maxExplorerWidth(window.innerWidth))
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])
  useEffect(() => {
    const column = documentRef.current
    if (!column) return
    const measure = (): void => setResultsMax(maxResultsHeight(column.clientHeight))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(column)
    return () => observer.disconnect()
  }, [])
  return { documentRef, explorerWidth, setExplorerWidth, explorerMax, resultsHeight, setResultsHeight, resultsMax }
}
