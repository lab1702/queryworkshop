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
