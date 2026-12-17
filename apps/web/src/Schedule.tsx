import React, { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { SchedulePlan } from '@aide/contracts'

type PlanValue = typeof SchedulePlan._output

export function defaultSchedule(): PlanValue {
  return {
    purpose: 'research',
    kind: 'once',
    timezone: 'Asia/Shanghai',
    at: null,
    everyMs: null,
    timeOfDay: null,
    weekdays: null,
    expiresAt: null,
    firstBehavior: 'baseline',
  }
}

function localParts(ms: number, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(ms))
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)]),
  )
  return {
    year: parts.year!,
    month: parts.month!,
    day: parts.day!,
    hour: parts.hour!,
    minute: parts.minute!,
  }
}

const pad = (value: number) => String(value).padStart(2, '0')

export function localInput(
  ms: number | null | undefined,
  timeZone = 'Asia/Shanghai',
) {
  if (!ms) return ''
  try {
    const parts = localParts(ms, timeZone)
    return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`
  } catch {
    return ''
  }
}

export function fromLocalInput(
  value: string,
  timeZone = 'Asia/Shanghai',
) {
  if (!value) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value)
  if (!match) return null
  const [, year, month, day, hour, minute] = match.map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ]
  try {
    const guess = Date.UTC(year, month - 1, day, hour, minute)
    const local = localParts(guess, timeZone)
    const asUtc = Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
    )
    const corrected = guess + (guess - asUtc)
    const check = localParts(corrected, timeZone)
    return check.year === year &&
      check.month === month &&
      check.day === day &&
      check.hour === hour &&
      check.minute === minute
      ? corrected
      : corrected + (guess - asUtc)
  } catch {
    return null
  }
}

function formatTime(ms: number | null, timeZone: string) {
  if (!ms) return '无'
  try {
    return new Date(ms).toLocaleString(undefined, { timeZone })
  } catch {
    return new Date(ms).toLocaleString()
  }
}

const kindLabels: Record<PlanValue['kind'], string> = {
  once: '仅手动触发',
  at: '指定时间一次',
  calendar: '日历时间',
  fixed_interval: '固定间隔',
  after_completion: '完成后间隔',
}

export function ScheduleFields({
  value,
  onChange,
}: {
  value: PlanValue
  onChange: (value: PlanValue) => void
}) {
  const update = (patch: Partial<PlanValue>) => onChange({ ...value, ...patch })
  return (
    <fieldset className="schedule-fields">
      <legend>持续运行计划</legend>
      <label>
        执行方式
        <select
          value={value.kind}
          onChange={(event) =>
            update({ kind: event.target.value as PlanValue['kind'] })
          }
        >
          {Object.entries(kindLabels).map(([kind, label]) => (
            <option key={kind} value={kind}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label>
        运行用途
        <select
          value={value.purpose}
          onChange={(event) =>
            update({ purpose: event.target.value as PlanValue['purpose'] })
          }
        >
          <option value="research">研究运行（调用模型）</option>
          <option value="observe">仅检查观察来源</option>
          <option value="jobs">检查来源并匹配岗位</option>
          <option value="track">检查来源并处理报告追踪</option>
        </select>
      </label>
      <label>
        时区
        <input
          value={value.timezone}
          onChange={(event) => update({ timezone: event.target.value })}
        />
      </label>
      {value.kind === 'at' && (
        <label>
          指定时间
          <input
            type="datetime-local"
            value={localInput(value.at, value.timezone)}
            onChange={(event) =>
              update({
                at: fromLocalInput(event.target.value, value.timezone),
              })
            }
          />
        </label>
      )}
      {value.kind === 'calendar' && (
        <>
          <label>
            日历时间
            <input
              type="time"
              value={value.timeOfDay ?? ''}
              onChange={(event) => update({ timeOfDay: event.target.value })}
            />
          </label>
          <div className="weekdays">
            <span>星期限制（不选表示每天）</span>
            {['日', '一', '二', '三', '四', '五', '六'].map((label, day) => {
              const selected = value.weekdays?.includes(day) ?? false
              return (
                <label key={day}>
                  <input
                    type="checkbox"
                    checked={selected}
                    onChange={(event) => {
                      const current = value.weekdays ?? []
                      const next = event.target.checked
                        ? [...current, day]
                        : current.filter((item) => item !== day)
                      update({ weekdays: next.length ? next : null })
                    }}
                  />
                  周{label}
                </label>
              )
            })}
          </div>
        </>
      )}
      {(value.kind === 'fixed_interval' ||
        value.kind === 'after_completion') && (
        <label>
          间隔（分钟）
          <input
            type="number"
            min={1}
            value={Math.max(1, Math.round((value.everyMs ?? 3600000) / 60000))}
            onChange={(event) =>
              update({
                everyMs: Math.max(1, Number(event.target.value)) * 60000,
              })
            }
          />
        </label>
      )}
      <label>
        首次检查
        <select
          value={value.firstBehavior}
          onChange={(event) =>
            update({
              firstBehavior: event.target.value as PlanValue['firstBehavior'],
            })
          }
        >
          <option value="baseline">静默建立基准</option>
          <option value="notify">展示已有内容</option>
        </select>
      </label>
      <label>
        到期时间
        <input
          type="datetime-local"
          value={localInput(value.expiresAt, value.timezone)}
          onChange={(event) =>
            update({
              expiresAt: fromLocalInput(event.target.value, value.timezone),
            })
          }
        />
      </label>
    </fieldset>
  )
}

const scheduleStatusLabels: Record<string, string> = {
  active: '生效中',
  paused: '已暂停',
  cancelled: '已取消',
  future_stopped: '后续已停止',
  expired: '已到期',
  awaiting_access: '等待授权',
}

export function SchedulePanel({
  delegation,
  schedule,
}: {
  delegation: string
  schedule: {
    status: string
    nextRun: number | null
    lastRun: number | null
    missed: number
  } & PlanValue
}) {
  const client = useQueryClient()
  const [plan, setPlan] = useState<PlanValue>({
    purpose: schedule.purpose,
    kind: schedule.kind,
    timezone: schedule.timezone,
    at: schedule.at ?? null,
    everyMs: schedule.everyMs ?? null,
    timeOfDay: schedule.timeOfDay ?? null,
    weekdays: schedule.weekdays ?? null,
    expiresAt: schedule.expiresAt ?? null,
    firstBehavior: schedule.firstBehavior,
  })
  const [note, setNote] = useState('')
  async function save() {
    const response = await fetch('/api/private/schedules/' + delegation, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan }),
    }).catch(() => null)
    setNote(response?.ok ? '计划已保存' : '保存计划失败，请检查时间和间隔')
    if (response?.ok)
      await client.invalidateQueries({ queryKey: ['delegations'] })
  }
  return (
    <section className="schedule-panel" aria-label="持续运行计划">
      <div className="schedule-summary-row">
        <div aria-label="下一次执行" className="meta-line">
          下次执行：{formatTime(schedule.nextRun, schedule.timezone)} · 状态：
          {scheduleStatusLabels[schedule.status] ?? schedule.status}
          {schedule.missed > 0 ? ` · 已跳过漏跑 ${schedule.missed} 次` : ''}
        </div>
      </div>
      <details>
        <summary>设置持续运行计划</summary>
        <small className="card-desc">
          轮询间隔约 1 秒；时间按所选 IANA 时区计算，漏跑不补发多次，只推进到下一个未来时间。暂停、取消或只停未来后不会启动新工作；观察、岗位与追踪用途仅检查后台来源，不创建模型 Run。
        </small>
        <ScheduleFields value={plan} onChange={setPlan} />
        <div className="form-actions">
          <button type="button" className="btn-sm" onClick={() => void save()}>
            保存计划
          </button>
          {note && (
            <span role="status" className="inline-feedback ok">
              {note}
            </span>
          )}
        </div>
      </details>
    </section>
  )
}
