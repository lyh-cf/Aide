import { beginArtifactAttempt, type ArtifactAttempt } from './artifact-attempt.js'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { MediaRef } from '@aide/contracts'
import { assertSafeModelText, isSecretFailure, trackSecrets } from '../../inference-guard.js'
import { buildDownloadFilenames } from '../artifacts/index.js'
import { resolveSandboxEgressPolicy } from '../permissions/index.js'
import type { SandboxCompletedResult, SandboxService } from '../sandbox/index.js'
import type { ConverseTool } from '../../adapters/pi/index.js'
import type { TurnTaint } from './taint-lock.js'
import {
  checkSandboxFiles, checkSandboxText, releaseSandboxOutputs, saveSandboxCompletion, submitSandboxCompletion, type SandboxCompletion,
} from './sandbox-settlement.js'
import { recentContext } from './recent-context.js'
import { turnUsage } from './turn-output.js'

import { type ChatRuntime } from './runtime.js'
import type { Responder } from './response.js'
import { SandboxReceipt, type ArtifactToolContext } from './tool-context.js'
import { fenceExternal, stripInvisibleUnicode } from '../../untrusted-content.js'

function backgroundFailure(cause: unknown) {
  return isSecretFailure(cause) ? cause.message : '沙盒后台任务执行失败。'
}

export function openSandboxTool(runtime: ChatRuntime, responder: Responder) {
  const { db, model, options, enqueueTopicTask } = runtime
  const { respond } = responder
  const SandboxExecArgs = z.object({
    language: z.enum(['python', 'sh']),
    code: z.string().min(1).max(65536),
    timeoutSeconds: z.number().int().min(1).max(300).nullish(),
    background: z.boolean().nullish(),
    egress: z.enum(['none', 'allowlist', 'public']).nullish(),
    allowed_hosts: z.array(z.string().trim().min(1).max(255)).max(16).nullish(),
  })

  function sandboxTool(
    sandbox: SandboxService,
    topic: number,
    inputFiles?: readonly MediaRef[],
    artifactContext?: ArtifactToolContext,
    turnTaint?: TurnTaint,
  ): ConverseTool {
    async function formatSandboxCompletion(
      language: 'python' | 'sh',
      completed: SandboxCompletedResult,
      tracker: ReturnType<typeof trackSecrets>,
      turnId: string | null,
      attempt?: ArtifactAttempt,
      signal?: AbortSignal,
    ) {
      const outputs = completed.outputs.map(file => ({ attachmentId: file.id, title: file.name }))
      const ids = new Set(outputs.map(file => file.attachmentId))
      const store = options.artifacts ?? options.attachments
      // Keep deduplicated originals alive until registration or the draft takes ownership.
      for (const id of ids) store?.retainPendingBlob(id)
      try {
        // Also validate injected sandbox services and credentials rotated since ingestion.
        let secrets: readonly string[]
        do {
          secrets = tracker.refresh()
          for (const text of [completed.stdout, completed.stderr]) assertSafeModelText(text, secrets)
          for (const file of completed.outputs)
            for (const text of [file.id, file.mime, file.url]) assertSafeModelText(text, secrets)
          const failure = await checkSandboxFiles(runtime, outputs, secrets, signal)
          if (failure) throw Error(failure)
        } while (tracker.refresh() !== secrets)
        signal?.throwIfAborted()
        // A repeated title can select an existing artifact and a new versioned download name.
        return db.transaction(() => {
          const receipt = registerOutputs(language, completed, turnId, secrets, attempt)
          assertSafeModelText(receipt.text, secrets)
          return receipt
        }).immediate()
      } catch (cause) {
        releaseSandboxOutputs(runtime, ids)
        throw cause
      } finally {
        const deferred = new Set([...ids].filter(id => store?.releasePendingBlob(id)))
        if (deferred.size) releaseSandboxOutputs(runtime, deferred)
      }
    }

    function outputSections(language: 'python' | 'sh', completed: SandboxCompletedResult) {
      const sections: string[] = [
        `沙盒执行结果（language=${language}，退出码=${completed.exitCode ?? '未知'}${completed.timedOut ? '，执行超时已终止' : ''}）：`,
      ]
      if (completed.stdout.trim()) sections.push(`stdout:\n${completed.stdout.trimEnd()}`)
      if (completed.stderr.trim()) sections.push(`stderr:\n${completed.stderr.trimEnd()}`)
      if (!completed.stdout.trim() && !completed.stderr.trim() && !completed.outputs.length) {
        sections.push('（无标准输出与标准错误输出）')
      }
      return sections
    }

    function registerOutputs(
      language: 'python' | 'sh', completed: SandboxCompletedResult, turnId: string | null,
      secrets: readonly string[], attempt?: ArtifactAttempt,
    ) {
      const artifactIds: string[] = []
      const sections = outputSections(language, completed)
      if (completed.outputs.length > 0) {
        const outputLines = completed.outputs.map((f) => {
          const input = {
            attachmentId: f.id,
            title: f.name,
            turnId,
            delegationId: artifactContext?.delegationId ?? null,
          }
          const registered = attempt
            ? attempt.registerAttachment(input, f.createdByAttempt)
            : options.artifacts?.registerAttachment(input)
          if (!registered) throw Error('沙盒产物登记失败，本次未能交付。')
          const { artifact, version } = registered
          if (artifactContext?.turnId === turnId)
            artifactContext.sources?.artifact({ id: artifact.id, currentVersion: version.version, attachmentId: f.id })
          const names = buildDownloadFilenames(artifact.title, f.mime, version.version, artifact.id)
          assertSafeModelText(names.filename, secrets)
          assertSafeModelText(names.asciiFilename, secrets)
          artifactIds.push(artifact.id)
          const artifactInfo = ` | artifact_id=${artifact.id} (v${version.version})`
          return `- ${f.name} (${f.size} bytes, ${f.mime}) | attachment_id=${f.id}${artifactInfo} | 下载链接: ${f.url}`
        })
        sections.push('已从 /outputs 生成并自动注册为产物的文件：\n' + outputLines.join('\n'))
      }
      return new SandboxReceipt(sections.join('\n\n'), artifactIds)
    }

    async function completeBackground(
      completion: Promise<SandboxCompletedResult>, language: 'python' | 'sh', jobId: string, originMemoryDisabled: number,
      secrets: ReturnType<typeof trackSecrets>,
    ) {
      const turnId = randomUUID()
      const question = `沙盒后台任务完成（${language}）`
      const drafts = options.artifacts && beginArtifactAttempt(options.artifacts)
      let submitted = false
      let completed: SandboxCompletedResult | undefined
      let failure: string | null = null
      let log = ''
      let artifactIds: string[] = []
      const origin = {
        turnId, topic, jobId, question, memoryDisabled: originMemoryDisabled,
        originTurnId: artifactContext?.turnId, delegationId: artifactContext?.delegationId,
      }
      const topicExists = () => db.open && db.prepare('SELECT 1 FROM chat_topics WHERE id=?').get(topic)
      let fallback: SandboxCompletion | undefined
      try {
        // Protect originals before waiting for the topic. A shutdown may skip this slot entirely.
        try {
          completed = await completion
          if (!topicExists()) return
          for (const file of completed.outputs) drafts?.reserveAttachment(file.id, file.createdByAttempt)
          const known = secrets.refresh()
          const answer = stripInvisibleUnicode(outputSections(language, completed).join('\n\n'))
          checkSandboxText(answer, known)
          for (const file of completed.outputs)
            for (const text of [file.id, file.name, file.mime, file.url]) assertSafeModelText(text, known)
          fallback = {
            ...origin, answer, failure: null, totals: turnUsage().totals,
            outputs: completed.outputs.map(file => ({
              attachmentId: file.id, title: file.name, artifactId: randomUUID(), created: file.createdByAttempt,
            })),
          }
        } catch (cause) {
          failure = backgroundFailure(cause)
          fallback = { ...origin, answer: '', failure, totals: turnUsage().totals, outputs: [] }
        }
        if (!topicExists()) return
        try {
          saveSandboxCompletion(runtime, fallback)
          fallback = undefined
        } catch {
          // Keep the in-memory reservations. The normal submission retries a failed write.
        }
        const submission = await enqueueTopicTask(topic, null, async signal => {
          if (!topicExists()) return
          const usage = turnUsage()
          let answer = ''
          if (!failure && completed) {
            try {
              const receipt = await formatSandboxCompletion(language, completed, secrets, turnId, drafts, signal)
              if (signal.aborted) return
              log = receipt.text
              artifactIds = receipt.artifactIds
              const initial = secrets.refresh()
              assertSafeModelText(log, initial)
              if (model.info().model) {
                const prompt = `之前转为后台继续运行的沙盒脚本（job_id=${jobId}）已执行完毕，请向用户简洁汇报执行结果与生成的产物（不要重复粘贴超长日志）：\n\n${fenceExternal('sandbox_exec', log)}`
                const history = recentContext(db, topic, undefined, initial).map(({ role, content }) => ({ role, content }))
                const summary = await respond(
                  turnId, prompt, history, null, [],
                  { maxTurns: 1, softMs: 25_000, hardMs: 30_000 }, AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
                  usage.record,
                  undefined, undefined, true, false, undefined, topic, { secrets },
                ).catch(cause => {
                  if (isSecretFailure(cause)) throw cause
                  return null
                })
                answer = summary?.text.trim() ?? ''
              }
              const final = secrets.refresh()
              assertSafeModelText(log, final)
              assertSafeModelText(answer, final)
              answer ||= stripInvisibleUnicode(log)
            } catch (cause) {
              failure = backgroundFailure(cause)
            }
          }
          if (signal.aborted || !topicExists()) return
          const result: SandboxCompletion = {
            ...origin, answer, failure, totals: usage.totals,
            outputs: !completed ? [] : completed.outputs.map((file, i) => ({
              attachmentId: file.id, title: file.name, artifactId: artifactIds[i], created: file.createdByAttempt,
            })),
          }
          // Keep verification and the first settlement ahead of later questions.
          const retry = await submitSandboxCompletion(runtime, result, drafts, secrets, signal)
          if (!signal.aborted) return { retry }
        })
        await submission?.retry?.()
        submitted = !!submission
        if (!submitted && fallback && topicExists()) saveSandboxCompletion(runtime, fallback)
      } finally {
        drafts?.discard()
        if (!submitted && db.open && completed)
          releaseSandboxOutputs(runtime, new Set(completed.outputs.map(file => file.id)))
      }
    }

    return {
      name: 'sandbox_exec',
      label: '沙盒执行',
      description:
        '在隔离受控的容器沙盒中执行 Python 或 POSIX Shell 代码。本话题附上的所有文件均只读挂载在 /inputs/<safe_name>；需要交付给用户预览或下载的生成文件（图表、CSV、报告等）请写入 /outputs/<filename>，执行结束后会自动注册为版本化产物并返回下载链接。同步等待超过 30 秒（或设置 background=true）会自动转为后台任务，完成后将结果与产物投递回当前话题。',
      parameters: {
        type: 'object',
        properties: {
          language: { type: 'string', enum: ['python', 'sh'], description: '脚本语言：python 或 sh' },
          code: { type: 'string', description: '要执行的完整代码' },
          timeoutSeconds: {
            type: 'integer',
            minimum: 1,
            maximum: 300,
            description: '最大执行秒数，默认 120，最大 300；前台同步等待超过 30 秒将自动转后台继续执行',
          },
          background: {
            type: 'boolean',
            description: '是否立即转为后台执行并在完成后将结果与产物投递回当前话题',
          },
          egress: {
            type: 'string',
            enum: ['none', 'allowlist', 'public'],
            description: '出网策略：默认在受污或挂载资料库时为 none（完全断网）；如需访问指定域名请填 allowlist 与 allowed_hosts，公网请求填 public（受污或挂载资料库时需人工确认）',
          },
          allowed_hosts: {
            type: 'array',
            items: { type: 'string' },
            description: '当 egress="allowlist" 时允许访问的域名列表',
          },
        },
        required: ['language', 'code'],
      },
      async execute(args, signal) {
        const parsed = SandboxExecArgs.safeParse(args)
        if (!parsed.success) throw Error('sandbox_exec 参数无效')
        const secrets = artifactContext?.secrets ?? runtime.answering.get(artifactContext?.turnId ?? '')?.secrets
          ?? trackSecrets(runtime.forbiddenSecrets)
        secrets.refresh()
        const effectiveTimeout = Math.max(1, Math.min(300, Math.floor(parsed.data.timeoutSeconds ?? 120)))
        const hasLibraryFiles = Boolean(options.attachments?.listLibrary().some((file) => file.inLibrary))
        const hasTopicFiles = Boolean(
          inputFiles?.length ||
          db.prepare("SELECT 1 FROM turns WHERE topic=? AND (files!='[]' OR image IS NOT NULL) LIMIT 1").get(topic),
        )
        const egressPolicy = resolveSandboxEgressPolicy({
          requestedEgress: parsed.data.egress,
          requestedHosts: parsed.data.allowed_hosts,
          tainted: Boolean(turnTaint?.isPrivilegedLocked()),
          hasInputs: hasLibraryFiles || hasTopicFiles,
          trustedDomains: runtime.permissions.trustedDomains,
        })
        const res = await sandbox.exec(
          {
            language: parsed.data.language,
            code: parsed.data.code,
            timeoutSeconds: effectiveTimeout,
            includeLibrary: true,
            inputFiles,
            egressPolicy,
            // Any staged input can contribute to the foreground tool result.
            onInput: id => { artifactContext?.sources?.media.add(id) },
            ...(artifactContext?.runId
              ? { delegationRun: artifactContext.runId, foregroundWaitMs: effectiveTimeout * 1000 }
              : { topic, turnId: artifactContext?.turnId ?? null, background: Boolean(parsed.data.background) }),
          },
          signal,
          secrets,
        )
        if (res.degraded) return res.message ?? '容器沙盒当前不可用。'
        if (res.backgrounded && res.completion && artifactContext?.runId) {
          const completed = await res.completion
          return formatSandboxCompletion(parsed.data.language, completed, secrets, artifactContext.turnId ?? null, artifactContext.attempt, signal)
        }
        if (res.backgrounded && res.completion) {
          const jobId = res.jobId ?? randomUUID()
          const originMemoryDisabled = artifactContext?.turnId
            ? Number(Boolean(db.prepare('SELECT memoryDisabled FROM turns WHERE id=?').pluck().get(artifactContext.turnId)))
            : 0
          void completeBackground(res.completion, parsed.data.language, jobId, originMemoryDisabled, secrets)
            .catch(() => console.error('沙盒后台任务未能完成交付'))
          return `沙盒任务已转为后台继续执行（job_id=${jobId}，上限 ${effectiveTimeout} 秒）。当前轮次可先告知用户脚本正在后台运行；执行结束后结果与 /outputs 产物会自动投递回当前话题。`
        }
        return formatSandboxCompletion(parsed.data.language, res, secrets, artifactContext?.turnId ?? null, artifactContext?.attempt, signal)
      },
    }
  }

  return sandboxTool
}
