import React, { useState } from 'react'
import type { AttachmentMime, ChatImage, MediaRef } from '@aide/contracts'

export type DraftImage = Pick<typeof ChatImage._output, 'id' | 'mode'> & { name: string }

export type DraftAttachment =
  | ({ kind: 'image' } & DraftImage)
  | ({ kind: 'file' } & MediaRef)

const MIME_LABELS: Partial<Record<AttachmentMime, string>> = {
  'image/svg+xml': 'SVG',
  'application/octet-stream': '文件',
  'video/mp4': 'MP4',
  'video/webm': 'WebM',
  'video/quicktime': 'MOV',
  'audio/mpeg': 'MP3',
  'audio/wav': 'WAV',
  'audio/mp4': 'M4A',
  'audio/webm': 'WebM Audio',
  'audio/ogg': 'OGG',
  'application/pdf': 'PDF',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'XLSX',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'PPTX',
  'text/csv': 'CSV',
  'text/tab-separated-values': 'TSV',
  'application/json': 'JSON',
  'application/x-ndjson': 'JSONL',
  'text/plain': 'TXT',
  'text/markdown': 'Markdown',
  'application/xml': 'XML',
  'text/xml': 'XML',
  'application/yaml': 'YAML',
  'text/yaml': 'YAML',
  'application/zip': 'ZIP',
  'text/x-python': 'Python',
  'text/javascript': 'JS',
  'application/javascript': 'JS',
  'text/typescript': 'TS',
  'application/sql': 'SQL',
  'text/x-sql': 'SQL',
  'text/html': 'HTML',
}

export function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} 字节`
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1048576).toFixed(2)} MiB`
}

export function formatMimeLabel(mime: AttachmentMime): string {
  return MIME_LABELS[mime] ?? mime.split('/')[1]?.toUpperCase() ?? 'FILE'
}

export function isMediaAttachmentMime(mime: string): boolean {
  return mime.startsWith('video/') || mime.startsWith('audio/')
}

export function AttachedImage({
  attachment,
  onChange,
  disabled,
}: {
  attachment: DraftAttachment
  onChange: (next: DraftAttachment | null) => void
  disabled: boolean
}) {
  const [failed, setFailed] = useState(false)
  if (attachment.kind === 'image') {
    const url = `/api/private/attachments/${attachment.id}`
    return (
      <section className="attached-image" aria-label="本条消息的图片">
        {!failed && <img src={`${url}/thumbnail`} alt="所选图片预览" onError={() => setFailed(true)} />}
        <div className="attached-body">
          <div className="attached-title">
            <strong title={attachment.name}>{attachment.name}</strong>
            <button
              type="button"
              className="ghost btn-sm"
              disabled={disabled}
              aria-label="从消息移除图片"
              onClick={() => onChange(null)}
            >
              ×
            </button>
          </div>
        </div>
      </section>
    )
  }

  const isMedia = isMediaAttachmentMime(attachment.mime)
  return (
    <section
      className="attached-image"
      aria-label={isMedia ? '本条消息的附件' : '本条消息的文档'}
    >
      <div className="attached-body">
        <div className="attached-title">
          <strong title={attachment.name}>{attachment.name}</strong>
          <button
            type="button"
            className="ghost btn-sm"
            disabled={disabled}
            aria-label={isMedia ? '从消息移除附件' : '从消息移除文档'}
            onClick={() => onChange(null)}
          >
            ×
          </button>
        </div>
        <small>
          {formatMimeLabel(attachment.mime)} · {formatFileSize(attachment.size)} ·{' '}
          <a href={`/api/private/attachments/${attachment.id}`} download={attachment.name}>
            下载原件
          </a>
        </small>
      </div>
    </section>
  )
}
