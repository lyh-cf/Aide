import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readlinkSync, rmSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright-core')
const { WebSocketServer } = require('ws')

function median(nums) {
  const s = [...nums].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

function stats(nums) {
  if (!nums.length) return { n: 0, min: 0, median: 0, max: 0 }
  const s = [...nums].sort((a, b) => a - b)
  return {
    n: s.length,
    min: Number(s[0].toFixed(2)),
    median: Number(median(s).toFixed(2)),
    max: Number(s[s.length - 1].toFixed(2)),
  }
}

function resolveChromeBinary() {
  const bundled = chromium.executablePath()
  if (bundled && existsSync(bundled)) return { path: bundled, kind: 'bundled' }
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return { path: candidate, kind: 'system-chrome' }
  }
  throw new Error('No Chrome/Chromium executable found')
}

function sumTreeRssMB(rootPid) {
  if (!rootPid) return 0
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' })
    const rows = out
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number))
    const keep = new Set([rootPid])
    let changed = true
    while (changed) {
      changed = false
      for (const [pid, ppid] of rows) {
        if (keep.has(ppid) && !keep.has(pid)) {
          keep.add(pid)
          changed = true
        }
      }
    }
    let kb = 0
    for (const [pid, , rss] of rows) {
      if (keep.has(pid)) kb += rss
    }
    return Number((kb / 1024).toFixed(1))
  } catch {
    return 0
  }
}

function getLockPid(dir) {
  try {
    const link = readlinkSync(join(dir, 'SingletonLock'))
    const match = /-(\d+)$/.exec(link)
    return match ? Number(match[1]) : null
  } catch {
    return null
  }
}

async function startFixtureServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname === '/bench-anim') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><body style="margin:0;background:#1a1b1e;color:#eee;font-family:system-ui">
        <canvas id="c" width="1280" height="720"></canvas>
        <div id="info" style="padding:8px 16px;font-size:14px">验证码中间页 · 点击两个形状相同的物体 · 扫码登录测试 1234567890</div>
        <script>
          const c = document.getElementById('c');
          const ctx = c.getContext('2d');
          let f = 0;
          function draw() {
            f++;
            ctx.fillStyle = '#23262d';
            ctx.fillRect(0, 0, 1280, 720);
            for (let i = 0; i < 12; i++) {
              ctx.fillStyle = 'hsl(' + ((i * 30 + f * 3) % 360) + ', 68%, 56%)';
              const x = 100 + i * 92 + Math.sin((f + i * 10) * 0.08) * 35;
              const y = 260 + Math.cos((f + i * 12) * 0.07) * 90;
              ctx.beginPath();
              ctx.arc(x, y, 28, 0, Math.PI * 2);
              ctx.fill();
            }
            ctx.fillStyle = '#fff';
            ctx.fillRect(980, 40, 220, 220);
            ctx.fillStyle = '#000';
            for (let r = 0; r < 21; r++) {
              for (let col = 0; col < 21; col++) {
                if (((r * 7 + col * 13) % 3 === 0) || r === 0 || r === 20 || col === 0 || col === 20) {
                  ctx.fillRect(995 + col * 9, 55 + r * 9, 8, 8);
                }
              }
            }
            ctx.fillStyle = '#f4f4f6';
            ctx.font = '16px sans-serif';
            ctx.fillText('帧计数: ' + f + ' | 请依次点击两个相同形状完成安全验证', 40, 50);
            requestAnimationFrame(draw);
          }
          requestAnimationFrame(draw);
        </script>
      </body></html>`)
      return
    }

    if (url.pathname === '/interactive-gate') {
      const mode = url.searchParams.get('mode') || 'captcha'
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>${mode === 'captcha' ? '验证码中间页' : '推荐搜索'}</title></head>
      <body style="margin:0;background:#888;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;user-select:none">
        <div id="gate-modal" style="position:fixed;left:440px;top:160px;width:400px;height:440px;background:#fff;border-radius:12px;padding:20px;box-sizing:border-box;box-shadow:0 12px 32px rgba(0,0,0,.25)">
          <div id="gate-title" style="font-size:16px;font-weight:600;color:#222;margin-bottom:12px">点击两个形状相同的物体</div>
          <div id="shape-box" style="position:relative;width:360px;height:200px;background:#f3f4f6;border-radius:8px">
            <button id="pt1" type="button" style="position:absolute;left:70px;top:50px;width:36px;height:36px;border-radius:18px;border:2px solid #0d9488;background:#99f6e4;cursor:pointer">A</button>
            <button id="pt2" type="button" style="position:absolute;left:240px;top:110px;width:36px;height:36px;border-radius:18px;border:2px solid #0d9488;background:#99f6e4;cursor:pointer">A</button>
          </div>
          <div style="margin-top:16px;font-size:13px;color:#555">或按住滑块拖到最右侧（>=280px）解锁</div>
          <div id="slider-track" style="position:relative;margin-top:8px;width:360px;height:40px;background:#e5e7eb;border-radius:20px">
            <div id="slider-knob" style="position:absolute;left:0px;top:2px;width:48px;height:36px;border-radius:18px;background:#2563eb;color:#fff;display:flex;align-items:center;justify-content:center;cursor:grab">→</div>
          </div>
          <button id="confirm-btn" type="button" style="margin-top:16px;float:right;padding:8px 20px;background:#3b82f6;color:#fff;border:0;border-radius:6px">确认</button>
        </div>
        <main id="results-view" hidden style="padding:24px;background:#fff;min-height:1600px">
          <h1>软件研发 招聘搜索结果</h1>
          <input id="kw-input" type="search" placeholder="输入关键词搜索" style="width:360px;height:38px;padding:0 12px;font-size:15px" />
          <div id="kw-echo" style="margin-top:8px;color:#111"></div>
          <div id="scroll-box" style="margin-top:16px;height:240px;overflow-y:auto;border:1px solid #ddd;padding:12px">
            <div style="height:1200px">滚动区域顶部<div style="margin-top:800px" id="deep-item">杭州 AI Agent 后端工程师 · 25-45K</div></div>
          </div>
        </main>
        <script>
          window.__events = { clicks: [], dragMax: 0, dragSteps: 0, wheelY: 0, inputVal: '', keyPresses: [] };
          const clicked = new Set();
          document.getElementById('pt1').addEventListener('click', (e) => {
            clicked.add('pt1');
            window.__events.clicks.push({ id: 'pt1', x: e.clientX, y: e.clientY });
          });
          document.getElementById('pt2').addEventListener('click', (e) => {
            clicked.add('pt2');
            window.__events.clicks.push({ id: 'pt2', x: e.clientX, y: e.clientY });
          });
          function unlock() {
            document.cookie = 's_v_web_id=verify_passed_token; path=/';
            document.title = '软件研发 招聘 - 搜索结果';
            document.getElementById('gate-modal').remove();
            document.body.style.background = '#fff';
            document.getElementById('results-view').hidden = false;
          }
          document.getElementById('confirm-btn').addEventListener('click', (e) => {
            window.__events.clicks.push({ id: 'confirm', x: e.clientX, y: e.clientY });
            if (clicked.has('pt1') && clicked.has('pt2')) unlock();
          });
          let dragging = false;
          let startX = 0;
          const knob = document.getElementById('slider-knob');
          knob.addEventListener('mousedown', (e) => {
            dragging = true;
            startX = e.clientX;
          });
          window.addEventListener('mousemove', (e) => {
            if (!dragging) return;
            const dx = Math.max(0, Math.min(312, e.clientX - startX));
            window.__events.dragSteps += 1;
            if (dx > window.__events.dragMax) window.__events.dragMax = dx;
            knob.style.left = dx + 'px';
          });
          window.addEventListener('mouseup', () => {
            if (!dragging) return;
            dragging = false;
            if (window.__events.dragMax >= 280) unlock();
          });
          const scrollBox = document.getElementById('scroll-box');
          scrollBox.addEventListener('scroll', () => {
            window.__events.wheelY = scrollBox.scrollTop;
          });
          const kw = document.getElementById('kw-input');
          kw.addEventListener('input', () => {
            window.__events.inputVal = kw.value;
            document.getElementById('kw-echo').textContent = '已输入:' + kw.value;
          });
          kw.addEventListener('keydown', (e) => {
            window.__events.keyPresses.push(e.key);
          });
        </script>
      </body></html>`)
      return
    }

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><head><title>OK</title></head><body>Hello</body></html>')
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return { server, origin: `http://127.0.0.1:${port}` }
}

async function measureHeadlessParityAndRss(origin, chromeBin, trials) {
  const modes = [
    { name: 'playwright-headless-true', headless: true, extraArgs: [] },
    { name: 'chromium-headless-new', headless: false, extraArgs: ['--headless=new'] },
  ]
  const results = {}
  for (const mode of modes) {
    const fpsRuns = []
    const kbRuns = []
    const ackMsRuns = []
    let fingerprint = null
    let rssSample = null
    for (let trial = 0; trial < trials; trial++) {
      const dir = mkdtempSync(join(tmpdir(), `aide-live-exp1-${mode.name}-`))
      try {
        const ctx = await chromium.launchPersistentContext(dir, {
          executablePath: chromeBin.path,
          headless: mode.headless,
          viewport: { width: 1280, height: 800 },
          locale: 'zh-CN',
          timezoneId: 'Asia/Shanghai',
          args: ['--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage', ...mode.extraArgs],
        })
        const page = ctx.pages()[0] || (await ctx.newPage())
        await page.goto(`${origin}/bench-anim`, { waitUntil: 'domcontentloaded' })
        const pid = getLockPid(dir)
        const idleRssMB = pid ? sumTreeRssMB(pid) : 0
        if (!fingerprint) {
          fingerprint = await page.evaluate(() => {
            const canvas = document.createElement('canvas')
            const gl = canvas.getContext('webgl')
            const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info')
            return {
              uaHasHeadless: /HeadlessChrome/i.test(navigator.userAgent),
              webdriver: navigator.webdriver,
              hasWindowChrome: Boolean((window.chrome && window.chrome.runtime !== undefined) || window.chrome),
              pluginsCount: navigator.plugins.length,
              languages: navigator.languages,
              inner: [window.innerWidth, window.innerHeight],
              outer: [window.outerWidth, window.outerHeight],
              outerZeroBug: window.outerWidth === 0 || window.outerHeight === 0,
              dpr: window.devicePixelRatio,
              webglAvailable: Boolean(dbg),
            }
          })
        }
        const cdp = await ctx.newCDPSession(page)
        let frames = 0
        let totalBytes = 0
        const ackLatencies = []
        cdp.on('Page.screencastFrame', async (ev) => {
          frames++
          totalBytes += Buffer.byteLength(ev.data, 'base64')
          const t0 = performance.now()
          await cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {})
          ackLatencies.push(performance.now() - t0)
        })
        const start = performance.now()
        await cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: 75,
          maxWidth: 1280,
          maxHeight: 800,
          everyNthFrame: 2,
        })
        await new Promise((r) => setTimeout(r, 900))
        const screencastRssMB = pid ? sumTreeRssMB(pid) : 0
        await cdp.send('Page.stopScreencast').catch(() => {})
        const elapsedSec = (performance.now() - start) / 1000
        fpsRuns.push(frames / elapsedSec)
        kbRuns.push(frames ? totalBytes / frames / 1024 : 0)
        ackMsRuns.push(ackLatencies.length ? median(ackLatencies) : 0)
        if (!rssSample && pid) {
          rssSample = {
            idleRssMB,
            screencastRssMB,
            rssDeltaMB: Number((screencastRssMB - idleRssMB).toFixed(1)),
          }
        }
        await ctx.close()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    results[mode.name] = {
      binaryKind: chromeBin.kind,
      fingerprint,
      rss: rssSample,
      fps: stats(fpsRuns),
      avgFrameKB: stats(kbRuns),
      ackLatencyMs: stats(ackMsRuns),
    }
  }
  return results
}

async function measureCanvasProjection(origin, chromeBin) {
  const dir = mkdtempSync(join(tmpdir(), 'aide-live-exp2-controlled-'))
  let bridgeServer = null
  try {
    const controlledCtx = await chromium.launchPersistentContext(dir, {
      executablePath: chromeBin.path,
      headless: false,
      viewport: { width: 1280, height: 800 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      args: ['--headless=new', '--no-first-run', '--no-default-browser-check'],
    })
    const targetPage = controlledCtx.pages()[0] || (await controlledCtx.newPage())
    await targetPage.goto(`${origin}/interactive-gate?mode=captcha`, { waitUntil: 'load' })
    const cdp = await controlledCtx.newCDPSession(targetPage)

    await new Promise((r) => setTimeout(r, 250))
    const staticFirstFrameTest = {}
    for (const nth of [2, 1]) {
      let gotFrameMs = null
      const tStatic = performance.now()
      const onStaticFrame = async (ev) => {
        if (gotFrameMs === null) gotFrameMs = Number((performance.now() - tStatic).toFixed(2))
        await cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {})
      }
      cdp.on('Page.screencastFrame', onStaticFrame)
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 75,
        maxWidth: 1280,
        maxHeight: 800,
        everyNthFrame: nth,
      })
      await new Promise((r) => setTimeout(r, 450))
      await cdp.send('Page.stopScreencast').catch(() => {})
      cdp.off('Page.screencastFrame', onStaticFrame)
      staticFirstFrameTest[`everyNthFrame_${nth}`] = gotFrameMs
    }

    let currentMeta = { deviceWidth: 1280, deviceHeight: 800 }
    let latestCachedFramePayload = null

    bridgeServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><body style="margin:0;padding:16px;background:#111">
        <div id="panel" style="width:560px">
          <canvas id="screen" tabindex="0" style="width:100%;aspect-ratio:1280/800;display:block;background:#000;outline:none"></canvas>
        </div>
        <script>
          const canvas = document.getElementById('screen');
          const ctx = canvas.getContext('2d');
          let remoteW = 1280, remoteH = 800;
          window.__framesDrawn = 0;
          const ws = new WebSocket('ws://' + location.host + '/ws');
          function mapPoint(e) {
            const rect = canvas.getBoundingClientRect();
            const x = Math.max(0, Math.min(remoteW, ((e.clientX - rect.left) / rect.width) * remoteW));
            const y = Math.max(0, Math.min(remoteH, ((e.clientY - rect.top) / rect.height) * remoteH));
            return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
          }
          ws.onmessage = async (ev) => {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'frame') {
              remoteW = msg.width || 1280;
              remoteH = msg.height || 800;
              const dpr = window.devicePixelRatio || 1;
              const rect = canvas.getBoundingClientRect();
              const targetW = Math.round(rect.width * dpr);
              const targetH = Math.round(rect.height * dpr);
              if (canvas.width !== targetW || canvas.height !== targetH) {
                canvas.width = targetW;
                canvas.height = targetH;
              }
              const img = new Image();
              img.onload = () => {
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                window.__framesDrawn++;
              };
              img.src = 'data:image/jpeg;base64,' + msg.data;
            }
          };
          let buttons = 0;
          canvas.addEventListener('mousedown', (e) => {
            canvas.focus();
            buttons = 1;
            const pt = mapPoint(e);
            ws.send(JSON.stringify({ type: 'mouse', eventType: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons, clickCount: 1 }));
          });
          window.addEventListener('mousemove', (e) => {
            if (!buttons && e.target !== canvas) return;
            const pt = mapPoint(e);
            ws.send(JSON.stringify({ type: 'mouse', eventType: 'mouseMoved', x: pt.x, y: pt.y, button: buttons ? 'left' : 'none', buttons }));
          });
          window.addEventListener('mouseup', (e) => {
            if (!buttons && e.target !== canvas) return;
            buttons = 0;
            const pt = mapPoint(e);
            ws.send(JSON.stringify({ type: 'mouse', eventType: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1 }));
          });
          canvas.addEventListener('wheel', (e) => {
            e.preventDefault();
            const pt = mapPoint(e);
            ws.send(JSON.stringify({ type: 'wheel', x: pt.x, y: pt.y, deltaX: e.deltaX, deltaY: e.deltaY }));
          }, { passive: false });
          window.__sendText = (text) => ws.send(JSON.stringify({ type: 'insertText', text }));
          canvas.addEventListener('keydown', (e) => {
            if (['Enter', 'Backspace', 'Tab', 'Escape'].includes(e.key)) {
              e.preventDefault();
              ws.send(JSON.stringify({ type: 'key', key: e.key, code: e.code, keyCode: e.keyCode }));
            }
          });
        </script>
      </body></html>`)
    })

    const wss = new WebSocketServer({ server: bridgeServer, path: '/ws' })
    const clients = new Set()
    cdp.on('Page.screencastFrame', async (ev) => {
      currentMeta = ev.metadata || currentMeta
      await cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {})
      const payload = JSON.stringify({
        type: 'frame',
        data: ev.data,
        width: currentMeta.deviceWidth || 1280,
        height: currentMeta.deviceHeight || 800,
      })
      latestCachedFramePayload = payload
      for (const client of clients) {
        if (client.readyState === 1 && client.bufferedAmount < 512 * 1024) {
          client.send(payload)
        }
      }
    })

    wss.on('connection', async (ws) => {
      clients.add(ws)
      if (latestCachedFramePayload && ws.readyState === 1) ws.send(latestCachedFramePayload)
      if (clients.size === 1) {
        await cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: 75,
          maxWidth: 1280,
          maxHeight: 800,
          everyNthFrame: 1,
        })
        if (!latestCachedFramePayload) {
          const seed = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 75 }).catch(() => null)
          if (seed?.data && !latestCachedFramePayload) {
            latestCachedFramePayload = JSON.stringify({
              type: 'frame',
              data: seed.data,
              width: currentMeta.deviceWidth || 1280,
              height: currentMeta.deviceHeight || 800,
            })
            for (const c of clients) {
              if (c.readyState === 1) c.send(latestCachedFramePayload)
            }
          }
        }
      }
      ws.on('message', async (raw) => {
        const msg = JSON.parse(String(raw))
        if (msg.type === 'mouse') {
          await cdp.send('Input.dispatchMouseEvent', {
            type: msg.eventType,
            x: msg.x,
            y: msg.y,
            button: msg.button,
            buttons: msg.buttons,
            clickCount: msg.clickCount || 0,
          })
        } else if (msg.type === 'wheel') {
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: msg.x,
            y: msg.y,
            deltaX: msg.deltaX,
            deltaY: msg.deltaY,
          })
        } else if (msg.type === 'insertText') {
          await cdp.send('Input.insertText', { text: msg.text })
        } else if (msg.type === 'key') {
          await cdp.send('Input.dispatchKeyEvent', {
            type: 'rawKeyDown',
            key: msg.key,
            code: msg.code,
            windowsVirtualKeyCode: msg.keyCode,
            nativeVirtualKeyCode: msg.keyCode,
          })
          if (msg.key === 'Enter') {
            await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', key: 'Enter' })
          }
          await cdp.send('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: msg.key,
            code: msg.code,
            windowsVirtualKeyCode: msg.keyCode,
            nativeVirtualKeyCode: msg.keyCode,
          })
        }
      })
      ws.on('close', async () => {
        clients.delete(ws)
        if (clients.size === 0) {
          await cdp.send('Page.stopScreencast').catch(() => {})
        }
      })
    })

    await new Promise((r) => bridgeServer.listen(0, '127.0.0.1', r))
    const bridgePort = bridgeServer.address().port

    const viewerBrowser = await chromium.launch({ executablePath: chromeBin.path, headless: true })
    const viewerCtx = await viewerBrowser.newContext({
      viewport: { width: 1000, height: 700 },
      deviceScaleFactor: 2,
    })
    const viewerPage = await viewerCtx.newPage()
    await viewerPage.goto(`http://127.0.0.1:${bridgePort}/`)
    await viewerPage.waitForFunction(() => window.__framesDrawn >= 1, null, { timeout: 5000 })

    const canvasBox = await viewerPage.locator('#screen').boundingBox()
    const toCanvasClient = (rx, ry) => ({
      x: canvasBox.x + (rx / 1280) * canvasBox.width,
      y: canvasBox.y + (ry / 800) * canvasBox.height,
    })

    const exactCenters = await targetPage.evaluate(() => {
      const center = (id) => {
        const r = document.getElementById(id).getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      }
      return { pt1: center('pt1'), pt2: center('pt2'), knob: center('slider-knob') }
    })

    const c1 = toCanvasClient(exactCenters.pt1.x, exactCenters.pt1.y)
    await viewerPage.mouse.click(c1.x, c1.y)
    const c2 = toCanvasClient(exactCenters.pt2.x, exactCenters.pt2.y)
    await viewerPage.mouse.click(c2.x, c2.y)

    const knobStart = toCanvasClient(exactCenters.knob.x, exactCenters.knob.y)
    const knobEnd = toCanvasClient(exactCenters.knob.x + 300, exactCenters.knob.y)
    await viewerPage.mouse.move(knobStart.x, knobStart.y)
    await viewerPage.mouse.down()
    for (let step = 1; step <= 12; step++) {
      const x = knobStart.x + ((knobEnd.x - knobStart.x) * step) / 12
      await viewerPage.mouse.move(x, knobStart.y)
      await new Promise((r) => setTimeout(r, 12))
    }
    await viewerPage.mouse.up()
    await targetPage.waitForSelector('#results-view:not([hidden])', { timeout: 5000 })

    const scrollTarget = await targetPage.evaluate(() => {
      const r = document.getElementById('scroll-box').getBoundingClientRect()
      return { x: r.left + 80, y: r.top + 80 }
    })
    const cs = toCanvasClient(scrollTarget.x, scrollTarget.y)
    await viewerPage.mouse.move(cs.x, cs.y)
    await viewerPage.mouse.wheel(0, 420)
    await new Promise((r) => setTimeout(r, 120))

    const inputCenter = await targetPage.evaluate(() => {
      const r = document.getElementById('kw-input').getBoundingClientRect()
      return { x: r.left + 60, y: r.top + 18 }
    })
    const ci = toCanvasClient(inputCenter.x, inputCenter.y)
    await viewerPage.mouse.click(ci.x, ci.y)
    await viewerPage.evaluate(() => window.__sendText('软件研发 招聘X'))
    await new Promise((r) => setTimeout(r, 60))
    await viewerPage.keyboard.press('Backspace')
    await viewerPage.keyboard.press('Enter')
    await new Promise((r) => setTimeout(r, 100))

    const recorded = await targetPage.evaluate(() => ({
      title: document.title,
      cookies: document.cookie,
      events: window.__events,
    }))
    const pt1Click = recorded.events.clicks.find((c) => c.id === 'pt1')
    const pt2Click = recorded.events.clicks.find((c) => c.id === 'pt2')
    const clickErrorPx = {
      pt1Dx: pt1Click ? Number(Math.abs(pt1Click.x - exactCenters.pt1.x).toFixed(2)) : null,
      pt1Dy: pt1Click ? Number(Math.abs(pt1Click.y - exactCenters.pt1.y).toFixed(2)) : null,
      pt2Dx: pt2Click ? Number(Math.abs(pt2Click.x - exactCenters.pt2.x).toFixed(2)) : null,
      pt2Dy: pt2Click ? Number(Math.abs(pt2Click.y - exactCenters.pt2.y).toFixed(2)) : null,
    }

    await viewerBrowser.close()
    await new Promise((r) => setTimeout(r, 120))
    const activeClientsAfterClose = clients.size
    await controlledCtx.close()

    const out = {
      staticFirstFrameTest,
      canvasInteraction: {
        canvasCssWidth: canvasBox.width,
        scaleRatio: Number((canvasBox.width / 1280).toFixed(4)),
        deviceScaleFactor: 2,
        clickErrorPx,
        sliderDragMaxPx: Number(recorded.events.dragMax.toFixed(1)),
        sliderDragSteps: recorded.events.dragSteps,
        unlockedSamePageTitle: recorded.title,
        cookiePreservedOnSamePage: recorded.cookies.includes('s_v_web_id=verify_passed_token'),
        wheelScrollTopPx: recorded.events.wheelY,
        chineseInputFinalValue: recorded.events.inputVal,
        keyEventsDelivered: recorded.events.keyPresses,
        activeClientsAfterClose,
      },
    }
    assert.equal(out.canvasInteraction.cookiePreservedOnSamePage, true)
    assert.equal(out.canvasInteraction.chineseInputFinalValue, '软件研发 招聘')
    assert.equal(out.canvasInteraction.activeClientsAfterClose, 0)
    assert.ok((out.canvasInteraction.clickErrorPx.pt1Dx ?? 99) <= 4)
    assert.ok((out.canvasInteraction.clickErrorPx.pt2Dx ?? 99) <= 4)
    return out
  } finally {
    if (bridgeServer) bridgeServer.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

async function main() {
  const trials = process.argv.includes('--fast') ? 1 : 3
  const chromeBin = resolveChromeBinary()
  const fixture = await startFixtureServer()
  try {
    const headlessParity = await measureHeadlessParityAndRss(fixture.origin, chromeBin, trials)
    const liveProjection = await measureCanvasProjection(fixture.origin, chromeBin)
    console.log(
      JSON.stringify(
        {
          node: process.version,
          trials,
          headlessParity,
          liveProjection,
        },
        null,
        2,
      ),
    )
  } finally {
    fixture.server.close()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
