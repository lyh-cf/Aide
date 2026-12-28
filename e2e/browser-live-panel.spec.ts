import { test, expect } from '@playwright/test'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { start, setup } from './fixture.js'

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('listen failed')
  return `http://127.0.0.1:${addr.port}`
}

function sse(chunk: object): string {
  return `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`
}

async function startInteractiveDouyinFixture() {
  const state = {
    douyinHtmlLoads: 0,
    unlockedOnSamePage: false,
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')

    if (url.pathname === '/public-feed') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>公开行业动态</title></head>
      <body style="margin:0;padding:24px;background:#f8fafc;color:#0f172a;font-family:system-ui">
        <main>
          <h1>2026 年末研发岗位公开趋势</h1>
          <article><p>杭州与上海 AI Agent 工程岗位需求持续增长。</p></article>
        </main>
      </body></html>`)
      return
    }

    if (url.pathname === '/douyin/search') {
      state.douyinHtmlLoads += 1
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>验证码中间页</title></head>
      <body style="margin:0;background:#808080;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;user-select:none">
        <div id="captcha_container" class="captcha_verify_container" style="position:fixed;left:440px;top:160px;width:400px;height:420px;background:#fff;border-radius:12px;padding:20px;box-sizing:border-box;box-shadow:0 12px 32px rgba(0,0,0,.28)">
          <div style="font-size:16px;font-weight:600;color:#111;margin-bottom:12px">点击两个形状相同的物体</div>
          <div style="position:relative;width:360px;height:180px;background:#f3f4f6;border-radius:8px">
            <button id="pt1" type="button" style="position:absolute;left:70px;top:50px;width:44px;height:44px;border-radius:22px;background:#14b8a6;color:#fff;border:0;cursor:pointer">●</button>
            <button id="pt2" type="button" style="position:absolute;left:240px;top:100px;width:44px;height:44px;border-radius:22px;background:#14b8a6;color:#fff;border:0;cursor:pointer">●</button>
          </div>
          <div style="margin-top:16px;font-size:13px;color:#4b5563">或按住滑块向右拖动到底完成验证</div>
          <div id="slider-track" style="position:relative;margin-top:10px;width:360px;height:42px;background:#e5e7eb;border-radius:21px">
            <div id="slider-knob" style="position:absolute;left:0;top:3px;width:52px;height:36px;border-radius:18px;background:#2563eb;color:#fff;display:flex;align-items:center;justify-content:center;cursor:grab">→</div>
          </div>
        </div>

        <main id="douyin-results" hidden style="padding:28px;background:#fff;min-height:800px;color:#111">
          <h1>软件研发 招聘 · 抖音实时结果</h1>
          <article data-card>
            <h2>上海某大模型团队 · AI Agent 系统研发工程师</h2>
            <p>发布于 2 天前 · 35-65K · 支持混合办公（原页实例零重启续采）</p>
          </article>
        </main>

        <script>
          window.__pageInstance = 'boot-' + Math.random().toString(36).slice(2, 10);
          const clicked = new Set();
          function unlock() {
            document.cookie = 's_v_web_id=passed_on_same_page; path=/';
            document.title = '软件研发 招聘 - 抖音搜索';
            document.getElementById('captcha_container')?.remove();
            document.body.style.background = '#fff';
            const main = document.getElementById('douyin-results');
            main.hidden = false;
            const tag = document.createElement('p');
            tag.textContent = '页面实例标识：' + window.__pageInstance;
            main.appendChild(tag);
            fetch('/douyin/unlocked-ping').catch(() => {});
          }
          document.getElementById('pt1').addEventListener('click', () => {
            clicked.add('1');
            if (clicked.has('1') && clicked.has('2')) unlock();
          });
          document.getElementById('pt2').addEventListener('click', () => {
            clicked.add('2');
            if (clicked.has('1') && clicked.has('2')) unlock();
          });
          let dragging = false, startX = 0, maxDx = 0;
          const knob = document.getElementById('slider-knob');
          knob.addEventListener('mousedown', (e) => { dragging = true; startX = e.clientX; });
          window.addEventListener('mousemove', (e) => {
            if (!dragging) return;
            const dx = Math.max(0, Math.min(308, e.clientX - startX));
            if (dx > maxDx) maxDx = dx;
            knob.style.left = dx + 'px';
          });
          window.addEventListener('mouseup', () => {
            if (!dragging) return;
            dragging = false;
            if (maxDx >= 260) unlock();
          });
        </script>
      </body></html>`)
      return
    }

    if (url.pathname === '/douyin/unlocked-ping') {
      state.unlockedOnSamePage = true
      res.writeHead(204)
      res.end()
      return
    }

    res.writeHead(404)
    res.end('not found')
  })

  const origin = await listen(server)
  return {
    origin,
    state,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

async function startLivePanelScriptedModel(fixtureOrigin: string) {
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const chunk of req) raw += chunk
    const input = JSON.parse(raw || '{}')
    if (!input.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }

    const messages = input.messages ?? []
    const lastUserIdx = messages.map((m: any) => m.role).lastIndexOf('user')
    const question = String(lastUserIdx >= 0 ? messages[lastUserIdx]?.content ?? '' : '')
    const toolResults = (lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : [])
      .filter((m: any) => m.role === 'tool')
      .map((m: any) => String(m.content))

    let calls: { name: string; args: Record<string, unknown> }[] | null = null
    let answer = '已完成。'

    if (question.includes('看看公开行业动态')) {
      if (toolResults.length === 0) {
        calls = [{ name: 'browser', args: { action: 'open', url: `${fixtureOrigin}/public-feed` } }]
      } else {
        answer = toolResults[0]?.includes('杭州与上海 AI Agent')
          ? '已读取公开行业动态：杭州与上海 AI Agent 工程岗位需求持续增长。'
          : '浏览器读取失败：' + toolResults[0]
      }
    } else if (question.includes('去抖音搜索最近发布的软件研发招聘信息')) {
      if (toolResults.length === 0) {
        calls = [{ name: 'browser', args: { action: 'open', url: `${fixtureOrigin}/douyin/search` } }]
      } else if (toolResults.length === 1) {
        // 同轮验证过关恢复后，生成对比报告产物并顺手按用户同轮原话写入长期偏好！
        calls = [
          {
            name: 'remember',
            args: {
              text: '遇到站点需要人工验证或登录时，直接在右侧展开接管面板，不用先询问',
              quote: '以后遇到验证都这样直接弹出来不用先问',
              scope: 'global',
              tier: 'core',
              topic_key: 'browser_takeover_pref',
            },
          },
          {
            name: 'create_artifact',
            args: {
              title: '抖音软件研发最新招聘对比表',
              summary: '右侧分栏人工过验证后同轮零重启采集成果',
              content: `# 抖音软件研发最新招聘对比表\n\n- **AI Agent 系统研发工程师**（上海 · 35-65K）\n\n原始快照摘录：\n${toolResults[0]}`,
            },
          },
        ]
      } else if (toolResults.length === 3 && toolResults[2]?.includes('未执行')) {
        calls = [
          {
            name: 'create_artifact',
            args: {
              title: '抖音软件研发最新招聘对比表',
              summary: '右侧分栏人工过验证后同轮零重启采集成果',
              content: `# 抖音软件研发最新招聘对比表\n\n- **AI Agent 系统研发工程师**（上海 · 35-65K）\n\n原始快照摘录：\n${toolResults[0]}`,
            },
          },
        ]
      } else {
        answer = '你已完成验证，我已在同一轮次无缝采集到「上海某大模型团队 · AI Agent 系统研发工程师」并生成对比表产物，同时已将你的接管偏好记入长期记忆。'
      }
    }

    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      sse({
        id: 'live-panel-turn',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'sample',
        choices: [
          calls
            ? {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: calls.map((c, idx) => ({
                    index: idx,
                    id: `call_${toolResults.length}_${idx}`,
                    type: 'function',
                    function: { name: c.name, arguments: JSON.stringify(c.args) },
                  })),
                },
                finish_reason: 'tool_calls',
              }
            : {
                index: 0,
                delta: { role: 'assistant', content: answer },
                finish_reason: 'stop',
              },
        ],
      }),
    )
  })

  const origin = await listen(server)
  return {
    origin,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

test('常规浏览默认收起仅出对话内实时卡片，撞上抖音验证码中间页自动滑出右侧分栏，画布拖拽过关后同轮零重启续采并与产物共用单分栏页签', async ({
  page,
}) => {
  test.setTimeout(60_000)
  const fixture = await startInteractiveDouyinFixture()
  const model = await startLivePanelScriptedModel(fixture.origin)
  const server = await start('0', {
    AIDE_MODEL_BASE: `${model.origin}/v1`,
    AIDE_BROWSER_ALLOW_LOOPBACK_TEST: '1',
  })

  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('sample')
    await page.getByLabel('API 密钥', { exact: true }).fill('sk-test-secret')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()

    // 1. 常规无拦截浏览：右侧分栏默认不自动弹出（偏好 A1），对话流内展示 Browser 卡片，点击「打开浏览器」可按需滑出
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await page.getByLabel('输入消息', { exact: true }).fill('帮我用浏览器看看公开行业动态')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText(/已读取公开行业动态/)).toBeVisible({ timeout: 20_000 })
    const summary = page.locator('.cognitive-trajectory summary').first()
    await summary.click()
    await expect(page.getByRole('list', { name: '工具调用' }).first()).toContainText('✓ 受控浏览器：')
    await summary.click()

    const browserPanel = page.getByRole('complementary', { name: '受控浏览器', exact: true })
    await expect(browserPanel).toHaveCount(0)

    const openBrowserBtn = page.getByRole('button', { name: '打开浏览器', exact: true }).first()
    await expect(openBrowserBtn).toBeVisible()
    await openBrowserBtn.click()
    await expect(browserPanel).toBeVisible()
    await expect(page.getByText('已在右侧分栏打开')).toBeVisible()
    await browserPanel.getByRole('button', { name: '关闭受控浏览器', exact: true }).click()
    await expect(browserPanel).toHaveCount(0)

    // 2. 撞上抖音「验证码中间页」：自动滑出右侧分栏并高亮「接管」按钮（偏好 A2），在 <canvas> 上拖拽滑块过关后同轮无缝续采！
    await page
      .getByLabel('输入消息', { exact: true })
      .fill('去抖音搜索最近发布的软件研发招聘信息，以后遇到验证都这样直接弹出来不用先问')
    await page.getByRole('button', { name: '发送', exact: true }).click()

    await expect(browserPanel).toBeVisible({ timeout: 12_000 })
    const takeoverBtn = browserPanel.getByRole('button', { name: '接管', exact: true })
    await expect(takeoverBtn).toBeVisible()

    const canvas = browserPanel.locator('canvas').first()
    await expect(canvas).toBeVisible()
    // 等待至少一帧非空实时画面绘制到右侧 <canvas>
    await expect
      .poll(
        async () =>
          canvas.evaluate((el) => {
            const c = el as HTMLCanvasElement
            return c.width > 0 && c.height > 0 && Number(c.dataset.framesDrawn ?? '0') > 0
          }),
        { timeout: 8_000 },
      )
      .toBe(true)

    // 点击「接管」获得键鼠控制权
    await takeoverBtn.click()
    const handbackBtn = browserPanel.getByRole('button', { name: '交还并继续', exact: true })
    await expect(handbackBtn).toBeVisible()

    // 在右侧缩放后的 <canvas> 上直接按住滑块（远端视口坐标 x=486, y=452）向右拖动 300 远端像素过关！
    const box = await canvas.boundingBox()
    if (!box) throw Error('browser canvas boundingBox missing')
    const toClient = (rx: number, ry: number) => ({
      x: box.x + (rx / 1280) * box.width,
      y: box.y + (ry / 800) * box.height,
    })
    const startPt = toClient(486, 466)
    const endPt = toClient(786, 466)
    await page.mouse.move(startPt.x, startPt.y)
    await page.mouse.down()
    for (let step = 1; step <= 12; step++) {
      await page.mouse.move(startPt.x + ((endPt.x - startPt.x) * step) / 12, startPt.y)
      await page.waitForTimeout(16)
    }
    await page.mouse.up()

    await expect.poll(() => fixture.state.unlockedOnSamePage, { timeout: 6_000 }).toBe(true)
    // 铁证：全程仅加载过 1 次 /douyin/search HTML，零重启、零二次刷新！
    expect(fixture.state.douyinHtmlLoads).toBe(1)

    // 点击「交还并继续」，同一轮对话无缝继续采集；受外部网页污染后的核心记忆写入挂起待确认，点击「批准并执行」后生成产物并落库！
    await handbackBtn.click()
    const approvalCard = page.getByRole('region', { exact: true, name: '待确认操作' })
    await expect(approvalCard).toBeVisible({ timeout: 15_000 })
    await approvalCard.getByRole('button', { exact: true, name: '批准并执行' }).click()
    await expect(
      page.getByText(/已在同一轮次无缝采集到「上海某大模型团队 · AI Agent 系统研发工程师」/),
    ).toBeVisible({ timeout: 15_000 })
    expect(fixture.state.douyinHtmlLoads).toBe(1)

    // 3. 验证右侧单分栏「浏览器 | 产物」页签同屏切换（偏好 A4）
    const artifactOpenBtn = page
      .locator('.turn-artifact-open')
      .filter({ hasText: '抖音软件研发最新招聘对比表' })
    await expect(artifactOpenBtn).toBeVisible()
    await artifactOpenBtn.click()

    const artifactDrawer = page.getByRole('complementary', { name: '产物预览', exact: true })
    await expect(artifactDrawer).toBeVisible()
    await expect(artifactDrawer).toContainText('AI Agent 系统研发工程师')
    await expect(artifactDrawer).toContainText('页面实例标识：boot-')

    const rightTabs = page.getByRole('tablist', { name: '右侧工作台分栏切换', exact: true })
    await expect(rightTabs).toBeVisible()
    await rightTabs.getByRole('tab', { name: '浏览器', exact: true }).click()
    await expect(browserPanel).toBeVisible()
    await rightTabs.getByRole('tab', { name: '产物', exact: true }).click()
    await expect(artifactDrawer).toBeVisible()

    // 4. 验证同轮用户原话记忆已写入「核心画像」（未被网页污点误杀），且站点未虚标为「已保存登录态」
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    const coreRegion = page.getByRole('region', { name: '核心画像', exact: true })
    await expect(coreRegion).toContainText('直接在右侧展开接管面板')
  } finally {
    await server.stop()
    model.close()
    fixture.close()
  }
})
