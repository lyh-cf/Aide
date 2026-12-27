import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  Attachment,
  AttachmentInput,
  MAX_ATTACHMENT_BYTES,
  inferAttachmentType,
  isRasterImage,
} from '@aide/contracts'
import type { DraftAttachment } from './AttachedImage.js'

const attachmentsApi = '/api/private/attachments'

export const UPLOAD_ACCEPT = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/bmp', 'image/tiff', 'image/heic', 'image/gif', '.bmp', '.tif', '.tiff', '.heic', '.gif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/mpeg',
  'audio/wav',
  'audio/mp4',
  'audio/webm',
  'audio/ogg',
  'application/pdf',
  '.pdf',
  '.docx',
  '.xlsx',
  '.pptx',
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.txt',
  '.md',
  '.markdown',
  '.xml',
  '.svg',
  '.yaml',
  '.yml',
  '.zip',
  '.py',
  '.js',
  '.ts',
  '.sql',
  '.html',
  '.mov',
  '.mp3',
  '.wav',
  '.m4a',
  '.ogg',
].join(',')

export function useUpload(
  onAttach: (attachment: DraftAttachment | null) => void,
  onUnauthorized?: () => void,
) {
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])

  async function upload(file: File) {
    if (controller.current) return
    onAttach(null)
    if (file.size === 0) {
      setError('请选择非空文件（单件最多 256 MiB）。')
      return
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      setError('文件过大，单件最多 256 MiB。')
      return
    }
    const mediaType = inferAttachmentType(file.name, file.type)
    if (!mediaType) {
      setError(
        '不支持该文件格式，支持图片、音视频、PDF、Office（DOCX/XLSX/PPTX）、CSV/JSON、文本/Markdown、ZIP 与常用代码文件（单件最多 256 MiB）。',
      )
      return
    }
    const input = AttachmentInput.safeParse({ name: file.name, bytes: file.size, type: mediaType })
    if (!input.success) {
      setError('请选择有效文件，文件名最多 255 个字符，单件最多 256 MiB。')
      return
    }

    setBusy(true)
    setError('')
    const abort = new AbortController()
    controller.current = abort
    try {
      const response = await fetch(attachmentsApi, {
        method: 'POST',
        headers: {
          'Content-Type': mediaType,
          'X-Aide-Filename': encodeURIComponent(file.name),
        },
        body: file,
        signal: abort.signal,
      })
      if (response.status === 401) {
        onUnauthorized?.()
        return
      }
      if (response.status === 413) {
        setError('本机附件最多 200 件、合计 512 MiB。请先清理不需要的附件。')
      } else if (!response.ok) {
        setError('上传失败，请重试。')
      } else {
        const saved = Attachment.parse(await response.json())
        if (!abort.signal.aborted) {
          if (isRasterImage(saved.type)) {
            onAttach({ kind: 'image', id: saved.id, name: saved.name, mode: 'vision' })
          } else {
            onAttach({
              kind: 'file',
              id: saved.id,
              name: saved.name,
              mime: saved.type,
              size: saved.bytes,
              sha256: saved.digest,
            })
          }
        }
      }
    } catch {
      setError(abort.signal.aborted ? '已停止上传。' : '连接中断，请重试。')
    } finally {
      controller.current = null
      setBusy(false)
      await client.invalidateQueries({ queryKey: ['attachments'] })
    }
  }

  return { busy, error, setError, upload, cancel: () => controller.current?.abort() }
}
