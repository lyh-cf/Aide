import React, { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { DraftImage } from './AttachedImage.js'
import { Attachment, AttachmentInput, AttachmentType, ImageHeader, VideoHeader } from '@aide/contracts'

const api = '/api/private/attachments'

const formats = { 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/webp': 'WebP', 'video/mp4': 'MP4', 'video/webm': 'WebM' }

function MediaDetails({ file }: { file: typeof Attachment._output }) {
  const video = file.type.startsWith('video/')
  const endpoint = video ? 'video-header' : 'image-header'
  const label = video ? '视频' : '图片'
  const header = useQuery({
    queryKey: [endpoint, file.id],
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const response = await fetch(`${api}/${file.id}/${endpoint}`, { signal })
      if (response.status === 422) return null
      if (!response.ok) throw Error(`${label}信息读取失败`)
      return (video ? VideoHeader : ImageHeader).parse(await response.json())
    },
  })
  if (header.isPending) return <small role="status">正在读取{label}信息…</small>
  if (header.isError) return <small role="alert">无法读取{label}，请检查登录状态和原件。</small>
  if (!header.data) return <small role="status">{video ? '在读取限额内未识别出视频轨尺寸。' : '在文件前 64 KiB 内未识别出图片尺寸。'}</small>
  const { type, width, height } = header.data
  const pixels = BigInt(width) * BigInt(height)
  return (
    <small role="status" style={{ flexBasis: '100%', overflowWrap: 'anywhere' }}>
      {video ? '容器声明' : '文件头显示'} {formats[type]} · {width} × {height} · {'durationMs' in header.data
        ? (header.data.durationMs === null ? '时长未知' : `${header.data.durationMs / 1000} 秒`)
        : `${pixels} 像素`}。未解码，仅本机查看。
      {type !== file.type && `与上传声明 ${file.type} 不符，引用仍使用上传声明。`}
      {pixels * 4n > 64n * 1024n * 1024n && '按每像素 4 字节估算，单帧占用超过 64 MiB。'}
    </small>
  )
}

export function useUpload(onImage: (image: DraftImage | null) => void) {
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])

  async function upload(file: File) {
    if (controller.current) return
    onImage(null)
    const input = AttachmentInput.safeParse({ name: file.name, bytes: file.size, type: file.type })
    if (!input.success) return setError('请选择非空的 JPEG、PNG、WebP、MP4 或 WebM 文件，文件名最多 255 个字符，单件最多 128 MiB。')
    setBusy(true)
    setError('')
    const abort = new AbortController()
    controller.current = abort
    try {
      const response = await fetch(api, {
        method: 'POST',
        headers: { 'Content-Type': file.type, 'X-Aide-Filename': encodeURIComponent(file.name) },
        body: file,
        signal: abort.signal,
      })
      if (response.status === 413) setError('本机附件最多 200 件、合计 512 MiB。请先清理不需要的附件。')
      else if (response.status === 409) setError('另一个附件正在上传，请稍后重试。')
      else if (!response.ok) setError('上传失败，请重试。')
      else {
        const saved = Attachment.parse(await response.json())
        if (!abort.signal.aborted && saved.type.startsWith('image/')) onImage({ id: saved.id, name: saved.name, mode: 'text' })
      }
    } catch {
      setError(abort.signal.aborted ? '已停止上传，请核对附件列表。' : '连接中断，请核对附件列表。')
    } finally {
      controller.current = null
      setBusy(false)
      await client.invalidateQueries({ queryKey: ['attachments'] })
    }
  }
  return { busy, error, setError, upload, cancel: () => controller.current?.abort() }
}

export function Attachments({ transfer, selected, sending, onImage, onQuote }: {
  transfer: ReturnType<typeof useUpload>
  sending: boolean
  selected?: string
  onImage: (image: DraftImage | null) => void
  onQuote: (text: string) => void
}) {
  const { busy, error, setError, upload, cancel } = transfer
  const [confirm, setConfirm] = useState('')
  const [inspecting, setInspecting] = useState('')
  const [showCopies, setShowCopies] = useState(false)
  const files = useQuery({
    queryKey: ['attachments'],
    gcTime: 0,
    queryFn: async () => Attachment.array().parse(await (await fetch(api)).json()),
  })

  const originals = new Map<string, typeof Attachment._output>()
  for (const file of files.data ?? []) {
    const key = `${file.digest}/${file.type}/${file.name}`
    if (!originals.has(key) || file.id === selected) originals.set(key, file)
  }
  const copies = (files.data?.length ?? 0) - originals.size

  async function remove(id: string) {
    setConfirm('')
    if (selected === id) onImage(null)
    const response = await fetch(`${api}/${id}/delete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    }).catch(() => null)
    setError(response?.ok ? '' : '删除失败，请核对附件列表。')
    await files.refetch()
  }

  return (
    <section className="composer-tray attachment-tray" aria-label="本机附件">
      <div className="composer-tray-head">
        <strong>本机附件</strong>
        {busy ? (
          <button type="button" className="quiet btn-sm" onClick={cancel}>停止上传</button>
        ) : (
          <label className="quiet btn-sm file-import-btn">
            选择图片或视频
            <input type="file" hidden disabled={sending} accept={AttachmentType.options.join(',')} onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) void upload(file)
            }} />
          </label>
        )}
      </div>
      <small>图片自动附到下一条消息，可预览文字。看图限 12 MiB，文件保存限 128 MiB。视频仅存本机。</small>
      {busy && <span role="status">正在上传…</span>}
      {(error || files.isError) && <span role="alert" className="inline-feedback error">{error || '附件列表加载失败'}</span>}
      {copies > 0 && <button type="button" className="ghost btn-sm" onClick={() => setShowCopies(!showCopies)}>
        {showCopies ? '收起重复附件' : `显示另外 ${copies} 份重复附件`}
      </button>}
      <div className="attachment-library">
      {(showCopies ? files.data ?? [] : [...originals.values()]).map((file) => (
        <div className="attachment-row" key={file.id}>
          <div className="attachment-name">
            <strong title={file.name}>{file.name}</strong>
            <small>{formats[file.type]} · {file.bytes < 1048576 ? `${file.bytes.toLocaleString()} 字节` : `${(file.bytes / 1048576).toFixed(2)} MiB`}</small>
          </div>
          <div className="attachment-actions">
          {confirm === file.id ? (
            <>
              <span>只删除主机原件，已发送的引用和已有备份会保留。</span>
              <button type="button" className="btn-sm" onClick={() => void remove(file.id)}>确认删除</button>
              <button type="button" className="quiet btn-sm" onClick={() => setConfirm('')}>取消</button>
            </>
          ) : (
            <>
              {file.type.startsWith('image/') && <button type="button" className="btn-sm" disabled={busy || sending}
                onClick={() => onImage({ id: file.id, name: file.name, mode: 'text' })}>
                {selected === file.id ? '已附上' : '附到消息'}
              </button>}
              <button type="button" className="ghost btn-sm" aria-expanded={inspecting === file.id}
                onClick={() => setInspecting(inspecting === file.id ? '' : file.id)}>
                {inspecting === file.id ? '收起' : '查看'}{file.type.startsWith('video/') ? '视频' : '图片'}信息
              </button>
              <button type="button" className="ghost btn-sm" disabled={busy || sending} title="仅引用编号、上传类型与大小，不发图片内容" onClick={() => onQuote(
                `【本机附件 ${file.id}，${file.type}，${file.bytes} 字节。仅提供文件信息，未提供原件内容。】`,
              )}>只引用信息</button>
              <a href={`${api}/${file.id}`} download>下载原件</a>
              <button type="button" className="ghost btn-sm" onClick={() => { setInspecting(''); setConfirm(file.id) }}>删除原件</button>
            </>
          )}
          </div>
          {inspecting === file.id && <MediaDetails file={file} />}
        </div>
      ))}
      </div>
    </section>
  )
}
