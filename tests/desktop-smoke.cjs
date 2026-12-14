/* eslint-disable @typescript-eslint/no-require-imports */
// -r requires CommonJS. Run only with the development Electron binary.
const { app, BrowserWindow, dialog, session } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { once } = require('node:events')

const work = path.resolve('.cache/qa')
fs.mkdirSync(work, { recursive: true })
const errors = []
dialog.showErrorBox = (title, message) => { errors.push(`${title}: ${message}`); app.quit() }
app.on('browser-window-created', (_event, win) => {
  win.hide()
  win.webContents.on('console-message', event => {
    if (event.level === 'error') errors.push(event.message)
  })
})
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let stage = 'start'
let passed = false
app.on('will-quit', () => { if (!passed) app.exit(1) })
app.whenReady().then(async () => {
  try {
    session.fromPartition('persist:laplace-chat').protocol.handle('https', () =>
      new Response('<title>Test dashboard</title>', { headers: { 'Content-Type': 'text/html' } }))
    let win
    stage = 'wait for renderer'
    for (let i = 0; i < 100; i++) {
      win = BrowserWindow.getAllWindows().find(candidate =>
        candidate.webContents.getURL().startsWith('file:') && !candidate.webContents.getURL().includes('sensor=1'))
      if (win && !win.webContents.isLoading() && await win.webContents.executeJavaScript('!!document.getElementById("title-bar")')) break
      await sleep(100)
    }
    assert.ok(win, 'main window did not start')
    const page = win.webContents
    assert.equal(await page.executeJavaScript('!!document.getElementById("title-bar")'), true)
    stage = 'read managed connection'
    const bridge = await page.executeJavaScript('window.electronAPI.getManagedBridge()')
    assert.equal(bridge.host, '127.0.0.1')
    assert.ok(Number(bridge.port) > 0)
    stage = 'verify credential storage'
    assert.equal(await page.executeJavaScript('JSON.parse(localStorage.getItem("overlay-settings"))?.state.serverBridgeAuthToken ?? ""'), '')
    assert.equal(page.getLastWebPreferences().sandbox, true)
    assert.equal(page.getLastWebPreferences().nodeIntegration, false)
    stage = 'send fixture events from official chat'
    const official = BrowserWindow.getAllWindows().find(candidate =>
      candidate.webContents.session === session.fromPartition('persist:laplace-chat'))
    assert.ok(official, 'official window did not start')
    for (let i = 0; i < 100 && official.webContents.isLoading(); i++) await sleep(50)
    const { buildPreviewEvents } = await require('jiti').createJiti(__filename).import('../src/dev/preview-events.ts')
    const events = buildPreviewEvents()
    const display = await page.executeJavaScript(`JSON.parse(localStorage.getItem("overlay-settings"))?.state ?? {
      showInteractionEvents: true, showGiftFree: false, showEntryEffect: false,
    }`)
    const expectedRows = events.filter(event => {
      if (event.type === 'interaction' || event.type === 'like-click') return display.showInteractionEvents
      if (event.type === 'entry-effect') return display.showEntryEffect
      if (event.type === 'gift' && event.coinType === 'silver') return display.showGiftFree
      return true
    }).length
    await official.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const producer = new WebSocket(${JSON.stringify(`ws://localhost:${bridge.port}`)}, ['laplace-event-bridge-role-server', ${JSON.stringify(bridge.token)}]);
      producer.onerror = () => reject(new Error('Official chat could not connect to the localhost bridge'));
      producer.onopen = () => {
        for (const event of ${JSON.stringify(events)}) producer.send(JSON.stringify(event));
        resolve();
      };
    })`)
    await sleep(1500)
    const rows = await page.executeJavaScript('document.querySelectorAll("[data-slot=event]").length')
    assert.equal(rows, expectedRows)
    assert.equal(await page.executeJavaScript('typeof window.require'), 'undefined')
    // An invalid IPC value must not affect the native window.
    stage = 'verify IPC and window controls'
    const pinned = win.isAlwaysOnTop()
    await page.executeJavaScript('window.electronAPI.setAlwaysOnTop("true")')
    await sleep(100)
    assert.equal(win.isAlwaysOnTop(), pinned)
    await page.executeJavaScript('window.electronAPI.setAlwaysOnTop(true)')
    await sleep(100)
    assert.equal(win.isAlwaysOnTop(), true)
    await page.executeJavaScript('window.electronAPI.setAlwaysOnTop(false)')
    await page.executeJavaScript('window.electronAPI.setClickThrough(true)')
    await sleep(100)
    await page.executeJavaScript('window.electronAPI.setClickThrough(false)')
    const image = await page.capturePage()
    fs.writeFileSync(path.join(work, 'overlay.png'), image.toPNG())
    stage = 'open settings'
    await page.executeJavaScript('document.getElementById("settings-btn").dispatchEvent(new PointerEvent("pointerdown", {bubbles:true, button:0, pointerType:"mouse"}))')
    await sleep(100)
    await page.executeJavaScript('[...document.querySelectorAll("[role=menuitem]")].find(e => e.textContent.includes("Settings")).click()')
    await sleep(200)
    assert.equal(await page.executeJavaScript('!!document.querySelector("[role=dialog]")'), true)
    assert.equal(await page.executeJavaScript('document.getElementById("server-host").readOnly'), true)
    assert.equal(await page.executeJavaScript('document.getElementById("server-port").value'), bridge.port)
    assert.ok(await page.executeJavaScript(`[...document.querySelectorAll('[role=dialog] code')].some(node =>
      node.textContent === ${JSON.stringify(`ws://${bridge.host}:${bridge.port}`)})`))
    fs.writeFileSync(path.join(work, 'settings.png'), (await page.capturePage()).toPNG())
    await page.executeJavaScript('document.getElementById("server-host").scrollIntoView({block:"center"})')
    await sleep(200)
    fs.writeFileSync(path.join(work, 'bridge-settings.png'), (await page.capturePage()).toPNG())
    // CSP and session filtering must prevent an off-domain request.
    assert.equal(await page.executeJavaScript('fetch("https://example.com/security-smoke").then(()=>false,()=>true)'), true)
    // The renderer may connect only to its own bridge, even on loopback.
    let unexpectedRequests = 0
    const otherPort = http.createServer((_request, response) => {
      unexpectedRequests++
      response.writeHead(200, { 'Access-Control-Allow-Origin': '*' }).end()
    })
    otherPort.listen(0, '127.0.0.1')
    await once(otherPort, 'listening')
    try {
      const otherUrl = `http://127.0.0.1:${otherPort.address().port}/info`
      assert.equal(await page.executeJavaScript(`fetch(${JSON.stringify(otherUrl)}).then(()=>false,()=>true)`), true)
      assert.equal(unexpectedRequests, 0)
    } finally {
      otherPort.close()
    }
    // The refusal above is intentional, not a regression.
    const unexpected = errors.filter(message => !/example\.com|Content Security Policy|Refused to connect|violates.*policy|ERR_BLOCKED_BY_CLIENT/i.test(message))
    assert.deepEqual(unexpected, [])
    fs.writeFileSync(path.join(work, 'desktop-result.json'), JSON.stringify({ rows, sandbox: true, settings: true, externalRequestBlocked: true, errors: unexpected }, null, 2))
    console.log('Desktop smoke passed: 29 original fixtures, managed connection, settings, IPC and CSP')
    passed = true
    win.close()
  } catch (error) {
    console.error('Desktop smoke failed:', stage, error, errors)
    fs.writeFileSync(path.join(work, 'desktop-result.json'), JSON.stringify({ stage, error: String(error), errors }, null, 2))
    process.exitCode = 1
    app.quit()
  }
})
setTimeout(() => { console.error('Desktop smoke timeout', errors); app.quit() }, 30000).unref()
