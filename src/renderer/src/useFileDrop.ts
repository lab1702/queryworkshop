import { useEffect, useState } from 'react'

/**
 * Takes the files dropped on the window, given to `onFiles` by their paths; `onNoFiles` is told of a drop of
 * something that is not a file on this computer. Returns whether files are being dragged over the window now.
 * Both functions must stay the same from one drawing of the page to the next.
 */
export function useFileDrop(onFiles: (paths: string[]) => void, onNoFiles: () => void): boolean {
  // Files dragged in from the desktop or a file manager. Handled ahead of the
  // editor, which would otherwise take the drop and insert the file's text.
  const [dropping, setDropping] = useState(false)
  useEffect(() => {
    const hasFiles = (event: DragEvent): boolean => event.dataTransfer?.types.includes('Files') ?? false
    // Said on dragenter too. The browser sends that alone when what is under the pointer has changed,
    // be it that the pointer moved or that the editor drew itself anew, and files let go right then
    // are dropped only if it was answered: with dragover alone, such a drop was lost without a word.
    const onDragOver = (event: DragEvent): void => {
      if (!hasFiles(event)) return
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer!.dropEffect = 'copy'
      setDropping(true)
    }
    const onDragLeave = (event: DragEvent): void => {
      // Leaving the window, not moving between elements inside it.
      if (event.relatedTarget === null) setDropping(false)
    }
    const onDrop = (event: DragEvent): void => {
      if (!hasFiles(event)) return
      event.preventDefault()
      event.stopPropagation()
      setDropping(false)
      const files = Array.from(event.dataTransfer?.files ?? [])
      const paths = files.map((file) => window.queryWorkshop.pathForFile(file)).filter((path) => path !== '')
      if (paths.length > 0) onFiles(paths)
      else onNoFiles()
    }
    window.addEventListener('dragenter', onDragOver, true)
    window.addEventListener('dragover', onDragOver, true)
    window.addEventListener('dragleave', onDragLeave, true)
    window.addEventListener('drop', onDrop, true)
    return () => {
      window.removeEventListener('dragenter', onDragOver, true)
      window.removeEventListener('dragover', onDragOver, true)
      window.removeEventListener('dragleave', onDragLeave, true)
      window.removeEventListener('drop', onDrop, true)
    }
  }, [onFiles, onNoFiles])
  return dropping
}
