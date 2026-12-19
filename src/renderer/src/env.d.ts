import type { DuckStudioApi } from '../../shared/protocol'

declare global {
  interface Window {
    duckstudio: DuckStudioApi
  }
}
