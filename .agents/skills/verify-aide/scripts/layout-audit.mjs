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
      '.conversation-scroll, .artifact-drawer-scroll, .browser-panel, .workspace-main',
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

    // 3. Same-screen duplicate context title, stacked double header, & duplicate global entries check
    const topbarEl = document.querySelector('.app-topbar')
    const utilityBarEl = document.querySelector('.chat-utility-bar')
    if (topbarEl && utilityBarEl && isShown(topbarEl) && isShown(utilityBarEl)) {
      violations.push({
        rule: 'stacked-chat-headers',
        target: '.app-topbar + .chat-utility-bar',
        detail: 'Chat view stacks a second full-width .chat-utility-bar beneath .app-topbar',
      })
    }

    const mainNavBtn = Array.from(document.querySelectorAll('nav button')).find(
      (b) => isShown(b) && (b.innerText || '').trim() === '主对话',
    )
    const backToMainBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => isShown(b) && (b.innerText || '').trim() === '返回主对话',
    )
    if (mainNavBtn && backToMainBtn) {
      violations.push({
        rule: 'duplicate-global-entry',
        target: describeEl(backToMainBtn),
        detail: 'Duplicate "返回主对话" button rendered alongside visible "主对话" navigation button',
      })
    }

    const globalSearchTrigger = document.querySelector('.global-search-trigger')
    const searchInput = document.querySelector('[aria-label="搜索记录"]')
    if (globalSearchTrigger && searchInput && isShown(globalSearchTrigger) && isShown(searchInput)) {
      violations.push({
        rule: 'duplicate-global-entry',
        target: describeEl(globalSearchTrigger),
        detail: 'Duplicate sidebar global search button rendered alongside visible "搜索记录" input',
      })
    }

    const dupNotifPrefs = document.querySelector('details.notif-prefs-disclosure')
    if (dupNotifPrefs && isShown(dupNotifPrefs)) {
      violations.push({
        rule: 'duplicate-global-entry',
        target: describeEl(dupNotifPrefs),
        detail: 'Notifications popover embeds a duplicate DND preference form ("免打扰与摘要合并设置")',
      })
    }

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

    // 3b. Reading-lane horizontal axis alignment & mobile top-chrome budget
    const convScroll = document.querySelector('.conversation-scroll')
    const chatTimeline = document.querySelector('.chat-timeline')
    const chatComposer = document.querySelector('.chat-composer')
    const awayBrief = document.querySelector('.morning-brief-card')
    if (convScroll && isShown(convScroll) && window.innerWidth <= 420 && (!awayBrief || !isShown(awayBrief))) {
      const convRect = convScroll.getBoundingClientRect()
      if (convRect.top > window.innerHeight * 0.22) {
        violations.push({
          rule: 'excessive-mobile-top-chrome',
          target: '.conversation-scroll',
          detail: `Top chrome occupies ${Math.round(convRect.top)}px (${Math.round((convRect.top / window.innerHeight) * 100)}% of ${window.innerHeight}px viewport)`,
        })
      }
    }
    if (chatTimeline && chatComposer && isShown(chatTimeline) && isShown(chatComposer)) {
      const tRect = chatTimeline.getBoundingClientRect()
      const cRect = chatComposer.getBoundingClientRect()
      if (Math.abs(tRect.left - cRect.left) > 3 || Math.abs(tRect.right - cRect.right) > 3) {
        violations.push({
          rule: 'reading-axis-misalignment',
          target: '.chat-timeline vs .chat-composer',
          detail: `Timeline [${Math.round(tRect.left)}..${Math.round(tRect.right)}] misaligned with Composer [${Math.round(cRect.left)}..${Math.round(cRect.right)}]`,
        })
      }
      if (awayBrief && isShown(awayBrief)) {
        const bRect = awayBrief.getBoundingClientRect()
        if (Math.abs(bRect.left - cRect.left) > 3 || Math.abs(bRect.right - cRect.right) > 3) {
          violations.push({
            rule: 'reading-axis-misalignment',
            target: '.morning-brief-card vs .chat-composer',
            detail: `AwayBrief [${Math.round(bRect.left)}..${Math.round(bRect.right)}] misaligned with Composer [${Math.round(cRect.left)}..${Math.round(cRect.right)}]`,
          })
        }
      }
    }
    if (convScroll && isShown(convScroll) && convScroll.scrollTop > 16) {
      const cs = getComputedStyle(convScroll)
      const mask = cs.maskImage || cs.webkitMaskImage || 'none'
      if (mask === 'none') {
        violations.push({
          rule: 'midscroll-hard-clip-edge',
          target: '.conversation-scroll',
          detail: 'Mid-scroll conversation container lacks top scroll fade mask, causing hard glyph slicing',
        })
      }
    }

    // 3c. Bare browser controls, overstretched short fields, stacked checkboxes, ancestor clipping, & oversized in-chat manager
    for (const sum of document.querySelectorAll('summary')) {
      if (!isShown(sum)) continue
      const st = getComputedStyle(sum)
      if (st.display === 'list-item' && st.listStyleType !== 'none') {
        violations.push({
          rule: 'bare-summary-disclosure-marker',
          target: describeEl(sum),
          detail: `<summary> exposes default browser marker (${st.listStyleType})`,
        })
      }
    }
    for (const fs of document.querySelectorAll('fieldset')) {
      if (!isShown(fs)) continue
      const st = getComputedStyle(fs)
      const leg = fs.querySelector('legend')
      if (leg && isShown(leg) && parseFloat(st.borderTopWidth || '0') > 0) {
        const fsRect = fs.getBoundingClientRect()
        const legRect = leg.getBoundingClientRect()
        if (legRect.top < fsRect.top + 4 && legRect.bottom > fsRect.top) {
          violations.push({
            rule: 'piercing-fieldset-legend',
            target: describeEl(fs),
            detail: `<fieldset> top border pierces visible <legend> "${(leg.innerText || '').trim()}"`,
          })
        }
      }
    }
    for (const ul of document.querySelectorAll('ul')) {
      if (!isShown(ul)) continue
      if (ul.closest('.answer-markdown, .reader-content, .reader-followup-answer, .confirm-dialog')) continue
      const st = getComputedStyle(ul)
      if (st.listStyleType !== 'none') {
        violations.push({
          rule: 'raw-card-disc-list',
          target: describeEl(ul),
          detail: `UI list uses raw browser list-style-type "${st.listStyleType}"`,
        })
      }
    }
    if (window.innerWidth >= 768) {
      for (const ctrl of document.querySelectorAll(
        'select, input[type="time"], input[type="date"], input[type="datetime-local"], input[type="number"]',
      )) {
        if (!isShown(ctrl)) continue
        const r = ctrl.getBoundingClientRect()
        if (r.width > 420) {
          violations.push({
            rule: 'overstretched-short-control',
            target: describeEl(ctrl),
            detail: `Short scalar control stretched to ${Math.round(r.width)}px (> 420px max)`,
          })
        }
      }
    }
    for (const chk of document.querySelectorAll('label input[type="checkbox"]:not(.pill-checkbox-overlay)')) {
      if (!isShown(chk)) continue
      const lbl = chk.closest('label')
      const span = lbl?.querySelector('span')
      if (lbl && span && isShown(span)) {
        const cr = chk.getBoundingClientRect()
        const sr = span.getBoundingClientRect()
        if (sr.top >= cr.bottom - 2 || cr.width > 48) {
          violations.push({
            rule: 'broken-checkbox-row-layout',
            target: describeEl(lbl),
            detail: `Checkbox (${Math.round(cr.width)}px wide, top=${Math.round(cr.top)}) misaligned or stacked above label text (top=${Math.round(sr.top)})`,
          })
        }
      }
    }
    for (const inlineHeavy of document.querySelectorAll(
      '.chat-turn .schedule-fields, .chat-turn .agreement-disclosures',
    )) {
      if (!isShown(inlineHeavy)) continue
      violations.push({
        rule: 'heavy-delegation-manager-in-chat',
        target: describeEl(inlineHeavy),
        detail: 'Chat timeline mounts full delegation manager disclosures/schedule form instead of lightweight receipt card',
      })
    }

    // Horizontal ancestor-clipping check for visible interactive controls (e.g. sidebar inline rename form)
    for (const ctrl of document.querySelectorAll('button, input:not([type="hidden"]):not([type="file"]), select, summary, a[href]')) {
      if (!isShown(ctrl)) continue
      const r = ctrl.getBoundingClientRect()
      if (r.bottom < 0 || r.top > window.innerHeight) continue
      let anc = ctrl.parentElement
      while (anc && anc !== document.body && anc !== document.documentElement) {
        const st = getComputedStyle(anc)
        if (/(hidden|clip|auto|scroll)/.test(st.overflowX)) {
          const ar = anc.getBoundingClientRect()
          if (ar.width > 0 && (r.right > ar.right + 1.5 || r.left < ar.left - 1.5)) {
            violations.push({
              rule: 'ancestor-horizontal-clipping',
              target: describeEl(ctrl),
              detail: `Control [${Math.round(r.left)}..${Math.round(r.right)}] clipped by ancestor ${describeEl(anc)} [${Math.round(ar.left)}..${Math.round(ar.right)}]`,
            })
            break
          }
        }
        anc = anc.parentElement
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
      const shownRightPanes = Array.from(document.querySelectorAll('.artifact-drawer, .browser-panel')).filter(isShown)
      if (shownRightPanes.length > 1) {
        violations.push({
          rule: 'dual-right-columns',
          target: '.right-workspace',
          detail: 'Both .artifact-drawer and .browser-panel are visible simultaneously instead of sharing single tabbed pane',
        })
      }
      const drawer = shownRightPanes[0]
      if (drawer && (drawer.classList.contains('browser-panel') || window.innerWidth > 768)) {
        const dBox = drawer.getBoundingClientRect()
        if (rectOverlapArea(cBox, dBox) > 4) {
          violations.push({
            rule: 'drawer-composer-collision',
            target: `${describeEl(drawer)} vs .chat-composer`,
            detail: 'Right workspace pane overlaps chat composer',
          })
        }
      }
      for (const contentEl of document.querySelectorAll(
        '.chat-turn:last-of-type, .history-answer, .turn-artifact-card, .turn-footer-actions, .clarification-card, .cognitive-trajectory',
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
      if (
        ctrl.closest('.answer-actions, .user-actions') &&
        Number(getComputedStyle(ctrl.closest('.answer-actions, .user-actions')).opacity) === 0
      ) {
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
      if (
        el.closest('.answer-actions, .user-actions') &&
        Number(getComputedStyle(el.closest('.answer-actions, .user-actions')).opacity) < 0.5
      ) {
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

export async function checkFocusRingOnView(page, viewName) {
  const issues = []
  // 1. Mouse click on a non-navigating disclosure <summary> inside the active view must NOT leave a forced outline when :focus-visible is false
  const mouseTarget = page.locator('.workspace-main summary:visible, .workspace-pane summary:visible').first()
  if (await mouseTarget.isVisible().catch(() => false)) {
    const wasOpen = await mouseTarget.evaluate((el) => el.closest('details')?.hasAttribute('open') ?? false)
    const box = await mouseTarget.boundingBox()
    if (box) {
      await page.mouse.click(box.x + Math.min(12, box.width / 2), box.y + Math.min(12, box.height / 2))
      const mouseFocusState = await mouseTarget.evaluate((el) => {
        const st = getComputedStyle(el)
        return {
          isFocus: document.activeElement === el,
          isFocusVisible: el.matches(':focus-visible'),
          outlineStyle: st.outlineStyle,
          outlineWidth: parseFloat(st.outlineWidth || '0'),
        }
      })
      if (mouseFocusState.isFocus && !mouseFocusState.isFocusVisible && mouseFocusState.outlineStyle !== 'none' && mouseFocusState.outlineWidth >= 1.5) {
        issues.push({
          rule: 'stuck-pointer-focus-outline',
          target: `${viewName}:pointer-click`,
          detail: `Mouse click left ${mouseFocusState.outlineWidth}px ${mouseFocusState.outlineStyle} outline while :focus-visible is false`,
        })
      }
      const nowOpen = await mouseTarget.evaluate((el) => el.closest('details')?.hasAttribute('open') ?? false)
      if (nowOpen !== wasOpen) {
        await page.mouse.click(box.x + Math.min(12, box.width / 2), box.y + Math.min(12, box.height / 2))
        await page.waitForTimeout(160)
      }
    }
  }

  // 2. Real keyboard Tab navigation scoped within the active workspace view
  await page.evaluate((vName) => {
    const selector =
      vName === '主对话+浏览器分栏'
        ? '.browser-panel'
        : vName === '主对话+产物抽屉'
          ? '.artifact-drawer'
          : '.workspace-main, .workspace-pane'
    const pane = document.querySelector(selector) || document.querySelector('.workspace-main, .workspace-pane')
    if (pane instanceof HTMLElement) {
      const prevTabIndex = pane.getAttribute('tabindex')
      pane.setAttribute('tabindex', '-1')
      pane.focus({ preventScroll: true })
      if (prevTabIndex === null) pane.removeAttribute('tabindex')
      else pane.setAttribute('tabindex', prevTabIndex)
    }
  }, viewName)
  await page.keyboard.press('Tab')
  const kbState = await page.evaluate(() => {
    const el = document.activeElement
    if (!el || el === document.body || !(el instanceof HTMLElement)) {
      return { ok: false, detail: 'Keyboard Tab did not focus any interactive element in active view' }
    }
    const owner =
      el.classList.contains('pill-checkbox-overlay') && el.closest('label')
        ? el.closest('label')
        : el
    const st = getComputedStyle(owner)
    const hasOutline = st.outlineStyle !== 'none' && parseFloat(st.outlineWidth || '0') >= 1.5
    const hasRingShadow = st.boxShadow && st.boxShadow !== 'none'
    const inPane = Boolean(el.closest('.workspace-main, .workspace-pane, .artifact-drawer, .browser-panel'))
    return {
      ok: Boolean((hasOutline || hasRingShadow) && inPane),
      target: el.tagName.toLowerCase() + (el.getAttribute('aria-label') ? `[${el.getAttribute('aria-label')}]` : ''),
      detail: `inPane=${inPane}, outline=${st.outlineStyle} ${st.outlineWidth}, boxShadow=${st.boxShadow}`,
    }
  })
  if (!kbState.ok) {
    issues.push({
      rule: 'missing-keyboard-focus-indicator',
      target: `${viewName}:${kbState.target || 'activeElement'}`,
      detail: kbState.detail,
    })
  }
  return issues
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

      const closeBrowser = page.getByRole('button', { exact: true, name: '关闭受控浏览器' })
      if (await closeBrowser.isVisible().catch(() => false)) {
        await closeBrowser.click()
      }
      const closeArtifact = page.getByRole('button', { exact: true, name: '关闭产物预览' })
      if (await closeArtifact.isVisible().catch(() => false)) {
        await closeArtifact.click()
      }

      for (const name of ['主对话', '委托与产物', '资料与记忆', '设置']) {
        const navBtn = page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name, exact: true })
        await navBtn.click()

        const expandAllMainDisclosures = async () => {
          for (let guard = 0; guard < 24; guard++) {
            const nextSum = page.locator('.workspace-main details:not([open]) > summary:visible').first()
            if (!(await nextSum.isVisible().catch(() => false))) break
            await nextSum.scrollIntoViewIfNeeded()
            await nextSum.click()
          }
        }

        if (name === '设置') {
          await page.getByLabel('模型名称', { exact: true }).waitFor({ timeout: 5000 })
          await expandAllMainDisclosures()
          await page.locator('#settings-embedding').scrollIntoViewIfNeeded().catch(() => {})
        }
        if (name === '委托与产物') {
          await page.getByRole('region', { exact: true, name: '产物库' }).waitFor({ timeout: 5000 })
          await expandAllMainDisclosures()
          const editBtn = page.locator('.agreement').getByRole('button', { name: '修改', exact: true }).first()
          if (await editBtn.isVisible().catch(() => false)) {
            await editBtn.click()
            await page.waitForTimeout(120)
            const editState = await scanCurrentPageHygiene(page, {
              view: '委托修改展开态',
              width,
              height,
              scheme,
            })
            editState.violations.push(...await checkFocusRingOnView(page, '委托修改展开态'))
            results.push(editState)
            for (const issue of editState.violations) allViolations.push({ ...issue, view: '委托修改展开态', width, scheme })
            const cancelEdit = page.locator('.agreement .revision-form').getByRole('button', { name: '取消', exact: true }).first()
            if (await cancelEdit.isVisible().catch(() => false)) await cancelEdit.click()
          }
        }
        if (name === '资料与记忆') {
          await page.getByLabel('记忆内容', { exact: true }).waitFor({ timeout: 5000 })
          await expandAllMainDisclosures()
        }
        if (name === '主对话') {
          await page.getByLabel('输入消息', { exact: true }).waitFor({ timeout: 5000 })
          await expandAllMainDisclosures()
          await page.evaluate(() => {
            const sc = document.querySelector('.conversation-scroll')
            if (sc) {
              sc.scrollTop = sc.scrollHeight > sc.clientHeight + 80 ? Math.min(120, sc.scrollHeight - sc.clientHeight) : sc.scrollHeight
            }
          })
        }
        await page.waitForTimeout(180)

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
          const hasArtifact = (await artifact.count()) > 0
          if (hasArtifact) {
            const label = await artifact.getAttribute('aria-label')
            await page.getByRole('button', { name: label, exact: true }).last().click()
            const drawer = page.getByRole('complementary', { name: '产物预览', exact: true })
            await drawer.waitFor()
            await page.waitForTimeout(180)
            await record('主对话+产物抽屉')
            if (width <= 1100) {
              await drawer.getByRole('button', { name: '关闭产物预览', exact: true }).click()
            }
          }
          const browser = page.getByRole('button', { name: '打开浏览器', exact: true }).last()
          if (await browser.isVisible().catch(() => false)) {
            await browser.scrollIntoViewIfNeeded()
            await browser.click()
            const panel = page.getByRole('complementary', { name: '受控浏览器', exact: true })
            await panel.waitFor()
            await page.waitForTimeout(180)
            await record('主对话+浏览器分栏')
            await panel.getByRole('button', { name: '关闭受控浏览器', exact: true }).click()
          }
          const openArtifactDrawer = page.getByRole('complementary', { name: '产物预览', exact: true })
          if (await openArtifactDrawer.isVisible().catch(() => false)) {
            await openArtifactDrawer.getByRole('button', { name: '关闭产物预览', exact: true }).click()
          }
          const thread = page.locator('.sidebar-thread-select').first()
          if (await thread.count()) {
            const toggle = page.getByRole('button', { name: '展开独立话题列表', exact: true })
            if (!(await thread.isVisible()) && (await toggle.isVisible().catch(() => false))) await toggle.click()
            const label = await thread.getAttribute('aria-label')
            await page.getByRole('button', { name: label, exact: true }).first().click()
            await page.locator('.topic-context-pill').first().waitFor({ timeout: 5000 })
            await page.waitForTimeout(120)
            await record('独立话题')
            if (width >= 900) {
              const row = page.locator('.sidebar-thread-row').first()
              await row.hover().catch(() => {})
              const renBtn = row.locator('button[aria-label^="重命名话题"]').first()
              if (await renBtn.isVisible().catch(() => false)) {
                await renBtn.click()
                await page.waitForTimeout(60)
                await record('侧栏重命名展开态')
                const cancelBtn = page.locator('form.thread-rename-form').getByRole('button', { name: '取消', exact: true })
                if (await cancelBtn.isVisible().catch(() => false)) {
                  await cancelBtn.click()
                }
                await page.locator('.sidebar-thread-select').first().waitFor({ timeout: 3000 })
              }
            }
            await page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name: '主对话', exact: true }).click()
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
