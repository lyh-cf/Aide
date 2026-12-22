import { useCallback, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { BrowserServerMessage, type BrowserClientMessage } from '@aide/contracts'

type LiveState = Extract<BrowserServerMessage, { type: 'state' }>

export function useBrowserLive(sessionId: string) {
  const client = useQueryClient()
  const canvas = useRef<HTMLCanvasElement>(null)
  const socket = useRef<WebSocket | null>(null)
  const [state, setState] = useState<LiveState>()
  const [notice, setNotice] = useState('')
  const [disconnected, setDisconnected] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [checking, setChecking] = useState(false)
  const send = useCallback((message: BrowserClientMessage) => {
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(message))
  }, [])

  useEffect(() => {
    const surface = canvas.current!
    const context = surface.getContext('2d')
    const endpoint = new URL('/api/private/browser/live', location.href)
    endpoint.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    endpoint.searchParams.set('sessionId', sessionId)
    const ws = new WebSocket(endpoint)
    socket.current = ws
    setDisconnected(false)
    setNotice('')
    let current: LiveState | undefined
    let paintToken = 0
    const clear = () => {
      paintToken++
      delete surface.dataset.live
      context?.clearRect(0, 0, surface.width, surface.height)
    }
    const heartbeat = window.setInterval(() => {
      if (current?.holder === 'self' && current.leaseId) {
        send({ type: 'heartbeat', sessionId, leaseId: current.leaseId })
      }
    }, 10_000)
    ws.onopen = () => send({ type: 'subscribe', sessionId })
    ws.onmessage = (event) => {
      let data: unknown
      try { data = JSON.parse(event.data) } catch { return }
      const parsed = BrowserServerMessage.safeParse(data)
      if (!parsed.success) return
      const message = parsed.data
      if (message.type === 'state') {
        if (message.session.sessionId !== sessionId) return
        if (message.holder === 'other' || (current?.holder === 'self' && current.leaseId !== message.leaseId)) {
          clear()
        }
        current = message
        setState(message)
      } else if (message.type === 'frame') {
        if (!context || current?.holder === 'other') return
        const token = ++paintToken
        const image = new Image()
        image.onload = () => {
          if (paintToken !== token || ws.readyState !== WebSocket.OPEN) return
          const width = current?.session.viewportWidth ?? 1280
          const height = current?.session.viewportHeight ?? 800
          const pixels = Math.max(width, Math.round(surface.clientWidth * devicePixelRatio))
          if (surface.width !== pixels || surface.height !== Math.round(pixels * height / width)) {
            surface.width = pixels
            surface.height = Math.round(pixels * height / width)
          }
          context.drawImage(image, 0, 0, surface.width, surface.height)
          surface.dataset.live = 'true'
          surface.dataset.framesDrawn = String(Number(surface.dataset.framesDrawn ?? 0) + 1)
          send({ type: 'painted', seq: message.seq, generation: message.generation })
        }
        image.src = 'data:image/jpeg;base64,' + message.data
      } else if (message.type === 'release_check') {
        setChecking(false)
        setNotice(message.ok ? (message.siteStatus === 'logged_in' ? '已保存登录态' : '页面已交还')
          : message.reason || '还需完成验证，请继续操作。')
        void client.invalidateQueries({ queryKey: ['browser-sites'] })
      } else {
        setChecking(false)
        setNotice(message.message)
      }
    }
    ws.onclose = (event) => {
      clear()
      window.clearInterval(heartbeat)
      if (event.code === 1008) void client.invalidateQueries({ queryKey: ['session'] })
      setState(undefined)
      setChecking(false)
      setDisconnected(true)
      setNotice('连接已断开，请重新连接。')
    }
    return () => {
      ws.onopen = null
      ws.onmessage = null
      ws.onclose = null
      window.clearInterval(heartbeat)
      clear()
      send({ type: 'unsubscribe', sessionId })
      ws.close()
      socket.current = null
    }
  }, [client, send, sessionId, attempt])

  function takeover() {
    setNotice('')
    send({ type: 'takeover', sessionId })
  }

  function release(fallbackToPublicSearch = false) {
    setChecking(!fallbackToPublicSearch)
    setNotice(fallbackToPublicSearch ? '已请求公开搜索，当前页面保留在这里。' : '')
    send({ type: 'release', sessionId, leaseId: state?.leaseId, fallbackToPublicSearch })
  }

  return { canvas, state, notice, send, checking, takeover, release,
    disconnected, reconnect: () => setAttempt(n => n + 1) }
}
