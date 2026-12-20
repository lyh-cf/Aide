import { progressRoutes } from './routes/progress.js'
import { openResearch } from './modules/research/index.js'
import { openResources } from './modules/resources/index.js'
import { openMaterials } from './modules/materials/index.js'
import { openAttachments } from './modules/attachments/index.js'
import { attachmentRoutes } from './routes/attachments.js'
import { openMemory } from './modules/memory/index.js'
import { openHistory } from './modules/history/index.js'
import { openScheduler } from './modules/scheduler/index.js'
import { openNotifications } from './modules/notifications/index.js'
import { openObservations, fetchPublicPage } from './modules/observations/index.js'
import { openJobs } from './modules/jobs/index.js'
import { openTracking } from './modules/tracking/index.js'
import { openDiagnostics } from './modules/diagnostics/index.js'
import { openSearch } from './modules/search/index.js'
import { searchRoutes } from './routes/search.js'
import { resourceRoutes } from './routes/resources.js'
import { materialRoutes } from './routes/materials.js'
import { memoryRoutes } from './routes/memory.js'
import { historyRoutes } from './routes/history.js'
import { scheduleRoutes } from './routes/schedules.js'
import { observationRoutes } from './routes/observations.js'
import { notificationRoutes } from './routes/notifications.js'
import { jobRoutes } from './routes/jobs.js'
import { trackingRoutes } from './routes/tracking.js'
import { diagnosticsRoutes } from './routes/diagnostics.js'
import { openDatabase } from './database.js'
import { openDelegations } from './modules/delegation/index.js'
import { openChat } from './modules/chat/index.js'
import { chatRoutes } from './routes/chat.js'
import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { fileURLToPath } from 'node:url'
import {
  ServiceStatus,
  Terms,
  StartResearch,
  ResearchStatus,
  DelegationControl,
  ConfirmRevision,
  SchedulePlan,
  DecisionResponse,
  ReportFollowup,
  ReportFollowupResult,
  DeletionImpact,
  DeleteDelegation,
  TaskTermsInput,
} from '@aide/contracts'

import { homedir } from 'node:os'
import { join } from 'node:path'
import { openAccount } from './modules/account/index.js'
import { accountRoutes } from './routes/account.js'
import { useEnvProxy } from './proxy.js'
import { openObserver } from './adapters/langfuse/index.js'

useEnvProxy()
const home = process.env.AIDE_HOME ?? join(homedir(), '.aide')
const observer = openObserver(home)
// 退出前把还没上报的追踪发出去，最多等 3 秒，再按原信号退出
if (observer.enabled)
  for (const signal of ['SIGTERM', 'SIGINT'] as const)
    process.once(signal, () => {
      void Promise.race([observer.shutdown(), new Promise((r) => setTimeout(r, 3000))]).finally(() =>
        process.kill(process.pid, signal),
      )
    })
const app = new Hono()
app.get('/api/status', (c) => {
  c.header('Cache-Control', 'no-store')
  return c.json(ServiceStatus.parse({ status: 'online' }))
})
const db = openDatabase(home)
const account = openAccount(home, db)
const delegations = openDelegations(db)
const scheduler = openScheduler(db)
app.route('/api', accountRoutes(account))
const cursor = db.prepare('SELECT version FROM progress').pluck()
app.route(
  '/api/private/progress',
  progressRoutes(() => Number(cursor.get()), account.valid),
)
const resources = openResources(db, home, account.model.info)
const notifications = openNotifications(db)
const research = openResearch(db, resources, account.model, delegations, observer, (input) => notifications.enqueue(input))
app.get('/api/private/research/:id', (c) => {
  const state = research.status(c.req.param('id'))
  return state ? c.json(ResearchStatus.parse(state)) : c.body(null, 404)
})
app.get('/api/private/research/:id/report',c=>{
 const report=research.report(c.req.param('id'),c.req.query('version')||undefined)
 return report?c.json(report):c.body(null,404)
})
app.get('/api/private/research/:id/report/:version/evidence/:index',c=>{
 const line=research.evidenceLine(c.req.param('id'),c.req.param('version'),Number(c.req.param('index')))
 return line?c.text(line):c.body(null,404)
})
app.post('/api/private/research/:id/report/:version/followup',async c=>{
 const body=ReportFollowup.safeParse(await c.req.json().catch(()=>null))
 if(!body.success||body.data.version!==c.req.param('version'))return c.body(null,400)
 if(body.data.action==='ask'){
  const answer=await research.askReport(c.req.param('id'),body.data.version,body.data.selection,body.data.question)
  return answer?c.json(ReportFollowupResult.parse(answer)):c.body(null,422)
 }
 const result=research.rework(c.req.param('id'),body.data.version,body.data.selection,body.data.question,body.data.target??'original')
 return c.json(result,result.status)
})
app.get('/api/private/research/:id/report/:version/download',c=>{
 const report=research.report(c.req.param('id'),c.req.param('version'))
 if(!report || report.id!==c.req.param('version'))return c.body(null,404)
 c.header('Content-Type','text/markdown; charset=utf-8')
 c.header('Content-Disposition','attachment; filename="aide-'+report.id+'.md"')
 return c.body(report.markdown)
})
app.post('/api/private/research/:id', async (c) => {
  const body = StartResearch.safeParse(await c.req.json().catch(() => null))
  if (!body.success) return c.body(null, 400)
  return c.body(
    null,
    research.ready(c.req.param('id'), body.data.ids) ? 202 : 409,
  )
})
app.post('/api/private/research/:id/decision', async (c) => {
  const body = DecisionResponse.safeParse(await c.req.json().catch(() => null))
  if (!body.success) return c.body(null, 400)
  return c.body(
    null,
    research.respondDecision(
      c.req.param('id'),
      body.data.decision,
      body.data.choice,
    ),
  )
})
void research.startup().catch(() => console.error('研究启动失败'))
scheduler.register('observe', (delegation, at) =>
  observations.checkDelegation(delegation, at),
)
scheduler.register('jobs', async (delegation, at) => {
  await observations.checkDelegation(delegation, at)
  jobs.evaluate(delegation, at)
  return true
})
scheduler.register('track', async (delegation, at) => {
  await observations.checkDelegation(delegation, at)
  await tracking.handlePending(delegation, at)
  return true
})
const notificationTimer = setInterval(() => {
  try {
    notifications.dispatch()
  } catch {}
}, 1000)
notificationTimer.unref()
app.route('/api/private/resources', resourceRoutes(resources))
const materials = openMaterials(db, home)
const memory = openMemory(db, materials.isAvailable)
const history = openHistory(db, { delegations, materials, research, memory })
const observations = openObservations(db, { notifications })
const jobs = openJobs(db, { materials, observations, notifications })
const diagnostics = openDiagnostics(db)
const tracking = openTracking(db, {
  delegations,
  observations,
  notifications,
  research,
  configureSchedule: (delegation, plan) => scheduler.configure(delegation, plan),
})
app.route('/api/private/materials', materialRoutes(materials))
const attachments = openAttachments(db, home)
app.route('/api/private/attachments', attachmentRoutes(attachments, account.valid))
app.route('/api/private/memories', memoryRoutes(memory))
app.route('/api/private/history', historyRoutes(history))
app.route('/api/private/schedules', scheduleRoutes(scheduler))
app.route(
  '/api/private/observations',
  observationRoutes(observations, async (delegation) => {
    jobs.evaluate(delegation)
    await tracking.handlePending(delegation)
  }),
)
app.route('/api/private/jobs', jobRoutes(jobs))
app.route('/api/private/tracking', trackingRoutes(tracking))
app.route('/api/private/diagnostics', diagnosticsRoutes(diagnostics))
app.route('/api/private/notifications', notificationRoutes(notifications))
const search = openSearch(home)
app.route('/api/private/search', searchRoutes(search))
const chat = openChat(
  db,
  account.model,
  delegations,
  memory,
  history,
  () => account.profile(),
  {
    search,
    picture: attachments.picture,
    fetchPage: (url, signal) => fetchPublicPage(url, { signal }),
    control: (delegation, action) => research.control(delegation, action),
    configureSchedule: (delegation, plan) => scheduler.configure(delegation, plan),
    materials: { list: () => materials.forModel(), read: (id) => materials.readForModel(id), withheld: () => materials.withheld() },
    notify: (input) => notifications.enqueue(input),
    observer,
  },
)
scheduler.register('agent', (delegation, at) => chat.runDelegation(delegation, at))
scheduler.onExpire((delegation) => chat.notifyExpired(delegation))
app.route('/api/private/chat', chatRoutes(chat, account.valid))
// 所有处理器注册完成后再启动调度，避免首轮扫描时处理器尚未就绪
void scheduler.startup().catch(() => console.error('调度启动失败'))
void chat.recoverDelegations().catch(() => console.error('委托恢复失败'))
const recoveryTimer = setInterval(
  () => void chat.recoverDelegations().catch(() => console.error('委托恢复失败')),
  5000,
)
recoveryTimer.unref()
app.get('/api/private/delegations', (c) => c.json(delegations.list()))
app.post('/api/private/delegations/:id/confirm', async (c) => {
  const raw = await c.req.json().catch(() => null)
  const direct = Terms.safeParse(raw)
  if (direct.success)
    return c.body(
      null,
      delegations.confirm(c.req.param('id'), direct.data),
    )
  const terms = Terms.safeParse(raw?.terms)
  const plan = raw?.plan === undefined ? undefined : SchedulePlan.safeParse(raw.plan)
  if (!terms.success || (plan && !plan.success))
    return c.body(null, 400)
  return c.body(
    null,
    delegations.confirm(c.req.param('id'), terms.data, plan?.data),
  )
})
app.post('/api/private/delegations/:id/save', async (c) => {
  const terms = Terms.safeParse(await c.req.json().catch(() => null))
  if (!terms.success) return c.body(null, 400)
  return c.body(
    null,
    delegations.save(c.req.param('id'), terms.data) ? 204 : 409,
  )
})
app.post('/api/private/delegations/:id/discard', (c) =>
  c.body(null, delegations.discard(c.req.param('id')) ? 204 : 409),
)
app.post('/api/private/delegations/:id/reference', (c) =>
  c.body(null, delegations.reference(c.req.param('id')) ? 204 : 404),
)
app.post('/api/private/delegations/:id/revisions', async (c) => {
  const terms = Terms.safeParse(await c.req.json().catch(() => null))
  if (!terms.success) return c.body(null, 400)
  return c.body(null, delegations.proposeRevision(c.req.param('id'), terms.data))
})
// 对话建立的后台委托：在「我的委托」里修改后立即生效
app.post('/api/private/delegations/:id/task-terms', async (c) => {
  const body = TaskTermsInput.safeParse(await c.req.json().catch(() => null))
  if (!body.success) return c.body(null, 400)
  return c.body(null, chat.reviseTask(c.req.param('id'), body.data))
})
app.post('/api/private/delegations/:id/revisions/:revision/confirm', async (c) => {
  const body = ConfirmRevision.safeParse(await c.req.json().catch(() => null))
  if (!body.success) return c.body(null, 400)
  return c.body(
    null,
    delegations.confirmRevision(c.req.param('id'), c.req.param('revision')),
  )
})
app.post('/api/private/delegations/:id/revisions/:revision/discard', (c) =>
  c.body(
    null,
    delegations.discardRevision(c.req.param('id'), c.req.param('revision')),
  ),
)
app.post('/api/private/delegations/:id/control', async (c) => {
  const body = DelegationControl.safeParse(await c.req.json().catch(() => null))
  if (!body.success) return c.body(null, 400)
  const id = c.req.param('id')
  return c.body(
    null,
    chat.controlTask(id, body.data.action) ?? research.control(id, body.data.action),
  )
})
app.get('/api/private/delegations/:id/delete-impact', (c) => {
  const impact = delegations.impact(c.req.param('id'))
  return impact ? c.json(DeletionImpact.parse(impact)) : c.body(null, 404)
})
app.post('/api/private/delegations/:id/delete', async (c) => {
  const body = DeleteDelegation.safeParse(await c.req.json().catch(() => null))
  if (!body.success) return c.body(null, 400)
  return c.body(null, delegations.remove(c.req.param('id'), body.data.confirm))
})
app.use(
  '*',
  serveStatic({
    root: fileURLToPath(new URL('../../web/dist/', import.meta.url)),
  }),
)

serve(
  {
    fetch: app.fetch,
    hostname: '127.0.0.1',
    port: Number(process.env.PORT ?? 3765),
  },
  ({ address, port }) => console.log(`http://${address}:${port}`),
)
