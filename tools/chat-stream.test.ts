import { randomUUID } from 'node:crypto'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Turn } from '@aide/contracts'
import { expect, test } from 'vitest'
import { streamingTurn } from '../apps/web/src/chatApi.js'
import { ChatTurnView, useTurnActions } from '../apps/web/src/ChatTurnView.js'
import { useArtifacts } from '../apps/web/src/ArtifactDrawer.js'
import { useDelegations } from '../apps/web/src/useDelegations.js'

test('IM 突发只订阅一个在写轮，停止和完成后依次切换，重试使用当前代次', () => {
  const turns = Array.from({ length: 12 }, (_, index) => ({
    id: String(index), generation: 0, kind: 'chat' as const, state: 'writing' as 'writing' | 'done' | 'interrupted',
  }))
  turns[3]!.state = 'interrupted'
  for (const turn of turns) {
    if (turn.state !== 'writing') continue
    expect(streamingTurn(turns)).toEqual(turn)
    turn.state = 'done'
  }
  expect(streamingTurn(turns)).toBeUndefined()
  turns[3]!.state = 'writing'
  turns[3]!.generation++
  expect(streamingTurn(turns)).toMatchObject({ id: '3', generation: 1 })
})

test('重试历史 A 保持时间线原位置，唯一的流仍服务于先准入的 B', () => {
  const a = { id: 'a', generation: 1, kind: 'chat', state: 'writing', admissionSeq: 3 } as const
  const b = { id: 'b', generation: 0, kind: 'chat', state: 'writing', admissionSeq: 2 } as const
  expect(streamingTurn([a, b])).toEqual(b)
  expect(streamingTurn([a, { ...b, state: 'done' }])).toEqual(a)
})

test('待恢复的 IM 有可用的停止恢复入口，排队中的 Web 轮不禁用它', () => {
  const turn = Turn.parse({ id: randomUUID(), topic: 1, kind: 'chat', sourceChannel: 'telegram',
    question: '原提问', answer: '', state: 'interrupted', pendingRecovery: true })
  function View() {
    const agreements = useDelegations(false)
    const actions = useTurnActions(async () => {}, agreements, () => {})
    return React.createElement(ChatTurnView, {
      turn, agreements, actions, writing: 'queued', artifactsQuery: useArtifacts(false),
      memoryDisabled: false, sending: false, setNote: () => {}, onSubmitted: async () => {},
    })
  }
  const html = renderToStaticMarkup(React.createElement(QueryClientProvider, { client: new QueryClient() },
    React.createElement(View)))
  expect(html).toMatch(/<button(?![^>]*disabled)[^>]*>停止恢复<\/button>/)
  expect(html).not.toMatch(/编辑提问|重新生成|重试/)
})
