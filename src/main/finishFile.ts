/**
 * Giving a results file its chosen name once it is complete. Both processes do this: the main
 * process for the text it writes, and the engine for Parquet. So nothing here may need Electron.
 */
import { chmod, chown, open, rename, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { errorText } from '../shared/text'
import { followLinks } from './paths'
import { plainRefusal, removeFile, writeAll } from './textFiles'

/** How many bytes are moved at a time from the finished file into the one it replaces. */
const COPY_BYTES = 1024 * 1024
/** How long a file that something else holds for a moment gets before renaming it is tried once more. */
const RENAME_RETRY_MS = 250

/**
 * The longest a file's own name may be. Most file systems allow 255: NTFS counts
 * UTF-16 units and the others mostly count bytes, and a name of at most 255
 * UTF-8 bytes is within both.
 */
const NAME_LIMIT = 255

/** As much of the start of `name` as leaves room for `added` after it. */
export function withinLimit(name: string, added: string): string {
  let kept = ''
  let room = NAME_LIMIT - Buffer.byteLength(added)
  for (const char of name) {
    // By whole characters, so that a character is never cut in half.
    room -= Buffer.byteLength(char)
    if (room < 0) break
    kept += char
  }
  return kept
}

/** What is at the path now, a link followed, or null if nothing is. */
async function existing(path: string): Promise<Stats | null> {
  try {
    return await stat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/**
 * Throws, in plain words, if there is a file at the path that cannot be written: one that another
 * program has open and does not share, or one that is read-only. Asked before any results are
 * written, so that the work is not done only to be thrown away.
 */
export async function checkReplaceable(path: string): Promise<void> {
  const now = await existing(path)
  if (now === null) return
  // Opening a pipe would wait for whoever reads it, which may be nobody.
  if (!now.isFile()) throw new Error('There is something with this name already that is not a file.')
  let file: FileHandle
  try {
    file = await open(path, 'r+')
  } catch (error) {
    throw plainRefusal(error)
  }
  await file.close()
}

/**
 * Puts the finished file `part`, which is in the same folder, under the name `path`. A file that is
 * there already keeps who may read and change it, and a name that is a link stays one: the file it
 * leads to is replaced. After success `part` is gone. If it fails, `part` is still there for the caller to remove.
 * `moved` is called each time more of a file that has to be copied is in place, which can take a while.
 */
export function finishFile(part: string, path: string, moved: () => void = () => undefined): Promise<void> {
  const target = followLinks(path)
  // One at a time for each file: two that were copied into it at once would leave some of both there.
  const key = fileKey(target)
  const before = finishing.get(key) ?? Promise.resolve()
  const ending = before.catch(() => undefined).then(() => putInPlace(part, target, moved))
  finishing.set(key, ending)
  const done = (): void => {
    if (finishing.get(key) === ending) finishing.delete(key)
  }
  ending.then(done, done)
  return ending
}

/** The last save that is being put in place, or waits for that, for each file. */
const finishing = new Map<string, Promise<void>>()

/** The same for one file however its folder is written, as by a link to it or by its short name. */
function fileKey(target: string): string {
  let folder = dirname(target)
  try {
    folder = realpathSync.native(folder)
  } catch {
    // Not there: the save fails, and says so.
  }
  const path = join(folder, basename(target))
  return process.platform === 'win32' ? path.toLowerCase() : path
}

async function putInPlace(part: string, target: string, moved: () => void): Promise<void> {
  const now = await existing(target)
  if (now === null) return renamePart(part, target)
  // It may have been opened by another program, or made read-only, since the save was asked for.
  await checkReplaceable(target)
  if (process.platform !== 'win32' && (await takeAccess(part, now))) return renamePart(part, target)
  await writeOver(part, target, moved)
}

/** Renames the part. On Windows a virus scanner can hold a new file for a moment, so it is tried twice. */
async function renamePart(part: string, target: string): Promise<void> {
  try {
    await rename(part, target)
  } catch (error) {
    if (plainRefusal(error) === error) throw error
    await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS))
    await rename(part, target).catch((again: unknown) => {
      throw plainRefusal(again)
    })
  }
}

/**
 * Gives the part the owner, group and permissions of the file it is to replace. False if it cannot
 * have them all, as when the file is someone else's: with another group, the same permissions would
 * let other people read it.
 */
async function takeAccess(part: string, now: Stats): Promise<boolean> {
  try {
    const own = await stat(part)
    if (own.uid !== now.uid || own.gid !== now.gid) await chown(part, now.uid, now.gid)
    // After the owner, since changing that can take permissions away.
    await chmod(part, now.mode & 0o7777)
    return true
  } catch {
    // Its owner's alone, in case it has to be renamed after all.
    await chmod(part, 0o600).catch(() => {})
    return false
  }
}

/**
 * What a finished part is called while it is copied into the file it replaces. It is then the only whole
 * copy of the results, and what removes a part that is unfinished, in this process or at the next start,
 * must not find it under the part's name: see `endWhole`. As long as that name, which may be as long as
 * a name can be.
 */
export function wholeName(part: string): string {
  return part.replace(/\.part$/, '.full')
}

/**
 * Writes the finished part into the file it replaces, which so stays the same file. On Windows that
 * is the only way for it to keep its access list and attributes: a rename gives the name to a new
 * file, with what the folder gives any file.
 */
async function writeOver(part: string, target: string, moved: () => void): Promise<void> {
  const whole = wholeName(part)
  await renamePart(part, whole)
  let from: FileHandle | undefined
  let to: FileHandle | undefined
  try {
    from = await open(whole, 'r+')
    // On the disk before the file it replaces is emptied, so that one of the two is there whatever happens.
    await from.sync()
    to = await open(target, 'r+')
    // Emptied first: that makes room on the disk, and what is not yet written is then missing
    // from the file, not still the old results.
    await to.truncate(0)
  } catch (error) {
    await from?.close()
    await to?.close()
    // Nothing was changed. It is a part to be removed again.
    await rename(whole, part)
    throw plainRefusal(error)
  }
  try {
    try {
      const chunk = Buffer.allocUnsafe(COPY_BYTES)
      for (let at = 0; ; ) {
        const { bytesRead } = await from.read(chunk, 0, chunk.length, at)
        if (bytesRead === 0) break
        await writeAll(to, chunk.subarray(0, bytesRead), at)
        at += bytesRead
        moved()
      }
      // On the disk before the only other copy goes.
      await to.sync()
    } finally {
      await to.close()
      await from.close()
    }
  } catch (error) {
    // Half-way: rather than leave the start of the results there, the file is replaced after all.
    return renamePart(whole, target).catch(async () => {
      const kept = await keepWhole(whole, target).catch(() => null)
      const where = kept === null ? 'save them again' : `all of them are in "${basename(kept)}"`
      throw new Error(`${errorText(error)}. The file may now hold only part of the results: ${where}.`)
    })
  }
  // The results are saved. A copy that something holds for longer than this is not a reason to say otherwise.
  await removeFile(whole).catch(async () => {
    await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS))
    await removeFile(whole).catch(() => {})
  })
}

/**
 * Sees to the whole results that were being copied into `target` when the app or the engine was ended.
 * False if there are none, and the part is one that is unfinished. They are removed if the file has all of
 * them. Else they are kept next to it under a name that says what they are, and the file is left alone: it
 * may have been saved or changed since, and nothing tells the start of these results from a shorter file
 * of the user's. Rejects if there is still something to do.
 */
export async function endWhole(part: string, target: string | undefined): Promise<boolean> {
  const whole = wholeName(part)
  if (whole === part || (await existing(whole)) === null) return false
  // Without the file's name, as much of it as the part's has.
  const path = target ?? part.replace(/\.[0-9a-f]{12}\.part$/, '')
  if (await sameContent(whole, path)) await removeFile(whole)
  else await keepWhole(whole, path)
  return true
}

/** Gives whole results a name of their own next to the file they were for, as `sales (complete).csv`. Gives the path. */
async function keepWhole(whole: string, target: string): Promise<string> {
  const ending = extname(target)
  const stem = basename(target, ending)
  for (let count = 1; ; count++) {
    const added = `${count === 1 ? ' (complete)' : ` (complete ${count})`}${ending}`
    const path = join(dirname(whole), withinLimit(stem, added) + added)
    // Made first, so that it is a new name also when another save looks for one at the same moment.
    try {
      await (await open(path, 'wx', 0o600)).close()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
    try {
      await renamePart(whole, path)
    } catch (error) {
      await removeFile(path).catch(() => {})
      throw error
    }
    return path
  }
}

/** Whether both files are there and hold the same. */
async function sameContent(one: string, other: string): Promise<boolean> {
  const [first, second] = await Promise.all([existing(one), existing(other)])
  if (!first?.isFile() || !second?.isFile() || first.size !== second.size) return false
  const files: FileHandle[] = []
  try {
    for (const path of [one, other]) files.push(await open(path, 'r'))
    const chunks = files.map(() => Buffer.allocUnsafe(COPY_BYTES))
    for (let at = 0; at < first.size; ) {
      const read = await Promise.all(files.map((file, index) => file.read(chunks[index], 0, COPY_BYTES, at)))
      const got = Math.min(...read.map(({ bytesRead }) => bytesRead))
      if (got === 0 || !chunks[0].subarray(0, got).equals(chunks[1].subarray(0, got))) return false
      at += got
    }
    return true
  } finally {
    await Promise.all(files.map((file) => file.close()))
  }
}
