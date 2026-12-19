import React, { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Attachment, AttachmentInput, AttachmentType } from '@aide/contracts'

const api = '/api/private/attachments'

export function Attachments({ onQuote }: { onQuote: (text: string) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState('')
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  const files = useQuery({
    queryKey: ['attachments'],
    gcTime: 0,
    queryFn: async () => Attachment.array().parse(await (await fetch(api)).json()),
  })

  async function upload(file: File) {
    const input = AttachmentInput.safeParse({ name: file.name, bytes: file.size, type: file.type })
    if (!input.success) return setError('请选择非空的 JPEG、PNG、WebP、MP4 或 WebM 文件，文件名最多 255 个字符，单件最多 128 MiB。')
    setBusy(true)
    setError('')
    setConfirm('')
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
    } catch {
      setError(abort.signal.aborted ? '已停止上传，请核对附件列表。' : '连接中断，请核对附件列表。')
    } finally {
      controller.current = null
      setBusy(false)
      await files.refetch()
    }
  }

  async function remove(id: string) {
    setConfirm('')
    const response = await fetch(`${api}/${id}/delete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    }).catch(() => null)
    setError(response?.ok ? '' : '删除失败，请核对附件列表。')
    await files.refetch()
  }

  return (
    <section className="composer-tray" aria-label="本机附件">
      <div className="composer-tray-head">
        <strong>本机附件</strong>
        {busy ? (
          <button type="button" className="quiet btn-sm" onClick={() => controller.current?.abort()}>停止上传</button>
        ) : (
          <label className="quiet btn-sm file-import-btn">
            选择图片或视频
            <input type="file" hidden accept={AttachmentType.options.join(',')} onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) void upload(file)
            }} />
          </label>
        )}
      </div>
      <small>选中即保存到服务主机，单件最多 128 MiB。引用只填入编号、类型和大小，模型看不到原件。</small>
      {busy && <span role="status">正在上传…</span>}
      {(error || files.isError) && <span role="alert" className="inline-feedback error">{error || '附件列表加载失败'}</span>}
      {files.data?.map((file) => (
        <div className="controls" key={file.id}>
          <strong style={{ overflowWrap: 'anywhere' }}>{file.name}</strong>
          <small>{file.bytes < 1048576 ? `${file.bytes.toLocaleString()} 字节` : `${(file.bytes / 1048576).toFixed(2)} MiB`} · {file.id.slice(0, 8)}</small>
          {confirm === file.id ? (
            <>
              <span>只删除主机原件，已发送的引用和已有备份会保留。</span>
              <button type="button" className="btn-sm" onClick={() => void remove(file.id)}>确认删除</button>
              <button type="button" className="quiet btn-sm" onClick={() => setConfirm('')}>取消</button>
            </>
          ) : (
            <>
              <button type="button" className="quiet btn-sm" onClick={() => onQuote(
                `【本机附件 ${file.id}，${file.type}，${file.bytes} 字节。仅提供文件信息，未提供原件内容。】`,
              )}>引用信息</button>
              <a href={`${api}/${file.id}`} download>下载原件</a>
              <button type="button" className="quiet btn-sm" onClick={() => setConfirm(file.id)}>删除原件</button>
            </>
          )}
        </div>
      ))}
    </section>
  )
}
