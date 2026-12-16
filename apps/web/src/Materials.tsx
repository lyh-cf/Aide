import React, { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Materials as MaterialsSchema, Delegations } from '@aide/contracts'

export function Materials() {
  const client = useQueryClient()
  const materials = useQuery({
    queryKey: ['materials'],
    gcTime: 0,
    queryFn: async () => MaterialsSchema.parse(await (await fetch('/api/private/materials')).json()),
  })
  const references = useQuery({
    queryKey: ['material-references'],
    gcTime: 0,
    queryFn: async () => (await (await fetch('/api/private/materials/references')).json()) as {id:string;delegation:string;material:string;mode:string;fixedVersion:string|null}[],
  })
  const delegations = useQuery({
    queryKey: ['delegations'],
    gcTime: 0,
    queryFn: async () => Delegations.parse(await (await fetch('/api/private/delegations')).json()),
  })
  const [note, setNote] = useState('')
  async function post(path: string, body: object) {
    const response = await fetch('/api/private/materials' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).catch(() => null)
    setNote(response?.ok ? '已保存' : '操作失败，请检查输入或版本状态')
    await client.invalidateQueries({ queryKey: ['materials'] })
    await client.invalidateQueries({ queryKey: ['material-references'] })
  }
  return (
    <section>
      <h2>个人资料版本</h2>
      <p>上传或粘贴简历/背景，每次更新生成不可变新版本。允许模型处理仅表示当前版本可被已授权模型读取，不会发送到公开来源。</p>
      <form onSubmit={(e) => {
        e.preventDefault()
        const data = new FormData(e.currentTarget)
        void post('', {
          name: data.get('name'), text: data.get('text'), source: data.get('source'),
          purpose: data.get('purpose'), allowModel: data.get('allowModel') === 'on',
        })
      }}>
        <label>资料名称<input name="name" required /></label>
        <label>来源<input name="source" required placeholder="粘贴或上传文件名" /></label>
        <label>用途<input name="purpose" required placeholder="如：求职匹配" /></label>
        <label>内容<textarea name="text" required /></label>
        <label><span><input name="allowModel" type="checkbox" /> 允许已授权模型处理</span></label>
        <button>保存个人资料</button>
      </form>
      {note && <div role="status">{note}</div>}
      {materials.data?.map((item) => (
        <section key={item.id} className="agreement" aria-label={'资料 ' + item.name}>
          <h3>{item.name}</h3>
          <p>当前版本 v{item.current?.version} · {item.current?.allowModel ? '允许模型处理' : '仅本地'} · {item.current?.revoked ? '已撤权' : '可用'}</p>
          <ul>
            {item.versions.map((v) => (
              <li key={v.id}>
                v{v.version} · {new Date(v.created).toLocaleString()} · {v.source} · {v.purpose} · {v.allowModel ? '允许模型处理' : '仅本地'} · {v.revoked ? '已撤权' : '可用'} · {v.digest.slice(0,12)}
                {!v.revoked && <button type="button" className="quiet" onClick={() => void post('/versions/' + v.id + '/revoke', {})}>撤权此版本</button>}
              </li>
            ))}
          </ul>
          <details>
            <summary>更新为新版本</summary>
            <form onSubmit={(e) => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              void post('/' + item.id + '/versions', {
                name: item.name, text: data.get('text'), source: data.get('source'),
                purpose: data.get('purpose'), allowModel: data.get('allowModel') === 'on',
              })
            }}>
              <label>新内容<textarea name="text" required /></label>
              <label>来源<input name="source" required /></label>
              <label>用途<input name="purpose" required /></label>
              <label><span><input name="allowModel" type="checkbox" /> 允许已授权模型处理</span></label>
              <button>创建新版本</button>
            </form>
          </details>
          <form onSubmit={(e) => {
            e.preventDefault()
            const data = new FormData(e.currentTarget)
            const mode = String(data.get('mode'))
            void post('/references', {
              delegation: data.get('delegation'), material: item.id, mode,
              version: mode === 'fixed' ? data.get('version') : undefined,
            })
          }}>
            <label>引用到委托<select name="delegation" required>{delegations.data?.filter((d) => d.state !== 'Cancelled').map((d) => <option key={d.id} value={d.id}>{d.terms.source || d.terms.goal}</option>)}</select></label>
            <label>引用方式<select name="mode"><option value="dynamic">跟随最新版本</option><option value="fixed">锁定历史版本</option></select></label>
            <label>固定版本<select name="version">{item.versions.map((v) => <option key={v.id} value={v.id}>v{v.version}</option>)}</select></label>
            <button type="submit" className="quiet">建立资料引用</button>
          </form>
          {references.data?.filter((r) => r.material === item.id).map((r) => <small key={r.id}>{r.mode === 'dynamic' ? '动态引用' : '固定引用'} → {r.delegation.slice(0,8)}</small>)}
        </section>
      ))}
    </section>
  )
}
