import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

export async function verifyImageChat(page, meta, assertInViewport, assertNoHorizontalOverflow) {
  if (process.platform !== 'darwin') {
    return { status: 'verified-unreachable', reason: '需要 macOS 本机图片缩放与识字' }
  }
  const seed = Number(process.env.AIDE_VERIFY_IMAGE_SEED ?? 836576960)
  assert.ok(Number.isSafeInteger(seed) && seed > 0 && seed < 0x80000000)
  let state = seed
  function draw(max) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 4294967296) * max)
  }

  const prompts = [
    '我上传了这个附件，你看不到吗？',
    '这里的编号是几？',
    '看一下这张图',
    '图里写的什么',
    '帮我读一下截图',
    '这是什么？',
  ]
  const actions = ['upload', 'paste', 'drop', 'remove', 'duplicate', 'upload']
  for (let i = actions.length - 1; i > 0; i--) {
    const next = draw(i + 1)
    const temp = actions[next]
    actions[next] = actions[i]
    actions[i] = temp
  }

  const viewports = [
    { width: 1280, height: 900 },
    { width: 768, height: 844 },
    { width: 390, height: 844 },
    { width: 360, height: 844 },
    { width: 320, height: 568 },
    { width: 1280, height: 844 },
  ]

  const results = []
  const picker = page.getByLabel('添加文件', { exact: true })
  const workspace = page.locator('.chat-workspace')
  const input = page.getByLabel('输入消息', { exact: true })
  const chip = page.getByRole('region', { exact: true, name: '本条消息的图片' })
  const api = meta.url + '/api/private/attachments'
  const save = () =>
    writeFileSync(
      join(meta.evidenceDir, 'image-chat.json'),
      JSON.stringify({ seed, results }, null, 2),
    )

  async function uploadViaPicker(file) {
    await picker.setInputFiles(file)
    await chip.getByText(file.name, { exact: true }).waitFor()
  }

  async function pasteImage(dataUrl, name) {
    await input.evaluate(
      async (el, { dataUrl, name }) => {
        const blob = await (await fetch(dataUrl)).blob()
        const dt = new DataTransfer()
        dt.items.add(new File([blob], name, { type: blob.type }))
        el.dispatchEvent(
          new ClipboardEvent('paste', {
            clipboardData: dt,
            bubbles: true,
            cancelable: true,
          }),
        )
      },
      { dataUrl, name },
    )
    await chip.getByText(name, { exact: true }).waitFor()
  }

  async function dropImage(dataUrl, name) {
    await workspace.evaluate(
      async (el, { dataUrl, name }) => {
        const blob = await (await fetch(dataUrl)).blob()
        const dt = new DataTransfer()
        dt.items.add(new File([blob], name, { type: blob.type }))
        el.dispatchEvent(
          new DragEvent('drop', {
            dataTransfer: dt,
            bubbles: true,
            cancelable: true,
          }),
        )
      },
      { dataUrl, name },
    )
    await chip.getByText(name, { exact: true }).waitFor()
  }

  async function renderSampleImage(row) {
    const dataUrl = await page.evaluate(({ width, height, size, dark, format, code }) => {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = dark ? '#172f27' : '#ffffff'
      ctx.fillRect(0, 0, width, height)
      ctx.fillStyle = dark ? '#ffffff' : '#142c25'
      ctx.font = 'bold ' + size + 'px sans-serif'
      ctx.fillText('会议编号   ' + code, 48, height * 0.45)
      ctx.font = '25px sans-serif'
      ctx.fillText('本周五下午三点  ·  二楼会议室', 48, height * 0.45 + 60)
      return canvas.toDataURL('image/' + format, 0.92)
    }, row)
    assert.ok(dataUrl.startsWith(`data:image/${row.format};base64,`))
    return dataUrl
  }

  async function assertChipReady(viewport) {
    await assertNoHorizontalOverflow(page, '截图提问')
    await assertInViewport(input, viewport, '附图输入框')
    await assertInViewport(chip, viewport, '随问截图')
    await page.waitForFunction(() => {
      const img = document.querySelector('.attached-image img[alt="所选图片预览"]')
      return Boolean(img && img.complete && img.naturalWidth > 0)
    })
    const controls = await chip.evaluate((el) => {
      const area = el.getBoundingClientRect()
      return [...el.querySelectorAll('button, select')].map((control) => {
        const box = control.getBoundingClientRect()
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
        return (
          box.left >= area.left - 1 &&
          box.right <= area.right + 1 &&
          box.top >= area.top - 1 &&
          box.bottom <= area.bottom + 1 &&
          Boolean(hit && control.contains(hit))
        )
      })
    })
    assert.deepEqual(controls, [true], `附图操作被遮挡，宽度 ${viewport.width}，种子 ${seed}`)
  }

  for (let i = 0; i < 6; i++) {
    const action = actions[i]
    const code = String(100000 + draw(900000))
    const question = prompts[draw(prompts.length)]
    const width = i === 0 ? 1418 : 720 + draw(900)
    const height = i === 0 ? 402 : 280 + draw(380)
    const size = 40 + draw(18)
    const dark = Boolean(draw(2))
    const format = ['png', 'jpeg', 'webp'][i % 3]
    const viewport = viewports[i]
    await page.setViewportSize(viewport)
    const row = {
      action,
      mode: 'vision',
      width,
      height,
      size,
      dark,
      format,
      viewport,
      question,
      code,
      passed: false,
    }
    results.push(row)
    save()

    const image = await renderSampleImage(row)
    const name = `不传文件名-${i}${viewport.width === 320 ? '合成测试长文件名'.repeat(12) : ''}.${format}`
    const file = {
      name,
      mimeType: 'image/' + format,
      buffer: Buffer.from(image.split(',')[1], 'base64'),
    }

    await input.fill(question)
    if (action === 'paste') {
      await pasteImage(image, file.name)
    } else if (action === 'drop') {
      await dropImage(image, file.name)
    } else {
      await uploadViaPicker(file)
    }

    if (action === 'duplicate') {
      await uploadViaPicker(file)
    }
    if (action === 'remove') {
      await chip.getByRole('button', { exact: true, name: '从消息移除图片' }).click()
      await chip.waitFor({ state: 'hidden' })
      await uploadViaPicker(file)
    }

    const files = await (await page.request.get(api)).json()
    assert.ok(files.some((f) => f.name === file.name))
    assert.equal(await input.inputValue(), question)
    await assertChipReady(viewport)

    if (viewport.width === 1280 || viewport.width === 390 || viewport.width === 320) {
      await page.screenshot({ path: join(meta.evidenceDir, `image-draft-${viewport.width}.png`) })
    }

    await input.press('Enter')
    const reply = page
      .getByRole('article')
      .last()
      .getByText(`截图里的编号是 ${code}。`, { exact: true })
    await reply.waitFor({ timeout: 18000 })
    await assertInViewport(reply, viewport, '截图回答')
    await chip.waitFor({ state: 'hidden' })

    const inlineThumb = page.getByRole('article').last().locator('.question img.turn-image-thumb')
    await inlineThumb.waitFor({ state: 'visible' })
    await page.waitForFunction(() => {
      const imgs = document.querySelectorAll('.chat-turn .question img.turn-image-thumb')
      const last = imgs[imgs.length - 1]
      return Boolean(last && last.complete && last.naturalWidth > 0)
    })

    if (viewport.width === 1280 || viewport.width === 390) {
      await page.screenshot({ path: join(meta.evidenceDir, `image-reply-${viewport.width}.png`) })
    }

    const latest = (await (await page.request.get(meta.url + '/api/private/chat/page')).json())
      .entries.at(-1).turn
    const matchedFile = files.find((f) => f.id === latest.image?.id)
    assert.ok(matchedFile && matchedFile.name === file.name)
    assert.equal(latest.image.mode, 'vision')
    assert.equal(latest.question, question)
    row.passed = true
    save()
  }

  // Automatic HTTP 400 -> macOS Vision OCR fallback sample on ocr-fallback-model
  const fallbackViewport = { width: 1280, height: 900 }
  await page.setViewportSize(fallbackViewport)
  const fallbackCode = String(100000 + draw(900000))
  const fallbackQuestion = '这张图里的会议编号是多少？'
  const fallbackRow = {
    action: 'ocr-fallback',
    mode: 'ocr-fallback',
    width: 1200,
    height: 360,
    size: 42,
    dark: false,
    format: 'png',
    viewport: fallbackViewport,
    question: fallbackQuestion,
    code: fallbackCode,
    passed: false,
  }
  results.push(fallbackRow)
  save()

  const currentModelInfo = await (await page.request.get(meta.url + '/api/private/model')).json()
  const reuseKey = currentModelInfo.base === meta.mockBaseB ? '' : 'verify-key-b'
  const switchRes = await page.request.post(meta.url + '/api/private/model', {
    headers: { origin: meta.url },
    data: { base: meta.mockBaseB, model: 'ocr-fallback-model', key: reuseKey },
  })
  assert.equal(switchRes.status(), 204, '切换到 ocr-fallback-model 失败')
  try {
    const fallbackImage = await renderSampleImage(fallbackRow)
    await input.fill(fallbackQuestion)
    await pasteImage(fallbackImage, '识字回退验证.png')
    await assertChipReady(fallbackViewport)
    await input.press('Enter')
    const fallbackReply = page
      .getByRole('article')
      .last()
      .getByText(`截图里的编号是 ${fallbackCode}。`, { exact: true })
    await fallbackReply.waitFor({ timeout: 18000 })
    await assertInViewport(fallbackReply, fallbackViewport, '无视觉模型回退识字回答')
    await chip.waitFor({ state: 'hidden' })
    fallbackRow.passed = true
    save()
  } finally {
    const restoreRes = await page.request.post(meta.url + '/api/private/model', {
      headers: { origin: meta.url },
      data: { base: meta.mockBaseB, model: 'verify-model-b', key: '' },
    })
    assert.equal(restoreRes.status(), 204, '恢复 verify-model-b 失败')
  }

  const rows = await verifyRows(
    page,
    meta,
    draw,
    uploadViaPicker,
    assertInViewport,
    assertNoHorizontalOverflow,
  )
  return {
    seed,
    count: results.length,
    passed: results.filter((r) => r.passed).length,
    ocrFallbackVerified: fallbackRow.passed,
    rows,
  }
}

async function verifyRows(
  page,
  meta,
  draw,
  upload,
  assertInViewport,
  assertNoHorizontalOverflow,
) {
  const viewport = { width: 390, height: 844 }
  await page.setViewportSize(viewport)
  const theme = page.locator('.app-topbar').getByRole('button', { name: '外观：自动', exact: true }).or(page.getByRole('button', { name: '外观：浅色', exact: true })).or(page.getByRole('button', { name: '外观：深色', exact: true }))
  for (let tries = 0; tries < 3; tries++) {
    const label = ((await theme.getAttribute('aria-label')) ?? '').trim()
    if (label === '外观：深色') break
    await theme.click()
  }
  await page.getByRole('button', { exact: true, name: '外观：深色' }).waitFor()

  const codes = new Set()
  while (codes.size < 28) codes.add(String(100000 + draw(900000)))
  const rows = [...codes].map((code, i) => [`R${101 + i}`, i % 2 ? '已确认' : '待确认', code])
  const targets = [rows[1 + draw(12)], rows[15 + draw(13)]]
  const proof = { targets, answers: [] }
  const save = () =>
    writeFileSync(join(meta.evidenceDir, 'image-rows.json'), JSON.stringify(proof, null, 2))
  save()

  const image = await page.evaluate((rows) => {
    const canvas = document.createElement('canvas')
    canvas.width = 1440
    canvas.height = 1110
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.fillStyle = '#122f27'
    ctx.font = '25px Menlo, monospace'
    const table = [['项目代号', '处理状态', '核对编号'], ...rows]
    table.forEach((row, i) =>
      row.forEach((cell, col) => ctx.fillText(cell, [44, 480, 1008][col], 37 * (i + 1))),
    )
    return canvas.toDataURL('image/png')
  }, rows)

  const file = {
    name: '不传文件名-清单.png',
    mimeType: 'image/png',
    buffer: Buffer.from(image.split(',')[1], 'base64'),
  }
  await upload(file)
  const chip = page.getByRole('region', { exact: true, name: '本条消息的图片' })
  const input = page.getByLabel('输入消息', { exact: true })
  await page.waitForFunction(() => {
    const img = document.querySelector('.attached-image img[alt="所选图片预览"]')
    return Boolean(img && img.complete && img.naturalWidth > 0)
  })
  await assertInViewport(chip, viewport, '清单附图预览')
  await assertInViewport(input, viewport, '清单输入框')
  await assertNoHorizontalOverflow(page, '清单预览')
  await page.screenshot({ path: join(meta.evidenceDir, 'image-rows-preview.png') })

  const small = { width: 320, height: 568 }
  await page.setViewportSize(small)
  const smallChipBox = await assertInViewport(chip, small, '窄屏深色清单附图')
  const inputBox = await assertInViewport(input, small, '窄屏附图期间的输入框')
  const inputClickable = await input.evaluate(
    (el, y) => el === document.elementFromPoint(el.getBoundingClientRect().left + 12, y),
    inputBox.y + inputBox.height - 4,
  )
  assert.ok(inputClickable, '窄屏附图遮挡输入框')
  proof.dark320 = { chipBox: smallChipBox, inputBox, inputClickable }
  save()
  await assertNoHorizontalOverflow(page, '窄屏清单预览')
  await page.screenshot({ path: join(meta.evidenceDir, 'image-rows-dark-320.png') })

  await theme.click()
  await page.getByRole('button', { exact: true, name: '外观：自动' }).waitFor()
  await page.setViewportSize(viewport)

  const firstQuestion = `请读出清单中 ${targets[0][0]} 的编号`
  for (const [i, [label, , code]] of targets.entries()) {
    const text = i ? `那 ${label} 呢？` : firstQuestion
    if (i) {
      await page.reload()
      await input.waitFor()
      assert.equal(await chip.count(), 0, '追问轮次不应重复挂载待发附图卡片')
    }
    await input.fill(text)
    assert.equal(await input.inputValue(), text)
    await input.press('Enter')
    const reply = page
      .getByRole('article')
      .filter({ hasText: text })
      .last()
      .getByText(`截图里的编号是 ${code}。`, { exact: true })
    await reply.waitFor({ timeout: 18000 })
    await assertInViewport(reply, viewport, '指定行回答')
    proof.answers.push(await reply.innerText())
    save()
  }

  await page.screenshot({ path: join(meta.evidenceDir, 'image-rows-followup.png') })
  await input.fill('这次不附清单')
  await input.press('Enter')
  await assertInViewport(
    page.getByText('本次未新附图片，历史附图仍可见。', { exact: true }).last(),
    viewport,
    '无新附图多轮历史可见回答',
  )

  const history = await (await page.request.get(meta.url + '/api/private/chat/page')).json()
  const [first, second, last] = history.entries.slice(-3).map((entry) => entry.turn)
  assert.ok(first.image?.id)
  assert.equal(first.image.mode, 'vision')
  assert.equal(second.image, undefined)
  assert.equal(last.image, undefined)
  return { answered: proof.answers.length, multiTurnWithoutReattach: true, plain: true }
}
