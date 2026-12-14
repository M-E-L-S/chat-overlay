/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { once } = require('node:events')
const { app, BrowserWindow, safeStorage, session } = require('electron')
const { WebSocketServer } = require('ws')

app.commandLine.appendSwitch('host-resolver-rules', 'MAP localhost 127.0.0.1')

const origin = 'https://chat.laplace.live'
const home = origin + '/'
const dashboard = origin + '/dashboard/123,456?fixture=private'
const profile = path.resolve('.cache/official-chat-test')
fs.mkdirSync(profile, { recursive: true })
app.setPath('userData', profile)
app.setPath('sessionData', profile)
app.on('window-all-closed', () => {})
const savedFile = path.join(profile, 'official-chat-dashboard.bin')
fs.rmSync(savedFile, { force: true })

async function waitForPage(window, expected) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (window.webContents.getURL() === expected && !window.webContents.isLoadingMainFrame()) return
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  throw new Error('Official window did not load the expected test page')
}

app.whenReady().then(async () => {
  let official
  const bridge = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const otherPort = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  try {
    await Promise.all([once(bridge, 'listening'), once(otherPort, 'listening')])
    const webSession = session.fromPartition('persist:laplace-chat')
    webSession.protocol.handle('https', request => {
      if (new URL(request.url).origin !== origin) return new Response(null, { status: 404 })
      return new Response(
        `<a id="room" target="_blank" href="${dashboard}">Open dashboard</a>
         <a id="external" href="https://example.com/">Leave this origin</a>`,
        { headers: { 'Content-Type': 'text/html' } },
      )
    })
    const { build } = await import('vite')
    await build({
      configFile: false,
      logLevel: 'error',
      build: {
        ssr: path.resolve('src/official-chat.ts'),
        outDir: profile,
        emptyOutDir: false,
        rolldownOptions: {
          external: ['electron'],
          output: { format: 'cjs', entryFileNames: 'official-chat.cjs' },
        },
      },
    })
    const { startOfficialChat } = require(path.join(profile, 'official-chat.cjs'))
    official = startOfficialChat(profile, bridge.address().port)
    const window = BrowserWindow.getAllWindows()[0]
    await waitForPage(window, home)
    assert.ok(window.isVisible())
    assert.notEqual(window.webContents.session, session.defaultSession)
    assert.equal(window.webContents.getLastWebPreferences().sandbox, true)
    assert.equal(await window.webContents.executeJavaScript('typeof window.electronAPI'), 'undefined')
    await window.webContents.executeJavaScript('document.querySelector("#room").click()')
    await waitForPage(window, dashboard)
    assert.equal(BrowserWindow.getAllWindows().length, 1)
    const encrypted = fs.readFileSync(savedFile)
    assert.equal(safeStorage.decryptString(encrypted), dashboard)
    assert.equal(encrypted.includes(dashboard), false)

    await window.webContents.executeJavaScript('document.querySelector("#external").click()')
    await waitForPage(window, dashboard)
    window.close()
    assert.equal(window.isVisible(), false)

    function connect(host, port) {
      const url = `ws://${host}:${port}/`
      return window.webContents.executeJavaScript(`new Promise(resolve => {
        const ws = new WebSocket(${JSON.stringify(url)});
        ws.onopen = () => { ws.close(); resolve(true); };
        ws.onerror = () => resolve(false);
      })`)
    }
    for (const host of ['localhost', '127.0.0.1']) {
      const connected = once(bridge, 'connection')
      assert.equal(await connect(host, bridge.address().port), true, `${host} should reach the bridge`)
      const [, request] = await connected
      assert.equal(request.headers.origin, origin)
      assert.equal(await connect(host, otherPort.address().port), false, `other ${host} ports are blocked`)
    }
    official.show()
    assert.ok(window.isVisible())
    official.destroy()
    official = startOfficialChat(profile, bridge.address().port)
    const restored = BrowserWindow.getAllWindows()[0]
    await waitForPage(restored, dashboard)
    assert.equal(restored.isVisible(), false)
    console.log('Official dashboard passed: room selection, isolated session, encrypted restore and hidden bridge connection')
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  } finally {
    official?.destroy()
    for (const client of bridge.clients) client.terminate()
    bridge.close()
    otherPort.close()
    app.exit(process.exitCode ?? 0)
  }
})
setTimeout(() => app.exit(1), 20000).unref()
