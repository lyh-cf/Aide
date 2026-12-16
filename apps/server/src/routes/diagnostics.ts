import { Hono } from 'hono'
import type { DiagnosticsService } from '../modules/diagnostics/index.js'

export function diagnosticsRoutes(diagnostics: DiagnosticsService) {
  const api = new Hono()
  api.get('/', (c) => c.json(diagnostics.overview()))
  return api
}
