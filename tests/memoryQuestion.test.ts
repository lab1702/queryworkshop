// Whether closing asks about tables in memory, as it is kept between starts.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readAsksAboutMemory, stopAskingAboutMemory } from '../src/main/memoryQuestion'

let dir: string
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'queryworkshop-question-'))))
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('asks until it is told not to, and again where that cannot be read or kept', () => {
  const path = join(dir, 'memory-question.json')
  expect(readAsksAboutMemory(path)).toBe(true)
  stopAskingAboutMemory(path)
  expect(readAsksAboutMemory(path)).toBe(false)
  writeFileSync(path, '{"ask":')
  expect(readAsksAboutMemory(path)).toBe(true)
  expect(() => stopAskingAboutMemory(join(dir, 'nosuch', 'file.json'))).not.toThrow()
})
