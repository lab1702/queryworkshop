import { availableParallelism } from 'node:os'
import { configDefaults, defineConfig } from 'vitest/config'

/**
 * The files that have the computer to themselves, once the others are done: what they test is the clipboard, of which
 * there is only one, the window in front, or how fast the app answers. A test elsewhere may read the clipboard only
 * where no other file but these puts anything on it: `noteCopies` leaves it alone.
 */
const ALONE = ['keyboardBack', 'planZoom', 'windowPlace'].map((name) => `tests/e2e/${name}.test.ts`)

/**
 * How many of the other files run side by side, each with an app of its own: at most four, and fewer where there are
 * not four processors for each. GitHub's machines are small and slow, so there it is one at a time, and ci.yml has
 * several machines share the files instead.
 */
const SIDE_BY_SIDE = process.env.CI ? 1 : Math.max(1, Math.min(4, Math.floor(availableParallelism() / 4)))

export default defineConfig({
  test: {
    testTimeout: 90_000,
    hookTimeout: 90_000,
    // expect.poll gives up after a second unless told otherwise, which a loaded machine does not always meet.
    expect: { poll: { timeout: 15_000 } },
    projects: [
      {
        extends: true,
        test: {
          name: 'side by side',
          include: ['tests/e2e/*.test.ts'],
          exclude: [...configDefaults.exclude, ...ALONE],
          maxWorkers: SIDE_BY_SIDE,
          sequence: { groupOrder: 0 }
        }
      },
      { extends: true, test: { name: 'alone', include: ALONE, maxWorkers: 1, sequence: { groupOrder: 1 } } }
    ]
  }
})
