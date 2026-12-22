export const SERVICE_LABEL: string
export const SYSTEMD_UNIT_NAME: string

export interface ResolvedServiceConfig {
  platform: string
  repoRoot: string
  userHome: string
  aideHome: string
  port: number
  nodeBin: string
  serverEntry: string
  servicePath: string
  envFile: string
  logDir: string
  logPath: string
  unitPath: string
  envVars: Record<string, string>
  rejectedKeys: string[]
}

export function escapeXml(value: string): string
export function parseEnvFile(text: string): Record<string, string>
export function filterAllowedEnv(rawEnv: Record<string, string | undefined>): {
  env: Record<string, string>
  rejected: string[]
}
export function buildServicePath(nodeBin: string, basePath?: string): string
export function resolveServiceConfig(options?: {
  repoRoot?: string
  userHome?: string
  aideHome?: string
  platform?: string
  nodeBin?: string
  envFile?: string
  basePath?: string
  extraEnv?: Record<string, string | undefined>
}): ResolvedServiceConfig
export function renderLaunchdPlist(config: ResolvedServiceConfig, templateText?: string): string
export function renderSystemdUnit(config: ResolvedServiceConfig, templateText?: string): string
