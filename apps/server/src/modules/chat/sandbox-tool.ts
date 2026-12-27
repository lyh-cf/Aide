import { beginArtifactAttempt, type ArtifactAttempt } from './artifact-attempt.js'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { z } from 'zod'
import { MAIN_TOPIC_ID, type MediaRef } from '@aide/contracts'
import { assertSafeModelText, isSecretFailure, trackSecrets } from '../../inference-guard.js'
import type { SandboxCompletedResult, SandboxService } from '../sandbox/index.js'
import type { ConverseTool } from '../../adapters/pi/index.js'
import { estimateTurnTokens } from './compaction.js'
import { recentContext } from './recent-context.js'
import { turnUsage } from './turn-output.js'

import { type ChatRuntime } from './runtime.js'
import type { Responder } from './response.js'
import { SandboxReceipt, type ArtifactToolContext } from './tool-context.js'
import { fenceExternal } from '../../untrusted-content.js'

function backgroundFailure(cause: unknown) {
  return isSecretFailure(cause) ? cause.message : '沙盒后台任务执行失败。'
}

export function openSandboxTool(runtime: ChatRuntime, responder: Responder) {
  const { db, model, options, enqueueTopicTask, chatClock, emitMainDelivery } = runtime
  const { respond } = responder
  const SandboxExecArgs = z.object({
    language: z.enum(['python', 'sh']),
    code: z.string().min(1).max(65536),
    timeoutSeconds: z.number().int().min(1).max(300).nullish(),
    background: z.boolean().nullish(),
  })

  function sandboxTool(
    sandbox: SandboxService,
    topic: number,
    inputFiles?: readonly MediaRef[],
    artifactContext?: ArtifactToolContext,
  ): ConverseTool {
    function formatSandboxCompletion(
      language: 'python' | 'sh',
      completed: SandboxCompletedResult,
      registerCtx?: {
        turnId: string | null
        delegationId: string | null
        attempt?: ArtifactAttempt
      },
    ) {
      const artifactIds: string[] = []
      const sections: string[] = [
        `沙盒执行结果（language=${language}，退出码=${completed.exitCode ?? '未知'}${completed.timedOut ? '，执行超时已终止' : ''}）：`,
      ]
      if (completed.stdout.trim()) sections.push(`stdout:\n${completed.stdout.trimEnd()}`)
      if (completed.stderr.trim()) sections.push(`stderr:\n${completed.stderr.trimEnd()}`)
      if (!completed.stdout.trim() && !completed.stderr.trim() && !completed.outputs.length) {
        sections.push('（无标准输出与标准错误输出）')
      }
      if (completed.outputs.length > 0) {
        const outputLines = completed.outputs.map((f) => {
          const input = {
            attachmentId: f.id,
            title: f.name,
            turnId: registerCtx?.turnId ?? null,
            delegationId: registerCtx?.delegationId ?? null,
          }
          const registered = registerCtx?.attempt
            ? registerCtx.attempt.registerAttachment(input, f.createdByAttempt)
            : options.artifacts?.registerAttachment(input)
          if (registered) artifactIds.push(registered.artifact.id)
          const artifactInfo = registered ? ` | artifact_id=${registered.artifact.id} (v${registered.version.version})` : ''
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
      let delivered = false
      let completed: SandboxCompletedResult | undefined
      let failure: string | null = null
      let log = ''
      try {
        // Register private drafts before waiting in the topic queue so their blobs stay reserved.
        try {
          completed = await completion
          log = formatSandboxCompletion(language, completed, {
            turnId, attempt: drafts, delegationId: artifactContext?.delegationId ?? null,
          }).text
          assertSafeModelText(log, secrets.refresh())
        } catch (cause) {
          failure = backgroundFailure(cause)
        }
        const topicExists = () => db.open && db.prepare('SELECT 1 FROM chat_topics WHERE id=?').get(topic)
        await enqueueTopicTask(topic, null, async () => {
          if (!topicExists()) return
          const usage = turnUsage()
          let answer = ''
          if (!failure) {
            try {
              const initial = secrets.refresh()
              assertSafeModelText(log, initial)
              if (model.info().model) {
                const prompt = `之前转为后台继续运行的沙盒脚本（job_id=${jobId}）已执行完毕，请向用户简洁汇报执行结果与生成的产物（不要重复粘贴超长日志）：\n\n${fenceExternal('sandbox_exec', log)}`
                const history = recentContext(db, topic, undefined, initial).map(({ role, content }) => ({ role, content }))
                const summary = await respond(
                  turnId, prompt, history, null, [],
                  { maxTurns: 1, softMs: 25_000, hardMs: 30_000 }, AbortSignal.timeout(30_000),
                  usage.record,
                  undefined, undefined, true, false, undefined, topic, {},
                ).catch(cause => {
                  if (isSecretFailure(cause)) throw cause
                  return null
                })
                answer = summary?.text.trim() ?? ''
              }
              const final = secrets.refresh()
              assertSafeModelText(log, final)
              assertSafeModelText(answer, final)
              answer ||= log
            } catch (cause) {
              failure = backgroundFailure(cause)
            }
          }
          if (!topicExists()) return
          if (failure) answer = failure
          const at = chatClock()
          const currentOriginDisabled = artifactContext?.turnId
            ? Number(Boolean(db.prepare('SELECT memoryDisabled FROM turns WHERE id=?').pluck().get(artifactContext.turnId)))
            : 0
          const artifacts = db.transaction(() => {
            const { lastPrompt, input, output, cacheRead, cacheWrite, total } = usage.totals
            db.prepare(
              `INSERT INTO turns(id,question,topic,created,answer,prompt_tokens,completion_tokens,total_tokens,
                input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,
                estimated_tokens,state,kind,tainted,memoryDisabled,failure)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'done','task',1,?,?)`,
            ).run(
              turnId, question, topic, at, answer, lastPrompt, output, total, input, output, cacheRead, cacheWrite,
              estimateTurnTokens({ question, answer }), Math.max(originMemoryDisabled, currentOriginDisabled),
              failure ? JSON.stringify({ kind: 'other', message: failure }) : null,
            )
            db.prepare('UPDATE chat_topics SET updated=? WHERE id=?').run(at, topic)
            return !failure && drafts ? drafts.publish() : []
          }).immediate()
          delivered = !failure
          if (topic === MAIN_TOPIC_ID) emitMainDelivery({ turnId, question, answer, artifacts, backgroundJobId: jobId, at })
        })
      } finally {
        drafts?.discard()
        if (!drafts && !delivered && db.open && options.attachments && completed) {
          for (const file of completed.outputs) {
            if (!file.createdByAttempt) continue
            const path = options.attachments.releaseArtifactBlob(file.id)
            if (path) rmSync(path, { force: true })
          }
        }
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
        },
        required: ['language', 'code'],
      },
      async execute(args, signal) {
        const parsed = SandboxExecArgs.safeParse(args)
        if (!parsed.success) throw Error('sandbox_exec 参数无效')
        const secrets = trackSecrets(runtime.forbiddenSecrets)
        secrets.refresh()
        const effectiveTimeout = Math.max(1, Math.min(300, Math.floor(parsed.data.timeoutSeconds ?? 120)))
        const res = await sandbox.exec(
          {
            language: parsed.data.language,
            code: parsed.data.code,
            timeoutSeconds: effectiveTimeout,
            includeLibrary: true,
            inputFiles,
            ...(artifactContext?.runId
              ? { delegationRun: artifactContext.runId, foregroundWaitMs: effectiveTimeout * 1000 }
              : { topic, turnId: artifactContext?.turnId ?? null, background: Boolean(parsed.data.background) }),
          },
          signal,
        )
        if (res.degraded) return res.message ?? '容器沙盒当前不可用。'
        if (res.backgrounded && res.completion && artifactContext?.runId) {
          const completed = await res.completion
          return formatSandboxCompletion(parsed.data.language, completed, {
            turnId: artifactContext.turnId ?? null,
            delegationId: artifactContext.delegationId ?? null,
            attempt: artifactContext.attempt,
          })
        }
        if (res.backgrounded && res.completion) {
          const jobId = res.jobId ?? randomUUID()
          const originMemoryDisabled = artifactContext?.turnId
            ? Number(Boolean(db.prepare('SELECT memoryDisabled FROM turns WHERE id=?').pluck().get(artifactContext.turnId)))
            : 0
          void completeBackground(res.completion, parsed.data.language, jobId, originMemoryDisabled, secrets).catch(() => {})
          return `沙盒任务已转为后台继续执行（job_id=${jobId}，上限 ${effectiveTimeout} 秒）。当前轮次可先告知用户脚本正在后台运行；执行结束后结果与 /outputs 产物会自动投递回当前话题。`
        }
        return formatSandboxCompletion(parsed.data.language, res, {
          turnId: artifactContext?.turnId ?? null,
          delegationId: artifactContext?.delegationId ?? null,
          attempt: artifactContext?.attempt,
        })
      },
    }
  }

  return sandboxTool
}
