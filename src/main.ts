import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, safeStorage, session, shell, type IpcMainEvent } from 'electron'
import { startManagedBridge } from './bridge-process'
import { isAppPage, secureSession, secureWindow } from './desktop-security'
import { startOfficialChat } from './official-chat'
import { isExternalURL } from './security-policy'

const bridgeManaged = process.platform === 'win32' && process.env.CHAT_OVERLAY_MANAGED_BRIDGE !== '0'
if (bridgeManaged) {
  // Match the gateway's IPv4 listener even when the port has a separate IPv6 listener.
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP localhost 127.0.0.1')
}

// All settings, Chromium state and crash data stay beside this portable build.
const runtimeDir = app.isPackaged ? path.join(path.dirname(process.execPath), 'runtime') : path.resolve('..', 'runtime')
fs.mkdirSync(runtimeDir, { recursive: true })
app.setPath('userData', runtimeDir)
app.setPath('sessionData', runtimeDir)
app.setPath('crashDumps', path.join(runtimeDir, 'crashes'))
app.setAppLogsPath(path.join(runtimeDir, 'logs'))
if (!app.requestSingleInstanceLock()) app.exit(0)

const rendererFile = path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`)
const devURL = MAIN_WINDOW_VITE_DEV_SERVER_URL || undefined
let managedBridge: Awaited<ReturnType<typeof startManagedBridge>> | undefined
let officialChat: ReturnType<typeof startOfficialChat> | undefined
let bridgeToken = ''
let quitting = false

function loadBridgeToken(): string {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统凭据加密不可用，未以明文保存桥接令牌。')
  const file = path.join(runtimeDir, 'bridge-token.bin')
  if (fs.existsSync(file)) {
    const value = safeStorage.decryptString(fs.readFileSync(file))
    if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('桥接令牌文件无效。')
    return value
  }
  const value = randomBytes(32).toString('base64url')
  fs.writeFileSync(file, safeStorage.encryptString(value), { mode: 0o600, flag: 'wx' })
  return value
}

const OZONE_PLATFORM_SWITCH = '--ozone-platform='

// Always on top and click pass-through both need an X11 client on Linux:
//
// - Wayland gives clients no control over z-order, so `setAlwaysOnTop` is a
//   silent no-op there and always will be (electron/electron#50403).
// - Pass-through hinges on the title-bar sensor below, a second window parked
//   over the overlay's title bar and kept above it. Wayland lets clients neither
//   position nor stack their windows, so the sensor can't get there, even though
//   `setIgnoreMouseEvents` itself works on Wayland since Electron 44.5
//   (electron/electron#54375).
//
// Under XWayland both work, because Mutter honors `_NET_WM_STATE_ABOVE` and the
// XShape input region for X11 clients. Since Electron 38.2 the ozone platform is
// picked from `XDG_SESSION_TYPE` during `PreEarlyInitialization()` — long before
// this script runs — so `app.commandLine.appendSwitch` is too late and the flag
// has to be on the real process argv. Packaged builds get it from their
// `.desktop` entry; every other launch path relaunches once through here.
//
// Set `CHAT_OVERLAY_ALLOW_WAYLAND=1` to opt out (e.g. no XWayland installed),
// accepting that both features go inert.
const isWaylandWithoutOverride =
  process.platform === 'linux' &&
  process.env.XDG_SESSION_TYPE === 'wayland' &&
  process.env.CHAT_OVERLAY_ALLOW_WAYLAND !== '1' &&
  !process.argv.some(arg => arg.startsWith(OZONE_PLATFORM_SWITCH))

if (isWaylandWithoutOverride) {
  // Development is left alone: the replacement outlives the electron-forge
  // parent, which takes the Vite dev server down with its own child, so the
  // relaunched app would come up pointing at a dead server.
  if (app.isPackaged) {
    // Not `app.relaunch()`: it queues the respawn onto `Browser::Shutdown()`,
    // but `app.exit()` this early hits Electron's "message loop is not ready,
    // quit directly" branch — a raw exit() that skips shutdown entirely, so the
    // replacement is silently never spawned. Spawning it here also lets us
    // detach, so the new process survives this one.
    spawn(process.execPath, [...process.argv.slice(1), `${OZONE_PLATFORM_SWITCH}x11`], {
      detached: true,
      stdio: 'ignore',
    }).unref()
    app.exit(0)
  } else {
    console.warn(
      'Running on Wayland: always on top and click pass-through will do nothing. ' +
        'Restart with `pnpm start -- --ozone-platform=x11` to develop against XWayland.'
    )
  }
}

// This audited local build intentionally has no automatic updater.

// Force dark theme
nativeTheme.themeSource = 'dark'

// Store reference to main window
let mainWindow: BrowserWindow | null = null

// While pass-through is on, the chat area lets clicks fall through but the title
// bar stays live. macOS and Windows get that from `setIgnoreMouseEvents(true,
// { forward: true })`, which keeps delivering mousemove so the renderer can tell
// when the cursor comes back over the title bar.
//
// Linux has no `forward`, and nothing else fills the gap: an ignored window
// receives no pointer events at all, so `screen.getCursorScreenPoint()` — which
// is only refreshed by events our own windows receive — freezes, and `setShape()`
// constrains the bounding region (what is drawn), not the input region.
//
// What does work is a second window. `titleBarSensor` is a transparent, always
// on top strip covering exactly the title bar; it is the one thing still able to
// notice the cursor arriving while the main window is blind. On entry it hands
// control back — the main window stops ignoring the pointer and the sensor steps
// aside — so the title bar behaves natively: hover, drag and buttons all work
// because the real window is genuinely receiving the events. The renderer's
// existing mousemove handler then re-engages pass-through on the way out.
const usesTitleBarSensor = process.platform === 'linux'

// Still on native Wayland at this point means opted out or developing without
// the flag (see the ozone platform notes above). The sensor can't reach the title
// bar there, so pass-through stays off rather than leaving the overlay ignoring
// the pointer with Escape as the only way back.
const isNativeWayland =
  process.platform === 'linux' &&
  process.env.XDG_SESSION_TYPE === 'wayland' &&
  !process.argv.includes(`${OZONE_PLATFORM_SWITCH}x11`)

// Always-on-top state.
let alwaysOnTopEnabled = false
let alwaysOnTopWatchdog: ReturnType<typeof setInterval> | null = null

// Click pass-through state. `suspended` covers title-bar overlays (settings,
// about, the menu) that have to keep capturing input while they are open.
let clickThroughEnabled = false
let clickThroughSuspended = false
let ignoringMouseEvents = false
let titleBarSensor: BrowserWindow | null = null
let titleBarHeight = 48

const isPassThroughActive = () => clickThroughEnabled && !clickThroughSuspended && !isNativeWayland

// Park the sensor exactly over the main window's title bar.
const syncSensorBounds = () => {
  if (!mainWindow || mainWindow.isDestroyed() || !titleBarSensor || titleBarSensor.isDestroyed()) return

  const { x, y, width } = mainWindow.getBounds()
  titleBarSensor.setBounds({ x, y, width, height: Math.round(titleBarHeight) })
}

// Single choke point for the window's mouse handling, so the platform paths
// can't disagree about the current state. Toggling is a round trip to the
// window server, so skip no-op writes.
const applyIgnoreMouseEvents = (ignore: boolean) => {
  if (!mainWindow || mainWindow.isDestroyed() || ignore === ignoringMouseEvents) return

  ignoringMouseEvents = ignore
  mainWindow.setIgnoreMouseEvents(ignore, { forward: true })

  // The sensor is only useful while the main window cannot see the pointer
  // itself; once it can, the sensor has to get out of the way of real clicks.
  if (titleBarSensor && !titleBarSensor.isDestroyed()) {
    titleBarSensor.setIgnoreMouseEvents(!ignore)
    if (ignore) titleBarSensor.moveTop()
  }
}

const destroyTitleBarSensor = () => {
  if (!titleBarSensor) return

  const sensor = titleBarSensor
  titleBarSensor = null
  if (!sensor.isDestroyed()) sensor.destroy()
}

const createTitleBarSensor = () => {
  if (!mainWindow || mainWindow.isDestroyed() || titleBarSensor) return

  const { x, y, width } = mainWindow.getBounds()
  titleBarSensor = new BrowserWindow({
    x,
    y,
    width,
    height: Math.round(titleBarHeight),
    frame: false,
    transparent: true,
    hasShadow: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    // Never take focus from the overlay it is standing in front of
    focusable: false,
    acceptFirstMouse: true,
    // Linux rounds frameless windows by clipping the page itself (Electron 43+).
    // Nothing here is visible, so that would only buy an extra render surface.
    roundedCorners: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  })

  secureWindow(titleBarSensor)
  // Same bundle as the overlay, in a mode that renders only a hover sensor
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    titleBarSensor.loadURL(`${MAIN_WINDOW_VITE_DEV_SERVER_URL}?sensor=1`)
  } else {
    titleBarSensor.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`), {
      query: { sensor: '1' },
    })
  }

  titleBarSensor.on('closed', () => {
    titleBarSensor = null
  })
}

// Bring the window in line with the current pass-through state.
const syncClickThrough = () => {
  if (!mainWindow || mainWindow.isDestroyed()) return

  if (!clickThroughEnabled || isNativeWayland) {
    applyIgnoreMouseEvents(false)
    destroyTitleBarSensor()
    return
  }

  // Suspended is temporary — a dialog is open — so the sensor is only parked,
  // not torn down: rebuilding it would spin up a whole renderer process again.
  if (clickThroughSuspended) {
    applyIgnoreMouseEvents(false)
    titleBarSensor?.hide()
    return
  }

  // macOS/Windows drive the whole thing from the renderer's mousemove handler,
  // which keeps seeing the cursor through `forward: true`. Everything below is
  // about the sensor window, so there is nothing to reconcile for them — and
  // disengaging here would strand them interactive until the next mousemove.
  if (!usesTitleBarSensor) return

  // Being its own window, the sensor does not follow the overlay off-screen: left
  // alone it survives a minimize as an invisible strip that still swallows every
  // click in the title bar's old position. Park it like a dialog does.
  if (!mainWindow.isVisible() || mainWindow.isMinimized()) {
    applyIgnoreMouseEvents(false)
    titleBarSensor?.hide()
    return
  }

  createTitleBarSensor()
  syncSensorBounds()
  titleBarSensor?.showInactive()
  // Start out passing through; the sensor hands control back on hover. This is
  // also what gives a freshly created sensor its armed state, which is sound
  // because every path that clears the sensor leaves the window interactive.
  applyIgnoreMouseEvents(true)
}

// Turning pass-through off is normally a click on the title bar, which is not
// available when it covers the whole window. Key events still reach a window
// that ignores the pointer, so Escape on the focused overlay is the way back —
// reachable with the window switcher even when every click falls through.
const setClickThroughEnabled = (enabled: boolean) => {
  clickThroughEnabled = enabled
  mainWindow?.webContents.send('click-through-enabled', enabled)
  syncClickThrough()
}

const disableClickThroughOnEscape = () => {
  if (!usesTitleBarSensor || !mainWindow) return

  mainWindow.webContents.on('before-input-event', (_event, input) => {
    if (input.type !== 'keyDown' || input.key !== 'Escape' || !clickThroughEnabled) return

    setClickThroughEnabled(false)
  })
}

const stopAlwaysOnTopWatchdog = () => {
  if (!alwaysOnTopWatchdog) return

  clearInterval(alwaysOnTopWatchdog)
  alwaysOnTopWatchdog = null
}

// Electron's 1-arg `setAlwaysOnTop(true)` defaults to the `'floating'` level.
// On Windows, `'floating'` sets `behind_task_bar_ = true`, which calls
// `SetWindowPos(hwnd, Shell_TrayWnd, ...)` on every window activation
// (electron/electron#20933, electron/electron#28052). While a borderless
// fullscreen game is open, Windows demotes `Shell_TrayWnd` out of
// `WS_EX_TOPMOST`; inserting the overlay behind a non-topmost taskbar clears
// `WS_EX_TOPMOST` on the overlay too, dropping it behind the game as soon as
// the overlay is clicked or reached with Alt+Tab.
//
// `'screen-saver'` opts out of `behind_task_bar_` on Windows — keeping plain
// `HWND_TOPMOST` intact across focus changes — and raises the overlay above
// borderless/fullscreen windows on macOS (`NSScreenSaverWindowLevel`).
const applyAlwaysOnTop = () => {
  if (!mainWindow || mainWindow.isDestroyed() || isNativeWayland) return

  if (alwaysOnTopEnabled) {
    mainWindow.setAlwaysOnTop(true, 'screen-saver')
    // Restacking the main window on X11 can lift it above the title-bar sensor
    // while pass-through is armed; keep the sensor in front when needed.
    if (ignoringMouseEvents && titleBarSensor && !titleBarSensor.isDestroyed()) {
      titleBarSensor.moveTop()
    }
  } else {
    mainWindow.setAlwaysOnTop(false)
  }
}

const ensureAlwaysOnTop = () => {
  if (
    !alwaysOnTopEnabled ||
    isNativeWayland ||
    !mainWindow ||
    mainWindow.isDestroyed() ||
    !mainWindow.isVisible() ||
    mainWindow.isMinimized() ||
    mainWindow.isAlwaysOnTop()
  ) {
    return
  }

  applyAlwaysOnTop()
}

const syncAlwaysOnTop = () => {
  applyAlwaysOnTop()

  // Windows shell tools and fullscreen transitions can occasionally clear
  // `WS_EX_TOPMOST` behind Electron's back (microsoft/PowerToys#19168). Poll
  // `isAlwaysOnTop()` — a cheap `GetWindowLong(GWL_EXSTYLE)` read — so z-order
  // is only touched when the flag was genuinely lost, never fighting other
  // topmost windows or popup menus.
  if (process.platform === 'win32' && alwaysOnTopEnabled && mainWindow && !mainWindow.isDestroyed()) {
    if (!alwaysOnTopWatchdog) {
      alwaysOnTopWatchdog = setInterval(ensureAlwaysOnTop, 1000)
      alwaysOnTopWatchdog.unref()
    }
  } else {
    stopAlwaysOnTopWatchdog()
  }
}

// Register all IPC handlers once at startup
const trustedMainSender = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent, sensor = false) => {
  const owner = sensor ? titleBarSensor : mainWindow
  return !!owner && !owner.isDestroyed() && event.sender === owner.webContents &&
    event.senderFrame === owner.webContents.mainFrame && isAppPage(event.senderFrame.url, rendererFile, devURL)
}

const onTrusted = (channel: string, handler: (event: IpcMainEvent, ...args: unknown[]) => void, sensor = false) => {
  ipcMain.on(channel, (event, ...args: unknown[]) => {
    if (trustedMainSender(event, sensor)) handler(event, ...args)
  })
}

const registerIpcHandlers = () => {
  // Handle opacity changes
  onTrusted('set-window-opacity', (_event, opacity) => {
    if (typeof opacity === 'number' && Number.isFinite(opacity) && opacity >= 0.1 && opacity <= 1) mainWindow?.setOpacity(opacity)
  })

  // Handle always on top toggle
  onTrusted('set-always-on-top', (_event, enabled) => {
    if (typeof enabled !== 'boolean') return
    alwaysOnTopEnabled = enabled
    syncAlwaysOnTop()
  })

  // Handle click pass-through toggle
  onTrusted('set-click-through', (_event, enabled) => {
    if (typeof enabled === 'boolean') setClickThroughEnabled(enabled)
  })

  // A title-bar overlay opened or closed; pause pass-through while one is up.
  onTrusted('set-click-through-suspended', (_event, suspended) => {
    if (typeof suspended !== 'boolean') return
    clickThroughSuspended = suspended
    syncClickThrough()
  })

  // The renderer owns the title bar's layout, so it reports how tall the
  // interactive strip is; the sensor has to cover exactly that.
  onTrusted('set-title-bar-height', (_event, height) => {
    if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0 || height > 512) return

    titleBarHeight = height
    syncSensorBounds()
  })

  // The sensor saw the cursor reach the title bar: give the pointer back to the
  // real window so the title bar behaves like it does everywhere else.
  onTrusted('title-bar-hovered', () => {
    if (!isPassThroughActive()) return

    applyIgnoreMouseEvents(false)
  }, true)

  // Handle mouse enter/leave events for click-through mode
  onTrusted('set-ignore-mouse-events', (_event, ignore) => {
    // Only meaningful while pass-through is engaged; otherwise the window stays
    // interactive and the renderer's reports are noise.
    if (!isPassThroughActive() || typeof ignore !== 'boolean') return

    applyIgnoreMouseEvents(Boolean(ignore))
  })

  // Handle get app version request
  ipcMain.handle('get-app-version', event => {
    if (!trustedMainSender(event)) throw new Error('Untrusted IPC sender')
    return app.getVersion()
  })
  ipcMain.handle('get-managed-bridge', event => {
    if (!trustedMainSender(event)) throw new Error('Untrusted IPC sender')
    return managedBridge ? { host: '127.0.0.1', port: String(managedBridge.port), token: bridgeToken } : null
  })
  onTrusted('copy-bridge-token', () => {
    if (bridgeToken) clipboard.writeText(bridgeToken)
  })
  onTrusted('show-official-chat', () => officialChat?.show())

  // Open external links in the system's default browser
  onTrusted('open-external', (_event, url) => {
    if (isExternalURL(url)) {
      void shell.openExternal(url).catch(() => {})
    }
  })
}

const createWindow = () => {
  // Create the browser window.
  mainWindow = new BrowserWindow({
    width: 400,
    height: 800,
    minWidth: 320,
    minHeight: 64,
    transparent: true,
    frame: false,
    alwaysOnTop: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      devTools: process.env.NODE_ENV === 'development',
    },
  })

  secureWindow(mainWindow)
  // A fresh window starts out interactive, so drop any state from a previous one
  ignoringMouseEvents = false
  syncAlwaysOnTop()
  disableClickThroughOnEscape()

  // Load the app
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL)
  } else {
    mainWindow.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`))
  }

  // Open the DevTools.
  // mainWindow.webContents.openDevTools();

  mainWindow.on('move', syncSensorBounds)
  mainWindow.on('resize', syncSensorBounds)
  mainWindow.on('focus', ensureAlwaysOnTop)
  mainWindow.on('blur', ensureAlwaysOnTop)
  mainWindow.on('always-on-top-changed', (_event, isAlwaysOnTop) => {
    if (!isAlwaysOnTop) ensureAlwaysOnTop()
  })

  // Keep always-on-top and the sensor's visibility tied to the overlay's
  const handleWindowShown = () => {
    if (alwaysOnTopEnabled) applyAlwaysOnTop()
    syncClickThrough()
  }
  mainWindow.on('hide', syncClickThrough)
  mainWindow.on('show', handleWindowShown)
  mainWindow.on('minimize', syncClickThrough)
  mainWindow.on('restore', handleWindowShown)

  // Clean up reference when window is closed
  mainWindow.on('closed', () => {
    stopAlwaysOnTopWatchdog()
    destroyTitleBarSensor()
    mainWindow = null
    if (officialChat) app.quit()
  })
}

// Initialize app
app.whenReady().then(async () => {
  if (bridgeManaged) {
    bridgeToken = loadBridgeToken()
    managedBridge = await startManagedBridge({
      executable: app.isPackaged
        ? path.join(process.resourcesPath, 'bridge', 'leb-server-windows-x64.exe')
        : path.resolve('resources/bridge/leb-server-windows-x64.exe'),
      token: bridgeToken,
      devOrigin: devURL ? new URL(devURL).origin : undefined,
      onFailure: () => {
        dialog.showErrorBox('桥接器已停止', '后台桥接器意外退出。请关闭并重新打开悬浮窗。')
        app.quit()
      },
    })
  }
  secureSession(session.defaultSession, rendererFile, managedBridge?.port, devURL)
  // Register IPC handlers once
  registerIpcHandlers()

  // Create initial window
  createWindow()
  if (managedBridge) officialChat = startOfficialChat(runtimeDir, managedBridge.port)

  // Handle app activation (macOS)
  app.on('activate', () => {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
}).catch(error => {
  const message = error instanceof Error ? error.message : '启动失败。'
  dialog.showErrorBox('LAPLACE 启动失败', message)
  app.quit()
})

app.on('before-quit', event => {
  if (!managedBridge) return
  event.preventDefault()
  if (quitting) return
  quitting = true
  officialChat?.destroy()
  officialChat = undefined
  void managedBridge.stop().finally(() => { managedBridge = undefined; app.quit() })
})
app.on('second-instance', () => {
  mainWindow?.restore()
  mainWindow?.show()
  mainWindow?.focus()
})

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and import them here.
