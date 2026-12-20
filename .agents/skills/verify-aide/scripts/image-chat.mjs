import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'

export async function verifyImageChat(page, meta, assertInViewport, assertNoHorizontalOverflow) {
  if (process.platform !== 'darwin') return { status: 'verified-unreachable', reason: '需要 macOS 本机识字' }
  const seed = Number(process.env.AIDE_VERIFY_IMAGE_SEED ?? randomInt(1, 0x7fffffff))
  assert.ok(Number.isSafeInteger(seed) && seed > 0 && seed < 0x80000000)
  let state = seed
  function draw(max) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor(state / 4294967296 * max)
  }
  const prompts = ['我上传了这个附件，你看不到吗？', '这里的编号是几？', '看一下这张图', '图里写的什么', '帮我读一下截图', '这是什么？']
  const actions = ['upload', 'paste', 'again', 'remove', 'duplicate', 'preview']
  for (let i = actions.length - 1; i > 0; i--) {
    const next = draw(i + 1)
    const temp = actions[next]
    actions[next] = actions[i]
    actions[i] = temp
  }
  const results = []
  const toggle = page.getByRole('button', { name: '附件', exact: true })
  const tray = page.getByRole('region', { name: '本机附件' })
  const input = page.getByLabel('输入消息')
  const chip = page.getByRole('region', { name: '本条消息的图片' })
  const api = meta.url + '/api/private/attachments'
  async function upload(file) {
    await toggle.click()
    await tray.getByLabel('选择图片或视频').setInputFiles(file)
    await chip.waitFor()
    await tray.waitFor({ state: 'hidden' })
  }
  for (let i = 0; i < 12; i++) {
    const action = actions[i % actions.length]
    const code = String(100000 + draw(900000))
    const question = prompts[draw(prompts.length)]
    const width = i === 0 ? 1418 : 720 + draw(900)
    const height = i === 0 ? 402 : 280 + draw(380)
    const size = 22 + draw(36)
    const dark = Boolean(draw(2))
    const format = ['png', 'jpeg', 'webp'][(i + Math.floor(i / actions.length)) % 3]
    const viewport = i === 6 ? { width: 320, height: 568 } : { width: [1280, 390, 360, 768][i % 4], height: 844 }
    await page.setViewportSize(viewport)
    const row = { action, width, height, size, dark, format, viewport, question, code, passed: false }
    results.push(row)
    const save = () => writeFileSync(join(meta.evidenceDir, 'image-chat.json'), JSON.stringify({ seed, results }, null, 2))
    save()
    const image = await page.evaluate(({ width, height, size, dark, format, code }) => {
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
    assert.ok(image.startsWith(`data:image/${format};base64,`))
    const name = `不传文件名-${i}${i === 6 ? '合成测试长文件名'.repeat(12) : ''}.${format}`
    const file = { name, mimeType: 'image/' + format, buffer: Buffer.from(image.split(',')[1], 'base64') }
    await input.fill(question)
    if (action === 'paste') {
      await input.evaluate(async (el, { image, name }) => {
        const blob = await (await fetch(image)).blob()
        const data = new DataTransfer()
        data.items.add(new File([blob], name, { type: blob.type }))
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
      }, { image, name: file.name })
      await chip.waitFor()
    } else await upload(file)
    if (action === 'duplicate') await upload(file)
    if (action === 'again' || action === 'remove') {
      await chip.getByRole('button', { name: '从消息移除图片' }).click()
      await chip.waitFor({ state: 'hidden' })
      if (action === 'again') {
        await page.reload()
        await input.fill(question)
      }
      await toggle.click()
      const item = tray.locator('.attachment-row').filter({ hasText: file.name })
      await item.getByRole('button', { name: '附到消息' }).click()
      await chip.waitFor()
    }
    const files = await (await page.request.get(api)).json()
    assert.equal(files.filter((f) => f.name === file.name).length, 1)
    assert.equal(await input.inputValue(), question)
    assert.equal(await chip.getByLabel('图片发送方式').inputValue(), 'text')
    await assertNoHorizontalOverflow(page, '截图提问')
    await assertInViewport(input, viewport, '附图输入框')
    await assertInViewport(chip, viewport, '随问截图')
    await page.waitForFunction(() => document.querySelector('.attached-image img')?.naturalWidth > 0)
    const controls = await chip.evaluate((el) => {
      const area = el.getBoundingClientRect()
      return [...el.querySelectorAll('button, select')].map((control) => {
        const box = control.getBoundingClientRect()
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
        return box.left >= area.left && box.right <= area.right && box.top >= area.top && box.bottom <= area.bottom && control.contains(hit)
      })
    })
    assert.deepEqual(controls, [true, true, true], `附图操作被遮挡，宽度 ${viewport.width}，种子 ${seed}`)
    if (action === 'preview') {
      await chip.getByRole('button', { name: '预览文字' }).click()
      await chip.getByText(new RegExp(code)).waitFor({ timeout: 15000 })
      await chip.getByRole('button', { name: '收起文字' }).click()
    }
    if (i < 2 || i === 6) await page.screenshot({ path: join(meta.evidenceDir, `image-draft-${viewport.width}.png`) })
    await input.press('Enter')
    const reply = page.getByText(`截图里的编号是 ${code}。`, { exact: true }).last()
    await reply.waitFor({ timeout: 18000 })
    await assertInViewport(reply, viewport, '截图回答')
    await chip.waitFor({ state: 'hidden' })
    if (i < 2) await page.screenshot({ path: join(meta.evidenceDir, `image-reply-${viewport.width}.png`) })
    const latest = (await (await page.request.get(meta.url + '/api/private/chat/page')).json()).entries.at(-1).turn
    assert.equal(latest.image.id, files.find((f) => f.name === file.name).id)
    assert.equal(latest.question, question)
    row.passed = true
    save()
  }
  const rows = await verifyRows(page, meta, draw, upload, assertInViewport, assertNoHorizontalOverflow)
  return { seed, count: results.length, passed: results.filter((r) => r.passed).length, rows }
}

async function verifyRows(page, meta, draw, upload, assertInViewport, assertNoHorizontalOverflow) {
  const viewport = { width: 390, height: 844 }
  await page.setViewportSize(viewport)
  const theme = page.getByRole('button', { name: /^外观：/ })
  await theme.click()
  await theme.click()
  await page.getByRole('button', { name: '外观：深色' }).waitFor()
  const codes = new Set()
  while (codes.size < 28) codes.add(String(100000 + draw(900000)))
  const rows = [...codes].map((code, i) => [`R${101 + i}`, i % 2 ? '已确认' : '待确认', code])
  const targets = [rows[1 + draw(12)], rows[15 + draw(13)]]
  const proof = { targets, answers: [] }
  const save = () => writeFileSync(join(meta.evidenceDir, 'image-rows.json'), JSON.stringify(proof, null, 2))
  save()
  const image = await page.evaluate((rows) => {
    const canvas = document.createElement('canvas')
    canvas.width = 1440
    canvas.height = 960
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.fillStyle = '#122f27'
    ctx.font = '14px sans-serif'
    const table = [['项目代号', '处理状态', '核对编号'], ...rows]
    table.forEach((row, i) => row.forEach((cell, col) => ctx.fillText(cell, [40, 475, 1008][col], 31 * (i + 1))))
    return canvas.toDataURL()
  }, rows)
  const file = { name: '不传文件名-清单.png', mimeType: 'image/png', buffer: Buffer.from(image.split(',')[1], 'base64') }
  await upload(file)
  const chip = page.getByRole('region', { name: '本条消息的图片' })
  const input = page.getByLabel('输入消息')
  await chip.getByRole('button', { name: '预览文字' }).click()
  await chip.getByText(/核对编号/).waitFor({ timeout: 18000 })
  const preview = await chip.locator('.attached-text').innerText()
  proof.preview = preview.split('\n')
  save()
  for (const [label, status, code] of targets) {
    const lines = proof.preview.filter((line) => line.includes(label))
    assert.deepEqual(lines.map((line) => line.replace(/\s/g, '')), [label + status + code])
  }
  await assertInViewport(input, viewport, '清单输入框')
  await assertNoHorizontalOverflow(page, '清单预览')
  await page.screenshot({ path: join(meta.evidenceDir, 'image-rows-preview.png') })
  const small = { width: 320, height: 568 }
  await page.setViewportSize(small)
  proof.darkPreview = await chip.locator('.attached-text').evaluate((el) => {
    el.scrollTop = el.scrollHeight
    const box = el.getBoundingClientRect()
    const hit = document.elementFromPoint(box.left + 8, box.bottom - 8)
    return { top: box.top, bottom: box.bottom, moved: el.scrollTop, visible: el.contains(hit) }
  })
  save()
  await page.screenshot({ path: join(meta.evidenceDir, 'image-rows-dark-320.png') })
  assert.ok(proof.darkPreview.moved > 0 && proof.darkPreview.visible, '窄屏预览末行被遮挡')
  const inputBox = await assertInViewport(input, small, '窄屏预览期间的输入框')
  assert.ok(await input.evaluate((el, y) => el === document.elementFromPoint(el.getBoundingClientRect().left + 12, y), inputBox.y + inputBox.height - 4), '预览遮挡输入框')
  await assertNoHorizontalOverflow(page, '窄屏清单预览')
  await theme.click()
  await page.setViewportSize(viewport)
  await chip.getByRole('button', { name: '收起文字' }).click()
  const question = `请读出清单中 ${targets[0][0]} 的编号`
  for (const [i, [label, , code]] of targets.entries()) {
    const text = i ? `那 ${label} 呢？` : question
    if (i) await page.reload()
    await input.fill(text)
    if (i) {
      const first = page.getByRole('article').filter({ hasText: question })
      await first.getByRole('button', { name: /再次附上/ }).click()
    }
    assert.equal(await input.inputValue(), text)
    assert.equal(await chip.getByLabel('图片发送方式').inputValue(), 'text')
    await input.press('Enter')
    const reply = page.getByRole('article').filter({ hasText: text }).getByText(`截图里的编号是 ${code}。`, { exact: true })
    await reply.waitFor({ timeout: 18000 })
    await assertInViewport(reply, viewport, '指定行回答')
    proof.answers.push(await reply.innerText())
    save()
  }
  await page.screenshot({ path: join(meta.evidenceDir, 'image-rows-followup.png') })
  await input.fill('这次不附清单')
  await input.press('Enter')
  await assertInViewport(page.getByText('本次没有清单。', { exact: true }), viewport, '无图回答')
  const history = await (await page.request.get(meta.url + '/api/private/chat/page')).json()
  const [first, second, last] = history.entries.slice(-3).map((entry) => entry.turn)
  assert.ok(first.image?.id)
  assert.deepEqual(second.image, first.image)
  assert.equal(last.image, undefined)
  return { answered: proof.answers.length, sameImage: true, plain: true }
}
