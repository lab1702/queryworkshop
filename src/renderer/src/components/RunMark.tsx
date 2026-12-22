/** What a tab and the list of queries say of a run that ended while another window was in front. */
export const ENDED = { ok: 'Finished', error: 'Finished with errors' }

/** The mark of such a run on its tab: a tick, or an exclamation mark in a disc, told apart without their colours. */
export function RunMark({ ended }: { ended: keyof typeof ENDED }) {
  return (
    <svg className={`doc-tab-ended is-${ended}`} role="img" aria-label={ENDED[ended]} viewBox="0 0 12 12">
      {ended === 'ok' ? (
        <path d="M1.5 6.5 L4.5 9.5 L10.5 2.5" />
      ) : (
        <>
          <circle cx="6" cy="6" r="6" />
          <path d="M6 2.5 V6.5 M6 8.4 V9.8" />
        </>
      )}
    </svg>
  )
}
