#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

/**
 * In-page deterministic DOM geometry, visual hygiene, form completeness,
 * hit-area, collision, and WCAG 2.1 AA light/dark contrast scanner.
 */
export async function scanCurrentPageHygiene(page, meta) {
  return page.evaluate((ctx) => {
    const violations = []
    const stats = {
      textElementsChecked: 0,
      interactiveTargetsChecked: 0,
      formsChecked: 0,
      overlaysChecked: 0,
      minContrastRatio: Infinity,
    }

    function parseRgba(str) {
      if (!str || str === 'transparent') return [0, 0, 0, 0]
      const m = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/i)
      if (!m) return [0, 0, 0, 0]
      return [
        Number(m[1]),
        Number(m[2]),
        Number(m[3]),
        m[4] === undefined ? 1 : Number(m[4]),
      ]
    }

    function blend(fg, bg) {
      const a = fg[3] + bg[3] * (1 - fg[3])
      if (a <= 0) return [255, 255, 255, 0]
      return [
        (fg[0] * fg[3] + bg[0] * bg[3] * (1 - fg[3])) / a,
        (fg[1] * fg[3] + bg[1] * bg[3] * (1 - fg[3])) / a,
        (fg[2] * fg[3] + bg[2] * bg[3] * (1 - fg[3])) / a,
        a,
      ]
    }

    function srgbChannelToLinear(c) {
      const v = c / 255
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
    }

    function luminance(rgb) {
      return (
        0.2126 * srgbChannelToLinear(rgb[0]) +
        0.7152 * srgbChannelToLinear(rgb[1]) +
        0.0722 * srgbChannelToLinear(rgb[2])
      )
    }

    function contrastRatio(fgRgb, bgRgb) {
      const l1 = luminance(fgRgb)
      const l2 = luminance(bgRgb)
      const bright = Math.max(l1, l2)
      const dark = Math.min(l1, l2)
      return (bright + 0.05) / (dark + 0.05)
    }

    function isShown(el) {
      if (!el || !(el instanceof HTMLElement)) return false
      if (!el.checkVisibility() || el.hidden || el.closest('[hidden], dialog:not([open])')) {
        return false
      }
      const style = getComputedStyle(el)
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        Number(style.opacity) <= 0.05
      ) {
        return false
      }
      const r = el.getBoundingClientRect()
      return r.width > 0.5 && r.height > 0.5
    }

    function effectiveOpacity(el) {
      let op = 1
      let cur = el
      while (cur && cur instanceof HTMLElement) {
        op *= Number(getComputedStyle(cur).opacity || '1')
        cur = cur.parentElement
      }
      return op
    }

    function resolveBackgroundRgb(el) {
      const layers = []
      let cur = el
      while (cur && cur instanceof HTMLElement) {
        const rgba = parseRgba(getComputedStyle(cur).backgroundColor)
        if (rgba[3] > 0) {
          const op = Number(getComputedStyle(cur).opacity || '1')
          layers.push([rgba[0], rgba[1], rgba[2], rgba[3] * op])
          if (rgba[3] * op >= 0.995) break
        }
        cur = cur.parentElement
      }
      const rootBg = parseRgba(getComputedStyle(document.body).backgroundColor)
      const base =
        rootBg[3] >= 0.99
          ? [rootBg[0], rootBg[1], rootBg[2], 1]
          : ctx.scheme === 'dark'
            ? [13, 23, 20, 1]
            : [244, 243, 238, 1]
      let acc = base
      for (let i = layers.length - 1; i >= 0; i--) {
        acc = blend(layers[i], acc)
      }
      return acc
    }

    function describeEl(el) {
      const tag = el.tagName.toLowerCase()
      const id = el.id ? `#${el.id}` : ''
      const cls =
        typeof el.className === 'string' && el.className.trim()
          ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
          : ''
      const txt = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 36)
      return `${tag}${id}${cls}${txt ? `("${txt}")` : ''}`
    }

    // 1. Horizontal overflow check
    const docOverflow = document.documentElement.scrollWidth - window.innerWidth
    if (docOverflow > 1) {
      violations.push({
        rule: 'horizontal-overflow',
        target: 'documentElement',
        detail: `scrollWidth exceeds innerWidth by ${Math.round(docOverflow)}px`,
      })
    }
    for (const scroller of document.querySelectorAll(
      '.conversation-scroll, .artifact-drawer-scroll, .workspace-main',
    )) {
      if (!isShown(scroller)) continue
      const delta = scroller.scrollWidth - scroller.clientWidth
      if (delta > 2) {
        violations.push({
          rule: 'container-horizontal-overflow',
          target: describeEl(scroller),
          detail: `container scrollWidth exceeds clientWidth by ${Math.round(delta)}px`,
        })
      }
    }

    // 2. Duplicate icon + leading symbol & duplicate badge prefix check
    for (const el of document.querySelectorAll(
      'button, a, label, [role="button"], .status-badge, .topic-context-pill',
    )) {
      if (!isShown(el)) continue
      const hasSvg = Boolean(el.querySelector('svg'))
      const text = (el.innerText || '').trim().replace(/\s+/g, ' ')
      if (hasSvg && /^[+＋×✕🔍]\s*\S/.test(text)) {
        violations.push({
          rule: 'duplicate-icon-and-leading-char',
          target: describeEl(el),
          detail: `Element renders both an <svg> icon and leading symbol in text "${text}"`,
        })
      }
    }

    for (const card of document.querySelectorAll(
      '.history-evidence, .citation-card, .chat-turn, .agreement, .settings-card',
    )) {
      if (!isShown(card)) continue
      const raw = (card.innerText || '').trim().replace(/\s+/g, ' ')
      const prefixDup = /(消息|委托|记忆|资料|产物)\s*·[\s\S]{0,48}?\1\s*·/u.exec(raw)
      if (prefixDup) {
        violations.push({
          rule: 'duplicate-category-prefix',
          target: describeEl(card),
          detail: `Repeated prefix "${prefixDup[1]} ·" in "${prefixDup[0]}"`,
        })
      }
    }

    // 3. Same-screen duplicate context title check (e.g. topbar vs sub-bar topic pill)
    const topbarTitleEl = document.querySelector('.app-topbar .topbar-context-title')
    const topbarTitle =
      topbarTitleEl && isShown(topbarTitleEl)
        ? (topbarTitleEl.innerText || '').trim().replace(/\s+/g, ' ')
        : ''
    if (topbarTitle) {
      for (const sub of document.querySelectorAll(
        '.topic-context-pill strong, .chat-utility-bar strong, .chat-header-card h1, .chat-header-card h2',
      )) {
        if (!isShown(sub)) continue
        const subText = (sub.innerText || '').trim().replace(/\s+/g, ' ')
        if (subText && subText === topbarTitle) {
          violations.push({
            rule: 'duplicate-context-title',
            target: describeEl(sub),
            detail: `Sub-bar repeats topbar context title "${topbarTitle}" on the same screen`,
          })
        }
      }
    }

    // 4. Floating/sticky overlay collision check
    const rectOverlapArea = (a, b) => {
      const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
      const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
      return x * y
    }

    const composer = document.querySelector('.chat-composer')
    if (composer && isShown(composer)) {
      stats.overlaysChecked++
      const cBox = composer.getBoundingClientRect()
      if (
        cBox.left < -1 ||
        cBox.top < -1 ||
        cBox.right > window.innerWidth + 1 ||
        cBox.bottom > window.innerHeight + 1
      ) {
        violations.push({
          rule: 'composer-outside-viewport',
          target: describeEl(composer),
          detail: `Composer rect (${Math.round(cBox.left)},${Math.round(cBox.top)},${Math.round(cBox.right)},${Math.round(cBox.bottom)}) outside ${window.innerWidth}x${window.innerHeight}`,
        })
      }
      const drawer = document.querySelector('.artifact-drawer')
      if (drawer && isShown(drawer) && window.innerWidth > 768) {
        const dBox = drawer.getBoundingClientRect()
        if (rectOverlapArea(cBox, dBox) > 4) {
          violations.push({
            rule: 'drawer-composer-collision',
            target: '.artifact-drawer vs .chat-composer',
            detail: 'Split artifact drawer overlaps chat composer on desktop viewport',
          })
        }
      }
      for (const contentEl of document.querySelectorAll(
        '.chat-turn:last-of-type, .history-answer, .turn-artifact-card, .turn-footer-actions',
      )) {
        if (!isShown(contentEl)) continue
        // Only check elements currently scrolled to their resting bottom position
        const scroller = contentEl.closest('.conversation-scroll')
        if (
          scroller &&
          scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 4
        ) {
          const tBox = contentEl.getBoundingClientRect()
          if (rectOverlapArea(cBox, tBox) > 4) {
            violations.push({
              rule: 'composer-content-collision',
              target: describeEl(contentEl),
              detail: 'Floating/bottom composer occludes bottom turn/citation card at scroll-end',
            })
          }
        }
      }
    }

    const toast = document.querySelector('.undo-toast')
    if (toast && isShown(toast)) {
      stats.overlaysChecked++
      const tBox = toast.getBoundingClientRect()
      for (const critical of document.querySelectorAll(
        '.chat-composer button[type="submit"], .artifact-drawer .controls button',
      )) {
        if (!isShown(critical)) continue
        if (rectOverlapArea(tBox, critical.getBoundingClientRect()) > 4) {
          violations.push({
            rule: 'toast-action-collision',
            target: describeEl(critical),
            detail: '.undo-toast overlaps primary submit/action button',
          })
        }
      }
    }

    // 5. Minimum clickable hit-area check
    for (const ctrl of document.querySelectorAll(
      'button, a[href], summary, select, textarea, input:not([type="hidden"]):not([type="file"])',
    )) {
      if (!isShown(ctrl)) continue
      if (ctrl.closest('.answer-actions') && Number(getComputedStyle(ctrl.closest('.answer-actions')).opacity) === 0) {
        continue
      }
      stats.interactiveTargetsChecked++
      const r = ctrl.getBoundingClientRect()
      const minimum = window.innerWidth <= 680 ? 32 : 28
      if (r.width < minimum || r.height < minimum) {
        violations.push({
          rule: 'undersized-hit-area',
          target: describeEl(ctrl),
          detail: `Interactive target is ${Math.round(r.width)}x${Math.round(r.height)}px (minimum ${minimum}x${minimum}px required)`,
        })
      }
    }

    // 6. Form label & state completeness check
    for (const form of document.querySelectorAll('form')) {
      if (!isShown(form)) continue
      stats.formsChecked++
    }
    for (const field of document.querySelectorAll(
      'input:not([type="hidden"]):not([type="file"]), textarea, select',
    )) {
      if (!isShown(field)) continue
      const ariaLabel = field.getAttribute('aria-label')?.trim()
      const ariaLabelledBy = field.getAttribute('aria-labelledby')?.trim()
      const titleAttr = field.getAttribute('title')?.trim()
      const wrappedLabel = field.closest('label')
      const explicitLabel = field.id
        ? document.querySelector(`label[for="${CSS.escape(field.id)}"]`)
        : null
      const hasName = Boolean(
        ariaLabel ||
          ariaLabelledBy ||
          titleAttr ||
          (wrappedLabel && (wrappedLabel.innerText || '').trim()) ||
          (explicitLabel && (explicitLabel.innerText || '').trim()),
      )
      if (!hasName) {
        violations.push({
          rule: 'form-control-missing-label',
          target: describeEl(field),
          detail: 'Form control lacks accessible label (<label>, aria-label, or aria-labelledby)',
        })
      }
    }
    for (const disabledBtn of document.querySelectorAll('button:disabled, input:disabled, textarea:disabled, select:disabled')) {
      if (!isShown(disabledBtn)) continue
      const st = getComputedStyle(disabledBtn)
      if (Number(st.opacity) > 0.75 || st.cursor !== 'not-allowed') {
        violations.push({
          rule: 'disabled-state-indistinguishable',
          target: describeEl(disabledBtn),
          detail: `Disabled control lacks visual distinction (opacity=${st.opacity}, cursor=${st.cursor})`,
        })
      }
    }

    // 7. WCAG 2.1 AA Contrast & Card Surface Elevation check
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    const checkedEls = new Set()
    let node
    while ((node = walker.nextNode())) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue
      const el = node.parentElement
      if (!el || checkedEls.has(el)) continue
      checkedEls.add(el)
      if (!isShown(el)) continue
      if (
        el.matches(':disabled, [disabled], [aria-disabled="true"]') ||
        el.closest(':disabled, [disabled], [aria-disabled="true"]')
      ) {
        continue
      }
      if (el.closest('.answer-actions') && Number(getComputedStyle(el.closest('.answer-actions')).opacity) < 0.5) {
        continue
      }
      const op = effectiveOpacity(el)
      if (op < 0.2) continue

      const style = getComputedStyle(el)
      const bg = resolveBackgroundRgb(el)
      const rawFg = parseRgba(style.color)
      const fg = blend([rawFg[0], rawFg[1], rawFg[2], rawFg[3] * op], bg)
      const ratio = contrastRatio(fg, bg)
      stats.textElementsChecked++
      if (ratio < stats.minContrastRatio) {
        stats.minContrastRatio = Number(ratio.toFixed(2))
      }

      const fontSize = parseFloat(style.fontSize || '15')
      const fontWeight = parseInt(style.fontWeight || '400', 10) || 400
      const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700)
      const minRequired = isLarge ? 3.0 : 4.5
      if (ratio + 0.02 < minRequired) {
        violations.push({
          rule: 'wcag-aa-contrast',
          target: describeEl(el),
          detail: `Contrast ${ratio.toFixed(2)}:1 < ${minRequired}:1 (fg=rgb(${Math.round(fg[0])},${Math.round(fg[1])},${Math.round(fg[2])}) on bg=rgb(${Math.round(bg[0])},${Math.round(bg[1])},${Math.round(bg[2])}))`,
        })
      }
    }

    if (!Number.isFinite(stats.minContrastRatio)) stats.minContrastRatio = 21
    return {
      view: ctx.view,
      width: ctx.width,
      height: ctx.height,
      scheme: ctx.scheme,
      stats,
      violations,
    }
  }, meta)
}

async function checkFocusRingOnView(page, viewName) {
  return page.evaluate((view) => {
    const issues = []
    const previous = document.activeElement
    for (const el of document.querySelectorAll('button, a[href], input, textarea, select, summary')) {
      if (!el.checkVisibility() || !el.getClientRects().length || el.matches(':disabled') || el.closest('[inert]')) continue
      const style = getComputedStyle(el)
      if (style.visibility !== 'visible' || !Number(style.opacity)) continue
      el.focus({ preventScroll: true })
      if (document.activeElement !== el || style.outlineStyle === 'none' || parseFloat(style.outlineWidth) < 2) {
        issues.push({
          rule: 'missing-focus-indicator',
          target: view + ':' + (el.getAttribute('aria-label') || el.outerHTML.slice(0, 80)),
          detail: 'Control cannot receive a visible 2px focus ring',
        })
      }
      el.blur()
    }
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true })
    return issues
  }, viewName)
}

export async function auditLayout(page, evidenceDir, options = {}) {
  const strict = options.strict !== false
  mkdirSync(evidenceDir, { recursive: true })

  const results = []
  const allViolations = []
  const matrix = [
    { width: 1280, height: 900, scheme: 'light' },
    { width: 1280, height: 900, scheme: 'dark' },
    { width: 390, height: 844, scheme: 'light' },
    { width: 390, height: 844, scheme: 'dark' },
    { width: 900, height: 800, scheme: 'light' },
    { width: 900, height: 800, scheme: 'dark' },
    { width: 320, height: 640, scheme: 'light' },
    { width: 320, height: 640, scheme: 'dark' },
  ]

  const originalTheme = await page.evaluate(
    () => document.documentElement.dataset.theme || 'auto',
  )

  try {
    for (const { width, height, scheme } of matrix) {
      await page.setViewportSize({ width, height })
      await page.emulateMedia({ colorScheme: scheme })
      await page.evaluate((s) => {
        document.documentElement.dataset.theme = s
      }, scheme)
      await page.waitForTimeout(80)

      const closeArtifact = page.getByRole('button', { exact: true, name: '关闭产物预览' })
      if (await closeArtifact.isVisible().catch(() => false)) {
        await closeArtifact.click()
      }

      for (const name of ['主对话', '委托与产物', '资料与记忆', '设置']) {
        const navBtn = page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name, exact: true })
        await navBtn.click()

        if (name === '设置') await page.getByLabel('模型名称', { exact: true }).waitFor({ timeout: 5000 })
        if (name === '委托与产物') await page.getByRole('region', { exact: true, name: '产物库' }).waitFor({ timeout: 5000 })
        if (name === '资料与记忆') await page.getByLabel('记忆内容', { exact: true }).waitFor({ timeout: 5000 })
        if (name === '主对话') {
          await page.getByLabel('输入消息', { exact: true }).waitFor({ timeout: 5000 })
          await page.evaluate(() => {
            const sc = document.querySelector('.conversation-scroll')
            if (sc) sc.scrollTop = sc.scrollHeight
          })
        }
        await page.waitForTimeout(60)

        const report = await scanCurrentPageHygiene(page, {
          view: name,
          width,
          height,
          scheme,
        })
        {
          const focusIssues = await checkFocusRingOnView(page, name)
          report.violations.push(...focusIssues)
        }

        if ((width === 1280 || width === 390) && name === '主对话') {
          await page.screenshot({
            path: join(evidenceDir, `conversation-${width}-${scheme}.png`),
          })
        }

        if (name === '主对话') {
          const record = async (view) => {
            const state = await scanCurrentPageHygiene(page, { view, width, height, scheme })
            state.violations.push(...await checkFocusRingOnView(page, view))
            results.push(state)
            for (const issue of state.violations) allViolations.push({ ...issue, view, width, scheme })
          }
          const artifact = page.locator('.turn-artifact-open').last()
          if (await artifact.count()) {
            const label = await artifact.getAttribute('aria-label')
            await page.getByRole('button', { name: label, exact: true }).last().click()
            const drawer = page.getByRole('complementary', { name: '产物预览', exact: true })
            await drawer.waitFor()
            await page.waitForTimeout(180)
            await record('主对话+产物抽屉')
            await drawer.getByRole('button', { name: '关闭产物预览', exact: true }).click()
          }
          const thread = page.locator('.sidebar-thread-select').first()
          if (await thread.count()) {
            const toggle = page.getByRole('button', { name: '展开独立话题列表', exact: true })
            if (!(await thread.isVisible())) await toggle.click()
            const label = await thread.getAttribute('aria-label')
            await page.getByRole('button', { name: label, exact: true }).first().click()
            const back = page.getByRole('button', { name: '返回主对话', exact: true })
            await back.waitFor()
            await page.waitForTimeout(120)
            await record('独立话题')
            await back.click()
          }
        }

        results.push(report)
        for (const v of report.violations) {
          allViolations.push({ ...v, view: name, width, scheme })
        }
      }
    }
  } finally {
    await page.emulateMedia({ colorScheme: 'light' }).catch(() => {})
    await page
      .evaluate((t) => {
        document.documentElement.dataset.theme = t
      }, originalTheme)
      .catch(() => {})
  }

  const summary = {
    auditedAt: new Date().toISOString(),
    totalChecks: results.length,
    violationCount: allViolations.length,
    violations: allViolations,
    results,
  }
  writeFileSync(join(evidenceDir, 'layout-audit.json'), JSON.stringify(summary, null, 2))

  if (strict && allViolations.length > 0) {
    const preview = allViolations
      .slice(0, 8)
      .map((v) => `[${v.scheme} ${v.width}px ${v.view}] ${v.rule} on ${v.target}: ${v.detail}`)
      .join('\n')
    throw new Error(
      `layout-audit failed with ${allViolations.length} violation(s):\n${preview}`,
    )
  }
  return results
}

const isMain =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isMain) {
  const flags = {}
  for (let i = 2; i < process.argv.length; i++) {
    const k = process.argv[i]
    if (k?.startsWith('--')) {
      flags[k.slice(2)] = process.argv[i + 1] ?? 'true'
      i++
    }
  }
  const url = flags.url
  const evidenceDir = resolve(flags['evidence-dir'] ?? '/tmp/aide-layout-audit')
  const strict = flags.strict !== '0' && flags.strict !== 'false'
  if (!url) {
    console.error(
      'Usage: layout-audit.mjs --url <http://127.0.0.1:PORT> [--password <pw>] [--evidence-dir <dir>] [--strict 0|1]',
    )
    process.exit(2)
  }
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const page = await context.newPage()
    await page.goto(url)
    const session = await page.evaluate(async () => (await fetch('/api/session')).json())
    const pw = flags.password ?? 'verify-passphrase-1234'
    if (!session.initialized) {
      await page.getByLabel('密码', { exact: true }).fill(pw)
      await page.getByRole('button', { exact: true, name: '创建账户' }).click()
      await page.getByRole('button', { name: '设置', exact: true }).waitFor()
    } else if (!session.profile) {
      await page.getByLabel('密码', { exact: true }).fill(pw)
      await page.getByRole('button', { exact: true, name: '登录' }).click()
      await page.getByRole('button', { name: '设置', exact: true }).waitFor()
    }
    const results = await auditLayout(page, evidenceDir, { strict })
    const totalViolations = results.reduce((n, r) => n + r.violations.length, 0)
    console.log(
      JSON.stringify(
        {
          status: totalViolations === 0 ? 'passed' : 'violations-recorded',
          evidenceDir,
          checks: results.length,
          violationCount: totalViolations,
        },
        null,
        2,
      ),
    )
  } finally {
    await browser.close()
  }
}
