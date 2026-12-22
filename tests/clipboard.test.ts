// Text put on the clipboard: on Windows it is seen to that it got there, as Electron does not tell when it did not.
import { describe, expect, it, vi } from 'vitest'
import { CLIPBOARD_HELD, clipboardWriter } from '../src/main/clipboard'

/** A clipboard that another program holds for the first `held` writes, and says nothing of it, as Electron does. */
function fakeClipboard(held = 0) {
  const state = { text: 'before', writes: 0, reads: 0 }
  return {
    state,
    writeText: async (text: string): Promise<void> => {
      // As Windows has it: up to a NUL, and with a mark for half a character.
      if (++state.writes > held) state.text = Buffer.from(text.split('\0')[0]).toString()
    },
    readText: async (): Promise<string> => {
      state.reads++
      return state.text
    }
  }
}
const noPause = async (): Promise<void> => undefined

describe('putting text on the clipboard of Windows', () => {
  it('writes once when nobody holds it, whatever is in the text', async () => {
    for (const text of ['a\r\nb', '', 'half \uD83D of one', 'half \uDE00', '😀', 'cut\0off']) {
      const clipboard = fakeClipboard()
      await clipboardWriter(clipboard, 'win32', noPause)(text)
      expect(clipboard.state.writes, JSON.stringify(text)).toBe(1)
    }
  })

  it('tries again while another program holds it for a moment', async () => {
    const clipboard = fakeClipboard(3)
    await clipboardWriter(clipboard, 'win32', noPause)('mine')
    expect(clipboard.state.text).toBe('mine')
  })

  it('fails when that goes on', async () => {
    const clipboard = fakeClipboard(Infinity)
    await expect(clipboardWriter(clipboard, 'win32', noPause)('mine')).rejects.toThrow(CLIPBOARD_HELD)
    expect(clipboard.state.text).toBe('before')
  })

  it('does not write over what was copied after it', async () => {
    const clipboard = fakeClipboard(1)
    const waiting: (() => void)[] = []
    const write = clipboardWriter(clipboard, 'win32', () => new Promise((done) => void waiting.push(done)))
    const first = write('first')
    await vi.waitFor(() => expect(waiting).toHaveLength(1))
    await write('second')
    waiting[0]()
    await first
    expect(clipboard.state.text).toBe('second')
  })
})

it('is not read elsewhere, where nobody can hold it, and a failure is passed on', async () => {
  const clipboard = fakeClipboard(Infinity)
  await clipboardWriter(clipboard, 'darwin', noPause)('mine')
  expect(clipboard.state).toMatchObject({ writes: 1, reads: 0 })
  const refusing = { ...clipboard, writeText: () => Promise.reject(new Error('no display')) }
  await expect(clipboardWriter(refusing, 'linux', noPause)('mine')).rejects.toThrow('no display')
})
