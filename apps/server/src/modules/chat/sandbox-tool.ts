import { beginArtifactAttempt, type ArtifactAttempt } from './artifact-attempt.js'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { z } from 'zod'
import { ArtifactRef, MAIN_TOPIC_ID, MediaRef } from '@aide/contracts'
import type { SandboxService, SandboxOutputFile } from '../sandbox/index.js'
import { type ConverseHistoryMessage, type ConverseTool } from '../../adapters/pi/index.js'
import { estimateTurnTokens } from './compaction.js'
import { recentContext } from './recent-context.js'

import { type ChatRuntime } from './runtime.js'
import type { Responder } from './response.js'
import type { ArtifactToolContext } from './tool-context.js'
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
      completed: {
        ok: boolean
        timedOut: boolean
        exitCode: number | null
        stdout: string
        stderr: string
        outputs: SandboxOutputFile[]
      },
      registerCtx?: {
        turnId: string | null
        delegationId: string | null
        attempt?: ArtifactAttempt
      },
    ): { text: string; artifacts: ArtifactRef[] } {
      const sections: string[] = [
        `沙盒执行结果（language=${language}，退出码=${completed.exitCode ?? '未知'}${completed.timedOut ? '，执行超时已终止' : ''}）：`,
      ]
      if (completed.stdout.trim()) sections.push(`stdout:\n${completed.stdout.trimEnd()}`)
      if (completed.stderr.trim()) sections.push(`stderr:\n${completed.stderr.trimEnd()}`)
      if (!completed.stdout.trim() && !completed.stderr.trim() && !completed.outputs.length) {
        sections.push('（无标准输出与标准错误输出）')
      }
      const artifacts: ArtifactRef[] = []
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
          if (registered && 'ref' in registered) artifacts.push(ArtifactRef.parse(registered.ref))
          const artifactInfo = registered ? ` | artifact_id=${registered.artifact.id} (v${registered.version.version})` : ''
          return `- ${f.name} (${f.size} bytes, ${f.mime}) | attachment_id=${f.id}${artifactInfo} | 下载链接: ${f.url}`
        })
        sections.push('已从 /outputs 生成并自动注册为产物的文件：\n' + outputLines.join('\n'))
      }
      return { text: sections.join('\n\n'), artifacts }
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
          }).text
        }
        if (res.backgrounded && res.completion) {
          const jobId = res.jobId ?? randomUUID()
          const originMemoryDisabled = artifactContext?.turnId
            ? Number(Boolean(db.prepare('SELECT memoryDisabled FROM turns WHERE id=?').pluck().get(artifactContext.turnId)))
            : 0
          void res.completion
            .then((completed) => {
              const preRetainedIds: string[] = []
              if (options.artifacts) {
                for (const f of completed.outputs) {
                  options.artifacts.retainPendingBlob(f.id)
                  preRetainedIds.push(f.id)
                }
              }
              const releasePreRetained = () => {
                if (!options.artifacts || !preRetainedIds.length) return
                const orphans = new Set<string>()
                for (const id of preRetainedIds.splice(0)) {
                  if (options.artifacts.releasePendingBlob(id)) orphans.add(id)
                }
                if (orphans.size > 0) options.artifacts.discardUnpublished([], orphans)
              }
              return enqueueTopicTask(topic, null, async () => {
                try {
                  if (!db.open) return
                  const topicExists =
                    topic === MAIN_TOPIC_ID || Boolean(db.prepare('SELECT 1 FROM chat_topics WHERE id=?').get(topic))
                  if (!topicExists) {
                    const unreferencedOutputs = new Set(
                      completed.outputs.filter((f) => f.createdByAttempt).map((f) => f.id),
                    )
                    if (unreferencedOutputs.size > 0) {
                      if (options.artifacts) {
                        releasePreRetained()
                        options.artifacts.discardUnpublished([], unreferencedOutputs)
                      } else if (options.attachments) {
                        for (const id of unreferencedOutputs) {
                          const released = options.attachments.releaseArtifactBlob(id)
                          if (released) rmSync(released, { force: true })
                        }
                      }
                    }
                    return
                  }
                  const drafts = options.artifacts && beginArtifactAttempt(options.artifacts)
                  try {
                  const bgTurnId = randomUUID()
                  const turnQuestion = `沙盒后台任务完成（${parsed.data.language}）`
                  const formatted = formatSandboxCompletion(parsed.data.language, completed, {
                    turnId: bgTurnId,
                    attempt: drafts,
                    delegationId: artifactContext?.delegationId ?? null,
                  })
                  let summary = ''
                  let bgPromptTokens = 0
                  let bgCompletionTokens = 0
                  let bgTotalTokens = 0
                  if (model.info().model) {
                    const wakePrompt = `之前转为后台继续运行的沙盒脚本（job_id=${jobId}）已执行完毕，请向用户简洁汇报执行结果与生成的产物（不要重复粘贴超长日志）：\n\n${formatted.text}`
                    try {
                      const historyForWake: ConverseHistoryMessage[] = recentContext(db, topic).map(({ role, content }) => ({
                        role,
                        content,
                      }))
                      await respond(
                        bgTurnId,
                        wakePrompt,
                        historyForWake,
                        null,
                        [],
                        { maxTurns: 1, softMs: 25_000, hardMs: 30_000 },
                        AbortSignal.timeout(30_000),
                        (usage) => {
                          if (usage.promptTokens > 0) bgPromptTokens = usage.promptTokens
                          bgCompletionTokens += usage.completionTokens
                          bgTotalTokens += usage.totalTokens
                        },
                        undefined,
                        undefined,
                        true,
                        false,
                        undefined,
                        topic,
                        {
                          onText: (delta) => {
                            summary += delta
                          },
                        },
                      )
                    } catch {
                      summary = ''
                    }
                  }
                  if (!db.open || !db.prepare('SELECT 1 FROM chat_topics WHERE id=?').get(topic)) return
                  const finalAnswer = summary.trim() || formatted.text
                  const settledAt = chatClock()
                  const est = estimateTurnTokens({
                    question: turnQuestion,
                    answer: finalAnswer,
                  })
                  const currentOriginDisabled = artifactContext?.turnId
                    ? Number(Boolean(db.prepare('SELECT memoryDisabled FROM turns WHERE id=?').pluck().get(artifactContext.turnId)))
                    : 0
                  const bgMemoryDisabled = Math.max(originMemoryDisabled, currentOriginDisabled)
                  db.transaction(() => {
                    db.prepare(
                      `INSERT INTO turns(id,question,topic,created,answer,artifacts,prompt_tokens,
                      completion_tokens,total_tokens,estimated_tokens,state,kind,tainted,memoryDisabled)
                     VALUES(?,?,?,?,?,?,?,?,?,?,'done','task',1,?)`,
                    ).run(
                      bgTurnId,
                      turnQuestion,
                      topic,
                      settledAt,
                      finalAnswer,
                      JSON.stringify(formatted.artifacts),
                      bgPromptTokens,
                      bgCompletionTokens,
                      bgTotalTokens || bgPromptTokens + bgCompletionTokens,
                      est,
                      bgMemoryDisabled,
                    )
                    if (drafts) formatted.artifacts.push(...drafts.publish())
                    db.prepare('UPDATE chat_topics SET updated=? WHERE id=?').run(settledAt, topic)
                  }).immediate()
                  if (topic === MAIN_TOPIC_ID) {
                    emitMainDelivery({
                      turnId: bgTurnId,
                      question: turnQuestion,
                      answer: finalAnswer,
                      artifacts: formatted.artifacts,
                      backgroundJobId: jobId,
                      at: settledAt,
                    })
                  }
                  } finally {
                    drafts?.discard()
                  }
                } finally {
                  releasePreRetained()
                }
              }).catch(() => {
                releasePreRetained()
              })
            })
            .catch(() => {})
          return `沙盒任务已转为后台继续执行（job_id=${jobId}，上限 ${effectiveTimeout} 秒）。当前轮次可先告知用户脚本正在后台运行；执行结束后结果与 /outputs 产物会自动投递回当前话题。`
        }
        return formatSandboxCompletion(parsed.data.language, res, {
          turnId: artifactContext?.turnId ?? null,
          delegationId: artifactContext?.delegationId ?? null,
          attempt: artifactContext?.attempt,
        }).text
      },
    }
  }

  return sandboxTool
}
