import { chromium, type Page } from 'playwright'
import assert from 'node:assert/strict'
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
})
const errors: string[] = []
const origin = 'http://127.0.0.1:3000'
function watch(page: Page) {
  page.setDefaultTimeout(8000)
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  page.on('response', (r) => {
    if (r.status() >= 400) errors.push(r.status() + ' ' + new URL(r.url()).pathname)
  })
}
const page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
page.context().on('page', watch)
watch(page)
const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
try {
  const response = await page.request.get(origin + '/api/workspace')
  assert.equal((await response.json()).local, true, 'Browser smoke requires local simulator')
  await page.goto(origin)
  await page.locator('.stay').first().waitFor()
  await page.screenshot({ path: '/tmp/guestfrom-calendar.png' })
  await page.keyboard.press('Meta+k')
  await page.getByPlaceholder('Find units, guests or actions…').fill('Marina')
  await page.locator('.drawer .list').first().waitFor()
  await page.keyboard.press('Escape')
  const next = page.getByRole('button', { name: 'Next week' })
  for (let i = 0; i < 6; i++) {
    await next.click()
    await page.waitForTimeout(80)
  }
  const cells = page.locator('.unitrow').first().locator('.cell')
  const box = await page.locator('.tape').boundingBox()
  assert(box)
  const x = box.x + 222 + 136,
    y = box.y + 72 + 39 + 30
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 182, y, { steps: 15 })
  await page.mouse.up()
  const dialog = page.getByRole('dialog')
  await dialog.waitFor()
  const start = await dialog.locator('[name=start]').inputValue(),
    end = await dialog.locator('[name=end]').inputValue()
  assert.equal(Date.parse(end) - Date.parse(start), 3 * 86400000)
  const price = dialog.locator('[name=price]')
  const original = await price.inputValue()
  await price.fill('247')
  await click('Save changes')
  await dialog.waitFor({ state: 'hidden' })
  await cells.filter({ hasText: '$247' }).first().waitFor()
  await page.mouse.click(x, y)
  await dialog.locator('[name=price]').fill(original)
  await click('Save changes')
  await dialog.waitFor({ state: 'hidden' })
  await page.mouse.click(x, y)
  await click('Book')
  await page.locator('[name=guest]').fill('Playwright Guest')
  await click('Create booking')
  await dialog.waitFor({ state: 'hidden' })
  await page.locator('.stay').filter({ hasText: 'Playwright' }).click()
  page.once('dialog', (dlg) => dlg.accept())
  await click('Cancel reservation')
  await dialog.waitFor({ state: 'hidden' })
  await page.mouse.click(x, y)
  await page.locator('.drawer .seg').getByText('Block dates').click()
  await page.locator('.drawer .primary').click()
  await dialog.waitFor({ state: 'hidden' })
  await page.locator('.stay.gray').first().click()
  await click('Unblock dates')
  await dialog.waitFor({ state: 'hidden' })
  await page.locator('nav').getByText('Inbox').click()
  await page.locator('.chat').waitFor()
  await click('Luggage')
  assert.match(await page.locator('textarea').inputValue(), /luggage/)
  await page.screenshot({ path: '/tmp/guestfrom-inbox.png' })
  await page.locator('nav').getByText('Reservations').click()
  await click('Arrivals')
  await page.locator('nav').getByText('Properties & Rates').click()
  await page.locator('.cards').waitFor()
  await page.locator('nav').getByText('Channels').click()
  await click('Connect channel')
  const popup = page.waitForEvent('popup')
  await page.locator('.drawer .list').first().click()
  const consent = await popup
  await consent.getByText('Allow access').click()
  await page.getByText('Go live').waitFor()
  assert.equal(
    await dialog.locator('select').count(),
    (await page.request.get(origin + '/api/workspace').then((r) => r.json())).units.length,
  )
  await click('Go live')
  await dialog.waitFor({ state: 'hidden' })
  await page.setViewportSize({ width: 390, height: 844 })
  await click('Menu')
  await page.locator('nav').getByText('Calendar').click()
  await page.locator('.mobile .list').first().waitFor()
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  await page.screenshot({ path: '/tmp/guestfrom-mobile.png' })
  await click('Menu')
  await page.locator('nav').getByText('Inbox').click()
  await page.locator('.conversation').first().click()
  await page.locator('textarea').waitFor()
  assert.deepEqual(errors, [])
  console.log(
    'Desktop, mobile, range edits, booking, block, navigation, inbox and local OAuth review passed. No runtime errors.',
  )
} catch (e) {
  console.error(
    errors,
    await page
      .locator('body')
      .innerText()
      .then((t) => t.slice(-300)),
  )
  await page.screenshot({ path: '/tmp/guestfrom-error.png' })
  throw e
} finally {
  await browser.close()
}
