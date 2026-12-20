import React, { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { type ChatImage, ImageText } from '@aide/contracts'

export type DraftImage = Pick<typeof ChatImage._output, 'id' | 'mode'> & { name: string }

export function AttachedImage({ image, onChange, disabled, model }: {
  image: DraftImage
  onChange: (image: DraftImage | null) => void
  disabled: boolean
  model?: string
}) {
  const [preview, setPreview] = useState(false)
  const [failed, setFailed] = useState(false)
  const url = `/api/private/attachments/${image.id}`
  const text = useQuery({
    queryKey: ['attachment-text', image.id], gcTime: 0, retry: false,
    enabled: preview && image.mode === 'text', refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const response = await fetch(`${url}/text`, {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: '{}',
      })
      const value = await response.json()
      if (!response.ok) throw Error(value.message || '无法读取这张图片。')
      return ImageText.parse(value)
    },
  })
  return (
    <section className="attached-image" aria-label="本条消息的图片">
      {!failed && <img src={`${url}/thumbnail`} alt="所选图片预览" onError={() => setFailed(true)} />}
      <div className="attached-body">
        <div className="attached-title">
          <strong title={image.name}>{image.name}</strong>
          <button type="button" className="ghost btn-sm" disabled={disabled} aria-label="从消息移除图片" onClick={() => onChange(null)}>×</button>
        </div>
        <div className="attached-modes">
          <select aria-label="图片发送方式" value={image.mode} disabled={disabled} onChange={(e) => {
            setPreview(false)
            onChange({ ...image, mode: e.target.value === 'vision' ? 'vision' : 'text' })
          }}>
            <option value="text">只发图中文字</option>
            <option value="vision">发送图片</option>
          </select>
          {image.mode === 'text' && <button type="button" className="ghost btn-sm" aria-expanded={preview}
            disabled={disabled} onClick={() => setPreview(!preview)}>{preview ? '收起文字' : '预览文字'}</button>}
        </div>
        <small>{image.mode === 'text' ? '本机识字，发送时只传文字给 ' : '发送缩放副本，需要视觉模型 · '}{model || '当前模型'}</small>
      </div>
      {preview && image.mode === 'text' && <div className="attached-text">
        {text.isPending ? '正在本机识字…' : text.isError ? <span role="alert">{text.error.message}</span>
          : <>{text.data.text}{text.data.truncated && '\n（识别内容过长，仅发送以上部分）'}</>}
      </div>}
    </section>
  )
}
