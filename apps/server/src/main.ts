import { progressRoutes } from './routes/progress.js'
import { openAttachments } from './modules/attachments/index.js'
import { attachmentRoutes } from './routes/attachments.js'
import { openArtifacts } from './modules/artifacts/index.js'
import { artifactRoutes } from './routes/artifacts.js'
import { openSandbox } from './modules/sandbox/index.js'
import { sandboxRoutes } from './routes/sandbox.js'
import { openBrowserPool } from './modules/browser/index.js'
import { attachBrowserLiveWebSocket, browserRoutes } from './routes/browser.js'
import { openMemory, recoverInterruptedDreams, shutdownLocalEmbedder, shutdownOnnxEmbedder } from './modules/memory/index.js'
import { openScheduler } from './modules/scheduler/index.js'
import { expireDeferred } from './modules/deferred/index.js'
import { openNotifications } from './modules/notifications/index.js'
import { openDiagnostics } from './modules/diagnostics/index.js'
import { openSearch, fetchPublicPage } from './modules/search/index.js'
import { searchRoutes } from './routes/search.js'
import { memoryRoutes } from './routes/memory.js'
import { timerRoutes } from './routes/timers.js'
import { scheduleRoutes } from './routes/schedules.js'
import { notificationRoutes } from './routes/notifications.js'
import { diagnosticsRoutes } from './routes/diagnostics.js'
import { drainWithin } from './drain.js'
import { openDatabase, readProgressSnapshot } from './database.js'
import { openDelegations } from './modules/delegation/index.js'
import { openChat } from './modules/chat/index.js'
import { chatRoutes } from './routes/chat.js'
import { openChannels } from './modules/channels/index.js'
import { channelRoutes } from './routes/channels.js'
import { delegationRoutes } from './routes/delegations.js'
import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { fileURLToPath } from 'node:url'
import { ServiceStatus } from '@aide/contracts'

import { homedir } from 'node:os'
import { join } from 'node:path'
import { openAccount, collectForbiddenSecrets } from './modules/account/index.js'
import { accountRoutes } from './routes/account.js'
import { createRetrievalWiring } from './retrieval-wiring.js'
import { useEnvProxy } from './proxy.js'
import { openObserver } from './adapters/langfuse/index.js'

useEnvProxy()
const home = process.env.AIDE_HOME ?? join(homedir(), '.aide')
const observer = openObserver(home)
const app = new Hono()
let closing = false
app.use('*', async (c, next) => {
  if (closing) return c.body(null, 503)
  await next()
})
app.get('/api/status', (c) => {
  c.header('Cache-Control', 'no-store')
  return c.json(ServiceStatus.parse({ status: 'online' }))
})
const db = openDatabase(home)
const account = openAccount(home, db)
const retrievalWiring = createRetrievalWiring({ home, db, account })
const memory = openMemory(db, {
  embedding: retrievalWiring.memoryCloudEmbedding,
  home,
  onnxAutoDownload: process.env.AIDE_ONNX_OFFLINE !== '1',
})
recoverInterruptedDreams(db)
const dreamStop = new AbortController()
const dreamOptions = {
  model: () => account.model.connection(),
  forbiddenSecrets: () => collectForbiddenSecrets(home, account.model.connection()?.key),
  signal: dreamStop.signal,
}
const interval = Number(process.env.AIDE_DREAM_INTERVAL_MS)
const dreamTimer = setInterval(() => {
  void memory.runDream({ ...dreamOptions, trigger: 'idle' }).catch(() => console.error('记忆整理失败'))
}, interval > 0 && interval <= 2147483647 ? interval : 6 * 3600000)
dreamTimer.unref()
const delegations = openDelegations(db, memory)
const scheduler = openScheduler(db)
let attachmentsHandle: ReturnType<typeof openAttachments> | null = null
app.route(
  '/api',
  accountRoutes(
    account,
    () => chat.resumeQueued(),
    () => {
      if (attachmentsHandle) retrievalWiring.kickoffBackfill(attachmentsHandle)
    },
  ),
)
app.route(
  '/api/private/progress',
  progressRoutes(() => readProgressSnapshot(db), account.valid),
)
const notifications = openNotifications(db)
const notificationTimer = setInterval(() => {
  try {
    expireDeferred(db, Date.now())
    notifications.dispatch()
  } catch {}
}, 1000)
notificationTimer.unref()
const diagnostics = openDiagnostics(db)
const attachments = openAttachments(db, home, {
  getSttConfig: () => account.stt.connection(),
  onLibraryChange: (event) => {
    if (attachmentsHandle) retrievalWiring.handleLibraryChange(attachmentsHandle, event)
  },
})
attachmentsHandle = attachments
app.route('/api/private/attachments', attachmentRoutes(attachments, account.valid))
const artifacts = openArtifacts(db, home, {
  model: account.model,
  attachments,
  observer,
})
app.route('/api/private/artifacts', artifactRoutes(artifacts, account.valid))
const sandbox = openSandbox(db, home, attachments)
retrievalWiring.bindSandbox(sandbox)
app.route('/api/private/sandbox', sandboxRoutes(sandbox))
const browser = openBrowserPool(db, home)
app.route('/api/private/browser', browserRoutes(browser))
let channelsHandle: ReturnType<typeof openChannels> | null = null
app.route('/api/private/memories', memoryRoutes(memory, dreamOptions))
app.route('/api/private/schedules', scheduleRoutes(scheduler))
app.route('/api/private/diagnostics', diagnosticsRoutes(diagnostics))
app.route('/api/private/notifications', notificationRoutes(notifications))
const search = openSearch(home)
app.route('/api/private/search', searchRoutes(search))
const chat = openChat(
  db,
  account.model,
  delegations,
  memory,
  () => account.profile(),
  {
    home,
    search,
    channelsOverview: () => channelsHandle?.overview() ?? null,
    picture: attachments.picture,
    attachments,
    retrieval: retrievalWiring.retrieval,
    rerankMemories: retrievalWiring.rerankMemories,
    sandbox,
    browser,
    artifacts,
    fetchPage: (url, signal, onNavigation) => fetchPublicPage(url, { signal, onNavigation, fixtureOrigin: process.env.AIDE_TEST_PAGE_ORIGIN }),
    configureSchedule: (delegation, plan) => scheduler.configure(delegation, plan),
    notify: (input) => {
      const id = notifications.enqueue(input)
      if (id) {
        queueMicrotask(() => {
          try {
            if (db.open) notifications.dispatch()
          } catch {}
        })
      }
      return id
    },
    observer,
  },
)
app.route('/api/private/timers', timerRoutes(chat))
scheduler.registerTimer(chat.runTimer, { onClaim: chat.claimTimerRun })
scheduler.register('agent', chat.runDelegation, { onClaim: chat.claimScheduledRun })
scheduler.onExpire((delegation) => chat.notifyExpired(delegation))
app.route('/api/private/chat', chatRoutes(chat, account.valid))
const envTgTimeout = Number(process.env.AIDE_TELEGRAM_POLL_TIMEOUT_SECONDS)
const channels = openChannels(db, home, chat, {
  imDebounceMs: 700,
  attachments,
  artifacts,
  notifications,
  ...(Number.isFinite(envTgTimeout) && envTgTimeout >= 0
    ? { telegramPollTimeoutSeconds: Math.floor(envTgTimeout) }
    : {}),
})
channelsHandle = channels
app.route('/api/private/channels', channelRoutes(channels))
expireDeferred(db, Date.now())
retrievalWiring.kickoffBackfill(attachments)
void channels.startup().catch(() => console.error('消息通道启动失败'))
// 所有处理器注册完成后再启动调度，避免首轮扫描时处理器尚未就绪
void scheduler.startup().catch(() => console.error('调度启动失败'))
function recoverBackgroundWork() {
  void chat.recoverTimers().catch(() => console.error('跟进恢复失败'))
  void chat.recoverDelegations().catch(() => console.error('委托恢复失败'))
  void chat.recoverSandboxCompletions().catch(() => console.error('沙盒后台结果尚未交付，将继续重试'))
}
recoverBackgroundWork()
const recoveryTimer = setInterval(recoverBackgroundWork, 5000)
recoveryTimer.unref()
app.route(
  '/api/private/delegations',
  delegationRoutes(delegations, chat),
)
app.use(
  '*',
  serveStatic({
    root: fileURLToPath(new URL('../../web/dist/', import.meta.url)),
  }),
)

const server = serve(
  {
    fetch: app.fetch,
    hostname: '127.0.0.1',
    port: Number(process.env.PORT ?? 3765),
  },
  ({ address, port }) => console.log(`http://${address}:${port}`),
)
attachBrowserLiveWebSocket(server, browser, account)

async function shutdown() {
  closing = true
  server.close()
  chat.beginShutdown()
  scheduler.stop()
  dreamStop.abort()
  clearInterval(dreamTimer)
  clearInterval(notificationTimer)
  clearInterval(recoveryTimer)
  const timeoutMs = 3000
  await Promise.allSettled([channels.shutdown(timeoutMs), chat.shutdown(timeoutMs)])
  if ('closeAllConnections' in server) server.closeAllConnections()
  await drainWithin([sandbox.shutdown(), browser.shutdown(), observer.shutdown()], timeoutMs)
  retrievalWiring.close()
  shutdownLocalEmbedder()
  shutdownOnnxEmbedder()
  db.close()
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  const onSignal = () => {
    if (closing) return
    void shutdown().catch(() => console.error('服务关停未完成')).finally(() => {
      process.off(signal, onSignal)
      process.kill(process.pid, signal)
    })
  }
  process.on(signal, onSignal)
}
