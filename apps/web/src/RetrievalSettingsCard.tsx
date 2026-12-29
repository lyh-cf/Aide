import React, { useState, useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { EmbeddingInfo, RerankInfo, SttInfo, type RetrievalCorpusScopes } from '@aide/contracts'

const DEFAULT_SCOPES: RetrievalCorpusScopes = { memory: true, history: false, library: false }

const RUNTIME_LABELS: Record<EmbeddingInfo['runtimeStatus'], { text: string; tone: string }> = {
  cloud_ready: { text: '云端向量已就绪', tone: 'badge-ok' },
  local_ready: { text: '本机语义向量就绪', tone: 'badge-ok' },
  local_loading: { text: '本机模型加载中（词面检索兜底）', tone: 'badge-muted' },
  lexical_only: { text: '纯词面降级（未就绪稠密向量）', tone: 'badge-warn' },
  degraded: { text: '异常降级（纯词面检索）', tone: 'badge-warn' },
}

function ScopeCheckboxes({
  value,
  disabled,
  onChange,
  label,
}: {
  value: RetrievalCorpusScopes
  disabled: boolean
  onChange: (next: RetrievalCorpusScopes) => void
  label: string
}) {
  return (
    <div role="group" aria-label={label} className="retrieval-scope-group">
      <span className="retrieval-scope-label">{label}</span>
      <div className="retrieval-scope-row">
        {(
          [
            ['memory', '个人记忆'],
            ['history', '历史对话'],
            ['library', '资料库文档'],
          ] as const
        ).map(([key, text]) => (
          <label key={key} className="checkbox-row">
            <input
              type="checkbox"
              disabled={disabled}
              checked={value[key]}
              onChange={(e) => onChange({ ...value, [key]: e.target.checked })}
            />
            <span>{text}</span>
          </label>
        ))}
      </div>
    </div>
  )
}

export function RetrievalSettingsCard() {
  const embQuery = useQuery({
    queryKey: ['embedding'],
    queryFn: async () => EmbeddingInfo.parse(await (await fetch('/api/private/embedding')).json()),
  })
  const rerankQuery = useQuery({
    queryKey: ['rerank'],
    queryFn: async () => RerankInfo.parse(await (await fetch('/api/private/rerank')).json()),
  })
  const sttQuery = useQuery({
    queryKey: ['stt'],
    queryFn: async () => SttInfo.parse(await (await fetch('/api/private/stt')).json()),
  })

  const emb = embQuery.data
  const rr = rerankQuery.data
  const stt = sttQuery.data

  const [reuseMain, setReuseMain] = useState(true)
  const [base, setBase] = useState('')
  const [model, setModel] = useState('')
  const [key, setKey] = useState('')
  const [embScopes, setEmbScopes] = useState<RetrievalCorpusScopes>(DEFAULT_SCOPES)
  const [embBusy, setEmbBusy] = useState(false)
  const [embFeedback, setEmbFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  const [rrReuseMain, setRrReuseMain] = useState(false)
  const [rrBase, setRrBase] = useState('')
  const [rrModel, setRrModel] = useState('')
  const [rrKey, setRrKey] = useState('')
  const [rrScopes, setRrScopes] = useState<RetrievalCorpusScopes>(DEFAULT_SCOPES)
  const [rrBusy, setRrBusy] = useState(false)
  const [rrFeedback, setRrFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  const [sttReuseMain, setSttReuseMain] = useState(false)
  const [sttBase, setSttBase] = useState('')
  const [sttModel, setSttModel] = useState('whisper-1')
  const [sttKey, setSttKey] = useState('')
  const [sttBusy, setSttBusy] = useState(false)
  const [sttFeedback, setSttFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  useEffect(() => {
    if (!emb) return
    setReuseMain(emb.configured ? emb.reuseMainProvider : true)
    if (emb.embeddingBase) setBase(emb.embeddingBase)
    if (emb.embeddingModel) setModel(emb.embeddingModel)
    setEmbScopes(emb.outboundScopes)
  }, [emb?.configured, emb?.reuseMainProvider, emb?.embeddingBase, emb?.embeddingModel, emb?.outboundScopes.memory, emb?.outboundScopes.history, emb?.outboundScopes.library])

  useEffect(() => {
    if (!rr) return
    setRrReuseMain(rr.configured ? rr.reuseMainProvider : false)
    if (rr.rerankBase) setRrBase(rr.rerankBase)
    if (rr.rerankModel) setRrModel(rr.rerankModel)
    setRrScopes(rr.outboundScopes)
  }, [rr?.configured, rr?.reuseMainProvider, rr?.rerankBase, rr?.rerankModel, rr?.outboundScopes.memory, rr?.outboundScopes.history, rr?.outboundScopes.library])

  useEffect(() => {
    if (!stt) return
    setSttReuseMain(stt.configured ? stt.reuseMainProvider : false)
    if (stt.sttBase) setSttBase(stt.sttBase)
    if (stt.sttModel) setSttModel(stt.sttModel)
  }, [stt?.configured, stt?.reuseMainProvider, stt?.sttBase, stt?.sttModel])

  const statusMeta = emb ? RUNTIME_LABELS[emb.runtimeStatus] : { text: '正在检测…', tone: 'badge-muted' }
  const badgeText = emb?.configured && emb.embeddingModel
    ? `云端向量 · ${emb.embeddingModel}`
    : emb?.activeModel
      ? `${statusMeta.text} · ${emb.activeModel}`
      : statusMeta.text

  const cov = emb?.coverage
  const coverageLine = cov
    ? `索引覆盖：记忆 ${cov.memory.vectorizedChunks}/${cov.memory.totalChunks} 条 · 历史 ${cov.history.vectorizedChunks}/${cov.history.totalChunks} 块 · 资料库 ${cov.library.vectorizedChunks}/${cov.library.totalChunks} 块${cov.library.partialSources > 0 ? `（${cov.library.partialSources} 份文档因体积上限仅部分建块）` : ''}`
    : null

  return (
    <section id="settings-embedding" className="settings-card" aria-label="检索与精排">
      <div className="card-header-row">
        <h2>检索与精排</h2>
        <strong className={'status-badge ' + statusMeta.tone}>{badgeText}</strong>
      </div>
      <p className="card-desc">
        默认在本地以中文分词 BM25 + 语义向量（BGE-base-zh ONNX）融合检索，零数据离机；模型未就绪时如实降级为纯词面检索。也可按需接入 OpenAI 兼容的云端 /embeddings 与 /rerank 接口提升精度与拒答校准。
      </p>
      {coverageLine && <p className="muted-hint">{coverageLine}</p>}

      <form
        className="retrieval-subform"
        onSubmit={async (e) => {
          e.preventDefault()
          if (embBusy || !model.trim()) return
          setEmbBusy(true)
          setEmbFeedback(null)
          try {
            const response = await fetch('/api/private/embedding', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                reuseMainProvider: reuseMain,
                embeddingBase: reuseMain ? undefined : base.trim(),
                embeddingModel: model.trim(),
                embeddingKey: reuseMain ? undefined : key.trim(),
                outboundScopes: embScopes,
              }),
            }).catch(() => null)
            if (response?.status === 204) {
              setKey('')
              setEmbFeedback({ kind: 'ok', text: '云端向量模型已验证并启用' })
              await embQuery.refetch()
            } else {
              setEmbFeedback({
                kind: 'error',
                text:
                  response?.status === 400
                    ? '请先配置主模型服务，或取消勾选复用并填写独立向量服务地址与密钥'
                    : response?.status === 403
                      ? '向量服务密钥被拒绝，请核对后重试'
                      : response?.status === 422
                        ? '向量服务地址无效：请填写 https:// 地址或本机 127.0.0.1 / localhost'
                        : '无法验证云端向量模型，将继续使用本机检索',
              })
            }
          } finally {
            setEmbBusy(false)
          }
        }}
      >
        <label className="checkbox-row model-toggle">
          <input
            type="checkbox"
            checked={reuseMain}
            disabled={embBusy}
            onChange={(e) => {
              setReuseMain(e.target.checked)
              setEmbFeedback(null)
            }}
          />
          <span>复用主模型服务的地址与密钥</span>
        </label>
        {!reuseMain && (
          <label>
            Embedding 接口地址
            <input
              value={base}
              disabled={embBusy}
              required={!reuseMain}
              onChange={(e) => {
                setBase(e.target.value)
                setEmbFeedback(null)
              }}
              placeholder="https://api.openai.com/v1 或 http://127.0.0.1:11434/v1"
            />
          </label>
        )}
        <label>
          Embedding 模型标识
          <input
            value={model}
            disabled={embBusy}
            required
            onChange={(e) => {
              setModel(e.target.value)
              setEmbFeedback(null)
            }}
            placeholder="如 text-embedding-3-small 或 BAAI/bge-m3"
          />
        </label>
        {!reuseMain && (
          <label>
            Embedding 访问凭证
            <input
              type="password"
              autoComplete="off"
              value={key}
              disabled={embBusy}
              onChange={(e) => {
                setKey(e.target.value)
                setEmbFeedback(null)
              }}
              placeholder={
                emb?.configured && !emb.reuseMainProvider ? '已保存凭证（留空可复用）' : '输入 Embedding 访问凭证'
              }
            />
          </label>
        )}
        <ScopeCheckboxes
          label="允许外发至云端 /embeddings 的语料范围（无痕对话永不外发）"
          value={embScopes}
          disabled={embBusy}
          onChange={(next) => {
            setEmbScopes(next)
            setEmbFeedback(null)
          }}
        />
        {embFeedback && (
          <div role={embFeedback.kind === 'error' ? 'alert' : 'status'} className={'inline-feedback ' + embFeedback.kind}>
            {embFeedback.text}
          </div>
        )}
        <div className="form-actions">
          <button type="submit" disabled={embBusy || !model.trim()}>
            {embBusy ? '正在验证…' : '验证并启用云端向量'}
          </button>
          {emb?.configured && (
            <button
              type="button"
              className="quiet"
              disabled={embBusy}
              onClick={async () => {
                const response = await fetch('/api/private/embedding', {
                  method: 'DELETE',
                  headers: { 'Content-Type': 'application/json' },
                }).catch(() => null)
                if (response?.ok) {
                  setModel('')
                  setKey('')
                  setEmbFeedback({ kind: 'ok', text: '已切回本机语义向量' })
                  await embQuery.refetch()
                }
              }}
            >
              切回本机语义向量
            </button>
          )}
        </div>
      </form>

      <details className="retrieval-subpanel">
        <summary>
          精排（Reranker）：{rr?.configured ? `已启用云端 · ${rr.rerankModel}` : '关闭（默认使用一阶段融合粗排）'}
        </summary>
        <p className="card-desc">
          可选接入通用云端 /rerank 接口（如 Cohere / Jina / SiliconFlow / vLLM BGE-Reranker），显著提升 Top-1 命中率与不可答拒答校准；超时或故障时自动无感回退粗排。
        </p>
        <form
          className="retrieval-subform"
          onSubmit={async (e) => {
            e.preventDefault()
            if (rrBusy || !rrModel.trim()) return
            setRrBusy(true)
            setRrFeedback(null)
            try {
              const response = await fetch('/api/private/rerank', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  reuseMainProvider: rrReuseMain,
                  rerankBase: rrReuseMain ? undefined : rrBase.trim(),
                  rerankModel: rrModel.trim(),
                  rerankKey: rrReuseMain ? undefined : rrKey.trim(),
                  outboundScopes: rrScopes,
                }),
              }).catch(() => null)
              if (response?.status === 204) {
                setRrKey('')
                setRrFeedback({ kind: 'ok', text: '云端精排已验证并启用' })
                await rerankQuery.refetch()
              } else {
                setRrFeedback({
                  kind: 'error',
                  text:
                    response?.status === 400
                      ? '请填写完整的精排接口地址、模型名与密钥'
                      : response?.status === 403
                        ? '精排服务密钥被拒绝'
                        : response?.status === 422
                          ? '精排接口地址无效'
                          : '精排接口验证失败，请检查地址与模型名',
                })
              }
            } finally {
              setRrBusy(false)
            }
          }}
        >
          <label className="checkbox-row model-toggle">
            <input
              type="checkbox"
              checked={rrReuseMain}
              disabled={rrBusy}
              onChange={(e) => {
                setRrReuseMain(e.target.checked)
                setRrFeedback(null)
              }}
            />
            <span>精排复用主模型服务的地址与密钥</span>
          </label>
          {!rrReuseMain && (
            <label>
              Rerank 接口地址
              <input
                value={rrBase}
                disabled={rrBusy}
                required={!rrReuseMain}
                onChange={(e) => {
                  setRrBase(e.target.value)
                  setRrFeedback(null)
                }}
                placeholder="https://api.siliconflow.cn/v1 或 https://api.jina.ai/v1"
              />
            </label>
          )}
          <label>
            Rerank 模型标识
            <input
              value={rrModel}
              disabled={rrBusy}
              required
              onChange={(e) => {
                setRrModel(e.target.value)
                setRrFeedback(null)
              }}
              placeholder="如 BAAI/bge-reranker-v2-m3 或 jina-reranker-v2-base-multilingual"
            />
          </label>
          {!rrReuseMain && (
            <label>
              Rerank 访问凭证
              <input
                type="password"
                autoComplete="off"
                value={rrKey}
                disabled={rrBusy}
                onChange={(e) => {
                  setRrKey(e.target.value)
                  setRrFeedback(null)
                }}
                placeholder={rr?.configured && !rr.reuseMainProvider ? '已保存凭证（留空可复用）' : '输入 Rerank 访问凭证'}
              />
            </label>
          )}
          <ScopeCheckboxes
            label="允许外发至云端 /rerank 的语料范围（无痕对话永不外发）"
            value={rrScopes}
            disabled={rrBusy}
            onChange={(next) => {
              setRrScopes(next)
              setRrFeedback(null)
            }}
          />
          {rrFeedback && (
            <div role={rrFeedback.kind === 'error' ? 'alert' : 'status'} className={'inline-feedback ' + rrFeedback.kind}>
              {rrFeedback.text}
            </div>
          )}
          <div className="form-actions">
            <button type="submit" disabled={rrBusy || !rrModel.trim()}>
              {rrBusy ? '正在验证…' : '验证并启用精排'}
            </button>
            {rr?.configured && (
              <button
                type="button"
                className="quiet"
                disabled={rrBusy}
                onClick={async () => {
                  const response = await fetch('/api/private/rerank', {
                    method: 'DELETE',
                    headers: { 'Content-Type': 'application/json' },
                  }).catch(() => null)
                  if (response?.ok) {
                    setRrModel('')
                    setRrKey('')
                    setRrFeedback({ kind: 'ok', text: '已关闭云端精排' })
                    await rerankQuery.refetch()
                  }
                }}
              >
                关闭精排
              </button>
            )}
          </div>
        </form>
      </details>

      <details className="retrieval-subpanel">
        <summary>
          语音转写（STT）：
          {stt?.configured
            ? `已启用云端 · ${stt.sttModel}`
            : stt?.localAvailable
              ? '本机可用（macOS Speech）'
              : '未配置（Linux 服务器默认仅提取音轨信息，不假装静音）'}
        </summary>
        <p className="card-desc">
          音视频拆解（inspect_media）在 Linux 服务器上无系统离线语音转写时，可配置 OpenAI Whisper 兼容 /audio/transcriptions 接口以启用音轨转写。
        </p>
        <form
          className="retrieval-subform"
          onSubmit={async (e) => {
            e.preventDefault()
            if (sttBusy || !sttModel.trim()) return
            setSttBusy(true)
            setSttFeedback(null)
            try {
              const response = await fetch('/api/private/stt', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  reuseMainProvider: sttReuseMain,
                  sttBase: sttReuseMain ? undefined : sttBase.trim(),
                  sttModel: sttModel.trim(),
                  sttKey: sttReuseMain ? undefined : sttKey.trim(),
                }),
              }).catch(() => null)
              if (response?.status === 204) {
                setSttKey('')
                setSttFeedback({ kind: 'ok', text: '云端语音转写已验证并启用' })
                await sttQuery.refetch()
              } else {
                setSttFeedback({
                  kind: 'error',
                  text:
                    response?.status === 400
                      ? '请填写完整的语音转写接口地址与密钥'
                      : response?.status === 403
                        ? '语音转写服务密钥被拒绝'
                        : response?.status === 422
                          ? '语音转写接口地址无效'
                          : '语音转写接口验证失败，请确认支持 /audio/transcriptions',
                })
              }
            } finally {
              setSttBusy(false)
            }
          }}
        >
          <label className="checkbox-row model-toggle">
            <input
              type="checkbox"
              checked={sttReuseMain}
              disabled={sttBusy}
              onChange={(e) => {
                setSttReuseMain(e.target.checked)
                setSttFeedback(null)
              }}
            />
            <span>语音转写复用主模型服务的地址与密钥</span>
          </label>
          {!sttReuseMain && (
            <label>
              STT 接口地址
              <input
                value={sttBase}
                disabled={sttBusy}
                required={!sttReuseMain}
                onChange={(e) => {
                  setSttBase(e.target.value)
                  setSttFeedback(null)
                }}
                placeholder="https://api.openai.com/v1"
              />
            </label>
          )}
          <label>
            STT 模型标识
            <input
              value={sttModel}
              disabled={sttBusy}
              required
              onChange={(e) => {
                setSttModel(e.target.value)
                setSttFeedback(null)
              }}
              placeholder="whisper-1"
            />
          </label>
          {!sttReuseMain && (
            <label>
              STT 访问凭证
              <input
                type="password"
                autoComplete="off"
                value={sttKey}
                disabled={sttBusy}
                onChange={(e) => {
                  setSttKey(e.target.value)
                  setSttFeedback(null)
                }}
                placeholder={stt?.configured && !stt.reuseMainProvider ? '已保存凭证（留空可复用）' : '输入 STT 访问凭证'}
              />
            </label>
          )}
          {sttFeedback && (
            <div role={sttFeedback.kind === 'error' ? 'alert' : 'status'} className={'inline-feedback ' + sttFeedback.kind}>
              {sttFeedback.text}
            </div>
          )}
          <div className="form-actions">
            <button type="submit" disabled={sttBusy || !sttModel.trim()}>
              {sttBusy ? '正在验证…' : '验证并启用语音转写'}
            </button>
            {stt?.configured && (
              <button
                type="button"
                className="quiet"
                disabled={sttBusy}
                onClick={async () => {
                  const response = await fetch('/api/private/stt', {
                    method: 'DELETE',
                    headers: { 'Content-Type': 'application/json' },
                  }).catch(() => null)
                  if (response?.ok) {
                    setSttKey('')
                    setSttFeedback({ kind: 'ok', text: '已停用云端语音转写' })
                    await sttQuery.refetch()
                  }
                }}
              >
                停用云端语音转写
              </button>
            )}
          </div>
        </form>
      </details>

      <small className="muted-hint">
        隐私与删除边界：遗忘某条记忆后立即停止召回；物理删除会同步清理派生检索与向量缓存；原始对话记录、已生成的会话压缩摘要及此前导出的备份保留各自生命周期。
      </small>
    </section>
  )
}
