import { useEffect, useLayoutEffect, useState, type KeyboardEvent, type PointerEvent } from 'react'
import type { BrowserClientMessage } from '@aide/contracts'
import { useBrowserLive } from './useBrowserLive.js'
import './browser-panel.css'

type Live = ReturnType<typeof useBrowserLive>
type MouseMessage = Extract<BrowserClientMessage, { type: 'mouse' }>

function BrowserCanvas({ live }: { live: Live }) {
  const { canvas, state, send, checking } = live
  const session = state?.session
  const sessionId = session?.sessionId
  const leaseId = !checking && state?.holder === 'self' ? state.leaseId : undefined
  const width = session?.viewportWidth ?? 1280
  const height = session?.viewportHeight ?? 800

  function point(clientX: number, clientY: number) {
    const rect = canvas.current!.getBoundingClientRect()
    const scale = Math.min(rect.width / width, rect.height / height)
    return {
      x: (clientX - rect.left - (rect.width - width * scale) / 2) / scale,
      y: (clientY - rect.top - (rect.height - height * scale) / 2) / scale,
    }
  }

  useEffect(() => {
    if (leaseId && canvas.current?.getClientRects().length) canvas.current.focus({ preventScroll: true })
  }, [leaseId, canvas])

  useEffect(() => {
    if (!sessionId || !leaseId) return
    const surface = canvas.current!
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      const unit = event.deltaMode === 2 ? height : event.deltaMode === 1 ? 16 : 1
      send({ type: 'wheel', sessionId, leaseId, ...point(event.clientX, event.clientY),
        deltaX: event.deltaX * unit, deltaY: event.deltaY * unit })
    }
    surface.addEventListener('wheel', wheel, { passive: false })
    return () => surface.removeEventListener('wheel', wheel)
  }, [sessionId, leaseId, send, width, height])

  function mouse(event: PointerEvent<HTMLCanvasElement>, eventType: MouseMessage['eventType']) {
    if (!sessionId || !leaseId || !event.isPrimary || event.button > 2) return
    const target = event.currentTarget
    if (eventType === 'mousePressed') {
      target.setPointerCapture(event.pointerId)
      target.focus({ preventScroll: true })
    }
    const moving = eventType === 'mouseMoved'
    const buttons = event.buttons & 7
    const button = moving
      ? (buttons & 1 ? 'left' : buttons & 2 ? 'right' : buttons & 4 ? 'middle' : 'none')
      : (event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left')
    send({ type: 'mouse', sessionId, leaseId, eventType, ...point(event.clientX, event.clientY),
      button, buttons, clickCount: moving ? 0 : 1 })
  }

  function keyDown(event: KeyboardEvent<HTMLCanvasElement>) {
    if (!sessionId || !leaseId || event.nativeEvent.isComposing) return
    const { key, altKey, ctrlKey, metaKey, shiftKey } = event
    if (['Shift', 'Control', 'Meta', 'Alt', 'Dead'].includes(key)) return
    event.preventDefault()
    if ((metaKey || ctrlKey) && /^[qwos]$/i.test(key)) return
    if (key === 'Escape' && shiftKey) return event.currentTarget.blur()
    const modifiers = Number(altKey) + 2 * Number(ctrlKey) + 4 * Number(metaKey) + 8 * Number(shiftKey)
    send({ type: 'key', sessionId, leaseId, key, modifiers })
  }

  return (
    <div className="browser-viewport">
      <canvas aria-label="受控浏览器实时画面" width={width} height={height}
        style={{ aspectRatio: width + ' / ' + height }}
        ref={canvas} tabIndex={leaseId ? 0 : -1} data-interactive={Boolean(leaseId)}
        onContextMenu={(event) => event.preventDefault()}
        onPointerDown={(event) => mouse(event, 'mousePressed')}
        onPointerMove={(event) => mouse(event, 'mouseMoved')}
        onPointerUp={(event) => mouse(event, 'mouseReleased')}
        onPointerCancel={(event) => mouse(event, 'mouseReleased')}
        onKeyDown={keyDown} />
      <div className="browser-private">
        {state?.holder === 'other' ? '其他窗口正在接管，画面已隐藏'
          : live.disconnected ? '画面已断开'
            : session?.controlState === 'NEEDS_HUMAN' && !checking ? '接管后可查看实时页面'
              : '正在获取画面…'}
      </div>
    </div>
  )
}

function TextBar({ onInsert }: { onInsert: (text: string) => void }) {
  const [text, setText] = useState('')
  const tooLong = new TextEncoder().encode(text).length > 1024
  return (
    <form className="browser-text-bar" onSubmit={(event) => {
      event.preventDefault()
      if (!text || tooLong) return
      onInsert(text)
      setText('')
    }}>
      <input aria-label="向受控页面发送文字" autoComplete="off" spellCheck={false}
        placeholder="先点页面输入框，再填入文字" value={text} maxLength={1024}
        onChange={(event) => setText(event.target.value)} />
      <button className="quiet btn-sm" type="submit" disabled={!text || tooLong}>填入</button>
      {tooLong && <small role="alert">文字超过 1024 字节，请分段填入。</small>}
    </form>
  )
}

type Props = { sessionId: string; onClose: (epoch?: number) => void; onLeaseActive?: (active: boolean) => void }

export function BrowserPanel({ sessionId, onClose, onLeaseActive }: Props) {
  const live = useBrowserLive(sessionId)
  const { state, checking, notice } = live
  const session = state?.session
  const leaseId = state?.holder === 'self' ? state.leaseId : undefined
  const active = state?.holder === 'self' || checking
  useLayoutEffect(() => {
    onLeaseActive?.(active)
    return () => onLeaseActive?.(false)
  }, [active, onLeaseActive])
  const waiting = session?.controlState === 'NEEDS_HUMAN'
  const gated = session?.gateKind !== 'none'
  const title = session?.title || session?.siteLabel || '受控浏览器'
  return (
    <aside className="browser-panel" aria-label="受控浏览器">
      <div className="browser-heading">
        <div>
          <h2 title={title}>{title}</h2>
          <small>
            <strong>{session?.domain || (live.disconnected ? '未连接' : '正在连接…')}</strong>
            {session?.initialDomain && session.domain !== session.initialDomain && `（已离开 ${session.initialDomain}）`}
          </small>
        </div>
        <button className="quiet btn-sm" type="button" aria-label="关闭受控浏览器"
          onClick={() => onClose(session?.controlEpoch)}>关闭</button>
      </div>
      <BrowserCanvas live={live} />
      <div className="browser-actions">
        {state?.holder !== 'other' && session && (
          <>
            <div className="controls">
              {leaseId ? (
                <button type="button" className="btn-sm" disabled={checking}
                  onClick={() => live.release()}>交还并继续</button>
              ) : (
                <button type="button" className={waiting ? 'btn-sm' : 'quiet btn-sm'} disabled={checking}
                  onClick={live.takeover}>接管</button>
              )}
              {session.turnWaiting && (waiting || leaseId) && gated && (
                <button type="button" className="quiet btn-sm" disabled={checking}
                  onClick={() => live.release(true)}>改用公开搜索</button>
              )}
            </div>
            {leaseId && !checking &&
              <TextBar key={leaseId} onInsert={(text) => live.send({ type: 'insertText', sessionId, leaseId, text })} />}
            <p>
              {leaseId ? '你正在控制页面。按 Shift + Esc 退出键盘控制。'
                : waiting ? (session.gateReason || '请接管页面，完成操作后交还。') : '助手正在控制页面。'}
            </p>
          </>
        )}
        {live.disconnected && <button className="quiet btn-sm" type="button" onClick={live.reconnect}>重新连接</button>}
        {(checking || notice) && <p role="status">{checking ? '正在检查页面…' : notice}</p>}
      </div>
    </aside>
  )
}
