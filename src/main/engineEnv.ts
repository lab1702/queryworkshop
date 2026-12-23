import { ENGINE_LOG_MARK_VARIABLE, RESULT_MEMORY_VARIABLE } from '../shared/protocol'

/** How many calls into DuckDB can be under way at once: see `engineEnv`. */
const ENGINE_THREADS = 64

/**
 * The environment the engine process is started with. DuckDB is called on Node's pool of threads,
 * which has four unless this variable says otherwise, and a query holds one until its rows start:
 * with four long queries running, nothing else asked of the engine would begin, and what has not
 * begun cannot be cancelled. A thread with nothing to do costs next to nothing, and how many
 * threads a query works on is DuckDB's own `threads` setting, not this. A larger number of the
 * user's own is kept.
 */
export function engineEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const own = Number(env.UV_THREADPOOL_SIZE)
  return own >= ENGINE_THREADS ? { ...env } : { ...env, UV_THREADPOOL_SIZE: String(ENGINE_THREADS) }
}

/** What the engine process is started with: the options of Electron's utilityProcess.fork that it uses. */
export interface EngineForkOptions {
  serviceName: string
  stdio: 'pipe' | ('ignore' | 'pipe')[]
  env: NodeJS.ProcessEnv
  cwd?: string
}

/**
 * How the engine process is started. Its stderr is on a pipe, for the failures it writes there go to
 * the log, marked with `logMark`, which it is given in its environment: see ENGINE_LOG_MARK_VARIABLE.
 * Its stdout is on a pipe too in development, where it is printed where the app was started from:
 * installed, there is nobody to read it, and DuckDB prints the SQL there when asked to. Relative paths
 * in SQL are relative to its folder. Installed, the app starts in its own folder (or in / on macOS),
 * where a file would be lost at the next update or could not be made, so it starts in `home` instead.
 */
export function engineForkOptions(packaged: boolean, env: NodeJS.ProcessEnv, home: string, logMark: string): EngineForkOptions {
  const { [RESULT_MEMORY_VARIABLE]: limit, ...own } = env
  // Only the tests set another limit, and an installed app is not theirs.
  const forEngine = packaged || limit === undefined ? own : env
  return {
    serviceName: 'Query Workshop Engine',
    stdio: packaged ? ['ignore', 'ignore', 'pipe'] : 'pipe',
    env: { ...engineEnv(forEngine), [ENGINE_LOG_MARK_VARIABLE]: logMark },
    ...(packaged ? { cwd: home } : {})
  }
}
