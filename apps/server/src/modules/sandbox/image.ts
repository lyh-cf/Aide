import { detectDockerHost, type DockerRunner } from './container.js'

export const DEFAULT_SANDBOX_IMAGE = 'aide-sandbox:v2'
const baseImage = 'python:3.12-slim'

const dockerfile = `FROM ${baseImage}
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg procps fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
RUN python -m pip install --no-cache-dir pypdf openpyxl pandas matplotlib
ENV MPLBACKEND=Agg OPENBLAS_NUM_THREADS=1
`

let building: Promise<string> | undefined

export function ensureSandboxImage(docker: DockerRunner): Promise<string> {
  const custom = process.env.AIDE_SANDBOX_IMAGE?.trim()
  if (custom) return Promise.resolve(custom)
  return (building ??= buildIfMissing(docker).finally(() => {
    building = undefined
  }))
}

async function buildIfMissing(docker: DockerRunner) {
  const cached = async (name: string) =>
    (await docker(['image', 'inspect', '--format', '{{.Id}}', name], { timeoutMs: 4000 })).code === 0
  if (await cached(DEFAULT_SANDBOX_IMAGE)) return DEFAULT_SANDBOX_IMAGE
  const build = await docker(['build', '-t', DEFAULT_SANDBOX_IMAGE, '-'], {
    timeoutMs: 600_000,
    stdin: dockerfile,
  })
  if (build.code === 0) return DEFAULT_SANDBOX_IMAGE
  const message = build.stderr + build.stdout
  if (
    (build.timedOut ||
      /network|timed? ?out|temporary failure|failed to fetch|could not resolve|connection|unreachable|dns|proxy/i.test(
        message,
      )) &&
    (await cached(baseImage))
  )
    return baseImage
  throw Error(`沙盒镜像构建失败，${message.trim().slice(-500)}`)
}

export function runtimeProbe(runDocker: DockerRunner, probeCacheMs: number) {
  let cachedProbe: {
    at: number
    available: boolean
    runtime: 'orbstack' | 'docker' | 'unavailable'
    version: string | null
    image: string
    imageReady: boolean
    message: string
  } | null = null

  async function probeRuntime(refresh = false) {
    const now = Date.now()
    if (!refresh && cachedProbe && now - cachedProbe.at < probeCacheMs) {
      return cachedProbe
    }
    const configuredImage = process.env.AIDE_SANDBOX_IMAGE?.trim() || DEFAULT_SANDBOX_IMAGE
    const info = await runDocker(['info', '--format', '{{json .}}'], { timeoutMs: 8000 })
    if (info.code !== 0 || !info.stdout.trim()) {
      cachedProbe = {
        at: now,
        available: false,
        runtime: 'unavailable',
        version: null,
        image: configuredImage,
        imageReady: false,
        message:
          '未检测到正在运行的 Docker 或 OrbStack 守护进程。日常对话、看图、联网搜索、内置文档解析（PDF/Word/Excel/CSV）与音视频关键帧拆解均正常可用；启动 OrbStack 或 Docker Desktop 后即可启用容器沙盒。',
      }
      return cachedProbe
    }
    let version: string | null = null
    let osName = ''
    try {
      const parsed = JSON.parse(info.stdout.trim()) as {
        ServerVersion?: string
        OperatingSystem?: string
        Name?: string
      }
      version = parsed.ServerVersion ?? null
      osName = `${parsed.OperatingSystem ?? ''} ${parsed.Name ?? ''}`.toLowerCase()
    } catch {}
    const detectedHost = (detectDockerHost() ?? '').toLowerCase()
    const runtime: 'orbstack' | 'docker' =
      osName.includes('orbstack') || detectedHost.includes('orbstack') ? 'orbstack' : 'docker'

    const chosenImage = configuredImage
    const imageReady =
      (await runDocker(['image', 'inspect', '--format', '{{.Id}}', chosenImage], { timeoutMs: 3000 })).code === 0

    cachedProbe = {
      at: now,
      available: true,
      runtime,
      version,
      image: chosenImage,
      imageReady,
      message: `${runtime === 'orbstack' ? 'OrbStack' : 'Docker'} 容器运行时就绪${version ? `（v${version}）` : ''}，镜像 ${chosenImage}${imageReady ? ' 已缓存' : ' 将在首次执行时准备'}。`,
    }
    return cachedProbe
  }

  return {
    probeRuntime,
    invalidate() {
      cachedProbe = null
    },
  }
}
