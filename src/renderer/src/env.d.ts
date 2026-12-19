import type { QuerywrightApi } from '../../shared/protocol'

declare global {
  interface Window {
    querywright: QuerywrightApi
  }
}
