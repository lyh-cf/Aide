import React, { useState, useEffect, useLayoutEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { isRasterImage, MAIN_TOPIC_ID } from '@aide/contracts'
import { api, notifyExpiredSession } from './chatApi.js'
import { UPLOAD_ACCEPT, useUpload } from './Attachments.js'
import { AttachedImage, formatFileSize, type DraftAttachment } from './AttachedImage.js'
export function useDraft(signedIn: boolean) {
  const [question, setQuestion] = useState('')
  const [attachment, setAttachment] = useState<DraftAttachment | null>(null)
  const [id, setId] = useState(() => crypto.randomUUID())
  const [sending, setSending] = useState(false)
  const [memoryDisabled, setMemoryDisabled] = useState(false)
  useEffect(() => {
    if (signedIn) return
    setAttachment(null)
    setQuestion('')
    setId(crypto.randomUUID())
    setMemoryDisabled(false)
  }, [signedIn])
  return {
    question,
    setQuestion,
    attachment,
    setAttachment,
    id,
    setId,
    sending,
    setSending,
    memoryDisabled,
    setMemoryDisabled,
  }
}

type Draft = ReturnType<typeof useDraft>

export function useComposerUpload(
  draft: Draft,
  textarea: React.RefObject<HTMLTextAreaElement | null>,
  setNote: (msg: string) => void,
) {
  const { setAttachment, setId, sending } = draft
  const [dragging, setDragging] = useState(false)
  function attach(next: DraftAttachment | null) {
    setAttachment(next)
    setId(crypto.randomUUID())
    setNote('')
    if (next) textarea.current?.focus()
  }
  const transfer = useUpload(attach, notifyExpiredSession)

  const dropZone: React.HTMLAttributes<HTMLDivElement> = {
    onDragOver: (e) => {
      if (!e.dataTransfer?.types.includes('Files')) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      if (!dragging) setDragging(true)
    },
    onDragLeave: (e) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
      setDragging(false)
    },
    onDrop: (e) => {
      if (!e.dataTransfer?.files?.length && !e.dataTransfer?.types.includes('Files')) return
      e.preventDefault()
      setDragging(false)
      if (sending || transfer.busy) return
      const file =
        [...(e.dataTransfer?.files ?? [])].find((item) => isRasterImage(item.type)) ?? e.dataTransfer?.files[0]
      if (file) void transfer.upload(file)
    },
  }
  return { attach, transfer, dragging, dropZone }
}

export function ChatComposer({
  draft,
  modelConnected,
  modelName,
  modelBase,
  topic,
  writing,
  note,
  setNote,
  upload,
  textarea,
  refetch,
  refreshAfterSend,
}: {
  draft: Draft
  modelConnected: boolean
  modelName?: string
  modelBase?: string
  topic: number
  writing?: string
  note: string
  setNote: (message: string) => void
  upload: ReturnType<typeof useComposerUpload>
  textarea: React.RefObject<HTMLTextAreaElement | null>
  refetch: () => Promise<unknown>
  refreshAfterSend: () => Promise<void>
}) {
  const { attach, transfer } = upload
  const client = useQueryClient()
  const picker = useRef<HTMLInputElement>(null)
  const { question, setQuestion, attachment, setAttachment, id, setId, sending, setSending, memoryDisabled } = draft
  const [stopping, setStopping] = useState(false)
  const trimmedQuestion = question.trim()
  const maxQuestionLength = 16000
  const overLimit = trimmedQuestion.length > maxQuestionLength

  useLayoutEffect(() => {
    const input = textarea.current
    if (!input) return
    const resize = () => {
      input.style.height = 'auto'
      input.style.height = input.scrollHeight + 2 + 'px'
    }
    resize()
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [question])
  return (
    <form
      className={'chat-composer' + (memoryDisabled ? ' composer-incognito' : '')}
      onSubmit={async (e) => {
        e.preventDefault()
        if (writing || sending || transfer.busy || (!trimmedQuestion && !attachment)) return
        if (attachment?.kind === 'image' && !modelConnected) {
          return setNote('请先在设置中连接模型。')
        }
        if (overLimit) return setNote(`消息不能超过 ${maxQuestionLength} 个字符`)
        const defaultPrompt =
          attachment?.kind === 'image'
            ? '请描述这张图片。'
            : attachment?.kind === 'file'
              ? attachment.mime.startsWith('video/') || attachment.mime.startsWith('audio/')
                ? '请查看并说明这段媒体文件。'
                : '请阅读并总结这份文档。'
              : ''
        const finalQuestion = trimmedQuestion || defaultPrompt
        setNote('')
        setSending(true)
        const response = await fetch(api, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id,
            ...(topic !== MAIN_TOPIC_ID ? { topic } : {}),
            question: finalQuestion,
            image:
              attachment?.kind === 'image'
                ? {
                    id: attachment.id,
                    mode: attachment.mode,
                    ...(modelName ? { model: modelName } : {}),
                    ...(modelBase ? { base: modelBase } : {}),
                  }
                : undefined,
            files:
              attachment?.kind === 'file'
                ? [
                    {
                      id: attachment.id,
                      name: attachment.name,
                      mime: attachment.mime,
                      size: attachment.size,
                      ...(attachment.sha256 ? { sha256: attachment.sha256 } : {}),
                    },
                  ]
                : undefined,
            memoryDisabled,
          }),
        }).catch(() => null)
        setSending(false)
        if (!response) {
          setNote('发送结果未知，请重试')
          return
        }
        if (response.status === 401) return notifyExpiredSession()
        setId(crypto.randomUUID())
        if (!response.ok) {
          setNote(
            response.status === 422
              ? '发送失败，请先在设置中验证模型'
              : response.status === 409
                ? '发送请求冲突，请刷新后重试'
                : '发送失败，请检查输入后重试',
          )
          return
        }
        setQuestion('')
        setAttachment(null)
        setNote('')
        await Promise.all([refreshAfterSend(), client.invalidateQueries({ queryKey: ['chat-topics'] })])
      }}
    >
      <div className="composer-scroll-area">
        {attachment && (
          <AttachedImage
            key={attachment.id}
            attachment={attachment}
            onChange={attach}
            disabled={sending || transfer.busy}
          />
        )}
        {transfer.busy && (
          <span role="status" className="composer-status">
            正在上传…
          </span>
        )}
        {transfer.error && (
          <span role="alert" className="inline-feedback error">
            {transfer.error}
          </span>
        )}
        <textarea
          ref={textarea}
          aria-label="输入消息"
          onPaste={(event) => {
            const files = [...event.clipboardData.files]
            if (!files.length) return
            const file = files.find((item) => isRasterImage(item.type)) ?? files[0]
            if (!file) return
            event.preventDefault()
            if (sending || transfer.busy) return
            void transfer.upload(file)
          }}
          value={question}
          disabled={sending}
          rows={1}
          title="Enter 发送，Shift + Enter 换行"
          onChange={(e) => {
            setQuestion(e.target.value)
            setId(crypto.randomUUID())
          }}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.ctrlKey &&
              !e.metaKey &&
              !e.altKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault()
              if (!sending && !writing && !transfer.busy && (trimmedQuestion || attachment) && !overLimit) {
                e.currentTarget.form?.requestSubmit()
              }
            }
          }}
          placeholder={
            attachment?.kind === 'image'
              ? '想了解这张图片的什么内容？'
              : attachment?.kind === 'file'
                ? '按 Enter 直接分析文件，或输入具体问题…'
                : memoryDisabled
                  ? '无痕交流 · 保留历史，不读写个人记忆…'
                  : '发消息，或交代一件要在后台完成的事…'
          }
        />

        {overLimit && (
          <span role="alert" className="inline-feedback error">
            最多输入 {maxQuestionLength} 个字符（当前 {trimmedQuestion.length}）
          </span>
        )}
        {note && (
          <span role="status" className="composer-status">
            {note}
          </span>
        )}
      </div>

      <div className="composer-bar">
        <div className="composer-pills">
          <input
            type="file"
            ref={picker}
            hidden
            disabled={sending || transfer.busy}
            aria-label="添加文件"
            accept={UPLOAD_ACCEPT}
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) void transfer.upload(file)
            }}
          />
          <button
            type="button"
            disabled={sending || transfer.busy}
            onClick={() => picker.current?.click()}
            className={'composer-pill composer-upload-pill' + (sending || transfer.busy ? ' is-disabled' : '')}
            title="添加图片、音视频、PDF、Office 文档、表格或代码文件（单件最多 256 MiB）"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M12 5v14M5 12h14" />
            </svg>
            <span>添加</span>
          </button>
        </div>

        <div className="composer-submit-group">
          {trimmedQuestion.length > 400 && !overLimit && (
            <small className="char-count">
              {trimmedQuestion.length} / {maxQuestionLength}
            </small>
          )}
          {writing && (
            <button
              type="button"
              className="quiet"
              disabled={stopping}
              onClick={async () => {
                setStopping(true)
                try {
                  const response = await fetch(api + '/' + writing + '/stop', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: '{}',
                  }).catch(() => null)
                  if (response?.status === 401) return notifyExpiredSession()
                  if (!response?.ok && response?.status !== 409) setNote('停止失败，请检查连接后重试')
                  await refetch()
                } finally {
                  setStopping(false)
                }
              }}
            >
              {stopping ? '正在停止…' : '停止回答'}
            </button>
          )}
          <button
            type="submit"
            disabled={sending || !!writing || transfer.busy || (!trimmedQuestion && !attachment) || overLimit}
          >
            {sending ? '发送中…' : '发送'}
          </button>
        </div>
      </div>
    </form>
  )
}
