import { useState, useContext } from 'react'
import { ClarificationQuestion, type DeferredCallCard as Card } from '@aide/contracts'
import { LiveBrowserSessions, openBrowserPanel, reopenBrowserCard } from './BrowserCard.js'
import type { BrowserActivity } from '@aide/contracts'
import { api } from './chatApi.js'

function Review({ payload }: { payload: Card['uiPayload'] }) {
  const urls = Array.isArray(payload.urls) ? payload.urls.filter((url): url is string => typeof url === 'string') : []
  const targets = Array.isArray(payload.targets) ? payload.targets : []
  const rows = [payload.input, payload.terms, payload.target, ...targets]
  return <div style={{ overflowWrap: 'anywhere' }}>
    {typeof payload.fireAt === 'number' && <p>提醒时间 {new Date(payload.fireAt).toLocaleString()}</p>}
    {typeof payload.prompt === 'string' && <p>{payload.prompt}</p>}
    {rows.map((row, i) => {
      if (!row || typeof row !== 'object') return null
      const fields = row as Record<string, unknown>
      const lines = ['text', 'quote', 'deliverable', 'acceptance', 'title', 'prompt'].flatMap(k =>
        typeof fields[k] === 'string' ? [fields[k]] : [])
      return <div key={i}>
        {i >= 3 && <strong>将取代的记忆</strong>}
        {[...new Set(lines)].map(line => <p key={line}>{line}</p>)}
      </div>
    })}
    {urls.length > 0 && <><strong>涉及网址</strong><ul style={{ listStyle: 'none', padding: 0, margin: '6px 0' }}>{urls.map(url => <li key={url}>{url}</li>)}</ul></>}
    <details><summary>查看完整操作参数</summary>
      <pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(payload, null, 2)}</pre>
    </details>
  </div>
}

export function DeferredCallCard({ card, activity, refresh }: { card: Card; activity?: BrowserActivity; refresh: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const clarify = card.kind === 'clarification'
  const browser = card.kind === 'browser_takeover'
  const live = useContext(LiveBrowserSessions).some(s => s.sessionId === card.uiPayload.sessionId && s.turnWaiting)
  const questions = clarify ? ClarificationQuestion.array().parse(card.uiPayload.questions) : []
  const answer = questions.flatMap(q => answers[q.id]?.trim() ? [q.question + ' ' + answers[q.id]] : []).join('\n')
  async function submit(action: 'approve' | 'reject') {
    setBusy(true)
    setError('')
    try {
      if (browser && !live && action === 'approve' && activity) openBrowserPanel(await reopenBrowserCard(activity))
      const response = await fetch(api + '/deferred/' + card.id + '/resolve', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, answer: clarify && action === 'approve' ? answer : undefined }),
      })
      if (!response.ok) throw Error(response.status === 409 ? '操作已处理或过期' : '提交失败，请重试')
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : '提交失败')
      setBusy(false)
    }
  }
  return <section className="clarification-card" aria-label="待确认操作">
    <strong>{card.summary}</strong>
    {browser && <p>{live ? '请在浏览器分栏完成验证并交还控制。' : '服务已重启，原浏览会话已关闭'}</p>}
    {questions.map(q => <div className="clarify-question" role="group" aria-label={q.question} key={q.id}>
      <strong className="clarify-question-title">{q.question}</strong>
      <div className="clarify-options">
        {q.options.map(o => <button type="button" className="clarify-option" key={o.id} title={o.description}
          disabled={busy || card.status !== 'pending'}
          onClick={() => setAnswers({ ...answers, [q.id]: q.multiSelect && answers[q.id] ? answers[q.id] + '、' + o.label : o.label })}>{o.label}</button>)}
      </div>
      <input aria-label={q.question} value={answers[q.id] ?? ''} readOnly={!q.allowCustom}
        disabled={busy || card.status !== 'pending'}
        onChange={e => setAnswers({ ...answers, [q.id]: e.target.value })} />
    </div>)}
    {card.kind === 'taint_approval' && <Review payload={card.uiPayload} />}
    {browser && <p>{String(card.uiPayload.url)}</p>}
    {card.status === 'pending' ? <div className="clarify-actions">
      <button type="button" className="quiet btn-sm" disabled={busy} onClick={() => void submit('reject')}>{browser ? '改用公开搜索' : '拒绝'}</button>
      {!(browser && live) && <button type="button" className="btn-sm" disabled={busy || clarify && !answer}
        onClick={() => void submit('approve')}>{browser ? '重新打开页面继续' : clarify ? '提交回答' : '批准并执行'}</button>}
    </div> : <p>{card.status === 'cancelled' ? '已取消' : card.status === 'resumed' ? '已处理' : '正在继续回答…'}</p>}
    {error && <p role="alert">{error}</p>}
  </section>
}
