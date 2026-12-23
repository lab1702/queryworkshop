/** The actual plans of a run: what DuckDB says it really did for each statement, which it writes to a file. */
import { existsSync, readFileSync } from 'node:fs'
import { StatementType } from '@duckdb/node-api'
import { planFromProfile } from '../shared/plans'
import { errorText } from '../shared/text'
import type { ConnectionProfiling } from './profiling'
import type { ScriptRun } from './runs'
import { mayChangeProfiling } from './statements'
import { discard } from './tempFiles'

/**
 * Sees to profiling through a script, statement by statement: `begin`, then for each `standAside`, `ready`
 * and `finish`. Also for a run that did not ask for plans, as an earlier one may have had to leave profiling on.
 */
export class ActualPlans {
  /** The file DuckDB writes to what a query really did, when that is being taken. */
  private profile: string | null = null
  /**
   * Set for actual plans that could not be had as the run started: profiling is started after the
   * statement that ends the transaction.
   */
  private awaited = false
  /**
   * Set once DuckDB could not write a statement's profile, or no new file could be made for one:
   * the rest of the run goes without actual plans, as it says.
   */
  private lost = false
  /** Why the statement under way is run without profiling, if it is: see `standAside`. */
  private aside: 'explain' | 'setting' | null = null

  constructor(
    private readonly script: ScriptRun,
    private readonly profiling: ConnectionProfiling
  ) {}

  /** Starts taking plans, if the run asked for them. */
  async begin(): Promise<void> {
    const { request, run, connection, info } = this.script
    if (request.plan !== 'actual') return
    try {
      this.profile = await this.profiling.start(connection)
    } catch (error) {
      // For one, a failed transaction takes no settings. The script must still be able to end it,
      // and from its ROLLBACK on it gets its plans. A cancel that interrupted the settings is no
      // such failure: the run stops before its first statement, and saying so is enough.
      if (!run.cancelled) info(`Actual plans are not available as this run starts: ${errorText(error).split('\n')[0]}`)
      this.awaited = true
    }
  }

  /**
   * Stops profiling for a statement that must run without it, and says why. An 'explain' has to be prepared
   * again then, as how it answers is settled when it is prepared.
   */
  async standAside(type: StatementType, text: string | undefined): Promise<'explain' | 'setting' | null> {
    this.aside = null
    // Asked of the connection and not of this run: an earlier run may have had to leave profiling on.
    if (!this.profiling.isOn(this.script.connection)) return null
    // With profiling on, EXPLAIN ANALYZE answers with the profile as JSON where its plan
    // should be. The user wrote it to read that plan, so it runs as it would without the option.
    if (type === StatementType.EXPLAIN) this.aside = 'explain'
    // The profiling settings are the user's to change, and DuckDB refuses a format that does not
    // go with the file Query Workshop has it write to. So a statement that may be changing them is
    // run with the settings as the user has them, and what it leaves is what is put back in the end.
    else if (mayChangeProfiling(type, text)) this.aside = 'setting'
    if (this.aside !== null) await this.stop()
    return this.aside
  }

  /** Just before a statement is run: only a profile written by this statement may be shown for it. */
  async ready(): Promise<void> {
    if (!this.profile) return
    const { run, connection, info } = this.script
    discard(this.profile)
    // One that could not be deleted, held open by another program say, is left where it is,
    // and this statement's profile is written to a file of its own. So it is when something
    // cleaning the temporary folder took the folder away: DuckDB would fail the statement for want
    // of a place to write its profile, once it had made its change.
    if (!existsSync(this.profile) && !this.profiling.folderGone()) return
    try {
      this.profile = await this.profiling.move(connection)
    } catch (error) {
      await this.lose()
      if (!run.cancelled) info(`Actual plans are not available for the rest of this run: ${errorText(error).split('\n')[0]}`)
    }
  }

  /** Whether DuckDB failed the statement only for want of writing its profile. */
  unwritten(error: unknown): boolean {
    return this.profiling.unwritten(this.script.connection, error)
  }

  /** Goes without plans for the rest of the run. */
  async lose(): Promise<void> {
    this.lost = true
    await this.stop()
  }

  /**
   * Once a statement has run: puts profiling right for the next one, and sends the plan of this one if there is one.
   * `changed` is how many rows it changed, where that is all it gave.
   */
  async finish(type: StatementType, cutOff: 'cutOff' | 'outOfMemory' | null, changed?: number): Promise<void> {
    const { request, run, connection, info, missing, position, written } = this.script
    // Where this statement's plan is, if it was run for one. Below there may be a new file, for the next statement.
    const profile = this.profile
    // A ROLLBACK may have ended a failed transaction, in which the settings could not be changed:
    // profiling an earlier run left on is turned off now, and not only when this run is over.
    // The same goes for profiling this run could not start, whether or not an earlier run left it on.
    const settled =
      this.profile === null && type === StatementType.TRANSACTION && (this.profiling.isOn(connection) || this.awaited)
    if (settled) {
      this.awaited = false
      await this.stop()
    }
    if ((this.aside !== null || settled) && request.plan === 'actual' && !this.lost && !this.profiling.isOn(connection) && !run.cancelled) {
      try {
        this.profile = await this.profiling.start(connection)
        // After an EXPLAIN ANALYZE of a statement that changes data, DuckDB writes no profile for
        // the first query it then profiles. So that this is not the user's next statement, a query
        // of no account is that first one, and its profile, if it has one, is no statement's plan.
        if (this.aside === 'explain') {
          await connection.run('SELECT 1')
          discard(this.profile)
        }
      } catch (error) {
        // A cancel may have interrupted the settings; the run stops with it, and that is all there is to say.
        if (!run.cancelled) info(`Actual plans are not available for the rest of this run: ${errorText(error).split('\n')[0]}`)
      }
    }
    // One stopped by a cancel has none for that, which is said.
    if (request.plan !== 'actual' || run.stopped) return
    if (this.aside !== null) missing.add(position, this.aside, written?.place)
    // Without a file no plans are being taken, and why not has been said.
    else if (profile === null) return
    else if (cutOff) missing.add(position, cutOff, written?.place)
    else if (!existsSync(profile)) missing.add(position, 'none', written?.place)
    else this.send(profile, changed)
  }

  private send(profile: string, changed: number | undefined): void {
    const { request, emit, missing, position, written } = this.script
    try {
      const plan = planFromProfile(readFileSync(profile, 'utf8'), written?.text, changed)
      const { tabId, runId } = request
      emit({ tabId, runId, type: 'plan', planId: this.script.nextPlanId++, number: position, ...(written?.place ? { place: written.place } : {}), plan })
      missing.gave(position)
    } catch {
      // A profile that cannot be read is no reason to fail a query that ran.
      missing.add(position, 'unreadable', written?.place)
    }
  }

  private async stop(): Promise<void> {
    await this.profiling.stop(this.script.connection)
    this.profile = null
  }
}
