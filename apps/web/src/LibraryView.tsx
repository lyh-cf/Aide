import { useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Attachment, AttachmentInput, inferAttachmentType, isRasterImage, LibraryNoteInput, LibraryPatchInput } from '@aide/contracts'
import { Memories } from './Memories.js'
import { BrowserProfiles } from './BrowserProfiles.js'
import { formatFileSize, formatMimeLabel } from './AttachedImage.js'
import { formatTime } from './time.js'
import './library.css'

const api = '/api/private/attachments'
type FileItem = typeof Attachment._output

async function request(path: string, init?: RequestInit) {
  const response = await fetch(api + path, init)
  if (response.status === 413) throw Error('附件空间已满。请先清理不再需要的文件。')
  if (response.status === 409) throw Error('产物仍在使用这份文件，可以先移出资料库。')
  if (!response.ok) throw Error('操作失败，请刷新后重试。')
  return response
}

function send(path: string, method: 'PATCH' | 'POST', data: unknown) {
  return request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
}

function Thumbnail({ item }: { item: FileItem }) {
  const [failed, setFailed] = useState(false)
  if (!failed && isRasterImage(item.type)) {
    return (
      <img
        className="library-thumb"
        src={api + '/' + item.id + '/thumbnail'}
        loading="lazy"
        alt=""
        onError={() => setFailed(true)}
      />
    )
  }
  const label = item.type.includes('markdown') ? 'MD' : formatMimeLabel(item.type).slice(0, 6)
  return <span className="library-thumb">{label}</span>
}

function LibraryItem({ item, refresh }: { item: FileItem; refresh: (message: string) => Promise<void> }) {
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [preview, setPreview] = useState('')
  const title = item.title || item.name
  const path = '/' + item.id
  async function change(patch: typeof LibraryPatchInput._input | null) {
    if (!patch && !window.confirm('永久删除「' + title + '」的原件？原对话中的文件将无法再打开。')) return
    setError('')
    setPending(true)
    try {
      if (patch) await send(path, 'PATCH', LibraryPatchInput.parse(patch))
      else await send(path + '/delete', 'POST', {})
      await refresh(
        !patch
          ? '已删除「' + title + '」'
          : patch.inLibrary === false
            ? '已移出资料库，原件仍保留'
            : patch.inLibrary
              ? '已加入资料库'
              : '已保存修改',
      )
      setEditing(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败，请重试。')
    } finally {
      setPending(false)
    }
  }
  async function readPreview() {
    if (preview) return setPreview('')
    setPending(true)
    setError('')
    try {
      const response = await request(path)
      setPreview(await response.text())
    } catch {
      setError('暂时无法预览，请尝试下载原件。')
    } finally {
      setPending(false)
    }
  }
  return (
    <section className="library-item" aria-label={'资料 ' + title}>
      <div className="library-file">
        <Thumbnail item={item} />
        <div>
          <strong>{title}</strong>
          <small>
            {item.title && item.name !== item.title ? item.name + ' · ' : ''}
            {formatFileSize(item.bytes)} · {formatTime(item.created)}
          </small>
          {item.note && <small>{item.note}</small>}
        </div>
      </div>
      {editing ? (
        <form
          className="library-editor"
          onSubmit={(event) => {
            event.preventDefault()
            const data = new FormData(event.currentTarget)
            void change({ title: String(data.get('title')), note: String(data.get('note')) })
          }}
        >
          <label>
            显示名称
            <input
              autoFocus
              disabled={pending}
              name="title"
              defaultValue={item.title}
              placeholder={item.name}
              maxLength={160}
            />
          </label>
          <label>
            备注
            <input disabled={pending} name="note" defaultValue={item.note} maxLength={500} />
          </label>
          <div className="controls">
            <button disabled={pending}>保存修改</button>
            <button type="button" className="quiet" disabled={pending} onClick={() => setEditing(false)}>
              取消
            </button>
          </div>
        </form>
      ) : (
        <div className="controls">
          {item.type.startsWith('text/') && item.bytes <= 2 * 1024 * 1024 && (
            <button type="button" className="quiet btn-sm" disabled={pending} onClick={readPreview}>
              {preview ? '收起' : '预览'}
            </button>
          )}
          <a className="library-download quiet btn-sm" download={item.name} href={api + path}>
            下载
          </a>
          <button type="button" className="quiet btn-sm" disabled={pending} onClick={() => setEditing(true)}>
            编辑
          </button>
          <button
            type="button"
            className="quiet btn-sm"
            disabled={pending}
            onClick={() => void change({ inLibrary: !item.inLibrary })}
          >
            {item.inLibrary ? '移出资料库' : '加入资料库'}
          </button>
          <button type="button" className="ghost btn-sm" disabled={pending} onClick={() => void change(null)}>
            删除
          </button>
        </div>
      )}
      {preview && <pre className="library-preview">{preview}</pre>}
      {error && <small role="alert">{error}</small>}
    </section>
  )
}

export function LibraryView() {
  const client = useQueryClient()
  const picker = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [writing, setWriting] = useState(false)
  const [pending, setPending] = useState(0)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('')
  const query = useQuery({
    queryKey: ['attachments'],
    queryFn: async () => Attachment.array().parse(await (await request('')).json()),
    gcTime: 0,
  })
  const [status, setStatus] = useState('')
  async function refresh(message: string) {
    await client.invalidateQueries({ queryKey: ['attachments'] })
    setStatus(message)
  }
  const items = (query.data ?? []).filter((file) =>
    [file.title, file.name, file.note].join(' ').toLowerCase().includes(filter.trim().toLowerCase()),
  )
  async function upload(files: File[]) {
    setError('')
    if (!files.length) return
    setStatus('')
    let saved = 0
    setPending((n) => n + files.length)
    await Promise.all(
      files.map(async (file) => {
        try {
          const type = inferAttachmentType(file.name, file.type) ?? 'application/octet-stream'
          const input = AttachmentInput.safeParse({ name: file.name, type, bytes: file.size })
          if (!input.success) throw Error('请检查文件名、格式和大小。单件须非空且不超过 256 MiB。')
          await request('?library=1', {
            method: 'POST',
            headers: { 'Content-Type': input.data.type, 'X-Aide-Filename': encodeURIComponent(file.name) },
            body: file,
          })
          saved++
        } catch (cause) {
          const reason = cause instanceof Error ? cause.message : '上传失败'
          setError((prior) => [prior, file.name + ' · ' + reason].filter(Boolean).join('\n'))
        } finally {
          setPending((n) => n - 1)
        }
      }),
    )
    if (saved) setFilter('')
    await refresh(saved ? '已加入资料库 ' + saved + ' 项' : '')
  }
  async function saveNote(form: HTMLFormElement) {
    setStatus('')
    const parsed = LibraryNoteInput.safeParse(Object.fromEntries(new FormData(form)))
    if (!parsed.success) return setError('请填写笔记标题和正文，正文最多 2,097,152 个字符。')
    setPending((n) => n + 1)
    setError('')
    try {
      await send('/note', 'POST', parsed.data)
      setWriting(false)
      setFilter('')
      await refresh('已保存笔记「' + parsed.data.title + '」')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法保存笔记')
    } finally {
      setPending((n) => n - 1)
    }
  }
  function group(library: boolean) {
    const files = items.filter((item) => item.inLibrary === library)
    return (
      <div>
        <h4>
          {library ? '我的资料' : '对话与其他附件'} · {files.length}
        </h4>
        {files.map((item) => (
          <LibraryItem key={item.id} item={item} refresh={refresh} />
        ))}
        {!files.length && (
          <small className="muted-hint">
            {filter
              ? '没有匹配的文件'
              : library
                ? '上传常用文件或写一条笔记，助手就能在不同话题中查阅。'
                : '对话中上传的文件会显示在这里。'}
          </small>
        )}
      </div>
    )
  }
  return (
    <section
      className="settings-card library-view"
      aria-label="个人资料库"
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) {
          event.preventDefault()
          event.dataTransfer.dropEffect = 'copy'
          setDragging(true)
        }
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false)
      }}
      onDrop={(event) => {
        event.preventDefault()
        setDragging(false)
        void upload(Array.from(event.dataTransfer.files))
      }}
    >
      <div className="library-heading">
        <h3>个人资料库</h3>
        <button type="button" className="quiet" disabled={!!pending} onClick={() => setWriting(!writing)}>
          {writing ? '收起笔记' : '新建笔记'}
        </button>
      </div>
      <input
        ref={picker}
        type="file"
        hidden
        multiple
        aria-label="选择资料文件"
        onChange={(event) => {
          void upload(Array.from(event.currentTarget.files ?? []))
          event.currentTarget.value = ''
        }}
      />
      <button
        className="library-drop"
        data-dragging={dragging}
        type="button"
        disabled={!!pending}
        onClick={() => picker.current?.click()}
      >
        <strong>{dragging ? '松开即可上传' : '选择文件或拖到这里'}</strong>
        <small>Markdown、PDF、TXT、CSV、Word、Excel、图片和音视频等 · 单件最多 256 MiB</small>
      </button>
      {writing && (
        <form
          className="library-editor"
          onSubmit={(event) => {
            event.preventDefault()
            void saveNote(event.currentTarget)
          }}
        >
          <label>
            笔记标题
            <input name="title" required maxLength={160} autoFocus />
          </label>
          <label>
            笔记正文
            <textarea name="content" placeholder="支持 Markdown" required rows={6} maxLength={2097152} />
          </label>
          <label>
            备注（可选）
            <input name="note" maxLength={500} />
          </label>
          <div className="controls">
            <button disabled={!!pending}>保存笔记</button>
            <button type="button" className="quiet" disabled={!!pending} onClick={() => setWriting(false)}>
              取消
            </button>
          </div>
        </form>
      )}
      {status && !pending && (
        <small className="inline-feedback ok" role="status">
          {status}
        </small>
      )}
      {pending > 0 && <small role="status">正在保存 {pending} 项…</small>}
      {error && <small role="alert">{error}</small>}
      {query.isError ? (
        <button type="button" onClick={() => void query.refetch()}>
          重新加载文件
        </button>
      ) : query.isPending ? (
        <small>正在读取资料…</small>
      ) : (
        <>
          <input
            type="search"
            aria-label="搜索资料"
            placeholder="搜索文件名、标题或备注"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
          {group(true)}
          {group(false)}
        </>
      )}
    </section>
  )
}

export function LibraryWorkspace() {
  const sections = [
    ['settings-library', '个人资料与文件'],
    ['settings-memories', '个人记忆'],
    ['settings-browser', '受控浏览器登录态'],
  ] as const
  return (
    <div className="library-layout">
      <div className="workspace-section-intro">
        <div>
          <h2>资料与记忆</h2>
          <span className="card-desc">主对话与独立话题共享资料库和个人记忆。无痕交流期间暂停读写个人记忆。</span>
        </div>
        <div className="filter-pills">
          {sections.map(([id, label]) => (
            <button
              key={id}
              type="button"
              className="quiet preset-chip"
              onClick={() => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div id="settings-library">
        <LibraryView />
      </div>
      <div id="settings-memories">
        <Memories />
      </div>
      <div id="settings-browser">
        <BrowserProfiles />
      </div>
    </div>
  )
}
