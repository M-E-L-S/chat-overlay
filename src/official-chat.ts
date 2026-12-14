import fs from 'node:fs'
import { isIP } from 'node:net'
import path from 'node:path'
import { BrowserWindow, Menu, safeStorage, session } from 'electron'

import { PRODUCER_ORIGIN } from './bridge-gateway'

const HOME_URL = PRODUCER_ORIGIN + '/'

function officialUrl(value: string): URL | undefined {
  try {
    const url = new URL(value)
    if (url.origin === PRODUCER_ORIGIN && !url.username && !url.password) return url
  } catch { /* Invalid navigations are denied. */ }
}

function dashboardUrl(value: string): string | undefined {
  const url = officialUrl(value)
  if (url && /^\/dashboard\/[^/]+\/?$/.test(url.pathname)) return url.href
}

export function startOfficialChat(runtimeDir: string, bridgePort: number) {
  const savedFile = path.join(runtimeDir, 'official-chat-dashboard.bin')
  let savedDashboard: string | undefined
  try {
    savedDashboard = dashboardUrl(safeStorage.decryptString(fs.readFileSync(savedFile)))
  } catch { /* First launch or an unreadable saved dashboard. */ }

  const webSession = session.fromPartition('persist:laplace-chat')
  webSession.setPermissionCheckHandler(() => false)
  webSession.setPermissionRequestHandler((_contents, _permission, reply) => reply(false))
  webSession.on('will-download', event => event.preventDefault())
  webSession.webRequest.onBeforeRequest(({ url }, reply) => {
    const target = new URL(url)
    // The website can use public services and only its own local Event Bridge.
    const hostname = target.hostname.replace(/\.$/, '')
    const isLocal = hostname === 'localhost' || hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') || !!isIP(hostname.replace(/^\[|\]$/g, ''))
    const isBridge = target.protocol === 'ws:' &&
      (target.hostname === '127.0.0.1' || target.hostname === 'localhost') &&
      target.port === String(bridgePort) && !target.username && !target.password
    reply({ cancel: target.protocol === 'file:' || (isLocal && !isBridge) })
  })

  const window = new BrowserWindow({
    width: 1100,
    height: 780,
    minWidth: 640,
    minHeight: 480,
    show: false,
    webPreferences: {
      session: webSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false,
    },
  })
  const page = window.webContents
  let requestedUrl = savedDashboard ?? HOME_URL
  let loadFailed = false
  const open = (url: string) => {
    requestedUrl = url
    loadFailed = false
    void page.loadURL(url).catch(() => {})
  }
  const rememberDashboard = (url: string) => {
    const dashboard = dashboardUrl(url)
    if (!dashboard || savedDashboard === dashboard) return
    try {
      // Generated links can contain private Login Sync settings.
      fs.writeFileSync(savedFile + '.tmp', safeStorage.encryptString(dashboard), { mode: 0o600 })
      fs.renameSync(savedFile + '.tmp', savedFile)
      savedDashboard = dashboard
    } catch { /* Keep the current session usable if local storage is unavailable. */ }
  }

  page.setWindowOpenHandler(({ url }) => {
    const dashboard = dashboardUrl(url)
    if (dashboard) open(dashboard)
    return { action: 'deny' }
  })
  page.on('will-navigate', (event, url) => {
    if (!officialUrl(url)) event.preventDefault()
  })
  page.on('will-redirect', (event, url) => {
    if (!officialUrl(url)) event.preventDefault()
  })
  page.on('will-attach-webview', event => event.preventDefault())
  page.on('did-navigate', (_event, url) => rememberDashboard(url))
  page.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame) rememberDashboard(url)
  })
  page.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
    if (isMainFrame && code !== -3 && officialUrl(url)) {
      requestedUrl = url
      loadFailed = true
    }
  })
  window.setMenu(Menu.buildFromTemplate([{
    label: '直播间',
    submenu: [
      { label: '选择直播间…', click: () => open(HOME_URL) },
      { label: '重新加载', accelerator: 'Ctrl+R', click: () => open(officialUrl(page.getURL())?.href ?? requestedUrl) },
    ],
  }]))
  window.on('close', event => {
    event.preventDefault()
    window.hide()
  })

  open(requestedUrl)
  if (!savedDashboard) window.show()

  return {
    show() {
      if (loadFailed) open(requestedUrl)
      if (window.isMinimized()) window.restore()
      window.show()
      window.focus()
    },
    destroy() {
      window.destroy()
    },
  }
}
