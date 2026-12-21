import type { QueryWorkshopApi } from '../../shared/protocol'

declare global {
  interface Window {
    queryWorkshop: QueryWorkshopApi
  }
}
